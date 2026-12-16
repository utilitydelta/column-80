"use strict";

// Blind Oracle contract tests for session-v91 Phase 2 (`c80` v0.6.0):
//   Section 2: Filtered Outlines (`--match`, `--kind`) & Directory Outlines (`c80 outline <dir...>`)
//   Section 3A: `c80 pack --usages` Budget Reservation & `< 9,500 B` Shell Cap
//   Section 3B: Batched `c80 body --with-imports` Per-File Deduplication
//   Section 3C: Single-Symbol `c80 shape` & `c80 body` Shell-Safe Defaults (`2200` tokens)
//   Section 4: Declaration Window in `c80 refs` (`definitionWindow`, `--no-def`)
//
// Strictly black-box against `node dist/c80.cjs` and the frozen CLI/wire
// contract in `session-v91/goal.md`. Zero imports from `src/` or `dist/`.
//
// Isolation: every daemon suite uses a fresh 0700 `C80_RUNTIME_DIR` (< 100 B
// socket path), pins `C80_IDLE_MS=600000`, stops `c80d` via `c80 stop --root`,
// asserts zero surviving `c80d` / child LSP processes (Linux `/proc/<pid>/stat`
// zombie-aware), deletes temp dirs, and reaps any tracked PIDs in `test.after`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v91-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const SHELL_SAFE_BYTES = 9500;
const SHELL_CAP_BYTES = 10240;
const DEFAULT_OUTLINE_DIR_MAX_FILES = 60;

const VALID_OUTLINE_KINDS = new Set([
  "function",
  "module",
  "class",
  "struct",
  "interface",
  "trait",
  "enum",
  "type",
  "impl",
  "method",
  "constructor",
  "constant",
  "variable",
  "field",
  "reexport",
  "import",
  "macro",
  "other",
]);

const VALID_PACK_DROPPED_SECTIONS = new Set([
  "imports",
  "shape",
  "reach",
  "callers",
  "usages",
]);

const VALID_PACK_DROPPED_CAUSES = new Set([
  "not-found",
  "budget",
  "max-types",
  "ambiguous",
  "truncated",
]);

const FORBIDDEN_PATH_SEGMENTS_RE =
  /(?:^|\/)(?:\.git|target|node_modules|bin|obj|\.venv|vendor|\.[^/]+)\//i;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// ---------------------------------------------------------------------------
// Host toolchain probes (skip ONLY when a language toolchain is truly absent)
// ---------------------------------------------------------------------------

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

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");
const HAS_GO = hasBinary("gopls") && hasBinary("go");

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();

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

function normalizedLines(text) {
  return String(text).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
}

function lineOf(content, pattern) {
  const lines = normalizedLines(content);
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

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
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

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], {
    encoding: "utf8",
    timeout: 10000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0) {
        const state = stat.slice(close + 1).trimStart()[0];
        if (state === "Z" || state === "X") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function snapshotSandboxDaemons(sb) {
  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    if (!fs.existsSync(r) || !fs.existsSync(sb.runtimeDir)) continue;
    try {
      const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", r, "--json"], {
        cwd: r,
        env: buildCliEnv(sb.runtimeDir, sb.envExtra),
        encoding: "utf8",
        timeout: 15000,
      });
      if (res.status === 0) {
        const parsed = JSON.parse((res.stdout || "").trim());
        if (parsed?.result && Number.isInteger(parsed.result.pid)) {
          sb.daemonPids.add(parsed.result.pid);
          trackedPids.add(parsed.result.pid);
        }
      }
    } catch {
      // best-effort status lookup
    }
  }

  try {
    for (const ent of fs.readdirSync(sb.runtimeDir)) {
      if (!ent.endsWith(".pid")) continue;
      const pid = Number(fs.readFileSync(path.join(sb.runtimeDir, ent), "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        sb.daemonPids.add(pid);
        trackedPids.add(pid);
      }
    }
  } catch {
    // ignore
  }

  const psEntries = listPsEntries();
  for (const e of psEntries) {
    if (e.command.includes(sb.runtimeDir)) {
      if (e.command.includes("c80d")) {
        sb.daemonPids.add(e.pid);
      } else {
        sb.childPids.add(e.pid);
      }
      trackedPids.add(e.pid);
    }
  }

  const queue = [...sb.daemonPids];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const e of psEntries) {
      if (e.ppid === parent && !seen.has(e.pid)) {
        seen.add(e.pid);
        sb.childPids.add(e.pid);
        trackedPids.add(e.pid);
        queue.push(e.pid);
      }
    }
  }
}

async function waitForSandboxProcessesDead(sb, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const psEntries = listPsEntries();
    const aliveDaemons = [...sb.daemonPids].filter(isPidAlive);
    const aliveChildren = [...sb.childPids].filter(isPidAlive);
    const runtimeLeaks = psEntries
      .filter((e) => isPidAlive(e.pid) && e.command.includes(sb.runtimeDir))
      .map((e) => `${e.pid}:${e.command}`);
    if (aliveDaemons.length === 0 && aliveChildren.length === 0 && runtimeLeaks.length === 0) {
      return { aliveDaemons, aliveChildren, runtimeLeaks };
    }
    if (Date.now() >= deadline) {
      return { aliveDaemons, aliveChildren, runtimeLeaks };
    }
    await sleep(100);
  }
}

async function stopAndAssertZeroOrphans(sb, label) {
  snapshotSandboxDaemons(sb);
  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    const stopRes = await runC80(["stop", "--root", r, "--json"], {
      cwd: r,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
      timeoutMs: 20000,
    });
    assert.strictEqual(
      stopRes.status,
      0,
      `${label}: c80 stop must exit 0 (status=${stopRes.status})\nstdout:\n${stopRes.stdout}\nstderr:\n${stopRes.stderr}`,
    );
    assertValidEnvelope(stopRes, `${label} stop`, "stop");
    assert.strictEqual(stopRes.json.ok, true, `${label}: stop envelope.ok must be true`);
  }

  const state = await waitForSandboxProcessesDead(sb, 8000);
  assert.deepStrictEqual(
    state.aliveDaemons,
    [],
    `${label}: live c80d PIDs survived c80 stop: ${JSON.stringify(state.aliveDaemons)}`,
  );
  assert.deepStrictEqual(
    state.aliveChildren,
    [],
    `${label}: live child LSP PIDs survived c80 stop: ${JSON.stringify(state.aliveChildren)}`,
  );
  assert.deepStrictEqual(
    state.runtimeLeaks,
    [],
    `${label}: processes referencing C80_RUNTIME_DIR survived c80 stop: ${JSON.stringify(state.runtimeLeaks)}`,
  );
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  snapshotSandboxDaemons(sb);
  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    if (!fs.existsSync(r) || !fs.existsSync(sb.runtimeDir)) continue;
    try {
      await runC80(["stop", "--root", r, "--json"], {
        cwd: r,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
        timeoutMs: 15000,
      });
    } catch {
      try {
        spawnSync(process.execPath, [C80_BIN, "stop", "--root", r, "--json"], {
          cwd: r,
          env: buildCliEnv(sb.runtimeDir, sb.envExtra),
          encoding: "utf8",
          timeout: 15000,
        });
      } catch {
        // best-effort shutdown; test.after kills survivors
      }
    }
  }

  const state = await waitForSandboxProcessesDead(sb, 3000);
  for (const pid of [...state.aliveDaemons, ...state.aliveChildren]) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c91p2-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "0".repeat(32) + ".sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`,
  );
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c91p2-${tag}-w-`)));
  initGitRepo(ws);
  const sb = {
    runtimeDir,
    ws,
    extraRoots: [],
    extraDirs: [],
    envExtra: {},
    daemonPids: new Set(),
    childPids: new Set(),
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
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be object`);
  assert.strictEqual(typeof res.json.meta.workspaceRoot, "string", `${label}: meta.workspaceRoot must be string`);
  assert.strictEqual(typeof res.json.meta.queryMs, "number", `${label}: meta.queryMs must be number`);
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: meta.warnings must be array`);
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

function assertTextOk(res, label) {
  assert.strictEqual(
    res.status,
    0,
    `${label}: expected text exit 0, got status=${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  return res.stdout;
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
  return res.json;
}

function assertShellSafeText(text, label) {
  const bytes = Buffer.byteLength(text, "utf8");
  assert.ok(
    bytes <= SHELL_SAFE_BYTES && bytes < SHELL_CAP_BYTES,
    `${label}: serialized text (${bytes} B) must stay <= ${SHELL_SAFE_BYTES} B (< ${SHELL_CAP_BYTES} B)`,
  );
  return bytes;
}

function assertOutlineSymbolValid(sym, label) {
  assert.ok(sym && typeof sym === "object", `${label}: OutlineSymbol must be object`);
  assert.strictEqual(typeof sym.name, "string", `${label}: name must be string`);
  assert.strictEqual(typeof sym.qualifiedName, "string", `${label}: qualifiedName must be string`);
  assert.ok(
    VALID_OUTLINE_KINDS.has(sym.kind),
    `${label}: invalid OutlineSymbolKind ${JSON.stringify(sym.kind)} on ${sym.name}`,
  );
  assert.strictEqual(typeof sym.signature, "string", `${label}: signature must be string`);
  assert.ok(Number.isInteger(sym.startLine) && sym.startLine >= 1, `${label}: startLine invalid`);
  assert.ok(Number.isInteger(sym.endLine) && sym.endLine >= sym.startLine, `${label}: endLine invalid`);
  assert.ok(Number.isInteger(sym.defLine) && sym.defLine >= 1, `${label}: defLine invalid`);
  assert.strictEqual(typeof sym.exported, "boolean", `${label}: exported must be boolean`);
  if (sym.children !== undefined) {
    assert.ok(Array.isArray(sym.children), `${label}: children must be array`);
    for (const child of sym.children) {
      assertOutlineSymbolValid(child, `${label}.${sym.name}`);
    }
  }
}

function assertSingleOutlineResult(result, expectedAbsFile, expectedLang, label) {
  assert.ok(result && typeof result === "object", `${label}: OutlineResult must be object`);
  assert.strictEqual(
    result.batch,
    undefined,
    `${label}: single-file OutlineResult must NOT be wrapped in batch: true`,
  );
  assert.strictEqual(
    canon(result.file),
    canon(expectedAbsFile),
    `${label}: result.file expected ${canon(expectedAbsFile)}, got ${result.file}`,
  );
  if (expectedLang) {
    assert.strictEqual(result.languageId, expectedLang, `${label}: languageId mismatch`);
  }
  assert.ok(Number.isInteger(result.totalLines) && result.totalLines >= 1, `${label}: totalLines invalid`);
  assert.ok(Array.isArray(result.symbols), `${label}: symbols must be array`);
  assert.strictEqual(typeof result.truncated, "boolean", `${label}: truncated must be boolean`);
  assert.strictEqual(typeof result.omittedCount, "number", `${label}: omittedCount must be number`);
  for (const sym of result.symbols) {
    assertOutlineSymbolValid(sym, label);
  }
}

function flattenOutlineSymbols(symbols) {
  const out = [];
  for (const sym of symbols || []) {
    out.push(sym);
    if (Array.isArray(sym.children)) {
      out.push(...flattenOutlineSymbols(sym.children));
    }
  }
  return out;
}

/**
 * Extracts normalized `OutlineResult[]` from a directory/multi-file outline JSON
 * payload regardless of whether the directory wrapper uses `results: BatchOutlineItem[]`
 * or `files: OutlineResult[]` (both conform to the additive `DirectoryOutlineResult`
 * contract while preserving strict single-file `OutlineResult` compatibility).
 */
function extractDirectoryOutlineResults(result, workspaceRoot, label) {
  assert.ok(result && typeof result === "object", `${label}: directory outline result must be object`);
  const rawList = Array.isArray(result.results)
    ? result.results
    : Array.isArray(result.files)
      ? result.files
      : null;
  assert.ok(
    rawList !== null,
    `${label}: directory outline JSON must expose results[] or files[], got keys ${JSON.stringify(Object.keys(result))}`,
  );
  const out = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (item && typeof item === "object" && "ok" in item) {
      assert.strictEqual(
        item.ok,
        true,
        `${label}: item[${i}] (${item.file}) expected ok=true, got ${JSON.stringify(item.error)}`,
      );
      assert.ok(item.result && typeof item.result === "object", `${label}: item[${i}].result missing`);
      out.push(item.result);
    } else {
      out.push(item);
    }
  }
  for (let i = 0; i < out.length; i += 1) {
    const r = out[i];
    assert.ok(r && typeof r.file === "string", `${label}: entry[${i}].file must be string`);
    assert.ok(
      isInsideDir(r.file, workspaceRoot),
      `${label}: workspace-only violation — ${r.file} outside ${workspaceRoot}`,
    );
    const rel = displayRelPath(r.file, workspaceRoot);
    assert.doesNotMatch(
      rel,
      FORBIDDEN_PATH_SEGMENTS_RE,
      `${label}: forbidden path included in directory outline: ${rel}`,
    );
    assert.ok(Array.isArray(r.symbols), `${label}: entry[${i}].symbols must be array`);
    for (const sym of r.symbols) {
      assertOutlineSymbolValid(sym, `${label}[${rel}]`);
    }
  }
  return out;
}

function assertVerbatimWindow(win, expectedAbsFile, expectedDeclLine, contextLines, label) {
  assert.ok(win && typeof win === "object", `${label}: window must be object`);
  assert.strictEqual(typeof win.file, "string", `${label}: window.file must be string`);
  assert.ok(path.isAbsolute(win.file), `${label}: window.file must be absolute, got ${win.file}`);
  assert.strictEqual(
    canon(win.file),
    canon(expectedAbsFile),
    `${label}: window.file mismatch (expected ${canon(expectedAbsFile)}, got ${win.file})`,
  );
  assert.ok(Number.isInteger(win.startLine) && win.startLine >= 1, `${label}: startLine invalid`);
  assert.ok(
    Number.isInteger(win.endLine) && win.endLine >= win.startLine,
    `${label}: endLine invalid`,
  );
  assert.ok(
    win.startLine <= expectedDeclLine && expectedDeclLine <= win.endLine,
    `${label}: declaration line ${expectedDeclLine} must fall within [${win.startLine}, ${win.endLine}]`,
  );
  if (typeof contextLines === "number") {
    const diskLines = normalizedLines(fs.readFileSync(expectedAbsFile, "utf8"));
    const expectedStart = Math.max(1, expectedDeclLine - contextLines);
    const expectedEnd = Math.min(diskLines.length, expectedDeclLine + contextLines);
    assert.ok(
      win.startLine <= expectedStart,
      `${label}: startLine=${win.startLine} should cover at least decl-${contextLines}=${expectedStart}`,
    );
    assert.ok(
      win.endLine >= expectedEnd,
      `${label}: endLine=${win.endLine} should cover at least decl+${contextLines}=${expectedEnd}`,
    );
    const expectedSlice = diskLines.slice(win.startLine - 1, win.endLine).join("\n");
    assert.strictEqual(
      win.text,
      expectedSlice,
      `${label}: definitionWindow.text must match exact verbatim disk lines ${win.startLine}-${win.endLine} (preserving indentation)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Fixture Generators
// ---------------------------------------------------------------------------

function makeLargeTsShardCoreFile() {
  const lines = [
    `/** Top-level lifecycle state for a shard flight entry. */`,
    `export enum Flight {`,
    `  Idle = "idle",`,
    `  InFlight = "in_flight",`,
    `  Committed = "committed",`,
    `}`,
    ``,
    `/** Slot payload fed into the sequencer ring buffer. */`,
    `export interface FedSlot {`,
    `  readonly slotId: number;`,
    `  readonly epoch: number;`,
    `  readonly digest: string;`,
    `}`,
    ``,
    `/** Marker used exclusively in a method signature to test signature matching. */`,
    `export type RewindAnchor = {`,
    `  readonly generation: number;`,
    `  readonly lsn: number;`,
    `};`,
    ``,
    `export const SHARD_MAX_EPOCHS = 4096;`,
    ``,
    `export function inspectShardMetrics(epoch: number, depth: number): number {`,
    `  return epoch * 31 + depth;`,
    `}`,
    ``,
    `/** Sequencer state machine modeled after a large multi-method core struct. */`,
    `export class ShardCore {`,
    `  private epoch = 0;`,
    `  private committedIndex = 0;`,
    ``,
  ];

  // 84 filler methods with verbose JSDoc & multi-param signatures so unfiltered
  // `c80 outline` overflows the 2000-token budget and triggers depth-1 collapse.
  for (let i = 1; i <= 42; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `  /** Evaluates routine checkpoint accounting invariant number ${id} for shard partition bookkeeping and queue balancing. */`,
      `  public fillerStep${id}(partitionKey: string, sequenceNumber: number, quorumWeight: number): number {`,
      `    return partitionKey.length + sequenceNumber + quorumWeight + this.epoch + ${i};`,
      `  }`,
      ``,
    );
  }

  // Target nested methods in the middle of the giant class
  lines.push(
    `  /** Marks a slot as fed and committed in the shard ledger. */`,
    `  public fedCommitted(slot: FedSlot): boolean {`,
    `    this.committedIndex = slot.slotId;`,
    `    return slot.epoch >= this.epoch;`,
    `  }`,
    ``,
    `  /** Truncates uncommitted log segments beyond the given epoch boundary. */`,
    `  public truncateLog(targetEpoch: number, reason: string): number {`,
    `    this.epoch = targetEpoch;`,
    `    return reason.length + this.committedIndex;`,
    `  }`,
    ``,
    `  /** Rewinds the sequencer cursor back to an earlier committed flight state. */`,
    `  public rewindCursor(targetIndex: number): Flight {`,
    `    this.committedIndex = targetIndex;`,
    `    return targetIndex === 0 ? Flight.Idle : Flight.InFlight;`,
    `  }`,
    ``,
    `  /** Signature-only match target referencing RewindAnchor without naming rewind in the method name. */`,
    `  public applyJournalTail(marker: RewindAnchor): number {`,
    `    return marker.generation + marker.lsn;`,
    `  }`,
    ``,
  );

  for (let i = 43; i <= 84; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `  /** Evaluates routine checkpoint accounting invariant number ${id} for shard partition bookkeeping and queue balancing. */`,
      `  public fillerStep${id}(partitionKey: string, sequenceNumber: number, quorumWeight: number): number {`,
      `    return partitionKey.length + sequenceNumber + quorumWeight + this.epoch + ${i};`,
      `  }`,
      ``,
    );
  }

  lines.push(`}`, ``);
  return lines.join("\n");
}

function makeLargeRustSequencerFile() {
  const lines = [
    `/// Lifecycle state for an in-flight shard operation.`,
    `#[derive(Debug, Clone, Copy, PartialEq, Eq)]`,
    `pub enum Flight {`,
    `    Idle,`,
    `    InFlight,`,
    `    Committed,`,
    `}`,
    ``,
    `/// Slot payload fed into the shard sequencer.`,
    `#[derive(Debug, Clone, Copy, PartialEq, Eq)]`,
    `pub enum FedSlot {`,
    `    Empty,`,
    `    Occupied(u64),`,
    `}`,
    ``,
    `/// Anchor marker referenced only in a method signature.`,
    `#[derive(Debug, Clone, Copy, PartialEq, Eq)]`,
    `pub struct RewindAnchor {`,
    `    pub generation: u64,`,
    `    pub lsn: u64,`,
    `}`,
    ``,
    `pub const SHARD_MAX_EPOCHS: u64 = 4096;`,
    ``,
    `pub fn inspect_shard_metrics(epoch: u64, depth: u64) -> u64 {`,
    `    epoch.saturating_mul(31).saturating_add(depth)`,
    `}`,
    ``,
    `/// Core sequencer state machine with many inherent methods.`,
    `#[derive(Debug, Default)]`,
    `pub struct ShardCore {`,
    `    pub epoch: u64,`,
    `    pub committed_index: u64,`,
    `}`,
    ``,
    `impl ShardCore {`,
  ];

  for (let i = 1; i <= 42; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `    /// Evaluates routine checkpoint accounting invariant number ${id} for shard partition bookkeeping.`,
      `    pub fn filler_step_${id}(&self, partition_id: u64, sequence_num: u64, quorum_weight: u64) -> u64 {`,
      `        self.epoch + partition_id + sequence_num + quorum_weight + ${i}`,
      `    }`,
      ``,
    );
  }

  lines.push(
    `    /// Records that a fed slot has been durably committed.`,
    `    pub fn fed_committed(&mut self, slot: FedSlot) -> bool {`,
    `        match slot {`,
    `            FedSlot::Empty => false,`,
    `            FedSlot::Occupied(idx) => {`,
    `                self.committed_index = idx;`,
    `                true`,
    `            }`,
    `        }`,
    `    }`,
    ``,
    `    /// Truncates the shard WAL back to the specified epoch boundary.`,
    `    pub fn truncate_wal(&mut self, target_epoch: u64) -> u64 {`,
    `        self.epoch = target_epoch;`,
    `        self.committed_index`,
    `    }`,
    ``,
    `    /// Rewinds the sequencer cursor to a prior committed slot.`,
    `    pub fn rewind_slot(&mut self, target_index: u64) -> Flight {`,
    `        self.committed_index = target_index;`,
    `        if target_index == 0 { Flight::Idle } else { Flight::InFlight }`,
    `    }`,
    ``,
    `    /// Applies a journal tail marker (signature-only match for RewindAnchor).`,
    `    pub fn apply_journal_tail(&self, anchor: RewindAnchor) -> u64 {`,
    `        anchor.generation + anchor.lsn`,
    `    }`,
    ``,
  );

  for (let i = 43; i <= 84; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `    /// Evaluates routine checkpoint accounting invariant number ${id} for shard partition bookkeeping.`,
      `    pub fn filler_step_${id}(&self, partition_id: u64, sequence_num: u64, quorum_weight: u64) -> u64 {`,
      `        self.epoch + partition_id + sequence_num + quorum_weight + ${i}`,
      `    }`,
      ``,
    );
  }

  lines.push(`}`, ``);
  return lines.join("\n");
}

function makeTsInterfaceWithFields(name, fieldPrefix, count, extraFieldLine = "") {
  const lines = [`export interface ${name} {`];
  for (let i = 1; i <= count; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `  readonly ${fieldPrefix}DescriptorSegmentAttr${id}: string;`,
    );
  }
  if (extraFieldLine) {
    lines.push(`  ${extraFieldLine}`);
  }
  lines.push(`}`, ``);
  return lines.join("\n");
}

function makeRustStructWithFields(name, fieldPrefix, count, extraFieldLine = "") {
  const lines = [`#[derive(Debug, Clone, Default)]`, `pub struct ${name} {`];
  for (let i = 1; i <= count; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(`    pub ${fieldPrefix}_descriptor_segment_attr_${id}: String,`);
  }
  if (extraFieldLine) {
    lines.push(`    ${extraFieldLine}`);
  }
  lines.push(`}`, ``);
  return lines.join("\n");
}

function makeTsEncodeNormalFn() {
  const lines = [
    `export interface FrameChunk {`,
    `  readonly tag: number;`,
    `  readonly payload: string;`,
    `}`,
    ``,
    `/** Normal ~130-line encoder modeled after ShardCore::encode (must NOT clip at default 2200-token budget). */`,
    `export function encodeShardFrame(chunks: readonly FrameChunk[], seed: number): string {`,
    `  // NORMAL_BODY_START_SENTINEL`,
    `  let sum = seed >>> 0;`,
    `  const n = chunks.length;`,
    `  const out: string[] = [];`,
  ];
  for (let i = 1; i <= 118; i += 1) {
    lines.push(`  sum = (sum + n * ${i}) & 0xffff;`);
  }
  lines.push(
    `  for (const c of chunks) {`,
    `    out.push(\`\${c.tag}:\${c.payload}:\${sum}\`);`,
    `  }`,
    `  // NORMAL_BODY_END_SENTINEL`,
    `  return out.join("|");`,
    `}`,
    ``,
  );
  return lines.join("\n");
}

function makeTsGiantObjectStoreClass() {
  const lines = [
    `/** Giant ~520-line store class modeled after RS-1 ObjectStore (>22 KB raw, must truncate cleanly <9,500 B by default). */`,
    `export class GiantObjectStore {`,
    `  // GIANT_BODY_START_SENTINEL`,
    `  private readonly namespace: string;`,
    ``,
    `  constructor(namespace: string) {`,
    `    this.namespace = namespace;`,
    `  }`,
    ``,
  ];
  for (let i = 1; i <= 45; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `  /** Performs durable storage operation ${id} against the configured backend bucket with checksum verification. */`,
      `  public executeStorageOperation${id}(objectKey: string, versionTag: string, partitionHint: number): string {`,
      `    const normalizedKey = \`\${this.namespace}/\${objectKey.trim()}/\${versionTag}\`;`,
      `    const bucketSlot = (partitionHint + ${i} * 17) % 1024;`,
      `    const auditRecord = \`op=${id}:slot=\${bucketSlot}:key=\${normalizedKey}\`;`,
      `    if (auditRecord.length === 0) {`,
      `      throw new Error("unreachable empty audit record");`,
      `    }`,
      `    return auditRecord;`,
      `  }`,
      ``,
    );
  }
  lines.push(
    `  public finalStoreSentinelMethod(): string {`,
    `    // GIANT_BODY_END_SENTINEL`,
    `    return this.namespace;`,
    `  }`,
    `}`,
    ``,
  );
  return lines.join("\n");
}

function makeRustNormalAndGiantBodyFile() {
  const lines = [
    `/// Normal ~130-line encoder modeled after ShardCore::encode (must fit unclipped at default budget).`,
    `pub fn encode_shard_frame(input: &[u8], seed: u64) -> u64 {`,
    `    // NORMAL_RUST_BODY_START_SENTINEL`,
    `    let mut acc = seed;`,
    `    let n = input.len() as u64;`,
  ];
  for (let i = 1; i <= 120; i += 1) {
    lines.push(`    acc = acc.wrapping_add(n ^ ${i});`);
  }
  lines.push(
    `    // NORMAL_RUST_BODY_END_SENTINEL`,
    `    acc`,
    `}`,
    ``,
    `/// Giant ~520-line trait modeled after RS-1 ObjectStore (>22 KB raw, must truncate cleanly <9,500 B by default).`,
    `pub trait ObjectStore: Send + Sync {`,
    `    // GIANT_RUST_BODY_START_SENTINEL`,
  );
  for (let i = 1; i <= 85; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `    /// Performs durable storage operation ${id} against the configured object store backend with integrity verification.`,
      `    fn execute_storage_operation_${id}(`,
      `        &self,`,
      `        location_path: &str,`,
      `        etag_condition: Option<&str>,`,
      `        partition_hint: u64,`,
      `    ) -> Result<String, String>;`,
      ``,
    );
  }
  lines.push(
    `    /// Final sentinel trait method at the tail of the giant trait.`,
    `    fn final_store_sentinel_method(&self) -> &'static str; // GIANT_RUST_BODY_END_SENTINEL`,
    `}`,
    ``,
  );
  return lines.join("\n");
}

function makeTsBigRootShapeFile() {
  const makeBigTransitive = (name, prefix, count) => {
    const rows = [`export interface ${name} {`];
    for (let i = 1; i <= count; i += 1) {
      const id = String(i).padStart(2, "0");
      rows.push(
        `  readonly ${prefix}DescriptorSegmentAttributeEntry${id}: Record<string, readonly [number, string]>;`,
      );
    }
    rows.push(`}`, ``);
    return rows.join("\n");
  };
  const lines = [
    makeBigTransitive("TransitiveLedger", "ledger", 42),
    makeBigTransitive("TransitivePlanner", "planner", 42),
    makeBigTransitive("TransitiveJournal", "journal", 42),
    makeBigTransitive("TransitiveMetrics", "metrics", 42),
    `export class BigRootService {`,
  ];
  for (let i = 1; i <= 18; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(`  public readonly rootField${id}: string = "";`);
  }
  lines.push(
    `  public readonly ledger!: TransitiveLedger;`,
    `  public readonly planner!: TransitivePlanner;`,
    `  public readonly journal!: TransitiveJournal;`,
    `  public readonly metrics!: TransitiveMetrics;`,
    ``,
  );
  for (let i = 1; i <= 90; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `  public inherentMethod${id}(partitionKey: string, epochNumber: number, quorumWeight: number, digestHex: string): number {`,
      `    return partitionKey.length + epochNumber + quorumWeight + digestHex.length + ${i};`,
      `  }`,
    );
  }
  lines.push(`}`, ``);
  return lines.join("\n");
}

function makeRustBigRootShapeFile() {
  const lines = [
    makeRustStructWithFields("TransitiveLedger", "ledger", 26),
    makeRustStructWithFields("TransitivePlanner", "planner", 26),
    makeRustStructWithFields("TransitiveJournal", "journal", 26),
    makeRustStructWithFields("TransitiveMetrics", "metrics", 26),
    `#[derive(Debug, Clone, Default)]`,
    `pub struct BigShardCore {`,
  ];
  for (let i = 1; i <= 18; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(`    pub root_field_${id}: u64,`);
  }
  lines.push(
    `    pub ledger: TransitiveLedger,`,
    `    pub planner: TransitivePlanner,`,
    `    pub journal: TransitiveJournal,`,
    `    pub metrics: TransitiveMetrics,`,
    `}`,
    ``,
    `impl BigShardCore {`,
  );
  for (let i = 1; i <= 80; i += 1) {
    const id = String(i).padStart(2, "0");
    lines.push(
      `    pub fn inherent_method_${id}(&self, partition_id: u64, epoch_num: u64, quorum_weight: u64) -> u64 {`,
      `        self.root_field_01 + partition_id + epoch_num + quorum_weight + ${i}`,
      `    }`,
    );
  }
  lines.push(`}`, ``);
  return lines.join("\n");
}

// ===========================================================================
// SUITE 1: Section 2 CLI Usage / Validation Refusals (outline --match / --kind)
// ===========================================================================

test("Section 2 CLI usage: invalid --match regex & invalid --kind refuse with exit 2 usage", async () => {
  await withIsolatedWorkspace("s2-usage", async (sb) => {
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" } }),
      "src/sample.ts": "export function hello(): number { return 1; }\n",
    });

    const cases = [
      { name: "unclosed bracket regex", args: ["outline", "src/sample.ts", "--match", "[unclosed", "--json"] },
      { name: "dangling quantifier regex", args: ["outline", "src/sample.ts", "--match", "*invalid", "--json"] },
      { name: "missing --match value", args: ["outline", "src/sample.ts", "--match", "--json"] },
      { name: "unknown single --kind", args: ["outline", "src/sample.ts", "--kind", "bogus_kind", "--json"] },
      { name: "unknown --kind in csv", args: ["outline", "src/sample.ts", "--kind", "fn,bogus_kind", "--json"] },
      { name: "empty --kind", args: ["outline", "src/sample.ts", "--kind", "", "--json"] },
      { name: "comma-only --kind", args: ["outline", "src/sample.ts", "--kind", ",", "--json"] },
      { name: "missing --kind value", args: ["outline", "src/sample.ts", "--kind", "--json"] },
    ];

    for (const row of cases) {
      const res = await runC80(row.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      const env = assertRefusal(res, `usage[${row.name}]`, "usage", "outline");
      assert.doesNotMatch(
        env.error.message,
        /unknown option/i,
        `usage[${row.name}]: flag must be recognized (must fail on invalid value, not "unknown option"): ${env.error.message}`,
      );
    }

    // Text mode invalid regex and invalid kind must also exit 2 with a clear message (not "unknown option").
    const textBadRe = await runC80(["outline", "src/sample.ts", "--match", "[unclosed"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(textBadRe.status, 2, "text invalid --match must exit 2");
    const badReOut = `${textBadRe.stdout}\n${textBadRe.stderr}`;
    assert.doesNotMatch(badReOut, /unknown option/i, "text invalid --match must recognize --match flag");
    assert.match(
      badReOut,
      /regex|pattern|match|invalid/i,
      "text invalid --match must explain the regex error",
    );

    const textBadKind = await runC80(["outline", "src/sample.ts", "--kind", "notakind"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(textBadKind.status, 2, "text invalid --kind must exit 2");
    const badKindOut = `${textBadKind.stdout}\n${textBadKind.stderr}`;
    assert.doesNotMatch(badKindOut, /unknown option/i, "text invalid --kind must recognize --kind flag");
    assert.match(
      badKindOut,
      /kind|unknown|invalid/i,
      "text invalid --kind must explain the unknown kind",
    );

    await stopAndAssertZeroOrphans(sb, "s2-usage");
  });
});

// ===========================================================================
// SUITE 2: Section 2 Filtered Outlines & Directory Outlines — TypeScript Live E2E
// ===========================================================================

test("Section 2 TypeScript Live E2E: --match, --kind, directory mode, 60-file cap, shared budget", async (t) => {
  await withIsolatedWorkspace("s2-ts", async (sb) => {
    linkTypeScript(sb.ws);
    const shardCoreSrc = makeLargeTsShardCoreFile();

    const files = {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            strict: true,
            allowJs: true,
            jsx: "preserve",
            noEmit: true,
          },
          include: ["src/**/*", "modules/**/*", "extra/**/*", "many/**/*", "shard/**/*"],
        },
        null,
        2,
      ),
      "src/shardCore.ts": shardCoreSrc,

      // Directory mode collection + skip list + ordering + defaults fixture
      "modules/alpha.ts": [
        `export class AlphaService {`,
        `  public runAlpha(): number { return 1; }`,
        `  private internalAlpha(): number { return 2; }`,
        `}`,
        `export function publicAlpha(): number { return 10; }`,
        `function privateAlphaHelper(): number { return 20; }`,
        ``,
      ].join("\n"),
      "modules/sub/beta.tsx": [
        `export interface BetaProps { readonly label: string; }`,
        `export function renderBeta(props: BetaProps): string { return props.label; }`,
        ``,
      ].join("\n"),
      "modules/sub/gamma.js": [
        `export function gammaCompute(x) { return x + 1; }`,
        ``,
      ].join("\n"),
      "modules/sub/delta.jsx": [
        `export function deltaWidget(title) { return title; }`,
        ``,
      ].join("\n"),
      "modules/alpha.test.ts": [
        `export function testAlphaBehavior(): boolean { return true; }`,
        ``,
      ].join("\n"),
      // Files/dirs that MUST be skipped by directory mode
      "modules/types.d.ts": `export interface GeneratedAmbientType { id: string; }\n`,
      "modules/proto.pb.go": `package proto\ntype GeneratedProto struct { ID string }\n`,
      "modules/model.g.cs": `public class GeneratedCSharpModel { }\n`,
      "modules/notes.md": `# Documentation\n`,
      "modules/config.json": `{"ignored": true}\n`,
      "modules/.hidden/secret.ts": `export function hiddenSecret(): number { return 99; }\n`,
      "modules/node_modules/pkg/dep.ts": `export function vendoredNpmDep(): number { return 1; }\n`,
      "modules/.git/hook.ts": `export function gitHook(): number { return 1; }\n`,
      "modules/target/gen.rs": `pub fn rust_target_gen() -> u32 { 1 }\n`,
      "modules/bin/out.cs": `public class BinOut { }\n`,
      "modules/obj/temp.cs": `public class ObjTemp { }\n`,
      "modules/.venv/site.py": `def venv_fn(): return 1\n`,
      "modules/vendor/mod.go": `package vendor\nfunc VendorFn() {}\n`,

      // Secondary dir & standalone file for mixed-target test
      "extra/zeta.ts": `export function zetaEntry(): string { return "zeta"; }\n`,
      "src/standalone.ts": `export function standaloneEntry(): string { return "standalone"; }\n`,
    };

    // 65 small files for DEFAULT_OUTLINE_DIR_MAX_FILES = 60 cap test
    for (let i = 1; i <= 65; i += 1) {
      const id = String(i).padStart(2, "0");
      files[`many/f${id}.ts`] = `export function capFn${id}(): number { return ${i}; }\n`;
    }

    // 15-file multi-file module whose uncompacted outline exceeds 10,240 B
    for (let i = 1; i <= 15; i += 1) {
      const id = String(i).padStart(2, "0");
      const modLines = [
        `/** Configuration surface for shard subsystem module ${id} governing durability and quorum replication. */`,
        `export interface Mod${id}Config {`,
        `  readonly partitionId: string;`,
        `  readonly maxBatchBytes: number;`,
        `  readonly flushIntervalMs: number;`,
        `}`,
        `/** Runtime state handle for shard subsystem module ${id} tracking committed log epochs. */`,
        `export class Mod${id}State {`,
        `  public activeEpoch = ${i};`,
        `  public advanceEpoch(delta: number): number { return this.activeEpoch + delta; }`,
        `}`,
      ];
      for (let j = 1; j <= 5; j += 1) {
        modLines.push(
          `/** Executes shard pipeline stage ${j} for module ${id} validating partition headers and replication leases. */`,
          `export function stage${id}Step${j}(cfg: Mod${id}Config, state: Mod${id}State, sequenceNumber: number): number {`,
          `  return cfg.maxBatchBytes + state.activeEpoch + sequenceNumber + ${j};`,
          `}`,
        );
      }
      files[`shard/mod${id}.ts`] = modLines.join("\n") + "\n";
    }

    writeFiles(sb.ws, files);

    const shardCoreAbs = canon(path.join(sb.ws, "src/shardCore.ts"));

    await t.test("2.1: --match finds nested methods BEFORE budget collapse, keeps container, respects explicit --depth 1, handles 0 matches", async () => {
      // First prove the scenario actually happens: unfiltered default outline
      // on the 84-method ShardCore file overflows the 2000-token budget and
      // compacts/collapses ShardCore's children!
      const baselineRes = await runC80(["outline", "src/shardCore.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const baselineEnv = assertOk(baselineRes, "2.1 baseline outline", "outline");
      assertSingleOutlineResult(baselineEnv.result, shardCoreAbs, "typescript", "2.1 baseline");
      const baselineShard = baselineEnv.result.symbols.find((s) => s.name === "ShardCore");
      assert.ok(baselineShard, "2.1 baseline: ShardCore must exist");
      const baselineCollapsed =
        baselineEnv.result.truncated ||
        baselineEnv.result.compaction?.stage === "depth-collapsed" ||
        !baselineShard.children ||
        baselineShard.children.length < 80;
      assert.ok(
        baselineCollapsed,
        `2.1 fixture sanity: unfiltered outline must compact/collapse 84-method ShardCore (got truncated=${baselineEnv.result.truncated}, compaction=${JSON.stringify(baselineEnv.result.compaction)}, children=${baselineShard.children?.length})`,
      );

      // Filtered --match WITHOUT passing --depth 2 (case-insensitive pattern)
      const pattern = "fed|truncate|rewind|flight|fedslot";
      const matchJsonRes = await runC80(["outline", "src/shardCore.ts", "--match", pattern, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const matchEnv = assertOk(matchJsonRes, "2.1 --match json", "outline");
      assertSingleOutlineResult(matchEnv.result, shardCoreAbs, "typescript", "2.1 --match");

      const topNames = matchEnv.result.symbols.map((s) => s.name);
      assert.ok(topNames.includes("Flight"), `2.1: Flight must match case-insensitively, got ${JSON.stringify(topNames)}`);
      assert.ok(topNames.includes("FedSlot"), `2.1: FedSlot must match case-insensitively, got ${JSON.stringify(topNames)}`);
      assert.ok(topNames.includes("ShardCore"), `2.1: enclosing container ShardCore must be retained, got ${JSON.stringify(topNames)}`);
      assert.ok(
        !topNames.includes("inspectShardMetrics"),
        `2.1: non-matching top-level inspectShardMetrics must be excluded`,
      );

      const shardNode = matchEnv.result.symbols.find((s) => s.name === "ShardCore");
      assert.ok(Array.isArray(shardNode.children) && shardNode.children.length >= 4, "2.1: ShardCore must retain matching nested children");
      const childNames = shardNode.children.map((c) => c.name);
      for (const expected of ["fedCommitted", "truncateLog", "rewindCursor", "applyJournalTail"]) {
        assert.ok(
          childNames.includes(expected),
          `2.1: expected nested method ${expected} inside ShardCore.children, got ${JSON.stringify(childNames)}`,
        );
      }
      for (const child of shardNode.children) {
        assert.doesNotMatch(
          child.name,
          /^fillerStep/,
          `2.1: non-matching sibling ${child.name} must be excluded from ShardCore.children`,
        );
      }

      // Text output must stay shell-safe (< 9,500 B) and include container + matching methods only
      const matchTextRes = await runC80(["outline", "src/shardCore.ts", "--match", pattern], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const matchText = assertTextOk(matchTextRes, "2.1 --match text");
      assertShellSafeText(matchText, "2.1 --match text");
      for (const token of ["ShardCore", "fedCommitted", "truncateLog", "rewindCursor", "Flight", "FedSlot"]) {
        assert.ok(matchText.includes(token), `2.1 text: missing expected match ${token}`);
      }
      assert.ok(!matchText.includes("fillerStep01"), "2.1 text: non-matching sibling fillerStep01 leaked");
      assert.ok(!matchText.includes("inspectShardMetrics"), "2.1 text: non-matching top-level leaked");

      // Signature-only match (applyJournalTail has `RewindAnchor` only in signature)
      const sigRes = await runC80(["outline", "src/shardCore.ts", "--match", "RewindAnchor", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const sigEnv = assertOk(sigRes, "2.1 signature match", "outline");
      const sigFlat = flattenOutlineSymbols(sigEnv.result.symbols).map((s) => s.name);
      assert.ok(sigFlat.includes("RewindAnchor"), "2.1 sig match: RewindAnchor type itself must match");
      assert.ok(
        sigFlat.includes("applyJournalTail"),
        `2.1 sig match: applyJournalTail must match via its signature, got ${JSON.stringify(sigFlat)}`,
      );

      // Qualified-name match
      const qualRes = await runC80(["outline", "src/shardCore.ts", "--match", "ShardCore\\.truncateLog", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const qualEnv = assertOk(qualRes, "2.1 qualifiedName match", "outline");
      const qualShard = qualEnv.result.symbols.find((s) => s.name === "ShardCore");
      assert.ok(qualShard, "2.1 qualifiedName match: enclosing ShardCore must be retained");
      assert.deepStrictEqual(
        (qualShard.children || []).map((c) => c.name),
        ["truncateLog"],
        "2.1 qualifiedName match: only truncateLog should be retained under ShardCore",
      );

      // Explicit --depth 1 passed alongside --match respects --depth 1 (does NOT expand depth-2 children)
      const explicitDepth1Res = await runC80(
        ["outline", "src/shardCore.ts", "--depth", "1", "--match", "flight|fedslot|shardcore|truncatelog", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const d1Env = assertOk(explicitDepth1Res, "2.1 explicit --depth 1 + --match", "outline");
      const d1Names = d1Env.result.symbols.map((s) => s.name);
      assert.ok(d1Names.includes("Flight") && d1Names.includes("FedSlot") && d1Names.includes("ShardCore"));
      for (const sym of d1Env.result.symbols) {
        assert.strictEqual(
          sym.children?.length ?? 0,
          0,
          `2.1 explicit --depth 1 must NOT expand children on ${sym.name}`,
        );
      }
      assert.ok(
        !flattenOutlineSymbols(d1Env.result.symbols).some((s) => s.name === "truncateLog"),
        "2.1 explicit --depth 1 must NOT include depth-2 child truncateLog",
      );

      // Zero matching symbols -> exit 0 cleanly with symbols: [] and contracted text note
      const zeroPattern = "NoSuchSymbolAnywhere999";
      const zeroJsonRes = await runC80(["outline", "src/shardCore.ts", "--match", zeroPattern, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const zeroEnv = assertOk(zeroJsonRes, "2.1 zero match json", "outline");
      assertSingleOutlineResult(zeroEnv.result, shardCoreAbs, "typescript", "2.1 zero match");
      assert.deepStrictEqual(zeroEnv.result.symbols, [], "2.1 zero match: symbols must be []");
      assert.strictEqual(zeroEnv.result.truncated, false, "2.1 zero match: truncated must be false");

      const zeroTextRes = await runC80(["outline", "src/shardCore.ts", "--match", zeroPattern], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const zeroText = assertTextOk(zeroTextRes, "2.1 zero match text");
      assert.ok(
        zeroText.includes(`(0 symbols matching /${zeroPattern}/i)`),
        `2.1 zero match text must include "(0 symbols matching /${zeroPattern}/i)", got:\n${zeroText}`,
      );
    });

    await t.test("2.2: --kind <kinds> (aliases fn/function, const, method, csv) + combined --kind & --match", async () => {
      // --kind fn and --kind function alias
      const fnRes = await runC80(["outline", "src/shardCore.ts", "--kind", "fn", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const fnEnv = assertOk(fnRes, "2.2 --kind fn", "outline");
      assert.deepStrictEqual(
        fnEnv.result.symbols.map((s) => s.name),
        ["inspectShardMetrics"],
        "2.2 --kind fn must return only top-level functions",
      );
      assert.strictEqual(fnEnv.result.symbols[0].kind, "function");

      const functionAliasRes = await runC80(["outline", "src/shardCore.ts", "--kind", "function", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const functionAliasEnv = assertOk(functionAliasRes, "2.2 --kind function", "outline");
      assert.deepStrictEqual(
        functionAliasEnv.result.symbols.map((s) => s.name),
        fnEnv.result.symbols.map((s) => s.name),
        "2.2 --kind function must match --kind fn",
      );

      // --kind enum,interface
      const csvRes = await runC80(["outline", "src/shardCore.ts", "--kind", "enum,interface", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const csvEnv = assertOk(csvRes, "2.2 --kind enum,interface", "outline");
      assert.deepStrictEqual(
        csvEnv.result.symbols.map((s) => s.name).sort(),
        ["FedSlot", "Flight"],
        "2.2 --kind enum,interface must return only Flight & FedSlot",
      );

      // --kind const
      const constRes = await runC80(["outline", "src/shardCore.ts", "--kind", "const", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const constEnv = assertOk(constRes, "2.2 --kind const", "outline");
      assert.deepStrictEqual(
        constEnv.result.symbols.map((s) => s.name),
        ["SHARD_MAX_EPOCHS"],
        "2.2 --kind const must return SHARD_MAX_EPOCHS",
      );

      // Combined --kind method --match "fed|truncate" preserves enclosing ShardCore container with matching methods only
      const combinedRes = await runC80(
        ["outline", "src/shardCore.ts", "--kind", "method", "--match", "fed|truncate", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const combinedEnv = assertOk(combinedRes, "2.2 --kind method --match", "outline");
      assert.deepStrictEqual(
        combinedEnv.result.symbols.map((s) => s.name),
        ["ShardCore"],
        "2.2 combined --kind method --match must retain enclosing ShardCore only (excluding Flight/FedSlot)",
      );
      const methodChildren = combinedEnv.result.symbols[0].children || [];
      assert.deepStrictEqual(
        methodChildren.map((c) => c.name).sort(),
        ["fedCommitted", "truncateLog"],
        "2.2 combined --kind method --match must include ONLY matching methods",
      );
      for (const c of methodChildren) {
        assert.strictEqual(c.kind, "method", `2.2 child ${c.name} must have kind=method`);
      }
    });

    await t.test("2.3: directory mode skips forbidden/generated paths, sorts prod-before-tests deterministically, defaults exported+depth1", async () => {
      const dirRun1 = await runC80(["outline", "modules", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const dirEnv1 = assertOk(dirRun1, "2.3 dir outline json #1", "outline");
      const dirItems1 = extractDirectoryOutlineResults(dirEnv1.result, sb.ws, "2.3 dir #1");
      const relPaths1 = dirItems1.map((r) => displayRelPath(r.file, sb.ws));

      // Exact expected recursive code files: prod sorted ascending, then test file last
      assert.deepStrictEqual(
        relPaths1,
        [
          "modules/alpha.ts",
          "modules/sub/beta.tsx",
          "modules/sub/delta.jsx",
          "modules/sub/gamma.js",
          "modules/alpha.test.ts",
        ],
        `2.3: directory collection must include supported code files only, skip generated/forbidden dirs, and sort prod before tests; got ${JSON.stringify(relPaths1)}`,
      );

      // Default exportedOnly: true and depth: 1 in directory mode
      const alphaResult = dirItems1.find((r) => displayRelPath(r.file, sb.ws) === "modules/alpha.ts");
      const alphaTopNames = alphaResult.symbols.map((s) => s.name);
      assert.ok(alphaTopNames.includes("AlphaService"), "2.3: exported AlphaService must appear");
      assert.ok(alphaTopNames.includes("publicAlpha"), "2.3: exported publicAlpha must appear");
      assert.ok(
        !alphaTopNames.includes("privateAlphaHelper"),
        "2.3: directory mode must default to exportedOnly=true (excluding privateAlphaHelper)",
      );
      const alphaCls = alphaResult.symbols.find((s) => s.name === "AlphaService");
      assert.strictEqual(
        alphaCls.children?.length ?? 0,
        0,
        "2.3: directory mode must default to depth=1 (not expanding AlphaService children)",
      );

      // Determinism across repeated runs (text byte-identical)
      const textRun1 = assertTextOk(
        await runC80(["outline", "modules"], { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
        "2.3 dir text #1",
      );
      const textRun2 = assertTextOk(
        await runC80(["outline", "modules"], { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
        "2.3 dir text #2",
      );
      assert.strictEqual(textRun1, textRun2, "2.3: directory outline text must be deterministic");

      // Explicit --depth 2 overrides default depth 1
      const depth2Res = await runC80(["outline", "modules", "--depth", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const depth2Env = assertOk(depth2Res, "2.3 dir --depth 2", "outline");
      const depth2Items = extractDirectoryOutlineResults(depth2Env.result, sb.ws, "2.3 --depth 2");
      const alphaDepth2 = depth2Items.find((r) => displayRelPath(r.file, sb.ws) === "modules/alpha.ts");
      const alphaClsDepth2 = alphaDepth2.symbols.find((s) => s.name === "AlphaService");
      assert.ok(
        (alphaClsDepth2.children || []).some((c) => c.name === "runAlpha"),
        "2.3: explicit --depth 2 must override directory default depth=1 and reveal runAlpha",
      );

      // Explicit --match in directory mode finds nested method without --depth 2
      const dirMatchRes = await runC80(["outline", "modules", "--match", "runAlpha", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const dirMatchEnv = assertOk(dirMatchRes, "2.3 dir --match", "outline");
      const dirMatchItems = extractDirectoryOutlineResults(dirMatchEnv.result, sb.ws, "2.3 dir --match");
      const matchedAlpha = dirMatchItems.find((r) => displayRelPath(r.file, sb.ws) === "modules/alpha.ts");
      assert.ok(matchedAlpha, "2.3 dir --match: modules/alpha.ts must be included");
      assert.ok(
        flattenOutlineSymbols(matchedAlpha.symbols).some((s) => s.name === "runAlpha"),
        "2.3 dir --match: must find nested runAlpha inside AlphaService",
      );

      // Mixed multi-dir + file positional args
      const mixedRes = await runC80(["outline", "modules", "extra", "src/standalone.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const mixedEnv = assertOk(mixedRes, "2.3 mixed dir + file", "outline");
      const mixedRels = extractDirectoryOutlineResults(mixedEnv.result, sb.ws, "2.3 mixed").map((r) =>
        displayRelPath(r.file, sb.ws),
      );
      for (const expectedRel of [
        "modules/alpha.ts",
        "extra/zeta.ts",
        "src/standalone.ts",
        "modules/alpha.test.ts",
      ]) {
        assert.ok(
          mixedRels.includes(expectedRel),
          `2.3 mixed targets: expected ${expectedRel} in ${JSON.stringify(mixedRels)}`,
        );
      }
    });

    await t.test("2.4: directory mode caps at DEFAULT_OUTLINE_DIR_MAX_FILES=60 and reports omittedFiles=5 for 65 files", async () => {
      const capJsonRes = await runC80(["outline", "many", "--budget", "0", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const capEnv = assertOk(capJsonRes, "2.4 65-file cap json", "outline");
      const capItems = extractDirectoryOutlineResults(capEnv.result, sb.ws, "2.4 cap");
      assert.strictEqual(
        capItems.length,
        DEFAULT_OUTLINE_DIR_MAX_FILES,
        `2.4: directory cap must return exactly ${DEFAULT_OUTLINE_DIR_MAX_FILES} files, got ${capItems.length}`,
      );
      assert.strictEqual(
        capEnv.result.omittedFiles,
        5,
        `2.4: omittedFiles expected 5 for 65-file directory, got ${JSON.stringify(capEnv.result.omittedFiles)}`,
      );
      assert.strictEqual(displayRelPath(capItems[0].file, sb.ws), "many/f01.ts");
      assert.strictEqual(displayRelPath(capItems[59].file, sb.ws), "many/f60.ts");

      const capText = assertTextOk(
        await runC80(["outline", "many"], { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
        "2.4 65-file cap text",
      );
      assertShellSafeText(capText, "2.4 65-file default text");
      assert.match(capText, /5.*omitted|omitted.*5/i, "2.4 text must report 5 omitted files");
    });

    await t.test("2.5: 15-file directory shared default budget compacts under <9,500 B while keeping all 15 files; --budget 0 is unlimited", async () => {
      const unlimText = assertTextOk(
        await runC80(["outline", "shard", "--budget", "0"], { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
        "2.5 shard --budget 0",
      );
      const unlimBytes = Buffer.byteLength(unlimText, "utf8");
      assert.ok(
        unlimBytes > SHELL_CAP_BYTES,
        `2.5 fixture sanity: --budget 0 on 15-file shard/ must exceed ${SHELL_CAP_BYTES} B (got ${unlimBytes} B)`,
      );

      const defaultText = assertTextOk(
        await runC80(["outline", "shard"], { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
        "2.5 shard default budget",
      );
      assertShellSafeText(defaultText, "2.5 shard default budget");

      // Compaction must collapse per-file sections to compact grouped one-line summaries
      // BEFORE dropping trailing files whole — all 15 files must remain visible!
      for (let i = 1; i <= 15; i += 1) {
        const id = String(i).padStart(2, "0");
        assert.ok(
          defaultText.includes(`shard/mod${id}.ts`),
          `2.5 default dir outline must retain shard/mod${id}.ts via one-line summary compaction instead of dropping trailing files`,
        );
      }

      // Single-file backwards-compatibility sanity check
      const singleRes = await runC80(["outline", "shard/mod01.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const singleEnv = assertOk(singleRes, "2.5 single file compat", "outline");
      assertSingleOutlineResult(
        singleEnv.result,
        path.join(sb.ws, "shard/mod01.ts"),
        "typescript",
        "2.5 single file compat",
      );
    });

    await stopAndAssertZeroOrphans(sb, "s2-ts");
  });
});

// ===========================================================================
// SUITE 3: Section 2 Rust Live E2E (`sequencer.rs` `impl ShardCore` + Dir Mode)
// ===========================================================================

test(
  "Section 2 Rust Live E2E: sequencer.rs impl ShardCore --match, --kind impl, and directory outline",
  { skip: !HAS_RUST && "rust-analyzer or cargo not installed" },
  async () => {
    await withIsolatedWorkspace("s2-rs", async (sb) => {
      writeFiles(sb.ws, {
        "Cargo.toml": [
          `[package]`,
          `name = "shard_outline_demo"`,
          `version = "0.1.0"`,
          `edition = "2021"`,
          ``,
        ].join("\n"),
        "src/lib.rs": `pub mod sequencer;\npub mod wal;\n`,
        "src/sequencer.rs": makeLargeRustSequencerFile(),
        "src/wal.rs": [
          `pub struct WalSegment { pub id: u64 }`,
          `pub fn open_wal(id: u64) -> WalSegment { WalSegment { id } }`,
          `fn private_wal_helper() -> u64 { 0 }`,
          ``,
        ].join("\n"),
        "target/generated.rs": `pub fn should_never_appear() {}\n`,
      });

      const seqAbs = canon(path.join(sb.ws, "src/sequencer.rs"));

      // Baseline unfiltered outline triggers compaction/collapse on 84-method impl ShardCore
      const baseRes = await runC80(["outline", "src/sequencer.rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const baseEnv = assertOk(baseRes, "s2-rs baseline", "outline");
      assertSingleOutlineResult(baseEnv.result, seqAbs, "rust", "s2-rs baseline");
      const baseImpl = baseEnv.result.symbols.find((s) => s.kind === "impl" && s.name.includes("ShardCore"));
      const baseCollapsed =
        baseEnv.result.truncated ||
        baseEnv.result.compaction?.stage === "depth-collapsed" ||
        !baseImpl ||
        !baseImpl.children ||
        baseImpl.children.length < 80;
      assert.ok(baseCollapsed, "s2-rs fixture sanity: unfiltered outline must compact 84-method impl ShardCore");

      // Filtered --match WITHOUT --depth 2 discovers nested impl methods cleanly
      const matchRes = await runC80(
        ["outline", "src/sequencer.rs", "--match", "fed|truncate|rewind|Flight|FedSlot", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const matchEnv = assertOk(matchRes, "s2-rs --match json", "outline");
      assertSingleOutlineResult(matchEnv.result, seqAbs, "rust", "s2-rs --match");

      const topNames = matchEnv.result.symbols.map((s) => s.name);
      assert.ok(topNames.includes("Flight"), `s2-rs: Flight must match, got ${JSON.stringify(topNames)}`);
      assert.ok(topNames.includes("FedSlot"), `s2-rs: FedSlot must match, got ${JSON.stringify(topNames)}`);
      assert.ok(!topNames.includes("inspect_shard_metrics"), "s2-rs: non-matching fn must be excluded");

      const implNode = matchEnv.result.symbols.find((s) => s.kind === "impl" && s.name.includes("ShardCore"));
      assert.ok(implNode, `s2-rs: enclosing impl ShardCore container must be retained, got ${JSON.stringify(topNames)}`);
      const implChildren = (implNode.children || []).map((c) => c.name);
      for (const expected of ["fed_committed", "truncate_wal", "rewind_slot", "apply_journal_tail"]) {
        assert.ok(
          implChildren.includes(expected),
          `s2-rs: expected ${expected} inside impl ShardCore, got ${JSON.stringify(implChildren)}`,
        );
      }
      for (const name of implChildren) {
        assert.doesNotMatch(name, /^filler_step_/, `s2-rs: non-matching sibling ${name} leaked`);
      }

      const matchText = assertTextOk(
        await runC80(["outline", "src/sequencer.rs", "--match", "fed|truncate|rewind|Flight|FedSlot"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s2-rs --match text",
      );
      assertShellSafeText(matchText, "s2-rs --match text");
      assert.ok(matchText.includes("fed_committed") && matchText.includes("truncate_wal") && matchText.includes("rewind_slot"));
      assert.ok(!matchText.includes("filler_step_01"));

      // --kind impl on Rust
      const implKindRes = await runC80(["outline", "src/sequencer.rs", "--kind", "impl", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const implKindEnv = assertOk(implKindRes, "s2-rs --kind impl", "outline");
      assert.ok(implKindEnv.result.symbols.length >= 1, "s2-rs --kind impl must return impl ShardCore");
      for (const s of implKindEnv.result.symbols) {
        assert.strictEqual(s.kind, "impl", `s2-rs --kind impl leaked kind=${s.kind}`);
      }

      // Directory outline on Rust `src/` skips `target/`
      const dirRes = await runC80(["outline", "src", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const dirEnv = assertOk(dirRes, "s2-rs dir outline", "outline");
      const dirRels = extractDirectoryOutlineResults(dirEnv.result, sb.ws, "s2-rs dir").map((r) =>
        displayRelPath(r.file, sb.ws),
      );
      assert.deepStrictEqual(dirRels, ["src/lib.rs", "src/sequencer.rs", "src/wal.rs"]);

      await stopAndAssertZeroOrphans(sb, "s2-rs");
    });
  },
);

// ===========================================================================
// SUITE 4: Section 3A `c80 pack --usages` Budget Reservation & `< 9,500 B` Cap
// ===========================================================================

test("Section 3A TypeScript Live E2E: pack --usages never starved by giant transitive shapes and stays <= 9,500 B", async () => {
  await withIsolatedWorkspace("s3a-ts", async (sb) => {
    linkTypeScript(sb.ws);

    const typesTs = [
      makeTsInterfaceWithFields("HeaderCheckpoint", "hdrChk", 30),
      makeTsInterfaceWithFields("ShardLogHeader", "hdr", 60, "readonly checkpoint: HeaderCheckpoint;"),
      makeTsInterfaceWithFields("SealerLease", "lease", 30),
      makeTsInterfaceWithFields("SealerState", "sealer", 60, "readonly lease: SealerLease;"),
      makeTsInterfaceWithFields("RefusalProof", "proof", 30),
      makeTsInterfaceWithFields("RefusalRecord", "refusal", 60, "readonly proof: RefusalProof;"),
    ].join("\n");

    const sealerTs = [
      `import type { ShardLogHeader, SealerState, RefusalRecord } from "./types";`,
      ``,
      `function checkSealEpoch(epochTag: string): boolean {`,
      `  return epochTag.length > 0;`,
      `}`,
      ``,
      `/** Reproduces session-v116 rows 3-4: references 3 giant transitive types with production usages. */`,
      `export function completeSealer(header: ShardLogHeader, sealer: SealerState): RefusalRecord {`,
      `  const valid = checkSealEpoch(header.hdrDescriptorSegmentAttr01);`,
      `  const marker = valid ? sealer.sealerDescriptorSegmentAttr01 : "refused";`,
      `  return ({ refusalDescriptorSegmentAttr01: marker } as unknown) as RefusalRecord;`,
      `}`,
      ``,
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
        include: ["src/**/*"],
      }),
      "src/types.ts": typesTs,
      "src/sealer.ts": sealerTs,
      "src/coordinator.ts": [
        `import { completeSealer } from "./sealer";`,
        `import type { ShardLogHeader, SealerState, RefusalRecord } from "./types";`,
        `export function runCoordinatorSeal(h: ShardLogHeader, s: SealerState): RefusalRecord {`,
        `  return completeSealer(h, s);`,
        `}`,
        ``,
      ].join("\n"),
      "src/pipeline.ts": [
        `import { completeSealer } from "./sealer";`,
        `import type { ShardLogHeader, SealerState, RefusalRecord } from "./types";`,
        `export function runPipelineSeal(h: ShardLogHeader, s: SealerState): RefusalRecord {`,
        `  return completeSealer(h, s);`,
        `}`,
        ``,
      ].join("\n"),
      "src/recovery.ts": [
        `import { completeSealer } from "./sealer";`,
        `import type { ShardLogHeader, SealerState, RefusalRecord } from "./types";`,
        `export function runRecoverySeal(h: ShardLogHeader, s: SealerState): RefusalRecord {`,
        `  return completeSealer(h, s);`,
        `}`,
        ``,
      ].join("\n"),
      "src/sealer.test.ts": [
        `import { completeSealer } from "./sealer";`,
        `import type { ShardLogHeader, SealerState } from "./types";`,
        `export function testSealerPath(h: ShardLogHeader, s: SealerState): void {`,
        `  completeSealer(h, s);`,
        `}`,
        ``,
      ].join("\n"),
    });

    // First verify --budget 0 is truly unlimited (> 10,240 B) and returns full shapes + all 3 prod usages
    const unlimJsonRes = await runC80(
      ["pack", "src/sealer.ts::completeSealer", "--no-tests", "--usages", "--with-imports", "--budget", "0", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    const unlimEnv = assertOk(unlimJsonRes, "s3a-ts --budget 0 json", "pack");
    assert.strictEqual(unlimEnv.result.budget.limitTokens, null, "s3a-ts --budget 0: limitTokens must be null");
    assert.strictEqual(unlimEnv.result.budget.truncated, false, "s3a-ts --budget 0: truncated must be false");
    assert.ok(
      (unlimEnv.result.shapes || []).length >= 3,
      `s3a-ts --budget 0: expected >=3 giant shapes, got ${(unlimEnv.result.shapes || []).length}`,
    );
    assert.strictEqual(
      unlimEnv.result.callers?.usages?.length,
      3,
      `s3a-ts --budget 0: expected 3 production usages (test filtered out), got ${unlimEnv.result.callers?.usages?.length}`,
    );

    const unlimText = assertTextOk(
      await runC80(
        ["pack", "src/sealer.ts::completeSealer", "--no-tests", "--usages", "--with-imports", "--budget", "0"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      ),
      "s3a-ts --budget 0 text",
    );
    const unlimBytes = Buffer.byteLength(unlimText, "utf8");
    assert.ok(
      unlimBytes > SHELL_CAP_BYTES,
      `s3a-ts fixture sanity: --budget 0 text must exceed ${SHELL_CAP_BYTES} B (got ${unlimBytes} B)`,
    );

    // Check default (2000), --budget 3000, AND --budget 4000
    const budgets = [
      { label: "default(2000)", extraArgs: [] },
      { label: "budget=3000", extraArgs: ["--budget", "3000"] },
      { label: "budget=4000", extraArgs: ["--budget", "4000"] },
    ];

    for (const row of budgets) {
      const baseArgs = [
        "pack",
        "src/sealer.ts::completeSealer",
        "--no-tests",
        "--usages",
        "--with-imports",
        ...row.extraArgs,
      ];

      const jsonRes = await runC80([...baseArgs, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      const env = assertOk(jsonRes, `s3a-ts ${row.label} json`, "pack");
      const r = env.result;

      assert.ok(r.callers, `s3a-ts ${row.label}: result.callers must be present`);
      assert.ok(
        Array.isArray(r.callers.usages) && r.callers.usages.length >= 1,
        `s3a-ts ${row.label}: transitive shapes MUST NOT starve callers.usages (got ${JSON.stringify(r.callers.usages)})`,
      );
      for (const u of r.callers.usages) {
        const rel = displayRelPath(u.file, sb.ws);
        assert.ok(isInsideDir(u.file, sb.ws), `s3a-ts ${row.label}: usage outside workspace: ${u.file}`);
        assert.ok(!rel.endsWith(".test.ts"), `s3a-ts ${row.label}: --no-tests leaked test file ${rel}`);
        assert.ok(u.text.includes("completeSealer"), `s3a-ts ${row.label}: usage window missing call`);
      }

      // Honest budget truncation disclosure in result.budget.dropped[]
      assert.strictEqual(r.budget.truncated, true, `s3a-ts ${row.label}: oversized pack must report budget.truncated=true`);
      assert.ok(
        Array.isArray(r.budget.dropped) && r.budget.dropped.some((d) => d.cause === "budget"),
        `s3a-ts ${row.label}: dropped[] must record budget-dropped sections with cause="budget", got ${JSON.stringify(r.budget.dropped)}`,
      );
      for (const d of r.budget.dropped) {
        assert.ok(VALID_PACK_DROPPED_SECTIONS.has(d.section), `s3a-ts ${row.label}: invalid dropped section ${d.section}`);
        assert.ok(VALID_PACK_DROPPED_CAUSES.has(d.cause), `s3a-ts ${row.label}: invalid dropped cause ${d.cause}`);
      }

      // Serialized text MUST stay <= 9,500 B (< 10,240 B) AND include === usages ===!
      const text = assertTextOk(
        await runC80(baseArgs, { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
        `s3a-ts ${row.label} text`,
      );
      assertShellSafeText(text, `s3a-ts ${row.label} text`);
      assert.ok(text.includes("=== usages ==="), `s3a-ts ${row.label} text: missing === usages === section`);
      assert.match(
        text,
        /src\/(?:coordinator|pipeline|recovery)\.ts:\d+-\d+/,
        `s3a-ts ${row.label} text: must render at least one production usage window`,
      );
    }

    await stopAndAssertZeroOrphans(sb, "s3a-ts");
  });
});

test(
  "Section 3A Rust Live E2E: SealLane::complete_sealer pack --usages stays <= 9,500 B with non-empty usages",
  { skip: !HAS_RUST && "rust-analyzer or cargo not installed" },
  async () => {
    await withIsolatedWorkspace("s3a-rs", async (sb) => {
      const typesRs = [
        makeRustStructWithFields("HeaderCheckpoint", "hdr_chk", 30),
        makeRustStructWithFields("ShardLogHeader", "hdr", 60, "pub checkpoint: HeaderCheckpoint,"),
        makeRustStructWithFields("SealerLease", "lease", 30),
        makeRustStructWithFields("SealerState", "sealer", 60, "pub lease: SealerLease,"),
        makeRustStructWithFields("RefusalProof", "proof", 30),
        makeRustStructWithFields("RefusalRecord", "refusal", 60, "pub proof: RefusalProof,"),
      ].join("\n");

      const sealLaneRs = [
        `use crate::types::{RefusalRecord, SealerState, ShardLogHeader};`,
        ``,
        `pub struct SealLane;`,
        ``,
        `impl SealLane {`,
        `    pub fn complete_sealer(header: &ShardLogHeader, sealer: &SealerState) -> RefusalRecord {`,
        `        let mut rec = RefusalRecord::default();`,
        `        rec.refusal_descriptor_segment_attr_01 = format!(`,
        `            "{}:{}",`,
        `            header.hdr_descriptor_segment_attr_01,`,
        `            sealer.sealer_descriptor_segment_attr_01`,
        `        );`,
        `        rec`,
        `    }`,
        `}`,
        ``,
        `#[cfg(test)]`,
        `mod tests {`,
        `    use super::*;`,
        `    #[test]`,
        `    fn test_complete_sealer() {`,
        `        let h = ShardLogHeader::default();`,
        `        let s = SealerState::default();`,
        `        let _ = SealLane::complete_sealer(&h, &s);`,
        `    }`,
        `}`,
        ``,
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": `[package]\nname = "pack_usages_demo"\nversion = "0.1.0"\nedition = "2021"\n`,
        "src/lib.rs": `pub mod types;\npub mod seal_lane;\npub mod coordinator;\npub mod pipeline;\npub mod recovery;\n`,
        "src/types.rs": typesRs,
        "src/seal_lane.rs": sealLaneRs,
        "src/coordinator.rs": [
          `use crate::seal_lane::SealLane;`,
          `use crate::types::{RefusalRecord, SealerState, ShardLogHeader};`,
          `pub fn drive_coordinator(h: &ShardLogHeader, s: &SealerState) -> RefusalRecord {`,
          `    SealLane::complete_sealer(h, s)`,
          `}`,
          ``,
        ].join("\n"),
        "src/pipeline.rs": [
          `use crate::seal_lane::SealLane;`,
          `use crate::types::{RefusalRecord, SealerState, ShardLogHeader};`,
          `pub fn drive_pipeline(h: &ShardLogHeader, s: &SealerState) -> RefusalRecord {`,
          `    SealLane::complete_sealer(h, s)`,
          `}`,
          ``,
        ].join("\n"),
        "src/recovery.rs": [
          `use crate::seal_lane::SealLane;`,
          `use crate::types::{RefusalRecord, SealerState, ShardLogHeader};`,
          `pub fn drive_recovery(h: &ShardLogHeader, s: &SealerState) -> RefusalRecord {`,
          `    SealLane::complete_sealer(h, s)`,
          `}`,
          ``,
        ].join("\n"),
      });

      // Verify --budget 0 is > 10,240 B
      const unlimText = assertTextOk(
        await runC80(
          ["pack", "src/seal_lane.rs::SealLane::complete_sealer", "--no-tests", "--usages", "--with-imports", "--budget", "0"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        ),
        "s3a-rs --budget 0 text",
      );
      assert.ok(
        Buffer.byteLength(unlimText, "utf8") > SHELL_CAP_BYTES,
        `s3a-rs fixture sanity: --budget 0 must exceed ${SHELL_CAP_BYTES} B`,
      );

      for (const row of [
        { label: "default(2000)", extraArgs: [] },
        { label: "budget=3000", extraArgs: ["--budget", "3000"] },
        { label: "budget=4000", extraArgs: ["--budget", "4000"] },
      ]) {
        const baseArgs = [
          "pack",
          "src/seal_lane.rs::SealLane::complete_sealer",
          "--no-tests",
          "--usages",
          "--with-imports",
          ...row.extraArgs,
        ];
        const env = assertOk(
          await runC80([...baseArgs, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
          `s3a-rs ${row.label} json`,
          "pack",
        );
        assert.ok(
          Array.isArray(env.result.callers?.usages) && env.result.callers.usages.length >= 1,
          `s3a-rs ${row.label}: callers.usages must be NON-EMPTY`,
        );
        assert.ok(
          env.result.budget.dropped.some((d) => d.cause === "budget"),
          `s3a-rs ${row.label}: budget.dropped must record budget-dropped items`,
        );

        const text = assertTextOk(
          await runC80(baseArgs, { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
          `s3a-rs ${row.label} text`,
        );
        assertShellSafeText(text, `s3a-rs ${row.label} text`);
        assert.ok(text.includes("=== usages ==="), `s3a-rs ${row.label}: text missing === usages ===`);
      }

      await stopAndAssertZeroOrphans(sb, "s3a-rs");
    });
  },
);

// ===========================================================================
// SUITE 5: Section 3B Batched `c80 body --with-imports` Per-File Deduplication
// ===========================================================================

test("Section 3B TypeScript Live E2E: batched body --with-imports dedupes imports per canonical file", async (t) => {
  await withIsolatedWorkspace("s3b-ts", async (sb) => {
    linkTypeScript(sb.ws);

    // Build 45-line ~3.3 KB import block so 3x duplication would exceed 10,240 B
    const depExports = [];
    const lookupImports = [];
    for (let i = 1; i <= 42; i += 1) {
      const id = String(i).padStart(2, "0");
      depExports.push(
        `export const IMPORT_SENTINEL_ALPHA_${id}_LONG_DESCRIPTOR_TOKEN = ${i};`,
      );
      lookupImports.push(
        `import { IMPORT_SENTINEL_ALPHA_${id}_LONG_DESCRIPTOR_TOKEN } from "./depTable";`,
      );
    }

    const lookupTs = [
      ...lookupImports,
      ``,
      `export function scanEntryCells(startSlot: number, limit: number): number {`,
      `  let total = IMPORT_SENTINEL_ALPHA_01_LONG_DESCRIPTOR_TOKEN;`,
      `  for (let i = startSlot; i < startSlot + limit; i += 1) {`,
      `    total += i * 3;`,
      `  }`,
      `  return total;`,
      `}`,
      ``,
      `export function cellLanded(slotId: number, epoch: number): boolean {`,
      `  const base = IMPORT_SENTINEL_ALPHA_02_LONG_DESCRIPTOR_TOKEN;`,
      `  return slotId + epoch > base;`,
      `}`,
      ``,
      `export function plannerSteps(depth: number): number[] {`,
      `  const out: number[] = [];`,
      `  for (let step = 0; step < depth; step += 1) {`,
      `    out.push(step + IMPORT_SENTINEL_ALPHA_03_LONG_DESCRIPTOR_TOKEN);`,
      `  }`,
      `  return out;`,
      `}`,
      ``,
    ].join("\n");

    const otherTs = [
      `import { OTHER_IMPORT_SENTINEL_01, OTHER_IMPORT_SENTINEL_02 } from "./otherDep";`,
      ``,
      `export function summarizeRoute(hops: number): number {`,
      `  return hops + OTHER_IMPORT_SENTINEL_01 + OTHER_IMPORT_SENTINEL_02;`,
      `}`,
      ``,
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
        include: ["src/**/*"],
      }),
      "src/depTable.ts": depExports.join("\n") + "\n",
      "src/otherDep.ts": `export const OTHER_IMPORT_SENTINEL_01 = 100;\nexport const OTHER_IMPORT_SENTINEL_02 = 200;\n`,
      "src/lookup.ts": lookupTs,
      "src/other.ts": otherTs,
    });

    await t.test("5.1: batched 4-target body emits imports once per file, marks importsDeduped, stays <= 9,500 B", async () => {
      const batchArgs = [
        "body",
        "src/lookup.ts::scanEntryCells",
        "src/lookup.ts::cellLanded",
        "src/lookup.ts::plannerSteps",
        "src/other.ts::summarizeRoute",
        "--with-imports",
      ];

      // Text assertions
      const text = assertTextOk(
        await runC80(batchArgs, { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
        "5.1 batched body text",
      );
      assertShellSafeText(text, "5.1 batched body --with-imports text");

      assert.strictEqual(
        countOccurrences(text, "--- imports (src/lookup.ts:"),
        1,
        "5.1: --- imports (src/lookup.ts:...) --- must appear EXACTLY ONCE",
      );
      // Sentinel imported only on line 40 (never referenced in function bodies) must appear ONCE!
      assert.strictEqual(
        countOccurrences(text, "IMPORT_SENTINEL_ALPHA_40_LONG_DESCRIPTOR_TOKEN"),
        1,
        "5.1: repeated import lines from src/lookup.ts must be omitted on subsequent targets",
      );
      assert.strictEqual(
        countOccurrences(text, "// imports for src/lookup.ts shown above"),
        2,
        `5.1: expected "// imports for src/lookup.ts shown above" twice (for cellLanded & plannerSteps), got:\n${text}`,
      );
      assert.strictEqual(
        countOccurrences(text, "--- imports (src/other.ts:"),
        1,
        "5.1: --- imports (src/other.ts:...) --- must appear ONCE for src/other.ts::summarizeRoute",
      );
      assert.strictEqual(
        countOccurrences(text, "// imports for src/other.ts shown above"),
        0,
        "5.1: src/other.ts has only 1 target and must NOT emit shown-above note",
      );

      // JSON assertions
      const env = assertOk(
        await runC80([...batchArgs, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir }),
        "5.1 batched body json",
        "body",
      );
      assert.strictEqual(env.result.batch, true, "5.1: must return BatchBodyResult");
      assert.strictEqual(env.result.results.length, 4, "5.1: expected 4 batch items");
      for (let i = 0; i < 4; i += 1) {
        assert.strictEqual(env.result.results[i].ok, true, `5.1: item[${i}] must be ok=true`);
      }

      const [r0, r1, r2, r3] = env.result.results.map((x) => x.result);
      assert.ok(r0.imports && r0.imports.text.includes("IMPORT_SENTINEL_ALPHA_40"), "5.1: first target gets full imports");
      assert.ok(!r0.importsDeduped, "5.1: first target from lookup.ts must NOT set importsDeduped");
      assert.strictEqual(r1.importsDeduped, true, "5.1: second target from lookup.ts must set importsDeduped=true");
      assert.strictEqual(r2.importsDeduped, true, "5.1: third target from lookup.ts must set importsDeduped=true");
      assert.ok(r3.imports && r3.imports.text.includes("OTHER_IMPORT_SENTINEL_01"), "5.1: other.ts target gets its own imports");
      assert.ok(!r3.importsDeduped, "5.1: first target from other.ts must NOT set importsDeduped");
    });

    await t.test("5.2: deduped imports are NOT double-counted against --budget", async () => {
      // 1x lookup.ts imports (~3.4 KB ≈ 850 tokens) + 3 small bodies (~600 B ≈ 150 tokens) = ~1000 tokens.
      // Repeating imports 3x would cost ~2700 tokens and truncate/drop targets 2 & 3 at --budget 1400!
      const env = assertOk(
        await runC80(
          [
            "body",
            "src/lookup.ts::scanEntryCells",
            "src/lookup.ts::cellLanded",
            "src/lookup.ts::plannerSteps",
            "--with-imports",
            "--budget",
            "1400",
            "--json",
          ],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        ),
        "5.2 tight budget non-double-count",
        "body",
      );
      assert.strictEqual(env.result.results.length, 3);
      for (let i = 0; i < 3; i += 1) {
        assert.strictEqual(env.result.results[i].ok, true, `5.2: item[${i}] must succeed`);
        assert.strictEqual(
          env.result.results[i].result.truncated,
          false,
          `5.2: item[${i}] must NOT be truncated when deduped imports are not double-counted`,
        );
      }
      assert.strictEqual(env.result.results[1].result.importsDeduped, true);
      assert.strictEqual(env.result.results[2].result.importsDeduped, true);
    });

    await t.test("5.3: canonical path aliasing (./src/lookup.ts) still dedupes imports", async () => {
      const env = assertOk(
        await runC80(
          [
            "body",
            "src/lookup.ts::scanEntryCells",
            "./src/lookup.ts::cellLanded",
            "--with-imports",
            "--json",
          ],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        ),
        "5.3 canonical alias dedup",
        "body",
      );
      assert.ok(!env.result.results[0].result.importsDeduped);
      assert.strictEqual(
        env.result.results[1].result.importsDeduped,
        true,
        "5.3: ./src/lookup.ts resolves to same canonical file and must set importsDeduped=true",
      );
    });

    await t.test("5.4: unresolved earlier target does NOT suppress imports on the first resolved target", async () => {
      const env = assertOk(
        await runC80(
          [
            "body",
            "src/lookup.ts::nonExistentFn",
            "src/lookup.ts::scanEntryCells",
            "src/lookup.ts::cellLanded",
            "--with-imports",
            "--json",
          ],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        ),
        "5.4 failed-then-ok dedup",
        "body",
      );
      assert.strictEqual(env.result.results[0].ok, false, "5.4: missing fn must fail");
      assert.strictEqual(env.result.results[1].ok, true, "5.4: scanEntryCells must succeed");
      assert.strictEqual(env.result.results[2].ok, true, "5.4: cellLanded must succeed");
      assert.ok(
        env.result.results[1].result.imports && !env.result.results[1].result.importsDeduped,
        "5.4: first RESOLVED target in file must emit full imports (not deduped)",
      );
      assert.strictEqual(
        env.result.results[2].result.importsDeduped,
        true,
        "5.4: second resolved target in file must be deduped",
      );
    });

    await t.test("5.5: single-target body --with-imports stays 100% backwards-compatible", async () => {
      const env = assertOk(
        await runC80(["body", "src/lookup.ts::scanEntryCells", "--with-imports", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "5.5 single body json",
        "body",
      );
      assert.strictEqual(env.result.batch, undefined, "5.5: single target must not wrap in batch");
      assert.ok(env.result.imports && env.result.imports.text.includes("IMPORT_SENTINEL_ALPHA_40"));
      assert.ok(!env.result.importsDeduped, "5.5: single target must NOT set importsDeduped");

      const text = assertTextOk(
        await runC80(["body", "src/lookup.ts::scanEntryCells", "--with-imports"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "5.5 single body text",
      );
      assert.strictEqual(countOccurrences(text, "--- imports (src/lookup.ts:"), 1);
      assert.strictEqual(countOccurrences(text, "shown above"), 0);
    });

    await stopAndAssertZeroOrphans(sb, "s3b-ts");
  });
});

// ===========================================================================
// SUITE 6: Section 3C Single-Symbol `shape` & `body` Shell-Safe Defaults (2200t)
// ===========================================================================

test("Section 3C TypeScript Live E2E: shell-safe 2200-token defaults on shape (root-field priority) & body", async (t) => {
  await withIsolatedWorkspace("s3c-ts", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
        include: ["src/**/*"],
      }),
      "src/bigRoot.ts": makeTsBigRootShapeFile(),
      "src/encode.ts": makeTsEncodeNormalFn(),
      "src/store.ts": makeTsGiantObjectStoreClass(),
    });

    await t.test("6.1: default single-type shape stays <= 9,500 B, preserves ALL root fields, emits footer; --budget 0 is unlimited", async () => {
      // Prove raw shape exceeds 10,240 B at --budget 0
      const unlimText = assertTextOk(
        await runC80(["shape", "BigRootService", "--lang", "ts", "--budget", "0"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.1 shape --budget 0 text",
      );
      assert.ok(
        Buffer.byteLength(unlimText, "utf8") > SHELL_CAP_BYTES,
        `6.1 fixture sanity: shape --budget 0 must exceed ${SHELL_CAP_BYTES} B (got ${Buffer.byteLength(unlimText, "utf8")} B)`,
      );
      assert.ok(unlimText.includes("TransitiveLedger"), "6.1 --budget 0 must include transitive types");
      assert.ok(unlimText.includes("inherentMethod80"), "6.1 --budget 0 must include late methods");

      // Default single-type shape (DEFAULT_SHAPE_BUDGET = 2200)
      const defText = assertTextOk(
        await runC80(["shape", "BigRootService", "--lang", "ts"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.1 shape default text",
      );
      assertShellSafeText(defText, "6.1 shape default text");

      const defEnv = assertOk(
        await runC80(["shape", "BigRootService", "--lang", "ts", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.1 shape default json",
        "shape",
      );
      assert.strictEqual(defEnv.result.typeName, "BigRootService");
      assert.ok(Array.isArray(defEnv.result.defs) && defEnv.result.defs.length >= 1, "6.1: root def must exist");
      const rootDef = defEnv.result.defs[0].def;

      // Root-type field priority: ALL 22 root fields must survive ahead of transitive types & overflow methods!
      for (let i = 1; i <= 18; i += 1) {
        const fieldName = `rootField${String(i).padStart(2, "0")}`;
        assert.ok(
          rootDef.includes(fieldName) && defText.includes(fieldName),
          `6.1 root-field priority: missing ${fieldName} in default shape`,
        );
      }
      for (const refField of ["ledger", "planner", "journal", "metrics"]) {
        assert.ok(
          rootDef.includes(refField) && defText.includes(refField),
          `6.1 root-field priority: missing root transitive field ${refField}`,
        );
      }

      // Concise shell-safe truncation footer without coaching --budget 0
      assert.strictEqual(
        /--budget\s+0/.test(defText),
        false,
        `6.1 default shape truncation footer must not coach --budget 0:\n${defText.slice(-400)}`,
      );
      assert.match(
        defText,
        /omitted by --budget.*c80 outline/i,
        `6.1 default shape truncation footer must guide shell-safe narrowing:\n${defText.slice(-400)}`,
      );

      // Tight explicit --budget 600 still preserves root fields ahead of transitive types & overflow methods
      const tightEnv = assertOk(
        await runC80(["shape", "BigRootService", "--lang", "ts", "--budget", "600", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.1 shape --budget 600",
        "shape",
      );
      const tightRootDef = tightEnv.result.defs[0]?.def || "";
      assert.ok(
        tightRootDef.includes("rootField01") && tightRootDef.includes("rootField18") && tightRootDef.includes("metrics"),
        `6.1 tight --budget 600 must preserve root fields ahead of transitive types & methods`,
      );
    });

    await t.test("6.2: body default 2200 tokens keeps ~130L fn unclipped, truncates giant ~500L class <= 9,500 B; --budget 0 is unclipped", async () => {
      // Normal ~130L function fits 100% unclipped at default budget
      const normEnv = assertOk(
        await runC80(["body", "src/encode.ts::encodeShardFrame", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.2 normal 130L body json",
        "body",
      );
      assert.strictEqual(normEnv.result.truncated, false, "6.2: ~130L function must NOT clip at default 2200-token budget");
      assert.strictEqual(normEnv.result.truncatedBy, undefined);
      assert.ok(normEnv.result.body.includes("NORMAL_BODY_START_SENTINEL"));
      assert.ok(normEnv.result.body.includes("NORMAL_BODY_END_SENTINEL"));

      const normText = assertTextOk(
        await runC80(["body", "src/encode.ts::encodeShardFrame"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.2 normal 130L body text",
      );
      assertShellSafeText(normText, "6.2 normal 130L body text");
      assert.ok(normText.includes("NORMAL_BODY_END_SENTINEL"));

      // Giant ~500L class (>22 KB raw) truncates cleanly <= 9,500 B at default budget
      const giantDefEnv = assertOk(
        await runC80(["body", "src/store.ts::GiantObjectStore", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.2 giant body default json",
        "body",
      );
      assert.strictEqual(giantDefEnv.result.truncated, true, "6.2: giant ~500L class must truncate at default budget");
      assert.strictEqual(
        giantDefEnv.result.truncatedBy,
        "budget",
        `6.2: giant body truncatedBy expected "budget", got ${JSON.stringify(giantDefEnv.result.truncatedBy)}`,
      );
      assert.ok(giantDefEnv.result.totalSymbolLines >= 450, "6.2: fixture sanity totalSymbolLines >= 450");
      assert.ok(giantDefEnv.result.body.includes("GIANT_BODY_START_SENTINEL"));
      assert.ok(!giantDefEnv.result.body.includes("GIANT_BODY_END_SENTINEL"), "6.2: tail must be clipped");

      const giantDefText = assertTextOk(
        await runC80(["body", "src/store.ts::GiantObjectStore"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.2 giant body default text",
      );
      assertShellSafeText(giantDefText, "6.2 giant body default text");
      assert.strictEqual(
        /--budget\s+0/.test(giantDefText),
        false,
        `6.2: giant body truncation footer must not coach --budget 0:\n${giantDefText.slice(-300)}`,
      );
      assert.match(giantDefText, /--max-lines\s+80/, "6.2: giant body truncation footer must mention --max-lines 80");
      assert.match(
        giantDefText,
        /outline|--match/i,
        "6.2: giant body truncation footer must mention c80 outline / --match",
      );

      // Explicit --budget 0 returns full unclipped giant symbol (> 18 KB)
      const giantUnlimEnv = assertOk(
        await runC80(["body", "src/store.ts::GiantObjectStore", "--budget", "0", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.2 giant body --budget 0 json",
        "body",
      );
      assert.strictEqual(giantUnlimEnv.result.truncated, false, "6.2 --budget 0: must be unclipped");
      assert.strictEqual(giantUnlimEnv.result.truncatedBy, undefined);
      assert.ok(giantUnlimEnv.result.body.includes("GIANT_BODY_END_SENTINEL"));

      const giantUnlimText = assertTextOk(
        await runC80(["body", "src/store.ts::GiantObjectStore", "--budget", "0"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "6.2 giant body --budget 0 text",
      );
      assert.ok(
        Buffer.byteLength(giantUnlimText, "utf8") > 18000,
        `6.2 --budget 0: expected >18 KB full body, got ${Buffer.byteLength(giantUnlimText, "utf8")} B`,
      );
      assert.ok(giantUnlimText.includes("GIANT_BODY_END_SENTINEL"));
    });

    await stopAndAssertZeroOrphans(sb, "s3c-ts");
  });
});

test(
  "Section 3C Rust Live E2E: CEL-REF-1 BigShardCore shape & RS-1 ObjectStore body shell-safe defaults",
  { skip: !HAS_RUST && "rust-analyzer or cargo not installed" },
  async () => {
    await withIsolatedWorkspace("s3c-rs", async (sb) => {
      writeFiles(sb.ws, {
        "Cargo.toml": `[package]\nname = "shell_safe_rs_demo"\nversion = "0.1.0"\nedition = "2021"\n`,
        "src/lib.rs": `pub mod big_root;\npub mod store;\n`,
        "src/big_root.rs": makeRustBigRootShapeFile(),
        "src/store.rs": makeRustNormalAndGiantBodyFile(),
      });

      // 1. Rust shape BigShardCore: --budget 0 > 10 KB, default <= 9,500 B preserving all 22 root fields
      const unlimShapeText = assertTextOk(
        await runC80(["shape", "BigShardCore", "--lang", "rust", "--file", "src/big_root.rs", "--budget", "0"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s3c-rs shape --budget 0",
      );
      assert.ok(
        Buffer.byteLength(unlimShapeText, "utf8") > SHELL_CAP_BYTES,
        `s3c-rs fixture sanity: shape --budget 0 must exceed ${SHELL_CAP_BYTES} B (got ${Buffer.byteLength(unlimShapeText, "utf8")} B)`,
      );

      const defShapeText = assertTextOk(
        await runC80(["shape", "BigShardCore", "--lang", "rust", "--file", "src/big_root.rs"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s3c-rs shape default text",
      );
      assertShellSafeText(defShapeText, "s3c-rs shape default text");

      const defShapeEnv = assertOk(
        await runC80(["shape", "BigShardCore", "--lang", "rust", "--file", "src/big_root.rs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s3c-rs shape default json",
        "shape",
      );
      const rootDef = defShapeEnv.result.defs[0]?.def || "";
      for (let i = 1; i <= 18; i += 1) {
        const f = `root_field_${String(i).padStart(2, "0")}`;
        assert.ok(
          rootDef.includes(f) && defShapeText.includes(f),
          `s3c-rs root-field priority: missing ${f} in default shape`,
        );
      }
      for (const refField of ["ledger", "planner", "journal", "metrics"]) {
        assert.ok(
          rootDef.includes(refField) && defShapeText.includes(refField),
          `s3c-rs root-field priority: missing root field ${refField}`,
        );
      }
      assert.strictEqual(
        /--budget\s+0/.test(defShapeText),
        false,
        `s3c-rs shape footer must not coach --budget 0:\n${defShapeText.slice(-300)}`,
      );
      assert.match(
        defShapeText,
        /omitted by --budget.*c80 outline/i,
        "s3c-rs shape footer must guide shell-safe narrowing",
      );

      // 2. Rust body: normal ~130L encode_shard_frame fits unclipped; giant ObjectStore truncates <= 9,500 B
      const normBodyEnv = assertOk(
        await runC80(["body", "src/store.rs::encode_shard_frame", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s3c-rs normal body",
        "body",
      );
      assert.strictEqual(normBodyEnv.result.truncated, false, "s3c-rs: ~130L fn must not clip at default budget");
      assert.ok(normBodyEnv.result.body.includes("NORMAL_RUST_BODY_END_SENTINEL"));

      const giantBodyEnv = assertOk(
        await runC80(["body", "src/store.rs::ObjectStore", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s3c-rs giant ObjectStore default json",
        "body",
      );
      assert.strictEqual(giantBodyEnv.result.truncated, true, "s3c-rs: giant ObjectStore must clip at default budget");
      assert.strictEqual(giantBodyEnv.result.truncatedBy, "budget");

      const giantBodyText = assertTextOk(
        await runC80(["body", "src/store.rs::ObjectStore"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s3c-rs giant ObjectStore default text",
      );
      assertShellSafeText(giantBodyText, "s3c-rs giant ObjectStore default text");
      assert.strictEqual(
        /--budget\s+0/.test(giantBodyText),
        false,
        `s3c-rs giant body footer must not coach --budget 0:\n${giantBodyText.slice(-300)}`,
      );
      assert.match(giantBodyText, /--max-lines\s+80/, "s3c-rs giant body footer must mention --max-lines 80");
      assert.match(giantBodyText, /outline|--match/i, "s3c-rs giant body footer must mention outline / --match");

      const giantUnlimEnv = assertOk(
        await runC80(["body", "src/store.rs::ObjectStore", "--budget", "0", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s3c-rs giant ObjectStore --budget 0 json",
        "body",
      );
      assert.strictEqual(giantUnlimEnv.result.truncated, false);
      assert.ok(giantUnlimEnv.result.body.includes("GIANT_RUST_BODY_END_SENTINEL"));

      const giantUnlimText = assertTextOk(
        await runC80(["body", "src/store.rs::ObjectStore", "--budget", "0"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s3c-rs giant ObjectStore --budget 0 text",
      );
      assert.ok(Buffer.byteLength(giantUnlimText, "utf8") > 18000);

      await stopAndAssertZeroOrphans(sb, "s3c-rs");
    });
  },
);

// ===========================================================================
// SUITE 7: Section 4 Declaration Window in `c80 refs` (`definitionWindow`, `--no-def`)
// ===========================================================================

test("Section 4 TypeScript Live E2E: refs definitionWindow, verbatim indentation, 0-usage provenZero, --no-def, budget priority, batch", async () => {
  await withIsolatedWorkspace("s4-ts", async (sb) => {
    linkTypeScript(sb.ws);

    const optionsTs = [
      `export interface Options {`,
      `  readonly blockSize: number;`,
      `  readonly cacheSize: number;`,
      `  readonly bloomFalsePositive: number;`,
      `  readonly verifyChecksum: boolean;`,
      `  readonly maxTableSize: number;`,
      `  readonly unusedDeadKnob?: boolean;`,
      `  readonly compressionLevel?: number;`,
      `  readonly hotSharedField?: number;`,
      `  readonly tailPad?: number;`,
      `}`,
      ``,
    ].join("\n");

    const files = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
        include: ["src/**/*"],
      }),
      "src/options.ts": optionsTs,
      "src/builder.ts": [
        `import type { Options } from "./options";`,
        `export function estimateFilterBits(opts: Options): number {`,
        `  return Math.ceil(1 / opts.bloomFalsePositive);`,
        `}`,
        ``,
      ].join("\n"),
      "src/reader.ts": [
        `import type { Options } from "./options";`,
        `export function shouldBuildFilter(opts: Options): boolean {`,
        `  return opts.bloomFalsePositive > 0 && opts.bloomFalsePositive < 1;`,
        `}`,
        ``,
      ].join("\n"),
      "src/options.test.ts": [
        `import type { Options } from "./options";`,
        `export function testDefaultOpts(opts: Options): number {`,
        `  return opts.bloomFalsePositive;`,
        `}`,
        ``,
      ].join("\n"),
    };

    // 12 usage files for hotSharedField to test definitionWindow budget priority under tight --budget
    for (let i = 1; i <= 12; i += 1) {
      const id = String(i).padStart(2, "0");
      files[`src/consumer${id}.ts`] = [
        `import type { Options } from "./options";`,
        `export function consumeHotField${id}(opts: Options): number {`,
        `  const prefix = "consumer-${id}-context-padding-for-budget-window";`,
        `  return prefix.length + (opts.hotSharedField ?? ${i});`,
        `}`,
        ``,
      ].join("\n");
    }

    writeFiles(sb.ws, files);

    const optsAbs = canon(path.join(sb.ws, "src/options.ts"));
    const bloomDeclLine = lineOf(optionsTs, /bloomFalsePositive:/);
    const unusedDeclLine = lineOf(optionsTs, /unusedDeadKnob\?:/);
    const hotDeclLine = lineOf(optionsTs, /hotSharedField\?:/);

    // 1. Default refs with --context 2 on used field
    const defEnv = assertOk(
      await runC80(["refs", "src/options.ts::Options::bloomFalsePositive", "--context", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      }),
      "s4-ts default --context 2 json",
      "refs",
    );
    const defRes = defEnv.result;
    assertVerbatimWindow(defRes.definitionWindow, optsAbs, bloomDeclLine, 2, "s4-ts bloom definitionWindow");
    assert.ok(
      defRes.definitionWindow.text.includes("  readonly bloomFalsePositive: number;"),
      "s4-ts: definitionWindow must preserve exact 2-space disk indentation",
    );

    // Declaration MUST NOT be counted in refs[], totalWorkspaceRefs, shownRefs, or provenZero!
    // Expected usages: 1 in builder.ts + 2 in reader.ts + 1 in options.test.ts = 4
    assert.strictEqual(defRes.totalWorkspaceRefs, 4, "s4-ts: totalWorkspaceRefs must exclude declaration");
    assert.strictEqual(defRes.shownRefs, 4, "s4-ts: shownRefs must exclude declaration");
    assert.strictEqual(defRes.refs.length, 4, "s4-ts: refs[] must exclude declaration");
    assert.strictEqual(defRes.provenZero, false);
    for (const ref of defRes.refs) {
      assert.ok(
        !(canon(ref.file) === optsAbs && ref.line === bloomDeclLine),
        "s4-ts: declaration line must NEVER appear in refs[]",
      );
    }

    // Text output: --- definition (src/options.ts:s-e) --- at TOP ahead of reference windows!
    const defText = assertTextOk(
      await runC80(["refs", "src/options.ts::Options::bloomFalsePositive", "--context", "2"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      }),
      "s4-ts default --context 2 text",
    );
    const expectedDefHeader = `--- definition (src/options.ts:${defRes.definitionWindow.startLine}-${defRes.definitionWindow.endLine}) ---`;
    const defHeaderIdx = defText.indexOf(expectedDefHeader);
    assert.ok(
      defHeaderIdx >= 0,
      `s4-ts text: expected "${expectedDefHeader}", got:\n${defText}`,
    );
    const firstRefIdx = defText.search(/src\/(?:builder|reader|options\.test)\.ts:\d+-\d+/);
    assert.ok(firstRefIdx > defHeaderIdx, "s4-ts text: --- definition (...) --- must appear AHEAD of reference windows");
    assert.ok(defText.includes("  readonly bloomFalsePositive: number;"));

    // Context width comparison: default (--context 1) narrower than --context 2
    const ctx1Env = assertOk(
      await runC80(["refs", "src/options.ts::Options::bloomFalsePositive", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      }),
      "s4-ts default --context 1 json",
      "refs",
    );
    assertVerbatimWindow(ctx1Env.result.definitionWindow, optsAbs, bloomDeclLine, 1, "s4-ts ctx1");
    assert.ok(
      ctx1Env.result.definitionWindow.endLine - ctx1Env.result.definitionWindow.startLine <
        defRes.definitionWindow.endLine - defRes.definitionWindow.startLine,
      "s4-ts: --context 2 definitionWindow must span more lines than default --context 1",
    );

    // 2. Zero-usage field: definitionWindow IS emitted while counts stay 0 and provenZero === true!
    const zeroEnv = assertOk(
      await runC80(["refs", "src/options.ts::Options::unusedDeadKnob", "--context", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      }),
      "s4-ts zero-usage json",
      "refs",
    );
    assertVerbatimWindow(zeroEnv.result.definitionWindow, optsAbs, unusedDeclLine, 2, "s4-ts zero-usage defWin");
    assert.deepStrictEqual(zeroEnv.result.refs, [], "s4-ts zero-usage: refs must be []");
    assert.deepStrictEqual(zeroEnv.result.windows, [], "s4-ts zero-usage: windows must be []");
    assert.strictEqual(zeroEnv.result.totalWorkspaceRefs, 0, "s4-ts zero-usage: totalWorkspaceRefs must be 0");
    assert.strictEqual(zeroEnv.result.shownRefs, 0, "s4-ts zero-usage: shownRefs must be 0");
    assert.strictEqual(zeroEnv.result.provenZero, true, "s4-ts zero-usage: provenZero must be true");

    const zeroText = assertTextOk(
      await runC80(["refs", "src/options.ts::Options::unusedDeadKnob", "--context", "2"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      }),
      "s4-ts zero-usage text",
    );
    assert.ok(
      zeroText.includes(`--- definition (src/options.ts:${zeroEnv.result.definitionWindow.startLine}-${zeroEnv.result.definitionWindow.endLine}) ---`),
      `s4-ts zero-usage text must still render --- definition (...) ---:\n${zeroText}`,
    );

    // 3. --no-def suppresses definitionWindow (JSON & text) with identical counts
    const noDefEnv = assertOk(
      await runC80(["refs", "src/options.ts::Options::bloomFalsePositive", "--context", "2", "--no-def", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      }),
      "s4-ts --no-def json",
      "refs",
    );
    assert.strictEqual(noDefEnv.result.definitionWindow, undefined, "s4-ts --no-def: definitionWindow must be omitted");
    assert.strictEqual(noDefEnv.result.totalWorkspaceRefs, defRes.totalWorkspaceRefs);
    assert.strictEqual(noDefEnv.result.shownRefs, defRes.shownRefs);
    assert.strictEqual(noDefEnv.result.refs.length, defRes.refs.length);
    assert.strictEqual(noDefEnv.result.provenZero, defRes.provenZero);

    const noDefText = assertTextOk(
      await runC80(["refs", "src/options.ts::Options::bloomFalsePositive", "--context", "2", "--no-def"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      }),
      "s4-ts --no-def text",
    );
    assert.ok(!noDefText.includes("--- definition ("), "s4-ts --no-def text must NOT contain --- definition (");

    // 4. Budget priority: under tight --budget, definitionWindow is preserved ahead of trailing ref windows
    const tightEnv = assertOk(
      await runC80(["refs", "src/options.ts::Options::hotSharedField", "--context", "1", "--budget", "180", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      }),
      "s4-ts tight budget json",
      "refs",
    );
    assertVerbatimWindow(tightEnv.result.definitionWindow, optsAbs, hotDeclLine, 1, "s4-ts tight budget defWin");
    assert.strictEqual(tightEnv.result.totalWorkspaceRefs, 12);
    assert.strictEqual(tightEnv.result.truncated, true, "s4-ts tight budget must truncate trailing refs");
    assert.ok(tightEnv.result.shownRefs < 12, "s4-ts tight budget must trim trailing refs while keeping definitionWindow");

    // 5. Batched refs preserves definitionWindow per item (and omits with --no-def)
    const batchDefEnv = assertOk(
      await runC80(
        [
          "refs",
          "src/options.ts::Options::bloomFalsePositive",
          "src/options.ts::Options::unusedDeadKnob",
          "--context",
          "1",
          "--json",
        ],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      ),
      "s4-ts batched refs json",
      "refs",
    );
    assert.strictEqual(batchDefEnv.result.batch, true);
    assert.strictEqual(batchDefEnv.result.results.length, 2);
    assertVerbatimWindow(batchDefEnv.result.results[0].result.definitionWindow, optsAbs, bloomDeclLine, 1, "s4-ts batch[0]");
    assertVerbatimWindow(batchDefEnv.result.results[1].result.definitionWindow, optsAbs, unusedDeclLine, 1, "s4-ts batch[1]");
    assert.strictEqual(batchDefEnv.result.results[1].result.provenZero, true);

    const batchDefText = assertTextOk(
      await runC80(
        [
          "refs",
          "src/options.ts::Options::bloomFalsePositive",
          "src/options.ts::Options::unusedDeadKnob",
          "--context",
          "1",
        ],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      ),
      "s4-ts batched refs text",
    );
    assert.strictEqual(countOccurrences(batchDefText, "--- definition ("), 2, "s4-ts batch text must emit 2 definition sections");

    const batchNoDefEnv = assertOk(
      await runC80(
        [
          "refs",
          "src/options.ts::Options::bloomFalsePositive",
          "src/options.ts::Options::unusedDeadKnob",
          "--context",
          "1",
          "--no-def",
          "--json",
        ],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      ),
      "s4-ts batched refs --no-def json",
      "refs",
    );
    assert.strictEqual(batchNoDefEnv.result.results[0].result.definitionWindow, undefined);
    assert.strictEqual(batchNoDefEnv.result.results[1].result.definitionWindow, undefined);

    await stopAndAssertZeroOrphans(sb, "s4-ts");
  });
});

test(
  "Section 4 Rust Live E2E: refs definitionWindow, 0-usage provenZero, --no-def, and batch",
  { skip: !HAS_RUST && "rust-analyzer or cargo not installed" },
  async () => {
    await withIsolatedWorkspace("s4-rs", async (sb) => {
      const optionsRs = [
        `#[derive(Debug, Default)]`,
        `pub struct Options {`,
        `    pub block_size: usize,`,
        `    pub cache_size: usize,`,
        `    pub bloom_false_positive: f64,`,
        `    pub verify_checksum: bool,`,
        `    pub max_table_size: usize,`,
        `    pub unused_dead_knob: bool,`,
        `    pub compression_level: u32,`,
        `    pub tail_pad: u32,`,
        `}`,
        ``,
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": `[package]\nname = "refs_defwin_demo"\nversion = "0.1.0"\nedition = "2021"\n`,
        "src/lib.rs": `pub mod options;\npub mod builder;\npub mod reader;\n`,
        "src/options.rs": optionsRs,
        "src/builder.rs": [
          `use crate::options::Options;`,
          `pub fn filter_bits(opts: &Options) -> f64 {`,
          `    1.0 / opts.bloom_false_positive`,
          `}`,
          ``,
        ].join("\n"),
        "src/reader.rs": [
          `use crate::options::Options;`,
          `pub fn should_use_bloom(opts: &Options) -> bool {`,
          `    opts.bloom_false_positive > 0.0`,
          `}`,
          ``,
        ].join("\n"),
      });

      const optsAbs = canon(path.join(sb.ws, "src/options.rs"));
      const bloomDeclLine = lineOf(optionsRs, /pub bloom_false_positive:/);
      const unusedDeclLine = lineOf(optionsRs, /pub unused_dead_knob:/);

      // Used field default --context 2
      const defEnv = assertOk(
        await runC80(["refs", "src/options.rs::Options::bloom_false_positive", "--context", "2", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-rs default json",
        "refs",
      );
      assertVerbatimWindow(defEnv.result.definitionWindow, optsAbs, bloomDeclLine, 2, "s4-rs bloom defWin");
      assert.ok(defEnv.result.definitionWindow.text.includes("    pub bloom_false_positive: f64,"));
      assert.strictEqual(defEnv.result.totalWorkspaceRefs, 2, "s4-rs: declaration must be excluded from totalWorkspaceRefs");
      assert.strictEqual(defEnv.result.shownRefs, 2);
      assert.strictEqual(defEnv.result.refs.length, 2);
      assert.strictEqual(defEnv.result.provenZero, false);

      const defText = assertTextOk(
        await runC80(["refs", "src/options.rs::Options::bloom_false_positive", "--context", "2"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-rs default text",
      );
      const defHdr = `--- definition (src/options.rs:${defEnv.result.definitionWindow.startLine}-${defEnv.result.definitionWindow.endLine}) ---`;
      const defIdx = defText.indexOf(defHdr);
      const refIdx = defText.search(/src\/(?:builder|reader)\.rs:\d+-\d+/);
      assert.ok(defIdx >= 0 && refIdx > defIdx, "s4-rs text: definition section must appear ahead of refs");

      // Zero-usage field
      const zeroEnv = assertOk(
        await runC80(["refs", "src/options.rs::Options::unused_dead_knob", "--context", "2", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-rs zero-usage json",
        "refs",
      );
      assertVerbatimWindow(zeroEnv.result.definitionWindow, optsAbs, unusedDeclLine, 2, "s4-rs zero defWin");
      assert.deepStrictEqual(zeroEnv.result.refs, []);
      assert.strictEqual(zeroEnv.result.totalWorkspaceRefs, 0);
      assert.strictEqual(zeroEnv.result.shownRefs, 0);
      assert.strictEqual(zeroEnv.result.provenZero, true);

      // --no-def
      const noDefEnv = assertOk(
        await runC80(["refs", "src/options.rs::Options::bloom_false_positive", "--context", "2", "--no-def", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-rs --no-def json",
        "refs",
      );
      assert.strictEqual(noDefEnv.result.definitionWindow, undefined);
      assert.strictEqual(noDefEnv.result.totalWorkspaceRefs, 2);

      const noDefText = assertTextOk(
        await runC80(["refs", "src/options.rs::Options::bloom_false_positive", "--context", "2", "--no-def"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-rs --no-def text",
      );
      assert.ok(!noDefText.includes("--- definition ("));

      // Batched refs
      const batchEnv = assertOk(
        await runC80(
          [
            "refs",
            "src/options.rs::Options::bloom_false_positive",
            "src/options.rs::Options::unused_dead_knob",
            "--context",
            "1",
            "--json",
          ],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        ),
        "s4-rs batch json",
        "refs",
      );
      assert.strictEqual(batchEnv.result.batch, true);
      assertVerbatimWindow(batchEnv.result.results[0].result.definitionWindow, optsAbs, bloomDeclLine, 1, "s4-rs batch[0]");
      assertVerbatimWindow(batchEnv.result.results[1].result.definitionWindow, optsAbs, unusedDeclLine, 1, "s4-rs batch[1]");

      await stopAndAssertZeroOrphans(sb, "s4-rs");
    });
  },
);

test(
  "Section 4 Go Live E2E: GO-REF-1 table/table.go::Options::BloomFalsePositive definitionWindow & --no-def",
  { skip: !HAS_GO && "gopls or go not installed" },
  async () => {
    await withIsolatedWorkspace("s4-go", async (sb) => {
      const tableGo = [
        `package table`,
        ``,
        `// Options mirrors GO-REF-1 badger table.Options.`,
        `type Options struct {`,
        `\tBlockSize          int`,
        `\tCacheSize          int64`,
        `\tBloomFalsePositive float64`,
        `\tVerifyChecksum     bool`,
        `\tMaxTableSize       int64`,
        `\tUnusedDeadKnob     bool`,
        `\tCompressionLevel   int`,
        `\tTailPad            int`,
        `}`,
        ``,
      ].join("\n");

      writeFiles(sb.ws, {
        "go.mod": `module example.com/badgerdemo\n\ngo 1.21\n`,
        "table/table.go": tableGo,
        "table/builder.go": [
          `package table`,
          ``,
          `func ShouldBuildBloom(opts Options) bool {`,
          `\treturn opts.BloomFalsePositive > 0`,
          `}`,
          ``,
        ].join("\n"),
        "db/open.go": [
          `package db`,
          ``,
          `import "example.com/badgerdemo/table"`,
          ``,
          `func DefaultOptions() table.Options {`,
          `\treturn table.Options{`,
          `\t\tBloomFalsePositive: 0.01,`,
          `\t}`,
          `}`,
          ``,
        ].join("\n"),
        "table/table_test.go": [
          `package table`,
          ``,
          `import "testing"`,
          ``,
          `func TestBloomOption(t *testing.T) {`,
          `\topts := Options{BloomFalsePositive: 0.05}`,
          `\tif !ShouldBuildBloom(opts) {`,
          `\t\tt.Fatal("expected bloom enabled")`,
          `\t}`,
          `}`,
          ``,
        ].join("\n"),
      });

      const tableAbs = canon(path.join(sb.ws, "table/table.go"));
      const bloomDeclLine = lineOf(tableGo, /\tBloomFalsePositive\s+float64/);
      const unusedDeclLine = lineOf(tableGo, /\tUnusedDeadKnob\s+bool/);

      // Default --context 2 on exact GO-REF-1 target
      const defEnv = assertOk(
        await runC80(["refs", "table/table.go::Options::BloomFalsePositive", "--context", "2", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-go default json",
        "refs",
      );
      assertVerbatimWindow(defEnv.result.definitionWindow, tableAbs, bloomDeclLine, 2, "s4-go bloom defWin");
      assert.ok(
        defEnv.result.definitionWindow.text.includes("\tBloomFalsePositive float64"),
        "s4-go: definitionWindow must preserve exact tab indentation",
      );
      // 3 usages: table/builder.go, db/open.go, table/table_test.go (declaration excluded!)
      assert.strictEqual(defEnv.result.totalWorkspaceRefs, 3, "s4-go: declaration must be excluded from totalWorkspaceRefs");
      assert.strictEqual(defEnv.result.shownRefs, 3);
      assert.strictEqual(defEnv.result.refs.length, 3);
      assert.strictEqual(defEnv.result.provenZero, false);

      const defText = assertTextOk(
        await runC80(["refs", "table/table.go::Options::BloomFalsePositive", "--context", "2"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-go default text",
      );
      const defHdr = `--- definition (table/table.go:${defEnv.result.definitionWindow.startLine}-${defEnv.result.definitionWindow.endLine}) ---`;
      const defIdx = defText.indexOf(defHdr);
      const refIdx = defText.search(/(?:table\/builder|db\/open|table\/table_test)\.go:\d+-\d+/);
      assert.ok(defIdx >= 0 && refIdx > defIdx, `s4-go text: definition header must appear ahead of refs:\n${defText}`);

      // --no-tests filters table/table_test.go while retaining definitionWindow
      const noTestsEnv = assertOk(
        await runC80(["refs", "table/table.go::Options::BloomFalsePositive", "--context", "2", "--no-tests", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-go --no-tests json",
        "refs",
      );
      assertVerbatimWindow(noTestsEnv.result.definitionWindow, tableAbs, bloomDeclLine, 2, "s4-go --no-tests defWin");
      assert.strictEqual(noTestsEnv.result.totalWorkspaceRefs, 2);

      // Zero-usage field: definitionWindow emitted, provenZero === true, 0 refs!
      const zeroEnv = assertOk(
        await runC80(["refs", "table/table.go::Options::UnusedDeadKnob", "--context", "2", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-go zero-usage json",
        "refs",
      );
      assertVerbatimWindow(zeroEnv.result.definitionWindow, tableAbs, unusedDeclLine, 2, "s4-go zero defWin");
      assert.deepStrictEqual(zeroEnv.result.refs, []);
      assert.strictEqual(zeroEnv.result.totalWorkspaceRefs, 0);
      assert.strictEqual(zeroEnv.result.shownRefs, 0);
      assert.strictEqual(zeroEnv.result.provenZero, true);

      // --no-def omits definitionWindow with identical counts
      const noDefEnv = assertOk(
        await runC80(["refs", "table/table.go::Options::BloomFalsePositive", "--context", "2", "--no-def", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-go --no-def json",
        "refs",
      );
      assert.strictEqual(noDefEnv.result.definitionWindow, undefined);
      assert.strictEqual(noDefEnv.result.totalWorkspaceRefs, 3);

      const noDefText = assertTextOk(
        await runC80(["refs", "table/table.go::Options::BloomFalsePositive", "--context", "2", "--no-def"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        }),
        "s4-go --no-def text",
      );
      assert.ok(!noDefText.includes("--- definition ("));

      // Batched refs (default & --no-def)
      const batchEnv = assertOk(
        await runC80(
          [
            "refs",
            "table/table.go::Options::BloomFalsePositive",
            "table/table.go::Options::UnusedDeadKnob",
            "--context",
            "1",
            "--json",
          ],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        ),
        "s4-go batch json",
        "refs",
      );
      assert.strictEqual(batchEnv.result.batch, true);
      assertVerbatimWindow(batchEnv.result.results[0].result.definitionWindow, tableAbs, bloomDeclLine, 1, "s4-go batch[0]");
      assertVerbatimWindow(batchEnv.result.results[1].result.definitionWindow, tableAbs, unusedDeclLine, 1, "s4-go batch[1]");

      const batchNoDefEnv = assertOk(
        await runC80(
          [
            "refs",
            "table/table.go::Options::BloomFalsePositive",
            "table/table.go::Options::UnusedDeadKnob",
            "--context",
            "1",
            "--no-def",
            "--json",
          ],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        ),
        "s4-go batch --no-def json",
        "refs",
      );
      assert.strictEqual(batchNoDefEnv.result.results[0].result.definitionWindow, undefined);
      assert.strictEqual(batchNoDefEnv.result.results[1].result.definitionWindow, undefined);

      await stopAndAssertZeroOrphans(sb, "s4-go");
    });
  },
);
