import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: typeof import("../src/db");
let engine: typeof import("../src/engine");

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-review-size-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;
  const binDir = join(base, "bin");
  const scanRoot = join(base, "scan");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scanRoot, { recursive: true });

  const script = `#!/bin/sh
if [ "$1" = "--config" ]; then
  shift 2
fi
command="$1"
shift
case "$command" in
  version) echo 'rclonex v0.0.0-test'; exit 0 ;;
  lsl) echo 'entry'; exit 0 ;;
  lsf)
    case "$*" in
      *--dirs-only*) exit 0 ;;
      *--fast-list*)
        printf './good-set.part1.rar;100\\n./good-set.part2.rar;100\\n./bad-set.part1.rar;100\\n./bad-set.part2.rar;100\\n'
        exit 0 ;;
      *Rclone-Extractor-tmp*)
        while read -r target size; do
          if [ "$target" = "$1" ]; then printf './big.bin;%s\\n' "$size"; exit 0; fi
        done < '${base}/extractions'
        exit 0 ;;
      *) exit 0 ;;
    esac ;;
  archive)
    if [ "$1" = "extract" ]; then
      case "$2" in
        *good-set*) printf '%s %s\\n' "$3" 195 >> '${base}/extractions' ;;
        *bad-set*) printf '%s %s\\n' "$3" 190 >> '${base}/extractions' ;;
      esac
      echo 'extraction failed' 1>&2
      exit 1
    fi
    exit 0 ;;
esac
exit 0
`;
  writeFileSync(join(binDir, "rclonex"), script, { mode: 0o755 });
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  process.env.RCLONEX_BIN = join(binDir, "rclonex");

  db = await import("../src/db");
  await db.initDb();
  await db.setSetting("scan_root", scanRoot);
  await db.setSetting("rclone_extractor_app_dir", join(scanRoot, "app"));
  await db.setSetting("retry_cooldown_seconds", "0");
  await db.setSetting("min_archive_size", "0");
  await db.setSetting("max_archive_size", "0");

  engine = await import("../src/engine");
  await engine.runEngine();
});

test("the byte check sums all volumes and uses 95 percent as a strict boundary", async () => {
  const rows = await db.store.query<{
    path: string;
    status: string;
    error_kind: string | null;
    review_state: string | null;
  }>(
    "SELECT path, status, error_kind, review_state FROM archives WHERE path LIKE '%-set.part1.rar' ORDER BY path",
  );
  expect(rows.map((r) => r.path)).toEqual(["bad-set.part1.rar", "good-set.part1.rar"]);

  const good = rows.find((r) => r.path === "good-set.part1.rar")!;
  expect(good.status).toBe("awaiting_review");
  expect(good.review_state).toBe("awaiting_review");

  const bad = rows.find((r) => r.path === "bad-set.part1.rar")!;
  expect(bad.status).toBe("failed");
  expect(bad.error_kind).toBe("corrupted");
});
