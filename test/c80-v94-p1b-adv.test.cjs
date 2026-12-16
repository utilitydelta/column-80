"use strict";

// Phase 1 Loop 2 Adversarial Review Test Suite for Session 4H (`c80` v0.7.2).
// Contains empirical reproducers for newly discovered defects (`P1b-F1`, `P1b-F2`)
// plus targeted Loop 2 verification controls.
//
// Run: SKIP_LIVE=1 node --test test/c80-v94-p1b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const C80D_BIN = path.join(REPO_ROOT, "dist", "c80d.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;
const IS_LINUX = process.platform === "linux";

const CURRENT_CLI_VERSION = (() => {
  const res = spawnSync(process.execPath, [C80_BIN, "--version"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.strictEqual(res.status, 0, `c80 --version failed: ${res.stderr}`);
  return (res.stdout || "").trim().replace(/^c80\s+/i, "");
})();

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p1b-adv-mod-"));
const bundleOutfile = path.join(bundleDir, "p1b-adv-bundle.cjs");
fs.symlinkSync(C80D_BIN, path.join(bundleDir, "c80d.cjs"));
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
const mod = require(bundleOutfile);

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

function isPidRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (!isPidRunning(pid)) return;
    const start = Date.now();
    while (Date.now() - start < 25) {
      // short wait
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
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
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
}

function buildCliEnv(runtimeDir) {
  return {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
    C80_AGENT_ID: "v94-p1-l2-adv",
  };
}

function runC80Sync(args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 15000 } = {}) {
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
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
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "", json };
}

function createSandbox(prefix) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p1b-${prefix}-`));
  const ws = path.join(baseDir, "ws");
  const runtimeDir = path.join(baseDir, "rt");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "CommonJS", noEmit: true }, include: ["src/**/*.ts"] }),
  );
  fs.writeFileSync(path.join(ws, "src", "service.ts"), "export function pingValue(): number { return 42; }\n");
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");

  const realWs = canon(ws);
  const mockPids = new Set();
  let cleaned = false;

  const sb = {
    baseDir,
    ws: realWs,
    runtimeDir,
    mockPids,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      for (const pid of mockPids) {
        killPidBestEffort(pid);
        trackedPids.delete(pid);
      }
      mockPids.clear();
      try {
        runC80Sync(["stop", "--root", realWs, "--json"], {
          cwd: REPO_ROOT,
          env: buildCliEnv(runtimeDir),
          timeoutMs: 10000,
        });
      } catch {
        // best effort
      }
      // Reap any c80d or child processes targeting this sandbox workspace or runtime dir.
      for (const e of listPsEntries()) {
        if (e.pid !== process.pid && (e.command.includes(realWs) || e.command.includes(runtimeDir))) {
          killPidBestEffort(e.pid);
        }
      }
      try {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
      activeSandboxes.delete(sb);
    },
  };
  activeSandboxes.add(sb);
  return sb;
}

function spawnMockDaemon({ socketPath, logPath, version = "0.7.0", mode = "old-version", rpcError, stopDelayMs = 0 }) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  try {
    fs.rmSync(socketPath, { force: true });
  } catch {
    // ignore
  }
  const script = [
    'const fs = require("fs");',
    'const net = require("net");',
    `const socketPath = ${JSON.stringify(socketPath)};`,
    `const logPath = ${JSON.stringify(logPath || "")};`,
    `const version = ${JSON.stringify(version)};`,
    `const mode = ${JSON.stringify(mode)};`,
    `const rpcError = ${JSON.stringify(rpcError || null)};`,
    `const stopDelayMs = ${JSON.stringify(stopDelayMs)};`,
    "let shuttingDown = false;",
    "const log = (m) => { if (logPath) fs.appendFileSync(logPath, m + '\\n'); };",
    "const server = net.createServer((sock) => {",
    '  let buf = "";',
    '  sock.setEncoding("utf8");',
    '  sock.on("data", (chunk) => {',
    "    buf += chunk;",
    "    for (;;) {",
    '      const nl = buf.indexOf("\\n");',
    "      if (nl < 0) break;",
    "      const line = buf.slice(0, nl).trim();",
    "      buf = buf.slice(nl + 1);",
    "      if (!line) continue;",
    "      let req;",
    "      try { req = JSON.parse(line); } catch { continue; }",
    '      log(String(req.method || ""));',
    '      if (req.method === "ping") {',
    '        sock.write(JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: process.pid, version } }) + "\\n");',
    "        continue;",
    "      }",
    '      if (req.method === "stop") {',
    "        if (shuttingDown) continue;",
    "        shuttingDown = true;",
    "        const finishStop = () => {",
    '          try { sock.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n"); } catch {}',
    "          try { server.close(); } catch {}",
    "          try { fs.rmSync(socketPath, { force: true }); } catch {}",
    "          setTimeout(() => process.exit(0), 15);",
    "        };",
    "        if (stopDelayMs > 0) setTimeout(finishStop, stopDelayMs); else finishStop();",
    "        continue;",
    "      }",
    '      if (mode === "rpc-error" && rpcError) {',
    '        sock.write(JSON.stringify({ id: req.id, ok: false, error: rpcError }) + "\\n");',
    "        continue;",
    "      }",
    "    }",
    "  });",
    "});",
    "server.listen(socketPath, () => {",
    '  process.stdout.write("READY:" + process.pid + "\\n");',
    "});",
    'process.on("SIGTERM", () => {',
    "  try { server.close(); } catch {}",
    "  try { fs.rmSync(socketPath, { force: true }); } catch {}",
    "  process.exit(0);",
    "});",
  ].join("\n");

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) trackedPids.add(child.pid);
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killPidBestEffort(child.pid);
      reject(new Error(`mock daemon timed out starting: stdout=${out} stderr=${err}`));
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
        reject(new Error(`mock daemon exited early (${code}/${signal}): ${err}`));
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

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await sb.cleanup();
  }
  for (const pid of [...trackedPids]) {
    killPidBestEffort(pid);
  }
  trackedPids.clear();
  for (const d of [...tempDirsToClean]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

// ===========================================================================
// EMPIRICAL DEFECT REPRODUCERS (P1b-F1 .. P1b-F2)
// ===========================================================================

test("P1b-F1a (live E2E): acquireRestartLock must evict stale pre-v0.7.2 pid-only .restart lock colliding with process.pid instead of deadlocking", async () => {
  const sb = createSandbox("p1b-f1a");
  const prevRt = process.env.C80_RUNTIME_DIR;
  try {
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    const socketPath = mod.paths.socketPathFor(sb.ws);
    const lockPath = mod.paths.lockPathFor(sb.ws);
    const restartLockPath = `${lockPath}.restart`;
    const logPath = path.join(sb.baseDir, "old.log");

    const mock = await spawnMockDaemon({
      socketPath,
      logPath,
      version: "0.7.0",
      mode: "old-version",
    });
    sb.mockPids.add(mock.pid);

    // Simulate a crashed pre-v0.7.2 `c80` (wrote ONLY `pid`, no `ns` or `owner`)
    // whose PID collided with our current `process.pid` (e.g. PID 4/5 across ephemeral
    // sandbox PID namespaces or OS PID reuse). Even an hour-old stale lock deadlocks
    // because acquireRestartLock treats `process.pid` as a live owner and skips mtime!
    fs.mkdirSync(restartLockPath, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(restartLockPath, "pid"), String(process.pid), "utf8");
    const hourAgo = new Date(Date.now() - 3600_000);
    fs.utimesSync(restartLockPath, hourAgo, hourAgo);

    const started = Date.now();
    await mod.daemonClient.ensureDaemon(sb.ws, 4_000);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 4_000, `expected immediate stale own-PID .restart eviction, took ${elapsed}ms`);

    const st = runC80Sync(["status", "--root", sb.ws, "--json"], { env: buildCliEnv(sb.runtimeDir) });
    assert.strictEqual(st.status, 0);
    assert.strictEqual(st.json.result.running, true);
    assert.strictEqual(st.json.result.version, CURRENT_CLI_VERSION);
  } finally {
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await sb.cleanup();
  }
});

test(
  "P1b-F1b (live E2E, Linux): acquireRestartLock must evict stale same-namespace recycled-PID .restart lock with dead owner token instead of deadlocking",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("p1b-f1b");
    const prevRt = process.env.C80_RUNTIME_DIR;
    try {
      process.env.C80_RUNTIME_DIR = sb.runtimeDir;
      const socketPath = mod.paths.socketPathFor(sb.ws);
      const lockPath = mod.paths.lockPathFor(sb.ws);
      const restartLockPath = `${lockPath}.restart`;
      const logPath = path.join(sb.baseDir, "old-recycled.log");

      const mock = await spawnMockDaemon({
        socketPath,
        logPath,
        version: "0.7.0",
        mode: "old-version",
      });
      sb.mockPids.add(mock.pid);

      const myNs = mod.daemonClient.currentPidNamespace();
      assert.ok(myNs, "expected Linux PID namespace");

      // Simulate a crashed v0.7.2 process in the same namespace whose PID was recycled
      // to our own `process.pid` (different, inactive `owner` token).
      fs.mkdirSync(restartLockPath, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(restartLockPath, "owner"), "dead-previous-owner-token", "utf8");
      fs.writeFileSync(path.join(restartLockPath, "ns"), myNs, "utf8");
      fs.writeFileSync(path.join(restartLockPath, "pid"), String(process.pid), "utf8");

      const started = Date.now();
      await mod.daemonClient.ensureDaemon(sb.ws, 4_000);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 4_000, `expected immediate stale recycled-PID .restart eviction, took ${elapsed}ms`);

      const st = runC80Sync(["status", "--root", sb.ws, "--json"], { env: buildCliEnv(sb.runtimeDir) });
      assert.strictEqual(st.status, 0);
      assert.strictEqual(st.json.result.running, true);
      assert.strictEqual(st.json.result.version, CURRENT_CLI_VERSION);
    } finally {
      if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
      else process.env.C80_RUNTIME_DIR = prevRt;
      await sb.cleanup();
    }
  },
);

test(
  "P1b-F2 (live E2E, Linux): c80d acquireLock must NOT stall SOCKET_WAIT_MS (10s) when a stale lock is swapped mid-eviction for a pid-less foreign-namespace lock",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("p1b-f2");
    const prevRt = process.env.C80_RUNTIME_DIR;
    try {
      process.env.C80_RUNTIME_DIR = sb.runtimeDir;
      const lockPath = mod.paths.lockPathFor(sb.ws);

      // Plant stale foreign-namespace lock #1 (with owner + ns + pid) so c80d enters
      // its 1,500ms cross-namespace socket grace before renaming lockPath -> tomb.
      fs.mkdirSync(lockPath, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(lockPath, "owner"), "foreign-stale-1", "utf8");
      fs.writeFileSync(path.join(lockPath, "ns"), "pid:[8888888888]", "utf8");
      fs.writeFileSync(path.join(lockPath, "pid"), "4", "utf8");

      // At +300ms (during c80d's cross-ns grace), simulate a second sandbox process
      // replacing lockPath and crashing mid `ns -> pid` write (pid-less foreign-ns lock).
      // Because `c80d.ts` `movedLiveStarter` omits `!movedDifferentNs` on the
      // `movedPid === undefined` branch and waits `SOCKET_WAIT_MS` (10_000ms), c80d
      // stalls ~13s instead of staying within bounded cross-ns grace (<6.5s).
      const swapTimer = setTimeout(() => {
        try {
          fs.rmSync(lockPath, { recursive: true, force: true });
          fs.mkdirSync(lockPath, { recursive: true, mode: 0o700 });
          fs.writeFileSync(path.join(lockPath, "owner"), "foreign-stale-2", "utf8");
          fs.writeFileSync(path.join(lockPath, "ns"), "pid:[9999999999]", "utf8");
        } catch {
          // ignore
        }
      }, 300);

      const started = Date.now();
      try {
        await mod.daemonClient.ensureDaemon(sb.ws, 6_500);
      } finally {
        clearTimeout(swapTimer);
      }
      const elapsed = Date.now() - started;
      assert.ok(
        elapsed < 6_500,
        `expected c80d to recover within bounded cross-ns grace (<6.5s) instead of stalling 10s SOCKET_WAIT_MS; took ${elapsed}ms`,
      );

      const st = runC80Sync(["status", "--root", sb.ws, "--json"], { env: buildCliEnv(sb.runtimeDir) });
      assert.strictEqual(st.status, 0);
      assert.strictEqual(st.json.result.running, true);
      assert.strictEqual(st.json.result.version, CURRENT_CLI_VERSION);
    } finally {
      if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
      else process.env.C80_RUNTIME_DIR = prevRt;
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// LOOP 2 CONTROLS (VERIFYING LOOP 2 FIXES & GUARDING AGAINST REGRESSIONS)
// ===========================================================================

test("Control P1b-1 (live E2E): concurrent in-process ensureDaemon calls serialize cleanly during version upgrade", async () => {
  const sb = createSandbox("ctrl-conc");
  const prevRt = process.env.C80_RUNTIME_DIR;
  try {
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    const socketPath = mod.paths.socketPathFor(sb.ws);
    const logPath = path.join(sb.baseDir, "conc-old.log");

    const mock = await spawnMockDaemon({
      socketPath,
      logPath,
      version: "0.7.0",
      mode: "old-version",
      stopDelayMs: 300,
    });
    sb.mockPids.add(mock.pid);

    await Promise.all([
      mod.daemonClient.ensureDaemon(sb.ws, 10_000),
      mod.daemonClient.ensureDaemon(sb.ws, 10_000),
    ]);

    const st = runC80Sync(["status", "--root", sb.ws, "--json"], { env: buildCliEnv(sb.runtimeDir) });
    assert.strictEqual(st.status, 0);
    assert.strictEqual(st.json.result.running, true);
    assert.strictEqual(st.json.result.version, CURRENT_CLI_VERSION);
  } finally {
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await sb.cleanup();
  }
});

test("Control P1b-2 (unit + live E2E): DAEMON_RPC_ERROR blocks retry even with empty code + disconnect-like message, and null-proto / code-only / whitespace-root edge cases hold", async () => {
  // 1. Null-prototype and code-only non-Error transient objects in requestWithRetry.
  const nullProtoMsg = Object.assign(Object.create(null), {
    code: "ECONNRESET",
    message: "null-proto socket reset",
  });
  await assert.rejects(
    () =>
      mod.daemonClient.requestWithRetry("/tmp/r", "body", {}, 5000, {
        ensure: async () => {},
        request: async () => {
          throw nullProtoMsg;
        },
      }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("null-proto socket reset"));
      assert.ok(err.message.includes("c80 warm --root <dir>"));
      assert.strictEqual(err.code, "ECONNRESET");
      return true;
    },
  );

  const nullProtoCodeOnly = Object.assign(Object.create(null), { code: "EPIPE" });
  await assert.rejects(
    () =>
      mod.daemonClient.requestWithRetry("/tmp/r", "body", {}, 5000, {
        ensure: async () => {},
        request: async () => {
          throw nullProtoCodeOnly;
        },
      }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.startsWith("EPIPE "));
      assert.ok(!err.message.includes("[object Object]"));
      return true;
    },
  );

  // 2. isTransientDaemonDisconnectError on null/undefined/primitives.
  for (const v of [null, undefined, "", "ECONNRESET", 0, false, Symbol("x")]) {
    assert.strictEqual(mod.daemonClient.isTransientDaemonDisconnectError(v), false);
  }

  // 3. validateExplicitRoot on whitespace-only string.
  const wsCheck = mod.paths.validateExplicitRoot("   \t  ");
  assert.strictEqual(wsCheck.ok, false);
  assert.strictEqual(wsCheck.code, "not-found");

  // 4. Live daemon JSON-RPC error frame with empty `code` AND message mimicking a socket disconnect
  //    must STILL be rejected by the DAEMON_RPC_ERROR symbol brand (0 retries, no warm hint).
  const sb = createSandbox("ctrl-rpc-brand");
  const prevRt = process.env.C80_RUNTIME_DIR;
  try {
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    const socketPath = mod.paths.socketPathFor(sb.ws);
    const logPath = path.join(sb.baseDir, "rpc-brand.log");
    const mock = await spawnMockDaemon({
      socketPath,
      logPath,
      version: CURRENT_CLI_VERSION,
      mode: "rpc-error",
      rpcError: { code: "", message: "outline connection closed before reply" },
    });
    sb.mockPids.add(mock.pid);

    let caught;
    try {
      await mod.daemonClient.requestWithRetry(sb.ws, "outline", { file: "src/service.ts" }, 5000);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof Error);
    assert.strictEqual(readLoggedMethods(logPath).filter((m) => m === "outline").length, 1);
    assert.ok(!caught.message.includes("c80 warm --root"));
  } finally {
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await sb.cleanup();
  }
});
