const { loadConfig } = require('./config');
const { openDatabase } = require('./db/client');
const { runMigrations } = require('./db/migrations');
const { createApp } = require('./app');
const { COMMAND_MENU } = require('./bot/commands');

async function bootstrap() {
  const config = loadConfig(process.env, { requireBot: true });
  const db = openDatabase(config.dbPath);
  runMigrations(db);

  const { bot, scheduler } = createApp({ config, db });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Shutdown] Nhận tín hiệu ${signal}, đang dừng bot và scheduler...`);
    scheduler.stop();
    try {
      await bot.stop();
    } catch {}
    try {
      db.close();
    } catch {}
    process.exit(0);
  }

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  await bot.api.setMyCommands(COMMAND_MENU).catch((err) => {
    console.error('[Init] Không đăng ký được command menu:', err?.message || err);
  });

  scheduler.start();

  await bot.start({
    drop_pending_updates: false,
    onStart: (botInfo) => {
      console.log(
        `task-telegram-bot (@${botInfo.username}) đang chạy (TZ: ${config.timeZone}, DB: ${config.dbPath})...`
      );
    }
  });
}

bootstrap().catch((err) => {
  console.error('[Fatal]', err);
  process.exit(1);
});
