// Вспомогательные функции безопасности: хеширование паролей и защита от CSRF.
const crypto = require('node:crypto');

/**
 * Хеширует пароль алгоритмом scrypt со случайной «солью».
 * Пароль в открытом виде в базе не хранится никогда.
 */
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}

/** Проверяет пароль; сравнение за постоянное время защищает от атак по времени. */
function verifyPassword(password, stored) {
  const [algo, saltHex, hashHex] = String(stored).split(':');
  if (algo !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

/**
 * Middleware CSRF-защиты: у каждой сессии есть секретный токен,
 * который вставляется скрытым полем во все формы. POST без верного токена отклоняется,
 * поэтому сторонний сайт не сможет отправить форму от имени пользователя.
 */
function csrf(req, res, next) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session.csrf;
  if (req.method === 'POST') {
    const token = req.body && req.body._csrf;
    if (!token || token !== req.session.csrf) {
      return res.status(403).render('error', { title: 'Ошибка', message: 'Форма устарела. Обновите страницу и попробуйте снова.' });
    }
  }
  next();
}

module.exports = { hashPassword, verifyPassword, csrf };
