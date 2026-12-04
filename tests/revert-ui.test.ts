import { test, expect, beforeAll } from "bun:test";
import { renderFailureCards, type ErrorRow } from "../src/errorrows";
import { actions } from "../src/routes/actions";

beforeAll(async () => {
  await (await import("../src/db")).initDb();
});

const failedRow: ErrorRow = {
  id: 7,
  path: "a/b.zip",
  error_kind: "corrupted",
  updated_at: new Date().toISOString(),
  stage: "Extracting",
  status: "failed",
};

test("failed-archives card offers Revert, not Retry", () => {
  const html = renderFailureCards([failedRow]);
  // no manual retry
  expect(html).not.toContain("/retry");
  expect(html).not.toContain("retry-failed");
  expect(html).not.toContain("Retry");
  // per-card Revert with shared confirm modal + CSRF-safe hx-post + toast swap=none
  expect(html).toContain('hx-post="/archives/7/revert"');
  expect(html).toContain("Revert");
  expect(html).toContain("data-confirm=");
  expect(html).toContain('hx-swap="none"');
  // bulk Revert all
  expect(html).toContain('hx-post="/run/revert-all"');
  expect(html).toContain("Revert all");
  expect(html).not.toContain("Retry failed archives");
});

test("empty failure list renders no Revert", () => {
  const html = renderFailureCards([]);
  expect(html).not.toContain("Revert");
  expect(html).not.toContain("/retry");
});

test("retry endpoints are removed; revert endpoints are registered; revert-all CSRF route exists", () => {
  const paths = actions.routes.map((r) => `${r.method} ${r.path}`);
  expect(paths).not.toContain("POST /archives/:id/retry");
  expect(paths).not.toContain("POST /run/retry-failed");
  expect(paths).toContain("POST /archives/:id/revert");
  expect(paths).toContain("POST /run/revert-all");
});
