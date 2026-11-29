import { test, expect, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "rx-skip-"));

let db:
  | typeof import("../src/db")
  | null = null;
let engine: typeof import("../src/engine");
let setSetting: typeof import("../src/db").setSetting;

async function waitFor(cond: () => boolean, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

beforeAll(async () => {
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;

  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });

  // RCLONE_STUB_BLOCK selects which operation hangs (until the engine kills it):
  //   lsf     - the recursive listing blocks forever
  //   list    - the archive inspection blocks forever
  //   extract - the extraction blocks forever
  // Everything else exits 0 with a clean, empty output.
  const script = `#!/bin/sh
# strip leading hard-coded --config <path> pair
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsf" ]; then
  case "$*" in
    *--recursive*)
      if [ "$RCLONE_STUB_BLOCK" = "lsf" ]; then exec sleep 3600; fi
      if [ "$RCLONE_STUB_LIST_FAIL" = "1" ]; then echo "listing broke" >&2; exit 3; fi
      echo "./victim.zip;100000"; exit 0 ;;
    *) exit 0 ;;
  esac
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  if [ "$RCLONE_STUB_BLOCK" = "list" ]; then exec sleep 3600; fi
  printf '40000 ./big.bin\\n'
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then
  if [ "$RCLONE_STUB_BLOCK" = "extract" ]; then exec sleep 3600; fi
  exit 0
fi
if [ "$1" = "moveto" ] && [ -n "$RCLONE_TRASH_GATE" ]; then
  while [ -f "$RCLONE_TRASH_GATE" ]; do sleep 0.05; done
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
  await setSetting("remote_flags", "");
  await setSetting("min_archive_size", "0");
  await setSetting("max_archive_size", "0");

  engine = await import("../src/engine");
});

beforeEach(async () => {
  await db!.store.run("DELETE FROM archives");
  await db!.store.run("DELETE FROM runs");
  await setSetting("scan_cache_state", "incomplete");
  await setSetting("scan_cache_key", "");
  engine.engineState.running = false;
  engine.engineState.stage = "idle";
  engine.engineState.activity = "";
  engine.engineState.stopRequested = false;
  engine.engineState.forceStop = false;
  engine.engineState.skipListing = false;
  engine.engineState.done = 0;
  engine.engineState.failed = 0;
  engine.engineState.skipped = 0;
  engine.engineState.total = 0;
  process.env.RCLONE_STUB_BLOCK = "";
  delete process.env.RCLONE_STUB_LIST_FAIL;
  delete process.env.RCLONE_TRASH_GATE;
  rmSync(`${base}/trash-gate`, { force: true });
});

test("skip listing stops the scan early and continues with the stored queue", async () => {
  await db!.store.run(
    "INSERT INTO archives(path, size, status, created_at, updated_at) VALUES('seeded.zip', 100000, 'queued', 't', 't')",
  );
  process.env.RCLONE_STUB_BLOCK = "lsf";
  const done = engine.runEngine();
  const sawListing = await waitFor(() => engine.engineState.stage === "listing");
  expect(sawListing).toBe(true);
  expect(engine.requestSkipListing()).toBe(true);
  await done;
  expect(engine.engineState.stage).toBe("finished");
  const row = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path='seeded.zip'",
  );
  expect(row?.status).toBe("done");
  // The rescan never queued the stub's victim.zip.
  expect(
    await db!.store.get1("SELECT id FROM archives WHERE path='victim.zip'"),
  ).toBeNull();
  expect(engine.engineState.skipListing).toBe(false);
});

test("a skipped listing invalidates an otherwise reusable scan snapshot", async () => {
  await setSetting("scan_cache_state", "complete");
  await setSetting("scan_cache_key", "/stale/root");
  await setSetting("scan_listing_ready", "1");
  process.env.RCLONE_STUB_BLOCK = "lsf";
  const done = engine.runEngine();
  expect(await waitFor(() => engine.engineState.stage === "listing")).toBe(true);
  expect(engine.requestSkipListing()).toBe(true);
  await done;

  expect(await db!.getSetting("scan_cache_key", "")).toBe("");
  expect(await db!.getSetting("scan_cache_state", "")).toBe("incomplete");
  expect(await db!.getSetting("scan_listing_ready", "")).toBe("0");
});

test("a failed listing invalidates an otherwise reusable scan snapshot", async () => {
  await setSetting("scan_cache_state", "complete");
  await setSetting("scan_cache_key", "/stale/root");
  await setSetting("scan_listing_ready", "1");
  process.env.RCLONE_STUB_LIST_FAIL = "1";
  await engine.runEngine();

  expect(await db!.getSetting("scan_cache_key", "")).toBe("");
  expect(await db!.getSetting("scan_cache_state", "")).toBe("incomplete");
  expect(await db!.getSetting("scan_listing_ready", "")).toBe("0");
});

test("skip inspection bypasses the inspection and extracts the archive", async () => {
  process.env.RCLONE_STUB_BLOCK = "list";
  const done = engine.runEngine();
  const sawInspect = await waitFor(
    () => engine.engineState.activity === "Inspecting archive",
  );
  expect(sawInspect).toBe(true);
  expect(engine.requestSkipInspection()).toBe(true);
  await done;
  const row = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path='victim.zip'",
  );
  expect(row?.status).toBe("done");
  expect([...engine.engineState.jobs.values()].every((j) => !j.skipInspection)).toBe(true);
  expect(engine.engineState.skipped).toBe(0);
});

test("skip archive re-queues the current archive and finishes the run", async () => {
  process.env.RCLONE_STUB_BLOCK = "extract";
  const done = engine.runEngine();
  const sawExtract = await waitFor(
    () => engine.engineState.activity === "Extracting",
  );
  expect(sawExtract).toBe(true);
  expect(engine.requestSkipArchive()).toBe(true);
  await done;
  const row = await db!.store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE path='victim.zip'",
  );
  expect(row?.status).toBe("queued");
  expect(row?.error_kind).toBeNull();
  expect(engine.engineState.skipped).toBe(1);
  expect([...engine.engineState.jobs.values()].every((j) => !j.skipArchive)).toBe(true);
});

test("a skip asked while the trash move finishes does not re-queue the archive", async () => {
  const gate = `${base}/trash-gate`;
  writeFileSync(gate, "");
  process.env.RCLONE_TRASH_GATE = gate;
  process.env.RCLONE_STUB_BLOCK = "trash";
  const done = engine.runEngine();
  const sawTrash = await waitFor(
    () => engine.engineState.activity === "Moving to trash",
  );
  expect(sawTrash).toBe(true);
  // The skip lands while the moveto is blocked. Releasing the gate lets the
  // move finish with exit 0, leaving the archive in trash.
  const active = [...engine.engineState.jobs.values()].find((j) => j.status === "active");
  if (!active) throw new Error("no active archive to skip");
  active.skipArchive = true;
  rmSync(gate, { force: true });
  await done;
  const row = await db!.store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE path='victim.zip'",
  );
  expect(row?.status).toBe("done");
  expect(row?.error_kind).toBeNull();
  expect(engine.engineState.skipped).toBe(0);
});

test("requestSkipArchive is refused once the move to trash has started", async () => {
  const gate = `${base}/trash-gate`;
  writeFileSync(gate, "");
  process.env.RCLONE_TRASH_GATE = gate;
  const done = engine.runEngine();
  const sawTrash = await waitFor(
    () => engine.engineState.activity === "Moving to trash",
  );
  expect(sawTrash).toBe(true);
  expect(engine.requestSkipArchive()).toBe(false);
  rmSync(gate, { force: true });
  await done;
  const row = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path='victim.zip'",
  );
  expect(row?.status).toBe("done");
});

test("skip requests are rejected outside their stage", async () => {
  engine.engineState.running = false;
  expect(engine.requestSkipListing()).toBe(false);
  expect(engine.requestSkipInspection()).toBe(false);
  expect(engine.requestSkipArchive()).toBe(false);
  engine.engineState.running = true;
  engine.engineState.stage = "queueing";
  engine.engineState.activity = "Building queue";
  expect(engine.requestSkipListing()).toBe(false);
  expect(engine.requestSkipArchive()).toBe(false);
  expect(engine.requestSkipInspection()).toBe(false);
  engine.engineState.running = false;
  engine.engineState.stage = "idle";
  engine.engineState.activity = "";
});
