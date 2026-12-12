const MENTION_RE = /<@!?\d+>|<@&\d+>|<#\d+>/g;

const PATTERNS = [
  { kind: "discord-token", re: /[\w-]{24}\.[\w-]{6}\.[\w-]{27,}/g },
  // Accounts with 2FA enabled receive `mfa.<84 characters>` instead of the
  // classic three-part token shape. The body is base64url, so it can end in
  // `-` or `_`; do not anchor on word boundaries and accept longer bodies so
  // length drift fails closed instead of leaking the token. The classic
  // pattern above is unanchored for the same reason.
  { kind: "discord-token", re: /mfa\.[\w-]{84,}/g },
  { kind: "github-token", re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
  { kind: "github-token", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: "openai", re: /\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{16,}\b/g },
  { kind: "openai", re: /\bsk-[A-Za-z0-9]{32,}\b/g },
  { kind: "anthropic", re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { kind: "aws-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  // The secret half of an AWS credential has no stable prefix, so anchor on
  // the key name. A bare 40-character value is indistinguishable from a hash.
  { kind: "aws-secret", re: /(?<![A-Za-z0-9])(?:aws[_-]?secret[_-]?access[_-]?key|SecretAccessKey)\b["']?[ \t]*[:=][ \t]*["']?[A-Za-z0-9/+=]{40}(?=$|[\s"',;&}])/gi },
  { kind: "aws-secret", re: /(?<![A-Za-z0-9])(?:aws[_-]?session[_-]?token|SessionToken)\b["']?[ \t]*[:=][ \t]*["']?[A-Za-z0-9/+=]{100,}(?=$|[\s"',;&}])/gi },
  { kind: "stripe", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g },
  { kind: "slack-token", re: /\b(?:xox[baprs]|xapp)-[A-Za-z0-9-]{10,}\b/g },
  // A webhook URL carries a secret token; the numeric id alone is not enough.
  // Match it before the optional url pattern so the default config is safe.
  { kind: "webhook-url", re: /https?:\/\/(?:canary\.|ptb\.)?(?:discord|discordapp)\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+/gi },
  {
    // PEM private keys (RSA, EC, DSA, OpenSSH, encrypted PKCS#8, PGP). The
    // base64 body is the credential, so the whole block must go, not just the
    // header. A truncated paste (no END line) fails closed to end of text.
    kind: "private-key",
    re: /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END(?: [A-Z0-9]+)* PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  { kind: "url", re: /https?:\/\/[^\s<]+/gi },
  { kind: "invite", re: /(?:discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+/gi },
  { kind: "email", re: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
];

// The optional url pattern only covers http(s), so database and cache DSNs
// would otherwise reach every sink with the password intact. Strip the
// userinfo half unconditionally; the host stays readable for operators.
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/<>@]*:[^\s/<>@]*@/gi;

// Mention syntax is the one pattern both users and the bot write: users type
// `<@id>` in message content, while the bot renders `<#id>` channel labels,
// `<@&id>` role-change lists, and the optional `mention_on_delete` ping. Only
// user-authored text may be mention-redacted, so callers choose with
// `mentions: false` on bot-generated payloads.
function redactText(text, flags, { mentions = true } = {}) {
  if (!text || !flags) return text;
  let out = String(text);
  for (const { kind, re } of PATTERNS) {
    if (!flags[kind] && kind !== "invite") continue;
    if (kind === "invite" && !flags.url && !flags.invite) continue;
    re.lastIndex = 0;
    out = out.replace(re, `[${kind}]`);
  }
  out = out.replace(URL_CREDENTIALS, "$1[credentials]@");
  if (mentions && flags.mention) out = out.replace(MENTION_RE, "[mention]");
  return out;
}

function redactEmbeds(embeds, flags, options) {
  if (!flags || !embeds?.length) return embeds;
  return embeds.map((embed) => {
    const data = typeof embed.toJSON === "function" ? embed.toJSON() : { ...embed };
    if (data.description) data.description = redactText(data.description, flags, options);
    if (data.title) data.title = redactText(data.title, flags, options);
    if (data.fields) {
      data.fields = data.fields.map((f) => ({
        ...f,
        value: redactText(f.value, flags, options),
      }));
    }
    const { EmbedBuilder } = require("discord.js");
    try {
      return EmbedBuilder.from(data);
    } catch {
      return embed;
    }
  });
}

function redactFiles(files, flags) {
  if (!files?.length || !flags) return files;
  let changed = false;
  const out = files.map((file) => {
    const buffer = file?.attachment;
    if (!Buffer.isBuffer(buffer) || !/\.txt$/i.test(file.name || "")) return file;
    const text = buffer.toString("utf8");
    // Text attachments carry the long-message body, which is user content, so
    // mention redaction applies here.
    const redacted = redactText(text, flags);
    if (redacted === text) return file;
    changed = true;
    const { AttachmentBuilder } = require("discord.js");
    return new AttachmentBuilder(Buffer.from(redacted, "utf8"), {
      name: file.name,
      description: file.description ?? undefined,
    });
  });
  return changed ? out : files;
}

function flagsFrom(cfg, processCfg) {
  const extra = cfg?.extra?.redact || {};
  return {
    url: extra.url != null ? extra.url : processCfg.redactUrls,
    mention: extra.mention != null ? extra.mention : processCfg.redactMentions,
    email: extra.email != null ? extra.email : processCfg.redactEmails,
    invite: extra.invite != null ? extra.invite : processCfg.redactInvites,
    "discord-token": true,
    "webhook-url": true,
    "github-token": true,
    openai: true,
    anthropic: true,
    "aws-key": true,
    "aws-secret": true,
    stripe: true,
    "slack-token": true,
    "private-key": true,
  };
}

const EVENT_FLAGS = ["url", "mention", "email", "invite"];

function eventRedactFlags(cfg, eventKey, base) {
  const flags = { ...base };
  const overrides = cfg?.eventRedact?.[eventKey];
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return flags;
  for (const flag of EVENT_FLAGS) {
    if (typeof overrides[flag] === "boolean") flags[flag] = overrides[flag];
  }
  return flags;
}

module.exports = { redactText, redactEmbeds, redactFiles, flagsFrom, eventRedactFlags, EVENT_FLAGS, PATTERNS };
