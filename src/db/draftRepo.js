const { runInTransaction } = require('./client');
const { insertInitialReminders } = require('./taskRepo');
const { getTimeZoneParts, addDaysToCalendarDate, zonedWallTimeToUtcMs } = require('../utils/time');

const DEFAULT_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

function hydrateDraft(row, nowMs = Date.now()) {
  if (!row) return null;
  let items = [];
  let conversation = [];
  try {
    items = JSON.parse(row.items_json || '[]');
  } catch {
    items = [];
  }
  try {
    conversation = row.conversation_json ? JSON.parse(row.conversation_json) : [];
  } catch {
    conversation = [];
  }
  return {
    id: row.id,
    chat_id: row.chat_id,
    goal: row.goal,
    items,
    conversation,
    status: row.status,
    created_at: row.created_at,
    expires_at: row.expires_at,
    isExpired: row.expires_at <= nowMs
  };
}

/**
 * Create plan_drafts repository bound to a SQLite DatabaseSync instance.
 */
function createDraftRepo(db) {
  const stmts = {
    insertDraft: db.prepare(`
      INSERT INTO plan_drafts (chat_id, goal, items_json, conversation_json, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)
    `),
    getById: db.prepare(`SELECT * FROM plan_drafts WHERE id = ? AND chat_id = ?`),
    updateDraft: db.prepare(`
      UPDATE plan_drafts
      SET goal = ?, items_json = ?, conversation_json = ?, expires_at = ?
      WHERE id = ? AND chat_id = ? AND status = 'pending'
    `),
    updateItems: db.prepare(`
      UPDATE plan_drafts
      SET items_json = ?
      WHERE id = ? AND chat_id = ? AND status = 'pending' AND expires_at > ?
    `),
    cancelDraft: db.prepare(`
      UPDATE plan_drafts
      SET status = 'cancelled'
      WHERE id = ? AND chat_id = ? AND status = 'pending'
    `),
    confirmDraft: db.prepare(`
      UPDATE plan_drafts
      SET status = 'confirmed'
      WHERE id = ? AND chat_id = ? AND status = 'pending' AND expires_at > ?
    `),
    insertTask: db.prepare(`
      INSERT INTO tasks (chat_id, type, title, raw_text, tags, priority, due_at, recurrence_rule, status, source_meta, created_at, updated_at)
      VALUES (?, 'task', ?, ?, ?, ?, ?, NULL, 'pending', ?, ?, ?)
    `),
    insertReminder: db.prepare(`
      INSERT INTO reminders (task_id, chat_id, remind_at, kind, status, attempts, created_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?)
    `)
  };

  return {
    createDraft({ chatId, goal, items, conversation = [], ttlMs = DEFAULT_DRAFT_TTL_MS, nowMs = Date.now() }) {
      const res = stmts.insertDraft.run(
        chatId,
        goal,
        JSON.stringify(items),
        JSON.stringify(conversation),
        nowMs,
        nowMs + ttlMs
      );
      const id = Number(res.lastInsertRowid);
      return hydrateDraft(stmts.getById.get(id, chatId), nowMs);
    },

    getById(draftId, chatId, nowMs = Date.now()) {
      return hydrateDraft(stmts.getById.get(draftId, chatId), nowMs);
    },

    updateDraft(draftId, chatId, { goal, items, conversation = [], ttlMs = DEFAULT_DRAFT_TTL_MS, nowMs = Date.now() }) {
      const res = stmts.updateDraft.run(
        goal,
        JSON.stringify(items),
        JSON.stringify(conversation),
        nowMs + ttlMs,
        draftId,
        chatId
      );
      if (res.changes !== 1) return null;
      return hydrateDraft(stmts.getById.get(draftId, chatId), nowMs);
    },

    dropItem(draftId, chatId, index, nowMs = Date.now()) {
      return runInTransaction(db, () => {
        const current = hydrateDraft(stmts.getById.get(draftId, chatId), nowMs);
        if (!current || current.status !== 'pending' || current.isExpired) {
          return { updated: false, reason: 'inactive', draft: current };
        }
        if (!Number.isInteger(index) || index < 0 || index >= current.items.length) {
          return { updated: false, reason: 'invalid_index', draft: current };
        }

        const nextItems = current.items.filter((_, idx) => idx !== index);
        if (nextItems.length === 0) {
          stmts.updateItems.run('[]', draftId, chatId, nowMs);
          stmts.cancelDraft.run(draftId, chatId);
          return {
            updated: true,
            emptied: true,
            draft: hydrateDraft(stmts.getById.get(draftId, chatId), nowMs)
          };
        }

        stmts.updateItems.run(JSON.stringify(nextItems), draftId, chatId, nowMs);
        return {
          updated: true,
          emptied: false,
          draft: hydrateDraft(stmts.getById.get(draftId, chatId), nowMs)
        };
      });
    },

    shiftAllToNextDay(draftId, chatId, timeZone = 'Asia/Ho_Chi_Minh', nowMs = Date.now()) {
      return runInTransaction(db, () => {
        const current = hydrateDraft(stmts.getById.get(draftId, chatId), nowMs);
        if (!current || current.status !== 'pending' || current.isExpired) {
          return { updated: false, draft: current };
        }

        const shifted = current.items.map((item) => {
          const p = getTimeZoneParts(item.dueAt, timeZone);
          const nextDay = addDaysToCalendarDate(p, 1);
          const nextDueAt = zonedWallTimeToUtcMs(
            { ...nextDay, hour: p.hour, minute: p.minute, second: 0 },
            timeZone
          );
          return { ...item, dueAt: nextDueAt ?? item.dueAt + 24 * 60 * 60 * 1000 };
        });

        stmts.updateItems.run(JSON.stringify(shifted), draftId, chatId, nowMs);
        return {
          updated: true,
          draft: hydrateDraft(stmts.getById.get(draftId, chatId), nowMs)
        };
      });
    },

    cancelDraft(draftId, chatId) {
      const res = stmts.cancelDraft.run(draftId, chatId);
      return { updated: res.changes === 1 };
    },

    /**
     * Atomically confirm a pending non-expired draft and persist all suggested tasks & reminders.
     */
    confirmDraftAtomic(draftId, chatId, nowMs = Date.now()) {
      return runInTransaction(db, () => {
        const current = hydrateDraft(stmts.getById.get(draftId, chatId), nowMs);
        if (!current || current.status !== 'pending' || current.isExpired || current.items.length === 0) {
          return { confirmed: false, draft: current, createdTasks: [] };
        }

        const res = stmts.confirmDraft.run(draftId, chatId, nowMs);
        if (res.changes !== 1) {
          return { confirmed: false, draft: current, createdTasks: [] };
        }

        const createdTasks = [];
        const sourceMeta = JSON.stringify({ type: 'ai_plan', draftId, goal: current.goal });

        for (const item of current.items) {
          const tags = Array.isArray(item.tags) ? item.tags : [];
          const priority = item.priority || 'med';
          const dueAt = item.dueAt;

          const taskRes = stmts.insertTask.run(
            chatId,
            item.title,
            item.title,
            JSON.stringify(tags),
            priority,
            dueAt,
            sourceMeta,
            nowMs,
            nowMs
          );
          const taskId = Number(taskRes.lastInsertRowid);
          const remindersCreated = insertInitialReminders(stmts.insertReminder, {
            taskId,
            chatId,
            dueAt,
            priority,
            nowMs
          });

          createdTasks.push({
            id: taskId,
            title: item.title,
            due_at: dueAt,
            priority,
            tags,
            remindersCreated
          });
        }

        return {
          confirmed: true,
          draft: hydrateDraft(stmts.getById.get(draftId, chatId), nowMs),
          createdTasks
        };
      });
    }
  };
}

module.exports = {
  createDraftRepo,
  DEFAULT_DRAFT_TTL_MS
};
