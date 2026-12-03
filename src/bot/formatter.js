const { InlineKeyboard } = require('grammy');
const { formatFriendlyVi, formatShortDateTime } = require('../utils/time');

const PRIORITY_BADGE = {
  high: '🔴',
  med: '🟡',
  low: '🟢'
};

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripHtmlTags(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

async function sendSafeSingle(api, chatId, html, extra = {}) {
  try {
    return await api.sendMessage(chatId, html, { parse_mode: 'HTML', ...extra });
  } catch (err) {
    const desc = String(err?.description || err?.message || '');
    if (desc.includes("can't parse entities") || desc.includes('parse entities')) {
      const plainExtra = { ...extra };
      delete plainExtra.parse_mode;
      return await api.sendMessage(chatId, stripHtmlTags(html), plainExtra);
    }
    throw err;
  }
}

async function editSafe(ctx, html, extra = {}) {
  try {
    return await ctx.editMessageText(html, { parse_mode: 'HTML', ...extra });
  } catch (err) {
    const desc = String(err?.description || err?.message || '');
    if (desc.includes('message is not modified')) {
      return null;
    }
    if (desc.includes("can't parse entities") || desc.includes('parse entities')) {
      const plainExtra = { ...extra };
      delete plainExtra.parse_mode;
      return await ctx.editMessageText(stripHtmlTags(html), plainExtra);
    }
    throw err;
  }
}

async function sendChunked(api, chatId, text, extra = {}) {
  const clean = String(text || '').trim();
  if (!clean) return null;
  const maxLen = 3900;
  let remaining = clean;
  let lastResult = null;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      lastResult = await sendSafeSingle(api, chatId, remaining, extra);
      break;
    }
    let splitIdx = remaining.lastIndexOf('\n', maxLen);
    if (splitIdx < maxLen / 2) {
      splitIdx = maxLen;
    }
    lastResult = await sendSafeSingle(api, chatId, remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).replace(/^\n+/, '');
  }
  return lastResult;
}

async function sendSafe(api, chatId, html, extra = {}) {
  const text = String(html || '');
  if (text.length > 3900) {
    return sendChunked(api, chatId, text, extra);
  }
  return sendSafeSingle(api, chatId, text, extra);
}

function formatTagsHtml(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return '';
  return tags.map((t) => `<code>#${escapeHtml(t)}</code>`).join(' ');
}

function buildReminderKeyboard(taskId) {
  return new InlineKeyboard()
    .text('✅ Xong', `t:done:${taskId}`)
    .text('💤 +15p', `r:snooze:${taskId}:15`)
    .text('💤 +1h', `r:snooze:${taskId}:60`)
    .row()
    .text('☀️ Mai 9h', `r:tom9:${taskId}`)
    .text('📅 Dời', `r:askdate:${taskId}`);
}

function buildCreatedKeyboard(task) {
  const kb = new InlineKeyboard();
  if (task.type === 'task') {
    kb.text('✅ Xong', `t:done:${task.id}`);
  } else {
    kb.text('📅 Gắn lịch', `r:askdate:${task.id}`).text('🤖 Chia task', `p:askai:${task.id}`);
  }
  kb.text('🗑️ Xóa', `t:del:${task.id}`);
  return kb;
}

function formatCreatedCard(task, { timeZone, nowMs, remindersCreated = 0 } = {}) {
  const icon = task.type === 'task' ? '📌' : '📝';
  const kindLabel = task.type === 'task' ? 'Task' : 'Note';
  const badge = PRIORITY_BADGE[task.priority] || '🟡';
  const lines = [
    `${icon} <b>Đã lưu ${kindLabel} #${task.id}</b>`,
    `${badge} ${escapeHtml(task.title)}`
  ];

  if (task.due_at != null) {
    const preNote = remindersCreated > 1 ? ' <i>(nhắc trước 30p)</i>' : '';
    lines.push(`⏰ <b>Hạn:</b> ${escapeHtml(formatFriendlyVi(task.due_at, timeZone, nowMs))}${preNote}`);
  }

  const tagsHtml = formatTagsHtml(task.tags);
  if (tagsHtml) {
    lines.push(`🏷️ ${tagsHtml}`);
  }

  if (task.sourceMeta?.fromLabel) {
    lines.push(`↪️ <i>Chuyển tiếp từ: ${escapeHtml(task.sourceMeta.fromLabel)}</i>`);
  }

  return lines.join('\n');
}

function formatReminderMessage(reminder, { timeZone, nowMs, isLate }) {
  const badge = PRIORITY_BADGE[reminder.task_priority] || '🟡';
  const isPre = reminder.kind === 'pre';
  const isSnooze = reminder.kind === 'snooze';

  let header = '⏰ <b>ĐẾN HẠN</b>';
  if (isLate) {
    header = `⚠️ <b>NHẮC BÙ</b> <i>(lịch gốc ${escapeHtml(formatShortDateTime(reminder.remind_at, timeZone))})</i>`;
  } else if (isPre) {
    header = '🔔 <b>SẮP ĐẾN HẠN (còn 30 phút)</b>';
  } else if (isSnooze) {
    header = '💤 <b>NHẮC LẠI</b>';
  }

  const lines = [
    `${header} — <code>#${reminder.task_id}</code>`,
    `${badge} <b>${escapeHtml(reminder.task_title)}</b>`
  ];

  if (reminder.task_due_at != null && (isPre || isSnooze || isLate)) {
    lines.push(`📅 Deadline gốc: ${escapeHtml(formatFriendlyVi(reminder.task_due_at, timeZone, nowMs))}`);
  }

  const tagsHtml = formatTagsHtml(reminder.task_tags);
  if (tagsHtml) {
    lines.push(`🏷️ ${tagsHtml}`);
  }

  return lines.join('\n');
}

function formatCatchUpDigest(lateReminders, { timeZone }) {
  const lines = [
    `⚠️ <b>Có ${lateReminders.length} nhắc nhở bị trễ khi máy nghỉ:</b>`,
    ''
  ];

  for (const r of lateReminders.slice(0, 15)) {
    const badge = PRIORITY_BADGE[r.task_priority] || '🟡';
    const sched = formatShortDateTime(r.remind_at, timeZone);
    lines.push(`• ${badge} <code>#${r.task_id}</code> ${escapeHtml(r.task_title)} <i>(${escapeHtml(sched)})</i>`);
  }

  if (lateReminders.length > 15) {
    lines.push(`\n<i>... và ${lateReminders.length - 15} việc khác.</i>`);
  }
  lines.push('\n👉 Gõ /today để xem và xử lý từng việc.');
  return lines.join('\n');
}

function formatTaskLine(task, { timeZone, nowMs, showDate = true } = {}) {
  const badge = PRIORITY_BADGE[task.priority] || '🟡';
  const timePart =
    task.due_at != null
      ? ` — <i>${escapeHtml(showDate ? formatFriendlyVi(task.due_at, timeZone, nowMs) : formatShortDateTime(task.due_at, timeZone))}</i>`
      : '';
  const tagsPart = task.tags?.length ? ` ${formatTagsHtml(task.tags)}` : '';
  const donePrefix = task.status === 'done' ? '✅ ' : '';
  return `• ${donePrefix}${badge} <code>#${task.id}</code> ${escapeHtml(task.title)}${timePart}${tagsPart}`;
}

function buildQuickDoneKeyboard(tasks, { maxButtons = 12, context = '' } = {}) {
  const kb = new InlineKeyboard();
  const slice = tasks.filter((t) => t.status === 'pending').slice(0, maxButtons);
  if (slice.length === 0) return undefined;

  slice.forEach((task, idx) => {
    const candidate = context ? `t:done:${task.id}:${context}` : `t:done:${task.id}`;
    const cbData = Buffer.byteLength(candidate, 'utf8') <= 64 ? candidate : `t:done:${task.id}`;
    kb.text(`✅ #${task.id}`, cbData);
    if ((idx + 1) % 3 === 0 && idx < slice.length - 1) {
      kb.row();
    }
  });
  return kb;
}

function formatTodayView({ overdue, today, timeZone, nowMs }) {
  if (overdue.length === 0 && today.length === 0) {
    return '🎉 <b>Hôm nay trống lịch!</b> Không có việc quá hạn hay đến hạn trong ngày.';
  }

  const sections = [];
  if (overdue.length > 0) {
    sections.push(`🔥 <b>QUÁ HẠN (${overdue.length}):</b>`);
    for (const t of overdue) {
      sections.push(formatTaskLine(t, { timeZone, nowMs }));
    }
  }
  if (today.length > 0) {
    if (sections.length > 0) sections.push('');
    sections.push(`📅 <b>HÔM NAY (${today.length}):</b>`);
    for (const t of today) {
      sections.push(formatTaskLine(t, { timeZone, nowMs }));
    }
  }
  return sections.join('\n');
}

function formatWeekView({ tasks, timeZone, nowMs }) {
  if (tasks.length === 0) {
    return '📭 <b>7 ngày tới chưa có deadline nào.</b>';
  }
  const lines = [`🗓️ <b>DEADLINE 7 NGÀY TỚI (${tasks.length}):</b>`, ''];
  for (const t of tasks) {
    lines.push(formatTaskLine(t, { timeZone, nowMs }));
  }
  return lines.join('\n');
}

function formatListView({ title, items, total, page, totalPages, filter, timeZone, nowMs }) {
  if (total === 0) {
    return `📭 <b>${escapeHtml(title)}</b> hiện đang trống.`;
  }

  const lines = [`📋 <b>${escapeHtml(title)}</b> (${total} mục — trang ${page}/${totalPages})`, ''];
  for (const t of items) {
    lines.push(formatTaskLine(t, { timeZone, nowMs }));
  }

  const kb = new InlineKeyboard();
  const pendingSlice = items.filter((t) => t.status === 'pending').slice(0, 6);
  pendingSlice.forEach((t, idx) => {
    const candidate = `t:done:${t.id}:list:${filter}:${page}`;
    const cbData = Buffer.byteLength(candidate, 'utf8') <= 64 ? candidate : `t:done:${t.id}`;
    kb.text(`✅ #${t.id}`, cbData);
    if ((idx + 1) % 3 === 0 && idx < pendingSlice.length - 1) kb.row();
  });

  if (totalPages > 1) {
    const prevCb = `list:${filter}:${page - 1}`;
    const nextCb = `list:${filter}:${page + 1}`;
    if (Buffer.byteLength(prevCb, 'utf8') <= 64 && Buffer.byteLength(nextCb, 'utf8') <= 64) {
      if (pendingSlice.length > 0) kb.row();
      if (page > 1) kb.text('⬅️ Trước', prevCb);
      kb.text(`${page}/${totalPages}`, 'noop');
      if (page < totalPages) kb.text('Sau ➡️', nextCb);
    }
  }

  return {
    text: lines.join('\n'),
    reply_markup: pendingSlice.length > 0 || totalPages > 1 ? kb : undefined
  };
}

function formatMorningDigest({ overdue, today, upcoming, timeZone, nowMs }) {
  if (overdue.length === 0 && today.length === 0 && upcoming.length === 0) {
    return '☀️ <b>Chào buổi sáng!</b> Hôm nay và 3 ngày tới bạn chưa có deadline nào.';
  }

  const lines = ['☀️ <b>ĐIỂM DANH BUỔI SÁNG</b>', ''];
  if (overdue.length > 0) {
    lines.push(`🔥 <b>Quá hạn (${overdue.length}):</b>`);
    overdue.slice(0, 10).forEach((t) => lines.push(formatTaskLine(t, { timeZone, nowMs })));
    lines.push('');
  }
  if (today.length > 0) {
    lines.push(`📅 <b>Hôm nay (${today.length}):</b>`);
    today.slice(0, 15).forEach((t) => lines.push(formatTaskLine(t, { timeZone, nowMs })));
    lines.push('');
  }
  if (upcoming.length > 0) {
    lines.push(`🗓️ <b>Sắp tới 3 ngày (${upcoming.length}):</b>`);
    upcoming.slice(0, 10).forEach((t) => lines.push(formatTaskLine(t, { timeZone, nowMs })));
  }

  return lines.join('\n').trim();
}

function formatDraftCard(draft, { timeZone, nowMs = Date.now() } = {}) {
  const lines = [
    `🤖 <b>KẾ HOẠCH GỢI Ý (#${draft.id})</b>`,
    `🎯 <i>${escapeHtml(draft.goal)}</i>`,
    ''
  ];

  draft.items.forEach((item, idx) => {
    const badge = PRIORITY_BADGE[item.priority] || '🟡';
    const timeStr = formatFriendlyVi(item.dueAt, timeZone, nowMs);
    const durPart = item.estimatedMinutes ? ` · ⏱️ ${item.estimatedMinutes}p` : '';
    const tagsPart = item.tags?.length ? ` · ${formatTagsHtml(item.tags)}` : '';
    lines.push(`${idx + 1}. ${badge} <b>${escapeHtml(item.title)}</b>`);
    lines.push(`   ⏰ ${escapeHtml(timeStr)}${durPart}${tagsPart}`);
  });

  lines.push('');
  lines.push('<i>Bấm xác nhận để lưu vào danh sách việc &amp; bật nhắc nhở:</i>');
  return lines.join('\n');
}

function buildDraftKeyboard(draft) {
  const kb = new InlineKeyboard();
  kb.text(`✅ Lưu tất cả (${draft.items.length})`, `p:ok:${draft.id}`).row();

  if (draft.items.length > 1) {
    const dropLimit = Math.min(draft.items.length, 5);
    for (let i = 0; i < dropLimit; i += 1) {
      kb.text(`❌ #${i + 1}`, `p:drop:${draft.id}:${i}`);
    }
    kb.row();
    if (draft.items.length > 5) {
      for (let i = 5; i < Math.min(draft.items.length, 10); i += 1) {
        kb.text(`❌ #${i + 1}`, `p:drop:${draft.id}:${i}`);
      }
      kb.row();
    }
  }

  kb.text('📅 Dời sang mai', `p:tom:${draft.id}`)
    .text('✏️ Chỉnh sửa', `p:revise:${draft.id}`)
    .text('🗑️ Hủy', `p:cancel:${draft.id}`);

  return kb;
}

function formatConfirmedDraftMessage(draft, createdTasks, { timeZone, nowMs = Date.now() } = {}) {
  const lines = [
    `✅ <b>Đã lưu ${createdTasks.length} task từ kế hoạch #${draft.id}</b>`,
    `🎯 <i>${escapeHtml(draft.goal)}</i>`,
    ''
  ];
  for (const t of createdTasks) {
    const badge = PRIORITY_BADGE[t.priority] || '🟡';
    const timeStr = formatFriendlyVi(t.due_at, timeZone, nowMs);
    lines.push(`• ${badge} <code>#${t.id}</code> ${escapeHtml(t.title)} — <i>${escapeHtml(timeStr)}</i>`);
  }
  return lines.join('\n');
}

function buildBulkUndoKeyboard() {
  return new InlineKeyboard().text('↩️ Hoàn tác đợt này', 'imp:undo');
}

function formatBulkSavedCard({ createdTasks, taskCount, noteCount, truncatedCount = 0, timeZone, nowMs = Date.now() }) {
  const lines = [
    `📦 <b>Đã import ${createdTasks.length} mục</b> (${taskCount} Task · ${noteCount} Note)`,
    ''
  ];

  const visible = createdTasks.slice(0, 15);
  for (const t of visible) {
    const icon = t.type === 'task' ? '📌' : '📝';
    const badge = PRIORITY_BADGE[t.priority] || '🟡';
    const duePart = t.due_at != null ? ` — <i>${escapeHtml(formatFriendlyVi(t.due_at, timeZone, nowMs))}</i>` : '';
    const tagsPart = t.tags?.length ? ` ${formatTagsHtml(t.tags)}` : '';
    lines.push(`• ${icon}${badge} <code>#${t.id}</code> ${escapeHtml(t.title)}${duePart}${tagsPart}`);
  }

  if (createdTasks.length > visible.length) {
    lines.push(`\n<i>... và ${createdTasks.length - visible.length} mục khác.</i>`);
  }

  if (truncatedCount > 0) {
    lines.push(`\nℹ️ <i>Giới hạn tối đa 30 mục/lần (đã bỏ qua ${truncatedCount} mục vượt giới hạn).</i>`);
  }

  return lines.join('\n');
}

function buildBulkPreviewKeyboard({ validCount, invalidNoteableCount }) {
  const kb = new InlineKeyboard();
  if (validCount > 0) {
    kb.text(`✅ Chỉ lưu ${validCount} mục hợp lệ`, 'imp:ok').row();
  }
  if (invalidNoteableCount > 0) {
    const total = validCount + invalidNoteableCount;
    kb.text(`📝 Lưu cả ${total} (lỗi → Note)`, 'imp:allnote').row();
  }
  kb.text('❌ Hủy', 'imp:cancel');
  return kb;
}

function formatBulkPreviewCard({ validItems, invalidItems, truncatedCount = 0, timeZone, nowMs = Date.now() }) {
  const lines = [
    `⚠️ <b>Kiểm tra trước khi import</b> (${validItems.length} hợp lệ · ${invalidItems.length} lỗi)`,
    ''
  ];

  if (validItems.length > 0) {
    lines.push(`<b>✅ Hợp lệ (${validItems.length}):</b>`);
    for (const item of validItems.slice(0, 12)) {
      const icon = item.type === 'task' ? '📌' : '📝';
      const duePart = item.dueAt != null ? ` — <i>${escapeHtml(formatFriendlyVi(item.dueAt, timeZone, nowMs))}</i>` : '';
      const tagsPart = item.tags?.length ? ` ${formatTagsHtml(item.tags)}` : '';
      lines.push(`• #${item.index} ${icon} ${escapeHtml(item.title)}${duePart}${tagsPart}`);
    }
    if (validItems.length > 12) {
      lines.push(`<i>... và ${validItems.length - 12} mục hợp lệ khác.</i>`);
    }
    lines.push('');
  }

  lines.push(`<b>⚠️ Mục có lỗi (${invalidItems.length}):</b>`);
  for (const bad of invalidItems.slice(0, 10)) {
    const reason =
      bad.status === 'invalid_time'
        ? `Không hiểu mốc thời gian <code>${escapeHtml(bad.badExpr)}</code>`
        : 'Thiếu nội dung tiêu đề';
    lines.push(`• Mục #${bad.index}: ${reason} (<i>${escapeHtml(bad.rawText.slice(0, 60))}</i>)`);
  }
  if (invalidItems.length > 10) {
    lines.push(`<i>... và ${invalidItems.length - 10} mục lỗi khác.</i>`);
  }

  if (truncatedCount > 0) {
    lines.push(`\nℹ️ <i>Giới hạn tối đa 30 mục/lần (đã bỏ qua ${truncatedCount} mục vượt giới hạn).</i>`);
  }

  return lines.join('\n');
}

module.exports = {
  PRIORITY_BADGE,
  escapeHtml,
  stripHtmlTags,
  sendSafe,
  editSafe,
  sendChunked,
  formatTagsHtml,
  buildReminderKeyboard,
  buildCreatedKeyboard,
  buildQuickDoneKeyboard,
  formatCreatedCard,
  formatReminderMessage,
  formatCatchUpDigest,
  formatTaskLine,
  formatTodayView,
  formatWeekView,
  formatListView,
  formatMorningDigest,
  formatDraftCard,
  buildDraftKeyboard,
  formatConfirmedDraftMessage,
  buildBulkUndoKeyboard,
  formatBulkSavedCard,
  buildBulkPreviewKeyboard,
  formatBulkPreviewCard
};
