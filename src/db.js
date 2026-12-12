const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const { EVENTS } = require("./catalog");

function openDb(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new Database(filePath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // Sharded deployments can have several writer processes on the same file.
  // Wait for a short window instead of failing the event with SQLITE_BUSY.
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS guilds (
      id TEXT PRIMARY KEY,
      locale TEXT DEFAULT 'en',
      timezone TEXT DEFAULT 'UTC',
      default_channel TEXT,
      webhook_id TEXT,
      webhook_token TEXT,
      ignore_bots INTEGER DEFAULT 1,
      ignore_webhooks INTEGER DEFAULT 1,
      ignore_self INTEGER DEFAULT 1,
      embed_show_ids INTEGER DEFAULT 1,
      embed_show_jump INTEGER DEFAULT 1,
      embed_compact INTEGER DEFAULT 0,
      embed_color_create INTEGER,
      embed_color_update INTEGER,
      embed_color_delete INTEGER,
      embed_footer TEXT,
      store_history INTEGER DEFAULT 1,
      history_limit INTEGER DEFAULT 200,
      mention_on_delete INTEGER DEFAULT 0,
      mention_role TEXT,
      extra_json TEXT DEFAULT '{}',
      updated_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS event_routes (
      guild_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      enabled INTEGER DEFAULT 0,
      channel_id TEXT,
      PRIMARY KEY (guild_id, event_key)
    );
    CREATE TABLE IF NOT EXISTS ignores (
      guild_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      PRIMARY KEY (guild_id, kind, target_id)
    );
    CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS history_guild_time ON history (guild_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS snapshots (
      message_id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT,
      author_id TEXT,
      author_tag TEXT,
      content TEXT,
      mention_source TEXT,
      attachments TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS snapshots_guild ON snapshots (guild_id, created_at);
    CREATE INDEX IF NOT EXISTS snapshots_created ON snapshots (created_at);
    CREATE TABLE IF NOT EXISTS invites (
      guild_id TEXT NOT NULL,
      code TEXT NOT NULL,
      uses INTEGER DEFAULT 0,
      inviter_id TEXT,
      PRIMARY KEY (guild_id, code)
    );
    CREATE TABLE IF NOT EXISTS pending_deliveries (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      event_key TEXT,
      payload TEXT NOT NULL,
      retry_at INTEGER DEFAULT 0,
      retries INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pending_deliveries_created ON pending_deliveries (created_at);
  `);

  // Existing databases predate `mention_source`, which keeps the raw mention
  // markup so a later delete can redact it under its own event flag.
  const snapshotColumns = db.prepare("PRAGMA table_info(snapshots)").all();
  if (!snapshotColumns.some((column) => column.name === "mention_source")) {
    db.exec("ALTER TABLE snapshots ADD COLUMN mention_source TEXT");
  }

  const ensureGuild = db.prepare(`
    INSERT INTO guilds (id, updated_at) VALUES (?, ?)
    ON CONFLICT(id) DO NOTHING
  `);
  const getGuild = db.prepare("SELECT * FROM guilds WHERE id = ?");
  const listGuilds = db.prepare("SELECT id FROM guilds");
  const GUILD_COLUMNS = new Set([
    "locale", "timezone", "default_channel", "webhook_id", "webhook_token",
    "ignore_bots", "ignore_webhooks", "ignore_self", "embed_show_ids",
    "embed_show_jump", "embed_compact", "embed_color_create", "embed_color_update",
    "embed_color_delete", "embed_footer", "store_history", "history_limit",
    "mention_on_delete", "mention_role", "extra_json",
  ]);

  function setGuild(id, patch) {
    ensureGuild.run(id, Date.now());
    const keys = Object.keys(patch).filter((k) => GUILD_COLUMNS.has(k));
    if (!keys.length) return getGuild.get(id);
    const sql = `UPDATE guilds SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`;
    db.prepare(sql).run(...keys.map((k) => patch[k]), Date.now(), id);
    return getGuild.get(id);
  }

  function extraOf(row) {
    try {
      return JSON.parse(row.extra_json || "{}");
    } catch {
      return {};
    }
  }

  function setExtra(id, extra) {
    return setGuild(id, { extra_json: JSON.stringify(extra) });
  }

  async function backupTo(destination) {
    if (!destination) throw new Error("backup destination is required");
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    await db.backup(destination);
    return destination;
  }

  const getRoute = db.prepare("SELECT * FROM event_routes WHERE guild_id = ? AND event_key = ?");
  const listRoutes = db.prepare("SELECT * FROM event_routes WHERE guild_id = ?");
  const upsertRoute = db.prepare(`
    INSERT INTO event_routes (guild_id, event_key, enabled, channel_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, event_key) DO UPDATE SET enabled = excluded.enabled, channel_id = excluded.channel_id
  `);

  function setRoute(guildId, eventKey, { enabled, channelId }) {
    const current = getRoute.get(guildId, eventKey);
    upsertRoute.run(
      guildId,
      eventKey,
      enabled == null ? (current?.enabled ?? 0) : enabled ? 1 : 0,
      channelId === undefined ? current?.channel_id ?? null : channelId,
    );
    return getRoute.get(guildId, eventKey);
  }

  function setGroup(guildId, group, { enabled, channelId }) {
    const tx = db.transaction(() => {
      // `member` is the onboarding group users expect to contain timeouts too,
      // even though the catalog keeps `guildMemberTimeout` under moderation.
      const events = EVENTS.filter((e) => e.group === group || (group === "member" && e.key === "guildMemberTimeout"));
      for (const event of events) {
        setRoute(guildId, event.key, { enabled, channelId });
      }
    });
    tx();
  }

  const addIgnore = db.prepare("INSERT OR IGNORE INTO ignores (guild_id, kind, target_id) VALUES (?, ?, ?)");
  const removeIgnore = db.prepare("DELETE FROM ignores WHERE guild_id = ? AND kind = ? AND target_id = ?");
  const listIgnores = db.prepare("SELECT * FROM ignores WHERE guild_id = ?");
  const clearRoutes = db.prepare("DELETE FROM event_routes WHERE guild_id = ?");
  const clearIgnores = db.prepare("DELETE FROM ignores WHERE guild_id = ?");

  function replaceConfig(guildId, { patch = {}, routes = [], ignores = [], extra = {} } = {}) {
    const run = db.transaction(() => {
      setGuild(guildId, patch);
      clearRoutes.run(guildId);
      clearIgnores.run(guildId);
      for (const route of routes) {
        setRoute(guildId, route.eventKey, { enabled: route.enabled, channelId: route.channelId });
      }
      for (const row of ignores) addIgnore.run(guildId, row.kind, row.targetId);
      setExtra(guildId, extra);
    });
    run();
    return getGuild.get(guildId);
  }


  const insertHistory = db.prepare("INSERT INTO history (guild_id, event_key, payload, created_at) VALUES (?, ?, ?, ?)");
  const listHistory = db.prepare("SELECT * FROM history WHERE guild_id = ? ORDER BY id DESC LIMIT ?");
  const listRecentHistoryFiltered = db.prepare(`
    SELECT * FROM history
    WHERE (? = '' OR guild_id = ?)
      AND created_at >= ?
      AND created_at <= ?
      AND (? = '' OR event_key = ?)
    ORDER BY id DESC LIMIT ?
  `);
  const listHistoryGuilds = db.prepare("SELECT DISTINCT guild_id FROM history");
  const countHistory = db.prepare("SELECT COUNT(*) AS n FROM history");
  const pruneAllHistory = db.prepare("DELETE FROM history WHERE created_at < ?");
  const pruneGuildHistory = db.prepare("DELETE FROM history WHERE guild_id = ? AND created_at < ?");
  const trimHistory = db.prepare(`
    DELETE FROM history WHERE guild_id = ? AND id NOT IN (
      SELECT id FROM history WHERE guild_id = ? ORDER BY id DESC LIMIT ?
    )
  `);

  function recentHistory(limit, guildId = "", { eventKey = "", since = 0, until = Date.now() + 1 } = {}) {
    return listRecentHistoryFiltered.all(guildId, guildId, since, until, eventKey, eventKey, limit);
  }

  function historyCount() {
    return countHistory.get().n;
  }

  function pruneHistory(cutoff, guildId = "") {
    const info = guildId
      ? pruneGuildHistory.run(guildId, cutoff)
      : pruneAllHistory.run(cutoff);
    return info.changes;
  }

  function pushHistory(guildId, eventKey, payload, limit) {
    insertHistory.run(guildId, eventKey, JSON.stringify(payload), Date.now());
    const cap = Number(limit) || 200;
    trimHistory.run(guildId, guildId, cap);
  }

  const upsertSnap = db.prepare(`
    INSERT INTO snapshots (message_id, guild_id, channel_id, author_id, author_tag, content, mention_source, attachments, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET content = excluded.content, mention_source = excluded.mention_source, attachments = excluded.attachments
  `);
  const getSnap = db.prepare("SELECT * FROM snapshots WHERE message_id = ?");
  const trimSnap = db.prepare(`
    DELETE FROM snapshots WHERE guild_id = ? AND message_id NOT IN (
      SELECT message_id FROM snapshots WHERE guild_id = ? ORDER BY created_at DESC LIMIT ?
    )
  `);
  // The created_at index lets this skip a full table scan; delete in chunks so
  // a large expiry does not hold the SQLite write lock for one long statement.
  const expireSnap = db.prepare(`
    DELETE FROM snapshots
    WHERE rowid IN (SELECT rowid FROM snapshots WHERE created_at < ? LIMIT ?)
  `);
  const SNAPSHOT_DELETE_CHUNK = 1000;
  function pruneSnapshots(ttlMs, now = Date.now()) {
    const ttl = Number(ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) return 0;
    // The snapshots table has no guild scope here: a TTL is a global retention
    // promise, and a guild without recent traffic must still lose old text.
    const cutoff = now - ttl;
    let removed = 0;
    for (;;) {
      const changes = expireSnap.run(cutoff, SNAPSHOT_DELETE_CHUNK).changes;
      removed += changes;
      if (changes < SNAPSHOT_DELETE_CHUNK) break;
    }
    return removed;
  }
  function putSnapshot(row, limit, ttlMs) {
    upsertSnap.run(row.message_id, row.guild_id, row.channel_id, row.author_id, row.author_tag, row.content, row.mention_source ?? null, row.attachments, row.created_at);
    trimSnap.run(row.guild_id, row.guild_id, limit || 2000);
    pruneSnapshots(ttlMs);
  }

  const queryHistory = db.prepare(`
    SELECT * FROM history WHERE guild_id = ?
      AND created_at >= ? AND created_at <= ?
      AND (? = '' OR event_key = ?)
    ORDER BY id DESC LIMIT ?
  `);

  const upsertInvite = db.prepare(`
    INSERT INTO invites (guild_id, code, uses, inviter_id) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, code) DO UPDATE SET
      uses = MAX(invites.uses, excluded.uses),
      inviter_id = COALESCE(excluded.inviter_id, invites.inviter_id)
  `);
  const listInvites = db.prepare("SELECT * FROM invites WHERE guild_id = ?");
  const deleteInvite = db.prepare("DELETE FROM invites WHERE guild_id = ? AND code = ?");

  // Queued deliveries that survived a graceful shutdown. The dispatcher owns
  // the payload shape; this layer only stores it verbatim and keeps the
  // scheduling columns queryable. Upserting by id makes repeated shutdowns
  // idempotent instead of duplicating rows.
  const upsertPending = db.prepare(`
    INSERT INTO pending_deliveries (id, guild_id, channel_id, event_key, payload, retry_at, retries, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      guild_id = excluded.guild_id,
      channel_id = excluded.channel_id,
      event_key = excluded.event_key,
      payload = excluded.payload,
      retry_at = excluded.retry_at,
      retries = excluded.retries
  `);
  const listPending = db.prepare("SELECT * FROM pending_deliveries ORDER BY created_at ASC, id ASC");
  const countPending = db.prepare("SELECT COUNT(*) AS n FROM pending_deliveries");
  const deletePending = db.prepare("DELETE FROM pending_deliveries WHERE id = ?");

  function savePendingDelivery(item) {
    const id = String(item?.id || "").trim();
    if (!id) throw new Error("pending delivery id is required");
    const payload = JSON.stringify({
      content: item.content ?? null,
      embeds: item.embeds || [],
      files: item.files || [],
      delivery: item.delivery ?? null,
      eventDelivery: item.eventDelivery ?? null,
      preferWebhook: Boolean(item.preferWebhook),
      sinksDone: Boolean(item.sinksDone),
      summary: item.summary ?? null,
      staff: Boolean(item.staff),
    });
    upsertPending.run(
      id,
      item.guildId,
      item.channelId,
      item.eventKey || null,
      payload,
      Number(item.retryAt) || 0,
      Number(item.retries) || 0,
      Number(item.createdAt) || Date.now(),
    );
    return id;
  }

  function listPendingDeliveries() {
    return listPending.all().map((row) => {
      let payload = {};
      try {
        payload = JSON.parse(row.payload || "{}");
      } catch {
        // A truncated payload must not stop startup; the dispatcher will log
        // and drop the item if it cannot be delivered.
        payload = {};
      }
      return {
        ...payload,
        id: row.id,
        guildId: row.guild_id,
        channelId: row.channel_id,
        eventKey: row.event_key,
        retryAt: row.retry_at || 0,
        retries: row.retries || 0,
        createdAt: row.created_at,
      };
    });
  }

  function deletePendingDelivery(id) {
    return deletePending.run(id).changes;
  }

  function pendingDeliveryCount() {
    return countPending.get().n;
  }

  return {
    raw: db,
    ensureGuild: (id) => {
      ensureGuild.run(id, Date.now());
      return getGuild.get(id);
    },
    getGuild,
    listGuilds,
    setGuild,
    extraOf,
    setExtra,
    getRoute,
    listRoutes,
    setRoute,
    setGroup,
    addIgnore,
    removeIgnore,
    listIgnores,
    replaceConfig,
    backupTo,
    pushHistory,
    listHistory,
    recentHistory,
    historyCount,
    listHistoryGuilds,
    pruneHistory,
    queryHistory,
    putSnapshot,
    pruneSnapshots,
    getSnap,
    upsertInvite,
    listInvites,
    deleteInvite,
    savePendingDelivery,
    listPendingDeliveries,
    deletePendingDelivery,
    pendingDeliveryCount,
  };
}

module.exports = { openDb };
