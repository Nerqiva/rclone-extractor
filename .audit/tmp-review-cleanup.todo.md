# tmp review cleanup — todo

Goal: keep awaiting-review extraction data in tmp_dir, fix multivolume size
comparison and missing-source logging, remove stale code without breaking
existing behavior.

- [x] 1. Park review data in tmp_dir
  - finalizeAwaitingReview uses `tmp` as `review_data_path`; no move to app dir, no purge
  - applyPendingReviewDecisions promotes from tmp path with real tmp top segment; purges resume dir after success
  - remove reviewPath() and the awaiting_review category from appdir.ts
  - update review tests for tmp path and sweep preservation
  - verify: `bun test --isolate` green, `bunx tsc --noEmit` clean
- [x] 2. Sum all volumes in the 95% byte comparison
  - helper sums archive_listing_items.size for path + parts
  - engine uses it at the failed-extraction byte check
  - added tests/review-size.test.ts: 195/200 bytes -> awaiting_review, 190/200 -> corrupted
  - verify: targeted tests pass
- [x] 3. Record missing source as an error
  - finalizeSkip and finalizeDone route source_missing through fail()
  - added tests/source-missing.test.ts: status failed/source_missing, ERROR log line
- [x] 3b. No partial-extraction check on successful extraction
  - removed file-count comparison from the ex.code === 0 branch; success always promotes
  - partial review check only runs when extraction finished without status 200
- [x] 4. Initial stale code pass
  - dead unreadable mapping, tooltip, unused import, GroupState type, stale docs and package description
- [x] 5. Verification after initial pass
  - `bun test --isolate` = 99 pass / 0 fail
  - `bunx tsc --noEmit` clean
  - `git diff --check` clean
- [x] 6. Independent review of the diff (dispatched)
- [x] 7. Broad stale cleanup (user: no backward compatibility, redeploy fresh)
  - deleted all legacy DB migrations and settings/backup import shims
  - deleted removed `unreadable` log/skip parsing and legacy status helpers
  - removed comments and current docs about retired features
  - kept CHANGELOG release history; only Unreleased entry updated
  - verify: `git diff --check`, `bunx tsc --noEmit`, `bun test --isolate` = 91 pass / 0 fail
- [x] 8. Independent review of the broad cleanup
  - fixed: exclude tmp-dir paths from archive listing so parked review trees stay out of the queue
  - fixed: source_missing errors no longer prepend a stale command marker
  - fixed: stale review-data fixtures and heartbeat comment
  - added tests/tmpdir.test.ts for the listing exclusion
  - verify: `git diff --check`, `bunx tsc --noEmit`, `bun test --isolate` = 93 pass / 0 fail
