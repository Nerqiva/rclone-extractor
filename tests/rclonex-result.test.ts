import { test, expect, beforeAll, beforeEach } from "bun:test";
import {
  mkdtempSync,
  writeFileSync,
  chmodSync,
  mkdirSync,
  rmSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * RcloneX result lines are observed through a real engine run with stub
 * binaries. The stub prints the configured raw lines, so tests assert run
 * diagnostics, archive status and the per-archive log the user can read.
 */
let db: typeof import("../src/db");
let runEngine: typeof import("../src/engine").runEngine;
let engineState: typeof import("../src/engine").engineState;
let setSetting: typeof import("../src/db").setSetting;
let store: typeof import("../src/db").store;

let base = "";
let markDir = "";
let rcloneLog = "";
let rclonexLog = "";

function writeMark(name: string, content: string): void {
  writeFileSync(join(markDir, name), content);
}
function rmMark(name: string): void {
  rmSync(join(markDir, name), { force: true });
}
function readLog(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}
function resetLogs(): void {
  rmSync(rcloneLog, { force: true });
  rmSync(rclonexLog, { force: true });
}
async function runLines(kind: "main" | "errors"): Promise<string[]> {
  const rows = await store.query<{ line: string }>(
    "SELECT line FROM log_lines WHERE scope='run' AND ref_id=? AND kind=?",
    [engineState.runId, kind],
  );
  return rows.map((r) => r.line);
}
async function archiveRawLines(rel: string): Promise<string[]> {
  const row = await store.get1<{ id: number | string }>(
    "SELECT id FROM archives WHERE path=?",
    [rel],
  );
  if (!row) return [];
  const rows = await store.query<{ line: string }>(
    "SELECT line FROM log_lines WHERE scope='archive' AND ref_id=? AND kind='extract'",
    [row.id],
  );
  return rows.map((r) => r.line);
}
async function archiveState(rel: string): Promise<{ status: string; errorKind: string | null }> {
  const row = await store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE path=?",
    [rel],
  );
  return { status: row?.status ?? "", errorKind: row?.error_kind ?? null };
}

const stubScript = (label: string, log: string) => `#!/bin/sh
M="${markDir}"
echo "${label} $*" >> "${log}"
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsf" ]; then
  cat "$M/scan_out" 2>/dev/null
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  cat "$M/list_out" 2>/dev/null
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then
  if [ -f "$M/extract_out" ]; then cat "$M/extract_out"; fi
  if [ -f "$M/extract_err" ]; then cat "$M/extract_err" >&2; fi
  c=$(cat "$M/extract_code" 2>/dev/null || echo 0)
  exit "$c"
fi
exit 0
`;

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "rx-result-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  markDir = join(base, "marks");
  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(markDir, { recursive: true });
  mkdirSync(join(base, "scan"), { recursive: true });
  rcloneLog = join(base, "rclone.log");
  rclonexLog = join(base, "rclonex.log");
  writeFileSync(join(binDir, "rclone"), stubScript("rclone", rcloneLog), { mode: 0o755 });
  writeFileSync(join(binDir, "rclonex"), stubScript("rclonex", rclonexLog), { mode: 0o755 });
  chmodSync(join(binDir, "rclone"), 0o755);
  chmodSync(join(binDir, "rclonex"), 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONEX_BIN = join(binDir, "rclonex");

  const eng = await import("../src/engine");
  runEngine = eng.runEngine;
  engineState = eng.engineState;
  const d = await import("../src/db");
  db = d;
  store = d.store;
  setSetting = d.setSetting;
  await d.initDb();
  await setSetting("scan_root", join(base, "scan"));
  await setSetting("remote_flags", "");
  await setSetting("min_archive_size", "0");
  await setSetting("max_archive_size", "0");
});

beforeEach(async () => {
  await store.run("DELETE FROM log_lines");
  await store.run("DELETE FROM archives");
  await store.run("DELETE FROM runs");
  for (const name of ["extract_out", "extract_err", "extract_code"]) rmMark(name);
  writeMark("scan_out", "./one.rar;100000\n");
  writeMark("list_out", "40000 ./big.bin\n");
  resetLogs();
  await setSetting("retry_cooldown_seconds", "0");
  await setSetting("rclonex_extract_extra_flags", "");
  await setSetting("scan_cache_key", "");
  await setSetting("scan_cache_state", "incomplete");
  engineState.running = false;
});

test("an extracted result line adds a run diagnostic and keeps the raw line in the archive log", async () => {
  const raw = "2026/11/29 12:00:00 NOTICE: one.rar: Extracted 3 files";
  writeMark("extract_out", `${raw}\n`);
  await runEngine();

  expect(await archiveState("one.rar")).toEqual({ status: "done", errorKind: null });
  expect(await runLines("main")).toContain("extracted 3 files: one.rar");
  expect(await archiveRawLines("one.rar")).toContain(raw);
});

test("a stopped result line is appended to the extract failure diagnostic", async () => {
  writeMark("extract_out", "Extraction stopped after 2 files\n");
  writeMark("extract_code", "1");
  await runEngine();

  expect(await archiveState("one.rar")).toEqual({ status: "failed", errorKind: "extract" });
  expect(await runLines("errors")).toContain("extract failed: one.rar [stopped after 2 files]");
  expect(await archiveRawLines("one.rar")).toContain("Extraction stopped after 2 files");
});

test("a would-extract result line on a dry run reports the same run diagnostic", async () => {
  await setSetting("rclonex_extract_extra_flags", "--dry-run");
  const raw = "2026/11/29 12:00:00 INFO  : one.rar: Would extract 3 files";
  writeMark("extract_out", `${raw}\n`);
  await runEngine();

  expect(await archiveState("one.rar")).toEqual({ status: "done", errorKind: null });
  expect(await runLines("main")).toContain("extracted 3 files: one.rar");
  expect(await archiveRawLines("one.rar")).toContain(raw);
  expect(readLog(rclonexLog)).toContain("--dry-run");
});

test("WARNING and loader stderr lines stay verbatim without changing the count", async () => {
  writeMark("extract_out", "2026/11/29 12:00:00 NOTICE: Extracted 2 files\n");
  const warning = "2026/11/29 12:00:00 WARNING: codec missing";
  const loader = "Could not load /path/libc7zip.so: reason";
  const summary = "Total files extracted 99";
  writeMark("extract_err", `${warning}\n${loader}\n${summary}\n`);
  await runEngine();

  const main = await runLines("main");
  expect(main).toContain("extracted 2 files: one.rar");
  expect(main.some((l) => l.includes("extracted 99 files:"))).toBe(false);
  const raw = await archiveRawLines("one.rar");
  expect(raw).toContain(warning);
  expect(raw).toContain(loader);
  expect(raw).toContain(summary);
});

test("an older binary with no result lines still succeeds", async () => {
  await runEngine();

  expect(await archiveState("one.rar")).toEqual({ status: "done", errorKind: null });
  const main = await runLines("main");
  expect(main.some((l) => /^extracted \d+ files:/.test(l))).toBe(false);
});
