const {
  getTimeZoneParts,
  isValidCalendarDate,
  addDaysToCalendarDate,
  zonedWallTimeToUtcMs
} = require('../utils/time');

/**
 * Normalize Vietnamese text for matching while keeping 'tối' (evening) distinct from 'tới' (next).
 */
function normalizeViPhrase(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\btối\b/g, '__evn__')
    .replace(/\btới\b/g, '__nxt__')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/__evn__/g, 'toi')
    .replace(/__nxt__/g, 'toinext')
    .replace(/\s+/g, ' ')
    .trim();
}

const WEEKDAY_TOKENS = [
  { re: /^(?:chu nhat|cn)\b/, weekday: 0 },
  { re: /^(?:thu\s*(?:2|hai)|t2)\b/, weekday: 1 },
  { re: /^(?:thu\s*(?:3|ba)|t3)\b/, weekday: 2 },
  { re: /^(?:thu\s*(?:4|tu)|t4)\b/, weekday: 3 },
  { re: /^(?:thu\s*(?:5|nam)|t5)\b/, weekday: 4 },
  { re: /^(?:thu\s*(?:6|sau)|t6)\b/, weekday: 5 },
  { re: /^(?:thu\s*(?:7|bay)|t7)\b/, weekday: 6 }
];

const PERIOD_HOURS = {
  sang: 9,
  trua: 12,
  chieu: 14,
  toi: 20,
  dem: 22
};

function applyPeriodToHour(hour, period) {
  if (!period) return hour;
  if (period === 'chieu') {
    return hour >= 1 && hour <= 6 ? hour + 12 : hour;
  }
  if (period === 'toi') {
    return hour >= 6 && hour <= 11 ? hour + 12 : hour;
  }
  if (period === 'dem') {
    if (hour === 12) return 0;
    return hour >= 6 && hour <= 11 ? hour + 12 : hour;
  }
  if (period === 'trua') {
    return hour >= 1 && hour <= 2 ? hour + 12 : hour;
  }
  if (period === 'sang') {
    return hour === 12 ? 0 : hour;
  }
  return hour;
}

/**
 * Try parsing a pure relative duration (e.g., "30p nua", "+2h", "sau 1h30").
 * Returns minutes offset or null.
 */
function parseRelativeMinutes(norm) {
  // e.g. "+30p", "30p", "30 phut nua", "sau 15 phut", "15m nua"
  let m = norm.match(/^(?:(?:sau)\s+)?\+?(\d+)\s*(?:p|ph|phut|m|min)(?:\s+(?:nua))?$/);
  if (m) {
    const mins = Number(m[1]);
    return mins > 0 && mins <= 365 * 24 * 60 ? mins : null;
  }

  // "+2h", "+1h30", "+2g15p"
  m = norm.match(/^\+(\d+)\s*(?:h|g|gio)\s*(?:(\d+)\s*(?:p|ph|phut)?)?$/);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2] || 0);
    const total = h * 60 + min;
    return total > 0 && min < 60 ? total : null;
  }

  // "sau 2h", "2h nua", "2 gio nua", "sau 2 tieng", "2 tieng nua", "1h30 nua"
  m = norm.match(/^sau\s+(\d+)\s*(?:h|g|gio|tieng)\s*(?:(\d+)\s*(?:p|ph|phut)?)?(?:\s+nua)?$/);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2] || 0);
    const total = h * 60 + min;
    return total > 0 && min < 60 ? total : null;
  }

  m = norm.match(/^(\d+)\s*(?:h|g|gio|tieng)\s*(?:(\d+)\s*(?:p|ph|phut)?)?\s+nua$/);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2] || 0);
    const total = h * 60 + min;
    return total > 0 && min < 60 ? total : null;
  }

  m = norm.match(/^(\d+)\s*tieng(?:\s+(\d+)\s*(?:p|ph|phut)?)?$/);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2] || 0);
    const total = h * 60 + min;
    return total > 0 && min < 60 ? total : null;
  }

  return null;
}

/**
 * Extract one time token from the start of norm string, returning { hour, minute, period, rest } or null.
 */
function consumeTimeToken(norm) {
  // Pattern 1: HH:mm + optional period
  let m = norm.match(/^(\d{1,2}):(\d{2})(?:\s+(sang|trua|chieu|toi|dem))?(?=\s|$)/);
  if (m) {
    const rawHour = Number(m[1]);
    const minute = Number(m[2]);
    const period = m[3] || null;
    const hour = applyPeriodToHour(rawHour, period);
    if (rawHour >= 0 && rawHour <= 23 && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return {
        hour,
        minute,
        period,
        hasExplicitDigits: true,
        rest: norm.slice(m[0].length).trim()
      };
    }
  }

  // Pattern 2: 9h, 9h30, 14g15, 8 gio toi, 9 gio 30 sang
  m = norm.match(/^(\d{1,2})\s*(?:h|g|gio)\s*(?:(\d{1,2})(?:\s*(?:p|ph|phut))?)?(?:\s+(sang|trua|chieu|toi|dem))?(?=\s|$)/);
  if (m) {
    const rawHour = Number(m[1]);
    const minute = Number(m[2] || 0);
    const period = m[3] || null;
    const hour = applyPeriodToHour(rawHour, period);
    if (rawHour >= 0 && rawHour <= 23 && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return {
        hour,
        minute,
        period,
        hasExplicitDigits: true,
        rest: norm.slice(m[0].length).trim()
      };
    }
  }

  return null;
}

/**
 * Extract one date token from the start of norm string.
 * Returns { kind: 'offset'|'weekday'|'calendar', ... , rest } or null.
 */
function consumeDateToken(norm, today) {
  // Explicit calendar date: dd/mm or dd-mm or dd/mm/yyyy
  let m = norm.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?(?=\s|$)/);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    const explicitYear = m[3] ? Number(m[3]) : null;
    let year = explicitYear || today.year;

    if (!isValidCalendarDate(year, month, day)) {
      return null;
    }

    if (!explicitYear) {
      const todayNum = today.year * 10000 + today.month * 100 + today.day;
      const targetNum = year * 10000 + month * 100 + day;
      if (targetNum < todayNum) {
        year += 1;
        if (!isValidCalendarDate(year, month, day)) return null;
      }
    }

    return {
      kind: 'calendar',
      calendarDate: { year, month, day },
      rest: norm.slice(m[0].length).trim()
    };
  }

  // Relative Vietnamese day words
  m = norm.match(/^(?:(hom nay|bua nay)|(?:(ngay)\s+)?(mai|mot|kia)|cuoi tuan)(?=\s|$)/);
  if (m) {
    if (m[1]) {
      return { kind: 'offset', offsetDays: 0, rest: norm.slice(m[0].length).trim() };
    }
    if (m[3] === 'mai') {
      return { kind: 'offset', offsetDays: 1, rest: norm.slice(m[0].length).trim() };
    }
    if (m[3] === 'mot' || m[3] === 'kia') {
      return { kind: 'offset', offsetDays: 2, rest: norm.slice(m[0].length).trim() };
    }
    // "cuoi tuan" -> upcoming Saturday (weekday = 6)
    const delta = (6 - today.weekday + 7) % 7;
    return {
      kind: 'weekday',
      weekday: 6,
      nextWeek: false,
      offsetDays: delta,
      rest: norm.slice(m[0].length).trim()
    };
  }

  // "nay" only allowed right after a period word (handled in parseDateAndTime)
  // Weekday: thu 2..thu 7, t2..t7, chu nhat, cn + optional "tuan sau"/"tuan toinext"
  for (const entry of WEEKDAY_TOKENS) {
    const wm = norm.match(entry.re);
    if (wm) {
      let rest = norm.slice(wm[0].length).trim();
      let nextWeek = false;
      const nw = rest.match(/^tuan\s+(?:sau|toinext)(?=\s|$)/);
      if (nw) {
        nextWeek = true;
        rest = rest.slice(nw[0].length).trim();
      }
      return {
        kind: 'weekday',
        weekday: entry.weekday,
        nextWeek,
        rest
      };
    }
  }

  return null;
}

function consumePeriodWord(norm) {
  const m = norm.match(/^(sang|trua|chieu|toi|dem)(?=\s|$)/);
  if (!m) return null;
  return {
    period: m[1],
    rest: norm.slice(m[0].length).trim()
  };
}

function stripConnectorWords(norm) {
  return norm.replace(/^(?:luc|vao|ngay)\s+/, '').trim();
}

/**
 * Parse an entire Vietnamese date/time phrase cleanly.
 * Returns { ok: true, timestampMs, hasExplicitTime } or { ok: false }.
 */
function parseViDateTime(rawPhrase, { nowMs = Date.now(), timeZone = 'Asia/Ho_Chi_Minh' } = {}) {
  const norm = normalizeViPhrase(rawPhrase);
  if (!norm) return { ok: false };

  const relMinutes = parseRelativeMinutes(norm);
  if (relMinutes !== null) {
    return {
      ok: true,
      timestampMs: nowMs + relMinutes * 60 * 1000,
      hasExplicitTime: true
    };
  }

  const today = getTimeZoneParts(nowMs, timeZone);

  let dateToken = null;
  let timeToken = null;
  let periodOnly = null;
  let rest = norm;

  // Allow period word standalone ("toi"), before "nay" ("toi nay"), before date ("sang mai"), or before time ("toi 8h")
  const leadingPeriod = consumePeriodWord(rest);
  if (leadingPeriod) {
    if (!leadingPeriod.rest) {
      periodOnly = leadingPeriod.period;
      rest = '';
    } else if (/^nay(?=\s|$)/.test(leadingPeriod.rest)) {
      periodOnly = leadingPeriod.period;
      dateToken = { kind: 'offset', offsetDays: 0 };
      rest = stripConnectorWords(leadingPeriod.rest.slice(3).trim());
    } else {
      const maybeDate = consumeDateToken(leadingPeriod.rest, today);
      if (maybeDate) {
        periodOnly = leadingPeriod.period;
        dateToken = maybeDate;
        rest = stripConnectorWords(maybeDate.rest);
      } else {
        const maybeTime = consumeTimeToken(leadingPeriod.rest);
        if (maybeTime) {
          periodOnly = leadingPeriod.period;
          timeToken = maybeTime;
          rest = stripConnectorWords(maybeTime.rest);
        }
      }
    }
  }

  if (!dateToken && !timeToken && !periodOnly) {
    const maybeDate = consumeDateToken(rest, today);
    if (maybeDate) {
      dateToken = maybeDate;
      rest = stripConnectorWords(maybeDate.rest);
    } else {
      const maybeTime = consumeTimeToken(rest);
      if (maybeTime) {
        timeToken = maybeTime;
        rest = stripConnectorWords(maybeTime.rest);
      }
    }
  }

  if (rest) {
    if (!timeToken) {
      const maybeTime = consumeTimeToken(rest);
      if (maybeTime) {
        timeToken = maybeTime;
        rest = stripConnectorWords(maybeTime.rest);
      }
    }
    if (!dateToken && rest) {
      const maybeDate = consumeDateToken(rest, today);
      if (maybeDate) {
        dateToken = maybeDate;
        rest = maybeDate.rest;
      } else if (periodOnly === null) {
        const trailingPeriod = consumePeriodWord(rest);
        if (trailingPeriod) {
          periodOnly = trailingPeriod.period;
          rest = trailingPeriod.rest;
        }
      }
    }
  }

  // Handle periodOnly + explicit time digits combined (e.g. "sang mai 8h30", "toi 8h")
  if (periodOnly && timeToken && !timeToken.period) {
    const adjustedHour = applyPeriodToHour(timeToken.hour, periodOnly);
    timeToken = { ...timeToken, hour: adjustedHour, period: periodOnly };
  }

  // Must have consumed the entire phrase and matched at least date, time, or period
  if (rest !== '' || (!dateToken && !timeToken && !periodOnly)) {
    return { ok: false };
  }

  let hour = 9;
  let minute = 0;
  let hasExplicitTime = false;

  if (timeToken) {
    hour = timeToken.hour;
    minute = timeToken.minute;
    hasExplicitTime = true;
  } else if (periodOnly) {
    hour = PERIOD_HOURS[periodOnly];
    minute = 0;
    hasExplicitTime = true;
  }

  let targetCalDate;
  if (!dateToken) {
    // Time only -> today if in the future, else tomorrow
    const todayAttempt = zonedWallTimeToUtcMs(
      { year: today.year, month: today.month, day: today.day, hour, minute, second: 0 },
      timeZone
    );
    if (todayAttempt != null && todayAttempt > nowMs) {
      return { ok: true, timestampMs: todayAttempt, hasExplicitTime };
    }
    targetCalDate = addDaysToCalendarDate(today, 1);
  } else if (dateToken.kind === 'calendar') {
    targetCalDate = dateToken.calendarDate;
  } else if (dateToken.kind === 'offset') {
    targetCalDate = addDaysToCalendarDate(today, dateToken.offsetDays);
  } else if (dateToken.kind === 'weekday') {
    if (dateToken.nextWeek) {
      // Vietnamese week starts Monday (iso 1..7)
      const isoToday = today.weekday === 0 ? 7 : today.weekday;
      const isoTarget = dateToken.weekday === 0 ? 7 : dateToken.weekday;
      const daysUntilNextWeekDay = (7 - isoToday) + isoTarget;
      targetCalDate = addDaysToCalendarDate(today, daysUntilNextWeekDay);
    } else {
      let delta = (dateToken.weekday - today.weekday + 7) % 7;
      const candidateDate = addDaysToCalendarDate(today, delta);
      const candidateMs = zonedWallTimeToUtcMs({ ...candidateDate, hour, minute, second: 0 }, timeZone);
      if (delta === 0 && candidateMs <= nowMs) {
        delta = 7;
      }
      targetCalDate = addDaysToCalendarDate(today, delta);
    }
  }

  const timestampMs = zonedWallTimeToUtcMs(
    { year: targetCalDate.year, month: targetCalDate.month, day: targetCalDate.day, hour, minute, second: 0 },
    timeZone
  );

  if (timestampMs == null) {
    return { ok: false };
  }

  return { ok: true, timestampMs, hasExplicitTime };
}

/**
 * Greedily parse a valid date/time phrase at the start of textAfterAt.
 * Stops before #, !, newline, or non-time words so @time can appear anywhere in a sentence.
 */
function parseLeadingViDateTime(textAfterAt, { nowMs = Date.now(), timeZone = 'Asia/Ho_Chi_Minh', maxWords = 6 } = {}) {
  const stopMatch = String(textAfterAt || '').match(/^([^\n#!]*)/);
  let chunk = stopMatch ? stopMatch[1] : '';
  const nextAtIdx = chunk.search(/\s@/);
  if (nextAtIdx !== -1) {
    chunk = chunk.slice(0, nextAtIdx);
  }
  chunk = chunk.trimEnd();
  if (!chunk || /^\s/.test(chunk)) {
    return { ok: false };
  }

  const wordPositions = [];
  const wordRe = /\S+/g;
  let m;
  while ((m = wordRe.exec(chunk)) !== null && wordPositions.length <= maxWords) {
    wordPositions.push({
      word: m[0],
      end: m.index + m[0].length,
      text: chunk.slice(0, m.index + m[0].length)
    });
  }

  const limit = Math.min(wordPositions.length, maxWords);
  for (let i = limit - 1; i >= 0; i -= 1) {
    const candidate = wordPositions[i].text;
    const parsed = parseViDateTime(candidate, { nowMs, timeZone });
    if (parsed.ok) {
      const nextWord = wordPositions[i + 1] ? normalizeViPhrase(wordPositions[i + 1].word) : '';
      if (!parsed.hasExplicitTime && /^\d{1,2}(?::\d{2}|[hg]\d*)$/.test(nextWord)) {
        return { ok: false };
      }
      return {
        ...parsed,
        matchedText: candidate,
        consumedLength: wordPositions[i].end
      };
    }
  }

  return { ok: false };
}

module.exports = {
  normalizeViPhrase,
  parseViDateTime,
  parseLeadingViDateTime
};
