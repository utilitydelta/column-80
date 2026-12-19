"use strict";

// Adversarial empirical defect tests for session-v85 Phase 2 (Loop 2 review).
// Every test in this file reproduces a confirmed defect empirically:
//   - P2b-F1: `src/cli/commands/stats.ts:183` emits quote-anchored `"[reset]"`,
//     tripping the repo-wide evidence-channel tag scan (`emitted.size < 22` in
//     `test/adversarial-v58-p1.test.cjs:799`) and breaking `npm run test:unit`.
//   - P2b-F2: `src/cli/c80d.ts:1513-1542` (`handleConnection`/`handleLine`) does
//     not validate that parsed NDJSON is a non-null JSON object; sending `null\n`
//     throws inside `.catch()` on `request.id`, crashing `c80d` via unhandled
//     rejection, leaving stale socket/lock artifacts, and wiping session stats.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p2b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const SRC_ROOT = path.join(REPO_ROOT, "src");
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

const activeSandboxes = new Set();
const trackedPids = new Set();

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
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

function sendNdjsonLine(socketPath, line, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = net.connect({ path: socketPath });
    let data = "";
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ ok: false, timedOut: true, data }), timeoutMs);
    socket.on("connect", () => {
      socket.write(`${line}\n`);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      const nl = data.indexOf("\n");
      if (nl >= 0) {
        finish({ ok: true, line: data.slice(0, nl), data });
      }
    });
    socket.on("close", () => finish({ ok: false, closed: true, data }));
    socket.on("error", (err) => finish({ ok: false, error: err.message, data }));
  });
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);
  if (fs.existsSync(sb.ws) && fs.existsSync(sb.runtimeDir)) {
    try {
      const st = await runC80(["status", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 10000,
      });
      if (Number.isInteger(st.json?.result?.pid)) {
        trackedPids.add(st.json.result.pid);
      }
      await runC80(["stop", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 10000,
      });
    } catch {
      // fallback reap in test.after
    }
  }
  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withIsolatedWorkspace(tag, fn) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85a2b-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85a2b-${tag}-w-`)));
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
});

// ---------------------------------------------------------------------------
// P2b-F1: `src/cli/commands/stats.ts:183` quote-anchored `"[reset]"` breaks
//         the repository-wide evidence-channel tag scan (`emitted.size < 22`).
// ---------------------------------------------------------------------------

test("P2b-F1: src/cli/commands/stats.ts must not emit a quote-anchored lower-case bracketed tag that breaches the repo channel-tag emitter bound (< 22)", () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else if (entry.name.endsWith(".ts")) {
        files.push(p);
      }
    }
  };
  walk(SRC_ROOT);

  const isComment = (line) => /^\s*(\/\/|\/?\*)/.test(line);
  const emitted = new Set();
  const cliMatches = [];
  for (const p of files) {
    const lines = fs.readFileSync(p, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (isComment(line)) continue;
      for (const m of line.matchAll(/["'`]\[([a-z][a-z0-9-]{2,})\]/g)) {
        emitted.add(m[1]);
        if (p.includes(`${path.sep}cli${path.sep}`)) {
          cliMatches.push(`${path.relative(REPO_ROOT, p)}:${i + 1} ([${m[1]}])`);
        }
      }
    }
  }

  assert.deepStrictEqual(
    cliMatches,
    [],
    `src/cli/* must not introduce quote-anchored lower-case channel-tag literals (mirrors src/cli/c80d.ts:74-75); found: ${cliMatches.join(", ")}`,
  );
  assert.ok(
    // Session-v97 M2a added `[runtime]` and `[store]`, so 23 became 25.
    emitted.size < 25,
    `repo channel-tag emitter bound (< 25 in test/adversarial-v58-p1.test.cjs, moved by session-v97's [setup], [runtime] and [store]) exceeded: size=${emitted.size}, tags=${JSON.stringify([...emitted].sort())}`,
  );
});

// ---------------------------------------------------------------------------
// P2b-F2: Non-object NDJSON request (`null\n`) crashes live `c80d` via
//         unhandled rejection in `handleLine`'s `.catch()`, wiping stats and
//         leaving stale socket/lock artifacts.
// ---------------------------------------------------------------------------

test("P2b-F2: non-object NDJSON frames (null, array, primitive) must return bad-request without crashing c80d or wiping in-memory session stats", async () => {
  await withIsolatedWorkspace("null-frame", async (sb) => {
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "session-owner" },
    });
    assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout}\n${warm.stderr}`);
    const daemonPid = warm.json.result.pid;
    const socketPath = warm.json.result.socketPath;
    trackedPids.add(daemonPid);

    // Sanity: daemon is alive with 1 recorded call (`warm`).
    const before = await runC80(["stats", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(before.status, 0);
    assert.strictEqual(before.json.result.running, true);
    assert.strictEqual(before.json.result.pid, daemonPid);
    assert.strictEqual(before.json.result.totalCalls, 1);

    // Send valid non-object JSON frames over the daemon Unix socket.
    for (const rawFrame of ["null", "123", '"hello"', "[1,2]"]) {
      const reply = await sendNdjsonLine(socketPath, rawFrame, 2000);
      assert.strictEqual(
        reply.ok,
        true,
        `c80d must reply with an NDJSON bad-request error for frame ${rawFrame}, got ${JSON.stringify(reply)}`,
      );
      const parsed = JSON.parse(reply.line);
      assert.strictEqual(parsed.ok, false, `frame ${rawFrame} must return ok: false`);
      assert.strictEqual(
        parsed.error?.code,
        "bad-request",
        `frame ${rawFrame} must return error.code === 'bad-request', got ${JSON.stringify(parsed)}`,
      );
    }

    // Daemon must STILL be running with the SAME PID and all in-memory stats intact.
    const after = await runC80(["stats", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(after.status, 0);
    assert.strictEqual(
      after.json.result.running,
      true,
      "c80d must survive non-object NDJSON frames without crashing",
    );
    assert.strictEqual(after.json.result.pid, daemonPid);
    assert.strictEqual(
      after.json.result.totalCalls,
      1,
      "in-memory session stats must remain intact after rejected non-object NDJSON frames",
    );
    assert.strictEqual(after.json.result.byActor["session-owner"]?.calls, 1);
  });
});
