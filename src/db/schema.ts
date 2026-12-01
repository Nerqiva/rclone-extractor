export const sqlite_schema = `
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archives(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL,
  status TEXT NOT NULL,
  error_kind TEXT,
  retry BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_run_id INTEGER,
  parts TEXT NOT NULL DEFAULT '[]',
  review_state TEXT NOT NULL DEFAULT '',
  review_decision TEXT,
  review_decided_at TEXT,
  files_total INTEGER NOT NULL DEFAULT 0,
  files_extracted INTEGER NOT NULL DEFAULT 0,
  files_failed INTEGER NOT NULL DEFAULT 0,
  review_data_path TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS scan_listing(
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  captured_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archive_listings(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_root TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  next_index INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archive_listing_items(
  archive_id TEXT PRIMARY KEY,
  listing_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  interrupted INTEGER NOT NULL DEFAULT 0,
  interrupted_reason TEXT,
  outcome TEXT NOT NULL DEFAULT '',
  error_kind TEXT,
  last_archive TEXT,
  last_command TEXT,
  last_touch_at TEXT,
  rclone_extractor_app_dir TEXT
);

CREATE TABLE IF NOT EXISTS log_lines(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  ref_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ts TEXT NOT NULL,
  level TEXT,
  line TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions(
  id TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_log_lines_scope_id
  ON log_lines(scope, ref_id, kind, id);

CREATE INDEX IF NOT EXISTS idx_archives_error
  ON archives(error_kind, updated_at DESC)
  WHERE error_kind IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_archives_last_run ON archives(last_run_id);

CREATE INDEX IF NOT EXISTS idx_archives_status ON archives(status);

CREATE INDEX IF NOT EXISTS idx_listing_items_listing
  ON archive_listing_items(listing_id, path);

CREATE INDEX IF NOT EXISTS idx_listing_items_path ON archive_listing_items(path);

CREATE INDEX IF NOT EXISTS idx_listings_updated ON archive_listings(updated_at);
`;

export const pg_schema = `
CREATE TABLE IF NOT EXISTS settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archives(
  id BIGSERIAL PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  size BIGINT NOT NULL,
  status TEXT NOT NULL,
  error_kind TEXT,
  retry BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_run_id BIGINT,
  parts TEXT NOT NULL DEFAULT '[]',
  review_state TEXT NOT NULL DEFAULT '',
  review_decision TEXT,
  review_decided_at TEXT,
  files_total INTEGER NOT NULL DEFAULT 0,
  files_extracted INTEGER NOT NULL DEFAULT 0,
  files_failed INTEGER NOT NULL DEFAULT 0,
  review_data_path TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS scan_listing(
  path TEXT PRIMARY KEY,
  size BIGINT NOT NULL,
  captured_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archive_listings(
  id BIGSERIAL PRIMARY KEY,
  scan_root TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  next_index INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archive_listing_items(
  archive_id TEXT PRIMARY KEY,
  listing_id BIGINT NOT NULL,
  path TEXT NOT NULL,
  size BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs(
  id BIGSERIAL PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  total INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  interrupted INTEGER NOT NULL DEFAULT 0,
  interrupted_reason TEXT,
  outcome TEXT NOT NULL DEFAULT '',
  error_kind TEXT,
  last_archive TEXT,
  last_command TEXT,
  last_touch_at TEXT,
  rclone_extractor_app_dir TEXT
);

CREATE TABLE IF NOT EXISTS log_lines(
  id BIGSERIAL PRIMARY KEY,
  scope TEXT NOT NULL,
  ref_id BIGINT NOT NULL,
  kind TEXT NOT NULL,
  ts TEXT NOT NULL,
  level TEXT,
  line TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions(
  id TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_log_lines_scope_id
  ON log_lines(scope, ref_id, kind, id);

CREATE INDEX IF NOT EXISTS idx_archives_error
  ON archives(error_kind, updated_at DESC)
  WHERE error_kind IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_archives_last_run ON archives(last_run_id);

CREATE INDEX IF NOT EXISTS idx_archives_status ON archives(status);

CREATE INDEX IF NOT EXISTS idx_listing_items_listing
  ON archive_listing_items(listing_id, path);

CREATE INDEX IF NOT EXISTS idx_listing_items_path ON archive_listing_items(path);

CREATE INDEX IF NOT EXISTS idx_listings_updated ON archive_listings(updated_at);
`;

export function splitSchemaStatements(sql: string): string[] {
  return sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function isTolerantSchemaStatement(stmt: string): boolean {
  return /^\s*CREATE\s+(UNIQUE\s+)?INDEX/i.test(stmt);
}

export const critical_tables = [
  "settings",
  "archives",
  "runs",
  "log_lines",
  "sessions",
] as const;

export function schemaStmtPreview(stmt: string): string {
  const oneLine = stmt.replace(/\s+/g, " ").trim();
  return oneLine.length > 100 ? `${oneLine.slice(0, 100)}…` : oneLine;
}

export function toPgPlaceholders(sql: string): string {
  let n = 0;
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          out += sql[++i];
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "?") {
      out += `$${++n}`;
      continue;
    }
    out += ch;
  }
  return out;
}

export function toPgInsert(sql: string): string {
  const s = sql.trim();
  const ignore = /^INSERT\s+OR\s+IGNORE\s+/i;
  const replace = /^INSERT\s+OR\s+REPLACE\s+/i;
  if (ignore.test(s)) {
    return s.replace(ignore, "INSERT ").replace(/;?\s*$/, "") +
      " ON CONFLICT DO NOTHING";
  }
  if (replace.test(s)) {
    const body = s.replace(replace, "INSERT ").replace(/;?\s*$/, "");
    const conflict = /\bINTO\s+(\w+)\s*\(\s*([^)]+?)\s*\)/i.exec(body);
    const table = conflict?.[1]?.toLowerCase();
    if (table === "settings") {
      return `${body} ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
    }
    if (table === "archives") {
      return `${body} ON CONFLICT(path) DO UPDATE SET size=excluded.size, status=excluded.status, error_kind=excluded.error_kind, updated_at=excluded.updated_at, review_state=excluded.review_state, review_decision=excluded.review_decision, review_decided_at=excluded.review_decided_at, files_total=excluded.files_total, files_extracted=excluded.files_extracted, files_failed=excluded.files_failed, review_data_path=excluded.review_data_path`;
    }
    if (table === "runs") {
      return `${body} ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at, finished_at=excluded.finished_at, total=excluded.total, done=excluded.done, failed=excluded.failed, skipped=excluded.skipped, interrupted=excluded.interrupted, interrupted_reason=excluded.interrupted_reason, outcome=excluded.outcome, error_kind=excluded.error_kind, last_archive=excluded.last_archive, last_command=excluded.last_command, rclone_extractor_app_dir=excluded.rclone_extractor_app_dir`;
    }
    return `${body} ON CONFLICT DO NOTHING`;
  }
  return s;
}
