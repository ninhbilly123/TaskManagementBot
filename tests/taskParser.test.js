const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTaskInput } = require('../src/parser/taskParser');
const { zonedWallTimeToUtcMs, getTimeZoneParts } = require('../src/utils/time');

const TZ = 'Asia/Ho_Chi_Minh';
const NOW_MS = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 10, minute: 0, second: 0 }, TZ);

test('parses standard structured task with @time, #tag, !priority', () => {
  const res = parseTaskInput('Nộp báo cáo API @t6 17h #work !high', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(res.status, 'ok');
  assert.equal(res.type, 'task');
  assert.equal(res.title, 'Nộp báo cáo API');
  assert.deepEqual(res.tags, ['work']);
  assert.equal(res.priority, 'high');
  assert.equal(getTimeZoneParts(res.dueAt, TZ).dateStr, '2026-12-04');
  assert.equal(getTimeZoneParts(res.dueAt, TZ).timeStr, '17:00');
});

test('parses tokens in arbitrary order anywhere in sentence', () => {
  const res = parseTaskInput('#Home !1 @30p nữa Tắt bếp giúp mẹ', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(res.status, 'ok');
  assert.equal(res.type, 'task');
  assert.equal(res.title, 'Tắt bếp giúp mẹ');
  assert.deepEqual(res.tags, ['home']);
  assert.equal(res.priority, 'high');
  assert.equal(res.dueAt, NOW_MS + 30 * 60 * 1000);
});

test('saves message without @time as note', () => {
  const res = parseTaskInput('Ý tưởng làm tool crawl sách #idea #study', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(res.status, 'ok');
  assert.equal(res.type, 'note');
  assert.equal(res.title, 'Ý tưởng làm tool crawl sách');
  assert.deepEqual(res.tags, ['idea', 'study']);
  assert.equal(res.priority, 'med');
  assert.equal(res.dueAt, null);
});

test('preserves email addresses and Telegram @mentions inside title', () => {
  const res1 = parseTaskInput('Gửi mail cho minh@gmail.com @mai 9h #work', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(res1.status, 'ok');
  assert.equal(res1.title, 'Gửi mail cho minh@gmail.com');
  assert.equal(getTimeZoneParts(res1.dueAt, TZ).dateStr, '2026-12-03');

  const res2 = parseTaskInput('Hỏi @hung_dev vụ server @17h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(res2.status, 'ok');
  assert.equal(res2.title, 'Hỏi @hung_dev vụ server');
  assert.equal(getTimeZoneParts(res2.dueAt, TZ).timeStr, '17:00');

  const res3 = parseTaskInput('Nhắn @tuan_dev kiểm tra deploy', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(res3.status, 'ok');
  assert.equal(res3.type, 'note');
  assert.equal(res3.title, 'Nhắn @tuan_dev kiểm tra deploy');
});

test('flags invalid @time attempt instead of silently saving as note', () => {
  const bad1 = parseTaskInput('Họp team @thu 8 10h #work', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(bad1.status, 'invalid_time');
  assert.match(bad1.badExpr, /^@thu/);

  const bad2 = parseTaskInput('Họp @t6 25h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(bad2.status, 'invalid_time');
  assert.match(bad2.badExpr, /^@t6 25h/);
});

test('rejects input with only metadata and no title', () => {
  const empty = parseTaskInput('@mai 9h #work !high', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(empty.status, 'empty_title');
});
