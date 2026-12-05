// База данных книжного магазина (встроенный модуль node:sqlite).
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { hashPassword } = require('./security');

// Сроки аренды: ключ хранится в БД, дни используются для расчёта даты окончания.
const RENT_PERIODS = {
  '2w': { label: '2 недели', days: 14, priceField: 'rent_2w' },
  '1m': { label: '1 месяц', days: 30, priceField: 'rent_1m' },
  '3m': { label: '3 месяца', days: 90, priceField: 'rent_3m' },
};

// Статусы книги, которыми управляет администратор.
const BOOK_STATUSES = {
  available: 'В продаже',
  unavailable: 'Временно недоступна',
  hidden: 'Скрыта из каталога',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS books (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  author      TEXT NOT NULL,
  category    TEXT NOT NULL,
  year        INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price       INTEGER NOT NULL CHECK (price >= 0),     -- цена покупки, ₽
  rent_2w     INTEGER NOT NULL CHECK (rent_2w >= 0),   -- аренда на 2 недели, ₽
  rent_1m     INTEGER NOT NULL CHECK (rent_1m >= 0),   -- аренда на месяц, ₽
  rent_3m     INTEGER NOT NULL CHECK (rent_3m >= 0),   -- аренда на 3 месяца, ₽
  stock       INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0), -- свободные экземпляры
  status      TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'unavailable', 'hidden')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Заказы: покупка (purchase) или аренда (rent) на выбранный срок.
CREATE TABLE IF NOT EXISTS orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id     INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  type        TEXT NOT NULL CHECK (type IN ('purchase', 'rent')),
  period      TEXT CHECK (period IN ('2w', '1m', '3m')),
  price       INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('completed', 'active', 'returned', 'expired')),
  created_at  TEXT NOT NULL,
  rent_end    TEXT,
  returned_at TEXT
);

-- Уведомления пользователям. Уникальность (order_id, kind) гарантирует,
-- что одно и то же напоминание не придёт дважды.
CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id   INTEGER REFERENCES orders(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at    TEXT,
  UNIQUE (order_id, kind)
);

-- Журнал запусков автоматической рассылки напоминаний (видно администратору).
CREATE TABLE IF NOT EXISTS reminder_runs (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at    TEXT NOT NULL,
  trigger   TEXT NOT NULL,
  reminded  INTEGER NOT NULL,
  expired   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_user   ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_active ON orders(status, rent_end);
CREATE INDEX IF NOT EXISTS idx_notif_user    ON notifications(user_id, read_at);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const addDays = (date, days) => new Date(date.getTime() + days * 24 * 60 * 60 * 1000);

// «Любимые книги» для начального наполнения каталога: [название, автор, категория, год, цена, кол-во, описание].
const FAVORITE_BOOKS = [
  ['Мастер и Маргарита', 'Михаил Булгаков', 'Роман', 1940, 690, 4, 'Роман о визите дьявола в Москву 1930-х и о любви Мастера и Маргариты.'],
  ['Преступление и наказание', 'Фёдор Достоевский', 'Роман', 1866, 590, 3, 'История студента Раскольникова, его преступления и раскаяния.'],
  ['1984', 'Джордж Оруэлл', 'Антиутопия', 1949, 550, 5, 'Классическая антиутопия о тоталитарном государстве и Большом Брате.'],
  ['Мы', 'Евгений Замятин', 'Антиутопия', 1920, 450, 2, 'Одна из первых антиутопий XX века: Единое Государство и стеклянные дома.'],
  ['Пикник на обочине', 'Аркадий и Борис Стругацкие', 'Фантастика', 1972, 520, 3, 'Зона, сталкеры и Золотой шар, исполняющий желания.'],
  ['Трудно быть богом', 'Аркадий и Борис Стругацкие', 'Фантастика', 1964, 490, 2, 'Историк с Земли на планете, застрявшей в средневековье.'],
  ['Дюна', 'Фрэнк Герберт', 'Фантастика', 1965, 990, 4, 'Эпическая сага о пустынной планете Арракис и пряности.'],
  ['Автостопом по галактике', 'Дуглас Адамс', 'Фантастика', 1979, 620, 3, 'Ироничное путешествие по Вселенной с полотенцем.'],
  ['Убийство в «Восточном экспрессе»', 'Агата Кристи', 'Детектив', 1934, 480, 3, 'Эркюль Пуаро расследует убийство в застрявшем поезде.'],
  ['Собака Баскервилей', 'Артур Конан Дойл', 'Детектив', 1902, 420, 2, 'Шерлок Холмс и легенда о призрачной собаке.'],
  ['Чистый код', 'Роберт Мартин', 'Программирование', 2008, 1490, 5, 'Принципы написания понятного и поддерживаемого кода.'],
  ['Совершенный код', 'Стив Макконнелл', 'Программирование', 1993, 1890, 2, 'Практическое руководство по конструированию программ.'],
  ['Грокаем алгоритмы', 'Адитья Бхаргава', 'Программирование', 2016, 1190, 4, 'Иллюстрированное введение в алгоритмы.'],
  ['Маленький принц', 'Антуан де Сент-Экзюпери', 'Повесть', 1943, 390, 6, 'Философская сказка для детей и взрослых.'],
];

/** Цены аренды по умолчанию — доля от цены покупки (администратор может изменить). */
function defaultRentPrices(price) {
  return {
    rent_2w: Math.round(price * 0.15 / 10) * 10,
    rent_1m: Math.round(price * 0.25 / 10) * 10,
    rent_3m: Math.round(price * 0.5 / 10) * 10,
  };
}

function seed(db) {
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) return;
  transaction(db, () => {
    const addUser = db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)');
    addUser.run('admin', hashPassword('admin123'), 'admin');
    const demo = Number(addUser.run('demo', hashPassword('demo123'), 'user').lastInsertRowid);
    addUser.run('reader', hashPassword('demo123'), 'user');

    const addBook = db.prepare(`INSERT INTO books
      (title, author, category, year, description, price, rent_2w, rent_1m, rent_3m, stock, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [title, author, category, year, price, stock, description] of FAVORITE_BOOKS) {
      const r = defaultRentPrices(price);
      addBook.run(title, author, category, year, description, price, r.rent_2w, r.rent_1m, r.rent_3m, stock, 'available');
    }
    // Одна книга временно недоступна — чтобы было видно работу статусов.
    db.prepare("UPDATE books SET status = 'unavailable' WHERE title = 'Совершенный код'").run();

    // Демо-аренда, срок которой заканчивается через 2 дня: напоминание сработает сразу после запуска.
    const now = new Date();
    const book = db.prepare("SELECT * FROM books WHERE title = 'Дюна'").get();
    db.prepare(`INSERT INTO orders (user_id, book_id, type, period, price, status, created_at, rent_end)
      VALUES (?, ?, 'rent', '2w', ?, 'active', ?, ?)`)
      .run(demo, book.id, book.rent_2w, addDays(now, -12).toISOString(), addDays(now, 2).toISOString());
    db.prepare('UPDATE books SET stock = stock - 1 WHERE id = ?').run(book.id);
  });
}

module.exports = { openDb, seed, transaction, addDays, defaultRentPrices, RENT_PERIODS, BOOK_STATUSES };
