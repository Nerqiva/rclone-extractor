import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

function runStopProbe(sourcePresent: boolean) {
  const base = mkdtempSync(join(tmpdir(), "rx-trash-settle-"));
  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });
  const dataDir = join(base, "data");

  // lsl reports the trash copy; the source is absent unless the archive was
  // re-uploaded. Extraction hangs so the stop lands mid-flight.
  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsf" ]; then echo "./victim.zip;100000"; exit 0; fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  printf '300000 ./big.bin\\n'
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then exec sleep 60; fi
if [ "$1" = "lsl" ]; then
  case "$2" in
    */.Trash/*) echo "present"; exit 0 ;;
    *) if [ "\${RCLONE_SOURCE_PRESENT:-0}" = "1" ]; then echo "present"; fi; exit 0 ;;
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
const rows = await store.query("SELECT status FROM archives");
const lines = await store.query("SELECT line FROM log_lines WHERE scope='archive' AND kind='extract'");
console.log("PROBE " + JSON.stringify({
  statuses: rows.map((r) => r.status),
  lines: lines.map((l) => l.line),
}));
await store.close();
`;
  return spawnSync(process.execPath, ["-e", probe], {
    cwd: join(__dirname, ".."),
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      DATA_DIR: dataDir,
      SCAN_ROOT: scanRoot,
      DATABASE_URL: "",
      RCLONE_SOURCE_PRESENT: sourcePresent ? "1" : "0",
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
    lines: string[];
  };
}

test("hard stop finalizes as done when the trash copy already exists", () => {
  const state = probeState(runStopProbe(false));
  expect(state.statuses).toEqual(["done"]);
  expect(state.lines.some((l: string) => l.includes("finalized as done"))).toBe(true);
}, 40_000);

test("a stale trash copy does not finalize a re-uploaded archive as done", () => {
  const state = probeState(runStopProbe(true));
  expect(state.statuses).toEqual(["queued"]);
  expect(state.lines.some((l: string) => l.includes("finalized as done"))).toBe(false);
}, 40_000);
