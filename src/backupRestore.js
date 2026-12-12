const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Database = require("better-sqlite3");
const { openDb } = require("./db");

function databasePath(cwd, env) {
  const configured = env && env.DATABASE_PATH ? env.DATABASE_PATH : "./data/logyazicam.sqlite";
  return path.resolve(cwd, configured);
}

function stamp(now) {
  return new Date(now)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z")
    .replace("T", "-");
}

function uniquePath(base) {
  if (!fs.existsSync(base)) return base;
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`could not find an available backup path for ${base}`);
}

function requireFile(file, label) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new Error(`${label} does not exist: ${file}`);
  }
  if (!stat.isFile()) throw new Error(`${label} is not a file: ${file}`);
}

function sameFile(first, second) {
  try {
    return fs.realpathSync(first) === fs.realpathSync(second);
  } catch {
    return path.resolve(first) === path.resolve(second);
  }
}

// A valid SQLite file from another application passes integrity_check but
// carries none of the tables this bot queries. Checking the table names alone
// is not enough either: a foreign schema can reuse the names with the wrong
// columns, and openDb() would then keep those unusable tables and the bot would
// fail on the first query. Require the sentinel columns each core table needs.
const REQUIRED_SCHEMA = {
  guilds: ["id", "locale", "updated_at"],
  event_routes: ["guild_id", "event_key", "enabled", "channel_id"],
  ignores: ["guild_id", "kind", "target_id"],
  history: ["guild_id", "event_key", "payload", "created_at"],
};
const REQUIRED_TABLES = Object.keys(REQUIRED_SCHEMA);

function verifySqlite(file, DatabaseImpl = Database) {
  const db = new DatabaseImpl(file, { readonly: true, fileMustExist: true });
  try {
    const result = db.pragma("integrity_check", { simple: true });
    if (result !== "ok") {
      const detail = String(result).split("\n")[0];
      throw new Error(`integrity_check failed: ${detail}`);
    }
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    const missing = REQUIRED_TABLES.filter((name) => !tables.has(name));
    if (missing.length) {
      throw new Error(`not a LogYazicam database (missing table: ${missing.join(", ")})`);
    }
    for (const [table, requiredColumns] of Object.entries(REQUIRED_SCHEMA)) {
      const columns = new Set(
        db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => row.name),
      );
      const missingColumns = requiredColumns.filter((name) => !columns.has(name));
      if (missingColumns.length) {
        throw new Error(
          `not a LogYazicam database (table ${table} is missing column: ${missingColumns.join(", ")})`,
        );
      }
    }
  } finally {
    db.close();
  }
}

function snapshotSidecars(file) {
  return [`${file}-wal`, `${file}-shm`];
}

async function removeFile(file) {
  await fs.promises.rm(file, { force: true }).catch(() => {});
}

async function removeStaged(staged) {
  for (const candidate of [staged, ...snapshotSidecars(staged)]) {
    await removeFile(candidate);
  }
}

function firstExistingAncestor(directory) {
  let current = directory;
  for (;;) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

async function removeEmptyDirectories(directory, stopAt) {
  let current = directory;
  while (current !== stopAt) {
    try {
      await fs.promises.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

// Copy the standalone bytes to a staging file. The main file of a live WAL
// database does not contain the schema or rows still in the log, so copy the
// `-wal` sibling as well. The `-shm` file is only a rebuildable index and is
// deliberately not copied: pairing it with a different WAL generation would be
// worse than letting SQLite rebuild it. Reading the source (never opening it)
// also keeps a read-only source directory from being written to.
async function copySnapshot(source, staged) {
  await fs.promises.copyFile(source, staged);
  const wal = `${source}-wal`;
  if (fs.existsSync(wal)) {
    await fs.promises.copyFile(wal, `${staged}-wal`);
  }
  // A read-only input file is still restorable; the staged copy and the target
  // it becomes must be writable by the owner.
  const stat = await fs.promises.stat(staged);
  await fs.promises.chmod(staged, (stat.mode & 0o777) | 0o200);
}

// Fold the copied WAL into the staged main file and leave a standalone snapshot
// in journal_mode=DELETE, so renaming only the main file cannot lose tables or
// rows that existed only in the log.
async function normalizeStaged(staged) {
  const db = new Database(staged);
  try {
    db.pragma("journal_mode = DELETE");
  } finally {
    db.close();
  }
  for (const candidate of snapshotSidecars(staged)) {
    await removeFile(candidate);
  }
}

async function stageSnapshot(source, target) {
  const directory = path.dirname(target);
  const ancestor = firstExistingAncestor(directory);
  await fs.promises.mkdir(directory, { recursive: true });
  const staged = path.join(
    directory,
    `.${path.basename(target)}.restore-${process.pid}-${Date.now()}-${crypto
      .randomBytes(4)
      .toString("hex")}.tmp`,
  );

  try {
    await copySnapshot(source, staged);
    await normalizeStaged(staged);
    // Validate exactly the bytes that will replace the target, after the WAL
    // has been folded in. This also closes the verify→copy TOCTOU window.
    verifySqlite(staged);
    const handle = await fs.promises.open(staged, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    return staged;
  } catch (error) {
    await removeStaged(staged);
    await removeEmptyDirectories(directory, ancestor);
    throw error;
  }
}

async function swapStaged(staged, target) {
  await fs.promises.rename(staged, target);
  // A renamed standalone snapshot must not inherit an old WAL/SHM pair.
  for (const candidate of snapshotSidecars(target)) {
    await removeFile(candidate);
  }
}

async function atomicReplace(source, target) {
  const staged = await stageSnapshot(source, target);
  try {
    await swapStaged(staged, target);
  } catch (error) {
    await removeStaged(staged);
    throw error;
  }
}

async function backupDatabase({ cwd = process.cwd(), env = process.env, out, now = Date.now() } = {}) {
  const source = databasePath(cwd, env);
  requireFile(source, "database");

  const destination = out
    ? path.resolve(cwd, out)
    : uniquePath(path.join(path.dirname(source), `logyazicam-backup-${stamp(now)}.sqlite`));

  if (sameFile(source, destination)) {
    throw new Error("backup destination must differ from the live database");
  }

  const db = openDb(source);
  try {
    await db.backupTo(destination);
  } finally {
    db.raw.close();
  }
  return { source, destination };
}

async function restoreDatabase({
  cwd = process.cwd(),
  env = process.env,
  file,
  force = false,
  now = Date.now(),
} = {}) {
  if (!file) throw new Error("restore file is required");

  const target = databasePath(cwd, env);
  const source = path.resolve(cwd, file);
  requireFile(source, "restore file");

  if (sameFile(source, target)) {
    throw new Error("restore file must differ from the live database");
  }

  const targetExists = fs.existsSync(target);
  if (targetExists) {
    requireFile(target, "target database");
    if (!force) {
      throw new Error(`target database already exists: ${target}; pass --force to replace it`);
    }
  }

  // Stage and validate before taking an auto-backup or touching the target, so
  // a rejected file leaves the live database byte-identical and writes nothing.
  const staged = await stageSnapshot(source, target);

  try {
    let autoBackup = null;
    if (targetExists) {
      autoBackup = uniquePath(`${target}.bak-${stamp(now)}`);
      const db = openDb(target);
      let backupError = null;
      try {
        await db.backupTo(autoBackup);
      } catch (error) {
        backupError = error;
      } finally {
        db.raw.close();
      }
      if (backupError) {
        await removeFile(autoBackup);
        throw backupError;
      }
    }

    await swapStaged(staged, target);
    return { source, target, autoBackup };
  } catch (error) {
    await removeStaged(staged);
    throw error;
  }
}

module.exports = {
  databasePath,
  backupDatabase,
  restoreDatabase,
  verifySqlite,
  atomicReplace,
  stamp,
};
