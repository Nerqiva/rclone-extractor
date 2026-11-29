import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

function runStopProbe(allPartsTrashed: boolean) {
  const base = mkdtempSync(join(tmpdir(), "rx-mv-settle-"));
  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });

  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsf" ]; then printf './mv.part1.rar;100\\n./mv.part2.rar;100\\n'; exit 0; fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  printf '300000 ./big.bin\\n'
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then exec sleep 60; fi
if [ "$1" = "lsl" ]; then
  case "$2" in
    */complete_extraction/mv.part1.rar) echo "present"; exit 0 ;;
    */complete_extraction/mv.part2.rar)
      if [ "\${RCLONE_ALL_PARTS_TRASHED:-0}" = "1" ]; then echo "present"; fi
      exit 0 ;;
    *) exit 0 ;;
  esac
fi
exit 0
`;
  const bin = join(binDir, "rclone");
  writeFileSync(bin, script, { mode: 0o755 });
  chmodSync(bin, 0o755);

  const probe = `
import { initDb, store, setSetting } from "./src/db";
import { runEngine, engineState, forceStopEngine } from "./src/engine";
await initDb();
await setSetting("scan_root", process.env.SCAN_ROOT);
await setSetting("rclone_extractor_app_dir", "/rclone-extractor-app");
await setSetting("min_archive_size", "0");
await setSetting("max_archive_size", "0");
const engine = runEngine();
const deadline = Date.now() + 10000;
while (engineState.stage !== "extracting" || engineState.activeIds.size === 0) {
  if (Date.now() > deadline) { console.error("never reached extracting"); process.exit(1); }
  await new Promise((r) => setTimeout(r, 50));
}
forceStopEngine();
await engine;
const rows = await store.query("SELECT status, parts FROM archives");
const lines = await store.query("SELECT line FROM log_lines WHERE scope='archive' AND kind='extract'");
console.log("PROBE " + JSON.stringify({
  statuses: rows.map((r) => r.status),
  parts: rows.map((r) => r.parts),
  lines: lines.map((l) => l.line),
}));
await store.close();
`;
  return spawnSync(process.execPath, ["-e", probe], {
    cwd: join(__dirname, ".."),
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      DATA_DIR: join(base, "data"),
      SCAN_ROOT: scanRoot,
      DATABASE_URL: "",
      RCLONE_ALL_PARTS_TRASHED: allPartsTrashed ? "1" : "0",
    },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function probeState(result: ReturnType<typeof spawnSync>) {
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  const line = String(result.stdout).split("\n").find((l) => l.startsWith("PROBE "));
  expect(line).toBeTruthy();
  return JSON.parse(line!.slice("PROBE ".length)) as {
    statuses: string[];
    parts: string[];
    lines: string[];
  };
}

test("a hard stop finalizes a set only when every part is in its category", () => {
  const state = probeState(runStopProbe(true));
  expect(state.statuses).toEqual(["done"]);
  expect(JSON.parse(state.parts[0])).toEqual(["mv.part2.rar"]);
  expect(state.lines.some((l) => l.includes("finalized as done"))).toBe(true);
}, 40_000);

test("a partially trashed set is re-queued", () => {
  const state = probeState(runStopProbe(false));
  expect(state.statuses).toEqual(["queued"]);
  expect(state.lines.some((l) => l.includes("finalized as done"))).toBe(false);
}, 40_000);
