# Directory management & archive failure handling

Goal: rename trash_dir to rclone_extractor_app_dir, add categorized archive
directories with relative paths preserved, add non-blocking awaiting_review
decisions, require rclone-compatible full directory paths, lowercase names,
remove stale code and comments.

- [x] 1. Frame swarm: done predicate and disjoint slices (no race)
- [x] 2. Wave 1: directory module + persistence + stale-code audit
- [x] 3. Wave 2: engine pipeline + routes/UI + docs
- [x] 4. Integrate waves and fix cross-slice breaks
- [x] 5. Docs: README.md, CHANGELOG.md, readme drift guard
- [x] 6. Full `bun test --isolate` green: 476 pass, 0 fail, 2486 expect() calls, 78 files
- [x] 7. deslop: PASS, no edits needed
- [x] 8. thermo-nuclear review: three proven issues found, fixed, reverified
- [x] 9. Final report

Done predicate: all six requirement sections implemented; full suite green;
README/CHANGELOG truthful; no `limbo`, no uppercase app variable names, no
stale `trash_dir` setting or comments introduced.

Swarm shape: partitioned slices, two waves, no race, no selection rule.
Shared mutable state: one checkout, disjoint file fences per worker. Each
worker verified only its own slice; the lead ran the full suite after integration.

Thermo review fixes:
- Downloads now resolve the archive's category path and fall back to the scan
  root; `tests/download.test.ts` covers a failed archive.
- A failed promote on accept records `failed`/`promote` and preserves data;
  `tests/awaiting-review.test.ts` covers it.
- Review claims carry a two-minute lease, so a concurrent run start cannot
  re-apply an in-flight decision; `tests/db.test.ts` covers stale and fresh claims.

Evidence: `bunx tsc --noEmit` exit 0; `git diff --check` exit 0;
`bun test --isolate` 476 pass, 0 fail. Deslop agent reran all three with the
same results. Post-fix targeted run: 37 pass, 0 fail. No commits made; all
work uncommitted at ba7c559.
