import { DATABASE_URL } from "../config";
import { extra_flag_fields } from "../extraflags";
import { encrypt, decrypt, isEncrypted, encryptionEnabled } from "../crypto";
import { SqliteStore } from "./sqlite";
import { PostgresStore } from "./postgres";
import { supported_archive_types } from "../archive";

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
  archive_types: JSON.stringify(supported_archive_types),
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

  if (store.backend() === "postgres") {
    await store.run("ALTER TABLE archives ADD COLUMN IF NOT EXISTS retry BOOLEAN NOT NULL DEFAULT FALSE");
  } else {
    const columns = await store.query<{ name: string }>("PRAGMA table_info(archives)");
    if (!columns.some((column) => column.name === "retry")) {
      await store.run("ALTER TABLE archives ADD COLUMN retry INTEGER NOT NULL DEFAULT 0");
    }
  }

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
