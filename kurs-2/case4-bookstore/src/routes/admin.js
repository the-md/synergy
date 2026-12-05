// Интерфейс администратора: управление книгами, ценами, статусами, наличием и арендами.
const express = require('express');
const { defaultRentPrices, BOOK_STATUSES } = require('../db');
const { runReminders, REMIND_DAYS } = require('../reminders');

/** Проверяет и нормализует поля книги из формы. Возвращает { data } или { error }. */
function parseBook(body) {
  const int = (v) => (String(v ?? '').trim() === '' ? NaN : Number(v));
  const data = {
    title: String(body.title || '').trim(),
    author: String(body.author || '').trim(),
    category: String(body.category || '').trim(),
    year: int(body.year),
    description: String(body.description || '').trim(),
    price: int(body.price),
    rent_2w: int(body.rent_2w),
    rent_1m: int(body.rent_1m),
    rent_3m: int(body.rent_3m),
    stock: int(body.stock),
    status: body.status,
  };
  // Пустые цены аренды подставляются автоматически от цены покупки.
  if (Number.isInteger(data.price)) {
    const d = defaultRentPrices(data.price);
    for (const k of ['rent_2w', 'rent_1m', 'rent_3m']) if (Number.isNaN(data[k])) data[k] = d[k];
  }
  const thisYear = new Date().getFullYear();
  if (data.title.length < 1 || data.title.length > 200) return { data, error: 'Укажите название (до 200 символов).' };
  if (data.author.length < 2 || data.author.length > 120) return { data, error: 'Укажите автора.' };
  if (data.category.length < 2 || data.category.length > 60) return { data, error: 'Укажите категорию.' };
  if (!Number.isInteger(data.year) || data.year < -3000 || data.year > thisYear) return { data, error: `Год написания — целое число не больше ${thisYear}.` };
  for (const [k, label] of [['price', 'Цена'], ['rent_2w', 'Аренда 2 нед.'], ['rent_1m', 'Аренда 1 мес.'], ['rent_3m', 'Аренда 3 мес.']]) {
    if (!Number.isInteger(data[k]) || data[k] < 0 || data[k] > 1_000_000) return { data, error: `${label}: целое число от 0 до 1 000 000 ₽.` };
  }
  if (!Number.isInteger(data.stock) || data.stock < 0 || data.stock > 10_000) return { data, error: 'Количество экземпляров: от 0 до 10 000.' };
  if (!BOOK_STATUSES[data.status]) return { data, error: 'Неверный статус.' };
  return { data, error: null };
}

module.exports = function adminRoutes(db, h) {
  const router = express.Router();
  router.use(h.requireAdmin); // все маршруты раздела — только для администратора

  const q = {
    books: db.prepare(`SELECT b.*,
        (SELECT COUNT(*) FROM orders o WHERE o.book_id = b.id AND o.type = 'rent' AND o.status = 'active') AS rented,
        (SELECT COUNT(*) FROM orders o WHERE o.book_id = b.id AND o.type = 'purchase') AS sold
      FROM books b ORDER BY b.title COLLATE NOCASE`),
    book: db.prepare('SELECT * FROM books WHERE id = ?'),
    stats: db.prepare(`SELECT
        (SELECT COUNT(*) FROM books) AS books,
        (SELECT COUNT(*) FROM users WHERE role = 'user') AS users,
        (SELECT COUNT(*) FROM orders WHERE type = 'rent' AND status = 'active') AS activeRents,
        (SELECT COUNT(*) FROM orders WHERE type = 'rent' AND status = 'active' AND rent_end <= ?) AS endingSoon,
        (SELECT COALESCE(SUM(price), 0) FROM orders) AS revenue`),
    rentals: db.prepare(`SELECT o.*, b.title, u.username,
        (SELECT COUNT(*) FROM notifications n WHERE n.order_id = o.id) AS reminders
      FROM orders o JOIN books b ON b.id = o.book_id JOIN users u ON u.id = o.user_id
      WHERE o.type = 'rent' ORDER BY (o.status = 'active') DESC, o.rent_end ASC LIMIT 100`),
    runs: db.prepare('SELECT * FROM reminder_runs ORDER BY id DESC LIMIT 10'),
  };

  const insertBook = db.prepare(`INSERT INTO books
    (title, author, category, year, description, price, rent_2w, rent_1m, rent_3m, stock, status)
    VALUES (:title, :author, :category, :year, :description, :price, :rent_2w, :rent_1m, :rent_3m, :stock, :status)`);
  const updateBook = db.prepare(`UPDATE books SET title = :title, author = :author, category = :category, year = :year,
    description = :description, price = :price, rent_2w = :rent_2w, rent_1m = :rent_1m, rent_3m = :rent_3m,
    stock = :stock, status = :status WHERE id = :id`);

  // ---------- Панель и список книг ----------
  router.get('/', (req, res) => {
    const soon = new Date(Date.now() + REMIND_DAYS * 86400000).toISOString();
    res.render('admin/dashboard', { title: 'Администрирование', books: q.books.all(), stats: q.stats.get(soon) });
  });

  // Быстрое изменение цены, количества и статуса прямо из таблицы.
  router.post('/books/:id/quick', (req, res) => {
    const book = q.book.get(Number(req.params.id) || 0);
    if (!book) return h.notFound(res, 'Книга не найдена.');
    const { data, error } = parseBook({ ...book, price: req.body.price, stock: req.body.stock, status: req.body.status });
    if (error) {
      h.flash(req, 'error', `«${book.title}»: ${error}`);
    } else {
      db.prepare('UPDATE books SET price = ?, stock = ?, status = ? WHERE id = ?').run(data.price, data.stock, data.status, book.id);
      h.flash(req, 'success', `«${book.title}»: изменения сохранены.`);
    }
    res.redirect('/admin#book-' + book.id);
  });

  router.get('/books/new', (req, res) => {
    res.render('admin/book-form', { title: 'Новая книга', error: null, book: { status: 'available', stock: 1 }, action: '/admin/books' });
  });

  router.post('/books', (req, res) => {
    const { data, error } = parseBook(req.body);
    if (error) return res.status(400).render('admin/book-form', { title: 'Новая книга', error, book: data, action: '/admin/books' });
    const id = insertBook.run(data).lastInsertRowid;
    h.flash(req, 'success', `Книга «${data.title}» добавлена.`);
    res.redirect('/admin#book-' + id);
  });

  router.get('/books/:id/edit', (req, res) => {
    const book = q.book.get(Number(req.params.id) || 0);
    if (!book) return h.notFound(res, 'Книга не найдена.');
    res.render('admin/book-form', { title: 'Редактирование книги', error: null, book, action: `/admin/books/${book.id}` });
  });

  router.post('/books/:id', (req, res) => {
    const book = q.book.get(Number(req.params.id) || 0);
    if (!book) return h.notFound(res, 'Книга не найдена.');
    const { data, error } = parseBook(req.body);
    if (error) {
      return res.status(400).render('admin/book-form', { title: 'Редактирование книги', error, book: { ...data, id: book.id }, action: `/admin/books/${book.id}` });
    }
    updateBook.run({ ...data, id: book.id });
    h.flash(req, 'success', `Книга «${data.title}» обновлена.`);
    res.redirect('/admin#book-' + book.id);
  });

  router.post('/books/:id/delete', (req, res) => {
    const book = q.book.get(Number(req.params.id) || 0);
    if (!book) return h.notFound(res, 'Книга не найдена.');
    const hasOrders = db.prepare('SELECT COUNT(*) AS n FROM orders WHERE book_id = ?').get(book.id).n > 0;
    if (hasOrders) {
      // Удаление стёрло бы историю заказов покупателей — вместо этого книгу скрывают.
      h.flash(req, 'error', `У книги «${book.title}» есть заказы. Её нельзя удалить, но можно скрыть (статус «Скрыта из каталога»).`);
    } else {
      db.prepare('DELETE FROM books WHERE id = ?').run(book.id);
      h.flash(req, 'info', `Книга «${book.title}» удалена.`);
    }
    res.redirect('/admin');
  });

  // ---------- Аренды и напоминания ----------
  router.get('/rentals', (req, res) => {
    const now = Date.now();
    const rentals = q.rentals.all().map((o) => ({ ...o, daysLeft: Math.ceil((Date.parse(o.rent_end) - now) / 86400000) }));
    res.render('admin/rentals', { title: 'Аренды', rentals, runs: q.runs.all(), remindDays: REMIND_DAYS });
  });

  // Ручной запуск той же проверки, что выполняется автоматически каждый час.
  router.post('/reminders/run', (req, res) => {
    const r = runReminders(db, new Date(), 'manual');
    h.flash(req, 'success', `Проверка выполнена: отправлено напоминаний — ${r.reminded}, закрыто просроченных аренд — ${r.expired}.`);
    res.redirect('/admin/rentals');
  });

  // Персональное напоминание конкретному арендатору.
  router.post('/rentals/:id/remind', (req, res) => {
    const order = db.prepare(`SELECT o.*, b.title FROM orders o JOIN books b ON b.id = o.book_id
      WHERE o.id = ? AND o.type = 'rent' AND o.status = 'active'`).get(Number(req.params.id) || 0);
    if (!order) return h.notFound(res, 'Активная аренда не найдена.');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO notifications (user_id, order_id, kind, message, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(order.user_id, order.id, `manual:${now}`,
        `Администратор напоминает: аренда книги «${order.title}» действует до ${req.app.locals.fmtDate(order.rent_end)}.`, now);
    h.flash(req, 'success', 'Напоминание отправлено.');
    res.redirect('/admin/rentals');
  });

  return router;
};

module.exports.parseBook = parseBook;
