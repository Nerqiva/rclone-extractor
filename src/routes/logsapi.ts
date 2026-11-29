import { Hono } from "hono";
import { store, getSetting } from "../db";
import {
  tailRendered,
  readAllExport,
  insertLogLines,
  log_tail_limit,
  log_export_limit,
  log_fragment_limit,
} from "../log";
import { engineState } from "../engine";
import { baseNameOf, positiveId } from "../domain";
import { liveArchiveStates } from "../live";
import { readErrorRows, renderFailureCards } from "../errorrows";
import { readArchiveLogRows, renderArchiveLogRows } from "../archiverows";
import { Rclone } from "../rclone";
import { cachedFragment } from "../fragmentcache";
import {
  isSafeRel,
  app_dir_setting_key,
  parseAppDir,
  categoryPath,
  categoryForSkip,
  type Category,
} from "../appdir";
import {
  tryRegisterDownload,
  activeDownloadCount,
} from "../downloads";

export const logsapi = new Hono();

async function latestRunId(): Promise<number> {
  if (engineState.running && engineState.runId > 0) return engineState.runId;
  const setting = Number((await getSetting("last_run_id", "0")) ?? "0");
  if (setting > 0) return setting;
  const row = await store.get1<{ id: number | string }>(
    "SELECT id FROM runs ORDER BY id DESC LIMIT 1",
  );
  return Number(row?.id ?? 0);
}

function kindOf(value: string | undefined): "main" | "errors" {
  return value === "errors" ? "errors" : "main";
}

const skip_error_kinds = new Set([
  "torrent",
  "website",
  "tiny",
  "empty",
  "password",
  "unreadable",
]);

type archive_download_row = {
  status: string;
  error_kind: string | null;
  review_state: string;
  review_decision: string | null;
};

function categoryForRow(row: archive_download_row): Category | null {
  if (row.error_kind === "source_missing") return null;
  if (row.review_state === "applied" && row.review_decision === "accept") {
    return "partial_extraction";
  }
  if (row.status === "deleted") return "protected_archives";
  const kind = String(row.error_kind ?? "");
  if (row.status === "auto_skipped" || skip_error_kinds.has(kind)) {
    return categoryForSkip(kind as Parameters<typeof categoryForSkip>[0]);
  }
  if (row.status === "failed") {
    return kind === "corrupted" || kind === "review_rejected"
      ? "failed_archives/corrupted_archives"
      : "failed_archives/other";
  }
  if (row.status === "done") return "complete_extraction";
  return null;
}

function noStore(c: { header: (name: string, value: string) => void }): void {
  c.header("Cache-Control", "no-store");
}

logsapi.get("/logs/fragment", async (c) => {
  noStore(c);

  let runId = Number(c.req.query("run") ?? "");
  if (!Number.isFinite(runId) || runId <= 0) runId = await latestRunId();
  if (runId > 0 && engineState.running && engineState.runId > 0) {
    runId = engineState.runId;
  }
  const afterId = Number(c.req.query("after") ?? "0");
  const cursor = Number.isFinite(afterId) && afterId > 0 ? afterId : 0;

  if (!runId) {
    return c.json({
      runId: 0,
      entries: [],
      lastId: cursor,
      live: false,
      finishedAt: "",
      message: "No runs yet.",
    });
  }

  const { entries, lastId } = await tailRendered(
    { scope: "run", refId: runId, kind: "main" },
    log_tail_limit,
    cursor,
  );
  const live = engineState.running && engineState.runId === runId;
  let finishedAt = "";
  if (!live) {
    const row = await store.get1<{ finished_at: string | null }>(
      "SELECT finished_at FROM runs WHERE id = ?",
      [runId],
    );
    finishedAt = row?.finished_at ?? "";
  }
  return c.json({
    runId,
    entries: entries.map((e) => e.html),
    lastId,
    live,
    finishedAt,
  });
});

logsapi.get("/errors/fragment", async (c) => {
  noStore(c);
  c.header("X-Engine-Live", engineState.running ? "1" : "0");
  const html = await cachedFragment(
    "errors-fragment",
    async () => {
      const row = await store.get1<{ n: number | string; t: string | null; l: number | string }>(
        `SELECT
           (SELECT COUNT(*) FROM archives WHERE error_kind IS NOT NULL AND error_kind <> 'password') AS n,
           (SELECT MAX(updated_at) FROM archives WHERE error_kind IS NOT NULL AND error_kind <> 'password') AS t,
           (SELECT COALESCE(MAX(id), 0) FROM log_lines WHERE scope = 'archive' AND kind = 'extract') AS l`,
      );
      return `${row?.n ?? 0}|${row?.t ?? ""}|${row?.l ?? 0}|${Math.floor(Date.now() / 30000)}`;
    },
    async () => renderFailureCards(await readErrorRows(store)),
  );
  return c.html(html);
});

logsapi.get("/download/run/:id", async (c) => {
  const id = positiveId(c.req.param("id"));
  const kind = kindOf(c.req.query("kind"));
  if (id === null) return c.text("not found", 404);
  const { lines, truncated } = await readAllExport({ scope: "run", refId: id, kind });
  if (lines.length === 0) return c.text("not found", 404);
  const suffix = kind === "errors" ? "-errors" : "";
  return new Response(lines.join("\n") + "\n", {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="run-${id}${suffix}.log"`,
      ...(truncated ? { "X-Log-Truncated": "1" } : {}),
    },
  });
});

function limitParam(raw: string | undefined, fallback: number, max = log_export_limit): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * Export everything a run produced as one text file: the run log, the run's
 * error log, and every per-archive extraction log (in processing order).
 * Section headers delimit each part; empty sections are kept so every
 * processed archive is present. 404 when the run produced no output at all.
 */
logsapi.get("/download/run/:id/all", async (c) => {
  noStore(c);
  const id = positiveId(c.req.param("id"));
  if (id === null) return c.text("not found", 404);
  const run = await store.get1<{ id: number | string }>(
    "SELECT id FROM runs WHERE id = ?",
    [id],
  );
  if (!run) return c.text("not found", 404);

  const sep = (label: string) => `===== ${label} =====`;
  const section = (label: string, lines: string[]): string =>
    [sep(label), ...(lines.length > 0 ? lines : ["(no log lines recorded)"])].join("\n");
  const sections: string[] = [];
  let anyTruncated = false;
  const main = await readAllExport({ scope: "run", refId: id, kind: "main" });
  if (main.lines.length > 0) {
    sections.push(section(`RUN #${id} — run log`, main.lines));
    anyTruncated ||= main.truncated;
  }
  const errors = await readAllExport({ scope: "run", refId: id, kind: "errors" });
  if (errors.lines.length > 0) {
    sections.push(section(`RUN #${id} — errors`, errors.lines));
    anyTruncated ||= errors.truncated;
  }
  for (const a of await readArchiveLogRows(id)) {
    const extract = await readAllExport({ scope: "archive", refId: Number(a.id), kind: "extract" });
    sections.push(section(`ARCHIVE #${a.id} — ${a.path}`, extract.lines));
    anyTruncated ||= extract.truncated;
  }
  if (sections.length === 0) return c.text("not found", 404);
  return new Response(sections.join("\n\n") + "\n", {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="run-${id}-all.log"`,
      ...(anyTruncated ? { "X-Log-Truncated": "1" } : {}),
    },
  });
});

logsapi.get("/logs/archive/:id/fragment", async (c) => {
  noStore(c);
  const id = positiveId(c.req.param("id"));
  if (id === null) return c.text("not found", 404);
  const limit = limitParam(c.req.query("limit"), log_tail_limit, log_fragment_limit);
  const { entries } = await tailRendered(
    { scope: "archive", refId: id, kind: "extract" },
    limit,
  );
  if (entries.length === 0) {
    return c.html(`<p class="muted">No log lines for this archive.</p>`);
  }
  const tail = `<p class="muted">Most recent ${limit} lines. <a href="/download/archive/${id}">download the full log</a>.</p>`;
  return c.html(`${tail}${entries.map((e) => e.html).join("")}`);
});

logsapi.get("/logs/archives-fragment", async (c) => {
  noStore(c);
  const runId = positiveId(c.req.query("run"));
  if (runId === null) return c.text("not found", 404);
  const live = liveArchiveStates(runId, true);
  // Live phases change without a database write, so a finished fingerprint
  // cannot stand in for them while the run is active.
  if (live) {
    return c.html(renderArchiveLogRows(await readArchiveLogRows(runId), live));
  }
  return c.html(
    await cachedFragment(
      `archives-${runId}`,
      async () => {
        const row = await store.get1<{ n: number | string; t: string | null; l: number | string }>(
          `SELECT
             (SELECT COUNT(*) FROM archives WHERE last_run_id = ?) AS n,
             (SELECT COALESCE(MAX(updated_at), '') FROM archives WHERE last_run_id = ?) AS t,
             (SELECT COALESCE(MAX(id), 0) FROM log_lines WHERE scope = 'archive' AND kind = 'extract') AS l`,
          [runId, runId],
        );
        return `${row?.n ?? 0}|${row?.t ?? ""}|${row?.l ?? 0}`;
      },
      async () => renderArchiveLogRows(await readArchiveLogRows(runId), undefined),
    ),
  );
});

logsapi.get("/download/archive/:id", async (c) => {
  const id = positiveId(c.req.param("id"));
  if (id === null) return c.text("not found", 404);
  const kind = "extract" as const;
  const { lines, truncated } = await readAllExport({ scope: "archive", refId: id, kind });
  if (lines.length === 0) return c.text("not found", 404);
  return new Response(lines.join("\n") + "\n", {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="archive-${id}-${kind}.log"`,
      ...(truncated ? { "X-Log-Truncated": "1" } : {}),
    },
  });
});

/** Single byte-range from a `Range` header: the window, "unsatisfiable"
 * (416), or null (serve the whole file). Multi-range/garbage headers are
 * ignored per RFC 7233 instead of erroring. */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  let start: number;
  let end: number;
  if (a === "" && b === "") return null;
  if (a === "") {
    const n = Number(b);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else if (b === "") {
    start = Number(a);
    end = size - 1;
  } else {
    start = Number(a);
    end = Number(b);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return "unsatisfiable";
  }
  return { start, end: Math.min(end, size - 1) };
}

logsapi.get("/download/archive-file/active", (c) => {
  noStore(c);
  return c.json({ active: activeDownloadCount() });
});

/**
 * Download the archive file itself (not its log). Streams `rclone cat`
 * straight to the client. The archive can be huge, so nothing is buffered.
 *
 * Resumable: `Range` requests are answered with 206 + Content-Range (byte
 * window sliced out of the remote with `rclone cat --offset/--count`), and
 * every response advertises Accept-Ranges + Last-Modified. Archives up to
 * 32 MB are buffered and served with Content-Length; larger ones stream
 * chunked (the runtime reframes piped streams) and still carry
 * Content-Range. The size comes from one `lsjson` call (fresh, so a
 * resume never trusts a stale scan-time size); if the remote cannot tell
 * us we fall back to the stored size, then to a plain full download.
 *
 * Concurrency 1: each stream registers itself while bytes flow; the UI
 * greys every archive Download button while at least one is active. A
 * client that disconnects kills the child rclone and unregisters.
 */
logsapi.get("/download/archive-file/:id", async (c) => {
  noStore(c);
  const id = positiveId(c.req.param("id"));
  if (id === null) return c.text("not found", 404);
  const row = await store.get1<{
    path: string;
    status: string;
    size: number | string;
    error_kind: string | null;
    review_state: string;
    review_decision: string | null;
  }>(
    "SELECT path, status, size, error_kind, review_state, review_decision FROM archives WHERE id = ?",
    [id],
  );
  if (!row) return c.text("not found", 404);
  const rel = String(row.path);
  if (!isSafeRel(rel)) return c.text("not found", 404);
  const ref = { scope: "archive" as const, refId: id, kind: "extract" as const };
  const rc = await Rclone.fromSettings();
  const candidates: string[] = [];
  const category = categoryForRow(row);
  if (category) {
    const spec = parseAppDir((await getSetting(app_dir_setting_key, "")) ?? "");
    if (spec) candidates.push(categoryPath(spec, category, rel));
  }
  candidates.push(`${rc.root}/${rel}`);
  let srcPath = candidates[0]!;
  let stat: { size: number; modTime?: string } | null = null;
  for (const candidate of candidates) {
    try {
      const found = await rc.statFileFull(candidate);
      if (found) {
        srcPath = candidate;
        stat = found;
        break;
      }
    } catch {
      stat = null;
    }
  }
  const dbSize = Number(row.size);
  const total: number | null = stat
    ? stat.size
    : Number.isFinite(dbSize) && dbSize >= 0
      ? dbSize
      : null;
  const mtime = stat?.modTime ? new Date(stat.modTime) : null;
  const lastModified =
    mtime && !Number.isNaN(mtime.getTime()) ? mtime.toUTCString() : undefined;

  // If-Range is only trusted when it matches the Last-Modified we emit.
  // anything else means "the file may have changed", so serve it fully
  // instead of resuming against bytes that are no longer there.
  let rangeHeader = c.req.header("Range");
  const ifRange = c.req.header("If-Range");
  if (ifRange && (!lastModified || ifRange.trim() !== lastModified)) {
    rangeHeader = undefined;
  }
  const range = total !== null ? parseRange(rangeHeader, total) : null;
  if (total !== null && range === "unsatisfiable") {
    return new Response("Range not satisfiable", {
      status: 416,
      headers: {
        "Content-Range": `bytes */${total}`,
        "Accept-Ranges": "bytes",
        ...(lastModified ? { "Last-Modified": lastModified } : {}),
      },
    });
  }
  const window = range && range !== "unsatisfiable" ? range : null;
  const offset = window ? window.start : 0;
  const count = window ? window.end - window.start + 1 : 0;

  const unregister = tryRegisterDownload(id);
  if (!unregister) {
    return c.text("Another archive download is already in flight", 409);
  }
  let killedByClient = false;
  // Bun keeps an explicit Content-Length only for plain (in-memory) bodies.
  // a pipe-backed stream through Hono is re-framed as chunked. Buffer
  // ordinary archives so downloads resume reliably; huge ones stream, with
  // the range still conveyed by Content-Range.
  const MAX_BUFFERED = 32 * 1024 * 1024;
  const buffer = async (rs: ReadableStream): Promise<Buffer> => {
    const reader = rs.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value as Uint8Array);
    }
    return Buffer.concat(chunks);
  };
  try {
    const { stdout, exited, stderr, command, kill } = await rc.openCatFull(
      srcPath,
      window ? { offset, count } : undefined,
    );
    // Kill the child + unregister when the browser aborts the download.
    c.req.raw.signal.addEventListener("abort", () => {
      killedByClient = true;
      unregister();
      kill();
    });
    void exited.then(async (code) => {
      unregister();
      if (code !== 0 && !killedByClient) {
        const err = (await stderr.catch(() => "")).trim();
        await insertLogLines(ref, [
          ...(err ? err.split("\n") : []),
          `archive download failed (exit ${code}) [$ ${command}]`,
        ]).catch(() => {});
      }
    });
    const base = baseNameOf(srcPath);
    const fallback = base.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/"/g, "_") || "archive";
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(base)}`,
      ...(lastModified ? { "Last-Modified": lastModified } : {}),
    };
    if (total !== null) {
      headers["Accept-Ranges"] = "bytes";
      if (window) {
        headers["Content-Range"] = `bytes ${offset}-${offset + count - 1}/${total}`;
      }
    }
    const sizeWanted = window ? count : (total ?? 0);
    if (total !== null && sizeWanted <= MAX_BUFFERED) {
      headers["Content-Length"] = String(sizeWanted);
      const bytes = await buffer(stdout);
      return new Response(new Uint8Array(bytes), { status: window ? 206 : 200, headers });
    }
    return new Response(stdout, { status: window ? 206 : 200, headers });
  } catch (e) {
    unregister();
    return c.text(`could not start download: ${String(e)}`, 502);
  }
});
