import { test, expect } from "bun:test";
import {
  app_dir_setting_key,
  parseAppDir,
  isFullPath,
  appDirFull,
  appDirRel,
  isAppDirPath,
  categories,
  isCategory,
  categoryPath,
  reviewPath,
  skip_category,
  categoryForSkip,
  type AppDirSpec,
} from "../src/appdir";

const local = (value: string): AppDirSpec => parseAppDir(value)!;

test("app dir setting key", () => {
  expect(app_dir_setting_key).toBe("rclone_extractor_app_dir");
});

test("parseAppDir accepts only full local or remote paths and normalizes trailing slashes", () => {
  expect(parseAppDir("/mnt/app")).toEqual({ kind: "local", value: "/mnt/app" });
  expect(parseAppDir("/mnt/app/nested///")).toEqual({ kind: "local", value: "/mnt/app/nested" });
  expect(parseAppDir("remote:app")).toEqual({ kind: "remote", value: "remote:app" });
  expect(parseAppDir("remote:app/nested/")).toEqual({ kind: "remote", value: "remote:app/nested" });
  expect(parseAppDir("remote:/app")).toEqual({ kind: "remote", value: "remote:/app" });
  expect(parseAppDir("  remote:app  ")).toEqual({ kind: "remote", value: "remote:app" });
});

test("parseAppDir rejects relative, bare, traversal, and unsafe values", () => {
  expect(parseAppDir("")).toBeNull();
  expect(parseAppDir("   ")).toBeNull();
  expect(parseAppDir(".Trash")).toBeNull();
  expect(parseAppDir("app/dir")).toBeNull();
  expect(parseAppDir("./app")).toBeNull();
  expect(parseAppDir("/")).toBeNull();
  expect(parseAppDir("remote:")).toBeNull();
  expect(parseAppDir(":app")).toBeNull();
  expect(parseAppDir("bad name:app")).toBeNull();
  expect(parseAppDir("/mnt/../app")).toBeNull();
  expect(parseAppDir("/mnt/./app")).toBeNull();
  expect(parseAppDir("/mnt//app")).toBeNull();
  expect(parseAppDir("remote:a/../b")).toBeNull();
  expect(parseAppDir("remote:a/./b")).toBeNull();
  expect(parseAppDir("remote:a//b")).toBeNull();
  expect(parseAppDir("remote:a\\b")).toBeNull();
  expect(parseAppDir("/mnt\\app")).toBeNull();
  expect(parseAppDir("remote:a\nb")).toBeNull();
  expect(parseAppDir("/mnt\tapp")).toBeNull();
  expect(parseAppDir("/mnt\0app")).toBeNull();
  expect(parseAppDir("/mnt/app/\u007f")).toBeNull();
  expect(parseAppDir("x".repeat(4097))).toBeNull();
});

test("isFullPath recognizes absolute local and remote path shapes", () => {
  expect(isFullPath("/mnt/app")).toBe(true);
  expect(isFullPath("remote:app")).toBe(true);
  expect(isFullPath("remote:/app")).toBe(true);
  expect(isFullPath("remote:")).toBe(true);
  expect(isFullPath("app/dir")).toBe(false);
  expect(isFullPath("")).toBe(false);
});

test("appDirFull returns the stored full path", () => {
  expect(appDirFull(local("/mnt/app"))).toBe("/mnt/app");
  expect(appDirFull(local("remote:app"))).toBe("remote:app");
});

test("appDirRel returns the path under scan root or empty when outside", () => {
  expect(appDirRel(local("remote:bucket/app"), "remote:bucket")).toBe("app");
  expect(appDirRel(local("remote:bucket/a/b"), "remote:bucket/")).toBe("a/b");
  expect(appDirRel(local("/mnt/app"), "/mnt")).toBe("app");
  expect(appDirRel(local("remote:other/app"), "remote:bucket")).toBe("");
  expect(appDirRel(local("/elsewhere/app"), "/mnt")).toBe("");
  expect(appDirRel(local("/mnt/app"), "")).toBe("");
});

test("isAppDirPath excludes only paths inside the app dir under the scan root", () => {
  const spec = local("remote:bucket/app");
  expect(isAppDirPath("app/a.zip", spec, "remote:bucket")).toBe(true);
  expect(isAppDirPath("app/nested/a.zip", spec, "remote:bucket")).toBe(true);
  expect(isAppDirPath("./app/a.zip", spec, "remote:bucket")).toBe(true);
  expect(isAppDirPath("appx/a.zip", spec, "remote:bucket")).toBe(false);
  expect(isAppDirPath("a/app/a.zip", spec, "remote:bucket")).toBe(false);
  expect(isAppDirPath("app", spec, "remote:bucket")).toBe(true);
  expect(isAppDirPath("", spec, "remote:bucket")).toBe(false);
  expect(isAppDirPath("app/a.zip", spec, "remote:other")).toBe(false);
  expect(isAppDirPath("app/a.zip", spec)).toBe(false);
});

test("category registry lists every destination and rejects unknown values", () => {
  expect(categories).toEqual([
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
  ]);
  expect(isCategory("awaiting_review")).toBe(true);
  expect(isCategory("unknown")).toBe(false);
  expect(isCategory(7)).toBe(false);
});

test("categoryPath joins the app dir, category, and full relative archive path", () => {
  expect(
    categoryPath(local("remote:app"), "complete_extraction", "backups/2025/monthly/archive.zip"),
  ).toBe("remote:app/complete_extraction/backups/2025/monthly/archive.zip");
  expect(categoryPath(local("/mnt/app"), "partial_extraction", "a/b.zip")).toBe(
    "/mnt/app/partial_extraction/a/b.zip",
  );
  expect(categoryPath(local("remote:app"), "failed_archives/corrupted_archives", "x.zip")).toBe(
    "remote:app/failed_archives/corrupted_archives/x.zip",
  );
  expect(categoryPath(local("remote:app"), "failed_archives/other", "x.zip")).toBe(
    "remote:app/failed_archives/other/x.zip",
  );
  expect(categoryPath(local("remote:app"), "protected_archives", "x.zip")).toBe(
    "remote:app/protected_archives/x.zip",
  );
  expect(categoryPath(local("remote:app"), "website_dumps", "x.zip")).toBe(
    "remote:app/website_dumps/x.zip",
  );
  expect(categoryPath(local("remote:app"), "torrent_dumps", "x.zip")).toBe(
    "remote:app/torrent_dumps/x.zip",
  );
  expect(categoryPath(local("remote:app"), "tiny_files", "x.zip")).toBe(
    "remote:app/tiny_files/x.zip",
  );
});

test("categoryPath throws on unsafe relative paths and unknown categories", () => {
  const spec = local("remote:app");
  expect(() => categoryPath(spec, "complete_extraction", "../x.zip")).toThrow();
  expect(() => categoryPath(spec, "complete_extraction", "/abs/x.zip")).toThrow();
  expect(() => categoryPath(spec, "complete_extraction", "a//x.zip")).toThrow();
  expect(() => categoryPath(spec, "complete_extraction", "a\\x.zip")).toThrow();
  expect(() => categoryPath(spec, "complete_extraction", "")).toThrow();
  expect(() => categoryPath(spec, "complete_extraction", "a/../x.zip")).toThrow();
  expect(() => categoryPath(spec, "nope" as never, "x.zip")).toThrow();
});

test("reviewPath preserves run, archive, and stem segments", () => {
  expect(reviewPath(local("remote:app"), 12, 7, "archive")).toBe(
    "remote:app/awaiting_review/12/7/archive",
  );
  expect(reviewPath(local("/mnt/app"), 3, 91, "my archive")).toBe(
    "/mnt/app/awaiting_review/3/91/my archive",
  );
  expect(() => reviewPath(local("remote:app"), 1, 2, "../evil")).toThrow();
});

test("skip reasons map to their destination categories", () => {
  expect(skip_category).toEqual({
    torrent: "torrent_dumps",
    website: "website_dumps",
    tiny: "tiny_files",
    empty: "tiny_files",
    password: "protected_archives",
    unreadable: "failed_archives/other",
  });
  expect(categoryForSkip("torrent")).toBe("torrent_dumps");
  expect(categoryForSkip("website")).toBe("website_dumps");
  expect(categoryForSkip("tiny")).toBe("tiny_files");
  expect(categoryForSkip("empty")).toBe("tiny_files");
  expect(categoryForSkip("password")).toBe("protected_archives");
  expect(categoryForSkip("unreadable")).toBe("failed_archives/other");
});
