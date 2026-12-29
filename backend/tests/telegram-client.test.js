const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createTelegramClientSync,
  extractTweetUrlsFromMessage,
  processChannelMessage,
  resolveChannelEntity
} = require("../services/telegram-client");

test("extractTweetUrlsFromMessage extracts tweet URLs from text, entities, and webpage media", () => {
  const textUrl = "https://twitter.com/alice/status/111";
  const hiddenUrl = "https://x.com/bob/status/222";
  const webpageUrl = "https://mobile.x.com/carol/status/333";

  assert.deepEqual(extractTweetUrlsFromMessage({
    id: 10,
    message: `Schau mal: ${textUrl} und https://example.com/status/999`,
    entities: [
      { offset: 11, length: textUrl.length },
      { url: hiddenUrl },
      { url: "ftp://x.com/invalid/status/444" }
    ],
    media: {
      webpage: { url: webpageUrl }
    }
  }), [
    "https://x.com/alice/status/111",
    "https://x.com/bob/status/222",
    "https://x.com/carol/status/333"
  ]);
});

test("resolveChannelEntity uses getInputEntity for @username and getDialogs for numeric channel IDs", async () => {
  let requestedPeer = null;
  const byUsername = await resolveChannelEntity({
    getInputEntity: async (peer) => {
      requestedPeer = peer;
      return { peer };
    },
    getDialogs: async () => {
      throw new Error("should not call getDialogs for @username");
    }
  }, "@KeepX_input");
  assert.equal(requestedPeer, "@KeepX_input");
  assert.deepEqual(byUsername, { peer: "@KeepX_input" });

  const channelEntity = { id: "1234567890", title: "KeepX_input" };
  const resolvedPrivate = await resolveChannelEntity({
    getInputEntity: async () => {
      throw new Error("should not call getInputEntity directly for numeric ID");
    },
    getDialogs: async () => [
      { id: "-1009999999999", entity: { id: "9999999999" } },
      { id: "-1001234567890", inputEntity: channelEntity, entity: channelEntity }
    ]
  }, "-1001234567890");
  assert.equal(resolvedPrivate, channelEntity);

  await assert.rejects(resolveChannelEntity({
    getDialogs: async () => []
  }, "-1001234567890"), /not found in account dialogs/);
});

test("processChannelMessage skips permanent failures and throws on retryable failures", async () => {
  const warnings = [];
  const results = await processChannelMessage({
    id: 5,
    message: "https://x.com/u/status/1 https://x.com/u/status/2"
  }, {
    importTweets: async () => [
      { url: "https://x.com/u/status/1", ok: false, error: "Tweet nicht gefunden", retryable: false },
      { url: "https://x.com/u/status/2", ok: true, tweet_id: "2" }
    ],
    logger: { warn: (msg) => warnings.push(msg) }
  });
  assert.equal(results.length, 2);
  assert.equal(warnings.length, 1);

  await assert.rejects(processChannelMessage({
    id: 6,
    message: "https://x.com/u/status/3"
  }, {
    importTweets: async () => [
      { url: "https://x.com/u/status/3", ok: false, error: "timeout" }
    ]
  }), /Could not import 1 tweet link/);
});

test("createTelegramClientSync backfills missed messages in order and reacts to new message events", async () => {
  let savedMessageId = 10;
  const importedUrls = [];
  let newMessageCallback = null;
  let disconnectCalls = 0;

  const allMessages = [
    { id: 10, message: "https://x.com/old/status/10" },
    { id: 12, message: "nur text ohne link" },
    { id: 11, message: "https://x.com/first/status/11" },
    { id: 13, message: "https://x.com/second/status/13" }
  ];

  const sync = createTelegramClientSync({
    apiId: 12345,
    apiHash: "hash",
    session: "session",
    channelId: "-1001234567890",
    getLastMessageId: async () => savedMessageId,
    saveLastMessageId: async (id) => {
      savedMessageId = id;
    },
    importTweets: async (urls) => {
      importedUrls.push(...urls);
      return urls.map((url) => ({ url, ok: true }));
    },
    client: {
      connect: async () => {},
      disconnect: async () => {
        disconnectCalls += 1;
      },
      getDialogs: async () => [{ id: "-1001234567890", inputEntity: { id: "1234567890" } }],
      fetchMessagesAfter: async (_entity, minId) => allMessages.filter((msg) => msg.id > minId),
      onNewMessage: (_entity, handler) => {
        newMessageCallback = handler;
        return () => {
          newMessageCallback = null;
        };
      }
    },
    logger: { log: () => {}, warn: () => {} },
    syncIntervalMs: 0,
    retryDelayMs: 1
  });

  await sync.start();
  assert.equal(savedMessageId, 13);
  assert.deepEqual(importedUrls, [
    "https://x.com/first/status/11",
    "https://x.com/second/status/13"
  ]);

  // Neue Nachricht trifft live ein
  allMessages.push({ id: 14, message: "https://x.com/live/status/14" });
  newMessageCallback();
  await sync.triggerSync();
  assert.equal(savedMessageId, 14);
  assert.deepEqual(importedUrls, [
    "https://x.com/first/status/11",
    "https://x.com/second/status/13",
    "https://x.com/live/status/14"
  ]);

  await sync.stop();
  assert.equal(newMessageCallback, null);
  assert.equal(disconnectCalls, 1);
});

test("createTelegramClientSync does not advance last_message_id when import fails temporarily", async () => {
  let savedMessageId = 0;
  let attempts = 0;
  const warnings = [];

  const sync = createTelegramClientSync({
    apiId: 12345,
    apiHash: "hash",
    session: "session",
    channelId: "@KeepX_input",
    getLastMessageId: async () => savedMessageId,
    saveLastMessageId: async (id) => {
      savedMessageId = id;
    },
    importTweets: async () => {
      attempts += 1;
      return [{ ok: attempts > 1, error: "temporary" }];
    },
    client: {
      connect: async () => {},
      disconnect: async () => {},
      getInputEntity: async () => ({ peer: "@KeepX_input" }),
      fetchMessagesAfter: async (_entity, minId) => (
        minId < 20 ? [{ id: 20, message: "https://x.com/retry/status/20" }] : []
      ),
      onNewMessage: () => () => {}
    },
    logger: { log: () => {}, warn: (msg) => warnings.push(msg) },
    syncIntervalMs: 0,
    retryDelayMs: 1
  });

  await sync.start();
  assert.equal(savedMessageId, 0);
  assert.equal(warnings.length, 1);

  await sync.triggerSync();
  assert.equal(savedMessageId, 20);
  assert.equal(attempts, 2);

  await sync.stop();
});

test("createTelegramClientSync retries startup after network error and stops on fatal auth error", async () => {
  let connectAttempts = 0;
  const warnings = [];
  const sync = createTelegramClientSync({
    apiId: 12345,
    apiHash: "hash",
    session: "session",
    channelId: "@KeepX_input",
    getLastMessageId: async () => null,
    saveLastMessageId: async () => {},
    importTweets: async () => [],
    client: {
      connect: async () => {
        connectAttempts += 1;
        if (connectAttempts === 1) {
          throw new Error("network down");
        }
      },
      disconnect: async () => {},
      getInputEntity: async () => ({ peer: "@KeepX_input" }),
      fetchMessagesAfter: async () => [],
      onNewMessage: () => () => {}
    },
    logger: { log: () => {}, warn: (msg) => warnings.push(msg) },
    syncIntervalMs: 0,
    retryDelayMs: 1
  });

  await sync.start();
  await sync.stop();
  assert.equal(connectAttempts, 2);
  assert.equal(warnings.length, 1);

  const fatalSync = createTelegramClientSync({
    apiId: 12345,
    apiHash: "hash",
    session: "bad-session",
    channelId: "@KeepX_input",
    getLastMessageId: async () => null,
    saveLastMessageId: async () => {},
    importTweets: async () => [],
    client: {
      connect: async () => {
        const error = new Error("Telegram session is not authorized");
        error.fatal = true;
        throw error;
      },
      disconnect: async () => {}
    },
    logger: { log: () => {}, warn: () => {} },
    retryDelayMs: 1
  });

  await assert.rejects(fatalSync.start(), /not authorized/);
});

test("createTelegramClientSync skips sync while reconnecting and resumes once connected again", async () => {
  let savedMessageId = 10;
  let connected = false;
  let fetchCalls = 0;
  let ensureCalls = 0;
  const importedUrls = [];
  const warnings = [];

  const sync = createTelegramClientSync({
    apiId: 12345,
    apiHash: "hash",
    session: "session",
    channelId: "@KeepX_input",
    getLastMessageId: async () => savedMessageId,
    saveLastMessageId: async (id) => {
      savedMessageId = id;
    },
    importTweets: async (urls) => {
      importedUrls.push(...urls);
      return urls.map((url) => ({ url, ok: true }));
    },
    client: {
      connect: async () => {},
      disconnect: async () => {},
      ensureConnected: async () => {
        ensureCalls += 1;
        if (ensureCalls === 2) {
          throw new Error("reconnect failed");
        }
        return connected;
      },
      getInputEntity: async () => ({ peer: "@KeepX_input" }),
      fetchMessagesAfter: async (_entity, minId) => {
        fetchCalls += 1;
        return minId < 15 ? [{ id: 15, message: "https://x.com/back/status/15" }] : [];
      },
      onNewMessage: () => () => {}
    },
    logger: { log: () => {}, warn: (msg) => warnings.push(msg) },
    syncIntervalMs: 0,
    retryDelayMs: 1
  });

  // Startet waehrend Verbindung kurzzeitig im Reconnect ist
  await sync.start();
  assert.equal(fetchCalls, 0);
  assert.equal(savedMessageId, 10);

  // Fehler beim Reconnect blockiert nachfolgende Syncs nicht
  await sync.triggerSync();
  assert.equal(fetchCalls, 0);
  assert.equal(warnings.length, 1);

  // Nach Wiederherstellung der Verbindung werden verpasste Nachrichten nachgeholt
  connected = true;
  await sync.triggerSync();
  assert.equal(fetchCalls, 1);
  assert.equal(savedMessageId, 15);
  assert.deepEqual(importedUrls, ["https://x.com/back/status/15"]);

  await sync.stop();
});
