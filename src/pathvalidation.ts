import { app_dir_setting_key, parseAppDir } from "./appdir";
import { parseTmpDir, tmp_dir } from "./tmpdir";

export type PathField = "scan_root" | typeof app_dir_setting_key | "tmp_dir";

export type PathProblem = { field: PathField; message: string };

const remoteNameRe = /^[a-z0-9_-]+$/i;

/**
 * Shape check for one full path. Local paths are checked for format only; the
 * remote half is checked against the names present in the effective config.
 */
function fullPathProblem(
  raw: string,
  remotes: ReadonlySet<string>,
  allowRemoteRoot: boolean,
): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return "is not set";
  const colon = s.indexOf(":");
  const name = colon > 0 ? s.slice(0, colon) : "";
  // rclone accepts "remote:" as the root of a remote; parseAppDir needs a path.
  const isRemoteRoot = allowRemoteRoot && remoteNameRe.test(name) && /:(?:\/)?$/.test(s);
  const parsed = isRemoteRoot ? null : parseAppDir(s);
  if (!isRemoteRoot && !parsed) return "must be a full path: /local/path or remote:path";
  if (isRemoteRoot || parsed?.kind === "remote") {
    const remote = isRemoteRoot ? name : parsed!.value.slice(0, parsed!.value.indexOf(":"));
    if (!remotes.has(remote)) return `remote "${remote}" is not in rclone.conf`;
  }
  return null;
}

/** Find every setting that would stop a run before it is created. */
export function validateRunPaths(
  settings: Record<string, string | undefined>,
  remotes: ReadonlySet<string>,
): PathProblem[] {
  const problems: PathProblem[] = [];
  const scanRoot = String(settings.scan_root ?? "");
  const appRaw = String(settings[app_dir_setting_key] ?? "");
  const tmpRaw = String(settings.tmp_dir ?? "").trim() || tmp_dir;

  const scanProblem = fullPathProblem(scanRoot, remotes, true);
  if (scanProblem) problems.push({ field: "scan_root", message: `scan_root ${scanProblem}.` });

  const appSpec = parseAppDir(appRaw);
  const appProblem = fullPathProblem(appRaw, remotes, false);
  if (appProblem) {
    problems.push({ field: app_dir_setting_key, message: `${app_dir_setting_key} ${appProblem}.` });
  }

  const tmpSpec = parseTmpDir(tmpRaw, scanRoot, appSpec);
  if (!tmpSpec) {
    problems.push({
      field: "tmp_dir",
      message: `tmp_dir is not usable (check for "..", empty segments, or overlap with the scan root or app directory).`,
    });
  } else if (tmpSpec.kind === "absolute") {
    const tmpProblem = fullPathProblem(tmpSpec.value, remotes, false);
    if (tmpProblem) problems.push({ field: "tmp_dir", message: `tmp_dir ${tmpProblem}.` });
  }
  return problems;
}
