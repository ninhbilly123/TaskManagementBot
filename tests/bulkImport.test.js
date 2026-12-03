const test = require('node:test');
const assert = require('node:assert/strict');
const { splitBulkItems, parseBulkInput, MAX_BULK_ITEMS } = require('../src/parser/bulkParser');
const { openDatabase } = require('../src/db/client');
const { runMigrations } = require('../src/db/migrations');
const { createApp } = require('../src/app');
const { zonedWallTimeToUtcMs } = require('../src/utils/time');

const TZ = 'Asia/Ho_Chi_Minh';
const CHAT_ID = 1001;
const NOW_MS = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 4, hour: 9, minute: 0, second: 0 }, TZ);

test('splitBulkItems applies priority | > ; > newline, supports escape and bullet stripping', () => {
  // | takes precedence so internal ; is preserved
  const rPipe = splitBulkItems('Học A; B @mai 9h | Mua C #home | ');
  assert.equal(rPipe.delimiterUsed, '|');
  assert.deepEqual(rPipe.rawItems, ['Học A; B @mai 9h', 'Mua C #home']);

  // Escaped \| stays inside title
  const rEsc = splitBulkItems('So sánh A \\| B #study | Làm bài tập @17h');
  assert.deepEqual(rEsc.rawItems, ['So sánh A | B #study', 'Làm bài tập @17h']);

  // Fallback to ; when no |
  const rSemi = splitBulkItems('Việc 1 @+30p; Việc 2 #idea; ;');
  assert.equal(rSemi.delimiterUsed, ';');
  assert.deepEqual(rSemi.rawItems, ['Việc 1 @+30p', 'Việc 2 #idea']);

  // Fallback to newline with bullet cleanup
  const rLines = splitBulkItems('- Việc 1 @mai 9h\n* Việc 2 #idea\n1. Việc 3 @17h');
  assert.equal(rLines.delimiterUsed, '\n');
  assert.deepEqual(rLines.rawItems, ['Việc 1 @mai 9h', 'Việc 2 #idea', 'Việc 3 @17h']);

  // Explicit sep= directive
  const rForced = splitBulkItems('sep=; Câu có | bên trong; Mục 2');
  assert.equal(rForced.delimiterUsed, ';');
  assert.deepEqual(rForced.rawItems, ['Câu có | bên trong', 'Mục 2']);
});

test('parseBulkInput separates valid tasks/notes from invalid items and enforces maxItems cap', () => {
  const res = parseBulkInput(
    'Nộp báo cáo @t6 17h #work !high | Mua dây sạc #home | Họp team @thu 8 10h | @mai 9h #empty',
    { nowMs: NOW_MS, timeZone: TZ }
  );
  assert.equal(res.ok, true);
  assert.equal(res.validItems.length, 2);
  assert.equal(res.validItems[0].type, 'task');
  assert.equal(res.validItems[1].type, 'note');
  assert.equal(res.invalidItems.length, 2);
  assert.equal(res.invalidItems[0].status, 'invalid_time');
  assert.equal(res.invalidItems[1].status, 'empty_title');

  // Cap at MAX_BULK_ITEMS (30)
  const many = Array.from({ length: 35 }, (_, i) => `Note ${i + 1}`).join(' | ');
  const capped = parseBulkInput(many, { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(capped.validItems.length, MAX_BULK_ITEMS);
  assert.equal(capped.truncatedCount, 5);
});

test('end-to-end /import saves immediately with undo, handles empty /import follow-up, and previews partial errors', async () => {
  const db = openDatabase(':memory:');
  runMigrations(db);

  const config = {
    botToken: '123456:TEST',
    allowedUserIds: new Set([CHAT_ID]),
    timeZone: TZ,
    dbPath: ':memory:',
    schedulerTickMs: 30000,
    morningDigestTime: '08:00',
    geminiApiKey: '',
    geminiModel: 'gemini-2.5-flash'
  };

  const silentLogger = { log() {}, warn() {}, error() {} };
  const app = createApp({ config, db, logger: silentLogger });
  const { bot } = app;
  bot.botInfo = {
    id: 777,
    is_bot: true,
    first_name: 'TaskBot',
    username: 'task_test_bot',
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false
  };

  const apiCalls = [];
  bot.api.config.use(async (_prev, method, payload) => {
    apiCalls.push({ method, payload });
    if (method === 'answerCallbackQuery') return { ok: true, result: true };
    return {
      ok: true,
      result: {
        message_id: apiCalls.length + 100,
        date: Math.floor(Date.now() / 1000),
        chat: { id: payload.chat_id || CHAT_ID, type: 'private' },
        text: payload.text || ''
      }
    };
  });

  let seq = 1;
  async function sendText(text) {
    const entities = text.startsWith('/')
      ? [{ type: 'bot_command', offset: 0, length: text.split(/\s+/)[0].length }]
      : [];
    await bot.handleUpdate({
      update_id: seq++,
      message: {
        message_id: seq,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT_ID, type: 'private' },
        from: { id: CHAT_ID, is_bot: false, first_name: 'User' },
        text,
        ...(entities.length ? { entities } : {})
      }
    });
  }

  async function click(data) {
    await bot.handleUpdate({
      update_id: seq++,
      callback_query: {
        id: `cb_${seq}`,
        from: { id: CHAT_ID, is_bot: false, first_name: 'User' },
        chat_instance: 'ci',
        data,
        message: {
          message_id: 500,
          date: Math.floor(Date.now() / 1000),
          chat: { id: CHAT_ID, type: 'private' },
          text: 'bulk'
        }
      }
    });
  }

  // 1. All valid -> saves immediately with Undo button
  await sendText('/import Việc A @+1h #work !high | Ghi chú B #idea | Việc C @+2h');
  const savedMsg = apiCalls.at(-1);
  assert.match(savedMsg.payload.text, /Đã import 3 mục.*2 Task · 1 Note/);
  assert.equal(savedMsg.payload.reply_markup.inline_keyboard[0][0].callback_data, 'imp:undo');
  assert.equal(app.taskRepo.exportAll(CHAT_ID).length, 3);

  // Undo deletes all 3 and cancels their reminders
  await click('imp:undo');
  assert.match(apiCalls.at(-1).payload.text, /Đã hoàn tác đợt import.*3 mục/);
  assert.equal(app.taskRepo.exportAll(CHAT_ID).length, 0);
  const pendingRem = db.prepare("SELECT COUNT(*) AS c FROM reminders WHERE status = 'pending'").get().c;
  assert.equal(pendingRem, 0);

  // Double-click undo is safely rejected
  await click('imp:undo');
  assert.match(apiCalls.at(-1).payload.text, /hết hạn hoặc đã thực hiện/);

  // 2. Empty /import -> follow-up multiline paste
  await sendText('/import');
  assert.match(apiCalls.at(-1).payload.text, /Hãy gửi danh sách các mục/);
  await sendText('- Task dòng 1 @+1h\n- Note dòng 2 #study');
  assert.match(apiCalls.at(-1).payload.text, /Đã import 2 mục/);
  assert.equal(app.taskRepo.exportAll(CHAT_ID).length, 2);

  // 3. Partial error -> Preview -> Save all (invalid time converted to Note)
  await sendText('/bulk Việc tốt @+1h #work ; Họp lỗi @thu 8 10h #work');
  assert.match(apiCalls.at(-1).payload.text, /Kiểm tra trước khi import.*1 hợp lệ · 1 lỗi/);
  assert.equal(app.taskRepo.exportAll(CHAT_ID).length, 2); // not saved yet

  await click('imp:allnote');
  assert.match(apiCalls.at(-1).payload.text, /Đã import 2 mục.*1 Task · 1 Note/);
  assert.equal(app.taskRepo.exportAll(CHAT_ID).length, 4);

  // 4. Partial error -> imp:ok saves ONLY valid items
  await sendText('/import Việc hợp lệ #ok | Lỗi @t6 25h');
  await click('imp:ok');
  assert.match(apiCalls.at(-1).payload.text, /Đã import 1 mục.*0 Task · 1 Note/);
  assert.equal(app.taskRepo.exportAll(CHAT_ID).length, 5);

  db.close();
});
