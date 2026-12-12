const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ChannelType } = require("discord.js");
const {
  parsePrefix,
  fakeInteraction,
  canPrefix,
  PrefixOptionError,
} = require("../src/prefix");

const CHANNEL_ID = "123456789012345678";
const ROLE_ID = "234567890123456789";

test("parsePrefix requires prefix + log", () => {
  assert.equal(parsePrefix("hello", "!"), null);
  assert.deepEqual(parsePrefix("!log status", "!"), ["status"]);
  assert.deepEqual(parsePrefix("!log event on key:messageDelete", "!"), [
    "event",
    "on",
    "key:messageDelete",
  ]);
  assert.equal(parsePrefix("!help", "!"), null);
  assert.deepEqual(parsePrefix("?audit status", "?", "audit"), ["status"]);
  assert.equal(parsePrefix("!log status", "!", "audit"), null);
});

test("parsePrefix keeps quoted option values together", () => {
  assert.deepEqual(
    parsePrefix('!log mention role:"@Server Admin"', "!"),
    ["mention", "role:@Server Admin"],
  );
  assert.deepEqual(
    parsePrefix("!log set name:footer value:'Built by Ops'", "!"),
    ["set", "name:footer", "value:Built by Ops"],
  );
  assert.deepEqual(
    parsePrefix('!log set name:footer value:"say \\"hi\\""', "!"),
    ["set", "name:footer", 'value:say "hi"'],
  );
});

function message(overrides = {}) {
  return {
    guild: { channels: { cache: new Map() }, roles: { cache: new Map() } },
    guildId: "g1",
    channel: { id: "c1" },
    author: { id: "u1" },
    member: { permissions: { has: () => false } },
    reply: (payload) => payload,
    ...overrides,
  };
}

function fake(tokens, overrides = {}) {
  return fakeInteraction(message(overrides), tokens);
}

test("prefix integer options reject fractional, infinite, and empty values", () => {
  for (const value of ["2.5", "abc", "Infinity", ""]) {
    assert.equal(fake([`limit:${value}`]).options.getInteger("limit"), null, value);
  }
  assert.equal(fake(["limit:50"]).options.getInteger("limit"), 50);
  assert.equal(fake(["limit:-5"]).options.getInteger("limit"), -5);
});

test("prefix options work after the subcommand and keep positional tokens", () => {
  const set = fake(["set", "name:quiet_days", "value:mon,tue"]);
  assert.equal(set.options.getSubcommand(), "set");
  assert.equal(set.options.getString("name"), "quiet_days");
  assert.equal(set.options.getString("value"), "mon,tue");

  const group = fake(["group", "on", "name:voice", `channel:#${CHANNEL_ID}`]);
  assert.equal(group.options.getSubcommandGroup(), "group");
  assert.equal(group.options.getSubcommand(), "on");
  assert.equal(group.options.getString("name"), "voice");
  assert.equal(group.options.getChannel("channel").id, CHANNEL_ID);

  const event = fake(["event", "on", "key:messageDelete", `channel:#${CHANNEL_ID}`]);
  assert.equal(event.options.getSubcommandGroup(), "event");
  assert.equal(event.options.getSubcommand(), "on");
  assert.equal(event.options.getString("key"), "messageDelete");
  assert.equal(event.options.getChannel("channel").id, CHANNEL_ID);
});

test("prefix URL values are not mistaken for new options", () => {
  const url = fake(["set", "name:webhook_avatar", "value:https://example.com/a.png"]);
  assert.equal(url.options.getString("name"), "webhook_avatar");
  assert.equal(url.options.getString("value"), "https://example.com/a.png");
});

test("prefix import resolves a pasted Discord CDN attachment URL", () => {
  const attachment = fake([
    "import",
    "file:https://cdn.discordapp.com/attachments/1/2/config.json?x=1",
  ]).options.getAttachment("file");
  assert.deepEqual(attachment, {
    url: "https://cdn.discordapp.com/attachments/1/2/config.json?x=1",
    name: "config.json",
    size: 0,
  });
  assert.equal(fake(["import"]).options.getAttachment("file"), null);
  assert.equal(
    fake(["import", "file:https://cdn.discordapp.com/attachments/1/2/a%20b.json"])
      .options.getAttachment("file").name,
    "a b.json",
  );
  assert.equal(fake(["import", "file:https://example.com/config.json"]).options.getAttachment("file"), null);
  assert.equal(fake(["import", "file:http://cdn.discordapp.com/config.json"]).options.getAttachment("file"), null);
});

test("canPrefix allows owners and configured permissions but denies others", () => {
  assert.equal(canPrefix({ author: { id: "owner1" } }, { owners: ["owner1"] }), true);
  assert.equal(
    canPrefix(
      { author: { id: "u1" }, member: { permissions: { has: (name) => name === "ManageGuild" } } },
      { owners: [], configPermission: "ManageGuild" },
    ),
    true,
  );
  assert.equal(
    canPrefix(
      { author: { id: "u1" }, member: { permissions: { has: (name) => name === "Administrator" } } },
      { owners: [], configPermission: "Administrator" },
    ),
    true,
  );
  assert.equal(
    canPrefix(
      { author: { id: "u1" }, member: { permissions: { has: () => false } } },
      { owners: [] },
    ),
    false,
  );
  assert.equal(canPrefix({ author: { id: "u1" } }, { owners: [] }), false);
});

test("fakeInteraction defaults to status and exposes message context", () => {
  const source = message({
    member: { permissions: { has: () => true } },
  });
  const interaction = fakeInteraction(source, []);

  assert.equal(interaction.options.getSubcommand(), "status");
  assert.equal(interaction.options.getSubcommandGroup(), null);
  assert.equal(interaction.guild, source.guild);
  assert.equal(interaction.guildId, "g1");
  assert.equal(interaction.channel, source.channel);
  assert.equal(interaction.user, source.author);
  assert.equal(interaction.member, source.member);
  assert.equal(interaction.memberPermissions, source.member.permissions);
  assert.equal(interaction.inGuild(), true);
  assert.equal(interaction.isChatInputCommand(), true);
  assert.equal(interaction.commandName, "log");
  assert.equal(fake(["event"]).options.getSubcommand(), "event");
  assert.equal(fake(["event"]).options.getSubcommandGroup(), null);
});

test("prefix required options consume positional tokens and reject flags", () => {
  const positional = fake(["set", "quiet_days", "mon,tue"]);
  assert.equal(positional.options.getSubcommand(), "set");
  assert.equal(positional.options.getString("name", true), "quiet_days");
  assert.equal(positional.options.getString("value", true), "mon,tue");

  const flagged = fake(["set", "-x"]);
  assert.equal(flagged.options.getString("name", true), null);
  assert.equal(flagged.options.getString("value"), null);
});

test("prefix booleans, channels, and roles resolve from options or caches", () => {
  const enabled = fake(["set", "enabled:YES", "disabled:off"]);
  assert.equal(enabled.options.getBoolean("enabled"), true);
  assert.equal(enabled.options.getBoolean("disabled"), false);
  assert.equal(enabled.options.getBoolean("missing"), null);

  const channel = { id: CHANNEL_ID, toString: () => `<#${CHANNEL_ID}>` };
  const role = { id: ROLE_ID, name: "Role" };
  const source = message({
    guild: {
      channels: { cache: new Map([[CHANNEL_ID, channel]]) },
      roles: { cache: new Map([[ROLE_ID, role]]) },
    },
  });
  const cached = fakeInteraction(source, [
    "set",
    `channel:<#${CHANNEL_ID}>`,
    `role:<@&${ROLE_ID}>`,
  ]);
  assert.equal(cached.options.getChannel("channel"), channel);
  assert.equal(cached.options.getRole("role"), role);

  // Raw snowflakes that are not cached yet still reach the command handler.
  const fallbackChannel = fake(["set", `channel:#${CHANNEL_ID}`]).options.getChannel("channel");
  assert.equal(fallbackChannel.id, CHANNEL_ID);
  assert.equal(fallbackChannel.toString(), `<#${CHANNEL_ID}>`);
  assert.equal(fake(["set", `role:${ROLE_ID}`]).options.getRole("role").id, ROLE_ID);
  assert.equal(fake(["set", "channel:"]).options.getChannel("channel"), null);
  assert.equal(fake(["set"]).options.getRole("role"), null);
});

test("prefix channel and role names resolve from the guild cache", () => {
  const channel = { id: "c1", name: "logs", type: ChannelType.GuildText };
  const role = { id: "r1", name: "R&D" };
  const source = message({
    guild: {
      channels: { cache: new Map([["c1", channel]]) },
      roles: { cache: new Map([["r1", role]]) },
    },
  });

  const event = fakeInteraction(source, [
    "event",
    "on",
    "key:messageDelete",
    "channel:#logs",
  ]);
  assert.equal(event.options.getChannel("channel"), channel);

  const plain = fakeInteraction(source, ["channel", "set", "channel:logs"]);
  assert.equal(plain.options.getChannel("channel"), channel);

  const upper = fakeInteraction(source, ["event", "on", "channel:#LOGS"]);
  assert.equal(upper.options.getChannel("channel"), channel);

  const mentioned = fakeInteraction(source, ["mention", "role:@R&D"]);
  assert.equal(mentioned.options.getRole("role"), role);
  const bare = fakeInteraction(source, ["mention", "role:R&D"]);
  assert.equal(bare.options.getRole("role"), role);

  // Unknown names are rejected instead of being stored as synthetic ids.
  assert.throws(
    () => fakeInteraction(source, ["set", "channel:#missing"]).options.getChannel("channel"),
    PrefixOptionError,
  );
});

test("prefix multi-word role names resolve fully", () => {
  const admin = { id: "r-admin", name: "Server Admin" };
  const team = { id: "r-team", name: "R&D Team" };
  const source = message({
    guild: {
      channels: { cache: new Map() },
      roles: { cache: new Map([[admin.id, admin], [team.id, team]]) },
    },
  });

  const unquoted = fakeInteraction(source, parsePrefix("!log mention role:@Server Admin", "!"));
  assert.equal(unquoted.options.getRole("role"), admin);

  const quoted = fakeInteraction(
    source,
    parsePrefix('!log mention role:"@Server Admin"', "!"),
  );
  assert.equal(quoted.options.getRole("role"), admin);

  const ampersand = fakeInteraction(source, parsePrefix("!log mention role:@R&D Team", "!"));
  assert.equal(ampersand.options.getRole("role"), team);
});

test("prefix channel names prefer text channels over categories and forums", () => {
  const category = { id: "cat", name: "logs", type: ChannelType.GuildCategory };
  const forum = { id: "forum", name: "logs", type: ChannelType.GuildForum };
  const text = { id: "text", name: "logs", type: ChannelType.GuildText };

  for (const entries of [
    [["cat", category], ["forum", forum], ["text", text]],
    [["text", text], ["forum", forum], ["cat", category]],
  ]) {
    const source = message({
      guild: {
        channels: { cache: new Map(entries) },
        roles: { cache: new Map() },
      },
    });
    assert.equal(
      fakeInteraction(source, ["event", "on", "channel:#logs"]).options.getChannel("channel"),
      text,
    );
  }
});

test("prefix name matching folds Turkish dotted I", () => {
  const role = { id: "r-tr", name: "İçerik" };
  const source = message({
    guild: {
      channels: { cache: new Map() },
      roles: { cache: new Map([["r-tr", role]]) },
    },
  });

  for (const token of ["@İçerik", "@içerik", "içerik", "@İÇERİK"]) {
    assert.equal(
      fakeInteraction(source, ["mention", `role:${token}`]).options.getRole("role"),
      role,
      token,
    );
  }
});

test("prefix numeric-looking channel names resolve as names before ids", () => {
  const numeric = "123456789012345678";
  const channel = { id: "c-numeric", name: numeric, type: ChannelType.GuildText };
  const source = message({
    guild: {
      channels: { cache: new Map([["c-numeric", channel]]) },
      roles: { cache: new Map() },
    },
  });

  assert.equal(
    fakeInteraction(source, ["event", "on", `channel:${numeric}`]).options.getChannel("channel"),
    channel,
  );
  assert.equal(
    fakeInteraction(source, ["event", "on", `channel:#${numeric}`]).options.getChannel("channel"),
    channel,
  );
});

test("prefix unknown names throw instead of storing synthetic ids", () => {
  const source = message();

  assert.throws(
    () => fakeInteraction(source, ["event", "on", "channel:#log"]).options.getChannel("channel"),
    (error) => error instanceof PrefixOptionError
      && error.code === "PREFIX_INVALID_OPTION"
      && error.kind === "channel"
      && error.option === "channel",
  );
  assert.throws(
    () => fakeInteraction(source, ["mention", "role:@Nope"]).options.getRole("role"),
    (error) => error instanceof PrefixOptionError && error.kind === "role",
  );
  assert.throws(
    () => fakeInteraction(source, ["set", "channel:<#log>"]).options.getChannel("channel"),
    PrefixOptionError,
  );
});

test("prefix role mentions accept <@&id>, <@!id>, and <@id>", () => {
  const role = { id: ROLE_ID, name: "Role" };
  const source = message({
    guild: {
      channels: { cache: new Map() },
      roles: { cache: new Map([[ROLE_ID, role]]) },
    },
  });

  for (const token of [`<@&${ROLE_ID}>`, `<@!${ROLE_ID}>`, `<@${ROLE_ID}>`]) {
    assert.equal(
      fakeInteraction(source, ["mention", `role:${token}`]).options.getRole("role"),
      role,
      token,
    );
  }
});

test("prefix raw snowflakes resolve without a cache entry", () => {
  const source = message();

  const mentioned = fakeInteraction(
    source,
    ["set", `channel:<#${CHANNEL_ID}>`],
  ).options.getChannel("channel");
  assert.equal(mentioned.id, CHANNEL_ID);
  assert.equal(mentioned.toString(), `<#${CHANNEL_ID}>`);

  const rawChannel = fakeInteraction(
    source,
    ["set", `channel:${CHANNEL_ID}`],
  ).options.getChannel("channel");
  assert.equal(rawChannel.id, CHANNEL_ID);

  const rawRole = fakeInteraction(
    source,
    ["mention", `role:${ROLE_ID}`],
  ).options.getRole("role");
  assert.equal(rawRole.id, ROLE_ID);
});

test("prefix stripping is consistent for names and misses", () => {
  const channel = { id: "c1", name: "logs", type: ChannelType.GuildText };
  const role = { id: "r-at", name: "@R&D" };
  const source = message({
    guild: {
      channels: { cache: new Map([["c1", channel]]) },
      roles: { cache: new Map([["r-at", role]]) },
    },
  });

  assert.equal(
    fakeInteraction(source, ["event", "on", "channel:##logs"]).options.getChannel("channel"),
    channel,
  );
  assert.throws(
    () => fakeInteraction(source, ["event", "on", "channel:##missing"]).options.getChannel("channel"),
    /Unknown channel/,
  );
  // The exact name is tried before stripping, so a role literally named @R&D
  // remains targetable.
  assert.equal(
    fakeInteraction(source, ["mention", "role:@R&D"]).options.getRole("role"),
    role,
  );
});

test("prefix reply passes content, files, and no replied-user mention", () => {
  const replies = [];
  const source = message({
    reply: (payload) => {
      replies.push(payload);
      return "sent";
    },
  });
  const interaction = fakeInteraction(source, [], "audit");

  assert.equal(interaction.commandName, "audit");
  assert.equal(interaction.reply("plain"), "sent");
  interaction.reply({ content: "embed", files: [{ name: "f.txt" }] });

  assert.deepEqual(replies[0], {
    content: "plain",
    files: undefined,
    allowedMentions: { repliedUser: false },
  });
  assert.deepEqual(replies[1], {
    content: "embed",
    files: [{ name: "f.txt" }],
    allowedMentions: { repliedUser: false },
  });
});
