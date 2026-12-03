const { InlineKeyboard } = require('grammy');
const { parseViDateTime } = require('../parser/viDateParser');
const { parseTaskInput } = require('../parser/taskParser');
const { formatFriendlyVi } = require('../utils/time');
const { escapeHtml, sendSafe, formatCreatedCard, buildCreatedKeyboard } = require('./formatter');
const { runPlanningFlow } = require('./aiFlow');
const { runBulkImportFlow } = require('./bulkFlow');

/**
 * Extract forwarded message origin metadata across Telegram Bot API versions.
 */
function extractForwardMeta(msg) {
  if (!msg) return null;

  if (msg.forward_origin) {
    const origin = msg.forward_origin;
    if (origin.type === 'user' && origin.sender_user) {
      const u = origin.sender_user;
      const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || `User ${u.id}`;
      return { type: 'user', fromLabel: name };
    }
    if (origin.type === 'hidden_user') {
      return { type: 'hidden_user', fromLabel: origin.sender_user_name || 'Người dùng ẩn danh' };
    }
    if (origin.type === 'chat' && origin.sender_chat) {
      return { type: 'chat', fromLabel: origin.sender_chat.title || 'Nhóm chat' };
    }
    if (origin.type === 'channel' && origin.chat) {
      return { type: 'channel', fromLabel: origin.chat.title || 'Kênh' };
    }
  }

  if (msg.forward_from) {
    const u = msg.forward_from;
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || `User ${u.id}`;
    return { type: 'user', fromLabel: name };
  }
  if (msg.forward_sender_name) {
    return { type: 'hidden_user', fromLabel: msg.forward_sender_name };
  }
  if (msg.forward_from_chat) {
    return { type: 'chat', fromLabel: msg.forward_from_chat.title || 'Kênh/Nhóm' };
  }
  return null;
}

/**
 * Register message capture handler (must be registered after slash commands).
 */
function registerCaptureHandler(bot, { taskRepo, stateRepo, plannerService, config }) {
  bot.on('message', async (ctx) => {
    const msg = ctx.message;
    const chatId = ctx.chat?.id;
    if (!msg || !chatId) return;

    const rawText = String(msg.text || msg.caption || '').trim();
    if (!rawText) {
      return ctx.reply('ℹ️ Hiện tại bot hỗ trợ lưu tin nhắn chữ hoặc tin nhắn chuyển tiếp có văn bản.');
    }

    if (rawText.startsWith('/')) {
      return ctx.reply('❓ Lệnh không hợp lệ. Gõ /help để xem danh sách lệnh.');
    }

    const nowMs = Date.now();
    const timeZone = ctx.userSettings?.timezone || config.timeZone;

    // 1. Check pending interactive conversation states
    const activeState = stateRepo.getActiveState(chatId, nowMs);
    if (activeState && activeState.action === 'awaiting_reschedule_time') {
      const candidate = rawText.replace(/^@/, '').trim();
      const parsedTime = parseViDateTime(candidate, { nowMs, timeZone });
      if (!parsedTime.ok) {
        return sendSafe(
          ctx.api,
          chatId,
          `⚠️ Chưa hiểu mốc thời gian "<code>${escapeHtml(rawText)}</code>".\n` +
            `Thử lại ví dụ: <code>t6 14h</code>, <code>mai 9h30</code>, <code>30p nữa</code> hoặc gõ /cancel.`
        );
      }

      const res = taskRepo.rescheduleTask(activeState.targetId, chatId, parsedTime.timestampMs, nowMs);
      stateRepo.clearState(chatId);

      if (!res.updated || !res.task) {
        return ctx.reply('❌ Không thể dời lịch (task không còn tồn tại).');
      }

      return sendSafe(
        ctx.api,
        chatId,
        `✅ <b>Đã dời lịch #${res.task.id}</b>\n` +
          `${escapeHtml(res.task.title)}\n` +
          `⏰ Hạn mới: <b>${escapeHtml(formatFriendlyVi(res.task.due_at, timeZone, nowMs))}</b>`
      );
    }

    if (activeState && activeState.action === 'awaiting_bulk_import') {
      stateRepo.clearState(chatId);
      return runBulkImportFlow({
        api: ctx.api,
        chatId,
        rawInput: rawText,
        taskRepo,
        stateRepo,
        timeZone,
        nowMs
      });
    }

    if (activeState && activeState.action === 'awaiting_plan_revision' && plannerService) {
      stateRepo.clearState(chatId);
      return runPlanningFlow({
        api: ctx.api,
        chatId,
        stateRepo,
        timeZone,
        nowMs,
        progressText: `⏳ Đang chỉnh sửa kế hoạch #${activeState.targetId}...`,
        execute: () =>
          plannerService.reviseDraft({
            chatId,
            draftId: activeState.targetId,
            instruction: rawText,
            timeZone,
            nowMs
          })
      });
    }

    if (activeState && activeState.action === 'awaiting_ai_clarification' && plannerService) {
      const priorGoal = activeState.payload?.goal || '';
      const conversation = activeState.payload?.conversation || [];
      stateRepo.clearState(chatId);
      return runPlanningFlow({
        api: ctx.api,
        chatId,
        stateRepo,
        timeZone,
        nowMs,
        progressText: '⏳ Đang lập kế hoạch theo thông tin bạn vừa bổ sung...',
        execute: () =>
          plannerService.continueClarification({
            chatId,
            answer: rawText,
            priorGoal,
            conversation,
            timeZone,
            nowMs
          })
      });
    }

    // 2. Normal capture (rule-based format + forward support)
    const sourceMeta = extractForwardMeta(msg);
    const parsed = parseTaskInput(rawText, { nowMs, timeZone });

    if (parsed.status === 'empty') return;

    if (parsed.status === 'empty_title') {
      return ctx.reply('⚠️ Bạn chưa nhập nội dung công việc.');
    }

    if (parsed.status === 'invalid_time') {
      stateRepo.setState(chatId, {
        action: 'awaiting_invalid_time_choice',
        payload: {
          title: parsed.title,
          rawText: parsed.rawText,
          tags: parsed.tags,
          priority: parsed.priority,
          sourceMeta
        },
        nowMs
      });

      const kb = new InlineKeyboard().text('📝 Vẫn lưu thành Note', 'n:saveinvalid');
      return sendSafe(
        ctx.api,
        chatId,
        `⚠️ Không hiểu mốc thời gian <code>${escapeHtml(parsed.badExpr)}</code>.\n` +
          `Hãy gửi lại câu đúng cú pháp (vd: <code>@t6 17h</code>) hoặc bấm nút dưới để vẫn lưu thành Note:`,
        { reply_markup: kb }
      );
    }

    // Clear stale invalid-time prompt if user sent a clean corrected message
    if (activeState && activeState.action === 'awaiting_invalid_time_choice') {
      stateRepo.clearState(chatId);
    }

    const { task, remindersCreated } = taskRepo.createTaskOrNote({
      chatId,
      type: parsed.type,
      title: parsed.title,
      rawText: parsed.rawText,
      tags: parsed.tags,
      priority: parsed.priority,
      dueAt: parsed.dueAt,
      sourceMeta,
      nowMs
    });

    const card = formatCreatedCard(task, { timeZone, nowMs, remindersCreated });
    return sendSafe(ctx.api, chatId, card, { reply_markup: buildCreatedKeyboard(task) });
  });
}

module.exports = {
  extractForwardMeta,
  registerCaptureHandler
};
