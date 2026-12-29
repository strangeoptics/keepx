const { TelegramClient, utils } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { NewMessage } = require("telegram/events");
const { Logger, LogLevel } = require("telegram/extensions/Logger");
const { collectTweetUrls } = require("./telegram");

const DEFAULT_SYNC_INTERVAL_MS = 60000;
const DEFAULT_RETRY_DELAY_MS = 5000;
const HISTORY_BATCH_SIZE = 100;

function extractTweetUrlsFromMessage(message) {
  if (!message || typeof message !== "object") {
    return [];
  }

  const text = typeof message.message === "string"
    ? message.message
    : (typeof message.text === "string" ? message.text : "");
  const candidates = [text];

  const entities = Array.isArray(message.entities) ? message.entities : [];
  for (const entity of entities) {
    if (!entity || typeof entity !== "object") {
      continue;
    }
    if (entity.url) {
      candidates.push(entity.url);
    } else if (Number.isInteger(entity.offset) && Number.isInteger(entity.length) && text) {
      candidates.push(text.slice(entity.offset, entity.offset + entity.length));
    }
  }

  if (message.media?.webpage?.url) {
    candidates.push(message.media.webpage.url);
  }

  return collectTweetUrls(candidates);
}

function matchesDialog(dialog, channelId) {
  const expected = String(channelId || "").trim();
  if (!expected || !dialog) {
    return false;
  }

  if (expected.startsWith("@")) {
    const username = String(dialog.entity?.username || "").toLowerCase();
    return username === expected.slice(1).toLowerCase();
  }

  const dialogId = dialog.id !== undefined && dialog.id !== null ? String(dialog.id) : "";
  if (dialogId === expected) {
    return true;
  }

  const entityId = dialog.entity?.id !== undefined && dialog.entity?.id !== null ? String(dialog.entity.id) : "";
  if (!entityId) {
    return false;
  }
  if (entityId === expected) {
    return true;
  }
  if (expected.startsWith("-100") && entityId === expected.slice(4)) {
    return true;
  }
  return false;
}

async function resolveChannelEntity(client, channelId) {
  const expected = String(channelId || "").trim();
  if (!expected) {
    throw new Error("TELEGRAM_CHANNEL_ID is required");
  }

  if (expected.startsWith("@")) {
    return client.getInputEntity(expected);
  }

  // Bei StringSession ist der Entity-Cache nach Neustart leer; Dialoge laden loest auch private Kanaele auf.
  const dialogs = await client.getDialogs({});
  const matched = dialogs.find((dialog) => matchesDialog(dialog, expected));
  if (matched) {
    return matched.inputEntity || matched.entity;
  }

  throw new Error(`Telegram channel ${expected} not found in account dialogs`);
}

async function processChannelMessage(message, { importTweets, logger = console }) {
  const urls = extractTweetUrlsFromMessage(message);
  if (!urls.length) {
    return [];
  }

  const results = await importTweets(urls);
  const permanentFailures = results.filter((result) => !result.ok && result.retryable === false);
  for (const failure of permanentFailures) {
    logger.warn(`Telegram client import skipped permanent failure for ${failure.url || "tweet"}: ${failure.error || "unknown error"}`);
  }

  const retryableFailures = results.filter((result) => !result.ok && result.retryable !== false);
  if (retryableFailures.length) {
    throw new Error(`Could not import ${retryableFailures.length} tweet link(s) from Telegram message ${message.id}`);
  }
  return results;
}

function createGramJsClient({ apiId, apiHash, session }) {
  const client = new TelegramClient(
    new StringSession(session),
    Number(apiId),
    apiHash,
    {
      connectionRetries: Infinity,
      retryDelay: DEFAULT_RETRY_DELAY_MS,
      baseLogger: new Logger(LogLevel.WARN)
    }
  );

  return {
    async connect() {
      const connected = await client.connect();
      if (!connected) {
        throw new Error("Telegram client could not connect");
      }
      const authorized = await client.checkAuthorization();
      if (!authorized) {
        await client.disconnect();
        const error = new Error("Telegram session is not authorized; run telegram:login again");
        error.fatal = true;
        throw error;
      }
    },
    async ensureConnected() {
      if (client.connected) {
        return true;
      }
      if (client._sender?.isReconnecting || client._sender?.isConnecting) {
        return false;
      }
      return Boolean(await client.connect());
    },
    disconnect: () => client.disconnect(),
    getInputEntity: (peer) => client.getInputEntity(peer),
    getDialogs: (params) => client.getDialogs(params),
    async fetchMessagesAfter(channelEntity, minId) {
      const messages = [];
      for await (const message of client.iterMessages(channelEntity, {
        minId: minId || 0,
        reverse: true,
        limit: HISTORY_BATCH_SIZE
      })) {
        messages.push(message);
      }
      return messages;
    },
    onNewMessage(channelEntity, handler) {
      // GramJS EventBuilder ruft toString() auf chats auf; getPeerId liefert die numerische "-100..."-ID.
      const chatId = utils.getPeerId(channelEntity);
      const eventBuilder = new NewMessage({ chats: [chatId] });
      client.addEventHandler(handler, eventBuilder);
      return () => {
        client.removeEventHandler(handler, eventBuilder);
      };
    }
  };
}

function createTelegramClientSync({
  apiId,
  apiHash,
  session,
  channelId,
  importTweets,
  getLastMessageId,
  saveLastMessageId,
  client = createGramJsClient({ apiId, apiHash, session }),
  logger = console,
  syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS
}) {
  let running = false;
  let channelEntity = null;
  let syncTimer = null;
  let removeEventHandler = null;
  let syncInFlight = null;
  let syncRequestedAgain = false;

  async function syncOnce() {
    if (!running || !channelEntity) {
      return;
    }

    if (typeof client.ensureConnected === "function") {
      const connected = await client.ensureConnected();
      if (!connected) {
        return;
      }
    }

    while (running) {
      const lastMessageId = await getLastMessageId();
      const minId = Number.isSafeInteger(lastMessageId) && lastMessageId > 0 ? lastMessageId : 0;
      const rawMessages = await client.fetchMessagesAfter(channelEntity, minId);
      const messages = rawMessages
        .filter((msg) => Number.isSafeInteger(msg?.id) && msg.id > minId)
        .sort((a, b) => a.id - b.id);

      if (!messages.length) {
        break;
      }

      for (const message of messages) {
        if (!running) {
          return;
        }
        await processChannelMessage(message, { importTweets, logger });
        await saveLastMessageId(message.id);
      }

      // Wenn ein voller Batch kam, koennen noch weitere Nachrichten ausstehen.
      if (rawMessages.length < HISTORY_BATCH_SIZE) {
        break;
      }
    }
  }

  function triggerSync() {
    if (!running) {
      return Promise.resolve();
    }
    if (syncInFlight) {
      syncRequestedAgain = true;
      return syncInFlight;
    }

    syncInFlight = (async () => {
      try {
        do {
          syncRequestedAgain = false;
          await syncOnce();
        } while (running && syncRequestedAgain);
      } catch (error) {
        if (running) {
          logger.warn(`Telegram client sync failed: ${error.message}`);
        }
      } finally {
        syncInFlight = null;
      }
    })();

    return syncInFlight;
  }

  return {
    async start() {
      if (running) {
        return;
      }
      running = true;

      while (running) {
        try {
          await client.connect();
          channelEntity = await resolveChannelEntity(client, channelId);
          break;
        } catch (error) {
          if (error.fatal) {
            running = false;
            throw error;
          }
          if (!running) {
            return;
          }
          logger.warn(`Telegram client startup failed: ${error.message}`);
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }

      if (!running) {
        return;
      }

      if (typeof client.onNewMessage === "function") {
        removeEventHandler = client.onNewMessage(channelEntity, () => {
          triggerSync();
        });
      }

      logger.log?.("Telegram client sync connected");
      await triggerSync();

      if (running && syncIntervalMs > 0) {
        syncTimer = setInterval(() => {
          triggerSync();
        }, syncIntervalMs);
        syncTimer.unref?.();
      }
    },

    async stop() {
      running = false;
      if (syncTimer) {
        clearInterval(syncTimer);
        syncTimer = null;
      }
      if (removeEventHandler) {
        removeEventHandler();
        removeEventHandler = null;
      }
      if (syncInFlight) {
        await syncInFlight.catch(() => {});
      }
      await client.disconnect?.().catch(() => {});
    },

    triggerSync
  };
}

module.exports = {
  createTelegramClientSync,
  extractTweetUrlsFromMessage,
  matchesDialog,
  processChannelMessage,
  resolveChannelEntity
};
