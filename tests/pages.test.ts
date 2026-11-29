import { test, expect, beforeAll } from "bun:test";
import { configForm } from "../src/views";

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
