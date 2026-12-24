"use strict";

// Blind Oracle contract tests for session-v83 Phase 3:
//   Version bump (0.2.0), Skill/Docs update, Real-Repo Dogfooding (`column-80`,
//   `arrow-rs-object-store`, `badger`), and Packaged npm Tarball Smoke.
//
// Black-box only. Nothing here imports or inspects src/** internals; it drives
// `node dist/c80.cjs` and `node scripts/stage-cli-pkg.mjs` strictly as black
// boxes (reading target repo source lines on disk solely to verify ground-truth
// line numbers, line counts, and verbatim slices).
//
// Bound strictly to session-v83/goal.md ("Hard Constraints", "Frozen Wire & CLI
// Contract", and "Phase 3: Real-Repo Dogfooding, Skill/Docs Update, and v0.2.0
// Packaging"):
//   1. Version & Skill/Docs Contract Suite (always runs, spawns zero daemons)
//   2. Self-Dogfooding on `column-80` (TypeScript, always runs on REPO_ROOT)
//   3. Real-Repo Dogfooding on `arrow-rs-object-store` (Rust, gated on repo +
//      `cargo` + `rust-analyzer`)
//   4. Real-Repo Dogfooding on `badger` (Go, gated on repo + `go` + `gopls`)
//   5. Packaged npm Tarball Smoke (`@utilitydelta/c80@0.2.0` extracted outside
//      REPO_ROOT, always runs across TS + Python)
//
// Isolation: every daemon suite creates a fresh 0700 C80_RUNTIME_DIR (< 100
// byte socket path), pins C80_IDLE_MS=600000, stops its daemon via
// `c80 stop --root`, verifies zero live c80d/child LSP/worker orphans via `ps`,
// kills any surviving tracked PIDs as a backstop in try/finally and test.after,
// and deletes all temporary directories. Donor repos are strictly read-only.
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const EXPECTED_VERSION = "0.10.0";
const FRONTIER_PACK_BUDGET = 2000;

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");
const CLI_README_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "README.md");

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

const VALID_OUTLINE_KINDS = new Set([
  "module",
  "class",
  "struct",
  "interface",
  "trait",
  "enum",
  "type",
  "impl",
  "function",
  "method",
  "constructor",
  "constant",
  "variable",
  "field",
  "other",
]);

const VALID_PACK_DROPPED_SECTIONS = new Set(["shape", "reach", "callers", "usages"]);
const VALID_PACK_DROPPED_CAUSES = new Set([
  "budget",
  "max-types",
  "ambiguous",
  "not-found",
  "truncated",
]);

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated temp/runtime dirs & guaranteed zero-orphan cleanup.
// ---------------------------------------------------------------------------

const activeRuns = new Set();
const trackedPids = new Set();
const tempDirs = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  assert.ok(
    path.join(dir, "0".repeat(32) + ".sock").length < 100,
    `socket path under ${dir} must remain < 100 bytes for macOS/Linux parity`
  );
  return dir;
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

function runC80(
  args,
  {
    binPath = C80_BIN,
    cwd = REPO_ROOT,
    runtimeDir,
    envPath = PATH_WITH_BIN,
    envExtra = {},
    timeoutMs = 120000,
  }
) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: envPath,
      C80_IDLE_MS: "600000",
      ...envExtra,
    };
    if (runtimeDir !== undefined) {
      env.C80_RUNTIME_DIR = runtimeDir;
    }

    const child = spawn(process.execPath, [binPath, ...args], {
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
      [run.binPath, "status", "--root", run.repoRoot, "--json"],
      {
        cwd: run.repoRoot,
        env: {
          ...process.env,
          PATH: run.envPath,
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
    // Best-effort status lookup; ps scan still runs below.
  }

  try {
    for (const entry of fs.readdirSync(run.runtimeDir)) {
      if (!entry.endsWith(".pid")) continue;
      const pid = Number(fs.readFileSync(path.join(run.runtimeDir, entry), "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        run.daemonPids.add(pid);
        trackedPids.add(pid);
      }
    }
  } catch {
    // Best-effort pidfile lookup.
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

function stopDaemonSync(run) {
  if (!fs.existsSync(run.repoRoot) || !fs.existsSync(run.runtimeDir)) return;
  try {
    spawnSync(process.execPath, [run.binPath, "stop", "--root", run.repoRoot, "--json"], {
      cwd: run.repoRoot,
      env: {
        ...process.env,
        PATH: run.envPath,
        C80_RUNTIME_DIR: run.runtimeDir,
        C80_IDLE_MS: "600000",
      },
      encoding: "utf8",
      timeout: 20000,
    });
  } catch {
    // Fallback SIGKILL runs below.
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
    `${label}: expected at least one live c80d PID before stop (proving daemon was actually running)`
  );

  const stopRes = await runC80(["stop", "--root", run.repoRoot, "--json"], {
    binPath: run.binPath,
    cwd: run.repoRoot,
    runtimeDir: run.runtimeDir,
    envPath: run.envPath,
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
    stopDaemonSync(run);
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
        // Already dead.
      }
    }
  } finally {
    try {
      fs.rmSync(run.runtimeDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }
  }
}

async function withRepoDaemon(
  repoRoot,
  fn,
  { binPath = C80_BIN, envPath = PATH_WITH_BIN } = {}
) {
  assert.ok(fs.existsSync(binPath), `built CLI missing at ${binPath} (run npm run build:cli)`);
  const canonicalRepo = fs.realpathSync(repoRoot);
  const runtimeDir = mkRuntimeDir("c80-");

  const run = {
    binPath,
    envPath,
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
        // Already dead.
      }
    }
  }
  await sleep(50);
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

// ---------------------------------------------------------------------------
// Shared disk & frozen wire-contract assertion helpers.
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

function readDiskInfo(absFile) {
  const rawContent = fs.readFileSync(absFile, "utf8");
  const rawLines = rawContent.split(/\r?\n/);
  const logicalLines =
    rawLines.length > 0 && rawLines[rawLines.length - 1] === ""
      ? rawLines.slice(0, -1)
      : rawLines;
  return {
    content: rawContent,
    rawLines,
    logicalLines,
    lineCount: logicalLines.length,
    rawLineCount: rawLines.length,
  };
}

function diskLineAt(absFile, oneBasedLine) {
  const { rawLines } = readDiskInfo(absFile);
  assert.ok(
    Number.isInteger(oneBasedLine) && oneBasedLine >= 1 && oneBasedLine <= rawLines.length,
    `line ${oneBasedLine} out of range for ${absFile} (1..${rawLines.length})`
  );
  return rawLines[oneBasedLine - 1];
}

function findUniqueLine(absFile, pattern) {
  const { logicalLines } = readDiskInfo(absFile);
  const matches = [];
  for (let i = 0; i < logicalLines.length; i += 1) {
    if (pattern.test(logicalLines[i])) {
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

function assertOutlineSymbolValid(sym, totalLines, label) {
  assert.ok(sym && typeof sym === "object", `${label}: symbol must be an object`);
  assert.strictEqual(typeof sym.name, "string", `${label}: name must be string`);
  assert.ok(sym.name.trim().length > 0, `${label}: name must be non-empty`);
  assert.strictEqual(typeof sym.qualifiedName, "string", `${label}: qualifiedName must be string`);
  assert.ok(sym.qualifiedName.trim().length > 0, `${label}: qualifiedName must be non-empty`);
  assert.ok(
    VALID_OUTLINE_KINDS.has(sym.kind),
    `${label}: kind must be a valid OutlineSymbolKind, got ${JSON.stringify(sym.kind)}`
  );
  assert.strictEqual(typeof sym.signature, "string", `${label}: signature must be string`);
  assert.ok(sym.signature.trim().length > 0, `${label}: signature must be non-empty`);
  assert.ok(
    !sym.signature.includes("\n"),
    `${label}: signature must be a single line, got ${JSON.stringify(sym.signature)}`
  );
  assert.ok(
    Number.isInteger(sym.startLine) && sym.startLine >= 1,
    `${label}: startLine must be >= 1, got ${JSON.stringify(sym.startLine)}`
  );
  assert.ok(
    Number.isInteger(sym.endLine) && sym.endLine >= sym.startLine && sym.endLine <= totalLines,
    `${label}: endLine (${sym.endLine}) must satisfy startLine (${sym.startLine}) <= endLine <= totalLines (${totalLines})`
  );
  assert.ok(
    Number.isInteger(sym.defLine) && sym.defLine >= sym.startLine && sym.defLine <= sym.endLine,
    `${label}: defLine (${sym.defLine}) must satisfy startLine (${sym.startLine}) <= defLine <= endLine (${sym.endLine})`
  );
  assert.strictEqual(typeof sym.exported, "boolean", `${label}: exported must be boolean`);
  if (sym.doc !== undefined) {
    assert.strictEqual(typeof sym.doc, "string", `${label}: doc must be string when present`);
    assert.strictEqual(sym.doc, sym.doc.trim(), `${label}: doc must be trimmed`);
    assert.ok(sym.doc.length <= 240, `${label}: doc must be <= 240 chars, got ${sym.doc.length}`);
    assert.ok(!sym.doc.includes("\n"), `${label}: doc must be single-line`);
  }
  if (sym.children !== undefined) {
    assert.ok(Array.isArray(sym.children), `${label}: children must be array when present`);
    for (let i = 0; i < sym.children.length; i += 1) {
      assertOutlineSymbolValid(sym.children[i], totalLines, `${label}.children[${i}]`);
    }
  }
}

function assertOutlineResultValid(
  r,
  expectedFileAbs,
  expectedLang,
  label,
  { expectExportedOnly = false } = {}
) {
  const disk = readDiskInfo(expectedFileAbs);
  assert.ok(r && typeof r === "object", `${label}: result must be an object`);
  assert.strictEqual(typeof r.file, "string", `${label}: file must be string`);
  assert.strictEqual(
    fs.realpathSync(r.file),
    expectedFileAbs,
    `${label}: file must canonicalize to ${expectedFileAbs}, got ${JSON.stringify(r.file)}`
  );
  assert.strictEqual(
    r.languageId,
    expectedLang,
    `${label}: languageId must be "${expectedLang}", got ${JSON.stringify(r.languageId)}`
  );
  assert.ok(
    Number.isInteger(r.totalLines) &&
      (r.totalLines === disk.lineCount || r.totalLines === disk.rawLineCount),
    `${label}: totalLines (${r.totalLines}) must match disk line count (${disk.lineCount})`
  );
  assert.strictEqual(typeof r.truncated, "boolean", `${label}: truncated must be boolean`);
  assert.ok(
    Number.isInteger(r.omittedCount) && r.omittedCount >= 0,
    `${label}: omittedCount must be non-negative int, got ${JSON.stringify(r.omittedCount)}`
  );
  assert.ok(Array.isArray(r.symbols) && r.symbols.length > 0, `${label}: symbols must be non-empty array`);

  for (let i = 0; i < r.symbols.length; i += 1) {
    const sym = r.symbols[i];
    assertOutlineSymbolValid(sym, r.totalLines, `${label}.symbols[${i}](${sym?.name})`);
    if (expectExportedOnly) {
      if (expectedLang === "rust" && sym.kind === "impl") {
        assert.ok(
          sym.exported === true ||
            (Array.isArray(sym.children) && sym.children.length > 0),
          `${label}: --exported Rust impl container ${sym.name} must be public-facing or contain exported methods`
        );
      } else {
        assert.strictEqual(
          sym.exported,
          true,
          `${label}: --exported returned non-exported top-level symbol ${sym.name}`
        );
      }
    }
  }
}

function flattenOutlineSymbols(symbols) {
  const out = [];
  for (const sym of symbols) {
    out.push(sym);
    if (Array.isArray(sym.children)) {
      out.push(...flattenOutlineSymbols(sym.children));
    }
  }
  return out;
}

function assertBodyResultValid(
  r,
  expectedFileAbs,
  expectedLang,
  label,
  { expectTruncated = false } = {}
) {
  const disk = readDiskInfo(expectedFileAbs);
  assert.ok(r && typeof r === "object", `${label}: result must be an object`);
  assert.strictEqual(typeof r.symbol, "string", `${label}: symbol must be string`);
  assert.ok(r.symbol.trim().length > 0, `${label}: symbol must be non-empty`);
  assert.ok(
    VALID_OUTLINE_KINDS.has(r.kind),
    `${label}: kind must be a valid OutlineSymbolKind, got ${JSON.stringify(r.kind)}`
  );
  assert.strictEqual(typeof r.file, "string", `${label}: file must be string`);
  assert.strictEqual(
    fs.realpathSync(r.file),
    expectedFileAbs,
    `${label}: file must canonicalize to ${expectedFileAbs}, got ${JSON.stringify(r.file)}`
  );
  assert.strictEqual(
    r.languageId,
    expectedLang,
    `${label}: languageId must be "${expectedLang}", got ${JSON.stringify(r.languageId)}`
  );
  assert.ok(
    Number.isInteger(r.startLine) && r.startLine >= 1,
    `${label}: startLine must be >= 1, got ${JSON.stringify(r.startLine)}`
  );
  assert.ok(
    Number.isInteger(r.endLine) && r.endLine >= r.startLine && r.endLine <= disk.rawLineCount,
    `${label}: endLine (${r.endLine}) must satisfy startLine (${r.startLine}) <= endLine <= ${disk.rawLineCount}`
  );
  assert.ok(
    Number.isInteger(r.defLine) && r.defLine >= r.startLine && r.defLine <= r.endLine,
    `${label}: defLine (${r.defLine}) must satisfy startLine (${r.startLine}) <= defLine <= endLine (${r.endLine})`
  );
  assert.strictEqual(
    r.truncated,
    expectTruncated,
    `${label}: truncated must be ${expectTruncated}, got ${JSON.stringify(r.truncated)}`
  );
  const shownLines = r.endLine - r.startLine + 1;
  assert.ok(
    Number.isInteger(r.totalSymbolLines) && r.totalSymbolLines >= shownLines,
    `${label}: totalSymbolLines (${r.totalSymbolLines}) must be >= shownLines (${shownLines})`
  );
  if (!expectTruncated) {
    assert.strictEqual(
      r.totalSymbolLines,
      shownLines,
      `${label}: untruncated totalSymbolLines must equal endLine - startLine + 1 (${shownLines})`
    );
  }
  assert.strictEqual(typeof r.body, "string", `${label}: body must be string`);
  assert.ok(r.body.length > 0, `${label}: body must be non-empty`);

  const expectedSlice = disk.rawLines.slice(r.startLine - 1, r.endLine).join("\n");
  const actualBody = r.body.replace(/\r\n/g, "\n").replace(/\n$/, "");
  assert.strictEqual(
    actualBody,
    expectedSlice,
    `${label}: body must match exact 1-based disk lines ${r.startLine}..${r.endLine} verbatim`
  );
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

function assertReachEntriesValid(reach, repoRoot, label) {
  assert.ok(Array.isArray(reach), `${label}: reach must be an array`);
  for (let i = 0; i < reach.length; i += 1) {
    const entry = reach[i];
    const tag = `${label} reach[${i}]`;
    assert.strictEqual(typeof entry.name, "string", `${tag}: name must be string`);
    assert.ok(entry.name.trim().length > 0, `${tag}: name must be non-empty`);
    assert.strictEqual(typeof entry.file, "string", `${tag}: file must be string`);
    const absFile = resolveInRepo(repoRoot, entry.file);
    assert.ok(fs.existsSync(absFile), `${tag}: file must exist on disk (${absFile})`);
    assert.ok(
      isInsideCanonicalRoot(absFile, repoRoot),
      `${tag}: reach entry must stay strictly inside workspace root ${repoRoot}: ${absFile}`
    );
    assert.ok(Number.isInteger(entry.line) && entry.line >= 1, `${tag}: line must be 1-based positive int`);
    assert.strictEqual(typeof entry.signature, "string", `${tag}: signature must be string`);
    assert.ok(entry.signature.trim().length > 0, `${tag}: signature must be non-empty`);
  }
}

function collectResolvedShapeNames(shapes) {
  const names = new Set();
  for (const s of shapes) {
    names.add(s.typeName);
    for (const def of s.defs) {
      names.add(def.name);
    }
  }
  return names;
}

function assertPackResultValid(
  r,
  expectedFileAbs,
  expectedLang,
  expectedRepoRoot,
  label,
  { expectedLimitTokens = FRONTIER_PACK_BUDGET, expectUsages = false } = {}
) {
  assert.ok(r && typeof r === "object", `${label}: result must be an object`);
  assert.strictEqual(typeof r.symbol, "string", `${label}: symbol must be string`);
  assert.ok(r.symbol.trim().length > 0, `${label}: symbol must be non-empty`);
  assert.strictEqual(typeof r.file, "string", `${label}: file must be string`);
  assert.strictEqual(
    fs.realpathSync(r.file),
    expectedFileAbs,
    `${label}: file must canonicalize to ${expectedFileAbs}, got ${JSON.stringify(r.file)}`
  );
  assert.strictEqual(
    r.languageId,
    expectedLang,
    `${label}: languageId must be "${expectedLang}", got ${JSON.stringify(r.languageId)}`
  );

  // body
  assertBodyResultValid(r.body, expectedFileAbs, expectedLang, `${label}.body`, {
    expectTruncated: false,
  });

  // budget
  assert.ok(r.budget && typeof r.budget === "object", `${label}: budget must be an object`);
  assert.strictEqual(
    r.budget.limitTokens,
    expectedLimitTokens,
    `${label}: budget.limitTokens must be ${JSON.stringify(expectedLimitTokens)}, got ${JSON.stringify(r.budget.limitTokens)}`
  );
  assert.ok(
    Number.isInteger(r.budget.usedTokens) && r.budget.usedTokens > 0,
    `${label}: budget.usedTokens must be a positive int, got ${JSON.stringify(r.budget.usedTokens)}`
  );
  if (expectedLimitTokens !== null) {
    assert.ok(
      r.budget.usedTokens <= expectedLimitTokens,
      `${label}: budget.usedTokens (${r.budget.usedTokens}) must not exceed limitTokens (${expectedLimitTokens})`
    );
  }
  assert.strictEqual(typeof r.budget.truncated, "boolean", `${label}: budget.truncated must be boolean`);
  assert.ok(Array.isArray(r.budget.dropped), `${label}: budget.dropped must be an array`);
  for (let i = 0; i < r.budget.dropped.length; i += 1) {
    const item = r.budget.dropped[i];
    assert.ok(item && typeof item === "object", `${label}: budget.dropped[${i}] must be object`);
    assert.ok(
      VALID_PACK_DROPPED_SECTIONS.has(item.section),
      `${label}: budget.dropped[${i}].section invalid: ${JSON.stringify(item.section)}`
    );
    assert.ok(
      VALID_PACK_DROPPED_CAUSES.has(item.cause),
      `${label}: budget.dropped[${i}].cause invalid: ${JSON.stringify(item.cause)}`
    );
    assert.ok(
      item.name === undefined || typeof item.name === "string",
      `${label}: budget.dropped[${i}].name must be string or undefined`
    );
  }

  // shapes + deduplication invariant
  assert.ok(Array.isArray(r.shapes), `${label}: shapes must be an array`);
  const seenRootTypes = new Set();
  const seenDefs = new Set();
  for (let i = 0; i < r.shapes.length; i += 1) {
    const s = r.shapes[i];
    assertShapeEnvelopeBase(s, `${label}.shapes[${i}](${s?.typeName})`, expectedLang);
    assert.ok(
      !seenRootTypes.has(s.typeName),
      `${label}: duplicate root shape "${s.typeName}" emitted in pack`
    );
    seenRootTypes.add(s.typeName);
    for (const def of s.defs) {
      const defKey = `${def.name}\0${def.def}`;
      assert.ok(
        !seenDefs.has(defKey),
        `${label}: duplicate shape def "${def.name}" emitted across pack shapes`
      );
      seenDefs.add(defKey);
    }
  }

  // reach
  assertReachEntriesValid(r.reach, expectedRepoRoot, `${label}`);

  // callers
  assert.ok(r.callers && typeof r.callers === "object", `${label}: callers must be an object`);
  assert.ok(
    Number.isInteger(r.callers.blastCount) && r.callers.blastCount >= 0,
    `${label}: callers.blastCount must be non-negative int, got ${JSON.stringify(r.callers.blastCount)}`
  );
  assert.strictEqual(typeof r.callers.provenZero, "boolean", `${label}: callers.provenZero must be boolean`);
  assert.ok(
    r.callers.unverifiedReason === undefined || typeof r.callers.unverifiedReason === "string",
    `${label}: callers.unverifiedReason must be undefined or string`
  );
  assert.strictEqual(typeof r.callers.truncated, "boolean", `${label}: callers.truncated must be boolean`);
  assert.ok(Array.isArray(r.callers.entries), `${label}: callers.entries must be an array`);
  if (!expectUsages) {
    assert.strictEqual(
      r.callers.usages,
      undefined,
      `${label}: callers.usages must be omitted when --usages is not passed`
    );
  }
}

function assertPointerLinesContract(lines, label) {
  assert.strictEqual(
    lines.length,
    2,
    `${label}: AGENTS pointer must be EXACTLY 2 lines, got ${lines.length}: ${JSON.stringify(lines)}`
  );
  for (const requiredCmd of [/c80 shape/, /c80 outline/, /c80 body/, /c80 pack/]) {
    assert.match(
      lines[0],
      requiredCmd,
      `${label}: pointer line 1 must match ${requiredCmd}; got: ${JSON.stringify(lines[0])}`
    );
  }
  for (const requiredRef of [/c80 callers/, /provenZero/]) {
    assert.match(
      lines[1],
      requiredRef,
      `${label}: pointer line 2 must match ${requiredRef}; got: ${JSON.stringify(lines[1])}`
    );
  }
}

function extractTwoLineAgentsPointer(content, verbatimPointer = null) {
  const agentsIdx = content.search(/\bAGENTS\.md\b/);
  if (agentsIdx === -1) return null;
  const afterAgents = content.slice(agentsIdx);

  // 1. Check fenced code blocks after the AGENTS.md mention.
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

  // 2. Fallback: consecutive blockquote lines after AGENTS.md mention.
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

  // 3. Fallback: verbatim 2-line pointer text appears directly after AGENTS.md mention.
  if (verbatimPointer && afterAgents.includes(verbatimPointer)) {
    return verbatimPointer.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }

  return null;
}

// ===========================================================================
// 1. Version & Skill/Docs Contract Suite (always runs, spawns zero daemons).
// ===========================================================================

test("contract [version]: c80 --version and -v print 0.2.0, exit 0, and spawn no daemon", async () => {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN}`);
  const rt = mkRuntimeDir("c80-");

  const versionFlags = ["--version", "-v"];
  for (const flag of versionFlags) {
    const res = await runC80([flag], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
    assert.strictEqual(
      res.status,
      0,
      `flag ${flag} must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
    assert.strictEqual(
      res.stdout,
      `${EXPECTED_VERSION}\n`,
      `flag ${flag} must print "${EXPECTED_VERSION}\\n", got ${JSON.stringify(res.stdout)}`
    );
    assert.strictEqual(res.stderr, "", `flag ${flag} must emit empty stderr`);
  }

  assert.deepStrictEqual(
    fs.readdirSync(rt),
    [],
    "version checks must not spawn c80d or touch C80_RUNTIME_DIR"
  );
});

test("contract [skill]: c80 skill matches SKILL-template.md byte-for-byte, --pointer is 2 lines, --json carries 0.2.0, spawns no daemon", async () => {
  assert.ok(fs.existsSync(SKILL_TEMPLATE_PATH), `missing ${SKILL_TEMPLATE_PATH}`);
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const rt = mkRuntimeDir("c80-");

  const plain = await runC80(["skill"], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
  assert.strictEqual(plain.status, 0, `c80 skill stderr=${JSON.stringify(plain.stderr)}`);
  assert.strictEqual(plain.stderr, "", "c80 skill must emit empty stderr");
  assert.strictEqual(
    plain.stdout,
    expectedSkill,
    "c80 skill must print docs/c80-cli/SKILL-template.md byte-for-byte"
  );

  const ptr = await runC80(["skill", "--pointer"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(ptr.status, 0, `c80 skill --pointer stderr=${JSON.stringify(ptr.stderr)}`);
  assert.strictEqual(ptr.stderr, "", "c80 skill --pointer must emit empty stderr");
  const ptrRawLines = ptr.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  assertPointerLinesContract(ptrRawLines, "c80 skill --pointer");

  const asJson = await runC80(["skill", "--json"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(asJson.status, 0, `c80 skill --json stderr=${JSON.stringify(asJson.stderr)}`);
  assertValidEnvelope(asJson, "c80 skill --json", "skill");
  assert.strictEqual(asJson.json.ok, true, "c80 skill --json ok must be true");
  assert.strictEqual(
    asJson.json.result.version,
    EXPECTED_VERSION,
    `c80 skill --json result.version must be "${EXPECTED_VERSION}", got ${JSON.stringify(asJson.json.result.version)}`
  );
  assert.strictEqual(
    asJson.json.result.skillMarkdown,
    expectedSkill,
    "c80 skill --json result.skillMarkdown must match docs/c80-cli/SKILL-template.md byte-for-byte"
  );
  assert.strictEqual(
    asJson.json.result.agentsPointer,
    ptr.stdout.trim(),
    "c80 skill --json result.agentsPointer must match c80 skill --pointer output"
  );
  assert.strictEqual(
    asJson.json.result.written,
    undefined,
    "c80 skill --json without --install must leave result.written undefined"
  );

  assert.deepStrictEqual(
    fs.readdirSync(rt),
    [],
    "c80 skill subcommands must not spawn c80d"
  );
});

test("contract [docs/c80-cli/SKILL-template.md]: documents all 6 commands, frontier 4000 default (no stale 600 default), and 2-line AGENTS.md pointer", (t) => {
  t.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs live in docs/c80-cli/README.md and parity is checked by c80-v98-p4-oracle.test.cjs");
  return;
  assert.ok(
    fs.existsSync(SKILL_TEMPLATE_PATH) && fs.statSync(SKILL_TEMPLATE_PATH).isFile(),
    `required skill template missing at ${SKILL_TEMPLATE_PATH}`
  );
  const content = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  assert.ok(content.trim().length > 0, "SKILL-template.md must be non-empty");

  const requiredCommands = [
    { name: "c80 outline", pattern: /\bc80\s+outline\b/ },
    { name: "c80 body", pattern: /\bc80\s+body\b/ },
    { name: "c80 pack", pattern: /\bc80\s+pack\b/ },
    { name: "c80 shape", pattern: /\bc80\s+shape\b/ },
    { name: "c80 callers", pattern: /\bc80\s+callers\b/ },
    { name: "c80 verify", pattern: /\bc80\s+verify\b/ },
  ];
  for (const row of requiredCommands) {
    assert.match(
      content,
      row.pattern,
      `SKILL-template.md must document \`${row.name}\``
    );
  }

  // Frontier 4000-token default for c80 shape, with no stale default `600`.
  assert.match(
    content,
    /\b4000\b/,
    "SKILL-template.md must document the frontier `4000` default budget for `c80 shape`"
  );
  assert.doesNotMatch(
    content,
    /default\s*:?\s*`?600`?\b/i,
    "SKILL-template.md must NOT retain stale `default 600` / `default `600`` for `c80 shape`"
  );
  assert.doesNotMatch(
    content,
    /\b600[- ]token\s+default\b/i,
    "SKILL-template.md must NOT retain stale `600-token default` for `c80 shape`"
  );

  // Updated 2-line AGENTS.md pointer block.
  const pointerLines = extractTwoLineAgentsPointer(content);
  assert.ok(
    pointerLines,
    "SKILL-template.md must include a 2-line AGENTS.md pointer block"
  );
  assertPointerLinesContract(pointerLines, "SKILL-template.md AGENTS.md pointer");
});

test("contract [docs/c80-cli/README.md]: documents concise outline/body/pack examples, 4000-token shape default, and 2-line AGENTS.md pointer", () => {
  assert.ok(
    fs.existsSync(CLI_README_PATH) && fs.statSync(CLI_README_PATH).isFile(),
    `required CLI README missing at ${CLI_README_PATH}`
  );
  const content = fs.readFileSync(CLI_README_PATH, "utf8");
  assert.ok(content.trim().length > 0, "docs/c80-cli/README.md must be non-empty");

  const requiredExamples = [
    { name: "c80 outline", pattern: /\bc80\s+outline\s+\S+/ },
    { name: "c80 body", pattern: /\bc80\s+body\s+\S+/ },
    { name: "c80 pack", pattern: /\bc80\s+pack\s+\S+/ },
  ];
  for (const row of requiredExamples) {
    assert.match(
      content,
      row.pattern,
      `docs/c80-cli/README.md must include a concise example for \`${row.name}\``
    );
  }

  // Updated 4000-token default for shape, no stale 600 default.
  assert.match(
    content,
    /\b4000\b/,
    "docs/c80-cli/README.md must document the updated `4000`-token default for `c80 shape`"
  );
  assert.doesNotMatch(
    content,
    /default\s*:?\s*`?600`?\b/i,
    "docs/c80-cli/README.md must NOT retain stale `default 600` / `default `600``"
  );
  assert.doesNotMatch(
    content,
    /\b600[- ]token\s+default\b/i,
    "docs/c80-cli/README.md must NOT retain stale `600-token default`"
  );

  // 2-line AGENTS.md pointer block.
  const pointerLines = extractTwoLineAgentsPointer(content);
  assert.ok(
    pointerLines,
    "docs/c80-cli/README.md must include the 2-line AGENTS.md pointer block"
  );
  assertPointerLinesContract(pointerLines, "docs/c80-cli/README.md AGENTS.md pointer");
});

// ===========================================================================
// 2. Self-Dogfooding on `column-80` (TypeScript, always runs on REPO_ROOT).
// ===========================================================================

test("dogfood [column-80 / TypeScript]: outline shapeCore.ts, body walkDataShape, pack callersWithExtractor, clean stop", async (t) => {
  const shapeCoreAbs = fs.realpathSync(path.join(REPO_ROOT, "src", "cli", "shapeCore.ts"));
  const dataShapeAbs = fs.realpathSync(path.join(REPO_ROOT, "src", "core", "dataShape.ts"));
  const callersCoreAbs = fs.realpathSync(path.join(REPO_ROOT, "src", "cli", "callersCore.ts"));
  const projectPoolAbs = fs.realpathSync(path.join(REPO_ROOT, "src", "cli", "projectPool.ts"));
  const tsWorkerAbs = fs.realpathSync(path.join(REPO_ROOT, "src", "cli", "tsWorker.ts"));

  await withRepoDaemon(REPO_ROOT, async (run) => {
    await t.test("c80 outline src/cli/shapeCore.ts --exported (--json + compact text ratio)", async () => {
      const jsonRes = await runC80(
        ["outline", "src/cli/shapeCore.ts", "--exported", "--wait-ready", "60000", "--json"],
        { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        jsonRes.status,
        0,
        `outline shapeCore.ts --json must exit 0; stdout=${JSON.stringify(jsonRes.stdout)} stderr=${JSON.stringify(jsonRes.stderr)}`
      );
      assertValidEnvelope(jsonRes, "column-80 outline shapeCore.ts", "outline");
      assert.strictEqual(jsonRes.json.ok, true);
      assert.strictEqual(
        fs.realpathSync(jsonRes.json.meta.workspaceRoot),
        REPO_ROOT,
        "meta.workspaceRoot must canonicalize to REPO_ROOT"
      );

      const r = jsonRes.json.result;
      assertOutlineResultValid(r, shapeCoreAbs, "typescript", "column-80 shapeCore.ts", {
        expectExportedOnly: true,
      });
      assert.ok(
        r.totalLines > 1000,
        `expected shapeCore.ts totalLines > 1000, got ${r.totalLines}`
      );
      assert.strictEqual(r.truncated, false, "default outline (--budget 0) must not truncate");
      assert.strictEqual(r.omittedCount, 0, "default outline (--budget 0) must have omittedCount === 0");

      const expectedExports = [
        { name: "shapeWithExtractor", kindSet: new Set(["function"]), declRe: /^\s*export\s+async\s+function\s+shapeWithExtractor\b/ },
        { name: "ShapeResult", kindSet: new Set(["interface"]), declRe: /^\s*export\s+interface\s+ShapeResult\b/ },
        { name: "DEFAULT_SHAPE_BUDGET", kindSet: new Set(["constant", "variable"]), declRe: /^\s*export\s+const\s+DEFAULT_SHAPE_BUDGET\b/ },
        { name: "extractRustDerivesAbove", kindSet: new Set(["function"]), declRe: /^\s*export\s+function\s+extractRustDerivesAbove\b/ },
        { name: "extractGoConstSpecsForType", kindSet: new Set(["function"]), declRe: /^\s*export\s+function\s+extractGoConstSpecsForType\b/ },
        { name: "prioritizeGoMethods", kindSet: new Set(["function"]), declRe: /^\s*export\s+function\s+prioritizeGoMethods\b/ },
      ];

      const byName = new Map(r.symbols.map((s) => [s.name, s]));
      for (const row of expectedExports) {
        const sym = byName.get(row.name);
        assert.ok(
          sym,
          `outline shapeCore.ts --exported must include "${row.name}"; got symbols: ${JSON.stringify([...byName.keys()])}`
        );
        assert.ok(
          row.kindSet.has(sym.kind),
          `outline symbol ${row.name} kind must be in ${JSON.stringify([...row.kindSet])}, got ${JSON.stringify(sym.kind)}`
        );
        const expectedDefLine = findUniqueLine(shapeCoreAbs, row.declRe);
        assert.strictEqual(
          sym.defLine,
          expectedDefLine,
          `outline symbol ${row.name} defLine must match disk declaration (${expectedDefLine}), got ${sym.defLine}`
        );
        assert.strictEqual(sym.exported, true, `${row.name} must have exported === true`);
      }

      // Text output must be far smaller than the 1,500+ line file (< 20% lines & chars).
      const textRes = await runC80(
        ["outline", "src/cli/shapeCore.ts", "--exported", "--wait-ready", "60000"],
        { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      assert.strictEqual(
        textRes.status,
        0,
        `outline shapeCore.ts text must exit 0; stdout=${JSON.stringify(textRes.stdout)} stderr=${JSON.stringify(textRes.stderr)}`
      );
      const fileDisk = readDiskInfo(shapeCoreAbs);
      const outLines = textRes.stdout.trim().split(/\r?\n/);
      assert.ok(
        outLines.length < fileDisk.lineCount * 0.2,
        `outline text line count (${outLines.length}) must be < 20% of file lines (${fileDisk.lineCount})`
      );
      assert.ok(
        textRes.stdout.length < fileDisk.content.length * 0.2,
        `outline text char count (${textRes.stdout.length}) must be < 20% of file chars (${fileDisk.content.length})`
      );
      for (const row of expectedExports) {
        assert.ok(
          textRes.stdout.includes(row.name),
          `outline text output must include "${row.name}"`
        );
      }
      assert.match(textRes.stdout, /L\d+-L\d+/, "outline text must include L<start>-L<end> spans");
    });

    await t.test("c80 body src/core/dataShape.ts::walkDataShape --budget 0 --json", async () => {
      const expectedDefLine = findUniqueLine(dataShapeAbs, /^\s*export\s+function\s+walkDataShape\b/);

      const res = await runC80(
        ["body", "src/core/dataShape.ts::walkDataShape", "--budget", "0", "--json"],
        { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `body walkDataShape --json must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "column-80 body walkDataShape", "body");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertBodyResultValid(r, dataShapeAbs, "typescript", "column-80 walkDataShape", {
        expectTruncated: false,
      });
      assert.strictEqual(r.kind, "function", `walkDataShape kind must be "function", got ${r.kind}`);
      assert.strictEqual(
        r.defLine,
        expectedDefLine,
        `walkDataShape defLine must match disk declaration (${expectedDefLine}), got ${r.defLine}`
      );
      assert.ok(
        r.startLine < r.defLine,
        `walkDataShape body must include attached leading doc comment (expected startLine < defLine=${r.defLine}, got startLine=${r.startLine})`
      );
      assert.match(
        r.body.trimStart(),
        /^\/\*\*/,
        `walkDataShape body must start with attached leading JSDoc comment; got:\n${r.body.slice(0, 300)}`
      );
      assert.match(
        r.body,
        /Walk the field-type graph/,
        "walkDataShape body must contain its attached leading JSDoc prose"
      );
      assert.ok(
        r.body.trimEnd().endsWith("}"),
        `walkDataShape body must retain its closing brace '}'; tail:\n${r.body.slice(-120)}`
      );
    });

    await t.test("c80 pack src/cli/callersCore.ts::callersWithExtractor --json", async () => {
      const expectedDefLine = findUniqueLine(
        callersCoreAbs,
        /^\s*export\s+async\s+function\s+callersWithExtractor\b/
      );

      const res = await runC80(
        ["pack", "src/cli/callersCore.ts::callersWithExtractor", "--json"],
        { cwd: REPO_ROOT, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `pack callersWithExtractor --json must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "column-80 pack callersWithExtractor", "pack");
      assert.strictEqual(res.json.ok, true);
      assert.strictEqual(
        fs.realpathSync(res.json.meta.workspaceRoot),
        REPO_ROOT,
        "pack meta.workspaceRoot must canonicalize to REPO_ROOT"
      );

      const r = res.json.result;
      assertPackResultValid(r, callersCoreAbs, "typescript", REPO_ROOT, "column-80 callersWithExtractor", {
        expectedLimitTokens: FRONTIER_PACK_BUDGET,
        expectUsages: false,
      });

      // Body exactness + doc comment + closing brace
      assert.strictEqual(
        r.body.defLine,
        expectedDefLine,
        `pack body.defLine must match disk declaration (${expectedDefLine}), got ${r.body.defLine}`
      );
      assert.ok(
        r.body.startLine < r.body.defLine,
        `pack body must include attached leading doc comment (startLine=${r.body.startLine}, defLine=${r.body.defLine})`
      );
      assert.ok(
        r.body.body.trimEnd().endsWith("}"),
        "pack body for callersWithExtractor must end with closing brace '}'"
      );

      // Shapes: resolves real referenced types from signature
      assert.ok(r.shapes.length >= 3, `expected >= 3 resolved shapes, got ${r.shapes.length}`);
      const resolvedShapeNames = collectResolvedShapeNames(r.shapes);
      for (const expectedType of ["CallersParams", "CallersOutcomeData", "CallersExtractor"]) {
        assert.ok(
          resolvedShapeNames.has(expectedType),
          `pack shapes must resolve referenced type "${expectedType}"; got: ${JSON.stringify([...resolvedShapeNames])}`
        );
      }

      // Reach: includes direct workspace callees of callersWithExtractor
      assert.ok(r.reach.length >= 2, `expected >= 2 direct workspace callees in reach, got ${r.reach.length}`);
      const reachNames = new Set(r.reach.map((e) => e.name));
      const expectedDirectCallees = [
        "canonicalRoot",
        "resolveCallableTarget",
        "supportsCallHierarchy",
        "prepareCallHierarchy",
        "walkCallers",
        "flattenIncomingCalls",
        "collectWorkspaceUsages",
        "collectWorkspaceReach",
      ];
      assert.ok(
        reachNames.has("resolveCallableTarget"),
        `pack reach must include direct workspace callee "resolveCallableTarget"; got: ${JSON.stringify([...reachNames])}`
      );
      const matchedCallees = expectedDirectCallees.filter((name) => reachNames.has(name));
      assert.ok(
        matchedCallees.length >= 2,
        `pack reach must include at least 2 direct workspace callees (${expectedDirectCallees.join(", ")}); got: ${JSON.stringify([...reachNames])}`
      );

      // Callers: real workspace callers in projectPool.ts and tsWorker.ts
      assert.strictEqual(
        r.callers.provenZero,
        false,
        "callersWithExtractor has real callers, so provenZero must be false"
      );
      assert.ok(
        r.callers.blastCount >= 2,
        `callersWithExtractor blastCount must be >= 2, got ${r.callers.blastCount}`
      );
      assertCallerEntriesValid(r.callers.entries, REPO_ROOT, "pack callersWithExtractor");

      for (const expectedCallerAbs of [projectPoolAbs, tsWorkerAbs]) {
        const match = r.callers.entries.find(
          (c) => fs.realpathSync(resolveInRepo(REPO_ROOT, c.file)) === expectedCallerAbs
        );
        assert.ok(
          match,
          `pack callers must include workspace caller in ${path.relative(REPO_ROOT, expectedCallerAbs)}; got files: ${JSON.stringify(r.callers.entries.map((c) => c.file))}`
        );
        assert.strictEqual(match.inWorkspace, true);
        assert.strictEqual(
          match.snippet,
          diskLineAt(expectedCallerAbs, match.line).trim(),
          `caller snippet in ${path.relative(REPO_ROOT, expectedCallerAbs)} must match trimmed call-site line on disk`
        );
      }
    });

    await t.test("c80 stop --root <REPO_ROOT> leaves zero live c80d/worker PIDs", async () => {
      await assertCleanStopAndZeroOrphans(run, "column-80");
    });
  });
});

// ===========================================================================
// 3. Real-Repo Dogfooding: `arrow-rs-object-store` (Rust, read-only, gated).
// ===========================================================================

test("dogfood [arrow-rs-object-store / Rust]: outline attributes.rs, body Attributes::insert, pack Attributes::insert, clean stop", async (t) => {
  if (!fs.existsSync(ARROW_RS_DIR) || !fs.existsSync(path.join(ARROW_RS_DIR, "Cargo.toml"))) {
    return t.skip(`arrow-rs-object-store repo absent at ${ARROW_RS_DIR}`);
  }
  if (!hasBinary("cargo")) {
    return t.skip("cargo is not on PATH");
  }
  if (!hasBinary("rust-analyzer")) {
    return t.skip("rust-analyzer is not on PATH");
  }

  const arrowRoot = fs.realpathSync(ARROW_RS_DIR);
  const attributesRsAbs = fs.realpathSync(path.join(arrowRoot, "src", "attributes.rs"));

  await withRepoDaemon(arrowRoot, async (run) => {
    await t.test("c80 outline src/attributes.rs --exported --json", async () => {
      const res = await runC80(
        ["outline", "src/attributes.rs", "--exported", "--wait-ready", "90000", "--json"],
        { cwd: arrowRoot, runtimeDir: run.runtimeDir, timeoutMs: 150000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `arrow-rs outline attributes.rs must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "arrow-rs outline attributes.rs", "outline");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertOutlineResultValid(r, attributesRsAbs, "rust", "arrow-rs attributes.rs", {
        expectExportedOnly: true,
      });
      assert.strictEqual(r.truncated, false);
      assert.strictEqual(r.omittedCount, 0);

      const allSymbols = flattenOutlineSymbols(r.symbols);
      const attributesType = allSymbols.find(
        (s) => s.name === "Attributes" && s.kind === "struct"
      );
      assert.ok(
        attributesType,
        `outline attributes.rs --exported must include struct Attributes; got: ${JSON.stringify(allSymbols.map((s) => `${s.kind}:${s.qualifiedName}`))}`
      );
      assert.strictEqual(attributesType.exported, true);
      assert.match(diskLineAt(attributesRsAbs, attributesType.defLine), /\bstruct\s+Attributes\b/);

      const insertMethod = allSymbols.find(
        (s) => s.name === "insert" && s.qualifiedName === "Attributes::insert"
      );
      assert.ok(
        insertMethod,
        `outline attributes.rs --exported must include exported method Attributes::insert; got: ${JSON.stringify(allSymbols.map((s) => `${s.kind}:${s.qualifiedName}`))}`
      );
      assert.strictEqual(insertMethod.exported, true);
      assert.match(diskLineAt(attributesRsAbs, insertMethod.defLine), /\bfn\s+insert\b/);
    });

    await t.test("c80 body src/attributes.rs::Attributes::insert --json", async () => {
      const res = await runC80(
        ["body", "src/attributes.rs::Attributes::insert", "--wait-ready", "90000", "--json"],
        { cwd: arrowRoot, runtimeDir: run.runtimeDir, timeoutMs: 150000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `arrow-rs body Attributes::insert must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "arrow-rs body Attributes::insert", "body");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertBodyResultValid(r, attributesRsAbs, "rust", "arrow-rs Attributes::insert", {
        expectTruncated: false,
      });
      assert.match(diskLineAt(attributesRsAbs, r.defLine), /\bfn\s+insert\b/);
      assert.match(r.body, /\bfn\s+insert\b/);
      assert.ok(r.body.trimEnd().endsWith("}"), "Attributes::insert body must end with '}'");
    });

    await t.test("c80 pack src/attributes.rs::Attributes::insert --json", async () => {
      const res = await runC80(
        ["pack", "src/attributes.rs::Attributes::insert", "--wait-ready", "90000", "--json"],
        { cwd: arrowRoot, runtimeDir: run.runtimeDir, timeoutMs: 150000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `arrow-rs pack Attributes::insert must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "arrow-rs pack Attributes::insert", "pack");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertPackResultValid(r, attributesRsAbs, "rust", arrowRoot, "arrow-rs Attributes::insert", {
        expectedLimitTokens: FRONTIER_PACK_BUDGET,
        expectUsages: false,
      });
      assert.match(r.body.body, /\bfn\s+insert\b/);

      const shapeNames = collectResolvedShapeNames(r.shapes);
      for (const expectedType of ["Attribute", "AttributeValue"]) {
        assert.ok(
          shapeNames.has(expectedType),
          `arrow-rs pack shapes must resolve "${expectedType}"; got: ${JSON.stringify([...shapeNames])}`
        );
      }

      assert.strictEqual(r.callers.provenZero, false);
      assert.ok(
        r.callers.blastCount >= 1,
        `arrow-rs Attributes::insert blastCount must be >= 1, got ${r.callers.blastCount}`
      );
      assertCallerEntriesValid(r.callers.entries, arrowRoot, "arrow-rs pack Attributes::insert");
      assert.ok(
        r.callers.entries.some(
          (c) => c.inWorkspace === true && isInsideCanonicalRoot(resolveInRepo(arrowRoot, c.file), arrowRoot)
        ),
        "arrow-rs pack callers must include at least one crate caller inside arrowRoot"
      );
    });

    await t.test("c80 stop --root <arrowRoot> leaves zero live c80d/rust-analyzer PIDs", async () => {
      await assertCleanStopAndZeroOrphans(run, "arrow-rs-object-store");
    });
  });
});

// ===========================================================================
// 4. Real-Repo Dogfooding: `badger` (Go, read-only, gated).
// ===========================================================================

test("dogfood [badger / Go]: outline table/table.go, body OpenTable, pack OpenTable, clean stop", async (t) => {
  if (!fs.existsSync(BADGER_DIR) || !fs.existsSync(path.join(BADGER_DIR, "go.mod"))) {
    return t.skip(`badger repo absent at ${BADGER_DIR}`);
  }
  if (!hasBinary("go")) {
    return t.skip("go is not on PATH");
  }
  if (!hasBinary("gopls")) {
    return t.skip("gopls is not on PATH");
  }

  const badgerRoot = fs.realpathSync(BADGER_DIR);
  const tableGoAbs = fs.realpathSync(path.join(badgerRoot, "table", "table.go"));

  await withRepoDaemon(badgerRoot, async (run) => {
    await t.test("c80 outline table/table.go --exported --json", async () => {
      const res = await runC80(
        ["outline", "table/table.go", "--exported", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger outline table/table.go must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger outline table/table.go", "outline");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertOutlineResultValid(r, tableGoAbs, "go", "badger table/table.go", {
        expectExportedOnly: true,
      });
      assert.strictEqual(r.truncated, false);
      assert.strictEqual(r.omittedCount, 0);

      const allSymbols = flattenOutlineSymbols(r.symbols);
      for (const expected of [
        { name: "OpenTable", diskRe: /\bfunc\s+OpenTable\b/ },
        { name: "Table", diskRe: /\btype\s+Table\b/ },
        { name: "Options", diskRe: /\btype\s+Options\b/ },
      ]) {
        const sym = allSymbols.find((s) => s.name === expected.name);
        assert.ok(
          sym,
          `outline table/table.go --exported must include "${expected.name}"; got: ${JSON.stringify(allSymbols.map((s) => s.qualifiedName))}`
        );
        assert.strictEqual(sym.exported, true);
        assert.match(diskLineAt(tableGoAbs, sym.defLine), expected.diskRe);
      }
    });

    await t.test("c80 body table/table.go::OpenTable --json", async () => {
      const res = await runC80(
        ["body", "table/table.go::OpenTable", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger body OpenTable must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger body OpenTable", "body");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertBodyResultValid(r, tableGoAbs, "go", "badger OpenTable", {
        expectTruncated: false,
      });
      assert.match(diskLineAt(tableGoAbs, r.defLine), /\bfunc\s+OpenTable\b/);
      assert.match(r.body, /\bfunc\s+OpenTable\b/);
      assert.ok(r.body.trimEnd().endsWith("}"), "OpenTable body must end with '}'");
    });

    await t.test("c80 pack table/table.go::OpenTable --json", async () => {
      const res = await runC80(
        ["pack", "table/table.go::OpenTable", "--wait-ready", "60000", "--json"],
        { cwd: badgerRoot, runtimeDir: run.runtimeDir, timeoutMs: 120000 }
      );
      snapshotDaemonTree(run);

      assert.strictEqual(
        res.status,
        0,
        `badger pack OpenTable must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
      );
      assertValidEnvelope(res, "badger pack OpenTable", "pack");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assertPackResultValid(r, tableGoAbs, "go", badgerRoot, "badger OpenTable", {
        expectedLimitTokens: FRONTIER_PACK_BUDGET,
        expectUsages: false,
      });
      assert.match(r.body.body, /\bfunc\s+OpenTable\b/);

      const shapeNames = collectResolvedShapeNames(r.shapes);
      for (const expectedType of ["Options", "Table"]) {
        assert.ok(
          shapeNames.has(expectedType),
          `badger pack shapes must resolve "${expectedType}"; got: ${JSON.stringify([...shapeNames])}`
        );
      }

      assert.strictEqual(r.callers.provenZero, false);
      assert.ok(
        r.callers.blastCount >= 1,
        `badger OpenTable blastCount must be >= 1, got ${r.callers.blastCount}`
      );
      assertCallerEntriesValid(r.callers.entries, badgerRoot, "badger pack OpenTable");
      assert.ok(
        r.callers.entries.some(
          (c) => c.inWorkspace === true && isInsideCanonicalRoot(resolveInRepo(badgerRoot, c.file), badgerRoot)
        ),
        "badger pack callers must include at least one workspace caller inside badgerRoot"
      );
    });

    await t.test("c80 stop --root <badgerRoot> leaves zero live c80d/gopls PIDs", async () => {
      await assertCleanStopAndZeroOrphans(run, "badger");
    });
  });
});

// ===========================================================================
// 5. Packaged npm Tarball Smoke (@utilitydelta/c80@0.2.0 outside REPO_ROOT).
// ===========================================================================

test("tarball [@utilitydelta/c80@0.2.0]: stage, extract outside REPO_ROOT, verify metadata/bundles, run TS + Python outline/body/pack/shape/callers/skill/stop with zero orphans", async (t) => {
  assert.ok(fs.existsSync(STAGE_SCRIPT), `missing staging script at ${STAGE_SCRIPT}`);
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");

  const stageDir = mkTempDir("c80-stage-");
  const stageRes = spawnSync(process.execPath, [STAGE_SCRIPT, "--out", stageDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.strictEqual(
    stageRes.status,
    0,
    `stage-cli-pkg.mjs failed (exit ${stageRes.status}):\nstdout=${stageRes.stdout}\nstderr=${stageRes.stderr}`
  );

  const tgzName = `utilitydelta-c80-${EXPECTED_VERSION}.tgz`;
  const tgzPath = path.join(stageDir, tgzName);
  assert.ok(
    fs.existsSync(tgzPath),
    `expected staged tarball ${tgzName} in ${stageDir}; found: ${JSON.stringify(fs.readdirSync(stageDir))}`
  );

  // Extract strictly outside REPO_ROOT.
  const installDir = mkTempDir("c80-pkg-");
  assert.ok(
    !isInsideCanonicalRoot(installDir, REPO_ROOT),
    `installDir ${installDir} must live outside REPO_ROOT`
  );
  const untar = spawnSync("tar", ["-xzf", tgzPath, "-C", installDir], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(untar.status, 0, `tar extract failed: ${untar.stderr}`);

  const pkgDir = path.join(installDir, "package");

  // 5a. Package metadata, SKILL.md parity, zero VS Code metadata / code refs.
  await t.test("extracted package metadata, SKILL.md parity, and zero vscode code refs in dist bundles", () => {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    assert.strictEqual(pkgJson.name, "@utilitydelta/c80");
    assert.strictEqual(pkgJson.version, EXPECTED_VERSION);
    assert.strictEqual(pkgJson.bin && pkgJson.bin.c80, "dist/c80.cjs");
    assert.strictEqual(pkgJson.engines && pkgJson.engines.node, ">=22");
    assert.strictEqual(pkgJson.engines && pkgJson.engines.vscode, undefined);
    assert.strictEqual(pkgJson.contributes, undefined);
    assert.strictEqual(pkgJson.activationEvents, undefined);
    assert.strictEqual(pkgJson.main, undefined);
    assert.ok(
      pkgJson.dependencies &&
        typeof pkgJson.dependencies.pyright === "string" &&
        pkgJson.dependencies.pyright.length > 0,
      "extracted package.json must declare pyright dependency"
    );

    assert.strictEqual(
      fs.readFileSync(path.join(pkgDir, "SKILL.md"), "utf8"),
      expectedSkill,
      "extracted SKILL.md must be byte-identical to docs/c80-cli/SKILL-template.md"
    );
    assert.ok(!fs.existsSync(path.join(pkgDir, "src")), "tarball must not include src/");
    assert.ok(!fs.existsSync(path.join(pkgDir, "test")), "tarball must not include test/");

    const bundleNames = ["c80.cjs", "c80d.cjs", "tsWorker.cjs"];
    const vscodeCodeRefPatterns = [
      /\brequire\s*\(\s*["']vscode["']\s*\)/,
      /\b__require\s*\(\s*["']vscode["']\s*\)/,
      /\bfrom\s+["']vscode["']/,
      /\bimport\s*\(\s*["']vscode["']\s*\)/,
      /\bimport\s+[^;\n]*["']vscode["']/,
    ];
    for (const name of bundleNames) {
      const bundlePath = path.join(pkgDir, "dist", name);
      assert.ok(fs.existsSync(bundlePath), `extracted tarball must contain dist/${name}`);
      const code = fs.readFileSync(bundlePath, "utf8");
      for (const re of vscodeCodeRefPatterns) {
        assert.doesNotMatch(
          code,
          re,
          `extracted dist/${name} must contain zero vscode code references (matched ${re})`
        );
      }
    }
  });

  // Link local pyright into extracted package's node_modules (simulating npm install).
  const pkgNodeModules = path.join(pkgDir, "node_modules");
  fs.mkdirSync(pkgNodeModules, { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules", "pyright"),
    path.join(pkgNodeModules, "pyright")
  );

  const packagedBin = path.join(pkgDir, "dist", "c80.cjs");

  // Build isolated temp TS + Python workspace outside REPO_ROOT.
  const ws = mkTempDir("c80-ws-");
  assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), `workspace ${ws} must live outside REPO_ROOT`);
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules", "typescript"),
    path.join(ws, "node_modules", "typescript")
  );
  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "CommonJS",
        },
        include: ["src"],
      },
      null,
      2
    ),
    "utf8"
  );

  const typesTsAbs = path.join(ws, "src", "types.ts");
  fs.writeFileSync(
    typesTsAbs,
    [
      "/** Customer order payload. */",
      "export interface Order {",
      "  id: string;",
      "  cents: number;",
      "}",
      "",
      "/** Formatted receipt returned by checkout. */",
      "export interface Receipt {",
      "  orderId: string;",
      "  totalCents: number;",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const serviceTsAbs = path.join(ws, "src", "service.ts");
  fs.writeFileSync(
    serviceTsAbs,
    [
      'import type { Order, Receipt } from "./types";',
      "",
      "function hiddenDiscount(cents: number): number {",
      "  return cents > 1000 ? 50 : 0;",
      "}",
      "",
      "/** Apply a fixed tax amount to cents. */",
      "export function applyTax(cents: number): number {",
      "  return cents + Math.floor(cents * 0.1);",
      "}",
      "",
      "/** Compute a receipt for an incoming order. */",
      "export function computeTotal(order: Order): Receipt {",
      "  const afterDiscount = order.cents - hiddenDiscount(order.cents);",
      "  const totalCents = applyTax(afterDiscount);",
      "  return { orderId: order.id, totalCents };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const mainTsAbs = path.join(ws, "src", "main.ts");
  fs.writeFileSync(
    mainTsAbs,
    [
      'import { computeTotal } from "./service";',
      'import type { Order, Receipt } from "./types";',
      "",
      "/** Run checkout for a single order. */",
      "export function runCheckout(order: Order): Receipt {",
      "  return computeTotal(order);",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const appPyAbs = path.join(ws, "app.py");
  fs.writeFileSync(
    appPyAbs,
    [
      "from dataclasses import dataclass",
      "",
      "@dataclass",
      "class Invoice:",
      '    """Represents a customer invoice."""',
      "    id: str",
      "    subtotal: int",
      "",
      "def _private_helper(n: int) -> int:",
      "    return n * 2",
      "",
      "def format_total(inv: Invoice) -> str:",
      '    """Format the invoice total."""',
      '    return f"{inv.id}:{inv.subtotal}"',
      "",
      "def render_invoice(inv: Invoice) -> str:",
      '    """Render a full invoice summary."""',
      "    label = format_total(inv)",
      '    return f"[{label}]"',
      "",
      "def main() -> str:",
      '    """Entry point for invoice rendering."""',
      '    inv = Invoice(id="A1", subtotal=42)',
      "    return render_invoice(inv)",
      "",
    ].join("\n"),
    "utf8"
  );

  // Use host PATH (without REPO_ROOT/node_modules/.bin) so extracted package must
  // resolve its own bundled/linked dependencies cleanly.
  await withRepoDaemon(
    ws,
    async (run) => {
      // 5b. Non-daemon CLI checks via extracted binary (--version, skill, --pointer, --install)
      await t.test("extracted c80 --version, skill, skill --pointer, skill --install (zero daemon spawn)", async () => {
        const ver = await runC80(["--version"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envPath: run.envPath,
          timeoutMs: 15000,
        });
        assert.strictEqual(ver.status, 0, ver.stderr);
        assert.strictEqual(ver.stdout, `${EXPECTED_VERSION}\n`);

        const sk = await runC80(["skill"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envPath: run.envPath,
          timeoutMs: 15000,
        });
        assert.strictEqual(sk.status, 0, sk.stderr);
        assert.strictEqual(sk.stdout, expectedSkill);

        const ptr = await runC80(["skill", "--pointer"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envPath: run.envPath,
          timeoutMs: 15000,
        });
        assert.strictEqual(ptr.status, 0, ptr.stderr);
        assertPointerLinesContract(
          ptr.stdout.replace(/\r?\n$/, "").split(/\r?\n/),
          "extracted c80 skill --pointer"
        );

        const inst = await runC80(["skill", "--install", "--target", "all", "--dir", ws, "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envPath: run.envPath,
          timeoutMs: 15000,
        });
        assert.strictEqual(inst.status, 0, inst.stderr);
        assertValidEnvelope(inst, "extracted c80 skill --install", "skill");
        assert.strictEqual(inst.json.ok, true);
        assert.strictEqual(inst.json.result.version, EXPECTED_VERSION);
        assert.strictEqual(
          fs.readFileSync(path.join(ws, ".claude", "skills", "c80", "SKILL.md"), "utf8"),
          expectedSkill
        );
        assert.strictEqual(
          fs.readFileSync(path.join(ws, ".agents", "skills", "c80", "SKILL.md"), "utf8"),
          expectedSkill
        );

        assert.deepStrictEqual(
          fs.readdirSync(run.runtimeDir),
          [],
          "extracted --version and skill commands must not spawn c80d"
        );
      });

      // 5c. TypeScript commands via extracted binary
      await t.test("extracted c80 runs outline, body, pack, shape, callers on TypeScript workspace", async () => {
        const outlineRes = await runC80(
          ["outline", "src/service.ts", "--exported", "--wait-ready", "60000", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
        assertValidEnvelope(outlineRes, "tarball TS outline", "outline");
        assert.strictEqual(outlineRes.json.ok, true);
        assertOutlineResultValid(outlineRes.json.result, serviceTsAbs, "typescript", "tarball TS outline", {
          expectExportedOnly: true,
        });
        const tsOutlineNames = new Set(outlineRes.json.result.symbols.map((s) => s.name));
        assert.ok(tsOutlineNames.has("applyTax"), "TS outline --exported must include applyTax");
        assert.ok(tsOutlineNames.has("computeTotal"), "TS outline --exported must include computeTotal");
        assert.ok(!tsOutlineNames.has("hiddenDiscount"), "TS outline --exported must exclude unexported hiddenDiscount");

        const bodyRes = await runC80(
          ["body", "src/service.ts::computeTotal", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
        assertValidEnvelope(bodyRes, "tarball TS body", "body");
        assert.strictEqual(bodyRes.json.ok, true);
        assertBodyResultValid(bodyRes.json.result, serviceTsAbs, "typescript", "tarball TS body");
        assert.match(bodyRes.json.result.body, /Compute a receipt for an incoming order/);
        assert.match(bodyRes.json.result.body, /export function computeTotal/);

        const packRes = await runC80(
          ["pack", "src/service.ts::computeTotal", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(packRes.status, 0, `${packRes.stdout}\n${packRes.stderr}`);
        assertValidEnvelope(packRes, "tarball TS pack", "pack");
        assert.strictEqual(packRes.json.ok, true);
        assertPackResultValid(packRes.json.result, serviceTsAbs, "typescript", ws, "tarball TS pack", {
          expectedLimitTokens: FRONTIER_PACK_BUDGET,
          expectUsages: false,
        });
        const tsShapes = collectResolvedShapeNames(packRes.json.result.shapes);
        assert.ok(tsShapes.has("Order"), `tarball TS pack must resolve Order; got ${JSON.stringify([...tsShapes])}`);
        assert.ok(tsShapes.has("Receipt"), `tarball TS pack must resolve Receipt; got ${JSON.stringify([...tsShapes])}`);
        assert.ok(
          packRes.json.result.reach.some((e) => e.name === "applyTax"),
          `tarball TS pack reach must include applyTax; got ${JSON.stringify(packRes.json.result.reach.map((e) => e.name))}`
        );
        assert.strictEqual(packRes.json.result.callers.provenZero, false);
        assert.ok(packRes.json.result.callers.blastCount >= 1);
        assert.ok(
          packRes.json.result.callers.entries.some((c) => c.name === "runCheckout"),
          `tarball TS pack callers must include runCheckout; got ${JSON.stringify(packRes.json.result.callers.entries)}`
        );

        const shapeRes = await runC80(
          ["shape", "Order", "--lang", "typescript", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(shapeRes.status, 0, `${shapeRes.stdout}\n${shapeRes.stderr}`);
        assertValidEnvelope(shapeRes, "tarball TS shape", "shape");
        assert.strictEqual(shapeRes.json.ok, true);
        assertShapeEnvelopeBase(shapeRes.json.result, "tarball TS Order", "typescript");
        assert.match(shapeRes.json.result.block, /cents:\s*number/);

        const callersRes = await runC80(
          ["callers", "src/service.ts::computeTotal", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
        assertValidEnvelope(callersRes, "tarball TS callers", "callers");
        assert.strictEqual(callersRes.json.ok, true);
        assert.strictEqual(callersRes.json.result.provenZero, false);
        assert.ok(callersRes.json.result.blastCount >= 1);
        assert.ok(callersRes.json.result.callers.some((c) => c.name === "runCheckout"));
      });

      // 5d. Python commands via extracted binary
      await t.test("extracted c80 runs outline, body, pack, shape, callers on Python workspace", async () => {
        const outlineRes = await runC80(
          ["outline", "app.py", "--exported", "--wait-ready", "60000", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
        assertValidEnvelope(outlineRes, "tarball Python outline", "outline");
        assert.strictEqual(outlineRes.json.ok, true);
        assertOutlineResultValid(outlineRes.json.result, appPyAbs, "python", "tarball Python outline", {
          expectExportedOnly: true,
        });
        const pyOutlineNames = new Set(outlineRes.json.result.symbols.map((s) => s.name));
        for (const name of ["Invoice", "format_total", "render_invoice", "main"]) {
          assert.ok(pyOutlineNames.has(name), `Python outline --exported must include ${name}`);
        }
        assert.ok(
          !pyOutlineNames.has("_private_helper"),
          "Python outline --exported must exclude _private_helper"
        );

        const bodyRes = await runC80(
          ["body", "app.py::render_invoice", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
        assertValidEnvelope(bodyRes, "tarball Python body", "body");
        assert.strictEqual(bodyRes.json.ok, true);
        assertBodyResultValid(bodyRes.json.result, appPyAbs, "python", "tarball Python body");
        assert.match(bodyRes.json.result.body, /def render_invoice/);
        assert.match(bodyRes.json.result.body, /Render a full invoice summary/);

        const packRes = await runC80(
          ["pack", "app.py::render_invoice", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(packRes.status, 0, `${packRes.stdout}\n${packRes.stderr}`);
        assertValidEnvelope(packRes, "tarball Python pack", "pack");
        assert.strictEqual(packRes.json.ok, true);
        assertPackResultValid(packRes.json.result, appPyAbs, "python", ws, "tarball Python pack", {
          expectedLimitTokens: FRONTIER_PACK_BUDGET,
          expectUsages: false,
        });
        const pyShapes = collectResolvedShapeNames(packRes.json.result.shapes);
        assert.ok(
          pyShapes.has("Invoice"),
          `tarball Python pack must resolve Invoice; got ${JSON.stringify([...pyShapes])}`
        );
        assert.ok(
          packRes.json.result.reach.some((e) => e.name === "format_total"),
          `tarball Python pack reach must include format_total; got ${JSON.stringify(packRes.json.result.reach.map((e) => e.name))}`
        );
        assert.strictEqual(packRes.json.result.callers.provenZero, false);
        assert.ok(packRes.json.result.callers.blastCount >= 1);
        assert.ok(
          packRes.json.result.callers.entries.some((c) => c.name === "main"),
          `tarball Python pack callers must include main; got ${JSON.stringify(packRes.json.result.callers.entries)}`
        );

        const shapeRes = await runC80(
          ["shape", "Invoice", "--file", "app.py", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(shapeRes.status, 0, `${shapeRes.stdout}\n${shapeRes.stderr}`);
        assertValidEnvelope(shapeRes, "tarball Python shape", "shape");
        assert.strictEqual(shapeRes.json.ok, true);
        assertShapeEnvelopeBase(shapeRes.json.result, "tarball Python Invoice", "python");
        assert.match(shapeRes.json.result.block, /subtotal:\s*int/);

        const callersRes = await runC80(
          ["callers", "app.py::render_invoice", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envPath: run.envPath }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
        assertValidEnvelope(callersRes, "tarball Python callers", "callers");
        assert.strictEqual(callersRes.json.ok, true);
        assert.strictEqual(callersRes.json.result.provenZero, false);
        assert.ok(callersRes.json.result.blastCount >= 1);
        assert.ok(callersRes.json.result.callers.some((c) => c.name === "main"));
      });

      // 5e. Clean stop & zero live orphan processes (c80d, tsWorker, pyright)
      await t.test("extracted c80 stop leaves zero live c80d/tsWorker/pyright PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "tarball-smoke");
      });
    },
    { binPath: packagedBin, envPath: process.env.PATH || "" }
  );
});
