import { test, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db:
  | typeof import("../src/db")
  | null = null;
let runEngine: typeof import("../src/engine").runEngine;
let setSetting: typeof import("../src/db").setSetting;
let engineState: typeof import("../src/engine").engineState;
let rcloneLog: string;
let scanRoot: string;

function readLog(): string {
  return existsSync(rcloneLog) ? readFileSync(rcloneLog, "utf8") : "";
}
function resetLogs() {
  rmSync(rcloneLog, { force: true });
}
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}
function postInspectLines(stem: string): string[] {
  const prefix = `lsf ${scanRoot}/.Rclone-Extractor-tmp/resume/`;
  return readLog().split("\n").filter((l) => l.includes(prefix) && l.includes(`/${stem} `));
}

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-group-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  rcloneLog = join(base, "rclone.log");

  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });

  // Scan listing comes from RCLONE_STUB_SCAN. The temp-tree listing returns a
  // classified tree when the extracted stem is named in one of the CSV env
  // vars; otherwise a clean single large file. Extraction always runs first.
  const rcloneScript = `#!/bin/sh
echo "rclone $*" >> "${rcloneLog}"
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  case "$2" in
    *Rclone-Extractor-tmp*)
      name="\${2##*/}"
      case ",$RCLONE_STUB_WEB_STEMS," in
        *",$name,"*) printf './index.html;100\\n./styles.css;100\\n./app.js;100\\n'; exit 0 ;;
      esac
      case ",$RCLONE_STUB_TORRENT_STEMS," in
        *",$name,"*) printf './a.torrent;2048\\n./b.torrent;2048\\n./c.torrent;2048\\n./big.bin;50000\\n'; exit 0 ;;
      esac
      case ",$RCLONE_STUB_EMPTY_STEMS," in
        *",$name,"*) exit 0 ;;
      esac
      case ",$RCLONE_STUB_TINY_STEMS," in
        *",$name,"*) printf './a.txt;10\\n./b.txt;10\\n./c.txt;10\\n./d.txt;10\\n./e.txt;10\\n'; exit 0 ;;
      esac
      printf './big.bin;300000\\n'
      exit 0
      ;;
    *) printf '%s' "$RCLONE_STUB_SCAN"; exit 0 ;;
  esac
fi
exit 0
`;
  writeFileSync(join(binDir, "rclone"), rcloneScript, { mode: 0o755 });
  chmodSync(join(binDir, "rclone"), 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH}`;

  db = await import("../src/db");
  await db.initDb();
  setSetting = db.setSetting;
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", "/rclone-extractor-app");
  await setSetting("remote_flags", "");
  await setSetting("min_archive_size", "0");
  await setSetting("max_archive_size", "0");
  await setSetting("inspection_delay_minutes", "0");

  const eng = await import("../src/engine");
  runEngine = eng.runEngine;
  engineState = eng.engineState;
});

beforeEach(async () => {
  delete process.env.RCLONE_STUB_SCAN;
  delete process.env.RCLONE_STUB_WEB_STEMS;
  delete process.env.RCLONE_STUB_TORRENT_STEMS;
  delete process.env.RCLONE_STUB_EMPTY_STEMS;
  delete process.env.RCLONE_STUB_TINY_STEMS;
  await db!.store.run("DELETE FROM archives");
  await db!.store.run("DELETE FROM archive_listing_items");
  await db!.store.run("DELETE FROM archive_listings");
  await db!.store.run("DELETE FROM runs");
  await setSetting("scan_cache_state", "incomplete");
  await setSetting("scan_cache_key", "");
  engineState.running = false;
});

afterEach(() => {
  engineState.running = false;
});

test("every archive is extracted first and no archive list is run", async () => {
  process.env.RCLONE_STUB_SCAN =
    "./set/pack1.zip;100000\n./set/pack2.zip;100000\n./set/pack3.zip;100000\n";
  resetLogs();
  await runEngine();
  const rows = await db!.store.query<{ path: string; status: string }>(
    "SELECT path, status FROM archives ORDER BY path",
  );
  expect(rows.map((r) => r.status)).toEqual(["done", "done", "done"]);
  const log = readLog();
  expect(countOccurrences(log, "archive list")).toBe(0);
  expect(postInspectLines("pack1")).toHaveLength(1);
  expect(postInspectLines("pack2")).toHaveLength(1);
  expect(postInspectLines("pack3")).toHaveLength(1);
}, 10_000);

test("a website dump in the extracted tree is auto-skipped", async () => {
  process.env.RCLONE_STUB_SCAN =
    "./set/site1.zip;100000\n./set/site2.zip;100000\n";
  process.env.RCLONE_STUB_WEB_STEMS = "site1,site2";
  resetLogs();
  await runEngine();
  const rows = await db!.store.query<{ path: string; status: string; error_kind: string | null }>(
    "SELECT path, status, error_kind FROM archives ORDER BY path",
  );
  expect(rows.map((r) => r.status)).toEqual(["auto_skipped", "auto_skipped"]);
  expect(rows.map((r) => r.error_kind)).toEqual(["website", "website"]);
  expect(readLog()).toContain("/rclone-extractor-app/website_dumps/set/site1.zip");
  expect(countOccurrences(readLog(), "archive list")).toBe(0);
}, 10_000);

test("a torrent collection in the extracted tree is auto-skipped", async () => {
  process.env.RCLONE_STUB_SCAN =
    "./set/tor1.zip;100000\n./set/tor2.zip;100000\n";
  process.env.RCLONE_STUB_TORRENT_STEMS = "tor2";
  resetLogs();
  await runEngine();
  const rows = await db!.store.query<{ path: string; status: string; error_kind: string | null }>(
    "SELECT path, status, error_kind FROM archives ORDER BY path",
  );
  expect(rows.map((r) => [r.status, r.error_kind])).toEqual([
    ["done", null],
    ["auto_skipped", "torrent"],
  ]);
  expect(readLog()).toContain("/rclone-extractor-app/torrent_dumps/set/tor2.zip");
}, 10_000);

test("an empty extracted tree is auto-skipped as tiny files", async () => {
  process.env.RCLONE_STUB_SCAN =
    "./set/emp1.zip;100000\n./set/emp2.zip;100000\n";
  process.env.RCLONE_STUB_EMPTY_STEMS = "emp2";
  resetLogs();
  await runEngine();
  const rows = await db!.store.query<{ path: string; status: string; error_kind: string | null }>(
    "SELECT path, status, error_kind FROM archives ORDER BY path",
  );
  expect(rows.map((r) => [r.status, r.error_kind])).toEqual([
    ["done", null],
    ["auto_skipped", "empty"],
  ]);
}, 10_000);

test("a tree of tiny files is auto-skipped", async () => {
  process.env.RCLONE_STUB_SCAN =
    "./set/small1.zip;100000\n./set/small2.zip;100000\n";
  process.env.RCLONE_STUB_TINY_STEMS = "small1";
  resetLogs();
  await runEngine();
  const rows = await db!.store.query<{ path: string; status: string; error_kind: string | null }>(
    "SELECT path, status, error_kind FROM archives ORDER BY path",
  );
  expect(rows.map((r) => [r.status, r.error_kind])).toEqual([
    ["auto_skipped", "tiny"],
    ["done", null],
  ]);
}, 10_000);

test("same-series names and nested directories are handled independently", async () => {
  process.env.RCLONE_STUB_SCAN =
    "./deep/pack1.zip;100000\n./deep/pack2.zip;100000\n./deep/sub/pack3.zip;100000\n";
  resetLogs();
  await runEngine();
  const rows = await db!.store.query<{ path: string; status: string }>(
    "SELECT path, status FROM archives ORDER BY path",
  );
  expect(rows.map((r) => r.status)).toEqual(["done", "done", "done"]);
  expect(postInspectLines("pack1")).toHaveLength(1);
  expect(postInspectLines("pack2")).toHaveLength(1);
  expect(postInspectLines("pack3")).toHaveLength(1);
}, 10_000);

test("no grouping gate survives across runs", async () => {
  process.env.RCLONE_STUB_SCAN =
    "./set/pack1.zip;100000\n./set/pack2.zip;100000\n";
  resetLogs();
  await runEngine();
  expect(countOccurrences(readLog(), "archive list")).toBe(0);
  process.env.RCLONE_STUB_SCAN =
    "./set/pack3.zip;100000\n./set/pack4.zip;100000\n";
  resetLogs();
  engineState.regenerateListing = true;
  await runEngine();
  expect(countOccurrences(readLog(), "archive list")).toBe(0);
}, 15_000);
