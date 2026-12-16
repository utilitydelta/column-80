"use strict";

// Phase 1 Loop 1 Adversarial Review Test Suite for Session 4H (`c80` v0.7.2).
// Contains empirical reproducers for discovered defects (P1-F1..P1-F6) plus
// adversarial boundary controls across Sections 1A, 1B, 1C, 1D, and hygiene.
//
// Run: SKIP_LIVE=1 node --test test/c80-v94-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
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

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

const CURRENT_CLI_VERSION = (() => {
  const res = spawnSync(process.execPath, [C80_BIN, "--version"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.strictEqual(res.status, 0, `c80 --version failed: ${res.stderr}`);
  return (res.stdout || "").trim().replace(/^c80\s+/i, "");
})();

// Bundle internal TS modules into an isolated temp dir with c80d.cjs linked
// alongside so `ensureDaemon` can spawn the real bundled daemon.
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p1-adv-mod-"));
const bundleOutfile = path.join(bundleDir, "adv-bundle.cjs");
fs.symlinkSync(C80D_BIN, path.join(bundleDir, "c80d.cjs"));
esbuild.buildSync({
  stdin: {
    contents: [
      'export * as daemonClient from "./src/cli/daemonClient";',
      'export * as paths from "./src/cli/paths";',
      'export * as statsCore from "./src/cli/statsCore";',
      'export { runFind } from "./src/cli/commands/find";',
      'export { runOutline } from "./src/cli/commands/outline";',
      'export { runBody } from "./src/cli/commands/body";',
      'export { runPack } from "./src/cli/commands/pack";',
      'export { runShape } from "./src/cli/commands/shape";',
      'export { runCallers } from "./src/cli/commands/callers";',
      'export { runRefs } from "./src/cli/commands/refs";',
      'export { runVerify } from "./src/cli/commands/verify";',
      'export { runWarm, runStatus, runStop } from "./src/cli/commands/daemon";',
      'export { runStats } from "./src/cli/commands/stats";',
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

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (res.status !== 0) {
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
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
  env.C80_AGENT_ID = "v94-p1-l1-adv";
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  return env;
}

function runC80Async(args, opts = {}) {
  const { cwd = REPO_ROOT, env = process.env, timeoutMs = 45000 } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      let json = null;
      const trimmed = stdout.trim();
      if (trimmed.startsWith("{")) {
        try {
          json = JSON.parse(trimmed);
        } catch {
          json = null;
        }
      }
      resolve({ status: code, signal, stdout, stderr, json, timedOut });
    });
  });
}

function runC80Sync(args, opts = {}) {
  const { cwd = REPO_ROOT, env = process.env, timeoutMs = 15000 } = opts;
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

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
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

function isPidRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function listRuntimeEntries(runtimeDir) {
  if (!fs.existsSync(runtimeDir)) return [];
  return fs.readdirSync(runtimeDir);
}

function assertNoDaemonSpawned(runtimeDir, label) {
  const entries = listRuntimeEntries(runtimeDir);
  const bad = entries.filter((name) => name.endsWith(".sock") || name.endsWith(".lock"));
  assert.deepStrictEqual(bad, [], `${label}: expected no daemon socket/lock in ${runtimeDir}, found ${JSON.stringify(entries)}`);
}

function createSandbox(prefix, files = {}, opts = {}) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94adv-${prefix}-`));
  const ws = path.join(baseDir, "ws");
  const runtimeDir = path.join(baseDir, "rt");
  fs.mkdirSync(ws, { recursive: true });
  writeFiles(ws, files);
  if (opts.git !== false) {
    initGitRepo(ws);
  }
  if (opts.linkTs) {
    linkTypeScript(ws);
  }
  const realWs = canon(ws);
  const mockPids = new Set();
  const extraRoots = new Set();
  let cleaned = false;

  const sb = {
    baseDir,
    ws: realWs,
    runtimeDir,
    mockPids,
    extraRoots,
    env(extra = {}) {
      return buildCliEnv(runtimeDir, extra);
    },
    c80(args, callOpts = {}) {
      const env = buildCliEnv(runtimeDir, callOpts.envExtra || {});
      return runC80Async(args, {
        cwd: callOpts.cwd || realWs,
        env,
        timeoutMs: callOpts.timeoutMs || 45000,
      });
    },
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      for (const pid of mockPids) {
        killPidBestEffort(pid);
        trackedPids.delete(pid);
      }
      mockPids.clear();
      const rootsToStop = [realWs, ...extraRoots];
      for (const root of rootsToStop) {
        try {
          const st = runC80Sync(["status", "--root", root, "--json"], {
            cwd: REPO_ROOT,
            env: buildCliEnv(runtimeDir),
            timeoutMs: 8000,
          });
          const daemonPid = st.json && st.json.ok && st.json.result && st.json.result.running ? st.json.result.pid : undefined;
          runC80Sync(["stop", "--root", root, "--json"], {
            cwd: REPO_ROOT,
            env: buildCliEnv(runtimeDir),
            timeoutMs: 12000,
          });
          if (daemonPid && isPidRunning(daemonPid)) {
            killPidBestEffort(daemonPid);
          }
        } catch {
          // best effort
        }
      }
      // Kill any lock pids still lingering in runtimeDir.
      if (fs.existsSync(runtimeDir)) {
        for (const name of fs.readdirSync(runtimeDir)) {
          if (name.endsWith(".lock")) {
            try {
              const p = Number(fs.readFileSync(path.join(runtimeDir, name, "pid"), "utf8").trim());
              if (Number.isInteger(p) && p > 1 && p !== process.pid && isPidRunning(p)) {
                killPidBestEffort(p);
              }
            } catch {
              // ignore
            }
          }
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

/** Spawn a customizable mock daemon over a Unix socket.
 *  Modes:
 *   - "sever-once": answers ping, severs first non-ping RPC and exits (removing socket).
 *   - "sever-always": answers ping, severs EVERY non-ping RPC without exiting.
 *   - "rpc-error": answers ping, replies `{ ok: false, error: opts.rpcError }` to non-ping RPCs.
 *   - "old-version": answers ping with `opts.version`, handles stop (optional `stopDelayMs`).
 */
function spawnMockDaemon(opts) {
  const {
    socketPath,
    logPath,
    version = CURRENT_CLI_VERSION,
    mode = "sever-once",
    rpcError = { code: "EPIPE", message: "LSP child stdin write EPIPE" },
    stopDelayMs = 0,
  } = opts;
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
    `const logPath = ${JSON.stringify(logPath)};`,
    `const version = ${JSON.stringify(version)};`,
    `const mode = ${JSON.stringify(mode)};`,
    `const rpcError = ${JSON.stringify(rpcError)};`,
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
    "          setTimeout(() => process.exit(0), 20);",
    "        };",
    "        if (stopDelayMs > 0) setTimeout(finishStop, stopDelayMs); else finishStop();",
    "        continue;",
    "      }",
    '      if (mode === "rpc-error") {',
    '        sock.write(JSON.stringify({ id: req.id, ok: false, error: rpcError }) + "\\n");',
    "        continue;",
    "      }",
    '      if (mode === "sever-always") {',
    "        sock.destroy();",
    "        continue;",
    "      }",
    '      if (mode === "sever-once") {',
    "        sock.destroy();",
    "        try { server.close(); } catch {}",
    "        try { fs.rmSync(socketPath, { force: true }); } catch {}",
    "        setTimeout(() => process.exit(0), 10);",
    "        return;",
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
    "export interface ExtraSpec {",
    "  tag: string;",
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
// EMPIRICAL DEFECT REPRODUCERS (P1-F1 .. P1-F6)
// ===========================================================================

test("P1-F1a (unit): isTransientDaemonDisconnectError must reject daemon RPC error code 'bad-request'", () => {
  const err = Object.assign(new Error("invalid JSON param mentioning ECONNRESET"), { code: "bad-request" });
  assert.strictEqual(
    mod.daemonClient.isTransientDaemonDisconnectError(err),
    false,
    "RPC error code 'bad-request' (emitted by c80d.ts:3616,3623,3636) must NOT be classified as a transient socket disconnect",
  );
});

test("P1-F1b (live E2E): live daemon JSON-RPC error reply (e.g. child LSP EPIPE) must NOT trigger a retry or sandbox teardown hint", async () => {
  const sb = createSandbox("p1-f1b", TS_FIXTURE, { linkTs: true });
  const prevRt = process.env.C80_RUNTIME_DIR;
  try {
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    const socketPath = mod.paths.socketPathFor(sb.ws);
    const logPath = path.join(sb.baseDir, "rpc-err.log");
    const mock = await spawnMockDaemon({
      socketPath,
      logPath,
      version: CURRENT_CLI_VERSION,
      mode: "rpc-error",
      rpcError: { code: "EPIPE", message: "LSP child stdin write EPIPE" },
    });
    sb.mockPids.add(mock.pid);

    let caught;
    try {
      await mod.daemonClient.requestWithRetry(sb.ws, "outline", { file: "src/service.ts" }, 5000);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof Error, "expected RPC error rejection");
    const methods = readLoggedMethods(logPath);
    const outlineCalls = methods.filter((m) => m === "outline").length;
    assert.strictEqual(
      outlineCalls,
      1,
      `daemon sent a valid JSON-RPC error frame (never disconnected); expected 0 retries (1 outline call), saw ${outlineCalls} (${JSON.stringify(methods)})`,
    );
    assert.ok(
      !caught.message.includes("c80 warm --root"),
      `live daemon RPC error must NOT get the sandbox teardown hint appended; got: ${caught.message}`,
    );
  } finally {
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await sb.cleanup();
  }
});

test("P1-F2 (unit): isTransientDaemonDisconnectError must reject non-socket ENOENT on files/dirs containing '.sock' (e.g. client.sock.ts, dir.sock/lib.rs)", () => {
  const nonSocketCases = [
    Object.assign(new Error("ENOENT: no such file or directory, open '/repo/src/client.sock.ts'"), {
      code: "ENOENT",
      syscall: "open",
    }),
    Object.assign(new Error("ENOENT: no such file or directory, stat '/repo/test.sock/service.rs'"), {
      code: "ENOENT",
      syscall: "stat",
    }),
  ];
  for (const err of nonSocketCases) {
    assert.strictEqual(
      mod.daemonClient.isTransientDaemonDisconnectError(err),
      false,
      `non-socket file ENOENT must return false, got true for: ${err.message}`,
    );
  }
});

test("P1-F3 (unit + programmatic): validateExplicitRoot('') and run*(root: '') must reject empty root instead of resolving to cwd", async () => {
  const sb = createSandbox("p1-f3", TS_FIXTURE, { linkTs: true });
  const prevRt = process.env.C80_RUNTIME_DIR;
  try {
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;

    const check = mod.paths.validateExplicitRoot("", sb.ws);
    assert.strictEqual(
      check.ok,
      false,
      `validateExplicitRoot('', ${sb.ws}) must return ok:false, got ${JSON.stringify(check)}`,
    );
    assert.strictEqual(check.code, "not-found");

    const verifyOutcome = await mod.runVerify({
      file: "does-not-exist.ts",
      workspaceRoot: sb.ws,
      root: "",
      remediate: false,
      json: true,
    });
    assert.strictEqual(verifyOutcome.exitCode, 2);
    assert.strictEqual(verifyOutcome.envelope.error.code, "not-found");
    assert.match(
      verifyOutcome.envelope.error.message,
      /root directory not found/i,
      `runVerify({ root: '' }) should fail with root-not-found upfront, got: ${verifyOutcome.envelope.error.message}`,
    );
    assertNoDaemonSpawned(sb.runtimeDir, "after programmatic empty root");
  } finally {
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await sb.cleanup();
  }
});

test("P1-F4 (live E2E): emitUsageError must NOT treat positional '--actor' after '--' as an --actor flag or clobber earlier --actor / C80_AGENT_ID", async () => {
  const sb = createSandbox("p1-f4", TS_FIXTURE, { linkTs: true });
  try {
    const warm = await sb.c80(["warm", "--root", sb.ws, "--lang", "ts", "--actor", "setup-actor", "--json"]);
    assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout} ${warm.stderr}`);

    // Case 1: `--actor` appears ONLY after `--` while C80_AGENT_ID is set.
    const r1 = await sb.c80(
      ["body", "src/service.ts::computeWidget", "--root", sb.ws, "--", "--actor", "spoofed-after-dd", "--json"],
      { envExtra: { C80_AGENT_ID: "real-env-actor" } },
    );
    assert.strictEqual(r1.status, 2);
    assert.strictEqual(r1.json.error.code, "usage");

    // Case 2: legitimate `--actor real-flag-actor` BEFORE `--`, followed by `-- --actor clobber-after-dd`.
    const r2 = await sb.c80(
      [
        "body",
        "src/service.ts::computeWidget",
        "--actor",
        "real-flag-actor",
        "--root",
        sb.ws,
        "--",
        "--actor",
        "clobber-after-dd",
        "--json",
      ],
      { envExtra: { C80_AGENT_ID: "unused-env" } },
    );
    assert.strictEqual(r2.status, 2);
    assert.strictEqual(r2.json.error.code, "usage");

    const stats = await sb.c80(["stats", "--root", sb.ws, "--json"]);
    assert.strictEqual(stats.status, 0);
    const byActor = stats.json.result.byActor;

    assert.strictEqual(
      byActor["spoofed-after-dd"],
      undefined,
      `positional '--actor spoofed-after-dd' after '--' must NOT be recorded as an actor; byActor=${JSON.stringify(byActor)}`,
    );
    assert.strictEqual(
      byActor["clobber-after-dd"],
      undefined,
      `positional '--actor clobber-after-dd' after '--' must NOT clobber earlier '--actor real-flag-actor'; byActor=${JSON.stringify(byActor)}`,
    );
    assert.strictEqual(
      byActor["real-env-actor"]?.calls,
      1,
      `expected 1 usage error attributed to C80_AGENT_ID 'real-env-actor'; byActor=${JSON.stringify(byActor)}`,
    );
    assert.strictEqual(
      byActor["real-flag-actor"]?.calls,
      1,
      `expected 1 usage error attributed to '--actor real-flag-actor'; byActor=${JSON.stringify(byActor)}`,
    );
  } finally {
    await sb.cleanup();
  }
});

test(
  "P1-F5a (live E2E, Linux): acquireRestartLock must evict a pid-less foreign-namespace .restart lock within bounded cross-ns grace instead of stalling 10s",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("p1-f5a", TS_FIXTURE, { linkTs: true });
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

      // Simulate a foreign-namespace process that crashed right after writing `ns`
      // and before writing `pid` (fresh mtime).
      fs.mkdirSync(restartLockPath, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(restartLockPath, "ns"), "pid:[9999999999]", "utf8");

      const started = Date.now();
      await mod.daemonClient.ensureDaemon(sb.ws, 4_000);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 4_000, `expected foreign pid-less .restart eviction in <4s, took ${elapsed}ms`);

      const st = await sb.c80(["status", "--root", sb.ws, "--json"]);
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
  "P1-F5b (live E2E, Linux): releaseRestartLock must NOT delete a foreign-namespace .restart lock that already wrote 'ns' before 'pid'",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("p1-f5b", TS_FIXTURE, { linkTs: true });
    const prevRt = process.env.C80_RUNTIME_DIR;
    try {
      process.env.C80_RUNTIME_DIR = sb.runtimeDir;
      const socketPath = mod.paths.socketPathFor(sb.ws);
      const lockPath = mod.paths.lockPathFor(sb.ws);
      const restartLockPath = `${lockPath}.restart`;
      const logPath = path.join(sb.baseDir, "slow-old.log");

      const mock = await spawnMockDaemon({
        socketPath,
        logPath,
        version: "0.7.0",
        mode: "old-version",
        stopDelayMs: 400,
      });
      sb.mockPids.add(mock.pid);

      const ensurePromise = mod.daemonClient.ensureDaemon(sb.ws, 12_000);

      // Wait until ensureDaemon has created `.restart`, then simulate a foreign-ns
      // process taking `.restart` and having written `ns` (mid `ns -> pid` window).
      const waitDeadline = Date.now() + 3000;
      while (!fs.existsSync(restartLockPath) && Date.now() < waitDeadline) {
        await sleep(10);
      }
      assert.ok(fs.existsSync(restartLockPath), "expected ensureDaemon to create .restart lock");
      fs.rmSync(restartLockPath, { recursive: true, force: true });
      fs.mkdirSync(restartLockPath, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(restartLockPath, "ns"), "pid:[9999999999]", "utf8");

      await ensurePromise;

      assert.ok(
        fs.existsSync(restartLockPath),
        "releaseRestartLock deleted a foreign-namespace .restart lock whose 'ns' file already belonged to pid:[9999999999]!",
      );
    } finally {
      if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
      else process.env.C80_RUNTIME_DIR = prevRt;
      await sb.cleanup();
    }
  },
);

test("P1-F6 (unit): requestWithRetry must preserve .message from plain non-Error transient disconnect objects instead of '[object Object]'", async () => {
  const err1 = { code: "ECONNRESET", message: "socket reset first" };
  const err2 = { code: "ECONNRESET", message: "socket reset by peer" };
  let attempt = 0;
  await assert.rejects(
    () =>
      mod.daemonClient.requestWithRetry("/tmp/repo-plain-obj", "body", {}, 5000, {
        ensure: async () => {},
        request: async () => {
          attempt += 1;
          throw attempt === 1 ? err1 : err2;
        },
      }),
    (thrown) => {
      assert.ok(thrown instanceof Error);
      assert.ok(
        thrown.message.includes("socket reset by peer"),
        `expected preserved message 'socket reset by peer', got: ${thrown.message}`,
      );
      assert.ok(
        !thrown.message.includes("[object Object]"),
        `must not stringify plain error object to '[object Object]': ${thrown.message}`,
      );
      return true;
    },
  );
});

// ===========================================================================
// ADVERSARIAL CONTROLS (VERIFYING WHAT ALREADY HOLDS CLEANLY)
// ===========================================================================

test("Control 1A (unit + live E2E): isLockOwnerAlive edge inputs, colliding-PID releaseRestartLock protection, and stale cross-ns lock + dead socket recovery", async () => {
  const alwaysAlive = () => true;
  for (const badPid of [undefined, NaN, Infinity, -1, 0, 1, 1.5]) {
    assert.strictEqual(
      mod.daemonClient.isLockOwnerAlive(badPid, "pid:[10]", "pid:[10]", alwaysAlive),
      false,
      `expected false for invalid pid ${String(badPid)}`,
    );
  }
  assert.strictEqual(mod.daemonClient.isLockOwnerAlive(42, "pid:[10]", "pid:[20]", alwaysAlive), false);
  assert.strictEqual(mod.daemonClient.isLockOwnerAlive(42, undefined, "pid:[20]", alwaysAlive), true);
  assert.strictEqual(mod.daemonClient.isLockOwnerAlive(42, "pid:[10]", undefined, alwaysAlive), true);
  assert.strictEqual(mod.daemonClient.isLockOwnerAlive(42, "pid:[10]", "pid:[10]", () => false), false);

  if (!IS_LINUX) return;

  // Control: releaseRestartLock DOES preserve foreign `.restart` when BOTH `pid === process.pid` AND foreign `ns` exist.
  const sb = createSandbox("ctrl-1a", TS_FIXTURE, { linkTs: true });
  const prevRt = process.env.C80_RUNTIME_DIR;
  try {
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    const socketPath = mod.paths.socketPathFor(sb.ws);
    const lockPath = mod.paths.lockPathFor(sb.ws);
    const restartLockPath = `${lockPath}.restart`;
    const logPath = path.join(sb.baseDir, "ctrl-old.log");

    const mock = await spawnMockDaemon({
      socketPath,
      logPath,
      version: "0.7.0",
      mode: "old-version",
      stopDelayMs: 350,
    });
    sb.mockPids.add(mock.pid);

    const ensurePromise = mod.daemonClient.ensureDaemon(sb.ws, 12_000);
    const waitDeadline = Date.now() + 3000;
    while (!fs.existsSync(restartLockPath) && Date.now() < waitDeadline) {
      await sleep(10);
    }
    assert.ok(fs.existsSync(restartLockPath));
    // Swap to colliding PID (same PID number as process.pid) in a DIFFERENT namespace.
    fs.rmSync(restartLockPath, { recursive: true, force: true });
    fs.mkdirSync(restartLockPath, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(restartLockPath, "ns"), "pid:[9999999999]", "utf8");
    fs.writeFileSync(path.join(restartLockPath, "pid"), String(process.pid), "utf8");

    await ensurePromise;
    assert.ok(
      fs.existsSync(restartLockPath),
      "releaseRestartLock must preserve a colliding-PID lock owned by another PID namespace",
    );
    fs.rmSync(restartLockPath, { recursive: true, force: true });

    // Stop real daemon, then plant BOTH a stale dead .sock file AND a stale foreign-ns lock with trailing newline + live local PID.
    await sb.c80(["stop", "--root", sb.ws, "--json"]);
    const dummySrv = net.createServer();
    await new Promise((res) => dummySrv.listen(socketPath, res));
    // Create a stale socket path by leaving a regular file or unclosed socket; easiest portable ECONNREFUSED is a leftover regular file at socketPath?
    // Actually keep a real dead Unix socket by copying? No, a plain file produces ENOTSOCK/ECONNREFUSED; or bind in a child that SIGKILLs itself!
    dummySrv.close();
    const deadSockChild = spawnSync(
      process.execPath,
      [
        "-e",
        `const net=require('net'); const s=net.createServer(); s.listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'));`,
      ],
      { timeout: 5000 },
    );
    assert.strictEqual(deadSockChild.signal, "SIGKILL");
    assert.ok(fs.existsSync(socketPath), "stale dead unix socket should remain after SIGKILL");

    fs.mkdirSync(lockPath, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(lockPath, "owner"), "dead-owner\n", "utf8");
    fs.writeFileSync(path.join(lockPath, "ns"), "pid:[8888888888]\n", "utf8");
    fs.writeFileSync(path.join(lockPath, "pid"), `${process.pid}\n`, "utf8");

    const started = Date.now();
    const warmRes = await sb.c80(["warm", "--root", sb.ws, "--lang", "ts", "--json"], { timeoutMs: 15000 });
    const elapsed = Date.now() - started;
    assert.strictEqual(warmRes.status, 0, `expected recovery over dead socket + foreign lock: ${warmRes.stdout} ${warmRes.stderr}`);
    assert.ok(elapsed < 6000, `expected recovery in <6s, took ${elapsed}ms`);
  } finally {
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await sb.cleanup();
  }
});

test("Control 1B (live E2E): batch commands recover in 1 retry; double disconnect stops at 2 attempts with sandbox warm hint in JSON & text", async () => {
  const sb = createSandbox("ctrl-1b", TS_FIXTURE, { linkTs: true });
  try {
    const cold = await sb.c80(["status", "--root", sb.ws, "--json"]);
    const socketPath = cold.json.result.socketPath;

    // 1. Batch paths recover transparently in 1 retry.
    const batchCases = [
      {
        name: "outline-dir",
        args: ["outline", "src", "--root", sb.ws, "--json"],
        expectedMethod: "outlineBatch",
      },
      {
        name: "outline-batch",
        args: ["outline", "src/types.ts", "src/service.ts", "--root", sb.ws, "--json"],
        expectedMethod: "outlineBatch",
      },
      {
        name: "body-batch",
        args: ["body", "src/service.ts::computeWidget", "src/service.ts::invokeWidget", "--root", sb.ws, "--json"],
        expectedMethod: "bodyBatch",
      },
      {
        name: "shape-batch",
        args: ["shape", "WidgetSpec", "ExtraSpec", "--lang", "ts", "--root", sb.ws, "--json"],
        expectedMethod: "shapeBatch",
      },
      {
        name: "callers-batch",
        args: ["callers", "src/service.ts::computeWidget", "src/service.ts::invokeWidget", "--root", sb.ws, "--json"],
        expectedMethod: "callersBatch",
      },
      {
        name: "refs-batch",
        args: ["refs", "src/types.ts::WidgetSpec::id", "src/types.ts::WidgetSpec::label", "--root", sb.ws, "--json"],
        expectedMethod: "refsBatch",
      },
      {
        name: "find-batch",
        args: ["find", "computeWidget", "WidgetSpec", "--root", sb.ws, "--json"],
        expectedMethod: "findBatch",
      },
    ];

    for (const bc of batchCases) {
      await sb.c80(["stop", "--root", sb.ws, "--json"]);
      const logPath = path.join(sb.baseDir, `batch-${bc.name}.log`);
      const mock = await spawnMockDaemon({ socketPath, logPath, version: CURRENT_CLI_VERSION, mode: "sever-once" });
      sb.mockPids.add(mock.pid);

      const res = await sb.c80(bc.args, { timeoutMs: 30000 });
      assert.strictEqual(res.status, 0, `${bc.name} failed recovery: ${res.stdout} ${res.stderr}`);
      assert.strictEqual(res.json.ok, true);
      assert.strictEqual(res.json.result.batch, true);
      const methods = readLoggedMethods(logPath);
      assert.ok(
        methods.includes(bc.expectedMethod),
        `${bc.name}: expected mock daemon to see ${bc.expectedMethod}, saw ${JSON.stringify(methods)}`,
      );
    }

    // 2. Double disconnect (mock stays alive and severs every non-ping RPC) stops at 2 attempts
    //    and appends the sandbox warm hint in BOTH JSON and text modes.
    await sb.c80(["stop", "--root", sb.ws, "--json"]);
    const doubleLog = path.join(sb.baseDir, "double-sever.log");
    const persistentSever = await spawnMockDaemon({
      socketPath,
      logPath: doubleLog,
      version: CURRENT_CLI_VERSION,
      mode: "sever-always",
    });
    sb.mockPids.add(persistentSever.pid);

    const jsonFail = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--json"], { timeoutMs: 15000 });
    assert.strictEqual(jsonFail.status, 2);
    assert.strictEqual(jsonFail.json.ok, false);
    assert.strictEqual(jsonFail.json.error.code, "daemon-error");
    assert.ok(
      jsonFail.json.error.message.includes("connection closed before reply"),
      `JSON double disconnect should preserve err2 message: ${jsonFail.json.error.message}`,
    );
    assert.ok(
      jsonFail.json.error.message.includes("c80 warm --root <dir>"),
      `JSON double disconnect should include warm hint: ${jsonFail.json.error.message}`,
    );
    const methodsAfterJson = readLoggedMethods(doubleLog).filter((m) => m === "outline");
    assert.strictEqual(methodsAfterJson.length, 2, `expected strictly 2 outline attempts, got ${methodsAfterJson.length}`);

    const textFail = await sb.c80(["outline", "src/service.ts", "--root", sb.ws], { timeoutMs: 15000 });
    assert.strictEqual(textFail.status, 2);
    const combinedText = `${textFail.stdout}\n${textFail.stderr}`;
    assert.ok(combinedText.includes("c80 warm --root <dir>"), `text double disconnect missing warm hint: ${combinedText}`);

    // status and stats must NOT retry when sever-always daemon severs them.
    const statsOnSever = await sb.c80(["stats", "--root", sb.ws, "--json"], { timeoutMs: 10000 });
    assert.strictEqual(statsOnSever.status, 0);
    assert.strictEqual(statsOnSever.json.result.running, false);
    const statsLogged = readLoggedMethods(doubleLog).filter((m) => m === "stats");
    assert.strictEqual(statsLogged.length, 1, `stats must never retry (expected 1 call, got ${statsLogged.length})`);

    const statusOnSever = await sb.c80(["status", "--root", sb.ws, "--json"], { timeoutMs: 10000 });
    assert.strictEqual(statusOnSever.status, 0);
    assert.strictEqual(statusOnSever.json.result.running, false);
    const statusLogged = readLoggedMethods(doubleLog).filter((m) => m === "status");
    assert.strictEqual(statusLogged.length, 1, `status must never retry (expected 1 call, got ${statusLogged.length})`);
  } finally {
    await sb.cleanup();
  }
});

test("Control 1C (live E2E): relative/symlink/file --root validation, zero stats pollution on running cwd daemon, and lifecycle control", async () => {
  const sb = createSandbox("ctrl-1c", TS_FIXTURE, { linkTs: true });
  try {
    // Symlinks: broken, to regular file, and to valid workspace dir.
    const brokenLink = path.join(sb.baseDir, "broken-root");
    const fileLink = path.join(sb.baseDir, "file-root");
    const dirLink = path.join(sb.baseDir, "dir-root");
    fs.symlinkSync(path.join(sb.baseDir, "does-not-exist"), brokenLink);
    fs.symlinkSync(path.join(sb.ws, "src", "service.ts"), fileLink);
    fs.symlinkSync(sb.ws, dirLink);

    // Warm daemon for sb.ws so we can verify missing --root from cwd=sb.ws does NOT record stats on sb.ws's daemon.
    const warm = await sb.c80(["warm", "--root", sb.ws, "--lang", "ts", "--actor", "ctrl-1c-warm", "--json"]);
    assert.strictEqual(warm.status, 0);
    const statsBefore = await sb.c80(["stats", "--root", sb.ws, "--json"]);
    const callsBefore = statsBefore.json.result.totalCalls;

    // Broken symlink, symlink-to-file, relative missing root: all rejected upfront as not-found.
    for (const [label, rootArg, expectPattern] of [
      ["broken-symlink", brokenLink, /root directory not found/i],
      ["symlink-to-file", fileLink, /root path is not a directory/i],
      ["relative-missing", "../definitely-not-mounted", /root directory not found/i],
    ]) {
      const r = await sb.c80(
        ["body", "src/service.ts::computeWidget", "--root", rootArg, "--actor", "bad-root-actor", "--json"],
        { cwd: sb.ws },
      );
      assert.strictEqual(r.status, 2, `${label}: expected exit 2`);
      assert.strictEqual(r.json.error.code, "not-found", `${label}: expected not-found`);
      assert.match(r.json.error.message, expectPattern, `${label}: unexpected message ${r.json.error.message}`);
    }

    // Missing --root invocations must NOT have polluted sb.ws's running daemon stats!
    const statsAfter = await sb.c80(["stats", "--root", sb.ws, "--json"]);
    assert.strictEqual(
      statsAfter.json.result.totalCalls,
      callsBefore,
      "failed --root calls must NOT record stats on cwd's running daemon",
    );
    assert.strictEqual(statsAfter.json.result.byActor["bad-root-actor"], undefined);

    // Symlink to valid dir succeeds cleanly and resolves canonical workspaceRoot.
    const okLink = await sb.c80(["outline", "src/service.ts", "--root", dirLink, "--json"]);
    assert.strictEqual(okLink.status, 0, `symlink-to-dir --root failed: ${okLink.stdout} ${okLink.stderr}`);
    assert.strictEqual(okLink.json.meta.workspaceRoot, sb.ws);

    // CLI `--root ""` is rejected as usage error.
    const emptyCliRoot = await sb.c80(["find", "computeWidget", "--root", "", "--json"]);
    assert.strictEqual(emptyCliRoot.status, 2);
    assert.strictEqual(emptyCliRoot.json.error.code, "usage");
  } finally {
    await sb.cleanup();
  }
});

test("Control 1D (live E2E): --actor ordering, repetition, >MAX_ACTOR_LEN surrogate-safe truncation, control-char sanitization, and rejection on status/stop/skill", async () => {
  const sb = createSandbox("ctrl-1d", TS_FIXTURE, { linkTs: true });
  try {
    const warm = await sb.c80(["warm", "--root", sb.ws, "--lang", "ts", "--actor", "before-pos", "--json"]);
    assert.strictEqual(warm.status, 0);

    // --actor BEFORE positional args, repeated (last wins).
    const beforeAndRepeat = await sb.c80([
      "outline",
      "--actor",
      "first-actor",
      "src/service.ts",
      "--actor=second-wins",
      "--root",
      sb.ws,
      "--json",
    ]);
    assert.strictEqual(beforeAndRepeat.status, 0);

    // >MAX_ACTOR_LEN actor with surrogate-pair emoji straddling index MAX_ACTOR_LEN-1 / MAX_ACTOR_LEN.
    const maxLen = mod.statsCore.MAX_ACTOR_LEN;
    const longRaw = `${"a".repeat(maxLen - 1)}\u{1F680}tail`;
    const longRes = await sb.c80(["body", "src/service.ts::computeWidget", "--actor", longRaw, "--root", sb.ws, "--json"]);
    assert.strictEqual(longRes.status, 0);

    // Control chars mixed with real text -> sanitized single-line actor.
    const ctrlRes = await sb.c80(["find", "computeWidget", "--actor", "  agent\tline\n1  ", "--root", sb.ws, "--json"]);
    assert.strictEqual(ctrlRes.status, 0);

    const stats = await sb.c80(["stats", "--root", sb.ws, "--json"]);
    const byActor = stats.json.result.byActor;
    assert.strictEqual(byActor["first-actor"], undefined, "earlier --actor should be overridden by repeated --actor");
    assert.strictEqual(byActor["second-wins"]?.calls, 1);
    assert.strictEqual(
      byActor["a".repeat(maxLen - 1)]?.calls,
      1,
      `expected surrogate-safe truncation to ${maxLen - 1} 'a's`,
    );
    assert.strictEqual(byActor["agent line 1"]?.calls, 1);

    // status, stop, skill must reject `--actor` as unknown option.
    for (const cmd of ["status", "stop", "skill"]) {
      const rej = await sb.c80([cmd, "--actor", "nope", "--json"]);
      assert.strictEqual(rej.status, 2, `${cmd} --actor must exit 2`);
      assert.strictEqual(rej.json.error.code, "usage");
      assert.match(rej.json.error.message, /unknown option --actor/i);
    }

    // Missing value as last arg on body refuses with '--actor must not be empty'.
    const trailing = await sb.c80(["body", "src/service.ts::computeWidget", "--root", sb.ws, "--json", "--actor"]);
    assert.strictEqual(trailing.status, 2);
    assert.strictEqual(trailing.json.error.code, "usage");
    assert.ok(trailing.json.error.message.includes("--actor must not be empty"));
  } finally {
    await sb.cleanup();
  }
});

test("Control Hygiene & Oracle Verification: zero vscode imports in CLI/bundles and live BodyResult uses 'body' (not 'code')", async () => {
  // Check zero vscode imports in src/cli/ and dist/c80*.cjs.
  const cliFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) cliFiles.push(full);
    }
  };
  walk(path.join(REPO_ROOT, "src", "cli"));
  for (const f of [...cliFiles, C80_BIN, C80D_BIN]) {
    const content = fs.readFileSync(f, "utf8");
    assert.ok(
      !/from\s+["']vscode["']|require\(["']vscode["']\)/.test(content),
      `forbidden vscode import detected in ${f}`,
    );
  }

  // Independently verify `c80 body --json` emits `result.body` and NOT `result.code`
  // (confirming `test/c80-v94-p1-oracle.test.cjs:1378` is an oracle field-name typo).
  const sb = createSandbox("ctrl-oracle-verify", TS_FIXTURE, { linkTs: true });
  try {
    const res = await sb.c80(["body", "src/service.ts::computeWidget", "--root", sb.ws, "--json"]);
    assert.strictEqual(res.status, 0, `c80 body failed: ${res.stdout} ${res.stderr}`);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(res.json.result.symbol, "computeWidget");
    assert.strictEqual(res.json.result.code, undefined, "BodyResult has no 'code' field");
    assert.ok(
      String(res.json.result.body || "").includes("spec.id + spec.label.length"),
      "BodyResult.body carries the symbol source text",
    );
  } finally {
    await sb.cleanup();
  }
});
