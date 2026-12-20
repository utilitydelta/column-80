"use strict";

// White-box tests for Phase 4 (T1-6 lean SKILL.md + D-001 auto-detect & in-repo symlinks).
// Covers edge cases: symlink cycles, hop limits, multi-hop in-repo symlinks,
// dangling in-repo vs escaping symlinks, absolute in-repo vs escaping symlinks,
// whitespace-only env vars, non-directory entries, and help/ceiling checks.
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p4-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");
const CLAUDE_SKILL_PATH = path.join(REPO_ROOT, ".claude", "skills", "c80", "SKILL.md");
const AGENTS_SKILL_PATH = path.join(REPO_ROOT, ".agents", "skills", "c80", "SKILL.md");

const AGENT_ENV_VARS = [
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CLAUDECODE",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

const tempDirs = [];

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir() {
  const dir = mkTempDir("c80-p4-impl-rt-");
  fs.chmodSync(dir, 0o700);
  return dir;
}

function runC80(args, { cwd = REPO_ROOT, runtimeDir, extraEnv = {} } = {}) {
  const env = { ...process.env };
  for (const key of AGENT_ENV_VARS) delete env[key];
  if (runtimeDir !== undefined) env.C80_RUNTIME_DIR = runtimeDir;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30000,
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

function existsAny(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SKILL.md satisfies byte (<12000) and line (<=120) ceilings and help advertises --target auto", () => {
  const rt = mkRuntimeDir();
  for (const filePath of [SKILL_TEMPLATE_PATH, CLAUDE_SKILL_PATH, AGENTS_SKILL_PATH]) {
    const content = fs.readFileSync(filePath, "utf8");
    const bytes = Buffer.byteLength(content, "utf8");
    const lines = content.trimEnd().split("\n").length;
    assert.ok(bytes < 12000, `${filePath}: expected < 12000 bytes, got ${bytes}`);
    assert.ok(lines <= 120, `${filePath}: expected <= 120 lines, got ${lines}`);
  }

  for (const args of [["--help"], ["skill", "--help"]]) {
    const res = runC80(args, { runtimeDir: rt });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /--target auto\|all\|claude\|agents/);
  }
  assert.deepStrictEqual(fs.readdirSync(rt), [], "help must not spawn c80d");
});

test("symlink cycles and excessive hop depth refuse with exit 2 usage (/symlink/) and write nothing", () => {
  const rt = mkRuntimeDir();
  const cases = [
    {
      name: "direct self-loop .claude -> .claude",
      setup(ws) {
        fs.symlinkSync(".claude", path.join(ws, ".claude"));
      },
    },
    {
      name: "mutual loop .claude <-> .agents",
      setup(ws) {
        fs.symlinkSync(".agents", path.join(ws, ".claude"));
        fs.symlinkSync(".claude", path.join(ws, ".agents"));
      },
    },
    {
      name: "3-hop cycle through .claude/skills",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
        fs.symlinkSync(path.join("..", "hopA"), path.join(ws, ".claude", "skills"));
        fs.symlinkSync("hopB", path.join(ws, "hopA"));
        fs.symlinkSync(path.join(".claude", "skills"), path.join(ws, "hopB"));
      },
    },
    {
      name: "chain exceeding max symlink depth (18 hops)",
      setup(ws) {
        fs.mkdirSync(path.join(ws, "final"), { recursive: true });
        let target = "final";
        for (let i = 18; i >= 1; i--) {
          const name = `h${i}`;
          fs.symlinkSync(target, path.join(ws, name));
          target = name;
        }
        fs.symlinkSync("h1", path.join(ws, ".claude"));
      },
    },
  ];

  for (const row of cases) {
    for (const targetFlag of [undefined, "all", "claude"]) {
      const ws = mkTempDir("c80-p4-cycle-");
      row.setup(ws);
      const args = ["skill", "--install"];
      if (targetFlag !== undefined) args.push("--target", targetFlag);
      args.push("--dir", ws, "--json");

      const res = runC80(args, { cwd: ws, runtimeDir: rt });
      assert.strictEqual(res.status, 2, `[${row.name} / ${targetFlag ?? "auto"}] got ${res.status}: ${res.stdout}`);
      assert.strictEqual(res.json.ok, false);
      assert.strictEqual(res.json.error.code, "usage");
      assert.match(res.json.error.message, /symlink/i);
      assert.ok(!existsAny(path.join(ws, "final", "skills")), `[${row.name}] must not write through deep chain`);
    }
  }
  assert.deepStrictEqual(fs.readdirSync(rt), [], "refused symlink cycles must not spawn c80d");
});

test("multi-hop and absolute in-repo symlinks follow and deduplicate cleanly", () => {
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const rt = mkRuntimeDir();

  const cases = [
    {
      name: "3-hop chain .claude/skills -> shared/a -> b -> .agents/skills",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
        fs.mkdirSync(path.join(ws, ".agents", "skills"), { recursive: true });
        fs.mkdirSync(path.join(ws, "shared"), { recursive: true });
        fs.symlinkSync(path.join("..", "shared", "a"), path.join(ws, ".claude", "skills"));
        fs.symlinkSync("b", path.join(ws, "shared", "a"));
        fs.symlinkSync(path.join("..", ".agents", "skills"), path.join(ws, "shared", "b"));
        return path.join(ws, ".agents", "skills", "c80", "SKILL.md");
      },
      expectCount: 1,
    },
    {
      name: "absolute in-repo symlink .claude -> <ws>/.agents",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
        fs.symlinkSync(path.join(ws, ".agents"), path.join(ws, ".claude"));
        return path.join(ws, ".agents", "skills", "c80", "SKILL.md");
      },
      expectCount: 1,
    },
    {
      name: "dangling in-repo .claude/skills -> ../.agents/future-skills",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
        fs.symlinkSync(path.join("..", ".agents", "future-skills"), path.join(ws, ".claude", "skills"));
        return path.join(ws, ".agents", "future-skills", "c80", "SKILL.md");
      },
      expectCount: 1,
    },
    {
      name: "dangling in-repo .claude -> .agents with --target all deduplicates to 1",
      targetFlag: "all",
      setup(ws) {
        fs.symlinkSync(".agents", path.join(ws, ".claude"));
        return path.join(ws, ".agents", "skills", "c80", "SKILL.md");
      },
      expectCount: 1,
    },
  ];

  for (const row of cases) {
    const ws = mkTempDir("c80-p4-hop-");
    const canonical = row.setup(ws);
    const args = ["skill", "--install"];
    if (row.targetFlag !== undefined) args.push("--target", row.targetFlag);
    args.push("--dir", ws, "--json");

    const res = runC80(args, { cwd: ws, runtimeDir: rt });
    assert.strictEqual(res.status, 0, `[${row.name}] got ${res.status}: ${res.stdout} ${res.stderr}`);
    assert.strictEqual(res.json.result.written.length, row.expectCount, `[${row.name}] written=${JSON.stringify(res.json.result.written)}`);
    assert.strictEqual(res.json.result.written[0], canonical, `[${row.name}] canonical path mismatch`);
    assert.strictEqual(fs.readFileSync(canonical, "utf8"), expectedSkill);
  }
});

test("dangling and indirect escaping symlinks refuse even when sibling dir is valid", () => {
  const rt = mkRuntimeDir();
  const cases = [
    {
      name: "dangling relative escape missing/../../../outside",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
        fs.symlinkSync("missing/../../../outside", path.join(ws, ".claude", "skills"));
      },
    },
    {
      name: "absolute escape via baseReal/../outside",
      setup(ws, outside) {
        fs.symlinkSync(path.join(ws, "..", path.basename(outside)), path.join(ws, ".claude"));
      },
    },
    {
      name: "in-repo link pointing to escaping link with valid .agents sibling",
      setup(ws, outside) {
        fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
        fs.symlinkSync(outside, path.join(ws, "escape-target"));
        fs.symlinkSync("escape-target", path.join(ws, ".claude"));
      },
    },
    {
      name: "auto-detect refuses escaping .claude even when .agents dir exists",
      setup(ws, outside) {
        fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
        fs.symlinkSync(outside, path.join(ws, ".claude"));
      },
    },
  ];

  for (const row of cases) {
    const ws = mkTempDir("c80-p4-esc-impl-");
    const outside = mkTempDir("c80-p4-esc-out-");
    row.setup(ws, outside);

    const res = runC80(["skill", "--install", "--dir", ws, "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(res.status, 2, `[${row.name}] got ${res.status}: ${res.stdout}`);
    assert.strictEqual(res.json.error.code, "usage");
    assert.match(res.json.error.message, /symlink/i);
    assert.deepStrictEqual(fs.readdirSync(outside), [], `[${row.name}] wrote outside`);
    assert.ok(!existsAny(path.join(ws, ".agents", "skills", "c80", "SKILL.md")), `[${row.name}] must not write sibling .agents`);
  }
});

test("env detection trims whitespace, handles CLAUDECODE/OPENCODE_SESSION_ID, and ignores non-dir .claude file", () => {
  const rt = mkRuntimeDir();
  const cases = [
    { name: "CLAUDECODE=1 -> claude", env: { CLAUDECODE: "1" }, expect: ["claude"] },
    { name: "whitespace-only CLAUDECODE -> fallback all", env: { CLAUDECODE: "   " }, expect: ["claude", "agents"] },
    { name: "OPENCODE_SESSION_ID=ses_1 -> agents", env: { OPENCODE_SESSION_ID: "ses_1" }, expect: ["agents"] },
    { name: "empty OPENCODE_SESSION_ID -> fallback all", env: { OPENCODE_SESSION_ID: "" }, expect: ["claude", "agents"] },
    { name: "CLAUDECODE + OPENCODE_SESSION_ID -> all", env: { CLAUDECODE: "1", OPENCODE_SESSION_ID: "ses_1" }, expect: ["claude", "agents"] },
    {
      name: "regular file .claude ignored so AGENTS.md selects agents",
      files: { ".claude": "not a dir\n", "AGENTS.md": "# agents\n" },
      expect: ["agents"],
    },
  ];

  for (const row of cases) {
    const ws = mkTempDir("c80-p4-env-");
    for (const [k, v] of Object.entries(row.files || {})) {
      fs.writeFileSync(path.join(ws, k), v, "utf8");
    }
    const res = runC80(["skill", "--install", "--dir", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
      extraEnv: row.env || {},
    });
    assert.strictEqual(res.status, 0, `[${row.name}] got ${res.status}: ${res.stdout}`);
    const expected = row.expect.map((t) => path.join(ws, `.${t}`, "skills", "c80", "SKILL.md"));
    assert.deepStrictEqual(res.json.result.written, expected, `[${row.name}]`);
  }
});

test("directory at leaf SKILL.md refuses cleanly with exit 2 usage", () => {
  const ws = mkTempDir("c80-p4-leafdir-");
  fs.mkdirSync(path.join(ws, ".claude", "skills", "c80", "SKILL.md"), { recursive: true });
  const res = runC80(["skill", "--install", "--target", "claude", "--dir", ws, "--json"], { cwd: ws });
  assert.strictEqual(res.status, 2, res.stdout);
  assert.strictEqual(res.json.error.code, "usage");
  assert.match(res.json.error.message, /directory/i);
});

test("leaf symlink SKILL.md allows in-repo SKILL.md dedup and refuses non-SKILL.md or bounced absolute paths", () => {
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const rt = mkRuntimeDir();

  // Valid in-repo leaf symlink deduplicates with .agents/skills/c80/SKILL.md and writes once.
  {
    const ws = mkTempDir("c80-p4-leafok-");
    const agentsSkill = path.join(ws, ".agents", "skills", "c80", "SKILL.md");
    fs.mkdirSync(path.join(ws, ".claude", "skills", "c80"), { recursive: true });
    fs.mkdirSync(path.dirname(agentsSkill), { recursive: true });
    fs.symlinkSync("../../../.agents/skills/c80/SKILL.md", path.join(ws, ".claude", "skills", "c80", "SKILL.md"));

    const res = runC80(["skill", "--install", "--target", "all", "--dir", ws, "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(res.status, 0, res.stdout);
    assert.deepStrictEqual(res.json.result.written, [agentsSkill]);
    assert.strictEqual(fs.readFileSync(agentsSkill, "utf8"), expectedSkill);
  }

  // Non-SKILL.md leaf symlinks (direct, chained, dangling) refuse exit 2 without touching target.
  const refusedCases = [
    {
      name: "direct leaf symlink -> ../../../NOTES.md",
      setup(ws) {
        fs.writeFileSync(path.join(ws, "NOTES.md"), "keep me\n", "utf8");
        fs.mkdirSync(path.join(ws, ".claude", "skills", "c80"), { recursive: true });
        fs.symlinkSync("../../../NOTES.md", path.join(ws, ".claude", "skills", "c80", "SKILL.md"));
      },
      pattern: /non-SKILL\.md/i,
      checkUntouched(ws) {
        assert.strictEqual(fs.readFileSync(path.join(ws, "NOTES.md"), "utf8"), "keep me\n");
      },
    },
    {
      name: "chained leaf symlink -> alias -> ../../../NOTES.md",
      setup(ws) {
        fs.writeFileSync(path.join(ws, "NOTES.md"), "keep me\n", "utf8");
        const leafDir = path.join(ws, ".claude", "skills", "c80");
        fs.mkdirSync(leafDir, { recursive: true });
        fs.symlinkSync("../../../NOTES.md", path.join(leafDir, "alias"));
        fs.symlinkSync("alias", path.join(leafDir, "SKILL.md"));
      },
      pattern: /non-SKILL\.md/i,
      checkUntouched(ws) {
        assert.strictEqual(fs.readFileSync(path.join(ws, "NOTES.md"), "utf8"), "keep me\n");
      },
    },
    {
      name: "dangling leaf symlink -> ../../../MISSING.md",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".claude", "skills", "c80"), { recursive: true });
        fs.symlinkSync("../../../MISSING.md", path.join(ws, ".claude", "skills", "c80", "SKILL.md"));
      },
      pattern: /non-SKILL\.md/i,
      checkUntouched(ws) {
        assert.ok(!existsAny(path.join(ws, "MISSING.md")));
      },
    },
    {
      name: "leaf symlink -> subdir still reports directory",
      setup(ws) {
        const leafDir = path.join(ws, ".claude", "skills", "c80");
        fs.mkdirSync(path.join(leafDir, "subdir"), { recursive: true });
        fs.symlinkSync("subdir", path.join(leafDir, "SKILL.md"));
      },
      pattern: /directory/i,
      checkUntouched() {},
    },
    {
      name: "absolute symlink bounce through sibling/../baseReal/.agents refuses",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
        const bounced = `${path.dirname(ws)}${path.sep}bounce-hop${path.sep}..${path.sep}${path.basename(ws)}${path.sep}.agents`;
        fs.symlinkSync(bounced, path.join(ws, ".claude"));
      },
      pattern: /escaping install directory/i,
      checkUntouched(ws) {
        assert.ok(!existsAny(path.join(ws, ".agents", "skills", "c80", "SKILL.md")));
      },
    },
  ];

  for (const row of refusedCases) {
    const ws = mkTempDir("c80-p4-leafref-");
    row.setup(ws);
    const res = runC80(["skill", "--install", "--target", "claude", "--dir", ws, "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(res.status, 2, `[${row.name}] got ${res.status}: ${res.stdout}`);
    assert.strictEqual(res.json.error.code, "usage", `[${row.name}]`);
    assert.match(res.json.error.message, row.pattern, `[${row.name}] msg=${res.json.error.message}`);
    row.checkUntouched(ws);
  }
  assert.deepStrictEqual(fs.readdirSync(rt), [], "refused leaf symlinks must not spawn c80d");
});
