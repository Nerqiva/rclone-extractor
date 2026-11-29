import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "rx-preflight-"));
process.env.DATA_DIR = base;
delete process.env.DATABASE_URL;

const binDir = join(base, "bin");
mkdirSync(binDir, { recursive: true });
const scanRoot = join(base, "scan");
mkdirSync(scanRoot, { recursive: true });
writeFileSync(
  join(binDir, "rclone"),
  `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
exit 0
`,
  { mode: 0o755 },
);
process.env.PATH = `${binDir}:${process.env.PATH}`;

let store: typeof import("../src/db").store;
let setSetting: typeof import("../src/db").setSetting;
let runEngine: typeof import("../src/engine").runEngine;
let engineState: typeof import("../src/engine").engineState;

beforeAll(async () => {
  const db = await import("../src/db");
  store = db.store;
  setSetting = db.setSetting;
  await db.initDb();
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", join(base, "appdir"));
  const eng = await import("../src/engine");
  runEngine = eng.runEngine;
  engineState = eng.engineState;
});

test("a failure before the guarded region does not block later starts", async () => {
  const originalRun = store.run.bind(store);
  store.run = ((sql: string, params?: unknown[]) => {
    if (sql.includes("INSERT OR REPLACE INTO settings") && params?.[0] === "last_run_id") {
      throw new Error("simulated preflight DB failure");
    }
    return originalRun(sql, params);
  }) as typeof store.run;

  let threw = false;
  try {
    await runEngine();
  } catch {
    threw = true;
  } finally {
    store.run = originalRun;
  }

  expect(threw).toBe(true);
  expect(engineState.running).toBe(false);

  await runEngine();
  expect(engineState.runId).toBeGreaterThan(0);
  expect(engineState.stage).toBe("finished");
  expect(engineState.running).toBe(false);
  const row = await store.get1<{ rclone_extractor_app_dir: string | null }>(
    "SELECT rclone_extractor_app_dir FROM runs WHERE id=?",
    [engineState.runId],
  );
  expect(row?.rclone_extractor_app_dir).toBe(join(base, "appdir"));
}, 20_000);
