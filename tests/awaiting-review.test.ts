import { test, expect, beforeAll, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

const dataDir = mkdtempSync(join(tmpdir(), "rx-review-"));
process.env.DATA_DIR = dataDir;
process.env.APP_PASSWORD = "test-pw";
delete process.env.DATABASE_URL;

const binDir = join(dataDir, "bin");
mkdirSync(binDir, { recursive: true });
writeFileSync(
  join(binDir, "rclonex"),
  `#!/bin/sh
if [ "$1" = "--config" ]; then
  shift 2
  command="$1"
  shift
else
  command="$1"
  shift
fi
set -- "$command" "$@"
case "$1" in
  lsl) echo "entry"; exit 0 ;;
  lsf) exit 0 ;;
  moveto) exit 0 ;;
  move)
    if [ -f "${dataDir}/promote_fail" ]; then exit 1; fi
    exit 0
    ;;
  purge) exit 0 ;;
  lsjson) printf '[]'; exit 0 ;;
  version) echo 'rclone v0.0.0-test'; exit 0 ;;
esac
exit 0
`,
  { mode: 0o755 },
);
process.env.PATH = `${binDir}:${process.env.PATH}`;
process.env.RCLONEX_BIN = join(binDir, "rclonex");

let app: Hono;
let store: typeof import("../src/db").store;
let engineState: typeof import("../src/engine").engineState;
let csrf: string;
let cookie: string;

async function seedRun(id: number): Promise<void> {
  await store.run(
    "INSERT INTO runs(id, started_at, total, done, failed, skipped, outcome) VALUES(?, ?, 3, 1, 0, 0, 'finished')",
    [id, new Date().toISOString()],
  );
}

async function seedArchive(
  path: string,
  runId: number,
  opts: {
    status?: string;
    reviewState: string;
    decision?: string | null;
    totals?: [number, number, number];
  },
): Promise<number> {
  const [total, extracted, failed] = opts.totals ?? [0, 0, 0];
  return store.insertReturningId(
    `INSERT INTO archives(path, size, status, review_state, review_decision, files_total, files_extracted, files_failed, created_at, updated_at, last_run_id)
     VALUES(?, 100, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      path,
      opts.status ?? "awaiting_review",
      opts.reviewState,
      opts.decision ?? null,
      total,
      extracted,
      failed,
      new Date().toISOString(),
      new Date().toISOString(),
      runId,
    ],
  );
}

beforeAll(async () => {
  const db = await import("../src/db");
  store = db.store;
  await db.initDb();
  await db.setSetting("scan_root", join(dataDir, "scan"));
  await db.setSetting("rclone_extractor_app_dir", join(dataDir, "scan", "app"));

  engineState = (await import("../src/engine")).engineState;
  const auth = await import("../src/routes/auth");
  const session = await auth.createSession();
  cookie = `sess=${session}`;
  csrf = auth.csrfTokenFor(session);

  const { csrfMiddleware } = auth;
  const { pages } = await import("../src/routes/pages");
  const { actions } = await import("../src/routes/actions");
  app = new Hono();
  app.use("*", csrfMiddleware);
  app.route("/", pages);
  app.route("/", actions);
});

afterEach(async () => {
  engineState.running = false;
  engineState.runId = 0;
  rmSync(join(dataDir, "promote_fail"), { force: true });
  await store.run("DELETE FROM archives");
  await store.run("DELETE FROM archive_listing_items");
  await store.run("DELETE FROM archive_listings");
  await store.run("DELETE FROM runs");
  await (await import("../src/db")).setSetting("scan_root", join(dataDir, "scan"));
});

const post = async (path: string, token: string | null = csrf): Promise<Response> =>
  app.request(path, {
    method: "POST",
    headers: token === null ? { Cookie: cookie } : { Cookie: cookie, "X-CSRF-Token": token },
  });

test("the awaiting-review page shows three sections in order with run selection", async () => {
  await seedRun(10);
  await seedRun(11);
  await seedArchive("incoming/old.zip", 10, {
    reviewState: "awaiting_review",
    totals: [2, 2, 0],
  });
  await seedArchive("incoming/chosen.zip", 11, {
    reviewState: "awaiting_review",
    totals: [4, 3, 1],
  });
  await seedArchive("incoming/decided.zip", 11, {
    status: "done",
    reviewState: "applied",
    decision: "accept",
    totals: [5, 5, 0],
  });

  const res = await app.request("/awaiting-review?run=11");
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(body).toContain("<title>Awaiting Review · rclone-extractor</title>");
  expect(body).toContain('<select name="run">');
  expect(body).toContain('<option value="11" selected>');
  const runIdx = body.indexOf(">Run Number<");
  const awaitingIdx = body.indexOf(">Awaiting Review <span");
  const historyIdx = body.indexOf(">History <span");
  expect(runIdx).toBeGreaterThan(-1);
  expect(awaitingIdx).toBeGreaterThan(runIdx);
  expect(historyIdx).toBeGreaterThan(awaitingIdx);
  expect(body).toContain("Run #11");
  expect(body).toContain("incoming/chosen.zip");
  expect(body).toContain("3/4 extracted");
  expect(body).toContain("1 failed");
  expect(body).toContain('hx-post="/awaiting-review/');
  expect(body).toContain('data-confirm="Reject this archive?|Reject"');
  expect(body).toContain(">Accept</button>");
  expect(body).toContain(">Reject</button>");
  expect(body).toContain("incoming/decided.zip");
  expect(body).toContain(">accepted<");
  expect(body).not.toContain("incoming/old.zip");
});

test("starting with an unknown remote is refused without creating a run", async () => {
  await (await import("../src/db")).setSetting("scan_root", "missing:/incoming");
  const before = await store.get1<{ count: number }>("SELECT COUNT(*) AS count FROM runs");
  const res = await post("/run/start");
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("not in rclone.conf");
  const after = await store.get1<{ count: number }>("SELECT COUNT(*) AS count FROM runs");
  expect(after?.count).toBe(before?.count);
  expect(engineState.running).toBe(false);
  expect(engineState.starting).toBe(false);
});

test("saving an unknown remote path is rejected without changing settings", async () => {
  const db = await import("../src/db");
  const originalRoot = join(dataDir, "scan");
  await db.setSetting("scan_root", originalRoot);
  await db.setSetting("rclone_extractor_app_dir", join(dataDir, "scan", "app"));
  const form = new FormData();
  form.set("scan_root", "missing:/incoming");
  form.set("rclone_extractor_app_dir", join(dataDir, "scan", "app"));
  form.set("tmp_dir", ".Rclone-Extractor-tmp");
  const res = await app.request("/config", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": csrf },
    body: form,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("not in rclone.conf");
  expect(await db.getSetting("scan_root")).toBe(originalRoot);
});

test("every review card has a log view toggle and a hidden log container", async () => {
  await seedRun(12);
  const awaitingId = await seedArchive("incoming/awaiting-log.zip", 12, {
    reviewState: "awaiting_review",
  });
  const historyId = await seedArchive("incoming/history-log.zip", 12, {
    status: "done",
    reviewState: "applied",
    decision: "accept",
  });

  const body = await (await app.request("/awaiting-review?run=12")).text();
  for (const id of [awaitingId, historyId]) {
    expect(body).toContain(`data-log-toggle="${id}"`);
    expect(body).toContain(`aria-controls="rv-log-${id}"`);
    expect(body).toContain(`class="pw-log log-viewer" id="rv-log-${id}" hidden`);
  }
  expect(body.match(/data-log-toggle="/g)).toHaveLength(2);
});

test("the run selector defaults to the newest run when no run is given", async () => {
  await seedRun(20);
  await seedRun(21);
  await seedArchive("incoming/older.zip", 20, { reviewState: "awaiting_review" });
  await seedArchive("incoming/newer.zip", 21, { reviewState: "awaiting_review" });
  const body = await (await app.request("/awaiting-review")).text();
  expect(body).toContain("Run #21");
  expect(body).toContain("incoming/newer.zip");
  expect(body).not.toContain("incoming/older.zip");
});

test("an unknown run id is reported without showing another run", async () => {
  await seedRun(30);
  await seedArchive("incoming/known.zip", 30, { reviewState: "awaiting_review" });
  const body = await (await app.request("/awaiting-review?run=999999")).text();
  expect(body).toContain("Run #999999 was not found");
  expect(body).not.toContain("incoming/known.zip");
});

test("decision POSTs are CSRF protected", async () => {
  await seedRun(40);
  const id = await seedArchive("incoming/csrf.zip", 40, { reviewState: "awaiting_review" });
  const missing = await post(`/awaiting-review/${id}/accept`, null);
  expect(missing.status).toBe(403);
  const wrong = await post(`/awaiting-review/${id}/reject`, "deadbeef".repeat(8));
  expect(wrong.status).toBe(403);
  const row = await store.get1<{ review_state: string }>(
    "SELECT review_state FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.review_state).toBe("awaiting_review");
});

test("accept requests a decision and returns a 200 fragment with a toast", async () => {
  engineState.running = true;
  await seedRun(50);
  const id = await seedArchive("incoming/accept.zip", 50, {
    reviewState: "awaiting_review",
    totals: [3, 3, 0],
  });
  const res = await post(`/awaiting-review/${id}/accept`);
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("Accepted");
  const body = await res.text();
  expect(body).toContain('id="review-sections"');
  expect(body).toContain("Awaiting Review");
  expect(body).toContain("History");
  const row = await store.get1<{ review_state: string; review_decision: string | null }>(
    "SELECT review_state, review_decision FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.review_state).toBe("pending");
  expect(row?.review_decision).toBe("accept");
});

test("reject requests a decision and returns a 200 fragment with a toast", async () => {
  engineState.running = true;
  await seedRun(60);
  const id = await seedArchive("incoming/reject.zip", 60, {
    reviewState: "awaiting_review",
    totals: [8, 7, 1],
  });
  const res = await post(`/awaiting-review/${id}/reject`);
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("Rejected");
  const row = await store.get1<{ review_state: string; review_decision: string | null }>(
    "SELECT review_state, review_decision FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.review_state).toBe("pending");
  expect(row?.review_decision).toBe("reject");
});

test("a second decision on the same archive reports that it is no longer awaiting", async () => {
  engineState.running = true;
  await seedRun(70);
  const id = await seedArchive("incoming/once.zip", 70, { reviewState: "awaiting_review" });
  const first = await post(`/awaiting-review/${id}/accept`);
  expect(first.status).toBe(200);
  const second = await post(`/awaiting-review/${id}/accept`);
  expect(second.status).toBe(200);
  expect(second.headers.get("HX-Trigger")).toContain("no longer awaiting a decision");
});

test("an idle accept applies the decision without waiting for a run", async () => {
  await seedRun(80);
  const id = await seedArchive("incoming/idle.zip", 80, {
    reviewState: "awaiting_review",
    totals: [2, 2, 0],
  });
  const res = await post(`/awaiting-review/${id}/accept`);
  expect(res.status).toBe(200);
  const row = await store.get1<{ review_state: string; status: string; error_kind: string | null }>(
    "SELECT review_state, status, error_kind FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.review_state).toBe("applied");
  expect(row?.status).toBe("partially_extracted");
  expect(row?.error_kind).toBeNull();
});

test("an idle accept promotes review data from tmp_dir", async () => {
  await seedRun(81);
  const id = await seedArchive("incoming/idle-tmp.zip", 81, {
    reviewState: "awaiting_review",
    totals: [2, 2, 0],
  });
  const dataPath = join(dataDir, "scan", ".Rclone-Extractor-tmp", "extrated-data", String(id));
  await store.run("UPDATE archives SET review_data_path = ? WHERE id = ?", [dataPath, id]);
  const res = await post(`/awaiting-review/${id}/accept`);
  expect(res.status).toBe(200);
  const row = await store.get1<{ review_state: string; status: string }>(
    "SELECT review_state, status FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.review_state).toBe("applied");
  expect(row?.status).toBe("partially_extracted");
});

test("an idle accept records a promote failure instead of reporting success", async () => {
  writeFileSync(join(dataDir, "promote_fail"), "");
  await seedRun(90);
  const id = await seedArchive("incoming/promote-fail.zip", 90, {
    reviewState: "awaiting_review",
    totals: [2, 2, 0],
  });
  const dataPath = join(
    dataDir,
    "scan",
    ".Rclone-Extractor-tmp",
    "extrated-data",
    String(id),
    "promote-fail",
  );
  await store.run("UPDATE archives SET review_data_path = ? WHERE id = ?", [dataPath, id]);
  const res = await post(`/awaiting-review/${id}/accept`);
  expect(res.status).toBe(200);
  const row = await store.get1<{
    review_state: string;
    status: string;
    error_kind: string | null;
    review_data_path: string;
  }>(
    "SELECT review_state, status, error_kind, review_data_path FROM archives WHERE id = ?",
    [id],
  );
  expect(row?.review_state).toBe("applied");
  expect(row?.status).toBe("failed");
  expect(row?.error_kind).toBe("promote");
  expect(row?.review_data_path).toBe(dataPath);
});
