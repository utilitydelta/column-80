"use strict";

// Adversarial empirical defect test for session-v85 Phase 2 (Loop 3 review).
// Reproduces confirmed defect against `src/cli/protocol.ts:187-189`
// (`DaemonResponse.id: number | string`) and `src/cli/c80d.ts:1529-1530`:
//   - P2c-F1: Valid RFC 8259 JSON frames with overflowed numeric `id`
//     (`1e999` / `-1e999`) parse to `Infinity` / `-Infinity`, bypass
//     `typeof raw.id === "number"`, and serialize via `JSON.stringify` as
//     `"id": null` on the NDJSON wire instead of normalizing to `-1`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p2c-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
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
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    let data = "";
    let settled = false;
    const finish = (err, reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(reply);
    };
    const timer = setTimeout(() => finish(new Error(`timed out waiting for reply to ${line}`)), timeoutMs);
    socket.on("connect", () => {
      socket.write(`${line}\n`);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      const nl = data.indexOf("\n");
      if (nl >= 0) {
        try {
          finish(null, JSON.parse(data.slice(0, nl)));
        } catch (err) {
          finish(err);
        }
      }
    });
    socket.on("error", (err) => finish(err));
    socket.on("close", () => finish(new Error(`socket closed before reply to ${line}`)));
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85a2c-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85a2c-${tag}-w-`)));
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
// P2c-F1: Non-finite numeric JSON `id` (`1e999` / `-1e999`) bypasses
//         `typeof raw.id === "number"` at `src/cli/c80d.ts:1530` and emits
//         `"id": null` on the wire instead of normalizing to `-1`.
// ---------------------------------------------------------------------------

test("P2c-F1: c80d normalizes non-finite numeric JSON id (1e999 / -1e999) to -1 instead of emitting id: null", async () => {
  await withIsolatedWorkspace("inf-id", async (sb) => {
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "id-check-owner" },
    });
    assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout}\n${warm.stderr}`);
    const { pid: daemonPid, socketPath } = warm.json.result;
    trackedPids.add(daemonPid);

    const rows = [
      {
        name: "positive overflow id (+Infinity) on ping",
        line: '{"id":1e999,"method":"ping"}',
        expectOk: true,
      },
      {
        name: "negative overflow id (-Infinity) on status",
        line: '{"id":-1e999,"method":"status"}',
        expectOk: true,
      },
      {
        name: "positive overflow id (+Infinity) on bad-request empty method",
        line: '{"id":1e999,"method":""}',
        expectOk: false,
        expectErrorCode: "bad-request",
      },
      {
        name: "negative overflow id (-Infinity) on recordStat bad-request",
        line: '{"id":-1e999,"method":"recordStat","params":null}',
        expectOk: false,
        expectErrorCode: "bad-request",
      },
    ];

    for (const row of rows) {
      const reply = await sendNdjsonLine(socketPath, row.line);
      assert.strictEqual(
        reply.id,
        -1,
        `row "${row.name}": DaemonResponse.id must normalize non-finite number to -1 (never null); got ${JSON.stringify(reply)}`,
      );
      assert.strictEqual(reply.ok, row.expectOk, `row "${row.name}": unexpected ok flag`);
      if (!row.expectOk) {
        assert.strictEqual(reply.error?.code, row.expectErrorCode, `row "${row.name}": unexpected error.code`);
      }
    }
  });
});
