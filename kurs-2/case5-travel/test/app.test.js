// Автотесты «Дневника путешествий».
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/db');
const { createApp, parseTrip } = require('../src/app');
const { makeClient } = require('../test-utils/client');

// Минимальный корректный PNG 1×1 пиксель.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let server;
let base;
let db;
let uploadDir;

beforeEach(async () => {
  db = openDb(':memory:');
  uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'travel-test-'));
  server = createApp(db, { sessionSecret: 'test', uploadDir }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => {
  server.close();
  fs.rmSync(uploadDir, { recursive: true, force: true });
});

const TRIP = {
  title: 'Поездка в Казань', place: 'Казань', country: 'Россия', lat: '55.7983', lng: '49.1064',
  start_date: '2025-05-02', end_date: '2025-05-05', description: 'Кремль и набережная',
  heritage: 'Казанский кремль\nКул-Шариф', places_to_visit: 'Улица Баумана',
  cost_transport: '6400', cost_housing: '9000', cost_food: '5200', cost_other: '2500',
  rating_transport: '5', rating_safety: '4', rating_crowd: '2', rating_nature: '3', is_public: '1',
};

async function createTrip(c, fields = {}, files = []) {
  const r = await c.postMultipart('/trips', { ...TRIP, ...fields }, files);
  assert.equal(r.status, 302, r.text.match(/flash--error">([^<]+)/)?.[1]);
  return Number(r.location.split('/').pop());
}

test('пользователь создаёт путешествие с геопозицией, стоимостью, оценками и фото', async () => {
  const c = makeClient(base);
  await c.register('alice');
  const id = await createTrip(c, {}, [{ name: 'kazan.png', type: 'image/png', data: PNG }]);
  const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(id);
  assert.equal(trip.lat, 55.7983);
  assert.equal(trip.cost_housing, 9000);
  assert.equal(trip.rating_safety, 4);

  const photos = db.prepare('SELECT * FROM photos WHERE trip_id = ?').all(id);
  assert.equal(photos.length, 1);
  assert.ok(fs.existsSync(path.join(uploadDir, path.basename(photos[0].url))), 'файл сохранён на диск');

  const page = (await c.get('/trips/' + id)).text;
  assert.match(page, /23\s100/, 'итоговая стоимость 6400+9000+5200+2500');
  assert.match(page, /Казанский кремль/);
  assert.match(page, /Улица Баумана/);
  assert.match(page, /★★★★☆/, 'оценка безопасности 4 из 5');
});

test('другие пользователи видят публичные путешествия, но не приватные', async () => {
  const alice = makeClient(base);
  await alice.register('alice');
  await createTrip(alice, { title: 'Открытая поездка' });
  const hidden = await createTrip(alice, { title: 'Личная поездка', is_public: '' });

  const bob = makeClient(base);
  await bob.register('bob');
  const feed = (await bob.get('/')).text;
  assert.match(feed, /Открытая поездка/);
  assert.doesNotMatch(feed, /Личная поездка/);
  assert.equal((await bob.get('/trips/' + hidden)).status, 404);
  assert.match((await alice.get('/my')).text, /Личная поездка/, 'автор видит свою приватную поездку');
  assert.match((await bob.get('/u/alice')).text, /Открытая поездка/);
});

test('редактировать и удалять можно только свои путешествия; файлы удаляются', async () => {
  const alice = makeClient(base);
  await alice.register('alice');
  const id = await createTrip(alice, {}, [{ name: 'a.png', type: 'image/png', data: PNG }]);
  const file = path.join(uploadDir, path.basename(db.prepare('SELECT url FROM photos WHERE trip_id = ?').get(id).url));

  const bob = makeClient(base);
  await bob.register('bob');
  assert.equal((await bob.postMultipart(`/trips/${id}`, { ...TRIP, title: 'Взлом' })).status, 403);
  assert.equal((await bob.post(`/trips/${id}/delete`)).status, 403);

  const r = await alice.postMultipart(`/trips/${id}`, { ...TRIP, title: 'Новое название' });
  assert.equal(r.status, 302);
  assert.equal(db.prepare('SELECT title FROM trips WHERE id = ?').get(id).title, 'Новое название');

  await alice.post(`/trips/${id}/delete`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trips').get().n, 0);
  await new Promise((resolve) => setTimeout(resolve, 50)); // удаление файла асинхронное
  assert.ok(!fs.existsSync(file), 'файл фото удалён с диска');
});

test('загрузка не-изображения отклоняется и файл не остаётся на диске', async () => {
  const c = makeClient(base);
  await c.register('alice');
  const r = await c.postMultipart('/trips', TRIP, [{ name: 'evil.html', type: 'text/html', data: Buffer.from('<script>') }]);
  assert.equal(r.status, 400);
  assert.match(r.text, /только изображения/);
  assert.equal(fs.readdirSync(uploadDir).length, 0);
});

test('multipart-форма без CSRF-токена отклоняется, загруженный файл удаляется', async () => {
  const c = makeClient(base);
  await c.register('alice');
  const r = await c.postMultipart('/trips', TRIP, [{ name: 'a.png', type: 'image/png', data: PNG }], { csrf: false });
  assert.equal(r.status, 403);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fs.readdirSync(uploadDir).length, 0);
});

test('поиск и сортировка по стоимости', async () => {
  const c = makeClient(base);
  await c.register('alice');
  await createTrip(c, { title: 'Дорогая', place: 'Сочи', cost_housing: '90000' });
  await createTrip(c, { title: 'Дешёвая', place: 'Оренбург', cost_transport: '0', cost_housing: '0', cost_food: '100', cost_other: '0' });
  const sorted = (await c.get('/?sort=cheap')).text;
  assert.ok(sorted.indexOf('Дешёвая') < sorted.indexOf('Дорогая'));
  const found = (await c.get('/?q=' + encodeURIComponent('Сочи'))).text;
  assert.match(found, /Дорогая/);
  assert.doesNotMatch(found, /Дешёвая/);
});

test('проверка полей поездки', () => {
  assert.match(parseTrip({ ...TRIP, end_date: '2025-05-01' }).error, /раньше/);
  assert.match(parseTrip({ ...TRIP, lat: '95' }).error, /координаты/i);
  assert.match(parseTrip({ ...TRIP, lng: '' }).error, /обе координаты/);
  assert.match(parseTrip({ ...TRIP, rating_safety: '7' }).error, /Безопасность/);
  assert.match(parseTrip({ ...TRIP, cost_food: '-1' }).error, /Питание/);
  assert.equal(parseTrip({ ...TRIP, lat: '', lng: '' }).error, null, 'координаты необязательны');
  assert.equal(parseTrip({ ...TRIP, lat: '55,79', lng: '49,10' }).data.lat, 55.79, 'запятая как разделитель');
});

test('гость не может создать путешествие', async () => {
  const r = await makeClient(base).get('/trips/new');
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/login/);
});
