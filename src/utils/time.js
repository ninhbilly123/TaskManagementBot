const WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};

const VI_WEEKDAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
const formatters = new Map();

function getFormatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(
      timeZone,
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
        hourCycle: 'h23'
      })
    );
  }
  return formatters.get(timeZone);
}

/**
 * Extract local calendar & clock components for a UTC epoch ms in the target IANA timeZone.
 */
function getTimeZoneParts(epochMs, timeZone = 'Asia/Ho_Chi_Minh') {
  const parts = getFormatter(timeZone).formatToParts(new Date(epochMs));
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const hour = Number(map.hour);
  const minute = Number(map.minute);
  const second = Number(map.second);
  const weekday = WEEKDAY_MAP[map.weekday];

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday,
    dateStr: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    timeStr: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  };
}

/**
 * Validate calendar date without silent rollover (e.g. rejects Feb 30).
 */
function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Shift a calendar date (year, month, day) by deltaDays.
 */
function addDaysToCalendarDate({ year, month, day }, deltaDays) {
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const weekday = shifted.getUTCDay();
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday
  };
}

/**
 * Convert local wall-clock components in timeZone into exact UTC epoch milliseconds.
 * Uses two-pass fixed-point adjustment so results do not depend on host OS timezone.
 */
function zonedWallTimeToUtcMs({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone = 'Asia/Ho_Chi_Minh') {
  if (!isValidCalendarDate(year, month, day)) {
    return null;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }

  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0);

  const p1 = getTimeZoneParts(targetAsUtc, timeZone);
  const asUtc1 = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second, 0);
  const candidate1 = targetAsUtc - (asUtc1 - targetAsUtc);

  const p2 = getTimeZoneParts(candidate1, timeZone);
  const asUtc2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second, 0);
  return targetAsUtc - (asUtc2 - candidate1);
}

/**
 * Get [startMs, endMs) UTC bounds for a local day (offsetDays = 0 means today in timeZone).
 */
function getDayBoundsMs(nowMs, timeZone = 'Asia/Ho_Chi_Minh', offsetDays = 0) {
  const today = getTimeZoneParts(nowMs, timeZone);
  const targetDay = addDaysToCalendarDate(today, offsetDays);
  const nextDay = addDaysToCalendarDate(targetDay, 1);
  return {
    startMs: zonedWallTimeToUtcMs({ ...targetDay, hour: 0, minute: 0, second: 0 }, timeZone),
    endMs: zonedWallTimeToUtcMs({ ...nextDay, hour: 0, minute: 0, second: 0 }, timeZone)
  };
}

/**
 * Format timestamp as "HH:mm dd/MM".
 */
function formatShortDateTime(epochMs, timeZone = 'Asia/Ho_Chi_Minh') {
  const p = getTimeZoneParts(epochMs, timeZone);
  return `${p.timeStr} ${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')}`;
}

/**
 * Format timestamp in a friendly Vietnamese label relative to nowMs.
 */
function formatFriendlyVi(epochMs, timeZone = 'Asia/Ho_Chi_Minh', nowMs = Date.now()) {
  const target = getTimeZoneParts(epochMs, timeZone);
  const today = getTimeZoneParts(nowMs, timeZone);
  const tomorrow = addDaysToCalendarDate(today, 1);

  const dd = String(target.day).padStart(2, '0');
  const mm = String(target.month).padStart(2, '0');

  if (target.year === today.year && target.month === today.month && target.day === today.day) {
    return `Hôm nay ${target.timeStr}`;
  }
  if (target.year === tomorrow.year && target.month === tomorrow.month && target.day === tomorrow.day) {
    return `Ngày mai ${target.timeStr}`;
  }
  return `${VI_WEEKDAYS[target.weekday]} ${dd}/${mm} ${target.timeStr}`;
}

module.exports = {
  VI_WEEKDAYS,
  getTimeZoneParts,
  isValidCalendarDate,
  addDaysToCalendarDate,
  zonedWallTimeToUtcMs,
  getDayBoundsMs,
  formatShortDateTime,
  formatFriendlyVi
};
