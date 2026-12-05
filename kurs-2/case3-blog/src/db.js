// Работа с базой данных SQLite.
// Используется встроенный в Node.js модуль node:sqlite (Node 22.13+),
// поэтому не нужно собирать нативные модули — проект ставится одной командой npm install.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { hashPassword } = require('./security');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  bio           TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- visibility: public — виден всем; request — «только по запросу»:
-- остальные видят только заголовок и могут запросить доступ у автора.
CREATE TABLE IF NOT EXISTS posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'request')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS tags (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS post_tags (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, tag_id)
);

-- Подписки: follower подписан на followee.
CREATE TABLE IF NOT EXISTS subscriptions (
  follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (follower_id, followee_id),
  CHECK (follower_id <> followee_id)
);

-- Запросы на доступ к скрытым постам.
CREATE TABLE IF NOT EXISTS access_requests (
  post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_posts_author   ON posts(author_id);
CREATE INDEX IF NOT EXISTS idx_comments_post  ON comments(post_id);
CREATE INDEX IF NOT EXISTS idx_post_tags_tag  ON post_tags(tag_id);
`;

/**
 * Открывает (или создаёт) базу данных и применяет схему.
 * @param {string} file путь к файлу БД или ':memory:' для тестов
 */
function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

/** Выполняет функцию в транзакции: либо всё, либо ничего. */
function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Приводит строку тегов «JS, node , Js» к списку уникальных тегов ['js', 'node']. */
function parseTags(input) {
  return [...new Set(
    String(input || '')
      .split(',')
      .map((t) => t.trim().toLowerCase().replace(/\s+/g, '-'))
      .filter((t) => t.length > 0 && t.length <= 30),
  )].slice(0, 8);
}

/** Перезаписывает список тегов поста. */
function setPostTags(db, postId, tags) {
  db.prepare('DELETE FROM post_tags WHERE post_id = ?').run(postId);
  const insertTag = db.prepare('INSERT INTO tags (name) VALUES (?) ON CONFLICT(name) DO NOTHING');
  const getTag = db.prepare('SELECT id FROM tags WHERE name = ?');
  const link = db.prepare('INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)');
  for (const name of tags) {
    insertTag.run(name);
    link.run(postId, getTag.get(name).id);
  }
  // Удаляем теги, которые больше ни к одному посту не привязаны.
  db.exec('DELETE FROM tags WHERE id NOT IN (SELECT DISTINCT tag_id FROM post_tags)');
}

/** Заполняет пустую базу демонстрационными данными, чтобы проверяющему было что посмотреть. */
function seed(db) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count > 0) return;

  transaction(db, () => {
    const addUser = db.prepare('INSERT INTO users (username, password_hash, bio) VALUES (?, ?, ?)');
    const addPost = db.prepare(
      `INSERT INTO posts (author_id, title, body, visibility, created_at)
       VALUES (?, ?, ?, ?, datetime('now', ?))`,
    );
    const addComment = db.prepare('INSERT INTO comments (post_id, author_id, body) VALUES (?, ?, ?)');
    const follow = db.prepare('INSERT INTO subscriptions (follower_id, followee_id) VALUES (?, ?)');

    const pw = hashPassword('demo123');
    const demo = addUser.run('demo', pw, 'Демо-пользователь для проверки работы блога.').lastInsertRowid;
    const anna = addUser.run('anna', pw, 'Frontend-разработчица, пишу про CSS и доступность.').lastInsertRowid;
    const boris = addUser.run('boris', pw, 'Backend на Node.js, базы данных, DevOps.').lastInsertRowid;

    const p1 = addPost.run(anna, 'Flexbox или Grid: что выбрать',
      'Flexbox удобен для раскладки в одну сторону — строка или столбец.\nGrid — для двумерных сеток.\n\nНа практике я комбинирую оба подхода: Grid для каркаса страницы, Flexbox для компонентов.',
      'public', '-5 days').lastInsertRowid;
    setPostTags(db, p1, ['css', 'вёрстка']);

    const p2 = addPost.run(boris, 'Почему SQLite хватает для учебного проекта',
      'SQLite — это база данных в одном файле. Не нужен отдельный сервер, бэкап — это копия файла.\nДля нагрузки небольшого блога этого более чем достаточно.',
      'public', '-3 days').lastInsertRowid;
    setPostTags(db, p2, ['sql', 'node.js']);

    const p3 = addPost.run(boris, 'Черновик: архитектура будущего API',
      'Скрытый пост «только по запросу». Здесь описан план разделения приложения на модули: auth, posts, comments.',
      'request', '-1 days').lastInsertRowid;
    setPostTags(db, p3, ['node.js', 'архитектура']);

    const p4 = addPost.run(demo, 'Привет, блог!',
      'Это первый пост демо-пользователя. Попробуйте отредактировать или удалить его.',
      'public', '-2 hours').lastInsertRowid;
    setPostTags(db, p4, ['личное']);

    addComment.run(p1, boris, 'Согласен, Grid для каркаса — лучший вариант.');
    addComment.run(p2, anna, 'А как быть с одновременной записью?');
    addComment.run(p2, boris, 'Включить режим WAL — тогда чтение не блокирует запись.');

    follow.run(demo, anna);
    follow.run(anna, boris);
  });
}

module.exports = { openDb, seed, transaction, parseTags, setPostTags };
