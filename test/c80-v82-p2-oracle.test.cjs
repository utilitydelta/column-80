"use strict";

// Blind Oracle contract tests for session-v82 Phase 2:
//   Headless Call Hierarchy, `reachResolver`, `surfaceRelevance`, and `c80 callers`.
//
// Black-box only. Nothing here reads src/**. CLI tests drive the built
// `node dist/c80.cjs callers ...` bundle against self-contained throwaway
// fixtures across TypeScript, Rust, Go, and Python, plus deterministic fake
// stdio `gopls` shims for epistemic `provenZero` fault injection and zero-hop
// `--reach` verification. The `orderSurfaceByRelevance` contract test loads
// only the public export through `test/.blind-util.cjs`'s `bundleCore`.
//
// Bound strictly to session-v82/goal.md ("Hard Constraints", "Frozen Wire & CLI
// Contract -> 2. New c80 callers Contract", and "Phase 2 -> Blind Oracle Tests"):
//   1. `c80 callers` live fixtures across TypeScript, Rust, Go, and Python:
//      a. Multi-file callers (2 callers across 2 files): exact CallersResult,
//         CallerEntry fields (1-based line, column, callerDefLine, inWorkspace,
//         snippet matching disk), blastCount >= 2, provenZero: false, text format.
//      b. Unused private/helper function: callers: [], blastCount: 0,
//         provenZero: true, truncated: false, text `0 callers (provenZero)`.
//      c. Type/method addressing (`file::Class.method` TS/Py, `file::Type::method`
//         Rust, `file::method` Go) AND `file:<line>` 1-based fallback.
//      d. Missing symbol / missing file / unsupported language / invalid usage
//         refusals: exit 2, exact error.code, NEVER `provenZero: true`.
//   2. Epistemic `provenZero` honesty:
//      - `--max-callers 1` on a 2-caller target -> truncated: true, provenZero: false.
//      - Fake `gopls` positive control (`clean-zero`) -> provenZero: true.
//      - Fake `gopls` without `callHierarchyProvider` -> exit 0, callers: [],
//        provenZero: false, non-empty `unverifiedReason`, text `0 callers (unverified: ...)`.
//      - Fake `gopls` failing `callHierarchy/incomingCalls` (-32603) -> exit 0,
//        callers: [], provenZero: false, non-empty `unverifiedReason`.
//   3. Workspace-only `--usages` invariant:
//      - External sibling dir (`../ws-external/outside.ts`, also catching missing
//        path-separator `startsWith(root)` bugs) included in tsconfig.json so TS
//        references() genuinely sees it; 100% of `result.usages` stay strictly
//        inside `canonicalRoot(ws)`, zero external leaks in JSON or text mode;
//        omitted when `--usages` is absent.
//   4. Opt-in `--reach`:
//      - Live TS fixture: omitted when `--reach` is absent; direct workspace
//        callees with exact `{ name, file, line, signature }` + `--- reach ---`
//        when `--reach` is passed.
//      - Fake `gopls` wire proof: zero `textDocument/definition` requests when
//        `--reach` is omitted; `>= 1` definition requests + callee entry when
//        `--reach` is passed.
//   5. `orderSurfaceByRelevance` multi-language contract test:
//      - Ranks relevant members first across Rust, TypeScript, Go, Python, C#,
//        and subset member headers, while preserving surrounding blocks,
//        fences, purity, empty-context identity, and line permutation.
//
// Isolation: every CLI/daemon suite creates a fresh 0700 C80_RUNTIME_DIR via
// fs.realpathSync(fs.mkdtempSync(...)), pins C80_IDLE_MS=600000, stops its
// daemon via `c80 stop --root ...`, and test.after kills any surviving tracked
// PIDs (daemons and fake LSPs) so ZERO orphans remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const PYRIGHT_PKG_DIR = path.join(REPO_ROOT, "node_modules", "pyright");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs.
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();
const bundleCleanups = [];

function hasBinary(name) {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
    `fixture bug: expected exactly 1 line matching ${pattern}, found ${matches.length} (${matches.join(", ")})`
  );
  return matches[0];
}

function diskLineAt(absFile, oneBasedLine) {
  const lines = fs.readFileSync(absFile, "utf8").split(/\r?\n/);
  assert.ok(
    oneBasedLine >= 1 && oneBasedLine <= lines.length,
    `fixture bug: line ${oneBasedLine} out of range for ${absFile} (${lines.length} lines)`
  );
  return lines[oneBasedLine - 1];
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initGitRepo(dir) {
  const gitInit = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (gitInit.status !== 0) {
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
    process.platform === "win32" ? "junction" : "dir"
  );
}

function isInsideRoot(candidatePath, canonicalWorkspaceRoot) {
  const realCandidate = fs.realpathSync(candidatePath);
  return (
    realCandidate === canonicalWorkspaceRoot ||
    realCandidate.startsWith(canonicalWorkspaceRoot + path.sep)
  );
}

function readPidLog(pidLogPath) {
  if (!pidLogPath || !fs.existsSync(pidLogPath)) return [];
  return fs
    .readFileSync(pidLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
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
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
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
      }
    }
  } catch {
    // best-effort pid tracking
  }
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

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  for (const pidLog of sb.pidLogs) {
    for (const pid of readPidLog(pidLog)) trackedPids.add(pid);
  }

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
  for (const dir of sb.extraDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withIsolatedWorkspace(tag, fn, opts = {}) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN} (run npm run build:cli)`);

  // Keep socket path well under 100 bytes (macOS 104 / Linux 108 sun_path limits).
  const runtimeDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80p2-${tag}-rt-`))
  );
  fs.chmodSync(runtimeDir, 0o700);

  let ws;
  const extraDirs = [];
  if (opts.parentWithSibling) {
    const parentDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), `c80p2-${tag}-p-`))
    );
    ws = path.join(parentDir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    ws = fs.realpathSync(ws);
    extraDirs.push(parentDir);
  } else {
    ws = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), `c80p2-${tag}-ws-`))
    );
  }
  initGitRepo(ws);

  const sb = {
    runtimeDir,
    ws,
    parentDir: opts.parentWithSibling ? path.dirname(ws) : null,
    extraRoots: [],
    extraDirs,
    pidLogs: [],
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
  for (const fn of bundleCleanups.splice(0)) {
    try {
      fn();
    } catch {
      // best effort
    }
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
  await sleep(50);
});

// ---------------------------------------------------------------------------
// Shared contract assertion helpers for `c80 callers`.
// ---------------------------------------------------------------------------

function assertValidCallersEnvelope(res, label) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: JSON envelope must be an object`);
  assert.strictEqual(
    res.json.command,
    "callers",
    `${label}: envelope.command must be "callers", got ${JSON.stringify(res.json.command)}`
  );
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be an object`);
  assert.strictEqual(
    typeof res.json.meta.workspaceRoot,
    "string",
    `${label}: envelope.meta.workspaceRoot must be a string`
  );
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: envelope.meta.warnings must be an array`);
}

function assertCallersBaseResult(r, opts) {
  const {
    label,
    ws,
    expectedSymbolIncludes,
    expectedFileRel,
    expectedLine,
    expectedLanguageId,
    expectedProvenZero,
    expectedTruncated,
    expectUsages = false,
    expectReach = false,
  } = opts;

  assert.ok(r && typeof r === "object", `${label}: result must be an object`);
  assert.strictEqual(typeof r.symbol, "string", `${label}: result.symbol must be a string`);
  assert.ok(r.symbol.trim().length > 0, `${label}: result.symbol must be non-empty`);
  if (expectedSymbolIncludes) {
    assert.ok(
      r.symbol.includes(expectedSymbolIncludes),
      `${label}: result.symbol must contain ${JSON.stringify(expectedSymbolIncludes)}, got ${JSON.stringify(r.symbol)}`
    );
  }

  assert.strictEqual(typeof r.file, "string", `${label}: result.file must be a string`);
  assert.ok(path.isAbsolute(r.file), `${label}: result.file must be absolute, got ${JSON.stringify(r.file)}`);
  const expectedAbs = fs.realpathSync(path.join(ws, expectedFileRel));
  assert.strictEqual(
    fs.realpathSync(r.file),
    expectedAbs,
    `${label}: result.file must resolve to ${expectedAbs}, got ${JSON.stringify(r.file)}`
  );

  assert.strictEqual(
    Number.isInteger(r.line),
    true,
    `${label}: result.line must be a 1-based integer, got ${JSON.stringify(r.line)}`
  );
  assert.strictEqual(
    r.line,
    expectedLine,
    `${label}: result.line must equal exact 1-based target def line ${expectedLine}, got ${r.line}`
  );

  assert.strictEqual(
    r.languageId,
    expectedLanguageId,
    `${label}: result.languageId must be ${JSON.stringify(expectedLanguageId)}, got ${JSON.stringify(r.languageId)}`
  );

  assert.ok(Array.isArray(r.callers), `${label}: result.callers must be an array`);
  assert.strictEqual(
    Number.isInteger(r.blastCount),
    true,
    `${label}: result.blastCount must be an integer, got ${JSON.stringify(r.blastCount)}`
  );
  assert.strictEqual(
    r.provenZero,
    expectedProvenZero,
    `${label}: result.provenZero must be ${expectedProvenZero}, got ${JSON.stringify(r.provenZero)} (unverifiedReason=${JSON.stringify(r.unverifiedReason)})`
  );
  assert.strictEqual(
    r.truncated,
    expectedTruncated,
    `${label}: result.truncated must be ${expectedTruncated}, got ${JSON.stringify(r.truncated)}`
  );

  if (expectedProvenZero === true) {
    assert.strictEqual(
      r.unverifiedReason,
      undefined,
      `${label}: result.unverifiedReason must be omitted when provenZero is true, got ${JSON.stringify(r.unverifiedReason)}`
    );
  } else if (r.callers.length === 0) {
    assert.strictEqual(
      typeof r.unverifiedReason,
      "string",
      `${label}: result.unverifiedReason must be a non-empty string when provenZero is false and callers is empty, got ${JSON.stringify(r.unverifiedReason)}`
    );
    assert.ok(
      r.unverifiedReason.trim().length > 0,
      `${label}: result.unverifiedReason must be non-empty when provenZero is false and callers is empty`
    );
  }

  if (!expectUsages) {
    assert.strictEqual(
      r.usages,
      undefined,
      `${label}: result.usages must be omitted when --usages is not passed, got ${JSON.stringify(r.usages)}`
    );
  } else {
    assert.ok(Array.isArray(r.usages), `${label}: result.usages must be an array when --usages is passed`);
  }

  if (!expectReach) {
    assert.strictEqual(
      r.reach,
      undefined,
      `${label}: result.reach must be omitted when --reach is not passed, got ${JSON.stringify(r.reach)}`
    );
  } else {
    assert.ok(Array.isArray(r.reach), `${label}: result.reach must be an array when --reach is passed`);
  }
}

function assertCallerEntriesValid(callers, ws, label) {
  for (const [idx, c] of callers.entries()) {
    const tag = `${label} caller[${idx}]`;
    assert.ok(c && typeof c === "object", `${tag}: must be an object`);
    assert.strictEqual(typeof c.name, "string", `${tag}: name must be string`);
    assert.ok(c.name.trim().length > 0, `${tag}: name must be non-empty`);
    assert.strictEqual(typeof c.file, "string", `${tag}: file must be string`);
    assert.ok(path.isAbsolute(c.file), `${tag}: file must be absolute, got ${JSON.stringify(c.file)}`);
    assert.strictEqual(Number.isInteger(c.line) && c.line >= 1, true, `${tag}: line must be 1-based integer, got ${JSON.stringify(c.line)}`);
    assert.strictEqual(Number.isInteger(c.column) && c.column >= 1, true, `${tag}: column must be 1-based integer, got ${JSON.stringify(c.column)}`);
    assert.strictEqual(
      Number.isInteger(c.callerDefLine) && c.callerDefLine >= 1,
      true,
      `${tag}: callerDefLine must be 1-based integer, got ${JSON.stringify(c.callerDefLine)}`
    );
    assert.strictEqual(typeof c.inWorkspace, "boolean", `${tag}: inWorkspace must be boolean`);
    assert.strictEqual(typeof c.snippet, "string", `${tag}: snippet must be string`);
    const diskLine = diskLineAt(c.file, c.line);
    assert.strictEqual(
      c.snippet,
      diskLine.trim(),
      `${tag}: snippet must equal trimmed disk line ${c.file}:${c.line}`
    );
    assert.ok(
      c.column <= diskLine.length + 1,
      `${tag}: 1-based column ${c.column} exceeds line length ${diskLine.length} for ${JSON.stringify(diskLine)}`
    );
    if (c.inWorkspace) {
      assert.strictEqual(
        isInsideRoot(c.file, ws),
        true,
        `${tag}: inWorkspace=true entry ${c.file} must be inside ${ws}`
      );
    }
  }
}

function assertExpectedCallerPresent(callers, ws, expected, label) {
  const expectedAbs = fs.realpathSync(path.join(ws, expected.fileRel));
  const match = callers.find((c) => {
    try {
      return fs.realpathSync(c.file) === expectedAbs && c.line === expected.callLine;
    } catch {
      return false;
    }
  });
  assert.ok(
    match,
    `${label}: missing expected caller at ${expected.fileRel}:${expected.callLine} (${expected.name}); got callers=${JSON.stringify(callers)}`
  );
  assert.ok(
    match.name.includes(expected.name),
    `${label}: caller at ${expected.fileRel}:${expected.callLine} must include name ${JSON.stringify(expected.name)}, got ${JSON.stringify(match.name)}`
  );
  assert.strictEqual(
    match.callerDefLine,
    expected.defLine,
    `${label}: caller ${expected.name} callerDefLine must be exact 1-based line ${expected.defLine}, got ${match.callerDefLine}`
  );
  assert.notStrictEqual(
    match.line,
    match.callerDefLine,
    `${label}: fixture invariant: call site line (${match.line}) must differ from callerDefLine (${match.callerDefLine})`
  );
  assert.strictEqual(match.inWorkspace, true, `${label}: caller ${expected.name} must have inWorkspace: true`);
  assert.ok(
    match.column >= 2,
    `${label}: indented call site ${expected.name} must have 1-based column >= 2, got ${match.column}`
  );
  const expectedSnippet = diskLineAt(expectedAbs, expected.callLine).trim();
  assert.strictEqual(
    match.snippet,
    expectedSnippet,
    `${label}: caller ${expected.name} snippet must match trimmed call-site line from disk`
  );
  return match;
}

function assertCallersTextHeader(stdout, r, targetRel, label) {
  const firstLine = (stdout || "").split(/\r?\n/).find((l) => l.trim().length > 0) || "";
  const re = new RegExp(
    `^${escapeRegExp(r.symbol)} \\(${escapeRegExp(r.languageId)}\\) in (?:${escapeRegExp(r.file)}|${escapeRegExp(targetRel)}):${r.line}$`
  );
  assert.match(
    firstLine.trim(),
    re,
    `${label}: text header must render "<symbol> (<languageId>) in <file>:<line>", got ${JSON.stringify(firstLine)}\nfull stdout:\n${stdout}`
  );
}

function assertCallersTextRows(stdout, ws, callers, label) {
  const lines = (stdout || "").split(/\r?\n/);
  for (const c of callers) {
    const rel = path.relative(ws, fs.realpathSync(c.file)).split(path.sep).join("/");
    const rowRe = new RegExp(
      `^  (?:${escapeRegExp(c.file)}|${escapeRegExp(rel)}):${c.line}  +${escapeRegExp(c.name)}  +\\| ${escapeRegExp(c.snippet)}$`
    );
    const found = lines.some((l) => rowRe.test(l));
    assert.ok(
      found,
      `${label}: text output missing formatted caller line "  <file>:${c.line}  ${c.name}  | ${c.snippet}"\nfull stdout:\n${stdout}`
    );
  }
}

function assertCallersRefusal(res, expectedCode, label) {
  assert.strictEqual(
    res.status,
    2,
    `${label}: expected exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assertValidCallersEnvelope(res, label);
  assert.strictEqual(res.json.ok, false, `${label}: envelope.ok must be false`);
  assert.strictEqual(
    res.json.result,
    undefined,
    `${label}: refusal envelope must NOT carry result (never fake provenZero), got ${JSON.stringify(res.json.result)}`
  );
  assert.ok(res.json.error && typeof res.json.error === "object", `${label}: envelope.error must be present`);
  assert.strictEqual(
    res.json.error.code,
    expectedCode,
    `${label}: error.code must be ${JSON.stringify(expectedCode)}, got ${JSON.stringify(res.json.error)}`
  );
  assert.ok(
    String(res.json.error.message || "").trim().length > 0,
    `${label}: error.message must be non-empty`
  );
}

// ---------------------------------------------------------------------------
// Deterministic fake stdio `gopls` server for epistemic honesty & --reach wire
// proofs (pure black-box: spawned by real c80d from prepended PATH).
//
// Env knobs:
//   FAKE_GOPLS_MODE:
//     - "clean-zero"     : advertises callHierarchyProvider: true,
//                          prepareCallHierarchy succeeds, incomingCalls -> [].
//     - "no-capability"  : omits callHierarchyProvider from initialize; if
//                          prepareCallHierarchy is called anyway, returns -32601.
//     - "incoming-error" : advertises callHierarchyProvider: true,
//                          prepareCallHierarchy succeeds, incomingCalls -> -32603.
//   FAKE_GOPLS_PID_LOG    : appends process.pid on startup.
//   FAKE_GOPLS_METHOD_LOG : appends every received LSP method name (one per line).
// ---------------------------------------------------------------------------

const FAKE_GOPLS_SCRIPT = `#!${process.execPath}
"use strict";
const fs = require("fs");
const { fileURLToPath } = require("url");

if (process.argv.includes("version")) {
  process.stdout.write("golang.org/x/tools/gopls v0.16.0\\n");
  process.exit(0);
}

const mode = process.env.FAKE_GOPLS_MODE || "clean-zero";
const pidLog = process.env.FAKE_GOPLS_PID_LOG;
const methodLog = process.env.FAKE_GOPLS_METHOD_LOG;

if (pidLog) {
  try { fs.appendFileSync(pidLog, String(process.pid) + "\\n"); } catch {}
}

const logMethod = (m) => {
  if (!methodLog || !m) return;
  try { fs.appendFileSync(methodLog, String(m) + "\\n"); } catch {}
};

const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "utf8");
  try { process.stdout.write(Buffer.concat([header, body])); } catch {}
};

const readDocLines = (uri) => {
  try {
    const fsPath = fileURLToPath(uri);
    return fs.readFileSync(fsPath, "utf8").split(/\\r?\\n/);
  } catch {
    return [];
  }
};

const parseGoFuncs = (uri) => {
  const lines = readDocLines(uri);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^func\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\(/.exec(lines[i]);
    if (!m) continue;
    const name = m[1];
    const col = lines[i].indexOf(name);
    let endLine = i;
    for (let j = i; j < lines.length; j += 1) {
      if (lines[j].trim() === "}") {
        endLine = j;
        break;
      }
    }
    out.push({
      name,
      kind: 12,
      uri,
      range: {
        start: { line: i, character: 0 },
        end: { line: endLine, character: (lines[endLine] || "").length },
      },
      selectionRange: {
        start: { line: i, character: col },
        end: { line: i, character: col + name.length },
      },
    });
  }
  return out;
};

let buf = Buffer.alloc(0);

const handleMessage = (msg) => {
  if (msg.method) logMethod(msg.method);

  if (msg.method === "initialize" && msg.id !== undefined) {
    const capabilities = {
      textDocumentSync: 2,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
    };
    if (mode !== "no-capability") {
      capabilities.callHierarchyProvider = true;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { capabilities } });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "textDocument/didOpen" && msg.params && msg.params.textDocument) {
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: msg.params.textDocument.uri, diagnostics: [] },
    });
    return;
  }

  if (msg.method === "shutdown" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }

  if (msg.method === "exit") {
    process.exit(0);
    return;
  }

  if (msg.method === "textDocument/documentSymbol" && msg.id !== undefined) {
    const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
    const funcs = parseGoFuncs(uri).map(({ name, kind, range, selectionRange }) => ({
      name,
      kind,
      range,
      selectionRange,
    }));
    send({ jsonrpc: "2.0", id: msg.id, result: funcs });
    return;
  }

  if (msg.method === "textDocument/prepareCallHierarchy" && msg.id !== undefined) {
    if (mode === "no-capability") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "callHierarchyProvider not supported" },
      });
      return;
    }
    const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
    const posLine = msg.params && msg.params.position ? msg.params.position.line : -1;
    const funcs = parseGoFuncs(uri);
    const hit = funcs.find((f) => f.selectionRange.start.line === posLine) ||
                funcs.find((f) => posLine >= f.range.start.line && posLine <= f.range.end.line);
    send({ jsonrpc: "2.0", id: msg.id, result: hit ? [hit] : [] });
    return;
  }

  if (msg.method === "callHierarchy/incomingCalls" && msg.id !== undefined) {
    if (mode === "incoming-error") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: "injected internal error on incomingCalls" },
      });
      return;
    }
    if (mode === "no-capability") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "callHierarchy/incomingCalls unsupported" },
      });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: [] });
    return;
  }

  if (msg.method === "textDocument/definition" && msg.id !== undefined) {
    const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
    const pos = msg.params && msg.params.position;
    const lines = readDocLines(uri);
    const funcs = parseGoFuncs(uri);
    let result = [];
    if (pos && pos.line >= 0 && pos.line < lines.length) {
      const lineText = lines[pos.line];
      for (const fn of funcs) {
        if (fn.selectionRange.start.line === pos.line) continue;
        const idx = lineText.indexOf(fn.name + "(");
        if (idx !== -1 && pos.character >= idx && pos.character < idx + fn.name.length) {
          result = [{ uri, range: fn.selectionRange }];
          break;
        }
      }
    }
    send({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }

  if (msg.method === "textDocument/hover" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }

  if (msg.method === "textDocument/references" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: [] });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: [] });
  }
};

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const header = buf.slice(0, sep).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) {
      buf = buf.slice(sep + 4);
      continue;
    }
    const len = Number(m[1]);
    const total = sep + 4 + len;
    if (buf.length < total) break;
    const raw = buf.slice(sep + 4, total).toString("utf8");
    buf = buf.slice(total);
    try {
      handleMessage(JSON.parse(raw));
    } catch {}
  }
});

process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
`;

function createFakeGoplsDir(sb, tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2-fgo-${tag}-`)));
  sb.extraDirs.push(dir);
  const pidLog = path.join(dir, "pids.log");
  const methodLog = path.join(dir, "methods.log");
  fs.writeFileSync(pidLog, "");
  fs.writeFileSync(methodLog, "");
  sb.pidLogs.push(pidLog);

  const binPath = path.join(dir, "gopls");
  fs.writeFileSync(binPath, FAKE_GOPLS_SCRIPT, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);

  return { dir, pidLog, methodLog, binPath };
}

function readMethodLog(methodLogPath) {
  if (!fs.existsSync(methodLogPath)) return [];
  return fs
    .readFileSync(methodLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
}

// ===========================================================================
// Suite 1: TypeScript `c80 callers` (runs unconditionally)
//   - Multi-file callers (JSON + text)
//   - Unused private helper -> provenZero: true
//   - Class.method (`src/model.ts::Order.total`) & `:line` fallback
//   - Refusals: missing symbol, missing file, unsupported language, invalid usage
//   - `--max-callers 1` truncation -> truncated: true, provenZero: false
//   - Opt-in `--reach`: omitted by default, workspace callees when requested
// ===========================================================================

test("Phase 2 [TypeScript]: callers multi-file, provenZero, Class.method + :line, refusals, --max-callers, and --reach", async (t) => {
  await withIsolatedWorkspace("ts", async (sb) => {
    linkTypeScript(sb.ws);

    const modelTs = [
      "// TypeScript domain model fixture for Phase 2 c80 callers.",
      "// Spacer line so declarations start well past line 1.",
      "",
      "export class Order {",
      "  constructor(public readonly qty: number, public readonly unitPrice: number) {}",
      "",
      "  total(taxRate: number): number {",
      "    return Math.round(this.qty * this.unitPrice * (1 + taxRate));",
      "  }",
      "}",
      "",
      "export function computeScore(base: number): number {",
      "  return base * 3 + 1;",
      "}",
      "",
      "function unusedPrivateHelper(v: number): number {",
      "  return v - 7;",
      "}",
      "",
    ].join("\n");

    const alphaTs = [
      'import { Order, computeScore } from "./model";',
      "",
      "export function callerAlpha(seed: number): number {",
      "  const adjusted = seed + 10;",
      "  return computeScore(adjusted);",
      "}",
      "",
      "export function billAlpha(order: Order): number {",
      "  const rate = 0.1;",
      "  return order.total(rate);",
      "}",
      "",
    ].join("\n");

    const betaTs = [
      'import { Order, computeScore } from "./model";',
      "",
      "export function callerBeta(seed: number): number {",
      "  const doubled = seed * 2;",
      "  return computeScore(doubled);",
      "}",
      "",
      "export function billBeta(order: Order): number {",
      "  const rate = 0.2;",
      "  return order.total(rate);",
      "}",
      "",
    ].join("\n");

    const helpersTs = [
      "// Direct workspace callees for opt-in --reach verification.",
      "",
      "export function validateOrder(orderId: string, qty: number): boolean {",
      "  return orderId.length > 0 && qty > 0;",
      "}",
      "",
      "export function priceOrder(qty: number, unitCents: number): number {",
      "  return qty * unitCents;",
      "}",
      "",
    ].join("\n");

    const handlerTs = [
      'import { validateOrder, priceOrder } from "./helpers";',
      "",
      "export function handleOrder(orderId: string, qty: number, unitCents: number): number {",
      "  if (!validateOrder(orderId, qty)) {",
      "    return 0;",
      "  }",
      "  return priceOrder(qty, unitCents);",
      "}",
      "",
    ].join("\n");

    const entryTs = [
      'import { handleOrder } from "./handler";',
      "",
      "export function dispatchOrder(id: string): number {",
      "  const defaultQty = 3;",
      "  return handleOrder(id, defaultQty, 250);",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            moduleResolution: "node",
            strict: true,
            noEmit: true,
          },
          include: ["src"],
        },
        null,
        2
      ),
      "src/model.ts": modelTs,
      "src/alpha.ts": alphaTs,
      "src/beta.ts": betaTs,
      "src/helpers.ts": helpersTs,
      "src/handler.ts": handlerTs,
      "src/entry.ts": entryTs,
      "notes.md": "# Notes\n\nfoo()\n",
      "README.txt": "plain text readme line 1\n",
    });

    const lineOrderTotal = lineOf(modelTs, /^\s*total\(taxRate: number\): number/);
    const lineComputeScore = lineOf(modelTs, /^export function computeScore\b/);
    const lineUnusedHelper = lineOf(modelTs, /^function unusedPrivateHelper\b/);
    const lineCallerAlphaDef = lineOf(alphaTs, /^export function callerAlpha\b/);
    const lineCallerAlphaCall = lineOf(alphaTs, /return computeScore\(adjusted\);/);
    const lineBillAlphaDef = lineOf(alphaTs, /^export function billAlpha\b/);
    const lineBillAlphaCall = lineOf(alphaTs, /return order\.total\(rate\);/);
    const lineCallerBetaDef = lineOf(betaTs, /^export function callerBeta\b/);
    const lineCallerBetaCall = lineOf(betaTs, /return computeScore\(doubled\);/);
    const lineBillBetaDef = lineOf(betaTs, /^export function billBeta\b/);
    const lineBillBetaCall = lineOf(betaTs, /return order\.total\(rate\);/);
    const lineValidateOrder = lineOf(helpersTs, /^export function validateOrder\b/);
    const linePriceOrder = lineOf(helpersTs, /^export function priceOrder\b/);
    const lineHandleOrder = lineOf(handlerTs, /^export function handleOrder\b/);

    await t.test("1a. multi-file callers on src/model.ts::computeScore (JSON + text)", async () => {
      const jsonRes = await runC80(
        ["callers", "src/model.ts::computeScore", "--wait-ready", "30000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `ts callers computeScore JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidCallersEnvelope(jsonRes, "ts callers computeScore");
      assert.strictEqual(jsonRes.json.ok, true);
      assert.strictEqual(jsonRes.json.meta.workspaceRoot, sb.ws);

      const r = jsonRes.json.result;
      assertCallersBaseResult(r, {
        label: "ts callers computeScore",
        ws: sb.ws,
        expectedSymbolIncludes: "computeScore",
        expectedFileRel: "src/model.ts",
        expectedLine: lineComputeScore,
        expectedLanguageId: "typescript",
        expectedProvenZero: false,
        expectedTruncated: false,
      });
      assert.ok(r.blastCount >= 2, `expected blastCount >= 2, got ${r.blastCount}`);
      assertCallerEntriesValid(r.callers, sb.ws, "ts callers computeScore");
      const alphaCaller = assertExpectedCallerPresent(
        r.callers,
        sb.ws,
        { fileRel: "src/alpha.ts", defLine: lineCallerAlphaDef, callLine: lineCallerAlphaCall, name: "callerAlpha" },
        "ts callers computeScore alpha"
      );
      const betaCaller = assertExpectedCallerPresent(
        r.callers,
        sb.ws,
        { fileRel: "src/beta.ts", defLine: lineCallerBetaDef, callLine: lineCallerBetaCall, name: "callerBeta" },
        "ts callers computeScore beta"
      );

      // Text mode verification
      const textRes = await runC80(["callers", "src/model.ts::computeScore"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        textRes.status,
        0,
        `ts callers computeScore text must exit 0; stdout=${textRes.stdout} stderr=${textRes.stderr}`
      );
      assertCallersTextHeader(textRes.stdout, r, "src/model.ts", "ts callers computeScore text");
      assert.match(
        textRes.stdout,
        new RegExp(`\\b${r.blastCount}\\s+callers\\b`),
        `text mode must include blast summary "${r.blastCount} callers"; got:\n${textRes.stdout}`
      );
      assertCallersTextRows(textRes.stdout, sb.ws, [alphaCaller, betaCaller], "ts callers computeScore text");
      assert.ok(!textRes.stdout.includes("--- usages ---"), "default text mode must omit --- usages ---");
      assert.ok(!textRes.stdout.includes("--- reach ---"), "default text mode must omit --- reach ---");
    });

    await t.test("1b. unused private helper returns callers: [], blastCount: 0, provenZero: true", async () => {
      const jsonRes = await runC80(["callers", "src/model.ts::unusedPrivateHelper", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        jsonRes.status,
        0,
        `ts unusedPrivateHelper JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidCallersEnvelope(jsonRes, "ts unusedPrivateHelper");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertCallersBaseResult(r, {
        label: "ts unusedPrivateHelper",
        ws: sb.ws,
        expectedSymbolIncludes: "unusedPrivateHelper",
        expectedFileRel: "src/model.ts",
        expectedLine: lineUnusedHelper,
        expectedLanguageId: "typescript",
        expectedProvenZero: true,
        expectedTruncated: false,
      });
      assert.strictEqual(r.callers.length, 0);
      assert.strictEqual(r.blastCount, 0);

      const textRes = await runC80(["callers", "src/model.ts::unusedPrivateHelper"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertCallersTextHeader(textRes.stdout, r, "src/model.ts", "ts unusedPrivateHelper text");
      assert.ok(
        textRes.stdout.includes("0 callers (provenZero)"),
        `text mode for clean zero must show "0 callers (provenZero)"; got:\n${textRes.stdout}`
      );
    });

    await t.test("1c. Class.method addressing (src/model.ts::Order.total) and :line fallback", async () => {
      for (const target of ["src/model.ts::Order.total", `src/model.ts:${lineOrderTotal}`]) {
        const res = await runC80(["callers", target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `ts callers ${target} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidCallersEnvelope(res, `ts ${target}`);
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assertCallersBaseResult(r, {
          label: `ts ${target}`,
          ws: sb.ws,
          expectedSymbolIncludes: "total",
          expectedFileRel: "src/model.ts",
          expectedLine: lineOrderTotal,
          expectedLanguageId: "typescript",
          expectedProvenZero: false,
          expectedTruncated: false,
        });
        assert.ok(r.blastCount >= 2, `${target}: expected blastCount >= 2, got ${r.blastCount}`);
        assertCallerEntriesValid(r.callers, sb.ws, `ts ${target}`);
        assertExpectedCallerPresent(
          r.callers,
          sb.ws,
          { fileRel: "src/alpha.ts", defLine: lineBillAlphaDef, callLine: lineBillAlphaCall, name: "billAlpha" },
          `ts ${target} alpha`
        );
        assertExpectedCallerPresent(
          r.callers,
          sb.ws,
          { fileRel: "src/beta.ts", defLine: lineBillBetaDef, callLine: lineBillBetaCall, name: "billBeta" },
          `ts ${target} beta`
        );
      }
    });

    await t.test("1d. missing symbol, missing file, unsupported language, and invalid usage refuse with exit 2", async () => {
      const refusalCases = [
        { label: "missing symbol", args: ["callers", "src/model.ts::DoesNotExist", "--json"], code: "not-found" },
        { label: "missing file", args: ["callers", "no_such_file.ts::foo", "--json"], code: "not-found" },
        { label: "unsupported markdown ::symbol", args: ["callers", "notes.md::foo", "--json"], code: "unsupported-language" },
        { label: "unsupported txt :line", args: ["callers", "README.txt:1", "--json"], code: "unsupported-language" },
        { label: "negative --max-callers", args: ["callers", "src/model.ts::computeScore", "--max-callers", "-1", "--json"], code: "usage" },
        { label: "missing target arg", args: ["callers", "--json"], code: "usage" },
      ];

      for (const row of refusalCases) {
        const res = await runC80(row.args, {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        assertCallersRefusal(res, row.code, `ts refusal [${row.label}]`);
      }
    });

    await t.test("1e. --max-callers 1 truncates 2-caller target honestly (truncated: true, provenZero: false)", async () => {
      const res = await runC80(
        ["callers", "src/model.ts::computeScore", "--max-callers", "1", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        res.status,
        0,
        `ts --max-callers 1 must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
      );
      assertValidCallersEnvelope(res, "ts --max-callers 1");
      assert.strictEqual(res.json.ok, true);
      const r = res.json.result;
      assertCallersBaseResult(r, {
        label: "ts --max-callers 1",
        ws: sb.ws,
        expectedSymbolIncludes: "computeScore",
        expectedFileRel: "src/model.ts",
        expectedLine: lineComputeScore,
        expectedLanguageId: "typescript",
        expectedProvenZero: false,
        expectedTruncated: true,
      });
      assert.strictEqual(
        r.callers.length,
        1,
        `--max-callers 1 on a 2-caller function must return exactly 1 caller, got ${r.callers.length}`
      );
      assert.ok(r.blastCount >= 1, `expected blastCount >= 1, got ${r.blastCount}`);
      assertCallerEntriesValid(r.callers, sb.ws, "ts --max-callers 1");
    });

    await t.test("1f. opt-in --reach omits reach by default and resolves direct workspace callees when requested", async () => {
      // Without --reach: JSON omits reach, text omits --- reach ---
      const noReachJson = await runC80(["callers", "src/handler.ts::handleOrder", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(noReachJson.status, 0);
      assertValidCallersEnvelope(noReachJson, "ts handleOrder without --reach");
      assert.strictEqual(noReachJson.json.ok, true);
      assertCallersBaseResult(noReachJson.json.result, {
        label: "ts handleOrder without --reach",
        ws: sb.ws,
        expectedSymbolIncludes: "handleOrder",
        expectedFileRel: "src/handler.ts",
        expectedLine: lineHandleOrder,
        expectedLanguageId: "typescript",
        expectedProvenZero: false,
        expectedTruncated: false,
        expectReach: false,
      });

      const noReachText = await runC80(["callers", "src/handler.ts::handleOrder"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(noReachText.status, 0);
      assert.ok(
        !noReachText.stdout.includes("--- reach ---"),
        `without --reach, text mode must NOT render --- reach ---;\ngot:\n${noReachText.stdout}`
      );

      // With --reach: JSON populates direct workspace callees; text renders --- reach ---
      const withReachJson = await runC80(["callers", "src/handler.ts::handleOrder", "--reach", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        withReachJson.status,
        0,
        `ts handleOrder --reach JSON must exit 0; stdout=${withReachJson.stdout} stderr=${withReachJson.stderr}`
      );
      assertValidCallersEnvelope(withReachJson, "ts handleOrder --reach");
      assert.strictEqual(withReachJson.json.ok, true);
      const r = withReachJson.json.result;
      assertCallersBaseResult(r, {
        label: "ts handleOrder --reach",
        ws: sb.ws,
        expectedSymbolIncludes: "handleOrder",
        expectedFileRel: "src/handler.ts",
        expectedLine: lineHandleOrder,
        expectedLanguageId: "typescript",
        expectedProvenZero: false,
        expectedTruncated: false,
        expectReach: true,
      });

      const helpersAbs = fs.realpathSync(path.join(sb.ws, "src/helpers.ts"));
      assert.ok(r.reach.length >= 2, `expected at least 2 direct callees in reach, got ${JSON.stringify(r.reach)}`);
      for (const [idx, entry] of r.reach.entries()) {
        assert.strictEqual(typeof entry.name, "string", `reach[${idx}].name must be string`);
        assert.ok(entry.name.trim().length > 0, `reach[${idx}].name must be non-empty`);
        assert.strictEqual(typeof entry.file, "string", `reach[${idx}].file must be string`);
        assert.ok(path.isAbsolute(entry.file), `reach[${idx}].file must be absolute`);
        assert.strictEqual(
          isInsideRoot(entry.file, sb.ws),
          true,
          `reach[${idx}].file (${entry.file}) must be inside workspace ${sb.ws}`
        );
        assert.strictEqual(Number.isInteger(entry.line) && entry.line >= 1, true, `reach[${idx}].line must be 1-based integer`);
        assert.strictEqual(typeof entry.signature, "string", `reach[${idx}].signature must be string`);
        assert.ok(entry.signature.trim().length > 0, `reach[${idx}].signature must be non-empty`);
      }

      for (const expectedCallee of [
        { name: "validateOrder", line: lineValidateOrder },
        { name: "priceOrder", line: linePriceOrder },
      ]) {
        const hit = r.reach.find(
          (e) => e.name.includes(expectedCallee.name) && fs.realpathSync(e.file) === helpersAbs
        );
        assert.ok(
          hit,
          `--reach must include direct workspace callee ${expectedCallee.name} in src/helpers.ts; got ${JSON.stringify(r.reach)}`
        );
        assert.strictEqual(
          hit.line,
          expectedCallee.line,
          `--reach entry ${expectedCallee.name} must have exact 1-based line ${expectedCallee.line}, got ${hit.line}`
        );
        assert.ok(
          hit.signature.includes(expectedCallee.name),
          `--reach entry ${expectedCallee.name} signature must include its name; got ${JSON.stringify(hit.signature)}`
        );
      }

      const withReachText = await runC80(["callers", "src/handler.ts::handleOrder", "--reach"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(withReachText.status, 0);
      assert.ok(
        withReachText.stdout.includes("--- reach ---"),
        `--reach text mode must render "--- reach ---"; got:\n${withReachText.stdout}`
      );
      const reachSection = withReachText.stdout.split("--- reach ---")[1] || "";
      assert.ok(reachSection.includes("validateOrder"), `--- reach --- section must mention validateOrder:\n${reachSection}`);
      assert.ok(reachSection.includes("priceOrder"), `--- reach --- section must mention priceOrder:\n${reachSection}`);
    });
  });
});

// ===========================================================================
// Suite 2: Rust `c80 callers` (gracefully skips ONLY if cargo/rust-analyzer absent)
// ===========================================================================

test("Phase 2 [Rust]: callers multi-file, provenZero, Type::method + :line, and not-found refusal", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rs", async (sb) => {
    const libRs = [
      "#![allow(dead_code)]",
      "",
      "pub mod alpha;",
      "pub mod beta;",
      "",
      "pub struct Store {",
      "    pub items: Vec<String>,",
      "}",
      "",
      "impl Store {",
      "    pub fn insert(&mut self, value: String) -> usize {",
      "        self.items.push(value);",
      "        self.items.len()",
      "    }",
      "}",
      "",
      "pub fn compute_score(base: i32) -> i32 {",
      "    base * 3 + 1",
      "}",
      "",
      "fn unused_private_helper(v: i32) -> i32 {",
      "    v - 7",
      "}",
      "",
    ].join("\n");

    const alphaRs = [
      "use crate::{compute_score, Store};",
      "",
      "pub fn caller_alpha(seed: i32) -> i32 {",
      "    let adjusted = seed + 10;",
      "    compute_score(adjusted)",
      "}",
      "",
      "pub fn insert_alpha(store: &mut Store, label: String) -> usize {",
      "    let tag = label;",
      "    store.insert(tag)",
      "}",
      "",
    ].join("\n");

    const betaRs = [
      "use crate::{compute_score, Store};",
      "",
      "pub fn caller_beta(seed: i32) -> i32 {",
      "    let doubled = seed * 2;",
      "    compute_score(doubled)",
      "}",
      "",
      "pub fn insert_beta(store: &mut Store, label: String) -> usize {",
      "    let tag = label;",
      "    store.insert(tag)",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[package]",
        'name = "c80_v82_p2_rust"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "src/lib.rs": libRs,
      "src/alpha.rs": alphaRs,
      "src/beta.rs": betaRs,
    });

    const lineInsert = lineOf(libRs, /^\s*pub fn insert\(/);
    const lineComputeScore = lineOf(libRs, /^pub fn compute_score\b/);
    const lineUnused = lineOf(libRs, /^fn unused_private_helper\b/);
    const lineCallerAlphaDef = lineOf(alphaRs, /^pub fn caller_alpha\b/);
    const lineCallerAlphaCall = lineOf(alphaRs, /compute_score\(adjusted\)/);
    const lineInsertAlphaDef = lineOf(alphaRs, /^pub fn insert_alpha\b/);
    const lineInsertAlphaCall = lineOf(alphaRs, /store\.insert\(tag\)/);
    const lineCallerBetaDef = lineOf(betaRs, /^pub fn caller_beta\b/);
    const lineCallerBetaCall = lineOf(betaRs, /compute_score\(doubled\)/);
    const lineInsertBetaDef = lineOf(betaRs, /^pub fn insert_beta\b/);
    const lineInsertBetaCall = lineOf(betaRs, /store\.insert\(tag\)/);

    const rsEnv = { CARGO_NET_OFFLINE: "true" };

    await t.test("2a. multi-file callers on src/lib.rs::compute_score (JSON + text)", async () => {
      const jsonRes = await runC80(
        ["callers", "src/lib.rs::compute_score", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: rsEnv, timeoutMs: 90000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `rust callers compute_score JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidCallersEnvelope(jsonRes, "rust compute_score");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertCallersBaseResult(r, {
        label: "rust compute_score",
        ws: sb.ws,
        expectedSymbolIncludes: "compute_score",
        expectedFileRel: "src/lib.rs",
        expectedLine: lineComputeScore,
        expectedLanguageId: "rust",
        expectedProvenZero: false,
        expectedTruncated: false,
      });
      assert.ok(r.blastCount >= 2, `rust expected blastCount >= 2, got ${r.blastCount}`);
      assertCallerEntriesValid(r.callers, sb.ws, "rust compute_score");
      const alphaCaller = assertExpectedCallerPresent(
        r.callers,
        sb.ws,
        { fileRel: "src/alpha.rs", defLine: lineCallerAlphaDef, callLine: lineCallerAlphaCall, name: "caller_alpha" },
        "rust compute_score alpha"
      );
      const betaCaller = assertExpectedCallerPresent(
        r.callers,
        sb.ws,
        { fileRel: "src/beta.rs", defLine: lineCallerBetaDef, callLine: lineCallerBetaCall, name: "caller_beta" },
        "rust compute_score beta"
      );

      const textRes = await runC80(["callers", "src/lib.rs::compute_score"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertCallersTextHeader(textRes.stdout, r, "src/lib.rs", "rust compute_score text");
      assert.match(textRes.stdout, new RegExp(`\\b${r.blastCount}\\s+callers\\b`));
      assertCallersTextRows(textRes.stdout, sb.ws, [alphaCaller, betaCaller], "rust compute_score text");
    });

    await t.test("2b. unused private helper returns callers: [], blastCount: 0, provenZero: true", async () => {
      const jsonRes = await runC80(["callers", "src/lib.rs::unused_private_helper", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        jsonRes.status,
        0,
        `rust unused_private_helper JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidCallersEnvelope(jsonRes, "rust unused_private_helper");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertCallersBaseResult(r, {
        label: "rust unused_private_helper",
        ws: sb.ws,
        expectedSymbolIncludes: "unused_private_helper",
        expectedFileRel: "src/lib.rs",
        expectedLine: lineUnused,
        expectedLanguageId: "rust",
        expectedProvenZero: true,
        expectedTruncated: false,
      });
      assert.strictEqual(r.callers.length, 0);
      assert.strictEqual(r.blastCount, 0);

      const textRes = await runC80(["callers", "src/lib.rs::unused_private_helper"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertCallersTextHeader(textRes.stdout, r, "src/lib.rs", "rust unused_private_helper text");
      assert.ok(textRes.stdout.includes("0 callers (provenZero)"), `got:\n${textRes.stdout}`);
    });

    await t.test("2c. Rust Type::method addressing (src/lib.rs::Store::insert) and :line fallback", async () => {
      for (const target of ["src/lib.rs::Store::insert", `src/lib.rs:${lineInsert}`]) {
        const res = await runC80(["callers", target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: rsEnv,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `rust callers ${target} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidCallersEnvelope(res, `rust ${target}`);
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assertCallersBaseResult(r, {
          label: `rust ${target}`,
          ws: sb.ws,
          expectedSymbolIncludes: "insert",
          expectedFileRel: "src/lib.rs",
          expectedLine: lineInsert,
          expectedLanguageId: "rust",
          expectedProvenZero: false,
          expectedTruncated: false,
        });
        assert.ok(r.blastCount >= 2, `${target}: expected blastCount >= 2, got ${r.blastCount}`);
        assertCallerEntriesValid(r.callers, sb.ws, `rust ${target}`);
        assertExpectedCallerPresent(
          r.callers,
          sb.ws,
          { fileRel: "src/alpha.rs", defLine: lineInsertAlphaDef, callLine: lineInsertAlphaCall, name: "insert_alpha" },
          `rust ${target} alpha`
        );
        assertExpectedCallerPresent(
          r.callers,
          sb.ws,
          { fileRel: "src/beta.rs", defLine: lineInsertBetaDef, callLine: lineInsertBetaCall, name: "insert_beta" },
          `rust ${target} beta`
        );
      }
    });

    await t.test("2d. missing symbol refuses with exit 2 not-found (never provenZero)", async () => {
      const res = await runC80(["callers", "src/lib.rs::does_not_exist", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assertCallersRefusal(res, "not-found", "rust missing symbol");
    });
  });
});

// ===========================================================================
// Suite 3: Go `c80 callers` (gracefully skips ONLY if go or gopls is absent)
// ===========================================================================

test("Phase 2 [Go]: callers multi-file, provenZero, method + :line addressing, and not-found refusal", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not found on PATH");
    return;
  }

  await withIsolatedWorkspace("go", async (sb) => {
    const goMod = ["module example.com/c80callers", "", "go 1.21", ""].join("\n");

    const storeGo = [
      "package store",
      "",
      "// Store holds records in memory.",
      "type Store struct {",
      "\tItems []string",
      "}",
      "",
      "func Open(name string) *Store {",
      "\treturn &Store{Items: []string{name}}",
      "}",
      "",
      "func (s *Store) Save(entry string) int {",
      "\ts.Items = append(s.Items, entry)",
      "\treturn len(s.Items)",
      "}",
      "",
      "func unusedPrivateHelper(v int) int {",
      "\treturn v - 7",
      "}",
      "",
    ].join("\n");

    const alphaGo = [
      "package alpha",
      "",
      'import "example.com/c80callers/store"',
      "",
      "func CallerAlpha(name string) *store.Store {",
      '\ttrimmed := name + "_a"',
      "\treturn store.Open(trimmed)",
      "}",
      "",
      "func SaveAlpha(s *store.Store, entry string) int {",
      '\ttag := entry + "_a"',
      "\treturn s.Save(tag)",
      "}",
      "",
    ].join("\n");

    const betaGo = [
      "package beta",
      "",
      'import "example.com/c80callers/store"',
      "",
      "func CallerBeta(name string) *store.Store {",
      '\ttrimmed := name + "_b"',
      "\treturn store.Open(trimmed)",
      "}",
      "",
      "func SaveBeta(s *store.Store, entry string) int {",
      '\ttag := entry + "_b"',
      "\treturn s.Save(tag)",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "go.mod": goMod,
      "store/store.go": storeGo,
      "alpha/alpha.go": alphaGo,
      "beta/beta.go": betaGo,
    });

    const lineOpen = lineOf(storeGo, /^func Open\(/);
    const lineSave = lineOf(storeGo, /^func \(s \*Store\) Save\(/);
    const lineUnused = lineOf(storeGo, /^func unusedPrivateHelper\(/);
    const lineCallerAlphaDef = lineOf(alphaGo, /^func CallerAlpha\(/);
    const lineCallerAlphaCall = lineOf(alphaGo, /return store\.Open\(trimmed\)/);
    const lineSaveAlphaDef = lineOf(alphaGo, /^func SaveAlpha\(/);
    const lineSaveAlphaCall = lineOf(alphaGo, /return s\.Save\(tag\)/);
    const lineCallerBetaDef = lineOf(betaGo, /^func CallerBeta\(/);
    const lineCallerBetaCall = lineOf(betaGo, /return store\.Open\(trimmed\)/);
    const lineSaveBetaDef = lineOf(betaGo, /^func SaveBeta\(/);
    const lineSaveBetaCall = lineOf(betaGo, /return s\.Save\(tag\)/);

    const goEnv = { GOPROXY: "off", GOWORK: "off" };

    await t.test("3a. multi-file callers on store/store.go::Open (JSON + text)", async () => {
      const jsonRes = await runC80(
        ["callers", "store/store.go::Open", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 75000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `go callers Open JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidCallersEnvelope(jsonRes, "go Open");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertCallersBaseResult(r, {
        label: "go Open",
        ws: sb.ws,
        expectedSymbolIncludes: "Open",
        expectedFileRel: "store/store.go",
        expectedLine: lineOpen,
        expectedLanguageId: "go",
        expectedProvenZero: false,
        expectedTruncated: false,
      });
      assert.ok(r.blastCount >= 2, `go expected blastCount >= 2, got ${r.blastCount}`);
      assertCallerEntriesValid(r.callers, sb.ws, "go Open");
      const alphaCaller = assertExpectedCallerPresent(
        r.callers,
        sb.ws,
        { fileRel: "alpha/alpha.go", defLine: lineCallerAlphaDef, callLine: lineCallerAlphaCall, name: "CallerAlpha" },
        "go Open alpha"
      );
      const betaCaller = assertExpectedCallerPresent(
        r.callers,
        sb.ws,
        { fileRel: "beta/beta.go", defLine: lineCallerBetaDef, callLine: lineCallerBetaCall, name: "CallerBeta" },
        "go Open beta"
      );

      const textRes = await runC80(["callers", "store/store.go::Open"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertCallersTextHeader(textRes.stdout, r, "store/store.go", "go Open text");
      assert.match(textRes.stdout, new RegExp(`\\b${r.blastCount}\\s+callers\\b`));
      assertCallersTextRows(textRes.stdout, sb.ws, [alphaCaller, betaCaller], "go Open text");
    });

    await t.test("3b. unused private helper returns callers: [], blastCount: 0, provenZero: true", async () => {
      const jsonRes = await runC80(["callers", "store/store.go::unusedPrivateHelper", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        jsonRes.status,
        0,
        `go unusedPrivateHelper JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidCallersEnvelope(jsonRes, "go unusedPrivateHelper");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertCallersBaseResult(r, {
        label: "go unusedPrivateHelper",
        ws: sb.ws,
        expectedSymbolIncludes: "unusedPrivateHelper",
        expectedFileRel: "store/store.go",
        expectedLine: lineUnused,
        expectedLanguageId: "go",
        expectedProvenZero: true,
        expectedTruncated: false,
      });
      assert.strictEqual(r.callers.length, 0);
      assert.strictEqual(r.blastCount, 0);

      const textRes = await runC80(["callers", "store/store.go::unusedPrivateHelper"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertCallersTextHeader(textRes.stdout, r, "store/store.go", "go unusedPrivateHelper text");
      assert.ok(textRes.stdout.includes("0 callers (provenZero)"), `got:\n${textRes.stdout}`);
    });

    await t.test("3c. Go method addressing (store/store.go::Save) and :line fallback", async () => {
      for (const target of ["store/store.go::Save", `store/store.go:${lineSave}`]) {
        const res = await runC80(["callers", target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: goEnv,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `go callers ${target} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidCallersEnvelope(res, `go ${target}`);
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assertCallersBaseResult(r, {
          label: `go ${target}`,
          ws: sb.ws,
          expectedSymbolIncludes: "Save",
          expectedFileRel: "store/store.go",
          expectedLine: lineSave,
          expectedLanguageId: "go",
          expectedProvenZero: false,
          expectedTruncated: false,
        });
        assert.ok(r.blastCount >= 2, `${target}: expected blastCount >= 2, got ${r.blastCount}`);
        assertCallerEntriesValid(r.callers, sb.ws, `go ${target}`);
        assertExpectedCallerPresent(
          r.callers,
          sb.ws,
          { fileRel: "alpha/alpha.go", defLine: lineSaveAlphaDef, callLine: lineSaveAlphaCall, name: "SaveAlpha" },
          `go ${target} alpha`
        );
        assertExpectedCallerPresent(
          r.callers,
          sb.ws,
          { fileRel: "beta/beta.go", defLine: lineSaveBetaDef, callLine: lineSaveBetaCall, name: "SaveBeta" },
          `go ${target} beta`
        );
      }
    });

    await t.test("3d. missing symbol refuses with exit 2 not-found (never provenZero)", async () => {
      const res = await runC80(["callers", "store/store.go::DoesNotExist", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assertCallersRefusal(res, "not-found", "go missing symbol");
    });
  });
});

// ===========================================================================
// Suite 4: Python `c80 callers` (bundled pyright; skips ONLY if genuinely absent)
// ===========================================================================

test("Phase 2 [Python]: callers multi-file, provenZero, Class.method + :line, and not-found refusal", async (t) => {
  if (!fs.existsSync(PYRIGHT_PKG_DIR) && !hasBinary("pyright-langserver")) {
    t.skip("bundled pyright package and pyright-langserver are absent");
    return;
  }

  await withIsolatedWorkspace("py", async (sb) => {
    const modelPy = [
      "# Python domain model fixture for Phase 2 c80 callers.",
      "",
      "",
      "class Order:",
      "    def __init__(self, qty: int, unit_price: int) -> None:",
      "        self.qty = qty",
      "        self.unit_price = unit_price",
      "",
      "    def total(self, tax_bps: int) -> int:",
      "        return self.qty * self.unit_price + tax_bps",
      "",
      "",
      "def compute_score(base: int) -> int:",
      "    return base * 3 + 1",
      "",
      "",
      "def _unused_private_helper(v: int) -> int:",
      "    return v - 7",
      "",
    ].join("\n");

    const alphaPy = [
      "from model import Order, compute_score",
      "",
      "",
      "def caller_alpha(seed: int) -> int:",
      "    adjusted = seed + 10",
      "    return compute_score(adjusted)",
      "",
      "",
      "def bill_alpha(order: Order) -> int:",
      "    tax = 5",
      "    return order.total(tax)",
      "",
    ].join("\n");

    const betaPy = [
      "from model import Order, compute_score",
      "",
      "",
      "def caller_beta(seed: int) -> int:",
      "    doubled = seed * 2",
      "    return compute_score(doubled)",
      "",
      "",
      "def bill_beta(order: Order) -> int:",
      "    tax = 10",
      "    return order.total(tax)",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
      "model.py": modelPy,
      "alpha.py": alphaPy,
      "beta.py": betaPy,
    });

    const lineOrderTotal = lineOf(modelPy, /^\s*def total\(self, tax_bps: int\)/);
    const lineComputeScore = lineOf(modelPy, /^def compute_score\(/);
    const lineUnused = lineOf(modelPy, /^def _unused_private_helper\(/);
    const lineCallerAlphaDef = lineOf(alphaPy, /^def caller_alpha\(/);
    const lineCallerAlphaCall = lineOf(alphaPy, /return compute_score\(adjusted\)/);
    const lineBillAlphaDef = lineOf(alphaPy, /^def bill_alpha\(/);
    const lineBillAlphaCall = lineOf(alphaPy, /return order\.total\(tax\)/);
    const lineCallerBetaDef = lineOf(betaPy, /^def caller_beta\(/);
    const lineCallerBetaCall = lineOf(betaPy, /return compute_score\(doubled\)/);
    const lineBillBetaDef = lineOf(betaPy, /^def bill_beta\(/);
    const lineBillBetaCall = lineOf(betaPy, /return order\.total\(tax\)/);

    await t.test("4a. multi-file callers on model.py::compute_score (JSON + text)", async () => {
      const jsonRes = await runC80(
        ["callers", "model.py::compute_score", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 75000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `python callers compute_score JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidCallersEnvelope(jsonRes, "python compute_score");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertCallersBaseResult(r, {
        label: "python compute_score",
        ws: sb.ws,
        expectedSymbolIncludes: "compute_score",
        expectedFileRel: "model.py",
        expectedLine: lineComputeScore,
        expectedLanguageId: "python",
        expectedProvenZero: false,
        expectedTruncated: false,
      });
      assert.ok(r.blastCount >= 2, `python expected blastCount >= 2, got ${r.blastCount}`);
      assertCallerEntriesValid(r.callers, sb.ws, "python compute_score");
      const alphaCaller = assertExpectedCallerPresent(
        r.callers,
        sb.ws,
        { fileRel: "alpha.py", defLine: lineCallerAlphaDef, callLine: lineCallerAlphaCall, name: "caller_alpha" },
        "python compute_score alpha"
      );
      const betaCaller = assertExpectedCallerPresent(
        r.callers,
        sb.ws,
        { fileRel: "beta.py", defLine: lineCallerBetaDef, callLine: lineCallerBetaCall, name: "caller_beta" },
        "python compute_score beta"
      );

      const textRes = await runC80(["callers", "model.py::compute_score"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertCallersTextHeader(textRes.stdout, r, "model.py", "python compute_score text");
      assert.match(textRes.stdout, new RegExp(`\\b${r.blastCount}\\s+callers\\b`));
      assertCallersTextRows(textRes.stdout, sb.ws, [alphaCaller, betaCaller], "python compute_score text");
    });

    await t.test("4b. unused private helper returns callers: [], blastCount: 0, provenZero: true", async () => {
      const jsonRes = await runC80(["callers", "model.py::_unused_private_helper", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        jsonRes.status,
        0,
        `python _unused_private_helper JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidCallersEnvelope(jsonRes, "python _unused_private_helper");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertCallersBaseResult(r, {
        label: "python _unused_private_helper",
        ws: sb.ws,
        expectedSymbolIncludes: "_unused_private_helper",
        expectedFileRel: "model.py",
        expectedLine: lineUnused,
        expectedLanguageId: "python",
        expectedProvenZero: true,
        expectedTruncated: false,
      });
      assert.strictEqual(r.callers.length, 0);
      assert.strictEqual(r.blastCount, 0);

      const textRes = await runC80(["callers", "model.py::_unused_private_helper"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertCallersTextHeader(textRes.stdout, r, "model.py", "python _unused_private_helper text");
      assert.ok(textRes.stdout.includes("0 callers (provenZero)"), `got:\n${textRes.stdout}`);
    });

    await t.test("4c. Python Class.method addressing (model.py::Order.total) and :line fallback", async () => {
      for (const target of ["model.py::Order.total", `model.py:${lineOrderTotal}`]) {
        const res = await runC80(["callers", target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `python callers ${target} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidCallersEnvelope(res, `python ${target}`);
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assertCallersBaseResult(r, {
          label: `python ${target}`,
          ws: sb.ws,
          expectedSymbolIncludes: "total",
          expectedFileRel: "model.py",
          expectedLine: lineOrderTotal,
          expectedLanguageId: "python",
          expectedProvenZero: false,
          expectedTruncated: false,
        });
        assert.ok(r.blastCount >= 2, `${target}: expected blastCount >= 2, got ${r.blastCount}`);
        assertCallerEntriesValid(r.callers, sb.ws, `python ${target}`);
        assertExpectedCallerPresent(
          r.callers,
          sb.ws,
          { fileRel: "alpha.py", defLine: lineBillAlphaDef, callLine: lineBillAlphaCall, name: "bill_alpha" },
          `python ${target} alpha`
        );
        assertExpectedCallerPresent(
          r.callers,
          sb.ws,
          { fileRel: "beta.py", defLine: lineBillBetaDef, callLine: lineBillBetaCall, name: "bill_beta" },
          `python ${target} beta`
        );
      }
    });

    await t.test("4d. missing symbol refuses with exit 2 not-found (never provenZero)", async () => {
      const res = await runC80(["callers", "model.py::does_not_exist", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assertCallersRefusal(res, "not-found", "python missing symbol");
    });
  });
});

// ===========================================================================
// Suite 5: Epistemic `provenZero` Honesty & Zero-Hop `--reach` Wire Proof
//   Pure black-box via deterministic fake stdio `gopls` shims on PATH.
//   - Positive control (`clean-zero`): provenZero: true, AND zero
//     `textDocument/definition` hops without `--reach` vs >=1 hop with `--reach`.
//   - Absent `callHierarchyProvider` (`no-capability`): provenZero: false +
//     non-empty `unverifiedReason` + text `0 callers (unverified: ...)`.
//   - Failed `callHierarchy/incomingCalls` (`incoming-error`, JSON-RPC -32603):
//     provenZero: false + non-empty `unverifiedReason` + text `0 callers (unverified: ...)`.
// ===========================================================================

test("Phase 2 [Epistemic Honesty]: capability absence & failed incomingCalls never return provenZero: true, and --reach runs 0 definition hops when omitted", async (t) => {
  const goFixture = [
    "package helper",
    "",
    "// Direct callee for --reach wire proof.",
    "func CalleeOne(x int) int {",
    "\treturn x + 1",
    "}",
    "",
    "func UnusedHelper(x int) int {",
    "\treturn CalleeOne(x)",
    "}",
    "",
  ].join("\n");
  const lineCalleeOne = lineOf(goFixture, /^func CalleeOne\(/);
  const lineUnusedHelper = lineOf(goFixture, /^func UnusedHelper\(/);

  await t.test("5a. positive control (clean-zero) proves provenZero: true AND 0 definition() hops without --reach", async () => {
    await withIsolatedWorkspace("fk0", async (sb) => {
      const fake = createFakeGoplsDir(sb, "clean");
      writeFiles(sb.ws, {
        "go.mod": "module example.com/fakego\n\ngo 1.21\n",
        "pkg/helper.go": goFixture,
      });
      const envExtra = {
        PATH: `${fake.dir}${path.delimiter}${PATH_WITH_BIN}`,
        FAKE_GOPLS_MODE: "clean-zero",
        FAKE_GOPLS_PID_LOG: fake.pidLog,
        FAKE_GOPLS_METHOD_LOG: fake.methodLog,
        GOPROXY: "off",
        GOWORK: "off",
      };

      // Without --reach: provenZero === true AND zero textDocument/definition RPCs.
      const resNoReach = await runC80(
        ["callers", "pkg/helper.go::UnusedHelper", "--wait-ready", "20000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 45000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        resNoReach.status,
        0,
        `fake clean-zero must exit 0; stdout=${resNoReach.stdout} stderr=${resNoReach.stderr}`
      );
      assertValidCallersEnvelope(resNoReach, "fake clean-zero no-reach");
      assert.strictEqual(resNoReach.json.ok, true);
      const r0 = resNoReach.json.result;
      assertCallersBaseResult(r0, {
        label: "fake clean-zero no-reach",
        ws: sb.ws,
        expectedSymbolIncludes: "UnusedHelper",
        expectedFileRel: "pkg/helper.go",
        expectedLine: lineUnusedHelper,
        expectedLanguageId: "go",
        expectedProvenZero: true,
        expectedTruncated: false,
        expectReach: false,
      });
      assert.strictEqual(r0.callers.length, 0);
      assert.strictEqual(r0.blastCount, 0);

      const methodsBeforeReach = readMethodLog(fake.methodLog);
      assert.ok(
        methodsBeforeReach.includes("callHierarchy/incomingCalls"),
        `rig sanity: expected fake gopls to receive callHierarchy/incomingCalls; got ${JSON.stringify(methodsBeforeReach)}`
      );
      const defCountWithoutReach = methodsBeforeReach.filter((m) => m === "textDocument/definition").length;
      assert.strictEqual(
        defCountWithoutReach,
        0,
        `without --reach, ZERO textDocument/definition hops may run; observed ${defCountWithoutReach} (${JSON.stringify(methodsBeforeReach)})`
      );

      // With --reach: definition() hops run and CalleeOne appears in result.reach.
      const resWithReach = await runC80(
        ["callers", "pkg/helper.go::UnusedHelper", "--reach", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 30000 }
      );
      assert.strictEqual(
        resWithReach.status,
        0,
        `fake clean-zero --reach must exit 0; stdout=${resWithReach.stdout} stderr=${resWithReach.stderr}`
      );
      assertValidCallersEnvelope(resWithReach, "fake clean-zero --reach");
      assert.strictEqual(resWithReach.json.ok, true);
      const r1 = resWithReach.json.result;
      assertCallersBaseResult(r1, {
        label: "fake clean-zero --reach",
        ws: sb.ws,
        expectedSymbolIncludes: "UnusedHelper",
        expectedFileRel: "pkg/helper.go",
        expectedLine: lineUnusedHelper,
        expectedLanguageId: "go",
        expectedProvenZero: true,
        expectedTruncated: false,
        expectReach: true,
      });

      const methodsAfterReach = readMethodLog(fake.methodLog);
      const defCountWithReach = methodsAfterReach.filter((m) => m === "textDocument/definition").length;
      assert.ok(
        defCountWithReach >= 1,
        `with --reach, expected >= 1 textDocument/definition hop; observed ${defCountWithReach}`
      );
      const helperAbs = fs.realpathSync(path.join(sb.ws, "pkg/helper.go"));
      const calleeHit = r1.reach.find(
        (e) => e.name.includes("CalleeOne") && fs.realpathSync(e.file) === helperAbs
      );
      assert.ok(calleeHit, `expected CalleeOne in --reach result; got ${JSON.stringify(r1.reach)}`);
      assert.strictEqual(calleeHit.line, lineCalleeOne);
      assert.ok(calleeHit.signature.includes("CalleeOne"));
    });
  });

  const unverifiedModes = [
    {
      tag: "fk1",
      mode: "no-capability",
      name: "5b. absent callHierarchyProvider returns provenZero: false with non-empty unverifiedReason",
    },
    {
      tag: "fk2",
      mode: "incoming-error",
      name: "5c. failed callHierarchy/incomingCalls (-32603) returns provenZero: false with non-empty unverifiedReason",
    },
  ];

  for (const row of unverifiedModes) {
    await t.test(row.name, async () => {
      await withIsolatedWorkspace(row.tag, async (sb) => {
        const fake = createFakeGoplsDir(sb, row.tag);
        writeFiles(sb.ws, {
          "go.mod": "module example.com/fakego\n\ngo 1.21\n",
          "pkg/helper.go": goFixture,
        });
        const envExtra = {
          PATH: `${fake.dir}${path.delimiter}${PATH_WITH_BIN}`,
          FAKE_GOPLS_MODE: row.mode,
          FAKE_GOPLS_PID_LOG: fake.pidLog,
          FAKE_GOPLS_METHOD_LOG: fake.methodLog,
          GOPROXY: "off",
          GOWORK: "off",
        };

        const jsonRes = await runC80(
          ["callers", "pkg/helper.go::UnusedHelper", "--wait-ready", "20000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 45000 }
        );
        recordDaemonPidSync(sb.ws, sb.runtimeDir);

        assert.strictEqual(
          jsonRes.status,
          0,
          `${row.mode}: unverified callers result must exit 0 (not crash); stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
        );
        assertValidCallersEnvelope(jsonRes, `fake ${row.mode}`);
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assertCallersBaseResult(r, {
          label: `fake ${row.mode}`,
          ws: sb.ws,
          expectedSymbolIncludes: "UnusedHelper",
          expectedFileRel: "pkg/helper.go",
          expectedLine: lineUnusedHelper,
          expectedLanguageId: "go",
          expectedProvenZero: false,
          expectedTruncated: false,
        });
        assert.strictEqual(r.callers.length, 0);
        assert.strictEqual(r.blastCount, 0);
        assert.strictEqual(
          r.provenZero,
          false,
          `${row.mode}: provenZero MUST NEVER be true on capability absence or failed incomingCalls`
        );
        assert.ok(
          typeof r.unverifiedReason === "string" && r.unverifiedReason.trim().length > 0,
          `${row.mode}: unverifiedReason must be a non-empty string, got ${JSON.stringify(r.unverifiedReason)}`
        );

        const methods = readMethodLog(fake.methodLog);
        if (row.mode === "incoming-error") {
          assert.ok(
            methods.includes("callHierarchy/incomingCalls"),
            `rig sanity (${row.mode}): fake gopls must have received callHierarchy/incomingCalls; got ${JSON.stringify(methods)}`
          );
        } else if (row.mode === "no-capability") {
          assert.ok(
            methods.includes("initialize"),
            `rig sanity (${row.mode}): fake gopls must have received initialize; got ${JSON.stringify(methods)}`
          );
        }

        const textRes = await runC80(["callers", "pkg/helper.go::UnusedHelper"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra,
          timeoutMs: 30000,
        });
        assert.strictEqual(textRes.status, 0);
        assertCallersTextHeader(textRes.stdout, r, "pkg/helper.go", `fake ${row.mode} text`);
        assert.match(
          textRes.stdout,
          /0 callers \(unverified:\s*[^)]+\)/,
          `${row.mode}: text mode must render "0 callers (unverified: <reason>)"; got:\n${textRes.stdout}`
        );
        assert.ok(
          !textRes.stdout.includes("provenZero"),
          `${row.mode}: text mode must NEVER claim provenZero; got:\n${textRes.stdout}`
        );
      });
    });
  }
});

// ===========================================================================
// Suite 6: Workspace-Only `--usages` Invariant (TypeScript + External Sibling)
//   Includes `../ws-external/**/*.ts` in tsconfig.json (deliberately sharing
//   the `ws` path prefix to catch missing `path.sep` boundary bugs!) so the TS
//   language service genuinely indexes and references `computeScore` outside
//   `workspaceRoot`. Asserts 100% of `result.usages` stay strictly inside
//   `canonicalRoot(ws)` with ZERO external leakage in JSON or text mode.
// ===========================================================================

test("Phase 2 [Workspace-Only --usages]: excludes external sibling files (including same-prefix ../ws-external) 100% of the time", async () => {
  await withIsolatedWorkspace(
    "usg",
    async (sb) => {
      linkTypeScript(sb.ws);

      const libTs = [
        "// Library inside workspaceRoot.",
        "",
        "export function computeScore(base: number): number {",
        "  return base * 5;",
        "}",
        "",
      ].join("\n");

      const appTs = [
        'import { computeScore } from "./lib";',
        "",
        "export function runWorkspaceApp(input: number): number {",
        "  const workspaceOnlyMarker = computeScore(input + 1);",
        "  return workspaceOnlyMarker;",
        "}",
        "",
      ].join("\n");

      const outsideTs = [
        'import { computeScore } from "../ws/src/lib";',
        "",
        "export function externalLeakSentinel(input: number): number {",
        "  const externalOnlyToken = computeScore(input + 99);",
        "  return externalOnlyToken;",
        "}",
        "",
      ].join("\n");

      // Create sibling directory `ws-external` beside `ws` (shares prefix `.../ws`!).
      const extDir = path.join(sb.parentDir, "ws-external");
      writeFiles(extDir, {
        "outside.ts": outsideTs,
      });

      writeFiles(sb.ws, {
        "tsconfig.json": JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "CommonJS",
              moduleResolution: "node",
              strict: true,
              noEmit: true,
            },
            include: ["src/**/*.ts", "../ws-external/**/*.ts"],
          },
          null,
          2
        ),
        "src/lib.ts": libTs,
        "src/app.ts": appTs,
      });

      const lineComputeScore = lineOf(libTs, /^export function computeScore\b/);
      const appAbs = fs.realpathSync(path.join(sb.ws, "src/app.ts"));
      const outsideAbs = fs.realpathSync(path.join(extDir, "outside.ts"));
      assert.strictEqual(
        isInsideRoot(outsideAbs, sb.ws),
        false,
        "rig precondition: outside.ts must be strictly outside ws"
      );

      // 6a. Without --usages: usages field omitted and no --- usages --- section.
      const withoutJson = await runC80(
        ["callers", "src/lib.ts::computeScore", "--root", sb.ws, "--wait-ready", "30000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        withoutJson.status,
        0,
        `usages suite without --usages must exit 0; stdout=${withoutJson.stdout} stderr=${withoutJson.stderr}`
      );
      assertValidCallersEnvelope(withoutJson, "usages omitted");
      assert.strictEqual(withoutJson.json.ok, true);
      assertCallersBaseResult(withoutJson.json.result, {
        label: "usages omitted",
        ws: sb.ws,
        expectedSymbolIncludes: "computeScore",
        expectedFileRel: "src/lib.ts",
        expectedLine: lineComputeScore,
        expectedLanguageId: "typescript",
        expectedProvenZero: false,
        expectedTruncated: false,
        expectUsages: false,
      });

      // 6b. With --usages: JSON result.usages contains workspace usage (src/app.ts)
      // and ZERO entries outside canonical workspaceRoot (never ../ws-external/outside.ts).
      const withJson = await runC80(
        ["callers", "src/lib.ts::computeScore", "--root", sb.ws, "--usages", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        withJson.status,
        0,
        `usages suite --usages JSON must exit 0; stdout=${withJson.stdout} stderr=${withJson.stderr}`
      );
      assertValidCallersEnvelope(withJson, "usages --usages JSON");
      assert.strictEqual(withJson.json.ok, true);
      const r = withJson.json.result;
      assertCallersBaseResult(r, {
        label: "usages --usages JSON",
        ws: sb.ws,
        expectedSymbolIncludes: "computeScore",
        expectedFileRel: "src/lib.ts",
        expectedLine: lineComputeScore,
        expectedLanguageId: "typescript",
        expectedProvenZero: false,
        expectedTruncated: false,
        expectUsages: true,
      });
      assertCallerEntriesValid(r.callers, sb.ws, "usages --usages callers");

      assert.ok(r.usages.length >= 1, `expected at least 1 workspace usage window, got ${JSON.stringify(r.usages)}`);
      for (const [idx, u] of r.usages.entries()) {
        assert.strictEqual(typeof u.file, "string", `usages[${idx}].file must be string`);
        assert.ok(path.isAbsolute(u.file), `usages[${idx}].file must be absolute, got ${JSON.stringify(u.file)}`);
        assert.strictEqual(
          isInsideRoot(u.file, sb.ws),
          true,
          `usages[${idx}].file (${u.file}) LEAKED outside workspaceRoot (${sb.ws})!`
        );
        assert.notStrictEqual(
          fs.realpathSync(u.file),
          outsideAbs,
          `usages[${idx}] must NEVER include external file ${outsideAbs}`
        );
        assert.strictEqual(Number.isInteger(u.startLine) && u.startLine >= 1, true, `usages[${idx}].startLine must be 1-based integer`);
        assert.strictEqual(
          Number.isInteger(u.endLine) && u.endLine >= u.startLine,
          true,
          `usages[${idx}].endLine (${u.endLine}) must be >= startLine (${u.startLine})`
        );
        assert.strictEqual(typeof u.text, "string", `usages[${idx}].text must be string`);
        assert.ok(u.text.trim().length > 0, `usages[${idx}].text must be non-empty`);
        assert.ok(
          !u.text.includes("externalLeakSentinel") && !u.text.includes("externalOnlyToken"),
          `usages[${idx}].text must NEVER leak external file contents: ${JSON.stringify(u.text)}`
        );
      }

      const appUsage = r.usages.find(
        (u) => fs.realpathSync(u.file) === appAbs && u.text.includes("computeScore")
      );
      assert.ok(
        appUsage,
        `expected workspace usage window from src/app.ts referencing computeScore; got ${JSON.stringify(r.usages)}`
      );

      // 6c. Text mode with --usages renders --- usages --- without external leakage.
      const withText = await runC80(
        ["callers", "src/lib.ts::computeScore", "--root", sb.ws, "--usages"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(withText.status, 0);
      assert.ok(
        withText.stdout.includes("--- usages ---"),
        `--usages text mode must render "--- usages ---"; got:\n${withText.stdout}`
      );
      const usagesSection = withText.stdout.split("--- usages ---")[1] || "";
      assert.ok(
        usagesSection.includes("workspaceOnlyMarker") || usagesSection.includes("computeScore"),
        `--- usages --- section must include workspace usage code:\n${usagesSection}`
      );
      assert.ok(
        !usagesSection.includes("externalLeakSentinel") &&
          !usagesSection.includes("externalOnlyToken") &&
          !usagesSection.includes("ws-external"),
        `--- usages --- section must NEVER leak external file contents:\n${usagesSection}`
      );
    },
    { parentWithSibling: true }
  );
});

// ===========================================================================
// Suite 7: `orderSurfaceByRelevance` Multi-Language Contract Test
//   Generalizes header matching beyond Rust's `API surface for \`X\`` so
//   relevance ordering ranks relevant members first on Rust, TypeScript, Go,
//   Python, C#, and subset member headers, while preserving surrounding data
//   shape blocks, fences, purity, and exact line multiset permutation.
// ===========================================================================

test("Phase 2 [surfaceRelevance]: orderSurfaceByRelevance ranks relevant members first across Rust, TS, Go, Python, and C#", async (t) => {
  const { mod, cleanup } = bundleCore(
    "c80-v82-p2-surface-relevance",
    `export { orderSurfaceByRelevance } from "../src/core/surfaceRelevance";\n`
  );
  bundleCleanups.push(cleanup);
  const { orderSurfaceByRelevance } = mod;
  assert.strictEqual(typeof orderSurfaceByRelevance, "function", "orderSurfaceByRelevance must be exported");

  const FENCE = "```";

  const langCases = [
    {
      row: "Rust (API surface for `MemCache`, bare fence)",
      header: "API surface for `MemCache` (real signatures, use these exact names, do not invent):",
      fenceOpen: FENCE,
      shapeFence: `${FENCE}rust\nstruct MemCache {\n    generation: u32,\n}\n${FENCE}`,
      sigs: [
        "pub fn new(capacity: usize) -> Self",
        "pub fn insert(&mut self, key: ShardKey, value: Vec<u8>)",
        "pub fn remove(&mut self, key: &ShardKey) -> Option<Vec<u8>>",
        "pub fn clear(&mut self)",
        "pub fn pending_append_bytes(&self) -> u64",
        "pub fn buffer_size_total(&self) -> u64",
        "pub fn shrink_to_fit(&mut self)",
      ],
      needed: "pub fn buffer_size_total(&self) -> u64",
      decoy: "pub fn pending_append_bytes(&self) -> u64",
      ctx: {
        targetText: "fn capture_snapshot(cache: &MemCache) -> u64 { cache.buffer_size_total() }",
        evidenceText: "assert_eq!(snap.required_disk_space, cache.buffer_size_total());",
      },
    },
    {
      row: "TypeScript (Members of `MemCache`, ```ts fence)",
      header: "Members of `MemCache` (real signatures, use these exact names, do not invent):",
      fenceOpen: `${FENCE}ts`,
      shapeFence: `${FENCE}ts\ninterface MemCache {\n  generation: number;\n}\n${FENCE}`,
      sigs: [
        "insert(key: ShardKey, value: Uint8Array): void",
        "remove(key: ShardKey): Uint8Array | undefined",
        "clear(): void",
        "evictOldest(): ShardKey | undefined",
        "pendingAppendBytes(): number",
        "bufferSizeTotal(): number",
        "shrinkToFit(): void",
      ],
      needed: "bufferSizeTotal(): number",
      decoy: "pendingAppendBytes(): number",
      ctx: {
        targetText: "function captureSnapshot(cache: MemCache): number { return cache.bufferSizeTotal(); }",
        evidenceText: "Expected snap.requiredDiskSpace to equal cache.bufferSizeTotal()",
      },
    },
    {
      row: "Go (Members of `MemCache`, ```go fence)",
      header: "Members of `MemCache` (real signatures, use these exact names, do not invent):",
      fenceOpen: `${FENCE}go`,
      shapeFence: `${FENCE}go\ntype MemCache struct {\n\tGeneration uint32\n}\n${FENCE}`,
      sigs: [
        "Insert(key ShardKey, value []byte)",
        "Remove(key ShardKey) ([]byte, bool)",
        "Clear()",
        "EvictOldest() (ShardKey, bool)",
        "PendingAppendBytes() uint64",
        "BufferSizeTotal() uint64",
        "ShrinkToFit()",
      ],
      needed: "BufferSizeTotal() uint64",
      decoy: "PendingAppendBytes() uint64",
      ctx: {
        targetText: "func captureSnapshot(cache *MemCache) uint64 { return cache.BufferSizeTotal() }",
        evidenceText: "got 0, want cache.BufferSizeTotal()",
      },
    },
    {
      row: "Python (Members of `MemCache`, ```python fence)",
      header: "Members of `MemCache` (real signatures, use these exact names, do not invent):",
      fenceOpen: `${FENCE}python`,
      shapeFence: `${FENCE}python\nclass MemCache:\n    generation: int\n${FENCE}`,
      sigs: [
        "def insert(self, key: ShardKey, value: bytes) -> None",
        "def remove(self, key: ShardKey) -> bytes | None",
        "def clear(self) -> None",
        "def evict_oldest(self) -> ShardKey | None",
        "def pending_append_bytes(self) -> int",
        "def buffer_size_total(self) -> int",
        "def shrink_to_fit(self) -> None",
      ],
      needed: "def buffer_size_total(self) -> int",
      decoy: "def pending_append_bytes(self) -> int",
      ctx: {
        targetText: "def capture_snapshot(cache: MemCache) -> int:\n    return cache.buffer_size_total()",
        evidenceText: "AssertionError: expected cache.buffer_size_total()",
      },
    },
    {
      row: "C# (Members of `MemCache`, ```cs fence)",
      header: "Members of `MemCache` (real signatures, use these exact names, do not invent):",
      fenceOpen: `${FENCE}cs`,
      shapeFence: `${FENCE}cs\nclass MemCache {\n    public uint Generation;\n}\n${FENCE}`,
      sigs: [
        "void Insert(ShardKey key, byte[] value)",
        "byte[]? Remove(ShardKey key)",
        "void Clear()",
        "ShardKey? EvictOldest()",
        "ulong PendingAppendBytes()",
        "ulong BufferSizeTotal()",
        "void ShrinkToFit()",
      ],
      needed: "ulong BufferSizeTotal()",
      decoy: "ulong PendingAppendBytes()",
      ctx: {
        targetText: "ulong CaptureSnapshot(MemCache cache) => cache.BufferSizeTotal();",
        evidenceText: "Assert.Equal(cache.BufferSizeTotal(), snap.RequiredDiskSpace);",
      },
    },
    {
      row: "Subset header (Members of `Ledger` (a subset — ...), ```go fence)",
      header: "Members of `Ledger` (a subset — the first 7 of 121; real signatures, use these exact names, do not invent):",
      fenceOpen: `${FENCE}go`,
      shapeFence: `${FENCE}go\ntype Ledger struct {\n\tEpoch uint64\n}\n${FENCE}`,
      sigs: [
        "Open(path string) error",
        "Close() error",
        "Flush() error",
        "Compact() error",
        "PendingBytes() uint64",
        "CommitWatermark() uint64",
        "Reset()",
      ],
      needed: "CommitWatermark() uint64",
      decoy: "PendingBytes() uint64",
      ctx: {
        targetText: "func verifyWatermark(l *Ledger) uint64 { return l.CommitWatermark() }",
        evidenceText: "expected l.CommitWatermark() to advance",
      },
    },
  ];

  const multiset = (xs) => {
    const m = new Map();
    for (const x of xs) m.set(x, (m.get(x) || 0) + 1);
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  };

  for (const row of langCases) {
    await t.test(`7. ${row.row}`, () => {
      const surface = [
        "Data shape of `MemCache` (fields and types, nested):\n" + row.shapeFence,
        `${row.header}\n${row.fenceOpen}\n${row.sigs.join("\n")}\n${FENCE}`,
        "You may call the members of `MemCache` shown above. Do not invent others.",
      ].join("\n\n");

      // Empty context leaves the entire surface byte-identical.
      assert.strictEqual(
        orderSurfaceByRelevance(surface, { targetText: "" }),
        surface,
        `${row.row}: empty context must return surface byte-identical`
      );

      const out = orderSurfaceByRelevance(surface, row.ctx);
      const inLines = surface.split("\n");
      const outLines = out.split("\n");
      assert.strictEqual(outLines.length, inLines.length, `${row.row}: line count must not change`);

      const headerIdx = inLines.indexOf(row.header);
      assert.ok(headerIdx >= 0, `${row.row}: fixture bug: header not found`);
      const openIdx = headerIdx + 1;
      const closeIdx = openIdx + row.sigs.length + 1;

      // Every line outside the member signature block must remain byte-identical at its exact index.
      for (let i = 0; i < inLines.length; i += 1) {
        if (i > openIdx && i < closeIdx) continue;
        assert.strictEqual(
          outLines[i],
          inLines[i],
          `${row.row}: line ${i} outside member block changed (${JSON.stringify(inLines[i])} -> ${JSON.stringify(outLines[i])})`
        );
      }

      const moved = outLines.slice(openIdx + 1, closeIdx);
      assert.deepStrictEqual(
        multiset(moved),
        multiset(row.sigs),
        `${row.row}: reordered member lines must be an exact permutation of input signatures`
      );

      const beforeIdx = row.sigs.indexOf(row.needed);
      const afterIdx = moved.indexOf(row.needed);
      const decoyAfterIdx = moved.indexOf(row.decoy);
      assert.ok(
        afterIdx < beforeIdx,
        `${row.row}: relevant member ${JSON.stringify(row.needed)} must rise (was index ${beforeIdx}, stayed at ${afterIdx}); reordered=${JSON.stringify(moved)}`
      );
      assert.strictEqual(
        afterIdx,
        0,
        `${row.row}: uniquely matching member ${JSON.stringify(row.needed)} must rank #1 (index 0), got index ${afterIdx}; reordered=${JSON.stringify(moved)}`
      );
      assert.ok(
        afterIdx < decoyAfterIdx,
        `${row.row}: needed member (${afterIdx}) must outrank decoy (${decoyAfterIdx})`
      );
    });
  }
});
