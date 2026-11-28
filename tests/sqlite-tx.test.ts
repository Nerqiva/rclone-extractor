import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-sqlite-tx-"));
delete process.env.DATABASE_URL;

let SqliteStore: typeof import("../src/db/sqlite").SqliteStore;

beforeAll(async () => {
  SqliteStore = (await import("../src/db/sqlite")).SqliteStore;
});

async function freshStore() {
  const store = new SqliteStore();
  await store.init();
  await store.run("CREATE TABLE IF NOT EXISTS tx_probe (id INTEGER PRIMARY KEY, v TEXT)");
  await store.run("DELETE FROM tx_probe");
  return store;
}

test("transactions serialize writes on their own connection", async () => {
  const store = await freshStore();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const first = store.transaction(async (tx) => {
    await tx.run("INSERT INTO tx_probe(id, v) VALUES(?, ?)", [1, "first"]);
    await gate;
  });
  await new Promise((r) => setTimeout(r, 50));
  // The first transaction has written but not committed; readers see nothing.
  expect((await store.query("SELECT id FROM tx_probe")).length).toBe(0);
  const second = store.transaction(async (tx) => {
    await tx.run("INSERT INTO tx_probe(id, v) VALUES(?, ?)", [2, "second"]);
  });
  release();
  await Promise.all([first, second]);
  const rows = await store.query<{ id: number }>("SELECT id FROM tx_probe ORDER BY id");
  expect(rows.map((r) => r.id)).toEqual([1, 2]);
  await store.close();
});

test("a failed transaction rolls back and leaves the store usable", async () => {
  const store = await freshStore();
  await expect(
    store.transaction(async (tx) => {
      await tx.run("INSERT INTO tx_probe(id, v) VALUES(?, ?)", [99, "bad"]);
      throw new Error("boom");
    }),
  ).rejects.toThrow("boom");
  expect((await store.query("SELECT id FROM tx_probe")).length).toBe(0);
  await store.run("INSERT INTO tx_probe(id, v) VALUES(?, ?)", [1, "ok"]);
  expect((await store.query("SELECT id FROM tx_probe")).length).toBe(1);
  await store.close();
});

test("a failed transaction does not roll back an unrelated write", async () => {
  const store = await freshStore();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let ordinary!: Promise<void>;
  const txPromise = store.transaction(async (tx) => {
    await tx.run("INSERT INTO tx_probe(id, v) VALUES(?, ?)", [1, "tx"]);
    // Queued behind the transaction, not joined to it.
    ordinary = store.run("INSERT INTO tx_probe(id, v) VALUES(?, ?)", [2, "ordinary"]);
    await gate;
    throw new Error("boom");
  });
  await new Promise((r) => setTimeout(r, 50));
  release();
  await expect(txPromise).rejects.toThrow("boom");
  await ordinary;
  const rows = await store.query<{ id: number }>("SELECT id FROM tx_probe ORDER BY id");
  expect(rows.map((r) => r.id)).toEqual([2]);
  await store.close();
});
