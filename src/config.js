const path = require('path');
const dotenv = require('dotenv');

const ROOT_DIR = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(ROOT_DIR, '.env') });

/**
 * Parse comma-separated Telegram user IDs into a Set of valid integers.
 */
function parseAllowedUserIds(raw) {
  return new Set(
    String(raw || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map(Number)
      .filter((num) => Number.isSafeInteger(num) && num > 0)
  );
}

/**
 * Validate HH:mm 24-hour clock string.
 */
function normalizeDigestTime(raw, fallback = '08:00') {
  const val = String(raw || '').trim();
  const match = val.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) return fallback;
  return `${match[1].padStart(2, '0')}:${match[2]}`;
}

/**
 * Validate an IANA timeZone string via Intl.DateTimeFormat.
 */
function validateTimeZone(tz, fallback = 'Asia/Ho_Chi_Minh') {
  const candidate = String(tz || '').trim() || fallback;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return fallback;
  }
}

/**
 * Load and validate runtime configuration from environment variables.
 */
function loadConfig(env = process.env, { requireBot = true } = {}) {
  const botToken = String(env.BOT_TOKEN || '').trim();
  const allowedUserIds = parseAllowedUserIds(env.ALLOWED_USER_IDS);

  if (requireBot && (!botToken || allowedUserIds.size === 0)) {
    throw new Error('Thiếu BOT_TOKEN hoặc ALLOWED_USER_IDS hợp lệ trong file .env');
  }

  return {
    rootDir: ROOT_DIR,
    botToken,
    allowedUserIds,
    timeZone: validateTimeZone(env.TZ, 'Asia/Ho_Chi_Minh'),
    dbPath: path.resolve(ROOT_DIR, env.DB_PATH || './data/tasks.db'),
    schedulerTickMs: Math.max(5000, Number(env.SCHEDULER_TICK_MS) || 30000),
    morningDigestTime: normalizeDigestTime(env.MORNING_DIGEST_TIME, '08:00'),
    geminiApiKey: String(env.GEMINI_API_KEY || '').trim(),
    geminiModel: String(env.GEMINI_MODEL || 'gemini-2.5-flash').trim()
  };
}

module.exports = {
  ROOT_DIR,
  loadConfig,
  parseAllowedUserIds,
  normalizeDigestTime,
  validateTimeZone
};
