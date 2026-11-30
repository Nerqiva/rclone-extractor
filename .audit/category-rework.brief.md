# Shared contract: directory management & archive failure handling

Read this before editing. It is the contract between the swarm slices.

## Goal

Rename `trash_dir` to `rclone_extractor_app_dir`; categorize skipped and failed
archives under it while preserving the path relative to `scanned_root`; add a
non-blocking `awaiting_review` decision flow; accept only rclone-compatible
full directory paths; keep names lowercase; remove stale code; add no comments.

## Decisions (fixed)

- Setting key and runs column: `rclone_extractor_app_dir`. No default. An
  engine run aborts with error kind `app_dir_not_configured` until it is set.
- Directory values: local must start with `/`; remote must be `name:path`.
  Relative values such as `.Trash` are invalid. Values are stored normalized
  (trailing slashes removed, except a bare `name:` is rejected).
- Categories, all under the app dir:
  `complete_extraction`, `partial_extraction`, `failed_archives`,
  `failed_archives/corrupted_archives`, `failed_archives/other`,
  `protected_archives`, `website_dumps`, `torrent_dumps`, `tiny_files`,
  `awaiting_review`.
- Every categorized destination appends the archive path relative to
  `scanned_root`, for example
  `app/complete_extraction/backups/2025/monthly/archive.zip`.
- The app dir and all of its categories are excluded from archive listing
  when the app dir is inside `scanned_root`.
- Skip category map: `torrent` -> `torrent_dumps`, `website` ->
  `website_dumps`, `tiny` -> `tiny_files`, `empty` -> `tiny_files`,
  `password` -> `protected_archives`, `unreadable` -> `failed_archives/other`.
- Review state on an archive row: one of `""`, `awaiting_review`, `pending`,
  `applying`, `applied`. Decision: `null`, `accept`, or `reject`.
- Counts on an archive row: `files_total`, `files_extracted`, `files_failed`.
  `files_total` comes from an archive listing, `files_extracted` from the
  rclonex result line. There is no failed-file count in rclonex output, so
  `files_failed = max(0, files_total - files_extracted)` when a total exists.
- Classification: success ratio >= 0.95 and failure ratio <= 0.05 ->
  `awaiting_review`; failure ratio > 0.05 -> move to
  `failed_archives/corrupted_archives`, status `failed`; other errors ->
  `failed_archives/other`. ISO extraction errors always auto-fail because ISO
  has no listable file count.
- `awaiting_review` keeps the source archive in place and keeps extracted
  files at `app/awaiting_review/<run_id>/<archive_id>/<stem>`. The worker never
  waits. The run-end temp sweep must not delete this data while it is
  awaiting a decision.
- Decision `accept`: promote the preserved extracted tree, move the archive to
  `partial_extraction/<rel>`, set status `done` and clear `error_kind`.
  Decision `reject`: purge the preserved tree, move the archive to
  `failed_archives/corrupted_archives/<rel>`, set status `failed` and
  `error_kind = review_rejected`. Both return HTTP 200. No re-extraction.
- Pending decisions are applied before `claimNext` picks normal work. A
  decision committed but not applied is recovered at run start.
- A missing source archive (rclone exit 3 or 4 during locate or move) records
  error kind `source_missing` and is never moved into a category.
- Multivolume sets move all volumes together.
- Lowercase app variable names throughout touched code. Do not use `limbo`.
  Do not add comments; remove stale narration comments in touched files.
  Historical docs may mention old names only where a migration needs them.

## File fences (wave 1)

- worker appdir: `src/appdir.ts` (new), `src/archive.ts`, `src/tmpdir.ts`,
  `src/tmpsweep.ts`, `tests/appdir.test.ts` (new), `tests/archive.test.ts`,
  `tests/tmpdir.test.ts`.
- worker persistence: `src/db/schema.ts`, `src/db/index.ts`, `src/db/postgres.ts`,
  `src/routes/data.ts`, `tests/db.test.ts`, `tests/recover.test.ts`,
  `tests/data.test.ts`, `tests/import-settings.test.ts`, `tests/preflight.test.ts`.
- worker audit: read only, writes `.audit/category-rework.audit.md`.

## File fences (wave 2)

- worker engine: `src/engine.ts`, `src/rclone.ts`, and the pipeline test files
  named in its brief. No routes, no db, no appdir edits.
- worker ui: `src/routes/pages.ts`, `src/routes/actions.ts`, `src/ui.ts`,
  `src/views.ts`, `src/cardui.ts`, `src/routes/logsapi.ts`, `src/errorrows.ts`,
  `src/archiverows.ts`, `src/passwordrows.ts`, `src/live.ts`, `src/runs.ts`,
  `src/routes/dashboard.ts`, and the UI test files named in its brief.
  No engine, rclone, db, appdir edits.
- worker docs: `README.md`, `CHANGELOG.md`, `tests/readme.test.ts` (only if the
  drift guard itself must change, which it should not).

A worker must not edit a file another worker owns. If a fix belongs to another
slice, report it instead of editing.
