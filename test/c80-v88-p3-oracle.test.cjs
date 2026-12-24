"use strict";

// Blind Oracle contract tests for session-v88 Phase 3 (`c80` CLI v0.5.0 —
// Docs, Skill, `v0.5.0` Standalone Tarball Packaging, and Live Celeriant
// `session-v115` Friction Repros).
//
// Black-box only. Exercises `node dist/c80.cjs`, `node scripts/stage-cli-pkg.mjs`,
// and the unpacked standalone `@utilitydelta/c80@0.5.0` tarball strictly via
// their public CLI, JSON wire envelope, and packaging contracts (reading docs,
// version/skill sources, and target workspace source files on disk solely to
// verify verbatim byte-for-byte parity and ground-truth disk lines).
//
// Contract coverage (bound to `session-v88/goal.md` Section 6, Phase 3,
// Hard Constraints, and Falsification & Exit Criteria):
//   1. Version `0.5.0` & CLI `--help` parity (`src/cli/version.ts`, `--version`,
//      `-v`, `skill --json`, top-level & subcommand `--help` documenting
//      `shape --root`, `shape --budget` `0 = unlimited`, `verify --root`,
//      `body --budget`, batched `callers <target...>` / `refs <target...>`,
//      and short `--lang` aliases) with zero daemon spawned.
//   2. Exact 2-line `AGENTS_POINTER` parity across `c80 skill --pointer`,
//      `c80 skill --json`, `src/cli/commands/skill.ts`,
//      `docs/c80-cli/SKILL-template.md`, and `docs/c80-cli/README.md`;
//      byte-for-byte `SKILL.md` parity & `skill --install`; full v0.5.0 doc
//      coverage in `SKILL-template.md`, `README.md`, and `docs/cli-roadmap.md`
//      (Session 4C `v0.4.0` Done with `report-v04.md` results + Session 4D
//      `v0.5.0`).
//   3. Standalone `@utilitydelta/c80@0.5.0` tarball packaging (staged into an
//      isolated temp dir via `stage-cli-pkg.mjs --out`, exact 7 files,
//      `package.json` metadata, file parity, AST zero-`vscode` check on all 3
//      bundles) and out-of-repo v0.5.0 smoke on an isolated TS workspace:
//      barrel `outline`, batched `shape` dedupe + `--lang ts` + `--root` +
//      `--budget 0`, batched `callers`, batched `refs`, `pack --no-tests
//      --no-callers` warning, `body --budget`, `verify --root`, `stats`, and
//      clean `stop` with zero orphans.
//   4. Live read-only smoke on `celeriant-db-v8-lead` (skipped cleanly when
//      repo, `rust-analyzer`, or `cargo` is unavailable in sandbox) directly
//      reproducing all 6 named `session-v115` friction rows from `goal.md:168`:
//      (1) `shape ShardCore --lang rs --root <root>` (external cwd, visibility)
//      (2) `outline <shard/mod.rs> --root <root>` (barrel `kind: "reexport"`)
//      (3) `body <monotonic_seq.rs>::LogSegmentSeq --root <root>` (macro struct)
//      (4) `body <monotonic_seq.rs>::WalSeq::span_at --root <root>` (no sibling over-capture)
//      (5) `callers <open_headers.rs>::holds --root <root>` (bare top-level parity with `body`)
//      (6) `callers <sequencer.rs>::ShardCore::admit_writes --usages --root <root>`
//          (surfaces inactive `plant-f4i-copied-unreplicated` in `inactiveCfgCandidates[]` + warning)
//      plus strict read-only git check and clean `stop` with zero orphans.
//
// Run: SKIP_LIVE=1 node --test test/c80-v88-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { fileURLToPath, pathToFileURL } = require("node:url");
const ts = require("typescript");

const EXPECTED_VERSION = "0.10.0";
const SHELL_CAP_BYTES = 10_240;

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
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

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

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

function mkRuntimeDir(prefix = "c80v88p3-") {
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

function hasBinary(name, envPath = process.env.PATH || "") {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: envPath },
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
    return Boolean(err && err.code === "EPERM");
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
  const runtimeDir = mkRuntimeDir("c80v88p3-");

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
// Path, verbatim disk-line, envelope, AST, and markdown inspection helpers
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

function isInsideCanonicalRoot(candidatePath, canonicalRoot) {
  const realCandidate = fs.realpathSync(candidatePath);
  return realCandidate === canonicalRoot || realCandidate.startsWith(canonicalRoot + path.sep);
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
    `${label}: window.text must match exact verbatim disk lines ${win.startLine}..${win.endLine} in ${absFile} byte-for-byte (never dedented)`,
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
    `${label}: C80_RUNTIME_DIR must hold only socket/pid/lock files (zero stats files); found: ${JSON.stringify(entries)}`,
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

function assertTwoLinePointerContract(rawPointerText, label) {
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
  assert.ok(lines[0].trim().length > 0 && lines[0].length <= 480, `${label}: line 1 length (${lines[0].length}) out of range`);
  assert.ok(lines[1].trim().length > 0 && lines[1].length <= 480, `${label}: line 2 length (${lines[1].length}) out of range`);

  for (const re of [/\bc80\s+shape\b/, /\bc80\s+outline\b/, /\bc80\s+body\b/, /\bc80\s+pack\b/]) {
    assert.match(lines[0], re, `${label}: line 1 must mention ${re}; got ${JSON.stringify(lines[0])}`);
  }
  for (const re of [/\bc80\s+callers\b/, /\bc80\s+refs\b/, /\bprovenZero\b/, /\bc80\s+verify\b/]) {
    assert.match(lines[1], re, `${label}: line 2 must mention ${re}; got ${JSON.stringify(lines[1])}`);
  }
  return trimmed;
}

function assertHelpDocumentsV050Flags(helpStdout, label) {
  // Command synopses must carry the new v0.5.0 flags & variadic targets.
  assert.match(
    helpStdout,
    /\bverify\b[^\n]*--root\b/,
    `${label}: verify synopsis must document --root <dir>; got:\n${helpStdout}`,
  );
  assert.match(
    helpStdout,
    /\bshape\b[^\n]*--root\b/,
    `${label}: shape synopsis must document --root <dir>; got:\n${helpStdout}`,
  );
  assert.match(
    helpStdout,
    /\bshape\b[^\n]*--budget\b/,
    `${label}: shape synopsis must document --budget; got:\n${helpStdout}`,
  );
  assert.match(
    helpStdout,
    /\bshape\b[^\n]*--lang\b/,
    `${label}: shape synopsis must document --lang; got:\n${helpStdout}`,
  );
  assert.match(
    helpStdout,
    /\bbody\b[^\n]*--budget\b/,
    `${label}: body synopsis must document --budget; got:\n${helpStdout}`,
  );
  assert.match(
    helpStdout,
    /\bcallers\b[^\n]*<[^>\n]*\.\.\.>/,
    `${label}: callers synopsis must document batched <target...>; got:\n${helpStdout}`,
  );
  assert.match(
    helpStdout,
    /\brefs\b[^\n]*<[^>\n]*\.\.\.>/,
    `${label}: refs synopsis must document batched <target...>; got:\n${helpStdout}`,
  );
  // Document `0 = unlimited` for `--budget` (including `shape`).
  assert.match(
    helpStdout,
    /(?:--budget[^\n]*\b0\b[^\n]*unlimited|\b0\s*(?:=|:|-|–|means|for)\s*unlimited\b)/i,
    `${label}: help must document --budget 0 = unlimited; got:\n${helpStdout}`,
  );
  // Document short `--lang` aliases (`rs`, `ts`, `js`, `py`, `cs`) without matching file extensions (`.rs`).
  for (const alias of ["rs", "ts", "js", "py", "cs"]) {
    assert.match(
      helpStdout,
      new RegExp(`(?<!\\.)\\b${alias}\\b`),
      `${label}: help must document short --lang alias "${alias}"; got:\n${helpStdout}`,
    );
  }
}

/** Assert that every line in `bodyText` before the target `fn <fnName>` line is
 *  strictly blank, comment/doc-comment, or Rust attribute continuation — never a
 *  preceding sibling declaration or closing brace. */
function assertNoPrecedingSiblingCode(bodyText, fnName, label) {
  const lines = bodyText.replace(/\r\n/g, "\n").split("\n");
  const fnRe = new RegExp(`\\bfn\\s+${fnName}\\b`);
  const targetIdx = lines.findIndex((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      return false;
    }
    return fnRe.test(trimmed);
  });
  assert.ok(targetIdx >= 0, `${label}: expected "fn ${fnName}" declaration line in body:\n${bodyText}`);

  let inBlockComment = false;
  let attrBracketDepth = 0;

  for (let i = 0; i < targetIdx; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;

    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (attrBracketDepth > 0) {
      for (const ch of trimmed) {
        if (ch === "[") attrBracketDepth += 1;
        else if (ch === "]") attrBracketDepth -= 1;
      }
      if (attrBracketDepth < 0) attrBracketDepth = 0;
      continue;
    }
    if (trimmed.startsWith("//")) continue;
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith("#[") || trimmed.startsWith("#![")) {
      let depth = 0;
      for (const ch of trimmed) {
        if (ch === "[") depth += 1;
        else if (ch === "]") depth -= 1;
      }
      attrBracketDepth = Math.max(0, depth);
      continue;
    }

    assert.fail(
      `${label}: over-captured preceding non-comment/non-attribute sibling code at body line ${i + 1} before fn ${fnName}: ${JSON.stringify(raw)}\nFull body:\n${bodyText}`,
    );
  }
}

// ===========================================================================
// 1. Version `0.5.0` & CLI `--help` Parity (zero daemon spawn)
// ===========================================================================

test("contract [version 0.5.0]: src/cli/version.ts, c80 --version/-v, and c80 skill --json all report 0.5.0 with zero daemon spawn", async () => {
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

  const rt = mkRuntimeDir("c80v88ver-");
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

  assert.deepStrictEqual(
    fs.readdirSync(rt),
    [],
    "version and skill checks must NEVER spawn c80d",
  );
});

test("contract [CLI --help]: c80 --help and subcommand --help document v0.5.0 flags (shape --root & --budget 0 = unlimited, verify --root, body --budget, batched callers/refs, short --lang aliases) with zero daemon spawn", async () => {
  const rt = mkRuntimeDir("c80v88hlp-");

  for (const args of [["--help"], ["-h"]]) {
    const res = await runC80(args, { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
    assert.strictEqual(res.status, 0, `c80 ${args.join(" ")} stderr=${JSON.stringify(res.stderr)}`);
    assert.strictEqual(res.stderr, "", `c80 ${args.join(" ")} must emit empty stderr`);
    assertHelpDocumentsV050Flags(res.stdout, `c80 ${args.join(" ")}`);
  }

  const subcommandChecks = [
    {
      cmd: "shape",
      patterns: [
        /\bshape\b[^\n]*--root\b/,
        /\bshape\b[^\n]*--budget\b/,
        /(?:--budget[^\n]*\b0\b[^\n]*unlimited|\b0\s*(?:=|:|-|–|means|for)\s*unlimited\b)/i,
        /(?<!\.)\brs\b/,
        /(?<!\.)\bts\b/,
        /(?<!\.)\bjs\b/,
        /(?<!\.)\bpy\b/,
        /(?<!\.)\bcs\b/,
      ],
    },
    { cmd: "verify", patterns: [/\bverify\b[^\n]*--root\b/] },
    { cmd: "body", patterns: [/\bbody\b[^\n]*--budget\b/] },
    { cmd: "callers", patterns: [/\bcallers\b[^\n]*<[^>\n]*\.\.\.>/] },
    { cmd: "refs", patterns: [/\brefs\b[^\n]*<[^>\n]*\.\.\.>/] },
    { cmd: "outline", patterns: [/\boutline\b[^\n]*--budget\b/] },
    { cmd: "pack", patterns: [/\bpack\b[^\n]*--no-tests\b/] },
  ];

  for (const { cmd, patterns } of subcommandChecks) {
    const res = await runC80([cmd, "--help"], { cwd: REPO_ROOT, runtimeDir: rt, timeoutMs: 15000 });
    assert.strictEqual(res.status, 0, `c80 ${cmd} --help must exit 0; stderr=${JSON.stringify(res.stderr)}`);
    assert.strictEqual(res.stderr, "", `c80 ${cmd} --help must emit empty stderr`);
    for (const re of patterns) {
      assert.match(res.stdout, re, `c80 ${cmd} --help missing ${re}:\n${res.stdout}`);
    }
  }

  assert.deepStrictEqual(fs.readdirSync(rt), [], "--help invocations must NEVER spawn c80d");
});

// ===========================================================================
// 2. `AGENTS_POINTER`, `SKILL.md`, `README.md`, and `docs/cli-roadmap.md` Parity
// ===========================================================================

test("contract [AGENTS_POINTER & SKILL.md parity]: exact 2-line pointer identical across CLI, skill.ts, SKILL-template.md, and README.md + byte-for-byte SKILL.md & --install", async () => {
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const readmeContent = fs.readFileSync(CLI_README_PATH, "utf8");
  const rt = mkRuntimeDir("c80v88ptr-");

  // 1. `c80 skill --pointer` exact 2 lines
  const ptrRes = await runC80(["skill", "--pointer"], {
    cwd: REPO_ROOT,
    runtimeDir: rt,
    timeoutMs: 15000,
  });
  assert.strictEqual(ptrRes.status, 0, `c80 skill --pointer stderr=${JSON.stringify(ptrRes.stderr)}`);
  assert.strictEqual(ptrRes.stderr, "");
  const cliPointer = assertTwoLinePointerContract(ptrRes.stdout, "c80 skill --pointer");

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
  assertTwoLinePointerContract(skillTsPointer, "src/cli/commands/skill.ts AGENTS_POINTER");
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
  assertTwoLinePointerContract(templatePointer, "docs/c80-cli/SKILL-template.md pointer block");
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
  assertTwoLinePointerContract(readmePointer, "docs/c80-cli/README.md pointer block");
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
  const installWs = mkTempDir("c80-v88-skill-inst-");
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

test("contract [docs/c80-cli/SKILL-template.md]: documents all v0.5.0 capabilities (outline --budget 0 warning, barrel outline, --root on shape/verify, short --lang aliases, batched callers/refs, inactive #[cfg(feature)] warnings, shape --budget 0 & batch dedupe, body --budget)", (t) => {
  t.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs live in docs/c80-cli/README.md and parity is checked by c80-v98-p4-oracle.test.cjs");
  return;
  const content = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  assert.ok(content.trim().length > 0, "SKILL-template.md must be non-empty");

  const outlineSec = extractMarkdownSection(content, /^##\s+`?c80 outline`?\b/, 2);
  const bodySec = extractMarkdownSection(content, /^##\s+`?c80 body`?\b/, 2);
  const packSec = extractMarkdownSection(content, /^##\s+`?c80 pack`?\b/, 2);
  const shapeSec = extractMarkdownSection(content, /^##\s+`?c80 shape`?\b/, 2);
  const callersSec = extractMarkdownSection(content, /^##\s+`?c80 callers`?\b/, 2);
  const refsSec = extractMarkdownSection(content, /^##\s+`?c80 refs`?\b/, 2);
  const verifySec = extractMarkdownSection(content, /^##\s+`?c80 verify`?\b/, 2);

  assert.ok(outlineSec, "SKILL-template.md must have a `## `c80 outline`` section");
  assert.ok(bodySec, "SKILL-template.md must have a `## `c80 body`` section");
  assert.ok(packSec, "SKILL-template.md must have a `## `c80 pack`` section");
  assert.ok(shapeSec, "SKILL-template.md must have a `## `c80 shape`` section");
  assert.ok(callersSec, "SKILL-template.md must have a `## `c80 callers`` section");
  assert.ok(refsSec, "SKILL-template.md must have a `## `c80 refs`` section");
  assert.ok(verifySec, "SKILL-template.md must have a `## `c80 verify`` section");

  const requiredRows = [
    // 1. Warning against `outline --budget 0` on large files (shell truncation discipline)
    {
      row: "outline warns against --budget 0 on large files",
      target: outlineSec,
      re: /(?:avoid|do\s+not|don't|never|warn(?:ing)?|skip|reserve)[^.\n]{0,120}--budget\s+0|--budget\s+0[^.\n]{0,140}(?:avoid|do\s+not|don't|never|overflow|shell[- ]?truncat|large\s+files?)/i,
    },
    {
      row: "outline connects --budget 0 warning to large files / shell truncation",
      target: outlineSec,
      re: /--budget\s+0[^\n]{0,200}(?:large\s+files?|shell[- ]?truncat)|(?:large\s+files?|shell[- ]?truncat)[^\n]{0,200}--budget\s+0/i,
    },

    // 2. Barrel `outline` (`pub use` / `export ... from`)
    {
      row: "outline documents Rust pub use re-exports",
      target: outlineSec,
      re: /\bpub(?:\([^)]*\))?\s+use\b/,
    },
    {
      row: "outline documents TS/JS export ... from re-exports",
      target: outlineSec,
      re: /export\s+(?:\{[^}]*\}|\*|\.\.\.)\s+from\b/i,
    },
    {
      row: "outline documents barrel / reexport entries",
      target: outlineSec,
      re: /\bre-?exports?\b|\bbarrel\b/i,
    },

    // 3. `--root <dir>` across workspace-scoped verbs (including `shape` and `verify`)
    { row: "shape documents --root <dir>", target: shapeSec, re: /--root\b/ },
    { row: "verify documents --root <dir>", target: verifySec, re: /c80\s+verify[\s\S]{0,160}--root\b/ },
    { row: "outline documents --root <dir>", target: outlineSec, re: /--root\b/ },
    { row: "body documents --root <dir>", target: bodySec, re: /--root\b/ },
    { row: "pack documents --root <dir>", target: packSec, re: /--root\b/ },
    { row: "callers documents --root <dir>", target: callersSec, re: /--root\b/ },
    { row: "refs documents --root <dir>", target: refsSec, re: /--root\b/ },

    // 4. Short `--lang` aliases (`rs`, `ts`, `js`, `py`, `cs`)
    { row: "shape short --lang alias rs", target: shapeSec, re: /(?<!\.)\brs\b/ },
    { row: "shape short --lang alias ts", target: shapeSec, re: /(?<!\.)\bts\b/ },
    { row: "shape short --lang alias js", target: shapeSec, re: /(?<!\.)\bjs\b/ },
    { row: "shape short --lang alias py", target: shapeSec, re: /(?<!\.)\bpy\b/ },
    { row: "shape short --lang alias cs", target: shapeSec, re: /(?<!\.)\bcs\b/ },

    // 5. Batched `callers` and `refs`
    {
      row: "callers documents multi-target batching",
      target: callersSec,
      re: /<target\.\.\.>|<file>::<[^>\n]+\.\.\.>|\bbatch(?:ed|ing)?\b/i,
    },
    {
      row: "refs documents multi-target batching",
      target: refsSec,
      re: /<target\.\.\.>|<file>::<[^>\n]+\.\.\.>|\bbatch(?:ed|ing)?\b/i,
    },

    // 6. Inactive Rust `#[cfg(feature)]` warnings / `inactiveCfgCandidates`
    {
      row: "callers documents inactive #[cfg(feature)] candidates",
      target: callersSec,
      re: /cfg\(feature/i,
    },
    {
      row: "callers mentions inactiveCfgCandidates",
      target: callersSec,
      re: /\binactiveCfgCandidates\b/,
    },
    {
      row: "refs documents inactive #[cfg(feature)] candidates",
      target: refsSec,
      re: /cfg\(feature/i,
    },
    {
      row: "refs mentions inactiveCfgCandidates",
      target: refsSec,
      re: /\binactiveCfgCandidates\b/,
    },

    // 7. `shape --budget 0` (unlimited) and default batch budget / transitive dedupe
    {
      row: "shape documents --budget 0 unlimited",
      target: shapeSec,
      re: /--budget\s+0[\s\S]{0,80}unlimited|0`?\s*(?:=|:|-|–|for|means)?\s*unlimited/i,
    },
    {
      row: "shape documents shell-safe default batch budget",
      target: shapeSec,
      re: /batch[\s\S]{0,160}(?:2(?:,|_)?200|10\s*KB|shell[- ]?safe)|(?:2(?:,|_)?200|10\s*KB)[\s\S]{0,160}batch/i,
    },
    {
      row: "shape documents cross-batch transitive deduplication",
      target: shapeSec,
      re: /dedup(?:licat(?:e|ed|es|ion))?[^\n]{0,160}(?:batch|transitive|shared|shown above)|(?:batch|transitive|shared)[^\n]{0,160}dedup|shown above/i,
    },

    // 8. `body --budget <tokens>`
    { row: "body documents --budget <tokens>", target: bodySec, re: /--budget\b/ },

    // Retained core guarantees
    { row: "5 languages: Rust", target: content, re: /\bRust\b/ },
    { row: "5 languages: Go", target: content, re: /\bGo\b/ },
    { row: "5 languages: TypeScript", target: content, re: /\bTypeScript\b/ },
    { row: "5 languages: Python", target: content, re: /\bPython\b/ },
    { row: "5 languages: C# Roslyn", target: content, re: /C#[\s\S]{0,120}Roslyn|Roslyn[\s\S]{0,120}C#/i },
    { row: "c80 stats documented", target: content, re: /\bc80\s+stats\b/ },
    { row: "30-min idle timeout", target: content, re: /\b30[- ]?min/i },
  ];

  for (const item of requiredRows) {
    assert.match(
      item.target,
      item.re,
      `SKILL-template.md missing required v0.5.0 documentation [${item.row}] (pattern ${item.re})`,
    );
  }

  // Stale v0.4.0 refusal wording for `pack --no-tests --no-callers` must be updated.
  assert.doesNotMatch(
    packSec,
    /--no-tests[^\n]*refused[^\n]*--no-callers/i,
    "SKILL-template.md pack section must NOT retain stale v0.4.0 refusal claim for `--no-tests` + `--no-callers`",
  );
});

test("contract [docs/c80-cli/README.md]: documents all v0.5.0 capabilities and removes stale v0.4.0 wording", () => {
  const content = fs.readFileSync(CLI_README_PATH, "utf8");
  assert.ok(content.trim().length > 0, "docs/c80-cli/README.md must be non-empty");

  const outlineSec = extractMarkdownSection(content, /^###\s+`?c80 outline`?\b/, 3);
  const bodySec = extractMarkdownSection(content, /^###\s+`?c80 body`?\b/, 3);
  const packSec = extractMarkdownSection(content, /^###\s+`?c80 pack`?\b/, 3);
  const shapeSec = extractMarkdownSection(content, /^###\s+`?c80 shape`?\b/, 3);
  const callersSec = extractMarkdownSection(content, /^###\s+`?c80 callers`?\b/, 3);
  const refsSec = extractMarkdownSection(content, /^###\s+`?c80 refs`?\b/, 3);
  const verifySec = extractMarkdownSection(content, /^###\s+`?c80 verify`?\b/, 3);

  assert.ok(outlineSec, "README.md must have a `### `c80 outline`` section");
  assert.ok(bodySec, "README.md must have a `### `c80 body`` section");
  assert.ok(packSec, "README.md must have a `### `c80 pack`` section");
  assert.ok(shapeSec, "README.md must have a `### `c80 shape`` section");
  assert.ok(callersSec, "README.md must have a `### `c80 callers`` section");
  assert.ok(refsSec, "README.md must have a `### `c80 refs`` section");
  assert.ok(verifySec, "README.md must have a `### `c80 verify`` section");

  const requiredRows = [
    // 1. Warning against `outline --budget 0` on large files
    {
      row: "outline warns against --budget 0 on large files",
      target: outlineSec,
      re: /(?:avoid|do\s+not|don't|never|warn(?:ing)?|skip|reserve)[^.\n]{0,120}--budget\s+0|--budget\s+0[^.\n]{0,140}(?:avoid|do\s+not|don't|never|overflow|shell[- ]?truncat|large\s+files?)/i,
    },
    {
      row: "outline connects --budget 0 warning to large files / shell truncation",
      target: outlineSec,
      re: /--budget\s+0[^\n]{0,200}(?:large\s+files?|shell[- ]?truncat)|(?:large\s+files?|shell[- ]?truncat)[^\n]{0,200}--budget\s+0/i,
    },

    // 2. Barrel `outline` (`pub use` / `export ... from`)
    { row: "outline documents Rust pub use", target: outlineSec, re: /\bpub(?:\([^)]*\))?\s+use\b/ },
    {
      row: "outline documents TS/JS export ... from",
      target: outlineSec,
      re: /export\s+(?:\{[^}]*\}|\*|\.\.\.)\s+from\b/i,
    },
    { row: "outline documents barrel / re-exports", target: outlineSec, re: /\bre-?exports?\b|\bbarrel\b/i },

    // 3. `--root <dir>` on `shape` and `verify`
    { row: "shape documents --root", target: shapeSec, re: /--root\b/ },
    { row: "verify documents --root", target: verifySec, re: /--root\b/ },

    // 4. Short `--lang` aliases (`rs`, `ts`, `js`, `py`, `cs`)
    { row: "shape short --lang alias rs", target: shapeSec, re: /(?<!\.)\brs\b/ },
    { row: "shape short --lang alias ts", target: shapeSec, re: /(?<!\.)\bts\b/ },
    { row: "shape short --lang alias js", target: shapeSec, re: /(?<!\.)\bjs\b/ },
    { row: "shape short --lang alias py", target: shapeSec, re: /(?<!\.)\bpy\b/ },
    { row: "shape short --lang alias cs", target: shapeSec, re: /(?<!\.)\bcs\b/ },

    // 5. Batched `callers` and `refs`
    {
      row: "callers documents multi-target batching",
      target: callersSec,
      re: /<target\.\.\.>|<file>::<[^>\n]+\.\.\.>|\bbatch(?:ed|ing)?\b/i,
    },
    {
      row: "refs documents multi-target batching",
      target: refsSec,
      re: /<target\.\.\.>|<file>::<[^>\n]+\.\.\.>|\bbatch(?:ed|ing)?\b/i,
    },

    // 6. Inactive Rust `#[cfg(feature)]` warnings / `inactiveCfgCandidates`
    { row: "callers documents inactive #[cfg(feature)]", target: callersSec, re: /cfg\(feature/i },
    { row: "callers mentions inactiveCfgCandidates", target: callersSec, re: /\binactiveCfgCandidates\b/ },
    { row: "refs documents inactive #[cfg(feature)]", target: refsSec, re: /cfg\(feature/i },
    { row: "refs mentions inactiveCfgCandidates", target: refsSec, re: /\binactiveCfgCandidates\b/ },

    // 7. `shape --budget 0` and default batch budget / deduplication
    {
      row: "shape documents --budget 0 unlimited",
      target: shapeSec,
      re: /--budget\s+0[\s\S]{0,80}unlimited|0`?\s*(?:=|:|-|–|for|means)?\s*unlimited/i,
    },
    {
      row: "shape documents default batch budget",
      target: shapeSec,
      re: /batch[\s\S]{0,160}(?:2(?:,|_)?200|10\s*KB|shell[- ]?safe)|(?:2(?:,|_)?200|10\s*KB)[\s\S]{0,160}batch/i,
    },
    {
      row: "shape documents cross-batch transitive deduplication",
      target: shapeSec,
      re: /dedup(?:licat(?:e|ed|es|ion))?[^\n]{0,160}(?:batch|transitive|shared|shown above)|(?:batch|transitive|shared)[^\n]{0,160}dedup|shown above/i,
    },

    // 8. `body --budget`
    { row: "body documents --budget", target: bodySec, re: /--budget\b/ },

    // Retained core guarantees
    { row: "5 languages: Rust", target: content, re: /\bRust\b/ },
    { row: "5 languages: Go", target: content, re: /\bGo\b/ },
    { row: "5 languages: TypeScript", target: content, re: /\bTypeScript\b/ },
    { row: "5 languages: Python", target: content, re: /\bPython\b/ },
    { row: "5 languages: C# Roslyn", target: content, re: /C#[\s\S]{0,120}Roslyn|Roslyn[\s\S]{0,120}C#/i },
    { row: "c80 stats documented", target: content, re: /\bc80\s+stats\b/ },
    { row: "30-min idle timeout (30 min)", target: content, re: /\b30[- ]?min/i },
    { row: "30-min idle timeout (1800000 ms)", target: content, re: /\b1(?:,|_)?800(?:,|_)?000\b/ },
    { row: "C80_IDLE_MS env var", target: content, re: /\bC80_IDLE_MS\b/ },
  ];

  for (const item of requiredRows) {
    assert.match(
      item.target,
      item.re,
      `docs/c80-cli/README.md missing required v0.5.0 documentation [${item.row}] (pattern ${item.re})`,
    );
  }

  assert.doesNotMatch(
    packSec,
    /--no-tests[^\n]*refused[^\n]*--no-callers/i,
    "docs/c80-cli/README.md pack section must NOT retain stale v0.4.0 refusal claim for `--no-tests` + `--no-callers`",
  );
});

test("contract [docs/cli-roadmap.md]: marks Session 4C (v0.4.0) Done with report-v04.md results and documents Session 4D (v0.5.0)", (t) => {
  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const content = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");

  // Session 4C (v0.4.0) must be Done (never In Progress) and cite report-v04.md results.
  const row4c = content.split(/\r?\n/).find((line) => /^\|\s*\*\*4C\b/.test(line));
  assert.ok(row4c, "docs/cli-roadmap.md overview table must have a Session 4C row");
  assert.match(row4c, /\bv?0\.4\.0\b/, `Session 4C table row must reference v0.4.0: ${row4c}`);
  assert.match(row4c, /\bDone\b/i, `Session 4C table row must be marked Done: ${row4c}`);
  assert.doesNotMatch(row4c, /In\s+Progress/i, `Session 4C table row must not be In Progress: ${row4c}`);

  const sec4c = extractMarkdownSection(content, /^##\s+Session\s+4C\b/i, 2);
  assert.ok(sec4c, "docs/cli-roadmap.md must have a `## Session 4C` section");
  const sec4cHeading = sec4c.split(/\r?\n/)[0] || "";
  assert.match(sec4cHeading, /\bDONE\b/i, `Session 4C heading must be marked DONE: ${sec4cHeading}`);
  assert.doesNotMatch(
    sec4cHeading,
    /IN\s+PROGRESS/i,
    `Session 4C heading must not say IN PROGRESS: ${sec4cHeading}`,
  );
  assert.match(
    sec4c,
    /report-v04\.md/,
    "docs/cli-roadmap.md Session 4C must reference report-v04.md",
  );
  assert.match(
    sec4c,
    /(?:5\/6|83\.3%|65\.0%|-27\.6%|-34\.9%|-48\.6%|CEL-REF-1|GO-REF-1)/,
    "docs/cli-roadmap.md Session 4C must summarize empirical report-v04.md results",
  );

  // Session 4D (`v0.5.0`) in overview table and section.
  const row4d = content.split(/\r?\n/).find((line) => /^\|\s*\*\*4D\b/.test(line));
  assert.ok(row4d, "docs/cli-roadmap.md overview table must have a Session 4D row");
  assert.match(row4d, /\bv?0\.5\.0\b/, `Session 4D table row must reference v0.5.0: ${row4d}`);
  assert.doesNotMatch(
    row4d,
    /\bDeferred\b/i,
    `Session 4D table row must represent v0.5.0 (not Deferred MCP): ${row4d}`,
  );

  const sec4d = extractMarkdownSection(content, /^##\s+Session\s+4D\b/i, 2);
  assert.ok(sec4d, "docs/cli-roadmap.md must have a `## Session 4D` section");
  const combined4d = `${row4d}\n${sec4d}`;

  const required4dRows = [
    { row: "v0.5.0 version", re: /\bv?0\.5\.0\b/ },
    { row: "session-v88/goal.md reference", re: /session-v88\/goal\.md/ },
    { row: "inactive #[cfg(feature)] honesty", re: /cfg\(feature|inactiveCfgCandidates/i },
    { row: "CLI parity (--root / short --lang / batched callers & refs)", re: /--root\b[\s\S]{0,200}--lang\b|--lang\b[\s\S]{0,200}--root\b/i },
    { row: "barrel outline / macro structs", re: /\bbarrel\b|\bre-?exports?\b|\bpub\s+use\b/i },
    { row: "shape dedupe / visibility / cross-module impls", re: /\bshape\b[\s\S]{0,260}(?:dedup|visibility|inherent\s+impl)/i },
    { row: "multi-line verbatim windows / body --budget", re: /multi[- ]?line|verbatimWindows|--budget\b/i },
  ];

  for (const item of required4dRows) {
    assert.match(
      combined4d,
      item.re,
      `docs/cli-roadmap.md Session 4D missing required v0.5.0 coverage [${item.row}] (pattern ${item.re})`,
    );
  }
});

// ===========================================================================
// 3. Standalone `@utilitydelta/c80@0.5.0` Tarball Packaging & Out-of-Repo Smoke
// ===========================================================================

test("tarball [@utilitydelta/c80@0.5.0]: exact 7 files, zero vscode imports, and out-of-repo v0.5.0 smoke", async (t) => {
  assert.ok(fs.existsSync(STAGE_SCRIPT), `missing ${STAGE_SCRIPT}`);
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const expectedReadme = fs.readFileSync(CLI_README_PATH, "utf8");
  const expectedLicense = fs.readFileSync(LICENSE_PATH, "utf8");

  // Stage strictly into an isolated temp dir so parallel tests never race on repo-root tarballs.
  const stageDir = mkTempDir("c80-v88-stage-");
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
  const installDir = mkTempDir("c80-v88-pkg-");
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

  // 3a. Tarball filename (`utilitydelta-c80-0.5.0.tgz`) and v0.5.0 package.json metadata.
  await t.test("3a. tarball filename (0.5.0) and package.json v0.5.0 metadata", () => {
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
    assert.doesNotMatch(
      pkgJson.description,
      /\bvscode\b/i,
      "packaged package.json description must not mention vscode",
    );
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

    // AST-verify zero `vscode` module imports in all 3 packaged bundles using `assertZeroVscodeCodeRefs`.
    const stageMod = await import(pathToFileURL(STAGE_SCRIPT).href);
    assert.strictEqual(
      typeof stageMod.assertZeroVscodeCodeRefs,
      "function",
      "scripts/stage-cli-pkg.mjs must export assertZeroVscodeCodeRefs",
    );

    // Self-check that the AST verifier actually catches a real vscode import (no vacuous pass).
    const canaryFile = path.join(mkTempDir("c80-v88-canary-"), "bad.cjs");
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

  // 3c. Packaged CLI zero-daemon `--version` (`0.5.0`), `skill --pointer`, and `--help`.
  await t.test("3c. packaged c80 --version (0.5.0), skill --pointer (exact 2 lines), and --help spawn zero daemon", async () => {
    const rt = mkRuntimeDir("c80v88pkg0-");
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
    assertTwoLinePointerContract(ptr.stdout, "packaged c80 skill --pointer");

    const hlp = await runC80(["--help"], {
      binPath: packagedBin,
      cwd: installDir,
      runtimeDir: rt,
      timeoutMs: 15000,
    });
    assert.strictEqual(hlp.status, 0, hlp.stderr);
    assertHelpDocumentsV050Flags(hlp.stdout, "packaged c80 --help");

    assert.deepStrictEqual(fs.readdirSync(rt), [], "packaged --version / skill --pointer / --help must not spawn c80d");
  });

  // 3d. Packaged CLI out-of-repo v0.5.0 smoke against an isolated TS workspace strictly outside REPO_ROOT.
  await t.test("3d. packaged c80 out-of-repo v0.5.0 TS smoke: barrel outline, batched shape dedupe + --lang ts + --root + --budget 0, batched callers/refs, pack --no-tests --no-callers warning, body --budget, verify --root, stats, stop", async () => {
    const ws = mkTempDir("c80-v88-ws-");
    assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), "smoke workspace must live outside REPO_ROOT");

    fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
    fs.symlinkSync(
      path.join(REPO_ROOT, "node_modules", "typescript"),
      path.join(ws, "node_modules", "typescript"),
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
        '  FaultDelta = "DELTA",',
        '  FaultEpsilon = "EPSILON",',
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(ws, "src", "models.ts"),
      [
        'import { SharedFaultCode } from "./errors";',
        "",
        "export interface AlphaRequest {",
        "  readonly fault: SharedFaultCode;",
        "  readonly retries: number;",
        "}",
        "",
        "export interface BetaRequest {",
        "  readonly fault: SharedFaultCode;",
        "  readonly timeoutMs: number;",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(ws, "src", "ops.ts"),
      [
        'import { type AlphaRequest, type BetaRequest } from "./models";',
        "",
        "export function alphaOp(req: AlphaRequest): number {",
        "  const step1 = req.retries + 1;",
        "  const step2 = step1 * 2;",
        "  const step3 = step2 + req.retries;",
        "  return step3;",
        "}",
        "",
        "export function betaOp(req: BetaRequest): number {",
        "  const step1 = req.timeoutMs + 10;",
        "  const step2 = step1 * 3;",
        "  const step3 = step2 + req.timeoutMs;",
        "  return step3;",
        "}",
        "",
        "export function runBatchOps(a: AlphaRequest, b: BetaRequest): number {",
        "  const x = alphaOp(a) + a.retries;",
        "  const y = betaOp(b) + b.timeoutMs;",
        "  return x + y;",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(ws, "src", "index.ts"),
      [
        'export { SharedFaultCode } from "./errors";',
        'export { type AlphaRequest, type BetaRequest } from "./models";',
        'export * from "./ops";',
        "",
      ].join("\n"),
    );

    await withRepoDaemon(
      ws,
      async (run) => {
        // 1. Barrel TS `outline` invoked from external cwd (`installDir`) via `--root`
        const outlineRes = await runC80(
          ["outline", "src/index.ts", "--root", ws, "--wait-ready", "45000", "--json"],
          { binPath: packagedBin, cwd: installDir, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 90000 },
        );
        snapshotDaemonTree(run);
        assert.strictEqual(outlineRes.status, 0, `${outlineRes.stdout}\n${outlineRes.stderr}`);
        assertValidEnvelope(outlineRes, "packaged barrel outline --json", "outline");
        assert.strictEqual(outlineRes.json.ok, true);
        const or = outlineRes.json.result;
        assert.strictEqual(or.languageId, "typescript");
        assert.ok(
          Array.isArray(or.symbols) && or.symbols.length >= 3,
          `TS barrel outline must emit >= 3 reexport entries, got ${JSON.stringify(or.symbols)}`,
        );
        for (const sym of or.symbols) {
          assert.strictEqual(sym.kind, "reexport", `expected kind "reexport", got ${JSON.stringify(sym)}`);
          assert.strictEqual(sym.exported, true, `expected exported: true, got ${JSON.stringify(sym)}`);
        }

        // 2. Batched `shape` with short `--lang ts`, `--root <ws>`, transitive deduplication, plus `--budget 0`
        const shapeBatch = await runC80(
          ["shape", "AlphaRequest", "BetaRequest", "--lang", "ts", "--root", ws, "--json"],
          { binPath: packagedBin, cwd: installDir, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 60000 },
        );
        assert.strictEqual(shapeBatch.status, 0, `${shapeBatch.stdout}\n${shapeBatch.stderr}`);
        assertValidEnvelope(shapeBatch, "packaged batched shape --lang ts --root", "shape");
        assert.strictEqual(shapeBatch.json.ok, true);
        assert.strictEqual(shapeBatch.json.result.batch, true);
        assert.strictEqual(shapeBatch.json.result.results.length, 2);
        const [shapeA, shapeB] = shapeBatch.json.result.results.map((item) => {
          assert.strictEqual(item.ok, true, `shape batch item failed: ${JSON.stringify(item)}`);
          return item.result;
        });
        assert.ok(
          shapeA.block.includes("FaultAlpha") && shapeA.block.includes("FaultEpsilon"),
          `AlphaRequest shape must render SharedFaultCode variants once:\n${shapeA.block}`,
        );
        assert.strictEqual(
          shapeB.block.includes("FaultAlpha") || shapeB.block.includes("FaultEpsilon"),
          false,
          `BetaRequest shape must deduplicate SharedFaultCode body:\n${shapeB.block}`,
        );
        assert.ok(
          shapeB.block.includes("// SharedFaultCode (shown above)"),
          `BetaRequest shape must emit "// SharedFaultCode (shown above)" note:\n${shapeB.block}`,
        );

        const shapeUnlimited = await runC80(
          ["shape", "AlphaRequest", "--lang", "ts", "--budget", "0", "--root", ws, "--json"],
          { binPath: packagedBin, cwd: installDir, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 60000 },
        );
        assert.strictEqual(shapeUnlimited.status, 0, `${shapeUnlimited.stdout}\n${shapeUnlimited.stderr}`);
        assertValidEnvelope(shapeUnlimited, "packaged shape --budget 0", "shape");
        assert.strictEqual(shapeUnlimited.json.ok, true);

        // 3. Batched `callers` over `--root`
        const callersBatch = await runC80(
          ["callers", "src/ops.ts::alphaOp", "src/ops.ts::betaOp", "--root", ws, "--json"],
          { binPath: packagedBin, cwd: installDir, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 60000 },
        );
        assert.strictEqual(callersBatch.status, 0, `${callersBatch.stdout}\n${callersBatch.stderr}`);
        assertValidEnvelope(callersBatch, "packaged batched callers", "callers");
        assert.strictEqual(callersBatch.json.ok, true);
        assert.strictEqual(callersBatch.json.result.batch, true);
        assert.strictEqual(callersBatch.json.result.results.length, 2);
        for (const item of callersBatch.json.result.results) {
          assert.strictEqual(item.ok, true, `batched callers item failed: ${JSON.stringify(item)}`);
          assert.ok(
            (item.result.callers || []).some((c) => c.name === "runBatchOps"),
            `expected caller runBatchOps for ${item.target}; got ${JSON.stringify(item.result.callers)}`,
          );
        }

        // 4. Batched `refs` over `--root` with verbatim disk windows
        const refsBatch = await runC80(
          [
            "refs",
            "src/models.ts::AlphaRequest::retries",
            "src/models.ts::BetaRequest::timeoutMs",
            "--root",
            ws,
            "--json",
          ],
          { binPath: packagedBin, cwd: installDir, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 60000 },
        );
        assert.strictEqual(refsBatch.status, 0, `${refsBatch.stdout}\n${refsBatch.stderr}`);
        assertValidEnvelope(refsBatch, "packaged batched refs", "refs");
        assert.strictEqual(refsBatch.json.ok, true);
        assert.strictEqual(refsBatch.json.result.batch, true);
        assert.strictEqual(refsBatch.json.result.results.length, 2);
        for (const item of refsBatch.json.result.results) {
          assert.strictEqual(item.ok, true, `batched refs item failed: ${JSON.stringify(item)}`);
          assert.ok(item.result.totalWorkspaceRefs >= 2, `expected >= 2 refs for ${item.target}`);
          for (let i = 0; i < item.result.windows.length; i += 1) {
            assertVerbatimWindowMatchesDisk(item.result.windows[i], ws, `packaged refs ${item.target} win[${i}]`);
          }
        }

        // 5. `pack --no-tests --no-callers` accepted with exit 0 + warning
        const packWarn = await runC80(
          ["pack", "src/ops.ts::alphaOp", "--no-tests", "--no-callers", "--root", ws, "--json"],
          { binPath: packagedBin, cwd: installDir, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 60000 },
        );
        assert.strictEqual(packWarn.status, 0, `${packWarn.stdout}\n${packWarn.stderr}`);
        assertValidEnvelope(packWarn, "packaged pack --no-tests --no-callers", "pack");
        assert.strictEqual(packWarn.json.ok, true);
        assert.strictEqual(packWarn.json.result.callers, undefined, "--no-callers must omit callers section");
        assert.ok(
          packWarn.json.meta.warnings.some((w) => /--no-tests/i.test(w) && /--no-callers/i.test(w)),
          `pack --no-tests --no-callers must warn in meta.warnings; got ${JSON.stringify(packWarn.json.meta.warnings)}`,
        );

        // 6. `body --budget` caps batch output cleanly
        const bodyCap = await runC80(
          [
            "body",
            "src/ops.ts::alphaOp",
            "src/ops.ts::betaOp",
            "src/ops.ts::runBatchOps",
            "--budget",
            "40",
            "--root",
            ws,
            "--json",
          ],
          { binPath: packagedBin, cwd: installDir, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 60000 },
        );
        assert.strictEqual(bodyCap.status, 0, `${bodyCap.stdout}\n${bodyCap.stderr}`);
        assertValidEnvelope(bodyCap, "packaged body --budget 40", "body");
        assert.strictEqual(bodyCap.json.ok, true);
        assert.strictEqual(bodyCap.json.result.batch, true);
        const bodyDroppedOrTrunc =
          bodyCap.json.result.results.length < 3 ||
          bodyCap.json.result.truncated === true ||
          bodyCap.json.result.results.some((it) => it.ok && it.result && it.result.truncated === true);
        assert.ok(
          bodyDroppedOrTrunc,
          `body --budget 40 must drop trailing items or mark truncated: true; got ${JSON.stringify(bodyCap.json.result)}`,
        );

        // 7. `verify --root <ws>` from external cwd (`installDir`)
        const verifyRes = await runC80(
          ["verify", "src/ops.ts", "--root", ws, "--json"],
          { binPath: packagedBin, cwd: installDir, runtimeDir: run.runtimeDir, envPath: PATH_WITH_BIN, timeoutMs: 60000 },
        );
        assert.strictEqual(verifyRes.status, 0, `${verifyRes.stdout}\n${verifyRes.stderr}`);
        assertValidEnvelope(verifyRes, "packaged verify --root", "verify");
        assert.strictEqual(verifyRes.json.ok, true);

        // 8. `stats --root <ws> --json` confirms every exercised verb recorded in memory
        const statsRes = await runC80(["stats", "--root", ws, "--json"], {
          binPath: packagedBin,
          cwd: installDir,
          runtimeDir: run.runtimeDir,
          envPath: PATH_WITH_BIN,
          timeoutMs: 30000,
        });
        assert.strictEqual(statsRes.status, 0, `${statsRes.stdout}\n${statsRes.stderr}`);
        assertValidEnvelope(statsRes, "packaged stats --root --json", "stats");
        assert.strictEqual(statsRes.json.ok, true);
        const sr = statsRes.json.result;
        assert.strictEqual(sr.running, true, "stats must report running: true while daemon is warm");
        for (const cmd of ["outline", "shape", "callers", "refs", "pack", "body", "verify"]) {
          assert.ok(
            sr.byCommand[cmd] && sr.byCommand[cmd].calls >= 1 && sr.byCommand[cmd].okCalls >= 1,
            `stats must record ${cmd} calls cleanly; got ${JSON.stringify(sr.byCommand)}`,
          );
        }
        assert.strictEqual(sr.byCommand.stats, undefined, "stats must never record itself");
        assertRuntimeDirHasOnlySocketFiles(run.runtimeDir, "packaged smoke runtimeDir");

        // 9. Clean stop & zero orphans
        await assertCleanStopAndZeroOrphans(run, "packaged-v050-ts-smoke");
      },
      { binPath: packagedBin, envPath: PATH_WITH_BIN },
    );
  });
});

// ===========================================================================
// 4. Live Read-Only Smoke on `celeriant-db-v8-lead` (6 `session-v115` Friction Rows)
// ===========================================================================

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
  const candidates = process.env.C80_CELERIANT_ROOT
    ? [process.env.C80_CELERIANT_ROOT]
    : [
        path.resolve(REPO_ROOT, "..", "..", "celeriant", "celeriant-db-v8-lead"),
        path.resolve(REPO_ROOT, "..", "celeriant-db-v8-lead"),
      ];

  const errors = [];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.R_OK);
      const canon = fs.realpathSync(candidate);
      const coreSrc = path.join(canon, "celeriant_core", "src");
      fs.accessSync(coreSrc, fs.constants.R_OK);
      if (!fs.statSync(coreSrc).isDirectory()) {
        errors.push(`${candidate} (missing directory celeriant_core/src)`);
        continue;
      }
      return { ok: true, root: canon, coreSrc };
    } catch (err) {
      errors.push(`${candidate} (${err?.code || err?.message || "unknown"})`);
    }
  }
  return {
    ok: false,
    reason: `celeriant-db-v8-lead inaccessible: ${errors.join("; ")}`,
  };
}

test("live read-only smoke [celeriant-db-v8-lead / Rust]: reproduces all 6 session-v115 friction rows from goal.md:168", async (t) => {
  const probe = probeCeleriantAccess();
  if (!probe.ok) {
    return t.skip(probe.reason);
  }
  if (!hasBinary("rust-analyzer")) {
    return t.skip("rust-analyzer is not available on PATH");
  }
  if (!hasBinary("cargo")) {
    return t.skip("cargo is not available on PATH");
  }

  const { root: celeriantRoot, coreSrc } = probe;

  // Locate the 4 target Rust source files dynamically under `celeriant_core/src/`.
  const shardMod = findRustRelPath(celeriantRoot, coreSrc, (rel) => /(?:^|\/)shard\/mod\.rs$/.test(rel));
  const sequencer =
    findRustRelPath(celeriantRoot, coreSrc, (rel) => /(?:^|\/)shard\/sequencer\.rs$/.test(rel)) ||
    findRustRelPath(celeriantRoot, coreSrc, (rel) => /(?:^|\/)sequencer\.rs$/.test(rel));
  const monotonicSeq = findRustRelPath(celeriantRoot, coreSrc, (rel) => /(?:^|\/)monotonic_seq\.rs$/.test(rel));
  const openHeaders = findRustRelPath(celeriantRoot, coreSrc, (rel) => /(?:^|\/)open_headers\.rs$/.test(rel));

  assert.ok(shardMod, `could not locate shard/mod.rs under ${coreSrc}`);
  assert.ok(sequencer, `could not locate sequencer.rs under ${coreSrc}`);
  assert.ok(monotonicSeq, `could not locate monotonic_seq.rs under ${coreSrc}`);
  assert.ok(openHeaders, `could not locate open_headers.rs under ${coreSrc}`);

  // Snapshot git status before running so we prove strict read-only execution.
  const hasGit = fs.existsSync(path.join(celeriantRoot, ".git"));
  const gitBefore = hasGit
    ? spawnSync("git", ["status", "--porcelain"], { cwd: celeriantRoot, encoding: "utf8" }).stdout
    : null;

  // Keep any cargo/rust-analyzer build artifacts strictly outside celeriant-db-v8-lead.
  const targetDir = mkTempDir("c80-v88-cel-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };
  const externalCwd = os.tmpdir();

  await withRepoDaemon(
    celeriantRoot,
    async (run) => {
      // Row 1: `c80 shape ShardCore --lang rs --root <celeriantRoot> --json` from os.tmpdir()
      await t.test("Row 1: shape ShardCore --lang rs --root <root> from os.tmpdir() preserves Rust visibility prefixes", async () => {
        const res = await runC80(
          ["shape", "ShardCore", "--lang", "rs", "--root", celeriantRoot, "--wait-ready", "90000", "--json"],
          { cwd: externalCwd, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 180000 },
        );
        snapshotDaemonTree(run);
        assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assertValidEnvelope(res, "celeriant shape ShardCore --lang rs --root", "shape");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(r.typeName, "ShardCore");
        assert.strictEqual(canonPath(r.definedIn, celeriantRoot), sequencer.abs);
        assert.strictEqual(typeof r.block, "string");
        assert.match(
          r.block,
          /\bpub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?fn\s+[A-Za-z_][A-Za-z0-9_]*/,
          `ShardCore shape must preserve Rust visibility prefixes (pub / pub(crate)) on methods:\n${r.block.slice(0, 2000)}`,
        );
      });

      // Row 2: `c80 outline <shard/mod.rs> --root <celeriantRoot> --json`
      await t.test(`Row 2: outline ${shardMod.rel} --root <root> emits non-empty kind: "reexport" barrel entries`, async () => {
        const res = await runC80(
          ["outline", shardMod.rel, "--root", celeriantRoot, "--json"],
          { cwd: externalCwd, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 120000 },
        );
        assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assertValidEnvelope(res, `celeriant outline ${shardMod.rel}`, "outline");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(canonPath(r.file, celeriantRoot), shardMod.abs);
        assert.ok(
          Array.isArray(r.symbols) && r.symbols.length >= 1,
          `barrel ${shardMod.rel} must return non-empty symbols[]; got ${JSON.stringify(r)}`,
        );
        const reexports = r.symbols.filter((s) => s.kind === "reexport");
        assert.ok(
          reexports.length >= 1,
          `barrel ${shardMod.rel} must emit >= 1 kind: "reexport" entry; got ${JSON.stringify(r.symbols)}`,
        );
        for (const sym of reexports) {
          assert.strictEqual(sym.exported, true, `reexport must have exported: true: ${JSON.stringify(sym)}`);
          assert.ok(
            Number.isInteger(sym.startLine) &&
              Number.isInteger(sym.endLine) &&
              sym.startLine >= 1 &&
              sym.startLine <= sym.endLine &&
              sym.endLine <= r.totalLines,
            `reexport line span out of range: ${JSON.stringify(sym)}`,
          );
          assert.ok(
            typeof sym.signature === "string" && sym.signature.trim().length > 0 && !sym.signature.includes("\n"),
            `reexport signature must be non-empty single-line string: ${JSON.stringify(sym)}`,
          );
        }
      });

      // Row 3: `c80 body <monotonic_seq.rs>::LogSegmentSeq --root <celeriantRoot> --json`
      await t.test(`Row 3: body ${monotonicSeq.rel}::LogSegmentSeq resolves macro-declared struct`, async () => {
        const res = await runC80(
          ["body", `${monotonicSeq.rel}::LogSegmentSeq`, "--root", celeriantRoot, "--json"],
          { cwd: externalCwd, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 120000 },
        );
        assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assertValidEnvelope(res, `celeriant body ${monotonicSeq.rel}::LogSegmentSeq`, "body");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(canonPath(r.file, celeriantRoot), monotonicSeq.abs);
        assert.ok(
          r.kind === "macro" || r.kind === "struct",
          `macro-declared LogSegmentSeq must have kind "macro" or "struct", got ${JSON.stringify(r.kind)}`,
        );
        assert.ok(
          typeof r.body === "string" && r.body.includes("LogSegmentSeq"),
          `LogSegmentSeq body must contain "LogSegmentSeq"; got:\n${r.body}`,
        );
        assert.strictEqual(
          r.body,
          sliceDiskLines(monotonicSeq.abs, r.startLine, r.endLine, "LogSegmentSeq body"),
          "LogSegmentSeq body must match verbatim disk lines",
        );
      });

      // Row 4: `c80 body <monotonic_seq.rs>::WalSeq::span_at --root <celeriantRoot> --json`
      await t.test(`Row 4: body ${monotonicSeq.rel}::WalSeq::span_at does NOT over-capture preceding sibling method`, async () => {
        const res = await runC80(
          ["body", `${monotonicSeq.rel}::WalSeq::span_at`, "--root", celeriantRoot, "--json"],
          { cwd: externalCwd, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 120000 },
        );
        assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assertValidEnvelope(res, `celeriant body ${monotonicSeq.rel}::WalSeq::span_at`, "body");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(canonPath(r.file, celeriantRoot), monotonicSeq.abs);
        assert.strictEqual(
          r.body,
          sliceDiskLines(monotonicSeq.abs, r.startLine, r.endLine, "WalSeq::span_at body"),
          "WalSeq::span_at body must match verbatim disk lines",
        );
        assertNoPrecedingSiblingCode(r.body, "span_at", `celeriant ${monotonicSeq.rel}::WalSeq::span_at`);
      });

      // Row 5: `c80 callers <open_headers.rs>::holds --root <celeriantRoot> --json` (parity with `body`)
      await t.test(`Row 5: callers ${openHeaders.rel}::holds resolves bare top-level fn holds (matching body, not ambiguous-symbol)`, async () => {
        const bodyRes = await runC80(
          ["body", `${openHeaders.rel}::holds`, "--root", celeriantRoot, "--json"],
          { cwd: externalCwd, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 120000 },
        );
        assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
        assertValidEnvelope(bodyRes, `celeriant body ${openHeaders.rel}::holds`, "body");
        assert.strictEqual(bodyRes.json.ok, true);
        const br = bodyRes.json.result;
        assert.strictEqual(canonPath(br.file, celeriantRoot), openHeaders.abs);
        assert.match(br.body, /\bfn\s+holds\b/, `body must contain fn holds:\n${br.body}`);
        assert.doesNotMatch(
          br.body,
          /\bfn\s+holds\s*\(\s*&(?:mut\s+)?self\b/,
          `bare holds must resolve to top-level fn holds (not &self method):\n${br.body}`,
        );

        const callersRes = await runC80(
          ["callers", `${openHeaders.rel}::holds`, "--root", celeriantRoot, "--json"],
          { cwd: externalCwd, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 120000 },
        );
        assert.strictEqual(
          callersRes.status,
          0,
          `callers bare holds must exit 0 (not ambiguous-symbol); stdout=${callersRes.stdout}\nstderr=${callersRes.stderr}`,
        );
        assertValidEnvelope(callersRes, `celeriant callers ${openHeaders.rel}::holds`, "callers");
        assert.strictEqual(callersRes.json.ok, true);
        const cr = callersRes.json.result;
        assert.strictEqual(cr.languageId, "rust");
        assert.strictEqual(canonPath(cr.file, celeriantRoot), openHeaders.abs);
        assert.ok(
          Number.isInteger(cr.line) && cr.line >= br.startLine && cr.line <= br.endLine,
          `callers bare holds line (${cr.line}) must match body top-level fn holds span (${br.startLine}..${br.endLine})`,
        );
        const defLineText = sliceDiskLines(openHeaders.abs, cr.line, cr.line, "open_headers fn holds line");
        assert.match(defLineText, /\bfn\s+holds\b/, `resolved line L${cr.line} must declare fn holds: ${defLineText}`);
        assert.doesNotMatch(
          defLineText,
          /\bfn\s+holds\s*\(\s*&(?:mut\s+)?self\b/,
          `resolved line L${cr.line} must be top-level fn holds, not &self method: ${defLineText}`,
        );
      });

      // Row 6: `c80 callers <sequencer.rs>::ShardCore::admit_writes --usages --root <celeriantRoot> --json`
      await t.test(`Row 6: callers ${sequencer.rel}::ShardCore::admit_writes --usages surfaces inactive plant-f4i-copied-unreplicated candidate & warning`, async () => {
        const res = await runC80(
          ["callers", `${sequencer.rel}::ShardCore::admit_writes`, "--usages", "--root", celeriantRoot, "--json"],
          { cwd: externalCwd, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 120000 },
        );
        assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assertValidEnvelope(res, `celeriant callers ${sequencer.rel}::ShardCore::admit_writes --usages`, "callers");
        assert.strictEqual(res.json.ok, true);
        const cr = res.json.result;
        assert.strictEqual(cr.languageId, "rust");
        assert.strictEqual(canonPath(cr.file, celeriantRoot), sequencer.abs);
        assert.strictEqual(cr.provenZero, false, "provenZero must be false when active/inactive callers exist");

        assert.ok(
          Array.isArray(cr.inactiveCfgCandidates) && cr.inactiveCfgCandidates.length >= 1,
          `expected >= 1 inactiveCfgCandidates for ShardCore::admit_writes; got ${JSON.stringify(cr.inactiveCfgCandidates)}`,
        );
        const plantCand = cr.inactiveCfgCandidates.find(
          (c) =>
            canonPath(c.file, celeriantRoot) === sequencer.abs &&
            typeof c.featureExpr === "string" &&
            c.featureExpr.includes("plant-f4i-copied-unreplicated"),
        );
        assert.ok(
          plantCand,
          `expected inactiveCfgCandidates to contain plant-f4i-copied-unreplicated in ${sequencer.rel}; got ${JSON.stringify(cr.inactiveCfgCandidates)}`,
        );
        assert.ok(
          typeof plantCand.snippet === "string" && plantCand.snippet.includes("admit_writes"),
          `inactive candidate snippet must mention admit_writes; got ${JSON.stringify(plantCand)}`,
        );
        assert.strictEqual(typeof plantCand.isTest, "boolean");
        assert.ok(
          plantCand.window && typeof plantCand.window === "object",
          `--usages must populate verbatim window on inactiveCfgCandidates entry; got ${JSON.stringify(plantCand)}`,
        );
        assertVerbatimWindowMatchesDisk(
          {
            file: plantCand.file,
            startLine: plantCand.window.startLine,
            endLine: plantCand.window.endLine,
            text: plantCand.window.text,
          },
          celeriantRoot,
          "celeriant admit_writes inactive candidate window",
        );

        assert.ok(
          res.json.meta.warnings.some(
            (w) => /plant-f4i-copied-unreplicated/i.test(w) || /inactive[\s\S]{0,60}cfg/i.test(w),
          ),
          `meta.warnings must surface inactive #[cfg(feature)] warning; got ${JSON.stringify(res.json.meta.warnings)}`,
        );

        if (Array.isArray(cr.usages)) {
          for (let i = 0; i < cr.usages.length; i += 1) {
            assertVerbatimWindowMatchesDisk(cr.usages[i], celeriantRoot, `celeriant admit_writes active usages[${i}]`);
          }
        }
      });

      // Row 7: Clean stop & zero orphans
      await t.test("Row 7: c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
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
    assert.strictEqual(
      gitAfter,
      gitBefore,
      "celeriant-db-v8-lead must remain strictly read-only (git status changed!)",
    );
  }
});
