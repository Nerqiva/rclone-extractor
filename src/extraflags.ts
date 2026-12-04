import { RCLONEX_BIN } from "./config";

/**
 * One row per user-editable extra-flags field. Readers, validation and the
 * form all walk this table, so a command cannot pick up another command's
 * flags by accident.
 */
export type ExtraFlagField = {
  key: string;
  label: string;
  command: string;
  desc: string;
};

export const extra_flag_fields: readonly ExtraFlagField[] = [
  {
    key: "lsf_extra_flags",
    label: "Listing (lsf)",
    command: "lsf",
    desc: "Extra flags for rclonex lsf (archive scan and temp-dir listing).",
  },
  {
    key: "rclonex_extract_extra_flags",
    label: "RcloneX extraction (archive extract)",
    command: "archive extract",
    desc: "Extra flags for rclonex archive extract. Password and window flags are configured separately.",
  },
  {
    key: "move_extra_flags",
    label: "Promotion (move)",
    command: "move",
    desc: "Extra flags for rclonex move (promoting extracted files).",
  },
  {
    key: "moveto_extra_flags",
    label: "Move (moveto)",
    command: "moveto",
    desc: "Extra flags for rclonex moveto (category moves and Delete/Restore).",
  },
  {
    key: "cat_extra_flags",
    label: "Downloads (cat)",
    command: "cat",
    desc: "Extra flags for rclonex cat (archive downloads).",
  },
  {
    key: "lsl_extra_flags",
    label: "Exists check (lsl)",
    command: "lsl",
    desc: "Extra flags for rclonex lsl (overwrite checks).",
  },
  {
    key: "lsjson_extra_flags",
    label: "File stat (lsjson)",
    command: "lsjson",
    desc: "Extra flags for rclonex lsjson (download size/mtime probe).",
  },
  {
    key: "purge_extra_flags",
    label: "Purge (purge)",
    command: "purge",
    desc: "Extra flags for rclonex purge (temp cleanup).",
  },
] as const;

/** The settings key a runner reads for one of its commands. */
export function extraFlagKey(command: string): string | undefined {
  return extra_flag_fields.find((f) => f.command === command)?.key;
}

/** Split a stored field into arguments. --config is never honored from a field. */
export function parseExtraFlags(raw: string): string[] {
  const out: string[] = [];
  const parts = raw.split(/\s+/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === "--config") {
      i++; // drop its value too
      continue;
    }
    if (part.startsWith("--config=")) continue;
    out.push(part);
  }
  return out;
}

function flagNames(args: string[]): string[] {
  const names: string[] = [];
  for (const arg of args) {
    if (!arg.startsWith("-") || arg === "-" || arg === "--") continue;
    const name = arg.replace(/=.*$/, "");
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

const help_flag_re = /--?[A-Za-z][A-Za-z0-9-]*/g;

function helpEnv(): Record<string, string> {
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

const helpCache = new Map<string, Promise<Set<string> | null>>();

async function loadKnownFlags(command: string): Promise<Set<string> | null> {
  const bin = RCLONEX_BIN;
  const outputs: string[] = [];
  for (const args of [command.split(/\s+/).concat("--help"), ["help", "flags"]]) {
    try {
      const proc = Bun.spawn([bin, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        env: helpEnv(),
      });
      const killer = setTimeout(() => proc.kill(), 4000);
      try {
        const [out, err] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        await proc.exited.catch(() => {});
        outputs.push(`${out}\n${err}`);
      } finally {
        clearTimeout(killer);
      }
    } catch {
      // A missing or unstartable binary must not block configuration.
    }
  }
  const names = new Set<string>();
  for (const text of outputs) {
    for (const m of text.matchAll(help_flag_re)) names.add(m[0]);
  }
  return names.size > 0 ? names : null;
}

function knownFlags(command: string): Promise<Set<string> | null> {
  const cacheKey = command;
  let pending = helpCache.get(cacheKey);
  if (!pending) {
    pending = loadKnownFlags(command);
    helpCache.set(cacheKey, pending);
  }
  return pending;
}

export type FlagCheck =
  | { ok: true; warning?: string }
  | { ok: false; unknown: string[] };

/** Validate one field's flag names against the installed binary. */
export async function validateExtraFlags(
  field: ExtraFlagField,
  raw: string,
): Promise<FlagCheck> {
  const names = flagNames(parseExtraFlags(raw));
  if (names.length === 0) return { ok: true };
  const known = await knownFlags(field.command);
  if (!known) {
    return {
      ok: true,
      warning: `could not read rclonex ${field.command} help; ${field.key} saved without validation`,
    };
  }
  const unknown = names.filter((name) => !known.has(name));
  return unknown.length ? { ok: false, unknown } : { ok: true };
}

/**
 * Backstop for values that bypass the form (hand-edited settings).
 * One clear run error is raised upstream instead of failing every archive.
 */
export async function validateStoredExtraFlags(
  settings: Record<string, string>,
): Promise<string[]> {
  const problems: string[] = [];
  for (const field of extra_flag_fields) {
    const raw = settings[field.key] ?? "";
    if (!raw.trim()) continue;
    const check = await validateExtraFlags(field, raw);
    if (!check.ok) {
      problems.push(
        `${field.key}: unknown flag(s) ${check.unknown.join(", ")} for rclonex ${field.command}`,
      );
    }
  }
  return problems;
}
