// Создание Express-приложения блога. Вынесено отдельно от server.js,
// чтобы автотесты могли поднимать приложение с отдельной базой в памяти.
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const { hashPassword, verifyPassword, csrf } = require('./security');
const { transaction, parseTags, setPostTags } = require('./db');

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

// Варианты сортировки ленты. Ключи приходят из адресной строки, поэтому в SQL
// подставляется только значение из этого словаря — SQL-инъекция невозможна.
const SORTS = {
  new: { label: 'Сначала новые', sql: 'p.created_at DESC, p.id DESC' },
  old: { label: 'Сначала старые', sql: 'p.created_at ASC, p.id ASC' },
  popular: { label: 'Обсуждаемые', sql: 'comments_count DESC, p.created_at DESC' },
  title: { label: 'По заголовку', sql: 'p.title COLLATE NOCASE ASC' },
};

function createApp(db, options = {}) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 1); // приложение работает за обратным прокси (Traefik)
  app.disable('x-powered-by');

  // Помощники, доступные во всех шаблонах.
  app.locals.fmtDate = (s) => (s
    ? new Date(String(s).replace(' ', 'T') + 'Z').toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
    })
    : '');
  app.locals.excerpt = (text, n = 280) => (text.length > n ? text.slice(0, n).trimEnd() + '…' : text);

  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(cookieSession({
    name: 'blog_session',
    keys: [options.sessionSecret || crypto.randomBytes(32).toString('hex')],
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
  }));
  app.use(csrf);

  // ---------- Подготовленные SQL-запросы ----------
  const q = {
    userById: db.prepare('SELECT id, username, bio, created_at FROM users WHERE id = ?'),
    userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
    createUser: db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)'),
    updateBio: db.prepare('UPDATE users SET bio = ? WHERE id = ?'),
    createPost: db.prepare('INSERT INTO posts (author_id, title, body, visibility) VALUES (?, ?, ?, ?)'),
    updatePost: db.prepare("UPDATE posts SET title = ?, body = ?, visibility = ?, updated_at = datetime('now') WHERE id = ?"),
    deletePost: db.prepare('DELETE FROM posts WHERE id = ?'),
    follow: db.prepare('INSERT OR IGNORE INTO subscriptions (follower_id, followee_id) VALUES (?, ?)'),
    unfollow: db.prepare('DELETE FROM subscriptions WHERE follower_id = ? AND followee_id = ?'),
    isFollowing: db.prepare('SELECT 1 AS yes FROM subscriptions WHERE follower_id = ? AND followee_id = ?'),
    followCounts: db.prepare(`SELECT
        (SELECT COUNT(*) FROM subscriptions WHERE followee_id = ?) AS followers,
        (SELECT COUNT(*) FROM subscriptions WHERE follower_id = ?) AS following`),
    following: db.prepare(`SELECT u.username FROM subscriptions s JOIN users u ON u.id = s.followee_id
        WHERE s.follower_id = ? ORDER BY u.username`),
    allUsers: db.prepare(`SELECT u.id, u.username, u.bio,
        (SELECT COUNT(*) FROM posts WHERE author_id = u.id) AS posts_count,
        (SELECT COUNT(*) FROM subscriptions WHERE followee_id = u.id) AS followers,
        EXISTS (SELECT 1 FROM subscriptions WHERE follower_id = ? AND followee_id = u.id) AS i_follow
        FROM users u ORDER BY u.username COLLATE NOCASE`),
    requestAccess: db.prepare("INSERT INTO access_requests (post_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING"),
    setRequestStatus: db.prepare('UPDATE access_requests SET status = ? WHERE post_id = ? AND user_id = ?'),
    incomingRequests: db.prepare(`SELECT ar.*, p.title, u.username FROM access_requests ar
        JOIN posts p ON p.id = ar.post_id JOIN users u ON u.id = ar.user_id
        WHERE p.author_id = ? ORDER BY ar.status = 'pending' DESC, ar.created_at DESC`),
    outgoingRequests: db.prepare(`SELECT ar.*, p.title, u.username AS author FROM access_requests ar
        JOIN posts p ON p.id = ar.post_id JOIN users u ON u.id = p.author_id
        WHERE ar.user_id = ? ORDER BY ar.created_at DESC`),
    pendingCount: db.prepare(`SELECT COUNT(*) AS n FROM access_requests ar JOIN posts p ON p.id = ar.post_id
        WHERE p.author_id = ? AND ar.status = 'pending'`),
    comments: db.prepare(`SELECT c.*, u.username FROM comments c JOIN users u ON u.id = c.author_id
        WHERE c.post_id = ? ORDER BY c.created_at, c.id`),
    addComment: db.prepare('INSERT INTO comments (post_id, author_id, body) VALUES (?, ?, ?)'),
    commentById: db.prepare('SELECT c.*, p.author_id AS post_author_id FROM comments c JOIN posts p ON p.id = c.post_id WHERE c.id = ?'),
    deleteComment: db.prepare('DELETE FROM comments WHERE id = ?'),
    tagCloud: db.prepare(`SELECT t.name, COUNT(pt.post_id) AS n FROM tags t
        JOIN post_tags pt ON pt.tag_id = t.id GROUP BY t.id`),
  };

  /**
   * Универсальная выборка постов с автором, тегами, числом комментариев
   * и статусом запроса доступа текущего пользователя.
   */
  function listPosts({ meId = 0, where = [], params = [], sort = 'new', limit = 50 }) {
    const order = (SORTS[sort] || SORTS.new).sql;
    const sql = `
      SELECT p.*, u.username AS author,
        (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comments_count,
        (SELECT group_concat(t.name, ',') FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
           WHERE pt.post_id = p.id) AS tags_csv,
        (SELECT status FROM access_requests ar WHERE ar.post_id = p.id AND ar.user_id = ?) AS my_request
      FROM posts p JOIN users u ON u.id = p.author_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${order}
      LIMIT ${Number(limit)}`;
    return db.prepare(sql).all(meId, ...params).map(decoratePost(meId));
  }

  function getPost(id, meId = 0) {
    const [post] = listPosts({ meId, where: ['p.id = ?'], params: [Number(id) || 0] });
    return post || null;
  }

  /** Добавляет к посту вычисляемые поля: теги массивом и право на просмотр. */
  const decoratePost = (meId) => (p) => ({
    ...p,
    tags: p.tags_csv ? p.tags_csv.split(',').sort() : [],
    isMine: p.author_id === meId,
    canView: p.visibility === 'public' || p.author_id === meId || p.my_request === 'approved',
  });

  // ---------- Общие middleware ----------
  app.use((req, res, next) => {
    res.locals.me = req.session.userId ? q.userById.get(req.session.userId) : null;
    if (req.session.userId && !res.locals.me) req.session.userId = null; // пользователь удалён
    res.locals.flash = req.session.flash || null;
    req.session.flash = null;
    res.locals.pending = res.locals.me ? q.pendingCount.get(res.locals.me.id).n : 0;
    res.locals.path = req.path;
    next();
  });

  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const meId = (res) => (res.locals.me ? res.locals.me.id : 0);

  function requireAuth(req, res, next) {
    if (res.locals.me) return next();
    flash(req, 'info', 'Войдите, чтобы продолжить.');
    res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  }

  function forbidden(res, message = 'Недостаточно прав для этого действия.') {
    return res.status(403).render('error', { title: 'Доступ запрещён', message });
  }

  function notFound(res, message = 'Такой страницы нет.') {
    return res.status(404).render('error', { title: 'Не найдено', message });
  }

  /** Проверка полей поста; возвращает текст ошибки или null. */
  function validatePost({ title, body, visibility }) {
    if (!title || title.trim().length < 3 || title.length > 120) return 'Заголовок: от 3 до 120 символов.';
    if (!body || body.trim().length < 1 || body.length > 10000) return 'Текст поста: от 1 до 10 000 символов.';
    if (!['public', 'request'].includes(visibility)) return 'Неверный режим видимости.';
    return null;
  }

  // ---------- Лента публичных постов ----------
  app.get('/', (req, res) => {
    const sort = SORTS[req.query.sort] ? req.query.sort : 'new';
    const tag = typeof req.query.tag === 'string' ? req.query.tag.trim().toLowerCase() : '';
    const where = [];
    const params = [];
    if (tag) {
      where.push('p.id IN (SELECT pt.post_id FROM post_tags pt JOIN tags t ON t.id = pt.tag_id WHERE t.name = ?)');
      params.push(tag);
    }
    const posts = listPosts({ meId: meId(res), where, params, sort });
    const tags = q.tagCloud.all().sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    res.render('index', { title: 'Все посты', posts, sorts: SORTS, sort, tag, tags });
  });

  // ---------- Лента подписок ----------
  app.get('/feed', requireAuth, (req, res) => {
    const sort = SORTS[req.query.sort] ? req.query.sort : 'new';
    const me = meId(res);
    const posts = listPosts({
      meId: me,
      where: ['p.author_id IN (SELECT followee_id FROM subscriptions WHERE follower_id = ?)'],
      params: [me],
      sort,
    });
    res.render('feed', { title: 'Моя лента', posts, sorts: SORTS, sort, following: q.following.all(me) });
  });

  // ---------- Теги ----------
  app.get('/tags', (req, res) => {
    const order = req.query.sort === 'name' ? 'name' : 'popular';
    const tags = q.tagCloud.all().sort(order === 'name'
      ? (a, b) => a.name.localeCompare(b.name)
      : (a, b) => b.n - a.n || a.name.localeCompare(b.name));
    res.render('tags', { title: 'Теги', tags, order });
  });

  // ---------- Регистрация и вход ----------
  app.get('/register', (req, res) => res.render('register', { title: 'Регистрация', error: null, form: {} }));

  app.post('/register', (req, res) => {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const password2 = String(req.body.password2 || '');
    let error = null;
    if (!USERNAME_RE.test(username)) error = 'Логин: 3–20 символов, латинские буквы, цифры и «_».';
    else if (password.length < 6) error = 'Пароль должен быть не короче 6 символов.';
    else if (password !== password2) error = 'Пароли не совпадают.';
    else if (q.userByName.get(username)) error = 'Такой логин уже занят.';
    if (error) return res.status(400).render('register', { title: 'Регистрация', error, form: { username } });

    const id = q.createUser.run(username, hashPassword(password)).lastInsertRowid;
    req.session.userId = Number(id);
    flash(req, 'success', `Добро пожаловать, ${username}!`);
    res.redirect('/');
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
    // Перенаправляем только на локальные адреса, чтобы исключить open redirect.
    res.redirect(nextUrl.startsWith('/') && !nextUrl.startsWith('//') ? nextUrl : '/');
  });

  app.post('/logout', (req, res) => {
    req.session = null;
    res.redirect('/');
  });

  // ---------- Пользователи и подписки ----------
  app.get('/users', (req, res) => {
    res.render('users', { title: 'Авторы', users: q.allUsers.all(meId(res)) });
  });

  app.get('/u/:username', (req, res) => {
    const user = q.userByName.get(req.params.username);
    if (!user) return notFound(res, 'Пользователь не найден.');
    const me = meId(res);
    const posts = listPosts({ meId: me, where: ['p.author_id = ?'], params: [user.id] });
    res.render('profile', {
      title: user.username,
      user,
      posts,
      counts: q.followCounts.get(user.id, user.id),
      iFollow: Boolean(me && q.isFollowing.get(me, user.id)),
    });
  });

  app.post('/u/:username/bio', requireAuth, (req, res) => {
    const user = q.userByName.get(req.params.username);
    if (!user || user.id !== meId(res)) return forbidden(res);
    q.updateBio.run(String(req.body.bio || '').slice(0, 300), user.id);
    flash(req, 'success', 'Описание профиля обновлено.');
    res.redirect('/u/' + user.username);
  });

  app.post('/u/:username/subscribe', requireAuth, (req, res) => {
    const user = q.userByName.get(req.params.username);
    if (!user) return notFound(res, 'Пользователь не найден.');
    if (user.id === meId(res)) {
      flash(req, 'error', 'Нельзя подписаться на самого себя.');
    } else {
      q.follow.run(meId(res), user.id);
      flash(req, 'success', `Вы подписались на ${user.username}.`);
    }
    res.redirect(req.body.back && req.body.back.startsWith('/') ? req.body.back : '/u/' + user.username);
  });

  app.post('/u/:username/unsubscribe', requireAuth, (req, res) => {
    const user = q.userByName.get(req.params.username);
    if (!user) return notFound(res, 'Пользователь не найден.');
    q.unfollow.run(meId(res), user.id);
    flash(req, 'info', `Вы отписались от ${user.username}.`);
    res.redirect(req.body.back && req.body.back.startsWith('/') ? req.body.back : '/u/' + user.username);
  });

  // ---------- Посты ----------
  app.get('/posts/new', requireAuth, (req, res) => {
    res.render('post-form', { title: 'Новый пост', error: null, post: { title: '', body: '', visibility: 'public', tags: [] }, action: '/posts' });
  });

  app.post('/posts', requireAuth, (req, res) => {
    const data = { title: String(req.body.title || '').trim(), body: String(req.body.body || ''), visibility: req.body.visibility };
    const tags = parseTags(req.body.tags);
    const error = validatePost(data);
    if (error) {
      return res.status(400).render('post-form', { title: 'Новый пост', error, post: { ...data, tags }, action: '/posts' });
    }
    const id = transaction(db, () => {
      const postId = Number(q.createPost.run(meId(res), data.title, data.body, data.visibility).lastInsertRowid);
      setPostTags(db, postId, tags);
      return postId;
    });
    flash(req, 'success', 'Пост опубликован.');
    res.redirect('/posts/' + id);
  });

  app.get('/posts/:id', (req, res) => {
    const post = getPost(req.params.id, meId(res));
    if (!post) return notFound(res, 'Пост не найден или удалён.');
    const comments = post.canView ? q.comments.all(post.id) : [];
    res.render('post', { title: post.title, post, comments });
  });

  app.get('/posts/:id/edit', requireAuth, (req, res) => {
    const post = getPost(req.params.id, meId(res));
    if (!post) return notFound(res, 'Пост не найден.');
    if (!post.isMine) return forbidden(res, 'Редактировать можно только свои посты.');
    res.render('post-form', { title: 'Редактирование', error: null, post, action: `/posts/${post.id}/edit` });
  });

  app.post('/posts/:id/edit', requireAuth, (req, res) => {
    const post = getPost(req.params.id, meId(res));
    if (!post) return notFound(res, 'Пост не найден.');
    if (!post.isMine) return forbidden(res, 'Редактировать можно только свои посты.');
    const data = { title: String(req.body.title || '').trim(), body: String(req.body.body || ''), visibility: req.body.visibility };
    const tags = parseTags(req.body.tags);
    const error = validatePost(data);
    if (error) {
      return res.status(400).render('post-form', { title: 'Редактирование', error, post: { ...post, ...data, tags }, action: `/posts/${post.id}/edit` });
    }
    transaction(db, () => {
      q.updatePost.run(data.title, data.body, data.visibility, post.id);
      setPostTags(db, post.id, tags);
    });
    flash(req, 'success', 'Изменения сохранены.');
    res.redirect('/posts/' + post.id);
  });

  app.post('/posts/:id/delete', requireAuth, (req, res) => {
    const post = getPost(req.params.id, meId(res));
    if (!post) return notFound(res, 'Пост не найден.');
    if (!post.isMine) return forbidden(res, 'Удалять можно только свои посты.');
    transaction(db, () => {
      q.deletePost.run(post.id); // комментарии, теги и запросы удалятся каскадно
      db.exec('DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM post_tags)');
    });
    flash(req, 'info', 'Пост удалён.');
    res.redirect('/u/' + res.locals.me.username);
  });

  // ---------- Скрытые посты: запросы доступа ----------
  app.post('/posts/:id/request', requireAuth, (req, res) => {
    const post = getPost(req.params.id, meId(res));
    if (!post) return notFound(res, 'Пост не найден.');
    if (post.visibility !== 'request' || post.isMine) {
      flash(req, 'error', 'Для этого поста запрос не нужен.');
    } else {
      q.requestAccess.run(post.id, meId(res));
      flash(req, 'success', 'Запрос отправлен автору. Пост откроется после одобрения.');
    }
    res.redirect('/posts/' + post.id);
  });

  app.get('/requests', requireAuth, (req, res) => {
    res.render('requests', {
      title: 'Запросы доступа',
      incoming: q.incomingRequests.all(meId(res)),
      outgoing: q.outgoingRequests.all(meId(res)),
    });
  });

  app.post('/requests/:postId/:userId/:decision', requireAuth, (req, res) => {
    const post = getPost(req.params.postId, meId(res));
    const status = { approve: 'approved', reject: 'rejected' }[req.params.decision];
    if (!post || !status) return notFound(res);
    if (!post.isMine) return forbidden(res, 'Решение по запросу принимает только автор поста.');
    q.setRequestStatus.run(status, post.id, Number(req.params.userId));
    flash(req, 'success', status === 'approved' ? 'Доступ открыт.' : 'Запрос отклонён.');
    res.redirect('/requests');
  });

  // ---------- Комментарии ----------
  app.post('/posts/:id/comments', requireAuth, (req, res) => {
    const post = getPost(req.params.id, meId(res));
    if (!post) return notFound(res, 'Пост не найден.');
    if (!post.canView) return forbidden(res, 'Комментировать можно только доступные вам посты.');
    const body = String(req.body.body || '').trim();
    if (body.length < 1 || body.length > 2000) {
      flash(req, 'error', 'Комментарий: от 1 до 2000 символов.');
    } else {
      q.addComment.run(post.id, meId(res), body);
      flash(req, 'success', 'Комментарий добавлен.');
    }
    res.redirect(`/posts/${post.id}#comments`);
  });

  app.post('/comments/:id/delete', requireAuth, (req, res) => {
    const comment = q.commentById.get(Number(req.params.id) || 0);
    if (!comment) return notFound(res, 'Комментарий не найден.');
    // Удалить комментарий может его автор или автор поста (модерация своего блога).
    if (comment.author_id !== meId(res) && comment.post_author_id !== meId(res)) return forbidden(res);
    q.deleteComment.run(comment.id);
    flash(req, 'info', 'Комментарий удалён.');
    res.redirect(`/posts/${comment.post_id}#comments`);
  });

  // ---------- Ошибки ----------
  app.use((req, res) => notFound(res));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).render('error', { title: 'Ошибка сервера', message: 'Что-то пошло не так. Попробуйте ещё раз.' });
  });

  return app;
}

module.exports = { createApp };
