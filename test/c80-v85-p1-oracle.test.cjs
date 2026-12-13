"use strict";

// Blind Oracle contract tests for session-v85 Phase 1:
//   1. `c80 outline` shell-safe default sizing (2000 tokens), progressive
//      compaction tiers (0 -> docs-trimmed -> docs-omitted -> depth-collapsed ->
//      truncated), explicit flag preservation (`--depth`, `--budget`, `--budget 0`),
//      and multi-file batch shared budget (< 10,240 bytes).
//   2. Rust `#[cfg(...)]` multi-arm `c80 body` (`BodyVariant[]`, non-contiguous
//      real 1-based line numbers, declaration + enclosing impl/mod admission,
//      strict refusals on `#[cfg_attr]` / mixed / cross-type / non-Rust), Rust
//      `c80 shape` method signature dedupe (keeping C# overloads intact), and
//      workspace-relative `formatShapeText(shape, workspaceRoot?)` / CLI headers.
//   3. Production-first `c80 callers` & `c80 pack`, 5-language test-caller
//      classification (`CallerEntry.isTest`), `--no-tests` with strict epistemic
//      honesty on `provenZero` / `unverifiedReason`, high-fan-in 869-caller fix
//      (no premature N_MAX=500 failure), `pack` shell-safe defaults (2000 tok /
//      15 callers), `pack --no-tests --no-callers` exit-2 usage refusal, and
//      strictly opt-in `--usages`.
//   4. `c80d` 30-minute default idle timeout (`1_800_000` ms) and `C80_IDLE_MS`
//      override exposed via `c80 status --json` (`result.idleMs`).
//
// Bound strictly to session-v85/goal.md ("Invariants", "Hard Constraints",
// "Frozen Wire & CLI Contract Sections 1-4", and "Phased Delivery -> Phase 1").
//
// Isolation: every CLI/daemon test uses a fresh 0700 C80_RUNTIME_DIR under
// os.tmpdir() with short socket path (< 100 bytes), stops any spawned c80d in
// finally, cleans up all temporary directories, and reaps any tracked PIDs in
// test.after so ZERO orphan c80d or LSP processes remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p1-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const SHELL_CAP_BYTES = 10_240;

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v85-p1-oracle",
  [
    'export { DEFAULT_OUTLINE_BUDGET, DEFAULT_OUTLINE_DEPTH, outlineWithExtractor, renderOutlineSymbolLines } from "../src/cli/outlineCore";',
    'export { buildBatchOutlineOutcome, formatOutlineText } from "../src/cli/commands/outline";',
    'export { bodyWithExtractor, computeSymbolBodySpan } from "../src/cli/bodyCore";',
    'export { formatBodyText } from "../src/cli/commands/body";',
    'export { DEFAULT_SHAPE_BUDGET, shapeWithExtractor } from "../src/cli/shapeCore";',
    'export { buildBatchShapeOutcome, formatShapeText } from "../src/cli/commands/shape";',
    'export { DEFAULT_MAX_CALLERS, callersWithExtractor } from "../src/cli/callersCore";',
    'export { formatCallersText } from "../src/cli/commands/callers";',
    'export { DEFAULT_PACK_BUDGET, DEFAULT_PACK_MAX_CALLERS, packWithExtractor } from "../src/cli/packCore";',
    'export { formatPackText } from "../src/cli/commands/pack";',
  ].join("\n") + "\n",
);

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs.
// ---------------------------------------------------------------------------

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  const re = new RegExp(escapeRegExp(needle), "g");
  return (String(text || "").match(re) || []).length;
}

function lineOf(content, pattern) {
  const lines = content.split("\n");
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern.test(lines[i])) {
      matches.push(i + 1);
    }
  }
  assert.strictEqual(
    matches.length,
    1,
    `fixture bug: expected 1 line matching ${pattern}, found ${matches.length} (${matches.join(", ")})`,
  );
  return matches[0];
}

function mkRange(startLine, startChar, endLine, endChar) {
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function sym(name, kind, startLine, endLine, opts = {}) {
  const defLine = opts.defLine ?? startLine;
  const selChar = opts.selChar ?? 0;
  return {
    name,
    kind,
    range: mkRange(startLine, opts.startChar ?? 0, endLine, opts.endChar ?? 1),
    selectionRange: mkRange(defLine, selChar, defLine, selChar + name.length),
    children: opts.children ?? [],
  };
}

function mkTmpWorkspace(tag, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85-${tag}-`)));
  tmpDirs.push(dir);
  const paths = {};
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    paths[rel] = fs.realpathSync(abs);
  }
  return { dir, paths };
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `repo typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, unsetIdleMs = false, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: PATH_WITH_BIN,
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "600000",
      ...envExtra,
    };
    if (unsetIdleMs) {
      delete env.C80_IDLE_MS;
    }
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(
          new Error(
            `c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        const trimmed = stdout.trim();
        if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
          parseError = new Error(`stdout is not a single JSON object: ${JSON.stringify(stdout)}`);
        } else {
          try {
            json = JSON.parse(trimmed);
          } catch (err) {
            parseError = err;
          }
        }
      }
      resolve({ status, signal, stdout, stderr, json, parseError });
    });
  });
}

function recordDaemonPidSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return null;
  try {
    const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const env = JSON.parse((res.stdout || "").trim());
      if (env && env.result && Number.isInteger(env.result.pid)) {
        trackedPids.add(env.result.pid);
        return env.result.pid;
      }
    }
  } catch {
    // best-effort pid tracking
  }
  return null;
}

function stopDaemonSync(root, runtimeDir) {
  recordDaemonPidSync(root, runtimeDir);
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best-effort shutdown; test.after kills tracked pids
  }
}

function readPidLog(pidLog) {
  if (!pidLog || !fs.existsSync(pidLog)) return [];
  return fs
    .readFileSync(pidLog, "utf8")
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 1);
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    recordDaemonPidSync(r, sb.runtimeDir);
    if (fs.existsSync(r)) {
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 15000,
        });
      } catch {
        stopDaemonSync(r, sb.runtimeDir);
      }
    }
  }

  for (const pidLog of sb.pidLogs) {
    for (const pid of readPidLog(pidLog)) {
      trackedPids.add(pid);
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited cleanly
      }
    }
  }

  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  for (const d of sb.extraDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

async function withIsolatedWorkspace(tag, fn) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN} (run npm run build:cli)`);
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "c80d.sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`,
  );
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85-${tag}-w-`)));
  initGitRepo(ws);
  const sb = { runtimeDir, ws, extraRoots: [], extraDirs: [], pidLogs: [] };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await cleanupSandbox(sb);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  await sleep(50);
  cleanupBundle();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Synthetic fixture builders
// ---------------------------------------------------------------------------

/** Build a TypeScript file + matching LSP documentSymbols tree for deterministic
 *  outline compaction tests. */
function buildSyntheticTsOutlineFixture({
  tag,
  fnCount = 0,
  classCount = 0,
  methodsPerClass = 0,
  docBody = "",
  firstShortDoc = false,
  longSigPad = 0,
  classesFirst = false,
}) {
  const lines = [];
  const rawSyms = [];
  const pad = longSigPad > 0 ? `, extra_${"p".repeat(longSigPad)}: string` : "";

  const emitFunctions = () => {
    for (let i = 0; i < fnCount; i += 1) {
      const fnName = `computeStage_${String(i).padStart(3, "0")}`;
      const doc = firstShortDoc && i === 0 ? "Short doc summary." : docBody;
      if (doc.length > 0) {
        lines.push(`/** ${doc} */`);
      }
      const defLine0 = lines.length;
      lines.push(`export function ${fnName}(inputValue: number, labelTag: string${pad}): number {`);
      lines.push(`  return inputValue + ${i};`);
      lines.push("}");
      const endLine0 = lines.length - 1;
      lines.push("");
      rawSyms.push(sym(fnName, 12, defLine0, endLine0, { defLine: defLine0, selChar: 16 }));
    }
  };

  const emitClasses = () => {
    for (let c = 0; c < classCount; c += 1) {
      const clsName = `PipelineHandler_${String(c).padStart(2, "0")}`;
      if (docBody.length > 0) {
        lines.push(`/** ${docBody} */`);
      }
      const clsStart0 = lines.length;
      lines.push(`export class ${clsName} {`);
      const children = [];
      for (let m = 0; m < methodsPerClass; m += 1) {
        const mName = `processItem_${String(m).padStart(2, "0")}`;
        if (docBody.length > 0) {
          lines.push(`  /** ${docBody} */`);
        }
        const mDef0 = lines.length;
        lines.push(`  public ${mName}(payload: string, sequenceNo: number): boolean {`);
        lines.push(`    return payload.length > sequenceNo + ${m};`);
        lines.push("  }");
        const mEnd0 = lines.length - 1;
        children.push(sym(mName, 6, mDef0, mEnd0, { defLine: mDef0, selChar: 9 }));
      }
      lines.push("}");
      const clsEnd0 = lines.length - 1;
      lines.push("");
      rawSyms.push(sym(clsName, 5, clsStart0, clsEnd0, { defLine: clsStart0, selChar: 13, children }));
    }
  };

  if (classesFirst) {
    emitClasses();
    emitFunctions();
  } else {
    emitFunctions();
    emitClasses();
  }

  const content = lines.join("\n") + "\n";
  const { dir, paths } = mkTmpWorkspace(tag, { "src/synth.ts": content });
  const file = paths["src/synth.ts"];
  const extractor = { documentSymbols: async () => rawSyms };
  return { dir, file, content, extractor, topCount: fnCount + classCount };
}

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: JSON envelope must be an object`);
  assert.strictEqual(
    res.json.command,
    expectedCommand,
    `${label}: envelope.command must be ${JSON.stringify(expectedCommand)}, got ${JSON.stringify(res.json.command)}`,
  );
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be an object`);
  assert.strictEqual(typeof res.json.meta.workspaceRoot, "string", `${label}: meta.workspaceRoot must be string`);
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: meta.warnings must be array`);
}

// ===========================================================================
// SECTION 1: `c80 outline` Shell-Safe Default Sizing & Progressive Compaction
// ===========================================================================

test("Section 1.1: outline default constants are shell-safe (DEFAULT_OUTLINE_BUDGET === 2000, DEFAULT_OUTLINE_DEPTH === 2)", () => {
  assert.strictEqual(
    mod.DEFAULT_OUTLINE_BUDGET,
    2000,
    `DEFAULT_OUTLINE_BUDGET must be 2000, got ${mod.DEFAULT_OUTLINE_BUDGET}`,
  );
  assert.strictEqual(
    mod.DEFAULT_OUTLINE_DEPTH,
    2,
    `DEFAULT_OUTLINE_DEPTH must be 2, got ${mod.DEFAULT_OUTLINE_DEPTH}`,
  );
});

test("Section 1.2: outlineWithExtractor progressive compaction follows exact tier order (0 -> docs-trimmed -> docs-omitted -> depth-collapsed -> truncated) and handles 0-symbol overflow cleanly", async (t) => {
  const longDoc190 =
    "Validates incoming transaction payloads, verifies monotonic sequence numbers, applies replay protection windows, and computes deterministic routing keys across all active shard replicas.";
  assert.ok(longDoc190.length > 160 && longDoc190.length <= 240, "rig sanity: longDoc190 in (160, 240]");

  await t.test("Tier 0 (fits without compaction): compaction === undefined and no compaction footer", async () => {
    const fx = buildSyntheticTsOutlineFixture({
      tag: "tier0",
      fnCount: 3,
      classCount: 1,
      methodsPerClass: 2,
      docBody: longDoc190,
    });
    const out = await mod.outlineWithExtractor(fx.extractor, {
      file: fx.file,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 2000,
      budgetSpecified: false,
      depthSpecified: false,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.strictEqual(r.compaction, undefined, `Tier 0 must omit compaction; got ${JSON.stringify(r.compaction)}`);
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.omittedCount, 0);
    assert.strictEqual(r.symbols.length, 4);
    assert.strictEqual(r.symbols[0].doc, longDoc190);
    assert.strictEqual(r.symbols[3].children.length, 2);
    assert.strictEqual(r.symbols[3].childCount, undefined);

    const text = mod.formatOutlineText(r, fx.dir);
    assert.ok(!/compacted/i.test(text), `Tier 0 text must have no compaction footer:\n${text}`);
    assert.ok(!text.includes("more symbols omitted by --budget"), `Tier 0 text must have no budget footer:\n${text}`);
  });

  await t.test("Tier 1a (docs-trimmed): trims docs > 60 chars with '...', preserves short docs, truncated === false", async () => {
    // 36 fns * ~260 chars full (~2340 tok > 2000) -> trimmed ~120 chars (~1080 tok < 2000)
    const fx = buildSyntheticTsOutlineFixture({
      tag: "tier1a",
      fnCount: 36,
      docBody: longDoc190,
      firstShortDoc: true,
    });
    const unlimited = await mod.outlineWithExtractor(fx.extractor, {
      file: fx.file,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 0,
      budgetSpecified: true,
      depthSpecified: false,
    });
    assert.ok(
      Math.ceil(mod.formatOutlineText(unlimited.result, fx.dir).length / 4) > 2000,
      "rig sanity: Tier 1a fixture must exceed 2000 tokens uncompacted",
    );

    const out = await mod.outlineWithExtractor(fx.extractor, {
      file: fx.file,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 2000,
      budgetSpecified: false,
      depthSpecified: false,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.deepStrictEqual(r.compaction, { stage: "docs-trimmed", budgetTokens: 2000 });
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.omittedCount, 0);
    assert.strictEqual(r.symbols.length, 36);
    assert.strictEqual(r.symbols[0].doc, "Short doc summary.", "short doc <= 60 chars must stay intact");
    for (let i = 1; i < r.symbols.length; i += 1) {
      const doc = r.symbols[i].doc;
      assert.strictEqual(typeof doc, "string", `symbol[${i}] must retain trimmed doc`);
      assert.ok(doc.length <= 60, `symbol[${i}] trimmed doc must be <= 60 chars, got ${doc.length}: ${doc}`);
      assert.ok(doc.endsWith("..."), `symbol[${i}] trimmed doc must end with '...', got ${JSON.stringify(doc)}`);
    }

    const text = mod.formatOutlineText(r, fx.dir);
    assert.ok(Buffer.byteLength(text, "utf8") < SHELL_CAP_BYTES, `Tier 1a text must be < 10,240 bytes`);
    assert.match(text, /compacted.*2000/i, `Tier 1a text must include compaction footer:\n${text}`);
    assert.ok(!text.includes("more symbols omitted by --budget"), "Tier 1a must not emit truncation footer");
  });

  await t.test("Tier 1b (docs-omitted): drops docs completely when trimmed docs still exceed 2000 tokens, truncated === false", async () => {
    // 72 fns: Tier 1a ~72*154=11088 chars (~2772 tok > 2000), Tier 1b ~72*90=6480 chars (~1620 tok << 2000)
    const fx = buildSyntheticTsOutlineFixture({
      tag: "tier1b",
      fnCount: 72,
      docBody: longDoc190,
    });
    const out = await mod.outlineWithExtractor(fx.extractor, {
      file: fx.file,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 2000,
      budgetSpecified: false,
      depthSpecified: false,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.deepStrictEqual(r.compaction, { stage: "docs-omitted", budgetTokens: 2000 });
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.omittedCount, 0);
    assert.strictEqual(r.symbols.length, 72);
    for (const [idx, s] of r.symbols.entries()) {
      assert.strictEqual(s.doc, undefined, `Tier 1b symbol[${idx}] must omit doc, got ${JSON.stringify(s.doc)}`);
    }

    const text = mod.formatOutlineText(r, fx.dir);
    assert.ok(Buffer.byteLength(text, "utf8") < SHELL_CAP_BYTES, `Tier 1b text must be < 10,240 bytes`);
    assert.match(text, /compacted.*2000/i, `Tier 1b text must include compaction footer:\n${text}`);
    assert.ok(!text.includes("more symbols omitted by --budget"), "Tier 1b must not emit truncation footer");
  });

  await t.test("Tier 2 (depth-collapsed): collapses depth-2 children when depthSpecified === false, sets childCount on containers only", async () => {
    // 1 top-level fn + 15 classes * 15 methods = 225 children (241 symbols total).
    // Tier 1b (docs omitted, depth 2): ~14,500 chars (~3625 tok > 2000).
    // Tier 2 (collapsed): 16 top-level lines (~1000 chars ~250 tok < 2000).
    const fx = buildSyntheticTsOutlineFixture({
      tag: "tier2",
      fnCount: 1,
      classCount: 15,
      methodsPerClass: 15,
      docBody: longDoc190,
    });
    const out = await mod.outlineWithExtractor(fx.extractor, {
      file: fx.file,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 2000,
      budgetSpecified: false,
      depthSpecified: false,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.deepStrictEqual(r.compaction, {
      stage: "depth-collapsed",
      budgetTokens: 2000,
      collapsedChildren: 225,
    });
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.omittedCount, 0);
    assert.strictEqual(r.symbols.length, 16);

    // Leaf top-level function: no childCount, no doc.
    assert.strictEqual(r.symbols[0].kind, "function");
    assert.strictEqual(r.symbols[0].doc, undefined);
    assert.strictEqual(r.symbols[0].childCount, undefined);

    // Collapsed classes: children collapsed, childCount === 15, doc omitted.
    for (let i = 1; i < r.symbols.length; i += 1) {
      const cls = r.symbols[i];
      assert.strictEqual(cls.kind, "class");
      assert.strictEqual(cls.doc, undefined, `Tier 2 class[${i}] must omit doc`);
      assert.ok(!cls.children || cls.children.length === 0, `Tier 2 class[${i}] must collapse depth-2 children`);
      assert.strictEqual(cls.childCount, 15, `Tier 2 class[${i}] must carry childCount === 15`);
    }

    const text = mod.formatOutlineText(r, fx.dir);
    assert.ok(Buffer.byteLength(text, "utf8") < SHELL_CAP_BYTES, `Tier 2 text must be < 10,240 bytes`);
    assert.match(text, /compacted/i, `Tier 2 text must emit compaction footer:\n${text}`);
    assert.ok(!text.includes("processItem_00"), "Tier 2 text must not render collapsed depth-2 methods");
    assert.ok(!text.includes("more symbols omitted by --budget"), "Tier 2 must not emit truncation footer");
  });

  await t.test("Tier 3 (truncated after default compaction on 320-symbol file): stays < 10,240 bytes and emits BOTH compaction and --budget footers", async () => {
    // 200 fns + 20 classes * 6 methods = 320 total symbols (220 top-level).
    // Even collapsed, 220 top-level symbols ~14,500 chars (~3625 tok > 2000).
    const fx = buildSyntheticTsOutlineFixture({
      tag: "tier3",
      fnCount: 200,
      classCount: 20,
      methodsPerClass: 6,
      docBody: longDoc190,
      classesFirst: true,
    });
    const out = await mod.outlineWithExtractor(fx.extractor, {
      file: fx.file,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 2000,
      budgetSpecified: false,
      depthSpecified: false,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.ok(r.compaction && typeof r.compaction === "object", "Tier 3 after default compaction must emit compaction");
    assert.strictEqual(r.compaction.stage, "depth-collapsed");
    assert.strictEqual(r.compaction.budgetTokens, 2000);
    assert.ok(
      Number.isInteger(r.compaction.collapsedChildren) && r.compaction.collapsedChildren > 0,
      `Tier 3 must report collapsedChildren > 0, got ${JSON.stringify(r.compaction)}`,
    );
    assert.strictEqual(r.truncated, true);
    assert.ok(r.omittedCount > 0, `Tier 3 must omit trailing top-level symbols, got omittedCount=${r.omittedCount}`);
    assert.strictEqual(r.symbols.length + r.omittedCount, 220);

    const text = mod.formatOutlineText(r, fx.dir);
    assert.ok(
      Buffer.byteLength(text, "utf8") < SHELL_CAP_BYTES,
      `Tier 3 default outline must stay < ${SHELL_CAP_BYTES} bytes, got ${Buffer.byteLength(text, "utf8")}`,
    );
    assert.match(text, /compacted/i, `Tier 3 text must include compaction footer:\n${text}`);
    assert.ok(
      text.includes(`... (+${r.omittedCount} more symbols omitted by --budget)`),
      `Tier 3 text must include exact truncation footer (+${r.omittedCount}):\n${text}`,
    );
  });

  await t.test("Tier 3 clean 0-symbol truncation when even symbol 0 alone exceeds budget", async () => {
    const fx = buildSyntheticTsOutlineFixture({
      tag: "zero-fit",
      fnCount: 3,
      docBody: "",
      longSigPad: 80,
    });
    for (const budgetSpecified of [false, true]) {
      const out = await mod.outlineWithExtractor(fx.extractor, {
        file: fx.file,
        languageId: "typescript",
        exportedOnly: false,
        depth: 2,
        budget: 5,
        budgetSpecified,
        depthSpecified: false,
      });
      assert.strictEqual(out.status, "ok", `budgetSpecified=${budgetSpecified} must succeed cleanly`);
      assert.strictEqual(out.result.symbols.length, 0, `budgetSpecified=${budgetSpecified} must keep 0 symbols cleanly`);
      assert.strictEqual(out.result.truncated, true);
      assert.strictEqual(out.result.omittedCount, 3);
    }
  });
});

test("Section 1.3: explicit --depth 2 skips Tier 2 collapse; explicit --budget <n> preserves v83 contract without mutation; --budget 0 is strictly unlimited", async (t) => {
  const longDoc150 =
    "Processes shard metadata entries and enforces deterministic ordering guarantees across concurrent snapshots in the local write pipeline.";
  const fx = buildSyntheticTsOutlineFixture({
    tag: "flags",
    fnCount: 1,
    classCount: 15,
    methodsPerClass: 15,
    docBody: longDoc150,
  });

  const unlimitedOut = await mod.outlineWithExtractor(fx.extractor, {
    file: fx.file,
    languageId: "typescript",
    exportedOnly: false,
    depth: 2,
    budget: 0,
    budgetSpecified: true,
    depthSpecified: false,
  });
  assert.strictEqual(unlimitedOut.status, "ok");
  const unlimited = unlimitedOut.result;

  await t.test("--budget 0: strictly unlimited, compaction === undefined, truncated === false, omittedCount === 0", () => {
    assert.strictEqual(unlimited.compaction, undefined);
    assert.strictEqual(unlimited.truncated, false);
    assert.strictEqual(unlimited.omittedCount, 0);
    assert.strictEqual(unlimited.symbols.length, 16);
    assert.strictEqual(unlimited.symbols[0].doc, longDoc150);
    assert.strictEqual(unlimited.symbols[1].children.length, 15);
    assert.ok(
      Buffer.byteLength(mod.formatOutlineText(unlimited, fx.dir), "utf8") > SHELL_CAP_BYTES,
      "rig sanity: unlimited fixture must exceed 10,240 bytes",
    );
  });

  await t.test("explicit --depth 2 (depthSpecified: true) NEVER collapses depth-2 children; skips Tier 2 directly to Tier 3", async () => {
    const out = await mod.outlineWithExtractor(fx.extractor, {
      file: fx.file,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 2000,
      budgetSpecified: false,
      depthSpecified: true,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.ok(r.compaction && r.compaction.stage === "docs-omitted", `expected docs-omitted (never depth-collapsed), got ${JSON.stringify(r.compaction)}`);
    assert.strictEqual(r.compaction.collapsedChildren, undefined);
    assert.strictEqual(r.truncated, true);
    assert.ok(r.omittedCount > 0);
    assert.strictEqual(r.symbols.length + r.omittedCount, 16);
    const retainedClasses = r.symbols.filter((s) => s.kind === "class");
    assert.ok(retainedClasses.length >= 1, "rig sanity: at least 1 class retained under depthSpecified: true");
    for (const cls of retainedClasses) {
      assert.strictEqual(cls.children.length, 15, `explicit --depth 2 must keep all 15 children of ${cls.name}`);
      assert.strictEqual(cls.childCount, undefined, `explicit --depth 2 must not set childCount on ${cls.name}`);
    }
    const text = mod.formatOutlineText(r, fx.dir);
    assert.ok(Buffer.byteLength(text, "utf8") < SHELL_CAP_BYTES);
    assert.match(text, /compacted/i);
    assert.ok(text.includes(`... (+${r.omittedCount} more symbols omitted by --budget)`));
  });

  await t.test("explicit --budget 500 (budgetSpecified: true) NEVER mutates retained docs or children (exact v83 contract)", async () => {
    const out = await mod.outlineWithExtractor(fx.extractor, {
      file: fx.file,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 500,
      budgetSpecified: true,
      depthSpecified: false,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.strictEqual(r.compaction, undefined, `explicit --budget must omit compaction, got ${JSON.stringify(r.compaction)}`);
    assert.strictEqual(r.truncated, true);
    assert.ok(r.omittedCount > 0);
    assert.ok(r.symbols.length >= 1, "at least 1 top-level symbol must fit in 500 tokens");
    assert.strictEqual(r.symbols.length + r.omittedCount, unlimited.symbols.length);
    for (let i = 0; i < r.symbols.length; i += 1) {
      assert.deepStrictEqual(
        r.symbols[i],
        unlimited.symbols[i],
        `explicit --budget must keep retained symbol[${i}] byte-identical to unlimited outline (no doc/child mutation)`,
      );
    }

    const text = mod.formatOutlineText(r, fx.dir);
    assert.ok(!/compacted/i.test(text), `explicit --budget text must NOT emit compaction footer:\n${text}`);
    assert.ok(
      text.includes(`... (+${r.omittedCount} more symbols omitted by --budget)`),
      `explicit --budget text must emit exact --budget omission footer:\n${text}`,
    );
  });
});

test("Section 1.4 [CLI E2E TypeScript]: single-file default compaction, --budget 0, --depth 2, --budget 500, and multi-file batch shared budget (< 10,240 bytes)", async (t) => {
  await withIsolatedWorkspace("ol-ts", async (sb) => {
    linkTypeScript(sb.ws);
    const longDoc =
      "Coordinates deterministic shard checkpoint validation, enforces idempotent write ordering, and maintains monotonic cursor offsets across replicas.";

    const makeHugeTs = () => {
      const lines = [];
      for (let c = 0; c < 18; c += 1) {
        lines.push(`/** ${longDoc} */`);
        lines.push(`export class ShardManager_${String(c).padStart(2, "0")} {`);
        for (let m = 0; m < 10; m += 1) {
          lines.push(`  /** ${longDoc} */`);
          lines.push(`  public executeStep_${String(m).padStart(2, "0")}(token: string, seq: number): number {`);
          lines.push(`    return token.length + seq + ${m};`);
          lines.push("  }");
        }
        lines.push("}", "");
      }
      for (let f = 0; f < 40; f += 1) {
        lines.push(`/** ${longDoc} */`);
        lines.push(`export function standaloneHelper_${String(f).padStart(2, "0")}(arg: number): number {`);
        lines.push(`  return arg + ${f};`);
        lines.push("}", "");
      }
      return lines.join("\n");
    };

    const makeMediumTs = (prefix) => {
      const lines = [];
      for (let i = 0; i < 22; i += 1) {
        lines.push(`/** ${longDoc} */`);
        lines.push(`export function ${prefix}_stage_${String(i).padStart(2, "0")}(value: string, count: number): number {`);
        lines.push(`  return value.length + count + ${i};`);
        lines.push("}", "");
      }
      return lines.join("\n");
    };

    const smallTs = [
      "/** Tiny utility A. */",
      "export function tinyA(x: number): number { return x + 1; }",
      "",
      "/** Tiny utility B. */",
      "export function tinyB(x: number): number { return x + 2; }",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src"],
        },
        null,
        2,
      ),
      "src/huge.ts": makeHugeTs(),
      "src/small.ts": smallTs,
      "src/med1.ts": makeMediumTs("alpha"),
      "src/med2.ts": makeMediumTs("beta"),
      "src/med3.ts": makeMediumTs("gamma"),
    });

    // 1. Default single-file outline on huge.ts -> compacted, < 10,240 bytes
    const defJson = await runC80(["outline", "src/huge.ts", "--wait-ready", "30000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(defJson.status, 0, `default outline JSON failed: ${defJson.stdout}\n${defJson.stderr}`);
    assertValidEnvelope(defJson, "ts default outline", "outline");
    assert.strictEqual(defJson.json.ok, true);
    const defRes = defJson.json.result;
    assert.ok(defRes.compaction && typeof defRes.compaction === "object", `expected compaction on huge.ts, got ${JSON.stringify(defRes.compaction)}`);
    assert.strictEqual(defRes.compaction.budgetTokens, 2000);
    assert.strictEqual(defRes.compaction.stage, "depth-collapsed");
    assert.ok(defRes.compaction.collapsedChildren > 0);

    const defText = await runC80(["outline", "src/huge.ts"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(defText.status, 0);
    assert.ok(
      Buffer.byteLength(defText.stdout, "utf8") < SHELL_CAP_BYTES,
      `default CLI outline text must be < ${SHELL_CAP_BYTES} bytes, got ${Buffer.byteLength(defText.stdout, "utf8")}`,
    );
    assert.match(defText.stdout, /compacted/i);

    // 2. --budget 0 -> unlimited, > 10,240 bytes, zero compaction/truncation
    const unlimJson = await runC80(["outline", "src/huge.ts", "--budget", "0", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(unlimJson.status, 0);
    assertValidEnvelope(unlimJson, "ts unlimited outline", "outline");
    const unlimRes = unlimJson.json.result;
    assert.strictEqual(unlimRes.compaction, undefined);
    assert.strictEqual(unlimRes.truncated, false);
    assert.strictEqual(unlimRes.omittedCount, 0);
    assert.strictEqual(unlimRes.symbols.length, 58);

    const unlimText = await runC80(["outline", "src/huge.ts", "--budget", "0"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(unlimText.status, 0);
    assert.ok(
      Buffer.byteLength(unlimText.stdout, "utf8") > SHELL_CAP_BYTES,
      `rig sanity: --budget 0 text must exceed ${SHELL_CAP_BYTES} bytes, got ${Buffer.byteLength(unlimText.stdout, "utf8")}`,
    );

    // 3. Explicit --depth 2 -> never collapses depth-2 children
    const depth2Json = await runC80(["outline", "src/huge.ts", "--depth", "2", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(depth2Json.status, 0);
    assertValidEnvelope(depth2Json, "ts explicit --depth 2", "outline");
    const d2 = depth2Json.json.result;
    assert.ok(d2.compaction && d2.compaction.stage !== "depth-collapsed", `explicit --depth 2 must not collapse children; got ${JSON.stringify(d2.compaction)}`);
    assert.strictEqual(d2.truncated, true);
    assert.ok(d2.omittedCount > 0);
    const d2Classes = d2.symbols.filter((s) => s.kind === "class");
    assert.ok(d2Classes.length >= 1);
    for (const cls of d2Classes) {
      assert.strictEqual(cls.children.length, 10, `explicit --depth 2 must keep all 10 methods of ${cls.name}`);
    }

    // 4. Explicit --budget 1500 -> v83 contract (no compaction, retained symbols identical to --budget 0)
    const expBudgetJson = await runC80(["outline", "src/huge.ts", "--budget", "1500", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(expBudgetJson.status, 0);
    assertValidEnvelope(expBudgetJson, "ts explicit --budget 1500", "outline");
    const b1500 = expBudgetJson.json.result;
    assert.strictEqual(b1500.compaction, undefined);
    assert.strictEqual(b1500.truncated, true);
    assert.ok(b1500.omittedCount > 0);
    assert.ok(b1500.symbols.length >= 1);
    for (let i = 0; i < b1500.symbols.length; i += 1) {
      assert.deepStrictEqual(b1500.symbols[i], unlimRes.symbols[i]);
    }

    // 5. Multi-file batch: default budget stays < 10,240 bytes while small.ts stays untouched
    const batchFiles = ["src/small.ts", "src/med1.ts", "src/med2.ts", "src/med3.ts"];
    const batchUnlimText = await runC80(["outline", ...batchFiles, "--budget", "0"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(batchUnlimText.status, 0);
    assert.ok(
      Buffer.byteLength(batchUnlimText.stdout, "utf8") > SHELL_CAP_BYTES,
      `rig sanity: unlimited batch text must exceed ${SHELL_CAP_BYTES} bytes, got ${Buffer.byteLength(batchUnlimText.stdout, "utf8")}`,
    );

    const batchUnlimJson = await runC80(["outline", ...batchFiles, "--budget", "0", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(batchUnlimJson.status, 0);
    assertValidEnvelope(batchUnlimJson, "ts batch unlimited", "outline");
    for (const item of batchUnlimJson.json.result.results) {
      assert.strictEqual(item.ok, true);
      assert.strictEqual(item.result.compaction, undefined);
      assert.strictEqual(item.result.truncated, false);
      assert.strictEqual(item.result.omittedCount, 0);
    }

    const batchDefText = await runC80(["outline", ...batchFiles], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(batchDefText.status, 0);
    assert.ok(
      Buffer.byteLength(batchDefText.stdout, "utf8") < SHELL_CAP_BYTES,
      `default multi-file batch outline must stay < ${SHELL_CAP_BYTES} bytes, got ${Buffer.byteLength(batchDefText.stdout, "utf8")}`,
    );

    const batchDefJson = await runC80(["outline", ...batchFiles, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(batchDefJson.status, 0);
    assertValidEnvelope(batchDefJson, "ts batch default", "outline");
    const batchItems = batchDefJson.json.result.results;
    assert.strictEqual(batchItems.length, 4);
    const smallItem = batchItems[0].result;
    assert.strictEqual(smallItem.compaction, undefined, "small file in batch must stay uncompacted");
    assert.strictEqual(smallItem.truncated, false);
    assert.strictEqual(smallItem.symbols.length, 2);
    assert.strictEqual(smallItem.symbols[0].doc, "Tiny utility A.");
    assert.ok(
      batchItems.slice(1).some((it) => it.result.compaction !== undefined || it.result.truncated === true),
      "at least one larger file in batch must compact or truncate under shared 2000-token budget",
    );
  });
});

// ===========================================================================
// SECTION 2: Rust `#[cfg(...)]` Multi-Arm `c80 body`, Rust `c80 shape` Dedupe
//            & Workspace-Relative `shape` Headers
// ===========================================================================

test("Section 2.1: single-declaration symbols omit BodyResult.variants", async () => {
  const rsSrc = [
    "/// Single declaration doc.",
    '#[cfg(feature = "only-one")]',
    "pub fn single_arm(x: usize) -> usize {",
    "    x + 1",
    "}",
    "",
  ].join("\n");
  const { paths } = mkTmpWorkspace("body-single", { "src/lib.rs": rsSrc });
  const ex = {
    documentSymbols: async () => [sym("single_arm", 12, 0, 4, { defLine: 2, selChar: 7 })],
  };
  const out = await mod.bodyWithExtractor(ex, {
    file: paths["src/lib.rs"],
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "single_arm" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.variants,
    undefined,
    `single-declaration symbol must omit variants, got ${JSON.stringify(out.result.variants)}`,
  );
  assert.strictEqual(out.result.startLine, 1);
  assert.strictEqual(out.result.endLine, 5);
  assert.strictEqual(out.result.defLine, 3);
});

test("Section 2.2: Rust multi-arm #[cfg(...)] directly on declaration returns non-contiguous BodyVariant[], honors --no-doc & --max-lines per variant, and formats multi-variant text", async (t) => {
  const rsSrc = [
    "pub struct BatchLimits {", // L1
    "    pub max_bytes: usize,", // L2
    "}", // L3
    "", // L4
    "impl BatchLimits {", // L5
    "    /// Compute largest charge when recent-move is enabled.", // L6
    '    #[cfg(feature = "recent-move")]', // L7
    "    pub fn largest_charge(&self) -> usize {", // L8
    "        let doubled = self.max_bytes * 2;", // L9
    "        let capped = doubled.min(1024);", // L10
    "        capped", // L11
    "    }", // L12
    "", // L13
    "    /// Unrelated helper creating a real non-contiguous gap.", // L14
    "    pub fn gap_sentinel(&self) -> usize {", // L15
    "        999999", // L16
    "    }", // L17
    "", // L18
    "    /// Compute largest charge fallback.", // L19
    '    #[cfg(not(feature = "recent-move"))]', // L20
    "    pub fn largest_charge(&self) -> usize {", // L21
    "        self.max_bytes", // L22
    "    }", // L23
    "}", // L24
    "",
  ].join("\n");
  const diskLines = rsSrc.slice(0, -1).split("\n");
  const { dir, paths } = mkTmpWorkspace("rust-cfg-decl", { "src/limits.rs": rsSrc });
  const file = paths["src/limits.rs"];

  // Return the two arms in REVERSE order from LSP to prove ascending startLine sort.
  const ex = {
    documentSymbols: async () => [
      sym("BatchLimits", 23, 0, 2, { defLine: 0, selChar: 11 }),
      sym("impl BatchLimits", 19, 4, 23, {
        defLine: 4,
        selChar: 5,
        children: [
          sym("largest_charge", 6, 18, 22, { defLine: 20, selChar: 11 }),
          sym("gap_sentinel", 6, 13, 16, { defLine: 14, selChar: 11 }),
          sym("largest_charge", 6, 5, 11, { defLine: 7, selChar: 11 }),
        ],
      }),
    ],
  };

  await t.test("full multi-arm body + ascending startLine + zero fabricated contiguous lines + formatBodyText", async () => {
    const out = await mod.bodyWithExtractor(ex, {
      file,
      languageId: "rust",
      target: { kind: "symbol", symbolSpec: "BatchLimits::largest_charge" },
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(out.status, "ok", `expected ok for #[cfg] multi-arm, got ${JSON.stringify(out)}`);
    const r = out.result;
    assert.strictEqual(r.symbol, "BatchLimits::largest_charge");
    assert.strictEqual(r.kind, "method");
    assert.strictEqual(r.languageId, "rust");
    assert.strictEqual(r.file, file);
    assert.ok(Array.isArray(r.variants) && r.variants.length === 2, `expected 2 variants, got ${JSON.stringify(r.variants)}`);

    const [v0, v1] = r.variants;
    assert.strictEqual(v0.cfg, '#[cfg(feature = "recent-move")]');
    assert.strictEqual(v0.startLine, 6);
    assert.strictEqual(v0.endLine, 12);
    assert.strictEqual(v0.defLine, 8);
    assert.strictEqual(v0.totalSymbolLines, 7);
    assert.strictEqual(v0.truncated, false);
    assert.strictEqual(v0.body, diskLines.slice(5, 12).join("\n"));

    assert.strictEqual(v1.cfg, '#[cfg(not(feature = "recent-move"))]');
    assert.strictEqual(v1.startLine, 19);
    assert.strictEqual(v1.endLine, 23);
    assert.strictEqual(v1.defLine, 21);
    assert.strictEqual(v1.totalSymbolLines, 5);
    assert.strictEqual(v1.truncated, false);
    assert.strictEqual(v1.body, diskLines.slice(18, 23).join("\n"));

    // Top-level fields mirror variants[0] so startLine..endLine ALWAYS matches body.split("\n").length!
    assert.strictEqual(r.startLine, v0.startLine);
    assert.strictEqual(r.endLine, v0.endLine);
    assert.strictEqual(r.defLine, v0.defLine);
    assert.strictEqual(r.body, v0.body);
    assert.strictEqual(r.endLine - r.startLine + 1, r.body.split("\n").length);
    assert.strictEqual(r.totalSymbolLines, 12);
    assert.strictEqual(r.truncated, false);
    assert.ok(!v0.body.includes("gap_sentinel") && !v1.body.includes("gap_sentinel"));

    // formatBodyText multi-variant rendering
    const text = mod.formatBodyText(r, dir);
    const textLines = text.split("\n");
    assert.strictEqual(
      textLines[0],
      "BatchLimits::largest_charge (method, rust, 2 #[cfg] variants) in src/limits.rs",
    );
    assert.ok(
      text.includes('--- #[cfg(feature = "recent-move")] (src/limits.rs:6-12) ---'),
      `missing variant 0 section header:\n${text}`,
    );
    assert.ok(
      text.includes('--- #[cfg(not(feature = "recent-move"))] (src/limits.rs:19-23) ---'),
      `missing variant 1 section header:\n${text}`,
    );
    assert.ok(!text.includes("gap_sentinel"), `gap helper must never appear in multi-variant text:\n${text}`);
    // Verify real non-contiguous 1-based line numbers on both arms
    assert.match(text, /^\s*6 \|     \/\/\/ Compute largest charge when recent-move is enabled\.$/m);
    assert.match(text, /^\s*12 \|     \}$/m);
    assert.match(text, /^\s*19 \|     \/\/\/ Compute largest charge fallback\.$/m);
    assert.match(text, /^\s*23 \|     \}$/m);
    assert.ok(!/^\s*15 \|/m.test(text), "must never fabricate gap line 15");
  });

  await t.test("--no-doc strips /// comments per variant while preserving #[cfg(...)] lines", async () => {
    const out = await mod.bodyWithExtractor(ex, {
      file,
      languageId: "rust",
      target: { kind: "symbol", symbolSpec: "BatchLimits::largest_charge" },
      noDoc: true,
      maxLines: 0,
    });
    assert.strictEqual(out.status, "ok");
    const [v0, v1] = out.result.variants;
    assert.strictEqual(v0.startLine, 7);
    assert.strictEqual(v0.endLine, 12);
    assert.strictEqual(v0.totalSymbolLines, 6);
    assert.ok(v0.body.includes('#[cfg(feature = "recent-move")]'), "variant 0 must keep #[cfg] under --no-doc");
    assert.ok(!v0.body.includes("///"), "variant 0 must strip /// doc under --no-doc");

    assert.strictEqual(v1.startLine, 20);
    assert.strictEqual(v1.endLine, 23);
    assert.strictEqual(v1.totalSymbolLines, 4);
    assert.ok(v1.body.includes('#[cfg(not(feature = "recent-move"))]'), "variant 1 must keep #[cfg] under --no-doc");
    assert.ok(!v1.body.includes("///"), "variant 1 must strip /// doc under --no-doc");
    assert.strictEqual(out.result.totalSymbolLines, 10);
  });

  await t.test("--max-lines 5 applies independently per variant (truncates 7-line arm 0, keeps 5-line arm 1 untruncated)", async () => {
    const out = await mod.bodyWithExtractor(ex, {
      file,
      languageId: "rust",
      target: { kind: "symbol", symbolSpec: "BatchLimits::largest_charge" },
      noDoc: false,
      maxLines: 5,
    });
    assert.strictEqual(out.status, "ok");
    const [v0, v1] = out.result.variants;
    assert.strictEqual(v0.truncated, true);
    assert.strictEqual(v0.startLine, 6);
    assert.strictEqual(v0.endLine, 10);
    assert.strictEqual(v0.totalSymbolLines, 7);
    assert.strictEqual(v0.body.split("\n").length, 5);

    assert.strictEqual(v1.truncated, false);
    assert.strictEqual(v1.startLine, 19);
    assert.strictEqual(v1.endLine, 23);
    assert.strictEqual(v1.totalSymbolLines, 5);
    assert.strictEqual(v1.body.split("\n").length, 5);

    assert.strictEqual(out.result.truncated, true);
    assert.strictEqual(out.result.totalSymbolLines, 12);
    assert.strictEqual(out.result.endLine - out.result.startLine + 1, out.result.body.split("\n").length);
  });
});

test("Section 2.3: Rust multi-arm #[cfg(...)] on enclosing impl block and enclosing mod block are admitted", async (t) => {
  await t.test("enclosing #[cfg(...)] on impl blocks", async () => {
    const rsSrc = [
      "pub struct Backend;", // L1
      "", // L2
      '#[cfg(target_os = "linux")]', // L3
      "impl Backend {", // L4
      "    pub fn open(&self) -> i32 {", // L5
      "        1", // L6
      "    }", // L7
      "}", // L8
      "", // L9
      '#[cfg(not(target_os = "linux"))]', // L10
      "impl Backend {", // L11
      "    pub fn open(&self) -> i32 {", // L12
      "        2", // L13
      "    }", // L14
      "}", // L15
      "",
    ].join("\n");
    const { paths } = mkTmpWorkspace("rust-cfg-impl", { "src/backend.rs": rsSrc });
    const ex = {
      documentSymbols: async () => [
        sym("Backend", 23, 0, 0, { defLine: 0, selChar: 11 }),
        sym("impl Backend", 19, 2, 7, {
          defLine: 3,
          selChar: 5,
          children: [sym("open", 6, 4, 6, { defLine: 4, selChar: 11 })],
        }),
        sym("impl Backend", 19, 9, 14, {
          defLine: 10,
          selChar: 5,
          children: [sym("open", 6, 11, 13, { defLine: 11, selChar: 11 })],
        }),
      ],
    };
    const out = await mod.bodyWithExtractor(ex, {
      file: paths["src/backend.rs"],
      languageId: "rust",
      target: { kind: "symbol", symbolSpec: "Backend::open" },
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(out.status, "ok", `enclosing impl #[cfg] must succeed, got ${JSON.stringify(out)}`);
    assert.strictEqual(out.result.variants.length, 2);
    assert.strictEqual(out.result.variants[0].cfg, '#[cfg(target_os = "linux")]');
    assert.strictEqual(out.result.variants[0].startLine, 5);
    assert.strictEqual(out.result.variants[0].endLine, 7);
    assert.strictEqual(out.result.variants[1].cfg, '#[cfg(not(target_os = "linux"))]');
    assert.strictEqual(out.result.variants[1].startLine, 12);
    assert.strictEqual(out.result.variants[1].endLine, 14);
  });

  await t.test("enclosing #[cfg(...)] on mod blocks", async () => {
    const rsSrc = [
      "#[cfg(unix)]", // L1
      "pub mod platform {", // L2
      "    pub fn init() -> i32 {", // L3
      "        10", // L4
      "    }", // L5
      "}", // L6
      "", // L7
      "#[cfg(windows)]", // L8
      "pub mod platform {", // L9
      "    pub fn init() -> i32 {", // L10
      "        20", // L11
      "    }", // L12
      "}", // L13
      "",
    ].join("\n");
    const { paths } = mkTmpWorkspace("rust-cfg-mod", { "src/platform.rs": rsSrc });
    const ex = {
      documentSymbols: async () => [
        sym("platform", 2, 0, 5, {
          defLine: 1,
          selChar: 8,
          children: [sym("init", 12, 2, 4, { defLine: 2, selChar: 11 })],
        }),
        sym("platform", 2, 7, 12, {
          defLine: 8,
          selChar: 8,
          children: [sym("init", 12, 9, 11, { defLine: 9, selChar: 11 })],
        }),
      ],
    };
    const out = await mod.bodyWithExtractor(ex, {
      file: paths["src/platform.rs"],
      languageId: "rust",
      target: { kind: "symbol", symbolSpec: "platform::init" },
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(out.status, "ok", `enclosing mod #[cfg] must succeed, got ${JSON.stringify(out)}`);
    assert.strictEqual(out.result.variants.length, 2);
    assert.strictEqual(out.result.variants[0].cfg, "#[cfg(unix)]");
    assert.strictEqual(out.result.variants[0].defLine, 3);
    assert.strictEqual(out.result.variants[1].cfg, "#[cfg(windows)]");
    assert.strictEqual(out.result.variants[1].defLine, 10);
  });
});

test("Section 2.4: table-driven strict refusals (cfg_attr, mixed arms, cross-type qualifiedName collision, non-Rust) still return status === 'ambiguous'", async () => {
  const rows = [
    {
      name: "both arms have #[cfg_attr(...)] (explicitly excluded)",
      rel: "src/cfg_attr_both.rs",
      languageId: "rust",
      symbolSpec: "S::run",
      src: [
        "pub struct S;",
        "impl S {",
        "    #[cfg_attr(test, allow(dead_code))]",
        "    pub fn run(&self) -> i32 { 1 }",
        "    #[cfg_attr(not(test), inline)]",
        "    pub fn run(&self) -> i32 { 2 }",
        "}",
        "",
      ].join("\n"),
      symbols: [
        sym("S", 23, 0, 0, { defLine: 0, selChar: 11 }),
        sym("impl S", 19, 1, 6, {
          defLine: 1,
          selChar: 5,
          children: [
            sym("run", 6, 2, 3, { defLine: 3, selChar: 11 }),
            sym("run", 6, 4, 5, { defLine: 5, selChar: 11 }),
          ],
        }),
      ],
    },
    {
      name: "one arm #[cfg(...)] and one arm #[cfg_attr(...)]",
      rel: "src/cfg_vs_cfg_attr.rs",
      languageId: "rust",
      symbolSpec: "S::run",
      src: [
        "pub struct S;",
        "impl S {",
        '    #[cfg(feature = "a")]',
        "    pub fn run(&self) -> i32 { 1 }",
        '    #[cfg_attr(feature = "b", inline)]',
        "    pub fn run(&self) -> i32 { 2 }",
        "}",
        "",
      ].join("\n"),
      symbols: [
        sym("S", 23, 0, 0, { defLine: 0, selChar: 11 }),
        sym("impl S", 19, 1, 6, {
          defLine: 1,
          selChar: 5,
          children: [
            sym("run", 6, 2, 3, { defLine: 3, selChar: 11 }),
            sym("run", 6, 4, 5, { defLine: 5, selChar: 11 }),
          ],
        }),
      ],
    },
    {
      name: "mixed arms (one #[cfg(...)], one unguarded)",
      rel: "src/mixed.rs",
      languageId: "rust",
      symbolSpec: "S::run",
      src: [
        "pub struct S;",
        "impl S {",
        '    #[cfg(feature = "a")]',
        "    pub fn run(&self) -> i32 { 1 }",
        "    pub fn run(&self) -> i32 { 2 }",
        "}",
        "",
      ].join("\n"),
      symbols: [
        sym("S", 23, 0, 0, { defLine: 0, selChar: 11 }),
        sym("impl S", 19, 1, 5, {
          defLine: 1,
          selChar: 5,
          children: [
            sym("run", 6, 2, 3, { defLine: 3, selChar: 11 }),
            sym("run", 6, 4, 4, { defLine: 4, selChar: 11 }),
          ],
        }),
      ],
    },
    {
      name: "cross-type collision (Alpha::run vs Beta::run both with #[cfg(...)])",
      rel: "src/cross_type.rs",
      languageId: "rust",
      symbolSpec: "run",
      src: [
        "pub struct Alpha;",
        "pub struct Beta;",
        "impl Alpha {",
        '    #[cfg(feature = "a")]',
        "    pub fn run(&self) -> i32 { 1 }",
        "}",
        "impl Beta {",
        '    #[cfg(feature = "b")]',
        "    pub fn run(&self) -> i32 { 2 }",
        "}",
        "",
      ].join("\n"),
      symbols: [
        sym("Alpha", 23, 0, 0, { defLine: 0, selChar: 11 }),
        sym("Beta", 23, 1, 1, { defLine: 1, selChar: 11 }),
        sym("impl Alpha", 19, 2, 5, {
          defLine: 2,
          selChar: 5,
          children: [sym("run", 6, 3, 4, { defLine: 4, selChar: 11 })],
        }),
        sym("impl Beta", 19, 6, 9, {
          defLine: 6,
          selChar: 5,
          children: [sym("run", 6, 7, 8, { defLine: 8, selChar: 11 })],
        }),
      ],
    },
    {
      name: "non-Rust (TypeScript) duplicate methods never trigger Rust #[cfg] merge",
      rel: "src/non_rust.ts",
      languageId: "typescript",
      symbolSpec: "run",
      src: [
        "export class A {",
        '  // #[cfg(feature = "a")]',
        "  run(): number { return 1; }",
        "}",
        "export class B {",
        '  // #[cfg(not(feature = "a"))]',
        "  run(): number { return 2; }",
        "}",
        "",
      ].join("\n"),
      symbols: [
        sym("A", 5, 0, 3, { defLine: 0, selChar: 13, children: [sym("run", 6, 2, 2, { defLine: 2, selChar: 2 })] }),
        sym("B", 5, 4, 7, { defLine: 4, selChar: 13, children: [sym("run", 6, 6, 6, { defLine: 6, selChar: 2 })] }),
      ],
    },
  ];

  for (const row of rows) {
    const { paths } = mkTmpWorkspace("cfg-refusal", { [row.rel]: row.src });
    const ex = { documentSymbols: async () => row.symbols };
    const out = await mod.bodyWithExtractor(ex, {
      file: paths[row.rel],
      languageId: row.languageId,
      target: { kind: "symbol", symbolSpec: row.symbolSpec },
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(
      out.status,
      "ambiguous",
      `row [${row.name}]: expected status === "ambiguous", got ${JSON.stringify(out)}`,
    );
    assert.ok(
      Array.isArray(out.candidates) && out.candidates.length >= 2,
      `row [${row.name}]: expected >= 2 ambiguous candidates, got ${JSON.stringify(out)}`,
    );
  }
});

test("Section 2.5: Rust c80 shape deduplicates identical trimmed method signatures preserving first-seen order while keeping distinct C# overloads intact", async (t) => {
  await t.test("Rust duplicate #[cfg] methods collapse to one in first-seen order", async () => {
    const rsSrc = [
      "pub struct BatchLimits {",
      "    pub max_bytes: usize,",
      "}",
      "",
    ].join("\n");
    const { dir, paths } = mkTmpWorkspace("shape-rust-dedupe", { "src/lib.rs": rsSrc });
    const uri = pathToFileURL(paths["src/lib.rs"]).href;
    const cursor = { uri, line: 0, character: 11 };

    const fakeRustEx = {
      completeMembers: async () => [],
      hoverSurface: async () => ({ signature: "pub struct BatchLimits {\n    pub max_bytes: usize,\n}" }),
      example: async () => undefined,
      qualifyImport: async () => undefined,
      definition: async () => ({
        uri,
        range: { startLine: 0, startCharacter: 11, endLine: 0, endCharacter: 22 },
      }),
      membersOfType: async () => [
        { name: "max_bytes", kind: "field", signature: "pub max_bytes: usize" },
        { name: "largest_charge", kind: "method", signature: "fn largest_charge(self) -> QueuedBodyBytes" },
        { name: "max_charge", kind: "method", signature: "fn max_charge(&self) -> usize" },
        { name: "largest_charge", kind: "method", signature: "  fn largest_charge(self) -> QueuedBodyBytes  " },
        { name: "reset", kind: "method", signature: "fn reset(&mut self)" },
      ],
    };

    const out = await mod.shapeWithExtractor(
      fakeRustEx,
      "rust",
      { typeName: "BatchLimits", languageId: "rust", targetFile: paths["src/lib.rs"], budget: 4000, projectRoot: dir },
      async () => ({ status: "ok", cursor }),
    );
    assert.strictEqual(out.status, "ok");
    const block = out.shape.block;
    assert.strictEqual(
      countOccurrences(block, "largest_charge(self) -> QueuedBodyBytes"),
      1,
      `duplicate Rust method must appear exactly once in shape.block; got:\n${block}`,
    );
    const idxLargest = block.indexOf("largest_charge(self) -> QueuedBodyBytes");
    const idxMax = block.indexOf("max_charge(&self) -> usize");
    const idxReset = block.indexOf("reset(&mut self)");
    assert.ok(
      idxLargest >= 0 && idxMax > idxLargest && idxReset > idxMax,
      `dedupe must preserve first-seen method order (largest_charge < max_charge < reset); got:\n${block}`,
    );
  });

  await t.test("distinct C# overloads Process(int) and Process(string) remain untouched", async () => {
    const csSrc = [
      "namespace Demo;",
      "public class Processor {",
      "    public int Id { get; set; }",
      "}",
      "",
    ].join("\n");
    const { dir, paths } = mkTmpWorkspace("shape-cs-overload", { "Processor.cs": csSrc });
    const uri = pathToFileURL(paths["Processor.cs"]).href;
    const cursor = { uri, line: 1, character: 13 };

    const fakeCsEx = {
      completeMembers: async () => [],
      hoverSurface: async () => ({ signature: "public class Processor" }),
      example: async () => undefined,
      qualifyImport: async () => undefined,
      definition: async () => ({
        uri,
        range: { startLine: 1, startCharacter: 13, endLine: 1, endCharacter: 22 },
      }),
      membersOfType: async () => [
        { name: "Id", kind: "field", signature: "Id : int" },
        { name: "Process", kind: "method", signature: "void Process(int value)" },
        { name: "Process", kind: "method", signature: "void Process(string label)" },
      ],
    };

    const out = await mod.shapeWithExtractor(
      fakeCsEx,
      "csharp",
      { typeName: "Processor", languageId: "csharp", targetFile: paths["Processor.cs"], budget: 4000, projectRoot: dir },
      async () => ({ status: "ok", cursor }),
    );
    assert.strictEqual(out.status, "ok");
    const block = out.shape.block;
    assert.strictEqual(countOccurrences(block, "void Process(int value)"), 1, `missing int overload:\n${block}`);
    assert.strictEqual(countOccurrences(block, "void Process(string label)"), 1, `missing string overload:\n${block}`);
  });
});

test("Section 2.6: workspace-relative formatShapeText(shape, workspaceRoot?) (1-arg vs 2-arg, out-of-workspace sibling prefix, batch) and CLI E2E c80 shape", async (t) => {
  await t.test("pure formatShapeText & buildBatchShapeOutcome contract", () => {
    const parentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c85-shp-rel-")));
    tmpDirs.push(parentDir);
    const wsRoot = path.join(parentDir, "ws");
    const extRoot = path.join(parentDir, "ws-external");
    writeFiles(wsRoot, { "src/models.ts": "export interface Order { id: string; }\n" });
    writeFiles(extRoot, { "ext.ts": "export interface ExtType { ok: boolean; }\n" });
    const inWsAbs = fs.realpathSync(path.join(wsRoot, "src/models.ts"));
    const outWsAbs = fs.realpathSync(path.join(extRoot, "ext.ts"));

    const inWsShape = {
      typeName: "Order",
      languageId: "typescript",
      definedIn: inWsAbs,
      definedLine: 12,
      defs: [{ name: "Order", def: "interface Order {\n  id: string;\n}" }],
      block: "interface Order {\n  id: string;\n}",
      dropped: [],
      droppedBy: [],
    };
    const outWsShape = {
      typeName: "ExtType",
      languageId: "typescript",
      definedIn: outWsAbs,
      definedLine: 7,
      defs: [{ name: "ExtType", def: "interface ExtType {\n  ok: boolean;\n}" }],
      block: "interface ExtType {\n  ok: boolean;\n}",
      dropped: [],
      droppedBy: [],
    };

    // 1-arg preserves shape.definedIn verbatim
    assert.strictEqual(
      mod.formatShapeText(inWsShape).split("\n")[0],
      `Order (typescript) in ${inWsAbs}:12`,
      "1-arg formatShapeText must keep shape.definedIn verbatim",
    );

    // 2-arg in-workspace formats relative
    assert.strictEqual(
      mod.formatShapeText(inWsShape, wsRoot).split("\n")[0],
      "Order (typescript) in src/models.ts:12",
      "2-arg formatShapeText must format in-workspace definedIn as workspace-relative",
    );

    // 2-arg out-of-workspace (tricky sibling prefix ws-external!) stays canonical absolute
    assert.strictEqual(
      mod.formatShapeText(outWsShape, wsRoot).split("\n")[0],
      `ExtType (typescript) in ${outWsAbs}:7`,
      "2-arg formatShapeText must keep out-of-workspace sibling-prefix definedIn canonical absolute",
    );

    // buildBatchShapeOutcome uses workspace-relative text header while keeping canonical absolute JSON definedIn
    const batch = mod.buildBatchShapeOutcome({
      rawItems: [{ typeName: "Order", status: "ok", shape: inWsShape }],
      languageId: "typescript",
      projectRoot: wsRoot,
      workspaceRoot: wsRoot,
      started: Date.now(),
    });
    assert.strictEqual(batch.exitCode, 0);
    assert.strictEqual(batch.text.split("\n")[0], "Order (typescript) in src/models.ts:12");
    assert.strictEqual(batch.envelope.result.results[0].result.definedIn, inWsAbs);
  });

  await t.test("CLI E2E c80 shape text uses workspace-relative header while --json preserves canonical absolute definedIn", async () => {
    await withIsolatedWorkspace("shp-cli", async (sb) => {
      linkTypeScript(sb.ws);
      const modelsSrc = [
        "// Models",
        "",
        "export interface Invoice {",
        "  id: string;",
        "  cents: number;",
        "}",
        "",
      ].join("\n");
      writeFiles(sb.ws, {
        "tsconfig.json": JSON.stringify(
          {
            compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
            include: ["src"],
          },
          null,
          2,
        ),
        "src/domain/models.ts": modelsSrc,
      });
      const expectedLine = lineOf(modelsSrc, /^export interface Invoice/);
      const expectedAbs = fs.realpathSync(path.join(sb.ws, "src/domain/models.ts"));

      const jsonRes = await runC80(["shape", "Invoice", "--lang", "typescript", "--wait-ready", "30000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assert.strictEqual(jsonRes.status, 0, `c80 shape JSON failed: ${jsonRes.stdout}\n${jsonRes.stderr}`);
      assertValidEnvelope(jsonRes, "cli shape json", "shape");
      assert.strictEqual(jsonRes.json.result.definedIn, expectedAbs);
      assert.strictEqual(jsonRes.json.result.definedLine, expectedLine);

      const textRes = await runC80(["shape", "Invoice", "--lang", "typescript"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(textRes.status, 0);
      assert.strictEqual(
        textRes.stdout.split(/\r?\n/)[0].trim(),
        `Invoice (typescript) in src/domain/models.ts:${expectedLine}`,
        `CLI shape text header must be workspace-relative; got:\n${textRes.stdout}`,
      );
    });
  });
});

// ===========================================================================
// SECTION 3: Production-First `c80 callers` & `c80 pack`, `--no-tests`,
//            High-Fan-In Fix, and `pack` Shell-Safe Defaults
// ===========================================================================

function mkCallItem(name, fileAbs, rangeStart0, rangeEnd0, selLine0, selChar0 = 0) {
  return {
    name,
    kind: 12,
    uri: pathToFileURL(fileAbs).href,
    range: mkRange(rangeStart0, 0, rangeEnd0, 1),
    selectionRange: mkRange(selLine0, selChar0, selLine0, selChar0 + name.length),
  };
}

function mkIncoming(fromItem, callLine0, callChar0 = 4) {
  return {
    from: fromItem,
    fromRanges: [mkRange(callLine0, callChar0, callLine0, callChar0 + 6)],
  };
}

test("Section 3.1: table-driven test-caller classification across all 5 languages (Rust including post-#[cfg(test)] brace-balance, Go, TS/JS, Python, C#)", async () => {
  const rustLibSrc = [
    "pub fn target_fn() -> i32 { 1 }", // L0
    "", // L1
    "#[test]", // L2
    "fn attr_test() {", // L3
    "    let _ = target_fn();", // L4
    "}", // L5
    "", // L6
    "#[tokio::test]", // L7
    "async fn tokio_attr_test() {", // L8
    "    let _ = target_fn();", // L9
    "}", // L10
    "", // L11
    "#[test_case(1)]", // L12
    "fn test_case_attr() {", // L13
    "    let _ = target_fn();", // L14
    "}", // L15
    "", // L16
    "#[cfg(test)]", // L17
    "mod tests {", // L18
    "    use super::*;", // L19
    "    fn helper_inside_cfg_test() {", // L20
    "        if true {", // L21
    "            let _ = target_fn();", // L22
    "        }", // L23
    "    }", // L24
    "}", // L25
    "", // L26
    "pub fn prod_after_cfg_test_mod() -> i32 {", // L27
    "    target_fn()", // L28
    "}", // L29
    "",
  ].join("\n");

  const languageRows = [
    {
      name: "Rust (attributes, #[cfg(test)] mod helper, brace-balanced post-mod prod fn, /tests/, tests.rs, *_test.rs, *_tests.rs)",
      languageId: "rust",
      targetRel: "src/lib.rs",
      targetName: "target_fn",
      targetLine0: 0,
      targetSelChar0: 7,
      files: {
        "src/lib.rs": rustLibSrc,
        "tests/integration.rs": "fn integ_helper() {\n    let _ = target_fn();\n}\n",
        "src/tests.rs": "fn unit_tests_rs_helper() {\n    let _ = target_fn();\n}\n",
        "src/foo_test.rs": "fn foo_test_helper() {\n    let _ = target_fn();\n}\n",
        "src/bar_tests.rs": "fn bar_tests_helper() {\n    let _ = target_fn();\n}\n",
        "src/engine.rs": "pub fn prod_engine() -> i32 {\n    target_fn()\n}\n",
      },
      callers: [
        { name: "attr_test", rel: "src/lib.rs", rangeStart0: 2, rangeEnd0: 5, selLine0: 3, callLine0: 4, expectIsTest: true },
        { name: "tokio_attr_test", rel: "src/lib.rs", rangeStart0: 7, rangeEnd0: 10, selLine0: 8, callLine0: 9, expectIsTest: true },
        { name: "test_case_attr", rel: "src/lib.rs", rangeStart0: 12, rangeEnd0: 15, selLine0: 13, callLine0: 14, expectIsTest: true },
        { name: "helper_inside_cfg_test", rel: "src/lib.rs", rangeStart0: 20, rangeEnd0: 24, selLine0: 20, callLine0: 22, expectIsTest: true },
        { name: "prod_after_cfg_test_mod", rel: "src/lib.rs", rangeStart0: 27, rangeEnd0: 29, selLine0: 27, callLine0: 28, expectIsTest: false },
        { name: "integ_helper", rel: "tests/integration.rs", rangeStart0: 0, rangeEnd0: 2, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "unit_tests_rs_helper", rel: "src/tests.rs", rangeStart0: 0, rangeEnd0: 2, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "foo_test_helper", rel: "src/foo_test.rs", rangeStart0: 0, rangeEnd0: 2, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "bar_tests_helper", rel: "src/bar_tests.rs", rangeStart0: 0, rangeEnd0: 2, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "prod_engine", rel: "src/engine.rs", rangeStart0: 0, rangeEnd0: 2, selLine0: 0, callLine0: 1, expectIsTest: false },
      ],
    },
    {
      name: "Go (*_test.go Test* and non-Test helper vs non-test .go)",
      languageId: "go",
      targetRel: "pkg/core.go",
      targetName: "Run",
      targetLine0: 1,
      targetSelChar0: 5,
      files: {
        "pkg/core.go": "package pkg\nfunc Run() int { return 1 }\n",
        "pkg/core_test.go": [
          "package pkg",
          "func TestRun() {",
          "    _ = Run()",
          "}",
          "func setupFixtureHelper() {",
          "    _ = Run()",
          "}",
          "",
        ].join("\n"),
        "pkg/handler.go": "package pkg\nfunc Handle() int {\n    return Run()\n}\n",
      },
      callers: [
        { name: "TestRun", rel: "pkg/core_test.go", rangeStart0: 1, rangeEnd0: 3, selLine0: 1, callLine0: 2, expectIsTest: true },
        { name: "setupFixtureHelper", rel: "pkg/core_test.go", rangeStart0: 4, rangeEnd0: 6, selLine0: 4, callLine0: 5, expectIsTest: true },
        { name: "Handle", rel: "pkg/handler.go", rangeStart0: 1, rangeEnd0: 3, selLine0: 1, callLine0: 2, expectIsTest: false },
      ],
    },
    {
      name: "TypeScript/JS (__tests__/, test/, tests/, spec/, *.test.ts, *.spec.tsx, *.test.cjs, *.spec.mjs vs src/foo.ts and src/contest.ts)",
      languageId: "typescript",
      targetRel: "src/target.ts",
      targetName: "calc",
      targetLine0: 0,
      targetSelChar0: 16,
      files: {
        "src/target.ts": "export function calc(): number { return 1; }\n",
        "src/__tests__/helper.ts": "export function inDunderTests() { return calc(); }\n",
        "test/runner.ts": "export function inTestDir() { return calc(); }\n",
        "tests/util.js": "function inTestsDir() { return calc(); }\n",
        "spec/suite.ts": "export function inSpecDir() { return calc(); }\n",
        "src/service.test.ts": "export function dotTestTs() { return calc(); }\n",
        "src/widget.spec.tsx": "export function dotSpecTsx() { return calc(); }\n",
        "src/cli.test.cjs": "function dotTestCjs() { return calc(); }\n",
        "src/mod.spec.mjs": "export function dotSpecMjs() { return calc(); }\n",
        "src/foo.ts": "export function prodFoo() { return calc(); }\n",
        "src/contest.ts": "export function prodContest() { return calc(); }\n",
      },
      callers: [
        { name: "inDunderTests", rel: "src/__tests__/helper.ts", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: true },
        { name: "inTestDir", rel: "test/runner.ts", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: true },
        { name: "inTestsDir", rel: "tests/util.js", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: true },
        { name: "inSpecDir", rel: "spec/suite.ts", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: true },
        { name: "dotTestTs", rel: "src/service.test.ts", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: true },
        { name: "dotSpecTsx", rel: "src/widget.spec.tsx", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: true },
        { name: "dotTestCjs", rel: "src/cli.test.cjs", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: true },
        { name: "dotSpecMjs", rel: "src/mod.spec.mjs", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: true },
        { name: "prodFoo", rel: "src/foo.ts", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: false },
        { name: "prodContest", rel: "src/contest.ts", rangeStart0: 0, rangeEnd0: 0, selLine0: 0, callLine0: 0, expectIsTest: false },
      ],
    },
    {
      name: "Python (test/, tests/, test_*.py, *_test.py, conftest.py vs src/app.py)",
      languageId: "python",
      targetRel: "src/core.py",
      targetName: "compute",
      targetLine0: 0,
      targetSelChar0: 4,
      files: {
        "src/core.py": "def compute() -> int:\n    return 1\n",
        "test/helpers.py": "def helper_in_test_dir():\n    return compute()\n",
        "tests/helpers.py": "def helper_in_tests_dir():\n    return compute()\n",
        "pkg/test_core.py": "def helper_prefix_test():\n    return compute()\n",
        "pkg/core_test.py": "def helper_suffix_test():\n    return compute()\n",
        "pkg/conftest.py": "def fixture_conftest():\n    return compute()\n",
        "src/app.py": "def prod_app():\n    return compute()\n",
      },
      callers: [
        { name: "helper_in_test_dir", rel: "test/helpers.py", rangeStart0: 0, rangeEnd0: 1, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "helper_in_tests_dir", rel: "tests/helpers.py", rangeStart0: 0, rangeEnd0: 1, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "helper_prefix_test", rel: "pkg/test_core.py", rangeStart0: 0, rangeEnd0: 1, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "helper_suffix_test", rel: "pkg/core_test.py", rangeStart0: 0, rangeEnd0: 1, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "fixture_conftest", rel: "pkg/conftest.py", rangeStart0: 0, rangeEnd0: 1, selLine0: 0, callLine0: 1, expectIsTest: true },
        { name: "prod_app", rel: "src/app.py", rangeStart0: 0, rangeEnd0: 1, selLine0: 0, callLine0: 1, expectIsTest: false },
      ],
    },
    {
      name: "C# (*Tests/, *Test/, *Tests.cs, *Test.cs, [Fact]/[Theory]/[Test]/[TestMethod] vs src/Service.cs)",
      languageId: "csharp",
      targetRel: "src/Target.cs",
      targetName: "Execute",
      targetLine0: 1,
      targetSelChar0: 15,
      files: {
        "src/Target.cs": "public class Target {\n    public int Execute() { return 1; }\n}\n",
        "MyApp.Tests/Helper.cs": "public class H1 {\n    public int DirTestsHelper() { return Execute(); }\n}\n",
        "UnitTest/Helper.cs": "public class H2 {\n    public int DirTestHelper() { return Execute(); }\n}\n",
        "src/OrderTests.cs": "public class OrderTests {\n    public int FileTestsHelper() { return Execute(); }\n}\n",
        "src/OrderTest.cs": "public class OrderTest {\n    public int FileTestHelper() { return Execute(); }\n}\n",
        "src/InlineAttrs.cs": [
          "public class InlineAttrs {", // L0
          "    [Fact]", // L1
          "    public void CheckFact() { Execute(); }", // L2
          "    [Theory]", // L3
          "    public void CheckTheory() { Execute(); }", // L4
          "    [Test]", // L5
          "    public void CheckNUnit() { Execute(); }", // L6
          "    [TestMethod]", // L7
          "    public void CheckMsTest() { Execute(); }", // L8
          "}", // L9
          "",
        ].join("\n"),
        "src/Service.cs": "public class Service {\n    public int ProdRun() { return Execute(); }\n}\n",
      },
      callers: [
        { name: "DirTestsHelper", rel: "MyApp.Tests/Helper.cs", rangeStart0: 1, rangeEnd0: 1, selLine0: 1, callLine0: 1, expectIsTest: true },
        { name: "DirTestHelper", rel: "UnitTest/Helper.cs", rangeStart0: 1, rangeEnd0: 1, selLine0: 1, callLine0: 1, expectIsTest: true },
        { name: "FileTestsHelper", rel: "src/OrderTests.cs", rangeStart0: 1, rangeEnd0: 1, selLine0: 1, callLine0: 1, expectIsTest: true },
        { name: "FileTestHelper", rel: "src/OrderTest.cs", rangeStart0: 1, rangeEnd0: 1, selLine0: 1, callLine0: 1, expectIsTest: true },
        { name: "CheckFact", rel: "src/InlineAttrs.cs", rangeStart0: 1, rangeEnd0: 2, selLine0: 2, callLine0: 2, expectIsTest: true },
        { name: "CheckTheory", rel: "src/InlineAttrs.cs", rangeStart0: 3, rangeEnd0: 4, selLine0: 4, callLine0: 4, expectIsTest: true },
        { name: "CheckNUnit", rel: "src/InlineAttrs.cs", rangeStart0: 5, rangeEnd0: 6, selLine0: 6, callLine0: 6, expectIsTest: true },
        { name: "CheckMsTest", rel: "src/InlineAttrs.cs", rangeStart0: 7, rangeEnd0: 8, selLine0: 8, callLine0: 8, expectIsTest: true },
        { name: "ProdRun", rel: "src/Service.cs", rangeStart0: 1, rangeEnd0: 1, selLine0: 1, callLine0: 1, expectIsTest: false },
      ],
    },
  ];

  for (const row of languageRows) {
    const { dir, paths } = mkTmpWorkspace(`cls-${row.languageId}`, row.files);
    const targetAbs = paths[row.targetRel];
    const targetItem = mkCallItem(row.targetName, targetAbs, row.targetLine0, row.targetLine0 + 1, row.targetLine0, row.targetSelChar0);
    const incoming = row.callers.map((c) =>
      mkIncoming(mkCallItem(c.name, paths[c.rel], c.rangeStart0, c.rangeEnd0, c.selLine0), c.callLine0),
    );
    const fakeEx = {
      documentSymbols: async () => [
        sym(row.targetName, 12, row.targetLine0, row.targetLine0 + 1, {
          defLine: row.targetLine0,
          selChar: row.targetSelChar0,
        }),
      ],
      supportsCallHierarchy: () => true,
      prepareCallHierarchy: async () => [targetItem],
      incomingCalls: async () => incoming,
    };

    const out = await mod.callersWithExtractor(fakeEx, {
      file: targetAbs,
      languageId: row.languageId,
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: row.targetName },
      usages: false,
      reach: false,
      maxCallers: 200,
    });
    assert.strictEqual(out.status, "ok", `row [${row.name}]: callersWithExtractor must succeed, got ${JSON.stringify(out)}`);
    assert.strictEqual(out.result.callers.length, row.callers.length, `row [${row.name}]: caller count mismatch`);

    const byName = new Map(out.result.callers.map((c) => [c.name, c]));
    for (const c of row.callers) {
      const got = byName.get(c.name);
      assert.ok(got, `row [${row.name}]: missing caller ${c.name}`);
      assert.strictEqual(
        typeof got.isTest,
        "boolean",
        `row [${row.name}] caller ${c.name}: isTest must always be boolean, got ${JSON.stringify(got.isTest)}`,
      );
      assert.strictEqual(
        got.isTest,
        c.expectIsTest,
        `row [${row.name}] caller ${c.name} (${c.rel}): expected isTest=${c.expectIsTest}, got ${got.isTest}`,
      );
    }

    // All production callers must appear strictly BEFORE all test callers.
    const firstTestIdx = out.result.callers.findIndex((c) => c.isTest === true);
    const lastProdIdx = out.result.callers.reduce((acc, c, idx) => (c.isTest === false ? idx : acc), -1);
    assert.ok(
      firstTestIdx >= 0 && lastProdIdx >= 0 && lastProdIdx < firstTestIdx,
      `row [${row.name}]: production callers must precede test callers; order=${JSON.stringify(out.result.callers.map((c) => [c.name, c.isTest]))}`,
    );
  }
});

test("Section 3.2: callers production-first ordering follows exact sort key (1) inWorkspace desc, (2) isTest asc, (3) file/line/column/name asc", async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c85-order-")));
  tmpDirs.push(parent);
  const ws = path.join(parent, "ws");
  const ext = path.join(parent, "ext");
  writeFiles(ws, {
    "src/target.ts": "export function target() { return 1; }\n",
    "src/a_first.test.ts": "export function wsTestA() { return target(); }\n",
    "src/m_prod.ts": "export function wsProdM() { return target(); }\n",
    "src/z_prod.ts": "export function wsProdZ() { return target(); }\n",
  });
  writeFiles(ext, {
    "a_external.ts": "export function extProdA() { return target(); }\n",
    "b_ext.test.ts": "export function extTestB() { return target(); }\n",
  });

  const targetAbs = fs.realpathSync(path.join(ws, "src/target.ts"));
  const targetItem = mkCallItem("target", targetAbs, 0, 0, 0, 16);
  const fakeEx = {
    documentSymbols: async () => [sym("target", 12, 0, 0, { defLine: 0, selChar: 16 })],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [targetItem],
    incomingCalls: async () => [
      mkIncoming(mkCallItem("extTestB", fs.realpathSync(path.join(ext, "b_ext.test.ts")), 0, 0, 0), 0),
      mkIncoming(mkCallItem("extProdA", fs.realpathSync(path.join(ext, "a_external.ts")), 0, 0, 0), 0),
      mkIncoming(mkCallItem("wsTestA", fs.realpathSync(path.join(ws, "src/a_first.test.ts")), 0, 0, 0), 0),
      mkIncoming(mkCallItem("wsProdZ", fs.realpathSync(path.join(ws, "src/z_prod.ts")), 0, 0, 0), 0),
      mkIncoming(mkCallItem("wsProdM", fs.realpathSync(path.join(ws, "src/m_prod.ts")), 0, 0, 0), 0),
    ],
  };

  const out = await mod.callersWithExtractor(fakeEx, {
    file: targetAbs,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: false,
    reach: false,
    maxCallers: 50,
  });
  assert.strictEqual(out.status, "ok");
  assert.deepStrictEqual(
    out.result.callers.map((c) => ({ name: c.name, inWorkspace: c.inWorkspace, isTest: c.isTest })),
    [
      { name: "wsProdM", inWorkspace: true, isTest: false },
      { name: "wsProdZ", inWorkspace: true, isTest: false },
      { name: "wsTestA", inWorkspace: true, isTest: true },
      { name: "extProdA", inWorkspace: false, isTest: false },
      { name: "extTestB", inWorkspace: false, isTest: true },
    ],
  );
  assert.strictEqual(out.result.blastCount, 3, "blastCount counts workspace callers");
  assert.strictEqual(out.result.filteredTestCount, undefined, "filteredTestCount omitted when --no-tests not passed");
});

test("Section 3.3: high-fan-in 869-caller fixture (860 test + 9 prod) does not trip N_MAX=500, puts prod first, and honors --no-tests + epistemic honesty", async (t) => {
  const testLines = [];
  for (let i = 0; i < 860; i += 1) {
    testLines.push(`fn test_snap_${String(i).padStart(3, "0")}() { snapshot(); }`);
  }
  const prodLines = [];
  for (let i = 0; i < 9; i += 1) {
    prodLines.push(`pub fn prod_call_${i}() { snapshot(); }`);
  }
  const { dir, paths } = mkTmpWorkspace("fanin-869", {
    "Cargo.toml": '[package]\nname = "fanin"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/shard.rs": ["pub fn snapshot() -> usize { 42 }", ...prodLines, ""].join("\n"),
    "tests/shard_test.rs": testLines.join("\n") + "\n",
  });
  const shardAbs = paths["src/shard.rs"];
  const testAbs = paths["tests/shard_test.rs"];
  const targetItem = mkCallItem("snapshot", shardAbs, 0, 0, 0, 7);

  // Place all 860 test callers BEFORE the 9 production callers in the raw LSP response!
  const all869Incoming = [
    ...Array.from({ length: 860 }, (_, i) =>
      mkIncoming(mkCallItem(`test_snap_${String(i).padStart(3, "0")}`, testAbs, i, i, i), i),
    ),
    ...Array.from({ length: 9 }, (_, i) =>
      mkIncoming(mkCallItem(`prod_call_${i}`, shardAbs, i + 1, i + 1, i + 1), i + 1),
    ),
  ];

  const makeEx = (incomingList) => ({
    documentSymbols: async () => [sym("snapshot", 12, 0, 0, { defLine: 0, selChar: 7 })],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [targetItem],
    incomingCalls: async () => incomingList,
  });

  await t.test("default call on 869 direct callers: no N_MAX=500 failure, blastCount=869, all 9 production callers first", async () => {
    const out = await mod.callersWithExtractor(makeEx(all869Incoming), {
      file: shardAbs,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "snapshot" },
      usages: false,
      reach: false,
      maxCallers: 200,
      budget: 0,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.strictEqual(
      r.unverifiedReason,
      undefined,
      `869 direct callers must NOT trip N_MAX=500; got unverifiedReason=${JSON.stringify(r.unverifiedReason)}`,
    );
    assert.strictEqual(r.blastCount, 869);
    assert.strictEqual(r.callers.length, 200);
    assert.strictEqual(r.truncated, true);
    assert.strictEqual(r.provenZero, false);
    assert.strictEqual(r.filteredTestCount, undefined);
    for (let i = 0; i < 9; i += 1) {
      assert.strictEqual(r.callers[i].isTest, false, `caller[${i}] must be production`);
      assert.strictEqual(r.callers[i].name, `prod_call_${i}`);
    }
    for (let i = 9; i < r.callers.length; i += 1) {
      assert.strictEqual(r.callers[i].isTest, true, `caller[${i}] must be test`);
    }
  });

  await t.test("--no-tests --max-callers 15 on 869 callers: returns all 9 production callers, filteredTestCount=860, blastCount=9, truncated=false", async () => {
    const out = await mod.callersWithExtractor(makeEx(all869Incoming), {
      file: shardAbs,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "snapshot" },
      usages: false,
      reach: false,
      noTests: true,
      maxCallers: 15,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.strictEqual(r.callers.length, 9);
    assert.strictEqual(r.blastCount, 9);
    assert.strictEqual(r.filteredTestCount, 860);
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.provenZero, false);
    assert.strictEqual(r.unverifiedReason, undefined);
    assert.ok(r.callers.every((c) => c.isTest === false));

    const text = mod.formatCallersText(r, dir);
    assert.match(text, /9 callers/, `text must show 9 callers:\n${text}`);
    assert.match(text, /860\s+test\s+caller(?:s|\(s\))?.*--no-tests/i, `text must note 860 excluded test callers:\n${text}`);
  });

  await t.test("epistemic honesty: --no-tests with 5 test callers and 0 production callers -> provenZero === false & exact unverifiedReason", async () => {
    const only5Tests = all869Incoming.slice(0, 5);
    const out = await mod.callersWithExtractor(makeEx(only5Tests), {
      file: shardAbs,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "snapshot" },
      usages: false,
      reach: false,
      noTests: true,
      maxCallers: 15,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.strictEqual(r.callers.length, 0);
    assert.strictEqual(r.blastCount, 0);
    assert.strictEqual(r.filteredTestCount, 5);
    assert.strictEqual(r.provenZero, false, "excluding test callers must NEVER report provenZero: true");
    assert.strictEqual(
      r.unverifiedReason,
      "0 production callers (5 test caller(s) excluded by --no-tests)",
    );

    const text = mod.formatCallersText(r, dir);
    assert.ok(!text.includes("provenZero"), `text must never claim provenZero:\n${text}`);
    assert.match(text, /5\s+test\s+caller(?:s|\(s\))?.*--no-tests/i, `text must surface excluded tests:\n${text}`);
  });

  await t.test("epistemic honesty: --no-tests with 0 production AND 0 test callers -> provenZero === true, filteredTestCount omitted", async () => {
    const out = await mod.callersWithExtractor(makeEx([]), {
      file: shardAbs,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "snapshot" },
      usages: false,
      reach: false,
      noTests: true,
      maxCallers: 15,
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.strictEqual(r.callers.length, 0);
    assert.strictEqual(r.blastCount, 0);
    assert.strictEqual(r.filteredTestCount, undefined, "filteredTestCount must be omitted when 0");
    assert.strictEqual(r.provenZero, true);
    assert.strictEqual(r.unverifiedReason, undefined);
  });

  await t.test("--no-tests with prod-only callers omits filteredTestCount (0 excluded)", async () => {
    const onlyProd = all869Incoming.slice(860, 863);
    const out = await mod.callersWithExtractor(makeEx(onlyProd), {
      file: shardAbs,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "snapshot" },
      usages: false,
      reach: false,
      noTests: true,
      maxCallers: 15,
    });
    assert.strictEqual(out.status, "ok");
    assert.strictEqual(out.result.callers.length, 3);
    assert.strictEqual(out.result.blastCount, 3);
    assert.strictEqual(out.result.filteredTestCount, undefined, "filteredTestCount must be omitted when 0 tests excluded");
  });
});

test("Section 3.4: pack shell-safe defaults (2000 tok / 15 callers), packWithExtractor --no-tests epistemic honesty, and strictly opt-in --usages spy", async () => {
  assert.strictEqual(mod.DEFAULT_PACK_BUDGET, 2000, `DEFAULT_PACK_BUDGET must be 2000, got ${mod.DEFAULT_PACK_BUDGET}`);
  assert.strictEqual(
    mod.DEFAULT_PACK_MAX_CALLERS,
    15,
    `DEFAULT_PACK_MAX_CALLERS must be 15, got ${mod.DEFAULT_PACK_MAX_CALLERS}`,
  );

  const { dir, paths } = mkTmpWorkspace("pack-spy", {
    "src/work.ts": "export function work(n: number): number {\n  return n + 1;\n}\n",
    "src/a_work.test.ts": "export function t1() { return work(1); }\nexport function t2() { return work(2); }\n",
  });
  const workAbs = paths["src/work.ts"];
  const testAbs = paths["src/a_work.test.ts"];
  const targetItem = mkCallItem("work", workAbs, 0, 2, 0, 16);

  let referencesCalls = 0;
  const fakeCallersEx = {
    documentSymbols: async () => [sym("work", 12, 0, 2, { defLine: 0, selChar: 16 })],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [targetItem],
    incomingCalls: async () => [
      mkIncoming(mkCallItem("t1", testAbs, 0, 0, 0), 0),
      mkIncoming(mkCallItem("t2", testAbs, 1, 1, 1), 1),
    ],
    references: async () => {
      referencesCalls += 1;
      return [{ uri: pathToFileURL(testAbs).href, line: 0, character: 30 }];
    },
  };

  const packHandle = {
    documentSymbols: fakeCallersEx.documentSymbols,
    callers: (p) => mod.callersWithExtractor(fakeCallersEx, p),
  };

  // 1. Default pack with --no-tests (usages: false) -> ZERO references() calls + honest provenZero: false
  const packNoTests = await mod.packWithExtractor(packHandle, {
    file: workAbs,
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "work" },
    budget: mod.DEFAULT_PACK_BUDGET,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: mod.DEFAULT_PACK_MAX_CALLERS,
    noShapes: true,
    noReach: true,
    noCallers: false,
    noTests: true,
    usages: false,
  });
  assert.strictEqual(packNoTests.status, "ok");
  assert.strictEqual(referencesCalls, 0, "pack without --usages must make ZERO references() calls");
  assert.strictEqual(packNoTests.result.callers.entries.length, 0);
  assert.strictEqual(packNoTests.result.callers.blastCount, 0);
  assert.strictEqual(packNoTests.result.callers.filteredTestCount, 2);
  assert.strictEqual(packNoTests.result.callers.provenZero, false);
  assert.strictEqual(
    packNoTests.result.callers.unverifiedReason,
    "0 production callers (2 test caller(s) excluded by --no-tests)",
  );
  assert.strictEqual(packNoTests.result.callers.usages, undefined);

  const packText = mod.formatPackText(packNoTests.result, dir);
  assert.ok(!packText.includes("provenZero"), `pack text must never claim provenZero:\n${packText}`);
  assert.match(packText, /2\s+test\s+caller(?:s|\(s\))?.*--no-tests/i);

  // 2. Positive control: usages: true DOES invoke references()
  const packWithUsages = await mod.packWithExtractor(packHandle, {
    file: workAbs,
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "work" },
    budget: 0,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 15,
    noShapes: true,
    noReach: true,
    noCallers: false,
    noTests: false,
    usages: true,
  });
  assert.strictEqual(packWithUsages.status, "ok");
  assert.strictEqual(referencesCalls, 1, "rig sanity: pack with usages: true must invoke references() once");
  assert.strictEqual(packWithUsages.result.budget.limitTokens, null);
  assert.ok(Array.isArray(packWithUsages.result.callers.usages));
});

test("Section 3.5 [CLI E2E TypeScript]: c80 callers & c80 pack production-first order, defaults (2000/15), --budget 0, --no-tests epistemic honesty, and --no-tests --no-callers refusal", async () => {
  await withIsolatedWorkspace("callers-pack-ts", async (sb) => {
    linkTypeScript(sb.ws);
    const targetTs = [
      "export interface Pair {",
      "  a: number;",
      "  b: number;",
      "}",
      "",
      "export function compute(p: Pair): number {",
      "  return p.a + p.b;",
      "}",
      "",
      "export function onlyTested(x: number): number {",
      "  return x * 2;",
      "}",
      "",
      "export function trulyUnused(x: number): number {",
      "  return x - 1;",
      "}",
      "",
    ].join("\n");

    // 20 test callers in src/a_many.test.ts (alphabetically BEFORE src/z_prod.ts!)
    const testCallers = ['import { compute, onlyTested } from "./target";', ""];
    for (let i = 0; i < 20; i += 1) {
      testCallers.push(`export function testCompute_${String(i).padStart(2, "0")}(): number { return compute({ a: ${i}, b: 1 }); }`);
    }
    testCallers.push(
      "export function testOnlyA(): number { return onlyTested(1); }",
      "export function testOnlyB(): number { return onlyTested(2); }",
      "export function testOnlyC(): number { return onlyTested(3); }",
      "",
    );

    const prodCallers = [
      'import { compute } from "./target";',
      "",
      "export function prodAlpha(): number { return compute({ a: 1, b: 2 }); }",
      "export function prodBeta(): number { return compute({ a: 3, b: 4 }); }",
      "export function prodGamma(): number { return compute({ a: 5, b: 6 }); }",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src"],
        },
        null,
        2,
      ),
      "src/target.ts": targetTs,
      "src/a_many.test.ts": testCallers.join("\n"),
      "src/z_prod.ts": prodCallers,
    });

    // 1. Default c80 callers: 3 production callers FIRST before 20 test callers
    const callersDef = await runC80(["callers", "src/target.ts::compute", "--wait-ready", "30000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(callersDef.status, 0, `callers default failed: ${callersDef.stdout}\n${callersDef.stderr}`);
    assertValidEnvelope(callersDef, "ts callers default", "callers");
    const cd = callersDef.json.result;
    assert.strictEqual(cd.blastCount, 23);
    assert.strictEqual(cd.callers.length, 23);
    assert.strictEqual(cd.filteredTestCount, undefined);
    assert.deepStrictEqual(
      cd.callers.slice(0, 3).map((c) => ({ name: c.name, isTest: c.isTest })),
      [
        { name: "prodAlpha", isTest: false },
        { name: "prodBeta", isTest: false },
        { name: "prodGamma", isTest: false },
      ],
    );
    assert.ok(cd.callers.slice(3).every((c) => c.isTest === true));

    // 2. c80 callers --no-tests --max-callers 5 -> excludes 20 tests BEFORE slicing
    const callersNoTests = await runC80(["callers", "src/target.ts::compute", "--no-tests", "--max-callers", "5", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(callersNoTests.status, 0);
    assertValidEnvelope(callersNoTests, "ts callers --no-tests", "callers");
    const cnt = callersNoTests.json.result;
    assert.strictEqual(cnt.callers.length, 3);
    assert.strictEqual(cnt.blastCount, 3);
    assert.strictEqual(cnt.filteredTestCount, 20);
    assert.strictEqual(cnt.truncated, false);
    assert.ok(cnt.callers.every((c) => c.isTest === false));

    const callersNoTestsText = await runC80(["callers", "src/target.ts::compute", "--no-tests", "--max-callers", "5"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(callersNoTestsText.status, 0);
    assert.match(callersNoTestsText.stdout, /20\s+test\s+caller(?:s|\(s\))?.*--no-tests/i);

    // 3. c80 callers --no-tests on test-only symbol -> provenZero: false + exact unverifiedReason
    const onlyTestRes = await runC80(["callers", "src/target.ts::onlyTested", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(onlyTestRes.status, 0);
    assertValidEnvelope(onlyTestRes, "ts callers onlyTested --no-tests", "callers");
    assert.strictEqual(onlyTestRes.json.result.callers.length, 0);
    assert.strictEqual(onlyTestRes.json.result.blastCount, 0);
    assert.strictEqual(onlyTestRes.json.result.filteredTestCount, 3);
    assert.strictEqual(onlyTestRes.json.result.provenZero, false);
    assert.strictEqual(
      onlyTestRes.json.result.unverifiedReason,
      "0 production callers (3 test caller(s) excluded by --no-tests)",
    );

    // 4. c80 callers --no-tests on truly unused symbol -> provenZero: true
    const unusedRes = await runC80(["callers", "src/target.ts::trulyUnused", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(unusedRes.status, 0);
    assertValidEnvelope(unusedRes, "ts callers trulyUnused --no-tests", "callers");
    assert.strictEqual(unusedRes.json.result.callers.length, 0);
    assert.strictEqual(unusedRes.json.result.blastCount, 0);
    assert.strictEqual(unusedRes.json.result.filteredTestCount, undefined);
    assert.strictEqual(unusedRes.json.result.provenZero, true);
    assert.strictEqual(unusedRes.json.result.unverifiedReason, undefined);

    // 5. Default c80 pack: budget.limitTokens === 2000, maxCallers === 15, production callers FIRST
    const packDef = await runC80(["pack", "src/target.ts::compute", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(packDef.status, 0, `pack default failed: ${packDef.stdout}\n${packDef.stderr}`);
    assertValidEnvelope(packDef, "ts pack default", "pack");
    const pd = packDef.json.result;
    assert.strictEqual(pd.budget.limitTokens, 2000);
    assert.strictEqual(pd.callers.blastCount, 23);
    assert.strictEqual(pd.callers.entries.length, 15, `default pack must cap callers at 15, got ${pd.callers.entries.length}`);
    assert.strictEqual(pd.callers.truncated, true);
    assert.deepStrictEqual(
      pd.callers.entries.slice(0, 3).map((c) => ({ name: c.name, isTest: c.isTest })),
      [
        { name: "prodAlpha", isTest: false },
        { name: "prodBeta", isTest: false },
        { name: "prodGamma", isTest: false },
      ],
    );

    const packDefText = await runC80(["pack", "src/target.ts::compute"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(packDefText.status, 0);
    assert.match(packDefText.stdout, new RegExp(`budget:\\s*${pd.budget.usedTokens}/2000 tokens`));

    // 6. c80 pack --budget 0 -> unlimited (limitTokens: null)
    const packUnlim = await runC80(["pack", "src/target.ts::compute", "--budget", "0", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(packUnlim.status, 0);
    assertValidEnvelope(packUnlim, "ts pack --budget 0", "pack");
    assert.strictEqual(packUnlim.json.result.budget.limitTokens, null);

    // 7. c80 pack --no-tests -> excludes 20 test callers before slicing to 15
    const packNoTests = await runC80(["pack", "src/target.ts::compute", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(packNoTests.status, 0);
    assertValidEnvelope(packNoTests, "ts pack --no-tests", "pack");
    assert.strictEqual(packNoTests.json.result.callers.entries.length, 3);
    assert.strictEqual(packNoTests.json.result.callers.blastCount, 3);
    assert.strictEqual(packNoTests.json.result.callers.filteredTestCount, 20);
    assert.strictEqual(packNoTests.json.result.callers.truncated, false);
    assert.ok(packNoTests.json.result.callers.entries.every((c) => c.isTest === false));

    // 8. c80 pack --no-tests on test-only symbol -> provenZero: false + exact unverifiedReason
    const packOnlyTest = await runC80(["pack", "src/target.ts::onlyTested", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(packOnlyTest.status, 0);
    assertValidEnvelope(packOnlyTest, "ts pack onlyTested --no-tests", "pack");
    assert.strictEqual(packOnlyTest.json.result.callers.entries.length, 0);
    assert.strictEqual(packOnlyTest.json.result.callers.blastCount, 0);
    assert.strictEqual(packOnlyTest.json.result.callers.filteredTestCount, 3);
    assert.strictEqual(packOnlyTest.json.result.callers.provenZero, false);
    assert.strictEqual(
      packOnlyTest.json.result.callers.unverifiedReason,
      "0 production callers (3 test caller(s) excluded by --no-tests)",
    );

    // 9. c80 pack --no-tests --no-callers -> accepted with warning (session-v88 Amendment 1)
    const conflictRes = await runC80(["pack", "src/target.ts::compute", "--no-tests", "--no-callers", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(conflictRes.status, 0, `pack --no-tests --no-callers must exit 0 with warning; stdout=${conflictRes.stdout}`);
    assertValidEnvelope(conflictRes, "pack --no-tests --no-callers", "pack");
    assert.strictEqual(conflictRes.json.ok, true);
    assert.ok(
      Array.isArray(conflictRes.json.meta.warnings) &&
        conflictRes.json.meta.warnings.includes("--no-tests ignored because --no-callers is set"),
      `expected --no-tests warning, got ${JSON.stringify(conflictRes.json.meta.warnings)}`,
    );
  });
});

// Fake stdio `gopls` server that serves 869 direct callers (860 in pkg/snap_test.go +
// 9 in pkg/snap.go) and logs every LSP method received so we prove wire-level
// high-fan-in + `--no-tests` + zero `textDocument/references` unless `--usages`.
const FAKE_GOPLS_FANIN_SCRIPT = `#!${process.execPath}
"use strict";
const fs = require("fs");
const path = require("path");
const { fileURLToPath, pathToFileURL } = require("url");

if (process.argv.includes("version")) {
  process.stdout.write("golang.org/x/tools/gopls v0.16.0\\n");
  process.exit(0);
}

const pidLog = process.env.FAKE_GOPLS_PID_LOG;
const methodLog = process.env.FAKE_GOPLS_METHOD_LOG;
if (pidLog) {
  try { fs.appendFileSync(pidLog, String(process.pid) + "\\n"); } catch {}
}
const logMethod = (m) => {
  if (m && methodLog) {
    try { fs.appendFileSync(methodLog, String(m) + "\\n"); } catch {}
  }
};
const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "utf8");
  try { process.stdout.write(Buffer.concat([header, body])); } catch {}
};

let rootDir = null;
const mkRange = (l, c1, c2) => ({ start: { line: l, character: c1 }, end: { line: l, character: c2 } });

const handleMessage = (msg) => {
  if (msg.method) logMethod(msg.method);
  if (msg.method === "initialize" && msg.id !== undefined) {
    const uri = (msg.params && msg.params.rootUri) || "";
    if (uri) { try { rootDir = fileURLToPath(uri); } catch {} }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 2,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          callHierarchyProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === "shutdown" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") {
    process.exit(0);
  }
  if (msg.id === undefined) return;

  if (msg.method === "textDocument/documentSymbol") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "Snapshot",
          kind: 12,
          range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
          selectionRange: mkRange(2, 5, 13),
          children: [],
        },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/prepareCallHierarchy") {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "Snapshot",
          kind: 12,
          uri,
          range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
          selectionRange: mkRange(2, 5, 13),
        },
      ],
    });
    return;
  }
  if (msg.method === "callHierarchy/incomingCalls") {
    const snapUri = pathToFileURL(path.join(rootDir, "pkg", "snap.go")).href;
    const testUri = pathToFileURL(path.join(rootDir, "pkg", "snap_test.go")).href;
    const calls = [];
    for (let i = 0; i < 860; i += 1) {
      const line = i + 2;
      calls.push({
        from: {
          name: "TestSnap_" + String(i).padStart(3, "0"),
          kind: 12,
          uri: testUri,
          range: mkRange(line, 0, 30),
          selectionRange: mkRange(line, 5, 17),
        },
        fromRanges: [mkRange(line, 20, 28)],
      });
    }
    for (let i = 0; i < 9; i += 1) {
      const line = i + 6;
      calls.push({
        from: {
          name: "ProdCaller_" + i,
          kind: 12,
          uri: snapUri,
          range: mkRange(line, 0, 30),
          selectionRange: mkRange(line, 5, 17),
        },
        fromRanges: [mkRange(line, 20, 28)],
      });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: calls });
    return;
  }
  if (msg.method === "textDocument/references") {
    const snapUri = pathToFileURL(path.join(rootDir, "pkg", "snap.go")).href;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [{ uri: snapUri, range: mkRange(6, 20, 28) }],
    });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: [] });
};

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const header = buf.slice(0, sep).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.slice(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const body = buf.slice(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.slice(sep + 4 + len);
    try { handleMessage(JSON.parse(body)); } catch {}
  }
});
`;

test("Section 3.6 [CLI Wire Proof via fake stdio gopls]: 869 direct callers pass without N_MAX=500 failure, --no-tests returns all 9 prod callers, and 0 textDocument/references RPCs unless --usages", async () => {
  await withIsolatedWorkspace("wire-869", async (sb) => {
    const fakeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c85-fgo-")));
    sb.extraDirs.push(fakeDir);
    const goplsPath = path.join(fakeDir, "gopls");
    fs.writeFileSync(goplsPath, FAKE_GOPLS_FANIN_SCRIPT, { mode: 0o755 });
    const pidLog = path.join(fakeDir, "pids.log");
    const methodLog = path.join(fakeDir, "methods.log");
    sb.pidLogs.push(pidLog);

    const snapLines = ["package pkg", "", "func Snapshot() int {", "\treturn 42", "}", ""];
    for (let i = 0; i < 9; i += 1) {
      snapLines.push(`func ProdCaller_${i}() { _ = Snapshot() }`);
    }
    const testLines = ["package pkg", ""];
    for (let i = 0; i < 860; i += 1) {
      testLines.push(`func TestSnap_${String(i).padStart(3, "0")}() { _ = Snapshot() }`);
    }
    writeFiles(sb.ws, {
      "go.mod": "module example.com/fanin869\n\ngo 1.21\n",
      "pkg/snap.go": snapLines.join("\n") + "\n",
      "pkg/snap_test.go": testLines.join("\n") + "\n",
    });

    const envExtra = {
      PATH: `${fakeDir}${path.delimiter}${PATH_WITH_BIN}`,
      FAKE_GOPLS_PID_LOG: pidLog,
      FAKE_GOPLS_METHOD_LOG: methodLog,
      GOPROXY: "off",
      GOWORK: "off",
    };

    // 1. Default c80 callers on 869 callers -> prod first, blastCount 869, no N_MAX failure, 0 references()
    const defRes = await runC80(["callers", "pkg/snap.go::Snapshot", "--budget", "0", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(defRes.status, 0, `wire callers default failed: ${defRes.stdout}\n${defRes.stderr}`);
    assertValidEnvelope(defRes, "wire callers 869 default", "callers");
    assert.strictEqual(defRes.json.result.unverifiedReason, undefined);
    assert.strictEqual(defRes.json.result.blastCount, 869);
    assert.strictEqual(defRes.json.result.callers.length, 200);
    assert.ok(defRes.json.result.callers.slice(0, 9).every((c) => c.isTest === false));

    // 2. c80 callers --no-tests --max-callers 15 -> all 9 production callers, filteredTestCount 860
    const ntRes = await runC80(["callers", "pkg/snap.go::Snapshot", "--no-tests", "--max-callers", "15", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    assert.strictEqual(ntRes.status, 0);
    assertValidEnvelope(ntRes, "wire callers 869 --no-tests", "callers");
    assert.strictEqual(ntRes.json.result.callers.length, 9);
    assert.strictEqual(ntRes.json.result.blastCount, 9);
    assert.strictEqual(ntRes.json.result.filteredTestCount, 860);
    assert.strictEqual(ntRes.json.result.truncated, false);
    assert.ok(ntRes.json.result.callers.every((c) => c.isTest === false));

    // 3. c80 pack --no-tests (without --usages) -> still 0 textDocument/references RPCs
    const packNt = await runC80(["pack", "pkg/snap.go::Snapshot", "--no-tests", "--no-shapes", "--no-reach", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    assert.strictEqual(packNt.status, 0);
    assertValidEnvelope(packNt, "wire pack 869 --no-tests", "pack");
    assert.strictEqual(packNt.json.result.callers.entries.length, 9);
    assert.strictEqual(packNt.json.result.callers.filteredTestCount, 860);
    assert.strictEqual(packNt.json.result.callers.blastCount, 9);

    const methodsBeforeUsages = fs.readFileSync(methodLog, "utf8").split(/\r?\n/).filter(Boolean);
    assert.ok(methodsBeforeUsages.includes("callHierarchy/incomingCalls"), "rig sanity: fake gopls served incomingCalls");
    assert.strictEqual(
      methodsBeforeUsages.filter((m) => m === "textDocument/references").length,
      0,
      `expected ZERO textDocument/references without --usages; got methods=${JSON.stringify(methodsBeforeUsages)}`,
    );

    // 4. Positive control: --usages DOES send textDocument/references
    const withUsages = await runC80(["callers", "pkg/snap.go::Snapshot", "--no-tests", "--usages", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    assert.strictEqual(withUsages.status, 0);
    const methodsAfterUsages = fs.readFileSync(methodLog, "utf8").split(/\r?\n/).filter(Boolean);
    assert.ok(
      methodsAfterUsages.includes("textDocument/references"),
      "rig sanity: --usages must trigger textDocument/references",
    );
  });
});

// ===========================================================================
// SECTION 4: Daemon 30-Minute Idle Timeout
// ===========================================================================

test("Section 4.1: c80d spawned without C80_IDLE_MS exposes result.idleMs === 1_800_000 in c80 status --json", async () => {
  await withIsolatedWorkspace("idle-def", async (sb) => {
    const warmRes = await runC80(["warm", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      unsetIdleMs: true,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warmRes.status, 0, `warm failed: ${warmRes.stdout}\n${warmRes.stderr}`);
    assertValidEnvelope(warmRes, "warm default idle", "warm");

    const statusRes = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      unsetIdleMs: true,
    });
    assert.strictEqual(statusRes.status, 0, `status failed: ${statusRes.stdout}\n${statusRes.stderr}`);
    assertValidEnvelope(statusRes, "status default idle", "status");
    assert.strictEqual(statusRes.json.ok, true);
    assert.strictEqual(statusRes.json.result.running, true);
    assert.ok(Number.isInteger(statusRes.json.result.pid), "status must report integer daemon pid");
    assert.strictEqual(
      statusRes.json.result.idleMs,
      1_800_000,
      `default c80d idleMs must be 1800000 (30 min), got ${JSON.stringify(statusRes.json.result.idleMs)}`,
    );
  });
});

test("Section 4.2: c80d spawned with C80_IDLE_MS=2500 override exposes result.idleMs === 2500 in c80 status --json", async () => {
  await withIsolatedWorkspace("idle-ovr", async (sb) => {
    const warmRes = await runC80(["warm", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_IDLE_MS: "2500" },
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warmRes.status, 0, `warm C80_IDLE_MS=2500 failed: ${warmRes.stdout}\n${warmRes.stderr}`);
    assertValidEnvelope(warmRes, "warm override idle", "warm");

    const statusRes = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_IDLE_MS: "2500" },
    });
    assert.strictEqual(statusRes.status, 0, `status C80_IDLE_MS=2500 failed: ${statusRes.stdout}\n${statusRes.stderr}`);
    assertValidEnvelope(statusRes, "status override idle", "status");
    assert.strictEqual(statusRes.json.ok, true);
    assert.strictEqual(statusRes.json.result.running, true);
    assert.strictEqual(
      statusRes.json.result.idleMs,
      2500,
      `overridden c80d idleMs must be 2500, got ${JSON.stringify(statusRes.json.result.idleMs)}`,
    );
  });
});
