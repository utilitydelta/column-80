"use strict";

/**
 * Frame-Free Adversarial Test Suite for Phase 4 (T1-6 + D-001):
 *   - Lean SKILL.md 6-way byte parity & size/line budgets
 *   - AGENTS_POINTER exact 2-line parity & content checks
 *   - `c80 skill --install` symlink security, cycles, type mismatches, env vars
 *   - No c80d spawn and no mutation of CLAUDE.md / AGENTS.md
 *
 * Passing controls verify invariants that hold; proven defects are explicitly
 * marked in test names with `[PROVEN-DEFECT]` and assert the defective behavior
 * fails the contract (so failing rows in `node --test` directly prove each bug).
 */

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const REPO_ROOT = path.resolve(__dirname, "..");
const BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const AGENT_ENV_KEYS = [
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CLAUDECODE",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const k of AGENT_ENV_KEYS) {
    delete env[k];
  }
  return { ...env, ...overrides };
}

function runC80(args, opts = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? cleanEnv(),
    timeout: 15_000,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error,
  };
}

function makeTmp(prefix = "c80-p4-adv-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function extractSkillPointer(md) {
  const m = md.match(/## 2-Line `AGENTS\.md` Pointer[\s\S]*?```markdown\n([\s\S]*?)\n```/);
  assert.ok(m, "missing 2-line AGENTS.md pointer fenced block");
  return m[1];
}

function extractReadmePointer(md) {
  const m = md.match(/lifted adoption to \*\*100%\*\*[\s\S]*?```markdown\n([\s\S]*?)\n```/);
  assert.ok(m, "missing README pointer fenced block");
  return m[1];
}

function extractAgentsMdPointer(md) {
  const m = md.match(/## Code Navigation \(`c80`\)\n\n([\s\S]*?)\n\n### Session/);
  assert.ok(m, "missing Code Navigation pointer in AGENTS.md");
  return m[1];
}

// ---------------------------------------------------------------------------
// 1. Passing Controls — Parity, Budgets, Pointer, No Spawn, No Mutation
// ---------------------------------------------------------------------------

test("control: 6-way SKILL.md byte parity and budget (<12000B, <=120 lines)", () => {
  const template = fs.readFileSync(path.join(REPO_ROOT, "docs/c80-cli/SKILL-template.md"), "utf8");
  const claude = fs.readFileSync(path.join(REPO_ROOT, ".claude/skills/c80/SKILL.md"), "utf8");
  const agents = fs.readFileSync(path.join(REPO_ROOT, ".agents/skills/c80/SKILL.md"), "utf8");

  const printRes = runC80(["skill"]);
  assert.equal(printRes.status, 0, printRes.stderr);

  const jsonRes = runC80(["skill", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const env = JSON.parse(jsonRes.stdout);
  assert.equal(env.ok, true);
  const fromJson = env.result.skillMarkdown;

  assert.equal(claude, template, ".claude/skills/c80/SKILL.md differs from SKILL-template.md");
  assert.equal(agents, template, ".agents/skills/c80/SKILL.md differs from SKILL-template.md");
  assert.equal(printRes.stdout, template, "`c80 skill` stdout differs from SKILL-template.md");
  assert.equal(fromJson, template, "`c80 skill --json` result.skillMarkdown differs from SKILL-template.md");

  assert.ok(Buffer.byteLength(template, "utf8") < 12_000, `SKILL.md >= 12000 bytes: ${Buffer.byteLength(template, "utf8")}`);
  const lineCount = template.trimEnd().split("\n").length;
  assert.ok(lineCount <= 120, `SKILL.md > 120 lines: ${lineCount}`);
  assert.match(template, /^---\nname: c80\ndescription: .+\n---\n/);
  assert.ok(!template.includes("C80_AGENT_ID="), "SKILL.md must not recommend C80_AGENT_ID=");
  assert.ok(template.includes("--actor <id>"), "SKILL.md must promote --actor <id>");
  assert.ok(template.includes("--all"), "SKILL.md must document outline --all");
  assert.ok(template.includes("--target auto"), "SKILL.md must document --target auto");
});

test("control: AGENTS_POINTER is exact 2 lines and byte-identical across all surfaces", () => {
  const ptrRes = runC80(["skill", "--pointer"]);
  assert.equal(ptrRes.status, 0, ptrRes.stderr);
  const ptr = ptrRes.stdout.endsWith("\n") ? ptrRes.stdout.slice(0, -1) : ptrRes.stdout;

  const lines = ptr.split("\n");
  assert.equal(lines.length, 2, `expected exact 2 lines, got ${lines.length}`);
  assert.ok(lines[0].startsWith("- "), "line 1 must start with '- '");
  assert.ok(lines[1].startsWith("- "), "line 2 must start with '- '");
  assert.ok(ptr.includes("--actor"), "pointer must mention --actor");
  assert.ok(!ptr.includes("C80_AGENT_ID="), "pointer must not contain C80_AGENT_ID=");
  for (const verb of [
    "c80 find",
    "c80 shape",
    "c80 outline",
    "c80 body",
    "c80 pack",
    "c80 callers",
    "c80 refs",
    "c80 verify",
  ]) {
    assert.ok(ptr.includes(verb), `pointer missing ${verb}`);
  }

  const jsonRes = runC80(["skill", "--json"]);
  assert.equal(jsonRes.status, 0);
  const env = JSON.parse(jsonRes.stdout);
  assert.equal(env.result.agentsPointer, ptr);

  const template = fs.readFileSync(path.join(REPO_ROOT, "docs/c80-cli/SKILL-template.md"), "utf8");
  const claude = fs.readFileSync(path.join(REPO_ROOT, ".claude/skills/c80/SKILL.md"), "utf8");
  const agents = fs.readFileSync(path.join(REPO_ROOT, ".agents/skills/c80/SKILL.md"), "utf8");
  const readme = fs.readFileSync(path.join(REPO_ROOT, "docs/c80-cli/README.md"), "utf8");
  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");

  assert.equal(extractSkillPointer(template), ptr);
  assert.equal(extractSkillPointer(claude), ptr);
  assert.equal(extractSkillPointer(agents), ptr);
  assert.equal(extractReadmePointer(readme), ptr);
  assert.equal(extractAgentsMdPointer(agentsMd), ptr);
});

test("control: skill --install --json never mutates CLAUDE.md/AGENTS.md and never spawns c80d", () => {
  const ws = makeTmp();
  const runtime = makeTmp("c80-p4-rt-");
  try {
    const claudeMd = path.join(ws, "CLAUDE.md");
    const agentsMd = path.join(ws, "AGENTS.md");
    fs.writeFileSync(claudeMd, "# Claude\ncustom line\n");
    fs.writeFileSync(agentsMd, "# Agents\ncustom line\n");

    const res = runC80(["skill", "--install", "--dir", ws, "--json"], {
      env: cleanEnv({ XDG_RUNTIME_DIR: runtime }),
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const env = JSON.parse(res.stdout);
    assert.equal(env.ok, true);
    assert.equal(env.result.written.length, 2);

    assert.equal(fs.readFileSync(claudeMd, "utf8"), "# Claude\ncustom line\n");
    assert.equal(fs.readFileSync(agentsMd, "utf8"), "# Agents\ncustom line\n");
    assert.deepEqual(fs.readdirSync(runtime), [], "c80 skill --install must not touch XDG_RUNTIME_DIR / spawn c80d");
  } finally {
    cleanup(ws);
    cleanup(runtime);
  }
});

// ---------------------------------------------------------------------------
// 2. Passing Controls — Symlink Security & Edge Cases
// ---------------------------------------------------------------------------

test("control: leaf SKILL.md symlink escaping outside workspace (existing & dangling, abs & rel)", () => {
  for (const variant of ["abs-existing", "abs-dangling", "rel-existing", "rel-dangling"]) {
    const parent = makeTmp("c80-p4-leaf-");
    try {
      const ws = path.join(parent, "ws");
      const outside = path.join(parent, "outside");
      fs.mkdirSync(path.join(ws, ".claude", "skills", "c80"), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      const extFile = path.join(outside, "target.md");
      if (variant.endsWith("existing")) {
        fs.writeFileSync(extFile, "SENTINEL");
      }
      const target = variant.startsWith("abs")
        ? extFile
        : path.join("..", "..", "..", "..", "outside", "target.md");
      fs.symlinkSync(target, path.join(ws, ".claude", "skills", "c80", "SKILL.md"));

      const res = runC80(["skill", "--install", "--target", "claude", "--dir", ws, "--json"]);
      assert.equal(res.status, 2, `${variant}: expected exit 2, got ${res.status}: ${res.stdout}`);
      const env = JSON.parse(res.stdout);
      assert.equal(env.ok, false, variant);
      assert.equal(env.error.code, "usage", variant);
      assert.match(env.error.message, /symlink/i, variant);

      if (variant.endsWith("existing")) {
        assert.equal(fs.readFileSync(extFile, "utf8"), "SENTINEL", `${variant}: external file was mutated`);
      } else {
        assert.equal(fs.existsSync(extFile), false, `${variant}: dangling external file was created`);
      }
    } finally {
      cleanup(parent);
    }
  }
});

test("control: leaf SKILL.md symlink pointing to a directory inside workspace is refused", () => {
  const ws = makeTmp();
  try {
    const dir = path.join(ws, ".claude", "skills", "c80");
    fs.mkdirSync(path.join(dir, "subdir"), { recursive: true });
    fs.symlinkSync("subdir", path.join(dir, "SKILL.md"));

    const res = runC80(["skill", "--install", "--target", "claude", "--dir", ws, "--json"]);
    assert.equal(res.status, 2, res.stdout);
    const env = JSON.parse(res.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, "usage");
    assert.match(env.error.message, /directory/i);
  } finally {
    cleanup(ws);
  }
});

test("control: prefix-collision escape (/tmp/.../ws vs /tmp/.../ws2) refused", () => {
  const parent = makeTmp("c80-p4-pfx-");
  try {
    const ws = path.join(parent, "ws");
    const ws2 = path.join(parent, "ws2");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });
    fs.symlinkSync(path.join(ws2, "evil"), path.join(ws, ".claude"));

    const res = runC80(["skill", "--install", "--target", "auto", "--dir", ws, "--json"]);
    assert.equal(res.status, 2, res.stdout);
    const env = JSON.parse(res.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, "usage");
    assert.match(env.error.message, /symlink/i);
    assert.equal(fs.existsSync(path.join(ws2, "evil")), false);
  } finally {
    cleanup(parent);
  }
});

test("control: relative intermediate bounce exiting workspace and returning is refused", () => {
  const parent = makeTmp("c80-p4-relbounce-");
  try {
    const ws = path.join(parent, "ws");
    fs.mkdirSync(path.join(ws, ".agents", "skills"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.symlinkSync(path.join("..", "..", "ws", ".agents", "skills"), path.join(ws, ".claude", "skills"));

    const res = runC80(["skill", "--install", "--target", "claude", "--dir", ws, "--json"]);
    assert.equal(res.status, 2, res.stdout);
    const env = JSON.parse(res.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, "usage");
    assert.match(env.error.message, /symlink/i);
    assert.equal(fs.existsSync(path.join(ws, ".agents", "skills", "c80", "SKILL.md")), false);
  } finally {
    cleanup(parent);
  }
});

test("control: dangling relative symlink chain inside repo succeeds; escaping chain refuses", () => {
  const parent = makeTmp("c80-p4-chain-");
  try {
    // In-repo dangling chain: .claude/skills -> a -> b -> c (c doesn't exist yet)
    const wsIn = path.join(parent, "ws-in");
    fs.mkdirSync(path.join(wsIn, ".claude"), { recursive: true });
    fs.symlinkSync("b", path.join(wsIn, ".claude", "a"));
    fs.symlinkSync("c", path.join(wsIn, ".claude", "b"));
    fs.symlinkSync("a", path.join(wsIn, ".claude", "skills"));

    const okRes = runC80(["skill", "--install", "--target", "claude", "--dir", wsIn, "--json"]);
    assert.equal(okRes.status, 0, okRes.stdout || okRes.stderr);
    const okEnv = JSON.parse(okRes.stdout);
    const expected = path.join(fs.realpathSync(wsIn), ".claude", "c", "c80", "SKILL.md");
    assert.deepEqual(okEnv.result.written, [expected]);
    assert.equal(fs.existsSync(expected), true);

    // Escaping dangling chain: .claude/skills -> a -> b -> ../../outside/x
    const wsOut = path.join(parent, "ws-out");
    const outside = path.join(parent, "outside");
    fs.mkdirSync(path.join(wsOut, ".claude"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync("b", path.join(wsOut, ".claude", "a"));
    fs.symlinkSync(path.join("..", "..", "outside", "x"), path.join(wsOut, ".claude", "b"));
    fs.symlinkSync("a", path.join(wsOut, ".claude", "skills"));

    const badRes = runC80(["skill", "--install", "--target", "claude", "--dir", wsOut, "--json"]);
    assert.equal(badRes.status, 2, badRes.stdout);
    const badEnv = JSON.parse(badRes.stdout);
    assert.equal(badEnv.error.code, "usage");
    assert.match(badEnv.error.message, /symlink/i);
    assert.equal(fs.existsSync(path.join(outside, "x")), false);
  } finally {
    cleanup(parent);
  }
});

test("control: self-loop, 2-cycle, and >16-hop symlink chain are refused", () => {
  const ws = makeTmp();
  try {
    // 1. Self-loop: .claude -> .claude
    fs.symlinkSync(".claude", path.join(ws, ".claude"));
    const r1 = runC80(["skill", "--install", "--target", "auto", "--dir", ws, "--json"]);
    assert.equal(r1.status, 2, r1.stdout);
    assert.match(JSON.parse(r1.stdout).error.message, /loop/i);
  } finally {
    cleanup(ws);
  }

  const ws2 = makeTmp();
  try {
    // 2. 2-cycle: .claude/skills -> ../.agents/skills && .agents/skills -> ../.claude/skills
    fs.mkdirSync(path.join(ws2, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(ws2, ".agents"), { recursive: true });
    fs.symlinkSync("../.agents/skills", path.join(ws2, ".claude", "skills"));
    fs.symlinkSync("../.claude/skills", path.join(ws2, ".agents", "skills"));
    const r2 = runC80(["skill", "--install", "--target", "all", "--dir", ws2, "--json"]);
    assert.equal(r2.status, 2, r2.stdout);
    assert.match(JSON.parse(r2.stdout).error.message, /loop/i);
  } finally {
    cleanup(ws2);
  }

  const ws3 = makeTmp();
  try {
    // 3. 18-hop chain (> MAX_SYMLINK_HOPS=16)
    fs.mkdirSync(path.join(ws3, ".claude"), { recursive: true });
    for (let i = 0; i < 18; i++) {
      fs.symlinkSync(`h${i + 1}`, path.join(ws3, ".claude", `h${i}`));
    }
    fs.mkdirSync(path.join(ws3, ".claude", "h18"), { recursive: true });
    fs.symlinkSync("h0", path.join(ws3, ".claude", "skills"));
    const r3 = runC80(["skill", "--install", "--target", "claude", "--dir", ws3, "--json"]);
    assert.equal(r3.status, 2, r3.stdout);
    assert.match(JSON.parse(r3.stdout).error.message, /loop/i);
  } finally {
    cleanup(ws3);
  }
});

test("control: .claude regular file, .claude outside symlink with .agents present, CLAUDE.md directory", () => {
  // 1. .claude is a regular file alone -> auto falls back to all, fails non-directory without writing .agents
  const ws1 = makeTmp();
  try {
    fs.writeFileSync(path.join(ws1, ".claude"), "not a dir");
    const r1 = runC80(["skill", "--install", "--target", "auto", "--dir", ws1, "--json"]);
    assert.equal(r1.status, 2, r1.stdout);
    assert.match(JSON.parse(r1.stdout).error.message, /non-directory/i);
    assert.equal(fs.existsSync(path.join(ws1, ".agents")), false, "must pre-validate before writing .agents");
  } finally {
    cleanup(ws1);
  }

  // 2. .claude is a regular file while .agents dir exists -> auto picks agents and succeeds
  const ws2 = makeTmp();
  try {
    fs.writeFileSync(path.join(ws2, ".claude"), "not a dir");
    fs.mkdirSync(path.join(ws2, ".agents"), { recursive: true });
    const r2 = runC80(["skill", "--install", "--target", "auto", "--dir", ws2, "--json"]);
    assert.equal(r2.status, 0, r2.stdout || r2.stderr);
    const written = JSON.parse(r2.stdout).result.written;
    assert.deepEqual(written, [path.join(fs.realpathSync(ws2), ".agents", "skills", "c80", "SKILL.md")]);
  } finally {
    cleanup(ws2);
  }

  // 3. .claude is a symlink outside while .agents dir exists -> auto refuses exit 2 (/symlink/)
  const parent3 = makeTmp("c80-p4-out-");
  try {
    const ws3 = path.join(parent3, "ws");
    const outside = path.join(parent3, "outside");
    fs.mkdirSync(path.join(ws3, ".agents"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(ws3, ".claude"));
    const r3 = runC80(["skill", "--install", "--target", "auto", "--dir", ws3, "--json"]);
    assert.equal(r3.status, 2, r3.stdout);
    const env3 = JSON.parse(r3.stdout);
    assert.equal(env3.error.code, "usage");
    assert.match(env3.error.message, /symlink/i);
    assert.equal(fs.existsSync(path.join(ws3, ".agents", "skills")), false);
  } finally {
    cleanup(parent3);
  }

  // 4. CLAUDE.md is a directory -> ignored as marker, falls back to all
  const ws4 = makeTmp();
  try {
    fs.mkdirSync(path.join(ws4, "CLAUDE.md"), { recursive: true });
    const r4 = runC80(["skill", "--install", "--target", "auto", "--dir", ws4, "--json"]);
    assert.equal(r4.status, 0, r4.stdout || r4.stderr);
    assert.equal(JSON.parse(r4.stdout).result.written.length, 2);
  } finally {
    cleanup(ws4);
  }
});

test("control: whitespace-only and lowercase env vars do not trigger claude auto-detect", () => {
  const ws = makeTmp();
  try {
    const r1 = runC80(["skill", "--install", "--target", "auto", "--dir", ws, "--json"], {
      env: cleanEnv({ CLAUDECODE: "   ", claudecode: "1" }),
    });
    assert.equal(r1.status, 0, r1.stdout || r1.stderr);
    assert.equal(JSON.parse(r1.stdout).result.written.length, 2, "must fall back to all");
  } finally {
    cleanup(ws);
  }
});

test("control: dangling in-repo .claude/skills -> ../.agents/skills writes once and dedups", () => {
  const ws = makeTmp();
  try {
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.symlinkSync("../.agents/skills", path.join(ws, ".claude", "skills"));

    const rAll = runC80(["skill", "--install", "--target", "all", "--dir", ws, "--json"]);
    assert.equal(rAll.status, 0, rAll.stdout || rAll.stderr);
    const expected = path.join(fs.realpathSync(ws), ".agents", "skills", "c80", "SKILL.md");
    assert.deepEqual(JSON.parse(rAll.stdout).result.written, [expected]);
    assert.equal(fs.existsSync(expected), true);
    assert.equal(fs.existsSync(path.join(ws, ".claude", "skills", "c80", "SKILL.md")), true);

    const rAuto = runC80(["skill", "--install", "--target", "auto", "--dir", ws, "--json"]);
    assert.equal(rAuto.status, 0, rAuto.stdout || rAuto.stderr);
    assert.deepEqual(JSON.parse(rAuto.stdout).result.written, [expected]);
  } finally {
    cleanup(ws);
  }
});

// ---------------------------------------------------------------------------
// 3. Proven Defects (failing rows demonstrate exact bugs)
// ---------------------------------------------------------------------------

test("[PROVEN-DEFECT] absolute symlink bounce through outside directory (/tmp/.../outside/../ws/.agents/skills) must be refused", () => {
  const parent = makeTmp("c80-p4-absbounce-");
  try {
    const ws = path.join(parent, "ws");
    const outside = path.join(parent, "outside");
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".agents", "skills"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    // Symlink raw target leaves `ws` into `outside` and uses `..` to bounce back into `ws/.agents/skills`.
    const bounceTarget = `${outside}/../ws/.agents/skills`;
    fs.symlinkSync(bounceTarget, path.join(ws, ".claude", "skills"));

    const res = runC80(["skill", "--install", "--target", "claude", "--dir", ws, "--json"]);
    assert.equal(
      res.status,
      2,
      `expected exit 2 refusing outside-bouncing absolute symlink '${bounceTarget}', got exit ${res.status}: ${res.stdout}`,
    );
    const env = JSON.parse(res.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, "usage");
    assert.match(env.error.message, /symlink/i);
  } finally {
    cleanup(parent);
  }
});

test("[PROVEN-DEFECT] absolute symlink bounce through symlinked outside dir contradicts POSIX resolution and still writes", () => {
  const parent = makeTmp("c80-p4-symbounce-");
  try {
    const ws = path.join(parent, "ws");
    const evilSub = path.join(parent, "evil", "sub");
    const outsideLink = path.join(parent, "outside");
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    fs.mkdirSync(evilSub, { recursive: true });
    fs.symlinkSync(evilSub, outsideLink);

    // POSIX resolves `/parent/outside/../ws/.agents` to `/parent/evil/ws/.agents` (OUTSIDE `ws`!).
    // `path.normalize` collapses `outside/..` lexically to `/parent/ws/.agents`, bypassing the check.
    const bounceTarget = `${outsideLink}/../ws/.agents`;
    fs.symlinkSync(bounceTarget, path.join(ws, ".claude", "skills"));

    const realTarget = (() => {
      try {
        return fs.realpathSync(path.join(ws, ".claude", "skills"));
      } catch {
        return path.join(parent, "evil", "ws", ".agents");
      }
    })();
    assert.ok(!realTarget.startsWith(ws + path.sep), `sanity: POSIX target is outside ws: ${realTarget}`);

    const res = runC80(["skill", "--install", "--target", "claude", "--dir", ws, "--json"]);
    assert.equal(
      res.status,
      2,
      `expected exit 2 refusing POSIX-escaping symlink '${bounceTarget}' (POSIX target: ${realTarget}), got exit ${res.status}: ${res.stdout}`,
    );
  } finally {
    cleanup(parent);
  }
});

test("[PROVEN-DEFECT] leaf SKILL.md symlink pointing to an unrelated in-repo file silently overwrites it", () => {
  const ws = makeTmp();
  try {
    const targetFile = path.join(ws, "IMPORTANT.md");
    fs.writeFileSync(targetFile, "DO NOT OVERWRITE\n");
    fs.mkdirSync(path.join(ws, ".claude", "skills", "c80"), { recursive: true });
    fs.symlinkSync("../../../IMPORTANT.md", path.join(ws, ".claude", "skills", "c80", "SKILL.md"));

    const res = runC80(["skill", "--install", "--target", "claude", "--dir", ws, "--json"]);
    const content = fs.readFileSync(targetFile, "utf8");
    assert.equal(
      content,
      "DO NOT OVERWRITE\n",
      `unrelated in-repo file IMPORTANT.md was overwritten (exit ${res.status}, written=${res.stdout})`,
    );
  } finally {
    cleanup(ws);
  }
});

test("[PROVEN-DEFECT] repo AGENTS.md still instructs C80_AGENT_ID= prefix below the new pointer", () => {
  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
  assert.ok(
    !agentsMd.includes("C80_AGENT_ID="),
    "column-80/AGENTS.md still recommends C80_AGENT_ID=<...> while SKILL.md forbids env-var command prefixes",
  );
});
