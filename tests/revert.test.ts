import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Revert touches a real rclone local remote; run in a clean child process so
// shared-suite env (RCLONE_BIN stubs, shared store) can't leak in.
const child_script = `
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const db = await import(${JSON.stringify(join(process.cwd(), "src/db"))});
const engine = await import(${JSON.stringify(join(process.cwd(), "src/engine"))});
const { app_dir_setting_key } = await import(${JSON.stringify(join(process.cwd(), "src/appdir"))});

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const base = mkdtempSync(join(tmpdir(), "rx-revert-scan-"));
const scanRoot = join(base, "scan");
mkdirSync(scanRoot, { recursive: true });
const appDir = join(scanRoot, "app");
mkdirSync(appDir, { recursive: true });

await db.initDb();
await db.setSetting("scan_root", scanRoot);
await db.setSetting("rclone_conf", "");
await db.setSetting(app_dir_setting_key, appDir);

const DATA = ${JSON.stringify(process.env.DATA_DIR ?? "")};

async function insertRow({ path, status = "failed", error_kind = "corrupted", parts = "[]", retry = 0 }) {
  const ts = new Date().toISOString();
  await db.store.run(
    "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at, last_run_id, parts, retry) VALUES(?, 3, ?, ?, ?, ?, NULL, ?, ?)",
    [path, status, error_kind, ts, ts, parts, retry],
  );
  const row = await db.store.get1("SELECT id FROM archives WHERE path = ?", [path]);
  return Number(row.id);
}

// ---- 1. Revert moves archive + parts back to scan_root, marks retry=TRUE ----
const corrupted = join(appDir, "failed_archives", "corrupted_archives");
mkdirSync(join(corrupted, "a"), { recursive: true });
writeFileSync(join(corrupted, "a", "b.zip"), "zip");
writeFileSync(join(corrupted, "a", "b.zip.002"), "part2");
const id1 = await insertRow({ path: "a/b.zip", error_kind: "corrupted", parts: JSON.stringify(["a/b.zip.002"]) });

// keep a per-archive log row to prove history is kept
await db.store.run(
  "INSERT INTO log_lines(scope, ref_id, kind, ts, level, line) VALUES('archive', ?, 'extract', ?, 'info', 'x')",
  [id1, new Date().toISOString()],
);

const r1 = await engine.performRevert(id1);
assert(r1.kind === "reverted", "expected reverted, got " + JSON.stringify(r1));
assert(existsSync(join(scanRoot, "a", "b.zip")), "archive back at original location");
assert(existsSync(join(scanRoot, "a", "b.zip.002")), "part back at original location");
assert(!existsSync(join(corrupted, "a", "b.zip")), "archive removed from failed_archives");
assert(!existsSync(join(corrupted, "a", "b.zip.002")), "part removed from failed_archives");
const row1 = await db.store.get1("SELECT status, error_kind, retry FROM archives WHERE id=?", [id1]);
assert(row1.status === "queued", "status queued, got " + row1.status);
assert(row1.error_kind === null, "error_kind null");
assert(Boolean(row1.retry), "retry TRUE");
const logs = await db.store.query("SELECT line FROM log_lines WHERE scope='archive' AND ref_id=?", [id1]);
assert(logs.length >= 1, "per-archive logs kept");

// ---- 2. REJECT if destination already exists; no overwrite ----
const id2 = await insertRow({ path: "c.zip", error_kind: "other" });
mkdirSync(join(appDir, "failed_archives", "other"), { recursive: true });
writeFileSync(join(appDir, "failed_archives", "other", "c.zip"), "fromfailed");
writeFileSync(join(scanRoot, "c.zip"), "original"); // dest occupied
const r2 = await engine.performRevert(id2);
assert(r2.kind === "rejected", "expected rejected dest-exists");
assert(readFileSync(join(scanRoot, "c.zip"), "utf8") === "original", "no overwrite at dest");
assert(existsSync(join(appDir, "failed_archives", "other", "c.zip")), "source untouched on reject");

// ---- 3. REJECT if source not in failed_archives ----
const id3 = await insertRow({ path: "missing.zip", error_kind: "other" }); // no file in category
const r3 = await engine.performRevert(id3);
assert(r3.kind === "rejected", "expected rejected source-missing");

// ---- 4. REJECT source_missing / killed / app_dir_not_configured kinds ----
const idSM = await insertRow({ path: "x.zip", error_kind: "source_missing" });
assert((await engine.performRevert(idSM)).kind === "rejected", "source_missing rejected");
const idK = await insertRow({ path: "k.zip", error_kind: "killed" });
assert((await engine.performRevert(idK)).kind === "rejected", "killed rejected");
const idA = await insertRow({ path: "a2.zip", error_kind: "app_dir_not_configured" });
assert((await engine.performRevert(idA)).kind === "rejected", "app_dir_not_configured rejected");
const idU = await insertRow({ path: "u.zip", error_kind: "unsafe_path" });
assert((await engine.performRevert(idU)).kind === "rejected", "unsafe_path kind rejected");

// ---- 5. REJECT unsafe stored path ----
const idUnsafe = await insertRow({ path: "../evil.zip", error_kind: "other" });
assert((await engine.performRevert(idUnsafe)).kind === "rejected", "unsafe rel rejected");

// ---- 6. REJECT not failed / invalid app dir ----
const idQ = await insertRow({ path: "q.zip", status: "queued", error_kind: null });
assert((await engine.performRevert(idQ)).kind === "rejected", "non-failed rejected");
await db.setSetting(app_dir_setting_key, "not-a-full-path");
const idAp = await insertRow({ path: "ap.zip", error_kind: "other" });
assert((await engine.performRevert(idAp)).kind === "rejected", "invalid app dir rejected");
await db.setSetting(app_dir_setting_key, appDir);

// ---- 7. REJECT invalid id / not found ----
assert((await engine.performRevert(-1)).kind === "rejected", "invalid id rejected");
assert((await engine.performRevert(999999)).kind === "rejected", "not found rejected");

// ---- 8. Deferred reverts: at most one pending per archive, drained ----
mkdirSync(join(appDir, "failed_archives", "other", "d"), { recursive: true });
writeFileSync(join(appDir, "failed_archives", "other", "d", "z.zip"), "zip");
const idD = await insertRow({ path: "d/z.zip", error_kind: "other" });
const eng = engine.engineState;
eng.running = true;
const queued1 = engine.queueRevert(idD);
const queued2 = engine.queueRevert(idD);
assert(queued1 === true, "first queueRevert true");
assert(queued2 === false, "duplicate queueRevert rejected");
assert(eng.deferredReverts.length === 1, "at most one pending per archive");
eng.running = false;
await engine.drainDeferredReverts();
assert(eng.deferredReverts.length === 0, "drained");
const rowD = await db.store.get1("SELECT status, retry FROM archives WHERE id=?", [idD]);
assert(rowD.status === "queued" && Boolean(rowD.retry), "deferred revert applied");
assert(existsSync(join(scanRoot, "d", "z.zip")), "deferred moved back");

// ---- 9. Rejected deferred revert is logged to run errors, not archive log ----
const idR = await insertRow({ path: "nope.zip", error_kind: "other" }); // no source
const before = await db.store.query("SELECT line FROM log_lines WHERE scope='archive' AND ref_id=?", [idR]);
eng.deferredReverts.push(idR);
await engine.drainDeferredReverts();
const runErrors = await db.store.query("SELECT line FROM log_lines WHERE scope='run' AND kind='errors'");
assert(runErrors.some((l) => String(l.line).includes("revert id=" + idR + " rejected")), "rejection logged to run errors");
const after = await db.store.query("SELECT line FROM log_lines WHERE scope='archive' AND ref_id=?", [idR]);
assert(after.length === before.length, "no archive-log append on reject");

console.log("CHILD_OK");
`;

test("revert moves a failed archive back, rejects safely, defers single-flight", () => {
  const dir = mkdtempSync(join(tmpdir(), "rx-revert-test-"));
  const scriptPath = join(dir, "check.ts");
  writeFileSync(scriptPath, child_script);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "RCLONE_BIN" || k === "RCLONEX_BIN" || k === "DATABASE_URL") continue;
    env[k] = v;
  }
  env.RCLONE_BIN = "/usr/bin/rclone";
  env.RCLONEX_BIN = "/usr/bin/rclone";
  env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-revert-data-"));
  const r = Bun.spawnSync(["bun", scriptPath], { env, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).toContain("CHILD_OK");
  expect(r.exitCode).toBe(0);
});
