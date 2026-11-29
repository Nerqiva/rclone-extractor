import { test, expect, beforeAll, beforeEach, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

/**
 * One focused behavior test per run-control button. Each test drives the real
 * route handler or the rendered fragment and asserts what the user sees and
 * the side effect the button promises. The engine is stubbed so Start/Retry
 * can be exercised without spawning rclone.
 */
const base = mkdtempSync(join(tmpdir(), "rx-buttons-"));
process.env.DATA_DIR = base;
delete process.env.DATABASE_URL;

type Engine = typeof import("../src/engine");
type Db = typeof import("../src/db");
type Views = typeof import("../src/views");
type Ui = typeof import("../src/ui");
type ErrorRows = typeof import("../src/errorrows");

let engine: Engine;
let db: Db;
let views: Views;
let ui: Ui;
let errorrows: ErrorRows;
let app: Hono;
let startCalls = 0;

beforeAll(async () => {
  const real = await import("../src/engine");
  engine = real;
  mock.module("../src/engine", () => ({
    ...real,
    runEngine: () => {
      startCalls += 1;
      return Promise.resolve();
    },
  }));

  db = await import("../src/db");
  await db.initDb();
  await db.setSetting("scan_root", join(base, "scan"));

  views = await import("../src/views");
  ui = await import("../src/ui");
  errorrows = await import("../src/errorrows");
  const { actions } = await import("../src/routes/actions");
  const { dashboard } = await import("../src/routes/dashboard");
  app = new Hono();
  app.route("/", dashboard);
  app.route("/", actions);
});

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

beforeEach(async () => {
  startCalls = 0;
  engine.engineState.running = false;
  engine.engineState.stopRequested = false;
  engine.engineState.forceStop = false;
  engine.engineState.stage = "idle";
  engine.engineState.activity = "";
  engine.engineState.archiveInFlight = false;
  engine.engineState.jobs = new Map();
  await db.store.run("DELETE FROM archives");
  await db.store.run("DELETE FROM archive_listing_items");
  await db.store.run("DELETE FROM archive_listings");
  await db.setSetting("cancel", "0");
});

async function post(path: string, fields?: Record<string, string>): Promise<Response> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields ?? {})) form.set(key, value);
  return app.request(path, { method: "POST", body: form });
}

function toast(res: Response): string {
  return res.headers.get("HX-Trigger") ?? "";
}

async function insertArchive(
  path: string,
  status: string,
  errorKind: string | null,
): Promise<void> {
  const ts = new Date().toISOString();
  await db.store.run(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)",
    [path, 100, status, errorKind, ts, ts],
  );
}

async function archiveState(
  path: string,
): Promise<{ status: string; error_kind: string | null }> {
  const row = await db.store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE path = ?",
    [path],
  );
  return { status: row?.status ?? "", error_kind: row?.error_kind ?? null };
}

type Job = import("../src/engine").JobState;
function queuedJob(id: number): Job {
  return {
    id,
    rel: `incoming/archive${id}.zip`,
    order: id - 1,
    status: "queued",
    phase: "",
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

// ---- Start ---------------------------------------------------------------

test("START: idle controls show a Start button that posts /run/start", () => {
  const html = views.controlsFragment();
  expect(html).toContain('data-engine-state="idle"');
  expect(html).toContain('hx-post="/run/start"');
  expect(html).toContain(">Start</button>");
  expect(html).not.toContain(">Stop</button>");
});

test("START: clicking Start starts the engine and reports it started", async () => {
  const res = await post("/run/start");
  expect(res.status).toBe(200);
  expect(toast(res)).toContain("Task started.");
  expect(startCalls).toBe(1);
});

test("START: Start while a task is running is refused", async () => {
  engine.engineState.running = true;
  const res = await post("/run/start");
  expect(toast(res)).toContain("A task is already running.");
  expect(startCalls).toBe(0);
});

// ---- Stop (soft) ----------------------------------------------------------

test("STOP soft: the running controls open a modal with a Soft stop choice", () => {
  engine.engineState.running = true;
  const controls = views.controlsFragment();
  expect(controls).toContain('data-modal-open="stop-modal"');
  expect(controls).toContain(">Stop</button>");
  const layout = ui.layout("Progress", "<p>x</p>", "dashboard");
  expect(layout).toContain(`hx-post="/run/stop" hx-vals='{"mode":"soft"}'`);
  expect(layout).toContain(">Soft stop</button>");
  expect(layout).toContain("Finish in-flight archives, then stop.");
});

test("STOP soft: posting soft stop requests cancel without forcing", async () => {
  engine.engineState.running = true;
  const res = await post("/run/stop", { mode: "soft" });
  expect(res.status).toBe(200);
  expect(toast(res)).toContain("Stop requested. The current archive will finish first.");
  expect(engine.engineState.stopRequested).toBe(true);
  expect(engine.engineState.forceStop).toBe(false);
  await settle();
  expect(await db.getSetting("cancel", "")).toBe("1");
});

test("STOP soft: an absent mode is treated as soft", async () => {
  engine.engineState.running = true;
  const res = await post("/run/stop");
  expect(toast(res)).toContain("Stop requested. The current archive will finish first.");
  expect(engine.engineState.forceStop).toBe(false);
});

// ---- Hard stop from the modal --------------------------------------------

test("HARD STOP: the modal offers a Hard stop choice that posts mode=hard", () => {
  const layout = ui.layout("Progress", "<p>x</p>", "dashboard");
  expect(layout).toContain(`hx-post="/run/stop" hx-vals='{"mode":"hard"}'`);
  expect(layout).toContain(">Hard stop</button>");
  expect(layout).toContain("Abort in-flight archives immediately.");
});

test("HARD STOP: posting hard stop forces an immediate stop", async () => {
  engine.engineState.running = true;
  const res = await post("/run/stop", { mode: "hard" });
  expect(res.status).toBe(200);
  expect(toast(res)).toContain("Stopping immediately. Current archive aborted.");
  expect(engine.engineState.stopRequested).toBe(true);
  expect(engine.engineState.forceStop).toBe(true);
  await settle();
  expect(await db.getSetting("cancel", "")).toBe("1");
  const html = await res.text();
  expect(html).toContain("Stopping…");
  expect(html).toContain("disabled");
  expect(html).toContain("every 1s");
});

// ---- Retry failed archives ------------------------------------------------

test("RETRY: failure cards offer a Retry button that posts /run/retry-failed", () => {
  const html = errorrows.renderFailureCards([
    {
      id: 1,
      path: "retry/a.zip",
      error_kind: "extract",
      updated_at: new Date().toISOString(),
      stage: "extracting",
    },
  ]);
  expect(html).toContain("Retry failed archives");
  expect(html).toContain('hx-post="/run/retry-failed"');
});

test("RETRY: clicking Retry requeues only failed rows and clears their error", async () => {
  await insertArchive("retry/failed.zip", "failed", "extract");
  await insertArchive("retry/done.zip", "done", null);
  await insertArchive("retry/skipped.zip", "auto_skipped", "website");
  const res = await post("/run/retry-failed");
  expect(toast(res)).toContain("Task started.");
  expect(startCalls).toBe(1);
  expect(await archiveState("retry/failed.zip")).toEqual({
    status: "queued",
    error_kind: null,
  });
  expect((await archiveState("retry/done.zip")).status).toBe("done");
  expect((await archiveState("retry/skipped.zip")).status).toBe("auto_skipped");
});

// ---- Show Queue -----------------------------------------------------------

test("SHOW QUEUE: controls expose a Show Queue toggle with the queued count", () => {
  engine.engineState.jobs = new Map([
    [1, queuedJob(1)],
    [2, queuedJob(2)],
  ]);
  expect(views.controlsFragment()).toContain('data-queue-toggle');
  expect(views.controlsFragment()).toContain("Show Queue (2)");
  engine.engineState.running = true;
  expect(views.controlsFragment()).toContain("Show Queue (2)");
});

test("SHOW QUEUE: the queue fragment the toggle opens lists queued archives", async () => {
  engine.engineState.jobs = new Map([
    [1, queuedJob(1)],
    [2, queuedJob(2)],
  ]);
  const res = await app.request("/dashboard/queue?page=1");
  const html = await res.text();
  expect(res.status).toBe(200);
  expect(html).toContain('class="queue-page"');
  expect(html).toContain("#1</td>");
  expect(html).toContain("incoming/archive2.zip");
  expect(html).toContain('id="queue-skip-1"');
  expect(html).toContain("Page 1 of 1 · 2 queued");
});

// ---- Queue Skip / Add -----------------------------------------------------

test("QUEUE SKIP: Skip flips the row to Add, keeps it counted, and toasts", async () => {
  engine.engineState.jobs = new Map([[7, queuedJob(7)]]);
  const res = await post("/run/queue-toggle", { id: "7", skip: "1" });
  expect(res.status).toBe(200);
  expect(toast(res)).toContain("Archive skipped for this run.");
  const html = await res.text();
  expect(html).toContain('id="queue-skip-7"');
  expect(html).toContain(">Add</button>");
  expect(engine.engineState.jobs.get(7)!.queueSkipped).toBe(true);
  const queue = await (await app.request("/dashboard/queue?page=1")).text();
  expect(queue).toContain('aria-label="Add incoming/archive7.zip for this run"');
  const controls = await (await app.request("/dashboard/controls")).text();
  expect(controls).toContain("Show Queue (1)");
});

test("QUEUE ADD: Add restores the Skip button and its toast", async () => {
  engine.engineState.jobs = new Map([[7, queuedJob(7)]]);
  await post("/run/queue-toggle", { id: "7", skip: "1" });
  const res = await post("/run/queue-toggle", { id: "7", skip: "0" });
  expect(res.status).toBe(200);
  expect(toast(res)).toContain("Archive added back to the queue.");
  expect(await res.text()).toContain(">Skip</button>");
  expect(engine.engineState.jobs.get(7)!.queueSkipped).toBe(false);
});

// ---- Queue Prev / Next ----------------------------------------------------

function manyJobs(count: number): Map<number, Job> {
  return new Map(Array.from({ length: count }, (_, i) => [i + 1, queuedJob(i + 1)]));
}

test("QUEUE PAGER: Next shows page 2 and Prev returns to page 1", async () => {
  engine.engineState.jobs = manyJobs(25);
  const page1 = await (await app.request("/dashboard/queue?page=1")).text();
  expect(page1).toContain("#1</td>");
  expect(page1).toContain("#20</td>");
  expect(page1).not.toContain("#21</td>");
  expect(page1).toContain('data-queue-page="0" disabled');
  expect(page1).toContain('data-queue-page="2"');
  expect(page1).toContain("Page 1 of 2 · 25 queued");

  const page2 = await (await app.request("/dashboard/queue?page=2")).text();
  expect(page2).toContain("#21</td>");
  expect(page2).toContain("#25</td>");
  expect(page2).not.toContain("#1</td>");
  expect(page2).toContain('data-queue-page="1"');
  expect(page2).toContain('data-queue-page="3" disabled');
  expect(page2).toContain("Page 2 of 2 · 25 queued");
});

test("QUEUE PAGER: out-of-range pages clamp to the last and first page", async () => {
  engine.engineState.jobs = manyJobs(25);
  const high = await (await app.request("/dashboard/queue?page=99")).text();
  expect(high).toContain("Page 2 of 2 · 25 queued");
  const low = await (await app.request("/dashboard/queue?page=-4")).text();
  expect(low).toContain("Page 1 of 2 · 25 queued");
});
