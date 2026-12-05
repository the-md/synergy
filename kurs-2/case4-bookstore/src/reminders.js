// Автоматические напоминания об окончании срока аренды.
// runReminders — «чистая» функция с явным параметром now, поэтому её легко тестировать,
// а startReminderJob запускает её по таймеру в работающем сервере.
const { transaction, addDays } = require('./db');

const REMIND_DAYS = Number(process.env.REMIND_DAYS) || 3;

const fmt = (iso) => new Date(iso).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: 'numeric' });

/**
 * 1. Аренды, которые закончатся в ближайшие REMIND_DAYS дней, получают напоминание.
 * 2. Просроченные аренды закрываются (status = expired), экземпляр возвращается в наличие,
 *    пользователь получает уведомление об окончании доступа.
 * @returns {{reminded: number, expired: number}}
 */
function runReminders(db, now = new Date(), trigger = 'auto') {
  const nowIso = now.toISOString();
  const soonIso = addDays(now, REMIND_DAYS).toISOString();

  return transaction(db, () => {
    const notify = db.prepare(`INSERT INTO notifications (user_id, order_id, kind, message, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (order_id, kind) DO NOTHING`);

    let reminded = 0;
    const endingSoon = db.prepare(`SELECT o.*, b.title FROM orders o JOIN books b ON b.id = o.book_id
      WHERE o.type = 'rent' AND o.status = 'active' AND o.rent_end > ? AND o.rent_end <= ?`).all(nowIso, soonIso);
    for (const o of endingSoon) {
      // В тип уведомления входит дата окончания: после продления аренды придёт новое напоминание.
      const r = notify.run(o.user_id, o.id, `rent_ending:${o.rent_end}`,
        `Срок аренды книги «${o.title}» заканчивается ${fmt(o.rent_end)} — продлите аренду или верните книгу вовремя.`, nowIso);
      reminded += Number(r.changes);
    }

    let expired = 0;
    const overdue = db.prepare(`SELECT o.*, b.title FROM orders o JOIN books b ON b.id = o.book_id
      WHERE o.type = 'rent' AND o.status = 'active' AND o.rent_end <= ?`).all(nowIso);
    for (const o of overdue) {
      db.prepare("UPDATE orders SET status = 'expired', returned_at = ? WHERE id = ?").run(nowIso, o.id);
      db.prepare('UPDATE books SET stock = stock + 1 WHERE id = ?').run(o.book_id);
      notify.run(o.user_id, o.id, 'rent_expired', `Срок аренды книги «${o.title}» истёк, доступ к книге закрыт.`, nowIso);
      expired += 1;
    }

    db.prepare('INSERT INTO reminder_runs (ran_at, trigger, reminded, expired) VALUES (?, ?, ?, ?)')
      .run(nowIso, trigger, reminded, expired);
    return { reminded, expired };
  });
}

/** Запускает проверку сразу и затем каждые intervalMs миллисекунд (по умолчанию — раз в час). */
function startReminderJob(db, intervalMs = 60 * 60 * 1000) {
  const tick = () => {
    try {
      const r = runReminders(db);
      if (r.reminded || r.expired) console.log(`[reminders] напоминаний: ${r.reminded}, закрыто аренд: ${r.expired}`);
    } catch (err) {
      console.error('[reminders] ошибка', err);
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref(); // таймер не мешает процессу завершиться
  return timer;
}

module.exports = { runReminders, startReminderJob, REMIND_DAYS };
