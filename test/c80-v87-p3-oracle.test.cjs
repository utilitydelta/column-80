"use strict";

// Blind Oracle contract tests for session-v87 Phase 3 (`c80` CLI v0.4.0 —
// Docs, Skill, `v0.4.0` Standalone Tarball Packaging, and Celeriant Live Smoke).
//
// Black-box only. Exercises `node dist/c80.cjs`, `node scripts/stage-cli-pkg.mjs`,
// and the unpacked standalone `@utilitydelta/c80@0.4.0` tarball strictly via
// their public CLI, JSON wire envelope, and packaging contracts (reading docs,
// version/skill sources, and target workspace source files on disk solely to
// verify verbatim byte-for-byte parity and ground-truth disk lines).
//
// Contract coverage (bound to `session-v87/goal.md`):
//   1. Version `0.4.0` parity (`src/cli/version.ts`, `--version`, `-v`,
//      `skill --json`) with zero daemon spawned.
//   2. Exact 2-line `AGENTS_POINTER` parity across `c80 skill --pointer`,
//      `c80 skill --json`, `src/cli/commands/skill.ts`,
//      `docs/c80-cli/SKILL-template.md`, and `docs/c80-cli/README.md`;
//      byte-for-byte `SKILL.md` parity & `skill --install`; full v0.4.0 doc
//      coverage in `SKILL-template.md`, `README.md`, and `docs/cli-roadmap.md`.
//   3. Standalone `@utilitydelta/c80@0.4.0` tarball packaging (exact 7 files,
//      `package.json` metadata, file parity, zero `vscode` module imports via
//      AST check) and out-of-repo smoke on an isolated TS + Python workspace:
//      `--version`, `skill --pointer`, `body --with-imports --context 1 --raw`,
//      `callers --usages --context 2`, `refs` (TS interface property + Python
//      class attribute + `--no-tests` + `< 10,240B` text cap + verbatim disk
//      indentation), `stats --json`, and clean `stop` with zero orphans.
//   4. Live read-only smoke on `celeriant-db-v8-lead` (skipped cleanly when
//      repo, `sequencer.rs`, `rust-analyzer`, or `cargo` is unavailable):
//      dynamic `ShardCore` field `refs`, `ShardCore` method `callers --usages
//      --context 2`, `body --with-imports --context 2`, strict read-only git
//      check, and clean `stop` with zero orphans.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { fileURLToPath, pathToFileURL } = require("node:url");
const ts = require("typescript");

const EXPECTED_VERSION = "0.11.0";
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

function mkRuntimeDir(prefix = "c80v87p3-") {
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
  const runtimeDir = mkRuntimeDir("c80v87p3-");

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
  const trimmed = rawPointerText.replace(/\r\n/g, "\n").trim();
  const lines = trimmed.split("\n");
  assert.strictEqual(
    lines.length,
    2,
    `${label}: AGENTS_POINTER must be EXACTLY 2 non-empty lines, got ${lines.length}: ${JSON.stringify(lines)}`,
  );
  assert.ok(lines[0].trim().length > 0, `${label}: line 1 must be non-empty`);
  assert.ok(lines[1].trim().length > 0, `${label}: line 2 must be non-empty`);

  for (const re of [/\bc80\s+shape\b/, /\bc80\s+outline\b/, /\bc80\s+body\b/, /\bc80\s+pack\b/]) {
    assert.match(lines[0], re, `${label}: line 1 must mention ${re}; got ${JSON.stringify(lines[0])}`);
  }
  for (const re of [/\bc80\s+callers\b/, /\bc80\s+refs\b/, /\bprovenZero\b/, /\bc80\s+verify\b/]) {
    assert.match(lines[1], re, `${label}: line 2 must mention ${re}; got ${JSON.stringify(lines[1])}`);
  }
  return trimmed;
}

// ===========================================================================
// 1. Version `0.4.0` Parity (zero daemon spawn)
// ===========================================================================

test("contract [version 0.4.0]: src/cli/version.ts, c80 --version/-v, and c80 skill --json all report 0.4.0 with zero daemon spawn", async () => {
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

  const rt = mkRuntimeDir("c80v87ver-");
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

// ===========================================================================
// 2. `AGENTS_POINTER`, `SKILL.md`, `README.md`, and `docs/cli-roadmap.md` Parity
// ===========================================================================

test("contract [AGENTS_POINTER & SKILL.md parity]: exact 2-line pointer identical across CLI, skill.ts, SKILL-template.md, and README.md + byte-for-byte SKILL.md & --install", async () => {
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const readmeContent = fs.readFileSync(CLI_README_PATH, "utf8");
  const rt = mkRuntimeDir("c80v87ptr-");

  // 1. `c80 skill --pointer` exact 2 lines satisfying v0.4.0 contract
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
  const installWs = mkTempDir("c80-v87-skill-inst-");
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

test("contract [docs/c80-cli/SKILL-template.md]: documents all v0.4.0 capabilities (refs, verbatim --usages, --context, --raw, --with-imports, updated pack priority)", (t) => {
  t.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs live in docs/c80-cli/README.md and parity is checked by c80-v98-p4-oracle.test.cjs");
  return;
  const content = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  assert.ok(content.trim().length > 0, "SKILL-template.md must be non-empty");

  const bodySec = extractMarkdownSection(content, /^##\s+`?c80 body`?\b/, 2);
  const packSec = extractMarkdownSection(content, /^##\s+`?c80 pack`?\b/, 2);
  const callersSec = extractMarkdownSection(content, /^##\s+`?c80 callers`?\b/, 2);
  const refsSec = extractMarkdownSection(content, /^##\s+`?c80 refs`?\b/, 2);

  assert.ok(bodySec, "SKILL-template.md must have a `## `c80 body`` section");
  assert.ok(packSec, "SKILL-template.md must have a `## `c80 pack`` section");
  assert.ok(callersSec, "SKILL-template.md must have a `## `c80 callers`` section");
  assert.ok(refsSec, "SKILL-template.md must have a dedicated `## `c80 refs`` section");

  const requiredRows = [
    // Dedicated `c80 refs` section
    {
      row: "refs covers struct fields",
      target: refsSec,
      re: /\bstruct\b[\s\S]{0,60}\bfields?\b|\bfields?\b[\s\S]{0,60}\bstruct\b/i,
    },
    {
      row: "refs covers enum variants",
      target: refsSec,
      re: /\benum\b[\s\S]{0,40}\bvariants?\b/i,
    },
    { row: "refs covers constants", target: refsSec, re: /\bconstants?\b|\bconsts?\b/i },
    { row: "refs covers types", target: refsSec, re: /\btypes?\b/i },
    { row: "refs covers callables", target: refsSec, re: /\bcallables?\b/i },
    { row: "refs --no-tests flag", target: refsSec, re: /--no-tests\b/ },
    {
      row: "refs --context (default 1)",
      target: refsSec,
      re: /--context[\s\S]{0,160}(?:default[^\n]*\b1\b|\b1\b[^\n]*default)|default[^\n]*--context\s+1\b/i,
    },
    {
      row: "refs --max-refs (default 25)",
      target: refsSec,
      re: /--max-refs[\s\S]{0,160}(?:default[^\n]*\b25\b|\b25\b[^\n]*default)|default[^\n]*--max-refs\s+25\b/i,
    },
    {
      row: "refs --budget (default 2000)",
      target: refsSec,
      re: /--budget[\s\S]{0,160}\b2(?:,|_)?000\b|\b2(?:,|_)?000\b[\s\S]{0,80}--budget/i,
    },
    {
      row: "refs verbatim disk indentation",
      target: refsSec,
      re: /(?:\bverbatim\b|\bun-?dedented\b)[\s\S]{0,100}\bindent|\bindent[\s\S]{0,100}(?:\bverbatim\b|\bun-?dedented\b)/i,
    },
    { row: "refs provenZero honesty", target: refsSec, re: /\bprovenZero\b/ },
    {
      row: "refs provenZero with --no-tests exclusions",
      target: refsSec,
      re: /--no-tests[\s\S]{0,260}\bprovenZero\b|\bprovenZero\b[\s\S]{0,260}--no-tests/i,
    },
    {
      row: "refs C# Roslyn conservative provenZero: false",
      target: refsSec,
      re: /(?:C#|Roslyn)[\s\S]{0,260}(?:provenZero[\s\S]{0,100}false|false[\s\S]{0,100}provenZero)|(?:provenZero[\s\S]{0,100}false|false[\s\S]{0,100}provenZero)[\s\S]{0,260}(?:C#|Roslyn)|provenZero[\s\S]{0,260}(?:C#|Roslyn)[\s\S]{0,140}false/i,
    },

    // `c80 callers` verbatim --usages + --context (default 2)
    {
      row: "callers verbatim / un-dedented --usages",
      target: callersSec,
      re: /--usages[\s\S]{0,220}(?:\bverbatim\b|\bun-?dedented\b)|(?:\bverbatim\b|\bun-?dedented\b)[\s\S]{0,220}--usages/i,
    },
    {
      row: "callers --context (default 2)",
      target: callersSec,
      re: /--context[\s\S]{0,180}(?:default[^\n]*\b2\b|\b2\b[^\n]*default)|default[^\n]*--context\s+2\b/i,
    },
    {
      row: "callers --usages ready for direct edit pasting",
      target: callersSec,
      re: /edit_file|direct[- ]to[- ]edit|direct\s+edit|\bpast(?:e|ing)\b/i,
    },

    // `c80 body` --context (default 0, 0..20), --with-imports, --raw
    {
      row: "body --context (default 0)",
      target: bodySec,
      re: /--context[\s\S]{0,180}(?:default[^\n]*\b0\b|\b0\b[^\n]*default)/i,
    },
    {
      row: "body --context range 0..20",
      target: bodySec,
      re: /0`?\s*(?:\.\.|to|-|–)\s*`?20\b/i,
    },
    { row: "body --with-imports flag", target: bodySec, re: /--with-imports\b/ },
    { row: "body --raw flag", target: bodySec, re: /--raw\b/ },

    // `c80 pack` --context (default 0, 0..20), --with-imports, verbatim --usages (default 2), updated priority
    {
      row: "pack --context (default 0)",
      target: packSec,
      re: /--context[\s\S]{0,220}(?:default[^\n]*\b0\b|\b0\b[^\n]*default)/i,
    },
    {
      row: "pack --context range 0..20",
      target: packSec,
      re: /0`?\s*(?:\.\.|to|-|–)\s*`?20\b/i,
    },
    { row: "pack --with-imports flag", target: packSec, re: /--with-imports\b/ },
    {
      row: "pack verbatim / un-dedented --usages",
      target: packSec,
      re: /--usages[\s\S]{0,220}(?:\bverbatim\b|\bun-?dedented\b)|(?:\bverbatim\b|\bun-?dedented\b)[\s\S]{0,220}--usages/i,
    },
    {
      row: "pack --usages default context 2",
      target: packSec,
      re: /--usages[\s\S]{0,240}\b2\b|\b2\b[\s\S]{0,120}--usages/i,
    },
    {
      row: "pack priority order body -> imports -> shapes -> reach -> callers -> usages",
      target: packSec,
      re: /`?body`?\s*(?:->|→)\s*`?imports`?\s*(?:->|→)\s*`?shapes`?\s*(?:->|→)\s*`?reach`?\s*(?:->|→)\s*`?callers`?\s*(?:->|→)\s*`?usages`?/i,
    },

    // Existing core v0.3.0 capabilities retained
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
      `SKILL-template.md missing required v0.4.0 documentation [${item.row}] (pattern ${item.re})`,
    );
  }

  // `c80 refs` stats recording documented in `refsSec` or `c80 stats` section
  const refsMentionsStats = /\bc80\s+stats\b|\bstats\b/i.test(refsSec);
  const statsMentionsRefs = /c80\s+stats[\s\S]{0,500}\brefs\b/i.test(content);
  assert.ok(
    refsMentionsStats || statsMentionsRefs,
    "SKILL-template.md must document that `c80 refs` is recorded by `c80 stats`",
  );

  // Stale v0.3.0 wording must be removed
  assert.doesNotMatch(
    content,
    /trimmed\s+call-site\s+context\s+windows/i,
    'SKILL-template.md must NOT retain stale "trimmed call-site context windows" wording',
  );
  assert.doesNotMatch(
    packSec,
    /`?body`?\s*(?:->|→)\s*`?shapes`?/i,
    "SKILL-template.md pack section must NOT retain stale `body -> shapes` priority order (missing `imports`)",
  );
});

test("contract [docs/c80-cli/README.md]: documents v0.4.0 features (refs, verbatim --usages, --context, --raw, --with-imports) and keeps all 5 languages + stats + 30-min idle", () => {
  const content = fs.readFileSync(CLI_README_PATH, "utf8");
  assert.ok(content.trim().length > 0, "docs/c80-cli/README.md must be non-empty");

  const bodySec = extractMarkdownSection(content, /^###\s+`?c80 body`?\b/, 3);
  const packSec = extractMarkdownSection(content, /^###\s+`?c80 pack`?\b/, 3);
  const callersSec = extractMarkdownSection(content, /^###\s+`?c80 callers`?\b/, 3);
  const refsSec = extractMarkdownSection(content, /^###\s+`?c80 refs`?\b/, 3);

  assert.ok(bodySec, "README.md must have a `### `c80 body`` section");
  assert.ok(packSec, "README.md must have a `### `c80 pack`` section");
  assert.ok(callersSec, "README.md must have a `### `c80 callers`` section");
  assert.ok(refsSec, "README.md must have a `### `c80 refs`` section");

  const requiredRows = [
    { row: "c80 refs command in refs section", target: refsSec, re: /\bc80\s+refs\b/ },
    { row: "refs fields / variants / constants", target: refsSec, re: /\bfields?\b/i },
    { row: "refs --no-tests", target: refsSec, re: /--no-tests\b/ },
    { row: "refs provenZero honesty", target: refsSec, re: /\bprovenZero\b/ },
    { row: "refs verbatim indentation", target: refsSec, re: /\bverbatim\b|\bun-?dedented\b/i },
    {
      row: "callers verbatim --usages",
      target: callersSec,
      re: /--usages[\s\S]{0,220}(?:\bverbatim\b|\bun-?dedented\b)|(?:\bverbatim\b|\bun-?dedented\b)[\s\S]{0,220}--usages/i,
    },
    { row: "callers --context", target: callersSec, re: /--context\b/ },
    { row: "body --context", target: bodySec, re: /--context\b/ },
    { row: "body --raw", target: bodySec, re: /--raw\b/ },
    { row: "body --with-imports", target: bodySec, re: /--with-imports\b/ },
    { row: "pack --context", target: packSec, re: /--context\b/ },
    { row: "pack --with-imports", target: packSec, re: /--with-imports\b/ },
    {
      row: "pack verbatim --usages",
      target: packSec,
      re: /--usages[\s\S]{0,220}(?:\bverbatim\b|\bun-?dedented\b)|(?:\bverbatim\b|\bun-?dedented\b)[\s\S]{0,220}--usages/i,
    },
    {
      row: "pack priority order includes imports",
      target: packSec,
      re: /`?body`?\s*(?:->|→)\s*`?imports`?\s*(?:->|→)\s*`?shapes`?\s*(?:->|→)\s*`?reach`?\s*(?:->|→)\s*`?callers`?\s*(?:->|→)\s*`?usages`?/i,
    },

    // Retained v0.3.0 guarantees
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
      `docs/c80-cli/README.md missing required v0.4.0 documentation [${item.row}] (pattern ${item.re})`,
    );
  }

  assert.doesNotMatch(
    content,
    /trimmed\s+call-site\s+context\s+windows/i,
    'docs/c80-cli/README.md must NOT retain stale "trimmed call-site context windows" wording',
  );
  assert.doesNotMatch(
    packSec,
    /`?body`?\s*(?:->|→)\s*`?shapes`?/i,
    "docs/c80-cli/README.md pack section must NOT retain stale `body -> shapes` priority order",
  );
});

test("contract [docs/cli-roadmap.md]: marks Session 4B (v0.3.0) Done and documents Session 4C (v0.4.0 Direct-to-Edit Confidence)", (t) => {
  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const content = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");

  // Session 4B (v0.3.0) must be Done (never In Progress)
  const row4b = content.split(/\r?\n/).find((line) => /^\|\s*\*\*4B\b/.test(line));
  assert.ok(row4b, "docs/cli-roadmap.md overview table must have a Session 4B row");
  assert.match(row4b, /\bv?0\.3\.0\b/, `Session 4B table row must reference v0.3.0: ${row4b}`);
  assert.match(row4b, /\bDone\b/i, `Session 4B table row must be marked Done: ${row4b}`);
  assert.doesNotMatch(row4b, /In\s+Progress/i, `Session 4B table row must not be In Progress: ${row4b}`);

  const sec4b = extractMarkdownSection(content, /^##\s+Session\s+4B\b/i, 2);
  assert.ok(sec4b, "docs/cli-roadmap.md must have a `## Session 4B` section");
  const sec4bHeading = sec4b.split(/\r?\n/)[0] || "";
  assert.match(sec4bHeading, /\bDONE\b/i, `Session 4B heading must be marked DONE: ${sec4bHeading}`);
  assert.doesNotMatch(
    sec4bHeading,
    /IN\s+PROGRESS/i,
    `Session 4B heading must not say IN PROGRESS: ${sec4bHeading}`,
  );

  // Session 4C (v0.4.0 Direct-to-Edit Confidence)
  const row4c = content.split(/\r?\n/).find((line) => /^\|\s*\*\*4C\b/.test(line));
  assert.ok(row4c, "docs/cli-roadmap.md overview table must have a Session 4C row");
  assert.match(row4c, /\bv?0\.4\.0\b/, `Session 4C table row must reference v0.4.0: ${row4c}`);

  const sec4c = extractMarkdownSection(content, /^##\s+Session\s+4C\b/i, 2);
  assert.ok(sec4c, "docs/cli-roadmap.md must have a `## Session 4C` section");
  const combined4c = `${row4c}\n${sec4c}`;

  const required4cRows = [
    { row: "v0.4.0 version", re: /\bv?0\.4\.0\b/ },
    { row: "Direct-to-Edit Confidence", re: /direct[- ]to[- ]edit/i },
    { row: "verbatim --usages", re: /\bverbatim\b[\s\S]{0,120}--usages|--usages[\s\S]{0,120}\bverbatim\b/i },
    { row: "--context flag", re: /--context\b/ },
    { row: "--raw flag", re: /--raw\b/ },
    { row: "--with-imports flag", re: /--with-imports\b/ },
    { row: "c80 refs command", re: /\bc80\s+refs\b/ },
  ];

  for (const item of required4cRows) {
    assert.match(
      combined4c,
      item.re,
      `docs/cli-roadmap.md Session 4C missing required v0.4.0 coverage [${item.row}] (pattern ${item.re})`,
    );
  }
});

// ===========================================================================
// 3. Standalone `@utilitydelta/c80@0.4.0` Tarball Packaging & Out-of-Repo Smoke
// ===========================================================================

test("tarball [@utilitydelta/c80@0.4.0]: exact 7 files, zero vscode imports, and out-of-repo TS + Python v0.4.0 smoke", async (t) => {
  assert.ok(fs.existsSync(STAGE_SCRIPT), `missing ${STAGE_SCRIPT}`);
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const expectedReadme = fs.readFileSync(CLI_README_PATH, "utf8");
  const expectedLicense = fs.readFileSync(LICENSE_PATH, "utf8");

  const stageDir = mkTempDir("c80-v87-stage-");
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
  const installDir = mkTempDir("c80-v87-pkg-");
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

  // 3a. Tarball filename (`utilitydelta-c80-0.4.0.tgz`) and v0.4.0 package.json metadata.
  await t.test("3a. tarball filename (0.4.0) and package.json v0.4.0 metadata", () => {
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
    assert.match(
      pkgJson.description,
      /\brefs?\b|\breferences?\b/i,
      `packaged package.json description must mention refs / references; got ${JSON.stringify(pkgJson.description)}`,
    );
    assert.doesNotMatch(
      pkgJson.description,
      /\bvscode\b/i,
      `packaged package.json description must not mention vscode`,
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
      `tarball entries must match exact 7-file contract`,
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
    const canaryFile = path.join(mkTempDir("c80-v87-canary-"), "bad.cjs");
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

  // 3c. Packaged CLI zero-daemon `--version` (`0.4.0`) and `skill --pointer` (2 lines with `c80 refs`).
  await t.test("3c. packaged c80 --version (0.4.0) and skill --pointer (exact 2 lines with c80 refs) spawn zero daemon", async () => {
    const rt = mkRuntimeDir("c80v87pkg0-");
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

    assert.deepStrictEqual(fs.readdirSync(rt), [], "packaged --version / skill --pointer must not spawn c80d");
  });

  // 3d. Packaged CLI out-of-repo smoke against an isolated TS + Python workspace outside REPO_ROOT.
  await t.test("3d. packaged c80 out-of-repo TS + Python smoke: body --with-imports --context 1 --raw, callers --usages --context 2, refs (TS + Python + --no-tests), stats, stop", async () => {
    const ws = mkTempDir("c80-v87-ws-");
    assert.ok(!isInsideCanonicalRoot(ws, REPO_ROOT), "smoke workspace must live outside REPO_ROOT");

    // TS workspace files with top-of-file imports, surrounding lines, deep indentation, and a test file.
    fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
    fs.symlinkSync(
      path.join(REPO_ROOT, "node_modules", "typescript"),
      path.join(ws, "node_modules", "typescript"),
    );
    writeFile(
      path.join(ws, "tsconfig.json"),
      JSON.stringify(
        { compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" }, include: ["src"] },
        null,
        2,
      ) + "\n",
    );
    writeFile(
      path.join(ws, "src", "types.ts"),
      [
        "export interface Config {",
        "  readonly maxRetries: number;",
        "  readonly label: string;",
        "}",
        "",
        "export function formatLabel(cfg: Config): string {",
        "  return `${cfg.label}:${cfg.maxRetries}`;",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(ws, "src", "worker.ts"),
      [
        'import { formatLabel, type Config } from "./types";',
        "",
        "export function normalizeCount(n: number): number {",
        "  return n < 0 ? 0 : n;",
        "}",
        "",
        "export function computeScore(cfg: Config, bonus: number): number {",
        "  const base = normalizeCount(cfg.maxRetries);",
        "  const tag = formatLabel(cfg);",
        "  return base + bonus + tag.length;",
        "}",
        "",
        "export function runDeep(cfg: Config, items: number[]): number {",
        "  let total = 0;",
        "  if (items.length > 0) {",
        "    for (const item of items) {",
        "      if (item > 0) {",
        "        const score = computeScore(cfg, item);",
        "        total += score + cfg.maxRetries;",
        "      }",
        "    }",
        "  }",
        "  return total;",
        "}",
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(ws, "src", "worker.test.ts"),
      [
        'import { type Config } from "./types";',
        'import { runDeep } from "./worker";',
        "",
        "export function testRetryField(): number {",
        '  const cfg: Config = { maxRetries: 3, label: "ok" };',
        "  return runDeep(cfg, [cfg.maxRetries]);",
        "}",
        "",
      ].join("\n"),
    );

    // Python workspace files with class attribute, deep 16-space indentation, and pytest-named test file.
    writeFile(
      path.join(ws, "pyrightconfig.json"),
      JSON.stringify({ include: ["models.py", "runner.py", "test_runner.py"] }, null, 2) + "\n",
    );
    writeFile(
      path.join(ws, "models.py"),
      [
        "class EngineConfig:",
        "    batch_limit: int = 64",
        '    name: str = "default"',
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(ws, "runner.py"),
      [
        "from models import EngineConfig",
        "",
        "",
        "def compute_batches(cfg: EngineConfig, items: list[int]) -> int:",
        "    total = 0",
        "    if items:",
        "        for item in items:",
        "            if item > 0:",
        "                total += min(item, cfg.batch_limit)",
        "    return total",
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(ws, "test_runner.py"),
      [
        "from models import EngineConfig",
        "from runner import compute_batches",
        "",
        "",
        "def test_batch_limit() -> None:",
        "    cfg = EngineConfig()",
        "    assert compute_batches(cfg, [cfg.batch_limit]) == cfg.batch_limit",
        "",
      ].join("\n"),
    );

    const workerAbs = fs.realpathSync(path.join(ws, "src", "worker.ts"));
    const typesAbs = fs.realpathSync(path.join(ws, "src", "types.ts"));
    const modelsAbs = fs.realpathSync(path.join(ws, "models.py"));

    await withRepoDaemon(
      ws,
      async (run) => {
        // 1. `body --with-imports --context 1 --raw` (JSON + text)
        const bodyJson = await runC80(
          ["body", "src/worker.ts::computeScore", "--with-imports", "--context", "1", "--raw", "--wait-ready", "45000", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, timeoutMs: 90000 },
        );
        snapshotDaemonTree(run);
        assert.strictEqual(bodyJson.status, 0, `${bodyJson.stdout}\n${bodyJson.stderr}`);
        assertValidEnvelope(bodyJson, "packaged body --with-imports --context 1 --raw --json", "body");
        assert.strictEqual(bodyJson.json.ok, true);
        const br = bodyJson.json.result;

        assert.ok(br.imports && typeof br.imports === "object", `expected imports slice; got ${JSON.stringify(br)}`);
        assert.strictEqual(br.imports.startLine, 1);
        assert.strictEqual(br.imports.endLine, 1);
        assert.strictEqual(
          br.imports.text,
          sliceDiskLines(workerAbs, br.imports.startLine, br.imports.endLine, "worker.ts imports"),
          "body imports.text must match disk verbatim",
        );

        assert.strictEqual(br.symbolStartLine, 7, `expected symbolStartLine=7, got ${br.symbolStartLine}`);
        assert.strictEqual(br.symbolEndLine, 11, `expected symbolEndLine=11, got ${br.symbolEndLine}`);
        assert.strictEqual(br.startLine, 6, `expected padded startLine=6, got ${br.startLine}`);
        assert.strictEqual(br.endLine, 12, `expected padded endLine=12, got ${br.endLine}`);
        assert.strictEqual(
          br.body,
          sliceDiskLines(workerAbs, br.startLine, br.endLine, "worker.ts padded body"),
          "padded body must match disk lines startLine..endLine byte-for-byte",
        );

        const bodyRawText = await runC80(
          ["body", "src/worker.ts::computeScore", "--with-imports", "--context", "1", "--raw"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, timeoutMs: 60000 },
        );
        assert.strictEqual(bodyRawText.status, 0, `${bodyRawText.stdout}\n${bodyRawText.stderr}`);
        assert.strictEqual(bodyRawText.stderr, "");
        assert.doesNotMatch(
          bodyRawText.stdout,
          /^\s*\d+\s*\|/m,
          `body --raw text output must have ZERO line-number prefixes; got:\n${bodyRawText.stdout}`,
        );
        assert.ok(
          bodyRawText.stdout.includes(`--- imports (src/worker.ts:${br.imports.startLine}-${br.imports.endLine}) ---\n${br.imports.text}`),
          `body --raw --with-imports text must emit verbatim imports section; got:\n${bodyRawText.stdout}`,
        );
        assert.ok(
          bodyRawText.stdout.includes(br.body),
          `body --raw text must include verbatim padded body with disk indentation; got:\n${bodyRawText.stdout}`,
        );

        // 2. `callers --usages --context 2 --json` (exact verbatim disk indentation preserved!)
        const callersJson = await runC80(
          ["callers", "src/worker.ts::computeScore", "--usages", "--context", "2", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, timeoutMs: 60000 },
        );
        assert.strictEqual(callersJson.status, 0, `${callersJson.stdout}\n${callersJson.stderr}`);
        assertValidEnvelope(callersJson, "packaged callers --usages --context 2", "callers");
        assert.strictEqual(callersJson.json.ok, true);
        const cr = callersJson.json.result;
        assert.ok(Array.isArray(cr.usages) && cr.usages.length >= 1, `expected >= 1 usage window; got ${JSON.stringify(cr)}`);
        for (let i = 0; i < cr.usages.length; i += 1) {
          assertVerbatimWindowMatchesDisk(cr.usages[i], ws, `TS callers usages[${i}]`);
        }
        assert.ok(
          cr.usages.some((u) => u.text.includes("        const score = computeScore(cfg, item);")),
          `callers --usages must preserve exact 8-space nested indentation (never dedented); got ${JSON.stringify(cr.usages)}`,
        );

        // 3. `refs` on TS interface property (`Config::maxRetries`), default + text + `--no-tests`
        const tsRefsText = await runC80(["refs", "src/types.ts::Config::maxRetries"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          timeoutMs: 60000,
        });
        assert.strictEqual(tsRefsText.status, 0, `${tsRefsText.stdout}\n${tsRefsText.stderr}`);
        const tsRefsBytes = Buffer.byteLength(tsRefsText.stdout, "utf8");
        assert.ok(
          tsRefsBytes < SHELL_CAP_BYTES,
          `TS refs default text output must be < ${SHELL_CAP_BYTES}B, got ${tsRefsBytes}B`,
        );

        const tsRefsJson = await runC80(["refs", "src/types.ts::Config::maxRetries", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          timeoutMs: 60000,
        });
        assert.strictEqual(tsRefsJson.status, 0, `${tsRefsJson.stdout}\n${tsRefsJson.stderr}`);
        assertValidEnvelope(tsRefsJson, "packaged TS refs Config::maxRetries", "refs");
        assert.strictEqual(tsRefsJson.json.ok, true);
        const tr = tsRefsJson.json.result;
        assert.strictEqual(tr.languageId, "typescript");
        assert.strictEqual(canonPath(tr.file, ws), typesAbs);
        assert.ok(tr.totalWorkspaceRefs >= 3, `expected >= 3 workspace refs for Config::maxRetries, got ${JSON.stringify(tr)}`);
        assert.ok(tr.windows.length >= 1);
        for (let i = 0; i < tr.windows.length; i += 1) {
          assertVerbatimWindowMatchesDisk(tr.windows[i], ws, `TS refs windows[${i}]`);
        }
        assert.ok(
          tr.windows.some((w) => w.text.includes("        total += score + cfg.maxRetries;")),
          `TS refs must preserve exact 8-space disk indentation; got ${JSON.stringify(tr.windows)}`,
        );
        assert.ok(tr.refs.some((r) => r.isTest === false), "TS refs must include production refs");
        assert.ok(tr.refs.some((r) => r.isTest === true), "TS refs must include test refs from worker.test.ts");

        const tsRefsNoTests = await runC80(
          ["refs", "src/types.ts::Config::maxRetries", "--no-tests", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, timeoutMs: 60000 },
        );
        assert.strictEqual(tsRefsNoTests.status, 0, `${tsRefsNoTests.stdout}\n${tsRefsNoTests.stderr}`);
        assertValidEnvelope(tsRefsNoTests, "packaged TS refs --no-tests", "refs");
        assert.strictEqual(tsRefsNoTests.json.ok, true);
        const trNt = tsRefsNoTests.json.result;
        assert.ok(trNt.filteredTestCount >= 1, `TS refs --no-tests must report filteredTestCount >= 1; got ${JSON.stringify(trNt)}`);
        assert.ok(trNt.refs.length >= 2 && trNt.refs.every((r) => r.isTest === false));
        for (let i = 0; i < trNt.windows.length; i += 1) {
          assertVerbatimWindowMatchesDisk(trNt.windows[i], ws, `TS refs --no-tests windows[${i}]`);
        }

        // 4. `refs` on Python class attribute (`EngineConfig::batch_limit`), default + text + `--no-tests`
        const pyRefsText = await runC80(
          ["refs", "models.py::EngineConfig::batch_limit", "--wait-ready", "45000"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, timeoutMs: 90000 },
        );
        snapshotDaemonTree(run);
        assert.strictEqual(pyRefsText.status, 0, `${pyRefsText.stdout}\n${pyRefsText.stderr}`);
        const pyRefsBytes = Buffer.byteLength(pyRefsText.stdout, "utf8");
        assert.ok(
          pyRefsBytes < SHELL_CAP_BYTES,
          `Python refs default text output must be < ${SHELL_CAP_BYTES}B, got ${pyRefsBytes}B`,
        );

        const pyRefsJson = await runC80(["refs", "models.py::EngineConfig::batch_limit", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          timeoutMs: 60000,
        });
        assert.strictEqual(pyRefsJson.status, 0, `${pyRefsJson.stdout}\n${pyRefsJson.stderr}`);
        assertValidEnvelope(pyRefsJson, "packaged Python refs EngineConfig::batch_limit", "refs");
        assert.strictEqual(pyRefsJson.json.ok, true);
        const pr = pyRefsJson.json.result;
        assert.strictEqual(pr.languageId, "python");
        assert.strictEqual(canonPath(pr.file, ws), modelsAbs);
        assert.ok(pr.totalWorkspaceRefs >= 2, `expected >= 2 Python refs, got ${JSON.stringify(pr)}`);
        assert.ok(pr.windows.length >= 1);
        for (let i = 0; i < pr.windows.length; i += 1) {
          assertVerbatimWindowMatchesDisk(pr.windows[i], ws, `Python refs windows[${i}]`);
        }
        assert.ok(
          pr.windows.some((w) => w.text.includes("                total += min(item, cfg.batch_limit)")),
          `Python refs must preserve exact 16-space disk indentation; got ${JSON.stringify(pr.windows)}`,
        );
        assert.ok(pr.refs.some((r) => r.isTest === false), "Python refs must include production refs");
        assert.ok(pr.refs.some((r) => r.isTest === true), "Python refs must include test refs from test_runner.py");

        const pyRefsNoTests = await runC80(
          ["refs", "models.py::EngineConfig::batch_limit", "--no-tests", "--json"],
          { binPath: packagedBin, cwd: ws, runtimeDir: run.runtimeDir, timeoutMs: 60000 },
        );
        assert.strictEqual(pyRefsNoTests.status, 0, `${pyRefsNoTests.stdout}\n${pyRefsNoTests.stderr}`);
        assertValidEnvelope(pyRefsNoTests, "packaged Python refs --no-tests", "refs");
        assert.strictEqual(pyRefsNoTests.json.ok, true);
        const prNt = pyRefsNoTests.json.result;
        assert.ok(prNt.filteredTestCount >= 1, `Python refs --no-tests must report filteredTestCount >= 1; got ${JSON.stringify(prNt)}`);
        assert.ok(prNt.refs.length >= 1 && prNt.refs.every((r) => r.isTest === false));
        for (let i = 0; i < prNt.windows.length; i += 1) {
          assertVerbatimWindowMatchesDisk(prNt.windows[i], ws, `Python refs --no-tests windows[${i}]`);
        }

        // 5. `stats --json` confirms `refs`, `body`, and `callers` were all recorded in memory
        const statsRes = await runC80(["stats", "--json"], {
          binPath: packagedBin,
          cwd: ws,
          runtimeDir: run.runtimeDir,
          timeoutMs: 30000,
        });
        assert.strictEqual(statsRes.status, 0, `${statsRes.stdout}\n${statsRes.stderr}`);
        assertValidEnvelope(statsRes, "packaged stats --json", "stats");
        assert.strictEqual(statsRes.json.ok, true);
        const sr = statsRes.json.result;
        assert.strictEqual(sr.running, true, "stats must report running: true while daemon is warm");
        assert.ok(
          sr.byCommand.refs && sr.byCommand.refs.calls >= 6 && sr.byCommand.refs.okCalls >= 6,
          `stats must record all refs calls cleanly; got ${JSON.stringify(sr.byCommand)}`,
        );
        assert.ok(
          sr.byCommand.body && sr.byCommand.body.calls >= 2 && sr.byCommand.body.okCalls >= 2,
          `stats must record body calls cleanly; got ${JSON.stringify(sr.byCommand)}`,
        );
        assert.ok(
          sr.byCommand.callers && sr.byCommand.callers.calls >= 1 && sr.byCommand.callers.okCalls >= 1,
          `stats must record callers calls cleanly; got ${JSON.stringify(sr.byCommand)}`,
        );
        assert.strictEqual(sr.byCommand.stats, undefined, "stats must never record itself");
        assert.ok(sr.byLanguage.typescript?.calls >= 1, "stats must record typescript calls");
        assert.ok(sr.byLanguage.python?.calls >= 1, "stats must record python calls");
        assertRuntimeDirHasOnlySocketFiles(run.runtimeDir, "packaged smoke runtimeDir");

        // 6. Clean stop & zero orphans
        await assertCleanStopAndZeroOrphans(run, "packaged-ts-py-smoke");
      },
      { binPath: packagedBin, envPath: process.env.PATH || "" },
    );
  });
});

// ===========================================================================
// 4. Live Read-Only Smoke on `celeriant-db-v8-lead`
// ===========================================================================

function probeCeleriantAccess() {
  const candidate =
    process.env.C80_CELERIANT_ROOT || "/home/utilitydelta/work/celeriant/celeriant-db-v8-lead";
  const sequencerRel = "celeriant_core/src/shard/sequencer.rs";
  try {
    fs.accessSync(candidate, fs.constants.R_OK);
    const canon = fs.realpathSync(candidate);
    const seqAbs = path.join(canon, sequencerRel);
    fs.accessSync(seqAbs, fs.constants.R_OK);
    if (!fs.statSync(seqAbs).isFile()) {
      return { ok: false, reason: `not a file: ${seqAbs}` };
    }
    return { ok: true, root: canon, sequencerRel, sequencerAbs: fs.realpathSync(seqAbs) };
  } catch (err) {
    return {
      ok: false,
      reason: `celeriant-db-v8-lead inaccessible at ${candidate} (${err?.code || err?.message || "unknown"})`,
    };
  }
}

/** Strip line comments and simple string literals from a single Rust line for
 *  brace-depth counting without mutating the source file. */
function stripRustLineForBraces(line) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inStr) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === '"') {
      inStr = true;
      continue;
    }
    out += ch;
  }
  return out;
}

function countBraceDelta(cleanedLine) {
  let delta = 0;
  for (const ch of cleanedLine) {
    if (ch === "{") delta += 1;
    else if (ch === "}") delta -= 1;
  }
  return delta;
}

function discoverShardCoreTargets(sequencerAbs) {
  const text = fs.readFileSync(sequencerAbs, "utf8");
  const lines = readNormalizedDiskLines(sequencerAbs);

  // 1. Parse fields of `struct ShardCore { ... }`
  const fields = [];
  let inStruct = false;
  let structDepth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const clean = stripRustLineForBraces(line);
    if (!inStruct) {
      if (/^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+ShardCore\b/.test(clean)) {
        inStruct = true;
        structDepth = countBraceDelta(clean);
      }
      continue;
    }
    if (structDepth === 1) {
      const m = clean.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:r#)?([A-Za-z_][A-Za-z0-9_]*)\s*:/);
      if (m) fields.push(m[1]);
    }
    structDepth += countBraceDelta(clean);
    if (structDepth <= 0) {
      break;
    }
  }

  // 2. Parse methods inside inherent `impl ... ShardCore { ... }` (excluding trait impls & cfg(test) mods)
  const methodCounts = new Map();
  const methodOrder = [];
  let inCfgTest = false;
  let cfgTestPending = false;
  let cfgTestDepth = 0;
  let inImpl = false;
  let implDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const clean = stripRustLineForBraces(line);
    const delta = countBraceDelta(clean);

    if (inCfgTest) {
      cfgTestDepth += delta;
      if (cfgTestDepth <= 0) {
        inCfgTest = false;
        cfgTestDepth = 0;
      }
      continue;
    }
    if (/^\s*#\[cfg\(test\)\]/.test(clean)) {
      cfgTestPending = true;
      continue;
    }
    if (cfgTestPending) {
      if (clean.includes("{")) {
        inCfgTest = true;
        cfgTestDepth = delta;
        cfgTestPending = false;
        continue;
      }
      if (clean.trim().length > 0 && !/^\s*#\[/.test(clean)) {
        cfgTestPending = false;
      }
    }

    if (!inImpl) {
      if (/^\s*impl(?:<[^>]*>)?\s+ShardCore(?:<[^>]*>)?\b/.test(clean) && !/\bfor\s+ShardCore\b/.test(clean)) {
        inImpl = true;
        implDepth = delta;
      }
      continue;
    }
    if (implDepth === 1) {
      const m = clean.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/);
      if (m) {
        const name = m[1];
        if (!methodCounts.has(name)) methodOrder.push(name);
        methodCounts.set(name, (methodCounts.get(name) || 0) + 1);
      }
    }
    implDepth += delta;
    if (implDepth <= 0) {
      inImpl = false;
      implDepth = 0;
    }
  }

  const countFieldUses = (name) => (text.match(new RegExp(`\\.${name}\\b`, "g")) || []).length;
  const countMethodCalls = (name) =>
    (text.match(new RegExp(`(?:\\.|ShardCore::)${name}\\s*\\(`, "g")) || []).length;

  const preferredFields = ["seal_lane", "tail_cache", "seal_spare"];
  const fieldSet = new Set(fields);
  const chosenField =
    preferredFields.find((f) => fieldSet.has(f) && countFieldUses(f) >= 1) ||
    preferredFields.find((f) => fieldSet.has(f)) ||
    fields.find((f) => countFieldUses(f) >= 1) ||
    fields[0] ||
    null;

  const singleArmMethods = methodOrder.filter((m) => methodCounts.get(m) === 1);
  const preferredMethods = ["snapshot", "seal_lane", "submit", "append"];
  const singleSet = new Set(singleArmMethods);
  let chosenMethod =
    preferredMethods.find((m) => singleSet.has(m) && countMethodCalls(m) >= 1) ||
    singleArmMethods
      .map((m) => ({ name: m, calls: countMethodCalls(m) }))
      .sort((a, b) => b.calls - a.calls)[0]?.name ||
    methodOrder[0] ||
    null;

  return { chosenField, chosenMethod, fieldCount: fields.length, methodCount: methodOrder.length };
}

test("live read-only smoke [celeriant-db-v8-lead / Rust]: ShardCore field refs (< 10KB, verbatim), method callers --usages --context 2, and body --with-imports --context 2", async (t) => {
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

  const { root: celeriantRoot, sequencerRel, sequencerAbs } = probe;
  const discovered = discoverShardCoreTargets(sequencerAbs);
  assert.ok(
    discovered.chosenField,
    `could not locate any field inside struct ShardCore in ${sequencerAbs} (parsed ${discovered.fieldCount})`,
  );
  assert.ok(
    discovered.chosenMethod,
    `could not locate any method inside impl ShardCore in ${sequencerAbs} (parsed ${discovered.methodCount})`,
  );

  // Snapshot git status before running so we prove strict read-only execution.
  const hasGit = fs.existsSync(path.join(celeriantRoot, ".git"));
  const gitBefore = hasGit
    ? spawnSync("git", ["status", "--porcelain"], { cwd: celeriantRoot, encoding: "utf8" }).stdout
    : null;

  // Keep any cargo/rust-analyzer build artifacts strictly outside celeriant-db-v8-lead.
  const targetDir = mkTempDir("c80-v87-cel-target-");
  const cargoEnv = { CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: targetDir };

  await withRepoDaemon(
    celeriantRoot,
    async (run) => {
      // 1. `c80 refs celeriant_core/src/shard/sequencer.rs::ShardCore::<field>` (JSON + text)
      await t.test(`1. refs ShardCore::${discovered.chosenField} returns >= 1 verbatim workspace refs and < 10,240B text`, async () => {
        const fieldTarget = `${sequencerRel}::ShardCore::${discovered.chosenField}`;
        const jsonRes = await runC80(
          ["refs", fieldTarget, "--wait-ready", "90000", "--json"],
          { cwd: celeriantRoot, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 180000 },
        );
        snapshotDaemonTree(run);
        assert.strictEqual(jsonRes.status, 0, `${jsonRes.stdout}\n${jsonRes.stderr}`);
        assertValidEnvelope(jsonRes, `celeriant refs ${fieldTarget}`, "refs");
        assert.strictEqual(jsonRes.json.ok, true);
        const rr = jsonRes.json.result;
        assert.strictEqual(rr.languageId, "rust");
        assert.ok(
          rr.totalWorkspaceRefs >= 1 && rr.shownRefs >= 1,
          `expected >= 1 workspace ref for ${fieldTarget}; got ${JSON.stringify(rr)}`,
        );
        assert.ok(Array.isArray(rr.windows) && rr.windows.length >= 1, "expected >= 1 verbatim window");
        for (let i = 0; i < rr.windows.length; i += 1) {
          assertVerbatimWindowMatchesDisk(rr.windows[i], celeriantRoot, `celeriant refs windows[${i}]`);
        }

        const textRes = await runC80(["refs", fieldTarget], {
          cwd: celeriantRoot,
          runtimeDir: run.runtimeDir,
          envExtra: cargoEnv,
          timeoutMs: 120000,
        });
        assert.strictEqual(textRes.status, 0, `${textRes.stdout}\n${textRes.stderr}`);
        const byteLen = Buffer.byteLength(textRes.stdout, "utf8");
        assert.ok(
          byteLen < SHELL_CAP_BYTES,
          `celeriant refs text output must be < ${SHELL_CAP_BYTES}B, got ${byteLen}B`,
        );
      });

      // 2. `c80 callers celeriant_core/src/shard/sequencer.rs::ShardCore::<method> --usages --context 2 --json`
      await t.test(`2. callers ShardCore::${discovered.chosenMethod} --usages --context 2 emits verbatim disk windows`, async () => {
        const methodTarget = `${sequencerRel}::ShardCore::${discovered.chosenMethod}`;
        const callersRes = await runC80(
          ["callers", methodTarget, "--usages", "--context", "2", "--json"],
          { cwd: celeriantRoot, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 120000 },
        );
        assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
        assertValidEnvelope(callersRes, `celeriant callers ${methodTarget} --usages --context 2`, "callers");
        assert.strictEqual(callersRes.json.ok, true);
        const cr = callersRes.json.result;
        assert.ok(Array.isArray(cr.usages), `expected usages array; got ${JSON.stringify(cr)}`);
        if (cr.blastCount >= 1) {
          assert.ok(cr.usages.length >= 1, `blastCount=${cr.blastCount} must yield >= 1 usage window`);
        }
        for (let i = 0; i < cr.usages.length; i += 1) {
          assertVerbatimWindowMatchesDisk(cr.usages[i], celeriantRoot, `celeriant callers usages[${i}]`);
        }
      });

      // 3. `c80 body celeriant_core/src/shard/sequencer.rs::ShardCore::<method> --with-imports --context 2 --json`
      await t.test(`3. body ShardCore::${discovered.chosenMethod} --with-imports --context 2 emits verbatim imports & padded body`, async () => {
        const methodTarget = `${sequencerRel}::ShardCore::${discovered.chosenMethod}`;
        const bodyRes = await runC80(
          ["body", methodTarget, "--with-imports", "--context", "2", "--json"],
          { cwd: celeriantRoot, runtimeDir: run.runtimeDir, envExtra: cargoEnv, timeoutMs: 120000 },
        );
        assert.strictEqual(bodyRes.status, 0, `${bodyRes.stdout}\n${bodyRes.stderr}`);
        assertValidEnvelope(bodyRes, `celeriant body ${methodTarget} --with-imports --context 2`, "body");
        assert.strictEqual(bodyRes.json.ok, true);
        const br = bodyRes.json.result;

        assert.ok(
          br.imports && typeof br.imports === "object",
          `sequencer.rs body --with-imports must populate imports; got ${JSON.stringify(br)}`,
        );
        assert.strictEqual(
          br.imports.text,
          sliceDiskLines(sequencerAbs, br.imports.startLine, br.imports.endLine, "sequencer.rs imports"),
          "celeriant imports.text must match disk lines imports.startLine..imports.endLine byte-for-byte",
        );

        assert.strictEqual(
          br.body,
          sliceDiskLines(sequencerAbs, br.startLine, br.endLine, "sequencer.rs body"),
          "celeriant padded body must match disk lines startLine..endLine byte-for-byte",
        );
        assert.ok(
          Number.isInteger(br.symbolStartLine) && Number.isInteger(br.symbolEndLine),
          `expected integer symbolStartLine/symbolEndLine when --context 2; got ${JSON.stringify({ symbolStartLine: br.symbolStartLine, symbolEndLine: br.symbolEndLine })}`,
        );
        assert.ok(
          br.startLine <= br.symbolStartLine &&
            br.symbolStartLine <= br.symbolEndLine &&
            br.symbolEndLine <= br.endLine,
          `symbolStartLine..symbolEndLine (${br.symbolStartLine}..${br.symbolEndLine}) must lie inside startLine..endLine (${br.startLine}..${br.endLine})`,
        );
        assert.ok(
          br.startLine < br.symbolStartLine || br.endLine > br.symbolEndLine,
          `--context 2 must expand startLine..endLine beyond symbolStartLine..symbolEndLine`,
        );
      });

      // 4. Clean stop & zero orphans
      await t.test("4. c80 stop leaves zero live c80d/rust-analyzer PIDs", async () => {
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
