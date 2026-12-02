/**
 * Create settings repository bound to a SQLite DatabaseSync instance.
 */
function createSettingsRepo(db) {
  const stmts = {
    get: db.prepare(`SELECT * FROM settings WHERE chat_id = ?`),
    insertDefault: db.prepare(`
      INSERT OR IGNORE INTO settings (chat_id, timezone, morning_digest_enabled, morning_digest_time)
      VALUES (?, ?, 1, ?)
    `),
    listDigestEnabled: db.prepare(`
      SELECT * FROM settings WHERE morning_digest_enabled = 1
    `),
    setDigestEnabled: db.prepare(`
      UPDATE settings SET morning_digest_enabled = ? WHERE chat_id = ?
    `),
    setDigestTime: db.prepare(`
      UPDATE settings SET morning_digest_time = ? WHERE chat_id = ?
    `),
    markDigestSent: db.prepare(`
      UPDATE settings
      SET last_morning_digest_date = ?
      WHERE chat_id = ? AND (last_morning_digest_date IS NULL OR last_morning_digest_date != ?)
    `)
  };

  return {
    getOrCreate(chatId, { timeZone = 'Asia/Ho_Chi_Minh', morningDigestTime = '08:00' } = {}) {
      stmts.insertDefault.run(chatId, timeZone, morningDigestTime);
      return stmts.get.get(chatId);
    },

    listDigestEnabled() {
      return stmts.listDigestEnabled.all();
    },

    toggleMorningDigest(chatId, defaults) {
      const current = this.getOrCreate(chatId, defaults);
      const next = current.morning_digest_enabled ? 0 : 1;
      stmts.setDigestEnabled.run(next, chatId);
      return stmts.get.get(chatId);
    },

    setMorningDigestTime(chatId, timeStr, defaults) {
      this.getOrCreate(chatId, defaults);
      stmts.setDigestTime.run(timeStr, chatId);
      return stmts.get.get(chatId);
    },

    markMorningDigestSent(chatId, dateStr) {
      const res = stmts.markDigestSent.run(dateStr, chatId, dateStr);
      return res.changes === 1;
    }
  };
}

module.exports = {
  createSettingsRepo
};
