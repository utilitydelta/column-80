"use strict";

// Adversarial empirical defect tests for session-v85 Phase 2 (`c80 stats`).
// Every test in this file reproduces a confirmed defect against
// session-v85/goal.md Section 5 and ARCHITECTURE.md invariants.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p2-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v85-p2-adv",
  [
    'export { requestOnce } from "../src/cli/daemonClient";',
  ].join("\n") + "\n",
);

const activeSandboxes = new Set();
const trackedPids = new Set();
const tmpDirs = [];

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function seedTsWorkspace(ws) {
  linkTypeScript(ws);
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify(
      {
        compilerOptions: {
          target: "ES2020",
          module: "commonjs",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts", "sub/**/*.ts"],
      },
      null,
      2,
    ),
    "src/app.ts": [
      "export interface OrderSummary {",
      "  orderId: string;",
      "  totalCents: number;",
      "}",
      "",
      "export function computeTotal(prices: number[]): number {",
      "  return prices.reduce((acc, p) => acc + p, 0);",
      "}",
      "",
      "export function buildOrder(orderId: string, prices: number[]): OrderSummary {",
      "  return { orderId, totalCents: computeTotal(prices) };",
      "}",
      "",
      "export function withExternalType(err: MissingExternalDto): number {",
      "  void err;",
      "  return 1;",
      "}",
      "",
    ].join("\n"),
    "sub/nested.ts": "export function nestedHelper(): number { return 42; }\n",
  });
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 45000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: PATH_WITH_BIN,
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "600000",
    };
    for (const key of ACTOR_ENV_VARS) {
      delete env[key];
    }
    for (const [k, v] of Object.entries(envExtra)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));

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
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms`));
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        try {
          json = JSON.parse(stdout.trim());
        } catch (err) {
          parseError = err;
        }
      }
      resolve({ status, signal, stdout, stderr, json, parseError });
    });
  });
}

function recordDaemonPidSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return null;
  try {
    const env = { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" };
    for (const key of ACTOR_ENV_VARS) delete env[key];
    const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const parsed = JSON.parse((res.stdout || "").trim());
      if (parsed?.result && Number.isInteger(parsed.result.pid)) {
        trackedPids.add(parsed.result.pid);
        return parsed.result.pid;
      }
    }
  } catch {
    // best-effort
  }
  return null;
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);
  if (fs.existsSync(sb.ws) && fs.existsSync(sb.runtimeDir)) {
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    try {
      await runC80(["stop", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 15000,
      });
    } catch {
      // fallback reap in test.after
    }
  }
  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withIsolatedWorkspace(tag, fn) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85a2-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85a2-${tag}-w-`)));
  initGitRepo(ws);
  const sb = { runtimeDir, ws };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await cleanupSandbox(sb);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  cleanupBundle();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2-F1: Zero-disk violation — c80 stats & long-path tryRecordStat create dirs
//        on disk when no daemon is running; symlink C80_RUNTIME_DIR crashes
//        c80 stats --json without a JSON envelope.
// ---------------------------------------------------------------------------

test("P2-F1a: c80 stats (json, text, --reset) must NOT create a missing C80_RUNTIME_DIR on disk", async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c85a2-f1a-")));
  tmpDirs.push(parent);
  const ws = path.join(parent, "ws");
  fs.mkdirSync(ws, { recursive: true });
  initGitRepo(ws);

  for (const args of [
    ["stats", "--json"],
    ["stats"],
    ["stats", "--reset", "--json"],
    ["stats", "--root", ws, "--actor", "agent-x", "--since", "1h", "--recent", "5", "--json"],
  ]) {
    const absentRuntimeDir = path.join(parent, `absent-rt-${Math.random().toString(16).slice(2, 8)}`);
    assert.strictEqual(fs.existsSync(absentRuntimeDir), false, "rig sanity: runtime dir absent before call");

    const res = await runC80(args, { cwd: ws, runtimeDir: absentRuntimeDir });
    assert.strictEqual(res.status, 0, `c80 ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
    if (args.includes("--json")) {
      assert.strictEqual(res.parseError, undefined);
      assert.strictEqual(res.json.result.running, false);
      assert.strictEqual(res.json.result.totalCalls, 0);
    }
    assert.strictEqual(
      fs.existsSync(absentRuntimeDir),
      false,
      `c80 ${args.join(" ")} must NOT create missing C80_RUNTIME_DIR (${absentRuntimeDir}) on disk`,
    );
  }
});

test("P2-F1b: plain c80 verify and c80 stats with a long existing C80_RUNTIME_DIR must NOT create fallback temp dir when daemon is stopped", async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c85a2-f1b-")));
  tmpDirs.push(parent);
  const ws = path.join(parent, "ws");
  fs.mkdirSync(ws, { recursive: true });
  initGitRepo(ws);
  seedTsWorkspace(ws);

  // Create an existing runtime dir whose path + '/<16hex>.sock' exceeds MAX_SOCKET_BYTES (100).
  const longRuntimeDir = path.join(parent, "long_runtime_dir_segment_alpha", "long_runtime_dir_segment_beta", "runtime");
  fs.mkdirSync(longRuntimeDir, { recursive: true, mode: 0o700 });
  const realLong = fs.realpathSync(longRuntimeDir);
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const fallbackShortDir = path.join(
    os.tmpdir(),
    `c80-${uid}-${crypto.createHash("sha256").update(realLong).digest("hex").slice(0, 8)}`,
  );
  // Ensure clean start and always clean up in finally so test leaves zero temp dirs.
  fs.rmSync(fallbackShortDir, { recursive: true, force: true });
  try {
    const verifyRes = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: ws,
      runtimeDir: realLong,
    });
    assert.ok(verifyRes.status === 0 || verifyRes.status === 1, `verify failed: ${verifyRes.stdout}\n${verifyRes.stderr}`);
    assert.strictEqual(
      fs.existsSync(fallbackShortDir),
      false,
      `plain c80 verify with no running daemon must NOT create fallback socket dir ${fallbackShortDir}`,
    );

    const statsRes = await runC80(["stats", "--json"], {
      cwd: ws,
      runtimeDir: realLong,
    });
    assert.strictEqual(statsRes.status, 0);
    assert.strictEqual(statsRes.json.result.running, false);
    assert.strictEqual(
      fs.existsSync(fallbackShortDir),
      false,
      `c80 stats with no running daemon must NOT create fallback socket dir ${fallbackShortDir}`,
    );
  } finally {
    fs.rmSync(fallbackShortDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2-F2: relativizePath records fabricated non-existent target path when
//        outline/body/callers/pack are run from a subdir with --root <repo>.
// ---------------------------------------------------------------------------

test("P2-F2: outline/body/callers/pack invoked from a subdir with --root <repo> record actual workspace-relative target, not fabricated subdir prefix", async () => {
  await withIsolatedWorkspace("f2-subdir", async (sb) => {
    seedTsWorkspace(sb.ws);
    const subDir = path.join(sb.ws, "sub");

    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    // Wait for TS ready.
    const probe = await runC80(["outline", "src/app.ts", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(probe.status, 0);

    const reset = await runC80(["stats", "--reset", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(reset.status, 0);

    // Invoke all 4 verbs from `sub/` using a `--root`-relative path `src/app.ts` (NOT `sub/src/app.ts`!).
    const outRes = await runC80(["outline", "src/app.ts", "--root", sb.ws, "--json"], {
      cwd: subDir,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(outRes.status, 0, `outline from subdir failed: ${outRes.stdout}\n${outRes.stderr}`);

    const bodyRes = await runC80(["body", "src/app.ts::computeTotal", "--root", sb.ws, "--json"], {
      cwd: subDir,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(bodyRes.status, 0, `body from subdir failed: ${bodyRes.stdout}\n${bodyRes.stderr}`);

    const callersRes = await runC80(["callers", "src/app.ts::computeTotal", "--root", sb.ws, "--json"], {
      cwd: subDir,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(callersRes.status, 0, `callers from subdir failed: ${callersRes.stdout}\n${callersRes.stderr}`);

    const packRes = await runC80(["pack", "src/app.ts::computeTotal", "--root", sb.ws, "--json"], {
      cwd: subDir,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(packRes.status, 0, `pack from subdir failed: ${packRes.stdout}\n${packRes.stderr}`);

    const stats = await runC80(["stats", "--root", sb.ws, "--recent", "10", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stats.status, 0);
    const recent = stats.json.result.recent;
    assert.strictEqual(recent.length, 4);

    assert.strictEqual(recent[0].target, "src/app.ts", `outline recorded wrong target: ${recent[0].target}`);
    assert.strictEqual(recent[1].target, "src/app.ts::computeTotal", `body recorded wrong target: ${recent[1].target}`);
    assert.strictEqual(recent[2].target, "src/app.ts::computeTotal", `callers recorded wrong target: ${recent[2].target}`);
    assert.strictEqual(recent[3].target, "src/app.ts::computeTotal", `pack recorded wrong target: ${recent[3].target}`);
  });
});

// ---------------------------------------------------------------------------
// P2-F3: c80 pack --budget 0 falsely records truncated: true when a mined
//        type has cause "not-found" even though budget.truncated is false.
// ---------------------------------------------------------------------------

test("P2-F3: c80 pack --budget 0 with an unresolvable mined type (budget.truncated === false) must record truncated: false", async () => {
  await withIsolatedWorkspace("f3-pack", async (sb) => {
    seedTsWorkspace(sb.ws);

    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    const probe = await runC80(["outline", "src/app.ts", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(probe.status, 0);

    await runC80(["stats", "--reset", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });

    const packRes = await runC80(["pack", "src/app.ts::withExternalType", "--budget", "0", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(packRes.status, 0, `pack failed: ${packRes.stdout}\n${packRes.stderr}`);
    const pr = packRes.json.result;
    // Confirm rig scenario: unlimited budget, zero truncation, only a not-found mined type in dropped.
    assert.strictEqual(pr.body.truncated, false, "rig sanity: body not truncated");
    assert.strictEqual(pr.callers.truncated, false, "rig sanity: callers not truncated");
    assert.strictEqual(pr.budget.truncated, false, "rig sanity: budget.truncated is false");
    assert.ok(
      pr.budget.dropped.some((d) => d.name === "MissingExternalDto" && d.cause === "not-found"),
      `rig sanity: expected MissingExternalDto not-found in budget.dropped, got ${JSON.stringify(pr.budget.dropped)}`,
    );

    const stats = await runC80(["stats", "--recent", "5", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stats.status, 0);
    assert.strictEqual(stats.json.result.recent.length, 1);
    assert.strictEqual(
      stats.json.result.recent[0].truncated,
      false,
      "pack --budget 0 with budget.truncated === false must record StatEvent.truncated === false",
    );
  });
});

// ---------------------------------------------------------------------------
// P2-F4: c80d recordStat RPC accepts non-recorded commands ("stats", "status")
//        and malformed/null payloads, corrupting live daemon stats.
// ---------------------------------------------------------------------------

test("P2-F4: c80d recordStat RPC must reject non-recorded commands (e.g. 'stats') and malformed payloads without corrupting stats", async () => {
  await withIsolatedWorkspace("f4-rpc", async (sb) => {
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    await runC80(["stats", "--reset", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });

    const prevRt = process.env.C80_RUNTIME_DIR;
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    try {
      await assert.rejects(
        () =>
          mod.requestOnce(
            sb.ws,
            "recordStat",
            {
              ts: Date.now(),
              actor: "rogue",
              command: "stats",
              ok: true,
              exitCode: 0,
              queryMs: 1,
              outBytes: 50,
              batchCount: 1,
              truncated: false,
              shellCapExceeded: false,
            },
            2000,
          ),
        "recordStat RPC must reject non-recorded command 'stats'",
      );

      await assert.rejects(
        () => mod.requestOnce(sb.ws, "recordStat", null, 2000),
        "recordStat RPC must reject null params",
      );

      await assert.rejects(
        () => mod.requestOnce(sb.ws, "recordStat", {}, 2000),
        "recordStat RPC must reject missing command",
      );
    } finally {
      if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
      else process.env.C80_RUNTIME_DIR = prevRt;
    }

    // Live daemon must remain healthy AND stats must remain completely clean (0 calls).
    const stats = await runC80(["stats", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stats.status, 0);
    assert.strictEqual(stats.json.result.running, true);
    assert.strictEqual(
      stats.json.result.totalCalls,
      0,
      `rejected recordStat RPCs must not corrupt stats, got byCommand=${JSON.stringify(stats.json.result.byCommand)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// P2-F5: Multi-byte UTF-8 corruption across Unix-socket chunk boundaries on
//        large `c80 stats --recent` responses (daemonClient.ts chunk.toString).
// ---------------------------------------------------------------------------

test("P2-F5: large c80 stats --recent response with multi-byte UTF-8 actors/targets must not corrupt UTF-8 across socket chunk boundaries", async () => {
  await withIsolatedWorkspace("f5-utf8", async (sb) => {
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    await runC80(["stats", "--reset", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });

    const prevRt = process.env.C80_RUNTIME_DIR;
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    // Dense 4-byte emoji + 3-byte CJK payload: ~1500 events -> ~450 KB NDJSON spanning ~7+ 64 KB chunks.
    const emojiActor = `agent-${"🚀".repeat(12)}-日本語`;
    const emojiTarget = `src/${"日本語テスト🚀".repeat(12)}.ts`;
    try {
      const BATCH = 50;
      for (let base = 0; base < 1500; base += BATCH) {
        const promises = [];
        for (let i = 0; i < BATCH; i += 1) {
          const idx = base + i;
          promises.push(
            mod.requestOnce(
              sb.ws,
              "recordStat",
              {
                ts: Date.now() + idx,
                actor: emojiActor,
                command: "outline",
                languageId: "typescript",
                target: `${emojiTarget}#${idx}`,
                ok: true,
                exitCode: 0,
                queryMs: 5,
                outBytes: 120,
                batchCount: 1,
                truncated: false,
                shellCapExceeded: false,
              },
              5000,
            ),
          );
        }
        await Promise.all(promises);
      }
    } finally {
      if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
      else process.env.C80_RUNTIME_DIR = prevRt;
    }

    const stats = await runC80(["stats", "--root", sb.ws, "--recent", "1500", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stats.status, 0, `stats --recent 1500 failed: ${stats.stderr}`);
    assert.strictEqual(stats.parseError, undefined, `stats JSON parse error: ${stats.parseError?.message}`);
    assert.strictEqual(stats.json.result.recent.length, 1500);
    assert.strictEqual(
      stats.stdout.includes("\uFFFD"),
      false,
      "stats --recent response must NOT contain U+FFFD replacement chars from split UTF-8 socket chunks",
    );
    for (const [idx, ev] of stats.json.result.recent.entries()) {
      assert.strictEqual(ev.actor, emojiActor, `recent[${idx}].actor corrupted: ${JSON.stringify(ev.actor)}`);
      assert.ok(ev.target.startsWith(emojiTarget), `recent[${idx}].target corrupted: ${JSON.stringify(ev.target)}`);
    }
  });
});

// ---------------------------------------------------------------------------
// P2-F6: Control-char-only --actor value bypasses empty-actor usage check.
// ---------------------------------------------------------------------------

test("P2-F6: c80 stats --actor with control-char-only value must exit 2 usage instead of silently returning 0 calls", async () => {
  await withIsolatedWorkspace("f6-ctrl-actor", async (sb) => {
    const res = await runC80(["stats", "--actor", "\x1b\x07", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(res.status, 2, `expected exit 2 usage for control-char-only --actor, got ${res.status}\nstdout:\n${res.stdout}`);
    assert.strictEqual(res.json.ok, false);
    assert.strictEqual(res.json.error?.code, "usage");
  });
});

// ---------------------------------------------------------------------------
// P2-F7: Usage errors on recorded verbs invoked from an external cwd drop the
//        event instead of recording to the target repo's running daemon.
// ---------------------------------------------------------------------------

test("P2-F7: usage errors on recorded verbs targeting a repo from external cwd must record into that repo's running daemon", async () => {
  await withIsolatedWorkspace("f7-usage-root", async (sb) => {
    seedTsWorkspace(sb.ws);
    const externalCwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c85a2-f7-ext-")));
    tmpDirs.push(externalCwd);

    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    await runC80(["stats", "--reset", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });

    const absFile = path.join(sb.ws, "src", "app.ts");

    // 1. c80 verify <absFile> --bad-flag from external cwd
    const r1 = await runC80(["verify", absFile, "--bad-flag", "--json"], {
      cwd: externalCwd,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "ext-usage-agent" },
    });
    assert.strictEqual(r1.status, 2);
    assert.strictEqual(r1.json.error?.code, "usage");

    // 2. c80 pack <absFile>::computeTotal --usages --no-callers from external cwd (session-v88 Amendment 1)
    const r2 = await runC80(["pack", `${absFile}::computeTotal`, "--usages", "--no-callers", "--json"], {
      cwd: externalCwd,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "ext-usage-agent" },
    });
    assert.strictEqual(r2.status, 2);
    assert.strictEqual(r2.json.error?.code, "usage");

    // 3. c80 outline --bad-flag --root <ws> from external cwd (--root after bad flag)
    const r3 = await runC80(["outline", "--bad-flag", "--root", sb.ws, "--json"], {
      cwd: externalCwd,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "ext-usage-agent" },
    });
    assert.strictEqual(r3.status, 2);
    assert.strictEqual(r3.json.error?.code, "usage");

    const stats = await runC80(["stats", "--root", sb.ws, "--recent", "10", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stats.status, 0);
    assert.strictEqual(
      stats.json.result.totalCalls,
      3,
      `expected all 3 usage errors targeting ${sb.ws} to be recorded, got ${stats.json.result.totalCalls}`,
    );
    assert.strictEqual(stats.json.result.byErrorCode.usage, 3);
  });
});
