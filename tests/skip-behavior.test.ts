import { test, expect, beforeAll, afterEach, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-skip-behavior-"));
delete process.env.DATABASE_URL;

let app: Hono;
let engineState: typeof import("../src/engine").engineState;

beforeAll(async () => {
  // The Start route may call runEngine before the engine is ready; stub only
  // that call so the response and the follow-up poll are observable without
  // spawning rclone.
  const real = await import("../src/engine");
  mock.module("../src/engine", () => ({
    ...real,
    runEngine: () => {
      real.engineState.starting = true;
      return Promise.resolve();
    },
  }));
  const db = await import("../src/db");
  await db.initDb();
  engineState = (await import("../src/engine")).engineState;
  const { dashboard } = await import("../src/routes/dashboard");
  const { actions } = await import("../src/routes/actions");
  app = new Hono();
  app.route("/", dashboard);
  app.route("/", actions);
});

afterEach(() => {
  engineState.running = false;
  engineState.starting = false;
  engineState.runId = 0;
  engineState.stage = "idle";
  engineState.activity = "";
  engineState.skipListing = false;
  engineState.archiveInFlight = false;
  engineState.stopRequested = false;
  engineState.forceStop = false;
  engineState.jobs = new Map();
  engineState.activeIds = new Set();
});

function activeJob(id: number, phase = "Extracting") {
  return {
    id,
    rel: `incoming/archive${id}.zip`,
    order: id - 1,
    status: "active" as const,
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

async function postForm(path: string, fields: Record<string, string>): Promise<Response> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const res = await app.request(path, { method: "POST", body: form });
  expect(res.status).toBe(200);
  return res;
}

async function postSkip(fields: Record<string, string>): Promise<Response> {
  return postForm("/run/skip", fields);
}

test("a listing skip response replaces the button with a skipping state", async () => {
  engineState.running = true;
  engineState.stage = "listing";
  engineState.activity = "Listing archives";

  const res = await postSkip({ target: "listing" });
  const html = await res.text();

  expect(engineState.skipListing).toBe(true);
  expect(res.headers.get("HX-Trigger")).toContain("Listing skipped");
  expect(html).toContain("Skipping listing");
  expect(html).not.toContain(">Skip listing</button>");
});

test("a later controls poll does not restore the Skip listing button", async () => {
  engineState.running = true;
  engineState.stage = "listing";
  engineState.activity = "Listing archives";
  await postSkip({ target: "listing" });

  const html = await (await app.request("/dashboard/controls")).text();
  expect(html).toContain("Skipping listing");
  expect(html).not.toContain(">Skip listing</button>");
});

test("a skip archive response marks that job as skipping in the progress panel", async () => {
  const job = activeJob(1);
  engineState.running = true;
  engineState.runId = 1;
  engineState.stage = "extracting";
  engineState.activity = "Extracting";
  engineState.jobs = new Map([[1, job]]);
  engineState.activeIds = new Set([1]);

  const res = await postSkip({ target: "archive", id: "1" });
  const html = await res.text();

  expect(job.skipArchive).toBe(true);
  expect(res.headers.get("HX-Trigger")).toContain("Archive skipped");
  expect(html).toContain("archive1.zip");
  expect(html).toContain(
    'class="btn small ghost is-loading" type="button" disabled aria-busy="true" aria-label="Skipping archive1.zip"><span class="spinner" aria-hidden="true"></span>Skipping…</button>',
  );
  expect(html).not.toContain(">Skip archive</button>");
});

test("a later fragment poll keeps the archive skipping state", async () => {
  const job = activeJob(1);
  engineState.running = true;
  engineState.runId = 1;
  engineState.stage = "extracting";
  engineState.activity = "Extracting";
  engineState.jobs = new Map([[1, job]]);
  engineState.activeIds = new Set([1]);
  await postSkip({ target: "archive", id: "1" });

  const html = await (await app.request("/dashboard/fragment")).text();
  expect(html).toContain("Skipping");
  expect(html).not.toContain(">Skip archive</button>");
});

test("other active jobs keep their Skip archive button", async () => {
  const skipped = activeJob(1);
  const other = activeJob(2);
  engineState.running = true;
  engineState.runId = 1;
  engineState.stage = "extracting";
  engineState.activity = "Extracting";
  engineState.jobs = new Map([
    [1, skipped],
    [2, other],
  ]);
  engineState.activeIds = new Set([1, 2]);

  await postSkip({ target: "archive", id: "1" });
  const html = await (await app.request("/dashboard/fragment")).text();

  expect(html).toContain("archive2.zip");
  expect(html).toContain('hx-vals=\'{"target":"archive","id":"2"}\'');
});

test("a second Start while starting is refused instead of starting twice", async () => {
  const first = await postForm("/run/start", {});
  expect(first.headers.get("HX-Trigger")).toContain("Task started");
  expect(engineState.starting).toBe(true);

  const second = await postForm("/run/start", {});
  expect(second.headers.get("HX-Trigger")).toContain("already running");
  expect(await second.text()).toContain("Starting…");
});

test("two Start POSTs sent together only report one start", async () => {
  const [first, second] = await Promise.all([
    postForm("/run/start", {}),
    postForm("/run/start", {}),
  ]);
  const messages = [first, second].map((res) => res.headers.get("HX-Trigger") ?? "");
  expect(messages.filter((m) => m.includes("Task started"))).toHaveLength(1);
  expect(messages.filter((m) => m.includes("already running"))).toHaveLength(1);
});

test("a soft stop during Starting is accepted", async () => {
  engineState.starting = true;
  const res = await postForm("/run/stop", { mode: "soft" });
  expect(res.headers.get("HX-Trigger")).toContain("Stop requested");
  expect(engineState.stopRequested).toBe(true);
  expect(await res.text()).toContain("Starting…");
});

test("a hard stop during Starting is accepted", async () => {
  engineState.starting = true;
  const res = await postForm("/run/stop", { mode: "hard" });
  expect(res.headers.get("HX-Trigger")).toContain("Stopping immediately");
  expect(engineState.forceStop).toBe(true);
});

test("a failed archive skip returns the progress panel, not a controls fragment", async () => {
  engineState.running = true;
  engineState.runId = 1;
  engineState.stage = "extracting";
  engineState.activity = "Extracting";

  const res = await postSkip({ target: "archive", id: "999" });
  const html = await res.text();
  expect(res.headers.get("HX-Trigger")).toContain("Nothing to skip");
  expect(html).toContain('class="progress-panel');
  expect(html).not.toContain('id="controls"');
});

test("Start answers with a starting state, then the controls poll shows running controls", async () => {
  const res = await app.request("/run/start", { method: "POST", body: new FormData() });
  expect(res.status).toBe(200);
  const html = await res.text();

  expect(engineState.starting).toBe(true);
  expect(html).not.toContain('class="controls-idle"');
  expect(html).not.toContain('hx-post="/run/start"');
  expect(html).toContain("Starting…");
  expect(html).toContain('hx-trigger="every 1s"');

  // The engine clears `starting` when it reaches the guarded region.
  engineState.starting = false;
  engineState.running = true;
  engineState.stage = "listing";
  engineState.activity = "Listing archives";

  const polled = await (await app.request("/dashboard/controls")).text();
  expect(polled).toContain('data-engine-state="running"');
  expect(polled).toContain(">Stop</button>");
  expect(polled).not.toContain("Starting…");
});
