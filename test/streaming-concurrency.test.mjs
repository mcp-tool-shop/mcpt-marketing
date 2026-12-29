import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapWithConcurrency, streamHashFile } from "../marketing/scripts/_paths.mjs";

describe("_paths.mjs — streaming SHA-256 and bounded concurrency", () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  });

  it("streamHashFile matches crypto SHA-256 and exact byte length across multi-chunk payloads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcpt-stream-hash-"));
    dirs.push(dir);
    const file = join(dir, "payload.bin");
    const payload = Buffer.alloc(200 * 1024, 0x5a);
    payload.write("marketir-stream-test", 0, "utf8");
    writeFileSync(file, payload);

    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const actual = await streamHashFile(file);
    assert.equal(actual.sha256, expectedSha);
    assert.equal(actual.bytes, payload.length);
  });

  it("mapWithConcurrency caps active workers and preserves input order", async () => {
    let active = 0;
    let peak = 0;
    const input = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const out = await mapWithConcurrency(input, 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, (11 - n) * 2));
      active--;
      return n * 10;
    });
    assert.deepEqual(
      out,
      input.map((n) => n * 10),
    );
    assert.ok(peak <= 3, `expected peak concurrency <= 3, got ${peak}`);
    assert.ok(peak >= 2, `expected parallel execution >= 2, got ${peak}`);
  });
});
