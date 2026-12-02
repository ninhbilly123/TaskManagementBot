const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db/client');
const { runMigrations } = require('../src/db/migrations');
const { createApp } = require('../src/app');

const ALLOWED_USER = 1001;
const STRANGER_USER = 9999;

function setupBotHarness() {
  const db = openDatabase(':memory:');
  runMigrations(db);

  const config = {
    botToken: '123456:TEST_TOKEN',
    allowedUserIds: new Set([ALLOWED_USER]),
    timeZone: 'Asia/Ho_Chi_Minh',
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
  bot.api.config.use(async (prev, method, payload) => {
    apiCalls.push({ method, payload });
    if (method === 'answerCallbackQuery') {
      return { ok: true, result: true };
    }
    return {
      ok: true,
      result: {
        message_id: apiCalls.length + 100,
        date: Math.floor(Date.now() / 1000),
        chat: { id: payload.chat_id || ALLOWED_USER, type: 'private' },
        text: payload.text || ''
      }
    };
  });

  let updateSeq = 1;
  async function sendText(text, { userId = ALLOWED_USER, extraMsg = {} } = {}) {
    const entities = [];
    if (text.startsWith('/')) {
      const cmdToken = text.split(/\s+/)[0];
      entities.push({ type: 'bot_command', offset: 0, length: cmdToken.length });
    }
    await bot.handleUpdate({
      update_id: updateSeq++,
      message: {
        message_id: updateSeq,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: 'private' },
        from: { id: userId, is_bot: false, first_name: 'User' },
        text,
        ...(entities.length > 0 ? { entities } : {}),
        ...extraMsg
      }
    });
  }

  async function clickButton(data, { userId = ALLOWED_USER, messageText = '' } = {}) {
    await bot.handleUpdate({
      update_id: updateSeq++,
      callback_query: {
        id: `cb_${updateSeq}`,
        from: { id: userId, is_bot: false, first_name: 'User' },
        chat_instance: 'ci',
        data,
        message: {
          message_id: 500,
          date: Math.floor(Date.now() / 1000),
          chat: { id: userId, type: 'private' },
          text: messageText
        }
      }
    });
  }

  return { db, app, apiCalls, sendText, clickButton };
}

test('blocks unauthorized users for both messages and callback queries', async () => {
  const h = setupBotHarness();
  await h.sendText('Hack task @mai 9h', { userId: STRANGER_USER });
  assert.equal(h.apiCalls.length, 0);
  assert.equal(h.app.taskRepo.exportAll(STRANGER_USER).length, 0);

  await h.clickButton('t:done:1', { userId: STRANGER_USER });
  assert.equal(h.apiCalls.length, 1);
  assert.equal(h.apiCalls[0].method, 'answerCallbackQuery');
  assert.match(h.apiCalls[0].payload.text, /Không có quyền/);
  h.db.close();
});

test('captures task, note, forwarded message, and handles invalid-@ save flow', async () => {
  const h = setupBotHarness();

  await h.sendText('Nộp báo cáo @+30p #work !high');
  assert.equal(h.apiCalls.at(-1).method, 'sendMessage');
  assert.match(h.apiCalls.at(-1).payload.text, /Đã lưu Task #1/);

  await h.sendText('Ý tưởng đọc sách #idea');
  assert.match(h.apiCalls.at(-1).payload.text, /Đã lưu Note #2/);

  await h.sendText('Xem lại API auth @+2h', {
    extraMsg: {
      forward_origin: {
        type: 'user',
        date: 1700000000,
        sender_user: { id: 55, is_bot: false, first_name: 'Anh', last_name: 'Minh' }
      }
    }
  });
  assert.match(h.apiCalls.at(-1).payload.text, /Chuyển tiếp từ: Anh Minh/);

  // Invalid @ expression triggers warning + save-as-note confirmation button
  await h.sendText('Họp team @thu 8 10h #work');
  assert.match(h.apiCalls.at(-1).payload.text, /Không hiểu mốc thời gian/);
  assert.equal(h.app.taskRepo.exportAll(ALLOWED_USER).length, 3);

  await h.clickButton('n:saveinvalid');
  assert.equal(h.apiCalls.at(-1).method, 'editMessageText');
  assert.match(h.apiCalls.at(-1).payload.text, /Đã lưu Note #4/);
  assert.equal(h.app.taskRepo.exportAll(ALLOWED_USER).length, 4);
  h.db.close();
});

test('supports /today inline done, reschedule conversation, and /export json', async () => {
  const h = setupBotHarness();

  await h.sendText('Việc 1 @+10p #work');
  await h.sendText('Việc 2 @+20p #work');

  await h.sendText('/today');
  const todayMsg = h.apiCalls.at(-1);
  assert.match(todayMsg.payload.text, /HÔM NAY \(2\)/);
  assert.equal(todayMsg.payload.reply_markup.inline_keyboard[0][0].callback_data, 't:done:1:today');

  // Tick #1 right from /today keeps updated /today view
  await h.clickButton('t:done:1:today', { messageText: todayMsg.payload.text });
  const afterTick = h.apiCalls.at(-1);
  assert.equal(afterTick.method, 'editMessageText');
  assert.match(afterTick.payload.text, /HÔM NAY \(1\)/);
  assert.doesNotMatch(afterTick.payload.text, /Việc 1/);

  // Ask reschedule for #2 then reply with natural time
  await h.clickButton('r:askdate:2');
  assert.match(h.apiCalls.at(-1).payload.text, /Nhập thời gian mới cho/);

  await h.sendText('mai 15h30');
  assert.match(h.apiCalls.at(-1).payload.text, /Đã dời lịch #2/);

  // Export JSON sends a document
  await h.sendText('/export json');
  const docCall = h.apiCalls.at(-1);
  assert.equal(docCall.method, 'sendDocument');
  h.db.close();
});
