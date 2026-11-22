const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  code,
  truncate,
  userTag,
  channelTag,
  diff,
  when,
  audit,
  inQuietHours,
  hasConfigPermission,
  buildEmbed,
  embedToPlain,
} = require("../src/util");

// Unpaired high or low surrogate: invalid JSON and rejected by Discord.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("code and truncate handle null, backticks, and long values", () => {
  assert.equal(code("a`b"), "`a'b`");
  assert.equal(code(null), "`—`");
  assert.equal(truncate(null), "—");
  assert.equal(truncate("abcdef", 5), "abcd…");
  assert.equal(truncate("abcde", 5), "abcde");
});

test("truncate stays within the UTF-16 limit at every boundary", () => {
  const exact = "x".repeat(256);
  assert.equal(truncate(exact, 256), exact);

  const plusOne = truncate("x".repeat(257), 256);
  assert.equal(plusOne.length, 256);
  assert.equal(plusOne, `${"x".repeat(255)}…`);

  // 254 ASCII + emoji (2 units) + y: cutting at 255 would split the pair.
  const boundary = truncate(`${"x".repeat(254)}😀y`, 256);
  assert.equal(boundary, `${"x".repeat(254)}…`);
  assert.ok(boundary.length <= 256);
  assert.ok(!LONE_SURROGATE.test(boundary));

  const multiple = truncate(`${"y".repeat(250)}😀😀😀z`, 256);
  assert.equal(multiple, `${"y".repeat(250)}😀😀…`);
  assert.ok(multiple.length <= 256);
  assert.ok(!LONE_SURROGATE.test(multiple));

  // Degenerate caps must still return a bounded string.
  assert.equal(truncate("😀", 1), "…");
  assert.equal(truncate("ab", 0), "");
});

test("embedToPlain truncates without splitting an emoji at the boundary", () => {
  const title = `${"x".repeat(1896)}😀y`;
  const text = embedToPlain({ title });
  assert.ok(text.length <= 1900);
  assert.ok(text.endsWith("…"));
  assert.ok(!LONE_SURROGATE.test(text));
});

test("userTag, channelTag, and diff normalize missing and changed values", () => {
  assert.equal(userTag(null), "—");
  assert.equal(userTag({ username: "tester", id: "u1" }), "tester (u1)");
  assert.equal(channelTag(null), "—");
  assert.equal(channelTag({ id: "c1", toString: () => "#general" }), "#general (`c1`)");
  assert.equal(diff({ a: 1 }, { a: 1 }), "—");
  assert.match(diff({ a: 1 }, { a: 2 }), /\*\*a:\*\* 1 → 2/);
});

test("when formats in the guild timezone and falls back to ISO", () => {
  assert.match(when(new Date("2026-01-01T12:00:00Z"), "Europe/Istanbul"), /2026/);
  assert.equal(when(new Date("2026-01-01T12:00:00Z"), "Not/AZone"), "2026-01-01T12:00:00.000Z");
});

test("audit returns null when the audit-log fetch fails", async () => {
  const guild = {
    fetchAuditLogs: async () => {
      throw new Error("missing permissions");
    },
  };
  assert.equal(await audit(guild, 1, "u1", 60000), null);
});

test("quiet hours use the UTC fallback for an invalid timezone", () => {
  const cfg = {
    quietStart: "22:00",
    quietEnd: "06:00",
    timezone: "Bad/Zone",
    quietDays: ["thu"],
  };
  assert.equal(inQuietHours(cfg, new Date("2026-01-01T23:00:00Z")), true);
  assert.equal(inQuietHours(cfg, new Date("2026-01-02T23:00:00Z")), false);
});

test("hasConfigPermission rejects missing and non-function permission objects", () => {
  assert.equal(hasConfigPermission(null, {}), false);
  assert.equal(hasConfigPermission({}, {}), false);
  assert.equal(
    hasConfigPermission({ has: (name) => name === "Administrator" }, { configPermission: "Administrator" }),
    true,
  );
  assert.equal(hasConfigPermission({ has: () => true }, {}), true);
});

function embedCfg(hiddenFields = {}) {
  return {
    locale: "en",
    colors: { create: 0xffffff, update: 0xffffff, delete: 0xffffff, voice: 0xffffff, member: 0xffffff, mod: 0xffffff, info: 0xffffff },
    showTimestamp: false,
    showCredit: false,
    embedCompact: false,
    descMax: 4000,
    fieldMax: 1024,
    footerMax: 2048,
    extra: {},
    hiddenFields,
  };
}

function embeddedFieldNames(hiddenFields) {
  return buildEmbed(embedCfg(hiddenFields), "messageDelete", [
    ["field.id", "123"],
    ["field.jump", "https://discord.com/channels/1/2/3"],
    ["field.author", "tester"],
  ]).data.fields.map((field) => field.name);
}

test("hiddenFields wildcard and event list are combined", () => {
  assert.deepEqual(
    embeddedFieldNames({ "*": ["id"], messageDelete: ["jump"] }),
    ["Author"],
  );
});

test("an empty event-specific hiddenFields list does not disable the wildcard", () => {
  assert.deepEqual(
    embeddedFieldNames({ "*": ["id"], messageDelete: [] }),
    ["Jump", "Author"],
  );
});

test("a scalar wildcard hiddenFields value still hides the field", () => {
  assert.deepEqual(embeddedFieldNames({ "*": "id" }), ["Jump", "Author"]);
});

test("a scalar event-specific hiddenFields value still hides the field", () => {
  assert.deepEqual(embeddedFieldNames({ messageDelete: "jump" }), ["ID", "Author"]);
});

test("scalar wildcard and event-specific hiddenFields values union", () => {
  assert.deepEqual(
    embeddedFieldNames({ "*": "id", messageDelete: "jump" }),
    ["Author"],
  );
});

test("missing, null, and empty hiddenFields hide nothing", () => {
  assert.deepEqual(embeddedFieldNames(undefined), ["ID", "Jump", "Author"]);
  assert.deepEqual(embeddedFieldNames(null), ["ID", "Jump", "Author"]);
  assert.deepEqual(embeddedFieldNames({ "*": null, messageDelete: null }), ["ID", "Jump", "Author"]);
  assert.deepEqual(embeddedFieldNames({ "*": [], messageDelete: [] }), ["ID", "Jump", "Author"]);
});

test("non-string malformed hiddenFields fails closed instead of leaking fields", () => {
  assert.throws(
    () => embeddedFieldNames({ "*": { id: true } }),
    /hiddenFields\["\*"\] must be an array of field names/,
  );
  assert.throws(
    () => embeddedFieldNames({ messageDelete: 1 }),
    /hiddenFields\["messageDelete"\] must be an array of field names/,
  );
  assert.throws(
    () => embeddedFieldNames({ messageDelete: true }),
    /hiddenFields\["messageDelete"\] must be an array of field names/,
  );
});
