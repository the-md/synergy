// Автотесты основных сценариев блога (встроенный в Node.js раннер node:test).
// Каждый тест поднимает приложение с чистой базой в памяти.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { makeClient } = require('../test-utils/client');

let server;
let base;

beforeEach(async () => {
  const app = createApp(openDb(':memory:'), { sessionSecret: 'test' });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(() => server.close());

const client = () => makeClient(base);

async function createPost(c, data) {
  const r = await c.post('/posts', { visibility: 'public', tags: '', ...data });
  assert.equal(r.status, 302);
  return Number(r.location.split('/').pop());
}

test('регистрация, выход и вход', async () => {
  const c = client();
  await c.register('alice');
  assert.match((await c.get('/')).text, /@alice/);
  await c.post('/logout');
  assert.doesNotMatch((await c.get('/')).text, /@alice/);
  const bad = await c.post('/login', { username: 'alice', password: 'wrong' });
  assert.equal(bad.status, 401);
  const ok = await c.post('/login', { username: 'alice', password: 'secret1' });
  assert.equal(ok.status, 302);
});

test('валидация регистрации и уникальность логина', async () => {
  const c = client();
  assert.equal((await c.post('/register', { username: 'a', password: 'secret1', password2: 'secret1' })).status, 400);
  assert.equal((await c.post('/register', { username: 'bob', password: '123', password2: '123' })).status, 400);
  await c.register('bob');
  const dup = await client().post('/register', { username: 'BOB', password: 'secret1', password2: 'secret1' });
  assert.equal(dup.status, 400, 'логин не должен повторяться без учёта регистра');
});

test('POST без CSRF-токена отклоняется', async () => {
  const res = await fetch(base + '/register', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'username=evil&password=secret1&password2=secret1',
  });
  assert.equal(res.status, 403);
});

test('создание поста с тегами и фильтрация по тегу', async () => {
  const c = client();
  await c.register('alice');
  const id = await createPost(c, { title: 'Про CSS', body: 'Текст', tags: 'CSS, Вёрстка, css' });
  const page = (await c.get('/posts/' + id)).text;
  assert.match(page, /#css/);
  assert.match(page, /#вёрстка/);
  await createPost(c, { title: 'Про SQL', body: 'Текст', tags: 'sql' });
  const filtered = (await c.get('/?tag=css')).text;
  assert.match(filtered, /Про CSS/);
  assert.doesNotMatch(filtered, /Про SQL/);
});

test('редактировать и удалять пост может только автор', async () => {
  const alice = client();
  await alice.register('alice');
  const id = await createPost(alice, { title: 'Исходный', body: 'Текст' });

  const bob = client();
  await bob.register('bob');
  assert.equal((await bob.post(`/posts/${id}/edit`, { title: 'Взлом', body: 'x', visibility: 'public' })).status, 403);
  assert.equal((await bob.post(`/posts/${id}/delete`)).status, 403);

  await alice.post(`/posts/${id}/edit`, { title: 'Исправленный', body: 'Новый текст', visibility: 'public', tags: '' });
  assert.match((await alice.get('/posts/' + id)).text, /Исправленный/);
  await alice.post(`/posts/${id}/delete`);
  assert.equal((await alice.get('/posts/' + id)).status, 404);
});

test('скрытый пост открывается только после одобрения запроса', async () => {
  const alice = client();
  await alice.register('alice');
  const id = await createPost(alice, { title: 'Секрет', body: 'Тайное содержимое', visibility: 'request' });

  const bob = client();
  await bob.register('bob');
  let page = (await bob.get('/posts/' + id)).text;
  assert.match(page, /Секрет/, 'заголовок виден');
  assert.doesNotMatch(page, /Тайное содержимое/, 'текст скрыт');
  assert.equal((await bob.post(`/posts/${id}/comments`, { body: 'привет' })).status, 403);

  await bob.post(`/posts/${id}/request`);
  assert.match((await alice.get('/requests')).text, /@bob/);
  const bobId = 2;
  await alice.post(`/requests/${id}/${bobId}/approve`);

  page = (await bob.get('/posts/' + id)).text;
  assert.match(page, /Тайное содержимое/);
});

test('лента формируется по подпискам', async () => {
  const alice = client();
  await alice.register('alice');
  await createPost(alice, { title: 'Пост Алисы', body: 'a' });
  const carl = client();
  await carl.register('carl');
  await createPost(carl, { title: 'Пост Карла', body: 'c' });

  const bob = client();
  await bob.register('bob');
  assert.doesNotMatch((await bob.get('/feed')).text, /Пост Алисы/);
  await bob.post('/u/alice/subscribe');
  const feed = (await bob.get('/feed')).text;
  assert.match(feed, /Пост Алисы/);
  assert.doesNotMatch(feed, /Пост Карла/);
  await bob.post('/u/alice/unsubscribe');
  assert.doesNotMatch((await bob.get('/feed')).text, /Пост Алисы/);
});

test('комментарии: добавление и удаление', async () => {
  const alice = client();
  await alice.register('alice');
  const id = await createPost(alice, { title: 'Обсуждение', body: 'x' });
  const bob = client();
  await bob.register('bob');
  await bob.post(`/posts/${id}/comments`, { body: 'Отличный пост!' });
  assert.match((await alice.get('/posts/' + id)).text, /Отличный пост!/);
  // Автор поста может удалить чужой комментарий в своём посте.
  await alice.post('/comments/1/delete');
  assert.doesNotMatch((await alice.get('/posts/' + id)).text, /Отличный пост!/);
});

test('гость перенаправляется на вход при попытке написать пост', async () => {
  const r = await client().get('/posts/new');
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/login/);
});

test('HTML в тексте поста экранируется (защита от XSS)', async () => {
  const c = client();
  await c.register('alice');
  const id = await createPost(c, { title: 'XSS', body: '<script>alert(1)</script>' });
  const page = (await c.get('/posts/' + id)).text;
  assert.doesNotMatch(page, /<script>alert/);
  assert.match(page, /&lt;script&gt;/);
});
