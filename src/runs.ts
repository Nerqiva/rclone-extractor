import { store } from "./db";

export const stale_ms = 10 * 60 * 1000;

export async function liveRunIds(): Promise<Set<number>> {
  const cutoff = new Date(Date.now() - stale_ms).toISOString();
  const rows = await store.query<{ id: number | string }>(
    "SELECT id FROM runs WHERE finished_at IS NULL AND COALESCE(last_touch_at, started_at) >= ?",
    [cutoff],
  );
  return new Set(rows.map((r) => Number(r.id)));
}
