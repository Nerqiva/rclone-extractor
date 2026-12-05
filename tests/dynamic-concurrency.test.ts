import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let store: typeof import("../src/db").store;
let getSetting: typeof import("../src/db").getSetting;
let setSetting: typeof import("../src/db").setSetting;
let runEngine: typeof import("../src/engine").runEngine;
let engineState: typeof import("../src/engine").engineState;
let setConcurrency: typeof import("../src/engine").setConcurrency;
let gateDir: string;

async function waitFor(path: string, label: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-concurrency-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  gateDir = join(base, "gate");
  mkdirSync(gateDir, { recursive: true });

  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
command="$1"
if [ "$command" = "lsf" ]; then
  case "$*" in
    *--dirs-only*) exit 0 ;;
    *Rclone-Extractor-tmp*) echo "./big.bin;100000"; exit 0 ;;
  esac
  echo "./gate-a-first.zip;100"
  echo "./gate-a-second.zip;100"
  echo "./gate-a-third.zip;100"
  echo "./gate-z-last.zip;100"
  exit 0
fi
if [ "$command" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$command" = "archive" ] && [ "$2" = "list" ]; then printf "40000 ./big.bin\n"; exit 0; fi
if [ "$command" = "archive" ] && [ "$2" = "extract" ]; then
  src="$3"; dst="$4"
  case "$src" in
    *gate-a-first*|*gate-a-second*|*gate-a-third*)
      name=$(basename "$src" .zip)
      : > "${gateDir}/$name.started"
      i=0
      while [ ! -f "${gateDir}/release" ]; do
        sleep 0.01
        i=$((i + 1))
        [ "$i" -gt 1000 ] && break
      done ;;
    *gate-z-last*) : > "${gateDir}/gate-z-last.started" ;;
  esac
  mkdir -p "$dst"
  echo extracted > "$dst/big.bin"
  exit 0
fi
if [ "$command" = "move" ] || [ "$command" = "moveto" ]; then exit 0; fi
if [ "$command" = "purge" ]; then rm -rf "$2"; exit 0; fi
exit 0
`;
  const binPath = join(binDir, "rclonex");
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONEX_BIN = binPath;

  const db = await import("../src/db");
  await db.initDb();
  store = db.store;
  getSetting = db.getSetting;
  setSetting = db.setSetting;
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", join(scanRoot, "app"));

  const eng = await import("../src/engine");
  runEngine = eng.runEngine;
  engineState = eng.engineState;
  setConcurrency = eng.setConcurrency;
});

test("live resizing scales up, then retires workers after their current archive", async () => {
  await setSetting("concurrency", "1");
  await setSetting("scan_cache_key", "");

  const run = runEngine();
  await waitFor(join(gateDir, "gate-a-first.started"), "first extract to start");

  // One worker at the start: the fourth archive must not have started yet.
  expect(existsSync(join(gateDir, "gate-z-last.started"))).toBe(false);

  setConcurrency(3);
  await waitFor(join(gateDir, "gate-a-second.started"), "second extract after scale up");
  await waitFor(join(gateDir, "gate-a-third.started"), "third extract after scale up");

  // Three workers are now blocked in extract. Lowering concurrency must not
  // kill them mid-archive; the fourth archive must still wait for a free slot.
  setConcurrency(1);
  expect(existsSync(join(gateDir, "gate-z-last.started"))).toBe(false);

  writeFileSync(join(gateDir, "release"), "");
  await run;

  const rows = await store.query<{ status: string }>(
    "SELECT status FROM archives WHERE path LIKE 'gate-%'",
  );
  expect(rows).toHaveLength(4);
  expect(rows.every((row) => row.status === "done")).toBe(true);
}, 20000);
