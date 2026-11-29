import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-finalize-run-"));
delete process.env.DATABASE_URL;

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");

beforeAll(async () => {
  db = await import("../src/db");
  await db.initDb();
  engine = await import("../src/engine");
});

test("finalizeCurrentRun closes this process's run as killed", async () => {
  const ts = new Date().toISOString();
  await db.store.run(
    "INSERT INTO runs(id, started_at, finished_at, last_touch_at, total, done, failed, skipped, interrupted) VALUES(?, ?, NULL, ?, 0,0,0,0,0)",
    [77, ts, ts],
  );
  await db.store.run(
    "INSERT OR REPLACE INTO archives(id, path, size, status, error_kind, created_at, updated_at, last_run_id) VALUES(?, 'finalize.zip', 1, 'processing', NULL, ?, ?, ?)",
    [88, ts, ts, 77],
  );
  engine.engineState.runId = 77;

  const n = await engine.finalizeCurrentRun("shutdown probe");
  expect(n).toBe(1);

  const run = await db.store.get1<{
    finished_at: string | null;
    outcome: string;
    last_touch_at: string;
  }>("SELECT finished_at, outcome, last_touch_at FROM runs WHERE id=77");
  expect(run?.finished_at).toBeTruthy();
  expect(run?.outcome).toBe("killed");
  expect(run?.last_touch_at).toBe(new Date(0).toISOString());
  const archive = await db.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE id=88",
  );
  expect(archive?.status).toBe("queued");
});
