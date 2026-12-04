import { esc } from "./ui";
import { capNotice, categoryPill, emptyState, logActions, pill, stageBadge } from "./cardui";
import { baseNameOf } from "./domain";
import { categoryForRow } from "./appdir";
import { command_separator, stageOf } from "./log";

export interface ErrorRow {
  id: number | string;
  path: string;
  error_kind: string;
  updated_at: string;
  stage: string;
  status?: string;
  review_state?: string | null;
  review_decision?: string | null;
}

const app_line = /^(?:skipped \(|killed:|recovered:|archive error:|listing failed|command failed with exit|post-extraction listing failed)/;

// The error kind names the phase that failed; use it to find that command's
// output even when a later cleanup command also wrote lines to the log.
const kind_command: Record<string, RegExp> = {
  extract: /\sarchive extract\b/,
  promote: /\smove\b/,
  other: /\smoveto\b/,
};

// Skips are recorded with an error_kind too, but they need no action. Keep
// them out of the failure cards so the Errors page is a work queue.
const info_kinds = new Set([
  "empty",
  "torrent",
  "website",
  "tiny",
  "skip_requested",
]);

function isInformationalKind(kind: string): boolean {
  return info_kinds.has(kind);
}

const kind_class: Record<string, string> = {
  password: "warn",
  empty: "info",
  torrent: "info",
  website: "info",
  tiny: "info",
  skip_requested: "info",
  extract: "err",
  promote: "err",
  other: "err",
  source_missing: "err",
  review_rejected: "err",
  unsafe_path: "err",
  app_dir_not_configured: "err",
  spawn: "err",
  interrupted: "warn",
  killed: "warn",
};

export function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff) || diff < 0) return iso;
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function errorCard(r: ErrorRow, canRevert = false): string {
  const cls = kind_class[r.error_kind] || "err";
  const name = baseNameOf(r.path) || r.path;
  const idAttr = encodeURIComponent(String(r.id));
  const stage = r.stage ? stageBadge(r.stage) : "";
  const actions = logActions({
    id: idAttr,
    name,
    logId: `er-log-${idAttr}`,
    copyHref: `/download/archive/${idAttr}?kind=extract`,
    downloadHref: `/download/archive-file/${idAttr}`,
    copyLabel: "Copy",
    copyTitle: "Copy the full error log",
    copyAria: `Copy error log for ${esc(name)}`,
    downloadLabel: "Download archive",
    downloadAria: `Download archive ${esc(name)}`,
    downloadAttrs: `data-download-archive data-archive-id="${idAttr}"`,
  });
  return `<div class="error-card">
        <div class="error-card-head">
          <span class="error-name" title="${esc(r.path)}">${esc(name)}</span>
          <span class="queue-id">Archive ID #${r.id}</span>
          ${stage}${pill(r.error_kind, cls)}${categoryPill(
            categoryForRow({
              status: r.status ?? "failed",
              error_kind: r.error_kind,
              review_state: r.review_state ?? null,
              review_decision: r.review_decision ?? null,
            }),
          )}
        </div>
        <div class="error-path muted">${esc(r.path)}</div>
        <div class="error-card-foot">
          <span class="muted" title="${esc(r.updated_at)}">${esc(relativeTime(r.updated_at))}</span>
          <span class="error-actions">
            ${canRevert ? `<button class="btn small primary" type="button" hx-post="/archives/${idAttr}/revert" hx-swap="none" title="Move this archive back to its original location" data-confirm="Move this archive back to its original location?|Revert">Revert</button>` : ""}
            ${actions}
          </span>
        </div>
        <div class="pw-log log-viewer" id="er-log-${idAttr}" hidden></div>
      </div>`;
}

export function renderFailureCards(rows: ErrorRow[]): string {
  const failures = rows.filter((r) => !isInformationalKind(r.error_kind));
  const notice = capNotice(rows.length, 500, "archives with errors");
  if (!failures.length) return `${notice}${emptyState("<p>No failed archives.</p>")}`;
  const revertAll = `<div class="revert-bar"><button class="btn small primary" type="button" hx-post="/run/revert-all" hx-swap="none" title="Move all failed archives back to their original locations" data-confirm="Move all failed archives back to their original locations?|Revert all">Revert all</button></div>`;
  return `${notice}${revertAll}<div class="error-grid">${failures.map((row) => errorCard(row, true)).join("")}</div>`;
}

export function renderSkipCards(rows: ErrorRow[]): string {
  const skips = rows.filter((r) => isInformationalKind(r.error_kind));
  return skips.length
    ? `<div class="error-grid">${skips.map((row) => errorCard(row)).join("")}</div>`
    : "";
}

export async function readErrorRows(
  store: { query: <T>(sql: string, params?: unknown[]) => Promise<T[]> },
): Promise<ErrorRow[]> {
  const rows = await store.query<Omit<ErrorRow, "message">>(
    "SELECT id, path, error_kind, updated_at, status, review_state, review_decision FROM archives WHERE error_kind IS NOT NULL AND error_kind <> 'password' ORDER BY updated_at DESC LIMIT 500",
  );
  if (rows.length === 0) return [];
  const ids = rows.map((r) => Number(r.id));
  const placeholders = ids.map(() => "?").join(", ");
  const lines = await store.query<{ ref_id: number; line: string }>(
    `SELECT ref_id, line FROM log_lines WHERE scope='archive' AND kind='extract' AND ref_id IN (${placeholders}) ORDER BY id DESC LIMIT ?`,
    [...ids, ids.length * 60],
  );
  const byId = new Map<number, string[]>();
  for (const entry of lines) {
    if (app_line.test(entry.line) || entry.line === command_separator) continue;
    const id = Number(entry.ref_id);
    const kept = byId.get(id) ?? [];
    kept.push(entry.line);
    byId.set(id, kept);
  }
  return rows.map((r) => {
    const chronological = (byId.get(Number(r.id)) ?? []).reverse();
    const groups: { command: string; output: string[] }[] = [];
    for (const line of chronological) {
      if (line.startsWith("$ ")) groups.push({ command: line, output: [] });
      else if (groups.length > 0) groups[groups.length - 1].output.push(line);
    }
    // Logs written before command markers have no groups; scan the raw tail.
    if (groups.length === 0) {
      return {
        ...r,
        stage: chronological.map(stageOf).filter(Boolean).pop() ?? "",
      };
    }
    const newestFirst = [...groups].reverse();
    const wanted = kind_command[r.error_kind];
    const group =
      (wanted ? newestFirst.find((g) => wanted.test(g.command)) : undefined) ??
      newestFirst.find((g) => g.output.length > 0) ??
      newestFirst[0];
    return {
      ...r,
      stage: stageOf(group.command),
    };
  });
}
