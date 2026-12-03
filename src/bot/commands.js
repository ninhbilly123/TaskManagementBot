const { InputFile, InlineKeyboard } = require('grammy');
const { getDayBoundsMs, getTimeZoneParts, formatFriendlyVi } = require('../utils/time');
const {
  escapeHtml,
  sendSafe,
  formatTodayView,
  formatWeekView,
  formatListView,
  formatTaskLine,
  buildQuickDoneKeyboard
} = require('./formatter');
const { runPlanningFlow } = require('./aiFlow');
const { runBulkImportFlow } = require('./bulkFlow');

const PAGE_SIZE = 8;

const COMMAND_MENU = [
  { command: 'ai', description: 'Nhờ Gemini chia nhỏ mục tiêu thành task' },
  { command: 'import', description: 'Nhập nhiều task/note cùng lúc (| hoặc ;)' },
  { command: 'today', description: 'Việc quá hạn & hôm nay' },
  { command: 'week', description: 'Lịch deadline 7 ngày tới' },
  { command: 'notes', description: 'Xem ghi chú chưa có hạn' },
  { command: 'list', description: 'Xem & lọc (/list #tag|done|all)' },
  { command: 'search', description: 'Tìm kiếm task/note' },
  { command: 'done', description: 'Đánh dấu xong (/done id)' },
  { command: 'del', description: 'Xóa task/note (/del id)' },
  { command: 'export', description: 'Xuất file backup (.md / .json)' },
  { command: 'settings', description: 'Cài đặt điểm danh sáng & múi giờ' },
  { command: 'cancel', description: 'Hủy thao tác đang chờ' },
  { command: 'help', description: 'Hướng dẫn cú pháp & ví dụ' }
];

function buildSettingsView(settings, config) {
  const statusIcon = settings.morning_digest_enabled ? '🟢 Đang bật' : '🔴 Đang tắt';
  const geminiStatus = config.geminiApiKey
    ? `🟢 Đã cấu hình (<code>${escapeHtml(config.geminiModel)}</code>)`
    : '⚪ Chưa cấu hình <code>GEMINI_API_KEY</code>';
  const text =
    `⚙️ <b>CÀI ĐẶT BOT</b>\n\n` +
    `• <b>Múi giờ:</b> <code>${escapeHtml(settings.timezone)}</code>\n` +
    `• <b>Điểm danh buổi sáng:</b> ${statusIcon} lúc <code>${escapeHtml(settings.morning_digest_time)}</code>\n` +
    `• <b>Gemini Planner:</b> ${geminiStatus}`;

  const kb = new InlineKeyboard()
    .text(settings.morning_digest_enabled ? '🔕 Tắt điểm danh sáng' : '🔔 Bật điểm danh sáng', 'cfg:digest:toggle')
    .row()
    .text('🕖 07:00', 'cfg:digest:time:07:00')
    .text('🕗 08:00', 'cfg:digest:time:08:00')
    .text('🕘 09:00', 'cfg:digest:time:09:00');

  return { text, reply_markup: kb };
}

function buildTodayPayload(taskRepo, chatId, timeZone, nowMs) {
  const { startMs: todayStartMs, endMs: todayEndMs } = getDayBoundsMs(nowMs, timeZone, 0);
  const all = taskRepo.listOverdueAndToday(chatId, todayEndMs);
  const overdue = all.filter((t) => t.due_at < todayStartMs);
  const today = all.filter((t) => t.due_at >= todayStartMs);

  const text = formatTodayView({ overdue, today, timeZone, nowMs });
  const replyMarkup = buildQuickDoneKeyboard([...overdue, ...today], { context: 'today' });
  return { text, reply_markup: replyMarkup };
}

function buildListPayload(taskRepo, chatId, { filter = 'all', page = 1, timeZone, nowMs }) {
  const safePage = Math.max(1, Number(page) || 1);
  if (filter === 'notes') {
    const { items, total } = taskRepo.listNotes(chatId, {
      limit: PAGE_SIZE,
      offset: (safePage - 1) * PAGE_SIZE
    });
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const boundedPage = Math.min(safePage, totalPages);
    const actualItems =
      boundedPage !== safePage
        ? taskRepo.listNotes(chatId, { limit: PAGE_SIZE, offset: (boundedPage - 1) * PAGE_SIZE }).items
        : items;

    const view = formatListView({
      title: 'Ghi chú (Notes)',
      items: actualItems,
      total,
      page: boundedPage,
      totalPages,
      filter: 'notes',
      timeZone,
      nowMs
    });
    return typeof view === 'string' ? { text: view } : view;
  }

  const { items, total } = taskRepo.listFiltered(chatId, {
    filter,
    limit: PAGE_SIZE,
    offset: (safePage - 1) * PAGE_SIZE
  });
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const boundedPage = Math.min(safePage, totalPages);
  const actualItems =
    boundedPage !== safePage
      ? taskRepo.listFiltered(chatId, { filter, limit: PAGE_SIZE, offset: (boundedPage - 1) * PAGE_SIZE }).items
      : items;

  const title =
    filter === 'done'
      ? 'Việc đã hoàn thành'
      : filter === 'all'
        ? 'Tất cả việc đang chờ'
        : `Lọc theo #${filter.replace(/^#/, '')}`;

  const view = formatListView({
    title,
    items: actualItems,
    total,
    page: boundedPage,
    totalPages,
    filter,
    timeZone,
    nowMs
  });
  return typeof view === 'string' ? { text: view } : view;
}

/**
 * Register all slash commands on the grammy Bot instance.
 */
function registerCommands(bot, { taskRepo, settingsRepo, stateRepo, plannerService, config }) {
  bot.command(['start', 'help'], async (ctx) => {
    const helpText =
      `📌 <b>Task &amp; Deadline Bot</b>\n\n` +
      `<b>1. Ghi chú nhanh (nhắn thẳng không cần lệnh):</b>\n` +
      `Cú pháp: <code>&lt;Nội dung&gt; [@thời_gian] [#tag] [!ưu_tiên]</code>\n` +
      `• <code>Nộp báo cáo API @t6 17h #work !high</code>\n` +
      `• <code>Tắt bếp @30p nữa</code>\n` +
      `• <code>#idea Ý tưởng làm tool backup</code> <i>(không có @ → lưu thành Note)</i>\n` +
      `• Chuyển tiếp (forward) tin nhắn bất kỳ vào đây để lưu nhanh\n\n` +
      `<b>2. Nhập nhiều mục cùng lúc:</b>\n` +
      `• <code>/import Việc 1 @mai 9h #work | Việc 2 #idea | Việc 3 @t6 17h</code>\n` +
      `• Tự nhận diện dấu phân cách theo thứ tự <code>|</code> → <code>;</code> → xuống dòng (hỗ trợ <code>\\|</code>, tối đa 30 mục/lần)\n\n` +
      `<b>3. Nhờ Gemini AI chia nhỏ mục tiêu:</b>\n` +
      `• <code>/ai Hôm nay mình muốn học C++</code> (hoặc <code>/plan</code>)\n` +
      `• AI sẽ xem lịch rảnh hiện tại và tạo <b>bản nháp</b> để bạn duyệt trước khi lưu\n\n` +
      `<b>4. Quy ước ký hiệu:</b>\n` +
      `• Thời gian: <code>@mai 9h</code>, <code>@t6 17h</code>, <code>@25/12 10:00</code>, <code>@+30p</code>, <code>@tối nay</code>\n` +
      `• Nhãn: <code>#work</code>, <code>#study</code>, <code>#personal</code>\n` +
      `• Ưu tiên: <code>!high</code> (<code>!1</code>, tự nhắc trước 30p), <code>!med</code> (<code>!2</code>), <code>!low</code> (<code>!3</code>)\n\n` +
      `<b>5. Lệnh quản lý:</b>\n` +
      `• /import (<code>/bulk</code>) — Nhập nhiều task/note cùng lúc\n` +
      `• /ai &lt;mục tiêu&gt; (<code>/plan</code>) — Lập kế hoạch bằng Gemini\n` +
      `• /today (<code>/t</code>) — Việc quá hạn &amp; hôm nay\n` +
      `• /week (<code>/w</code>) — Lịch 7 ngày tới\n` +
      `• /notes (<code>/n</code>) — Xem các Note chưa có hạn\n` +
      `• /list [<code>#tag</code>|<code>done</code>|<code>all</code>] — Xem &amp; lọc\n` +
      `• /search &lt;từ khóa&gt; — Tìm lại việc/ghi chú\n` +
      `• /done &lt;id&gt; | /del &lt;id&gt; — Hoàn thành hoặc xóa nhanh\n` +
      `• /export [<code>json</code>] — Xuất file backup\n` +
      `• /settings — Cài đặt điểm danh sáng &amp; múi giờ`;

    await sendSafe(ctx.api, ctx.chat.id, helpText);
  });

  bot.command(['import', 'bulk'], async (ctx) => {
    const rawInput = String(ctx.match || '').trim();
    const nowMs = Date.now();
    const timeZone = ctx.userSettings?.timezone || config.timeZone;

    if (!rawInput) {
      stateRepo.setState(ctx.chat.id, {
        action: 'awaiting_bulk_import',
        ttlMs: 5 * 60 * 1000,
        nowMs
      });
      return sendSafe(
        ctx.api,
        ctx.chat.id,
        '📦 <b>Nhập nhiều Task / Note cùng lúc</b>\n\n' +
          'Hãy gửi danh sách các mục ngay tin nhắn kế tiếp, ngăn cách bằng <code>|</code>, <code>;</code> hoặc xuống dòng (gõ /cancel để hủy).\n\n' +
          '<i>Ví dụ:</i>\n' +
          '<code>Nộp báo cáo @t6 17h #work !high | Mua dây sạc #personal | Ôn C++ @mai 20h #study</code>'
      );
    }

    await runBulkImportFlow({
      api: ctx.api,
      chatId: ctx.chat.id,
      rawInput,
      taskRepo,
      stateRepo,
      timeZone,
      nowMs
    });
  });

  bot.command(['ai', 'plan'], async (ctx) => {
    const goal = String(ctx.match || '').trim();
    if (!goal) {
      return sendSafe(
        ctx.api,
        ctx.chat.id,
        '🤖 <b>Cách dùng:</b> <code>/ai &lt;mục tiêu muốn học hoặc muốn làm&gt;</code>\n' +
          'Ví dụ: <code>/ai Hôm nay mình muốn học C++</code>'
      );
    }

    const nowMs = Date.now();
    const timeZone = ctx.userSettings?.timezone || config.timeZone;

    await runPlanningFlow({
      api: ctx.api,
      chatId: ctx.chat.id,
      stateRepo,
      timeZone,
      nowMs,
      progressText: '⏳ Đang xem lịch và nhờ Gemini lập kế hoạch...',
      execute: () => plannerService.generatePlan({ chatId: ctx.chat.id, goal, timeZone, nowMs })
    });
  });

  bot.command(['today', 't'], async (ctx) => {
    const timeZone = ctx.userSettings?.timezone || config.timeZone;
    const payload = buildTodayPayload(taskRepo, ctx.chat.id, timeZone, Date.now());
    await sendSafe(ctx.api, ctx.chat.id, payload.text, payload.reply_markup ? { reply_markup: payload.reply_markup } : {});
  });

  bot.command(['week', 'w'], async (ctx) => {
    const nowMs = Date.now();
    const timeZone = ctx.userSettings?.timezone || config.timeZone;
    const { startMs } = getDayBoundsMs(nowMs, timeZone, 0);
    const { endMs } = getDayBoundsMs(nowMs, timeZone, 7);
    const tasks = taskRepo.listUpcoming(ctx.chat.id, startMs, endMs);
    const text = formatWeekView({ tasks, timeZone, nowMs });
    await sendSafe(ctx.api, ctx.chat.id, text);
  });

  bot.command(['notes', 'n'], async (ctx) => {
    const timeZone = ctx.userSettings?.timezone || config.timeZone;
    const payload = buildListPayload(taskRepo, ctx.chat.id, {
      filter: 'notes',
      page: 1,
      timeZone,
      nowMs: Date.now()
    });
    await sendSafe(ctx.api, ctx.chat.id, payload.text, payload.reply_markup ? { reply_markup: payload.reply_markup } : {});
  });

  bot.command('list', async (ctx) => {
    const rawArg = String(ctx.match || '').trim();
    const filter = rawArg ? rawArg.split(/\s+/)[0].replace(/^#/, '').toLowerCase() : 'all';
    const timeZone = ctx.userSettings?.timezone || config.timeZone;
    const payload = buildListPayload(taskRepo, ctx.chat.id, {
      filter,
      page: 1,
      timeZone,
      nowMs: Date.now()
    });
    await sendSafe(ctx.api, ctx.chat.id, payload.text, payload.reply_markup ? { reply_markup: payload.reply_markup } : {});
  });

  bot.command('search', async (ctx) => {
    const keyword = String(ctx.match || '').trim();
    if (!keyword) {
      return ctx.reply('⚠️ Cách dùng: /search <từ khóa>\nVí dụ: /search báo cáo');
    }
    const nowMs = Date.now();
    const timeZone = ctx.userSettings?.timezone || config.timeZone;
    const results = taskRepo.search(ctx.chat.id, keyword, 15);
    if (results.length === 0) {
      return sendSafe(ctx.api, ctx.chat.id, `🔍 Không tìm thấy kết quả nào cho "<code>${escapeHtml(keyword)}</code>".`);
    }
    const lines = [`🔍 <b>Kết quả cho "${escapeHtml(keyword)}" (${results.length}):</b>`, ''];
    for (const item of results) {
      lines.push(formatTaskLine(item, { timeZone, nowMs }));
    }
    const kb = buildQuickDoneKeyboard(results, { maxButtons: 9 });
    await sendSafe(ctx.api, ctx.chat.id, lines.join('\n'), kb ? { reply_markup: kb } : {});
  });

  bot.command('done', async (ctx) => {
    const id = Number(String(ctx.match || '').trim());
    if (!Number.isInteger(id) || id <= 0) {
      return ctx.reply('⚠️ Cách dùng: /done <id>\nVí dụ: /done 12');
    }
    const res = taskRepo.markDone(id, ctx.chat.id, Date.now());
    if (!res.task) {
      return ctx.reply(`❌ Không tìm thấy mục #${id}.`);
    }
    if (!res.updated) {
      return ctx.reply(`ℹ️ Mục #${id} đã hoàn thành trước đó.`);
    }
    await sendSafe(ctx.api, ctx.chat.id, `✅ Đã hoàn thành <code>#${id}</code>: <b>${escapeHtml(res.task.title)}</b>`);
  });

  bot.command('del', async (ctx) => {
    const id = Number(String(ctx.match || '').trim());
    if (!Number.isInteger(id) || id <= 0) {
      return ctx.reply('⚠️ Cách dùng: /del <id>\nVí dụ: /del 12');
    }
    const res = taskRepo.softDelete(id, ctx.chat.id, Date.now());
    if (!res.updated) {
      return ctx.reply(`❌ Không tìm thấy mục #${id} hoặc đã xóa trước đó.`);
    }
    await sendSafe(ctx.api, ctx.chat.id, `🗑️ Đã xóa <code>#${id}</code>: ${escapeHtml(res.task.title)}`);
  });

  bot.command('export', async (ctx) => {
    const arg = String(ctx.match || '').trim().toLowerCase();
    const nowMs = Date.now();
    const timeZone = ctx.userSettings?.timezone || config.timeZone;
    const dateStr = getTimeZoneParts(nowMs, timeZone).dateStr;
    const allItems = taskRepo.exportAll(ctx.chat.id);

    if (arg === 'json') {
      const jsonContent = JSON.stringify({ exportedAt: new Date(nowMs).toISOString(), timeZone, items: allItems }, null, 2);
      return ctx.replyWithDocument(new InputFile(Buffer.from(jsonContent, 'utf8'), `tasks-backup-${dateStr}.json`), {
        caption: `📦 Backup JSON (${allItems.length} mục)`
      });
    }

    const mdLines = [`# Task & Note Backup (${dateStr})`, ''];
    for (const t of allItems) {
      const check = t.status === 'done' ? 'x' : ' ';
      const due = t.due_at != null ? ` | @${formatFriendlyVi(t.due_at, timeZone, nowMs)}` : '';
      const tags = t.tags?.length ? ` | ${t.tags.map((x) => `#${x}`).join(' ')}` : '';
      mdLines.push(`- [${check}] #${t.id} (${t.type}, ${t.priority}) ${t.title}${due}${tags}`);
    }
    await ctx.replyWithDocument(new InputFile(Buffer.from(mdLines.join('\n'), 'utf8'), `tasks-backup-${dateStr}.md`), {
      caption: `📦 Backup Markdown (${allItems.length} mục). Dùng /export json nếu cần định dạng JSON.`
    });
  });

  bot.command('settings', async (ctx) => {
    const settings = settingsRepo.getOrCreate(ctx.chat.id, {
      timeZone: config.timeZone,
      morningDigestTime: config.morningDigestTime
    });
    const view = buildSettingsView(settings, config);
    await sendSafe(ctx.api, ctx.chat.id, view.text, { reply_markup: view.reply_markup });
  });

  bot.command('cancel', async (ctx) => {
    const cleared = stateRepo.clearState(ctx.chat.id);
    if (cleared) {
      return ctx.reply('✅ Đã hủy thao tác đang chờ.');
    }
    return ctx.reply('ℹ️ Hiện không có thao tác nào đang chờ.');
  });
}

module.exports = {
  COMMAND_MENU,
  registerCommands,
  buildTodayPayload,
  buildListPayload,
  buildSettingsView
};
