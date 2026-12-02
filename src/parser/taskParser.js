const { normalizeViPhrase, parseLeadingViDateTime } = require('./viDateParser');

const PRIORITY_ALIASES = new Map([
  ['high', 'high'],
  ['h', 'high'],
  ['1', 'high'],
  ['gap', 'high'],
  ['med', 'med'],
  ['medium', 'med'],
  ['m', 'med'],
  ['2', 'med'],
  ['low', 'low'],
  ['l', 'low'],
  ['3', 'low'],
  ['thap', 'low']
]);

const TIME_ATTEMPT_FIRST_WORD_RE = /^(?:\+?\d.*|mai|mot|hom|ngay|thu|t[2-7]|cn|chu|sang|trua|chieu|toi|dem|cuoi|tuan|sau)$/i;

function looksLikeTimeAttempt(firstWordAfterAt) {
  const norm = normalizeViPhrase(firstWordAfterAt);
  if (!norm) return false;
  return TIME_ATTEMPT_FIRST_WORD_RE.test(norm);
}

/**
 * Remove a character range [start, end) while preserving clean whitespace between surrounding words.
 */
function removeRangeClean(text, start, end) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (/\s$/.test(before) && /^\s/.test(after)) {
    return before + after.slice(1);
  }
  if (before && after && !/\s$/.test(before) && !/^\s/.test(after)) {
    return `${before} ${after}`;
  }
  return before + after;
}

/**
 * Parse a Telegram capture message supporting flexible positions of @time, #tag, and !priority.
 * Guards against misparsing emails (a@b.com), Telegram mentions (@user_name), and typos in @time.
 */
function parseTaskInput(rawText, { nowMs = Date.now(), timeZone = 'Asia/Ho_Chi_Minh' } = {}) {
  const original = String(rawText || '').trim();
  if (!original) {
    return { status: 'empty' };
  }

  let working = original;
  let dueAt = null;
  let hasExplicitTime = false;
  let invalidAtExpr = null;

  // 1. Scan @ tokens preceded by start-of-string or whitespace
  const atCandidates = [];
  const atRe = /(?:^|\s)@/g;
  let match;
  while ((match = atRe.exec(working)) !== null) {
    const atIndex = match.index + (match[0].length - 1);
    atCandidates.push(atIndex);
  }

  for (const atIndex of atCandidates) {
    const afterAt = working.slice(atIndex + 1);
    const parsed = parseLeadingViDateTime(afterAt, { nowMs, timeZone });
    if (parsed.ok) {
      dueAt = parsed.timestampMs;
      hasExplicitTime = parsed.hasExplicitTime;
      working = removeRangeClean(working, atIndex, atIndex + 1 + parsed.consumedLength);
      break;
    }

    const firstTokenMatch = afterAt.match(/^([^\s#!]+)/);
    const firstToken = firstTokenMatch ? firstTokenMatch[1] : '';
    if (!invalidAtExpr && looksLikeTimeAttempt(firstToken)) {
      const snippetMatch = afterAt.match(/^([^\n#!]{1,30})/);
      invalidAtExpr = `@${(snippetMatch ? snippetMatch[1] : firstToken).trim()}`;
    }
  }

  // 2. Extract #tags anywhere (preceded by start-of-string or whitespace)
  const tagSet = new Set();
  working = working.replace(/(^|\s)#([a-zA-Z0-9_\p{L}-]+)/gu, (full, prefix, tag) => {
    tagSet.add(tag.toLowerCase());
    return prefix;
  });

  // 3. Extract !priority anywhere (preceded by start-of-string or whitespace)
  let priority = 'med';
  working = working.replace(/(^|\s)!([^\s]+)(?=\s|$)/gu, (full, prefix, token) => {
    const norm = normalizeViPhrase(token);
    const mapped = PRIORITY_ALIASES.get(norm);
    if (mapped) {
      priority = mapped;
      return prefix;
    }
    return full;
  });

  const title = working
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .filter((line, idx, arr) => line !== '' || (idx > 0 && idx < arr.length - 1))
    .join('\n')
    .trim();

  if (dueAt == null && invalidAtExpr) {
    return {
      status: 'invalid_time',
      badExpr: invalidAtExpr,
      rawText: original,
      title: title || original,
      tags: Array.from(tagSet),
      priority
    };
  }

  if (!title) {
    return { status: 'empty_title', rawText: original };
  }

  return {
    status: 'ok',
    type: dueAt != null ? 'task' : 'note',
    title,
    rawText: original,
    tags: Array.from(tagSet),
    priority,
    dueAt,
    hasExplicitTime
  };
}

module.exports = {
  parseTaskInput
};
