import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  toPgPlaceholders,
  toPgInsert,
  sqlite_schema,
  pg_schema,
} from "../src/db/schema";

const reviewColumnNames = [
  "review_state",
  "review_decision",
  "review_decided_at",
  "files_total",
  "files_extracted",
  "files_failed",
  "review_data_path",
];

test("placeholder conversion", () => {
  expect(toPgPlaceholders("SELECT * FROM t WHERE a=? AND b=?")).toBe(
    "SELECT * FROM t WHERE a=$1 AND b=$2",
  );
  expect(toPgPlaceholders("SELECT 1")).toBe("SELECT 1");
});

test("insert or ignore -> on conflict do nothing", () => {
  expect(
    toPgInsert("INSERT OR IGNORE INTO archives(path) VALUES(?)"),
  ).toBe("INSERT INTO archives(path) VALUES(?) ON CONFLICT DO NOTHING");
});

test("insert or replace settings -> upsert", () => {
  expect(
    toPgInsert("INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)"),
  ).toBe(
    "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  );
});

test("insert or replace archives -> conflict on path", () => {
  const out = toPgInsert(
    "INSERT OR REPLACE INTO archives(id, path, size, status, error_kind, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
  );
  expect(out).toContain("ON CONFLICT(path) DO UPDATE SET");
});

test("pg archive upsert carries every review column", () => {
  const out = toPgInsert(
    "INSERT OR REPLACE INTO archives(id, path, size, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)",
  );
  for (const column of reviewColumnNames) {
    expect(out).toContain(`${column}=excluded.${column}`);
  }
});

test("pg runs upsert carries the app dir column", () => {
  const out = toPgInsert(
    "INSERT OR REPLACE INTO runs(id, started_at) VALUES(?, ?)",
  );
  expect(out).toContain(
    "rclone_extractor_app_dir=excluded.rclone_extractor_app_dir",
  );
});

test("both schemas carry the app dir and review columns", () => {
  for (const schema of [sqlite_schema, pg_schema]) {
    expect(schema).toContain("rclone_extractor_app_dir TEXT");
    expect(schema).not.toContain("trash_dir");
    expect(schema).not.toContain("trash_subdir");
    for (const column of reviewColumnNames) {
      expect(schema).toContain(`${column} `);
    }
  }
});

test("both schemas carry the archive listing tables and their indexes", () => {
  for (const schema of [sqlite_schema, pg_schema]) {
    expect(schema).toContain("CREATE TABLE IF NOT EXISTS archive_listings(");
    expect(schema).toContain("scan_root TEXT NOT NULL UNIQUE");
    expect(schema).toContain("CREATE TABLE IF NOT EXISTS archive_listing_items(");
    expect(schema).toContain("archive_id TEXT PRIMARY KEY");
    expect(schema).toContain("idx_listing_items_listing");
  }
});

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-db-"));
delete process.env.DATABASE_URL;

let db: typeof import("../src/db");

beforeAll(async () => {
  db = await import("../src/db");
  await db.initDb();
});

async function addArchive(id: number, path: string): Promise<void> {
  await db.store.run(
    "INSERT INTO archives(id, path, size, status, created_at, updated_at) VALUES(?, ?, 1, 'done', 't', 't')",
    [id, path],
  );
}

test("accept decision moves a row from awaiting to applied", async () => {
  const id = 910001;
  await addArchive(id, "db-review/accept.zip");
  expect(
    await db.setAwaitingReview(
      id,
      { total: 4, extracted: 4, failed: 0 },
      ".Rclone-Extractor-tmp/extrated-data/910001",
      5,
    ),
  ).toBe(true);

  const awaiting = (await db.listAwaitingReview(5)).find((r) => r.id === id);
  expect(awaiting?.review_state).toBe("awaiting_review");
  expect(awaiting?.files_total).toBe(4);
  expect(awaiting?.files_extracted).toBe(4);
  expect(awaiting?.files_failed).toBe(0);
  expect(awaiting?.review_data_path).toBe(
    ".Rclone-Extractor-tmp/extrated-data/910001",
  );

  expect(await db.requestReviewDecision(id, "accept")).toBe(true);
  expect(await db.requestReviewDecision(id, "reject")).toBe(false);
  const pending = (await db.listPendingReviews()).find((r) => r.id === id);
  expect(pending?.review_state).toBe("pending");
  expect(pending?.review_decision).toBe("accept");
  expect(pending?.review_decided_at).not.toBeNull();
  expect(
    (await db.listAwaitingReview(5)).some((r) => r.id === id),
  ).toBe(false);

  expect(await db.claimReviewDecision(id)).toBe(true);
  expect(await db.claimReviewDecision(id)).toBe(false);
  await db.markReviewApplied(id, "done", null);
  expect(
    (await db.listPendingReviews()).some((r) => r.id === id),
  ).toBe(false);

  const history = (await db.listReviewHistory(5)).find((r) => r.id === id);
  expect(history?.review_state).toBe("applied");
  expect(history?.review_decision).toBe("accept");
  const stored = await db.store.get1<{
    status: string;
    error_kind: string | null;
  }>("SELECT status, error_kind FROM archives WHERE id = ?", [id]);
  expect(stored?.status).toBe("done");
  expect(stored?.error_kind).toBeNull();
  expect(
    await db.setAwaitingReview(
      id,
      { total: 1, extracted: 1, failed: 0 },
      "again",
      5,
    ),
  ).toBe(false);
});

test("reject decision survives a reset of an unapplied claim", async () => {
  const id = 910002;
  await addArchive(id, "db-review/reject.zip");
  expect(
    await db.setAwaitingReview(
      id,
      { total: 10, extracted: 1, failed: 9 },
      ".Rclone-Extractor-tmp/extrated-data/910002",
      6,
    ),
  ).toBe(true);
  expect(await db.requestReviewDecision(id, "reject")).toBe(true);
  expect(await db.claimReviewDecision(id)).toBe(true);
  await db.store.run(
    "UPDATE archives SET updated_at = ? WHERE id = ?",
    [new Date(Date.now() - 10 * 60 * 1000).toISOString(), id],
  );
  const freshId = 910003;
  await addArchive(freshId, "db-review/fresh.zip");
  expect(
    await db.setAwaitingReview(
      freshId,
      { total: 1, extracted: 1, failed: 0 },
      ".Rclone-Extractor-tmp/extrated-data/910003",
      6,
    ),
  ).toBe(true);
  expect(await db.requestReviewDecision(freshId, "accept")).toBe(true);
  expect(await db.claimReviewDecision(freshId)).toBe(true);

  await db.resetReviewApplying();
  const recovered = (await db.listPendingReviews()).find((r) => r.id === id);
  expect(recovered?.review_state).toBe("pending");
  expect(recovered?.review_decision).toBe("reject");
  expect(
    (await db.listPendingReviews()).some((r) => r.id === freshId),
  ).toBe(false);
  const fresh = await db.store.get1<{ review_state: string }>(
    "SELECT review_state FROM archives WHERE id = ?",
    [freshId],
  );
  expect(fresh?.review_state).toBe("applying");

  expect(await db.claimReviewDecision(id)).toBe(true);
  await db.markReviewApplied(id, "failed", "review_rejected");
  const history = (await db.listReviewHistory(6)).find((r) => r.id === id);
  expect(history?.review_state).toBe("applied");
  const stored = await db.store.get1<{
    status: string;
    error_kind: string | null;
  }>("SELECT status, error_kind FROM archives WHERE id = ?", [id]);
  expect(stored?.status).toBe("failed");
  expect(stored?.error_kind).toBe("review_rejected");
});

test("setAwaitingReview returns false for a missing row", async () => {
  expect(
    await db.setAwaitingReview(
      919999,
      { total: 1, extracted: 1, failed: 0 },
      "nowhere",
      7,
    ),
  ).toBe(false);
});
