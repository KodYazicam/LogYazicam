const { EmbedBuilder } = require("discord.js");
const { t } = require("./locales");
const { byKey } = require("./catalog");

function parseHexColor(value) {
  const text = String(value ?? "").trim();
  const hex = text.startsWith("#") ? text.slice(1) : text;
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  return Number.parseInt(hex, 16);
}

function truncate(text, max = 1024) {
  const value = text == null ? "" : String(text);
  if (value.length <= max) return value || "—";
  return `${value.slice(0, max - 1)}…`;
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
    .setTitle(t(locale, `event.${eventKey}`, {}, guildCfg.extra?.strings));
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
      name: t(locale, name, {}, guildCfg.extra?.strings),
      value: truncate(value, guildCfg.fieldMax || 1024),
      inline: compact,
    });
  }
  const credit = guildCfg.showCredit === false ? null : t(locale, "bot.credit", {}, guildCfg.extra?.strings);
  const footer = [guildCfg.embedFooter, credit].filter(Boolean).join(" · ");
  if (footer) embed.setFooter({ text: footer.slice(0, guildCfg.footerMax || 2048) });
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
  return lines.join("\n").slice(0, 1900);
}

function hasConfigPermission(memberPermissions, processCfg) {
  const name = processCfg.configPermission || "ManageGuild";
  if (!memberPermissions) return false;
  if (typeof memberPermissions.has === "function") return memberPermissions.has(name);
  return false;
}

module.exports = { parseHexColor, truncate, code, userTag, channelTag, diff, when, buildEmbed, audit, ignored, inQuietHours, includeOk, embedToPlain, hasConfigPermission };
