const { InlineKeyboard } = require('grammy');
const { getTimeZoneParts, addDaysToCalendarDate, zonedWallTimeToUtcMs, formatFriendlyVi } = require('../utils/time');
const { escapeHtml, editSafe, buildCreatedKeyboard, formatCreatedCard } = require('./formatter');
const { buildTodayPayload, buildListPayload, buildSettingsView } = require('./commands');

/**
 * Register inline button callback query handlers.
 */
function registerCallbackHandlers(bot, { taskRepo, reminderRepo, settingsRepo, stateRepo, config }) {
  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data || '';
    const chatId = ctx.chat?.id;
    const nowMs = Date.now();
    const timeZone = ctx.userSettings?.timezone || config.timeZone;

    if (!chatId || data === 'noop') {
      return ctx.answerCallbackQuery().catch(() => {});
    }

    // 1. Mark task done: t:done:<taskId>[:today|:list:<filter>:<page>]
    if (data.startsWith('t:done:')) {
      const segments = data.split(':');
      const taskId = Number(segments[2]);
      const viewKind = segments[3] || '';
      const res = taskRepo.markDone(taskId, chatId, nowMs);
      if (!res.task) {
        return ctx.answerCallbackQuery({ text: 'Không tìm thấy mục này.' }).catch(() => {});
      }
      if (!res.updated) {
        await ctx.answerCallbackQuery({ text: 'Mục này đã xong trước đó.' }).catch(() => {});
        return;
      }

      await ctx.answerCallbackQuery({ text: `✅ Đã xong #${taskId}` }).catch(() => {});

      if (viewKind === 'today') {
        const payload = buildTodayPayload(taskRepo, chatId, timeZone, nowMs);
        return editSafe(ctx, payload.text, payload.reply_markup ? { reply_markup: payload.reply_markup } : {});
      }
      if (viewKind === 'list') {
        const page = Number(segments[segments.length - 1]) || 1;
        const filter = segments.slice(4, -1).join(':') || 'all';
        const payload = buildListPayload(taskRepo, chatId, { filter, page, timeZone, nowMs });
        return editSafe(ctx, payload.text, payload.reply_markup ? { reply_markup: payload.reply_markup } : {});
      }

      const undoKb = new InlineKeyboard().text('↩️ Hoàn tác', `t:undo:${taskId}`);
      return editSafe(
        ctx,
        `✅ <b>Đã hoàn thành #${taskId}</b>\n<s>${escapeHtml(res.task.title)}</s>`,
        { reply_markup: undoKb }
      );
    }

    // 2. Undo done: t:undo:<taskId>
    if (data.startsWith('t:undo:')) {
      const taskId = Number(data.slice('t:undo:'.length));
      const res = taskRepo.undoDone(taskId, chatId, nowMs);
      if (!res.updated || !res.task) {
        return ctx.answerCallbackQuery({ text: 'Không thể hoàn tác mục này.' }).catch(() => {});
      }
      await ctx.answerCallbackQuery({ text: `↩️ Đã mở lại #${taskId}` }).catch(() => {});
      const card = formatCreatedCard(res.task, { timeZone, nowMs });
      return editSafe(ctx, card, { reply_markup: buildCreatedKeyboard(res.task) });
    }

    // 3. Soft delete: t:del:<taskId>
    if (data.startsWith('t:del:')) {
      const taskId = Number(data.slice('t:del:'.length));
      const res = taskRepo.softDelete(taskId, chatId, nowMs);
      if (!res.updated) {
        return ctx.answerCallbackQuery({ text: 'Mục này đã bị xóa.' }).catch(() => {});
      }
      await ctx.answerCallbackQuery({ text: `🗑️ Đã xóa #${taskId}` }).catch(() => {});
      return editSafe(ctx, `🗑️ <b>Đã xóa #${taskId}</b>: <i>${escapeHtml(res.task.title)}</i>`);
    }

    // 4. Snooze reminder without changing original due_at: r:snooze:<taskId>:<minutes>
    if (data.startsWith('r:snooze:')) {
      const parts = data.split(':');
      const taskId = Number(parts[2]);
      const minutes = Number(parts[3]);
      if (!Number.isInteger(taskId) || !Number.isInteger(minutes) || minutes <= 0) {
        return ctx.answerCallbackQuery({ text: 'Dữ liệu hoãn không hợp lệ.' }).catch(() => {});
      }

      const remindAt = nowMs + minutes * 60 * 1000;
      const remId = reminderRepo.addSnoozeReminder(taskId, chatId, remindAt, nowMs);
      if (!remId) {
        return ctx.answerCallbackQuery({ text: 'Task đã xong hoặc không còn tồn tại.', show_alert: true }).catch(() => {});
      }
      const task = taskRepo.getById(taskId, chatId);
      await ctx.answerCallbackQuery({ text: `💤 Đã hoãn +${minutes} phút` }).catch(() => {});
      return editSafe(
        ctx,
        `💤 <b>Đã hoãn #${taskId} (+${minutes}p)</b>\n` +
          `${escapeHtml(task?.title || '')}\n` +
          `⏰ Nhắc lại lúc: <b>${escapeHtml(formatFriendlyVi(remindAt, timeZone, nowMs))}</b>`
      );
    }

    // 5. Reschedule to tomorrow 09:00: r:tom9:<taskId>
    if (data.startsWith('r:tom9:')) {
      const taskId = Number(data.slice('r:tom9:'.length));
      const today = getTimeZoneParts(nowMs, timeZone);
      const tomorrow = addDaysToCalendarDate(today, 1);
      const tom9Ms = zonedWallTimeToUtcMs({ ...tomorrow, hour: 9, minute: 0, second: 0 }, timeZone);

      const res = taskRepo.rescheduleTask(taskId, chatId, tom9Ms, nowMs);
      if (!res.updated || !res.task) {
        return ctx.answerCallbackQuery({ text: 'Không thể dời lịch mục này.' }).catch(() => {});
      }
      await ctx.answerCallbackQuery({ text: '☀️ Đã dời sang 09:00 ngày mai' }).catch(() => {});
      return editSafe(
        ctx,
        `☀️ <b>Đã dời #${taskId} sang Ngày mai 09:00</b>\n${escapeHtml(res.task.title)}`
      );
    }

    // 6. Ask custom reschedule time: r:askdate:<taskId>
    if (data.startsWith('r:askdate:')) {
      const taskId = Number(data.slice('r:askdate:'.length));
      const task = taskRepo.getById(taskId, chatId);
      if (!task || task.status === 'deleted') {
        return ctx.answerCallbackQuery({ text: 'Không tìm thấy mục này.' }).catch(() => {});
      }
      stateRepo.setState(chatId, {
        action: 'awaiting_reschedule_time',
        targetId: taskId,
        nowMs
      });
      await ctx.answerCallbackQuery().catch(() => {});
      return ctx.reply(
        `📅 Nhập thời gian mới cho <code>#${taskId}</code> (<i>${escapeHtml(task.title)}</i>)\n` +
          `Ví dụ: <code>t6 14h</code>, <code>mai 9h30</code>, <code>30p nữa</code> (hoặc /cancel để hủy):`,
        { parse_mode: 'HTML' }
      );
    }

    // 7. Save invalid-@ message explicitly as Note: n:saveinvalid
    if (data === 'n:saveinvalid') {
      const state = stateRepo.getActiveState(chatId, nowMs);
      if (!state || state.action !== 'awaiting_invalid_time_choice' || !state.payload) {
        return ctx.answerCallbackQuery({ text: 'Phiên xác nhận đã hết hạn.' }).catch(() => {});
      }
      stateRepo.clearState(chatId);
      const { title, rawText, tags, priority, sourceMeta } = state.payload;
      const { task } = taskRepo.createTaskOrNote({
        chatId,
        type: 'note',
        title,
        rawText,
        tags,
        priority,
        dueAt: null,
        sourceMeta,
        nowMs
      });
      await ctx.answerCallbackQuery({ text: '📝 Đã lưu thành Note' }).catch(() => {});
      return editSafe(ctx, formatCreatedCard(task, { timeZone, nowMs }), {
        reply_markup: buildCreatedKeyboard(task)
      });
    }

    // 8. Pagination: list:<filter>:<page>
    if (data.startsWith('list:')) {
      const [, filter, pageStr] = data.split(':');
      const payload = buildListPayload(taskRepo, chatId, {
        filter: filter || 'all',
        page: Number(pageStr) || 1,
        timeZone,
        nowMs
      });
      await ctx.answerCallbackQuery().catch(() => {});
      return editSafe(ctx, payload.text, payload.reply_markup ? { reply_markup: payload.reply_markup } : {});
    }

    // 9. Settings callbacks: cfg:digest:toggle | cfg:digest:time:HH:mm
    if (data === 'cfg:digest:toggle') {
      const updated = settingsRepo.toggleMorningDigest(chatId, {
        timeZone: config.timeZone,
        morningDigestTime: config.morningDigestTime
      });
      const view = buildSettingsView(updated, config);
      await ctx.answerCallbackQuery({ text: updated.morning_digest_enabled ? '🔔 Đã bật điểm danh' : '🔕 Đã tắt điểm danh' }).catch(() => {});
      return editSafe(ctx, view.text, { reply_markup: view.reply_markup });
    }

    if (data.startsWith('cfg:digest:time:')) {
      const timeStr = data.slice('cfg:digest:time:'.length);
      if (!/^(07|08|09):00$/.test(timeStr)) {
        return ctx.answerCallbackQuery().catch(() => {});
      }
      const updated = settingsRepo.setMorningDigestTime(chatId, timeStr, {
        timeZone: config.timeZone,
        morningDigestTime: config.morningDigestTime
      });
      const view = buildSettingsView(updated, config);
      await ctx.answerCallbackQuery({ text: `✅ Đổi giờ điểm danh sang ${timeStr}` }).catch(() => {});
      return editSafe(ctx, view.text, { reply_markup: view.reply_markup });
    }

    return ctx.answerCallbackQuery().catch(() => {});
  });
}

module.exports = {
  registerCallbackHandlers
};
