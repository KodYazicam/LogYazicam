const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { openDb } = require("../src/db");
const { loadEnvFile, processConfig, applyConfig, mergeGuild } = require("../src/config");
const { COLORS } = require("../src/catalog");
const { EMBED_STRING_MAX, buildEmbed } = require("../src/util");

function withDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logyazicam-config-"));
  let db;
  try {
    db = openDb(path.join(dir, "t.sqlite"));
  } catch (error) {
    if (String(error.message).includes("Could not locate the bindings file")) {
      t.skip("better-sqlite3 native bindings are not built on this Node");
      return null;
    }
    throw error;
  }
  t.after(() => {
    db.raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

test("processConfig truncates and bounds numeric environment values", () => {
  const cfg = processConfig({
    HISTORY_LIMIT: "2.9",
    MAX_QUEUE_PER_CHANNEL: "-4",
    SEND_INTERVAL_MS: "0",
    EMBED_FIELD_MAX: "1024.8",
    EMBED_FOOTER_MAX: "-1",
    DIGEST_MS: "-5000",
    DASHBOARD_PORT: "70000",
    DASHBOARD_LIMIT: "12.7",
    COLOR_CREATE: "-1",
    COLOR_UPDATE: "16777216",
    COLOR_DELETE: "0",
    COLOR_INFO: "16777215",
    RETRY_MAX: "-2",
  });

  assert.equal(cfg.historyLimit, 2);
  assert.equal(cfg.maxQueue, 20);
  assert.equal(cfg.sendIntervalMs, 350);
  assert.equal(cfg.fieldMax, 1024);
  assert.equal(cfg.footerMax, 2048);
  assert.equal(cfg.digestMs, 0);
  assert.equal(cfg.dashboardPort, 8787);
  assert.equal(cfg.dashboardLimit, 12);
  assert.equal(cfg.colors.create, COLORS.create);
  assert.equal(cfg.colors.update, COLORS.update);
  assert.equal(cfg.colors.delete, 0);
  assert.equal(cfg.colors.info, 0xffffff);
  assert.equal(cfg.retryMax, 5);
});

test("processConfig bounds the in-memory caches", () => {
  const cfg = processConfig({
    DEDUPE_MAX: "12",
    DEDUPE_TTL_MS: "0",
    HISTORY_MAX: "34",
    HISTORY_TTL_MS: "500",
  });
  assert.equal(cfg.dedupeMax, 12);
  assert.equal(cfg.dedupeTtlMs, 0);
  assert.equal(cfg.historyMax, 34);
  assert.equal(cfg.historyTtlMs, 500);

  const defaults = processConfig({});
  assert.equal(defaults.dedupeMax, 10000);
  assert.equal(defaults.dedupeTtlMs, 3600000);
  assert.equal(defaults.historyMax, 5000);
  assert.equal(defaults.historyTtlMs, 7200000);

  for (const key of ["DEDUPE_MAX", "HISTORY_MAX"]) {
    for (const value of ["0", "-1", "1.5", "not-a-number"]) {
      assert.throws(
        () => processConfig({ [key]: value }),
        new RegExp(`${key} must be a positive integer`),
        `${key}=${value}`,
      );
    }
  }
});

test("mergeGuild forwards description, footer, and bulk limits", () => {
  const processCfg = processConfig({
    EMBED_DESC_MAX: "1200",
    EMBED_FOOTER_MAX: "900",
    BULK_LINE_LIMIT: "12",
  });
  const merged = mergeGuild(
    processCfg,
    { id: "g1", locale: "en", timezone: "UTC", extra_json: "{}" },
    [],
    [],
    {},
  );

  assert.equal(merged.descMax, 1200);
  assert.equal(merged.footerMax, 900);
  assert.equal(merged.bulkLineLimit, 12);

  const embed = buildEmbed(
    { ...merged, descMax: 7, showCredit: false, showTimestamp: false },
    "messageDelete",
    [],
    { description: "abcdefgh" },
  );
  assert.equal(embed.data.description, "abcdef…");
});

test("loadEnvFile can prefer the file for Docker hot reload", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logyazicam-env-"));
  const file = path.join(dir, ".env");
  fs.writeFileSync(file, "LOG_LEVEL=debug\nENV_FILE_WINS=true\n");
  const previous = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = "info";
  t.after(() => {
    if (previous === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(loadEnvFile(file).LOG_LEVEL, "debug");
  assert.equal(loadEnvFile(file, { fileWins: false }).LOG_LEVEL, "debug");
  assert.equal(loadEnvFile(file, { fileWins: true }).LOG_LEVEL, "debug");
});

test("loadEnvFile keeps shell precedence unless the file wins", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logyazicam-env-"));
  const file = path.join(dir, ".env");
  fs.writeFileSync(file, "LOG_LEVEL=debug\n");
  const previous = process.env.LOG_LEVEL;
  const previousWins = process.env.ENV_FILE_WINS;
  process.env.LOG_LEVEL = "info";
  delete process.env.ENV_FILE_WINS;
  t.after(() => {
    if (previous === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previous;
    if (previousWins === undefined) delete process.env.ENV_FILE_WINS;
    else process.env.ENV_FILE_WINS = previousWins;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(loadEnvFile(file).LOG_LEVEL, "info");
  assert.equal(loadEnvFile(file, { fileWins: true }).LOG_LEVEL, "debug");
});

test("privacy-sensitive features default to off", () => {
  const cfg = processConfig({});
  assert.equal(cfg.snapshotEnabled, false);
  assert.equal(cfg.presenceIntent, false);
});

test("snapshot and presence intent can be enabled explicitly", () => {
  const cfg = processConfig({ SNAPSHOT_ENABLED: "true", PRESENCE_INTENT: "true" });
  assert.equal(cfg.snapshotEnabled, true);
  assert.equal(cfg.presenceIntent, true);
});

test("processConfig keeps zero for values that disable features", () => {
  const cfg = processConfig({
    HISTORY_RETENTION_DAYS: "0",
    BACKUP_MS: "0",
    SNAPSHOT_TTL_MS: "0",
    DASHBOARD_PORT: "0",
    RETRY_MAX: "0",
  });

  assert.equal(cfg.historyRetentionDays, 0);
  assert.equal(cfg.backupMs, 0);
  assert.equal(cfg.snapshotTtlMs, 0);
  assert.equal(cfg.dashboardPort, 0);
  assert.equal(cfg.retryMax, 0);
});

test("applyConfig updates the captured object and preserves the live token", () => {
  const current = processConfig({
    TOKEN: "live-token",
    LOG_LEVEL: "info",
    MAX_QUEUE_PER_CHANNEL: "20",
    WEBHOOK_NAME: "old-hook",
  });

  const same = applyConfig(current, {
    TOKEN: "replacement-token",
    LOG_LEVEL: "debug",
    MAX_QUEUE_PER_CHANNEL: "5",
    WEBHOOK_NAME: "new-hook",
  });

  assert.equal(same, current);
  assert.equal(current.token, "live-token");
  assert.equal(current.logLevel, "debug");
  assert.equal(current.maxQueue, 5);
  assert.equal(current.webhookName, "new-hook");
});

test("mergeGuild preserves black row and extra colors", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setGuild("g1", {
    embed_color_create: 0,
    embed_color_update: 0,
    embed_color_delete: 0,
  });
  db.setExtra("g1", {
    colors: { create: 0, voice: 0, member: 0, mod: 0, info: 0 },
  });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.equal(merged.colors.create, 0);
  assert.equal(merged.colors.update, 0);
  assert.equal(merged.colors.delete, 0);
  assert.equal(merged.colors.voice, 0);
  assert.equal(merged.colors.member, 0);
  assert.equal(merged.colors.mod, 0);
  assert.equal(merged.colors.info, 0);
});

test("non-zero extra colors still override row colors", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setGuild("g1", { embed_color_delete: 0x654321 });
  db.setExtra("g1", { colors: { delete: 0x123456 } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.equal(merged.colors.delete, 0x123456);
});

test("buildEmbed uses a black event color instead of the info fallback", () => {
  const embed = buildEmbed(
    {
      id: "g1",
      locale: "en",
      colors: { create: 0xffffff, update: 0xffffff, delete: 0, voice: 0xffffff, member: 0xffffff, mod: 0xffffff, info: 0xffffff },
      showTimestamp: false,
      showCredit: false,
      extra: {},
      embedCompact: false,
      hiddenFields: {},
    },
    "messageDelete",
    [],
  );

  assert.equal(embed.data.color, 0);
});

test("mergeGuild keeps per-event color overrides", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { eventColors: { messageDelete: 0x000000, guildBanAdd: 0x123456 } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.eventColors, { messageDelete: 0x000000, guildBanAdd: 0x123456 });
});

test("mergeGuild keeps per-event cooldown overrides", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { eventCooldown: { messageDelete: 0, guildBanAdd: 60 } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.eventCooldown, { messageDelete: 0, guildBanAdd: 60 });
});

test("mergeGuild keeps quiet-day schedules", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { quietDays: ["mon", "thu"] });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.quietDays, ["mon", "thu"]);
});

test("mergeGuild keeps per-event digest overrides", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { eventDigest: { messageDelete: { ms: 0 }, guildBanAdd: { ms: 5000, min: 2 } } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.eventDigest, {
    messageDelete: { ms: 0 },
    guildBanAdd: { ms: 5000, min: 2 },
  });
});

test("mergeGuild keeps per-event actor modes", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { eventActors: { messageDelete: "humans", guildBanAdd: "bots" } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.eventActors, { messageDelete: "humans", guildBanAdd: "bots" });
});

test("mergeGuild keeps quiet-hours bypasses", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { quietBypass: { guildBanAdd: true, channelDelete: true } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.quietBypass, { guildBanAdd: true, channelDelete: true });
});

test("mergeGuild keeps per-event channel allow-lists", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { eventIncludeChannels: { messageDelete: ["c1", "c2"], guildBanAdd: [] } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.eventIncludeChannels, { messageDelete: ["c1", "c2"], guildBanAdd: [] });
});

test("mergeGuild keeps per-event delivery modes", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { eventDelivery: { messageDelete: "plain", guildBanAdd: "webhook" } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.eventDelivery, { messageDelete: "plain", guildBanAdd: "webhook" });
});

test("mergeGuild keeps per-event history overrides", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { eventHistory: { messageDelete: true, guildBanAdd: false } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.eventHistory, { messageDelete: true, guildBanAdd: false });
});

test("mergeGuild keeps per-event redaction overrides", (t) => {
  const db = withDb(t);
  if (!db) return;
  db.setExtra("g1", { eventRedact: { messageDelete: { url: true }, guildBanAdd: { mention: false } } });

  const row = db.getGuild.get("g1");
  const merged = mergeGuild(processConfig({}), row, [], [], db.extraOf(row));

  assert.deepEqual(merged.eventRedact, {
    messageDelete: { url: true },
    guildBanAdd: { mention: false },
  });
});

test("buildEmbed prefers a per-event color over the slot color", () => {
  const cfg = {
    id: "g1",
    locale: "en",
    colors: { create: 0x111111, update: 0x111111, delete: 0xff0000, voice: 0x111111, member: 0x111111, mod: 0x111111, info: 0x111111 },
    eventColors: { messageDelete: 0x000000 },
    showTimestamp: false,
    showCredit: false,
    embedCompact: false,
    extra: {},
    hiddenFields: {},
  };

  assert.equal(buildEmbed(cfg, "messageDelete", []).data.color, 0);
  assert.equal(buildEmbed(cfg, "messageDeleteBulk", []).data.color, 0xff0000);
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function embedCfg(overrides = {}) {
  return {
    id: "g1",
    locale: "en",
    colors: { create: 0xffffff, update: 0xffffff, delete: 0xffffff, voice: 0xffffff, member: 0xffffff, mod: 0xffffff, info: 0xffffff },
    showTimestamp: false,
    showCredit: false,
    embedCompact: false,
    hiddenFields: {},
    extra: {},
    ...overrides,
  };
}

test("buildEmbed truncates over-long UI strings to the embed limit", () => {
  const cfg = embedCfg({
    extra: {
      strings: {
        "event.messageDelete": "T".repeat(300),
        "field.author": "A".repeat(300),
      },
    },
  });

  const embed = buildEmbed(cfg, "messageDelete", [["field.author", "value"]]);

  assert.equal(embed.data.title.length, EMBED_STRING_MAX);
  assert.equal(embed.data.fields[0].name.length, EMBED_STRING_MAX);
  assert.ok(embed.data.title.endsWith("…"));
});

test("buildEmbed keeps truncated UI strings within limits at emoji boundaries", () => {
  const cfg = embedCfg({
    extra: {
      strings: {
        "event.messageDelete": `${"t".repeat(254)}😀y`,
        "field.author": `${"a".repeat(254)}😀y`,
      },
    },
  });

  const embed = buildEmbed(cfg, "messageDelete", [["field.author", `${"v".repeat(1022)}😀z`]], {
    description: `${"d".repeat(3998)}😀z`,
  });
  const field = embed.data.fields[0];
  const serialized = JSON.stringify(embed.data);

  assert.ok(embed.data.title.length <= EMBED_STRING_MAX);
  assert.ok(field.name.length <= EMBED_STRING_MAX);
  assert.ok(field.value.length <= 1024);
  assert.ok(embed.data.description.length <= 4000);
  assert.ok(embed.data.title.endsWith("…"));
  assert.ok(field.name.endsWith("…"));
  assert.ok(field.value.endsWith("…"));
  assert.ok(embed.data.description.endsWith("…"));
  assert.ok(!LONE_SURROGATE.test(serialized));
  assert.doesNotThrow(() => JSON.parse(serialized));
});

test("buildEmbed truncates the footer at an emoji boundary", () => {
  const cfg = embedCfg({
    embedFooter: `${"f".repeat(30)}😀z`,
    footerMax: 32,
  });

  const embed = buildEmbed(cfg, "messageDelete", []);

  assert.ok(embed.data.footer.text.length <= 32);
  assert.ok(embed.data.footer.text.endsWith("…"));
  assert.ok(!LONE_SURROGATE.test(JSON.stringify(embed.data)));
});
