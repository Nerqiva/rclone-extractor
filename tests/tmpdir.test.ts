import { test, expect } from "bun:test";
import { isTmpDirPath, tmpExtractedDataDir, type TmpDirSpec } from "../src/tmpdir";

test("paths inside a relative tmp dir are excluded from scanning", () => {
  const spec: TmpDirSpec = { kind: "relative", value: "work/.Rclone-Extractor-tmp" };
  expect(isTmpDirPath("work/.Rclone-Extractor-tmp", spec)).toBe(true);
  expect(isTmpDirPath("work/.Rclone-Extractor-tmp/extrated-data/7/a.zip", spec)).toBe(true);
  expect(isTmpDirPath("work/incoming/a.zip", spec)).toBe(false);
  expect(isTmpDirPath("work/.Rclone-Extractor-tmp-other/a.zip", spec)).toBe(false);
});

test("archive extraction data path is stable across runs", () => {
  expect(tmpExtractedDataDir("/scan/.Rclone-Extractor-tmp", 7)).toBe(
    "/scan/.Rclone-Extractor-tmp/extrated-data/7",
  );
});

test("an absolute tmp dir is never a relative scan path", () => {
  const spec: TmpDirSpec = { kind: "absolute", value: "remote:tmp" };
  expect(isTmpDirPath("remote:tmp/extrated-data/7/a.zip", spec)).toBe(false);
  expect(isTmpDirPath("a.zip", spec)).toBe(false);
  expect(isTmpDirPath("a.zip", null)).toBe(false);
});
