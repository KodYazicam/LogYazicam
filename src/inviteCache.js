// guildMemberAdd attributes a join by diffing each live invite's uses count
// against the rows cached here. Refresh the whole guild so invites created or
// deleted while the bot was offline are picked up on every ready/reconnect.
async function cacheInvites(guild, { db, log }) {
  try {
    const invites = await guild.invites.fetch();
    const live = new Set();
    for (const invite of invites.values()) {
      live.add(invite.code);
      db.upsertInvite.run(guild.id, invite.code, invite.uses || 0, invite.inviter?.id || null);
    }
    // A code that vanished from Discord (expired, exhausted, or deleted while
    // disconnected) must not stay behind: a stale row can win the uses diff.
    for (const row of db.listInvites.all(guild.id)) {
      if (!live.has(row.code)) db.deleteInvite.run(guild.id, row.code);
    }
  } catch {
    log?.debug?.("invite cache skipped", guild.id);
  }
}

async function refreshInviteCache(client, options) {
  await Promise.all([...client.guilds.cache.values()].map((guild) => cacheInvites(guild, options)));
}

module.exports = { cacheInvites, refreshInviteCache };
