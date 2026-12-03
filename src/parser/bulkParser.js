const { parseTaskInput } = require('./taskParser');

const MAX_BULK_ITEMS = 30;

/**
 * Check whether text contains at least one unescaped occurrence of targetChar.
 */
function hasUnescapedChar(text, targetChar) {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === targetChar) {
      i += 1;
      continue;
    }
    if (text[i] === targetChar) {
      return true;
    }
  }
  return false;
}

/**
 * Split text by an unescaped single-character delimiter, unescaping escaped occurrences.
 */
function splitByUnescapedChar(text, delimiter) {
  const parts = [];
  let current = '';

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === delimiter) {
      current += delimiter;
      i += 1;
      continue;
    }
    if (text[i] === delimiter) {
      parts.push(current);
      current = '';
      continue;
    }
    current += text[i];
  }
  parts.push(current);
  return parts;
}

/**
 * Strip common list bullet prefixes when splitting by newline (e.g. "- ", "* ", "• ", "1. ", "2) ").
 */
function stripLineBullet(line) {
  return String(line || '')
    .trim()
    .replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, '')
    .trim();
}

/**
 * Split raw bulk import input using explicit `sep=<char>` or auto priority: `|` -> `;` -> `\n`.
 */
function splitBulkItems(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { delimiterUsed: null, rawItems: [] };
  }

  let body = trimmed;
  let forcedDelimiter = null;

  const sepMatch = trimmed.match(/^sep=([^\s])(?:\s+|\n+)([\s\S]+)$/i);
  if (sepMatch) {
    forcedDelimiter = sepMatch[1];
    body = sepMatch[2].trim();
  }

  let delimiterUsed = forcedDelimiter;
  if (!delimiterUsed) {
    if (hasUnescapedChar(body, '|')) {
      delimiterUsed = '|';
    } else if (hasUnescapedChar(body, ';')) {
      delimiterUsed = ';';
    } else if (body.includes('\n')) {
      delimiterUsed = '\n';
    } else {
      delimiterUsed = 'single';
    }
  }

  let segments;
  if (delimiterUsed === 'single') {
    segments = [body];
  } else if (delimiterUsed === '\n') {
    segments = body.split(/\r?\n/).map(stripLineBullet);
  } else {
    segments = splitByUnescapedChar(body, delimiterUsed).map((s) => s.trim());
  }

  const rawItems = segments.map((s) => s.trim()).filter(Boolean);
  return { delimiterUsed, rawItems };
}

/**
 * Split and parse multiple task/note entries using the standard parseTaskInput rules.
 */
function parseBulkInput(rawText, { nowMs = Date.now(), timeZone = 'Asia/Ho_Chi_Minh', maxItems = MAX_BULK_ITEMS } = {}) {
  const { delimiterUsed, rawItems } = splitBulkItems(rawText);
  if (rawItems.length === 0) {
    return {
      ok: false,
      reason: 'empty',
      delimiterUsed,
      validItems: [],
      invalidItems: [],
      truncatedCount: 0
    };
  }

  const slice = rawItems.slice(0, maxItems);
  const truncatedCount = Math.max(0, rawItems.length - maxItems);
  const validItems = [];
  const invalidItems = [];

  slice.forEach((rawItem, idx) => {
    const index = idx + 1;
    const parsed = parseTaskInput(rawItem, { nowMs, timeZone });
    if (parsed.status === 'ok') {
      validItems.push({
        index,
        type: parsed.type,
        title: parsed.title,
        rawText: parsed.rawText,
        tags: parsed.tags,
        priority: parsed.priority,
        dueAt: parsed.dueAt
      });
    } else {
      invalidItems.push({
        index,
        status: parsed.status,
        badExpr: parsed.badExpr || null,
        rawText: rawItem,
        fallbackTitle: parsed.status === 'invalid_time' ? parsed.title : null,
        tags: parsed.tags || [],
        priority: parsed.priority || 'med'
      });
    }
  });

  return {
    ok: true,
    delimiterUsed,
    totalParsed: slice.length,
    validItems,
    invalidItems,
    truncatedCount
  };
}

module.exports = {
  MAX_BULK_ITEMS,
  splitBulkItems,
  parseBulkInput
};
