import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATA_DIR = join("/tmp", `rx-asset-${process.pid}`);
delete process.env.DATABASE_URL;

const VERSION = readFileSync(join(import.meta.dir, "..", "VERSION"), "utf8").trim();

test("every page loads versioned assets with the morph extension", async () => {
  const { asset, layout } = await import("../src/ui");
  const html = layout("t", "<p>x</p>", "test");
  expect(asset("styles.css")).toBe(`/public/styles.css?v=${VERSION}`);
  expect(html).toContain(`href="/public/styles.css?v=${VERSION}"`);
  expect(html).toContain(`src="/public/htmx.min.js?v=${VERSION}"`);
  expect(html).toContain(`src="/public/morphdom-umd.min.js?v=${VERSION}"`);
  expect(html).toContain(`src="/public/app.js?v=${VERSION}"`);
  expect(html).toContain('hx-ext="app-morph"');
  expect(html).not.toContain('href="/public/styles.css"');
});

test("help indicators render an accessible tooltip with escaped text", async () => {
  const { info } = await import("../src/ui");
  const html = info("Use <b>x</b> & y", 'thing "quoted"');
  expect(html).toContain("<svg");
  expect(html).not.toContain(">?</button>");
  expect(html).toContain('class="info-i"');
  expect(html).toContain('<circle cx="5" cy="5" r="4.5" fill="var(--muted)"/>');
  expect(html).toContain('aria-label="More info: thing &quot;quoted&quot;"');
  const id = /aria-describedby="(info-tip-\d+)"/.exec(html)?.[1];
  expect(id).toBeTruthy();
  expect(html).toContain(`role="tooltip" id="${id}"`);
  expect(html).toContain("Use &lt;b&gt;x&lt;/b&gt; &amp; y");
});

test("archive rows surface retry and cooldown from live job state", async () => {
  const { renderArchiveLogRows } = await import("../src/archiverows");
  const row = {
    id: 7,
    path: "incoming/a.zip",
    size: 10,
    status: "extracting",
    error_kind: null,
    updated_at: new Date().toISOString(),
    parts: "[]",
  };
  const live = (attempt: number, cooldownUntil: number) =>
    new Map([[7, { phase: "Extracting", status: "active", stats: null, attempt, cooldownUntil }]]);
  const html = renderArchiveLogRows([row], live(2, Date.now() + 30_000));
  expect(html).toContain("retry 1/3");
  expect(html).toContain("cooldown 30s");
  const firstTry = renderArchiveLogRows([row], live(1, 0));
  expect(firstTry).not.toContain("retry 1/3");
  expect(firstTry).not.toContain("cooldown");
});

test("copied error logs keep the stage column and the truncation notice", () => {
  const copy = readFileSync(join(import.meta.dir, "..", "public", "copy.js"), "utf8");
  expect(copy).toContain('"archive\\tkind\\tstage\\tlast update"');
  expect(copy).toContain('notice.textContent = "older lines omitted"');
});

test("the UI ships a self-hosted Inter webfont", () => {
  const css = readFileSync(join(import.meta.dir, "..", "public", "styles.css"), "utf8");
  expect(css).toContain('src: url("/public/fonts/inter-latin-var.woff2")');
  expect(css).toContain('--font-ui: "Inter"');
  expect(css).toContain("--font-data: var(--mono)");
  const font = readFileSync(
    join(import.meta.dir, "..", "public", "fonts", "inter-latin-var.woff2"),
  );
  expect(font.subarray(0, 4).toString("ascii")).toBe("wOF2");
});

// The client scripts run against a tiny DOM shim so these checks observe what
// the shipped code does, not how its source is spelled.
type Listener = (event: any) => void;
type EventShim = Record<string, any> & { preventDefault?(): void; stopPropagation?(): void };

const camel = (name: string): string => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

function clickEvent(target: TestEl): EventShim {
  return { target, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
}

class TestEl {
  tagName: string;
  attrs: Record<string, string>;
  parent: TestEl | null = null;
  children: TestEl[] = [];
  classes = new Set<string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, Listener[]>();
  textContent = "";
  className = "";
  hidden = false;
  disabled = false;

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    for (const [key, value] of Object.entries(attrs)) {
      if (key === "class") for (const c of value.split(/\s+/)) if (c) this.classes.add(c);
      if (key.startsWith("data-")) this.dataset[camel(key.slice(5))] = value;
    }
  }

  get firstChild(): TestEl | null { return this.children[0] ?? null; }
  get firstElementChild(): TestEl | null { return this.children[0] ?? null; }
  get innerHTML(): string { return ""; }
  set innerHTML(_html: string) { this.children = []; }

  get classList() {
    return {
      add: (c: string) => this.classes.add(c),
      remove: (c: string) => this.classes.delete(c),
      contains: (c: string) => this.classes.has(c),
      toggle: (c: string, on?: boolean) => {
        if (on ?? !this.classes.has(c)) this.classes.add(c);
        else this.classes.delete(c);
      },
    };
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = String(value);
    if (name.startsWith("data-")) this.dataset[camel(name.slice(5))] = String(value);
  }

  getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
  hasAttribute(name: string): boolean { return Object.prototype.hasOwnProperty.call(this.attrs, name); }
  removeAttribute(name: string): void {
    delete this.attrs[name];
    if (name.startsWith("data-")) delete this.dataset[camel(name.slice(5))];
  }

  matches(selector: string): boolean {
    for (const part of selector.split(",")) {
      const s = part.trim();
      if (s.startsWith(".")) { if (this.classes.has(s.slice(1))) return true; continue; }
      if (s.startsWith("#")) { if (this.attrs.id === s.slice(1)) return true; continue; }
      if (s.startsWith("[")) { if (this.hasAttribute(s.slice(1, -1))) return true; continue; }
      const dot = s.indexOf(".");
      if (dot > 0) {
        if (this.tagName === s.slice(0, dot).toUpperCase() && this.classes.has(s.slice(dot + 1))) return true;
        continue;
      }
      if (this.tagName === s.toUpperCase()) return true;
    }
    return false;
  }

  closest(selector: string): TestEl | null {
    let node: TestEl | null = this;
    while (node) {
      if (node.matches(selector)) return node;
      node = node.parent;
    }
    return null;
  }

  querySelectorAll(selector: string): TestEl[] {
    const wanted = selector.split(",").map((s) => s.trim());
    const found: TestEl[] = [];
    const walk = (node: TestEl): void => {
      for (const child of node.children) {
        if (wanted.some((s) => child.matches(s))) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector: string): TestEl | null { return this.querySelectorAll(selector)[0] ?? null; }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: EventShim): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  appendChild(child: TestEl): TestEl {
    child.remove();
    child.parent = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: TestEl, ref: TestEl | null): TestEl {
    child.remove();
    child.parent = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(child);
    else this.children.splice(at, 0, child);
    return child;
  }

  removeChild(child: TestEl): void {
    this.children = this.children.filter((c) => c !== child);
    child.parent = null;
  }

  remove(): void { this.parent?.removeChild(this); }

  cloneNode(_deep?: boolean): TestEl {
    const copy = new TestEl(this.tagName, this.attrs);
    copy.classes = new Set(this.classes);
    copy.textContent = this.textContent;
    copy.className = this.className;
    copy.hidden = this.hidden;
    copy.children = this.children.map((child) => child.cloneNode(true));
    for (const child of copy.children) child.parent = copy;
    return copy;
  }

  getBoundingClientRect(): { top: number; bottom: number } { return { top: 0, bottom: 0 }; }
  focus(): void {}
  click(): void { this.dispatch("click", clickEvent(this)); }
}

type Env = {
  window: any;
  body: TestEl;
  intervals: Array<{ fn: () => void; ms: number }>;
  morphCalls: Array<{ target: any; opts: any }>;
  fetches: Array<{ url: string; init?: any }>;
  setFetch(fn: (url: string, init?: any) => Promise<any>): void;
  documentDispatch(type: string, event: EventShim): void;
  loadCopy(writeText: (text: string) => Promise<void>): void;
};

function loadClient(opts: {
  htmx?: any;
  now?: () => number;
  fetch?: (url: string, init?: any) => Promise<any>;
  selectors?: Record<string, TestEl>;
  ids?: Record<string, TestEl>;
} = {}): Env {
  const body = new TestEl("body");
  const byId = new Map(Object.entries(opts.ids ?? {}));
  const bySelector = new Map(Object.entries(opts.selectors ?? {}));
  const docListeners = new Map<string, Listener[]>();
  const intervals: Env["intervals"] = [];
  const morphCalls: Env["morphCalls"] = [];
  const fetches: Env["fetches"] = [];
  let fetchImpl = opts.fetch ?? (() => Promise.resolve({ ok: false }));
  const now = opts.now ?? (() => Date.now());

  const documentShim = {
    body,
    activeElement: null as TestEl | null,
    hidden: false,
    addEventListener(type: string, fn: Listener) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    querySelector: (selector: string) => bySelector.get(selector) ?? null,
    querySelectorAll: (selector: string) => {
      const el = bySelector.get(selector);
      return el ? [el] : [];
    },
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new TestEl(tag),
    createDocumentFragment: () => new TestEl("fragment"),
    contains: () => true,
    execCommand: () => true,
  };

  const win: any = {
    document: documentShim,
    htmx: opts.htmx,
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn: () => void, ms: number) => {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    isSecureContext: true,
  };

  const fetchShim = (url: string, init?: any) => {
    fetches.push({ url, init });
    return fetchImpl(url, init);
  };
  const morphdom = (target: any, _node: any, options?: any) => {
    morphCalls.push({ target, opts: options });
  };

  const source = readFileSync(join(import.meta.dir, "..", "public", "app.js"), "utf8");
  const run = new Function(
    "window", "document", "Element", "Notification", "navigator",
    "fetch", "requestAnimationFrame", "setTimeout", "setInterval", "clearTimeout",
    "morphdom", "htmx", "Date", source,
  );
  run(
    win, documentShim, TestEl, undefined, undefined,
    fetchShim, (cb: () => void) => cb(),
    win.setTimeout, win.setInterval, win.clearTimeout,
    morphdom, win.htmx, { now },
  );

  return {
    window: win,
    body,
    intervals,
    morphCalls,
    fetches,
    setFetch(fn) { fetchImpl = fn; },
    documentDispatch(type, event) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
    loadCopy(writeText) {
      const copy = readFileSync(join(import.meta.dir, "..", "public", "copy.js"), "utf8");
      const runCopy = new Function(
        "window", "document", "Element", "navigator",
        "fetch", "requestAnimationFrame", "setTimeout", "setInterval", "clearTimeout",
        "morphdom", "htmx", "Date", copy,
      );
      runCopy(
        win, documentShim, TestEl, { clipboard: { writeText } },
        fetchShim, (cb: () => void) => cb(),
        win.setTimeout, win.setInterval, win.clearTimeout,
        morphdom, win.htmx, { now },
      );
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

test("one dashboard interval drives the registered polls", () => {
  let clock = 1_000_000;
  const rail = new TestEl("div", { class: "rail-status" });
  rail.appendChild(new TestEl("span", { class: "dot-label" }));
  const env = loadClient({
    now: () => clock,
    selectors: { ".rail-status": rail },
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve("running") }),
  });

  expect(env.intervals).toHaveLength(1);
  expect(env.intervals[0].ms).toBe(250);
  expect(env.fetches.map((f) => f.url)).toEqual(["/dashboard/controls"]);

  clock += 4000;
  env.intervals[0].fn();
  expect(env.fetches.map((f) => f.url)).toEqual([
    "/dashboard/controls",
    "/dashboard/controls",
  ]);
});

test("the htmx morph extension swaps children without replacing the target", () => {
  const htmxApi = {
    state: { name: "", extension: null as any },
    defineExtension(name: string, extension: any) {
      this.state.name = name;
      this.state.extension = extension;
    },
  };
  const env = loadClient({ htmx: htmxApi });

  expect(htmxApi.state.name).toBe("app-morph");
  const ext = htmxApi.state.extension;
  expect(ext.isInlineSwap("morphdom")).toBe(true);
  expect(ext.isInlineSwap("innerHTML")).toBe(false);
  expect(ext.handleSwap("innerHTML", new TestEl("div"), new TestEl("div"))).toBe(false);

  const target = new TestEl("div", { id: "queuePanelBody" });
  const detail: any = { target, shouldSwap: true };
  env.body.dispatch("htmx:beforeSwap", detail);
  expect(detail.shouldSwap).toBe(true);

  const fragment = new TestEl("section", { id: "fresh" });
  expect(ext.handleSwap("morphdom", target, fragment)).toEqual([target]);
  expect(env.morphCalls).toHaveLength(1);
  expect(env.morphCalls[0].target).toBe(target);
  expect(env.morphCalls[0].opts).toEqual({ childrenOnly: true });
});

test("shared fetch text and error helpers report what the user sees", async () => {
  const env = loadClient();
  env.setFetch(() => Promise.resolve({ ok: true, text: () => Promise.resolve("first\nsecond") }));
  expect(await env.window.appFetchText("/logs/fragment?run=1")).toBe("first\nsecond");
  expect(env.fetches[0].init).toEqual({ credentials: "same-origin", cache: "no-store" });

  env.setFetch(() => Promise.resolve({ ok: false, status: 503 }));
  await expect(env.window.appFetchText("/logs/fragment?run=2")).rejects.toThrow("HTTP 503");
  expect(env.window.appErrText(new Error("boom"))).toBe("boom");
  expect(env.window.appErrText("flat")).toBe("flat");
});

test("copy button uses the shared helpers and shows the copied text or the error", async () => {
  const region = new TestEl("div", { id: "toast-region" });
  const env = loadClient({ ids: { "toast-region": region } });
  const copied: string[] = [];
  env.loadCopy((text) => {
    copied.push(text);
    return Promise.resolve();
  });

  env.setFetch(() => Promise.resolve({ ok: true, text: () => Promise.resolve("a\nb") }));
  env.documentDispatch("click", clickEvent(new TestEl("button", { "data-copy-url": "/logs/raw" })));
  await settle();
  expect(copied).toEqual(["a\nb"]);
  expect(region.children.at(-1)?.textContent).toBe("Copied 2 line(s)");

  env.setFetch(() => Promise.resolve({ ok: false, status: 500 }));
  env.documentDispatch("click", clickEvent(new TestEl("button", { "data-copy-url": "/logs/raw" })));
  await settle();
  expect(region.children.at(-1)?.textContent).toBe("Copy failed: HTTP 500");
});

test("request cleanup keeps a server-rendered busy state", () => {
  const button = new TestEl("button", {
    class: "btn small ghost is-loading",
    disabled: "",
    "aria-busy": "true",
  });
  button.disabled = true;
  const spinner = new TestEl("span", { class: "spinner", "aria-hidden": "true" });
  button.appendChild(spinner);
  const env = loadClient();

  env.body.dispatch("htmx:afterRequest", { detail: { elt: button } });

  expect(button.disabled).toBe(true);
  expect(button.classList.contains("is-loading")).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.children).toContain(spinner);
});

test("request cleanup still releases a button the client marked busy", () => {
  const button = new TestEl("button", { class: "btn" });
  const env = loadClient();
  env.body.appendChild(button);

  env.body.dispatch("click", clickEvent(button));
  expect(button.disabled).toBe(true);
  expect(button.classList.contains("is-loading")).toBe(true);

  env.body.dispatch("htmx:afterRequest", { detail: { elt: button } });
  expect(button.disabled).toBe(false);
  expect(button.classList.contains("is-loading")).toBe(false);
  expect(button.hasAttribute("aria-busy")).toBe(false);
});
