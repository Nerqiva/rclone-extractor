import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArchiveParts } from "../src/archive";

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");
let scanRoot: string;

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-qb-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  const binDir = join(base, "bin");
  scanRoot = join(base, "scan");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scanRoot, { recursive: true });

  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  case "$*" in
    *--dirs-only*) exit 0 ;;
    *--fast-list*)
      printf './aaa.set.part1.rar;100\\n./aaa.set.part2.rar;100\\n./bbb.zip;100\\n./ccc.zip;100\\n./ddd.zip;100\\n'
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
  await db.setSetting("queue_max", "2");

  // A queued row that carries a stale error kind: the queue build must clear it.
  await db.store.run(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at) VALUES('aaa.set.part1.rar', 100, 'queued', 'other', 't', 't')",
  );

  engine = await import("../src/engine");
  await engine.runEngine();
});

test("queue build limits rows, attaches excluded companions and mirrors status", async () => {
  expect(engine.engineState.total).toBe(2);

  const rows = await db.store.query<{
    path: string;
    status: string;
    error_kind: string | null;
    parts: string;
  }>("SELECT path, status, error_kind, parts FROM archives ORDER BY path");
  expect(rows.map((r) => r.path)).toEqual(["aaa.set.part1.rar", "bbb.zip"]);

  // The companion is never queued, yet its parts ride on the first volume.
  expect(parseArchiveParts(rows[0].parts)).toEqual(["aaa.set.part2.rar"]);
  expect(parseArchiveParts(rows[1].parts)).toEqual([]);
  expect(rows[0].error_kind).toBeNull();

  const extras = await db.store.query<{ path: string }>(
    "SELECT path FROM archives WHERE path IN ('aaa.set.part2.rar','ccc.zip','ddd.zip')",
  );
  expect(extras).toEqual([]);

  for (const row of rows) {
    const item = await db.store.get1<{ status: string }>(
      "SELECT status FROM archive_listing_items WHERE path = ?",
      [row.path],
    );
    expect(item?.status).toBe(row.status);
  }
});

test("archive total size sums every volume in a multivolume set", async () => {
  const { archiveTotalSize } = await import("../src/listing");
  expect(await archiveTotalSize("aaa.set.part1.rar", ["aaa.set.part2.rar"])).toBe(200);
  expect(await archiveTotalSize("bbb.zip", [])).toBe(100);
});
