import { test, expect, beforeAll, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

/**
 * Targeted Skip archive posts a numeric id. Under Postgres, Bun SQL returns
 * BIGSERIAL ids as strings, so the queue builder must normalize them or the
 * Map lookup misses and the route reports "Nothing to skip right now."
 */
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-skiptarget-"));
delete process.env.DATABASE_URL;

let db: typeof import("../src/db");
let store: typeof import("../src/db").store;
let setSetting: typeof import("../src/db").setSetting;
let engineState: typeof import("../src/engine").engineState;
let runEngine: typeof import("../src/engine").runEngine;
let replaceListing: typeof import("../src/listing").replaceListing;
let scanRoot: string;
let app: Hono;

beforeAll(async () => {
  const base = process.env.DATA_DIR!;
  const binDir = join(base, "bin");
  mkdirSync(binDir, { recursive: true });
  scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });
  writeFileSync(
    join(binDir, "rclone"),
    `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then printf '40000 ./big.bin\\n'; exit 0; fi
exit 0
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${binDir}:${process.env.PATH}`;

  db = await import("../src/db");
  await db.initDb();
  store = db.store;
  setSetting = db.setSetting;
  replaceListing = (await import("../src/listing")).replaceListing;
  await setSetting("scan_root", scanRoot);
  await setSetting("remote_flags", "");
  await setSetting("rclone_extractor_app_dir", join(base, "app"));

  const eng = await import("../src/engine");
  engineState = eng.engineState;
  runEngine = eng.runEngine;

  app = new Hono();
  app.route("/", (await import("../src/routes/dashboard")).dashboard);
  app.route("/", (await import("../src/routes/actions")).actions);
});

afterEach(() => {
  engineState.running = false;
  engineState.stage = "idle";
  engineState.jobs = new Map();
});

function activeJob(id: number) {
  return {
    id,
    rel: `incoming/archive${id}.zip`,
    order: 0,
    status: "active" as const,
    phase: "Extracting",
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

async function skip(id: number): Promise<string> {
  const form = new FormData();
  form.set("target", "archive");
  form.set("id", String(id));
  const res = await app.request("/run/skip", { method: "POST", body: form });
  expect(res.status).toBe(200);
  return res.headers.get("HX-Trigger") ?? "";
}

test("targeted Skip archive marks the active job and succeeds", async () => {
  const job = activeJob(1);
  engineState.jobs = new Map([[1, job]]);
  engineState.running = true;
  engineState.stage = "extracting";

  const trigger = await skip(1);
  expect(trigger).toContain("Archive skipped");
  expect(job.skipArchive).toBe(true);
});

test("Postgres-style string ids are normalized when the queue is built", async () => {
  // The stub emits no lsf output, so the queue must come from a seeded listing.
  await replaceListing(scanRoot, [{ path: "pgid/seed.zip", size: 100000 }]);

  const originalGet1 = store.get1.bind(store);
  store.get1 = (async (sql: string, params?: unknown[]) => {
    if (/^SELECT id FROM archives WHERE path = \?$/.test(sql.trim())) {
      return { id: "42" } as never;
    }
    return originalGet1(sql, params);
  }) as typeof store.get1;

  try {
    await runEngine();
    expect(engineState.jobs.has(42)).toBe(true);
    const job = engineState.jobs.get(42)!;
    expect(typeof job.id).toBe("number");
    job.status = "active";
    job.phase = "Extracting";
    engineState.running = true;
    engineState.stage = "extracting";

    const trigger = await skip(42);
    expect(trigger).toContain("Archive skipped");
    expect(job.skipArchive).toBe(true);
  } finally {
    store.get1 = originalGet1 as typeof store.get1;
  }
});
