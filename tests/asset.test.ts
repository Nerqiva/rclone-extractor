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
