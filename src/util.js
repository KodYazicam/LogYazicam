const { EmbedBuilder } = require("discord.js");
const { t } = require("./locales");
const { byKey } = require("./catalog");

/** Discord rejects embed titles and field names longer than 256 characters. */
const EMBED_STRING_MAX = 256;
/** Discord accepts up to 2048 characters in an embed footer. */
const FOOTER_STRING_MAX = 2048;

/**
 * Per-key cap for `extra.strings` overrides. Everything except the footer
 * credit feeds an embed title or field name (256); `bot.credit` is a footer.
 */
function uiStringMax(key) {
  return key === "bot.credit" ? FOOTER_STRING_MAX : EMBED_STRING_MAX;
}

const graphemeSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

/**
 * Largest index <= budget that ends a full grapheme cluster (or code point when
 * Intl.Segmenter is unavailable), so a slice never splits a surrogate pair.
 */
function safeSliceEnd(value, budget) {
  if (budget <= 0) return 0;
  if (graphemeSegmenter) {
    let end = 0;
    for (const { segment, index } of graphemeSegmenter.segment(value)) {
      if (index + segment.length > budget) break;
      end = index + segment.length;
    }
    return end;
  }
  let end = Math.min(budget, value.length);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  else if (last >= 0xdc00 && last <= 0xdfff) {
    const prev = value.charCodeAt(end - 2);
    if (!(prev >= 0xd800 && prev <= 0xdbff)) end -= 1;
  }
  return end;
}

function parseHexColor(value) {
  const text = String(value ?? "").trim();
  const hex = text.startsWith("#") ? text.slice(1) : text;
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  return Number.parseInt(hex, 16);
}

function truncate(text, max = 1024) {
  const value = text == null ? "" : String(text);
  if (value.length <= max) return value || "—";
  if (max <= 0) return "";
  // Reserve one UTF-16 code unit for the ellipsis and never cut inside a
  // surrogate pair or grapheme cluster: a lone surrogate is invalid JSON and
  // makes Discord reject the whole embed.
  return `${value.slice(0, safeSliceEnd(value, max - 1))}…`;
}

function code(value) {
  const s = value == null ? "—" : String(value);
  return `\`${s.replaceAll("`", "'")}\``;
}

function userTag(user) {
  if (!user) return "—";
  return `${user.tag || user.username || user.id} (${user.id})`;
}

function channelTag(channel) {
  if (!channel) return "—";
  return `${channel} (\`${channel.id}\`)`;
}

function diff(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const lines = [];
  for (const key of keys) {
    const a = before?.[key];
    const b = after?.[key];
    if (String(a) === String(b)) continue;
    lines.push(`**${key}:** ${truncate(a, 80)} → ${truncate(b, 80)}`);
  }
  return lines.join("\n") || "—";
}

function when(ts, timezone = "UTC") {
  const date = ts instanceof Date ? ts : new Date(ts || Date.now());
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      dateStyle: "short",
      timeStyle: "medium",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function hiddenFieldSet(hiddenFields, eventKey) {
  const names = [];
  for (const key of ["*", eventKey]) {
    const value = hiddenFields?.[key];
    // Missing and null entries mean "nothing configured" for that key.
    if (value == null) continue;
    if (Array.isArray(value)) {
      names.push(...value.map(String));
      continue;
    }
    // A hand-edited extra_json or older tooling can leave a single name as a
    // scalar. Treat it as a one-element list instead of silently hiding nothing.
    if (typeof value === "string") {
      const name = value.trim();
      if (name) names.push(name);
      continue;
    }
    // Any other shape is ambiguous. hiddenFields is a privacy filter, so fail
    // closed: throwing skips the embed (see events.js safe()) instead of
    // rendering fields the operator may have asked to hide.
    throw new TypeError(`hiddenFields["${key}"] must be an array of field names`);
  }
  return new Set(names);
}

function buildEmbed(guildCfg, eventKey, fields, { description, thumbnail, url } = {}) {
  const meta = byKey[eventKey] || { color: "info" };
  const slotColor = guildCfg.colors[meta.color] ?? guildCfg.colors.info;
  const eventColor = guildCfg.eventColors?.[eventKey];
  const color = Number.isInteger(eventColor) && eventColor >= 0 && eventColor <= 0xffffff
    ? eventColor
    : slotColor;
  const locale = guildCfg.locale;
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(truncate(t(locale, `event.${eventKey}`, {}, guildCfg.extra?.strings), EMBED_STRING_MAX));
  if (guildCfg.showTimestamp !== false) embed.setTimestamp(new Date());
  if (description) embed.setDescription(truncate(description, guildCfg.descMax || 4000));
  if (thumbnail && guildCfg.showThumbnails !== false) embed.setThumbnail(thumbnail);
  if (url) embed.setURL(url);
  const compact = guildCfg.embedCompact;
  const hidden = hiddenFieldSet(guildCfg.hiddenFields, eventKey);
  for (const [name, value] of fields) {
    if (value == null || value === "") continue;
    const short = name.replace(/^field\./, "");
    if (hidden.has(name) || hidden.has(short)) continue;
    embed.addFields({
      name: truncate(t(locale, name, {}, guildCfg.extra?.strings), EMBED_STRING_MAX),
      value: truncate(value, guildCfg.fieldMax || 1024),
      inline: compact,
    });
  }
  const credit = guildCfg.showCredit === false ? null : t(locale, "bot.credit", {}, guildCfg.extra?.strings);
  const footer = [guildCfg.embedFooter, credit].filter(Boolean).join(" · ");
  if (footer) embed.setFooter({ text: truncate(footer, guildCfg.footerMax || FOOTER_STRING_MAX) });
  return embed;
}

async function audit(guild, type, targetId, maxAge, fetchLimit = 6) {
  try {
    const logs = await guild.fetchAuditLogs({ type, limit: Math.min(100, Math.max(1, fetchLimit)) });
    const now = Date.now();
    for (const entry of logs.entries.values()) {
      if (targetId && entry.target?.id && entry.target.id !== targetId) continue;
      if (maxAge && now - entry.createdTimestamp > maxAge) continue;
      return entry;
    }
  } catch {
    return null;
  }
  return null;
}

function ignored(guildCfg, { user, channel, roleIds = [] }) {
  for (const row of guildCfg.ignores) {
    if (row.kind === "user" && user && row.target_id === user.id) return true;
    if (row.kind === "channel" && channel && row.target_id === channel.id) return true;
    if (row.kind === "category" && channel?.parentId && row.target_id === channel.parentId) return true;
    if (row.kind === "role" && roleIds.includes(row.target_id)) return true;
  }
  return false;
}

function inQuietHours(cfg, now = new Date()) {
  const start = cfg.quietStart;
  const end = cfg.quietEnd;
  if (!start || !end) return false;
  const quietDays = Array.isArray(cfg.quietDays)
    ? cfg.quietDays.map((day) => String(day).toLowerCase())
    : [];
  if (quietDays.length) {
    let weekday;
    try {
      weekday = new Intl.DateTimeFormat("en-US", {
        timeZone: cfg.timezone || "UTC",
        weekday: "short",
      }).format(now).toLowerCase();
    } catch {
      weekday = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][now.getUTCDay()];
    }
    if (!quietDays.includes(weekday)) return false;
  }
  let hm;
  try {
    hm = new Intl.DateTimeFormat("en-GB", {
      timeZone: cfg.timezone || "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(now);
  } catch {
    hm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
  }
  if (start < end) return hm >= start && hm < end;
  return hm >= start || hm < end;
}

function includeOk(cfg, channel, eventKey) {
  const scoped = eventKey ? cfg.eventIncludeChannels?.[eventKey] : null;
  const list = Array.isArray(scoped) && scoped.length ? scoped : (cfg.includeChannels || []);
  if (!list.length) return true;
  if (!channel) return false;
  return list.includes(channel.id) || Boolean(channel.parentId && list.includes(channel.parentId));
}

function embedToPlain(embed) {
  const data = typeof embed.toJSON === "function" ? embed.toJSON() : embed;
  const lines = [`**${data.title || "log"}**`];
  if (data.description) lines.push(data.description);
  for (const field of data.fields || []) {
    lines.push(`**${field.name}:** ${field.value}`);
  }
  if (data.footer?.text) lines.push(`_${data.footer.text}_`);
  return truncate(lines.join("\n"), 1900);
}

function hasConfigPermission(memberPermissions, processCfg) {
  const name = processCfg.configPermission || "ManageGuild";
  if (!memberPermissions) return false;
  if (typeof memberPermissions.has === "function") return memberPermissions.has(name);
  return false;
}

module.exports = { EMBED_STRING_MAX, FOOTER_STRING_MAX, uiStringMax, parseHexColor, truncate, code, userTag, channelTag, diff, when, buildEmbed, audit, ignored, inQuietHours, includeOk, embedToPlain, hasConfigPermission };
