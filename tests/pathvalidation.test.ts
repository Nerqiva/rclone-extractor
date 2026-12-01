import { test, expect } from "bun:test";
import { validateRunPaths } from "../src/pathvalidation";
import { configuredRemoteNames } from "../src/rclone";

const valid = {
  scan_root: "drive:/incoming",
  rclone_extractor_app_dir: "/srv/rclonex",
  tmp_dir: ".Rclone-Extractor-tmp",
};

test("accepts valid local and configured remote paths", () => {
  expect(validateRunPaths(valid, new Set(["drive"]))).toEqual([]);
});

test("reads configured remote names from rclone.conf sections", async () => {
  expect(await configuredRemoteNames("[drive]\ntype = local\n\n[archive-2]\ntype = s3\n"))
    .toEqual(new Set(["drive", "archive-2"]));
});

test("reports invalid local shape, unknown remotes, and missing scan root", () => {
  const problems = validateRunPaths({
    scan_root: "missing:/incoming",
    rclone_extractor_app_dir: "/srv/../rclonex",
    tmp_dir: ".Rclone-Extractor-tmp",
  }, new Set(["drive"]));
  expect(problems.map(({ field }) => field)).toEqual([
    "scan_root",
    "rclone_extractor_app_dir",
  ]);
  expect(problems[0]?.message).toContain('remote "missing"');
  expect(problems[1]?.message).toContain("full path");
});

test("checks absolute tmp paths against the effective remote config", () => {
  const problems = validateRunPaths({
    ...valid,
    tmp_dir: "unknown:/tmp",
  }, new Set(["drive"]));
  expect(problems).toHaveLength(1);
  expect(problems[0]?.field).toBe("tmp_dir");
  expect(problems[0]?.message).toContain('remote "unknown"');
});

test("rejects tmp paths that overlap configured paths", () => {
  const problems = validateRunPaths({
    scan_root: "/srv/data",
    rclone_extractor_app_dir: "/srv/data/app",
    tmp_dir: "/srv/data/app/tmp",
  }, new Set());
  expect(problems.some(({ field }) => field === "tmp_dir")).toBe(true);
});
