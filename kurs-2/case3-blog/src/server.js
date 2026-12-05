// Точка входа: открывает базу, при необходимости заполняет демо-данными и запускает сервер.
const path = require('node:path');
const { openDb, seed } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'blog.db');
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!SESSION_SECRET) {
  console.warn('[blog] SESSION_SECRET не задан: используется случайный ключ, после перезапуска сессии сбросятся.');
}

const db = openDb(DB_PATH);
if (process.env.SEED !== 'false') seed(db);

const app = createApp(db, { sessionSecret: SESSION_SECRET });
app.listen(PORT, () => {
  console.log(`[blog] Сервер запущен: http://localhost:${PORT}`);
});
