import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");

function jobBlock(name: string): string {
  const lines = ci.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start < 0) throw new Error(`missing job: ${name}`);
  const end = lines.findIndex(
    (line, i) => i > start && /^  [A-Za-z_][\w-]*:$/.test(line),
  );
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

function stepBlock(job: string, match: string): string {
  const lines = job.split("\n");
  const start = lines.findIndex((line) => line.includes(match));
  if (start < 0) throw new Error(`missing step: ${match}`);
  const end = lines.findIndex(
    (line, i) => i > start && /^\s{6}- (name|uses):/.test(line),
  );
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

test("build checkout fetches tags so alpha image versions cannot collide", () => {
  const checkout = stepBlock(jobBlock("build"), "uses: actions/checkout@");
  expect(checkout).toMatch(/fetch-depth:\s*["']?0["']?\s*$/m);
  expect(checkout).toMatch(/fetch-tags:\s*true\b/);
});

test("the image version step still handles tag pushes", () => {
  const version = stepBlock(jobBlock("build"), "name: Resolve image version");
  expect(version).toContain("GITHUB_REF_TYPE");
  expect(version).toContain('= "tag"');
  expect(version).toContain("GITHUB_REF_NAME#v");
  expect(version).toContain("git tag -l");
  expect(version).toContain("version=${DATE}.${NEXT}-alpha");
});
