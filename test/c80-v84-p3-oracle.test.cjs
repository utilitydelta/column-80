"use strict";

// Blind Oracle contract tests for session-v84 Phase 3:
//   Live Multi-Topology C# Matrix (.sln, .slnx, standalone .csproj),
//   Full Live C# Edge Matrix (partials, generics, overloads, properties,
//   primary constructor records, interface vs concrete callers, expression-bodied
//   members, file-scoped & implicit-internal visibility, enum variants, nested
//   records + ambiguity, BCL field filtering, unrestored NuGet warnings, live
//   disk-sync & .csproj manifest restart),
//   Missing Roslyn Refusal & Old-DLL Capability Fallback,
//   Live Dogfooding on a disposable copy of `dst-learning`,
//   and Packaged `@utilitydelta/c80@0.2.0` Tarball Smoke outside `REPO_ROOT`.
//
// Black-box only. Nothing here imports or inspects src/** internals; it drives
// `node dist/c80.cjs` (and the extracted tarball's `dist/c80.cjs`) plus
// `node scripts/stage-cli-pkg.mjs` strictly as black boxes against REAL Roslyn
// and REAL `dotnet` SDK (gating gracefully with `t.skip(...)` ONLY when real
// Roslyn / `dotnet` / `.NET SDK >= 9.0.200` / `dst-learning` is genuinely
// absent on a host).
//
// Isolation: every daemon suite creates a fresh 0700 C80_RUNTIME_DIR (< 100
// byte socket path), pins C80_IDLE_MS=600000, stops its daemon via
// `c80 stop --root`, verifies zero live c80d / Microsoft.CodeAnalysis.LanguageServer /
// child PIDs via `ps`, verifies zero newly-leaked `/tmp/cs-lsp-log-*` dirs,
// kills any surviving tracked PIDs as a backstop in try/finally and test.after,
// and deletes all temporary directories. Original donor repos are never mutated.
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { fileURLToPath } = require("node:url");

const EXPECTED_VERSION = "0.11.0";
const FRONTIER_PACK_BUDGET = 2000;

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");

const DST_LEARNING_DIR =
  process.env.C80_DOGFOOD_DST_LEARNING ||
  "/home/utilitydelta/work/celeriant/celeriant-db-bots/dotnet/dst-learning";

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

const EXPECTED_TARBALL_FILES = [
  "package/LICENSE",
  "package/README.md",
  "package/SKILL.md",
  "package/dist/c80.cjs",
  "package/dist/c80d.cjs",
  "package/dist/tsWorker.cjs",
  "package/package.json",
];

// ---------------------------------------------------------------------------
// Host toolchain probes (black-box, never silently skipping when present).
// ---------------------------------------------------------------------------

function probeDotnetSdk() {
  const res = spawnSync("dotnet", ["--version"], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (res.error || res.status !== 0) {
    return null;
  }
  const raw = (res.stdout || "").trim().split(/\r?\n/)[0]?.trim() || "";
  const m = raw.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const supportsSlnx =
    major > 9 || (major === 9 && minor > 0) || (major === 9 && minor === 0 && patch >= 200);
  return {
    raw,
    major,
    minor,
    patch,
    tfm: `net${major}.0`,
    supportsSlnx,
  };
}

function hasFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function probeHostRoslyn() {
  if (hasFile(process.env.C80_ROSLYN_BIN)) {
    return { kind: "env-bin", path: process.env.C80_ROSLYN_BIN };
  }
  if (hasFile(process.env.C80_ROSLYN_DLL)) {
    return { kind: "env-dll", path: process.env.C80_ROSLYN_DLL };
  }

  const exeName = process.platform === "win32" ? "roslyn-language-server.exe" : "roslyn-language-server";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (hasFile(candidate)) return { kind: "path", path: candidate };
  }

  const toolDirs = [];
  if (process.env.DOTNET_CLI_HOME) {
    toolDirs.push(path.join(process.env.DOTNET_CLI_HOME, ".dotnet", "tools"));
  }
  toolDirs.push(path.join(os.homedir(), ".dotnet", "tools"));
  for (const dir of toolDirs) {
    const candidate = path.join(dir, exeName);
    if (hasFile(candidate)) return { kind: "dotnet-tool", path: candidate };
  }

  const extParents = [
    ".vscode",
    ".vscode-server",
    ".cursor",
    ".antigravity",
  ].map((d) => path.join(os.homedir(), d, "extensions"));

  const nativeName =
    process.platform === "win32"
      ? "Microsoft.CodeAnalysis.LanguageServer.exe"
      : "Microsoft.CodeAnalysis.LanguageServer";

  for (const parent of extParents) {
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
      if (hasFile(binPath)) return { kind: "extension-bin", path: binPath };
      const dllPath = path.join(roslynDir, "Microsoft.CodeAnalysis.LanguageServer.dll");
      if (hasFile(dllPath)) return { kind: "extension-dll", path: dllPath };
    }
  }

  return null;
}

const HOST_DOTNET = probeDotnetSdk();
const HOST_ROSLYN = probeHostRoslyn();

function requireRealCSharpHost(t, { needSlnx = false } = {}) {
  if (!HOST_DOTNET) {
    t.skip("dotnet SDK is not installed on this host");
    return false;
  }
  if (!HOST_ROSLYN) {
    t.skip("Roslyn language server is not installed on this host");
    return false;
  }
  if (needSlnx && !HOST_DOTNET.supportsSlnx) {
    t.skip(`.slnx requires .NET SDK >= 9.0.200 (host has ${HOST_DOTNET.raw})`);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated temp/runtime dirs, cs-lsp-log-* tracking &
// guaranteed zero-orphan cleanup.
// ---------------------------------------------------------------------------

const activeRuns = new Set();
const trackedPids = new Set();
const tempDirs = [];

function listCsLspLogDirs() {
  const tmp = os.tmpdir();
  try {
    return fs
      .readdirSync(tmp)
      .filter((name) => name.startsWith("cs-lsp-log-"))
      .map((name) => path.join(tmp, name));
  } catch {
    return [];
  }
}

const BASELINE_CS_LSP_LOGS = new Set(listCsLspLogDirs());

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

function writeFile(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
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

function isManagedLspChild(entry, run) {
  if (!entry || !entry.command) return false;
  // Detached .NET SDK persistent MSBuild Server / reusable build nodes
  // (e.g. `MSBuild /nologo /nodemode:8` or `/nodemode:1 /nodeReuse:true`) are
  // host-wide shared SDK background workers that detach to systemd/init.
  if (
    /\bMSBuild(?:\.exe)?\b/.test(entry.command) &&
    /\/nodemode:\d+/i.test(entry.command)
  ) {
    return false;
  }
  return (
    /Microsoft\.CodeAnalysis\.LanguageServer|roslyn-language-server|fake-old-roslyn|tsWorker|pyright|rust-analyzer|gopls|c80d/i.test(
      entry.command
    ) ||
    entry.command.includes(run.runtimeDir) ||
    entry.command.includes(run.repoRoot)
  );
}

function collectManagedDescendantEntries(rootPids, psEntries, run) {
  const byPid = new Map();
  for (const entry of psEntries) {
    byPid.set(entry.pid, entry);
  }
  const allDescendants = collectDescendantPids(rootPids, psEntries);
  const managed = [];
  for (const pid of allDescendants) {
    const entry = byPid.get(pid);
    if (entry && isManagedLspChild(entry, run)) {
      managed.push(entry);
    }
  }
  return managed;
}

function listLiveRoslynPids(run) {
  const psEntries = listPsEntries();
  const managed = collectManagedDescendantEntries(run.daemonPids, psEntries, run);
  const pids = new Set();
  for (const entry of managed) {
    if (
      isLivePsEntry(entry) &&
      /Microsoft\.CodeAnalysis\.LanguageServer|roslyn-language-server|fake-old-roslyn/i.test(
        entry.command
      )
    ) {
      pids.add(entry.pid);
    }
  }
  return pids;
}

function runC80(
  args,
  {
    binPath = C80_BIN,
    cwd = REPO_ROOT,
    runtimeDir,
    envPath = process.env.PATH || "",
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
          ...run.envExtra,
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

  const managedDescendants = collectManagedDescendantEntries(run.daemonPids, psEntries, run);
  for (const entry of managedDescendants) {
    run.childPids.add(entry.pid);
    trackedPids.add(entry.pid);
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
        ...run.envExtra,
      },
      encoding: "utf8",
      timeout: 20000,
    });
  } catch {
    // Fallback SIGKILL runs below.
  }
}

async function waitForTrackedDead(run, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  const check = () => {
    const psEntries = listPsEntries();
    const aliveDaemons = findLivePids(run.daemonPids, psEntries);
    const aliveChildren = findLivePids(run.childPids, psEntries);
    const runtimeLeaks = psEntries.filter(
      (e) => isLivePsEntry(e) && e.command.includes(run.runtimeDir)
    );
    const leakedLogDirs = listCsLspLogDirs().filter((d) => !run.beforeCsLspLogs.has(d));
    return { aliveDaemons, aliveChildren, runtimeLeaks, leakedLogDirs };
  };

  let state = check();
  while (
    Date.now() < deadline &&
    (state.aliveDaemons.length > 0 ||
      state.aliveChildren.length > 0 ||
      state.runtimeLeaks.length > 0 ||
      state.leakedLogDirs.length > 0)
  ) {
    await sleep(150);
    state = check();
  }
  return state;
}

async function assertCleanStopAndZeroOrphans(run, label, { requireDaemon = true } = {}) {
  snapshotDaemonTree(run);
  if (requireDaemon) {
    assert.ok(
      run.daemonPids.size >= 1,
      `${label}: expected at least one live c80d PID before stop (proving daemon was running)`
    );
  }

  const stopRes = await runC80(["stop", "--root", run.repoRoot, "--json"], {
    binPath: run.binPath,
    cwd: run.repoRoot,
    runtimeDir: run.runtimeDir,
    envPath: run.envPath,
    envExtra: run.envExtra,
    timeoutMs: 30000,
  });
  assert.strictEqual(
    stopRes.status,
    0,
    `${label}: c80 stop must exit 0; stdout=${JSON.stringify(stopRes.stdout)} stderr=${JSON.stringify(stopRes.stderr)}`
  );
  assertValidEnvelope(stopRes, `${label} stop`, "stop");
  assert.strictEqual(stopRes.json.ok, true, `${label}: stop envelope.ok must be true`);

  const state = await waitForTrackedDead(run, 8000);
  assert.deepStrictEqual(
    state.aliveDaemons,
    [],
    `${label}: live c80d PID(s) survived after c80 stop: ${JSON.stringify(state.aliveDaemons)}`
  );
  assert.deepStrictEqual(
    state.aliveChildren,
    [],
    `${label}: live child Roslyn/LSP PID(s) survived after c80 stop: ${JSON.stringify(state.aliveChildren)}`
  );
  assert.deepStrictEqual(
    state.runtimeLeaks,
    [],
    `${label}: process(es) referencing C80_RUNTIME_DIR survived after c80 stop: ${JSON.stringify(state.runtimeLeaks)}`
  );
  assert.deepStrictEqual(
    state.leakedLogDirs,
    [],
    `${label}: /tmp/cs-lsp-log-* directory(ies) leaked after c80 stop: ${JSON.stringify(state.leakedLogDirs)}`
  );
}

async function cleanupRun(run) {
  if (!activeRuns.has(run)) return;
  activeRuns.delete(run);

  try {
    snapshotDaemonTree(run);
    stopDaemonSync(run);
    const state = await waitForTrackedDead(run, 3000);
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
    for (const logDir of listCsLspLogDirs()) {
      if (!run.beforeCsLspLogs.has(logDir)) {
        try {
          fs.rmSync(logDir, { recursive: true, force: true });
        } catch {
          // Best-effort log dir cleanup.
        }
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
  { binPath = C80_BIN, envPath = process.env.PATH || "", envExtra = {} } = {}
) {
  assert.ok(fs.existsSync(binPath), `built CLI missing at ${binPath} (run npm run build:cli)`);
  const canonicalRepo = fs.realpathSync(repoRoot);
  const runtimeDir = mkRuntimeDir("c80-");
  const beforeCsLspLogs = new Set(listCsLspLogDirs());

  const run = {
    binPath,
    envPath,
    envExtra,
    repoRoot: canonicalRepo,
    runtimeDir,
    beforeCsLspLogs,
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
  for (const logDir of listCsLspLogDirs()) {
    if (!BASELINE_CS_LSP_LOGS.has(logDir)) {
      try {
        fs.rmSync(logDir, { recursive: true, force: true });
      } catch {
        // Best-effort log dir cleanup.
      }
    }
  }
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

function toPath(value) {
  if (typeof value !== "string") return "";
  if (value.startsWith("file:")) {
    try {
      return fileURLToPath(value);
    } catch {
      return value;
    }
  }
  return value;
}

function resolveInRepo(repoRoot, filePath) {
  const raw = toPath(filePath);
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
}

function canonPath(value, repoRoot) {
  const abs = resolveInRepo(repoRoot, value);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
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

function assertNoUnrestoredWarning(env, label) {
  for (const w of env.meta.warnings || []) {
    assert.doesNotMatch(
      String(w),
      /unrestored|project\.assets\.json/i,
      `${label}: zero-NuGet or restored workspace must not emit unrestored warning: ${JSON.stringify(env.meta.warnings)}`
    );
  }
}

function assertRefusal(res, label, expectedCommand, expectedCode) {
  assert.strictEqual(
    res.status,
    2,
    `${label}: refusal must exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assertValidEnvelope(res, label, expectedCommand);
  assert.strictEqual(res.json.ok, false, `${label}: envelope.ok must be false`);
  assert.ok(res.json.error && typeof res.json.error === "object", `${label}: envelope.error must exist`);
  assert.strictEqual(
    res.json.error.code,
    expectedCode,
    `${label}: error.code must be "${expectedCode}", got ${JSON.stringify(res.json.error)}`
  );
  assert.strictEqual(typeof res.json.error.message, "string", `${label}: error.message must be string`);
  assert.ok(res.json.error.message.trim().length > 0, `${label}: error.message must be non-empty`);
}

function assertAmbiguousCandidates(env, label) {
  const candidates = env.error?.details?.candidates;
  assert.ok(
    Array.isArray(candidates) && candidates.length >= 2,
    `${label}: expected error.details.candidates array with >=2 entries, got ${JSON.stringify(env.error)}`
  );
  for (const c of candidates) {
    assert.strictEqual(typeof c.file, "string", `${label}: candidate.file must be string: ${JSON.stringify(c)}`);
    assert.ok(
      Number.isInteger(c.line) && c.line >= 1,
      `${label}: candidate.line must be >=1 integer: ${JSON.stringify(c)}`
    );
    assert.ok(
      Number.isInteger(c.character) && c.character >= 0,
      `${label}: candidate.character must be >=0 integer: ${JSON.stringify(c)}`
    );
  }
  return candidates;
}

function assertShapeEnvelopeBase(r, label, expectedLang = "csharp") {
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
      assert.strictEqual(
        sym.exported,
        true,
        `${label}: --exported returned non-exported top-level symbol ${sym.name}`
      );
    }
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

function assertCallerEntriesValid(callers, repoRoot, label, { allowEmpty = false } = {}) {
  assert.ok(Array.isArray(callers), `${label}: callers must be an array`);
  if (!allowEmpty) {
    assert.ok(callers.length >= 1, `${label}: callers must be non-empty array`);
  }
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

function assertCSharpCallersResult(r, repoRoot, label, { expectCallers = true, expectUsages = false } = {}) {
  assert.ok(r && typeof r === "object", `${label}: result must be an object`);
  assert.strictEqual(r.languageId, "csharp", `${label}: languageId must be "csharp"`);
  assert.strictEqual(
    r.provenZero,
    false,
    `${label}: C# callers must NEVER claim provenZero: true; got ${JSON.stringify(r)}`
  );
  assert.ok(
    Number.isInteger(r.blastCount) && r.blastCount >= 0,
    `${label}: blastCount must be non-negative int`
  );
  assertCallerEntriesValid(r.callers, repoRoot, label, { allowEmpty: !expectCallers });
  if (r.callers.length === 0) {
    assert.strictEqual(
      typeof r.unverifiedReason,
      "string",
      `${label}: 0-caller C# result must carry non-empty unverifiedReason; got ${JSON.stringify(r)}`
    );
    assert.ok(
      r.unverifiedReason.trim().length > 0,
      `${label}: 0-caller C# result unverifiedReason must be non-empty`
    );
  }
  if (!expectUsages) {
    assert.strictEqual(r.usages, undefined, `${label}: usages must be omitted when --usages is not passed`);
  } else {
    assert.ok(Array.isArray(r.usages), `${label}: usages must be an array when --usages is passed`);
    for (const u of r.usages) {
      const absFile = resolveInRepo(repoRoot, u.file);
      assert.ok(fs.existsSync(absFile), `${label}: usage file must exist: ${absFile}`);
      assert.ok(
        isInsideCanonicalRoot(absFile, repoRoot),
        `${label}: usage entry must stay strictly inside workspace root ${repoRoot}: ${absFile}`
      );
    }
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

  assertBodyResultValid(r.body, expectedFileAbs, expectedLang, `${label}.body`, {
    expectTruncated: false,
  });

  assert.ok(r.budget && typeof r.budget === "object", `${label}: budget must be an object`);
  assert.strictEqual(
    r.budget.limitTokens,
    expectedLimitTokens,
    `${label}: budget.limitTokens must be ${JSON.stringify(expectedLimitTokens)}, got ${JSON.stringify(r.budget.limitTokens)}`
  );
  assert.ok(
    Number.isInteger(r.budget.usedTokens) && r.budget.usedTokens > 0,
    `${label}: budget.usedTokens must be positive int, got ${JSON.stringify(r.budget.usedTokens)}`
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
    assert.ok(
      VALID_PACK_DROPPED_SECTIONS.has(item.section),
      `${label}: budget.dropped[${i}].section invalid: ${JSON.stringify(item.section)}`
    );
    assert.ok(
      VALID_PACK_DROPPED_CAUSES.has(item.cause),
      `${label}: budget.dropped[${i}].cause invalid: ${JSON.stringify(item.cause)}`
    );
  }

  assert.ok(Array.isArray(r.shapes), `${label}: shapes must be an array`);
  for (let i = 0; i < r.shapes.length; i += 1) {
    assertShapeEnvelopeBase(r.shapes[i], `${label}.shapes[${i}]`, expectedLang);
  }

  assertReachEntriesValid(r.reach, expectedRepoRoot, label);

  assert.ok(r.callers && typeof r.callers === "object", `${label}: callers must be an object`);
  assert.strictEqual(
    r.callers.provenZero,
    false,
    `${label}: C# pack callers.provenZero must always be false`
  );
  assert.ok(Array.isArray(r.callers.entries), `${label}: callers.entries must be an array`);
  if (!expectUsages) {
    assert.strictEqual(r.callers.usages, undefined, `${label}: callers.usages omitted by default`);
  }
}

function makeSdkCsproj(tfm, { projectRefs = [], packageRefs = [] } = {}) {
  const refBlock =
    projectRefs.length > 0
      ? [
          "  <ItemGroup>",
          ...projectRefs.map((p) => `    <ProjectReference Include="${p}" />`),
          "  </ItemGroup>",
        ].join("\n")
      : "";
  const pkgBlock =
    packageRefs.length > 0
      ? [
          "  <ItemGroup>",
          ...packageRefs.map(
            (pkg) => `    <PackageReference Include="${pkg.name}" Version="${pkg.version}" />`
          ),
          "  </ItemGroup>",
        ].join("\n")
      : "";
  return [
    '<Project Sdk="Microsoft.NET.Sdk">',
    "  <PropertyGroup>",
    `    <TargetFramework>${tfm}</TargetFramework>`,
    "    <Nullable>enable</Nullable>",
    "    <ImplicitUsings>enable</ImplicitUsings>",
    "  </PropertyGroup>",
    refBlock,
    pkgBlock,
    "</Project>",
    "",
  ]
    .filter(Boolean)
    .join("\n");
}

function makeClassicSln(projects) {
  const csTypeGuid = "{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}";
  const projBlocks = projects.map(
    (p) =>
      `Project("${csTypeGuid}") = "${p.name}", "${p.relWinPath}", "${p.guid}"\r\nEndProject`
  );
  const cfgLines = [];
  for (const p of projects) {
    cfgLines.push(`\t\t${p.guid}.Debug|Any CPU.ActiveCfg = Debug|Any CPU`);
    cfgLines.push(`\t\t${p.guid}.Debug|Any CPU.Build.0 = Debug|Any CPU`);
    cfgLines.push(`\t\t${p.guid}.Release|Any CPU.ActiveCfg = Release|Any CPU`);
    cfgLines.push(`\t\t${p.guid}.Release|Any CPU.Build.0 = Release|Any CPU`);
  }
  return [
    "Microsoft Visual Studio Solution File, Format Version 12.00",
    "# Visual Studio Version 17",
    ...projBlocks,
    "Global",
    "\tGlobalSection(SolutionConfigurationPlatforms) = preSolution",
    "\t\tDebug|Any CPU = Debug|Any CPU",
    "\t\tRelease|Any CPU = Release|Any CPU",
    "\tEndGlobalSection",
    "\tGlobalSection(ProjectConfigurationPlatforms) = postSolution",
    ...cfgLines,
    "\tEndGlobalSection",
    "EndGlobal",
    "",
  ].join("\r\n");
}

function makeSlnx(relPaths) {
  return [
    "<Solution>",
    ...relPaths.map((p) => `  <Project Path="${p}" />`),
    "</Solution>",
    "",
  ].join("\n");
}

// ===========================================================================
// 1. Multi-Topology Live Matrix (Real Roslyn + Real dotnet)
// ===========================================================================

test("topology A [classic multi-project .sln]: warm, status, cross-project shape/callers/outline/body/pack/verify, clean stop", async (t) => {
  if (!requireRealCSharpHost(t)) return;

  const ws = mkTempDir("c80-v84-sln-");
  const tfm = HOST_DOTNET.tfm;

  writeFile(
    path.join(ws, "ClassicDemo.sln"),
    makeClassicSln([
      {
        name: "Core",
        relWinPath: "Core\\Core.csproj",
        guid: "{11111111-1111-1111-1111-111111111111}",
      },
      {
        name: "App",
        relWinPath: "App\\App.csproj",
        guid: "{22222222-2222-2222-2222-222222222222}",
      },
    ])
  );
  writeFile(path.join(ws, "Core", "Core.csproj"), makeSdkCsproj(tfm));
  writeFile(
    path.join(ws, "App", "App.csproj"),
    makeSdkCsproj(tfm, { projectRefs: ["..\\Core\\Core.csproj"] })
  );

  const coreServiceAbs = path.join(ws, "Core", "CoreService.cs");
  writeFile(
    coreServiceAbs,
    [
      "namespace Demo.Core;",
      "",
      "public sealed record Token(string Id, int Weight);",
      "",
      "public sealed class Calculator",
      "{",
      "    /// <summary>Scale a token weight by two.</summary>",
      "    public int Compute(Token token) => token.Weight * 2;",
      "}",
      "",
      "public sealed class CoreConsumer",
      "{",
      "    public int LocalCall(Calculator calc, Token token) => calc.Compute(token);",
      "}",
      "",
    ].join("\n")
  );

  const appRunnerAbs = path.join(ws, "App", "Runner.cs");
  writeFile(
    appRunnerAbs,
    [
      "using Demo.Core;",
      "",
      "namespace Demo.App;",
      "",
      "public sealed class Runner",
      "{",
      "    public int Execute(Calculator calc, Token token)",
      "    {",
      "        return calc.Compute(token);",
      "    }",
      "}",
      "",
    ].join("\n")
  );

  await withRepoDaemon(ws, async (run) => {
    await t.test("warm --lang csharp and status report csharp extractor rooted at .sln workspace", async () => {
      const warmRes = await runC80(["warm", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      snapshotDaemonTree(run);
      assert.strictEqual(warmRes.status, 0, `${warmRes.stdout}\n${warmRes.stderr}`);
      assertValidEnvelope(warmRes, "classic .sln warm", "warm");
      assert.strictEqual(warmRes.json.ok, true);
      assert.ok(
        Array.isArray(warmRes.json.result.warming) &&
          warmRes.json.result.warming.some(
            (e) => e.languageId === "csharp" && canonPath(e.projectRoot, ws) === ws
          ),
        `warm result.warming must include csharp at ${ws}; got ${JSON.stringify(warmRes.json.result)}`
      );

      const statusRes = await runC80(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(statusRes.status, 0, `${statusRes.stdout}\n${statusRes.stderr}`);
      assertValidEnvelope(statusRes, "classic .sln status", "status");
      assert.strictEqual(statusRes.json.result.running, true);
      assert.ok(
        Array.isArray(statusRes.json.result.extractors) &&
          statusRes.json.result.extractors.some(
            (e) => e.languageId === "csharp" && canonPath(e.projectRoot, ws) === ws
          ),
        `status extractors must list csharp at ${ws}; got ${JSON.stringify(statusRes.json.result)}`
      );
    });

    await t.test("cross-project shape resolves Core Token from .sln workspace (JSON + text header)", async () => {
      const res = await runC80(
        ["shape", "Token", "--lang", "csharp", "--wait-ready", "60000", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertValidEnvelope(res, "classic .sln shape Token", "shape");
      assert.strictEqual(res.json.ok, true);
      assertNoUnrestoredWarning(res.json, "classic .sln shape Token");

      const r = res.json.result;
      assertShapeEnvelopeBase(r, "classic .sln Token", "csharp");
      assert.strictEqual(canonPath(r.definedIn, ws), coreServiceAbs);
      assert.strictEqual(
        r.definedLine,
        findUniqueLine(coreServiceAbs, /^public sealed record Token\b/)
      );
      assert.strictEqual(r.importLine, "using Demo.Core;");
      assert.match(r.block, /\bWeight\b/);

      const textRes = await runC80(["shape", "Token", "--lang", "csharp"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(textRes.status, 0, textRes.stderr);
      const firstLine = textRes.stdout.trim().split(/\r?\n/)[0];
      assert.strictEqual(
        firstLine,
        `${r.typeName} (csharp) in Core/CoreService.cs:${r.definedLine}`,
        `shape text header must render workspace-relative "\${typeName} (csharp) in Core/CoreService.cs:\${definedLine}"; got ${JSON.stringify(firstLine)}`
      );
    });

    await t.test("cross-project callers from App into Core returns both App/Runner.cs and Core/CoreService.cs", async () => {
      const res = await runC80(
        ["callers", "Core/CoreService.cs::Calculator.Compute", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertValidEnvelope(res, "classic .sln callers Compute", "callers");
      assert.strictEqual(res.json.ok, true);
      assertNoUnrestoredWarning(res.json, "classic .sln callers Compute");

      const r = res.json.result;
      assertCSharpCallersResult(r, ws, "classic .sln Compute", { expectCallers: true });
      assert.ok(r.blastCount >= 2, `expected >= 2 callers (App + Core), got ${r.blastCount}`);

      const callerFiles = new Set(r.callers.map((c) => canonPath(c.file, ws)));
      assert.ok(
        callerFiles.has(appRunnerAbs),
        `cross-project callers must include App/Runner.cs; got ${JSON.stringify(r.callers)}`
      );
      assert.ok(
        callerFiles.has(coreServiceAbs),
        `callers must include Core/CoreService.cs; got ${JSON.stringify(r.callers)}`
      );
    });

    await t.test("outline, body, pack, and clean verify --remediate succeed across projects", async () => {
      const outRes = await runC80(["outline", "App/Runner.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outRes.status, 0, `${outRes.stdout}\n${outRes.stderr}`);
      assertOutlineResultValid(outRes.json.result, appRunnerAbs, "csharp", "classic .sln outline Runner");

      const bodyRes = await runC80(["body", "App/Runner.cs::Runner.Execute", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
      assertBodyResultValid(bodyRes.json.result, appRunnerAbs, "csharp", "classic .sln body Runner.Execute");

      const packRes = await runC80(["pack", "App/Runner.cs::Runner.Execute", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(packRes.status, 0, `${packRes.stdout}\n${packRes.stderr}`);
      assertPackResultValid(packRes.json.result, appRunnerAbs, "csharp", ws, "classic .sln pack Execute");
      const packShapes = collectResolvedShapeNames(packRes.json.result.shapes);
      assert.ok(
        packShapes.has("Token") || packShapes.has("Calculator"),
        `pack must resolve cross-project Core types; got ${JSON.stringify([...packShapes])}`
      );

      const verifyRes = await runC80(["verify", "App/Runner.cs", "--remediate", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(verifyRes.status, 0, `${verifyRes.stdout}\n${verifyRes.stderr}`);
      assertValidEnvelope(verifyRes, "classic .sln verify clean", "verify");
      assert.strictEqual(verifyRes.json.result.verdict, "clean");
      assert.strictEqual(verifyRes.json.result.languageId, "csharp");
    });

    await t.test("status reports ready and stop reaps daemon + Roslyn + cs-lsp-log-* cleanly", async () => {
      const statusRes = await runC80(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(statusRes.status, 0, statusRes.stderr);
      const csExt = statusRes.json.result.extractors.find((e) => e.languageId === "csharp");
      assert.ok(csExt && csExt.state === "ready", `expected csharp ready; got ${JSON.stringify(csExt)}`);
      await assertCleanStopAndZeroOrphans(run, "classic .sln");
    });
  });
});

test("topology B [modern .slnx]: solution/open, cross-project callers/shape/outline/body/pack, verify --remediate, clean stop", async (t) => {
  if (!requireRealCSharpHost(t, { needSlnx: true })) return;

  const ws = mkTempDir("c80-v84-slnx-");
  const tfm = HOST_DOTNET.tfm;

  writeFile(
    path.join(ws, "ModernDemo.slnx"),
    makeSlnx(["Core/Core.csproj", "App/App.csproj"])
  );
  writeFile(path.join(ws, "Core", "Core.csproj"), makeSdkCsproj(tfm));
  writeFile(
    path.join(ws, "App", "App.csproj"),
    makeSdkCsproj(tfm, { projectRefs: ["../Core/Core.csproj"] })
  );

  const catalogAbs = path.join(ws, "Core", "Catalog.cs");
  writeFile(
    catalogAbs,
    [
      "namespace Modern.Core;",
      "",
      "public sealed record Product(string Sku, int PriceCents);",
      "",
      "public sealed class Pricer",
      "{",
      "    /// <summary>Apply markup to product price.</summary>",
      "    public int PriceWithTax(Product item) => item.PriceCents + 10;",
      "}",
      "",
    ].join("\n")
  );

  const checkoutAbs = path.join(ws, "App", "Checkout.cs");
  const cleanCheckoutSrc = [
    "using Modern.Core;",
    "",
    "namespace Modern.App;",
    "",
    "public sealed class Checkout",
    "{",
    "    public int Total(Pricer pricer, Product item)",
    "    {",
    "        return pricer.PriceWithTax(item);",
    "    }",
    "}",
    "",
  ].join("\n");
  writeFile(checkoutAbs, cleanCheckoutSrc);

  await withRepoDaemon(ws, async (run) => {
    await t.test("warm + cross-project callers, shape, outline, body, pack on .slnx", async () => {
      const warmRes = await runC80(["warm", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      snapshotDaemonTree(run);
      assert.strictEqual(warmRes.status, 0, `${warmRes.stdout}\n${warmRes.stderr}`);

      const shapeRes = await runC80(
        ["shape", "Product", "--lang", "csharp", "--wait-ready", "60000", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(shapeRes.status, 0, `${shapeRes.stdout}\n${shapeRes.stderr}`);
      assertNoUnrestoredWarning(shapeRes.json, ".slnx shape Product");
      assertShapeEnvelopeBase(shapeRes.json.result, ".slnx Product", "csharp");
      assert.strictEqual(canonPath(shapeRes.json.result.definedIn, ws), catalogAbs);
      assert.strictEqual(shapeRes.json.result.importLine, "using Modern.Core;");

      const outlineRes = await runC80(["outline", "Core/Catalog.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
      assertOutlineResultValid(outlineRes.json.result, catalogAbs, "csharp", ".slnx outline Catalog");
      const flat = flattenOutlineSymbols(outlineRes.json.result.symbols);
      const priceSym = flat.find((s) => s.qualifiedName === "Pricer.PriceWithTax");
      assert.ok(priceSym, `expected Pricer.PriceWithTax in outline; got ${JSON.stringify(flat.map((s) => s.qualifiedName))}`);
      assert.ok(
        !priceSym.signature.includes("=>") && !priceSym.signature.includes("PriceCents"),
        `outline signature must strip expression body past =>; got ${JSON.stringify(priceSym.signature)}`
      );
      assert.strictEqual(priceSym.doc, "Apply markup to product price.");

      const bodyRes = await runC80(["body", "Core/Catalog.cs::Pricer.PriceWithTax", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
      assertBodyResultValid(bodyRes.json.result, catalogAbs, "csharp", ".slnx body PriceWithTax");
      assert.match(bodyRes.json.result.body, /Apply markup to product price/);

      const callersRes = await runC80(
        ["callers", "Core/Catalog.cs::Pricer.PriceWithTax", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
      assertCSharpCallersResult(callersRes.json.result, ws, ".slnx PriceWithTax", {
        expectCallers: true,
      });
      assert.ok(
        callersRes.json.result.callers.some((c) => canonPath(c.file, ws) === checkoutAbs),
        `expected cross-project caller in App/Checkout.cs; got ${JSON.stringify(callersRes.json.result.callers)}`
      );

      const packRes = await runC80(["pack", "App/Checkout.cs::Checkout.Total", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(packRes.status, 0, `${packRes.stdout}\n${packRes.stderr}`);
      assertPackResultValid(packRes.json.result, checkoutAbs, "csharp", ws, ".slnx pack Checkout.Total");
      const packShapes = collectResolvedShapeNames(packRes.json.result.shapes);
      assert.ok(
        packShapes.has("Pricer") && packShapes.has("Product"),
        `pack must resolve Pricer and Product; got ${JSON.stringify([...packShapes])}`
      );
    });

    await t.test("verify --remediate returns clean then Roslyn remediation on CS1061", async () => {
      const cleanRes = await runC80(["verify", "App/Checkout.cs", "--remediate", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(cleanRes.status, 0, `${cleanRes.stdout}\n${cleanRes.stderr}`);
      assert.strictEqual(cleanRes.json.result.verdict, "clean");

      writeFile(
        checkoutAbs,
        cleanCheckoutSrc.replace("pricer.PriceWithTax(item)", "pricer.HallucinatedTax(item)")
      );

      const brokenRes = await runC80(["verify", "App/Checkout.cs", "--remediate", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      snapshotDaemonTree(run);
      assert.strictEqual(brokenRes.status, 1, `${brokenRes.stdout}\n${brokenRes.stderr}`);
      assertValidEnvelope(brokenRes, ".slnx verify broken", "verify");
      assert.strictEqual(brokenRes.json.ok, true);
      const r = brokenRes.json.result;
      assert.strictEqual(r.verdict, "errors");
      assert.strictEqual(r.languageId, "csharp");
      assert.ok(
        r.diagnostics.some((d) => d.inTargetFile === true && d.code === "CS1061"),
        `expected CS1061 diagnostic in target file; got ${JSON.stringify(r.diagnostics)}`
      );
      assert.ok(
        Array.isArray(r.remediation) && r.remediation.length >= 1,
        `expected non-empty remediation on CS1061; got ${JSON.stringify(r)}`
      );
      assert.ok(
        r.remediation.some(
          (item) => canonPath(item.file, ws) === checkoutAbs && item.payload.includes("PriceWithTax")
        ),
        `expected Roslyn remediation naming real member PriceWithTax; got ${JSON.stringify(r.remediation)}`
      );
    });

    await t.test("clean stop & zero orphans on .slnx", async () => {
      await assertCleanStopAndZeroOrphans(run, "modern .slnx");
    });
  });
});

test("topology C [standalone .csproj, no .sln/.slnx]: project/open mode across shape, outline, body, callers, pack, verify --remediate, clean stop", async (t) => {
  if (!requireRealCSharpHost(t)) return;

  const ws = mkTempDir("c80-v84-solo-");
  const tfm = HOST_DOTNET.tfm;

  writeFile(path.join(ws, "Solo.csproj"), makeSdkCsproj(tfm));
  const soloCsAbs = path.join(ws, "Solo.cs");
  const cleanSoloSrc = [
    "namespace SoloApp;",
    "",
    "public sealed record Metric(string Name, long Value);",
    "",
    "public sealed class Tracker",
    "{",
    "    public long Record(Metric m) => m.Value + 1;",
    "",
    "    public long Run(Metric m)",
    "    {",
    "        return Record(m);",
    "    }",
    "}",
    "",
  ].join("\n");
  writeFile(soloCsAbs, cleanSoloSrc);

  await withRepoDaemon(ws, async (run) => {
    await t.test("project/open supports shape, outline, body, callers, pack", async () => {
      const shapeRes = await runC80(
        ["shape", "Metric", "--lang", "csharp", "--wait-ready", "60000", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(shapeRes.status, 0, `${shapeRes.stdout}\n${shapeRes.stderr}`);
      assertNoUnrestoredWarning(shapeRes.json, "standalone .csproj shape");
      assertShapeEnvelopeBase(shapeRes.json.result, "standalone Metric", "csharp");
      assert.strictEqual(canonPath(shapeRes.json.result.definedIn, ws), soloCsAbs);
      assert.strictEqual(shapeRes.json.result.importLine, "using SoloApp;");

      // Passing --file pointing to the defining file itself omits redundant self-import.
      const selfFileShape = await runC80(
        ["shape", "Metric", "--file", "Solo.cs", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(selfFileShape.status, 0, `${selfFileShape.stdout}\n${selfFileShape.stderr}`);
      assert.strictEqual(canonPath(selfFileShape.json.result.definedIn, ws), soloCsAbs);
      assert.strictEqual(selfFileShape.json.result.importLine, undefined);

      const outlineRes = await runC80(["outline", "Solo.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
      assertOutlineResultValid(outlineRes.json.result, soloCsAbs, "csharp", "standalone outline");
      const qnames = new Set(flattenOutlineSymbols(outlineRes.json.result.symbols).map((s) => s.qualifiedName));
      assert.ok(qnames.has("Metric") && qnames.has("Tracker.Record") && qnames.has("Tracker.Run"));

      const bodyRes = await runC80(["body", "Solo.cs::Tracker.Record", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
      assertBodyResultValid(bodyRes.json.result, soloCsAbs, "csharp", "standalone body Record");

      const callersRes = await runC80(["callers", "Solo.cs::Tracker.Record", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
      assertCSharpCallersResult(callersRes.json.result, ws, "standalone callers Record", {
        expectCallers: true,
      });
      assert.ok(
        callersRes.json.result.callers.some((c) => c.name.includes("Run")),
        `expected Tracker.Run caller; got ${JSON.stringify(callersRes.json.result.callers)}`
      );

      const packRes = await runC80(["pack", "Solo.cs::Tracker.Run", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(packRes.status, 0, `${packRes.stdout}\n${packRes.stderr}`);
      assertPackResultValid(packRes.json.result, soloCsAbs, "csharp", ws, "standalone pack Run");
      assert.ok(collectResolvedShapeNames(packRes.json.result.shapes).has("Metric"));
    });

    await t.test("standalone .csproj verify --remediate catches CS1061 with Roslyn surface", async () => {
      writeFile(soloCsAbs, cleanSoloSrc.replace("m.Value + 1", "m.MissingMetricProp + 1"));
      const res = await runC80(["verify", "Solo.cs", "--remediate", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      snapshotDaemonTree(run);
      assert.strictEqual(res.status, 1, `${res.stdout}\n${res.stderr}`);
      assertValidEnvelope(res, "standalone verify broken", "verify");
      const r = res.json.result;
      assert.strictEqual(r.verdict, "errors");
      assert.ok(r.diagnostics.some((d) => d.inTargetFile === true && d.code === "CS1061"));
      assert.ok(
        Array.isArray(r.remediation) &&
          r.remediation.some(
            (item) => canonPath(item.file, ws) === soloCsAbs && item.payload.includes("Value")
          ),
        `expected remediation listing Metric.Value; got ${JSON.stringify(r.remediation)}`
      );
    });

    await t.test("clean stop & zero orphans on standalone .csproj", async () => {
      await assertCleanStopAndZeroOrphans(run, "standalone .csproj");
    });
  });
});

// ===========================================================================
// 2. Full Live C# Edge Matrix (Real Roslyn)
// ===========================================================================

test("edge matrix [real Roslyn]: partials, generics, overloads, properties, primary ctor record, interface vs concrete, expression-bodied, file/internal visibility, enum variants, nested records, BCL filtering", async (t) => {
  if (!requireRealCSharpHost(t)) return;

  const ws = mkTempDir("c80-v84-edges-");
  const tfm = HOST_DOTNET.tfm;

  writeFile(
    path.join(ws, "EdgeMatrix.sln"),
    makeClassicSln([
      {
        name: "Core",
        relWinPath: "Core\\Core.csproj",
        guid: "{33333333-3333-3333-3333-333333333333}",
      },
      {
        name: "App",
        relWinPath: "App\\App.csproj",
        guid: "{44444444-4444-4444-4444-444444444444}",
      },
    ])
  );
  writeFile(path.join(ws, "Core", "Core.csproj"), makeSdkCsproj(tfm));
  writeFile(
    path.join(ws, "App", "App.csproj"),
    makeSdkCsproj(tfm, { projectRefs: ["..\\Core\\Core.csproj"] })
  );

  // Interface + partial MemStore (PartA + PartB) + overloads + property + expression-bodied + 0-caller
  const iStoreAbs = path.join(ws, "Core", "IStore.cs");
  writeFile(
    iStoreAbs,
    [
      "namespace Edge.Core;",
      "",
      "public interface IStore",
      "{",
      "    string Get(int id);",
      "}",
      "",
    ].join("\n")
  );

  const partAAbs = path.join(ws, "Core", "MemStore.PartA.cs");
  writeFile(
    partAAbs,
    [
      "using System;",
      "using System.Collections.Generic;",
      "",
      "namespace Edge.Core;",
      "",
      "public partial class MemStore : IStore",
      "{",
      "    private readonly Dictionary<int, string> _items = new();",
      "",
      "    public int Count => _items.Count;",
      "",
      "    public string Get(int id) => _items.TryGetValue(id, out var v) ? v : string.Empty;",
      "",
      "    /// <summary>Process an integer key.</summary>",
      '    [Obsolete("keep-attribute-on-no-doc")]',
      "    public int Process(int code)",
      "    {",
      "        return code + 10;",
      "    }",
      "",
      "    /// <summary>Process a string payload.</summary>",
      "    public int Process(string text)",
      "    {",
      "        return text.Length;",
      "    }",
      "",
      "    public void NeverCalled()",
      "    {",
      "    }",
      "}",
      "",
    ].join("\n")
  );

  const partBAbs = path.join(ws, "Core", "MemStore.PartB.cs");
  writeFile(
    partBAbs,
    [
      "namespace Edge.Core;",
      "",
      "public partial class MemStore",
      "{",
      '    public string Summarize(Item item) => $"Item:{item.Id}:{item.Name}:SECRET_BODY_TOKEN";',
      "}",
      "",
    ].join("\n")
  );

  // Generic Box<T>.Map<U>
  const genericsAbs = path.join(ws, "Core", "Generics.cs");
  writeFile(
    genericsAbs,
    [
      "using System;",
      "",
      "namespace Edge.Core;",
      "",
      "public sealed class Box<T>",
      "{",
      "    public readonly T Value;",
      "",
      "    public Box(T value) => Value = value;",
      "",
      "    public U Map<U>(Func<T, U> fn, T value)",
      "    {",
      "        return fn(value);",
      "    }",
      "}",
      "",
    ].join("\n")
  );

  // Primary constructor record + enum + nested records (CoreCompletion.Written vs Completion.Written)
  const recordsAbs = path.join(ws, "Core", "Records.cs");
  writeFile(
    recordsAbs,
    [
      "namespace Edge.Core;",
      "",
      "public record Item(int Id, string Name);",
      "",
      "public enum CoreRefusal",
      "{",
      "    Stopped,",
      "    UnknownId,",
      "    WrongCompletion,",
      "}",
      "",
      "public abstract record CoreCompletion",
      "{",
      "    private CoreCompletion() { }",
      "    public sealed record Written(long Id) : CoreCompletion;",
      "    public sealed record Failed(long Id) : CoreCompletion;",
      "}",
      "",
    ].join("\n")
  );

  const nestedCollisionAbs = path.join(ws, "Core", "SimCompletion.cs");
  writeFile(
    nestedCollisionAbs,
    [
      "namespace Edge.Sim;",
      "",
      "public abstract record Completion",
      "{",
      "    private Completion() { }",
      "    public sealed record Written(long Id) : Completion;",
      "}",
      "",
    ].join("\n")
  );

  // file-scoped & implicit-internal visibility
  const visibilityAbs = path.join(ws, "Core", "Visibility.cs");
  writeFile(
    visibilityAbs,
    [
      "namespace Edge.Core;",
      "",
      "public sealed class PublicApi",
      "{",
      "    public int Exposed() => 1;",
      "    internal int InternalOnly() => 2;",
      "    private int PrivateOnly() => 3;",
      "}",
      "",
      "file sealed class SecretHelper",
      "{",
      "    public int Hidden() => 7;",
      "}",
      "",
      "sealed class ImplicitInternalHelper",
      "{",
      "    public int Hidden() => 8;",
      "}",
      "",
    ].join("\n")
  );

  // BCL field filtering
  const bclHostAbs = path.join(ws, "Core", "BclHost.cs");
  writeFile(
    bclHostAbs,
    [
      "using System;",
      "using System.Collections.Concurrent;",
      "using System.Collections.Immutable;",
      "using System.Diagnostics;",
      "",
      "namespace Edge.Core;",
      "",
      "public sealed record WorkspaceTag(string Key, int Generation);",
      "",
      "public sealed class BclHost",
      "{",
      "    public readonly WorkspaceTag Tag;",
      "    public readonly Random Rng = new(1);",
      "    public readonly ImmutableArray<int> Numbers = ImmutableArray<int>.Empty;",
      "    public readonly ReadOnlyMemory<byte> Slice = ReadOnlyMemory<byte>.Empty;",
      "    public readonly Stopwatch Clock = new();",
      "    public readonly ConcurrentDictionary<string, int> Cache = new();",
      "    public readonly IDisposable? Handle;",
      "",
      "    public BclHost(WorkspaceTag tag, IDisposable? handle = null)",
      "    {",
      "        Tag = tag;",
      "        Handle = handle;",
      "    }",
      "}",
      "",
    ].join("\n")
  );

  // Cross-project callers in App/EdgeCallers.cs
  const callersAbs = path.join(ws, "App", "EdgeCallers.cs");
  writeFile(
    callersAbs,
    [
      "using Edge.Core;",
      "",
      "namespace Edge.App;",
      "",
      "public sealed class EdgeCaller",
      "{",
      "    public int CallBoxMap(Box<int> box) => box.Map(x => x + 1, box.Value);",
      "",
      "    public int CallProcessInt(MemStore store) => store.Process(42);",
      "",
      '    public int CallProcessString(MemStore store) => store.Process("hello");',
      "",
      "    public int ReadCount(MemStore store) => store.Count;",
      "",
      '    public Item BuildItem() => new Item(1, "alpha");',
      "",
      "    public string ViaInterface(IStore store) => store.Get(1);",
      "",
      "    public string ViaConcrete(MemStore store) => store.Get(2);",
      "",
      "    public string CallSummarize(MemStore store, Item item) => store.Summarize(item);",
      "}",
      "",
    ].join("\n")
  );

  await withRepoDaemon(ws, async (run) => {
    await t.test("partial class MemStore across 2 files resolves cleanly with zero false ambiguous-symbol and honors --file", async () => {
      const res = await runC80(
        ["shape", "MemStore", "--lang", "csharp", "--wait-ready", "60000", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertValidEnvelope(res, "shape partial MemStore", "shape");
      assert.strictEqual(res.json.ok, true);
      assertNoUnrestoredWarning(res.json, "shape partial MemStore");
      assertShapeEnvelopeBase(res.json.result, "partial MemStore", "csharp");
      assert.strictEqual(
        canonPath(res.json.result.definedIn, ws),
        partAAbs,
        "deterministic primary cursor for partial class must pick canonical first file (MemStore.PartA.cs)"
      );
      assert.strictEqual(res.json.result.importLine, "using Edge.Core;");

      const overrideRes = await runC80(
        ["shape", "MemStore", "--file", "Core/MemStore.PartB.cs", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(overrideRes.status, 0, `${overrideRes.stdout}\n${overrideRes.stderr}`);
      assert.strictEqual(
        canonPath(overrideRes.json.result.definedIn, ws),
        partBAbs,
        "--file override must select MemStore.PartB.cs"
      );
    });

    await t.test("generic Box<T>.Map<U> resolves cleanly across shape, outline, body, and callers", async () => {
      const shapeRes = await runC80(["shape", "Box", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(shapeRes.status, 0, `${shapeRes.stdout}\n${shapeRes.stderr}`);
      assertShapeEnvelopeBase(shapeRes.json.result, "generic Box", "csharp");
      assert.strictEqual(canonPath(shapeRes.json.result.definedIn, ws), genericsAbs);
      assert.match(shapeRes.json.result.block, /\bBox\b/);

      const outlineRes = await runC80(["outline", "Core/Generics.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
      const flat = flattenOutlineSymbols(outlineRes.json.result.symbols);
      assert.ok(
        flat.some((s) => s.qualifiedName === "Box.Map"),
        `outline must emit Box.Map; got ${JSON.stringify(flat.map((s) => s.qualifiedName))}`
      );

      const bodyRes = await runC80(["body", "Core/Generics.cs::Box.Map", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
      assertBodyResultValid(bodyRes.json.result, genericsAbs, "csharp", "body Box.Map");
      assert.match(bodyRes.json.result.body, /public U Map<U>/);

      const callersRes = await runC80(["callers", "Core/Generics.cs::Box.Map", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
      assertCSharpCallersResult(callersRes.json.result, ws, "callers Box.Map", {
        expectCallers: true,
      });
      assert.ok(
        callersRes.json.result.callers.some(
          (c) => canonPath(c.file, ws) === callersAbs && c.name.includes("CallBoxMap")
        ),
        `expected CallBoxMap caller in App/EdgeCallers.cs; got ${JSON.stringify(callersRes.json.result.callers)}`
      );
    });

    await t.test("method overloads MemStore.Process(int)/(string) round-trip outline -> body/callers and bare Process refuses with signature labels", async () => {
      const outlineRes = await runC80(["outline", "Core/MemStore.PartA.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
      const flat = flattenOutlineSymbols(outlineRes.json.result.symbols);
      const processSyms = flat.filter((s) => s.name === "Process");
      assert.strictEqual(
        processSyms.length,
        2,
        `expected 2 overloaded Process symbols; got ${JSON.stringify(processSyms)}`
      );
      const intSym = processSyms.find((s) => s.qualifiedName.includes("int"));
      const strSym = processSyms.find((s) => s.qualifiedName.includes("string"));
      assert.ok(
        intSym && strSym && intSym.qualifiedName !== strSym.qualifiedName,
        `overloads must emit distinct parameter-disambiguated qualifiedNames; got ${JSON.stringify(processSyms.map((s) => s.qualifiedName))}`
      );

      // Round-trip both outline qualifiedNames into body + verify --no-doc keeps [Obsolete]
      const bodyInt = await runC80(
        ["body", `Core/MemStore.PartA.cs::${intSym.qualifiedName}`, "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(bodyInt.status, 0, `${bodyInt.stdout}\n${bodyInt.stderr}`);
      assertBodyResultValid(bodyInt.json.result, partAAbs, "csharp", "body Process(int)");
      assert.match(bodyInt.json.result.body, /code \+ 10/);
      assert.match(bodyInt.json.result.body, /Process an integer key/);
      assert.match(bodyInt.json.result.body, /\[Obsolete\("keep-attribute-on-no-doc"\)\]/);

      const bodyIntNoDoc = await runC80(
        ["body", `Core/MemStore.PartA.cs::${intSym.qualifiedName}`, "--no-doc", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(bodyIntNoDoc.status, 0, `${bodyIntNoDoc.stdout}\n${bodyIntNoDoc.stderr}`);
      assert.doesNotMatch(
        bodyIntNoDoc.json.result.body,
        /Process an integer key/,
        "--no-doc must strip /// XML doc comment"
      );
      assert.match(
        bodyIntNoDoc.json.result.body,
        /\[Obsolete\("keep-attribute-on-no-doc"\)\]/,
        "--no-doc must preserve [Attribute(...)] lines"
      );

      const bodyStr = await runC80(
        ["body", `Core/MemStore.PartA.cs::${strSym.qualifiedName}`, "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(bodyStr.status, 0, `${bodyStr.stdout}\n${bodyStr.stderr}`);
      assertBodyResultValid(bodyStr.json.result, partAAbs, "csharp", "body Process(string)");
      assert.match(bodyStr.json.result.body, /text\.Length/);

      // Round-trip both outline qualifiedNames into callers
      const callersInt = await runC80(
        ["callers", `Core/MemStore.PartA.cs::${intSym.qualifiedName}`, "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(callersInt.status, 0, `${callersInt.stdout}\n${callersInt.stderr}`);
      assertCSharpCallersResult(callersInt.json.result, ws, "callers Process(int)", {
        expectCallers: true,
      });
      assert.ok(
        callersInt.json.result.callers.some((c) => c.name.includes("CallProcessInt")),
        `Process(int) callers must include CallProcessInt; got ${JSON.stringify(callersInt.json.result.callers)}`
      );

      const callersStr = await runC80(
        ["callers", `Core/MemStore.PartA.cs::${strSym.qualifiedName}`, "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(callersStr.status, 0, `${callersStr.stdout}\n${callersStr.stderr}`);
      assertCSharpCallersResult(callersStr.json.result, ws, "callers Process(string)", {
        expectCallers: true,
      });
      assert.ok(
        callersStr.json.result.callers.some((c) => c.name.includes("CallProcessString")),
        `Process(string) callers must include CallProcessString; got ${JSON.stringify(callersStr.json.result.callers)}`
      );

      // Bare MemStore.Process refuses exit 2 ambiguous-symbol with signature labels (JSON + text)
      for (const verb of ["body", "callers"]) {
        const ambigJson = await runC80(
          [verb, "Core/MemStore.PartA.cs::MemStore.Process", "--json"],
          { cwd: ws, runtimeDir: run.runtimeDir }
        );
        assertRefusal(ambigJson, `${verb} bare Process JSON`, verb, "ambiguous-symbol");
        const cands = assertAmbiguousCandidates(ambigJson.json, `${verb} bare Process`);
        assert.ok(
          cands.every((c) => typeof c.label === "string" && c.label.trim().length > 0),
          `${verb} ambiguous candidates must carry non-empty signature label; got ${JSON.stringify(cands)}`
        );
        const labelsText = cands.map((c) => c.label).join(" ");
        assert.match(labelsText, /\bint\b/, `${verb} candidate labels must include int overload`);
        assert.match(labelsText, /\bstring\b/, `${verb} candidate labels must include string overload`);

        const ambigText = await runC80([verb, "Core/MemStore.PartA.cs::MemStore.Process"], {
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(ambigText.status, 2, `${verb} bare Process text must exit 2`);
        const combined = `${ambigText.stdout}\n${ambigText.stderr}`;
        assert.match(
          combined,
          /MemStore\.PartA\.cs:\d+\s+(?:\[[^\]]+\]\s+)?\([^)]*Process[^)]*\)/,
          `${verb} text refusal must render file:line (label); got:\n${combined}`
        );
      }
    });

    await t.test("property MemStore.Count (kind=7): outline strips =>, body extracts, callers returns ReadCount", async () => {
      const outlineRes = await runC80(["outline", "Core/MemStore.PartA.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
      const flat = flattenOutlineSymbols(outlineRes.json.result.symbols);
      const countSym = flat.find((s) => s.qualifiedName === "MemStore.Count");
      assert.ok(countSym, `outline must emit MemStore.Count; got ${JSON.stringify(flat.map((s) => s.qualifiedName))}`);
      assert.ok(
        !countSym.signature.includes("=>") && !countSym.signature.includes("_items"),
        `property outline signature must strip expression body past =>; got ${JSON.stringify(countSym.signature)}`
      );

      const bodyRes = await runC80(["body", "Core/MemStore.PartA.cs::MemStore.Count", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
      assertBodyResultValid(bodyRes.json.result, partAAbs, "csharp", "body MemStore.Count");
      assert.match(bodyRes.json.result.body, /public int Count => _items\.Count;/);

      const callersRes = await runC80(["callers", "Core/MemStore.PartA.cs::MemStore.Count", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
      assertCSharpCallersResult(callersRes.json.result, ws, "callers MemStore.Count", {
        expectCallers: true,
      });
      assert.ok(
        callersRes.json.result.callers.some(
          (c) => canonPath(c.file, ws) === callersAbs && c.name.includes("ReadCount")
        ),
        `property MemStore.Count callers must include ReadCount; got ${JSON.stringify(callersRes.json.result.callers)}`
      );
    });

    await t.test("primary constructor record Item returns provenZero: false with unverifiedReason on callers", async () => {
      const res = await runC80(["callers", "Core/Records.cs::Item", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertValidEnvelope(res, "callers primary ctor record Item", "callers");
      assert.strictEqual(res.json.ok, true);
      const r = res.json.result;
      assertCSharpCallersResult(r, ws, "callers Item", { expectCallers: false });
      assert.strictEqual(r.provenZero, false);
      if (r.callers.length === 0) {
        assert.match(
          r.unverifiedReason,
          /language server could not place a call-hierarchy item at target cursor/i,
          `primary constructor record with 0 callers must report prepareCallHierarchy empty reason; got ${JSON.stringify(r)}`
        );
      }
    });

    await t.test("interface vs concrete callers (IStore.Get vs MemStore.Get) and 0-caller NeverCalled never claim provenZero: true", async () => {
      const ifaceRes = await runC80(["callers", "Core/IStore.cs::IStore.Get", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(ifaceRes.status, 0, `${ifaceRes.stdout}\n${ifaceRes.stderr}`);
      assertCSharpCallersResult(ifaceRes.json.result, ws, "callers IStore.Get", {
        expectCallers: true,
      });
      assert.ok(
        ifaceRes.json.result.callers.some((c) => c.name.includes("ViaInterface")),
        `IStore.Get callers must include ViaInterface; got ${JSON.stringify(ifaceRes.json.result.callers)}`
      );

      const concreteRes = await runC80(["callers", "Core/MemStore.PartA.cs::MemStore.Get", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(concreteRes.status, 0, `${concreteRes.stdout}\n${concreteRes.stderr}`);
      assertCSharpCallersResult(concreteRes.json.result, ws, "callers MemStore.Get", {
        expectCallers: true,
      });
      assert.ok(
        concreteRes.json.result.callers.some((c) => c.name.includes("ViaConcrete")),
        `MemStore.Get callers must include ViaConcrete; got ${JSON.stringify(concreteRes.json.result.callers)}`
      );

      const zeroRes = await runC80(
        ["callers", "Core/MemStore.PartA.cs::MemStore.NeverCalled", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(zeroRes.status, 0, `${zeroRes.stdout}\n${zeroRes.stderr}`);
      assertCSharpCallersResult(zeroRes.json.result, ws, "callers NeverCalled", {
        expectCallers: false,
      });
      assert.strictEqual(zeroRes.json.result.callers.length, 0);
      assert.strictEqual(zeroRes.json.result.provenZero, false);
      assert.match(
        zeroRes.json.result.unverifiedReason,
        /roslyn-unverified-warm/i,
        `warm 0-caller target must explain roslyn-unverified-warm; got ${JSON.stringify(zeroRes.json.result)}`
      );
    });

    await t.test("expression-bodied member Summarize never leaks body past => into outline or pack", async () => {
      const outlineRes = await runC80(["outline", "Core/MemStore.PartB.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
      const flat = flattenOutlineSymbols(outlineRes.json.result.symbols);
      const sumSym = flat.find((s) => s.qualifiedName === "MemStore.Summarize");
      assert.ok(sumSym, `expected MemStore.Summarize in outline; got ${JSON.stringify(flat.map((s) => s.qualifiedName))}`);
      assert.ok(
        !sumSym.signature.includes("=>") && !sumSym.signature.includes("SECRET_BODY_TOKEN"),
        `outline must strip expression body; got ${JSON.stringify(sumSym.signature)}`
      );

      const packRes = await runC80(["pack", "App/EdgeCallers.cs::EdgeCaller.CallSummarize", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(packRes.status, 0, `${packRes.stdout}\n${packRes.stderr}`);
      assertPackResultValid(packRes.json.result, callersAbs, "csharp", ws, "pack CallSummarize");
      const sumReach = packRes.json.result.reach.find((e) => e.name.includes("Summarize"));
      assert.ok(
        sumReach,
        `pack reach must include direct callee Summarize; got ${JSON.stringify(packRes.json.result.reach)}`
      );
      assert.ok(
        !sumReach.signature.includes("=>") && !sumReach.signature.includes("SECRET_BODY_TOKEN"),
        `pack reach signature must strip expression body past =>; got ${JSON.stringify(sumReach.signature)}`
      );
    });

    await t.test("file-scoped and implicit-internal top-level types have exported: false and are excluded by outline --exported", async () => {
      const fullRes = await runC80(["outline", "Core/Visibility.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(fullRes.status, 0, `${fullRes.stdout}\n${fullRes.stderr}`);
      assertOutlineResultValid(fullRes.json.result, visibilityAbs, "csharp", "outline Visibility full");
      const fullFlat = flattenOutlineSymbols(fullRes.json.result.symbols);
      const byQ = new Map(fullFlat.map((s) => [s.qualifiedName, s]));
      assert.strictEqual(byQ.get("PublicApi")?.exported, true);
      assert.strictEqual(byQ.get("PublicApi.Exposed")?.exported, true);
      assert.strictEqual(byQ.get("PublicApi.InternalOnly")?.exported, false);
      assert.strictEqual(byQ.get("PublicApi.PrivateOnly")?.exported, false);
      assert.strictEqual(
        byQ.get("SecretHelper")?.exported,
        false,
        `file-scoped SecretHelper must have exported: false; got ${JSON.stringify(byQ.get("SecretHelper"))}`
      );
      assert.strictEqual(
        byQ.get("ImplicitInternalHelper")?.exported,
        false,
        `implicit-internal top-level type must have exported: false; got ${JSON.stringify(byQ.get("ImplicitInternalHelper"))}`
      );

      const expRes = await runC80(["outline", "Core/Visibility.cs", "--exported", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(expRes.status, 0, `${expRes.stdout}\n${expRes.stderr}`);
      assertOutlineResultValid(expRes.json.result, visibilityAbs, "csharp", "outline Visibility --exported", {
        expectExportedOnly: true,
      });
      const expNames = new Set(flattenOutlineSymbols(expRes.json.result.symbols).map((s) => s.qualifiedName));
      assert.ok(expNames.has("PublicApi") && expNames.has("PublicApi.Exposed"));
      assert.ok(!expNames.has("SecretHelper"), "--exported must exclude file-scoped SecretHelper");
      assert.ok(!expNames.has("ImplicitInternalHelper"), "--exported must exclude implicit-internal type");
      assert.ok(!expNames.has("PublicApi.InternalOnly"), "--exported must exclude internal method");
      assert.ok(!expNames.has("PublicApi.PrivateOnly"), "--exported must exclude private method");
    });

    await t.test("enum CoreRefusal renders all variants in def and block", async () => {
      const res = await runC80(["shape", "CoreRefusal", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertShapeEnvelopeBase(res.json.result, "shape CoreRefusal", "csharp");
      const r = res.json.result;
      for (const variant of ["Stopped", "UnknownId", "WrongCompletion"]) {
        assert.ok(
          r.defs[0].def.includes(variant),
          `enum def must include variant ${variant}; got:\n${r.defs[0].def}`
        );
        assert.ok(
          r.block.includes(variant),
          `enum block must include variant ${variant}; got:\n${r.block}`
        );
      }
    });

    await t.test("nested records CoreCompletion.Written, outer CoreCompletion subtypes, Written collision with container-qualified labels, --file disambiguation", async () => {
      const nestedRes = await runC80(["shape", "CoreCompletion.Written", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(nestedRes.status, 0, `${nestedRes.stdout}\n${nestedRes.stderr}`);
      assertShapeEnvelopeBase(nestedRes.json.result, "shape CoreCompletion.Written", "csharp");
      assert.strictEqual(canonPath(nestedRes.json.result.definedIn, ws), recordsAbs);
      assert.match(nestedRes.json.result.block, /\bWritten\b/);
      assert.match(nestedRes.json.result.block, /\bId\b/);

      const outerRes = await runC80(["shape", "CoreCompletion", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outerRes.status, 0, `${outerRes.stdout}\n${outerRes.stderr}`);
      assertShapeEnvelopeBase(outerRes.json.result, "shape CoreCompletion", "csharp");
      assert.ok(
        outerRes.json.result.block.includes("Written") && outerRes.json.result.block.includes("Failed"),
        `outer CoreCompletion shape must include nested subtypes Written & Failed:\n${outerRes.json.result.block}`
      );

      const ambigRes = await runC80(["shape", "Written", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assertRefusal(ambigRes, "shape bare Written collision", "shape", "ambiguous-symbol");
      const cands = assertAmbiguousCandidates(ambigRes.json, "shape Written collision");
      const labels = cands.map((c) => c.label);
      assert.ok(
        labels.some((l) => typeof l === "string" && l.includes("CoreCompletion.Written")),
        `candidates must include container-qualified CoreCompletion.Written; got ${JSON.stringify(cands)}`
      );
      assert.ok(
        labels.some((l) => typeof l === "string" && l.includes("Completion.Written") && !l.includes("CoreCompletion")),
        `candidates must include container-qualified Completion.Written; got ${JSON.stringify(cands)}`
      );

      const disambigRes = await runC80(
        ["shape", "Written", "--file", "Core/SimCompletion.cs", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(disambigRes.status, 0, `${disambigRes.stdout}\n${disambigRes.stderr}`);
      assert.strictEqual(canonPath(disambigRes.json.result.definedIn, ws), nestedCollisionAbs);
    });

    await t.test("BCL field filtering expands WorkspaceTag without polluting dropped or droppedBy with BCL types", async () => {
      const res = await runC80(["shape", "BclHost", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertShapeEnvelopeBase(res.json.result, "shape BclHost", "csharp");
      const r = res.json.result;
      assert.ok(
        r.defs.some((d) => d.name === "WorkspaceTag") || r.block.includes("Generation"),
        `BclHost shape must still expand workspace field type WorkspaceTag; got defs=${JSON.stringify(r.defs.map((d) => d.name))}`
      );
      const bclTypes = [
        "Random",
        "ImmutableArray",
        "ReadOnlyMemory",
        "Stopwatch",
        "ConcurrentDictionary",
        "IDisposable",
      ];
      const droppedJoined = [...r.dropped, ...(r.droppedBy || []).map((x) => JSON.stringify(x))].join(" ");
      for (const bcl of bclTypes) {
        assert.doesNotMatch(
          droppedJoined,
          new RegExp(`\\b${bcl}\\b`),
          `BCL type ${bcl} must NOT pollute dropped/droppedBy; dropped=${JSON.stringify(r.dropped)} droppedBy=${JSON.stringify(r.droppedBy)}`
        );
      }
    });

    await t.test("clean stop & zero orphans on edge matrix", async () => {
      await assertCleanStopAndZeroOrphans(run, "edge-matrix");
    });
  });
});

test("edge matrix [unrestored NuGet .csproj]: surfaces meta.warnings and roslyn-unrestored-project on 0-caller query", async (t) => {
  if (!requireRealCSharpHost(t)) return;

  const ws = mkTempDir("c80-v84-unrestored-");
  const emptyNugetCache = mkTempDir("c80-v84-empty-nuget-");
  const tfm = HOST_DOTNET.tfm;

  // Block implicit background NuGet restore from the host's global package cache
  // or network so Unrestored.csproj stays genuinely unrestored throughout the test.
  writeFile(
    path.join(ws, "NuGet.Config"),
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      "<configuration>",
      "  <packageSources>",
      "    <clear />",
      "  </packageSources>",
      "</configuration>",
      "",
    ].join("\n")
  );
  writeFile(
    path.join(ws, "Unrestored.csproj"),
    makeSdkCsproj(tfm, {
      packageRefs: [{ name: "Newtonsoft.Json", version: "13.0.3" }],
    })
  );
  // Deliberately NEVER run `dotnet restore` and assert obj/project.assets.json does not exist.
  assert.ok(!fs.existsSync(path.join(ws, "obj", "project.assets.json")));

  const csAbs = path.join(ws, "Unrestored.cs");
  writeFile(
    csAbs,
    [
      "namespace UnrestoredDemo;",
      "",
      "public sealed class PendingService",
      "{",
      "    public int IsolatedMethod() => 7;",
      "}",
      "",
    ].join("\n")
  );

  await withRepoDaemon(
    ws,
    async (run) => {
      const shapeRes = await runC80(
        ["shape", "PendingService", "--file", "Unrestored.cs", "--wait-ready", "60000", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir, envExtra: run.envExtra }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(shapeRes.status, 0, `${shapeRes.stdout}\n${shapeRes.stderr}`);
      assertValidEnvelope(shapeRes, "unrestored shape", "shape");
      const assetsPath = path.join(ws, "obj", "project.assets.json");
      const assetsAfterShape = fs.existsSync(assetsPath);
      assert.ok(
        shapeRes.json.meta.warnings.some((w) => /unrestored|project\.assets\.json|Unrestored\.csproj/i.test(w)),
        `expected unrestored NuGet warning in meta.warnings; got ${JSON.stringify(shapeRes.json.meta.warnings)} (obj/project.assets.json created during Roslyn open=${assetsAfterShape})`
      );

      const callersRes = await runC80(
        ["callers", "Unrestored.cs::PendingService.IsolatedMethod", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir, envExtra: run.envExtra }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
      assertValidEnvelope(callersRes, "unrestored callers", "callers");
      assert.ok(
        callersRes.json.meta.warnings.some((w) => /unrestored|project\.assets\.json|Unrestored\.csproj/i.test(w)),
        `callers must also surface unrestored warning in meta.warnings; got ${JSON.stringify(callersRes.json.meta.warnings)}`
      );
      const r = callersRes.json.result;
      assertCSharpCallersResult(r, ws, "unrestored callers", { expectCallers: false });
      assert.strictEqual(r.callers.length, 0);
      assert.strictEqual(r.provenZero, false);
      assert.match(
        r.unverifiedReason,
        /roslyn-unrestored-project/i,
        `0-caller result on unrestored project must report roslyn-unrestored-project; got ${JSON.stringify(r)}`
      );
      assert.match(
        r.unverifiedReason,
        /Unrestored\.csproj/,
        `roslyn-unrestored-project unverifiedReason must name Unrestored.csproj; got ${JSON.stringify(r.unverifiedReason)}`
      );

      await assertCleanStopAndZeroOrphans(run, "unrestored-nuget");
    },
    { envExtra: { NUGET_PACKAGES: emptyNugetCache } }
  );
});

test("edge matrix [live edit sync without restarting c80d]: didChange on open .cs, watched edit on unopened .cs + new .cs, and .csproj manifest restart", async (t) => {
  if (!requireRealCSharpHost(t)) return;

  const ws = mkTempDir("c80-v84-livesync-");
  const tfm = HOST_DOTNET.tfm;

  const csprojAbs = path.join(ws, "LiveSync.csproj");
  writeFile(csprojAbs, makeSdkCsproj(tfm));

  const modelAbs = path.join(ws, "LiveModel.cs");
  writeFile(
    modelAbs,
    [
      "namespace LiveSyncDemo;",
      "",
      "public sealed class LiveModel",
      "{",
      "    public int InitialMethod() => 1;",
      "}",
      "",
    ].join("\n")
  );

  const siblingAbs = path.join(ws, "Sibling.cs");
  writeFile(
    siblingAbs,
    [
      "namespace LiveSyncDemo;",
      "",
      "public sealed class Sibling",
      "{",
      "    public readonly int OriginalField;",
      "    public Sibling(int v) => OriginalField = v;",
      "}",
      "",
    ].join("\n")
  );

  await withRepoDaemon(ws, async (run) => {
    // Open LiveModel.cs (do NOT touch Sibling.cs yet!)
    const bodyBefore = await runC80(
      ["body", "LiveModel.cs::LiveModel.InitialMethod", "--wait-ready", "60000", "--json"],
      { cwd: ws, runtimeDir: run.runtimeDir }
    );
    snapshotDaemonTree(run);
    assert.strictEqual(bodyBefore.status, 0, `${bodyBefore.stdout}\n${bodyBefore.stderr}`);
    assert.match(bodyBefore.json.result.body, /=> 1;/);

    const status0 = await runC80(["status", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: run.runtimeDir,
    });
    assert.strictEqual(status0.status, 0, status0.stderr);
    const daemonPid = status0.json.result.pid;
    assert.ok(Number.isInteger(daemonPid));
    const csExt0 = status0.json.result.extractors.find((e) => e.languageId === "csharp");
    assert.ok(csExt0, `expected csharp extractor in status; got ${JSON.stringify(status0.json.result)}`);
    const invalidationsBefore = csExt0.invalidations;

    // (a) Edit already-opened LiveModel.cs -> next body/outline/shape sees edit immediately
    await t.test("(a) didChange on already-opened .cs is visible immediately to body, outline, and shape", async () => {
      writeFile(
        modelAbs,
        [
          "namespace LiveSyncDemo;",
          "",
          "public sealed class LiveModel",
          "{",
          "    public int InitialMethod() => 999;",
          "    public string AddedAfterEdit() => \"fresh\";",
          "}",
          "",
        ].join("\n")
      );
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(modelAbs, future, future);

      const bodyAfter = await runC80(["body", "LiveModel.cs::LiveModel.InitialMethod", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(bodyAfter.status, 0, `${bodyAfter.stdout}\n${bodyAfter.stderr}`);
      assert.match(bodyAfter.json.result.body, /=> 999;/);

      const outlineAfter = await runC80(["outline", "LiveModel.cs", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(outlineAfter.status, 0, `${outlineAfter.stdout}\n${outlineAfter.stderr}`);
      const qnames = new Set(flattenOutlineSymbols(outlineAfter.json.result.symbols).map((s) => s.qualifiedName));
      assert.ok(
        qnames.has("LiveModel.AddedAfterEdit"),
        `outline must see AddedAfterEdit immediately; got ${JSON.stringify([...qnames])}`
      );

      const shapeAfter = await runC80(["shape", "LiveModel", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(shapeAfter.status, 0, `${shapeAfter.stdout}\n${shapeAfter.stderr}`);
      assert.match(shapeAfter.json.result.block, /\bAddedAfterEdit\b/);

      const statusMid = await runC80(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(statusMid.json.result.pid, daemonPid, "c80d must NOT have restarted");
    });

    // (b) Edit unopened Sibling.cs AND create brand-new BrandNewType.cs
    await t.test("(b) watched-file edit on unopened .cs and newly created .cs are visible immediately to shape", async () => {
      writeFile(
        siblingAbs,
        [
          "namespace LiveSyncDemo;",
          "",
          "public sealed class Sibling",
          "{",
          "    public readonly int OriginalField;",
          "    public readonly string WatchedAddedField;",
          "    public Sibling(int v, string s) => (OriginalField, WatchedAddedField) = (v, s);",
          "}",
          "",
        ].join("\n")
      );
      const future = new Date(Date.now() + 4000);
      fs.utimesSync(siblingAbs, future, future);

      const newTypeAbs = path.join(ws, "BrandNewType.cs");
      writeFile(
        newTypeAbs,
        [
          "namespace LiveSyncDemo;",
          "",
          "public sealed record BrandNewType(string Label, int Code);",
          "",
        ].join("\n")
      );

      const siblingShape = await runC80(["shape", "Sibling", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(siblingShape.status, 0, `${siblingShape.stdout}\n${siblingShape.stderr}`);
      assert.match(
        siblingShape.json.result.block,
        /\bWatchedAddedField\b/,
        `shape Sibling must see watched edit on previously unopened file:\n${siblingShape.json.result.block}`
      );

      const newShape = await runC80(["shape", "BrandNewType", "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(newShape.status, 0, `${newShape.stdout}\n${newShape.stderr}`);
      assert.strictEqual(canonPath(newShape.json.result.definedIn, ws), newTypeAbs);
      assert.match(newShape.json.result.block, /\bLabel\b/);
      assert.match(newShape.json.result.block, /\bCode\b/);

      const statusMid = await runC80(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(statusMid.json.result.pid, daemonPid, "c80d must NOT have restarted");
    });

    // (c) .csproj manifest edit bumps invalidations and restarts Roslyn cleanly
    await t.test("(c) .csproj manifest edit bumps invalidations in c80 status and restarts Roslyn cleanly", async () => {
      snapshotDaemonTree(run);
      const preRoslynPids = listLiveRoslynPids(run);
      assert.ok(
        preRoslynPids.size >= 1,
        `expected at least one live Roslyn PID before manifest edit; daemonPids=${JSON.stringify([...run.daemonPids])}`
      );

      const updatedCsproj = makeSdkCsproj(tfm).replace(
        "</PropertyGroup>",
        "    <DefineConstants>LIVE_SYNC_MANIFEST_BUMP</DefineConstants>\n  </PropertyGroup>"
      );
      writeFile(csprojAbs, updatedCsproj);
      const future = new Date(Date.now() + 6000);
      fs.utimesSync(csprojAbs, future, future);

      const afterRes = await runC80(
        ["shape", "LiveModel", "--lang", "csharp", "--wait-ready", "60000", "--json"],
        { cwd: ws, runtimeDir: run.runtimeDir }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(afterRes.status, 0, `${afterRes.stdout}\n${afterRes.stderr}`);
      assert.match(afterRes.json.result.block, /\bAddedAfterEdit\b/);

      const statusAfter = await runC80(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(statusAfter.status, 0, statusAfter.stderr);
      assert.strictEqual(statusAfter.json.result.pid, daemonPid, "c80d itself stays alive across Roslyn restart");
      const csExtAfter = statusAfter.json.result.extractors.find((e) => e.languageId === "csharp");
      assert.ok(csExtAfter, "csharp extractor must remain tracked after manifest restart");
      assert.strictEqual(csExtAfter.state, "ready", `expected ready after restart; got ${JSON.stringify(csExtAfter)}`);
      assert.ok(
        csExtAfter.invalidations > invalidationsBefore,
        `expected invalidations to bump (> ${invalidationsBefore}), got ${csExtAfter.invalidations}`
      );

      // Verify old Roslyn PID(s) were cleanly reaped and a fresh Roslyn PID is serving.
      const deadline = Date.now() + 5000;
      let stillAlive = findLivePids(preRoslynPids, listPsEntries());
      while (Date.now() < deadline && stillAlive.length > 0) {
        await sleep(100);
        stillAlive = findLivePids(preRoslynPids, listPsEntries());
      }
      assert.deepStrictEqual(
        stillAlive,
        [],
        `old Roslyn PID(s) must be reaped after manifest-triggered restart: ${JSON.stringify(stillAlive)}`
      );
      const postRoslynPids = listLiveRoslynPids(run);
      assert.ok(
        postRoslynPids.size >= 1 && [...postRoslynPids].every((pid) => !preRoslynPids.has(pid)),
        `expected fresh Roslyn PID after restart; pre=${JSON.stringify([...preRoslynPids])} post=${JSON.stringify([...postRoslynPids])}`
      );
    });

    await t.test("clean stop & zero orphans on live-sync workspace", async () => {
      await assertCleanStopAndZeroOrphans(run, "live-sync");
    });
  });
});

// ===========================================================================
// 3. Missing Roslyn Refusal & Old-DLL Capability Fallback
// ===========================================================================

test("refusal [missing Roslyn]: C80_ROSLYN_BIN and C80_ROSLYN_DLL pointing at nonexistent paths exit 2 with toolchain-missing", async () => {
  const ws = mkTempDir("c80-v84-missing-roslyn-");
  writeFile(path.join(ws, "App.csproj"), makeSdkCsproj("net10.0"));
  writeFile(
    path.join(ws, "Foo.cs"),
    ["namespace MissingDemo;", "public sealed class Foo { public int Bar() => 1; }", ""].join("\n")
  );

  for (const envCase of [
    { key: "C80_ROSLYN_BIN", value: path.join(ws, "nonexistent-roslyn-bin") },
    { key: "C80_ROSLYN_DLL", value: path.join(ws, "nonexistent-roslyn.dll") },
  ]) {
    await withRepoDaemon(
      ws,
      async (run) => {
        const res = await runC80(["shape", "Foo", "--file", "Foo.cs", "--json"], {
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: run.envExtra,
          timeoutMs: 30000,
        });
        snapshotDaemonTree(run);
        assertRefusal(res, `missing ${envCase.key}`, "shape", "toolchain-missing");
        assert.match(
          res.json.error.message,
          /dotnet tool install --global roslyn-language-server --prerelease/,
          `${envCase.key} error.message must name the dotnet tool install command; got ${JSON.stringify(res.json.error.message)}`
        );
        assert.match(
          res.json.error.message,
          /C80_ROSLYN_BIN/,
          `${envCase.key} error.message must name C80_ROSLYN_BIN; got ${JSON.stringify(res.json.error.message)}`
        );
        assert.match(
          res.json.error.message,
          /C80_ROSLYN_DLL/,
          `${envCase.key} error.message must name C80_ROSLYN_DLL; got ${JSON.stringify(res.json.error.message)}`
        );

        await assertCleanStopAndZeroOrphans(run, `missing-${envCase.key}`, {
          requireDaemon: false,
        });
      },
      { envExtra: { [envCase.key]: envCase.value } }
    );
  }
});

test("capability fallback [old Roslyn without callHierarchyProvider]: callers exits 0 with provenZero: false and call-hierarchy-unsupported", async () => {
  const ws = mkTempDir("c80-v84-old-dll-");
  writeFile(path.join(ws, "OldCap.csproj"), makeSdkCsproj("net10.0"));
  const demoAbs = path.join(ws, "Demo.cs");
  writeFile(
    demoAbs,
    [
      "namespace OldCapDemo;",
      "",
      "public sealed class OldServerDemo",
      "{",
      "    public int Run() => 42;",
      "}",
      "",
    ].join("\n")
  );

  // Self-contained black-box fake Roslyn binary omitting `callHierarchyProvider`.
  const fakeBin = path.join(ws, "fake-old-roslyn.js");
  writeFile(
    fakeBin,
    `#!${process.execPath}
"use strict";
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
function handle(msg) {
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === "solution/open" || msg.method === "project/open") {
    send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    return;
  }
  if (msg.method === "textDocument/documentSymbol") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "OldCapDemo",
          kind: 3,
          range: { start: { line: 0, character: 0 }, end: { line: 5, character: 1 } },
          selectionRange: { start: { line: 0, character: 10 }, end: { line: 0, character: 20 } },
          children: [
            {
              name: "OldServerDemo",
              kind: 5,
              range: { start: { line: 2, character: 0 }, end: { line: 5, character: 1 } },
              selectionRange: { start: { line: 2, character: 20 }, end: { line: 2, character: 33 } },
              children: [
                {
                  name: "Run() : int",
                  kind: 6,
                  range: { start: { line: 4, character: 4 }, end: { line: 4, character: 26 } },
                  selectionRange: { start: { line: 4, character: 15 }, end: { line: 4, character: 18 } },
                },
              ],
            },
          ],
        },
      ],
    });
    return;
  }
  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") {
    process.exit(0);
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  }
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) break;
    const hdr = buf.slice(0, idx).toString("ascii");
    const m = hdr.match(/Content-Length:\\s*(\\d+)/i);
    if (!m) break;
    const len = Number(m[1]);
    const end = idx + 4 + len;
    if (buf.length < end) break;
    const raw = buf.slice(idx + 4, end).toString("utf8");
    buf = buf.slice(end);
    handle(JSON.parse(raw));
  }
});
`
  );
  fs.chmodSync(fakeBin, 0o755);

  await withRepoDaemon(
    ws,
    async (run) => {
      const res = await runC80(
        ["callers", "Demo.cs::OldServerDemo.Run", "--wait-ready", "30000", "--json"],
        {
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: run.envExtra,
          timeoutMs: 30000,
        }
      );
      snapshotDaemonTree(run);
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertValidEnvelope(res, "old-dll callers fallback", "callers");
      assert.strictEqual(res.json.ok, true);
      const r = res.json.result;
      assertCSharpCallersResult(r, ws, "old-dll callers", { expectCallers: false });
      assert.strictEqual(r.callers.length, 0);
      assert.strictEqual(r.provenZero, false);
      assert.match(
        r.unverifiedReason,
        /call-hierarchy-unsupported/i,
        `missing callHierarchyProvider must report call-hierarchy-unsupported; got ${JSON.stringify(r)}`
      );

      await assertCleanStopAndZeroOrphans(run, "old-dll-capability");
    },
    { envExtra: { C80_ROSLYN_BIN: fakeBin } }
  );
});

// ===========================================================================
// 4. Live Dogfooding against Disposable Copy of `dst-learning`
// ===========================================================================

function copyTreeSkippingBuildDirs(srcDir, dstDir) {
  const skip = new Set([".git", "bin", "obj", ".vscode"]);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const from = path.join(srcDir, entry.name);
    const to = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeSkippingBuildDirs(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

test("dogfood [dst-learning disposable copy]: warm, status, shape KvCore/CoreRefusal/CoreCompletion.Written/Written(ambig), outline, body, callers --usages, pack, verify --remediate, stop", async (t) => {
  if (!requireRealCSharpHost(t, { needSlnx: true })) return;
  if (
    !fs.existsSync(path.join(DST_LEARNING_DIR, "dst-learning.slnx")) ||
    !fs.existsSync(path.join(DST_LEARNING_DIR, "src", "Dst", "Core", "KvCore.cs"))
  ) {
    return t.skip(`dst-learning repo absent at ${DST_LEARNING_DIR}`);
  }
  if (HOST_DOTNET.major < 11) {
    return t.skip(`dst-learning targets net11.0 (host .NET SDK is ${HOST_DOTNET.raw})`);
  }

  const origRoot = fs.realpathSync(DST_LEARNING_DIR);
  const dstCopy = mkTempDir("c80-v84-dst-");
  assert.ok(!isInsideCanonicalRoot(dstCopy, origRoot), "disposable copy must live outside original dst-learning");
  copyTreeSkippingBuildDirs(origRoot, dstCopy);

  // Restore offline strictly from local NuGet global-packages cache so both
  // Dst.csproj and Dst.Tests.csproj have valid local obj/project.assets.json.
  const nugetCache = process.env.NUGET_PACKAGES || path.join(os.homedir(), ".nuget", "packages");
  const restoreRes = spawnSync(
    "dotnet",
    ["restore", path.join(dstCopy, "dst-learning.slnx"), "--source", nugetCache],
    { cwd: dstCopy, encoding: "utf8", timeout: 60000 }
  );
  assert.strictEqual(
    restoreRes.status,
    0,
    `offline dotnet restore of disposable dst-learning failed:\nstdout=${restoreRes.stdout}\nstderr=${restoreRes.stderr}`
  );

  const kvCoreAbs = fs.realpathSync(path.join(dstCopy, "src", "Dst", "Core", "KvCore.cs"));
  const vocabAbs = fs.realpathSync(path.join(dstCopy, "src", "Dst", "Sim", "Vocabulary.cs"));
  const driverAbs = fs.realpathSync(path.join(dstCopy, "src", "Dst", "Sim", "Driver.cs"));
  const programAbs = fs.realpathSync(path.join(dstCopy, "src", "Dst", "Program.cs"));
  const simTestsAbs = fs.realpathSync(path.join(dstCopy, "tests", "Dst.Tests", "SimTests.cs"));

  await withRepoDaemon(dstCopy, async (run) => {
    await t.test("c80 warm --lang csharp --json and c80 status --json", async () => {
      const warmRes = await runC80(["warm", "--lang", "csharp", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      snapshotDaemonTree(run);
      assert.strictEqual(warmRes.status, 0, `${warmRes.stdout}\n${warmRes.stderr}`);
      assertValidEnvelope(warmRes, "dst-learning warm", "warm");
      assert.ok(
        warmRes.json.result.warming.some(
          (e) => e.languageId === "csharp" && canonPath(e.projectRoot, dstCopy) === dstCopy
        ),
        `dst-learning warm must target ${dstCopy}; got ${JSON.stringify(warmRes.json.result)}`
      );

      const statusRes = await runC80(["status", "--root", dstCopy, "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(statusRes.status, 0, statusRes.stderr);
      assert.strictEqual(statusRes.json.result.running, true);
      assert.ok(statusRes.json.result.extractors.some((e) => e.languageId === "csharp"));
    });

    await t.test("c80 shape KvCore --json", async () => {
      const res = await runC80(["shape", "KvCore", "--wait-ready", "60000", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      snapshotDaemonTree(run);
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertValidEnvelope(res, "dst-learning shape KvCore", "shape");
      assertNoUnrestoredWarning(res.json, "dst-learning shape KvCore");
      const r = res.json.result;
      assertShapeEnvelopeBase(r, "dst-learning KvCore", "csharp");
      assert.strictEqual(canonPath(r.definedIn, dstCopy), kvCoreAbs);
      assert.strictEqual(r.definedLine, findUniqueLine(kvCoreAbs, /^public sealed class KvCore\b/));
      assert.strictEqual(r.importLine, "using Dst.Core;");
      assert.match(r.block, /\bSubmit\b/);
      assert.match(r.block, /\bComplete\b/);
      assert.match(r.block, /\bOpen\b/);
    });

    await t.test("c80 shape CoreRefusal --json includes enum variants", async () => {
      const res = await runC80(["shape", "CoreRefusal", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      const r = res.json.result;
      assertShapeEnvelopeBase(r, "dst-learning CoreRefusal", "csharp");
      assert.strictEqual(canonPath(r.definedIn, dstCopy), kvCoreAbs);
      assert.strictEqual(r.importLine, "using Dst.Core;");
      for (const variant of ["Stopped", "UnknownId", "WrongCompletion"]) {
        assert.ok(r.defs[0].def.includes(variant), `CoreRefusal def missing ${variant}:\n${r.defs[0].def}`);
        assert.ok(r.block.includes(variant), `CoreRefusal block missing ${variant}:\n${r.block}`);
      }
    });

    await t.test("c80 shape CoreCompletion.Written --json and c80 shape Written --json (ambiguous-symbol)", async () => {
      const qualified = await runC80(["shape", "CoreCompletion.Written", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(qualified.status, 0, `${qualified.stdout}\n${qualified.stderr}`);
      assertShapeEnvelopeBase(qualified.json.result, "dst-learning CoreCompletion.Written", "csharp");
      assert.strictEqual(canonPath(qualified.json.result.definedIn, dstCopy), kvCoreAbs);
      assert.strictEqual(
        qualified.json.result.definedLine,
        findUniqueLine(kvCoreAbs, /^\s*public sealed record Written : CoreCompletion\b/)
      );
      assert.strictEqual(qualified.json.result.importLine, "using Dst.Core;");

      const ambig = await runC80(["shape", "Written", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assertRefusal(ambig, "dst-learning shape Written", "shape", "ambiguous-symbol");
      const cands = assertAmbiguousCandidates(ambig.json, "dst-learning Written");
      const candFiles = new Set(cands.map((c) => canonPath(c.file, dstCopy)));
      assert.ok(
        candFiles.has(kvCoreAbs) && candFiles.has(vocabAbs),
        `Written ambiguity must cite both KvCore.cs and Vocabulary.cs; got ${JSON.stringify(cands)}`
      );
      const labels = cands.map((c) => c.label);
      assert.ok(
        labels.some((l) => typeof l === "string" && l.includes("CoreCompletion.Written")),
        `Written candidates must label CoreCompletion.Written; got ${JSON.stringify(cands)}`
      );
      assert.ok(
        labels.some((l) => typeof l === "string" && l.includes("Completion.Written") && !l.includes("CoreCompletion")),
        `Written candidates must label Completion.Written; got ${JSON.stringify(cands)}`
      );
    });

    await t.test("c80 outline src/Dst/Core/KvCore.cs --json (full and --exported)", async () => {
      const fullRes = await runC80(["outline", "src/Dst/Core/KvCore.cs", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(fullRes.status, 0, `${fullRes.stdout}\n${fullRes.stderr}`);
      assertOutlineResultValid(fullRes.json.result, kvCoreAbs, "csharp", "dst-learning outline KvCore.cs");
      const fullFlat = flattenOutlineSymbols(fullRes.json.result.symbols);
      const fullNames = new Set(fullFlat.map((s) => s.qualifiedName));
      for (const expected of ["CoreCompletion", "CoreRefusal", "KvCore", "KvCore.Submit", "LogCodec.Encode", "LogCodec.Checksum"]) {
        assert.ok(
          fullNames.has(expected),
          `KvCore.cs outline must include ${expected}; got ${JSON.stringify([...fullNames])}`
        );
      }
      const snapSym = fullFlat.find((s) => s.qualifiedName === "KvCore.Snapshot");
      assert.ok(snapSym, "expected KvCore.Snapshot in outline");
      assert.ok(
        !snapSym.signature.includes("=>"),
        `expression-bodied KvCore.Snapshot signature must stop before =>; got ${JSON.stringify(snapSym.signature)}`
      );

      const expRes = await runC80(["outline", "src/Dst/Core/KvCore.cs", "--exported", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(expRes.status, 0, `${expRes.stdout}\n${expRes.stderr}`);
      assertOutlineResultValid(expRes.json.result, kvCoreAbs, "csharp", "dst-learning outline KvCore.cs --exported", {
        expectExportedOnly: true,
      });
      const expNames = new Set(flattenOutlineSymbols(expRes.json.result.symbols).map((s) => s.qualifiedName));
      assert.ok(expNames.has("KvCore") && expNames.has("LogCodec.Encode"));
      assert.ok(!expNames.has("LogCodec.Checksum"), "--exported must exclude private LogCodec.Checksum");
      assert.ok(!expNames.has("KvCore.Landed"), "--exported must exclude private KvCore.Landed");
    });

    await t.test("c80 body src/Dst/Core/KvCore.cs::LogCodec.Encode --json", async () => {
      const res = await runC80(["body", "src/Dst/Core/KvCore.cs::LogCodec.Encode", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertBodyResultValid(res.json.result, kvCoreAbs, "csharp", "dst-learning body LogCodec.Encode");
      assert.strictEqual(
        res.json.result.defLine,
        findUniqueLine(kvCoreAbs, /^\s*public static byte\[\] Encode\b/)
      );
      assert.match(res.json.result.body, /BitConverter\.TryWriteBytes/);
      assert.match(res.json.result.body, /Checksum/);
    });

    await t.test("c80 callers src/Dst/Sim/Driver.cs::Driver.Lockstep --usages --json", async () => {
      const res = await runC80(
        ["callers", "src/Dst/Sim/Driver.cs::Driver.Lockstep", "--usages", "--json"],
        { cwd: dstCopy, runtimeDir: run.runtimeDir }
      );
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assertValidEnvelope(res, "dst-learning callers Driver.Lockstep", "callers");
      const r = res.json.result;
      assertCSharpCallersResult(r, dstCopy, "dst-learning Driver.Lockstep", {
        expectCallers: true,
        expectUsages: true,
      });
      assert.ok(r.blastCount >= 2, `expected >= 2 callers (Program.cs + SimTests.cs), got ${r.blastCount}`);
      const callerFiles = new Set(r.callers.map((c) => canonPath(c.file, dstCopy)));
      assert.ok(
        callerFiles.has(programAbs),
        `Driver.Lockstep callers must include src/Dst/Program.cs; got ${JSON.stringify(r.callers)}`
      );
      assert.ok(
        callerFiles.has(simTestsAbs),
        `Driver.Lockstep callers must include cross-project tests/Dst.Tests/SimTests.cs; got ${JSON.stringify(r.callers)}`
      );
      assert.ok(r.usages.length >= 1, "expected workspace usages for Driver.Lockstep");
      for (const u of r.usages) {
        assert.ok(typeof u.text === "string" && u.text.length > 0, `usage window must have non-empty text: ${JSON.stringify(u)}`);
        assert.doesNotMatch(
          u.text,
          /^\s*(?:global\s+)?using\b/m,
          `--usages must skip using import lines; got ${JSON.stringify(u)}`
        );
      }
    });

    await t.test("c80 pack src/Dst/Core/KvCore.cs::LogCodec.Encode and Driver.Lockstep --json", async () => {
      const encPack = await runC80(["pack", "src/Dst/Core/KvCore.cs::LogCodec.Encode", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(encPack.status, 0, `${encPack.stdout}\n${encPack.stderr}`);
      assertPackResultValid(encPack.json.result, kvCoreAbs, "csharp", dstCopy, "dst-learning pack Encode");
      assert.ok(encPack.json.result.callers.blastCount >= 1);
      assert.ok(
        encPack.json.result.reach.some((e) => e.name.includes("Checksum")),
        `Encode pack reach must include Checksum; got ${JSON.stringify(encPack.json.result.reach)}`
      );

      const lockPack = await runC80(["pack", "src/Dst/Sim/Driver.cs::Driver.Lockstep", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(lockPack.status, 0, `${lockPack.stdout}\n${lockPack.stderr}`);
      assertPackResultValid(lockPack.json.result, driverAbs, "csharp", dstCopy, "dst-learning pack Lockstep");
      assert.ok(
        collectResolvedShapeNames(lockPack.json.result.shapes).has("Scope"),
        `Driver.Lockstep pack must resolve Scope shape; got ${JSON.stringify([...collectResolvedShapeNames(lockPack.json.result.shapes)])}`
      );
      assert.ok(lockPack.json.result.callers.blastCount >= 2);
    });

    await t.test("c80 verify --remediate on disposable broken KvCore.cs returns CS1061 + Roslyn Rules surface without mutating original repo", async () => {
      const cleanVerify = await runC80(["verify", "src/Dst/Core/KvCore.cs", "--remediate", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      assert.strictEqual(cleanVerify.status, 0, `${cleanVerify.stdout}\n${cleanVerify.stderr}`);
      assert.strictEqual(cleanVerify.json.result.verdict, "clean");

      const originalKvText = fs.readFileSync(kvCoreAbs, "utf8");
      const brokenKvText = originalKvText.replace(
        "if (stopped)",
        "if (rules.NonExistentRuleToggle) return CoreRefusal.Stopped;\n        if (stopped)"
      );
      assert.notStrictEqual(brokenKvText, originalKvText, "expected to inject CS1061 in disposable KvCore.cs");
      writeFile(kvCoreAbs, brokenKvText);

      const brokenVerify = await runC80(["verify", "src/Dst/Core/KvCore.cs", "--remediate", "--json"], {
        cwd: dstCopy,
        runtimeDir: run.runtimeDir,
      });
      snapshotDaemonTree(run);
      assert.strictEqual(brokenVerify.status, 1, `${brokenVerify.stdout}\n${brokenVerify.stderr}`);
      assertValidEnvelope(brokenVerify, "dst-learning verify broken KvCore.cs", "verify");
      assert.strictEqual(brokenVerify.json.ok, true);
      const r = brokenVerify.json.result;
      assert.strictEqual(r.verdict, "errors");
      assert.strictEqual(r.languageId, "csharp");
      assert.ok(
        r.diagnostics.some((d) => d.inTargetFile === true && d.code === "CS1061"),
        `expected CS1061 in KvCore.cs; got ${JSON.stringify(r.diagnostics)}`
      );
      assert.ok(
        Array.isArray(r.remediation) && r.remediation.length >= 1,
        `expected Roslyn surface remediation for CS1061; got ${JSON.stringify(r)}`
      );
      assert.ok(
        r.remediation.some(
          (item) =>
            canonPath(item.file, dstCopy) === kvCoreAbs &&
            (item.payload.includes("AckAfterFlush") || item.payload.includes("RefuseMisdelivered"))
        ),
        `expected Roslyn remediation naming Rules members; got ${JSON.stringify(r.remediation)}`
      );

      // Guard: original repo file must remain untouched.
      const origSource = fs.readFileSync(path.join(origRoot, "src", "Dst", "Core", "KvCore.cs"), "utf8");
      assert.ok(!origSource.includes("NonExistentRuleToggle"), "original dst-learning repo must NEVER be mutated");
    });

    await t.test("c80 stop --json cleans up daemon, Roslyn, and cs-lsp-log-* on dst-learning", async () => {
      await assertCleanStopAndZeroOrphans(run, "dst-learning");
    });
  });
});

// ===========================================================================
// 5. Packaged npm Tarball Smoke (@utilitydelta/c80@0.2.0 outside REPO_ROOT)
// ===========================================================================

test("tarball [@utilitydelta/c80@0.2.0]: exact 7 files, zero vscode module imports, extracted binary runs full C# workflow outside REPO_ROOT with zero orphans", async (t) => {
  assert.ok(fs.existsSync(STAGE_SCRIPT), `missing staging script at ${STAGE_SCRIPT}`);
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");

  const stageDir = mkTempDir("c80-v84-stage-");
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

  // Verify exact 7 expected tarball entries.
  const tarList = spawnSync("tar", ["-tzf", tgzPath], { encoding: "utf8", timeout: 30000 });
  assert.strictEqual(tarList.status, 0, `tar -tzf failed: ${tarList.stderr}`);
  const actualEntries = (tarList.stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  assert.deepStrictEqual(
    actualEntries,
    EXPECTED_TARBALL_FILES,
    `tarball ${tgzName} must contain the exact 7 expected files`
  );

  // Extract strictly outside REPO_ROOT.
  const installDir = mkTempDir("c80-v84-pkg-");
  assert.ok(!isInsideCanonicalRoot(installDir, REPO_ROOT), "installDir must live outside REPO_ROOT");
  const untar = spawnSync("tar", ["-xzf", tgzPath, "-C", installDir], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(untar.status, 0, `tar extract failed: ${untar.stderr}`);

  const pkgDir = path.join(installDir, "package");
  const packagedBin = path.join(pkgDir, "dist", "c80.cjs");

  await t.test("tarball metadata (version 0.2.0, SKILL.md parity) and zero vscode module imports in all 3 dist/*.cjs bundles", () => {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    assert.strictEqual(pkgJson.name, "@utilitydelta/c80");
    assert.strictEqual(pkgJson.version, EXPECTED_VERSION);
    assert.strictEqual(pkgJson.bin && pkgJson.bin.c80, "dist/c80.cjs");
    assert.strictEqual(pkgJson.engines && pkgJson.engines.node, ">=22");
    assert.strictEqual(pkgJson.engines && pkgJson.engines.vscode, undefined);
    assert.strictEqual(pkgJson.contributes, undefined);
    assert.strictEqual(pkgJson.activationEvents, undefined);
    assert.strictEqual(pkgJson.main, undefined);

    assert.strictEqual(fs.readFileSync(path.join(pkgDir, "SKILL.md"), "utf8"), expectedSkill);

    const vscodeModuleImportPatterns = [
      /\brequire\s*\(\s*["']vscode["']\s*\)/,
      /\b__require\s*\(\s*["']vscode["']\s*\)/,
      /\brequire\.resolve\s*\(\s*["']vscode["']\s*\)/,
      /\bfrom\s+["']vscode["']/,
      /\bimport\s*\(\s*["']vscode["']\s*\)/,
      /\bimport\s+[^;\n]*["']vscode["']/,
      /@types\/vscode/,
    ];
    for (const bundleName of ["c80.cjs", "c80d.cjs", "tsWorker.cjs"]) {
      const bundlePath = path.join(pkgDir, "dist", bundleName);
      assert.ok(fs.existsSync(bundlePath), `missing dist/${bundleName} in extracted tarball`);
      const code = fs.readFileSync(bundlePath, "utf8");
      for (const re of vscodeModuleImportPatterns) {
        assert.doesNotMatch(
          code,
          re,
          `extracted dist/${bundleName} must contain zero vscode module imports (matched ${re})`
        );
      }
    }
  });

  await t.test("extracted c80 --version prints 0.2.0 outside REPO_ROOT without spawning daemon", async () => {
    const rt = mkRuntimeDir("c80-ver-");
    const ver = await runC80(["--version"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: rt,
      timeoutMs: 15000,
    });
    assert.strictEqual(ver.status, 0, ver.stderr);
    assert.strictEqual(ver.stdout, `${EXPECTED_VERSION}\n`);
    assert.strictEqual(ver.stderr, "");
    assert.deepStrictEqual(fs.readdirSync(rt), [], "--version must not spawn c80d");
  });

  await t.test("extracted packaged c80 runs full C# workflow (warm, shape, outline, body, callers, pack, verify --remediate, status, stop) outside REPO_ROOT", async (st) => {
    if (!requireRealCSharpHost(st)) return;

    const ws = mkTempDir("c80-v84-pkgws-");
    assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), "C# smoke workspace must live outside REPO_ROOT");
    const tfm = HOST_DOTNET.tfm;

    writeFile(path.join(ws, "PkgSmoke.csproj"), makeSdkCsproj(tfm));
    const appCsAbs = path.join(ws, "Ledger.cs");
    const cleanSrc = [
      "namespace PkgSmoke;",
      "",
      "public sealed record Entry(string Account, long Cents);",
      "",
      "public sealed class Ledger",
      "{",
      "    public long Fee(Entry e) => e.Cents / 100;",
      "",
      "    public long Post(Entry e)",
      "    {",
      "        return e.Cents + Fee(e);",
      "    }",
      "}",
      "",
    ].join("\n");
    writeFile(appCsAbs, cleanSrc);

    await withRepoDaemon(
      ws,
      async (run) => {
        const warmRes = await runC80(["warm", "--lang", "csharp", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        snapshotDaemonTree(run);
        assert.strictEqual(warmRes.status, 0, `${warmRes.stdout}\n${warmRes.stderr}`);
        assert.ok(warmRes.json.result.warming.some((e) => e.languageId === "csharp"));

        const shapeRes = await runC80(
          ["shape", "Entry", "--lang", "csharp", "--wait-ready", "60000", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(shapeRes.status, 0, `${shapeRes.stdout}\n${shapeRes.stderr}`);
        assertShapeEnvelopeBase(shapeRes.json.result, "tarball C# shape Entry", "csharp");
        assert.strictEqual(shapeRes.json.result.importLine, "using PkgSmoke;");

        const outlineRes = await runC80(["outline", "Ledger.cs", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
        assertOutlineResultValid(outlineRes.json.result, appCsAbs, "csharp", "tarball C# outline");

        const bodyRes = await runC80(["body", "Ledger.cs::Ledger.Fee", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
        assertBodyResultValid(bodyRes.json.result, appCsAbs, "csharp", "tarball C# body Fee");

        const callersRes = await runC80(["callers", "Ledger.cs::Ledger.Fee", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
        assertCSharpCallersResult(callersRes.json.result, ws, "tarball C# callers Fee", {
          expectCallers: true,
        });
        assert.ok(callersRes.json.result.callers.some((c) => c.name.includes("Post")));

        const packRes = await runC80(["pack", "Ledger.cs::Ledger.Post", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(packRes.status, 0, `${packRes.stdout}\n${packRes.stderr}`);
        assertPackResultValid(packRes.json.result, appCsAbs, "csharp", ws, "tarball C# pack Post");
        assert.ok(collectResolvedShapeNames(packRes.json.result.shapes).has("Entry"));

        const cleanVerify = await runC80(["verify", "Ledger.cs", "--remediate", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(cleanVerify.status, 0, `${cleanVerify.stdout}\n${cleanVerify.stderr}`);
        assert.strictEqual(cleanVerify.json.result.verdict, "clean");

        writeFile(appCsAbs, cleanSrc.replace("e.Cents / 100", "e.NonExistentBalance / 100"));
        const brokenVerify = await runC80(["verify", "Ledger.cs", "--remediate", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        snapshotDaemonTree(run);
        assert.strictEqual(brokenVerify.status, 1, `${brokenVerify.stdout}\n${brokenVerify.stderr}`);
        assert.strictEqual(brokenVerify.json.result.verdict, "errors");
        assert.ok(brokenVerify.json.result.diagnostics.some((d) => d.code === "CS1061"));
        assert.ok(
          Array.isArray(brokenVerify.json.result.remediation) &&
            brokenVerify.json.result.remediation.some((item) => item.payload.includes("Cents")),
          `tarball verify --remediate must return Roslyn Entry surface; got ${JSON.stringify(brokenVerify.json.result.remediation)}`
        );

        const statusRes = await runC80(["status", "--root", ws, "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(statusRes.status, 0, statusRes.stderr);
        assert.strictEqual(statusRes.json.result.running, true);
        assert.ok(
          statusRes.json.result.extractors.some((e) => e.languageId === "csharp" && e.state === "ready")
        );

        await assertCleanStopAndZeroOrphans(run, "tarball-csharp-smoke");
      },
      { binPath: packagedBin, envPath: process.env.PATH || "" }
    );
  });
});
