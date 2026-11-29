import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-log-limit-"));
delete process.env.DATABASE_URL;

let store: typeof import("../src/db").store;
let readAll: typeof import("../src/log").readAll;
let readAllExport: typeof import("../src/log").readAllExport;
let LOG_EXPORT_LIMIT: number;
let LOG_FRAGMENT_LIMIT: number;
let api: Hono;
let dataApp: Hono;
const runId = 771001;
let total = 0;

beforeAll(async () => {
  const db = await import("../src/db");
  store = db.store;
  await db.initDb();
  const log = await import("../src/log");
  readAll = log.readAll;
  readAllExport = log.readAllExport;
  LOG_EXPORT_LIMIT = log.LOG_EXPORT_LIMIT;
  LOG_FRAGMENT_LIMIT = log.LOG_FRAGMENT_LIMIT;
  total = LOG_EXPORT_LIMIT + 3;

  const ts = new Date().toISOString();
  await store.run("INSERT INTO runs(id, started_at, total) VALUES(?, ?, 0)", [runId, ts]);
  await store.transaction(async (tx) => {
    for (let i = 0; i < total; i++) {
      await tx.run(
        "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES('run', ?, 'main', ?, NULL, ?)",
        [runId, ts, `line-${i}`],
      );
    }
    for (let i = 0; i < LOG_FRAGMENT_LIMIT + 10; i++) {
      await tx.run(
        "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES('archive', 771002, 'extract', ?, NULL, ?)",
        [ts, `arch-${i}`],
      );
    }
  });

  const { logsapi } = await import("../src/routes/logsapi");
  api = new Hono();
  api.route("/", logsapi);
  const { data } = await import("../src/routes/data");
  dataApp = new Hono();
  dataApp.route("/", data);
}, 30_000);

test("readAllExport keeps the newest lines and reports truncation", async () => {
  const result = await readAllExport({ scope: "run", refId: runId, kind: "main" });
  expect(result.truncated).toBe(true);
  expect(result.lines.length).toBe(LOG_EXPORT_LIMIT);
  expect(result.lines[0]).toContain("line-3");
  expect(result.lines[result.lines.length - 1]).toContain(`line-${total - 1}`);
  expect(result.lines.some((l) => l.endsWith("line-0"))).toBe(false);
});

test("readAll still returns a plain array with the same newest-first window", async () => {
  const lines = await readAll({ scope: "run", refId: runId, kind: "main" });
  expect(Array.isArray(lines)).toBe(true);
  expect(lines.length).toBe(LOG_EXPORT_LIMIT);
  expect(lines[0]).toContain("line-3");
});

test("a short log is not reported as truncated", async () => {
  const ref = { scope: "archive" as const, refId: 771003, kind: "extract" as const };
  await store.run(
    "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES(?, ?, ?, ?, NULL, 'tiny')",
    [ref.scope, ref.refId, ref.kind, new Date().toISOString()],
  );
  const result = await readAllExport(ref);
  expect(result.truncated).toBe(false);
  expect(result.lines.length).toBe(1);
  expect(result.lines[0]).toContain("tiny");
});

test("the text download carries the newest lines and a truncation header", async () => {
  const res = await api.request(`/download/run/${runId}?kind=main`);
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(res.headers.get("X-Log-Truncated")).toBe("1");
  expect(body).not.toContain("truncated");
  expect(body).toContain(`line-${total - 1}`);
  expect(body.split("\n").some((l) => l.endsWith("line-0"))).toBe(false);
});

test("the combined download reports truncation in a header", async () => {
  const res = await api.request(`/download/run/${runId}/all`);
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(body).toContain(`===== RUN #${runId} — run log =====`);
  expect(res.headers.get("X-Log-Truncated")).toBe("1");
  expect(body).not.toContain("truncated");
  expect(body).toContain(`line-${total - 1}`);
});

test("the backup export caps log_lines and flags the truncation", async () => {
  const form = new FormData();
  const res = await dataApp.request("/export", { method: "POST", body: form });
  expect(res.status).toBe(200);
  const backup = (await res.json()) as {
    log_lines: { line: string }[];
    log_lines_truncated: boolean;
  };
  const newest = await store.get1<{ line: string }>(
    "SELECT line FROM log_lines ORDER BY id DESC LIMIT 1",
  );
  expect(backup.log_lines_truncated).toBe(true);
  expect(backup.log_lines.length).toBe(LOG_EXPORT_LIMIT);
  expect(newest).not.toBeNull();
  expect(backup.log_lines[backup.log_lines.length - 1].line).toBe(newest!.line);
  expect(backup.log_lines.some((l) => l.line.endsWith("line-0"))).toBe(false);
});

test("the archive fragment stays bounded even with a larger requested limit", async () => {
  const res = await api.request("/logs/archive/771002/fragment?limit=100000");
  expect(res.status).toBe(200);
  const html = await res.text();
  const entries = html.match(/class="log-entry/g) ?? [];
  expect(entries.length).toBe(LOG_FRAGMENT_LIMIT);
  expect(html).toContain("download the full log");
});
