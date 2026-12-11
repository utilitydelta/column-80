"use strict";

// Blind Oracle contract tests for session-v88 Phase 1 (`c80` v0.5.0):
//
//   1. Inactive Rust `#[cfg(feature = "...")]` Honesty (live `rust-analyzer` E2E):
//      - Cargo workspace with default features (`default = ["feat_a"]`,
//        transitive `feat_a = ["feat_b"]`) and inactive optional features
//        (`feat_plant`, `feat_alt`, and workspace-member `feat_app_plant`):
//        * Active feature call/ref sites (including transitive default `feat_b`)
//          appear ONLY in normal LSP results and are NEVER duplicated in
//          `inactiveCfgCandidates`.
//        * Inactive `#[cfg(feature = "feat_plant")]` / `feat_alt` / `feat_app_plant`
//          call sites (`self.admit_writes()`, `dispatch_batch()`, `crate::dispatch_batch()`)
//          on `c80 callers` (default and `--usages`) and field/type/const refs on
//          `c80 refs` surface in `result.inactiveCfgCandidates[]` with exact
//          `{ file, line, featureExpr, snippet, isTest, window? }`.
//        * Text rendering emits `--- inactive #[cfg(feature)] candidates (<N>) ---`
//          with `displayPath:line`, `[featureExpr]`, `snippet`, and verbatim
//          disk window when `--usages` or `c80 refs`.
//        * `meta.warnings[]` contains a concise warning naming the inactive
//          feature/candidates.
//        * `provenZero` is `false` with `unverifiedReason` naming the inactive
//          feature(s) when 0 active callers/refs and >= 1 inactive candidate.
//        * Target function whose OWN definition is inside `#[cfg(feature = "feat_plant")]`
//          returns `provenZero: false`, `unverifiedReason` noting the inactive
//          `#[cfg(feature)]`, and populates `inactiveCfgCandidates` when inactive
//          call sites exist (excluding declaration self-line).
//        * `--no-tests` filters inactive candidates inside `#[cfg(test)]`
//          (`isTest: true`) consistently and keeps `provenZero: false` when
//          test candidates were excluded.
//        * Strings, raw strings, line comments, and block comments mentioning
//          target symbols inside inactive `#[cfg(feature = "...")]` blocks do
//          NOT generate false-positive `inactiveCfgCandidates`.
//        * `c80 pack` surfaces inactive-feature warning and `provenZero: false`
//          honesty when inactive-feature callers exist.
//      - Cargo crate with NO inactive optional Cargo features emits no spurious
//        `inactiveCfgCandidates` or warnings and preserves `provenZero: true`
//        when genuinely 0 callers/refs.
//   2. CLI Flag Parity & Short `--lang` Aliases:
//      - `--root <dir>` and `--root=<dir>` on `c80 shape` and `c80 verify`
//        invoked from an unrelated external cwd, plus missing-value refusals.
//      - Short `--lang` aliases (`rs`, `ts`, `js`, `py`, `cs`, case-insensitive
//        `RS`/`TS`/`JS`/`PY`/`CS`) on `shape` and `warm`, while invalid
//        `--lang bogus` still exits `2` with `error.code === "usage"`.
//      - `c80 shape --budget 0` succeeds (unlimited) while `--budget -1`,
//        `--budget abc`, `--budget 1.5`, and missing `--budget` exit `2` (`usage`).
//   3. Batched `c80 callers <t1> <t2> ...` and `c80 refs <t1> <t2> ...`:
//      - Single target preserves existing single-object JSON envelope
//        (`result.target` / `result.symbol`, no `batch: true`).
//      - 2+ targets return `{ batch: true, results: Array<{ target, ok, result?, error? }> }`
//        in `--json`, `---` separator in text, exit `0` when >= 1 succeeds
//        (including partial failure with `not-found`), and exit `2` when every
//        target fails.
//   4. `c80 pack --no-tests --no-callers`:
//      - Exits `0` (NOT `2`), ignores `--no-tests`, omits `callers`, and appends
//        a concise warning naming `--no-tests` and `--no-callers` to `meta.warnings[]`.
//      - `--usages --no-callers` still exits `2` (`usage`).
//   5. Symbol Resolution Parity (`resolveCallableTarget`):
//      - File with both top-level `fn holds()` and `impl LogCheck { fn holds(&self) {} }`:
//        `body`, `callers`, and `refs` ALL resolve bare `holds` to top-level `fn holds`.
//      - Member-vs-member collision (`Alpha::run` vs `Beta::run`, no top-level `fn run`)
//        STILL exits `2` with `error.code === "ambiguous-symbol"` on `callers`, `refs`, `body`.
//   6. `c80 body` Sibling One-Line `fn` Over-Capture Fix:
//      - Compact one-line Rust `impl` methods without blank lines between them:
//        `c80 body src/seq.rs::WalSeq::span_at` starts at `span_at` (never
//        captures preceding sibling `prev`), while doc comments, `#[inline]`,
//        `#[cfg(...)]`, and multi-line attributes directly above a method ARE
//        still captured (without pulling in the preceding sibling).
//   7. Carryover `P2c-F1` & `P2c-F2`:
//      - `P2c-F1` (live Rust `c80 refs --no-tests`): `#[cfg(test)]` match arm
//        and array element containing `<` comparison followed by production arm
//        containing `>` keeps production arm (`isTest: false`) and drops only
//        the `#[cfg(test)]` arm.
//      - `P2c-F2` (C# `c80 refs --no-tests` via unconditional fake Roslyn stdio
//        harness): C# 11 `switch` expression list-pattern arms
//        `[Fact] when order.Total > 0 => order.Total`,
//        `[Test] or [Fact] => order.Total * 2m`,
//        `[Fact] and [> 0] => order.Total * 3m`, and trailing `_ => ...`
//        in production code are classified `isTest: false`, while real
//        `[Fact]` / `[Test]` methods (expression-bodied and block-bodied) are
//        classified `isTest: true`.
//
// Bound strictly to session-v88/goal.md ("Invariants", "Hard Constraints",
// "Frozen Wire & CLI Contract Sections 1 & 2", "Phased Delivery -> Phase 1")
// and session-v87/scraps.md (`P2c-F1`, `P2c-F2`).
//
// Isolation: every CLI/daemon test uses a fresh 0700 C80_RUNTIME_DIR under
// os.tmpdir() with short socket path (< 100 bytes), stops any spawned c80d in
// finally, removes temp dirs & Roslyn log dirs, and reaps tracked PIDs in
// test.after so ZERO orphan c80d / LSP processes remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v88-p1-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs / log dirs
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();
const trackedLogDirs = new Set();

function listCsLspLogDirs() {
  const out = [];
  try {
    for (const ent of fs.readdirSync(os.tmpdir(), { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith("column80-cs-lsp-")) {
        out.push(path.join(os.tmpdir(), ent.name));
      }
    }
  } catch {
    // ignore
  }
  return out;
}

const preExistingCsLogDirs = new Set(listCsLspLogDirs());

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canon(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function hasBinary(name, customPath = PATH_WITH_BIN) {
  const dirs = String(customPath || "").split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, process.platform === "win32" ? `${name}.exe` : name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

function normalizedDiskLines(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function lineOf(content, pattern) {
  const lines = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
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

function tokenRange(content, linePattern, token, occurrenceIndex = 0) {
  const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const ln1 = lineOf(clean, linePattern);
  const line = clean.split("\n")[ln1 - 1];
  let idx = -1;
  let searchFrom = 0;
  for (let k = 0; k <= occurrenceIndex; k += 1) {
    idx = line.indexOf(token, searchFrom);
    assert.ok(
      idx >= 0,
      `fixture bug: token ${JSON.stringify(token)} occurrence #${occurrenceIndex} not found on line ${ln1}: ${JSON.stringify(line)}`,
    );
    searchFrom = idx + token.length;
  }
  return {
    start: { line: ln1 - 1, character: idx },
    end: { line: ln1 - 1, character: idx + token.length },
  };
}

function displayRelPath(absPath, workspaceRoot) {
  const realFile = canon(absPath);
  const realRoot = canon(workspaceRoot);
  return path.relative(realRoot, realFile).split(path.sep).join("/");
}

function isInsideDir(candidate, rootDir) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) {
    return false;
  }
  const realCand = canon(candidate);
  const realRoot = canon(rootDir);
  return realCand === realRoot || realCand.startsWith(`${realRoot}${path.sep}`);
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

function buildCliEnv(runtimeDir, envExtra = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
  };
  for (const key of ACTOR_ENV_VARS) {
    delete env[key];
  }
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  return env;
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: buildCliEnv(runtimeDir, envExtra),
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
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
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

function recordDaemonPidSync(root, runtimeDir, envExtra = {}) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return null;
  try {
    const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: buildCliEnv(runtimeDir, envExtra),
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const parsed = JSON.parse((res.stdout || "").trim());
      if (parsed && parsed.result && Number.isInteger(parsed.result.pid)) {
        trackedPids.add(parsed.result.pid);
        return parsed.result.pid;
      }
    }
  } catch {
    // best-effort pid tracking
  }
  return null;
}

function stopDaemonSync(root, runtimeDir, envExtra = {}) {
  recordDaemonPidSync(root, runtimeDir, envExtra);
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: buildCliEnv(runtimeDir, envExtra),
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best-effort shutdown; test.after kills tracked pids
  }
}

function readJsonlTrace(traceFile) {
  if (!traceFile || !fs.existsSync(traceFile)) return [];
  return fs
    .readFileSync(traceFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  for (const tf of sb.traceFiles) {
    for (const ev of readJsonlTrace(tf)) {
      if (Number.isInteger(ev.pid) && ev.pid > 1) {
        trackedPids.add(ev.pid);
      }
      if (Array.isArray(ev.argv)) {
        const idx = ev.argv.indexOf("--extensionLogDirectory");
        if (idx >= 0 && typeof ev.argv[idx + 1] === "string") {
          trackedLogDirs.add(ev.argv[idx + 1]);
        }
      }
    }
  }

  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    recordDaemonPidSync(r, sb.runtimeDir, sb.envExtra);
    if (fs.existsSync(r)) {
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
          timeoutMs: 15000,
        });
      } catch {
        stopDaemonSync(r, sb.runtimeDir, sb.envExtra);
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c88p1-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "c80d.sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`,
  );
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c88p1-${tag}-w-`)));
  initGitRepo(ws);
  const sb = {
    runtimeDir,
    ws,
    extraRoots: [],
    extraDirs: [],
    traceFiles: [],
    envExtra: {},
  };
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
  for (const d of trackedLogDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  for (const d of listCsLspLogDirs()) {
    if (!preExistingCsLogDirs.has(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// Shared Black-Box Wire & Contract Assertions
// ---------------------------------------------------------------------------

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: JSON envelope must be an object`);
  if (expectedCommand) {
    assert.strictEqual(
      res.json.command,
      expectedCommand,
      `${label}: envelope.command expected ${JSON.stringify(expectedCommand)}, got ${JSON.stringify(res.json.command)}`,
    );
  }
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be an object`);
  assert.strictEqual(typeof res.json.meta.workspaceRoot, "string", `${label}: meta.workspaceRoot must be string`);
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: meta.warnings must be an array`);
}

function assertOk(res, label, expectedCommand) {
  assert.strictEqual(
    res.status,
    0,
    `${label}: expected exit 0, got status=${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assertValidEnvelope(res, label, expectedCommand);
  assert.strictEqual(
    res.json.ok,
    true,
    `${label}: expected envelope.ok === true, got ${JSON.stringify(res.json.error || res.json)}`,
  );
  return res.json;
}

function assertRefusal(res, label, expectedCode, expectedCommand) {
  assert.strictEqual(
    res.status,
    2,
    `${label}: expected exit 2 (${expectedCode}), got status=${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assertValidEnvelope(res, label, expectedCommand);
  assert.strictEqual(res.json.ok, false, `${label}: envelope.ok must be false`);
  assert.ok(res.json.error && typeof res.json.error === "object", `${label}: envelope.error must be object`);
  assert.strictEqual(
    res.json.error.code,
    expectedCode,
    `${label}: error.code expected ${JSON.stringify(expectedCode)}, got ${JSON.stringify(res.json.error.code)} (message=${res.json.error.message})`,
  );
  assert.ok(
    typeof res.json.error.message === "string" && res.json.error.message.trim().length > 0,
    `${label}: error.message must be non-empty string`,
  );
}

function getRefEntries(result, label) {
  const arr = Array.isArray(result.refs)
    ? result.refs
    : Array.isArray(result.references)
      ? result.references
      : null;
  assert.ok(
    arr !== null,
    `${label}: RefsResult must carry .refs or .references; keys=${JSON.stringify(Object.keys(result || {}))}`,
  );
  return arr;
}

function assertInactiveCandidatesContract(candidates, { workspaceRoot, expectWindow, label }) {
  assert.ok(Array.isArray(candidates), `${label}: inactiveCfgCandidates must be an array`);
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    assert.ok(c && typeof c === "object", `${label}: inactiveCfgCandidates[${i}] must be object`);
    assert.strictEqual(typeof c.file, "string", `${label}: candidate[${i}].file must be string`);
    assert.ok(
      isInsideDir(c.file, workspaceRoot),
      `${label}: candidate[${i}].file (${c.file}) must be canonical path inside workspace (${workspaceRoot})`,
    );
    assert.ok(
      Number.isInteger(c.line) && c.line >= 1,
      `${label}: candidate[${i}].line must be 1-based int, got ${c.line}`,
    );
    assert.ok(
      typeof c.featureExpr === "string" && c.featureExpr.trim().length > 0,
      `${label}: candidate[${i}].featureExpr must be non-empty string, got ${JSON.stringify(c.featureExpr)}`,
    );
    assert.ok(
      typeof c.snippet === "string" && c.snippet.trim().length > 0,
      `${label}: candidate[${i}].snippet must be non-empty string`,
    );
    assert.strictEqual(
      typeof c.isTest,
      "boolean",
      `${label}: candidate[${i}].isTest must be boolean, got ${JSON.stringify(c.isTest)}`,
    );

    const diskLines = normalizedDiskLines(c.file);
    assert.ok(
      c.line <= diskLines.length,
      `${label}: candidate[${i}].line (${c.line}) exceeds file length (${diskLines.length})`,
    );

    if (expectWindow) {
      assert.ok(
        c.window && typeof c.window === "object",
        `${label}: candidate[${i}].window must be present when --usages or c80 refs`,
      );
      assert.ok(
        Number.isInteger(c.window.startLine) && c.window.startLine >= 1 && c.window.startLine <= c.line,
        `${label}: candidate[${i}].window.startLine (${c.window.startLine}) invalid for line ${c.line}`,
      );
      assert.ok(
        Number.isInteger(c.window.endLine) && c.window.endLine >= c.line && c.window.endLine <= diskLines.length,
        `${label}: candidate[${i}].window.endLine (${c.window.endLine}) invalid for line ${c.line}`,
      );
      assert.strictEqual(typeof c.window.text, "string", `${label}: candidate[${i}].window.text must be string`);
      const expectedText = diskLines.slice(c.window.startLine - 1, c.window.endLine).join("\n");
      assert.strictEqual(
        c.window.text,
        expectedText,
        `${label}: candidate[${i}].window.text must match disk lines ${c.window.startLine}..${c.window.endLine} verbatim`,
      );
    } else {
      assert.strictEqual(
        c.window,
        undefined,
        `${label}: candidate[${i}].window must be omitted without --usages on c80 callers`,
      );
    }
  }
}

function assertInactiveTextRendering(stdout, candidates, workspaceRoot, { expectWindow, label }) {
  const header = `--- inactive #[cfg(feature)] candidates (${candidates.length}) ---`;
  assert.ok(
    stdout.includes(header),
    `${label}: text output must render ${JSON.stringify(header)}\nstdout:\n${stdout}`,
  );
  for (const c of candidates) {
    const rel = displayRelPath(c.file, workspaceRoot);
    assert.ok(
      stdout.includes(`${rel}:${c.line}`),
      `${label}: text output missing ${rel}:${c.line}\nstdout:\n${stdout}`,
    );
    assert.ok(
      stdout.includes(`[${c.featureExpr}]`),
      `${label}: text output missing [${c.featureExpr}]\nstdout:\n${stdout}`,
    );
    assert.ok(
      stdout.includes(c.snippet.trim()),
      `${label}: text output missing snippet ${JSON.stringify(c.snippet.trim())}\nstdout:\n${stdout}`,
    );
    if (expectWindow && c.window) {
      assert.ok(
        stdout.includes(c.window.text),
        `${label}: text output missing verbatim window text for ${rel}:${c.line}\nstdout:\n${stdout}`,
      );
    }
  }
}

// ===========================================================================
// SECTION 1: Inactive Rust `#[cfg(feature = "...")]` Honesty (Live rust-analyzer)
// ===========================================================================

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");

test(
  "Section 1.1 [Live rust-analyzer E2E]: inactive Rust #[cfg(feature)] honesty across callers, callers --usages, refs, --no-tests, inactive-def targets, decoy strings/comments, and pack",
  { skip: !HAS_RUST && "rust-analyzer/cargo not available on PATH" },
  async (t) => {
    await withIsolatedWorkspace("rs-feat", async (sb) => {
      const rootCargo = [
        "[workspace]",
        'members = ["crates/core_lib", "crates/app_bin"]',
        'resolver = "2"',
        "",
      ].join("\n");

      const coreCargo = [
        "[package]",
        'name = "core_lib"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        'default = ["feat_a"]',
        'feat_a = ["feat_b"]',
        "feat_b = []",
        "feat_plant = []",
        "feat_alt = []",
        "",
      ].join("\n");

      const appCargo = [
        "[package]",
        'name = "app_bin"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'core_lib = { path = "../core_lib" }',
        "",
        "[features]",
        "default = []",
        "feat_app_plant = []",
        "",
      ].join("\n");

      const coreLibRs = [
        "pub mod hooks;",
        "",
        "pub type CutEpoch = u64;",
        "pub const MAX_CUT_WINDOW: usize = 64;",
        "pub const TEST_ONLY_INACTIVE_CONST: usize = 7;",
        "",
        "pub struct Sequencer {",
        "    pub latest_cut_set: CutEpoch,",
        "    pub flight_append_slot: usize,",
        "}",
        "",
        "impl Sequencer {",
        "    pub fn admit_writes(&mut self, batch: u64) -> u64 {",
        "        self.latest_cut_set += batch;",
        "        self.latest_cut_set",
        "    }",
        "",
        "    pub fn active_drive(&mut self) -> u64 {",
        "        self.admit_writes(10)",
        "    }",
        "",
        '    #[cfg(feature = "feat_b")]',
        "    pub fn transitive_default_drive(&mut self) -> u64 {",
        "        let _cut = self.latest_cut_set;",
        "        self.admit_writes(20)",
        "    }",
        "",
        "    pub fn fault_injection_site(&mut self) -> u64 {",
        '        #[cfg(feature = "feat_plant")]',
        "        {",
        "            let _ = self.admit_writes(77);",
        '            // self.admit_writes(999); dispatch_batch(999); self.latest_cut_set',
        '            /* self.admit_writes(888); dispatch_batch(888); self.latest_cut_set */',
        '            let _decoy_str = "self.admit_writes(555); dispatch_batch(555); self.latest_cut_set";',
        '            let _decoy_raw = r#"self.admit_writes(444); dispatch_batch(444); self.latest_cut_set"#;',
        "        }",
        "        self.latest_cut_set",
        "    }",
        "}",
        "",
        "pub fn dispatch_batch(n: u32) -> u32 {",
        "    n.saturating_add(1)",
        "}",
        "",
        "pub fn test_only_inactive_target(v: u32) -> u32 {",
        "    v * 2",
        "}",
        "",
        '#[cfg(feature = "feat_plant")]',
        "pub fn plant_gated_fn(x: u64) -> u64 {",
        "    x + 1",
        "}",
        "",
        '#[cfg(feature = "feat_plant")]',
        "pub fn plant_gated_caller() -> u64 {",
        "    plant_gated_fn(41)",
        "}",
        "",
        '#[cfg(feature = "feat_plant")]',
        "pub fn plant_gated_uncalled_fn(x: u64) -> u64 {",
        "    x + 99",
        "}",
        "",
        "#[cfg(test)]",
        "mod tests {",
        "    use super::*;",
        "",
        '    #[cfg(feature = "feat_plant")]',
        "    #[test]",
        "    fn inactive_test_sites() {",
        "        let _ = dispatch_batch(303);",
        "        let _ = test_only_inactive_target(404);",
        "        let s = Sequencer { latest_cut_set: 1, flight_append_slot: 2 };",
        "        let _slot = s.flight_append_slot;",
        "        let _c = TEST_ONLY_INACTIVE_CONST;",
        "    }",
        "}",
        "",
      ].join("\n");

      const coreHooksRs = [
        "use crate::{CutEpoch, Sequencer, MAX_CUT_WINDOW, dispatch_batch};",
        "",
        '#[cfg(feature = "feat_alt")]',
        "pub fn alt_admit_hook(seq: &mut Sequencer) -> u64 {",
        "    seq.admit_writes(33)",
        "}",
        "",
        '#[cfg(feature = "feat_plant")]',
        "pub fn plant_hooks(seq: &Sequencer) -> usize {",
        "    let _a = dispatch_batch(11);",
        "    let _b = crate::dispatch_batch(22);",
        "    let _epoch: CutEpoch = seq.latest_cut_set;",
        "    let _slot = seq.flight_append_slot;",
        "    // dispatch_batch(111) latest_cut_set CutEpoch MAX_CUT_WINDOW",
        '    let _s = "dispatch_batch(222) latest_cut_set CutEpoch MAX_CUT_WINDOW";',
        "    MAX_CUT_WINDOW + _slot + (_epoch as usize)",
        "}",
        "",
      ].join("\n");

      const appLibRs = [
        "use core_lib::Sequencer;",
        "",
        "pub fn run_app(seq: &mut Sequencer) -> u64 {",
        "    seq.active_drive()",
        "}",
        "",
        '#[cfg(feature = "feat_app_plant")]',
        "pub fn app_plant_probe(seq: &Sequencer) -> u64 {",
        "    seq.latest_cut_set",
        "}",
        "",
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": rootCargo,
        "crates/core_lib/Cargo.toml": coreCargo,
        "crates/core_lib/src/lib.rs": coreLibRs,
        "crates/core_lib/src/hooks.rs": coreHooksRs,
        "crates/app_bin/Cargo.toml": appCargo,
        "crates/app_bin/src/lib.rs": appLibRs,
      });

      const coreLibAbs = canon(path.join(sb.ws, "crates/core_lib/src/lib.rs"));
      const coreHooksAbs = canon(path.join(sb.ws, "crates/core_lib/src/hooks.rs"));
      const appLibAbs = canon(path.join(sb.ws, "crates/app_bin/src/lib.rs"));

      // Key line numbers computed deterministically from fixture text.
      const lnAdmitTransitiveActive = lineOf(coreLibRs, /self\.admit_writes\(20\)/);
      const lnAdmitInactivePlant = lineOf(coreLibRs, /self\.admit_writes\(77\)/);
      const lnAdmitInactiveAlt = lineOf(coreHooksRs, /seq\.admit_writes\(33\)/);
      const lnAdmitDecoyComment = lineOf(coreLibRs, /\/\/ self\.admit_writes\(999\)/);
      const lnAdmitDecoyBlock = lineOf(coreLibRs, /\/\* self\.admit_writes\(888\)/);
      const lnAdmitDecoyStr = lineOf(coreLibRs, /_decoy_str = "self\.admit_writes/);
      const lnAdmitDecoyRaw = lineOf(coreLibRs, /_decoy_raw = r#"self\.admit_writes/);

      const lnDispatchDirect = lineOf(coreHooksRs, /let _a = dispatch_batch\(11\)/);
      const lnDispatchPath = lineOf(coreHooksRs, /let _b = crate::dispatch_batch\(22\)/);
      const lnDispatchTest = lineOf(coreLibRs, /dispatch_batch\(303\)/);
      const lnDispatchHooksComment = lineOf(coreHooksRs, /\/\/ dispatch_batch\(111\)/);
      const lnDispatchHooksStr = lineOf(coreHooksRs, /let _s = "dispatch_batch\(222\)/);

      const lnTestOnlyCall = lineOf(coreLibRs, /test_only_inactive_target\(404\)/);
      const lnPlantGatedDef = lineOf(coreLibRs, /pub fn plant_gated_fn\(/);
      const lnPlantGatedCall = lineOf(coreLibRs, /plant_gated_fn\(41\)/);

      const lnCutTransitiveActive = lineOf(coreLibRs, /let _cut = self\.latest_cut_set;/);
      const lnCutHooksInactive = lineOf(coreHooksRs, /let _epoch: CutEpoch = seq\.latest_cut_set;/);
      const lnCutAppInactive = lineOf(appLibRs, /seq\.latest_cut_set/);
      const lnFlightHooksInactive = lineOf(coreHooksRs, /let _slot = seq\.flight_append_slot;/);
      const lnFlightTestInactive = lineOf(coreLibRs, /let _slot = s\.flight_append_slot;/);
      const lnMaxCutHooksInactive = lineOf(coreHooksRs, /MAX_CUT_WINDOW \+ _slot/);

      // Warm Rust workspace once so all subtests reuse the warm daemon.
      const warmRes = await runC80(["warm", "--root", sb.ws, "--lang", "rust", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assertOk(warmRes, "1.1 warm rust workspace", "warm");

      await t.test(
        "1.1a: callers & callers --usages deduplicate active transitive default feat_b, surface inactive feat_plant/feat_alt with verbatim windows & warnings, and ignore decoy strings/comments",
        async () => {
          const jsonRes = await runC80(
            ["callers", "crates/core_lib/src/lib.rs::Sequencer::admit_writes", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const env = assertOk(jsonRes, "1.1a callers admit_writes --json", "callers");
          const r = env.result;

          // Active callers must include active_drive AND transitive default feat_b caller!
          const callerNames = (r.callers || []).map((c) => c.name);
          assert.ok(
            callerNames.some((n) => n.includes("active_drive")),
            `expected active_drive in LSP callers, got ${JSON.stringify(r.callers)}`,
          );
          assert.ok(
            callerNames.some((n) => n.includes("transitive_default_drive")),
            `expected transitive default feat_b caller transitive_default_drive in LSP callers, got ${JSON.stringify(r.callers)}`,
          );

          // Inactive candidates must include feat_plant (lib.rs) and feat_alt (hooks.rs) ONLY.
          const cands = r.inactiveCfgCandidates;
          assertInactiveCandidatesContract(cands, {
            workspaceRoot: sb.ws,
            expectWindow: false,
            label: "1.1a callers admit_writes",
          });

          const plantCand = cands.find((c) => canon(c.file) === coreLibAbs && c.line === lnAdmitInactivePlant);
          assert.ok(
            plantCand,
            `missing inactive feat_plant candidate at lib.rs:${lnAdmitInactivePlant}; got ${JSON.stringify(cands)}`,
          );
          assert.ok(plantCand.featureExpr.includes("feat_plant"), `expected feat_plant in ${plantCand.featureExpr}`);
          assert.strictEqual(plantCand.isTest, false);
          assert.ok(plantCand.snippet.includes("admit_writes(77)"));

          const altCand = cands.find((c) => canon(c.file) === coreHooksAbs && c.line === lnAdmitInactiveAlt);
          assert.ok(
            altCand,
            `missing inactive feat_alt candidate at hooks.rs:${lnAdmitInactiveAlt}; got ${JSON.stringify(cands)}`,
          );
          assert.ok(altCand.featureExpr.includes("feat_alt"), `expected feat_alt in ${altCand.featureExpr}`);
          assert.strictEqual(altCand.isTest, false);
          assert.ok(altCand.snippet.includes("admit_writes(33)"));

          // Active transitive default feat_b site MUST NOT be duplicated in inactiveCfgCandidates.
          assert.ok(
            !cands.some((c) => canon(c.file) === coreLibAbs && c.line === lnAdmitTransitiveActive),
            `active transitive default feat_b call at lib.rs:${lnAdmitTransitiveActive} must NOT appear in inactiveCfgCandidates`,
          );

          // Comments, block comments, string literals, and raw strings MUST NOT create candidates!
          for (const decoyLine of [lnAdmitDecoyComment, lnAdmitDecoyBlock, lnAdmitDecoyStr, lnAdmitDecoyRaw]) {
            assert.ok(
              !cands.some((c) => canon(c.file) === coreLibAbs && c.line === decoyLine),
              `string/comment decoy at lib.rs:${decoyLine} falsely surfaced in inactiveCfgCandidates: ${JSON.stringify(cands)}`,
            );
          }

          // meta.warnings[] must surface a concise warning naming inactive features/candidates.
          assert.ok(
            env.meta.warnings.some((w) => /inactive|feat_plant|feat_alt|cfg\(feature/i.test(w)),
            `expected inactive-feature warning in meta.warnings, got ${JSON.stringify(env.meta.warnings)}`,
          );

          // Text rendering (without --usages)
          const textRes = await runC80(
            ["callers", "crates/core_lib/src/lib.rs::Sequencer::admit_writes"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          assert.strictEqual(textRes.status, 0, `1.1a text callers failed: ${textRes.stderr}`);
          assertInactiveTextRendering(textRes.stdout, cands, sb.ws, {
            expectWindow: false,
            label: "1.1a callers text",
          });

          // With --usages: candidates include verbatim disk windows and text renders them!
          const usagesJson = await runC80(
            ["callers", "crates/core_lib/src/lib.rs::Sequencer::admit_writes", "--usages", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envU = assertOk(usagesJson, "1.1a callers --usages --json", "callers");
          const candsU = envU.result.inactiveCfgCandidates;
          assertInactiveCandidatesContract(candsU, {
            workspaceRoot: sb.ws,
            expectWindow: true,
            label: "1.1a callers --usages",
          });
          assert.ok(
            candsU.some((c) => canon(c.file) === coreLibAbs && c.line === lnAdmitInactivePlant),
            "1.1a --usages missing lib.rs feat_plant candidate",
          );
          assert.ok(
            candsU.some((c) => canon(c.file) === coreHooksAbs && c.line === lnAdmitInactiveAlt),
            "1.1a --usages missing hooks.rs feat_alt candidate",
          );

          const usagesText = await runC80(
            ["callers", "crates/core_lib/src/lib.rs::Sequencer::admit_writes", "--usages"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          assert.strictEqual(usagesText.status, 0, `1.1a callers --usages text failed: ${usagesText.stderr}`);
          assertInactiveTextRendering(usagesText.stdout, candsU, sb.ws, {
            expectWindow: true,
            label: "1.1a callers --usages text",
          });
        },
      );

      await t.test(
        "1.1b: callers with 0 active callers & inactive candidates NEVER claims provenZero: true; --no-tests filters #[cfg(test)] inactive candidates honestly",
        async () => {
          // 1. dispatch_batch: 0 active callers, 2 inactive prod sites (direct + crate:: path), 1 inactive test site.
          const res = await runC80(["callers", "crates/core_lib/src/lib.rs::dispatch_batch", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const env = assertOk(res, "1.1b dispatch_batch callers", "callers");
          const r = env.result;
          assert.strictEqual((r.callers || []).length, 0, "rig sanity: dispatch_batch must have 0 active callers");
          assert.strictEqual(r.provenZero, false, "0 active + inactive candidates MUST set provenZero: false");
          assert.ok(
            typeof r.unverifiedReason === "string" && r.unverifiedReason.includes("feat_plant"),
            `unverifiedReason must name feat_plant, got ${JSON.stringify(r.unverifiedReason)}`,
          );
          assert.ok(
            env.meta.warnings.some((w) => /feat_plant|inactive/i.test(w)),
            `expected meta.warnings to mention feat_plant/inactive, got ${JSON.stringify(env.meta.warnings)}`,
          );

          const cands = r.inactiveCfgCandidates;
          assertInactiveCandidatesContract(cands, {
            workspaceRoot: sb.ws,
            expectWindow: false,
            label: "1.1b dispatch_batch",
          });

          const cDirect = cands.find((c) => canon(c.file) === coreHooksAbs && c.line === lnDispatchDirect);
          const cPath = cands.find((c) => canon(c.file) === coreHooksAbs && c.line === lnDispatchPath);
          const cTest = cands.find((c) => canon(c.file) === coreLibAbs && c.line === lnDispatchTest);
          assert.ok(cDirect && cDirect.isTest === false, `missing prod direct call candidate at hooks.rs:${lnDispatchDirect}; got ${JSON.stringify(cands)}`);
          assert.ok(cPath && cPath.isTest === false, `missing prod crate:: call candidate at hooks.rs:${lnDispatchPath}; got ${JSON.stringify(cands)}`);
          assert.ok(cTest && cTest.isTest === true, `missing #[cfg(test)] candidate at lib.rs:${lnDispatchTest}; got ${JSON.stringify(cands)}`);

          // Decoys in hooks.rs & lib.rs must NOT appear.
          assert.ok(!cands.some((c) => canon(c.file) === coreHooksAbs && c.line === lnDispatchHooksComment));
          assert.ok(!cands.some((c) => canon(c.file) === coreHooksAbs && c.line === lnDispatchHooksStr));
          assert.ok(!cands.some((c) => canon(c.file) === coreLibAbs && c.line === lnAdmitDecoyComment));
          assert.ok(!cands.some((c) => canon(c.file) === coreLibAbs && c.line === lnAdmitDecoyStr));

          // 2. --no-tests drops the #[cfg(test)] candidate while keeping both prod inactive candidates.
          const noTestsRes = await runC80(
            ["callers", "crates/core_lib/src/lib.rs::dispatch_batch", "--no-tests", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envNT = assertOk(noTestsRes, "1.1b dispatch_batch --no-tests", "callers");
          const candsNT = envNT.result.inactiveCfgCandidates;
          assertInactiveCandidatesContract(candsNT, {
            workspaceRoot: sb.ws,
            expectWindow: false,
            label: "1.1b dispatch_batch --no-tests",
          });
          assert.ok(candsNT.every((c) => c.isTest === false), "--no-tests must filter all isTest: true inactive candidates");
          assert.ok(candsNT.some((c) => canon(c.file) === coreHooksAbs && c.line === lnDispatchDirect));
          assert.ok(candsNT.some((c) => canon(c.file) === coreHooksAbs && c.line === lnDispatchPath));
          assert.ok(!candsNT.some((c) => canon(c.file) === coreLibAbs && c.line === lnDispatchTest));
          assert.strictEqual(envNT.result.provenZero, false);

          // 3. test_only_inactive_target: ONLY an inactive #[cfg(test)] candidate exists.
          const testOnlyAll = await runC80(
            ["callers", "crates/core_lib/src/lib.rs::test_only_inactive_target", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envTOA = assertOk(testOnlyAll, "1.1b test_only_inactive_target", "callers");
          assert.strictEqual(envTOA.result.provenZero, false);
          assert.ok(
            (envTOA.result.inactiveCfgCandidates || []).some(
              (c) => canon(c.file) === coreLibAbs && c.line === lnTestOnlyCall && c.isTest === true,
            ),
            `expected isTest:true inactive candidate at lib.rs:${lnTestOnlyCall}, got ${JSON.stringify(envTOA.result.inactiveCfgCandidates)}`,
          );

          const testOnlyFiltered = await runC80(
            ["callers", "crates/core_lib/src/lib.rs::test_only_inactive_target", "--no-tests", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envTOF = assertOk(testOnlyFiltered, "1.1b test_only_inactive_target --no-tests", "callers");
          assert.strictEqual(
            (envTOF.result.inactiveCfgCandidates || []).length,
            0,
            "--no-tests must filter out the lone #[cfg(test)] inactive candidate",
          );
          assert.strictEqual(
            envTOF.result.provenZero,
            false,
            "excluding #[cfg(test)] inactive candidate via --no-tests MUST NOT lie provenZero: true",
          );
          assert.ok(
            typeof envTOF.result.unverifiedReason === "string" && envTOF.result.unverifiedReason.trim().length > 0,
            "expected non-empty unverifiedReason when --no-tests excluded inactive test candidate",
          );
        },
      );

      await t.test(
        "1.1c: c80 refs on Rust field, type alias, and const surfaces cross-crate inactive #[cfg(feature)] candidates with verbatim windows, warnings, dedupe of transitive default, and --no-tests honesty",
        async () => {
          // 1. Field `Sequencer::latest_cut_set`: active transitive feat_b ref + inactive feat_plant (core_lib) + inactive feat_app_plant (app_bin)
          const fieldJson = await runC80(
            ["refs", "crates/core_lib/src/lib.rs::Sequencer::latest_cut_set", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envF = assertOk(fieldJson, "1.1c refs latest_cut_set --json", "refs");
          const refsF = getRefEntries(envF.result, "1.1c latest_cut_set");
          assert.ok(
            refsF.some((e) => canon(e.file) === coreLibAbs && e.line === lnCutTransitiveActive),
            `active transitive default feat_b ref at lib.rs:${lnCutTransitiveActive} must appear in normal refs[]`,
          );

          const candsF = envF.result.inactiveCfgCandidates;
          assertInactiveCandidatesContract(candsF, {
            workspaceRoot: sb.ws,
            expectWindow: true,
            label: "1.1c refs latest_cut_set",
          });
          assert.ok(
            !candsF.some((c) => canon(c.file) === coreLibAbs && c.line === lnCutTransitiveActive),
            "active transitive default feat_b ref must NOT be duplicated in inactiveCfgCandidates",
          );
          const hooksCut = candsF.find((c) => canon(c.file) === coreHooksAbs && c.line === lnCutHooksInactive);
          const appCut = candsF.find((c) => canon(c.file) === appLibAbs && c.line === lnCutAppInactive);
          assert.ok(hooksCut && hooksCut.featureExpr.includes("feat_plant") && hooksCut.isTest === false,
            `missing core_lib/src/hooks.rs:${lnCutHooksInactive} feat_plant candidate; got ${JSON.stringify(candsF)}`);
          assert.ok(appCut && appCut.featureExpr.includes("feat_app_plant") && appCut.isTest === false,
            `missing cross-crate app_bin/src/lib.rs:${lnCutAppInactive} feat_app_plant candidate; got ${JSON.stringify(candsF)}`);

          // Decoys must NOT appear.
          assert.ok(!candsF.some((c) => canon(c.file) === coreLibAbs && c.line === lnAdmitDecoyComment));
          assert.ok(!candsF.some((c) => canon(c.file) === coreLibAbs && c.line === lnAdmitDecoyStr));
          assert.ok(!candsF.some((c) => canon(c.file) === coreHooksAbs && c.line === lnDispatchHooksComment));
          assert.ok(!candsF.some((c) => canon(c.file) === coreHooksAbs && c.line === lnDispatchHooksStr));
          assert.ok(
            envF.meta.warnings.some((w) => /inactive|feat_plant|feat_app_plant|cfg\(feature/i.test(w)),
            `expected inactive-feature warning in refs meta.warnings, got ${JSON.stringify(envF.meta.warnings)}`,
          );

          // Text rendering includes verbatim windows for inactive refs!
          const fieldText = await runC80(
            ["refs", "crates/core_lib/src/lib.rs::Sequencer::latest_cut_set"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          assert.strictEqual(fieldText.status, 0, `1.1c refs text failed: ${fieldText.stderr}`);
          assertInactiveTextRendering(fieldText.stdout, candsF, sb.ws, {
            expectWindow: true,
            label: "1.1c refs latest_cut_set text",
          });

          // 2. Field `Sequencer::flight_append_slot`: 0 active refs, 1 inactive prod ref + 1 inactive test ref -> provenZero: false!
          const flightRes = await runC80(
            ["refs", "crates/core_lib/src/lib.rs::Sequencer::flight_append_slot", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envFl = assertOk(flightRes, "1.1c refs flight_append_slot", "refs");
          assert.strictEqual(envFl.result.totalWorkspaceRefs, 0);
          assert.strictEqual(envFl.result.provenZero, false);
          assert.ok(
            typeof envFl.result.unverifiedReason === "string" && envFl.result.unverifiedReason.includes("feat_plant"),
            `expected unverifiedReason naming feat_plant, got ${JSON.stringify(envFl.result.unverifiedReason)}`,
          );
          assertInactiveCandidatesContract(envFl.result.inactiveCfgCandidates, {
            workspaceRoot: sb.ws,
            expectWindow: true,
            label: "1.1c refs flight_append_slot",
          });
          assert.ok(
            envFl.result.inactiveCfgCandidates.some(
              (c) => canon(c.file) === coreHooksAbs && c.line === lnFlightHooksInactive && c.isTest === false,
            ),
          );
          assert.ok(
            envFl.result.inactiveCfgCandidates.some(
              (c) => canon(c.file) === coreLibAbs && c.line === lnFlightTestInactive && c.isTest === true,
            ),
          );

          // --no-tests drops only the #[cfg(test)] candidate
          const flightNT = await runC80(
            ["refs", "crates/core_lib/src/lib.rs::Sequencer::flight_append_slot", "--no-tests", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envFlNT = assertOk(flightNT, "1.1c refs flight_append_slot --no-tests", "refs");
          assert.strictEqual(envFlNT.result.provenZero, false);
          assert.ok(envFlNT.result.inactiveCfgCandidates.every((c) => c.isTest === false));
          assert.ok(
            envFlNT.result.inactiveCfgCandidates.some(
              (c) => canon(c.file) === coreHooksAbs && c.line === lnFlightHooksInactive,
            ),
          );
          assert.ok(
            !envFlNT.result.inactiveCfgCandidates.some(
              (c) => canon(c.file) === coreLibAbs && c.line === lnFlightTestInactive,
            ),
          );

          // 3. Type alias `CutEpoch` & const `MAX_CUT_WINDOW` -> surface inactive feat_plant refs in hooks.rs!
          const typeRes = await runC80(["refs", "crates/core_lib/src/lib.rs::CutEpoch", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envType = assertOk(typeRes, "1.1c refs CutEpoch", "refs");
          assertInactiveCandidatesContract(envType.result.inactiveCfgCandidates, {
            workspaceRoot: sb.ws,
            expectWindow: true,
            label: "1.1c refs CutEpoch",
          });
          assert.ok(
            envType.result.inactiveCfgCandidates.some(
              (c) => canon(c.file) === coreHooksAbs && c.line === lnCutHooksInactive,
            ),
            `expected CutEpoch inactive ref at hooks.rs:${lnCutHooksInactive}`,
          );

          const constRes = await runC80(["refs", "crates/core_lib/src/lib.rs::MAX_CUT_WINDOW", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envConst = assertOk(constRes, "1.1c refs MAX_CUT_WINDOW", "refs");
          assert.strictEqual(envConst.result.provenZero, false);
          assert.ok(
            typeof envConst.result.unverifiedReason === "string" && envConst.result.unverifiedReason.includes("feat_plant"),
          );
          assertInactiveCandidatesContract(envConst.result.inactiveCfgCandidates, {
            workspaceRoot: sb.ws,
            expectWindow: true,
            label: "1.1c refs MAX_CUT_WINDOW",
          });
          assert.ok(
            envConst.result.inactiveCfgCandidates.some(
              (c) => canon(c.file) === coreHooksAbs && c.line === lnMaxCutHooksInactive,
            ),
            `expected MAX_CUT_WINDOW inactive ref at hooks.rs:${lnMaxCutHooksInactive}`,
          );

          // 4. Const with ONLY an inactive #[cfg(test)] ref under --no-tests -> 0 candidates & provenZero: false!
          const constTestOnlyNT = await runC80(
            ["refs", "crates/core_lib/src/lib.rs::TEST_ONLY_INACTIVE_CONST", "--no-tests", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envCTONT = assertOk(constTestOnlyNT, "1.1c refs TEST_ONLY_INACTIVE_CONST --no-tests", "refs");
          assert.strictEqual((envCTONT.result.inactiveCfgCandidates || []).length, 0);
          assert.strictEqual(
            envCTONT.result.provenZero,
            false,
            "--no-tests filtering an inactive #[cfg(test)] const ref must NEVER claim provenZero: true",
          );
        },
      );

      await t.test(
        "1.1d: target function whose OWN definition is inside inactive #[cfg(feature = \"feat_plant\")] returns provenZero: false with unverifiedReason and populates inactiveCfgCandidates",
        async () => {
          // 1. plant_gated_fn has an inactive call site in plant_gated_caller.
          const res = await runC80(["callers", "crates/core_lib/src/lib.rs::plant_gated_fn", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const env = assertOk(res, "1.1d callers plant_gated_fn", "callers");
          const r = env.result;
          assert.strictEqual(
            r.provenZero,
            false,
            "target gated by inactive #[cfg(feature)] MUST set provenZero: false",
          );
          assert.ok(
            typeof r.unverifiedReason === "string" &&
              /feat_plant|inactive|cfg\(feature/i.test(r.unverifiedReason),
            `unverifiedReason must note inactive #[cfg(feature)], got ${JSON.stringify(r.unverifiedReason)}`,
          );
          assertInactiveCandidatesContract(r.inactiveCfgCandidates, {
            workspaceRoot: sb.ws,
            expectWindow: false,
            label: "1.1d plant_gated_fn",
          });
          assert.ok(
            r.inactiveCfgCandidates.some(
              (c) => canon(c.file) === coreLibAbs && c.line === lnPlantGatedCall && c.isTest === false,
            ),
            `expected inactive call site at lib.rs:${lnPlantGatedCall}, got ${JSON.stringify(r.inactiveCfgCandidates)}`,
          );
          assert.ok(
            !r.inactiveCfgCandidates.some((c) => canon(c.file) === coreLibAbs && c.line === lnPlantGatedDef),
            `declaration line lib.rs:${lnPlantGatedDef} must NOT appear as a caller candidate`,
          );

          // 2. plant_gated_uncalled_fn is inside inactive #[cfg(feature = "feat_plant")] with 0 call sites anywhere.
          const uncalledRes = await runC80(
            ["callers", "crates/core_lib/src/lib.rs::plant_gated_uncalled_fn", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envU = assertOk(uncalledRes, "1.1d callers plant_gated_uncalled_fn", "callers");
          assert.strictEqual(
            envU.result.provenZero,
            false,
            "uncalled target whose own definition is inside inactive #[cfg(feature)] MUST still set provenZero: false",
          );
          assert.ok(
            typeof envU.result.unverifiedReason === "string" &&
              /feat_plant|inactive|cfg\(feature/i.test(envU.result.unverifiedReason),
            `expected unverifiedReason naming inactive #[cfg(feature)], got ${JSON.stringify(envU.result.unverifiedReason)}`,
          );
        },
      );

      await t.test(
        "1.1e: c80 pack surfaces inactive-feature warning and provenZero: false honesty for Rust targets with inactive callers",
        async () => {
          const packJson = await runC80(["pack", "crates/core_lib/src/lib.rs::dispatch_batch", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const env = assertOk(packJson, "1.1e pack dispatch_batch --json", "pack");
          assert.ok(
            env.meta.warnings.some((w) => /feat_plant|inactive|cfg\(feature/i.test(w)),
            `c80 pack must emit inactive-feature warning in meta.warnings, got ${JSON.stringify(env.meta.warnings)}`,
          );
          assert.ok(env.result.callers, "c80 pack result must include callers section");
          assert.strictEqual(
            env.result.callers.provenZero,
            false,
            "c80 pack callers.provenZero MUST be false when inactive-feature callers exist",
          );

          const packText = await runC80(["pack", "crates/core_lib/src/lib.rs::dispatch_batch"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          assert.strictEqual(packText.status, 0, `1.1e pack text failed: ${packText.stderr}`);
          assert.ok(
            /feat_plant|inactive #\[cfg\(feature/i.test(packText.stdout),
            `c80 pack text output must surface inactive-feature warning/candidates\nstdout:\n${packText.stdout}`,
          );
        },
      );
    });
  },
);

// ===========================================================================
// SECTIONS 1.2, 2.2 (Rust), 5, 6, 7.1 (P2c-F1): Clean Rust Crate (No Inactive Features)
// ===========================================================================

test(
  "Sections 1.2, 2.2 (rs/RS), 5, 6 & 7.1 (P2c-F1) [Live rust-analyzer E2E]: zero-inactive-features provenZero control, --lang rs/RS, bare top-level symbol parity, compact sibling body span, and P2c-F1 #[cfg(test)] < vs > arms",
  { skip: !HAS_RUST && "rust-analyzer/cargo not available on PATH" },
  async (t) => {
    await withIsolatedWorkspace("rs-clean", async (sb) => {
      // Every declared feature is enabled by `default`, so inactiveFeatures is empty!
      const cargoToml = [
        "[package]",
        'name = "clean_crate"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        'default = ["always_on"]',
        "always_on = []",
        "",
      ].join("\n");

      const libRs = [
        "pub mod open_headers;",
        "pub mod seq;",
        "pub mod p2cf1;",
        "",
        "pub struct UnusedHolder {",
        "    pub unused_field: u64,",
        "}",
        "",
        "pub fn truly_unused_fn(x: u64) -> u64 {",
        "    x + 1",
        "}",
        "",
      ].join("\n");

      const openHeadersRs = [
        "pub struct LogCheck {",
        "    pub active: bool,",
        "}",
        "",
        "impl LogCheck {",
        "    pub fn holds(&self) -> bool {",
        "        self.active",
        "    }",
        "}",
        "",
        "pub fn holds(flag: bool) -> bool {",
        "    flag",
        "}",
        "",
        "pub fn call_top_level() -> bool {",
        "    holds(true)",
        "}",
        "",
        "pub fn call_method(lc: &LogCheck) -> bool {",
        "    lc.holds()",
        "}",
        "",
        "pub struct Alpha;",
        "pub struct Beta;",
        "",
        "impl Alpha {",
        "    pub fn run(&self) -> u32 {",
        "        1",
        "    }",
        "}",
        "",
        "impl Beta {",
        "    pub fn run(&self) -> u32 {",
        "        2",
        "    }",
        "}",
        "",
        "pub fn call_alpha() -> u32 {",
        "    Alpha.run()",
        "}",
        "",
      ].join("\n");

      const seqRs = [
        "pub struct WalSeq(pub u64);",
        "",
        "impl WalSeq {",
        "    #[inline] pub fn prev(&self) -> u64 { self.0.saturating_sub(1) }",
        "    pub fn span_at(&self) -> u64 { self.0 + 1 }",
        "    #[inline] pub const fn prev_multi(&self) -> u64 { self.0 }",
        "    pub fn span_at_multi(&self) -> u64 {",
        "        self.0 + 10",
        "    }",
        "    pub fn plain_prev(&self) -> u64 { self.0 }",
        "    pub fn plain_next(&self) -> u64 { self.0 + 1 }",
        "    #[inline] pub fn sibling_before_annotated(&self) -> u64 { self.0 + 20 }",
        "    /// Doc comment directly above next_after (no blank line above).",
        "    #[inline]",
        "    pub fn next_after(&self) -> u64 { self.0 + 2 }",
        "    #[cfg(any(unix, windows))]",
        "    #[inline(always)]",
        "    pub fn cfg_attr_method(&self) -> u64 { self.0 + 3 }",
        "    #[inline] pub fn compact_before(&self) -> u64 { self.0 + 4 }",
        "    #[allow(",
        "        dead_code",
        "    )]",
        "    pub fn with_multiline_attr(&self) -> u64 { self.0 + 5 }",
        "}",
        "",
      ].join("\n");

      const p2cf1Rs = [
        "pub struct ShardState {",
        "    pub seal_spare: usize,",
        "}",
        "",
        "pub fn eval_match_arms(s: &ShardState, n: usize) -> usize {",
        "    match n {",
        "        #[cfg(test)] x if x < 10 => s.seal_spare,",
        "        x if x > 20 => s.seal_spare,",
        "        _ => 0,",
        "    }",
        "}",
        "",
        "pub fn eval_multiline_match(s: &ShardState, n: usize) -> usize {",
        "    match n {",
        "        #[cfg(test)]",
        "        x if x < 5 => s.seal_spare + 1,",
        "        x if x > 50 => s.seal_spare + 2,",
        "        _ => 0,",
        "    }",
        "}",
        "",
        "pub fn eval_array_elem(s: &ShardState, n: usize) -> usize {",
        "    let flags = [",
        "        #[cfg(test)] n < 10 && s.seal_spare == 1,",
        "        n > 20 && s.seal_spare == 2,",
        "    ];",
        "    flags.len()",
        "}",
        "",
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": cargoToml,
        "src/lib.rs": libRs,
        "src/open_headers.rs": openHeadersRs,
        "src/seq.rs": seqRs,
        "src/p2cf1.rs": p2cf1Rs,
      });

      const openHeadersAbs = canon(path.join(sb.ws, "src/open_headers.rs"));
      const seqAbs = canon(path.join(sb.ws, "src/seq.rs"));
      const p2cf1Abs = canon(path.join(sb.ws, "src/p2cf1.rs"));

      // Warm once using canonical `--lang rust` so subtests run cleanly even if `--lang rs` is RED.
      const warmCanon = await runC80(["warm", "--root", sb.ws, "--lang", "rust", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assertOk(warmCanon, "clean rust warm", "warm");

      await t.test(
        "1.2: Cargo crate with NO inactive optional features emits no spurious inactiveCfgCandidates/warnings and preserves provenZero: true",
        async () => {
          const callersRes = await runC80(["callers", "src/lib.rs::truly_unused_fn", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envC = assertOk(callersRes, "1.2 callers truly_unused_fn", "callers");
          assert.strictEqual(envC.result.provenZero, true, "clean 0 callers with no inactive features must be provenZero: true");
          assert.strictEqual(envC.result.unverifiedReason, undefined);
          assert.ok(
            envC.result.inactiveCfgCandidates === undefined || envC.result.inactiveCfgCandidates.length === 0,
            `unexpected inactiveCfgCandidates: ${JSON.stringify(envC.result.inactiveCfgCandidates)}`,
          );
          assert.ok(
            !envC.meta.warnings.some((w) => /inactive|cfg\(feature/i.test(w)),
            `unexpected inactive-feature warning: ${JSON.stringify(envC.meta.warnings)}`,
          );

          const refsRes = await runC80(["refs", "src/lib.rs::UnusedHolder::unused_field", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envR = assertOk(refsRes, "1.2 refs unused_field", "refs");
          assert.strictEqual(envR.result.provenZero, true, "clean 0 refs with no inactive features must be provenZero: true");
          assert.strictEqual(envR.result.unverifiedReason, undefined);
          assert.ok(
            envR.result.inactiveCfgCandidates === undefined || envR.result.inactiveCfgCandidates.length === 0,
            `unexpected inactiveCfgCandidates: ${JSON.stringify(envR.result.inactiveCfgCandidates)}`,
          );
          assert.ok(
            !envR.meta.warnings.some((w) => /inactive|cfg\(feature/i.test(w)),
            `unexpected inactive-feature warning: ${JSON.stringify(envR.meta.warnings)}`,
          );
        },
      );

      await t.test("2.2 (Rust): short --lang aliases `rs` and `RS` work on `shape` and `warm`", async () => {
        for (const alias of ["rs", "RS"]) {
          const warmRes = await runC80(["warm", "--root", sb.ws, "--lang", alias, "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envW = assertOk(warmRes, `2.2 warm --lang ${alias}`, "warm");
          assert.ok(
            Array.isArray(envW.result.warming) &&
              envW.result.warming.some((e) => e.languageId === "rust"),
            `warm --lang ${alias} must warm rust extractor, got ${JSON.stringify(envW.result)}`,
          );

          const shapeRes = await runC80(["shape", "UnusedHolder", "--lang", alias, "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envS = assertOk(shapeRes, `2.2 shape --lang ${alias}`, "shape");
          assert.strictEqual(envS.result.languageId, "rust");
          assert.ok(
            JSON.stringify(envS.result).includes("unused_field"),
            `shape --lang ${alias} must return UnusedHolder shape`,
          );
        }
      });

      await t.test(
        "5: symbol resolution parity — bare `holds` resolves to top-level `fn holds` on body, callers, and refs; member-vs-member `Alpha::run`/`Beta::run` stays ambiguous-symbol",
        async () => {
          const topHoldsLine = lineOf(openHeadersRs, /^pub fn holds\(/);
          const methodHoldsLine = lineOf(openHeadersRs, /^\s+pub fn holds\(&self\)/);
          const callTopLine = lineOf(openHeadersRs, /holds\(true\)/);
          const callMethodLine = lineOf(openHeadersRs, /lc\.holds\(\)/);
          const alphaRunLine = lineOf(openHeadersRs, /^\s+1$/) - 1;
          const betaRunLine = lineOf(openHeadersRs, /^\s+2$/) - 1;

          // 1. body -> resolves bare `holds` to top-level fn holds
          const bodyRes = await runC80(["body", "src/open_headers.rs::holds", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envB = assertOk(bodyRes, "5 body holds", "body");
          assert.strictEqual(envB.result.startLine, topHoldsLine);
          assert.ok(envB.result.body.includes("pub fn holds(flag: bool)"));
          assert.ok(!envB.result.body.includes("&self"));

          // 2. callers -> resolves bare `holds` to top-level fn holds (NOT ambiguous-symbol!)
          const callersRes = await runC80(["callers", "src/open_headers.rs::holds", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envC = assertOk(callersRes, "5 callers holds", "callers");
          assert.strictEqual(
            envC.result.line,
            topHoldsLine,
            `callers bare holds must target top-level fn holds at L${topHoldsLine}, got L${envC.result.line}`,
          );
          const cNames = (envC.result.callers || []).map((c) => c.name);
          assert.ok(cNames.some((n) => n.includes("call_top_level")), `expected call_top_level caller, got ${JSON.stringify(cNames)}`);
          assert.ok(!cNames.some((n) => n.includes("call_method")), `must NOT include method caller call_method`);

          // 3. refs -> resolves bare `holds` to top-level fn holds
          const refsRes = await runC80(["refs", "src/open_headers.rs::holds", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envR = assertOk(refsRes, "5 refs holds", "refs");
          const refsDefLine = envR.result.line !== undefined ? envR.result.line : envR.result.defLine;
          assert.strictEqual(refsDefLine, topHoldsLine);
          const refEntries = getRefEntries(envR.result, "5 refs holds");
          assert.ok(refEntries.some((e) => canon(e.file) === openHeadersAbs && e.line === callTopLine));
          assert.ok(!refEntries.some((e) => canon(e.file) === openHeadersAbs && e.line === callMethodLine));

          // 4. Qualified `LogCheck::holds` still resolves to the impl method!
          const qualCallers = await runC80(["callers", "src/open_headers.rs::LogCheck::holds", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envQ = assertOk(qualCallers, "5 callers LogCheck::holds", "callers");
          assert.strictEqual(envQ.result.line, methodHoldsLine);
          assert.ok((envQ.result.callers || []).some((c) => c.name.includes("call_method")));

          // 5. Member-vs-member collision (`Alpha::run` vs `Beta::run`, no top-level `fn run`) STILL exits 2 ambiguous-symbol!
          for (const cmd of ["callers", "refs", "body"]) {
            const ambig = await runC80([cmd, "src/open_headers.rs::run", "--json"], {
              cwd: sb.ws,
              runtimeDir: sb.runtimeDir,
            });
            assertRefusal(ambig, `5 ambiguous ${cmd} run`, "ambiguous-symbol", cmd);
            const serialized = JSON.stringify(ambig.json.error);
            assert.ok(
              serialized.includes(String(alphaRunLine)) || serialized.includes("Alpha"),
              `${cmd} ambiguous-symbol must report Alpha::run candidate`,
            );
            assert.ok(
              serialized.includes(String(betaRunLine)) || serialized.includes("Beta"),
              `${cmd} ambiguous-symbol must report Beta::run candidate`,
            );
          }

          // Qualified `Alpha::run` resolves cleanly.
          const qualRun = await runC80(["callers", "src/open_headers.rs::Alpha::run", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          assertOk(qualRun, "5 callers Alpha::run", "callers");
        },
      );

      await t.test(
        "6: c80 body never over-captures preceding compact one-line sibling fn (including `#[inline] pub fn ...`) while still capturing doc comments, #[inline], #[cfg(...)], and multi-line attributes directly above target",
        async () => {
          const diskLines = normalizedDiskLines(seqAbs);
          const lnSpanAt = lineOf(seqRs, /pub fn span_at\(/);
          const lnSpanAtMulti = lineOf(seqRs, /pub fn span_at_multi\(/);
          const lnSpanAtMultiEnd = lineOf(seqRs, /self\.0 \+ 10/) + 1;
          const lnPlainNext = lineOf(seqRs, /pub fn plain_next\(/);
          const lnNextDoc = lineOf(seqRs, /\/\/\/ Doc comment directly above next_after/);
          const lnNextFn = lineOf(seqRs, /pub fn next_after\(/);
          const lnCfgAttr = lineOf(seqRs, /#\[cfg\(any\(unix, windows\)\)\]/);
          const lnCfgFn = lineOf(seqRs, /pub fn cfg_attr_method\(/);
          const lnMultiStart = lineOf(seqRs, /#\[allow\(/);
          const lnMultiFn = lineOf(seqRs, /pub fn with_multiline_attr\(/);

          // 1. Compact one-line sibling `span_at` immediately after `#[inline] pub fn prev(...)` (no blank line)
          const spanRes = await runC80(["body", "src/seq.rs::WalSeq::span_at", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envSpan = assertOk(spanRes, "6 body WalSeq::span_at", "body");
          assert.strictEqual(
            envSpan.result.startLine,
            lnSpanAt,
            `span_at must start at L${lnSpanAt} (not L${lnSpanAt - 1} prev!), got L${envSpan.result.startLine}\nbody:\n${envSpan.result.body}`,
          );
          assert.strictEqual(envSpan.result.endLine, lnSpanAt);
          assert.ok(!envSpan.result.body.includes("fn prev"), "span_at must NEVER capture preceding sibling `prev`");
          assert.strictEqual(envSpan.result.body, diskLines[lnSpanAt - 1]);

          // 2. Multi-line method `span_at_multi` immediately after `#[inline] pub const fn prev_multi(...)`
          const multiSpanRes = await runC80(["body", "src/seq.rs::WalSeq::span_at_multi", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envMultiSpan = assertOk(multiSpanRes, "6 body WalSeq::span_at_multi", "body");
          assert.strictEqual(envMultiSpan.result.startLine, lnSpanAtMulti);
          assert.strictEqual(envMultiSpan.result.endLine, lnSpanAtMultiEnd);
          assert.ok(!envMultiSpan.result.body.includes("prev_multi"), "span_at_multi must NEVER capture preceding sibling `prev_multi`");

          // 3. Plain compact one-line sibling `plain_next` after `plain_prev`
          const plainRes = await runC80(["body", "src/seq.rs::WalSeq::plain_next", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envPlain = assertOk(plainRes, "6 body WalSeq::plain_next", "body");
          assert.strictEqual(envPlain.result.startLine, lnPlainNext);
          assert.strictEqual(envPlain.result.endLine, lnPlainNext);
          assert.ok(!envPlain.result.body.includes("plain_prev"));

          // 4. Doc comment + #[inline] directly above `next_after` (no blank line after `#[inline] pub fn sibling_before_annotated`)
          const nextRes = await runC80(["body", "src/seq.rs::WalSeq::next_after", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envNext = assertOk(nextRes, "6 body WalSeq::next_after", "body");
          assert.strictEqual(envNext.result.startLine, lnNextDoc, "must capture doc comment & #[inline] directly above next_after (and stop before sibling_before_annotated)");
          assert.strictEqual(envNext.result.endLine, lnNextFn);
          assert.ok(!envNext.result.body.includes("sibling_before_annotated"), "must NEVER capture preceding sibling `sibling_before_annotated`");
          assert.ok(envNext.result.body.includes("/// Doc comment directly above next_after"));
          assert.ok(envNext.result.body.includes("#[inline]"));
          assert.ok(envNext.result.body.includes("pub fn next_after"));

          // 5. #[cfg(...)] + #[inline(always)] directly above `cfg_attr_method` (no blank line after `next_after`)
          const cfgRes = await runC80(["body", "src/seq.rs::WalSeq::cfg_attr_method", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envCfg = assertOk(cfgRes, "6 body WalSeq::cfg_attr_method", "body");
          assert.strictEqual(envCfg.result.startLine, lnCfgAttr, "must capture #[cfg(...)] & #[inline(always)] above cfg_attr_method");
          assert.strictEqual(envCfg.result.endLine, lnCfgFn);
          assert.ok(!envCfg.result.body.includes("fn next_after"), "must NEVER capture preceding sibling `next_after`");
          assert.ok(envCfg.result.body.includes("#[cfg(any(unix, windows))]"));
          assert.ok(envCfg.result.body.includes("#[inline(always)]"));

          // 6. Multi-line attribute directly above `with_multiline_attr` (no blank line after `#[inline] pub fn compact_before`)
          const multiRes = await runC80(["body", "src/seq.rs::WalSeq::with_multiline_attr", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envMulti = assertOk(multiRes, "6 body WalSeq::with_multiline_attr", "body");
          assert.strictEqual(envMulti.result.startLine, lnMultiStart, "must capture multi-line #[allow(...)] attribute without pulling in compact_before");
          assert.strictEqual(envMulti.result.endLine, lnMultiFn);
          assert.ok(!envMulti.result.body.includes("fn compact_before"), "must NEVER capture preceding sibling `compact_before`");
        },
      );

      await t.test(
        "7.1 [Carryover P2c-F1]: Rust #[cfg(test)] match arm & array element with `<` followed by production arm with `>` keeps production arm (isTest: false) under --no-tests",
        async () => {
          const lnTestArm1 = lineOf(p2cf1Rs, /#\[cfg\(test\)\] x if x < 10 => s\.seal_spare,/);
          const lnProdArm1 = lineOf(p2cf1Rs, /^\s+x if x > 20 => s\.seal_spare,/);
          const lnTestArm2 = lineOf(p2cf1Rs, /^\s+x if x < 5 => s\.seal_spare \+ 1,/);
          const lnProdArm2 = lineOf(p2cf1Rs, /^\s+x if x > 50 => s\.seal_spare \+ 2,/);
          const lnTestArr = lineOf(p2cf1Rs, /#\[cfg\(test\)\] n < 10 && s\.seal_spare == 1,/);
          const lnProdArr = lineOf(p2cf1Rs, /^\s+n > 20 && s\.seal_spare == 2,/);

          // 1. Without --no-tests: verify exact isTest classification on all 6 lines!
          const allRes = await runC80(["refs", "src/p2cf1.rs::ShardState::seal_spare", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const envAll = assertOk(allRes, "7.1 P2c-F1 refs all", "refs");
          const allRefs = getRefEntries(envAll.result, "7.1 P2c-F1 all");

          const byLine = new Map(
            allRefs.filter((e) => canon(e.file) === p2cf1Abs).map((e) => [e.line, e]),
          );
          for (const testLn of [lnTestArm1, lnTestArm2, lnTestArr]) {
            const entry = byLine.get(testLn);
            assert.ok(entry, `rig sanity: missing test ref at p2cf1.rs:${testLn}; refs=${JSON.stringify(allRefs)}`);
            assert.strictEqual(entry.isTest, true, `#[cfg(test)] arm at L${testLn} must be isTest: true`);
          }
          for (const prodLn of [lnProdArm1, lnProdArm2, lnProdArr]) {
            const entry = byLine.get(prodLn);
            assert.ok(entry, `rig sanity: missing prod ref at p2cf1.rs:${prodLn}; refs=${JSON.stringify(allRefs)}`);
            assert.strictEqual(
              entry.isTest,
              false,
              `P2c-F1: production arm with '>' at L${prodLn} must be isTest: false (not swallowed by preceding '<' in #[cfg(test)] arm!)`,
            );
          }

          // 2. With --no-tests: ALL 3 production arms stay, ONLY the 3 #[cfg(test)] arms are dropped!
          const ntRes = await runC80(
            ["refs", "src/p2cf1.rs::ShardState::seal_spare", "--no-tests", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir },
          );
          const envNT = assertOk(ntRes, "7.1 P2c-F1 refs --no-tests", "refs");
          const ntRefs = getRefEntries(envNT.result, "7.1 P2c-F1 --no-tests");
          const ntLines = new Set(ntRefs.filter((e) => canon(e.file) === p2cf1Abs).map((e) => e.line));

          for (const prodLn of [lnProdArm1, lnProdArm2, lnProdArr]) {
            assert.ok(
              ntLines.has(prodLn),
              `P2c-F1: --no-tests MUST keep production ref at L${prodLn}; kept=${JSON.stringify([...ntLines])}`,
            );
          }
          for (const testLn of [lnTestArm1, lnTestArm2, lnTestArr]) {
            assert.ok(
              !ntLines.has(testLn),
              `P2c-F1: --no-tests MUST drop #[cfg(test)] ref at L${testLn}; kept=${JSON.stringify([...ntLines])}`,
            );
          }
          assert.strictEqual(envNT.result.filteredTestCount, 3);
        },
      );
    });
  },
);

// ===========================================================================
// SECTIONS 2.1, 2.2 (TS/JS/invalid), 2.3, 3 & 4: TypeScript/JS CLI Ergonomics,
// --root Parity, --budget 0, Batched callers/refs, & pack --no-tests --no-callers
// ===========================================================================

test("Sections 2.1, 2.2 (ts/TS/js/JS/invalid), 2.3, 3 & 4 [Live TS/JS E2E]: --root on shape/verify, short --lang aliases, shape --budget 0, batched callers/refs, and pack --no-tests --no-callers", async (t) => {
  await withIsolatedWorkspace("ts-p1", async (sb) => {
    const externalCwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c88p1-extcwd-")));
    sb.extraDirs.push(externalCwd);

    const tsconfig = JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    );

    const modelTs = [
      "export interface OrderConfig {",
      "  timeoutMs: number;",
      "  retries: number;",
      "  label: string;",
      "}",
      "",
      "export interface ExtraPayload {",
      "  alphaTag: string;",
      "  betaTag: string;",
      "  gammaTag: string;",
      "  deltaTag: string;",
      "  epsilonTag: string;",
      "}",
      "",
      "export interface WideEnvelope {",
      "  config: OrderConfig;",
      "  payload: ExtraPayload;",
      "  field01: string;",
      "  field02: string;",
      "  field03: string;",
      "  field04: string;",
      "  field05: string;",
      "  field06: string;",
      "  field07: string;",
      "  field08: string;",
      "  field09: string;",
      "  field10: string;",
      "  field11: string;",
      "  field12: string;",
      "  field13: string;",
      "  field14: string;",
      "  field15: string;",
      "  field16: string;",
      "}",
      "",
      "export function alpha(cfg: OrderConfig): number {",
      "  return cfg.timeoutMs + cfg.retries;",
      "}",
      "",
      "export function beta(cfg: OrderConfig): string {",
      "  return `${cfg.label}:${cfg.retries}`;",
      "}",
      "",
    ].join("\n");

    const consumersTs = [
      'import { alpha, beta, OrderConfig } from "./model";',
      "",
      "export function runProd(cfg: OrderConfig): string {",
      "  const n = alpha(cfg);",
      "  const b = beta(cfg);",
      "  return `${n}:${b}:${cfg.timeoutMs}`;",
      "}",
      "",
    ].join("\n");

    const consumersTestTs = [
      'import { alpha, OrderConfig } from "./model";',
      "",
      "export function testAlpha(): number {",
      '  const cfg: OrderConfig = { timeoutMs: 50, retries: 2, label: "t" };',
      "  return alpha(cfg) + cfg.retries;",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": tsconfig,
      "src/model.ts": modelTs,
      "src/consumers.ts": consumersTs,
      "src/consumers.test.ts": consumersTestTs,
    });
    linkTypeScript(sb.ws);

    const modelAbs = canon(path.join(sb.ws, "src/model.ts"));
    const consumersAbs = canon(path.join(sb.ws, "src/consumers.ts"));
    const consumersTestAbs = canon(path.join(sb.ws, "src/consumers.test.ts"));

    await t.test(
      "2.1a: --root <dir> and --root=<dir> work on `c80 shape` from an external cwd; missing --root refuses exit 2 usage",
      async () => {
        // shape --root <dir>
        const shapeSpaced = await runC80(
          ["shape", "OrderConfig", "--lang", "typescript", "--root", sb.ws, "--json"],
          { cwd: externalCwd, runtimeDir: sb.runtimeDir },
        );
        recordDaemonPidSync(sb.ws, sb.runtimeDir);
        const envSS = assertOk(shapeSpaced, "2.1a shape --root <dir>", "shape");
        assert.strictEqual(canon(envSS.meta.workspaceRoot), canon(sb.ws));
        assert.ok(JSON.stringify(envSS.result).includes("timeoutMs"));

        // shape --root=<dir>
        const shapeEq = await runC80(
          ["shape", "OrderConfig", "--lang=typescript", `--root=${sb.ws}`, "--json"],
          { cwd: externalCwd, runtimeDir: sb.runtimeDir },
        );
        const envSE = assertOk(shapeEq, "2.1a shape --root=<dir>", "shape");
        assert.strictEqual(canon(envSE.meta.workspaceRoot), canon(sb.ws));
        assert.ok(JSON.stringify(envSE.result).includes("retries"));

        for (const row of [
          { label: "shape --root missing", cmd: "shape", args: ["shape", "OrderConfig", "--root", "--json"] },
          { label: "shape --root= empty", cmd: "shape", args: ["shape", "OrderConfig", "--root=", "--json"] },
        ]) {
          const res = await runC80(row.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
          assertRefusal(res, row.label, "usage", row.cmd);
        }
      },
    );

    await t.test(
      "2.1b: --root <dir> and --root=<dir> work on `c80 verify` from an external cwd; missing --root refuses exit 2 usage",
      async () => {
        // verify --root <dir>
        const verifySpaced = await runC80(["verify", "src/model.ts", "--root", sb.ws, "--json"], {
          cwd: externalCwd,
          runtimeDir: sb.runtimeDir,
        });
        const envVS = assertOk(verifySpaced, "2.1b verify --root <dir>", "verify");
        assert.strictEqual(canon(envVS.meta.workspaceRoot), canon(sb.ws));
        assert.strictEqual(envVS.result.verdict, "clean");
        assert.strictEqual(canon(envVS.result.file), modelAbs);

        // verify --root=<dir>
        const verifyEq = await runC80(["verify", "src/model.ts", `--root=${sb.ws}`, "--json"], {
          cwd: externalCwd,
          runtimeDir: sb.runtimeDir,
        });
        const envVE = assertOk(verifyEq, "2.1b verify --root=<dir>", "verify");
        assert.strictEqual(canon(envVE.meta.workspaceRoot), canon(sb.ws));
        assert.strictEqual(envVE.result.verdict, "clean");
        assert.strictEqual(canon(envVE.result.file), modelAbs);

        for (const row of [
          { label: "verify --root missing", cmd: "verify", args: ["verify", "src/model.ts", "--root", "--json"] },
          { label: "verify --root= empty", cmd: "verify", args: ["verify", "src/model.ts", "--root=", "--json"] },
        ]) {
          const res = await runC80(row.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
          assertRefusal(res, row.label, "usage", row.cmd);
        }
      },
    );

    await t.test("2.2 (TS): short --lang aliases `ts` and `TS` work on shape & warm", async () => {
      for (const alias of ["ts", "TS"]) {
        const wRes = await runC80(["warm", "--root", sb.ws, "--lang", alias, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        recordDaemonPidSync(sb.ws, sb.runtimeDir);
        const envW = assertOk(wRes, `2.2 warm --lang ${alias}`, "warm");
        assert.ok(
          Array.isArray(envW.result.warming) &&
            envW.result.warming.some((e) => e.languageId === "typescript"),
          `warm --lang ${alias} must warm typescript extractor, got ${JSON.stringify(envW.result)}`,
        );

        const sRes = await runC80(["shape", "OrderConfig", "--lang", alias, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const envS = assertOk(sRes, `2.2 shape --lang ${alias}`, "shape");
        assert.strictEqual(envS.result.languageId, "typescript");
        assert.ok(JSON.stringify(envS.result).includes("timeoutMs"));
      }
    });

    await t.test("2.2 (invalid --lang): invalid `--lang bogus` exits 2 with error.code === \"usage\" on both shape and warm", async () => {
      for (const row of [
        { label: "shape --lang bogus", cmd: "shape", args: ["shape", "OrderConfig", "--lang", "bogus", "--json"] },
        { label: "shape --lang=bogus", cmd: "shape", args: ["shape", "OrderConfig", "--lang=bogus", "--json"] },
        { label: "warm --lang bogus", cmd: "warm", args: ["warm", "--root", sb.ws, "--lang", "bogus", "--json"] },
        { label: "warm --lang=", cmd: "warm", args: ["warm", "--root", sb.ws, "--lang=", "--json"] },
      ]) {
        const bad = await runC80(row.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
        assertRefusal(bad, row.label, "usage", row.cmd);
      }
    });

    await t.test("2.3: `c80 shape --budget 0` succeeds (unlimited) while negative/non-integer budgets exit 2 usage", async () => {
      // Control: tight --budget 40 truncates WideEnvelope
      const tight = await runC80(
        ["shape", "WideEnvelope", "--lang", "typescript", "--budget", "40", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const envTight = assertOk(tight, "2.3 shape --budget 40", "shape");
      const tightJson = JSON.stringify(envTight.result);

      // Unlimited: --budget 0 succeeds and emits full shape including transitive types & field16
      const unlim = await runC80(
        ["shape", "WideEnvelope", "--lang", "typescript", "--budget", "0", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const envUnlim = assertOk(unlim, "2.3 shape --budget 0", "shape");
      const unlimJson = JSON.stringify(envUnlim.result);
      assert.ok(unlimJson.includes("field16"), "shape --budget 0 must include full WideEnvelope fields");
      assert.ok(unlimJson.includes("epsilonTag"), "shape --budget 0 must include transitive ExtraPayload fields");
      assert.ok(
        unlimJson.length >= tightJson.length,
        `shape --budget 0 (${unlimJson.length} B) should not emit less than tight --budget 40 (${tightJson.length} B)`,
      );

      // Text mode with --budget 0 also exits 0
      const unlimText = await runC80(["shape", "WideEnvelope", "--lang", "typescript", "--budget", "0"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(unlimText.status, 0, `shape --budget 0 text failed: ${unlimText.stderr}`);
      assert.ok(unlimText.stdout.includes("field16"));

      // Invalid --budget values STILL refuse exit 2 (`usage`)
      for (const badVal of ["-1", "abc", "1.5"]) {
        const res = await runC80(
          ["shape", "OrderConfig", "--lang", "typescript", "--budget", badVal, "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assertRefusal(res, `2.3 shape --budget ${badVal}`, "usage", "shape");
      }
      const missingBudget = await runC80(
        ["shape", "OrderConfig", "--lang", "typescript", "--budget", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assertRefusal(missingBudget, "2.3 shape --budget missing", "usage", "shape");
    });

    await t.test(
      "3.1: batched `c80 callers <t1> <t2> ...` preserves single-target envelope, batches 2+ targets with { batch: true, results } & `---` text separator, exits 0 on partial failure, and exits 2 when all fail",
      async () => {
        // 1. Single target preserves existing single-object CallersResult envelope (no batch: true)
        const single = await runC80(["callers", "src/model.ts::alpha", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const envS = assertOk(single, "3.1 single callers", "callers");
        assert.strictEqual(envS.result.batch, undefined, "single-target callers must NOT set batch: true");
        assert.strictEqual(envS.result.symbol, "alpha");
        assert.strictEqual(canon(envS.result.file), modelAbs);
        assert.ok(Number.isInteger(envS.result.line) && envS.result.line >= 1);
        assert.ok(Array.isArray(envS.result.callers));

        // 2. Two valid targets -> { batch: true, results: [...] } in JSON, `---` in text
        const batchJson = await runC80(
          ["callers", "src/model.ts::alpha", "src/model.ts::beta", "--no-tests", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const envB = assertOk(batchJson, "3.1 batched callers --json", "callers");
        assert.strictEqual(envB.result.batch, true);
        assert.ok(Array.isArray(envB.result.results) && envB.result.results.length === 2);

        const [item0, item1] = envB.result.results;
        assert.strictEqual(item0.target, "src/model.ts::alpha");
        assert.strictEqual(item0.ok, true);
        assert.strictEqual(item0.error, undefined);
        assert.ok(item0.result.callers.some((c) => c.name === "runProd"));
        assert.ok(item0.result.callers.every((c) => c.isTest === false), "--no-tests must apply to batched callers");

        assert.strictEqual(item1.target, "src/model.ts::beta");
        assert.strictEqual(item1.ok, true);
        assert.strictEqual(item1.error, undefined);
        assert.ok(item1.result.callers.some((c) => c.name === "runProd"));

        const batchText = await runC80(["callers", "src/model.ts::alpha", "src/model.ts::beta"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(batchText.status, 0, `3.1 batched callers text failed: ${batchText.stderr}`);
        assert.ok(/\r?\n---\r?\n/.test(batchText.stdout), `batched callers text must separate sections with ---\nstdout:\n${batchText.stdout}`);
        assert.ok(batchText.stdout.includes("alpha") && batchText.stdout.includes("beta"));

        // 3. Partial failure (1 valid + 1 not-found) -> exit 0!
        const partial = await runC80(
          ["callers", "src/model.ts::alpha", "src/model.ts::noSuchFn", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const envP = assertOk(partial, "3.1 batched callers partial failure", "callers");
        assert.strictEqual(envP.result.batch, true);
        assert.strictEqual(envP.result.results.length, 2);
        assert.strictEqual(envP.result.results[0].target, "src/model.ts::alpha");
        assert.strictEqual(envP.result.results[0].ok, true);
        assert.ok(envP.result.results[0].result);
        assert.strictEqual(envP.result.results[1].target, "src/model.ts::noSuchFn");
        assert.strictEqual(envP.result.results[1].ok, false);
        assert.strictEqual(envP.result.results[1].result, undefined);
        assert.strictEqual(envP.result.results[1].error.code, "not-found");

        const partialText = await runC80(["callers", "src/model.ts::alpha", "src/model.ts::noSuchFn"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(partialText.status, 0, "partial-failure batched callers text must exit 0");
        assert.ok(/\r?\n---\r?\n/.test(partialText.stdout));

        // 4. Every target fails -> exit 2!
        const allFail = await runC80(
          ["callers", "src/model.ts::missingOne", "src/model.ts::missingTwo", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assert.strictEqual(allFail.status, 2, `all-fail batched callers must exit 2, got ${allFail.status}`);
        assertValidEnvelope(allFail, "3.1 batched callers all-fail", "callers");
        assert.strictEqual(allFail.json.ok, false);
        assert.strictEqual(allFail.json.result.batch, true);
        assert.strictEqual(allFail.json.result.results.length, 2);
        assert.strictEqual(allFail.json.result.results[0].ok, false);
        assert.strictEqual(allFail.json.result.results[0].error.code, "not-found");
        assert.strictEqual(allFail.json.result.results[1].ok, false);
        assert.strictEqual(allFail.json.result.results[1].error.code, "not-found");
      },
    );

    await t.test(
      "3.2: batched `c80 refs <t1> <t2> ...` preserves single-target envelope, batches 2+ targets with { batch: true, results } & `---` text separator, exits 0 on partial failure, and exits 2 when all fail",
      async () => {
        // 1. Single target preserves single-object JSON envelope (no batch: true)
        const single = await runC80(["refs", "src/model.ts::OrderConfig::timeoutMs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const envS = assertOk(single, "3.2 single refs", "refs");
        assert.strictEqual(envS.result.batch, undefined, "single-target refs must NOT set batch: true");
        assert.strictEqual(typeof envS.result.symbol, "string");

        // 2. Two valid targets -> { batch: true, results: [...] } in JSON, `---` in text
        const batchJson = await runC80(
          [
            "refs",
            "src/model.ts::OrderConfig::timeoutMs",
            "src/model.ts::OrderConfig::retries",
            "--no-tests",
            "--json",
          ],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const envB = assertOk(batchJson, "3.2 batched refs --json", "refs");
        assert.strictEqual(envB.result.batch, true);
        assert.ok(Array.isArray(envB.result.results) && envB.result.results.length === 2);

        const [r0, r1] = envB.result.results;
        assert.strictEqual(r0.target, "src/model.ts::OrderConfig::timeoutMs");
        assert.strictEqual(r0.ok, true);
        assert.strictEqual(r0.error, undefined);
        const r0Entries = getRefEntries(r0.result, "3.2 batch refs[0]");
        assert.ok(r0Entries.some((e) => canon(e.file) === consumersAbs));
        assert.ok(!r0Entries.some((e) => canon(e.file) === consumersTestAbs), "--no-tests must apply to batched refs[0]");

        assert.strictEqual(r1.target, "src/model.ts::OrderConfig::retries");
        assert.strictEqual(r1.ok, true);
        assert.strictEqual(r1.error, undefined);
        const r1Entries = getRefEntries(r1.result, "3.2 batch refs[1]");
        assert.ok(r1Entries.some((e) => canon(e.file) === modelAbs));
        assert.ok(!r1Entries.some((e) => canon(e.file) === consumersTestAbs), "--no-tests must apply to batched refs[1]");

        const batchText = await runC80(
          ["refs", "src/model.ts::OrderConfig::timeoutMs", "src/model.ts::OrderConfig::retries"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assert.strictEqual(batchText.status, 0, `3.2 batched refs text failed: ${batchText.stderr}`);
        assert.ok(/\r?\n---\r?\n/.test(batchText.stdout), `batched refs text must separate sections with ---\nstdout:\n${batchText.stdout}`);
        assert.ok(batchText.stdout.includes("timeoutMs") && batchText.stdout.includes("retries"));

        // 3. Partial failure -> exit 0!
        const partial = await runC80(
          ["refs", "src/model.ts::OrderConfig::timeoutMs", "src/model.ts::OrderConfig::missingField", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const envP = assertOk(partial, "3.2 batched refs partial failure", "refs");
        assert.strictEqual(envP.result.batch, true);
        assert.strictEqual(envP.result.results.length, 2);
        assert.strictEqual(envP.result.results[0].ok, true);
        assert.strictEqual(envP.result.results[1].target, "src/model.ts::OrderConfig::missingField");
        assert.strictEqual(envP.result.results[1].ok, false);
        assert.strictEqual(envP.result.results[1].result, undefined);
        assert.strictEqual(envP.result.results[1].error.code, "not-found");

        // 4. Every target fails -> exit 2!
        const allFail = await runC80(
          ["refs", "src/model.ts::OrderConfig::nopeA", "src/model.ts::OrderConfig::nopeB", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assert.strictEqual(allFail.status, 2, `all-fail batched refs must exit 2, got ${allFail.status}`);
        assertValidEnvelope(allFail, "3.2 batched refs all-fail", "refs");
        assert.strictEqual(allFail.json.ok, false);
        assert.strictEqual(allFail.json.result.batch, true);
        assert.strictEqual(allFail.json.result.results.length, 2);
        assert.strictEqual(allFail.json.result.results[0].ok, false);
        assert.strictEqual(allFail.json.result.results[0].error.code, "not-found");
        assert.strictEqual(allFail.json.result.results[1].ok, false);
        assert.strictEqual(allFail.json.result.results[1].error.code, "not-found");
      },
    );

    await t.test(
      "4: `c80 pack --no-tests --no-callers` exits 0, ignores --no-tests, omits callers, and appends a clear warning to meta.warnings[]; --usages --no-callers still exits 2",
      async () => {
        const res = await runC80(
          ["pack", "src/model.ts::alpha", "--no-tests", "--no-callers", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const env = assertOk(res, "4 pack --no-tests --no-callers --json", "pack");
        assert.strictEqual(env.result.callers, undefined, "pack --no-callers must omit callers");
        assert.ok(env.result.body && env.result.body.body.includes("export function alpha"), "pack body must be present");
        assert.ok(
          env.meta.warnings.some((w) => w.includes("--no-tests") && w.includes("--no-callers")),
          `meta.warnings must note --no-tests ignored because --no-callers is set; got ${JSON.stringify(env.meta.warnings)}`,
        );

        const textRes = await runC80(["pack", "src/model.ts::alpha", "--no-tests", "--no-callers"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(textRes.status, 0, `4 pack text failed: ${textRes.stderr}`);
        assert.ok(textRes.stdout.includes("=== body ==="));
        assert.ok(!textRes.stdout.includes("=== callers ==="), "pack --no-callers text must omit === callers ===");

        // Control: --usages --no-callers is STILL refused with exit 2 usage.
        const usagesNoCallers = await runC80(
          ["pack", "src/model.ts::alpha", "--usages", "--no-callers", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assertRefusal(usagesNoCallers, "4 pack --usages --no-callers", "usage", "pack");
      },
    );
  });
});

// ===========================================================================
// SECTION 2.2 (JavaScript `js`/`JS`) & SECTION 2.2 (Python `py`/`PY`)
// ===========================================================================

test("Section 2.2 (JavaScript): short --lang aliases `js` and `JS` work on `shape` and `warm`", async () => {
  await withIsolatedWorkspace("js-lang", async (sb) => {
    writeFiles(sb.ws, {
      "jsconfig.json": JSON.stringify({ compilerOptions: { checkJs: true }, include: ["src/**/*.js"] }, null, 2),
      "src/opts.js": [
        "export class JsOpts {",
        "  /** @type {number} */",
        "  limit = 10;",
        "  /** @type {string} */",
        '  mode = "fast";',
        "}",
        "",
      ].join("\n"),
    });
    linkTypeScript(sb.ws);

    for (const alias of ["js", "JS"]) {
      const wRes = await runC80(["warm", "--root", sb.ws, "--lang", alias, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assertOk(wRes, `2.2 warm --lang ${alias}`, "warm");

      const sRes = await runC80(["shape", "JsOpts", "--lang", alias, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const envS = assertOk(sRes, `2.2 shape --lang ${alias}`, "shape");
      assert.strictEqual(envS.result.languageId, "javascript");
      assert.ok(JSON.stringify(envS.result).includes("limit"), `shape --lang ${alias} must return JsOpts`);
    }
  });
});

const HAS_PYRIGHT = hasBinary("pyright-langserver");

test(
  "Section 2.2 (Python): short --lang aliases `py` and `PY` work on `shape` and `warm`",
  { skip: !HAS_PYRIGHT && "pyright-langserver not available on PATH" },
  async () => {
    await withIsolatedWorkspace("py-lang", async (sb) => {
      writeFiles(sb.ws, {
        "pyproject.toml": '[project]\nname = "demo"\nversion = "0.1.0"\n',
        "models.py": [
          "from dataclasses import dataclass",
          "",
          "@dataclass",
          "class WorkerSpec:",
          "    max_jobs: int",
          "    queue_name: str",
          "",
        ].join("\n"),
      });

      for (const alias of ["py", "PY"]) {
        const wRes = await runC80(["warm", "--root", sb.ws, "--lang", alias, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        recordDaemonPidSync(sb.ws, sb.runtimeDir);
        const envW = assertOk(wRes, `2.2 warm --lang ${alias}`, "warm");
        assert.ok(
          Array.isArray(envW.result.warming) &&
            envW.result.warming.some((e) => e.languageId === "python"),
          `warm --lang ${alias} must warm python extractor, got ${JSON.stringify(envW.result)}`,
        );

        const sRes = await runC80(["shape", "WorkerSpec", "--lang", alias, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const envS = assertOk(sRes, `2.2 shape --lang ${alias}`, "shape");
        assert.strictEqual(envS.result.languageId, "python");
        assert.ok(JSON.stringify(envS.result).includes("max_jobs"), `shape --lang ${alias} must return WorkerSpec`);
      }
    });
  },
);

// ===========================================================================
// SECTIONS 2.2 (C# `cs`/`CS`) & 7.2 (Carryover P2c-F2): Fake Roslyn Stdio E2E
// ===========================================================================

function writeFakeRoslynScript(scriptPath, config) {
  const cfgJson = JSON.stringify(config);
  const src = `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const { fileURLToPath } = require("node:url");

const cfg = ${cfgJson};
const record = (ev) => {
  if (!cfg.tracePath) return;
  try { fs.appendFileSync(cfg.tracePath, JSON.stringify({ t: Date.now(), pid: process.pid, ...ev }) + "\\n"); } catch {}
};
record({ event: "spawn", argv: process.argv.slice(2), cwd: process.cwd() });

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}

function readIdentAt(uri, pos) {
  if (!uri || !uri.startsWith("file://") || !pos) return "";
  try {
    const text = fs.readFileSync(fileURLToPath(uri), "utf8").replace(/^\\uFEFF/, "").replace(/\\r\\n/g, "\\n");
    const line = text.split("\\n")[pos.line] || "";
    const ch = pos.character;
    if (typeof ch !== "number" || ch < 0 || ch >= line.length) return "";
    const isWord = (c) => /[A-Za-z0-9_]/.test(c || "");
    if (!isWord(line[ch])) return "";
    let s = ch;
    let e = ch;
    while (s > 0 && isWord(line[s - 1])) s -= 1;
    while (e < line.length && isWord(line[e])) e += 1;
    return line.slice(s, e);
  } catch {
    return "";
  }
}

function handle(msg) {
  if (msg.method) record({ event: "rpc", method: msg.method, id: msg.id });
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "solution/open" || msg.method === "project/open") {
    send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    return;
  }
  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") process.exit(0);
  if (msg.id === undefined) return;

  if (msg.method === "workspace/symbol") {
    const q = (msg.params && msg.params.query) || "";
    const list = (cfg.workspaceSymbols || []).filter((s) => !q || s.name.includes(q));
    send({ jsonrpc: "2.0", id: msg.id, result: list });
    return;
  }
  if (msg.method === "textDocument/documentSymbol") {
    const uri = msg.params?.textDocument?.uri || "";
    send({ jsonrpc: "2.0", id: msg.id, result: (cfg.documentSymbolsByUri || {})[uri] || [] });
    return;
  }
  if (msg.method === "textDocument/hover") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { contents: { kind: "markdown", value: "\`\`\`csharp\\npublic sealed class Demo.Order\\n\`\`\`" } },
    });
    return;
  }
  if (msg.method === "textDocument/references") {
    const uri = msg.params?.textDocument?.uri || "";
    const pos = msg.params?.position || { line: -1, character: -1 };
    const ident = readIdentAt(uri, pos);
    record({ event: "references-check", uri, pos, ident });
    const refs = (cfg.referencesByIdent && ident && cfg.referencesByIdent[ident]) || [];
    send({ jsonrpc: "2.0", id: msg.id, result: refs });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: [] });
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const header = buf.subarray(0, sep).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    handle(msg);
  }
});
process.stdin.resume();
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
  return scriptPath;
}

test("Sections 2.2 (cs/CS) & 7.2 (Carryover P2c-F2) [Unconditional C# Fake Roslyn E2E]: short --lang cs/CS on warm & shape, and C# 11 switch list-pattern arms [Fact]/[Test] NOT misclassified as tests while real [Fact]/[Test] methods ARE isTest: true", async (t) => {
  await withIsolatedWorkspace("cs-p1", async (sb) => {
    const binDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c88p1-fcs-")));
    sb.extraDirs.push(binDir);
    const tracePath = path.join(binDir, "roslyn.jsonl");
    sb.traceFiles.push(tracePath);

    const csproj = [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup>",
      "    <TargetFramework>net8.0</TargetFramework>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n");

    const orderCs = [
      "namespace Demo;",
      "",
      "public sealed class Order",
      "{",
      "    public decimal Total { get; set; }",
      "}",
      "",
    ].join("\n");

    // Production file name (NOT *Tests.cs) so isTest relies strictly on C# attribute span logic!
    const pricingCs = [
      "namespace Demo;",
      "",
      "public static class Pricing",
      "{",
      "    private const int Fact = 1;",
      "    private const int Test = 2;",
      "",
      "    public static decimal ComputeFee(int[] tags, Order order)",
      "    {",
      "        return tags switch",
      "        {",
      "            [Fact] when order.Total > 0 => order.Total,",
      "            [Test] or [Fact] => order.Total * 2m,",
      "            [Fact] and [> 0] => order.Total * 3m,",
      "            _ => order.Total * 0.5m,",
      "        };",
      "    }",
      "",
      "    private static void Consume(decimal v) { _ = v; }",
      "",
      "    [Fact] public void MyTest() => Consume(new Order { Total = 5m }.Total);",
      "",
      "    [Fact]",
      "    public void MyMultiLineExprTest() =>",
      "        Consume(new Order { Total = 6m }.Total);",
      "",
      "    [Test]",
      "    public void MyBlockTest()",
      "    {",
      "        Consume(new Order { Total = 7m }.Total);",
      "    }",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Demo.csproj": csproj,
      "obj/project.assets.json": JSON.stringify({ version: 3, targets: {}, libraries: {} }),
      "Order.cs": orderCs,
      "Pricing.cs": pricingCs,
    });

    const orderAbs = canon(path.join(sb.ws, "Order.cs"));
    const pricingAbs = canon(path.join(sb.ws, "Pricing.cs"));
    const orderUri = pathToFileURL(orderAbs).href;
    const pricingUri = pathToFileURL(pricingAbs).href;

    const lnArmWhen = lineOf(pricingCs, /\[Fact\] when order\.Total > 0 => order\.Total,/);
    const lnArmOr = lineOf(pricingCs, /\[Test\] or \[Fact\] => order\.Total \* 2m,/);
    const lnArmAnd = lineOf(pricingCs, /\[Fact\] and \[> 0\] => order\.Total \* 3m,/);
    const lnArmDefault = lineOf(pricingCs, /_ => order\.Total \* 0\.5m,/);
    const lnRealExprTest = lineOf(pricingCs, /\[Fact\] public void MyTest\(\) =>/);
    const lnRealMultiExprTest = lineOf(pricingCs, /Consume\(new Order \{ Total = 6m \}\.Total\);/);
    const lnRealBlockTest = lineOf(pricingCs, /Consume\(new Order \{ Total = 7m \}\.Total\);/);

    const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });

    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      tracePath,
      workspaceSymbols: [
        {
          name: "Order",
          kind: 5,
          location: {
            uri: orderUri,
            range: tokenRange(orderCs, /^public sealed class Order\b/, "Order"),
          },
        },
      ],
      documentSymbolsByUri: {
        [orderUri]: [
          {
            name: "Demo",
            kind: 3,
            range: mkR(0, 0, 5, 1),
            selectionRange: tokenRange(orderCs, /^namespace Demo;/, "Demo"),
            children: [
              {
                name: "Order",
                kind: 5,
                range: mkR(2, 0, 5, 1),
                selectionRange: tokenRange(orderCs, /^public sealed class Order\b/, "Order"),
                children: [
                  {
                    name: "Total : decimal",
                    kind: 7,
                    range: mkR(4, 4, 4, 38),
                    selectionRange: tokenRange(orderCs, /public decimal Total/, "Total"),
                    children: [],
                  },
                ],
              },
            ],
          },
        ],
      },
      referencesByIdent: {
        Total: [
          // Declaration site (excluded by c80 refs)
          { uri: orderUri, range: tokenRange(orderCs, /public decimal Total/, "Total") },
          // Production C# 11 switch expression arms (MUST all be isTest: false!)
          { uri: pricingUri, range: tokenRange(pricingCs, /\[Fact\] when order\.Total > 0 => order\.Total,/, "Total", 1) },
          { uri: pricingUri, range: tokenRange(pricingCs, /\[Test\] or \[Fact\] => order\.Total \* 2m,/, "Total") },
          { uri: pricingUri, range: tokenRange(pricingCs, /\[Fact\] and \[> 0\] => order\.Total \* 3m,/, "Total") },
          { uri: pricingUri, range: tokenRange(pricingCs, /_ => order\.Total \* 0\.5m,/, "Total") },
          // Real [Fact] and [Test] methods (MUST all be isTest: true!)
          { uri: pricingUri, range: tokenRange(pricingCs, /\[Fact\] public void MyTest\(\) =>/, "Total", 1) },
          { uri: pricingUri, range: tokenRange(pricingCs, /Consume\(new Order \{ Total = 6m \}\.Total\);/, "Total", 1) },
          { uri: pricingUri, range: tokenRange(pricingCs, /Consume\(new Order \{ Total = 7m \}\.Total\);/, "Total", 1) },
        ],
      },
    });

    const envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
    sb.envExtra = envExtra;

    // Control: canonical `--lang csharp` warms cleanly on fake Roslyn.
    const warmControl = await runC80(["warm", "--root", sb.ws, "--lang", "csharp", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir, envExtra);
    assertOk(warmControl, "control warm --lang csharp", "warm");

    await t.test("2.2 (C#): short --lang aliases `cs` and `CS` work on `warm` and `shape`", async () => {
      for (const alias of ["cs", "CS"]) {
        const wRes = await runC80(["warm", "--root", sb.ws, "--lang", alias, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra,
        });
        const envW = assertOk(wRes, `2.2 warm --lang ${alias}`, "warm");
        assert.ok(
          Array.isArray(envW.result.warming) &&
            envW.result.warming.some((e) => e.languageId === "csharp"),
          `warm --lang ${alias} must warm csharp extractor, got ${JSON.stringify(envW.result)}`,
        );

        const sRes = await runC80(["shape", "Order", "--lang", alias, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra,
        });
        const envS = assertOk(sRes, `2.2 shape --lang ${alias}`, "shape");
        assert.strictEqual(envS.result.languageId, "csharp");
        assert.ok(JSON.stringify(envS.result).includes("Total"), `shape --lang ${alias} must return Order shape`);
      }
    });

    await t.test(
      "7.2 [Carryover P2c-F2]: C# 11 switch list-pattern arms (`[Fact] when ... =>`, `[Test] or [Fact] =>`, `[Fact] and [> 0] =>`, `_ =>`) are NOT misclassified as tests while real `[Fact]`/`[Test]` methods ARE isTest: true",
      async () => {
        // 1. Without --no-tests: assert exact isTest flag on every line!
        const allRes = await runC80(["refs", "Order.cs::Order::Total", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra,
        });
        const envAll = assertOk(allRes, "7.2 P2c-F2 refs all", "refs");
        const allRefs = getRefEntries(envAll.result, "7.2 P2c-F2 all");
        const byLine = new Map(
          allRefs.filter((e) => canon(e.file) === pricingAbs).map((e) => [e.line, e]),
        );

        for (const prodLn of [lnArmWhen, lnArmOr, lnArmAnd, lnArmDefault]) {
          const entry = byLine.get(prodLn);
          assert.ok(entry, `rig sanity: missing production switch arm ref at Pricing.cs:${prodLn}`);
          assert.strictEqual(
            entry.isTest,
            false,
            `P2c-F2: C# 11 switch expression arm at Pricing.cs:${prodLn} MUST be isTest: false`,
          );
        }
        for (const testLn of [lnRealExprTest, lnRealMultiExprTest, lnRealBlockTest]) {
          const entry = byLine.get(testLn);
          assert.ok(entry, `rig sanity: missing test method ref at Pricing.cs:${testLn}`);
          assert.strictEqual(
            entry.isTest,
            true,
            `P2c-F2: real [Fact]/[Test] method at Pricing.cs:${testLn} MUST be isTest: true`,
          );
        }

        // 2. With --no-tests: ALL 4 production switch arms stay; ONLY the 3 real test methods are dropped!
        const ntRes = await runC80(["refs", "Order.cs::Order::Total", "--no-tests", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra,
        });
        const envNT = assertOk(ntRes, "7.2 P2c-F2 refs --no-tests", "refs");
        const ntRefs = getRefEntries(envNT.result, "7.2 P2c-F2 --no-tests");
        const ntLines = new Set(ntRefs.filter((e) => canon(e.file) === pricingAbs).map((e) => e.line));

        for (const prodLn of [lnArmWhen, lnArmOr, lnArmAnd, lnArmDefault]) {
          assert.ok(
            ntLines.has(prodLn),
            `P2c-F2: --no-tests MUST keep production switch arm at Pricing.cs:${prodLn}; kept=${JSON.stringify([...ntLines])}`,
          );
        }
        for (const testLn of [lnRealExprTest, lnRealMultiExprTest, lnRealBlockTest]) {
          assert.ok(
            !ntLines.has(testLn),
            `P2c-F2: --no-tests MUST drop real test method at Pricing.cs:${testLn}; kept=${JSON.stringify([...ntLines])}`,
          );
        }
        assert.strictEqual(envNT.result.totalWorkspaceRefs, 4);
        assert.strictEqual(envNT.result.filteredTestCount, 3);
      },
    );
  });
});
