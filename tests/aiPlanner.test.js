const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db/client');
const { runMigrations } = require('../src/db/migrations');
const { createTaskRepo } = require('../src/db/taskRepo');
const { createDraftRepo } = require('../src/db/draftRepo');
const { createGeminiClient, GeminiApiError } = require('../src/ai/geminiClient');
const { createPlannerService } = require('../src/ai/plannerService');
const { executeToolCall } = require('../src/ai/tools');
const { createApp } = require('../src/app');
const { zonedWallTimeToUtcMs, getTimeZoneParts } = require('../src/utils/time');

const TZ = 'Asia/Ho_Chi_Minh';
const CHAT_ID = 1001;
// Thursday 2026-12-03 19:00:00 +07:00
const NOW_MS = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 3, hour: 19, minute: 0, second: 0 }, TZ);

function makeGeminiResponse(parts, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERR',
    async json() {
      if (status >= 400) {
        return { error: { message: `HTTP ${status} error` } };
      }
      return {
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts
            }
          }
        ]
      };
    }
  };
}

test('get_schedule_overview clamps ±7 days and hides raw_text/source_meta', () => {
  const db = openDatabase(':memory:');
  runMigrations(db);
  const taskRepo = createTaskRepo(db);

  // Within range (+2h)
  taskRepo.createTaskOrNote({
    chatId: CHAT_ID,
    type: 'task',
    title: 'Họp team',
    rawText: 'SECRET_RAW_TEXT @21h #work',
    tags: ['work'],
    priority: 'high',
    dueAt: NOW_MS + 2 * 3600 * 1000,
    sourceMeta: { fromLabel: 'Private Sender' },
    nowMs: NOW_MS
  });

  // Way outside +7 days (+30 days)
  taskRepo.createTaskOrNote({
    chatId: CHAT_ID,
    type: 'task',
    title: 'Việc tháng sau',
    rawText: 'Việc tháng sau',
    tags: ['future'],
    priority: 'low',
    dueAt: NOW_MS + 30 * 24 * 3600 * 1000,
    nowMs: NOW_MS
  });

  const res = executeToolCall(
    'get_schedule_overview',
    { from_date: '2026-01-01', to_date: '2027-12-31' },
    { chatId: CHAT_ID, taskRepo, fallbackGoal: 'test', nowMs: NOW_MS, timeZone: TZ }
  );

  assert.equal(res.ok, true);
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].title, 'Họp team');
  assert.equal('raw_text' in res.tasks[0], false);
  assert.equal('source_meta' in res.tasks[0], false);
  db.close();
});

test('multi-round Gemini tool calling: schedule check -> past-date self-correction -> propose_plan draft', async () => {
  const db = openDatabase(':memory:');
  runMigrations(db);
  const taskRepo = createTaskRepo(db);
  const draftRepo = createDraftRepo(db);

  taskRepo.createTaskOrNote({
    chatId: CHAT_ID,
    type: 'note',
    title: 'Link sách C++ Primer chương 1',
    rawText: 'Link sách C++ Primer chương 1 #cpp',
    tags: ['cpp'],
    nowMs: NOW_MS
  });

  const requests = [];
  const responses = [
    // Round 1: Gemini asks for schedule + notes (with thoughtSignature preserved)
    makeGeminiResponse([
      { functionCall: { name: 'get_schedule_overview', args: {} }, thoughtSignature: 'sig-1' },
      { functionCall: { name: 'get_notes_by_tag', args: { tag: 'cpp' } } }
    ]),
    // Round 2: Gemini accidentally proposes a past time -> validator rejects so Gemini retries
    makeGeminiResponse([
      {
        functionCall: {
          name: 'propose_plan',
          args: {
            goal: 'Học C++ hôm nay',
            items: [{ title: 'Cài g++', due_at_iso: '2026-12-03T18:00:00+07:00', estimated_minutes: 30 }]
          }
        }
      }
    ]),
    // Round 3: Gemini corrects times to future
    makeGeminiResponse([
      {
        functionCall: {
          name: 'propose_plan',
          args: {
            goal: 'Học C++ tối nay',
            items: [
              { title: 'Cài g++ và chạy Hello World', due_at_iso: '2026-12-03T20:00:00+07:00', estimated_minutes: 30, priority: 'med', tags: ['cpp'] },
              { title: 'Thực hành biến & vòng lặp', due_at_iso: '2026-12-03T20:45:00+07:00', estimated_minutes: 45, priority: 'high', tags: ['cpp', 'study'] }
            ]
          }
        }
      }
    ])
  ];

  const geminiClient = createGeminiClient({
    apiKey: 'fake-key',
    model: 'gemini-2.5-flash',
    fetchImpl: async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return responses.shift();
    }
  });

  const planner = createPlannerService({ geminiClient, taskRepo, draftRepo, defaultTimeZone: TZ });
  const result = await planner.generatePlan({
    chatId: CHAT_ID,
    goal: 'Hôm nay mình muốn học C++',
    timeZone: TZ,
    nowMs: NOW_MS
  });

  assert.equal(result.kind, 'draft');
  assert.equal(result.draft.status, 'pending');
  assert.equal(result.draft.items.length, 2);
  assert.equal(requests.length, 3);
  // API key sent in header, not leaked in URL
  assert.equal(requests[0].headers['x-goog-api-key'], 'fake-key');
  assert.doesNotMatch(requests[0].url, /fake-key/);
  // Preserved thoughtSignature from Round 1 in Round 2 request
  assert.equal(requests[1].body.contents[1].parts[0].thoughtSignature, 'sig-1');
  // Tasks table still has only the original 1 note (draft NOT saved into tasks yet)
  assert.equal(taskRepo.exportAll(CHAT_ID).length, 1);

  db.close();
});

test('stops cleanly when maxToolRounds exceeded and maps API/timeout/missing-key errors', async () => {
  const db = openDatabase(':memory:');
  runMigrations(db);
  const taskRepo = createTaskRepo(db);
  const draftRepo = createDraftRepo(db);

  // 1. Missing API key
  const noKeyClient = createGeminiClient({ apiKey: '' });
  await assert.rejects(
    () => noKeyClient.generateContent({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    (err) => err instanceof GeminiApiError && err.code === 'MISSING_API_KEY'
  );

  // 2. HTTP 429 rate limit
  const rateClient = createGeminiClient({
    apiKey: 'k',
    fetchImpl: async () => makeGeminiResponse([], 429)
  });
  await assert.rejects(
    () => rateClient.generateContent({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    (err) => err instanceof GeminiApiError && err.code === 'RATE_LIMIT'
  );

  // 3. Timeout AbortError
  const timeoutClient = createGeminiClient({
    apiKey: 'k',
    timeoutMs: 20,
    fetchImpl: async (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      })
  });
  await assert.rejects(
    () => timeoutClient.generateContent({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    (err) => err instanceof GeminiApiError && err.code === 'TIMEOUT'
  );

  // 4. Max tool rounds exceeded
  const loopClient = createGeminiClient({
    apiKey: 'k',
    fetchImpl: async () => makeGeminiResponse([{ functionCall: { name: 'get_schedule_overview', args: {} } }])
  });
  const planner = createPlannerService({ geminiClient: loopClient, taskRepo, draftRepo, maxToolRounds: 2 });
  const loopRes = await planner.generatePlan({ chatId: CHAT_ID, goal: 'Học Rust', timeZone: TZ, nowMs: NOW_MS });
  assert.equal(loopRes.kind, 'error');
  assert.match(loopRes.message, /quá số bước/);

  db.close();
});

test('end-to-end Telegram /ai, clarify, drop, shift tomorrow, revise, atomic double-click confirm, and Note->AI', async () => {
  const db = openDatabase(':memory:');
  runMigrations(db);

  const future1 = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const future2 = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const future3 = new Date(Date.now() + 4 * 3600 * 1000).toISOString();

  const scriptedReplies = [
    // 1. /ai học -> Gemini asks a clarifying question (no tool call)
    makeGeminiResponse([{ text: 'Bạn muốn học môn hoặc kỹ năng gì cụ thể và trong bao lâu?' }]),
    // 2. User answers "C++ 2 tiếng tối nay" -> Gemini proposes 3 items
    makeGeminiResponse([
      {
        functionCall: {
          name: 'propose_plan',
          args: {
            goal: 'Học C++ 2 tiếng tối nay',
            items: [
              { title: 'Cài đặt compiler g++', due_at_iso: future1, estimated_minutes: 25, priority: 'med', tags: ['cpp'] },
              { title: 'Học con trỏ cơ bản', due_at_iso: future2, estimated_minutes: 45, priority: 'high', tags: ['cpp'] },
              { title: 'Giải 3 bài tập mảng', due_at_iso: future3, estimated_minutes: 40, priority: 'med', tags: ['cpp'] }
            ]
          }
        }
      }
    ]),
    // 3. Revision after p:revise -> Gemini updates to 2 items
    makeGeminiResponse([
      {
        functionCall: {
          name: 'propose_plan',
          args: {
            goal: 'Học C++ (đã rút gọn)',
            items: [
              { title: 'Ôn con trỏ & tham chiếu', due_at_iso: future2, estimated_minutes: 45, priority: 'high', tags: ['cpp'] },
              { title: 'Giải 3 bài tập mảng', due_at_iso: future3, estimated_minutes: 40, priority: 'med', tags: ['cpp'] }
            ]
          }
        }
      }
    ]),
    // 4. Note -> p:askai -> proposes 1 item
    makeGeminiResponse([
      {
        functionCall: {
          name: 'propose_plan',
          args: {
            goal: 'Làm side project backup',
            items: [
              { title: 'Thiết kế CLI backup ảnh', due_at_iso: future2, estimated_minutes: 40, priority: 'med', tags: ['idea'] }
            ]
          }
        }
      }
    ])
  ];

  const config = {
    botToken: '123456:TEST',
    allowedUserIds: new Set([CHAT_ID]),
    timeZone: TZ,
    dbPath: ':memory:',
    schedulerTickMs: 30000,
    morningDigestTime: '08:00',
    geminiApiKey: 'test-gemini-key',
    geminiModel: 'gemini-2.5-flash'
  };

  const silentLogger = { log() {}, warn() {}, error() {} };
  const app = createApp({
    config,
    db,
    logger: silentLogger,
    fetchImpl: async () => scriptedReplies.shift()
  });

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
    if (method === 'answerCallbackQuery' || method === 'sendChatAction') {
      return { ok: true, result: true };
    }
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
          text: 'draft'
        }
      }
    });
  }

  // Step 1: Vague /ai -> clarification prompt
  await sendText('/ai học');
  assert.match(apiCalls.at(-1).payload.text, /Gemini cần bạn làm rõ thêm/);

  // Step 2: Follow-up answer -> Draft #1 with 3 items
  await sendText('C++ 2 tiếng tối nay');
  assert.match(apiCalls.at(-1).payload.text, /KẾ HOẠCH GỢI Ý \(#1\)/);
  assert.equal(app.draftRepo.getById(1, CHAT_ID).items.length, 3);

  // Step 3: Drop item #1 without calling Gemini
  await click('p:drop:1:0');
  assert.equal(app.draftRepo.getById(1, CHAT_ID).items.length, 2);

  // Step 4: Shift all remaining items +1 day
  const beforeShiftDay = getTimeZoneParts(app.draftRepo.getById(1, CHAT_ID).items[0].dueAt, TZ).dateStr;
  await click('p:tom:1');
  const afterShiftDay = getTimeZoneParts(app.draftRepo.getById(1, CHAT_ID).items[0].dueAt, TZ).dateStr;
  assert.notEqual(afterShiftDay, beforeShiftDay);

  // Step 5: Revise draft via Gemini
  await click('p:revise:1');
  assert.match(apiCalls.at(-1).payload.text, /Nhập yêu cầu chỉnh sửa/);
  await sendText('Đổi bước 1 thành ôn con trỏ & tham chiếu');
  assert.match(apiCalls.at(-1).payload.text, /Ôn con trỏ &amp; tham chiếu/);

  // Step 6: Confirm atomic + double-click safety
  await click('p:ok:1');
  assert.match(apiCalls.at(-1).payload.text, /Đã lưu 2 task từ kế hoạch #1/);
  assert.equal(app.taskRepo.exportAll(CHAT_ID).length, 2);

  // Second click must NOT duplicate tasks
  await click('p:ok:1');
  assert.equal(app.taskRepo.exportAll(CHAT_ID).length, 2);
  assert.match(apiCalls.at(-1).payload.text, /đã được lưu/);

  // Step 7: Create Note and trigger p:askai:<noteId>
  await sendText('Làm side project backup #idea');
  const createdNoteId = app.taskRepo.exportAll(CHAT_ID)[0].id;
  await click(`p:askai:${createdNoteId}`);
  assert.match(apiCalls.at(-1).payload.text, /KẾ HOẠCH GỢI Ý \(#2\)/);

  // Step 8: Phase 1 capture still works cleanly when GEMINI_API_KEY is missing
  const appNoKey = createApp({
    config: { ...config, geminiApiKey: '' },
    db,
    logger: silentLogger
  });
  assert.equal(appNoKey.plannerService.isConfigured(), false);

  db.close();
});
