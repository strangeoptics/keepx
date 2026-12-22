const fs = require("fs");
const { LOG_FILE, installConsoleCapture, requestLogger } = require("./services/logger");

installConsoleCapture();

const express = require("express");
const cors = require("cors");
const {
  PORT,
  MEDIA_DIR,
  FRONTEND_DIR,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHANNEL_ID,
  TELEGRAM_API_ID,
  TELEGRAM_API_HASH,
  TELEGRAM_SESSION
} = require("./config");
const {
  initDb,
  getTelegramLastUpdateId,
  saveTelegramLastUpdateId,
  getTelegramLastMessageId,
  saveTelegramLastMessageId
} = require("./db");
const tweetsRouter = require("./routes/tweets");
const importRouter = require("./routes/import");
const backupRouter = require("./routes/backup");
const { importTweets } = require("./services/importer");
const { createTelegramPoller } = require("./services/telegram");
const { createTelegramClientSync } = require("./services/telegram-client");

const app = express();
const hasTelegramClientConfig = Boolean(
  TELEGRAM_API_ID && TELEGRAM_API_HASH && TELEGRAM_SESSION && TELEGRAM_CHANNEL_ID
);
const hasTelegramBotConfig = Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHANNEL_ID);
const telegramSync = hasTelegramClientConfig
  ? createTelegramClientSync({
    apiId: TELEGRAM_API_ID,
    apiHash: TELEGRAM_API_HASH,
    session: TELEGRAM_SESSION,
    channelId: TELEGRAM_CHANNEL_ID,
    importTweets,
    getLastMessageId: getTelegramLastMessageId,
    saveLastMessageId: saveTelegramLastMessageId
  })
  : (hasTelegramBotConfig
    ? createTelegramPoller({
      token: TELEGRAM_BOT_TOKEN,
      channelId: TELEGRAM_CHANNEL_ID,
      importTweets,
      getLastUpdateId: getTelegramLastUpdateId,
      saveLastUpdateId: saveTelegramLastUpdateId
    })
    : null);

fs.mkdirSync(MEDIA_DIR, { recursive: true });

app.use(cors());
app.use(requestLogger);
app.use(express.json({ limit: "100mb" }));
app.use("/media", express.static(MEDIA_DIR));
app.use("/", express.static(FRONTEND_DIR));
app.use("/api/tweets", tweetsRouter);
app.use("/api/import", importRouter);
app.use("/api/backup", backupRouter);

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "keepx", timestamp: new Date().toISOString() });
});

async function startServer() {
  await initDb();
  const server = app.listen(PORT, () => {
    console.log(`Backend running on http://localhost:${PORT}`);
    console.log(`Serving media from ${MEDIA_DIR}`);
    console.log(`Logging to ${LOG_FILE}`);
  });

  if (telegramSync) {
    telegramSync.start().catch((error) => {
      console.error(`Telegram integration could not start: ${error.message}`);
    });
  } else if (
    TELEGRAM_API_ID || TELEGRAM_API_HASH || TELEGRAM_SESSION || TELEGRAM_BOT_TOKEN || TELEGRAM_CHANNEL_ID
  ) {
    console.warn(
      "Telegram integration is disabled: set TELEGRAM_CHANNEL_ID plus either (TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_SESSION) or TELEGRAM_BOT_TOKEN"
    );
  }

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) {
      process.exit(0);
    }
    shuttingDown = true;
    // Notbremse, falls Polling oder offene Verbindungen das Beenden blockieren.
    setTimeout(() => process.exit(0), 3000).unref();
    server.close(() => process.exit(0));
    server.closeAllConnections();
    await telegramSync?.stop();
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

startServer().catch((error) => {
  console.error("Failed to initialize database", error);
  process.exit(1);
});
