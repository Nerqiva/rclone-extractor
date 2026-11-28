import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Rclone } from "../src/rclone";

test("early listing stop survives a failed kill", async () => {
  const base = mkdtempSync(join(tmpdir(), "rx-kill-"));
  const bin = join(base, "fake-rclone");
  writeFileSync(bin, '#!/bin/sh\necho "./victim.zip;123"\nexit 0\n');
  chmodSync(bin, 0o755);

  const probe = Bun.spawn(["true"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const proto = Object.getPrototypeOf(probe) as {
    kill: (signal?: string) => void;
  };
  const originalKill = proto.kill;
  proto.kill = () => {
    throw new Error("EACCES: permission denied, kill");
  };

  try {
    const rc = new Rclone(bin, base, {});
    const seen: string[] = [];
    const outcome = await rc.list((rel) => {
      seen.push(rel);
      return false;
    });
    expect(outcome.stopped).toBe(true);
    expect(seen.length).toBe(1);
  } finally {
    proto.kill = originalKill;
  }
});
