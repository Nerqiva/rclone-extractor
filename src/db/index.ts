import { DATABASE_URL } from "../config";
import { EXTRA_FLAG_FIELDS } from "../extraflags";
import { encrypt, decrypt, isEncrypted, encryptionEnabled } from "../crypto";
import { TRASH } from "../archive";
import { SqliteStore } from "./sqlite";
import { PostgresStore } from "./postgres";

export interface Store {
  backend(): "sqlite" | "postgres";
  init(): Promise<void>;
  run(sql: string, params?: unknown[]): Promise<void>;
  insertReturningId(sql: string, params?: unknown[]): Promise<number>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get1<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const SECRET_KEYS = new Set(["rclone_conf", "database_url", "rclonex_archive_password"]);

export const store: Store = DATABASE_URL
  ? new PostgresStore(DATABASE_URL)
  : new SqliteStore();

const defaults: Record<string, string> = {
  scan_root: "",
  ...Object.fromEntries(EXTRA_FLAG_FIELDS.map((f) => [f.key, ""])),
  queue_max: "500",
  concurrency: "1",
  retry_cooldown_seconds: "60",
  max_archive_size: "0",
  min_archive_size: "0",
  sort_by: "path",
  sort_dir: "asc",
  trash_dir: TRASH,
  cancel: "0",
  resume: "1",
  database_url: DATABASE_URL,
  rclone_conf: "",
  last_run_id: "0",
  rclonex_archive_password_enabled: "0",
  rclonex_archive_password: "",
  rclonex_archive_buffer_size: "16777216",
  auto_skip_known: "1",
  reuse_scan: "0",
  scan_cache_key: "",
  scan_cache_state: "incomplete",
  scan_listing_ready: "0",
};

/** Settings a backup import may write; any other key in a backup is ignored. */
export const IMPORTABLE_SETTING_KEYS = new Set<string>([
  ...Object.keys(defaults),
  ...EXTRA_FLAG_FIELDS.map((f) => f.key),
  "tmp_dir", // written by the config form but not part of defaults
  "remote_flags", // legacy key, mapped into extra-flag fields on import
]);

const INIT_ATTEMPTS = 5;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function initDb(): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= INIT_ATTEMPTS; attempt++) {
    try {
      await initDbOnce();
      return;
    } catch (e) {
      lastErr = e;
      if (attempt === INIT_ATTEMPTS) break;
      const delayMs = Math.min(1000 * 2 ** (attempt - 1), 8000);
      console.warn(
        `db init attempt ${attempt}/${INIT_ATTEMPTS} failed: ${String(e)}. Retrying in ${delayMs}ms`,
      );
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

async function initDbOnce(): Promise<void> {
  await store.init();
  await migrateRunsInterrupted();
  await migrateRunsInterruptedReason();
  await migrateRunsOutcome();
  await migrateRunsErrorKind();
  await migrateRunsLastState();
  await migrateRunsLastTouch();
  await migrateRunsTrashDir();
  await migrateBackfillRunOutcome();
  await migrateDropLogs();
  await migrateDropLogLinesSeq();
  await migrateDropSessionsCreatedAt();
  await migrateRclonexArchiveBufferSize();
  await migrateArchivesLastRun();
  await migrateArchivesParts();
  await migrateArchivesStatusIndex();
  await migrateScanListing();
  await migrateRemoteFlags();

  const seen = new Set<string>();
  const existing = await store.query<{ key: string; value: string }>(
    "SELECT key, value FROM settings",
  );
  for (const row of existing) seen.add(row.key);

  for (const [key, value] of Object.entries(defaults)) {
    if (seen.has(key)) continue;
    await store.run("INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)", [
      key,
      value,
    ]);
  }

  await removeLegacyPassword();
  await migratePlaintextSecrets();
  // A SECRET_KEY set/changed after secrets were stored makes them
  // unreadable; without this an operator sees an empty app and no cause.
  if (encryptionEnabled()) {
    const unreadable: string[] = [];
    for (const row of existing) {
      if (SECRET_KEYS.has(row.key) && isEncrypted(row.value) && !decrypt(row.value)) {
        unreadable.push(row.key);
      }
    }
    if (unreadable.length) {
      console.error(
        `settings unreadable (SECRET_KEY changed or lost): ${unreadable.join(", ")}. ` +
          "re-enter them on the Configuration page",
      );
    }
  }
}

/**
 * Add the `runs.interrupted` flag (1 = the run was closed by crash recovery,
 * not finished normally). Idempotent; the fresh-install schema in schema.ts
 * already includes the column, so only pre-existing databases hit the ALTER.
 */
async function migrateRunsInterrupted(): Promise<void> {
  try {
    await store.run(
      "ALTER TABLE runs ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0",
    );
    console.log("migrated: added runs.interrupted");
  } catch (e) {
    const msg = String(e).toLowerCase();
    if (!msg.includes("duplicate") && !msg.includes("already exists")) {
      throw e;
    }
  }
}

/**
 * Add the `runs.interrupted_reason` column: why the run was closed by
 * crash recovery (NULL for runs that finished normally or predate this
 * migration). Idempotent; the fresh-install schema already includes it.
 */
async function migrateRunsInterruptedReason(): Promise<void> {
  try {
    await store.run(
      "ALTER TABLE runs ADD COLUMN interrupted_reason TEXT",
    );
    console.log("migrated: added runs.interrupted_reason");
  } catch (e) {
    const msg = String(e).toLowerCase();
    if (!msg.includes("duplicate") && !msg.includes("already exists")) {
      throw e;
    }
  }
}

/**
 * Add `runs.outcome`: one of '', finished, interrupted (user stop), killed
 * (host stopped the process: crash, SIGKILL/OOM, SIGTERM/SIGINT deploy), or
 * error (the app itself failed). Idempotent; fresh installs already have it.
 */
async function migrateRunsOutcome(): Promise<void> {
  try {
    await store.run("ALTER TABLE runs ADD COLUMN outcome TEXT NOT NULL DEFAULT ''");
    console.log("migrated: added runs.outcome");
  } catch (e) {
    const msg = String(e).toLowerCase();
    if (!msg.includes("duplicate") && !msg.includes("already exists")) {
      throw e;
    }
  }
}

/**
 * Add `runs.error_kind`: short app-error code recorded when outcome='error'
 * (no_scan_root, invalid_trash_dir, invalid_tmp_dir, listing_failed,
 * engine_error). Idempotent; fresh installs already have it.
 */
async function migrateRunsErrorKind(): Promise<void> {
  try {
    await store.run("ALTER TABLE runs ADD COLUMN error_kind TEXT");
    console.log("migrated: added runs.error_kind");
  } catch (e) {
    const msg = String(e).toLowerCase();
    if (!msg.includes("duplicate") && !msg.includes("already exists")) {
      throw e;
    }
  }
}

/**
 * Add `runs.last_archive` / `runs.last_command`: the archive and the rclone
 * command in flight when a run stopped, kept so the Progress page can show
 * them after an interruption (and after a reload). Idempotent.
 */
async function migrateRunsLastState(): Promise<void> {
  for (const column of ["last_archive", "last_command"]) {
    try {
      await store.run(`ALTER TABLE runs ADD COLUMN ${column} TEXT`);
      console.log(`migrated: added runs.${column}`);
    } catch (e) {
      const msg = String(e).toLowerCase();
      if (!msg.includes("duplicate") && !msg.includes("already exists")) {
        throw e;
      }
    }
  }
}

/**
 * Backfill outcome for runs closed before the outcome column existed. Every
 * historical interrupted=1 row was a host/process death (SIGTERM at shutdown
 * or crash/kill detected at boot), never a user stop, so they read as
 * killed. Rows with a finish time and no interrupted flag read as finished.
 */
async function migrateBackfillRunOutcome(): Promise<void> {
  await store.run(
    "UPDATE runs SET outcome='killed' WHERE outcome='' AND interrupted=1",
  );
  await store.run(
    "UPDATE runs SET outcome='finished' WHERE outcome='' AND interrupted=0 AND finished_at IS NOT NULL",
  );
}

/**
 * Drop the `logs` table, superseded by `log_lines` long ago (nothing in the
 * app ever read it; only the backup export round-tripped it).
 */
async function migrateDropLogs(): Promise<void> {
  await store.run("DROP TABLE IF EXISTS logs");
}

/**
 * Drop `log_lines.seq`: nothing read it (only a write-side MAX(seq) fed the
 * old seq allocator, which the restore path no longer uses). Dropping the
 * column also drops its dependent index on Postgres; the explicit DROP INDEX
 * keeps SQLite honest.
 */
/** Existence check that works on both backends (DROP COLUMN is not
 * supported before SQLite 3.35, so sniffing error text is not portable). */
async function columnExists(table: string, column: string): Promise<boolean> {
  if (store.backend() === "sqlite") {
    const rows = await store.query<{ name: string }>(`PRAGMA table_info(${table})`);
    return rows.some((r) => r.name === column);
  }
  const rows = await store.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? AND column_name = ?",
    [table, column],
  );
  return rows.length > 0;
}

async function migrateDropLogLinesSeq(): Promise<void> {
  await store.run("DROP INDEX IF EXISTS idx_log_lines_scope");
  if (await columnExists("log_lines", "seq")) {
    await store.run("ALTER TABLE log_lines DROP COLUMN seq");
    console.log("migrated: dropped log_lines.seq");
  }
}

/** Drop `sessions.created_at`, which the app never read. */
async function migrateDropSessionsCreatedAt(): Promise<void> {
  if (await columnExists("sessions", "created_at")) {
    await store.run("ALTER TABLE sessions DROP COLUMN created_at");
    console.log("migrated: dropped sessions.created_at");
  }
}

async function removeLegacyPassword(): Promise<void> {
  const legacy = await store.get1<{ value: string }>(
    "SELECT value FROM settings WHERE key = ?",
    ["password"],
  );
  if (!legacy) return;
  await store.run("DELETE FROM settings WHERE key = ?", ["password"]);
  console.warn(
    "removed legacy settings.password; login now uses the APP_PASSWORD environment variable only",
  );
}

/**
 * Add the `runs.last_touch_at` heartbeat: the engine bumps it while a run
 * is alive; recoverStale only reclaims runs whose heartbeat is stale, so a
 * second instance (rolling deploy / replicas) never closes a live peer's
 * run. NULL for legacy rows. Recovery falls back to started_at.
 */
async function migrateRunsLastTouch(): Promise<void> {
  if (await columnExists("runs", "last_touch_at")) return;
  await store.run("ALTER TABLE runs ADD COLUMN last_touch_at TEXT");
  console.log("migrated: added runs.last_touch_at");
}

/**
 * Pin each run to the trash_dir it started with. Crash recovery must look
 * where that run actually moved archives, not at a setting changed mid-run.
 * NULL on legacy runs means recovery falls back to the current setting.
 */
async function migrateRunsTrashDir(): Promise<void> {
  const oldColumn = await columnExists("runs", "trash_subdir");
  const newColumn = await columnExists("runs", "trash_dir");
  if (oldColumn && !newColumn) {
    await store.run("ALTER TABLE runs RENAME COLUMN trash_subdir TO trash_dir");
    console.log("migrated: renamed runs.trash_subdir to runs.trash_dir");
  } else if (!oldColumn && !newColumn) {
    await store.run("ALTER TABLE runs ADD COLUMN trash_dir TEXT");
    console.log("migrated: added runs.trash_dir");
  }
  const oldSetting = await store.get1<{ key: string }>(
    "SELECT key FROM settings WHERE key = 'trash_subdir'",
  );
  if (!oldSetting) return;
  const newSetting = await store.get1<{ key: string }>(
    "SELECT key FROM settings WHERE key = 'trash_dir'",
  );
  if (newSetting) {
    await store.run("DELETE FROM settings WHERE key = 'trash_subdir'");
  } else {
    await store.run("UPDATE settings SET key = 'trash_dir' WHERE key = 'trash_subdir'");
    console.log("migrated: renamed settings.trash_subdir to settings.trash_dir");
  }
}

/**
 * Add the `archives.last_run_id` column: which run last processed the
 * archive (NULL for archives never processed, or processed before this
 * migration). Powers the Logs page's per-run Archives tab. Idempotent; the
 * fresh-install schema already includes the column.
 */
async function migrateArchivesLastRun(): Promise<void> {
  try {
    await store.run(
      "ALTER TABLE archives ADD COLUMN last_run_id BIGINT",
    );
    console.log("migrated: added archives.last_run_id");
  } catch (e) {
    const msg = String(e).toLowerCase();
    if (!msg.includes("duplicate") && !msg.includes("already exists")) {
      throw e;
    }
  }
  try {
    await store.run(
      "CREATE INDEX IF NOT EXISTS idx_archives_last_run ON archives(last_run_id)",
    );
  } catch (e) {
    console.warn(`could not create archives.last_run_id index: ${String(e)}`);
  }
}

/**
 * Add `archives.parts`: a JSON array of companion volume paths for a
 * multivolume set. Idempotent; fresh schemas already include the column.
 */
async function migrateArchivesParts(): Promise<void> {
  try {
    await store.run(
      "ALTER TABLE archives ADD COLUMN parts TEXT NOT NULL DEFAULT '[]'",
    );
    console.log("migrated: added archives.parts");
  } catch (e) {
    const msg = String(e).toLowerCase();
    if (!msg.includes("duplicate") && !msg.includes("already exists")) throw e;
  }
}

/**
 * Rename the RcloneX sliding-window setting to rclonex_archive_buffer_size
 * (bytes; 0 = disabled). Idempotent: writes the new key only when missing,
 * then drops the legacy keys. Runs before the defaults are inserted so a
 * legacy value is upgraded instead of silently replaced by the default.
 */
async function migrateArchivesStatusIndex(): Promise<void> {
  await store.run("CREATE INDEX IF NOT EXISTS idx_archives_status ON archives(status)");
}

/**
 * Persisted listing snapshot used when the operator opts into scan reuse.
 * Fresh schemas already include the table; existing databases get it here.
 */
async function migrateScanListing(): Promise<void> {
  await store.run(
    "CREATE TABLE IF NOT EXISTS scan_listing(path TEXT PRIMARY KEY, size BIGINT NOT NULL, captured_at TEXT NOT NULL)",
  );
}

async function migrateRclonexArchiveBufferSize(): Promise<void> {
  const rows = await store.query<{ key: string; value: string }>(
    "SELECT key, value FROM settings WHERE key IN ('rclonex_window_size_enabled', 'rclonex_window_size', 'rclonex_archive_buffer_size')",
  );
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const hasLegacy = map.has("rclonex_window_size_enabled") || map.has("rclonex_window_size");
  if (!map.has("rclonex_archive_buffer_size") && hasLegacy) {
    const enabled = map.get("rclonex_window_size_enabled") === "1";
    const bytes = Number(map.get("rclonex_window_size") ?? "0");
    const storeVal =
      enabled && Number.isFinite(bytes) && bytes > 0 ? String(Math.floor(bytes)) : "0";
    await store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)",
      ["rclonex_archive_buffer_size", storeVal],
    );
    console.log(
      `migrated: rclonex_archive_buffer_size=${storeVal} (from rclonex_window_size)`,
    );
  }
  if (hasLegacy) {
    await store.run(
      "DELETE FROM settings WHERE key IN ('rclonex_window_size_enabled', 'rclonex_window_size')",
    );
  }
}

/**
 * Move the legacy single remote_flags value into the commands that used
 * it (promote, downloads). Runs before defaults are inserted so an
 * empty default cannot hide the legacy value. Copy-if-empty keeps a value a
 * user already set; the legacy key is removed on every path. Idempotent.
 */
async function migrateRemoteFlags(): Promise<void> {
  const legacy = await store.get1<{ value: string }>(
    "SELECT value FROM settings WHERE key = ?",
    ["remote_flags"],
  );
  if (!legacy) return;
  if (legacy.value) {
    for (const field of EXTRA_FLAG_FIELDS.filter((f) => f.fromLegacyRemoteFlags)) {
      const existing = await store.get1<{ value: string }>(
        "SELECT value FROM settings WHERE key = ?",
        [field.key],
      );
      if (existing && existing.value) continue;
      await store.run(
        "INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)",
        [field.key, legacy.value],
      );
      console.log(`migrated: ${field.key} from remote_flags`);
    }
  }
  await store.run("DELETE FROM settings WHERE key = ?", ["remote_flags"]);
  console.log("migrated: removed legacy remote_flags setting");
}

async function migratePlaintextSecrets(): Promise<void> {
  const rows = await store.query<{ key: string; value: string }>(
    "SELECT key, value FROM settings",
  );
  if (!encryptionEnabled()) {
    const anySecret = rows.some(
      (r) => SECRET_KEYS.has(r.key) && r.value && !isEncrypted(r.value),
    );
    if (anySecret) {
      console.warn("encryption disabled: secrets stored in plaintext (set SECRET_KEY)");
    }
    return;
  }
  for (const row of rows) {
    if (!SECRET_KEYS.has(row.key)) continue;
    if (!row.value || isEncrypted(row.value)) continue;
    await store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)",
      [row.key, encrypt(row.value)],
    );
    console.log(`encrypted existing secret: ${row.key}`);
  }
}

export async function getSetting(
  key: string,
  fallback?: string,
): Promise<string | undefined> {
  const row = await store.get1<{ value: string }>(
    "SELECT value FROM settings WHERE key = ?",
    [key],
  );
  if (!row) return fallback;
  const value = isEncrypted(row.value) ? decrypt(row.value) : row.value;
  return value ?? fallback;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const stored = SECRET_KEYS.has(key) ? encrypt(value) : value;
  await store.run(
    "INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)",
    [key, stored],
  );
}

export async function allSettings(): Promise<Record<string, string>> {
  const rows = await store.query<{ key: string; value: string }>(
    "SELECT key, value FROM settings",
  );
  const out: Record<string, string> = {};
  for (const r of rows) {
    out[r.key] = isEncrypted(r.value) ? (decrypt(r.value) ?? "") : r.value;
  }
  return out;
}
