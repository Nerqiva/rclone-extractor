import { test, expect, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, existsSync } from "node:fs";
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
let queueFailedArchives: typeof import("../src/engine").queueFailedArchives;
let scanRoot: string;
let initialRunId = 0;

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-s3-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;

  const binDir = join(base, "bin");
  const retryRestored = join(base, "retry-restored");
  mkdirSync(binDir, { recursive: true });
  scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });
  const appDir = join(scanRoot, "app");

  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then
  shift 2
fi
command="$1"
if [ "$command" = "purge" ]; then rm -rf "$2"; exit 0; fi
if [ "$command" = "lsf" ]; then
  case "$*" in
    *--dirs-only*)
      path="$1"
      [ -d "$path" ] && find "$path" -mindepth 1 -maxdepth 1 -type d -printf '%f\\n'
      exit 0 ;;
  esac
fi
if [ "$command" = "lsl" ]; then
  case "$*" in
    *retry-me.zip*)
      case "$*" in
        *failed_archives/corrupted_archives*) [ -f "${retryRestored}" ] && exit 3 || { echo present; exit 0; } ;;
        *) [ -f "${retryRestored}" ] && { echo present; exit 0; } || exit 3 ;;
      esac ;;
  esac
  echo "present"; exit 0
fi
if [ "$command" = "moveto" ]; then
  case "$*" in *retry-me.zip*) touch "${retryRestored}";; esac
  exit 0
fi
if [ "$command" = "lsf" ]; then
  case "$*" in
    *Rclone-Extractor-tmp*) echo "./big.bin;100000"; exit 0 ;;
  esac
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
if [ "$command" = "archive" ] && [ "$2" = "list" ]; then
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
if [ "$command" = "archive" ] && [ "$2" = "extract" ]; then
  mkdir -p "$4"
  echo extracted > "$4/resumable-data"
  case "$3" in
    *failed_archives/corrupted_archives/retry-me.zip*) exit 0 ;;
    *missing-retry.zip*) echo 'source file not found (HTTP 404)' 1>&2; exit 1 ;;
    *b.zip*) exit 0 ;;
    *c.zip*) echo "password required" 1>&2; exit 1 ;;
  esac
  exit 0
fi
exit 0
`;
  const binPath = join(binDir, "rclonex");
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONEX_BIN = binPath;

  db = await import("../src/db");
  await db.initDb();
  getSetting = db.getSetting;
  setSetting = db.setSetting;
  replaceListing = (await import("../src/listing")).replaceListing;
  await setSetting("scan_root", scanRoot);
  await setSetting("rclone_extractor_app_dir", appDir);

  const eng = await import("../src/engine");
  runEngine = eng.runEngine;
  queueFailedArchives = eng.queueFailedArchives;
  engineState = eng.engineState;
  readAll = (await import("../src/log")).readAll;

  await runEngine();
  initialRunId = engineState.runId;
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
  // The stub's extracted tree is one normal .bin file for every archive, so
  // only the password failure is skipped; content is judged after extraction.
  expect(done.length).toBe(6);
  expect(skipped.length).toBe(1);
  expect(skipped[0].path).toBe("a/c.zip");
  expect(skipped[0].error_kind).toBe("password");
  expect(rows.some((r) => r.path.startsWith("app/"))).toBe(false);
  expect(engineState.done).toBe(6);
  expect(engineState.skipped).toBe(1);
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
      lines.some((line) => line.includes("$ ") && line.includes("rclonex archive extract")),
      `${row.path} should not have been extracted`,
    ).toBe(false);
  }
});

test("run log and error log include the active RcloneX command", async () => {
  const main = await readAll({
    scope: "run",
    refId: engineState.runId,
    kind: "main",
  });
  expect(
    main.some((line) => line.includes("$ ") && line.includes("rclonex") && line.includes("lsf")),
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

test("failed archives can be queued for retry without starting a run", async () => {
  await db!.store.run(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at, parts) VALUES('retry-me.zip', 10, 'failed', 'corrupted', 't', 't', '[]')",
  );
  const row = await db!.store.get1<{ id: number; retry: number; status: string }>(
    "SELECT id, retry, status FROM archives WHERE path='retry-me.zip'",
  );
  expect(row?.status).toBe("failed");
  const result = await queueFailedArchives([Number(row!.id)]);
  expect(result).toEqual({ ok: true, queued: 1 });
  const queued = await db!.store.get1<{ retry: number; status: string }>(
    "SELECT retry, status FROM archives WHERE id=?", [row!.id],
  );
  expect(queued?.status).toBe("queued");
  expect(Boolean(queued?.retry)).toBe(true);
  expect(engineState.running).toBe(false);
  await runEngine();
  const retryLines = await readAll({ scope: "archive", refId: Number(row!.id), kind: "extract" });
  expect(retryLines.some((line) => line.includes("failed_archives/corrupted_archives/retry-me.zip"))).toBe(true);
  expect(retryLines.some((line) => line.includes(`archive extract ${scanRoot}/app/failed_archives/corrupted_archives/retry-me.zip`))).toBe(true);
  expect(retryLines.some((line) => line.includes(`moveto ${scanRoot}/app/failed_archives/corrupted_archives/retry-me.zip ${scanRoot}/retry-me.zip`))).toBe(false);
  const retried = await db!.store.get1<{ retry: number; status: string }>(
    "SELECT retry, status FROM archives WHERE id=?", [row!.id],
  );
  expect(retried?.status).toBe("done");
  expect(Boolean(retried?.retry)).toBe(false);
  await db!.store.run("DELETE FROM archives WHERE id=?", [row!.id]);
});

test("live retries are inserted before ordinary queued work", async () => {
  await db!.store.run(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at, parts) VALUES('live-retry.zip', 10, 'failed', 'other', 't', 't', '[]')",
  );
  const row = await db!.store.get1<{ id: number }>("SELECT id FROM archives WHERE path='live-retry.zip'");
  const wasRunning = engineState.running;
  const oldStage = engineState.stage;
  const oldAcceptingRetries = engineState.acceptingRetries;
  const oldJobs = engineState.jobs;
  const oldTotal = engineState.total;
  engineState.running = true;
  engineState.stage = "extracting";
  engineState.acceptingRetries = true;
  engineState.jobs = new Map([[999999, {
    id: 999999, rel: "ordinary.zip", order: 0, status: "queued", phase: "", command: "", stats: null,
    attempt: 0, cooldownUntil: 0, skipArchive: false, queueSkipped: false, parts: [], finishedAt: "",
  }]]);
  const result = await queueFailedArchives([Number(row!.id)]);
  expect(result).toEqual({ ok: true, queued: 1 });
  expect([...engineState.jobs.values()].filter((job) => job.status === "queued").map((job) => job.rel))
    .toEqual(["live-retry.zip", "ordinary.zip"]);
  engineState.running = wasRunning;
  engineState.stage = oldStage;
  engineState.acceptingRetries = oldAcceptingRetries;
  engineState.jobs = oldJobs;
  engineState.total = oldTotal;
  await db!.store.run("DELETE FROM archives WHERE id=?", [row!.id]);
});

test("an extraction source 404 stops before inspection and remains failed", async () => {
  await db!.store.run(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at, parts) VALUES('missing-retry.zip', 10, 'failed', 'other', 't', 't', '[]')",
  );
  const row = await db!.store.get1<{ id: number }>("SELECT id FROM archives WHERE path='missing-retry.zip'");
  const resumeDir = join(scanRoot, ".Rclone-Extractor-tmp", "extrated-data", String(row!.id));
  mkdirSync(resumeDir, { recursive: true });
  writeFileSync(join(resumeDir, "resumable-data"), "previous extraction data");
  await queueFailedArchives([Number(row!.id)]);
  await runEngine();
  const failed = await db!.store.get1<{ status: string; error_kind: string }>(
    "SELECT status, error_kind FROM archives WHERE id=?", [row!.id],
  );
  expect(failed).toEqual({ status: "failed", error_kind: "source_missing" });
  const lines = await readAll({ scope: "archive", refId: Number(row!.id), kind: "extract" });
  expect(lines.some((line) => line.includes("archive list"))).toBe(false);
  expect(existsSync(join(scanRoot, ".Rclone-Extractor-tmp", "extrated-data", String(row!.id), "resumable-data"))).toBe(true);
  await db!.store.run("DELETE FROM archives WHERE id=?", [row!.id]);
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
  expect(lines.filter((line) => line.includes("$ [") && line.includes("rclonex")).length).toBeGreaterThanOrEqual(3);
  expect(lines.some((line) => line.includes("---"))).toBe(true);
});

test("promote command excludes the tmp workspace from the destination", async () => {
  const main = await readAll({
    scope: "run",
    refId: initialRunId,
    kind: "main",
  });
  expect(
    main.some(
      (line) =>
        line.includes("$ ") && line.includes("rclonex") &&
        line.includes("move") &&
        line.includes("--exclude") &&
        line.includes("/.Rclone-Extractor-tmp/**"),
    ),
  ).toBe(true);
});

test("successful extraction data is purged after promotion", async () => {
  const main = await readAll({
    scope: "run",
    refId: initialRunId,
    kind: "main",
  });
  expect(
    main.some(
      (line) =>
        line.includes("$ ") && line.includes("rclonex") &&
        line.includes("purge") &&
        line.includes("/.Rclone-Extractor-tmp/extrated-data/"),
    ),
  ).toBe(true);
});

test("run start preserves retained extraction data", async () => {
  const tmpRoot = join(scanRoot, ".Rclone-Extractor-tmp");
  const review = await db!.store.get1<{ id: number }>(
    "SELECT id FROM archives WHERE path='a/b.zip'",
  );
  const reviewTree = join(tmpRoot, "extrated-data", String(review!.id));
  const staleTree = join(tmpRoot, "extrated-data", "999999");
  const otherTemp = join(tmpRoot, "custom-temp", "old");
  mkdirSync(reviewTree, { recursive: true });
  writeFileSync(join(reviewTree, "review-data"), "keep");
  mkdirSync(staleTree, { recursive: true });
  writeFileSync(join(staleTree, "old-data"), "remove");
  mkdirSync(otherTemp, { recursive: true });
  writeFileSync(join(otherTemp, "old-data"), "remove");
  await db!.store.run(
    "UPDATE archives SET review_state='awaiting_review' WHERE id=?",
    [review!.id],
  );

  await runEngine();

  expect(existsSync(join(reviewTree, "review-data"))).toBe(true);
  expect(existsSync(join(staleTree, "old-data"))).toBe(true);
  expect(existsSync(join(otherTemp, "old-data"))).toBe(true);
  await db!.store.run("UPDATE archives SET review_state='' WHERE id=?", [review!.id]);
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

test("resume recovers stale processing rows", async () => {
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
