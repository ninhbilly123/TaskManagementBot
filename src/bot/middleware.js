/**
 * Create authentication & default-settings middleware enforcing ALLOWED_USER_IDS.
 */
function createAuthMiddleware({ allowedUserIds, settingsRepo, defaultTimeZone, defaultMorningDigestTime, logger = console }) {
  return async (ctx, next) => {
    const userId = ctx.from?.id;
    if (!userId || !allowedUserIds.has(userId)) {
      logger.warn(`[Auth] Từ chối truy cập từ UserID: ${userId ?? 'unknown'}`);
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: 'Không có quyền truy cập.' }).catch(() => {});
      }
      return;
    }

    if (ctx.chat?.id) {
      ctx.userSettings = settingsRepo.getOrCreate(ctx.chat.id, {
        timeZone: defaultTimeZone,
        morningDigestTime: defaultMorningDigestTime
      });
    }

    await next();
  };
}

/**
 * Register global bot error handler so transient network errors do not crash the process.
 */
function registerErrorHandler(bot, logger = console) {
  bot.catch((err) => {
    const ctx = err.ctx;
    const e = err.error;
    logger.error(`[Bot Error] ${new Date().toISOString()} (update ${ctx?.update?.update_id}):`, e?.description || e?.message || e);
  });
}

module.exports = {
  createAuthMiddleware,
  registerErrorHandler
};
