const { parseBulkInput } = require('../parser/bulkParser');
const {
  sendSafe,
  buildBulkUndoKeyboard,
  formatBulkSavedCard,
  buildBulkPreviewKeyboard,
  formatBulkPreviewCard
} = require('./formatter');

const BULK_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Parse and either save immediately (when all items are valid) or show a confirmation preview (when any item has errors).
 */
async function runBulkImportFlow({ api, chatId, rawInput, taskRepo, stateRepo, timeZone, nowMs = Date.now() }) {
  const parsed = parseBulkInput(rawInput, { nowMs, timeZone });
  if (!parsed.ok) {
    await sendSafe(
      api,
      chatId,
      '⚠️ Không có mục nào hợp lệ để import.\n' +
        'Ví dụ: <code>/import Nộp báo cáo @t6 17h #work !high | Mua dây sạc #personal</code>'
    );
    return { kind: 'empty' };
  }

  // All valid -> save immediately in 1 atomic SQLite transaction with Undo button
  if (parsed.invalidItems.length === 0) {
    const saved = taskRepo.createManyTasksOrNotes(chatId, parsed.validItems, { nowMs });
    stateRepo.setState(chatId, {
      action: 'last_bulk_import',
      payload: { taskIds: saved.createdTasks.map((t) => t.id) },
      ttlMs: BULK_STATE_TTL_MS,
      nowMs
    });

    const card = formatBulkSavedCard({
      ...saved,
      truncatedCount: parsed.truncatedCount,
      timeZone,
      nowMs
    });
    await sendSafe(api, chatId, card, { reply_markup: buildBulkUndoKeyboard() });
    return { kind: 'saved', ...saved };
  }

  // Any invalid item -> show preview with choices before persisting
  stateRepo.setState(chatId, {
    action: 'awaiting_bulk_confirm',
    payload: {
      validItems: parsed.validItems,
      invalidItems: parsed.invalidItems,
      truncatedCount: parsed.truncatedCount
    },
    ttlMs: BULK_STATE_TTL_MS,
    nowMs
  });

  const invalidNoteableCount = parsed.invalidItems.filter((i) => i.fallbackTitle).length;
  const card = formatBulkPreviewCard({
    validItems: parsed.validItems,
    invalidItems: parsed.invalidItems,
    truncatedCount: parsed.truncatedCount,
    timeZone,
    nowMs
  });
  const kb = buildBulkPreviewKeyboard({
    validCount: parsed.validItems.length,
    invalidNoteableCount
  });
  await sendSafe(api, chatId, card, { reply_markup: kb });
  return { kind: 'preview', parsed };
}

module.exports = {
  runBulkImportFlow,
  BULK_STATE_TTL_MS
};
