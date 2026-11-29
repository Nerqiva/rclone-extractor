import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-source-missing-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  const binDir = join(base, "bin");
  const scanRoot = join(base, "scan");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scanRoot, { recursive: true });

  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
case "$1" in
  version) echo 'rclone v0.0.0-test'; exit 0 ;;
  lsl) echo 'entry'; exit 0 ;;
  lsf)
    case "$*" in
      *--dirs-only*) exit 0 ;;
      *--fast-list*) printf './gone.zip;100\\n'; exit 0 ;;
      *) printf './big.bin;40000\\n'; exit 0 ;;
    esac ;;
  moveto) echo 'source not found' 1>&2; exit 3 ;;
esac
exit 0
`;
  for (const name of ["rclone", "rclonex"]) {
    writeFileSync(join(binDir, name), script, { mode: 0o755 });
  }
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONE_BIN = join(binDir, "rclone");
  process.env.RCLONEX_BIN = join(binDir, "rclonex");

  db = await import("../src/db");
  await db.initDb();
  await db.setSetting("scan_root", scanRoot);
  await db.setSetting("rclone_extractor_app_dir", join(scanRoot, "app"));
  await db.setSetting("min_archive_size", "0");
  await db.setSetting("max_archive_size", "0");

  engine = await import("../src/engine");
  await engine.runEngine();
  await (await import("../src/log")).Logger.flushAll();
});

test("a missing source at category move time is an error and is not moved", async () => {
  const row = await db.store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE path = ?",
    ["gone.zip"],
  );
  expect(row?.status).toBe("failed");
  expect(row?.error_kind).toBe("source_missing");

  const logs = await db.store.query<{ level: string | null; line: string }>(
    "SELECT level, line FROM log_lines WHERE kind = 'errors' AND line LIKE '%source missing%'",
  );
  expect(logs.length).toBeGreaterThan(0);
  expect(logs.some((l) => l.level === "ERROR")).toBe(true);
});
