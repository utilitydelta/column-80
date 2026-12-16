"use strict";

// Blind Oracle contract tests for Session 4H (`c80` v0.7.2) Phase 1:
//   Section 1A: PID-namespace-aware daemon locks (`currentPidNamespace`,
//               `isLockOwnerAlive`, `ns` file written in lock dir on Linux,
//               and fast bounded cross-namespace stale-lock eviction when
//               owner PID matches a live local PID with no listening socket).
//   Section 1B: Bounded one-shot transient disconnect retry
//               (`isTransientDaemonDisconnectError`, `requestWithRetry` with
//               injected deps, live wired recovery when a mock daemon severs
//               mid-RPC before reply, and strict non-spawning `status`/`stats`/
//               `stop` lifecycle controls).
//   Section 1C: Upfront `--root` directory validation (`validateExplicitRoot`,
//               exit 2 `not-found` with exact resolved-path diagnostics before
//               target resolution or daemon spawn across all 9 query/verify/warm
//               commands for missing dirs and regular files in JSON & text modes,
//               plus non-rejecting `status`/`stats`/`stop` controls).
//   Section 1D: `--actor <id>` flag across all 9 recorded commands (`find`,
//               `outline`, `body`, `pack`, `shape`, `callers`, `refs`, `verify`,
//               `warm`) overriding `C80_AGENT_ID` and harness session env vars
//               for both recorded outcomes and usage errors, empty/whitespace/
//               missing value refusals, plus `stats --actor` filter & env
//               precedence controls.
//
// Strictly black-box against `node dist/c80.cjs` and the frozen CLI/wire
// contract in `session-v94/goal.md`. Zero reads of `src/` internals.
//
// Run: SKIP_LIVE=1 node --test test/c80-v94-p1-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const AGENT_ID = "v94-p1-l1-oracle";
const IS_LINUX = process.platform === "linux";

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// Query current CLI version black-box so mock-daemon tests stay version-agnostic
// across both v0.7.1 baseline and v0.7.2 target builds.
const CURRENT_CLI_VERSION = (() => {
  const res = spawnSync(process.execPath, [C80_BIN, "--version"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.strictEqual(
    res.status,
    0,
    `c80 --version failed: status=${res.status} stderr=${res.stderr}`,
  );
  const ver = (res.stdout || "").trim().replace(/^c80\s+/i, "");
  assert.ok(ver.length > 0, `unexpected empty c80 --version output: ${JSON.stringify(res.stdout)}`);
  return ver;
})();

// ---------------------------------------------------------------------------
// Public exported contract bundle (bundled into os.tmpdir(), zero repo files)
// ---------------------------------------------------------------------------

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p1-mod-"));
const bundleOutfile = path.join(bundleDir, "contract.cjs");
let contractMod = null;
let contractBundleError = null;

try {
  esbuild.buildSync({
    stdin: {
      contents: [
        'export * as daemonClient from "./src/cli/daemonClient";',
        'export * as paths from "./src/cli/paths";',
      ].join("\n"),
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    outfile: bundleOutfile,
    format: "cjs",
    platform: "node",
  });
  contractMod = require(bundleOutfile);
} catch (err) {
  contractBundleError = err;
}

function getContract() {
  assert.strictEqual(
    contractBundleError,
    null,
    `failed to bundle public contract exports: ${contractBundleError?.message}`,
  );
  assert.ok(contractMod, "contract module bundle missing");
  return contractMod;
}

// ---------------------------------------------------------------------------
// Sandbox & process-reap bookkeeping (isolated C80_RUNTIME_DIR, zero orphans)
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();
const tempDirsToClean = new Set([bundleDir]);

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

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `repo typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function buildCliEnv(runtimeDir, envExtra = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
  };
  for (const key of ACTOR_ENV_VARS) {
    delete env[key];
  }
  env.C80_AGENT_ID = AGENT_ID;
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  return env;
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: buildCliEnv(runtimeDir, envExtra),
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
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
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

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], {
    encoding: "utf8",
    timeout: 10000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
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

function snapshotSandboxDaemons(sb) {
  if (fs.existsSync(sb.ws) && fs.existsSync(sb.runtimeDir)) {
    try {
      const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        env: buildCliEnv(sb.runtimeDir, sb.envExtra),
        encoding: "utf8",
        timeout: 15000,
      });
      if (res.status === 0) {
        const parsed = JSON.parse((res.stdout || "").trim());
        if (parsed?.result && Number.isInteger(parsed.result.pid)) {
          sb.daemonPids.add(parsed.result.pid);
          trackedPids.add(parsed.result.pid);
        }
      }
    } catch {
      // best-effort status lookup
    }
  }

  try {
    for (const ent of fs.readdirSync(sb.runtimeDir)) {
      const full = path.join(sb.runtimeDir, ent);
      if (ent.endsWith(".pid")) {
        const pid = Number(fs.readFileSync(full, "utf8").trim());
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
          sb.daemonPids.add(pid);
          trackedPids.add(pid);
        }
      } else if (ent.endsWith(".lock")) {
        const pidFile = path.join(full, "pid");
        if (fs.existsSync(pidFile)) {
          const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
            sb.daemonPids.add(pid);
            trackedPids.add(pid);
          }
        }
      }
    }
  } catch {
    // ignore
  }

  const psEntries = listPsEntries();
  for (const e of psEntries) {
    if (e.pid === process.pid) continue;
    if (e.command.includes(sb.runtimeDir)) {
      if (e.command.includes("c80d")) {
        sb.daemonPids.add(e.pid);
      } else {
        sb.childPids.add(e.pid);
      }
      trackedPids.add(e.pid);
    }
  }

  const queue = [...sb.daemonPids];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const e of psEntries) {
      if (e.ppid === parent && !seen.has(e.pid) && e.pid !== process.pid) {
        seen.add(e.pid);
        sb.childPids.add(e.pid);
        trackedPids.add(e.pid);
        queue.push(e.pid);
      }
    }
  }
}

async function waitPidsExit(pids, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = [...pids].filter((pid) => pid !== process.pid && isPidAlive(pid));
    if (alive.length === 0) return [];
    await sleep(60);
  }
  return [...pids].filter((pid) => pid !== process.pid && isPidAlive(pid));
}

function createSandbox(prefix, files, opts = {}) {
  const { initGit = true, linkTs = false, envExtra = {} } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p1-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (files && Object.keys(files).length > 0) writeFiles(ws, files);
  if (linkTs) linkTypeScript(ws);

  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    envExtra,
    daemonPids: new Set(),
    childPids: new Set(),
    mockPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      const res = await runC80(args, {
        cwd: callOpts.cwd ?? this.ws,
        runtimeDir: this.runtimeDir,
        envExtra: { ...this.envExtra, ...(callOpts.envExtra ?? {}) },
        timeoutMs: callOpts.timeoutMs ?? 120000,
      });
      snapshotSandboxDaemons(this);
      return res;
    },
    async cleanup({ bestEffort = false } = {}) {
      if (this.cleaned) return;
      this.cleaned = true;
      let statusRunning;
      let survivors = [];
      try {
        snapshotSandboxDaemons(this);
        for (const mpid of this.mockPids) {
          if (isPidAlive(mpid)) {
            try {
              process.kill(mpid, "SIGTERM");
            } catch {
              // ignore
            }
          }
        }
        if (fs.existsSync(this.ws)) {
          await runC80(["stop", "--root", this.ws, "--json"], {
            cwd: this.ws,
            runtimeDir: this.runtimeDir,
            envExtra: this.envExtra,
            timeoutMs: 30000,
          }).catch(() => {});
          const st = await runC80(["status", "--root", this.ws, "--json"], {
            cwd: this.ws,
            runtimeDir: this.runtimeDir,
            envExtra: this.envExtra,
            timeoutMs: 15000,
          }).catch(() => null);
          statusRunning = st?.json?.result?.running;
        }

        const allPids = new Set([...this.daemonPids, ...this.childPids, ...this.mockPids]);
        survivors = await waitPidsExit(allPids, 6000);
        if (survivors.length > 0) {
          for (const pid of survivors) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // already exited
            }
          }
          await waitPidsExit(survivors, 2000);
        }
      } finally {
        fs.rmSync(this.baseDir, { recursive: true, force: true });
        activeSandboxes.delete(this);
      }

      if (!bestEffort) {
        assert.strictEqual(
          statusRunning,
          false,
          `c80 status --root ${this.ws} --json must report running: false after stop`,
        );
        assert.deepStrictEqual(
          survivors,
          [],
          `sandbox ${prefix} left surviving daemon/LSP PIDs after c80 stop: ${survivors.join(", ")}`,
        );
      }
    },
  };

  activeSandboxes.add(sb);
  return sb;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await sb.cleanup({ bestEffort: true }).catch(() => {});
  }
  const alive = await waitPidsExit(trackedPids, 3000);
  if (alive.length > 0) {
    for (const pid of alive) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    assert.deepStrictEqual(
      alive,
      [],
      `orphan c80d/LSP PIDs survived suite teardown: ${alive.join(", ")}`,
    );
  }
  for (const d of tempDirsToClean) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Shared JSON-envelope assertion helpers
// ---------------------------------------------------------------------------

function assertJsonOk(res, expectedCommand, ctx) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${ctx}: invalid JSON stdout: ${res.parseError?.message}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(
    res.status,
    0,
    `${ctx}: expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(res.json?.ok, true, `${ctx}: expected json.ok === true: ${res.stdout}`);
  assert.strictEqual(
    res.json?.command,
    expectedCommand,
    `${ctx}: expected command === ${expectedCommand}: ${res.stdout}`,
  );
  assert.ok(
    res.json?.result && typeof res.json.result === "object",
    `${ctx}: missing result object: ${res.stdout}`,
  );
  return res.json.result;
}

function assertJsonError(res, expectedCommand, expectedCode, ctx) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${ctx}: invalid JSON stdout: ${res.parseError?.message}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(
    res.status,
    2,
    `${ctx}: expected exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(res.json?.ok, false, `${ctx}: expected json.ok === false: ${res.stdout}`);
  assert.strictEqual(
    res.json?.command,
    expectedCommand,
    `${ctx}: expected command === ${expectedCommand}: ${res.stdout}`,
  );
  assert.strictEqual(
    res.json?.error?.code,
    expectedCode,
    `${ctx}: expected error.code === ${expectedCode}, got ${res.json?.error?.code}: ${res.stdout}`,
  );
  assert.strictEqual(
    typeof res.json?.error?.message,
    "string",
    `${ctx}: missing error.message: ${res.stdout}`,
  );
  return res.json.error;
}

function assertNoDaemonSpawned(runtimeDir, ctx) {
  const entries = fs.existsSync(runtimeDir) ? fs.readdirSync(runtimeDir) : [];
  assert.deepStrictEqual(
    entries,
    [],
    `${ctx}: expected zero files/sockets/locks in C80_RUNTIME_DIR, found ${JSON.stringify(entries)}`,
  );
  const psDaemons = listPsEntries().filter(
    (e) => e.pid !== process.pid && e.command.includes(runtimeDir) && e.command.includes("c80d"),
  );
  assert.deepStrictEqual(
    psDaemons,
    [],
    `${ctx}: expected zero c80d processes for ${runtimeDir}, found ${JSON.stringify(psDaemons)}`,
  );
}

// ---------------------------------------------------------------------------
// Mock severing Unix-socket daemon helper for Section 1B live E2E retry test
// ---------------------------------------------------------------------------

function spawnSeveringMockDaemon({ socketPath, logPath, version }) {
  const serverScript = `
    const fs = require("node:fs");
    const net = require("node:net");

    const socketPath = process.env.MOCK_SOCK;
    const logPath = process.env.MOCK_LOG;
    const version = process.env.MOCK_VERSION;

    function logMethod(method) {
      fs.appendFileSync(logPath, method + "\\n", "utf8");
    }

    let severed = false;
    const srv = net.createServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        buf += chunk;
        while (buf.includes("\\n")) {
          const idx = buf.indexOf("\\n");
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          let req;
          try { req = JSON.parse(line); } catch { conn.destroy(); return; }
          logMethod(req.method || "unknown");
          if (req.method === "ping") {
            conn.write(JSON.stringify({
              id: req.id,
              ok: true,
              result: { pong: true, pid: process.pid, uptimeMs: 5, version },
            }) + "\\n");
          } else {
            // Simulate ephemeral sandbox teardown mid-RPC: unlink socket and
            // close listener BEFORE severing client socket so retry spawns cleanly.
            if (!severed) {
              severed = true;
              try { fs.unlinkSync(socketPath); } catch {}
              try { srv.close(); } catch {}
              conn.destroy();
              setTimeout(() => process.exit(0), 20).unref();
              return;
            }
            conn.destroy();
          }
        }
      });
    });

    try { fs.unlinkSync(socketPath); } catch {}
    srv.listen(socketPath, () => {
      process.stdout.write("READY:" + process.pid + "\\n");
    });
    process.on("SIGTERM", () => {
      try { fs.unlinkSync(socketPath); } catch {}
      process.exit(0);
    });
  `;

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", serverScript], {
      env: {
        ...process.env,
        MOCK_SOCK: socketPath,
        MOCK_LOG: logPath,
        MOCK_VERSION: version,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackedPids.add(child.pid);

    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`severing mock daemon timed out starting: stdout=${out} stderr=${err}`));
    }, 10000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      out += d;
      const m = out.match(/READY:(\d+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ pid: Number(m[1]), child });
      }
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`severing mock daemon exited early (${code}/${signal}): ${err}`));
      }
    });
  });
}

function readLoggedMethods(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Shared compact TypeScript fixture used across E2E tests
// ---------------------------------------------------------------------------

const TS_FIXTURE = {
  "tsconfig.json": JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        target: "ES2022",
        module: "CommonJS",
        noEmit: true,
      },
      include: ["src/**/*.ts"],
    },
    null,
    2,
  ),
  "src/types.ts": [
    "export interface WidgetSpec {",
    "  id: number;",
    "  label: string;",
    "}",
    "",
  ].join("\n"),
  "src/service.ts": [
    'import { WidgetSpec } from "./types";',
    "",
    "export function computeWidget(spec: WidgetSpec): number {",
    "  return spec.id + spec.label.length;",
    "}",
    "",
    "export function invokeWidget(spec: WidgetSpec): number {",
    "  return computeWidget(spec) * 2;",
    "}",
    "",
  ].join("\n"),
};

// ===========================================================================
// SECTION 1A: PID-Namespace-Aware Daemon Locks
// ===========================================================================

test("Section 1A (unit): currentPidNamespace returns Linux /proc/self/ns/pid link target", () => {
  const { daemonClient } = getContract();
  assert.strictEqual(
    typeof daemonClient.currentPidNamespace,
    "function",
    "daemonClient.currentPidNamespace must be exported",
  );

  const got = daemonClient.currentPidNamespace();
  if (IS_LINUX) {
    const expected = fs.readlinkSync("/proc/self/ns/pid").trim();
    assert.strictEqual(
      got,
      expected,
      `currentPidNamespace() must equal /proc/self/ns/pid (${JSON.stringify(expected)}), got ${JSON.stringify(got)}`,
    );
    assert.match(got, /^pid:\[\d+\]$/, `unexpected Linux PID namespace format: ${got}`);
  } else {
    assert.strictEqual(got, undefined, "currentPidNamespace() must return undefined on non-Linux");
  }
});

test("Section 1A (unit): isLockOwnerAlive rejects cross-namespace & invalid PIDs and falls back when either namespace is absent", () => {
  const { daemonClient } = getContract();
  assert.strictEqual(
    typeof daemonClient.isLockOwnerAlive,
    "function",
    "daemonClient.isLockOwnerAlive must be exported",
  );

  const rows = [
    {
      name: "same namespace + alive PID -> true",
      ownerPid: 4242,
      ownerNs: "pid:[111]",
      myNs: "pid:[111]",
      alive: true,
      expected: true,
    },
    {
      name: "same namespace + dead PID -> false",
      ownerPid: 4242,
      ownerNs: "pid:[111]",
      myNs: "pid:[111]",
      alive: false,
      expected: false,
    },
    {
      name: "different namespace even when checkPidAlive returns true -> false",
      ownerPid: 4242,
      ownerNs: "pid:[111]",
      myNs: "pid:[222]",
      alive: true,
      expected: false,
      expectProbeSkipped: true,
    },
    {
      name: "ownerPid undefined -> false",
      ownerPid: undefined,
      ownerNs: "pid:[111]",
      myNs: "pid:[111]",
      alive: true,
      expected: false,
      expectProbeSkipped: true,
    },
    {
      name: "ownerPid === 1 (init) -> false",
      ownerPid: 1,
      ownerNs: "pid:[111]",
      myNs: "pid:[111]",
      alive: true,
      expected: false,
      expectProbeSkipped: true,
    },
    {
      name: "ownerPid === 0 -> false",
      ownerPid: 0,
      ownerNs: "pid:[111]",
      myNs: "pid:[111]",
      alive: true,
      expected: false,
      expectProbeSkipped: true,
    },
    {
      name: "ownerPid negative -> false",
      ownerPid: -5,
      ownerNs: "pid:[111]",
      myNs: "pid:[111]",
      alive: true,
      expected: false,
      expectProbeSkipped: true,
    },
    {
      name: "ownerPid non-integer float -> false",
      ownerPid: 42.5,
      ownerNs: "pid:[111]",
      myNs: "pid:[111]",
      alive: true,
      expected: false,
      expectProbeSkipped: true,
    },
    {
      name: "ownerPid NaN -> false",
      ownerPid: Number.NaN,
      ownerNs: "pid:[111]",
      myNs: "pid:[111]",
      alive: true,
      expected: false,
      expectProbeSkipped: true,
    },
    {
      name: "ownerNs undefined -> falls back to checkPidAlive (true)",
      ownerPid: 4242,
      ownerNs: undefined,
      myNs: "pid:[222]",
      alive: true,
      expected: true,
    },
    {
      name: "ownerNs undefined -> falls back to checkPidAlive (false)",
      ownerPid: 4242,
      ownerNs: undefined,
      myNs: "pid:[222]",
      alive: false,
      expected: false,
    },
    {
      name: "myNs undefined -> falls back to checkPidAlive (true)",
      ownerPid: 4242,
      ownerNs: "pid:[111]",
      myNs: undefined,
      alive: true,
      expected: true,
    },
    {
      name: "myNs undefined -> falls back to checkPidAlive (false)",
      ownerPid: 4242,
      ownerNs: "pid:[111]",
      myNs: undefined,
      alive: false,
      expected: false,
    },
    {
      name: "both namespaces undefined -> falls back to checkPidAlive (true)",
      ownerPid: 4242,
      ownerNs: undefined,
      myNs: undefined,
      alive: true,
      expected: true,
    },
    {
      name: "both namespaces undefined -> falls back to checkPidAlive (false)",
      ownerPid: 4242,
      ownerNs: undefined,
      myNs: undefined,
      alive: false,
      expected: false,
    },
  ];

  for (const row of rows) {
    let probeCalls = 0;
    let probedPid = null;
    const probe = (pid) => {
      probeCalls += 1;
      probedPid = pid;
      return row.alive;
    };
    const got = daemonClient.isLockOwnerAlive(row.ownerPid, row.ownerNs, row.myNs, probe);
    assert.strictEqual(got, row.expected, `row [${row.name}]: expected ${row.expected}, got ${got}`);
    if (row.expectProbeSkipped) {
      assert.strictEqual(
        probeCalls,
        0,
        `row [${row.name}]: expected checkPidAlive not to be trusted/called, got ${probeCalls} call(s)`,
      );
    } else {
      assert.strictEqual(probeCalls, 1, `row [${row.name}]: expected 1 checkPidAlive call`);
      assert.strictEqual(probedPid, row.ownerPid, `row [${row.name}]: wrong PID passed to probe`);
    }
  }

  // Default checkPidAlive (omitted) against our own live process.pid
  const myNs = daemonClient.currentPidNamespace();
  assert.strictEqual(
    daemonClient.isLockOwnerAlive(process.pid, myNs, myNs),
    true,
    "default probe with live process.pid in same namespace must return true",
  );
  if (IS_LINUX) {
    assert.strictEqual(
      daemonClient.isLockOwnerAlive(process.pid, "pid:[9999999999]", myNs),
      false,
      "default probe with live process.pid in DIFFERENT namespace must return false",
    );
  }
});

test(
  "Section 1A (live E2E): fresh c80d lock dir writes valid ns file on Linux alongside owner and pid",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("1a-fresh-ns", TS_FIXTURE, { linkTs: true });
    try {
      const warm = await sb.c80(["warm", "--root", sb.ws, "--lang", "ts", "--json"]);
      const warmRes = assertJsonOk(warm, "warm", "1A fresh warm");

      const st = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const stRes = assertJsonOk(st, "status", "1A fresh status");
      assert.strictEqual(stRes.running, true);
      assert.strictEqual(stRes.pid, warmRes.pid);

      const lockDir = stRes.socketPath.replace(/\.sock$/, ".lock");
      assert.ok(fs.existsSync(lockDir), `expected lock dir at ${lockDir}`);
      const nsPath = path.join(lockDir, "ns");
      assert.ok(fs.existsSync(nsPath), `expected Linux PID namespace file at ${nsPath}`);

      const expectedNs = fs.readlinkSync("/proc/self/ns/pid").trim();
      const actualNs = fs.readFileSync(nsPath, "utf8").trim();
      assert.strictEqual(
        actualNs,
        expectedNs,
        `lock dir ns file must equal current PID namespace (${expectedNs}), got ${JSON.stringify(actualNs)}`,
      );
      assert.strictEqual(
        fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim(),
        String(stRes.pid),
        "lock dir pid must match running daemon pid",
      );
      assert.ok(
        fs.readFileSync(path.join(lockDir, "owner"), "utf8").trim().length > 0,
        "lock dir owner must be non-empty",
      );

      await sb.cleanup();
    } finally {
      await sb.cleanup({ bestEffort: true });
    }
  },
);

test(
  "Section 1A (live E2E): stale cross-namespace lock with live local PID and no socket is evicted in <6s and replaced with valid ns lock",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("1a-evict-cross-ns", TS_FIXTURE, { linkTs: true });
    try {
      // Discover exact socket/lock path while daemon is stopped.
      const coldStatus = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const coldRes = assertJsonOk(coldStatus, "status", "1A cold status");
      assert.strictEqual(coldRes.running, false);
      const socketPath = coldRes.socketPath;
      assert.ok(
        typeof socketPath === "string" && socketPath.endsWith(".sock"),
        `unexpected socketPath: ${JSON.stringify(socketPath)}`,
      );
      assert.strictEqual(fs.existsSync(socketPath), false, "socket must not exist before test");

      const currentNs = fs.readlinkSync("/proc/self/ns/pid").trim();
      const foreignNs = currentNs === "pid:[9999999999]" ? "pid:[9999999998]" : "pid:[9999999999]";
      const lockDir = socketPath.replace(/\.sock$/, ".lock");
      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(path.join(lockDir, "owner"), "stale-cross-ns-owner", "utf8");
      fs.writeFileSync(path.join(lockDir, "ns"), foreignNs, "utf8");
      // Guaranteed-alive PID in OUR PID namespace to reproduce namespace PID collision!
      fs.writeFileSync(path.join(lockDir, "pid"), String(process.pid), "utf8");

      const t0 = Date.now();
      const res = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--json"], {
        timeoutMs: 25000,
      });
      const elapsedMs = Date.now() - t0;

      const outlineRes = assertJsonOk(res, "outline", "1A outline after cross-ns stale lock");
      const names = (outlineRes.symbols || []).map((s) => s.name);
      assert.ok(
        names.includes("computeWidget"),
        `expected outline symbols to include computeWidget, got ${JSON.stringify(names)}`,
      );
      assert.ok(
        elapsedMs < 6000,
        `cross-namespace stale lock eviction must complete in <6000ms (not stall 10-15s), took ${elapsedMs}ms`,
      );

      // Verify newly spawned c80d owns the lock with current namespace & its own PID.
      const st = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const stRes = assertJsonOk(st, "status", "1A status after eviction");
      assert.strictEqual(stRes.running, true);
      assert.notStrictEqual(
        stRes.pid,
        process.pid,
        "new daemon PID must be the freshly spawned c80d, not the stale test runner PID",
      );
      assert.ok(fs.existsSync(path.join(lockDir, "ns")), "freshly spawned c80d lock dir must contain ns file");
      assert.strictEqual(
        fs.readFileSync(path.join(lockDir, "ns"), "utf8").trim(),
        currentNs,
        "fresh lock dir ns file must equal current Linux PID namespace",
      );
      assert.strictEqual(
        fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim(),
        String(stRes.pid),
        "fresh lock dir pid must match new c80d pid",
      );
      assert.notStrictEqual(
        fs.readFileSync(path.join(lockDir, "owner"), "utf8").trim(),
        "stale-cross-ns-owner",
        "stale owner token must be replaced",
      );

      await sb.cleanup();
    } finally {
      await sb.cleanup({ bestEffort: true });
    }
  },
);

// ===========================================================================
// SECTION 1B: Bounded One-Shot Transient Disconnect Retry
// ===========================================================================

test("Section 1B (unit): isTransientDaemonDisconnectError classifies pre-reply disconnects vs timeouts, RPC errors, and runtime errors", () => {
  const { daemonClient } = getContract();
  assert.strictEqual(
    typeof daemonClient.isTransientDaemonDisconnectError,
    "function",
    "daemonClient.isTransientDaemonDisconnectError must be exported",
  );

  const mkErr = (message, code) => {
    const err = new Error(message);
    if (code !== undefined) err.code = code;
    return err;
  };

  const rows = [
    // Transient pre-reply transport disconnects -> true
    { name: "connection closed before reply", err: mkErr("c80d connection closed before reply"), expected: true },
    { name: "ECONNRESET error code + msg", err: mkErr("read ECONNRESET", "ECONNRESET"), expected: true },
    { name: "ECONNRESET message only", err: mkErr("socket hang up: ECONNRESET"), expected: true },
    { name: "EPIPE error code + msg", err: mkErr("write EPIPE", "EPIPE"), expected: true },
    { name: "EPIPE message only", err: mkErr("broken pipe (EPIPE)"), expected: true },
    {
      name: "ECONNREFUSED error code + msg",
      err: mkErr("connect ECONNREFUSED /tmp/c80/abc.sock", "ECONNREFUSED"),
      expected: true,
    },
    { name: "no daemon socket at ...", err: mkErr("no daemon socket at /tmp/c80/abc.sock"), expected: true },
    {
      name: "ENOENT on .sock path",
      err: mkErr("connect ENOENT /tmp/c80/abc.sock", "ENOENT"),
      expected: true,
    },

    // Non-transient errors -> false
    { name: "timed out after 30000ms", err: mkErr("c80d request timed out after 30000ms"), expected: false },
    { name: "timed out after 5000ms", err: mkErr("timed out after 5000ms"), expected: false },
    {
      name: "unsafe runtime directory",
      err: mkErr("unsafe runtime directory: /tmp/world-writable"),
      expected: false,
    },
    {
      name: "ENOENT on regular source file (non-.sock)",
      err: mkErr("ENOENT: no such file or directory, open '/tmp/ws/src/a.ts'", "ENOENT"),
      expected: false,
    },
    { name: "RPC not-found", err: mkErr("symbol not found", "not-found"), expected: false },
    { name: "RPC ambiguous-symbol", err: mkErr("ambiguous symbol Foo", "ambiguous-symbol"), expected: false },
    { name: "RPC warming", err: mkErr("extractor still warming", "warming"), expected: false },
    { name: "RPC usage", err: mkErr("invalid argument", "usage"), expected: false },
    {
      name: "RPC unsupported-language",
      err: mkErr("unsupported language: foo", "unsupported-language"),
      expected: false,
    },
    {
      name: "RPC toolchain-missing",
      err: mkErr("rust-analyzer not found", "toolchain-missing"),
      expected: false,
    },
    {
      name: "RPC not-found even if message mentions disconnect text",
      err: mkErr("connection closed before reply", "not-found"),
      expected: false,
    },
    {
      name: "RPC warming even if message mentions ECONNRESET",
      err: mkErr("ECONNRESET during warm", "warming"),
      expected: false,
    },
    {
      name: "RPC usage even if message mentions no daemon socket",
      err: mkErr("no daemon socket at /tmp/x.sock", "usage"),
      expected: false,
    },
    { name: "generic non-disconnect error", err: mkErr("unexpected JSON parse error"), expected: false },
    { name: "null", err: null, expected: false },
    { name: "undefined", err: undefined, expected: false },
  ];

  for (const row of rows) {
    const got = daemonClient.isTransientDaemonDisconnectError(row.err);
    assert.strictEqual(got, row.expected, `row [${row.name}]: expected ${row.expected}, got ${got}`);
  }
});

test("Section 1B (unit): requestWithRetry executes 0 retries on success/non-transient and exactly 1 retry on transient disconnect", async (t) => {
  const { daemonClient } = getContract();
  assert.strictEqual(
    typeof daemonClient.requestWithRetry,
    "function",
    "daemonClient.requestWithRetry must be exported",
  );

  await t.test("succeeds on first attempt -> 1 ensure, 1 request", async () => {
    const events = [];
    const expected = { symbols: [{ name: "computeWidget" }] };
    const got = await daemonClient.requestWithRetry(
      "/tmp/repo-a",
      "outline",
      { file: "src/service.ts" },
      12345,
      {
        ensure: async (root) => {
          events.push(["ensure", root]);
        },
        request: async (root, method, params, timeoutMs) => {
          events.push(["request", root, method, params, timeoutMs]);
          return expected;
        },
      },
    );

    assert.deepStrictEqual(got, expected);
    assert.deepStrictEqual(events, [
      ["ensure", "/tmp/repo-a"],
      ["request", "/tmp/repo-a", "outline", { file: "src/service.ts" }, 12345],
    ]);
  });

  await t.test("fails once with each transient disconnect -> retries exactly once (2 ensure, 2 request)", async () => {
    const transientErrors = [
      { name: "connection closed before reply", err: new Error("c80d connection closed before reply") },
      { name: "ECONNRESET", err: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) },
      { name: "EPIPE", err: Object.assign(new Error("write EPIPE"), { code: "EPIPE" }) },
      { name: "ECONNREFUSED", err: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) },
      { name: "no daemon socket", err: new Error("no daemon socket at /tmp/rt/abc.sock") },
      { name: "socket ENOENT", err: Object.assign(new Error("connect ENOENT /tmp/rt/abc.sock"), { code: "ENOENT" }) },
    ];

    for (const row of transientErrors) {
      const events = [];
      let reqAttempts = 0;
      const got = await daemonClient.requestWithRetry("/tmp/repo-b", "body", { target: "a" }, 5000, {
        ensure: async () => {
          events.push("ensure");
        },
        request: async () => {
          events.push("request");
          reqAttempts += 1;
          if (reqAttempts === 1) throw row.err;
          return { recovered: row.name };
        },
      });
      assert.deepStrictEqual(got, { recovered: row.name }, `row [${row.name}]: wrong retry result`);
      assert.deepStrictEqual(
        events,
        ["ensure", "request", "ensure", "request"],
        `row [${row.name}]: expected exactly 2 ensure + 2 request calls`,
      );
    }

    // Also verify transient failure during ensure() on attempt 1 retries once cleanly.
    const ensureEvents = [];
    let ensureAttempts = 0;
    const ensureGot = await daemonClient.requestWithRetry("/tmp/repo-b2", "outline", {}, 5000, {
      ensure: async () => {
        ensureEvents.push("ensure");
        ensureAttempts += 1;
        if (ensureAttempts === 1) throw new Error("connection closed before reply");
      },
      request: async () => {
        ensureEvents.push("request");
        return { ok: true };
      },
    });
    assert.deepStrictEqual(ensureGot, { ok: true });
    assert.deepStrictEqual(ensureEvents, ["ensure", "ensure", "request"]);
  });

  await t.test("fails twice with transient disconnect -> stops at 2 attempts and appends sandbox warm hint", async () => {
    const events = [];
    const firstErr = new Error("connection closed before reply");
    const secondErr = Object.assign(new Error("connect ECONNRESET /tmp/rt/x.sock"), {
      code: "ECONNRESET",
    });

    await assert.rejects(
      () =>
        daemonClient.requestWithRetry("/tmp/repo-c", "find", { query: "Foo" }, 8000, {
          ensure: async () => {
            events.push("ensure");
          },
          request: async () => {
            events.push("request");
            throw events.filter((e) => e === "request").length === 1 ? firstErr : secondErr;
          },
        }),
      (thrown) => {
        assert.ok(thrown instanceof Error, "must throw an Error");
        assert.ok(
          thrown.message.includes(secondErr.message),
          `thrown message must preserve second error message (${secondErr.message}), got: ${thrown.message}`,
        );
        assert.ok(
          thrown.message.includes("hint:") && thrown.message.includes("c80 warm --root"),
          `thrown message must include sandbox warm hint ('c80 warm --root'), got: ${thrown.message}`,
        );
        return true;
      },
    );

    assert.deepStrictEqual(
      events,
      ["ensure", "request", "ensure", "request"],
      "must stop strictly after 2 attempts (never loop)",
    );
  });

  await t.test("fails on retry with non-transient error -> stops at 2 attempts and rethrows without warm hint", async () => {
    const events = [];
    const rpcErr = Object.assign(new Error("symbol not found: Missing"), { code: "not-found" });
    let attempt = 0;

    await assert.rejects(
      () =>
        daemonClient.requestWithRetry("/tmp/repo-c2", "body", {}, 8000, {
          ensure: async () => {
            events.push("ensure");
          },
          request: async () => {
            events.push("request");
            attempt += 1;
            if (attempt === 1) throw new Error("connection closed before reply");
            throw rpcErr;
          },
        }),
      (thrown) => {
        assert.strictEqual(thrown, rpcErr, "non-transient retry error must be rethrown as-is");
        assert.ok(
          !thrown.message.includes("c80 warm --root"),
          "non-transient retry error must not have sandbox warm hint appended",
        );
        return true;
      },
    );
    assert.deepStrictEqual(events, ["ensure", "request", "ensure", "request"]);
  });

  await t.test("fails on first attempt with non-transient error -> 0 retries (1 ensure, 1 request)", async () => {
    const nonTransientRows = [
      { name: "RPC not-found", err: Object.assign(new Error("symbol not found"), { code: "not-found" }) },
      { name: "RPC ambiguous-symbol", err: Object.assign(new Error("ambiguous symbol"), { code: "ambiguous-symbol" }) },
      { name: "RPC warming", err: Object.assign(new Error("still warming"), { code: "warming" }) },
      { name: "RPC usage", err: Object.assign(new Error("bad arg"), { code: "usage" }) },
      { name: "timeout", err: new Error("c80d request timed out after 30000ms") },
      { name: "unsafe runtime directory", err: new Error("unsafe runtime directory: /tmp/bad") },
    ];

    for (const row of nonTransientRows) {
      const events = [];
      await assert.rejects(
        () =>
          daemonClient.requestWithRetry("/tmp/repo-d", "outline", {}, 5000, {
            ensure: async () => {
              events.push("ensure");
            },
            request: async () => {
              events.push("request");
              throw row.err;
            },
          }),
        (thrown) => {
          assert.strictEqual(thrown, row.err, `row [${row.name}]: must rethrow original error`);
          assert.ok(
            !thrown.message.includes("c80 warm --root"),
            `row [${row.name}]: must not append warm hint`,
          );
          return true;
        },
      );
      assert.deepStrictEqual(
        events,
        ["ensure", "request"],
        `row [${row.name}]: expected 0 retries (1 ensure, 1 request)`,
      );
    }
  });
});

test("Section 1B (live E2E control): status, stats, and stop remain strictly non-spawning on a fresh C80_RUNTIME_DIR", async () => {
  const sb = createSandbox("1b-nonspawn", TS_FIXTURE, { linkTs: true });
  try {
    const st = await sb.c80(["status", "--root", sb.ws, "--json"]);
    const stRes = assertJsonOk(st, "status", "1B fresh status");
    assert.strictEqual(stRes.running, false);
    assertNoDaemonSpawned(sb.runtimeDir, "after cold status");

    const stats = await sb.c80(["stats", "--root", sb.ws, "--json"]);
    const statsRes = assertJsonOk(stats, "stats", "1B fresh stats");
    assert.strictEqual(statsRes.running, false);
    assert.strictEqual(statsRes.totalCalls, 0);
    assertNoDaemonSpawned(sb.runtimeDir, "after cold stats");

    const stop = await sb.c80(["stop", "--root", sb.ws, "--json"]);
    const stopRes = assertJsonOk(stop, "stop", "1B fresh stop");
    assert.strictEqual(stopRes.stopped, true);
    assertNoDaemonSpawned(sb.runtimeDir, "after cold stop");

    await sb.cleanup();
  } finally {
    await sb.cleanup({ bestEffort: true });
  }
});

test("Section 1B (live E2E): query & warm commands recover transparently in 1 retry when daemon severs socket mid-RPC", async () => {
  const scenarios = [
    {
      name: "outline",
      args: (ws) => ["outline", "src/service.ts", "--root", ws, "--json"],
      expectedMethod: "outline",
      verifyResult: (result) => {
        const names = (result.symbols || []).map((s) => s.name);
        assert.ok(names.includes("computeWidget"), `expected computeWidget in outline: ${JSON.stringify(names)}`);
      },
    },
    {
      name: "body",
      args: (ws) => ["body", "src/service.ts::computeWidget", "--root", ws, "--json"],
      expectedMethod: "body",
      verifyResult: (result) => {
        assert.strictEqual(result.symbol, "computeWidget");
        assert.ok(String(result.body || "").includes("spec.id + spec.label.length"));
      },
    },
    {
      name: "warm",
      args: (ws) => ["warm", "--root", ws, "--lang", "ts", "--json"],
      expectedMethod: "warm",
      verifyResult: (result) => {
        assert.ok(Number.isInteger(result.pid) && result.pid > 1, `expected live pid: ${JSON.stringify(result)}`);
      },
    },
  ];

  for (const sc of scenarios) {
    const sb = createSandbox(`1b-sever-${sc.name}`, TS_FIXTURE, { linkTs: true });
    try {
      const cold = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const coldRes = assertJsonOk(cold, "status", `1B sever ${sc.name} cold status`);
      const socketPath = coldRes.socketPath;
      const logPath = path.join(sb.baseDir, `mock-${sc.name}.log`);

      const mock = await spawnSeveringMockDaemon({
        socketPath,
        logPath,
        version: CURRENT_CLI_VERSION,
      });
      sb.mockPids.add(mock.pid);

      const res = await sb.c80(sc.args(sb.ws), { timeoutMs: 30000 });
      const result = assertJsonOk(res, sc.name, `1B sever recovery for ${sc.name}`);
      sc.verifyResult(result);

      // Assert the severing scenario actually occurred!
      const methods = readLoggedMethods(logPath);
      assert.ok(
        methods.includes("ping"),
        `${sc.name}: mock daemon must have received ping, saw ${JSON.stringify(methods)}`,
      );
      assert.ok(
        methods.includes(sc.expectedMethod),
        `${sc.name}: mock daemon must have received ${sc.expectedMethod} before severing, saw ${JSON.stringify(methods)}`,
      );

      // Real c80d should now be running cleanly under a new PID.
      const stAfter = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const stAfterRes = assertJsonOk(stAfter, "status", `1B sever ${sc.name} post status`);
      assert.strictEqual(stAfterRes.running, true);
      assert.notStrictEqual(stAfterRes.pid, mock.pid, `${sc.name}: expected newly spawned real c80d PID`);

      await sb.cleanup();
    } finally {
      await sb.cleanup({ bestEffort: true });
    }
  }
});

// ===========================================================================
// SECTION 1C: Upfront `--root` Directory Validation
// ===========================================================================

test("Section 1C (unit): validateExplicitRoot validates missing dirs, ENOTDIR, regular files, broken symlinks, and canonical dirs", () => {
  const { paths } = getContract();
  assert.strictEqual(
    typeof paths.validateExplicitRoot,
    "function",
    "paths.validateExplicitRoot must be exported",
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p1-1c-unit-"));
  tempDirsToClean.add(tmp);

  const realDir = path.join(tmp, "real-repo");
  const linkDir = path.join(tmp, "link-repo");
  const regFile = path.join(tmp, "plain.txt");
  const brokenLink = path.join(tmp, "broken-link");
  const missingRel = "../definitely-missing-sibling-repo";
  const missingAbs = path.join(tmp, "no-such-dir");
  const underFile = path.join(regFile, "nested");

  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, linkDir, "dir");
  fs.writeFileSync(regFile, "not a dir\n", "utf8");
  fs.symlinkSync(path.join(tmp, "target-gone"), brokenLink);

  // Valid directory & symlink to directory
  const okReal = paths.validateExplicitRoot(realDir);
  assert.deepStrictEqual(okReal, { ok: true, canonical: fs.realpathSync(realDir) });

  const okLink = paths.validateExplicitRoot("link-repo", tmp);
  assert.deepStrictEqual(okLink, { ok: true, canonical: fs.realpathSync(realDir) });

  // Missing relative directory (with explicit cwd)
  const resolvedRel = path.resolve(tmp, missingRel);
  const resMissingRel = paths.validateExplicitRoot(missingRel, tmp);
  assert.deepStrictEqual(resMissingRel, {
    ok: false,
    code: "not-found",
    message: `root directory not found: ${missingRel} (resolved: ${resolvedRel}; check path or sandbox mount)`,
  });

  // Missing absolute directory
  const resolvedAbs = path.resolve(missingAbs);
  const resMissingAbs = paths.validateExplicitRoot(missingAbs);
  assert.deepStrictEqual(resMissingAbs, {
    ok: false,
    code: "not-found",
    message: `root directory not found: ${missingAbs} (resolved: ${resolvedAbs}; check path or sandbox mount)`,
  });

  // ENOTDIR (path traversing a regular file)
  const resolvedUnder = path.resolve(underFile);
  const resUnder = paths.validateExplicitRoot(underFile);
  assert.deepStrictEqual(resUnder, {
    ok: false,
    code: "not-found",
    message: `root directory not found: ${underFile} (resolved: ${resolvedUnder}; check path or sandbox mount)`,
  });

  // Broken symlink
  const resolvedBroken = path.resolve(brokenLink);
  const resBroken = paths.validateExplicitRoot(brokenLink);
  assert.deepStrictEqual(resBroken, {
    ok: false,
    code: "not-found",
    message: `root directory not found: ${brokenLink} (resolved: ${resolvedBroken}; check path or sandbox mount)`,
  });

  // Existing regular file
  const resolvedFile = path.resolve(regFile);
  const resFile = paths.validateExplicitRoot(regFile);
  assert.deepStrictEqual(resFile, {
    ok: false,
    code: "not-found",
    message: `root path is not a directory: ${regFile} (resolved: ${resolvedFile})`,
  });
});

test("Section 1C (live E2E): all 9 query/verify/warm commands reject missing --root and regular-file --root upfront without spawning c80d", async () => {
  const sb = createSandbox("1c-bad-root", TS_FIXTURE, { linkTs: true });
  try {
    const missingAbs = path.join(sb.baseDir, "unmounted-sibling-repo");
    const missingRel = "../unmounted-rel-sibling";
    const resolvedMissingRel = path.resolve(sb.ws, missingRel);
    const regularFile = path.join(sb.baseDir, "regular-file.txt");
    fs.writeFileSync(regularFile, "hello\n", "utf8");

    const commandRows = [
      { cmd: "find", args: (r) => ["find", "computeWidget", "--root", r] },
      { cmd: "outline", args: (r) => ["outline", "src/service.ts", "--root", r] },
      { cmd: "body", args: (r) => ["body", "src/service.ts::computeWidget", "--root", r] },
      { cmd: "pack", args: (r) => ["pack", "src/service.ts::computeWidget", "--root", r] },
      { cmd: "shape", args: (r) => ["shape", "WidgetSpec", "--lang", "ts", "--root", r] },
      { cmd: "callers", args: (r) => ["callers", "src/service.ts::computeWidget", "--root", r] },
      { cmd: "refs", args: (r) => ["refs", "src/types.ts::WidgetSpec::id", "--root", r] },
      { cmd: "verify", args: (r) => ["verify", "src/service.ts", "--root", r] },
      { cmd: "verify", label: "verify --remediate", args: (r) => ["verify", "crates/core/src/lib.rs", "--remediate", "--root", r] },
      { cmd: "warm", args: (r) => ["warm", "--root", r] },
    ];

    for (const row of commandRows) {
      const label = row.label || row.cmd;

      // 1. Missing absolute --root (--json)
      const missJson = await sb.c80([...row.args(missingAbs), "--json"]);
      const missErr = assertJsonError(missJson, row.cmd, "not-found", `${label} missing-abs --json`);
      assert.strictEqual(
        missErr.message,
        `root directory not found: ${missingAbs} (resolved: ${path.resolve(missingAbs)}; check path or sandbox mount)`,
        `${label} missing-abs --json: wrong diagnostic message`,
      );
      assert.ok(
        !missErr.message.includes("file not found:") && !missErr.message.includes("no rust project manifest"),
        `${label} missing-abs --json: must not emit misleading target/manifest error: ${missErr.message}`,
      );

      // 2. Missing absolute --root (text)
      const missText = await sb.c80(row.args(missingAbs));
      assert.strictEqual(
        missText.status,
        2,
        `${label} missing-abs text: expected exit 2, got ${missText.status}\nstdout=${missText.stdout}\nstderr=${missText.stderr}`,
      );
      const missCombined = `${missText.stdout}\n${missText.stderr}`;
      assert.ok(
        missCombined.includes(`root directory not found: ${missingAbs}`) &&
          missCombined.includes(path.resolve(missingAbs)) &&
          missCombined.includes("sandbox mount"),
        `${label} missing-abs text: expected root directory not found + resolved path + sandbox hint, got: ${JSON.stringify(missCombined)}`,
      );
      assert.ok(
        !missCombined.includes("file not found:") && !missCombined.includes("no rust project manifest"),
        `${label} missing-abs text: must not emit misleading target/manifest error: ${JSON.stringify(missCombined)}`,
      );

      // 3. Missing relative --root (--json)
      const relJson = await sb.c80([...row.args(missingRel), "--json"]);
      const relErr = assertJsonError(relJson, row.cmd, "not-found", `${label} missing-rel --json`);
      assert.strictEqual(
        relErr.message,
        `root directory not found: ${missingRel} (resolved: ${resolvedMissingRel}; check path or sandbox mount)`,
        `${label} missing-rel --json: wrong diagnostic message`,
      );

      // 4. Existing regular file as --root (--json)
      const fileJson = await sb.c80([...row.args(regularFile), "--json"]);
      const fileErr = assertJsonError(fileJson, row.cmd, "not-found", `${label} regular-file --json`);
      assert.strictEqual(
        fileErr.message,
        `root path is not a directory: ${regularFile} (resolved: ${path.resolve(regularFile)})`,
        `${label} regular-file --json: wrong diagnostic message`,
      );

      // 5. Existing regular file as --root (text)
      const fileText = await sb.c80(row.args(regularFile));
      assert.strictEqual(
        fileText.status,
        2,
        `${label} regular-file text: expected exit 2, got ${fileText.status}\nstdout=${fileText.stdout}\nstderr=${fileText.stderr}`,
      );
      const fileCombined = `${fileText.stdout}\n${fileText.stderr}`;
      assert.ok(
        fileCombined.includes(`root path is not a directory: ${regularFile}`) &&
          fileCombined.includes(path.resolve(regularFile)),
        `${label} regular-file text: expected root path is not a directory + resolved path, got: ${JSON.stringify(fileCombined)}`,
      );
    }

    // Zero daemon spawn verification across all invalid-root calls.
    assertNoDaemonSpawned(sb.runtimeDir, "after all 9 invalid-root command checks");

    const stMissing = await sb.c80(["status", "--root", missingAbs, "--json"]);
    const stMissingRes = assertJsonOk(stMissing, "status", "status on missing root after rejections");
    assert.strictEqual(stMissingRes.running, false);

    await sb.cleanup();
  } finally {
    await sb.cleanup({ bestEffort: true });
  }
});

test("Section 1C (live E2E control): status, stats, and stop still succeed cleanly as stopped on missing --root", async () => {
  const sb = createSandbox("1c-lifecycle-ctrl", {}, { initGit: false });
  try {
    const missingDir = path.join(sb.baseDir, "cleaned-up-workspace");

    const stJson = await sb.c80(["status", "--root", missingDir, "--json"]);
    const stRes = assertJsonOk(stJson, "status", "missing-root status --json");
    assert.strictEqual(stRes.running, false);

    const stText = await sb.c80(["status", "--root", missingDir]);
    assert.strictEqual(stText.status, 0, `missing-root status text failed: ${stText.stderr}`);

    const statsJson = await sb.c80(["stats", "--root", missingDir, "--json"]);
    const statsRes = assertJsonOk(statsJson, "stats", "missing-root stats --json");
    assert.strictEqual(statsRes.running, false);
    assert.strictEqual(statsRes.totalCalls, 0);

    const statsText = await sb.c80(["stats", "--root", missingDir]);
    assert.strictEqual(statsText.status, 0, `missing-root stats text failed: ${statsText.stderr}`);

    const stopJson = await sb.c80(["stop", "--root", missingDir, "--json"]);
    const stopRes = assertJsonOk(stopJson, "stop", "missing-root stop --json");
    assert.strictEqual(stopRes.stopped, true);

    const stopText = await sb.c80(["stop", "--root", missingDir]);
    assert.strictEqual(stopText.status, 0, `missing-root stop text failed: ${stopText.stderr}`);

    assertNoDaemonSpawned(sb.runtimeDir, "after missing-root lifecycle controls");
    await sb.cleanup();
  } finally {
    await sb.cleanup({ bestEffort: true });
  }
});

// ===========================================================================
// SECTION 1D: `--actor <id>` Flag on All Recorded Commands
// ===========================================================================

test("Section 1D (live E2E): --actor <id> overrides C80_AGENT_ID and harness env vars across all 9 recorded commands and errors", async () => {
  const sb = createSandbox("1d-actor-all", TS_FIXTURE, { linkTs: true });
  try {
    const competingEnv = {
      C80_AGENT_ID: "env-actor",
      ANTIGRAVITY_CONVERSATION_ID: "ag-env-actor",
      CLAUDE_CODE_SESSION_ID: "cc-env-actor",
      CLAUDE_SESSION_ID: "cs-env-actor",
      CODEX_THREAD_ID: "cx-env-actor",
      OPENCODE_SESSION_ID: "oc-env-actor",
    };

    const recordedCalls = [
      { cmd: "warm", args: ["warm", "--root", sb.ws, "--lang", "ts", "--actor", "custom-agent-1", "--json"] },
      { cmd: "outline", args: ["outline", "src/service.ts", "--root", sb.ws, "--actor", "custom-agent-1", "--json"] },
      { cmd: "body", args: ["body", "src/service.ts::computeWidget", "--root", sb.ws, "--actor", "custom-agent-1", "--json"] },
      { cmd: "find", args: ["find", "computeWidget", "--root", sb.ws, "--actor", "custom-agent-1", "--json"] },
      { cmd: "shape", args: ["shape", "WidgetSpec", "--lang", "ts", "--root", sb.ws, "--actor", "custom-agent-1", "--json"] },
      { cmd: "callers", args: ["callers", "src/service.ts::computeWidget", "--root", sb.ws, "--actor", "custom-agent-1", "--json"] },
      { cmd: "refs", args: ["refs", "src/types.ts::WidgetSpec::id", "--root", sb.ws, "--actor", "custom-agent-1", "--json"] },
      { cmd: "pack", args: ["pack", "src/service.ts::computeWidget", "--root", sb.ws, "--actor", "custom-agent-1", "--json"] },
      { cmd: "verify", args: ["verify", "src/service.ts", "--root", sb.ws, "--actor", "custom-agent-1", "--json"] },
    ];

    for (const call of recordedCalls) {
      const res = await sb.c80(call.args, { envExtra: competingEnv });
      assertJsonOk(res, call.cmd, `1D ${call.cmd} --actor custom-agent-1`);
    }

    // Verify stats attribution across all 9 commands (and stats itself is unrecorded).
    const statsRes = await sb.c80(["stats", "--root", sb.ws, "--recent", "20", "--json"], {
      envExtra: { C80_AGENT_ID: "stats-viewer" },
    });
    const stats = assertJsonOk(statsRes, "stats", "1D stats after 9 recorded calls");
    assert.strictEqual(stats.totalCalls, 9, `expected 9 recorded calls, got ${JSON.stringify(stats)}`);
    assert.strictEqual(stats.okCalls, 9);
    assert.strictEqual(stats.errorCalls, 0);

    const bucket = stats.byActor && stats.byActor["custom-agent-1"];
    assert.ok(bucket, `missing byActor['custom-agent-1']: ${JSON.stringify(stats.byActor)}`);
    assert.strictEqual(bucket.calls, 9);
    assert.strictEqual(bucket.okCalls, 9);
    for (const call of recordedCalls) {
      assert.strictEqual(
        bucket.byCommand[call.cmd],
        1,
        `expected custom-agent-1 byCommand.${call.cmd} === 1, got ${JSON.stringify(bucket.byCommand)}`,
      );
    }
    for (const forbidden of [
      "env-actor",
      "ag-env-actor",
      "cc-env-actor",
      "cs-env-actor",
      "cx-env-actor",
      "oc-env-actor",
      "stats-viewer",
    ]) {
      assert.strictEqual(
        stats.byActor[forbidden],
        undefined,
        `env/viewer actor ${forbidden} must not appear in byActor when --actor was passed`,
      );
    }
    assert.strictEqual((stats.recent || []).length, 9);
    for (const ev of stats.recent) {
      assert.strictEqual(ev.actor, "custom-agent-1", `recent event actor mismatch: ${JSON.stringify(ev)}`);
    }

    // Verify trimmed --actor normalization + recorded outcomes on error + usage errors.
    const trimmed = await sb.c80(
      ["outline", "src/service.ts", "--root", sb.ws, "--actor", "  spaced-actor  ", "--json"],
      { envExtra: competingEnv },
    );
    assertJsonOk(trimmed, "outline", "1D trimmed --actor");

    const miss = await sb.c80(
      ["find", "NoSuchSymbolInFixture999", "--root", sb.ws, "--actor", "custom-miss-actor", "--json"],
      { envExtra: competingEnv },
    );
    assertJsonError(miss, "find", "not-found", "1D find miss --actor");

    const usage1 = await sb.c80(
      ["body", "src/service.ts::computeWidget", "--actor", "custom-usage-actor", "--context", "99", "--root", sb.ws, "--json"],
      { envExtra: competingEnv },
    );
    assertJsonError(usage1, "body", "usage", "1D body usage error --actor");

    const usage2 = await sb.c80(
      ["callers", "src/service.ts::computeWidget", "--context", "2", "--actor", "custom-usage-actor-2", "--root", sb.ws, "--json"],
      { envExtra: competingEnv },
    );
    assertJsonError(usage2, "callers", "usage", "1D callers post-parse usage error --actor");

    // Control: `c80 stats --actor <id>` still filters properly to a single actor!
    const filteredCustom = await sb.c80(["stats", "--actor", "custom-agent-1", "--root", sb.ws, "--json"]);
    const fcRes = assertJsonOk(filteredCustom, "stats", "1D stats --actor custom-agent-1 filter");
    assert.strictEqual(fcRes.totalCalls, 9);
    assert.deepStrictEqual(Object.keys(fcRes.byActor), ["custom-agent-1"]);

    const filteredTrimmed = await sb.c80(["stats", "--actor", "spaced-actor", "--root", sb.ws, "--json"]);
    const ftRes = assertJsonOk(filteredTrimmed, "stats", "1D stats --actor spaced-actor");
    assert.strictEqual(ftRes.totalCalls, 1);
    assert.strictEqual(ftRes.byActor["spaced-actor"]?.byCommand?.outline, 1);

    const filteredMiss = await sb.c80(["stats", "--actor", "custom-miss-actor", "--root", sb.ws, "--json"]);
    const fmRes = assertJsonOk(filteredMiss, "stats", "1D stats --actor custom-miss-actor");
    assert.strictEqual(fmRes.totalCalls, 1);
    assert.strictEqual(fmRes.errorCalls, 1);
    assert.strictEqual(fmRes.byErrorCode["not-found"], 1);

    const filteredUsage1 = await sb.c80(["stats", "--actor", "custom-usage-actor", "--root", sb.ws, "--json"]);
    const fu1Res = assertJsonOk(filteredUsage1, "stats", "1D stats --actor custom-usage-actor");
    assert.strictEqual(fu1Res.totalCalls, 1);
    assert.strictEqual(fu1Res.errorCalls, 1);
    assert.strictEqual(fu1Res.byErrorCode.usage, 1);
    assert.strictEqual(fu1Res.byActor["custom-usage-actor"]?.byCommand?.body, 1);

    const filteredUsage2 = await sb.c80(["stats", "--actor", "custom-usage-actor-2", "--root", sb.ws, "--json"]);
    const fu2Res = assertJsonOk(filteredUsage2, "stats", "1D stats --actor custom-usage-actor-2");
    assert.strictEqual(fu2Res.totalCalls, 1);
    assert.strictEqual(fu2Res.errorCalls, 1);
    assert.strictEqual(fu2Res.byErrorCode.usage, 1);
    assert.strictEqual(fu2Res.byActor["custom-usage-actor-2"]?.byCommand?.callers, 1);

    // Confirm env-actor STILL never received any of the explicit --actor calls.
    const filteredEnv = await sb.c80(["stats", "--actor", "env-actor", "--root", sb.ws, "--json"]);
    const feRes = assertJsonOk(filteredEnv, "stats", "1D stats --actor env-actor must be empty");
    assert.strictEqual(feRes.totalCalls, 0);
    assert.deepStrictEqual(feRes.byActor, {});

    await sb.cleanup();
  } finally {
    await sb.cleanup({ bestEffort: true });
  }
});

test("Section 1D (live E2E): empty, whitespace-only, or missing --actor value refuses exit 2 usage with '--actor must not be empty'", async () => {
  const sb = createSandbox("1d-actor-usage", TS_FIXTURE, { linkTs: true });
  try {
    const commandPrefixes = [
      { cmd: "find", base: ["find", "computeWidget", "--root", sb.ws] },
      { cmd: "outline", base: ["outline", "src/service.ts", "--root", sb.ws] },
      { cmd: "body", base: ["body", "src/service.ts::computeWidget", "--root", sb.ws] },
      { cmd: "pack", base: ["pack", "src/service.ts::computeWidget", "--root", sb.ws] },
      { cmd: "shape", base: ["shape", "WidgetSpec", "--lang", "ts", "--root", sb.ws] },
      { cmd: "callers", base: ["callers", "src/service.ts::computeWidget", "--root", sb.ws] },
      { cmd: "refs", base: ["refs", "src/types.ts::WidgetSpec::id", "--root", sb.ws] },
      { cmd: "verify", base: ["verify", "src/service.ts", "--root", sb.ws] },
      { cmd: "warm", base: ["warm", "--root", sb.ws] },
    ];

    const badActorCases = [
      { label: "empty string", suffix: ["--actor", "", "--json"] },
      { label: "whitespace only", suffix: ["--actor", "   ", "--json"] },
      { label: "missing trailing value", suffix: ["--json", "--actor"] },
    ];

    for (const c of commandPrefixes) {
      for (const bad of badActorCases) {
        const res = await sb.c80([...c.base, ...bad.suffix]);
        const err = assertJsonError(res, c.cmd, "usage", `1D ${c.cmd} (${bad.label})`);
        assert.ok(
          err.message.includes("--actor must not be empty"),
          `1D ${c.cmd} (${bad.label}): expected '--actor must not be empty', got ${JSON.stringify(err.message)}`,
        );
      }
    }

    // Text mode check as well
    const textEmpty = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--actor", ""]);
    assert.strictEqual(textEmpty.status, 2);
    assert.ok(
      `${textEmpty.stdout}\n${textEmpty.stderr}`.includes("--actor must not be empty"),
      `expected '--actor must not be empty' in text mode, got stdout=${JSON.stringify(textEmpty.stdout)} stderr=${JSON.stringify(textEmpty.stderr)}`,
    );

    // Usage refusals must never spawn a daemon.
    assertNoDaemonSpawned(sb.runtimeDir, "after --actor usage refusals");
    await sb.cleanup();
  } finally {
    await sb.cleanup({ bestEffort: true });
  }
});

test("Section 1D (live E2E control): stats --actor filtering & env/local fallback remain intact when --actor is omitted", async () => {
  const sb = createSandbox("1d-ctrl", TS_FIXTURE, { linkTs: true });
  try {
    // 1. Call with C80_AGENT_ID only -> attributed to C80_AGENT_ID
    const rEnv = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--json"], {
      envExtra: {
        C80_AGENT_ID: "ctrl-env-agent",
        ANTIGRAVITY_CONVERSATION_ID: "ctrl-ag-agent",
      },
    });
    assertJsonOk(rEnv, "outline", "1D control env outline");

    // 2. Call with all actor env vars unset -> attributed to "local"
    const unsetAll = Object.fromEntries(ACTOR_ENV_VARS.map((k) => [k, undefined]));
    const rLocal = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--json"], {
      envExtra: unsetAll,
    });
    assertJsonOk(rLocal, "outline", "1D control local outline");

    // 3. `c80 stats --actor <id>` filters properly
    const stEnv = await sb.c80(["stats", "--actor", "ctrl-env-agent", "--root", sb.ws, "--json"]);
    const stEnvRes = assertJsonOk(stEnv, "stats", "1D control stats --actor ctrl-env-agent");
    assert.strictEqual(stEnvRes.totalCalls, 1);
    assert.deepStrictEqual(Object.keys(stEnvRes.byActor), ["ctrl-env-agent"]);

    const stLocal = await sb.c80(["stats", "--actor", "local", "--root", sb.ws, "--json"]);
    const stLocalRes = assertJsonOk(stLocal, "stats", "1D control stats --actor local");
    assert.strictEqual(stLocalRes.totalCalls, 1);
    assert.deepStrictEqual(Object.keys(stLocalRes.byActor), ["local"]);

    const stNone = await sb.c80(["stats", "--actor", "nobody-matches", "--root", sb.ws, "--json"]);
    const stNoneRes = assertJsonOk(stNone, "stats", "1D control stats --actor nobody-matches");
    assert.strictEqual(stNoneRes.totalCalls, 0);
    assert.deepStrictEqual(stNoneRes.byActor, {});

    // 4. `c80 stats --actor ""` refuses exit 2 usage
    const stEmpty = await sb.c80(["stats", "--actor", "", "--root", sb.ws, "--json"]);
    assertJsonError(stEmpty, "stats", "usage", "1D control stats --actor empty");

    await sb.cleanup();
  } finally {
    await sb.cleanup({ bestEffort: true });
  }
});
