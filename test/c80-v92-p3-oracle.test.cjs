"use strict";

// Blind Oracle contract tests for session-v92 Phase 3 (`c80` CLI v0.7.0 —
// Section 6D Version, Help, Status, Docs, Skill, `AGENTS_POINTER`, Standalone
// Tarball Packaging, and Live Read-Only 5-Repo Evidence Repros `5A`–`5E`).
//
// Strictly black-box. Exercises `node dist/c80.cjs`,
// `node scripts/stage-cli-pkg.mjs`, and the unpacked standalone
// `@utilitydelta/c80@0.7.0` tarball strictly via their public CLI, JSON wire
// envelope, and packaging contracts (reading docs, version/skill sources, and
// target workspace source files on disk solely to verify verbatim byte-for-byte
// parity and ground-truth disk lines).
//
// Contract coverage (bound to `session-v92/goal.md` Hard Constraints,
// Section 6D, Phase 3 `5A`–`5E`, and Falsification & Exit Criteria):
//   1. Section 6D — `v0.7.0` Version, Help, Status, Docs, Skill,
//      `AGENTS_POINTER` & Tarball Parity:
//      - `src/cli/version.ts`, `c80 --version`/`-v` (`"0.7.0"`), `c80 --help`/`-h`
//        (exit 0), `c80 skill --json` (`result.version === "0.7.0"`) with zero
//        daemon spawn, and `c80 status --json` (`result.version === "0.7.0"`
//        when warm, non-spawning when cold).
//      - Byte-identical `c80 skill` across `docs/c80-cli/SKILL-template.md`,
//        `.claude/skills/c80/SKILL.md`, and `.agents/skills/c80/SKILL.md`, plus
//        exact 2-line bullet `AGENTS_POINTER` parity across CLI, `skill.ts`,
//        `SKILL-template.md`, `.claude`, `.agents`, `README.md`, and `AGENTS.md`.
//      - Complete `v0.7.0` feature documentation in `SKILL-template.md`,
//        `README.md`, and `docs/cli-roadmap.md` (Session 4F `v0.7.0` shipped).
//      - Packaged `utilitydelta-c80-0.7.0.tgz` exact 7-entry verification,
//        `package.json` metadata (`version: "0.7.0"`, zero new runtime deps,
//        zero `vscode` code refs), and out-of-repo smoke with clean `stop` and
//        zero orphans.
//   2. Live Read-Only 5-Repo Evidence Repros (`5A`–`5E`):
//      - 5A. `column-80` (always runs): line-centered `body` on
//            `src/cli/packCore.ts:1525 --budget 2000` and
//            `src/cli/c80d.ts:2970 --budget 2000` (exact disk lines, `--raw`,
//            `<= 9,500 B`).
//      - 5B. `celeriant-net-lead` & `celeriant-net-bots` (Rust, skip-guarded):
//            `impl ResponseHead`, `impl<'a> ResponseHead<'a>`, `ResponseHead<'a>`,
//            `refs ResponseHead::head_length` `[field]`/`[method]` ambiguity +
//            `:28` field refs, `impl Tape`/`SeamLedger`/`FaultBook`/`TestServer`,
//            bare `"impl Tape" --lang rs`, bare `tape.rs::Tape` struct compat,
//            and `subject.rs` inherent & trait `impl`s.
//      - 5C. `glommio` (Rust, skip-guarded):
//            `AsyncWrite for TcpStream<B>` and `impl AsyncWrite for TcpStream`
//            covering `L762..L778`.
//      - 5D. `tokio-1.54.1` (Cargo registry Rust, skip-guarded):
//            `outline src/net/tcp/stream.rs --exported --match "TcpStream|connect"`
//            surfacing both `TcpStream` (top-level `cfg_net!`) and
//            `TcpStream::connect` (inside-`impl` `cfg_not_wasip1!`) with zero
//            duplicates, and `body src/net/tcp/stream.rs::TcpStream::connect`.
//      - 5E. `celeriant-db-v8-lead` (Rust, skip-guarded):
//            line-centered `body sequencer.rs:3715 --budget 2000`,
//            `refs shard/mod.rs::WriteEntry --no-tests` (`pub use` barrel
//            `reexportedFrom` + `definitionWindow`), `body positions.rs:56`
//            (`kind: "macro"`), and `body positions.rs::MetablockDiskStartPos::since`
//            (`macro_rules! disk_start_pos`, `defLine: 46`, `macroGenerated`).
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { fileURLToPath, pathToFileURL } = require("node:url");
const ts = require("typescript");

const EXPECTED_VERSION = "0.10.0";
const SHELL_SAFE_BYTES = 9_500;
const SHELL_CAP_BYTES = 10_240;

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const VERSION_TS_PATH = path.join(REPO_ROOT, "src", "cli", "version.ts");
const SKILL_TS_PATH = path.join(REPO_ROOT, "src", "cli", "commands", "skill.ts");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");
const CLAUDE_SKILL_PATH = path.join(REPO_ROOT, ".claude", "skills", "c80", "SKILL.md");
const AGENTS_SKILL_PATH = path.join(REPO_ROOT, ".agents", "skills", "c80", "SKILL.md");
const AGENTS_MD_PATH = path.join(REPO_ROOT, "AGENTS.md");
const CLI_README_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "README.md");
const CLI_ROADMAP_PATH = path.join(REPO_ROOT, "docs", "cli-roadmap.md");
const LICENSE_PATH = path.join(REPO_ROOT, "LICENSE");
const DIST_PKG_DIR = path.join(REPO_ROOT, "dist", "c80-pkg");

const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

// Exact 7-entry standalone tarball contract (matches v91 / scripts/stage-cli-pkg.mjs).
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

// ---------------------------------------------------------------------------
// Host toolchain probes (black-box)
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

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated temp/runtime dirs & guaranteed zero-orphan reap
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

function mkRuntimeDir(prefix = "c80v92p3-") {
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
  env.C80_AGENT_ID = "v92-p3-oracle";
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
  const runtimeDir = mkRuntimeDir("c80v92p3-");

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

function assertNumberedDiskLinePresent(textOutput, absFile, lineNo, label) {
  const expectedLine = sliceDiskLines(absFile, lineNo, lineNo, `${label} disk L${lineNo}`);
  const re = new RegExp(`^\\s*${lineNo} \\|(?: (.*))?$`, "m");
  const match = textOutput.match(re);
  assert.ok(
    match,
    `${label}: expected numbered line "${lineNo} | " in text output; got:\n${textOutput.slice(0, 1200)}`,
  );
  const actualLine = match[1] ?? "";
  assert.strictEqual(
    actualLine,
    expectedLine,
    `${label}: numbered line ${lineNo} in text output must match exact disk line ${lineNo}`,
  );
}

function assertRawBodyMatchesDisk(rawStdout, absFile, expectedLine, label) {
  const normalized = rawStdout.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const lines = normalized.split("\n");
  assert.ok(lines.length >= 2, `${label}: --raw output must contain header and code lines`);
  const headerMatch = lines[0].match(/in\s+.+:(\d+)-(\d+)(?:\s|$)/);
  assert.ok(headerMatch, `${label}: --raw header must contain <start>-<end> span; got ${JSON.stringify(lines[0])}`);
  const rawStart = Number(headerMatch[1]);
  const rawEnd = Number(headerMatch[2]);
  assert.ok(
    rawStart <= expectedLine && expectedLine <= rawEnd,
    `${label}: --raw span [${rawStart}..${rawEnd}] must cover L${expectedLine}`,
  );
  let codeStartIdx = 1;
  if (lines[codeStartIdx]?.startsWith("... (lines omitted above;")) {
    assert.ok(
      lines[codeStartIdx].includes(`centered on L${expectedLine}`),
      `${label}: --raw preamble must mention centered on L${expectedLine}; got ${JSON.stringify(lines[codeStartIdx])}`,
    );
    codeStartIdx += 1;
  }
  let codeEndIdx = lines.length;
  if (lines[codeEndIdx - 1]?.startsWith("... (truncated ")) {
    codeEndIdx -= 1;
  }
  const actualCode = lines.slice(codeStartIdx, codeEndIdx).join("\n");
  const expectedCode = sliceDiskLines(absFile, rawStart, rawEnd, `${label} disk ${rawStart}..${rawEnd}`);
  assert.strictEqual(
    actualCode,
    expectedCode,
    `${label}: --raw code lines must equal exact verbatim contiguous disk lines ${rawStart}..${rawEnd} with zero line-number prefixes or injected comments`,
  );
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

function extractAgentsMdPointerBullets(agentsMdContent) {
  const sec = extractMarkdownSection(agentsMdContent, /^##\s+Code\s+Navigation\b/i, 3);
  if (!sec) return null;
  const bullets = sec
    .split(/\r?\n/)
    .slice(1)
    .filter((line) => /^- /.test(line));
  return bullets.length > 0 ? bullets.join("\n") : null;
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

function assertTwoLineBulletPointerContract(rawPointerText, label) {
  assert.strictEqual(typeof rawPointerText, "string", `${label}: pointer must be a string`);
  const normalized = rawPointerText.replace(/\r\n/g, "\n");
  const trimmed = normalized.trim();
  const nonEmptyLines = normalized.split("\n").filter((l) => l.trim().length > 0);
  const lines = trimmed.split("\n");
  assert.strictEqual(
    lines.length,
    2,
    `${label}: AGENTS_POINTER must be strictly 2 non-empty lines, got ${lines.length}: ${JSON.stringify(lines)}`,
  );
  assert.strictEqual(
    nonEmptyLines.length,
    2,
    `${label}: AGENTS_POINTER must emit strictly 2 non-empty lines, got ${nonEmptyLines.length}`,
  );
  for (let i = 0; i < 2; i += 1) {
    assert.ok(
      lines[i].startsWith("- "),
      `${label}: line ${i + 1} must be a markdown bullet starting with "- "; got ${JSON.stringify(lines[i])}`,
    );
    assert.ok(
      lines[i].length > 2 && lines[i].length <= 540,
      `${label}: line ${i + 1} length (${lines[i].length}) out of range`,
    );
  }
  for (const re of [/\bc80\s+find\b/, /\bc80\s+outline\b[^\n]*--match\b/, /\bc80\s+shape\b/, /\bc80\s+body\b/, /\bc80\s+pack\b/]) {
    assert.match(lines[0], re, `${label}: line 1 must mention ${re}; got ${JSON.stringify(lines[0])}`);
  }
  for (const re of [/\bc80\s+callers\b/, /\bc80\s+refs\b/, /\bprovenZero\b/, /\bc80\s+verify\b/]) {
    assert.match(lines[1], re, `${label}: line 2 must mention ${re}; got ${JSON.stringify(lines[1])}`);
  }
  return trimmed;
}

function assertGitStatusCleanSnapshot(repoRoot) {
  const hasGit = fs.existsSync(path.join(repoRoot, ".git"));
  if (!hasGit) return null;
  const res = spawnSync("git", ["status", "--porcelain"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.strictEqual(res.status, 0, `git status --porcelain failed in ${repoRoot}: ${res.stderr}`);
  return res.stdout;
}

function probeRepoWithFiles(envVarName, defaultPaths, requiredRelFiles, label) {
  const candidates = [
    ...new Set(process.env[envVarName] ? [process.env[envVarName]] : defaultPaths),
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
      let missing = null;
      for (const rel of requiredRelFiles) {
        const full = path.join(canon, rel);
        try {
          fs.accessSync(full, fs.constants.R_OK);
        } catch (err) {
          missing = `${rel} (${err?.code || "missing"})`;
          break;
        }
      }
      if (missing) {
        errors.push(`${candidate} (missing ${missing})`);
        continue;
      }
      return { ok: true, root: canon };
    } catch (err) {
      errors.push(`${candidate} (${err?.code || err?.message || "unknown"})`);
    }
  }
  return { ok: false, reason: `${label} inaccessible: ${errors.join("; ")}` };
}

function probeTokio1541Access() {
  const candidates = [];
  if (process.env.C80_TOKIO_ROOT) {
    candidates.push(process.env.C80_TOKIO_ROOT);
  }
  candidates.push(
    "/home/utilitydelta/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-1.54.1",
  );
  const cargoRegistrySrc = path.join(os.homedir(), ".cargo", "registry", "src");
  try {
    for (const ent of fs.readdirSync(cargoRegistrySrc, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      candidates.push(path.join(cargoRegistrySrc, ent.name, "tokio-1.54.1"));
    }
  } catch {
    // Registry dir absent or unreadable.
  }
  return probeRepoWithFiles(
    "C80_TOKIO_ROOT",
    candidates,
    ["Cargo.toml", "src/net/tcp/stream.rs"],
    "tokio-1.54.1",
  );
}

function snapshotNonGitTreeState(rootDir, watchRelPaths) {
  const rootEntries = fs.readdirSync(rootDir).sort();
  const files = {};
  for (const rel of watchRelPaths) {
    const full = path.join(rootDir, rel);
    try {
      const st = fs.statSync(full);
      files[rel] = st.isDirectory()
        ? { kind: "dir", entries: fs.readdirSync(full).sort() }
        : { kind: "file", size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      files[rel] = null;
    }
  }
  return { rootEntries, files };
}

// ===========================================================================
// 1. Section 6D — `v0.7.0` Version, Help, Status, Docs, Skill,
//    `AGENTS_POINTER` & Tarball Parity
// ===========================================================================

test("contract [6D.1 version & help]: version.ts, c80 --version/-v, c80 --help/-h, and c80 skill --json report 0.7.0 with zero daemon spawn", async () => {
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

  const rt = mkRuntimeDir("c80v92ver-");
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

  for (const flag of ["--help", "-h"]) {
    const res = await runC80([flag], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
    assert.strictEqual(
      res.status,
      0,
      `c80 ${flag} must exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`,
    );
    assert.strictEqual(res.stderr, "", `c80 ${flag} must emit empty stderr`);
    assert.match(res.stdout, /\bc80\s+<command>/, `c80 ${flag} must show usage banner`);
    for (const cmd of ["find", "outline", "body", "callers", "refs", "pack", "shape", "verify", "skill", "stats", "status", "stop"]) {
      assert.match(res.stdout, new RegExp(`\\b${cmd}\\b`), `c80 ${flag} must document "${cmd}"`);
    }
    // If help includes a semver banner, it must be 0.7.0 (never stale 0.6.0).
    const verInHelp = res.stdout.match(/\bv?0\.\d+\.\d+\b/);
    if (verInHelp) {
      assert.ok(
        verInHelp[0].endsWith(EXPECTED_VERSION),
        `c80 ${flag} printed stale version ${verInHelp[0]}; expected ${EXPECTED_VERSION}`,
      );
    }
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

  assert.deepStrictEqual(fs.readdirSync(rt), [], "version, help, and skill checks must NEVER spawn c80d");
});

test("contract [6D.2 status version 0.7.0]: c80 status --json is non-spawning when cold and reports result.version === 0.7.0 when warm", async () => {
  const ws = mkTempDir("c80-v92-stat-");
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"));
  writeFile(
    path.join(ws, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "CommonJS", noEmit: true }, include: ["src"] }, null, 2) + "\n",
  );
  writeFile(
    path.join(ws, "src", "ping.ts"),
    "export function pingValue(x: number): number {\n  return x + 1;\n}\n",
  );

  await withRepoDaemon(
    ws,
    async (run) => {
      const opts = { cwd: ws, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 60000 };

      // Cold status check must not spawn c80d.
      const cold = await runC80(["status", "--root", ws, "--json"], opts);
      assert.strictEqual(cold.status, 0, `${cold.stdout}\n${cold.stderr}`);
      assertValidEnvelope(cold, "cold status --json", "status");
      assert.strictEqual(cold.json.ok, true);
      assert.strictEqual(cold.json.result.running, false);
      assert.deepStrictEqual(fs.readdirSync(run.runtimeDir), [], "cold c80 status must NOT spawn c80d");

      // Warm via outline, then inspect status --json.
      const warm = await runC80(["outline", "src/ping.ts", "--root", ws, "--wait-ready", "45000", "--json"], opts);
      snapshotDaemonTree(run);
      assert.strictEqual(warm.status, 0, `${warm.stdout}\n${warm.stderr}`);
      assertValidEnvelope(warm, "warm outline --json", "outline");
      assert.strictEqual(warm.json.ok, true);

      const statusRes = await runC80(["status", "--root", ws, "--json"], opts);
      assert.strictEqual(statusRes.status, 0, `${statusRes.stdout}\n${statusRes.stderr}`);
      assertValidEnvelope(statusRes, "warm status --json", "status");
      assert.strictEqual(statusRes.json.ok, true);
      assert.strictEqual(statusRes.json.result.running, true);
      assert.strictEqual(
        statusRes.json.result.version,
        EXPECTED_VERSION,
        `c80 status --json result.version must be "${EXPECTED_VERSION}", got ${JSON.stringify(statusRes.json.result.version)}`,
      );
      assert.ok(Number.isInteger(statusRes.json.result.pid) && statusRes.json.result.pid > 1);

      await assertCleanStopAndZeroOrphans(run, "6D.2-status-version");
    },
    { envPath: PATH_WITH_BIN },
  );
});

test("contract [6D.3 SKILL.md & AGENTS_POINTER parity]: byte-identical c80 skill across SKILL-template.md, .claude, .agents, and 2-line bullet AGENTS_POINTER across all copies + AGENTS.md", async () => {
  const templateSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const claudeSkillRepo = fs.readFileSync(CLAUDE_SKILL_PATH, "utf8");
  const agentsSkillRepo = fs.readFileSync(AGENTS_SKILL_PATH, "utf8");
  const readmeContent = fs.readFileSync(CLI_README_PATH, "utf8");
  const agentsMdContent = fs.readFileSync(AGENTS_MD_PATH, "utf8");
  const rt = mkRuntimeDir("c80v92ptr-");

  // 1. `c80 skill` stdout byte-identical to template, .claude, and .agents.
  const plainRes = await runC80(["skill"], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
  assert.strictEqual(plainRes.status, 0, `c80 skill stderr=${JSON.stringify(plainRes.stderr)}`);
  assert.strictEqual(plainRes.stderr, "");
  assert.strictEqual(
    plainRes.stdout,
    templateSkill,
    "c80 skill stdout must be byte-identical to docs/c80-cli/SKILL-template.md",
  );
  assert.strictEqual(
    plainRes.stdout,
    claudeSkillRepo,
    "c80 skill stdout must be byte-identical to .claude/skills/c80/SKILL.md",
  );
  assert.strictEqual(
    plainRes.stdout,
    agentsSkillRepo,
    "c80 skill stdout must be byte-identical to .agents/skills/c80/SKILL.md",
  );

  // 2. `c80 skill --pointer` exact 2 bullet lines.
  const ptrRes = await runC80(["skill", "--pointer"], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
  assert.strictEqual(ptrRes.status, 0, `c80 skill --pointer stderr=${JSON.stringify(ptrRes.stderr)}`);
  assert.strictEqual(ptrRes.stderr, "");
  const cliPointer = assertTwoLineBulletPointerContract(ptrRes.stdout, "c80 skill --pointer");

  // 3. `c80 skill --json` parity.
  const jsonRes = await runC80(["skill", "--json"], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
  assert.strictEqual(jsonRes.status, 0, jsonRes.stderr);
  assertValidEnvelope(jsonRes, "c80 skill --json", "skill");
  assert.strictEqual(jsonRes.json.ok, true);
  assert.strictEqual(jsonRes.json.result.agentsPointer, cliPointer);
  assert.strictEqual(jsonRes.json.result.skillMarkdown, templateSkill);

  // 4. `src/cli/commands/skill.ts` AGENTS_POINTER parity.
  const skillTsPointer = extractAgentsPointerFromSkillTs(SKILL_TS_PATH);
  assert.ok(skillTsPointer !== null, "must parse exported AGENTS_POINTER in src/cli/commands/skill.ts");
  assertTwoLineBulletPointerContract(skillTsPointer, "src/cli/commands/skill.ts AGENTS_POINTER");
  assert.strictEqual(skillTsPointer.trim(), cliPointer);

  // 5. Fenced 2-line pointer block in SKILL-template.md, .claude, .agents, and README.md.
  for (const [label, md] of [
    ["docs/c80-cli/SKILL-template.md", templateSkill],
    [".claude/skills/c80/SKILL.md", claudeSkillRepo],
    [".agents/skills/c80/SKILL.md", agentsSkillRepo],
  ]) {
    const sec = extractMarkdownSection(md, /^##\s+2-Line\s+`AGENTS\.md`\s+Pointer\b/i, 2);
    assert.ok(sec, `${label} must contain a \`## 2-Line \`AGENTS.md\` Pointer\` section`);
    const block = extractFirstFencedBlockText(sec);
    assert.ok(block !== null, `${label} pointer section must contain a fenced block`);
    assertTwoLineBulletPointerContract(block, `${label} pointer block`);
    assert.strictEqual(block, cliPointer, `${label} pointer block must match c80 skill --pointer byte-for-byte`);
  }

  const readmePointer = extractReadmePointerBlockText(readmeContent);
  assert.ok(readmePointer !== null, "docs/c80-cli/README.md must contain a fenced AGENTS.md pointer block");
  assertTwoLineBulletPointerContract(readmePointer, "docs/c80-cli/README.md pointer block");
  assert.strictEqual(
    readmePointer,
    cliPointer,
    "docs/c80-cli/README.md pointer block must match c80 skill --pointer byte-for-byte",
  );

  // 6. Repo `AGENTS.md` pointer block byte-for-byte parity.
  const agentsMdPointer = extractAgentsMdPointerBullets(agentsMdContent);
  assert.ok(agentsMdPointer !== null, "AGENTS.md must contain the 2-line bullet block under `## Code Navigation`");
  assertTwoLineBulletPointerContract(agentsMdPointer, "AGENTS.md Code Navigation pointer block");
  assert.strictEqual(
    agentsMdPointer,
    cliPointer,
    "AGENTS.md 2-line pointer block must match c80 skill --pointer byte-for-byte",
  );

  // 7. `c80 skill --install --dir <tmp>` writes byte-identical files and prints pointer.
  const installWs = mkTempDir("c80-v92-skill-inst-");
  const instRes = await runC80(["skill", "--install", "--dir", installWs], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(instRes.status, 0, `c80 skill --install stderr=${JSON.stringify(instRes.stderr)}`);
  assert.ok(instRes.stdout.includes(cliPointer), "c80 skill --install stdout must include exact 2-line AGENTS_POINTER");
  assert.strictEqual(
    fs.readFileSync(path.join(installWs, ".claude", "skills", "c80", "SKILL.md"), "utf8"),
    templateSkill,
  );
  assert.strictEqual(
    fs.readFileSync(path.join(installWs, ".agents", "skills", "c80", "SKILL.md"), "utf8"),
    templateSkill,
  );

  assert.deepStrictEqual(fs.readdirSync(rt), [], "c80 skill subcommands must spawn zero daemons");
});

test("contract [6D.4 docs/c80-cli/SKILL-template.md]: explicitly documents all v0.7.0 features", (t) => {
  t.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs live in docs/c80-cli/README.md and parity is checked by c80-v98-p4-oracle.test.cjs");
  return;
  const content = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  assert.ok(content.trim().length > 0, "SKILL-template.md must be non-empty");

  const outlineSec = extractMarkdownSection(content, /^##\s+`?c80 outline`?\b/, 2);
  const bodySec = extractMarkdownSection(content, /^##\s+`?c80 body`?\b/, 2);
  const callersSec = extractMarkdownSection(content, /^##\s+`?c80 callers`?\b/, 2);
  const refsSec = extractMarkdownSection(content, /^##\s+`?c80 refs`?\b/, 2);

  assert.ok(outlineSec, "SKILL-template.md must have a `## `c80 outline`` section");
  assert.ok(bodySec, "SKILL-template.md must have a `## `c80 body`` section");
  assert.ok(callersSec, "SKILL-template.md must have a `## `c80 callers`` section");
  assert.ok(refsSec, "SKILL-template.md must have a `## `c80 refs`` section");

  const requiredRows = [
    // 1. Rust impl-block addressing
    {
      row: "body documents Rust `impl Type` addressing (`<file>::impl ...`)",
      target: bodySec,
      re: /::\s*impl(?:\s*<[^>]+>)?\s+[A-Za-z_<]/,
    },
    {
      row: "body documents Rust trait impl addressing (`impl Trait for Type` / `Trait for Type`)",
      target: bodySec,
      re: /\b(?:impl\s+)?[A-Za-z_<>':]+\s+for\s+[A-Za-z_<>':]+/,
    },
    {
      row: "body documents bare Rust `\"impl Type\"` without filepath",
      target: bodySec,
      re: /["']impl\s+[A-Za-z_<][^"']*["']|bare[^\n]*\bimpl\b|\bimpl\b[^\n]*bare/i,
    },
    {
      row: "body documents `<file>:<impl-line>` / `<file>:<line>` addressing for impl blocks",
      target: bodySec,
      re: /<file>:<impl[- ]?line>|\bimpl\b[^\n]{0,160}(?:<file>:(?:<)?(?:impl[- ]?)?line>?|:\d+)|(?:<file>:(?:<)?(?:impl[- ]?)?line>?|:\d+)[^\n]{0,160}\bimpl\b/i,
    },
    // 2. Line-centered slicing for `c80 body <file>:<line>`
    {
      row: "body documents line-centered slicing for `<file>:<line>` under `--budget`/`--max-lines`",
      target: bodySec,
      re: /line[- ]?center(?:ed|ing|s)?|center(?:ed|ing|s)\s+(?:the\s+)?(?:slice|window|on|around)\b|anchoredLine/i,
    },
    // 3. Rust wrapper-macro visibility & declarative-macro fallback
    {
      row: "outline/skill documents Rust wrapper-macro visibility (`cfg_*! { ... }`)",
      target: `${outlineSec}\n${bodySec}`,
      re: /cfg_[a-z0-9_*]*!|wrapper[- ]?macro/i,
    },
    {
      row: "body documents declarative-macro `:line` and same-file `macro_rules!` `Type::method` fallback",
      target: bodySec,
      re: /macro_rules!|macroGenerated|macro[- ]?generated/i,
    },
    // 4. Kind-tagged `ambiguous-symbol` candidates (`[field]` vs `[method]`, `<file>:<line>` hint)
    {
      row: "skill documents kind-tagged ambiguous-symbol candidates (`[field]` / `[method]`)",
      target: content,
      re: /\[field\][\s\S]{0,60}\[method\]|\[method\][\s\S]{0,60}\[field\]|kind[- ]?tag/i,
    },
    {
      row: "skill documents `<file>:<line>` disambiguation hint on ambiguous-symbol",
      target: content,
      re: /ambiguous-symbol[\s\S]{0,600}(?:<file>:<line>|re-run\s+with\s+[^\n]*:<line>)|(?:<file>:<line>|re-run\s+with\s+[^\n]*:<line>)[\s\S]{0,600}ambiguous-symbol/i,
    },
    // 5. `c80 refs` and `c80 callers` Rust `pub use` barrel re-export resolution
    {
      row: "refs documents Rust `pub use` barrel re-export resolution",
      target: refsSec,
      re: /pub\s+use|re-?export|reexportedFrom|barrel/i,
    },
    {
      row: "callers documents Rust `pub use` barrel re-export resolution",
      target: callersSec,
      re: /pub\s+use|re-?export|reexportedFrom|barrel/i,
    },
  ];

  for (const item of requiredRows) {
    assert.match(
      item.target,
      item.re,
      `docs/c80-cli/SKILL-template.md missing required v0.7.0 documentation [${item.row}] (pattern ${item.re})`,
    );
  }
});

test("contract [6D.5 docs/c80-cli/README.md]: explicitly documents all v0.7.0 capabilities including c80d auto-restart", () => {
  const content = fs.readFileSync(CLI_README_PATH, "utf8");
  assert.ok(content.trim().length > 0, "docs/c80-cli/README.md must be non-empty");

  const outlineSec = extractMarkdownSection(content, /^###\s+`?c80 outline`?\b/, 3);
  const bodySec = extractMarkdownSection(content, /^###\s+`?c80 body`?\b/, 3);
  const callersSec = extractMarkdownSection(content, /^###\s+`?c80 callers`?\b/, 3);
  const refsSec = extractMarkdownSection(content, /^###\s+`?c80 refs`?\b/, 3);

  assert.ok(outlineSec, "README.md must have a `### `c80 outline`` section");
  assert.ok(bodySec, "README.md must have a `### `c80 body`` section");
  assert.ok(callersSec, "README.md must have a `### `c80 callers`` section");
  assert.ok(refsSec, "README.md must have a `### `c80 refs`` section");

  const requiredRows = [
    {
      row: "body documents Rust `impl Type` addressing (`<file>::impl ...`)",
      target: bodySec,
      re: /::\s*impl(?:\s*<[^>]+>)?\s+[A-Za-z_<]/,
    },
    {
      row: "body documents Rust trait impl addressing (`impl Trait for Type` / `Trait for Type`)",
      target: bodySec,
      re: /\b(?:impl\s+)?[A-Za-z_<>':]+\s+for\s+[A-Za-z_<>':]+/,
    },
    {
      row: "body documents bare Rust `\"impl Type\"` without filepath",
      target: bodySec,
      re: /["']impl\s+[A-Za-z_<][^"']*["']|bare[^\n]*\bimpl\b|\bimpl\b[^\n]*bare/i,
    },
    {
      row: "body documents `<file>:<impl-line>` / `<file>:<line>` addressing for impl blocks",
      target: bodySec,
      re: /<file>:<impl[- ]?line>|\bimpl\b[^\n]{0,160}(?:<file>:(?:<)?(?:impl[- ]?)?line>?|:\d+)|(?:<file>:(?:<)?(?:impl[- ]?)?line>?|:\d+)[^\n]{0,160}\bimpl\b/i,
    },
    {
      row: "body documents line-centered slicing for `<file>:<line>` under `--budget`/`--max-lines`",
      target: bodySec,
      re: /line[- ]?center(?:ed|ing|s)?|center(?:ed|ing|s)\s+(?:the\s+)?(?:slice|window|on|around)\b|anchoredLine/i,
    },
    {
      row: "outline/body documents Rust wrapper-macro visibility (`cfg_*! { ... }`)",
      target: `${outlineSec}\n${bodySec}`,
      re: /cfg_[a-z0-9_*]*!|wrapper[- ]?macro/i,
    },
    {
      row: "body documents declarative-macro `:line` and `macro_rules!` `Type::method` fallback",
      target: bodySec,
      re: /macro_rules!|macroGenerated|macro[- ]?generated/i,
    },
    {
      row: "README documents kind-tagged ambiguous-symbol candidates (`[field]` / `[method]`)",
      target: content,
      re: /\[field\][\s\S]{0,60}\[method\]|\[method\][\s\S]{0,60}\[field\]|kind[- ]?tag/i,
    },
    {
      row: "README documents `<file>:<line>` disambiguation hint on ambiguous-symbol",
      target: content,
      re: /ambiguous-symbol[\s\S]{0,600}(?:<file>:<line>|re-run\s+with\s+[^\n]*:<line>)|(?:<file>:<line>|re-run\s+with\s+[^\n]*:<line>)[\s\S]{0,600}ambiguous-symbol/i,
    },
    {
      row: "refs documents Rust `pub use` barrel re-export resolution",
      target: refsSec,
      re: /pub\s+use|re-?export|reexportedFrom|barrel/i,
    },
    {
      row: "callers documents Rust `pub use` barrel re-export resolution",
      target: callersSec,
      re: /pub\s+use|re-?export|reexportedFrom|barrel/i,
    },
    {
      row: "README documents `c80d` automatic version-mismatch restart",
      target: content,
      re: /version[- ]?mismatch[\s\S]{0,160}restart|auto[- ]?restart[\s\S]{0,160}version|restart(?:s|ed|ing)?[\s\S]{0,120}(?:older|stale|mismatch(?:ed)?)[^\n]*daemon/i,
    },
  ];

  for (const item of requiredRows) {
    assert.match(
      item.target,
      item.re,
      `docs/c80-cli/README.md missing required v0.7.0 documentation [${item.row}] (pattern ${item.re})`,
    );
  }
});

test("contract [6D.6 docs/cli-roadmap.md]: records Session 4F (v0.7.0) as shipped/delivered alongside 4D and 4E", (t) => {
  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const content = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");
  const lines = content.split(/\r?\n/);

  const row4d = lines.find((line) => /^\|\s*\*\*4D\b/.test(line));
  assert.ok(row4d, "docs/cli-roadmap.md overview table must keep Session 4D row");
  assert.match(row4d, /\bv?0\.5\.0\b/);
  assert.match(row4d, /\bDone\b/i);

  const row4e = lines.find((line) => /^\|\s*\*\*4E\b/.test(line));
  assert.ok(row4e, "docs/cli-roadmap.md overview table must keep Session 4E row");
  assert.match(row4e, /\bv?0\.6\.0\b/);
  assert.match(row4e, /\bDone\b/i);

  const row4f = lines.find((line) => /^\|\s*\*\*4F\b/.test(line));
  assert.ok(row4f, "docs/cli-roadmap.md overview table must have a Session 4F row");
  assert.match(row4f, /\bv?0\.7\.0\b/, `Session 4F table row must reference v0.7.0: ${row4f}`);
  assert.match(
    row4f,
    /\b(?:Done|Shipped|Delivered)\b/i,
    `Session 4F table row must mark v0.7.0 as Done/Shipped/Delivered: ${row4f}`,
  );
  assert.doesNotMatch(
    row4f,
    /\b(?:Deferred|Planned|In\s+Progress|Pending)\b/i,
    `Session 4F table row must not be Deferred/Planned/In Progress: ${row4f}`,
  );

  const sec4f = extractMarkdownSection(content, /^##\s+Session\s+4F\b/i, 2);
  assert.ok(sec4f, "docs/cli-roadmap.md must have a `## Session 4F` section");
  const combined4f = `${row4f}\n${sec4f}`;

  const required4fRows = [
    { row: "v0.7.0 version", re: /\bv?0\.7\.0\b/ },
    { row: "session-v92 reference", re: /session-v92/ },
    { row: "Rust impl-block addressing", re: /\bimpl\b[^\n]*(?:block|address|Trait\s+for\s+Type)/i },
    { row: "line-centered slicing", re: /line[- ]?center(?:ed|ing)|anchoredLine|body\s+[^\n]*:line/i },
    { row: "wrapper-macro visibility & declarative-macro fallback", re: /wrapper[- ]?macro|cfg_[a-z0-9_*]*!|macro_rules!/i },
    { row: "kind-tagged ambiguous-symbol", re: /ambiguous-symbol|\[field\]|\[method\]|kind[- ]?tag/i },
    { row: "refs/callers pub use barrel re-exports", re: /pub\s+use|re-?export|barrel/i },
    { row: "c80d version-mismatch auto-restart", re: /version[- ]?mismatch|auto[- ]?restart|restart/i },
  ];

  for (const item of required4fRows) {
    assert.match(
      combined4f,
      item.re,
      `docs/cli-roadmap.md Session 4F missing required v0.7.0 coverage [${item.row}] (pattern ${item.re})`,
    );
  }
});

test("contract [6D.7 tarball @utilitydelta/c80@0.7.0]: exact 7 entries, version 0.7.0, zero new deps, zero vscode refs, and out-of-repo smoke", async (t) => {
  assert.ok(fs.existsSync(STAGE_SCRIPT), `missing ${STAGE_SCRIPT}`);
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const expectedReadme = fs.readFileSync(CLI_README_PATH, "utf8");
  const expectedLicense = fs.readFileSync(LICENSE_PATH, "utf8");
  const expectedTgzName = `utilitydelta-c80-${EXPECTED_VERSION}.tgz`;

  // Stage strictly into an isolated temp dir so parallel tests never pollute repo root.
  const stageDir = mkTempDir("c80-v92-stage-");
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

  // Extract strictly outside REPO_ROOT.
  const installDir = mkTempDir("c80-v92-pkg-");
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

  await t.test("6D.7a: tarball filename (utilitydelta-c80-0.7.0.tgz), dist/c80-pkg parity, and package.json metadata", () => {
    assert.strictEqual(
      actualTgzNames[0],
      expectedTgzName,
      `expected tarball filename "${expectedTgzName}", got ${JSON.stringify(actualTgzNames[0])}`,
    );

    // If dist/c80-pkg exists in the repo (created by `npm run pack:cli`), verify the 0.7.0 tarball is present and matches exact 7 entries.
    if (fs.existsSync(DIST_PKG_DIR)) {
      const repoTgz = path.join(DIST_PKG_DIR, expectedTgzName);
      assert.ok(
        fs.existsSync(repoTgz),
        `expected packaged tarball at ${repoTgz} (run npm run pack:cli)`,
      );
      const repoTarList = spawnSync("tar", ["-tzf", repoTgz], { encoding: "utf8", timeout: 30000 });
      assert.strictEqual(repoTarList.status, 0, `tar -tzf ${repoTgz} failed: ${repoTarList.stderr}`);
      assert.deepStrictEqual(
        (repoTarList.stdout || "").trim().split(/\r?\n/).filter(Boolean).sort(),
        [...EXPECTED_TARBALL_ENTRIES].sort(),
        `${repoTgz} entries must match exact 7-file contract`,
      );
    }

    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    assert.strictEqual(pkgJson.name, "@utilitydelta/c80");
    assert.strictEqual(pkgJson.version, EXPECTED_VERSION);
    assert.strictEqual(pkgJson.bin?.c80, "dist/c80.cjs");
    assert.strictEqual(pkgJson.engines?.node, ">=22");
    assert.strictEqual(pkgJson.engines?.vscode, undefined, "packaged package.json must not declare engines.vscode");
    assert.strictEqual(pkgJson.contributes, undefined, "packaged package.json must not carry VS Code contributes");
    assert.strictEqual(pkgJson.activationEvents, undefined);
    assert.strictEqual(pkgJson.main, undefined);

    // Zero new runtime npm dependencies (preserves the single `pyright` dependency from v0.6.0).
    const depKeys = Object.keys(pkgJson.dependencies || {}).sort();
    assert.deepStrictEqual(
      depKeys,
      ["pyright"],
      `packaged package.json must carry zero new runtime dependencies (only pyright); got ${JSON.stringify(pkgJson.dependencies)}`,
    );
    assert.ok(typeof pkgJson.dependencies.pyright === "string" && pkgJson.dependencies.pyright.length > 0);
    assert.strictEqual(typeof pkgJson.description, "string");
    assert.ok(pkgJson.description.trim().length > 0);
    assert.doesNotMatch(pkgJson.description, /\bvscode\b/i);
    assert.ok(
      Array.isArray(pkgJson.keywords) &&
        pkgJson.keywords.length > 0 &&
        pkgJson.keywords.every((k) => typeof k === "string" && !/\bvscode\b/i.test(k)),
    );
  });

  await t.test("6D.7b: exact 7 tarball entries, SKILL/README/LICENSE byte parity, and AST zero-vscode check", async () => {
    const tarList = spawnSync("tar", ["-tzf", stagedTgzPath], { encoding: "utf8", timeout: 30000 });
    assert.strictEqual(tarList.status, 0, `tar -tzf failed: ${tarList.stderr}`);
    const actualEntries = (tarList.stdout || "").trim().split(/\r?\n/).filter(Boolean).sort();
    assert.deepStrictEqual(
      actualEntries,
      [...EXPECTED_TARBALL_ENTRIES].sort(),
      "tarball entries must match exact 7-file contract",
    );

    assert.strictEqual(fs.readFileSync(path.join(pkgDir, "SKILL.md"), "utf8"), expectedSkill);
    assert.strictEqual(fs.readFileSync(path.join(pkgDir, "README.md"), "utf8"), expectedReadme);
    assert.strictEqual(fs.readFileSync(path.join(pkgDir, "LICENSE"), "utf8"), expectedLicense);

    const stageMod = await import(pathToFileURL(STAGE_SCRIPT).href);
    assert.strictEqual(typeof stageMod.assertZeroVscodeCodeRefs, "function");

    // Non-vacuous canary check.
    const canaryFile = path.join(mkTempDir("c80-v92-canary-"), "bad.cjs");
    fs.writeFileSync(canaryFile, 'const v = require("vscode"); module.exports = v;\n', "utf8");
    assert.throws(() => stageMod.assertZeroVscodeCodeRefs(canaryFile), /vscode/i);

    for (const bundleName of ["c80.cjs", "c80d.cjs", "tsWorker.cjs"]) {
      const bundlePath = path.join(pkgDir, "dist", bundleName);
      assert.ok(fs.existsSync(bundlePath), `missing packaged bundle ${bundlePath}`);
      stageMod.assertZeroVscodeCodeRefs(bundlePath);
    }
  });

  await t.test("6D.7c: unpacked packaged CLI --version (0.7.0), skill parity, and live TS outline/body/status/stop smoke", async () => {
    const zeroRt = mkRuntimeDir("c80v92p0-");
    const ver = await runC80(["--version"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: zeroRt,
      timeoutMs: 15000,
    });
    assert.strictEqual(ver.status, 0, ver.stderr);
    assert.strictEqual(ver.stdout, `${EXPECTED_VERSION}\n`);
    assert.strictEqual(ver.stderr, "");

    const sk = await runC80(["skill"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: zeroRt,
      timeoutMs: 15000,
    });
    assert.strictEqual(sk.status, 0, sk.stderr);
    assert.strictEqual(
      sk.stdout,
      fs.readFileSync(path.join(pkgDir, "SKILL.md"), "utf8"),
      "packaged c80 skill must be byte-identical to package/SKILL.md",
    );
    assert.deepStrictEqual(fs.readdirSync(zeroRt), [], "packaged --version and skill must not spawn c80d");

    // Live out-of-repo TS fixture with an oversized function to smoke outline, line-centered body, status, and stop.
    const ws = mkTempDir("c80-v92-pkgws-");
    assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), "smoke workspace must live outside REPO_ROOT");
    fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
    fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"));
    writeFile(
      path.join(ws, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "CommonJS", noEmit: true }, include: ["src"] }, null, 2) + "\n",
    );
    const bodyLines = Array.from(
      { length: 220 },
      (_, i) => `  acc += computeStep(${i + 1}, input) + ${i * 3}; // step ${String(i + 1).padStart(3, "0")}`,
    );
    writeFile(
      path.join(ws, "src", "big.ts"),
      [
        "export function computeStep(step: number, input: number): number {",
        "  return step * input + 1;",
        "}",
        "",
        "export function giantPipeline(input: number): number {",
        "  let acc = 0;",
        ...bodyLines,
        "  return acc;",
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

        const outRes = await runC80(["outline", "src/big.ts", "--root", ws, "--wait-ready", "45000", "--json"], opts);
        snapshotDaemonTree(run);
        assert.strictEqual(outRes.status, 0, `${outRes.stdout}\n${outRes.stderr}`);
        assertValidEnvelope(outRes, "packaged outline src/big.ts", "outline");
        assert.strictEqual(outRes.json.ok, true);
        const names = new Set(flattenOutlineSymbols(outRes.json.result.symbols).map((x) => x.sym.name));
        assert.ok(names.has("computeStep") && names.has("giantPipeline"));

        // Line 185 sits deep inside `giantPipeline` (L5..L228).
        const bodyJson = await runC80(["body", "src/big.ts:185", "--budget", "400", "--root", ws, "--json"], opts);
        assert.strictEqual(bodyJson.status, 0, `${bodyJson.stdout}\n${bodyJson.stderr}`);
        assertValidEnvelope(bodyJson, "packaged line-centered body src/big.ts:185", "body");
        assert.strictEqual(bodyJson.json.ok, true);
        const br = bodyJson.json.result;
        assert.ok(br.startLine <= 185 && 185 <= br.endLine, `expected slice to cover L185; got ${br.startLine}..${br.endLine}`);
        assert.strictEqual(br.anchoredLine, 185);
        assert.strictEqual(br.body, sliceDiskLines(path.join(ws, "src", "big.ts"), br.startLine, br.endLine));

        const statusRes = await runC80(["status", "--root", ws, "--json"], opts);
        assert.strictEqual(statusRes.status, 0, `${statusRes.stdout}\n${statusRes.stderr}`);
        assertValidEnvelope(statusRes, "packaged status --json", "status");
        assert.strictEqual(statusRes.json.result.running, true);
        assert.strictEqual(statusRes.json.result.version, EXPECTED_VERSION);

        assertRuntimeDirHasOnlySocketFiles(run.runtimeDir, "packaged v0.7.0 smoke runtimeDir");
        await assertCleanStopAndZeroOrphans(run, "6D.7c-packaged-v070-ts-smoke");
      },
      { binPath: packagedBin, envPath: PATH_WITH_BIN },
    );
  });
});

// ===========================================================================
// 2. Live Read-Only 5-Repo Evidence Repros (`5A`–`5E`)
// ===========================================================================

// ---------------------------------------------------------------------------
// 5A. `column-80` (TypeScript — ALWAYS runs, never skipped!)
// ---------------------------------------------------------------------------

test("live read-only repro 5A [column-80 / TypeScript]: line-centered body on packCore.ts:1525 and c80d.ts:2970 under --budget 2000", async (t) => {
  const packCoreAbs = path.join(REPO_ROOT, "src", "cli", "packCore.ts");
  const c80dAbs = path.join(REPO_ROOT, "src", "cli", "c80d.ts");

  assert.ok(
    readNormalizedDiskLines(packCoreAbs).length >= 1525,
    "src/cli/packCore.ts must have >= 1525 lines for repro 5A",
  );
  assert.ok(
    readNormalizedDiskLines(c80dAbs).length >= 3200,
    "src/cli/c80d.ts must have >= 3200 lines for repro 5A",
  );

  await withRepoDaemon(
    REPO_ROOT,
    async (run) => {
      const opts = {
        cwd: REPO_ROOT,
        runtimeDir: run.runtimeDir,
        envPath: PATH_WITH_BIN,
        timeoutMs: 120000,
      };

      await t.test("5A.1: c80 body src/cli/packCore.ts:1525 --budget 2000 centers around L1525 (JSON, text <= 9,500 B, --raw verbatim)", async () => {
        const jsonRes = await runC80(
          ["body", "src/cli/packCore.ts:1525", "--budget", "2000", "--wait-ready", "45000", "--json"],
          opts,
        );
        snapshotDaemonTree(run);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "5A packCore.ts:1525 --json", "body");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(canonPath(r.file, REPO_ROOT), packCoreAbs);
        assert.ok(
          r.startLine <= 1525 && 1525 <= r.endLine,
          `packCore.ts:1525 must lie inside [${r.startLine}..${r.endLine}]`,
        );
        if (r.startLine > r.defLine) {
          assert.strictEqual(r.anchoredLine, 1525, "anchoredLine must equal 1525 when truncated above");
        }
        assert.strictEqual(
          r.body,
          sliceDiskLines(packCoreAbs, r.startLine, r.endLine, "packCore.ts:1525"),
          "body must match exact verbatim contiguous disk lines",
        );

        const textRes = await runC80(["body", "src/cli/packCore.ts:1525", "--budget", "2000"], opts);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5A packCore.ts:1525 text");
        assertNumberedDiskLinePresent(textRes.stdout, packCoreAbs, 1525, "5A packCore.ts:1525 text");
        if (r.anchoredLine === 1525) {
          assert.ok(
            textRes.stdout.includes("centered on L1525"),
            `expected line-centered preamble mentioning "centered on L1525"; got:\n${textRes.stdout.slice(0, 600)}`,
          );
        }

        const rawRes = await runC80(["body", "src/cli/packCore.ts:1525", "--budget", "2000", "--raw"], opts);
        assert.strictEqual(rawRes.status, 0, `${rawRes.stdout}\n${rawRes.stderr}`);
        assertShellSafeBytes(rawRes.stdout, "5A packCore.ts:1525 --raw");
        assertRawBodyMatchesDisk(rawRes.stdout, packCoreAbs, 1525, "5A packCore.ts:1525 --raw");
      });

      await t.test("5A.2: c80 body src/cli/c80d.ts:2970 & deep dispatch() L3200 --budget 2000 center cleanly (JSON, text <= 9,500 B, --raw verbatim)", async () => {
        // Exact goal.md target `c80d.ts:2970` (may land in a small nested type or inside dispatch depending on line shifts).
        const res2970 = await runC80(["body", "src/cli/c80d.ts:2970", "--budget", "2000", "--json"], opts);
        assert.strictEqual(res2970.status, 0, `${res2970.stdout}\n${res2970.stderr}`);
        assertValidEnvelope(res2970, "5A c80d.ts:2970 --json", "body");
        assert.strictEqual(res2970.json.ok, true);
        const r2970 = res2970.json.result;
        assert.strictEqual(canonPath(r2970.file, REPO_ROOT), c80dAbs);
        assert.ok(
          r2970.startLine <= 2970 && 2970 <= r2970.endLine,
          `c80d.ts:2970 must lie inside [${r2970.startLine}..${r2970.endLine}]`,
        );
        if (r2970.startLine > r2970.defLine) {
          assert.strictEqual(r2970.anchoredLine, 2970, "anchoredLine must equal 2970 when truncated above");
        }
        assert.strictEqual(
          r2970.body,
          sliceDiskLines(c80dAbs, r2970.startLine, r2970.endLine, "c80d.ts:2970"),
          "body must match exact verbatim contiguous disk lines",
        );

        const text2970 = await runC80(["body", "src/cli/c80d.ts:2970", "--budget", "2000"], opts);
        assert.strictEqual(text2970.status, 0, `${text2970.stdout}\n${text2970.stderr}`);
        assertShellSafeBytes(text2970.stdout, "5A c80d.ts:2970 text");
        assertNumberedDiskLinePresent(text2970.stdout, c80dAbs, 2970, "5A c80d.ts:2970 text");
        if (r2970.anchoredLine === 2970) {
          assert.ok(text2970.stdout.includes("centered on L2970"));
        }

        const raw2970 = await runC80(["body", "src/cli/c80d.ts:2970", "--budget", "2000", "--raw"], opts);
        assert.strictEqual(raw2970.status, 0, `${raw2970.stdout}\n${raw2970.stderr}`);
        assertShellSafeBytes(raw2970.stdout, "5A c80d.ts:2970 --raw");
        assertRawBodyMatchesDisk(raw2970.stdout, c80dAbs, 2970, "5A c80d.ts:2970 --raw");

        // Guaranteed deep line inside oversized `dispatch()` (`>1500L`) verifying truncated line-centered slicing.
        const res3200 = await runC80(["body", "src/cli/c80d.ts:3200", "--budget", "2000", "--json"], opts);
        assert.strictEqual(res3200.status, 0, `${res3200.stdout}\n${res3200.stderr}`);
        assertValidEnvelope(res3200, "5A c80d.ts:3200 --json", "body");
        assert.strictEqual(res3200.json.ok, true);
        const r3200 = res3200.json.result;
        assert.strictEqual(canonPath(r3200.file, REPO_ROOT), c80dAbs);
        assert.ok(
          r3200.startLine <= 3200 && 3200 <= r3200.endLine,
          `c80d.ts:3200 must lie inside [${r3200.startLine}..${r3200.endLine}]`,
        );
        assert.strictEqual(r3200.truncated, true, "c80d.ts:3200 inside oversized dispatch() must truncate under --budget 2000");
        assert.strictEqual(r3200.anchoredLine, 3200, "c80d.ts:3200 inside oversized dispatch() must set anchoredLine === 3200");
        assert.strictEqual(
          r3200.body,
          sliceDiskLines(c80dAbs, r3200.startLine, r3200.endLine, "c80d.ts:3200"),
          "body must match exact verbatim contiguous disk lines",
        );

        const text3200 = await runC80(["body", "src/cli/c80d.ts:3200", "--budget", "2000"], opts);
        assert.strictEqual(text3200.status, 0, `${text3200.stdout}\n${text3200.stderr}`);
        assertShellSafeBytes(text3200.stdout, "5A c80d.ts:3200 text");
        assertNumberedDiskLinePresent(text3200.stdout, c80dAbs, 3200, "5A c80d.ts:3200 text");
        assert.ok(
          text3200.stdout.includes("centered on L3200"),
          `expected line-centered preamble mentioning "centered on L3200"; got:\n${text3200.stdout.slice(0, 600)}`,
        );

        const raw3200 = await runC80(["body", "src/cli/c80d.ts:3200", "--budget", "2000", "--raw"], opts);
        assert.strictEqual(raw3200.status, 0, `${raw3200.stdout}\n${raw3200.stderr}`);
        assertShellSafeBytes(raw3200.stdout, "5A c80d.ts:3200 --raw");
        assertRawBodyMatchesDisk(raw3200.stdout, c80dAbs, 3200, "5A c80d.ts:3200 --raw");
      });

      await t.test("5A.3: clean stop leaves zero orphan c80d/tsWorker PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "5A-column-80");
      });
    },
    { envPath: PATH_WITH_BIN },
  );
});

// ---------------------------------------------------------------------------
// 5B-1. `celeriant-net-lead` (Rust — skip-guarded when repo/Rust unavailable)
// ---------------------------------------------------------------------------

test("live read-only repro 5B-1 [celeriant-net-lead / Rust]: impl addressing, ResponseHead<'a>, kind-tagged ambiguity + :28 refs, bare impl Tape, struct compat", async (t) => {
  const probe = probeRepoWithFiles(
    "C80_CELERIANT_NET_LEAD_ROOT",
    [
      "/home/utilitydelta/work/celeriant/celeriant-net-lead",
      path.resolve(REPO_ROOT, "..", "..", "celeriant", "celeriant-net-lead"),
    ],
    [
      "crates/celeriant_http/src/response_head.rs",
      "crates/celeriant_net_sim/src/tape.rs",
      "crates/celeriant_net_sim/src/seam_ledger.rs",
      "crates/celeriant_net_sim/src/fault_book.rs",
      "crates/celeriant_net_sim/src/server.rs",
    ],
    "celeriant-net-lead",
  );
  if (!probe.ok) return t.skip(probe.reason);
  if (!HAS_RUST) return t.skip("rust-analyzer and/or cargo not available on PATH");

  const netLeadRoot = probe.root;
  const gitBefore = assertGitStatusCleanSnapshot(netLeadRoot);
  const targetDir = mkTempDir("c80-v92-netlead-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };

  const responseHeadAbs = path.join(netLeadRoot, "crates", "celeriant_http", "src", "response_head.rs");
  const tapeAbs = path.join(netLeadRoot, "crates", "celeriant_net_sim", "src", "tape.rs");

  await withRepoDaemon(
    netLeadRoot,
    async (run) => {
      const opts = {
        cwd: netLeadRoot,
        runtimeDir: run.runtimeDir,
        envExtra: cargoEnv,
        timeoutMs: 180000,
      };

      await t.test("5B-1.1: response_head.rs impl ResponseHead & impl<'a> ResponseHead<'a> -> kind impl covering L33..L53", async () => {
        const r1Res = await runC80(
          ["body", "crates/celeriant_http/src/response_head.rs::impl ResponseHead", "--wait-ready", "60000", "--json"],
          opts,
        );
        snapshotDaemonTree(run);
        assert.strictEqual(r1Res.status, 0, `${r1Res.stdout}\n${r1Res.stderr}`);
        assertValidEnvelope(r1Res, "5B-1 impl ResponseHead", "body");
        assert.strictEqual(r1Res.json.ok, true);
        const r1 = r1Res.json.result;
        assert.strictEqual(r1.kind, "impl");
        assert.strictEqual(r1.languageId, "rust");
        assert.strictEqual(canonPath(r1.file, netLeadRoot), responseHeadAbs);
        assert.ok(r1.startLine <= 33 && r1.endLine >= 53, `expected impl ResponseHead covering L33..L53; got L${r1.startLine}..L${r1.endLine}`);
        assert.strictEqual(r1.body, sliceDiskLines(responseHeadAbs, r1.startLine, r1.endLine));

        const r2Res = await runC80(
          ["body", "crates/celeriant_http/src/response_head.rs::impl<'a> ResponseHead<'a>", "--json"],
          opts,
        );
        assert.strictEqual(r2Res.status, 0, `${r2Res.stdout}\n${r2Res.stderr}`);
        assertValidEnvelope(r2Res, "5B-1 impl<'a> ResponseHead<'a>", "body");
        assert.strictEqual(r2Res.json.ok, true);
        const r2 = r2Res.json.result;
        assert.strictEqual(r2.kind, "impl");
        assert.strictEqual(r2.startLine, r1.startLine);
        assert.strictEqual(r2.endLine, r1.endLine);

        const textRes = await runC80(["body", "crates/celeriant_http/src/response_head.rs::impl ResponseHead"], opts);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5B-1 impl ResponseHead text");
      });

      await t.test("5B-1.2: response_head.rs::ResponseHead<'a> -> kind struct covering L22..L31", async () => {
        const res = await runC80(
          ["body", "crates/celeriant_http/src/response_head.rs::ResponseHead<'a>", "--json"],
          opts,
        );
        assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assertValidEnvelope(res, "5B-1 ResponseHead<'a>", "body");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assert.strictEqual(r.kind, "struct");
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(canonPath(r.file, netLeadRoot), responseHeadAbs);
        assert.ok(r.startLine <= 22 && r.endLine >= 31, `expected struct ResponseHead covering L22..L31; got L${r.startLine}..L${r.endLine}`);
        assert.ok(r.body.includes("struct ResponseHead"));
        assert.strictEqual(r.body, sliceDiskLines(responseHeadAbs, r.startLine, r.endLine));
      });

      await t.test("5B-1.3: refs ResponseHead::head_length refuses ambiguous-symbol with [field] L28 vs [method] L42 + hint; :28 resolves field refs", async () => {
        const ambJson = await runC80(
          ["refs", "crates/celeriant_http/src/response_head.rs::ResponseHead::head_length", "--json"],
          opts,
        );
        assert.strictEqual(ambJson.status, 2, `ambiguous refs must exit 2; got ${ambJson.status}\n${ambJson.stdout}\n${ambJson.stderr}`);
        assertValidEnvelope(ambJson, "5B-1 ambiguous refs --json", "refs");
        assert.strictEqual(ambJson.json.ok, false);
        assert.strictEqual(ambJson.json.error?.code, "ambiguous-symbol");

        const errMsg = String(ambJson.json.error?.message || "");
        assert.match(errMsg, /:28\b[^\n]*\[field\]/, `error.message must tag L28 as [field]; got: ${errMsg}`);
        assert.match(errMsg, /:42\b[^\n]*\[method\]/, `error.message must tag L42 as [method]; got: ${errMsg}`);
        assert.match(errMsg, /re-run\s+with\s+[^\n]*:<line>|<file>:<line>|response_head\.rs:<line>/i, `error.message must include <file>:<line> hint; got: ${errMsg}`);

        const candidates = Array.isArray(ambJson.json.error?.candidates)
          ? ambJson.json.error.candidates
          : Array.isArray(ambJson.json.error?.details?.candidates)
            ? ambJson.json.error.details.candidates
            : null;
        if (candidates) {
          assert.ok(
            candidates.some((c) => c.kind === "field" && c.line === 28),
            `candidates must include { kind: "field", line: 28 }; got ${JSON.stringify(candidates)}`,
          );
          assert.ok(
            candidates.some((c) => c.kind === "method" && c.line === 42),
            `candidates must include { kind: "method", line: 42 }; got ${JSON.stringify(candidates)}`,
          );
        }

        const ambText = await runC80(
          ["refs", "crates/celeriant_http/src/response_head.rs::ResponseHead::head_length"],
          opts,
        );
        assert.strictEqual(ambText.status, 2, `ambiguous refs text must exit 2; got ${ambText.status}`);
        const combinedText = `${ambText.stdout}\n${ambText.stderr}`;
        assert.ok(combinedText.includes("[field]"), `text output must include [field]; got:\n${combinedText}`);
        assert.ok(combinedText.includes("[method]"), `text output must include [method]; got:\n${combinedText}`);
        assert.match(combinedText, /re-run\s+with\s+[^\n]*:<line>|<file>:<line>|response_head\.rs:<line>/i);

        // Disambiguating with :28 resolves field references cleanly.
        const fieldRefs = await runC80(
          ["refs", "crates/celeriant_http/src/response_head.rs:28", "--json"],
          opts,
        );
        assert.strictEqual(fieldRefs.status, 0, `${fieldRefs.stdout}\n${fieldRefs.stderr}`);
        assertValidEnvelope(fieldRefs, "5B-1 refs response_head.rs:28", "refs");
        assert.strictEqual(fieldRefs.json.ok, true);
        const rr = fieldRefs.json.result;
        assert.strictEqual(canonPath(rr.file, netLeadRoot), responseHeadAbs);
        assert.strictEqual(rr.line, 28);
        assert.ok(Array.isArray(rr.refs), "refs must be an array");
        assert.ok(rr.definitionWindow, "definitionWindow must be present");
        assertVerbatimWindowMatchesDisk(rr.definitionWindow, netLeadRoot, "5B-1 response_head.rs:28 defWindow");
      });

      await t.test("5B-1.4: celeriant_net_sim impl blocks + bare \"impl Tape\" --lang rs resolve cleanly (<= 9,500 B); bare tape.rs::Tape stays struct", async () => {
        const implSpecs = [
          { args: ["body", "crates/celeriant_net_sim/src/tape.rs::impl Tape"], expectedSuffix: "crates/celeriant_net_sim/src/tape.rs" },
          { args: ["body", "crates/celeriant_net_sim/src/seam_ledger.rs::impl SeamLedger"], expectedSuffix: "crates/celeriant_net_sim/src/seam_ledger.rs" },
          { args: ["body", "crates/celeriant_net_sim/src/fault_book.rs::impl FaultBook"], expectedSuffix: "crates/celeriant_net_sim/src/fault_book.rs" },
          { args: ["body", "crates/celeriant_net_sim/src/server.rs::impl TestServer"], expectedSuffix: "crates/celeriant_net_sim/src/server.rs" },
          { args: ["body", "impl Tape", "--lang", "rs"], expectedSuffix: "crates/celeriant_net_sim/src/tape.rs" },
        ];

        for (const spec of implSpecs) {
          const jsonRes = await runC80([...spec.args, "--json"], opts);
          assert.strictEqual(jsonRes.status, 0, `${spec.args.join(" ")}:\n${jsonRes.stdout}\n${jsonRes.stderr}`);
          assertValidEnvelope(jsonRes, `5B-1 ${spec.args.join(" ")}`, "body");
          assert.strictEqual(jsonRes.json.ok, true);
          const r = jsonRes.json.result;
          assert.strictEqual(r.kind, "impl", `${spec.args.join(" ")} must resolve kind === "impl"; got ${r.kind}`);
          assert.strictEqual(r.languageId, "rust");
          assert.ok(
            displayRelPath(r.file, netLeadRoot).endsWith(spec.expectedSuffix),
            `${spec.args.join(" ")} resolved unexpected file ${r.file}`,
          );
          assert.strictEqual(r.body, sliceDiskLines(canonPath(r.file, netLeadRoot), r.startLine, r.endLine));

          const textRes = await runC80(spec.args, opts);
          assert.strictEqual(textRes.status, 0, `${spec.args.join(" ")} text:\n${textRes.stdout}\n${textRes.stderr}`);
          assertShellSafeBytes(textRes.stdout, `5B-1 ${spec.args.join(" ")} text`);
        }

        // Backwards-compatibility invariant: bare `<file>::Tape` MUST still return `struct Tape`.
        const structTape = await runC80(["body", "crates/celeriant_net_sim/src/tape.rs::Tape", "--json"], opts);
        assert.strictEqual(structTape.status, 0, `${structTape.stdout}\n${structTape.stderr}`);
        assertValidEnvelope(structTape, "5B-1 bare tape.rs::Tape", "body");
        assert.strictEqual(structTape.json.ok, true);
        assert.strictEqual(structTape.json.result.kind, "struct", "bare tape.rs::Tape must stay kind === 'struct'");
        assert.strictEqual(canonPath(structTape.json.result.file, netLeadRoot), tapeAbs);
        assert.ok(structTape.json.result.body.includes("struct Tape"));
      });

      await t.test("5B-1.5: c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "5B-1-celeriant-net-lead");
      });
    },
    { envPath: process.env.PATH || "", envExtra: cargoEnv },
  );

  if (gitBefore !== null) {
    assert.strictEqual(
      assertGitStatusCleanSnapshot(netLeadRoot),
      gitBefore,
      "celeriant-net-lead must remain strictly read-only",
    );
  }
});

// ---------------------------------------------------------------------------
// 5B-2. `celeriant-net-bots` (Rust — skip-guarded when repo/Rust unavailable)
// ---------------------------------------------------------------------------

test("live read-only repro 5B-2 [celeriant-net-bots / Rust]: subject.rs inherent impl<'a> TestSubject<'a> and trait impl SeamSubject for TestSubject<'_>", async (t) => {
  const probe = probeRepoWithFiles(
    "C80_CELERIANT_NET_BOTS_ROOT",
    [
      "/home/utilitydelta/work/celeriant/celeriant-net-bots",
      path.resolve(REPO_ROOT, "..", "..", "celeriant", "celeriant-net-bots"),
    ],
    ["harness/rust/sim/src/subject.rs"],
    "celeriant-net-bots",
  );
  if (!probe.ok) return t.skip(probe.reason);
  if (!HAS_RUST) return t.skip("rust-analyzer and/or cargo not available on PATH");

  const botsRoot = probe.root;
  const gitBefore = assertGitStatusCleanSnapshot(botsRoot);
  const targetDir = mkTempDir("c80-v92-netbots-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };
  const subjectAbs = path.join(botsRoot, "harness", "rust", "sim", "src", "subject.rs");

  await withRepoDaemon(
    botsRoot,
    async (run) => {
      const opts = {
        cwd: botsRoot,
        runtimeDir: run.runtimeDir,
        envExtra: cargoEnv,
        timeoutMs: 180000,
      };

      await t.test("5B-2.1: subject.rs::impl<'a> TestSubject<'a> and subject.rs::SeamSubject for TestSubject<'_> both resolve kind === impl", async () => {
        const inhRes = await runC80(
          ["body", "harness/rust/sim/src/subject.rs::impl<'a> TestSubject<'a>", "--wait-ready", "60000", "--json"],
          opts,
        );
        snapshotDaemonTree(run);
        assert.strictEqual(inhRes.status, 0, `${inhRes.stdout}\n${inhRes.stderr}`);
        assertValidEnvelope(inhRes, "5B-2 impl<'a> TestSubject<'a>", "body");
        assert.strictEqual(inhRes.json.ok, true);
        const ir = inhRes.json.result;
        assert.strictEqual(ir.kind, "impl");
        assert.strictEqual(ir.languageId, "rust");
        assert.strictEqual(canonPath(ir.file, botsRoot), subjectAbs);
        assert.ok(ir.startLine <= 42 && ir.endLine >= 55, `expected inherent impl covering L42..L55; got L${ir.startLine}..L${ir.endLine}`);
        assert.strictEqual(ir.body, sliceDiskLines(subjectAbs, ir.startLine, ir.endLine));

        const trRes = await runC80(
          ["body", "harness/rust/sim/src/subject.rs::SeamSubject for TestSubject<'_>", "--json"],
          opts,
        );
        assert.strictEqual(trRes.status, 0, `${trRes.stdout}\n${trRes.stderr}`);
        assertValidEnvelope(trRes, "5B-2 SeamSubject for TestSubject<'_>", "body");
        assert.strictEqual(trRes.json.ok, true);
        const tr = trRes.json.result;
        assert.strictEqual(tr.kind, "impl");
        assert.strictEqual(tr.languageId, "rust");
        assert.strictEqual(canonPath(tr.file, botsRoot), subjectAbs);
        assert.ok(tr.defLine >= 57, `expected trait impl at >= L57; got defLine=${tr.defLine}`);
        assert.ok(tr.body.includes("SeamSubject") && tr.body.includes("TestSubject"));
        assert.strictEqual(tr.body, sliceDiskLines(subjectAbs, tr.startLine, tr.endLine));

        const textRes = await runC80(
          ["body", "harness/rust/sim/src/subject.rs::SeamSubject for TestSubject<'_>"],
          opts,
        );
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5B-2 trait impl text");
      });

      await t.test("5B-2.2: c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "5B-2-celeriant-net-bots");
      });
    },
    { envPath: process.env.PATH || "", envExtra: cargoEnv },
  );

  if (gitBefore !== null) {
    assert.strictEqual(
      assertGitStatusCleanSnapshot(botsRoot),
      gitBefore,
      "celeriant-net-bots must remain strictly read-only",
    );
  }
});

// ---------------------------------------------------------------------------
// 5C. `glommio` (Rust — skip-guarded when repo/Rust unavailable)
// ---------------------------------------------------------------------------

test("live read-only repro 5C [glommio / Rust]: AsyncWrite for TcpStream<B> and impl AsyncWrite for TcpStream resolve L762..L778", async (t) => {
  const probe = probeRepoWithFiles(
    "C80_GLOMMIO_ROOT",
    [
      "/home/utilitydelta/repos/external/glommio",
      path.resolve(REPO_ROOT, "..", "..", "..", "repos", "external", "glommio"),
    ],
    ["glommio/src/net/tcp_socket.rs"],
    "glommio",
  );
  if (!probe.ok) return t.skip(probe.reason);
  if (!HAS_RUST) return t.skip("rust-analyzer and/or cargo not available on PATH");

  const glommioRoot = probe.root;
  const gitBefore = assertGitStatusCleanSnapshot(glommioRoot);
  const targetDir = mkTempDir("c80-v92-glommio-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };
  const tcpSocketAbs = path.join(glommioRoot, "glommio", "src", "net", "tcp_socket.rs");

  await withRepoDaemon(
    glommioRoot,
    async (run) => {
      const opts = {
        cwd: glommioRoot,
        runtimeDir: run.runtimeDir,
        envExtra: cargoEnv,
        timeoutMs: 180000,
      };

      await t.test("5C.1: both trait impl forms resolve kind === impl covering L762..L778", async () => {
        const r1Res = await runC80(
          ["body", "glommio/src/net/tcp_socket.rs::AsyncWrite for TcpStream<B>", "--wait-ready", "90000", "--json"],
          opts,
        );
        snapshotDaemonTree(run);
        assert.strictEqual(r1Res.status, 0, `${r1Res.stdout}\n${r1Res.stderr}`);
        assertValidEnvelope(r1Res, "5C AsyncWrite for TcpStream<B>", "body");
        assert.strictEqual(r1Res.json.ok, true);
        const r1 = r1Res.json.result;
        assert.strictEqual(r1.kind, "impl");
        assert.strictEqual(r1.languageId, "rust");
        assert.strictEqual(canonPath(r1.file, glommioRoot), tcpSocketAbs);
        assert.ok(r1.startLine <= 762 && r1.endLine >= 778, `expected AsyncWrite impl covering L762..L778; got L${r1.startLine}..L${r1.endLine}`);
        assert.strictEqual(r1.body, sliceDiskLines(tcpSocketAbs, r1.startLine, r1.endLine));

        const r2Res = await runC80(
          ["body", "glommio/src/net/tcp_socket.rs::impl AsyncWrite for TcpStream", "--json"],
          opts,
        );
        assert.strictEqual(r2Res.status, 0, `${r2Res.stdout}\n${r2Res.stderr}`);
        assertValidEnvelope(r2Res, "5C impl AsyncWrite for TcpStream", "body");
        assert.strictEqual(r2Res.json.ok, true);
        const r2 = r2Res.json.result;
        assert.strictEqual(r2.kind, "impl");
        assert.strictEqual(r2.startLine, r1.startLine);
        assert.strictEqual(r2.endLine, r1.endLine);

        const textRes = await runC80(
          ["body", "glommio/src/net/tcp_socket.rs::AsyncWrite for TcpStream<B>"],
          opts,
        );
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5C AsyncWrite for TcpStream<B> text");
      });

      await t.test("5C.2: c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "5C-glommio");
      });
    },
    { envPath: process.env.PATH || "", envExtra: cargoEnv },
  );

  if (gitBefore !== null) {
    assert.strictEqual(
      assertGitStatusCleanSnapshot(glommioRoot),
      gitBefore,
      "glommio must remain strictly read-only",
    );
  }
});

// ---------------------------------------------------------------------------
// 5D. `tokio-1.54.1` (Cargo registry Rust — skip-guarded when absent/no Rust)
// ---------------------------------------------------------------------------

test("live read-only repro 5D [tokio-1.54.1 / Cargo registry Rust]: wrapper-macro outline & body on src/net/tcp/stream.rs", async (t) => {
  const probe = probeTokio1541Access();
  if (!probe.ok) return t.skip(probe.reason);
  if (!HAS_RUST) return t.skip("rust-analyzer and/or cargo not available on PATH");

  const tokioRoot = probe.root;
  const watchPaths = ["Cargo.toml", "Cargo.lock", "src/net/tcp/stream.rs", "target"];
  const beforeTree = snapshotNonGitTreeState(tokioRoot, watchPaths);
  const targetDir = mkTempDir("c80-v92-tokio-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };
  const streamAbs = path.join(tokioRoot, "src", "net", "tcp", "stream.rs");

  await withRepoDaemon(
    tokioRoot,
    async (run) => {
      const opts = {
        cwd: tokioRoot,
        runtimeDir: run.runtimeDir,
        envExtra: cargoEnv,
        timeoutMs: 180000,
      };

      await t.test("5D.1: outline src/net/tcp/stream.rs --exported --match \"TcpStream|connect\" surfaces both wrapper-macro items with zero duplicates", async () => {
        const jsonRes = await runC80(
          ["outline", "src/net/tcp/stream.rs", "--exported", "--match", "TcpStream|connect", "--wait-ready", "90000", "--json"],
          opts,
        );
        snapshotDaemonTree(run);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "5D tokio outline --json", "outline");
        assert.strictEqual(jsonRes.json.ok, true);

        const flat = flattenOutlineSymbols(jsonRes.json.result.symbols);
        const structHits = flat.filter(
          ({ sym }) => sym.kind === "struct" && (sym.name === "TcpStream" || sym.qualifiedName === "TcpStream"),
        );
        assert.strictEqual(
          structHits.length,
          1,
          `expected exactly 1 struct TcpStream (zero duplicates); got ${JSON.stringify(structHits.map((x) => x.sym))}`,
        );
        const tcpStruct = structHits[0].sym;
        assert.strictEqual(tcpStruct.exported, true);
        const structLine = tcpStruct.defLine ?? tcpStruct.line ?? tcpStruct.startLine;
        assert.ok(
          structLine >= 70 && structLine <= 76,
          `expected struct TcpStream near L73; got line=${structLine} (${JSON.stringify(tcpStruct)})`,
        );

        const connectHits = flat.filter(
          ({ sym }) =>
            sym.kind === "method" &&
            (sym.qualifiedName === "TcpStream::connect" || sym.name === "connect"),
        );
        assert.strictEqual(
          connectHits.length,
          1,
          `expected exactly 1 method TcpStream::connect (zero duplicates); got ${JSON.stringify(connectHits.map((x) => x.sym))}`,
        );
        const connectSym = connectHits[0].sym;
        assert.strictEqual(connectSym.exported, true);
        assert.strictEqual(connectSym.qualifiedName, "TcpStream::connect");
        const connectLine = connectSym.defLine ?? connectSym.line ?? connectSym.startLine;
        assert.ok(
          connectLine >= 115 && connectLine <= 126,
          `expected TcpStream::connect near L121; got line=${connectLine} (${JSON.stringify(connectSym)})`,
        );

        // Strict zero-duplicate invariant across entire flattened outline.
        const seenKeys = new Set();
        for (const { sym } of flat) {
          const k = `${sym.kind}:${sym.qualifiedName}:${sym.startLine ?? sym.line}`;
          assert.strictEqual(seenKeys.has(k), false, `duplicate outline symbol detected: ${k}`);
          seenKeys.add(k);
        }

        const textRes = await runC80(
          ["outline", "src/net/tcp/stream.rs", "--exported", "--match", "TcpStream|connect"],
          opts,
        );
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5D tokio outline text");
        assert.ok(textRes.stdout.includes("TcpStream") && textRes.stdout.includes("connect"));
      });

      await t.test("5D.2: body src/net/tcp/stream.rs::TcpStream::connect returns pub async fn connect (L80..L139, kind method)", async () => {
        const jsonRes = await runC80(
          ["body", "src/net/tcp/stream.rs::TcpStream::connect", "--json"],
          opts,
        );
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "5D tokio body TcpStream::connect --json", "body");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(r.kind, "method");
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(canonPath(r.file, tokioRoot), streamAbs);
        assert.ok(r.body.includes("pub async fn connect"), "body must contain pub async fn connect");
        assert.ok(
          r.startLine <= 85 && r.endLine >= 135,
          `expected TcpStream::connect span covering L80..L139; got L${r.startLine}..L${r.endLine}`,
        );
        assert.strictEqual(r.body, sliceDiskLines(streamAbs, r.startLine, r.endLine));

        const textRes = await runC80(["body", "src/net/tcp/stream.rs::TcpStream::connect"], opts);
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5D tokio body TcpStream::connect text");
        assert.ok(textRes.stdout.includes("pub async fn connect"));
      });

      await t.test("5D.3: c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "5D-tokio-1.54.1");
      });
    },
    { envPath: process.env.PATH || "", envExtra: cargoEnv },
  );

  const afterTree = snapshotNonGitTreeState(tokioRoot, watchPaths);
  assert.deepStrictEqual(
    afterTree,
    beforeTree,
    "tokio-1.54.1 Cargo registry directory must remain strictly unmodified (zero Cargo.lock/target mutations)",
  );
});

// ---------------------------------------------------------------------------
// 5E. `celeriant-db-v8-lead` (Rust — skip-guarded when repo/Rust unavailable)
// ---------------------------------------------------------------------------

test("live read-only repro 5E [celeriant-db-v8-lead / Rust]: sequencer.rs:3715, shard/mod.rs::WriteEntry barrel refs, positions.rs:56 & MetablockDiskStartPos::since", async (t) => {
  const probe = probeRepoWithFiles(
    "C80_CELERIANT_ROOT",
    [
      "/home/utilitydelta/work/celeriant/celeriant-db-v8-lead",
      path.resolve(REPO_ROOT, "..", "..", "celeriant", "celeriant-db-v8-lead"),
    ],
    [
      "celeriant_core/src/shard/sequencer.rs",
      "celeriant_core/src/shard/mod.rs",
      "celeriant_core/src/primitives/positions.rs",
    ],
    "celeriant-db-v8-lead",
  );
  if (!probe.ok) return t.skip(probe.reason);
  if (!HAS_RUST) return t.skip("rust-analyzer and/or cargo not available on PATH");

  const celeriantRoot = probe.root;
  const gitBefore = assertGitStatusCleanSnapshot(celeriantRoot);
  const targetDir = mkTempDir("c80-v92-celdb-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };

  const sequencerAbs = path.join(celeriantRoot, "celeriant_core", "src", "shard", "sequencer.rs");
  const positionsAbs = path.join(celeriantRoot, "celeriant_core", "src", "primitives", "positions.rs");

  await withRepoDaemon(
    celeriantRoot,
    async (run) => {
      const opts = {
        cwd: celeriantRoot,
        runtimeDir: run.runtimeDir,
        envExtra: cargoEnv,
        timeoutMs: 180000,
      };

      await t.test("5E.1: body sequencer.rs:3715 --budget 2000 centers on L3715 (<= 9,500 B)", async () => {
        const jsonRes = await runC80(
          ["body", "celeriant_core/src/shard/sequencer.rs:3715", "--budget", "2000", "--wait-ready", "90000", "--json"],
          opts,
        );
        snapshotDaemonTree(run);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "5E sequencer.rs:3715 --json", "body");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(canonPath(r.file, celeriantRoot), sequencerAbs);
        assert.ok(r.startLine <= 3715 && 3715 <= r.endLine, `L3715 must fall inside [${r.startLine}..${r.endLine}]`);
        assert.strictEqual(r.body, sliceDiskLines(sequencerAbs, r.startLine, r.endLine));

        const textRes = await runC80(
          ["body", "celeriant_core/src/shard/sequencer.rs:3715", "--budget", "2000"],
          opts,
        );
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5E sequencer.rs:3715 text");
        assertNumberedDiskLinePresent(textRes.stdout, sequencerAbs, 3715, "5E sequencer.rs:3715 text");
      });

      await t.test("5E.2: refs shard/mod.rs::WriteEntry --no-tests resolves pub use barrel to prepare.rs with reexportedFrom & definitionWindow", async () => {
        const jsonRes = await runC80(
          ["refs", "celeriant_core/src/shard/mod.rs::WriteEntry", "--no-tests", "--json"],
          opts,
        );
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "5E refs shard/mod.rs::WriteEntry --json", "refs");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.ok(
          displayRelPath(r.file, celeriantRoot).endsWith("prepare.rs"),
          `canonical file must end with prepare.rs; got ${JSON.stringify(r.file)}`,
        );
        assert.ok(r.reexportedFrom && typeof r.reexportedFrom === "object", "reexportedFrom must be populated");
        assert.ok(
          displayRelPath(r.reexportedFrom.file, celeriantRoot).endsWith("shard/mod.rs"),
          `reexportedFrom.file must end with shard/mod.rs; got ${JSON.stringify(r.reexportedFrom.file)}`,
        );
        assert.strictEqual(
          r.reexportedFrom.line,
          55,
          `reexportedFrom.line must be 55; got ${JSON.stringify(r.reexportedFrom.line)}`,
        );
        assert.ok(Array.isArray(r.refs) && r.refs.length >= 1, `expected non-empty refs; got ${JSON.stringify(r.refs)}`);
        assert.ok(r.definitionWindow, "definitionWindow must be present");
        assertVerbatimWindowMatchesDisk(r.definitionWindow, celeriantRoot, "5E WriteEntry definitionWindow");

        const textRes = await runC80(
          ["refs", "celeriant_core/src/shard/mod.rs::WriteEntry", "--no-tests"],
          opts,
        );
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5E refs WriteEntry text");
        assert.ok(
          textRes.stdout.includes("(re-exported from"),
          `refs text header must include "(re-exported from"; got:\n${textRes.stdout.slice(0, 600)}`,
        );
      });

      await t.test("5E.3: body positions.rs:56 returns disk_start_pos! invocation (kind macro, L51..L57)", async () => {
        const jsonRes = await runC80(
          ["body", "celeriant_core/src/primitives/positions.rs:56", "--json"],
          opts,
        );
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "5E body positions.rs:56 --json", "body");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(r.kind, "macro");
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(canonPath(r.file, celeriantRoot), positionsAbs);
        assert.ok(r.startLine <= 51 && r.endLine >= 57, `expected macro span covering L51..L57; got L${r.startLine}..L${r.endLine}`);
        assert.ok(r.body.includes("MetablockDiskStartPos"), "body must contain MetablockDiskStartPos");
        assert.strictEqual(r.body, sliceDiskLines(positionsAbs, r.startLine, r.endLine));
      });

      await t.test("5E.4: body positions.rs::MetablockDiskStartPos::since returns macro_rules! disk_start_pos with defLine 46 & macroGenerated", async () => {
        const jsonRes = await runC80(
          ["body", "celeriant_core/src/primitives/positions.rs::MetablockDiskStartPos::since", "--json"],
          opts,
        );
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, "5E body MetablockDiskStartPos::since --json", "body");
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;
        assert.strictEqual(r.kind, "macro");
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(r.symbol, "MetablockDiskStartPos::since");
        assert.strictEqual(r.defLine, 46);
        assert.ok(r.body.includes("macro_rules! disk_start_pos"), "body must contain macro_rules! disk_start_pos");
        assert.ok(r.body.includes("pub fn since"), "body must contain pub fn since");
        assert.strictEqual(r.body, sliceDiskLines(positionsAbs, r.startLine, r.endLine));
        assert.deepStrictEqual(r.macroGenerated, {
          macroName: "disk_start_pos",
          invocationStartLine: 51,
          invocationEndLine: 57,
        });

        const textRes = await runC80(
          ["body", "celeriant_core/src/primitives/positions.rs::MetablockDiskStartPos::since"],
          opts,
        );
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        assertShellSafeBytes(textRes.stdout, "5E body MetablockDiskStartPos::since text");
        assert.ok(
          textRes.stdout.includes("(generated via disk_start_pos! at L51-L57)"),
          `text header must include "(generated via disk_start_pos! at L51-L57)"; got:\n${textRes.stdout.slice(0, 600)}`,
        );
      });

      await t.test("5E.5: c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
        await assertCleanStopAndZeroOrphans(run, "5E-celeriant-db-v8-lead");
      });
    },
    { envPath: process.env.PATH || "", envExtra: cargoEnv },
  );

  if (gitBefore !== null) {
    assert.strictEqual(
      assertGitStatusCleanSnapshot(celeriantRoot),
      gitBefore,
      "celeriant-db-v8-lead must remain strictly read-only",
    );
  }
});
