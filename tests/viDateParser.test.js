const test = require('node:test');
const assert = require('node:assert/strict');
const { parseViDateTime, parseLeadingViDateTime } = require('../src/parser/viDateParser');
const { getTimeZoneParts, zonedWallTimeToUtcMs } = require('../src/utils/time');

const TZ = 'Asia/Ho_Chi_Minh';
// Wednesday, 2026-12-02 10:00:00 +07:00
const NOW_MS = zonedWallTimeToUtcMs({ year: 2026, month: 12, day: 2, hour: 10, minute: 0, second: 0 }, TZ);

test('relative minute and hour offsets', () => {
  const r1 = parseViDateTime('30p nữa', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(r1.ok, true);
  assert.equal(r1.timestampMs, NOW_MS + 30 * 60 * 1000);

  const r2 = parseViDateTime('+2h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(r2.ok, true);
  assert.equal(r2.timestampMs, NOW_MS + 120 * 60 * 1000);

  const r3 = parseViDateTime('sau 1 tiếng 15p', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(r3.ok, true);
  assert.equal(r3.timestampMs, NOW_MS + 75 * 60 * 1000);
});

test('day keywords and default periods', () => {
  const rMai = parseViDateTime('mai', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rMai.ok, true);
  assert.deepEqual(
    { d: getTimeZoneParts(rMai.timestampMs, TZ).dateStr, t: getTimeZoneParts(rMai.timestampMs, TZ).timeStr },
    { d: '2026-12-03', t: '09:00' }
  );

  const rToiNay = parseViDateTime('tối nay', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rToiNay.ok, true);
  assert.deepEqual(
    { d: getTimeZoneParts(rToiNay.timestampMs, TZ).dateStr, t: getTimeZoneParts(rToiNay.timestampMs, TZ).timeStr },
    { d: '2026-12-02', t: '20:00' }
  );

  const rMot = parseViDateTime('mốt 14h30', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rMot.ok, true);
  assert.deepEqual(
    { d: getTimeZoneParts(rMot.timestampMs, TZ).dateStr, t: getTimeZoneParts(rMot.timestampMs, TZ).timeStr },
    { d: '2026-12-04', t: '14:30' }
  );

  const rToi8h = parseViDateTime('tối 8h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rToi8h.ok, true);
  assert.equal(getTimeZoneParts(rToi8h.timestampMs, TZ).timeStr, '20:00');
});

test('weekday resolution including next-week and past-time rollover', () => {
  // 2026-12-02 is Wednesday (T4). T6 = 2026-12-04
  const rFri = parseViDateTime('t6 17h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rFri.ok, true);
  assert.equal(getTimeZoneParts(rFri.timestampMs, TZ).dateStr, '2026-12-04');
  assert.equal(getTimeZoneParts(rFri.timestampMs, TZ).timeStr, '17:00');

  // Same weekday T4 09:00 is already past 10:00 -> rolls to next Wednesday 2026-12-09
  const rPastWed = parseViDateTime('thứ 4 9h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rPastWed.ok, true);
  assert.equal(getTimeZoneParts(rPastWed.timestampMs, TZ).dateStr, '2026-12-09');

  // "t2 tuần tới" from Wed Dec 2 -> Mon Dec 7
  const rNextMon = parseViDateTime('t2 tuần tới 8h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rNextMon.ok, true);
  assert.equal(getTimeZoneParts(rNextMon.timestampMs, TZ).dateStr, '2026-12-07');
  assert.equal(getTimeZoneParts(rNextMon.timestampMs, TZ).timeStr, '08:00');
});

test('explicit calendar dates and invalid date rejection', () => {
  const rDec = parseViDateTime('25/12 10:00', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rDec.ok, true);
  assert.equal(getTimeZoneParts(rDec.timestampMs, TZ).dateStr, '2026-12-25');
  assert.equal(getTimeZoneParts(rDec.timestampMs, TZ).timeStr, '10:00');

  // 01/12 is before Dec 2 -> bumps to 2027-12-01
  const rPastMonth = parseViDateTime('01/12 09h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rPastMonth.ok, true);
  assert.equal(getTimeZoneParts(rPastMonth.timestampMs, TZ).dateStr, '2027-12-01');

  // Invalid date Feb 30
  assert.equal(parseViDateTime('30/02 09h', { nowMs: NOW_MS, timeZone: TZ }).ok, false);
});

test('time-only rolls to tomorrow when already passed today', () => {
  const rFutureToday = parseViDateTime('17h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rFutureToday.ok, true);
  assert.equal(getTimeZoneParts(rFutureToday.timestampMs, TZ).dateStr, '2026-12-02');

  const rPastToday = parseViDateTime('8h', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(rPastToday.ok, true);
  assert.equal(getTimeZoneParts(rPastToday.timestampMs, TZ).dateStr, '2026-12-03');
});

test('parseLeadingViDateTime stops cleanly before title words, tags, and mentions, and rejects @t6 25h', () => {
  const lead = parseLeadingViDateTime('mai 9h với @nam #work', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(lead.ok, true);
  assert.equal(lead.matchedText, 'mai 9h');

  const badClock = parseLeadingViDateTime('t6 25h họp team', { nowMs: NOW_MS, timeZone: TZ });
  assert.equal(badClock.ok, false);
});
