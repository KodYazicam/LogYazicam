# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- `logyazicam backup [--out FILE]` and `logyazicam restore FILE [--force]`
  expose the existing WAL-consistent SQLite snapshot path to operators.
  Restore runs `PRAGMA integrity_check` before writing, refuses an existing
  database without `--force`, keeps a timestamped copy when it replaces one,
  and swaps the file in atomically. Corrupt input leaves the live database
  untouched, and the CLI never prints token or secret values.
- `npm run doctor` and the `logyazicam doctor` bin entry run offline preflight
  checks for Node >= 22, Discord token shape, required gateway intents,
  data-directory writability and permissions, SQLite `PRAGMA integrity_check`,
  and `.env` permissions. Every check prints `PASS`, `WARN`, or `FAIL`, and any
  `FAIL` exits with code 1. Doctor never writes to the database, data directory,
  or `.env`.

### Fixed

- `logyazicam restore` now verifies that the input is a LogYazicam database
  before replacing the live file. `PRAGMA integrity_check` alone accepted any
  valid SQLite database, so restoring an unrelated `.sqlite` file swapped in a
  schema without `guilds`, `event_routes`, `ignores`, or `history`; the bot then
  recreated the tables on start and every guild config, route, ignore rule, and
  history row was gone. The restore stages the snapshot first, validates those
  exact bytes (folding in any uncheckpointed WAL), checks the schema signature,
  and only then takes the auto-backup and swaps the file, so a rejected file
  leaves the live database byte-identical.
- An invite created while the bot is online is now written to the invite cache
  immediately (`inviteCreate`), and its row is removed on `inviteDelete`; the
  cache previously only filled on `ready` and `guildCreate`. The cache is also
  refreshed on every `ready` and shard resume, and codes Discord no longer
  reports for that guild are pruned, so an invite created or deleted while the
  bot was disconnected does not leave the first join unattributable or a stale
  row behind. Without a previous row the `guildMemberAdd` diff could not match
  the new invite, so the first join through it was logged as `Unknown` (or the
  vanity fallback) while later joins were attributed correctly. Single-use
  invites Discord deletes before the join still cannot be diffed.
- Message snapshots now expire on a background sweep instead of only on the
  next snapshot write. A guild that enabled `SNAPSHOT_ENABLED` and then went
  quiet used to keep deleted-message text in SQLite past `SNAPSHOT_TTL_MS`
  indefinitely. The sweep runs at startup and on its own timer (at most once an
  hour, never less often than the TTL); with `HISTORY_PRUNE_MS=0` it runs
  snapshot pruning only, so history retention stays startup-only. Snapshot and
  history pruning are isolated so a history failure cannot skip the
  privacy-critical snapshot delete, and expired rows are deleted through a new
  `created_at` index in bounded chunks.
- `/log string` values and imported UI-string overrides are now capped at 256
  characters, Discord's limit for embed titles and field names (`bot.credit`
  keeps the 2048-character footer limit). A longer value
  used to be stored successfully and then made `buildEmbed` throw on the next
  event, which the dispatcher caught and logged, so every event for that guild
  was silently dropped. `buildEmbed` also truncates the title and field names
  defensively, so existing over-long rows no longer take the guild offline.
  Truncation never splits a surrogate pair or grapheme cluster, so the embed
  still serializes to valid JSON when an emoji straddles the limit.
- Slack app-level tokens (`xapp-…`) are now stripped by the always-on token
  redaction alongside `xox[baprs]-` bot, user, and refresh tokens. The matcher
  only covered the `xox` family, so an app-level token pasted into a logged
  message reached the embed, the plain/HTTP/file sinks, SQLite history, and the
  long-message `.txt` attachment in clear text despite the README promise that
  Slack token shapes are always stripped.
- `REDACT_MENTIONS` now strips user, role, and channel mentions from
  user-authored message content (`messageCreate`, `messageUpdate`,
  `messageDelete`, `messageDeleteBulk`, automod matched content), including
  mentions Discord had already resolved to `@name` / `#name` in `cleanContent`.
  The formatter reads the raw message content when mention redaction is enabled,
  so the embed and the long-message `.txt` attachment no longer keep the
  mentioned names or IDs. The delete snapshot is stored in the redacted form at
  `messageCreate` time; rows written by older versions before this change stay
  as they were and cannot be retroactively cleaned. Bot-generated metadata
  (channel labels, role-change lists, the `mention_on_delete` role ping) keeps
  its mention markup. With the flag off, the readable `cleanContent` form is
  still used.
- AWS secret access keys and STS session tokens are now stripped by the
  always-on token redaction when they appear as `aws_secret_access_key` /
  `SecretAccessKey` or `aws_session_token` / `SessionToken`. Only access key
  IDs (`AKIA`/`ASIA`) were matched before, so the secret half of a credential
  block pasted into a logged message reached Discord embeds, the plain/HTTP/file
  sinks, SQLite history, and the long-message `.txt` attachment in clear text.
  The matcher stays anchored on the key name because a bare 40-character value
  cannot be told apart from an ordinary hash.
- PEM private-key blocks (`-----BEGIN … PRIVATE KEY-----` through the matching
  `END`, covering RSA, EC, OpenSSH, encrypted PKCS#8 and PGP) are now stripped by
  the always-on redaction. The matcher only covered provider token shapes, so a
  private key pasted into a logged message reached the embed, the plain/HTTP/file
  sinks, and the long-message `.txt` attachment in clear text. A truncated block
  without an `END` line is redacted to the end of the text, and public keys or
  certificates are left untouched.
- Credentials embedded in connection-string URLs (`postgres://user:pass@host`,
  `redis://:pass@host`) are now removed from the userinfo by the always-on
  redaction pass. The optional `url` flag only matches `http(s)` links, so
  database, cache, and other DSNs used to reach Discord embeds, the plain/HTTP/
  file sinks, and SQLite history with the password in clear text.
- Long-message `.txt` attachments (`attach_long`) are now redacted with the same
  flags as the embed. Secret-token shapes, and optional URL/mention/e-mail/invite
  patterns, are stripped from the uploaded file instead of only from the embed and
  plain-text body. The attachment keeps its `message-<id>.txt` name; binary and
  other non-text files are untouched.
- AWS temporary access key IDs (`ASIA…`, used by STS credentials) are now
  stripped by the always-on token redaction. The matcher only covered the
  long-term `AKIA…` prefix, so a session access key ID in a logged message
  reached Discord embeds, the plain/HTTP/file sinks, and the long-message
  `.txt` attachment in clear text even though the README says AWS token shapes
  cannot be logged unredacted.
- Fine-grained GitHub personal access tokens (`github_pat_…`) are now stripped
  by the always-on token redaction. The matcher only covered the classic
  `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_` prefixes, so a fine-grained PAT in a
  logged message reached Discord embeds, the plain/HTTP/file sinks, and SQLite
  history in clear text even though the README says GitHub token shapes cannot
  be logged unredacted.
- An HTTP sink response outside `2xx` is now a delivery failure. `postHttpSink`
  settles with an error that includes the status code instead of treating the
  request's `close` event as success, so a `401`, `404`, `429`, or `500` from
  `HTTP_SINK_URL` logs `http sink failed` and, in a sink-only setup, increments
  `dropped` rather than `sent`. When `discord` is still in `LOG_SINK` the mirror
  stays asynchronous and cannot delay Discord delivery.
- A delivery that is already being sent when a graceful shutdown starts is now
  persisted like queued work. `flushQueues()` removed the item from its channel
  queue before awaiting the send, so `drain()` saw an empty queue and
  `persistPending()` wrote nothing; `process.exit()` then aborted the send and
  the event was lost from both Discord and `pending_deliveries`. In-flight items
  are tracked until the attempt settles, counted in `queueSize()`, and included
  in the shutdown persist pass, so the next start resumes a copy that did not
  finish. An overflow drop still only removes items that are genuinely waiting.
  The sink marker is written only after the sink attempt settles, so a row saved
  mid-send keeps `sinksDone: false` and a restart retries the HTTP sink or
  mirror instead of treating the item as a completed delivery. If a retryable
  failure arrives after the shutdown write, the row is refreshed with the new
  `Retry-After` wait and attempt count, so repeated shutdowns cannot reset the
  retry budget. `/log status` now reports the dispatcher queue depth including
  in-flight sends.
- Queued deliveries now survive a graceful restart. On SIGTERM/SIGINT the
  dispatcher drains for `SHUTDOWN_FLUSH_MS` (default 5000 ms), then persists
  every item still waiting (including a future `retryAt`, retry count, sink
  marker, embeds, and file attachments) to the new `pending_deliveries` table.
  The next start restores those items before normal traffic and removes a row
  only after delivery or a permanent drop, so repeated shutdowns cannot
  duplicate a pending delivery.
- Webhook 429 and 503 retries honor `Retry-After` in delta-seconds or HTTP-date
  form, cap the wait at five minutes, and fall back to the existing backoff for
  invalid or missing headers. 503 responses now use the same bounded,
  timestamp-based retry path as 429 instead of dropping immediately.
- Long-running dispatcher caches are now bounded. `DEDUPE_MAX` /
  `DEDUPE_TTL_MS` limit cooldown/dedupe keys, and `HISTORY_MAX` /
  `HISTORY_TTL_MS` limit pending digest-history buckets. Oldest entries are
  evicted first, evicted digest buckets have their timers cleared, and invalid
  positive-integer limits fail fast instead of growing heap use indefinitely.
- Test fixtures no longer contain literal AWS access key IDs. `tests/redact.test.js`
  assembles the `AKIA…` and `ASIA…` samples at runtime, and the new
  `tests/secret-fixtures.test.js` fails on any literal key ID under `src/`,
  `tests/`, `scripts/`, or `docs/`, so a push cannot re-open secret-scanning
  alert #1.
- Pending digest buckets are flushed on graceful shutdown. `drain()` only
  counted delivery queues, and a bucket stays out of those queues until its
  unref'd timer fires, so a digest window longer than the teardown lost every
  buffered event when `shutdown()` called `process.exit()`. `drain()` now emits
  each bucket first (below-minimum events individually, a full burst as its
  counted embed), then delivers or persists the result through the existing
  `pending_deliveries` path.
- An empty or whitespace-only `/log string` override for an event title or
  field label now falls back to the locale pack. Discord rejects zero-length
  embed titles and field names; an empty title made `buildEmbed` throw and the
  dispatcher silently dropped every matching event. Empty `bot.credit` keeps hiding the footer
  credit, and existing empty rows recover without a migration.
- Discord user tokens for accounts with 2FA enabled (`mfa.` followed by a
  base64url body of 84 or more characters) are now stripped by the always-on
  token redaction. The matcher only covered the classic three-part shape, so an
  MFA token pasted into a logged message reached Discord embeds, the
  plain/HTTP/file sinks, SQLite history, and the long-message `.txt` attachment
  in clear text even though the README says Discord token shapes cannot be
  logged unredacted.

## [2.0.0] - 2026-11-12

### Changed

- Relicensed from KYAL-1.0 to Apache-2.0.
- Added issue templates, pull request template, roadmap, Dependabot, and code of conduct.
- Clarified that the embed footer credit is optional.
- Docker Compose now stores data in the named `logyazicam-data` volume instead
  of a host bind mount, so a non-root container can write SQLite on a fresh
  host.
- `PRESENCE_INTENT` is now opt-in (`false` by default). Presence logging needs
  both the env flag and the privileged intent in the Developer Portal, so a
  missing portal toggle can no longer block gateway login.
- Message snapshots are now opt-in (`SNAPSHOT_ENABLED=false` by default)
  because they store message text at rest.
- Docker Compose mounts `.env` read-only and sets `ENV_FILE_WINS=true`, so
  `HOT_RELOAD_MS` sees host edits instead of the frozen `env_file` values. A
  `.dockerignore` keeps `.env`, data, and build output out of the image context.
- The Docker image now uses a multi-stage build: the compiler toolchain stays in
  the builder layer, while the runtime image contains only production
  `node_modules` and `src`. Compose also enables `init` and
  `no-new-privileges`.
- CI runs the syntax check and tests on Node 22 and 24, coverage on Node 22, a
  production dependency audit, and a Docker image build. `npm run check` and
  `npm run test:coverage` expose the same checks locally.
- Node 22 is now the minimum supported runtime: `better-sqlite3` 13 requires
  Node 22+, and Node 20 crashed during the SQLite tests.
- Removed the unused `MENTION_USERS` environment variable from config parsing
  and `.env.example`.
- Corrected README command examples (`/log set name:credit value:false`), the
  Apache-2.0 attribution wording, the slash-command size estimate, and the
  locale coverage table. The locale feature row now states that non-English
  packs cover the core operator strings and fall back to English.
- README metadata now links to the [KodYazicam profile](https://github.com/KodYazicam/Kodyazicam) in every language.

### Fixed

- Webhook send failures now reach the retry/drop path when
  `ALLOW_WEBHOOK_FALLBACK=false` instead of being counted as sent. A 429 is
  retried; other failures increment `metrics.dropped`.
- A 429 no longer blocks the send loop while waiting: the item stores a
  `retryAt` timestamp, other channels continue, and `RETRY_MAX` (default `5`)
  bounds attempts before the item is dropped. Overlapping ticks cannot deliver
  the same item twice.
- The Docker image now creates `/app/data` with UID `10001` ownership before
  dropping privileges.
- `/log set` now uses one allowlist for slash and prefix names, rejects unknown
  keys, and validates numeric ranges instead of silently writing arbitrary
  `extra_json` values. Prefix aliases such as `plain_text` and `quiet_start`
  now reach the same settings as their slash choices.
- Prefix `key:value` options now parse before or after the subcommand, so
  `!log set name:delivery value:plain` and `!log event on key:messageDelete`
  both work.
- Role ignores now use the member cache when an event payload does not carry
  `roleIds`, covering member events without formatter-specific plumbing.
- A per-event `embed`/`plain` delivery override now forces `channel.send` even
  when the guild has webhook credentials; `webhook` still opts into the hook.
- Unknown `/log pack` names and invalid `/log locale` codes now report
  `Invalid option` instead of the misleading `Unknown event` text.
- `metrics.sent` only increments after real delivery. Missing channels and
  queue overflow increment `metrics.dropped` instead.
- Actor filters (`humans`/`bots`) no longer drop events that have no actor
  field, such as channel or role changes.
- `/log group on name:member` now also enables `guildMemberTimeout`, matching
  the README.
- `SIGTERM`/`SIGINT` now close the dashboard, gateway client, and SQLite handle
  before exit. An `uncaughtException` is reported and then exits with code 1
  instead of leaving the process in an unknown state.
- Shutdown now drains the in-memory delivery queue for up to 3 seconds before
  closing Discord and SQLite, so a clean stop does not silently discard events.
- `EMBED_DESC_MAX`, `EMBED_FOOTER_MAX`, and `BULK_LINE_LIMIT` are forwarded into
  merged guild configs; previously the documented variables were parsed but
  never used.
- `/log import` now defers the slash interaction before downloading the
  attachment, then edits the reply, avoiding the 3-second acknowledgement
  timeout. Prefix imports resolve pasted attachment URLs instead of throwing on
  a missing attachment object, and both paths report a missing file cleanly.
- SQLite connections set `busy_timeout = 5000`, so sharded processes wait for a
  short lock instead of failing an event with `SQLITE_BUSY`.

### Added

- `scripts/check-syntax.js` and `npm run check` for a dependency-free syntax
  pass across `src`, `tests`, and `scripts`.
- `tests/index.test.js` covers the entrypoint's missing-token failure path, and
  new assertions cover forwarded display limits, import deferral, prefix
  attachment URLs, shutdown drain, SQLite `busy_timeout`, and the multi-stage
  Dockerfile.
- Regression tests for webhook delivery: success, 429 retry (no duplicate
  delivery), 500 and timeout drops, channel fallback, and delivery metrics.
  `createDispatcher` accepts an optional `deps` object for the webhook client,
  sleep, and interval, so tests never open a network connection.
- README quickstart for running the bot with Docker Compose, deploying slash
  commands in the container, reading logs, and backing up the data volume.
- `tests/docker.test.js` guards the named volume, `/app/data` ownership, and
  the quickstart commands without requiring a Docker daemon.
- `/log export` and `/log import` for moving guild settings, routes, ignores,
  and `extra_json` between guilds. Webhook credentials are never exported or
  overwritten, unknown keys are skipped and reported, and imports are
  validated and applied in one SQLite transaction.
- Optional read-only dashboard (`DASHBOARD_ENABLED`) for recent history rows,
  with loopback-by-default binding, bearer-token auth for non-loopback hosts,
  no external assets, and no write routes.
- History retention: global `HISTORY_RETENTION_DAYS` / `HISTORY_PRUNE_MS` and
  a per-guild `history_days` override. Only `history` rows are pruned.
- Branch coverage for redaction (all optional and always-on patterns, embed
  fields, per-guild overrides) and every `voiceKind` transition.
- Formatter and pack coverage for message delete/update/bulk, partial fetches,
  stored snapshots, moderation audit context, voice state labels, named
  create/delete/update payloads, and `applyPack`; `format.js` line coverage is
  now 100%.
- Gateway binding coverage with a fake Discord client: every listener is
  registered, all event families dispatch their catalog keys, derived member
  events are asserted individually, and snapshot/self/snapshot-off guards are
  exercised. The `safe()` wrapper now returns its handler promise so callers
  can await completion; `events.js` line coverage is 98.5%.
- Prefix adapter and sink coverage: owner/permission checks, boolean and
  positional option parsing, channel/role cache fallbacks, reply payloads,
  successful JSONL writes, and local HTTP POST headers/body; `prefix.js` and
  `sinks.js` now have 100% line coverage.
- Core command-handler coverage: denial/owner access, status metrics,
  channel/group/event routing, ignore lists, locale/timezone validation,
  filter/webhook/footer, test/pack/setup, fields/string/color/mention,
  history CSV/JSONL, config export/import validation, watch/events, and
  autocomplete; `commands.js` line coverage is now about 97%.
- Command edge coverage: invalid per-event cooldown/digest/actor/watch values,
  empty override cleanup, set aliases, watch removal/default fallthrough, and
  import read/database failures; `commands.js` line coverage is now 99.9%.
- Dispatcher edge coverage: cache refresh from DB rows, old-account acceptance,
  digest window flush with and without the minimum count, staff-copy enqueue,
  route-failure logging, and missing-webhook fallback warnings;
  `dispatcher.js` line coverage is now about 98%.
- Defensive-path coverage: malformed embeds fall back to the source embed,
  malformed `extra_json` falls back to an empty object, dashboard request
  failures return a logged 500, HTTP sink mirroring and sink exceptions are
  covered, and config sanitizers skip invalid timezone/hidden-field/string/
  color/redact entries; overall line coverage is now about 99.6%.
- Invite/config edge coverage: vanity/unknown invite fallbacks and invite-fetch
  failures, interaction-kind labels, invalid extra strings/quiet times/actors/
  include lists, invalid color/footer settings and ignore targets, and download
  cancel/release cleanup failures; overall line coverage is now about 99.9%.
- Fallback-path coverage for utility formatting, logger append failures,
  malformed dashboard payloads, invalid dashboard ports, and HTTP sink
  connection errors; `util.js`, `logger.js`, and `sinks.js` now have 100%
  line coverage.
- Per-event embed color overrides via `/log event color`, stored in
  `extra_json.eventColors` and validated during config import. A black override
  is preserved; clearing it restores the semantic slot color.
- Per-event cooldown overrides via `/log event cooldown`, stored in
  `extra_json.eventCooldown`. `0` disables the cooldown for one event while
  other events keep the guild default.
- Per-event digest overrides via `/log event digest`, stored in
  `extra_json.eventDigest`. `ms:0` disables digesting for one event; an
  optional `min` overrides the minimum count.
- Per-event actor overrides via `/log event actors`, stored in
  `extra_json.eventActors`. One event can log only humans or only bots while
  the guild keeps its default.
- Per-event quiet-hours bypass via `/log event bypass`, stored in
  `extra_json.quietBypass`. Selected events still log during quiet hours;
  pause and the other filters still apply.
- Per-event channel allow-lists via `/log event watch`, stored in
  `extra_json.eventIncludeChannels`. One event can watch a dedicated channel or
  category while the rest of the guild keeps its normal allow-list; `clear`
  restores the guild list.
- Per-event delivery modes via `/log event delivery`, stored in
  `extra_json.eventDelivery`. One event can stay an embed while the guild uses
  plain text, flatten only that event, or prefer the webhook for it; `default`
  restores guild behavior.
- Per-event history toggles via `/log event history`, stored in
  `extra_json.eventHistory`. `on` keeps one event in history when guild
  `store_history` is off, `off` skips a noisy event while the rest keep the
  guild setting, and `default` removes the override.
- Per-event redaction overrides via `/log event redact`, stored in
  `extra_json.eventRedact`. One event can strip URLs, mentions, emails, or
  invites while the guild keeps its default, or keep a field the guild
  redacts. Always-on secret-token patterns cannot be disabled.
- Optional quiet-day scheduling via `/log set name:quiet_days value:mon,tue`.
  The existing quiet window can now apply only on selected local weekdays;
  `all` or `clear` restores every-day behavior.
- Dashboard event/time filters: `/api/events` accepts validated `event` and
  `since` parameters, and the page exposes event-key and recency controls.
- `/log event reset` clears color, cooldown, digest, actor, quiet-bypass,
  channel allow-list, delivery, history, and redaction overrides for one event
  without touching its route, channel, or guild defaults.
- All 18 locale packs now translate the `/log export` and `/log import` replies;
  a placeholder-consistency test keeps future additions honest.
- `/log import` now resets every importable setting to `null` before applying
  the file, so omitted settings fall back to env defaults instead of the target
  guild's old values. Missing `mention_role` ids are cleared and counted.
- The logger now reads `logLevel`/`logFile` from `processConfig` (while keeping
  uppercase env support), so `LOG_LEVEL` and `LOG_FILE` take effect. An
  unusable log path no longer blocks startup.
- Webhook delivery no longer fetches the route channel first, so a transient
  channel lookup failure cannot drop an event that the webhook could send.
  File/HTTP sinks also run before the Discord channel lookup.
- File/HTTP sink failures are isolated: an unwritable `FILE_SINK_DIR` no longer
  drops Discord delivery, and a failed backup path no longer throws on every
  interval.
- `npm run deploy` now applies `CONFIG_PERMISSION` from `.env` instead of the
  unset `process.env` value, so slash defaults match the configured runtime
  permission.
- SQLite backups now use better-sqlite3's online backup API, so WAL contents
  are included and a running bot produces a consistent snapshot. Overlapping
  intervals are skipped and failures are logged.
- Hot reload now reconfigures the logger, so `LOG_LEVEL` and `LOG_FILE` changes
  apply without a restart.
- Remaining hardcoded command replies (guild-only, invalid timezone, invalid hex,
  and generic errors) are translated in all 18 locale packs.
- Prefix integer options reject fractional/infinite/empty values, and history
  exports are clamped to the same 1–500 bounds as the slash command.
- Black (`0x000000`) embed colors are preserved instead of falling back to the
  default color.
- `/log color` now requires exactly six hex digits (with optional `#`) and
  rejects out-of-range or malformed values.
- `/log filter` now enforces the boolean-filter allowlist, so a prefix call
  cannot overwrite webhook credentials or other guild columns.
- `/log import` attachment downloads now have a 10-second abort timeout instead
  of hanging until the interaction expires.
- The logger safely formats circular, BigInt, and throwing values instead of
  letting a formatting error escape the log call.
- Member-join embeds now label account age as **Account created** instead of
  reusing the channel field, and the vanity/unknown invite fallbacks are
  translated in every locale pack.
- Numeric environment settings are now parsed as bounded integers, so
  fractional or negative limits cannot reach SQLite `LIMIT` clauses, queue
  checks, or embed colors.
- File/HTTP sinks now run before webhook delivery and only once per event, so a
  configured webhook no longer disables sink mirroring and a 429 retry no
  longer writes duplicate sink rows.
- Staff-channel copies now always use `channel.send`, even when the guild has a
  webhook configured, matching the documented staff-channel behavior.
- Hot reload now updates the shared process-config object in place, so the
  dispatcher and event handlers see changed queue, webhook, audit, and default
  settings instead of keeping the startup snapshot.
- `/log import` now rejects oversized `content-length` responses and stops
  streamed bodies at the 1 MiB cap instead of buffering the whole download.

### Security

- Overrode `minimatch` to `^11.0.5` for the dev-only `nodemon` dependency,
  clearing the GHSA-g3hv-75wg-m249 advisory.

## [1.0.0] - 2026-09-13

### Added

- Per-guild Discord logging bot with SQLite configuration.
- 60 event keys across 20 groups.
- Filters, quiet hours, watch lists, history, webhook delivery, and prefix commands.
- Operator manuals in 19 languages.
