const DAY_MS = 86400000;
const MAX_DAYS = 3650;
// Snapshot text is deleted at rest, so even a long TTL gets swept at least
// hourly to keep the window between expiry and deletion bounded.
const MAX_SNAPSHOT_SWEEP_MS = 3600000;

function normalizeDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) return 0;
  return Math.min(Math.floor(days), MAX_DAYS);
}

function cutoffFor(days, now = Date.now()) {
  const normalized = normalizeDays(days);
  return normalized > 0 ? now - normalized * DAY_MS : null;
}

function guildDays(db, guildId, processCfg) {
  const row = db.getGuild.get(guildId);
  const extra = row ? db.extraOf(row) : {};
  if (extra.historyRetentionDays != null && extra.historyRetentionDays !== "") {
    return normalizeDays(extra.historyRetentionDays);
  }
  return normalizeDays(processCfg.historyRetentionDays);
}

function pruneGuild(db, guildId, processCfg, now = Date.now()) {
  const cutoff = cutoffFor(guildDays(db, guildId, processCfg), now);
  if (cutoff == null) return 0;
  return db.pruneHistory(cutoff, guildId);
}

function pruneAll(db, processCfg, now = Date.now()) {
  let deleted = 0;
  for (const row of db.listHistoryGuilds.all()) {
    deleted += pruneGuild(db, row.guild_id, processCfg, now);
  }
  return deleted;
}

function pruneSnapshots(db, processCfg, now = Date.now()) {
  if (typeof db.pruneSnapshots !== "function") return 0;
  return db.pruneSnapshots(processCfg.snapshotTtlMs, now);
}

function positiveMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function historyIntervalMs(processCfg) {
  return positiveMs(processCfg?.historyPruneMs);
}

function snapshotIntervalMs(processCfg) {
  const ttl = positiveMs(processCfg?.snapshotTtlMs);
  if (ttl === 0) return 0;
  // A sweep interval longer than the TTL would leave expired text in SQLite,
  // so cap it at the TTL and at one hour. If history pruning is also scheduled,
  // riding its (possibly shorter) cadence avoids a second, slower promise.
  const caps = [ttl, MAX_SNAPSHOT_SWEEP_MS];
  const historyMs = historyIntervalMs(processCfg);
  if (historyMs > 0) caps.push(historyMs);
  return Math.min(...caps);
}

module.exports = {
  DAY_MS,
  MAX_DAYS,
  MAX_SNAPSHOT_SWEEP_MS,
  normalizeDays,
  cutoffFor,
  guildDays,
  pruneGuild,
  pruneAll,
  pruneSnapshots,
  historyIntervalMs,
  snapshotIntervalMs,
};
