"use strict";

// Contract & smoke tests for `c80 --version`, `c80 skill`, and standalone npm
// package staging (`scripts/stage-cli-pkg.mjs`).
//
// Run: SKIP_LIVE=1 node --test test/c80-release-skill.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");
const VERSION_TS_PATH = path.join(REPO_ROOT, "src", "cli", "version.ts");
const EXPECTED_VERSION = (() => {
  const m = fs.readFileSync(VERSION_TS_PATH, "utf8").match(/C80_VERSION\s*=\s*"([^"]+)"/);
  assert.ok(m, "C80_VERSION must be declared in src/cli/version.ts");
  return m[1];
})();

const tempDirs = [];
const runtimeDirs = [];

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80rel-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  runtimeDirs.push(dir);
  return dir;
}

function runBin(binPath, args, { cwd = REPO_ROOT, runtimeDir, clearAgentEnv = false, timeout = 30000 } = {}) {
  const env = { ...process.env };
  if (clearAgentEnv) {
    for (const k of [
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_SESSION_ID",
      "CLAUDECODE",
      "ANTIGRAVITY_CONVERSATION_ID",
      "CODEX_THREAD_ID",
      "OPENCODE_SESSION_ID",
    ]) {
      delete env[k];
    }
  }
  if (runtimeDir !== undefined) {
    env.C80_RUNTIME_DIR = runtimeDir;
  }
  const res = spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  let json = null;
  const trimmed = (res.stdout || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = null;
    }
  }
  return { ...res, json };
}

function stopDaemon(binPath, runtimeDir, root) {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return;
  try {
    runBin(binPath, ["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 15000 });
  } catch {
    // Best-effort cleanup.
  }
  try {
    for (const entry of fs.readdirSync(runtimeDir)) {
      if (!entry.endsWith(".pid")) continue;
      const pid = Number(fs.readFileSync(path.join(runtimeDir, entry), "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("c80 --version and -v print C80_VERSION, exit 0, and spawn no daemon", () => {
  const rt = mkRuntimeDir();
  for (const flag of ["--version", "-v"]) {
    const res = runBin(C80_BIN, [flag], { runtimeDir: rt });
    assert.strictEqual(res.status, 0, `${flag} stderr: ${res.stderr}`);
    assert.strictEqual(res.stdout, `${EXPECTED_VERSION}\n`);
    assert.strictEqual(res.stderr, "");
  }
  assert.deepStrictEqual(fs.readdirSync(rt), [], "version check must not spawn c80d");
});

test("c80 --help and c80 skill --help include skill and --version", () => {
  const rt = mkRuntimeDir();
  for (const args of [["--help"], ["skill", "--help"], ["skill", "-h"]]) {
    const res = runBin(C80_BIN, args, { runtimeDir: rt });
    assert.strictEqual(res.status, 0);
    assert.match(res.stdout, /\bskill\b/);
    assert.match(res.stdout, /--version/);
  }
  assert.deepStrictEqual(fs.readdirSync(rt), [], "help must not spawn c80d");
});

test("c80 skill prints SKILL-template.md byte-for-byte, supports --pointer and --json, and spawns no daemon", () => {
  const rt = mkRuntimeDir();
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");

  const plain = runBin(C80_BIN, ["skill"], { runtimeDir: rt });
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.strictEqual(plain.stdout, expectedSkill, "c80 skill must match docs/c80-cli/SKILL-template.md byte-for-byte");

  const ptr = runBin(C80_BIN, ["skill", "--pointer"], { runtimeDir: rt });
  assert.strictEqual(ptr.status, 0, ptr.stderr);
  const ptrLines = ptr.stdout.trim().split("\n");
  assert.strictEqual(ptrLines.length, 2, `pointer must be exactly 2 lines: ${JSON.stringify(ptr.stdout)}`);
  assert.match(ptrLines[0], /c80 shape/);
  assert.match(ptrLines[1], /c80 callers/);

  const asJson = runBin(C80_BIN, ["skill", "--json"], { runtimeDir: rt });
  assert.strictEqual(asJson.status, 0, asJson.stderr);
  assert.strictEqual(asJson.json.ok, true);
  assert.strictEqual(asJson.json.command, "skill");
  assert.strictEqual(asJson.json.result.version, EXPECTED_VERSION);
  assert.strictEqual(asJson.json.result.skillMarkdown, expectedSkill);
  assert.strictEqual(asJson.json.result.agentsPointer, ptr.stdout.trim());
  assert.strictEqual(asJson.json.result.written, undefined);

  assert.deepStrictEqual(fs.readdirSync(rt), [], "c80 skill must not spawn c80d");
});

test("c80 skill --install writes selected targets cleanly without mutating AGENTS.md or CLAUDE.md", () => {
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");

  // Default target=auto with CLAUDE.md present writes .claude only
  const wsAutoClaude = mkTempDir("c80-skill-auto-claude-");
  fs.writeFileSync(path.join(wsAutoClaude, "CLAUDE.md"), "# Existing\n", "utf8");
  const resAutoClaude = runBin(C80_BIN, ["skill", "--install", "--dir", wsAutoClaude, "--json"], {
    clearAgentEnv: true,
  });
  assert.strictEqual(resAutoClaude.status, 0, resAutoClaude.stderr);
  assert.strictEqual(resAutoClaude.json.ok, true);
  const autoClaudeFile = path.join(wsAutoClaude, ".claude", "skills", "c80", "SKILL.md");
  assert.deepStrictEqual(resAutoClaude.json.result.written, [autoClaudeFile]);
  assert.strictEqual(fs.readFileSync(autoClaudeFile, "utf8"), expectedSkill);
  assert.ok(!fs.existsSync(path.join(wsAutoClaude, ".agents")));
  assert.strictEqual(fs.readFileSync(path.join(wsAutoClaude, "CLAUDE.md"), "utf8"), "# Existing\n");

  // Clean dir with no env falls back to both (.claude and .agents)
  const wsAutoClean = mkTempDir("c80-skill-auto-clean-");
  const resAutoClean = runBin(C80_BIN, ["skill", "--install", "--dir", wsAutoClean, "--json"], {
    clearAgentEnv: true,
  });
  assert.strictEqual(resAutoClean.status, 0, resAutoClean.stderr);
  assert.deepStrictEqual(resAutoClean.json.result.written, [
    path.join(wsAutoClean, ".claude", "skills", "c80", "SKILL.md"),
    path.join(wsAutoClean, ".agents", "skills", "c80", "SKILL.md"),
  ]);

  // Explicit target=all writes both even when CLAUDE.md exists
  const wsAll = mkTempDir("c80-skill-all-");
  fs.writeFileSync(path.join(wsAll, "CLAUDE.md"), "# Existing\n", "utf8");
  const resAll = runBin(C80_BIN, ["skill", "--install", "--target", "all", "--dir", wsAll, "--json"]);
  assert.strictEqual(resAll.status, 0, resAll.stderr);
  assert.strictEqual(resAll.json.ok, true);
  const claudeFile = path.join(wsAll, ".claude", "skills", "c80", "SKILL.md");
  const agentsFile = path.join(wsAll, ".agents", "skills", "c80", "SKILL.md");
  assert.deepStrictEqual(resAll.json.result.written, [claudeFile, agentsFile]);
  assert.strictEqual(fs.readFileSync(claudeFile, "utf8"), expectedSkill);
  assert.strictEqual(fs.readFileSync(agentsFile, "utf8"), expectedSkill);
  assert.strictEqual(fs.readFileSync(path.join(wsAll, "CLAUDE.md"), "utf8"), "# Existing\n");

  // Intra-project symlink deduplicates to one canonical path
  const wsSym = mkTempDir("c80-skill-inrepo-sym-");
  fs.mkdirSync(path.join(wsSym, ".agents", "skills"), { recursive: true });
  fs.mkdirSync(path.join(wsSym, ".claude"), { recursive: true });
  fs.symlinkSync(path.join("..", ".agents", "skills"), path.join(wsSym, ".claude", "skills"));
  const resSym = runBin(C80_BIN, ["skill", "--install", "--target", "all", "--dir", wsSym, "--json"]);
  assert.strictEqual(resSym.status, 0, resSym.stderr);
  assert.deepStrictEqual(resSym.json.result.written, [path.join(wsSym, ".agents", "skills", "c80", "SKILL.md")]);
  assert.strictEqual(fs.readFileSync(path.join(wsSym, ".claude", "skills", "c80", "SKILL.md"), "utf8"), expectedSkill);

  // target=claude only
  const wsClaude = mkTempDir("c80-skill-claude-");
  const resClaude = runBin(C80_BIN, ["skill", "--install", "--target", "claude", "--dir", wsClaude]);
  assert.strictEqual(resClaude.status, 0, resClaude.stderr);
  assert.ok(fs.existsSync(path.join(wsClaude, ".claude", "skills", "c80", "SKILL.md")));
  assert.ok(!fs.existsSync(path.join(wsClaude, ".agents")));
  assert.match(resClaude.stdout, /CLAUDE\.md or AGENTS\.md/);

  // target=agents only
  const wsAgents = mkTempDir("c80-skill-agents-");
  const resAgents = runBin(C80_BIN, ["skill", "--install", "--target=agents", `--dir=${wsAgents}`]);
  assert.strictEqual(resAgents.status, 0, resAgents.stderr);
  assert.ok(fs.existsSync(path.join(wsAgents, ".agents", "skills", "c80", "SKILL.md")));
  assert.ok(!fs.existsSync(path.join(wsAgents, ".claude")));
});

test("c80 skill refuses conflicting flags, missing/invalid dirs, and symlink escapes (exit 2)", () => {
  const ws = mkTempDir("c80-skill-bad-");
  const outside = mkTempDir("c80-skill-outside-");
  const fileNotDir = path.join(ws, "not-a-dir.txt");
  fs.writeFileSync(fileNotDir, "hi\n");

  const cases = [
    ["skill", "--pointer", "--install"],
    ["skill", "--target", "claude"],
    ["skill", "--dir", ws],
    ["skill", "--install", "--target", "bogus", "--dir", ws],
    ["skill", "--install", "--dir", path.join(ws, "missing-dir")],
    ["skill", "--install", "--dir", fileNotDir],
    ["skill", "--unknown-flag"],
  ];
  for (const args of cases) {
    const res = runBin(C80_BIN, [...args, "--json"]);
    assert.strictEqual(res.status, 2, `expected exit 2 for ${args.join(" ")}, got ${res.status}: ${res.stdout}`);
    assert.strictEqual(res.json.ok, false);
    assert.strictEqual(res.json.command, "skill");
    assert.strictEqual(res.json.error.code, "usage");
  }

  // Symlink escape guard: `.claude` symlinked outside workspace must refuse before writing `.agents` either.
  fs.symlinkSync(outside, path.join(ws, ".claude"));
  const symRes = runBin(C80_BIN, ["skill", "--install", "--dir", ws, "--json"]);
  assert.strictEqual(symRes.status, 2, `symlink escape must exit 2: ${symRes.stdout}`);
  assert.match(symRes.json.error.message, /symlink/);
  assert.ok(!fs.existsSync(path.join(outside, "skills")), "must never write through symlink");
  assert.ok(!fs.existsSync(path.join(ws, ".agents")), "must pre-validate all destinations before writing any");
});

test("stage-cli-pkg.mjs packs a clean standalone npm tarball that runs shape, callers, skill, and stop outside the repo", () => {
  const stageDir = mkTempDir("c80-pkg-stage-");
  const stageRes = spawnSync(process.execPath, [STAGE_SCRIPT, "--out", stageDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.strictEqual(stageRes.status, 0, `stage-cli-pkg failed: ${stageRes.stderr}\n${stageRes.stdout}`);

  const tgzName = `utilitydelta-c80-${EXPECTED_VERSION}.tgz`;
  const tgzPath = path.join(stageDir, tgzName);
  assert.ok(fs.existsSync(tgzPath), `expected tarball ${tgzPath}`);

  // Extract outside the repo to simulate a global npm install without network access.
  const installDir = mkTempDir("c80-pkg-install-");
  const untar = spawnSync("tar", ["-xzf", tgzPath, "-C", installDir], { encoding: "utf8", timeout: 30000 });
  assert.strictEqual(untar.status, 0, untar.stderr);

  const pkgDir = path.join(installDir, "package");
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  assert.strictEqual(pkgJson.name, "@utilitydelta/c80");
  assert.strictEqual(pkgJson.version, EXPECTED_VERSION);
  assert.strictEqual(pkgJson.bin.c80, "dist/c80.cjs");
  assert.strictEqual(pkgJson.engines.node, ">=22");
  assert.strictEqual(pkgJson.engines.vscode, undefined);
  assert.strictEqual(pkgJson.contributes, undefined);
  assert.strictEqual(pkgJson.activationEvents, undefined);
  assert.strictEqual(pkgJson.main, undefined);
  assert.ok(typeof pkgJson.dependencies.pyright === "string" && pkgJson.dependencies.pyright.length > 0);
  assert.strictEqual(
    fs.readFileSync(path.join(pkgDir, "SKILL.md"), "utf8"),
    fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8"),
  );

  // Link local pyright into the extracted package's node_modules (simulating npm's dep install).
  const pkgNodeModules = path.join(pkgDir, "node_modules");
  fs.mkdirSync(pkgNodeModules, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules", "pyright"), path.join(pkgNodeModules, "pyright"));

  const packagedBin = path.join(pkgDir, "dist", "c80.cjs");
  const ws = mkTempDir("c80-pkg-ws-");
  const rt = mkRuntimeDir("c80pkgrt-");

  // Create a minimal TS + Python workspace outside REPO_ROOT.
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules", "typescript"), path.join(ws, "node_modules", "typescript"));
  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" }, include: ["src"] }),
  );
  fs.writeFileSync(
    path.join(ws, "src", "lib.ts"),
    [
      "export interface Widget {",
      "  id: string;",
      "  count: number;",
      "}",
      "export function calc(w: Widget): number {",
      "  return w.count + 1;",
      "}",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(ws, "src", "app.ts"),
    [
      'import { calc, type Widget } from "./lib";',
      "export function run(w: Widget): number {",
      "  return calc(w);",
      "}",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(ws, "app.py"),
    [
      "def helper(x: int) -> int:",
      "    return x + 1",
      "",
      "def main() -> int:",
      "    return helper(41)",
      "",
    ].join("\n"),
  );

  try {
    const ver = runBin(packagedBin, ["--version"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(ver.status, 0);
    assert.strictEqual(ver.stdout, `${EXPECTED_VERSION}\n`);

    const sk = runBin(packagedBin, ["skill", "--install", "--dir", ws], {
      cwd: ws,
      runtimeDir: rt,
      clearAgentEnv: true,
    });
    assert.strictEqual(sk.status, 0, sk.stderr);
    assert.ok(fs.existsSync(path.join(ws, ".claude", "skills", "c80", "SKILL.md")));

    const shape = runBin(packagedBin, ["shape", "Widget", "--lang", "typescript", "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(shape.status, 0, shape.stderr || shape.stdout);
    assert.strictEqual(shape.json.ok, true);
    assert.strictEqual(shape.json.result.definedLine, 1);
    assert.match(shape.json.result.block, /count: number/);

    const tsCallers = runBin(packagedBin, ["callers", "src/lib.ts::calc", "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(tsCallers.status, 0, tsCallers.stderr || tsCallers.stdout);
    assert.strictEqual(tsCallers.json.ok, true);
    assert.ok(tsCallers.json.result.blastCount >= 1);
    assert.ok(tsCallers.json.result.callers.some((c) => c.name === "run"));

    const pyCallers = runBin(packagedBin, ["callers", "app.py::helper", "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(pyCallers.status, 0, pyCallers.stderr || pyCallers.stdout);
    assert.strictEqual(pyCallers.json.ok, true);
    assert.ok(pyCallers.json.result.blastCount >= 1);
    assert.ok(pyCallers.json.result.callers.some((c) => c.name === "main"));
  } finally {
    stopDaemon(packagedBin, rt, ws);
  }
});
