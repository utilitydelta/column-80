"use strict";

// Blind Oracle contract tests for session-v93 Phase 3 (`c80` CLI v0.7.1 —
// Section 6 Version, Help, Status, Docs, Skill, `AGENTS_POINTER`, Standalone
// Tarball Packaging, and Out-of-Repo TypeScript + Rust Tarball Smoke).
//
// Strictly black-box. Exercises `node dist/c80.cjs`,
// `node scripts/stage-cli-pkg.mjs`, `assertZeroVscodeCodeRefs`, and the
// unpacked standalone `@utilitydelta/c80@0.7.1` tarball strictly via their
// public CLI, JSON wire envelope, and packaging contracts (reading version,
// docs, skills, roadmap, and unpacked package files on disk solely to assert
// verbatim byte-for-byte parity and documented contract invariants).
//
// Run:
//   C80_AGENT_ID=v93-p3-l1-oracle SKIP_LIVE=1 node --test test/c80-v93-p3-oracle.test.cjs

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
const DEFAULT_AGENT_ID = process.env.C80_AGENT_ID || "v93-p3-l1-oracle";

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

const activeRuns = new Map();
const trackedPids = new Set();
const tempDirs = [];
const runtimeDirs = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80v93p3-") {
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
  const rel = path.relative(fs.realpathSync(parentDir), fs.realpathSync(candidatePath));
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
    C80_AGENT_ID: DEFAULT_AGENT_ID,
    ...extraEnv,
  };
  return env;
}

function runCli(args, { binPath = C80_BIN, cwd = REPO_ROOT, runtimeDir, env = {}, timeoutMs = 60_000 } = {}) {
  assert.ok(runtimeDir, "runCli requires an isolated runtimeDir");
  const rootIdx = args.indexOf("--root");
  if (rootIdx >= 0 && args[rootIdx + 1]) {
    const rootDir = path.resolve(cwd, args[rootIdx + 1]);
    activeRuns.set(`${binPath}\0${runtimeDir}\0${rootDir}`, { binPath, runtimeDir, rootDir });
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
// Fixture builders (outside column-80)
// ---------------------------------------------------------------------------

function createMinimalTsWorkspace(prefix = "c80v93ts-") {
  const ws = mkTempDir(prefix);
  assert.equal(isInsideDir(ws, REPO_ROOT), false, `temp TS workspace ${ws} must be outside repo root`);
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"), "dir");
  writeFile(
    path.join(ws, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          strict: true,
        },
        include: ["src/**/*"],
      },
      null,
      2,
    )}\n`,
  );
  writeFile(
    path.join(ws, "src", "target.ts"),
    [
      "export function targetOp(label: string, amount: number): string {",
      "  return `${label}:${amount}`;",
      "}",
      "",
    ].join("\n"),
  );
  const callerLines = ['import { targetOp } from "./target";', ""];
  for (let i = 1; i <= 12; i++) {
    callerLines.push(
      `export function callerSite_${i}(prefix: string): string {`,
      `  const normalized = prefix.trim().toUpperCase();`,
      `  return targetOp(normalized + "_site_${i}", ${i} * 100);`,
      "}",
      "",
    );
  }
  writeFile(path.join(ws, "src", "callers.ts"), callerLines.join("\n"));
  return ws;
}

function createLocklessRustSmokeCrate(prefix = "c80v93rs-") {
  const crateDir = mkTempDir(prefix);
  assert.equal(isInsideDir(crateDir, REPO_ROOT), false, `temp Rust crate ${crateDir} must be outside repo root`);
  writeFile(
    path.join(crateDir, "Cargo.toml"),
    [
      "[package]",
      'name = "v93_tarball_smoke"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
    ].join("\n"),
  );
  writeFile(
    path.join(crateDir, "src", "lib.rs"),
    [
      "pub trait Downloader {",
      "    fn list_objects(&self) -> usize;",
      "}",
      "",
      "pub struct SidecarDownloader;",
      "",
      "impl Downloader for SidecarDownloader {",
      "    fn list_objects(&self) -> usize {",
      "        42",
      "    }",
      "}",
      "",
      "pub fn run_generic<D: Downloader>(d: &D) -> usize {",
      "    d.list_objects()",
      "}",
      "",
      "pub struct Widget {",
      "    pub count: u32,",
      "}",
      "",
    ].join("\n"),
  );
  // Deliberately unlinked from src/lib.rs (no `mod orphan;`) despite an internal caller on line 6.
  writeFile(
    path.join(crateDir, "src", "orphan.rs"),
    [
      "pub fn orphan_helper() -> u32 {",
      "    7",
      "}",
      "",
      "pub fn orphan_caller() -> u32 {",
      "    orphan_helper()",
      "}",
      "",
    ].join("\n"),
  );
  return crateDir;
}

// ---------------------------------------------------------------------------
// Lazy standalone tarball staging & unpacking cache (outside column-80)
// ---------------------------------------------------------------------------

let stagedCache = null;

function ensureStagedAndUnpacked() {
  if (stagedCache) return stagedCache;

  const stageDir = mkTempDir("c80v93stage-");
  const unpackDir = mkTempDir("c80v93unpack-");
  assert.equal(isInsideDir(stageDir, REPO_ROOT), false, "stageDir must be outside repo root");
  assert.equal(isInsideDir(unpackDir, REPO_ROOT), false, "unpackDir must be outside repo root");

  const stageRes = spawnSync(process.execPath, [STAGE_SCRIPT, "--out", stageDir], {
    cwd: REPO_ROOT,
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
    timeout: 90_000,
  });
  assert.equal(
    stageRes.status,
    0,
    `stage-cli-pkg.mjs must exit 0 (status=${stageRes.status})\nstdout:\n${stageRes.stdout}\nstderr:\n${stageRes.stderr}`,
  );

  const tarballPath = path.join(stageDir, EXPECTED_TARBALL_NAME);
  assert.ok(
    fs.existsSync(tarballPath),
    `expected tarball ${EXPECTED_TARBALL_NAME} in ${stageDir}; found: ${JSON.stringify(fs.readdirSync(stageDir))}`,
  );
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

  stagedCache = {
    stageDir,
    unpackDir,
    tarballPath,
    entries,
    pkgRoot,
    unpackedBin,
  };
  return stagedCache;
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
// 1. Version, Help, Status, and Skill Parity (`"0.7.1"`)
// ===========================================================================

test("Section 6A: src/cli/version.ts exports C80_VERSION = 0.7.1", () => {
  const versionText = fs.readFileSync(VERSION_TS_PATH, "utf8");
  const match = versionText.match(/export\s+const\s+C80_VERSION\s*=\s*"([^"]+)"/);
  assert.ok(match, `expected export const C80_VERSION = "..." in ${VERSION_TS_PATH}`);
  assert.equal(
    match[1],
    EXPECTED_VERSION,
    `C80_VERSION in src/cli/version.ts must be "${EXPECTED_VERSION}"`,
  );
});

test("Section 6A: --version, -v, --help, -h exit 0 with 0.7.1, callers --budget docs, and zero daemon spawn", async (t) => {
  let helpStdout = null;
  const assertHelpOutput = (res, flagName) => {
    assert.equal(res.stderr, "", `${flagName}: must emit empty stderr`);
    assert.match(res.stdout, /c80 <command> \[options\]/, `${flagName}: must print usage header`);
    const callersLine = res.stdout
      .split(/\r?\n/)
      .find((line) => /^\s*callers\s+/.test(line));
    assert.ok(callersLine, `${flagName}: must contain a callers command usage line`);
    assert.match(
      callersLine,
      /\[--budget <tokens>\]/,
      `${flagName}: callers line must document [--budget <tokens>]; got: ${callersLine}`,
    );
    for (const cmd of ["find", "verify", "shape", "callers", "refs", "outline", "body", "pack", "skill", "stats", "warm", "status", "stop"]) {
      assert.match(
        res.stdout,
        new RegExp(`^\\s*${cmd}\\b`, "m"),
        `${flagName}: must document command "${cmd}"`,
      );
    }
  };

  const cases = [
    {
      name: "--version",
      args: ["--version"],
      check(res) {
        assert.equal(res.stdout.trim(), EXPECTED_VERSION, "--version must output 0.7.1");
        assert.equal(res.stderr, "", "--version must emit empty stderr");
      },
    },
    {
      name: "-v",
      args: ["-v"],
      check(res) {
        assert.equal(res.stdout.trim(), EXPECTED_VERSION, "-v must output 0.7.1");
        assert.equal(res.stderr, "", "-v must emit empty stderr");
      },
    },
    {
      name: "--help",
      args: ["--help"],
      check(res) {
        helpStdout = res.stdout;
        assertHelpOutput(res, "--help");
      },
    },
    {
      name: "-h",
      args: ["-h"],
      check(res) {
        if (helpStdout !== null) {
          assert.equal(res.stdout, helpStdout, "-h output must match --help byte-for-byte");
        }
        assertHelpOutput(res, "-h");
      },
    },
  ];

  for (const row of cases) {
    await t.test(`flag ${row.name}`, () => {
      const runtimeDir = mkRuntimeDir("c80v93ver-");
      const res = runCli(row.args, { runtimeDir });
      assert.equal(
        res.status,
        0,
        `row "${row.name}": expected exit 0, got ${res.status} (stderr=${res.stderr})`,
      );
      assertZeroDaemonSpawn({
        runtimeDir,
        rootDir: REPO_ROOT,
        label: `row "${row.name}"`,
      });
      row.check(res);
    });
  }
});

test("Section 6A: c80 skill reports 0.7.1, zero daemon spawn, byte-identical skill markdown, and exact 2-line AGENTS_POINTER parity", () => {
  const runtimeDir = mkRuntimeDir("c80v93sk-");
  const installDir = mkTempDir("c80v93skinst-");

  const skillJsonRes = runCli(["skill", "--json"], { runtimeDir });
  assert.equal(skillJsonRes.status, 0, `c80 skill --json must exit 0 (stderr=${skillJsonRes.stderr})`);
  const skillJson = parseJsonEnvelope(skillJsonRes, "c80 skill --json");
  assert.equal(skillJson.ok, true, "c80 skill --json ok must be true");
  assert.equal(skillJson.command, "skill", "c80 skill --json command must be 'skill'");
  assert.equal(
    skillJson.result.version,
    EXPECTED_VERSION,
    `c80 skill --json result.version must be "${EXPECTED_VERSION}"`,
  );
  assert.equal(typeof skillJson.result.skillMarkdown, "string", "result.skillMarkdown must be string");
  assert.ok(skillJson.result.skillMarkdown.length > 500, "result.skillMarkdown must be non-trivial");
  assert.equal(typeof skillJson.result.agentsPointer, "string", "result.agentsPointer must be string");

  const skillTextRes = runCli(["skill"], { runtimeDir });
  assert.equal(skillTextRes.status, 0, `c80 skill must exit 0 (stderr=${skillTextRes.stderr})`);
  assert.equal(skillTextRes.stderr, "", "c80 skill must emit empty stderr");

  const pointerTextRes = runCli(["skill", "--pointer"], { runtimeDir });
  assert.equal(pointerTextRes.status, 0, `c80 skill --pointer must exit 0 (stderr=${pointerTextRes.stderr})`);
  assert.equal(pointerTextRes.stderr, "", "c80 skill --pointer must emit empty stderr");

  const pointerJsonRes = runCli(["skill", "--pointer", "--json"], { runtimeDir });
  assert.equal(pointerJsonRes.status, 0, "c80 skill --pointer --json must exit 0");
  const pointerJson = parseJsonEnvelope(pointerJsonRes, "c80 skill --pointer --json");
  assert.equal(pointerJson.ok, true);
  assert.equal(pointerJson.result.version, EXPECTED_VERSION);
  assert.equal(pointerJson.result.agentsPointer, skillJson.result.agentsPointer);

  const installRes = runCli(["skill", "--install", "--target", "all", "--dir", installDir, "--json"], { runtimeDir });
  assert.equal(installRes.status, 0, `c80 skill --install must exit 0 (stderr=${installRes.stderr})`);
  const installJson = parseJsonEnvelope(installRes, "c80 skill --install --json");
  assert.equal(installJson.ok, true);
  assert.equal(installJson.result.version, EXPECTED_VERSION);
  assert.ok(Array.isArray(installJson.result.written) && installJson.result.written.length === 2);

  assertZeroDaemonSpawn({
    runtimeDir,
    rootDir: REPO_ROOT,
    label: "c80 skill commands",
  });

  // Byte-identical SKILL.md parity table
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

  const skillParityRows = [
    { name: "c80 skill --json result.skillMarkdown", actual: skillJson.result.skillMarkdown },
    { name: "c80 skill CLI text stdout", actual: skillTextRes.stdout },
    { name: ".claude/skills/c80/SKILL.md", actual: claudeMd },
    { name: ".agents/skills/c80/SKILL.md", actual: agentsSkillMd },
    { name: "c80 skill --install .claude/skills/c80/SKILL.md", actual: installedClaudeMd },
    { name: "c80 skill --install .agents/skills/c80/SKILL.md", actual: installedAgentsMd },
  ];
  for (const row of skillParityRows) {
    assert.equal(
      row.actual,
      templateMd,
      `byte-identical SKILL.md parity failed for "${row.name}" vs docs/c80-cli/SKILL-template.md`,
    );
  }

  // Exact 2-line bullet AGENTS_POINTER structure and 6-way parity table
  const pointer = skillJson.result.agentsPointer.trim();
  const pointerLines = pointer.split(/\r?\n/);
  assert.equal(
    pointerLines.length,
    2,
    `AGENTS_POINTER must be exactly 2 bullet lines, got ${pointerLines.length}`,
  );
  for (let i = 0; i < pointerLines.length; i++) {
    assert.ok(
      pointerLines[i].startsWith("- "),
      `AGENTS_POINTER line ${i + 1} must start with "- ": ${pointerLines[i]}`,
    );
  }
  for (const requiredVerb of ["c80 find", "c80 shape", "c80 outline", "c80 body", "c80 pack", "c80 callers", "c80 refs", "c80 verify"]) {
    assert.ok(
      pointer.includes(requiredVerb),
      `AGENTS_POINTER must reference "${requiredVerb}"`,
    );
  }

  const readmeMd = fs.readFileSync(CLI_README_PATH, "utf8");
  const agentsMd = fs.readFileSync(AGENTS_MD_PATH, "utf8");

  const pointerParityRows = [
    { name: "c80 skill --pointer stdout", actual: pointerTextRes.stdout.trim() },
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
  for (const row of pointerParityRows) {
    assert.equal(
      row.actual,
      pointer,
      `exact 2-line AGENTS_POINTER parity failed for "${row.name}"`,
    );
  }
});

test("Section 6A: c80 status --json is strictly non-spawning when cold and reports version 0.7.1 when warm", async () => {
  const runtimeDir = mkRuntimeDir("c80v93st-");
  const ws = createMinimalTsWorkspace("c80v93stws-");
  let daemonPid;

  try {
    // 1. Cold status: strictly non-spawning
    assertZeroDaemonSpawn({
      runtimeDir,
      rootDir: ws,
      cwd: ws,
      label: "cold status",
    });

    // 2. Warm the TS daemon
    const warmRes = runCli(["warm", "--root", ws, "--lang", "ts", "--json"], {
      cwd: ws,
      runtimeDir,
      timeoutMs: 60_000,
    });
    assert.equal(warmRes.status, 0, `c80 warm must exit 0 (stderr=${warmRes.stderr})`);
    const warmEnv = parseJsonEnvelope(warmRes, "c80 warm");
    assert.equal(warmEnv.ok, true, "c80 warm ok must be true");
    assert.equal(warmEnv.command, "warm", "c80 warm command must be 'warm'");

    // 3. Warm status: assert every field of the answer including version 0.7.1
    const statusRes = runCli(["status", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir,
    });
    assert.equal(statusRes.status, 0, `warm status must exit 0 (stderr=${statusRes.stderr})`);
    const statusEnv = parseJsonEnvelope(statusRes, "warm status");
    assert.equal(statusEnv.ok, true, "warm status ok must be true");
    assert.equal(statusEnv.command, "status", "warm status command must be 'status'");
    assert.equal(statusEnv.result.running, true, "warm status must report running: true");
    assert.ok(
      Number.isInteger(statusEnv.result.pid) && statusEnv.result.pid > 1,
      `warm status must report live integer pid, got ${statusEnv.result.pid}`,
    );
    daemonPid = statusEnv.result.pid;
    trackedPids.add(daemonPid);
    assert.equal(
      statusEnv.result.version,
      EXPECTED_VERSION,
      `warm status result.version must be "${EXPECTED_VERSION}"`,
    );
    assert.equal(typeof statusEnv.result.socketPath, "string");
    assert.ok(fs.existsSync(statusEnv.result.socketPath), "warm status socketPath must exist on disk");
    assert.ok(
      Number.isFinite(statusEnv.result.idleMs) && statusEnv.result.idleMs > 0,
      `warm status idleMs must be positive number, got ${statusEnv.result.idleMs}`,
    );
    assert.ok(Array.isArray(statusEnv.result.extractors), "warm status extractors must be an array");
  } finally {
    await stopAndAssertClean({
      runtimeDir,
      rootDir: ws,
      cwd: ws,
      pid: daemonPid,
      label: "Section 6A warm status",
    });
  }
});

// ===========================================================================
// 2. Complete `v0.7.1` Documentation Verification
// ===========================================================================

test("Section 6B: SKILL-template.md and docs/c80-cli/README.md document all 5 v0.7.1 highlights", async (t) => {
  const docs = [
    {
      name: "docs/c80-cli/SKILL-template.md",
      text: fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8"),
      level: 2,
      isSkill: true,
    },
    {
      name: "docs/c80-cli/README.md",
      text: fs.readFileSync(CLI_README_PATH, "utf8"),
      level: 3,
      isSkill: false,
    },
  ];

  const assertPattern = (text, re, message) => {
    assert.ok(re.test(text), `${message} (missing pattern ${re})`);
  };

  const highlights = [
    {
      id: "H1 body --max-lines 40 match-arm/handler tip",
      assertDoc(doc) {
        assertPattern(
          doc.text,
          /c80\s+body\s+[^\n`]*:(?:<line>|\d+)[^\n`]*--max-lines\s+40/i,
          `${doc.name}: must document \`c80 body <file>:<line> --max-lines 40\``,
        );
        assertPattern(
          doc.text,
          /match\s+arm/i,
          `${doc.name}: must explain the --max-lines 40 tip for reading a single match arm`,
        );
        assertPattern(
          doc.text,
          /handler/i,
          `${doc.name}: must mention reading a window inside a long handler`,
        );
      },
    },
    {
      id: "H2 callers --budget <tokens> (default 2000, 0 unlimited)",
      assertDoc(doc) {
        const callersSec = extractMarkdownSection(
          doc.text,
          new RegExp(`^#{${doc.level}}\\s+\`c80 callers\``),
          doc.level,
        );
        assert.ok(callersSec, `${doc.name}: missing \`c80 callers\` section`);
        assertPattern(callersSec, /--budget\b/, `${doc.name}: callers section must document --budget`);
        assertPattern(callersSec, /\b2000\b/, `${doc.name}: callers section must document default 2000 budget`);
        assertPattern(
          callersSec,
          /(?:--budget\s+0|\b0\b[^.\n]{0,30}unlimited)/i,
          `${doc.name}: callers section must document 0 = unlimited for --budget`,
        );
        if (doc.isSkill) {
          const synopsisLine = callersSec
            .split(/\r?\n/)
            .find((line) => /^c80 callers <target\.\.\.>/.test(line.trim()));
          assert.ok(synopsisLine, `${doc.name}: missing \`c80 callers <target...>\` synopsis line`);
          assertPattern(
            synopsisLine,
            /\[--budget <tokens>\]/,
            `${doc.name}: callers synopsis must include [--budget <tokens>]; got: ${synopsisLine}`,
          );
        }
      },
    },
    {
      id: "H3 Rust trait-impl dispatch & detached/unlinked file provenZero: false honesty",
      assertDoc(doc) {
        const callersSec = extractMarkdownSection(
          doc.text,
          new RegExp(`^#{${doc.level}}\\s+\`c80 callers\``),
          doc.level,
        );
        const refsSec = extractMarkdownSection(
          doc.text,
          new RegExp(`^#{${doc.level}}\\s+\`c80 refs\``),
          doc.level,
        );
        assert.ok(callersSec, `${doc.name}: missing \`c80 callers\` section`);
        assert.ok(refsSec, `${doc.name}: missing \`c80 refs\` section`);
        const combined = `${callersSec}\n${refsSec}`;

        assertPattern(
          combined,
          /rust-trait-impl-dispatch/,
          `${doc.name}: callers/refs honesty must document \`rust-trait-impl-dispatch\``,
        );
        assertPattern(
          combined,
          /rust-detached-file/,
          `${doc.name}: callers/refs honesty must document \`rust-detached-file\``,
        );
        for (const [secName, secText] of [["callers", callersSec], ["refs", refsSec]]) {
          assertPattern(
            secText,
            /(?:trait[- ]impl|impl\s+Trait\s+for\s+Type)/i,
            `${doc.name} (${secName}): must document Rust trait-impl dispatch honesty`,
          );
          assertPattern(
            secText,
            /(?:detached|unlinked|non-Cargo)/i,
            `${doc.name} (${secName}): must document detached/unlinked Rust file honesty`,
          );
          assertPattern(
            secText,
            /provenZero[^.\n]{0,45}false/i,
            `${doc.name} (${secName}): must document provenZero: false`,
          );
        }
      },
    },
    {
      id: "H4 TraitName::method trait-first disambiguation & Trait for Type::method addressing",
      assertDoc(doc) {
        assertPattern(
          doc.text,
          /(?:<file>::)?(?:TraitName|Trait|<Trait(?:Name)?>)::(?:method|<method>)/i,
          `${doc.name}: must document <file>::TraitName::method addressing`,
        );
        assertPattern(
          doc.text,
          /(?:prefer|prioritiz|trait-first)[^.\n]{0,120}trait|trait[^.\n]{0,120}(?:ahead\s+of|over|before)[^.\n]{0,80}impl/i,
          `${doc.name}: must explain trait-first disambiguation ahead of impl blocks`,
        );
        assertPattern(
          doc.text,
          /\bfor\s+(?:Type|<Type>|[A-Z][A-Za-z0-9_]*)(?:<[^>]*>)?::(?:method|<member>|<method>|[a-z_][a-z0-9_]*)/,
          `${doc.name}: must document <file>::Trait for Type::method addressing`,
        );
      },
    },
    {
      id: "H5 Zero-mutation bounded Rust discovery & --root workspace preference in shape",
      assertDoc(doc) {
        for (const skipDir of ["spikes", "scratch", "sessions"]) {
          assertPattern(
            doc.text,
            new RegExp(`\\b${skipDir}\\b`, "i"),
            `${doc.name}: must document skipped directory "${skipDir}"`,
          );
        }
        assertPattern(doc.text, /--locked/, `${doc.name}: must document --locked Cargo hygiene`);
        assertPattern(doc.text, /Cargo\.lock/, `${doc.name}: must document zero Cargo.lock mutation/creation`);
        assertPattern(
          doc.text,
          /lockless|without\s+(?:an?\s+existing\s+)?`?Cargo\.lock`?/i,
          `${doc.name}: must document skipping lockless nested crates`,
        );

        const shapeSec = extractMarkdownSection(
          doc.text,
          new RegExp(`^#{${doc.level}}\\s+\`c80 shape\``),
          doc.level,
        );
        assert.ok(shapeSec, `${doc.name}: missing \`c80 shape\` section`);
        assertPattern(shapeSec, /--root/, `${doc.name} (shape): must mention --root`);
        assertPattern(
          shapeSec,
          /(?:prefer|prioritiz|ahead\s+of)[^.\n]{0,160}(?:--root|workspace|in-`?--root`?|path[- ]dep|out-of-root|external)|(?:--root|workspace)[^.\n]{0,160}(?:prefer|prioritiz|ahead\s+of)[^.\n]{0,160}(?:path[- ]dep|out-of-root|external)/i,
          `${doc.name} (shape): must document --root workspace candidate preference ahead of external/out-of-root path dependencies`,
        );
      },
    },
  ];

  for (const doc of docs) {
    for (const h of highlights) {
      await t.test(`${doc.name} :: ${h.id}`, (sub) => {
        if (doc.isSkill) {
          sub.skip("SKILL-template.md trimmed to <12 KB (T1-6); exhaustive docs remain verified in docs/c80-cli/README.md");
          return;
        }
        h.assertDoc(doc);
      });
    }
  }
});

test("Section 6B: docs/cli-roadmap.md marks Session 4G (v0.7.1) Done and references session-v93/goal.md", (t) => {
  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const roadmap = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");

  // 1. Session Overview table row for 4G (v0.7.1)
  const overviewRow = roadmap
    .split(/\r?\n/)
    .find((line) => /^\|\s*\*\*4G\s*\(`v0\.7\.1`\)\*\*\s*\|/.test(line));
  assert.ok(overviewRow, "docs/cli-roadmap.md must have an Overview table row for **4G (`v0.7.1`)**");
  const cells = overviewRow
    .split("|")
    .slice(1, -1)
    .map((c) => c.trim());
  assert.equal(cells.length, 4, `expected 4 table columns in 4G overview row; got: ${overviewRow}`);
  const [, , goalCell, statusCell] = cells;
  assert.match(
    goalCell,
    /session-v93\/goal\.md/,
    `Session 4G overview Goal file cell must reference session-v93/goal.md; got: "${goalCell}"`,
  );
  assert.match(
    statusCell,
    /\bDone\b/i,
    `Session 4G overview Status cell must mark Done; got: "${statusCell}"`,
  );
  assert.doesNotMatch(
    statusCell,
    /\b(?:Planned|Next)\b/i,
    `Session 4G overview Status cell must not still say Planned/Next; got: "${statusCell}"`,
  );

  // 2. Detailed Session 4G section heading and goal reference
  const section4g = extractMarkdownSection(roadmap, /^##\s+Session\s+4G\b/, 2);
  assert.ok(section4g, "docs/cli-roadmap.md must have a `## Session 4G` detail section");
  const heading = section4g.split(/\r?\n/)[0];
  assert.match(heading, /v0\.7\.1/, `Session 4G heading must include v0.7.1; got: "${heading}"`);
  assert.match(heading, /\bDONE\b/i, `Session 4G heading must mark DONE; got: "${heading}"`);
  assert.doesNotMatch(
    heading,
    /\b(?:Next|Planned)\b/i,
    `Session 4G heading must not still say Next/Planned; got: "${heading}"`,
  );
  assert.match(
    section4g,
    /session-v93\/goal\.md/,
    "Session 4G detail section must reference session-v93/goal.md",
  );
});

// ===========================================================================
// 3. Standalone Packaging & Out-of-Repo Tarball Smoke (`@utilitydelta/c80@0.7.1`)
// ===========================================================================

test("Section 6C: stage-cli-pkg.mjs stages @utilitydelta/c80@0.7.1 with exact 7 entries, zero vscode refs, and byte-identical assets", async () => {
  const staged = ensureStagedAndUnpacked();

  // Exact 7 tarball entries
  assert.deepEqual(
    staged.entries,
    [...EXPECTED_TARBALL_ENTRIES].sort(),
    `tarball entries must match exact 7-file standalone contract`,
  );

  // package.json metadata contract (assert every relevant field)
  const rootPkg = JSON.parse(fs.readFileSync(ROOT_PKG_JSON_PATH, "utf8"));
  const stagedPkg = JSON.parse(fs.readFileSync(path.join(staged.pkgRoot, "package.json"), "utf8"));
  assert.equal(stagedPkg.name, EXPECTED_PKG_NAME, "staged package.json name");
  assert.equal(stagedPkg.version, EXPECTED_VERSION, "staged package.json version");
  assert.equal(stagedPkg.license, "Apache-2.0", "staged package.json license");
  assert.deepEqual(stagedPkg.bin, { c80: "dist/c80.cjs" }, "staged package.json bin");
  assert.equal(typeof stagedPkg.engines?.node, "string", "staged package.json engines.node");
  assert.ok(stagedPkg.engines.node.length > 0, "staged package.json engines.node non-empty");
  assert.deepEqual(
    Object.keys(stagedPkg.dependencies || {}),
    ["pyright"],
    `staged package.json dependencies must contain ONLY pyright (zero new runtime deps); got ${JSON.stringify(stagedPkg.dependencies)}`,
  );
  assert.equal(
    stagedPkg.dependencies.pyright,
    rootPkg.dependencies.pyright,
    "staged pyright version range must match root package.json",
  );
  assert.equal(stagedPkg.devDependencies, undefined, "staged package.json must omit devDependencies");
  assert.equal(stagedPkg.optionalDependencies, undefined, "staged package.json must omit optionalDependencies");
  assert.equal(stagedPkg.peerDependencies, undefined, "staged package.json must omit peerDependencies");
  assert.equal(stagedPkg.engines.vscode, undefined, "staged package.json engines must omit vscode");
  assert.equal(stagedPkg.contributes, undefined, "staged package.json must omit VS Code contributes");
  assert.equal(stagedPkg.activationEvents, undefined, "staged package.json must omit VS Code activationEvents");
  assert.equal(stagedPkg.main, undefined, "staged package.json must omit VS Code extension main");
  for (const key of Object.keys(stagedPkg)) {
    assert.doesNotMatch(key, /vscode/i, `staged package.json must not contain vscode key "${key}"`);
  }
  for (const key of Object.keys(stagedPkg.engines || {})) {
    assert.doesNotMatch(key, /vscode/i, `staged package.json engines must not contain vscode key "${key}"`);
  }

  // AST-level zero vscode code refs across all 3 staged bundles (+ negative falsification proof)
  const { assertZeroVscodeCodeRefs } = await import(pathToFileURL(STAGE_SCRIPT).href);
  assert.equal(typeof assertZeroVscodeCodeRefs, "function", "stage-cli-pkg.mjs must export assertZeroVscodeCodeRefs");

  for (const bundle of ["c80.cjs", "c80d.cjs", "tsWorker.cjs"]) {
    const bundlePath = path.join(staged.pkgRoot, "dist", bundle);
    assert.ok(fs.existsSync(bundlePath), `missing unpacked bundle ${bundlePath}`);
    assert.doesNotThrow(
      () => assertZeroVscodeCodeRefs(bundlePath),
      `unpacked bundle ${bundle} must have zero AST-level vscode code references`,
    );
  }

  // Failure-path verification: prove assertZeroVscodeCodeRefs rejects real vscode imports
  const probeDir = mkTempDir("c80v93ast-");
  const badBundle = path.join(probeDir, "bad.cjs");
  writeFile(badBundle, 'const vs = require("vscode"); module.exports = vs;\n');
  assert.throws(
    () => assertZeroVscodeCodeRefs(badBundle),
    /vscode code reference detected/i,
    "assertZeroVscodeCodeRefs must throw on an actual require('vscode') bundle",
  );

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

test("Section 6C: Out-of-repo unpacked tarball TypeScript smoke (--version, cold status, callers --usages --budget 300, failure path, clean stop)", async () => {
  const staged = ensureStagedAndUnpacked();
  const runtimeDir = mkRuntimeDir("c80v93tsrt-");
  const tsWs = createMinimalTsWorkspace("c80v93tswk-");
  let daemonPid;

  try {
    // 1. --version from unpacked binary outside column-80 -> 0.7.1, zero daemon spawn
    const verRes = runCli(["--version"], {
      binPath: staged.unpackedBin,
      cwd: tsWs,
      runtimeDir,
    });
    assert.equal(verRes.status, 0, `unpacked --version must exit 0 (stderr=${verRes.stderr})`);
    assert.equal(verRes.stdout.trim(), EXPECTED_VERSION, "unpacked --version must print 0.7.1");
    assert.equal(verRes.stderr, "", "unpacked --version must have empty stderr");

    // 2. Cold status -> running: false, strictly non-spawning
    assertZeroDaemonSpawn({
      binPath: staged.unpackedBin,
      runtimeDir,
      rootDir: tsWs,
      cwd: tsWs,
      label: "unpacked TS cold status",
    });

    // 3. Prove scenario actually happens: unbudgeted --usages exceeds 1,200 B
    const fullTextRes = runCli(
      ["callers", "src/target.ts::targetOp", "--usages", "--budget", "0", "--root", tsWs],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, timeoutMs: 60_000 },
    );
    assert.equal(
      fullTextRes.status,
      0,
      `unpacked TS callers --budget 0 must exit 0 (stderr=${fullTextRes.stderr})`,
    );
    const fullBytes = Buffer.byteLength(fullTextRes.stdout, "utf8");
    assert.ok(
      fullBytes > 1_200,
      `fixture must exceed 1,200 B when unbudgeted so --budget 300 actually trims (got ${fullBytes} B)`,
    );

    // 4. Budgeted text mode (--budget 300 => <= 1,200 B)
    const budgetedTextRes = runCli(
      ["callers", "src/target.ts::targetOp", "--usages", "--budget", "300", "--root", tsWs],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, timeoutMs: 60_000 },
    );
    assert.equal(
      budgetedTextRes.status,
      0,
      `unpacked TS callers --budget 300 text must exit 0 (stderr=${budgetedTextRes.stderr})`,
    );
    const budgetedBytes = Buffer.byteLength(budgetedTextRes.stdout, "utf8");
    assert.ok(
      budgetedBytes > 0 && budgetedBytes <= 1_200,
      `unpacked TS callers --budget 300 must fit within 1,200 B; got ${budgetedBytes} B`,
    );

    // 5. Budgeted JSON mode (--budget 300 => truncated: true, blastCount preserved)
    const budgetedJsonRes = runCli(
      ["callers", "src/target.ts::targetOp", "--usages", "--budget", "300", "--root", tsWs, "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir, timeoutMs: 60_000 },
    );
    assert.equal(
      budgetedJsonRes.status,
      0,
      `unpacked TS callers --budget 300 --json must exit 0 (stderr=${budgetedJsonRes.stderr})`,
    );
    const budgetedEnv = parseJsonEnvelope(budgetedJsonRes, "unpacked TS callers --budget 300 --json");
    assert.equal(budgetedEnv.ok, true);
    assert.equal(budgetedEnv.command, "callers");
    assert.equal(budgetedEnv.result.symbol, "targetOp");
    assert.equal(budgetedEnv.result.languageId, "typescript");
    assert.equal(budgetedEnv.result.blastCount, 12, "true workspace blastCount must remain 12 under truncation");
    assert.equal(budgetedEnv.result.truncated, true, "--budget 300 must report truncated: true");
    assert.equal(budgetedEnv.result.provenZero, false);
    assert.ok(Array.isArray(budgetedEnv.result.callers), "result.callers must be an array");
    assert.ok(Array.isArray(budgetedEnv.result.usages), "result.usages must be an array");
    assert.ok(
      budgetedEnv.result.usages.length < 12,
      `expected --budget 300 to drop trailing usages (< 12), got ${budgetedEnv.result.usages.length}`,
    );

    // 6. Failure path: negative --budget rejected cleanly with exit 2 usage
    const badBudgetRes = runCli(
      ["callers", "src/target.ts::targetOp", "--budget", "-1", "--root", tsWs, "--json"],
      { binPath: staged.unpackedBin, cwd: tsWs, runtimeDir },
    );
    assert.equal(badBudgetRes.status, 2, "negative --budget must exit 2");
    const badBudgetEnv = parseJsonEnvelope(badBudgetRes, "unpacked TS callers --budget -1");
    assert.equal(badBudgetEnv.ok, false);
    assert.equal(badBudgetEnv.command, "callers");
    assert.equal(badBudgetEnv.error.code, "usage");
    assert.match(badBudgetEnv.error.message, /--budget must be a non-negative integer/i);

    // 7. Warm status reports 0.7.1 and captures daemon PID for clean reap
    const statusRes = runCli(["status", "--root", tsWs, "--json"], {
      binPath: staged.unpackedBin,
      cwd: tsWs,
      runtimeDir,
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
      label: "Section 6C unpacked TS smoke",
    });
  }
});

test(
  "Section 6C: Out-of-repo unpacked tarball Rust smoke (trait-impl honesty, detached file honesty, Trait for Type::method body, shape --root with zero Cargo.lock)",
  { skip: !HAS_RUST ? "rust-analyzer and cargo required on PATH" : false },
  async () => {
    const staged = ensureStagedAndUnpacked();
    const runtimeDir = mkRuntimeDir("c80v93rsrt-");
    const outsideCwd = mkTempDir("c80v93rscwd-");
    const rsCrate = createLocklessRustSmokeCrate("c80v93rswk-");
    const lockfilePath = path.join(rsCrate, "Cargo.lock");
    let daemonPid;

    assert.equal(fs.existsSync(lockfilePath), false, "fixture must start without Cargo.lock");

    try {
      // 1. shape with --root from outside crate -> exits 0, zero Cargo.lock created
      const shapeRes = runCli(["shape", "Widget", "--lang", "rs", "--root", rsCrate, "--json"], {
        binPath: staged.unpackedBin,
        cwd: outsideCwd,
        runtimeDir,
        timeoutMs: 90_000,
      });
      assert.equal(
        shapeRes.status,
        0,
        `unpacked Rust shape --root must exit 0 (stdout=${shapeRes.stdout}, stderr=${shapeRes.stderr})`,
      );
      const shapeEnv = parseJsonEnvelope(shapeRes, "unpacked Rust shape --root");
      assert.equal(shapeEnv.ok, true);
      assert.equal(shapeEnv.command, "shape");
      assert.equal(shapeEnv.result.typeName, "Widget");
      assert.equal(shapeEnv.result.languageId, "rust");
      assert.equal(
        fs.realpathSync(shapeEnv.result.definedIn),
        fs.realpathSync(path.join(rsCrate, "src", "lib.rs")),
      );
      assert.equal(shapeEnv.result.definedLine, 17);
      assert.match(shapeEnv.result.block, /pub count:\s*u32/);
      assert.equal(
        fs.existsSync(lockfilePath),
        false,
        "shape --root must NOT create Cargo.lock in a standalone lockless crate",
      );

      // 2. body on `Trait for Type::method` -> exits 0 with exact impl method span
      const bodyRes = runCli(
        ["body", "src/lib.rs::Downloader for SidecarDownloader::list_objects", "--root", rsCrate, "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, timeoutMs: 60_000 },
      );
      assert.equal(
        bodyRes.status,
        0,
        `unpacked Rust body Trait for Type::method must exit 0 (stdout=${bodyRes.stdout}, stderr=${bodyRes.stderr})`,
      );
      const bodyEnv = parseJsonEnvelope(bodyRes, "unpacked Rust body Trait for Type::method");
      assert.equal(bodyEnv.ok, true);
      assert.equal(bodyEnv.command, "body");
      assert.equal(bodyEnv.result.languageId, "rust");
      assert.equal(bodyEnv.result.kind, "method");
      assert.equal(bodyEnv.result.defLine, 8);
      assert.equal(bodyEnv.result.startLine, 8);
      assert.equal(bodyEnv.result.endLine, 10);
      assert.match(bodyEnv.result.body, /fn list_objects\(&self\) -> usize/);
      assert.match(bodyEnv.result.body, /\b42\b/);

      // 3. callers on trait-impl method -> provenZero: false + rust-trait-impl-dispatch:
      const implCallersRes = runCli(
        ["callers", "src/lib.rs::Downloader for SidecarDownloader::list_objects", "--root", rsCrate, "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, timeoutMs: 60_000 },
      );
      assert.equal(
        implCallersRes.status,
        0,
        `unpacked Rust callers on trait-impl method must exit 0 (stdout=${implCallersRes.stdout}, stderr=${implCallersRes.stderr})`,
      );
      const implCallersEnv = parseJsonEnvelope(implCallersRes, "unpacked Rust trait-impl callers");
      assert.equal(implCallersEnv.ok, true);
      assert.equal(implCallersEnv.command, "callers");
      assert.equal(implCallersEnv.result.languageId, "rust");
      assert.equal(implCallersEnv.result.line, 8);
      assert.equal(implCallersEnv.result.blastCount, 0);
      assert.deepEqual(implCallersEnv.result.callers, []);
      assert.equal(
        implCallersEnv.result.provenZero,
        false,
        "trait-impl method with 0 direct callers MUST report provenZero: false",
      );
      assert.equal(typeof implCallersEnv.result.unverifiedReason, "string");
      assert.ok(
        implCallersEnv.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"),
        `unverifiedReason must start with "rust-trait-impl-dispatch:", got: ${implCallersEnv.result.unverifiedReason}`,
      );
      assert.match(
        implCallersEnv.result.unverifiedReason,
        /c80 callers src\/lib\.rs::Downloader::list_objects/,
        `unverifiedReason must advise trait-level query: ${implCallersEnv.result.unverifiedReason}`,
      );

      // 4. Trait-first disambiguation: following the advised trait query finds generic caller
      const traitCallersRes = runCli(
        ["callers", "src/lib.rs::Downloader::list_objects", "--root", rsCrate, "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, timeoutMs: 60_000 },
      );
      assert.equal(
        traitCallersRes.status,
        0,
        `unpacked Rust callers on Trait::method must resolve trait-first (stdout=${traitCallersRes.stdout}, stderr=${traitCallersRes.stderr})`,
      );
      const traitCallersEnv = parseJsonEnvelope(traitCallersRes, "unpacked Rust trait-first callers");
      assert.equal(traitCallersEnv.ok, true);
      assert.equal(traitCallersEnv.result.line, 2, "TraitName::method must resolve to trait declaration on line 2");
      assert.ok(traitCallersEnv.result.blastCount >= 1, "trait-level callers must find generic caller run_generic");
      assert.ok(
        traitCallersEnv.result.callers.some((c) => c.name === "run_generic"),
        `expected run_generic in trait callers, got ${JSON.stringify(traitCallersEnv.result.callers)}`,
      );

      // 5. refs on unlinked/detached Rust file -> provenZero: false + rust-detached-file:
      const refsRes = runCli(
        ["refs", "src/orphan.rs::orphan_helper", "--root", rsCrate, "--json"],
        { binPath: staged.unpackedBin, cwd: outsideCwd, runtimeDir, timeoutMs: 60_000 },
      );
      assert.equal(
        refsRes.status,
        0,
        `unpacked Rust refs on unlinked file must exit 0 (stdout=${refsRes.stdout}, stderr=${refsRes.stderr})`,
      );
      const refsEnv = parseJsonEnvelope(refsRes, "unpacked Rust detached-file refs");
      assert.equal(refsEnv.ok, true);
      assert.equal(refsEnv.command, "refs");
      assert.equal(refsEnv.result.symbol, "orphan_helper");
      assert.equal(refsEnv.result.languageId, "rust");
      assert.equal(refsEnv.result.totalWorkspaceRefs, 0);
      assert.equal(
        refsEnv.result.provenZero,
        false,
        "detached/unlinked Rust file with 0 refs MUST report provenZero: false",
      );
      assert.equal(typeof refsEnv.result.unverifiedReason, "string");
      assert.ok(
        refsEnv.result.unverifiedReason.startsWith("rust-detached-file:"),
        `unverifiedReason must start with "rust-detached-file:", got: ${refsEnv.result.unverifiedReason}`,
      );
      assert.ok(refsEnv.result.definitionWindow, "detached refs must preserve definitionWindow");
      assert.match(refsEnv.result.definitionWindow.text, /pub fn orphan_helper\(\) -> u32/);

      // 6. Zero Cargo.lock created across the entire Rust query lifecycle
      assert.equal(
        fs.existsSync(lockfilePath),
        false,
        "standalone lockless crate must still have zero Cargo.lock after shape/body/callers/refs",
      );

      // 7. Warm status reports 0.7.1 and captures daemon PID
      const statusRes = runCli(["status", "--root", rsCrate, "--json"], {
        binPath: staged.unpackedBin,
        cwd: outsideCwd,
        runtimeDir,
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
        label: "Section 6C unpacked Rust smoke",
      });
    }
  },
);
