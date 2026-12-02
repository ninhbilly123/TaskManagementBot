const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db/client');
const { runMigrations } = require('../src/db/migrations');
const { createTaskRepo } = require('../src/db/taskRepo');
const { createReminderRepo, MAX_RETRY_ATTEMPTS } = require('../src/db/reminderRepo');
const { createSettingsRepo } = require('../src/db/settingsRepo');
const { createReminderEngine } = require('../src/scheduler/reminderEngine');
const { zonedWallTimeToUtcMs } = require('../src/utils/time');

const TZ = 'Asia/Ho_Chi_Minh';
const CHAT_ID = 123456;

function setupTestContext({ digestEnabled = true } = {}) {
  const db = openDatabase(':memory:');
  runMigrations(db);
  const taskRepo = createTaskRepo(db);
  const reminderRepo = createReminderRepo(db);
  const settingsRepo = createSettingsRepo(db);
  settingsRepo.getOrCreate(CHAT_ID, { timeZone: TZ, morningDigestTime: '08:00' });
  if (!digestEnabled) {
    settingsRepo.toggleMorningDigest(CHAT_ID);
  }

  const sentMessages = [];
  let nextError = null;

  const botApi = {
    async sendMessage(chatId, text, extra = {}) {
      if (nextError) {
        const err = nextError;
        throw err;
      }
      sentMessages.push({ chatId, text, extra });
      return { message_id: sentMessages.length };
    }
  };

  const silentLogger = {
    log() {},
    warn() {},
    error() {}
  };

  const engine = createReminderEngine({
    taskRepo,
    reminderRepo,
    settingsRepo,
    botApi,
    defaultTimeZone: TZ,
    defaultMorningDigestTime: '08:00',
    logger: silentLogger
  });

  return {
    db,
    taskRepo,
    reminderRepo,
    settingsRepo,
    engine,
    sentMessages,
    setNextError(err) {
      nextError = err;
    }
  };
}

test('coalesces pre + due reminders for same task when waking late', async () => {
  const ctx = setupTestContext({ digestEnabled: false });
  const base = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 8, minute: 0, second: 0 }, TZ);
  const dueAt = base + 2 * 60 * 60 * 1000; // 10:00

  const { task, remindersCreated } = ctx.taskRepo.createTaskOrNote({
    chatId: CHAT_ID,
    type: 'task',
    title: 'Họp gấp',
    rawText: 'Họp gấp @10h !high',
    tags: ['work'],
    priority: 'high',
    dueAt,
    nowMs: base
  });
  assert.equal(remindersCreated, 2); // pre (09:30) + due (10:00)

  // Laptop wakes up at 10:25 -> both pre and due are overdue
  const wakeMs = dueAt + 25 * 60 * 1000;
  await ctx.engine.tick(wakeMs);

  assert.equal(ctx.sentMessages.length, 1);
  assert.match(ctx.sentMessages[0].text, /NHẮC BÙ/);
  assert.equal(ctx.reminderRepo.getDueReminders(wakeMs + 1000).length, 0);

  const remRows = ctx.db.prepare('SELECT status FROM reminders WHERE task_id = ?').all(task.id);
  assert.deepEqual(
    remRows.map((r) => r.status),
    ['sent', 'sent']
  );
  ctx.db.close();
});

test('groups > 3 late catch-up reminders into a single digest message', async () => {
  const ctx = setupTestContext({ digestEnabled: false });
  const base = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 8, minute: 0, second: 0 }, TZ);

  for (let i = 1; i <= 4; i += 1) {
    ctx.taskRepo.createTaskOrNote({
      chatId: CHAT_ID,
      type: 'task',
      title: `Task trễ ${i}`,
      rawText: `Task trễ ${i}`,
      priority: 'med',
      dueAt: base + i * 10 * 60 * 1000,
      nowMs: base
    });
  }

  // Tick 1 hour after the latest reminder -> 4 late reminders (> 3)
  const wakeMs = base + 100 * 60 * 1000;
  await ctx.engine.tick(wakeMs);

  assert.equal(ctx.sentMessages.length, 1);
  assert.match(ctx.sentMessages[0].text, /Có 4 nhắc nhở bị trễ/);
  assert.equal(ctx.reminderRepo.getDueReminders(wakeMs + 1000).length, 0);
  ctx.db.close();
});

test('retries transient network failures with backoff and stops after max attempts', async () => {
  const ctx = setupTestContext();
  const base = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 9, minute: 0, second: 0 }, TZ);
  const dueAt = base + 60 * 1000;

  ctx.taskRepo.createTaskOrNote({
    chatId: CHAT_ID,
    type: 'task',
    title: 'Kiểm tra mạng',
    rawText: 'Kiểm tra mạng',
    priority: 'med',
    dueAt,
    nowMs: base
  });

  ctx.setNextError(new Error('ETIMEDOUT'));

  // Attempt 1 at dueAt
  await ctx.engine.tick(dueAt);
  // Immediately 10s later -> skipped by 60s backoff
  assert.equal(ctx.reminderRepo.getDueReminders(dueAt + 10_000).length, 0);

  // Trigger remaining attempts past backoff windows
  let t = dueAt;
  for (let i = 2; i <= MAX_RETRY_ATTEMPTS; i += 1) {
    t += 20 * 60 * 1000;
    await ctx.engine.tick(t);
  }

  const row = ctx.db.prepare('SELECT status, attempts FROM reminders').get();
  assert.equal(row.status, 'failed');
  assert.equal(row.attempts, MAX_RETRY_ATTEMPTS);
  ctx.db.close();
});

test('marks reminder failed immediately on permanent Telegram 403 error', async () => {
  const ctx = setupTestContext({ digestEnabled: false });
  const base = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 9, minute: 0, second: 0 }, TZ);
  const dueAt = base + 60 * 1000;

  ctx.taskRepo.createTaskOrNote({
    chatId: CHAT_ID,
    type: 'task',
    title: 'Blocked user test',
    rawText: 'Blocked user test',
    priority: 'med',
    dueAt,
    nowMs: base
  });

  const permErr = new Error('Forbidden: bot was blocked by the user');
  permErr.error_code = 403;
  permErr.description = 'Forbidden: bot was blocked by the user';
  ctx.setNextError(permErr);

  await ctx.engine.tick(dueAt);
  const row = ctx.db.prepare('SELECT status, attempts, last_error FROM reminders').get();
  assert.equal(row.status, 'failed');
  assert.equal(row.attempts, 1);
  assert.match(row.last_error, /Forbidden/);
  ctx.db.close();
});

test('snooze preserves original due_at while reschedule updates due_at and cancels old reminders', () => {
  const ctx = setupTestContext();
  const base = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 9, minute: 0, second: 0 }, TZ);
  const dueAt = base + 3600 * 1000; // 10:00

  const { task } = ctx.taskRepo.createTaskOrNote({
    chatId: CHAT_ID,
    type: 'task',
    title: 'Gửi file',
    rawText: 'Gửi file',
    priority: 'med',
    dueAt,
    nowMs: base
  });

  const snoozeAt = dueAt + 15 * 60 * 1000;
  const snoozeId = ctx.reminderRepo.addSnoozeReminder(task.id, CHAT_ID, snoozeAt, dueAt);
  assert.ok(snoozeId > 0);
  assert.equal(ctx.taskRepo.getById(task.id, CHAT_ID).due_at, dueAt);

  // Reschedule cancels pending reminders and updates due_at
  const newDue = base + 24 * 3600 * 1000;
  const resched = ctx.taskRepo.rescheduleTask(task.id, CHAT_ID, newDue, dueAt);
  assert.equal(resched.updated, true);
  assert.equal(resched.task.due_at, newDue);

  const pending = ctx.db.prepare("SELECT remind_at, kind FROM reminders WHERE task_id = ? AND status = 'pending'").all(task.id);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].remind_at, newDue);
  assert.equal(pending[0].kind, 'due');
  ctx.db.close();
});

test('markDone is atomic against double clicks and morning digest sends once per day across restarts', async () => {
  const ctx = setupTestContext();
  const morning759 = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 7, minute: 59, second: 0 }, TZ);
  const morning805 = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 8, minute: 5, second: 0 }, TZ);

  const { task } = ctx.taskRepo.createTaskOrNote({
    chatId: CHAT_ID,
    type: 'task',
    title: 'Việc buổi sáng',
    rawText: 'Việc buổi sáng',
    priority: 'med',
    dueAt: morning805 + 3600 * 1000,
    nowMs: morning759
  });

  // Before 08:00 -> no morning digest
  await ctx.engine.tick(morning759);
  assert.equal(ctx.sentMessages.length, 0);

  // At 08:05 -> sends digest once
  await ctx.engine.tick(morning805);
  assert.equal(ctx.sentMessages.length, 1);
  assert.match(ctx.sentMessages[0].text, /ĐIỂM DANH BUỔI SÁNG/);

  // Simulate pm2 restart by instantiating a new engine with same DB
  const restartedEngine = createReminderEngine({
    taskRepo: ctx.taskRepo,
    reminderRepo: ctx.reminderRepo,
    settingsRepo: ctx.settingsRepo,
    botApi: {
      async sendMessage(chatId, text, extra) {
        ctx.sentMessages.push({ chatId, text, extra });
      }
    },
    defaultTimeZone: TZ,
    defaultMorningDigestTime: '08:00'
  });

  await restartedEngine.tick(morning805 + 60_000);
  assert.equal(ctx.sentMessages.length, 1);

  // Atomic double click check
  const first = ctx.taskRepo.markDone(task.id, CHAT_ID, morning805);
  const second = ctx.taskRepo.markDone(task.id, CHAT_ID, morning805 + 100);
  assert.equal(first.updated, true);
  assert.equal(second.updated, false);
  ctx.db.close();
});
