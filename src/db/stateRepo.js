/**
 * Create user conversation state repository bound to a SQLite DatabaseSync instance.
 */
function createStateRepo(db) {
  const stmts = {
    upsert: db.prepare(`
      INSERT INTO user_states (chat_id, action, target_id, payload_json, expires_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        action = excluded.action,
        target_id = excluded.target_id,
        payload_json = excluded.payload_json,
        expires_at = excluded.expires_at
    `),
    get: db.prepare(`SELECT * FROM user_states WHERE chat_id = ?`),
    clear: db.prepare(`DELETE FROM user_states WHERE chat_id = ?`)
  };

  return {
    setState(chatId, { action, targetId = null, payload = null, ttlMs = 5 * 60 * 1000, nowMs = Date.now() }) {
      const payloadJson = payload ? JSON.stringify(payload) : null;
      stmts.upsert.run(chatId, action, targetId, payloadJson, nowMs + ttlMs);
    },

    getActiveState(chatId, nowMs = Date.now()) {
      const row = stmts.get.get(chatId);
      if (!row) return null;
      if (row.expires_at <= nowMs) {
        stmts.clear.run(chatId);
        return null;
      }
      let payload = null;
      try {
        payload = row.payload_json ? JSON.parse(row.payload_json) : null;
      } catch {
        payload = null;
      }
      return {
        chatId: row.chat_id,
        action: row.action,
        targetId: row.target_id,
        payload,
        expiresAt: row.expires_at
      };
    },

    clearState(chatId) {
      return stmts.clear.run(chatId).changes > 0;
    }
  };
}

module.exports = {
  createStateRepo
};
