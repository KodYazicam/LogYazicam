const { test } = require("node:test");
const assert = require("node:assert/strict");
const { cacheInvites, refreshInviteCache } = require("../src/inviteCache");

const rowKey = (guildId, code) => `${guildId}\u0000${code}`;

function fakeDb(rows = []) {
  const store = new Map(rows.map((row) => [rowKey(row.guild_id, row.code), { ...row }]));
  const upserts = [];
  const deletes = [];
  return {
    store,
    upserts,
    deletes,
    db: {
      listInvites: {
        all: (guildId) => [...store.values()].filter((row) => row.guild_id === guildId),
      },
      upsertInvite: {
        run: (guildId, code, uses, inviterId) => {
          upserts.push([guildId, code, uses, inviterId]);
          store.set(rowKey(guildId, code), {
            guild_id: guildId, code, uses, inviter_id: inviterId,
          });
        },
      },
      deleteInvite: {
        run: (guildId, code) => {
          deletes.push([guildId, code]);
          store.delete(rowKey(guildId, code));
        },
      },
    },
  };
}

function fakeGuild(id, invites, fetchError = null) {
  return {
    id,
    invites: {
      fetch: async () => {
        if (fetchError) throw fetchError;
        return new Map(invites.map((invite) => [invite.code, invite]));
      },
    },
  };
}

const rowsOf = (store, guildId) => [...store.values()]
  .filter((row) => row.guild_id === guildId)
  .map((row) => [row.code, row.uses, row.inviter_id])
  .sort();

test("invite cache refresh is idempotent, prunes stale codes, and stays per guild", async () => {
  const { db, store, upserts, deletes } = fakeDb([
    { guild_id: "g1", code: "live", uses: 0, inviter_id: "u1" },
    { guild_id: "g1", code: "stale", uses: 3, inviter_id: null },
    { guild_id: "g2", code: "live", uses: 7, inviter_id: "u2" },
    { guild_id: "g2", code: "other", uses: 1, inviter_id: null },
  ]);
  const guilds = [
    fakeGuild("g1", [{ code: "live", uses: 2, inviter: { id: "u1" } }]),
    fakeGuild("g2", [
      { code: "live", uses: 7, inviter: { id: "u2" } },
      { code: "new", uses: undefined },
    ]),
  ];

  await refreshInviteCache({ guilds: { cache: new Map(guilds.map((guild) => [guild.id, guild])) } }, { db });

  assert.deepEqual(rowsOf(store, "g1"), [["live", 2, "u1"]]);
  assert.deepEqual(rowsOf(store, "g2"), [["live", 7, "u2"], ["new", 0, null]]);
  assert.deepEqual(deletes, [["g1", "stale"], ["g2", "other"]]);
  assert.deepEqual(upserts, [
    ["g1", "live", 2, "u1"],
    ["g2", "live", 7, "u2"],
    ["g2", "new", 0, null],
  ]);

  // A second refresh after a resume must not delete or duplicate anything.
  const before = JSON.stringify([...store.entries()].sort());
  await refreshInviteCache({ guilds: { cache: new Map(guilds.map((guild) => [guild.id, guild])) } }, { db });
  assert.equal(JSON.stringify([...store.entries()].sort()), before);
  assert.equal(deletes.length, 2);
});

test("a failed invite fetch leaves the cache untouched and is logged", async () => {
  const { db, store, deletes } = fakeDb([
    { guild_id: "g1", code: "kept", uses: 4, inviter_id: "u1" },
  ]);
  const debug = [];
  const guild = fakeGuild("g1", [], new Error("missing permissions"));

  await cacheInvites(guild, { db, log: { debug: (...args) => debug.push(args) } });

  assert.deepEqual(rowsOf(store, "g1"), [["kept", 4, "u1"]]);
  assert.deepEqual(deletes, []);
  assert.deepEqual(debug, [["invite cache skipped", "g1"]]);
});
