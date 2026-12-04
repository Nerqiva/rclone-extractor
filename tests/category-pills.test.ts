import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  categories,
  categoryForRow,
  movingToCategoryPhase,
  isCategoryMovePhase,
  app_dir_setting_key,
} from "../src/appdir";
import { categoryPill } from "../src/cardui";
import { renderArchiveLogRows, type ArchiveLogRow } from "../src/archiverows";
import { renderFailureCards, renderSkipCards, type ErrorRow } from "../src/errorrows";
import { renderPasswordList, type PasswordRow } from "../src/passwordrows";

// ---------- movingToCategoryPhase / isCategoryMovePhase ----------

test("movingToCategoryPhase names the raw destination category", () => {
  expect(movingToCategoryPhase("complete_extraction")).toBe("Moving to complete_extraction");
  expect(movingToCategoryPhase("protected_archives")).toBe("Moving to protected_archives");
  expect(movingToCategoryPhase("torrent_dumps")).toBe("Moving to torrent_dumps");
  expect(movingToCategoryPhase("failed_archives/corrupted_archives")).toBe(
    "Moving to failed_archives/corrupted_archives",
  );
  expect(movingToCategoryPhase("failed_archives/other")).toBe("Moving to failed_archives/other");
});

test("isCategoryMovePhase matches every category move and nothing else", () => {
  for (const category of categories) {
    expect(isCategoryMovePhase(movingToCategoryPhase(category))).toBe(true);
  }
  expect(isCategoryMovePhase("Moving to destination")).toBe(false);
  expect(isCategoryMovePhase("Moving to")).toBe(false);
  expect(isCategoryMovePhase("Moving to ")).toBe(false);
  expect(isCategoryMovePhase("Moving to nope")).toBe(false);
  expect(isCategoryMovePhase("Moving to complete_extraction now")).toBe(false);
  expect(isCategoryMovePhase("moving to complete_extraction")).toBe(false);
  expect(isCategoryMovePhase("Moving to " + "category")).toBe(false);
  expect(isCategoryMovePhase("")).toBe(false);
  expect(isCategoryMovePhase(null)).toBe(false);
  expect(isCategoryMovePhase(undefined)).toBe(false);
});

// ---------- categoryPill ----------

test("categoryPill renders a raw escaped pill, nothing when no category", () => {
  expect(categoryPill("protected_archives")).toBe('<span class="pill">protected_archives</span>');
  expect(categoryPill("failed_archives/corrupted_archives")).toBe(
    '<span class="pill">failed_archives/corrupted_archives</span>',
  );
  expect(categoryPill(null)).toBe("");
  expect(categoryPill(undefined)).toBe("");
  expect(categoryPill("")).toBe("");
  // no humanizing; escaping applied
  expect(categoryPill("a<b>&c" as string)).toBe('<span class="pill">a&lt;b&gt;&amp;c</span>');
});

// ---------- categoryForRow ----------

test("categoryForRow maps kinds, statuses, and review ordering", () => {
  const base = { error_kind: null, review_state: "", review_decision: null };

  // done / deleted / auto_skipped
  expect(categoryForRow({ ...base, status: "done" })).toBe("complete_extraction");
  expect(categoryForRow({ ...base, status: "deleted" })).toBe("protected_archives");
  expect(categoryForRow({ ...base, status: "auto_skipped", error_kind: "torrent" })).toBe("torrent_dumps");
  expect(categoryForRow({ ...base, status: "auto_skipped", error_kind: "website" })).toBe("website_dumps");
  expect(categoryForRow({ ...base, status: "auto_skipped", error_kind: "tiny" })).toBe("tiny_files");
  expect(categoryForRow({ ...base, status: "auto_skipped", error_kind: "empty" })).toBe("tiny_files");

  // password kind -> protected_archives (even when deleted)
  expect(categoryForRow({ ...base, status: "auto_skipped", error_kind: "password" })).toBe(
    "protected_archives",
  );
  expect(categoryForRow({ ...base, status: "deleted", error_kind: "password" })).toBe(
    "protected_archives",
  );

  // kind checks come before blanket status='deleted'
  expect(categoryForRow({ ...base, status: "deleted", error_kind: "source_missing" })).toBeNull();
  expect(categoryForRow({ ...base, status: "deleted", error_kind: "torrent" })).toBe("torrent_dumps");
  expect(categoryForRow({ ...base, status: "deleted", error_kind: "website" })).toBe("website_dumps");
  expect(categoryForRow({ ...base, status: "deleted", error_kind: "tiny" })).toBe("tiny_files");
  expect(categoryForRow({ ...base, status: "deleted", error_kind: "empty" })).toBe("tiny_files");

  // source_missing -> null
  expect(categoryForRow({ ...base, status: "failed", error_kind: "source_missing" })).toBeNull();
  expect(categoryForRow({ ...base, status: "failed", error_kind: "source_missing", review_state: "applied", review_decision: "accept" })).toBeNull();

  // awaiting_review -> null unless review applied+accept -> partial_extraction
  expect(categoryForRow({ ...base, status: "awaiting_review" })).toBeNull();
  expect(categoryForRow({ ...base, status: "awaiting_review", review_state: "pending", review_decision: "accept" })).toBeNull();
  expect(categoryForRow({ ...base, status: "awaiting_review", review_state: "applied", review_decision: null })).toBeNull();
  expect(categoryForRow({ ...base, status: "awaiting_review", review_state: "applied", review_decision: "accept" })).toBe(
    "partial_extraction",
  );

  // review applied+accept -> partial_extraction
  expect(categoryForRow({ ...base, status: "partially_extracted", review_state: "applied", review_decision: "accept" })).toBe(
    "partial_extraction",
  );
  expect(categoryForRow({ ...base, status: "failed", review_state: "applied", review_decision: "accept" })).toBe(
    "partial_extraction",
  );
  expect(
    categoryForRow({ ...base, status: "failed", error_kind: "review_rejected", review_state: "applied", review_decision: "reject" }),
  ).toBe("failed_archives/corrupted_archives");
  expect(categoryForRow({ ...base, status: "failed", review_state: "applied", review_decision: "reject" })).toBe(
    "failed_archives/other",
  );

  // failed kinds
  expect(categoryForRow({ ...base, status: "failed", error_kind: "corrupted" })).toBe(
    "failed_archives/corrupted_archives",
  );
  expect(categoryForRow({ ...base, status: "failed", error_kind: "review_rejected" })).toBe(
    "failed_archives/corrupted_archives",
  );
  expect(categoryForRow({ ...base, status: "failed", error_kind: "other" })).toBe("failed_archives/other");
  expect(categoryForRow({ ...base, status: "failed", error_kind: "promote" })).toBe("failed_archives/other");
  expect(categoryForRow({ ...base, status: "failed", error_kind: null })).toBe("failed_archives/other");

  // no category -> null
  expect(categoryForRow({ ...base, status: "processing" })).toBeNull();
  expect(categoryForRow({ ...base, status: "queued" })).toBeNull();
  expect(categoryForRow({ ...base, status: "partially_extracted" })).toBeNull();
  expect(categoryForRow({ ...base, status: "unknown_status" })).toBeNull();
});

// ---------- category pill on every card kind ----------

const archiveRow = (over: Partial<ArchiveLogRow>): ArchiveLogRow => ({
  id: 1,
  path: "dir/archive.zip",
  size: 10,
  status: "done",
  error_kind: null,
  updated_at: new Date().toISOString(),
  parts: "[]",
  ...over,
});

test("renderArchiveLogRows shows the category name pill; none when unknown", () => {
  const done = renderArchiveLogRows([archiveRow({ status: "done" })]);
  expect(done).toContain("complete_extraction");

  const failedCorrupted = renderArchiveLogRows([archiveRow({ status: "failed", error_kind: "corrupted" })]);
  expect(failedCorrupted).toContain("failed_archives/corrupted_archives");

  const failedOther = renderArchiveLogRows([archiveRow({ status: "failed", error_kind: "promote" })]);
  expect(failedOther).toContain("failed_archives/other");

  const skipped = renderArchiveLogRows([archiveRow({ status: "auto_skipped", error_kind: "torrent" })]);
  expect(skipped).toContain("torrent_dumps");

  const protectedRow = renderArchiveLogRows([archiveRow({ status: "deleted", error_kind: "password" })]);
  expect(protectedRow).toContain("protected_archives");

  // source_missing -> no category pill
  const sourceMissing = renderArchiveLogRows([archiveRow({ status: "failed", error_kind: "source_missing" })]);
  expect(sourceMissing).not.toContain("failed_archives");
  expect(sourceMissing).not.toContain("<span class=\"pill\">complete_extraction</span>");

  // active/processing with no known destination -> no pill
  const processing = renderArchiveLogRows([archiveRow({ status: "processing" })]);
  expect(processing).not.toContain("<span class=\"pill\">complete_extraction</span>");
  expect(processing).not.toContain("failed_archives");
});

test("renderArchiveLogRows applies live job category over DB-derived state", () => {
  const live = new Map([
    [1, { phase: "Moving to torrent_dumps", status: "active", stats: null, attempt: 1, cooldownUntil: 0, category: "torrent_dumps" as const }],
  ]);
  const html = renderArchiveLogRows([archiveRow({ status: "processing" })], live);
  expect(html).toContain("Moving to torrent_dumps");
  expect(html).toContain("torrent_dumps");
});

const errorRow = (over: Partial<ErrorRow>): ErrorRow => ({
  id: 2,
  path: "bad.zip",
  error_kind: "corrupted",
  updated_at: new Date().toISOString(),
  stage: "",
  status: "failed",
  ...over,
});

test("failed-archive cards show the category name pill", () => {
  const html = renderFailureCards([errorRow({ error_kind: "corrupted" })]);
  expect(html).toContain("failed_archives/corrupted_archives");

  const other = renderFailureCards([errorRow({ error_kind: "promote" })]);
  expect(other).toContain("failed_archives/other");

  const sourceMissing = renderFailureCards([errorRow({ error_kind: "source_missing" })]);
  expect(sourceMissing).not.toContain("failed_archives/");
});

test("skipped cards show the category name pill", () => {
  const rows: ErrorRow[] = [
    errorRow({ id: 3, error_kind: "torrent", status: "auto_skipped" }),
    errorRow({ id: 4, error_kind: "website", status: "auto_skipped" }),
    errorRow({ id: 5, error_kind: "tiny", status: "auto_skipped" }),
    errorRow({ id: 6, error_kind: "empty", status: "auto_skipped" }),
  ];
  const html = renderSkipCards(rows);
  expect(html).toContain("torrent_dumps");
  expect(html).toContain("website_dumps");
  expect(html).toContain("tiny_files");
});

test("password-protected cards show protected_archives and password-page wording", () => {
  const rows: PasswordRow[] = [
    { id: 7, path: "secret.zip", size: 5, status: "auto_skipped", updated_at: new Date().toISOString(), stage: "" },
    { id: 8, path: "secret2.zip", size: 5, status: "deleted", updated_at: new Date().toISOString(), stage: "" },
  ];
  const html = renderPasswordList(rows);
  expect(html).toContain("protected_archives");
  expect(html).toContain("in protected_archives");
  expect(html).not.toContain("in " + "category");
  expect(html).toContain("(move to protected_archives)");
  expect(html).toContain("Move this archive to protected_archives?|Delete");
  expect(html).not.toContain("(move to " + "category)");
  expect(html).not.toContain("Move this archive to its " + "category?");
});

// ---------- requestSkipArchive blocking ----------

test("requestSkipArchive refuses during every category-move phase, allows Moving to destination", async () => {
  const { engineState, requestSkipArchive } = await import("../src/engine");

  const saved = { running: engineState.running, stage: engineState.stage };
  engineState.running = true;
  engineState.stage = "extracting";

  const job = {
    id: 99,
    rel: "x.zip",
    order: 0,
    status: "active" as const,
    phase: "",
    command: "",
    stats: null,
    attempt: 0,
    cooldownUntil: 0,
    skipArchive: false,
    queueSkipped: false,
    parts: [],
    finishedAt: "",
  };
  engineState.jobs.set(99, job);
  try {
    for (const category of categories) {
      job.phase = movingToCategoryPhase(category);
      job.skipArchive = false;
      expect(requestSkipArchive(99)).toBe(false);
      expect(job.skipArchive).toBe(false);
    }
    job.phase = "Moving to destination";
    job.skipArchive = false;
    expect(requestSkipArchive(99)).toBe(true);
    expect(job.skipArchive).toBe(true);
  } finally {
    engineState.jobs.delete(99);
    engineState.running = saved.running;
    engineState.stage = saved.stage;
  }
});

// ---------- job cards ----------

test("job cards show the category pill when known, nothing when unknown", async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-catpill-job-"));
  process.env.DATA_DIR = base;
  delete process.env.DATABASE_URL;

  const db = await import("../src/db");
  await db.initDb();
  const { progressPanel } = await import("../src/routes/dashboard");
  const { engineState: es } = await import("../src/engine");

  es.running = true;
  es.runId = 1;
  es.stage = "extracting";
  es.currentScanRoot = "scan";
  const mk = (id: number, category?: string) => ({
    id,
    rel: `job${id}.zip`,
    order: id,
    status: "done" as const,
    phase: "",
    command: "",
    stats: null,
    attempt: 1,
    cooldownUntil: 0,
    skipArchive: false,
    queueSkipped: false,
    parts: [],
    finishedAt: new Date().toISOString(),
    ...(category ? { category: category as never } : {}),
  });
  es.jobs.set(1, mk(1, "protected_archives"));
  es.jobs.set(2, mk(2, "failed_archives/corrupted_archives"));
  es.jobs.set(3, mk(3));
  try {
    const html = await progressPanel();
    expect(html).toContain('<span class="pill">protected_archives</span>');
    expect(html).toContain('<span class="pill">failed_archives/corrupted_archives</span>');
    // unknown category -> no category pill for job 3
    const job3 = html.slice(html.indexOf("job3.zip"));
    expect(job3.slice(0, job3.indexOf("</article>"))).not.toContain('<span class="pill">failed_archives');
  } finally {
    es.jobs.clear();
    es.running = false;
    es.runId = 0;
    es.stage = "idle";
    es.currentScanRoot = "";
  }
});
