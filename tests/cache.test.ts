import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db") | null = null;
let engine: typeof import("../src/engine");
let runEngine: typeof import("../src/engine").runEngine;
let setSetting: typeof import("../src/db").setSetting;
let scanRoot: string;
let lsfMarker: string;

function marker(): boolean {
  return existsSync(lsfMarker);
}

function resetMarker(): void {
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

async function seedListing(root: string, paths: [string, number][], prefix = "abc"): Promise<void> {
  await db!.store.run(
    "DELETE FROM archive_listing_items WHERE listing_id IN (SELECT id FROM archive_listings WHERE scan_root=?)",
    [root],
  );
  await db!.store.run("DELETE FROM archive_listings WHERE scan_root=?", [root]);
  const id = await db!.store.insertReturningId(
    "INSERT INTO archive_listings(scan_root,prefix,next_index,created_at,updated_at) VALUES(?,?,?,?,?)",
    [root, prefix, paths.length, "t", "t"],
  );
  for (let i = 0; i < paths.length; i++) {
    await db!.store.run(
      "INSERT INTO archive_listing_items(archive_id,listing_id,path,size,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
      [`${prefix}-${i}`, id, paths[i][0], paths[i][1], "queued", "t", "t"],
    );
  }
}

async function listingPaths(root: string): Promise<string[]> {
  const rows = await db!.store.query<{ path: string }>(
    `SELECT i.path FROM archive_listing_items i
     JOIN archive_listings l ON l.id = i.listing_id
     WHERE l.scan_root=? ORDER BY i.path`,
    [root],
  );
  return rows.map((r) => r.path);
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

  // The marker records whether a fresh recursive scan ran.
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

  engine = await import("../src/engine");
  runEngine = engine.runEngine;
});

test("a new scan root creates a listing from a fresh scan", async () => {
  await setSetting("scan_root", scanRoot);
  engine.engineState.regenerateListing = false;
  resetMarker();
  await runEngine();

  expect(marker()).toBe(true);
  expect(await status("rescan.zip")).toBe("done");
  expect(await listingPaths(scanRoot)).toEqual(["rescan.zip"]);
});

test("a later run reuses the stored listing without scanning", async () => {
  await setSetting("scan_root", scanRoot);
  const before = await updatedAt("rescan.zip");
  resetMarker();
  await runEngine();

  expect(marker()).toBe(false);
  expect(await status("rescan.zip")).toBe("done");
  expect(await updatedAt("rescan.zip")).toBe(before);
});

test("a different scan root gets its own listing and a fresh scan", async () => {
  const otherRoot = `${scanRoot}-elsewhere`;
  await setSetting("scan_root", otherRoot);
  engine.engineState.regenerateListing = false;
  resetMarker();
  await runEngine();

  expect(marker()).toBe(true);
  expect(await listingPaths(otherRoot)).toEqual(["rescan.zip"]);
  expect(await listingPaths(scanRoot)).toEqual(["rescan.zip"]);
  await setSetting("scan_root", scanRoot);
});

test("regenerating forces a fresh scan and replaces the stored listing", async () => {
  await seedListing(scanRoot, [["stale.zip", 100000]]);
  engine.engineState.regenerateListing = true;
  resetMarker();
  await runEngine();

  expect(marker()).toBe(true);
  expect(await listingPaths(scanRoot)).toEqual(["rescan.zip"]);
  expect(engine.engineState.regenerateListing).toBe(false);
});

test("a failed listing leaves the stored listing unchanged", async () => {
  await setSetting("scan_root", scanRoot);
  engine.engineState.regenerateListing = true;
  await seedListing(scanRoot, [["kept.zip", 100000]]);
  process.env.RCLONE_FAIL_LIST = "1";
  resetMarker();
  try {
    await runEngine();
  } finally {
    delete process.env.RCLONE_FAIL_LIST;
  }

  expect(marker()).toBe(true);
  expect(await listingPaths(scanRoot)).toEqual(["kept.zip"]);
});

test("a hard-stopped listing leaves the stored listing unchanged", async () => {
  await setSetting("scan_root", scanRoot);
  engine.engineState.regenerateListing = true;
  await seedListing(scanRoot, [["kept.zip", 100000]]);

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
  expect(await listingPaths(scanRoot)).toEqual(["kept.zip"]);
}, 10000);

test("completed archives are preserved across a regeneration", async () => {
  await setSetting("scan_root", scanRoot);
  await seedListing(scanRoot, [["rescan.zip", 100000]], "keep");
  await db!.store.run(
    "INSERT OR IGNORE INTO archives(path, size, status, created_at, updated_at) VALUES('rescan.zip', 100000, 'done', 't', '2020-01-01T00:00:00.000Z')",
  );
  const before = await updatedAt("rescan.zip");
  engine.engineState.regenerateListing = true;
  resetMarker();
  await runEngine();

  expect(marker()).toBe(true);
  expect(await status("rescan.zip")).toBe("done");
  // The id is stable; updated_at can advance because the seeded item is queued and reprocessed.
  expect((await updatedAt("rescan.zip"))! >= before!).toBe(true);
  const item = await db!.store.get1<{ archive_id: string; status: string }>(
    `SELECT i.archive_id, i.status FROM archive_listing_items i
     JOIN archive_listings l ON l.id = i.listing_id
     WHERE l.scan_root=? AND i.path='rescan.zip'`,
    [scanRoot],
  );
  expect(item?.archive_id).toBe("keep-0");
  expect(item?.status).toBe("done");
});
