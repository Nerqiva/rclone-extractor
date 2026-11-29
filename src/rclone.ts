import { writeFileSync, renameSync, chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { getSetting, allSettings } from "./db";
import { baseNameOf } from "./domain";
import {
  isSupported,
  isArchiveVolumePart,
  isSafeRel,
  trashArchivePath,
  archiveIncludePatterns,
  isAbsoluteRemotePath,
  type TrashDirSpec,
} from "./archive";
import { type SweepResult, TMP_RUN_DIR_RE, RESUME_DIR } from "./tmpdir";
import {
  RCLONE_CONF,
  RCLONE_CONF_PATH,
  RCLONE_CONF_FALLBACK_DIR,
  RCLONE_CONF_FALLBACK_PATH,
  RCLONE_BIN,
  RCLONEX_BIN,
  DATA_DIR,
} from "./config";
import { normalizeRcloneConf } from "./rcloneconf";
import { EXTRA_FLAG_FIELDS, extraFlagKey, parseExtraFlags } from "./extraflags";
import { insertLogLines, commandMarker } from "./log";
import type { Logger } from "./log";

type SpawnError = Error & { code?: string };

/**
 * Map Bun's raw posix_spawn errors onto a single actionable message. The raw
 * ENOEXEC ("unknown error, posix_spawn 'rclone'") is unusable in a deploy log,
 * so callers get the probable cause and the fix (matching arch, or the
 * RCLONE_BIN/RCLONEX_BIN env var).
 */
function describeSpawnError(
  e: unknown,
  bin: string,
  binEnv: string = "RCLONE_BIN",
): string {
  const err = (e ?? {}) as SpawnError;
  const code = err.code ?? "";
  let hint: string;
  switch (code) {
    case "ENOEXEC":
      hint =
        "the binary is built for a different CPU architecture or is corrupt (e.g. an arm64 container holding an amd64 rclone)";
      break;
    case "ENOENT":
      hint = "the binary is not installed or not on PATH";
      break;
    case "EACCES":
      hint = "the binary is not executable";
      break;
    case "ENOTDIR":
      hint = "a path component of the binary is not a directory";
      break;
    default:
      hint = String(err.message ?? e ?? "unknown error");
  }
  return (
    `could not start ${binEnv === "RCLONEX_BIN" ? "rclonex" : "rclone"} (${code || "unknown error"}): ${hint}. ` +
    `bin=${bin}. Install the build matching this CPU architecture or set ${binEnv} to a full path.`
  );
}

// Children get a minimal env: the app's own secrets (APP_PASSWORD,
// SECRET_KEY, DATABASE_URL) must never leak into rclone/rclonex processes.
// RCLONE_* is passed through. Users may configure rclone entirely through
// the environment (RCLONE_CONFIG_<remote>_*).
function minimalEnv(): Record<string, string> {
  const keep = [
    "PATH", "HOME", "TMPDIR", "TZ", "LANG",
    "SystemRoot", "SystemDrive", "USERPROFILE", "TEMP", "TMP",
  ];
  const out: Record<string, string> = {};
  for (const k of keep) {
    const v = process.env[k];
    if (v) out[k] = v;
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("RCLONE_") && v !== undefined) out[k] = v;
  }
  return out;
}

/** An error from the OS trying to start a binary, as opposed to a bad exit. */
export type SpawnFailure = Error & { spawnFailure?: boolean };

export function isSpawnFailure(e: unknown): boolean {
  return Boolean((e as SpawnFailure | null)?.spawnFailure);
}

function spawnBinary(
  bin: string,
  args: string[],
  options: {
    stdout: "pipe";
    stderr: "pipe" | "ignore";
    stdin?: "pipe" | "inherit" | "ignore";
    env?: Record<string, string | undefined>;
    cwd?: string;
    track?: "download";
    /** Archive job id whose binary this is; lets a skip kill only its processes. */
    owner?: number;
  },
) {
  try {
    const { track, owner, ...spawnOptions } = options;
    const proc = Bun.spawn([bin, ...args], {
      ...spawnOptions,
      env: { ...minimalEnv(), ...(options.env ?? {}) },
    });
    const tracked = track === "download" ? downloadProcs : activeProcs;
    tracked.add(proc);
    if (owner !== undefined) {
      let owned = procsByOwner.get(owner);
      if (!owned) procsByOwner.set(owner, (owned = new Set()));
      owned.add(proc);
    }
    void proc.exited.finally(() => {
      tracked.delete(proc);
      if (owner !== undefined) {
        const owned = procsByOwner.get(owner);
        owned?.delete(proc);
        if (owned?.size === 0) procsByOwner.delete(owner);
      }
    });
    return proc;
  } catch (e) {
    // Error text only; the binary name decides which env var we suggest.
    const binEnv = bin.includes("rclonex") ? "RCLONEX_BIN" : "RCLONE_BIN";
    const wrapped = new Error(describeSpawnError(e, bin, binEnv)) as SpawnFailure & {
      code?: string;
    };
    // Keep the original posix_spawn code so callers can format it without
    // nesting the already-friendly message inside itself.
    wrapped.code = (e as { code?: string } | undefined)?.code;
    wrapped.spawnFailure = true;
    throw wrapped;
  }
}

export type ExtractResult =
  | { kind: "extracted"; files: number }
  | { kind: "would-extract"; files: number }
  | { kind: "stopped"; files: number };

export type Outcome = {
  code: number;
  tail: string[];
  stderr: string;
  command: string;
  extractResult?: ExtractResult;
};

export type ListOutcome = Outcome & {
  stopped: boolean;
  streamError?: string;
};

/** Client-side scan-listing filters pushed into `lsf` args (bytes). */
export type ScanListFilter = {
  minSizeBytes?: number;
  maxSizeBytes?: number;
};

export type ArchiveListOutcome = Outcome & {
  streamError?: string;
};

export type ArchiveEntry = {
  path: string;
  size: number;
};

export type ExtractStats = {
  bytesDone: number;
  bytesTotal: number;
  /** 0-100, or null when rclone reports the percentage as "-". */
  percent: number | null;
  /** Bytes per second, or null when the rate cannot be determined. */
  speedBytesPerSec: number | null;
  /** Raw rclone ETA string ("43s", "1m30s"), or "" when unknown/"-". */
  etaText: string;
};

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
  pib: 1024 ** 5,
  eib: 1024 ** 6,
};

function sizeToBytes(value: string, unit: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n * (SIZE_UNITS[unit.toLowerCase()] ?? 1);
}

/**
 * Parse one line of rclone's `--stats-one-line` output, e.g.
 *   "2026/11/08 12:00:00 INFO  :   512.345 MiB / 1.000 GiB, 50%, 12.3 MiB/s, ETA 43s"
 * The line may or may not carry rclone's usual date/level prefix, and may end
 * with an "(xfr#1/1)" suffix. Returns null for anything that is not a stats line.
 */
export function parseStatsLine(line: string): ExtractStats | null {
  const m =
    /([\d.]+)\s*(EiB|PiB|TiB|GiB|MiB|KiB|B)\s*\/\s*([\d.]+)\s*(EiB|PiB|TiB|GiB|MiB|KiB|B),\s*(?:(\d+)%|-(?:%)?),\s*([\d.]+)\s*(EiB|PiB|TiB|GiB|MiB|KiB|B)\/s,\s*ETA\s+([^\s,("']+)/i.exec(
      line,
    );
  if (!m) return null;
  const eta = m[8] === "-" ? "" : m[8];
  return {
    bytesDone: sizeToBytes(m[1], m[2]),
    bytesTotal: sizeToBytes(m[3], m[4]),
    percent: m[5] === undefined ? null : Number(m[5]),
    speedBytesPerSec: sizeToBytes(m[6], m[7]),
    etaText: eta,
  };
}

/**
 * Parse one rclonex extraction result line, with or without the CLI's
 * date/level prefix and archive subject. Returns null for unrelated lines.
 */
export function parseExtractResultLine(line: string): ExtractResult | null {
  const message = line
    .replace(
      /^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}\s+(?:NOTICE|INFO|WARNING)\s*:\s*/,
      "",
    )
    .trim();
  const m = /^(?:.*?:\s*)?(Extracted|Would extract|Extraction stopped after)\s+(\d+)\s+files$/i.exec(
    message,
  );
  if (!m) return null;
  const files = Number(m[2]);
  const verb = m[1].toLowerCase();
  if (verb === "extracted") return { kind: "extracted", files };
  if (verb === "would extract") return { kind: "would-extract", files };
  return { kind: "stopped", files };
}

export type RcloneRef = {
  scope: "archive";
  refId: number;
  kind: "extract";
};

function quoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

const SENSITIVE_FLAG = /(pass|secret|token|credential|api[-_]?key|access[-_]?key)/i;

const activeProcs = new Set<Bun.Subprocess>();
const downloadProcs = new Set<Bun.Subprocess>();
const procsByOwner = new Map<number, Set<Bun.Subprocess>>();
// Output pumps hold explicit readers; killing the direct child is not enough
// when a grandchild inherited the pipes. Cancel the readers as well so a
// transfer stops waiting on output that will never end. The pump can outlive
// the direct child, so this registry is independent of the proc registries.
type StreamCancels = { owner: number | undefined; cancels: Set<() => void> };
const streamCancelers = new Map<Bun.Subprocess, StreamCancels>();

function registerStreamCanceler(
  proc: Bun.Subprocess,
  owner: number | undefined,
  cancel: () => void,
): () => void {
  let stream = streamCancelers.get(proc);
  if (!stream) streamCancelers.set(proc, (stream = { owner, cancels: new Set() }));
  stream.cancels.add(cancel);
  return () => {
    stream.cancels.delete(cancel);
    if (stream.cancels.size === 0) streamCancelers.delete(proc);
  };
}

function killProc(proc: Bun.Subprocess, signal?: "SIGKILL"): void {
  try {
    if (signal) proc.kill(signal);
    else proc.kill();
  } catch {
    // already exited
  }
}

/**
 * SIGKILL rclone processes in flight. With an owner, only that archive job's
 * processes; without one, every process (hard stop and shutdown).
 */
export function killActiveProcs(owner?: number): void {
  const procs = owner === undefined ? activeProcs : procsByOwner.get(owner);
  if (procs) for (const proc of procs) killProc(proc, "SIGKILL");
  // A pump may still be blocked after its direct child exits, when a
  // grandchild holds the inherited pipes. Cancel those readers too.
  for (const [proc, stream] of streamCancelers) {
    if (owner !== undefined && stream.owner !== owner) continue;
    for (const cancel of [...stream.cancels]) cancel();
    if (owner === undefined) killProc(proc, "SIGKILL");
  }
}

export function redactArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      out.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!SENSITIVE_FLAG.test(name)) {
      out.push(arg);
      continue;
    }
    if (eq !== -1) {
      out.push(`${name}=***`);
      continue;
    }
    out.push(name);
    // Over-redact rather than leak: a password may itself start with "-".
    if (i + 1 < args.length) {
      out.push("***");
      i++;
    }
  }
  return out;
}

function assertSafeRel(rel: string): void {
  if (!isSafeRel(rel)) throw new Error(`unsafe archive path refused: ${JSON.stringify(rel)}`);
}

function parseListLineRaw(
  line: string,
): { rel: string; size: number } | null {
  const idx = line.lastIndexOf(";");
  if (idx === -1) return null;
  let rel = line.slice(0, idx);
  const size = Number(line.slice(idx + 1));
  if (rel.startsWith("./")) rel = rel.slice(2);
  if (!rel) return null;
  return { rel, size: Number.isFinite(size) ? size : 0 };
}

/** Scan listing: keeps supported archives and companion volumes of a set. */
function parseScanListLine(line: string): { rel: string; size: number } | null {
  const parsed = parseListLineRaw(line);
  if (!parsed) return null;
  const name = baseNameOf(parsed.rel);
  if (!isSupported(name) && !isArchiveVolumePart(name)) return null;
  return parsed;
}

/**
 * Parse one line of `rclone archive list --files-only` output, which is
 * `<right-aligned size> <path>`. Returns null for blank/malformed lines and
 * for directories (they should not appear with --files-only, but guard
 * anyway). Paths keep any `./` prefix; callers only care about basenames.
 */
export function parseArchiveListLine(line: string): ArchiveEntry | null {
  const m = /^\s*(\d+)\s+(\S.*)$/.exec(line);
  if (!m) return null;
  const path = m[2].trimEnd();
  if (!path || path.endsWith("/")) return null;
  const size = Number(m[1]);
  if (!Number.isFinite(size)) return null;
  return { path, size };
}

export interface RcloneHealth {
  ok: boolean;
  bin: string;
  detail: string;
}

let healthCache: Promise<RcloneHealth> | null = null;
let healthCacheX: Promise<RcloneHealth> | null = null;

/**
 * Probe the configured rclone once per process. Used at boot (so a broken
 * binary is visible in the deploy logs) and on the config page. Never throws.
 */
export function checkRclone(): Promise<RcloneHealth> {
  healthCache ??= probe(RCLONE_BIN, "rclone");
  return healthCache;
}

/** Probe the configured rclonex once per process; mirrors checkRclone. */
export function checkRclonex(): Promise<RcloneHealth> {
  healthCacheX ??= probe(RCLONEX_BIN, "rclonex", "RCLONEX_BIN");
  return healthCacheX;
}

async function probe(
  bin: string,
  label: string,
  binEnv: string = "RCLONE_BIN",
): Promise<RcloneHealth> {
  try {
    const proc = spawnBinary(bin, ["version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const killer = setTimeout(() => proc.kill(), 4000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(killer);
    if (code === 0) {
      const detail = out.split("\n").map((l) => l.trim()).find(Boolean);
      return { ok: true, bin, detail: detail ?? label };
    }
    return {
      ok: false,
      bin,
      detail: (err || out || `exit ${code}`).trim(),
    };
  } catch (e) {
    return { ok: false, bin, detail: describeSpawnError(e, bin, binEnv) };
  }
}

// The --config path is chosen lazily: the primary working copy lives under
// DATA_DIR (/app/data by default); when that path is not writable for any
// reason (read-only mount, EACCES, EROFS, full disk, ...) the working copy
// is kept at /tmp/app/data/rclone.conf instead and every rclone invocation
// is pointed there. effectiveConfPath flips back to the primary path once a
// write there succeeds again.
let effectiveConfPath = RCLONE_CONF_PATH;
let fallbackActive = false;
// Set when the fallback (or a total failure) is used; HTTP handlers consume
// it to show a toast. Boot-time fallbacks appear on the next dashboard poll.
let pendingConfNotice: string | null = null;

/** Return (and clear) the pending rclone.conf notice, sanitized for a toast. */
export function pendingRcloneConfNotice(): string | null {
  const notice = pendingConfNotice;
  pendingConfNotice = null;
  return notice;
}

function writeConfAtomic(path: string, conf: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, conf, { mode: 0o600 });
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  } catch (e) {
    // Never leave a stray .tmp-* copy of the credentials behind.
    try {
      unlinkSync(tmp);
    } catch {
      // Best effort; the temp file may not exist (or already be renamed).
    }
    throw e;
  }
}

/**
 * Resolve the effective rclone.conf text: the stored (DB) conf wins, falling
 * back to the RCLONE_CONF env var. Returns "" when nothing is configured or
 * the candidates fail validation.
 */
async function resolveConfText(): Promise<string> {
  const storedConf = (await getSetting("rclone_conf", "")) ?? "";
  for (const candidate of [storedConf, RCLONE_CONF]) {
    if (!candidate) continue;
    const parsed = normalizeRcloneConf(candidate);
    if (parsed.ok && parsed.text) return parsed.text;
    if (!parsed.ok) console.warn(`ignoring invalid rclone_conf: ${parsed.error}`);
  }
  return "";
}

/**
 * Sync the stored rclone.conf to the shared working copy. Returns a
 * user-facing warning when the fallback path (or a total failure) is used,
 * else null. No-op (returns null) when nothing is configured.
 */
export async function syncConfWorkingCopy(): Promise<string | null> {
  const conf = await resolveConfText();
  if (!conf) return null;
  return syncConfFile(conf);
}

/**
 * Write the resolved rclone.conf to a per-run private file (mode 0600) and
 * return its path, or null when nothing is configured or the write fails.
 * The file is never swept by pattern: a run deletes its own snapshot when
 * it ends (see deleteRunConfSnapshot); a hard-crashed run may leave one
 * behind. Delete it manually.
 */
export async function writeRunConfSnapshot(runId: number): Promise<string | null> {
  const conf = await resolveConfText();
  if (!conf) return null;
  for (const dir of [DATA_DIR, RCLONE_CONF_FALLBACK_DIR]) {
    const path = join(dir, `run-conf-${runId}.conf`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeConfAtomic(path, conf);
      return path;
    } catch (e) {
      console.warn(`could not write run conf snapshot in ${dir}:`, String(e));
    }
  }
  return null;
}

/** Remove a per-run rclone.conf snapshot; best effort, never throws. */
export function deleteRunConfSnapshot(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // stale snapshot after a fresh crash is acceptable; not worth failing a run over
  }
}

/**
 * Write the stored rclone.conf working copy, falling back to /tmp/app/data
 * when the primary path fails for any reason. Returns a user-facing warning
 * when the fallback (or a total failure) is used, else null.
 */
function syncConfFile(conf: string): string | null {
  try {
    mkdirSync(dirname(RCLONE_CONF_PATH), { recursive: true });
    writeConfAtomic(RCLONE_CONF_PATH, conf);
    if (effectiveConfPath !== RCLONE_CONF_PATH) {
      effectiveConfPath = RCLONE_CONF_PATH;
      fallbackActive = false;
      console.log(`rclone.conf working copy is back at ${RCLONE_CONF_PATH}`);
    }
    return null;
  } catch (primaryErr) {
    console.warn(
      `could not write ${RCLONE_CONF_PATH} (${String(primaryErr)}); falling back to ${RCLONE_CONF_FALLBACK_PATH}`,
    );
  }
  try {
    mkdirSync(RCLONE_CONF_FALLBACK_DIR, { recursive: true, mode: 0o700 });
    writeConfAtomic(RCLONE_CONF_FALLBACK_PATH, conf);
    effectiveConfPath = RCLONE_CONF_FALLBACK_PATH;
    if (!fallbackActive) {
      fallbackActive = true;
      const msg = `${RCLONE_CONF_PATH} is not writable; stored rclone.conf is kept at ${RCLONE_CONF_FALLBACK_PATH} instead`;
      console.warn(msg);
      pendingConfNotice = msg;
      return msg;
    }
    return null;
  } catch (fallbackErr) {
    const msg = `rclone.conf could not be written to ${RCLONE_CONF_PATH} or ${RCLONE_CONF_FALLBACK_PATH}: ${String(fallbackErr)}`;
    console.warn(msg);
    pendingConfNotice = msg;
    fallbackActive = true;
    return msg;
  }
}

export class Rclone {
  onCommand?: (command: string) => void;
  /** Current pipeline stage, stamped into this runner's archive command markers. */
  stage = "";

  constructor(
    public bin: string,
    public root: string,
    /** Extra flag arguments by settings key, shared by every command reader. */
    private extra: Record<string, string[]>,
    private runLog?: Logger,
    /** --config target; defaults to the shared working copy, pass a per-run snapshot to isolate a run. */
    private confPath: string = effectiveConfPath,
    public binaryKind: "rclone" | "rclonex" = "rclone",
    private procOwner: number | null = null,
  ) {}

  /** Bind all commands from this runner to one archive job for targeted kills. */
  setProcOwner(owner: number | null): void {
    this.procOwner = owner;
  }

  // The --config flag is hard-coded so rclone never falls back to
  // ~/.config/rclone/rclone.conf (which errors with "didn't find section in
  // config file"). When a stored/env rclone_conf is set, fromSettings()
  // keeps the working copy at the primary path (or the /tmp fallback when
  // the primary path is not writable); otherwise the file at the primary
  // path (e.g. a mounted rclone.conf) is used as-is. A --config in
  // an extra-flags field is stripped, not honored. Per-run private snapshots point
  // at a file created for that run alone.
  private confArgs(): string[] {
    return ["--config", this.confPath];
  }

  /**
   * Build an Rclone runner. By default it targets the rclone binary;
   * `opts.rclonex` targets the rclonex binary (Nerqiva/rclonex) with its own
   * extra-flags field and --config. The listing filter always includes the
   * RcloneX formats, since RcloneX is the only extractor.
   *
   * When `opts.confPath` is set (per-run private snapshot), the instance
   * points --config at that file and the shared working copy is left
   * untouched. Otherwise the stored rclone.conf is synced to the shared
   * working copy first (unchanged behavior; on-demand calls made mid-run
   * therefore see the newest saved config).
   */
  static async fromSettings(
    runLog?: Logger,
    opts: { rclonex?: boolean; confPath?: string } = {},
  ): Promise<Rclone> {
    // One read of the settings table per runner instead of one query per key.
    // The snapshot is taken at call time, so a config change between runs still
    // lands on the next runner built.
    const cfg = await allSettings();
    const root = cfg["scan_root"] ?? "";
    // An empty root joins to absolute local paths; never build one.
    if (!root.trim()) {
      throw new Error("scan_root is not configured");
    }
    const extra: Record<string, string[]> = {};
    for (const field of EXTRA_FLAG_FIELDS) {
      extra[field.key] = parseExtraFlags(cfg[field.key] ?? "");
    }

    const conf = await resolveConfText();
    if (conf && !opts.confPath) {
      // Write via a temp file + rename so a crash mid-write cannot leave a
      // truncated config, and never leave credentials world-readable. When
      // the primary path under DATA_DIR is not writable for any reason, the
      // working copy falls back to /tmp/app/data; a failure there is only a
      // warning. Rclone itself will report the unreadable/missing file.
      const notice = syncConfFile(conf);
      if (notice) runLog?.warn(notice);
    }

    return new Rclone(
      opts.rclonex ? RCLONEX_BIN : RCLONE_BIN,
      root,
      extra,
      runLog,
      opts.confPath,
      opts.rclonex ? "rclonex" : "rclone",
    );
  }

  /** Arguments for this runner's own command group, never another command's. */
  private extraArgs(command: string): string[] {
    const key = extraFlagKey(this.binaryKind, command);
    return key ? this.extra[key] ?? [] : [];
  }

  private announce(args: string[]): string {
    const command = [this.bin, ...redactArgs(args)].map(quoteArg).join(" ");
    this.onCommand?.(command);
    this.runLog?.info(`$ ${command}`);
    return command;
  }

  /** Absolute paths (and `remote:` paths) are used as-is; relative ones are resolved against the scan root. */
  private fullPath(p: string): string {
    return isAbsoluteRemotePath(p) ? p : `${this.root}/${p}`;
  }

  async list(
    onFile: (
      rel: string,
      size: number,
    ) => boolean | void | Promise<boolean | void>,
    filter: ScanListFilter = {},
  ): Promise<ListOutcome> {
    return this.listPath(this.root, onFile, true, filter);
  }

  /**
   * List the files under `path` (absolute, or relative to the scan root)
   * with `lsf --files-only`. Used for both the scan listing (archive-name
   * and size filter) and post-extraction inspection of a temp tree (no
   * filter). The filter arguments only reach the scan listing: the
   * inspection listing must see every file to classify the tree.
   */
  async listPath(
    path: string,
    onFile: (
      rel: string,
      size: number,
    ) => boolean | void | Promise<boolean | void>,
    filterArchives = false,
    scanFilter: ScanListFilter = {},
    ref?: RcloneRef,
  ): Promise<ListOutcome> {
    const args = [
      ...this.confArgs(),
      "lsf",
      ...this.extraArgs("lsf"),
      this.fullPath(path),
      "--recursive",
      "--files-only",
      "--format",
      "ps",
      "--separator",
      ";",
    ];
    if (filterArchives) {
      // ListR is already preferred by lsf -R; --fast-list helps only on
      // remotes that would otherwise walk directories one call at a time.
      args.push("--fast-list");
      // Filters are applied client-side by rclone as objects stream in:
      // fewer lines streamed, parsed and checked. The remote still
      // enumerates everything; the in-app checks stay as a backstop.
      args.push("--ignore-case");
      for (const pattern of archiveIncludePatterns()) {
        args.push("--include", pattern);
      }
      const min = Math.floor(scanFilter.minSizeBytes ?? 0);
      const max = Math.floor(scanFilter.maxSizeBytes ?? 0);
      if (Number.isFinite(min) && min > 0) args.push("--min-size", `${min}B`);
      if (Number.isFinite(max) && max > 0) args.push("--max-size", `${max}B`);
    }
    const command = this.announce(args);
    const proc = spawnBinary(this.bin, args, {
      stdout: "pipe",
      stderr: "pipe",
      owner: this.procOwner ?? undefined,
    });

    const stderrPromise = new Response(proc.stderr).text();
    const decoder = new TextDecoder();
    let buffer = "";
    let stopped = false;
    let streamError: string | undefined;
    const nativeLines: string[] = [];

    const consume = async (line: string): Promise<boolean> => {
      const clean = line.replace(/\r$/, "");
      const parsed = filterArchives
        ? parseScanListLine(clean)
        : parseListLineRaw(clean);
      if (!parsed) {
        if (ref && clean) {
          nativeLines.push(clean);
          if (nativeLines.length > 300) nativeLines.shift();
        }
        return true;
      }
      const more = await onFile(parsed.rel, parsed.size);
      return more !== false;
    };

    try {
      for await (const chunk of proc.stdout as unknown as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line && !(await consume(line))) {
            stopped = true;
            break;
          }
          idx = buffer.indexOf("\n");
        }
        if (stopped) break;
      }
      if (!stopped) {
        buffer += decoder.decode();
        if (buffer && !(await consume(buffer))) stopped = true;
      }
    } catch (e) {
      // This is not an intentional early stop (queue limit/cancel). Report it
      // as a real listing failure instead of silently reporting success.
      streamError = String(e);
      console.warn("listing stream failed:", streamError);
      killProc(proc);
    }

    if (stopped) killProc(proc);
    const stderr = await stderrPromise;
    const code = await proc.exited;
    if (ref) {
      const native = [...nativeLines, stderr.trim()].filter(Boolean);
      await insertLogLines(ref, [
        ...commandMarker(command, this.stage),
        ...(native.length ? native : []),
      ]);
    }
    return { code, tail: [], stderr, command, stopped, streamError };
  }

  /**
   * List the contents of an archive with `rclone archive list --files-only`.
   * Read-only, so no extra flags are added. The whole purpose is to inspect
   * an archive before any extraction happens. Entries are streamed to
   * `onEntry` (O(1) memory); the caller aggregates counts. On failure both
   * streams are appended verbatim to the archive log: rclone/rclonex can write
   * the native error to stdout as well as stderr. Never throws for listing
   * failures; spawn failures propagate.
   */
  async archiveList(
    rel: string,
    ref: RcloneRef,
    onEntry: (entry: ArchiveEntry) => void,
  ): Promise<ArchiveListOutcome> {
    assertSafeRel(rel);
    const args = [
      ...this.confArgs(),
      "archive",
      "list",
      ...this.extraArgs("archive list"),
      `${this.root}/${rel}`,
      "--files-only",
    ];
    const command = this.announce(args);

    const proc = spawnBinary(this.bin, args, {
      stdout: "pipe",
      stderr: "pipe",
      owner: this.procOwner ?? undefined,
    });
    const stderrPromise = new Response(proc.stderr).text();
    const decoder = new TextDecoder();
    let buffer = "";
    let streamError: string | undefined;
    const stdoutLines: string[] = [];

    const consume = (line: string): void => {
      const clean = line.replace(/\r$/, "");
      const parsed = parseArchiveListLine(clean);
      if (parsed) {
        onEntry(parsed);
        return;
      }
      // A failed listing can print its native error between (or instead of)
      // entries. Keep only non-entry lines, bounded, so a large archive does
      // not turn this streaming reader into an O(entries) buffer.
      stdoutLines.push(clean);
      if (stdoutLines.length > 300) stdoutLines.shift();
    };

    try {
      for await (const chunk of proc.stdout as unknown as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line) consume(line);
          idx = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer) consume(buffer);
    } catch (e) {
      streamError = String(e);
      console.warn("archive list stream failed:", streamError);
      killProc(proc);
    }

    const stderr = await stderrPromise;
    const code = await proc.exited;

    const nativeStderr = stderr.trim();
    const nativeOutput = [...stdoutLines, nativeStderr].filter(Boolean).join("\n");
    const failed = Boolean(streamError) || code !== 0;
    // Marker and output go in one batch so concurrent writers keep their order.
    const logLines = commandMarker(command, this.stage);
    if (failed) {
      // Raw binary output only, except a completely silent failure, where a
      // neutral one-liner keeps Copy/Download from being an empty 404.
      const raw = [nativeOutput, streamError ?? ""].filter(Boolean).join("\n");
      logLines.push(...(raw || `listing failed (exit ${code})`).split("\n"));
    }
    await insertLogLines(ref, logLines);

    // The caller uses stderr to classify password failures; binary errors may
    // arrive on either stream, so expose both when the listing failed.
    return {
      code,
      tail: [],
      stderr: failed ? nativeOutput : nativeStderr,
      command,
      streamError,
    };
  }

  /**
   * Run a command. When `ref` is given, a `$ command` marker and the binary's
   * raw output lines are appended to that archive's log; without a ref the
   * command still goes to the run log via `announce()`.
   */
  async run(args: string[], ref?: RcloneRef, extra: string[] = []): Promise<Outcome> {
    const full = [...this.confArgs(), ...args, ...extra];
    const command = this.announce(full);

    const proc = spawnBinary(this.bin, full, {
      stdout: "pipe",
      stderr: "pipe",
      owner: this.procOwner ?? undefined,
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const combined = `${out}\n${err}`
      .split("\n")
      .filter((line) => line.length > 0);
    if (ref && combined.length === 0 && code !== 0) {
      // Silent failure: still leave one diagnostic line so the error row's
      // Copy/Download is not an empty 404.
      combined.push(`command failed with exit ${code} (no output)`);
    }
    if (ref) await insertLogLines(ref, [...commandMarker(command, this.stage), ...combined]);

    return { code, tail: combined.slice(-40), stderr: err, command };
  }

  /**
   * Run a transfer command (archive extract, move, moveto) with `--stats`
   * output streamed line by line: per-second stats lines are forwarded live
   * via `onStats` and kept out of the archive log; a `$ command` marker and
   * every other raw line the binary writes are appended verbatim (bounded
   * batches, only the tail is kept in memory).
   */
  private async streamTransfer(
    args: string[],
    ref: RcloneRef,
    onStats?: (stats: ExtractStats) => void,
    extra: string[] = [],
    env?: Record<string, string>,
  ): Promise<Outcome> {
    const full = [...this.confArgs(), ...args, ...extra];
    const command = this.announce(full);
    const owner = this.procOwner ?? undefined;

    const proc = spawnBinary(this.bin, full, {
      stdout: "pipe",
      stderr: "pipe",
      owner,
      env,
    });
    // Output is streamed to the archive log in bounded batches instead of
    // buffered whole; only the tail is kept for the returned Outcome.
    const LOG_BATCH = 100;
    let pending: string[] = commandMarker(command, this.stage);
    let loggedLines = 0;
    let flushChain: Promise<void> = Promise.resolve();
    const flush = (force = false): void => {
      if (pending.length === 0) return;
      if (!force && pending.length < LOG_BATCH) return;
      const batch = pending;
      pending = [];
      flushChain = flushChain.then(() =>
        insertLogLines(ref, batch).catch((e) => {
          console.warn("archive log write failed:", String(e));
        }),
      );
    };
    const tailLines: string[] = [];
    let extractResult: ExtractResult | undefined;
    const handleLine = (raw: string) => {
      const line = raw.replace(/\r$/, "");
      const stats = parseStatsLine(line);
      if (stats) {
        onStats?.(stats);
        return; // per-second stats lines are not logged
      }
      const result = parseExtractResultLine(line);
      if (result) extractResult = result; // last match wins; raw line is still logged
      if (line.length > 0) {
        tailLines.push(line);
        if (tailLines.length > 40) tailLines.shift();
        pending.push(line);
        loggedLines++;
        flush();
      }
    };
    const pump = async (
      stream: ReadableStream<Uint8Array> | null,
    ): Promise<void> => {
      if (!stream) return;
      const reader = stream.getReader();
      let cancelled = false;
      const unregister = registerStreamCanceler(proc, owner, () => {
        cancelled = true;
        try {
          void reader.cancel().catch(() => {});
        } catch {
          // already closed
        }
      });
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          let chunk: Uint8Array;
          try {
            const read = await reader.read();
            if (read.done) break;
            chunk = read.value;
          } catch (e) {
            // A cancelled reader may reject its pending read instead of
            // resolving it with done. Either way the pump is finished.
            if (cancelled) break;
            throw e;
          }
          buffer += decoder.decode(chunk, { stream: true });
          let idx = buffer.indexOf("\n");
          while (idx !== -1) {
            handleLine(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 1);
            idx = buffer.indexOf("\n");
          }
        }
        buffer += decoder.decode();
        if (buffer) handleLine(buffer);
      } finally {
        unregister();
      }
    };
    await Promise.all([pump(proc.stdout ?? null), pump(proc.stderr ?? null)]);
    flush(true);
    await flushChain;
    const code = await proc.exited;
    if (loggedLines === 0 && code !== 0) {
      // Silent failure: still leave one diagnostic line so the error row's
      // Copy/Download is not an empty 404.
      await insertLogLines(ref, [`command failed with exit ${code} (no output)`]).catch(
        (e) => console.warn("archive log write failed:", String(e)),
      );
    }

    return {
      code,
      tail: tailLines,
      stderr: tailLines.slice(-20).join("\n"),
      command,
      extractResult,
    };
  }

  async extract(
    rel: string,
    tmp: string,
    ref: RcloneRef,
    onStats?: (stats: ExtractStats) => void,
    extraFlags: string[] = [],
    env?: Record<string, string>,
  ): Promise<Outcome> {
    assertSafeRel(rel);
    const args = [
      "archive",
      "extract",
      `${this.root}/${rel}`,
      this.fullPath(tmp),
      "--stats",
      "1s",
      "--stats-one-line",
      // rclone logs --stats output at INFO, which the default NOTICE log
      // level suppresses; without this the flags above produce no output.
      "--log-level",
      "INFO",
    ];
    return this.streamTransfer(
      args,
      ref,
      onStats,
      [...this.extraArgs("archive extract"), ...extraFlags],
      env,
    );
  }

  async promote(
    rel: string,
    tmp: string,
    ref: RcloneRef,
    tmpTopSegment: string | null,
    onStats?: (stats: ExtractStats) => void,
  ): Promise<Outcome> {
    assertSafeRel(rel);
    const idx = rel.lastIndexOf("/");
    const parent = idx === -1 ? "" : rel.slice(0, idx);
    const args = [
      "move",
      this.fullPath(tmp),
      `${this.root}/${parent}`,
      // rclone refuses to move when the source is nested inside the
      // destination (OverlappingFilterCheck). The tmp dir is inside the
      // scan root whenever it is configured as a relative path, so exclude
      // it from the destination traversal. The pattern is anchored to the
      // top level so archive contents that are themselves named like the
      // temp dir are still promoted. Absolute temp dirs need no exclusion.
      "--delete-empty-src-dirs",
      "--stats",
      "1s",
      "--stats-one-line",
      "--log-level",
      "INFO",
    ];
    if (tmpTopSegment) args.push("--exclude", `/${tmpTopSegment}/**`);
    return this.streamTransfer(args, ref, onStats, this.extraArgs("move"));
  }

  async cleanup(tmp: string, ref?: RcloneRef): Promise<Outcome> {
    return this.run(["purge", this.fullPath(tmp)], ref, this.extraArgs("purge"));
  }

  /** Recursively delete a tree. */
  async purge(path: string, ref?: RcloneRef): Promise<Outcome> {
    return this.run(["purge", this.fullPath(path)], ref, this.extraArgs("purge"));
  }

  /** Top-level directory names of a remote path (no trailing slashes). Missing dir yields []. */
  async listTopDirs(path: string): Promise<string[]> {
    const args = [
      ...this.confArgs(),
      "lsf",
      ...this.extraArgs("lsf"),
      this.fullPath(path),
      "--dirs-only",
      "--format",
      "p",
    ];
    this.announce(args);
    const proc = spawnBinary(this.bin, args, {
      stdout: "pipe",
      // Never read: an unread pipe fills (64KB) and blocks the child.
      stderr: "ignore",
    });
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (code !== 0) return [];
    return out
      .split("\n")
      .map((l) => l.trim().replace(/\/+$/, ""))
      .filter(Boolean);
  }

  /**
   * Delete stale app-owned entries (`run_<digits>` run dirs) inside the
   * temp root. Anything else (other runs' dirs, user data) is left
   * untouched. Returns what was purged.
   */
  async purgeStaleTemp(
    tmpRoot: string,
    keepRunIds: Set<number> = new Set(),
  ): Promise<SweepResult> {
    const tops = await this.listTopDirs(tmpRoot);
    const result: SweepResult = { purged: [], skipped: [], failed: [] };
    for (const name of tops) {
      const match = TMP_RUN_DIR_RE.exec(name);
      if (!match) {
        result.skipped.push(name);
        continue;
      }
      if (keepRunIds.has(Number(match[1]))) {
        result.skipped.push(name);
        continue;
      }
      const res = await this.purge(`${tmpRoot}/${name}`);
      if (res.code === 0) result.purged.push(name);
      else result.failed.push(name);
    }
    return result;
  }

  /**
   * Delete resume data whose archive is no longer eligible for a retry.
   * `keep` holds the archive ids whose extracted files must survive.
   */
  async purgeStaleResume(tmpRoot: string, keep: Set<number>): Promise<SweepResult> {
    const root = `${tmpRoot}/${RESUME_DIR}`;
    const tops = await this.listTopDirs(root);
    const result: SweepResult = { purged: [], skipped: [], failed: [] };
    for (const name of tops) {
      if (!/^\d+$/.test(name) || keep.has(Number(name))) {
        result.skipped.push(name);
        continue;
      }
      const res = await this.purge(`${root}/${name}`);
      if (res.code === 0) result.purged.push(name);
      else result.failed.push(name);
    }
    return result;
  }

  /**
   * Move every path in `rels` into the trash dir. Paths are moved one by one
   * so each volume of a set keeps its own name; any failure fails the set.
   */
  async trash(
    rels: string[],
    trashDir: TrashDirSpec,
    ref: RcloneRef,
    onStats?: (stats: ExtractStats) => void,
  ): Promise<Outcome> {
    const result: Outcome = { code: 0, tail: [], stderr: "", command: "" };
    for (const rel of rels) {
      const res = await this.streamTransfer(
        [
          "moveto",
          `${this.root}/${rel}`,
          trashArchivePath(trashDir, rel, this.root),
          "--stats",
          "1s",
          "--stats-one-line",
          "--log-level",
          "INFO",
        ],
        ref,
        onStats,
        this.extraArgs("moveto"),
      );
      if (res.code !== 0) result.code = res.code;
      result.tail.push(...res.tail);
      result.stderr += res.stderr;
      result.command += `${result.command ? "\n" : ""}${res.command}`;
    }
    return result;
  }

  /**
   * True when `root/<rel>` exists and is non-empty, false when lsl confirms
   * it is absent, null when the probe itself failed. Rclone uses exit 3 for
   * DirNotFound and 4 for FileNotFound; other non-zero exits are failures.
   * Callers that would drop data must check for `false`, not a falsy value.
   */
  async existsPath(rel: string): Promise<boolean | null> {
    assertSafeRel(rel);
    return this.probeExists(`${this.root}/${rel}`);
  }

  /** Same probe for a full rclone path (used when trash lives outside the root). */
  async existsFullPath(path: string): Promise<boolean | null> {
    return this.probeExists(path);
  }

  private async probeExists(path: string): Promise<boolean | null> {
    const args = [
      ...this.confArgs(),
      "lsl",
      ...this.extraArgs("lsl"),
      path,
    ];
    const proc = spawnBinary(this.bin, args, {
      stdout: "pipe",
      // Never read: an unread pipe fills (64KB) and blocks the child.
      stderr: "ignore",
    });
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (code === 3 || code === 4) return false;
    if (code !== 0) return null;
    return out.trim().length > 0;
  }

  /**
   * Move `root/<srcRel>` to `root/<dstRel>` for webapp actions (delete to
   * trash, restore from trash). Overwrites the destination if one exists;
   * the caller can check `existsPath` first to refuse instead. Logs raw
   * binary output to the archive's log.
   */
  async moveToRel(srcRel: string, dstRel: string, ref: RcloneRef): Promise<Outcome> {
    assertSafeRel(srcRel);
    assertSafeRel(dstRel);
    return this.moveToPath(`${this.root}/${srcRel}`, `${this.root}/${dstRel}`, ref);
  }

  /** Move between full rclone paths; callers build them from safe relative paths. */
  async moveToPath(src: string, dst: string, ref: RcloneRef): Promise<Outcome> {
    return this.streamTransfer(
      ["moveto", src, dst],
      ref,
      undefined,
      this.extraArgs("moveto"),
    );
  }

  /**
   * Stream a single remote file (`rclone cat`) without buffering it. The
   * route pipes `stdout` straight into its own response. `exited` resolves
   * after EOF; on a non-zero exit the caller should log `stderr`. `range`
   * streams only that byte window (used to answer HTTP Range resumes);
   * `kill()` terminates the child (client disconnected mid-download).
   */
  async openCat(
    rel: string,
    range?: { offset: number; count: number },
  ): Promise<{
    stdout: ReadableStream;
    exited: Promise<number>;
    stderr: Promise<string>;
    command: string;
    kill: () => void;
  }> {
    assertSafeRel(rel);
    return this.openCatFull(`${this.root}/${rel}`, range);
  }

  /** Same stream for a full rclone path (used for trashed archives). */
  async openCatFull(
    path: string,
    range?: { offset: number; count: number },
  ): Promise<{
    stdout: ReadableStream;
    exited: Promise<number>;
    stderr: Promise<string>;
    command: string;
    kill: () => void;
  }> {
    const args = [...this.confArgs(), "cat", path];
    if (range) {
      args.push("--offset", String(range.offset), "--count", String(range.count));
    }
    args.push(...this.extraArgs("cat"));
    const command = this.announce(args);
    const proc = spawnBinary(this.bin, args, {
      stdout: "pipe",
      stderr: "pipe",
      track: "download",
    });
    return {
      stdout: proc.stdout as unknown as ReadableStream,
      exited: proc.exited,
      stderr: new Response(proc.stderr).text(),
      command,
      kill: () => {
        try {
          proc.kill();
        } catch {
          /* already exited */
        }
      },
    };
  }

  /**
   * One cheap metadata call (size + remote mtime). The size needed to
   * answer Range requests honestly. Null when the remote cannot tell us
   * (callers fall back to the stored size, then to a plain 200).
   */
  async statFile(
    rel: string,
  ): Promise<{ size: number; modTime?: string } | null> {
    assertSafeRel(rel);
    return this.probeStat(`${this.root}/${rel}`);
  }

  /** Same metadata probe for a full rclone path. */
  async statFileFull(path: string): Promise<{ size: number; modTime?: string } | null> {
    return this.probeStat(path);
  }

  private async probeStat(path: string): Promise<{ size: number; modTime?: string } | null> {
    const args = [
      ...this.confArgs(),
      "lsjson",
      ...this.extraArgs("lsjson"),
      path,
    ];
    const proc = spawnBinary(this.bin, args, {
      stdout: "pipe",
      // Never read: an unread pipe fills (64KB) and blocks the child.
      stderr: "ignore",
    });
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (code !== 0) return null;
    try {
      const entries = JSON.parse(out) as Array<{
        Size?: number;
        ModTime?: string;
        IsDir?: boolean;
      }>;
      const file = Array.isArray(entries)
        ? entries.find((e) => e && e.IsDir !== true)
        : undefined;
      const size = Number(file?.Size);
      if (!file || !Number.isFinite(size) || size < 0) return null;
      return {
        size,
        modTime: typeof file.ModTime === "string" ? file.ModTime : undefined,
      };
    } catch {
      return null;
    }
  }
}
