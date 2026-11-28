import { test, expect, beforeEach } from "bun:test";
import { controlsFragment } from "../src/views";
import { layout } from "../src/ui";
import { logActions } from "../src/cardui";
import { engineState } from "../src/engine";
import { renderFailureCards, type ErrorRow } from "../src/errorrows";
import { renderPasswordList, type PasswordRow } from "../src/passwordrows";

beforeEach(() => {
  engineState.running = false;
  engineState.stopRequested = false;
  engineState.forceStop = false;
  engineState.stage = "idle";
  engineState.activity = "";
  engineState.archiveInFlight = false;
});

test("idle shows the Start button", () => {
  const html = controlsFragment();
  expect(html).toContain("Start");
  expect(html).not.toContain("run in progress");
  expect(html).not.toContain("Force stop");
  expect(html).not.toContain("Stopping…");
});

test("running shows the Stop button that opens the stop modal", () => {
  engineState.running = true;
  const html = controlsFragment();
  expect(html).toContain(">Stop</button>");
  expect(html).toContain('data-modal-open="stop-modal"');
  expect(html).toContain("run in progress");
  expect(html).not.toContain("Force stop");
});

test("soft-stop requested shows a persistent note and the modal Stop button", () => {
  engineState.running = true;
  engineState.stopRequested = true;
  const html = controlsFragment();
  expect(html).toContain('data-modal-open="stop-modal"');
  expect(html).toContain("Stop requested");
  expect(html).not.toContain("run in progress…</span>");
});

test("force stop shows a disabled stopping state that polls itself", () => {
  engineState.running = true;
  engineState.stopRequested = true;
  engineState.forceStop = true;
  const html = controlsFragment();
  expect(html).toContain("Stopping…");
  expect(html).toContain("disabled");
  expect(html).toContain("is-loading");
  expect(html).toContain("every 1s");
});

test("idle shows only a Start button", () => {
  const html = controlsFragment();
  expect(html).not.toContain('name="reuse_scan"');
  expect(html).not.toContain("Reuse previous scan results");
  expect(html).toContain("Start");
  expect(html).not.toContain("Skip listing");
});

test("listing stage shows Skip listing only", () => {
  engineState.running = true;
  engineState.stage = "listing";
  engineState.activity = "Listing archives";
  const html = controlsFragment();
  expect(html).toContain("Skip listing");
  expect(html).not.toContain("Skip archive");
  expect(html).not.toContain("Skip inspection");
});

test("between archives shows no skip controls", () => {
  engineState.running = true;
  engineState.stage = "extracting";
  engineState.activity = "";
  engineState.archiveInFlight = false;
  const html = controlsFragment();
  expect(html).not.toContain("Skip listing");
  expect(html).not.toContain("Skip archive");
  expect(html).not.toContain("Skip inspection");
});

test("queueing stage shows no skip controls", () => {
  engineState.running = true;
  engineState.stage = "queueing";
  const html = controlsFragment();
  expect(html).not.toContain("Skip listing");
  expect(html).not.toContain("Skip archive");
  expect(html).not.toContain("Skip inspection");
});

test("while rclone inspects an archive, only Skip inspection is shown", () => {
  engineState.running = true;
  engineState.stage = "extracting";
  engineState.activity = "Inspecting archive";
  engineState.archiveInFlight = true;
  const html = controlsFragment();
  expect(html).toContain("Skip inspection");
  expect(html).not.toContain("Skip archive");
  expect(html).not.toContain("Skip listing");
});

test("extracting an archive shows no skip controls", () => {
  engineState.running = true;
  engineState.stage = "extracting";
  engineState.activity = "Extracting";
  engineState.archiveInFlight = true;
  const html = controlsFragment();
  expect(html).not.toContain("Skip archive");
  expect(html).not.toContain("Skip inspection");
  expect(html).not.toContain("Skip listing");
});

test("running with concurrency > 1 shows the active-worker count", () => {
  engineState.running = true;
  engineState.concurrency = 4;
  engineState.activeIds = new Set([1, 2]);
  const html = controlsFragment();
  expect(html).toContain("2/4 workers");
});

test("stop modal explains both stop modes without opening a tooltip", () => {
  const html = layout("Progress", "<p>x</p>", "dashboard");
  expect(html).toContain("Finish in-flight archives, then stop.");
  expect(html).toContain("Abort in-flight archives immediately.");
});

test("rail status exposes a live status slot instead of a hardcoded label", () => {
  const html = layout("Progress", "<p>x</p>", "dashboard");
  expect(html).toContain('<div class="rail-status" data-rail-status="idle">');
  expect(html).toContain('<span class="dot-label">Idle</span>');
  expect(html).not.toContain(">authed<");
});

test("control fragments expose the state the rail poll reads", () => {
  engineState.running = false;
  expect(controlsFragment()).toContain('data-engine-state="idle"');
  engineState.running = true;
  expect(controlsFragment()).toContain('data-engine-state="running"');
});

test("confirm dialog takes its accessible name from the modal title", () => {
  const html = layout("Progress", "<p>x</p>", "dashboard");
  expect(html).toContain('aria-labelledby="confirm-modal-title"');
  expect(html).toContain('id="confirm-modal-title"');
});

test("log actions name the row and label the archive download", () => {
  const html = logActions({
    id: "1",
    name: "hello.zip",
    logId: "er-log-1",
    copyHref: "/download/archive/1?kind=extract",
    downloadHref: "/download/archive-file/1",
    downloadLabel: "Download archive",
    downloadAria: "Download archive hello.zip",
  });
  expect(html).toContain('aria-label="Log view for hello.zip"');
  expect(html).toContain('aria-label="Download archive hello.zip"');
  expect(html).toContain(">Download archive</a>");
  expect(html).not.toContain(">Download</a>");
});

const errorRow = (id: number): ErrorRow => ({
  id,
  path: `incoming/file-${id}.zip`,
  error_kind: "extract",
  updated_at: "2026-11-29T10:00:00.000Z",
  stage: "extracting",
});

test("error cards offer a retry that requeues failed archives", () => {
  const html = renderFailureCards([errorRow(1)]);
  expect(html).toContain('hx-post="/run/start"');
  expect(html).toContain("Retry failed archives");
});

test("row caps are visible once the lists are full", () => {
  expect(renderFailureCards([errorRow(1)])).not.toContain("cap-notice");
  expect(
    renderFailureCards(Array.from({ length: 500 }, (_, i) => errorRow(i + 1))),
  ).toContain("first 500 archives with errors");
  const passwordRows: PasswordRow[] = Array.from({ length: 200 }, (_, i) => ({
    id: i + 1,
    path: `secret/file-${i + 1}.zip`,
    size: 100,
    status: "deleted",
    updated_at: "2026-11-29T10:00:00.000Z",
    stage: "",
  }));
  expect(renderPasswordList(passwordRows)).toContain("first 200 password-protected archives");
  expect(renderPasswordList(passwordRows)).toContain('aria-label="Restore file-1.zip"');
});
