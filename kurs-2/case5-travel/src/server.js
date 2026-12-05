// Точка входа «Дневника путешествий».
const path = require('node:path');
const { openDb, seed } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'travel.db');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '..', 'data', 'uploads');
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!SESSION_SECRET) {
  console.warn('[travel] SESSION_SECRET не задан: используется случайный ключ, после перезапуска сессии сбросятся.');
}

const db = openDb(DB_PATH);
if (process.env.SEED !== 'false') seed(db);

createApp(db, { sessionSecret: SESSION_SECRET, uploadDir: UPLOAD_DIR }).listen(PORT, () => {
  console.log(`[travel] Сервер запущен: http://localhost:${PORT}`);
});
