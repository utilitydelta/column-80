"use strict";

// Blind Oracle contract tests for session-v91 Phase 1 (`c80` v0.6.0):
//   Section 1: Batched Zero-Filepath Symbol Discovery (`c80 find <query...>`)
//              & Bare-Symbol Targets on `body`, `callers`, and `refs`.
//
// Strictly black-box against `node dist/c80.cjs` and the frozen CLI/wire
// contract in `session-v91/goal.md`:
//   1. CLI usage / flag validation & zero-supported-language refusal.
//   2. TypeScript & JavaScript live E2E (`c80 find`, JSON/text envelopes,
//      `entry.target` round-trip into `c80 body`, batching, `--kind`, `--file`,
//      workspace-only `node_modules` filtering, deterministic 4-level ranking,
//      `< 9,500 B` shell-safe budget ceiling + `--budget 0`, bare-symbol
//      resolution on `body`/`callers`/`refs` with exact-match preference and
//      no-fallback on missing file-path targets, `ambiguous-symbol` refusal
//      listing every candidate, and `c80 stats` `byCommand.find` attribution).
//   3. Rust live E2E (`rust-analyzer`: `find`, `--lang rs`, external path-dep
//      & stdlib exclusion, `isTest`, bare-symbol `body`/`callers`/`refs`,
//      `ShardCore::admit_writes`, `ShardConfig::max_segment_bytes`, ambiguity).
//   4. Go live E2E (`gopls`: `find`, `--lang go`, `vendor/` & stdlib exclusion,
//      bare-symbol `NewErrOneOneAlreadyLinked`, `Table.Size`,
//      `Options::BloomFalsePositive`, ambiguity).
//   5. Python live E2E (`pyright-langserver`: `find`, `--lang py`, `.venv/`
//      exclusion, bare-symbol `compute_batch_digest` & `TokenBucket::consume`,
//      ambiguity).
//   6. C# E2E: unconditional fake-Roslyn stdio harness (metadata-as-source,
//      `bin/`/`obj/`/external filtering, `--lang cs`/`CS`/`csharp`, batching,
//      bare-symbol & ambiguity) PLUS real Roslyn live E2E (discovering host
//      Roslyn cleanly and skipping ONLY if dotnet/Roslyn is genuinely absent).
//   7. Polyglot multi-language workspace (Rust + TypeScript): auto-detect merge
//      (`languageId: "multi"`), `--file` language inference, `--lang` scoping
//      on both `find` and bare-symbol `body`.
//
// Isolation: every daemon suite uses a fresh 0700 `C80_RUNTIME_DIR` (< 100 B
// socket path), pins `C80_IDLE_MS=600000`, stops `c80d` via `c80 stop --root`,
// asserts zero surviving `c80d` / child LSP processes, deletes temp & Roslyn
// log dirs, and reaps any tracked PIDs in `test.after`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v91-p1-oracle.test.cjs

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

const SHELL_SAFE_BYTES = 9500;
const SHELL_CAP_BYTES = 10240;
const DEFAULT_FIND_MAX_RESULTS = 20;
const MAX_FIND_SIGNATURE_CHARS = 160;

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

const FORBIDDEN_PATH_SEGMENTS_RE =
  /(?:^|\/)(?:\.git|target|node_modules|bin|obj|\.venv|vendor)\//i;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// ---------------------------------------------------------------------------
// Host toolchain probes (black-box, skip ONLY when toolchain is truly absent)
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

function hasFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function probeDotnetSdk() {
  const res = spawnSync("dotnet", ["--version"], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (res.error || res.status !== 0) return null;
  const raw = (res.stdout || "").trim().split(/\r?\n/)[0]?.trim() || "";
  const m = raw.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  const major = Number(m[1]);
  return { raw, major, tfm: `net${major}.0` };
}

function probeHostRoslyn() {
  if (hasFile(process.env.C80_ROSLYN_BIN)) {
    return { kind: "env-bin", path: process.env.C80_ROSLYN_BIN, needsEnvPin: false };
  }
  if (hasFile(process.env.C80_ROSLYN_DLL)) {
    return { kind: "env-dll", path: process.env.C80_ROSLYN_DLL, needsEnvPin: false };
  }

  const exeName =
    process.platform === "win32" ? "roslyn-language-server.exe" : "roslyn-language-server";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (hasFile(candidate)) return { kind: "path", path: candidate, needsEnvPin: false };
  }

  const toolDirs = [];
  if (process.env.DOTNET_CLI_HOME) {
    toolDirs.push(path.join(process.env.DOTNET_CLI_HOME, ".dotnet", "tools"));
  }
  toolDirs.push(path.join(os.homedir(), ".dotnet", "tools"));
  for (const dir of toolDirs) {
    const candidate = path.join(dir, exeName);
    if (hasFile(candidate)) return { kind: "dotnet-tool", path: candidate, needsEnvPin: false };
  }

  const nativeName =
    process.platform === "win32"
      ? "Microsoft.CodeAnalysis.LanguageServer.exe"
      : "Microsoft.CodeAnalysis.LanguageServer";

  const extParents = [
    ...([".vscode", ".vscode-server", ".cursor", ".antigravity"].map((d) => ({
      dir: path.join(os.homedir(), d, "extensions"),
      needsEnvPin: false,
    }))),
    {
      dir: path.join(REPO_ROOT, ".vscode-test", "extensions"),
      needsEnvPin: true,
    },
  ];

  for (const { dir: parent, needsEnvPin } of extParents) {
    let entries;
    try {
      entries = fs.readdirSync(parent);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("ms-dotnettools.csharp-")) continue;
      const roslynDir = path.join(parent, entry, ".roslyn");
      const binPath = path.join(roslynDir, nativeName);
      if (hasFile(binPath)) return { kind: "extension-bin", path: binPath, needsEnvPin };
      const dllPath = path.join(roslynDir, "Microsoft.CodeAnalysis.LanguageServer.dll");
      if (hasFile(dllPath)) return { kind: "extension-dll", path: dllPath, needsEnvPin };
    }
  }

  return null;
}

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");
const HAS_GO = hasBinary("gopls") && hasBinary("go");
const HAS_PYRIGHT = hasBinary("pyright-langserver", PATH_WITH_BIN);
const HOST_DOTNET = probeDotnetSdk();
const HOST_ROSLYN = probeHostRoslyn();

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
      if (
        ent.isDirectory() &&
        (ent.name.startsWith("column80-cs-lsp-") || ent.name.startsWith("cs-lsp-log-"))
      ) {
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

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

  // BFS descendants of tracked daemon PIDs.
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c91p1-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "0".repeat(32) + ".sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`,
  );
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c91p1-${tag}-w-`)));
  initGitRepo(ws);
  const sb = {
    runtimeDir,
    ws,
    extraRoots: [],
    extraDirs: [],
    traceFiles: [],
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

function assertFindEntryValid(entry, workspaceRoot, label, { expectedLang } = {}) {
  assert.ok(entry && typeof entry === "object", `${label}: FindEntry must be object`);
  assert.strictEqual(typeof entry.symbol, "string", `${label}: symbol must be string`);
  assert.ok(entry.symbol.trim().length > 0, `${label}: symbol must be non-empty`);
  assert.strictEqual(typeof entry.qualifiedName, "string", `${label}: qualifiedName must be string`);
  assert.ok(entry.qualifiedName.trim().length > 0, `${label}: qualifiedName must be non-empty`);
  assert.ok(
    VALID_OUTLINE_KINDS.has(entry.kind),
    `${label}: kind must be valid OutlineSymbolKind, got ${JSON.stringify(entry.kind)}`,
  );
  assert.strictEqual(typeof entry.file, "string", `${label}: file must be string`);
  assert.ok(path.isAbsolute(entry.file), `${label}: JSON entry.file must be canonical absolute path, got ${JSON.stringify(entry.file)}`);
  assert.strictEqual(
    canon(entry.file),
    entry.file,
    `${label}: JSON entry.file must be canonical realpath (${canon(entry.file)}), got ${JSON.stringify(entry.file)}`,
  );
  assert.ok(
    isInsideDir(entry.file, workspaceRoot),
    `${label}: workspace-only violation — ${entry.file} is outside ${workspaceRoot}`,
  );
  const relPath = displayRelPath(entry.file, workspaceRoot);
  assert.doesNotMatch(
    relPath,
    FORBIDDEN_PATH_SEGMENTS_RE,
    `${label}: workspace-only violation — forbidden directory in ${relPath}`,
  );
  assert.ok(
    Number.isInteger(entry.line) && entry.line >= 1,
    `${label}: line must be 1-based positive integer, got ${JSON.stringify(entry.line)}`,
  );
  assert.strictEqual(typeof entry.languageId, "string", `${label}: languageId must be string`);
  assert.ok(entry.languageId.length > 0, `${label}: languageId must be non-empty`);
  if (expectedLang) {
    assert.strictEqual(
      entry.languageId,
      expectedLang,
      `${label}: entry.languageId expected ${JSON.stringify(expectedLang)}, got ${JSON.stringify(entry.languageId)}`,
    );
  }
  assert.strictEqual(typeof entry.signature, "string", `${label}: signature must be string`);
  assert.ok(entry.signature.trim().length > 0, `${label}: signature must be non-empty`);
  assert.doesNotMatch(entry.signature, /[\r\n]/, `${label}: signature must be single-line: ${JSON.stringify(entry.signature)}`);
  assert.ok(
    entry.signature.length <= MAX_FIND_SIGNATURE_CHARS,
    `${label}: signature length (${entry.signature.length}) must be <= ${MAX_FIND_SIGNATURE_CHARS}`,
  );
  assert.strictEqual(typeof entry.isTest, "boolean", `${label}: isTest must be boolean`);
  assert.strictEqual(typeof entry.target, "string", `${label}: target must be string`);
  assert.strictEqual(
    entry.target,
    `${relPath}::${entry.qualifiedName}`,
    `${label}: target must equal <relPath>::<qualifiedName>`,
  );
  return relPath;
}

function assertFindResultValid(result, workspaceRoot, expectedQuery, label, { expectedLang } = {}) {
  assert.ok(result && typeof result === "object", `${label}: FindResult must be object`);
  assert.strictEqual(result.batch, undefined, `${label}: single FindResult must not set batch: true`);
  assert.strictEqual(
    result.query,
    expectedQuery,
    `${label}: result.query expected ${JSON.stringify(expectedQuery)}, got ${JSON.stringify(result.query)}`,
  );
  assert.strictEqual(typeof result.languageId, "string", `${label}: result.languageId must be string`);
  if (expectedLang) {
    assert.strictEqual(
      result.languageId,
      expectedLang,
      `${label}: result.languageId expected ${JSON.stringify(expectedLang)}, got ${JSON.stringify(result.languageId)}`,
    );
  }
  assert.ok(Array.isArray(result.matches), `${label}: matches must be array`);
  assert.ok(
    Number.isInteger(result.totalMatches) && result.totalMatches >= result.matches.length,
    `${label}: totalMatches (${result.totalMatches}) must be integer >= matches.length (${result.matches.length})`,
  );
  assert.strictEqual(
    result.shownMatches,
    result.matches.length,
    `${label}: shownMatches (${result.shownMatches}) must equal matches.length (${result.matches.length})`,
  );
  assert.strictEqual(typeof result.truncated, "boolean", `${label}: truncated must be boolean`);
  if (result.shownMatches < result.totalMatches) {
    assert.strictEqual(result.truncated, true, `${label}: truncated must be true when shownMatches < totalMatches`);
  }

  for (let i = 0; i < result.matches.length; i += 1) {
    assertFindEntryValid(result.matches[i], workspaceRoot, `${label}.matches[${i}]`, {
      expectedLang: expectedLang && expectedLang !== "multi" ? expectedLang : undefined,
    });
  }
}

function assertFindTextFormat(text, result, workspaceRoot, label) {
  const headerRe = new RegExp(
    `find "${escapeRegExp(result.query)}" \\(${escapeRegExp(result.languageId)}, [^\\n]*\\bmatch(?:es)?\\b[^\\n]*\\)`,
  );
  assert.match(
    text,
    headerRe,
    `${label}: text output missing contracted header find "${result.query}" (${result.languageId}, <N> match...)\nstdout:\n${text}`,
  );
  for (const entry of result.matches) {
    const rel = displayRelPath(entry.file, workspaceRoot);
    const lines = text.split(/\r?\n/);
    const matchingLine = lines.find(
      (l) => l.includes(`${rel}:${entry.line}`) && l.includes(`-> ${entry.target}`),
    );
    assert.ok(
      matchingLine,
      `${label}: text output missing compact entry line with ${rel}:${entry.line} and -> ${entry.target}\nstdout:\n${text}`,
    );
    assert.ok(
      !matchingLine.includes(canon(workspaceRoot)),
      `${label}: text entry line must use workspace-relative path, not absolute root: ${matchingLine}`,
    );
    const kindPattern =
      entry.kind === "function"
        ? /\b(?:function|fn)\b/
        : entry.kind === "constant"
          ? /\b(?:constant|const)\b/
          : new RegExp(`\\b${escapeRegExp(entry.kind)}\\b`);
    assert.match(
      matchingLine,
      kindPattern,
      `${label}: text entry line must include kind (${entry.kind}): ${matchingLine}`,
    );
  }
}

async function assertTargetRoundTripsToBody(entry, sb, label, { extraArgs = [] } = {}) {
  const bodyRes = await runC80(["body", entry.target, ...extraArgs, "--json"], {
    cwd: sb.ws,
    runtimeDir: sb.runtimeDir,
    envExtra: sb.envExtra,
  });
  const env = assertOk(bodyRes, `${label} body round-trip (${entry.target})`, "body");
  assert.strictEqual(
    canon(env.result.file),
    canon(entry.file),
    `${label}: body round-trip resolved wrong file`,
  );
  assert.ok(
    env.result.startLine <= entry.line && entry.line <= env.result.endLine,
    `${label}: body span ${env.result.startLine}..${env.result.endLine} must cover find line ${entry.line}`,
  );
  assert.ok(
    typeof env.result.body === "string" && env.result.body.trim().length > 0,
    `${label}: body round-trip returned empty body`,
  );
  return env;
}

function assertAmbiguousMessageListsCandidates(message, candidates, label) {
  for (const c of candidates) {
    assert.ok(
      message.includes(`${c.relPath}:${c.line}`),
      `${label}: ambiguous-symbol output must list ${c.relPath}:${c.line}; got:\n${message}`,
    );
    const targetRe = new RegExp(
      `${escapeRegExp(c.relPath)}::(?:[A-Za-z0-9_.]+(?:\\.|::))?${escapeRegExp(c.qualifiedName)}(?![A-Za-z0-9_])`,
    );
    assert.match(
      message,
      targetRe,
      `${label}: ambiguous-symbol output must list ready-to-paste target ${c.relPath}::${c.qualifiedName}; got:\n${message}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Deterministic Fake Roslyn stdio JSON-RPC server generator
// ---------------------------------------------------------------------------

function writeFakeRoslynScript(scriptPath, config) {
  const src = `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const { fileURLToPath } = require("node:url");
const cfg = ${JSON.stringify(config)};

function record(ev) {
  if (!cfg.tracePath) return;
  try {
    fs.appendFileSync(cfg.tracePath, JSON.stringify({ ...ev, pid: process.pid }) + "\\n");
  } catch {}
}
record({ event: "spawn", argv: process.argv.slice(2) });

function send(msg) {
  const body = JSON.stringify(msg);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body, "utf8") + "\\r\\n\\r\\n" + body);
}

function readIdentAt(uri, pos) {
  try {
    const file = fileURLToPath(uri);
    const lines = fs.readFileSync(file, "utf8").replace(/\\r\\n/g, "\\n").split("\\n");
    const line = lines[pos.line] || "";
    let s = pos.character;
    let e = pos.character;
    while (s > 0 && /[A-Za-z0-9_]/.test(line[s - 1])) s -= 1;
    while (e < line.length && /[A-Za-z0-9_]/.test(line[e])) e += 1;
    return line.slice(s, e);
  } catch {
    return "";
  }
}

function handle(msg) {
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
          callHierarchyProvider: true,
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
    const q = String((msg.params && msg.params.query) || "").toLowerCase();
    const list = (cfg.workspaceSymbols || []).filter((s) => {
      if (!q) return true;
      const name = String(s.name || "").toLowerCase();
      const container = String(s.containerName || "").toLowerCase();
      return name.includes(q) || (container && (container + "." + name).includes(q));
    });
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
    const refs = (cfg.referencesByIdent && ident && cfg.referencesByIdent[ident]) || [];
    send({ jsonrpc: "2.0", id: msg.id, result: refs });
    return;
  }
  if (msg.method === "textDocument/prepareCallHierarchy") {
    const uri = msg.params?.textDocument?.uri || "";
    const pos = msg.params?.position || { line: -1, character: -1 };
    const ident = readIdentAt(uri, pos);
    const item = cfg.callHierarchyItemsByIdent && ident && cfg.callHierarchyItemsByIdent[ident];
    send({ jsonrpc: "2.0", id: msg.id, result: item ? [item] : [] });
    return;
  }
  if (msg.method === "callHierarchy/incomingCalls") {
    const name = msg.params?.item?.name || "";
    const calls = (cfg.incomingCallsByName && cfg.incomingCallsByName[name]) || [];
    send({ jsonrpc: "2.0", id: msg.id, result: calls });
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

// ===========================================================================
// Suite 1: CLI Usage Validation & Zero-Supported-Language Refusals
// ===========================================================================

test("Suite 1 [CLI Flag Validation & Unsupported-Language Refusal]: c80 find usage checks, --lang validation on body/callers/refs, and zero-language directory refusal", async (t) => {
  await withIsolatedWorkspace("usage", async (sb) => {
    writeFiles(sb.ws, {
      "README.md": "# No supported languages here\n",
      "notes.txt": "plain text only\n",
    });

    await t.test("1.1: missing or empty query on `c80 find` exits 2 with error.code === 'usage'", async () => {
      const cases = [
        { name: "no query", args: ["find", "--json"] },
        { name: "empty string query", args: ["find", "", "--json"] },
        { name: "whitespace-only query", args: ["find", "   ", "--json"] },
      ];
      for (const tc of cases) {
        const res = await runC80(tc.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
        assertRefusal(res, `1.1 ${tc.name}`, "usage", "find");
      }
    });

    await t.test("1.2: invalid flags and values on `c80 find` exit 2 with error.code === 'usage'", async () => {
      const invalidCases = [
        { name: "invalid --lang", args: ["find", "Foo", "--lang", "bogus", "--json"] },
        { name: "missing --lang value", args: ["find", "Foo", "--lang", "--json"] },
        { name: "invalid --kind single", args: ["find", "Foo", "--kind", "banana_kind", "--json"] },
        { name: "invalid --kind in csv", args: ["find", "Foo", "--kind", "struct,notakind", "--json"] },
        { name: "empty --kind", args: ["find", "Foo", "--kind", "", "--json"] },
        { name: "missing --kind value", args: ["find", "Foo", "--kind", "--json"] },
        { name: "missing --file value", args: ["find", "Foo", "--file", "--json"] },
        { name: "--max-results 0", args: ["find", "Foo", "--max-results", "0", "--json"] },
        { name: "--max-results negative", args: ["find", "Foo", "--max-results", "-3", "--json"] },
        { name: "--max-results non-int", args: ["find", "Foo", "--max-results", "abc", "--json"] },
        { name: "--max-results float", args: ["find", "Foo", "--max-results", "1.5", "--json"] },
        { name: "missing --max-results value", args: ["find", "Foo", "--max-results", "--json"] },
        { name: "--budget negative", args: ["find", "Foo", "--budget", "-1", "--json"] },
        { name: "--budget non-int", args: ["find", "Foo", "--budget", "abc", "--json"] },
        { name: "--budget float", args: ["find", "Foo", "--budget", "2.5", "--json"] },
        { name: "missing --budget value", args: ["find", "Foo", "--budget", "--json"] },
        { name: "missing --root value", args: ["find", "Foo", "--root", "--json"] },
        { name: "--wait-ready negative", args: ["find", "Foo", "--wait-ready", "-1", "--json"] },
        { name: "--wait-ready non-int", args: ["find", "Foo", "--wait-ready", "abc", "--json"] },
        { name: "missing --wait-ready value", args: ["find", "Foo", "--wait-ready", "--json"] },
        { name: "unknown flag", args: ["find", "Foo", "--bogus-flag", "--json"] },
      ];
      for (const tc of invalidCases) {
        const res = await runC80(tc.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
        assertRefusal(res, `1.2 ${tc.name}`, "usage", "find");
      }
    });

    await t.test("1.3: invalid `--lang` on `body`, `callers`, and `refs` exits 2 with error.code === 'usage'", async () => {
      for (const verb of ["body", "callers", "refs"]) {
        const bad = await runC80([verb, "SomeSym", "--lang", "bogus", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const badEnv = assertRefusal(bad, `1.3 ${verb} invalid --lang`, "usage", verb);
        assert.doesNotMatch(
          badEnv.error.message,
          /unknown option/i,
          `1.3 ${verb}: --lang must be a recognized option (rejecting invalid value 'bogus', not unknown option): ${badEnv.error.message}`,
        );

        const missing = await runC80([verb, "SomeSym", "--lang", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const missEnv = assertRefusal(missing, `1.3 ${verb} missing --lang value`, "usage", verb);
        assert.doesNotMatch(
          missEnv.error.message,
          /unknown option/i,
          `1.3 ${verb}: --lang must be a recognized option (rejecting missing value, not unknown option): ${missEnv.error.message}`,
        );
      }
    });

    await t.test("1.4: zero-supported-language workspace refuses `c80 find` with exit 2 and 'unsupported-language'", async () => {
      const res = await runC80(["find", "Anything", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertRefusal(res, "1.4 zero-language workspace", "unsupported-language", "find");
    });

    await stopAndAssertZeroOrphans(sb, "Suite 1");
  });
});

// ===========================================================================
// Suite 2: TypeScript & JavaScript Live E2E (`find`, Ranking, Budget,
//          Bare-Symbol `body`/`callers`/`refs`, Ambiguity, & `c80 stats`)
// ===========================================================================

test("Suite 2 [TypeScript & JavaScript Live E2E]: c80 find, filtering, workspace-only bounds, deterministic ranking, <9.5 KB budget, bare-symbol resolution, ambiguity refusal, & stats attribution", async (t) => {
  await withIsolatedWorkspace("ts", async (sb) => {
    const extCwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c91p1-extcwd-")));
    sb.extraDirs.push(extCwd);

    const usageTs = [
      "export interface UsageWindow {",
      "  file: string;",
      "  startLine: number;",
      "}",
      "",
      "export function collectUsageWindows(symbolName: string, contextLines: number): UsageWindow[] {",
      '  const BODY_SENTINEL_NEVER_IN_SIG = "body-only-secret";',
      "  return [{ file: symbolName + BODY_SENTINEL_NEVER_IN_SIG, startLine: contextLines }];",
      "}",
      "",
      "// Prefix distractor: bare-symbol lookup for `collectUsageWindows` must prefer exact match!",
      "export function collectUsageWindowsExtended(symbolName: string): UsageWindow[] {",
      "  return collectUsageWindows(symbolName, 2);",
      "}",
      "",
      "export function computeExtremelyLongDeterministicSignatureForTruncationVerification(",
      "  firstVeryDescriptiveParameterName: string,",
      "  secondVeryDescriptiveParameterName: number,",
      "  thirdVeryDescriptiveParameterName: boolean,",
      "  fourthVeryDescriptiveParameterName: ReadonlyArray<string>,",
      "): ReadonlyArray<UsageWindow> {",
      '  const LONG_BODY_SENTINEL_DO_NOT_EMIT = "hidden-inside-body";',
      "  return fourthVeryDescriptiveParameterName.map((x) => ({",
      "    file: x + firstVeryDescriptiveParameterName + LONG_BODY_SENTINEL_DO_NOT_EMIT,",
      "    startLine: thirdVeryDescriptiveParameterName ? secondVeryDescriptiveParameterName : 1,",
      "  }));",
      "}",
      "",
    ].join("\n");

    const ledgerTs = [
      "export interface LedgerOptions {",
      "  maxRetries: number;",
      "  timeoutMs: number;",
      "}",
      "",
      "export enum LedgerState {",
      "  Open = 1,",
      "  Closed = 2,",
      "}",
      "",
      "export const LEDGER_VERSION = 42;",
      "",
      "export class LedgerService {",
      "  public postEntry(opts: LedgerOptions): number {",
      "    return opts.maxRetries + opts.timeoutMs + LEDGER_VERSION;",
      "  }",
      "}",
      "",
    ].join("\n");

    const consumerTs = [
      'import { ExternalPkgOnlySymbol, SharedPkgSymbol as ExtShared } from "ext-pkg";',
      'import { collectUsageWindows } from "./usage";',
      'import { LedgerOptions, LedgerService, LedgerState } from "./ledger";',
      "",
      "export function SharedPkgSymbol(): string {",
      "  return ExtShared() + ExternalPkgOnlySymbol();",
      "}",
      "",
      "export function runLedgerPipeline(): number {",
      "  const wins = collectUsageWindows('LedgerService', 1);",
      "  const opts: LedgerOptions = { maxRetries: 3, timeoutMs: 500 };",
      "  const svc = new LedgerService();",
      "  const total = svc.postEntry(opts) + opts.maxRetries + wins.length;",
      "  return total + LedgerState.Open;",
      "}",
      "",
    ].join("\n");

    const billingTs = [
      "export function reconcileInvoice(id: string): string {",
      "  return 'billing:' + id;",
      "}",
      "",
    ].join("\n");

    const shippingTs = [
      "export function reconcileManifest(id: string): string {",
      "  return 'shipping:' + id;",
      "}",
      "",
    ].join("\n");

    const dupAlphaTs = [
      "export function duplicateWorker(x: number): number {",
      "  return x + 1;",
      "}",
      "",
    ].join("\n");

    const dupBetaTs = [
      "export function duplicateWorker(x: number): number {",
      "  return x + 2;",
      "}",
      "",
    ].join("\n");

    const storesTs = [
      "export class AlphaStore {",
      "  public flush(): number {",
      "    return 1;",
      "  }",
      "}",
      "",
      "export class BetaStore {",
      "  public flush(): number {",
      "    return 2;",
      "  }",
      "}",
      "",
    ].join("\n");

    // Adversarial ranking matrix: each rule is pitted against lower rules so
    // an omitted tie-breaker cannot be masked by alphabetical order.
    const rankBProdTs = [
      "export function RankTarget(): number {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    const rankCProdTs = [
      "export function RankTarget(): number {",
      "  return 2;",
      "}",
      "",
    ].join("\n");
    const rankAPrivTs = [
      "export const _keepAPrivModule = 1;",
      "function RankTarget(): number {",
      "  return 3;",
      "}",
      "export const _usePriv = RankTarget();",
      "",
    ].join("\n");
    const rankAExactTestTs = [
      "export function RankTarget(): number {",
      "  return 4;",
      "}",
      "",
    ].join("\n");
    const rankAPrefixTs = [
      "// Beta is declared BEFORE Alpha so line-asc beats qualifiedName-asc!",
      "export function RankTargetBeta(): number {",
      "  return 5;",
      "}",
      "",
      "export function RankTargetAlpha(): number {",
      "  return 6;",
      "}",
      "",
    ].join("\n");
    const rankAPrefixPrivTs = [
      "export const _keepAPrefixPrivModule = 1;",
      "function RankTargetPriv(): number {",
      "  return 7;",
      "}",
      "export const _usePrefixPriv = RankTargetPriv();",
      "",
    ].join("\n");
    const rankAPrefixTestTs = [
      "export function RankTargetTest(): number {",
      "  return 8;",
      "}",
      "",
    ].join("\n");
    const rankASubTs = [
      "export function WrapRankTargetProd(): number {",
      "  return 9;",
      "}",
      "",
    ].join("\n");
    const rankASubTestTs = [
      "export function WrapRankTargetTest(): number {",
      "  return 10;",
      "}",
      "",
    ].join("\n");

    // Budget flood: 50 symbols with rich signatures (> 120 chars each) so
    // default budget (2000 tokens) & max-results (20) are genuinely exercised.
    const floodLines = [];
    for (let i = 0; i < 50; i += 1) {
      const idx = String(i).padStart(2, "0");
      floodLines.push(
        `export function BudgetFloodSym${idx}(alphaChannelParam: string, betaChannelParam: number, gammaFlagParam: boolean): string {`,
      );
      floodLines.push(`  return alphaChannelParam + String(betaChannelParam) + String(gammaFlagParam);`);
      floodLines.push("}");
    }
    const floodTs = floodLines.join("\n") + "\n";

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
          include: ["src/**/*"],
        },
        null,
        2,
      ),
      "node_modules/ext-pkg/package.json": JSON.stringify({
        name: "ext-pkg",
        version: "1.0.0",
        types: "index.d.ts",
      }),
      "node_modules/ext-pkg/index.d.ts": [
        "export declare function ExternalPkgOnlySymbol(): string;",
        "export declare function SharedPkgSymbol(): string;",
        "",
      ].join("\n"),
      "src/usage.ts": usageTs,
      "src/ledger.ts": ledgerTs,
      "src/consumer.ts": consumerTs,
      "src/services/billing/invoice.ts": billingTs,
      "src/services/shipping/manifest.ts": shippingTs,
      "src/dup_alpha.ts": dupAlphaTs,
      "src/dup_beta.ts": dupBetaTs,
      "src/stores.ts": storesTs,
      "src/b_prod.ts": rankBProdTs,
      "src/c_prod.ts": rankCProdTs,
      "src/a_priv.ts": rankAPrivTs,
      "src/a_exact.test.ts": rankAExactTestTs,
      "src/a_prefix.ts": rankAPrefixTs,
      "src/a_prefix_priv.ts": rankAPrefixPrivTs,
      "src/a_prefix.test.ts": rankAPrefixTestTs,
      "src/a_sub.ts": rankASubTs,
      "src/a_sub.test.ts": rankASubTestTs,
      "src/flood.ts": floodTs,
    });
    linkTypeScript(sb.ws);

    const lnCollect = lineOf(usageTs, /^export function collectUsageWindows\(/);
    const lnLongSig = lineOf(
      usageTs,
      /^export function computeExtremelyLongDeterministicSignatureForTruncationVerification\(/,
    );
    const lnLedgerSvc = lineOf(ledgerTs, /^export class LedgerService\b/);
    const lnPostEntry = lineOf(ledgerTs, /^\s*public postEntry\(/);
    const lnMaxRetries = lineOf(ledgerTs, /^\s*maxRetries: number;/);
    const lnDupAlpha = lineOf(dupAlphaTs, /^export function duplicateWorker\(/);
    const lnDupBeta = lineOf(dupBetaTs, /^export function duplicateWorker\(/);
    const lnAlphaFlush = lineOf(storesTs, /^\s*return 1;/) - 1;
    const lnBetaFlush = lineOf(storesTs, /^\s*return 2;/) - 1;

    await t.test(
      "2.1: single `c80 find` (auto-detect, --lang ts/typescript/TS, --root, --no-wait, --wait-ready), signature body-stripping & <=160 cap, text format, and `entry.target` round-trip into `c80 body`",
      async () => {
        // Auto-detect without --lang
        const autoRes = await runC80(["find", "collectUsageWindows", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const autoEnv = assertOk(autoRes, "2.1 auto-detect find", "find");
        assertFindResultValid(autoEnv.result, sb.ws, "collectUsageWindows", "2.1 auto-detect", {
          expectedLang: "typescript",
        });
        assert.ok(autoEnv.result.matches.length >= 1);
        const exact = autoEnv.result.matches[0];
        assert.strictEqual(exact.symbol, "collectUsageWindows");
        assert.strictEqual(exact.kind, "function");
        assert.strictEqual(exact.file, canon(path.join(sb.ws, "src/usage.ts")));
        assert.strictEqual(exact.line, lnCollect);
        assert.strictEqual(exact.isTest, false);
        assert.ok(
          !exact.signature.includes("BODY_SENTINEL_NEVER_IN_SIG"),
          `2.1: signature must strip body contents, got: ${JSON.stringify(exact.signature)}`,
        );

        // Round-trip entry.target directly into c80 body!
        await assertTargetRoundTripsToBody(exact, sb, "2.1 TS collectUsageWindows");

        // Text output format check
        const textRes = await runC80(["find", "collectUsageWindows"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(textRes.status, 0, `2.1 text exit 0\n${textRes.stderr}`);
        assertFindTextFormat(textRes.stdout, autoEnv.result, sb.ws, "2.1 text");

        // Long multi-line signature truncation <= 160 chars & body stripped
        const longRes = await runC80(
          ["find", "computeExtremelyLongDeterministicSignatureForTruncationVerification", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const longEnv = assertOk(longRes, "2.1 long signature find", "find");
        assertFindResultValid(
          longEnv.result,
          sb.ws,
          "computeExtremelyLongDeterministicSignatureForTruncationVerification",
          "2.1 long sig",
          { expectedLang: "typescript" },
        );
        assert.strictEqual(longEnv.result.matches.length, 1);
        const longEntry = longEnv.result.matches[0];
        assert.strictEqual(longEntry.line, lnLongSig);
        assert.ok(
          longEntry.signature.length <= MAX_FIND_SIGNATURE_CHARS,
          `2.1: signature exceeded 160 chars (${longEntry.signature.length})`,
        );
        assert.ok(
          !longEntry.signature.includes("LONG_BODY_SENTINEL_DO_NOT_EMIT"),
          `2.1: long signature must not contain body text: ${JSON.stringify(longEntry.signature)}`,
        );

        // --lang aliases (ts, TS, typescript), --root from external cwd, --no-wait, --wait-ready
        for (const langFlag of ["ts", "TS", "typescript"]) {
          const r = await runC80(
            [
              "find",
              "LedgerService",
              "--lang",
              langFlag,
              "--root",
              sb.ws,
              "--wait-ready",
              "5000",
              "--no-wait",
              "--json",
            ],
            { cwd: extCwd, runtimeDir: sb.runtimeDir },
          );
          const e = assertOk(r, `2.1 --lang ${langFlag} --root`, "find");
          assert.strictEqual(canon(e.meta.workspaceRoot), canon(sb.ws));
          assertFindResultValid(e.result, sb.ws, "LedgerService", `2.1 --lang ${langFlag}`, {
            expectedLang: "typescript",
          });
          assert.strictEqual(e.result.matches[0].line, lnLedgerSvc);
          assert.strictEqual(e.result.matches[0].kind, "class");
        }

        // Single query zero matches -> exit 2 not-found
        const missRes = await runC80(["find", "CompletelyMissingTsSymbol999", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assertRefusal(missRes, "2.1 single zero matches", "not-found", "find");
      },
    );

    await t.test(
      "2.2: batched `c80 find <q1> <q2> ...` returns { batch: true, results }, `---` text separator, exit 0 on partial failure, exit 2 when all queries fail",
      async () => {
        // All succeed
        const okBatch = await runC80(
          ["find", "LedgerService", "LedgerState", "LEDGER_VERSION", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const okEnv = assertOk(okBatch, "2.2 batch all-ok", "find");
        assert.strictEqual(okEnv.result.batch, true);
        assert.ok(Array.isArray(okEnv.result.results));
        assert.strictEqual(okEnv.result.results.length, 3);
        const expectedQueries = ["LedgerService", "LedgerState", "LEDGER_VERSION"];
        for (let i = 0; i < 3; i += 1) {
          const item = okEnv.result.results[i];
          assert.strictEqual(item.query, expectedQueries[i]);
          assert.strictEqual(item.ok, true);
          assert.strictEqual(item.error, undefined);
          assertFindResultValid(item.result, sb.ws, expectedQueries[i], `2.2 batch[${i}]`, {
            expectedLang: "typescript",
          });
          assert.ok(item.result.matches.length >= 1);
        }

        // Text separator check
        const okBatchText = await runC80(["find", "LedgerService", "LedgerState"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(okBatchText.status, 0);
        assert.match(okBatchText.stdout, /\r?\n---\r?\n/, "2.2: batched text must separate sections with ---");
        assertFindTextFormat(okBatchText.stdout, okEnv.result.results[0].result, sb.ws, "2.2 text[0]");
        assertFindTextFormat(okBatchText.stdout, okEnv.result.results[1].result, sb.ws, "2.2 text[1]");

        // Partial failure -> exit 0!
        const partial = await runC80(
          ["find", "LedgerService", "NoSuchBatchSymbolXYZ", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const partEnv = assertOk(partial, "2.2 batch partial failure", "find");
        assert.strictEqual(partEnv.result.batch, true);
        assert.strictEqual(partEnv.result.results.length, 2);
        assert.strictEqual(partEnv.result.results[0].ok, true);
        assert.strictEqual(partEnv.result.results[0].query, "LedgerService");
        assert.strictEqual(partEnv.result.results[1].ok, false);
        assert.strictEqual(partEnv.result.results[1].query, "NoSuchBatchSymbolXYZ");
        assert.strictEqual(partEnv.result.results[1].result, undefined);
        assert.strictEqual(partEnv.result.results[1].error.code, "not-found");

        // All fail -> exit 2!
        const allFail = await runC80(
          ["find", "NoSuchSymOne999", "NoSuchSymTwo999", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assert.strictEqual(allFail.status, 2, `2.2 all-fail batch must exit 2, got ${allFail.status}`);
        assertValidEnvelope(allFail, "2.2 batch all-fail", "find");
        assert.strictEqual(allFail.json.ok, false);
        assert.strictEqual(allFail.json.result.batch, true);
        assert.strictEqual(allFail.json.result.results.length, 2);
        assert.strictEqual(allFail.json.result.results[0].ok, false);
        assert.strictEqual(allFail.json.result.results[0].error.code, "not-found");
        assert.strictEqual(allFail.json.result.results[1].ok, false);
        assert.strictEqual(allFail.json.result.results[1].error.code, "not-found");
      },
    );

    await t.test("2.3: `--kind <csv>` and `--file <path|substr>` filtering (including `/` normalization)", async () => {
      // --kind interface,enum on "Ledger" returns LedgerOptions (interface) and LedgerState (enum), NOT class/const/fn
      const kindCsv = await runC80(["find", "Ledger", "--kind", "interface,enum", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const kindEnv = assertOk(kindCsv, "2.3 --kind interface,enum", "find");
      assertFindResultValid(kindEnv.result, sb.ws, "Ledger", "2.3 --kind csv", {
        expectedLang: "typescript",
      });
      const kinds = new Set(kindEnv.result.matches.map((m) => m.kind));
      assert.ok(kinds.has("interface"), `expected interface match, got ${JSON.stringify([...kinds])}`);
      assert.ok(kinds.has("enum"), `expected enum match, got ${JSON.stringify([...kinds])}`);
      for (const m of kindEnv.result.matches) {
        assert.ok(
          m.kind === "interface" || m.kind === "enum",
          `2.3 --kind interface,enum leaked kind=${m.kind} (${m.symbol})`,
        );
      }

      // --kind fn alias matches OutlineSymbolKind "function"
      const kindFn = await runC80(["find", "collectUsageWindows", "--kind", "fn", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const kindFnEnv = assertOk(kindFn, "2.3 --kind fn", "find");
      assert.ok(kindFnEnv.result.matches.length >= 1);
      for (const m of kindFnEnv.result.matches) {
        assert.strictEqual(m.kind, "function");
      }

      // --kind const alias matches OutlineSymbolKind "constant"
      const kindConst = await runC80(["find", "LEDGER_VERSION", "--kind", "const", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const kindConstEnv = assertOk(kindConst, "2.3 --kind const", "find");
      assert.strictEqual(kindConstEnv.result.matches[0].symbol, "LEDGER_VERSION");

      // Valid --kind filtering out all matches -> exit 2 not-found
      const kindZero = await runC80(["find", "collectUsageWindows", "--kind", "struct", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertRefusal(kindZero, "2.3 --kind zero match", "not-found", "find");

      // --file substring filter (forward slash & Windows backslash normalization)
      const fileSub = await runC80(["find", "reconcile", "--file", "services/billing", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const fileSubEnv = assertOk(fileSub, "2.3 --file services/billing", "find");
      assert.strictEqual(fileSubEnv.result.matches.length, 1);
      assert.strictEqual(fileSubEnv.result.matches[0].symbol, "reconcileInvoice");

      const fileBackslash = await runC80(
        ["find", "reconcile", "--file", "services\\shipping\\manifest.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const fileBsEnv = assertOk(fileBackslash, "2.3 --file backslash", "find");
      assert.strictEqual(fileBsEnv.result.matches.length, 1);
      assert.strictEqual(fileBsEnv.result.matches[0].symbol, "reconcileManifest");

      // Non-matching --file -> not-found
      const fileMiss = await runC80(["find", "reconcile", "--file", "services/unknown", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertRefusal(fileMiss, "2.3 --file no match", "not-found", "find");
    });

    await t.test("2.4: workspace-only filtering drops `node_modules/` and TypeScript stdlib symbols", async () => {
      // ExternalPkgOnlySymbol exists ONLY in node_modules/ext-pkg/index.d.ts (imported by consumer.ts!)
      const extOnly = await runC80(["find", "ExternalPkgOnlySymbol", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertRefusal(extOnly, "2.4 node_modules-only symbol must be dropped", "not-found", "find");

      // SharedPkgSymbol exists in BOTH src/consumer.ts and node_modules/ext-pkg/index.d.ts -> ONLY workspace entry returned
      const shared = await runC80(["find", "SharedPkgSymbol", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const sharedEnv = assertOk(shared, "2.4 shared symbol workspace-only", "find");
      assertFindResultValid(sharedEnv.result, sb.ws, "SharedPkgSymbol", "2.4 shared");
      assert.strictEqual(sharedEnv.result.matches.length, 1);
      assert.strictEqual(
        displayRelPath(sharedEnv.result.matches[0].file, sb.ws),
        "src/consumer.ts",
      );

      // Built-in lib.es*.d.ts symbol must not leak outside workspace
      const stdlib = await runC80(["find", "SharedArrayBuffer", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertRefusal(stdlib, "2.4 TS stdlib symbol must be dropped", "not-found", "find");
    });

    await t.test(
      "2.5: deterministic 4-level ranking (Exact > Prefix > Substring; Prod > Test; Exported > Private; file asc, line asc, qualifiedName asc)",
      async () => {
        const r1 = await runC80(["find", "RankTarget", "--max-results", "30", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env1 = assertOk(r1, "2.5 ranking run 1", "find");
        assertFindResultValid(env1.result, sb.ws, "RankTarget", "2.5 ranking");

        const actualOrder = env1.result.matches.map((m) => ({
          rel: displayRelPath(m.file, sb.ws),
          symbol: m.symbol,
          isTest: m.isTest,
        }));

        const expectedOrder = [
          // 1. Exact + prod + exported (file asc: b_prod < c_prod)
          { rel: "src/b_prod.ts", symbol: "RankTarget", isTest: false },
          { rel: "src/c_prod.ts", symbol: "RankTarget", isTest: false },
          // 2. Exact + prod + private (a_priv < b_prod proves exported beats file-asc)
          { rel: "src/a_priv.ts", symbol: "RankTarget", isTest: false },
          // 3. Exact + test + exported (a_exact.test < a_priv proves prod beats exported & file-asc)
          { rel: "src/a_exact.test.ts", symbol: "RankTarget", isTest: true },
          // 4. Prefix + prod + exported (same file: line of Beta < line of Alpha proves line-asc beats name-asc)
          { rel: "src/a_prefix.ts", symbol: "RankTargetBeta", isTest: false },
          { rel: "src/a_prefix.ts", symbol: "RankTargetAlpha", isTest: false },
          // 5. Prefix + prod + private
          { rel: "src/a_prefix_priv.ts", symbol: "RankTargetPriv", isTest: false },
          // 6. Prefix + test + exported
          { rel: "src/a_prefix.test.ts", symbol: "RankTargetTest", isTest: true },
          // 7. Substring + prod + exported (after prefix test proves prefix beats prod)
          { rel: "src/a_sub.ts", symbol: "WrapRankTargetProd", isTest: false },
          // 8. Substring + test + exported
          { rel: "src/a_sub.test.ts", symbol: "WrapRankTargetTest", isTest: true },
        ];

        assert.deepStrictEqual(
          actualOrder,
          expectedOrder,
          `2.5: ranking order violated!\nactual:\n${JSON.stringify(actualOrder, null, 2)}\nexpected:\n${JSON.stringify(expectedOrder, null, 2)}`,
        );

        // Repeatability check: second call produces identical match order & result
        const r2 = await runC80(["find", "RankTarget", "--max-results", "30", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env2 = assertOk(r2, "2.5 ranking run 2", "find");
        assert.deepStrictEqual(env2.result, env1.result, "2.5: find ranking must be 100% deterministic");
      },
    );

    await t.test(
      "2.6: shell-safe default caps (DEFAULT_FIND_MAX_RESULTS=20, DEFAULT_FIND_BUDGET=2000 -> < 9,500 B), `--max-results`, and `--budget 0` unlimited",
      async () => {
        // Default single query against 50 matching symbols
        const defJson = await runC80(["find", "BudgetFloodSym", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const defEnv = assertOk(defJson, "2.6 default flood json", "find");
        assertFindResultValid(defEnv.result, sb.ws, "BudgetFloodSym", "2.6 default flood");
        assert.strictEqual(defEnv.result.totalMatches, 50);
        assert.ok(
          defEnv.result.shownMatches <= DEFAULT_FIND_MAX_RESULTS,
          `2.6: default shownMatches (${defEnv.result.shownMatches}) must be <= ${DEFAULT_FIND_MAX_RESULTS}`,
        );
        assert.strictEqual(defEnv.result.truncated, true);

        const defText = await runC80(["find", "BudgetFloodSym"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(defText.status, 0);
        const defBytes = Buffer.byteLength(defText.stdout, "utf8");
        assert.ok(
          defBytes < SHELL_SAFE_BYTES,
          `2.6: default find text (${defBytes} B) must stay strictly < ${SHELL_SAFE_BYTES} B`,
        );

        // High --max-results with default --budget STILL respects shell-safe 2000-token ceiling
        const highMaxText = await runC80(["find", "BudgetFloodSym", "--max-results", "100"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(highMaxText.status, 0);
        const highMaxBytes = Buffer.byteLength(highMaxText.stdout, "utf8");
        assert.ok(
          highMaxBytes < SHELL_SAFE_BYTES,
          `2.6: --max-results 100 with default budget (${highMaxBytes} B) must stay < ${SHELL_SAFE_BYTES} B`,
        );

        // Explicit --max-results 5
        const max5 = await runC80(["find", "BudgetFloodSym", "--max-results", "5", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const max5Env = assertOk(max5, "2.6 --max-results 5", "find");
        assert.strictEqual(max5Env.result.totalMatches, 50);
        assert.strictEqual(max5Env.result.shownMatches, 5);
        assert.strictEqual(max5Env.result.truncated, true);

        // --budget 0 (unlimited) + --max-results 100 returns all 50 untruncated
        const unlim = await runC80(
          ["find", "BudgetFloodSym", "--max-results", "100", "--budget", "0", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const unlimEnv = assertOk(unlim, "2.6 --budget 0 unlimited", "find");
        assert.strictEqual(unlimEnv.result.totalMatches, 50);
        assert.strictEqual(unlimEnv.result.shownMatches, 50);
        assert.strictEqual(unlimEnv.result.truncated, false);

        // Batched flood shares default 2000-token budget and stays < 9,500 B
        const batchFlood = await runC80(
          ["find", "BudgetFloodSym0", "BudgetFloodSym1", "BudgetFloodSym2", "BudgetFloodSym3", "BudgetFloodSym4"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assert.strictEqual(batchFlood.status, 0);
        const batchBytes = Buffer.byteLength(batchFlood.stdout, "utf8");
        assert.ok(
          batchBytes < SHELL_SAFE_BYTES,
          `2.6: batched default find text (${batchBytes} B) must stay strictly < ${SHELL_SAFE_BYTES} B (< ${SHELL_CAP_BYTES} B)`,
        );
      },
    );

    await t.test(
      "2.7: bare-symbol resolution on `body`, `callers`, and `refs` (exact-match preference over prefix distractor, qualified targets, `--lang`, missing bare symbol, & NO fallback on missing file paths)",
      async () => {
        const usageAbs = canon(path.join(sb.ws, "src/usage.ts"));
        const ledgerAbs = canon(path.join(sb.ws, "src/ledger.ts"));

        // 1. Unique bare symbol despite prefix distractor `collectUsageWindowsExtended`
        const bodyBare = await runC80(["body", "collectUsageWindows", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const bodyEnv = assertOk(bodyBare, "2.7 bare body collectUsageWindows", "body");
        assert.strictEqual(canon(bodyEnv.result.file), usageAbs);
        assert.strictEqual(bodyEnv.result.defLine, lnCollect);
        assert.ok(bodyEnv.result.body.includes("collectUsageWindows"));

        const callersBare = await runC80(["callers", "collectUsageWindows", "--lang", "ts", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const callersEnv = assertOk(callersBare, "2.7 bare callers collectUsageWindows", "callers");
        assert.strictEqual(canon(callersEnv.result.file), usageAbs);
        assert.ok(
          callersEnv.result.callers.some((c) => c.name.includes("runLedgerPipeline")),
          `2.7: expected runLedgerPipeline caller, got ${JSON.stringify(callersEnv.result.callers)}`,
        );

        const refsBare = await runC80(["refs", "collectUsageWindows", "--lang", "typescript", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const refsEnv = assertOk(refsBare, "2.7 bare refs collectUsageWindows", "refs");
        assert.strictEqual(canon(refsEnv.result.file), usageAbs);
        assert.ok(refsEnv.result.totalWorkspaceRefs >= 1);

        // 2. Qualified bare method (`LedgerService::postEntry` AND `LedgerService.postEntry`)
        for (const target of ["LedgerService::postEntry", "LedgerService.postEntry"]) {
          const b = await runC80(["body", target, "--lang", "ts", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const be = assertOk(b, `2.7 bare body ${target}`, "body");
          assert.strictEqual(canon(be.result.file), ledgerAbs);
          assert.strictEqual(be.result.defLine, lnPostEntry);
        }

        const methodCallers = await runC80(["callers", "LedgerService::postEntry", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const mcEnv = assertOk(methodCallers, "2.7 bare callers LedgerService::postEntry", "callers");
        assert.strictEqual(canon(mcEnv.result.file), ledgerAbs);
        assert.ok(mcEnv.result.callers.some((c) => c.name.includes("runLedgerPipeline")));

        // 3. Qualified bare interface field (`LedgerOptions::maxRetries`) on refs
        const fieldRefs = await runC80(["refs", "LedgerOptions::maxRetries", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const frEnv = assertOk(fieldRefs, "2.7 bare refs LedgerOptions::maxRetries", "refs");
        assert.strictEqual(canon(frEnv.result.file), ledgerAbs);
        assert.strictEqual(frEnv.result.line, lnMaxRetries);
        assert.ok(frEnv.result.totalWorkspaceRefs >= 2);

        // 4. Batched bare-symbol body
        const batchBare = await runC80(
          ["body", "collectUsageWindows", "LedgerService::postEntry", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const bbEnv = assertOk(batchBare, "2.7 batched bare body", "body");
        assert.strictEqual(bbEnv.result.batch, true);
        assert.strictEqual(bbEnv.result.results.length, 2);
        assert.strictEqual(bbEnv.result.results[0].ok, true);
        assert.strictEqual(canon(bbEnv.result.results[0].result.file), usageAbs);
        assert.strictEqual(bbEnv.result.results[1].ok, true);
        assert.strictEqual(canon(bbEnv.result.results[1].result.file), ledgerAbs);

        // 5. Missing bare symbol refuses exit 2 not-found on all three verbs
        for (const verb of ["body", "callers", "refs"]) {
          const miss = await runC80([verb, "TotallyNonexistentBareSym99", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          assertRefusal(miss, `2.7 missing bare ${verb}`, "not-found", verb);
        }

        // 6. Missing file-path targets MUST NOT fall back to bare-symbol search even when symbol exists uniquely!
        const missingFileTargets = [
          "missing/usage.ts::collectUsageWindows",
          "nope.ts::collectUsageWindows",
          "missing\\usage.ts::collectUsageWindows",
          "nope.ts:10",
        ];
        for (const target of missingFileTargets) {
          for (const verb of ["body", "callers", "refs"]) {
            const res = await runC80([verb, target, "--json"], {
              cwd: sb.ws,
              runtimeDir: sb.runtimeDir,
            });
            assertRefusal(
              res,
              `2.7 missing file-path ${verb} ${target} must NOT fall back`,
              "not-found",
              verb,
            );
          }
        }
      },
    );

    await t.test(
      "2.8: ambiguous bare symbols refuse exit 2 with `ambiguous-symbol` listing EVERY `relPath:line` and `<relPath>::<qualifiedName>` on `body`, `callers`, and `refs`",
      async () => {
        const dupCandidates = [
          { relPath: "src/dup_alpha.ts", line: lnDupAlpha, qualifiedName: "duplicateWorker" },
          { relPath: "src/dup_beta.ts", line: lnDupBeta, qualifiedName: "duplicateWorker" },
        ];

        for (const verb of ["body", "callers", "refs"]) {
          const resJson = await runC80([verb, "duplicateWorker", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const env = assertRefusal(
            resJson,
            `2.8 ${verb} duplicateWorker json`,
            "ambiguous-symbol",
            verb,
          );
          assertAmbiguousMessageListsCandidates(
            env.error.message,
            dupCandidates,
            `2.8 ${verb} duplicateWorker json`,
          );

          const resText = await runC80([verb, "duplicateWorker"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          assert.strictEqual(resText.status, 2, `2.8 ${verb} duplicateWorker text must exit 2`);
          assertAmbiguousMessageListsCandidates(
            `${resText.stdout}\n${resText.stderr}`,
            dupCandidates,
            `2.8 ${verb} duplicateWorker text`,
          );
        }

        // Same-file cross-class method collision (`AlphaStore::flush` vs `BetaStore::flush`)
        const flushRes = await runC80(["body", "flush", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const flushEnv = assertRefusal(flushRes, "2.8 body bare flush", "ambiguous-symbol", "body");
        assert.ok(
          flushEnv.error.message.includes(`src/stores.ts:${lnAlphaFlush}`) &&
            flushEnv.error.message.includes(`src/stores.ts:${lnBetaFlush}`),
          `2.8: bare flush error must list both lines (${lnAlphaFlush}, ${lnBetaFlush}): ${flushEnv.error.message}`,
        );
        assert.ok(
          flushEnv.error.message.includes("AlphaStore") && flushEnv.error.message.includes("BetaStore"),
          `2.8: bare flush error must list both AlphaStore and BetaStore targets: ${flushEnv.error.message}`,
        );
      },
    );

    await t.test("2.9: `c80 stats` records `find` calls under `byCommand.find`, `byActor`, and `recent`", async () => {
      // Reset stats first for clean attribution measurement
      const resetRes = await runC80(["stats", "--reset", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertOk(resetRes, "2.9 stats reset", "stats");

      const actorEnv = { C80_AGENT_ID: "v91-p1-find-stats-actor" };
      const okFind = await runC80(["find", "LedgerService", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: actorEnv,
      });
      assertOk(okFind, "2.9 find ok for stats", "find");

      const missFind = await runC80(["find", "NoSuchStatsSym999", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: actorEnv,
      });
      assertRefusal(missFind, "2.9 find miss for stats", "not-found", "find");

      const statsRes = await runC80(["stats", "--recent", "10", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const statsEnv = assertOk(statsRes, "2.9 stats check", "stats");
      const findBucket = statsEnv.result.byCommand && statsEnv.result.byCommand.find;
      assert.ok(findBucket, `2.9: stats.byCommand.find missing: ${JSON.stringify(statsEnv.result.byCommand)}`);
      assert.strictEqual(findBucket.calls, 2, `2.9: expected 2 find calls, got ${findBucket.calls}`);
      assert.strictEqual(findBucket.okCalls, 1, `2.9: expected 1 ok find call, got ${findBucket.okCalls}`);
      assert.strictEqual(findBucket.errorCalls, 1, `2.9: expected 1 error find call, got ${findBucket.errorCalls}`);

      const actorBucket = statsEnv.result.byActor && statsEnv.result.byActor["v91-p1-find-stats-actor"];
      assert.ok(actorBucket, `2.9: actor bucket missing: ${JSON.stringify(statsEnv.result.byActor)}`);
      assert.strictEqual(actorBucket.byCommand.find, 2);

      const recentFind = (statsEnv.result.recent || []).filter((e) => e.command === "find");
      assert.strictEqual(recentFind.length, 2);
      assert.ok(recentFind.some((e) => e.ok === true && e.exitCode === 0));
      assert.ok(recentFind.some((e) => e.ok === false && e.exitCode === 2 && e.errorCode === "not-found"));
    });

    await stopAndAssertZeroOrphans(sb, "Suite 2 TS");
  });

  await t.test("2.10: JavaScript workspace (`--lang js` / `javascript` / `JS` & auto-detect)", async () => {
    await withIsolatedWorkspace("js", async (sb) => {
      const calcJs = [
        "function computeJsChecksum(values) {",
        "  return values.reduce((acc, n) => acc + n, 0);",
        "}",
        "module.exports = { computeJsChecksum };",
        "",
      ].join("\n");

      writeFiles(sb.ws, {
        "package.json": JSON.stringify({ name: "js-find-demo", version: "1.0.0" }),
        "jsconfig.json": JSON.stringify({
          compilerOptions: { target: "ES2022", module: "CommonJS", checkJs: false },
          include: ["src/**/*"],
        }),
        "src/calc.js": calcJs,
      });
      linkTypeScript(sb.ws);

      const lnChecksum = lineOf(calcJs, /^function computeJsChecksum\(/);

      for (const langArgs of [[], ["--lang", "js"], ["--lang", "JS"], ["--lang", "javascript"]]) {
        const res = await runC80(["find", "computeJsChecksum", ...langArgs, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, `2.10 JS find (${langArgs.join(" ") || "auto"})`, "find");
        assertFindResultValid(env.result, sb.ws, "computeJsChecksum", "2.10 JS", {
          expectedLang: "javascript",
        });
        assert.strictEqual(env.result.matches.length, 1);
        assert.strictEqual(env.result.matches[0].line, lnChecksum);
        await assertTargetRoundTripsToBody(env.result.matches[0], sb, "2.10 JS round-trip");
      }

      const bareBody = await runC80(["body", "computeJsChecksum", "--lang", "js", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const bbEnv = assertOk(bareBody, "2.10 JS bare body", "body");
      assert.strictEqual(canon(bbEnv.result.file), canon(path.join(sb.ws, "src/calc.js")));

      await stopAndAssertZeroOrphans(sb, "Suite 2.10 JS");
    });
  });
});

// ===========================================================================
// Suite 3: Rust Live E2E (`rust-analyzer`)
// ===========================================================================

test("Suite 3 [Rust Live E2E]: c80 find (single & batched, --lang rs, --kind, --file), external path-dep & stdlib filtering, bare-symbol body/callers/refs, and ambiguity refusal", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo is not installed on this host");
    return;
  }

  await withIsolatedWorkspace("rs", async (sb) => {
    // Sibling path dependency OUTSIDE workspace root to verify workspace-only filtering!
    const extCrateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c91p1-extrs-")));
    sb.extraDirs.push(extCrateDir);

    writeFiles(extCrateDir, {
      "Cargo.toml": [
        "[package]",
        'name = "ext_dep_crate"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "src/lib.rs": [
        "pub struct ExtCrateOnlyThing {",
        "    pub id: u64,",
        "}",
        "",
        "pub struct WorkspaceBoundItem {",
        "    pub ext_flag: bool,",
        "}",
        "",
      ].join("\n"),
    });

    const shardRs = [
      "pub struct ShardConfig {",
      "    pub max_segment_bytes: usize,",
      "    pub flush_interval_ms: u64,",
      "}",
      "",
      "pub enum ShardState {",
      "    Active,",
      "    Sealed,",
      "}",
      "",
      "pub struct ShardCore {",
      "    pub cfg: ShardConfig,",
      "    pub state: ShardState,",
      "}",
      "",
      "impl ShardCore {",
      "    pub fn admit_writes(&self, bytes: usize) -> bool {",
      '        let _body_sentinel = "RUST_BODY_ONLY_SECRET";',
      "        bytes <= self.cfg.max_segment_bytes",
      "    }",
      "}",
      "",
    ].join("\n");

    const consumerRs = [
      "use crate::shard::{ShardConfig, ShardCore, ShardState};",
      "",
      "pub fn run_shard_pipeline(bytes: usize) -> bool {",
      "    let cfg = ShardConfig { max_segment_bytes: 4096, flush_interval_ms: 50 };",
      "    let limit = cfg.max_segment_bytes;",
      "    let core = ShardCore { cfg, state: ShardState::Active };",
      "    core.admit_writes(bytes.min(limit))",
      "}",
      "",
    ].join("\n");

    const dupARs = [
      "pub fn duplicate_rust_op(x: u32) -> u32 {",
      "    x + 1",
      "}",
      "",
    ].join("\n");

    const dupBRs = [
      "pub fn duplicate_rust_op(x: u32) -> u32 {",
      "    x + 2",
      "}",
      "",
    ].join("\n");

    const libRs = [
      "pub mod shard;",
      "pub mod consumer;",
      "pub mod dup_a;",
      "pub mod dup_b;",
      "",
      "pub struct WorkspaceBoundItem {",
      "    pub local_id: u32,",
      "}",
      "",
      "pub fn verify_wal_checksum(seed: u64) -> u64 {",
      "    let ext = ext_dep_crate::ExtCrateOnlyThing { id: seed };",
      "    let _ext_b = ext_dep_crate::WorkspaceBoundItem { ext_flag: true };",
      "    let _loc_b = WorkspaceBoundItem { local_id: 1 };",
      "    ext.id ^ 0x55aa",
      "}",
      "",
      "pub fn call_wal_checksum(v: u64) -> u64 {",
      "    verify_wal_checksum(v)",
      "}",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "",
      "    #[test]",
      "    fn test_wal_checksum_smoke() {",
      "        assert_ne!(verify_wal_checksum(1), 0);",
      "    }",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[package]",
        'name = "find_rs_demo"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        `ext_dep_crate = { path = ${JSON.stringify(extCrateDir)} }`,
        "",
      ].join("\n"),
      "src/lib.rs": libRs,
      "src/shard.rs": shardRs,
      "src/consumer.rs": consumerRs,
      "src/dup_a.rs": dupARs,
      "src/dup_b.rs": dupBRs,
    });

    const lnAdmit = lineOf(shardRs, /^\s*pub fn admit_writes\(/);
    const lnMaxSeg = lineOf(shardRs, /^\s*pub max_segment_bytes: usize,/);
    const lnChecksum = lineOf(libRs, /^pub fn verify_wal_checksum\(/);
    const lnDupA = lineOf(dupARs, /^pub fn duplicate_rust_op\(/);
    const lnDupB = lineOf(dupBRs, /^pub fn duplicate_rust_op\(/);

    await t.test("3.1: Rust `c80 find` (auto-detect & `--lang rs`), batch, `--kind`, `--file`, text format, and `entry.target` round-trip", async () => {
      const single = await runC80(["find", "ShardCore", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(single, "3.1 Rust auto-detect find", "find");
      assertFindResultValid(env.result, sb.ws, "ShardCore", "3.1 Rust ShardCore", {
        expectedLang: "rust",
      });
      const coreEntry = env.result.matches.find((m) => m.symbol === "ShardCore" && m.kind === "struct");
      assert.ok(coreEntry, `3.1: expected struct ShardCore match, got ${JSON.stringify(env.result.matches)}`);
      await assertTargetRoundTripsToBody(coreEntry, sb, "3.1 Rust ShardCore round-trip");

      // Batched with short alias `--lang rs`
      const batch = await runC80(
        ["find", "ShardConfig", "ShardState", "verify_wal_checksum", "--lang", "rs", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const bEnv = assertOk(batch, "3.1 Rust batched find --lang rs", "find");
      assert.strictEqual(bEnv.result.batch, true);
      assert.strictEqual(bEnv.result.results.length, 3);
      for (const item of bEnv.result.results) {
        assert.strictEqual(item.ok, true);
        assertFindResultValid(item.result, sb.ws, item.query, `3.1 batch(${item.query})`, {
          expectedLang: "rust",
        });
      }

      // Text format check
      const textRes = await runC80(["find", "admit_writes", "--lang", "rs"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(textRes.status, 0);
      assert.match(textRes.stdout, /find "admit_writes" \(rust, /);
      assert.ok(!textRes.stdout.includes("RUST_BODY_ONLY_SECRET"));

      // --kind struct,enum & --file src/shard.rs
      const filtered = await runC80(
        ["find", "Shard", "--kind", "struct,enum", "--file", "src/shard.rs", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const fEnv = assertOk(filtered, "3.1 Rust --kind struct,enum --file", "find");
      assert.ok(fEnv.result.matches.length >= 3);
      for (const m of fEnv.result.matches) {
        assert.ok(m.kind === "struct" || m.kind === "enum");
        assert.strictEqual(displayRelPath(m.file, sb.ws), "src/shard.rs");
      }
    });

    await t.test("3.2: Rust workspace-only filtering drops external path-dep crate and stdlib", async () => {
      const extOnly = await runC80(["find", "ExtCrateOnlyThing", "--lang", "rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertRefusal(extOnly, "3.2 external path-dep symbol must be dropped", "not-found", "find");

      const shared = await runC80(["find", "WorkspaceBoundItem", "--lang", "rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const sEnv = assertOk(shared, "3.2 WorkspaceBoundItem workspace-only", "find");
      assertFindResultValid(sEnv.result, sb.ws, "WorkspaceBoundItem", "3.2 shared");
      assert.strictEqual(sEnv.result.matches.length, 1);
      assert.strictEqual(displayRelPath(sEnv.result.matches[0].file, sb.ws), "src/lib.rs");
    });

    await t.test(
      "3.3: Rust bare-symbol `body`/`callers`/`refs` (`verify_wal_checksum`, `ShardCore::admit_writes`, `ShardConfig::max_segment_bytes`), ambiguity refusal, and no-fallback on missing file path",
      async () => {
        const libAbs = canon(path.join(sb.ws, "src/lib.rs"));
        const shardAbs = canon(path.join(sb.ws, "src/shard.rs"));

        // Unique top-level fn
        const bodyFn = await runC80(["body", "verify_wal_checksum", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const bfEnv = assertOk(bodyFn, "3.3 Rust bare body verify_wal_checksum", "body");
        assert.strictEqual(canon(bfEnv.result.file), libAbs);
        assert.strictEqual(bfEnv.result.defLine, lnChecksum);

        // Qualified impl method: ShardCore::admit_writes on body & callers
        const bodyMethod = await runC80(["body", "ShardCore::admit_writes", "--lang", "rs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const bmEnv = assertOk(bodyMethod, "3.3 Rust bare body ShardCore::admit_writes", "body");
        assert.strictEqual(canon(bmEnv.result.file), shardAbs);
        assert.strictEqual(bmEnv.result.defLine, lnAdmit);

        const callersMethod = await runC80(["callers", "ShardCore::admit_writes", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const cmEnv = assertOk(callersMethod, "3.3 Rust bare callers ShardCore::admit_writes", "callers");
        assert.strictEqual(canon(cmEnv.result.file), shardAbs);
        assert.ok(
          cmEnv.result.callers.some((c) => c.name.includes("run_shard_pipeline")),
          `3.3: expected run_shard_pipeline caller, got ${JSON.stringify(cmEnv.result.callers)}`,
        );

        // Qualified struct field on refs
        const fieldRefs = await runC80(["refs", "ShardConfig::max_segment_bytes", "--lang", "rs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const frEnv = assertOk(fieldRefs, "3.3 Rust bare refs ShardConfig::max_segment_bytes", "refs");
        assert.strictEqual(canon(frEnv.result.file), shardAbs);
        assert.strictEqual(frEnv.result.line, lnMaxSeg);
        assert.ok(frEnv.result.totalWorkspaceRefs >= 2);

        // Ambiguous bare symbol refuses with both relPath:line & targets
        const amb = await runC80(["callers", "duplicate_rust_op", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const ambEnv = assertRefusal(amb, "3.3 Rust ambiguous duplicate_rust_op", "ambiguous-symbol", "callers");
        assertAmbiguousMessageListsCandidates(
          ambEnv.error.message,
          [
            { relPath: "src/dup_a.rs", line: lnDupA, qualifiedName: "duplicate_rust_op" },
            { relPath: "src/dup_b.rs", line: lnDupB, qualifiedName: "duplicate_rust_op" },
          ],
          "3.3 Rust ambiguity",
        );

        // Missing file path does NOT fall back to bare symbol
        const noFallback = await runC80(["body", "nope.rs::verify_wal_checksum", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assertRefusal(noFallback, "3.3 Rust missing file-path no fallback", "not-found", "body");
      },
    );

    await stopAndAssertZeroOrphans(sb, "Suite 3 Rust");
  });
});

// ===========================================================================
// Suite 4: Go Live E2E (`gopls`)
// ===========================================================================

test("Suite 4 [Go Live E2E]: c80 find (single & batched, --lang go), vendor/ & stdlib filtering, bare-symbol `NewErrOneOneAlreadyLinked`, `Table.Size`, `Options::BloomFalsePositive`, & ambiguity refusal", async (t) => {
  if (!HAS_GO) {
    t.skip("gopls or go is not installed on this host");
    return;
  }

  await withIsolatedWorkspace("go", async (sb) => {
    const errorsGo = [
      "package errs",
      "",
      'import "fmt"',
      "",
      "func NewErrOneOneAlreadyLinked(id string) error {",
      '	const bodySecret = "GO_BODY_ONLY_SECRET"',
      '	return fmt.Errorf("already linked %s (%s)", id, bodySecret)',
      "}",
      "",
    ].join("\n");

    const tableGo = [
      "package table",
      "",
      "type Options struct {",
      "	BloomFalsePositive float64",
      "	BlockSize          int",
      "}",
      "",
      "type Table struct {",
      "	Opts Options",
      "	len  int64",
      "}",
      "",
      "func (t *Table) Size() int64 {",
      "	return t.len + int64(t.Opts.BlockSize)",
      "}",
      "",
    ].join("\n");

    const consumerGo = [
      "package table",
      "",
      'import "example.com/finddemo/errs"',
      "",
      "func InspectTable(t *Table) (int64, error) {",
      "	if t.Opts.BloomFalsePositive > 0.5 {",
      '		return 0, errs.NewErrOneOneAlreadyLinked("tbl")',
      "	}",
      "	return t.Size(), nil",
      "}",
      "",
    ].join("\n");

    const tableTestGo = [
      "package table",
      "",
      'import "testing"',
      "",
      "func TestTableSize(t *testing.T) {",
      "	tbl := &Table{Opts: Options{BloomFalsePositive: 0.01, BlockSize: 16}, len: 8}",
      "	if tbl.Size() != 24 {",
      '		t.Fatalf("unexpected size")',
      "	}",
      "}",
      "",
    ].join("\n");

    const dupAGo = [
      "package pkga",
      "",
      "func DuplicateGoHelper() int {",
      "	return 1",
      "}",
      "",
    ].join("\n");

    const dupBGo = [
      "package pkgb",
      "",
      "func DuplicateGoHelper() int {",
      "	return 2",
      "}",
      "",
    ].join("\n");

    const vendorGo = [
      "package vpkg",
      "",
      "type VendoredOnlyStruct struct {",
      "	Code int",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "go.mod": "module example.com/finddemo\n\ngo 1.21\n",
      "errs/errors.go": errorsGo,
      "table/table.go": tableGo,
      "table/consumer.go": consumerGo,
      "table/table_test.go": tableTestGo,
      "pkga/dup.go": dupAGo,
      "pkgb/dup.go": dupBGo,
      "vendor/example.com/vpkg/vpkg.go": vendorGo,
    });

    const lnNewErr = lineOf(errorsGo, /^func NewErrOneOneAlreadyLinked\(/);
    const lnBloom = lineOf(tableGo, /^\s*BloomFalsePositive float64/);
    const lnSize = lineOf(tableGo, /^func \(t \*Table\) Size\(\) int64/);
    const lnDupA = lineOf(dupAGo, /^func DuplicateGoHelper\(/);
    const lnDupB = lineOf(dupBGo, /^func DuplicateGoHelper\(/);

    await t.test("4.1: Go `c80 find` (auto-detect & `--lang go`), batch, `--file`, `entry.target` round-trip, & `vendor/` exclusion", async () => {
      const batch = await runC80(
        ["find", "NewErrOneOneAlreadyLinked", "Options", "Table", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const bEnv = assertOk(batch, "4.1 Go batched auto-detect find", "find");
      assert.strictEqual(bEnv.result.batch, true);
      assert.strictEqual(bEnv.result.results.length, 3);
      for (const item of bEnv.result.results) {
        assert.strictEqual(item.ok, true);
        assertFindResultValid(item.result, sb.ws, item.query, `4.1 Go(${item.query})`, {
          expectedLang: "go",
        });
      }

      const errEntry = bEnv.result.results[0].result.matches[0];
      assert.strictEqual(errEntry.line, lnNewErr);
      assert.ok(!errEntry.signature.includes("GO_BODY_ONLY_SECRET"));
      await assertTargetRoundTripsToBody(errEntry, sb, "4.1 Go round-trip");

      // vendor/ symbol must be excluded
      const vend = await runC80(["find", "VendoredOnlyStruct", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertRefusal(vend, "4.1 Go vendor/ symbol dropped", "not-found", "find");

      // Go test symbol has isTest: true
      const testSym = await runC80(["find", "TestTableSize", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const tsEnv = assertOk(testSym, "4.1 Go TestTableSize", "find");
      assert.strictEqual(tsEnv.result.matches[0].isTest, true);
    });

    await t.test(
      "4.2: Go bare-symbol `body` (`NewErrOneOneAlreadyLinked`, `Table.Size`), `callers` (`Table.Size`), `refs` (`Options::BloomFalsePositive`), ambiguity, & missing file-path no-fallback",
      async () => {
        const errsAbs = canon(path.join(sb.ws, "errs/errors.go"));
        const tableAbs = canon(path.join(sb.ws, "table/table.go"));

        const bodyErr = await runC80(["body", "NewErrOneOneAlreadyLinked", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const beEnv = assertOk(bodyErr, "4.2 Go bare body NewErrOneOneAlreadyLinked", "body");
        assert.strictEqual(canon(beEnv.result.file), errsAbs);
        assert.strictEqual(beEnv.result.defLine, lnNewErr);

        const bodySize = await runC80(["body", "Table.Size", "--lang", "go", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const bsEnv = assertOk(bodySize, "4.2 Go bare body Table.Size", "body");
        assert.strictEqual(canon(bsEnv.result.file), tableAbs);
        assert.strictEqual(bsEnv.result.defLine, lnSize);

        const callersSize = await runC80(["callers", "Table.Size", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const csEnv = assertOk(callersSize, "4.2 Go bare callers Table.Size", "callers");
        assert.strictEqual(canon(csEnv.result.file), tableAbs);
        assert.ok(
          csEnv.result.callers.some((c) => c.name.includes("InspectTable")),
          `4.2: expected InspectTable caller, got ${JSON.stringify(csEnv.result.callers)}`,
        );

        const bloomRefs = await runC80(["refs", "Options::BloomFalsePositive", "--lang", "go", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const brEnv = assertOk(bloomRefs, "4.2 Go bare refs Options::BloomFalsePositive", "refs");
        assert.strictEqual(canon(brEnv.result.file), tableAbs);
        assert.strictEqual(brEnv.result.line, lnBloom);
        assert.ok(brEnv.result.totalWorkspaceRefs >= 1);

        // Ambiguous bare Go symbol
        const amb = await runC80(["body", "DuplicateGoHelper", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const ambEnv = assertRefusal(amb, "4.2 Go ambiguous DuplicateGoHelper", "ambiguous-symbol", "body");
        assertAmbiguousMessageListsCandidates(
          ambEnv.error.message,
          [
            { relPath: "pkga/dup.go", line: lnDupA, qualifiedName: "DuplicateGoHelper" },
            { relPath: "pkgb/dup.go", line: lnDupB, qualifiedName: "DuplicateGoHelper" },
          ],
          "4.2 Go ambiguity",
        );

        // Missing file path does NOT fall back
        const noFb = await runC80(["refs", "missing/table.go::BloomFalsePositive", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assertRefusal(noFb, "4.2 Go missing file-path no fallback", "not-found", "refs");
      },
    );

    await stopAndAssertZeroOrphans(sb, "Suite 4 Go");
  });
});

// ===========================================================================
// Suite 5: Python Live E2E (`pyright-langserver`)
// ===========================================================================

test("Suite 5 [Python Live E2E]: c80 find (single & batched, --lang py), .venv/ exclusion, bare-symbol body/callers/refs, and ambiguity refusal", async (t) => {
  if (!HAS_PYRIGHT) {
    t.skip("pyright-langserver is not installed in PATH or node_modules/.bin");
    return;
  }

  await withIsolatedWorkspace("py", async (sb) => {
    const digestPy = [
      "MAX_BUCKET_TOKENS: int = 1024",
      "",
      "def compute_batch_digest(payload: str) -> int:",
      '    body_secret = "PY_BODY_ONLY_SECRET"',
      "    return len(payload) + len(body_secret)",
      "",
      "class TokenBucket:",
      "    def __init__(self, capacity: int) -> None:",
      "        self.capacity = capacity",
      "",
      "    def consume(self, tokens: int) -> bool:",
      "        return tokens <= self.capacity",
      "",
    ].join("\n");

    const runnerPy = [
      "from src.digest import TokenBucket, compute_batch_digest",
      "",
      "def execute_python_job(data: str) -> bool:",
      "    digest = compute_batch_digest(data)",
      "    bucket = TokenBucket(digest)",
      "    return bucket.consume(4)",
      "",
    ].join("\n");

    const testDigestPy = [
      "from src.digest import compute_batch_digest",
      "",
      "def test_compute_batch_digest() -> None:",
      '    assert compute_batch_digest("abc") > 0',
      "",
    ].join("\n");

    const dupAPy = [
      "def shared_python_worker(x: int) -> int:",
      "    return x + 1",
      "",
    ].join("\n");

    const dupBPy = [
      "def shared_python_worker(x: int) -> int:",
      "    return x + 2",
      "",
    ].join("\n");

    const venvPy = [
      "def venv_only_secret_symbol() -> int:",
      "    return 999",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "pyproject.toml": '[project]\nname = "find_py_demo"\nversion = "0.1.0"\n',
      "pyrightconfig.json": JSON.stringify({ include: ["src", "tests"] }, null, 2),
      "src/__init__.py": "",
      "src/digest.py": digestPy,
      "src/runner.py": runnerPy,
      "src/dup_a.py": dupAPy,
      "src/dup_b.py": dupBPy,
      "tests/__init__.py": "",
      "tests/test_digest.py": testDigestPy,
      ".venv/lib/python3.11/site-packages/ext_mod.py": venvPy,
    });

    const lnDigest = lineOf(digestPy, /^def compute_batch_digest\(/);
    const lnConsume = lineOf(digestPy, /^\s*def consume\(/);
    const lnDupA = lineOf(dupAPy, /^def shared_python_worker\(/);
    const lnDupB = lineOf(dupBPy, /^def shared_python_worker\(/);

    await t.test("5.1: Python `c80 find` (auto-detect & `--lang py`), batch, `--kind`, `.venv/` exclusion, & `entry.target` round-trip", async () => {
      const batch = await runC80(
        ["find", "compute_batch_digest", "TokenBucket", "--lang", "py", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const bEnv = assertOk(batch, "5.1 Python batched find --lang py", "find");
      assert.strictEqual(bEnv.result.batch, true);
      assert.strictEqual(bEnv.result.results.length, 2);
      for (const item of bEnv.result.results) {
        assert.strictEqual(item.ok, true);
        assertFindResultValid(item.result, sb.ws, item.query, `5.1 Py(${item.query})`, {
          expectedLang: "python",
        });
      }

      const digestEntry = bEnv.result.results[0].result.matches.find(
        (m) => m.symbol === "compute_batch_digest" && !m.isTest,
      );
      assert.ok(digestEntry, `5.1: missing compute_batch_digest entry`);
      assert.strictEqual(digestEntry.line, lnDigest);
      assert.ok(!digestEntry.signature.includes("PY_BODY_ONLY_SECRET"));
      await assertTargetRoundTripsToBody(digestEntry, sb, "5.1 Python round-trip");

      // Auto-detect without --lang + --kind class
      const cls = await runC80(["find", "TokenBucket", "--kind", "class", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const clsEnv = assertOk(cls, "5.1 Python auto-detect --kind class", "find");
      assertFindResultValid(clsEnv.result, sb.ws, "TokenBucket", "5.1 Py class", {
        expectedLang: "python",
      });
      assert.strictEqual(clsEnv.result.matches[0].kind, "class");

      // .venv/ symbol must be excluded
      const venvRes = await runC80(["find", "venv_only_secret_symbol", "--lang", "py", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertRefusal(venvRes, "5.1 Python .venv/ symbol dropped", "not-found", "find");
    });

    await t.test(
      "5.2: Python bare-symbol `body`, `callers`, `refs`, ambiguity refusal, & missing file-path no-fallback",
      async () => {
        const digestAbs = canon(path.join(sb.ws, "src/digest.py"));

        const bodyFn = await runC80(["body", "compute_batch_digest", "--lang", "py", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const bfEnv = assertOk(bodyFn, "5.2 Python bare body compute_batch_digest", "body");
        assert.strictEqual(canon(bfEnv.result.file), digestAbs);
        assert.strictEqual(bfEnv.result.defLine, lnDigest);

        const bodyMethod = await runC80(["body", "TokenBucket::consume", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const bmEnv = assertOk(bodyMethod, "5.2 Python bare body TokenBucket::consume", "body");
        assert.strictEqual(canon(bmEnv.result.file), digestAbs);
        assert.strictEqual(bmEnv.result.defLine, lnConsume);

        const callersFn = await runC80(["callers", "compute_batch_digest", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const cfEnv = assertOk(callersFn, "5.2 Python bare callers compute_batch_digest", "callers");
        assert.strictEqual(canon(cfEnv.result.file), digestAbs);
        assert.ok(
          cfEnv.result.callers.some((c) => c.name.includes("execute_python_job")),
          `5.2: expected execute_python_job caller, got ${JSON.stringify(cfEnv.result.callers)}`,
        );

        const refsFn = await runC80(["refs", "compute_batch_digest", "--lang", "python", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const rfEnv = assertOk(refsFn, "5.2 Python bare refs compute_batch_digest", "refs");
        assert.strictEqual(canon(rfEnv.result.file), digestAbs);
        assert.ok(rfEnv.result.totalWorkspaceRefs >= 1);

        // Ambiguous Python symbol
        const amb = await runC80(["refs", "shared_python_worker", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const ambEnv = assertRefusal(amb, "5.2 Python ambiguous shared_python_worker", "ambiguous-symbol", "refs");
        assertAmbiguousMessageListsCandidates(
          ambEnv.error.message,
          [
            { relPath: "src/dup_a.py", line: lnDupA, qualifiedName: "shared_python_worker" },
            { relPath: "src/dup_b.py", line: lnDupB, qualifiedName: "shared_python_worker" },
          ],
          "5.2 Python ambiguity",
        );

        // Missing file path does NOT fall back
        const noFb = await runC80(["body", "nope.py::compute_batch_digest", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assertRefusal(noFb, "5.2 Python missing file-path no fallback", "not-found", "body");
      },
    );

    await stopAndAssertZeroOrphans(sb, "Suite 5 Python");
  });
});

// ===========================================================================
// Suite 6: C# E2E — Unconditional Fake-Roslyn Matrix + Real Roslyn Live E2E
// ===========================================================================

test("Suite 6A [Unconditional C# Fake-Roslyn E2E]: `--lang cs`/`CS`/`csharp`, Roslyn metadata-as-source & bin/obj/external filtering, batching, bare-symbol targets, & ambiguity refusal", async (t) => {
  await withIsolatedWorkspace("cs-fake", async (sb) => {
    const binDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c91p1-fcs-")));
    const extDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c91p1-extcs-")));
    sb.extraDirs.push(binDir, extDir);
    const tracePath = path.join(binDir, "roslyn.jsonl");
    sb.traceFiles.push(tracePath);

    const startupCs = [
      "namespace Demo.Core;",
      "",
      "public sealed class ClusterVNodeStartup",
      "{",
      '    public string StartNode() => "CS_BODY_ONLY_SECRET";',
      "}",
      "",
    ].join("\n");

    const runnerCs = [
      "namespace Demo.App;",
      "using Demo.Core;",
      "",
      "public sealed class AppRunner",
      "{",
      "    public string Boot(ClusterVNodeStartup s) => s.StartNode();",
      "}",
      "",
    ].join("\n");

    const dupACs = [
      "namespace Demo.DupA;",
      "",
      "public sealed class DuplicateHandler { }",
      "",
    ].join("\n");

    const dupBCs = [
      "namespace Demo.DupB;",
      "",
      "public sealed class DuplicateHandler { }",
      "",
    ].join("\n");

    const objGenCs = "namespace Generated; public sealed class GeneratedObjClass { }\n";
    const binGenCs = "namespace Generated; public sealed class GeneratedBinClass { }\n";
    const extCs = "namespace External; public sealed class ExternalMetaClass { }\n";

    writeFiles(sb.ws, {
      "Demo.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        "    <TargetFramework>net8.0</TargetFramework>",
        "  </PropertyGroup>",
        "</Project>",
        "",
      ].join("\n"),
      "obj/project.assets.json": JSON.stringify({ version: 3, targets: {}, libraries: {} }),
      "obj/Debug/GeneratedObj.cs": objGenCs,
      "bin/Debug/GeneratedBin.cs": binGenCs,
      "src/ClusterVNodeStartup.cs": startupCs,
      "src/AppRunner.cs": runnerCs,
      "src/DupA/DuplicateHandler.cs": dupACs,
      "src/DupB/DuplicateHandler.cs": dupBCs,
    });
    writeFiles(extDir, { "ExternalMeta.cs": extCs });

    const startupAbs = canon(path.join(sb.ws, "src/ClusterVNodeStartup.cs"));
    const runnerAbs = canon(path.join(sb.ws, "src/AppRunner.cs"));
    const dupAAbs = canon(path.join(sb.ws, "src/DupA/DuplicateHandler.cs"));
    const dupBAbs = canon(path.join(sb.ws, "src/DupB/DuplicateHandler.cs"));
    const objAbs = canon(path.join(sb.ws, "obj/Debug/GeneratedObj.cs"));
    const binAbs = canon(path.join(sb.ws, "bin/Debug/GeneratedBin.cs"));
    const extAbs = canon(path.join(extDir, "ExternalMeta.cs"));

    const startupUri = pathToFileURL(startupAbs).href;
    const runnerUri = pathToFileURL(runnerAbs).href;
    const dupAUri = pathToFileURL(dupAAbs).href;
    const dupBUri = pathToFileURL(dupBAbs).href;

    const lnStartup = lineOf(startupCs, /^public sealed class ClusterVNodeStartup\b/);
    const lnStartNode = lineOf(startupCs, /public string StartNode\(/);
    const lnDupA = lineOf(dupACs, /^public sealed class DuplicateHandler\b/);
    const lnDupB = lineOf(dupBCs, /^public sealed class DuplicateHandler\b/);

    const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });

    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      tracePath,
      workspaceSymbols: [
        {
          name: "ClusterVNodeStartup",
          kind: 5,
          location: {
            uri: startupUri,
            range: tokenRange(startupCs, /^public sealed class ClusterVNodeStartup\b/, "ClusterVNodeStartup"),
          },
        },
        {
          name: "StartNode",
          containerName: "ClusterVNodeStartup",
          kind: 6,
          location: {
            uri: startupUri,
            range: tokenRange(startupCs, /public string StartNode\(/, "StartNode"),
          },
        },
        {
          name: "DuplicateHandler",
          kind: 5,
          location: {
            uri: dupAUri,
            range: tokenRange(dupACs, /^public sealed class DuplicateHandler\b/, "DuplicateHandler"),
          },
        },
        {
          name: "DuplicateHandler",
          kind: 5,
          location: {
            uri: dupBUri,
            range: tokenRange(dupBCs, /^public sealed class DuplicateHandler\b/, "DuplicateHandler"),
          },
        },
        // Decoys that MUST be filtered out by workspace-only checks:
        {
          name: "ClusterVNodeStartupMetadataDecoy",
          kind: 5,
          location: {
            uri: "roslyn-source-generated://0001/System.ClusterVNodeStartupMetadataDecoy.cs",
            range: mkR(0, 0, 0, 10),
          },
        },
        {
          name: "GeneratedObjClass",
          kind: 5,
          location: { uri: pathToFileURL(objAbs).href, range: mkR(0, 0, 0, 10) },
        },
        {
          name: "GeneratedBinClass",
          kind: 5,
          location: { uri: pathToFileURL(binAbs).href, range: mkR(0, 0, 0, 10) },
        },
        {
          name: "ExternalMetaClass",
          kind: 5,
          location: { uri: pathToFileURL(extAbs).href, range: mkR(0, 0, 0, 10) },
        },
      ],
      documentSymbolsByUri: {
        [startupUri]: [
          {
            name: "ClusterVNodeStartup",
            kind: 5,
            range: mkR(2, 0, 5, 1),
            selectionRange: tokenRange(startupCs, /^public sealed class ClusterVNodeStartup\b/, "ClusterVNodeStartup"),
            children: [
              {
                name: "StartNode()",
                kind: 6,
                range: mkR(4, 4, 4, 57),
                selectionRange: tokenRange(startupCs, /public string StartNode\(/, "StartNode"),
                children: [],
              },
            ],
          },
        ],
        [runnerUri]: [
          {
            name: "AppRunner",
            kind: 5,
            range: mkR(3, 0, 6, 1),
            selectionRange: tokenRange(runnerCs, /^public sealed class AppRunner\b/, "AppRunner"),
            children: [
              {
                name: "Boot(ClusterVNodeStartup)",
                kind: 6,
                range: mkR(5, 4, 5, 62),
                selectionRange: tokenRange(runnerCs, /public string Boot\(/, "Boot"),
                children: [],
              },
            ],
          },
        ],
      },
      referencesByIdent: {
        ClusterVNodeStartup: [
          {
            uri: runnerUri,
            range: tokenRange(runnerCs, /public string Boot\(/, "ClusterVNodeStartup"),
          },
        ],
        StartNode: [
          {
            uri: runnerUri,
            range: tokenRange(runnerCs, /public string Boot\(/, "StartNode"),
          },
        ],
      },
      callHierarchyItemsByIdent: {
        StartNode: {
          name: "StartNode",
          kind: 6,
          uri: startupUri,
          range: mkR(4, 4, 4, 57),
          selectionRange: tokenRange(startupCs, /public string StartNode\(/, "StartNode"),
        },
      },
      incomingCallsByName: {
        StartNode: [
          {
            from: {
              name: "Boot",
              kind: 6,
              uri: runnerUri,
              range: mkR(5, 4, 5, 62),
              selectionRange: tokenRange(runnerCs, /public string Boot\(/, "Boot"),
            },
            fromRanges: [tokenRange(runnerCs, /public string Boot\(/, "StartNode")],
          },
        ],
      },
    });
    sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };

    await t.test("6A.1: `--lang cs`/`CS`/`csharp` + auto-detect, metadata-as-source/bin/obj/external filtering, & `entry.target` round-trip", async () => {
      for (const langArgs of [[], ["--lang", "cs"], ["--lang", "CS"], ["--lang", "csharp"]]) {
        const res = await runC80(["find", "ClusterVNodeStartup", ...langArgs, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
        });
        const env = assertOk(res, `6A.1 C# find (${langArgs.join(" ") || "auto"})`, "find");
        assertFindResultValid(env.result, sb.ws, "ClusterVNodeStartup", "6A.1 C#", {
          expectedLang: "csharp",
        });
        assert.strictEqual(
          env.result.matches.length,
          1,
          `6A.1: roslyn-source-generated decoy must be dropped; got ${JSON.stringify(env.result.matches)}`,
        );
        assert.strictEqual(env.result.matches[0].line, lnStartup);
        assert.strictEqual(env.result.matches[0].kind, "class");
      }

      const singleJson = await runC80(["find", "ClusterVNodeStartup", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      const sEnv = assertOk(singleJson, "6A.1 round-trip lookup", "find");
      await assertTargetRoundTripsToBody(sEnv.result.matches[0], sb, "6A.1 C# round-trip");

      // Text format check
      const textRes = await runC80(["find", "ClusterVNodeStartup", "--lang", "cs"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(textRes.status, 0);
      assertFindTextFormat(textRes.stdout, sEnv.result, sb.ws, "6A.1 C# text");

      // obj/, bin/, external file decoys must all be dropped -> not-found
      for (const decoy of ["GeneratedObjClass", "GeneratedBinClass", "ExternalMetaClass"]) {
        const decRes = await runC80(["find", decoy, "--lang", "cs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
        });
        assertRefusal(decRes, `6A.1 C# decoy ${decoy} must be dropped`, "not-found", "find");
      }
    });

    await t.test("6A.2: C# bare-symbol `body`/`callers`/`refs`, ambiguity refusal, & missing file-path no-fallback", async () => {
      const bareBody = await runC80(["body", "ClusterVNodeStartup", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      const bbEnv = assertOk(bareBody, "6A.2 C# bare body ClusterVNodeStartup", "body");
      assert.strictEqual(canon(bbEnv.result.file), startupAbs);
      assert.strictEqual(bbEnv.result.defLine, lnStartup);

      const bareCallers = await runC80(["callers", "StartNode", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      const bcEnv = assertOk(bareCallers, "6A.2 C# bare callers StartNode", "callers");
      assert.strictEqual(canon(bcEnv.result.file), startupAbs);
      assert.strictEqual(bcEnv.result.line, lnStartNode);
      assert.ok(bcEnv.result.callers.some((c) => c.name.includes("Boot")));

      const qualBody = await runC80(["body", "ClusterVNodeStartup::StartNode", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      const qbEnv = assertOk(qualBody, "6A.2 C# qualified bare body ClusterVNodeStartup::StartNode", "body");
      assert.strictEqual(canon(qbEnv.result.file), startupAbs);
      assert.strictEqual(qbEnv.result.defLine, lnStartNode);

      const bareRefs = await runC80(["refs", "ClusterVNodeStartup", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      const brEnv = assertOk(bareRefs, "6A.2 C# bare refs ClusterVNodeStartup", "refs");
      assert.strictEqual(canon(brEnv.result.file), startupAbs);
      assert.ok(brEnv.result.totalWorkspaceRefs >= 1);

      const amb = await runC80(["body", "DuplicateHandler", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      const ambEnv = assertRefusal(amb, "6A.2 C# ambiguous DuplicateHandler", "ambiguous-symbol", "body");
      assertAmbiguousMessageListsCandidates(
        ambEnv.error.message,
        [
          { relPath: "src/DupA/DuplicateHandler.cs", line: lnDupA, qualifiedName: "DuplicateHandler" },
          { relPath: "src/DupB/DuplicateHandler.cs", line: lnDupB, qualifiedName: "DuplicateHandler" },
        ],
        "6A.2 C# ambiguity",
      );

      const noFb = await runC80(["body", "nope.cs::ClusterVNodeStartup", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assertRefusal(noFb, "6A.2 C# missing file-path no fallback", "not-found", "body");
    });

    await stopAndAssertZeroOrphans(sb, "Suite 6A Fake C#");
  });
});

test("Suite 6B [Real Roslyn C# Live E2E]: batched `c80 find`, BCL/obj filtering, bare-symbol resolution, & ambiguity refusal against real Roslyn", async (t) => {
  if (!HOST_DOTNET || !HOST_ROSLYN) {
    t.skip("real dotnet SDK or Roslyn language server is not installed on this host");
    return;
  }

  await withIsolatedWorkspace("cs-real", async (sb) => {
    if (HOST_ROSLYN.needsEnvPin) {
      sb.envExtra =
        HOST_ROSLYN.kind === "extension-dll"
          ? { C80_ROSLYN_DLL: HOST_ROSLYN.path }
          : { C80_ROSLYN_BIN: HOST_ROSLYN.path };
    }

    const startupCs = [
      "namespace KurrentDemo.Core;",
      "",
      "public sealed class ClusterVNodeStartup",
      "{",
      "    public int StartNode() => 7;",
      "}",
      "",
    ].join("\n");

    const subCs = [
      "namespace KurrentDemo.Transport;",
      "",
      "public sealed class AllSubscription",
      "{",
      "    public int ReadNext() => 42;",
      "}",
      "",
    ].join("\n");

    const apiErrorsCs = [
      "namespace KurrentDemo.Api;",
      "",
      "public static class ApiErrors",
      "{",
      '    public static string TimeoutMessage() => "timeout";',
      "}",
      "",
    ].join("\n");

    const runnerCs = [
      "using KurrentDemo.Core;",
      "using KurrentDemo.Transport;",
      "using KurrentDemo.Api;",
      "",
      "namespace KurrentDemo.App;",
      "",
      "public sealed class NodeAppRunner",
      "{",
      "    public string Run(ClusterVNodeStartup s, AllSubscription sub)",
      "    {",
      "        var total = s.StartNode() + sub.ReadNext();",
      "        return ApiErrors.TimeoutMessage() + total;",
      "    }",
      "}",
      "",
    ].join("\n");

    const dupACs = [
      "namespace KurrentDemo.DupA;",
      "",
      "public sealed class DuplicateCSharpService { }",
      "",
    ].join("\n");

    const dupBCs = [
      "namespace KurrentDemo.DupB;",
      "",
      "public sealed class DuplicateCSharpService { }",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "KurrentDemo.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        `    <TargetFramework>${HOST_DOTNET.tfm}</TargetFramework>`,
        "    <Nullable>enable</Nullable>",
        "    <ImplicitUsings>enable</ImplicitUsings>",
        "  </PropertyGroup>",
        "</Project>",
        "",
      ].join("\n"),
      "src/Core/Startup/ClusterVNodeStartup.cs": startupCs,
      "src/Core/Transport/AllSubscription.cs": subCs,
      "src/Core/Api/ApiErrors.cs": apiErrorsCs,
      "src/Core/App/NodeAppRunner.cs": runnerCs,
      "src/Core/DupA/DuplicateCSharpService.cs": dupACs,
      "src/Core/DupB/DuplicateCSharpService.cs": dupBCs,
    });

    const startupAbs = canon(path.join(sb.ws, "src/Core/Startup/ClusterVNodeStartup.cs"));
    const subAbs = canon(path.join(sb.ws, "src/Core/Transport/AllSubscription.cs"));
    const lnStartup = lineOf(startupCs, /^public sealed class ClusterVNodeStartup\b/);
    const lnDupA = lineOf(dupACs, /^public sealed class DuplicateCSharpService\b/);
    const lnDupB = lineOf(dupBCs, /^public sealed class DuplicateCSharpService\b/);

    // Batched multi-symbol discovery (the exact KurrentDB C# Turn-1 workflow!)
    const batch = await runC80(
      ["find", "ClusterVNodeStartup", "AllSubscription", "ApiErrors", "--lang", "cs", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra },
    );
    const bEnv = assertOk(batch, "6B real Roslyn batched find", "find");
    assert.strictEqual(bEnv.result.batch, true);
    assert.strictEqual(bEnv.result.results.length, 3);
    for (const item of bEnv.result.results) {
      assert.strictEqual(item.ok, true, `6B batch item ${item.query} failed: ${JSON.stringify(item.error)}`);
      assertFindResultValid(item.result, sb.ws, item.query, `6B real C#(${item.query})`, {
        expectedLang: "csharp",
      });
    }
    const startupEntry = bEnv.result.results[0].result.matches[0];
    assert.strictEqual(startupEntry.line, lnStartup);
    await assertTargetRoundTripsToBody(startupEntry, sb, "6B real Roslyn round-trip");

    // BCL type must NOT leak from Roslyn metadata
    const bclRes = await runC80(["find", "StringBuilder", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assertRefusal(bclRes, "6B real Roslyn BCL StringBuilder must be dropped", "not-found", "find");

    // Bare-symbol body & callers
    const bareBody = await runC80(["body", "ClusterVNodeStartup", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    const bbEnv = assertOk(bareBody, "6B real Roslyn bare body ClusterVNodeStartup", "body");
    assert.strictEqual(canon(bbEnv.result.file), startupAbs);

    const bareCallers = await runC80(["callers", "AllSubscription.ReadNext", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    const bcEnv = assertOk(bareCallers, "6B real Roslyn bare callers AllSubscription.ReadNext", "callers");
    assert.strictEqual(canon(bcEnv.result.file), subAbs);
    assert.ok(
      bcEnv.result.callers.some((c) => c.name.includes("Run")),
      `6B: expected Run caller, got ${JSON.stringify(bcEnv.result.callers)}`,
    );

    // Ambiguity refusal
    const amb = await runC80(["body", "DuplicateCSharpService", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    const ambEnv = assertRefusal(amb, "6B real Roslyn ambiguity", "ambiguous-symbol", "body");
    assertAmbiguousMessageListsCandidates(
      ambEnv.error.message,
      [
        {
          relPath: "src/Core/DupA/DuplicateCSharpService.cs",
          line: lnDupA,
          qualifiedName: "DuplicateCSharpService",
        },
        {
          relPath: "src/Core/DupB/DuplicateCSharpService.cs",
          line: lnDupB,
          qualifiedName: "DuplicateCSharpService",
        },
      ],
      "6B real Roslyn ambiguity",
    );

    await stopAndAssertZeroOrphans(sb, "Suite 6B Real C#");
  });
});

// ===========================================================================
// Suite 7: Polyglot Multi-Language Workspace (Rust + TypeScript)
// ===========================================================================

test("Suite 7 [Polyglot Workspace E2E]: auto-detect multi-language merge (`languageId: 'multi'`), `--file` language inference, and `--lang` disambiguation on `find` & bare-symbol `body`", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo is not installed on this host");
    return;
  }

  await withIsolatedWorkspace("poly", async (sb) => {
    const libRs = [
      "pub struct PolyglotWidget {",
      "    pub ticks: u64,",
      "}",
      "",
      "pub fn rust_only_gadget() -> u64 {",
      "    7",
      "}",
      "",
    ].join("\n");

    const widgetTs = [
      "export interface PolyglotWidget {",
      "  ticks: number;",
      "}",
      "",
      "export function tsOnlyGadget(): number {",
      "  return 9;",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[package]",
        'name = "poly_demo"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "src/lib.rs": libRs,
      "src/widget.ts": widgetTs,
    });
    linkTypeScript(sb.ws);

    const rsAbs = canon(path.join(sb.ws, "src/lib.rs"));
    const tsAbs = canon(path.join(sb.ws, "src/widget.ts"));
    const lnRsWidget = lineOf(libRs, /^pub struct PolyglotWidget\b/);
    const lnTsWidget = lineOf(widgetTs, /^export interface PolyglotWidget\b/);

    await t.test("7.1: omitting `--lang` merges matches across detected languages deterministically (`languageId: 'multi'`)", async () => {
      const m1 = await runC80(["find", "PolyglotWidget", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env1 = assertOk(m1, "7.1 polyglot find run 1", "find");
      assertFindResultValid(env1.result, sb.ws, "PolyglotWidget", "7.1 polyglot", {
        expectedLang: "multi",
      });
      const langs = new Set(env1.result.matches.map((e) => e.languageId));
      assert.ok(langs.has("rust"), `7.1: missing rust match in ${JSON.stringify(env1.result.matches)}`);
      assert.ok(langs.has("typescript"), `7.1: missing typescript match in ${JSON.stringify(env1.result.matches)}`);

      // Deterministic ordering on repeat
      const m2 = await runC80(["find", "PolyglotWidget", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env2 = assertOk(m2, "7.1 polyglot find run 2", "find");
      assert.deepStrictEqual(env2.result, env1.result, "7.1: polyglot merged order must be deterministic");

      // Single-language-only symbols resolve cleanly without --lang
      const rsOnly = await runC80(["find", "rust_only_gadget", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const rsOnlyEnv = assertOk(rsOnly, "7.1 rust_only_gadget auto", "find");
      assert.strictEqual(rsOnlyEnv.result.matches.length, 1);
      assert.strictEqual(rsOnlyEnv.result.matches[0].languageId, "rust");

      const tsOnly = await runC80(["find", "tsOnlyGadget", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const tsOnlyEnv = assertOk(tsOnly, "7.1 tsOnlyGadget auto", "find");
      assert.strictEqual(tsOnlyEnv.result.matches.length, 1);
      assert.strictEqual(tsOnlyEnv.result.matches[0].languageId, "typescript");
    });

    await t.test("7.2: `--file <path>` infers single language when `--lang` is omitted", async () => {
      const inferred = await runC80(["find", "PolyglotWidget", "--file", "src/widget.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(inferred, "7.2 --file infers typescript", "find");
      assertFindResultValid(env.result, sb.ws, "PolyglotWidget", "7.2 inferred", {
        expectedLang: "typescript",
      });
      assert.strictEqual(env.result.matches.length, 1);
      assert.strictEqual(canon(env.result.matches[0].file), tsAbs);
    });

    await t.test("7.3: bare-symbol `body` refuses cross-language collision without `--lang`, and resolves unambiguously with `--lang rs` / `--lang ts`", async () => {
      const amb = await runC80(["body", "PolyglotWidget", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const ambEnv = assertRefusal(amb, "7.3 polyglot bare body ambiguous", "ambiguous-symbol", "body");
      assertAmbiguousMessageListsCandidates(
        ambEnv.error.message,
        [
          { relPath: "src/lib.rs", line: lnRsWidget, qualifiedName: "PolyglotWidget" },
          { relPath: "src/widget.ts", line: lnTsWidget, qualifiedName: "PolyglotWidget" },
        ],
        "7.3 polyglot ambiguity",
      );

      const rsRes = await runC80(["body", "PolyglotWidget", "--lang", "rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const rsEnv = assertOk(rsRes, "7.3 polyglot bare body --lang rs", "body");
      assert.strictEqual(canon(rsEnv.result.file), rsAbs);

      const tsRes = await runC80(["body", "PolyglotWidget", "--lang", "ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const tsEnv = assertOk(tsRes, "7.3 polyglot bare body --lang ts", "body");
      assert.strictEqual(canon(tsEnv.result.file), tsAbs);
    });

    await stopAndAssertZeroOrphans(sb, "Suite 7 Polyglot");
  });
});
