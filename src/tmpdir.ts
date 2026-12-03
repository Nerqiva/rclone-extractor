import { appDirFull, appDirRel, isFullPath, type AppDirSpec } from "./appdir";

export const tmp_dir = ".Rclone-Extractor-tmp";

/** Directory holding extraction data for archives across runs. */
export const extracted_data_dir = "extrated-data";

export type TmpDirSpec =
  | { kind: "relative"; value: string } // resolved against the scan root
  | { kind: "absolute"; value: string }; // remote:path/to/tmp or /abs/local/tmp

function norm(p: string): string {
  return p.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

export function parseTmpDir(
  raw: string,
  scanRoot: string,
  appDir: AppDirSpec | null,
): TmpDirSpec | null {
  const trimmed = norm(raw);
  if (!trimmed) return null;
  if (trimmed === "/") return null;
  if (trimmed.endsWith(":")) return null;
  if (trimmed.includes("..")) return null;
  if (trimmed.includes("\0")) return null;

  const absolute = isFullPath(trimmed);
  if (!absolute && !/^[A-Za-z0-9._/-]+$/.test(trimmed)) return null;

  const scan = norm(scanRoot);
  const appFull = appDir ? norm(appDirFull(appDir)) : "";
  const appRel = appDir ? appDirRel(appDir, scan) : "";
  const absTmp = absolute ? trimmed : scan ? `${scan}/${trimmed}` : trimmed;

  const overlaps = (a: string, b: string): boolean =>
    a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

  if (scan && trimmed === scan) return null;
  if (appRel && trimmed === appRel) return null;
  if (appRel && trimmed.startsWith(`${appRel}/`)) return null;
  if (appRel && appRel.startsWith(`${trimmed}/`)) return null;
  if (absolute) {
    if (scan && overlaps(absTmp, scan)) return null;
    if (appFull && overlaps(absTmp, appFull)) return null;
  } else if (appFull && overlaps(absTmp, appFull)) {
    return null;
  }

  if (absolute) return { kind: "absolute", value: trimmed };

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
  }
  return { kind: "relative", value: trimmed };
}

/** Top-level path where temporary extractions live, as passed to rclone. */
export function tmpRootPath(root: string, spec: TmpDirSpec): string {
  if (spec.kind === "absolute") return spec.value;
  return root ? `${root}/${spec.value}` : spec.value;
}

/** First segment of a relative tmp dir (used for the overlap exclusion in promote). */
export function tmpTopSegment(spec: TmpDirSpec): string | null {
  if (spec.kind === "absolute") return null;
  const idx = spec.value.indexOf("/");
  return idx === -1 ? spec.value : spec.value.slice(0, idx);
}

/** True when a path relative to the scan root sits inside the tmp dir. */
export function isTmpDirPath(rel: string, spec: TmpDirSpec | null): boolean {
  if (!spec || spec.kind !== "relative") return false;
  const path = norm(rel);
  const tmp = norm(spec.value);
  if (!path || !tmp) return false;
  return path === tmp || path.startsWith(`${tmp}/`);
}

/** Directory holding extraction data for one archive across runs. */
export function tmpExtractedDataDir(tmpRoot: string, archiveId: number): string {
  return `${tmpRoot}/${extracted_data_dir}/${archiveId}`;
}

export type SweepResult = {
  /** Direct children matching the app layout that were purged. */
  purged: string[];
  /** Non-app-looking entries left untouched. */
  skipped: string[];
  /** App-pattern entries whose purge failed. */
  failed: string[];
};
