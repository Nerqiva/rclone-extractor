import { test, expect, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

test("listing stage shows no skip controls", () => {
  engineState.running = true;
  engineState.stage = "listing";
  engineState.activity = "Listing archives";
  const html = controlsFragment();
  expect(html).not.toContain("Skip listing");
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

test("while rclone inspects the extracted tree, no skip control is shown", () => {
  engineState.running = true;
  engineState.stage = "extracting";
  engineState.activity = "Inspecting extracted files";
  engineState.archiveInFlight = true;
  const html = controlsFragment();
  expect(html).not.toContain("Skip inspection");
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
  expect(html).toContain('hx-post="/run/retry-failed"');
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

// The config Edit/Cancel handlers live in the shipped client script. A tiny
// element shim lets the test drive them through the same click events a user
// produces, without a DOM dependency.
class FakeField {
  tagName: string;
  attrs: Record<string, string>;
  parent: FakeField | null = null;
  children: FakeField[] = [];
  value: string;
  checked = false;
  selectedIndex = -1;
  classes = new Set<string>();
  classList: {
    add(c: string): void;
    remove(c: string): void;
    contains(c: string): boolean;
  };

  constructor(tag: string, attrs: Record<string, string> = {}, value = "") {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    this.value = value;
    this.classList = {
      add: (c) => this.classes.add(c),
      remove: (c) => this.classes.delete(c),
      contains: (c) => this.classes.has(c),
    };
  }

  append(child: FakeField): void {
    child.parent = this;
    this.children.push(child);
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  matches(selector: string): boolean {
    if (selector.startsWith(".")) return this.classes.has(selector.slice(1));
    if (selector.startsWith("[")) {
      return Object.prototype.hasOwnProperty.call(this.attrs, selector.slice(1, -1));
    }
    return this.tagName === selector.toUpperCase();
  }

  closest(selector: string): FakeField | null {
    let current: FakeField | null = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parent;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeField[] {
    const found: FakeField[] = [];
    for (const part of selector.split(",")) {
      const wanted = part.trim();
      const walk = (node: FakeField): void => {
        for (const child of node.children) {
          if (child.matches(wanted)) found.push(child);
          walk(child);
        }
      };
      walk(this);
    }
    return found;
  }

  querySelector(selector: string): FakeField | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, listener: (event: { type: string; target: FakeField }) => void): void {
    if (type === "click") clickListeners.push(listener);
  }

  focus(): void { /* no focus tracking needed for this assertion */ }
  click(): void {
    for (const listener of [...clickListeners]) listener({ type: "click", target: this });
  }
}

const clickListeners: Array<(event: { type: string; target: FakeField }) => void> = [];

function loadClientScript(): void {
  const body = new FakeField("body");
  const doc = {
    body,
    activeElement: null as FakeField | null,
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: (tag: string) => new FakeField(tag),
  };
  const win = {
    document: doc,
    htmx: undefined,
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 1,
  };
  const source = readFileSync(join(import.meta.dir, "..", "public", "app.js"), "utf8");
  const run = new Function(
    "window", "document", "Element", "Notification", "navigator",
    "fetch", "requestAnimationFrame", "setTimeout", "setInterval", "clearTimeout",
    "morphdom", "htmx", source,
  );
  run(
    win, doc, FakeField, undefined, undefined,
    () => Promise.resolve({ ok: false }),
    (cb: () => void) => cb(),
    win.setTimeout, win.setInterval, win.clearTimeout,
    undefined, undefined,
  );
}

test("config Cancel restores the original field value and collapses the editor", () => {
  loadClientScript();
  const body = new FakeField("body");
  const setting = new FakeField("div");
  setting.classes.add("setting");
  const edit = new FakeField("button", { "data-edit": "" });
  const input = new FakeField("input", { name: "scan_root" }, "remote:original");
  const cancel = new FakeField("button", { "data-cancel": "" });
  setting.append(edit);
  setting.append(input);
  setting.append(cancel);
  body.append(setting);

  edit.click();
  expect(setting.classList.contains("editing")).toBe(true);
  input.value = "typed-then-cancelled";

  cancel.click();
  expect(setting.classList.contains("editing")).toBe(false);
  expect(input.value).toBe("remote:original");
});
