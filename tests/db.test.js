const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { openDb } = require("../src/db");
const { mergeGuild, processConfig } = require("../src/config");

test("guild routes persist without process restart", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logyazicam-"));
  let db;
  try {
    db = openDb(path.join(dir, "t.sqlite"));
  } catch (error) {
    if (String(error.message).includes("Could not locate the bindings file")) {
      t.skip("better-sqlite3 native bindings are not built on this Node");
      return;
    }
    throw error;
  }
  assert.equal(db.raw.pragma("busy_timeout", { simple: true }), 5000);
  db.ensureGuild("g1");
  db.setRoute("g1", "messageDelete", { enabled: true, channelId: "c1" });
  const row = db.getRoute.get("g1", "messageDelete");
  assert.equal(row.enabled, 1);
  assert.equal(row.channel_id, "c1");
  db.setGroup("g1", "voice", { enabled: true, channelId: "c2" });
  db.setGroup("g1", "member", { enabled: true, channelId: "c3" });
  const routes = db.listRoutes.all("g1");
  assert.ok(routes.some((r) => r.event_key === "voiceJoin" && r.enabled === 1));
  assert.ok(routes.some((r) => r.event_key === "guildMemberTimeout" && r.enabled === 1 && r.channel_id === "c3"));
  db.addIgnore.run("g1", "user", "u1");
  assert.equal(db.listIgnores.all("g1").length, 1);
  db.pushHistory("g1", "messageDelete", { ok: true }, 2);
  db.pushHistory("g1", "messageDelete", { ok: 2 }, 2);
  db.pushHistory("g1", "messageDelete", { ok: 3 }, 2);
  assert.equal(db.listHistory.all("g1", 10).length, 2);
  const processCfg = processConfig({});
  const cfg = mergeGuild(processCfg, db.getGuild.get("g1"), db.listRoutes.all("g1"), db.listIgnores.all("g1"), {});
  assert.equal(cfg.events.messageDelete.on, true);
  assert.equal(cfg.events.messageDelete.channelId, "c1");
  db.raw.prepare("UPDATE guilds SET extra_json = ? WHERE id = ?").run("{not-json", "g1");
  assert.deepEqual(db.extraOf(db.getGuild.get("g1")), {});
  db.raw.close();
});

test("invite upserts are monotonic and scoped by guild", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logyazicam-invites-"));
  let db;
  try {
    db = openDb(path.join(dir, "invites.sqlite"));
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    if (String(error.message).includes("Could not locate the bindings file")) {
      t.skip("better-sqlite3 native bindings are not built on this Node");
      return;
    }
    throw error;
  }
  t.after(() => {
    db.raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  db.upsertInvite.run("g1", "code", 5, "creator1");
  // A replayed INVITE_CREATE must not lower the baseline or drop the inviter.
  db.upsertInvite.run("g1", "code", 2, null);
  assert.deepEqual(
    db.listInvites.all("g1").map((row) => [row.code, row.uses, row.inviter_id]),
    [["code", 5, "creator1"]],
  );

  db.upsertInvite.run("g1", "code", 6, "creator2");
  db.upsertInvite.run("g2", "code", 1, null);
  assert.deepEqual(
    db.listInvites.all("g1").map((row) => [row.code, row.uses, row.inviter_id]),
    [["code", 6, "creator2"]],
  );
  assert.deepEqual(
    db.listInvites.all("g2").map((row) => [row.code, row.uses, row.inviter_id]),
    [["code", 1, null]],
  );
});
