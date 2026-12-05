// Мини-клиент для тестов: хранит cookie как браузер и подставляет CSRF-токен в формы.
const assert = require('node:assert/strict');

function makeClient(base) {
  const jar = new Map();

  async function raw(method, url, body) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    // Для FormData заголовок с boundary fetch выставит сам.
    if (body && !(body instanceof FormData)) headers['content-type'] = 'application/x-www-form-urlencoded';
    const res = await fetch(base + url, { method, headers, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  }

  async function request(method, url, form) {
    if (!form) return raw(method, url);
    // Берём свежий CSRF-токен со страницы, как это сделал бы браузер.
    const page = await raw('GET', '/login');
    const token = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    return raw(method, url, new URLSearchParams({ _csrf: token, ...form }));
  }

  /** Отправка multipart-формы с файлами: files = [{ name, type, data }]. */
  async function postMultipart(url, fields = {}, files = [], { csrf = true } = {}) {
    const fd = new FormData();
    if (csrf) {
      const page = await raw('GET', '/login');
      fd.append('_csrf', page.text.match(/name="_csrf" value="([^"]+)"/)[1]);
    }
    for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((item) => fd.append(k, String(item)));
    for (const f of files) fd.append('photos', new Blob([f.data], { type: f.type }), f.name);
    return raw('POST', url, fd);
  }

  return {
    get: (url) => request('GET', url),
    post: (url, form = {}) => request('POST', url, form),
    postMultipart,
    async login(username, password) {
      const r = await request('POST', '/login', { username, password });
      assert.equal(r.status, 302, 'вход должен перенаправлять');
      return r;
    },
    async register(username, password = 'secret1') {
      const r = await request('POST', '/register', { username, password, password2: password });
      assert.equal(r.status, 302, 'регистрация должна перенаправлять');
      return r;
    },
  };
}

module.exports = { makeClient };
