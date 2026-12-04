import { test, expect, beforeAll } from "bun:test";
import { configForm } from "../src/views";
import { archive_type_groups, supported_archive_types } from "../src/archive";

let form: string;

beforeAll(async () => {
  await (await import("../src/db")).initDb();
  form = await configForm();
});

test("Behaviour exposes only the Archive listing toggle", () => {
  expect(form).toContain('name="reuse_archive_listing"');
  expect(form).toContain("Archive listing");
  expect(form).not.toContain('name="resume"');
  expect(form).not.toContain('name="auto_skip_known"');
  expect(form).not.toContain('name="listing_retention_days"');
  expect(form).not.toContain("/config/listing-regenerate");
  expect(form).not.toContain("Regenerate listing");
});

test("Archive types defaults to all and leaves grouped details accessible", () => {
  const inputs = [
    ...form.matchAll(/<input type="checkbox" name="archive_types" value="([^"]+)"( checked)?( disabled)?>/g),
  ];
  expect(form).toContain('name="archive_types_all" value="all" checked');
  expect(inputs.length).toBe(supported_archive_types.length);
  expect(new Set(inputs.map((m) => m[1]))).toEqual(new Set(supported_archive_types));
  expect(inputs.every((m) => !m[2] && m[3] === " disabled")).toBe(true);
  for (const group of archive_type_groups) expect(form).toContain(`<legend>${group.label}</legend>`);
  expect(form).toContain('id="archive-type-groups"');
  expect(form).toContain("All types");
  const selection = form.slice(form.indexOf(">Selection<"), form.indexOf(">Processing<"));
  expect(selection).toContain('name="archive_types"');
});
