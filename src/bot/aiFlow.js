const { GeminiApiError } = require('../ai/geminiClient');
const {
  escapeHtml,
  sendSafe,
  formatDraftCard,
  buildDraftKeyboard
} = require('./formatter');

const CLARIFY_TTL_MS = 10 * 60 * 1000;

async function replaceStatusMessage(api, chatId, msgId, html, extra = {}) {
  if (msgId) {
    try {
      return await api.editMessageText(chatId, msgId, html, { parse_mode: 'HTML', ...extra });
    } catch (err) {
      const desc = String(err?.description || err?.message || '');
      if (desc.includes('message is not modified')) return null;
    }
  }
  return sendSafe(api, chatId, html, extra);
}

/**
 * Run a Gemini planning operation with typing action + progress message and handle draft/clarify/error outcomes.
 */
async function runPlanningFlow({
  api,
  chatId,
  stateRepo,
  timeZone,
  nowMs = Date.now(),
  progressText = '⏳ Đang xem lịch và lập kế hoạch...',
  execute
}) {
  api.sendChatAction(chatId, 'typing').catch(() => {});
  let statusMsgId = null;
  try {
    const sent = await sendSafe(api, chatId, progressText);
    statusMsgId = sent?.message_id || null;
  } catch {}

  let result;
  try {
    result = await execute();
  } catch (err) {
    const errMsg =
      err instanceof GeminiApiError
        ? err.userMessage
        : `❌ Có lỗi khi gọi Gemini Planner: ${escapeHtml(err?.message || 'Unknown error')}`;
    await replaceStatusMessage(api, chatId, statusMsgId, errMsg);
    return { kind: 'error', error: err };
  }

  if (result.kind === 'draft' && result.draft) {
    stateRepo.clearState(chatId);
    const card = formatDraftCard(result.draft, { timeZone, nowMs });
    const kb = buildDraftKeyboard(result.draft);
    await replaceStatusMessage(api, chatId, statusMsgId, card, { reply_markup: kb });
    return result;
  }

  if (result.kind === 'clarify') {
    stateRepo.setState(chatId, {
      action: 'awaiting_ai_clarification',
      payload: {
        goal: result.goal || '',
        conversation: result.conversation || []
      },
      ttlMs: CLARIFY_TTL_MS,
      nowMs
    });
    const clarifyHtml =
      `🤖 <b>Gemini cần bạn làm rõ thêm:</b>\n\n` +
      `${escapeHtml(result.message)}\n\n` +
      `<i>Hãy nhắn trả lời ngay bên dưới (hoặc gõ /cancel để hủy).</i>`;
    await replaceStatusMessage(api, chatId, statusMsgId, clarifyHtml);
    return result;
  }

  await replaceStatusMessage(api, chatId, statusMsgId, escapeHtml(result.message || '⚠️ Không thể tạo kế hoạch.'));
  return result;
}

module.exports = {
  runPlanningFlow,
  replaceStatusMessage
};
