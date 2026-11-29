import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-log-retention-"));
delete process.env.DATABASE_URL;

let store: typeof import("../src/db").store;
let pruneOldLogs: typeof import("../src/log").pruneOldLogs;

function lines(): Promise<{ id: number; line: string }[]> {
  return store.query<{ id: number; line: string }>(
    "SELECT id, line FROM log_lines ORDER BY id ASC",
  );
}

beforeAll(async () => {
  const db = await import("../src/db");
  store = db.store;
  await db.initDb();
  pruneOldLogs = (await import("../src/log")).pruneOldLogs;
});

test("retention removes at most one bounded batch of the oldest rows", async () => {
  await store.run("DELETE FROM log_lines");
  const ts = new Date().toISOString();
  for (let i = 0; i < 6; i++) {
    await store.run(
      "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES('run', 1, 'main', ?, NULL, ?)",
      [ts, `old-${i}`],
    );
  }
  expect(await pruneOldLogs({ keep: 3, batch: 2 })).toBe(2);
  expect((await lines()).map((r) => r.line)).toEqual(["old-2", "old-3", "old-4", "old-5"]);
  expect(await pruneOldLogs({ keep: 3, batch: 2 })).toBe(1);
  expect((await lines()).map((r) => r.line)).toEqual(["old-3", "old-4", "old-5"]);
});

test("retention never deletes log lines belonging to an active run", async () => {
  await store.run("DELETE FROM log_lines");
  await store.run("DELETE FROM archives");
  await store.run("DELETE FROM archive_listing_items");
  await store.run("DELETE FROM archive_listings");
  await store.run("DELETE FROM runs");
  const ts = new Date().toISOString();
  await store.run("INSERT INTO runs(id, started_at, total) VALUES(1, ?, 0)", [ts]);
  await store.run("INSERT INTO runs(id, started_at, total) VALUES(2, ?, 0)", [ts]);
  await store.run(
    "INSERT INTO archives(id, path, size, status, created_at, updated_at, last_run_id) VALUES(500, 'active/a.zip', 1, 'queued', ?, ?, 2)",
    [ts, ts],
  );
  const insert = async (scope: string, refId: number, kind: string, line: string) =>
    store.run(
      "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES(?, ?, ?, ?, NULL, ?)",
      [scope, refId, kind, ts, line],
    );
  await insert("run", 1, "main", "finished-run-old");
  await insert("run", 2, "main", "active-run-old");
  await insert("archive", 500, "extract", "active-archive-old");
  await insert("run", 1, "main", "finished-run-new");
  await insert("run", 2, "main", "active-run-new");

  // keep=2 puts the cutoff at the third-newest row; the active run and the
  // archive it owns must survive even though they sit below that cutoff.
  expect(await pruneOldLogs({ keep: 2, batch: 10, activeRunIds: [2] })).toBe(1);
  const remaining = (await lines()).map((r) => r.line);
  expect(remaining).toContain("active-run-old");
  expect(remaining).toContain("active-archive-old");
  expect(remaining).toContain("active-run-new");
  expect(remaining).toContain("finished-run-new");
  expect(remaining).not.toContain("finished-run-old");
});

test("retention does nothing when the history is already under the limit", async () => {
  await store.run("DELETE FROM log_lines");
  expect(await pruneOldLogs({ keep: 100 })).toBe(0);
  expect((await lines()).length).toBe(0);
});
