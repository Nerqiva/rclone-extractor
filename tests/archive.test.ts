import { test, expect } from "bun:test";
import {
  isSupported,
  archive_type_groups,
  archive_types_all,
  supported_archive_types,
  isSupportedArchiveType,
  archiveTypeOf,
  parseSelectedArchiveTypes,
  stem,
  normalizeRel,
  createArchiveStats,
  addArchiveEntry,
  classifyArchive,
  isSafeRel,
} from "../src/archive";

test("supported", () => {
  expect(isSupported("a.zip")).toBe(true);
  expect(isSupported("a.tar.zst")).toBe(true);
  expect(isSupported("x.rar")).toBe(true);
  expect(isSupported("y.sqfs")).toBe(false);
});

test("paths", () => {
  expect(stem("dir/a.tar.gz")).toBe("a");
});

test("normalizeRel trims leading and trailing separators", () => {
  expect(normalizeRel("./a/b/")).toBe("a/b");
  expect(normalizeRel("/a/b/")).toBe("a/b");
  expect(normalizeRel("trash")).toBe("trash");
});

function statsFor(entries: [string, number][]) {
  const stats = createArchiveStats();
  for (const [path, size] of entries) addArchiveEntry(stats, path, size);
  return stats;
}

test("classifyArchive: empty archive", () => {
  expect(classifyArchive(statsFor([]))).toBe("empty");
});

test("classifyArchive: >=60% .torrent", () => {
  expect(
    classifyArchive(statsFor([
      ["a.torrent", 1000],
      ["b.torrent", 1000],
      ["c.torrent", 1000],
      ["big.bin", 200_000],
    ])),
  ).toBe("torrent");
  // 3 of 6 is below the threshold
  expect(
    classifyArchive(statsFor([
      ["a.torrent", 1000],
      ["b.torrent", 1000],
      ["c.torrent", 1000],
      ["d.bin", 200_000],
      ["e.bin", 200_000],
      ["f.bin", 200_000],
    ])),
  ).toBeNull();
});

test("classifyArchive: two or more distinct web extensions classify as website dump", () => {
  // Distinct extensions count, not files: 3 distinct exts, big files welcome.
  const website = statsFor([
    ["index.html", 150 * 1024],
    ["assets/style.css", 150 * 1024],
    ["assets/app.js", 150 * 1024],
    ["downloads/big-movie.bin", 200 * 1024],
  ]);
  expect(classifyArchive(website)).toBe("website");

  // A single distinct web extension, however many files, is not a website dump.
  const one = statsFor([
    ["index.html", 200 * 1024],
    ["a.html", 200 * 1024],
    ["b.html", 200 * 1024],
  ]);
  expect(classifyArchive(one)).toBeNull();

  // Nested directories count toward distinct extensions.
  const nested = statsFor([
    ["site/pages/home.html", 500],
    ["site/assets/css/main.scss", 500],
    ["site/assets/fonts/inter.woff2", 500],
    ["docs/readme.bin", 500],
  ]);
  expect(classifyArchive(nested)).toBe("website");

  // Case-insensitive extension matching.
  const upper = statsFor([
    ["INDEX.HTML", 500],
    ["STYLE.CSS", 500],
    ["X.JS", 500],
  ]);
  expect(classifyArchive(upper)).toBe("website");
});

test("classifyArchive: extension matching is case-insensitive", () => {
  const upper = statsFor([
    ["INDEX.HTML", 500],
    ["STYLE.CSS", 500],
    ["FONT.WOFF2", 500],
    ["APP.JS", 500],
    ["X.HTML", 500],
  ]);
  expect(classifyArchive(upper)).toBe("website");
  expect(classifyArchive(statsFor([
    ["A.TORRENT", 1000],
    ["B.TORRENT", 1000],
    ["C.TORRENT", 1000],
    ["D.BIN", 200 * 1024],
  ]))).toBe("torrent");
});

test("classifyArchive: >=60% tiny files, with exact 20KB boundary", () => {
  const tiny = statsFor([
    ["a", 100],
    ["b", 100],
    ["c", 100],
    ["d", 100],
    ["e", 100],
    ["f", 100],
    ["g", 100 * 1024],
    ["h", 100 * 1024],
    ["i", 100 * 1024],
    ["j", 100 * 1024],
  ]);
  expect(classifyArchive(tiny)).toBe("tiny");

  // exactly 20KB is not "smaller than 20KB"
  const boundary = statsFor([
    ["a", 20 * 1024], ["b", 20 * 1024], ["c", 20 * 1024], ["d", 20 * 1024], ["e", 20 * 1024],
    ["f", 100 * 1024], ["g", 100 * 1024], ["h", 100 * 1024], ["i", 100 * 1024], ["j", 100 * 1024],
  ]);
  expect(classifyArchive(boundary)).toBeNull();
});

test("classifyArchive: torrent takes precedence over tiny/website", () => {
  const stats = statsFor([
    ["a.torrent", 100],
    ["b.torrent", 100],
    ["c.torrent", 100],
    ["index.html", 100],
    ["x.js", 100],
  ]);
  expect(classifyArchive(stats)).toBe("torrent");
});

test("isSafeRel rejects backslash traversal and control characters", () => {
  expect(isSafeRel("dir/file.zip")).toBe(true);
  expect(isSafeRel("..\\evil")).toBe(false);
  expect(isSafeRel("dir\\..\\evil")).toBe(false);
  expect(isSafeRel("dir\nwith/newline.zip")).toBe(false);
  expect(isSafeRel("dir\rcarriage.zip")).toBe(false);
  expect(isSafeRel("dir/tab\there.zip")).toBe(false);
});

test("supported_archive_types lists every selectable type once, lowercase", () => {
  expect(supported_archive_types.length).toBeGreaterThan(0);
  expect(new Set(supported_archive_types).size).toBe(supported_archive_types.length);
  for (const t of supported_archive_types) expect(t.toLowerCase()).toBe(t);
  for (const t of [".tar.gz", ".zip", ".tar", ".rar", ".7z", ".iso"])
    expect(supported_archive_types as readonly string[]).toContain(t);
  for (const t of supported_archive_types) expect(isSupported(`x${t}`)).toBe(true);
  for (const t of [".apfs", ".arj", ".cab", ".cpio", ".dmg", ".qcow2", ".rpm", ".wim", ".xar", ".zipx"])
    expect(supported_archive_types as readonly string[]).toContain(t);
  expect(isSupported("single.gz")).toBe(false);
  expect(isSupported("single.bz2")).toBe(false);
  expect(isSupported("single.xz")).toBe(false);
  expect(new Set(archive_type_groups.flatMap((group) => group.types)).size).toBe(supported_archive_types.length);
});

test("isSupportedArchiveType narrows unknown values", () => {
  expect(isSupportedArchiveType(".zip")).toBe(true);
  expect(isSupportedArchiveType(".rar")).toBe(true);
  expect(isSupportedArchiveType(".gz")).toBe(false);
  expect(isSupportedArchiveType("")).toBe(false);
  expect(isSupportedArchiveType(null)).toBe(false);
  expect(isSupportedArchiveType(42)).toBe(false);
});

test("archiveTypeOf reports the queued type, case-insensitively, longest suffix first", () => {
  expect(archiveTypeOf("x.ZIP")).toBe(".zip");
  expect(archiveTypeOf("a/x.tar.gz")).toBe(".tar.gz");
  expect(archiveTypeOf("x.tgz")).toBe(".tgz");
  expect(archiveTypeOf("x.rar")).toBe(".rar");
  expect(archiveTypeOf("x.7z")).toBe(".7z");
  expect(archiveTypeOf("x.iso")).toBe(".iso");
  expect(archiveTypeOf("x.tar")).toBe(".tar");
  expect(archiveTypeOf("disk.qcow2")).toBe(".qcow2");
  expect(archiveTypeOf("rootfs.apfs")).toBe(".apfs");
  expect(archiveTypeOf("x.zip.001")).toBeNull();
  expect(archiveTypeOf("x.txt")).toBeNull();
  expect(archiveTypeOf("s.part1.rar")).toBe(".rar");
  expect(archiveTypeOf("s.part2.rar")).toBeNull();
  expect(archiveTypeOf("s.part01.rar")).toBe(".rar");
  expect(archiveTypeOf("s.r00")).toBeNull();
  expect(archiveTypeOf("s.7z.001")).toBe(".7z");
  expect(archiveTypeOf("s.7z.002")).toBeNull();
  expect(archiveTypeOf("s.7z.01")).toBeNull();
});

test("parseSelectedArchiveTypes defaults to all, keeps explicit empty, drops unknown", () => {
  const all = new Set(supported_archive_types);
  expect(parseSelectedArchiveTypes(null)).toEqual(all);
  expect(parseSelectedArchiveTypes(undefined)).toEqual(all);
  expect(parseSelectedArchiveTypes("")).toEqual(all);
  expect(parseSelectedArchiveTypes("   ")).toEqual(all);
  expect(parseSelectedArchiveTypes("not json")).toEqual(all);
  expect(parseSelectedArchiveTypes('"x"')).toEqual(all);
  expect(parseSelectedArchiveTypes('{"a":1}')).toEqual(all);
  expect(parseSelectedArchiveTypes("[]")).toEqual(new Set());
  expect(parseSelectedArchiveTypes('[".zip",".rar",".nope",1,null]')).toEqual(
    new Set([".zip", ".rar"]),
  );
  expect(parseSelectedArchiveTypes(JSON.stringify(supported_archive_types))).toEqual(all);
  expect(parseSelectedArchiveTypes(JSON.stringify(archive_types_all))).toEqual(all);
});
