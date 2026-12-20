"use strict";

// Blind Oracle contract tests for session-v82 Phase 3:
//   Real-Repo Dogfooding & Benchmark Regression Verification.
//
// Black-box only. Nothing here imports or inspects src/** internals; it drives
// the built `node dist/c80.cjs` CLI against real repositories (and reads target
// repo source lines on disk strictly to verify ground-truth line numbers and
// snippets) and verifies the `docs/c80-cli/SKILL-template.md` deliverable.
//
// Bound strictly to session-v82/goal.md ("Hard Constraints", "Frozen Wire & CLI
// Contract", and "Phase 3: Real-Repo Dogfooding & Benchmark Regression Verification"):
//   1. `column-80` (TypeScript) self-dogfooding end-to-end (always runs on REPO_ROOT):
//      - `c80 shape DropCause --lang typescript` (JSON + text)
//      - Batch `c80 shape DropCause DefinitelyMissingV82Type CallersResult --lang typescript --json`
//      - `c80 callers src/core/dataShape.ts::walkDataShape --json`
//      - `c80 callers src/core/dataShape.ts::walkDataShape --usages --reach --json`
//      - `c80 stop --root <REPO_ROOT>` with zero live c80d/tsWorker orphans
//   2. `arrow-rs-object-store` (Rust) real-repo dogfooding (gated on repo + rust-analyzer/cargo)
//   3. `badger` (Go) real-repo dogfooding (gated on repo + gopls/go)
//   4. `docs/c80-cli/SKILL-template.md` deliverable contract
//
// Isolation: every repo suite creates a fresh 0700 C80_RUNTIME_DIR (< 100 byte
// socket path), pins C80_IDLE_MS=600000, stops its daemon via `c80 stop --root`,
// kills any surviving tracked daemon/child PIDs as a backstop in try/finally and
// test.after, and deletes all temporary runtime directories. Donor repos are
// strictly read-only and never modified.
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const ARROW_RS_DIR =
  process.env.C80_DOGFOOD_ARROW_RS ||
  path.join(os.homedir(), "repos", "external", "arrow-rs-object-store");
const BADGER_DIR =
  process.env.C80_DOGFOOD_BADGER ||
  path.join(os.homedir(), "repos", "external", "badger");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated runtime dirs & guaranteed zero-orphan cleanup.
// ---------------------------------------------------------------------------

const activeRuns = new Set();
const trackedPids = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasBinary(name) {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
    timeout: 10000,
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function listPsEntries() {
  const res = spawnSync("ps", ["-axo", "pid=,ppid=,stat=,command="], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (res.status !== 0) {
    throw new Error(`ps failed: ${res.stderr || res.error}`);
  }
  const entries = [];
  for (const raw of (res.stdout || "").split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+([\s\S]+)$/);
    if (!match) continue;
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      stat: match[3],
      command: match[4],
    });
  }
  return entries;
}

function isLivePsEntry(entry) {
  return Boolean(entry) && !entry.stat.startsWith("Z") && !entry.command.includes("<defunct>");
}

function findLivePids(pidSet, psEntries) {
  const byPid = new Map();
  for (const entry of psEntries) {
    byPid.set(entry.pid, entry);
  }
  const live = [];
  for (const pid of pidSet) {
    const entry = byPid.get(pid);
    if (entry) {
      if (isLivePsEntry(entry)) {
        live.push(entry);
      }
    } else if (isPidAlive(pid)) {
      live.push({ pid, ppid: -1, stat: "?", command: "<unknown>" });
    }
  }
  return live;
}

function collectDescendantPids(rootPids, psEntries) {
  const seen = new Set();
  const queue = [...rootPids];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const entry of psEntries) {
      if (entry.ppid === parent && !seen.has(entry.pid)) {
        seen.add(entry.pid);
        queue.push(entry.pid);
      }
    }
  }
  return seen;
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "600000",
        ...envExtra,
      },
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
            `c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`
          )
        );
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        const trimmed = stdout.trim();
        if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
          parseError = new Error(
            `stdout is not a single JSON object: ${JSON.stringify(stdout)}`
          );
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

function snapshotDaemonTree(run) {
  if (!fs.existsSync(run.repoRoot) || !fs.existsSync(run.runtimeDir)) {
    return { daemonPids: [], childPids: [], runtimeMatches: [] };
  }

  try {
    const res = spawnSync(
      process.execPath,
      [C80_BIN, "status", "--root", run.repoRoot, "--json"],
      {
        cwd: run.repoRoot,
        env: {
          ...process.env,
          PATH: PATH_WITH_BIN,
          C80_RUNTIME_DIR: run.runtimeDir,
          C80_IDLE_MS: "600000",
        },
        encoding: "utf8",
        timeout: 15000,
      }
    );
    if (res.status === 0) {
      const env = JSON.parse((res.stdout || "").trim());
      if (env && env.result && Number.isInteger(env.result.pid)) {
        run.daemonPids.add(env.result.pid);
        trackedPids.add(env.result.pid);
      }
    }
  } catch {
    // best-effort status lookup; ps scan still runs below
  }

  const psEntries = listPsEntries();
  const runtimeMatches = psEntries.filter((e) => e.command.includes(run.runtimeDir));
  for (const e of runtimeMatches) {
    if (e.command.includes("c80d")) {
      run.daemonPids.add(e.pid);
    } else {
      run.childPids.add(e.pid);
    }
    trackedPids.add(e.pid);
  }

  const descendants = collectDescendantPids(run.daemonPids, psEntries);
  for (const pid of descendants) {
    run.childPids.add(pid);
    trackedPids.add(pid);
  }

  return {
    daemonPids: [...run.daemonPids],
    childPids: [...run.childPids],
    runtimeMatches,
  };
}

function stopDaemonSync(repoRoot, runtimeDir) {
  if (!fs.existsSync(repoRoot) || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", repoRoot, "--json"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "600000",
      },
      encoding: "utf8",
      timeout: 20000,
    });
  } catch {
    // fallback SIGKILL runs below
  }
}

async function waitForTrackedDead(run, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  const check = () => {
    const psEntries = listPsEntries();
    const aliveDaemons = findLivePids(run.daemonPids, psEntries);
    const aliveChildren = findLivePids(run.childPids, psEntries);
    const runtimeLeaks = psEntries.filter(
      (e) => isLivePsEntry(e) && e.command.includes(run.runtimeDir)
    );
    return { aliveDaemons, aliveChildren, runtimeLeaks };
  };

  let state = check();
  while (
    Date.now() < deadline &&
    (state.aliveDaemons.length > 0 ||
      state.aliveChildren.length > 0 ||
      state.runtimeLeaks.length > 0)
  ) {
    await sleep(150);
    state = check();
  }
  return state;
}

async function assertCleanStopAndZeroOrphans(run, label) {
  snapshotDaemonTree(run);
  assert.ok(
    run.daemonPids.size >= 1,
    `${label}: expected at least one live c80d PID before stop (proving daemon was running)`
  );

  const stopRes = await runC80(["stop", "--root", run.repoRoot, "--json"], {
    cwd: run.repoRoot,
    runtimeDir: run.runtimeDir,
    timeoutMs: 30000,
  });
  assert.strictEqual(
    stopRes.status,
    0,
    `${label}: c80 stop must exit 0; stdout=${JSON.stringify(stopRes.stdout)} stderr=${JSON.stringify(stopRes.stderr)}`
  );
  assertValidEnvelope(stopRes, `${label} stop`, "stop");
  assert.strictEqual(stopRes.json.ok, true, `${label}: stop envelope.ok must be true`);

  const state = await waitForTrackedDead(run, 6000);
  assert.deepStrictEqual(
    state.aliveDaemons,
    [],
    `${label}: live c80d PID(s) survived after c80 stop: ${JSON.stringify(state.aliveDaemons)}`
  );
  assert.deepStrictEqual(
    state.aliveChildren,
    [],
    `${label}: live child LSP/worker PID(s) survived after c80 stop: ${JSON.stringify(state.aliveChildren)}`
  );
  assert.deepStrictEqual(
    state.runtimeLeaks,
    [],
    `${label}: process(es) referencing C80_RUNTIME_DIR survived after c80 stop: ${JSON.stringify(state.runtimeLeaks)}`
  );
}

async function cleanupRun(run) {
  if (!activeRuns.has(run)) return;
  activeRuns.delete(run);

  try {
    snapshotDaemonTree(run);
    stopDaemonSync(run.repoRoot, run.runtimeDir);
    const state = await waitForTrackedDead(run, 2000);
    const survivors = new Set([
      ...state.aliveDaemons.map((e) => e.pid),
      ...state.aliveChildren.map((e) => e.pid),
      ...state.runtimeLeaks.map((e) => e.pid),
    ]);
    for (const pid of survivors) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  } finally {
    try {
      fs.rmSync(run.runtimeDir, { recursive: true, force: true });
    } catch {
      // best-effort temp dir cleanup
    }
  }
}

async function withRepoDaemon(tag, repoRoot, fn) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN} (run npm run build:cli)`);
  const canonicalRepo = fs.realpathSync(repoRoot);

  const runtimeDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80p3-${tag}-`))
  );
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    path.join(runtimeDir, "0".repeat(32) + ".sock").length < 100,
    `socket path under ${runtimeDir} must remain < 100 bytes for macOS/Linux parity`
  );

  const run = {
    repoRoot: canonicalRepo,
    runtimeDir,
    daemonPids: new Set(),
    childPids: new Set(),
  };
  activeRuns.add(run);
  try {
    return await fn(run);
  } finally {
    await cleanupRun(run);
  }
}

test.after(async () => {
  for (const run of [...activeRuns]) {
    await cleanupRun(run);
  }
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
  await sleep(50);
});

// ---------------------------------------------------------------------------
// Shared disk & contract assertion helpers.
// ---------------------------------------------------------------------------

function resolveInRepo(repoRoot, filePath) {
  return path.isAbsolute(filePath) ? filePath : path.resolve(repoRoot, filePath);
}

function isInsideCanonicalRoot(candidatePath, canonicalRoot) {
  const realCandidate = fs.realpathSync(candidatePath);
  return (
    realCandidate === canonicalRoot ||
    realCandidate.startsWith(canonicalRoot + path.sep)
  );
}

function findUniqueLine(absFile, pattern) {
  const lines = fs.readFileSync(absFile, "utf8").split(/\r?\n/);
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern.test(lines[i])) {
      matches.push(i + 1);
    }
  }
  assert.strictEqual(
    matches.length,
    1,
    `ground-truth lookup in ${absFile}: expected 1 line matching ${pattern}, found ${matches.length} (${matches.join(", ")})`
  );
  return matches[0];
}

function extractTypeAliasStringLiterals(absFile, startLine) {
  const lines = fs.readFileSync(absFile, "utf8").split(/\r?\n/);
  let snippet = "";
  for (let i = startLine - 1; i < Math.min(lines.length, startLine + 20); i += 1) {
    snippet += lines[i] + "\n";
    if (lines[i].includes(";")) break;
  }
  const literals = [];
  for (const m of snippet.matchAll(/["']([^"']+)["']/g)) {
    literals.push(m[1]);
  }
  assert.ok(
    literals.length >= 2,
    `ground-truth lookup: expected >= 2 string literal union members in ${absFile}:${startLine}, found ${JSON.stringify(literals)}`
  );
  return literals;
}

function diskLineAt(absFile, oneBasedLine) {
  const lines = fs.readFileSync(absFile, "utf8").split(/\r?\n/);
  assert.ok(
    Number.isInteger(oneBasedLine) && oneBasedLine >= 1 && oneBasedLine <= lines.length,
    `line ${oneBasedLine} out of range for ${absFile} (1..${lines.length})`
  );
  return lines[oneBasedLine - 1];
}

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: envelope must be an object`);
  assert.strictEqual(
    res.json.command,
    expectedCommand,
    `${label}: envelope.command must be "${expectedCommand}", got ${JSON.stringify(res.json.command)}`
  );
  assert.ok(
    res.json.meta && typeof res.json.meta === "object",
    `${label}: envelope.meta must be an object`
  );
  assert.strictEqual(
    typeof res.json.meta.workspaceRoot,
    "string",
    `${label}: envelope.meta.workspaceRoot must be a string`
  );
  assert.ok(
    Array.isArray(res.json.meta.warnings),
    `${label}: envelope.meta.warnings must be an array`
  );
}

function assertShapeEnvelopeBase(r, label, expectedLang) {
  assert.ok(r && typeof r === "object", `${label}: result must be an object`);
  assert.strictEqual(typeof r.typeName, "string", `${label}: typeName must be string`);
  assert.strictEqual(
    r.languageId,
    expectedLang,
    `${label}: languageId must be "${expectedLang}", got ${JSON.stringify(r.languageId)}`
  );
  assert.strictEqual(typeof r.definedIn, "string", `${label}: definedIn must be string`);
  assert.ok(
    Number.isInteger(r.definedLine) && r.definedLine >= 1,
    `${label}: definedLine must be a 1-based positive integer, got ${JSON.stringify(r.definedLine)}`
  );
  assert.ok(
    r.importLine === undefined || typeof r.importLine === "string",
    `${label}: importLine must be undefined or string, got ${typeof r.importLine}`
  );
  assert.ok(Array.isArray(r.defs) && r.defs.length > 0, `${label}: defs must be non-empty array`);
  for (const def of r.defs) {
    assert.ok(def && typeof def === "object", `${label}: every def entry must be an object`);
    assert.strictEqual(typeof def.name, "string", `${label}: def.name must be string`);
    assert.strictEqual(typeof def.def, "string", `${label}: def.def must be string`);
    assert.ok(def.def.trim().length > 0, `${label}: def.def must be non-empty`);
  }
  assert.strictEqual(typeof r.block, "string", `${label}: block must be string`);
  assert.ok(r.block.trim().length > 0, `${label}: block must be non-empty`);
  assert.ok(Array.isArray(r.dropped), `${label}: dropped must be an array`);
  assert.ok(Array.isArray(r.droppedBy), `${label}: droppedBy must be an array`);
  assert.ok(
    r.macroGenerated === undefined || typeof r.macroGenerated === "boolean",
    `${label}: macroGenerated must be undefined or boolean, got ${typeof r.macroGenerated}`
  );
}

function joinedDefsText(defs) {
  return defs
    .map((d) => (typeof d === "string" ? d : d && typeof d.def === "string" ? d.def : JSON.stringify(d)))
    .join("\n");
}

function extractBalancedStructBody(text) {
  const match = /\bstruct\s*\{/.exec(text);
  if (!match) return null;
  const openIdx = match.index + match[0].length - 1;
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          start: match.index,
          end: i + 1,
          body: text.slice(openIdx + 1, i),
        };
      }
    }
  }
  return null;
}

function assertGoStructHasFields(text, label) {
  const parsed = extractBalancedStructBody(text);
  assert.ok(
    parsed,
    `${label}: expected a Go 'struct { ... }' definition in block; got:\n${text.slice(0, 1500)}`
  );
  const fieldLines = parsed.body
    .split(/\r?\n/)
    .map((line) => line.replace(/\/\/.*$/, "").trim())
    .filter((line) => line.length > 0)
    .filter((line) => /^\*?[A-Za-z_][A-Za-z0-9_,\s.]*(?:\s+\S+)?$/.test(line));
  assert.ok(
    fieldLines.length >= 1,
    `${label}: expected at least 1 real struct field inside 'struct { ... }'; got body:\n${parsed.body}`
  );
  return parsed;
}

function extractRustDeriveAttributes(text) {
  const matches = text.match(/#\[derive\([\s\S]*?\)\]/g);
  return matches ? matches.join("\n") : "";
}

function assertCallerEntriesValid(callers, repoRoot, label) {
  assert.ok(Array.isArray(callers) && callers.length >= 1, `${label}: callers must be non-empty array`);
  for (let i = 0; i < callers.length; i += 1) {
    const c = callers[i];
    const tag = `${label} caller[${i}]`;
    assert.strictEqual(typeof c.name, "string", `${tag}: name must be string`);
    assert.ok(c.name.trim().length > 0, `${tag}: name must be non-empty`);
    assert.strictEqual(typeof c.file, "string", `${tag}: file must be string`);
    const absFile = resolveInRepo(repoRoot, c.file);
    assert.ok(fs.existsSync(absFile), `${tag}: file must exist on disk (${absFile})`);
    assert.ok(Number.isInteger(c.line) && c.line >= 1, `${tag}: line must be 1-based positive int`);
    assert.ok(Number.isInteger(c.column) && c.column >= 1, `${tag}: column must be 1-based positive int`);
    assert.ok(
      Number.isInteger(c.callerDefLine) && c.callerDefLine >= 1,
      `${tag}: callerDefLine must be 1-based positive int`
    );
    assert.strictEqual(typeof c.inWorkspace, "boolean", `${tag}: inWorkspace must be boolean`);
    assert.strictEqual(typeof c.snippet, "string", `${tag}: snippet must be string`);
    assert.ok(c.snippet.length > 0, `${tag}: snippet must be non-empty`);
    assert.strictEqual(c.snippet, c.snippet.trim(), `${tag}: snippet must be trimmed`);
  }
}

// ===========================================================================
// 1. `column-80` (TypeScript) self-dogfooding end-to-end (always runs).
// ===========================================================================

test("dogfood [column-80 / TypeScript]: shape DropCause, batch shape, callers walkDataShape (+ usages/reach), clean stop", async (t) => {
  const dataShapeAbs = fs.realpathSync(path.join(REPO_ROOT, "src", "core", "dataShape.ts"));
  const shapeCoreAbs = fs.realpathSync(path.join(REPO_ROOT, "src", "cli", "shapeCore.ts"));
  const expectedDropCauseLine = findUniqueLine(dataShapeAbs, /^\s*export\s+type\s+DropCause\b/);
  const expectedDropCauseVariants = extractTypeAliasStringLiterals(
    dataShapeAbs,
    expectedDropCauseLine
  );

  await withRepoDaemon("c80-ts", REPO_ROOT, async (run) => {
    let dropCauseDefinedIn = null;

    await t.test("c80 shape DropCause --lang typescript (JSON + text)", async () => {
      const jsonRes = await runC80(
        ["shape", "DropCause", "--lang", "typescript", "--wait-ready", "60000", "--json"],
        { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        jsonRes.status,
        0,
        `shape DropCause --json must exit 0; stdout=${JSON.stringify(jsonRes.stdout)} stderr=${JSON.stringify(jsonRes.stderr)}`
      );
      assertValidEnvelope(jsonRes, "column-80 shape DropCause --json", "shape");
      assert.strictEqual(jsonRes.json.ok, true);
      assert.strictEqual(
        fs.realpathSync(jsonRes.json.meta.workspaceRoot),
        REPO_ROOT,
        "meta.workspaceRoot must canonicalize to REPO_ROOT"
      );

      const r = jsonRes.json.result;
      assertShapeEnvelopeBase(r, "DropCause", "typescript");
      assert.strictEqual(r.typeName, "DropCause");
      assert.strictEqual(
        fs.realpathSync(resolveInRepo(REPO_ROOT, r.definedIn)),
        dataShapeAbs,
        `DropCause definedIn must resolve to src/core/dataShape.ts, got ${JSON.stringify(r.definedIn)}`
      );
      assert.strictEqual(
        r.definedLine,
        expectedDropCauseLine,
        `DropCause definedLine must match actual export type DropCause line (${expectedDropCauseLine}), got ${r.definedLine}`
      );
      dropCauseDefinedIn = r.definedIn;

      const defsText = joinedDefsText(r.defs);
      for (const [surfaceName, surface] of [
        ["block", r.block],
        ["defs", defsText],
      ]) {
        for (const variant of expectedDropCauseVariants) {
          assert.match(
            surface,
            new RegExp(`["']${variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`),
            `DropCause ${surfaceName} must contain literal union variant "${variant}"; got:\n${surface}`
          );
        }
        assert.doesNotMatch(
          surface,
          /\bcharAt\b/,
          `DropCause ${surfaceName} must NOT leak String.prototype.charAt; got:\n${surface}`
        );
        assert.doesNotMatch(
          surface,
          /\btoString\b/,
          `DropCause ${surfaceName} must NOT leak String.prototype.toString; got:\n${surface}`
        );
      }

      // Text mode verification
      const textRes = await runC80(
        ["shape", "DropCause", "--lang", "typescript", "--wait-ready", "60000"],
        { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      assert.strictEqual(
        textRes.status,
        0,
        `shape DropCause text must exit 0; stdout=${JSON.stringify(textRes.stdout)} stderr=${JSON.stringify(textRes.stderr)}`
      );
      const firstLine = (textRes.stdout || "")
        .split(/\r?\n/)
        .find((line) => line.trim().length > 0) || "";
      const expectedShownPath = path.relative(REPO_ROOT, fs.realpathSync(dropCauseDefinedIn)).split(path.sep).join("/");
      assert.ok(
        firstLine.includes(`${expectedShownPath}:${expectedDropCauseLine}`),
        `DropCause text header must render workspace-relative <definedIn>:<definedLine> (${expectedShownPath}:${expectedDropCauseLine}); got header: ${JSON.stringify(firstLine)}`
      );
      for (const variant of expectedDropCauseVariants) {
        assert.match(
          textRes.stdout,
          new RegExp(`["']${variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`),
          `DropCause text output must contain "${variant}"`
        );
      }
      assert.doesNotMatch(textRes.stdout, /\bcharAt\b/, "DropCause text must not contain charAt");
      assert.doesNotMatch(textRes.stdout, /\btoString\b/, "DropCause text must not contain toString");
    });

    await t.test(
      "batch c80 shape DropCause DefinitelyMissingV82Type CallersResult --lang typescript --json",
      async () => {
        const batchRes = await runC80(
          [
            "shape",
            "DropCause",
            "DefinitelyMissingV82Type",
            "CallersResult",
            "--lang",
            "typescript",
            "--json",
          ],
          { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
        );
        snapshotDaemonTree(run);

        assert.strictEqual(
          batchRes.status,
          0,
          `batch shape must exit 0 when at least one symbol resolves; stdout=${JSON.stringify(batchRes.stdout)} stderr=${JSON.stringify(batchRes.stderr)}`
        );
        assertValidEnvelope(batchRes, "column-80 batch shape", "shape");
        assert.strictEqual(batchRes.json.ok, true);

        const r = batchRes.json.result;
        assert.strictEqual(r.batch, true, "batch shape result.batch must be true");
        assert.ok(Array.isArray(r.results), "batch shape result.results must be an array");
        assert.strictEqual(r.results.length, 3, "batch shape must return 3 items in order");

        const [item0, item1, item2] = r.results;

        assert.strictEqual(item0.typeName, "DropCause");
        assert.strictEqual(item0.ok, true, `DropCause item must succeed; got ${JSON.stringify(item0)}`);
        assertShapeEnvelopeBase(item0.result, "batch DropCause", "typescript");
        assert.strictEqual(item0.result.definedLine, expectedDropCauseLine);
        assert.strictEqual(
          fs.realpathSync(resolveInRepo(REPO_ROOT, item0.result.definedIn)),
          dataShapeAbs
        );
        for (const variant of expectedDropCauseVariants) {
          assert.match(
            item0.result.block,
            new RegExp(`["']${variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`),
            `batch DropCause block must contain literal union variant "${variant}"`
          );
        }
        assert.doesNotMatch(item0.result.block, /\bcharAt\b/);
        assert.doesNotMatch(item0.result.block, /\btoString\b/);

        assert.strictEqual(item1.typeName, "DefinitelyMissingV82Type");
        assert.strictEqual(item1.ok, false, "DefinitelyMissingV82Type must have ok: false");
        assert.strictEqual(item1.result, undefined, "failed batch item must not carry result");
        assert.ok(item1.error && typeof item1.error === "object", "failed batch item must carry error");
        assert.strictEqual(
          item1.error.code,
          "not-found",
          `missing symbol error.code must be "not-found", got ${JSON.stringify(item1.error.code)}`
        );

        assert.strictEqual(item2.typeName, "CallersResult");
        assert.strictEqual(item2.ok, true, `CallersResult item must succeed; got ${JSON.stringify(item2)}`);
        assertShapeEnvelopeBase(item2.result, "batch CallersResult", "typescript");
        const callersResultFile = resolveInRepo(REPO_ROOT, item2.result.definedIn);
        assert.ok(
          isInsideCanonicalRoot(callersResultFile, REPO_ROOT),
          `CallersResult definedIn must be inside REPO_ROOT: ${callersResultFile}`
        );
        assert.match(
          diskLineAt(callersResultFile, item2.result.definedLine),
          /\bCallersResult\b/,
          `CallersResult definedLine (${item2.result.definedLine}) must point to its declaration on disk`
        );
      }
    );

    await t.test("c80 callers src/core/dataShape.ts::walkDataShape --json", async () => {
      const res = await runC80(
        ["callers", "src/core/dataShape.ts::walkDataShape", "--json"],
        { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `callers walkDataShape must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "column-80 callers walkDataShape", "callers");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assert.strictEqual(r.languageId, "typescript");
      assert.strictEqual(
        fs.realpathSync(resolveInRepo(REPO_ROOT, r.file)),
        dataShapeAbs,
        `target file must resolve to src/core/dataShape.ts, got ${JSON.stringify(r.file)}`
      );
      assert.ok(Number.isInteger(r.line) && r.line >= 1, "target line must be 1-based positive int");
      assert.match(
        diskLineAt(dataShapeAbs, r.line),
        /\bwalkDataShape\b/,
        `target line (${r.line}) must match walkDataShape declaration in dataShape.ts`
      );
      assert.strictEqual(r.provenZero, false, "provenZero must be false when callers exist");
      assert.ok(
        Number.isInteger(r.blastCount) && r.blastCount >= 1,
        `blastCount must be >= 1, got ${JSON.stringify(r.blastCount)}`
      );
      assert.strictEqual(typeof r.truncated, "boolean", "truncated must be boolean");
      assert.strictEqual(r.usages, undefined, "usages must be omitted when --usages is not passed");
      assert.strictEqual(r.reach, undefined, "reach must be omitted when --reach is not passed");

      assertCallerEntriesValid(r.callers, REPO_ROOT, "walkDataShape");

      const shapeCoreCaller = r.callers.find(
        (c) => fs.realpathSync(resolveInRepo(REPO_ROOT, c.file)) === shapeCoreAbs
      );
      assert.ok(
        shapeCoreCaller,
        `expected at least one caller in src/cli/shapeCore.ts; got files: ${JSON.stringify(r.callers.map((c) => c.file))}`
      );
      assert.strictEqual(
        shapeCoreCaller.inWorkspace,
        true,
        "shapeCore.ts caller must have inWorkspace === true"
      );
      assert.strictEqual(
        shapeCoreCaller.snippet,
        diskLineAt(shapeCoreAbs, shapeCoreCaller.line).trim(),
        "shapeCore.ts caller snippet must match trimmed call-site line on disk"
      );
    });

    await t.test(
      "c80 callers src/core/dataShape.ts::walkDataShape --usages --reach --json",
      async () => {
        const res = await runC80(
          ["callers", "src/core/dataShape.ts::walkDataShape", "--usages", "--reach", "--json"],
          { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
        );
        snapshotDaemonTree(run);

        assert.strictEqual(
          res.status,
          0,
          `callers --usages --reach must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
        );
        assertValidEnvelope(res, "column-80 callers --usages --reach", "callers");
        assert.strictEqual(res.json.ok, true);

        const r = res.json.result;
        assert.strictEqual(r.languageId, "typescript");
        assert.strictEqual(r.provenZero, false);
        assert.ok(r.blastCount >= 1);
        assert.ok(Array.isArray(r.callers) && r.callers.length >= 1);

        // --usages workspace-only invariant
        assert.ok(
          Array.isArray(r.usages) && r.usages.length >= 1,
          `--usages must return a non-empty array; got ${JSON.stringify(r.usages)}`
        );
        for (let i = 0; i < r.usages.length; i += 1) {
          const u = r.usages[i];
          const absFile = resolveInRepo(REPO_ROOT, u.file);
          assert.ok(fs.existsSync(absFile), `usages[${i}].file must exist: ${absFile}`);
          assert.ok(
            isInsideCanonicalRoot(absFile, REPO_ROOT),
            `usages[${i}].file leaked outside REPO_ROOT: ${absFile}`
          );
          assert.ok(
            Number.isInteger(u.startLine) && u.startLine >= 1,
            `usages[${i}].startLine must be >= 1`
          );
          assert.ok(
            Number.isInteger(u.endLine) && u.endLine >= u.startLine,
            `usages[${i}].endLine must be >= startLine`
          );
          assert.strictEqual(typeof u.text, "string", `usages[${i}].text must be string`);
          assert.ok(u.text.trim().length > 0, `usages[${i}].text must be non-empty`);
        }

        // --reach direct workspace callees contract
        assert.ok(
          Array.isArray(r.reach),
          `--reach must return an array; got ${JSON.stringify(r.reach)}`
        );
        for (let i = 0; i < r.reach.length; i += 1) {
          const entry = r.reach[i];
          assert.strictEqual(typeof entry.name, "string", `reach[${i}].name must be string`);
          assert.ok(entry.name.trim().length > 0, `reach[${i}].name must be non-empty`);
          assert.strictEqual(typeof entry.file, "string", `reach[${i}].file must be string`);
          const absFile = resolveInRepo(REPO_ROOT, entry.file);
          assert.ok(fs.existsSync(absFile), `reach[${i}].file must exist: ${absFile}`);
          assert.ok(
            isInsideCanonicalRoot(absFile, REPO_ROOT),
            `reach[${i}].file must be strictly inside REPO_ROOT: ${absFile}`
          );
          assert.ok(
            Number.isInteger(entry.line) && entry.line >= 1,
            `reach[${i}].line must be 1-based positive int`
          );
          assert.strictEqual(typeof entry.signature, "string", `reach[${i}].signature must be string`);
          assert.ok(entry.signature.trim().length > 0, `reach[${i}].signature must be non-empty`);
        }
      }
    );

    await t.test("c80 stop --root <REPO_ROOT> leaves zero live c80d/tsWorker", async () => {
      await assertCleanStopAndZeroOrphans(run, "column-80");
    });
  });
});

// ===========================================================================
// 2. `arrow-rs-object-store` (Rust) real-repo dogfooding (read-only, gated).
// ===========================================================================

test("dogfood [arrow-rs-object-store / Rust]: PutOptions derives, Error --file, Attributes::insert callers, clean stop", async (t) => {
  if (!fs.existsSync(ARROW_RS_DIR) || !fs.existsSync(path.join(ARROW_RS_DIR, "Cargo.toml"))) {
    return t.skip(`arrow-rs-object-store repo absent at ${ARROW_RS_DIR}`);
  }
  if (!hasBinary("rust-analyzer")) {
    return t.skip("rust-analyzer is not on PATH");
  }
  if (!hasBinary("cargo")) {
    return t.skip("cargo is not on PATH");
  }

  const arrowRoot = fs.realpathSync(ARROW_RS_DIR);
  const libRsAbs = fs.realpathSync(path.join(arrowRoot, "src", "lib.rs"));
  const expectedPutOptionsLine = findUniqueLine(
    libRsAbs,
    /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+PutOptions\b/
  );

  await withRepoDaemon("arrow", arrowRoot, async (run) => {
    await t.test("c80 shape PutOptions --lang rust (JSON + text)", async () => {
      const jsonRes = await runC80(
        ["shape", "PutOptions", "--lang", "rust", "--wait-ready", "90000", "--json"],
        { cwd: arrowRoot, runtimeDir: run.runtimeDir, timeoutMs: 150000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        jsonRes.status,
        0,
        `arrow-rs shape PutOptions --json must exit 0; stdout=${JSON.stringify(jsonRes.stdout)} stderr=${JSON.stringify(jsonRes.stderr)}`
      );
      assertValidEnvelope(jsonRes, "arrow-rs shape PutOptions --json", "shape");
      assert.strictEqual(jsonRes.json.ok, true);

      const r = jsonRes.json.result;
      assertShapeEnvelopeBase(r, "PutOptions", "rust");
      assert.strictEqual(r.typeName, "PutOptions");
      assert.ok(
        r.definedIn.endsWith(path.join("src", "lib.rs")) || r.definedIn.endsWith("src/lib.rs"),
        `PutOptions definedIn must end with src/lib.rs, got ${JSON.stringify(r.definedIn)}`
      );
      assert.strictEqual(
        fs.realpathSync(resolveInRepo(arrowRoot, r.definedIn)),
        libRsAbs
      );
      assert.strictEqual(
        r.definedLine,
        expectedPutOptionsLine,
        `PutOptions definedLine must match struct PutOptions on disk (${expectedPutOptionsLine}), got ${r.definedLine}`
      );

      for (const [surfaceName, surface] of [
        ["block", r.block],
        ["defs", joinedDefsText(r.defs)],
      ]) {
        const derives = extractRustDeriveAttributes(surface);
        assert.ok(
          derives.includes("#[derive("),
          `PutOptions ${surfaceName} must include #[derive(...)]; got:\n${surface.slice(0, 1500)}`
        );
        for (const trait of ["Debug", "Clone", "Default"]) {
          assert.match(
            derives,
            new RegExp(`\\b${trait}\\b`),
            `PutOptions ${surfaceName} #[derive(...)] must include ${trait}; got:\n${derives}`
          );
        }
      }

      const textRes = await runC80(
        ["shape", "PutOptions", "--lang", "rust", "--wait-ready", "90000"],
        { cwd: arrowRoot, runtimeDir: run.runtimeDir, timeoutMs: 150000 }
      );
      assert.strictEqual(
        textRes.status,
        0,
        `arrow-rs shape PutOptions text must exit 0; stdout=${JSON.stringify(textRes.stdout)} stderr=${JSON.stringify(textRes.stderr)}`
      );
      const firstLine = (textRes.stdout || "")
        .split(/\r?\n/)
        .find((line) => line.trim().length > 0) || "";
      assert.ok(
        firstLine.includes(`src/lib.rs:${expectedPutOptionsLine}`) ||
          firstLine.includes(`${path.join("src", "lib.rs")}:${expectedPutOptionsLine}`),
        `PutOptions text header must contain src/lib.rs:${expectedPutOptionsLine}; got: ${JSON.stringify(firstLine)}`
      );
      const textDerives = extractRustDeriveAttributes(textRes.stdout);
      for (const trait of ["Debug", "Clone", "Default"]) {
        assert.match(
          textDerives,
          new RegExp(`\\b${trait}\\b`),
          `PutOptions text output #[derive(...)] must include ${trait}`
        );
      }
    });

    await t.test("c80 shape Error --file src/lib.rs --json", async () => {
      const res = await runC80(
        ["shape", "Error", "--file", "src/lib.rs", "--wait-ready", "90000", "--json"],
        { cwd: arrowRoot, runtimeDir: run.runtimeDir, timeoutMs: 150000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `arrow-rs shape Error --file src/lib.rs must exit 0 (NOT ambiguous-symbol); stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "arrow-rs shape Error --file src/lib.rs", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertShapeEnvelopeBase(r, "arrow-rs Error", "rust");
      assert.ok(
        r.definedIn.endsWith(path.join("src", "lib.rs")) || r.definedIn.endsWith("src/lib.rs"),
        `Error definedIn must end with src/lib.rs, got ${JSON.stringify(r.definedIn)}`
      );
      assert.strictEqual(
        fs.realpathSync(resolveInRepo(arrowRoot, r.definedIn)),
        libRsAbs
      );
      assert.match(
        diskLineAt(libRsAbs, r.definedLine),
        /\bError\b/,
        `Error definedLine (${r.definedLine}) must match declaration in src/lib.rs`
      );
    });

    await t.test("c80 callers src/attributes.rs::Attributes::insert --json", async () => {
      const res = await runC80(
        ["callers", "src/attributes.rs::Attributes::insert", "--wait-ready", "90000", "--json"],
        { cwd: arrowRoot, runtimeDir: run.runtimeDir, timeoutMs: 150000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `arrow-rs callers Attributes::insert must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "arrow-rs callers Attributes::insert", "callers");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assert.strictEqual(r.languageId, "rust");
      assert.strictEqual(r.provenZero, false);
      assert.ok(Number.isInteger(r.blastCount) && r.blastCount >= 1);
      assertCallerEntriesValid(r.callers, arrowRoot, "Attributes::insert");

      const workspaceCaller = r.callers.find(
        (c) =>
          c.inWorkspace === true &&
          isInsideCanonicalRoot(resolveInRepo(arrowRoot, c.file), arrowRoot)
      );
      assert.ok(
        workspaceCaller,
        `expected at least one real crate caller inside ${arrowRoot}; got: ${JSON.stringify(r.callers)}`
      );
    });

    await t.test("c80 stop --root <arrowDir> leaves zero live orphans", async () => {
      await assertCleanStopAndZeroOrphans(run, "arrow-rs-object-store");
    });
  });
});

// ===========================================================================
// 3. `badger` (Go) real-repo dogfooding (read-only, gated).
// ===========================================================================

test("dogfood [badger / Go]: Options, table.Options, WriteBatch, Entry, Item, CompressionType, OpenTable callers, clean stop", async (t) => {
  if (!fs.existsSync(BADGER_DIR) || !fs.existsSync(path.join(BADGER_DIR, "go.mod"))) {
    return t.skip(`badger repo absent at ${BADGER_DIR}`);
  }
  if (!hasBinary("gopls")) {
    return t.skip("gopls is not on PATH");
  }
  if (!hasBinary("go")) {
    return t.skip("go is not on PATH");
  }

  const badgerRoot = fs.realpathSync(BADGER_DIR);
  const tableGoAbs = fs.realpathSync(path.join(badgerRoot, "table", "table.go"));
  const iteratorGoAbs = fs.realpathSync(path.join(badgerRoot, "iterator.go"));

  await withRepoDaemon("badger", badgerRoot, async (run) => {
    await t.test("c80 shape Options --file table/table.go --json", async () => {
      const res = await runC80(
        ["shape", "Options", "--file", "table/table.go", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger shape Options --file table/table.go must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger Options --file table/table.go", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertShapeEnvelopeBase(r, "badger Options --file table/table.go", "go");
      assert.ok(
        r.definedIn.endsWith(path.join("table", "table.go")) ||
          r.definedIn.endsWith("table/table.go"),
        `definedIn must end with table/table.go, got ${JSON.stringify(r.definedIn)}`
      );
      assert.strictEqual(fs.realpathSync(resolveInRepo(badgerRoot, r.definedIn)), tableGoAbs);
      assert.match(diskLineAt(tableGoAbs, r.definedLine), /\bOptions\b/);
      assertGoStructHasFields(r.block, "badger Options --file table/table.go");
    });

    await t.test("c80 shape table.Options --lang go --json", async () => {
      const res = await runC80(
        ["shape", "table.Options", "--lang", "go", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger shape table.Options must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger table.Options", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertShapeEnvelopeBase(r, "badger table.Options", "go");
      assert.ok(
        r.definedIn.endsWith(path.join("table", "table.go")) ||
          r.definedIn.endsWith("table/table.go"),
        `definedIn must end with table/table.go, got ${JSON.stringify(r.definedIn)}`
      );
      assert.strictEqual(fs.realpathSync(resolveInRepo(badgerRoot, r.definedIn)), tableGoAbs);
      assertGoStructHasFields(r.block, "badger table.Options");
    });

    await t.test("c80 shape WriteBatch --lang go --json", async () => {
      const res = await runC80(
        ["shape", "WriteBatch", "--lang", "go", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger shape WriteBatch must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger WriteBatch", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertShapeEnvelopeBase(r, "badger WriteBatch", "go");
      assertGoStructHasFields(r.block, "badger WriteBatch");
      assert.match(
        r.block,
        /\bFlush\s*\(/,
        `WriteBatch block must include exported method Flush; got:\n${r.block.slice(0, 2000)}`
      );
      assert.match(
        r.block,
        /\bSetEntry\s*\(/,
        `WriteBatch block must include exported method SetEntry; got:\n${r.block.slice(0, 2000)}`
      );
    });

    await t.test("c80 shape Entry --lang go --json", async () => {
      const res = await runC80(
        ["shape", "Entry", "--lang", "go", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger shape Entry must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger Entry", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertShapeEnvelopeBase(r, "badger Entry", "go");
      const structSpan = assertGoStructHasFields(r.block, "badger Entry");
      const outsideStruct = (
        r.block.slice(0, structSpan.start) +
        "\n" +
        r.block.slice(structSpan.end)
      )
        .split(/\r?\n/)
        .map((line) => line.replace(/\/\/.*$/, ""))
        .join("\n");
      assert.match(
        outsideStruct,
        /(?:^|[\s.*)])[A-Z][A-Za-z0-9_]*\s*\(/m,
        `Entry block must include exported methods in addition to struct fields (never starved); got:\n${r.block.slice(0, 2000)}`
      );
    });

    await t.test("c80 shape Item --file iterator.go --json", async () => {
      const res = await runC80(
        ["shape", "Item", "--file", "iterator.go", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger shape Item --file iterator.go must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger Item --file iterator.go", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertShapeEnvelopeBase(r, "badger Item --file iterator.go", "go");
      assert.ok(
        r.definedIn.endsWith("iterator.go"),
        `Item definedIn must end with iterator.go, got ${JSON.stringify(r.definedIn)}`
      );
      assert.strictEqual(fs.realpathSync(resolveInRepo(badgerRoot, r.definedIn)), iteratorGoAbs);
      assert.match(diskLineAt(iteratorGoAbs, r.definedLine), /\bItem\b/);
    });

    await t.test("c80 shape CompressionType --lang go --json", async () => {
      const res = await runC80(
        ["shape", "CompressionType", "--lang", "go", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger shape CompressionType must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger CompressionType", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertShapeEnvelopeBase(r, "badger CompressionType", "go");
      assert.match(
        r.block,
        /\bconst\b/,
        `CompressionType block must include const enum declarations; got:\n${r.block}`
      );
      for (const variant of ["None", "Snappy", "ZSTD"]) {
        assert.match(
          r.block,
          new RegExp(`\\b${variant}\\b`),
          `CompressionType block must include const variant ${variant}; got:\n${r.block}`
        );
      }
    });

    await t.test("c80 callers table/table.go::OpenTable --json", async () => {
      const res = await runC80(
        ["callers", "table/table.go::OpenTable", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger callers table/table.go::OpenTable must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger callers OpenTable", "callers");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assert.strictEqual(r.languageId, "go");
      assert.strictEqual(r.provenZero, false);
      assert.ok(Number.isInteger(r.blastCount) && r.blastCount >= 1);
      assertCallerEntriesValid(r.callers, badgerRoot, "badger OpenTable");

      const workspaceCaller = r.callers.find(
        (c) =>
          c.inWorkspace === true &&
          isInsideCanonicalRoot(resolveInRepo(badgerRoot, c.file), badgerRoot)
      );
      assert.ok(
        workspaceCaller,
        `expected at least one real workspace caller inside ${badgerRoot}; got: ${JSON.stringify(r.callers)}`
      );
    });

    await t.test("c80 stop --root <badgerDir> leaves zero live orphans", async () => {
      await assertCleanStopAndZeroOrphans(run, "badger");
    });
  });
});

// ===========================================================================
// 4. Skill template & docs deliverable (`docs/c80-cli/SKILL-template.md`).
// ===========================================================================

function extractTwoLineAgentsPointer(content) {
  const agentsIdx = content.search(/\bAGENTS\.md\b/);
  if (agentsIdx === -1) return null;

  const afterAgents = content.slice(agentsIdx);

  // Check fenced code blocks after the AGENTS.md heading/mention.
  const fenceRe = /```[^\n]*\n([\s\S]*?)```/g;
  let match;
  while ((match = fenceRe.exec(afterAgents)) !== null) {
    const rawLines = match[1]
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const bodyLines =
      rawLines.length > 0 && /^#+\s/.test(rawLines[0]) ? rawLines.slice(1) : rawLines;
    if (bodyLines.length === 2 && /\bc80\b/.test(bodyLines.join("\n"))) {
      return bodyLines;
    }
  }

  // Fallback: consecutive blockquote lines immediately under AGENTS.md mention.
  const quoteBlocks = afterAgents.match(/(?:^>\s*[^\n]+\n?){2,}/gm) || [];
  for (const block of quoteBlocks) {
    const lines = block
      .split(/\r?\n/)
      .map((line) => line.replace(/^>\s*/, "").trim())
      .filter((line) => line.length > 0);
    const bodyLines =
      lines.length > 0 && /^#+\s/.test(lines[0]) ? lines.slice(1) : lines;
    if (bodyLines.length === 2 && /\bc80\b/.test(bodyLines.join("\n"))) {
      return bodyLines;
    }
  }

  return null;
}

test("deliverable [docs/c80-cli/SKILL-template.md]: shape batch/--file, no Go caveat, callers flags, 2-line AGENTS.md pointer", (t) => {
  t.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs live in docs/c80-cli/README.md and parity is checked by c80-v98-p4-oracle.test.cjs");
  return;
  assert.ok(
    fs.existsSync(SKILL_TEMPLATE_PATH) && fs.statSync(SKILL_TEMPLATE_PATH).isFile(),
    `required skill template missing at ${SKILL_TEMPLATE_PATH}`
  );
  const content = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  assert.ok(content.trim().length > 0, "SKILL-template.md must be non-empty");

  // 1. `c80 shape` usage including multi-symbol batching and `--file` disambiguation.
  assert.match(content, /\bc80\s+shape\b/, "SKILL-template.md must document `c80 shape`");
  assert.ok(
    /\bc80\s+shape\s+(?:<[^>]+>|[A-Za-z_][A-Za-z0-9_.]*)\s+(?:<[^>]+>|[A-Za-z_][A-Za-z0-9_.]*)/.test(
      content
    ) || /\bc80\s+shape\s+<[^>]*\.\.\.>/.test(content),
    "SKILL-template.md must document multi-symbol batching (`c80 shape <TypeName...>` or `c80 shape TypeA TypeB`)"
  );
  assert.match(
    content,
    /\bc80\s+shape\b[^\n]*--file\b/,
    "SKILL-template.md must document `c80 shape ... --file` disambiguation"
  );

  // 2. Must NOT carry the old Session 3 Go `shape` `not-found` caveat/workaround.
  assert.doesNotMatch(
    content,
    /\bgo\b[^\n]{0,120}(?:not[- ]found|caveat|workaround|broken|skip\s+`?c80\s+shape|avoid\s+`?c80\s+shape)/i,
    "SKILL-template.md must NOT retain the obsolete Session 3 Go `shape` not-found caveat/workaround"
  );
  assert.doesNotMatch(
    content,
    /\b(?:not[- ]found|caveat|workaround)\b[^\n]{0,120}\bgo\b/i,
    "SKILL-template.md must NOT retain the obsolete Session 3 Go `shape` not-found caveat/workaround"
  );
  assert.doesNotMatch(
    content,
    /\b(?:skip|avoid|don't\s+use|do\s+not\s+use)\b[^\n]{0,80}\bc80\s+shape\b[^\n]{0,80}\bgo\b/i,
    "SKILL-template.md must NOT advise skipping `c80 shape` on Go"
  );

  // 3. `c80 callers` usage including `--usages`, `--reach`, `--json`.
  assert.match(content, /\bc80\s+callers\b/, "SKILL-template.md must document `c80 callers`");
  assert.match(
    content,
    /\bc80\s+callers\b[^\n]*::/,
    "SKILL-template.md must document `<file>::<symbol>` targeting for `c80 callers`"
  );
  for (const flag of ["--usages", "--reach", "--json"]) {
    assert.match(
      content,
      new RegExp(`(?:^|[^\\w-])${flag}\\b`),
      `SKILL-template.md must document \`${flag}\` flag for \`c80 callers\``
    );
  }

  // 4. 2-line `AGENTS.md` pointer block so harness packs achieve full activation.
  assert.match(content, /\bAGENTS\.md\b/, "SKILL-template.md must include an AGENTS.md pointer section");
  const pointerLines = extractTwoLineAgentsPointer(content);
  assert.ok(
    pointerLines && pointerLines.length === 2,
    "SKILL-template.md must include a copy-pasteable 2-line `AGENTS.md` pointer block referencing `c80`"
  );
});
