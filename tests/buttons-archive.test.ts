import { test, expect, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { JobState } from "../src/engine";

const base = mkdtempSync(join(tmpdir(), "rx-buttons-"));
process.env.DATA_DIR = base;
delete process.env.DATABASE_URL;

const fixture = Buffer.from("0123456789ABCDEFGHI"); // 19 bytes
const fixturePath = join(base, "fixture.bin");
const binDir = join(base, "bin");
const mockDir = join(base, "mock");
const moveLog = join(base, "move.log");
mkdirSync(binDir, { recursive: true });
mkdirSync(mockDir, { recursive: true });
writeFileSync(fixturePath, fixture);

// Mock rclone: stat/cat back a fixed fixture; lsl reports the category copy absent only
// when the test drops a marker, and the original path absent by default.
const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
case "$1" in
  lsjson)
    printf '[{"Name":"f.bin","Path":"x","Size":19,"ModTime":"2024-03-01T10:20:30Z","IsDir":false}]'
    exit 0 ;;
  cat)
    shift
    offset=0; count=9999999
    while [ $# -gt 0 ]; do
      case "$1" in
        --offset) offset="$2"; shift 2 ;;
        --count) count="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    dd if="${fixturePath}" bs=1 skip="$offset" count="$count" 2>/dev/null
    exit 0 ;;
  lsl)
    case "$2" in
      *protected_archives*)
        if [ -f "${mockDir}/category_absent" ]; then exit 3; fi
        echo "categoryentry"; exit 0 ;;
      *)
        if [ -f "${mockDir}/orig_present" ]; then echo "orig"; exit 0; fi
        exit 3 ;;
    esac
    ;;
  moveto)
    echo "$*" >> "${moveLog}"; exit 0 ;;
  lsf)
    exit 0 ;;
esac
exit 0
`;
writeFileSync(join(binDir, "rclone"), script, { mode: 0o755 });
process.env.PATH = `${binDir}:${process.env.PATH}`;

let store: typeof import("../src/db").store;
let engineState: typeof import("../src/engine").engineState;
let app: Hono;
let readErrorRows: typeof import("../src/errorrows").readErrorRows;
let renderFailureCards: typeof import("../src/errorrows").renderFailureCards;
let readPasswordRows: typeof import("../src/passwordrows").readPasswordRows;
let renderPasswordList: typeof import("../src/passwordrows").renderPasswordList;
let progressPanel: typeof import("../src/routes/dashboard").progressPanel;
let controlsFragment: typeof import("../src/views").controlsFragment;

beforeAll(async () => {
  const db = await import("../src/db");
  store = db.store;
  await db.initDb();
  await db.setSetting("scan_root", join(base, "scan"));
  await db.setSetting("rclone_extractor_app_dir", join(base, "scan", "app"));
  await db.setSetting("reuse_scan", "0");

  engineState = (await import("../src/engine")).engineState;
  const errorrows = await import("../src/errorrows");
  const passwordrows = await import("../src/passwordrows");
  const dashboard = await import("../src/routes/dashboard");
  const views = await import("../src/views");
  readErrorRows = errorrows.readErrorRows;
  renderFailureCards = errorrows.renderFailureCards;
  readPasswordRows = passwordrows.readPasswordRows;
  renderPasswordList = passwordrows.renderPasswordList;
  progressPanel = dashboard.progressPanel;
  controlsFragment = views.controlsFragment;

  const { actions } = await import("../src/routes/actions");
  const { pages } = await import("../src/routes/pages");
  const { logsapi } = await import("../src/routes/logsapi");
  app = new Hono();
  app.route("/", dashboard.dashboard);
  app.route("/", actions);
  app.route("/", pages);
  app.route("/", logsapi);
});

beforeEach(async () => {
  await store.run("DELETE FROM archives");
  await store.run("DELETE FROM archive_listing_items");
  await store.run("DELETE FROM archive_listings");
  await store.run("DELETE FROM log_lines");
  await store.run("DELETE FROM runs");
  rmSync(join(mockDir, "category_absent"), { force: true });
  rmSync(join(mockDir, "orig_present"), { force: true });
  rmSync(moveLog, { force: true });
  engineState.running = false;
  engineState.runId = 0;
  engineState.stage = "idle";
  engineState.activity = "";
  engineState.archiveInFlight = false;
  engineState.stopRequested = false;
  engineState.forceStop = false;
  engineState.deferredPasswordMoves = [];
  engineState.jobs = new Map();
  engineState.activeIds = new Set();
});

function job(id: number, phase: string, status: JobState["status"] = "active"): JobState {
  return {
    id,
    rel: `incoming/archive${id}.zip`,
    order: id,
    status,
    phase,
    command: "",
    stats: null,
    attempt: 0,
    cooldownUntil: 0,
    skipArchive: false,
    skipInspection: false,
    queueSkipped: false,
    groupKey: null,
    parts: [],
    finishedAt: "",
  };
}

async function insertArchive(opts: {
  path: string;
  status: string;
  errorKind?: string | null;
  size?: number;
}): Promise<number> {
  const now = new Date().toISOString();
  return store.insertReturningId(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)",
    [opts.path, opts.size ?? fixture.length, opts.status, opts.errorKind ?? null, now, now],
  );
}

async function insertLog(id: number, lines: string[]): Promise<void> {
  const { insertLogLines } = await import("../src/log");
  await insertLogLines({ scope: "archive", refId: id, kind: "extract" }, lines);
}

// 1. Skip archive
test("Skip archive: in-flight card renders a skip bound to that queue id", async () => {
  engineState.jobs = new Map([[41, job(41, "Extracting")]]);
  engineState.running = true;
  engineState.runId = 7;
  engineState.stage = "extracting";
  const html = await progressPanel();
  expect(html).toContain('aria-label="Skip archive41.zip"');
  expect(html).toContain(">Skip archive</button>");
  expect(html).toContain('hx-post="/run/skip"');
  expect(html).toContain(`hx-vals='{"target":"archive","id":"41"}'`);

  engineState.jobs = new Map([[41, job(41, "Moving to category")]]);
  expect(await progressPanel()).not.toContain("Skip archive");
});

test("Skip archive: POST skips the chosen job, not the first active one", async () => {
  const first = job(41, "Extracting");
  const second = job(42, "Extracting");
  engineState.jobs = new Map([
    [41, first],
    [42, second],
  ]);
  engineState.running = true;
  engineState.stage = "extracting";
  const form = new FormData();
  form.set("target", "archive");
  form.set("id", "42");
  const res = await app.request("/run/skip", { method: "POST", body: form });
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("Archive skipped");
  expect(second.skipArchive).toBe(true);
  expect(first.skipArchive).toBe(false);
});

// 2. Skip inspection
test("Skip inspection: control posts the id of the archive being inspected", async () => {
  engineState.jobs = new Map([
    [41, job(41, "Extracting")],
    [42, job(42, "Inspecting archive")],
  ]);
  engineState.running = true;
  engineState.stage = "extracting";
  engineState.activity = "Inspecting archive";
  engineState.archiveInFlight = true;
  const html = controlsFragment();
  expect(html).toContain(">Skip inspection</button>");
  expect(html).toContain(`hx-vals='{"target":"inspection","id":"42"}'`);
});

test("Skip inspection: a no-id request misses an inspecting job that is not first", async () => {
  const other = job(41, "Extracting");
  const inspecting = job(42, "Inspecting archive");
  engineState.jobs = new Map([
    [41, other],
    [42, inspecting],
  ]);
  engineState.running = true;
  engineState.stage = "extracting";
  engineState.activity = "Inspecting archive";
  engineState.archiveInFlight = true;
  const form = new FormData();
  form.set("target", "inspection");
  const res = await app.request("/run/skip", { method: "POST", body: form });
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("Nothing to skip right now.");
  expect(inspecting.skipInspection).toBe(false);
  expect(other.skipInspection).toBe(false);
});

test("Skip inspection: POST marks the requested inspecting job", async () => {
  const other = job(41, "Extracting");
  const inspecting = job(42, "Inspecting archive");
  engineState.jobs = new Map([
    [41, other],
    [42, inspecting],
  ]);
  engineState.running = true;
  engineState.stage = "extracting";
  engineState.activity = "Inspecting archive";
  engineState.archiveInFlight = true;
  const form = new FormData();
  form.set("target", "inspection");
  form.set("id", "42");
  const res = await app.request("/run/skip", { method: "POST", body: form });
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("Inspection skipped");
  expect(inspecting.skipInspection).toBe(true);
  expect(other.skipInspection).toBe(false);
});

// 3. Log view / Hide
test("Log view: error card exposes a toggle and the log it opens has the archive output", async () => {
  const id = await insertArchive({
    path: "incoming/logview.zip",
    status: "failed",
    errorKind: "extract",
  });
  await insertLog(id, ["$ rclone archive extract logview.zip", "ERROR: corrupt data"]);
  const html = renderFailureCards(await readErrorRows(store));
  expect(html).toContain(">Log view</button>");
  expect(html).toContain(`data-log-toggle="${id}"`);
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain(`aria-controls="er-log-${id}"`);
  expect(html).toContain(`id="er-log-${id}" hidden`);

  const res = await app.request(`/logs/archive/${id}/fragment?limit=300`);
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("ERROR: corrupt data");
});

test("Log view: job card toggle names the log viewer it controls", async () => {
  engineState.jobs = new Map([[43, job(43, "Extracting")]]);
  engineState.running = true;
  engineState.runId = 7;
  engineState.stage = "extracting";
  const html = await progressPanel();
  expect(html).toContain('data-log-toggle="43"');
  expect(html).toContain('aria-label="Log view for archive43.zip"');
  expect(html).toContain('aria-controls="job-log-43"');
  expect(html).toContain('id="job-log-43" hidden');
});

// 4. Download archive
test("Download archive: card links to the archive-file route and the route streams the file", async () => {
  const id = await insertArchive({
    path: "protected/download.rar",
    status: "auto_skipped",
    errorKind: "password",
  });
  const html = renderPasswordList(await readPasswordRows());
  expect(html).toContain(`href="/download/archive-file/${id}"`);
  expect(html).toContain(`data-archive-id="${id}"`);
  expect(html).toContain("data-download-archive");
  expect(html).toContain(">Download archive</a>");

  const res = await app.request(`/download/archive-file/${id}`);
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(fixture);
  expect(res.headers.get("Content-Disposition")).toContain("download.rar");
});

// 5. Copy all errors
test("Copy all errors: button targets the failure cards that hold the copied fields", async () => {
  const id = await insertArchive({
    path: "incoming/copy.zip",
    status: "failed",
    errorKind: "extract",
  });
  await insertLog(id, ["$ [Extracting] rclone archive extract copy.zip", "ERROR: bad zip"]);
  const skippedId = await insertArchive({
    path: "incoming/tiny.zip",
    status: "auto_skipped",
    errorKind: "tiny",
  });
  const res = await app.request("/errors");
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain('data-copy-table="#errorCards"');
  expect(html).toContain(">Copy all errors</button>");
  const start = html.indexOf('id="errorCards"');
  const end = html.indexOf("Skipped archives");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const failures = html.slice(start, end);
  expect(failures).toContain(`Queue ID #${id}`);
  expect(failures).toContain("error-name");
  expect(failures).toContain("stage-badge");
  expect(failures).toContain('class="pill err"');
  expect(failures).not.toContain(`Queue ID #${skippedId}`);
});

// 6. Delete
test("Delete: password card posts a confirmed delete and the route moves the file to its category", async () => {
  const id = await insertArchive({
    path: "protected/delete.rar",
    status: "auto_skipped",
    errorKind: "password",
  });
  const html = renderPasswordList(await readPasswordRows());
  expect(html).toContain(`hx-post="/archives/${id}/delete"`);
  expect(html).toContain('data-confirm="Move this archive to its category?|Delete"');
  expect(html).toContain('aria-label="Delete delete.rar (move to category)"');
  expect(html).toContain(">Delete</button>");

  writeFileSync(join(mockDir, "category_absent"), "");
  const res = await app.request(`/archives/${id}/delete`, { method: "POST" });
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("Moved to its category");
  const row = await store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.status).toBe("deleted");
  expect(row?.error_kind).toBe("password");
  expect(existsSync(moveLog)).toBe(true);
  expect(renderPasswordList(await readPasswordRows())).toContain(">Restore</button>");
});

// 7. Restore
test("Restore: in-category card posts restore and the route requeues the archive", async () => {
  const id = await insertArchive({
    path: "protected/restore.rar",
    status: "deleted",
    errorKind: "password",
  });
  const html = renderPasswordList(await readPasswordRows());
  expect(html).toContain(`hx-post="/archives/${id}/restore"`);
  expect(html).toContain('aria-label="Restore restore.rar"');
  expect(html).toContain(">Restore</button>");
  expect(html).not.toContain(`hx-post="/archives/${id}/delete"`);

  const res = await app.request(`/archives/${id}/restore`, { method: "POST" });
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("Restored");
  const row = await store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.status).toBe("queued");
  expect(row?.error_kind).toBeNull();
});

// 8. Per-card retry control
test("Retry failed archives: control posts run/retry-failed and the route requeues the failed row", async () => {
  const id = await insertArchive({
    path: "incoming/retry.zip",
    status: "failed",
    errorKind: "extract",
  });
  const html = renderFailureCards(await readErrorRows(store));
  expect(html).toContain(">Retry failed archives</button>");
  expect(html).toContain('hx-post="/run/retry-failed"');

  const res = await app.request("/run/retry-failed", { method: "POST" });
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("Task started.");
  const row = await store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.status).toBe("queued");
  expect(row?.error_kind).toBeNull();
  engineState.running = false;
});
