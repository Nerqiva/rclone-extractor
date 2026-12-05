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
  configuredRemoteNames,
  type ExtractStats,
  type Outcome,
  type RcloneRef,
} from "./rclone";
import {
  app_dir_setting_key,
  parseAppDir,
  appDirFull,
  appDirRel,
  isAppDirPath,
  categoryPath,
  categoryForRow,
  categoryForSkip,
  movingToCategoryPhase,
  isCategoryMovePhase,
  type AppDirSpec,
  type Category,
  type SkipCategoryReason,
} from "./appdir";
import { validateStoredExtraFlags } from "./extraflags";
import {
  archiveTotalSize,
  excludedStatuses,
  getListing,
  listingItems,
  queueArchives,
  replaceListing,
  setArchiveStatus,
  type FoundArchive,
  type QueuedRow,
} from "./listing";
import {
  tmpRootPath,
  tmpExtractedDataDir,
  extracted_data_dir,
  tmpTopSegment,
  isTmpDirPath,
} from "./tmpdir";
import { loadTmpDirSettings } from "./tmpsweep";
import { validateRunPaths } from "./pathvalidation";
import { isArchiveDownloading } from "./downloads";
import {
  createArchiveStats,
  addArchiveEntry,
  classifyArchive,
  describeArchiveStats,
  stem,
  isSafeRel,
  archiveVolumeOf,
  archiveTypeOf,
  parseArchiveParts,
  parseSelectedArchiveTypes,
  type SkipReason,
} from "./archive";

export type JobStatus = "queued" | "active" | "done" | "failed" | "skipped";

/** Verdict from the timed in-flight inspection of one job's temp tree. */
type PartialSkipVerdict = { reason: SkipReason; detail: string };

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
  // Set from the queue panel only. Claiming passes this archive over for the
  // rest of the run; the flag dies with the run, so the DB row stays queued.
  queueSkipped: boolean;
  parts: string[];
  finishedAt: string;
  // Reverted/otherwise re-queued rows run ahead of ordinary work in this run.
  priority?: boolean;
  // Destination category once known (category move, failure); undefined = no pill.
  category?: Category;
}

/** A password-archive move accepted while a run is active. */
export type PasswordMoveDirection = "delete" | "restore";
export type DeferredPasswordMove = { id: number; direction: PasswordMoveDirection };

export type PasswordMoveResult =
  | { kind: "moved"; direction: PasswordMoveDirection }
  | { kind: "dropped" }
  | { kind: "rejected"; message: string; level: "ok" | "err" };

/** Result of moving a failed archive back to its original location. */
export type RevertResult =
  | { kind: "reverted" }
  | { kind: "rejected"; message: string; level: "ok" | "err" };

export const engineState = {
  running: false,
  // Set synchronously when runEngine starts, before its first await, so the
  // Start response already shows a starting state. Cleared once the guarded
  // region reaches `running`, or on any preflight failure.
  starting: false,
  runId: 0,
  stage: "idle", // idle|listing|queueing|extracting|interrupted|finished|error
  currentCommand: "",
  total: 0,
  done: 0,
  failed: 0,
  skipped: 0,
  startedAt: "",
  finishedAt: "",
  lastError: "",
  // Short human-readable label for the RcloneX command/phase currently in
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
  // archive finishes first), forceStop = hard stop asked (RcloneX killed
  // immediately). Set/reset by stopEngine/forceStopEngine and runEngine.
  stopRequested: false,
  forceStop: false,
  // The scan_root this run started with. Shown on the Progress page while
  // the run is active (the stored setting may change mid-run and applies
  // only from the next run).
  currentScanRoot: "",
  // True while an archive is being processed (set in refreshPrimaryMirror
  // from activeIds, cleared in the per-archive finally). Lets skip requests
  // tell "between archives" apart from "an archive is in flight".
  archiveInFlight: false,
  // Password-archive Delete/Restore accepted while a run is active. Applied
  // at the next per-archive boundary, discarded on hard stop or app error.
  // Per-run and in-memory only. Never persisted.
  deferredPasswordMoves: [] as DeferredPasswordMove[],
  // Reverts accepted while a run is active. Applied at the next per-archive
  // boundary, discarded on hard stop or app error. Per-run, never persisted.
  deferredReverts: [] as number[],
  // One entry per queued archive, in queue order. The single source of truth
  // for live per-job progress; the scalar fields above mirror the primary
  // active job for the controls and the stop path.
  jobs: new Map<number, JobState>(),
  activeIds: new Set<number>(),
  concurrency: 1,
  concurrencySignal: Promise.resolve() as Promise<void>,
  signalConcurrency: () => {},
  jobSignal: Promise.resolve() as Promise<void>,
  signalJobs: () => {},
};

let resizeWorkers: () => void = () => {};

function resetConcurrencySignal(): void {
  let resolve!: () => void;
  engineState.concurrencySignal = new Promise<void>((done) => { resolve = done; });
  engineState.signalConcurrency = () => {
    resetConcurrencySignal();
    resolve();
  };
}

function setWorkerResizer(resize: () => void): void {
  resizeWorkers = resize;
}

export function setConcurrency(concurrency: number): void {
  if (engineState.concurrency === concurrency) return;
  engineState.concurrency = concurrency;
  engineState.signalConcurrency();
  resizeWorkers();
}

function resetJobSignal(): void {
  let resolve!: () => void;
  engineState.jobSignal = new Promise<void>((done) => { resolve = done; });
  engineState.signalJobs = () => {
    resetJobSignal();
    resolve();
  };
}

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
        message: `${del ? `Moving to ${category} failed` : "Restore failed"} (exit ${res.code}) for ${p.dest}: ${detail}${rollbackFailed ? "; some parts could not be rolled back" : "; all moved parts were rolled back"}`,
        level: "err",
      };
    }
    moved.push(p);
  }
  if (del) {
    await setArchiveStatus(id, "deleted");
  } else {
    await setArchiveStatus(id, "queued", null);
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

/**
 * Move a failed archive (and its parts) back to its original location under
 * scan_root. Validation runs at call time so a deferred revert sees current
 * state. No app wording goes to the archive's raw log; rejections are
 * reported to callers, which log them to run errors. Nothing is dropped.
 */
export async function performRevert(id: number): Promise<RevertResult> {
  const rejected = (message: string, level: "ok" | "err" = "err"): RevertResult =>
    ({ kind: "rejected", message, level });
  if (!Number.isInteger(id) || id <= 0) return rejected("Not found.");
  let row: {
    path: string;
    status: string;
    error_kind: string | null;
    parts: string;
    review_state: string | null;
    review_decision: string | null;
  } | null;
  try {
    row = await store.get1(
      "SELECT path, status, error_kind, parts, review_state, review_decision FROM archives WHERE id = ?",
      [id],
    );
  } catch {
    return rejected("Could not read the archive.");
  }
  if (!row) return rejected("Not found.");
  if (row.status !== "failed") return rejected("Archive is not in failed archives.");
  // Any failed kind is eligible, but only if it actually sits in failed_archives.
  const category = categoryForRow({
    status: row.status,
    error_kind: row.error_kind,
    review_state: row.review_state ?? null,
    review_decision: row.review_decision ?? null,
  });
  if (category !== "failed_archives/corrupted_archives" && category !== "failed_archives/other") {
    return rejected("Archive is not in failed archives.");
  }
  const rel = String(row.path);
  const rels = [rel, ...parseArchiveParts(row.parts)];
  if (rels.some((r) => !isSafeRel(r))) {
    return rejected("Stored path is unsafe; refusing to move it.");
  }
  if (isArchiveDownloading(id)) {
    return rejected("A download of this archive is in progress; wait for it to finish.");
  }
  let appRaw = "";
  try {
    appRaw = (await getSetting(app_dir_setting_key, "")) ?? "";
  } catch {
    return rejected("Could not read configuration.");
  }
  const appSpec = parseAppDir(appRaw);
  if (!appSpec) return rejected("rclone_extractor_app_dir is invalid.");
  let rc: Rclone;
  try {
    rc = await Rclone.fromSettings();
  } catch {
    return rejected("Could not read rclone configuration.");
  }
  const scanRoot = rc.root;
  const ref = { scope: "archive" as const, refId: id, kind: "extract" as const };
  let pairs: { src: string; dest: string }[];
  const moved: { src: string; dest: string }[] = [];
  try {
    pairs = rels.map((r) => ({
      src: categoryPath(appSpec, category, r),
      dest: `${scanRoot}/${r}`,
    }));
    // Source must be in failed_archives for every part.
    for (const p of pairs) {
      if ((await rc.existsFullPath(p.src)) !== true) {
        return rejected(`Failed-archive source is missing: ${p.src}.`);
      }
    }
    // REJECT if the original location is occupied; never overwrite.
    for (const p of pairs) {
      if ((await rc.existsFullPath(p.dest)) !== false) {
        return rejected(`A file now exists at ${p.dest}. Remove it before reverting.`);
      }
    }
    for (const p of pairs) {
      const res = await rc.moveToPath(p.src, p.dest, ref);
      if (res.code !== 0) {
        const detail =
          (res.tail || []).slice(-1)[0] ?? res.stderr.trim().split("\n").pop() ?? "unknown error";
        const rollbackFailed = await rollbackMoved(rc, moved, ref);
        return rejected(
          `Revert failed (exit ${res.code}) for ${p.dest}: ${detail}${rollbackFailed ? "; some parts could not be rolled back" : "; all moved parts were rolled back"}`,
        );
      }
      moved.push(p);
    }
  } catch (e) {
    const rollbackFailed = await rollbackMoved(rc, moved, ref);
    return rejected(`Revert failed: ${String(e)}${rollbackFailed ? "; some parts could not be rolled back" : "; all moved parts were rolled back"}`);
  }
  try {
    await store.run("UPDATE archives SET retry=TRUE WHERE id=? AND status='failed'", [id]);
    await setArchiveStatus(id, "queued", null);
  } catch (e) {
    return rejected(`Revert moved files but could not update the database: ${String(e)}`);
  }
  return { kind: "reverted" };
}

async function rollbackMoved(
  rc: Rclone,
  moved: { src: string; dest: string }[],
  ref: { scope: "archive"; refId: number; kind: "extract" },
): Promise<boolean> {
  let rollbackFailed = false;
  for (const done of [...moved].reverse()) {
    try {
      const back = await rc.moveToPath(done.dest, done.src, ref);
      if (back.code !== 0) rollbackFailed = true;
    } catch {
      rollbackFailed = true;
    }
  }
  return rollbackFailed;
}

/** Queue a revert while a run is active. At most one pending revert per archive. */
export function queueRevert(id: number): boolean {
  if (engineState.deferredReverts.includes(id)) return false;
  engineState.deferredReverts.push(id);
  return true;
}

/** Drop every pending revert and leave a short note in the run log. */
function discardDeferredReverts(reason: string): number {
  const n = engineState.deferredReverts.length;
  if (n === 0) return 0;
  engineState.deferredReverts = [];
  void insertLogLines(
    { scope: "run", refId: engineState.runId, kind: "main" },
    [`discarded ${n} queued revert(s) (${reason})`],
  ).catch(() => {});
  return n;
}

/** Apply all pending reverts. Safe to call at every archive boundary. */
export async function drainDeferredReverts(): Promise<void> {
  if (engineState.forceStop) return; // a hard stop discards the queue instead
  const pending = engineState.deferredReverts;
  if (pending.length === 0) return;
  engineState.deferredReverts = [];
  for (const id of pending) {
    try {
      const result = await performRevert(id);
      if (result.kind === "rejected") {
        await insertLogLines(
          { scope: "run", refId: engineState.runId, kind: "errors" },
          [`queued revert id=${id} rejected: ${result.message}`],
        ).catch(() => {});
      }
    } catch (e) {
      await insertLogLines(
        { scope: "run", refId: engineState.runId, kind: "errors" },
        [`queued revert id=${id} failed: ${String(e)}`],
      ).catch(() => {});
    }
  }
}

function requestCancel(): void {
  engineState.stopRequested = true;
  engineState.signalJobs();
  void setSetting("cancel", "1").catch((e) =>
    console.warn("could not persist cancel flag:", String(e)),
  );
}

// Soft stop: finish the current archive, then stop.
export function stopEngine(): void {
  if (!engineState.running && !engineState.starting) return;
  requestCancel();
}

/** Hard stop: kill the in-flight RcloneX process immediately. */
export function forceStopEngine(): void {
  if (!engineState.running && !engineState.starting) return;
  requestCancel();
  engineState.forceStop = true;
  discardDeferredPasswordMoves("hard stop");
  discardDeferredReverts("hard stop");
  killActiveProcs();
}

// Manual skips stay in memory so they remain eligible for the next run.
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

export function requestSkipArchive(id?: number): boolean {
  if (!engineState.running || engineState.stage !== "extracting") return false;
  const job = activeJobForSkip(id);
  if (!job || isCategoryMovePhase(job.phase)) return false;
  job.skipArchive = true;
  killActiveProcs(job.id);
  return true;
}

/** Toggle a queued archive from the queue panel. Never persisted. */
export function setQueuedSkip(id: number, skipped: boolean): boolean {
  const job = engineState.jobs.get(id);
  if (!job || job.status !== "queued") return false;
  job.queueSkipped = skipped;
  engineState.signalJobs();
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
  if (engineState.forceStop || (job.skipArchive && !isCategoryMovePhase(job.phase))) {
    throw new ArchiveSkipRequested();
  }
}

function now(): string {
  return new Date().toISOString();
}

type CategoryMove = Outcome & { sourceMissing: boolean };

function categoryMoveDetail(moved: CategoryMove): string {
  if (!moved.command) return moved.stderr;
  return [`$ ${moved.command}`, ...moved.tail, moved.stderr].filter(Boolean).join("\n");
}

function isMissingArchiveSource(outcome: Outcome): boolean {
  return outcome.code === 3 || outcome.code === 4 || /\b(?:404|not found|does not exist|no such file)\b/i.test(
    `${outcome.tail.join("\n")}\n${outcome.stderr}`,
  );
}

// A duplicate directory makes an otherwise valid path read as missing. Dedupe
// is best effort: a backend without duplicate names simply reports no work.
async function dedupeDirs(
  rc: Rclone,
  paths: (string | null | undefined)[],
  ref?: RcloneRef,
): Promise<void> {
  for (const path of paths) {
    if (!path) continue;
    try {
      const out = await rc.dedupeNewest(path, ref);
      if (out.code !== 0) {
        console.warn(`dedupe failed for ${path}: ${out.stderr.trim() || `exit ${out.code}`}`);
      }
    } catch (e) {
      console.warn(`dedupe failed for ${path}: ${String(e)}`);
    }
  }
}

async function dedupeTmp(
  rc: Rclone,
  tmpRoot: string,
  tmp: string,
  ref?: RcloneRef,
): Promise<void> {
  await dedupeDirs(rc, [tmpRoot, `${tmpRoot}/${extracted_data_dir}`, tmp], ref);
}

async function dedupeCategory(
  rc: Rclone,
  spec: AppDirSpec,
  category: Category,
  rels: string[],
  ref?: RcloneRef,
): Promise<void> {
  const app = appDirFull(spec);
  const base = `${app}/${category}`;
  const parents = [...new Set(rels.map(dirOfRel).filter(Boolean))];
  await dedupeDirs(rc, [app, base, ...parents.map((p) => `${base}/${p}`)], ref);
}

async function dedupeSourceDirs(
  rc: Rclone,
  rels: string[],
  ref?: RcloneRef,
): Promise<void> {
  const parents = [...new Set(rels.map(dirOfRel).filter(Boolean))];
  await dedupeDirs(rc, parents.map((p) => `${rc.root}/${p}`), ref);
}

async function moveRelsToCategory(
  rc: Rclone,
  spec: AppDirSpec,
  category: Category,
  rels: string[],
  ref: RcloneRef,
  onStats?: (stats: ExtractStats) => void,
): Promise<CategoryMove> {
  const sources = rels.map((rel) => `${rc.root}/${rel}`);
  await dedupeSourceDirs(rc, rels, ref);
  await dedupeCategory(rc, spec, category, rels, ref);
  for (let i = 0; i < rels.length; i++) {
    const rel = rels[i];
    if (!isSafeRel(rel)) {
      return {
        code: 1,
        tail: [],
        stderr: `unsafe archive path refused: ${JSON.stringify(rel)}`,
        command: "",
        sourceMissing: false,
      };
    }
    if ((await rc.existsFullPath(sources[i])) === false) {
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
  if (moved.code === 0) {
    await dedupeCategory(rc, spec, category, rels, ref);
    await dedupeSourceDirs(rc, rels, ref);
  }
  return { ...moved, sourceMissing: moved.code === 3 || moved.code === 4 };
}

export async function applyPendingReviewDecisions(): Promise<number> {
  const rows = await listPendingReviews();
  if (rows.length === 0) return 0;
  const appSpec = parseAppDir((await getSetting(app_dir_setting_key, "")) ?? "");
  if (!appSpec) return 0;
  const tmpSettings = await loadTmpDirSettings(appSpec);
  const tmpRoot = tmpSettings.spec ? tmpRootPath(tmpSettings.scanRoot, tmpSettings.spec) : "";
  const tmpTop = tmpSettings.spec ? tmpTopSegment(tmpSettings.spec) : null;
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
        await dedupeTmp(rc, tmpRoot, dataPath, ref);
        let promotedTmp = false;
        if (dataPath && (await rc.existsFullPath(dataPath)) === true) {
          const promoted = await rc.promote(rel, dataPath, ref, tmpTop);
          if (promoted.code !== 0) {
            await markReviewApplied(row.id, "failed", "promote");
            applied++;
            continue;
          }
          promotedTmp = dataPath === tmpExtractedDataDir(tmpRoot ?? "", row.id);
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
          await markReviewApplied(row.id, "partially_extracted", null);
          if (promotedTmp && tmpRoot) await rc.purge(tmpExtractedDataDir(tmpRoot, row.id), ref);
        }
      } else {
        const dataPath = String(row.review_data_path ?? "");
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
        if (dataPath) await rc.purge(dataPath, ref);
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

/** Delay between extraction start and the in-flight temp-tree check, in minutes. */
export const inspection_delay_default = 10;

export function parseInspectionDelayMinutes(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n > 1440) return null;
  return n;
}

// Test-only seam: the real setting is whole minutes, so tests drive the timer
// with a short duration instead of waiting. Production always uses null.
let testInspectionDelayMs: number | null = null;
export function setInspectionDelayForTests(ms: number | null): void {
  testInspectionDelayMs = ms;
}

function inspectionDelayMs(raw: string | undefined): number {
  return (testInspectionDelayMs ??
    (parseInspectionDelayMinutes(raw) ?? inspection_delay_default) * 60_000);
}

export function clampConcurrency(raw: string | undefined): number {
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
  await dedupeCategory(rc, spec, category, rels);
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
  await setArchiveStatus(archiveId, "done", null);
  await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [archiveId]);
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
     WHERE a.status='processing' AND a.id IN (${ph})`,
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
// 'processing' forever (boot/start recovery only runs at those moments).
let recheckPending = false;

/**
 * Close runs left unfinished by a previous process and re-queue archives left
 * mid-extraction so they never sit in 'processing' forever.
 *
 * A killed run is one the host stopped: a run row with no finish time left
 * behind by a process that did not finalize (crash, SIGKILL, OOM, or a
 * signal handler that exits early). `reason` is recorded on the run so the
 * Progress and Logs pages can show why it was killed.
 */
export async function recoverStale(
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
    // A run row starts without a heartbeat; use its start time until the first touch.
    const base = r.last_touch_at ?? r.started_at ?? "";
    if (base < cutoffIso) staleRunIds.push(Number(r.id));
    else freshPeer = true;
  }
  const processing = await store.query<{ id: number | string; last_run_id: number | null }>(
    "SELECT id, last_run_id FROM archives WHERE status='processing'",
  );
  const staleSet = new Set(staleRunIds);
  const owned = processing.filter((a) => {
    const rid = Number(a.last_run_id ?? 0);
    if (rid) return staleSet.has(rid);
    // Untagged rows have no owner signal. Reclaim only when nothing is live.
    return !freshPeer;
  });
  const n = owned.length;
  if (owned.length > 0) {
    const ownedIds = owned.map((a) => Number(a.id));
    if (settleCategory) {
      const settled = await settleCategoryMovedArchives(ownedIds);
      if (settled > 0) {
        console.log(`recoverStale: finalized ${settled} archive(s) already in a category as done`);
      }
    }
    for (const id of ownedIds) await setArchiveStatus(id, "queued", null, ["done"]);
  }
  if (freshPeer && !recheckPending) {
    recheckPending = true;
    const t = setTimeout(() => {
      recheckPending = false;
      void recoverStale(reason, excludeRunId, settleCategory).catch(() => {});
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
  return recoverStale(reason, -1, true);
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
  engineState.archiveInFlight = false;
  engineState.deferredPasswordMoves = [];
  engineState.deferredReverts = [];
  engineState.currentScanRoot = "";
  engineState.jobs = new Map();
  resetConcurrencySignal();
  resetJobSignal();
  engineState.activeIds = new Set();
  engineState.concurrency = 1;
  resizeWorkers = () => {};

  // One settings read at run start. Everything the engine consumes is pinned
  // to this snapshot; a config edit during the run applies from the next run.
  const cfg = await allSettings();
  const pathProblems = validateRunPaths(cfg, await configuredRemoteNames());
  if (pathProblems.length) {
    engineState.lastError = pathProblems.map((problem) => problem.message).join(" ");
    engineState.stage = "idle";
    engineState.starting = false;
    engineState.running = false;
    return;
  }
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

  const fail = (msg: string, detail?: string, prependCommand = true) => {
    const command = prependCommand ? engineState.currentCommand : "";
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
    discardDeferredReverts(code);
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
  // Backstop for flags that bypassed the config form (hand-edited settings):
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
    const recovered = await recoverStale(undefined, runRowId, true);
    if (recovered > 0) {
      console.log(`resumed ${recovered} stale archive(s)`);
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
    const appRel = appDirRel(appSpec, scanRoot);
    const reuseListing = (cfg["reuse_archive_listing"] ?? "1") === "1";
    let listing = reuseListing ? await getListing(scanRoot) : null;
    if (!reuseListing) logger.info("building a fresh archive listing");
    const scanRows: FoundArchive[] = [];
    let skippedUnsafe = 0;
    let listed: Awaited<ReturnType<Rclone["list"]>> | null = null;
    if (!listing) {
      setActivity("Listing archives");
      logger.info("listing archives without size filters");
      listed = await rc.list(async (rel, size) => {
        await touchRun(runRowId);
        if (await cancelRequestedCached()) return false;
        // A hostile or corrupt remote could return paths that escape the scan
        // tree ("..", absolute paths, empty segments). Never touch those.
        if (!isSafeRel(rel)) {
          skippedUnsafe++;
          return;
        }
        if (isAppDirPath(rel, appSpec, scanRoot)) return;
        if (isTmpDirPath(rel, tmpSpec)) return;
        scanRows.push({ path: rel, size });
      });
    } else {
      setActivity("Reusing stored listing");
      logger.info(`reusing stored listing for ${scanRoot || "(no scan root)"}`);
    }

    if (skippedUnsafe > 0) {
      warn(`listing skipped ${skippedUnsafe} unsafe path(s) from the remote`);
    }
    if (listed) {
      const cancelRequested =
        engineState.forceStop ||
        engineState.stopRequested ||
        (await getSetting("cancel", "0")) === "1";
      if (listed.stderr.trim()) {
        warn(`listing stderr: ${listed.stderr.trim()}`);
      }
      if (!cancelRequested && listed.streamError) {
        const msg = "listing stream failed";
        errorKind = "listing_failed";
        fail(
          msg,
          `$ ${listed.command}\n${listed.streamError}\n${listed.stderr}`.trim(),
        );
        throw new Error(`${msg}: ${listed.streamError}`);
      }
      if (!cancelRequested && listed.code !== 0) {
        const msg = `listing failed (exit ${listed.code})`;
        errorKind = "listing_failed";
        fail(msg, `$ ${listed.command}\n${listed.stderr}`.trim());
        throw new Error(msg);
      }
      if (cancelRequested || listed.stopped) {
        logger.info("listing stopped; stored listing left unchanged");
      } else {
        listing = await replaceListing(scanRoot, scanRows);
        logger.info(`listing complete: ${scanRows.length} archive(s) stored`);
      }
    }
    if (!listing) {
      listing = { id: -1, scan_root: scanRoot, prefix: "", next_index: 0 };
    }

    engineState.stage = "queueing";
    setActivity("Building queue");
    const sortBy = (cfg["sort_by"] ?? "path") === "size" ? "size" : "path";
    const sortDesc = (cfg["sort_dir"] ?? "asc") === "desc";
    const items = await listingItems(listing.id);
    const retryRows = await store.query<{ id: number | string; path: string; size: number | string; parts: string }>(
      "SELECT id, path, size, parts FROM archives WHERE retry=TRUE AND status IN ('queued','failed') ORDER BY updated_at DESC",
    );
    const retryPaths = new Set(retryRows.map((row) => row.path));

    const selectedArchiveTypes = parseSelectedArchiveTypes(cfg["archive_types"]);
    const candidates = items
      .filter((item) => !retryPaths.has(item.path))
      .filter((item) => !excludedStatuses.has(item.status))
      .filter((item) => (maxArchiveSize > 0 ? item.size <= maxArchiveSize : true))
      .filter((item) => (minArchiveSize > 0 ? item.size >= minArchiveSize : true))
      .filter((item) => {
        const type = archiveTypeOf(item.path);
        return type !== null && selectedArchiveTypes.has(type);
      })
      .filter((item) => {
        const volume = archiveVolumeOf(item.path);
        return !volume || volume.first;
      })
      .filter((item) => {
        if (!isSafeRel(item.path)) return false;
        if (!appRel) return true;
        return item.path !== appRel && !item.path.startsWith(`${appRel}/`);
      })
      .sort((a, b) => {
        const byPath = a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
        const primary = sortBy === "size" ? a.size - b.size || byPath : byPath;
        return sortDesc ? -primary : primary;
      });
    const rows: QueuedRow[] = await queueArchives(items, candidates.slice(0, queueMax));
    // Re-queued rows are re-scanned from their original location, ahead of ordinary work.
    const retryJobs: (QueuedRow & { priority: true })[] = retryRows.filter((row) => isSafeRel(row.path)).map((row) => ({
      id: Number(row.id), path: row.path, size: Number(row.size), parts: row.parts, priority: true,
    }));
    for (const retry of retryJobs) {
      const current = await store.get1<{ status: string }>("SELECT status FROM archives WHERE id=?", [retry.id]);
      if (current?.status === "failed") await setArchiveStatus(retry.id, "queued");
    }
    const retryIds = new Set(retryJobs.map((job) => job.id));
    const ordinaryRows = rows.filter((job) => !retryIds.has(Number(job.id)));
    rows.length = 0;
    rows.push(...retryJobs, ...ordinaryRows);
    const uniqueRows = rows;

    await store.run("UPDATE runs SET total=? WHERE id=?", [uniqueRows.length, runRowId]);
    engineState.total = uniqueRows.length;
    logger.info(`queue size ${uniqueRows.length}`);

    engineState.stage = "extracting";
    setActivity("");

    // Per-worker runners. Each points at this run's private conf snapshot;
    // a worker binds its runner to the job in flight so a targeted skip kills
    // only that job's processes.
    const makeRunners = async () => {
      const rc = await Rclone.fromSettings(logger, runConf ? { confPath: runConf } : {});
      // Separate listing runner for the timed in-flight check: it never has a
      // proc owner, so a targeted skip cannot interrupt a half-finished list.
      const inspect = await Rclone.fromSettings(logger, runConf ? { confPath: runConf } : {});
      return { rc, inspect };
    };

    engineState.concurrency = clampConcurrency(cfg["concurrency"] ?? "1");
    logger.info(`concurrency=${engineState.concurrency}`);

    uniqueRows.forEach((row, order) => {
      const id = Number(row.id);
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
        queueSkipped: false,
        parts: parseArchiveParts(row.parts),
        finishedAt: "",
        ...("priority" in row && row.priority ? { priority: true } : {}),
      });
    });

    const claimNext = (): JobState | undefined => {
      const queued = [...engineState.jobs.values()].filter((job) => job.status === "queued" && !job.queueSkipped);
      queued.sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)) || a.order - b.order);
      for (const job of queued) {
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
    // Same single-flight guarantee for deferred reverts.
    let revertDrainChain: Promise<void> = Promise.resolve();
    const drainRevertOnce = (): Promise<void> => {
      revertDrainChain = revertDrainChain.then(() => drainDeferredReverts()).catch(() => {});
      return revertDrainChain;
    };

    const processArchive = async (
      job: JobState,
      rc: Rclone,
      inspect: Rclone,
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
      // Defense in depth: stored paths must still be safe when passed to
      // RcloneX. Fail them instead of executing.
      if (!isSafeRel(rel)) {
        await setArchiveStatus(row.id, "failed", "unsafe_path");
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
      const archiveSource = `${rc.root}/${rel}`;
      job.phase = "";
      job.stats = null;
      engineState.activeIds.add(job.id);
      // Persist before the first binary starts so a crash/kill still leaves
      // "which archive was in flight" behind for the Progress page.
      void store
        .run("UPDATE runs SET last_archive=? WHERE id=?", [rel, runRowId])
        .catch(() => {});
      await setArchiveStatus(row.id, "processing", null);
      await markRunTouch(Number(row.id), runRowId);
      logger.info(`archive #${row.id} started: ${rel}`);

      const tmp = tmpExtractedDataDir(tmpRoot, row.id);
      const archiveTmpDir = tmp;
      const ref = { scope: "archive" as const, refId: row.id, kind: "extract" as const };
      // Stamp the stage onto each runner so each command marker in this
      // archive's log reads stage -> command -> native output. The inspection
      // runner has no proc owner, so a targeted skip cannot interrupt it.
      const setStage = (label: string) => {
        setActivity(label, job);
        rc.stage = label;
        inspect.stage = label;
      };
      let result: "done" | "failed" | "skipped" = "failed";
      let settledInCategory = false;
      let tmpPurged = false;
      let reviewParked = false;
      let extractionDone = false;
      let partialVerdict: PartialSkipVerdict | null = null;
      let partialTimer: ReturnType<typeof setTimeout> | null = null;
      const clearPartialTimer = () => {
        if (partialTimer !== null) {
          clearTimeout(partialTimer);
          partialTimer = null;
        }
      };
      const purgeTmp = async (reason: string): Promise<void> => {
        if (tmpPurged) return;
        setStage("Cleaning up");
        try {
          const purged = await rc.purge(archiveTmpDir, ref);
          if (purged.code !== 0) {
            warn(
              `temp purge failed (${reason}): ${archiveTmpDir} [$ ${purged.command}] ${purged.stderr.trim() || "unknown error"}`,
            );
          } else {
            tmpPurged = true;
          }
        } catch (e) {
          warn(`temp purge failed (${reason}): ${String(e)}`);
        } finally {
          setStage("");
        }
      };
      const moveToCategory = (category: Category, label: string) => {
        job.category = category;
        setStage(movingToCategoryPhase(category));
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
          job.category = undefined;
          await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [row.id]);
          await setArchiveStatus(row.id, "failed", "source_missing");
          fail(
            `source missing while moving skipped archive: ${rel}`,
            categoryMoveDetail(moved),
            false,
          );
          result = "failed";
        } else if (moved.code !== 0) {
          job.category = "failed_archives/other";
          await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [row.id]);
          await setArchiveStatus(row.id, "failed", "other");
          fail(`category move failed: ${rel}`, categoryMoveDetail(moved));
          result = "failed";
        } else {
          await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [row.id]);
          await setArchiveStatus(row.id, "auto_skipped", reason);
          warn(`skipped (${reason}): ${rel} [${detail}]`);
          result = "skipped";
        }
      };
      const finalizeFailed = async (
        category: Category,
        errorKind: string,
        detail: string,
      ) => {
        const moved = await withRetries(
          job,
          policy,
          () => moveRelsToCategory(
            rc,
            appSpec,
            category,
            [rel, ...job.parts],
            ref,
            statsTracker(runRowId, job),
          ),
          {
            label: `move ${rel} to ${category}`,
            log: (line) => logger.info(line),
            retryable: (outcome) => !outcome.sourceMissing,
          },
        );
        await markRunTouch(Number(row.id), runRowId);
        await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [row.id]);
        const kind = moved.sourceMissing ? "source_missing" : errorKind;
        job.category = kind === "source_missing" ? undefined : category;
        await setArchiveStatus(row.id, "failed", kind);
        fail(
          `${errorKind}: ${rel}`,
          detail || categoryMoveDetail(moved),
        );
        result = "failed";
      };
      const finalizeDone = async (category: Category) => {
        throwIfSkipArchive(job);
        const moved = await moveToCategory(category, `move`);
        await markRunTouch(Number(row.id), runRowId);
        job.skipArchive = false;
        if (moved.sourceMissing) {
          job.category = undefined;
          await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [row.id]);
          await setArchiveStatus(row.id, "failed", "source_missing");
          fail(
            `source missing while finalizing archive: ${rel}`,
            categoryMoveDetail(moved),
            false,
          );
          result = "failed";
        } else if (moved.code !== 0) {
          job.category = "failed_archives/other";
          await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [row.id]);
          await setArchiveStatus(row.id, "failed", "other");
          fail(`category move failed: ${rel}`, categoryMoveDetail(moved));
          result = "failed";
        } else {
          await purgeTmp("promoted");
          await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [row.id]);
          await setArchiveStatus(row.id, "done", null);
          logger.info(`done: ${rel}`);
          result = "done";
        }
      };
      // Park a failed extraction's tree for manual review when its output is
      // nearly the size of the archive.
      const finalizeAwaitingReview = async (total: number, extracted: number) => {
        const failed = Math.max(0, total - extracted);
        await store.run(
          "UPDATE archives SET files_total=?, files_extracted=?, files_failed=?, updated_at=? WHERE id=?",
          [total, extracted, failed, now(), row.id],
        );
        throwIfSkipArchive(job);
        const dataPath = tmp;
        reviewParked = true;
        const placed = await setAwaitingReview(
          row.id,
          { total, extracted, failed },
          dataPath,
          runRowId,
        );
        if (placed) {
          await store.run("UPDATE archives SET retry=FALSE WHERE id=?", [row.id]);
          job.category = undefined;
          await setArchiveStatus(row.id, "awaiting_review", null);
          await markRunTouch(Number(row.id), runRowId);
          logger.info(`awaiting review: ${rel}`);
          result = "done";
        } else {
          await finalizeDone("complete_extraction");
        }
      };

      try {
        if (job.priority) {
          await dedupeSourceDirs(rc, [rel, ...job.parts], ref);
          const source = `${rc.root}/${rel}`;
          if ((await rc.existsFullPath(source)) !== true) {
            await finalizeFailed("failed_archives/other", "source_missing", `reverted archive source is missing: ${rel}`);
            return;
          }
          for (const part of job.parts) {
            if ((await rc.existsFullPath(`${rc.root}/${part}`)) !== true) {
              await finalizeFailed("failed_archives/other", "source_missing", `reverted archive part is missing: ${part}`);
              return;
            }
          }
        }
        setStage("Extracting");
        await dedupeTmp(rc, tmpRoot, tmp, ref);
        const runPartialInspection = async () => {
          if (extractionDone || partialVerdict || job.skipArchive) return;
          setStage("Inspecting extracted files");
          const partialStats = createArchiveStats();
          try {
            const listed = await inspect.listPath(
              tmp,
              (p, size) => addArchiveEntry(partialStats, p, size),
              false,
              ref,
            );
            if (extractionDone || partialVerdict || job.skipArchive) return;
            if (listed.code !== 0 || listed.streamError || partialStats.total === 0) return;
            const reason = classifyArchive(partialStats);
            if (!reason) return;
            partialVerdict = {
              reason,
              detail: `in-flight: ${describeArchiveStats(partialStats)}`,
            };
            logger.info(`in-flight inspection skipped ${rel}: ${reason}`);
            // Only this job's extractor is killed; no retries after a verdict.
            killActiveProcs(job.id);
          } catch (e) {
            warn(`in-flight inspection failed for ${rel}: ${String(e)}`);
          } finally {
            if (!partialVerdict) setStage("Extracting");
          }
        };
        const delayMs = inspectionDelayMs(cfg["inspection_delay_minutes"]);
        if (delayMs > 0) {
          partialTimer = setTimeout(() => {
            void runPartialInspection();
          }, delayMs);
        }
        const ex = await withRetries(
          job,
          policy,
          () =>
            rc.extract(
              rel,
              tmp,
              ref,
              statsTracker(runRowId, job),
              rclonexFlags,
              rclonexEnv,
              archiveSource,
            ),
          {
            label: `extract ${rel}`,
            log: (line) => logger.info(line),
            // Passwords and a verdict from the in-flight check are terminal.
            retryable: (outcome) =>
              !partialVerdict &&
              !password_error.test(`${outcome.tail.join("\n")}\n${outcome.stderr}`) &&
              !isMissingArchiveSource(outcome),
          },
        );
        clearPartialTimer();
        extractionDone = true;
        setStage("");
        throwIfSkipArchive(job);

        const verdict = partialVerdict as PartialSkipVerdict | null;
        if (verdict) {
          await finalizeSkip(verdict.reason, verdict.detail);
        } else if (ex.code !== 0) {
          const all = `${ex.tail.join("\n")}\n${ex.stderr}`;
          if (password_error.test(all)) {
            await finalizeSkip("password", `$ ${ex.command}`);
          } else if (isMissingArchiveSource(ex)) {
            await finalizeFailed("failed_archives/other", "source_missing", "");
            await markRunTouch(Number(row.id), runRowId);
            warn(`archive source missing during extraction: ${rel}`);
            result = "failed";
          } else if (ex.extractResult?.kind === "stopped") {
            await finalizeFailed(
              "failed_archives/other",
              "extract",
              `$ ${ex.command}\n${ex.tail.join("\n")}\nstopped after ${ex.extractResult.files} files`,
            );
          } else {
            // All retries are exhausted. Compare the bytes actually present
            // in the temp tree with the archive size recorded at scan time.
            const failStats = createArchiveStats();
            let extractedBytes = 0;
            const listed = await inspect
              .listPath(
                tmp,
                (p, size) => {
                  addArchiveEntry(failStats, p, size);
                  extractedBytes += size;
                },
                false,
                ref,
              )
              .catch(() => null);
            const archiveRow = await store.get1<{ size: number }>(
              "SELECT size FROM archives WHERE id=?",
              [job.id],
            );
            const listedSize = await archiveTotalSize(rel, job.parts);
            const archiveSize = listedSize > 0 ? listedSize : Number(archiveRow?.size ?? 0);
            const enough =
              listed !== null &&
              listed.code === 0 &&
              !listed.streamError &&
              archiveSize > 0 &&
              extractedBytes / archiveSize > 0.95;
            if (enough) {
              await finalizeAwaitingReview(failStats.total, failStats.total);
            } else {
              await finalizeFailed(
                "failed_archives/corrupted_archives",
                "corrupted",
                `$ ${ex.command}\n${ex.tail.join("\n")}\nextracted ${extractedBytes} of ${archiveSize} bytes`,
              );
            }
          }
        } else {
          if (
            ex.extractResult?.kind === "extracted" ||
            ex.extractResult?.kind === "would-extract"
          ) {
            logger.info(`extracted ${ex.extractResult.files} files: ${rel}`);
          }
          let postSkip: SkipReason | null = null;
          const exStats = createArchiveStats();
          setStage("Inspecting extracted files");
          const listOut = await rc.listPath(
            tmp,
            (p, size) => addArchiveEntry(exStats, p, size),
            false,
            ref,
          );
          setStage("");
          throwIfSkipArchive(job);
          const listFailed = Boolean(listOut.streamError) || listOut.code !== 0;
          if (listFailed) {
            warn(
              `post-extraction listing failed for ${rel} [$ ${listOut.command}]; continuing unclassified`,
            );
          } else {
            postSkip = classifyArchive(exStats);
          }
          if (postSkip) {
            const category = categoryForSkip(postSkip);
            const parent = dirOfRel(rel);
            const baseName = baseNameOf(rel);
            const treeRel = parent ? `${parent}/${stem(baseName)}` : stem(baseName);
            job.category = category;
            setStage(movingToCategoryPhase(category));
            await dedupeCategory(rc, appSpec, category, [treeRel], ref);
            await rc.moveToPath(tmp, categoryPath(appSpec, category, treeRel), ref);
            setStage("");
            await finalizeSkip(postSkip, `extracted tree: ${describeArchiveStats(exStats)}`);
          } else {
            setStage("Moving to destination");
            await dedupeTmp(rc, tmpRoot, tmp, ref);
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
              await dedupeSourceDirs(rc, [rel], ref);
              await finalizeDone("complete_extraction");
            }
          }
        }
      } catch (e) {
        if (e instanceof ArchiveSkipRequested) {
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
            job.category = undefined;
            await setArchiveStatus(row.id, "queued", null, [
              "done",
              "auto_skipped",
              "partially_extracted",
              "failed",
            ]);
          }
          await markRunTouch(Number(row.id), runRowId);
          if (settledInCategory) {
            job.category = "complete_extraction";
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
        clearPartialTimer();
        extractionDone = true;
        engineState.activeIds.delete(job.id);
        logger.info(
          `archive #${row.id} ${settledInCategory ? "done" : engineState.forceStop ? "re-queued" : result}: ${rel}`,
        );
        if (engineState.forceStop) {
          if (!settledInCategory) {
            await setArchiveStatus(row.id, "queued", null, [
              "done",
              "auto_skipped",
              "partially_extracted",
              "failed",
            ]);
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

    type WorkerSlot = { promise: Promise<void> };
    const workers = new Set<WorkerSlot>();
    let workersToRetire = 0;
    let remainingJobs = engineState.jobs.size;

    let addWorker!: () => void;
    let runWorker!: () => Promise<void>;

    const adjustWorkers = () => {
      if (engineState.stopRequested || engineState.forceStop) {
        workersToRetire = workers.size;
        engineState.signalConcurrency();
        return;
      }
      const target = engineState.concurrency;
      const desired = Math.min(target, remainingJobs);
      workersToRetire = Math.max(0, workers.size - desired);
      while (workers.size < desired) addWorker();
      if (workersToRetire > 0) engineState.signalConcurrency();
    };

    runWorker = async () => {
      const { rc, inspect } = await makeRunners();
      while (true) {
        if (
          engineState.stopRequested ||
          engineState.forceStop ||
          (await cancelRequestedCached())
        ) {
          break;
        }
        if (workersToRetire > 0) {
          workersToRetire--;
          break;
        }
        await applyPendingReviewDecisions();
        const nextJob = claimNext();
        if (!nextJob) {
          if (remainingJobs === 0) break;
          await Promise.race([
            engineState.jobSignal.then(() => "jobs" as const),
            engineState.concurrencySignal.then(() => "concurrency" as const),
          ]);
          continue;
        }
        const job = nextJob;
        // Clear-queues maintenance may have removed this row while the run was
        // in flight. Treat it as terminal and move to the next queued archive.
        const current = await store.get1<{ status: string }>(
          "SELECT status FROM archives WHERE id=?",
          [job.id],
        );
        if (!current || current.status !== "queued") {
          logger.info(`skipping ${job.rel} (queue cleared)`);
          job.status = "skipped";
          remainingJobs--;
          adjustWorkers();
          continue;
        }
        job.phase = "";
        job.stats = null;
        engineState.activeIds.add(job.id);
        rc.setProcOwner(job.id);
        rc.onCommand = (command) => persistCommand(command, job);
        refreshPrimaryMirror();
        try {
          await processArchive(job, rc, inspect);
        } finally {
          engineState.activeIds.delete(job.id);
          rc.setProcOwner(null);
          refreshPrimaryMirror();
          await drainOnce();
          await drainRevertOnce();
          remainingJobs--;
          engineState.signalJobs();
          adjustWorkers();
        }
      }
    };

    addWorker = () => {
      const slot: WorkerSlot = { promise: Promise.resolve() };
      workers.add(slot);
      slot.promise = runWorker().finally(() => {
        workers.delete(slot);
        adjustWorkers();
      });
      void slot.promise.catch(() => {});
    };

    setWorkerResizer(adjustWorkers);
    adjustWorkers();
    while (workers.size > 0) {
      await Promise.race([...workers].map((worker) => worker.promise));
    }
    setWorkerResizer(() => {});

    // A move accepted after the last per-archive drain (or with no archives
    // at all) would otherwise be lost when this run finalizes.
    await drainDeferredPasswordMoves();
    await drainDeferredReverts();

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
    resizeWorkers = () => {};
    engineState.starting = false;
    engineState.currentCommand = "";
    engineState.activity = "";
    engineState.stopRequested = false;
    engineState.forceStop = false;
    engineState.archiveInFlight = false;
    engineState.signalJobs();
  }
}
