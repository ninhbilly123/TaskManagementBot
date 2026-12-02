const { runInTransaction } = require('./client');

const MAX_RETRY_ATTEMPTS = 5;

/**
 * Create reminder repository bound to a SQLite DatabaseSync instance.
 */
function createReminderRepo(db) {
  const stmts = {
    getDue: db.prepare(`
      SELECT
        r.id,
        r.task_id,
        r.chat_id,
        r.remind_at,
        r.kind,
        r.attempts,
        r.last_attempt_at,
        t.title AS task_title,
        t.priority AS task_priority,
        t.tags AS task_tags,
        t.due_at AS task_due_at
      FROM reminders r
      JOIN tasks t ON t.id = r.task_id
      WHERE r.status = 'pending'
        AND t.status = 'pending'
        AND r.remind_at <= ?
        AND (
          r.attempts = 0
          OR r.last_attempt_at IS NULL
          OR (? - r.last_attempt_at) >= CASE r.attempts
            WHEN 1 THEN 60000
            WHEN 2 THEN 120000
            WHEN 3 THEN 300000
            ELSE 900000
          END
        )
      ORDER BY r.remind_at ASC, r.id ASC
    `),
    markSent: db.prepare(`
      UPDATE reminders
      SET status = 'sent', sent_at = ?
      WHERE id = ? AND status = 'pending'
    `),
    getReminderById: db.prepare(`SELECT * FROM reminders WHERE id = ?`),
    updateFailure: db.prepare(`
      UPDATE reminders
      SET attempts = ?, last_attempt_at = ?, last_error = ?, status = ?
      WHERE id = ? AND status = 'pending'
    `),
    getPendingTask: db.prepare(`SELECT id FROM tasks WHERE id = ? AND chat_id = ? AND status = 'pending'`),
    insertSnooze: db.prepare(`
      INSERT INTO reminders (task_id, chat_id, remind_at, kind, status, attempts, created_at)
      VALUES (?, ?, ?, 'snooze', 'pending', 0, ?)
    `),
    cancelForTask: db.prepare(`
      UPDATE reminders
      SET status = 'cancelled'
      WHERE task_id = ? AND status = 'pending'
    `)
  };

  return {
    getDueReminders(nowMs = Date.now()) {
      return stmts.getDue.all(nowMs, nowMs).map((row) => {
        let tags = [];
        try {
          tags = JSON.parse(row.task_tags || '[]');
        } catch {
          tags = [];
        }
        return { ...row, task_tags: tags };
      });
    },

    markSent(reminderIds, sentAt = Date.now()) {
      if (!reminderIds || reminderIds.length === 0) return 0;
      return runInTransaction(db, () => {
        let updated = 0;
        for (const id of reminderIds) {
          const res = stmts.markSent.run(sentAt, id);
          updated += res.changes;
        }
        return updated;
      });
    },

    recordFailure(reminderId, errorMessage, nowMs = Date.now(), { permanent = false } = {}) {
      return runInTransaction(db, () => {
        const current = stmts.getReminderById.get(reminderId);
        if (!current || current.status !== 'pending') return null;

        const nextAttempts = Number(current.attempts || 0) + 1;
        const nextStatus = permanent || nextAttempts >= MAX_RETRY_ATTEMPTS ? 'failed' : 'pending';
        const truncatedError = String(errorMessage || 'Unknown error').slice(0, 500);

        stmts.updateFailure.run(nextAttempts, nowMs, truncatedError, nextStatus, reminderId);
        return { attempts: nextAttempts, status: nextStatus };
      });
    },

    addSnoozeReminder(taskId, chatId, remindAt, nowMs = Date.now()) {
      return runInTransaction(db, () => {
        const task = stmts.getPendingTask.get(taskId, chatId);
        if (!task) return null;
        const res = stmts.insertSnooze.run(taskId, chatId, remindAt, nowMs);
        return Number(res.lastInsertRowid);
      });
    },

    cancelPendingForTask(taskId) {
      return stmts.cancelForTask.run(taskId).changes;
    }
  };
}

module.exports = {
  createReminderRepo,
  MAX_RETRY_ATTEMPTS
};
