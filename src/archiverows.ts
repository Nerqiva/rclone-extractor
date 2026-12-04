import { store } from "./db";
import { esc } from "./ui";
import { capNotice, categoryPill, emptyState, indeterminateBar, logActions, minibar, partsBadge, pill, retryBadge, statusBadge } from "./cardui";
import { parseArchiveParts } from "./archive";
import { categoryForRow, type Category } from "./appdir";
import { formatBytes } from "./format";
import { baseNameOf } from "./domain";
import { relativeTime } from "./errorrows";
import type { ExtractStats } from "./rclone";

export interface LiveArchiveState {
  phase: string;
  status: string;
  stats: ExtractStats | null;
  attempt: number;
  cooldownUntil: number;
  category?: Category;
}


export interface ArchiveLogRow {
  id: number | string;
  path: string;
  size: number | string;
  status: string;
  error_kind: string | null;
  updated_at: string;
  parts: string;
  review_state?: string | null;
  review_decision?: string | null;
}

export const archive_row_limit = 500;

export async function readArchiveLogRows(runId: number): Promise<ArchiveLogRow[]> {
  return store.query<ArchiveLogRow>(
    "SELECT id, path, size, status, error_kind, updated_at, parts, review_state, review_decision FROM archives WHERE last_run_id = ? ORDER BY updated_at ASC, id ASC LIMIT ?",
    [runId, archive_row_limit],
  );
}

const pill_classes: Record<string, [string, string]> = {
  done: ["ok", "done"],
  failed: ["err", "failed"],
  auto_skipped: ["warn", "auto-skipped"],
  processing: ["warn", "processing"],
  partially_extracted: ["warn", "partially extracted"],
  deleted: ["", "in protected_archives"],
  awaiting_review: ["warn", "awaiting review"],
  queued: ["", "queued"],
};

export function renderArchiveLogRows(
  rows: ArchiveLogRow[],
  jobs?: Map<number, LiveArchiveState>,
): string {
  if (rows.length === 0) return emptyState("<p>No archives processed yet.</p>");
  const cards = rows
    .map((r) => {
      const id = Number(r.id);
      const idAttr = encodeURIComponent(String(id));
      const name = baseNameOf(r.path) || r.path;
      const parts = parseArchiveParts(r.parts).length + 1;
      const [pillCls, basePill] = pill_classes[r.status] ?? ["", r.status];
      const pillMarkup = r.error_kind
        ? pill(r.error_kind, pillCls || "err")
        : pill(basePill, pillCls);
      // A deleted row already says `in protected_archives`; don't double it.
      const statusShowsCategory = r.status === "deleted" && !r.error_kind;
      const live = jobs?.get(id);
      const category =
        live?.category ??
        categoryForRow({
          status: r.status,
          error_kind: r.error_kind,
          review_state: r.review_state ?? null,
          review_decision: r.review_decision ?? null,
        });
      const phase =
        live && live.status === "active" && live.phase
          ? statusBadge(live.phase, "is-running")
          : "";
      const st = live?.stats;
      const bar = st
        ? minibar(name, st.percent)
        : live?.status === "active"
          ? indeterminateBar(name, live.phase || "working")
          : "";
      const actions = logActions({
        id: idAttr,
        name,
        logId: `ar-log-${idAttr}`,
        copyHref: `/download/archive/${idAttr}?kind=extract`,
        downloadHref: `/download/archive/${idAttr}`,
        copyAria: `Copy log for ${name}`,
        downloadAria: `Download log for ${name}`,
      });
      return `<div class="error-card">
        <div class="error-card-head">
          <span class="error-name" title="${esc(r.path)}">${esc(name)}</span>
          <span class="queue-id">Archive ID #${id}</span>
          ${phase}${pillMarkup}${statusShowsCategory ? "" : categoryPill(category)}${partsBadge(parts)}
          ${live ? retryBadge(live.attempt, live.cooldownUntil) : ""}
        </div>
        <div class="error-path muted">${esc(r.path)}</div>
        ${bar}
        <div class="error-card-foot">
          <span class="muted" title="${esc(r.updated_at)}">${esc(relativeTime(r.updated_at))} · ${esc(formatBytes(Number(r.size)))}</span>
          <span class="error-actions">
            ${actions}
          </span>
        </div>
        <div class="pw-log log-viewer" id="ar-log-${idAttr}" hidden></div>
      </div>`;
    })
    .join("");
  return `${capNotice(rows.length, archive_row_limit, "archives of this run")}<div class="error-grid">${cards}</div>`;
}
