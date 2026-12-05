// Точка входа книжного магазина.
const path = require('node:path');
const { openDb, seed } = require('./db');
const { createApp } = require('./app');
const { startReminderJob } = require('./reminders');

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'bookstore.db');
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!SESSION_SECRET) {
  console.warn('[bookstore] SESSION_SECRET не задан: используется случайный ключ, после перезапуска сессии сбросятся.');
}

const db = openDb(DB_PATH);
if (process.env.SEED !== 'false') seed(db);

// Фоновая задача: раз в час проверяет аренды и рассылает напоминания.
startReminderJob(db, Number(process.env.REMINDER_INTERVAL_MS) || 60 * 60 * 1000);

createApp(db, { sessionSecret: SESSION_SECRET }).listen(PORT, () => {
  console.log(`[bookstore] Сервер запущен: http://localhost:${PORT}`);
});
