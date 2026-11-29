import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db") | null = null;
let runEngine: typeof import("../src/engine").runEngine;
let setSetting: typeof import("../src/db").setSetting;
let replaceListing: typeof import("../src/listing").replaceListing;

function row(path: string) {
  return db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path = ?",
    [path],
  );
}

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-sortqueue-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;

  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });

  // Listing order is deliberately the opposite of the configured size order.
  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  case "$*" in
    *Rclone-Extractor-tmp*) echo "./big.bin;100000"; exit 0 ;;
  esac
  echo "./small.zip;1000"
  echo "./medium.zip;2000"
  echo "./big.zip;3000"
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  printf '40000 ./data.bin\\n'
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then
  exit 0
fi
exit 0
`;
  const binPath = join(binDir, "rclone");
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH}`;

  db = await import("../src/db");
  await db.initDb();
  setSetting = db.setSetting;
  replaceListing = (await import("../src/listing")).replaceListing;
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", "/rclone-extractor-app");
  await setSetting("queue_max", "2");
  await setSetting("sort_by", "size");
  await setSetting("sort_dir", "desc");

  // Listing order is the opposite of the configured size order.
  await replaceListing(scanRoot, [
    { path: "small.zip", size: 1000 },
    { path: "medium.zip", size: 2000 },
    { path: "big.zip", size: 3000 },
  ]);

  const eng = await import("../src/engine");
  runEngine = eng.runEngine;
  await runEngine();
});

test("sort_by and sort_dir pick archives from the whole listing before queue_max", async () => {
  expect((await row("big.zip"))?.status).toBe("done");
  expect((await row("medium.zip"))?.status).toBe("done");
  // queue_max leaves small.zip in the listing; no archives row is created.
  expect(await row("small.zip")).toBeNull();
  const item = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archive_listing_items WHERE path = 'small.zip'",
  );
  expect(item?.status).toBe("queued");
  const processed = await db!.store.query<{ path: string }>(
    "SELECT path FROM archives ORDER BY path",
  );
  expect(processed.map((r) => r.path)).toEqual(["big.zip", "medium.zip"]);
  const run = await db!.store.get1<{ total: number }>(
    "SELECT total FROM runs ORDER BY id DESC LIMIT 1",
  );
  expect(run?.total).toBe(2);
});
