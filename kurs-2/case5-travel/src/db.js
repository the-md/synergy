// База данных «Дневника путешествий» (встроенный модуль node:sqlite).
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { hashPassword } = require('./security');

// Оценки поездки по шкале 1–5. Ключ — колонка в БД.
const RATINGS = {
  rating_transport: 'Удобство передвижения',
  rating_safety: 'Безопасность',
  rating_crowd: 'Населённость (5 — безлюдно)',
  rating_nature: 'Растительность и природа',
};

// Статьи расходов. Сумма поездки считается как их сумма.
const COSTS = {
  cost_transport: 'Дорога',
  cost_housing: 'Жильё',
  cost_food: 'Питание',
  cost_other: 'Экскурсии и прочее',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS trips (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title            TEXT NOT NULL,
  place            TEXT NOT NULL,                 -- город / местность
  country          TEXT NOT NULL DEFAULT 'Россия',
  lat              REAL CHECK (lat BETWEEN -90 AND 90),     -- геопозиция
  lng              REAL CHECK (lng BETWEEN -180 AND 180),
  start_date       TEXT NOT NULL,
  end_date         TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  cost_transport   INTEGER NOT NULL DEFAULT 0 CHECK (cost_transport >= 0),
  cost_housing     INTEGER NOT NULL DEFAULT 0 CHECK (cost_housing >= 0),
  cost_food        INTEGER NOT NULL DEFAULT 0 CHECK (cost_food >= 0),
  cost_other       INTEGER NOT NULL DEFAULT 0 CHECK (cost_other >= 0),
  heritage         TEXT NOT NULL DEFAULT '',      -- места культурного наследия, по одному на строку
  places_to_visit  TEXT NOT NULL DEFAULT '',      -- места для посещения, по одному на строку
  rating_transport INTEGER NOT NULL DEFAULT 3 CHECK (rating_transport BETWEEN 1 AND 5),
  rating_safety    INTEGER NOT NULL DEFAULT 3 CHECK (rating_safety BETWEEN 1 AND 5),
  rating_crowd     INTEGER NOT NULL DEFAULT 3 CHECK (rating_crowd BETWEEN 1 AND 5),
  rating_nature    INTEGER NOT NULL DEFAULT 3 CHECK (rating_nature BETWEEN 1 AND 5),
  is_public        INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0, 1)),
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT,
  CHECK (end_date >= start_date)
);

CREATE TABLE IF NOT EXISTS photos (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id    INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,     -- /uploads/<файл> для загруженных, /seed/<файл> для демо-данных
  caption    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_trips_user ON trips(user_id);
CREATE INDEX IF NOT EXISTS idx_photos_trip ON photos(trip_id);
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

// Демо-поездки по реальным местам с реальными координатами.
const DEMO_TRIPS = [
  {
    user: 'anna', title: 'Выходные в Казани', place: 'Казань', lat: 55.7983, lng: 49.1064,
    start_date: '2025-05-02', end_date: '2025-05-05',
    description: 'Три дня в столице Татарстана: кремль, улица Баумана, татарская кухня и вечерняя набережная Казанки.',
    cost_transport: 6400, cost_housing: 9000, cost_food: 5200, cost_other: 2500,
    heritage: 'Казанский кремль (объект ЮНЕСКО)\nМечеть Кул-Шариф\nБлаговещенский собор\nБашня Сююмбике',
    places_to_visit: 'Улица Баумана\nКремлёвская набережная\nСтаро-Татарская слобода\nЦентр семьи «Казан»',
    rating_transport: 5, rating_safety: 5, rating_crowd: 2, rating_nature: 3, photos: ['kazan.svg'],
  },
  {
    user: 'anna', title: 'Белые ночи в Петербурге', place: 'Санкт-Петербург', lat: 59.9398, lng: 30.3146,
    start_date: '2025-06-20', end_date: '2025-06-26',
    description: 'Неделя в Петербурге в сезон белых ночей: музеи, развод мостов и поездка в Петергоф.',
    cost_transport: 8900, cost_housing: 24000, cost_food: 12000, cost_other: 7500,
    heritage: 'Исторический центр Санкт-Петербурга (ЮНЕСКО)\nГосударственный Эрмитаж\nИсаакиевский собор\nПетропавловская крепость',
    places_to_visit: 'Петергоф\nНевский проспект\nРазвод Дворцового моста\nНовая Голландия',
    rating_transport: 5, rating_safety: 4, rating_crowd: 1, rating_nature: 3, photos: ['spb.svg'],
  },
  {
    user: 'boris', title: 'Телецкое озеро', place: 'Артыбаш, Республика Алтай', lat: 51.7906, lng: 87.2532,
    start_date: '2025-07-10', end_date: '2025-07-18',
    description: 'Поход и прогулки на катере по Телецкому озеру. Связь есть не везде, зато какая природа!',
    cost_transport: 21000, cost_housing: 16000, cost_food: 9000, cost_other: 6000,
    heritage: 'Золотые горы Алтая (объект ЮНЕСКО)\nАлтайский государственный заповедник',
    places_to_visit: 'Водопад Корбу\nКаменный залив\nСмотровая площадка у Артыбаша',
    rating_transport: 2, rating_safety: 4, rating_crowd: 5, rating_nature: 5, photos: ['altai.svg'],
  },
  {
    user: 'boris', title: 'Осенний Калининград', place: 'Калининград', lat: 54.7065, lng: 20.5109,
    start_date: '2025-09-12', end_date: '2025-09-16',
    description: 'Остров Канта, форты и поездка на Куршскую косу — танцующий лес и дюны.',
    cost_transport: 14500, cost_housing: 12000, cost_food: 7000, cost_other: 3000,
    heritage: 'Куршская коса (объект ЮНЕСКО)\nКафедральный собор на острове Канта\nКоролевские ворота',
    places_to_visit: 'Танцующий лес\nДюна Эфа\nРыбная деревня\nЗеленоградск',
    rating_transport: 4, rating_safety: 5, rating_crowd: 3, rating_nature: 4, photos: ['kaliningrad.svg'],
  },
  {
    user: 'demo', title: 'Прогулка по Оренбургу', place: 'Оренбург', lat: 51.7650, lng: 55.0990,
    start_date: '2025-08-23', end_date: '2025-08-24',
    description: 'Короткая поездка выходного дня: набережная Урала, пешеходный мост между Европой и Азией.',
    cost_transport: 2400, cost_housing: 3500, cost_food: 2500, cost_other: 800,
    heritage: 'Караван-сарай\nГостиный двор\nДом-музей Мстислава Ростроповича',
    places_to_visit: 'Пешеходный мост через Урал («Европа — Азия»)\nНабережная Урала\nУлица Советская',
    rating_transport: 4, rating_safety: 4, rating_crowd: 3, rating_nature: 3, photos: ['orenburg.svg'],
  },
];

function seed(db) {
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) return;
  transaction(db, () => {
    const pw = hashPassword('demo123');
    const ids = {};
    for (const name of ['demo', 'anna', 'boris']) {
      ids[name] = Number(db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(name, pw).lastInsertRowid);
    }
    const insert = db.prepare(`INSERT INTO trips (user_id, title, place, lat, lng, start_date, end_date, description,
      cost_transport, cost_housing, cost_food, cost_other, heritage, places_to_visit,
      rating_transport, rating_safety, rating_crowd, rating_nature)
      VALUES (:user_id, :title, :place, :lat, :lng, :start_date, :end_date, :description,
      :cost_transport, :cost_housing, :cost_food, :cost_other, :heritage, :places_to_visit,
      :rating_transport, :rating_safety, :rating_crowd, :rating_nature)`);
    for (const { user, photos, ...trip } of DEMO_TRIPS) {
      const id = insert.run({ ...trip, user_id: ids[user] }).lastInsertRowid;
      for (const p of photos) db.prepare('INSERT INTO photos (trip_id, url) VALUES (?, ?)').run(id, '/seed/' + p);
    }
  });
}

module.exports = { openDb, seed, transaction, RATINGS, COSTS };
