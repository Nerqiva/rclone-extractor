import { engineState, max_concurrency } from "./engine";
import { store, allSettings } from "./db";
import { esc, info } from "./ui";
import { formatBytes } from "./format";
import { encryptionEnabled } from "./crypto";
import { APP_PASSWORD, RCLONE_CONF } from "./config";
import { tmp_dir } from "./tmpdir";
import { app_dir_setting_key } from "./appdir";
import { extra_flag_fields } from "./extraflags";
import {
  archive_type_groups,
  archive_types_all,
  parseSelectedArchiveTypes,
  supported_archive_types,
} from "./archive";

function queueToggleButton(): string {
  const queued = [...engineState.jobs.values()].filter((j) => j.status === "queued").length;
  return `<button class="btn small ghost" type="button" data-queue-toggle data-queue-count="${queued}" aria-expanded="false" aria-controls="queuePanel">Show Queue (${queued})</button>`;
}

export function queueSkipButton(id: number, rel: string, skipped: boolean): string {
  const target = `queue-skip-${id}`;
  const label = skipped ? "Add" : "Skip";
  return `<button id="${target}" class="btn small ghost queue-skip" type="button" hx-post="/run/queue-toggle" hx-vals='{"id":"${id}","skip":"${skipped ? "0" : "1"}"}' hx-target="#${target}" hx-swap="outerHTML" aria-label="${label} ${esc(rel)} for this run">${label}</button>`;
}

export function controlsFragment(): string {
  const running = engineState.running;
  if (engineState.starting) {
    return `<div id="controls" class="btn-row controls-row" hx-get="/dashboard/controls" hx-trigger="every 1s" hx-swap="morphdom" data-engine-state="starting">
    <span class="controls-note muted"><span class="spinner" aria-hidden="true"></span>Starting…</span>
    ${queueToggleButton()}
  </div>`;
  }
  if (!running) {
    return `<div id="controls" class="controls-idle" data-engine-state="idle">
    <form class="controls-start" hx-post="/run/start" hx-target="#controls" hx-swap="outerHTML">
      <div class="btn-row">
        <button class="btn primary" type="submit"><span class="spinner" aria-hidden="true"></span>Start</button>
        ${queueToggleButton()}
      </div>
    </form>
  </div>`;
  }
  if (engineState.forceStop) {
    return `<div id="controls" class="btn-row controls-row" hx-get="/dashboard/controls" hx-trigger="every 1s" hx-swap="morphdom" data-engine-state="running">
    <span class="controls-note warn-line stop-note">Stopping immediately. In-flight archives were aborted…</span>
    ${queueToggleButton()}
    <button class="btn danger solid is-loading btn-stop" disabled><span class="spinner" aria-hidden="true"></span>Stopping…</button>
  </div>`;
  }
  const workers =
    engineState.concurrency > 1
      ? `<span class="pill">${engineState.activeIds.size}/${engineState.concurrency} workers</span> `
      : "";
  const note = engineState.stopRequested
    ? `<span class="controls-note warn-line stop-note">Stop requested. Finishing in-flight archives…</span>`
    : `<span class="controls-note muted">${workers}run in progress…</span>`;
  return `<div id="controls" class="btn-row controls-row" hx-get="/dashboard/controls" hx-trigger="every 1s" hx-swap="morphdom" data-engine-state="running">
    ${note}
    ${queueToggleButton()}
    <button class="btn danger btn-stop" data-modal-open="stop-modal">Stop</button>${info(
      "Soft stop. In-flight archives finish, then the run stops. Hard stop. All in-flight archives are aborted immediately.",
      "Stop",
    )}
  </div>`;
}

function settingRow(
  label: string,
  value: string,
  editor: string,
  opts: { unset?: boolean; key?: string; desc?: string } = {},
): string {
  return `<div class="setting">
    <div class="setting-head">
      <div class="setting-info">
        <span class="setting-label">${esc(label)}${opts.key ? ` <code class="setting-key">${esc(opts.key)}</code>` : ""}${opts.desc ? ` ${info(opts.desc, label)}` : ""}</span>
        <span class="setting-value${opts.unset ? " unset" : ""}">${esc(value)}</span>
      </div>
      <button type="button" class="btn small" data-edit aria-label="Edit ${esc(label)}">Edit</button>
    </div>
    <div class="setting-editor">
      ${editor}
      <div class="btn-row">
        <button class="btn primary" type="submit"><span class="spinner" aria-hidden="true"></span>Save</button>
        <button class="btn" type="button" data-cancel>Cancel</button>
      </div>
    </div>
  </div>`;
}

function toggleRow(
  name: string,
  label: string,
  checked: boolean,
  desc: string,
): string {
  return `<label class="setting setting-toggle">
    <span class="toggle-control"><input type="checkbox" name="${esc(name)}"${checked ? " checked" : ""}><span class="toggle-track" aria-hidden="true"></span></span>
    <span class="setting-label">${esc(label)} <code class="setting-key">${esc(name)}</code> ${info(desc, label)}</span>
  </label>`;
}

function archiveTypesRow(raw: string | null): string {
  const picked = parseSelectedArchiveTypes(raw);
  const allSelected = picked.size === supported_archive_types.length;
  const groups = archive_type_groups.map((group, index) => {
    const items = group.types.map((type) => {
      const selected = picked.has(type);
      return `<label class="check archive-type"><input type="checkbox" name="archive_types" value="${esc(type)}"${selected && !allSelected ? " checked" : ""}${allSelected ? " disabled" : ""}> <code>${esc(type)}</code></label>`;
    }).join("");
    return `<fieldset class="archive-type-group"><legend>${esc(group.label)}</legend><div class="archive-type-list">${items}</div></fieldset>`;
  }).join("");
  return `<div class="setting archive-types">
    <div class="setting-head">
      <div class="setting-info">
        <span class="setting-label">Archive types <code class="setting-key">archive_types</code> ${info("Choose all supported archive types or select specific file suffixes.", "Archive types")}</span>
        <span class="setting-value">${allSelected ? "All types" : `${picked.size} of ${supported_archive_types.length} selected`}</span>
      </div>
    </div>
    <label class="check archive-types-all"><input type="checkbox" name="archive_types_all" value="${esc(archive_types_all)}"${allSelected ? " checked" : ""} aria-controls="archive-type-groups"> All types</label>
    <div id="archive-type-groups" class="archive-type-groups" aria-label="Archive types by format">${groups}</div>
  </div>`;
}

function section(title: string, body: string): string {
  return `<section class="card config-section"><h2 class="section-title" style="margin-top:0">${esc(title)}</h2>${body}</section>`;
}

function formatSizeLimit(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "no limit";
  return formatBytes(bytes);
}

function splitSizeLimit(bytes: number): { value: string; unit: "MB" | "GB" } {
  if (bytes >= 1024 ** 3 && bytes % 1024 ** 3 === 0) {
    return { value: String(bytes / 1024 ** 3), unit: "GB" };
  }
  return { value: String(Number((bytes / 1024 ** 2).toFixed(2))), unit: "MB" };
}

export async function configForm(note = ""): Promise<string> {
  const s = await allSettings();
  const sel = (v: string, o: string) => (v === o ? " selected" : "");
  const backend = store.backend();
  const enc = encryptionEnabled();
  const pwWorks = APP_PASSWORD ? "set" : "not set";

  const storedConf = s.rclone_conf ?? "";
  const effectiveConf = storedConf || RCLONE_CONF;
  const confLabel = !effectiveConf
    ? "not set"
    : storedConf
      ? "set"
      : "from RCLONE_CONF env";
  const maxSizeRaw = Number(s.max_archive_size ?? "0");
  const maxSizeBytes =
    Number.isFinite(maxSizeRaw) && maxSizeRaw > 0 ? Math.floor(maxSizeRaw) : 0;
  const maxSizeSplit = splitSizeLimit(maxSizeBytes);
  const minSizeRaw = Number(s.min_archive_size ?? "0");
  const minSizeBytes =
    Number.isFinite(minSizeRaw) && minSizeRaw > 0 ? Math.floor(minSizeRaw) : 0;
  const minSizeSplit = splitSizeLimit(minSizeBytes);
  const bufferRaw = Number(s.rclonex_archive_buffer_size ?? "16777216");
  const bufferBytes =
    Number.isFinite(bufferRaw) && bufferRaw > 0 ? Math.floor(bufferRaw) : 0;
  const bufferSplit = splitSizeLimit(bufferBytes || 16777216);
  const bufferOff = bufferBytes <= 0;
  const maxSizeTooHigh = maxSizeBytes > 0 && minSizeBytes > 0 && maxSizeBytes < minSizeBytes;
  // The settings form stays editable while a task is running; everything on
  // it is a database row consumed once at the next run's start (or pinned
  // into a per-run rclone.conf snapshot). Destructive maintenance buttons
  // elsewhere on the page keep their disabled state.
  const running = engineState.running;
  return `<form id="config-form" hx-post="/config" hx-encoding="multipart/form-data" hx-target="#config-form" hx-swap="outerHTML">
  ${note}
  ${running ? `<p class="muted">Task running. Changes apply from the next run. The run in progress is not affected.</p>` : ""}
  <p class="muted">
    Backend: <strong>${esc(backend)}</strong>
    &middot; Encryption: <strong>${enc ? "on" : "off"}</strong>
    <span class="pill ${pwWorks === "not set" ? "err" : "ok"}">APP_PASSWORD ${esc(pwWorks)}</span>
  </p>
  <fieldset class="bare-fieldset">
  ${maxSizeTooHigh ? `<p class="note warn-line">Largest archive is smaller than Smallest archive. Every archive is excluded.</p>` : ""}
  ${section(
    "Connection",
    settingRow(
      "Scan root",
      s.scan_root || "not set",
      `<label class="field"><input type="text" name="scan_root" value="${esc(s.scan_root ?? "")}" placeholder="remote:path or /local/path" aria-label="Scan root"></label>`,
      {
        unset: !s.scan_root,
        key: "scan_root",
        desc: "rclone remote or local path to scan, e.g. s3:bucket/archives or /data/in.",
      },
    ) +
    settingRow(
      "rclone.conf",
      confLabel,
      `<label class="field"><input type="file" name="rclone_conf_file" accept=".conf,text/plain" aria-label="rclone.conf"></label>
    <button type="button" class="btn small" hx-post="/config/rclone-clear" hx-target="#config-form" hx-swap="outerHTML" data-confirm="Clear stored rclone.conf?|Clear"><span class="spinner" aria-hidden="true"></span>Clear stored config</button>`,
      {
        unset: !effectiveConf,
        key: "rclone_conf",
        desc: "Stored config, written before each run. Used when RCLONE_CONF is not set.",
      },
    ),
  )}
  ${section(
    "Extra flags",
    extra_flag_fields.map((field) =>
      settingRow(
        field.label,
        s[field.key] || "none",
        `<label class="field"><input type="text" name="${esc(field.key)}" value="${esc(s[field.key] ?? "")}" placeholder="--flag value" aria-label="${esc(field.label)}"></label>`,
        { key: field.key, desc: field.desc },
      ),
    ).join(""),
  )}
  ${section(
    "Selection",
    archiveTypesRow(s.archive_types ?? null) +
    settingRow(
      "Queue limit",
      s.queue_max ?? "500",
      `<label class="field"><input type="number" name="queue_max" min="1" value="${esc(s.queue_max ?? "500")}" aria-label="Queue limit"></label>`,
      { key: "queue_max", desc: "Maximum number of archives queued per run." },
    ) +
    settingRow(
      "Smallest archive",
      formatSizeLimit(minSizeBytes),
      `<label class="field"><div class="field-inline">
        <input type="number" name="min_archive_size" min="0" step="any" value="${esc(minSizeSplit.value)}" placeholder="0" aria-label="Smallest archive">
        <select name="min_archive_size_unit" aria-label="Smallest archive unit">
          <option value="MB"${minSizeSplit.unit === "MB" ? " selected" : ""}>MB</option>
          <option value="GB"${minSizeSplit.unit === "GB" ? " selected" : ""}>GB</option>
        </select>
      </div></label>`,
      {
        unset: minSizeBytes <= 0,
        key: "min_archive_size",
        desc: "Skip archives smaller than this. 0 disables the limit.",
      },
    ) +
    settingRow(
      "Largest archive",
      formatSizeLimit(maxSizeBytes),
      `<label class="field"><div class="field-inline">
        <input type="number" name="max_archive_size" min="0" step="any" value="${esc(maxSizeSplit.value)}" placeholder="0" aria-label="Largest archive">
        <select name="max_archive_size_unit" aria-label="Largest archive unit">
          <option value="MB"${maxSizeSplit.unit === "MB" ? " selected" : ""}>MB</option>
          <option value="GB"${maxSizeSplit.unit === "GB" ? " selected" : ""}>GB</option>
        </select>
      </div></label>`,
      {
        unset: maxSizeBytes <= 0,
        key: "max_archive_size",
        desc: "Skip archives larger than this. 0 disables the limit.",
      },
    ) +
    settingRow(
      "Sort by",
      s.sort_by ?? "path",
      `<label class="field"><select name="sort_by" aria-label="Sort by">
        <option value="path"${sel(s.sort_by ?? "path", "path")}>path</option>
        <option value="size"${sel(s.sort_by ?? "path", "size")}>size</option>
      </select></label>`,
      { key: "sort_by", desc: "Process archives in path or size order." },
    ) +
    settingRow(
      "Sort direction",
      s.sort_dir ?? "asc",
      `<label class="field"><select name="sort_dir" aria-label="Sort direction">
        <option value="asc"${sel(s.sort_dir ?? "asc", "asc")}>ascending</option>
        <option value="desc"${sel(s.sort_dir ?? "asc", "desc")}>descending</option>
      </select></label>`,
      { key: "sort_dir", desc: "Ascending or descending." },
    ),
  )}
  ${section(
    "Processing",
    settingRow(
      "Concurrency",
      s.concurrency ?? "1",
      `<label class="field"><input type="number" name="concurrency" min="1" max="${max_concurrency}" step="1" value="${esc(s.concurrency ?? "1")}" aria-label="Concurrency"></label>`,
      {
        key: "concurrency",
        desc: `Archives processed at the same time (1 to ${max_concurrency}). The scan and queue stay serial. Applies from the current run.`,
      },
    ) +
    settingRow(
      "Retry cooldown",
      `${s.retry_cooldown_seconds ?? "60"} s`,
      `<label class="field"><input type="number" name="retry_cooldown_seconds" min="0" max="86400" step="1" value="${esc(s.retry_cooldown_seconds ?? "60")}" aria-label="Retry cooldown"></label>`,
      {
        key: "retry_cooldown_seconds",
        desc: "Wait before retrying a failed extract or move. Each retry doubles the wait (default 60s).",
      },
    ) +
    settingRow(
      "Inspection delay",
      (s.inspection_delay_minutes ?? "10") === "0"
        ? "in-flight check disabled"
        : `${s.inspection_delay_minutes ?? "10"} min`,
      `<label class="field"><input type="number" name="inspection_delay_minutes" min="0" max="1440" step="1" value="${esc(s.inspection_delay_minutes ?? "10")}" aria-label="Inspection delay"></label>`,
      {
        key: "inspection_delay_minutes",
        desc: "Minutes after extraction starts before checking the temp tree. A matching dump is auto-skipped; 0 disables this in-flight check only. The post-extraction inspection always runs.",
      },
    ) +
    toggleRow("reuse_archive_listing", "Archive listing", (s.reuse_archive_listing ?? "1") === "1", "On: reuse the listing stored for this scan root. Off: build a fresh listing at the next run."),
  )}
  ${section(
    "Extract",
    settingRow(
      "Extract to",
      s.tmp_dir || tmp_dir,
      `<label class="field"><input type="text" name="tmp_dir" value="${esc(s.tmp_dir ?? "")}" placeholder="${tmp_dir}" aria-label="Extract to"></label>`,
      { key: "tmp_dir", desc: "Where archives are unpacked. Relative paths resolve inside the scan root." },
    ) +
    settingRow(
      "App directory",
      s[app_dir_setting_key] || "not set",
      `<label class="field"><input type="text" name="${app_dir_setting_key}" value="${esc(s[app_dir_setting_key] ?? "")}" placeholder="/local/path or remote:path" aria-label="App directory"></label>`,
      { key: app_dir_setting_key, desc: "Full path for categorized archives: /local/path or remote:path. Each archive keeps its path relative to the scan root under its category." },
    ),
  )}
  ${section(
    "RcloneX",
    `<div class="setting setting-toggle setting-compound">
      <label class="toggle-control" for="rclonex-pw"><input type="checkbox" name="rclonex_archive_password_enabled" id="rclonex-pw"${s.rclonex_archive_password_enabled === "1" ? " checked" : ""}><span class="toggle-track" aria-hidden="true"></span></label>
      <span class="setting-label"><label for="rclonex-pw">Archive password <code class="setting-key">rclonex_archive_password</code> ${info("Password for encrypted RAR/7Z archives. Blank keeps the stored one.", "rclonex_archive_password")}</label></span>
      <span class="field-inline">
        <input class="check-input" type="password" name="rclonex_archive_password" placeholder="${s.rclonex_archive_password ? "leave blank to keep stored" : "not set"}" autocomplete="new-password" aria-label="Archive password">
        <button type="button" class="btn small" hx-post="/config/rclonex-clear" hx-target="#config-form" hx-swap="outerHTML" data-confirm="Clear stored archive password?|Clear password"><span class="spinner" aria-hidden="true"></span>Clear</button>
      </span>
    </div>` +
    settingRow(
      "Archive buffer",
      bufferOff ? "rclonex default" : formatSizeLimit(bufferBytes),
      `<label class="field"><div class="field-inline">
        <input type="number" name="rclonex_archive_buffer_size" min="0" step="any" value="${esc(bufferOff ? "0" : bufferSplit.value)}" placeholder="0" aria-label="Archive buffer">
        <select name="rclonex_archive_buffer_size_unit" aria-label="Archive buffer unit">
          <option value="MB"${bufferSplit.unit === "MB" ? " selected" : ""}>MB</option>
          <option value="GB"${bufferSplit.unit === "GB" ? " selected" : ""}>GB</option>
        </select>
      </div></label>`,
      {
        unset: bufferOff,
        key: "rclonex_archive_buffer_size",
        desc: "Ranged read cache for remote archives, in bytes. Smaller values cut peak memory for TAR, store ZIP, ISO, CAB, CPIO and AR. 0 fetches only the requested span and retains nothing between reads, which can slow ZIP. Native 7z and RAR memory comes from the archive dictionary, not this flag. Budget the dictionary size plus 35 to 45 MiB. The 7-Zip 26.06 engine works with a 64 MiB dictionary on memory-limited systems, 128 MiB for a balance, and 512 MiB only when about 550 MiB of decompression RAM is available.",
      },
    ),
  )}
  <div class="btn-row">
    <button class="btn primary" type="submit"><span class="spinner" aria-hidden="true"></span>Save</button>
  </div>
  </fieldset>
</form>`;
}
