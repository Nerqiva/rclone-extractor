# category-rework audit

Verdict: **ISSUES**. Goal restated: rename `trash_dir` to `rclone_extractor_app_dir`,
categorize skipped/failed archives under it with the path relative to
`scanned_root` preserved, add non-blocking `awaiting_review` decisions, require
full rclone-compatible directory paths, keep names lowercase, delete stale code,
add no comments. This audit finds every remaining reference and assigns the
wave-2 slice that owns it. No source, test, README, or CHANGELOG file was edited.

Snapshot caveat: the main checkout is shared and wave 1 is landing while this
audit runs. At read time `src/appdir.ts` was created and `src/archive.ts` had
the old helpers deleted; `src/tmpdir.ts` was mid-edit (it imports `AppDirSpec`
but its `parseTmpDir` still takes `TrashDirSpec` and calls helpers that were
removed from `archive.ts`). Line numbers are from the checkout at that moment;
verify against the head you patch. Owner labels use the four requested values.
`neither` means wave-1-owned or outside every wave-2 fence.

## 1. Old setting, column, and helper references by owner

### engine — `src/engine.ts`, `src/rclone.ts`

| file:line | behavior | needed change |
|---|---|---|
| `src/engine.ts:18,20,27-29,35,37` | imports `isTrashPath`, `escapeLike`, `parseTrashDir`, `trashArchivePath`, `trashDirRel`, `TRASH` from `./archive` (plus other archive helpers) | switch to `./appdir` (`APP_DIR_SETTING_KEY`, `parseAppDir`, `appDirRel`, `isAppDirPath`, `categoryPath`, `categoryForSkip`, `reviewPath`); those names no longer exist in `archive.ts` |
| `src/engine.ts:228-238` | password delete/restore builds `src`/`dest` with `trashArchivePath(trashSpec, r, rc.root)` | use category path + relative-to-`scanned_root` suffix; source archive now sits in a category, not one trash dir |
| `src/engine.ts:245-265` | "Every trash copy is gone" row-drop logic; messages "Already in trash", "Move to trash" | reword for category destinations; keep the confirmed-absence guard |
| `src/engine.ts:415` | `NO_SKIP_PHASES = ["Moving to trash"]` | phase string will change; also read by ui at `src/routes/dashboard.ts:260` — agree on the new label |
| `src/engine.ts:662-732` | `settleArchiveIfInTrash` / `settleTrashMovedArchives`; SQL `r.trash_dir AS run_trash` (708), fallback `getSetting("trash_dir", TRASH)` (715), `parseTrashDir(row.run_trash)` (725), log line "archive already in trash; finalized as done" (1937) | rename the pinned runs column; settle against the recorded category; the contract says a missing source (`source_missing`) is never moved into a category, so recovery must not treat that case as settled-in-trash |
| `src/engine.ts:800` | console log "finalized N archive(s) already in trash as done" | reword |
| `src/engine.ts:906-909,1001,1006,1033` | `trashRaw = cfg["trash_dir"] ?? TRASH`; validate; `INSERT INTO runs(started_at, total, trash_dir)`; `abortWithError("invalid_trash_dir", ...)` | use `APP_DIR_SETTING_KEY`, no default, abort with `app_dir_not_configured` when unset; rename runs insert column and error kind |
| `src/engine.ts:1180,1238,1294,1421-1426` | `trashDirRel`; `isTrashPath(rel, ...)` while listing; `isTrashPath(row.path, ...)` on stored rows; `queueWhere` uses `path <> ? AND path NOT LIKE ? ESCAPE '\'` with `escapeLike(trashDir)` | replace with `appDirRel`/`isAppDirPath` (or full-path SQL exclusion) and exclude **all** category subtrees, not just the top-level dir; escapeLike is no longer exported |
| `src/engine.ts:1734-1744,1770-1780,1840-1848` | skip branches write `status='skipped'` and leave archive in place (inspection skip, password skip, post-extract website/torrent) | map via `categoryForSkip`; move the archive into `<app>/<category>/<rel>`; for partial extraction set `awaiting_review` instead of purging — this is the core "skipped stays in place" behavior to remove |
| `src/engine.ts:1783-1797,1859-1871` | extract/promote failures write `status='failed'`, purge temp | route to `failed_archives/corrupted_archives` or `failed_archives/other`; ISO always auto-fails (no listable count); record counts and review state |
| `src/engine.ts:1873-1878,1910,1929-1955,1974-1981` | skip guard before trash, "file is in trash; a skip cannot put it back", settle-in-trash on user skip, hard-stop re-queue | pending decisions must be applied before `claimNext` (contract), not on skip; settle logic becomes category-aware |
| `src/engine.ts:2047-2050,2108-2111` | `purgeRunTempDir(rc)` at normal end and in `finally` | see section 5 (preserved review data) |
| `src/rclone.ts:9,11,12,13` | imports `trashArchivePath`, `isAbsoluteRemotePath`, `TrashDirSpec` from `./archive` | replace with appdir API; `isAbsoluteRemotePath` was removed from `archive.ts` |
| `src/rclone.ts:665-667` | `fullPath(p)` = `isAbsoluteRemotePath(p) ? p : root/p` — still accepts a relative directory path | use `isFullPath` from `appdir.ts`; reject relative values instead of resolving against root |
| `src/rclone.ts:1147-1193` | `purgeStaleTemp` (`run_<digits>` only) and `purgeStaleResume` (numeric ids keyed by `RESUME_DIR`) | see section 5; sweeps must not remove `awaiting_review` trees |
| `src/rclone.ts:1195-1228` | `trash(rels, trashDir: TrashDirSpec, ...)` emits `moveto root/rel -> trashArchivePath(...)` one volume at a time | generalize to a full destination path from `categoryPath`; keep multivolume "all volumes together" semantics; handle rclone exit 3/4 as `source_missing` |
| `src/rclone.ts:1241,1268-1272,1310` | stale comments "used when trash lives outside the root", "trash, restore from trash", "for trashed archives" | delete stale narration (no comments added) |

### ui — `src/routes/actions.ts`, `src/views.ts`, `src/routes/logsapi.ts`, `src/routes/pages.ts`, `src/errorrows.ts`, `src/archiverows.ts`, `src/passwordrows.ts`, `src/routes/dashboard.ts`

| file:line | behavior | needed change |
|---|---|---|
| `src/routes/actions.ts:23,175,222-240,407,414` | form reads `trash_dir`, falls back to `TRASH`, validates with `parseTrashDir`, writes `setSetting("trash_dir", ...)`; `SETTING_KEYS` contains `trash_dir` | switch key to `rclone_extractor_app_dir`, parse with `parseAppDir`, require a full path, remove the no-default fallback; this key is what `tests/readme.test.ts` collects, so docs must follow |
| `src/routes/actions.ts:231,250` | error text "trash_dir is not a usable path (no `..`, control characters or bare remote names)" and "tmp_dir ... does not overlap the trash dir" | reword to full-path rule and app dir overlap |
| `src/routes/actions.ts:246` | tmp default `{ kind: "relative", value: TMP_DIR }` | remains a relative default — see section 4 |
| `src/routes/actions.ts:520-531,534,649-651` | `purgeAppTempDirs()` calls `loadTmpDirSettings()` with **no** app-dir argument, then `purgeStaleTemp(tmpRootPath(...))` with no keep set; notes say "Temp purge skipped (tmp_dir invalid)" / "tmp_dir is invalid; nothing purged" | wave 1 changed `loadTmpDirSettings` to take an app-dir spec; this caller must pass one, and the purge must not eat preserved review data (section 5) |
| `src/routes/actions.ts:546-551,567,576,580` | narration comment "moved into the trash subdir (never deleted outright)" plus toasts "will move to trash", "no longer in the trash", "Moved to trash." | delete comment; reword to the category destination |
| `src/views.ts:7-8,307-310` | "Trash folder" input `name="trash_dir"` with `TRASH` default and desc "A relative path stays inside the scan root; a remote path such as remote:Trash is used as-is" | rename field/label/desc to the app dir; full path only; no default placeholder |
| `src/views.ts:302-304,244` | `tmp_dir` field desc "Relative paths resolve inside the scan root"; retry help "move or trash" | reword if tmp_dir semantics change; "trash" wording becomes stale |
| `src/routes/logsapi.ts:20-24,281,307-315` | imports `parseTrashDir`, `trashArchivePath`, `TRASH`, `TrashDirSpec`; 500 "trash_dir is invalid"; serves status `deleted` files from `trashArchivePath(trashDir, rel, rc.root)` | switch to appdir; a deleted archive can now live in any category, so resolve its actual category from the row, not one trash dir |
| `src/routes/pages.ts:307` | tooltip "Delete moves the file to the trash folder; Restore returns it to the queue" | reword to category destination; the new awaiting_review accept/reject controls likely belong on this page |
| `src/passwordrows.ts:48-59` | `inTrash = status === "deleted"`; pill "in trash"; aria-label/confirm "move to trash" | reword; confirm modal text is asserted in tests |
| `src/archiverows.ts:43` | `deleted: ["", "in trash"]` status pill | reword |
| `src/errorrows.ts:14,21,27,50` | `APP_LINE` regex includes `skipped (`, `INFO_KINDS`/kind map has `trash: /\smoveto\b/` and `trash: "err"` | retag moveto stages for category moves; keep error-row diagnostics working |
| `src/routes/dashboard.ts:260` | `job.status === "active" && job.phase !== "Moving to trash"` skip-button guard | must match the engine's new phase label exactly (engine owns `src/engine.ts:415,1878`) |

UI tests to update: `tests/buttons-archive.test.ts:76` (`setSetting("trash_dir","trash")`), `:170` (job phase "Moving to trash"), `:285,310,334` (skipped rows), `:339` (asserts the "Move this archive to the trash folder?|Delete" confirm); `tests/buttons-config.test.ts:468-474` ("config Save accepts an rclone remote path as trash_dir", posts `trash_dir=archive:Trash`, asserts stored `trash_dir`) — this one encodes the now-invalid relative/remote trash setting; `tests/passwordtab.test.ts:67,244` (`trash_dir` set), `:91,101` (asserts "in trash"), `:114,127,175` (status `skipped`); `tests/queuetoggle.test.ts:83` ("a skipped archive stays in the queue count") is about counts, not placement, likely keep; `tests/maintenance.test.ts:59,64,105` (`tmp_dir` get/set) only if tmp_dir semantics change.

### docs — `README.md`, `CHANGELOG.md`, `tests/readme.test.ts`

- `README.md:71,267,282,284` — prose lists `trash_dir` as a user setting / mid-run snapshot / crash-recovery pin. Rename all; `rclone_extractor_app_dir` must appear in the `### Settings (Configuration page)` section for the drift guard to pass.
- `README.md:381-382` — settings-table rows for `trash_dir` (default `.Trash`, relative resolves inside `scan_root`, remote used as-is) and `tmp_dir` (default `.Rclone-Extractor-tmp`, relative resolves inside `scan_root`). The trash row must become full-path-only, no default, with the category list and `awaiting_review` documented.
- `README.md:484,487` — command example `trash: rclone moveto <ROOT>/<REL> <TRASH>/<REL>` and `<TRASH>` is `<ROOT>/<trash_dir>` for a relative setting.
- `README.md:529,552,557,573,575` — tmp_dir default and sweep/exclusion prose; relative-path language and "anything else inside tmp_dir is never deleted" need a review-data carve-out.
- `README.md:730` — "Archives whose path lives under `trash_dir` are ignored both while listing and when the run selects queued rows"; must cover all categories.
- `README.md:815` — error-kind list `invalid_trash_dir`; becomes `app_dir_not_configured` plus review error kinds.
- `CHANGELOG.md:12` Unreleased — needs a new entry for the rename, categories, and `awaiting_review`. Historical lines `:88,90,201,296,511,674-680,920,1002,1004,1148,1173,1181` mention old names; per the contract they may stay only where a migration needs them. `:88-90` documents the `trash_subdir` -> `trash_dir` migration and will need a successor entry.
- `tests/readme.test.ts:71-87,112-120` — `collectSettings()` scrapes `setSetting("...")` and `SETTING_KEYS`, then requires each key inside the documented settings section; renaming the form key without this README edit fails here. The guard itself should not need changing.
- `tests/readme.test.ts:122-147` — documented route list must match live routes; new accept/reject/decision routes must be documented.
- `tests/readme.test.ts:149-166` — checks `DEFAULT_TZ` in `src/config.ts` with regex `const\s+DEFAULT_TZ`. **Caution:** `DEFAULT_TZ` is an uppercase app constant; if anyone applies the lowercase rule to it, this guard breaks. `config.ts` is not in a wave-2 fence, so leave it alone or change guard and config together.

### neither — wave-1-owned, config, or out of scope

- `src/archive.ts:3-4,332-418` — old `TRASH`, `TrashDirSpec`, `isAbsoluteRemotePath`, `parseTrashDir`, `trashDirFull`, `trashDirRel`, `trashArchivePath`, `escapeLike`, `isTrashPath` already deleted in the working tree. Wave 1 owns this file; wave 2 must not re-add them.
- `src/appdir.ts:3,61-72,103-110` — new wave-1 file. It introduces uppercase `APP_DIR_SETTING_KEY`, `CATEGORIES`, `SKIP_CATEGORY`, which conflicts with "lowercase app variable names throughout touched code". Report to wave 1; do not edit from wave 2.
- `src/db/schema.ts:40,111` — `trash_dir TEXT` in SQLite and PG schemas (wave 1 persistence).
- `src/db/index.ts:4,35,89,192,310-336` — `TRASH` import and default, `invalid_trash_dir` in comment, and `migrateRunsTrashDir()` renaming `runs.trash_subdir` -> `trash_dir` and settings keys. Needs a new idempotent migration to `rclone_extractor_app_dir` with no default. Old names are legitimate only inside the migration.
- `src/tmpdir.ts:1-5,27-73` — mid-wave-1 edit: imports `appDirFull/appDirRel/isFullPath/AppDirSpec` but still declares `parseTmpDir(..., trashDir: TrashDirSpec)` and calls deleted `isAbsoluteRemotePath`/`trashDirFull`/`trashDirRel`. Wave 1 must finish this before wave 2 compiles.
- `src/tmpsweep.ts:7,15-29` — `loadTmpDirSettings(trashDir?: TrashDirSpec, settings?)` reads `trash_dir` with `TRASH` fallback; wave 1 owns it. Wave 2's `src/routes/actions.ts:524` and engine callers must match its new signature.
- `src/routes/data.ts:245-246` — import maps legacy `trash_subdir` -> `trash_dir`; wave 1 owns this file (persistence fence).
- `src/server.ts:82` — boot warning "invalid tmp_dir setting ...; skipping temp sweep"; no wave-2 owner, but tmp_dir changes may make this message stale.
- `public/app.js`, `public/copy.js`, `public/styles.css`, `.env.example`, `Dockerfile`, `bin/entrypoint.sh`, `.github/` — no `trash_dir`, `.Trash`, or old-name references found. No change needed.
- `.worktrees/*` — other agents' checkouts, excluded from the audit target.

## 2. Tests whose assertions encode "skipped archives stay in place"

These will fail when skipped archives start being moved into categories:
- `tests/postexinspect.test.ts:9,97,111-119` — title "archives stay in place"; asserts no `moveto` for `site.rar`/`tor.rar` while normal.rar is moved; mock keys on `Rclone-Extractor-tmp` at `:48`.
- `tests/groupinspect.test.ts:227-229` — comment "The skipped archive stays in place. It is never promoted or trashed." and `expect(log).not.toMatch(/moveto[^\n]*dump2\.zip/)`; `:232-245` torrent variant.
- `tests/engine-flow.test.ts:111,233-238` — "Archives under the trash subdir are never queued"; "the trash row stays queued and is ignored".
- `tests/trash-settle.test.ts:27` — mock answers `present` for `*/.Trash/*`.
- `tests/multivolume.test.ts:130,142` — "every volume of a set is moved to the trash" and expected `moveto .../scanRoot/.Trash/<rel>`; multivolume destination changes with categories.
- `tests/multivolume-recovery.test.ts:24-26,69,88` — `.Trash` mock gate and "finalizes a set only when every part is in trash".
- `tests/skipflow.test.ts:187-195,212-215` — waits on activity "Moving to trash" and comments "leaving the archive in trash".
- `tests/heartbeat.test.ts:156` — "boot recovery settles an archive already in trash before requeueing it".
- `tests/log.test.ts:77,87` — asserts the exact log line `$ [Moving to trash] rclone moveto in.zip .Trash/in.zip`.
- `tests/claimskip.test.ts:81,90` and `tests/queuetoggle.test.ts:83` — user skip re-queues / stays in queue count; these describe in-flight skip, not the skip-category move, so likely keep but re-check when decisions land.
- Status-only assertions (`tests/archiverows.test.ts:43`, `tests/errorrows.test.ts:74`, `tests/native-log.test.ts:82`, `tests/retry.test.ts:225,236`, `tests/buttons-run.test.ts:224,233`, `tests/download.test.ts:249`) check `status='skipped'` but not placement. Keep unless review state changes the status.

Engine owns the pipeline tests; the phase-string/text assertions couple engine to ui (`src/routes/dashboard.ts:260`).

## 3. Tests that check the README drift guard

`tests/readme.test.ts` is the only drift-guard file: `:89-93` every registered route documented; `:95-97` `/public/*` mount; `:99-102` every env var documented; `:112-120` every user-facing setting documented; `:143-147` no documented route that no longer exists; `:157-166` documented TZ default equals Dockerfile and `config.ts` `DEFAULT_TZ`. The docs slice owns README/CHANGELOG; the guard itself should not change (per the contract), except the `DEFAULT_TZ` caution in section 1.

## 4. Places that still accept a relative directory path

The contract requires local dirs to start with `/` and remote dirs to be `name:path`; relative values like `.Trash` are invalid:
- `src/archive.ts:347-359` `parseTrashDir` returned `{kind:"relative"}` for relative input — already deleted by wave 1; replacement `src/appdir.ts:18-39 parseAppDir` enforces full paths.
- `src/appdir.ts:9-16 isFullPath` is the new gate; `src/rclone.ts:665-667 fullPath()` still resolves relative paths against `this.root` and must switch to it.
- `src/tmpdir.ts:27-73 parseTmpDir` still returns `{kind:"relative"}` at `:73` and `:14-16` declares the relative variant; `TMP_DIR = ".Rclone-Extractor-tmp"` at `:3` is a relative default. Wave 1 owns this decision; the contract only fixes the **app** dir as full-path, so confirm whether tmp_dir stays relative.
- `src/tmpsweep.ts:25-28` falls back to relative `TMP_DIR`; `src/routes/actions.ts:246` does the same.
- `src/views.ts:304` "Relative paths resolve inside the scan root" (tmp_dir) and `:310` "A relative path stays inside the scan root" (trash_dir).
- `src/routes/actions.ts:231,250` validation messages describe relative-path acceptance.
- `README.md:381,382,487,529,552,557` describe relative resolution for both dirs.
- `src/engine.ts:1180,1238,1294,1421-1426` rely on `trashDirRel` producing a root-relative prefix for listing/queue exclusion; with a full-path app dir this must become a full-path or `appDirRel` check.
- Tests encoding relative acceptance: `tests/archive.test.ts:32-36,44-45,56-65` (now stale after wave 1 deleted the helpers), `tests/tmpdir.test.ts:22-98` (many relative cases), `tests/buttons-config.test.ts:468-474` (saves a remote trash path), `tests/extraflags.test.ts:170-171,222-223` and `tests/multivolume.test.ts:142` (relative `.Trash` in mocks).

`limbo` appears nowhere in the checkout (brief and todos aside).

## 5. Code that would delete preserved `awaiting_review` extraction data

Contract: `awaiting_review` keeps the source archive in place and the extracted tree at `app/awaiting_review/<run_id>/<archive_id>/<stem>`; the worker never waits; the run-end temp sweep must not delete it while a decision is pending (`src/appdir.ts:86-93 reviewPath`). Candidates:
- `src/engine.ts:1645-1661 purgeTmp(archiveTmpDir)` — called from every terminal branch (`password` 1773, `extract failed` 1783, `postSkip` 1841, `promote failed` 1861, `done` 1872, skip request 1929, archive error 1957, hard stop 1981). If the preserved tree is the extraction output, any of these can purge it before review is recorded. The new flow must move/copy into `reviewPath` before `purgeTmp`, or skip `purgeTmp` when review state is `awaiting_review`.
- `src/engine.ts:966-996 purgeRunTempDir()` and its calls at `:2050` and `:2111` — purges `<tmpRoot>/run_<runId>` at normal end and in the `finally` of an aborted run. If review data is left in the run tree instead of moved to the app dir, this deletes it. This is the literal "run-end temp sweep" in the contract.
- `src/engine.ts:1099-1115 purgeStaleTemp(tmpRoot, liveRunIds())` — at run start purges every `run_<digits>` not attached to a live run; a preserved tree in that layout is deleted on the next boot.
- `src/engine.ts:1120-1141 purgeStaleResume(tmpRoot, keep)` — keep set is `status IN ('extracting','queued','failed') AND updated_at >= cutoff`; an archive with review state `awaiting_review` but status `failed` is kept only while fresh, and is purged after `RESUME_TTL_MS` (24h). Review state must be added to the keep rule.
- `src/rclone.ts:1152-1173 purgeStaleTemp` and `:1179-1193 purgeStaleResume` — implement the two sweeps above; they only recognize `run_<digits>` and numeric resume dirs, so they need an app-dir/review-aware exclusion.
- `src/routes/actions.ts:520-531 purgeAppTempDirs()` — user-triggered purge calls `purgeStaleTemp(tmpRootPath(...))` with no keep set; also depends on the changed `loadTmpDirSettings` signature.
- `src/engine.ts:1840-1848` post-extract website/torrent branch purges the extracted tree on skip; under the new category map those go to `website_dumps`/`torrent_dumps`, so the tree must be moved, not just purged.

## 6. Uppercase names and stale comments

Feature-specific uppercase names to remove/replace in touched code: `TRASH` (`src/archive.ts:4` already deleted; still imported at `src/engine.ts:35`, `src/routes/actions.ts:23`, `src/routes/logsapi.ts:22`, `src/views.ts:8`, `src/tmpsweep.ts:7`, `src/db/index.ts:4`); test-local `TRASH` (`tests/tmpdir.test.ts:18`, `tests/engine-flow.test.ts:16`) and helper `TD` (`tests/archive.test.ts:30`, `tests/tmpdir.test.ts:19`); `TMP_DIR` / `TMP_RUN_DIR_RE` / `RESUME_DIR` / `RESUME_TTL_MS` (`src/tmpdir.ts:3,6,9,12`) if the lowercase rule is applied literally; `APP_DIR_SETTING_KEY` / `CATEGORIES` / `SKIP_CATEGORY` in wave-1 `src/appdir.ts:3,61,103` (report, do not edit).
Other uppercase constants in wave-2 files (`src/engine.ts:415,480,490,511,598,608`; `src/rclone.ts:256,950`; `src/routes/actions.ts:29,157,538,539`; `src/ui.ts:9,44,52,78,86,141`; `src/routes/logsapi.ts:365`; `src/errorrows.ts:14,27`; `src/archiverows.ts:29`; `src/runs.ts:3`; `src/routes/dashboard.ts:417`) and `DEFAULT_TZ` in `config.ts:39` are unrelated to the rename. The parent should decide how broadly "lowercase app variable names throughout touched code" applies; `tests/readme.test.ts:161` hard-depends on `DEFAULT_TZ`.

Stale narration comments to delete (not replace) in touched files: `src/engine.ts:94,245-246,413,655-661,694-697,714,906-907,1001,1095,1098,1236-1237,1413-1414,1641-1643,1664-1680,1728-1730,1805-1812,1826-1827,1873-1875,1927-1928,1974-1980,2047-2048,2108-2109`; `src/rclone.ts:665,1147-1151,1175-1178,1195-1198,1230-1235,1241,1268-1272`; `src/tmpdir.ts:5,8,11,15-16,22-26,35,51-53,58-59,76,82,89,110,115,124-130`; `src/routes/actions.ts:407,546-551`; `src/routes/logsapi.ts:281`; `tests/postexinspect.test.ts:6-11,111-112`; `tests/groupinspect.test.ts:227`; `tests/engine-flow.test.ts:111,238`. No new comments should be added.

## 7. Cross-slice couplings worth flagging

1. Engine and ui must agree on the moved-to-destination phase string (`src/engine.ts:415,1878` vs `src/routes/dashboard.ts:260`) and on log-line prefixes used by `src/errorrows.ts:14,21,50` and `tests/log.test.ts:77`.
2. `src/routes/actions.ts:524` and `src/engine.ts:910-912` call `loadTmpDirSettings`, whose signature wave 1 is changing (`src/tmpsweep.ts:15-29`). Both wave-2 callers must pass the app-dir spec.
3. Renaming the form key in `src/routes/actions.ts:157,175,414` changes what `tests/readme.test.ts:75-87` collects; docs must add `rclone_extractor_app_dir` in the same wave or the drift guard fails.
4. `rclone_extractor_app_dir` is created by migration in wave 1 (`src/db/schema.ts`, `src/db/index.ts`); wave-2 code that reads `runs.rclone_extractor_app_dir` cannot be tested until that migration lands.
5. The new review accept/reject routes (contract section "Decision `accept`" / "`reject`") will be registered by ui and will trip `tests/readme.test.ts:143-147` until README documents them.
