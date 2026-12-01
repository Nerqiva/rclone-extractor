import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-engineerror-"));
delete process.env.DATABASE_URL;

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");

beforeAll(async () => {
  db = await import("../src/db");
  await db.initDb();
  engine = await import("../src/engine");
});

test("invalid run paths refuse to create a run", async () => {
  const before = await db.store.get1<{ count: number }>("SELECT COUNT(*) AS count FROM runs");
  await db.setSetting("scan_root", "");
  await engine.runEngine();
  const after = await db.store.get1<{ count: number }>("SELECT COUNT(*) AS count FROM runs");
  expect(engine.engineState.stage).toBe("idle");
  expect(engine.engineState.starting).toBe(false);
  expect(engine.engineState.running).toBe(false);
  expect(after?.count).toBe(before?.count);
  expect(engine.engineState.lastError).toContain("scan_root");
});
