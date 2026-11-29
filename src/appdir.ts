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
  "awaiting_review",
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

export function reviewPath(
  spec: AppDirSpec,
  runId: number,
  archiveId: number,
  stem: string,
): string {
  return categoryPath(spec, "awaiting_review", `${runId}/${archiveId}/${stem}`);
}

export type SkipCategoryReason =
  | "empty"
  | "torrent"
  | "website"
  | "tiny"
  | "password"
  | "unreadable";

export const skip_category: Record<SkipCategoryReason, Category> = {
  torrent: "torrent_dumps",
  website: "website_dumps",
  tiny: "tiny_files",
  empty: "tiny_files",
  password: "protected_archives",
  unreadable: "failed_archives/other",
};

export function categoryForSkip(reason: SkipCategoryReason): Category {
  return skip_category[reason];
}
