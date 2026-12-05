// Сборка Express-приложения книжного магазина: общие настройки, авторизация и подключение маршрутов.
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const { hashPassword, verifyPassword, csrf } = require('./security');
const { RENT_PERIODS, BOOK_STATUSES } = require('./db');
const shopRoutes = require('./routes/shop');
const adminRoutes = require('./routes/admin');

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

function createApp(db, options = {}) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Помощники для шаблонов.
  app.locals.RENT_PERIODS = RENT_PERIODS;
  app.locals.BOOK_STATUSES = BOOK_STATUSES;
  app.locals.rub = (n) => `${Number(n).toLocaleString('ru-RU')} ₽`;
  app.locals.fmtDate = (iso) => (iso
    ? new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric' })
    : '—');
  app.locals.fmtDateTime = (iso) => (iso
    ? new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '—');
  // Цвет обложки вычисляется из названия: у каждой книги своя, но стабильная «обложка».
  app.locals.coverHue = (title) => [...String(title)].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);

  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(cookieSession({
    name: 'books_session',
    keys: [options.sessionSecret || crypto.randomBytes(32).toString('hex')],
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
  }));
  app.use(csrf);

  const userById = db.prepare('SELECT id, username, role FROM users WHERE id = ?');
  const unreadCount = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL');

  app.use((req, res, next) => {
    res.locals.me = req.session.userId ? userById.get(req.session.userId) : null;
    if (req.session.userId && !res.locals.me) req.session.userId = null;
    res.locals.flash = req.session.flash || null;
    req.session.flash = null;
    res.locals.unread = res.locals.me ? unreadCount.get(res.locals.me.id).n : 0;
    res.locals.path = req.path;
    next();
  });

  // Общие помощники для модулей маршрутов.
  const h = {
    flash: (req, type, text) => { req.session.flash = { type, text }; },
    requireAuth(req, res, next) {
      if (res.locals.me) return next();
      h.flash(req, 'info', 'Войдите, чтобы продолжить.');
      res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
    },
    requireAdmin(req, res, next) {
      if (!res.locals.me) return h.requireAuth(req, res, next);
      if (res.locals.me.role !== 'admin') return h.forbidden(res, 'Раздел доступен только администратору.');
      next();
    },
    forbidden: (res, message = 'Недостаточно прав.') => res.status(403).render('error', { title: 'Доступ запрещён', message }),
    notFound: (res, message = 'Такой страницы нет.') => res.status(404).render('error', { title: 'Не найдено', message }),
  };

  // ---------- Регистрация и вход ----------
  const userByName = db.prepare('SELECT * FROM users WHERE username = ?');

  app.get('/register', (req, res) => res.render('register', { title: 'Регистрация', error: null, form: {} }));
  app.post('/register', (req, res) => {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    let error = null;
    if (!USERNAME_RE.test(username)) error = 'Логин: 3–20 символов, латинские буквы, цифры и «_».';
    else if (password.length < 6) error = 'Пароль должен быть не короче 6 символов.';
    else if (password !== String(req.body.password2 || '')) error = 'Пароли не совпадают.';
    else if (userByName.get(username)) error = 'Такой логин уже занят.';
    if (error) return res.status(400).render('register', { title: 'Регистрация', error, form: { username } });
    // Через регистрацию создаётся только обычный пользователь — роль admin выдать себе нельзя.
    const id = db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'user')")
      .run(username, hashPassword(password)).lastInsertRowid;
    req.session.userId = Number(id);
    h.flash(req, 'success', `Добро пожаловать, ${username}!`);
    res.redirect('/');
  });

  app.get('/login', (req, res) => res.render('login', { title: 'Вход', error: null, form: {}, next: req.query.next || '' }));
  app.post('/login', (req, res) => {
    const username = String(req.body.username || '').trim();
    const user = userByName.get(username);
    const nextUrl = String(req.body.next || '');
    if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
      return res.status(401).render('login', { title: 'Вход', error: 'Неверный логин или пароль.', form: { username }, next: nextUrl });
    }
    req.session.userId = user.id;
    h.flash(req, 'success', user.role === 'admin' ? 'Вы вошли как администратор.' : `Вы вошли как ${user.username}.`);
    const fallback = user.role === 'admin' ? '/admin' : '/';
    res.redirect(nextUrl.startsWith('/') && !nextUrl.startsWith('//') ? nextUrl : fallback);
  });
  app.post('/logout', (req, res) => {
    req.session = null;
    res.redirect('/');
  });

  app.use(shopRoutes(db, h));
  app.use('/admin', adminRoutes(db, h));

  app.use((req, res) => h.notFound(res));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).render('error', { title: 'Ошибка сервера', message: 'Что-то пошло не так. Попробуйте ещё раз.' });
  });
  return app;
}

module.exports = { createApp };
