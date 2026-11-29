import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

const dataDir = mkdtempSync(join(tmpdir(), "rx-buttons-"));
process.env.DATA_DIR = dataDir;
delete process.env.DATABASE_URL;

const binDir = join(dataDir, "bin");
mkdirSync(binDir, { recursive: true });
writeFileSync(
  join(binDir, "rclone"),
  `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "version" ]; then echo 'rclone v0.0.0-test'; exit 0; fi
if [ "$1" = "lsf" ]; then echo "run_123/"; exit 0; fi
if [ "$1" = "purge" ]; then exit 0; fi
exit 0
`,
  { mode: 0o755 },
);
process.env.PATH = `${binDir}:${process.env.PATH}`;

let db: typeof import("../src/db");
let app: Hono;
let engineState: typeof import("../src/engine").engineState;
let configForm: typeof import("../src/views").configForm;
let controlsFragment: typeof import("../src/views").controlsFragment;

beforeAll(async () => {
  db = await import("../src/db");
  await db.initDb();
  engineState = (await import("../src/engine")).engineState;
  const views = await import("../src/views");
  configForm = views.configForm;
  controlsFragment = views.controlsFragment;
  const { actions } = await import("../src/routes/actions");
  const { data } = await import("../src/routes/data");
  const { pages } = await import("../src/routes/pages");
  app = new Hono();
  app.route("/", pages);
  app.route("/", actions);
  app.route("/", data);
});

const count = async (sql: string): Promise<number> =>
  Number((await db.store.get1<{ c: number }>(sql))?.c ?? -1);

const toastOf = (res: Response): any =>
  JSON.parse(res.headers.get("HX-Trigger") ?? "{}");

// --- Minimal DOM -----------------------------------------------------------
// Edit, Cancel, the live-preview toggle and the notification request live in
// public/app.js and public/copy.js. There is no DOM library in this repo, so
// this shim executes the shipped scripts against the real rendered markup and
// exposes a click through their public event interface.

type Listener = { fn: (e: FakeEvent) => void; capture: boolean };

class FakeEvent {
  defaultPrevented = false;
  propagationStopped = false;
  immediateStopped = false;
  constructor(public type: string, public target: FakeElement) {}
  preventDefault(): void { this.defaultPrevented = true; }
  stopPropagation(): void { this.propagationStopped = true; }
  stopImmediatePropagation(): void {
    this.immediateStopped = true;
    this.propagationStopped = true;
  }
}

class FakeText {
  parent: FakeElement | null = null;
  constructor(public data: string) {}
  get textContent(): string { return this.data; }
}

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
}

function splitSelector(input: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (const ch of input) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    if (ch === sep && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

function matchesSimple(el: FakeElement, selector: string): boolean {
  const tokens = selector.match(/:not\([^)]*\)|\[[^\]]+\]|[.#]?[\w-]+/g) ?? [];
  for (const token of tokens) {
    if (token.startsWith(":not(")) {
      if (matchesSimple(el, token.slice(5, -1))) return false;
    } else if (token.startsWith("[")) {
      const inner = token.slice(1, -1);
      const eq = inner.indexOf("=");
      const name = eq < 0 ? inner : inner.slice(0, eq).trim();
      let value = eq < 0 ? null : inner.slice(eq + 1).trim();
      if (value && (value[0] === '"' || value[0] === "'")) {
        value = value.slice(1, -1);
      }
      const actual = el.getAttribute(name);
      if (actual === undefined) return false;
      if (value !== null && actual !== value) return false;
    } else if (token.startsWith(".")) {
      if (!el.classList.contains(token.slice(1))) return false;
    } else if (token.startsWith("#")) {
      if (el.getAttribute("id") !== token.slice(1)) return false;
    } else if (el.tagName !== token.toUpperCase()) {
      return false;
    }
  }
  return true;
}

function matches(el: FakeElement, selector: string): boolean {
  return splitSelector(selector, ",").some((part) => {
    const chain = splitSelector(part, " ");
    if (!matchesSimple(el, chain[chain.length - 1])) return false;
    let current: FakeElement | null = el.parent;
    for (let i = chain.length - 2; i >= 0; i--) {
      let found = false;
      while (current) {
        if (matchesSimple(current, chain[i])) {
          found = true;
          current = current.parent;
          break;
        }
        current = current.parent;
      }
      if (!found) return false;
    }
    return true;
  });
}

function descendants(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement): void => {
    for (const child of node.children) { out.push(child); walk(child); }
  };
  walk(root);
  return out;
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

class FakeElement {
  attrs = new Map<string, string>();
  parent: FakeElement | null = null;
  nodes: Array<FakeElement | FakeText> = [];
  listeners = new Map<string, Listener[]>();
  hidden = false;
  disabled = false;
  value = "";
  checked = false;
  files: unknown[] = [];
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  style: Record<string, string> = {};
  classList: any;
  dataset: any;

  constructor(public tagName: string, public ownerDocument: FakeDocument | null = null, attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
    const classes = (): Set<string> =>
      new Set((this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean));
    const save = (set: Set<string>): void =>
      this.setAttribute("class", [...set].join(" "));
    this.classList = {
      add: (...cs: string[]): void => { const s = classes(); cs.forEach((c) => s.add(c)); save(s); },
      remove: (...cs: string[]): void => { const s = classes(); cs.forEach((c) => s.delete(c)); save(s); },
      contains: (c: string): boolean => classes().has(c),
      toggle: (c: string, force?: boolean): boolean => {
        const s = classes();
        const on = force ?? !s.has(c);
        if (on) s.add(c); else s.delete(c);
        save(s);
        return on;
      },
    };
    this.dataset = new Proxy({}, {
      get: (_t, key): unknown =>
        typeof key === "string" ? this.getAttribute("data-" + kebab(key)) : undefined,
      set: (_t, key, value): boolean => {
        if (typeof key === "string") this.setAttribute("data-" + kebab(key), String(value));
        return true;
      },
      has: (_t, key): boolean =>
        typeof key === "string" && this.hasAttribute("data-" + kebab(key)),
    });
    if (this.tagName === "INPUT") this.value = this.getAttribute("value") ?? "";
    if (this.hasAttribute("checked")) this.checked = true;
  }

  get children(): FakeElement[] {
    return this.nodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  get firstChild(): FakeElement | FakeText | null { return this.nodes[0] ?? null; }
  get textContent(): string {
    return this.nodes.map((n) => n.textContent).join("");
  }
  set textContent(value: string) { this.nodes = [new FakeText(String(value))]; }

  getAttribute(name: string): string | undefined { return this.attrs.get(name); }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === "hidden") this.hidden = true;
    if (name === "disabled") this.disabled = true;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "hidden") this.hidden = false;
    if (name === "disabled") this.disabled = false;
  }
  matches(selector: string): boolean { return matches(this, selector); }
  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node) { if (matches(node, selector)) return node; node = node.parent; }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return descendants(this).filter((el) => matches(el, selector));
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  appendChild(child: FakeElement | FakeText): void {
    child.parent = this as unknown as FakeElement;
    this.nodes.push(child);
  }
  insertBefore(child: FakeElement | FakeText, ref: FakeElement | FakeText | null): void {
    child.parent = this as unknown as FakeElement;
    const at = ref ? this.nodes.indexOf(ref) : -1;
    if (at < 0) this.nodes.push(child); else this.nodes.splice(at, 0, child);
  }
  removeChild(child: FakeElement | FakeText): void {
    const at = this.nodes.indexOf(child);
    if (at >= 0) this.nodes.splice(at, 1);
  }
  remove(): void { this.parent?.removeChild(this); }
  focus(): void { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  select(): void {}
  setSelectionRange(): void {}
  getBoundingClientRect(): { bottom: number; top: number; left: number; right: number } {
    return { bottom: 0, top: 0, left: 0, right: 0 };
  }
  addEventListener(type: string, fn: (e: FakeEvent) => void, capture = false): void {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  click(): void { this.dispatchEvent(new FakeEvent("click", this)); }
  dispatchEvent(event: FakeEvent): void {
    const path: FakeElement[] = [];
    let node: FakeElement | null = this;
    while (node && node !== this.ownerDocument) { path.push(node); node = node.parent; }
    const docListeners = this.ownerDocument?.listeners.get(event.type) ?? [];
    for (const l of docListeners) {
      if (!l.capture) continue;
      l.fn(event);
      if (event.immediateStopped) return;
    }
    for (let i = path.length - 1; i >= 0; i--) {
      for (const l of path[i].listeners.get(event.type) ?? []) {
        if (!l.capture) continue;
        l.fn(event);
        if (event.immediateStopped) return;
      }
    }
    for (let i = 0; i < path.length; i++) {
      for (const l of path[i].listeners.get(event.type) ?? []) {
        if (l.capture) continue;
        l.fn(event);
        if (event.immediateStopped) return;
      }
      if (event.propagationStopped) break;
    }
    for (const l of docListeners) {
      if (l.capture) continue;
      l.fn(event);
      if (event.immediateStopped) return;
    }
  }
}

class FakeDocument extends FakeElement {
  activeElement: FakeElement | null = null;
  hidden = false;
  private bodyEl: FakeElement | null = null;
  constructor() { super("#document"); }
  get body(): FakeElement {
    if (!this.bodyEl) this.bodyEl = descendants(this).find((e) => e.tagName === "BODY") ?? new FakeElement("body", this);
    return this.bodyEl;
  }
  createElement(tag: string): FakeElement { return new FakeElement(tag, this); }
  createDocumentFragment(): FakeElement { return new FakeElement("#fragment", this); }
  getElementById(id: string): FakeElement | null {
    return descendants(this).find((e) => e.getAttribute("id") === id) ?? null;
  }
  execCommand(): boolean { return false; }
}

function decodeEntities(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function parseInto(html: string, doc: FakeDocument): void {
  const stack: FakeElement[] = [doc];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)([^<>]*?)(\/?)>|([^<]+)/gi;
  const attrRe = /([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    if (match[0].startsWith("<!--") || match[0].toLowerCase().startsWith("<!doctype")) continue;
    if (match[1]) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === match[1].toUpperCase()) { stack.length = i; break; }
      }
      continue;
    }
    if (match[2]) {
      const attrs: Record<string, string> = {};
      let am: RegExpExecArray | null;
      attrRe.lastIndex = 0;
      while ((am = attrRe.exec(match[3]))) {
        attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? "");
      }
      const el = new FakeElement(match[2], doc, attrs);
      stack[stack.length - 1].appendChild(el);
      if (!VOID_TAGS.has(match[2].toLowerCase()) && !match[4]) stack.push(el);
      continue;
    }
    if (match[5] && match[5].trim()) {
      stack[stack.length - 1].appendChild(new FakeText(decodeEntities(match[5])));
    }
  }
}

type ClientRig = {
  doc: FakeDocument;
  win: any;
  fetchCalls: string[];
  polls: any[];
  notification: any;
  evalCopy: () => void;
};

function clientRig(html: string, permission = "default"): ClientRig {
  const doc = new FakeDocument();
  parseInto(/<body[\s>]/i.test(html) ? html : `<body>${html}</body>`, doc);
  const fetchCalls: string[] = [];
  const polls: any[] = [];
  const notification = {
    permission,
    requestPermission: () => { notification.permission = "granted"; return Promise.resolve("granted"); },
  };
  const win: any = {
    document: doc,
    htmx: undefined,
    isSecureContext: false,
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 1,
  };
  const run = (source: string): void => {
    const fn = new Function(
      "window", "document", "Element", "Notification", "navigator",
      "fetch", "requestAnimationFrame", "setTimeout", "setInterval", "clearTimeout",
      "morphdom", "htmx",
      source,
    );
    fn(
      win, doc, FakeElement, notification, { clipboard: null },
      (url: string) => { fetchCalls.push(url); return Promise.resolve({ ok: false }); },
      (cb: () => void) => cb(), win.setTimeout, win.setInterval, win.clearTimeout,
      undefined, undefined,
    );
  };
  run(readFileSync(join(import.meta.dir, "..", "public", "app.js"), "utf8"));
  const rawPoll = win.appPoll;
  win.appPoll = (...args: any[]): any => {
    const poll = rawPoll(...args);
    polls.push(poll);
    return poll;
  };
  return {
    doc, win, fetchCalls, polls, notification,
    evalCopy: () => run(readFileSync(join(import.meta.dir, "..", "public", "copy.js"), "utf8")),
  };
}

// --- One line per button ---------------------------------------------------

test("config Edit reveals the editor and focuses its first field", async () => {
  const rig = clientRig(await configForm());
  const edit = rig.doc.querySelector('[data-edit]');
  expect(edit).not.toBeNull();
  const setting = edit!.closest(".setting");
  expect(setting!.classList.contains("editing")).toBe(false);

  edit!.click();

  expect(setting!.classList.contains("editing")).toBe(true);
  expect(rig.doc.activeElement?.getAttribute("name")).toBe("scan_root");
  expect(rig.fetchCalls).toEqual([]);
});

test("config Cancel collapses the editor and restores the original value", async () => {
  const rig = clientRig(await configForm());
  const edit = rig.doc.querySelector('[data-edit]');
  const setting = edit!.closest(".setting")!;
  edit!.click();
  const input = setting.querySelector('input[name="scan_root"]')!;
  const original = input.value;
  input.value = "typed-then-cancelled";

  setting.querySelector("[data-cancel]")!.click();

  expect(setting.classList.contains("editing")).toBe(false);
  expect(input.value).toBe(original);
  expect(rig.fetchCalls).toEqual([]);
});

test("config Save writes the settings and returns a saved fragment and toast", async () => {
  const form = new FormData();
  form.append("scan_root", "buttons/saved-root");
  form.append("concurrency", "3");
  form.append("resume", "1");
  const res = await app.request("/config", { method: "POST", body: form });
  const body = await res.text();
  expect(res.status).toBe(200);
  expect(body).toContain('id="config-saved-note"');
  expect(body).toContain("Saved.");
  expect(toastOf(res)).toEqual({ appToast: { message: "Settings saved.", kind: "ok" } });
  expect(await db.getSetting("scan_root")).toBe("buttons/saved-root");
  expect(await db.getSetting("concurrency")).toBe("3");
  expect(await db.getSetting("resume")).toBe("1");
  expect(body).toContain('value="buttons/saved-root"');
});

test("config Save accepts a full rclone remote path as the app directory", async () => {
  const form = new FormData();
  form.append("rclone_extractor_app_dir", "archive:App");
  const res = await app.request("/config", { method: "POST", body: form });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("Saved.");
  expect(await db.getSetting("rclone_extractor_app_dir")).toBe("archive:App");
});

test("config Save rejects a relative app directory", async () => {
  await db.setSetting("rclone_extractor_app_dir", "archive:App");
  const form = new FormData();
  form.append("rclone_extractor_app_dir", ".Trash");
  const res = await app.request("/config", { method: "POST", body: form });
  expect(res.status).toBe(200);
  expect(res.headers.get("HX-Trigger")).toContain("full path");
  expect(await db.getSetting("rclone_extractor_app_dir")).toBe("archive:App");
});

test("config form renders the app directory field without a relative default", async () => {
  const html = await configForm();
  expect(html).toContain('name="rclone_extractor_app_dir"');
  expect(html).toContain("App directory");
  expect(html).toContain("/local/path or remote:path");
  expect(html).not.toContain('name="trash_dir"');
});

test("Backup download returns a JSON attachment and omits secrets unless ticked", async () => {
  const conf = "[buttons]\ntype = sftp\nhost = example.test\n";
  await db.setSetting("rclone_conf", conf);
  const plain = await app.request("/export", { method: "POST", body: new FormData() });
  expect(plain.status).toBe(200);
  expect(plain.headers.get("content-type")).toContain("application/json");
  expect(plain.headers.get("content-disposition")).toMatch(/^attachment; filename=export-\d+\.json$/);
  const exported = await plain.json() as any;
  expect(exported.version).toBe(1);
  expect(Array.isArray(exported.archives)).toBe(true);
  expect(Array.isArray(exported.runs)).toBe(true);
  expect(Array.isArray(exported.log_lines)).toBe(true);
  expect(exported.settings.rclone_conf).toBe("");

  const withSecrets = new FormData();
  withSecrets.append("include_rclone", "1");
  const secretRes = await app.request("/export", { method: "POST", body: withSecrets });
  const secretExport = await secretRes.json() as any;
  expect(secretExport.settings.rclone_conf).toContain("example.test");
});

test("Restore import replaces rows from the uploaded backup and is blocked mid-run", async () => {
  const ts = new Date().toISOString();
  await db.store.run(
    "INSERT INTO archives(id, path, size, status, created_at, updated_at) VALUES(9001, 'buttons/a.zip', 10, 'done', ?, ?)",
    [ts, ts],
  );
  await db.store.run(
    "INSERT INTO runs(id, started_at, total, done) VALUES(9002, ?, 1, 1)", [ts],
  );
  await db.store.run(
    "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES('archive', 9001, 'extract', ?, 'INFO', 'restored line')",
    [ts],
  );
  await db.setSetting("sort_by", "size");

  const exported = await (await app.request("/export", {
    method: "POST", body: new FormData(),
  })).json() as any;
  const wipe = await app.request("/maintenance/all", { method: "POST" });
  expect(wipe.status).toBe(200);
  expect(await count("SELECT COUNT(*) AS c FROM archives")).toBe(0);
  await db.setSetting("sort_by", "path");

  const form = new FormData();
  form.append("archive", new File([JSON.stringify(exported)], "backup.json", {
    type: "application/json",
  }));
  const res = await app.request("/import", { method: "POST", body: form });
  const body = await res.json() as any;
  expect(res.status).toBe(200);
  expect(body.ok).toBe(true);
  expect(await db.store.get1("SELECT id FROM archives WHERE id = 9001")).not.toBeNull();
  expect(await db.store.get1("SELECT id FROM runs WHERE id = 9002")).not.toBeNull();
  const lines = await db.store.query<{ line: string }>(
    "SELECT line FROM log_lines WHERE scope = 'archive' AND ref_id = 9001",
  );
  expect(lines.map((l) => l.line)).toContain("restored line");
  expect(await db.getSetting("sort_by")).toBe("size");

  engineState.running = true;
  const blocked = await app.request("/import", { method: "POST", body: form });
  expect(blocked.status).toBe(409);
  engineState.running = false;
});

test("Wipe data clears history, queue and logs and restarts the id sequence", async () => {
  const ts = new Date().toISOString();
  await db.store.run("INSERT INTO runs(started_at, total) VALUES(?, 1)", [ts]);
  await db.store.run(
    "INSERT INTO archives(path, size, status, created_at, updated_at) VALUES('wipe-me.zip', 5, 'queued', ?, ?)",
    [ts, ts],
  );
  await db.store.run(
    "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES('run', 1, 'main', ?, 'INFO', 'bye')",
    [ts],
  );
  await db.setSetting("last_run_id", "77");

  const res = await app.request("/maintenance/all", { method: "POST" });
  const body = await res.text();
  expect(res.status).toBe(200);
  expect(body).toContain("Cleared everything");
  expect(body).toContain("Next run starts from #1");
  expect(toastOf(res)).toEqual({
    appToast: { message: "Cleared everything.", kind: "ok" },
  });
  expect(await count("SELECT COUNT(*) AS c FROM runs")).toBe(0);
  expect(await count("SELECT COUNT(*) AS c FROM archives")).toBe(0);
  expect(await count("SELECT COUNT(*) AS c FROM log_lines")).toBe(0);
  expect(await db.getSetting("last_run_id")).toBe("0");
  const next = await db.store.insertReturningId(
    "INSERT INTO runs(started_at, total) VALUES(?, 0)", [ts],
  );
  expect(next).toBe(1);
  await db.store.run("DELETE FROM runs WHERE id = 1");
});

test("live-preview toggle pauses and resumes the run log", async () => {
  const runId = await db.store.insertReturningId(
    "INSERT INTO runs(started_at, total) VALUES(?, 0)", [new Date().toISOString()],
  );
  engineState.running = true;
  engineState.runId = runId;
  try {
    const html = await (await app.request(`/logs?run=${runId}`)).text();
    const rig = clientRig(html);
    rig.evalCopy();
    const viewer = rig.doc.getElementById("logViewer")!;
    const toggle = rig.doc.querySelector('[data-live-toggle="log"]')!;
    const note = rig.doc.getElementById("liveNote")!;
    const poll = rig.polls.find((p) => p.name === "log")!;
    expect(viewer.dataset.live).toBe("1");
    expect(toggle.textContent).toBe("Live preview");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(poll.active).toBe(true);

    toggle.click();
    expect(viewer.dataset.live).toBe("0");
    expect(toggle.textContent).toBe("Manual view");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(note.textContent).toContain("paused");
    expect(poll.active).toBe(false);

    toggle.click();
    expect(viewer.dataset.live).toBe("1");
    expect(toggle.textContent).toBe("Live preview");
    expect(note.textContent).toContain("polling 2s");
    expect(poll.active).toBe(true);
  } finally {
    engineState.running = false;
    engineState.runId = 0;
    await db.store.run("DELETE FROM runs WHERE id = ?", [runId]);
  }
});

test("live-preview toggle pauses and resumes the Errors page", async () => {
  engineState.running = true;
  engineState.runId = 1;
  try {
    const html = await (await app.request("/errors")).text();
    const rig = clientRig(html);
    rig.evalCopy();
    const cards = rig.doc.getElementById("errorCards")!;
    const toggle = rig.doc.querySelector('[data-live-toggle="errors"]')!;
    const pill = rig.doc.getElementById("livePill")!;
    const poll = rig.polls.find((p) => p.name === "errors")!;
    expect(cards.dataset.live).toBe("1");
    expect(toggle.textContent).toBe("Live preview");
    expect(poll.active).toBe(true);

    toggle.click();
    expect(cards.dataset.live).toBe("0");
    expect(toggle.textContent).toBe("Manual view");
    expect(pill.textContent).toBe("paused");
    expect(poll.active).toBe(false);

    toggle.click();
    expect(cards.dataset.live).toBe("1");
    expect(toggle.textContent).toBe("Live preview");
    expect(pill.textContent).toBe("live");
    expect(poll.active).toBe(true);
  } finally {
    engineState.running = false;
    engineState.runId = 0;
  }
});

test("Start asks for browser notification permission only while it is default", () => {
  const rig = clientRig(controlsFragment(), "default");
  const start = rig.doc.querySelector(".controls-start button[type=submit]")!;
  let calls = 0;
  rig.notification.requestPermission = () => { calls++; return Promise.resolve("granted"); };

  start.click();
  expect(calls).toBe(1);

  rig.notification.permission = "granted";
  start.click();
  expect(calls).toBe(1);
});
