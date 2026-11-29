import { test, expect } from "bun:test";
import { parseAppDir } from "../src/appdir";
import {
  parseTmpDir,
  tmpRootPath,
  tmpTopSegment,
  tmpStemDir,
  tmpRunDir,
  tmpArchiveDir,
  tmpResumeDir,
  tmpResumeStemDir,
  resume_dir,
  tmp_dir,
  tmp_run_dir_re,
} from "../src/tmpdir";

const ROOT = "remote:bucket";
const APP = "remote:bucket/app";
const ad = (value: string) => parseAppDir(value)!;

test("default relative value is accepted", () => {
  const spec = parseTmpDir(tmp_dir, ROOT, ad(APP));
  expect(spec).toEqual({ kind: "relative", value: ".Rclone-Extractor-tmp" });
});

test("nested relative value is accepted and normalized", () => {
  expect(parseTmpDir("tmp/deep/work/", ROOT, ad(APP))).toEqual({
    kind: "relative",
    value: "tmp/deep/work",
  });
  expect(parseTmpDir("./tmp", ROOT, ad(APP))).toEqual({ kind: "relative", value: "tmp" });
});

test("absolute remote path is preserved", () => {
  expect(parseTmpDir("myremote:path/to/tmp", ROOT, ad(APP))).toEqual({
    kind: "absolute",
    value: "myremote:path/to/tmp",
  });
  expect(parseTmpDir("remote:", ROOT, ad(APP))).toBeNull();
});

test("absolute local path is preserved", () => {
  expect(parseTmpDir("/mnt/nas/tmp", ROOT, ad(APP))).toEqual({
    kind: "absolute",
    value: "/mnt/nas/tmp",
  });
  expect(parseTmpDir("/", ROOT, ad(APP))).toBeNull();
});

test("absolute tmp overlapping the scan root is refused", () => {
  const spec = ad("/data/scan/.app");
  expect(parseTmpDir("/", "/data/scan", spec)).toBeNull();
  expect(parseTmpDir("/data", "/data/scan", spec)).toBeNull();
  expect(parseTmpDir("/data/scan", "/data/scan", spec)).toBeNull();
  expect(parseTmpDir("/data/scan/tmp", "/data/scan", spec)).toBeNull();
  expect(parseTmpDir("/data/scan-trash", "/data/scan", spec)).not.toBeNull();
  expect(parseTmpDir("/data/tmp", "/data/scan", spec)).not.toBeNull();
});

test("empty values are rejected", () => {
  expect(parseTmpDir("", ROOT, ad(APP))).toBeNull();
  expect(parseTmpDir("   ", ROOT, ad(APP))).toBeNull();
});

test("dot segments are rejected", () => {
  expect(parseTmpDir(".", ROOT, ad(APP))).toBeNull();
  expect(parseTmpDir("a/./b", ROOT, ad(APP))).toBeNull();
  expect(parseTmpDir("..", ROOT, ad(APP))).toBeNull();
  expect(parseTmpDir("a/../../b", ROOT, ad(APP))).toBeNull();
});

test("refusing to overlap the scan root or the app dir", () => {
  expect(parseTmpDir(ROOT, ROOT, ad(APP))).toBeNull();
  expect(parseTmpDir("app", ROOT, ad(APP))).toBeNull();
  expect(parseTmpDir("app/archives", ROOT, ad(APP))).toBeNull();
  expect(parseTmpDir("app/subdir", ROOT, ad("remote:bucket/app/subdir"))).toBeNull();
  expect(parseTmpDir("tmp", ROOT, ad(APP))).not.toBeNull();
  expect(parseTmpDir("app", ROOT, null)).not.toBeNull();
});

test("absolute app dir under the root is protected", () => {
  const spec = ad("/data/scan/.app");
  expect(parseTmpDir(".app", "/data/scan", spec)).toBeNull();
  expect(parseTmpDir("/data/scan/.app/tmp", "/data/scan", spec)).toBeNull();
  expect(parseTmpDir("tmp", "/data/scan", spec)).not.toBeNull();
});

test("tmpRootPath resolves relative paths against the root", () => {
  expect(tmpRootPath(ROOT, { kind: "relative", value: "tmp" })).toBe("remote:bucket/tmp");
  expect(tmpRootPath(ROOT, { kind: "absolute", value: "/abs/tmp" })).toBe("/abs/tmp");
  expect(tmpRootPath(ROOT, { kind: "absolute", value: "remote:base/tmp" })).toBe("remote:base/tmp");
});

test("tmpTopSegment is the first segment for relative specs, null for absolute", () => {
  expect(tmpTopSegment({ kind: "relative", value: ".Rclone-Extractor-tmp" })).toBe(".Rclone-Extractor-tmp");
  expect(tmpTopSegment({ kind: "relative", value: "a/b/c" })).toBe("a");
  expect(tmpTopSegment({ kind: "absolute", value: "/abs/tmp" })).toBeNull();
});

test("run/archive/stem path layout", () => {
  expect(tmpRunDir("root/tmp", 42)).toBe("root/tmp/run_42");
  expect(tmpArchiveDir("root/tmp", 42, 7)).toBe("root/tmp/run_42/7");
  expect(tmpStemDir("root/tmp", 42, 7, "archive")).toBe("root/tmp/run_42/7/archive");
});

test("resume paths are keyed by archive and independent of the run", () => {
  expect(resume_dir).toBe("resume");
  expect(tmpResumeDir("root/tmp", 7)).toBe("root/tmp/resume/7");
  expect(tmpResumeStemDir("root/tmp", 7, "archive")).toBe(
    "root/tmp/resume/7/archive",
  );
});

test("tmp_run_dir_re matches only app-owned run dirs", () => {
  expect(tmp_run_dir_re.test("run_1")).toBe(true);
  expect(tmp_run_dir_re.test("run_12345")).toBe(true);
  expect(tmp_run_dir_re.test("123")).toBe(false);
  expect(tmp_run_dir_re.test("keep-me")).toBe(false);
  expect(tmp_run_dir_re.test("run_")).toBe(false);
  expect(tmp_run_dir_re.test("run_x")).toBe(false);
});
