import { test, expect } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Documentation drift guard.
 *
 * Asserts that every route, environment variable, and user-facing setting is mentioned in README.md:
 *   - every HTTP route registered by the app
 *   - every environment variable read by config.ts
 *   - every user-facing setting exposed by the config form
 *
 * This catches the common drift where code gains a route, env var, or setting
 * but the documented lists are not updated.
 */
const ROOT = join(import.meta.dir, "..");
const readme = readFileSync(join(ROOT, "README.md"), "utf8");

async function collectRoutes(): Promise<{ method: string; path: string }[]> {
  const modules = await Promise.all([
    import("../src/routes/auth"),
    import("../src/routes/pages"),
    import("../src/routes/dashboard"),
    import("../src/routes/actions"),
    import("../src/routes/logsapi"),
    import("../src/routes/data"),
  ]);
  const out: { method: string; path: string }[] = [];
  for (const mod of modules) {
    for (const value of Object.values(mod)) {
      const maybeRouter = value as { routes?: { method: string; path: string }[] };
      if (maybeRouter && Array.isArray(maybeRouter.routes)) {
        for (const r of maybeRouter.routes) {
          if (r.method === "ALL") continue; // middleware mounts
          out.push({ method: r.method, path: r.path });
        }
      }
    }
  }
  out.push({ method: "GET", path: "/healthz" }); // defined directly in server.ts
  return out;
}

function collectEnvVars(): string[] {
  const config = readFileSync(join(ROOT, "src/config.ts"), "utf8");
  const names = new Set<string>();
  for (const m of config.matchAll(/process\.env\.(\w+)/g)) names.add(m[1]);
  return [...names];
}

// Settings the app writes for its own bookkeeping, not choices on the
// Configuration page.
const INTERNAL_KEYS = new Set([
  "cancel",
  "last_run_id",
  "scan_cache_key",
  "scan_cache_state",
  "scan_listing_ready",
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

function collectSettings(): string[] {
  const keys = new Set<string>();
  for (const file of sourceFiles(join(ROOT, "src"))) {
    const code = readFileSync(file, "utf8");
    for (const m of code.matchAll(/setSetting\(\s*"(\w+)"/g)) keys.add(m[1]);
  }
  // SETTING_KEYS are written through a loop, so the call site is dynamic.
  const actions = readFileSync(join(ROOT, "src/routes/actions.ts"), "utf8");
  const block = /const SETTING_KEYS\s*=\s*\[([^\]]+)\]/.exec(actions)?.[1] ?? "";
  for (const m of block.matchAll(/"(\w+)"/g)) keys.add(m[1]);
  // Secrets injected from the environment also live in the settings table.
  const db = readFileSync(join(ROOT, "src/db/index.ts"), "utf8");
  const secrets = /SECRET_KEYS\s*=\s*new Set\(\[([^\]]+)\]\)/.exec(db)?.[1] ?? "";
  for (const m of secrets.matchAll(/"(\w+)"/g)) keys.add(m[1]);
  for (const key of INTERNAL_KEYS) keys.delete(key);
  return [...keys];
}

test("every registered route is documented in README.md", async () => {
  const routes = await collectRoutes();
  const missing = routes.filter((r) => !readme.includes(r.path));
  expect(missing.map((r) => `${r.method} ${r.path}`)).toEqual([]);
});

test("README documents the injected /public/* static mount", () => {
  expect(readme.includes("/public/*")).toBe(true);
});

test("every environment variable is documented in README.md", () => {
  const missing = collectEnvVars().filter((v) => !readme.includes(v));
  expect(missing).toEqual([]);
});

function documentedSection(heading: string): string {
  const start = readme.indexOf(heading);
  if (start < 0) return "";
  const rest = readme.slice(start + heading.length);
  const next = rest.search(/\n#{2,3} /);
  return next < 0 ? rest : rest.slice(0, next);
}

test("every user-facing setting is documented in README.md", () => {
  // database_url is a secret injected from the environment, documented with
  // the backup format rather than as a Configuration-page field.
  const documented =
    documentedSection("### Settings (Configuration page)") +
    documentedSection("## Backup & restore");
  const missing = collectSettings().filter((s) => !documented.includes(s));
  expect(missing).toEqual([]);
});

/** Paths listed in the README's "### HTTP routes" fenced code block. */
function documentedRouteBlock(): string {
  const after = readme.split("### HTTP routes")[1] ?? "";
  const fence = after.split("```");
  return fence[1] ?? "";
}

function documentedRoutePaths(): string[] {
  const block = documentedRouteBlock();
  const paths = new Set<string>();
  for (const m of block.matchAll(/\/[A-Za-z0-9_:*/-]+/g)) paths.add(m[0]);
  return [...paths];
}

async function liveRoutePaths(): Promise<Set<string>> {
  const routes = await collectRoutes();
  const paths = new Set(routes.map((r) => r.path));
  paths.add("/public/*"); // injected static mount from server.ts
  return paths;
}

test("README documents no routes that no longer exist", async () => {
  const live = await liveRoutePaths();
  const stale = documentedRoutePaths().filter((p) => !live.has(p));
  expect(stale).toEqual([]);
});

function documentedTzDefault(): string | null {
  const row = documentedSection("### Environment variables")
    .split("\n")
    .find((line) => /^\|\s*`TZ`\s*\|/.test(line));
  const cell = row?.split("|")[2]?.trim() ?? null;
  return cell?.replace(/^`|`$/g, "") ?? null;
}

test("the documented TZ default matches the Dockerfile ENV and config DEFAULT_TZ", () => {
  const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");
  const config = readFileSync(join(ROOT, "src/config.ts"), "utf8");
  const dockerTz = /\bTZ=([^\s#]+)/.exec(dockerfile)?.[1] ?? "";
  const configTz = /const\s+DEFAULT_TZ\s*=\s*"([^"]+)"/.exec(config)?.[1] ?? "";

  expect(dockerTz).toBeTruthy();
  expect(configTz).toBeTruthy();
  expect(dockerTz).toBe(configTz);
  expect(documentedTzDefault()).toBe(configTz);
});

