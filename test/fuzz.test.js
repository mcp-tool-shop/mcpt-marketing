import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import fc from "fast-check";
import {
  assertSafePath,
  assertSafeRef,
  parseArgs,
  resolveRoots,
} from "../marketing/scripts/_paths.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const SCHEMA = JSON.parse(
  readFileSync(join(ROOT, "marketing/schema/marketing.schema.json"), "utf-8"),
);
const HASH_SCRIPT = join(ROOT, "marketing/scripts/hash-file.mjs");
const GEN_LOCK_SCRIPT = join(ROOT, "marketing/scripts/gen-lock.mjs");

const ajv = new Ajv2020({ allErrors: true, strict: "log" });
addFormats(ajv);
ajv.addSchema(SCHEMA);

const validateTool = ajv.compile({ $ref: `${SCHEMA.$id}#/$defs/tool` });
const validateAudience = ajv.compile({ $ref: `${SCHEMA.$id}#/$defs/audience` });
const validateCampaign = ajv.compile({ $ref: `${SCHEMA.$id}#/$defs/campaign` });
const validateIndex = ajv.compile({ $ref: `${SCHEMA.$id}#/$defs/index` });
const validateEvidence = ajv.compile({ $ref: `${SCHEMA.$id}#/$defs/evidence` });

const SAFE_SEGMENT = fc
  .tuple(
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_".split("")),
    fc.string({
      unit: fc.constantFrom(
        ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-".split(""),
      ),
      minLength: 0,
      maxLength: 16,
    }),
  )
  .map(([head, tail]) => `${head}${tail}`)
  .filter((seg) => !seg.includes(".."));

const SAFE_PATH_ARB = fc
  .array(SAFE_SEGMENT, { minLength: 1, maxLength: 4 })
  .map((parts) => parts.join("/"));

const SAFE_REF_ARB = SAFE_PATH_ARB.map((p) => `${p}.json`).filter((p) => !p.includes(".."));

const KEBAB_SLUG = fc
  .tuple(
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split("")),
    fc.string({
      unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-".split("")),
      minLength: 1,
      maxLength: 16,
    }),
  )
  .map(([h, t]) => `${h}${t.replace(/-+$/, "a")}`);

function canonicalizeJson(value) {
  return JSON.stringify(
    value,
    (_key, val) => {
      if (val && typeof val === "object" && !Array.isArray(val)) {
        return Object.fromEntries(
          Object.keys(val)
            .sort()
            .map((k) => [k, val[k]]),
        );
      }
      return val;
    },
    2,
  );
}

function permuteObjectKeys(value, seed) {
  if (Array.isArray(value)) {
    return value.map((item, idx) => permuteObjectKeys(item, seed + idx));
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    const rotated =
      keys.length > 0
        ? [...keys.slice(seed % keys.length), ...keys.slice(0, seed % keys.length)]
        : keys;
    return Object.fromEntries(
      rotated.map((k, idx) => [k, permuteObjectKeys(value[k], seed + idx)]),
    );
  }
  return value;
}

describe("fuzz: MarketIR path & CLI argument validators", () => {
  it("assertSafeRef accepts valid safe refs and rejects any unsafe/arbitrary input without crashing", () => {
    fc.assert(
      fc.property(SAFE_REF_ARB, (ref) => {
        assert.equal(assertSafeRef(ref, "fuzz"), ref);
      }),
      { numRuns: 200 },
    );

    const REF_RE = /^([a-zA-Z0-9_][a-zA-Z0-9._-]*)(\/[a-zA-Z0-9_][a-zA-Z0-9._-]*)*\.json$/;
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const expectedValid =
          raw.length > 0 &&
          !raw.includes("..") &&
          !raw.startsWith("/") &&
          !raw.includes("\\") &&
          REF_RE.test(raw);
        if (expectedValid) {
          assert.equal(assertSafeRef(raw, "fuzz"), raw);
        } else {
          assert.throws(() => assertSafeRef(raw, "fuzz"), /Unsafe ref/);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("assertSafeRef always blocks traversal, leading dots, backslashes, and absolute prefixes", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          SAFE_REF_ARB.map((r) => `../${r}`),
          SAFE_REF_ARB.map((r) => `/${r}`),
          SAFE_REF_ARB.map((r) => `.${r}`),
          fc.tuple(SAFE_SEGMENT, SAFE_REF_ARB).map(([seg, r]) => `${seg}\\${r}`),
          SAFE_PATH_ARB.map((p) => `${p}/../x.json`),
        ),
        (malicious) => {
          assert.throws(() => assertSafeRef(malicious, "fuzz"), /Unsafe ref/);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("assertSafePath accepts valid relative paths and rejects unsafe/arbitrary strings", () => {
    fc.assert(
      fc.property(SAFE_PATH_ARB, (p) => {
        assert.equal(assertSafePath(p, "fuzz"), p);
      }),
      { numRuns: 200 },
    );

    const PATH_RE = /^([a-zA-Z0-9_][a-zA-Z0-9._-]*)(\/[a-zA-Z0-9_][a-zA-Z0-9._-]*)*$/;
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const expectedValid =
          raw.length > 0 &&
          !raw.includes("..") &&
          !raw.startsWith("/") &&
          !raw.includes("\\") &&
          PATH_RE.test(raw);
        if (expectedValid) {
          assert.equal(assertSafePath(raw, "fuzz"), raw);
        } else {
          assert.throws(() => assertSafePath(raw, "fuzz"), /Unsafe path/);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("parseArgs and resolveRoots never throw on arbitrary CLI inputs", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 20 }), (argv) => {
        const parsed = parseArgs(argv);
        assert.equal(typeof parsed.flags, "object");
        assert.ok(Array.isArray(parsed.positional));
        for (const pos of parsed.positional) {
          assert.equal(pos.startsWith("--"), false);
        }
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(SAFE_PATH_ARB, (relRoot) => {
        const { marketingRoot, repoRoot } = resolveRoots({ root: relRoot });
        assert.ok(marketingRoot.length > 0);
        assert.ok(repoRoot.length > 0);
      }),
      { numRuns: 50 },
    );
  });
});

describe("fuzz: MarketIR JSON Schema validators", () => {
  it("schema validators return booleans without throwing on arbitrary JSON payloads", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (payload) => {
        for (const fn of [
          validateTool,
          validateAudience,
          validateCampaign,
          validateIndex,
          validateEvidence,
        ]) {
          const result = fn(payload);
          assert.equal(typeof result, "boolean");
        }
      }),
      { numRuns: 250 },
    );
  });

  it("proven claims without evidenceRefs are always rejected by tool schema", () => {
    fc.assert(
      fc.property(KEBAB_SLUG, fc.string({ minLength: 1, maxLength: 60 }), (slug, statement) => {
        const toolDoc = {
          schemaVersion: "1.0.0",
          id: `tool.${slug}`,
          name: slug,
          repo: `https://github.com/mcp-tool-shop/${slug}`,
          audienceRefs: [`aud.${slug}`],
          positioning: {
            oneLiner: statement,
            valueProps: [statement],
          },
          claims: [
            {
              id: `claim.${slug}.c1`,
              statement,
              status: "proven",
            },
          ],
          messages: [
            {
              id: `msg.${slug}.m1`,
              channel: "readme",
              text: statement,
              claimRefs: [`claim.${slug}.c1`],
            },
          ],
        };
        assert.equal(validateTool(toolDoc), false);
      }),
      { numRuns: 100 },
    );
  });
});

describe("fuzz: MarketIR hashers and canonicalizers", () => {
  const cleanup = [];
  after(() => {
    for (const dir of cleanup) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  });

  function makeTempDir(label) {
    const dir = join(
      tmpdir(),
      `mcpt-fuzz-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanup.push(dir);
    return dir;
  }

  it("canonicalizeJson produces byte-identical output regardless of nested key insertion order", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), fc.nat({ max: 100 }), (obj, seed) => {
        const permuted = permuteObjectKeys(obj, seed);
        assert.equal(canonicalizeJson(obj), canonicalizeJson(permuted));
      }),
      { numRuns: 200 },
    );
  });

  it("hash-file.mjs matches Node SHA-256 and normalizes POSIX paths across arbitrary buffers", () => {
    const dir = makeTempDir("hash");
    let idx = 0;
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 4096 }), (bytes) => {
        const filePath = join(dir, `sample-${idx++}.bin`);
        const buf = Buffer.from(bytes);
        writeFileSync(filePath, buf);

        const res = spawnSync("node", [HASH_SCRIPT, filePath], { cwd: ROOT, encoding: "utf8" });
        assert.equal(res.status, 0, res.stderr);
        const parsed = JSON.parse(res.stdout);
        const expectedSha = createHash("sha256").update(buf).digest("hex");

        assert.equal(parsed.sha256, expectedSha);
        assert.equal(parsed.bytes, buf.length);
        assert.equal(parsed.path.includes("\\"), false);
      }),
      { numRuns: 10 },
    );
  });

  it("gen-lock.mjs produces deterministic sorted lockfiles and passes --check across fuzzed trees", () => {
    fc.assert(
      fc.property(KEBAB_SLUG, fc.nat({ max: 50 }), (slug, seed) => {
        const tempRoot = makeTempDir("lock");
        const mktDir = join(tempRoot, "marketing");
        mkdirSync(join(mktDir, "schema"), { recursive: true });
        mkdirSync(join(mktDir, "data", "audiences"), { recursive: true });
        mkdirSync(join(mktDir, "data", "tools"), { recursive: true });
        mkdirSync(join(mktDir, "data", "campaigns"), { recursive: true });
        mkdirSync(join(mktDir, "manifests"), { recursive: true });

        writeFileSync(
          join(mktDir, "schema/marketing.schema.json"),
          JSON.stringify(SCHEMA, null, 2),
        );
        writeFileSync(
          join(mktDir, "manifests/evidence.manifest.json"),
          JSON.stringify(permuteObjectKeys({ schemaVersion: "1.0.0", entries: [] }, seed), null, 2),
        );

        const audRef = `audiences/${slug}.json`;
        writeFileSync(
          join(mktDir, "data", audRef),
          JSON.stringify(
            permuteObjectKeys(
              {
                schemaVersion: "1.0.0",
                id: `aud.${slug}`,
                name: slug,
                description: `Audience ${slug}`,
                painPoints: ["manual drift"],
              },
              seed + 1,
            ),
            null,
            2,
          ),
        );

        const idxDoc = permuteObjectKeys(
          {
            schemaVersion: "1.0.0",
            audiences: [{ id: `aud.${slug}`, ref: audRef }],
            tools: [],
            campaigns: [],
          },
          seed + 2,
        );
        writeFileSync(join(mktDir, "data/marketing.index.json"), JSON.stringify(idxDoc, null, 2));

        const r1 = spawnSync("node", [GEN_LOCK_SCRIPT, "--root", mktDir], {
          cwd: ROOT,
          encoding: "utf8",
        });
        assert.equal(r1.status, 0, r1.stderr);
        const lockBytes1 = readFileSync(join(mktDir, "manifests/marketing.lock.json"), "utf8");

        const r2 = spawnSync("node", [GEN_LOCK_SCRIPT, "--root", mktDir], {
          cwd: ROOT,
          encoding: "utf8",
        });
        assert.equal(r2.status, 0, r2.stderr);
        const lockBytes2 = readFileSync(join(mktDir, "manifests/marketing.lock.json"), "utf8");
        assert.equal(lockBytes1, lockBytes2);

        const chk = spawnSync("node", [GEN_LOCK_SCRIPT, "--check", "--root", mktDir], {
          cwd: ROOT,
          encoding: "utf8",
        });
        assert.equal(chk.status, 0, chk.stderr);
      }),
      { numRuns: 5 },
    );
  });
});
