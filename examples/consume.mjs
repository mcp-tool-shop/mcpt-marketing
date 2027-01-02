#!/usr/bin/env node
/**
 * examples/consume.mjs — Reference consumer for the MarketIR data set.
 *
 * THIS IS A REFERENCE EXAMPLE. A real downstream consumer (the public
 * mcptoolshop.com site, a Slack notifier, an external press-page generator)
 * should use a stable URL (e.g. raw.githubusercontent.com/<tag>/<path>) instead
 * of relative filesystem paths, cache responses, and validate against the
 * published JSON Schema rather than trusting field shape. This example assumes
 * a local checkout and prints to stdout for demonstration.
 *
 * Walks through:
 *   1. Read marketing/manifests/marketing.lock.json (the entry point).
 *   2. Verify lockfile schemaVersion is compatible (warn if not).
 *   3. Validate every path in lock.files[] against traversal/containment rules,
 *      stream-hash every locked file concurrently (caching verified JSON text
 *      so verified files are never re-read from disk), and compare sha256/bytes.
 *   4. Enforce complete lockfile coverage for required manifests and every
 *      audience, tool, and campaign ref declared in marketing.index.json.
 *   5. For each verified tool, print: name, oneLiner, status counts, the first
 *      2 messages, and the press boilerplate snippet.
 *
 * Usage:
 *   node examples/consume.mjs                       # human-readable output
 *   node examples/consume.mjs --json                # structured JSON to stdout
 *   node examples/consume.mjs --root <path>         # alternate marketing/ tree
 *   node examples/consume.mjs --help
 *   node examples/consume.mjs --version
 *
 * Exit codes:
 *   0 — Walked + verified everything successfully.
 *   1 — Integrity failure (sha256 mismatch / missing lock entry / unsafe path /
 *       unreadable file / schema mismatch).
 */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
// examples/consume.mjs -> repo root (one level up).
const DEFAULT_REPO_ROOT = join(__dirname, "..");

// We intentionally do NOT import from marketing/scripts/_paths.mjs. A real
// downstream consumer would not have the producer's helper module on its
// classpath; the example should stand on its own with only Node core APIs.

const SUPPORTED_LOCK_SCHEMA_MAJOR = "1";
const IO_CONCURRENCY = 8;
const MAX_CACHED_JSON_BYTES = 10 * 1024 * 1024;
const SAFE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const REQUIRED_LOCK_PATHS = [
  "marketing/schema/marketing.schema.json",
  "marketing/data/marketing.index.json",
  "marketing/manifests/evidence.manifest.json",
];
const SAFE_LOCK_PATH_RE =
  /^marketing\/([a-zA-Z0-9_][a-zA-Z0-9._-]*)(\/[a-zA-Z0-9_][a-zA-Z0-9._-]*)*$/;
const SAFE_REF_RE = /^([a-zA-Z0-9_][a-zA-Z0-9._-]*)(\/[a-zA-Z0-9_][a-zA-Z0-9._-]*)*\.json$/;

const HELP_TEXT = `Usage: node examples/consume.mjs [options]

Reference consumer that walks the MarketIR data set, verifies the lockfile
integrity and coverage, and prints a human-readable summary of every tool.

Options:
  --json                  Emit a single JSON object on stdout instead of human
                          text. Implies that no banner / progress lines are printed.
  --root <path>           Path to the repo root containing the marketing/
                          subtree. Defaults to one level up from this file.
  --help, -h              Print this help and exit 0.
  --version               Print the script version and exit 0.

Exit codes:
  0   Walked + verified everything successfully.
  1   Integrity failure (sha256 mismatch / missing lock entry / unsafe path / unreadable file).

This script is documentation that runs. A production consumer should:
  - Use a stable URL (raw.githubusercontent.com/<tag>/<path>) instead of a
    local checkout so cache + integrity guarantees are well-defined.
  - Validate every fetched document against the published JSON Schema.
  - Cache aggressively — the lockfile + every IR file is content-addressed,
    so a sha256 match means a byte-for-byte cache hit.
`;

const VERSION = "1.0.0";

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a.startsWith("-")) {
      flags[a.slice(1)] = true;
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function isContainedIn(rootAbs, targetAbs) {
  const rel = relative(rootAbs, targetAbs);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Enforce lexical containment, reject any symbolic link segment inside
 * `rootAbs`, and verify canonical `realpath()` containment inside `rootAbs`.
 * Fails closed without disclosing symlink targets.
 */
async function assertNoSymlinkContained(rootAbs, absPath, source) {
  const resolvedRoot = resolve(rootAbs);
  const resolvedTarget = resolve(absPath);
  if (!isContainedIn(resolvedRoot, resolvedTarget)) {
    throw new Error(
      `Unsafe path in ${source}: ${JSON.stringify(absPath)} escapes root ${resolvedRoot}`,
    );
  }

  const lexRel = relative(resolvedRoot, resolvedTarget);
  const segments = lexRel.split(/[\\/]+/).filter(Boolean);
  let current = resolvedRoot;
  for (const segment of segments) {
    current = join(current, segment);
    const lst = await lstat(current);
    if (lst.isSymbolicLink()) {
      throw new Error(`Unsafe symlink in ${source}: ${JSON.stringify(current)} is a symbolic link`);
    }
  }

  const realRoot = await realpath(resolvedRoot);
  const realTarget = await realpath(resolvedTarget);
  if (!isContainedIn(realRoot, realTarget)) {
    throw new Error(
      `Unsafe path in ${source}: ${JSON.stringify(absPath)} resolves outside root ${realRoot}`,
    );
  }
  return realTarget;
}

function validateLockPath(entryPath, repoRootAbs) {
  if (typeof entryPath !== "string" || entryPath.length === 0) {
    return { ok: false, reason: "unsafe lockfile path: must be a non-empty string" };
  }
  if (entryPath.includes("..") || entryPath.startsWith("/") || entryPath.includes("\\")) {
    return {
      ok: false,
      reason: `unsafe lockfile path ${JSON.stringify(entryPath)}: traversal or absolute separator rejected`,
    };
  }
  if (!SAFE_LOCK_PATH_RE.test(entryPath)) {
    return {
      ok: false,
      reason: `unsafe lockfile path ${JSON.stringify(entryPath)}: must stay under marketing/`,
    };
  }
  const marketingAbs = resolve(repoRootAbs, "marketing");
  const abs = resolve(repoRootAbs, entryPath);
  if (!isContainedIn(marketingAbs, abs)) {
    return {
      ok: false,
      reason: `unsafe lockfile path ${JSON.stringify(entryPath)}: escapes marketing/ root`,
    };
  }
  return { ok: true, abs };
}

function assertSafeRef(ref, source) {
  if (typeof ref !== "string" || ref.length === 0) {
    throw new Error(`Unsafe ref in ${source}: ref must be a non-empty string`);
  }
  if (ref.includes("..")) {
    throw new Error(
      `Unsafe ref in ${source}: ${JSON.stringify(ref)} contains '..' (path traversal)`,
    );
  }
  if (ref.startsWith("/") || ref.includes("\\")) {
    throw new Error(
      `Unsafe ref in ${source}: ${JSON.stringify(ref)} contains absolute or backslash separator`,
    );
  }
  if (!SAFE_REF_RE.test(ref)) {
    throw new Error(
      `Unsafe ref in ${source}: ${JSON.stringify(ref)} does not match safe ref pattern`,
    );
  }
  return ref;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.from(items);
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, list.length));
  const results = new Array(list.length);
  let cursor = 0;
  async function runWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      results[idx] = await worker(list[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Stream-hash a file from disk. When `captureText` is true and the file is
 * small enough (`<= MAX_CACHED_JSON_BYTES`), also captures the exact hashed
 * bytes as UTF-8 text so downstream JSON parsing never re-reads from disk.
 */
async function streamHashAndMaybeRead(absPath, captureText) {
  const handle = await open(absPath, SAFE_OPEN_FLAGS);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error("not a regular file");
    }
    return await new Promise((resolvePromise, rejectPromise) => {
      const hash = createHash("sha256");
      let bytes = 0;
      const chunks = captureText ? [] : null;
      let capturing = captureText;
      const stream = handle.createReadStream({ autoClose: false });
      stream.on("data", (chunk) => {
        bytes += chunk.length;
        hash.update(chunk);
        if (capturing && chunks) {
          if (bytes <= MAX_CACHED_JSON_BYTES) {
            chunks.push(chunk);
          } else {
            capturing = false;
            chunks.length = 0;
          }
        }
      });
      stream.on("error", rejectPromise);
      stream.on("end", () => {
        const text = capturing && chunks ? Buffer.concat(chunks).toString("utf8") : null;
        resolvePromise({ sha256: hash.digest("hex"), bytes, text });
      });
    });
  } finally {
    await handle.close().catch(() => {});
  }
}

async function loadJsonAt(abs, rootAbs, source) {
  const safeAbs = await assertNoSymlinkContained(rootAbs, abs, source);
  let handle;
  let text;
  try {
    handle = await open(safeAbs, SAFE_OPEN_FLAGS);
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error("not a regular file");
    }
    text = await handle.readFile("utf8");
  } catch (err) {
    throw new Error(`Failed to read ${abs}: ${err.message}`);
  } finally {
    await handle?.close().catch(() => {});
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Failed to parse ${abs} as JSON: ${err.message}`);
  }
}

/**
 * Verify every entry in lock.files[] concurrently using streaming SHA-256 and
 * strict path containment, returning verified paths and cached JSON text for
 * verified `marketing/data/*.json` files so consumers never re-read from disk.
 */
async function verifyLockfile(repoRootAbs, lock) {
  const entries = Array.isArray(lock?.files) ? lock.files : [];
  const verifiedPaths = new Set();
  const verifiedJsonText = new Map();
  const mismatches = [];

  const marketingAbs = resolve(repoRootAbs, "marketing");
  const results = await mapWithConcurrency(entries, IO_CONCURRENCY, async (entry) => {
    const pathCheck = validateLockPath(entry?.path, repoRootAbs);
    if (!pathCheck.ok) {
      return { path: String(entry?.path ?? "(missing)"), reason: pathCheck.reason };
    }
    let safeAbs;
    try {
      safeAbs = await assertNoSymlinkContained(
        marketingAbs,
        pathCheck.abs,
        `marketing.lock.json (${entry.path})`,
      );
    } catch (err) {
      return { path: entry.path, reason: err.message };
    }
    const shouldCacheText =
      entry.path.startsWith("marketing/data/") && entry.path.endsWith(".json");
    let actualSha;
    let actualBytes;
    let text;
    try {
      ({
        sha256: actualSha,
        bytes: actualBytes,
        text,
      } = await streamHashAndMaybeRead(safeAbs, shouldCacheText));
    } catch (err) {
      return { path: entry.path, reason: `read failed: ${err.message}` };
    }
    if (actualSha !== entry.sha256) {
      return {
        path: entry.path,
        reason: `sha256 mismatch (expected ${entry.sha256}, actual ${actualSha})`,
      };
    }
    if (actualBytes !== entry.bytes) {
      return {
        path: entry.path,
        reason: `bytes mismatch (expected ${entry.bytes}, actual ${actualBytes})`,
      };
    }
    return { ok: true, path: entry.path, text };
  });

  for (const res of results) {
    if (res.ok) {
      verifiedPaths.add(res.path);
      if (typeof res.text === "string") {
        verifiedJsonText.set(res.path, res.text);
      }
    } else {
      mismatches.push({ path: res.path, reason: res.reason });
    }
  }

  for (const reqPath of REQUIRED_LOCK_PATHS) {
    if (!verifiedPaths.has(reqPath)) {
      const alreadyReported = mismatches.some((m) => m.path === reqPath);
      if (!alreadyReported) {
        mismatches.push({
          path: reqPath,
          reason: "required file missing from lockfile (lockfile coverage check failed)",
        });
      }
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    verified: entries.length,
    verifiedPaths,
    verifiedJsonText,
  };
}

function statusCounts(claims) {
  const counts = { proven: 0, aspirational: 0, deprecated: 0 };
  for (const c of claims || []) {
    if (counts[c.status] !== undefined) counts[c.status]++;
  }
  return counts;
}

function printToolSummary(tool) {
  const counts = statusCounts(tool.claims);
  console.log(`\n  Tool: ${tool.name} (${tool.id})`);
  console.log(`    OneLiner: ${tool.positioning?.oneLiner || "(missing)"}`);
  console.log(
    `    Status counts: proven=${counts.proven}, aspirational=${counts.aspirational}, deprecated=${counts.deprecated}`,
  );
  if (Array.isArray(tool.messages) && tool.messages.length > 0) {
    console.log(`    First messages:`);
    for (const msg of tool.messages.slice(0, 2)) {
      const text = (msg.text || "").slice(0, 120) + (msg.text?.length > 120 ? "..." : "");
      console.log(`      [${msg.channel}] ${text}`);
    }
  }
  const pressDesc = tool.press?.boilerplate?.projectDescription;
  if (pressDesc) {
    const snippet = pressDesc.slice(0, 200) + (pressDesc.length > 200 ? "..." : "");
    console.log(`    Press boilerplate: ${snippet}`);
  }
}

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));

  if (flags.help || flags.h) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  if (flags.version) {
    process.stdout.write(`examples/consume.mjs ${VERSION}\n`);
    process.exit(0);
  }

  const jsonMode = flags.json === true;

  let repoRootAbs;
  if (typeof flags.root === "string") {
    repoRootAbs = isAbsolute(flags.root) ? flags.root : resolve(process.cwd(), flags.root);
  } else {
    repoRootAbs = DEFAULT_REPO_ROOT;
  }

  try {
    const marketingAbs = await assertNoSymlinkContained(
      repoRootAbs,
      join(repoRootAbs, "marketing"),
      "marketing/",
    );
    const marketingStat = await lstat(marketingAbs);
    if (!marketingStat.isDirectory()) {
      throw new Error("marketing/ is not a directory");
    }
  } catch (err) {
    if (/^Unsafe (?:path|symlink) in /.test(err.message)) {
      throw err;
    }
    throw new Error(
      `No marketing/ directory found at ${repoRootAbs}. Pass --root <path> if running from a non-default location.`,
    );
  }

  if (!jsonMode) {
    console.log(`MarketIR consumer example (root: ${repoRootAbs})`);
  }

  // Step 1: read the lockfile.
  const lockRel = "marketing/manifests/marketing.lock.json";
  const lockAbs = join(repoRootAbs, lockRel);
  const lock = await loadJsonAt(lockAbs, repoRootAbs, lockRel);

  // Step 2: schema-version compatibility check.
  const lockMajor = (lock.schemaVersion || "0").split(".")[0];
  const lockSchemaWarn =
    lockMajor !== SUPPORTED_LOCK_SCHEMA_MAJOR
      ? `lockfile schemaVersion ${JSON.stringify(lock.schemaVersion)} differs in MAJOR from supported ${SUPPORTED_LOCK_SCHEMA_MAJOR}.x — proceeding cautiously`
      : null;
  if (lockSchemaWarn && !jsonMode) {
    console.warn(`  WARN: ${lockSchemaWarn}`);
  }

  // Step 3: integrity + path containment check across all locked files.
  const verify = await verifyLockfile(repoRootAbs, lock);

  // Step 4: parse the index (preferring the hash-verified bytes captured above).
  const indexRel = "marketing/data/marketing.index.json";
  let index;
  if (verify.verifiedJsonText.has(indexRel)) {
    try {
      index = JSON.parse(verify.verifiedJsonText.get(indexRel));
    } catch (err) {
      throw new Error(`Failed to parse ${indexRel} as JSON: ${err.message}`);
    }
  } else {
    index = await loadJsonAt(join(repoRootAbs, indexRel), repoRootAbs, indexRel);
  }

  const audienceCount = (index.audiences || []).length;
  const toolCount = (index.tools || []).length;
  const campaignCount = (index.campaigns || []).length;

  // Enforce lockfile coverage for every audience, tool, and campaign ref in index.
  const dataRootAbs = resolve(repoRootAbs, "marketing/data");
  for (const group of ["audiences", "tools", "campaigns"]) {
    for (const entry of index[group] || []) {
      const ref = entry?.ref;
      if (typeof ref !== "string") continue;
      let safeRef;
      try {
        safeRef = assertSafeRef(ref, `marketing.index.json[${group}]`);
      } catch (err) {
        verify.mismatches.push({ path: `marketing/data/${ref}`, reason: err.message });
        continue;
      }
      const expectedRel = `marketing/data/${safeRef}`;
      const absTarget = resolve(dataRootAbs, safeRef);
      if (!isContainedIn(dataRootAbs, absTarget)) {
        verify.mismatches.push({
          path: expectedRel,
          reason: `unsafe ref ${JSON.stringify(ref)}: escapes marketing/data/ root`,
        });
        continue;
      }
      if (!verify.verifiedPaths.has(expectedRel)) {
        const alreadyReported = verify.mismatches.some((m) => m.path === expectedRel);
        if (!alreadyReported) {
          verify.mismatches.push({
            path: expectedRel,
            reason: "index-referenced file missing from lockfile (lockfile coverage check failed)",
          });
        }
      }
    }
  }
  verify.ok = verify.mismatches.length === 0;

  if (!jsonMode) {
    if (verify.ok) {
      console.log(`  OK: lockfile integrity verified (${verify.verified} files)`);
    } else {
      console.error(`  FAIL: ${verify.mismatches.length} integrity mismatch(es):`);
      for (const m of verify.mismatches) console.error(`    - ${m.path}: ${m.reason}`);
    }
    console.log(`\n  Index summary:`);
    console.log(`    Audiences: ${audienceCount}`);
    console.log(`    Tools: ${toolCount}`);
    console.log(`    Campaigns: ${campaignCount}`);
  }

  // Step 5: per-tool walk using hash-verified bytes (never reading untrusted/traversal paths).
  const toolSummaries = [];
  for (const entry of index.tools || []) {
    const ref = entry?.ref;
    if (typeof ref !== "string") continue;
    let safeRef;
    try {
      safeRef = assertSafeRef(ref, "marketing.index.json[tools]");
    } catch {
      continue;
    }
    const relPath = `marketing/data/${safeRef}`;
    if (!verify.verifiedJsonText.has(relPath)) continue;
    let tool;
    try {
      tool = JSON.parse(verify.verifiedJsonText.get(relPath));
    } catch (err) {
      verify.mismatches.push({
        path: relPath,
        reason: `Failed to parse verified JSON: ${err.message}`,
      });
      verify.ok = false;
      continue;
    }
    if (!jsonMode) printToolSummary(tool);
    toolSummaries.push({
      ref: safeRef,
      id: tool.id,
      name: tool.name,
      oneLiner: tool.positioning?.oneLiner || null,
      statusCounts: statusCounts(tool.claims),
      firstMessages: (tool.messages || []).slice(0, 2).map((m) => ({
        id: m.id,
        channel: m.channel,
        text: m.text,
      })),
      pressBoilerplate: tool.press?.boilerplate?.projectDescription || null,
    });
  }

  const exitCode = verify.ok ? 0 : 1;

  if (jsonMode) {
    const payload = {
      ok: verify.ok,
      version: VERSION,
      lock: {
        schemaVersion: lock.schemaVersion,
        compatibilityWarning: lockSchemaWarn,
        verifiedFileCount: verify.verified,
        mismatches: verify.mismatches,
      },
      index: {
        audiences: audienceCount,
        tools: toolCount,
        campaigns: campaignCount,
      },
      tools: toolSummaries,
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    process.exit(exitCode);
  }

  if (exitCode !== 0) {
    console.error(`\nConsumer walk completed with ${verify.mismatches.length} integrity error(s).`);
  } else {
    console.log("\n  All integrity checks passed.");
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(`examples/consume.mjs failed: ${err.message}`);
  process.exit(1);
});
