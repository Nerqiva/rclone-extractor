import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");
let scanRoot: string;
let appDir: string;
let commandLog: string;

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-dedupe-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  const binDir = join(base, "bin");
  scanRoot = join(base, "scan");
  appDir = join(scanRoot, "app");
  commandLog = join(base, "commands.log");
  const srcReady = join(base, "src-ready");
  const destReady = join(base, "dest-ready");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scanRoot, { recursive: true });

  // A duplicate directory makes lsl/moveto fail as "not found" until dedupe
  // has merged it. Dedupe itself fails here: the job must still continue.
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> '${commandLog}'
if [ "$1" = "--config" ]; then shift 2; fi
command="$1"
shift
case "$command" in
  version) echo 'rclone v0.0.0-test'; exit 0 ;;
  dedupe)
    case "$2" in
      '${scanRoot}/a') : > '${srcReady}' ;;
      '${appDir}'/*) : > '${destReady}' ;;
    esac
    exit 1 ;;
  lsf)
    case "$*" in
      *--dirs-only*) exit 0 ;;
      *--fast-list*) echo './a/dup.zip;100'; exit 0 ;;
    esac
    echo './big.bin;40000'; exit 0 ;;
  lsl)
    case "$1" in
      '${scanRoot}/a/dup.zip')
        [ -f '${srcReady}' ] || { echo 'source not found'; exit 3; } ;;
    esac
    echo 'present'; exit 0 ;;
  archive)
    if [ "$1" = "extract" ]; then mkdir -p "$3"; echo data > "$3/file.bin"; fi
    exit 0 ;;
  moveto)
    [ -f '${destReady}' ] || { echo 'source not found' 1>&2; exit 3; }
    exit 0 ;;
  purge) rm -rf "$1"; exit 0 ;;
esac
exit 0
`;
  const binPath = join(binDir, "rclonex");
  writeFileSync(binPath, script, { mode: 0o755 });
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONEX_BIN = binPath;

  db = await import("../src/db");
  await db.initDb();
  await db.setSetting("scan_root", scanRoot);
  await db.setSetting("rclone_extractor_app_dir", appDir);
  await db.setSetting("min_archive_size", "0");
  await db.setSetting("max_archive_size", "0");

  engine = await import("../src/engine");
  await engine.runEngine();
  await (await import("../src/log")).Logger.flushAll();
});

test("duplicate dirs are deduped before the reads that would report source missing", async () => {
  const row = await db.store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE path = ?",
    ["a/dup.zip"],
  );
  expect(row?.status).toBe("done");
  expect(row?.error_kind).toBe(null);

  const commands = readFileSync(commandLog, "utf8").split("\n").filter(Boolean);
  const first = (needle: string) => commands.findIndex((line) => line.includes(needle));
  expect(first("dedupe newest")).toBeGreaterThanOrEqual(0);

  const tmpDedupe = first(`dedupe newest ${join(scanRoot, ".Rclone-Extractor-tmp")}`);
  const extract = first("archive extract");
  expect(tmpDedupe).toBeGreaterThanOrEqual(0);
  expect(extract).toBeGreaterThan(tmpDedupe);

  const srcDedupe = first(`dedupe newest ${join(scanRoot, "a")}`);
  const sourceCheck = commands.findIndex(
    (line) => line.includes(" lsl ") && line.includes("/a/dup.zip"),
  );
  expect(srcDedupe).toBeGreaterThanOrEqual(0);
  expect(sourceCheck).toBeGreaterThan(srcDedupe);

  const destDedupe = first(`dedupe newest ${appDir}`);
  const move = first("moveto");
  expect(destDedupe).toBeGreaterThanOrEqual(0);
  expect(move).toBeGreaterThan(destDedupe);

  const errors = await db.store.query<{ line: string }>(
    "SELECT line FROM log_lines WHERE kind = 'errors' AND line LIKE '%source missing%'",
  );
  expect(errors.length).toBe(0);
});
