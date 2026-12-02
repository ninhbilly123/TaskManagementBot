const { getTimeZoneParts, getDayBoundsMs } = require('../utils/time');
const {
  sendSafe,
  buildReminderKeyboard,
  formatReminderMessage,
  formatCatchUpDigest,
  formatMorningDigest,
  buildQuickDoneKeyboard
} = require('../bot/formatter');

const LATE_CATCHUP_THRESHOLD_MS = 15 * 60 * 1000;
const CATCHUP_GROUP_THRESHOLD = 3;

function isPermanentTelegramError(err) {
  const code = err?.error_code;
  return code === 400 || code === 403 || code === 404;
}

/**
 * Deduplicate due reminders per task within a single tick so wake-up does not fire both 'pre' and 'due' for the same task.
 */
function coalesceRemindersByTask(reminders) {
  const byTask = new Map();
  for (const rem of reminders) {
    const existing = byTask.get(rem.task_id);
    if (!existing) {
      byTask.set(rem.task_id, { primary: rem, allIds: [rem.id] });
    } else {
      existing.allIds.push(rem.id);
      // Prefer 'due' or 'snooze' over 'pre'
      if (existing.primary.kind === 'pre' && rem.kind !== 'pre') {
        existing.primary = rem;
      } else if (rem.remind_at >= existing.primary.remind_at) {
        existing.primary = rem;
      }
    }
  }
  return Array.from(byTask.values());
}

/**
 * Create background reminder & morning digest scheduler engine.
 */
function createReminderEngine({
  taskRepo,
  reminderRepo,
  settingsRepo,
  botApi,
  defaultTimeZone = 'Asia/Ho_Chi_Minh',
  defaultMorningDigestTime = '08:00',
  tickMs = 30000,
  logger = console
}) {
  let timer = null;
  let isTicking = false;

  async function processDueReminders(nowMs) {
    const due = reminderRepo.getDueReminders(nowMs);
    if (due.length === 0) return { processed: 0 };

    const byChat = new Map();
    for (const rem of due) {
      if (!byChat.has(rem.chat_id)) byChat.set(rem.chat_id, []);
      byChat.get(rem.chat_id).push(rem);
    }

    let processed = 0;

    for (const [chatId, rawList] of byChat.entries()) {
      const settings = settingsRepo.getOrCreate(chatId, {
        timeZone: defaultTimeZone,
        morningDigestTime: defaultMorningDigestTime
      });
      const timeZone = settings.timezone || defaultTimeZone;

      const coalesced = coalesceRemindersByTask(rawList);
      const normal = [];
      const late = [];

      for (const entry of coalesced) {
        if (nowMs - entry.primary.remind_at > LATE_CATCHUP_THRESHOLD_MS) {
          late.push(entry);
        } else {
          normal.push(entry);
        }
      }

      // 1. Send timely reminders individually
      for (const entry of normal) {
        try {
          const text = formatReminderMessage(entry.primary, { timeZone, nowMs, isLate: false });
          await sendSafe(botApi, chatId, text, {
            reply_markup: buildReminderKeyboard(entry.primary.task_id)
          });
          reminderRepo.markSent(entry.allIds, nowMs);
          processed += entry.allIds.length;
        } catch (err) {
          const permanent = isPermanentTelegramError(err);
          for (const id of entry.allIds) {
            reminderRepo.recordFailure(id, err?.description || err?.message, nowMs, { permanent });
          }
          logger.error(`[Scheduler] Lỗi gửi reminder #${entry.primary.id}:`, err?.message || err);
        }
      }

      // 2. Send late catch-up reminders (grouped if > threshold to prevent spam)
      if (late.length > CATCHUP_GROUP_THRESHOLD) {
        try {
          const text = formatCatchUpDigest(
            late.map((e) => e.primary),
            { timeZone }
          );
          await sendSafe(botApi, chatId, text);
          const allLateIds = late.flatMap((e) => e.allIds);
          reminderRepo.markSent(allLateIds, nowMs);
          processed += allLateIds.length;
        } catch (err) {
          const permanent = isPermanentTelegramError(err);
          for (const entry of late) {
            for (const id of entry.allIds) {
              reminderRepo.recordFailure(id, err?.description || err?.message, nowMs, { permanent });
            }
          }
          logger.error(`[Scheduler] Lỗi gửi catch-up digest cho chat ${chatId}:`, err?.message || err);
        }
      } else {
        for (const entry of late) {
          try {
            const text = formatReminderMessage(entry.primary, { timeZone, nowMs, isLate: true });
            await sendSafe(botApi, chatId, text, {
              reply_markup: buildReminderKeyboard(entry.primary.task_id)
            });
            reminderRepo.markSent(entry.allIds, nowMs);
            processed += entry.allIds.length;
          } catch (err) {
            const permanent = isPermanentTelegramError(err);
            for (const id of entry.allIds) {
              reminderRepo.recordFailure(id, err?.description || err?.message, nowMs, { permanent });
            }
            logger.error(`[Scheduler] Lỗi gửi catch-up reminder #${entry.primary.id}:`, err?.message || err);
          }
        }
      }
    }

    return { processed };
  }

  async function processMorningDigests(nowMs) {
    const configs = settingsRepo.listDigestEnabled();
    let sentDigests = 0;

    for (const cfg of configs) {
      const timeZone = cfg.timezone || defaultTimeZone;
      const parts = getTimeZoneParts(nowMs, timeZone);

      if (cfg.last_morning_digest_date === parts.dateStr) {
        continue;
      }
      if (parts.timeStr < (cfg.morning_digest_time || defaultMorningDigestTime)) {
        continue;
      }

      try {
        const { startMs: todayStartMs, endMs: todayEndMs } = getDayBoundsMs(nowMs, timeZone, 0);
        const { endMs: upcomingEndMs } = getDayBoundsMs(nowMs, timeZone, 4);

        const allTodayAndOverdue = taskRepo.listOverdueAndToday(cfg.chat_id, todayEndMs);
        const overdue = allTodayAndOverdue.filter((t) => t.due_at < todayStartMs);
        const today = allTodayAndOverdue.filter((t) => t.due_at >= todayStartMs);
        const upcoming = taskRepo.listUpcoming(cfg.chat_id, todayEndMs, upcomingEndMs);

        const text = formatMorningDigest({ overdue, today, upcoming, timeZone, nowMs });
        const quickTasks = [...overdue, ...today].slice(0, 9);
        const replyMarkup = quickTasks.length > 0 ? buildQuickDoneKeyboard(quickTasks) : undefined;

        await sendSafe(botApi, cfg.chat_id, text, replyMarkup ? { reply_markup: replyMarkup } : {});
        settingsRepo.markMorningDigestSent(cfg.chat_id, parts.dateStr);
        sentDigests += 1;
      } catch (err) {
        logger.error(`[Scheduler] Lỗi gửi Morning Digest cho chat ${cfg.chat_id}:`, err?.message || err);
      }
    }

    return { sentDigests };
  }

  async function tick(nowMs = Date.now()) {
    if (isTicking) return { skipped: true };
    isTicking = true;
    try {
      const reminders = await processDueReminders(nowMs);
      const digests = await processMorningDigests(nowMs);
      return { skipped: false, ...reminders, ...digests };
    } finally {
      isTicking = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err) => logger.error('[Scheduler] Tick error:', err?.message || err));
    }, tickMs);
    // Run an immediate catch-up tick shortly after startup
    setTimeout(() => {
      tick().catch((err) => logger.error('[Scheduler] Initial tick error:', err?.message || err));
    }, 1500);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    tick,
    start,
    stop
  };
}

module.exports = {
  createReminderEngine,
  coalesceRemindersByTask,
  LATE_CATCHUP_THRESHOLD_MS,
  CATCHUP_GROUP_THRESHOLD
};
