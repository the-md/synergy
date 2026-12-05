// Express-приложение «Дневник путешествий».
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const multer = require('multer');
const { hashPassword, verifyPassword, csrf, verifyCsrf } = require('./security');
const { transaction, RATINGS, COSTS } = require('./db');

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PHOTOS = 10;
// Разрешены только растровые изображения. SVG не принимаем: он может содержать скрипты.
const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

const SORTS = {
  new: { label: 'Сначала свежие поездки', sql: 't.start_date DESC, t.id DESC' },
  old: { label: 'Сначала давние', sql: 't.start_date ASC, t.id ASC' },
  cheap: { label: 'Дешевле', sql: 'total_cost ASC' },
  expensive: { label: 'Дороже', sql: 'total_cost DESC' },
  rating: { label: 'Лучшая средняя оценка', sql: 'avg_rating DESC, t.start_date DESC' },
};

/** Проверяет поля поездки. Возвращает { data, error }. */
function parseTrip(body) {
  const num = (v) => (String(v ?? '').trim() === '' ? null : Number(String(v).replace(',', '.')));
  const lines = (v) => String(v || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 30).join('\n');
  const data = {
    title: String(body.title || '').trim(),
    place: String(body.place || '').trim(),
    country: String(body.country || '').trim() || 'Россия',
    lat: num(body.lat),
    lng: num(body.lng),
    start_date: String(body.start_date || ''),
    end_date: String(body.end_date || ''),
    description: String(body.description || '').trim(),
    heritage: lines(body.heritage),
    places_to_visit: lines(body.places_to_visit),
    is_public: body.is_public ? 1 : 0,
  };
  for (const k of Object.keys(COSTS)) data[k] = num(body[k]) ?? 0;
  for (const k of Object.keys(RATINGS)) data[k] = num(body[k]) ?? 3;

  if (data.title.length < 3 || data.title.length > 120) return { data, error: 'Название поездки: от 3 до 120 символов.' };
  if (data.place.length < 2 || data.place.length > 120) return { data, error: 'Укажите место (город или местность).' };
  if (data.country.length > 60) return { data, error: 'Слишком длинное название страны.' };
  if ((data.lat === null) !== (data.lng === null)) return { data, error: 'Укажите обе координаты или выберите точку на карте.' };
  if (data.lat !== null && !(Number.isFinite(data.lat) && Math.abs(data.lat) <= 90 && Number.isFinite(data.lng) && Math.abs(data.lng) <= 180)) {
    return { data, error: 'Неверные координаты: широта от -90 до 90, долгота от -180 до 180.' };
  }
  if (!DATE_RE.test(data.start_date) || !DATE_RE.test(data.end_date) || Number.isNaN(Date.parse(data.start_date)) || Number.isNaN(Date.parse(data.end_date))) {
    return { data, error: 'Укажите даты начала и окончания поездки.' };
  }
  if (data.end_date < data.start_date) return { data, error: 'Дата окончания раньше даты начала.' };
  if (data.description.length > 5000) return { data, error: 'Описание: не больше 5000 символов.' };
  for (const [k, label] of Object.entries(COSTS)) {
    if (!Number.isInteger(data[k]) || data[k] < 0 || data[k] > 10_000_000) return { data, error: `${label}: целое число рублей от 0.` };
  }
  for (const [k, label] of Object.entries(RATINGS)) {
    if (!Number.isInteger(data[k]) || data[k] < 1 || data[k] > 5) return { data, error: `Оценка «${label}» — от 1 до 5.` };
  }
  return { data, error: null };
}

function createApp(db, options = {}) {
  const uploadDir = options.uploadDir || path.join(__dirname, '..', 'data', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.locals.RATINGS = RATINGS;
  app.locals.COSTS = COSTS;
  app.locals.rub = (n) => `${Number(n).toLocaleString('ru-RU')} ₽`;
  app.locals.fmtDate = (d) => (d ? new Date(d + 'T00:00:00Z').toLocaleDateString('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }) : '');
  app.locals.days = (t) => Math.round((Date.parse(t.end_date) - Date.parse(t.start_date)) / 86400000) + 1;

  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use('/uploads', express.static(uploadDir, { maxAge: '7d' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(cookieSession({
    name: 'travel_session',
    keys: [options.sessionSecret || crypto.randomBytes(32).toString('hex')],
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
  }));
  app.use(csrf);

  const q = {
    userById: db.prepare('SELECT id, username FROM users WHERE id = ?'),
    userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
    trip: db.prepare('SELECT t.*, u.username FROM trips t JOIN users u ON u.id = t.user_id WHERE t.id = ?'),
    photos: db.prepare('SELECT * FROM photos WHERE trip_id = ? ORDER BY id'),
    photoCount: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE trip_id = ?'),
    addPhoto: db.prepare('INSERT INTO photos (trip_id, url) VALUES (?, ?)'),
  };

  app.use((req, res, next) => {
    res.locals.me = req.session.userId ? q.userById.get(req.session.userId) : null;
    if (req.session.userId && !res.locals.me) req.session.userId = null;
    res.locals.flash = req.session.flash || null;
    req.session.flash = null;
    res.locals.path = req.path;
    next();
  });

  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const meId = (res) => (res.locals.me ? res.locals.me.id : 0);
  const notFound = (res, message = 'Такой страницы нет.') => res.status(404).render('error', { title: 'Не найдено', message });
  const forbidden = (res, message = 'Недостаточно прав.') => res.status(403).render('error', { title: 'Доступ запрещён', message });
  function requireAuth(req, res, next) {
    if (res.locals.me) return next();
    flash(req, 'info', 'Войдите, чтобы продолжить.');
    res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  }

  // ---------- Загрузка фотографий ----------
  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadDir,
      // Имя файла случайное: исключает перезапись и подбор чужих путей.
      filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + IMAGE_TYPES[file.mimetype]),
    }),
    limits: { fileSize: 5 * 1024 * 1024, files: 6 },
    fileFilter: (req, file, cb) => (IMAGE_TYPES[file.mimetype]
      ? cb(null, true)
      : cb(Object.assign(new Error('Недопустимый тип файла'), { code: 'BAD_TYPE' }))),
  });
  const UPLOAD_ERRORS = {
    LIMIT_FILE_SIZE: 'Файл больше 5 МБ.',
    LIMIT_FILE_COUNT: 'За один раз можно загрузить не больше 6 фото.',
    LIMIT_UNEXPECTED_FILE: 'За один раз можно загрузить не больше 6 фото.',
    BAD_TYPE: 'Можно загружать только изображения JPG, PNG, WEBP или GIF.',
  };

  const removeFiles = (files = []) => files.forEach((f) => fs.rm(f.path, { force: true }, () => {}));
  const removeUrl = (url) => {
    if (url.startsWith('/uploads/')) fs.rm(path.join(uploadDir, path.basename(url)), { force: true }, () => {});
  };

  /** multer + проверка CSRF. Ошибки загрузки превращаются в req.uploadError, а не в 500. */
  function handleUpload(req, res, next) {
    upload.array('photos', 6)(req, res, (err) => {
      req.files = req.files || [];
      if (err) {
        removeFiles(req.files);
        req.files = [];
        req.uploadError = UPLOAD_ERRORS[err.code] || 'Не удалось загрузить фото.';
      }
      req.onCsrfFail = () => removeFiles(req.files);
      verifyCsrf(req, res, next);
    });
  }

  /** Список поездок с итоговой стоимостью, средней оценкой и обложкой. */
  function listTrips({ where = [], params = [], sort = 'new' }) {
    return db.prepare(`
      SELECT t.*, u.username,
        (t.cost_transport + t.cost_housing + t.cost_food + t.cost_other) AS total_cost,
        ROUND((t.rating_transport + t.rating_safety + t.rating_crowd + t.rating_nature) / 4.0, 1) AS avg_rating,
        (SELECT url FROM photos p WHERE p.trip_id = t.id ORDER BY p.id LIMIT 1) AS cover,
        (SELECT COUNT(*) FROM photos p WHERE p.trip_id = t.id) AS photo_count
      FROM trips t JOIN users u ON u.id = t.user_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${(SORTS[sort] || SORTS.new).sql}
      LIMIT 100`).all(...params);
  }

  const mapPoints = (trips) => JSON.stringify(trips.filter((t) => t.lat !== null)
    .map((t) => ({ id: t.id, title: t.title, place: t.place, lat: t.lat, lng: t.lng, user: t.username })));

  // ---------- Лента путешествий всех пользователей ----------
  app.get('/', (req, res) => {
    const sort = SORTS[req.query.sort] ? req.query.sort : 'new';
    const search = String(req.query.q || '').trim();
    const where = ['t.is_public = 1'];
    const params = [];
    if (search) {
      where.push('(t.title LIKE ? OR t.place LIKE ? OR t.country LIKE ? OR t.heritage LIKE ? OR t.places_to_visit LIKE ?)');
      params.push(...Array(5).fill(`%${search}%`));
    }
    const trips = listTrips({ where, params, sort });
    res.render('index', { title: 'Путешествия', trips, points: mapPoints(trips), sorts: SORTS, sort, search });
  });

  app.get('/my', requireAuth, (req, res) => {
    const trips = listTrips({ where: ['t.user_id = ?'], params: [meId(res)] });
    res.render('list', { title: 'Мои путешествия', heading: 'Мои путешествия', trips, points: mapPoints(trips), own: true });
  });

  app.get('/u/:username', (req, res) => {
    const user = q.userByName.get(req.params.username);
    if (!user) return notFound(res, 'Путешественник не найден.');
    const own = user.id === meId(res);
    const trips = listTrips({ where: own ? ['t.user_id = ?'] : ['t.user_id = ?', 't.is_public = 1'], params: [user.id] });
    res.render('list', { title: user.username, heading: `Путешествия @${user.username}`, trips, points: mapPoints(trips), own });
  });

  // ---------- Создание поездки ----------
  const emptyTrip = () => ({
    title: '', place: '', country: 'Россия', lat: null, lng: null, start_date: '', end_date: '', description: '',
    heritage: '', places_to_visit: '', is_public: 1, cost_transport: 0, cost_housing: 0, cost_food: 0, cost_other: 0,
    rating_transport: 3, rating_safety: 3, rating_crowd: 3, rating_nature: 3,
  });

  app.get('/trips/new', requireAuth, (req, res) => {
    res.render('trip-form', { title: 'Новое путешествие', error: null, trip: emptyTrip(), photos: [], action: '/trips' });
  });

  app.post('/trips', requireAuth, handleUpload, (req, res) => {
    const { data, error } = parseTrip(req.body);
    const err = req.uploadError || error;
    if (err) {
      removeFiles(req.files);
      return res.status(400).render('trip-form', { title: 'Новое путешествие', error: err, trip: data, photos: [], action: '/trips' });
    }
    const id = transaction(db, () => {
      const tripId = Number(db.prepare(`INSERT INTO trips (user_id, title, place, country, lat, lng, start_date, end_date, description,
          cost_transport, cost_housing, cost_food, cost_other, heritage, places_to_visit,
          rating_transport, rating_safety, rating_crowd, rating_nature, is_public)
        VALUES (:user_id, :title, :place, :country, :lat, :lng, :start_date, :end_date, :description,
          :cost_transport, :cost_housing, :cost_food, :cost_other, :heritage, :places_to_visit,
          :rating_transport, :rating_safety, :rating_crowd, :rating_nature, :is_public)`)
        .run({ ...data, user_id: meId(res) }).lastInsertRowid);
      for (const f of req.files) q.addPhoto.run(tripId, '/uploads/' + f.filename);
      return tripId;
    });
    flash(req, 'success', 'Путешествие сохранено!');
    res.redirect('/trips/' + id);
  });

  // ---------- Просмотр ----------
  app.get('/trips/:id', (req, res) => {
    const trip = q.trip.get(Number(req.params.id) || 0);
    if (!trip || (!trip.is_public && trip.user_id !== meId(res))) return notFound(res, 'Путешествие не найдено.');
    const total = Object.keys(COSTS).reduce((s, k) => s + trip[k], 0);
    res.render('trip', { title: trip.title, trip, total, photos: q.photos.all(trip.id), isMine: trip.user_id === meId(res) });
  });

  /** Загружает поездку текущего пользователя или отвечает 404/403. */
  function ownTrip(req, res) {
    const trip = q.trip.get(Number(req.params.id) || 0);
    if (!trip) { notFound(res, 'Путешествие не найдено.'); return null; }
    if (trip.user_id !== meId(res)) { forbidden(res, 'Изменять можно только свои путешествия.'); return null; }
    return trip;
  }

  // ---------- Редактирование ----------
  app.get('/trips/:id/edit', requireAuth, (req, res) => {
    const trip = ownTrip(req, res);
    if (!trip) return;
    res.render('trip-form', { title: 'Редактирование', error: null, trip, photos: q.photos.all(trip.id), action: `/trips/${trip.id}` });
  });

  app.post('/trips/:id', requireAuth, handleUpload, (req, res) => {
    const trip = ownTrip(req, res);
    if (!trip) return removeFiles(req.files);
    const { data, error } = parseTrip(req.body);
    const toDelete = [].concat(req.body.delete_photos || []).map(Number);
    const photos = q.photos.all(trip.id);
    const remaining = photos.filter((p) => !toDelete.includes(p.id)).length;
    let err = req.uploadError || error;
    if (!err && remaining + req.files.length > MAX_PHOTOS) err = `У поездки может быть не больше ${MAX_PHOTOS} фото.`;
    if (err) {
      removeFiles(req.files);
      return res.status(400).render('trip-form', { title: 'Редактирование', error: err, trip: { ...data, id: trip.id }, photos, action: `/trips/${trip.id}` });
    }
    transaction(db, () => {
      db.prepare(`UPDATE trips SET title = :title, place = :place, country = :country, lat = :lat, lng = :lng,
          start_date = :start_date, end_date = :end_date, description = :description,
          cost_transport = :cost_transport, cost_housing = :cost_housing, cost_food = :cost_food, cost_other = :cost_other,
          heritage = :heritage, places_to_visit = :places_to_visit, rating_transport = :rating_transport,
          rating_safety = :rating_safety, rating_crowd = :rating_crowd, rating_nature = :rating_nature,
          is_public = :is_public, updated_at = datetime('now') WHERE id = :id`).run({ ...data, id: trip.id });
      for (const p of photos.filter((ph) => toDelete.includes(ph.id))) {
        db.prepare('DELETE FROM photos WHERE id = ?').run(p.id);
        removeUrl(p.url);
      }
      for (const f of req.files) q.addPhoto.run(trip.id, '/uploads/' + f.filename);
    });
    flash(req, 'success', 'Изменения сохранены.');
    res.redirect('/trips/' + trip.id);
  });

  app.post('/trips/:id/delete', requireAuth, (req, res) => {
    const trip = ownTrip(req, res);
    if (!trip) return;
    const photos = q.photos.all(trip.id);
    db.prepare('DELETE FROM trips WHERE id = ?').run(trip.id); // фото в БД удалятся каскадно
    photos.forEach((p) => removeUrl(p.url)); // а файлы — вручную
    flash(req, 'info', 'Путешествие удалено.');
    res.redirect('/my');
  });

  // ---------- Регистрация и вход ----------
  app.get('/register', (req, res) => res.render('register', { title: 'Регистрация', error: null, form: {} }));
  app.post('/register', (req, res) => {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    let error = null;
    if (!USERNAME_RE.test(username)) error = 'Логин: 3–20 символов, латинские буквы, цифры и «_».';
    else if (password.length < 6) error = 'Пароль должен быть не короче 6 символов.';
    else if (password !== String(req.body.password2 || '')) error = 'Пароли не совпадают.';
    else if (q.userByName.get(username)) error = 'Такой логин уже занят.';
    if (error) return res.status(400).render('register', { title: 'Регистрация', error, form: { username } });
    const id = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(username, hashPassword(password)).lastInsertRowid;
    req.session.userId = Number(id);
    flash(req, 'success', `Добро пожаловать, ${username}! Добавьте первое путешествие.`);
    res.redirect('/my');
  });

  app.get('/login', (req, res) => res.render('login', { title: 'Вход', error: null, form: {}, next: req.query.next || '' }));
  app.post('/login', (req, res) => {
    const username = String(req.body.username || '').trim();
    const user = q.userByName.get(username);
    const nextUrl = String(req.body.next || '');
    if (!user || !verifyPassword(String(req.body.password || ''), user.password_hash)) {
      return res.status(401).render('login', { title: 'Вход', error: 'Неверный логин или пароль.', form: { username }, next: nextUrl });
    }
    req.session.userId = user.id;
    flash(req, 'success', `Вы вошли как ${user.username}.`);
    res.redirect(nextUrl.startsWith('/') && !nextUrl.startsWith('//') ? nextUrl : '/');
  });
  app.post('/logout', (req, res) => {
    req.session = null;
    res.redirect('/');
  });

  app.use((req, res) => notFound(res));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).render('error', { title: 'Ошибка сервера', message: 'Что-то пошло не так. Попробуйте ещё раз.' });
  });
  return app;
}

module.exports = { createApp, parseTrip };
