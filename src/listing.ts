import { archiveVolumeOf, isSafeRel } from "./archive";
import { getSetting, store } from "./db";

export { setArchiveStatus } from "./db";

/** Statuses stored on a listing item and mirrored onto the archive row. */
export type ListingStatus =
  | "queued"
  | "processing"
  | "failed"
  | "auto_skipped"
  | "partially_extracted"
  | "awaiting_review"
  | "done"
  | "deleted";

/** The queue never picks these up on its own, no matter the size limits. */
export const excludedStatuses = new Set<string>([
  "failed",
  "processing",
  "auto_skipped",
  "partially_extracted",
  "awaiting_review",
  "done",
  "deleted",
]);

export interface Listing {
  id: number;
  scan_root: string;
  prefix: string;
  next_index: number;
}

export interface ListingItem {
  archive_id: string;
  path: string;
  size: number;
  status: ListingStatus;
}

/** Listing retention is a whole number of days; 0 disables cleanup. */
export function parseRetentionDays(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return 7;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 0 || days > 3650) return null;
  return days;
}

export interface FoundArchive {
  path: string;
  size: number;
}

const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const nowIso = () => new Date().toISOString();

function randomPrefix(used: Set<string>): string {
  const bytes = new Uint8Array(3);
  for (let attempt = 0; attempt < 100; attempt++) {
    crypto.getRandomValues(bytes);
    const value = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
    if (!used.has(value)) return value;
  }
  throw new Error("could not generate a unique listing prefix");
}

function canonicalStatus(status: string): ListingStatus {
  if (status === "extracting") return "processing";
  if (status === "skipped") return "auto_skipped";
  return status as ListingStatus;
}

export async function getListing(scanRoot: string): Promise<Listing | null> {
  const row = await store.get1<{
    id: number | string;
    scan_root: string;
    prefix: string;
    next_index: number | string;
  }>("SELECT id, scan_root, prefix, next_index FROM archive_listings WHERE scan_root = ?", [
    scanRoot,
  ]);
  if (!row) return null;
  return {
    id: Number(row.id),
    scan_root: row.scan_root,
    prefix: row.prefix,
    next_index: Number(row.next_index),
  };
}

export async function listingItems(listingId: number): Promise<ListingItem[]> {
  const rows = await store.query<{
    archive_id: string;
    path: string;
    size: number | string;
    status: string;
  }>(
    "SELECT archive_id, path, size, status FROM archive_listing_items WHERE listing_id = ? ORDER BY path",
    [listingId],
  );
  return rows.map((r) => ({
    archive_id: r.archive_id,
    path: r.path,
    size: Number(r.size),
    status: r.status as ListingStatus,
  }));
}

/**
 * Replace the listing for a root in one transaction. Callers must pass a
 * complete, successful scan: nothing is written when a scan fails or stops.
 */
export async function replaceListing(
  scanRoot: string,
  found: FoundArchive[],
): Promise<Listing> {
  const previous = await getListing(scanRoot);
  const previousItems = previous ? await listingItems(previous.id) : [];
  const archiveRows = await store.query<{
    path: string;
    status: string;
    error_kind: string | null;
  }>("SELECT path, status, error_kind FROM archives");
  const archiveByPath = new Map(
    archiveRows.map((row) => [
      row.path,
      { status: canonicalStatus(row.status), error_kind: row.error_kind },
    ]),
  );
  const reinspectKnown = (await getSetting("auto_skip_known", "1")) === "0";
  const usedPrefixes = new Set(
    (await store.query<{ prefix: string }>("SELECT prefix FROM archive_listings")).map(
      (row) => row.prefix,
    ),
  );
  if (previous) usedPrefixes.delete(previous.prefix);
  const prefix = previous ? previous.prefix : randomPrefix(usedPrefixes);

  const preserved = new Map<string, { archive_id: string; status: ListingStatus }>();
  let nextIndex = previous ? previous.next_index : 0;
  for (const item of previousItems) {
    const head = `${prefix}-`;
    if (item.archive_id.startsWith(head)) {
      const suffix = Number(item.archive_id.slice(head.length));
      if (Number.isInteger(suffix) && suffix >= nextIndex) nextIndex = suffix + 1;
    }
    preserved.set(item.path, {
      archive_id: item.archive_id,
      status: canonicalStatus(item.status),
    });
  }

  const ts = nowIso();
  const items: ListingItem[] = [];
  const seenPaths = new Set<string>();
  for (const row of found) {
    if (!isSafeRel(row.path)) continue;
    if (seenPaths.has(row.path)) continue;
    seenPaths.add(row.path);
    const old = preserved.get(row.path);
    const archive_id = old?.archive_id ?? `${prefix}-${nextIndex++}`;
    const known = archiveByPath.get(row.path);
    let status: ListingStatus = old?.status ?? known?.status ?? "queued";
    if (
      reinspectKnown &&
      status === "auto_skipped" &&
      (known?.error_kind === "torrent" || known?.error_kind === "website")
    ) {
      status = "queued";
    }
    items.push({ archive_id, path: row.path, size: row.size, status });
  }

  const listingId = await store.transaction(async (tx) => {
    let id: number;
    if (previous) {
      id = previous.id;
      await tx.run("DELETE FROM archive_listing_items WHERE listing_id = ?", [id]);
      await tx.run(
        "UPDATE archive_listings SET prefix = ?, next_index = ?, updated_at = ? WHERE id = ?",
        [prefix, nextIndex, ts, id],
      );
    } else {
      id = await tx.insertReturningId(
        "INSERT INTO archive_listings(scan_root, prefix, next_index, created_at, updated_at) VALUES(?, ?, ?, ?, ?)",
        [scanRoot, prefix, nextIndex, ts, ts],
      );
    }
    for (const item of items) {
      await tx.run(
        "INSERT INTO archive_listing_items(archive_id, listing_id, path, size, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
        [item.archive_id, id, item.path, item.size, item.status, ts, ts],
      );
    }
    return id;
  });

  return {
    id: listingId,
    scan_root: scanRoot,
    prefix,
    next_index: nextIndex,
  };
}

/** Delete only listing data; archives, runs and logs are left untouched. */
export async function cleanupExpiredListings(retentionDays: number): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const expired = await store.query<{ id: number | string }>(
    "SELECT id FROM archive_listings WHERE updated_at < ?",
    [cutoff],
  );
  if (expired.length === 0) return 0;
  const ids = expired.map((row) => Number(row.id));
  await store.transaction(async (tx) => {
    for (const id of ids) {
      await tx.run("DELETE FROM archive_listing_items WHERE listing_id = ?", [id]);
      await tx.run("DELETE FROM archive_listings WHERE id = ?", [id]);
    }
  });
  return ids.length;
}

export async function ensureArchiveRow(path: string, size: number): Promise<number> {
  const ts = nowIso();
  await store.run(
    "INSERT OR IGNORE INTO archives(path, size, status, created_at, updated_at) VALUES(?, ?, 'queued', ?, ?)",
    [path, size, ts, ts],
  );
  const row = await store.get1<{ id: number | string }>(
    "SELECT id FROM archives WHERE path = ?",
    [path],
  );
  return Number(row?.id ?? 0);
}

export interface QueuedRow {
  id: number;
  path: string;
  size: number;
  parts: string;
}

/**
 * Build the queue in one transaction. Companion volumes come from the whole
 * listing, not only from the candidate set, so an excluded volume still lands
 * in its first volume's parts list.
 */
export async function queueArchives(
  all: ListingItem[],
  candidates: ListingItem[],
): Promise<QueuedRow[]> {
  const partsByKey = new Map<string, { path: string; index: number }[]>();
  for (const item of all) {
    const vol = archiveVolumeOf(item.path);
    if (!vol || vol.first) continue;
    const list = partsByKey.get(vol.key) ?? [];
    list.push({ path: item.path, index: vol.index });
    partsByKey.set(vol.key, list);
  }
  const partsOf = (path: string): string => {
    const vol = archiveVolumeOf(path);
    const parts = (vol ? partsByKey.get(vol.key) ?? [] : [])
      .slice()
      .sort((a, b) => a.index - b.index || a.path.localeCompare(b.path))
      .map((p) => p.path);
    return JSON.stringify(parts);
  };

  const ts = nowIso();
  return store.transaction(async (tx) => {
    const rows: QueuedRow[] = [];
    for (const item of candidates) {
      await tx.run(
        "INSERT OR IGNORE INTO archives(path, size, status, created_at, updated_at) VALUES(?, ?, 'queued', ?, ?)",
        [item.path, item.size, ts, ts],
      );
      const found = await tx.get1<{ id: number | string }>(
        "SELECT id FROM archives WHERE path = ?",
        [item.path],
      );
      const id = Number(found?.id ?? 0);
      const parts = partsOf(item.path);
      await tx.run(
        "UPDATE archives SET size = ?, status = 'queued', error_kind = NULL, parts = ?, updated_at = ? WHERE id = ?",
        [item.size, parts, ts, id],
      );
      await tx.run(
        "UPDATE archive_listing_items SET status = 'queued', updated_at = ? WHERE path = ?",
        [ts, item.path],
      );
      rows.push({ id, path: item.path, size: item.size, parts });
    }
    return rows;
  });
}
