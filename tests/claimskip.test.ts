import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");
let setSetting: typeof import("../src/db").setSetting;
let gateA: string;
let gateB: string;

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-claimskip-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });
  gateA = join(base, "gate-a");
  gateB = join(base, "gate-b");

  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  printf './series-a.zip;100000\\n./series-b.zip;100000\\n./series-c.zip;100000\\n./b1.tar;100000\\n'
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  case "$*" in
    *series-a.zip*) while [ -f "$RCLONE_GATE_A" ]; do sleep 0.05; done ;;
  esac
  printf '300000 ./big.bin\\n'
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then
  case "$*" in
    *b1.tar*) while [ -f "$RCLONE_GATE_B" ]; do sleep 0.05; done ;;
  esac
  exit 0
fi
exit 0
`;
  const bin = join(binDir, "rclone");
  writeFileSync(bin, script, { mode: 0o755 });
  chmodSync(bin, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONE_GATE_A = gateA;
  process.env.RCLONE_GATE_B = gateB;

  db = await import("../src/db");
  await db.initDb();
  setSetting = db.setSetting;
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", "/rclone-extractor-app");
  await setSetting("concurrency", "2");
  await setSetting("min_archive_size", "0");
  await setSetting("max_archive_size", "0");
  engine = await import("../src/engine");
});

test("a queue-skipped predecessor no longer blocks its group", async () => {
  await db.store.run("DELETE FROM archives");
  await db.store.run("DELETE FROM archive_listing_items");
  await db.store.run("DELETE FROM archive_listings");
  await db.store.run("DELETE FROM runs");
  await setSetting("scan_cache_state", "incomplete");
  await setSetting("scan_cache_key", "");
  engine.engineState.running = false;
  engine.engineState.stage = "idle";
  engine.engineState.jobs = new Map();
  writeFileSync(gateA, "hold");
  writeFileSync(gateB, "hold");

  const run = engine.runEngine();
  const deadline = Date.now() + 8000;
  while (
    engine.engineState.jobs.size < 4 ||
    engine.engineState.activeIds.size < 2
  ) {
    if (Date.now() > deadline) throw new Error("two jobs never started");
    await new Promise((r) => setTimeout(r, 10));
  }
  // The middle archive is still queued: its predecessor is held mid-inspection.
  // Skip it through the same setter the queue-toggle route calls.
  const middle = [...engine.engineState.jobs.values()].find(
    (j) => j.rel === "series-b.zip",
  );
  expect(middle).toBeTruthy();
  expect(engine.setQueuedSkip(middle!.id, true)).toBe(true);

  // Freeing the anchor lets its successor run even though the skipped middle
  // archive is still queued and never terminal.
  rmSync(gateA, { force: true });
  let successorDone = false;
  const waitUntil = Date.now() + 4000;
  while (Date.now() < waitUntil) {
    const row = await db.store.get1<{ status: string }>(
      "SELECT status FROM archives WHERE path='series-c.zip'",
    );
    if (row?.status === "done") {
      successorDone = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  rmSync(gateB, { force: true });
  await run;

  expect(successorDone).toBe(true);
  const rows = await db.store.query<{ path: string; status: string }>(
    "SELECT path, status FROM archives ORDER BY path",
  );
  expect(rows.find((r) => r.path === "series-c.zip")?.status).toBe("done");
  expect(rows.find((r) => r.path === "series-b.zip")?.status).toBe("queued");
  expect(rows.find((r) => r.path === "series-a.zip")?.status).toBe("done");
}, 30_000);
