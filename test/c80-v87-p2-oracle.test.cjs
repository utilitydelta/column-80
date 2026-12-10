"use strict";

// Blind Oracle contract tests for session-v87 Phase 2 (`c80 refs` — Workspace
// Symbol & Field References across Rust, Go, TypeScript, Python, and C# Roslyn):
//
//   1. Public stats registration & zero-daemon CLI usage validation:
//      - `RECORDED_COMMANDS` in `src/cli/statsCore.ts` includes `"refs"`.
//      - `c80 --help` and `c80 refs --help` exit 0 and advertise `refs`.
//      - Missing `<target>`, bad target syntax, extra positional args, unknown
//        flags, invalid `--context` (`-1`, `21`, `1.5`, `abc`, empty/missing),
//        invalid `--max-refs` (`0`, `-1`, `abc`, `1.5`, empty/missing), invalid
//        `--budget` (`-1`, `abc`, `1.5`, empty/missing; `--budget 0` IS valid),
//        invalid `--wait-ready`, and missing `--root` value all refuse with
//        exit `2` and `error.code === "usage"` WITHOUT spawning `c80d`.
//      - Non-existent file -> exit `2` (`not-found`); unsupported file type ->
//        exit `2` (`unsupported-language`), without spawning `c80d`.
//   2. Deterministic wire proofs via fake stdio LSPs (`rust-analyzer` & `gopls`):
//      - Crucial identifier-token cursor anchoring: on `    pub(super) seal_spare: usize,`
//        even when `documentSymbol` emits a `selectionRange` starting at col 0
//        or `pub` (col 4), `textDocument/references` MUST anchor on the
//        `seal_spare` identifier token (verified in the RPC wire trace!).
//      - Target syntax forms: `<file>::<Type>::<field>`, `<file>::<Type>.<field>`,
//        `<file>::<symbol>`, `<file>:<line>`.
//      - Declaration's own `(file, defLine)` site is excluded (never double-counted).
//      - External refs outside `canonicalRoot(workspaceRoot)` (including sibling
//        prefix trap `${ws}-ext/...` and `vendor/` / `node_modules/`) are excluded
//        and never leak paths or contents into JSON or text output.
//      - Production sites sort strictly ahead of test sites, then `file`, `line`,
//        `column` ascending (even when LSP returns them unsorted).
//      - `--no-tests` excludes `isTest === true` sites BEFORE slicing to `--max-refs`
//        and records `filteredTestCount`.
//      - `provenZero` honesty matrix:
//        * clean 0 workspace refs (non-C#, 0 failed requests, not truncated,
//          0 `--no-tests` exclusions) -> `provenZero: true`.
//        * 0 production refs when `--no-tests` excluded N >= 1 test refs ->
//          `provenZero: false` with exact `unverifiedReason`:
//          `"0 production refs (<N> test ref(s) excluded by --no-tests)"`.
//        * failed / crashed LSP on `textDocument/references` -> NEVER claims
//          `provenZero: true` (`provenZero: false` + `unverifiedReason`, or exit 2).
//      - Ambiguous bare name in the same file -> exit `2`, `ambiguous-symbol`
//        listing every `file:line` candidate; disambiguated retry succeeds.
//      - Non-existent symbol -> exit `2`, `not-found`.
//      - Verbatim context windows (`--context 0`, default `1`, `3`): exact disk
//        lines `startLine..endLine` byte-for-byte (tabs, mixed tabs+spaces,
//        12-space indents, CRLF normalized to `\n`).
//      - Shell-safe budgeting: defaults (`DEFAULT_REFS_BUDGET = 2000`,
//        `DEFAULT_REFS_MAX = 25`, `DEFAULT_REFS_CONTEXT = 1`) keep large fan-out
//        text output strictly `< 10,240` bytes; tight `--budget` drops trailing
//        windows whole (zero mid-window cuts) with `truncated: true` and exact
//        `totalWorkspaceRefs` vs `shownRefs`; `--budget 0` lifts the token cap
//        while still honoring `--max-refs`.
//   3. C# Roslyn contract:
//      - Unconditional CLI E2E via fake stdio Roslyn (`C80_ROSLYN_BIN`): property
//        / field targeting (`Order::Total` and `Order.Total`), identifier-token
//        cursor anchoring, verbatim 12-space indentation, prod-before-test sort,
//        `--no-tests`, conservative `provenZero: false` + non-empty
//        `unverifiedReason` even on clean 0 workspace refs (with restored project),
//        and missing-Roslyn `toolchain-missing` refusal.
//      - Live Roslyn CLI E2E when real Roslyn is installed (skipped gracefully if
//        absent in sandbox).
//   4. Live multi-language CLI E2E against real LSPs:
//      - Rust (`rust-analyzer`): `pub(super)` struct field, enum variant, const,
//        type alias, struct, callable, `#[cfg(test)] mod tests` prod-first sort
//        & `--no-tests` honesty, ambiguous bare field, verbatim 12-space indent,
//        clean `provenZero: true`.
//      - Go (`gopls`): struct field (`Config::MaxRetries` & `Config.MaxRetries`),
//        cross-package const, `*_test.go` filtering, verbatim 3-tab indentation,
//        clean `provenZero: true`.
//      - TypeScript (`TsLsExtractor`): interface property (`Options::timeoutMs`
//        & `Options.timeoutMs`), literal union type alias (`Mode`), const,
//        `.test.ts` filtering & `--no-tests` honesty, verbatim 12-space indent,
//        clean `provenZero: true`, `--root` from external cwd.
//      - Python (`pyright-langserver`): class attribute (`Worker::max_jobs` &
//        `Worker.max_jobs`), module constant, `test_*.py` filtering, verbatim
//        16-space indentation, clean `provenZero: true`.
//   5. `c80 stats` integration:
//      - `c80 refs` calls record under `byCommand.refs` (`calls`, `okCalls`,
//        `errorCalls`, `totalOutputBytes`, `shellTruncatedCalls`), increment
//        `totalCalls`, preserve multi-actor attribution, and track `outBytes` /
//        `shellCapExceeded` cleanly.
//
// Bound strictly to session-v87/goal.md ("Invariants", "Hard Constraints",
// "Frozen Wire & CLI Contract Section 3", and "Phased Delivery -> Phase 2").
//
// Isolation: every CLI/daemon test uses a fresh 0700 C80_RUNTIME_DIR under
// os.tmpdir() with short socket path (< 100 bytes), scrubs all 6 actor env vars
// before applying per-call envExtra, stops any spawned c80d in finally, removes
// temp dirs and any Roslyn log dirs, and reaps any tracked PIDs in test.after so
// ZERO orphan c80d / LSP processes remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p2-oracle.test.cjs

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

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// ---------------------------------------------------------------------------
// Lazy TS core bundlers (public frozen exports only)
// ---------------------------------------------------------------------------

const bundleCleanups = [];
let statsCoreState = null;

function getStatsCoreMod() {
  if (statsCoreState === null) {
    const tag = "c80-v87-p2-stats";
    try {
      const { mod, cleanup } = bundleCore(
        tag,
        'export { RECORDED_COMMANDS } from "../src/cli/statsCore";\n',
      );
      bundleCleanups.push(cleanup);
      statsCoreState = { mod, error: null };
    } catch (err) {
      fs.rmSync(path.join(__dirname, `.${tag}.entry.ts`), { force: true });
      fs.rmSync(path.join(__dirname, `.${tag}.bundle.cjs`), { force: true });
      statsCoreState = { mod: null, error: err };
    }
  }
  if (statsCoreState.error !== null) {
    assert.fail(`src/cli/statsCore.ts unavailable: ${statsCoreState.error.message}`);
  }
  return statsCoreState.mod;
}

// Read-only Roslyn discovery probe so live Roslyn subtest skips gracefully if absent.
let roslynMod = null;
try {
  const bundled = bundleCore(
    "c80-v87-p2-roslyn-probe",
    'export { resolveDotnetBin, resolveRoslynServer } from "../src/cli/roslynDiscovery";\n',
  );
  roslynMod = bundled.mod;
  bundleCleanups.push(bundled.cleanup);
} catch {
  roslynMod = null;
}

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs / log dirs
// ---------------------------------------------------------------------------

const tmpDirs = [];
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
    `fixture bug: expected exactly 1 line matching ${pattern}, found ${matches.length} (${matches.join(", ")})`,
  );
  return matches[0];
}

function tokenRange(content, linePattern, token) {
  const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const ln1 = lineOf(clean, linePattern);
  const line = clean.split("\n")[ln1 - 1];
  const col = line.indexOf(token);
  assert.ok(col >= 0, `fixture bug: token ${JSON.stringify(token)} not found on line ${ln1}: ${JSON.stringify(line)}`);
  return {
    start: { line: ln1 - 1, character: col },
    end: { line: ln1 - 1, character: col + token.length },
  };
}

function displayRelPath(absPath, workspaceRoot) {
  const realFile = canon(absPath);
  const realRoot = canon(workspaceRoot);
  return path.relative(realRoot, realFile).split(path.sep).join("/");
}

function isInsideDir(candidate, rootDir) {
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

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 90000 }) {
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

function readPidLog(pidLog) {
  if (!pidLog || !fs.existsSync(pidLog)) return [];
  return fs
    .readFileSync(pidLog, "utf8")
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 1);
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c87p2-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "c80d.sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`,
  );
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c87p2-${tag}-w-`)));
  initGitRepo(ws);
  const sb = {
    runtimeDir,
    ws,
    extraRoots: [],
    extraDirs: [],
    pidLogs: [],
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
  for (const cleanup of bundleCleanups) {
    try {
      cleanup();
    } catch {
      // ignore
    }
  }
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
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
// Shared Black-Box Contract Assertions for `c80 refs`
// ---------------------------------------------------------------------------

function assertValidEnvelope(res, label, expectedCommand = "refs") {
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

function assertRefusal(res, label, expectedCode, expectedCommand = "refs") {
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
    `${label}: error.code must be ${JSON.stringify(expectedCode)}, got ${JSON.stringify(res.json.error.code)} (message=${res.json.error.message})`,
  );
  assert.ok(
    typeof res.json.error.message === "string" && res.json.error.message.trim().length > 0,
    `${label}: error.message must be non-empty string`,
  );
}

/** Extract the array of reference site entries from a `RefsResult` without
 *  pinning uncontracted field aliases (`refs` vs `references`). */
function getRefEntries(result, label) {
  const arr = Array.isArray(result.refs)
    ? result.refs
    : Array.isArray(result.references)
      ? result.references
      : null;
  assert.ok(
    arr !== null,
    `${label}: result must contain an array at .refs or .references; keys=${JSON.stringify(Object.keys(result || {}))}`,
  );
  return arr;
}

/** Extract emitted verbatim context windows from a `RefsResult`, supporting
 *  either a top-level `windows[]` array OR window fields embedded on each ref
 *  entry (`{ file, startLine, endLine, text }` or `{ window: { ... } }`). */
function getRefWindows(result, label) {
  if (Array.isArray(result.windows)) {
    return result.windows;
  }
  const entries = getRefEntries(result, label);
  if (entries.length === 0) {
    return [];
  }
  const out = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e && e.window && typeof e.window === "object") {
      out.push({
        file: typeof e.window.file === "string" ? e.window.file : e.file,
        startLine: e.window.startLine,
        endLine: e.window.endLine,
        text: e.window.text,
      });
    } else if (e && typeof e.text === "string" && Number.isInteger(e.startLine) && Number.isInteger(e.endLine)) {
      out.push({
        file: e.file,
        startLine: e.startLine,
        endLine: e.endLine,
        text: e.text,
      });
    }
  }
  return out;
}

/** Verify core `RefsResult` invariants: types, workspace boundary, declaration
 *  exclusion, deterministic production-first sort order, exact byte-for-byte
 *  verbatim windows matching disk lines, and every shown site covered by a window. */
function assertRefsResultContract(res, {
  label,
  workspaceRoot,
  expectedLang,
  targetFileAbs,
  targetDefLine,
  expectNoTests = false,
}) {
  assert.strictEqual(
    res.status,
    0,
    `${label}: expected exit 0, got status=${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assertValidEnvelope(res, label, "refs");
  assert.strictEqual(res.json.ok, true, `${label}: envelope.ok must be true`);

  const r = res.json.result;
  assert.ok(r && typeof r === "object", `${label}: envelope.result must be an object`);
  assert.ok(typeof r.symbol === "string" && r.symbol.trim().length > 0, `${label}: result.symbol must be non-empty`);
  assert.strictEqual(typeof r.file, "string", `${label}: result.file must be string`);
  if (targetFileAbs) {
    assert.strictEqual(canon(r.file), canon(targetFileAbs), `${label}: result.file mismatch`);
  }
  const declLine = r.line !== undefined ? r.line : r.defLine;
  assert.ok(Number.isInteger(declLine) && declLine >= 1, `${label}: result.line/defLine must be >= 1 integer`);
  if (targetDefLine !== undefined) {
    assert.strictEqual(declLine, targetDefLine, `${label}: declaration line expected ${targetDefLine}, got ${declLine}`);
  }
  if (expectedLang) {
    assert.strictEqual(r.languageId, expectedLang, `${label}: languageId mismatch`);
  }

  assert.ok(
    Number.isInteger(r.totalWorkspaceRefs) && r.totalWorkspaceRefs >= 0,
    `${label}: totalWorkspaceRefs must be non-negative int, got ${JSON.stringify(r.totalWorkspaceRefs)}`,
  );
  assert.ok(
    Number.isInteger(r.shownRefs) && r.shownRefs >= 0 && r.shownRefs <= r.totalWorkspaceRefs,
    `${label}: shownRefs (${r.shownRefs}) must be 0..totalWorkspaceRefs (${r.totalWorkspaceRefs})`,
  );
  assert.strictEqual(typeof r.truncated, "boolean", `${label}: truncated must be boolean`);
  assert.strictEqual(typeof r.provenZero, "boolean", `${label}: provenZero must be boolean`);
  if (!r.truncated) {
    assert.strictEqual(
      r.shownRefs,
      r.totalWorkspaceRefs,
      `${label}: untruncated result must have shownRefs (${r.shownRefs}) === totalWorkspaceRefs (${r.totalWorkspaceRefs})`,
    );
  }
  if (r.provenZero) {
    assert.strictEqual(r.totalWorkspaceRefs, 0, `${label}: provenZero requires totalWorkspaceRefs === 0`);
    assert.strictEqual(r.shownRefs, 0, `${label}: provenZero requires shownRefs === 0`);
    assert.strictEqual(r.truncated, false, `${label}: provenZero requires truncated === false`);
    assert.ok(
      r.filteredTestCount === undefined || r.filteredTestCount === 0,
      `${label}: provenZero must never be true when filteredTestCount=${r.filteredTestCount}`,
    );
    assert.strictEqual(r.unverifiedReason, undefined, `${label}: provenZero must not carry unverifiedReason`);
  }

  const entries = getRefEntries(r, label);
  const windows = getRefWindows(r, label);

  // Verify every entry: canonical workspace boundary, 1-based line/column, boolean isTest, decl excluded.
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    assert.strictEqual(typeof e.file, "string", `${label}: refs[${i}].file must be string`);
    assert.ok(
      isInsideDir(e.file, workspaceRoot),
      `${label}: refs[${i}].file (${e.file}) leaked outside workspace (${workspaceRoot})`,
    );
    const relSegs = displayRelPath(e.file, workspaceRoot).split("/");
    for (const depDir of ["node_modules", "vendor", ".git", ".venv", "__pycache__"]) {
      assert.ok(
        !relSegs.includes(depDir),
        `${label}: refs[${i}].file (${e.file}) leaked dependency/VCS directory ${depDir}`,
      );
    }
    assert.ok(Number.isInteger(e.line) && e.line >= 1, `${label}: refs[${i}].line invalid: ${e.line}`);
    assert.ok(Number.isInteger(e.column) && e.column >= 1, `${label}: refs[${i}].column invalid: ${e.column}`);
    assert.strictEqual(typeof e.isTest, "boolean", `${label}: refs[${i}].isTest must be boolean`);
    if (expectNoTests) {
      assert.strictEqual(e.isTest, false, `${label}: --no-tests must exclude test ref ${e.file}:${e.line}`);
    }
    if (targetFileAbs && targetDefLine !== undefined) {
      assert.ok(
        !(canon(e.file) === canon(targetFileAbs) && e.line === targetDefLine),
        `${label}: declaration site (${targetFileAbs}:${targetDefLine}) must NOT appear as a reference`,
      );
    }
  }

  // Deterministic production-first sorting: isTest false < true, then file, line, column ascending.
  for (let i = 1; i < entries.length; i += 1) {
    const prev = entries[i - 1];
    const cur = entries[i];
    const prevKey = [prev.isTest ? 1 : 0, canon(prev.file), prev.line, prev.column];
    const curKey = [cur.isTest ? 1 : 0, canon(cur.file), cur.line, cur.column];
    const ordered =
      prevKey[0] < curKey[0] ||
      (prevKey[0] === curKey[0] &&
        (prevKey[1] < curKey[1] ||
          (prevKey[1] === curKey[1] &&
            (prevKey[2] < curKey[2] || (prevKey[2] === curKey[2] && prevKey[3] <= curKey[3])))));
    assert.ok(
      ordered,
      `${label}: refs out of deterministic prod-first order at index ${i}: prev=${JSON.stringify(prev)} cur=${JSON.stringify(cur)}`,
    );
  }

  // Verify every emitted verbatim window matches disk byte-for-byte with zero dedenting.
  if (r.shownRefs > 0) {
    assert.ok(windows.length >= 1, `${label}: shownRefs=${r.shownRefs} must emit verbatim context windows`);
  }
  for (let i = 0; i < windows.length; i += 1) {
    const w = windows[i];
    assert.strictEqual(typeof w.file, "string", `${label}: windows[${i}].file must be string`);
    assert.ok(
      isInsideDir(w.file, workspaceRoot),
      `${label}: windows[${i}].file (${w.file}) leaked outside workspace (${workspaceRoot})`,
    );
    assert.ok(Number.isInteger(w.startLine) && w.startLine >= 1, `${label}: windows[${i}].startLine invalid: ${w.startLine}`);
    assert.ok(
      Number.isInteger(w.endLine) && w.endLine >= w.startLine,
      `${label}: windows[${i}].endLine invalid: ${w.endLine} (start=${w.startLine})`,
    );
    assert.strictEqual(typeof w.text, "string", `${label}: windows[${i}].text must be string`);
    assert.ok(!w.text.includes("\r"), `${label}: windows[${i}].text must normalize CRLF to \\n (found \\r)`);
    const diskLines = normalizedDiskLines(w.file);
    assert.ok(
      w.endLine <= diskLines.length,
      `${label}: windows[${i}].endLine (${w.endLine}) exceeds file lines (${diskLines.length})`,
    );
    const expectedText = diskLines.slice(w.startLine - 1, w.endLine).join("\n");
    assert.strictEqual(
      w.text,
      expectedText,
      `${label}: windows[${i}] (${w.file}:${w.startLine}-${w.endLine}) must match disk verbatim (zero dedenting).\nExpected:\n${JSON.stringify(expectedText)}\nActual:\n${JSON.stringify(w.text)}`,
    );
    assert.strictEqual(
      w.endLine - w.startLine + 1,
      w.text.split("\n").length,
      `${label}: windows[${i}] line span must match text line count`,
    );
  }

  // Every shown reference site must be covered by an emitted verbatim window.
  for (const e of entries) {
    const eFile = canon(e.file);
    const covered = windows.some(
      (w) => canon(w.file) === eFile && w.startLine <= e.line && e.line <= w.endLine,
    );
    assert.ok(
      covered,
      `${label}: ref site ${e.file}:${e.line} is not covered by any emitted verbatim window`,
    );
  }

  return { result: r, entries, windows };
}

function assertAmbiguousRefusal(res, expectedLines, label) {
  assertRefusal(res, label, "ambiguous-symbol", "refs");
  const msg = res.json.error.message || "";
  const candidates = res.json.error.details?.candidates;
  const candidateLines = Array.isArray(candidates) ? candidates.map((c) => c.line) : [];
  for (const ln of expectedLines) {
    const inMessage = msg.includes(`:${ln}`);
    const inCandidates = candidateLines.includes(ln);
    assert.ok(
      inMessage || inCandidates,
      `${label}: ambiguous-symbol refusal must list candidate line ${ln}; message=${JSON.stringify(msg)} candidates=${JSON.stringify(candidates)}`,
    );
  }
  if (Array.isArray(candidates)) {
    assert.ok(candidates.length >= expectedLines.length, `${label}: expected >= ${expectedLines.length} candidates`);
    for (const c of candidates) {
      assert.strictEqual(typeof c.file, "string", `${label}: candidate.file must be string`);
      assert.ok(Number.isInteger(c.line) && c.line >= 1, `${label}: candidate.line must be >= 1`);
    }
  }
}

// ===========================================================================
// SECTION 1: Public Contract (`RECORDED_COMMANDS`) & Zero-Daemon Usage Refusals
// ===========================================================================

test("Section 1.1: src/cli/statsCore.ts RECORDED_COMMANDS includes 'refs'", () => {
  const { RECORDED_COMMANDS } = getStatsCoreMod();
  assert.ok(RECORDED_COMMANDS instanceof Set, "RECORDED_COMMANDS must be a Set");
  assert.strictEqual(
    RECORDED_COMMANDS.has("refs"),
    true,
    `RECORDED_COMMANDS must include "refs"; got [${[...RECORDED_COMMANDS].join(", ")}]`,
  );
});

test("Section 1.2: CLI help & table-driven invalid flags/targets/bounds refuse with exit 2 without spawning c80d", async () => {
  await withIsolatedWorkspace("usage", async (sb) => {
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", noEmit: true }, include: ["src"] }),
      "src/sample.ts": "export const COUNT = 42;\nexport function alpha(): number { return COUNT; }\n",
      "README.md": "# Sample\n",
    });

    // Help flags exit 0 and advertise `refs`
    const topHelp = await runC80(["--help"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(topHelp.status, 0, `c80 --help failed: ${topHelp.stderr}`);
    assert.match(topHelp.stdout, /\brefs\b/, `c80 --help must list refs command:\n${topHelp.stdout}`);

    const refsHelp = await runC80(["refs", "--help"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(refsHelp.status, 0, `c80 refs --help failed: ${refsHelp.stderr}`);
    assert.match(refsHelp.stdout, /\brefs\b/, `c80 refs --help must show refs usage:\n${refsHelp.stdout}`);

    // Table-driven invalid usage cases -> exit 2, error.code === "usage"
    const usageRows = [
      // Missing / empty / malformed target
      { label: "missing target", args: ["refs", "--json"] },
      { label: "empty target string", args: ["refs", "", "--json"] },
      { label: "whitespace target string", args: ["refs", "   ", "--json"] },
      { label: "bare file without ::sym or :line", args: ["refs", "src/sample.ts", "--json"] },
      { label: "trailing double-colon", args: ["refs", "src/sample.ts::", "--json"] },
      { label: "trailing single-colon", args: ["refs", "src/sample.ts:", "--json"] },
      { label: "leading line only", args: ["refs", ":1", "--json"] },
      { label: "leading symbol only", args: ["refs", "::alpha", "--json"] },
      { label: "line 0", args: ["refs", "src/sample.ts:0", "--json"] },
      { label: "negative line", args: ["refs", "src/sample.ts:-3", "--json"] },
      { label: "non-numeric line", args: ["refs", "src/sample.ts:abc", "--json"] },
      { label: "unexpected second positional target", args: ["refs", "src/sample.ts::alpha", "src/sample.ts::COUNT", "--json"] },

      // Unknown flags
      { label: "unknown flag --bogus", args: ["refs", "src/sample.ts::alpha", "--bogus", "--json"] },
      { label: "unsupported flag --usages", args: ["refs", "src/sample.ts::alpha", "--usages", "--json"] },
      { label: "unsupported flag --reach", args: ["refs", "src/sample.ts::alpha", "--reach", "--json"] },

      // Invalid --context (valid: integer 0..20)
      { label: "--context -1", args: ["refs", "src/sample.ts::alpha", "--context", "-1", "--json"] },
      { label: "--context 21", args: ["refs", "src/sample.ts::alpha", "--context", "21", "--json"] },
      { label: "--context 1.5", args: ["refs", "src/sample.ts::alpha", "--context", "1.5", "--json"] },
      { label: "--context abc", args: ["refs", "src/sample.ts::alpha", "--context", "abc", "--json"] },
      { label: "--context= empty", args: ["refs", "src/sample.ts::alpha", "--context=", "--json"] },
      { label: "--context missing value", args: ["refs", "src/sample.ts::alpha", "--context", "--json"] },

      // Invalid --max-refs (valid: positive integer >= 1)
      { label: "--max-refs 0", args: ["refs", "src/sample.ts::alpha", "--max-refs", "0", "--json"] },
      { label: "--max-refs -1", args: ["refs", "src/sample.ts::alpha", "--max-refs", "-1", "--json"] },
      { label: "--max-refs abc", args: ["refs", "src/sample.ts::alpha", "--max-refs", "abc", "--json"] },
      { label: "--max-refs 1.5", args: ["refs", "src/sample.ts::alpha", "--max-refs", "1.5", "--json"] },
      { label: "--max-refs= empty", args: ["refs", "src/sample.ts::alpha", "--max-refs=", "--json"] },
      { label: "--max-refs missing value", args: ["refs", "src/sample.ts::alpha", "--max-refs", "--json"] },

      // Invalid --budget (valid: non-negative integer; 0 IS unlimited!)
      { label: "--budget -1", args: ["refs", "src/sample.ts::alpha", "--budget", "-1", "--json"] },
      { label: "--budget abc", args: ["refs", "src/sample.ts::alpha", "--budget", "abc", "--json"] },
      { label: "--budget 1.5", args: ["refs", "src/sample.ts::alpha", "--budget", "1.5", "--json"] },
      { label: "--budget= empty", args: ["refs", "src/sample.ts::alpha", "--budget=", "--json"] },
      { label: "--budget missing value", args: ["refs", "src/sample.ts::alpha", "--budget", "--json"] },

      // Invalid --wait-ready / --root
      { label: "--wait-ready -1", args: ["refs", "src/sample.ts::alpha", "--wait-ready", "-1", "--json"] },
      { label: "--wait-ready abc", args: ["refs", "src/sample.ts::alpha", "--wait-ready", "abc", "--json"] },
      { label: "--wait-ready 1.5", args: ["refs", "src/sample.ts::alpha", "--wait-ready", "1.5", "--json"] },
      { label: "--wait-ready= empty", args: ["refs", "src/sample.ts::alpha", "--wait-ready=", "--json"] },
      { label: "--root missing value", args: ["refs", "src/sample.ts::alpha", "--root", "--json"] },
    ];

    for (const row of usageRows) {
      const res = await runC80(row.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assertRefusal(res, row.label, "usage", "refs");
    }

    // Text-mode usage refusal also exits 2 cleanly with diagnostic text
    const textUsage = await runC80(["refs", "src/sample.ts::alpha", "--max-refs", "0"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(textUsage.status, 2, `non-JSON usage refusal must exit 2, got ${textUsage.status}`);
    assert.ok((textUsage.stdout + textUsage.stderr).trim().length > 0, "non-JSON refusal must print message");

    // Non-existent file -> exit 2 not-found (before spawning daemon)
    const missingFile = await runC80(["refs", "src/missing.ts::alpha", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assertRefusal(missingFile, "missing file", "not-found", "refs");

    // Unsupported language -> exit 2 unsupported-language (before spawning daemon)
    const badLang = await runC80(["refs", "README.md::Sample", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assertRefusal(badLang, "unsupported extension", "unsupported-language", "refs");

    // Zero-daemon guarantee: none of the above refusals may have spawned c80d!
    const statusRes = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statusRes.status, 0);
    assert.strictEqual(
      statusRes.json.result.running,
      false,
      "usage/not-found/unsupported-language refusals must NOT spawn c80d",
    );
  });
});

// ===========================================================================
// SECTION 2: Deterministic Wire Proofs via Fake Stdio LSPs
// ===========================================================================

// Configurable fake stdio `rust-analyzer` that logs every incoming RPC to
// FAKE_RA_TRACE (JSONL), reads dynamic scenarios from FAKE_RA_SCENARIO, and
// enforces REAL identifier-token cursor anchoring (returning [] if a
// `textDocument/references` cursor lands on whitespace or `pub(super)` instead
// of the target identifier token!).
const FAKE_RA_REFS_SCRIPT = `#!${process.execPath}
"use strict";
const fs = require("fs");
const path = require("path");
const { fileURLToPath, pathToFileURL } = require("url");

const pidLog = process.env.FAKE_RA_PID_LOG;
const traceFile = process.env.FAKE_RA_TRACE;
const scenarioFile = process.env.FAKE_RA_SCENARIO;

if (pidLog) {
  try { fs.appendFileSync(pidLog, String(process.pid) + "\\n"); } catch {}
}
const trace = (ev) => {
  if (!traceFile) return;
  try { fs.appendFileSync(traceFile, JSON.stringify({ t: Date.now(), pid: process.pid, ...ev }) + "\\n"); } catch {}
};
trace({ event: "spawn", argv: process.argv.slice(2) });

const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "utf8");
  try { process.stdout.write(Buffer.concat([header, body])); } catch {}
};

const loadScenario = () => {
  if (!scenarioFile || !fs.existsSync(scenarioFile)) return {};
  try { return JSON.parse(fs.readFileSync(scenarioFile, "utf8")); } catch { return {}; }
};

const readIdentAt = (uri, pos) => {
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
};

const handleMessage = (msg) => {
  if (msg.method) {
    trace({ event: "rpc", method: msg.method, id: msg.id, params: msg.params });
  }
  if (msg.method === "initialize" && msg.id !== undefined) {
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
  if (msg.method === "initialized") {
    send({
      jsonrpc: "2.0",
      method: "$/progress",
      params: { token: "rustAnalyzer/cachePriming", value: { kind: "begin", title: "Indexing" } },
    });
    send({
      jsonrpc: "2.0",
      method: "$/progress",
      params: { token: "rustAnalyzer/cachePriming", value: { kind: "end" } },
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

  if (msg.method === "rust-analyzer/analyzerStatus") {
    send({ jsonrpc: "2.0", id: msg.id, result: "ready" });
    return;
  }
  if (msg.method === "textDocument/documentSymbol") {
    const sc = loadScenario();
    const uri = msg.params?.textDocument?.uri || "";
    const byUri = sc.documentSymbolsByUri || {};
    send({ jsonrpc: "2.0", id: msg.id, result: byUri[uri] || sc.defaultDocumentSymbols || [] });
    return;
  }
  if (msg.method === "textDocument/references") {
    const sc = loadScenario();
    const uri = msg.params?.textDocument?.uri || "";
    const pos = msg.params?.position || { line: -1, character: -1 };
    const ident = readIdentAt(uri, pos);
    trace({ event: "references-check", uri, pos, ident });
    // Mimic real rust-analyzer: if cursor is NOT on the expected identifier token
    // (e.g., col 0 whitespace or col 4 'pub'), return []!
    if (sc.requireIdent && ident !== sc.requireIdent) {
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
      return;
    }
    const refs = (sc.refs || []).map((r) => ({
      uri: r.absPath ? pathToFileURL(r.absPath).href : pathToFileURL(path.join(sc.wsRoot, r.rel)).href,
      range: {
        start: { line: r.line0, character: r.char0 || 0 },
        end: { line: r.line0, character: (r.char0 || 0) + (r.len || 10) },
      },
    }));
    send({ jsonrpc: "2.0", id: msg.id, result: refs });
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

test("Section 2.1 [CLI Wire Proof via fake stdio rust-analyzer]: identifier-token cursor anchoring, decl exclusion, workspace boundary, prod-first sort, --no-tests, provenZero honesty, ambiguity, verbatim CRLF/mixed-indent windows, and shell-safe budgeting", async (t) => {
  await withIsolatedWorkspace("wire-ra", async (sb) => {
    const fakeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c87p2-fra-")));
    sb.extraDirs.push(fakeDir);
    fs.writeFileSync(path.join(fakeDir, "rust-analyzer"), FAKE_RA_REFS_SCRIPT, { mode: 0o755 });
    const pidLog = path.join(fakeDir, "pids.log");
    const traceFile = path.join(fakeDir, "trace.jsonl");
    const scenarioFile = path.join(fakeDir, "scenario.json");
    sb.pidLogs.push(pidLog);
    sb.traceFiles.push(traceFile);

    // Sibling prefix trap directory (`${ws}-ext`) to verify strict canonicalRoot boundary!
    const siblingExtDir = `${sb.ws}-ext`;
    fs.mkdirSync(siblingExtDir, { recursive: true });
    sb.extraDirs.push(siblingExtDir);
    const siblingExtFile = path.join(siblingExtDir, "leak.rs");
    fs.writeFileSync(
      siblingExtFile,
      "pub fn leak_fn() {\n    let _ = EXTERNAL_SECRET_SIBLING_TRAP;\n}\n",
      "utf8",
    );

    const shardRs = [
      "pub struct ShardCore {", // L1
      "    pub(super) seal_spare: usize,", // L2 <- col 0 is space, col 4 is 'pub', col 15 is 'seal_spare'
      "}", // L3
      "", // L4
      "pub struct Alpha {", // L5
      "    pub count: usize,", // L6
      "}", // L7
      "", // L8
      "pub struct Beta {", // L9
      "    pub count: usize,", // L10
      "}", // L11
      "",
    ].join("\n");

    // CRLF + mixed tabs/spaces + 12-space indent fixture
    const consumerACrlf = [
      "pub fn consume_a(core: &ShardCore) -> usize {", // L1
      "\tif true {", // L2
      "\t  \tif true {", // L3
      "            let v = core.seal_spare + 1;", // L4 (12-space indent!)
      "\t  \t    return v;", // L5
      "\t  \t}", // L6
      "\t}", // L7
      "\t0", // L8
      "}", // L9
      "",
    ].join("\r\n");

    // Multiple prod sites + inline #[cfg(test)] mod tests
    const consumerBRs = [
      "pub fn consume_b(core: &ShardCore) -> usize {", // L1
      "    let first = core.seal_spare;", // L2
      "    let mid_a = 1;", // L3
      "    let mid_b = 2;", // L4
      "    let mid_c = 3;", // L5
      "    let second = core.seal_spare + core.seal_spare;", // L6 (2 refs on same line: col 23 & col 41!)
      "    first + second", // L7
      "}", // L8
      "", // L9
      "#[cfg(test)]", // L10
      "mod tests {", // L11
      "    use super::*;", // L12
      "    #[test]", // L13
      "    fn checks_seal_spare() {", // L14
      "        let c = ShardCore { seal_spare: 7 };", // L15
      "        assert_eq!(c.seal_spare, 7);", // L16
      "    }", // L17
      "}", // L18
      "",
    ].join("\n");

    const integTestRs = [
      "#[test]", // L1
      "fn integration_reads_seal_spare() {", // L2
      "    let n = core.seal_spare;", // L3
      "    assert!(n >= 0);", // L4
      "}", // L5
      "",
    ].join("\n");

    // Large fan-out file: 30 distinct non-overlapping sites spaced 6 lines apart,
    // each 3-line window ~550 bytes (25 windows > 13.7 KB > 10,240 byte shell cap!).
    const pad = "x".repeat(150);
    const fanoutLines = ["pub fn big_fanout(core: &ShardCore) -> usize {", "    let mut acc = 0;"];
    const fanoutSiteLines0 = [];
    for (let i = 0; i < 30; i += 1) {
      const idx = String(i).padStart(2, "0");
      fanoutLines.push(`    // pre_context_anchor_${idx}_${pad}`);
      const siteLine0 = fanoutLines.length;
      fanoutSiteLines0.push(siteLine0);
      fanoutLines.push(`        acc += core.seal_spare + ${i}; // site_${idx}_${pad}`);
      fanoutLines.push(`    // post_context_anchor_${idx}_${pad}`);
      fanoutLines.push("");
      fanoutLines.push(`    // spacer_a_${idx}`);
      fanoutLines.push(`    // spacer_b_${idx}`);
    }
    fanoutLines.push("    acc", "}", "");
    const fanoutRs = fanoutLines.join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "wire_refs"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub mod shard;\npub mod consumer_a;\npub mod consumer_b;\npub mod fanout;\n",
      "src/shard.rs": shardRs,
      "src/consumer_a.rs": consumerACrlf,
      "src/consumer_b.rs": consumerBRs,
      "src/fanout.rs": fanoutRs,
      "tests/integration_test.rs": integTestRs,
      "vendor/dep.rs": "pub fn vendored_fn() { let _ = VENDOR_SECRET_TRAP; }\n",
    });

    const shardAbs = canon(path.join(sb.ws, "src/shard.rs"));
    const shardUri = pathToFileURL(shardAbs).href;
    const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });

    // DELIBERATELY return selectionRange starting at col 0 / col 4 ('pub') on
    // `    pub(super) seal_spare: usize,` to prove c80 refs anchors the cursor
    // onto the actual `seal_spare` identifier token (col 15..25)!
    const baseSymbols = {
      [shardUri]: [
        {
          name: "ShardCore",
          kind: 23,
          range: mkR(0, 0, 2, 1),
          selectionRange: mkR(0, 11, 0, 20),
          children: [
            {
              name: "seal_spare",
              kind: 8,
              range: mkR(1, 0, 1, 33),
              // Sabotaged selectionRange at col 4 (`pub`) instead of col 15 (`seal_spare`)!
              selectionRange: mkR(1, 4, 1, 14),
              children: [],
            },
          ],
        },
        {
          name: "Alpha",
          kind: 23,
          range: mkR(4, 0, 6, 1),
          selectionRange: mkR(4, 11, 4, 16),
          children: [
            {
              name: "count",
              kind: 8,
              range: mkR(5, 0, 5, 21),
              selectionRange: mkR(5, 0, 5, 4), // col 0 whitespace!
              children: [],
            },
          ],
        },
        {
          name: "Beta",
          kind: 23,
          range: mkR(8, 0, 10, 1),
          selectionRange: mkR(8, 11, 8, 15),
          children: [
            {
              name: "count",
              kind: 8,
              range: mkR(9, 0, 9, 21),
              selectionRange: mkR(9, 4, 9, 7),
              children: [],
            },
          ],
        },
      ],
    };

    const setScenario = (sc) =>
      fs.writeFileSync(
        scenarioFile,
        JSON.stringify({ wsRoot: sb.ws, documentSymbolsByUri: baseSymbols, ...sc }),
        "utf8",
      );

    const envExtra = {
      PATH: `${fakeDir}${path.delimiter}${PATH_WITH_BIN}`,
      FAKE_RA_PID_LOG: pidLog,
      FAKE_RA_TRACE: traceFile,
      FAKE_RA_SCENARIO: scenarioFile,
    };
    sb.envExtra = envExtra;

    const sealSpareLine = shardRs.split("\n")[1];
    const sealSpareCol = sealSpareLine.indexOf("seal_spare");
    assert.strictEqual(sealSpareCol, 15, "fixture sanity: seal_spare must sit at col 15");

    await t.test("2.1a: cursor anchors directly on 'seal_spare' identifier token (not col 0 or 'pub') across ::, ., and :line target forms", async () => {
      setScenario({
        requireIdent: "seal_spare",
        refs: [{ rel: "src/consumer_a.rs", line0: 3, char0: 25 }],
      });

      const targets = [
        "src/shard.rs::ShardCore::seal_spare",
        "src/shard.rs::ShardCore.seal_spare",
        "src/shard.rs:2",
      ];

      for (const target of targets) {
        const beforeCount = readJsonlTrace(traceFile).filter((e) => e.event === "references-check").length;
        const res = await runC80(["refs", target, "--wait-ready", "20000", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra,
        });
        recordDaemonPidSync(sb.ws, sb.runtimeDir, envExtra);
        const { result } = assertRefsResultContract(res, {
          label: `2.1a (${target})`,
          workspaceRoot: sb.ws,
          expectedLang: "rust",
          targetFileAbs: shardAbs,
          targetDefLine: 2,
        });
        assert.strictEqual(result.totalWorkspaceRefs, 1, `${target}: expected 1 ref`);
        assert.strictEqual(result.shownRefs, 1, `${target}: expected 1 shown ref`);

        // Inspect actual LSP wire trace to prove cursor landed inside `seal_spare`!
        const checks = readJsonlTrace(traceFile).filter((e) => e.event === "references-check");
        assert.ok(checks.length > beforeCount, `${target}: expected a textDocument/references RPC`);
        const last = checks[checks.length - 1];
        assert.strictEqual(last.pos.line, 1, `${target}: cursor line0 must be 1`);
        assert.ok(
          last.pos.character >= sealSpareCol && last.pos.character < sealSpareCol + "seal_spare".length,
          `${target}: cursor character (${last.pos.character}) must land inside 'seal_spare' (${sealSpareCol}..${sealSpareCol + "seal_spare".length - 1}), NOT col 0 or 'pub'`,
        );
        assert.strictEqual(last.ident, "seal_spare", `${target}: token under cursor must be 'seal_spare'`);
      }
    });

    await t.test("2.1b: excludes declaration site & external/vendor files, sorts prod strictly before test (file/line/col asc), preserves verbatim CRLF/mixed-indent/12-space windows & honors --context 0/1/3", async () => {
      // Deliberately return refs UNSORTED, including declaration site + external sibling trap + vendor!
      setScenario({
        requireIdent: "seal_spare",
        refs: [
          // Declaration site itself -> MUST be excluded!
          { rel: "src/shard.rs", line0: 1, char0: sealSpareCol },
          // External sibling prefix trap `${ws}-ext/leak.rs` -> MUST be excluded & never leaked!
          { absPath: siblingExtFile, line0: 1, char0: 12 },
          // Vendored file inside workspace -> MUST be excluded!
          { rel: "vendor/dep.rs", line0: 0, char0: 31 },
          // Test sites returned FIRST by LSP (must sort AFTER prod sites!)
          { rel: "tests/integration_test.rs", line0: 2, char0: 17 },
          { rel: "src/consumer_b.rs", line0: 15, char0: 21 },
          // Prod sites returned OUT OF ORDER (higher file/line/col before lower!)
          { rel: "src/consumer_b.rs", line0: 5, char0: 40 },
          { rel: "src/consumer_b.rs", line0: 5, char0: 22 },
          { rel: "src/consumer_b.rs", line0: 1, char0: 21 },
          { rel: "src/consumer_a.rs", line0: 3, char0: 25 },
        ],
      });

      // Default context (= 1)
      const jsonRes = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      const { result, entries, windows } = assertRefsResultContract(jsonRes, {
        label: "2.1b default",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
      });

      assert.strictEqual(result.totalWorkspaceRefs, 6, `expected 6 workspace refs (4 prod + 2 test), got ${result.totalWorkspaceRefs}`);
      assert.strictEqual(result.shownRefs, 6);
      assert.strictEqual(result.truncated, false);
      assert.strictEqual(result.provenZero, false);

      // Zero external or vendor leaks!
      assert.ok(!jsonRes.stdout.includes("EXTERNAL_SECRET_SIBLING_TRAP"), "external sibling content leaked");
      assert.ok(!jsonRes.stdout.includes("leak.rs"), "external sibling path leaked");
      assert.ok(!jsonRes.stdout.includes("VENDOR_SECRET_TRAP"), "vendor content leaked");

      // Exact deterministic order: 4 prod sites (consumer_a:4, consumer_b:2, consumer_b:6 col 23, consumer_b:6 col 41),
      // then 2 test sites (consumer_b:16, tests/integration_test.rs:3)!
      assert.deepStrictEqual(
        entries.map((e) => [displayRelPath(e.file, sb.ws), e.line, e.column, e.isTest]),
        [
          ["src/consumer_a.rs", 4, 26, false],
          ["src/consumer_b.rs", 2, 22, false],
          ["src/consumer_b.rs", 6, 23, false],
          ["src/consumer_b.rs", 6, 41, false],
          ["src/consumer_b.rs", 16, 22, true],
          ["tests/integration_test.rs", 3, 18, true],
        ],
      );

      // Default --context 1 on CRLF + mixed-tabs + 12-space consumer_a.rs line 4 -> lines 3..5 verbatim!
      const winA = windows.find((w) => displayRelPath(w.file, sb.ws) === "src/consumer_a.rs");
      assert.ok(winA, "missing consumer_a.rs window");
      assert.strictEqual(winA.startLine, 3, `default context=1 must start at line 3, got ${winA.startLine}`);
      assert.strictEqual(winA.endLine, 5, `default context=1 must end at line 5, got ${winA.endLine}`);
      assert.strictEqual(
        winA.text,
        "\t  \tif true {\n            let v = core.seal_spare + 1;\n\t  \t    return v;",
        "mixed tabs+spaces & 12-space indent must survive CRLF normalization verbatim",
      );

      // Text output must include verbatim disk windows and zero leaked external tokens!
      const textRes = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assert.strictEqual(textRes.status, 0);
      assert.ok(!textRes.stdout.includes("EXTERNAL_SECRET_SIBLING_TRAP"));
      assert.ok(!textRes.stdout.includes("VENDOR_SECRET_TRAP"));
      assert.ok(
        textRes.stdout.includes(winA.text),
        `text mode missing verbatim mixed-indent window:\n${textRes.stdout}`,
      );

      // --context 0 shrinks consumer_a window to exact 1 line (L4..L4)
      const ctx0 = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare", "--context", "0", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      const { windows: w0s } = assertRefsResultContract(ctx0, {
        label: "2.1b --context 0",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
      });
      const w0A = w0s.find((w) => displayRelPath(w.file, sb.ws) === "src/consumer_a.rs");
      assert.strictEqual(w0A.startLine, 4);
      assert.strictEqual(w0A.endLine, 4);
      assert.strictEqual(w0A.text, "            let v = core.seal_spare + 1;");

      // --context 3 expands consumer_a window to L1..L7
      const ctx3 = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare", "--context", "3", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      const { windows: w3s } = assertRefsResultContract(ctx3, {
        label: "2.1b --context 3",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
      });
      const w3A = w3s.find((w) => displayRelPath(w.file, sb.ws) === "src/consumer_a.rs");
      assert.strictEqual(w3A.startLine, 1);
      assert.strictEqual(w3A.endLine, 7);
    });

    await t.test("2.1c: --no-tests filters test sites BEFORE slicing to --max-refs and records filteredTestCount", async () => {
      setScenario({
        requireIdent: "seal_spare",
        refs: [
          { rel: "tests/integration_test.rs", line0: 2, char0: 17 },
          { rel: "src/consumer_b.rs", line0: 14, char0: 28 },
          { rel: "src/consumer_b.rs", line0: 15, char0: 21 },
          { rel: "src/consumer_a.rs", line0: 3, char0: 25 },
          { rel: "src/consumer_b.rs", line0: 1, char0: 21 },
          { rel: "src/consumer_b.rs", line0: 5, char0: 22 },
        ],
      });

      // 3 prod + 3 test; with --no-tests --max-refs 3 -> ALL 3 prod kept, 0 truncated!
      const noTestsFull = await runC80(
        ["refs", "src/shard.rs::ShardCore::seal_spare", "--no-tests", "--max-refs", "3", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
      );
      const { result: rFull, entries: eFull } = assertRefsResultContract(noTestsFull, {
        label: "2.1c --no-tests --max-refs 3",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
        expectNoTests: true,
      });
      assert.strictEqual(rFull.filteredTestCount, 3);
      assert.strictEqual(rFull.totalWorkspaceRefs, 3);
      assert.strictEqual(rFull.shownRefs, 3);
      assert.strictEqual(rFull.truncated, false);
      assert.strictEqual(eFull.length, 3);

      // With --no-tests --max-refs 2 -> 2 prod kept, truncated: true, totalWorkspaceRefs: 3
      const noTestsCap = await runC80(
        ["refs", "src/shard.rs::ShardCore::seal_spare", "--no-tests", "--max-refs", "2", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
      );
      const { result: rCap } = assertRefsResultContract(noTestsCap, {
        label: "2.1c --no-tests --max-refs 2",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
        expectNoTests: true,
      });
      assert.strictEqual(rCap.filteredTestCount, 3);
      assert.strictEqual(rCap.totalWorkspaceRefs, 3);
      assert.strictEqual(rCap.shownRefs, 2);
      assert.strictEqual(rCap.truncated, true);
    });

    await t.test("2.1d: provenZero honesty (clean 0 -> true; 0 prod after --no-tests excluded tests -> false with exact unverifiedReason) & ambiguous/not-found refusals", async () => {
      // 1. Clean 0 workspace refs -> provenZero: true
      setScenario({ requireIdent: "seal_spare", refs: [] });
      const zeroRes = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      const { result: rZero } = assertRefsResultContract(zeroRes, {
        label: "2.1d clean 0",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
      });
      assert.strictEqual(rZero.totalWorkspaceRefs, 0);
      assert.strictEqual(rZero.shownRefs, 0);
      assert.strictEqual(rZero.truncated, false);
      assert.strictEqual(rZero.provenZero, true, "clean 0 workspace refs on non-C# must set provenZero: true");
      assert.strictEqual(rZero.unverifiedReason, undefined);

      // 2. 0 prod refs when --no-tests excluded 2 test refs -> provenZero: false + exact reason!
      setScenario({
        requireIdent: "seal_spare",
        refs: [
          { rel: "src/consumer_b.rs", line0: 15, char0: 21 },
          { rel: "tests/integration_test.rs", line0: 2, char0: 17 },
        ],
      });
      const maskedZero = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare", "--no-tests", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      const { result: rMasked } = assertRefsResultContract(maskedZero, {
        label: "2.1d --no-tests masked 0",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
        expectNoTests: true,
      });
      assert.strictEqual(rMasked.totalWorkspaceRefs, 0);
      assert.strictEqual(rMasked.shownRefs, 0);
      assert.strictEqual(rMasked.filteredTestCount, 2);
      assert.strictEqual(rMasked.truncated, false);
      assert.strictEqual(rMasked.provenZero, false, "--no-tests excluding test refs must NEVER set provenZero: true");
      assert.strictEqual(
        rMasked.unverifiedReason,
        "0 production refs (2 test ref(s) excluded by --no-tests)",
      );

      const maskedText = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare", "--no-tests"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assert.strictEqual(maskedText.status, 0);
      assert.ok(!maskedText.stdout.includes("provenZero"), `text output must not claim provenZero:\n${maskedText.stdout}`);
      assert.ok(
        maskedText.stdout.includes("--no-tests"),
        `text output must mention --no-tests exclusion:\n${maskedText.stdout}`,
      );

      // 3. Ambiguous bare field `count` (Alpha::count L6 vs Beta::count L10) -> exit 2 ambiguous-symbol
      const ambigRes = await runC80(["refs", "src/shard.rs::count", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assertAmbiguousRefusal(ambigRes, [6, 10], "2.1d ambiguous count");

      // Disambiguated retry succeeds (and anchors on `count` even though selectionRange was col 0!)
      setScenario({
        requireIdent: "count",
        refs: [{ rel: "src/consumer_a.rs", line0: 3, char0: 25 }],
      });
      const disambigRes = await runC80(["refs", "src/shard.rs::Alpha::count", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assertRefsResultContract(disambigRes, {
        label: "2.1d disambiguated Alpha::count",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 6,
      });

      // 4. Non-existent symbol -> exit 2 not-found
      const notFoundRes = await runC80(["refs", "src/shard.rs::does_not_exist", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assertRefusal(notFoundRes, "2.1d missing symbol", "not-found", "refs");
    });

    await t.test("2.1e: shell-safe default budget (<10,240 B), tight --budget whole-window drops, --budget 0 unlimited, and DEFAULT_REFS_MAX = 25", async () => {
      setScenario({
        requireIdent: "seal_spare",
        refs: fanoutSiteLines0.map((line0) => ({ rel: "src/fanout.rs", line0, char0: 20 })),
      });

      // 1. Default text mode (budget=2000, max-refs=25, context=1) MUST stay strictly < 10,240 bytes!
      const defText = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assert.strictEqual(defText.status, 0, `default fanout text failed: ${defText.stderr}`);
      const defTextBytes = Buffer.byteLength(defText.stdout, "utf8");
      assert.ok(
        defTextBytes > 0 && defTextBytes < SHELL_CAP_BYTES,
        `default c80 refs output must be < ${SHELL_CAP_BYTES} bytes, got ${defTextBytes} bytes`,
      );

      // 2. Default JSON mode: truncated by budget before 25, exact totalWorkspaceRefs=30, whole windows only!
      const defJson = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      const { result: rDef, windows: wDef } = assertRefsResultContract(defJson, {
        label: "2.1e default budget fanout",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
      });
      assert.strictEqual(rDef.totalWorkspaceRefs, 30);
      assert.ok(
        rDef.shownRefs >= 1 && rDef.shownRefs < 25,
        `default 2000-token budget should drop trailing heavy windows before max-refs=25; got shownRefs=${rDef.shownRefs}`,
      );
      assert.strictEqual(rDef.truncated, true);
      assert.strictEqual(wDef.length, rDef.shownRefs, "non-overlapping windows must equal shownRefs");

      // 3. Tight --budget 250 drops more trailing windows whole (zero mid-window cuts!)
      const tightJson = await runC80(
        ["refs", "src/shard.rs::ShardCore::seal_spare", "--budget", "250", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
      );
      const { result: rTight } = assertRefsResultContract(tightJson, {
        label: "2.1e tight --budget 250",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
      });
      assert.strictEqual(rTight.totalWorkspaceRefs, 30);
      assert.strictEqual(rTight.truncated, true);
      assert.ok(
        rTight.shownRefs >= 1 && rTight.shownRefs < rDef.shownRefs,
        `tight --budget 250 should show fewer refs (${rTight.shownRefs}) than default budget (${rDef.shownRefs})`,
      );

      // 4. --budget 0 lifts the token cap while still bounded by DEFAULT_REFS_MAX = 25!
      const unlimJson = await runC80(
        ["refs", "src/shard.rs::ShardCore::seal_spare", "--budget", "0", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
      );
      const { result: rUnlim } = assertRefsResultContract(unlimJson, {
        label: "2.1e --budget 0 (default max-refs=25)",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
      });
      assert.strictEqual(rUnlim.totalWorkspaceRefs, 30);
      assert.strictEqual(rUnlim.shownRefs, 25, "--budget 0 with default --max-refs must emit exactly 25 refs");
      assert.strictEqual(rUnlim.truncated, true, "30 total vs 25 shown must set truncated: true");

      const unlimText = await runC80(
        ["refs", "src/shard.rs::ShardCore::seal_spare", "--budget", "0"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
      );
      assert.strictEqual(unlimText.status, 0);
      assert.ok(
        Buffer.byteLength(unlimText.stdout, "utf8") > SHELL_CAP_BYTES,
        "rig sanity: --budget 0 on 25 heavy windows must lift cap above 10,240 bytes",
      );

      // 5. --budget 0 --max-refs 40 emits all 30 refs with truncated: false
      const allJson = await runC80(
        ["refs", "src/shard.rs::ShardCore::seal_spare", "--budget", "0", "--max-refs", "40", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
      );
      const { result: rAll } = assertRefsResultContract(allJson, {
        label: "2.1e --budget 0 --max-refs 40",
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 2,
      });
      assert.strictEqual(rAll.totalWorkspaceRefs, 30);
      assert.strictEqual(rAll.shownRefs, 30);
      assert.strictEqual(rAll.truncated, false);
    });
  });
});

// Fake stdio `gopls` that resolves `documentSymbol` cleanly and then CRASHES
// (`process.exit(1)`) on `textDocument/references` to verify failed LSP
// requests NEVER falsely report `provenZero: true`!
const FAKE_GOPLS_CRASH_ON_REFS_SCRIPT = `#!${process.execPath}
"use strict";
const fs = require("fs");

if (process.argv.includes("version")) {
  process.stdout.write("golang.org/x/tools/gopls v0.16.0\\n");
  process.exit(0);
}
const pidLog = process.env.FAKE_GOPLS_PID_LOG;
if (pidLog) {
  try { fs.appendFileSync(pidLog, String(process.pid) + "\\n"); } catch {}
}

const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "utf8");
  try { process.stdout.write(Buffer.concat([header, body])); } catch {}
};

const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });

const handleMessage = (msg) => {
  if (msg.method === "initialize" && msg.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 2,
          documentSymbolProvider: true,
          referencesProvider: true,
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
          name: "Config",
          kind: 23,
          range: mkR(2, 0, 4, 1),
          selectionRange: mkR(2, 5, 2, 11),
          children: [
            {
              name: "MaxRetries",
              kind: 8,
              range: mkR(3, 1, 3, 15),
              selectionRange: mkR(3, 1, 3, 11),
              children: [],
            },
          ],
        },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/references") {
    // Crash mid-request so the LSP transport fails!
    process.exit(1);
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

test("Section 2.2 [CLI Wire Proof]: failed/crashed LSP during textDocument/references NEVER lies provenZero: true", async () => {
  await withIsolatedWorkspace("wire-crash", async (sb) => {
    const fakeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c87p2-fgc-")));
    sb.extraDirs.push(fakeDir);
    fs.writeFileSync(path.join(fakeDir, "gopls"), FAKE_GOPLS_CRASH_ON_REFS_SCRIPT, { mode: 0o755 });
    const pidLog = path.join(fakeDir, "pids.log");
    sb.pidLogs.push(pidLog);

    writeFiles(sb.ws, {
      "go.mod": "module example.com/crashrefs\n\ngo 1.21\n",
      "pkg/model.go": "package pkg\n\ntype Config struct {\n\tMaxRetries int\n}\n",
    });

    const envExtra = {
      PATH: `${fakeDir}${path.delimiter}${PATH_WITH_BIN}`,
      FAKE_GOPLS_PID_LOG: pidLog,
      GOPROXY: "off",
      GOWORK: "off",
    };
    sb.envExtra = envExtra;

    const res = await runC80(["refs", "pkg/model.go::Config::MaxRetries", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir, envExtra);
    assertValidEnvelope(res, "2.2 crashed LSP", "refs");

    if (res.status === 0) {
      assert.strictEqual(res.json.ok, true);
      assert.strictEqual(
        res.json.result.provenZero,
        false,
        "crashed LSP during textDocument/references MUST set provenZero: false",
      );
      assert.ok(
        typeof res.json.result.unverifiedReason === "string" &&
          res.json.result.unverifiedReason.trim().length > 0,
        `crashed LSP with ok:true must populate unverifiedReason, got ${JSON.stringify(res.json.result)}`,
      );
    } else {
      assert.strictEqual(res.status, 2, `unexpected exit status ${res.status}`);
      assert.strictEqual(res.json.ok, false);
      assert.ok(
        res.json.error && (res.json.error.code === "daemon-error" || res.json.error.code === "internal"),
        `crashed LSP exit 2 must report daemon-error/internal, got ${JSON.stringify(res.json.error)}`,
      );
    }
  });
});

// ===========================================================================
// SECTION 3: C# Roslyn Contract (Unconditional via Fake Roslyn + Live if Present)
// ===========================================================================

function writeFakeRoslynRefsScript(scriptPath, config) {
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
  if (msg.method) record({ event: "rpc", method: msg.method, id: msg.id, params: msg.params });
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

  if (msg.method === "textDocument/documentSymbol") {
    const uri = msg.params?.textDocument?.uri || "";
    send({ jsonrpc: "2.0", id: msg.id, result: (cfg.documentSymbolsByUri || {})[uri] || [] });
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

test("Section 3.1 [Unconditional C# Roslyn CLI E2E via C80_ROSLYN_BIN]: property/field targeting, verbatim 12-space indent, prod-first sort, --no-tests, conservative provenZero: false on 0 refs, and toolchain-missing refusal", async () => {
  await withIsolatedWorkspace("wire-cs", async (sb) => {
    const binDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c87p2-fcs-")));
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
      "namespace Demo;", // L1
      "", // L2
      "public sealed class Order", // L3
      "{", // L4
      "    public decimal Total { get; set; }", // L5
      "    public int RetryLimit;", // L6
      "    public string UnusedTag { get; set; } = string.Empty;", // L7
      "}", // L8
      "",
    ].join("\n");

    const processorCs = [
      "namespace Demo;", // L1
      "", // L2
      "public static class Processor", // L3
      "{", // L4
      "    public static decimal ApplyTax(Order order, bool taxed)", // L5
      "    {", // L6
      "        if (taxed && order.RetryLimit > 0)", // L7
      "        {", // L8
      "            return order.Total * 1.1m;", // L9 (12-space indent!)
      "        }", // L10
      "        return 0m;", // L11
      "    }", // L12
      "}", // L13
      "",
    ].join("\n");

    const orderTestsCs = [
      "namespace Demo.Tests;", // L1
      "", // L2
      "public sealed class OrderTests", // L3
      "{", // L4
      "    public void ChecksTotal()", // L5
      "    {", // L6
      "        var o = new Demo.Order { Total = 10m };", // L7
      "        if (o.Total != 10m) throw new System.Exception();", // L8
      "    }", // L9
      "}", // L10
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Demo.csproj": csproj,
      // Provide restored assets file so restore health is green, proving
      // conservative provenZero: false holds EVEN on a restored C# project!
      "obj/project.assets.json": JSON.stringify({ version: 3, targets: {}, libraries: {} }),
      "Order.cs": orderCs,
      "Processor.cs": processorCs,
      "OrderTests.cs": orderTestsCs,
    });

    const orderAbs = canon(path.join(sb.ws, "Order.cs"));
    const procAbs = canon(path.join(sb.ws, "Processor.cs"));
    const testsAbs = canon(path.join(sb.ws, "OrderTests.cs"));
    const orderUri = pathToFileURL(orderAbs).href;
    const procUri = pathToFileURL(procAbs).href;
    const testsUri = pathToFileURL(testsAbs).href;

    const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });

    const fakeRoslyn = writeFakeRoslynRefsScript(path.join(binDir, "fake-roslyn"), {
      tracePath,
      documentSymbolsByUri: {
        [orderUri]: [
          {
            name: "Demo",
            kind: 3,
            range: mkR(0, 0, 7, 1),
            selectionRange: tokenRange(orderCs, /^namespace Demo;/, "Demo"),
            children: [
              {
                name: "Order",
                kind: 5,
                range: mkR(2, 0, 7, 1),
                selectionRange: tokenRange(orderCs, /^public sealed class Order\b/, "Order"),
                children: [
                  {
                    name: "Total : decimal",
                    kind: 7,
                    range: mkR(4, 4, 4, 38),
                    // Sabotage selectionRange to 'public' to verify identifier-token anchoring on C# too!
                    selectionRange: mkR(4, 4, 4, 10),
                    children: [],
                  },
                  {
                    name: "RetryLimit : int",
                    kind: 8,
                    range: mkR(5, 4, 5, 26),
                    selectionRange: mkR(5, 4, 5, 10),
                    children: [],
                  },
                  {
                    name: "UnusedTag : string",
                    kind: 7,
                    range: mkR(6, 4, 6, 57),
                    selectionRange: tokenRange(orderCs, /UnusedTag/, "UnusedTag"),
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
          // Include declaration site to verify exclusion!
          { uri: orderUri, range: tokenRange(orderCs, /public decimal Total/, "Total") },
          // Test ref listed before prod ref to verify prod-first sort!
          { uri: testsUri, range: tokenRange(orderTestsCs, /o\.Total/, "Total") },
          { uri: procUri, range: tokenRange(processorCs, /order\.Total/, "Total") },
        ],
        RetryLimit: [
          { uri: orderUri, range: tokenRange(orderCs, /public int RetryLimit/, "RetryLimit") },
          { uri: procUri, range: tokenRange(processorCs, /order\.RetryLimit/, "RetryLimit") },
        ],
        UnusedTag: [],
      },
    });

    const envExtra = { C80_ROSLYN_BIN: fakeRoslyn, C80_ROSLYN_DLL: undefined };
    sb.envExtra = envExtra;

    // 1. Both Order::Total and Order.Total resolve, anchor on 'Total', preserve 12-space indent, and sort prod ahead of test
    for (const target of ["Order.cs::Order::Total", "Order.cs::Order.Total"]) {
      const res = await runC80(["refs", target, "--wait-ready", "20000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir, envExtra);
      const { result, entries, windows } = assertRefsResultContract(res, {
        label: `3.1 (${target})`,
        workspaceRoot: sb.ws,
        expectedLang: "csharp",
        targetFileAbs: orderAbs,
        targetDefLine: 5,
      });
      assert.strictEqual(result.totalWorkspaceRefs, 2);
      assert.strictEqual(result.shownRefs, 2);
      assert.deepStrictEqual(
        entries.map((e) => [displayRelPath(e.file, sb.ws), e.line, e.isTest]),
        [
          ["Processor.cs", 9, false],
          ["OrderTests.cs", 8, true],
        ],
      );
      const procWin = windows.find((w) => displayRelPath(w.file, sb.ws) === "Processor.cs");
      assert.ok(procWin && procWin.text.includes("            return order.Total * 1.1m;"));
      const checks = readJsonlTrace(tracePath).filter((e) => e.event === "references-check");
      assert.ok(checks.length >= 1 && checks[checks.length - 1].ident === "Total", `${target}: cursor must anchor on Total`);
    }

    // 1b. C# field Order::RetryLimit resolves and anchors on 'RetryLimit'
    const fieldRes = await runC80(["refs", "Order.cs::Order::RetryLimit", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { result: rField } = assertRefsResultContract(fieldRes, {
      label: "3.1 C# field Order::RetryLimit",
      workspaceRoot: sb.ws,
      expectedLang: "csharp",
      targetFileAbs: orderAbs,
      targetDefLine: 6,
    });
    assert.strictEqual(rField.totalWorkspaceRefs, 1);

    // 2. --no-tests filters OrderTests.cs and sets filteredTestCount: 1
    const noTestsRes = await runC80(["refs", "Order.cs::Order::Total", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { result: rNoTests } = assertRefsResultContract(noTestsRes, {
      label: "3.1 C# --no-tests",
      workspaceRoot: sb.ws,
      expectedLang: "csharp",
      targetFileAbs: orderAbs,
      targetDefLine: 5,
      expectNoTests: true,
    });
    assert.strictEqual(rNoTests.filteredTestCount, 1);
    assert.strictEqual(rNoTests.totalWorkspaceRefs, 1);
    assert.strictEqual(rNoTests.shownRefs, 1);

    // 3. Conservative C# provenZero: false EVEN on clean 0 workspace refs!
    const zeroCs = await runC80(["refs", "Order.cs::Order::UnusedTag", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { result: rZeroCs } = assertRefsResultContract(zeroCs, {
      label: "3.1 C# 0 refs conservative provenZero",
      workspaceRoot: sb.ws,
      expectedLang: "csharp",
      targetFileAbs: orderAbs,
      targetDefLine: 7,
    });
    assert.strictEqual(rZeroCs.totalWorkspaceRefs, 0);
    assert.strictEqual(rZeroCs.shownRefs, 0);
    assert.strictEqual(rZeroCs.truncated, false);
    assert.strictEqual(
      rZeroCs.provenZero,
      false,
      "C# Roslyn MUST conservatively set provenZero: false even when references() returns 0 workspace refs",
    );
    assert.ok(
      typeof rZeroCs.unverifiedReason === "string" && rZeroCs.unverifiedReason.trim().length > 0,
      `C# 0-ref result must carry non-empty unverifiedReason; got ${JSON.stringify(rZeroCs)}`,
    );

    // 4. Missing Roslyn pin refuses with exit 2 toolchain-missing (separate runtimeDir so fresh daemon)
    const missingRt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c87p2-csms-")));
    fs.chmodSync(missingRt, 0o700);
    sb.extraDirs.push(missingRt);
    try {
      const missingRes = await runC80(["refs", "Order.cs::Order::Total", "--json"], {
        cwd: sb.ws,
        runtimeDir: missingRt,
        envExtra: { C80_ROSLYN_BIN: "/nonexistent/roslyn-missing", C80_ROSLYN_DLL: undefined },
      });
      assertRefusal(missingRes, "3.1 missing Roslyn", "toolchain-missing", "refs");
    } finally {
      stopDaemonSync(sb.ws, missingRt);
    }
  });
});

test("Section 3.2 [Live C# Roslyn CLI E2E — skipped gracefully if Roslyn absent]: Order::Total / Order.Total verbatim indentation & conservative provenZero: false", async (t) => {
  const roslynCheck = roslynMod ? roslynMod.resolveRoslynServer() : { ok: false };
  if (!hasBinary("dotnet") || !roslynCheck.ok) {
    t.skip("Roslyn language server not installed in sandbox (C# contract verified unconditionally in Section 3.1)");
    return;
  }

  await withIsolatedWorkspace("live-cs", async (sb) => {
    const csproj = [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup>",
      "    <TargetFramework>net8.0</TargetFramework>",
      "    <ImplicitUsings>disable</ImplicitUsings>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n");

    const orderCs = [
      "namespace Demo;", // L1
      "", // L2
      "public sealed class Order", // L3
      "{", // L4
      "    public decimal Total { get; set; }", // L5
      "    public int UnusedCount { get; set; }", // L6
      "}", // L7
      "",
    ].join("\n");

    const processorCs = [
      "namespace Demo;", // L1
      "", // L2
      "public static class Processor", // L3
      "{", // L4
      "    public static decimal Compute(Order order, bool active)", // L5
      "    {", // L6
      "        if (active)", // L7
      "        {", // L8
      "            return order.Total + 1m;", // L9 (12-space indent!)
      "        }", // L10
      "        return 0m;", // L11
      "    }", // L12
      "}", // L13
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Demo.csproj": csproj,
      "Order.cs": orderCs,
      "Processor.cs": processorCs,
    });
    const orderAbs = canon(path.join(sb.ws, "Order.cs"));

    for (const target of ["Order.cs::Order::Total", "Order.cs::Order.Total"]) {
      const res = await runC80(["refs", target, "--wait-ready", "60000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 120000,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      const { windows } = assertRefsResultContract(res, {
        label: `3.2 live Roslyn (${target})`,
        workspaceRoot: sb.ws,
        expectedLang: "csharp",
        targetFileAbs: orderAbs,
        targetDefLine: 5,
      });
      assert.ok(
        windows.some((w) => w.text.includes("            return order.Total + 1m;")),
        `live Roslyn missing verbatim 12-space window: ${JSON.stringify(windows)}`,
      );
    }

    const zeroRes = await runC80(["refs", "Order.cs::Order::UnusedCount", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    const { result: rZero } = assertRefsResultContract(zeroRes, {
      label: "3.2 live Roslyn 0 refs",
      workspaceRoot: sb.ws,
      expectedLang: "csharp",
      targetFileAbs: orderAbs,
      targetDefLine: 6,
    });
    assert.strictEqual(rZero.provenZero, false, "live Roslyn must stay conservatively provenZero: false");
    assert.ok(typeof rZero.unverifiedReason === "string" && rZero.unverifiedReason.trim().length > 0);
  });
});

// ===========================================================================
// SECTION 4: Live Multi-Language CLI E2E (Rust, Go, TypeScript, Python)
// ===========================================================================

test("Section 4.1 [Live Rust CLI E2E via real rust-analyzer]: pub(super) struct field, enum variant, const, type alias, struct, callable, #[cfg(test)] filtering & provenZero honesty, ambiguous field, and 12-space verbatim indent", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not installed in sandbox");
    return;
  }

  await withIsolatedWorkspace("live-rs", async (sb) => {
    const shardRs = [
      "#![allow(dead_code)]", // L1
      "", // L2
      "pub type ShardId = u32;", // L3
      "pub const MAX_BATCH: usize = 64;", // L4
      "", // L5
      "pub enum Pick {", // L6
      "    Ready,", // L7
      "    Wait,", // L8
      "    Closed,", // L9
      "}", // L10
      "", // L11
      "pub struct ShardCore {", // L12
      "    pub(super) seal_spare: usize,", // L13
      "}", // L14
      "", // L15
      "pub struct UnusedMetrics {", // L16
      "    pub(super) unused_slot: u64,", // L17
      "}", // L18
      "", // L19
      "pub struct TestOnlyConfig {", // L20
      "    pub(super) test_only_flag: bool,", // L21
      "}", // L22
      "", // L23
      "pub struct BoxA {", // L24
      "    pub count: usize,", // L25
      "}", // L26
      "", // L27
      "pub struct BoxB {", // L28
      "    pub count: usize,", // L29
      "}", // L30
      "", // L31
      "pub fn helper_fn(v: usize) -> usize {", // L32
      "    v + MAX_BATCH", // L33
      "}", // L34
      "", // L35
      "#[cfg(test)]", // L36
      "mod tests {", // L37
      "    use super::*;", // L38
      "", // L39
      "    #[test]", // L40
      "    fn covers_seal_spare_and_pick() {", // L41
      "        let core = ShardCore { seal_spare: 11 };", // L42
      "        let cfg = TestOnlyConfig { test_only_flag: true };", // L43
      "        let p = Pick::Wait;", // L44
      "        let _ = (core.seal_spare, cfg.test_only_flag, matches!(p, Pick::Wait));", // L45
      "    }", // L46
      "}", // L47
      "",
    ].join("\n");

    const libRs = [
      "#![allow(dead_code)]", // L1
      "", // L2
      "pub mod shard;", // L3
      "", // L4
      "use crate::shard::{BoxA, Pick, ShardCore, ShardId, helper_fn, MAX_BATCH};", // L5
      "", // L6
      "pub fn drive_shard(id: ShardId, core: &ShardCore, active: bool, mode: Pick) -> usize {", // L7
      "    if active {", // L8
      "        match mode {", // L9
      "            Pick::Wait => {", // L10
      "                let n = core.seal_spare + MAX_BATCH;", // L11 (16-space indent!)
      "                return helper_fn(n) + (id as usize);", // L12
      "            }", // L13
      "            _ => {", // L14
      "                let b = BoxA { count: 3 };", // L15
      "                return b.count;", // L16
      "            }", // L17
      "        }", // L18
      "    }", // L19
      "    0", // L20
      "}", // L21
      "",
    ].join("\n");

    const integTestRs = [
      "use c80_v87_p2_rust::shard::{Pick, MAX_BATCH};", // L1
      "", // L2
      "#[test]", // L3
      "fn integration_uses_const_and_variant() {", // L4
      "    let p = Pick::Wait;", // L5
      "    assert!(matches!(p, Pick::Wait) && MAX_BATCH > 0);", // L6
      "}", // L7
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "c80_v87_p2_rust"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": libRs,
      "src/shard.rs": shardRs,
      "tests/integration_test.rs": integTestRs,
    });
    const shardAbs = canon(path.join(sb.ws, "src/shard.rs"));
    const envExtra = { CARGO_NET_OFFLINE: "true" };
    sb.envExtra = envExtra;

    // 1. pub(super) struct field via ::, ., and :line
    for (const target of [
      "src/shard.rs::ShardCore::seal_spare",
      "src/shard.rs::ShardCore.seal_spare",
      "src/shard.rs:13",
    ]) {
      const res = await runC80(["refs", target, "--wait-ready", "60000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
        timeoutMs: 120000,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir, envExtra);
      const { result, entries, windows } = assertRefsResultContract(res, {
        label: `4.1 Rust (${target})`,
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: 13,
      });
      assert.ok(result.totalWorkspaceRefs >= 2, `${target}: expected prod + test refs, got ${result.totalWorkspaceRefs}`);
      assert.ok(entries.some((e) => !e.isTest && displayRelPath(e.file, sb.ws) === "src/lib.rs"), `${target}: missing prod ref in src/lib.rs`);
      assert.ok(entries.some((e) => e.isTest && displayRelPath(e.file, sb.ws) === "src/shard.rs"), `${target}: missing #[cfg(test)] ref in src/shard.rs`);
      assert.ok(
        windows.some((w) => w.text.includes("                let n = core.seal_spare + MAX_BATCH;")),
        `${target}: verbatim 16-space Rust indent must be preserved`,
      );
    }

    // 2. --no-tests on seal_spare keeps prod ref and excludes #[cfg(test)] mod tests
    const sealNoTests = await runC80(["refs", "src/shard.rs::ShardCore::seal_spare", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { result: rSealNt, entries: eSealNt } = assertRefsResultContract(sealNoTests, {
      label: "4.1 Rust seal_spare --no-tests",
      workspaceRoot: sb.ws,
      expectedLang: "rust",
      targetFileAbs: shardAbs,
      targetDefLine: 13,
      expectNoTests: true,
    });
    assert.ok(rSealNt.filteredTestCount >= 1, `expected >= 1 excluded test ref, got ${rSealNt.filteredTestCount}`);
    assert.ok(eSealNt.some((e) => displayRelPath(e.file, sb.ws) === "src/lib.rs"));

    // 3. --no-tests on TestOnlyConfig::test_only_flag (only used inside #[cfg(test)] mod tests) -> provenZero: false!
    const testOnlyNt = await runC80(
      ["refs", "src/shard.rs::TestOnlyConfig::test_only_flag", "--no-tests", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    const { result: rTestOnly } = assertRefsResultContract(testOnlyNt, {
      label: "4.1 Rust test_only_flag --no-tests",
      workspaceRoot: sb.ws,
      expectedLang: "rust",
      targetFileAbs: shardAbs,
      targetDefLine: 21,
      expectNoTests: true,
    });
    assert.strictEqual(rTestOnly.totalWorkspaceRefs, 0);
    assert.strictEqual(rTestOnly.shownRefs, 0);
    assert.ok(rTestOnly.filteredTestCount >= 1);
    assert.strictEqual(rTestOnly.provenZero, false);
    assert.strictEqual(
      rTestOnly.unverifiedReason,
      `0 production refs (${rTestOnly.filteredTestCount} test ref(s) excluded by --no-tests)`,
    );

    // 4. Clean 0 refs on UnusedMetrics::unused_slot -> provenZero: true!
    const unusedRes = await runC80(["refs", "src/shard.rs::UnusedMetrics::unused_slot", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { result: rUnused } = assertRefsResultContract(unusedRes, {
      label: "4.1 Rust unused_slot",
      workspaceRoot: sb.ws,
      expectedLang: "rust",
      targetFileAbs: shardAbs,
      targetDefLine: 17,
    });
    assert.strictEqual(rUnused.totalWorkspaceRefs, 0);
    assert.strictEqual(rUnused.shownRefs, 0);
    assert.strictEqual(rUnused.provenZero, true);

    // 5. Enum variant Pick::Wait (prod + inline #[cfg(test)] + tests/integration_test.rs)
    const variantRes = await runC80(["refs", "src/shard.rs::Pick::Wait", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { entries: vEntries, windows: vWindows } = assertRefsResultContract(variantRes, {
      label: "4.1 Rust Pick::Wait",
      workspaceRoot: sb.ws,
      expectedLang: "rust",
      targetFileAbs: shardAbs,
      targetDefLine: 8,
    });
    assert.ok(vEntries.some((e) => !e.isTest && displayRelPath(e.file, sb.ws) === "src/lib.rs"));
    assert.ok(vEntries.some((e) => e.isTest && displayRelPath(e.file, sb.ws) === "tests/integration_test.rs"));
    assert.ok(vWindows.some((w) => w.text.includes("            Pick::Wait => {")));

    // 6. Const MAX_BATCH, type alias ShardId, struct ShardCore, and callable helper_fn
    for (const [sym, defLine] of [
      ["MAX_BATCH", 4],
      ["ShardId", 3],
      ["ShardCore", 12],
      ["helper_fn", 32],
    ]) {
      const symRes = await runC80(["refs", `src/shard.rs::${sym}`, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      const { result: rSym } = assertRefsResultContract(symRes, {
        label: `4.1 Rust ${sym}`,
        workspaceRoot: sb.ws,
        expectedLang: "rust",
        targetFileAbs: shardAbs,
        targetDefLine: defLine,
      });
      assert.ok(rSym.totalWorkspaceRefs >= 1, `Rust ${sym} expected >= 1 workspace ref`);
    }

    // 7. Ambiguous bare field `count` -> exit 2 ambiguous-symbol listing L25 and L29; qualified BoxA::count works!
    const ambigRes = await runC80(["refs", "src/shard.rs::count", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    assertAmbiguousRefusal(ambigRes, [25, 29], "4.1 Rust ambiguous count");

    const boxARes = await runC80(["refs", "src/shard.rs::BoxA::count", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { result: rBoxA } = assertRefsResultContract(boxARes, {
      label: "4.1 Rust BoxA::count",
      workspaceRoot: sb.ws,
      expectedLang: "rust",
      targetFileAbs: shardAbs,
      targetDefLine: 25,
    });
    assert.ok(rBoxA.totalWorkspaceRefs >= 1);
  });
});

test("Section 4.2 [Live Go CLI E2E via real gopls]: struct field (:: & .), cross-package const, *_test.go filtering, verbatim 3-tab indentation, and clean provenZero", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not installed in sandbox");
    return;
  }

  await withIsolatedWorkspace("live-go", async (sb) => {
    const configGo = [
      "package cfg", // L1
      "", // L2
      "const DefaultTimeout = 30", // L3
      "", // L4
      "type Config struct {", // L5
      "\tMaxRetries  int", // L6
      "\tUnusedLimit int", // L7
      "}", // L8
      "",
    ].join("\n");

    const runnerGo = [
      "package runner", // L1
      "", // L2
      'import "example.com/c80v87p2go/cfg"', // L3
      "", // L4
      "func Execute(c cfg.Config, active bool) int {", // L5
      "\tif active {", // L6
      "\t\tfor i := 0; i < 1; i++ {", // L7
      "\t\t\treturn c.MaxRetries + cfg.DefaultTimeout", // L8 (3-tab indent!)
      "\t\t}", // L9
      "\t}", // L10
      "\treturn 0", // L11
      "}", // L12
      "",
    ].join("\n");

    const runnerTestGo = [
      "package runner", // L1
      "", // L2
      "import (", // L3
      '\t"testing"', // L4
      '\t"example.com/c80v87p2go/cfg"', // L5
      ")", // L6
      "", // L7
      "func TestExecute(t *testing.T) {", // L8
      "\tc := cfg.Config{MaxRetries: 4}", // L9
      "\tif Execute(c, true) != c.MaxRetries+cfg.DefaultTimeout {", // L10
      '\t\tt.Fatal("mismatch")', // L11
      "\t}", // L12
      "}", // L13
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "go.mod": "module example.com/c80v87p2go\n\ngo 1.21\n",
      "cfg/config.go": configGo,
      "runner/runner.go": runnerGo,
      "runner/runner_test.go": runnerTestGo,
    });
    const configAbs = canon(path.join(sb.ws, "cfg/config.go"));
    const envExtra = { GOPROXY: "off", GOWORK: "off" };
    sb.envExtra = envExtra;

    // 1. Struct field via ::, ., and :line
    for (const target of [
      "cfg/config.go::Config::MaxRetries",
      "cfg/config.go::Config.MaxRetries",
      "cfg/config.go:6",
    ]) {
      const res = await runC80(["refs", target, "--wait-ready", "45000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
        timeoutMs: 90000,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir, envExtra);
      const { result, entries, windows } = assertRefsResultContract(res, {
        label: `4.2 Go (${target})`,
        workspaceRoot: sb.ws,
        expectedLang: "go",
        targetFileAbs: configAbs,
        targetDefLine: 6,
      });
      assert.ok(result.totalWorkspaceRefs >= 2);
      assert.ok(entries.some((e) => !e.isTest && displayRelPath(e.file, sb.ws) === "runner/runner.go"));
      assert.ok(entries.some((e) => e.isTest && displayRelPath(e.file, sb.ws) === "runner/runner_test.go"));
      assert.ok(
        windows.some((w) => w.text.includes("\t\t\treturn c.MaxRetries + cfg.DefaultTimeout")),
        `${target}: Go 3-tab indentation must be preserved byte-for-byte`,
      );
    }

    // 2. Cross-package const + --no-tests
    const constRes = await runC80(["refs", "cfg/config.go::DefaultTimeout", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { entries: cEntries } = assertRefsResultContract(constRes, {
      label: "4.2 Go DefaultTimeout",
      workspaceRoot: sb.ws,
      expectedLang: "go",
      targetFileAbs: configAbs,
      targetDefLine: 3,
    });
    assert.ok(cEntries.some((e) => !e.isTest && displayRelPath(e.file, sb.ws) === "runner/runner.go"));
    assert.ok(cEntries.some((e) => e.isTest && displayRelPath(e.file, sb.ws) === "runner/runner_test.go"));

    const constNt = await runC80(["refs", "cfg/config.go::DefaultTimeout", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { result: rConstNt } = assertRefsResultContract(constNt, {
      label: "4.2 Go DefaultTimeout --no-tests",
      workspaceRoot: sb.ws,
      expectedLang: "go",
      targetFileAbs: configAbs,
      targetDefLine: 3,
      expectNoTests: true,
    });
    assert.ok(rConstNt.filteredTestCount >= 1);
    assert.strictEqual(rConstNt.totalWorkspaceRefs, 1);

    // 3. Clean 0 refs on Config::UnusedLimit -> provenZero: true
    const unusedGo = await runC80(["refs", "cfg/config.go::Config::UnusedLimit", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    const { result: rUnusedGo } = assertRefsResultContract(unusedGo, {
      label: "4.2 Go UnusedLimit",
      workspaceRoot: sb.ws,
      expectedLang: "go",
      targetFileAbs: configAbs,
      targetDefLine: 7,
    });
    assert.strictEqual(rUnusedGo.totalWorkspaceRefs, 0);
    assert.strictEqual(rUnusedGo.provenZero, true);
  });
});

test("Section 4.3 [Live TypeScript CLI E2E via real TsLsExtractor]: interface property (:: & .), literal union type alias, const, .test.ts filtering & provenZero honesty, verbatim 12-space indent, and --root from external cwd", async () => {
  await withIsolatedWorkspace("live-ts", async (sb) => {
    linkTypeScript(sb.ws);

    const typesTs = [
      'export type Mode = "fast" | "safe" | "strict";', // L1
      "export const DEFAULT_PORT = 8080;", // L2
      "", // L3
      "export interface Options {", // L4
      "  readonly timeoutMs: number;", // L5
      "  readonly unusedFlag?: boolean;", // L6
      "  readonly testOnlyOption?: string;", // L7
      "}", // L8
      "",
    ].join("\n");

    const engineTs = [
      'import type { Mode, Options } from "./types";', // L1
      'import { DEFAULT_PORT } from "./types";', // L2
      "", // L3
      "export function startEngine(mode: Mode, opts: Options, active: boolean): number {", // L4
      "    if (active) {", // L5
      "        if (mode === \"fast\") {", // L6
      "            return opts.timeoutMs + DEFAULT_PORT;", // L7 (12-space indent!)
      "        }", // L8
      "    }", // L9
      "    return 0;", // L10
      "}", // L11
      "",
    ].join("\n");

    const engineTestTs = [
      'import { startEngine } from "./engine";', // L1
      'import type { Mode, Options } from "./types";', // L2
      "", // L3
      "export function testStartEngine(): number {", // L4
      '  const mode: Mode = "fast";', // L5
      '  const opts: Options = { timeoutMs: 250, testOnlyOption: "probe" };', // L6
      "  return startEngine(mode, opts, true) + (opts.testOnlyOption ? 1 : 0);", // L7
      "}", // L8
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
      "src/types.ts": typesTs,
      "src/engine.ts": engineTs,
      "src/engine.test.ts": engineTestTs,
    });
    const typesAbs = canon(path.join(sb.ws, "src/types.ts"));

    // 1. Interface property via ::, ., and :line
    for (const target of [
      "src/types.ts::Options::timeoutMs",
      "src/types.ts::Options.timeoutMs",
      "src/types.ts:5",
    ]) {
      const res = await runC80(["refs", target, "--wait-ready", "30000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      const { result, entries, windows } = assertRefsResultContract(res, {
        label: `4.3 TS (${target})`,
        workspaceRoot: sb.ws,
        expectedLang: "typescript",
        targetFileAbs: typesAbs,
        targetDefLine: 5,
      });
      assert.ok(result.totalWorkspaceRefs >= 2);
      assert.ok(entries.some((e) => !e.isTest && displayRelPath(e.file, sb.ws) === "src/engine.ts"));
      assert.ok(entries.some((e) => e.isTest && displayRelPath(e.file, sb.ws) === "src/engine.test.ts"));
      assert.ok(
        windows.some((w) => w.text.includes("            return opts.timeoutMs + DEFAULT_PORT;")),
        `${target}: verbatim 12-space TS indent must be preserved`,
      );
    }

    // 2. Literal union type alias `Mode` & const `DEFAULT_PORT`
    const modeRes = await runC80(["refs", "src/types.ts::Mode", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    const { entries: modeEntries } = assertRefsResultContract(modeRes, {
      label: "4.3 TS literal union Mode",
      workspaceRoot: sb.ws,
      expectedLang: "typescript",
      targetFileAbs: typesAbs,
      targetDefLine: 1,
    });
    assert.ok(modeEntries.some((e) => !e.isTest && displayRelPath(e.file, sb.ws) === "src/engine.ts"));
    assert.ok(modeEntries.some((e) => e.isTest && displayRelPath(e.file, sb.ws) === "src/engine.test.ts"));

    const portRes = await runC80(["refs", "src/types.ts::DEFAULT_PORT", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    const { result: rPort } = assertRefsResultContract(portRes, {
      label: "4.3 TS DEFAULT_PORT",
      workspaceRoot: sb.ws,
      expectedLang: "typescript",
      targetFileAbs: typesAbs,
      targetDefLine: 2,
    });
    assert.ok(rPort.totalWorkspaceRefs >= 1);

    // 3. --no-tests on Options::testOnlyOption -> provenZero: false + exact unverifiedReason!
    const testOnlyTs = await runC80(["refs", "src/types.ts::Options::testOnlyOption", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    const { result: rToTs } = assertRefsResultContract(testOnlyTs, {
      label: "4.3 TS testOnlyOption --no-tests",
      workspaceRoot: sb.ws,
      expectedLang: "typescript",
      targetFileAbs: typesAbs,
      targetDefLine: 7,
      expectNoTests: true,
    });
    assert.strictEqual(rToTs.totalWorkspaceRefs, 0);
    assert.strictEqual(rToTs.shownRefs, 0);
    assert.ok(rToTs.filteredTestCount >= 1);
    assert.strictEqual(rToTs.provenZero, false);
    assert.strictEqual(
      rToTs.unverifiedReason,
      `0 production refs (${rToTs.filteredTestCount} test ref(s) excluded by --no-tests)`,
    );

    // 4. Clean 0 refs on Options::unusedFlag -> provenZero: true
    const unusedTs = await runC80(["refs", "src/types.ts::Options::unusedFlag", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    const { result: rUnusedTs } = assertRefsResultContract(unusedTs, {
      label: "4.3 TS unusedFlag",
      workspaceRoot: sb.ws,
      expectedLang: "typescript",
      targetFileAbs: typesAbs,
      targetDefLine: 6,
    });
    assert.strictEqual(rUnusedTs.totalWorkspaceRefs, 0);
    assert.strictEqual(rUnusedTs.provenZero, true);

    // 5. External cwd with `--root <ws>` resolves workspace-relative target cleanly!
    const extRes = await runC80(["refs", "src/types.ts::Options::timeoutMs", "--root", sb.ws, "--json"], {
      cwd: os.tmpdir(),
      runtimeDir: sb.runtimeDir,
    });
    assertRefsResultContract(extRes, {
      label: "4.3 TS --root from external cwd",
      workspaceRoot: sb.ws,
      expectedLang: "typescript",
      targetFileAbs: typesAbs,
      targetDefLine: 5,
    });
  });
});

test("Section 4.4 [Live Python CLI E2E via real pyright-langserver]: class attribute (:: & .), module constant, test_*.py filtering, verbatim 16-space indentation, and clean provenZero", async (t) => {
  if (!hasBinary("pyright-langserver", PATH_WITH_BIN)) {
    t.skip("pyright-langserver not installed in sandbox");
    return;
  }

  await withIsolatedWorkspace("live-py", async (sb) => {
    const workerPy = [
      "MODULE_LIMIT: int = 128", // L1
      "", // L2
      "class Worker:", // L3
      "    max_jobs: int = 8", // L4
      "    unused_attr: int = 0", // L5
      "",
    ].join("\n");

    const pipelinePy = [
      "from worker import MODULE_LIMIT, Worker", // L1
      "", // L2
      "def run_jobs(items: list[int], enabled: bool) -> int:", // L3
      "    total = 0", // L4
      "    if enabled:", // L5
      "        for item in items:", // L6
      "            if item > 0:", // L7
      "                total += Worker.max_jobs + MODULE_LIMIT", // L8 (16-space indent!)
      "    return total", // L9
      "",
    ].join("\n");

    const testPipelinePy = [
      "from pipeline import run_jobs", // L1
      "from worker import MODULE_LIMIT, Worker", // L2
      "", // L3
      "def test_worker_jobs() -> None:", // L4
      "    expected = Worker.max_jobs + MODULE_LIMIT", // L5
      "    assert run_jobs([1], True) == expected", // L6
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
      "worker.py": workerPy,
      "pipeline.py": pipelinePy,
      "test_pipeline.py": testPipelinePy,
    });
    const workerAbs = canon(path.join(sb.ws, "worker.py"));

    // 1. Class attribute via ::, ., and :line
    for (const target of [
      "worker.py::Worker::max_jobs",
      "worker.py::Worker.max_jobs",
      "worker.py:4",
    ]) {
      const res = await runC80(["refs", target, "--wait-ready", "45000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 90000,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      const { result, entries, windows } = assertRefsResultContract(res, {
        label: `4.4 Python (${target})`,
        workspaceRoot: sb.ws,
        expectedLang: "python",
        targetFileAbs: workerAbs,
        targetDefLine: 4,
      });
      assert.ok(result.totalWorkspaceRefs >= 2);
      assert.ok(entries.some((e) => !e.isTest && displayRelPath(e.file, sb.ws) === "pipeline.py"));
      assert.ok(entries.some((e) => e.isTest && displayRelPath(e.file, sb.ws) === "test_pipeline.py"));
      assert.ok(
        windows.some((w) => w.text.includes("                total += Worker.max_jobs + MODULE_LIMIT")),
        `${target}: verbatim 16-space Python indent must be preserved`,
      );
    }

    // 2. Module constant + --no-tests
    const constPy = await runC80(["refs", "worker.py::MODULE_LIMIT", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    const { entries: pyConstEntries } = assertRefsResultContract(constPy, {
      label: "4.4 Python MODULE_LIMIT",
      workspaceRoot: sb.ws,
      expectedLang: "python",
      targetFileAbs: workerAbs,
      targetDefLine: 1,
    });
    assert.ok(pyConstEntries.some((e) => !e.isTest && displayRelPath(e.file, sb.ws) === "pipeline.py"));
    assert.ok(pyConstEntries.some((e) => e.isTest && displayRelPath(e.file, sb.ws) === "test_pipeline.py"));

    const pyNt = await runC80(["refs", "worker.py::Worker::max_jobs", "--no-tests", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    const { result: rPyNt } = assertRefsResultContract(pyNt, {
      label: "4.4 Python max_jobs --no-tests",
      workspaceRoot: sb.ws,
      expectedLang: "python",
      targetFileAbs: workerAbs,
      targetDefLine: 4,
      expectNoTests: true,
    });
    assert.ok(rPyNt.filteredTestCount >= 1);
    assert.strictEqual(rPyNt.totalWorkspaceRefs, 1);

    // 3. Clean 0 refs on Worker::unused_attr -> provenZero: true
    const unusedPy = await runC80(["refs", "worker.py::Worker::unused_attr", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    const { result: rUnusedPy } = assertRefsResultContract(unusedPy, {
      label: "4.4 Python unused_attr",
      workspaceRoot: sb.ws,
      expectedLang: "python",
      targetFileAbs: workerAbs,
      targetDefLine: 5,
    });
    assert.strictEqual(rUnusedPy.totalWorkspaceRefs, 0);
    assert.strictEqual(rUnusedPy.provenZero, true);
  });
});

// ===========================================================================
// SECTION 5: `c80 stats` Integration for `c80 refs`
// ===========================================================================

test("Section 5.1 [Live TS CLI E2E]: c80 refs records byCommand.refs, totalCalls, exact outBytes, shellCapExceeded, errorCode, and multi-actor attribution in c80 stats", async () => {
  await withIsolatedWorkspace("stats-refs", async (sb) => {
    linkTypeScript(sb.ws);

    const pad = "p".repeat(160);
    const fanoutLines = [
      'import { HOT_KEY } from "./defs";',
      "export function fanout(): number {",
      "  let acc = 0;",
    ];
    for (let i = 0; i < 30; i += 1) {
      const idx = String(i).padStart(2, "0");
      fanoutLines.push(`  // pre_${idx}_${pad}`);
      fanoutLines.push(`  acc += HOT_KEY + ${i}; // hit_${idx}_${pad}`);
      fanoutLines.push(`  // post_${idx}_${pad}`);
      fanoutLines.push("");
      fanoutLines.push(`  // gap_${idx}`);
    }
    fanoutLines.push("  return acc;", "}", "");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src"],
        },
        null,
        2,
      ),
      "src/defs.ts": "export const SMALL_KEY = 7;\nexport const HOT_KEY = 99;\n",
      "src/use.ts": 'import { SMALL_KEY } from "./defs";\nexport function readSmall(): number { return SMALL_KEY; }\n',
      "src/fanout.ts": fanoutLines.join("\n"),
    });

    // Call 1: ok JSON (actor alpha)
    const c1 = await runC80(["refs", "src/defs.ts::SMALL_KEY", "--wait-ready", "30000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "refs-agent-alpha" },
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(c1.status, 0, `c1 failed: ${c1.stdout}\n${c1.stderr}`);
    const b1 = Buffer.byteLength(c1.stdout, "utf8");
    assert.ok(b1 < SHELL_CAP_BYTES);

    // Call 2: ok text (actor beta)
    const c2 = await runC80(["refs", "src/defs.ts::SMALL_KEY"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "refs-agent-beta" },
    });
    assert.strictEqual(c2.status, 0, `c2 failed: ${c2.stderr}`);
    const b2 = Buffer.byteLength(c2.stdout, "utf8");
    assert.ok(b2 < SHELL_CAP_BYTES);

    // Call 3: not-found refusal (actor beta)
    const c3 = await runC80(["refs", "src/defs.ts::MISSING_CONST", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "refs-agent-beta" },
    });
    assertRefusal(c3, "5.1 c3 not-found", "not-found", "refs");
    const b3 = Buffer.byteLength(c3.stdout, "utf8");

    // Call 4: large --budget 0 text output (> 10,240 bytes -> shellCapExceeded: true, actor alpha)
    const c4 = await runC80(["refs", "src/defs.ts::HOT_KEY", "--budget", "0", "--max-refs", "40"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "refs-agent-alpha" },
    });
    assert.strictEqual(c4.status, 0, `c4 failed: ${c4.stderr}`);
    const b4 = Buffer.byteLength(c4.stdout, "utf8");
    assert.ok(b4 > SHELL_CAP_BYTES, `rig sanity: c4 output must exceed ${SHELL_CAP_BYTES} bytes, got ${b4}`);

    const statsRes = await runC80(["stats", "--recent", "10", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statsRes.status, 0, `c80 stats failed: ${statsRes.stdout}\n${statsRes.stderr}`);
    assertValidEnvelope(statsRes, "5.1 stats", "stats");
    const st = statsRes.json.result;

    assert.strictEqual(st.running, true);
    assert.strictEqual(st.totalCalls, 4);
    assert.strictEqual(st.okCalls, 3);
    assert.strictEqual(st.errorCalls, 1);
    assert.strictEqual(st.diagnosticsCalls, 0);
    assert.strictEqual(st.totalOutputBytes, b1 + b2 + b3 + b4);
    assert.strictEqual(st.shellTruncatedCalls, 1);

    assert.ok(st.byCommand.refs, `stats.byCommand must record "refs": ${JSON.stringify(st.byCommand)}`);
    assert.strictEqual(st.byCommand.refs.calls, 4);
    assert.strictEqual(st.byCommand.refs.okCalls, 3);
    assert.strictEqual(st.byCommand.refs.errorCalls, 1);
    assert.strictEqual(st.byCommand.refs.totalOutputBytes, b1 + b2 + b3 + b4);
    assert.strictEqual(st.byCommand.refs.shellTruncatedCalls, 1);

    assert.strictEqual(st.byActor["refs-agent-alpha"]?.byCommand?.refs, 2);
    assert.strictEqual(st.byActor["refs-agent-beta"]?.byCommand?.refs, 2);
    assert.strictEqual(st.byErrorCode["not-found"], 1);
    assert.ok((st.byLanguage.typescript?.calls ?? 0) >= 3);

    assert.ok(Array.isArray(st.recent) && st.recent.length === 4);
    assert.ok(st.recent.every((ev) => ev.command === "refs"));
    assert.deepStrictEqual(
      st.recent.map((ev) => [ev.actor, ev.ok, ev.outBytes, ev.shellCapExceeded]),
      [
        ["refs-agent-alpha", true, b1, false],
        ["refs-agent-beta", true, b2, false],
        ["refs-agent-beta", false, b3, false],
        ["refs-agent-alpha", true, b4, true],
      ],
    );
    for (const ev of st.recent) {
      if (typeof ev.target === "string") {
        assert.ok(!ev.target.includes(sb.ws), `stats target must be workspace-relative, got ${JSON.stringify(ev.target)}`);
      }
    }
  });
});
