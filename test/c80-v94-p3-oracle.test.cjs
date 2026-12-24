"use strict";

// Blind Oracle contract tests for session-v94 Phase 3 (`c80` CLI v0.7.2 —
// Version Pins, CLI Help/USAGE, Skill & Docs Parity, Roadmap Update,
// Standalone Tarball Packaging, and Out-of-Repo TypeScript + Rust Tarball Smoke).
//
// Strictly black-box. Drives `node dist/c80.cjs`, `node scripts/stage-cli-pkg.mjs`,
// `assertZeroVscodeCodeRefs`, and the unpacked standalone `@utilitydelta/c80@0.7.2`
// tarball solely via their public CLI, JSON wire envelope, and packaging contracts.
// Reads version, docs, skills, roadmap, and unpacked package assets on disk solely
// to assert byte-for-byte parity and documented contract invariants.
//
// Run:
//   C80_AGENT_ID=v94-p3-l1-oracle SKIP_LIVE=1 node --test test/c80-v94-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const EXPECTED_VERSION = "0.10.0";
const EXPECTED_PKG_NAME = "@utilitydelta/c80";
const EXPECTED_TARBALL_NAME = `utilitydelta-c80-${EXPECTED_VERSION}.tgz`;
const EXPECTED_TARBALL_ENTRIES = [
  "package/LICENSE",
  "package/README.md",
  "package/SKILL.md",
  "package/dist/c80.cjs",
  "package/dist/c80d.cjs",
  "package/dist/tsWorker.cjs",
  "package/package.json",
];

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const DIST_PKG_DIR = path.join(REPO_ROOT, "dist", "c80-pkg");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const ROOT_PKG_JSON_PATH = path.join(REPO_ROOT, "package.json");
const VERSION_TS_PATH = path.join(REPO_ROOT, "src", "cli", "version.ts");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");
const CLAUDE_SKILL_PATH = path.join(REPO_ROOT, ".claude", "skills", "c80", "SKILL.md");
const AGENTS_SKILL_PATH = path.join(REPO_ROOT, ".agents", "skills", "c80", "SKILL.md");
const AGENTS_MD_PATH = path.join(REPO_ROOT, "AGENTS.md");
const CLI_README_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "README.md");
const CLI_ROADMAP_PATH = path.join(REPO_ROOT, "docs", "cli-roadmap.md");
const LICENSE_PATH = path.join(REPO_ROOT, "LICENSE");

const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;
const DEFAULT_AGENT_ID = process.env.C80_AGENT_ID || "v94-p3-l1-oracle";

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
      // continue searching PATH
    }
  }
  return false;
}

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated temp/runtime dirs & guaranteed zero-orphan reap
// ---------------------------------------------------------------------------

const activeRuns = new Map();
const trackedPids = new Set();
const tempDirs = [];
const runtimeDirs = new Set();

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

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80v94p3-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  runtimeDirs.add(dir);
  assert.ok(
    path.join(dir, "0".repeat(32) + ".sock").length < 100,
    `socket path under ${dir} must stay < 100 bytes for Unix domain socket compatibility`,
  );
  return dir;
}

function writeFile(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function isInsideDir(candidatePath, parentDir) {
  const rel = path.relative(canon(parentDir), canon(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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

function findOrphanProcessesForDir(markerDir) {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-axo", "pid=,stat=,command="], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (res.status !== 0) return [];
  const orphans = [];
  for (const raw of (res.stdout || "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const stat = match[2];
    const cmd = match[3];
    if (pid === process.pid || stat.startsWith("Z") || stat.startsWith("X")) continue;
    if (cmd.includes(markerDir)) {
      orphans.push({ pid, stat, cmd });
    }
  }
  return orphans;
}

function cliEnv(runtimeDir, extraEnv = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
  };
  for (const key of ACTOR_ENV_VARS) {
    delete env[key];
  }
  env.C80_AGENT_ID = DEFAULT_AGENT_ID;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  return env;
}

function runCli(args, { binPath = C80_BIN, cwd = REPO_ROOT, runtimeDir, env = {}, timeoutMs = 60_000 } = {}) {
  assert.ok(runtimeDir, "runCli requires an isolated runtimeDir");
  const rootIdx = args.indexOf("--root");
  if (rootIdx >= 0 && args[rootIdx + 1]) {
    const rootDir = path.resolve(cwd, args[rootIdx + 1]);
    if (fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory()) {
      activeRuns.set(`${binPath}\0${runtimeDir}\0${rootDir}`, { binPath, runtimeDir, rootDir });
    }
  }
  const res = spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    env: cliEnv(runtimeDir, env),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`CLI spawn failed (${binPath} ${args.join(" ")}): ${res.error.message}`);
  }
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

function parseJsonEnvelope(res, label) {
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (err) {
    assert.fail(
      `${label}: expected valid JSON stdout (exit=${res.status}), got error: ${err.message}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }
  assert.equal(typeof parsed, "object", `${label}: JSON envelope must be an object`);
  assert.notEqual(parsed, null, `${label}: JSON envelope must be non-null`);
  assert.equal(typeof parsed.ok, "boolean", `${label}: envelope.ok must be boolean`);
  assert.equal(typeof parsed.command, "string", `${label}: envelope.command must be string`);
  assert.equal(typeof parsed.meta, "object", `${label}: envelope.meta must be object`);
  assert.ok(Array.isArray(parsed.meta.warnings), `${label}: envelope.meta.warnings must be an array`);
  return parsed;
}

function extractBatchVerifyPayload(env, label) {
  const payload =
    env?.result?.batch === true
      ? env.result
      : env?.error?.details?.batch === true
        ? env.error.details
        : null;
  assert.ok(
    payload && payload.batch === true && Array.isArray(payload.results),
    `${label}: expected BatchVerifyResult ({ batch: true, results: [...] }), got ${JSON.stringify(env)}`,
  );
  return payload;
}

function assertZeroDaemonSpawn({ binPath = C80_BIN, runtimeDir, rootDir, cwd = REPO_ROOT, label }) {
  const entriesBefore = fs.readdirSync(runtimeDir);
  assert.deepEqual(
    entriesBefore,
    [],
    `${label}: expected zero files in isolated runtime dir ${runtimeDir}, found ${JSON.stringify(entriesBefore)}`,
  );
  const statusRes = runCli(["status", "--root", rootDir, "--json"], {
    binPath,
    cwd,
    runtimeDir,
  });
  assert.equal(
    statusRes.status,
    0,
    `${label}: cold status must exit 0 (stderr=${statusRes.stderr})`,
  );
  const env = parseJsonEnvelope(statusRes, `${label} cold status`);
  assert.equal(env.ok, true, `${label}: cold status ok must be true`);
  assert.equal(env.command, "status", `${label}: cold status command must be "status"`);
  assert.equal(env.result.running, false, `${label}: cold status must report running: false`);
  assert.equal(env.result.pid, undefined, `${label}: cold status must omit pid`);
  assert.equal(env.result.version, undefined, `${label}: cold status must omit version`);
  assert.equal(typeof env.result.socketPath, "string", `${label}: cold status must report socketPath`);
  const entriesAfter = fs.readdirSync(runtimeDir);
  assert.deepEqual(
    entriesAfter,
    [],
    `${label}: cold status itself must remain strictly non-spawning (found ${JSON.stringify(entriesAfter)})`,
  );
}

async function stopAndAssertClean({ binPath = C80_BIN, runtimeDir, rootDir, cwd = REPO_ROOT, pid, label }) {
  const stopRes = runCli(["stop", "--root", rootDir, "--json"], {
    binPath,
    cwd,
    runtimeDir,
    timeoutMs: 30_000,
  });
  assert.equal(
    stopRes.status,
    0,
    `${label}: c80 stop must exit 0 (stdout=${stopRes.stdout}, stderr=${stopRes.stderr})`,
  );
  const stopEnv = parseJsonEnvelope(stopRes, `${label} stop`);
  assert.equal(stopEnv.ok, true, `${label}: stop ok must be true`);
  assert.equal(stopEnv.command, "stop", `${label}: stop command must be "stop"`);

  const statusRes = runCli(["status", "--root", rootDir, "--json"], {
    binPath,
    cwd,
    runtimeDir,
    timeoutMs: 15_000,
  });
  assert.equal(statusRes.status, 0, `${label}: post-stop status must exit 0`);
  const statusEnv = parseJsonEnvelope(statusRes, `${label} post-stop status`);
  assert.equal(statusEnv.ok, true, `${label}: post-stop status ok must be true`);
  assert.equal(statusEnv.command, "status", `${label}: post-stop status command must be "status"`);
  assert.equal(statusEnv.result.running, false, `${label}: post-stop status must report running: false`);

  if (Number.isInteger(pid) && pid > 1) {
    const deadline = Date.now() + 5_000;
    while (isPidAlive(pid) && Date.now() < deadline) {
      await sleep(100);
    }
    assert.equal(isPidAlive(pid), false, `${label}: daemon pid ${pid} must exit cleanly after c80 stop`);
  }

  const orphans = findOrphanProcessesForDir(runtimeDir);
  assert.deepEqual(
    orphans,
    [],
    `${label}: expected zero orphan processes for ${runtimeDir}, found ${JSON.stringify(orphans)}`,
  );
  activeRuns.delete(`${binPath}\0${runtimeDir}\0${path.resolve(cwd, rootDir)}`);
}

// ---------------------------------------------------------------------------
// Markdown section / pointer extraction helpers (black-box doc checks)
// ---------------------------------------------------------------------------

function extractMarkdownSection(markdown, headingRe, level) {
  const lines = markdown.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => headingRe.test(line));
  if (startIdx < 0) return null;
  const endRe = new RegExp(`^#{1,${level}}\\s+`);
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (endRe.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join("\n");
}

function extractFencedPointerBlock(markdown, sectionHeadingRe, headingLevel, label) {
  const section = extractMarkdownSection(markdown, sectionHeadingRe, headingLevel);
  assert.ok(section, `${label}: could not find section matching ${sectionHeadingRe}`);
  const match = section.match(/```markdown\r?\n([\s\S]*?)\r?\n```/);
  assert.ok(match, `${label}: could not find fenced \`\`\`markdown pointer block in section`);
  return match[1].trim();
}

function extractAgentsMdPointerBlock(agentsMd) {
  const section = extractMarkdownSection(agentsMd, /^##\s+Code Navigation\s+\(`c80`\)/, 3);
  assert.ok(section, "AGENTS.md: could not find `## Code Navigation (`c80`)` section");
  const bullets = section
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return bullets.join("\n");
}

// ---------------------------------------------------------------------------
// Out-of-repo fixture builders (strictly under os.tmpdir(), outside REPO_ROOT)
// ---------------------------------------------------------------------------

function createTsSmokeWorkspace(prefix = "c80v94ts-") {
  const ws = mkTempDir(prefix);
  assert.equal(isInsideDir(ws, REPO_ROOT), false, `temp TS workspace ${ws} must be outside repo root`);
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(ws, "node_modules", "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
  writeFile(
    path.join(ws, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          moduleResolution: "node",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    )}\n`,
  );

  // Plain blank-line-separated /** ... */ header followed by import and declaration
  writeFile(
    path.join(ws, "src", "header_demo.ts"),
    [
      "/**",
      " * Tarball smoke module header.",
      " * Blank-line separated so it is a standalone file header, not attached to afterHeader.",
      " */",
      "",
      'import type { ScopedConfig } from "./alpha/cfg";',
      "",
      "export function afterHeader(cfg: ScopedConfig): number {",
      "  return cfg.alphaPort + 1;",
      "}",
      "",
    ].join("\n"),
  );

  // Ambiguous ScopedConfig across two subdirectories for shape <file>::<Type> and --file <dir>
  writeFile(
    path.join(ws, "src", "alpha", "cfg.ts"),
    [
      "export interface ScopedConfig {",
      "  alphaPort: number;",
      "  alphaHost: string;",
      "}",
      "",
      "export function readAlphaPort(cfg: ScopedConfig): number {",
      "  return cfg.alphaPort;",
      "}",
      "",
    ].join("\n"),
  );

  writeFile(
    path.join(ws, "src", "beta", "cfg.ts"),
    [
      "export interface ScopedConfig {",
      "  betaPort: number;",
      "  betaHost: string;",
      "}",
      "",
      "export function readBetaPort(cfg: ScopedConfig): number {",
      "  return cfg.betaPort;",
      "}",
      "",
    ].join("\n"),
  );

  // Long TS function guaranteed to overflow --budget 200 (800 B) for budget-footer hygiene check
  const longLines = ["export function longWorker(seed: number): number {", "  let acc = seed;"];
  for (let i = 1; i <= 90; i++) {
    longLines.push(
      `  const step_${i} = acc + ${i} * 17; // deterministic padding line number ${i} for budget test`,
      `  acc = (step_${i} ^ ${i}) + 1;`,
    );
  }
  longLines.push("  return acc;", "}", "");
  writeFile(path.join(ws, "src", "long.ts"), longLines.join("\n"));

  return ws;
}

function createRustSmokeCrate(prefix = "c80v94rs-") {
  const crateDir = mkTempDir(prefix);
  assert.equal(isInsideDir(crateDir, REPO_ROOT), false, `temp Rust crate ${crateDir} must be outside repo root`);
  writeFile(
    path.join(crateDir, "Cargo.toml"),
    [
      "[package]",
      'name = "v94_tarball_smoke"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
    ].join("\n"),
  );

  // Crate root with //! doc header + #![allow] + mod decls, fuzzy-type shadow SegmentWriter
  // vs exact impl method Lead::sent, and declarative macro_rules! wake
  writeFile(
    path.join(crateDir, "src", "lib.rs"),
    [
      "//! Tarball smoke crate root header.",
      "//!",
      "//! Exercises v0.7.2 Rust header slicing, find, outline, and shape.",
      "",
      "#![allow(dead_code)]",
      "",
      "pub mod other;",
      "pub mod thumb;",
      "",
      "pub struct SegmentWriter {",
      "    pub bytes_written: u64,",
      "}",
      "",
      "pub struct Lead {",
      "    pub term: u64,",
      "}",
      "",
      "impl Lead {",
      "    pub fn sent(&self) -> u64 {",
      "        self.term",
      "    }",
      "}",
      "",
      "#[macro_export]",
      "macro_rules! wake {",
      "    ($e:expr) => {",
      "        $e",
      "    };",
      "}",
      "",
    ].join("\n"),
  );

  // Duplicate SegmentWriter in src/other.rs so shape src/lib.rs::SegmentWriter is non-vacuous
  writeFile(
    path.join(crateDir, "src", "other.rs"),
    [
      "pub struct SegmentWriter {",
      "    pub alt_buffer: usize,",
      "}",
      "",
    ].join("\n"),
  );

  // Inactive #[cfg(target_os = "none")] items wrapped in cfg_if::cfg_if! so rust-analyzer
  // emits 0 active symbols on host targets while hasInactiveRustCfgItems detects them.
  writeFile(
    path.join(crateDir, "src", "thumb.rs"),
    [
      '#![cfg_attr(target_os = "none", no_std)]',
      "",
      "cfg_if::cfg_if! {",
      '    if #[cfg(target_os = "none")] {',
      '        #[cfg(target_os = "none")]',
      "        pub mod entry {",
      '            #[cfg(target_os = "none")]',
      "            pub fn _start() -> ! {",
      "                loop {}",
      "            }",
      "        }",
      "",
      '        #[cfg(target_os = "none")]',
      "        pub struct ThumbReg {",
      "            pub addr: usize,",
      "        }",
      "    }",
      "}",
      "",
    ].join("\n"),
  );

  const lockRes = spawnSync("cargo", ["generate-lockfile", "--offline"], {
    cwd: crateDir,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(
    lockRes.status,
    0,
    `cargo generate-lockfile --offline failed in ${crateDir}:\nstdout:\n${lockRes.stdout}\nstderr:\n${lockRes.stderr}`,
  );
  return crateDir;
}

// ---------------------------------------------------------------------------
// Lazy standalone tarball staging & unpacking cache (outside column-80)
// ---------------------------------------------------------------------------

let stageAttemptCache = null;

function ensureStagedAndUnpacked() {
  if (!stageAttemptCache) {
    const stageDir = mkTempDir("c80v94stage-");
    const unpackDir = mkTempDir("c80v94unpack-");
    assert.equal(isInsideDir(stageDir, REPO_ROOT), false, "stageDir must be outside repo root");
    assert.equal(isInsideDir(unpackDir, REPO_ROOT), false, "unpackDir must be outside repo root");

    const stageRes = spawnSync(process.execPath, [STAGE_SCRIPT, "--out", stageDir], {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: PATH_WITH_BIN },
      encoding: "utf8",
      timeout: 90_000,
    });
    stageAttemptCache = {
      stageDir,
      unpackDir,
      stageRes,
      unpacked: null,
    };
  }

  const { stageDir, unpackDir, stageRes } = stageAttemptCache;
  assert.equal(
    stageRes.status,
    0,
    `stage-cli-pkg.mjs must exit 0 (status=${stageRes.status})\nstdout:\n${stageRes.stdout}\nstderr:\n${stageRes.stderr}`,
  );

  const tgzFiles = fs
    .readdirSync(stageDir)
    .filter((f) => f.endsWith(".tgz"))
    .sort();
  assert.equal(
    tgzFiles.length,
    1,
    `stage-cli-pkg.mjs must produce exactly 1 tarball in ${stageDir}; found: ${JSON.stringify(tgzFiles)}`,
  );
  assert.equal(
    tgzFiles[0],
    EXPECTED_TARBALL_NAME,
    `expected tarball "${EXPECTED_TARBALL_NAME}" in ${stageDir}; got ${JSON.stringify(tgzFiles[0])}`,
  );

  if (stageAttemptCache.unpacked) {
    return stageAttemptCache.unpacked;
  }

  const tarballPath = path.join(stageDir, EXPECTED_TARBALL_NAME);
  const tarStat = fs.statSync(tarballPath);
  assert.ok(tarStat.size > 0, `expected non-empty tarball at ${tarballPath}`);

  const listRes = spawnSync("tar", ["-tzf", tarballPath], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(listRes.status, 0, `tar -tzf failed: ${listRes.stderr}`);
  const entries = (listRes.stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();

  const extractRes = spawnSync("tar", ["-xzf", tarballPath, "-C", unpackDir], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(extractRes.status, 0, `tar -xzf failed: ${extractRes.stderr}`);

  const pkgRoot = path.join(unpackDir, "package");
  const unpackedBin = path.join(pkgRoot, "dist", "c80.cjs");
  assert.ok(fs.existsSync(unpackedBin), `expected unpacked CLI binary at ${unpackedBin}`);
  assert.equal(isInsideDir(unpackedBin, REPO_ROOT), false, "unpacked CLI binary must live outside column-80");

  stageAttemptCache.unpacked = {
    stageDir,
    unpackDir,
    tarballPath,
    entries,
    pkgRoot,
    unpackedBin,
  };
  return stageAttemptCache.unpacked;
}

test.after(async () => {
  for (const run of [...activeRuns.values()]) {
    try {
      spawnSync(process.execPath, [run.binPath, "stop", "--root", run.rootDir, "--json"], {
        cwd: REPO_ROOT,
        env: cliEnv(run.runtimeDir),
        encoding: "utf8",
        timeout: 15_000,
      });
    } catch {
      // best-effort stop during teardown
    }
  }
  activeRuns.clear();

  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
  trackedPids.clear();

  for (const rdir of runtimeDirs) {
    const leftovers = findOrphanProcessesForDir(rdir);
    for (const proc of leftovers) {
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  runtimeDirs.clear();

  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 0. Controls (expected PASS on v0.7.1 baseline and after v0.7.2)
// ===========================================================================

test("Control: cold status, --version, --help, and c80 skill stay strictly non-spawning with exact 6-way 2-line AGENTS_POINTER parity", () => {
  const runtimeDir = mkRuntimeDir("c80v94ctrl1-");
  for (const args of [["--version"], ["-v"], ["--help"], ["-h"], ["skill"], ["skill", "--pointer"]]) {
    const res = runCli(args, { runtimeDir });
    assert.equal(res.status, 0, `control c80 ${args.join(" ")} must exit 0 (stderr=${res.stderr})`);
    assert.equal(res.stderr, "", `control c80 ${args.join(" ")} must emit empty stderr`);
  }
  assertZeroDaemonSpawn({
    runtimeDir,
    rootDir: REPO_ROOT,
    label: "control non-spawning commands",
  });

  const pointerRes = runCli(["skill", "--pointer"], { runtimeDir });
  const pointer = pointerRes.stdout.trim();
  const pointerLines = pointer.split(/\r?\n/);
  assert.equal(pointerLines.length, 2, `AGENTS_POINTER must be exactly 2 lines, got ${pointerLines.length}`);
  for (let i = 0; i < pointerLines.length; i++) {
    assert.ok(pointerLines[i].startsWith("- "), `AGENTS_POINTER line ${i + 1} must start with "- "`);
  }
  for (const verb of ["c80 find", "c80 shape", "c80 outline", "c80 body", "c80 pack", "c80 callers", "c80 refs", "c80 verify"]) {
    assert.ok(pointer.includes(verb), `AGENTS_POINTER must reference "${verb}"`);
  }

  const templateMd = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const claudeMd = fs.readFileSync(CLAUDE_SKILL_PATH, "utf8");
  const agentsSkillMd = fs.readFileSync(AGENTS_SKILL_PATH, "utf8");
  const readmeMd = fs.readFileSync(CLI_README_PATH, "utf8");
  const agentsMd = fs.readFileSync(AGENTS_MD_PATH, "utf8");

  const rows = [
    {
      name: "docs/c80-cli/SKILL-template.md",
      actual: extractFencedPointerBlock(templateMd, /^##\s+2-Line\s+`AGENTS\.md`\s+Pointer/, 2, "SKILL-template.md"),
    },
    {
      name: ".claude/skills/c80/SKILL.md",
      actual: extractFencedPointerBlock(claudeMd, /^##\s+2-Line\s+`AGENTS\.md`\s+Pointer/, 2, ".claude SKILL.md"),
    },
    {
      name: ".agents/skills/c80/SKILL.md",
      actual: extractFencedPointerBlock(agentsSkillMd, /^##\s+2-Line\s+`AGENTS\.md`\s+Pointer/, 2, ".agents SKILL.md"),
    },
    {
      name: "docs/c80-cli/README.md",
      actual: extractFencedPointerBlock(readmeMd, /^##\s+10-Second\s+Agent\s+Setup/, 2, "README.md"),
    },
    {
      name: "AGENTS.md",
      actual: extractAgentsMdPointerBlock(agentsMd),
    },
  ];
  for (const row of rows) {
    assert.equal(row.actual, pointer, `exact 2-line AGENTS_POINTER parity failed for "${row.name}"`);
  }
});

test("Control: assertZeroVscodeCodeRefs passes on built dist bundles and rejects a require('vscode') canary", async () => {
  const { assertZeroVscodeCodeRefs } = await import(pathToFileURL(STAGE_SCRIPT).href);
  assert.equal(typeof assertZeroVscodeCodeRefs, "function", "stage-cli-pkg.mjs must export assertZeroVscodeCodeRefs");

  for (const bundle of ["c80.cjs", "c80d.cjs", "tsWorker.cjs"]) {
    const bundlePath = path.join(REPO_ROOT, "dist", bundle);
    assert.ok(fs.existsSync(bundlePath), `missing built CLI bundle ${bundlePath}`);
    assert.doesNotThrow(
      () => assertZeroVscodeCodeRefs(bundlePath),
      `built bundle ${bundle} must have zero AST-level vscode code references`,
    );
  }

  const probeDir = mkTempDir("c80v94ast-");
  const badBundle = path.join(probeDir, "bad.cjs");
  writeFile(badBundle, 'const vs = require("vscode"); module.exports = vs;\n');
  assert.throws(
    () => assertZeroVscodeCodeRefs(badBundle),
    /vscode code reference detected/i,
    "assertZeroVscodeCodeRefs must reject an actual require('vscode') bundle",
  );
});

test("Control: docs/cli-roadmap.md preserves the Deferred MCP/hooks/optional-tests row and detail section", (t) => {
  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const roadmap = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");
  const deferredRow = roadmap
    .split(/\r?\n/)
    .find((line) => line.startsWith("|") && line.includes("docs/c80-cli/04-roslyn-mcp-hooks/goal.md"));
  assert.ok(
    deferredRow,
    "docs/cli-roadmap.md must retain the Overview table row pointing to docs/c80-cli/04-roslyn-mcp-hooks/goal.md",
  );
  const cells = deferredRow
    .split("|")
    .slice(1, -1)
    .map((c) => c.trim());
  assert.equal(cells.length, 4, `expected 4 columns in deferred MCP/hooks row; got: ${deferredRow}`);
  assert.match(cells[1], /c80 mcp/i, `deferred row Focus must mention c80 mcp; got: "${cells[1]}"`);
  assert.match(cells[3], /\bDeferred\b/i, `deferred row Status must remain Deferred; got: "${cells[3]}"`);

  const deferredSection = extractMarkdownSection(roadmap, /^##\s+Session\s+[^\n]*Deferred[^\n]*`c80 mcp`/i, 2);
  assert.ok(deferredSection, "docs/cli-roadmap.md must retain the Deferred `c80 mcp` / harness hooks detail section");
  assert.match(deferredSection, /harness hooks/i);
  assert.match(deferredSection, /c80 tests/i);
});

// ===========================================================================
// 1. Version Pins (`"0.7.2"`)
// ===========================================================================

test("Version pins: src/cli/version.ts, dist/c80.cjs --version / -v, and live c80 status --json expose 0.7.2", async (t) => {
  await t.test("src/cli/version.ts exports C80_VERSION = 0.7.2", () => {
    const versionText = fs.readFileSync(VERSION_TS_PATH, "utf8");
    const match = versionText.match(/export\s+const\s+C80_VERSION\s*=\s*"([^"]+)"/);
    assert.ok(match, `expected export const C80_VERSION = "..." in ${VERSION_TS_PATH}`);
    assert.equal(match[1], EXPECTED_VERSION, `C80_VERSION must be "${EXPECTED_VERSION}"`);
  });

  for (const flag of ["--version", "-v"]) {
    await t.test(`dist/c80.cjs ${flag} outputs 0.7.2 with zero daemon spawn`, () => {
      const runtimeDir = mkRuntimeDir("c80v94ver-");
      const res = runCli([flag], { runtimeDir });
      assert.equal(res.status, 0, `${flag} must exit 0 (stderr=${res.stderr})`);
      assert.equal(res.stderr, "", `${flag} must emit empty stderr`);
      assert.equal(res.stdout.trim(), EXPECTED_VERSION, `${flag} must output "${EXPECTED_VERSION}"`);
      assertZeroDaemonSpawn({ runtimeDir, rootDir: REPO_ROOT, label: `dist/c80.cjs ${flag}` });
    });
  }

  await t.test("live c80 status --json is non-spawning when cold and exposes result.version = 0.7.2 when warm", async () => {
    const runtimeDir = mkRuntimeDir("c80v94st-");
    const ws = createTsSmokeWorkspace("c80v94stws-");
    let daemonPid;

    try {
      assertZeroDaemonSpawn({ runtimeDir, rootDir: ws, cwd: ws, label: "cold status" });

      const warmRes = runCli(["warm", "--root", ws, "--lang", "ts", "--json"], {
        cwd: ws,
        runtimeDir,
        timeoutMs: 60_000,
      });
      assert.equal(warmRes.status, 0, `c80 warm must exit 0 (stderr=${warmRes.stderr})`);
      const warmEnv = parseJsonEnvelope(warmRes, "c80 warm");
      assert.equal(warmEnv.ok, true);
      assert.equal(warmEnv.command, "warm");

      const statusRes = runCli(["status", "--root", ws, "--json"], { cwd: ws, runtimeDir });
      assert.equal(statusRes.status, 0, `warm status must exit 0 (stderr=${statusRes.stderr})`);
      const statusEnv = parseJsonEnvelope(statusRes, "warm status");
      assert.equal(statusEnv.ok, true);
      assert.equal(statusEnv.command, "status");
      assert.equal(statusEnv.result.running, true);
      assert.ok(
        Number.isInteger(statusEnv.result.pid) && statusEnv.result.pid > 1,
        `expected positive integer pid, got ${statusEnv.result.pid}`,
      );
      daemonPid = statusEnv.result.pid;
      trackedPids.add(daemonPid);
      assert.equal(
        statusEnv.result.version,
        EXPECTED_VERSION,
        `warm status result.version must be "${EXPECTED_VERSION}"`,
      );
      assert.equal(typeof statusEnv.result.socketPath, "string");
      assert.ok(fs.existsSync(statusEnv.result.socketPath), "warm status socketPath must exist");
      assert.ok(Number.isFinite(statusEnv.result.idleMs) && statusEnv.result.idleMs > 0);
      assert.ok(Array.isArray(statusEnv.result.extractors));
    } finally {
      await stopAndAssertClean({
        runtimeDir,
        rootDir: ws,
        cwd: ws,
        pid: daemonPid,
        label: "live status version pin",
      });
    }
  });
});

// ===========================================================================
// 2. CLI Help (`USAGE`)
// ===========================================================================

test("CLI help (USAGE): --help and -h document --actor <id>, multi-file verify <file...>, shape <file>::<Type> / --file <path|dir>, and never advise --budget 0 truncation recovery", () => {
  const runtimeDir = mkRuntimeDir("c80v94help-");
  const helpRes = runCli(["--help"], { runtimeDir });
  const shortRes = runCli(["-h"], { runtimeDir });

  assert.equal(helpRes.status, 0, `--help must exit 0 (stderr=${helpRes.stderr})`);
  assert.equal(shortRes.status, 0, `-h must exit 0 (stderr=${shortRes.stderr})`);
  assert.equal(helpRes.stderr, "", "--help must emit empty stderr");
  assert.equal(shortRes.stderr, "", "-h must emit empty stderr");
  assert.equal(shortRes.stdout, helpRes.stdout, "-h must match --help byte-for-byte");

  assertZeroDaemonSpawn({ runtimeDir, rootDir: REPO_ROOT, label: "--help / -h" });

  const help = helpRes.stdout;
  const lines = help.split(/\r?\n/);

  assert.match(help, /c80 <command> \[options\]/, "--help must print usage header");
  for (const cmd of ["find", "verify", "shape", "callers", "refs", "outline", "body", "pack", "skill", "stats", "warm", "status", "stop"]) {
    assert.match(help, new RegExp(`^\\s*${cmd}\\b`, "m"), `--help must document command "${cmd}"`);
  }

  // --actor <id> documented beyond `stats` (either on recorded command lines or in Notes/Options)
  const nonStatsHelp = lines.filter((l) => !/^\s*stats\b/.test(l)).join("\n");
  assert.match(
    nonStatsHelp,
    /--actor\s+<id>/,
    `--help must document --actor <id> beyond stats (on recorded commands and/or in Notes/Options):\n${help}`,
  );

  // Multi-file verify <file...>
  const verifyLine = lines.find((l) => /^\s*verify\s+/.test(l));
  assert.ok(verifyLine, "--help must contain a verify command line");
  assert.match(
    verifyLine,
    /^\s*verify\s+<file\.\.\.>/,
    `verify line must document multi-file <file...>; got: ${verifyLine}`,
  );

  // shape <file>::<Type> and --file <path|dir>
  const shapeLine = lines.find((l) => /^\s*shape\s+/.test(l));
  assert.ok(shapeLine, "--help must contain a shape command line");
  assert.match(
    shapeLine,
    /--file\s+<path\|dir>/,
    `shape line must document --file <path|dir>; got: ${shapeLine}`,
  );
  assert.match(
    help,
    /(?:<file>::<Type>|file::Type)/i,
    `--help must document shape <file>::<Type> syntax (on shape line or Notes):\n${help}`,
  );

  // Must NOT advise --budget 0 as default truncation recovery
  assert.doesNotMatch(
    help,
    /(?:re-?run|retry|recover|pass|use)\s+(?:with\s+)?--budget\s+0|truncat[^\n]*--budget\s+0/i,
    `--help must NOT advise --budget 0 as default truncation recovery:\n${help}`,
  );
});

// ===========================================================================
// 3. Skill Parity, Docs Parity, and Roadmap
// ===========================================================================

test("Skill parity: c80 skill reports 0.7.2, zero daemon spawn, and 6-way byte-identical SKILL.md parity", () => {
  const runtimeDir = mkRuntimeDir("c80v94sk-");
  const installDir = mkTempDir("c80v94skinst-");

  const skillJsonRes = runCli(["skill", "--json"], { runtimeDir });
  assert.equal(skillJsonRes.status, 0, `c80 skill --json must exit 0 (stderr=${skillJsonRes.stderr})`);
  const skillJson = parseJsonEnvelope(skillJsonRes, "c80 skill --json");
  assert.equal(skillJson.ok, true);
  assert.equal(skillJson.command, "skill");
  assert.equal(
    skillJson.result.version,
    EXPECTED_VERSION,
    `c80 skill --json result.version must be "${EXPECTED_VERSION}"`,
  );
  assert.equal(typeof skillJson.result.skillMarkdown, "string");
  assert.ok(skillJson.result.skillMarkdown.length > 500);
  assert.equal(typeof skillJson.result.agentsPointer, "string");

  const skillTextRes = runCli(["skill"], { runtimeDir });
  assert.equal(skillTextRes.status, 0, `c80 skill must exit 0 (stderr=${skillTextRes.stderr})`);
  assert.equal(skillTextRes.stderr, "");

  const pointerJsonRes = runCli(["skill", "--pointer", "--json"], { runtimeDir });
  assert.equal(pointerJsonRes.status, 0);
  const pointerJson = parseJsonEnvelope(pointerJsonRes, "c80 skill --pointer --json");
  assert.equal(pointerJson.ok, true);
  assert.equal(pointerJson.result.version, EXPECTED_VERSION);
  assert.equal(pointerJson.result.agentsPointer, skillJson.result.agentsPointer);

  const installRes = runCli(["skill", "--install", "--dir", installDir, "--json"], { runtimeDir });
  assert.equal(installRes.status, 0, `c80 skill --install must exit 0 (stderr=${installRes.stderr})`);
  const installJson = parseJsonEnvelope(installRes, "c80 skill --install --json");
  assert.equal(installJson.ok, true);
  assert.equal(installJson.result.version, EXPECTED_VERSION);
  assert.ok(Array.isArray(installJson.result.written) && installJson.result.written.length === 2);

  assertZeroDaemonSpawn({ runtimeDir, rootDir: REPO_ROOT, label: "c80 skill commands" });

  const templateMd = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const claudeMd = fs.readFileSync(CLAUDE_SKILL_PATH, "utf8");
  const agentsSkillMd = fs.readFileSync(AGENTS_SKILL_PATH, "utf8");
  const installedClaudeMd = fs.readFileSync(
    path.join(installDir, ".claude", "skills", "c80", "SKILL.md"),
    "utf8",
  );
  const installedAgentsMd = fs.readFileSync(
    path.join(installDir, ".agents", "skills", "c80", "SKILL.md"),
    "utf8",
  );

  const parityRows = [
    { name: "c80 skill --json result.skillMarkdown", actual: skillJson.result.skillMarkdown },
    { name: "c80 skill CLI text stdout", actual: skillTextRes.stdout },
    { name: ".claude/skills/c80/SKILL.md", actual: claudeMd },
    { name: ".agents/skills/c80/SKILL.md", actual: agentsSkillMd },
    { name: "c80 skill --install .claude/skills/c80/SKILL.md", actual: installedClaudeMd },
    { name: "c80 skill --install .agents/skills/c80/SKILL.md", actual: installedAgentsMd },
  ];
  for (const row of parityRows) {
    assert.equal(
      row.actual,
      templateMd,
      `byte-identical SKILL.md parity failed for "${row.name}" vs docs/c80-cli/SKILL-template.md`,
    );
  }
});

test("Docs parity: SKILL-template.md and docs/c80-cli/README.md document all v0.7.2 capabilities accurately and drop stale --budget 0 footer claims", async (t) => {
  const docs = [
    {
      name: "docs/c80-cli/SKILL-template.md",
      text: fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8"),
      level: 2,
      verifyHeadingRe: /^##\s+`c80 verify`/,
    },
    {
      name: "docs/c80-cli/README.md",
      text: fs.readFileSync(CLI_README_PATH, "utf8"),
      level: 3,
      verifyHeadingRe: /^###\s+`c80 verify`/,
    },
  ];

  const assertPattern = (text, re, message) => {
    assert.ok(re.test(text), `${message} (missing pattern ${re})`);
  };

  const capabilities = [
    {
      id: "C1 --actor <id> on recorded commands & attribution precedence",
      assertDoc(doc) {
        const nonStatsText = doc.text
          .split(/\r?\n/)
          .filter((l) => !/^\s*(?:-\s*)?`?c80\s+stats\b/.test(l))
          .join("\n");
        const hasRecordedSynopsis = /^c80\s+(?:find|outline|body|pack|shape|callers|refs|verify|warm)\b[^\n]*--actor\s+<id>/m.test(
          doc.text,
        );
        const hasPrecedenceProse =
          /(?:--actor\s+<id>[^\n]{0,180}(?:recorded|navigation|verify|warm|C80_AGENT_ID|precedence|all\s+9|verbs?)|(?:recorded|navigation|all\s+9|explicit\s+`?--actor`?)[^\n]{0,180}(?:--actor|C80_AGENT_ID))/i.test(
            nonStatsText,
          );
        assert.ok(
          hasRecordedSynopsis || hasPrecedenceProse,
          `${doc.name}: must document --actor <id> on recorded commands (not just stats filter) and attribution precedence over C80_AGENT_ID`,
        );
      },
    },
    {
      id: "C2 upfront --root directory validation",
      assertDoc(doc) {
        assertPattern(
          doc.text,
          /(?:upfront[^\n]{0,60}--root|validat(?:e|es|ed|ing|ion)[^\n]{0,60}--root|--root(?:\s+<[^>]+>)?[^\n]{0,80}(?:upfront|validat(?:e|es|ed|ing|ion)|must\s+exist|existence|not\s+a\s+directory|root\s+directory\s+not\s+found)|(?:missing|non[- ]?existent|invalid)\s+`?--root`?)/i,
          `${doc.name}: must document upfront --root directory validation`,
        );
      },
    },
    {
      id: "C3 sandbox PID-namespace lock resilience, bounded transient disconnect retry & unsandboxed c80 warm --root hint",
      assertDoc(doc) {
        assertPattern(
          doc.text,
          /pid[- ]namespace/i,
          `${doc.name}: must document PID-namespace-aware lock resilience`,
        );
        assertPattern(
          doc.text,
          /(?:bounded|one-shot|single|\b1\b|at\s+most\s+(?:1|one))[^\n]{0,120}(?:retry|retries)|(?:transient|disconnect)[^\n]{0,120}(?:retry|retries)/i,
          `${doc.name}: must document bounded transient disconnect retry`,
        );
        assertPattern(
          doc.text,
          /c80\s+warm\s+--root/i,
          `${doc.name}: must document unsandboxed \`c80 warm --root <dir>\` hint`,
        );
        assertPattern(
          doc.text,
          /sandbox/i,
          `${doc.name}: must explain sandbox context for PID-namespace locks / warm hint`,
        );
      },
    },
    {
      id: "C4 file-header c80 body <file>:1 (kind: 'header')",
      assertDoc(doc) {
        const bodySec = extractMarkdownSection(
          doc.text,
          new RegExp(`^#{${doc.level}}\\s+\`c80 body\``),
          doc.level,
        );
        assert.ok(bodySec, `${doc.name}: missing \`c80 body\` section`);
        assertPattern(
          bodySec,
          /(?:file[- ]header|header\s+slice|crate[- ]root|preamble)/i,
          `${doc.name} (body): must document file-header extraction`,
        );
        assertPattern(
          bodySec,
          /kind:\s*"header"|`header`|"header"/,
          `${doc.name} (body): must document kind: "header"`,
        );
        assertPattern(
          bodySec,
          /:1\b|<file>:1/,
          `${doc.name} (body): must show <file>:1 header addressing`,
        );
      },
    },
    {
      id: "C5 Rust c80 find # all-symbols & macro_rules! macro kind",
      assertDoc(doc) {
        const findSec = extractMarkdownSection(
          doc.text,
          new RegExp(`^#{${doc.level}}\\s+\`c80 find\``),
          doc.level,
        );
        assert.ok(findSec, `${doc.name}: missing \`c80 find\` section`);
        assertPattern(
          findSec,
          /macro_rules!|--kind\s+macro|`macro`|"macro"/,
          `${doc.name} (find): must document Rust macro_rules! / macro kind`,
        );
        assertPattern(
          findSec,
          /`#`|all[_ ]symbols|only_types|fuzzy\s+type/i,
          `${doc.name} (find): must document Rust # all-symbols workspace query`,
        );
      },
    },
    {
      id: "C6 multi-file c80 verify <file...>",
      assertDoc(doc) {
        const verifySec = extractMarkdownSection(doc.text, doc.verifyHeadingRe, doc.level);
        assert.ok(verifySec, `${doc.name}: missing \`c80 verify\` section`);
        assertPattern(
          verifySec,
          /c80\s+verify\s+(?:<file\.\.\.>|[^\n`]+\.(?:rs|ts|go|py|cs)\s+[^\n`-][^\n`]*\.(?:rs|ts|go|py|cs))|multi-file[^\n]{0,60}verify|verify[^\n]{0,60}multi-file/i,
          `${doc.name} (verify): must document multi-file c80 verify <file...>`,
        );
        assertPattern(
          verifySec,
          /(?:deduplicat|fail-closed|batch)/i,
          `${doc.name} (verify): must explain deduplicated/fail-closed multi-file verify behavior`,
        );
      },
    },
    {
      id: "C7 c80 shape <file>::<Type> & --file <dir>",
      assertDoc(doc) {
        const shapeSec = extractMarkdownSection(
          doc.text,
          new RegExp(`^#{${doc.level}}\\s+\`c80 shape\``),
          doc.level,
        );
        assert.ok(shapeSec, `${doc.name}: missing \`c80 shape\` section`);
        assertPattern(
          shapeSec,
          /(?:<file>::<Type>|[a-z0-9_/.-]+\.(?:rs|ts|tsx|js|jsx|go|py|cs)::[A-Z][A-Za-z0-9_]*)/,
          `${doc.name} (shape): must document inline <file>::<Type> addressing`,
        );
        assertPattern(
          shapeSec,
          /--file\s+<[^>]*dir[^>]*>|--file[^\n]{0,80}dir(?:ectory)?|dir(?:ectory)?[^\n]{0,80}--file/i,
          `${doc.name} (shape): must document --file <dir> directory filtering`,
        );
      },
    },
    {
      id: "C8 empty Rust inactive-#[cfg] c80 outline hint",
      assertDoc(doc) {
        const outlineSec = extractMarkdownSection(
          doc.text,
          new RegExp(`^#{${doc.level}}\\s+\`c80 outline\``),
          doc.level,
        );
        assert.ok(outlineSec, `${doc.name}: missing \`c80 outline\` section`);
        assertPattern(
          outlineSec,
          /inactiveCfgHint|0\s+active\s+symbols|inactive[^\n]{0,80}#\[cfg/i,
          `${doc.name} (outline): must document empty Rust inactive-#[cfg] hint`,
        );
      },
    },
    {
      id: "C9 budget-footer hygiene (no stale claims that footers advise --budget 0)",
      assertDoc(doc) {
        assert.doesNotMatch(
          doc.text,
          /(?:clear|concise)\s+`--budget 0`[^\n]*footer|footer[^\n]*`--budget 0`|re-?run\s+with\s+`?--budget 0`?/i,
          `${doc.name}: must not claim truncation footers advise --budget 0`,
        );
      },
    },
  ];

  for (const doc of docs) {
    for (const cap of capabilities) {
      await t.test(`${doc.name} :: ${cap.id}`, (sub) => {
        if (doc.name === "docs/c80-cli/SKILL-template.md") {
          sub.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs remain verified in docs/c80-cli/README.md");
          return;
        }
        cap.assertDoc(doc);
      });
    }
  }
});

test("Roadmap: docs/cli-roadmap.md records Session 4H (v0.7.2) as Done referencing session-v94/goal.md without losing the Deferred MCP/hooks row", (t) => {
  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const roadmap = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");

  // 1. Overview table row for 4H (v0.7.2)
  const row4h = roadmap
    .split(/\r?\n/)
    .find((line) => /^\|\s*\*\*4H\s*\(`v0\.7\.2`\)\*\*\s*\|/.test(line));
  assert.ok(row4h, "docs/cli-roadmap.md must have an Overview table row for **4H (`v0.7.2`)**");
  const cells = row4h
    .split("|")
    .slice(1, -1)
    .map((c) => c.trim());
  assert.equal(cells.length, 4, `expected 4 columns in 4H overview row; got: ${row4h}`);
  const [, , goalCell, statusCell] = cells;
  assert.match(
    goalCell,
    /session-v94\/goal\.md/,
    `Session 4H overview Goal file cell must reference session-v94/goal.md; got: "${goalCell}"`,
  );
  assert.match(statusCell, /\bDone\b/i, `Session 4H overview Status must mark Done; got: "${statusCell}"`);
  assert.doesNotMatch(
    statusCell,
    /\b(?:Planned|Next|Deferred)\b/i,
    `Session 4H overview Status must not say Planned/Next/Deferred; got: "${statusCell}"`,
  );

  // 2. Detail section for Session 4H (v0.7.2)
  const section4h = extractMarkdownSection(roadmap, /^##\s+Session\s+4H\b/, 2);
  assert.ok(section4h, "docs/cli-roadmap.md must have a `## Session 4H` detail section");
  const heading = section4h.split(/\r?\n/)[0];
  assert.match(heading, /v0\.7\.2/, `Session 4H heading must include v0.7.2; got: "${heading}"`);
  assert.match(heading, /\bDONE\b/i, `Session 4H heading must mark DONE; got: "${heading}"`);
  assert.doesNotMatch(
    heading,
    /\b(?:Next|Planned|Deferred)\b/i,
    `Session 4H heading must not say Next/Planned/Deferred; got: "${heading}"`,
  );
  assert.match(section4h, /session-v94\/goal\.md/, "Session 4H detail section must reference session-v94/goal.md");

  // 3. Deferred MCP/hooks row must NOT be lost when 4H is promoted to v0.7.2
  const deferredRow = roadmap
    .split(/\r?\n/)
    .find((line) => line.startsWith("|") && line.includes("docs/c80-cli/04-roslyn-mcp-hooks/goal.md"));
  assert.ok(deferredRow, "Deferred MCP/hooks row (docs/c80-cli/04-roslyn-mcp-hooks/goal.md) must remain in Overview table");
  assert.match(deferredRow, /\bDeferred\b/i, `Deferred MCP/hooks row must remain Deferred; got: ${deferredRow}`);
});

// ===========================================================================
// 4. Standalone Tarball Packaging (`@utilitydelta/c80@0.7.2`)
// ===========================================================================

test("Standalone packaging: @utilitydelta/c80@0.7.2 tarball has exact 7 entries, zero new runtime deps, zero vscode refs, and byte-identical assets", async () => {
  const staged = ensureStagedAndUnpacked();

  // Exact 7 tarball entries
  assert.deepEqual(
    staged.entries,
    [...EXPECTED_TARBALL_ENTRIES].sort(),
    "staged tarball entries must match exact 7-file standalone contract",
  );

  // If repo dist/c80-pkg/ exists (created by `npm run pack:cli`), verify 0.7.2 tarball is up to date
  if (fs.existsSync(DIST_PKG_DIR)) {
    const repoTgz = path.join(DIST_PKG_DIR, EXPECTED_TARBALL_NAME);
    assert.ok(
      fs.existsSync(repoTgz),
      `expected packaged tarball at ${repoTgz} (run npm run pack:cli); found: ${JSON.stringify(fs.readdirSync(DIST_PKG_DIR))}`,
    );
    const repoTarList = spawnSync("tar", ["-tzf", repoTgz], { encoding: "utf8", timeout: 30_000 });
    assert.equal(repoTarList.status, 0, `tar -tzf ${repoTgz} failed: ${repoTarList.stderr}`);
    const repoEntries = (repoTarList.stdout || "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    assert.deepEqual(
      repoEntries,
      [...EXPECTED_TARBALL_ENTRIES].sort(),
      `${repoTgz} entries must match exact 7-file contract`,
    );
  }

  // package/package.json metadata contract
  const rootPkg = JSON.parse(fs.readFileSync(ROOT_PKG_JSON_PATH, "utf8"));
  const stagedPkg = JSON.parse(fs.readFileSync(path.join(staged.pkgRoot, "package.json"), "utf8"));
  assert.equal(stagedPkg.name, EXPECTED_PKG_NAME, "package.json name");
  assert.equal(stagedPkg.version, EXPECTED_VERSION, "package.json version");
  assert.equal(stagedPkg.license, "Apache-2.0", "package.json license");
  assert.deepEqual(stagedPkg.bin, { c80: "dist/c80.cjs" }, "package.json bin");
  assert.equal(typeof stagedPkg.engines?.node, "string");
  assert.ok(stagedPkg.engines.node.length > 0);
  assert.deepEqual(
    Object.keys(stagedPkg.dependencies || {}),
    ["pyright"],
    `package.json dependencies must carry ONLY bundled pyright (zero new runtime deps); got ${JSON.stringify(stagedPkg.dependencies)}`,
  );
  assert.equal(stagedPkg.dependencies.pyright, rootPkg.dependencies.pyright);
  assert.equal(stagedPkg.devDependencies, undefined);
  assert.equal(stagedPkg.optionalDependencies, undefined);
  assert.equal(stagedPkg.peerDependencies, undefined);
  assert.equal(stagedPkg.engines.vscode, undefined);
  assert.equal(stagedPkg.contributes, undefined);
  assert.equal(stagedPkg.activationEvents, undefined);
  assert.equal(stagedPkg.main, undefined);
  for (const key of Object.keys(stagedPkg)) {
    assert.doesNotMatch(key, /vscode/i, `package.json must not carry vscode key "${key}"`);
  }

  // AST-level zero vscode code references in all 3 unpacked bundles
  const { assertZeroVscodeCodeRefs } = await import(pathToFileURL(STAGE_SCRIPT).href);
  for (const bundle of ["c80.cjs", "c80d.cjs", "tsWorker.cjs"]) {
    const bundlePath = path.join(staged.pkgRoot, "dist", bundle);
    assert.ok(fs.existsSync(bundlePath), `missing unpacked bundle ${bundlePath}`);
    assert.doesNotThrow(
      () => assertZeroVscodeCodeRefs(bundlePath),
      `unpacked bundle ${bundle} must have zero vscode code references`,
    );
  }

  // Byte-identical unpacked file parity table
  const parityRows = [
    {
      name: "package/SKILL.md vs docs/c80-cli/SKILL-template.md",
      actual: path.join(staged.pkgRoot, "SKILL.md"),
      expected: SKILL_TEMPLATE_PATH,
    },
    {
      name: "package/README.md vs docs/c80-cli/README.md",
      actual: path.join(staged.pkgRoot, "README.md"),
      expected: CLI_README_PATH,
    },
    {
      name: "package/LICENSE vs LICENSE",
      actual: path.join(staged.pkgRoot, "LICENSE"),
      expected: LICENSE_PATH,
    },
    {
      name: "package/dist/c80.cjs vs dist/c80.cjs",
      actual: path.join(staged.pkgRoot, "dist", "c80.cjs"),
      expected: path.join(REPO_ROOT, "dist", "c80.cjs"),
    },
    {
      name: "package/dist/c80d.cjs vs dist/c80d.cjs",
      actual: path.join(staged.pkgRoot, "dist", "c80d.cjs"),
      expected: path.join(REPO_ROOT, "dist", "c80d.cjs"),
    },
    {
      name: "package/dist/tsWorker.cjs vs dist/tsWorker.cjs",
      actual: path.join(staged.pkgRoot, "dist", "tsWorker.cjs"),
      expected: path.join(REPO_ROOT, "dist", "tsWorker.cjs"),
    },
  ];
  for (const row of parityRows) {
    const actualBuf = fs.readFileSync(row.actual);
    const expectedBuf = fs.readFileSync(row.expected);
    assert.ok(actualBuf.equals(expectedBuf), `byte-identical parity failed: ${row.name}`);
  }
});

// ===========================================================================
// 5. Out-of-Repo Unpacked Tarball E2E Smoke (TypeScript + Rust)
// ===========================================================================

test("Out-of-repo unpacked tarball TypeScript E2E smoke (0.7.2 version/status, --actor smoke-ts, upfront --root validation, body header, budget-footer hygiene, multi-file verify, shape file::Type & --file dir, clean stop)", async () => {
  const staged = ensureStagedAndUnpacked();
  const runtimeDir = mkRuntimeDir("c80v94tsrt-");
  const tsWs = createTsSmokeWorkspace("c80v94tswk-");
  const competingEnv = { C80_AGENT_ID: "env-ts-ignored" };
  let daemonPid;

  try {
    // 1. --version from unpacked binary outside repo -> 0.7.2, zero daemon spawn
    const verRes = runCli(["--version"], {
      binPath: staged.unpackedBin,
      cwd: tsWs,
      runtimeDir,
      env: competingEnv,
    });
    assert.equal(verRes.status, 0, `unpacked --version must exit 0 (stderr=${verRes.stderr})`);
    assert.equal(verRes.stdout.trim(), EXPECTED_VERSION);
    assert.equal(verRes.stderr, "");

    // 2. Cold status -> running: false, strictly non-spawning
    assertZeroDaemonSpawn({
      binPath: staged.unpackedBin,
      runtimeDir,
      rootDir: tsWs,
      cwd: tsWs,
      label: "unpacked TS cold status",
    });

    // 3. Upfront invalid --root refusal (missing dir & regular file) BEFORE spawning daemon
    const missingRoot = path.join(tsWs, "does-not-exist-subdir");
    const badRootMissingRes = runCli(
      ["outline", "src/header_demo.ts", "--root", missingRoot, "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv },
    );
    assert.equal(badRootMissingRes.status, 2, "missing --root must exit 2");
    const badRootMissingEnv = parseJsonEnvelope(badRootMissingRes, "unpacked TS missing --root");
    assert.equal(badRootMissingEnv.ok, false);
    assert.equal(badRootMissingEnv.command, "outline");
    assert.equal(badRootMissingEnv.error.code, "not-found");
    assert.match(badRootMissingEnv.error.message, /root directory not found:/i);

    const fileAsRoot = path.join(tsWs, "tsconfig.json");
    const badRootFileRes = runCli(
      ["outline", "src/header_demo.ts", "--root", fileAsRoot, "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv },
    );
    assert.equal(badRootFileRes.status, 2, "file --root must exit 2");
    const badRootFileEnv = parseJsonEnvelope(badRootFileRes, "unpacked TS file --root");
    assert.equal(badRootFileEnv.ok, false);
    assert.equal(badRootFileEnv.command, "outline");
    assert.equal(badRootFileEnv.error.code, "not-found");
    assert.match(badRootFileEnv.error.message, /root path is not a directory:/i);

    // Runtime dir must still be empty after upfront --root refusals
    assert.deepEqual(
      fs.readdirSync(runtimeDir),
      [],
      "invalid --root refusal must occur before spawning c80d",
    );

    // 4. Empty --actor refusal (failure path)
    const badActorRes = runCli(
      ["outline", "src/header_demo.ts", "--root", tsWs, "--actor", "", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv },
    );
    assert.equal(badActorRes.status, 2, "empty --actor must exit 2");
    const badActorEnv = parseJsonEnvelope(badActorRes, "unpacked TS empty --actor");
    assert.equal(badActorEnv.ok, false);
    assert.equal(badActorEnv.error.code, "usage");
    assert.match(badActorEnv.error.message, /--actor must not be empty/i);

    // 5. body <file>:1 returns kind: "header" on plain blank-line-separated /** ... */
    const headerRes = runCli(
      ["body", "src/header_demo.ts:1", "--root", tsWs, "--actor", "smoke-ts", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(headerRes.status, 0, `TS body header must exit 0 (stdout=${headerRes.stdout}, stderr=${headerRes.stderr})`);
    const headerEnv = parseJsonEnvelope(headerRes, "unpacked TS body header");
    assert.equal(headerEnv.ok, true);
    assert.equal(headerEnv.command, "body");
    assert.equal(headerEnv.result.kind, "header");
    assert.equal(headerEnv.result.symbol, "<header>");
    assert.equal(headerEnv.result.languageId, "typescript");
    assert.equal(headerEnv.result.startLine, 1);
    assert.equal(headerEnv.result.imports, undefined);
    assert.match(headerEnv.result.body, /Tarball smoke module header/);
    assert.doesNotMatch(
      headerEnv.result.body,
      /export function afterHeader/,
      "file-header slice must stop strictly before declaration afterHeader",
    );

    // 6. Budget-footer hygiene: prove scenario exceeds --budget 200, then assert zero `--budget 0` in footer
    const fullBodyRes = runCli(
      ["body", "src/long.ts::longWorker", "--budget", "0", "--root", tsWs, "--actor", "smoke-ts"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(fullBodyRes.status, 0, `unbudgeted TS body must exit 0 (stderr=${fullBodyRes.stderr})`);
    assert.ok(
      Buffer.byteLength(fullBodyRes.stdout, "utf8") > 2_000,
      "fixture longWorker must exceed 2,000 B unbudgeted so --budget 200 genuinely truncates",
    );

    const truncTextRes = runCli(
      ["body", "src/long.ts::longWorker", "--budget", "200", "--root", tsWs, "--actor", "smoke-ts"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(truncTextRes.status, 0, `budgeted TS body text must exit 0 (stderr=${truncTextRes.stderr})`);
    assert.ok(
      Buffer.byteLength(truncTextRes.stdout, "utf8") <= 9_500,
      "budgeted TS body output must stay <= 9,500 B",
    );
    assert.match(truncTextRes.stdout, /truncated by --budget/i, "expected truncation footer");
    assert.equal(
      truncTextRes.stdout.includes("--budget 0"),
      false,
      `truncated output must NOT coach --budget 0:\n${truncTextRes.stdout}`,
    );

    const truncJsonRes = runCli(
      ["body", "src/long.ts::longWorker", "--budget", "200", "--root", tsWs, "--actor", "smoke-ts", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(truncJsonRes.status, 0);
    const truncJsonEnv = parseJsonEnvelope(truncJsonRes, "unpacked TS budgeted body json");
    assert.equal(truncJsonEnv.ok, true);
    assert.equal(truncJsonEnv.result.truncated, true);
    assert.equal(truncJsonEnv.result.truncatedBy, "budget");

    // 7. Multi-file verify <f1> <f2> (clean batch exit 0 + fail-closed missing exit 2)
    const verifyCleanRes = runCli(
      ["verify", "src/alpha/cfg.ts", "src/beta/cfg.ts", "--root", tsWs, "--actor", "smoke-ts", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(
      verifyCleanRes.status,
      0,
      `multi-file clean TS verify must exit 0 (stdout=${verifyCleanRes.stdout}, stderr=${verifyCleanRes.stderr})`,
    );
    const verifyCleanEnv = parseJsonEnvelope(verifyCleanRes, "unpacked TS multi-file clean verify");
    assert.equal(verifyCleanEnv.ok, true);
    assert.equal(verifyCleanEnv.command, "verify");
    const verifyCleanBatch = extractBatchVerifyPayload(verifyCleanEnv, "unpacked TS clean verify batch");
    assert.equal(verifyCleanBatch.results.length, 2);
    for (const item of verifyCleanBatch.results) {
      assert.equal(item.status, "ok");
      assert.equal(item.result.verdict, "clean");
      assert.deepEqual(item.result.diagnostics, []);
    }

    const verifyMissingRes = runCli(
      ["verify", "src/alpha/cfg.ts", "src/missing.ts", "--root", tsWs, "--actor", "smoke-ts", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(verifyMissingRes.status, 2, "clean + missing multi-file verify must fail-closed exit 2");
    const verifyMissingEnv = parseJsonEnvelope(verifyMissingRes, "unpacked TS fail-closed verify");
    const verifyMissingBatch = extractBatchVerifyPayload(verifyMissingEnv, "unpacked TS fail-closed verify batch");
    assert.equal(verifyMissingBatch.results.length, 2);
    assert.equal(verifyMissingBatch.results[0].status, "ok");
    assert.equal(verifyMissingBatch.results[0].result.verdict, "clean");
    assert.equal(verifyMissingBatch.results[1].status, "error");
    assert.equal(verifyMissingBatch.results[1].error.code, "not-found");

    // 8. shape <file>::<Type> and shape <Type> --file <dir> (after proving bare ambiguity)
    const ambigShapeRes = runCli(
      ["shape", "ScopedConfig", "--lang", "ts", "--root", tsWs, "--actor", "smoke-ts", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(ambigShapeRes.status, 2, "bare ScopedConfig must be ambiguous across alpha/ and beta/");
    const ambigShapeEnv = parseJsonEnvelope(ambigShapeRes, "unpacked TS ambiguous shape");
    assert.equal(ambigShapeEnv.ok, false);
    assert.equal(ambigShapeEnv.error.code, "ambiguous-symbol");

    const inlineShapeRes = runCli(
      ["shape", "src/alpha/cfg.ts::ScopedConfig", "--root", tsWs, "--actor", "smoke-ts", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(
      inlineShapeRes.status,
      0,
      `TS shape <file>::<Type> must exit 0 (stdout=${inlineShapeRes.stdout}, stderr=${inlineShapeRes.stderr})`,
    );
    const inlineShapeEnv = parseJsonEnvelope(inlineShapeRes, "unpacked TS shape file::Type");
    assert.equal(inlineShapeEnv.ok, true);
    assert.equal(inlineShapeEnv.command, "shape");
    assert.equal(inlineShapeEnv.result.typeName, "ScopedConfig");
    assert.equal(inlineShapeEnv.result.languageId, "typescript");
    assert.equal(canon(inlineShapeEnv.result.definedIn), canon(path.join(tsWs, "src", "alpha", "cfg.ts")));
    assert.match(inlineShapeEnv.result.block, /alphaPort:\s*number/);

    const dirShapeRes = runCli(
      ["shape", "ScopedConfig", "--file", "src/beta", "--root", tsWs, "--actor", "smoke-ts", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
    );
    assert.equal(
      dirShapeRes.status,
      0,
      `TS shape --file <dir> must exit 0 (stdout=${dirShapeRes.stdout}, stderr=${dirShapeRes.stderr})`,
    );
    const dirShapeEnv = parseJsonEnvelope(dirShapeRes, "unpacked TS shape --file dir");
    assert.equal(dirShapeEnv.ok, true);
    assert.equal(dirShapeEnv.command, "shape");
    assert.equal(dirShapeEnv.result.typeName, "ScopedConfig");
    assert.equal(dirShapeEnv.result.languageId, "typescript");
    assert.equal(canon(dirShapeEnv.result.definedIn), canon(path.join(tsWs, "src", "beta", "cfg.ts")));
    assert.match(dirShapeEnv.result.block, /betaPort:\s*number/);

    // Conflict failure path: inline <file>::<Type> + conflicting --file -> exit 2 usage
    const conflictShapeRes = runCli(
      ["shape", "src/alpha/cfg.ts::ScopedConfig", "--file", "src/beta/cfg.ts", "--root", tsWs, "--actor", "smoke-ts", "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, env: competingEnv },
    );
    assert.equal(conflictShapeRes.status, 2, "conflicting inline file and --file must exit 2");
    const conflictShapeEnv = parseJsonEnvelope(conflictShapeRes, "unpacked TS shape conflict");
    assert.equal(conflictShapeEnv.ok, false);
    assert.equal(conflictShapeEnv.error.code, "usage");

    // 9. --actor smoke-ts recorded in stats --json (and overrides competing C80_AGENT_ID)
    const statsRes = runCli(["stats", "--root", tsWs, "--json"], {
      binPath: staged.unpackedBin,
      cwd: tsWs,
      runtimeDir,
      env: competingEnv,
    });
    assert.equal(statsRes.status, 0, `TS stats must exit 0 (stderr=${statsRes.stderr})`);
    const statsEnv = parseJsonEnvelope(statsRes, "unpacked TS stats");
    assert.equal(statsEnv.ok, true);
    assert.equal(statsEnv.command, "stats");
    assert.equal(statsEnv.result.running, true);
    const tsActor = statsEnv.result.byActor["smoke-ts"];
    assert.ok(tsActor, `expected byActor["smoke-ts"] in stats; got ${JSON.stringify(statsEnv.result.byActor)}`);
    assert.ok(tsActor.calls >= 8, `expected >= 8 recorded calls for smoke-ts, got ${tsActor.calls}`);
    assert.ok(tsActor.byCommand.body >= 4, `expected body calls recorded for smoke-ts: ${JSON.stringify(tsActor.byCommand)}`);
    assert.ok(tsActor.byCommand.shape >= 3, `expected shape calls recorded for smoke-ts: ${JSON.stringify(tsActor.byCommand)}`);
    assert.ok(tsActor.byCommand.verify >= 2, `expected verify calls recorded for smoke-ts: ${JSON.stringify(tsActor.byCommand)}`);
    assert.equal(
      statsEnv.result.byActor["env-ts-ignored"],
      undefined,
      `explicit --actor smoke-ts must override competing C80_AGENT_ID; got ${JSON.stringify(statsEnv.result.byActor)}`,
    );

    // 10. Warm status reports 0.7.2 and captures daemon PID
    const statusRes = runCli(["status", "--root", tsWs, "--json"], {
      binPath: staged.unpackedBin,
      cwd: tsWs,
      runtimeDir,
      env: competingEnv,
    });
    assert.equal(statusRes.status, 0);
    const statusEnv = parseJsonEnvelope(statusRes, "unpacked TS warm status");
    assert.equal(statusEnv.ok, true);
    assert.equal(statusEnv.result.running, true);
    assert.equal(statusEnv.result.version, EXPECTED_VERSION);
    daemonPid = statusEnv.result.pid;
    trackedPids.add(daemonPid);
  } finally {
    await stopAndAssertClean({
      binPath: staged.unpackedBin,
      runtimeDir,
      rootDir: tsWs,
      cwd: tsWs,
      pid: daemonPid,
      label: "Out-of-repo unpacked TS smoke",
    });
  }
});

test(
  "Out-of-repo unpacked tarball Rust E2E smoke (find # method & macro_rules! --kind macro, body src/lib.rs:1 header, outline inactive #[cfg] hint, shape src/lib.rs::<Type>, --actor smoke-rs in stats, status 0.7.2, clean stop)",
  { skip: !HAS_RUST ? "rust-analyzer and cargo required on PATH" : false },
  async () => {
    const staged = ensureStagedAndUnpacked();
    const runtimeDir = mkRuntimeDir("c80v94rsrt-");
    const outsideCwd = mkTempDir("c80v94rscwd-");
    const rsCrate = createRustSmokeCrate("c80v94rswk-");
    const competingEnv = { C80_AGENT_ID: "env-rs-ignored" };
    let daemonPid;

    try {
      // 1. find exact method shadowed by fuzzy type (SegmentWriter vs Lead::sent)
      const findSentRes = runCli(
        ["find", "sent", "--lang", "rs", "--root", rsCrate, "--actor", "smoke-rs", "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, env: competingEnv, timeoutMs: 90_000 },
      );
      assert.equal(
        findSentRes.status,
        0,
        `Rust find sent must exit 0 (stdout=${findSentRes.stdout}, stderr=${findSentRes.stderr})`,
      );
      const findSentEnv = parseJsonEnvelope(findSentRes, "unpacked Rust find sent");
      assert.equal(findSentEnv.ok, true);
      assert.equal(findSentEnv.command, "find");
      assert.equal(findSentEnv.result.languageId, "rust");
      const sentHit = (findSentEnv.result.matches || []).find(
        (m) => m.kind === "method" && (m.qualifiedName === "Lead::sent" || m.symbol === "sent"),
      );
      assert.ok(
        sentHit,
        `Rust find sent must include Lead::sent (not hidden by SegmentWriter); got ${JSON.stringify(findSentEnv.result.matches)}`,
      );
      assert.equal(sentHit.line, 19);

      // 2. find macro_rules! wake with --kind macro
      const findMacroRes = runCli(
        ["find", "wake", "--lang", "rs", "--kind", "macro", "--root", rsCrate, "--actor", "smoke-rs", "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
      );
      assert.equal(
        findMacroRes.status,
        0,
        `Rust find wake --kind macro must exit 0 (stdout=${findMacroRes.stdout}, stderr=${findMacroRes.stderr})`,
      );
      const findMacroEnv = parseJsonEnvelope(findMacroRes, "unpacked Rust find wake --kind macro");
      assert.equal(findMacroEnv.ok, true);
      assert.equal(findMacroEnv.command, "find");
      const wakeHit = (findMacroEnv.result.matches || []).find(
        (m) => m.symbol === "wake" && m.kind === "macro",
      );
      assert.ok(
        wakeHit,
        `Rust find wake --kind macro must return wake with kind: "macro"; got ${JSON.stringify(findMacroEnv.result.matches)}`,
      );
      assert.equal(wakeHit.line, 25);

      // 3. body src/lib.rs:1 returns kind: "header"
      const headerRes = runCli(
        ["body", "src/lib.rs:1", "--root", rsCrate, "--actor", "smoke-rs", "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
      );
      assert.equal(
        headerRes.status,
        0,
        `Rust body src/lib.rs:1 must exit 0 (stdout=${headerRes.stdout}, stderr=${headerRes.stderr})`,
      );
      const headerEnv = parseJsonEnvelope(headerRes, "unpacked Rust body src/lib.rs:1");
      assert.equal(headerEnv.ok, true);
      assert.equal(headerEnv.command, "body");
      assert.equal(headerEnv.result.kind, "header");
      assert.equal(headerEnv.result.symbol, "<header>");
      assert.equal(headerEnv.result.languageId, "rust");
      assert.equal(headerEnv.result.startLine, 1);
      assert.equal(headerEnv.result.imports, undefined);
      assert.match(headerEnv.result.body, /\/\/! Tarball smoke crate root header\./);
      assert.match(headerEnv.result.body, /#!\[allow\(dead_code\)\]/);
      assert.doesNotMatch(headerEnv.result.body, /pub struct SegmentWriter/);

      // 4. outline inactive #[cfg(...)] empty Rust file hint (JSON + text)
      const outlineJsonRes = runCli(
        ["outline", "src/thumb.rs", "--root", rsCrate, "--actor", "smoke-rs", "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
      );
      assert.equal(
        outlineJsonRes.status,
        0,
        `Rust outline src/thumb.rs must exit 0 (stdout=${outlineJsonRes.stdout}, stderr=${outlineJsonRes.stderr})`,
      );
      const outlineJsonEnv = parseJsonEnvelope(outlineJsonRes, "unpacked Rust outline thumb.rs json");
      assert.equal(outlineJsonEnv.ok, true);
      assert.equal(outlineJsonEnv.command, "outline");
      assert.equal(outlineJsonEnv.result.languageId, "rust");
      assert.deepEqual(outlineJsonEnv.result.symbols, []);
      assert.equal(outlineJsonEnv.result.inactiveCfgHint, true);
      assert.ok(
        outlineJsonEnv.meta.warnings.some((w) => /#\[cfg/i.test(w)),
        `expected inactive-#[cfg] warning in meta.warnings; got ${JSON.stringify(outlineJsonEnv.meta.warnings)}`,
      );

      const outlineTextRes = runCli(
        ["outline", "src/thumb.rs", "--root", rsCrate, "--actor", "smoke-rs"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
      );
      assert.equal(outlineTextRes.status, 0);
      assert.match(
        outlineTextRes.stdout,
        /\(0 active symbols; file contains inactive #\[cfg\(\.\.\.\)\] items\)/,
        `expected inactive-#[cfg] text hint:\n${outlineTextRes.stdout}`,
      );

      // 5. shape src/lib.rs::SegmentWriter (after proving bare SegmentWriter is ambiguous)
      const ambigShapeRes = runCli(
        ["shape", "SegmentWriter", "--lang", "rs", "--root", rsCrate, "--actor", "smoke-rs", "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
      );
      assert.equal(ambigShapeRes.status, 2, "bare SegmentWriter must be ambiguous across lib.rs and other.rs");
      const ambigShapeEnv = parseJsonEnvelope(ambigShapeRes, "unpacked Rust ambiguous shape");
      assert.equal(ambigShapeEnv.ok, false);
      assert.equal(ambigShapeEnv.error.code, "ambiguous-symbol");

      const inlineShapeRes = runCli(
        ["shape", "src/lib.rs::SegmentWriter", "--root", rsCrate, "--actor", "smoke-rs", "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, env: competingEnv, timeoutMs: 60_000 },
      );
      assert.equal(
        inlineShapeRes.status,
        0,
        `Rust shape src/lib.rs::SegmentWriter must exit 0 (stdout=${inlineShapeRes.stdout}, stderr=${inlineShapeRes.stderr})`,
      );
      const inlineShapeEnv = parseJsonEnvelope(inlineShapeRes, "unpacked Rust shape src/lib.rs::SegmentWriter");
      assert.equal(inlineShapeEnv.ok, true);
      assert.equal(inlineShapeEnv.command, "shape");
      assert.equal(inlineShapeEnv.result.typeName, "SegmentWriter");
      assert.equal(inlineShapeEnv.result.languageId, "rust");
      assert.equal(canon(inlineShapeEnv.result.definedIn), canon(path.join(rsCrate, "src", "lib.rs")));
      assert.match(inlineShapeEnv.result.block, /pub bytes_written:\s*u64/);

      // 6. --actor smoke-rs recorded in stats --json (and overrides competing C80_AGENT_ID)
      const statsRes = runCli(["stats", "--root", rsCrate, "--json"], {
        binPath: staged.unpackedBin,
        cwd: outsideCwd,
        runtimeDir,
        env: competingEnv,
      });
      assert.equal(statsRes.status, 0, `Rust stats must exit 0 (stderr=${statsRes.stderr})`);
      const statsEnv = parseJsonEnvelope(statsRes, "unpacked Rust stats");
      assert.equal(statsEnv.ok, true);
      assert.equal(statsEnv.command, "stats");
      assert.equal(statsEnv.result.running, true);
      const rsActor = statsEnv.result.byActor["smoke-rs"];
      assert.ok(rsActor, `expected byActor["smoke-rs"] in stats; got ${JSON.stringify(statsEnv.result.byActor)}`);
      assert.ok(rsActor.calls >= 7, `expected >= 7 recorded calls for smoke-rs, got ${rsActor.calls}`);
      assert.ok(rsActor.byCommand.find >= 2, `expected find calls recorded for smoke-rs: ${JSON.stringify(rsActor.byCommand)}`);
      assert.ok(rsActor.byCommand.body >= 1, `expected body call recorded for smoke-rs: ${JSON.stringify(rsActor.byCommand)}`);
      assert.ok(rsActor.byCommand.outline >= 2, `expected outline calls recorded for smoke-rs: ${JSON.stringify(rsActor.byCommand)}`);
      assert.ok(rsActor.byCommand.shape >= 2, `expected shape calls recorded for smoke-rs: ${JSON.stringify(rsActor.byCommand)}`);
      assert.equal(
        statsEnv.result.byActor["env-rs-ignored"],
        undefined,
        `explicit --actor smoke-rs must override competing C80_AGENT_ID; got ${JSON.stringify(statsEnv.result.byActor)}`,
      );

      // 7. Warm status reports 0.7.2 and captures daemon PID
      const statusRes = runCli(["status", "--root", rsCrate, "--json"], {
        binPath: staged.unpackedBin,
        cwd: outsideCwd,
        runtimeDir,
        env: competingEnv,
      });
      assert.equal(statusRes.status, 0);
      const statusEnv = parseJsonEnvelope(statusRes, "unpacked Rust warm status");
      assert.equal(statusEnv.ok, true);
      assert.equal(statusEnv.result.running, true);
      assert.equal(statusEnv.result.version, EXPECTED_VERSION);
      daemonPid = statusEnv.result.pid;
      trackedPids.add(daemonPid);
    } finally {
      await stopAndAssertClean({
        binPath: staged.unpackedBin,
        runtimeDir,
        rootDir: rsCrate,
        cwd: outsideCwd,
        pid: daemonPid,
        label: "Out-of-repo unpacked Rust smoke",
      });
    }
  },
);
