"use strict";

// Black-box contract oracle for Phase 4:
//   - T1-6: Lean SKILL.md (<12,000 bytes, <=120 lines), 5-way black-box parity,
//           --actor promotion (no C80_AGENT_ID= shell prefix), verbatim 2-line AGENTS_POINTER.
//   - D-001: `c80 skill --install` target auto-detection precedence and
//            intra-project symlink following/dedup vs outside-workspace refusal.
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p4-oracle.test.cjs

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
const CLI_README_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "README.md");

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

function mkRuntimeDir(prefix = "c80-p4-rt-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function runC80(args, { cwd = REPO_ROOT, runtimeDir, extraEnv = {}, timeout = 30000 } = {}) {
  const env = { ...process.env };
  for (const key of AGENT_ENV_VARS) {
    delete env[key];
  }
  if (runtimeDir !== undefined) {
    env.C80_RUNTIME_DIR = runtimeDir;
  }
  for (const [key, val] of Object.entries(extraEnv)) {
    if (val === undefined) {
      delete env[key];
    } else {
      env[key] = val;
    }
  }

  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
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

// ---------------------------------------------------------------------------
// Section 1: Lean SKILL.md size budget, content, and byte-identity (T1-6)
// ---------------------------------------------------------------------------

test("T1-6: SKILL.md stays within lean size budget, valid frontmatter, required contract guidance, and 5-way byte parity without spawning c80d", () => {
  const rt = mkRuntimeDir();

  const templateContent = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const claudeContent = fs.readFileSync(CLAUDE_SKILL_PATH, "utf8");
  const agentsContent = fs.readFileSync(AGENTS_SKILL_PATH, "utf8");

  const plainRes = runC80(["skill"], { runtimeDir: rt });
  assert.strictEqual(plainRes.status, 0, `c80 skill stderr: ${plainRes.stderr}`);
  assert.strictEqual(plainRes.stderr, "");

  const jsonRes = runC80(["skill", "--json"], { runtimeDir: rt });
  assert.strictEqual(jsonRes.status, 0, `c80 skill --json stderr: ${jsonRes.stderr}`);
  assert.ok(jsonRes.json, `expected JSON envelope from c80 skill --json, got: ${jsonRes.stdout}`);
  assert.strictEqual(jsonRes.json.ok, true);
  assert.strictEqual(jsonRes.json.command, "skill");
  assert.strictEqual(typeof jsonRes.json.result.skillMarkdown, "string");
  assert.strictEqual(typeof jsonRes.json.result.agentsPointer, "string");
  assert.strictEqual(jsonRes.json.result.written, undefined);

  const ptrRes = runC80(["skill", "--pointer"], { runtimeDir: rt });
  assert.strictEqual(ptrRes.status, 0, `c80 skill --pointer stderr: ${ptrRes.stderr}`);

  const helpRes = runC80(["skill", "--help"], { runtimeDir: rt });
  assert.strictEqual(helpRes.status, 0, `c80 skill --help stderr: ${helpRes.stderr}`);

  // Zero daemon spawn.
  assert.deepStrictEqual(fs.readdirSync(rt), [], "c80 skill commands must not spawn c80d");

  // 5-way black-box byte-for-byte parity (SKILL-template.md, .claude, .agents, CLI stdout, CLI --json).
  assert.strictEqual(claudeContent, templateContent, ".claude/skills/c80/SKILL.md must match docs/c80-cli/SKILL-template.md byte-for-byte");
  assert.strictEqual(agentsContent, templateContent, ".agents/skills/c80/SKILL.md must match docs/c80-cli/SKILL-template.md byte-for-byte");
  assert.strictEqual(plainRes.stdout, templateContent, "`c80 skill` stdout must match docs/c80-cli/SKILL-template.md byte-for-byte");
  assert.strictEqual(jsonRes.json.result.skillMarkdown, templateContent, "`c80 skill --json` result.skillMarkdown must match docs/c80-cli/SKILL-template.md byte-for-byte");

  // Size budget: strictly < 12,000 bytes and <= 120 lines.
  const byteLen = Buffer.byteLength(templateContent, "utf8");
  assert.ok(byteLen < 12000, `SKILL.md must be < 12000 bytes, got ${byteLen}`);
  const lineCount = templateContent.trimEnd().split("\n").length;
  assert.ok(lineCount <= 120, `SKILL.md must be <= 120 lines, got ${lineCount}`);

  // Valid YAML frontmatter with name: c80 and non-empty description.
  const fmMatch = templateContent.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(fmMatch, "SKILL.md must begin with valid YAML frontmatter delimited by ---");
  const frontmatter = fmMatch[1];
  assert.match(frontmatter, /^name:\s*c80\s*$/m, "frontmatter must declare name: c80");
  assert.match(frontmatter, /^description:\s*\S+/m, "frontmatter must declare a non-empty description");

  // Required command and option coverage.
  const requiredTokens = [
    "c80 find",
    "c80 outline",
    "--all",
    "--exported",
    "--match",
    "--kind",
    "c80 body",
    "--with-imports",
    ":1",
    "c80 pack",
    "c80 shape",
    "c80 callers",
    "--usages",
    "--no-tests",
    "--reach",
    "c80 refs",
    "c80 verify --remediate",
    "c80 stats",
    "c80 warm",
    "status",
    "stop",
    "c80 skill",
    "--actor",
    "provenZero",
    "#[cfg",
    "Roslyn",
  ];
  for (const token of requiredTokens) {
    assert.ok(templateContent.includes(token), `SKILL.md must mention ${JSON.stringify(token)}`);
  }

  // Must NOT recommend C80_AGENT_ID= as a shell command prefix.
  assert.ok(
    !templateContent.includes("C80_AGENT_ID="),
    "SKILL.md must promote --actor and must not contain C80_AGENT_ID= as a shell prefix",
  );

  // Must embed the exact 2-line pointer under the expected heading.
  const pointer = ptrRes.stdout.trimEnd();
  assert.match(templateContent, /^## 2-Line `AGENTS\.md` Pointer$/m, "SKILL.md must include `## 2-Line \\`AGENTS.md\\` Pointer` heading");
  assert.ok(
    templateContent.includes(pointer),
    "SKILL.md must embed the exact output of `c80 skill --pointer` verbatim",
  );
});

// ---------------------------------------------------------------------------
// Section 2: 2-Line AGENTS_POINTER parity (T1-6)
// ---------------------------------------------------------------------------

test("T1-6: c80 skill --pointer emits exact 2-line bullet pointer embedded verbatim across skill and CLI docs", () => {
  const rt = mkRuntimeDir();
  const ptrRes = runC80(["skill", "--pointer"], { runtimeDir: rt });
  assert.strictEqual(ptrRes.status, 0, `c80 skill --pointer stderr: ${ptrRes.stderr}`);
  assert.strictEqual(ptrRes.stderr, "");
  assert.deepStrictEqual(fs.readdirSync(rt), [], "c80 skill --pointer must not spawn c80d");

  const pointer = ptrRes.stdout.trimEnd();
  const lines = pointer.split("\n");
  assert.strictEqual(lines.length, 2, `pointer must be exactly 2 lines, got ${lines.length}: ${JSON.stringify(ptrRes.stdout)}`);
  for (let i = 0; i < lines.length; i++) {
    assert.ok(lines[i].startsWith("- "), `pointer line ${i + 1} must start with "- ": ${JSON.stringify(lines[i])}`);
  }

  assert.ok(pointer.includes("--actor"), "pointer must mention --actor");
  assert.ok(!pointer.includes("C80_AGENT_ID="), "pointer must not contain C80_AGENT_ID=");

  const requiredCommands = [
    "c80 find",
    "c80 shape",
    "c80 outline",
    "c80 body",
    "c80 pack",
    "c80 callers",
    "c80 refs",
    "c80 verify",
  ];
  for (const cmd of requiredCommands) {
    assert.ok(pointer.includes(cmd), `pointer must mention ${JSON.stringify(cmd)}`);
  }

  // Matches JSON envelope agentsPointer field.
  const jsonRes = runC80(["skill", "--json"], { runtimeDir: rt });
  assert.strictEqual(jsonRes.status, 0, jsonRes.stderr);
  assert.strictEqual(jsonRes.json.result.agentsPointer, pointer);

  // Embedded verbatim in all four documentation/skill files.
  const files = [
    ["docs/c80-cli/SKILL-template.md", SKILL_TEMPLATE_PATH],
    [".claude/skills/c80/SKILL.md", CLAUDE_SKILL_PATH],
    [".agents/skills/c80/SKILL.md", AGENTS_SKILL_PATH],
    ["docs/c80-cli/README.md", CLI_README_PATH],
  ];
  for (const [label, filePath] of files) {
    const content = fs.readFileSync(filePath, "utf8");
    assert.ok(content.includes(pointer), `${label} must embed the exact 2-line AGENTS_POINTER verbatim`);
  }
});

// ---------------------------------------------------------------------------
// Section 3: `c80 skill --install` auto-detection & explicit targets (D-001)
// ---------------------------------------------------------------------------

test("D-001: c80 skill --install resolves target by layout dirs, marker files, agent env vars, and explicit --target overrides", () => {
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const rt = mkRuntimeDir();

  const cases = [
    // 1. Existing .claude / .agents directories.
    {
      name: "only .claude dir -> claude only",
      dirs: [".claude"],
      expectTargets: ["claude"],
    },
    {
      name: "only .agents dir -> agents only",
      dirs: [".agents"],
      expectTargets: ["agents"],
    },
    {
      name: "both .claude and .agents dirs -> both",
      dirs: [".claude", ".agents"],
      expectTargets: ["claude", "agents"],
    },
    // 2. Marker files when neither dir exists.
    {
      name: "only CLAUDE.md -> claude only without mutating CLAUDE.md",
      files: { "CLAUDE.md": "# Claude rules\n" },
      expectTargets: ["claude"],
    },
    {
      name: "only AGENTS.md -> agents only without mutating AGENTS.md",
      files: { "AGENTS.md": "# Agent rules\n" },
      expectTargets: ["agents"],
    },
    {
      name: "both CLAUDE.md and AGENTS.md -> both without mutating either",
      files: { "CLAUDE.md": "# Claude rules\n", "AGENTS.md": "# Agent rules\n" },
      expectTargets: ["claude", "agents"],
    },
    // Precedence: dirs beat marker files and env vars; marker files beat env vars.
    {
      name: ".claude dir beats AGENTS.md and ANTIGRAVITY_CONVERSATION_ID",
      dirs: [".claude"],
      files: { "AGENTS.md": "# Agent rules\n" },
      env: { ANTIGRAVITY_CONVERSATION_ID: "xyz" },
      expectTargets: ["claude"],
    },
    {
      name: ".agents dir beats CLAUDE.md and CLAUDE_CODE_SESSION_ID",
      dirs: [".agents"],
      files: { "CLAUDE.md": "# Claude rules\n" },
      env: { CLAUDE_CODE_SESSION_ID: "abc" },
      expectTargets: ["agents"],
    },
    {
      name: "CLAUDE.md beats ANTIGRAVITY_CONVERSATION_ID",
      files: { "CLAUDE.md": "# Claude rules\n" },
      env: { ANTIGRAVITY_CONVERSATION_ID: "xyz" },
      expectTargets: ["claude"],
    },
    // 3. Running agent env vars in fresh dir.
    {
      name: "fresh dir + CLAUDE_CODE_SESSION_ID -> claude only",
      env: { CLAUDE_CODE_SESSION_ID: "abc" },
      expectTargets: ["claude"],
    },
    {
      name: "fresh dir + CLAUDE_SESSION_ID -> claude only",
      env: { CLAUDE_SESSION_ID: "abc" },
      expectTargets: ["claude"],
    },
    {
      name: "fresh dir + CLAUDECODE -> claude only",
      env: { CLAUDECODE: "1" },
      expectTargets: ["claude"],
    },
    {
      name: "fresh dir + ANTIGRAVITY_CONVERSATION_ID -> agents only",
      env: { ANTIGRAVITY_CONVERSATION_ID: "xyz" },
      expectTargets: ["agents"],
    },
    {
      name: "fresh dir + CODEX_THREAD_ID -> agents only",
      env: { CODEX_THREAD_ID: "xyz" },
      expectTargets: ["agents"],
    },
    {
      name: "fresh dir + OPENCODE_SESSION_ID -> agents only",
      env: { OPENCODE_SESSION_ID: "xyz" },
      expectTargets: ["agents"],
    },
    {
      name: "fresh dir + both CLAUDE_CODE_SESSION_ID and ANTIGRAVITY_CONVERSATION_ID -> both",
      env: { CLAUDE_CODE_SESSION_ID: "a", ANTIGRAVITY_CONVERSATION_ID: "b" },
      expectTargets: ["claude", "agents"],
    },
    // 4. Clean fallback.
    {
      name: "fresh dir + clean env -> fallback to all (both)",
      expectTargets: ["claude", "agents"],
    },
    // Explicit --target overrides.
    {
      name: "explicit --target auto respects .claude dir",
      dirs: [".claude"],
      targetFlag: "auto",
      env: { ANTIGRAVITY_CONVERSATION_ID: "xyz" },
      expectTargets: ["claude"],
    },
    {
      name: "explicit --target auto respects CLAUDE_CODE_SESSION_ID in fresh dir",
      targetFlag: "auto",
      env: { CLAUDE_CODE_SESSION_ID: "abc" },
      expectTargets: ["claude"],
    },
    {
      name: "explicit --target auto falls back to both in clean fresh dir",
      targetFlag: "auto",
      expectTargets: ["claude", "agents"],
    },
    {
      name: "explicit --target all overrides .claude dir and env",
      dirs: [".claude"],
      targetFlag: "all",
      env: { CLAUDE_CODE_SESSION_ID: "abc" },
      expectTargets: ["claude", "agents"],
    },
    {
      name: "explicit --target claude overrides .agents dir and env",
      dirs: [".agents"],
      targetFlag: "claude",
      env: { ANTIGRAVITY_CONVERSATION_ID: "xyz" },
      expectTargets: ["claude"],
    },
    {
      name: "explicit --target agents overrides .claude dir and env",
      dirs: [".claude"],
      targetFlag: "agents",
      env: { CLAUDE_CODE_SESSION_ID: "abc" },
      expectTargets: ["agents"],
    },
  ];

  for (const row of cases) {
    const ws = mkTempDir("c80-p4-detect-");
    for (const d of row.dirs || []) {
      fs.mkdirSync(path.join(ws, d), { recursive: true });
    }
    for (const [fname, content] of Object.entries(row.files || {})) {
      fs.writeFileSync(path.join(ws, fname), content, "utf8");
    }

    const args = ["skill", "--install"];
    if (row.targetFlag !== undefined) {
      args.push("--target", row.targetFlag);
    }
    args.push("--dir", ws, "--json");

    const res = runC80(args, { cwd: ws, runtimeDir: rt, extraEnv: row.env || {} });
    assert.strictEqual(res.status, 0, `[${row.name}] exit ${res.status}: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.ok(res.json, `[${row.name}] expected JSON output, got: ${res.stdout}`);
    assert.strictEqual(res.json.ok, true, `[${row.name}] expected ok=true`);
    assert.strictEqual(res.json.command, "skill", `[${row.name}] expected command=skill`);

    const targetPaths = {
      claude: path.join(ws, ".claude", "skills", "c80", "SKILL.md"),
      agents: path.join(ws, ".agents", "skills", "c80", "SKILL.md"),
    };
    const expectedWritten = row.expectTargets.map((t) => targetPaths[t]);
    assert.deepStrictEqual(res.json.result.written, expectedWritten, `[${row.name}] unexpected result.written`);

    for (const t of ["claude", "agents"]) {
      const p = targetPaths[t];
      const topDir = path.join(ws, `.${t}`);
      if (row.expectTargets.includes(t)) {
        assert.ok(fs.existsSync(p), `[${row.name}] expected ${p} to exist`);
        assert.strictEqual(fs.readFileSync(p, "utf8"), expectedSkill, `[${row.name}] ${p} content mismatch`);
      } else {
        assert.ok(!existsAny(p), `[${row.name}] did not expect ${p} to exist`);
        if (!(row.dirs || []).includes(`.${t}`)) {
          assert.ok(!existsAny(topDir), `[${row.name}] did not expect ${topDir} to be created`);
        }
      }
    }

    // Marker files must never be mutated.
    for (const [fname, content] of Object.entries(row.files || {})) {
      assert.strictEqual(
        fs.readFileSync(path.join(ws, fname), "utf8"),
        content,
        `[${row.name}] must not mutate ${fname}`,
      );
    }
  }

  assert.deepStrictEqual(fs.readdirSync(rt), [], "c80 skill --install must not spawn c80d");
});

test("D-001: c80 skill --install refuses invalid --target bogus with exit 2 and usage error", () => {
  const ws = mkTempDir("c80-p4-bogus-");
  const rt = mkRuntimeDir();
  const res = runC80(["skill", "--install", "--target", "bogus", "--dir", ws, "--json"], {
    cwd: ws,
    runtimeDir: rt,
  });
  assert.strictEqual(res.status, 2, `expected exit 2, got ${res.status}: ${res.stdout}`);
  assert.ok(res.json, `expected JSON error envelope, got: ${res.stdout}`);
  assert.strictEqual(res.json.ok, false);
  assert.strictEqual(res.json.command, "skill");
  assert.strictEqual(res.json.error.code, "usage");
  assert.ok(!existsAny(path.join(ws, ".claude")));
  assert.ok(!existsAny(path.join(ws, ".agents")));
  assert.deepStrictEqual(fs.readdirSync(rt), [], "invalid install must not spawn c80d");
});

// ---------------------------------------------------------------------------
// Section 4: Intra-project symlinks vs outside-workspace escapes (D-001)
// ---------------------------------------------------------------------------

test("D-001: intra-project symlinks succeed, follow in-repo target, and deduplicate result.written to 1 canonical path", () => {
  const expectedSkill = fs.readFileSync(SKILL_TEMPLATE_PATH, "utf8");
  const rt = mkRuntimeDir();

  const layouts = [
    {
      name: ".claude/skills -> ../.agents/skills",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".agents", "skills"), { recursive: true });
        fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
        fs.symlinkSync(path.join("..", ".agents", "skills"), path.join(ws, ".claude", "skills"));
        return path.join(ws, ".agents", "skills", "c80", "SKILL.md");
      },
    },
    {
      name: ".agents/skills -> ../.claude/skills",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".claude", "skills"), { recursive: true });
        fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
        fs.symlinkSync(path.join("..", ".claude", "skills"), path.join(ws, ".agents", "skills"));
        return path.join(ws, ".claude", "skills", "c80", "SKILL.md");
      },
    },
    {
      name: ".agents -> .claude",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
        fs.symlinkSync(".claude", path.join(ws, ".agents"));
        return path.join(ws, ".claude", "skills", "c80", "SKILL.md");
      },
    },
    {
      name: ".claude -> .agents",
      setup(ws) {
        fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
        fs.symlinkSync(".agents", path.join(ws, ".claude"));
        return path.join(ws, ".agents", "skills", "c80", "SKILL.md");
      },
    },
  ];

  for (const layout of layouts) {
    for (const targetFlag of [undefined, "all"]) {
      const modeLabel = targetFlag === undefined ? "default(auto)" : `--target ${targetFlag}`;
      const label = `${layout.name} [${modeLabel}]`;
      const ws = mkTempDir("c80-p4-inrepo-sym-");
      const canonicalSkillPath = layout.setup(ws);

      const args = ["skill", "--install"];
      if (targetFlag !== undefined) {
        args.push("--target", targetFlag);
      }
      args.push("--dir", ws, "--json");

      const res = runC80(args, { cwd: ws, runtimeDir: rt });
      assert.strictEqual(res.status, 0, `[${label}] expected exit 0, got ${res.status}: stdout=${res.stdout} stderr=${res.stderr}`);
      assert.ok(res.json, `[${label}] expected JSON output, got: ${res.stdout}`);
      assert.strictEqual(res.json.ok, true, `[${label}] expected ok=true`);
      assert.strictEqual(res.json.command, "skill", `[${label}] expected command=skill`);
      assert.strictEqual(
        res.json.result.written.length,
        1,
        `[${label}] expected deduplicated result.written length 1, got ${JSON.stringify(res.json.result.written)}`,
      );
      assert.strictEqual(
        fs.realpathSync(res.json.result.written[0]),
        fs.realpathSync(canonicalSkillPath),
        `[${label}] written path must resolve to canonical in-repo path`,
      );

      const claudeSkill = path.join(ws, ".claude", "skills", "c80", "SKILL.md");
      const agentsSkill = path.join(ws, ".agents", "skills", "c80", "SKILL.md");
      assert.strictEqual(fs.readFileSync(claudeSkill, "utf8"), expectedSkill, `[${label}] .claude path must read identical SKILL.md`);
      assert.strictEqual(fs.readFileSync(agentsSkill, "utf8"), expectedSkill, `[${label}] .agents path must read identical SKILL.md`);
    }
  }

  assert.deepStrictEqual(fs.readdirSync(rt), [], "in-repo symlink install must not spawn c80d");
});

test("D-001: outside-workspace symlink escapes refuse with exit 2 usage (/symlink/) and write nothing inside or outside workspace", () => {
  const rt = mkRuntimeDir();

  const cases = [
    {
      name: ".claude -> outsideDir",
      setup(ws, outside) {
        fs.symlinkSync(outside, path.join(ws, ".claude"));
      },
    },
    {
      name: ".claude/skills -> outsideDir",
      setup(ws, outside) {
        fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
        fs.symlinkSync(outside, path.join(ws, ".claude", "skills"));
      },
    },
    {
      name: "dangling .claude/skills -> outsideDir/nonexistent",
      setup(ws, outside) {
        fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
        fs.symlinkSync(path.join(outside, "nonexistent"), path.join(ws, ".claude", "skills"));
      },
    },
    {
      name: ".agents -> outsideDir",
      setup(ws, outside) {
        fs.symlinkSync(outside, path.join(ws, ".agents"));
      },
    },
    {
      name: ".agents/skills -> outsideDir",
      setup(ws, outside) {
        fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
        fs.symlinkSync(outside, path.join(ws, ".agents", "skills"));
      },
    },
    {
      name: "dangling .agents/skills -> outsideDir/nonexistent",
      setup(ws, outside) {
        fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
        fs.symlinkSync(path.join(outside, "nonexistent"), path.join(ws, ".agents", "skills"));
      },
    },
  ];

  for (const row of cases) {
    for (const targetFlag of [undefined, "all"]) {
      const modeLabel = targetFlag === undefined ? "default(auto)" : `--target ${targetFlag}`;
      const label = `${row.name} [${modeLabel}]`;
      const ws = mkTempDir("c80-p4-esc-ws-");
      const outside = mkTempDir("c80-p4-esc-out-");
      row.setup(ws, outside);

      const args = ["skill", "--install"];
      if (targetFlag !== undefined) {
        args.push("--target", targetFlag);
      }
      args.push("--dir", ws, "--json");

      const res = runC80(args, { cwd: ws, runtimeDir: rt });
      assert.strictEqual(res.status, 2, `[${label}] expected exit 2, got ${res.status}: stdout=${res.stdout} stderr=${res.stderr}`);
      assert.ok(res.json, `[${label}] expected JSON error envelope, got: ${res.stdout}`);
      assert.strictEqual(res.json.ok, false, `[${label}] expected ok=false`);
      assert.strictEqual(res.json.command, "skill", `[${label}] expected command=skill`);
      assert.strictEqual(res.json.error.code, "usage", `[${label}] expected error.code=usage`);
      assert.match(res.json.error.message, /symlink/i, `[${label}] error message must mention symlink`);

      assert.deepStrictEqual(fs.readdirSync(outside), [], `[${label}] must write nothing into outsideDir`);
      for (const rel of [
        path.join(".claude", "skills", "c80", "SKILL.md"),
        path.join(".agents", "skills", "c80", "SKILL.md"),
      ]) {
        assert.ok(!existsAny(path.join(ws, rel)), `[${label}] must not write ${rel} inside workspace`);
      }
    }
  }

  assert.deepStrictEqual(fs.readdirSync(rt), [], "refused symlink escape must not spawn c80d");
});
