const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EmbedBuilder } = require("discord.js");
const { redactText, redactEmbeds, redactFiles, flagsFrom, eventRedactFlags } = require("../src/redact");

const BASE_FLAGS = {
  redactUrls: false,
  redactMentions: false,
  redactEmails: false,
  redactInvites: false,
};

const off = {
  url: false,
  mention: false,
  email: false,
  invite: false,
  "discord-token": false,
  "github-token": false,
  openai: false,
  anthropic: false,
  "aws-key": false,
  stripe: false,
  "slack-token": false,
};

const alwaysOn = {
  ...off,
  "discord-token": true,
  "github-token": true,
  openai: true,
  anthropic: true,
  "aws-key": true,
  stripe: true,
  "slack-token": true,
};

test("flagsFrom uses globals and per-guild overrides, including explicit false", () => {
  const defaults = flagsFrom(null, { ...BASE_FLAGS, redactUrls: true, redactEmails: true });
  assert.equal(defaults.url, true);
  assert.equal(defaults.email, true);
  assert.equal(defaults.mention, false);
  assert.equal(defaults.invite, false);
  for (const kind of ["discord-token", "github-token", "openai", "anthropic", "aws-key", "stripe", "slack-token"]) {
    assert.equal(defaults[kind], true, kind);
  }

  const overridden = flagsFrom(
    { extra: { redact: { url: false, mention: true, email: false, invite: true } } },
    { ...BASE_FLAGS, redactUrls: true, redactMentions: false, redactEmails: true },
  );
  assert.equal(overridden.url, false);
  assert.equal(overridden.mention, true);
  assert.equal(overridden.email, false);
  assert.equal(overridden.invite, true);
});

test("each optional redaction flag works independently", () => {
  const text = "see https://example.test/x, mail a.b+c@example.co.uk, invite discord.gg/abc, ping <@123>";

  const url = redactText(text, { ...off, url: true });
  assert.match(url, /\[url\]/);
  assert.doesNotMatch(url, /https:\/\/example\.test/);
  assert.match(url, /a\.b\+c@example\.co\.uk/);
  // Invite links follow url as well as invite.
  assert.match(url, /\[invite\]/);
  assert.match(url, /<@123>/);

  const email = redactText(text, { ...off, email: true });
  assert.match(email, /\[email\]/);
  assert.doesNotMatch(email, /a\.b\+c@example\.co\.uk/);
  assert.match(email, /https:\/\/example\.test\/x/);

  const mention = redactText(text, { ...off, mention: true });
  assert.match(mention, /\[mention\]/);
  assert.doesNotMatch(mention, /<@123>/);

  const invite = redactText(text, { ...off, invite: true });
  assert.match(invite, /\[invite\]/);
  assert.doesNotMatch(invite, /discord\.gg\/abc/);
});

test("mention redaction covers user, role, and channel mentions", () => {
  const text = "hi <@123> <@!456> <@&789> <#321>";
  assert.equal(
    redactText(text, { ...off, mention: true }),
    "hi [mention] [mention] [mention] [mention]",
  );
  assert.equal(redactText(text, off), text);
});

test("mention redaction can be skipped for bot-generated markup", () => {
  const flags = { ...off, mention: true };
  const metadata = "role <@&789> in <#321> for <@123>";
  assert.equal(redactText(metadata, flags, { mentions: false }), metadata);

  const embed = new EmbedBuilder()
    .setTitle("Role change")
    .setDescription("<#321>")
    .addFields({ name: "Roles", value: "<@&789>" });
  const [kept] = redactEmbeds([embed], flags, { mentions: false });
  const data = kept.toJSON();
  assert.equal(data.description, "<#321>");
  assert.equal(data.fields[0].value, "<@&789>");

  const [stripped] = redactEmbeds([embed], flags);
  assert.equal(stripped.toJSON().fields[0].value, "[mention]");
});

test("invite is redacted when either url or invite is enabled", () => {
  assert.equal(redactText("discord.gg/abc", { ...off, invite: true }), "[invite]");
  assert.equal(redactText("discord.gg/abc", { ...off, url: true }), "[invite]");
  assert.equal(redactText("discord.gg/abc", off), "discord.gg/abc");
});

test("no flags or empty input passes through unchanged", () => {
  const text = "https://example.test a@b.co discord.gg/x <@1>";
  assert.equal(redactText(text, off), text);
  assert.equal(redactText(null, off), null);
  assert.equal(redactText("", off), "");
  assert.equal(redactText("text", null), "text");
});

test("always strips token-like strings regardless of optional flags", () => {
  const discord = `${"a".repeat(24)}.${"b".repeat(6)}.${"c".repeat(27)}`;
  const github = `ghp_${"A".repeat(20)}`;
  const openaiProject = `sk-proj-${"a".repeat(20)}`;
  const openaiLegacy = `sk-${"B".repeat(32)}`;
  const anthropic = `sk-ant-${"c".repeat(20)}`;
  // Assembled at runtime so the repository carries no literal key ID.
  const aws = "AKIA" + "1234567890ABCDEF";
  const stripe = `sk_live_${"d".repeat(20)}`;
  const slack = "xoxb-1234567890abcdefgh";
  const out = redactText(
    `d ${discord} g ${github} o1 ${openaiProject} o2 ${openaiLegacy} a ${anthropic} w ${aws} s ${stripe} k ${slack}`,
    alwaysOn,
  );

  assert.doesNotMatch(out, /[a-c]{20,}/);
  assert.doesNotMatch(out, /ghp_/);
  assert.doesNotMatch(out, /sk-proj-/);
  assert.doesNotMatch(out, /sk-B{32}/);
  assert.doesNotMatch(out, /sk-ant-/);
  assert.doesNotMatch(out, /AKIA/);
  assert.doesNotMatch(out, /sk_live_/);
  assert.doesNotMatch(out, /xoxb-/);
  assert.match(out, /\[discord-token\]/);
  assert.match(out, /\[github-token\]/);
  assert.match(out, /\[openai\]/);
  assert.match(out, /\[anthropic\]/);
  assert.match(out, /\[aws-key\]/);
  assert.match(out, /\[stripe\]/);
  assert.match(out, /\[slack-token\]/);
});

test("always strips Slack app-level tokens (xapp-)", () => {
  // Assembled at runtime so the repository carries no literal token.
  const appLevel = ["xapp", "1", "A0123456789", "9876543210123", "a".repeat(64)].join("-");
  const out = redactText(`token ${appLevel} end`, alwaysOn);
  assert.equal(out, "token [slack-token] end");

  // Bot and user tokens keep working through the same pattern.
  const bot = "xoxb-1234567890abcdefgh";
  const user = "xoxp-1234567890abcdefgh";
  assert.equal(redactText(`a ${bot} b ${user} c`, alwaysOn), "a [slack-token] b [slack-token] c");

  // The bare prefix is prose, not a token.
  assert.equal(redactText("xapp- is a Slack prefix", alwaysOn), "xapp- is a Slack prefix");
});

test("always strips fine-grained GitHub PATs", () => {
  // github_pat_ + 22 chars + separator + 59 chars, the documented format.
  const fineGrained = `github_pat_${"A".repeat(22)}_${"b".repeat(59)}`;
  const out = redactText(`token ${fineGrained} end`, alwaysOn);
  assert.equal(out, "token [github-token] end");

  // Fine-grained PATs belong to the always-on set, not the optional flags.
  assert.equal(redactText(fineGrained, off), fineGrained);
  // A prose mention or a short fragment is not a credential.
  assert.equal(redactText("github_pat_short", alwaysOn), "github_pat_short");
});

test("always strips temporary AWS access key IDs", () => {
  // AKIA is the long-term IAM prefix; ASIA is the STS temporary prefix.
  // Assembled at runtime so the repository carries no literal key ID.
  const temporary = "ASIA" + "1234567890ABCDEF";
  const out = redactText(`key ${temporary} end`, alwaysOn);
  assert.equal(out, "key [aws-key] end");

  // AWS keys belong to the always-on set, not the optional flags.
  assert.equal(redactText(temporary, off), temporary);
  // A bare prefix or a short fragment is not a key.
  assert.equal(redactText("ASIA and ASIAABC are words", alwaysOn), "ASIA and ASIAABC are words");
});

test("always strips Discord MFA user tokens", () => {
  // Accounts with 2FA enabled receive `mfa.<84 characters>` instead of the
  // classic three-part token shape. Assembled at runtime so the repository
  // carries no literal token.
  const body = "A".repeat(84);
  const mfa = `mfa.${body}`;
  assert.equal(redactText(mfa, alwaysOn), "[discord-token]");
  assert.equal(redactText(`token ${mfa} end`, alwaysOn), "token [discord-token] end");

  // Base64url bodies can end in `-` or `_`; a word boundary would miss `-`.
  for (const last of ["-", "_"]) {
    const token = `mfa.${"A".repeat(83)}${last}`;
    assert.equal(redactText(`token ${token} end`, alwaysOn), "token [discord-token] end", last);
  }

  // Longer bodies fail closed rather than leaking on a length drift.
  const long = `mfa.${"A".repeat(85)}`;
  assert.equal(redactText(`token ${long} end`, alwaysOn), "token [discord-token] end");

  // Glued to an identifier prefix: match the token even without a boundary.
  assert.equal(redactText(`x_${mfa}`, alwaysOn), "x_[discord-token]");

  // The classic three-part token still redacts alongside the MFA shape.
  const classic = `${"a".repeat(24)}.${"b".repeat(6)}.${"c".repeat(27)}`;
  assert.equal(
    redactText(`classic ${classic} mfa ${mfa}`, alwaysOn),
    "classic [discord-token] mfa [discord-token]",
  );

  // Discord tokens belong to the always-on set, not the optional flags.
  assert.equal(redactText(mfa, off), mfa);
  // A bare prefix or a short fragment is not a credential.
  assert.equal(redactText("mfa. is only a prefix", alwaysOn), "mfa. is only a prefix");
  assert.equal(
    redactText(`mfa.${"A".repeat(83)}`, alwaysOn),
    `mfa.${"A".repeat(83)}`,
  );
});

test("ordinary text is not changed by always-on token patterns", () => {
  const text = "Deploy at 10:30; ask @ops about sk-learn and AKIA is not a key here.";
  assert.equal(redactText(text, alwaysOn), text);
});

test("redactEmbeds redacts title, description, and fields without mutating the source", () => {
  const source = new EmbedBuilder()
    .setTitle(`token ghp_${"A".repeat(20)}`)
    .setDescription("mail a@b.co and see https://example.test/x")
    .addFields({ name: "ping", value: "<@123>" });
  const before = source.toJSON();

  const flags = { ...alwaysOn, url: true, email: true, mention: true };
  const result = redactEmbeds([source], flags);

  assert.equal(result.length, 1);
  assert.ok(result[0] instanceof EmbedBuilder);
  const json = result[0].toJSON();
  assert.match(json.title, /\[github-token\]/);
  assert.match(json.description, /\[email\]/);
  assert.match(json.description, /\[url\]/);
  assert.match(json.fields[0].value, /\[mention\]/);
  assert.deepEqual(source.toJSON(), before);
});

test("redactEmbeds passes through empty lists and missing flags", () => {
  const embeds = [new EmbedBuilder().setDescription("a@b.co")];
  const empty = [];
  assert.equal(redactEmbeds(empty, alwaysOn), empty);
  assert.equal(redactEmbeds(embeds, null), embeds);
  assert.notEqual(redactEmbeds(embeds, alwaysOn), embeds);
});

test("redactEmbeds returns the original embed when rebuilding fails", () => {
  const embed = { title: "bad timestamp", timestamp: "not-a-date" };
  const result = redactEmbeds([embed], { ...off, url: true });
  assert.equal(result[0], embed);
});

test("eventRedactFlags overrides only optional per-event flags", () => {
  const base = { ...alwaysOn, url: true, email: false };
  const cfg = {
    eventRedact: {
      messageDelete: {
        url: false,
        email: true,
        invite: "true",
        "discord-token": false,
        unknown: true,
      },
    },
  };

  const flags = eventRedactFlags(cfg, "messageDelete", base);
  assert.equal(flags.url, false);
  assert.equal(flags.email, true);
  assert.equal(flags.invite, false);
  assert.equal(flags["discord-token"], true);
  assert.equal(flags.unknown, undefined);
  assert.equal(base.url, true);
  assert.deepEqual(eventRedactFlags({}, "messageDelete", base), base);
});

test("redactFiles rewrites text attachments and passes binary files through", () => {
  const { AttachmentBuilder } = require("discord.js");
  const token = "________________________.______.___________________________";
  const textFile = new AttachmentBuilder(Buffer.from(`token ${token}`, "utf8"), { name: "message-m1.txt" });
  const png = new AttachmentBuilder(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { name: "image.png" });

  const out = redactFiles([textFile, png], alwaysOn);
  assert.notEqual(out[0], textFile);
  assert.equal(out[0].name, "message-m1.txt");
  const redacted = out[0].attachment.toString("utf8");
  assert.match(redacted, /\[discord-token\]/);
  assert.ok(!redacted.includes(token));
  assert.equal(out[1], png);

  assert.deepEqual(redactFiles([], alwaysOn), []);
  assert.equal(redactFiles(undefined, alwaysOn), undefined);
  const files = [textFile];
  assert.equal(redactFiles(files, null), files);
  const clean = new AttachmentBuilder(Buffer.from("nothing secret", "utf8"), { name: "message-m2.txt" });
  assert.equal(redactFiles([clean], alwaysOn)[0], clean);
});
