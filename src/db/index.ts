import { DATABASE_URL } from "../config";
import { extra_flag_fields } from "../extraflags";
import { encrypt, decrypt, isEncrypted, encryptionEnabled } from "../crypto";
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

export const secret_keys = new Set(["rclone_conf", "database_url", "rclonex_archive_password"]);

export const store: Store = DATABASE_URL
  ? new PostgresStore(DATABASE_URL)
  : new SqliteStore();

const defaults: Record<string, string> = {
  scan_root: "",
  ...Object.fromEntries(extra_flag_fields.map((f) => [f.key, ""])),
  queue_max: "500",
  concurrency: "1",
  retry_cooldown_seconds: "60",
  inspection_delay_minutes: "10",
  max_archive_size: "0",
  min_archive_size: "0",
  sort_by: "path",
  sort_dir: "asc",
  cancel: "0",
  reuse_archive_listing: "1",
  database_url: DATABASE_URL,
  rclone_conf: "",
  last_run_id: "0",
  rclonex_archive_password_enabled: "0",
  rclonex_archive_password: "",
  rclonex_archive_buffer_size: "16777216",
};

export const importable_setting_keys = new Set<string>([
  ...Object.keys(defaults),
  ...extra_flag_fields.map((f) => f.key),
  "tmp_dir",
  "remote_flags",
  "rclone_extractor_app_dir",
]);

const init_attempts = 5;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function initDb(): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= init_attempts; attempt++) {
    try {
      await initDbOnce();
      return;
    } catch (e) {
      lastErr = e;
      if (attempt === init_attempts) break;
      const delayMs = Math.min(1000 * 2 ** (attempt - 1), 8000);
      console.warn(
        `db init attempt ${attempt}/${init_attempts} failed: ${String(e)}. Retrying in ${delayMs}ms`,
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
  await migrateRunsAppDir();
  await migrateBackfillRunOutcome();
  await migrateDropLogs();
  await migrateDropLogLinesSeq();
  await migrateDropSessionsCreatedAt();
  await migrateRclonexArchiveBufferSize();
  await migrateArchivesLastRun();
  await migrateArchivesParts();
  await migrateArchivesReviewColumns();
  await migrateArchivesStatusIndex();
  await migrateScanListing();
  await migrateArchiveListings();
  await migrateStatusNames();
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
  if (encryptionEnabled()) {
    const unreadable: string[] = [];
    for (const row of existing) {
      if (secret_keys.has(row.key) && isEncrypted(row.value) && !decrypt(row.value)) {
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

async function migrateBackfillRunOutcome(): Promise<void> {
  await store.run(
    "UPDATE runs SET outcome='killed' WHERE outcome='' AND interrupted=1",
  );
  await store.run(
    "UPDATE runs SET outcome='finished' WHERE outcome='' AND interrupted=0 AND finished_at IS NOT NULL",
  );
}

async function migrateDropLogs(): Promise<void> {
  await store.run("DROP TABLE IF EXISTS logs");
}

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

async function migrateRunsLastTouch(): Promise<void> {
  if (await columnExists("runs", "last_touch_at")) return;
  await store.run("ALTER TABLE runs ADD COLUMN last_touch_at TEXT");
  console.log("migrated: added runs.last_touch_at");
}

async function migrateRunsAppDir(): Promise<void> {
  if (!(await columnExists("runs", "rclone_extractor_app_dir"))) {
    if (await columnExists("runs", "trash_dir")) {
      await store.run(
        "ALTER TABLE runs RENAME COLUMN trash_dir TO rclone_extractor_app_dir",
      );
    } else if (await columnExists("runs", "trash_subdir")) {
      await store.run(
        "ALTER TABLE runs RENAME COLUMN trash_subdir TO rclone_extractor_app_dir",
      );
    } else {
      await store.run("ALTER TABLE runs ADD COLUMN rclone_extractor_app_dir TEXT");
    }
  }
  const rows = await store.query<{ key: string; value: string }>(
    "SELECT key, value FROM settings WHERE key IN ('trash_subdir', 'trash_dir', 'rclone_extractor_app_dir')",
  );
  const values = new Map(rows.map((r) => [r.key, r.value]));
  if (!values.has("rclone_extractor_app_dir")) {
    let legacy: string | undefined;
    for (const key of ["trash_subdir", "trash_dir"]) {
      const value = values.get(key);
      if (value !== undefined) legacy = value;
    }
    if (legacy !== undefined) {
      await store.run(
        "INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)",
        ["rclone_extractor_app_dir", legacy],
      );
    }
  }
  await store.run("DELETE FROM settings WHERE key IN ('trash_subdir', 'trash_dir')");
}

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

const reviewColumnDefinitions = [
  "review_state TEXT NOT NULL DEFAULT ''",
  "review_decision TEXT",
  "review_decided_at TEXT",
  "files_total INTEGER NOT NULL DEFAULT 0",
  "files_extracted INTEGER NOT NULL DEFAULT 0",
  "files_failed INTEGER NOT NULL DEFAULT 0",
  "review_data_path TEXT NOT NULL DEFAULT ''",
];

async function migrateArchivesReviewColumns(): Promise<void> {
  for (const definition of reviewColumnDefinitions) {
    const name = definition.split(" ")[0];
    if (await columnExists("archives", name)) continue;
    await store.run(`ALTER TABLE archives ADD COLUMN ${definition}`);
  }
}

async function migrateArchivesStatusIndex(): Promise<void> {
  await store.run("CREATE INDEX IF NOT EXISTS idx_archives_status ON archives(status)");
}

async function migrateScanListing(): Promise<void> {
  await store.run(
    "CREATE TABLE IF NOT EXISTS scan_listing(path TEXT PRIMARY KEY, size BIGINT NOT NULL, captured_at TEXT NOT NULL)",
  );
}

async function migrateArchiveListings(): Promise<void> {
  const tables =
    store.backend() === "postgres"
      ? [
          "CREATE TABLE IF NOT EXISTS archive_listings(id BIGSERIAL PRIMARY KEY, scan_root TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL, next_index INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
          "CREATE TABLE IF NOT EXISTS archive_listing_items(archive_id TEXT PRIMARY KEY, listing_id BIGINT NOT NULL, path TEXT NOT NULL, size BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
        ]
      : [
          "CREATE TABLE IF NOT EXISTS archive_listings(id INTEGER PRIMARY KEY AUTOINCREMENT, scan_root TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL, next_index INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
          "CREATE TABLE IF NOT EXISTS archive_listing_items(archive_id TEXT PRIMARY KEY, listing_id INTEGER NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
        ];
  for (const sql of tables) await store.run(sql);
  await store.run(
    "CREATE INDEX IF NOT EXISTS idx_listing_items_listing ON archive_listing_items(listing_id, path)",
  );
  await store.run(
    "CREATE INDEX IF NOT EXISTS idx_listing_items_path ON archive_listing_items(path)",
  );
  await store.run(
    "CREATE INDEX IF NOT EXISTS idx_listings_updated ON archive_listings(updated_at)",
  );
}

async function migrateStatusNames(): Promise<void> {
  await store.run("UPDATE archives SET status='processing' WHERE status='extracting'");
  await store.run("UPDATE archives SET status='auto_skipped' WHERE status='skipped'");
  await store.run(
    "UPDATE archives SET status='partially_extracted' WHERE status='done' AND review_state='applied' AND review_decision='accept'",
  );
  await store.run(
    "DELETE FROM settings WHERE key IN ('reuse_scan', 'scan_cache_key', 'scan_cache_state', 'scan_listing_ready', 'resume', 'auto_skip_known', 'listing_retention_days')",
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

async function migrateRemoteFlags(): Promise<void> {
  const legacy = await store.get1<{ value: string }>(
    "SELECT value FROM settings WHERE key = ?",
    ["remote_flags"],
  );
  if (!legacy) return;
  if (legacy.value) {
    for (const field of extra_flag_fields.filter((f) => f.fromLegacyRemoteFlags)) {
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
      (r) => secret_keys.has(r.key) && r.value && !isEncrypted(r.value),
    );
    if (anySecret) {
      console.warn("encryption disabled: secrets stored in plaintext (set SECRET_KEY)");
    }
    return;
  }
  for (const row of rows) {
    if (!secret_keys.has(row.key)) continue;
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
  const stored = secret_keys.has(key) ? encrypt(value) : value;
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

export type review_decision = "accept" | "reject";

export type review_state =
  | ""
  | "awaiting_review"
  | "pending"
  | "applying"
  | "applied";

export type review_row = {
  id: number;
  path: string;
  size: number;
  parts: string;
  last_run_id: number | null;
  error_kind: string | null;
  files_total: number;
  files_extracted: number;
  files_failed: number;
  review_state: review_state;
  review_decision: review_decision | null;
  review_data_path: string;
  review_decided_at: string | null;
  created_at: string;
  updated_at: string;
};

const reviewColumns =
  "id, path, size, parts, last_run_id, error_kind, files_total, files_extracted, files_failed, review_state, review_decision, review_data_path, review_decided_at, created_at, updated_at";

export async function listAwaitingReview(runId: number): Promise<review_row[]> {
  return store.query<review_row>(
    `SELECT ${reviewColumns} FROM archives WHERE last_run_id = ? AND review_state = 'awaiting_review' ORDER BY id`,
    [runId],
  );
}

export async function listReviewHistory(runId: number): Promise<review_row[]> {
  return store.query<review_row>(
    `SELECT ${reviewColumns} FROM archives WHERE last_run_id = ? AND review_state = 'applied' ORDER BY id`,
    [runId],
  );
}

export async function listPendingReviews(): Promise<review_row[]> {
  return store.query<review_row>(
    `SELECT ${reviewColumns} FROM archives WHERE review_state = 'pending' ORDER BY id`,
  );
}

export async function requestReviewDecision(
  id: number,
  decision: review_decision,
): Promise<boolean> {
  const now = new Date().toISOString();
  const row = await store.get1<{ review_state: review_state }>(
    "UPDATE archives SET review_state = 'pending', review_decision = ?, review_decided_at = ?, updated_at = ? WHERE id = ? AND review_state = 'awaiting_review' RETURNING review_state",
    [decision, now, now, id],
  );
  return row !== null;
}

export async function claimReviewDecision(id: number): Promise<boolean> {
  const row = await store.get1<{ review_state: review_state }>(
    "UPDATE archives SET review_state = 'applying', updated_at = ? WHERE id = ? AND review_state = 'pending' RETURNING review_state",
    [new Date().toISOString(), id],
  );
  return row !== null;
}

function mirrorListingStatus(id: number, status: string, ts: string): Promise<void> {
  return store.run(
    "UPDATE archive_listing_items SET status = ?, updated_at = ? WHERE path = (SELECT path FROM archives WHERE id = ?)",
    [status, ts, id],
  );
}

export async function markReviewApplied(
  id: number,
  status: string,
  errorKind: string | null,
): Promise<void> {
  const ts = new Date().toISOString();
  await store.run(
    "UPDATE archives SET review_state = 'applied', status = ?, error_kind = ?, updated_at = ? WHERE id = ? AND review_state = 'applying'",
    [status, errorKind, ts, id],
  );
  await mirrorListingStatus(id, status, ts);
}

/** One write path for a processing status, mirrored onto the listing item. */
export async function setArchiveStatus(
  id: number,
  status: string,
  errorKind?: string | null,
  onlyIfStatusNotIn: string[] = [],
): Promise<boolean> {
  const ts = new Date().toISOString();
  return store.transaction(async (tx) => {
    if (onlyIfStatusNotIn.length > 0) {
      const ph = onlyIfStatusNotIn.map(() => "?").join(", ");
      const current = await tx.get1<{ status: string }>(
        `SELECT status FROM archives WHERE id = ? AND status NOT IN (${ph})`,
        [id, ...onlyIfStatusNotIn],
      );
      if (!current) return false;
    }
    if (errorKind === undefined) {
      await tx.run("UPDATE archives SET status = ?, updated_at = ? WHERE id = ?", [
        status,
        ts,
        id,
      ]);
    } else {
      await tx.run(
        "UPDATE archives SET status = ?, error_kind = ?, updated_at = ? WHERE id = ?",
        [status, errorKind, ts, id],
      );
    }
    await tx.run(
      "UPDATE archive_listing_items SET status = ?, updated_at = ? WHERE path = (SELECT path FROM archives WHERE id = ?)",
      [status, ts, id],
    );
    return true;
  });
}

const review_claim_ttl_ms = 2 * 60 * 1000;

export async function resetReviewApplying(): Promise<void> {
  const claims = await store.query<{ id: number; updated_at: string }>(
    "SELECT id, updated_at FROM archives WHERE review_state = 'applying'",
  );
  const now = Date.now();
  for (const claim of claims) {
    const at = Date.parse(String(claim.updated_at ?? ""));
    if (Number.isFinite(at) && now - at < review_claim_ttl_ms) continue;
    await store.run(
      "UPDATE archives SET review_state = 'pending' WHERE id = ? AND review_state = 'applying'",
      [claim.id],
    );
  }
}

export async function setAwaitingReview(
  id: number,
  counts: { total: number; extracted: number; failed: number },
  reviewDataPath: string,
  runId: number,
): Promise<boolean> {
  const row = await store.get1<{ review_state: review_state }>(
    "UPDATE archives SET review_state = 'awaiting_review', files_total = ?, files_extracted = ?, files_failed = ?, review_data_path = ?, last_run_id = ?, updated_at = ? WHERE id = ? AND review_state <> 'applied' RETURNING review_state",
    [
      counts.total,
      counts.extracted,
      counts.failed,
      reviewDataPath,
      runId,
      new Date().toISOString(),
      id,
    ],
  );
  return row !== null;
}
