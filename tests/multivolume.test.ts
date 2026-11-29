import { test, expect, beforeAll } from "bun:test";
import {
  mkdtempSync,
  writeFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveVolumeOf,
  isArchiveVolumePart,
  parseArchiveParts,
} from "../src/archive";

test("volume sets share one key with ordered indexes", () => {
  expect(archiveVolumeOf("dir/set.part1.rar")).toEqual({
    key: "dir/set.part.rar",
    index: 1,
    first: true,
  });
  expect(archiveVolumeOf("dir/set.part02.rar")).toEqual({
    key: "dir/set.part.rar",
    index: 2,
    first: false,
  });
  expect(archiveVolumeOf("dir/set.7z.001")).toEqual({
    key: "dir/set.7z",
    index: 1,
    first: true,
  });
  expect(archiveVolumeOf("dir/set.7z.003")).toEqual({
    key: "dir/set.7z",
    index: 3,
    first: false,
  });
  expect(archiveVolumeOf("dir/old.rar")).toEqual({
    key: "dir/old.rar",
    index: 1,
    first: true,
  });
  expect(archiveVolumeOf("dir/old.r00")).toEqual({
    key: "dir/old.rar",
    index: 100,
    first: false,
  });
  expect(archiveVolumeOf("dir/single.zip")).toBeNull();
  expect(isArchiveVolumePart("dir/set.part2.rar")).toBe(true);
  expect(isArchiveVolumePart("dir/set.part1.rar")).toBe(false);
  expect(parseArchiveParts('["a.r00","b.r01"]')).toEqual(["a.r00", "b.r01"]);
  expect(parseArchiveParts("not json")).toEqual([]);
});

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");
let callsPath: string;
let scanRoot: string;

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-mv-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  const binDir = join(base, "bin");
  scanRoot = join(base, "scan");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scanRoot, { recursive: true });
  callsPath = join(base, "calls.log");

  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
echo "$*" >> "${callsPath}"
if [ "$1" = "lsf" ]; then
  case "$*" in
    *--dirs-only*) exit 0 ;;
  esac
  printf './set.part1.rar;100\\n./set.part2.rar;100\\n./old.rar;50\\n./old.r00;50\\n./split.7z.001;70\\n./split.7z.002;70\\n./single.zip;40\\n'
  exit 0
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  printf '40000 ./big.bin\\n'
  exit 0
fi
exit 0
`;
  for (const name of ["rclone", "rclonex"]) {
    const path = join(binDir, name);
    writeFileSync(path, script, { mode: 0o755 });
    chmodSync(path, 0o755);
  }
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONE_BIN = join(binDir, "rclone");
  process.env.RCLONEX_BIN = join(binDir, "rclonex");

  db = await import("../src/db");
  await db.initDb();
  await db.setSetting("scan_root", scanRoot);
  await db.setSetting("rclone_extractor_app_dir", "/rclone-extractor-app");
  await db.setSetting("min_archive_size", "0");
  await db.setSetting("max_archive_size", "0");
  engine = await import("../src/engine");
  await engine.runEngine();
});

function calls(): string {
  return readFileSync(callsPath, "utf8");
}

test("one queue row per set with all companion volumes attached", async () => {
  const rows = await db.store.query<{ path: string; parts: string; status: string }>(
    "SELECT path, parts, status FROM archives ORDER BY path",
  );
  const byPath = new Map(rows.map((r) => [r.path, r]));
  expect([...byPath.keys()].sort()).toEqual([
    "old.rar",
    "set.part1.rar",
    "single.zip",
    "split.7z.001",
  ]);
  expect(parseArchiveParts(byPath.get("set.part1.rar")!.parts)).toEqual([
    "set.part2.rar",
  ]);
  expect(parseArchiveParts(byPath.get("old.rar")!.parts)).toEqual(["old.r00"]);
  expect(parseArchiveParts(byPath.get("split.7z.001")!.parts)).toEqual([
    "split.7z.002",
  ]);
  expect(parseArchiveParts(byPath.get("single.zip")!.parts)).toEqual([]);
  for (const row of rows) expect(row.status).toBe("done");
});

test("every volume of a set is moved to its category", () => {
  const log = calls();
  for (const rel of [
    "set.part1.rar",
    "set.part2.rar",
    "old.rar",
    "old.r00",
    "split.7z.001",
    "split.7z.002",
    "single.zip",
  ]) {
    expect(log).toContain(
      `moveto ${scanRoot}/${rel} /rclone-extractor-app/complete_extraction/${rel}`,
    );
  }
  const extractLines = log.split("\n").filter((l) => l.startsWith("archive extract "));
  expect(extractLines.some((l) => l.includes("set.part2.rar"))).toBe(false);
});

test("job cards and archive rows show one small parts badge per set", async () => {
  const { progressPanel } = await import("../src/routes/dashboard");
  const panel = await progressPanel();
  expect(panel).toContain(">2 parts</span>");
  expect((panel.match(/>2 parts<\/span>/g) ?? []).length).toBe(3);

  const { readArchiveLogRows, renderArchiveLogRows } = await import("../src/archiverows");
  const rows = await readArchiveLogRows(engine.engineState.runId);
  const html = renderArchiveLogRows(rows);
  expect(html).toContain(">2 parts</span>");
  expect((html.match(/>2 parts<\/span>/g) ?? []).length).toBe(3);
  expect(html).not.toContain(">1 parts</span>");
});
