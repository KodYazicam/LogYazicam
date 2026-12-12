const path = require("path");
const {
  Client,
  Partials,
  ActivityType,
} = require("discord.js");
const { loadEnvFile, processConfig, applyConfig } = require("./config");
const { buildIntents } = require("./intents");
const { createLogger } = require("./logger");
const { createDispatcher } = require("./dispatcher");
const { bindEvents } = require("./events");
const { cacheInvites, refreshInviteCache } = require("./inviteCache");
const commands = require("./commands");
const { t, reloadLocales } = require("./locales");
const { parsePrefix, fakeInteraction, canPrefix, PrefixOptionError } = require("./prefix");
const {
  pruneAll,
  pruneSnapshots,
  historyIntervalMs,
  snapshotIntervalMs,
} = require("./retention");

let env = loadEnvFile();
let processCfg = processConfig(env);

if (!processCfg.token) {
  console.error("Missing TOKEN. Copy .env.example to .env.");
  process.exit(1);
}

if (processCfg.shardList && !process.env.SHARDING_MANAGER) {
  const { ShardingManager } = require("discord.js");
  const manager = new ShardingManager(__filename, {
    token: processCfg.token,
    totalShards: processCfg.shardList === "auto" ? "auto" : Number(processCfg.shardList) || "auto",
  });
  manager.on("shardCreate", (shard) => console.log(`shard ${shard.id} spawned`));
  manager.spawn();
  return;
}

const { openDb } = require("./db");
const log = createLogger(processCfg);
const db = openDb(processCfg.databasePath);
const cache = new Map();
let dashboard = null;
let shuttingDown = false;

const client = new Client({
  intents: buildIntents(processCfg),
  partials: [
    Partials.Message,
    Partials.Channel,
    Partials.Reaction,
    Partials.User,
    Partials.GuildMember,
    Partials.ThreadMember,
    Partials.GuildScheduledEvent,
  ],
});

const dispatch = createDispatcher({ client, db, processCfg, log, cache });
// Load rows from the previous shutdown before the send timer can fire; the
// dispatcher itself defers delivery until the client is ready.
const restoredDeliveries = dispatch.restorePending();

function runHistoryRetention(reason) {
  try {
    const deleted = pruneAll(db, processCfg);
    if (deleted > 0) {
      log.info("retention", reason, `${deleted} history row(s) removed`);
    }
  } catch (error) {
    log.error("retention", `${reason} history prune`, error);
  }
}

function runSnapshotRetention(reason) {
  try {
    const snapshots = pruneSnapshots(db, processCfg);
    if (snapshots > 0) {
      log.info("retention", reason, `${snapshots} snapshot row(s) removed`);
    }
  } catch (error) {
    log.error("retention", `${reason} snapshot prune`, error);
  }
}

runHistoryRetention("startup");
runSnapshotRetention("startup");
// Snapshot TTL is scheduled independently from history retention: a guild with
// no new messages must still lose expired text, and HISTORY_PRUNE_MS=0 means
// history stays startup-only. The snapshot interval is never longer than the
// configured TTL (and at most one hour), so it may be shorter than the history
// interval.
const historyMs = historyIntervalMs(processCfg);
if (historyMs > 0) {
  setInterval(() => runHistoryRetention("interval"), historyMs).unref();
}
const snapshotMs = snapshotIntervalMs(processCfg);
if (snapshotMs > 0) {
  setInterval(() => runSnapshotRetention("interval"), snapshotMs).unref();
}

if (processCfg.dashboardEnabled) {
  const { createDashboard } = require("./dashboard");
  dashboard = createDashboard({ db, processCfg, log });
  dashboard
    .start()
    .then((address) => log.info(`dashboard listening on http://${address.address}:${address.port}`))
    .catch((error) => log.error("dashboard", error));
}

function reportError(error, where) {
  log.error(where, error);
  const text = `LogYazicam error in ${where}: ${error?.stack || error}`;
  if (processCfg.errorChannelId) {
    client.channels
      .fetch(processCfg.errorChannelId)
      .then((ch) => ch.isTextBased() && ch.send({ content: text.slice(0, processCfg.errorMax || 1900) }))
      .catch((err) => log.warn("error channel failed", err.message));
  }
  if (processCfg.errorDmOwner && processCfg.owners[0]) {
    client.users
      .fetch(processCfg.owners[0])
      .then((u) => u.send({ content: text.slice(0, processCfg.errorMax || 1900) }))
      .catch((err) => log.warn("error dm failed", err.message));
  }
}

async function shutdown(code, reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    log.info("shutdown", reason);
  } catch {
    // logging is best-effort during shutdown
  }
  try {
    const remaining = await dispatch.drain({ timeoutMs: processCfg.shutdownFlushMs });
    if (remaining > 0) {
      log.warn("shutdown queue persisted", `${remaining} item(s) will resume on restart`);
    }
  } catch (error) {
    try { log.warn("queue drain failed", error.message); } catch { /* ignore */ }
  }
  try {
    if (dashboard) await dashboard.close();
  } catch (error) {
    try { log.warn("dashboard close failed", error.message); } catch { /* ignore */ }
  }
  try {
    await client.destroy();
  } catch (error) {
    try { log.warn("client destroy failed", error.message); } catch { /* ignore */ }
  }
  try {
    db.raw.close();
  } catch (error) {
    try { log.warn("database close failed", error.message); } catch { /* ignore */ }
  }
  process.exit(code);
}

process.on("unhandledRejection", (error) => reportError(error, "unhandledRejection"));
process.on("uncaughtException", (error) => {
  try {
    reportError(error, "uncaughtException");
  } catch {
    // shutdown must still run even if reporting fails
  }
  // An uncaught exception leaves the process in an unknown state. Stop
  // accepting events, flush SQLite, and let the supervisor restart us.
  shutdown(1, "uncaughtException");
});
process.once("SIGTERM", () => shutdown(0, "SIGTERM"));
process.once("SIGINT", () => shutdown(0, "SIGINT"));

bindEvents(client, { dispatch, processCfg, log });

client.on("messageCreate", async (message) => {
  try {
    if (!message.inGuild() || message.author.bot) return;
    const cfg = dispatch.guildCfg(message.guildId) || dispatch.refreshGuild(message.guildId);
    if (cfg.prefixOn === false) return;
    const prefix = cfg.prefix || processCfg.prefix;
    const tokens = parsePrefix(message.content, prefix, processCfg.commandName);
    if (!tokens) return;
    if (!canPrefix(message, processCfg)) {
      await message.reply({ content: t(cfg.locale, "cmd.denied"), allowedMentions: { repliedUser: false } });
      return;
    }
    const fake = fakeInteraction(message, tokens, processCfg.commandName);
    try {
      await commands.execute(fake, { db, dispatch, processCfg });
    } catch (error) {
      if (!(error instanceof PrefixOptionError)) throw error;
      await message.reply({
        content: t(cfg.locale, "cmd.invalid_target", { kind: error.kind, value: error.value }),
        allowedMentions: { repliedUser: false },
      });
    }
  } catch (error) {
    reportError(error, "prefix");
  }
});

client.on("guildCreate", (guild) => {
  try {
    dispatch.refreshGuild(guild.id);
    cacheGuildInvites(guild);
  } catch (error) {
    reportError(error, "guildCreate");
  }
});

client.on("interactionCreate", async (interaction) => {
  try {
    const isOwn = interaction.commandName === processCfg.commandName;
    if (interaction.inGuild() && isOwn) {
      const cfg = dispatch.guildCfg(interaction.guildId) || dispatch.refreshGuild(interaction.guildId);
      if (cfg.slashOn === false && (interaction.isChatInputCommand?.() || interaction.isAutocomplete?.())) return;
    }
    if (interaction.isAutocomplete() && isOwn) {
      await commands.autocomplete(interaction);
      return;
    }
    if (!interaction.isChatInputCommand() || !isOwn) return;
    if (!interaction.inGuild()) {
      await interaction.reply({ content: t(processCfg.defaultLocale, "cmd.guild_only"), ephemeral: true });
      return;
    }
    await commands.execute(interaction, { db, dispatch, processCfg });
  } catch (error) {
    reportError(error, "interactionCreate");
    const payload = {
      content: t(processCfg.defaultLocale, "cmd.error", { error: String(error.message).slice(0, 500) }),
      ephemeral: true,
    };
    if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
});

function applyPresence() {
  if (!client.user) return;
  const typeName = String(processCfg.activityType || "Watching");
  const type = ActivityType[typeName] ?? ActivityType.Watching;
  const status = ["online", "idle", "dnd", "invisible"].includes(processCfg.activityStatus)
    ? processCfg.activityStatus
    : "online";
  client.user.setPresence({
    status,
    activities: processCfg.activityText
      ? [{ name: processCfg.activityText.slice(0, 128), type }]
      : [],
  });
}

function cacheGuildInvites(guild) {
  if (!processCfg.inviteTrack) return;
  return cacheInvites(guild, { db, log });
}

// Both events can follow downtime: a fresh session emits "ready", a successful
// resume emits "shardResume". Refreshing on each is idempotent and closes the
// gap for invites created while the bot was disconnected.
client.on("ready", () => {
  if (processCfg.inviteTrack) refreshInviteCache(client, { db, log });
});
client.on("shardResume", () => {
  if (processCfg.inviteTrack) refreshInviteCache(client, { db, log });
});

client.once("ready", () => {
  for (const guild of client.guilds.cache.values()) {
    dispatch.refreshGuild(guild.id);
  }
  // Restored rows are already queued; guild configs are cached now, so the
  // next flush can route them like live traffic.
  if (restoredDeliveries > 0) log.info("pending deliveries restored", `${restoredDeliveries} item(s)`);
  applyPresence();
  log.info(t(processCfg.defaultLocale, "bot.ready", { tag: client.user.tag, guilds: client.guilds.cache.size }));
  log.info(t(processCfg.defaultLocale, "bot.credit"));
});

if (processCfg.hotReloadMs > 0) {
  setInterval(() => {
    try {
      const nextEnv = loadEnvFile();
      applyConfig(processCfg, nextEnv);
      log.configure(processCfg);
      reloadLocales();
      applyPresence();
      for (const id of cache.keys()) dispatch.refreshGuild(id);
      log.debug("hot-reload applied");
    } catch (error) {
      reportError(error, "hot-reload");
    }
  }, processCfg.hotReloadMs).unref();
}

if (processCfg.backupMs > 0 && processCfg.backupDir) {
  let backupRunning = false;
  setInterval(() => {
    if (backupRunning) return;
    backupRunning = true;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const destination = path.join(processCfg.backupDir, `logyazicam-${stamp}.sqlite`);
    db.backupTo(destination)
      .then((file) => log.debug("backup written", file))
      .catch((error) => log.warn("backup failed", error.message))
      .finally(() => {
        backupRunning = false;
      });
  }, processCfg.backupMs).unref();
}

client.login(processCfg.token).catch((error) => {
  log.error("login failed", error);
  process.exit(1);
});
