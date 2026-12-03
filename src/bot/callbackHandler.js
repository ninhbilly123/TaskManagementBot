const { InlineKeyboard } = require('grammy');
const { getTimeZoneParts, addDaysToCalendarDate, zonedWallTimeToUtcMs, formatFriendlyVi } = require('../utils/time');
const {
  escapeHtml,
  editSafe,
  buildCreatedKeyboard,
  formatCreatedCard,
  formatDraftCard,
  buildDraftKeyboard,
  formatConfirmedDraftMessage,
  buildBulkUndoKeyboard,
  formatBulkSavedCard
} = require('./formatter');
const { buildTodayPayload, buildListPayload, buildSettingsView } = require('./commands');
const { runPlanningFlow } = require('./aiFlow');
const { BULK_STATE_TTL_MS } = require('./bulkFlow');

/**
 * Register inline button callback query handlers.
 */
function registerCallbackHandlers(bot, { taskRepo, reminderRepo, settingsRepo, stateRepo, draftRepo, plannerService, config }) {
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

    // 10. AI Draft Plan callbacks: p:ok | p:drop | p:tom | p:revise | p:cancel | p:askai
    if (data.startsWith('p:ok:') && draftRepo) {
      const draftId = Number(data.slice('p:ok:'.length));
      const res = draftRepo.confirmDraftAtomic(draftId, chatId, nowMs);
      if (!res.confirmed) {
        return ctx.answerCallbackQuery({ text: 'Bản nháp đã được lưu, đã hủy hoặc hết hạn.' }).catch(() => {});
      }
      stateRepo.clearState(chatId);
      await ctx.answerCallbackQuery({ text: `✅ Đã lưu ${res.createdTasks.length} task!` }).catch(() => {});
      return editSafe(ctx, formatConfirmedDraftMessage(res.draft, res.createdTasks, { timeZone, nowMs }));
    }

    if (data.startsWith('p:drop:') && draftRepo) {
      const parts = data.split(':');
      const draftId = Number(parts[2]);
      const index = Number(parts[3]);
      const res = draftRepo.dropItem(draftId, chatId, index, nowMs);
      if (!res.updated) {
        return ctx.answerCallbackQuery({ text: 'Không thể bỏ mục này (bản nháp không còn hoạt động).' }).catch(() => {});
      }
      await ctx.answerCallbackQuery({ text: `❌ Đã bỏ mục #${index + 1}` }).catch(() => {});
      if (res.emptied) {
        return editSafe(ctx, `🗑️ <b>Đã hủy bản nháp #${draftId}</b> (không còn mục nào).`);
      }
      return editSafe(ctx, formatDraftCard(res.draft, { timeZone, nowMs }), {
        reply_markup: buildDraftKeyboard(res.draft)
      });
    }

    if (data.startsWith('p:tom:') && draftRepo) {
      const draftId = Number(data.slice('p:tom:'.length));
      const res = draftRepo.shiftAllToNextDay(draftId, chatId, timeZone, nowMs);
      if (!res.updated || !res.draft) {
        return ctx.answerCallbackQuery({ text: 'Bản nháp đã hết hạn hoặc không còn hoạt động.' }).catch(() => {});
      }
      await ctx.answerCallbackQuery({ text: '📅 Đã dời toàn bộ lịch sang ngày mai' }).catch(() => {});
      return editSafe(ctx, formatDraftCard(res.draft, { timeZone, nowMs }), {
        reply_markup: buildDraftKeyboard(res.draft)
      });
    }

    if (data.startsWith('p:revise:') && draftRepo) {
      const draftId = Number(data.slice('p:revise:'.length));
      const draft = draftRepo.getById(draftId, chatId, nowMs);
      if (!draft || draft.status !== 'pending' || draft.isExpired) {
        return ctx.answerCallbackQuery({ text: 'Bản nháp đã hết hạn hoặc không còn hoạt động.' }).catch(() => {});
      }
      stateRepo.setState(chatId, {
        action: 'awaiting_plan_revision',
        targetId: draftId,
        ttlMs: 10 * 60 * 1000,
        nowMs
      });
      await ctx.answerCallbackQuery().catch(() => {});
      return ctx.reply(
        `✏️ Nhập yêu cầu chỉnh sửa cho kế hoạch <code>#${draftId}</code>\n` +
          `Ví dụ: <i>"bỏ bước 1, gộp bước 2-3 và dời sang 20h"</i> (hoặc /cancel để hủy):`,
        { parse_mode: 'HTML' }
      );
    }

    if (data.startsWith('p:cancel:') && draftRepo) {
      const draftId = Number(data.slice('p:cancel:'.length));
      const res = draftRepo.cancelDraft(draftId, chatId);
      const active = stateRepo.getActiveState(chatId, nowMs);
      if (active && active.action === 'awaiting_plan_revision' && active.targetId === draftId) {
        stateRepo.clearState(chatId);
      }
      if (!res.updated) {
        return ctx.answerCallbackQuery({ text: 'Bản nháp đã được xử lý trước đó.' }).catch(() => {});
      }
      await ctx.answerCallbackQuery({ text: '🗑️ Đã hủy bản nháp' }).catch(() => {});
      return editSafe(ctx, `❌ <b>Đã hủy bản nháp kế hoạch #${draftId}</b>.`);
    }

    if (data.startsWith('p:askai:') && plannerService) {
      const noteId = Number(data.slice('p:askai:'.length));
      const note = taskRepo.getById(noteId, chatId);
      if (!note || note.status === 'deleted') {
        return ctx.answerCallbackQuery({ text: 'Không tìm thấy Note này.' }).catch(() => {});
      }
      await ctx.answerCallbackQuery({ text: '🤖 Đang gửi cho Gemini...' }).catch(() => {});
      return runPlanningFlow({
        api: ctx.api,
        chatId,
        stateRepo,
        timeZone,
        nowMs,
        progressText: `⏳ Đang xem lịch và chia nhỏ Note #${noteId}...`,
        execute: () => plannerService.generatePlan({ chatId, goal: note.title, timeZone, nowMs })
      });
    }

    // 11. Bulk import callbacks: imp:undo | imp:ok | imp:allnote | imp:cancel
    if (data === 'imp:undo') {
      const state = stateRepo.getActiveState(chatId, nowMs);
      if (!state || state.action !== 'last_bulk_import' || !Array.isArray(state.payload?.taskIds)) {
        return ctx.answerCallbackQuery({ text: 'Phiên hoàn tác đã hết hạn hoặc đã thực hiện.' }).catch(() => {});
      }
      if (!stateRepo.clearState(chatId)) {
        return ctx.answerCallbackQuery({ text: 'Đã hoàn tác trước đó.' }).catch(() => {});
      }
      const { deletedCount } = taskRepo.softDeleteMany(state.payload.taskIds, chatId, nowMs);
      await ctx.answerCallbackQuery({ text: `↩️ Đã xóa ${deletedCount} mục vừa import` }).catch(() => {});
      return editSafe(ctx, `↩️ <b>Đã hoàn tác đợt import</b> (đã xóa ${deletedCount} mục).`);
    }

    if (data === 'imp:ok' || data === 'imp:allnote') {
      const state = stateRepo.getActiveState(chatId, nowMs);
      if (!state || state.action !== 'awaiting_bulk_confirm' || !state.payload) {
        return ctx.answerCallbackQuery({ text: 'Phiên xác nhận import đã hết hạn.' }).catch(() => {});
      }
      if (!stateRepo.clearState(chatId)) {
        return ctx.answerCallbackQuery({ text: 'Đợt import đã được xử lý trước đó.' }).catch(() => {});
      }

      const { validItems = [], invalidItems = [], truncatedCount = 0 } = state.payload;
      let itemsToSave = validItems;

      if (data === 'imp:allnote') {
        const converted = invalidItems
          .filter((item) => item.fallbackTitle)
          .map((item) => ({
            index: item.index,
            type: 'note',
            title: item.fallbackTitle,
            rawText: item.rawText,
            tags: item.tags || [],
            priority: item.priority || 'med',
            dueAt: null
          }));
        itemsToSave = [...validItems, ...converted].sort((a, b) => a.index - b.index);
      }

      if (itemsToSave.length === 0) {
        await ctx.answerCallbackQuery({ text: 'Không có mục hợp lệ để lưu.' }).catch(() => {});
        return editSafe(ctx, '❌ <b>Không có mục hợp lệ nào được lưu.</b>');
      }

      const saved = taskRepo.createManyTasksOrNotes(chatId, itemsToSave, { nowMs });
      stateRepo.setState(chatId, {
        action: 'last_bulk_import',
        payload: { taskIds: saved.createdTasks.map((t) => t.id) },
        ttlMs: BULK_STATE_TTL_MS,
        nowMs
      });

      await ctx.answerCallbackQuery({ text: `✅ Đã import ${saved.createdTasks.length} mục` }).catch(() => {});
      const card = formatBulkSavedCard({ ...saved, truncatedCount, timeZone, nowMs });
      return editSafe(ctx, card, { reply_markup: buildBulkUndoKeyboard() });
    }

    if (data === 'imp:cancel') {
      const state = stateRepo.getActiveState(chatId, nowMs);
      if (state && state.action === 'awaiting_bulk_confirm') {
        stateRepo.clearState(chatId);
      }
      await ctx.answerCallbackQuery({ text: '❌ Đã hủy đợt import' }).catch(() => {});
      return editSafe(ctx, '❌ <b>Đã hủy đợt import.</b>');
    }

    return ctx.answerCallbackQuery().catch(() => {});
  });
}

module.exports = {
  registerCallbackHandlers
};
