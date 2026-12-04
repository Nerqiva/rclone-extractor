import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `Moving to <category> failed` needs a real rclone; run in a clean child
// process so shared-suite env (RCLONE_BIN stubs, shared store) can't leak in.
const child_script = `
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "rx-catmove-scan-"));
const scanRoot = join(base, "scan");
mkdirSync(scanRoot, { recursive: true });
const archiveName = "rx-catmove-secret.zip";
writeFileSync(join(scanRoot, archiveName), "zip");

const db = await import(${JSON.stringify(join(process.cwd(), "src/db"))});
await db.initDb();
const engine = await import(${JSON.stringify(join(process.cwd(), "src/engine"))});
const { app_dir_setting_key } = await import(${JSON.stringify(join(process.cwd(), "src/appdir"))});

await db.setSetting("scan_root", scanRoot);
await db.setSetting("rclone_conf", "");
const appDir = join(scanRoot, "app");
mkdirSync(appDir, { recursive: true });
// destination parent is a regular file, so rclone moveto must fail
writeFileSync(join(appDir, "protected_archives"), "not a directory");
await db.setSetting(app_dir_setting_key, appDir);

const ts = new Date().toISOString();
await db.store.run(
  "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at, last_run_id, parts) VALUES(?, 3, 'auto_skipped', 'password', ?, ?, NULL, '[]')",
  [archiveName, ts, ts],
);
const row = await db.store.get1<{ id: number }>("SELECT id FROM archives WHERE path = ?", [archiveName]);

const result = await engine.performPasswordMove("delete", Number(row!.id));
if (result.kind !== "rejected") throw new Error("expected rejected, got " + JSON.stringify(result));
if (!result.message.includes("Moving to protected_archives failed")) throw new Error("missing phase: " + result.message);
if (!result.message.includes("all moved parts were rolled back")) throw new Error("missing rollback note: " + result.message);
if (result.message.includes("Move to " + "category failed")) throw new Error("stale string: " + result.message);
console.log("CHILD_OK");
`;

test("a failed password move reports Moving to protected_archives failed", () => {
  const dir = mkdtempSync(join(tmpdir(), "rx-catmove-test-"));
  const scriptPath = join(dir, "check.ts");
  writeFileSync(scriptPath, child_script);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "RCLONE_BIN" || k === "RCLONEX_BIN" || k === "DATABASE_URL") continue;
    env[k] = v;
  }
  env.RCLONE_BIN = "/usr/bin/rclone";
  env.RCLONEX_BIN = "rclonex";
  env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-catmove-data-"));
  const r = Bun.spawnSync(["bun", scriptPath], { env, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).toContain("CHILD_OK");
  expect(r.exitCode).toBe(0);
});
