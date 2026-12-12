const { AuditLogEvent, AttachmentBuilder } = require("discord.js");
const { buildEmbed, userTag, channelTag, truncate, diff, audit, code } = require("./util");
const { t } = require("./locales");
const { flagsFrom, eventRedactFlags, redactText } = require("./redact");

// `cleanContent` has already resolved <@id>, <@&id> and <#id> to readable
// names, so mention redaction has nothing left to strip. Read the raw content
// only when the mention flag is on; otherwise keep the readable form.
function messageSource(message, flags) {
  if (!message) return "";
  const clean = message.cleanContent || message.content || "";
  if (!flags?.mention) return clean;
  return message.content || clean;
}

function messageContent(message, flags) {
  if (!message) return "";
  return redactText(messageSource(message, flags), flags);
}

function rawContent(message) {
  return message?.content ?? message?.cleanContent ?? "";
}

// The snapshot stores two forms: `content` is what a delete should show under
// the `messageCreate` flags, and `mentionSource` keeps the raw mention markup
// (with the other redactions applied) so a later delete can honour its own
// mention flag even when the two events disagree. An empty string means the
// raw message had no mention markup to re-redact.
function messageMentionSource(message, flags) {
  if (!message) return "";
  const raw = message.content;
  const clean = message.cleanContent || raw || "";
  if (!raw || raw === clean) return "";
  return redactText(raw, { ...flags, mention: false });
}

function messageSnapshot(message, flags) {
  if (!message) return {};
  return {
    id: message.id,
    content: messageContent(message, flags),
    mentionSource: messageMentionSource(message, flags),
    author: message.author ? userTag(message.author) : "—",
    authorId: message.author?.id,
    bot: Boolean(message.author?.bot),
    webhook: Boolean(message.webhookId),
    attachments: [...(message.attachments?.values?.() || [])].map((a) => a.url).join("\n"),
    embedCount: message.embeds?.length || 0,
    url: message.url,
  };
}

// Legacy rows (no `mention_source`) were written before this change or by a
// version that did not keep the raw form. Resolved `@name` / `#name` cannot be
// matched back to an ID, so fail closed instead of publishing them.
function storedSnapshotContent(storedSnap, flags, cfg) {
  const stored = storedSnap.content || "";
  const source = storedSnap.mention_source;
  // Without mention redaction, the stored form is the readable one: it may
  // still hold the names Discord resolved, while `mention_source` keeps raw
  // `<@id>` markup. Always-on secret redaction still applies.
  if (!flags?.mention) return redactText(stored, flags);
  if (source) return redactText(source, flags);
  if (source === "") return redactText(stored, flags);
  if (/[@#]/.test(stored)) return t(cfg.locale, "snapshot.redacted");
  return redactText(stored, flags);
}

async function formatMessageDelete(oldMessage, client, cfg, processCfg = {}, storedSnap) {
  const message = oldMessage.partial ? await oldMessage.fetch().catch(() => oldMessage) : oldMessage;
  const flags = eventRedactFlags(cfg, "messageDelete", flagsFrom(cfg, processCfg));
  let snap = messageSnapshot(message, flags);
  if ((!snap.content || snap.content === "") && storedSnap) {
    snap = {
      ...snap,
      content: storedSnapshotContent(storedSnap, flags, cfg),
      author: storedSnap.author_tag || snap.author,
      authorId: storedSnap.author_id || snap.authorId,
      attachments: storedSnap.attachments || snap.attachments,
    };
  }
  const fields = [
    ["field.author", snap.author],
    ["field.channel", channelTag(message.channel)],
    ["field.content", snap.content || t(cfg.locale, "none")],
    ["field.attachments", snap.attachments],
    ["field.embeds", snap.embedCount || null],
    ["field.id", cfg.embedShowIds ? snap.id : null],
    ["field.jump", cfg.embedShowJump ? snap.url : null],
  ];
  const files = [];
  if (cfg.attachLong !== false && snap.content && snap.content.length > (cfg.attachMin || 1800)) {
    files.push(new AttachmentBuilder(Buffer.from(snap.content, "utf8"), { name: `message-${snap.id}.txt` }));
  }
  return {
    embeds: [buildEmbed(cfg, "messageDelete", fields)],
    files,
    bot: snap.bot,
    webhook: snap.webhook,
    userId: snap.authorId,
    createdTimestamp: message.author?.createdTimestamp,
    ignore: { user: message.author, channel: message.channel, roleIds: message.member?.roles?.cache ? [...message.member.roles.cache.keys()] : [] },
    summary: `delete ${snap.id}`,
  };
}

async function formatMessageUpdate(oldMessage, newMessage, cfg, processCfg = {}) {
  const flags = eventRedactFlags(cfg, "messageUpdate", flagsFrom(cfg, processCfg));
  const beforeRaw = oldMessage.partial ? null : messageSnapshot(oldMessage);
  const afterMsg = newMessage.partial ? await newMessage.fetch().catch(() => newMessage) : newMessage;
  const afterRaw = messageSnapshot(afterMsg);
  // Decide "changed?" on the pre-redaction content so a mention-only, URL-only,
  // or token-only edit still produces an update log. Redaction is for display.
  const beforeSource = oldMessage.partial ? null : rawContent(oldMessage);
  const afterSource = rawContent(afterMsg);
  if (
    beforeRaw
    && beforeSource === afterSource
    && beforeRaw.attachments === afterRaw.attachments
  ) return null;
  const before = beforeRaw ? messageSnapshot(oldMessage, flags) : null;
  const after = messageSnapshot(afterMsg, flags);
  const fields = [
    ["field.author", after.author],
    ["field.channel", channelTag(afterMsg.channel)],
    ["field.before", before?.content || t(cfg.locale, "unknown")],
    ["field.after", after.content],
    ["field.jump", cfg.embedShowJump ? after.url : null],
  ];
  return {
    embeds: [buildEmbed(cfg, "messageUpdate", fields)],
    bot: after.bot,
    webhook: after.webhook,
    userId: after.authorId,
    ignore: { user: afterMsg.author, channel: afterMsg.channel },
    summary: `edit ${after.id}`,
  };
}

function formatBulk(messages, channel, cfg, processCfg = {}) {
  const flags = eventRedactFlags(cfg, "messageDeleteBulk", flagsFrom(cfg, processCfg));
  const lines = [...messages.values()].slice(0, cfg.bulkLineLimit || 40).map((m) => {
    const author = m.author ? m.author.tag : "?";
    return `${author}: ${truncate(messageContent(m, flags), 80)}`;
  });
  const fields = [
    ["field.channel", channelTag(channel)],
    ["field.count", String(messages.size)],
    ["field.content", lines.join("\n") || t(cfg.locale, "none")],
  ];
  return {
    embeds: [buildEmbed(cfg, "messageDeleteBulk", fields)],
    ignore: { channel },
    summary: `bulk ${messages.size}`,
  };
}

async function formatMemberAdd(member, cfg, inviterInfo) {
  const created = Math.floor(member.user.createdTimestamp / 1000);
  const fields = [
    ["field.user", userTag(member.user)],
    ["field.id", cfg.embedShowIds ? member.id : null],
    ["field.created", `<t:${created}:R>`],
    ["field.inviter", inviterInfo || null],
  ];
  return {
    embeds: [buildEmbed(cfg, "guildMemberAdd", fields, { thumbnail: member.user.displayAvatarURL({ size: 128 }) })],
    bot: member.user.bot,
    userId: member.id,
    createdTimestamp: member.user.createdTimestamp,
    ignore: { user: member.user },
    summary: `join ${member.id}`,
  };
}

async function formatMemberRemove(member, guild, cfg, processCfg) {
  const entry = await audit(guild, AuditLogEvent.MemberKick, member.id, processCfg.auditMaxAgeMs, processCfg.auditFetchLimit);
  const fields = [
    ["field.user", userTag(member.user || member)],
    ["field.executor", entry?.executor ? userTag(entry.executor) : null],
    ["field.reason", entry?.reason],
  ];
  return {
    embeds: [buildEmbed(cfg, "guildMemberRemove", fields)],
    bot: member.user?.bot,
    userId: member.id,
    ignore: { user: member.user },
    summary: `leave ${member.id}`,
  };
}

async function formatBanAdd(ban, cfg, processCfg) {
  const entry = await audit(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id, processCfg.auditMaxAgeMs, processCfg.auditFetchLimit);
  const fields = [
    ["field.user", userTag(ban.user)],
    ["field.reason", ban.reason || entry?.reason],
    ["field.executor", entry?.executor ? userTag(entry.executor) : null],
  ];
  return {
    embeds: [buildEmbed(cfg, "guildBanAdd", fields)],
    userId: ban.user.id,
    ignore: { user: ban.user },
    summary: `ban ${ban.user.id}`,
  };
}

async function formatBanRemove(ban, cfg, processCfg) {
  const entry = await audit(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id, processCfg.auditMaxAgeMs, processCfg.auditFetchLimit);
  const fields = [
    ["field.user", userTag(ban.user)],
    ["field.executor", entry?.executor ? userTag(entry.executor) : null],
    ["field.reason", entry?.reason],
  ];
  return {
    embeds: [buildEmbed(cfg, "guildBanRemove", fields)],
    userId: ban.user.id,
    ignore: { user: ban.user },
    summary: `unban ${ban.user.id}`,
  };
}

function voiceKind(before, after) {
  if (!before.channelId && after.channelId) return "voiceJoin";
  if (before.channelId && !after.channelId) return "voiceLeave";
  if (before.channelId && after.channelId && before.channelId !== after.channelId) return "voiceMove";
  if (before.serverMute !== after.serverMute) return "voiceServerMute";
  if (before.serverDeaf !== after.serverDeaf) return "voiceServerDeafen";
  if (before.streaming !== after.streaming) return "voiceStream";
  if (before.selfVideo !== after.selfVideo) return "voiceVideo";
  if (before.selfMute !== after.selfMute) return "voiceSelfMute";
  if (before.selfDeaf !== after.selfDeaf) return "voiceSelfDeaf";
  if (before.suppress !== after.suppress) return "voiceSuppress";
  return null;
}

function formatVoice(kind, before, after, cfg) {
  const member = after.member || before.member;
  const fields = [
    ["field.user", userTag(member?.user)],
    ["field.from", before.channel ? channelTag(before.channel) : t(cfg.locale, "none")],
    ["field.to", after.channel ? channelTag(after.channel) : t(cfg.locale, "none")],
  ];
  if (kind === "voiceServerMute") fields.push(["field.after", after.serverMute ? t(cfg.locale, "on") : t(cfg.locale, "off")]);
  if (kind === "voiceServerDeafen") fields.push(["field.after", after.serverDeaf ? t(cfg.locale, "on") : t(cfg.locale, "off")]);
  if (kind === "voiceSelfMute") fields.push(["field.after", after.selfMute ? t(cfg.locale, "on") : t(cfg.locale, "off")]);
  if (kind === "voiceSelfDeaf") fields.push(["field.after", after.selfDeaf ? t(cfg.locale, "on") : t(cfg.locale, "off")]);
  if (kind === "voiceSuppress") fields.push(["field.after", after.suppress ? t(cfg.locale, "on") : t(cfg.locale, "off")]);
  return {
    embeds: [buildEmbed(cfg, kind, fields)],
    bot: member?.user?.bot,
    userId: member?.id,
    ignore: { user: member?.user, channel: after.channel || before.channel },
    summary: `${kind} ${member?.id}`,
  };
}

function namedCreate(eventKey, name, extraFields, cfg, actor) {
  return {
    embeds: [buildEmbed(cfg, eventKey, [["field.name", name], ...extraFields])],
    ignore: { user: actor },
    summary: `${eventKey} ${name}`,
  };
}

function namedDelete(eventKey, name, extraFields, cfg) {
  return {
    embeds: [buildEmbed(cfg, eventKey, [["field.name", name], ...extraFields])],
    summary: `${eventKey} ${name}`,
  };
}

function namedUpdate(eventKey, name, before, after, cfg) {
  return {
    embeds: [buildEmbed(cfg, eventKey, [["field.name", name], ["field.changes", diff(before, after)]])],
    summary: `${eventKey} ${name}`,
  };
}

module.exports = {
  messageContent,
  messageMentionSource,
  messageSnapshot,
  formatMessageDelete,
  formatMessageUpdate,
  formatBulk,
  formatMemberAdd,
  formatMemberRemove,
  formatBanAdd,
  formatBanRemove,
  voiceKind,
  formatVoice,
  namedCreate,
  namedDelete,
  namedUpdate,
};
