import { isSafeRel, normalizeRel } from "./archive";

export { isSafeRel } from "./archive";

export const app_dir_setting_key = "rclone_extractor_app_dir";

export type AppDirSpec =
  | { kind: "local"; value: string }
  | { kind: "remote"; value: string };

export function isFullPath(raw: string): boolean {
  const s = String(raw ?? "").trim();
  if (s.startsWith("/")) return true;
  const colon = s.indexOf(":");
  if (colon <= 0) return false;
  const slash = s.indexOf("/");
  return slash === -1 || colon < slash;
}

export function parseAppDir(raw: string): AppDirSpec | null {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 4096) return null;
  if (/[\\\x00-\x1f\x7f]/.test(s)) return null;
  if (s.startsWith("/")) {
    const value = s.replace(/\/+$/, "");
    if (!value || value === "/") return null;
    const segments = value.slice(1).split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
    return { kind: "local", value };
  }
  const colon = s.indexOf(":");
  if (colon <= 0) return null;
  const name = s.slice(0, colon);
  if (!/^[a-z0-9_-]+$/i.test(name)) return null;
  const value = s.replace(/\/+$/, "");
  const path = value.slice(colon + 1);
  if (!path) return null;
  const segments = (path.startsWith("/") ? path.slice(1) : path).split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return { kind: "remote", value };
}

export function appDirFull(spec: AppDirSpec): string {
  return spec.value;
}

export function appDirRel(spec: AppDirSpec, scanRoot: string): string {
  const root = scanRoot.trim().replace(/\/+$/, "");
  if (!root) return "";
  const full = spec.value;
  if (!full.startsWith(`${root}/`)) return "";
  return full.slice(root.length + 1);
}

export function isAppDirPath(rel: string, spec: AppDirSpec, scanRoot = ""): boolean {
  const path = normalizeRel(rel);
  if (!path) return false;
  const app = appDirRel(spec, scanRoot);
  if (!app) return false;
  return path === app || path.startsWith(`${app}/`);
}

export const categories = [
  "complete_extraction",
  "partial_extraction",
  "failed_archives",
  "failed_archives/corrupted_archives",
  "failed_archives/other",
  "protected_archives",
  "website_dumps",
  "torrent_dumps",
  "tiny_files",
] as const;

export type Category = (typeof categories)[number];

export function isCategory(value: unknown): value is Category {
  return typeof value === "string" && (categories as readonly string[]).includes(value);
}

export function categoryPath(spec: AppDirSpec, category: Category, rel: string): string {
  if (!isCategory(category)) throw new Error(`unknown category: ${JSON.stringify(category)}`);
  if (!isSafeRel(rel)) throw new Error(`unsafe archive path refused: ${JSON.stringify(rel)}`);
  return `${spec.value}/${category}/${rel}`;
}

export type SkipCategoryReason =
  | "empty"
  | "torrent"
  | "website"
  | "tiny"
  | "password";

export const skip_category: Record<SkipCategoryReason, Category> = {
  torrent: "torrent_dumps",
  website: "website_dumps",
  tiny: "tiny_files",
  empty: "tiny_files",
  password: "protected_archives",
};

export function categoryForSkip(reason: SkipCategoryReason): Category {
  return skip_category[reason];
}

/** Phase label shown while an archive's parts are moved into `category`. */
export function movingToCategoryPhase(category: Category): string {
  return `Moving to ${category}`;
}

const MOVING_TO_PREFIX = "Moving to ";

/** True while the phase is a category move ("Moving to <category>"), not any other move. */
export function isCategoryMovePhase(phase: string | undefined | null): boolean {
  if (!phase || !phase.startsWith(MOVING_TO_PREFIX)) return false;
  return isCategory(phase.slice(MOVING_TO_PREFIX.length));
}

/** Kinds recorded on skipped archives that map to a skip category. */
export const skip_error_kinds = new Set([
  "torrent",
  "website",
  "tiny",
  "empty",
  "password",
]);

function isSkipCategoryReason(kind: string): kind is SkipCategoryReason {
  return Object.prototype.hasOwnProperty.call(skip_category, kind);
}

/** Inputs to `categoryForRow`; review fields are optional. */
export type CategoryForRow = {
  status: string;
  error_kind: string | null;
  review_state?: string | null;
  review_decision?: string | null;
};

/**
 * Destination category for an archive row, or null when no category applies.
 * Kind checks win over a blanket `deleted` status; `awaiting_review` maps to
 * null unless a review was applied with accept.
 */
export function categoryForRow(row: CategoryForRow): Category | null {
  const kind = String(row.error_kind ?? "");
  if (kind === "source_missing") return null;
  if (row.review_state === "applied" && row.review_decision === "accept") {
    return "partial_extraction";
  }
  if (row.status === "awaiting_review") return null;
  if (skip_error_kinds.has(kind)) {
    return isSkipCategoryReason(kind) ? categoryForSkip(kind) : null;
  }
  if (row.status === "auto_skipped") return null;
  if (row.status === "failed") {
    return kind === "corrupted" || kind === "review_rejected"
      ? "failed_archives/corrupted_archives"
      : "failed_archives/other";
  }
  if (row.status === "done") return "complete_extraction";
  if (row.status === "deleted") return "protected_archives";
  return null;
}
