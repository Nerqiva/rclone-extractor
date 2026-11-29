import { test, expect, beforeAll, beforeEach } from "bun:test";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

let base = "";
let markDir = "";
let rcloneLog = "";
let rclonexLog = "";
let store: typeof import("../src/db").store;
let setSetting: typeof import("../src/db").setSetting;
let runEngine: typeof import("../src/engine").runEngine;
let engineState: typeof import("../src/engine").engineState;
let app: Hono;

function logText(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "rx-skip-inflight-"));
  markDir = join(base, "marks");
  const binDir = join(base, "bin");
  mkdirSync(markDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(base, "scan"), { recursive: true });
  rcloneLog = join(base, "rclone.log");
  rclonexLog = join(base, "rclonex.log");

  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONEX_BIN = join(binDir, "rclonex");

  writeFileSync(join(markDir, "scan_out"), "./one.zip;100000\n");
  writeFileSync(join(markDir, "list_out"), "40000 ./big.bin\n");

  writeFileSync(
    join(binDir, "rclone"),
    `#!/bin/sh
echo "rclone $*" >> "${rcloneLog}"
if [ "$1" = "--config" ]; then shift 2; fi
if [ "$1" = "lsl" ]; then echo "present"; exit 0; fi
if [ "$1" = "lsf" ]; then
  case "$*" in
    *Rclone-Extractor-tmp*) cat "${markDir}/list_out"; exit 0 ;;
    *) cat "${markDir}/scan_out"; exit 0 ;;
  esac
fi
if [ "$1" = "archive" ] && [ "$2" = "list" ]; then
  cat "${markDir}/list_out"; exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(binDir, "rclonex"),
    `#!/bin/sh
echo "rclonex $*" >> "${rclonexLog}"
# Parent exits at once; the grandchild keeps the inherited pipes open so a
# cancelled engine has to unblock its output pumps to return promptly.
(sleep 10) &
exit 0
`,
    { mode: 0o755 },
  );

  const db = await import("../src/db");
  store = db.store;
  setSetting = db.setSetting;
  await db.initDb();
  await setSetting("scan_root", join(base, "scan"));
  await setSetting("rclone_extractor_app_dir", "/rclone-extractor-app");
  await setSetting("remote_flags", "");
  await setSetting("min_archive_size", "0");
  await setSetting("max_archive_size", "0");
  await setSetting("retry_cooldown_seconds", "0");

  const eng = await import("../src/engine");
  runEngine = eng.runEngine;
  engineState = eng.engineState;

  const { actions } = await import("../src/routes/actions");
  app = new Hono();
  app.route("/", actions);
});

beforeEach(async () => {
  rmSync(rcloneLog, { force: true });
  rmSync(rclonexLog, { force: true });
  await setSetting("scan_cache_key", "");
  await setSetting("scan_cache_state", "incomplete");
});

test("skipping an in-flight extraction halts it before promote and trash", async () => {
  const running = runEngine();
  const deadline = Date.now() + 5000;
  while (!logText(rclonexLog).includes("archive extract") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(logText(rclonexLog)).toContain("archive extract");

  const job = [...engineState.jobs.values()].find((j) => j.status === "active");
  expect(job?.id).toBeGreaterThan(0);

  const form = new FormData();
  form.set("target", "archive");
  form.set("id", String(job!.id));
  const postedAt = Date.now();
  const res = await app.request("/run/skip", { method: "POST", body: form });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("Skipping");

  await running;
  expect(Date.now() - postedAt).toBeLessThan(3000);

  const row = await store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE path='one.zip'",
  );
  expect(row?.status).toBe("queued");
  expect(row?.error_kind).toBeNull();
  const rcloneCommands = logText(rcloneLog);
  expect(rcloneCommands).not.toContain(" move ");
  expect(rcloneCommands).not.toContain(" moveto ");
}, 15_000);

test("hard stopping an in-flight extraction halts it before promote and trash", async () => {
  const running = runEngine();
  const deadline = Date.now() + 5000;
  while (!logText(rclonexLog).includes("archive extract") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(logText(rclonexLog)).toContain("archive extract");

  const form = new FormData();
  form.set("mode", "hard");
  const res = await app.request("/run/stop", { method: "POST", body: form });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("Stopping immediately");

  await running;

  const row = await store.get1<{ status: string; error_kind: string | null }>(
    "SELECT status, error_kind FROM archives WHERE path='one.zip'",
  );
  expect(row?.status).toBe("queued");
  expect(row?.error_kind).toBeNull();
  const rcloneCommands = logText(rcloneLog);
  expect(rcloneCommands).not.toContain(" move ");
  expect(rcloneCommands).not.toContain(" moveto ");
}, 15_000);
