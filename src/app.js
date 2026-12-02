const { Bot } = require('grammy');
const { createTaskRepo } = require('./db/taskRepo');
const { createReminderRepo } = require('./db/reminderRepo');
const { createSettingsRepo } = require('./db/settingsRepo');
const { createStateRepo } = require('./db/stateRepo');
const { createAuthMiddleware, registerErrorHandler } = require('./bot/middleware');
const { registerCommands } = require('./bot/commands');
const { registerCallbackHandlers } = require('./bot/callbackHandler');
const { registerCaptureHandler } = require('./bot/captureHandler');
const { createReminderEngine } = require('./scheduler/reminderEngine');

/**
 * Wire together repositories, grammy bot handlers, and scheduler engine.
 */
function createApp({ config, db, logger = console }) {
  const taskRepo = createTaskRepo(db);
  const reminderRepo = createReminderRepo(db);
  const settingsRepo = createSettingsRepo(db);
  const stateRepo = createStateRepo(db);

  const bot = new Bot(config.botToken);
  registerErrorHandler(bot, logger);

  bot.use(
    createAuthMiddleware({
      allowedUserIds: config.allowedUserIds,
      settingsRepo,
      defaultTimeZone: config.timeZone,
      defaultMorningDigestTime: config.morningDigestTime,
      logger
    })
  );

  registerCommands(bot, { taskRepo, settingsRepo, stateRepo, config });
  registerCallbackHandlers(bot, { taskRepo, reminderRepo, settingsRepo, stateRepo, config });
  registerCaptureHandler(bot, { taskRepo, stateRepo, config });

  const scheduler = createReminderEngine({
    taskRepo,
    reminderRepo,
    settingsRepo,
    botApi: bot.api,
    defaultTimeZone: config.timeZone,
    defaultMorningDigestTime: config.morningDigestTime,
    tickMs: config.schedulerTickMs,
    logger
  });

  return {
    bot,
    taskRepo,
    reminderRepo,
    settingsRepo,
    stateRepo,
    scheduler
  };
}

module.exports = {
  createApp
};
