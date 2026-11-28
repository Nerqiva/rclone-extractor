import { test, expect, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "rx-restore-"));
process.env.DATA_DIR = base;
delete process.env.DATABASE_URL;

const markers = join(base, "markers");
const binDir = join(base, "bin");
const moveLog = join(base, "move.log");
mkdirSync(markers, { recursive: true });
mkdirSync(binDir, { recursive: true });

const script = `#!/bin/sh
if [ "$1" = "--config" ]; then shift 2; fi
case "$1" in
  lsl)
    case "$2" in
      *trash*)
        if [ -f "${markers}/fail_probe" ]; then exit 1; fi
        if [ -f "${markers}/absent3" ]; then exit 3; fi
        if [ -f "${markers}/absent" ]; then exit 0; fi
        echo "present"; exit 0 ;;
      *) exit 0 ;;
    esac
    ;;
  moveto) echo "$*" >> "${moveLog}"; exit 0 ;;
esac
exit 0
`;
writeFileSync(join(binDir, "rclone"), script, { mode: 0o755 });
process.env.PATH = `${binDir}:${process.env.PATH}`;

let store: typeof import("../src/db").store;
let setSetting: typeof import("../src/db").setSetting;
let performPasswordMove: typeof import("../src/engine").performPasswordMove;

async function insertDeleted(path: string): Promise<number> {
  const id = await store.insertReturningId(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at) VALUES(?, 1, 'deleted', 'password', 't', 't')",
    [path],
  );
  await store.run(
    "INSERT INTO log_lines(scope, ref_id, kind, ts, line) VALUES('archive', ?, 'extract', 't', 'raw line')",
    [id],
  );
  return id;
}

beforeAll(async () => {
  const db = await import("../src/db");
  store = db.store;
  setSetting = db.setSetting;
  await db.initDb();
  const scanRoot = join(base, "scan");
  mkdirSync(scanRoot, { recursive: true });
  await setSetting("scan_root", scanRoot);
  await setSetting("trash_subdir", "trash");
  performPasswordMove = (await import("../src/engine")).performPasswordMove;
});

beforeEach(async () => {
  await store.run("DELETE FROM archives");
  await store.run("DELETE FROM log_lines");
  for (const name of ["fail_probe", "absent", "absent3"]) {
    rmSync(join(markers, name), { force: true });
  }
  rmSync(moveLog, { force: true });
});

test("restore drops the row only when lsl confirms the trash copy is gone", async () => {
  writeFileSync(join(markers, "absent"), "");
  const id = await insertDeleted("gone/protected.rar");
  const result = await performPasswordMove("restore", id);
  expect(result.kind).toBe("dropped");
  expect(await store.get1("SELECT id FROM archives WHERE id=?", [id])).toBeNull();
  expect(
    await store.get1("SELECT id FROM log_lines WHERE scope='archive' AND ref_id=?", [id]),
  ).toBeNull();
});

test("rclone's DirNotFound exit also confirms absence and drops the row", async () => {
  writeFileSync(join(markers, "absent3"), "");
  const id = await insertDeleted("gone3/protected.rar");
  const result = await performPasswordMove("restore", id);
  expect(result.kind).toBe("dropped");
  expect(await store.get1("SELECT id FROM archives WHERE id=?", [id])).toBeNull();
});

test("a failed lsl keeps the archive row and its log", async () => {
  writeFileSync(join(markers, "fail_probe"), "");
  const id = await insertDeleted("failed/protected.rar");
  const result = await performPasswordMove("restore", id);
  expect(result.kind).not.toBe("dropped");
  expect(await store.get1("SELECT id FROM archives WHERE id=?", [id])).not.toBeNull();
  expect(
    await store.get1("SELECT line FROM log_lines WHERE scope='archive' AND ref_id=?", [id]),
  ).not.toBeNull();
});

test("a present trash copy is restored normally", async () => {
  const id = await insertDeleted("back/protected.rar");
  const result = await performPasswordMove("restore", id);
  expect(result.kind).toBe("moved");
  const row = await store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE id=?", [id],
  );
  expect(row?.status).toBe("queued");
  expect(existsSync(moveLog)).toBe(true);
});
