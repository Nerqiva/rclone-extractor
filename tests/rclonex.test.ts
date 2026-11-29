import { test, expect, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, appendFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db:
  | typeof import("../src/db")
  | null = null;
let engine: typeof import("../src/engine");
let runEngine: typeof import("../src/engine").runEngine;
let setSetting: typeof import("../src/db").setSetting;
let rcloneLog: string;
let rclonexLog: string;

function readLog(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function resetLogs() {
  rmSync(rcloneLog, { force: true });
  rmSync(rclonexLog, { force: true });
}

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-rclonex-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  rcloneLog = join(base, "rclone.log");
  rclonexLog = join(base, "rclonex.log");

  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });

  const common = `if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  case "$*" in
    *Rclone-Extractor-tmp*) echo "./big.bin;1000000"; exit 0 ;;
    *--recursive*)
      echo "./big.rar;1000000"
      echo "./set.part1.rar;300000"
      echo "./set.part2.rar;400000"
      echo "./big.7z;1000000"
      echo "./big.iso;1000000"
      echo "./big.zip;1000000"
      exit 0 ;;
    *) exit 0 ;;
  esac
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then
  exit 0
fi
exit 0
`;
  const rcloneScript = `#!/bin/sh
echo "rclone $*" >> "${rcloneLog}"
${common}`;
  const rclonexScript = `#!/bin/sh
echo "rclonex $* pass=\${RCLONE_ARCHIVE_PASSWORD:-}" >> "${rclonexLog}"
${common}`;
  writeFileSync(join(binDir, "rclone"), rcloneScript);
  writeFileSync(join(binDir, "rclonex"), rclonexScript);
  chmodSync(join(binDir, "rclone"), 0o755);
  chmodSync(join(binDir, "rclonex"), 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONEX_BIN = join(binDir, "rclonex");

  db = await import("../src/db");
  await db.initDb();
  setSetting = db.setSetting;
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", "/rclone-extractor-app");
  await setSetting("remote_flags", "");
  await setSetting("min_archive_size", "0");
  await setSetting("max_archive_size", "0");

  engine = await import("../src/engine");
  runEngine = engine.runEngine;
});

beforeEach(async () => {
  await db!.store.run("DELETE FROM archives");
  await db!.store.run("DELETE FROM archive_listing_items");
  await db!.store.run("DELETE FROM archive_listings");
  await setSetting("scan_cache_key", "");
  await setSetting("scan_cache_state", "incomplete");
});

test("all extraction uses rclonex when enabled; only first multivolume volume is queued", async () => {
  resetLogs();
  await runEngine();
  const rows = await db!.store.query<{ path: string; status: string }>(
    "SELECT path, status FROM archives ORDER BY path",
  );
  const byPath = new Map(rows.map((r) => [r.path, r.status]));
  expect(byPath.get("big.rar")).toBe("done");
  expect(byPath.get("big.7z")).toBe("done");
  expect(byPath.get("big.iso")).toBe("done");
  expect(byPath.get("big.zip")).toBe("done");
  expect(byPath.get("set.part1.rar")).toBe("done");
  // The second volume is never queued.
  expect(byPath.has("set.part2.rar")).toBe(false);

  const rxExtracts = readLog(rclonexLog)
    .split("\n")
    .filter((l) => l.includes("archive extract"));
  for (const name of ["big.rar", "big.7z", "big.iso", "big.zip", "set.part1.rar"]) {
    expect(rxExtracts.some((l) => l.includes(name))).toBe(true);
  }
  expect(rxExtracts.length).toBeGreaterThan(0);
  for (const line of rxExtracts) {
    expect(line).toContain("--archive-skip-existing");
  }

  const rcLog = readLog(rcloneLog);
  // Rclone still lists, inspects the temp tree, promotes, cleans up and moves to categories.
  expect(rcLog).not.toContain("archive list");
  expect(rcLog).toContain("big.zip");
  expect(rcLog).toContain("lsf");
  const rcExtracts = rcLog
    .split("\n")
    .filter((l) => l.includes("archive extract"));
  expect(rcExtracts).toEqual([]);
});

test("all archives extract first; the temp tree is listed after extraction", async () => {
  resetLogs();
  engine.engineState.regenerateListing = true;
  await runEngine();
  const rxLog = readLog(rclonexLog);
  const rcLog = readLog(rcloneLog);
  expect(rxLog).not.toContain("archive list");
  expect(rcLog).not.toContain("archive list");
  expect(rcLog).toContain("lsf");
});

test("no archive is pre-inspected; each temp tree is listed once", async () => {
  resetLogs();
  engine.engineState.regenerateListing = true;
  await runEngine();
  const rxLog = readLog(rclonexLog);
  const rcLog = readLog(rcloneLog);
  expect(rxLog).not.toContain("archive list");
  expect(rcLog).not.toContain("archive list");
  expect(rcLog.split("lsf ").length - 1).toBeGreaterThan(4);
  expect(rcLog).toContain("big.zip");
});

test("ISO archives are never pre-inspected. Extraction proceeds normally", async () => {
  resetLogs();
  await runEngine();
  const isoLists = readLog(rcloneLog)
    .split("\n")
    .filter((l) => l.includes("archive list") && /big\.iso/.test(l));
  expect(isoLists).toEqual([]);
  const rows = await db!.store.query<{ status: string }>(
    "SELECT status FROM archives WHERE path = 'big.iso'",
  );
  // Not "skipped (unreadable)". Extraction proceeds normally.
  expect(rows[0]?.status).toBe("done");
});

test("rclonex flags land on the extraction command line", async () => {
  resetLogs();
  await setSetting("rclonex_archive_buffer_size", "4194304");
  await setSetting("rclonex_archive_password_enabled", "1");
  await setSetting("rclonex_archive_password", "hunter2");
  engine.engineState.regenerateListing = true;
  await runEngine();
  const rxLog = readLog(rclonexLog);
  expect(rxLog).toContain("--archive-window-size 4194304");
  // The secret reaches the child through the env var rclonex binds to
  // --archive-password, never through argv (where ps and the log can see it).
  const extracts = rxLog.split("\n").filter((l) => l.includes("archive extract"));
  expect(extracts.length).toBeGreaterThan(0);
  for (const line of extracts) {
    expect(line).toContain("pass=hunter2");
    expect(line).not.toContain("--archive-password");
    expect(line.split("--archive-window-size").length - 1).toBe(1);
  }
  const rcLog = readLog(rcloneLog);
  expect(rcLog).not.toContain("--archive-password");
  expect(rcLog).not.toContain("hunter2");
  await setSetting("rclonex_archive_buffer_size", "0");
  await setSetting("rclonex_archive_password_enabled", "0");
});

test("when rclonex is disabled the rar/7z/iso formats are not queued", async () => {
  await db!.store.run("DELETE FROM archives");
  await db!.store.run("DELETE FROM archive_listing_items");
  await db!.store.run("DELETE FROM archive_listings");
  resetLogs();
  await runEngine();
  const rows = await db!.store.query<{ path: string }>(
    "SELECT path FROM archives ORDER BY path",
  );
  expect(rows.map((r) => r.path)).toEqual(["big.7z", "big.iso", "big.rar", "big.zip", "set.part1.rar"]);
});
