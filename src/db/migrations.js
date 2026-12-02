/**
 * Run idempotent schema migrations for task-telegram-bot.
 */
function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('task', 'note')),
      title TEXT NOT NULL,
      raw_text TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      priority TEXT NOT NULL DEFAULT 'med' CHECK(priority IN ('low', 'med', 'high')),
      due_at INTEGER,
      recurrence_rule TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'done', 'deleted')),
      source_meta TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_chat_status_due
      ON tasks(chat_id, status, type, due_at);

    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      chat_id INTEGER NOT NULL,
      remind_at INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('pre', 'due', 'snooze', 'nag')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sent', 'cancelled', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at INTEGER,
      last_error TEXT,
      sent_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reminders_due
      ON reminders(status, remind_at);

    CREATE TABLE IF NOT EXISTS settings (
      chat_id INTEGER PRIMARY KEY,
      timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
      morning_digest_enabled INTEGER NOT NULL DEFAULT 1,
      morning_digest_time TEXT NOT NULL DEFAULT '08:00',
      last_morning_digest_date TEXT,
      evening_review_enabled INTEGER NOT NULL DEFAULT 0,
      evening_review_time TEXT NOT NULL DEFAULT '21:00',
      last_evening_review_date TEXT,
      pinned_dashboard_msg_id INTEGER
    );

    CREATE TABLE IF NOT EXISTS user_states (
      chat_id INTEGER PRIMARY KEY,
      action TEXT NOT NULL,
      target_id INTEGER,
      payload_json TEXT,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS plan_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL,
      goal TEXT NOT NULL,
      items_json TEXT NOT NULL,
      conversation_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'cancelled')),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
}

module.exports = {
  runMigrations
};
