# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses **CalVer** versioning (`YYYY.MM.DD.<counter>`) with an
`-alpha` stability suffix while in development. Releases are published as
GitHub **prereleases** and automated by
[`.github/workflows/release.yml`](.github/workflows/release.yml) on every push
to `main`.

## [Unreleased]

### Changed
- **Manual Retry replaced by Revert.** The failed-archives card's **Retry**
  button and **Retry failed archives** bulk action are replaced by **Revert**
  (per card) and **Revert all** (bulk). Revert moves the archive and its
  parts with `rclone moveto` from
  `failed_archives/(corrupted_archives|other)/<rel>` back to its original
  `<scan_root>/<rel>`, rejects when the original location is already occupied
  (no overwrite), when the source is no longer in `failed_archives`, when a
  download is in progress, when the app directory is invalid, or when any
  stored path is unsafe, and rolls back already-moved parts in reverse on a
  partial failure. Reverted archives are `status='queued'`,
  `error_kind=null`, `retry=TRUE`, keep per-archive logs/history, and run
  ahead of ordinary work; `retry` is reset to `FALSE` on terminal. Priority
  queue kept, but `retry=TRUE` rows are re-scanned from their original
  location, not `failed_archives`. Uses the shared confirm modal, CSRF, and
  HX-Trigger toasts; rejected reverts are logged to run errors, not the
  archive log; like password moves it applies immediately when idle or is
  deferred (at most one per archive) to the next per-archive boundary when a
  run is active, revalidated at drain time, drained at every boundary and at
  run end single-flight, and discarded on hard stop / app error. No schema
  change.
- **Manual retry removal.** `POST /archives/:id/retry` and
  `POST /run/retry-failed` are removed; `queueFailedArchives`,
  `RetryQueueResult`, in-run retry injection, `acceptingRetries`,
  `retryCategory`, and `retryCategory=failed_archives/*` are removed. Kept:
  `withRetries`, `retryDelays`, `retry_cooldown_seconds`, `maxRetries`, the
  `retry` DB column and `retry=FALSE` resets, and the generic priority
  mechanism (`priority`).

### Added
- **Category name on every archive card.** The category-move phase now
  names the destination: **Moving to `<category>`**, e.g. `Moving to
  complete_extraction`, `Moving to protected_archives`,
  `Moving to failed_archives/other`, and category-move failure reads
  **Moving to `<category>` failed**. A small pill shows the raw destination
  category name on job cards, archive-log cards, failed-archive cards,
  skipped cards, and password-protected cards; nothing is shown when no
  category applies. The password page uses `protected_archives` wording
  (`in protected_archives`, `Move this archive to protected_archives?`,
  `Moved to protected_archives.`, `(move to protected_archives)`,
  queued-move notice). `categoryForRow` moves to `src/appdir.ts` with kind
  checks before a blanket `deleted` status, `source_missing` -> no category,
  `awaiting_review` -> no category unless review applied+accept ->
  `partial_extraction`. New `movingToCategoryPhase`, `isCategoryMovePhase`,
  `categoryPill`. In-memory `JobState.category` (no DB change) carries the
  known destination. Skippability is unchanged: only category moves block
  Skip; `Moving to destination` stays separate and skippable.
- **Archive types filter.** The Configuration page has a new **Archive types**
  setting in Selection: one checkbox per supported archive type, everything
  selected by default, one or more may be chosen, and at least one is required.
  Only files ending in a selected type are queued; multivolume sets map to
  `.rar` / `.7z`. Stored as `archive_types` (JSON array of suffixes); applies
  on the next run without a new listing; explicitly retried archives are not
  filtered. A file already queued keeps its type regardless of later changes.

### Fixed
- **Duplicate directories no longer read as missing sources.** The app runs
  `dedupe newest` on the temp root, the per-archive temp tree, the app
  directory, category and parent directories, and the scan-root parent before
  extracting, promoting, and moving archives into a category. A failed dedupe
  is best effort and does not fail the archive.

### Changed
- **Configuration page regrouped.** Related options are grouped together:
  Connection, Extra flags, Selection (incl. Archive types, size limits, sort),
  new Processing section (Concurrency, Retry cooldown, Inspection delay,
  Archive listing; moved out of Selection/Extract/Behaviour), Extract,
  RcloneX (incl. Archive buffer; the separate Advanced section is removed).
  The **Behaviour** section is renamed to **Processing**.
- **Maintenance is one "Clear Everything" button.** The Configuration page
  Maintenance section drops Clear queues, Clear logs and Clear tmp directory;
  the single **Clear Everything** action wipes queue, history, logs, errors,
  caches and stale temp dirs while keeping configuration settings. The
  `POST /maintenance/queues`, `/maintenance/logs` and `/maintenance/tmp-purge`
  endpoints are removed; `POST /maintenance/all` remains.
- **Run paths are checked before saving or starting.** Invalid scan roots, app
  directories, or temporary directories now block configuration saves and run
  starts; rejected starts do not create a run record. Remote paths must name a
  remote in the effective rclone.conf. Local paths are checked for format only.

### Added
- **`inspection_delay_minutes` setting** (Configuration → Extract, whole
  minutes `0`–`1440`, default `10`). If extraction is still running at that
  point, the app lists that job's extracted tree once with `rclone lsf`; a
  tree matching a skip rule kills that job's processes, purges its temp data
  and moves the archive to the matching category as `auto_skipped`. `0`
  disables the in-flight check only; the check after extraction always runs.
- **Inspection of every extracted tree.** After a successful extraction the
  temp tree is always listed, and all four content reasons (empty, torrent,
  website, tiny) are auto-skipped. When all extraction retries fail without a
  password error, the extracted bytes are compared with the archive size from
  the listing: over 95% goes to `awaiting_review`, 95% or less fails.

### Changed
- **Every archive is extracted before it is classified.** Inspection now uses
  only `rclone lsf` of the temporary extracted tree. A failed extraction whose
  output exceeds 95% of the total archive bytes goes to `awaiting_review`;
  successful extractions are promoted without a partial check. Review trees
  stay in the resume dir until a decision is applied.
- **Archive listing is one toggle.** Configuration → Behaviour now offers a
  single **Archive listing** setting (`reuse_archive_listing`, default on).
  On reuses the listing stored for the scan root; off builds a fresh remote
  listing at the next run. **Regenerate listing** and listing retention are
  gone; stored listings no longer expire.

### Removed
- **`resume` and `auto_skip_known` settings and the `/config/listing-regenerate`
  route.** Interrupted archives are always re-queued. Known torrent and
  website dumps are always kept auto-skipped because they are moved into a
  category and excluded from later scans.
- **Pre-extraction `rclone archive list` inspection**, the same-family
  directory grouping rule, the **Skip inspection** control and the
  `archive_list_extra_flags` setting. The `unreadable` skip reason no longer
  exists because no archive is listed before extraction.
- **Database-driven archive listings.** One listing is stored per
  `scan_root`, with archive ids like `abc-0`, `abc-1` (a random three-character
  prefix per root plus an incrementing suffix). A new root is listed
  automatically; an existing root reuses its stored listing. **Regenerate
  listing** on the Configuration page requests a fresh scan for that root.
  Regeneration replaces the stored listing only on success, preserves ids for
  paths still present and keeps their processing statuses.
- **`listing_retention_days` setting** (default `7`; `0` disables). Expired
  listings are deleted on boot and before each scan; processing history is
  never deleted by retention.
- **Manual retry route.** **Retry failed archives** now uses a dedicated
  action that re-queues failed archives deliberately; **Start** no longer
  re-queues them.
- **Archives can be processed concurrently.** A new `concurrency` setting
  (Configuration → Selection, `1`–`8`, default `1`) runs that many extraction
  workers in parallel. Listing and queue building remain serial and finish
  before extraction starts. With the default the behavior is unchanged.
- **Per-archive progress on the Progress page.** Each in-flight archive gets a
  card with its phase, transfer bar, byte counts and ETA, plus a summary strip
  for queued/active/done/failed/skipped and the configured concurrency. The
  Archives tab shows live phase and transfer bars for in-flight rows.
- **Hidden, paginated queue.** **Show Queue (N)** next to Start/Stop opens a
  panel listing the queued archives, 20 per page with Prev/Next controls. It
  stays open while the progress panel polls and starts closed on every visit.
- **Queue IDs everywhere.** Every archive card on the Progress, Logs and
  Errors pages shows its database id as **Queue ID #N**, matching the id used
  by logs, errors and downloads.
- **Live preview toggle.** The run log and the Errors page start in live
  preview while a session is running. Scrolling away from the bottom pauses
  polling; the toolbar toggle switches between live preview and manual view,
  and switching back resumes from the last fetched line without dropping lines
  already on screen.
- **Targeted skip.** The Skip button on an archive card sends that archive's
  id, so a skip re-queues only that archive and kills only its processes. The
  no-id API still targets the active archive for backwards compatibility.
- `tests/concurrency.test.ts` covers the worker limit, all archives processed,
  failure isolation, run counters, grouped logs, soft stop, hard stop,
  targeted skip, the group rule under load, and the multi-archive views.
- **`retry_cooldown_seconds` setting** (Configuration → Selection, whole
  seconds `0`–`86400`, default `60`). A failed extract, promote or trash is
  retried up to three times with waits of 60s, 120s and 240s at the default;
  each wait doubles the previous one. `tests/retry.test.ts` covers the attempt
  count, the doubling waits, resume data kept across retries and purged on a final failure, and
  skip/hard-stop aborts.
- **App version and uptime on the Configuration page.** The Runtime card shows
  the running build's `VERSION` and a timer counting up from process start.
- **Retry and cooldown on active cards.** A retried archive shows `retry N/3`
  and a `cooldown Ns` pill while it waits. Retries exist only to get past API
  limits and network glitches, never to work around rclonex.
- **Stage-labelled per-archive logs.** Every command block is now `---`, then
  `$ [<stage>] <redacted command>`, then that command's native output, for all
  stages including pre- and post-extraction inspection. Stage chips are
  colour-coded, and failed archives show the stage where they stopped on their
  card. The run log brackets each archive with a `Queue ID #N` line and its
  path.
- **Full logs on the Errors page.** Failed and skipped archives, including
  password-protected ones, now share one per-archive **Log view** with the
  Archives tab, under *Failed archives* and a single *Skipped archives*
  section.
- **Per-row queue skip toggle.** The queue panel shows each row as a bare
  `#N` with a small **Skip** / **Add** button. **Skip** keeps the archive in
  the database queue but makes workers pass it over for the rest of the run;
  **Add** puts it back. The flag lives only in memory for the current run.
- **RcloneX extraction result lines are consumed.** The app reads
  `Extracted N files`, `Would extract N files` and `Extraction stopped after N
  files`. A successful run records `extracted N files: <rel>` in the run log,
  and a failed extraction adds `[stopped after N files]` to its diagnostic. The
  raw output stays in the per-archive log, and binaries that do not print the
  lines still succeed. `tests/rclonex-result.test.ts` covers both cases.

### Changed
- **The queue is built in one database transaction.** Per-archive inserts,
  status updates and parts lookups no longer open a connection each, and
  `archive_listing_items.path` is indexed, so "Building queue" stays fast on
  large listings.
- **Size limits are applied when the queue is built, not while listing.**
  Every eligible archive is discovered and stored regardless of size, so
  changing `min_archive_size` or `max_archive_size` no longer needs a new
  listing. The queue excludes archives already `failed`, `processing`,
  `auto_skipped` or `partially_extracted`; manual skips stay eligible next run.
- **Processing status names.** `extracting` is now `processing`, automatic
  skips are `auto_skipped`, and accepted partial extractions are
  `partially_extracted`. Existing rows are renamed on migration.
- **Configuration checkboxes are toggle switches** with consistent labels,
  spacing and alignment.
- **`auto_skip_known` off now takes effect when a listing is generated.** A
  reappearing torrent or website dump is queued again on the next listing or
  regeneration instead of being permanently auto-skipped.
- **Processed archives are sorted into categories under `rclone_extractor_app_dir`.** The `trash_dir` setting and its run column are renamed, with no default. A local app dir must start with `/` and a remote one must be `name:path`; relative values are rejected. Runs abort with `app_dir_not_configured` until it is set. Successful archives go to `complete_extraction`, accepted partial extractions to `partial_extraction`, and failures to `failed_archives/corrupted_archives` or `failed_archives/other`. Skipped archives move into `protected_archives`, `website_dumps`, `torrent_dumps`, `tiny_files` or `failed_archives/other` by reason, and a missing source records `source_missing` without a move. Every destination keeps the path relative to `scan_root`, and the whole app dir is excluded from scanning when it sits inside `scan_root`. Extractions with at least 95% extracted and at most 5% failed go to `awaiting_review` without blocking the worker. `GET /awaiting-review` lists them; `POST /awaiting-review/:id/accept` and `/reject` apply a decision without re-extraction and record it in history, with pending decisions applied before new work. The move phase is labelled **Moving to `<category>`**.
- **RcloneX documentation matches upstream.** The archive buffer help now
  explains ranged reads, the cost of `0`, and the 7-Zip 26.06 dictionary
  guidance of 64 MiB, 128 MiB and 512 MiB. The fork section explains what
  `rclonex version` and `rclonex version --check` print and notes that the
  container installer already pulls the newest prerelease.
- **RcloneX docs follow its rewritten README.** The fork section names the
  unsupported spanned ZIP and multi-part TAR formats, and the
  `RCLONE_7ZIP_LIB` path for manual installs that keep the 7-Zip library
  elsewhere.
- **Trash location is `trash_dir` and accepts remote paths.** The setting,
  per-run database column, error code and internal identifiers were renamed
  from `trash_subdir` to `trash_dir`; existing settings and run rows migrate
  automatically, and backup imports still accept the old key. A relative value
  stays inside the scan root, while `remote:path`, an absolute remote path or
  `/abs/local/path` is used as-is with the archive path appended. Listing
  exclusions, crash recovery, restore/download and password moves all use the
  same resolved path.
- **Info tooltips match the labels they explain.** The circled `i` now uses the
  muted label color instead of white/blue, and the Scan root, Rate and ETA
  tips sit beside their names in the Progress details rather than their values.
- **Multivolume sets are handled as one archive.** Companion volumes are now kept in the scan listing and attached to the queued first volume (`part1.rar`, `name.rar` with `.r00…`, or `.7z.001`). Job cards and archive log rows show a small `N parts` marker, extraction still reads only the first volume, and all parts are moved to trash together. Crash recovery finalizes a set as done only when every part is already in trash. `tests/multivolume.test.ts` and `tests/multivolume-recovery.test.ts` cover grouping, trash moves, badges and recovery.
- **Password Delete/Restore now moves a whole volume set.** Every part is checked before the move, so a destination conflict or a missing trash part rejects the whole set. If a part fails mid-move, the parts already moved are rolled back and the archive keeps its status.
- **Scan listing asks for `--fast-list`.** This can cut listing transactions on
  remotes that do not already use ListR for `lsf -R`; it is a no-op elsewhere.
  The post-extraction and dirs-only listings are unchanged.
- **Reuse validity now tracks only `scan_root`.** Reuse no longer depends on a
  fingerprint of every setting, so sort, limits and queue size can change
  without forcing a new remote scan. Failed, stopped and user-skipped listings
  clear the snapshot so the next run scans the remote again, and an upgraded
  database with no stored snapshot falls back to a fresh scan.
- **RcloneX buffer help text now matches the extraction engine.** The setting is described as a ranged read cache for remote archives. Smaller values cut peak memory for TAR, store ZIP, ISO, CAB, CPIO and AR. Native 7z and RAR memory comes from the archive dictionary. No behavior changed.
- **Duplicate CSS overrides were consolidated.** Focus rings use the later 3px offset, stage badges share one purple token at 0.16 alpha, and the confirm modal keeps its 200 z-index. The old early rules and trailing overrides are gone.
- **One poll registry drives queue, downloads, log and errors.** Opening a live view runs its first poll once instead of also allowing an immediate duplicate tick from the timer.
- **Copy failures include the server's error text.** Both log-copy paths now show the reason in the toast instead of a bare "Copy failed" message.
- **Removed the ambiguous controls-row Skip archive button.** With more than
  one worker it skipped only the first active archive. Use the per-archive
  **Skip archive** button on a job card instead, which skips exactly that
  archive. Skip listing and Skip inspection stay in the controls row.
- **Help markers are tiny filled-circle SVG badges.** The icon beside labels and
  headings is a small light circle with a dark `!`, raised like a superscript
  and 20% smaller than the earlier question mark. Tooltip bubbles use the same
  Inter face and regular weight on every page, including the Errors page, so
  bold headings no longer make their tips look different.
- **Times default to Asia/Omsk.** `TZ` sets the timezone for every displayed
  time, and `APP_TZ` stays as an explicit override. An invalid value warns at
  boot and falls back to `TZ`, then to `Asia/Omsk`. Database values and backups
  stay in UTC.
- **Run-log polling no longer sends the removed Errors-tab `kind` query.** The
  run log always reads the main log, so the leftover `data-kind` attribute and
  `?kind=` parameter are gone.
- **Log rows use a compact left gutter.** Entry padding, the time column and
  continuation alignment are tightened in the Logs page and every inline
  **Log view**, leaving more room for the actual output.
- **Error cards keep only the essentials.** Each card shows its Queue ID, stage
  and actions instead of inlining native error lines. **Log view** opens the
  same per-archive output as the Archives tab.
- **Polling patches only changed values.** Progress, controls, archive rows,
  the queue and the Errors page merge new fragments into the existing DOM with
  vendored `morphdom` instead of replacing whole containers, so text selected
  while a page polls stays selected. The whole-fragment response cache is gone.
- **The Errors page separates informational skips from failures.** Tiny,
  website, torrent, unreadable and user-skipped archives move to an
  *Informational skips* section with muted pills. *Failed archives* now holds
  only items that need action. `tests/errorrows.test.ts` covers the split.
- **Cold starts and polls do less work.** Derived encryption keys are memoized
  per salt, each run and rclone construction reads one settings snapshot instead
  of a dozen queries, and the Errors and Archives poll fragments are reused
  while their underlying rows are unchanged. An `archives.status` index is
  created on upgrade, and boot probes and recovery no longer block the first
  request. `tests/fragmentcache.test.ts` covers fragment reuse and eviction.
- **One client runtime.** Toast handling, busy state, CSRF headers, polling,
  modals, navigation, config editing and log toggles now live in a single
  `public/app.js` instead of five inline script islands. One registry drives
  polls and pauses them in hidden tabs, and a busy button stays disabled while
  its request is still in flight. The tooltip guard moved with the code, and
  `tests/asset.test.ts` now checks it at its new home.
- **Interface makeover.** Navigation and controls use self-hosted Inter;
  logs, paths and values keep JetBrains Mono. Labels read as sentences, raw
  setting keys are de-emphasized, cards use softer corners, and the active
  navigation item is marked by a thin underline instead of a filled box.
  Help tips use a small `?` marker. Archive headers no longer stretch badges
  apart. The empty Progress page now links directly to configuration, logs
  and errors. The mobile navigation overlay no longer sits below the
  confirmation modal.
- **Temp files are kept until an archive reaches a terminal state.** The resume
  dir survives every retry and cooldown so a later run can reuse extracted
  files. It is removed on final failure, on skip and stop, and on in-app skips
  after extraction, but not on pre-extraction skips. The run-level temp dir is
  now purged on every finished run, including interrupted and error paths.
  **Skip archive** is accepted at every stage until the move to trash starts.
- **RcloneX is the only extractor.** The stale `extract_extra_flags` setting,
  the rclone native `archive extract` fallback and the **Enable RcloneX**
  checkbox are gone; RAR/RAR5, 7Z and ISO are always queueable.
- **Polling keeps what you opened.** An open log view stays open across polled
  fragments on every page. Scroll-paused log and error polls resume when you
  return to the bottom, and a finished run no longer stops polling forever.
  Folded log detail blocks open expanded.
- **Shared status and path helpers.** Stage labels, state classes, archive
  basenames and route id parsing now live in one module instead of being
  redefined in each view, so the Progress, Logs and Errors pages cannot drift
  apart. `tests/domain.test.ts` covers the shared vocabulary.
- **History keeps the five newest terminal archives.** Done, failed and
  skipped archives are ranked by finish time and shown under **History** below
  the in-flight cards. Older archives stay in the run data but no longer
  accumulate as cards on the Progress page.
- **Stop semantics under concurrency.** Stop (soft) lets in-flight archives
  finish before the run ends; Force stop kills every active process and
  re-queues every in-flight archive. Run counters are now incremented
  atomically so parallel finishes cannot lose an update.
- **Group inspection is serialized.** Archives of the same directory and
  family keep their queue order: the first is pre-inspected and later related
  archives depend on its verdict, while different groups run in parallel.
- **All extraction goes through RcloneX when it is enabled.** The setting
  still gates which formats are queued (RAR/7Z/ISO and multivolume sets), but
  ZIP and TAR now use rclonex too. Rclone keeps listing, inspection, promotion,
  cleanup/purge and trash. The runtime health warning now says all extraction
  fails when rclonex is not runnable.
- **Run-level cleanup is purge-only.** The two `rclone rmdir` calls at the end
  of a run are replaced by one guarded `rclone purge` of that run's temp dir;
  the shared temp root is never purged. The `rmdir` command and its
  `rmdir_extra_flags` field are removed.
- **Extraction output survives retries and runs.** Temporary files now live at
  `<tmp_dir>/resume/<queue-id>/<stem>` instead of under the run directory. A
  failed extract no longer purges them before a retry or at the end of a failed
  run. RcloneX commands add `--archive-skip-existing`, so a retry does not
  re-upload files already at the destination with the same size. A startup
  sweep drops resume dirs older than 24 hours or tied to archives that are no
  longer eligible for retry. `tests/retry.test.ts`, `tests/rclonex.test.ts` and
  `tests/tmppurge.test.ts` cover the new behavior.
- **Button behavior tests.** `tests/buttons-run.test.ts`,
  `tests/buttons-archive.test.ts` and `tests/buttons-config.test.ts` check
  rendered controls, POST effects and toast text one button at a time.
  Implementation-only asset and CSS assertions were removed from
  `tests/asset.test.ts`.

### Fixed
- **Archive downloads follow archives into their categories.** Failed, skipped, deleted and reviewed archives now download from their category path under `rclone_extractor_app_dir`, with a fallback to the scan root when a move did not complete. `tests/download.test.ts` covers a failed archive.
- **A failed promote on accept is reported.** If the preserved extraction tree cannot be moved, the decision is recorded as `failed` with error kind `promote` and the archive and review data stay in place instead of being reported as done.
- **A decision being applied is not stolen by a concurrent run start.** Recovery only resets claims older than two minutes, so a fresh in-flight apply is not re-claimed. `tests/db.test.ts` covers stale and fresh claims.
- **Skip archive now halts the current extraction.** Killing rclonex could leave
  its output pipes open through a background child, so the engine waited for
  that child before applying the skip. Killed commands now close their output
  streams and the archive is re-queued within seconds.
  `tests/skip-inflight.test.ts` covers it.
- **The accepted Skip archive state uses an app-style button.** The job card
  now shows a disabled **Skipping…** button with the standard spinner instead of
  a warning pill.
- **Two Start clicks no longer launch two runs.** A second Start and a Stop
  during **Starting…** are now honoured instead of ignored.
- **A failed skip click keeps the progress panel.** The error fragment now
  targets the same panel as the job-card button.
- **The Skipping… button is centered in the job card footer.** It no longer sits
  higher than the neighbouring Log view button.
- **Skip archive is now covered through the real route.** A test posts
  `/run/skip` during an in-flight extraction and asserts the process is killed
  before promote or trash, leaving the archive queued.
  `tests/skip-inflight.test.ts` covers it.
- **Dialog buttons and info icons line up with their neighbours.** Cancel in the
  stop dialog now keeps the same height as Soft stop and Hard stop instead of
  stretching to the choice notes. Info icons sit at superscript height beside
  labels again; `inline-flex` had made `vertical-align: super` ineffective.
- **Skip controls stay skipped in the UI.** Skip listing and Skip inspection
  now render a skipping note, and Skip archive marks its job card with a
  disabled **Skipping…** button in the progress panel. Skip inspection posts
  the inspected archive's id, so it works when another job is active. A poll
  can no longer restore the button
  after a skip.
  `tests/skip-behavior.test.ts` and `tests/buttons-archive.test.ts` cover it.
- **Start answers with a starting state.** The old response showed the idle
  Start form while the engine prepared, so Stop and polling did not appear.
  Clicking Start now shows **Starting…** until the guarded engine region is
  ready. `tests/skip-behavior.test.ts` covers it.
- **Config Cancel discards edits.** Cancel used to collapse the editor and keep
  the typed value. It now restores the values shown before Edit.
  `tests/buttons-config.test.ts` covers it.
- **An archive already moved to trash is finalized, not re-queued.** A skip or
  hard stop landing after the trash move but before the done-update used to put
  the archive back in the queue and fail on the next run because the source was
  gone. Both paths now confirm the trash copy and mark the archive done.
  `tests/trash-settle.test.ts` covers it.
- **Shutdown closes this process's own run.** The old shutdown recovery skipped
  the still-heartbeating run, leaving its archives to be picked up later as
  killed. Shutdown now ages its own heartbeat and finalizes the run.
  `tests/finalize-run.test.ts` covers it.
- **A skipped archive no longer blocks the rest of its group.** The queue claim
  step treated a skipped predecessor as unfinished, so later archives in the
  same group were never processed. `tests/claimskip.test.ts` covers it.
- **SQLite transactions no longer couple unrelated writes to their outcome.**
  Transactions use their own connection while ordinary writes wait in an async
  queue. A rollback now drops only the transaction's own changes, and no write
  blocks the event loop on a busy timeout. `tests/sqlite-tx.test.ts` covers it.
- **Backup import validates settings before writing.** Unknown keys are ignored,
  non-string values and control characters are rejected with a 400, encrypted
  secrets such as `rclone.conf` may span multiple lines, and extra flags are
  checked like the config form before any database write.
  `tests/import-settings.test.ts` covers it.
- **Stop controls and status text agree.** The in-flight note now says **Hard
  stop**, matching the modal, and the modal explains what Soft stop and Hard
  stop each do. Skip and Delete buttons have human-readable accessible names,
  configuration fields use their visible labels instead of raw setting keys,
  the stop-modal focus ring stays visible, text log downloads report truncation
  through the `X-Log-Truncated` header, and "Copy all errors" includes the
  failure stage.
  `tests/controls.test.ts` covers the modal text.
- **Setup and CI documentation matches the code.** The README now says to
  install rclone/rclonex and use `bun test --isolate`, and lists `PG_POOL_MAX`,
  `COOKIE_SECURE` and `TRUST_PROXY`. `.env.example` leaves the binary paths
  empty so the Docker image refreshes them, the image sets `TZ=Asia/Omsk`, CI pins
  TypeScript via `bun run typecheck`, and tag pushes build the tagged version
  instead of recomputing a CalVer alpha.
- **A failed source check no longer deletes the wrong archive on Restore.**
  `rclone lsf` returning any non-zero exit used to mean "source is gone", so a
  transient listing failure removed the archive row and its logs. The check is
  now tri-state and Restore drops the row only when absence is confirmed.
  `tests/restore.test.ts` covers it.
- **A stale trash copy no longer finalizes a re-uploaded archive.** Settlement
  used to mark an archive done when any trash copy existed, even when the
  source had reappeared in a later run. It now requires both the trash copy and
  the source's absence. `tests/trash-settle.test.ts` covers both cases.
- **Crash recovery uses the trash folder pinned at run start.** Recovery used
  the current `trash_subdir`, so changing it mid-run or before a restart left
  archives queued. The run now saves the folder it used and recovery reads it
  from that row. `tests/recover.test.ts` covers it.
- **A binary that cannot spawn is not retried.** A missing rclonex used to get
  four extract attempts and a 420-second cooldown at the default settings.
  Spawn failures now fail immediately. `tests/retry.test.ts` covers it.
- **A preflight failure no longer blocks every later start.** The engine set
  its running flag before the guarded region, so a failed opening step left
  the app unable to start a task. `tests/preflight.test.ts` covers it.
- **The archive password stays out of process arguments.** It is now exported
  to rclonex as `RCLONE_ARCHIVE_PASSWORD` and never appears in argv, the
  redacted command line or the raw command log. `tests/rclonex.test.ts`
  covers it.
- **Hard stop during extraction is covered end to end.** A real run now posts
  the Hard stop route while rclonex is extracting and checks that the archive
  is re-queued with no promote or trash command.
  `tests/skip-inflight.test.ts` covers it.
- **Skipping a listing no longer fails the run when the child has already exited.**
  The listing loop called `proc.kill()` without handling a failure, so an EACCES
  from an exited child escaped as `engine_error`. Failed kills are now ignored
  at the listing stop and archive-list stream-error paths.
  `tests/rclone-kill.test.ts` covers it.
- **Shallow CI checkouts no longer overwrite a released image tag.** The build
  job now fetches all history and tags before counting today's tags. A v*
  push still builds the image with the tag's own version. `tests/ci.test.ts`
  guards both paths.
- **Log downloads and exports take the newest lines.** Text downloads used to
  return the oldest 50,000 lines with no marker. They now take the newest
  50,000, reverse them, and report truncation with an `X-Log-Truncated` header
  while leaving the file raw; JSON exports keep `log_lines_truncated`. Boot
  prunes old rows to 100,000 with a 5,000-row batch, skipping active runs.
  Archive fragments default to 300 lines and cap
  at 2,000. `tests/log-limit.test.ts` and `tests/log-retention.test.ts` cover it.
- **List caps and missing runs are visible.** The Archives, Errors and
  Password tabs say when they hit their 500, 500 and 200 row caps, and
  `/logs?run=N` says when a run is gone instead of showing the newest one.
- **Status and accessibility gaps on the main pages are closed.** The side
  rail follows the run state and a browser notification fires on completion.
  Failed archives can be retried from the Errors page, archive-file downloads
  say **Download archive**, config Edit, Log view and Restore controls have
  names, focus moves to the saved note after a config save, open tips survive
  polling, and the progress bar and confirm dialog have real labels.
- **The README drift guard now covers stored settings.** It derives names from
  `setSetting` call sites instead of a short hardcoded list. `tests/ci.test.ts`
  and `tests/claimskip.test.ts` also cover the CI fetch settings and the
  public queue-skip path.
- **`sort_by` and `sort_dir` now decide the whole run.** The scan used to stop
  as soon as `queue_max` new archives were seen, so a size-descending sort only
  ordered those first files and larger archives listed later were never queued.
  The scan now lists every archive and the sorted queue select applies
  `queue_max`. `tests/sortqueue.test.ts` covers it.
- **Failed archive cards download the archive file like skipped cards.** The
  Download button on the Errors page fetched the error log instead of the
  archive, so it did not match the Skipped archives cards. It now streams the
  archive through `/download/archive-file/:id` and shares the app-wide
  one-at-a-time grey-out. Its label also sits centered like the neighbouring
  buttons instead of riding high in the link. `tests/errorrows.test.ts` covers
  the download target.
- **Per-archive logs start clean on a re-run.** A reprocessed archive keeps its
  id, so the earlier run's raw lines used to reappear in **Log view** and in the
  full download. The archive's extraction lines are now cleared when it is
  claimed for a new run. `tests/archivelog-rerun.test.ts` covers it.
- **Targeted Skip archive works under Postgres.** BIGSERIAL ids come back as
  strings, so the queue was keyed by strings and the numeric id posted by the
  button missed it, showing "Nothing to skip right now." Queue ids are now
  normalized to numbers, which also fixes targeted inspection and queue
  toggles. `tests/skiptarget.test.ts` covers it.
- **RcloneX extraction no longer fails with `could not initialize libc7zip`.** The container refresh installed only the rclonex binary and dropped the 7-Zip libraries packed beside it in the release. It now runs rclonex's own install script with `RCLONEX_INSTALL_DIR` set to `/app/data/bin`, so `libc7zip.so`, `7z.so` and `Codecs` land with the binary. `tests/fetch-deps.test.ts` covers the refresh.
- **"Show full output" now uses the same compact log rows as the rest of the page.** Folded command output was rendered as one plain `<pre>` block, so expanding it showed an unorganized wall of text. Each line now renders as a continuation row inside the fold, and an unfinished trailing block uses the same rows.
- **An open per-archive log keeps its "Hide log" label after a live poll.** A poll that morphed the container restored the open log viewer but only reset `aria-expanded`, letting the server's "Log view" label reappear while the log stayed open. The toggle text is now restored alongside the expanded state.
- **Configuration Import button no longer stays disabled after an early exit.** Cancelling the import or choosing no backup file left the button stuck with its loading spinner until a page reload. It is now re-enabled on every exit path.
- **RcloneX extraction flags appear only once on the command line.** Runtime
  password and buffer flags were appended twice, once with the command arguments
  and once with the configured extra flags. The recorded `$ command` line and
  the raw rclonex argv now match. `tests/rclonex.test.ts` asserts each flag
  occurs once per extraction.
- **Per-archive logs identify the failing command.** Each command that writes
  to an archive log prepends a `---` separator and the redacted `$ command`,
  so output from several commands is separated and the program that caused an
  error is visible in **Log view**. Error cards stay compact and open that log
  on demand.
- **Per-archive logs keep native binary errors.** `rclone archive list` can
  print its error on stdout as well as stderr. Only stderr was being saved to
  the archive log, so a failed inspection showed the app's `skipped (...)`
  line instead of the binary's real error, and password errors on stdout were
  misclassified as `unreadable`. Both streams are now stored verbatim and used
  for classification, and the synthetic `skipped (...)` lines are no longer
  written to per-archive logs. `tests/native-log.test.ts` covers this.
- **Transient command failures no longer fail an archive immediately.**
  Extract, promote and trash each get up to four attempts. A re-extract purges
  the stem temp dir first so partial output cannot leak. Password, website/
  torrent and other skip decisions are never retried, and a skip request or
  hard stop during a cooldown aborts it and re-queues the archive.

### Removed
- **The `reuse_scan` setting and the Skip listing control.** Listing decisions
  are now handled by the stored listing per scan root and the explicit
  **Regenerate listing** action. The old scan-cache settings are deleted on
  migration.
- **The Errors tab on the Logs page.** Failed and skipped archives have their
  own Errors page; the Logs page now offers only **Run log** and **Archives**.
- **Leftover single-worker progress UI.** The Current/Last archive and
  Active/Last command rows, the single-command progress block and the inline
  upcoming-archive table are gone. In-flight cards and the paginated queue
  replace them; the dead `commandStats` mirror in the engine is removed too.
- **The single `remote_flags` setting is gone.** Extra flags now have one
  field per rclone/rclonex subcommand. Existing values are migrated into the
  extraction, promotion and download fields only, so no flag leaks into
  `moveto`, listing, inspection or cleanup commands. Old portable backups are
  migrated on import.
- **The `dry_run` setting and all `--dry-run` behavior are gone.** The
  Configuration checkbox, the database default, the flag threaded through
  `run`/`extract`/`promote`/`trash`/`moveto`/`purge`/`rmdir`/`purgeStaleTemp`
  (and everything the flag enabled: the boot/start temp sweep in "would
  purge" mode, the dry-run-aware re-queue rule, the "Dry run" notes) are
  removed. Every run now performs the real moves. Deleting or restoring
  through the app is likewise no longer subject to a stored dry-run flag.
- **The "Reuse Previous Scan Results" checkbox is gone.** Cached scan results
  are now reused automatically when the stored configuration is unchanged
  since the completed scan; any configuration change or incomplete cache
  falls back to a fresh scan.

### Changed
- **Error cards point to the raw binary error.** Each card on the Errors page
  stays compact: it shows the Queue ID, stage and actions, and **Log view**
  opens the last native rclone/rclonex lines from that archive's log.
  App-written diagnostics are filtered out, so the log is native output only.
  The full log is still available through Copy and Download.
- **Error logs include the failing command.** A failed command is now recorded
  with its redacted `$ <binary> ...` line in the run error log, including
  spawn failures that produce no binary output. Secrets stay masked.
- **The Configuration page stays editable while a run is active.**
  Settings are stored immediately but apply from the **next run**: the
  running task reads everything it needs once at its start and keeps it for
  its lifetime, and it pins a **private, mode-0600 snapshot of
  `rclone_conf`** (created at run start, deleted when the run ends), so an
  rclone.conf saved mid-run cannot leak into the in-flight task. The saved
  config is what on-demand rclone calls (e.g. password-archive downloads)
  and the next run use; the shared working copy is updated as usual on
  save. **Import** and the destructive maintenance actions (**Clear logs**,
  **Clear tmp directory**, **Clear everything**) remain blocked mid-run.
  Password-protected **Delete/Restore** are now accepted mid-run: they are
  queued in memory and executed at the next per-archive boundary, with all
  checks repeated before the move. A queue is lost if the process restarts.
  **Clear queues** stays available. The Progress page now shows the running
  task's own `scan_root` instead of the stored setting while a task is running.
- **Multiple archives of one family in one directory are no longer each
  pre-inspected.** For rclone-handled formats, inspection of extracted files
  is often faster than `archive list` (except for archives with many small
  files), so the run now applies a directory-level, per-archive-family,
  per-run rule: the first archive of one family per directory, in queue
  order, keeps the usual pre-extraction inspection. The remaining archives
  whose filenames are related. Same digit-free skeleton (e.g. `pack1.zip`,
  `pack02.zip`, `movie.2020.zip`) or Levenshtein similarity ≥ 0.8. Are
  extracted into the temporary tree first and inspected there, mirroring the
  RcloneX path: website dumps and torrent collections are purged from the
  temporary tree and the archive stays in place (never promoted, never
  moved to trash). A group whose first archive failed inspection
  (torrent/website/tiny/empty/unreadable/password) keeps pre-extraction
  inspection for all of its archives; unrelated filenames and different
  archive families are pre-inspected individually, and grouping is not
  recursive. Alias extensions of one format share a family (`.tgz` =
  `.tar.gz`, `.tbz2` = `.tar.bz2`, …). An empty extracted tree is promoted
  as usual, and the grouping
  lives in memory only. It never affects the next run. RcloneX behavior is
  unchanged.
- **The scan listing (`rclone lsf`) now filters at the rclone layer.** The
  listing is spawned with `--ignore-case`, one `--include` glob per
  supported archive extension (RAR/7z/ISO and split `name.7z.NNN` volumes
  only when RcloneX is enabled; old-style `.rNN` volumes are never listed),
  and `--min-size`/`--max-size` (bytes, inclusive bounds) mirroring
  `min_archive_size`/`max_archive_size`. Fewer non-archive lines are
  streamed, parsed and checked; the remote still enumerates everything. The
  app re-checks names and sizes itself as a backstop, and multivolume
  first-volume selection stays in-app. The "listing ignored N archive(s)
  above/below limit" log lines normally stay at zero because rclone
  pre-filters.
- **Inspection for RcloneX-handled formats (RAR/RAR5, 7Z, ISO9660) now runs
  after extraction instead of before.** The `rclonex_skip_inspection`
  configuration option is removed: rclonex archives are extracted into a
  temporary tree and then the extracted contents are listed. Website dumps
  and torrent collections are purged from the temporary tree and the
  archive is left in place (never promoted, never trashed); everything else
  is promoted as normal. **Skip inspection** still appears while an
  rclone-handled archive (ZIP/TAR) is being inspected, treating it as
  passed for that archive only.
- **Archive trash and promote moves no longer pass `--immutable`.** A
  same-named file already at the destination is now overwritten instead of
  the move failing with `immutable file modified`. This relaxes the earlier
  guarantee recorded under **Security** that trash/promote moves never
  overwrite anything. The webapp Delete/Restore actions still refuse up
  front when the destination exists (`existsPath` pre-check); the engine's
  promote/trash moves have no such pre-check and will overwrite.

### Added
- **Eleven per-subcommand extra-flag settings** on the Configuration page:
  `lsf`, `archive list`, rclone and rclonex `archive extract`, `move`,
  `moveto`, `cat`, `lsl`, `lsjson`, `purge`, and `rmdir`. Each field reaches
  only its own command. Flag names are checked against the installed binary's
  help output when saved, so an invalid flag is rejected before a run starts;
  a missing or unreadable binary warns and still allows the save. Stored and
  imported values are checked again at run start and reported as one clear
  `invalid_extra_flags` error.
- **Runtime refresh of rclone and rclonex at container start**. At every
  boot the entrypoint fetches the latest release of **both** binaries into
  `/app/data/bin` (checksum-verified: rclone against the signed
  `SHA256SUMS` on downloads.rclone.org, rclonex against the release's
  `checksums.txt`; rclonex prefers the latest stable release and falls
  back to the newest pre-release, mirroring its official installer).
  Version markers keep restarts cheap (no re-download when current), any
  failure keeps the previous copy and starts the app anyway, and the
  image keeps build-time copies at `/usr/local/bin` as an offline floor.
  `RCLONE_BIN` / `RCLONEX_BIN` set by the operator win over the refreshed
  binaries.
- **Password-protected archives tab** on the Logs page (third tab, next to Run log and Errors): lists every archive that was skipped as
  `password` (a warning is logged and the run moves to the next archive).
  Each row shows the name, path and size; an inline **Log view**; **Copy
  log**; **Download**. Streaming the archive itself from the remote through
  the app (`rclone cat`, nothing buffered); and **Delete**, which moves the
  file into the configured `trash_subdir` (with the usual confirmation. An
  accidental click is not one target) and refuses to overwrite anything
  already in the trash. A deleted archive stays on the tab with an **in
  trash** pill and a **Restore** button that moves it back into the queue
  and clears the error kind. Both moves block while a task is running and
  honor `dry_run`. Password rows no longer appear on the Errors page.
- **Archive downloads are resumable and one at a time**. The Errors page's
  archive **Download** now answers HTTP `Range` requests (`206` with
  `Content-Range`, byte window sliced out of the remote with
  `rclone cat --offset/--count`; the size comes from one `lsjson` call so a
  resume never trusts a stale scan-time size) and advertises
  `Accept-Ranges` and `Last-Modified`. Archives up to 32 MB are buffered and
  served with `Content-Length` (plain bodies keep it; pipe-backed streams
  are reframed chunked by the runtime); larger ones stream chunked and
  still carry `Content-Range`. `If-Range` mismatch restarts the download
  instead of risking a corrupt resume. Concurrency is enforced
  server-wide: while one archive-file download is in flight the other
  **Download** buttons are greyed out and tapping one shows a toast, and
  deleting/restoring that same file is refused. A client that disconnects
  kills the child `rclone` process. New route: `GET
  /download/archive-file/active` (`{"active": n}`).
- **Logs page: Archives tab**. Every archive a run processed (done, failed,
  skipped, or still in progress) listed with its raw extraction log one tap
  away (**Log view**, most recent 300 lines; **Copy log** and **Download**
  per row). Processing is recorded in `archives.last_run_id` (idempotent
  migration for existing installs). Live sessions refresh the tab every
  2 s. **Download all** exports one `.txt` with the run log, the errors
  log and every per-archive log of the session, delimited by section
  headers. New routes: `GET /logs/archives-fragment`, `GET
  /download/run/:id/all`. The Errors page password rows now load 300 lines
  into the inline **Log view** (with a link to the full log) instead of
  up to 50,000.
- **Every action button shows a busy state on click**. Htmx and plain
  buttons alike (a spinner is injected automatically when one is missing),
  with completion hooks from the htmx/fetch paths and a 60 s safety
  timeout. Error toasts now stay for 8 s (ok toasts still 3.2 s), so a
  failed action is no longer invisible.
- **Screenshots in the README**. The four main pages (Progress,
  Configuration, Logs, Errors) are now embedded, captured from a seeded
  demo instance (finished run, realistic error and password-protected
  rows; nothing from a real install).
- **`runs.last_archive` / `runs.last_command`**. The archive and the rclone
  command in flight when a run stops are persisted on the run (including
  across crashes, via a write at archive start and on every command
  dispatch). The Progress page shows them in the "Current archive" /
  "Active command" slots, relabelled "Last archive" / "Last command" when
  the run is not live; the Errors page and the banner show a specific
  outcome code next to the reason.
- **Interruption error codes**. User stops are now recorded as
  `interrupted_soft` (soft stop), `interrupted_hard` (hard stop) or
  `interrupted_cancel` (external cancel), written to both the run's main log
  and its `errors` log, and stored on the run as `error_kind`. Crash/kill
  recovery (`recoverStale`) writes the same `[killed] <cause>` line to both
  logs and stamps `error_kind=killed`. Interruption no longer goes
  undocumented anywhere.
- **Skip guards**: a skip asked while nothing is in flight is refused with a
  toast instead of being silently dropped; **Skip listing** now applies only
  while the listing binary is actually running (never during the temp purge
  or cached-scan reuse); **Skip archive** can no longer be applied across
  the gap between archives.
- **Boot-time RcloneX probe**. When RcloneX is enabled, `rclonex` is
  probed at boot (like rclone) so a missing or wrong-arch binary is visible
  in the deploy log instead of surfacing as per-archive spawn failures.

- **Type checking in CI**. New `tsconfig.json` (strict, noEmit) and a
  `bunx tsc --noEmit` step in the test job. CI runs are also
  cancellation-gated per ref, and the Docker build job alone carries
  `packages: write`.
- New shared modules: `src/views.ts` (run-control and Configuration-form
  HTML builders, extracted from the route modules so routes no longer
  import each other for markup), `src/format.ts` (one byte format and one
  duration format. Replaces three byte formatters and two duration
  formatters), `src/runs.ts` (`resolveOutcome`, shared by the Logs and
  Progress pages).
- `docs/testing.md`. Local end-to-end testing with a throwaway rclone
  local remote and seeded archives.
- Tests: `tests/format.test.ts`, `tests/runs.test.ts`,
  `tests/pages.test.ts` (smoke tests for all four pages).
- Project hygiene files: Apache-2.0 LICENSE, issue and PR templates,
  SECURITY.md, Dependabot (bun, GitHub Actions, Docker), and package.json
  `description`/`license`/`repository`/`homepage`/`bugs` metadata.

- **Post-extraction inspection for RcloneX-handled archives**. After a
  successful extraction of RAR/7Z/ISO/multivolume archives, the rclone
  binary lists the extracted tree (`lsf --recursive --files-only`);
  website dumps and torrent collections are skipped right there: the
  extracted data is removed and the archive stays in place (no promote,
  no trash). Anything else continues as a normal extraction.
- `tests/postexinspect.test.ts`. Covers the post-extraction website/torrent
  skip path (including "archive kept in place") and dry-run behavior.

### Fixed
- **Boot and shutdown recovery now settle archives already moved to trash.**
  A crash after the trash move but before the done update no longer leaves an
  archive queued at a path that only exists in trash, which used to fail it
  forever.
- **A skip or hard stop during the final trash move no longer requeues an
  archive that is already in trash.** A completed move finalizes as done.
- **Concurrent archive downloads are refused by the server.** The one-at-a-time
  rule was only enforced by greyed-out buttons; a second request now gets a
  409. Skip and stop no longer kill an in-flight archive download.
- **An empty `APP_PASSWORD` now really disables login.** The documented mode
  no longer rejects every mutating request with a CSRF 403.
- **The temp sweep leaves live peers' directories alone.** A second instance
  on shared Postgres no longer purges the extraction directories of a running
  instance during a rolling deploy.

### Changed
- **Info tooltips are now brief one-line tips** (was: multi-sentence
  paragraphs) with a short accessible name ("More info: <name>"). Tooltips
  open downward (the first rows of the Configuration page are no longer
  clipped at the top), long tokens wrap, and tooltips in the controls dock
  align to the right edge so they stay inside the viewport. The info
  buttons on the Configuration page no longer sit inside `<label>` elements.
- **Skip controls redesigned**: a single right-aligned cluster in
  fixed order (Skip listing → Skip inspection → Skip archive) sharing one
  style, sized and wrapped consistently, separated from the status note;
  the note ellipsis-truncates and the Stop button stays pinned to the right
  edge; the whole row wraps on narrow screens. Both binaries' skip flows
  share the same "nothing in flight" refusal.
- **Interrupted run banner** on the Progress page now includes the
  outcome code (e.g. `interrupted_hard (stopped by user (hard stop))`).
  "Killed" codes show likewise, and the logs page summary shows the code
  for interrupted/killed runs too.
- **Inspection for RcloneX-handled archives runs through rclone** (was:
  through rclonex). Upstream's `archive list` reads RAR/7Z (full-stream
  read; skip stays the default), and **ISO archives always skip inspection**
  (not listable. Previously they were marked `unreadable` and never
  extracted).
- **Password-detection narrowed**. Only known phrases (`password required`,
  `incorrect password`, `wrong password`, `archive is encrypted`) mark a
  skip as `password`; an ISO flagging `--archive-password`, or an entry name
  containing "password", no longer parks the archive as a skipped password
  case.
- **`remote_flags` with `--archive-*` flags** are stripped (with a warning)
  for the rclone binary. They would make every rclone command fail. And
  are kept for rclonex. The archive buffer setting (`rclonex_archive_buffer_size`)
  is validated at flag build time: an invalid value logs a warning instead
  of silently dropping the override.
- **`scan_cache_key` fingerprint now includes `rclonex`**. Toggling RcloneX
  no longer silently reuses a cached listing that was built without it.
- **Extractor selection consistent with queueing**: non-first multivolume
  volumes resolve to rclone (they can never be queued anyway).
- **Hard stop during inspection** re-queues the archive instead of parking
  it as terminal `skipped (unreadable)`; a hard stop mid-transfer re-queues
  the archive with a cleared `error_kind` (was: stale `extract` error rows
  on the Errors page).

- **Configuration page is now plain English**. Every setting has a
  human label and one short description line; the stored key is shown next
  to it in muted code (keys unchanged, no migration). Settings are grouped
  into Connection / Selection / Extract / Behaviour / RcloneX / Advanced
  sections, and the checkboxes look like every other setting.
- **Password-protected archives moved to the Errors page** as their own
  section below the failure cards (was: a tab on the Logs page). Logs keeps
  the Run log and Errors tabs; `?tab=password` is gone.
- **Every page has a one-line subtitle**, and page titles match the nav
  ("Progress", was "Task progress"). The `?kind=` legacy alias on `/logs` is
  gone.
- **The "Clear History" maintenance button is gone**. It ran the same
  wipe as "Clear everything" (same code path, different wording). Use
  **Clear everything**.

- **Temp directories now live at `{tmp_dir}/run_<runId>/<archiveId>/`**
  (was `{tmp_dir}/<runId>/<archiveId>/`); the layout is built only through
  `tmpdir.ts` (`TMP_RUN_PREFIX`/`TMP_RUN_DIR_RE`). No hardcoded layout
  strings elsewhere. And the boot/run sweep purges only `run_<digits>`
  directories, leaving anything else in `tmp_dir` untouched. `tmp_dir`
  default is `.Rclone-Extractor-tmp` (was `.rclone-extractor-tmp`).
- **`trash_subdir` default is `.Trash`** (was `trash`).
- **The RcloneX sliding-window setting was renamed to
  `rclonex_archive_buffer_size`** (was `rclonex_window_size` +
  `rclonex_window_size_enabled`) and is now asked in MB/GB like the
  smallest/largest archive limits. `0` keeps rclonex's own default;
  existing installs are migrated automatically (a previously enabled byte
  value is kept, otherwise the override is off). The override checkbox is
  gone.
- **Every option/action description is now an info tooltip** (hover,
  keyboard focus, or tap) instead of permanently visible text. Tooltips are
  production-ready: real `role="tooltip"` spans with `aria-describedby`
  and `aria-expanded`, they flip above the control when there is no room
  below, and they close on Escape, tap-outside and scroll.
- **Session expiry is sliding**. An authenticated request within 24 h of a
  session's expiry renews it by 7 days, so active users are not logged out
  mid-use; idle sessions still expire on schedule.

### Removed
- **`--archive-continue-on-error` (no such flag in rclonex)**. Enabling
  "Continue on entry errors" made every RAR/7Z/ISO extraction fail with
  `unknown flag`. The checkbox, the `rclonex_continue_on_error` setting and
  the flag are gone.

- **Maintenance route `/maintenance/runs`** removed. Its wipe was
  identical to `/maintenance/all` (`wipeEverything`), just with different
  toast wording.
- Dead `cancelled` run-state handling (the engine never set it) and its
  CSS; `appendRawLines` (an alias of `insertLogLines`) merged into the main
  function; password-tab delete/restore merged into one shared code path;
  temp-sweep `dry_run` is read once instead of twice; `stopEngine` and
  `forceStopEngine` share one cancel-persist block; tests `s2.test.ts` and
  `s3.test.ts` renamed to `archive.test.ts` and `engine-flow.test.ts`.

### Security
- **Archive-extraction trash moves can no longer overwrite**. A *new* file
  at the same trash path as an older archive is refused instead of silently
  destroyed: `moveto` carries `--immutable` (promote gets it too, so stem
  contents never overwrite an unrelated same-named file). Refusals are recorded
  as `error_kind='trash'`/`'promote'`, not silent data loss.
- **Shutdown no longer orphans rclone/rclonex processes**. The SIGTERM/SIGINT
  handler SIGKILLs every in-flight child before the database is closed, so a
  deploy with a run in flight cannot leave an extract/promote racing the next
  boot (double-move risk).
- **Import confinement**. Imported backup rows whose `archives.path` is not a
  safe relative path are rejected (400, nothing written); `Rclone` construction
  refuses an empty `scan_root` outright, instead of joining `${root}/${rel}`
  onto an absolute local path for file operations; import also caps
  archive/run/log-line counts and requires `size`/`ref_id` ≥ 0.
- **Error pages can no longer render stored XSS**. `relativeTime()`'s raw
  output is escaped like everywhere else; hostile backups can no longer inject
  markup into the Errors page.
- **Sessions are hashed at rest**. The database stores `sha256(id)`, not the
  raw session id (existing sessions are invalidated once; sign in again).
  Cross-site login is closed too: `/login` now requires a double-submit
  nonce (cross-site POSTs can no longer sign you in) and mutating routes
  without a session fail closed with 403.
- **Secrets never reach child processes**. Rclone/rclonex spawn with a
  minimal environment instead of the full process env (`APP_PASSWORD`,
  `SECRET_KEY`, `DATABASE_URL` no longer leak into them); sensitive-flag
  values that start with `-` are redacted from logs; `SECRET_KEY` changes
  are now reported at boot (settings exist but are undecryptable) instead
  of silently emptying the Configuration and aborting runs with
  `no_scan_root`. `RCLONE_*` env vars pass through, so env-configured
  remotes keep working.
- **Security headers**. Every response carries a Content-Security-Policy
  (`default-src 'self'`, inline scripts/styles allowed, `frame-ancestors
  'none'`) and `X-Content-Type-Options: nosniff`. The login throttle's
  `TRUST_PROXY=1` bypass is now spelled out in the README.
- **Postgres placeholders**. `?` inside SQL string literals is no longer
  renumbered into bind variables.
- **Old-SQLite boot crash fixed**. `DROP COLUMN` privileges are checked via
  `PRAGMA table_info` (or `information_schema`) instead of error-message
  sniffing, which misfired on SQLite < 3.35 and blocked boot.

### Fixed
- **The tooltip help text rendered permanently on the page**. `/public/*`
  assets kept browser heuristic caching, so a redeploy could pair fresh
  (no-store) HTML with a pre-tooltip stylesheet: every `role="tooltip"`
  span printed its text inline, never hiding. Stylesheet/script/icon
  URLs now carry the release version (`?v=<VERSION>`) and `/public/*`
  answers with `Cache-Control: public, max-age=0, must-revalidate`
  (304s keep it cheap). The info `(i)` glyph is also a touch bigger and
  stronger next to option labels.
- **Polled fragments wiped tooltips, focus and open log views mid-read**.
  `#dashboard-panel` and `#controls` re-render every second (and the Archives
  tab every 2 s). Polled swaps are now skipped when the fragment re-renders
  to the exact bytes it already shows, and whenever an info tooltip is open
  inside the fragment; both resume once the condition clears. Live fragments
  (elapsed timers) still swap as before.
- **Modal dialogs put keyboard focus on the destructive action**.
  Soft/Hard stop and the confirm dialog focused their first button (and
  Tab walked out of the dialog onto the page behind it; Escape left a stale
  pending confirmation and lost the invoking control). Both dialogs now
  focus the benign Cancel, trap Tab, restore focus to the invoker on close,
  and clear pending confirmations.
- **The Errors page showed an error block as one unreadable paragraph**.
  `Logger.error` embedded the detail block as a single multi-line store
  line, which the folder never recognized; detail blocks now write one row
  per line, so the "Show full output" fold works.
- **Stop / Edit / Cancel buttons were disabled for 60 s on one click**.
  the busy-state hook marked every `.btn` without an `hx-trigger=every…`
  busy for a minute with no completion path; modal-openers, inline editor
  buttons and other non-request buttons are now exempt.
- **Chatty remotes could deadlock a run at listing stage**. `lsf`/`lsl`/
  `lsjson` spawned with an undrained stderr pipe could fill the 64 KB buffer
  and stall the run; their stderr is now ignored.
- **Soft stop reported as a listing failure**. A listing non-zero exit
  while a stop was pending was recorded as `error_kind='listing_failed'`;
  `stopRequested` now counts as a user cancel alongside `forceStop`.
- **Crashed runs could re-queue an archive that was already in trash**.
  recovery now finalizes archives whose trash copy exists as `done` instead
  of re-queueing them into a permanent extract failure.
- **Invalid `rclonex_archive_buffer_size` silently ignored**. An
  unparseable override used to disable itself with no warning; it now logs one.
- **Archive logs quoted `"` and the Logs tab showed a raw error body on a
  failed load**. Log-toggle failures now show a message instead of the
  response text; archive log panels honor non-200 responses.
- **The Progress page rendered empty on every page load and refresh**. The
  shell shipped two lazy `hx-get` placeholders and the controls popped in
  before the (DB-backed) progress panel; both are now rendered inline by
  the first paint, and polling (`every 1s`) swaps the panel in place. The
  boot-time `rclone.conf` fallback warning is inlined as well, so it is
  no longer missed on full page loads.
- **Restore offered for archives whose trash copy was gone**. With the
  file removed from the trash (by hand, say), **Restore** could only fail,
  forever. Restore now detects the missing source, drops the stale entry
  and its logs, and says so in the toast; `dry_run` leaves everything in
  place.
- **Skip during the cleanup before trash** could move the archive to trash
  and then re-queue it (next run failed on the missing source). A guard
  now unwinds the archive before the trash move, for both skip and hard
  stop. Skipping never trashes.
- **Skip-archive landing while a password failure was committed** could
  commit the archive as terminal `skipped (password)` instead of
  re-queuing; the pending skip now wins.
- **Crash/kill recovery wrote nothing to any log**. A killed run left a
  pill but no entries; both the run log and the errors log now receive the
  `[killed] <cause>` line, and the interrupted/finalized run always gets a
  `[interrupted_*] <reason>` line there too.
- **Hard-stop leaves bogus Errors entries**. Archives re-queued after a
  hard stop now clear `error_kind`, and the terminal commits that raced
  with the stop are unreachable.
- **Password-protected archives** skip to the next archive and leave a
  synthetic diagnostic line in the archive log (parity with the inspection
  path), so the Logs page's new tab can always show something.

- **Fresh runs logged a bogus `[killed] previous process exited
  mid-run (crash or kill)` line** in both the run log and the errors log.
  `recoverStale` closed every run with `finished_at IS NULL`, including the
  row the new run had just created; it now excludes the caller's own row.
  Boot and shutdown recovery are unchanged.

- **`rmdir` is not used for non-empty app temp dirs anymore.** The
  per-archive and run-level temp cleanup now removes non-empty directories
  with `rclone purge` (the directories are app-owned scratch space; the
  shared temp root is still removed only when empty).
- **`Skip listing` is now honored when requested during the listing stage's
  start-up** (temp purge, cached-scan reuse), not only while the listing
  binary is in flight. The engine already short-circuited the listing
  entirely in that window, but the request was refused. The UI only showed
  the button mid-binary, so this is an API-guard fix (and fixes a flaky
  `skipflow` failure on slow CI runners).

- **Crash recovery was dangerous on a second instance**. `recoverStale`
  used to close *every* unfinished run and re-queue *every* `extracting`
  archive, so a rolling deploy or a sibling replica on the same Postgres
  could steal a live run. Runs now carry a heartbeat (`runs.last_touch_at`,
  migrated automatically, refreshed while the engine lists/inspects/extracts)
  and only runs untouched for 10 minutes are reclaimed; a live peer's run and
  in-flight archives are left completely alone. Boot recovery also settles
  archives whose trash copy already exists as `done` instead of re-queueing
  them into a guaranteed extract failure.
- **Post-extraction inspection trusted partial listings**. A non-zero exit
  or stream error with some entries already streamed still led to
  website/torrent classification, which purged the extracted tree; partial
  listings are now treated as inconclusive.
- **Login throttle defeated by randomizing `X-Forwarded-For`**. Behind
  `TRUST_PROXY=1` the per-IP lockout could be bypassed entirely; the whole
  process now pays a fixed 400 ms delay on every login attempt once the
  global failure budget (20 in 10 minutes) is exhausted.
- **Archive-download `Content-Length` could lie**. The streamed (>32 MB)
  path kept the stat-time length even when the remote file changed
  mid-download; the header is now only sent for buffered downloads
  (chunked transfer otherwise).
- **Backups dropped the run heartbeat**. Import restores `last_touch_at`
  alongside the other run columns.

### Added
- **RcloneX integration** (off by default): when **Enable RcloneX** is set on
  the Configuration page, archives whose formats upstream rclone cannot handle
 . RAR/RAR5, multivolume RAR (`x.partN.rar`/`x.rNN`), 7Z and split 7Z
  (`x.7z.NNN`), and ISO9660. Are queued and extracted with
  [Nerqiva/rclonex](https://github.com/Nerqiva/rclonex), including multivolume
  sets (only the first volume is queued: `part1.rar`/`.7z.001`/plain `.rar`).
  Everything else (ZIP, TAR family, …) keeps using rclone's native
  `archive extract`. A `RCLONEX_BIN` env var (default `rclonex`) selects the
  binary; the Configuration page shows a version probe when the feature is
  enabled. When disabled, these formats are not queued at all.
- **RcloneX archive inspection**. RcloneX-handled formats are not inspected
  before extraction anymore (`rclonex_skip_inspection` removed). Inspection now
  runs after extraction on the extracted tree, and website/torrent dumps are
  purged there with the archive left in place; ZIP/TAR always inspect as before.
- **RcloneX flags** on the Configuration page (all unchecked by default):
  `--archive-password` (encrypted at rest; write-only. Blank field keeps
  the stored value, Clear removes it) and `--archive-window-size` (via the
  **Archive buffer** setting, `rclonex_archive_buffer_size`; `0` keeps rclonex's
  own default).
- **Skip controls** on the Progress page: **Skip listing** (stop the scan and
  go straight to the queue), **Skip inspection** (treat the current archive's
  inspection as passed), and **Skip archive** (stop the current archive,
  re-queue it, count it as skipped for the run). All are temporary. Never
  persisted, never affect subsequent archives or runs.
- **Reuse Previous Scan Results** checkbox on the Progress page (unchecked by
  default, not remembered between runs): reuse the cached archive list from
  the last completed scan of the same `scan_root` instead of rescanning the
  remote. Falls back to a fresh scan when the cache is missing, incomplete or
  for a different root. Queue data itself is never modified or deleted.
- **`min_archive_size` setting** alongside the existing `max_archive_size`
  (same MB/GB UI, bytes in the database, `0` = no limit; enforced both at
  listing time and when the queue is selected).
- **Dedicated info tooltip indicators** (superscript "i") beside every
  configuration option and the new controls; tap/hover/keyboard accessible,
  matching the existing design.
- **RcloneX installation in Docker**. The image installs the latest rclonex
  release via the official install script (falls back to the newest
  pre-release; sha256-verified; `/usr/local/bin/rclonex`; fails the build
  clearly on error).
- **Interruption cause and time**. `runs.interrupted_reason` records why a
  run was marked interrupted (e.g. `received SIGTERM (deploy or restart)` at
  the moment the app handles the signal, or `previous process exited mid-run
  (crash or kill)` detected at the next boot) and is shown on the progress
  and logs pages. Existing databases are migrated automatically.
- **`auto_skip_known` setting**. Reappearing archives previously classified
  as torrent/website dumps stay skipped without re-inspection (default on,
  preserving prior behavior). Uncheck to re-inspect such reappearing archives.
- **Run outcome and app-error codes**. `runs` gained `outcome`
  (`finished` | `interrupted` | `killed` | `error`) and `error_kind`. A run
  the user stops ends as **Interrupted** (`stopped by user (soft|hard stop)`);
  a run the host stops (crash, SIGKILL/OOM, `SIGTERM`/`SIGINT` at shutdown)
  ends as **Killed**; a run the app itself fails ends as **Error** with an
  `error_kind` code (`no_scan_root`, `invalid_trash_subdir`, `invalid_tmp_dir`,
  `listing_failed`, `engine_error`) plus error-log lines. Never as Completed
  or Interrupted. Pre-flight failures (e.g. missing `scan_root`) now create a
  run row with the same treatment, so they persist across reloads. Backup
  export/import round-trips both fields; existing databases migrate
  automatically (legacy crashed runs backfill to `outcome = killed`).
- **`APP_TZ`** (default `Asia/Omsk`). IANA timezone used for every time
  shown in the UI (progress page, Logs page, log line times). The database
  and backups stay in UTC.

### Changed
- Website dump detection now classifies by **distinct recognized
  web-development extensions** found anywhere in the archive (root or nested
  directories; counting distinct extensions, not files): two or more of
  `.html .htm .xhtml .xhtm .css .scss .less .js .mjs .cjs .map .php .asp
  .aspx .jsp .vue .svelte .astro .woff .woff2 .eot` marks a website dump,
  which is never extracted. The file-size ratio and name-based marker lists
  were dropped to avoid false positives.
- The `rclone.conf` working copy now lives at `${DATA_DIR}/rclone.conf`
  (`/app/data/rclone.conf` by default) instead of the hard-coded
  `/data/app/rclone.conf`. When that path is not writable **for any reason**
  (read-only mount, `EACCES`/`EROFS`, full disk, ...), the working copy is
  written to **`/tmp/app/data/rclone.conf`** instead and every rclone
  invocation is pointed there; the app logs a warning and shows a toast (on
  the next Configuration/Run-start response or dashboard poll). `--config`
  follows whichever location is in effect. The Docker image no longer
  pre-creates `/data/app`.
- The **Stop button stays in place** on the Progress page: it is pinned as
  the last item of the controls row with a fixed width, so clicking it (or
  the note/skip controls appearing and disappearing) no longer shifts it.
- HTML responses are served with `Cache-Control: no-store`, and a page
  restored from the back-forward cache reloads itself. Back/Forward in the
  URL bar can no longer resurrect a stale progress view or a stale Stop
  button. Navigating with the URL bar has no effect on a running task.


### Removed
- The "Warnings & Errors" filter chips on the Logs page. Redundant with the
  dedicated Errors tab and the per-run Errors log view.
- Dropped the long-dead `logs` table (only a no-longer-read stub registry);
  log output lives in `log_lines`. Existing databases are migrated
  automatically (`DROP TABLE IF EXISTS logs`). Backup exports no longer
  carry a `logs` key; older backups that still contain one import fine
  (the key is ignored).
- Dropped `log_lines.seq` (nothing read it; `id` is the cursor) and its
  `idx_log_lines_scope` index, and `sessions.created_at`. Older databases
  are migrated automatically.
- Removed the unused `POST /rclone-conf` endpoint (settings changes go
  through `POST /config`), the `?kind=rclone` download branch (never
  produced), the legacy `renderErrorRows` table renderer, and several
  unreferenced helpers, CSS rules, and client-side script branches.
- Documentation drift fixes: `DATA_DIR` no longer documented as holding the
  working `rclone.conf` (it lives at `${DATA_DIR}/rclone.conf`, falling back
  to `/tmp/app/data/rclone.conf` when that is not writable).

### Security
- Session cookies are now `Secure` (HTTPS-only) by default (`COOKIE_SECURE=0`
  opts out for plain-HTTP deployments), login sessions expire after 7 days
  (expiry is verified server-side as well as via cookie max age), and `POST
  /login` is rate-limited per source IP (5 failures → 10-minute lockout,
  HTTP 429 + `Retry-After`).
- `database_url` on the Configuration page is rendered with credentials
  masked instead of decrypted in full.
- Unauthenticated htmx/fetch requests receive HTTP 401 instead of a silent
  redirect to `/login`.
- `rclone.conf` working copy is written atomically with mode `0600`;
  `DATA_DIR` is created with mode `0700`.

### Fixed
- A user-stopped or app-errored run was shown as **Completed** after a page
  reload. Runs now show their real outcome: **Interrupted** (stopped by the
  user), **Killed** (host/deploy/crash), or **Error** (the app itself, with
  the `error_kind` code and the Ended time on the progress page).
- **Postgres connection exhaustion** (`53300: remaining connection slots are
  reserved for roles with the SUPERUSER attribute`): the app now opens at
  most `PG_POOL_MAX` connections (default 4), recycles idle connections after
  20 s, closes the pool on `SIGTERM`/`SIGINT` (deploys no longer leak
  backends), and retries database initialization a few times with backoff at
  boot instead of crash-looping the service.
- End-of-run cleanup no longer `rclone purge`es the shared temp root (it may
  contain user-owned entries); only the current run's own directory is ever
  purged, and only when it is strictly inside the configured temp root.
- `tmp_dir` validation now rejects `/`, bare remotes (`remote:`), drive
  roots, and absolute temp dirs that overlap the scan root or trash dir.
- `trash_subdir` is validated as a safe relative path (no absolute paths,
  `..`, or special segments), on save and at run start.
- Paths from remote listings are validated before use; `..`/absolute/empty
  segments are skipped (or fail the archive with `unsafe_path`) instead of
  reaching `extract`/`trash`/`promote`.
- Crash-safe force-stop: a force-stopped archive is only re-queued when its
  terminal state had not committed yet (`done`/`skipped` are preserved), and
  a force-stop during listing is treated as "cancelled", not "listing
  failed".
- Backup import is transactional, validates every record before writing
  anything, restores rows under their original
  ids, resets Postgres sequences (`setval`) after restore, skips blanked
  secret values from non-secret exports (importing a safe backup no longer
  wipes stored credentials), and does not duplicate `log_lines` on
  re-import. Backup export now uses deterministic `ORDER BY id`.
- `INSERT OR REPLACE INTO archives` on Postgres now upserts `ON CONFLICT
  (path)` instead of a non-matching `id` target.
- SQLite runs with `PRAGMA busy_timeout=5000`.
- The cancel flag is polled at most twice per second in the hot listing loop
  instead of once per listed line.
- `/download/run/:id` and `/download/archive/:id` reject non-integer ids
  (was: 500 on Postgres, silent empty 404 on SQLite); error rows are capped
  at 500 entries; log downloads are capped at 50 000 lines.
- `archives`/`stem()` sanitize archive basenames that produce empty or
  dot-only temp directory names.
- **Schema install no longer crash-loops on legacy drift** (`42703: column
  "seq" does not exist`, `ComputeIndexAttrs`): `CREATE INDEX` statements
  during boot are best-effort (a failing index is logged and skipped), and
  the critical tables (`settings`, `archives`, `runs`, `log_lines`,
  `sessions`) are verified after schema install. A table that is missing or
  unreadable fails with a clear error naming it instead of a raw Postgres
  exception and 5 retries.
- **Errors page**: error rows whose failure produced no rclone-binary output
  (`unsafe_path`, `interrupted`, the webapp-made skip classifications
  `empty`/`torrent`/`website`/`tiny`, and binary commands that exit non-zero
  with no output) now store a one-line diagnostic in the per-archive log, so
  the error row's **Copy/Download** no longer returns a bare 404.

### Changed
- **Per-command live progress.** The Progress page status badge and the slim
  bar in its fixed slot now follow the in-flight rclone command one stage at
  a time: listing (`lsf`), queue build, archive inspection (`archive list`),
  extraction, promotion (`move`), and trash (`moveto`). Transfer commands
  show real byte progress (percent, MiB/s, ETA) parsed from `--stats-one-line`;
  the rest show an indeterminate sweeping bar. The overall segmented bar is
  unchanged, and every bar occupies the same thin slot, swapping as stages
  cycle.
- **`--config` is hard-coded to the rclone.conf working copy.** Every
  rclone invocation unconditionally receives it; a stored/env `rclone_conf`
  is written to that path (atomically, mode 0600) before runs, otherwise the
  file is used as-is. The path is `${DATA_DIR}/rclone.conf`
  (`/app/data/rclone.conf` by default) and falls back to
  `/tmp/app/data/rclone.conf` when the primary path is not writable for any
  reason. Any `--config` in `remote_flags` is ignored (existing behavior).
- **Stop moved to the bottom of the progress page** and now asks for
  confirmation first. **Soft stop** (the current archive finishes, then the
  run stops) or **Hard stop** (the in-flight rclone process is killed
  immediately). The buttons carry no explanation text; the panel keeps its
  persistent "Stop requested" note.
- **Archive logs now hold the raw output of the rclone binary only.** The
  `$ command` announcement and app-written skip/failure notes are gone from
  per-archive logs (raw stderr/stdout is kept verbatim, stats lines excluded)
. With one exception: failures that produce no binary output at all
  (webapp-made classifications and silent non-zero exits) store a single
  diagnostic line so the Errors page never serves an empty 404 download.
  The dedicated **Errors** tab and its Copy/Download show that raw output
  instead of app-generated log lines.
- **Configuration page greys out while a task is running**. Every option
  except **Clear queues** is disabled (config form, backup/import, maintenance,
  Save/Edit buttons), with a single "Task running. Options are disabled."
  line. Field descriptions were reduced to the bare minimum.
- **Maintenance rework.** **Clear archives** is now **Clear queues** (allowed
  while a task is running; the engine skips rows that are no longer queued;
  run count is kept). **Clear runs** is now **Clear History** (wipes queue,
  run count and the archive cache plus logs; temp purge kept). New **Clear
  logs** (logs and errors only. Log lines, logs registry and the `/errors`
  failure index). **Purge temp directory** is now **Clear tmp directory**.
  **Clear everything** now also wipes errors and the tmp directory. All
  destructive actions ask for confirmation via a shared modal dialog.
- **Stop is no longer a two-click toggle.** `/run/stop` accepts a `mode`
  field (`soft`/`hard`); the controls fragment no longer flips into a "Force
  stop" button. Hard stop is reached through the confirmation modal (or by
  re-pressing Stop while a soft stop is pending).

### Added
- Shared confirmation modal used by the stop button (Soft stop / Hard stop)
  and by every destructive maintenance/config action (Clear queues, Clear
  History, Clear logs, Clear tmp directory, Clear everything, Clear stored
  config). Backdrop click and Escape dismiss it.
- Clear logs endpoint (`POST /maintenance/logs`) and clear-queues endpoint
  (`POST /maintenance/queues`, replaces `/maintenance/archives`).

### Removed
- **Sign out everywhere** button and `POST /logout-all`; the single
  **Sign out** button remains and revokes the current session.
- The app-written `$ command` line and skip-reason notes from per-archive
  logs (replaced by raw binary output).

### Added
- `PG_POOL_MAX` and `COOKIE_SECURE` environment variables (see README and
  `.env.example`), plus Postgres connection troubleshooting docs for hosted
  databases (pooler setup, `max_connections`, ECONNREFUSED/53300).
- `tests/data.test.ts`: export→wipe→import round trip (ids preserved,
  secrets preserved, re-import idempotent, malformed records rejected).
- `TZ=Asia/Omsk` in the Docker image (with `tzdata` installed).
- **Progress page** replacing the old Dashboard. It shows a run status badge,
  KPI cards (done, failed, skipped, remaining), a segmented progress bar, and a
  detail grid with the current archive, active command, stage, rate, and ETA.
- **Session-aware Logs page.** The log window opens on the current run while a
  task is live, and offers a session picker for older runs plus Run log /
  Errors tabs and per-session downloads when idle.
- **Command logging.** Every rclone invocation is recorded in the run log and
  the relevant per-archive log; failures also include the command and output in
  the errors log. Sensitive flag values are redacted.
- `APP_PASSWORD` status is shown on the Configuration page.
- Base64-encoded rclone config support. The new `RCLONE_CONF` environment
  variable and the Configuration page's `rclone_conf` editor both accept a
  base64 `rclone.conf`; legacy plain INI values keep working.
- Edit-in-place rows on the Configuration page. Each setting shows its current
  value with an **Edit** button that unfolds the input, while `remote_flags`
  stays permanently visible.
- Import/export now show an inline spinner and toast instead of navigating to a
  result page.
- Pluggable database backends: SQLite (`bun:sqlite`, default) and remote
  **PostgreSQL** (`Bun.SQL`) behind a single async `Store` interface in
  `src/db/`. The backend is selected at startup via `DATABASE_URL`; the schema
  is created automatically on first boot.
- AES-256-GCM encryption for secrets at rest (`rclone.conf`, database URL)
  when `SECRET_KEY` is set, in `src/crypto.ts`. Existing plaintext secrets are
  encrypted automatically on first boot.
- `README.md` with quick start, configuration, persistence model, encryption,
  architecture, and route reference.
- `VERSION` file as the single source of truth for the app version.
- Automated CalVer **alpha prerelease** workflow
  (`.github/workflows/release.yml`): every push to `main` computes
  `YYYY.MM.DD.<counter>-alpha`, syncs the version into `VERSION` and
  `package.json`, and publishes a GitHub prerelease.
- `bunfig.toml` test preload configuration.
- **Content filters before extraction.** Every archive is inspected with
  `rclone archive list --files-only`; archives that are `empty` (no files),
  `torrent` (≥60% `.torrent`), `website` (≥1 website marker and ≥20% of files
  <100KB), `tiny` (≥60% of files <20KB), or `unreadable` (listing fails) are
  skipped and never extracted. Matching is case-insensitive, sizes use 1024-byte
  KB, and directories are excluded. Skipped archives stay skipped on later runs.
- Archives under `trash_subdir` are ignored while building the queue and when a
  run selects queued rows, preventing re-processing of already-trashed files.
- **`max_archive_size` setting on the Configuration page.** A per-archive size
  limit, entered in MB or GB (stored in bytes, `0` = no limit). Archives
  larger than the limit are ignored while listing. Never queued, not
  stored. And are re-evaluated on every run, so raising the limit takes
  effect immediately. Rows queued before the limit was set are also skipped
  when a run selects its queue.
- After each processed archive the now-empty per-archive temp directory is
  removed (`rclone rmdir`), and the run-level and global `.rclone-extractor-tmp`
  directories are removed at the end of the run, best-effort. Non-empty
  directories (crashes, partial extracts) are left in place.
- **Live per-extraction progress** on the Progress page. The
  `--stats-one-line` output of `rclone archive extract` is parsed as it streams:
  under the overall progress bar a slim "Current extraction" meter shows bytes
  done/total, percent, transfer speed, and rclone's ETA. The once-per-second
  stats lines are filtered out of the archive log; the command line and all
  other output are still logged.
- **Two-step Stop.** **Stop** is now an explicit soft stop: the button flips to
  **Force stop** and a persistent message shows that the current archive will
  finish first (in the controls and in the polling progress panel). Clicking
  **Force stop** kills the in-flight rclone process immediately (SIGKILL of all
  child processes the app tracks); the interrupted archive is reset to `queued`
  instead of being counted as done/failed/skipped, and the run ends in the
  `cancelled` stage.
- **Configurable temporary extraction directory (`tmp_dir`).** A new
  Configuration setting controls where rclone extracts archives before
  promotion. A relative path resolves inside `scan_root` (unchanged default
  `.rclone-extractor-tmp`); absolute paths (`remote:path/to/dir` or
  `/abs/local/path`) are supported for extracts elsewhere. The engine now
  validates the setting up front and refuses to overlap it with the scan root
  or the trash directory.
- **Automatic stale-temp cleanup.** App-owned stale directories (numeric
  run/archive dirs inside `tmp_dir`) are purged at boot, at the start of every
  run, and at the end of a run (old `rmdir` now falls back to `purge` for
  non-empty dirs). Non-app entries are left alone. `dry_run` disables
  destructive cleanup entirely, and a **Purge temp directory** button on the
  Configuration page runs the same sweep on demand.
- **Uniform button feedback.** Every server-action button shows a spinner and
  disabled state while its request is in flight, and server responses raise a
  toast via the `HX-Trigger` response header (`{"appToast":{message,kind}}`).
  Toasts and the loading state are wired up once globally for all pages
  (`src/ui.ts`).
- **Crashed runs are marked as interrupted.** The `runs` table gained an
  `interrupted` flag (migrated automatically on boot, SQLite and PostgreSQL) set
  by crash recovery; the Progress and Logs pages show such runs as
  **Interrupted** instead of *Completed* / *Finished*.

### Fixed
- **Stage section cleanup.** The unreachable `searching` stage (assigned and
  then overwritten before any I/O) was removed; the detail-grid "Stage" row
  (identical to the header badge) was removed; the `error` stage badge is now
  labelled "Error" rather than "Failed" to avoid clashing with the per-archive
  counter; the run-level Rate/ETA rows carry tooltips describing what they
  measure; the redundant running/finished elapsed-time branch in the panel was
  simplified; and interrupted runs restored from the database no longer render
  as "Completed".
- **Runs cancelled while the last archive was being processed ended as
  "Completed".** The stop decision is now taken after the loop, so any run that
  exits because the user asked to stop (soft or forced) is marked `cancelled`.
- **Stop button gave no feedback.** The controls fragment now re-renders for as
  long as a stop is pending (auto-polling), disabling the action and restoring
  **Start** automatically when the run actually exits.
- **Promotion no longer fails on nested destinations.** `rclone move` rejects
  moving a directory into a parent that contains it
  ("can't sync or move files on overlapping remotes"), which is always the
  case here because the extract temp dir lives inside `scan_root`. `promote`
  now passes `--exclude /.rclone-extractor-tmp/**`, excluding the temp dir
  from the destination traversal while still promoting archive contents that
  are themselves named `.rclone-extractor-tmp`.

### Changed
- **Login uses the `APP_PASSWORD` environment variable only.** The stored
  `password` setting was removed from the schema defaults, settings list, and
  import/export flow; a legacy row is deleted on boot. With no `APP_PASSWORD`
  set, login is disabled.
- **The Dashboard is now the Progress page** (`Task progress` heading). The
  internal `/dashboard/fragment` and `/dashboard/controls` endpoints are
  unchanged.
- **Log lines are ordered by insertion id** rather than by `seq`, so live tails
  and downloads stay in the order lines were written. A supporting index was
  added for SQLite and Postgres.
- **Temporary extraction paths include the archive id**
  (`.rclone-extractor-tmp/<runid>/<archiveid>/<stem>`) to prevent collisions
  between archives with the same filename.
- **Queue semantics are explicit.** `queue_max` caps both listing and queue
  selection; `done` paths that reappear are re-queued outside dry-run mode; and
  failed archives are re-queued with a cleared `error_kind` on Start.
- **Configuration page copy is minimal.** Each option now carries a single
  terse, on-point line (description, warning, or example) under its value; the
  long explanatory paragraphs below the form were removed, and the `database_url`
  row was dropped entirely. The active backend type is shown once in the
  `Backend:` header line instead.
- **Archive completion is strict.** A row is marked `done` only when extract,
  promote, cleanup, and trash succeed; cleanup failures are warnings. Cancelled
  runs use the `cancelled` stage, and unfinished runs are closed on boot.
- **Logging is now database-backed.** Log output (run + per-archive) is stored
  in the `log_lines` table instead of on-disk files, so logs persist across
  restarts on ephemeral container filesystems.
- **Database layer restructured** from a single `src/db.ts` into a `src/db/`
  module (`index.ts`, `sqlite.ts`, `postgres.ts`, `schema.ts`) with a small SQL
  dialect layer (`AUTOINCREMENT` → `BIGSERIAL`, `INSERT OR IGNORE` →
  `ON CONFLICT DO NOTHING`, `INSERT OR REPLACE` → `ON CONFLICT … DO UPDATE`,
  `?` → `$n`).
- Engine, rclone wrapper, routes, and data export/import updated to use the
  async store and DB-backed logger.
- CI publishes Docker images tagged `latest` and the CalVer version via
  `docker/metadata-action`, replacing the previous semver tag.

### Fixed
- Archive listing now stops cleanly at the queue limit or on cancel, reports a
  non-zero rclone exit as a listing failure, and surfaces listing stderr as a
  warning instead of silently continuing.
- The Progress panel no longer shows a previous run as indefinitely live: it
  hydrates from the latest run row when the process has no in-memory state.
- Same-named archives extracted in one run can no longer overwrite each other's
  temporary directory.

### Removed
- File-based logging (`LOG_DIR` log files) in favour of the `log_lines` table.
- Stored login password setting (`settings.password`); use `APP_PASSWORD`.
- `src/db.ts` (superseded by the `src/db/` module).
