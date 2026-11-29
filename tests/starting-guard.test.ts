import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-starting-guard-"));
delete process.env.DATABASE_URL;

let engine: typeof import("../src/engine");

beforeAll(async () => {
  await (await import("../src/db")).initDb();
  engine = await import("../src/engine");
});

test("runEngine refuses to start again while the first start is still pending", async () => {
  engine.engineState.running = false;
  engine.engineState.starting = true;
  engine.engineState.runId = 0;
  await engine.runEngine();
  expect(engine.engineState.runId).toBe(0);
  expect(engine.engineState.starting).toBe(true);
  engine.engineState.starting = false;
});

test("runEngine refuses to start a second concurrent run", async () => {
  engine.engineState.running = true;
  engine.engineState.starting = false;
  engine.engineState.runId = 0;
  await engine.runEngine();
  expect(engine.engineState.runId).toBe(0);
  engine.engineState.running = false;
});
