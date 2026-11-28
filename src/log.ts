import { store } from "./db";
import { esc, fmtDisplayTime } from "./ui";

const DASHES = "-".repeat(72);
const DASH_RE = /^-{40,}$/;

export type LogScope = "run" | "archive";
export type LogKind = "main" | "errors" | "extract";

export const LOG_TAIL_LIMIT = 300;

export const LOG_EXPORT_LIMIT = 50_000;

// HTML fragments render one element per entry, so they stay far below the
// plain-text export cap. A full log is always one download away.
export const LOG_FRAGMENT_LIMIT = 2_000;

// Retention keeps a bounded history and removes at most one batch per boot.
export const LOG_RETENTION_LIMIT = 100_000;
export const LOG_PRUNE_BATCH = 5_000;

/** Neutral delimiter written into archive logs before each command's output. */
export const COMMAND_SEPARATOR = "---";

export const STAGE_RE = /^\$ \[([^\]]+)\] /;

export function commandMarker(command: string, stage = ""): string[] {
  return [COMMAND_SEPARATOR, `$ ${stage ? `[${stage}] ` : ""}${command}`];
}

export function stageOf(line: string): string {
  return line.match(STAGE_RE)?.[1] ?? "";
}

export interface LogRef {
  scope: LogScope;
  refId: number;
  kind: LogKind;
}

interface LogRow {
  ts: string;
  level: string | null;
  line: string;
}

function formatRow(row: LogRow): string {
  return `${row.ts}${row.level ? ` ${row.level}` : ""} ${row.line}`.trimEnd();
}

function fmtTime(ts: string): string {
  // Log lines are stored in UTC; show them in the display timezone (APP_TZ,
  // defaulting to the host zone). Downloads keep the raw ISO value.
  return fmtDisplayTime(ts);
}

export interface RenderedEntry {
  html: string;
}

// Detail ids must be unique across the initial render and every live poll
// (each render restarts its local counter), so use one process-wide counter.
let detailIdSeq = 0;

// Raw command output has no level or timestamp; show it in the same compact
// rows as other continuation lines instead of a plain-text block.
function renderDetailLine(line: string): string {
  return `<div class="log-entry log-continuation"><span class="log-time"></span><span class="log-msg">${esc(line)}</span></div>`;
}

// A log can end while a command is still writing. Both the folded block and
// that unfinished tail must use the same rows, so only the fold wrapper varies.
function renderDetailBlock(lines: string[], time: string, id?: string): string {
  const content = lines.map(renderDetailLine).join("");
  const body = id
    ? `<details id="${id}" open><summary>Show full output (${lines.length} lines)</summary><div class="log-detail-lines">${content}</div></details>`
    : `<div class="log-detail-lines">${content}</div>`;
  return `<div class="log-entry log-detail"><span class="log-time">${esc(time)}</span>${body}</div>`;
}

function renderLogEntries(rows: LogRow[]): RenderedEntry[] {
  const entries: RenderedEntry[] = [];
  let inDetail = false;
  let detailLines: string[] = [];

  for (const row of rows) {
    const time = fmtTime(row.ts);
    const level = row.level || "";
    const line = row.line;

    if (DASH_RE.test(line)) {
      if (!inDetail) {
        inDetail = true;
        detailLines = [];
      } else {
        const id = `log-det-${detailIdSeq++}`;
        entries.push({ html: renderDetailBlock(detailLines, time, id) });
        inDetail = false;
        detailLines = [];
      }
      continue;
    }

    if (inDetail) {
      detailLines.push(line);
      continue;
    }

    const isCmd = line.startsWith("$ ");
    const stage = isCmd ? stageOf(line) : "";
    // Imported levels are arbitrary strings; the class wants a bare slug.
    const lvl = /^[a-z0-9-]+$/.test(level.toLowerCase())
      ? level.toLowerCase()
      : "info";
    const cls = isCmd
      ? `log-entry log-cmd${stage ? " log-cmd-stage" : ""}`
      : `log-entry log-${lvl}`;
    const chip = level
      ? `<span class="log-chip log-chip-${lvl}">${esc(level)}</span>`
      : "";
    const stageChip = stage
      ? `<span class="log-stage">${esc(stage)}</span>`
      : "";

    const isContinuation = !level && !isCmd && entries.length > 0;
    if (isContinuation) {
      entries.push({ html: renderDetailLine(line) });
      continue;
    }

    entries.push({
      html: `<div class="${cls}"><span class="log-time">${esc(time)}</span>${chip}${stageChip}<span class="log-msg">${esc(line)}</span></div>`,
    });
  }

  if (inDetail && detailLines.length > 0) {
    entries.push({ html: renderDetailBlock(detailLines, "") });
  }

  return entries;
}

// Every log insert shares this chain, whether it comes from a Logger or from
// insertLogLines. A Postgres pool can commit a later transaction before an
// earlier single INSERT, so two independent chains assign ids out of call
// order and an `id > after` poll permanently skips the late line.
let writeChain: Promise<void> = Promise.resolve();
const pendingWrites = new Set<Promise<void>>();

function serializeWrite(task: () => Promise<void>): Promise<void> {
  const result = writeChain.then(task);
  // One failure must not stall every write that follows it.
  writeChain = result.then(
    () => undefined,
    () => undefined,
  );
  pendingWrites.add(result);
  void result.then(
    () => pendingWrites.delete(result),
    () => pendingWrites.delete(result),
  );
  return result;
}

export class Logger {
  constructor(private ref: LogRef) {}

  info(msg: string): void {
    this.write("INFO", msg);
  }

  warn(msg: string): void {
    this.write("WARN", msg);
  }

  error(msg: string, detail?: string): void {
    if (detail === undefined) {
      this.write("ERROR", msg);
      return;
    }
    // Detail blocks are rows, not one embedded-newline string: the folder
    // (renderLogEntries) needs each dash line of its own to collapse.
    this.write("ERROR", msg);
    this.write(null, DASHES);
    for (const l of detail.split(/\r?\n/)) this.write(null, l);
    this.write(null, DASHES);
  }

  flush(): Promise<void> {
    return writeChain;
  }

  static async flushAll(): Promise<void> {
    await Promise.allSettled([...pendingWrites]);
  }

  private write(level: string | null, line: string): void {
    const ts = new Date().toISOString();
    void serializeWrite(async () => {
      try {
        await store.run(
          "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES(?, ?, ?, ?, ?, ?)",
          [this.ref.scope, this.ref.refId, this.ref.kind, ts, level, line],
        );
      } catch (e) {
        console.error("log write failed:", String(e));
      }
    });
  }
}

export async function tailRendered(
  ref: LogRef,
  limit = 200,
  afterId = 0,
): Promise<{ entries: RenderedEntry[]; lastId: number }> {
  type Row = LogRow & { id: number | string };
  let rows: Row[];
  if (afterId > 0) {
    rows = await store.query<Row>(
      "SELECT id, ts, level, line FROM log_lines WHERE scope=? AND ref_id=? AND kind=? AND id > ? ORDER BY id ASC LIMIT ?",
      [ref.scope, ref.refId, ref.kind, afterId, limit],
    );
  } else {
    rows = await store.query<Row>(
      "SELECT id, ts, level, line FROM log_lines WHERE scope=? AND ref_id=? AND kind=? ORDER BY id DESC LIMIT ?",
      [ref.scope, ref.refId, ref.kind, limit],
    );
    rows.reverse();
  }
  const lastId = rows.length ? Number(rows[rows.length - 1].id) : afterId || 0;
  return { entries: renderLogEntries(rows), lastId };
}

/** Insert log lines in one transaction. Raw output only: no app wording. */
export async function insertLogLines(
  ref: LogRef,
  lines: string[],
): Promise<void> {
  if (lines.length === 0) return;
  const ts = new Date().toISOString();
  await serializeWrite(async () => {
    await store.transaction(async (tx) => {
      for (const line of lines) {
        await tx.run(
          "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES(?, ?, ?, ?, ?, ?)",
          [ref.scope, ref.refId, ref.kind, ts, null, line],
        );
      }
    });
  });
}

export interface LogExport {
  lines: string[];
  truncated: boolean;
}

/**
 * Take the newest rows, then reverse them back into chronological order. The
 * extra row fetched past the cap is what tells us older lines were dropped.
 */
export async function readAllExport(ref: LogRef): Promise<LogExport> {
  const rows = await store.query<LogRow>(
    "SELECT ts, level, line FROM log_lines WHERE scope=? AND ref_id=? AND kind=? ORDER BY id DESC LIMIT ?",
    [ref.scope, ref.refId, ref.kind, LOG_EXPORT_LIMIT + 1],
  );
  const truncated = rows.length > LOG_EXPORT_LIMIT;
  if (truncated) rows.length = LOG_EXPORT_LIMIT;
  rows.reverse();
  return { lines: rows.map(formatRow), truncated };
}

export async function readAll(ref: LogRef): Promise<string[]> {
  return (await readAllExport(ref)).lines;
}

export interface PruneOptions {
  keep?: number;
  batch?: number;
  activeRunIds?: number[];
}

/** Drop the oldest log lines in one bounded batch, never touching a live run. */
export async function pruneOldLogs(options: PruneOptions = {}): Promise<number> {
  const keep = options.keep ?? LOG_RETENTION_LIMIT;
  const batch = options.batch ?? LOG_PRUNE_BATCH;
  if (!Number.isFinite(keep) || keep <= 0 || !Number.isFinite(batch) || batch <= 0) {
    return 0;
  }
  const cutoffRow = await store.get1<{ id: number | string }>(
    "SELECT id FROM log_lines ORDER BY id DESC LIMIT 1 OFFSET ?",
    [Math.floor(keep)],
  );
  if (!cutoffRow) return 0;
  const cutoff = Number(cutoffRow.id);
  const active = (options.activeRunIds ?? [])
    .filter((n) => Number.isFinite(n) && n > 0)
    .map((n) => Math.floor(n));
  const activeSql = active.length
    ? ` AND NOT (scope = 'run' AND ref_id IN (${active.map(() => "?").join(", ")}))` +
      ` AND NOT (scope = 'archive' AND ref_id IN (SELECT id FROM archives WHERE last_run_id IN (${active.map(() => "?").join(", ")})))`
    : "";
  const victims = await store.query<{ id: number | string }>(
    `SELECT id FROM log_lines WHERE id <= ?${activeSql} ORDER BY id ASC LIMIT ?`,
    [cutoff, ...active, ...active, Math.floor(batch)],
  );
  if (victims.length === 0) return 0;
  const ids = victims.map((v) => Number(v.id));
  await store.run(
    `DELETE FROM log_lines WHERE id IN (${ids.map(() => "?").join(", ")})`,
    ids,
  );
  return ids.length;
}
