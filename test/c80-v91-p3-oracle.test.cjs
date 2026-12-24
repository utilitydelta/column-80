"use strict";

// Blind Oracle contract tests for session-v91 Phase 3 (`c80` CLI v0.6.0 —
// Docs, Skill, `AGENTS_POINTER`, `v0.6.0` Standalone Tarball Packaging, and
// Live Read-Only Real-Repo Repros across `column-80`, `celeriant-db-v8-lead`,
// `badger`, and `KurrentDB`).
//
// Strictly black-box. Exercises `node dist/c80.cjs`,
// `node scripts/stage-cli-pkg.mjs`, and the unpacked standalone
// `@utilitydelta/c80@0.6.0` tarball strictly via their public CLI, JSON wire
// envelope, and packaging contracts (reading docs, version/skill sources, and
// target workspace source files on disk solely to verify verbatim byte-for-byte
// parity and ground-truth disk lines).
//
// Contract coverage (bound to `session-v91/goal.md` Section 5, Phase 3 item 2,
// Hard Constraints, and Falsification & Exit Criteria):
//   1. `v0.6.0` version & CLI `--help` parity (`src/cli/version.ts`,
//      `--version`, `-v`, `skill --json`, top-level & subcommand `--help`
//      documenting `find`, bare-symbol `--lang`, `outline --match`/`--kind`/
//      `<dir>`, `refs --no-def`, and shell-safe `2200` defaults) with zero
//      daemon spawned.
//   2. Exact 2-line `AGENTS_POINTER` parity across `c80 skill --pointer`,
//      `c80 skill --json`, `src/cli/commands/skill.ts`,
//      `docs/c80-cli/SKILL-template.md`, and `docs/c80-cli/README.md` (with
//      Line 1 mentioning `c80 find` and `c80 outline ... --match`);
//      byte-for-byte `SKILL_MARKDOWN` parity via `c80 skill` & `--install`;
//      full `v0.6.0` documentation in `SKILL-template.md`, `README.md`, and
//      `docs/cli-roadmap.md` (Session 4E `v0.6.0`).
//   3. Standalone `@utilitydelta/c80@0.6.0` tarball packaging (staged into an
//      isolated temp dir via `stage-cli-pkg.mjs --out`, filename
//      `utilitydelta-c80-0.6.0.tgz`, exact 7 entries, `package.json` metadata,
//      file byte parity, non-vacuous AST zero-`vscode` check on all 3 bundles)
//      and out-of-repo `v0.6.0` TS smoke: `find`, bare `body` + `ambiguous-symbol`
//      refusal, batched `body --with-imports` per-file deduplication,
//      `outline --match`/`--kind`/`<dir>`, `refs` `definitionWindow` +
//      `--no-def`, `pack --usages`, `shape`, `stats` (`byCommand.find`), and
//      clean `stop` with zero orphans.
//   4. Live read-only real-repo repros (isolated `C80_RUNTIME_DIR`, `c80 stop`
//      in `finally`, Linux `/proc/<pid>/stat` zombie-aware zero-orphan check,
//      read-only git status assertion):
//      4A. `column-80` (always runs): `find collectUsageWindows`, bare `body
//          collectUsageWindows`, `outline src/cli --exported --depth 1`.
//      4B. `celeriant-db-v8-lead` (skips cleanly only if repo or rust toolchain
//          inaccessible): `shape ShardCore --lang rust --file ...` <= 9,500 B
//          preserving declaration + fields, `pack ...ShardCore::submit_request
//          --no-tests --usages --budget 4000/3000` <= 9,500 B with non-empty
//          usages, `outline sequencer.rs --match "fed|truncate|rewind"` finding
//          nested `impl ShardCore` methods, batched 3-symbol `body lookup.rs
//          --context 2 --with-imports` deduplicated <= 9,500 B.
//      4C. `badger` (skips cleanly only if repo or go toolchain inaccessible):
//          `refs table/table.go::Options::BloomFalsePositive --context 2`
//          emitting `definitionWindow` & `--- definition (table/table.go:` while
//          excluding declaration from `refs`, plus `--no-def` parity.
//      4D. `KurrentDB` (skips cleanly only if repo or dotnet/Roslyn
//          inaccessible): batched `find ClusterVNodeStartup ApiV2Plugin
//          ApiErrors AllSubscription --lang cs --wait-ready 45000` <= 9,500 B
//          resolving all 4 to `.cs` targets.
//
// Run: SKIP_LIVE=1 node --test test/c80-v91-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { fileURLToPath, pathToFileURL } = require("node:url");
const ts = require("typescript");

const EXPECTED_VERSION = "0.11.0";
const SHELL_SAFE_BYTES = 9_500;
const SHELL_CAP_BYTES = 10_240;
const MAX_FIND_SIGNATURE_CHARS = 160;

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const VERSION_TS_PATH = path.join(REPO_ROOT, "src", "cli", "version.ts");
const SKILL_TS_PATH = path.join(REPO_ROOT, "src", "cli", "commands", "skill.ts");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");
const CLI_README_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "README.md");
const CLI_ROADMAP_PATH = path.join(REPO_ROOT, "docs", "cli-roadmap.md");
const LICENSE_PATH = path.join(REPO_ROOT, "LICENSE");

const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const EXPECTED_TARBALL_ENTRIES = [
  "package/LICENSE",
  "package/README.md",
  "package/SKILL.md",
  "package/dist/c80.cjs",
  "package/dist/c80d.cjs",
  "package/dist/tsWorker.cjs",
  "package/package.json",
];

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

function hasBinary(name, envPath = process.env.PATH || "") {
  const dirs = String(envPath || "").split(path.delimiter).filter(Boolean);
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
  return { raw, major: Number(m[1]) };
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
    ...[".vscode", ".vscode-server", ".cursor", ".antigravity"].map((d) => ({
      dir: path.join(os.homedir(), d, "extensions"),
      needsEnvPin: false,
    })),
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
const HOST_DOTNET = probeDotnetSdk();
const HOST_ROSLYN = probeHostRoslyn();

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated temp/runtime dirs & guaranteed zero-orphan reap
// ---------------------------------------------------------------------------

const activeRuns = new Set();
const trackedPids = new Set();
const tempDirs = [];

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

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80v91p3-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  assert.ok(
    path.join(dir, "0".repeat(32) + ".sock").length < 100,
    `socket path under ${dir} must remain < 100 bytes for Unix socket parity`,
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

function listPsEntries() {
  if (process.platform === "win32") return [];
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
  return (
    Boolean(entry) &&
    !entry.stat.startsWith("Z") &&
    !entry.stat.startsWith("X") &&
    !entry.command.includes("<defunct>") &&
    isPidAlive(entry.pid)
  );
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
  if (/\bMSBuild(?:\.exe)?\b/.test(entry.command) && /\/nodemode:\d+/i.test(entry.command)) {
    return false;
  }
  return (
    /Microsoft\.CodeAnalysis\.LanguageServer|roslyn-language-server|tsWorker|pyright|rust-analyzer|gopls|c80d/i.test(
      entry.command,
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

function buildCleanEnv({ envPath = process.env.PATH || "", runtimeDir, envExtra = {} }) {
  const env = { ...process.env, PATH: envPath };
  delete env.C80_IDLE_MS;
  for (const key of ACTOR_ENV_VARS) {
    delete env[key];
  }
  env.C80_AGENT_ID = "v91-p3-oracle";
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
  } = {},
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

function snapshotDaemonTree(run) {
  if (!fs.existsSync(run.repoRoot) || !fs.existsSync(run.runtimeDir)) {
    return { daemonPids: [], childPids: [], runtimeMatches: [] };
  }

  try {
    const res = spawnSync(process.execPath, [run.binPath, "status", "--root", run.repoRoot, "--json"], {
      cwd: run.repoRoot,
      env: buildCleanEnv({
        envPath: run.envPath,
        runtimeDir: run.runtimeDir,
        envExtra: run.envExtra,
      }),
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const env = JSON.parse((res.stdout || "").trim());
      if (env && env.result && Number.isInteger(env.result.pid)) {
        run.daemonPids.add(env.result.pid);
        trackedPids.add(env.result.pid);
      }
    }
  } catch {
    // Best-effort status lookup; pidfile and ps scans run below.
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
      (e) => isLivePsEntry(e) && e.command.includes(run.runtimeDir),
    );
    return { aliveDaemons, aliveChildren, runtimeLeaks };
  };

  let state = check();
  while (
    Date.now() < deadline &&
    (state.aliveDaemons.length > 0 || state.aliveChildren.length > 0 || state.runtimeLeaks.length > 0)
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
      `${label}: expected at least one live c80d PID before stop (proving daemon was running)`,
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
    `${label}: c80 stop must exit 0; stdout=${JSON.stringify(stopRes.stdout)} stderr=${JSON.stringify(stopRes.stderr)}`,
  );
  assertValidEnvelope(stopRes, `${label} stop`, "stop");
  assert.strictEqual(stopRes.json.ok, true, `${label}: stop envelope.ok must be true`);

  const state = await waitForTrackedDead(run, 8000);
  assert.deepStrictEqual(
    state.aliveDaemons,
    [],
    `${label}: live c80d PID(s) survived after c80 stop: ${JSON.stringify(state.aliveDaemons)}`,
  );
  assert.deepStrictEqual(
    state.aliveChildren,
    [],
    `${label}: live child LSP/worker PID(s) survived after c80 stop: ${JSON.stringify(state.aliveChildren)}`,
  );
  assert.deepStrictEqual(
    state.runtimeLeaks,
    [],
    `${label}: process(es) referencing C80_RUNTIME_DIR survived after c80 stop: ${JSON.stringify(state.runtimeLeaks)}`,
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
        // Already exited.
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
  { binPath = C80_BIN, envPath = process.env.PATH || "", envExtra = {} } = {},
) {
  assert.ok(fs.existsSync(binPath), `CLI binary missing at ${binPath} (run npm run build:cli)`);
  const canonicalRepo = fs.realpathSync(repoRoot);
  const runtimeDir = mkRuntimeDir("c80v91p3-");

  const run = {
    binPath,
    envPath,
    envExtra,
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
  for (const dir of listCsLspLogDirs()) {
    if (!preExistingCsLogDirs.has(dir)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Path, verbatim disk-line, byte ceiling, envelope, AST & markdown helpers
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

function canonPath(value, repoRoot) {
  const raw = toPath(value);
  const abs = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function displayRelPath(absPath, repoRoot) {
  return path.relative(canonPath(repoRoot, repoRoot), canonPath(absPath, repoRoot)).split(path.sep).join("/");
}

function isInsideCanonicalRoot(candidatePath, canonicalRoot) {
  const realCandidate = fs.realpathSync(candidatePath);
  return realCandidate === canonicalRoot || realCandidate.startsWith(canonicalRoot + path.sep);
}

function assertShellSafeBytes(text, label, limit = SHELL_SAFE_BYTES) {
  const bytes = Buffer.byteLength(text, "utf8");
  assert.ok(
    bytes <= limit && bytes < SHELL_CAP_BYTES,
    `${label}: output byte size ${bytes} exceeded shell-safe ceiling (${limit} B / < ${SHELL_CAP_BYTES} B)\nfirst 400 chars:\n${text.slice(0, 400)}`,
  );
  return bytes;
}

function readNormalizedDiskLines(absFile) {
  const raw = fs.readFileSync(absFile, "utf8");
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length === 0) return [];
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function sliceDiskLines(absFile, startLine, endLine, label = absFile) {
  const lines = readNormalizedDiskLines(absFile);
  assert.ok(
    Number.isInteger(startLine) && startLine >= 1,
    `${label}: startLine must be integer >= 1, got ${JSON.stringify(startLine)}`,
  );
  assert.ok(
    Number.isInteger(endLine) && endLine >= startLine && endLine <= lines.length,
    `${label}: endLine (${endLine}) out of range [${startLine}, ${lines.length}]`,
  );
  return lines.slice(startLine - 1, endLine).join("\n");
}

function assertVerbatimWindowMatchesDisk(win, workspaceRoot, label) {
  assert.ok(win && typeof win === "object", `${label}: window must be an object`);
  assert.strictEqual(typeof win.file, "string", `${label}: window.file must be string`);
  const absFile = canonPath(win.file, workspaceRoot);
  assert.ok(
    isInsideCanonicalRoot(absFile, workspaceRoot),
    `${label}: window file ${absFile} escaped workspace root ${workspaceRoot}`,
  );
  assert.strictEqual(typeof win.text, "string", `${label}: window.text must be string`);
  const expected = sliceDiskLines(absFile, win.startLine, win.endLine, `${label} (${absFile})`);
  assert.strictEqual(
    win.text,
    expected,
    `${label}: window.text must match exact verbatim disk lines ${win.startLine}..${win.endLine} in ${absFile} byte-for-byte`,
  );
}

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: envelope must be an object`);
  assert.strictEqual(
    res.json.command,
    expectedCommand,
    `${label}: envelope.command must be "${expectedCommand}", got ${JSON.stringify(res.json.command)}`,
  );
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be object`);
  assert.strictEqual(typeof res.json.meta.workspaceRoot, "string", `${label}: meta.workspaceRoot must be string`);
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: meta.warnings must be array`);
}

function assertRuntimeDirHasOnlySocketFiles(runtimeDir, label) {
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
    `${label}: C80_RUNTIME_DIR must hold only socket/pid/lock files (zero stats/index files); found: ${JSON.stringify(entries)}`,
  );
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const next = haystack.indexOf(needle, idx);
    if (next === -1) break;
    count += 1;
    idx = next + needle.length;
  }
  return count;
}

function flattenOutlineSymbols(symbols, parent = null, out = []) {
  if (!Array.isArray(symbols)) return out;
  for (const sym of symbols) {
    out.push({ sym, parent });
    if (Array.isArray(sym.children) && sym.children.length > 0) {
      flattenOutlineSymbols(sym.children, sym, out);
    }
  }
  return out;
}

function assertValidFindEntry(entry, workspaceRoot, label) {
  assert.ok(entry && typeof entry === "object", `${label}: match must be object`);
  assert.strictEqual(typeof entry.symbol, "string", `${label}: symbol must be string`);
  assert.ok(entry.symbol.length > 0, `${label}: symbol must be non-empty`);
  assert.strictEqual(typeof entry.qualifiedName, "string", `${label}: qualifiedName must be string`);
  assert.ok(entry.qualifiedName.length > 0, `${label}: qualifiedName must be non-empty`);
  assert.strictEqual(typeof entry.kind, "string", `${label}: kind must be string`);
  assert.strictEqual(typeof entry.file, "string", `${label}: file must be string`);
  assert.ok(path.isAbsolute(entry.file), `${label}: JSON entry.file must be canonical absolute path, got ${JSON.stringify(entry.file)}`);
  const absFile = canonPath(entry.file, workspaceRoot);
  assert.ok(
    isInsideCanonicalRoot(absFile, workspaceRoot),
    `${label}: entry.file ${absFile} escaped workspace root ${workspaceRoot}`,
  );
  const rel = displayRelPath(absFile, workspaceRoot);
  assert.doesNotMatch(
    rel,
    FORBIDDEN_PATH_SEGMENTS_RE,
    `${label}: entry.file ${rel} must not reside inside excluded directory`,
  );
  assert.ok(Number.isInteger(entry.line) && entry.line >= 1, `${label}: line must be integer >= 1`);
  assert.strictEqual(typeof entry.languageId, "string", `${label}: languageId must be string`);
  assert.strictEqual(typeof entry.signature, "string", `${label}: signature must be string`);
  assert.ok(
    entry.signature.trim().length > 0 && !entry.signature.includes("\n"),
    `${label}: signature must be non-empty single-line string; got ${JSON.stringify(entry.signature)}`,
  );
  assert.ok(
    entry.signature.length <= MAX_FIND_SIGNATURE_CHARS,
    `${label}: signature length (${entry.signature.length}) must be <= ${MAX_FIND_SIGNATURE_CHARS}`,
  );
  assert.strictEqual(typeof entry.isTest, "boolean", `${label}: isTest must be boolean`);
  assert.strictEqual(
    entry.target,
    `${rel}::${entry.qualifiedName}`,
    `${label}: target must be "<relPath>::<qualifiedName>", got ${JSON.stringify(entry.target)}`,
  );
}

function extractMarkdownSection(content, headingRe, level) {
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
      if (headingRe.test(line)) {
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

function extractFirstFencedBlockText(markdownFragment) {
  const m = markdownFragment.match(/```[^\n]*\n([\s\S]*?)```/);
  return m ? m[1].replace(/\r\n/g, "\n").trim() : null;
}

function extractReadmePointerBlockText(readmeContent) {
  const agentsIdx = readmeContent.search(/\bAGENTS\.md\b/);
  if (agentsIdx === -1) return null;
  const after = readmeContent.slice(agentsIdx);
  const fenceRe = /```([^\n]*)\n([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(after)) !== null) {
    const lang = (m[1] || "").trim().toLowerCase();
    if (lang === "bash" || lang === "sh" || lang === "shell") continue;
    return m[2].replace(/\r\n/g, "\n").trim();
  }
  return null;
}

function evalStaticStringExpr(node) {
  if (!node) return null;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return evalStaticStringExpr(node.expression);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalStaticStringExpr(node.left);
    const right = evalStaticStringExpr(node.right);
    return left !== null && right !== null ? left + right : null;
  }
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "join" &&
    ts.isArrayLiteralExpression(node.expression.expression)
  ) {
    const sep = node.arguments.length >= 1 ? evalStaticStringExpr(node.arguments[0]) : ",";
    if (sep === null) return null;
    const parts = [];
    for (const el of node.expression.expression.elements) {
      const text = evalStaticStringExpr(el);
      if (text === null) return null;
      parts.push(text);
    }
    return parts.join(sep);
  }
  return null;
}

function extractAgentsPointerFromSkillTs(skillTsPath) {
  const src = fs.readFileSync(skillTsPath, "utf8");
  const sf = ts.createSourceFile(skillTsPath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = null;
  const visit = (node) => {
    if (found !== null) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "AGENTS_POINTER") {
      found = evalStaticStringExpr(node.initializer);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function assertTwoLineV060PointerContract(rawPointerText, label) {
  assert.strictEqual(typeof rawPointerText, "string", `${label}: pointer must be a string`);
  const normalized = rawPointerText.replace(/\r\n/g, "\n");
  const trimmed = normalized.trim();
  const nonEmptyLines = normalized.split("\n").filter((l) => l.trim().length > 0);
  const lines = trimmed.split("\n");
  assert.strictEqual(
    lines.length,
    2,
    `${label}: AGENTS_POINTER must be EXACTLY 2 non-empty lines (no 3rd line or blank gap), got ${lines.length}: ${JSON.stringify(lines)}`,
  );
  assert.strictEqual(
    nonEmptyLines.length,
    2,
    `${label}: AGENTS_POINTER must emit EXACTLY 2 non-empty lines, got ${nonEmptyLines.length}`,
  );
  assert.ok(lines[0].trim().length > 0 && lines[0].length <= 540, `${label}: line 1 length (${lines[0].length}) out of range`);
  assert.ok(lines[1].trim().length > 0 && lines[1].length <= 540, `${label}: line 2 length (${lines[1].length}) out of range`);

  // Line 1: must mention `c80 find` (unknown filepaths) AND `c80 outline ... --match` alongside core nav verbs.
  for (const re of [
    /\bc80\s+find\b/,
    /\bc80\s+outline\b[^\n]*--match\b/,
    /\bc80\s+shape\b/,
    /\bc80\s+body\b/,
    /\bc80\s+pack\b/,
  ]) {
    assert.match(lines[0], re, `${label}: line 1 must mention ${re}; got ${JSON.stringify(lines[0])}`);
  }
  // Line 2: retains callers, refs, provenZero, verify.
  for (const re of [/\bc80\s+callers\b/, /\bc80\s+refs\b/, /\bprovenZero\b/, /\bc80\s+verify\b/]) {
    assert.match(lines[1], re, `${label}: line 2 must mention ${re}; got ${JSON.stringify(lines[1])}`);
  }
  return trimmed;
}

function assertHelpDocumentsV060Flags(helpStdout, label) {
  const checks = [
    { row: "find synopsis", re: /\bfind\s+<[^>\n]*\.\.\.>/ },
    { row: "find --lang", re: /\bfind\b[^\n]*--lang\b/ },
    { row: "find --kind", re: /\bfind\b[^\n]*--kind\b/ },
    { row: "find --file", re: /\bfind\b[^\n]*--file\b/ },
    { row: "find --budget", re: /\bfind\b[^\n]*--budget\b/ },
    { row: "outline dir target", re: /\boutline\b[^\n]*(?:<file\|dir|<dir)/ },
    { row: "outline --match", re: /\boutline\b[^\n]*--match\b/ },
    { row: "outline --kind", re: /\boutline\b[^\n]*--kind\b/ },
    { row: "refs --no-def", re: /\brefs\b[^\n]*--no-def\b/ },
    { row: "refs --lang", re: /\brefs\b[^\n]*--lang\b/ },
    { row: "body --lang", re: /\bbody\b[^\n]*--lang\b/ },
    { row: "callers --lang", re: /\bcallers\b[^\n]*--lang\b/ },
    {
      row: "--budget 0 unlimited & 2200 default",
      re: /(?:--budget[^\n]*\b0\b[^\n]*unlimited|\b0\s*(?:=|:|-|–|means|for)\s*unlimited\b)/i,
    },
    { row: "2200 default on shape/body", re: /\b2(?:,|_)?200\b/ },
  ];
  for (const { row, re } of checks) {
    assert.match(helpStdout, re, `${label}: missing ${row} (${re}); got:\n${helpStdout}`);
  }
}

function assertRustStructHasDeclarationAndFields(blockText, structName, label) {
  assert.strictEqual(typeof blockText, "string", `${label}: text must be a string`);
  const headRe = new RegExp(`\\bstruct\\s+${structName}\\b`);
  const headMatch = headRe.exec(blockText);
  assert.ok(
    headMatch,
    `${label}: must preserve "struct ${structName}" declaration; got:\n${blockText.slice(0, 1200)}`,
  );
  const openBrace = blockText.indexOf("{", headMatch.index + headMatch[0].length);
  assert.ok(
    openBrace >= 0,
    `${label}: must preserve "struct ${structName} { ... }" body; got:\n${blockText.slice(0, 1200)}`,
  );
  let depth = 0;
  let closeBrace = -1;
  let inLineComment = false;
  for (let i = openBrace; i < blockText.length; i += 1) {
    const ch = blockText[i];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (ch === "/" && blockText[i + 1] === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        closeBrace = i;
        break;
      }
    }
  }
  const body = closeBrace > openBrace ? blockText.slice(openBrace + 1, closeBrace) : blockText.slice(openBrace + 1);
  const fieldLines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("//") && !l.startsWith("#[") && /[A-Za-z_][A-Za-z0-9_]*\s*:\s*[^,\n}]+/.test(l));
  assert.ok(
    fieldLines.length >= 2,
    `${label}: struct ${structName} declaration must preserve struct fields (>= 2 field lines); got body:\n${body.slice(0, 800)}`,
  );
}

// ===========================================================================
// 1. Version `0.6.0` & CLI `--help` Parity (zero daemon spawn)
// ===========================================================================

test("contract [version 0.6.0]: src/cli/version.ts, c80 --version/-v, and c80 skill --json all report 0.6.0 with zero daemon spawn", async () => {
  assert.ok(fs.existsSync(VERSION_TS_PATH), `missing ${VERSION_TS_PATH}`);
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN}`);

  const versionSrc = fs.readFileSync(VERSION_TS_PATH, "utf8");
  const match = versionSrc.match(/export\s+const\s+C80_VERSION\s*=\s*"([^"]+)"/);
  assert.ok(match, "C80_VERSION export must be declared in src/cli/version.ts");
  assert.strictEqual(
    match[1],
    EXPECTED_VERSION,
    `src/cli/version.ts C80_VERSION must be "${EXPECTED_VERSION}", got ${JSON.stringify(match[1])}`,
  );

  const rt = mkRuntimeDir("c80v91ver-");
  for (const flag of ["--version", "-v"]) {
    const res = await runC80([flag], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
    assert.strictEqual(
      res.status,
      0,
      `c80 ${flag} must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`,
    );
    assert.strictEqual(
      res.stdout,
      `${EXPECTED_VERSION}\n`,
      `c80 ${flag} must print "${EXPECTED_VERSION}\\n", got ${JSON.stringify(res.stdout)}`,
    );
    assert.strictEqual(res.stderr, "", `c80 ${flag} must emit empty stderr`);
  }

  const skillJson = await runC80(["skill", "--json"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(skillJson.status, 0, `c80 skill --json stderr=${JSON.stringify(skillJson.stderr)}`);
  assertValidEnvelope(skillJson, "c80 skill --json", "skill");
  assert.strictEqual(skillJson.json.ok, true);
  assert.strictEqual(
    skillJson.json.result.version,
    EXPECTED_VERSION,
    `c80 skill --json result.version must be "${EXPECTED_VERSION}", got ${JSON.stringify(skillJson.json.result.version)}`,
  );
  assert.strictEqual(skillJson.json.result.written, undefined);

  assert.deepStrictEqual(fs.readdirSync(rt), [], "version and skill checks must NEVER spawn c80d");
});

test("contract [CLI --help]: c80 --help and subcommand --help document v0.6.0 flags with zero daemon spawn", async () => {
  const rt = mkRuntimeDir("c80v91hlp-");

  for (const args of [["--help"], ["-h"]]) {
    const res = await runC80(args, { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
    assert.strictEqual(res.status, 0, `c80 ${args.join(" ")} stderr=${JSON.stringify(res.stderr)}`);
    assert.strictEqual(res.stderr, "", `c80 ${args.join(" ")} must emit empty stderr`);
    assertHelpDocumentsV060Flags(res.stdout, `c80 ${args.join(" ")}`);
  }

  for (const cmd of ["find", "outline", "body", "callers", "refs", "pack", "shape"]) {
    const res = await runC80([cmd, "--help"], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
    assert.strictEqual(res.status, 0, `c80 ${cmd} --help must exit 0; stderr=${JSON.stringify(res.stderr)}`);
    assert.strictEqual(res.stderr, "", `c80 ${cmd} --help must emit empty stderr`);
    assertHelpDocumentsV060Flags(res.stdout, `c80 ${cmd} --help`);
  }

  assert.deepStrictEqual(fs.readdirSync(rt), [], "--help invocations must NEVER spawn c80d");
});

// ===========================================================================
// 2. `AGENTS_POINTER`, `SKILL.md`, `README.md`, and `docs/cli-roadmap.md` Parity
// ===========================================================================

test("contract [AGENTS_POINTER & SKILL.md parity]: exact 2-line v0.6.0 pointer identical across CLI, skill.ts, SKILL-template.md, and README.md + byte-for-byte SKILL.md & --install", async () => {
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const readmeContent = fs.readFileSync(CLI_README_PATH, "utf8");
  const rt = mkRuntimeDir("c80v91ptr-");

  // 1. `c80 skill --pointer` exact 2 lines mentioning `c80 find` & `c80 outline ... --match`
  const ptrRes = await runC80(["skill", "--pointer"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(ptrRes.status, 0, `c80 skill --pointer stderr=${JSON.stringify(ptrRes.stderr)}`);
  assert.strictEqual(ptrRes.stderr, "");
  const cliPointer = assertTwoLineV060PointerContract(ptrRes.stdout, "c80 skill --pointer");

  // 2. `c80 skill --json` parity
  const jsonRes = await runC80(["skill", "--json"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(jsonRes.status, 0, jsonRes.stderr);
  assertValidEnvelope(jsonRes, "c80 skill --json", "skill");
  assert.strictEqual(jsonRes.json.ok, true);
  assert.strictEqual(
    jsonRes.json.result.agentsPointer,
    cliPointer,
    "c80 skill --json result.agentsPointer must equal c80 skill --pointer byte-for-byte",
  );
  assert.strictEqual(
    jsonRes.json.result.skillMarkdown,
    expectedSkill,
    "c80 skill --json result.skillMarkdown must match docs/c80-cli/SKILL-template.md byte-for-byte",
  );

  // 3. `src/cli/commands/skill.ts` source parity
  const skillTsPointer = extractAgentsPointerFromSkillTs(SKILL_TS_PATH);
  assert.ok(
    skillTsPointer !== null,
    "must be able to parse exported AGENTS_POINTER constant in src/cli/commands/skill.ts",
  );
  assertTwoLineV060PointerContract(skillTsPointer, "src/cli/commands/skill.ts AGENTS_POINTER");
  assert.strictEqual(
    skillTsPointer.trim(),
    cliPointer,
    "src/cli/commands/skill.ts AGENTS_POINTER must match c80 skill --pointer (rebuild dist if stale)",
  );

  // 4. `docs/c80-cli/SKILL-template.md` fenced pointer block parity
  const pointerSec = extractMarkdownSection(
    expectedSkill,
    /^##\s+2-Line\s+`AGENTS\.md`\s+Pointer\b/i,
    2,
  );
  assert.ok(
    pointerSec,
    "docs/c80-cli/SKILL-template.md must contain a `## 2-Line `AGENTS.md` Pointer` section",
  );
  const templatePointer = extractFirstFencedBlockText(pointerSec);
  assert.ok(
    templatePointer !== null,
    "docs/c80-cli/SKILL-template.md pointer section must contain a fenced block",
  );
  assertTwoLineV060PointerContract(templatePointer, "docs/c80-cli/SKILL-template.md pointer block");
  assert.strictEqual(
    templatePointer,
    cliPointer,
    "docs/c80-cli/SKILL-template.md pointer block must match c80 skill --pointer byte-for-byte",
  );

  // 5. `docs/c80-cli/README.md` fenced pointer block parity
  const readmePointer = extractReadmePointerBlockText(readmeContent);
  assert.ok(
    readmePointer !== null,
    "docs/c80-cli/README.md must contain a fenced AGENTS.md pointer block",
  );
  assertTwoLineV060PointerContract(readmePointer, "docs/c80-cli/README.md pointer block");
  assert.strictEqual(
    readmePointer,
    cliPointer,
    "docs/c80-cli/README.md pointer block must match c80 skill --pointer byte-for-byte",
  );

  // 6. `c80 skill` stdout matches `docs/c80-cli/SKILL-template.md` byte-for-byte
  const plainRes = await runC80(["skill"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(plainRes.status, 0, plainRes.stderr);
  assert.strictEqual(plainRes.stderr, "");
  assert.strictEqual(
    plainRes.stdout,
    expectedSkill,
    "c80 skill stdout must match docs/c80-cli/SKILL-template.md byte-for-byte",
  );

  // 7. `c80 skill --install --dir <tmp>` writes byte-identical SKILL.md files and prints exact pointer
  const installWs = mkTempDir("c80-v91-skill-inst-");
  const instRes = await runC80(["skill", "--install", "--dir", installWs], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(instRes.status, 0, `c80 skill --install stderr=${JSON.stringify(instRes.stderr)}`);
  assert.ok(
    instRes.stdout.includes(cliPointer),
    "c80 skill --install stdout must include the exact 2-line AGENTS_POINTER",
  );
  const claudeSkill = path.join(installWs, ".claude", "skills", "c80", "SKILL.md");
  const agentsSkill = path.join(installWs, ".agents", "skills", "c80", "SKILL.md");
  assert.strictEqual(
    fs.readFileSync(claudeSkill, "utf8"),
    expectedSkill,
    ".claude/skills/c80/SKILL.md must match docs/c80-cli/SKILL-template.md byte-for-byte",
  );
  assert.strictEqual(
    fs.readFileSync(agentsSkill, "utf8"),
    expectedSkill,
    ".agents/skills/c80/SKILL.md must match docs/c80-cli/SKILL-template.md byte-for-byte",
  );

  assert.deepStrictEqual(fs.readdirSync(rt), [], "c80 skill subcommands must spawn zero daemons");
});

test("contract [docs/c80-cli/SKILL-template.md]: documents all v0.6.0 capabilities and removes stale v0.5.0 budget claims", (t) => {
  t.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs live in docs/c80-cli/README.md and parity is checked by c80-v98-p4-oracle.test.cjs");
  return;
  const content = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  assert.ok(content.trim().length > 0, "SKILL-template.md must be non-empty");

  const findSec = extractMarkdownSection(content, /^##\s+`?c80 find`?\b/, 2);
  const outlineSec = extractMarkdownSection(content, /^##\s+`?c80 outline`?\b/, 2);
  const bodySec = extractMarkdownSection(content, /^##\s+`?c80 body`?\b/, 2);
  const packSec = extractMarkdownSection(content, /^##\s+`?c80 pack`?\b/, 2);
  const shapeSec = extractMarkdownSection(content, /^##\s+`?c80 shape`?\b/, 2);
  const callersSec = extractMarkdownSection(content, /^##\s+`?c80 callers`?\b/, 2);
  const refsSec = extractMarkdownSection(content, /^##\s+`?c80 refs`?\b/, 2);

  assert.ok(findSec, "SKILL-template.md must have a `## `c80 find`` section");
  assert.ok(outlineSec, "SKILL-template.md must have a `## `c80 outline`` section");
  assert.ok(bodySec, "SKILL-template.md must have a `## `c80 body`` section");
  assert.ok(packSec, "SKILL-template.md must have a `## `c80 pack`` section");
  assert.ok(shapeSec, "SKILL-template.md must have a `## `c80 shape`` section");
  assert.ok(callersSec, "SKILL-template.md must have a `## `c80 callers`` section");
  assert.ok(refsSec, "SKILL-template.md must have a `## `c80 refs`` section");

  const requiredRows = [
    // 1. `c80 find <query...>`
    { row: "find documents multi-query syntax", target: findSec, re: /\bc80\s+find\s+<(?:query|symbol)\.\.\.>/i },
    { row: "find documents --lang", target: findSec, re: /--lang\b/ },
    { row: "find documents --kind", target: findSec, re: /--kind\b/ },
    { row: "find documents --file", target: findSec, re: /--file\b/ },
    { row: "find documents batching", target: findSec, re: /\bbatch(?:ed|ing)?\b/i },
    { row: "find documents workspace-only filtering", target: findSec, re: /workspace[- ]?only|inside\s+the\s+(?:canonical\s+)?workspace/i },
    { row: "find documents 2000-token shell-safe default", target: findSec, re: /\b2(?:,|_)?000\b/ },
    { row: "find documents < 10 KB / shell-safe ceiling", target: findSec, re: /10\s*KB|9\.5\s*KB|9(?:,|_)?500\s*B|shell[- ]?safe/i },

    // 2. Bare-symbol targets on `body` / `callers` / `refs`
    { row: "body documents bare-symbol targets", target: bodySec, re: /\bbare[- ]?symbol|without\s+(?:a\s+)?file\s*path/i },
    { row: "body documents --lang for bare symbols", target: bodySec, re: /--lang\b/ },
    { row: "body documents ambiguous-symbol refusal", target: bodySec, re: /\bambiguous-symbol\b/ },
    { row: "callers documents bare-symbol targets", target: callersSec, re: /\bbare[- ]?symbol|without\s+(?:a\s+)?file\s*path/i },
    { row: "callers documents --lang for bare symbols", target: callersSec, re: /--lang\b/ },
    { row: "callers documents ambiguous-symbol refusal", target: callersSec, re: /\bambiguous-symbol\b/ },
    { row: "refs documents bare-symbol targets", target: refsSec, re: /\bbare[- ]?symbol|without\s+(?:a\s+)?file\s*path/i },
    { row: "refs documents --lang for bare symbols", target: refsSec, re: /--lang\b/ },
    { row: "refs documents ambiguous-symbol refusal", target: refsSec, re: /\bambiguous-symbol\b/ },

    // 3. `c80 outline` `--match`, `--kind`, and `<dir>` directory mode
    { row: "outline documents --match", target: outlineSec, re: /--match\b/ },
    { row: "outline documents --kind", target: outlineSec, re: /--kind\b/ },
    { row: "outline documents <dir> directory mode", target: outlineSec, re: /<dir|<file\|dir|\bdirector(?:y|ies)\b/i },

    // 4. `c80 refs` `definitionWindow` and `--no-def`
    { row: "refs documents definitionWindow", target: refsSec, re: /\bdefinitionWindow\b/ },
    { row: "refs documents --no-def", target: refsSec, re: /--no-def\b/ },

    // 5. Shell-safe default budgets (`2200` on `shape` & `body`, `pack --usages` reservation, batched `body --with-imports` dedupe)
    { row: "shape documents 2200-token default", target: shapeSec, re: /\b2(?:,|_)?200\b/ },
    { row: "shape retains --budget 0 unlimited", target: shapeSec, re: /--budget\s+0[\s\S]{0,80}unlimited|0`?\s*(?:=|:|-|–|for|means)?\s*unlimited/i },
    { row: "body documents 2200-token default", target: bodySec, re: /\b2(?:,|_)?200\b/ },
    { row: "body retains --budget 0 unlimited", target: bodySec, re: /--budget\s+0[\s\S]{0,80}unlimited|0`?\s*(?:=|:|-|–|for|means)?\s*unlimited/i },
    { row: "body documents batched --with-imports per-file deduplication", target: bodySec, re: /dedup(?:licat(?:e|ed|es|ion))?|shown above|importsDeduped/i },
    {
      row: "pack documents --usages budget reservation",
      target: packSec,
      re: /reserv(?:e|ed|es|ing|ation)|protect(?:ed|ing|s)?|ahead\s+of\s+`?shapes`?|cannot\s+starve|never\s+starve|starv(?:e|ing)/i,
    },
    { row: "pack documents shell-safe ceiling", target: packSec, re: /9(?:,|_)?500\s*B|9\.5\s*KB|10\s*KB|shell[- ]?safe/i },
  ];

  for (const item of requiredRows) {
    assert.match(
      item.target,
      item.re,
      `SKILL-template.md missing required v0.6.0 documentation [${item.row}] (pattern ${item.re})`,
    );
  }

  // Factually stale v0.5.0 default budget claims must be updated.
  assert.doesNotMatch(
    shapeSec,
    /single-type\s+default(?:\s+`?--budget`?\s+is)?\s+`?4(?:,|_)?000`?/i,
    "SKILL-template.md shape section must NOT retain stale v0.5.0 single-type 4000-token default claim",
  );
  assert.doesNotMatch(
    bodySec,
    /`?--budget(?:\s+<tokens>)?`?\s+defaults?\s+to\s+`?0`?/i,
    "SKILL-template.md body section must NOT retain stale v0.5.0 `--budget` defaults to 0 claim",
  );
});

test("contract [docs/c80-cli/README.md]: documents all v0.6.0 capabilities and removes stale v0.5.0 budget claims", () => {
  const content = fs.readFileSync(CLI_README_PATH, "utf8");
  assert.ok(content.trim().length > 0, "docs/c80-cli/README.md must be non-empty");

  const findSec = extractMarkdownSection(content, /^###\s+`?c80 find`?\b/, 3);
  const outlineSec = extractMarkdownSection(content, /^###\s+`?c80 outline`?\b/, 3);
  const bodySec = extractMarkdownSection(content, /^###\s+`?c80 body`?\b/, 3);
  const packSec = extractMarkdownSection(content, /^###\s+`?c80 pack`?\b/, 3);
  const shapeSec = extractMarkdownSection(content, /^###\s+`?c80 shape`?\b/, 3);
  const callersSec = extractMarkdownSection(content, /^###\s+`?c80 callers`?\b/, 3);
  const refsSec = extractMarkdownSection(content, /^###\s+`?c80 refs`?\b/, 3);

  assert.ok(findSec, "README.md must have a `### `c80 find`` section");
  assert.ok(outlineSec, "README.md must have a `### `c80 outline`` section");
  assert.ok(bodySec, "README.md must have a `### `c80 body`` section");
  assert.ok(packSec, "README.md must have a `### `c80 pack`` section");
  assert.ok(shapeSec, "README.md must have a `### `c80 shape`` section");
  assert.ok(callersSec, "README.md must have a `### `c80 callers`` section");
  assert.ok(refsSec, "README.md must have a `### `c80 refs`` section");

  const requiredRows = [
    // 1. `c80 find <query...>`
    { row: "find documents command", target: findSec, re: /\bc80\s+find\b/ },
    { row: "find documents --lang", target: findSec, re: /--lang\b/ },
    { row: "find documents --kind", target: findSec, re: /--kind\b/ },
    { row: "find documents --file", target: findSec, re: /--file\b/ },
    { row: "find documents batching", target: findSec, re: /\bbatch(?:ed|ing)?\b|<query\.\.\.>|<symbol\.\.\.>/i },
    { row: "find documents workspace-only filtering", target: findSec, re: /workspace[- ]?only|inside\s+the\s+(?:canonical\s+)?workspace/i },
    { row: "find documents 2000-token default", target: findSec, re: /\b2(?:,|_)?000\b/ },
    { row: "find documents < 10 KB / shell-safe ceiling", target: findSec, re: /10\s*KB|9\.5\s*KB|9(?:,|_)?500\s*B|shell[- ]?safe/i },

    // 2. Bare-symbol targets on `body` / `callers` / `refs`
    { row: "body documents bare-symbol targets", target: bodySec, re: /\bbare[- ]?symbol|without\s+(?:a\s+)?file\s*path/i },
    { row: "body documents --lang", target: bodySec, re: /--lang\b/ },
    { row: "body documents ambiguous-symbol refusal", target: bodySec, re: /\bambiguous-symbol\b/ },
    { row: "callers documents bare-symbol targets", target: callersSec, re: /\bbare[- ]?symbol|without\s+(?:a\s+)?file\s*path/i },
    { row: "callers documents --lang", target: callersSec, re: /--lang\b/ },
    { row: "callers documents ambiguous-symbol refusal", target: callersSec, re: /\bambiguous-symbol\b/ },
    { row: "refs documents bare-symbol targets", target: refsSec, re: /\bbare[- ]?symbol|without\s+(?:a\s+)?file\s*path/i },
    { row: "refs documents --lang", target: refsSec, re: /--lang\b/ },
    { row: "refs documents ambiguous-symbol refusal", target: refsSec, re: /\bambiguous-symbol\b/ },

    // 3. `c80 outline` `--match`, `--kind`, and `<dir>` directory mode
    { row: "outline documents --match", target: outlineSec, re: /--match\b/ },
    { row: "outline documents --kind", target: outlineSec, re: /--kind\b/ },
    { row: "outline documents <dir> directory mode", target: outlineSec, re: /<dir|<file\|dir|\bdirector(?:y|ies)\b/i },

    // 4. `c80 refs` `definitionWindow` and `--no-def`
    { row: "refs documents definitionWindow", target: refsSec, re: /\bdefinitionWindow\b/ },
    { row: "refs documents --no-def", target: refsSec, re: /--no-def\b/ },

    // 5. Shell-safe default budgets
    { row: "shape documents 2200-token default", target: shapeSec, re: /\b2(?:,|_)?200\b/ },
    { row: "shape retains --budget 0 unlimited", target: shapeSec, re: /--budget\s+0[\s\S]{0,80}unlimited|0`?\s*(?:=|:|-|–|for|means)?\s*unlimited/i },
    { row: "body documents 2200-token default", target: bodySec, re: /\b2(?:,|_)?200\b/ },
    { row: "body retains --budget 0 unlimited", target: bodySec, re: /--budget\s+0[\s\S]{0,80}unlimited|0`?\s*(?:=|:|-|–|for|means)?\s*unlimited/i },
    { row: "body documents batched --with-imports per-file deduplication", target: bodySec, re: /dedup(?:licat(?:e|ed|es|ion))?|shown above|importsDeduped/i },
    {
      row: "pack documents --usages budget reservation",
      target: packSec,
      re: /reserv(?:e|ed|es|ing|ation)|protect(?:ed|ing|s)?|ahead\s+of\s+`?shapes`?|cannot\s+starve|never\s+starve|starv(?:e|ing)/i,
    },
    { row: "pack documents shell-safe ceiling", target: packSec, re: /9(?:,|_)?500\s*B|9\.5\s*KB|10\s*KB|shell[- ]?safe/i },
  ];

  for (const item of requiredRows) {
    assert.match(
      item.target,
      item.re,
      `docs/c80-cli/README.md missing required v0.6.0 documentation [${item.row}] (pattern ${item.re})`,
    );
  }

  assert.doesNotMatch(
    shapeSec,
    /single-type\s+default(?:\s+`?--budget`?\s+is)?\s+`?4(?:,|_)?000`?/i,
    "docs/c80-cli/README.md shape section must NOT retain stale v0.5.0 single-type 4000-token default claim",
  );
  assert.doesNotMatch(
    bodySec,
    /Defaults\s+to\b[^\n]*`?--budget\s+0`?|`?--budget(?:\s+<tokens>)?`?\s+defaults?\s+to\s+`?0`?/i,
    "docs/c80-cli/README.md body section must NOT retain stale v0.5.0 unlimited `--budget 0` default claim",
  );
});

test("contract [docs/cli-roadmap.md]: documents Session 4E (v0.6.0) alongside completed Session 4D (v0.5.0)", (t) => {
  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const content = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");

  // Session 4D (`v0.5.0`) remains Done.
  const row4d = content.split(/\r?\n/).find((line) => /^\|\s*\*\*4D\b/.test(line));
  assert.ok(row4d, "docs/cli-roadmap.md overview table must keep Session 4D row");
  assert.match(row4d, /\bv?0\.5\.0\b/, `Session 4D row must reference v0.5.0: ${row4d}`);
  assert.match(row4d, /\bDone\b/i, `Session 4D row must remain Done: ${row4d}`);

  // Session 4E (`v0.6.0`) in overview table and section.
  const row4e = content.split(/\r?\n/).find((line) => /^\|\s*\*\*4E\b/.test(line));
  assert.ok(row4e, "docs/cli-roadmap.md overview table must have a Session 4E row");
  assert.match(row4e, /\bv?0\.6\.0\b/, `Session 4E table row must reference v0.6.0: ${row4e}`);
  assert.doesNotMatch(
    row4e,
    /\bDeferred\b/i,
    `Session 4E table row must represent v0.6.0 (not Deferred MCP): ${row4e}`,
  );

  const sec4e = extractMarkdownSection(content, /^##\s+Session\s+4E\b/i, 2);
  assert.ok(sec4e, "docs/cli-roadmap.md must have a `## Session 4E` section");
  const combined4e = `${row4e}\n${sec4e}`;

  const required4eRows = [
    { row: "v0.6.0 version", re: /\bv?0\.6\.0\b/ },
    { row: "session-v91/goal.md reference", re: /session-v91\/goal\.md/ },
    { row: "c80 find discovery", re: /\bc80\s+find\b/ },
    { row: "bare-symbol targets", re: /bare[- ]?symbol/i },
    { row: "outline --match / --kind", re: /--match\b/ },
    { row: "outline directory mode", re: /\bdirector(?:y|ies)\b|<dir/i },
    { row: "refs definitionWindow / --no-def", re: /definitionWindow|--no-def/i },
    { row: "shell-safe budgeting (pack --usages / 2200 / body --with-imports dedupe)", re: /--usages\b|2(?:,|_)?200|dedup|--with-imports/i },
  ];

  for (const item of required4eRows) {
    assert.match(
      combined4e,
      item.re,
      `docs/cli-roadmap.md Session 4E missing required v0.6.0 coverage [${item.row}] (pattern ${item.re})`,
    );
  }
});

// ===========================================================================
// 3. Standalone `@utilitydelta/c80@0.6.0` Tarball Packaging & Out-of-Repo Smoke
// ===========================================================================

test("tarball [@utilitydelta/c80@0.6.0]: exact 7 files, zero vscode imports, and out-of-repo v0.6.0 smoke", async (t) => {
  assert.ok(fs.existsSync(STAGE_SCRIPT), `missing ${STAGE_SCRIPT}`);
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const expectedReadme = fs.readFileSync(CLI_README_PATH, "utf8");
  const expectedLicense = fs.readFileSync(LICENSE_PATH, "utf8");

  // Stage strictly into an isolated temp dir so parallel tests never pollute repo root.
  const stageDir = mkTempDir("c80-v91-stage-");
  const stageRes = spawnSync(process.execPath, [STAGE_SCRIPT, "--out", stageDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.strictEqual(
    stageRes.status,
    0,
    `stage-cli-pkg.mjs failed (exit ${stageRes.status}):\nstdout=${stageRes.stdout}\nstderr=${stageRes.stderr}`,
  );

  const actualTgzNames = fs.readdirSync(stageDir).filter((f) => f.endsWith(".tgz")).sort();
  assert.strictEqual(
    actualTgzNames.length,
    1,
    `stage-cli-pkg.mjs must produce exactly 1 tarball in ${stageDir}; found: ${JSON.stringify(actualTgzNames)}`,
  );
  const stagedTgzPath = path.join(stageDir, actualTgzNames[0]);

  // Extract strictly outside REPO_ROOT so every runtime check drives the standalone package.
  const installDir = mkTempDir("c80-v91-pkg-");
  assert.ok(!isInsideCanonicalRoot(installDir, REPO_ROOT), "installDir must live outside REPO_ROOT");
  const untar = spawnSync("tar", ["-xzf", stagedTgzPath, "-C", installDir], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(untar.status, 0, `tar extract failed: ${untar.stderr}`);

  const pkgDir = path.join(installDir, "package");
  const packagedBin = path.join(pkgDir, "dist", "c80.cjs");

  // Symlink repo pyright into extracted package/node_modules/pyright (simulating npm dep install).
  const pkgNodeModules = path.join(pkgDir, "node_modules");
  fs.mkdirSync(pkgNodeModules, { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules", "pyright"),
    path.join(pkgNodeModules, "pyright"),
  );

  // 3a. Tarball filename (`utilitydelta-c80-0.6.0.tgz`) and package.json metadata.
  await t.test("3a. tarball filename (utilitydelta-c80-0.6.0.tgz) and package.json metadata", () => {
    const expectedTgzName = `utilitydelta-c80-${EXPECTED_VERSION}.tgz`;
    assert.strictEqual(
      actualTgzNames[0],
      expectedTgzName,
      `expected tarball filename "${expectedTgzName}", got ${JSON.stringify(actualTgzNames[0])}`,
    );
    assert.ok(fs.existsSync(path.join(stageDir, expectedTgzName)), `missing ${expectedTgzName}`);

    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    assert.strictEqual(pkgJson.name, "@utilitydelta/c80");
    assert.strictEqual(pkgJson.version, EXPECTED_VERSION);
    assert.strictEqual(pkgJson.bin?.c80, "dist/c80.cjs");
    assert.strictEqual(pkgJson.engines?.node, ">=22");
    assert.strictEqual(pkgJson.engines?.vscode, undefined, "packaged package.json must not declare engines.vscode");
    assert.strictEqual(pkgJson.contributes, undefined, "packaged package.json must not carry VS Code contributes");
    assert.strictEqual(pkgJson.activationEvents, undefined);
    assert.strictEqual(pkgJson.main, undefined);
    assert.ok(
      typeof pkgJson.dependencies?.pyright === "string" && pkgJson.dependencies.pyright.length > 0,
      "packaged package.json must keep pyright dependency",
    );
    assert.strictEqual(typeof pkgJson.description, "string");
    assert.ok(pkgJson.description.trim().length > 0, "packaged package.json description must be non-empty");
    assert.doesNotMatch(pkgJson.description, /\bvscode\b/i, "packaged package.json description must not mention vscode");
    assert.ok(
      Array.isArray(pkgJson.keywords) &&
        pkgJson.keywords.length > 0 &&
        pkgJson.keywords.every((k) => typeof k === "string" && !/\bvscode\b/i.test(k)),
      `packaged package.json keywords must be clean strings without vscode; got ${JSON.stringify(pkgJson.keywords)}`,
    );
  });

  // 3b. Exact 7 tarball entries, SKILL/README/LICENSE byte parity, and AST zero-vscode check on all 3 bundles.
  await t.test("3b. exact 7 tarball entries, SKILL/README/LICENSE byte parity, and AST zero-vscode check", async () => {
    const tarList = spawnSync("tar", ["-tzf", stagedTgzPath], { encoding: "utf8", timeout: 30000 });
    assert.strictEqual(tarList.status, 0, `tar -tzf failed: ${tarList.stderr}`);
    const actualEntries = (tarList.stdout || "").trim().split(/\r?\n/).filter(Boolean).sort();
    assert.deepStrictEqual(
      actualEntries,
      [...EXPECTED_TARBALL_ENTRIES].sort(),
      "tarball entries must match exact 7-file contract",
    );

    assert.strictEqual(
      fs.readFileSync(path.join(pkgDir, "SKILL.md"), "utf8"),
      expectedSkill,
      "package/SKILL.md must match docs/c80-cli/SKILL-template.md byte-for-byte",
    );
    assert.strictEqual(
      fs.readFileSync(path.join(pkgDir, "README.md"), "utf8"),
      expectedReadme,
      "package/README.md must match docs/c80-cli/README.md byte-for-byte",
    );
    assert.strictEqual(
      fs.readFileSync(path.join(pkgDir, "LICENSE"), "utf8"),
      expectedLicense,
      "package/LICENSE must match LICENSE byte-for-byte",
    );

    const stageMod = await import(pathToFileURL(STAGE_SCRIPT).href);
    assert.strictEqual(
      typeof stageMod.assertZeroVscodeCodeRefs,
      "function",
      "scripts/stage-cli-pkg.mjs must export assertZeroVscodeCodeRefs",
    );

    // Non-vacuous self-check: canary file with real `require("vscode")` MUST throw.
    const canaryFile = path.join(mkTempDir("c80-v91-canary-"), "bad.cjs");
    fs.writeFileSync(canaryFile, 'const v = require("vscode"); module.exports = v;\n', "utf8");
    assert.throws(
      () => stageMod.assertZeroVscodeCodeRefs(canaryFile),
      /vscode/i,
      "assertZeroVscodeCodeRefs must reject a real require('vscode') import",
    );

    for (const bundleName of ["c80.cjs", "c80d.cjs", "tsWorker.cjs"]) {
      const bundlePath = path.join(pkgDir, "dist", bundleName);
      assert.ok(fs.existsSync(bundlePath), `missing packaged bundle ${bundlePath}`);
      stageMod.assertZeroVscodeCodeRefs(bundlePath);
    }
  });

  // 3c. Packaged CLI zero-daemon `--version` (`0.6.0`), `skill --pointer`, `skill`, and `--help`.
  await t.test("3c. packaged c80 --version (0.6.0), skill --pointer, skill, and --help spawn zero daemon", async () => {
    const rt = mkRuntimeDir("c80v91pkg0-");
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
    assertTwoLineV060PointerContract(ptr.stdout, "packaged c80 skill --pointer");

    const sk = await runC80(["skill"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: rt,
      timeoutMs: 15000,
    });
    assert.strictEqual(sk.status, 0, sk.stderr);
    assert.strictEqual(sk.stdout, expectedSkill, "packaged c80 skill must match SKILL-template.md byte-for-byte");

    const hlp = await runC80(["--help"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: rt,
      timeoutMs: 15000,
    });
    assert.strictEqual(hlp.status, 0, hlp.stderr);
    assertHelpDocumentsV060Flags(hlp.stdout, "packaged c80 --help");

    assert.deepStrictEqual(fs.readdirSync(rt), [], "packaged --version / skill / --help must not spawn c80d");
  });

  // 3d. Packaged CLI out-of-repo v0.6.0 smoke against an isolated TS workspace strictly outside REPO_ROOT.
  await t.test("3d. packaged c80 out-of-repo v0.6.0 TS smoke: find, bare body & ambiguity, batched body --with-imports dedupe, outline --match/--kind/<dir>, refs definitionWindow/--no-def, pack --usages, shape, stats (byCommand.find), clean stop", async () => {
    const ws = mkTempDir("c80-v91-ws-");
    assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), "smoke workspace must live outside REPO_ROOT");

    fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
    fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"));
    // External dependency symbol that MUST be excluded by workspace-only `find`.
    writeFile(
      path.join(ws, "node_modules", "fake-dep", "index.ts"),
      "export function uniqueRunner(): number { return 0; }\n",
    );

    writeFile(
      path.join(ws, "tsconfig.json"),
      JSON.stringify(
        { compilerOptions: { strict: true, target: "ES2022", module: "CommonJS", noEmit: true }, include: ["src"] },
        null,
        2,
      ) + "\n",
    );

    writeFile(
      path.join(ws, "src", "errors.ts"),
      [
        "export enum SharedFaultCode {",
        '  FaultAlpha = "ALPHA",',
        '  FaultBeta = "BETA",',
        '  FaultGamma = "GAMMA",',
        "}",
        "",
        "export class SharedDup {",
        "  readonly tag = 'errors';",
        "}",
        "",
      ].join("\n"),
    );

    const largeFields = Array.from(
      { length: 40 },
      (_, i) => `  readonly metricField${String(i + 1).padStart(2, "0")}: number;`,
    );
    writeFile(
      path.join(ws, "src", "models.ts"),
      [
        'import { SharedFaultCode } from "./errors";',
        "",
        "export interface LargeTelemetryBag {",
        ...largeFields,
        "}",
        "",
        "export interface AlphaRequest {",
        "  readonly fault: SharedFaultCode;",
        "  readonly retries: number;",
        "  readonly bag: LargeTelemetryBag;",
        "}",
        "",
        "export class SharedDup {",
        "  readonly tag = 'models';",
        "}",
        "",
      ].join("\n"),
    );

    writeFile(
      path.join(ws, "src", "engine.ts"),
      [
        'import { SharedFaultCode } from "./errors";',
        'import { type AlphaRequest, type LargeTelemetryBag } from "./models";',
        "",
        "export class LedgerEngine {",
        "  feedBatch(req: AlphaRequest): number {",
        "    return req.retries + 1;",
        "  }",
        "",
        "  truncateTail(offset: number): number {",
        "    return Math.max(0, offset - 1);",
        "  }",
        "",
        "  rewindOffset(target: number): number {",
        "    return target;",
        "  }",
        "",
        "  unrelatedHelper(code: SharedFaultCode): string {",
        "    return String(code);",
        "  }",
        "}",
        "",
        "export function helperOne(req: AlphaRequest): number {",
        "  return req.retries + 10;",
        "}",
        "",
        "export function helperTwo(bag: LargeTelemetryBag): number {",
        "  return bag.metricField01 + bag.metricField02;",
        "}",
        "",
        "export function uniqueRunner(req: AlphaRequest): number {",
        "  const a = helperOne(req);",
        "  const b = helperTwo(req.bag);",
        "  return a + b + req.retries;",
        "}",
        "",
        "export function invokeUnique(req: AlphaRequest): number {",
        "  const first = uniqueRunner(req);",
        "  return first + req.retries;",
        "}",
        "",
      ].join("\n"),
    );

    writeFile(
      path.join(ws, "src", "util.ts"),
      [
        "export function clampCount(n: number): number {",
        "  return n < 0 ? 0 : n;",
        "}",
        "",
      ].join("\n"),
    );

    await withRepoDaemon(
      ws,
      async (run) => {
        const opts = {
          binPath: packagedBin,
          cwd: installDir,
          runtimeDir: run.runtimeDir,
          envPath: PATH_WITH_BIN,
          timeoutMs: 90000,
        };

        // 1. `c80 find` (single & batched, JSON & text, workspace-only, <= 9,500 B)
        const findJson = await runC80(["find", "uniqueRunner", "--root", ws, "--wait-ready", "45000", "--json"], opts);
        snapshotDaemonTree(run);
        assert.strictEqual(findJson.status, 0, `${findJson.stdout}\n${findJson.stderr}`);
        assertValidEnvelope(findJson, "packaged find uniqueRunner --json", "find");
        assert.strictEqual(findJson.json.ok, true);
        assert.strictEqual(findJson.json.result.query, "uniqueRunner");
        assert.strictEqual(findJson.json.result.matches.length, 1);
        assertValidFindEntry(findJson.json.result.matches[0], ws, "packaged find uniqueRunner[0]");
        assert.strictEqual(findJson.json.result.matches[0].target, "src/engine.ts::uniqueRunner");

        const findBatchText = await runC80(["find", "uniqueRunner", "AlphaRequest", "--root", ws], opts);
        assert.strictEqual(findBatchText.status, 0, `${findBatchText.stdout}\n${findBatchText.stderr}`);
        assertShellSafeBytes(findBatchText.stdout, "packaged batched find text");
        assert.ok(findBatchText.stdout.includes("src/engine.ts::uniqueRunner"));
        assert.ok(findBatchText.stdout.includes("src/models.ts::AlphaRequest"));
        assert.ok(!findBatchText.stdout.includes("node_modules/fake-dep"));

        // 2. Bare-symbol `body` resolves unique symbol & refuses colliding symbol with `ambiguous-symbol`
        const bareBody = await runC80(["body", "uniqueRunner", "--root", ws, "--json"], opts);
        assert.strictEqual(bareBody.status, 0, `${bareBody.stdout}\n${bareBody.stderr}`);
        assertValidEnvelope(bareBody, "packaged bare body uniqueRunner", "body");
        assert.strictEqual(bareBody.json.ok, true);
        assert.strictEqual(canonPath(bareBody.json.result.file, ws), path.join(ws, "src", "engine.ts"));
        assert.strictEqual(bareBody.json.result.symbol, "uniqueRunner");

        const ambigBody = await runC80(["body", "SharedDup", "--root", ws, "--json"], opts);
        assert.strictEqual(ambigBody.status, 2, `ambiguous bare body must exit 2; got ${ambigBody.status}`);
        assertValidEnvelope(ambigBody, "packaged bare body SharedDup ambiguous", "body");
        assert.strictEqual(ambigBody.json.ok, false);
        assert.strictEqual(ambigBody.json.error?.code, "ambiguous-symbol");
        assert.ok(
          ambigBody.json.error.message.includes("src/errors.ts") &&
            ambigBody.json.error.message.includes("src/models.ts"),
          `ambiguous-symbol message must list both candidates; got: ${ambigBody.json.error.message}`,
        );

        // 3. Batched `body --with-imports` deduplicates imports per canonical file
        const bodyBatchText = await runC80(
          ["body", "src/engine.ts::helperOne", "src/engine.ts::helperTwo", "src/engine.ts::uniqueRunner", "--with-imports", "--root", ws],
          opts,
        );
        assert.strictEqual(bodyBatchText.status, 0, `${bodyBatchText.stdout}\n${bodyBatchText.stderr}`);
        assertShellSafeBytes(bodyBatchText.stdout, "packaged batched body --with-imports text");
        assert.strictEqual(
          countOccurrences(bodyBatchText.stdout, "--- imports ("),
          1,
          `same-file imports must print once; got:\n${bodyBatchText.stdout}`,
        );
        assert.ok(
          bodyBatchText.stdout.includes("// imports for src/engine.ts shown above"),
          `subsequent same-file symbols must print dedup note; got:\n${bodyBatchText.stdout}`,
        );

        const bodyBatchJson = await runC80(
          ["body", "src/engine.ts::helperOne", "src/engine.ts::helperTwo", "--with-imports", "--root", ws, "--json"],
          opts,
        );
        assert.strictEqual(bodyBatchJson.status, 0, `${bodyBatchJson.stdout}\n${bodyBatchJson.stderr}`);
        assertValidEnvelope(bodyBatchJson, "packaged batched body --with-imports --json", "body");
        assert.strictEqual(bodyBatchJson.json.result.batch, true);
        const [b0, b1] = bodyBatchJson.json.result.results;
        assert.strictEqual(b0.ok, true);
        assert.strictEqual(b1.ok, true);
        assert.ok(b0.result.imports && typeof b0.result.imports.text === "string");
        assert.strictEqual(b1.result.importsDeduped, true);
        assert.strictEqual(b1.result.imports, undefined);

        // 4. `outline --match` (finds nested methods & retains container) and `outline --kind`
        const outlineMatch = await runC80(
          ["outline", "src/engine.ts", "--match", "feed|truncate|rewind", "--root", ws, "--json"],
          opts,
        );
        assert.strictEqual(outlineMatch.status, 0, `${outlineMatch.stdout}\n${outlineMatch.stderr}`);
        assertValidEnvelope(outlineMatch, "packaged outline --match", "outline");
        assert.strictEqual(outlineMatch.json.ok, true);
        const flatMatch = flattenOutlineSymbols(outlineMatch.json.result.symbols);
        const matchedNames = new Set(flatMatch.map((x) => x.sym.name));
        assert.ok(matchedNames.has("LedgerEngine"), "enclosing container LedgerEngine must be retained");
        assert.ok(matchedNames.has("feedBatch"), "nested method feedBatch must match");
        assert.ok(matchedNames.has("truncateTail"), "nested method truncateTail must match");
        assert.ok(matchedNames.has("rewindOffset"), "nested method rewindOffset must match");
        assert.strictEqual(matchedNames.has("unrelatedHelper"), false, "non-matching unrelatedHelper must be filtered out");

        // 5. `outline <dir>` directory mode
        const outlineDirText = await runC80(["outline", "src", "--exported", "--depth", "1", "--root", ws], opts);
        assert.strictEqual(outlineDirText.status, 0, `${outlineDirText.stdout}\n${outlineDirText.stderr}`);
        assertShellSafeBytes(outlineDirText.stdout, "packaged outline <dir> text");
        for (const rel of ["src/engine.ts", "src/errors.ts", "src/models.ts", "src/util.ts"]) {
          assert.ok(outlineDirText.stdout.includes(rel), `directory outline text must include ${rel}:\n${outlineDirText.stdout}`);
        }
        const outlineDirJson = await runC80(["outline", "src", "--exported", "--depth", "1", "--root", ws, "--json"], opts);
        assert.strictEqual(outlineDirJson.status, 0, `${outlineDirJson.stdout}\n${outlineDirJson.stderr}`);
        assertValidEnvelope(outlineDirJson, "packaged outline <dir> --json", "outline");
        assert.strictEqual(outlineDirJson.json.result.batch, true);
        assert.strictEqual(outlineDirJson.json.result.directory, true);
        assert.ok(outlineDirJson.json.result.results.length >= 4);

        // 6. `refs` `definitionWindow` + `--no-def`
        const refsDefJson = await runC80(["refs", "src/models.ts::AlphaRequest::retries", "--context", "2", "--root", ws, "--json"], opts);
        assert.strictEqual(refsDefJson.status, 0, `${refsDefJson.stdout}\n${refsDefJson.stderr}`);
        assertValidEnvelope(refsDefJson, "packaged refs with definitionWindow", "refs");
        const rr = refsDefJson.json.result;
        assert.ok(rr.definitionWindow, "refs must emit definitionWindow by default");
        assertVerbatimWindowMatchesDisk(rr.definitionWindow, ws, "packaged refs definitionWindow");
        assert.ok(rr.definitionWindow.text.includes("retries: number"));
        const modelsAbs = path.join(ws, "src", "models.ts");
        assert.ok(rr.totalWorkspaceRefs >= 3, `expected >= 3 workspace refs to retries, got ${rr.totalWorkspaceRefs}`);
        assert.ok(
          rr.refs.every((r) => !(canonPath(r.file, ws) === modelsAbs && r.line === rr.line)),
          "refs[] must strictly exclude the declaration line",
        );

        const refsDefText = await runC80(["refs", "src/models.ts::AlphaRequest::retries", "--context", "2", "--root", ws], opts);
        assert.strictEqual(refsDefText.status, 0, `${refsDefText.stdout}\n${refsDefText.stderr}`);
        assertShellSafeBytes(refsDefText.stdout, "packaged refs text");
        const refTextLines = refsDefText.stdout.split(/\r?\n/);
        assert.ok(
          refTextLines[1]?.startsWith("--- definition (src/models.ts:"),
          `refs text line 2 must start with "--- definition (src/models.ts:"; got:\n${refsDefText.stdout.slice(0, 400)}`,
        );

        const refsNoDef = await runC80(["refs", "src/models.ts::AlphaRequest::retries", "--context", "2", "--no-def", "--root", ws, "--json"], opts);
        assert.strictEqual(refsNoDef.status, 0, `${refsNoDef.stdout}\n${refsNoDef.stderr}`);
        assertValidEnvelope(refsNoDef, "packaged refs --no-def", "refs");
        assert.strictEqual(refsNoDef.json.result.definitionWindow, undefined, "--no-def must omit definitionWindow");
        assert.strictEqual(refsNoDef.json.result.totalWorkspaceRefs, rr.totalWorkspaceRefs);

        // 7. `pack --usages` preserves usages under shell-safe ceiling
        const packText = await runC80(["pack", "src/engine.ts::uniqueRunner", "--usages", "--budget", "3000", "--root", ws], opts);
        assert.strictEqual(packText.status, 0, `${packText.stdout}\n${packText.stderr}`);
        assertShellSafeBytes(packText.stdout, "packaged pack --usages text");
        const packJson = await runC80(["pack", "src/engine.ts::uniqueRunner", "--usages", "--budget", "3000", "--root", ws, "--json"], opts);
        assert.strictEqual(packJson.status, 0, `${packJson.stdout}\n${packJson.stderr}`);
        assertValidEnvelope(packJson, "packaged pack --usages --json", "pack");
        assert.ok(
          Array.isArray(packJson.json.result.callers?.usages) && packJson.json.result.callers.usages.length >= 1,
          `pack --usages must preserve >= 1 usage window; got ${JSON.stringify(packJson.json.result.callers)}`,
        );
        for (let i = 0; i < packJson.json.result.callers.usages.length; i += 1) {
          assertVerbatimWindowMatchesDisk(packJson.json.result.callers.usages[i], ws, `packaged pack usages[${i}]`);
        }

        // 8. `shape` default fits under <= 9,500 B preserving root declaration + fields
        const shapeText = await runC80(["shape", "AlphaRequest", "--lang", "ts", "--root", ws], opts);
        assert.strictEqual(shapeText.status, 0, `${shapeText.stdout}\n${shapeText.stderr}`);
        assertShellSafeBytes(shapeText.stdout, "packaged shape AlphaRequest text");
        assert.ok(shapeText.stdout.includes("AlphaRequest") && shapeText.stdout.includes("retries"));

        // 9. `stats` records `find` alongside all exercised verbs
        const statsRes = await runC80(["stats", "--root", ws, "--json"], opts);
        assert.strictEqual(statsRes.status, 0, `${statsRes.stdout}\n${statsRes.stderr}`);
        assertValidEnvelope(statsRes, "packaged stats --root --json", "stats");
        assert.strictEqual(statsRes.json.ok, true);
        const sr = statsRes.json.result;
        assert.strictEqual(sr.running, true, "stats must report running: true while daemon is warm");
        for (const cmd of ["find", "body", "outline", "refs", "pack", "shape"]) {
          assert.ok(
            sr.byCommand[cmd] && sr.byCommand[cmd].calls >= 1 && sr.byCommand[cmd].okCalls >= 1,
            `stats must record byCommand.${cmd}; got ${JSON.stringify(sr.byCommand)}`,
          );
        }
        assert.strictEqual(sr.byCommand.stats, undefined, "stats must never record itself");
        assertRuntimeDirHasOnlySocketFiles(run.runtimeDir, "packaged smoke runtimeDir");

        // 10. Clean stop & zero orphans
        await assertCleanStopAndZeroOrphans(run, "packaged-v060-ts-smoke");
      },
      { binPath: packagedBin, envPath: PATH_WITH_BIN },
    );
  });
});

// ===========================================================================
// 4. Live Read-Only Real-Repo Repros
// ===========================================================================

// ---------------------------------------------------------------------------
// 4A. `column-80` (current repo — always runs!)
// ---------------------------------------------------------------------------

test("live read-only repro 4A [column-80 / TypeScript]: find collectUsageWindows, bare body collectUsageWindows, and directory outline src/cli", async (t) => {
  await withRepoDaemon(
    REPO_ROOT,
    async (run) => {
      const opts = {
        cwd: REPO_ROOT,
        runtimeDir: run.runtimeDir,
        envPath: PATH_WITH_BIN,
        timeoutMs: 120000,
      };
      const expectedUsageWindowsAbs = path.join(REPO_ROOT, "src", "core", "usageWindows.ts");

      await t.test("4A.1: c80 find collectUsageWindows resolves src/core/usageWindows.ts::collectUsageWindows (<= 9,500 B)", async () => {
        const jsonRes = await runC80(["find", "collectUsageWindows", "--wait-ready", "45000", "--json"], opts);
        snapshotDaemonTree(run);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "column-80 find collectUsageWindows --json", "find");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(r.query, "collectUsageWindows");
        assert.ok(Array.isArray(r.matches) && r.matches.length >= 1, "expected >= 1 match for collectUsageWindows");
        for (let i = 0; i < r.matches.length; i += 1) {
          assertValidFindEntry(r.matches[i], REPO_ROOT, `column-80 find match[${i}]`);
        }
        const hit = r.matches.find((m) => m.target === "src/core/usageWindows.ts::collectUsageWindows");
        assert.ok(
          hit,
          `expected target "src/core/usageWindows.ts::collectUsageWindows"; got ${JSON.stringify(r.matches.map((m) => m.target))}`,
        );
        assert.strictEqual(canonPath(hit.file, REPO_ROOT), expectedUsageWindowsAbs);
        assert.strictEqual(hit.isTest, false);

        const textRes = await runC80(["find", "collectUsageWindows"], opts);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "column-80 find collectUsageWindows text");
        assert.ok(
          textRes.stdout.includes("src/core/usageWindows.ts::collectUsageWindows"),
          `find text must include target "src/core/usageWindows.ts::collectUsageWindows"; got:\n${textRes.stdout}`,
        );
      });

      await t.test("4A.2: bare c80 body collectUsageWindows resolves cleanly to src/core/usageWindows.ts", async () => {
        const res = await runC80(["body", "collectUsageWindows", "--json"], opts);
        assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assertValidEnvelope(res, "column-80 bare body collectUsageWindows --json", "body");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assert.strictEqual(canonPath(r.file, REPO_ROOT), expectedUsageWindowsAbs);
        assert.ok(
          displayRelPath(r.file, REPO_ROOT).endsWith("src/core/usageWindows.ts"),
          `body file must end with src/core/usageWindows.ts, got ${JSON.stringify(r.file)}`,
        );
        assert.strictEqual(r.symbol, "collectUsageWindows");
        assert.ok(r.body.includes("export function collectUsageWindows("), "body must contain declaration");
        assert.strictEqual(
          r.body,
          sliceDiskLines(expectedUsageWindowsAbs, r.startLine, r.endLine, "collectUsageWindows body"),
          "body must match verbatim disk lines",
        );
      });

      await t.test("4A.3: directory c80 outline src/cli --exported --depth 1 exits 0 under <= 9,500 B", async () => {
        const textRes = await runC80(["outline", "src/cli", "--exported", "--depth", "1"], opts);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "column-80 outline src/cli text");
        const cliFileHits = textRes.stdout.match(/src\/cli\/[A-Za-z0-9_./-]+\.ts/g) || [];
        assert.ok(
          new Set(cliFileHits).size >= 5,
          `directory outline of src/cli must summarize >= 5 files; got:\n${textRes.stdout.slice(0, 1000)}`,
        );

        const jsonRes = await runC80(["outline", "src/cli", "--exported", "--depth", "1", "--json"], opts);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "column-80 outline src/cli --json", "outline");
        assert.strictEqual(jsonRes.json.ok, true);
        assert.strictEqual(jsonRes.json.result.batch, true);
        assert.strictEqual(jsonRes.json.result.directory, true);
        assert.ok(
          Array.isArray(jsonRes.json.result.results) && jsonRes.json.result.results.length >= 5,
          "directory outline JSON must return >= 5 file entries under src/cli",
        );
        for (const item of jsonRes.json.result.results) {
          assert.ok(
            typeof item.file === "string" && item.file.startsWith("src/cli/") && item.file.endsWith(".ts"),
            `unexpected file in outline src/cli: ${JSON.stringify(item.file)}`,
          );
          assert.doesNotMatch(item.file, FORBIDDEN_PATH_SEGMENTS_RE);
        }
      });

      await t.test("4A.4: clean stop leaves zero orphan c80d/tsWorker PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "column-80-repro");
      });
    },
    { envPath: PATH_WITH_BIN },
  );
});

// ---------------------------------------------------------------------------
// 4B. `celeriant-db-v8-lead` (Rust — skips cleanly only if inaccessible/no rust)
// ---------------------------------------------------------------------------

function walkRustFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === "target" || entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walkRustFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".rs")) {
      out.push(full);
    }
  }
  return out;
}

function findRustRelPath(celeriantRoot, coreSrcRoot, matcher) {
  const files = walkRustFiles(coreSrcRoot)
    .map((abs) => ({
      abs: fs.realpathSync(abs),
      rel: path.relative(celeriantRoot, abs).split(path.sep).join("/"),
    }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  return files.find((f) => matcher(f.rel)) || null;
}

function probeCeleriantAccess() {
  const candidates = [
    ...new Set(
      process.env.C80_CELERIANT_ROOT
        ? [process.env.C80_CELERIANT_ROOT]
        : [
            "/home/utilitydelta/work/celeriant/celeriant-db-v8-lead",
            path.resolve(REPO_ROOT, "..", "..", "celeriant", "celeriant-db-v8-lead"),
          ],
    ),
  ];

  const errors = [];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.R_OK);
      const canon = fs.realpathSync(candidate);
      const coreSrc = path.join(canon, "celeriant_core", "src");
      fs.accessSync(coreSrc, fs.constants.R_OK);
      if (!fs.statSync(coreSrc).isDirectory()) {
        errors.push(`${candidate} (missing celeriant_core/src)`);
        continue;
      }
      return { ok: true, root: canon, coreSrc };
    } catch (err) {
      errors.push(`${candidate} (${err?.code || err?.message || "unknown"})`);
    }
  }
  return { ok: false, reason: `celeriant-db-v8-lead inaccessible: ${errors.join("; ")}` };
}

test("live read-only repro 4B [celeriant-db-v8-lead / Rust]: shape ShardCore, pack submit_request --usages, outline sequencer.rs --match, batched body lookup.rs --with-imports", async (t) => {
  const probe = probeCeleriantAccess();
  if (!probe.ok) {
    return t.skip(probe.reason);
  }
  if (!HAS_RUST) {
    return t.skip("rust-analyzer and/or cargo not available on PATH");
  }

  const { root: celeriantRoot, coreSrc } = probe;
  const sequencer =
    findRustRelPath(celeriantRoot, coreSrc, (rel) => /(?:^|\/)shard\/sequencer\.rs$/.test(rel)) ||
    findRustRelPath(celeriantRoot, coreSrc, (rel) => /(?:^|\/)sequencer\.rs$/.test(rel));
  const lookup = findRustRelPath(celeriantRoot, coreSrc, (rel) => /(?:^|\/)lookup\.rs$/.test(rel));
  assert.ok(sequencer, `could not locate sequencer.rs under ${coreSrc}`);
  assert.ok(lookup, `could not locate lookup.rs under ${coreSrc}`);

  const hasGit = fs.existsSync(path.join(celeriantRoot, ".git"));
  const gitBefore = hasGit
    ? spawnSync("git", ["status", "--porcelain"], { cwd: celeriantRoot, encoding: "utf8" }).stdout
    : null;

  const targetDir = mkTempDir("c80-v91-cel-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };

  await withRepoDaemon(
    celeriantRoot,
    async (run) => {
      const opts = {
        cwd: celeriantRoot,
        runtimeDir: run.runtimeDir,
        envExtra: cargoEnv,
        timeoutMs: 180000,
      };

      // 4B.1: `c80 shape ShardCore --lang rust --file celeriant_core/src/shard/sequencer.rs`
      await t.test(`4B.1: shape ShardCore --lang rust --file ${sequencer.rel} fits <= 9,500 B preserving struct ShardCore + fields`, async () => {
        const textRes = await runC80(
          ["shape", "ShardCore", "--lang", "rust", "--file", sequencer.rel, "--wait-ready", "90000"],
          opts,
        );
        snapshotDaemonTree(run);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "celeriant shape ShardCore text");
        assertRustStructHasDeclarationAndFields(textRes.stdout, "ShardCore", "celeriant shape ShardCore text");

        const jsonRes = await runC80(
          ["shape", "ShardCore", "--lang", "rust", "--file", sequencer.rel, "--json"],
          opts,
        );
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "celeriant shape ShardCore --json", "shape");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(r.typeName, "ShardCore");
        assert.strictEqual(canonPath(r.definedIn, celeriantRoot), sequencer.abs);
        assertRustStructHasDeclarationAndFields(r.block, "ShardCore", "celeriant shape ShardCore json.block");
      });

      // 4B.2: `c80 pack sequencer.rs::ShardCore::submit_request --no-tests --usages --budget 4000` and `--budget 3000`
      await t.test(`4B.2: pack ${sequencer.rel}::ShardCore::submit_request --no-tests --usages fits <= 9,500 B with non-empty usages at --budget 4000 and 3000`, async () => {
        for (const budget of ["4000", "3000"]) {
          const target = `${sequencer.rel}::ShardCore::submit_request`;
          const textRes = await runC80(
            ["pack", target, "--no-tests", "--usages", "--budget", budget],
            opts,
          );
          assert.strictEqual(textRes.status, 0, `budget ${budget}: ${textRes.stdout}\n${textRes.stderr}`);
          assertShellSafeBytes(textRes.stdout, `celeriant pack submit_request --budget ${budget} text`);

          const jsonRes = await runC80(
            ["pack", target, "--no-tests", "--usages", "--budget", budget, "--json"],
            opts,
          );
          assert.strictEqual(jsonRes.status, 0, `budget ${budget}: ${jsonRes.stdout}\n${jsonRes.stderr}`);
          assertValidEnvelope(jsonRes, `celeriant pack submit_request --budget ${budget} --json`, "pack");
          assert.strictEqual(jsonRes.json.ok, true);
          const callers = jsonRes.json.result.callers;
          assert.ok(
            callers && Array.isArray(callers.usages) && callers.usages.length >= 1,
            `budget ${budget}: pack --usages must preserve result.callers.usages.length >= 1; got ${JSON.stringify(callers)}`,
          );
          for (let i = 0; i < callers.usages.length; i += 1) {
            assertVerbatimWindowMatchesDisk(
              callers.usages[i],
              celeriantRoot,
              `celeriant pack --budget ${budget} usages[${i}]`,
            );
          }
        }
      });

      // 4B.3: `c80 outline sequencer.rs --match "fed|truncate|rewind"`
      await t.test(`4B.3: outline ${sequencer.rel} --match "fed|truncate|rewind" finds nested impl ShardCore methods <= 9,500 B`, async () => {
        const textRes = await runC80(
          ["outline", sequencer.rel, "--match", "fed|truncate|rewind"],
          opts,
        );
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "celeriant outline sequencer.rs --match text");
        assert.match(textRes.stdout, /fed|truncate|rewind/i);

        const jsonRes = await runC80(
          ["outline", sequencer.rel, "--match", "fed|truncate|rewind", "--json"],
          opts,
        );
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "celeriant outline sequencer.rs --match --json", "outline");
        assert.strictEqual(jsonRes.json.ok, true);
        const flat = flattenOutlineSymbols(jsonRes.json.result.symbols);
        const nestedInShardCore = flat.filter(
          ({ sym, parent }) =>
            parent &&
            /ShardCore/.test(`${parent.name} ${parent.qualifiedName} ${parent.signature || ""}`) &&
            /fed|truncate|rewind/i.test(`${sym.name} ${sym.qualifiedName} ${sym.signature || ""}`),
        );
        assert.ok(
          nestedInShardCore.length >= 1,
          `outline --match must find nested matching methods inside impl ShardCore; got ${JSON.stringify(flat.map((x) => ({ name: x.sym.qualifiedName, parent: x.parent?.qualifiedName })))}`,
        );
      });

      // 4B.4: Batched `c80 body` on 3 real symbols in `lookup.rs` with `--context 2 --with-imports`
      await t.test(`4B.4: batched body on 3 symbols in ${lookup.rel} --context 2 --with-imports deduplicates imports <= 9,500 B`, async () => {
        const outlineLookup = await runC80(["outline", lookup.rel, "--depth", "2", "--budget", "0", "--json"], opts);
        assert.strictEqual(outlineLookup.status, 0, `${outlineLookup.stdout}\n${outlineLookup.stderr}`);
        assertValidEnvelope(outlineLookup, `celeriant outline ${lookup.rel}`, "outline");
        const flat = flattenOutlineSymbols(outlineLookup.json.result.symbols);
        const allQNames = flat
          .filter(({ sym }) => sym.kind !== "impl" && sym.kind !== "reexport" && sym.kind !== "import")
          .map(({ sym }) => sym.qualifiedName);
        const preferred = ["scan_entry_cells", "Planner::cell_landed", "Planner::steps"];
        let chosen;
        if (preferred.every((name) => allQNames.includes(name))) {
          chosen = preferred;
        } else {
          const qCounts = new Map();
          for (const q of allQNames) qCounts.set(q, (qCounts.get(q) || 0) + 1);
          const uniqueCallables = flat
            .filter(({ sym }) => (sym.kind === "function" || sym.kind === "method") && qCounts.get(sym.qualifiedName) === 1)
            .map(({ sym }) => sym.qualifiedName);
          const uniqueAll = allQNames.filter((q) => qCounts.get(q) === 1);
          const uniquePool = uniqueCallables.length >= 3 ? uniqueCallables : uniqueAll;
          assert.ok(
            uniquePool.length >= 3,
            `expected >= 3 unique outline symbols in ${lookup.rel}; got ${JSON.stringify(uniquePool)}`,
          );
          chosen = uniquePool.slice(0, 3);
        }
        const targets = chosen.map((sym) => `${lookup.rel}::${sym}`);

        const textRes = await runC80(["body", ...targets, "--context", "2", "--with-imports"], opts);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, `celeriant batched body ${lookup.rel} text`);
        assert.strictEqual(
          countOccurrences(textRes.stdout, "--- imports ("),
          1,
          `same-file imports block must be emitted exactly once; got:\n${textRes.stdout.slice(0, 1200)}`,
        );
        assert.ok(
          textRes.stdout.includes("// imports for ") && textRes.stdout.includes("shown above"),
          `batched body text must contain "// imports for ... shown above" dedup note; got:\n${textRes.stdout.slice(0, 1500)}`,
        );

        const jsonRes = await runC80(["body", ...targets, "--context", "2", "--with-imports", "--json"], opts);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, `celeriant batched body ${lookup.rel} --json`, "body");
        assert.strictEqual(jsonRes.json.ok, true);
        assert.strictEqual(jsonRes.json.result.batch, true);
        const okItems = jsonRes.json.result.results.filter((it) => it.ok && it.result);
        assert.ok(okItems.length >= 2, `expected >= 2 resolved body items; got ${JSON.stringify(jsonRes.json.result)}`);
        assert.ok(
          okItems[0].result.imports && typeof okItems[0].result.imports.text === "string",
          "first resolved item from lookup.rs must include imports.text",
        );
        for (let i = 1; i < okItems.length; i += 1) {
          assert.strictEqual(
            okItems[i].result.importsDeduped,
            true,
            `subsequent item [${i}] from lookup.rs must set importsDeduped: true`,
          );
          assert.strictEqual(okItems[i].result.imports, undefined);
        }
      });

      await t.test("4B.5: c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "celeriant-db-v8-lead");
      });
    },
    { envPath: process.env.PATH || "", envExtra: cargoEnv },
  );

  if (hasGit) {
    const gitAfter = spawnSync("git", ["status", "--porcelain"], {
      cwd: celeriantRoot,
      encoding: "utf8",
    }).stdout;
    assert.strictEqual(gitAfter, gitBefore, "celeriant-db-v8-lead must remain strictly read-only");
  }
});

// ---------------------------------------------------------------------------
// 4C. `badger` (Go — skips cleanly only if inaccessible/no go toolchain)
// ---------------------------------------------------------------------------

function probeBadgerAccess() {
  const candidates = [
    ...new Set(
      process.env.C80_BADGER_ROOT
        ? [process.env.C80_BADGER_ROOT]
        : [
            "/home/utilitydelta/repos/external/badger",
            path.resolve(REPO_ROOT, "..", "..", "..", "repos", "external", "badger"),
          ],
    ),
  ];

  const errors = [];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.R_OK);
      const canon = fs.realpathSync(candidate);
      const tableGo = path.join(canon, "table", "table.go");
      fs.accessSync(tableGo, fs.constants.R_OK);
      return { ok: true, root: canon, tableGo };
    } catch (err) {
      errors.push(`${candidate} (${err?.code || err?.message || "unknown"})`);
    }
  }
  return { ok: false, reason: `badger inaccessible: ${errors.join("; ")}` };
}

test("live read-only repro 4C [badger / Go]: refs table/table.go::Options::BloomFalsePositive emits definitionWindow and respects --no-def", async (t) => {
  const probe = probeBadgerAccess();
  if (!probe.ok) {
    return t.skip(probe.reason);
  }
  if (!HAS_GO) {
    return t.skip("gopls and/or go not available on PATH");
  }

  const { root: badgerRoot, tableGo } = probe;
  const hasGit = fs.existsSync(path.join(badgerRoot, ".git"));
  const gitBefore = hasGit
    ? spawnSync("git", ["status", "--porcelain"], { cwd: badgerRoot, encoding: "utf8" }).stdout
    : null;

  await withRepoDaemon(
    badgerRoot,
    async (run) => {
      const opts = {
        cwd: badgerRoot,
        runtimeDir: run.runtimeDir,
        timeoutMs: 120000,
      };
      const target = "table/table.go::Options::BloomFalsePositive";
      let totalRefsWithDef = -1;
      let refsCountWithDef = -1;
      let truncatedWithDef = false;

      await t.test("4C.1: refs emits verbatim definitionWindow & `--- definition (table/table.go:` while excluding declaration from refs", async () => {
        const jsonRes = await runC80(
          ["refs", target, "--context", "2", "--wait-ready", "60000", "--json"],
          opts,
        );
        snapshotDaemonTree(run);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "badger refs BloomFalsePositive --json", "refs");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(r.languageId, "go");
        assert.strictEqual(canonPath(r.file, badgerRoot), tableGo);
        assert.ok(r.definitionWindow, "result.definitionWindow must be present by default");
        assertVerbatimWindowMatchesDisk(r.definitionWindow, badgerRoot, "badger definitionWindow");
        assert.strictEqual(canonPath(r.definitionWindow.file, badgerRoot), tableGo);
        assert.ok(
          r.definitionWindow.text.includes("BloomFalsePositive"),
          `definitionWindow must contain verbatim BloomFalsePositive declaration; got:\n${r.definitionWindow.text}`,
        );
        assert.ok(
          r.line >= r.definitionWindow.startLine && r.line <= r.definitionWindow.endLine,
          `declaration line ${r.line} must lie within definitionWindow [${r.definitionWindow.startLine}..${r.definitionWindow.endLine}]`,
        );

        assert.ok(r.totalWorkspaceRefs >= 1, `expected >= 1 workspace ref, got ${r.totalWorkspaceRefs}`);
        assert.ok(r.shownRefs >= 1 && r.refs.length >= 1);
        for (const ref of r.refs) {
          assert.strictEqual(
            canonPath(ref.file, badgerRoot) === tableGo && ref.line === r.line,
            false,
            `refs[] must strictly exclude the declaration site ${tableGo}:${r.line}; found ${JSON.stringify(ref)}`,
          );
        }
        for (let i = 0; i < r.windows.length; i += 1) {
          assertVerbatimWindowMatchesDisk(r.windows[i], badgerRoot, `badger refs windows[${i}]`);
        }
        totalRefsWithDef = r.totalWorkspaceRefs;
        refsCountWithDef = r.refs.length;
        truncatedWithDef = Boolean(r.truncated);

        const textRes = await runC80(["refs", target, "--context", "2"], opts);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "badger refs BloomFalsePositive text");
        const lines = textRes.stdout.split(/\r?\n/);
        assert.ok(
          lines[1]?.startsWith("--- definition (table/table.go:"),
          `refs text line 2 must start with "--- definition (table/table.go:"; got:\n${textRes.stdout.slice(0, 500)}`,
        );
        const defIdx = textRes.stdout.indexOf("--- definition (table/table.go:");
        const refsCountIdx = textRes.stdout.search(/^\d+\s+refs\b/m);
        assert.ok(defIdx >= 0 && refsCountIdx > defIdx, "definition section must render ahead of reference windows");
      });

      await t.test("4C.2: refs --no-def omits definitionWindow with identical totalWorkspaceRefs", async () => {
        const jsonRes = await runC80(["refs", target, "--context", "2", "--no-def", "--json"], opts);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "badger refs --no-def --json", "refs");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(r.definitionWindow, undefined, "--no-def must omit result.definitionWindow");
        assert.strictEqual(r.totalWorkspaceRefs, totalRefsWithDef, "--no-def must preserve exact totalWorkspaceRefs");
        if (!truncatedWithDef && !r.truncated) {
          assert.strictEqual(r.refs.length, refsCountWithDef, "--no-def must preserve exact refs.length when untruncated");
        } else {
          assert.ok(
            r.refs.length >= refsCountWithDef,
            `--no-def refs.length (${r.refs.length}) must not shrink below default (${refsCountWithDef})`,
          );
        }

        const textRes = await runC80(["refs", target, "--context", "2", "--no-def"], opts);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "badger refs --no-def text");
        assert.strictEqual(textRes.stdout.includes("--- definition ("), false, "--no-def text must omit definition section");
      });

      await t.test("4C.3: c80 stop leaves zero live c80d/gopls PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "badger");
      });
    },
    { envPath: process.env.PATH || "" },
  );

  if (hasGit) {
    const gitAfter = spawnSync("git", ["status", "--porcelain"], {
      cwd: badgerRoot,
      encoding: "utf8",
    }).stdout;
    assert.strictEqual(gitAfter, gitBefore, "badger must remain strictly read-only");
  }
});

// ---------------------------------------------------------------------------
// 4D. `KurrentDB` (C# / Roslyn — skips cleanly only if inaccessible/no Roslyn)
// ---------------------------------------------------------------------------

function probeKurrentDbAccess() {
  const candidates = [
    ...new Set(
      process.env.C80_KURRENTDB_ROOT
        ? [process.env.C80_KURRENTDB_ROOT]
        : [
            "/home/utilitydelta/repos/external/KurrentDB",
            path.resolve(REPO_ROOT, "..", "..", "..", "repos", "external", "KurrentDB"),
          ],
    ),
  ];

  const errors = [];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.R_OK);
      const canon = fs.realpathSync(candidate);
      if (!fs.statSync(canon).isDirectory()) {
        errors.push(`${candidate} (not a directory)`);
        continue;
      }
      return { ok: true, root: canon };
    } catch (err) {
      errors.push(`${candidate} (${err?.code || err?.message || "unknown"})`);
    }
  }
  return { ok: false, reason: `KurrentDB inaccessible: ${errors.join("; ")}` };
}

function isKurrentHeadOfflineHealthy(kurrentRoot) {
  const required = [
    path.join(kurrentRoot, "src", "KurrentDB.Core", "obj", "project.assets.json"),
    path.join(kurrentRoot, "src", "KurrentDB.Api.V2", "obj", "project.assets.json"),
    path.join(kurrentRoot, "src", "KurrentDB.Plugins.Api.V2", "obj", "project.assets.json"),
  ];
  for (const assetsPath of required) {
    if (!fs.existsSync(assetsPath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(assetsPath, "utf8"));
      const folders = Object.keys(parsed.packageFolders || {});
      if (folders.length === 0) return false;
      const libs = parsed.libraries || {};
      for (const lib of Object.values(libs)) {
        if (!lib || lib.type !== "package" || typeof lib.path !== "string") continue;
        const found = folders.some((f) => fs.existsSync(path.join(f, lib.path)));
        if (!found) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function prepareOfflineKurrentSnapshot(kurrentRoot) {
  const nugetCache = process.env.NUGET_PACKAGES || path.join(os.homedir(), ".nuget", "packages");
  if (!fs.existsSync(nugetCache)) {
    return { ok: false, reason: `KurrentDB HEAD packages missing and local NuGet cache not found at ${nugetCache}` };
  }
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-p3-kdb-")));
  const snapDir = path.join(tmpBase, "KurrentDB");
  fs.mkdirSync(snapDir, { recursive: true });
  try {
    const arch = spawnSync(
      "sh",
      ["-c", `git -C ${JSON.stringify(kurrentRoot)} archive 49895f5d6~1 | tar -x -C ${JSON.stringify(snapDir)}`],
      { encoding: "utf8", timeout: 120000 },
    );
    if (arch.status !== 0) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
      return { ok: false, reason: `KurrentDB offline snapshot archive failed: ${(arch.stderr || "").slice(0, 200)}` };
    }
    const dbtPath = path.join(snapDir, "src", "Directory.Build.targets");
    if (fs.existsSync(dbtPath)) {
      let dbt = fs.readFileSync(dbtPath, "utf8");
      dbt = dbt.replace(/<Target Name="ReviewSqliteAuditSuppression"[\s\S]*?<\/Target>/, "");
      dbt = dbt.replace(
        "<TreatWarningsAsErrors>true</TreatWarningsAsErrors>",
        "<TreatWarningsAsErrors>true</TreatWarningsAsErrors>\n\t\t<NuGetAudit>false</NuGetAudit>",
      );
      fs.writeFileSync(dbtPath, dbt);
    }
    const offlineCfg = path.join(tmpBase, "NuGet.offline.config");
    fs.writeFileSync(
      offlineCfg,
      `<?xml version="1.0" encoding="utf-8"?>\n<configuration><packageSources><clear /><add key="local" value="${nugetCache}" /></packageSources></configuration>\n`,
    );
    for (const proj of [
      "src/KurrentDB.Api.V2.Tests/KurrentDB.Api.V2.Tests.csproj",
      "src/KurrentDB.Core.XUnit.Tests/KurrentDB.Core.XUnit.Tests.csproj",
    ]) {
      const r = spawnSync("dotnet", ["restore", proj, "--configfile", offlineCfg], {
        cwd: snapDir,
        encoding: "utf8",
        timeout: 120000,
      });
      if (r.status !== 0) {
        fs.rmSync(tmpBase, { recursive: true, force: true });
        return { ok: false, reason: `KurrentDB offline restore failed for ${proj}: ${(r.stderr || r.stdout || "").slice(-300)}` };
      }
    }
    return {
      ok: true,
      targetRoot: snapDir,
      cleanup: () => fs.rmSync(tmpBase, { recursive: true, force: true }),
    };
  } catch (err) {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    return { ok: false, reason: `KurrentDB offline snapshot error: ${err?.message || String(err)}` };
  }
}

test("live read-only repro 4D [KurrentDB / C# Roslyn]: batched find ClusterVNodeStartup ApiV2Plugin ApiErrors AllSubscription --lang cs", async (t) => {
  const probe = probeKurrentDbAccess();
  if (!probe.ok) {
    return t.skip(probe.reason);
  }
  if (!HOST_DOTNET) {
    return t.skip("dotnet SDK is not available on PATH");
  }
  if (!HOST_ROSLYN) {
    return t.skip("Roslyn language server not discovered on host");
  }

  const { root: kurrentRoot } = probe;
  const hasGit = fs.existsSync(path.join(kurrentRoot, ".git"));
  const gitBefore = hasGit
    ? spawnSync("git", ["status", "--porcelain"], { cwd: kurrentRoot, encoding: "utf8" }).stdout
    : null;

  let queryRoot = kurrentRoot;
  let cleanupSnapshot = null;
  if (!isKurrentHeadOfflineHealthy(kurrentRoot)) {
    const snap = prepareOfflineKurrentSnapshot(kurrentRoot);
    if (!snap.ok) {
      return t.skip(snap.reason);
    }
    queryRoot = snap.targetRoot;
    cleanupSnapshot = snap.cleanup;
  }

  const roslynEnv = {};
  if (HOST_ROSLYN.needsEnvPin) {
    if (HOST_ROSLYN.kind.endsWith("-dll")) {
      roslynEnv.C80_ROSLYN_DLL = HOST_ROSLYN.path;
    } else {
      roslynEnv.C80_ROSLYN_BIN = HOST_ROSLYN.path;
    }
  }

  try {
    await withRepoDaemon(
      queryRoot,
      async (run) => {
        const opts = {
          cwd: queryRoot,
          runtimeDir: run.runtimeDir,
          envExtra: roslynEnv,
          timeoutMs: 180000,
        };
        const queries = ["ClusterVNodeStartup", "ApiV2Plugin", "ApiErrors", "AllSubscription"];

        await t.test("4D.1: batched c80 find resolves all 4 C# symbols to workspace .cs targets under <= 9,500 B", async () => {
          const jsonRes = await runC80(
            ["find", ...queries, "--lang", "cs", "--wait-ready", "60000", "--json"],
            opts,
          );
          snapshotDaemonTree(run);
          assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
          assertValidEnvelope(jsonRes, "KurrentDB batched find --lang cs --json", "find");
          assert.strictEqual(jsonRes.json.ok, true);
          assert.strictEqual(jsonRes.json.result.batch, true);
          assert.strictEqual(jsonRes.json.result.results.length, queries.length);

          for (let i = 0; i < queries.length; i += 1) {
            const q = queries[i];
            const item = jsonRes.json.result.results[i];
            assert.strictEqual(item.query, q, `batch item[${i}] query mismatch`);
            assert.strictEqual(
              item.ok,
              true,
              `KurrentDB find "${q}" must resolve cleanly; got ${JSON.stringify(item)}`,
            );
            assert.ok(
              item.result && Array.isArray(item.result.matches) && item.result.matches.length >= 1,
              `KurrentDB find "${q}" must return >= 1 match; got ${JSON.stringify(item.result)}`,
            );
            for (let j = 0; j < item.result.matches.length; j += 1) {
              assertValidFindEntry(item.result.matches[j], queryRoot, `KurrentDB find "${q}" match[${j}]`);
            }
            const csMatch = item.result.matches.find(
              (m) => m.languageId === "csharp" && m.file.endsWith(".cs") && /^[^:]+\.cs::.+$/.test(m.target),
            );
            assert.ok(
              csMatch,
              `KurrentDB find "${q}" must resolve to a workspace .cs file with valid target; got ${JSON.stringify(item.result.matches)}`,
            );
          }

          const textRes = await runC80(
            ["find", ...queries, "--lang", "cs", "--wait-ready", "60000"],
            opts,
          );
          assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
          assertShellSafeBytes(textRes.stdout, "KurrentDB batched find text");
          for (const q of queries) {
            assert.ok(textRes.stdout.includes(q), `KurrentDB find text must mention ${q}`);
          }
          assert.ok(textRes.stdout.includes(".cs::"), "KurrentDB find text must emit ready-to-paste .cs:: targets");
        });

        await t.test("4D.2: c80 stop leaves zero live c80d/Roslyn PIDs", async () => {
          await assertCleanStopAndZeroOrphans(run, "KurrentDB");
        });
      },
      { envPath: process.env.PATH || "", envExtra: roslynEnv },
    );
  } finally {
    if (cleanupSnapshot) {
      cleanupSnapshot();
    }
  }

  if (hasGit) {
    const gitAfter = spawnSync("git", ["status", "--porcelain"], {
      cwd: kurrentRoot,
      encoding: "utf8",
    }).stdout;
    assert.strictEqual(gitAfter, gitBefore, "KurrentDB must remain strictly read-only");
  }
});
