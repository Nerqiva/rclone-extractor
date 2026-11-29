import { test, expect, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db:
  | typeof import("../src/db")
  | null = null;
let runEngine: typeof import("../src/engine").runEngine;
let engineState: typeof import("../src/engine").engineState;
let getSetting: typeof import("../src/db").getSetting;
let setSetting: typeof import("../src/db").setSetting;
let readAll: typeof import("../src/log").readAll;
let replaceListing: typeof import("../src/listing").replaceListing;
let scanRoot: string;

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-s3-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;

  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });
  const appDir = join(scanRoot, "app");

  const script = `#!/bin/sh
# strip leading hard-coded --config <path> pair
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  echo "./a/b.zip;100000"
  echo "./a/c.zip;100000"
  echo "./torrent.zip;100000"
  echo "./website.zip;100000"
  echo "./tiny.zip;100000"
  echo "./empty.zip;100000"
  echo "./corrupt.zip;100000"
  echo "./app/legacy/old.zip;100000"
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  case "$*" in
    *torrent.zip*)
      printf '100 ./a.torrent\\n100 ./b.torrent\\n100 ./c.torrent\\n100 ./d.torrent\\n30720 ./big.bin\\n'
      exit 0 ;;
    *website.zip*)
      printf '100 ./index.html\\n100 ./style.css\\n100 ./app.js\\n30000 ./a.bin\\n30000 ./b.bin\\n30000 ./c.bin\\n30000 ./d.bin\\n'
      exit 0 ;;
    *tiny.zip*)
      printf '100 ./a\\n100 ./b\\n100 ./c\\n100 ./d\\n100 ./e\\n100 ./f\\n40000 ./g\\n40000 ./h\\n40000 ./i\\n40000 ./j\\n'
      exit 0 ;;
    *empty.zip*) exit 0 ;;
    *corrupt.zip*) echo 'not an archive' 1>&2; exit 1 ;;
    *) printf '40000 ./big.bin\\n'; exit 0 ;;
  esac
fi
if [ "$1" = "archive" ] && [ "$2" = "extract" ]; then
  case "$3" in
    *b.zip*) exit 0 ;;
    *c.zip*) echo "password required" 1>&2; exit 1 ;;
  esac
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
  getSetting = db.getSetting;
  setSetting = db.setSetting;
  replaceListing = (await import("../src/listing")).replaceListing;
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", appDir);
  await setSetting("remote_flags", "");

  const eng = await import("../src/engine");
  runEngine = eng.runEngine;
  engineState = eng.engineState;
  readAll = (await import("../src/log")).readAll;

  await runEngine();
});

beforeEach(async () => {
  await setSetting("scan_cache_key", "");
  await setSetting("scan_cache_state", "incomplete");
});

test("engine processes archives", async () => {
  const rows = await db!.store.query<{
    path: string;
    status: string;
    error_kind: string | null;
  }>("SELECT path, status, error_kind FROM archives ORDER BY path");
  const done = rows.filter((r) => r.status === "done");
  const skipped = rows.filter((r) => r.status === "auto_skipped");
  expect(done.length).toBe(1);
  expect(done[0].path).toBe("a/b.zip");
  expect(skipped.length).toBe(6);
  const kindByPath = new Map(skipped.map((r) => [r.path, r.error_kind]));
  expect(kindByPath.get("a/c.zip")).toBe("password");
  expect(kindByPath.get("torrent.zip")).toBe("torrent");
  expect(kindByPath.get("website.zip")).toBe("website");
  expect(kindByPath.get("tiny.zip")).toBe("tiny");
  expect(kindByPath.get("empty.zip")).toBe("empty");
  expect(kindByPath.get("corrupt.zip")).toBe("unreadable");
  expect(rows.some((r) => r.path.startsWith("app/"))).toBe(false);
  expect(engineState.done).toBe(1);
  expect(engineState.skipped).toBe(6);
  expect(await getSetting("scan_root")).toBeTruthy();
});

test("skipped archives are not extracted", async () => {
  const skipped = await db!.store.query<{ id: number; path: string }>(
    // c.zip fails during extraction (password); the content filters must not
    // invoke extract at all.
    "SELECT id, path FROM archives WHERE status='auto_skipped' AND error_kind <> 'password'",
  );
  for (const row of skipped) {
    const lines = await readAll({
      scope: "archive",
      refId: Number(row.id),
      kind: "extract",
    });
    expect(
      lines.some((line) => line.includes("$ rclone archive extract")),
      `${row.path} should not have been extracted`,
    ).toBe(false);
  }
});

test("run log and error log include the active rclone command", async () => {
  const main = await readAll({
    scope: "run",
    refId: engineState.runId,
    kind: "main",
  });
  expect(
    main.some((line) => line.includes("$ rclone") && line.includes("lsf")),
  ).toBe(true);

  const errors = await readAll({
    scope: "run",
    refId: engineState.runId,
    kind: "errors",
  });
  const commandLine = errors.find(
    (line) => line.includes("archive extract") && line.includes("c.zip"),
  );
  expect(commandLine).toBeDefined();
});

test("per-archive log marks the failing command and holds raw binary output", async () => {
  const row = await db!.store.get1<{ id: number }>(
    "SELECT id FROM archives WHERE path='a/c.zip'",
  );
  expect(row).toBeDefined();
  const lines = await readAll({
    scope: "archive",
    refId: Number(row!.id),
    kind: "extract",
  });
  // The raw stderr of the failed extract is stored verbatim...
  expect(lines.some((line) => line.includes("password required"))).toBe(true);
  // ...preceded by the command that produced it and a separator.
  expect(lines.some((line) => line.includes("$ [Extracting]") && line.includes("archive extract"))).toBe(true);
  expect(lines.some((line) => line.includes("---"))).toBe(true);
  expect(lines.some((line) => line.includes("skipped ("))).toBe(false);
});

test("archive log separates each command with a marker", async () => {
  const row = await db!.store.get1<{ id: number }>(
    "SELECT id FROM archives WHERE path='a/b.zip'",
  );
  expect(row).toBeDefined();
  const lines = await readAll({
    scope: "archive",
    refId: Number(row!.id),
    kind: "extract",
  });
  expect(lines.filter((line) => line.includes("$ [") && line.includes("rclone")).length).toBeGreaterThanOrEqual(3);
  expect(lines.some((line) => line.includes("---"))).toBe(true);
});

test("promote command excludes the tmp workspace from the destination", async () => {
  const main = await readAll({
    scope: "run",
    refId: engineState.runId,
    kind: "main",
  });
  expect(
    main.some(
      (line) =>
        line.includes("$ rclone") &&
        line.includes("move") &&
        line.includes("--exclude") &&
        line.includes("/.Rclone-Extractor-tmp/**"),
    ),
  ).toBe(true);
});

test("run dir is purged and rmdir is never used after processing", async () => {
  const main = await readAll({
    scope: "run",
    refId: engineState.runId,
    kind: "main",
  });
  expect(main.some((line) => line.includes("rmdir"))).toBe(false);
  expect(
    main.some(
      (line) =>
        line.includes("$ rclone") &&
        line.includes("purge") &&
        /\.Rclone-Extractor-tmp\/run_\d+["']?\s*$/.test(line),
    ),
  ).toBe(true);
});

test("done paths stay excluded on a later run", async () => {
  await runEngine();
  expect(engineState.total).toBe(0);
  const row = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path='a/b.zip'",
  );
  expect(row?.status).toBe("done");
  const item = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archive_listing_items WHERE path='a/b.zip'",
  );
  expect(item?.status).toBe("done");
});

test("queued listing items under the app dir are not selected", async () => {
  await db!.store.run(
    "INSERT OR REPLACE INTO archives(path, size, status, created_at, updated_at) VALUES('app/legacy.zip', 1, 'queued', 't', 't')",
  );
  await replaceListing(scanRoot, [
    { path: "app/legacy.zip", size: 1 },
    { path: "outside.zip", size: 100000 },
  ]);
  await runEngine();
  expect(engineState.total).toBe(1);
  const row = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path='app/legacy.zip'",
  );
  expect(row?.status).toBe("queued");
  const outside = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path='outside.zip'",
  );
  expect(outside?.status).toBe("done");
  await db!.store.run(
    "DELETE FROM archives WHERE path IN ('app/legacy.zip','outside.zip')",
  );
});

test("resume recovers stale extracting rows", async () => {
  await db!.store.run(
    "INSERT OR REPLACE INTO archives(path, size, status, created_at, updated_at) VALUES('stale.zip', 5, 'processing', 't', 't')",
  );
  const eng = await import("../src/engine");
  const recovered = await eng.recoverStale();
  expect(recovered).toBeGreaterThanOrEqual(1);
  const row = await db!.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE path='stale.zip'",
  );
  expect(row?.status).toBe("queued");
});
