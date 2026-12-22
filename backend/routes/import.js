const express = require("express");
const { MAX_IMPORT_URLS, importTweets } = require("../services/importer");
const { extractTweetUrlsFromExport } = require("../services/telegram");

const router = express.Router();

router.post("/", async (req, res) => {
  const urls = Array.isArray(req.body?.urls) ? req.body.urls : [];
  const unique = [...new Set(urls.map((url) => String(url).trim()).filter(Boolean))];

  if (!unique.length) {
    return res.status(400).json({ error: "Keine Links angegeben" });
  }
  if (unique.length > MAX_IMPORT_URLS) {
    return res.status(400).json({ error: `Maximal ${MAX_IMPORT_URLS} Links pro Import` });
  }

  return res.json({ results: await importTweets(unique) });
});

router.post("/telegram", async (req, res) => {
  if (!req.body || typeof req.body !== "object" || !Array.isArray(req.body.messages)) {
    return res.status(400).json({ error: "Ungueltiges Telegram-Export-Format (messages-Array fehlt)" });
  }

  try {
    const urls = extractTweetUrlsFromExport(req.body);
    if (!urls.length) {
      return res.json({ ok: true, total_urls: 0, imported: 0, skipped: 0, failed: 0, results: [] });
    }

    const results = await importTweets(urls);
    const imported = results.filter((result) => result.ok && !result.skipped).length;
    const skipped = results.filter((result) => result.ok && result.skipped).length;
    const failed = results.filter((result) => !result.ok).length;

    console.log(
      `Telegram-Export-Import abgeschlossen (${imported} neu, ${skipped} uebersprungen, ${failed} fehlgeschlagen)`
    );
    return res.json({ ok: true, total_urls: urls.length, imported, skipped, failed, results });
  } catch (error) {
    console.error(`Telegram-Export-Import fehlgeschlagen: ${error.message}`);
    return res.status(500).json({ error: "Telegram-Export-Import fehlgeschlagen", details: error.message });
  }
});

module.exports = router;
