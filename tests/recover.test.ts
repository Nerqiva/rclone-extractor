import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-recover-"));
delete process.env.DATABASE_URL;

let store: typeof import("../src/db").store;
let initDb: typeof import("../src/db").initDb;
let recoverStale: typeof import("../src/engine").recoverStale;

beforeAll(async () => {
  const db = await import("../src/db");
  store = db.store;
  initDb = db.initDb;
  await db.initDb();
  recoverStale = (await import("../src/engine")).recoverStale;
});

test("the runs.rclone_extractor_app_dir schema is idempotent", async () => {
  await initDb();
  const cols = await store.query<{ name: string }>("PRAGMA table_info(runs)");
  expect(cols.filter((c) => c.name === "rclone_extractor_app_dir")).toHaveLength(
    1,
  );
  expect(cols.filter((c) => c.name === "trash_dir")).toHaveLength(0);
  expect(cols.filter((c) => c.name === "trash_subdir")).toHaveLength(0);
});

async function insertExtracting(path: string) {
  await store.run(
    "INSERT OR REPLACE INTO archives(path, size, status, created_at, updated_at) VALUES(?, 5, 'processing', 't', 't')",
    [path],
  );
}

test("resume on re-queues stale extracting rows", async () => {
  await insertExtracting("resume-on.zip");
  const n = await recoverStale(true);
  expect(n).toBeGreaterThanOrEqual(1);
  const row = await store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path='resume-on.zip'",
  );
  expect(row?.status).toBe("queued");
});

test("resume off marks stale extracting rows failed/killed", async () => {
  await insertExtracting("resume-off.zip");
  const n = await recoverStale(false);
  expect(n).toBeGreaterThanOrEqual(1);
  const row = await store.get1<{ status: string; error_kind: string }>(
    "SELECT status, error_kind FROM archives WHERE path='resume-off.zip'",
  );
  expect(row?.status).toBe("failed");
  expect(row?.error_kind).toBe("killed");
});

function runRecoveryProbe(opts: {
  runAppDir: string | null;
  currentAppDir: string;
  appDirCopyIn: string;
}) {
  const base = mkdtempSync(join(tmpdir(), "rx-recover-appdir-"));
  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });
  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then
  case "$2" in
    *"/${opts.appDirCopyIn}/"*) echo "present" ;;
  esac
  exit 0
fi
exit 0
`;
  const bin = join(binDir, "rclone");
  writeFileSync(bin, script, { mode: 0o755 });
  chmodSync(bin, 0o755);

  const probe = `
import { initDb, store, setSetting } from "./src/db";
import { recoverStale } from "./src/engine";
await initDb();
await setSetting("scan_root", process.env.SCAN_ROOT);
await setSetting("rclone_extractor_app_dir", process.env.CURRENT_APP_DIR);
const old = new Date(Date.now() - 11 * 60 * 1000).toISOString();
const runAppDir = process.env.RUN_APP_DIR;
const runId = await store.insertReturningId(
  "INSERT INTO runs(started_at, last_touch_at, rclone_extractor_app_dir) VALUES(?, ?, ?)",
  [old, old, runAppDir === "NULL" ? null : runAppDir],
);
await store.run(
  "INSERT INTO archives(path, size, status, created_at, updated_at, last_run_id) VALUES('victim.zip', 5, 'processing', 't', 't', ?)",
  [runId],
);
await recoverStale(true, undefined, -1, true);
const row = await store.get1("SELECT status FROM archives WHERE path='victim.zip'");
const lines = await store.query("SELECT line FROM log_lines WHERE scope='archive' AND kind='extract'");
console.log("PROBE " + JSON.stringify({
  status: row?.status,
  lines: lines.map((l) => l.line),
}));
await store.close();
`;
  const result = spawnSync(process.execPath, ["-e", probe], {
    cwd: join(__dirname, ".."),
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      DATA_DIR: join(base, "data"),
      SCAN_ROOT: scanRoot,
      DATABASE_URL: "",
      CURRENT_APP_DIR: opts.currentAppDir,
      RUN_APP_DIR: opts.runAppDir ?? "NULL",
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  const line = result.stdout.split("\n").find((l) => l.startsWith("PROBE "));
  expect(line).toBeTruthy();
  return JSON.parse(line!.slice("PROBE ".length)) as {
    status: string;
    lines: string[];
  };
}

test("recovery uses the app dir pinned on the run, not the current setting", () => {
  const state = runRecoveryProbe({
    runAppDir: "/scan/OldTrash",
    currentAppDir: "/scan/NewTrash",
    appDirCopyIn: "OldTrash",
  });
  expect(state.status).toBe("done");
  expect(state.lines.some((l) => l.includes("finalized as done"))).toBe(true);
});

test("a copy only under the changed setting is not used to settle the run", () => {
  const state = runRecoveryProbe({
    runAppDir: "/scan/OldTrash",
    currentAppDir: "/scan/NewTrash",
    appDirCopyIn: "NewTrash",
  });
  expect(state.status).toBe("queued");
  expect(state.lines.some((l) => l.includes("finalized as done"))).toBe(false);
});

test("legacy runs without a pinned value still use the current setting", () => {
  const state = runRecoveryProbe({
    runAppDir: null,
    currentAppDir: "/scan/OldTrash",
    appDirCopyIn: "OldTrash",
  });
  expect(state.status).toBe("done");
});
