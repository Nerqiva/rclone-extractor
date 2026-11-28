import { test, expect } from "bun:test";
import {
  emptyState,
  indeterminateBar,
  logActions,
  minibar,
  pill,
  retryBadge,
  stageBadge,
  statusBadge,
} from "../src/cardui";

test("log actions share one fold, copy button and download link", () => {
  const html = logActions({
    id: "7",
    name: "a.zip",
    logId: "ar-log-7",
    copyHref: "/download/archive/7?kind=extract",
    downloadHref: "/download/archive/7",
  });
  expect(html.match(/data-log-toggle="7"/g)).toHaveLength(1);
  expect(html).toContain('aria-controls="ar-log-7"');
  expect(html).toContain('data-copy-url="/download/archive/7?kind=extract"');
  expect(html).toContain('href="/download/archive/7"');
  expect(html).toContain(">Copy log</button>");
  expect(html).toContain(">Download</a>");
});

test("log action aria labels keep quoted archive names readable once", () => {
  const name = 'a "quoted" 7z.zip';
  const base = {
    id: "7",
    logId: "ar-log-7",
    copyHref: "/download/archive/7?kind=extract",
    downloadHref: "/download/archive/7",
  };
  expect(logActions({ ...base, name })).toContain(
    'aria-label="Copy log for a &quot;quoted&quot; 7z.zip"',
  );
  const explicit = logActions({
    ...base,
    name: "other.zip",
    downloadAria: `Download log for ${name}`,
  });
  expect(explicit).toContain(
    'aria-label="Download log for a &quot;quoted&quot; 7z.zip"',
  );
  expect(explicit).not.toContain("&amp;quot;");
});

test("card chips and bars use the shared markup", () => {
  expect(emptyState("<p>None</p>")).toBe('<div class="empty-state"><p>None</p></div>');
  expect(pill("done", "ok")).toBe('<span class="pill ok">done</span>');
  expect(pill("queued")).toBe('<span class="pill">queued</span>');
  expect(statusBadge("Extracting", "is-running")).toContain("status-badge is-running");
  expect(stageBadge("Extracting")).toContain("failed at Extracting");
  expect(minibar("a.zip", 42.5)).toContain('aria-valuenow="43"');
  expect(minibar("a.zip", null)).toContain('aria-valuenow="0"');
  expect(indeterminateBar("a.zip", "Working")).toContain("minibar is-indeterminate");
  expect(retryBadge(1, 0)).toBe("");
  expect(retryBadge(2, Date.now() + 5000)).toContain("retry 1/");
  expect(retryBadge(2, Date.now() + 5000)).toContain("cooldown");
  expect(retryBadge(4, 0, true)).toContain("on its 3rd retry");
});
