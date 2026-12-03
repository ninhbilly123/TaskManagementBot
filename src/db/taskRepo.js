const { runInTransaction } = require('./client');

const PRE_REMINDER_THRESHOLD_MS = 45 * 60 * 1000;
const PRE_REMINDER_LEAD_MS = 30 * 60 * 1000;

function hydrateTask(row) {
  if (!row) return null;
  let tags = [];
  let sourceMeta = null;
  try {
    tags = JSON.parse(row.tags || '[]');
  } catch {
    tags = [];
  }
  try {
    sourceMeta = row.source_meta ? JSON.parse(row.source_meta) : null;
  } catch {
    sourceMeta = null;
  }
  return {
    ...row,
    tags,
    sourceMeta
  };
}

function insertInitialReminders(insertStmt, { taskId, chatId, dueAt, priority, nowMs }) {
  if (dueAt == null) return 0;

  let count = 0;
  insertStmt.run(taskId, chatId, dueAt, 'due', nowMs);
  count += 1;

  if (priority === 'high' && dueAt - nowMs > PRE_REMINDER_THRESHOLD_MS) {
    insertStmt.run(taskId, chatId, dueAt - PRE_REMINDER_LEAD_MS, 'pre', nowMs);
    count += 1;
  }
  return count;
}

/**
 * Create task/note repository bound to a SQLite DatabaseSync instance.
 */
function createTaskRepo(db) {
  const stmts = {
    insertTask: db.prepare(`
      INSERT INTO tasks (chat_id, type, title, raw_text, tags, priority, due_at, recurrence_rule, status, source_meta, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'pending', ?, ?, ?)
    `),
    insertReminder: db.prepare(`
      INSERT INTO reminders (task_id, chat_id, remind_at, kind, status, attempts, created_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?)
    `),
    getById: db.prepare(`SELECT * FROM tasks WHERE id = ? AND chat_id = ?`),
    markDone: db.prepare(`
      UPDATE tasks
      SET status = 'done', completed_at = ?, updated_at = ?
      WHERE id = ? AND chat_id = ? AND status = 'pending'
    `),
    softDelete: db.prepare(`
      UPDATE tasks
      SET status = 'deleted', updated_at = ?
      WHERE id = ? AND chat_id = ? AND status != 'deleted'
    `),
    undoDone: db.prepare(`
      UPDATE tasks
      SET status = 'pending', completed_at = NULL, updated_at = ?
      WHERE id = ? AND chat_id = ? AND status = 'done'
    `),
    reschedule: db.prepare(`
      UPDATE tasks
      SET type = 'task', due_at = ?, status = 'pending', completed_at = NULL, updated_at = ?
      WHERE id = ? AND chat_id = ? AND status != 'deleted'
    `),
    cancelReminders: db.prepare(`
      UPDATE reminders
      SET status = 'cancelled'
      WHERE task_id = ? AND status = 'pending'
    `),
    listOverdueAndToday: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status = 'pending' AND type = 'task' AND due_at IS NOT NULL AND due_at < ?
      ORDER BY due_at ASC, id ASC
    `),
    listUpcoming: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status = 'pending' AND type = 'task' AND due_at IS NOT NULL AND due_at >= ? AND due_at < ?
      ORDER BY due_at ASC, id ASC
    `),
    listNotes: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status = 'pending' AND type = 'note'
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?
    `),
    countNotes: db.prepare(`
      SELECT COUNT(*) AS total FROM tasks
      WHERE chat_id = ? AND status = 'pending' AND type = 'note'
    `),
    listPendingAll: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status = 'pending'
      ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC, due_at ASC, created_at DESC
      LIMIT ? OFFSET ?
    `),
    countPendingAll: db.prepare(`
      SELECT COUNT(*) AS total FROM tasks
      WHERE chat_id = ? AND status = 'pending'
    `),
    listDone: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status = 'done'
      ORDER BY completed_at DESC, id DESC
      LIMIT ? OFFSET ?
    `),
    countDone: db.prepare(`
      SELECT COUNT(*) AS total FROM tasks
      WHERE chat_id = ? AND status = 'done'
    `),
    listByTag: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status = 'pending' AND tags LIKE ? ESCAPE '\\'
      ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC, due_at ASC, created_at DESC
      LIMIT ? OFFSET ?
    `),
    countByTag: db.prepare(`
      SELECT COUNT(*) AS total FROM tasks
      WHERE chat_id = ? AND status = 'pending' AND tags LIKE ? ESCAPE '\\'
    `),
    search: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status != 'deleted' AND (title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')
      ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END ASC, created_at DESC
      LIMIT ?
    `),
    exportAll: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status != 'deleted'
      ORDER BY created_at DESC, id DESC
    `),
    listPendingTasksInRange: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status = 'pending' AND type = 'task' AND due_at IS NOT NULL AND due_at >= ? AND due_at < ?
      ORDER BY due_at ASC, id ASC
      LIMIT ?
    `),
    listNotesByTag: db.prepare(`
      SELECT * FROM tasks
      WHERE chat_id = ? AND status = 'pending' AND type = 'note' AND tags LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `)
  };

  function escapeLike(str) {
    return String(str).replace(/[\\%_]/g, '\\$&');
  }

  return {
    createTaskOrNote({
      chatId,
      type,
      title,
      rawText,
      tags = [],
      priority = 'med',
      dueAt = null,
      sourceMeta = null,
      nowMs = Date.now()
    }) {
      return runInTransaction(db, () => {
        const res = stmts.insertTask.run(
          chatId,
          type,
          title,
          rawText,
          JSON.stringify(tags),
          priority,
          dueAt,
          sourceMeta ? JSON.stringify(sourceMeta) : null,
          nowMs,
          nowMs
        );
        const taskId = Number(res.lastInsertRowid);
        let remindersCreated = 0;

        if (type === 'task' && dueAt != null) {
          remindersCreated = insertInitialReminders(stmts.insertReminder, {
            taskId,
            chatId,
            dueAt,
            priority,
            nowMs
          });
        }

        const task = hydrateTask(stmts.getById.get(taskId, chatId));
        return { task, remindersCreated };
      });
    },

    createManyTasksOrNotes(chatId, items, { nowMs = Date.now() } = {}) {
      return runInTransaction(db, () => {
        const createdTasks = [];
        let taskCount = 0;
        let noteCount = 0;
        let totalReminders = 0;

        for (const item of items) {
          const type = item.type === 'task' && item.dueAt != null ? 'task' : 'note';
          const tags = Array.isArray(item.tags) ? item.tags : [];
          const priority = item.priority || 'med';
          const dueAt = type === 'task' ? item.dueAt : null;

          const res = stmts.insertTask.run(
            chatId,
            type,
            item.title,
            item.rawText || item.title,
            JSON.stringify(tags),
            priority,
            dueAt,
            item.sourceMeta ? JSON.stringify(item.sourceMeta) : null,
            nowMs,
            nowMs
          );
          const taskId = Number(res.lastInsertRowid);
          let remindersCreated = 0;

          if (type === 'task' && dueAt != null) {
            remindersCreated = insertInitialReminders(stmts.insertReminder, {
              taskId,
              chatId,
              dueAt,
              priority,
              nowMs
            });
            taskCount += 1;
          } else {
            noteCount += 1;
          }
          totalReminders += remindersCreated;

          const task = hydrateTask(stmts.getById.get(taskId, chatId));
          createdTasks.push({ ...task, remindersCreated });
        }

        return { createdTasks, taskCount, noteCount, totalReminders };
      });
    },

    softDeleteMany(taskIds, chatId, nowMs = Date.now()) {
      if (!Array.isArray(taskIds) || taskIds.length === 0) {
        return { deletedCount: 0 };
      }
      return runInTransaction(db, () => {
        let deletedCount = 0;
        for (const rawId of taskIds) {
          const id = Number(rawId);
          if (!Number.isInteger(id) || id <= 0) continue;
          const res = stmts.softDelete.run(nowMs, id, chatId);
          if (res.changes === 1) {
            stmts.cancelReminders.run(id);
            deletedCount += 1;
          }
        }
        return { deletedCount };
      });
    },

    getById(taskId, chatId) {
      return hydrateTask(stmts.getById.get(taskId, chatId));
    },

    markDone(taskId, chatId, nowMs = Date.now()) {
      return runInTransaction(db, () => {
        const res = stmts.markDone.run(nowMs, nowMs, taskId, chatId);
        if (res.changes === 1) {
          stmts.cancelReminders.run(taskId);
        }
        const task = hydrateTask(stmts.getById.get(taskId, chatId));
        return { updated: res.changes === 1, task };
      });
    },

    softDelete(taskId, chatId, nowMs = Date.now()) {
      return runInTransaction(db, () => {
        const res = stmts.softDelete.run(nowMs, taskId, chatId);
        if (res.changes === 1) {
          stmts.cancelReminders.run(taskId);
        }
        const task = hydrateTask(stmts.getById.get(taskId, chatId));
        return { updated: res.changes === 1, task };
      });
    },

    undoDone(taskId, chatId, nowMs = Date.now()) {
      return runInTransaction(db, () => {
        const res = stmts.undoDone.run(nowMs, taskId, chatId);
        const task = hydrateTask(stmts.getById.get(taskId, chatId));
        if (res.changes === 1 && task && task.type === 'task' && task.due_at != null && task.due_at > nowMs) {
          stmts.cancelReminders.run(taskId);
          insertInitialReminders(stmts.insertReminder, {
            taskId,
            chatId,
            dueAt: task.due_at,
            priority: task.priority,
            nowMs
          });
        }
        return { updated: res.changes === 1, task };
      });
    },

    rescheduleTask(taskId, chatId, newDueAt, nowMs = Date.now()) {
      return runInTransaction(db, () => {
        const res = stmts.reschedule.run(newDueAt, nowMs, taskId, chatId);
        if (res.changes !== 1) {
          return { updated: false, task: hydrateTask(stmts.getById.get(taskId, chatId)) };
        }
        stmts.cancelReminders.run(taskId);
        const task = hydrateTask(stmts.getById.get(taskId, chatId));
        insertInitialReminders(stmts.insertReminder, {
          taskId,
          chatId,
          dueAt: newDueAt,
          priority: task.priority,
          nowMs
        });
        return { updated: true, task };
      });
    },

    listOverdueAndToday(chatId, todayEndMs) {
      return stmts.listOverdueAndToday.all(chatId, todayEndMs).map(hydrateTask);
    },

    listUpcoming(chatId, startMs, endMs) {
      return stmts.listUpcoming.all(chatId, startMs, endMs).map(hydrateTask);
    },

    listNotes(chatId, { limit = 8, offset = 0 } = {}) {
      const items = stmts.listNotes.all(chatId, limit, offset).map(hydrateTask);
      const total = Number(stmts.countNotes.get(chatId).total);
      return { items, total };
    },

    listFiltered(chatId, { filter = 'all', limit = 8, offset = 0 } = {}) {
      if (filter === 'done') {
        return {
          items: stmts.listDone.all(chatId, limit, offset).map(hydrateTask),
          total: Number(stmts.countDone.get(chatId).total)
        };
      }
      if (filter && filter !== 'all') {
        const cleanTag = filter.replace(/^#/, '').toLowerCase();
        const pattern = `%"${escapeLike(cleanTag)}"%`;
        return {
          items: stmts.listByTag.all(chatId, pattern, limit, offset).map(hydrateTask),
          total: Number(stmts.countByTag.get(chatId, pattern).total)
        };
      }
      return {
        items: stmts.listPendingAll.all(chatId, limit, offset).map(hydrateTask),
        total: Number(stmts.countPendingAll.get(chatId).total)
      };
    },

    search(chatId, keyword, limit = 15) {
      const pattern = `%${escapeLike(keyword.trim())}%`;
      return stmts.search.all(chatId, pattern, pattern, limit).map(hydrateTask);
    },

    exportAll(chatId) {
      return stmts.exportAll.all(chatId).map(hydrateTask);
    },

    listPendingTasksInRange(chatId, startMs, endMs, limit = 50) {
      return stmts.listPendingTasksInRange.all(chatId, startMs, endMs, limit).map(hydrateTask);
    },

    listNotesByTag(chatId, tag, limit = 10) {
      const cleanTag = String(tag || '').replace(/^#/, '').trim().toLowerCase();
      if (!cleanTag) return [];
      const pattern = `%"${escapeLike(cleanTag)}"%`;
      return stmts.listNotesByTag.all(chatId, pattern, limit).map(hydrateTask);
    }
  };
}

module.exports = {
  createTaskRepo,
  insertInitialReminders,
  PRE_REMINDER_THRESHOLD_MS,
  PRE_REMINDER_LEAD_MS
};
