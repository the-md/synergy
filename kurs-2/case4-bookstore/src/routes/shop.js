// Пользовательский интерфейс: каталог, карточка книги, покупка, аренда и личный кабинет.
const express = require('express');
const { transaction, addDays, RENT_PERIODS } = require('../db');

// Допустимые сортировки каталога. В SQL попадает только значение из словаря.
const SORTS = {
  title: { label: 'По названию', sql: 'title COLLATE NOCASE' },
  author: { label: 'По автору', sql: 'author COLLATE NOCASE, title COLLATE NOCASE' },
  category: { label: 'По категории', sql: 'category COLLATE NOCASE, title COLLATE NOCASE' },
  year_desc: { label: 'Сначала новые', sql: 'year DESC, title COLLATE NOCASE' },
  year_asc: { label: 'Сначала старые', sql: 'year ASC, title COLLATE NOCASE' },
  price_asc: { label: 'Сначала дешёвые', sql: 'price ASC' },
  price_desc: { label: 'Сначала дорогие', sql: 'price DESC' },
};

module.exports = function shopRoutes(db, h) {
  const router = express.Router();

  const q = {
    book: db.prepare('SELECT * FROM books WHERE id = ?'),
    categories: db.prepare("SELECT category AS name, COUNT(*) AS n FROM books WHERE status != 'hidden' GROUP BY category ORDER BY category"),
    authors: db.prepare("SELECT author AS name, COUNT(*) AS n FROM books WHERE status != 'hidden' GROUP BY author ORDER BY author"),
    years: db.prepare("SELECT MIN(year) AS min, MAX(year) AS max FROM books WHERE status != 'hidden'"),
    activeRent: db.prepare("SELECT * FROM orders WHERE user_id = ? AND book_id = ? AND type = 'rent' AND status = 'active'"),
    owned: db.prepare("SELECT 1 FROM orders WHERE user_id = ? AND book_id = ? AND type = 'purchase'"),
    takeCopy: db.prepare("UPDATE books SET stock = stock - 1 WHERE id = ? AND stock > 0 AND status = 'available'"),
    returnCopy: db.prepare('UPDATE books SET stock = stock + 1 WHERE id = ?'),
    addOrder: db.prepare(`INSERT INTO orders (user_id, book_id, type, period, price, status, created_at, rent_end)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    myOrders: db.prepare(`SELECT o.*, b.title, b.author FROM orders o JOIN books b ON b.id = o.book_id
      WHERE o.user_id = ? ORDER BY (o.status = 'active') DESC, o.created_at DESC`),
    order: db.prepare('SELECT o.*, b.title FROM orders o JOIN books b ON b.id = o.book_id WHERE o.id = ?'),
    notifications: db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 30'),
  };

  // ---------- Каталог с фильтрами и сортировкой ----------
  router.get('/', (req, res) => {
    const f = {
      q: String(req.query.q || '').trim(),
      category: String(req.query.category || ''),
      author: String(req.query.author || ''),
      yearFrom: Number.parseInt(req.query.yearFrom, 10) || '',
      yearTo: Number.parseInt(req.query.yearTo, 10) || '',
      onlyAvailable: req.query.onlyAvailable === '1',
      sort: SORTS[req.query.sort] ? req.query.sort : 'title',
    };
    const where = ["status != 'hidden'"];
    const params = [];
    if (f.q) { where.push('(title LIKE ? OR author LIKE ?)'); params.push(`%${f.q}%`, `%${f.q}%`); }
    if (f.category) { where.push('category = ?'); params.push(f.category); }
    if (f.author) { where.push('author = ?'); params.push(f.author); }
    if (f.yearFrom) { where.push('year >= ?'); params.push(f.yearFrom); }
    if (f.yearTo) { where.push('year <= ?'); params.push(f.yearTo); }
    if (f.onlyAvailable) where.push("status = 'available' AND stock > 0");

    const books = db.prepare(`SELECT * FROM books WHERE ${where.join(' AND ')} ORDER BY ${SORTS[f.sort].sql}`).all(...params);
    res.render('catalog', {
      title: 'Каталог',
      books,
      f,
      sorts: SORTS,
      categories: q.categories.all(),
      authors: q.authors.all(),
      years: q.years.get(),
    });
  });

  // ---------- Карточка книги ----------
  router.get('/books/:id', (req, res) => {
    const book = q.book.get(Number(req.params.id) || 0);
    const isAdmin = res.locals.me && res.locals.me.role === 'admin';
    if (!book || (book.status === 'hidden' && !isAdmin)) return h.notFound(res, 'Книга не найдена.');
    const me = res.locals.me;
    res.render('book', {
      title: book.title,
      book,
      activeRent: me ? q.activeRent.get(me.id, book.id) : null,
      owned: me ? Boolean(q.owned.get(me.id, book.id)) : false,
    });
  });

  /** Общая проверка перед покупкой/арендой; возвращает текст ошибки или null. */
  function checkAvailable(book) {
    if (!book || book.status === 'hidden') return 'Книга не найдена.';
    if (book.status !== 'available') return 'Книга временно недоступна для заказа.';
    if (book.stock < 1) return 'Все экземпляры разобраны. Загляните позже.';
    return null;
  }

  /**
   * Выполняет оформление заказа в транзакции. Если экземпляр «увели» между проверкой
   * и списанием, откатывает изменения и показывает понятное сообщение вместо ошибки 500.
   */
  function tryTakeCopy(req, res, book, fn) {
    try {
      transaction(db, fn);
      return true;
    } catch (err) {
      if (err.message !== 'OUT_OF_STOCK') throw err;
      h.flash(req, 'error', 'Все экземпляры разобраны. Загляните позже.');
      res.redirect(`/books/${book.id}`);
      return false;
    }
  }

  // ---------- Покупка ----------
  router.post('/books/:id/buy', h.requireAuth, (req, res) => {
    const book = q.book.get(Number(req.params.id) || 0);
    const error = checkAvailable(book);
    if (error) {
      h.flash(req, 'error', error);
      return res.redirect(book ? `/books/${book.id}` : '/');
    }
    if (!tryTakeCopy(req, res, book, () => {
      // Условие stock > 0 в самом UPDATE защищает от «гонки» двух одновременных покупок.
      if (q.takeCopy.run(book.id).changes !== 1) throw new Error('OUT_OF_STOCK');
      q.addOrder.run(res.locals.me.id, book.id, 'purchase', null, book.price, 'completed', new Date().toISOString(), null);
    })) return;
    h.flash(req, 'success', `Книга «${book.title}» куплена за ${req.app.locals.rub(book.price)}.`);
    res.redirect('/my');
  });

  // ---------- Аренда ----------
  router.post('/books/:id/rent', h.requireAuth, (req, res) => {
    const book = q.book.get(Number(req.params.id) || 0);
    const period = RENT_PERIODS[req.body.period];
    let error = checkAvailable(book);
    if (!error && !period) error = 'Выберите срок аренды.';
    if (!error && q.activeRent.get(res.locals.me.id, book.id)) error = 'Эта книга уже у вас в аренде — её можно продлить в личном кабинете.';
    if (error) {
      h.flash(req, 'error', error);
      return res.redirect(book ? `/books/${book.id}` : '/');
    }
    const now = new Date();
    const end = addDays(now, period.days);
    const price = book[period.priceField];
    if (!tryTakeCopy(req, res, book, () => {
      if (q.takeCopy.run(book.id).changes !== 1) throw new Error('OUT_OF_STOCK');
      q.addOrder.run(res.locals.me.id, book.id, 'rent', req.body.period, price, 'active', now.toISOString(), end.toISOString());
    })) return;
    h.flash(req, 'success', `Книга «${book.title}» арендована на ${period.label} до ${req.app.locals.fmtDate(end.toISOString())}.`);
    res.redirect('/my');
  });

  // ---------- Личный кабинет ----------
  router.get('/my', h.requireAuth, (req, res) => {
    const now = Date.now();
    const orders = q.myOrders.all(res.locals.me.id).map((o) => ({
      ...o,
      daysLeft: o.rent_end ? Math.ceil((Date.parse(o.rent_end) - now) / 86400000) : null,
    }));
    res.render('my', { title: 'Мои книги', orders, notifications: q.notifications.all(res.locals.me.id) });
  });

  /** Находит активную аренду текущего пользователя или отвечает ошибкой. */
  function ownActiveRent(req, res) {
    const order = q.order.get(Number(req.params.id) || 0);
    if (!order || order.user_id !== res.locals.me.id) { h.notFound(res, 'Заказ не найден.'); return null; }
    if (order.type !== 'rent' || order.status !== 'active') {
      h.flash(req, 'error', 'Аренда уже завершена.');
      res.redirect('/my');
      return null;
    }
    return order;
  }

  router.post('/my/orders/:id/return', h.requireAuth, (req, res) => {
    const order = ownActiveRent(req, res);
    if (!order) return;
    transaction(db, () => {
      db.prepare("UPDATE orders SET status = 'returned', returned_at = ? WHERE id = ?").run(new Date().toISOString(), order.id);
      q.returnCopy.run(order.book_id);
    });
    h.flash(req, 'success', `Книга «${order.title}» возвращена. Спасибо!`);
    res.redirect('/my');
  });

  router.post('/my/orders/:id/extend', h.requireAuth, (req, res) => {
    const order = ownActiveRent(req, res);
    if (!order) return;
    const period = RENT_PERIODS[req.body.period];
    if (!period) {
      h.flash(req, 'error', 'Выберите срок продления.');
      return res.redirect('/my');
    }
    const book = q.book.get(order.book_id);
    const newEnd = addDays(new Date(order.rent_end), period.days).toISOString();
    db.prepare('UPDATE orders SET rent_end = ?, price = price + ? WHERE id = ?').run(newEnd, book[period.priceField], order.id);
    h.flash(req, 'success', `Аренда «${order.title}» продлена до ${req.app.locals.fmtDate(newEnd)}.`);
    res.redirect('/my');
  });

  router.post('/my/notifications/read', h.requireAuth, (req, res) => {
    db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
      .run(new Date().toISOString(), res.locals.me.id);
    res.redirect('/my');
  });

  return router;
};
