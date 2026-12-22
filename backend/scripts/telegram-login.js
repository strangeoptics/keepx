const readline = require("node:readline/promises");
const { stdin: input, stdout: output } = require("node:process");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { Logger, LogLevel } = require("telegram/extensions/Logger");

async function main() {
  const rl = readline.createInterface({ input, output });
  try {
    const apiIdRaw = process.env.TELEGRAM_API_ID || await rl.question("Telegram API ID (von my.telegram.org): ");
    const apiId = Number(String(apiIdRaw).trim());
    if (!Number.isInteger(apiId) || apiId <= 0) {
      throw new Error("Ungueltige TELEGRAM_API_ID");
    }

    const apiHash = (process.env.TELEGRAM_API_HASH || await rl.question("Telegram API Hash: ")).trim();
    if (!apiHash) {
      throw new Error("TELEGRAM_API_HASH fehlt");
    }

    const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
      connectionRetries: 5,
      baseLogger: new Logger(LogLevel.WARN)
    });

    await client.start({
      phoneNumber: async () => (await rl.question("Telefonnummer (mit Laendervorwahl, z.B. +49...): ")).trim(),
      password: async () => (await rl.question("2FA-Passwort (falls aktiviert): ")).trim(),
      phoneCode: async () => (await rl.question("Login-Code aus Telegram: ")).trim(),
      onError: (error) => {
        console.error(`Anmeldefehler: ${error.message}`);
      }
    });

    const sessionString = client.session.save();
    console.log("\nAnmeldung erfolgreich!");
    console.log("Speichere den folgenden Session-String sicher (wie ein Passwort, nie in Git committen):");
    console.log(`\nTELEGRAM_SESSION="${sessionString}"\n`);

    const dialogs = await client.getDialogs({});
    const channels = dialogs.filter((dialog) => dialog.isChannel);
    if (channels.length) {
      console.log("Gefundene Kanaele (Name -> TELEGRAM_CHANNEL_ID):");
      for (const channel of channels) {
        const username = channel.entity?.username ? ` (@${channel.entity.username})` : "";
        console.log(`  - ${channel.title}${username} -> ${channel.id}`);
      }
      console.log("");
    }

    await client.disconnect();
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  console.error(`Telegram-Login fehlgeschlagen: ${error.message}`);
  process.exit(1);
});
