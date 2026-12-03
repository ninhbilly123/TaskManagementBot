const { Bot } = require('grammy');
const { createTaskRepo } = require('./db/taskRepo');
const { createReminderRepo } = require('./db/reminderRepo');
const { createSettingsRepo } = require('./db/settingsRepo');
const { createStateRepo } = require('./db/stateRepo');
const { createDraftRepo } = require('./db/draftRepo');
const { createGeminiClient } = require('./ai/geminiClient');
const { createPlannerService } = require('./ai/plannerService');
const { createAuthMiddleware, registerErrorHandler } = require('./bot/middleware');
const { registerCommands } = require('./bot/commands');
const { registerCallbackHandlers } = require('./bot/callbackHandler');
const { registerCaptureHandler } = require('./bot/captureHandler');
const { createReminderEngine } = require('./scheduler/reminderEngine');

/**
 * Wire together repositories, Gemini planner, grammy bot handlers, and scheduler engine.
 */
function createApp({ config, db, logger = console, geminiClient = null, fetchImpl = global.fetch }) {
  const taskRepo = createTaskRepo(db);
  const reminderRepo = createReminderRepo(db);
  const settingsRepo = createSettingsRepo(db);
  const stateRepo = createStateRepo(db);
  const draftRepo = createDraftRepo(db);

  const resolvedGeminiClient =
    geminiClient ||
    createGeminiClient({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      fetchImpl
    });

  const plannerService = createPlannerService({
    geminiClient: resolvedGeminiClient,
    taskRepo,
    draftRepo,
    defaultTimeZone: config.timeZone
  });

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

  registerCommands(bot, { taskRepo, settingsRepo, stateRepo, plannerService, config });
  registerCallbackHandlers(bot, { taskRepo, reminderRepo, settingsRepo, stateRepo, draftRepo, plannerService, config });
  registerCaptureHandler(bot, { taskRepo, stateRepo, plannerService, config });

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
    draftRepo,
    geminiClient: resolvedGeminiClient,
    plannerService,
    scheduler
  };
}

module.exports = {
  createApp
};
