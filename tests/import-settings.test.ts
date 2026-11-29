import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";

const base = mkdtempSync(join(tmpdir(), "rx-import-settings-"));
const binDir = join(base, "bin");
mkdirSync(binDir, { recursive: true });
const bin = join(binDir, "rclone");
writeFileSync(
  bin,
  `#!/bin/sh\necho '  --config string'\necho '  --transfers int'\nexit 0\n`,
  { mode: 0o755 },
);
chmodSync(bin, 0o755);
process.env.RCLONE_BIN = bin;
process.env.RCLONEX_BIN = bin;
process.env.DATA_DIR = join(base, "data");
delete process.env.DATABASE_URL;

let db: typeof import("../src/db");
let app: Hono;

beforeAll(async () => {
  const { Hono } = await import("hono");
  db = await import("../src/db");
  await db.initDb();
  const { data } = await import("../src/routes/data");
  app = new Hono();
  app.route("/", data);
});

function backup(settings: Record<string, unknown>): Record<string, unknown> {
  return {
    version: 1,
    exported_at: new Date().toISOString(),
    settings,
    archives: [],
    runs: [],
    log_lines: [],
  };
}

async function postImport(settings: Record<string, unknown>): Promise<Response> {
  const form = new FormData();
  form.append(
    "archive",
    new File([JSON.stringify(backup(settings))], "backup.json", {
      type: "application/json",
    }),
  );
  return app.request("/import", { method: "POST", body: form });
}

test("unknown setting keys are ignored and known strings are restored", async () => {
  const res = await postImport({ scan_root: "remote:", evil_key: "x" });
  expect(res.status).toBe(200);
  expect(await db.getSetting("scan_root")).toBe("remote:");
  expect(
    await db.store.get1("SELECT value FROM settings WHERE key='evil_key'"),
  ).toBeNull();
});

test("old trash_subdir backups restore into rclone_extractor_app_dir", async () => {
  const res = await postImport({ trash_subdir: "legacy-subdir" });
  expect(res.status).toBe(200);
  expect(await db.getSetting("rclone_extractor_app_dir")).toBe("legacy-subdir");
  expect(
    await db.store.get1("SELECT value FROM settings WHERE key='trash_subdir'"),
  ).toBeNull();
});

test("old trash_dir backups restore into rclone_extractor_app_dir", async () => {
  const res = await postImport({ trash_dir: "legacy-trash" });
  expect(res.status).toBe(200);
  expect(await db.getSetting("rclone_extractor_app_dir")).toBe("legacy-trash");
  expect(
    await db.store.get1("SELECT value FROM settings WHERE key='trash_dir'"),
  ).toBeNull();
});

test("rclone_extractor_app_dir backups restore unchanged", async () => {
  const res = await postImport({ rclone_extractor_app_dir: "/srv/archives/app" });
  expect(res.status).toBe(200);
  expect(await db.getSetting("rclone_extractor_app_dir")).toBe(
    "/srv/archives/app",
  );
});

test("non-string setting values are rejected before any write", async () => {
  const res = await postImport({ concurrency: 4 });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { message: string }).message).toContain("expected a string");
  expect(await db.getSetting("concurrency")).toBe("1");
});

test("setting values with control characters are rejected", async () => {
  const res = await postImport({ scan_root: "a\nb" });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { message: string }).message).toContain("control characters");
});

test("extra-flag values are checked before storing but do not block a restore", async () => {
  // Unknown flags warn but still restore; capture the warning instead of
  // printing it into the test output.
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  try {
    const res = await postImport({ lsf_extra_flags: "--bogus-flag" });
    expect(res.status).toBe(200);
    expect(await db.getSetting("lsf_extra_flags")).toBe("--bogus-flag");
    expect(warnings.some((w) => w.includes("unknown flag(s) --bogus-flag"))).toBe(true);
  } finally {
    console.warn = originalWarn;
  }
});

test("valid flags, legacy remote_flags mapping and secret encryption survive", async () => {
  await db.setSetting("move_extra_flags", "");
  await db.setSetting("cat_extra_flags", "");
  const res = await postImport({
    remote_flags: "--transfers 2",
    rclonex_archive_password: "sekret",
  });
  expect(res.status).toBe(200);
  expect(await db.getSetting("move_extra_flags")).toBe("--transfers 2");
  expect(await db.getSetting("cat_extra_flags")).toBe("--transfers 2");
  expect(await db.getSetting("rclonex_archive_password")).toBe("sekret");
  const row = await db.store.get1<{ value: string }>(
    "SELECT value FROM settings WHERE key='rclonex_archive_password'",
  );
  expect(row?.value).not.toBe("sekret");
});
