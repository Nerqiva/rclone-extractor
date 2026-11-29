import { test, expect } from "bun:test";
import { isTmpDirPath, type TmpDirSpec } from "../src/tmpdir";

test("paths inside a relative tmp dir are excluded from scanning", () => {
  const spec: TmpDirSpec = { kind: "relative", value: "work/.Rclone-Extractor-tmp" };
  expect(isTmpDirPath("work/.Rclone-Extractor-tmp", spec)).toBe(true);
  expect(isTmpDirPath("work/.Rclone-Extractor-tmp/resume/7/a.zip", spec)).toBe(true);
  expect(isTmpDirPath("work/incoming/a.zip", spec)).toBe(false);
  expect(isTmpDirPath("work/.Rclone-Extractor-tmp-other/a.zip", spec)).toBe(false);
});

test("an absolute tmp dir is never a relative scan path", () => {
  const spec: TmpDirSpec = { kind: "absolute", value: "remote:tmp" };
  expect(isTmpDirPath("remote:tmp/resume/7/a.zip", spec)).toBe(false);
  expect(isTmpDirPath("a.zip", spec)).toBe(false);
  expect(isTmpDirPath("a.zip", null)).toBe(false);
});
