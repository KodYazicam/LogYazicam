const { ChannelType, PermissionFlagsBits } = require("discord.js");
const { hasConfigPermission } = require("./util");

// Discord snowflakes are 17-20 digits today. Anything shorter is a typo or a
// name, not an id we can safely store and hand to the REST API later.
const SNOWFLAKE = /^\d{17,20}$/;
const TEXT_CHANNEL_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
]);
const OPTION_TOKEN = /^[A-Za-z][A-Za-z0-9_]*:/;

class PrefixOptionError extends Error {
  constructor(option, value, kind) {
    super(`Unknown ${kind} "${value}"`);
    this.name = "PrefixOptionError";
    this.code = "PREFIX_INVALID_OPTION";
    this.option = option;
    this.value = value;
    this.kind = kind;
  }
}

// Split on whitespace while keeping quoted values (`role:"Server Admin"`)
// together. Quotes are stripped, so `key:"a b"` becomes the single token
// `key:a b` and the normal option parser can keep the space.
function splitArgs(body) {
  const out = [];
  let current = "";
  let quote = null;
  let started = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === "\\" && i + 1 < body.length) {
        current += body[i + 1];
        i += 1;
        started = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
        started = true;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || current) {
        out.push(current);
        current = "";
        started = false;
      }
    } else {
      current += ch;
      started = true;
    }
  }
  if (started || current) out.push(current);
  return out;
}

function parsePrefix(content, prefix, commandName = "log") {
  if (!content || !prefix || !content.startsWith(prefix)) return null;
  const body = content.slice(prefix.length).trim();
  if (!body) return null;
  const [head, ...rest] = splitArgs(body);
  if (head.toLowerCase() !== String(commandName).toLowerCase()) return null;
  return rest;
}

// A prefix option such as `channel:#logs` is typed by hand, so it may name a
// channel instead of carrying a snowflake or a <#id> mention. Return the id
// part of a valid mention, or null when the token is a plain name or the id is
// not a snowflake.
function mentionId(raw) {
  const match = /^<[#@][&!]?([^>]+)>$/.exec(String(raw ?? "").trim());
  return match && SNOWFLAKE.test(match[1]) ? match[1] : null;
}

function stripPrefix(token, prefixChars) {
  let i = 0;
  while (i < token.length && prefixChars.includes(token[i])) i += 1;
  return token.slice(i);
}

// Turkish dotted `İ` lowercases to `i` + a combining dot under the default
// locale, while plain `i` stays `i`. Compare both the default and Turkish
// foldings so `@İçerik`, `@içerik`, and `@İÇERİK` all match.
function nameForms(value) {
  const text = String(value ?? "").normalize("NFC");
  return new Set([
    text.toLowerCase().normalize("NFC"),
    text.toLocaleLowerCase("tr").normalize("NFC"),
  ]);
}

function namesEqual(left, right) {
  const a = nameForms(left);
  const b = nameForms(right);
  for (const form of a) {
    if (b.has(form)) return true;
  }
  return false;
}

function isPreferredChannel(channel) {
  if (channel?.type != null) return TEXT_CHANNEL_TYPES.has(channel.type);
  if (typeof channel?.isTextBased === "function") return channel.isTextBased();
  return true;
}

// Return the first preferred match, falling back to the first name match. This
// keeps a category or forum from shadowing a text channel with the same name.
function findName(cache, name, prefer) {
  if (typeof cache?.values !== "function") return undefined;
  let fallback;
  for (const item of cache.values()) {
    if (!namesEqual(item?.name, name)) continue;
    if (!prefer || prefer(item)) return item;
    if (!fallback) fallback = item;
  }
  return fallback;
}

// Resolve one value as a mention, an id, or a cached name. Returns undefined
// when the value is a name that is not in the cache.
function resolveCandidate(cache, value, prefixChars, prefer) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;

  const mentioned = mentionId(raw);
  if (mentioned) {
    const hit = cache?.get?.(mentioned);
    return hit || undefined;
  }

  // Try the exact name first so roles literally named `@R&D` remain targetable.
  let found = findName(cache, raw, prefer);
  if (found) return found;

  const token = stripPrefix(raw, prefixChars);
  if (!token) return null;
  if (SNOWFLAKE.test(token)) {
    const hit = cache?.get?.(token);
    if (hit) return hit;
  }
  if (token !== raw) found = findName(cache, token, prefer);
  return found || undefined;
}

// Names may contain spaces. Grow the value one token at a time until no longer
// cached name matches, and return the longest match so `role:@Server Admin`
// resolves the role named "Server Admin". Quoting avoids the ambiguity when a
// shorter role with the same prefix also exists.
function resolveTail(cache, base, prefixChars, tail, prefer) {
  const words = [base];
  let best = null;
  for (let i = 0; i < tail.length; i += 1) {
    const next = tail[i];
    if (!next || next.startsWith("-") || OPTION_TOKEN.test(next)) break;
    words.push(next);
    const found = resolveCandidate(cache, words.join(" "), prefixChars, prefer);
    if (found) best = { value: found, consumed: i + 1 };
  }
  return best;
}

function syntheticId(option, token, prefixChars, kind) {
  const unique = mentionId(token) ?? stripPrefix(token, prefixChars);
  if (SNOWFLAKE.test(unique)) {
    return kind === "channel"
      ? { id: unique, toString: () => `<#${unique}>` }
      : { id: unique };
  }
  throw new PrefixOptionError(option, token, kind);
}

function fakeInteraction(message, rawTokens, commandName = "log") {
  const options = {};
  const tokens = [];
  // Prefix options can appear before or after the subcommand. Keep values such
  // as `avatar:https://…` intact; only the first `key:` segment is special.
  for (const piece of rawTokens) {
    const match = /^([A-Za-z][A-Za-z0-9_]*):(.*)$/.exec(piece);
    if (match && !["http", "https"].includes(match[1].toLowerCase())) {
      options[match[1]] = match[2];
    } else {
      tokens.push(piece);
    }
  }
  const consume = () => {
    const next = tokens[0];
    if (!next || next.startsWith("-")) return undefined;
    return tokens.shift();
  };
  const groupOrSub = consume() || "status";
  let group = null;
  let sub = groupOrSub;
  const groups = new Set(["event", "group", "channel", "ignore", "watch"]);
  if (groups.has(groupOrSub) && tokens[0] && !tokens[0].includes(":")) {
    group = groupOrSub;
    sub = consume();
  }
  const get = (name, required) => {
    if (options[name] != null) return options[name];
    if (required) return consume();
    return undefined;
  };
  const resolve = (name, raw, prefixChars, kind) => {
    const token = String(raw).trim();
    if (!token) return null;
    const prefer = kind === "channel" ? isPreferredChannel : undefined;
    const cache = kind === "channel"
      ? message.guild.channels.cache
      : message.guild.roles.cache;
    const found = resolveCandidate(cache, token, prefixChars, prefer);
    if (found) return found;
    // Only extend a plain name, never a mention/id, so a valid id is never
    // swallowed by an unrelated cached name.
    if (mentionId(token) == null && !SNOWFLAKE.test(stripPrefix(token, prefixChars))) {
      const extended = resolveTail(cache, token, prefixChars, tokens, prefer);
      if (extended) {
        tokens.splice(0, extended.consumed);
        return extended.value;
      }
    }
    return syntheticId(name, token, prefixChars, kind);
  };
  return {
    guild: message.guild,
    guildId: message.guildId,
    channel: message.channel,
    user: message.author,
    member: message.member,
    memberPermissions: message.member?.permissions,
    options: {
      getSubcommandGroup: () => group,
      getSubcommand: () => sub,
      getString: (name, required) => {
        const v = get(name, required);
        return v == null ? null : String(v);
      },
      getInteger: (name) => {
        const v = get(name, false);
        if (v == null || v === "") return null;
        const n = Number(v);
        return Number.isSafeInteger(n) ? n : null;
      },
      getBoolean: (name) => {
        const v = get(name, false);
        if (v == null) return null;
        return ["1", "true", "yes", "on"].includes(String(v).toLowerCase());
      },
      getChannel: (name) => {
        const raw = get(name, false);
        if (!raw) return null;
        return resolve(name, raw, "#", "channel");
      },
      getRole: (name) => {
        const raw = get(name, false);
        if (!raw) return null;
        return resolve(name, raw, "@", "role");
      },
      getAttachment: (name) => {
        const raw = get(name, false);
        if (!raw) return null;
        const url = String(raw);
        let parsed;
        try {
          parsed = new URL(url);
        } catch {
          return null;
        }
        // Prefix commands paste a URL instead of a Discord attachment object.
        // Keep this to Discord's CDN so a guild manager cannot make the bot
        // fetch arbitrary internal or third-party URLs (SSRF).
        if (parsed.protocol !== "https:" ||
            !["cdn.discordapp.com", "media.discordapp.net"].includes(parsed.hostname)) {
          return null;
        }
        let file = parsed.pathname.split("/").pop() || "config.json";
        try {
          file = decodeURIComponent(file);
        } catch {
          // Keep the raw file name if the URL is malformed.
        }
        // Size 0 lets readAttachment enforce the real 1 MiB streamed cap.
        return { url, name: file, size: 0 };
      },
    },
    reply: (payload) => {
      const content = typeof payload === "string" ? payload : payload.content;
      const files = typeof payload === "object" ? payload.files : undefined;
      return message.reply({ content, files, allowedMentions: { repliedUser: false } });
    },
    inGuild: () => true,
    isChatInputCommand: () => true,
    commandName: commandName || "log",
  };
}

function canPrefix(message, processCfg) {
  if (processCfg.owners.includes(message.author.id)) return true;
  return hasConfigPermission(message.member?.permissions, processCfg);
}

module.exports = { parsePrefix, fakeInteraction, canPrefix, PrefixOptionError };
