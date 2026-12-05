// Автотесты книжного магазина: каталог, покупка, аренда, админка и напоминания.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { openDb, seed, addDays } = require('../src/db');
const { createApp } = require('../src/app');
const { runReminders } = require('../src/reminders');
const { parseBook } = require('../src/routes/admin');
const { makeClient } = require('../test-utils/client');

let server;
let base;
let db;

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db); // демо-данные: admin/admin123, demo/demo123, 14 книг
  server = createApp(db, { sessionSecret: 'test' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => server.close());

const bookId = (title) => db.prepare('SELECT id FROM books WHERE title = ?').get(title).id;
const stock = (id) => db.prepare('SELECT stock FROM books WHERE id = ?').get(id).stock;

test('каталог: фильтр по категории, автору и году, сортировка по году', async () => {
  const c = makeClient(base);
  let page = (await c.get('/?category=' + encodeURIComponent('Детектив'))).text;
  assert.match(page, /Собака Баскервилей/);
  assert.doesNotMatch(page, /Дюна/);

  page = (await c.get('/?author=' + encodeURIComponent('Аркадий и Борис Стругацкие'))).text;
  assert.match(page, /Пикник на обочине/);
  assert.doesNotMatch(page, /Мастер и Маргарита/);

  page = (await c.get('/?yearFrom=2000&yearTo=2020')).text;
  assert.match(page, /Чистый код/);
  assert.doesNotMatch(page, /Преступление и наказание/);

  page = (await c.get('/?sort=year_asc')).text;
  assert.ok(page.indexOf('Преступление и наказание') < page.indexOf('Грокаем алгоритмы'), 'старые книги идут первыми');
});

test('гость не может купить книгу', async () => {
  const r = await makeClient(base).post(`/books/${bookId('1984')}/buy`);
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/login/);
});

test('покупка уменьшает остаток и попадает в историю', async () => {
  const c = makeClient(base);
  await c.register('alice');
  const id = bookId('1984');
  const before = stock(id);
  await c.post(`/books/${id}/buy`);
  assert.equal(stock(id), before - 1);
  assert.match((await c.get('/my')).text, /куплена/);
});

test('аренда на 2 недели / месяц / 3 месяца считает дату окончания', async () => {
  const c = makeClient(base);
  await c.register('alice');
  for (const [title, period, days] of [['1984', '2w', 14], ['Мы', '1m', 30], ['Дюна', '3m', 90]]) {
    await c.post(`/books/${bookId(title)}/rent`, { period });
    const o = db.prepare("SELECT * FROM orders WHERE book_id = ? AND status = 'active' ORDER BY id DESC").get(bookId(title));
    const diff = Math.round((Date.parse(o.rent_end) - Date.parse(o.created_at)) / 86400000);
    assert.equal(diff, days, `${title}: срок ${period}`);
  }
});

test('нельзя арендовать одну книгу дважды; возврат возвращает экземпляр', async () => {
  const c = makeClient(base);
  await c.register('alice');
  const id = bookId('Мы');
  const before = stock(id);
  await c.post(`/books/${id}/rent`, { period: '2w' });
  await c.post(`/books/${id}/rent`, { period: '2w' });
  assert.equal(stock(id), before - 1, 'второй раз не списывается');
  const order = db.prepare("SELECT id FROM orders WHERE book_id = ? AND status = 'active'").get(id);
  await c.post(`/my/orders/${order.id}/return`);
  assert.equal(stock(id), before);
});

test('книгу без экземпляров и недоступную книгу заказать нельзя', async () => {
  const c = makeClient(base);
  await c.register('alice');
  const id = bookId('1984');
  db.prepare('UPDATE books SET stock = 0 WHERE id = ?').run(id);
  await c.post(`/books/${id}/buy`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders WHERE book_id = ?').get(id).n, 0);

  const unavailable = bookId('Совершенный код');
  await c.post(`/books/${unavailable}/rent`, { period: '1m' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders WHERE book_id = ?').get(unavailable).n, 0);
});

test('скрытая книга не видна покупателю, но видна администратору', async () => {
  const id = bookId('Маленький принц');
  db.prepare("UPDATE books SET status = 'hidden' WHERE id = ?").run(id);
  const user = makeClient(base);
  assert.doesNotMatch((await user.get('/')).text, /Маленький принц/);
  assert.equal((await user.get('/books/' + id)).status, 404);
  const admin = makeClient(base);
  await admin.login('admin', 'admin123');
  assert.equal((await admin.get('/books/' + id)).status, 200);
});

test('админка недоступна обычному пользователю', async () => {
  const c = makeClient(base);
  await c.login('demo', 'demo123');
  assert.equal((await c.get('/admin')).status, 403);
  assert.equal((await c.post('/admin/books', { title: 'x' })).status, 403);
});

test('администратор добавляет книгу, меняет цену, статус и наличие', async () => {
  const admin = makeClient(base);
  await admin.login('admin', 'admin123');
  const r = await admin.post('/admin/books', {
    title: 'Тестовая книга', author: 'Иван Тестов', category: 'Роман', year: '2020',
    description: '', price: '1000', rent_2w: '', rent_1m: '', rent_3m: '', stock: '2', status: 'available',
  });
  assert.equal(r.status, 302);
  const book = db.prepare("SELECT * FROM books WHERE title = 'Тестовая книга'").get();
  assert.equal(book.rent_2w, 150, 'цена аренды рассчитана автоматически');
  await admin.post(`/admin/books/${book.id}/quick`, { price: '1200', stock: '5', status: 'unavailable' });
  const updated = db.prepare('SELECT * FROM books WHERE id = ?').get(book.id);
  assert.deepEqual([updated.price, updated.stock, updated.status], [1200, 5, 'unavailable']);
});

test('книгу с заказами удалить нельзя (сохраняется история)', async () => {
  const admin = makeClient(base);
  await admin.login('admin', 'admin123');
  const id = bookId('Дюна'); // у демо-пользователя есть аренда
  await admin.post(`/admin/books/${id}/delete`);
  assert.ok(db.prepare('SELECT id FROM books WHERE id = ?').get(id));
});

test('проверка полей книги', () => {
  assert.match(parseBook({ title: '', author: 'Автор', category: 'Роман', year: 2000, price: 1, stock: 1, status: 'available' }).error, /название/i);
  assert.match(parseBook({ title: 'A', author: 'Автор', category: 'Роман', year: 3000, price: 1, stock: 1, status: 'available' }).error, /Год/);
  assert.match(parseBook({ title: 'A', author: 'Автор', category: 'Роман', year: 2000, price: -5, stock: 1, status: 'available' }).error, /Цена/);
  assert.equal(parseBook({ title: 'A', author: 'Автор', category: 'Роман', year: 2000, price: 100, stock: 1, status: 'available' }).error, null);
});

test('автонапоминание: за 3 дня до конца аренды и закрытие просроченной', () => {
  const user = db.prepare("SELECT id FROM users WHERE username = 'reader'").get().id;
  const id = bookId('1984');
  const now = new Date('2026-03-01T12:00:00Z');
  const addRent = db.prepare(`INSERT INTO orders (user_id, book_id, type, period, price, status, created_at, rent_end)
    VALUES (?, ?, 'rent', '2w', 100, 'active', ?, ?)`);
  const soon = Number(addRent.run(user, id, addDays(now, -12).toISOString(), addDays(now, 2).toISOString()).lastInsertRowid);
  const late = Number(addRent.run(user, id, addDays(now, -20).toISOString(), addDays(now, -1).toISOString()).lastInsertRowid);
  const far = Number(addRent.run(user, id, now.toISOString(), addDays(now, 25).toISOString()).lastInsertRowid);
  db.prepare('DELETE FROM notifications').run();
  const before = stock(id);

  runReminders(db, now);
  const notes = (orderId) => db.prepare('SELECT kind FROM notifications WHERE order_id = ?').all(orderId).map((n) => n.kind);
  assert.equal(notes(soon).length, 1, 'напоминание о скором окончании');
  assert.match(notes(soon)[0], /^rent_ending/);
  assert.deepEqual(notes(late), ['rent_expired']);
  assert.deepEqual(notes(far), [], 'далёкая аренда не трогается');
  assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(late).status, 'expired');
  assert.equal(stock(id), before + 1, 'экземпляр вернулся в наличие');

  runReminders(db, now);
  assert.equal(notes(soon).length, 1, 'повторный запуск не дублирует напоминание');
});
