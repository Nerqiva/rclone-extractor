import { baseNameOf, dirOfRel } from "./domain";
import { liveRunIds, stale_ms } from "./runs";
import { Logger, insertLogLines } from "./log";
import {
  store,
  getSetting,
  setSetting,
  allSettings,
  listPendingReviews,
  claimReviewDecision,
  markReviewApplied,
  resetReviewApplying,
  setAwaitingReview,
} from "./db";
import {
  Rclone,
  killActiveProcs,
  writeRunConfSnapshot,
  deleteRunConfSnapshot,
  isSpawnFailure,
  type ExtractStats,
  type Outcome,
  type RcloneRef,
} from "./rclone";
import {
  app_dir_setting_key,
  parseAppDir,
  appDirRel,
  isAppDirPath,
  categoryPath,
  categoryForSkip,
  reviewPath,
  type AppDirSpec,
  type Category,
  type SkipCategoryReason,
} from "./appdir";
import { validateStoredExtraFlags } from "./extraflags";
import {
  tmpRootPath,
  tmpRunDir,
  tmpResumeDir,
  tmpResumeStemDir,
  tmpTopSegment,
  resume_ttl_ms,
} from "./tmpdir";
import { loadTmpDirSettings } from "./tmpsweep";
import { isArchiveDownloading } from "./downloads";
import {
  createArchiveStats,
  addArchiveEntry,
  classifyArchive,
  describeArchiveStats,
  stem,
  isSafeRel,
  isRclonexFormat,
  archiveFamily,
  archiveVolumeOf,
  parseArchiveParts,
  namesRelated,
  type SkipReason,
} from "./archive";

// Per-run state for the "first archive per (directory, archive family) gets
// pre-inspection; the rest of a similar series are extracted first" rule.
// `ref` is the first archive's base name in the group (set once its
// inspection produced a verdict); `open` is true when it passed. Created
// fresh each run. Never persisted.
type GroupState = { ref: string | null; open: boolean };

/** Attach each set's companion volumes to the queued first volume. */
async function attachArchiveParts(
  rows: { path: string; size: number }[],
): Promise<void> {
  const partsByKey = new Map<string, { path: string; index: number }[]>();
  for (const row of rows) {
    const vol = archiveVolumeOf(row.path);
    if (!vol || vol.first) continue;
    const list = partsByKey.get(vol.key) ?? [];
    list.push({ path: row.path, index: vol.index });
    partsByKey.set(vol.key, list);
  }
  for (const row of rows) {
    const vol = archiveVolumeOf(row.path);
    if (!vol || !vol.first) continue;
    const parts = (partsByKey.get(vol.key) ?? [])
      .slice()
      .sort((a, b) => a.index - b.index || a.path.localeCompare(b.path))
      .map((p) => p.path);
    await store.run("UPDATE archives SET parts=? WHERE path=?", [
      JSON.stringify(parts),
      row.path,
    ]);
  }
}

export type JobStatus = "queued" | "active" | "done" | "failed" | "skipped";

/** Live state for one archive in the current run. Never persisted. */
export interface JobState {
  id: number;
  rel: string;
  order: number;
  status: JobStatus;
  phase: string;
  command: string;
  stats: ExtractStats | null;
  // Live retry state for the progress panels. Never persisted: a retry is a
  // per-run reaction to an API limit or a network glitch, not archive data.
  attempt: number;
  cooldownUntil: number;
  skipArchive: boolean;
  skipInspection: boolean;
  // Set from the queue panel only. Claiming passes this archive over for the
  // rest of the run; the flag dies with the run, so the DB row stays queued.
  queueSkipped: boolean;
  groupKey: string | null;
  parts: string[];
  finishedAt: string;
}

/**
 * Record the first archive's inspection verdict for its (directory, family)
 * group. Only the first archive to reach a verdict sets the anchor; later
 * archives of the group never move it.
 */
function noteGroupInspection(
  group: GroupState | undefined,
  baseName: string,
  passed: boolean,
): void {
  if (!group || group.ref !== null) return;
  group.ref = baseName;
  group.open = passed;
}

/** A password-archive move accepted while a run is active. */
export type PasswordMoveDirection = "delete" | "restore";
export type DeferredPasswordMove = { id: number; direction: PasswordMoveDirection };

export type PasswordMoveResult =
  | { kind: "moved"; direction: PasswordMoveDirection }
  | { kind: "dropped" }
  | { kind: "rejected"; message: string; level: "ok" | "err" };

export const engineState = {
  running: false,
  // Set synchronously when runEngine starts, before its first await, so the
  // Start response already shows a starting state. Cleared once the guarded
  // region reaches `running`, or on any preflight failure.
  starting: false,
  runId: 0,
  stage: "idle", // idle|listing|queueing|extracting|finished|error
  currentCommand: "",
  total: 0,
  done: 0,
  failed: 0,
  skipped: 0,
  startedAt: "",
  finishedAt: "",
  lastError: "",
  // Short human-readable label for the rclone command/phase currently in
  // flight ("Listing archives", "Extracting", ...). Drives the per-command
  // progress bar and status badge in the dashboard.
  activity: "",
  // Short app-error code for outcome='error' (no_scan_root, listing_failed,
  // ...). Shown on the progress panel after an app-caused failure.
  errorKind: "",
  // Why the user stopped the run ("stopped by user (soft|hard stop)").
  // Persisted at finalization and kept in memory so the panel can show the
  // exact reason until the page reloads (the DB has it permanently).
  interruptReason: "",
  // UI state for the stop button: stopRequested = soft stop asked (current
  // archive finishes first), forceStop = hard stop asked (rclone killed
  // immediately). Set/reset by stopEngine/forceStopEngine and runEngine.
  stopRequested: false,
  forceStop: false,
  // The scan_root this run started with. Shown on the Progress page while
  // the run is active (the stored setting may change mid-run and applies
  // only from the next run).
  currentScanRoot: "",
  // Temporary, per-run skip flags (never persisted to the database). Each is
  // consumed by the archive/stage in flight and does not carry over to the
  // next archive, stage, or run.
  skipListing: false,
  // True while an archive is being processed (set where last_archive is
  // persisted, cleared in the per-archive finally). Lets skip requests tell
  // "between archives" apart from "an archive is in flight".
  archiveInFlight: false,
  // Password-archive Delete/Restore accepted while a run is active. Applied
  // at the next per-archive boundary, discarded on hard stop or app error.
  // Per-run and in-memory only. Never persisted.
  deferredPasswordMoves: [] as DeferredPasswordMove[],
  // One entry per queued archive, in queue order. The single source of truth
  // for live per-job progress; the scalar fields above mirror the primary
  // active job for the controls and the stop path.
  jobs: new Map<number, JobState>(),
  activeIds: new Set<number>(),
  concurrency: 1,
};

/**
 * Validate and perform one password-archive move. Shared by the route and the
 * in-run drain: every check runs at call time, so a deferred move sees current
 * state. No app wording goes to the archive's raw log; callers own the toast
 * and the run-level diagnostic.
 */
export async function performPasswordMove(
  direction: PasswordMoveDirection,
  id: number,
): Promise<PasswordMoveResult> {
  const del = direction === "delete";
  if (!Number.isInteger(id) || id <= 0) {
    return { kind: "rejected", message: "Not found.", level: "err" };
  }
  const row = await store.get1<{
    path: string;
    status: string;
    error_kind: string | null;
    parts: string;
  }>(
    "SELECT path, status, error_kind, parts FROM archives WHERE id = ?",
    [id],
  );
  if (!row || row.error_kind !== "password") {
    return { kind: "rejected", message: "Not a password-protected archive.", level: "err" };
  }
  if (del ? row.status === "deleted" : row.status !== "deleted") {
    return {
      kind: "rejected",
      message: del ? "Already in its category." : "Archive is not in a category.",
      level: "ok",
    };
  }
  const rel = String(row.path);
  const rels = [rel, ...parseArchiveParts(row.parts)];
  if (rels.some((r) => !isSafeRel(r))) {
    return {
      kind: "rejected",
      message: "Stored path is unsafe; refusing to move it.",
      level: "err",
    };
  }
  if (isArchiveDownloading(id)) {
    return {
      kind: "rejected",
      message: "A download of this archive is in progress; wait for it to finish.",
      level: "err",
    };
  }
  const appSpec = parseAppDir((await getSetting(app_dir_setting_key, "")) ?? "");
  if (!appSpec) {
    return { kind: "rejected", message: "rclone_extractor_app_dir is invalid.", level: "err" };
  }
  const ref = { scope: "archive" as const, refId: id, kind: "extract" as const };
  const rc = await Rclone.fromSettings();
  const category = categoryForSkip("password");
  const pairs = rels.map((r) => {
    const inCategory = categoryPath(appSpec, category, r);
    const inRoot = `${rc.root}/${r}`;
    return del ? { src: inRoot, dest: inCategory } : { src: inCategory, dest: inRoot };
  });
  if (!del) {
    const absent = [];
    for (const p of pairs) {
      if ((await rc.existsFullPath(p.src)) === false) absent.push(p);
    }
    if (absent.length === pairs.length) {
      await store.run("DELETE FROM log_lines WHERE scope='archive' AND ref_id = ?", [id]);
      await store.run("DELETE FROM archives WHERE id = ?", [id]);
      return { kind: "dropped" };
    }
    if (absent.length > 0) {
      return {
        kind: "rejected",
        message: "Some parts are no longer in their category; the set cannot be restored as one archive.",
        level: "err",
      };
    }
  }
  const pending: typeof pairs = [];
  for (const p of pairs) {
    if (await rc.existsFullPath(p.dest)) {
      return {
        kind: "rejected",
        message: del
          ? `The category already contains ${p.dest}. Remove it before deleting.`
          : `A file now exists at ${p.dest}. Remove it before restoring.`,
        level: "err",
      };
    }
    pending.push(p);
  }
  const moved: typeof pairs = [];
  for (const p of pending) {
    const res = await rc.moveToPath(p.src, p.dest, ref);
    if (res.code !== 0) {
      const detail =
        (res.tail || []).slice(-1)[0] ?? res.stderr.trim().split("\n").pop() ?? "unknown error";
      // A set is one archive: never leave only some of its parts moved.
      const rollback = [...moved].reverse();
      let rollbackFailed = false;
      for (const done of rollback) {
        const back = await rc.moveToPath(done.dest, done.src, ref);
        if (back.code !== 0) rollbackFailed = true;
      }
      return {
        kind: "rejected",
        message: `${del ? "Move to category" : "Restore"} failed (exit ${res.code}) for ${p.dest}: ${detail}${rollbackFailed ? "; some parts could not be rolled back" : "; all moved parts were rolled back"}`,
        level: "err",
      };
    }
    moved.push(p);
  }
  if (del) {
    await store.run("UPDATE archives SET status='deleted', updated_at=? WHERE id=?", [
      new Date().toISOString(),
      id,
    ]);
  } else {
    await store.run(
      "UPDATE archives SET status='queued', error_kind=NULL, updated_at=? WHERE id=?",
      [new Date().toISOString(), id],
    );
  }
  return { kind: "moved", direction };
}

/** Queue a move while a run is active. At most one pending move per archive. */
export function queuePasswordMove(direction: PasswordMoveDirection, id: number): boolean {
  if (engineState.deferredPasswordMoves.some((m) => m.id === id)) return false;
  engineState.deferredPasswordMoves.push({ id, direction });
  return true;
}

/** Drop every pending move and leave a short note in the run log. */
function discardDeferredPasswordMoves(reason: string): number {
  const n = engineState.deferredPasswordMoves.length;
  if (n === 0) return 0;
  engineState.deferredPasswordMoves = [];
  void insertLogLines(
    { scope: "run", refId: engineState.runId, kind: "main" },
    [`discarded ${n} queued password move(s) (${reason})`],
  ).catch(() => {});
  return n;
}

/** Apply all pending password moves. Safe to call at every archive boundary. */
export async function drainDeferredPasswordMoves(): Promise<void> {
  if (engineState.forceStop) return; // a hard stop discards the queue instead
  const pending = engineState.deferredPasswordMoves;
  if (pending.length === 0) return;
  engineState.deferredPasswordMoves = [];
  for (const item of pending) {
    try {
      const result = await performPasswordMove(item.direction, item.id);
      if (result.kind === "rejected") {
        await insertLogLines(
          { scope: "run", refId: engineState.runId, kind: "errors" },
          [`queued password move id=${item.id} (${item.direction}) rejected: ${result.message}`],
        ).catch(() => {});
      }
    } catch (e) {
      await insertLogLines(
        { scope: "run", refId: engineState.runId, kind: "errors" },
        [`queued password move id=${item.id} (${item.direction}) failed: ${String(e)}`],
      ).catch(() => {});
    }
  }
}

function requestCancel(): void {
  engineState.stopRequested = true;
  void setSetting("cancel", "1").catch((e) =>
    console.warn("could not persist cancel flag:", String(e)),
  );
}

// Soft stop: finish the current archive, then stop.
export function stopEngine(): void {
  if (!engineState.running && !engineState.starting) return;
  requestCancel();
}

/** Hard stop: kill the in-flight rclone process immediately. */
export function forceStopEngine(): void {
  if (!engineState.running && !engineState.starting) return;
  requestCancel();
  engineState.forceStop = true;
  discardDeferredPasswordMoves("hard stop");
  killActiveProcs();
}

/**
 * Stage/archive skips. Temporary and in-memory only. Never persisted to the
 * database, and consumed by the target archive at most once. Each request
 * kills only that job's binary (listing is serial and uses the global kill).
 * An omitted id targets the first active job, which keeps the original
 * single-archive API and its callers working unchanged.
 */
export function requestSkipListing(): boolean {
  // Allowed for the whole listing stage. If the request lands before the
  // listing binary starts (e.g. during the temp purge), the listing never
  // runs and the engine proceeds straight to the stored queue. The button
  // on the Progress page only appears while the binary is in flight, so
  // this relaxes the API guard. The UI behavior is unchanged.
  if (!engineState.running || engineState.stage !== "listing") {
    return false;
  }
  engineState.skipListing = true;
  killActiveProcs();
  return true;
}

function activeJobForSkip(id?: number): JobState | undefined {
  if (id !== undefined) {
    const job = engineState.jobs.get(id);
    return job?.status === "active" ? job : undefined;
  }
  for (const job of engineState.jobs.values()) {
    if (job.status === "active") return job;
  }
  return undefined;
}

export function requestSkipInspection(id?: number): boolean {
  if (!engineState.running || engineState.stage !== "extracting") return false;
  const job = activeJobForSkip(id);
  if (!job || job.phase !== "Inspecting archive") return false;
  job.skipInspection = true;
  killActiveProcs(job.id);
  return true;
}

const no_skip_phases = ["Moving to category"];

export function requestSkipArchive(id?: number): boolean {
  if (!engineState.running || engineState.stage !== "extracting") return false;
  const job = activeJobForSkip(id);
  if (!job || no_skip_phases.includes(job.phase)) return false;
  job.skipArchive = true;
  killActiveProcs(job.id);
  return true;
}

/** Toggle a queued archive from the queue panel. Never persisted. */
export function setQueuedSkip(id: number, skipped: boolean): boolean {
  const job = engineState.jobs.get(id);
  if (!job || job.status !== "queued") return false;
  job.queueSkipped = skipped;
  return true;
}

/**
 * Sentinel unwinding an archive the user asked to skip (re-queued, not
 * failed), or one whose in-flight binary was killed by a hard stop (same
 * re-queue). The per-archive catch turns it back into a queued row.
 */
class ArchiveSkipRequested extends Error {
  constructor() {
    super("archive aborted (skip or hard stop)");
    this.name = "ArchiveSkipRequested";
  }
}

function throwIfSkipArchive(job: JobState): void {
  if (engineState.forceStop || (job.skipArchive && !no_skip_phases.includes(job.phase))) {
    throw new ArchiveSkipRequested();
  }
}

function now(): string {
  return new Date().toISOString();
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

type CategoryMove = Outcome & { sourceMissing: boolean };

async function moveRelsToCategory(
  rc: Rclone,
  spec: AppDirSpec,
  category: Category,
  rels: string[],
  ref: RcloneRef,
  onStats?: (stats: ExtractStats) => void,
): Promise<CategoryMove> {
  for (const rel of rels) {
    if (!isSafeRel(rel)) {
      return {
        code: 1,
        tail: [],
        stderr: `unsafe archive path refused: ${JSON.stringify(rel)}`,
        command: "",
        sourceMissing: false,
      };
    }
    if ((await rc.existsPath(rel)) === false) {
      return {
        code: 4,
        tail: [],
        stderr: `source missing: ${rel}`,
        command: "",
        sourceMissing: true,
      };
    }
  }
  const moved = await rc.moveToCategory(rels, spec, category, ref, onStats);
  return { ...moved, sourceMissing: moved.code === 3 || moved.code === 4 };
}

export async function applyPendingReviewDecisions(): Promise<number> {
  const rows = await listPendingReviews();
  if (rows.length === 0) return 0;
  const appSpec = parseAppDir((await getSetting(app_dir_setting_key, "")) ?? "");
  if (!appSpec) return 0;
  let rc: Rclone;
  try {
    rc = await Rclone.fromSettings();
  } catch {
    return 0;
  }
  let applied = 0;
  for (const row of rows) {
    if (!(await claimReviewDecision(row.id))) continue;
    const ref: RcloneRef = { scope: "archive", refId: row.id, kind: "extract" };
    try {
      const rel = String(row.path);
      if (!isSafeRel(rel)) {
        await markReviewApplied(row.id, "failed", "unsafe_path");
        applied++;
        continue;
      }
      const rels = [rel, ...parseArchiveParts(row.parts)];
      if (row.review_decision === "accept") {
        const dataPath = String(row.review_data_path ?? "");
        if (dataPath && (await rc.existsFullPath(dataPath)) === true) {
          const appRel = appDirRel(appSpec, (await getSetting("scan_root", "")) ?? "");
          const top = appRel ? appRel.split("/")[0] : null;
          const promoted = await rc.promote(rel, dataPath, ref, top);
          if (promoted.code !== 0) {
            await markReviewApplied(row.id, "failed", "promote");
            applied++;
            continue;
          }
        }
        const moved = await moveRelsToCategory(
          rc,
          appSpec,
          "partial_extraction",
          rels,
          ref,
        );
        if (moved.sourceMissing) {
          await markReviewApplied(row.id, "failed", "source_missing");
        } else if (moved.code !== 0) {
          await markReviewApplied(row.id, "failed", "other");
        } else {
          await markReviewApplied(row.id, "done", null);
        }
      } else {
        const dataPath = String(row.review_data_path ?? "");
        if (dataPath) await rc.purge(dataPath, ref);
        const moved = await moveRelsToCategory(
          rc,
          appSpec,
          "failed_archives/corrupted_archives",
          rels,
          ref,
        );
        if (moved.sourceMissing) {
          await markReviewApplied(row.id, "failed", "source_missing");
        } else {
          await markReviewApplied(row.id, "failed", "review_rejected");
        }
      }
      applied++;
    } catch {
      await store
        .run(
          "UPDATE archives SET review_state='pending' WHERE id=? AND review_state='applying'",
          [row.id],
        )
        .catch(() => {});
    }
  }
  return applied;
}

/** Mirror the active job's phase and command into the scalar controls view. */
function refreshPrimaryMirror(): void {
  const job = activeJobForSkip();
  engineState.currentCommand = job?.command ?? "";
  engineState.activity = job?.phase ?? "";
  engineState.archiveInFlight = engineState.activeIds.size > 0;
}

/** Set a job's phase; the scalar fields mirror it only when it is primary. */
function setActivity(label: string, job?: JobState | null): void {
  if (job) {
    job.phase = label;
    job.stats = null;
  }
  const primary = activeJobForSkip();
  if (!job || !primary || primary === job) {
    engineState.activity = label;
  }
}

// Narrow match for "the archive needs a password": rclonex's encryptionHint,
// rardecode's errors, and the generic encrypted-archive phrase. Anything
// else (e.g. an ISO flagged "use --archive-password") is NOT a password
// problem and must not be parked as skipped(password).
const password_error =
  /password required|incorrect password|wrong password|archive is encrypted/i;

function clampQueueMax(raw: string | undefined): number {
  const n = Math.floor(Number(raw ?? "500"));
  if (!Number.isFinite(n) || n <= 0) return 500;
  return Math.min(n, 100_000);
}

/** Upper bound on simultaneous extraction workers; shared by form and engine. */
export const max_concurrency = 8;

/** Strict parse for the config form. Null means "reject, do not silently clamp". */
export function parseConcurrency(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1 || n > max_concurrency) return null;
  return n;
}

/** Retry cooldown in whole seconds (0..86400), or null when invalid. */
export function parseCooldownSeconds(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n > 86400) return null;
  return n;
}

export const max_retries = 3;
export type RetryPolicy = { baseMs: number; maxRetries: typeof max_retries };

/** Cooldowns for retries 1, 2 and 3: base, twice base, four times base. */
export function retryDelays(baseMs: number): readonly [number, number, number] {
  return [baseMs, baseMs * 2, baseMs * 4];
}

type RetryOptions<T> = {
  label: string;
  log: (line: string) => void;
  retryable?: (outcome: T) => boolean;
};

/** Sleep in short slices so a skip or hard stop aborts the wait promptly. */
async function waitCooldown(job: JobState, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (true) {
    // The job flag (and a hard stop) aborts the wait; a soft stop does not.
    throwIfSkipArchive(job);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
}

/**
 * Run one command up to maxRetries+1 times. Successes, skips and explicitly
 * non-retryable failures return on the first try; only failed outcomes wait
 * and re-invoke the same command. A spawn failure is terminal: a binary that
 * could not start will not start after a cooldown.
 */
async function withRetries<T extends Outcome>(
  job: JobState,
  policy: RetryPolicy,
  invoke: () => Promise<T>,
  opts: RetryOptions<T>,
): Promise<T> {
  const delays = retryDelays(policy.baseMs);
  for (let attempt = 0; ; attempt++) {
    let outcome: T;
    job.attempt = attempt + 1;
    job.cooldownUntil = 0;
    try {
      outcome = await invoke();
    } catch (e) {
      if (
        e instanceof ArchiveSkipRequested ||
        isSpawnFailure(e) ||
        attempt >= policy.maxRetries
      ) {
        throw e;
      }
      const ms = delays[attempt];
      opts.log(`retry ${attempt + 1}/${policy.maxRetries} after ${ms / 1000}s: ${opts.label}`);
      job.cooldownUntil = Date.now() + ms;
      await waitCooldown(job, ms);
      throwIfSkipArchive(job);
      continue;
    }
    if (outcome.code === 0 || (opts.retryable && !opts.retryable(outcome))) {
      return outcome;
    }
    if (attempt >= policy.maxRetries) return outcome;
    const ms = delays[attempt];
    opts.log(`retry ${attempt + 1}/${policy.maxRetries} after ${ms / 1000}s: ${opts.label}`);
    job.cooldownUntil = Date.now() + ms;
    await waitCooldown(job, ms);
    throwIfSkipArchive(job);
  }
}

function clampConcurrency(raw: string | undefined): number {
  return parseConcurrency(raw ?? "1") ?? 1;
}

// Archive sizes are stored as bytes ("0" = no limit). Invalid values are
// treated as "no limit" rather than silently capping at some minimum.
function clampArchiveSize(raw: string | undefined): number {
  const n = Math.floor(Number(raw ?? "0"));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

// Reading the cancel flag once per listed line would put a database round
// trip on the hot path (and, on Postgres, a pool checkout). Poll at most
// twice a second; a stop therefore takes effect within ~500ms.
const cancel_cache_ms = 500;
let cancelCache = { at: 0, value: "0" };

function resetCancelCache(): void {
  cancelCache = { at: 0, value: "0" };
}

// Run heartbeat. recoverStale only reclaims runs whose heartbeat is older
// than its staleness threshold, so a second instance never closes a live
// peer's run. Throttled: one write per 30 s is plenty.
const touch_throttle_ms = 30_000;
let lastTouchAt = 0;

async function touchRun(runId: number): Promise<void> {
  const nowMs = Date.now();
  if (nowMs - lastTouchAt < touch_throttle_ms) return;
  lastTouchAt = nowMs;
  try {
    await store.run("UPDATE runs SET last_touch_at = ? WHERE id = ?", [
      new Date(nowMs).toISOString(),
      runId,
    ]);
  } catch {
    // heartbeat is auxiliary; never fail an archive over it
  }
}

/** Per-job onStats closure: updates that job's bar and the run heartbeat. */
function statsTracker(runId: number, job: JobState) {
  return (stats: ExtractStats) => {
    job.stats = stats;
    void touchRun(runId);
  };
}

/** Tag an archive as processed by this run (Logs page Archives tab). */
async function markRunTouch(archiveId: number, runId: number): Promise<void> {
  try {
    await store.run("UPDATE archives SET last_run_id = ? WHERE id = ?", [runId, archiveId]);
  } catch {
    // tagging is auxiliary; never fail the archive over it
  }
  await touchRun(runId);
}

async function cancelRequestedCached(): Promise<boolean> {
  const nowMs = Date.now();
  if (nowMs - cancelCache.at >= cancel_cache_ms) {
    cancelCache = {
      at: nowMs,
      value: (await getSetting("cancel", "0")) ?? "0",
    };
  }
  return cancelCache.value === "1";
}

async function settleArchiveIfInCategory(
  archiveId: number,
  rels: string[],
  rc: Rclone,
  spec: AppDirSpec,
  category: Category,
  logLine: string,
): Promise<boolean> {
  if (rels.length === 0) return false;
  for (const rel of rels) {
    if (!isSafeRel(rel)) return false;
    try {
      if ((await rc.existsPath(rel)) !== false) return false;
      if ((await rc.existsFullPath(categoryPath(spec, category, rel))) !== true) {
        return false;
      }
    } catch {
      return false;
    }
  }
  await store.run(
    "UPDATE archives SET status='done', error_kind=NULL, updated_at=? WHERE id=?",
    [now(), archiveId],
  );
  await insertLogLines(
    { scope: "archive", refId: archiveId, kind: "extract" },
    [logLine],
  ).catch(() => {});
  return true;
}

async function settleCategoryMovedArchives(ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const ph = ids.map(() => "?").join(", ");
  const rows = await store.query<{
    id: number | string;
    path: string;
    parts: string;
    run_app: string | null;
  }>(
    `SELECT a.id, a.path, a.parts, r.rclone_extractor_app_dir AS run_app
     FROM archives a LEFT JOIN runs r ON r.id = a.last_run_id
     WHERE a.status='extracting' AND a.id IN (${ph})`,
    ids,
  );
  if (rows.length === 0) return 0;
  const fallback = parseAppDir((await getSetting(app_dir_setting_key, "")) ?? "");
  let rc: Rclone;
  try {
    rc = await Rclone.fromSettings();
  } catch {
    return 0;
  }
  let settled = 0;
  for (const row of rows) {
    const spec = parseAppDir(String(row.run_app ?? "")) ?? fallback;
    if (!spec) continue;
    if (
      await settleArchiveIfInCategory(
        Number(row.id),
        [String(row.path), ...parseArchiveParts(row.parts)],
        rc,
        spec,
        "complete_extraction",
        "recovered: archive was already moved to its category; finalized as done",
      )
    ) {
      settled++;
    }
  }
  return settled;
}

// One delayed re-check at most: a crash seconds before a replica boots must
// still be reclaimed once it goes quiet for stale_ms, instead of sitting in
// 'extracting' forever (boot/start recovery only runs at those moments).
let recheckPending = false;

/**
 * Close runs left unfinished by a previous process and settle archives left
 * mid-extraction. With `recoverArchives` (resume on) they go back to the
 * queue; otherwise they are marked failed/killed so they never sit in
 * 'extracting' forever.
 *
 * A killed run is one the host stopped: a run row with no finish time left
 * behind by a process that did not finalize (crash, SIGKILL, OOM, or a
 * signal handler that exits early). `reason` is recorded on the run so the
 * Progress and Logs pages can show why it was killed.
 */
export async function recoverStale(
  recoverArchives = true,
  reason = "previous process exited mid-run (crash or kill)",
  excludeRunId = -1,
  settleCategory = false,
): Promise<number> {
  const cutoffIso = new Date(Date.now() - stale_ms).toISOString();
  const unfinished = await store.query<{
    id: number | string;
    started_at: string | null;
    last_touch_at: string | null;
  }>(
    "SELECT id, started_at, last_touch_at FROM runs WHERE finished_at IS NULL AND id != ?",
    [excludeRunId],
  );
  const staleRunIds: number[] = [];
  let freshPeer = false;
  for (const r of unfinished) {
    // Legacy rows predate the heartbeat; their start time is the best signal.
    const base = r.last_touch_at ?? r.started_at ?? "";
    if (base < cutoffIso) staleRunIds.push(Number(r.id));
    else freshPeer = true;
  }
  const extracting = await store.query<{ id: number | string; last_run_id: number | null }>(
    "SELECT id, last_run_id FROM archives WHERE status='extracting'",
  );
  const staleSet = new Set(staleRunIds);
  const owned = extracting.filter((a) => {
    const rid = Number(a.last_run_id ?? 0);
    if (rid) return staleSet.has(rid);
    // Untagged rows have no owner signal. Reclaim only when nothing is live.
    return !freshPeer;
  });
  const n = owned.length;
  if (owned.length > 0) {
    const ownedIds = owned.map((a) => Number(a.id));
    const ph = ownedIds.map(() => "?").join(", ");
    if (recoverArchives) {
      if (settleCategory) {
        const settled = await settleCategoryMovedArchives(ownedIds);
        if (settled > 0) {
          console.log(`recoverStale: finalized ${settled} archive(s) already in a category as done`);
        }
      }
      await store.run(
        `UPDATE archives SET status='queued', updated_at=? WHERE status='extracting' AND id IN (${ph})`,
        [now(), ...ownedIds],
      );
    } else {
      // No binary output exists for these; store a webapp diagnostic per
      // archive so the error row's Copy/Download is not an empty 404.
      await store.run(
        `UPDATE archives SET status='failed', error_kind='killed', updated_at=? WHERE status='extracting' AND id IN (${ph})`,
        [now(), ...ownedIds],
      );
      for (const a of owned) {
        await insertLogLines(
          { scope: "archive", refId: Number(a.id), kind: "extract" },
          ["killed: app stopped before extraction finished"],
        ).catch(() => {});
      }
    }
  }
  if (freshPeer && !recheckPending) {
    recheckPending = true;
    const t = setTimeout(() => {
      recheckPending = false;
      void recoverStale(recoverArchives, reason, excludeRunId, settleCategory).catch(() => {});
    }, stale_ms);
    t.unref?.();
  }
  if (staleRunIds.length > 0) {
    const ph = staleRunIds.map(() => "?").join(", ");
    await store.run(
      `UPDATE runs SET finished_at=?, outcome='killed', interrupted=1, interrupted_reason=?, error_kind='killed' WHERE finished_at IS NULL AND id IN (${ph})`,
      [now(), reason, ...staleRunIds],
    );
    for (const id of staleRunIds) {
      await insertLogLines(
        { scope: "run", refId: id, kind: "main" },
        [`[killed] ${reason}`],
      ).catch(() => {});
      await insertLogLines(
        { scope: "run", refId: id, kind: "errors" },
        [`[killed] ${reason}`],
      ).catch(() => {});
    }
  }
  return n;
}

/**
 * Shutdown path for this process's in-flight run. Point its heartbeat at the
 * epoch so recoverStale treats our own run as stale instead of a live peer,
 * then close it as killed and settle its archives. Boot checks are untouched.
 */
export async function finalizeCurrentRun(reason: string): Promise<number> {
  await store.run(
    "UPDATE runs SET last_touch_at=? WHERE id=? AND finished_at IS NULL",
    [new Date(0).toISOString(), engineState.runId],
  );
  const resume = (await getSetting("resume", "1")) === "1";
  return recoverStale(resume, reason, -1, true);
}

export async function runEngine(): Promise<void> {
  if (engineState.running || engineState.starting) return;
  // Set before the first await so the Start response already shows a starting
  // state; cleared when the guarded region reaches `running` or on failure.
  engineState.starting = true;
  try {
    await runEngineBody();
  } catch (e) {
    // A throw in preflight skips the guarded region's finally.
    engineState.starting = false;
    throw e;
  }
}

async function runEngineBody(): Promise<void> {
  engineState.lastError = "";
  engineState.runId = 0;
  engineState.currentCommand = "";
  engineState.total = 0;
  engineState.done = 0;
  engineState.failed = 0;
  engineState.skipped = 0;
  engineState.startedAt = "";
  engineState.finishedAt = "";
  engineState.activity = "";
  engineState.stopRequested = false;
  engineState.forceStop = false;
  engineState.errorKind = "";
  engineState.interruptReason = "";
  engineState.skipListing = false;
  engineState.archiveInFlight = false;
  engineState.deferredPasswordMoves = [];
  engineState.currentScanRoot = "";
  engineState.jobs = new Map();
  engineState.activeIds = new Set();
  engineState.concurrency = 1;

  // One settings read at run start. Everything the engine consumes is pinned
  // to this snapshot; a config edit during the run applies from the next run.
  const cfg = await allSettings();
  const scanRoot = cfg["scan_root"] ?? "";
  engineState.currentScanRoot = scanRoot;
  const appRaw = cfg[app_dir_setting_key] ?? "";
  const appSpec = parseAppDir(appRaw);
  const tmpSettings = await loadTmpDirSettings(appSpec ?? undefined, cfg);
  const tmpSpec = tmpSettings?.spec ?? null;

  let runRowId = 0;
  let tmpRoot = "";
  let logger: Logger | null = null;
  let errorLog: Logger | null = null;
  let errorKind = "engine_error";
  // Per-run private rclone.conf snapshot, created once the run is underway
  // (its content is resolved from the stored/env conf at that moment) and
  // deleted in the finally block. Null when nothing is configured or the
  // write fails. The run then uses the shared working copy, as before.
  let runConf: string | null = null;

  const fail = (msg: string, detail?: string) => {
    const command = engineState.currentCommand;
    const body = detail && command && !detail.includes(command)
      ? `$ ${command}\n${detail}`
      : detail ?? (command ? `$ ${command}` : undefined);
    logger?.error(msg, body);
    errorLog?.error(msg, body);
  };
  const warn = (msg: string) => {
    logger?.warn(msg);
    errorLog?.warn(msg);
  };

  // App errors, before or after the run row exists, close the run with
  // outcome='error' and a short error code, and leave log lines behind, so
  // they never masquerade as a finish or a host kill.
  const abortWithError = async (code: string, msg: string) => {
    discardDeferredPasswordMoves(code);
    errorKind = code;
    engineState.errorKind = code;
    engineState.stage = "error";
    engineState.lastError = msg;
    engineState.finishedAt = now();
    fail(`engine error code=${code}: ${msg}`);
    if (runRowId) {
      await store
        .run(
          "UPDATE runs SET finished_at=?, outcome='error', error_kind=?, interrupted=0, interrupted_reason=? WHERE id=?",
          [engineState.finishedAt, code, msg, runRowId],
        )
        .catch((e) =>
          console.error("could not finalize errored run:", String(e)),
        );
    }
    await logger?.flush();
    await errorLog?.flush();
    engineState.starting = false;
    engineState.running = false;
  };

  // Remove only this run's temp tree at run end. Never the shared temp root,
  // which may hold another run's data. Called on every outcome, including an
  // app error, so a failed or stopped run does not leave extracted data behind.
  let runTmpPurged = false;
  const purgeRunTempDir = async (rc?: Rclone): Promise<void> => {
    if (runTmpPurged || !runRowId || !tmpRoot) return;
    runTmpPurged = true;
    const tmpRootNorm = tmpRoot.replace(/\/+$/, "");
    const runDir = tmpRunDir(tmpRootNorm, runRowId);
    const tmpRootIsSafe =
      tmpRootNorm.length > 1 &&
      tmpRootNorm !== "/" &&
      !tmpRootNorm.endsWith(":") &&
      !/^[A-Za-z]:[\\/]?$/.test(tmpRootNorm) &&
      runDir === tmpRunDir(tmpRootNorm, runRowId);
    if (!tmpRootIsSafe) {
      logger?.info(`left ${runDir} in place (temp root not safe to purge)`);
      return;
    }
    try {
      const runner =
        rc ??
        (await Rclone.fromSettings(logger ?? undefined, runConf ? { confPath: runConf } : {}));
      const purged = await runner.purge(runDir);
      if (purged.code === 0) {
        logger?.info(`purged ${runDir}`);
      } else {
        logger?.info(`left ${runDir} in place (${purged.stderr.trim() || "purge failed"})`);
      }
    } catch (e) {
      logger?.info(`left ${runDir} in place (${String(e)})`);
    }
  };

  const startedAt = now();
  try {
    runRowId = await store.insertReturningId(
      "INSERT INTO runs(started_at, total, rclone_extractor_app_dir) VALUES(?, 0, ?)",
      [startedAt, appSpec?.value ?? ""],
    );
  } catch (e) {
    // The database is unreachable; nothing can be persisted. Surface
    // in-memory only.
    console.error("could not create run row:", String(e));
    engineState.stage = "error";
    engineState.lastError = String(e);
    engineState.finishedAt = now();
    engineState.starting = false;
    engineState.running = false;
    return;
  }
  await setSetting("last_run_id", String(runRowId));
  logger = new Logger({ scope: "run", refId: runRowId, kind: "main" });
  errorLog = new Logger({ scope: "run", refId: runRowId, kind: "errors" });
  logger.info(`run ${runRowId} started`);
  engineState.runId = runRowId;
  engineState.startedAt = startedAt;
  await touchRun(runRowId);

  if (!scanRoot) {
    await abortWithError("no_scan_root", "scan_root not set");
    return;
  }
  if (!appSpec) {
    await abortWithError(
      "app_dir_not_configured",
      `rclone_extractor_app_dir is missing or invalid: ${appRaw}`,
    );
    return;
  }
  if (!tmpSpec) {
    await abortWithError(
      "invalid_tmp_dir",
      `tmp_dir is invalid: ${tmpSettings?.raw ?? "?"}`,
    );
    return;
  }
  // Backstop for flags that bypassed the config form (old backup, DB edit):
  // fail once with the setting name instead of failing every archive.
  const flagProblems = await validateStoredExtraFlags(await allSettings());
  if (flagProblems.length) {
    await abortWithError("invalid_extra_flags", flagProblems.join("; "));
    return;
  }

  await setSetting("cancel", "0");
  resetCancelCache();

  try {
    // Only the guarded region owns the running flag; a throw in the preflight
    // above must not leave later starts blocked. The finally clears it.
    engineState.starting = false;
    engineState.running = true;
    const resumeEnabled = (cfg["resume"] ?? "1") === "1";
    const recovered = await recoverStale(resumeEnabled, undefined, runRowId, true);
    if (recovered > 0) {
      console.log(
        resumeEnabled
          ? `resumed ${recovered} stale archive(s)`
          : `marked ${recovered} killed archive(s) as failed`,
      );
    }
    await resetReviewApplying();
    await applyPendingReviewDecisions();

    engineState.stage = "listing";
    logger.info(`scan_root=${scanRoot}`);

    // Isolated rclone.conf for this run: a per-run private snapshot, so
    // config edits made while this run is active (which sync the shared
    // working copy for on-demand calls) cannot leak into it. Deleted in the
    // finally block when the run ends.
    runConf = await writeRunConfSnapshot(runRowId);
    if (runConf) {
      logger.info(`rclone.conf snapshot: this run is pinned to a private copy`);
    } else {
      logger.info(`rclone.conf snapshot: none (no stored/env conf). Using the shared working copy`);
    }
    const rc = await Rclone.fromSettings(logger, runConf ? { confPath: runConf } : {});
    // Persist every command dispatch so a crash/kill leaves the in-flight
    // command behind for the Progress page. Fire-and-forget: a command must
    // never wait on (or fail because of) this bookkeeping write.
    const persistCommand = (command: string, job?: JobState) => {
      if (job) job.command = command;
      if (!job || activeJobForSkip() === job) engineState.currentCommand = command;
      void store
        .run("UPDATE runs SET last_command=? WHERE id=?", [command, runRowId])
        .catch(() => {});
    };
    rc.onCommand = persistCommand;

    // Absolute when tmp_dir is a remote/local path; inside root otherwise.
    tmpRoot = tmpRootPath(scanRoot, tmpSpec);
    const tmpTop = tmpTopSegment(tmpSpec);
    // tmpSettings is non-null here: an invalid tmp_dir already aborted above.
    setActivity("Purging stale temp");
    try {
      const res = await rc.purgeStaleTemp(tmpRoot, await liveRunIds());
      if (res.purged.length) {
        const verb = "purged";
        logger.info(
          `${verb} ${res.purged.length} stale temp dir(s): ${res.purged.join(", ")}`,
        );
      }
      if (res.failed.length) {
        logger.warn(`could not purge temp dir(s): ${res.failed.join(", ")}`);
      }
      if (res.skipped.length) {
        logger.info(`kept non-app temp entries: ${res.skipped.join(", ")}`);
      }
    } catch (e) {
      logger.warn(`temp sweep failed: ${e}`);
    } finally {
      setActivity("");
    }

    // Resume data is keyed by archive, not by run, so a later run can finish
    // an archive that only partly extracted. Drop data for archives that are
    // terminal or too old to be worth resuming.
    setActivity("Purging stale resume data");
    try {
      const cutoff = new Date(Date.now() - resume_ttl_ms).toISOString();
      const rows = await store.query<{ id: number | string }>(
        "SELECT id FROM archives WHERE review_state IN ('awaiting_review','pending','applying') OR (status IN ('extracting','queued','failed') AND updated_at >= ?)",
        [cutoff],
      );
      const keep = new Set(rows.map((r) => Number(r.id)));
      const res = await rc.purgeStaleResume(tmpRoot, keep);
      if (res.purged.length) {
        logger.info(
          `purged ${res.purged.length} stale resume dir(s): ${res.purged.join(", ")}`,
        );
      }
      if (res.failed.length) {
        logger.warn(`could not purge resume dir(s): ${res.failed.join(", ")}`);
      }
    } catch (e) {
      logger.warn(`resume sweep failed: ${e}`);
    } finally {
      setActivity("");
    }

    const queueMax = clampQueueMax(cfg["queue_max"] ?? "500");
    const maxArchiveSize = clampArchiveSize(cfg["max_archive_size"] ?? "0");
    const minArchiveSize = clampArchiveSize(cfg["min_archive_size"] ?? "0");
    const cooldownSeconds =
      parseCooldownSeconds(cfg["retry_cooldown_seconds"] ?? "60") ?? 60;
    const policy: RetryPolicy = { baseMs: cooldownSeconds * 1000, maxRetries: max_retries };
    logger.info(`retry cooldown=${cooldownSeconds}s (up to ${policy.maxRetries} retries)`);
    // RcloneX-specific extraction flags (default off). A stored archive
    // password is only passed when its checkbox enabled it.
    const rclonexPasswordEnabled =
      (cfg["rclonex_archive_password_enabled"] ?? "0") === "1";
    const rclonexPassword = cfg["rclonex_archive_password"] ?? "";
    // Ranged read cache for remote archives, stored as bytes; 0 keeps
    // rclonex's own default.
    const rawBuffer = cfg["rclonex_archive_buffer_size"] ?? "16777216";
    const rclonexBufferSize = Number(rawBuffer);
    const rclonexFlags: string[] = ["--archive-skip-existing"];
    // rclonex binds --archive-password to RCLONE_ARCHIVE_PASSWORD. Passing it
    // as an argument would expose the secret in argv and in the command log.
    const rclonexEnv =
      rclonexPasswordEnabled && rclonexPassword
        ? { RCLONE_ARCHIVE_PASSWORD: rclonexPassword }
        : undefined;
    if (!Number.isFinite(rclonexBufferSize) || rclonexBufferSize < 0) {
      logger.warn(
        `rclonex_archive_buffer_size is invalid (${rawBuffer}); the buffer override is ignored`,
      );
    } else if (rclonexBufferSize > 0) {
      rclonexFlags.push(
        "--archive-window-size",
        String(Math.floor(rclonexBufferSize)),
      );
    }
    const autoSkipKnown = (cfg["auto_skip_known"] ?? "1") === "1";
    const appRel = appDirRel(appSpec, scanRoot);
    const reuseEnabled = (cfg["reuse_scan"] ?? "0") === "1";
    const cacheKey = cfg["scan_cache_key"] ?? "";
    const cacheState = cfg["scan_cache_state"] ?? "incomplete";
    const listingReady = (cfg["scan_listing_ready"] ?? "0") === "1";
    const reuseScan =
      reuseEnabled &&
      scanRoot !== "" &&
      listingReady &&
      cacheState === "complete" &&
      cacheKey === scanRoot;
    if (reuseEnabled && !reuseScan && cacheState === "complete") {
      logger.info("stored listing is for another scan root; scanning fresh");
    }
    const existing = new Map(
      (
        await store.query<{
          path: string;
          status: string;
          error_kind: string | null;
        }>("SELECT path, status, error_kind FROM archives")
      ).map((row) => [row.path, row]),
    );

    const scanRows: { path: string; size: number }[] = [];
    let attachSource: { path: string; size: number }[] = scanRows;
    let queued = 0;
    let skippedUnsafe = 0;
    let ignoredTooLarge = 0;
    let ignoredTooSmall = 0;
    const createdAt = now();
    setActivity(reuseScan ? "Reusing cached scan" : "Listing archives");
    // A skip asked before the listing even starts (e.g. during the temp
    // purge) short-circuits it entirely. No process is spawned.
    const skipListingAtStart = engineState.skipListing;
    if (!reuseScan && !skipListingAtStart) {
      // One line per fresh listing; the per-run "ignored N archive(s)"
      // counts stay at zero because rclone pre-filters out of range.
      const filterNotes = ["--ignore-case", "--include (archive extensions)"];
      if (minArchiveSize > 0) filterNotes.push(`--min-size ${minArchiveSize}B`);
      if (maxArchiveSize > 0) filterNotes.push(`--max-size ${maxArchiveSize}B`);
      logger.info(`listing filters: ${filterNotes.join(", ")}`);
    }
    const listed =
      reuseScan || skipListingAtStart
        ? null
        : await rc.list(async (rel, size) => {
      await touchRun(runRowId);
      if (engineState.skipListing) return false;
      if (await cancelRequestedCached()) return false;
      // A hostile or corrupt remote could return paths that escape the scan
      // tree ("..", absolute paths, empty segments). Never touch those.
      if (!isSafeRel(rel)) {
        skippedUnsafe++;
        return;
      }
      if (isAppDirPath(rel, appSpec, scanRoot)) return;
      // Archives outside the configured size window are ignored entirely:
      // never queued, not stored, and re-evaluated on the next run.
      if (maxArchiveSize > 0 && size > maxArchiveSize) {
        ignoredTooLarge++;
        return;
      }
      if (minArchiveSize > 0 && size < minArchiveSize) {
        ignoredTooSmall++;
        return;
      }
      scanRows.push({ path: rel, size });
      // Companion volumes are recorded above but never queued on their own;
      // they are attached to the first volume once the full listing is known.
      const volume = archiveVolumeOf(rel);
      if (volume && !volume.first) return;
      // Keep listing: sort_by/sort_dir are applied before queue_max selects.
      const prev = existing.get(rel);
      if (!prev) {
        await store.run(
          "INSERT OR IGNORE INTO archives(path, size, status, created_at, updated_at) VALUES(?, ?, 'queued', ?, ?)",
          [rel, size, createdAt, createdAt],
        );
        existing.set(rel, { path: rel, status: "queued", error_kind: null });
        queued++;
        return;
      }

      const knownSkip =
        prev.status === "skipped" &&
        (prev.error_kind === "torrent" || prev.error_kind === "website");
      const shouldRequeue =
        prev.status === "done" || (!autoSkipKnown && knownSkip);
      if (shouldRequeue) {
        await store.run(
          "UPDATE archives SET size=?, status='queued', error_kind=NULL, updated_at=? WHERE path=?",
          [size, now(), rel],
        );
        existing.set(rel, { path: rel, status: "queued", error_kind: null });
        queued++;
      }
    }, { minSizeBytes: minArchiveSize, maxSizeBytes: maxArchiveSize });

    if (reuseScan) {
      const stored = await store.query<{ path: string; size: number }>(
        "SELECT path, size FROM scan_listing",
      );
      attachSource = stored;
      for (const row of stored) {
        // The snapshot was validated when captured; re-check it here because
        // safety and size settings may have changed since that scan.
        if (!isSafeRel(row.path)) continue;
        if (isAppDirPath(row.path, appSpec, scanRoot)) continue;
        if (maxArchiveSize > 0 && row.size > maxArchiveSize) continue;
        if (minArchiveSize > 0 && row.size < minArchiveSize) continue;
        // Companion volumes are attached to their first volume below.
        const volume = archiveVolumeOf(row.path);
        if (volume && !volume.first) continue;
        // Prior completion status wins: done/failed/skipped archives keep
        // their state, and already-queued rows need no rewrite.
        if (existing.has(row.path)) continue;
        await store.run(
          "INSERT OR IGNORE INTO archives(path, size, status, created_at, updated_at) VALUES(?, ?, 'queued', ?, ?)",
          [row.path, row.size, createdAt, createdAt],
        );
        existing.set(row.path, { path: row.path, status: "queued", error_kind: null });
        queued++;
      }
      logger.info(`reused stored listing: ${queued} new archive(s) queued`);
    }

    await attachArchiveParts(attachSource);

    if (skippedUnsafe > 0) {
      warn(`listing skipped ${skippedUnsafe} unsafe path(s) from the remote`);
    }
    if (ignoredTooLarge > 0) {
      logger.info(
        `listing ignored ${ignoredTooLarge} archive(s) above max_archive_size`,
      );
    }
    if (ignoredTooSmall > 0) {
      logger.info(
        `listing ignored ${ignoredTooSmall} archive(s) below min_archive_size`,
      );
    }
    // A snapshot captured by an incomplete listing must not be reused: the
    // root-only key would otherwise make a partial scan look complete.
    const invalidateScanCache = async () => {
      await setSetting("scan_cache_key", "");
      await setSetting("scan_cache_state", "incomplete");
      await setSetting("scan_listing_ready", "0");
    };
    if (!listed) {
      if (engineState.skipListing) {
        engineState.skipListing = false;
        logger.info("listing skipped by user");
        if (skipListingAtStart) await invalidateScanCache();
      } else {
        logger.info("reused stored listing; listing skipped");
      }
    } else {
      const skipConsumed = engineState.skipListing;
      if (skipConsumed) {
        engineState.skipListing = false;
        logger.info("listing skipped by user");
        await invalidateScanCache();
      }
      if (!skipConsumed && listed.streamError) {
        const cancelRequested =
          engineState.forceStop ||
          engineState.stopRequested ||
          (await getSetting("cancel", "0")) === "1";
        // A force-stopped listing is an intentional stop, not a failure.
        await invalidateScanCache();
        if (!cancelRequested) {
          const msg = "listing stream failed";
          errorKind = "listing_failed";
          fail(
            msg,
            `$ ${listed.command}\n${listed.streamError}\n${listed.stderr}`.trim(),
          );
          throw new Error(`${msg}: ${listed.streamError}`);
        }
        logger.info("listing stopped by user");
      } else if (!skipConsumed && listed.stopped) {
        await invalidateScanCache();
        logger.info("listing stopped early (queue limit or cancel)");
      } else if (!skipConsumed && listed.code !== 0) {
        // A hard stop kills the listing process; a non-zero exit then means
        // the user interrupted the run, not that the remote broke.
        const cancelRequested =
          engineState.forceStop ||
          engineState.stopRequested ||
          (await getSetting("cancel", "0")) === "1";
        if (cancelRequested) {
          await invalidateScanCache();
          logger.info("listing stopped by user");
        } else {
          await invalidateScanCache();
          const msg = `listing failed (exit ${listed.code})`;
          errorKind = "listing_failed";
          fail(msg, `$ ${listed.command}\n${listed.stderr}`.trim());
          throw new Error(msg);
        }
      } else if (!skipConsumed) {
        // A completed listing replaces the snapshot. Only the snapshot and
        // the marker settings are written; queue state is left alone.
        await store.transaction(async (tx) => {
          await tx.run("DELETE FROM scan_listing");
          for (const row of scanRows) {
            await tx.run(
              "INSERT INTO scan_listing(path, size, captured_at) VALUES(?, ?, ?)",
              [row.path, row.size, createdAt],
            );
          }
        });
        await setSetting("scan_cache_key", scanRoot);
        await setSetting("scan_cache_state", "complete");
        await setSetting("scan_listing_ready", "1");
      }
      if (listed.stderr.trim()) {
        warn(`listing stderr: ${listed.stderr.trim()}`);
      }
      logger.info(`listing complete: ${queued} new/requeued archive(s)`);
    }

    engineState.stage = "queueing";
    setActivity("Building queue");
    const sortBy = (cfg["sort_by"] ?? "path") === "size" ? "size" : "path";
    const sortDir = (cfg["sort_dir"] ?? "asc") === "desc" ? "DESC" : "ASC";
    const sizeGuards =
      (maxArchiveSize > 0 ? " AND size <= ?" : "") +
      (minArchiveSize > 0 ? " AND size >= ?" : "");
    const queueWhere = appRel
      ? `WHERE status='queued' AND path <> ? AND path NOT LIKE ? ESCAPE '\\'${sizeGuards}`
      : `WHERE status='queued'${sizeGuards}`;
    const queueParams: unknown[] = appRel
      ? [appRel, `${escapeLike(appRel)}/%`]
      : [];
    if (maxArchiveSize > 0) queueParams.push(maxArchiveSize);
    if (minArchiveSize > 0) queueParams.push(minArchiveSize);
    const rows = await store.query<{
      id: number;
      path: string;
      size: number;
      parts: string;
    }>(
      `SELECT id, path, size, parts FROM archives ${queueWhere} ORDER BY ${sortBy} ${sortDir} LIMIT ?`,
      [...queueParams, queueMax],
    );

    await store.run("UPDATE runs SET total=? WHERE id=?", [rows.length, runRowId]);
    engineState.total = rows.length;
    logger.info(`queue size ${rows.length}`);

    engineState.stage = "extracting";
    setActivity("");

    // Per-worker runners. Each points at this run's private conf snapshot;
    // a worker binds its runner to the job in flight so a targeted skip kills
    // only that job's processes.
    const makeRunners = async () => {
      const rc = await Rclone.fromSettings(logger, runConf ? { confPath: runConf } : {});
      // RcloneX is the only extractor, so it is always available.
      const rx = await Rclone.fromSettings(
        logger,
        runConf ? { rclonex: true, confPath: runConf } : { rclonex: true },
      );
      return { rc, rx };
    };

    engineState.concurrency = clampConcurrency(cfg["concurrency"] ?? "1");
    logger.info(`concurrency=${engineState.concurrency}`);

    // One entry per (directory, archive family) in this run, shared by every
    // job of the group so the anchor's verdict decides the rest of the series.
    const groupStates = new Map<string, GroupState>();

    // Ordered jobs and their group predecessor. A job waits for its
    // predecessor to finish: different groups run in parallel, but the
    // first-in-queue archive of a group always stays the anchor.
    const predecessors = new Map<number, number | null>();
    const lastByGroup = new Map<string, number>();
    rows.forEach((row, order) => {
      const id = Number(row.id);
      const baseName = baseNameOf(row.path);
      const family = archiveFamily(baseName);
      const groupKey = family === null ? null : `${dirOfRel(row.path)}|${family}`;
      let predecessor: number | null = null;
      if (groupKey !== null) {
        predecessor = lastByGroup.get(groupKey) ?? null;
        lastByGroup.set(groupKey, id);
      }
      predecessors.set(id, predecessor);
      engineState.jobs.set(id, {
        id,
        rel: row.path,
        order,
        status: "queued",
        phase: "",
        command: "",
        stats: null,
        attempt: 0,
        cooldownUntil: 0,
        skipArchive: false,
        skipInspection: false,
        queueSkipped: false,
        groupKey,
        parts: parseArchiveParts(row.parts),
        finishedAt: "",
      });
    });

    const isTerminal = (s: JobStatus) =>
      s === "done" || s === "failed" || s === "skipped";

    const claimNext = (): JobState | undefined => {
      for (const job of engineState.jobs.values()) {
        if (job.status !== "queued" || job.queueSkipped) continue;
        const pred = predecessors.get(job.id) ?? null;
        if (pred !== null) {
          const predJob = engineState.jobs.get(pred);
          // A skipped predecessor is out of this run for good; do not let it
          // hold back the rest of its group.
          if (predJob?.queueSkipped !== true && !isTerminal(predJob?.status ?? "queued")) {
            continue;
          }
        }
        // Claim atomically: the worker awaits a DB read right after this, so
        // the status must change now or another worker takes the same job.
        job.status = "active";
        return job;
      }
      return undefined;
    };

    // Atomic increments: parallel finishes cannot lose an update.
    const recordOutcome = async (
      job: JobState,
      result: "done" | "failed" | "skipped",
    ) => {
      job.status = result;
      job.finishedAt = now();
      if (result === "done") engineState.done++;
      else if (result === "skipped") engineState.skipped++;
      else engineState.failed++;
      const column = result === "done" ? "done" : result === "skipped" ? "skipped" : "failed";
      await store.run(`UPDATE runs SET ${column}=${column}+1 WHERE id=?`, [runRowId]);
    };

    // A single-flight drain: parallel job boundaries must not apply a queued
    // password move twice.
    let drainChain: Promise<void> = Promise.resolve();
    const drainOnce = (): Promise<void> => {
      drainChain = drainChain.then(() => drainDeferredPasswordMoves()).catch(() => {});
      return drainChain;
    };

    const processArchive = async (
      job: JobState,
      rc: Rclone,
      rclonexRc: Rclone | null,
    ) => {
      const row = { id: job.id, path: job.rel };

      // This archive id is reused across runs; start its raw log clean.
      await store.run(
        "DELETE FROM log_lines WHERE scope='archive' AND ref_id=? AND kind='extract'",
        [row.id],
      );

      // Skip flags are set on this job by targeted requests and cleared
      // when the worker claims it.
      const rel = row.path;
      // Defense in depth: rows enqueued by older versions could hold paths
      // that are unsafe to pass to rclone. Fail them instead of executing.
      if (!isSafeRel(rel)) {
        await store.run(
          "UPDATE archives SET status='failed', error_kind='unsafe_path', updated_at=? WHERE id=?",
          [now(), row.id],
        );
        await markRunTouch(Number(row.id), runRowId);
        // No binary output exists; store the webapp diagnostic so the
        // error row's Copy/Download shows something instead of a 404.
        await insertLogLines(
          { scope: "archive", refId: row.id, kind: "extract" },
          [`unsafe archive path rejected by app: ${JSON.stringify(rel)}`],
        ).catch(() => {});
        warn(`skipped unsafe stored path: ${JSON.stringify(rel)}`);
        await recordOutcome(job, "failed");
        return;
      }
      job.phase = "";
      job.stats = null;
      engineState.activeIds.add(job.id);
      // Persist before the first binary starts so a crash/kill still leaves
      // "which archive was in flight" behind for the Progress page.
      void store
        .run("UPDATE runs SET last_archive=? WHERE id=?", [rel, runRowId])
        .catch(() => {});
      await store.run(
        "UPDATE archives SET status='extracting', updated_at=? WHERE id=?",
        [now(), row.id],
      );
      await markRunTouch(Number(row.id), runRowId);
      logger.info(`archive #${row.id} started: ${rel}`);

      const baseName = baseNameOf(rel);
      // Family of the rclone-handled archive this archive is; null for
      // RcloneX formats (they keep their existing always-extract-first
      // behavior). The group key is the exact parent directory, not
      // recursive. Grouping is per family and per run, never persisted.
      const family = archiveFamily(baseName);
      const groupKey =
        family === null ? null : `${dirOfRel(rel)}|${family}`;
      let group: GroupState | undefined;
      if (groupKey !== null) {
        group = groupStates.get(groupKey);
        if (!group) {
          group = { ref: null, open: false };
          groupStates.set(groupKey, group);
        }
      }
      // A "rest of the group" archive is extracted first and inspected on
      // the extracted tree, provided the first archive already passed
      // inspection and this name is related to it (incremental/decremental
      // series or otherwise similar filenames).
      let extractFirst = false;
      if (
        group &&
        group.ref !== null &&
        group.open &&
        namesRelated(group.ref, baseName)
      ) {
        extractFirst = true;
      }
      // RcloneX is the only extractor, so the format only decides how the
      // binary reads it. Rclone stays responsible for listing, inspection,
      const useRclonex = isRclonexFormat(baseName);
      const extractor = rclonexRc ?? rc;
      const tmp = tmpResumeStemDir(tmpRoot, row.id, stem(baseName));
      const archiveTmpDir = tmpResumeDir(tmpRoot, row.id);
      const ref = { scope: "archive" as const, refId: row.id, kind: "extract" as const };
      // Stamp the stage onto both runners so every command marker in this
      // archive's log reads stage -> command -> native output.
      const setStage = (label: string) => {
        setActivity(label, job);
        rc.stage = label;
        if (rclonexRc) rclonexRc.stage = label;
      };
      let result: "done" | "failed" | "skipped" = "failed";
      let settledInCategory = false;
      let filesTotal = 0;
      let hasCount = false;
      let tmpPurged = false;
      const purgeTmp = async (reason: string): Promise<void> => {
        if (tmpPurged) return;
        tmpPurged = true;
        setStage("Cleaning up");
        try {
          const purged = await rc.purge(archiveTmpDir, ref);
          if (purged.code !== 0) {
            warn(
              `temp purge failed (${reason}): ${archiveTmpDir} [$ ${purged.command}] ${purged.stderr.trim() || "unknown error"}`,
            );
          }
        } catch (e) {
          warn(`temp purge failed (${reason}): ${String(e)}`);
        } finally {
          setStage("");
        }
      };
      const moveToCategory = (category: Category, label: string) => {
        setStage("Moving to category");
        return withRetries(
          job,
          policy,
          () =>
            moveRelsToCategory(
              rc,
              appSpec,
              category,
              [rel, ...job.parts],
              ref,
              statsTracker(runRowId, job),
            ),
          {
            label: `${label} ${[rel, ...job.parts].join(", ")} to ${category}`,
            log: (line) => logger.info(line),
            retryable: (outcome) => !outcome.sourceMissing,
          },
        ).finally(() => setStage(""));
      };
      const finalizeSkip = async (reason: SkipCategoryReason, detail: string) => {
        await purgeTmp(reason);
        throwIfSkipArchive(job);
        const moved = await moveToCategory(categoryForSkip(reason), `move`);
        job.skipArchive = false;
        await markRunTouch(Number(row.id), runRowId);
        if (moved.sourceMissing) {
          await store.run(
            "UPDATE archives SET status='failed', error_kind='source_missing', updated_at=? WHERE id=?",
            [now(), row.id],
          );
          warn(`source missing while moving skipped archive: ${rel}`);
          result = "failed";
        } else if (moved.code !== 0) {
          await store.run(
            "UPDATE archives SET status='failed', error_kind='other', updated_at=? WHERE id=?",
            [now(), row.id],
          );
          fail(`category move failed: ${rel}`, `$ ${moved.command}\n${moved.tail.join("\n")}`.trim());
          result = "failed";
        } else {
          await store.run(
            "UPDATE archives SET status='skipped', error_kind=?, updated_at=? WHERE id=?",
            [reason, now(), row.id],
          );
          warn(`skipped (${reason}): ${rel} [${detail}]`);
          result = "skipped";
        }
      };
      const finalizeFailed = async (
        category: Category,
        errorKind: string,
        detail: string,
      ) => {
        await purgeTmp(errorKind);
        const moved = await moveToCategory(category, `move`);
        await markRunTouch(Number(row.id), runRowId);
        const kind = moved.sourceMissing ? "source_missing" : errorKind;
        await store.run(
          "UPDATE archives SET status='failed', error_kind=?, updated_at=? WHERE id=?",
          [kind, now(), row.id],
        );
        fail(
          `${errorKind}: ${rel}`,
          detail || `$ ${moved.command}\n${moved.tail.join("\n")}`.trim(),
        );
        result = "failed";
      };
      const finalizeDone = async (category: Category) => {
        await purgeTmp("done");
        throwIfSkipArchive(job);
        const moved = await moveToCategory(category, `move`);
        await markRunTouch(Number(row.id), runRowId);
        job.skipArchive = false;
        if (moved.sourceMissing) {
          await store.run(
            "UPDATE archives SET status='failed', error_kind='source_missing', updated_at=? WHERE id=?",
            [now(), row.id],
          );
          warn(`source missing while finalizing archive: ${rel}`);
          result = "failed";
        } else if (moved.code !== 0) {
          await store.run(
            "UPDATE archives SET status='failed', error_kind='other', updated_at=? WHERE id=?",
            [now(), row.id],
          );
          fail(`category move failed: ${rel}`, `$ ${moved.command}\n${moved.tail.join("\n")}`.trim());
          result = "failed";
        } else {
          await store.run(
            "UPDATE archives SET status='done', error_kind=NULL, updated_at=? WHERE id=?",
            [now(), row.id],
          );
          logger.info(`done: ${rel}`);
          result = "done";
        }
      };

      try {
        const stats = createArchiveStats();
        const listStats = createArchiveStats();
        let inspectionDetail: string | null = null;
        let skipReason: SkipReason | "unreadable" | "password" | null = null;
        if (job.skipInspection) {
          job.skipInspection = false;
          extractFirst = false;
          logger.info(`inspection skipped by user: ${rel}`);
          noteGroupInspection(group, baseName, true);
        } else if (useRclonex || /\.iso$/i.test(baseName)) {
          logger.info(`skipping archive inspection for ${rel} (rclonex)`);
          if (!/\.iso$/i.test(baseName)) {
            setStage("Inspecting archive");
            const listOut = await rc.archiveList(rel, ref, (entry) => {
              addArchiveEntry(listStats, entry.path, entry.size);
              void touchRun(runRowId);
            });
            throwIfSkipArchive(job);
            setStage("");
            if (listOut.code === 0 && !listOut.streamError && listStats.total > 0) {
              filesTotal = listStats.total;
              hasCount = true;
            }
          }
        } else if (extractFirst) {
          logger.info(
            `inspection deferred to post-extract for ${rel} (similar to ${group!.ref}; first of this series already inspected this run)`,
          );
        } else {
          setStage("Inspecting archive");
          const listOut = await rc.archiveList(rel, ref, (entry) => {
            addArchiveEntry(stats, entry.path, entry.size);
            void touchRun(runRowId);
          });
          throwIfSkipArchive(job);
          setStage("");
          if (job.skipInspection) {
            job.skipInspection = false;
            logger.info(`inspection skipped by user: ${rel}`);
          } else {
            const listFailed = Boolean(listOut.streamError) || listOut.code !== 0;
            if (listFailed) {
              skipReason = password_error.test(listOut.stderr)
                ? "password"
                : "unreadable";
              inspectionDetail = `listing failed (exit ${listOut.code})`;
            } else {
              skipReason = classifyArchive(stats);
              inspectionDetail = describeArchiveStats(stats);
              if (stats.total > 0) {
                filesTotal = stats.total;
                hasCount = true;
              }
            }
          }
          noteGroupInspection(group, baseName, skipReason === null);
        }

        if (skipReason) {
          await finalizeSkip(skipReason, inspectionDetail ?? describeArchiveStats(stats));
        } else {
        setStage("Extracting");
        const ex = await withRetries(
          job,
          policy,
          () =>
            extractor.extract(
              rel,
              tmp,
              ref,
              statsTracker(runRowId, job),
              rclonexRc ? rclonexFlags : undefined,
              rclonexRc ? rclonexEnv : undefined,
            ),
          {
            label: `extract ${rel}`,
            log: (line) => logger.info(line),
            // A password failure is a terminal skip, not a transient error.
            retryable: (outcome) =>
              !password_error.test(`${outcome.tail.join("\n")}\n${outcome.stderr}`),
          },
        );
        setStage("");
        throwIfSkipArchive(job);

        if (ex.code !== 0) {
          const all = `${ex.tail.join("\n")}\n${ex.stderr}`;
          throwIfSkipArchive(job);
          if (password_error.test(all)) {
            await finalizeSkip("password", `$ ${ex.command}`);
          } else {
            await finalizeFailed(
              "failed_archives/other",
              "extract",
              `$ ${ex.command}\n${ex.tail.join("\n")}${
                ex.extractResult?.kind === "stopped"
                  ? `\nstopped after ${ex.extractResult.files} files`
                  : ""
              }`.trim(),
            );
          }
        } else {
          if (
            ex.extractResult?.kind === "extracted" ||
            ex.extractResult?.kind === "would-extract"
          ) {
            logger.info(`extracted ${ex.extractResult.files} files: ${rel}`);
          }
          let postSkip: "website" | "torrent" | null = null;
          const exStats = createArchiveStats();
          if (useRclonex || extractFirst) {
            setStage("Inspecting extracted files");
            const listOut = await rc.listPath(
              tmp,
              (p, size) => addArchiveEntry(exStats, p, size),
              false,
              {},
              ref,
            );
            setStage("");
            throwIfSkipArchive(job);
            const listFailed = Boolean(listOut.streamError) || listOut.code !== 0;
            if (listFailed) {
              warn(
                `post-extraction listing failed for ${rel} [$ ${listOut.command}]; continuing unclassified`,
              );
            } else if (exStats.total > 0) {
              const reason = classifyArchive(exStats);
              if (reason === "website" || reason === "torrent") {
                postSkip = reason;
              }
            }
          }
          if (postSkip) {
            const category = categoryForSkip(postSkip);
            const parent = dirOfRel(rel);
            const treeRel = parent ? `${parent}/${stem(baseName)}` : stem(baseName);
            setStage("Moving to category");
            await rc.moveToPath(tmp, categoryPath(appSpec, category, treeRel), ref);
            setStage("");
            await finalizeSkip(postSkip, "extracted tree");
          } else {
            const extracted =
              ex.extractResult?.kind === "stopped" ? undefined : ex.extractResult?.files;
            if (hasCount && typeof extracted === "number" && filesTotal > 0) {
              const failed = Math.max(0, filesTotal - extracted);
              await store.run(
                "UPDATE archives SET files_total=?, files_extracted=?, files_failed=?, updated_at=? WHERE id=?",
                [filesTotal, extracted, failed, now(), row.id],
              );
              if (extracted / filesTotal >= 0.95 && failed / filesTotal <= 0.05) {
                const dataPath = reviewPath(appSpec, runRowId, row.id, stem(baseName));
                setStage("Moving to category");
                await rc.moveToPath(tmp, dataPath, ref);
                setStage("");
                await purgeTmp("awaiting review");
                throwIfSkipArchive(job);
                const placed = await setAwaitingReview(
                  row.id,
                  { total: filesTotal, extracted, failed },
                  dataPath,
                  runRowId,
                );
                if (placed) {
                  await store.run(
                    "UPDATE archives SET status='awaiting_review', error_kind=NULL, updated_at=? WHERE id=?",
                    [now(), row.id],
                  );
                  await markRunTouch(Number(row.id), runRowId);
                  logger.info(`awaiting review: ${rel}`);
                  result = "done";
                } else {
                  await finalizeDone("complete_extraction");
                }
              } else {
                await finalizeFailed(
                  "failed_archives/corrupted_archives",
                  "corrupted",
                  `${extracted}/${filesTotal} files extracted`,
                );
              }
            } else {
              setStage("Moving to destination");
              const promoted = await withRetries(
                job,
                policy,
                () => rc.promote(rel, tmp, ref, tmpTop, statsTracker(runRowId, job)),
                { label: `promote ${rel}`, log: (line) => logger.info(line) },
              );
              setStage("");
              throwIfSkipArchive(job);
              if (promoted.code !== 0) {
                await finalizeFailed(
                  "failed_archives/other",
                  "promote",
                  `$ ${promoted.command}`,
                );
              } else {
                await finalizeDone("complete_extraction");
              }
            }
          }
        }
        }
      } catch (e) {
        if (e instanceof ArchiveSkipRequested) {
          await purgeTmp(engineState.forceStop ? "hard stop" : "skip request");
          job.skipArchive = false;
          settledInCategory = await settleArchiveIfInCategory(
            row.id,
            [rel, ...job.parts],
            rc,
            appSpec,
            "complete_extraction",
            "archive already moved to its category; finalized as done",
          );
          if (!settledInCategory) {
            await store.run(
              "UPDATE archives SET status='queued', error_kind=NULL, updated_at=? WHERE id=? AND status NOT IN ('done','skipped')",
              [now(), row.id],
            );
          }
          await markRunTouch(Number(row.id), runRowId);
          if (settledInCategory) {
            result = "done";
          } else {
            if (engineState.forceStop) {
              logger.info(`hard stop. Re-queued ${rel}`);
            } else {
              warn(`skipped by user (re-queued): ${rel}`);
            }
            result = "skipped";
          }
        } else {
          await finalizeFailed("failed_archives/other", "spawn", String(e));
          await insertLogLines(ref, [`archive error: ${String(e)}`]).catch(() => {});
        }
      } finally {
        engineState.activeIds.delete(job.id);
        logger.info(
          `archive #${row.id} ${settledInCategory ? "done" : engineState.forceStop ? "re-queued" : result}: ${rel}`,
        );
        if (engineState.forceStop) {
          await purgeTmp("hard stop");
          if (!settledInCategory) {
            await store.run(
              "UPDATE archives SET status='queued', error_kind=NULL, updated_at=? WHERE id=? AND status NOT IN ('done', 'skipped')",
              [now(), row.id],
            );
          }
            await markRunTouch(Number(row.id), runRowId);
          job.status = settledInCategory ? "done" : "queued";
          job.command = "";
          job.stats = null;
          job.phase = "";
        } else {
          job.status = "queued";
          job.command = "";
          job.stats = null;
          job.phase = "";
          await recordOutcome(job, result);
        }
      }
    };

    const workers = Array.from({ length: engineState.concurrency }, async () => {
      const { rc, rx } = await makeRunners();
      while (true) {
        if (
          engineState.stopRequested ||
          engineState.forceStop ||
          (await cancelRequestedCached())
        ) {
          break;
        }
        await applyPendingReviewDecisions();
        const job = claimNext();
        if (!job) break;
        // Clear-queues maintenance may have removed this row while the run was
        // in flight. Treat it as terminal so its group successors unblock.
        const current = await store.get1<{ status: string }>(
          "SELECT status FROM archives WHERE id=?",
          [job.id],
        );
        if (!current || current.status !== "queued") {
          logger.info(`skipping ${job.rel} (queue cleared)`);
          job.status = "skipped";
          continue;
        }
        job.phase = "";
        job.stats = null;
        engineState.activeIds.add(job.id);
        rc.setProcOwner(job.id);
        rx?.setProcOwner(job.id);
        rc.onCommand = (command) => persistCommand(command, job);
        if (rx) rx.onCommand = (command) => persistCommand(command, job);
        refreshPrimaryMirror();
        try {
          await processArchive(job, rc, rx);
        } finally {
          engineState.activeIds.delete(job.id);
          rc.setProcOwner(null);
          rx?.setProcOwner(null);
          refreshPrimaryMirror();
          await drainOnce();
        }
      }
    });
    await Promise.all(workers);

    // Best effort: purge only this run's temp dir, which may still hold
    // extracted data (e.g. an archive was force-stopped mid-flight).
    setActivity("Cleaning up");
    await purgeRunTempDir(rc);
    setActivity("");

    // A move accepted after the last per-archive drain (or with no archives
    // at all) would otherwise be lost when this run finalizes.
    await drainDeferredPasswordMoves();

    // A stop requested while the last archive was being processed never gets
    // another loop iteration to notice it, so decide here. A user-stopped run
    // ends as outcome='interrupted' (reason names the stop mode); a clean run
    // ends as 'finished'.
    engineState.stage = engineState.stopRequested ? "interrupted" : "finished";
    engineState.finishedAt = now();
    const stopped = engineState.stage === "interrupted";
    // A stop the engine asked for itself (stopEngine sets stopRequested) is a
    // user stop; one it only noticed via the cancel setting is an external
    // cancel. Say which, with a specific code.
    const stopCode = stopped
      ? engineState.forceStop
        ? "interrupted_hard"
        : engineState.stopRequested
          ? "interrupted_soft"
          : "interrupted_cancel"
      : null;
    engineState.interruptReason = stopped
      ? engineState.forceStop
        ? "stopped by user (hard stop)"
        : engineState.stopRequested
          ? "stopped by user (soft stop)"
          : "cancel requested via settings"
      : "";
    engineState.errorKind = stopCode ?? "";
    if (stopCode) {
      const line = `[${stopCode}] ${engineState.interruptReason}`;
      await insertLogLines({ scope: "run", refId: runRowId, kind: "main" }, [
        line,
      ]).catch(() => {});
      await insertLogLines({ scope: "run", refId: runRowId, kind: "errors" }, [
        line,
      ]).catch(() => {});
    }
    await store.run(
      "UPDATE runs SET finished_at=?, outcome=?, interrupted=?, interrupted_reason=?, error_kind=? WHERE id=?",
      [
        engineState.finishedAt,
        stopped ? "interrupted" : "finished",
        stopped ? 1 : 0,
        stopped ? engineState.interruptReason : null,
        stopCode,
        runRowId,
      ],
    );
    logger.info(
      `run ${runRowId} ${engineState.stage}: done=${engineState.done} failed=${engineState.failed} skipped=${engineState.skipped}`,
    );
  } catch (e) {
    await abortWithError(errorKind, String(e));
  } finally {
    // A run that ended early via abortWithError never reaches the normal
    // cleanup above; a stopped run still needs its temp tree removed.
    setActivity("Cleaning up");
    await purgeRunTempDir();
    setActivity("");
    // Let queued log writes land before the run state resets and (on
    // shutdown) the database closes.
    await logger?.flush();
    await errorLog?.flush();
    if (runConf) {
      // The run is over; the private rclone.conf snapshot has served its
      // purpose. Delete it so credentials don't outlive the run.
      deleteRunConfSnapshot(runConf);
    }
    engineState.running = false;
    engineState.starting = false;
    engineState.currentCommand = "";
    engineState.activity = "";
    engineState.stopRequested = false;
    engineState.forceStop = false;
    engineState.skipListing = false;
    engineState.archiveInFlight = false;
  }
}
