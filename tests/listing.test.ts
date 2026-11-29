import { test, expect, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db");
let listing: typeof import("../src/listing");

beforeAll(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-listing-"));
  delete process.env.DATABASE_URL;
  db = await import("../src/db");
  await db.initDb();
  listing = await import("../src/listing");
});

beforeEach(async () => {
  await db.store.run("DELETE FROM archive_listing_items");
  await db.store.run("DELETE FROM archive_listings");
  await db.store.run("DELETE FROM archives");
  await db.store.run("DELETE FROM settings WHERE key='listing_retention_days'");
  await db.store.run("DELETE FROM settings WHERE key='auto_skip_known'");
  await db.setSetting("listing_retention_days", "7");
});

test("ids use a three-character prefix and a zero-based suffix, unique per listing", async () => {
  const l = await listing.replaceListing("root", [
    { path: "a.zip", size: 1 },
    { path: "b.zip", size: 2 },
    { path: "c.zip", size: 3 },
  ]);
  const items = await listing.listingItems(l.id);
  expect(items.map((i) => i.archive_id)).toEqual([`${l.prefix}-0`, `${l.prefix}-1`, `${l.prefix}-2`]);
  expect(l.prefix).toMatch(/^[A-Za-z0-9]{3}$/);
  expect(new Set(items.map((i) => i.archive_id)).size).toBe(3);
});

test("the prefix is stable for a root and distinct for another root", async () => {
  const first = await listing.replaceListing("root", [{ path: "a.zip", size: 1 }]);
  const again = await listing.replaceListing("root", [{ path: "a.zip", size: 1 }]);
  expect(again.prefix).toBe(first.prefix);
  const other = await listing.replaceListing("other", [{ path: "a.zip", size: 1 }]);
  expect(other.prefix).not.toBe(first.prefix);
  expect(await listing.getListing("root")).not.toBeNull();
  expect(await listing.getListing("other")).not.toBeNull();
});

test("a regeneration preserves matched ids and statuses and advances the suffix", async () => {
  const first = await listing.replaceListing("root", [
    { path: "a.zip", size: 1 },
    { path: "b.zip", size: 2 },
  ]);
  const id = await listing.ensureArchiveRow("a.zip", 1);
  await listing.setArchiveStatus(id, "done", null);

  const second = await listing.replaceListing("root", [
    { path: "a.zip", size: 1 },
    { path: "c.zip", size: 3 },
  ]);
  expect(second.id).toBe(first.id);
  const items = await listing.listingItems(second.id);
  expect(items.find((i) => i.path === "a.zip")?.archive_id).toBe(`${first.prefix}-0`);
  expect(items.find((i) => i.path === "a.zip")?.status).toBe("done");
  expect(items.find((i) => i.path === "c.zip")?.archive_id).toBe(`${first.prefix}-2`);
  expect(items.some((i) => i.path === "b.zip")).toBe(false);
});

test("auto_skip_known off queues reappearing known dumps at listing time", async () => {
  await db.store.run(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at) VALUES(?, ?, 'auto_skipped', 'torrent', ?, ?)",
    ["dump.zip", 1, new Date().toISOString(), new Date().toISOString()],
  );
  const kept = await listing.replaceListing("root", [{ path: "dump.zip", size: 1 }]);
  expect((await listing.listingItems(kept.id))[0]?.status).toBe("auto_skipped");

  await listing.replaceListing("root", []);
  await db.setSetting("auto_skip_known", "0");
  const again = await listing.replaceListing("root", [{ path: "dump.zip", size: 1 }]);
  expect((await listing.listingItems(again.id))[0]?.status).toBe("queued");
});

test("unsafe and duplicate paths never enter a listing", async () => {
  const l = await listing.replaceListing("root", [
    { path: "a.zip", size: 1 },
    { path: "a.zip", size: 2 },
    { path: "../escape.zip", size: 3 },
    { path: "/abs.zip", size: 4 },
  ]);
  expect(await listing.listingItems(l.id)).toEqual([
    { archive_id: `${l.prefix}-0`, path: "a.zip", size: 1, status: "queued" },
  ]);
});

test("the queue excludes failed, processing, auto_skipped and partially_extracted", () => {
  for (const s of ["failed", "processing", "auto_skipped", "partially_extracted"]) {
    expect(listing.excludedStatuses.has(s)).toBe(true);
  }
  expect(listing.excludedStatuses.has("queued")).toBe(false);
});

test("setArchiveStatus mirrors onto the listing item and respects the guard", async () => {
  await listing.replaceListing("root", [{ path: "a.zip", size: 1 }]);
  const id = await listing.ensureArchiveRow("a.zip", 1);
  expect(await listing.setArchiveStatus(id, "failed", "other")).toBe(true);
  const item = await db.store.get1<{ status: string }>(
    "SELECT status FROM archive_listing_items WHERE path='a.zip'",
  );
  expect(item?.status).toBe("failed");
  expect(
    await listing.setArchiveStatus(id, "queued", null, ["failed", "done"]),
  ).toBe(false);
  const after = await db.store.get1<{ status: string }>(
    "SELECT status FROM archives WHERE id=?",
    [id],
  );
  expect(after?.status).toBe("failed");
});

test("retention deletes only expired listings and never touches archives", async () => {
  const fresh = await listing.replaceListing("fresh", [{ path: "fresh.zip", size: 1 }]);
  const old = await listing.replaceListing("old", [{ path: "old.zip", size: 1 }]);
  await db.store.run(
    "UPDATE archive_listings SET updated_at=? WHERE id=?",
    [new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), old.id],
  );
  await listing.ensureArchiveRow("old.zip", 1);

  expect(await listing.cleanupExpiredListings(7)).toBe(1);
  expect(await listing.getListing("old")).toBeNull();
  expect(await listing.getListing("fresh")).not.toBeNull();
  expect(await listing.listingItems(old.id)).toEqual([]);
  expect(await listing.listingItems(fresh.id)).toHaveLength(1);
  expect(
    await db.store.get1("SELECT id FROM archives WHERE path='old.zip'"),
  ).not.toBeNull();
});

test("retention 0 disables cleanup", async () => {
  const old = await listing.replaceListing("old", [{ path: "old.zip", size: 1 }]);
  await db.store.run(
    "UPDATE archive_listings SET updated_at=? WHERE id=?",
    [new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), old.id],
  );
  expect(await listing.cleanupExpiredListings(0)).toBe(0);
  expect(await listing.getListing("old")).not.toBeNull();
});
