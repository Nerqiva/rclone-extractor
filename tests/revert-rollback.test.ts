import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Partial-failure rollback needs a controllable rclone; run in a clean child
// process with a stub binary and a fresh DB.
const child_script = `
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const base = mkdtempSync(join(tmpdir(), "rx-revert-rb-"));
const scanRoot = join(base, "scan");
mkdirSync(scanRoot, { recursive: true });
const appDir = join(scanRoot, "app");
const orderLog = join(base, "order.log");

const corrupted = join(appDir, "failed_archives", "corrupted_archives");
mkdirSync(corrupted, { recursive: true });
writeFileSync(join(corrupted, "m.zip"), "one");
writeFileSync(join(corrupted, "m.zip.002"), "two");

const binDir = join(base, "bin");
mkdirSync(binDir, { recursive: true });
const stub = '#!/bin/sh\\n' +
  'if [ "$1" = "--config" ]; then shift 2; fi\\n' +
  'cmd="$1"; shift\\n' +
  'case "$cmd" in\\n' +
  '  lsl) last=""; for a in "$@"; do last="$a"; done; case "$last" in *failed_archives*) echo x; exit 0;; *) exit 3;; esac;;\\n' +
  '  moveto) src="$1"; dst="$2"; echo "moveto $src -> $dst" >> "' + orderLog + '"; case "$dst" in *.002) exit 1;; esac; mkdir -p "$(dirname "$dst")"; cp "$src" "$dst" 2>/dev/null; rm -f "$src"; exit 0;;\\n' +
  'esac\\nexit 0\\n';
const binPath = join(binDir, "rclone");
writeFileSync(binPath, stub);
chmodSync(binPath, 0o755);
process.env.RCLONE_BIN = binPath;
process.env.RCLONEX_BIN = binPath;

const db = await import(${JSON.stringify(join(process.cwd(), "src/db"))});
const engine = await import(${JSON.stringify(join(process.cwd(), "src/engine"))});
const { app_dir_setting_key } = await import(${JSON.stringify(join(process.cwd(), "src/appdir"))});

await db.initDb();
await db.setSetting("scan_root", scanRoot);
await db.setSetting("rclone_conf", "");
await db.setSetting(app_dir_setting_key, appDir);

const ts = new Date().toISOString();
await db.store.run(
  "INSERT INTO archives(path, size, status, error_kind, created_at, updated_at, last_run_id, parts, retry) VALUES('m.zip', 3, 'failed', 'corrupted', ?, ?, NULL, ?, 0)",
  [ts, ts, JSON.stringify(["m.zip.002"])],
);
const row = await db.store.get1("SELECT id FROM archives WHERE path='m.zip'");
const id = Number(row.id);

const result = await engine.performRevert(id);
assert(result.kind === "rejected", "expected rejected, got " + JSON.stringify(result));
assert(result.message.includes("all moved parts were rolled back"), "rollback note: " + result.message);

const order = readFileSync(orderLog, "utf8").trim().split("\\n");
// forward part1, forward part2 (fails), rollback part1 in reverse
assert(order.length === 3, "expected 3 moveto calls, got " + order.length + " :: " + order.join(" | "));
assert(order[0].includes(corrupted + "/m.zip ->"), "forward part1 first: " + order[0]);
assert(order[1].includes(corrupted + "/m.zip.002 ->"), "forward part2 second: " + order[1]);
assert(order[2].includes("-> " + corrupted + "/m.zip"), "reverse rollback last: " + order[2]);

// part1 source restored, part2 never moved, nothing left at original location
assert(existsSync(join(corrupted, "m.zip")), "part1 restored after rollback");
assert(existsSync(join(corrupted, "m.zip.002")), "part2 untouched");
assert(!existsSync(join(scanRoot, "m.zip")), "no stray at original location");
assert(!existsSync(join(scanRoot, "m.zip.002")), "no stray part at original location");

// archive not marked reverted on rejection
const after = await db.store.get1("SELECT status, retry FROM archives WHERE id=?", [id]);
assert(after.status === "failed" && !Boolean(after.retry), "row untouched on rollback");

console.log("CHILD_OK");
`;

test("a partial revert rolls back in reverse", () => {
  const dir = mkdtempSync(join(tmpdir(), "rx-revert-rb-test-"));
  const scriptPath = join(dir, "check.ts");
  writeFileSync(scriptPath, child_script);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "RCLONE_BIN" || k === "RCLONEX_BIN" || k === "DATABASE_URL") continue;
    env[k] = v;
  }
  env.DATA_DIR = mkdtempSync(join(tmpdir(), "rx-revert-rb-data-"));
  const r = Bun.spawnSync(["bun", scriptPath], { env, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).toContain("CHILD_OK");
  expect(r.exitCode).toBe(0);
});
