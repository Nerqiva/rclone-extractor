import { baseNameOf } from "./domain";

export const archive_type_groups = [
  {
    label: "TAR",
    types: [
      ".tar", ".tar.gz", ".tgz", ".taz", ".tar.bz2", ".tb2", ".tbz", ".tbz2",
      ".tz2", ".tar.xz", ".txz", ".tar.zst", ".tzst", ".tar.lz", ".tar.lz4",
      ".tar.br", ".tar.sz", ".tar.mz",
    ],
  },
  { label: "ZIP", types: [".zip", ".zipx"] },
  { label: "7-Zip", types: [".7z"] },
  { label: "RAR", types: [".rar"] },
  { label: "Disk images", types: [".iso", ".dmg", ".qcow2", ".vdi", ".vhd", ".vhdx", ".vmdk"] },
  { label: "Filesystems", types: [".apfs", ".cramfs", ".ext", ".fat", ".hfs", ".ntfs", ".squashfs", ".udf"] },
  {
    label: "Other",
    types: [
      ".ar", ".arj", ".cab", ".chm", ".cpio", ".gpt", ".ihex", ".lha", ".lzh",
      ".lzma", ".mbr", ".msi", ".nsis", ".rpm", ".uefi", ".wim", ".xar", ".z",
    ],
  },
] as const;

export type ArchiveType = (typeof archive_type_groups)[number]["types"][number];
export const supported_archive_types = archive_type_groups.flatMap((group) => group.types) as readonly ArchiveType[];
export const archive_types_all = "all" as const;

export type MultiVolume = { kind: "rar" | "7z"; index: number };

/**
 * Detect a multivolume archive name (case-insensitive):
 *   rar: x.partN.rar (any zero padding), old-style x.r00..x.r99 (never first)
 *   7z:  x.7z.NNN    (split 7z volumes)
 * The first volume of a set (part1.rar, .7z.001) is queueable; every other
 * volume is not.
 */
export function multiVolumePart(name: string): MultiVolume | null {
  const lower = name.toLowerCase();
  let m = /^(.*)\.part(\d+)\.rar$/.exec(lower);
  if (m) return { kind: "rar", index: Number(m[2]) };
  m = /^(.*)\.7z\.(\d{3})$/.exec(lower);
  if (m) return { kind: "7z", index: Number(m[2]) };
  m = /^(.*)\.r(\d{2})$/.exec(lower);
  if (m) return { kind: "rar", index: 100 + Number(m[2]) };
  return null;
}

export function isSupportedArchiveType(value: unknown): value is ArchiveType {
  return typeof value === "string" && (supported_archive_types as readonly string[]).includes(value);
}

export function archiveTypeOf(name: string): ArchiveType | null {
  const lower = name.toLowerCase();
  const mv = multiVolumePart(lower);
  if (mv) return mv.index === 1 ? (mv.kind === "rar" ? ".rar" : ".7z") : null;
  let best: ArchiveType | null = null;
  for (const suffix of supported_archive_types) {
    if (lower.endsWith(suffix) && (best === null || suffix.length > best.length)) best = suffix;
  }
  return best;
}

export function parseSelectedArchiveTypes(raw: unknown): Set<ArchiveType> {
  const all = () => new Set(supported_archive_types);
  if (typeof raw !== "string" || raw.trim() === "") return all();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return all();
  }
  if (value === archive_types_all || !Array.isArray(value)) return all();
  return new Set(value.filter(isSupportedArchiveType));
}

export function isSupported(name: string): boolean {
  return archiveTypeOf(name) !== null || isArchiveVolumePart(name);
}

/** One logical multivolume set; `first` marks the volume that gets queued. */
export type ArchiveVolume = { key: string; index: number; first: boolean };

/**
 * Place a relative path in its multivolume set. Keys are lowercased and
 * directory-scoped so equal names in different folders stay separate. Returns
 * null for archives that are not part of a set.
 */
export function archiveVolumeOf(rel: string): ArchiveVolume | null {
  const base = baseNameOf(rel);
  const lower = base.toLowerCase();
  const dir = rel.slice(0, rel.length - base.length).toLowerCase();
  let m = /^(.*)\.part(\d+)\.rar$/.exec(lower);
  if (m) {
    const index = Number(m[2]);
    return { key: `${dir}${m[1]}.part.rar`, index, first: index === 1 };
  }
  m = /^(.*)\.7z\.(\d{3})$/.exec(lower);
  if (m) {
    const index = Number(m[2]);
    return { key: `${dir}${m[1]}.7z`, index, first: index === 1 };
  }
  m = /^(.*)\.r(\d{2})$/.exec(lower);
  if (m) {
    return { key: `${dir}${m[1]}.rar`, index: 100 + Number(m[2]), first: false };
  }
  if (lower.endsWith(".rar")) {
    return { key: `${dir}${lower}`, index: 1, first: true };
  }
  return null;
}

/** True for a companion volume that must be listed but never queued. */
export function isArchiveVolumePart(name: string): boolean {
  return archiveVolumeOf(name)?.first === false;
}

/** Decode the JSON companion-volume list stored on an archive row. */
export function parseArchiveParts(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((p): p is string => typeof p === "string" && isSafeRel(p));
  } catch {
    return [];
  }
}

/**
 * Glob patterns for `rclonex lsf --include` matching the names
 * {@link isSupported} accepts (case-insensitively, with --ignore-case).
 * Multivolume volumes are matched broadly (`.7z.NNN`; `.partN.rar` via
 * `*.rar`) because globs cannot express "zero or more padding then 1";
 * first-volume selection stays in-app. Old-style `.rNN` volumes are matched
 * so they can be attached to their first volume, but are never queued.
 */
export function archiveIncludePatterns(): string[] {
  return [...new Set([
    ...supported_archive_types.map((suffix) => `*${suffix}`),
    "*.7z.[0-9][0-9][0-9]",
    "*.r[0-9][0-9]",
  ])];
}

const stem_suffixes = supported_archive_types;

// Marker patterns to strip for multivolume stems, e.g. "x.part01.rar" -> "x".
const mv_markers = [/\.part\d+\.rar$/i, /\.7z\.\d{3}$/i, /\.r\d{2}$/i];

/** Longest suffix of a base name that is a supported archive suffix (incl. multivolume). */
function stemSuffixOf(base: string): number {
  const lower = base.toLowerCase();
  for (const re of mv_markers) {
    const m = re.exec(lower);
    if (m) return base.length - m.index;
  }
  for (const suffix of stem_suffixes) {
    if (lower.endsWith(suffix)) return suffix.length;
  }
  return 0;
}

export function stem(name: string): string {
  const base = baseNameOf(name);
  const suffix = stemSuffixOf(base);
  if (suffix > 0) {
    return sanitizeStem(base.slice(0, base.length - suffix));
  }
  return sanitizeStem(base);
}

// The stem becomes a path segment passed to rclonex. Collapse anything that
// could traverse or produce a degenerate directory name onto "x".
function sanitizeStem(s: string): string {
  const t = s.replace(/[\\/]/g, "_").replace(/\0/g, "").trim();
  if (!t || /^[.]+$/.test(t)) return "x";
  return t;
}

const tiny_bytes = 20 * 1024;
const small_bytes = 100 * 1024;

// Web development extensions commonly found in website dumps (HTTrack
// exports, static site builds). Deliberately excludes generic media and
// data formats (.png/.jpg/.json/.txt/.xml) to avoid misclassifying plain
// file collections. A dump is classified by DISTINCT extensions found
// anywhere in the archive (root and nested directories), not by file counts.
const website_exts = [
  ".html",
  ".htm",
  ".xhtml",
  ".xhtm",
  ".css",
  ".scss",
  ".less",
  ".js",
  ".mjs",
  ".cjs",
  ".map",
  ".php",
  ".asp",
  ".aspx",
  ".jsp",
  ".vue",
  ".svelte",
  ".astro",
  ".woff",
  ".woff2",
  ".eot",
];
const website_ext_set = new Set(website_exts);

export function normalizeRel(p: string): string {
  return p
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/**
 * True for paths that are safe to pass to rclonex under `<root>/<rel>`:
 * non-empty, not absolute, no `.`/`..`/empty segments. Anything from a
 * remote listing must pass this before it reaches extract/promote.
 */
export function isSafeRel(p: string): boolean {
  if (typeof p !== "string") return false;
  const t = p.trim();
  if (!t || t.length > 4096 || t.includes("\0")) return false;
  // Backslashes and control chars: local backends may read "..\evil" as
  // traversal, and CR/LF would forge log rows.
  if (/[\\\x00-\x1f\x7f]/.test(t)) return false;
  if (t.startsWith("/") || /^[A-Za-z]:[\\/]/.test(t)) return false;
  for (const seg of t.split("/")) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

export type SkipReason = "empty" | "torrent" | "website" | "tiny";

export type ArchiveStats = {
  total: number;
  torrent: number;
  tiny: number;
  small: number;
  /** Distinct recognized web-development extensions seen anywhere in the archive. */
  webExts: Set<string>;
};

export function createArchiveStats(): ArchiveStats {
  return { total: 0, torrent: 0, tiny: 0, small: 0, webExts: new Set() };
}

function extOf(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx === -1 ? "" : name.slice(idx).toLowerCase();
}

export function addArchiveEntry(
  stats: ArchiveStats,
  path: string,
  size: number,
): void {
  const base = baseNameOf(path).toLowerCase();
  stats.total++;
  if (base.endsWith(".torrent")) stats.torrent++;
  if (size < tiny_bytes) stats.tiny++;
  if (size < small_bytes) stats.small++;
  const ext = extOf(base);
  if (website_ext_set.has(ext)) stats.webExts.add(ext);
}

/**
 * Classify an archive's contents against the skip rules. Directories are not
 * passed to `addArchiveEntry` (the engine lists with `--files-only`), and all
 * extension checks are case-insensitive. A website dump is two or more
 * DISTINCT recognized web-development extensions anywhere in the archive
 * (root or nested directories), regardless of file sizes.
 */
export function classifyArchive(stats: ArchiveStats): SkipReason | null {
  if (stats.total === 0) return "empty";
  if (stats.torrent / stats.total >= 0.6) return "torrent";
  if (stats.webExts.size >= 2) return "website";
  if (stats.tiny / stats.total >= 0.6) return "tiny";
  return null;
}

/** Human-readable counts for logs and error messages. */
export function describeArchiveStats(stats: ArchiveStats): string {
  return `${stats.total} file(s), ${stats.tiny} tiny (<20KB), ${stats.small} small (<100KB), ${stats.torrent} .torrent, ${stats.webExts.size} distinct web extension(s)`;
}
