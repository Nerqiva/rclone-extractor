import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-types-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  const binDir = join(base, "bin");
  const scanRoot = join(base, "scan");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scanRoot, { recursive: true });

  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  case "$*" in
    *--dirs-only*) exit 0 ;;
    *--fast-list*)
      printf './a.zip;100\\n./b.tar.gz;100\\n./c.rar;100\\n./d.set.part1.rar;100\\n./d.set.part2.rar;100\\n./e.7z;100\\n./f.iso;100\\n'
      ;;
    *) printf './big.bin;400000\\n' ;;
  esac
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  printf '40000 ./big.bin\\n'
  exit 0
fi
exit 0
`;
  for (const name of ["rclone", "rclonex"]) {
    const path = join(binDir, name);
    writeFileSync(path, script, { mode: 0o755 });
    chmodSync(path, 0o755);
  }
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONE_BIN = join(binDir, "rclone");
  process.env.RCLONEX_BIN = join(binDir, "rclonex");

  db = await import("../src/db");
  await db.initDb();
  await db.setSetting("scan_root", scanRoot);
  await db.setSetting("rclone_extractor_app_dir", "/rclone-extractor-app");
  await db.setSetting("min_archive_size", "0");
  await db.setSetting("max_archive_size", "0");
  await db.setSetting("queue_max", "500");
  await db.setSetting("archive_types", JSON.stringify([".zip", ".7z"]));

  engine = await import("../src/engine");
  await engine.runEngine();
});

test("queue is built only from selected archive types", async () => {
  expect(engine.engineState.total).toBe(2);

  const rows = await db.store.query<{ path: string }>(
    "SELECT path FROM archives ORDER BY path",
  );
    expect(rows.map((r) => r.path)).toEqual(["a.zip", "e.7z"]);
    const listed = await db.store.query<{ path: string }>(
    "SELECT path FROM archive_listing_items ORDER BY path",
  );
  expect(listed.map((r) => r.path)).toContain("b.tar.gz");
  expect(listed.map((r) => r.path)).toContain("c.rar");
  expect(listed.map((r) => r.path)).toContain("d.set.part2.rar");
  expect(listed.map((r) => r.path)).toContain("f.iso");
});
