import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db") | null = null;
let runEngine: typeof import("../src/engine").runEngine;
let setSetting: typeof import("../src/db").setSetting;
let scanRoot: string;
let lsfMarker: string;

function marker() {
  return existsSync(lsfMarker);
}

function resetMarker() {
  rmSync(lsfMarker, { force: true });
}

async function status(path: string): Promise<string | undefined> {
  const row = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path=?",
    [path],
  );
  return row?.status;
}

async function updatedAt(path: string): Promise<string | undefined> {
  const row = await db!.store.get1<{ updated_at: string }>(
    "SELECT updated_at FROM archives WHERE path=?",
    [path],
  );
  return row?.updated_at;
}

async function setSnapshot(paths: [string, number][]): Promise<void> {
  await db!.store.run("DELETE FROM scan_listing");
  for (const [path, size] of paths) {
    await db!.store.run(
      "INSERT INTO scan_listing(path, size, captured_at) VALUES(?, ?, 't')",
      [path, size],
    );
  }
}

async function snapshotPaths(): Promise<string[]> {
  const rows = await db!.store.query<{ path: string }>(
    "SELECT path FROM scan_listing ORDER BY path",
  );
  return rows.map((r) => r.path);
}

async function completeCache(): Promise<void> {
  await setSetting("scan_cache_key", scanRoot);
  await setSetting("scan_cache_state", "complete");
  await setSetting("scan_listing_ready", "1");
}

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-cache-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  lsfMarker = join(base, "lsf-called");

  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });

  // The marker records whether a fresh recursive scan ran. A failed scan
  // still appends to it, so the failure test can see that listing was tried.
  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  case "$*" in
    *--recursive*)
      echo called >> "${lsfMarker}"
      if [ "\${RCLONE_FAIL_LIST:-0}" = "1" ]; then exit 7; fi
      if [ "\${RCLONE_HANG_LIST:-0}" = "1" ]; then sleep 1 & wait; fi
      echo "./rescan.zip;100000"
      exit 0 ;;
    *) exit 0 ;;
  esac
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  printf '40000 ./big.bin\\n'
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then
  exit 0
fi
exit 0
`;
  const binPath = join(binDir, "rclone");
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH}`;

  db = await import("../src/db");
  await db.initDb();
  setSetting = db.setSetting;
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", join(base, "app"));
  await setSetting("remote_flags", "");
  await setSetting("min_archive_size", "0");
  await setSetting("max_archive_size", "0");
  await setSetting("reuse_scan", "0");

  runEngine = (await import("../src/engine")).runEngine;
});

test("reuse is opt-in: the default still scans and refreshes the snapshot", async () => {
  await setSetting("scan_root", scanRoot);
  await setSetting("reuse_scan", "0");
  await setSnapshot([["stale.zip", 100000]]);
  await completeCache();
  resetMarker();
  await runEngine();

  expect(marker()).toBe(true);
  expect(await status("rescan.zip")).toBe("done");
  expect(await snapshotPaths()).toEqual(["rescan.zip"]);
});

test("an opted-in same-root run skips listing and queues the stored snapshot", async () => {
  await setSetting("scan_root", scanRoot);
  await setSetting("reuse_scan", "1");
  await setSnapshot([["reuse.zip", 100000]]);
  await completeCache();
  resetMarker();
  await runEngine();

  expect(marker()).toBe(false);
  expect(await status("reuse.zip")).toBe("done");
  expect(await snapshotPaths()).toEqual(["reuse.zip"]);
  expect(await db!.getSetting("scan_cache_state", "")).toBe("complete");
  expect(await db!.getSetting("scan_cache_key", "")).toBe(scanRoot);
});

test("a changed scan root falls back to a fresh scan", async () => {
  await setSetting("scan_root", `${scanRoot}-elsewhere`);
  await setSetting("reuse_scan", "1");
  await completeCache();
  resetMarker();
  await runEngine();

  expect(marker()).toBe(true);
  await setSetting("scan_root", scanRoot);
});

test("a complete marker without a stored snapshot scans fresh", async () => {
  await setSetting("scan_root", scanRoot);
  await setSetting("reuse_scan", "1");
  await completeCache();
  await setSetting("scan_listing_ready", "0");
  await setSnapshot([]);
  resetMarker();
  await runEngine();

  expect(marker()).toBe(true);
  expect(await snapshotPaths()).toEqual(["rescan.zip"]);
});

test("the queue can be rebuilt after queued rows are cleared", async () => {
  await setSetting("scan_root", scanRoot);
  await setSetting("reuse_scan", "1");
  await setSnapshot([["rebuild.zip", 100000]]);
  await completeCache();
  await db!.store.run("DELETE FROM archives WHERE status='queued'");
  resetMarker();
  await runEngine();

  expect(marker()).toBe(false);
  expect(await status("rebuild.zip")).toBe("done");
});

test("reuse keeps the completion status of already processed archives", async () => {
  await setSetting("scan_root", scanRoot);
  await setSetting("reuse_scan", "1");
  await setSnapshot([["rebuild.zip", 100000]]);
  await completeCache();
  const before = await updatedAt("rebuild.zip");
  resetMarker();
  await runEngine();

  expect(marker()).toBe(false);
  expect(await status("rebuild.zip")).toBe("done");
  expect(await updatedAt("rebuild.zip")).toBe(before);
});

// A failed scan is not cache-worthy: the operator wants the next run to scan
// fresh instead of reusing a snapshot an incomplete listing left behind.
test("a failed listing invalidates the last complete snapshot", async () => {
  await setSetting("scan_root", scanRoot);
  await setSetting("reuse_scan", "0");
  await setSnapshot([["kept.zip", 100000]]);
  await completeCache();
  process.env.RCLONE_FAIL_LIST = "1";
  resetMarker();
  try {
    await runEngine();
  } finally {
    delete process.env.RCLONE_FAIL_LIST;
  }

  expect(marker()).toBe(true);
  expect(await snapshotPaths()).toEqual(["kept.zip"]);
  expect(await db!.getSetting("scan_cache_key", "")).toBe("");
  expect(await db!.getSetting("scan_cache_state", "")).toBe("incomplete");
  expect(await db!.getSetting("scan_listing_ready", "")).toBe("0");
});

test("a hard-stopped listing invalidates the last complete snapshot", async () => {
  await setSetting("scan_root", scanRoot);
  await setSetting("reuse_scan", "0");
  await setSnapshot([["kept.zip", 100000]]);
  await completeCache();

  const engine = await import("../src/engine");
  process.env.RCLONE_HANG_LIST = "1";
  resetMarker();
  const done = engine.runEngine();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !marker()) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(marker()).toBe(true);
  engine.forceStopEngine();
  const outcome = await Promise.race([
    done.then(() => "done"),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
  ]);
  delete process.env.RCLONE_HANG_LIST;

  expect(outcome).toBe("done");
  expect(await db!.getSetting("scan_cache_key", "")).toBe("");
  expect(await db!.getSetting("scan_cache_state", "")).toBe("incomplete");
  expect(await db!.getSetting("scan_listing_ready", "")).toBe("0");
}, 10000);
