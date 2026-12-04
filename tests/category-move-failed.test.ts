import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Run in a clean child so shared-suite env and database state cannot leak in.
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
  const binPath = join(dir, "rclonex");
  writeFileSync(binPath, `#!/bin/sh\nif [ "$1" = "--config" ]; then shift 2; fi\ncase "$1" in\n  version) echo 'rclonex v0.0.0-test' ;;\n  lsl) case "$*" in *protected_archives*) exit 3 ;; *) echo present ;; esac ;;\n  moveto) echo 'destination is not a directory' >&2; exit 1 ;;\nesac\n`, { mode: 0o755 });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "RCLONEX_BIN" || k === "DATABASE_URL") continue;
    env[k] = v;
  }
  env.RCLONEX_BIN = binPath;
  env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-catmove-data-"));
  const r = Bun.spawnSync(["bun", scriptPath], { env, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).toContain("CHILD_OK");
  expect(r.exitCode).toBe(0);
});
