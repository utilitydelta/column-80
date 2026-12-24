"use strict";

// Blind Oracle contract tests for session-v85 Phase 3 (`v0.3.0` Release Polish,
// Docs/Skill/Pointer Parity, Standalone Tarball Out-of-Repo Smoke, and
// `celeriant-db-v8-lead` Read-Only Live Probe).
//
// Black-box only. Drives `node dist/c80.cjs`, `node scripts/stage-cli-pkg.mjs`,
// and the extracted standalone `@utilitydelta/c80@0.3.0` tarball strictly via
// their public CLI, wire JSON, and packaging surfaces (reading docs/version/
// target source files on disk solely to verify verbatim parity and ground-truth
// line numbers).
//
// Bound strictly to `session-v85/goal.md` ("Invariants", "Hard Constraints",
// "Frozen Wire & CLI Contract Section 6", "Phased Delivery -> Phase 3", and
// "Falsification & Exit Criteria"):
//   1. Version (`0.3.0`), verbatim 2-line `AGENTS_POINTER`, `SKILL.md` parity,
//      `README.md`, `docs/cli-roadmap.md`, and `scripts/stage-cli-pkg.mjs`
//      metadata parity (always runs, spawns zero daemons).
//   2. Standalone `@utilitydelta/c80@0.3.0` tarball packaging (exact 7 files,
//      zero `vscode` module imports, zero VS Code metadata) & isolated
//      out-of-repo E2E smoke across:
//        - `--version`, `skill`, `skill --pointer`, `skill --install`, stopped `stats`
//        - `status --json` default `idleMs === 1_800_000` (30 min)
//        - TypeScript (`outline` progressive compaction < 10 KB, workspace-relative
//          `shape` header vs absolute JSON `definedIn`, production-first `callers`
//          + `--no-tests` + `provenZero: false` honesty, `pack` 2000 tok / 15 callers)
//        - Python (`outline`, relative `shape`, `body`, `callers --no-tests`)
//        - Multi-actor `c80 stats` E2E across sequential & parallel subagents
//          sharing one daemon, `--actor`, `--recent`, `--reset`, zero disk files,
//          clean wipe on `c80 stop`
//        - Rust (2-arm `#[cfg]` `body` with non-contiguous real lines, deduped
//          workspace-relative `shape`, `callers --no-tests`)
//        - C# Roslyn (`outline`, workspace-relative `shape`, `callers --no-tests`
//          with conservative `provenZero: false`)
//   3. `celeriant-db-v8-lead` read-only live smoke probe (skipped cleanly if
//      repo or `cargo`/`rust-analyzer` absent on host): verifies all 4 real-world
//      fixes from `report-v02.md` with zero mutation of the target repo.
//
// Isolation: every daemon test creates a fresh 0700 `C80_RUNTIME_DIR` under
// `os.tmpdir()` (< 100-byte socket path), scrubs inherited `C80_IDLE_MS` and
// all 6 actor env vars before applying per-call overrides, stops its daemon via
// `c80 stop --root`, verifies ZERO live `c80d` / child LSP / worker orphans and
// ZERO newly leaked `/tmp/cs-lsp-log-*` dirs, and cleans up all temp dirs in
// `finally` and `test.after`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { fileURLToPath } = require("node:url");

const EXPECTED_VERSION = "0.10.0";
const DEFAULT_IDLE_MS = 1_800_000;
const SHELL_CAP_BYTES = 10_240;
const DEFAULT_OUTLINE_BUDGET = 2_000;
const DEFAULT_PACK_BUDGET = 2_000;
const DEFAULT_PACK_MAX_CALLERS = 15;

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const VERSION_TS_PATH = path.join(REPO_ROOT, "src", "cli", "version.ts");
const SKILL_TS_PATH = path.join(REPO_ROOT, "src", "cli", "commands", "skill.ts");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");
const CLI_README_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "README.md");
const CLI_ROADMAP_PATH = path.join(REPO_ROOT, "docs", "cli-roadmap.md");
const LICENSE_PATH = path.join(REPO_ROOT, "LICENSE");
const ROOT_PKG_JSON_PATH = path.join(REPO_ROOT, "package.json");

const EXPECTED_AGENTS_POINTER_LINES = [
  "- On multi-file tasks, unknown filepaths, large files (>500 lines), or cross-file types, prefer `c80` over `Read`/`grep`/`sed` (overrides Bash habits): locate symbols with `c80 find <Symbol...>` (or bare targets with `--lang`), batch types with `c80 shape <Type...> --lang <lang>`, orient with `c80 outline <file|dir> --match <re>` (or `--exported --depth 1`), read with `c80 body <target...> --with-imports`, or pack context with `c80 pack <file>::<fn> --with-imports`.",
  "- On cross-file refactors, name collisions, or struct-field renames (skip on trivial 1-file unique-name edits), use `c80 callers <target...> --usages [--context <n>] [--no-tests] [--reach]` or `c80 refs <target...> [--context <n>] [--no-tests]` (includes `definitionWindow`; edit straight from verbatim windows; skip confirmation grep; check `provenZero` & inactive `#[cfg]`) instead of `grep`, and run `c80 verify <file> --remediate`.",
];
const EXPECTED_AGENTS_POINTER = EXPECTED_AGENTS_POINTER_LINES.join("\n");

const EXPECTED_TARBALL_ENTRIES = [
  "package/LICENSE",
  "package/README.md",
  "package/SKILL.md",
  "package/dist/c80.cjs",
  "package/dist/c80d.cjs",
  "package/dist/tsWorker.cjs",
  "package/package.json",
];

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

const VALID_COMPACTION_STAGES = new Set([
  "docs-trimmed",
  "docs-omitted",
  "depth-collapsed",
]);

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

const VSCODE_MODULE_IMPORT_PATTERNS = [
  /\brequire\s*\(\s*["']vscode["']\s*\)/,
  /\b__require\s*\(\s*["']vscode["']\s*\)/,
  /\brequire\.resolve\s*\(\s*["']vscode["']\s*\)/,
  /\bfrom\s+["']vscode["']/,
  /\bimport\s*\(\s*["']vscode["']\s*\)/,
  /\bimport\s+[^;\n]*["']vscode["']/,
  /@types\/vscode/,
];

// ---------------------------------------------------------------------------
// Host toolchain & donor repo probes (black-box, explicit skips only if absent).
// ---------------------------------------------------------------------------

function hasFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function hasBinary(name, envPath = process.env.PATH || "") {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: envPath },
    encoding: "utf8",
    timeout: 10000,
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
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
    return { kind: "env-bin", path: process.env.C80_ROSLYN_BIN };
  }
  if (hasFile(process.env.C80_ROSLYN_DLL)) {
    return { kind: "env-dll", path: process.env.C80_ROSLYN_DLL };
  }

  const exeName =
    process.platform === "win32" ? "roslyn-language-server.exe" : "roslyn-language-server";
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

  const extParents = [".vscode", ".vscode-server", ".cursor", ".antigravity"].map((d) =>
    path.join(os.homedir(), d, "extensions")
  );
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

function locateCeleriantRepo() {
  const candidates = [];
  if (process.env.C80_DOGFOOD_CELERIANT) {
    candidates.push(process.env.C80_DOGFOOD_CELERIANT);
  }
  candidates.push(
    "/home/utilitydelta/work/celeriant/celeriant-db-v8-lead",
    path.join(os.homedir(), "work", "celeriant", "celeriant-db-v8-lead"),
    path.join(os.homedir(), "work", "utilitydelta", "celeriant-db-v8-lead"),
    path.join(os.homedir(), "repos", "external", "celeriant-db-v8-lead")
  );

  const checked = [];
  for (const dir of new Set(candidates)) {
    checked.push(dir);
    if (
      fs.existsSync(path.join(dir, "Cargo.toml")) &&
      fs.existsSync(path.join(dir, "celeriant_core", "src", "shard", "sequencer.rs")) &&
      fs.existsSync(path.join(dir, "celeriant_core", "src", "shard", "limits.rs"))
    ) {
      return { dir: fs.realpathSync(dir), checked };
    }
  }
  return { dir: null, checked };
}

const HOST_DOTNET = probeDotnetSdk();
const HOST_ROSLYN = probeHostRoslyn();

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

function mkRuntimeDir(prefix = "c80p3-") {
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
      if (isLivePsEntry(entry)) live.push(entry);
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
  // Detached .NET SDK reusable MSBuild Server nodes are host-wide SDK workers.
  if (
    /\bMSBuild(?:\.exe)?\b/.test(entry.command) &&
    /\/nodemode:\d+/i.test(entry.command)
  ) {
    return false;
  }
  return (
    /Microsoft\.CodeAnalysis\.LanguageServer|roslyn-language-server|tsWorker|pyright|rust-analyzer|gopls|c80d/i.test(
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
  const managed = [];
  for (const pid of collectDescendantPids(rootPids, psEntries)) {
    const entry = byPid.get(pid);
    if (entry && isManagedLspChild(entry, run)) {
      managed.push(entry);
    }
  }
  return managed;
}

/** Build a clean child env: scrubs `C80_IDLE_MS` (so daemon default 1_800_000ms
 *  is truly tested) and all 6 actor env vars before applying `envExtra`. */
function buildCleanEnv({ envPath = process.env.PATH || "", runtimeDir, envExtra = {} }) {
  const env = { ...process.env, PATH: envPath };
  delete env.C80_IDLE_MS;
  for (const key of ACTOR_ENV_VARS) {
    delete env[key];
  }
  if (runtimeDir !== undefined) {
    env.C80_RUNTIME_DIR = runtimeDir;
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
    const env = buildCleanEnv({ envPath, runtimeDir, envExtra });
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
        env: buildCleanEnv({
          envPath: run.envPath,
          runtimeDir: run.runtimeDir,
          envExtra: run.envExtra,
        }),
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

  for (const entry of collectManagedDescendantEntries(run.daemonPids, psEntries, run)) {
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
      env: buildCleanEnv({
        envPath: run.envPath,
        runtimeDir: run.runtimeDir,
        envExtra: run.envExtra,
      }),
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
    `${label}: live child LSP/worker PID(s) survived after c80 stop: ${JSON.stringify(state.aliveChildren)}`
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
  assert.ok(fs.existsSync(binPath), `CLI binary missing at ${binPath} (run npm run build:cli)`);
  const canonicalRepo = fs.realpathSync(repoRoot);
  const runtimeDir = mkRuntimeDir("c80p3-");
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
        // Best-effort cleanup.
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
// Shared assertion & markdown-section inspection helpers.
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

function countOccurrences(text, needle) {
  if (!needle) return 0;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (String(text || "").match(new RegExp(escaped, "g")) || []).length;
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
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be object`);
  assert.strictEqual(
    typeof res.json.meta.workspaceRoot,
    "string",
    `${label}: envelope.meta.workspaceRoot must be string`
  );
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: envelope.meta.warnings must be array`);
}

function assertPointerVerbatimContract(lines, label) {
  assert.strictEqual(
    lines.length,
    2,
    `${label}: AGENTS_POINTER must be EXACTLY 2 non-empty lines, got ${lines.length}: ${JSON.stringify(lines)}`
  );
  // Verbatim contract from session-v85/goal.md:177-178
  assert.deepStrictEqual(
    lines,
    EXPECTED_AGENTS_POINTER_LINES,
    `${label}: AGENTS_POINTER does not match verbatim v0.3.0 2-line contract`
  );
  // Explicit legacy regex invariants
  for (const requiredCmd of [/c80 shape/, /c80 outline/, /c80 body/, /c80 pack/]) {
    assert.match(lines[0], requiredCmd, `${label}: line 1 must match ${requiredCmd}`);
  }
  for (const requiredRef of [/c80 callers/, /provenZero/]) {
    assert.match(lines[1], requiredRef, `${label}: line 2 must match ${requiredRef}`);
  }
}

function extractTwoLineAgentsPointer(content) {
  const agentsIdx = content.search(/\bAGENTS\.md\b/);
  if (agentsIdx === -1) return null;
  const afterAgents = content.slice(agentsIdx);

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
  return null;
}

function extractMarkdownSection(content, headingPrefix, level) {
  const lines = content.split(/\r?\n/);
  const endRe = new RegExp(`^#{1,${level}}\\s+`);
  let fenceChar = null;
  let fenceLen = 0;
  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fenceChar !== null) {
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openTick = line.match(/^ {0,3}(`{3,})[^`]*$/);
    if (openTick) {
      fenceChar = "`";
      fenceLen = openTick[1].length;
      continue;
    }
    const openTilde = line.match(/^ {0,3}(~{3,}).*$/);
    if (openTilde) {
      fenceChar = "~";
      fenceLen = openTilde[1].length;
      continue;
    }

    if (startIdx === -1) {
      if (headingPrefix.test(line)) {
        startIdx = i;
      }
    } else if (endRe.test(line)) {
      endIdx = i;
      break;
    }
  }

  if (startIdx === -1) return null;
  return lines.slice(startIdx, endIdx).join("\n");
}

function assertNoStatsFilesInDir(dir, label) {
  const stack = [dir];
  const offenders = [];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        stack.push(full);
      } else if (/stat|telemetry|metrics/i.test(entry.name) || entry.name.endsWith(".jsonl")) {
        offenders.push(full);
      }
    }
  }
  assert.deepStrictEqual(
    offenders,
    [],
    `${label}: c80 stats must never persist files to disk; found: ${JSON.stringify(offenders)}`
  );
}

function assertRuntimeDirHasNoStatsFiles(runtimeDir, label) {
  let entries = [];
  try {
    entries = fs.readdirSync(runtimeDir);
  } catch {
    return;
  }
  const bad = entries.filter((name) => !/\.(?:sock|pid|lock)$/.test(name));
  assert.deepStrictEqual(
    bad,
    [],
    `${label}: C80_RUNTIME_DIR must contain only socket/pid/lock files (zero stats files); found: ${JSON.stringify(entries)}`
  );
}

function makeSdkCsproj(tfm) {
  return [
    '<Project Sdk="Microsoft.NET.Sdk">',
    "  <PropertyGroup>",
    "    <OutputType>Library</OutputType>",
    `    <TargetFramework>${tfm}</TargetFramework>`,
    "    <ImplicitUsings>enable</ImplicitUsings>",
    "    <Nullable>enable</Nullable>",
    "  </PropertyGroup>",
    "</Project>",
    "",
  ].join("\n");
}

function assertBodyVariantMatchesDisk(variant, disk, label) {
  assert.ok(variant && typeof variant === "object", `${label}: variant must be object`);
  assert.strictEqual(typeof variant.cfg, "string", `${label}: variant.cfg must be string`);
  assert.match(variant.cfg.trim(), /^#\[cfg\(/, `${label}: variant.cfg must start with #[cfg(`);
  assert.ok(
    Number.isInteger(variant.startLine) && variant.startLine >= 1,
    `${label}: variant.startLine must be >= 1, got ${JSON.stringify(variant.startLine)}`
  );
  assert.ok(
    Number.isInteger(variant.endLine) &&
      variant.endLine >= variant.startLine &&
      variant.endLine <= disk.rawLineCount,
    `${label}: variant.endLine (${variant.endLine}) out of range (${variant.startLine}..${disk.rawLineCount})`
  );
  assert.ok(
    Number.isInteger(variant.defLine) &&
      variant.defLine >= variant.startLine &&
      variant.defLine <= variant.endLine,
    `${label}: variant.defLine (${variant.defLine}) must lie in [${variant.startLine}, ${variant.endLine}]`
  );
  assert.strictEqual(typeof variant.truncated, "boolean", `${label}: variant.truncated must be boolean`);
  const expectedLineCount = variant.endLine - variant.startLine + 1;
  assert.strictEqual(
    variant.totalSymbolLines,
    expectedLineCount,
    `${label}: untruncated variant.totalSymbolLines must equal ${expectedLineCount}, got ${variant.totalSymbolLines}`
  );
  assert.strictEqual(typeof variant.body, "string", `${label}: variant.body must be string`);
  const expectedSlice = disk.rawLines.slice(variant.startLine - 1, variant.endLine).join("\n");
  const actualBody = variant.body.replace(/\r\n/g, "\n").replace(/\n$/, "");
  assert.strictEqual(
    actualBody,
    expectedSlice,
    `${label}: variant.body must match verbatim disk lines ${variant.startLine}..${variant.endLine}`
  );
}

// ===========================================================================
// 1. Version (0.3.0), AGENTS_POINTER, SKILL.md, README.md, Roadmap & Stage Parity
// ===========================================================================

test("contract [version 0.3.0]: src/cli/version.ts, c80 --version/-v, and c80 skill --json all report 0.3.0 with zero daemon spawn", async () => {
  assert.ok(fs.existsSync(VERSION_TS_PATH), `missing ${VERSION_TS_PATH}`);
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN}`);

  const versionSrc = fs.readFileSync(VERSION_TS_PATH, "utf8");
  const match = versionSrc.match(/export\s+const\s+C80_VERSION\s*=\s*"([^"]+)"/);
  assert.ok(match, "C80_VERSION export must be declared in src/cli/version.ts");
  assert.strictEqual(
    match[1],
    EXPECTED_VERSION,
    `src/cli/version.ts C80_VERSION must be "${EXPECTED_VERSION}", got ${JSON.stringify(match[1])}`
  );

  const rt = mkRuntimeDir("c80ver-");
  for (const flag of ["--version", "-v"]) {
    const res = await runC80([flag], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
    assert.strictEqual(
      res.status,
      0,
      `c80 ${flag} must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
    assert.strictEqual(
      res.stdout,
      `${EXPECTED_VERSION}\n`,
      `c80 ${flag} must print "${EXPECTED_VERSION}\\n", got ${JSON.stringify(res.stdout)}`
    );
    assert.strictEqual(res.stderr, "", `c80 ${flag} must emit empty stderr`);
  }

  const skillJson = await runC80(["skill", "--json"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(skillJson.status, 0, skillJson.stderr);
  assertValidEnvelope(skillJson, "c80 skill --json", "skill");
  assert.strictEqual(skillJson.json.ok, true);
  assert.strictEqual(
    skillJson.json.result.version,
    EXPECTED_VERSION,
    `c80 skill --json result.version must be "${EXPECTED_VERSION}", got ${JSON.stringify(skillJson.json.result.version)}`
  );
  assert.strictEqual(skillJson.json.result.written, undefined);

  assert.deepStrictEqual(
    fs.readdirSync(rt),
    [],
    "version and skill checks must NEVER spawn c80d"
  );
});

test("contract [AGENTS_POINTER & SKILL parity]: exact verbatim 2-line pointer across CLI, skill.ts, SKILL-template.md, and README.md + byte-for-byte SKILL.md parity", async (t) => {
  t.skip("v0.3.0 literal AGENTS_POINTER superseded by T1-6 --actor pointer; 6-way byte parity checked by c80-v94-p3-oracle.test.cjs and c80-v98-p4-oracle.test.cjs");
  return;
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const readmeContent = fs.readFileSync(CLI_README_PATH, "utf8");
  const skillTsContent = fs.readFileSync(SKILL_TS_PATH, "utf8");
  const rt = mkRuntimeDir("c80ptr-");

  // 1. `c80 skill` stdout == docs/c80-cli/SKILL-template.md byte-for-byte
  const plain = await runC80(["skill"], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
  assert.strictEqual(plain.status, 0, `c80 skill stderr=${JSON.stringify(plain.stderr)}`);
  assert.strictEqual(plain.stderr, "");
  assert.strictEqual(
    plain.stdout,
    expectedSkill,
    "c80 skill output must be byte-for-byte identical to docs/c80-cli/SKILL-template.md"
  );

  // 2. `c80 skill --pointer` exact 2 verbatim lines
  const ptr = await runC80(["skill", "--pointer"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(ptr.status, 0, `c80 skill --pointer stderr=${JSON.stringify(ptr.stderr)}`);
  assert.strictEqual(ptr.stderr, "");
  const cliPtrLines = ptr.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  assertPointerVerbatimContract(cliPtrLines, "c80 skill --pointer");

  // 3. `c80 skill --json` parity
  const asJson = await runC80(["skill", "--json"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(asJson.status, 0, asJson.stderr);
  assertValidEnvelope(asJson, "c80 skill --json", "skill");
  assert.strictEqual(asJson.json.ok, true);
  assert.strictEqual(asJson.json.result.skillMarkdown, expectedSkill);
  assert.strictEqual(asJson.json.result.agentsPointer, EXPECTED_AGENTS_POINTER);

  // 4. `src/cli/commands/skill.ts` source contains verbatim lines (no stale compiled drift)
  for (let i = 0; i < EXPECTED_AGENTS_POINTER_LINES.length; i += 1) {
    assert.ok(
      skillTsContent.includes(EXPECTED_AGENTS_POINTER_LINES[i]),
      `src/cli/commands/skill.ts must contain verbatim AGENTS_POINTER line ${i + 1}`
    );
  }

  // 5. Embedded pointer blocks inside SKILL-template.md and README.md
  const embeddedSurfaces = [
    { name: "docs/c80-cli/SKILL-template.md", content: expectedSkill },
    { name: "docs/c80-cli/README.md", content: readmeContent },
  ];
  for (const row of embeddedSurfaces) {
    const extracted = extractTwoLineAgentsPointer(row.content);
    assert.ok(
      extracted,
      `${row.name}: must contain an AGENTS.md fenced 2-line pointer block`
    );
    assertPointerVerbatimContract(extracted, `${row.name} AGENTS.md pointer`);
  }

  // 6. `c80 skill --install` writes SKILL-template.md verbatim and prints verbatim pointer
  const installWs = mkTempDir("c80-skill-inst-");
  const instRes = await runC80(["skill", "--install", "--dir", installWs], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(instRes.status, 0, instRes.stderr);
  assert.ok(
    instRes.stdout.includes(EXPECTED_AGENTS_POINTER),
    "c80 skill --install text output must print the verbatim v0.3.0 2-line AGENTS_POINTER"
  );
  assert.strictEqual(
    fs.readFileSync(path.join(installWs, ".claude", "skills", "c80", "SKILL.md"), "utf8"),
    expectedSkill
  );
  assert.strictEqual(
    fs.readFileSync(path.join(installWs, ".agents", "skills", "c80", "SKILL.md"), "utf8"),
    expectedSkill
  );

  assert.deepStrictEqual(fs.readdirSync(rt), [], "c80 skill subcommands must spawn zero daemons");
});

test("contract [docs/c80-cli/SKILL-template.md]: documents all v0.3.0 capabilities and removes stale v0.2.0 defaults", (t) => {
  t.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs live in docs/c80-cli/README.md and parity is checked by c80-v98-p4-oracle.test.cjs");
  return;
  const content = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  assert.ok(content.trim().length > 0, "SKILL-template.md must be non-empty");

  const outlineSec = extractMarkdownSection(content, /^##\s+`c80 outline`/, 2);
  const bodySec = extractMarkdownSection(content, /^##\s+`c80 body`/, 2);
  const packSec = extractMarkdownSection(content, /^##\s+`c80 pack`/, 2);
  const shapeSec = extractMarkdownSection(content, /^##\s+`c80 shape`/, 2);
  const callersSec = extractMarkdownSection(content, /^##\s+`c80 callers`/, 2);

  assert.ok(outlineSec, "SKILL-template.md must have a `## `c80 outline`` section");
  assert.ok(bodySec, "SKILL-template.md must have a `## `c80 body`` section");
  assert.ok(packSec, "SKILL-template.md must have a `## `c80 pack`` section");
  assert.ok(shapeSec, "SKILL-template.md must have a `## `c80 shape`` section");
  assert.ok(callersSec, "SKILL-template.md must have a `## `c80 callers`` section");

  const requiredRows = [
    { row: "all 5 LSP languages: Rust", target: content, re: /\bRust\b/ },
    { row: "all 5 LSP languages: Go", target: content, re: /\bGo\b/ },
    { row: "all 5 LSP languages: TypeScript", target: content, re: /\bTypeScript\b/ },
    { row: "all 5 LSP languages: Python", target: content, re: /\bPython\b/ },
    { row: "all 5 LSP languages: C# Roslyn", target: content, re: /C#[\s\S]{0,120}Roslyn|Roslyn[\s\S]{0,120}C#/i },
    { row: "C# roslyn-language-server discovery", target: content, re: /roslyn-language-server/ },
    { row: "C# C80_ROSLYN_BIN env var", target: content, re: /\bC80_ROSLYN_BIN\b/ },
    { row: "C# C80_ROSLYN_DLL env var", target: content, re: /\bC80_ROSLYN_DLL\b/ },
    { row: "C# .slnx topology", target: content, re: /\.slnx\b/ },
    { row: "C# .sln topology", target: content, re: /\.sln\b/ },
    { row: "C# .csproj topology", target: content, re: /\.csproj\b/ },
    {
      row: "C# conservative provenZero: false",
      target: content,
      re: /(?:C#|Roslyn)[\s\S]{0,240}provenZero[\s\S]{0,60}false|provenZero[\s\S]{0,60}false[\s\S]{0,240}(?:C#|Roslyn)/i,
    },
    { row: "outline 2000-token default", target: outlineSec, re: /\b2,?000\b|\b2_000\b/ },
    { row: "outline progressive compaction", target: outlineSec, re: /compact/i },
    { row: "outline --budget 0 unlimited escape", target: outlineSec, re: /--budget\s+0\b/ },
    { row: "body Rust #[cfg] multi-arm variants", target: bodySec, re: /#\[cfg\b/ },
    { row: "body variants documentation", target: bodySec, re: /\bvariants?\b/i },
    { row: "pack 2000-token default", target: packSec, re: /\b2,?000\b|\b2_000\b/ },
    { row: "pack 15-caller default", target: packSec, re: /\b15\b/ },
    { row: "pack --no-tests flag", target: packSec, re: /--no-tests\b/ },
    { row: "callers production-first ordering", target: callersSec, re: /\bproduction\b/i },
    { row: "callers --no-tests flag", target: callersSec, re: /--no-tests\b/ },
    { row: "shape workspace-relative headers", target: shapeSec, re: /\brelative\b/i },
    { row: "shape 2200-token shell-safe default", target: shapeSec, re: /\b2,?200\b/ },
    { row: "c80 stats command documented", target: content, re: /\bc80\s+stats\b/ },
    { row: "c80 stats --actor option", target: content, re: /--actor\b/ },
    { row: "c80 stats --reset option", target: content, re: /--reset\b/ },
    { row: "c80 stats main agent + subagents", target: content, re: /subagent/i },
    { row: "c80 stats in-memory / zero disk", target: content, re: /in[- ]memory/i },
    { row: "30-min idle timeout (30 min)", target: content, re: /\b30[- ]?min/i },
    { row: "30-min idle timeout (1800000 ms)", target: content, re: /\b1,?800,?000\b|\b1_800_000\b/ },
    { row: "C80_IDLE_MS env var", target: content, re: /\bC80_IDLE_MS\b/ },
    { row: "c80 verify verb", target: content, re: /\bc80\s+verify\b/ },
  ];

  for (const item of requiredRows) {
    assert.match(
      item.target,
      item.re,
      `SKILL-template.md missing required v0.3.0 documentation [${item.row}] (pattern ${item.re})`
    );
  }

  const forbiddenStaleRows = [
    {
      row: "stale C# verify-only disclaimer",
      target: content,
      re: /plus\s+zero-LSP\s+`?c80\s+verify`?\s+for\s+C#/i,
    },
    {
      row: "stale outline unlimited default comment",
      target: outlineSec,
      re: /unlimited\s+default/i,
    },
    {
      row: "stale outline default `0` budget",
      target: outlineSec,
      re: /default\s*:?\s*`?0`?,?\s*unlimited/i,
    },
    {
      row: "stale pack default `12000` budget",
      target: packSec,
      re: /default\s*:?\s*`?12,?000`?/i,
    },
    {
      row: "stale pack default `50` max-callers",
      target: packSec,
      re: /default\s*:?\s*`?50`?/i,
    },
    {
      row: "stale shape default `600` budget",
      target: shapeSec,
      re: /default\s*:?\s*`?600`?\b/i,
    },
  ];

  for (const item of forbiddenStaleRows) {
    assert.doesNotMatch(
      item.target,
      item.re,
      `SKILL-template.md must NOT retain stale v0.2.0 text [${item.row}]`
    );
  }
});

test("contract [docs/c80-cli/README.md]: documents all 5 languages, v0.3.0 defaults, c80 stats, 30-min idle, and updated pointer", () => {
  const content = fs.readFileSync(CLI_README_PATH, "utf8");
  assert.ok(content.trim().length > 0, "docs/c80-cli/README.md must be non-empty");

  const outlineSec = extractMarkdownSection(content, /^###\s+`c80 outline`/, 3);
  const bodySec = extractMarkdownSection(content, /^###\s+`c80 body`/, 3);
  const packSec = extractMarkdownSection(content, /^###\s+`c80 pack`/, 3);
  const shapeSec = extractMarkdownSection(content, /^###\s+`c80 shape`/, 3);
  const callersSec = extractMarkdownSection(content, /^###\s+`c80 callers`/, 3);

  assert.ok(outlineSec, "README.md must have a `### `c80 outline`` section");
  assert.ok(bodySec, "README.md must have a `### `c80 body`` section");
  assert.ok(packSec, "README.md must have a `### `c80 pack`` section");
  assert.ok(shapeSec, "README.md must have a `### `c80 shape`` section");
  assert.ok(callersSec, "README.md must have a `### `c80 callers`` section");

  const requiredRows = [
    { row: "5 languages: Rust", target: content, re: /\bRust\b/ },
    { row: "5 languages: Go", target: content, re: /\bGo\b/ },
    { row: "5 languages: TypeScript", target: content, re: /\bTypeScript\b/ },
    { row: "5 languages: Python", target: content, re: /\bPython\b/ },
    { row: "5 languages: C# Roslyn", target: content, re: /C#[\s\S]{0,120}Roslyn|Roslyn[\s\S]{0,120}C#/i },
    { row: "C# Roslyn setup/env reference", target: content, re: /roslyn-language-server|C80_ROSLYN_BIN|C80_ROSLYN_DLL/ },
    { row: "outline 2000-token default", target: outlineSec, re: /\b2,?000\b|\b2_000\b/ },
    { row: "outline compaction", target: outlineSec, re: /compact/i },
    { row: "outline --budget 0", target: outlineSec, re: /--budget\s+0\b/ },
    { row: "body Rust #[cfg] variants", target: bodySec, re: /#\[cfg\b/ },
    { row: "body variants", target: bodySec, re: /\bvariants?\b/i },
    { row: "pack 2000-token default", target: packSec, re: /\b2,?000\b|\b2_000\b/ },
    { row: "pack 15-caller default", target: packSec, re: /\b15\b/ },
    { row: "pack --no-tests", target: packSec, re: /--no-tests\b/ },
    { row: "callers production-first", target: callersSec, re: /\bproduction\b/i },
    { row: "callers --no-tests", target: callersSec, re: /--no-tests\b/ },
    { row: "shape workspace-relative headers", target: shapeSec, re: /\brelative\b/i },
    { row: "shape 2200-token shell-safe default", target: shapeSec, re: /\b2,?200\b/ },
    { row: "c80 stats command", target: content, re: /\bc80\s+stats\b/ },
    { row: "c80 stats in-memory", target: content, re: /in[- ]memory/i },
    { row: "c80 stats subagents", target: content, re: /subagent/i },
    { row: "30-min idle timeout (30 min)", target: content, re: /\b30[- ]?min/i },
    { row: "30-min idle timeout (1800000 ms)", target: content, re: /\b1,?800,?000\b|\b1_800_000\b/ },
    { row: "C80_IDLE_MS env var", target: content, re: /\bC80_IDLE_MS\b/ },
  ];

  for (const item of requiredRows) {
    assert.match(
      item.target,
      item.re,
      `docs/c80-cli/README.md missing required v0.3.0 documentation [${item.row}] (pattern ${item.re})`
    );
  }

  const forbiddenStaleRows = [
    {
      row: "stale C# verify-only headline",
      target: content,
      re: /plus\s+zero-LSP\s+`?verify`?\s+for\s+C#/i,
    },
    {
      row: "stale C# verify-only toolchain bullet",
      target: content,
      re: /\*\*C#\s*\(`c80 verify`\):\*\*/,
    },
    {
      row: "stale outline default --budget 0",
      target: outlineSec,
      re: /Defaults\s+to\s+`--depth 2`\s+and\s+`--budget 0`/i,
    },
    {
      row: "stale pack default --budget 12000",
      target: packSec,
      re: /--budget\s+12,?000\b/i,
    },
    {
      row: "stale pack default --max-callers 50",
      target: packSec,
      re: /--max-callers\s+50\b/i,
    },
    {
      row: "stale shape default 600",
      target: shapeSec,
      re: /default\s*:?\s*`?600`?\b/i,
    },
  ];

  for (const item of forbiddenStaleRows) {
    assert.doesNotMatch(
      item.target,
      item.re,
      `docs/c80-cli/README.md must NOT retain stale v0.2.0 text [${item.row}]`
    );
  }
});

test("contract [docs/cli-roadmap.md]: reflects Session 4A (C# Roslyn) and Session 4B (v0.3.0, benchmark fixes, 30-min idle, c80 stats)", (t) => {
  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const content = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");

  const requiredRows = [
    { row: "Session 4A marker", re: /\b4A\b/ },
    { row: "Session 4A C# Roslyn", re: /C#[\s\S]{0,120}Roslyn|Roslyn[\s\S]{0,120}C#/i },
    { row: "Session 4B marker", re: /\b4B\b/ },
    { row: "v0.3.0 release tag/version", re: /\b0\.3\.0\b/ },
    { row: "outline benchmark fix", re: /\boutline\b/i },
    { row: "body benchmark fix", re: /\bbody\b/i },
    { row: "pack benchmark fix", re: /\bpack\b/i },
    { row: "callers benchmark fix", re: /\bcallers\b/i },
    { row: "30-min idle timeout", re: /\b30[- ]?min/i },
    { row: "c80 stats", re: /\bc80\s+stats\b/ },
  ];

  for (const item of requiredRows) {
    assert.match(
      content,
      item.re,
      `docs/cli-roadmap.md missing required Session 4A/4B coverage [${item.row}] (pattern ${item.re})`
    );
  }
});

test("contract [package.json & stage-cli-pkg.mjs]: pack:cli script wired and stage script refuses unknown flags", () => {
  const rootPkg = JSON.parse(fs.readFileSync(ROOT_PKG_JSON_PATH, "utf8"));
  assert.strictEqual(
    typeof rootPkg.scripts?.["pack:cli"],
    "string",
    "root package.json must define scripts['pack:cli']"
  );
  assert.match(
    rootPkg.scripts["pack:cli"],
    /stage-cli-pkg\.mjs/,
    "pack:cli script must invoke scripts/stage-cli-pkg.mjs"
  );

  // Refusal path: unknown argument fails loudly with non-zero exit code.
  const badRes = spawnSync(process.execPath, [STAGE_SCRIPT, "--not-a-real-flag"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notStrictEqual(badRes.status, 0, "stage-cli-pkg.mjs must reject unknown flags");
});

// ===========================================================================
// 2. Standalone `@utilitydelta/c80@0.3.0` Tarball Packaging & Out-of-Repo Smoke
// ===========================================================================

test("tarball [@utilitydelta/c80@0.3.0]: exact 7 files, zero vscode imports, out-of-repo smoke across TS, Python, multi-actor stats, Rust #[cfg], and C# Roslyn", async (t) => {
  assert.ok(fs.existsSync(STAGE_SCRIPT), `missing ${STAGE_SCRIPT}`);
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const expectedReadme = fs.readFileSync(CLI_README_PATH, "utf8");
  const expectedLicense = fs.readFileSync(LICENSE_PATH, "utf8");

  // Stage into an isolated temp directory (same race-free pattern as v83/v84
  // oracles so parallel `npm run test:unit` never collides on `dist/c80-pkg/`).
  const stageDir = mkTempDir("c80-v85-stage-");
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

  const expectedTgzName = `utilitydelta-c80-${EXPECTED_VERSION}.tgz`;
  const expectedTgzPath = path.join(stageDir, expectedTgzName);
  const actualTgzNames = fs.readdirSync(stageDir).filter((f) => f.endsWith(".tgz")).sort();
  assert.strictEqual(
    actualTgzNames.length,
    1,
    `stage-cli-pkg.mjs must produce exactly 1 tarball in ${stageDir}; found: ${JSON.stringify(actualTgzNames)}`
  );
  const stagedTgzPath = path.join(stageDir, actualTgzNames[0]);

  // Extract strictly outside REPO_ROOT so every subtest below runs against the
  // standalone packaged binary while subtest 2a still enforces the exact
  // `utilitydelta-c80-0.3.0.tgz` filename, version, and metadata contract.
  const installDir = mkTempDir("c80-v85-pkg-");
  assert.ok(!isInsideCanonicalRoot(installDir, REPO_ROOT), "installDir must live outside REPO_ROOT");
  const untar = spawnSync("tar", ["-xzf", stagedTgzPath, "-C", installDir], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(untar.status, 0, `tar extract failed: ${untar.stderr}`);

  const pkgDir = path.join(installDir, "package");
  const packagedBin = path.join(pkgDir, "dist", "c80.cjs");

  // 2a. Tarball filename (utilitydelta-c80-0.3.0.tgz), exact 7 entries, metadata,
  //     file parity, and zero vscode module imports.
  await t.test("tarball filename (0.3.0), exact 7 entries, metadata (5 languages + stats), SKILL/README/LICENSE parity, and zero vscode imports", () => {
    assert.ok(
      fs.existsSync(expectedTgzPath),
      `expected tarball ${expectedTgzName} in ${stageDir}; found: ${JSON.stringify(fs.readdirSync(stageDir))}`
    );

    const tarList = spawnSync("tar", ["-tzf", expectedTgzPath], { encoding: "utf8", timeout: 30000 });
    assert.strictEqual(tarList.status, 0, `tar -tzf failed: ${tarList.stderr}`);
    const actualEntries = (tarList.stdout || "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    assert.deepStrictEqual(
      actualEntries,
      EXPECTED_TARBALL_ENTRIES,
      `tarball ${expectedTgzName} must contain the exact 7 entries`
    );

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
      typeof pkgJson.dependencies?.pyright === "string" && pkgJson.dependencies.pyright.length > 0,
      "extracted package.json must declare pyright dependency"
    );

    assert.strictEqual(typeof pkgJson.description, "string", "package.json description must be string");
    const descChecks = [
      { row: "Rust", re: /\bRust\b/ },
      { row: "Go", re: /\bGo\b/ },
      { row: "TypeScript", re: /\bTypeScript\b/ },
      { row: "Python", re: /\bPython\b/ },
      { row: "C#", re: /C#/ },
      { row: "stats", re: /\bstats\b/i },
    ];
    for (const item of descChecks) {
      assert.match(
        pkgJson.description,
        item.re,
        `staged package.json description must name ${item.row}; got ${JSON.stringify(pkgJson.description)}`
      );
    }

    assert.strictEqual(
      fs.readFileSync(path.join(pkgDir, "SKILL.md"), "utf8"),
      expectedSkill,
      "package/SKILL.md must be byte-for-byte identical to docs/c80-cli/SKILL-template.md"
    );
    assert.strictEqual(
      fs.readFileSync(path.join(pkgDir, "README.md"), "utf8"),
      expectedReadme,
      "package/README.md must be byte-for-byte identical to docs/c80-cli/README.md"
    );
    assert.strictEqual(
      fs.readFileSync(path.join(pkgDir, "LICENSE"), "utf8"),
      expectedLicense,
      "package/LICENSE must be byte-for-byte identical to LICENSE"
    );

    assert.ok(!fs.existsSync(path.join(pkgDir, "src")), "tarball must not include src/");
    assert.ok(!fs.existsSync(path.join(pkgDir, "test")), "tarball must not include test/");
    const distFiles = fs.readdirSync(path.join(pkgDir, "dist")).sort();
    assert.deepStrictEqual(
      distFiles,
      ["c80.cjs", "c80d.cjs", "tsWorker.cjs"],
      "package/dist must contain only the 3 CJS bundles (no .map files)"
    );

    for (const bundleName of distFiles) {
      const code = fs.readFileSync(path.join(pkgDir, "dist", bundleName), "utf8");
      for (const re of VSCODE_MODULE_IMPORT_PATTERNS) {
        assert.doesNotMatch(
          code,
          re,
          `extracted package/dist/${bundleName} must contain zero vscode module imports (matched ${re})`
        );
      }
    }
  });

  // Link local pyright into extracted package's node_modules (simulating npm install of declared dep).
  const repoPyrightDir = path.join(REPO_ROOT, "node_modules", "pyright");
  const hasLinkedPyright = fs.existsSync(repoPyrightDir);
  if (hasLinkedPyright) {
    const pkgNodeModules = path.join(pkgDir, "node_modules");
    fs.mkdirSync(pkgNodeModules, { recursive: true });
    fs.symlinkSync(repoPyrightDir, path.join(pkgNodeModules, "pyright"));
  }

  // 2b. Non-daemon CLI checks & usage refusals via extracted binary outside REPO_ROOT.
  await t.test("extracted c80 --version, skill, stopped stats, and usage refusals spawn zero daemons", async () => {
    const rt = mkRuntimeDir("c80nd-");

    const ver = await runC80(["--version"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: rt,
      timeoutMs: 15000,
    });
    assert.strictEqual(ver.status, 0, ver.stderr);
    assert.strictEqual(ver.stdout, `${EXPECTED_VERSION}\n`);
    assert.strictEqual(ver.stderr, "");

    const ptr = await runC80(["skill", "--pointer"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: rt,
      timeoutMs: 15000,
    });
    assert.strictEqual(ptr.status, 0, ptr.stderr);
    const ptrLines = ptr.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    assert.strictEqual(ptrLines.length, 2, "extracted c80 skill --pointer must be 2 lines");
    assert.ok(ptrLines.every((l) => l.startsWith("- ")), "extracted pointer lines must start with '- '");

    const stoppedStats = await runC80(["stats", "--root", installDir, "--json"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: rt,
      timeoutMs: 15000,
    });
    assert.strictEqual(stoppedStats.status, 0, stoppedStats.stderr);
    assertValidEnvelope(stoppedStats, "extracted stopped stats", "stats");
    assert.strictEqual(stoppedStats.json.ok, true);
    assert.strictEqual(stoppedStats.json.result.running, false);
    assert.strictEqual(stoppedStats.json.result.totalCalls, 0);

    // Refusal paths (exit 2 usage, zero daemon spawn)
    const refusalCases = [
      { row: "stats --since invalid", args: ["stats", "--root", installDir, "--since", "notaduration", "--json"], cmd: "stats" },
      { row: "skill --pointer --install", args: ["skill", "--pointer", "--install", "--json"], cmd: "skill" },
    ];
    for (const row of refusalCases) {
      const res = await runC80(row.args, {
        binPath: packagedBin,
        cwd: installDir,
        runtimeDir: rt,
        timeoutMs: 15000,
      });
      assert.strictEqual(res.status, 2, `${row.row}: must exit 2; got ${res.status} (${res.stdout})`);
      assertValidEnvelope(res, `extracted ${row.row}`, row.cmd);
      assert.strictEqual(res.json.ok, false);
      assert.strictEqual(res.json.error.code, "usage");
    }

    assert.deepStrictEqual(
      fs.readdirSync(rt),
      [],
      "non-daemon commands and usage refusals must NEVER spawn c80d"
    );
  });

  // 2c. Shared isolated TS + Python workspace: TS v0.3.0 fixes, Python smoke,
  //     default idleMs === 1_800_000, and multi-actor `c80 stats` E2E.
  await t.test("extracted c80 on TS + Python workspace: status idleMs=1800000, TS v0.3.0 fixes, Python smoke, and multi-actor stats E2E", async (st) => {
    const ws = mkTempDir("c80-v85-tspy-");
    assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), "TS+Py workspace must live outside REPO_ROOT");

    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
    fs.symlinkSync(
      path.join(REPO_ROOT, "node_modules", "typescript"),
      path.join(ws, "node_modules", "typescript")
    );
    writeFile(
      path.join(ws, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" },
          include: ["src"],
        },
        null,
        2
      )
    );

    const typesTsAbs = path.join(ws, "src", "types.ts");
    writeFile(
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
      ].join("\n")
    );

    // Large synthetic TS file whose unlimited `--budget 0` outline strictly
    // exceeds 10,240 bytes so default progressive compaction MUST activate.
    const bigLines = [];
    for (let i = 1; i <= 45; i += 1) {
      const tag = String(i).padStart(3, "0");
      bigLines.push(
        `/** Detailed domain service ${tag} coordinating ledger validation, serialization, and downstream settlement pipelines for module ${tag}. */`,
        `export class DomainService${tag} {`,
        `  /** Compute primary normalized metric alpha for service ${tag} across buffered window entries. */`,
        `  computeAlpha${tag}(input: number, scale: number): number { return input * scale + ${i}; }`,
        `  /** Compute secondary reconciled metric beta for service ${tag} with deterministic rounding. */`,
        `  computeBeta${tag}(input: number, offset: number): number { return input + offset + ${i}; }`,
        `  /** Summarize active partition state gamma for service ${tag} as a diagnostic string. */`,
        `  summarizeGamma${tag}(label: string, count: number): string { return \`\${label}:\${count}:${tag}\`; }`,
        `  /** Verify boundary invariants delta for service ${tag} before committing transaction state. */`,
        `  verifyDelta${tag}(value: number): boolean { return value >= ${i}; }`,
        `}`,
        ""
      );
    }
    writeFile(path.join(ws, "src", "bigModule.ts"), bigLines.join("\n"));

    const serviceTsAbs = path.join(ws, "src", "service.ts");
    writeFile(
      serviceTsAbs,
      [
        'import type { Order, Receipt } from "./types";',
        "",
        "/** Apply standard tax to cents. */",
        "export function applyTax(cents: number): number {",
        "  return cents + Math.floor(cents * 0.1);",
        "}",
        "",
        "/** Compute a receipt for an incoming order. */",
        "export function computeTotal(order: Order): Receipt {",
        "  const totalCents = applyTax(order.cents);",
        "  return { orderId: order.id, totalCents };",
        "}",
        "",
        "/** Helper invoked exclusively from test suites. */",
        "export function onlyTestedHelper(n: number): number {",
        "  return n * 3;",
        "}",
        "",
      ].join("\n")
    );

    // 18 production callers (> DEFAULT_PACK_MAX_CALLERS = 15) + 3 test callers
    const prodCallerLines = [
      'import { computeTotal } from "./service";',
      'import type { Order, Receipt } from "./types";',
      "",
    ];
    for (let i = 1; i <= 18; i += 1) {
      const idx = String(i).padStart(2, "0");
      prodCallerLines.push(
        `export function runCheckout${idx}(order: Order): Receipt {`,
        `  return computeTotal({ id: order.id + "${idx}", cents: order.cents + ${i} });`,
        `}`,
        ""
      );
    }
    writeFile(path.join(ws, "src", "prodCallers.ts"), prodCallerLines.join("\n"));

    writeFile(
      path.join(ws, "src", "service.test.ts"),
      [
        'import { computeTotal, onlyTestedHelper } from "./service";',
        "",
        "export function testComputeAlpha(): number {",
        '  return computeTotal({ id: "t1", cents: 100 }).totalCents;',
        "}",
        "",
        "export function testComputeBeta(): number {",
        '  return computeTotal({ id: "t2", cents: 200 }).totalCents;',
        "}",
        "",
        "export function testOnlyTestedHelper(): number {",
        "  return onlyTestedHelper(7);",
        "}",
        "",
      ].join("\n")
    );

    const appPyAbs = path.join(ws, "app.py");
    writeFile(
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
        "def render_invoice(inv: Invoice) -> str:",
        '    """Render a full invoice summary."""',
        '    return f"[{inv.id}:{inv.subtotal}]"',
        "",
        "def main() -> str:",
        '    """Production entry point."""',
        '    return render_invoice(Invoice(id="A1", subtotal=42))',
        "",
      ].join("\n")
    );

    writeFile(
      path.join(ws, "test_app.py"),
      [
        "from app import Invoice, render_invoice",
        "",
        "def test_render_invoice() -> None:",
        '    assert render_invoice(Invoice(id="T1", subtotal=10)) == "[T1:10]"',
        "",
      ].join("\n")
    );

    await withRepoDaemon(
      ws,
      async (run) => {
        // Track exact expected actor call counts for multi-actor `c80 stats` verification.
        const expectedActorCalls = {
          "coordinator-main": 0,
          "subagent-ts-01": 0,
          "parallel-alpha": 0,
          "parallel-beta": 0,
          local: 0,
        };
        const recordExpected = (actor) => {
          expectedActorCalls[actor] = (expectedActorCalls[actor] || 0) + 1;
        };

        // 1. Warm as coordinator-main & verify `status --json` default idleMs === 1_800_000.
        const warmRes = await runC80(["warm", "--root", ws, "--lang", "typescript", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: { C80_AGENT_ID: "coordinator-main" },
        });
        snapshotDaemonTree(run);
        assert.strictEqual(warmRes.status, 0, `${warmRes.stdout}\n${warmRes.stderr}`);
        recordExpected("coordinator-main");

        const statusRes = await runC80(["status", "--root", ws, "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(statusRes.status, 0, statusRes.stderr);
        assertValidEnvelope(statusRes, "tarball status", "status");
        assert.strictEqual(statusRes.json.ok, true);
        assert.strictEqual(statusRes.json.result.running, true);
        assert.strictEqual(
          statusRes.json.result.idleMs,
          DEFAULT_IDLE_MS,
          `default daemon idleMs must be ${DEFAULT_IDLE_MS} (30 min), got ${JSON.stringify(statusRes.json.result.idleMs)}`
        );
        const daemonPid = statusRes.json.result.pid;
        assert.ok(Number.isInteger(daemonPid) && daemonPid > 1);

        // 2. TypeScript outline: prove --budget 0 > 10KB, default compact < 10KB with compaction metadata.
        const fullOutlineText = await runC80(
          ["outline", "src/bigModule.ts", "--budget", "0", "--wait-ready", "60000"],
          {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: { C80_AGENT_ID: "coordinator-main" },
          }
        );
        assert.strictEqual(fullOutlineText.status, 0, fullOutlineText.stderr);
        recordExpected("coordinator-main");
        const fullBytes = Buffer.byteLength(fullOutlineText.stdout, "utf8");
        assert.ok(
          fullBytes > SHELL_CAP_BYTES,
          `fixture check: --budget 0 outline of bigModule.ts must exceed ${SHELL_CAP_BYTES}B to prove compaction triggered, got ${fullBytes}B`
        );

        const defaultOutlineText = await runC80(["outline", "src/bigModule.ts"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: { ANTIGRAVITY_CONVERSATION_ID: "subagent-ts-01" },
        });
        assert.strictEqual(defaultOutlineText.status, 0, defaultOutlineText.stderr);
        recordExpected("subagent-ts-01");
        const compactBytes = Buffer.byteLength(defaultOutlineText.stdout, "utf8");
        assert.ok(
          compactBytes < SHELL_CAP_BYTES,
          `default outline text must stay strictly < ${SHELL_CAP_BYTES}B, got ${compactBytes}B`
        );
        assert.match(
          defaultOutlineText.stdout,
          /compacted|--budget 0/i,
          "compacted outline text must include an honest compaction footer"
        );

        const defaultOutlineJson = await runC80(["outline", "src/bigModule.ts", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: { ANTIGRAVITY_CONVERSATION_ID: "subagent-ts-01" },
        });
        assert.strictEqual(defaultOutlineJson.status, 0, defaultOutlineJson.stderr);
        recordExpected("subagent-ts-01");
        assertValidEnvelope(defaultOutlineJson, "tarball TS default outline", "outline");
        assert.strictEqual(defaultOutlineJson.json.ok, true);
        const comp = defaultOutlineJson.json.result.compaction;
        assert.ok(
          comp && typeof comp === "object",
          `large TS file default outline must populate compaction metadata; got ${JSON.stringify(defaultOutlineJson.json.result)}`
        );
        assert.ok(
          VALID_COMPACTION_STAGES.has(comp.stage),
          `compaction.stage invalid: ${JSON.stringify(comp.stage)}`
        );
        assert.strictEqual(comp.budgetTokens, DEFAULT_OUTLINE_BUDGET);

        // 3. TypeScript shape: workspace-relative text header vs canonical absolute JSON definedIn.
        const shapeText = await runC80(["shape", "Order", "--lang", "typescript"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: { ANTIGRAVITY_CONVERSATION_ID: "subagent-ts-01" },
        });
        assert.strictEqual(shapeText.status, 0, shapeText.stderr);
        recordExpected("subagent-ts-01");
        const shapeHeader = shapeText.stdout.split(/\r?\n/)[0] || "";
        assert.match(
          shapeHeader,
          /\bin src\/types\.ts:\d+\b/,
          `shape text header must use workspace-relative path src/types.ts:<line>; got ${JSON.stringify(shapeHeader)}`
        );
        assert.ok(
          !shapeHeader.includes(ws),
          `shape text header must NOT leak raw absolute workspace root ${ws}; got ${JSON.stringify(shapeHeader)}`
        );

        const shapeJson = await runC80(["shape", "Order", "--lang", "typescript", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: { C80_AGENT_ID: "coordinator-main" },
        });
        assert.strictEqual(shapeJson.status, 0, shapeJson.stderr);
        recordExpected("coordinator-main");
        assertValidEnvelope(shapeJson, "tarball TS shape Order", "shape");
        assert.strictEqual(shapeJson.json.ok, true);
        assert.ok(path.isAbsolute(shapeJson.json.result.definedIn), "JSON definedIn must remain absolute");
        assert.strictEqual(fs.realpathSync(shapeJson.json.result.definedIn), fs.realpathSync(typesTsAbs));

        // 4. TypeScript callers: production-first ordering, --no-tests, and epistemic provenZero: false.
        const callersDefault = await runC80(["callers", "src/service.ts::computeTotal", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: { ANTIGRAVITY_CONVERSATION_ID: "subagent-ts-01" },
        });
        assert.strictEqual(callersDefault.status, 0, callersDefault.stderr);
        recordExpected("subagent-ts-01");
        assertValidEnvelope(callersDefault, "tarball TS callers default", "callers");
        const allWsCallers = callersDefault.json.result.callers.filter((c) => c.inWorkspace);
        const firstTestIdx = allWsCallers.findIndex((c) => c.isTest === true);
        const lastProdIdx = allWsCallers.reduce(
          (acc, c, idx) => (c.isTest === false ? idx : acc),
          -1
        );
        assert.ok(lastProdIdx >= 0, "expected >= 1 production caller for computeTotal");
        assert.ok(firstTestIdx >= 0, "expected >= 1 test caller for computeTotal");
        assert.ok(
          lastProdIdx < firstTestIdx,
          `production callers must be sorted strictly ahead of test callers (lastProdIdx=${lastProdIdx}, firstTestIdx=${firstTestIdx})`
        );

        const callersNoTests = await runC80(
          ["callers", "src/service.ts::computeTotal", "--no-tests", "--json"],
          {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: { ANTIGRAVITY_CONVERSATION_ID: "subagent-ts-01" },
          }
        );
        assert.strictEqual(callersNoTests.status, 0, callersNoTests.stderr);
        recordExpected("subagent-ts-01");
        assert.strictEqual(callersNoTests.json.ok, true);
        assert.ok(
          callersNoTests.json.result.filteredTestCount >= 2,
          `expected filteredTestCount >= 2, got ${callersNoTests.json.result.filteredTestCount}`
        );
        assert.strictEqual(callersNoTests.json.result.provenZero, false);
        assert.ok(callersNoTests.json.result.callers.length >= 18);
        assert.ok(
          callersNoTests.json.result.callers.every((c) => c.isTest === false),
          "callers --no-tests must return zero isTest === true entries"
        );

        const onlyTestedNoTests = await runC80(
          ["callers", "src/service.ts::onlyTestedHelper", "--no-tests", "--json"],
          {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: { C80_AGENT_ID: "coordinator-main" },
          }
        );
        assert.strictEqual(onlyTestedNoTests.status, 0, onlyTestedNoTests.stderr);
        recordExpected("coordinator-main");
        assert.strictEqual(onlyTestedNoTests.json.result.callers.length, 0);
        assert.strictEqual(onlyTestedNoTests.json.result.blastCount, 0);
        assert.ok(onlyTestedNoTests.json.result.filteredTestCount >= 1);
        assert.strictEqual(
          onlyTestedNoTests.json.result.provenZero,
          false,
          "excluding test callers via --no-tests must NEVER emit provenZero: true"
        );
        assert.match(
          String(onlyTestedNoTests.json.result.unverifiedReason || ""),
          /--no-tests/,
          "unverifiedReason must name --no-tests exclusion"
        );

        // 5. TypeScript pack: default limitTokens === 2000, maxCallers === 15, --no-tests, refusal on --no-tests --no-callers.
        const packDefault = await runC80(["pack", "src/service.ts::computeTotal", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        }); // default actor => "local"
        assert.strictEqual(packDefault.status, 0, packDefault.stderr);
        recordExpected("local");
        assertValidEnvelope(packDefault, "tarball TS pack default", "pack");
        assert.strictEqual(packDefault.json.ok, true);
        assert.strictEqual(
          packDefault.json.result.budget.limitTokens,
          DEFAULT_PACK_BUDGET,
          `default pack budget.limitTokens must be ${DEFAULT_PACK_BUDGET}`
        );
        assert.ok(
          packDefault.json.result.callers.entries.length <= DEFAULT_PACK_MAX_CALLERS,
          `default pack callers.entries.length must be <= ${DEFAULT_PACK_MAX_CALLERS}, got ${packDefault.json.result.callers.entries.length}`
        );

        const packNoTestsUnlimited = await runC80(
          ["pack", "src/service.ts::computeTotal", "--budget", "0", "--no-tests", "--json"],
          {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: { C80_AGENT_ID: "coordinator-main" },
          }
        );
        assert.strictEqual(packNoTestsUnlimited.status, 0, packNoTestsUnlimited.stderr);
        recordExpected("coordinator-main");
        assert.strictEqual(packNoTestsUnlimited.json.result.budget.limitTokens, null);
        assert.strictEqual(
          packNoTestsUnlimited.json.result.callers.entries.length,
          DEFAULT_PACK_MAX_CALLERS,
          `pack with 18 prod callers and default --max-callers must slice to exact ${DEFAULT_PACK_MAX_CALLERS}`
        );
        assert.strictEqual(packNoTestsUnlimited.json.result.callers.truncated, true);
        assert.ok(packNoTestsUnlimited.json.result.callers.filteredTestCount >= 2);
        assert.ok(
          packNoTestsUnlimited.json.result.callers.entries.every((c) => c.isTest === false)
        );

        // session-v88 Amendment 1: --no-tests --no-callers now warns; use --usages --no-callers for refusal stats check.
        const packConflict = await runC80(
          ["pack", "src/service.ts::computeTotal", "--usages", "--no-callers", "--json"],
          {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: { C80_AGENT_ID: "coordinator-main" },
          }
        );
        assert.strictEqual(packConflict.status, 2, "pack --usages --no-callers must exit 2");
        recordExpected("coordinator-main");
        assert.strictEqual(packConflict.json.ok, false);
        assert.strictEqual(packConflict.json.error.code, "usage");

        // 6. Parallel subagents sharing the same daemon.
        const [parA, parB] = await Promise.all([
          runC80(["body", "src/service.ts::applyTax", "--json"], {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: { C80_AGENT_ID: "parallel-alpha" },
          }),
          runC80(["shape", "Receipt", "--lang", "typescript", "--json"], {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: { ANTIGRAVITY_CONVERSATION_ID: "parallel-beta" },
          }),
        ]);
        assert.strictEqual(parA.status, 0, parA.stderr);
        assert.strictEqual(parB.status, 0, parB.stderr);
        recordExpected("parallel-alpha");
        recordExpected("parallel-beta");

        // 7. Python smoke inside the same extracted tarball + daemon (skip only if pyright absent).
        await st.test("extracted c80 runs Python outline/shape/body/callers --no-tests", async (pt) => {
          if (!hasLinkedPyright && !hasBinary("pyright-langserver")) {
            return pt.skip("pyright unavailable outside repo");
          }

          const pyEnv = { ANTIGRAVITY_CONVERSATION_ID: "subagent-py-01" };
          const pyOut = await runC80(
            ["outline", "app.py", "--exported", "--wait-ready", "60000", "--json"],
            { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envExtra: pyEnv }
          );
          snapshotDaemonTree(run);
          assert.strictEqual(pyOut.status, 0, `${pyOut.stdout}\n${pyOut.stderr}`);
          recordExpected("subagent-py-01");
          const pyNames = new Set(pyOut.json.result.symbols.map((s) => s.name));
          assert.ok(pyNames.has("Invoice") && pyNames.has("render_invoice") && pyNames.has("main"));
          assert.ok(!pyNames.has("_private_helper"));

          const pyShapeText = await runC80(["shape", "Invoice", "--file", "app.py"], {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: pyEnv,
          });
          assert.strictEqual(pyShapeText.status, 0, pyShapeText.stderr);
          recordExpected("subagent-py-01");
          const pyHeader = pyShapeText.stdout.split(/\r?\n/)[0] || "";
          assert.match(pyHeader, /\bin app\.py:\d+\b/);
          assert.ok(!pyHeader.includes(ws), `Python shape text header must be relative; got ${pyHeader}`);

          const pyBody = await runC80(["body", "app.py::render_invoice", "--json"], {
            binPath: packagedBin,
            cwd: ws,
            runtimeDir: run.runtimeDir,
            envExtra: pyEnv,
          });
          assert.strictEqual(pyBody.status, 0, pyBody.stderr);
          recordExpected("subagent-py-01");
          assert.match(pyBody.json.result.body, /def render_invoice/);

          const pyCallers = await runC80(
            ["callers", "app.py::render_invoice", "--no-tests", "--json"],
            { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envExtra: pyEnv }
          );
          assert.strictEqual(pyCallers.status, 0, pyCallers.stderr);
          recordExpected("subagent-py-01");
          assert.strictEqual(pyCallers.json.ok, true);
          assert.ok(pyCallers.json.result.filteredTestCount >= 1);
          assert.ok(pyCallers.json.result.callers.some((c) => c.name === "main" && c.isTest === false));
          assert.ok(pyCallers.json.result.callers.every((c) => c.isTest === false));
        });

        // 8. Multi-actor `c80 stats` E2E verification on the shared daemon.
        const expectedTotal = Object.values(expectedActorCalls).reduce((a, b) => a + b, 0);

        const stats1 = await runC80(["stats", "--root", ws, "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(stats1.status, 0, `${stats1.stdout}\n${stats1.stderr}`);
        assertValidEnvelope(stats1, "tarball stats --json", "stats");
        assert.strictEqual(stats1.json.ok, true);
        const s1 = stats1.json.result;
        assert.strictEqual(s1.running, true);
        assert.strictEqual(s1.pid, daemonPid);
        assert.strictEqual(typeof s1.statsSince, "string");
        assert.strictEqual(
          s1.totalCalls,
          expectedTotal,
          `stats.totalCalls must equal exact recorded calls (${expectedTotal}), got ${s1.totalCalls}; byActor=${JSON.stringify(s1.byActor)}`
        );
        assert.strictEqual(
          s1.okCalls + s1.diagnosticsCalls + s1.errorCalls,
          s1.totalCalls,
          "okCalls + diagnosticsCalls + errorCalls must partition totalCalls"
        );
        assert.strictEqual(s1.errorCalls, 1, "expected 1 recorded usage error (pack --usages --no-callers)");
        assert.strictEqual(s1.byErrorCode.usage, 1);
        assert.ok(
          s1.shellTruncatedCalls >= 1,
          `expected >= 1 shellTruncatedCalls (from --budget 0 bigModule outline), got ${s1.shellTruncatedCalls}`
        );

        // Non-recorded commands must never appear in byCommand.
        for (const nonRecorded of ["stats", "status", "stop", "skill"]) {
          assert.strictEqual(
            s1.byCommand[nonRecorded],
            undefined,
            `non-recorded command "${nonRecorded}" must never appear in stats.byCommand`
          );
        }

        // Exact per-actor attribution.
        for (const [actorId, count] of Object.entries(expectedActorCalls)) {
          assert.ok(
            s1.byActor[actorId],
            `stats.byActor missing expected actor "${actorId}"; got ${JSON.stringify(Object.keys(s1.byActor))}`
          );
          assert.strictEqual(
            s1.byActor[actorId].calls,
            count,
            `stats.byActor["${actorId}"].calls expected ${count}, got ${s1.byActor[actorId].calls}`
          );
        }

        // Querying stats must NOT record itself.
        const stats2 = await runC80(["stats", "--root", ws, "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(stats2.status, 0, stats2.stderr);
        assert.strictEqual(
          stats2.json.result.totalCalls,
          s1.totalCalls,
          "c80 stats must never record itself as a usage event"
        );

        // `--actor` filter isolates one actor cleanly.
        const actorFiltered = await runC80(
          ["stats", "--root", ws, "--actor", "subagent-ts-01", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir }
        );
        assert.strictEqual(actorFiltered.status, 0, actorFiltered.stderr);
        assert.strictEqual(actorFiltered.json.result.totalCalls, expectedActorCalls["subagent-ts-01"]);
        assert.deepStrictEqual(
          Object.keys(actorFiltered.json.result.byActor),
          ["subagent-ts-01"]
        );

        // `--recent 5` returns 5 chronological events.
        const recentRes = await runC80(["stats", "--root", ws, "--recent", "5", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(recentRes.status, 0, recentRes.stderr);
        assert.ok(Array.isArray(recentRes.json.result.recent));
        assert.strictEqual(recentRes.json.result.recent.length, 5);
        for (let i = 1; i < recentRes.json.result.recent.length; i += 1) {
          assert.ok(
            recentRes.json.result.recent[i - 1].ts <= recentRes.json.result.recent[i].ts,
            "recent[] events must be chronological (oldest -> newest)"
          );
        }

        // Compact scannable text output.
        const statsText = await runC80(["stats", "--root", ws], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(statsText.status, 0, statsText.stderr);
        assert.match(statsText.stdout, /coordinator-main/);
        assert.match(statsText.stdout, /subagent-ts-01/);
        assert.match(statsText.stdout, /outline/);

        // Strictly zero stats files persisted on disk.
        assertRuntimeDirHasNoStatsFiles(run.runtimeDir, "tarball stats runtimeDir");
        assertNoStatsFilesInDir(ws, "tarball stats workspace");

        // `--reset` atomically returns pre-reset snapshot & clears state.
        const resetRes = await runC80(["stats", "--root", ws, "--reset", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(resetRes.status, 0, resetRes.stderr);
        assert.strictEqual(resetRes.json.result.reset, true);
        assert.strictEqual(resetRes.json.result.totalCalls, expectedTotal);

        const afterReset = await runC80(["stats", "--root", ws, "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(afterReset.status, 0, afterReset.stderr);
        assert.strictEqual(afterReset.json.result.running, true);
        assert.strictEqual(afterReset.json.result.totalCalls, 0);
        assert.strictEqual(afterReset.json.result.okCalls, 0);
        assert.strictEqual(afterReset.json.result.errorCalls, 0);
        assert.strictEqual(afterReset.json.result.retainedEvents, 0);
        assert.deepStrictEqual(afterReset.json.result.byActor, {});
        assert.deepStrictEqual(afterReset.json.result.byCommand, {});

        // Record one post-reset call, stop daemon, verify clean wipe & zero disk files.
        const postResetCall = await runC80(["shape", "Order", "--lang", "typescript", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: { C80_AGENT_ID: "post-reset" },
        });
        assert.strictEqual(postResetCall.status, 0, postResetCall.stderr);

        await assertCleanStopAndZeroOrphans(run, "tarball-tspy-smoke");

        const afterStopStats = await runC80(["stats", "--root", ws, "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(afterStopStats.status, 0, afterStopStats.stderr);
        assert.strictEqual(afterStopStats.json.result.running, false);
        assert.strictEqual(afterStopStats.json.result.totalCalls, 0);
        assertRuntimeDirHasNoStatsFiles(run.runtimeDir, "tarball stats runtimeDir after stop");
      },
      { binPath: packagedBin, envPath: process.env.PATH || "" }
    );
  });

  // 2d. Rust tarball smoke (isolated crate outside REPO_ROOT): 2-arm #[cfg] body,
  //     deduped workspace-relative shape, callers --no-tests, idleMs === 1_800_000.
  await t.test("extracted c80 on Rust workspace: 2-arm #[cfg] body, deduped relative shape, callers --no-tests, clean stop", async (st) => {
    if (!hasBinary("cargo")) return st.skip("cargo is not on PATH");
    if (!hasBinary("rust-analyzer")) return st.skip("rust-analyzer is not on PATH");

    const ws = mkTempDir("c80-v85-rust-");
    const targetDir = mkTempDir("c80-v85-rust-target-");
    assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), "Rust smoke workspace must live outside REPO_ROOT");

    writeFile(
      path.join(ws, "Cargo.toml"),
      [
        "[package]",
        'name = "cfg_smoke"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        "a = []",
        "",
      ].join("\n")
    );

    const libRsAbs = path.join(ws, "src", "lib.rs");
    writeFile(
      libRsAbs,
      [
        "/// Tracks bounded byte charges.",
        "#[derive(Debug, Clone, PartialEq, Eq)]",
        "pub struct Meter {",
        "    pub limit: usize,",
        "}",
        "",
        "impl Meter {",
        "    /// Peak charge under feature `a`.",
        '    #[cfg(feature = "a")]',
        "    pub fn peak(&self) -> usize {",
        "        self.limit + 1",
        "    }",
        "",
        "    /// Helper separating the two cfg arms so line ranges are non-contiguous.",
        "    pub fn baseline(&self) -> usize {",
        "        self.limit",
        "    }",
        "",
        "    /// Peak charge when feature `a` is off.",
        '    #[cfg(not(feature = "a"))]',
        "    pub fn peak(&self) -> usize {",
        "        self.limit",
        "    }",
        "",
        "    /// Consume bytes from the meter.",
        "    pub fn consume(&self, n: usize) -> usize {",
        "        self.peak().saturating_sub(n)",
        "    }",
        "}",
        "",
        "/// Production caller of Meter::consume.",
        "pub fn prod_use(m: &Meter) -> usize {",
        "    m.consume(1)",
        "}",
        "",
        "#[cfg(test)]",
        "mod tests {",
        "    use super::*;",
        "",
        "    #[test]",
        "    fn test_consume_in_mod() {",
        "        let m = Meter { limit: 10 };",
        "        assert_eq!(m.consume(2), 8);",
        "    }",
        "}",
        "",
      ].join("\n")
    );

    const disk = readDiskInfo(libRsAbs);
    const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };

    await withRepoDaemon(
      ws,
      async (run) => {
        // 2-arm #[cfg] body
        const bodyJson = await runC80(
          ["body", "src/lib.rs::Meter::peak", "--wait-ready", "90000", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envExtra: cargoEnv }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(bodyJson.status, 0, `${bodyJson.stdout}\n${bodyJson.stderr}`);
        assertValidEnvelope(bodyJson, "tarball Rust #[cfg] body", "body");
        assert.strictEqual(bodyJson.json.ok, true);
        const br = bodyJson.json.result;
        assert.ok(Array.isArray(br.variants), `expected variants[] on 2-arm #[cfg] method; got ${JSON.stringify(br)}`);
        assert.strictEqual(br.variants.length, 2, `expected exact 2 variants, got ${br.variants.length}`);
        assertBodyVariantMatchesDisk(br.variants[0], disk, "Rust variant[0]");
        assertBodyVariantMatchesDisk(br.variants[1], disk, "Rust variant[1]");
        assert.ok(
          br.variants[0].endLine < br.variants[1].startLine,
          `variants must be strictly non-contiguous (${br.variants[0].endLine} < ${br.variants[1].startLine})`
        );
        assert.strictEqual(br.startLine, br.variants[0].startLine);
        assert.strictEqual(br.endLine, br.variants[0].endLine);
        assert.strictEqual(br.body, br.variants[0].body);
        assert.strictEqual(
          br.totalSymbolLines,
          br.variants[0].totalSymbolLines + br.variants[1].totalSymbolLines
        );

        const bodyText = await runC80(["body", "src/lib.rs::Meter::peak"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
        });
        assert.strictEqual(bodyText.status, 0, bodyText.stderr);
        assert.match(bodyText.stdout, /2 #\[cfg\] variants/);
        assert.match(bodyText.stdout, /#\[cfg\(feature = "a"\)\]/);
        assert.match(bodyText.stdout, /#\[cfg\(not\(feature = "a"\)\)\]/);

        // Deduped shape + workspace-relative text header
        const shapeJson = await runC80(["shape", "Meter", "--lang", "rust", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
        });
        assert.strictEqual(shapeJson.status, 0, shapeJson.stderr);
        assert.strictEqual(shapeJson.json.ok, true);
        assert.strictEqual(
          countOccurrences(shapeJson.json.result.block, "peak("),
          1,
          `Rust shape Meter must deduplicate #[cfg] method peak to 1 occurrence; block:\n${shapeJson.json.result.block}`
        );

        const shapeText = await runC80(["shape", "Meter", "--lang", "rust"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
        });
        assert.strictEqual(shapeText.status, 0, shapeText.stderr);
        const rustHeader = shapeText.stdout.split(/\r?\n/)[0] || "";
        assert.match(rustHeader, /\bin src\/lib\.rs:\d+\b/);
        assert.ok(!rustHeader.includes(ws), `Rust shape header must be workspace-relative; got ${rustHeader}`);
        assert.strictEqual(countOccurrences(shapeText.stdout, "peak("), 1);

        // Callers --no-tests
        const callersRes = await runC80(
          ["callers", "src/lib.rs::Meter::consume", "--no-tests", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, envExtra: cargoEnv }
        );
        assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
        assert.strictEqual(callersRes.json.ok, true);
        assert.ok(
          callersRes.json.result.filteredTestCount >= 1,
          `expected Rust #[cfg(test)] caller excluded; got ${JSON.stringify(callersRes.json.result)}`
        );
        assert.ok(
          callersRes.json.result.callers.some((c) => c.name === "prod_use" && c.isTest === false),
          `expected prod_use production caller; got ${JSON.stringify(callersRes.json.result.callers)}`
        );
        assert.ok(callersRes.json.result.callers.every((c) => c.isTest === false));

        await assertCleanStopAndZeroOrphans(run, "tarball-rust-smoke");
      },
      { binPath: packagedBin, envPath: process.env.PATH || "", envExtra: cargoEnv }
    );
  });

  // 2e. C# Roslyn tarball smoke (isolated .csproj outside REPO_ROOT): outline,
  //     workspace-relative shape header, callers --no-tests with provenZero: false.
  await t.test("extracted c80 on C# Roslyn workspace: outline, relative shape header, callers --no-tests with provenZero: false, clean stop", async (st) => {
    if (!HOST_DOTNET) return st.skip("dotnet SDK is not installed on this host");
    if (!HOST_ROSLYN) return st.skip("Roslyn language server is not installed on this host");

    const ws = mkTempDir("c80-v85-cs-");
    assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), "C# smoke workspace must live outside REPO_ROOT");

    writeFile(path.join(ws, "PkgSmoke.csproj"), makeSdkCsproj(HOST_DOTNET.tfm));
    const ledgerCsAbs = path.join(ws, "Ledger.cs");
    writeFile(
      ledgerCsAbs,
      [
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
        "",
        "    public long OnlyTested(Entry e) => e.Cents * 2;",
        "}",
        "",
      ].join("\n")
    );
    writeFile(
      path.join(ws, "Tests", "LedgerTests.cs"),
      [
        "namespace PkgSmoke.Tests;",
        "",
        "public sealed class LedgerTests",
        "{",
        "    public long CheckFee()",
        "    {",
        '        var entry = new Entry("acct", 500);',
        "        var ledger = new Ledger();",
        "        return ledger.Fee(entry) + ledger.OnlyTested(entry);",
        "    }",
        "}",
        "",
      ].join("\n")
    );

    await withRepoDaemon(
      ws,
      async (run) => {
        const outlineRes = await runC80(
          ["outline", "Ledger.cs", "--wait-ready", "60000", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir }
        );
        snapshotDaemonTree(run);
        assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
        assertValidEnvelope(outlineRes, "tarball C# outline", "outline");
        assert.strictEqual(outlineRes.json.ok, true);
        assert.strictEqual(outlineRes.json.result.languageId, "csharp");
        assert.ok(
          outlineRes.json.result.symbols.some((s) => s.name === "Ledger" && VALID_OUTLINE_KINDS.has(s.kind))
        );

        const shapeText = await runC80(["shape", "Entry", "--lang", "csharp"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
        });
        assert.strictEqual(shapeText.status, 0, `${shapeText.stdout}\n${shapeText.stderr}`);
        const csHeader = shapeText.stdout.split(/\r?\n/)[0] || "";
        assert.match(
          csHeader,
          /\bin Ledger\.cs:\d+\b/,
          `C# shape text header must use workspace-relative path Ledger.cs:<line>; got ${JSON.stringify(csHeader)}`
        );
        assert.ok(!csHeader.includes(ws), `C# shape text header must not leak absolute path ${ws}`);

        const callersFee = await runC80(
          ["callers", "Ledger.cs::Ledger.Fee", "--no-tests", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir }
        );
        assert.strictEqual(callersFee.status, 0, `${callersFee.stdout}\n${callersFee.stderr}`);
        assert.strictEqual(callersFee.json.ok, true);
        assert.strictEqual(callersFee.json.result.provenZero, false);
        assert.ok(
          callersFee.json.result.filteredTestCount >= 1,
          `C# callers --no-tests must exclude Tests/LedgerTests.cs caller; got ${JSON.stringify(callersFee.json.result)}`
        );
        assert.ok(
          callersFee.json.result.callers.some((c) => c.name.includes("Post") && c.isTest === false),
          `C# callers --no-tests must retain production caller Post; got ${JSON.stringify(callersFee.json.result.callers)}`
        );
        assert.ok(callersFee.json.result.callers.every((c) => c.isTest === false));

        const callersOnlyTested = await runC80(
          ["callers", "Ledger.cs::Ledger.OnlyTested", "--no-tests", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir }
        );
        assert.strictEqual(callersOnlyTested.status, 0, callersOnlyTested.stderr);
        assert.strictEqual(callersOnlyTested.json.ok, true);
        assert.strictEqual(
          callersOnlyTested.json.result.provenZero,
          false,
          "C# callers --no-tests with 0 remaining prod callers must emit provenZero: false"
        );
        assert.strictEqual(callersOnlyTested.json.result.callers.length, 0);

        await assertCleanStopAndZeroOrphans(run, "tarball-csharp-smoke");
      },
      { binPath: packagedBin, envPath: process.env.PATH || "" }
    );
  });
});

// ===========================================================================
// 3. `celeriant-db-v8-lead` Read-Only Live Smoke Probe (all 4 report-v02 fixes)
// ===========================================================================

test("dogfood [celeriant-db-v8-lead / Rust read-only]: sequencer.rs outline < 10KB, BatchLimits::largest_charge 2-arm body, deduped shape, ShardCore::snapshot callers/pack", async (t) => {
  const { dir: celeriantRoot, checked } = locateCeleriantRepo();
  if (!celeriantRoot) {
    return t.skip(`celeriant-db-v8-lead repo absent (checked: ${checked.join(", ")})`);
  }
  if (!hasBinary("cargo")) return t.skip("cargo is not on PATH");
  if (!hasBinary("rust-analyzer")) return t.skip("rust-analyzer is not on PATH");

  const sequencerRel = "celeriant_core/src/shard/sequencer.rs";
  const limitsRel = "celeriant_core/src/shard/limits.rs";
  const limitsAbs = fs.realpathSync(path.join(celeriantRoot, limitsRel));
  const limitsDisk = readDiskInfo(limitsAbs);

  // Snapshot git status before running so we prove STRICT read-only execution.
  const hasGit = fs.existsSync(path.join(celeriantRoot, ".git"));
  const gitBefore = hasGit
    ? spawnSync("git", ["status", "--porcelain"], { cwd: celeriantRoot, encoding: "utf8" }).stdout
    : null;

  // Keep cargo/rust-analyzer build artifacts strictly outside celeriant-db-v8-lead.
  const targetDir = mkTempDir("c80-cel-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };

  await withRepoDaemon(
    celeriantRoot,
    async (run) => {
      // 1. `c80 outline sequencer.rs`: < 10,240 bytes + honest compaction metadata.
      await t.test("1. outline sequencer.rs stays < 10,240B with honest compaction metadata", async () => {
        const textRes = await runC80(["outline", sequencerRel, "--wait-ready", "90000"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 180000,
        });
        snapshotDaemonTree(run);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        const byteLen = Buffer.byteLength(textRes.stdout, "utf8");
        assert.ok(
          byteLen < SHELL_CAP_BYTES,
          `sequencer.rs default outline must be < ${SHELL_CAP_BYTES}B, got ${byteLen}B`
        );
        assert.match(textRes.stdout, /compacted|--budget 0/i);

        const jsonRes = await runC80(["outline", sequencerRel, "--json"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "celeriant outline sequencer.rs", "outline");
        assert.strictEqual(jsonRes.json.ok, true);
        const comp = jsonRes.json.result.compaction;
        assert.ok(comp && typeof comp === "object", "sequencer.rs default outline must report compaction");
        assert.ok(VALID_COMPACTION_STAGES.has(comp.stage), `invalid compaction.stage: ${comp.stage}`);
        assert.strictEqual(comp.budgetTokens, DEFAULT_OUTLINE_BUDGET);
      });

      // 2. `c80 body BatchLimits::largest_charge`: 2 #[cfg] variants with exact non-contiguous real lines.
      await t.test("2. body BatchLimits::largest_charge returns 2 #[cfg] variants with exact non-contiguous real lines", async () => {
        const jsonRes = await runC80(["body", `${limitsRel}::BatchLimits::largest_charge`, "--json"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        snapshotDaemonTree(run);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "celeriant body BatchLimits::largest_charge", "body");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.ok(Array.isArray(r.variants), `expected variants[] on BatchLimits::largest_charge; got ${JSON.stringify(r)}`);
        assert.strictEqual(r.variants.length, 2, `expected exact 2 #[cfg] variants, got ${r.variants.length}`);
        assertBodyVariantMatchesDisk(r.variants[0], limitsDisk, "largest_charge variant[0]");
        assertBodyVariantMatchesDisk(r.variants[1], limitsDisk, "largest_charge variant[1]");
        assert.ok(
          r.variants[0].endLine < r.variants[1].startLine,
          `largest_charge variants must have non-contiguous real lines (${r.variants[0].endLine} < ${r.variants[1].startLine})`
        );
        assert.strictEqual(r.startLine, r.variants[0].startLine);
        assert.strictEqual(r.endLine, r.variants[0].endLine);
        assert.strictEqual(r.body, r.variants[0].body);

        const textRes = await runC80(["body", `${limitsRel}::BatchLimits::largest_charge`], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(textRes.status, 0, textRes.stderr);
        assert.match(textRes.stdout, /2 #\[cfg\] variants/);
      });

      // 3. `c80 shape BatchLimits --lang rust`: workspace-relative header + largest_charge deduped to 1.
      await t.test("3. shape BatchLimits has workspace-relative header and deduplicates largest_charge", async () => {
        const jsonRes = await runC80(["shape", "BatchLimits", "--lang", "rust", "--json"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "celeriant shape BatchLimits", "shape");
        assert.strictEqual(jsonRes.json.ok, true);
        assert.strictEqual(fs.realpathSync(jsonRes.json.result.definedIn), limitsAbs);
        assert.strictEqual(
          countOccurrences(jsonRes.json.result.block, "largest_charge"),
          1,
          `BatchLimits shape must deduplicate largest_charge to 1 occurrence; block:\n${jsonRes.json.result.block}`
        );

        const textRes = await runC80(["shape", "BatchLimits", "--lang", "rust"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(textRes.status, 0, textRes.stderr);
        const header = textRes.stdout.split(/\r?\n/)[0] || "";
        assert.match(
          header,
          /\bin celeriant_core\/src\/shard\/limits\.rs:\d+\b/,
          `BatchLimits text header must be workspace-relative; got ${JSON.stringify(header)}`
        );
        assert.ok(!header.includes(celeriantRoot), "header must not leak raw absolute repo path");
        assert.strictEqual(countOccurrences(textRes.stdout, "largest_charge"), 1);
      });

      // 4. `c80 callers` & `c80 pack` on `ShardCore::snapshot`: high-fan-in + production-first + --no-tests + < 10KB pack.
      await t.test("4. ShardCore::snapshot callers --no-tests & pack --no-tests (< 10KB, limitTokens 2000)", async () => {
        const target = `${sequencerRel}::ShardCore::snapshot`;

        // Default callers: production callers sorted ahead of test callers without tripping N_MAX=500.
        const callersDefault = await runC80(["callers", target, "--json"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(callersDefault.status, 0, `${callersDefault.stdout}\n${callersDefault.stderr}`);
        assertValidEnvelope(callersDefault, "celeriant callers ShardCore::snapshot", "callers");
        assert.strictEqual(callersDefault.json.ok, true);
        const wsEntries = callersDefault.json.result.callers.filter((c) => c.inWorkspace);
        const firstTest = wsEntries.findIndex((c) => c.isTest === true);
        const lastProd = wsEntries.reduce((acc, c, idx) => (c.isTest === false ? idx : acc), -1);
        if (firstTest !== -1 && lastProd !== -1) {
          assert.ok(
            lastProd < firstTest,
            `production callers must sort ahead of test callers (lastProd=${lastProd}, firstTest=${firstTest})`
          );
        }

        // `--no-tests` callers: excludes test callers cleanly without tripping N_MAX=500.
        const callersNoTests = await runC80(["callers", target, "--no-tests", "--json"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(callersNoTests.status, 0, `${callersNoTests.stdout}\n${callersNoTests.stderr}`);
        assertValidEnvelope(callersNoTests, "celeriant callers --no-tests", "callers");
        assert.strictEqual(callersNoTests.json.ok, true);
        assert.ok(
          callersNoTests.json.result.filteredTestCount > 0,
          `ShardCore::snapshot --no-tests must report filteredTestCount > 0; got ${JSON.stringify(callersNoTests.json.result)}`
        );
        assert.doesNotMatch(
          String(callersNoTests.json.result.unverifiedReason || ""),
          /\b500\b/,
          `ShardCore::snapshot must NOT trip N_MAX=500; unverifiedReason=${JSON.stringify(callersNoTests.json.result.unverifiedReason)}`
        );
        assert.ok(
          callersNoTests.json.result.callers.every((c) => c.isTest === false),
          "callers --no-tests must return only non-test callers"
        );

        // `c80 pack --no-tests`: text < 10,240B, limitTokens === 2000.
        const packText = await runC80(["pack", target, "--no-tests"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(packText.status, 0, `${packText.stdout}\n${packText.stderr}`);
        const packBytes = Buffer.byteLength(packText.stdout, "utf8");
        assert.ok(
          packBytes < SHELL_CAP_BYTES,
          `ShardCore::snapshot pack --no-tests must be < ${SHELL_CAP_BYTES}B, got ${packBytes}B`
        );

        const packJson = await runC80(["pack", target, "--no-tests", "--json"], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(packJson.status, 0, `${packJson.stdout}\n${packJson.stderr}`);
        assertValidEnvelope(packJson, "celeriant pack --no-tests", "pack");
        assert.strictEqual(packJson.json.ok, true);
        assert.strictEqual(packJson.json.result.budget.limitTokens, DEFAULT_PACK_BUDGET);
        assert.ok(packJson.json.result.callers.filteredTestCount > 0);
        assert.ok(packJson.json.result.callers.entries.length <= DEFAULT_PACK_MAX_CALLERS);
        assert.ok(packJson.json.result.callers.entries.every((c) => c.isTest === false));
      });

      // 5. Clean stop & zero orphans.
      await t.test("5. c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "celeriant-db-v8-lead");
      });
    },
    { envPath: process.env.PATH || "", envExtra: cargoEnv }
  );

  if (hasGit) {
    const gitAfter = spawnSync("git", ["status", "--porcelain"], {
      cwd: celeriantRoot,
      encoding: "utf8",
    }).stdout;
    assert.strictEqual(
      gitAfter,
      gitBefore,
      "celeriant-db-v8-lead must remain strictly read-only (git status changed!)"
    );
  }
});
