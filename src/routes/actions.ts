import { Hono, type Context } from "hono";
import { store, setSetting, getSetting, allSettings } from "../db";
import {
  engineState,
  runEngine,
  stopEngine,
  forceStopEngine,
  setConcurrency,
  requestSkipArchive,
  setQueuedSkip,
  performPasswordMove,
  queuePasswordMove,
  performRevert,
  queueRevert,
  type RevertResult,
  parseConcurrency,
  max_concurrency,
  clampConcurrency,
  parseCooldownSeconds,
  parseInspectionDelayMinutes,
  applyPendingReviewDecisions,
} from "../engine";
import { esc, toastTriggerHeaders } from "../ui";
import { normalizeRcloneConf } from "../rcloneconf";
import { Rclone, configuredRemoteNames, pendingRcloneConfNotice, syncConfWorkingCopy } from "../rclone";
import { parseTmpDir, tmpRootPath, tmp_dir, extracted_data_dir } from "../tmpdir";
import { loadTmpDirSettings } from "../tmpsweep";
import { app_dir_setting_key, parseAppDir, type AppDirSpec } from "../appdir";
import { requestReviewDecision } from "../db";
import { setArchiveStatus } from "../listing";
import { archive_types_all, supported_archive_types } from "../archive";
import { insertLogLines } from "../log";
import { readPasswordRows, renderPasswordList } from "../passwordrows";
import { controlsFragment, configForm, queueSkipButton } from "../views";
import { progressPanel } from "./dashboard";
import { reviewSections } from "./pages";
import { extra_flag_fields, validateExtraFlags } from "../extraflags";
import { validateRunPaths } from "../pathvalidation";

const max_conf_bytes = 5 * 1024 * 1024;

/**
 * Parse an MB/GB size field into bytes. "0" (or an empty field, stored by the
 * caller) means "no limit". Returns null when the value is unusable.
 */
function parseSizeInput(raw: string, unit: string): number | null {
  const n = Number(raw);
  const multiplier = unit === "GB" ? 1024 ** 3 : 1024 ** 2;
  const bytes = Math.round(n * multiplier);
  if (!Number.isFinite(n) || n < 0 || !Number.isSafeInteger(bytes)) {
    return null;
  }
  return bytes;
}

export const actions = new Hono();

let startClaimed = false;

async function startRun(c: Context) {
  if (!engineState.running && !engineState.starting && !startClaimed) {
    startClaimed = true;
    try {
      const [settings, remotes] = await Promise.all([allSettings(), configuredRemoteNames()]);
      const pathProblems = validateRunPaths(settings, remotes);
      if (pathProblems.length) {
        const message = pathProblems.map((problem) => problem.message).join(" ");
        return c.html(controlsFragment(), 200, toastTriggerHeaders(message, "err"));
      }
      await setSetting("cancel", "0");
      // Settle the rclone.conf working copy up front so a read-only DATA_DIR
      // reports a read-only DATA_DIR in a toast on this response.
      try {
        await Rclone.fromSettings();
      } catch (e) {
        console.warn("rclone conf pre-sync failed:", String(e));
      }
      const confNotice = pendingRcloneConfNotice();
      // runEngine never rejects (it handles errors internally); log defensively.
      // It marks `starting` synchronously, so this response is not the idle
      // Start form; the controls poll swaps in running controls once ready.
      void runEngine().catch((e) => console.error("engine crashed:", String(e)));
      if (confNotice) return c.html(controlsFragment(), 200, toastTriggerHeaders(confNotice, "err"));
      return c.html(controlsFragment(), 200, toastTriggerHeaders("Task started."));
    } finally {
      // runEngine has already set `starting` by this point; the flag only
      // covers the async preflight gap before that call.
      startClaimed = false;
    }
  }
  return c.html(controlsFragment(), 200, toastTriggerHeaders("A task is already running.", "err"));
}

actions.post("/run/start", (c) => startRun(c));

actions.post("/run/stop", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const mode = form ? String(form.get("mode") ?? "soft") : "soft";
  if (!engineState.running && !engineState.starting) {
    return c.html(controlsFragment());
  }
  if (mode === "hard") {
    forceStopEngine();
    return c.html(
      controlsFragment(),
      200,
      toastTriggerHeaders("Stopping immediately. Current archive aborted."),
    );
  }
  stopEngine();
  return c.html(
    controlsFragment(),
    200,
    toastTriggerHeaders("Stop requested. The current archive will finish first."),
  );
});

actions.post("/run/skip", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const target = form ? String(form.get("target") ?? "") : "";
  const idRaw = form?.get("id");
  const id = idRaw === null || idRaw === undefined ? undefined : Number(idRaw);
  const archiveId = Number.isInteger(id) && (id as number) > 0 ? (id as number) : undefined;
  const ok = target === "archive" && requestSkipArchive(archiveId);
  if (!ok) {
    // The card lives in the progress panel; a failed skip must not swap a
    // controls fragment into #dashboard-panel.
    return c.html(
      await progressPanel(),
      200,
      toastTriggerHeaders("Nothing to skip right now.", "err"),
    );
  }
  return c.html(
    await progressPanel(),
    200,
    toastTriggerHeaders("Archive skipped. It stays queued for the next run."),
  );
});

actions.post("/run/queue-toggle", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const raw = form?.get("id");
  const id = raw === null || raw === undefined ? NaN : Number(raw);
  const skip = String(form?.get("skip") ?? "") === "1";
  const job = Number.isInteger(id) && id > 0 ? engineState.jobs.get(id) : undefined;
  if (!job || job.status !== "queued" || !setQueuedSkip(id, skip)) {
    return c.html(
      queueSkipButton(Number.isInteger(id) ? id : 0, "", false),
      200,
      toastTriggerHeaders("That archive is no longer in the queue.", "err"),
    );
  }
  return c.html(
    queueSkipButton(id, job.rel, job.queueSkipped),
    200,
    toastTriggerHeaders(
      skip ? "Archive skipped for this run." : "Archive added back to the queue.",
    ),
  );
});

const setting_keys = [
  "scan_root",
  "lsf_extra_flags",
  "rclonex_extract_extra_flags",
  "move_extra_flags",
  "moveto_extra_flags",
  "cat_extra_flags",
  "lsl_extra_flags",
  "lsjson_extra_flags",
  "purge_extra_flags",
  "rclone_conf",
  "queue_max",
  "concurrency",
  "retry_cooldown_seconds",
  "inspection_delay_minutes",
  "max_archive_size",
  "sort_by",
  "sort_dir",
  app_dir_setting_key,
  "tmp_dir",
];

actions.post("/config", async (c) => {
  const form = await c.req.formData();

  // Flag names cross a boundary here: check each non-empty field against the
  // installed binary before anything is written. A missing/unreadable help
  // output warns but never blocks configuration.
  const flagProblems: string[] = [];
  const flagWarnings: string[] = [];
  for (const field of extra_flag_fields) {
    const raw = form.get(field.key);
    if (raw === null) continue;
    const check = await validateExtraFlags(field, String(raw).trim());
    if (!check.ok) flagProblems.push(`${field.key}: ${check.unknown.join(", ")}`);
    else if (check.warning) flagWarnings.push(check.warning);
  }
  if (flagProblems.length) {
    const msg = `Unknown rclone flag(s): ${flagProblems.join("; ")}`;
    return c.html(
      await configForm(`<p class="note err">${esc(msg)}</p>`),
      200,
      toastTriggerHeaders(msg, "err"),
    );
  }

  const confFile = form.get("rclone_conf_file");
  const confField = form.get("rclone_conf");
  let normalizedConf: string | null = null;
  if (confFile instanceof File && confFile.size > max_conf_bytes) {
    return c.html(
      await configForm(`<p class="note err">rclone.conf is too large</p>`),
      200,
      toastTriggerHeaders("rclone.conf is too large", "err"),
    );
  }
  const source =
    confFile instanceof File && confFile.size > 0
      ? await confFile.text()
      : confField === null
        ? ""
        : String(confField);
  let candidateConf = source.trim() ? normalizeRcloneConf(source) : null;
  if (candidateConf && !candidateConf.ok) {
    return c.html(
      await configForm(`<p class="note err">rclone_conf: ${esc(candidateConf.error)}</p>`),
      200,
      toastTriggerHeaders(`rclone_conf: ${candidateConf.error}`, "err"),
    );
  }
  const scanRootNew = form.get("scan_root") !== null
    ? String(form.get("scan_root"))
    : ((await getSetting("scan_root", "")) ?? "");
  let appDirSpec: AppDirSpec | null = null;
  let storedAppDir: string | undefined;
  const appDirRaw = form.get(app_dir_setting_key);
  if (appDirRaw !== null) {
    const raw = String(appDirRaw).trim();
    if (raw === "") {
      storedAppDir = "";
    } else {
      const parsed = parseAppDir(raw);
      if (!parsed) {
        return c.html(
          await configForm(
            `<p class="note err">${esc(app_dir_setting_key)} must be a full path: /local/path or remote:path.</p>`,
          ),
          200,
          toastTriggerHeaders("app directory must be a full path", "err"),
        );
      }
      appDirSpec = parsed;
      storedAppDir = parsed.value;
    }
  }
  const effectiveAppDir =
    appDirRaw === null
      ? parseAppDir((await getSetting(app_dir_setting_key, "")) ?? "")
      : appDirSpec;
  const tmpRaw = form.get("tmp_dir") === null ? undefined : String(form.get("tmp_dir") ?? "").trim();
  const effectiveSettings = await allSettings();
  const pathsToValidate = {
    ...effectiveSettings,
    scan_root: scanRootNew,
    [app_dir_setting_key]: appDirRaw === null
      ? effectiveSettings[app_dir_setting_key] ?? ""
      : storedAppDir ?? "",
    tmp_dir: tmpRaw === undefined
      ? effectiveSettings.tmp_dir ?? tmp_dir
      : (tmpRaw || tmp_dir),
  };
  const remoteText = candidateConf?.ok
    ? candidateConf.text
    : undefined;
  const pathProblems = validateRunPaths(
    pathsToValidate,
    await configuredRemoteNames(remoteText),
  );
  if (pathProblems.length) {
    const message = pathProblems.map((problem) => problem.message).join(" ");
    return c.html(
      await configForm(`<p class="note err">${esc(message)}</p>`),
      200,
      toastTriggerHeaders(message, "err"),
    );
  }

  const allTypesSelected = form.get("archive_types_all") === archive_types_all;
  const submittedTypes = new Set(form.getAll("archive_types").map(String));
  const selectedArchiveTypes = allTypesSelected
    ? archive_types_all
    : supported_archive_types.filter((t) => submittedTypes.has(t));
  if (!allTypesSelected && selectedArchiveTypes.length === 0) {
    const msg = "Select at least one archive type.";
    return c.html(
      await configForm(`<p class="note err">${esc(msg)}</p>`),
      200,
      toastTriggerHeaders(msg, "err"),
    );
  }
  let storedTmpDir: string | undefined;
  if (tmpRaw !== undefined) {
    const spec = tmpRaw
      ? parseTmpDir(tmpRaw, scanRootNew, effectiveAppDir)
      : { kind: "relative" as const, value: tmp_dir };
    if (!spec) {
      return c.html(
        await configForm(
          `<p class="note err">tmp_dir is not a usable location (check for &quot;..&quot;, empty segments, or that it does not overlap the app directory).</p>`,
        ),
        200,
        toastTriggerHeaders("tmp_dir is not usable", "err"),
      );
    }
    storedTmpDir = spec.value;
  }
  let minArchiveSizeStored: string | undefined;
  const minSizeRaw =
    form.get("min_archive_size") === null
      ? undefined
      : String(form.get("min_archive_size") ?? "").trim();
  if (minSizeRaw !== undefined) {
    if (minSizeRaw === "") {
      minArchiveSizeStored = "0";
    } else {
      const minBytes = parseSizeInput(
        minSizeRaw,
        String(form.get("min_archive_size_unit") ?? "MB"),
      );
      if (minBytes === null) {
        return c.html(
          await configForm(
            `<p class="note err">min_archive_size must be a non-negative number (0 disables the limit).</p>`,
          ),
          200,
          toastTriggerHeaders("min_archive_size is invalid", "err"),
        );
      }
      minArchiveSizeStored = String(minBytes);
    }
  }
  let maxArchiveSizeStored: string | undefined;
  const maxSizeRaw =
    form.get("max_archive_size") === null
      ? undefined
      : String(form.get("max_archive_size") ?? "").trim();
  if (maxSizeRaw !== undefined) {
    if (maxSizeRaw === "") {
      maxArchiveSizeStored = "0";
    } else {
      const maxBytes = parseSizeInput(
        maxSizeRaw,
        String(form.get("max_archive_size_unit") ?? "MB"),
      );
      if (maxBytes === null) {
        return c.html(
          await configForm(
            `<p class="note err">max_archive_size must be a non-negative number (0 disables the limit).</p>`,
          ),
          200,
          toastTriggerHeaders("max_archive_size is invalid", "err"),
        );
      }
      maxArchiveSizeStored = String(maxBytes);
    }
  }
  // Extraction concurrency is bounded at the boundary; an invalid value is
  // rejected instead of silently clamped to something the user did not ask for.
  let concurrencyStored: string | undefined;
  const concurrencyRaw =
    form.get("concurrency") === null
      ? undefined
      : String(form.get("concurrency") ?? "").trim();
  if (concurrencyRaw !== undefined) {
    const parsed = parseConcurrency(concurrencyRaw);
    if (parsed === null) {
      return c.html(
        await configForm(
          `<p class="note err">concurrency must be a whole number between 1 and ${max_concurrency}.</p>`,
        ),
        200,
        toastTriggerHeaders("concurrency is invalid", "err"),
      );
    }
    concurrencyStored = String(parsed);
  }
  // Cooldown before retrying a failed command. Bounded whole seconds: an
  // invalid value is rejected instead of turning into a runaway wait.
  let cooldownStored: string | undefined;
  const cooldownRaw =
    form.get("retry_cooldown_seconds") === null
      ? undefined
      : String(form.get("retry_cooldown_seconds") ?? "").trim();
  if (cooldownRaw !== undefined) {
    const parsed = parseCooldownSeconds(cooldownRaw);
    if (parsed === null) {
      return c.html(
        await configForm(
          `<p class="note err">retry_cooldown_seconds must be a whole number of seconds between 0 and 86400.</p>`,
        ),
        200,
        toastTriggerHeaders("retry_cooldown_seconds is invalid", "err"),
      );
    }
    cooldownStored = String(parsed);
  }
  // Minutes before the in-flight temp-tree check. 0 disables that check but
  // leaves the post-extraction inspection in place.
  let inspectionDelayStored: string | undefined;
  const inspectionDelayRaw =
    form.get("inspection_delay_minutes") === null
      ? undefined
      : String(form.get("inspection_delay_minutes") ?? "").trim();
  if (inspectionDelayRaw !== undefined) {
    const minutes = parseInspectionDelayMinutes(inspectionDelayRaw);
    if (minutes === null) {
      return c.html(
        await configForm(
          `<p class="note err">inspection_delay_minutes must be a whole number of minutes between 0 and 1440.</p>`,
        ),
        200,
        toastTriggerHeaders("inspection_delay_minutes is invalid", "err"),
      );
    }
    inspectionDelayStored = String(minutes);
  }
  // RcloneX extraction flags. Passwords are write-only here: leaving the
  // field blank keeps the stored one; clearing happens via the Clear button.
  const passwordRaw = form.get("rclonex_archive_password");
  let rclonexPasswordStored: string | undefined;
  if (passwordRaw !== null) {
    const pw = String(passwordRaw);
    if (pw.length > 4096) {
      return c.html(
        await configForm(
          `<p class="note err">rclonex_archive_password is too long (max 4096 characters).</p>`,
        ),
        200,
        toastTriggerHeaders("rclonex_archive_password is invalid", "err"),
      );
    }
    if (pw !== "") rclonexPasswordStored = pw; // blank: keep the stored one
  }
  // RcloneX archive buffer (sliding window, bytes; 0 = keep rclonex's
  // own default).
  const bufferSizeRaw =
    form.get("rclonex_archive_buffer_size") === null
      ? undefined
      : String(form.get("rclonex_archive_buffer_size") ?? "").trim();
  let rclonexBufferSizeStored: string | undefined;
  if (bufferSizeRaw !== undefined) {
    if (bufferSizeRaw === "") {
      rclonexBufferSizeStored = "0";
    } else {
      const bytes = parseSizeInput(
        bufferSizeRaw,
        String(form.get("rclonex_archive_buffer_size_unit") ?? "MB"),
      );
      if (bytes === null) {
        return c.html(
          await configForm(
            `<p class="note err">rclonex_archive_buffer_size must be a non-negative number (0 keeps rclonex's default).</p>`,
          ),
          200,
          toastTriggerHeaders("rclonex_archive_buffer_size is invalid", "err"),
        );
      }
      rclonexBufferSizeStored = String(bytes);
    }
  }
  if (candidateConf?.ok) normalizedConf = candidateConf.base64;

  for (const key of setting_keys) {
    if (key === "rclone_conf") continue;
    if (key === "tmp_dir") continue;
    if (key === app_dir_setting_key) continue;
    if (key === "max_archive_size") continue;
    if (key === "concurrency") continue; // stored normalized below
    if (key === "retry_cooldown_seconds") continue; // stored normalized below
    const value = form.get(key);
    if (value !== null) await setSetting(key, String(value));
  }
  if (storedAppDir !== undefined) await setSetting(app_dir_setting_key, storedAppDir);
  if (storedTmpDir !== undefined) await setSetting("tmp_dir", storedTmpDir);
  if (maxArchiveSizeStored !== undefined) {
    await setSetting("max_archive_size", maxArchiveSizeStored);
  }
  if (minArchiveSizeStored !== undefined) {
    await setSetting("min_archive_size", minArchiveSizeStored);
  }
  await setSetting("archive_types", JSON.stringify(selectedArchiveTypes));
  if (concurrencyStored !== undefined) {
    await setSetting("concurrency", concurrencyStored);
    // Apply the new concurrency immediately if a run is in progress
    if (engineState.running) {
      setConcurrency(clampConcurrency(concurrencyStored));
    }
  }
  if (cooldownStored !== undefined) {
    await setSetting("retry_cooldown_seconds", cooldownStored);
  }
  if (inspectionDelayStored !== undefined) {
    await setSetting("inspection_delay_minutes", inspectionDelayStored);
  }
  await setSetting(
    "rclonex_archive_password_enabled",
    form.get("rclonex_archive_password_enabled") !== null ? "1" : "0",
  );
  if (rclonexPasswordStored !== undefined) {
    await setSetting("rclonex_archive_password", rclonexPasswordStored);
  }
  if (rclonexBufferSizeStored !== undefined) {
    await setSetting("rclonex_archive_buffer_size", rclonexBufferSizeStored);
  }
  if (normalizedConf !== null) {
    await setSetting("rclone_conf", normalizedConf);
    // Keep the working copy in sync right away so a read-only DATA_DIR is
    // reported (and toasted) on this response, not on the next run. The
    // running task (if any) is pinned to its own snapshot; this sync only
    // affects on-demand rclone calls and the next run.
    try {
      await syncConfWorkingCopy();
    } catch (e) {
      console.warn("rclone conf sync failed:", String(e));
    }
  }
  await setSetting(
    "reuse_archive_listing",
    form.get("reuse_archive_listing") !== null ? "1" : "0",
  );
  const confNotice = pendingRcloneConfNotice();
  const savedNote = engineState.running
    ? "Saved. Changes apply from the current run."
    : "Saved.";
  const warningNote = flagWarnings.length
    ? `<p class="note warn-line">${esc(flagWarnings.join(" "))}</p>`
    : "";
  if (confNotice) {
    return c.html(
      await configForm(`${warningNote}<p class="note warn-line">${esc(confNotice)}</p>`),
      200,
      toastTriggerHeaders(confNotice, "err"),
    );
  }
  return c.html(
    await configForm(`${warningNote}<p class="note" id="config-saved-note" tabindex="-1">${esc(savedNote)}</p>`),
    200,
    toastTriggerHeaders(engineState.running ? "Settings saved. Changes apply from the next run." : "Settings saved."),
  );
});

actions.post("/config/rclone-clear", async (c) => {
  await setSetting("rclone_conf", "");
  // Never delete the file at RCLONE_CONF_PATH (or its /tmp fallback): it may
  // be the user's mounted rclone.conf. A stored conf is overwritten on the
  // next save.
  return c.html(
    await configForm(`<p class="note">rclone.conf cleared.</p>`),
    200,
    toastTriggerHeaders("Stored rclone.conf cleared."),
  );
});

actions.post("/config/rclonex-clear", async (c) => {
  await setSetting("rclonex_archive_password", "");
  await setSetting("rclonex_archive_password_enabled", "0");
  return c.html(
    await configForm(`<p class="note">Archive password cleared.</p>`),
    200,
    toastTriggerHeaders("Archive password cleared."),
  );
});

/** Reset AUTOINCREMENT/serial sequences so ids restart at 1. */
async function resetSequences(tables: string[]): Promise<void> {
  for (const table of tables) {
    try {
      if (store.backend() === "postgres") {
        await store.run(
          `SELECT setval(pg_get_serial_sequence('${table}', 'id'), 1, false)`,
        );
      } else {
        await store.run("DELETE FROM sqlite_sequence WHERE name = ?", [table]);
      }
    } catch (e) {
      console.warn(`could not reset ${table} sequence:`, String(e));
    }
  }
}

/** Purge retained extraction data during the explicit clear-all action. */
async function purgeAppTempDirs(): Promise<
  | { ok: true; purged: number; failed: number }
  | { ok: false }
> {
  const appDir = parseAppDir((await getSetting(app_dir_setting_key, "")) ?? "");
  const tmp = await loadTmpDirSettings(appDir ?? undefined);
  if (!tmp.spec) return { ok: false };
  const rc = await Rclone.fromSettings();
  const path = `${tmpRootPath(tmp.scanRoot, tmp.spec)}/${extracted_data_dir}`;
  const res = await rc.purge(path);
  return { ok: true, purged: res.code === 0 ? 1 : 0, failed: res.code === 0 ? 0 : 1 };
}

function tempPurgeNote(p: Awaited<ReturnType<typeof purgeAppTempDirs>>): string {
  if (!p.ok) return " Temp purge skipped (tmp_dir invalid).";
  return ` Purged ${p.purged} stale temp dir(s)${p.failed ? ` (${p.failed} failed)` : ""}.`;
}

const running_guard = `<p class="note err">Task is running. Stop it first.</p>`;
const running_guard_headers = toastTriggerHeaders("Stop the task first.", "err");

async function passwordListResponse(c: Context, toast: string, toastKind: "ok" | "err" = "ok"): Promise<Response> {
  const rows = await readPasswordRows();
  return c.html(renderPasswordList(rows), 200, toastTriggerHeaders(toast, toastKind));
}

async function movePasswordArchive(
  c: Context,
  direction: "delete" | "restore",
): Promise<Response> {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return passwordListResponse(c, "Not found.", "err");
  }
  if (engineState.running) {
    if (!queuePasswordMove(direction, id)) {
      return passwordListResponse(c, "A move for this archive is already queued.", "err");
    }
    return passwordListResponse(
      c,
      direction === "delete"
        ? "Queued. The archive will move to protected_archives when the current archive finishes."
        : "Queued. The archive will be restored when the current archive finishes.",
    );
  }
  const result = await performPasswordMove(direction, id);
  if (result.kind === "rejected") {
    return passwordListResponse(c, result.message, result.level);
  }
  if (result.kind === "dropped") {
    return passwordListResponse(c, "The file is no longer in its category; the entry was removed.");
  }
  return passwordListResponse(
    c,
    result.direction === "delete" ? "Moved to protected_archives." : "Restored. Queued for the next run.",
  );
}

actions.post("/archives/:id/delete", (c) => movePasswordArchive(c, "delete"));
actions.post("/archives/:id/restore", (c) => movePasswordArchive(c, "restore"));
async function logRevertRejection(id: number, message: string): Promise<void> {
  await insertLogLines(
    { scope: "run", refId: engineState.runId, kind: "errors" },
    [`revert id=${id} rejected: ${message}`],
  ).catch(() => {});
}

function revertResponse(c: Context, message: string, kind: "ok" | "err" = "ok"): Response {
  return c.html("", 200, toastTriggerHeaders(message, kind));
}

async function safePerformRevert(id: number): Promise<RevertResult> {
  try {
    return await performRevert(id);
  } catch (e) {
    return { kind: "rejected", message: `Revert failed: ${String(e)}`, level: "err" };
  }
}

/** Move a failed archive back to its original location (rclone moveto). */
async function revertArchive(c: Context): Promise<Response> {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return revertResponse(c, "Not found.", "err");
  if (engineState.running) {
    if (!queueRevert(id)) return revertResponse(c, "A revert for this archive is already queued.", "err");
    return revertResponse(c, "Queued. The archive will move back when the current archive finishes.");
  }
  const result = await safePerformRevert(id);
  if (result.kind === "rejected") {
    await logRevertRejection(id, result.message);
    return revertResponse(c, result.message, result.level);
  }
  return revertResponse(c, "Reverted. Queued to be re-scanned from its original location.");
}

actions.post("/archives/:id/revert", (c) => revertArchive(c));

/** Bulk Revert all failed archives back to their original locations. */
actions.post("/run/revert-all", async (c) => {
  let rows: { id: number }[];
  try {
    rows = await store.query<{ id: number }>(
      "SELECT id FROM archives WHERE status='failed' ORDER BY updated_at DESC",
    );
  } catch {
    return revertResponse(c, "Could not read failed archives.", "err");
  }
  if (rows.length === 0) return revertResponse(c, "No failed archives to revert.", "err");
  let reverted = 0;
  let rejected = 0;
  for (const row of rows) {
    const id = Number(row.id);
    if (engineState.running) {
      if (queueRevert(id)) reverted++;
      else rejected++;
      continue;
    }
    const result = await safePerformRevert(id);
    if (result.kind === "reverted") reverted++;
    else {
      rejected++;
      await logRevertRejection(id, result.message);
    }
  }
  const message = engineState.running
    ? `${reverted} archive(s) queued for revert${rejected ? `, ${rejected} rejected` : ""}.`
    : `${reverted} archive(s) reverted${rejected ? `, ${rejected} rejected` : ""}.`;
  return revertResponse(c, message, reverted ? "ok" : "err");
});


async function reviewDecisionResponse(
  c: Context,
  decision: "accept" | "reject",
): Promise<Response> {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) {
    return c.html(await reviewSections(0), 200, toastTriggerHeaders("Not found.", "err"));
  }
  const row = await store.get1<{ last_run_id: number | null }>(
    "SELECT last_run_id FROM archives WHERE id = ?",
    [id],
  );
  if (!row) {
    return c.html(await reviewSections(0), 200, toastTriggerHeaders("Not found.", "err"));
  }
  const runId = Number(row.last_run_id ?? 0);
  if (!(await requestReviewDecision(id, decision))) {
    return c.html(
      await reviewSections(runId),
      200,
      toastTriggerHeaders("This archive is no longer awaiting a decision.", "err"),
    );
  }
  if (!engineState.running) await applyPendingReviewDecisions();
  return c.html(
    await reviewSections(runId),
    200,
    toastTriggerHeaders(
      decision === "accept"
        ? "Accepted. Extracted files are kept and the archive moved to partial extraction."
        : "Rejected. Extracted files were removed and the archive moved to failed archives.",
    ),
  );
}

actions.post("/awaiting-review/:id/accept", (c) => reviewDecisionResponse(c, "accept"));
actions.post("/awaiting-review/:id/reject", (c) => reviewDecisionResponse(c, "reject"));

// Shared wipe behind "Clear Everything": deletes logs, runs and archives,
// resets the sequences, and purges stale temp dirs. Configuration settings
// are not touched. Returns the purge note.
async function wipeEverything(): Promise<string> {
  await store.run("DELETE FROM log_lines");
  await store.run("DELETE FROM runs");
  await store.run("DELETE FROM archives");
  await store.run("DELETE FROM archive_listing_items");
  await store.run("DELETE FROM archive_listings");
  await store.run("DELETE FROM scan_listing");
  await resetSequences(["archives", "runs", "log_lines", "archive_listings"]);
  await setSetting("last_run_id", "0");
  try {
    return tempPurgeNote(await purgeAppTempDirs());
  } catch (e) {
    return ` Temp purge failed: ${String(e)}`;
  }
}

actions.post("/maintenance/all", async (c) => {
  if (engineState.running) {
    return c.html(running_guard, 200, running_guard_headers);
  }
  const purgeNote = await wipeEverything();
  return c.html(
    `<p class="note">Cleared everything except configuration settings. Queue, history, logs, errors, caches and extracted temp data.${esc(purgeNote)} Next run starts from #1.</p>`,
    200,
    toastTriggerHeaders("Cleared everything."),
  );
});
