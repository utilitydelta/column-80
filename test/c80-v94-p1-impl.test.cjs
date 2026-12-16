"use strict";

// White-box unit & integration tests for Session 4H (`c80` v0.7.2) Phase 1:
//   1A: PID-namespace-aware lock acquisition, cross-namespace live-listener
//       preservation, pid-less foreign lock eviction, cross-namespace `.restart`
//       lock eviction during version-mismatch auto-restart, and same-namespace
//       concurrent cold-start race safety.
//   1B: Transient disconnect classification edge cases, `requestWithRetry`
//       cause/code preservation and 1-retry bound, and live sever-recovery
//       across query, warm, and `verify --remediate` commands.
//   1C: `validateExplicitRoot` unit cases and direct programmatic invocation
//       of all 9 `run*` command entrypoints + 3 non-rejecting lifecycle verbs.
//   1D: `resolveActorId(env, explicitActor)` precedence & sanitization,
//       `--actor=<id>` equals-form, late `--actor` attribution when an earlier
//       flag fails parsing, and control-char / `--actor=` / `--actor --json`
//       refusals.
//
// Run: SKIP_LIVE=1 node --test test/c80-v94-p1-impl.test.cjs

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

// Bundle internal TypeScript modules into os.tmpdir() for direct white-box testing.
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p1-impl-mod-"));
const bundleOutfile = path.join(bundleDir, "impl-bundle.cjs");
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
  env.C80_AGENT_ID = "v94-p1-l1-impl-test";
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
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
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
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        const trimmed = stdout.trim();
        try {
          json = JSON.parse(trimmed);
        } catch (err) {
          parseError = err;
        }
      }
      resolve({ status, signal, stdout, stderr, json, parseError });
    });
  });
}

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 10000 });
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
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
  if (IS_LINUX) {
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
  try {
    for (const ent of fs.readdirSync(sb.runtimeDir)) {
      const full = path.join(sb.runtimeDir, ent);
      if (ent.endsWith(".lock")) {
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
    if (e.pid !== process.pid && e.command.includes(sb.runtimeDir)) {
      sb.daemonPids.add(e.pid);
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
  const { initGit = true, linkTs = false } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p1i-${prefix}-`));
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
    daemonPids: new Set(),
    childPids: new Set(),
    mockPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      const res = await runC80(args, {
        cwd: callOpts.cwd ?? this.ws,
        runtimeDir: this.runtimeDir,
        envExtra: callOpts.envExtra ?? {},
        timeoutMs: callOpts.timeoutMs ?? 120000,
      });
      snapshotSandboxDaemons(this);
      return res;
    },
    async cleanup({ bestEffort = false } = {}) {
      if (this.cleaned) return;
      this.cleaned = true;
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
            timeoutMs: 30000,
          }).catch(() => {});
        }
        const allPids = new Set([...this.daemonPids, ...this.childPids, ...this.mockPids]);
        survivors = await waitPidsExit(allPids, 6000);
        for (const pid of survivors) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        if (survivors.length > 0) await waitPidsExit(survivors, 2000);
      } finally {
        fs.rmSync(this.baseDir, { recursive: true, force: true });
        activeSandboxes.delete(this);
      }
      if (!bestEffort) {
        assert.deepStrictEqual(survivors, [], `sandbox ${prefix} leaked PIDs: ${survivors.join(", ")}`);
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
  for (const pid of alive) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  for (const d of tempDirsToClean) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  assert.deepStrictEqual(alive, [], `orphan PIDs survived suite teardown: ${alive.join(", ")}`);
});

function spawnMockDaemon({ socketPath, logPath, version, mode = "sever-on-rpc" }) {
  const serverScript = `
    const fs = require("node:fs");
    const net = require("node:net");

    const socketPath = process.env.MOCK_SOCK;
    const logPath = process.env.MOCK_LOG;
    const version = process.env.MOCK_VERSION;
    const mode = process.env.MOCK_MODE;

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
          } else if (mode === "old-version" && req.method === "stop") {
            conn.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n");
            try { fs.unlinkSync(socketPath); } catch {}
            try { srv.close(); } catch {}
            setTimeout(() => process.exit(0), 20).unref();
            return;
          } else {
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
        MOCK_MODE: mode,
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
// 1A: PID-namespace locks & eviction edge cases
// ===========================================================================

test(
  "1A: stale cross-namespace lock without pid file (crash after ns write) is evicted in <6s",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("1a-nopid-ns", TS_FIXTURE, { linkTs: true });
    try {
      const cold = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const socketPath = cold.json.result.socketPath;
      const lockDir = socketPath.replace(/\.sock$/, ".lock");
      const currentNs = fs.readlinkSync("/proc/self/ns/pid").trim();
      const foreignNs = currentNs === "pid:[8888888888]" ? "pid:[8888888887]" : "pid:[8888888888]";

      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(path.join(lockDir, "owner"), "crashed-before-pid", "utf8");
      fs.writeFileSync(path.join(lockDir, "ns"), foreignNs, "utf8");

      const t0 = Date.now();
      const res = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--json"], { timeoutMs: 25000 });
      const elapsedMs = Date.now() - t0;

      assert.strictEqual(res.status, 0, `outline failed: ${res.stdout}\n${res.stderr}`);
      assert.strictEqual(res.json.ok, true);
      assert.ok(elapsedMs < 6000, `expected <6000ms eviction for pid-less cross-ns lock, took ${elapsedMs}ms`);
      assert.strictEqual(fs.readFileSync(path.join(lockDir, "ns"), "utf8").trim(), currentNs);

      await sb.cleanup();
    } finally {
      await sb.cleanup({ bestEffort: true });
    }
  },
);

test(
  "1A: stale cross-namespace .restart lock with live local PID is evicted promptly during version-mismatch upgrade",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("1a-restart-ns", TS_FIXTURE, { linkTs: true });
    try {
      const cold = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const socketPath = cold.json.result.socketPath;
      const lockDir = socketPath.replace(/\.sock$/, ".lock");
      const restartLockDir = `${lockDir}.restart`;
      const currentNs = fs.readlinkSync("/proc/self/ns/pid").trim();
      const foreignNs = currentNs === "pid:[7777777777]" ? "pid:[7777777776]" : "pid:[7777777777]";

      // Spawn an outdated mock daemon so ensureDaemon enters acquireRestartLock().
      const logPath = path.join(sb.baseDir, "old-daemon.log");
      const mock = await spawnMockDaemon({
        socketPath,
        logPath,
        version: "0.0.1",
        mode: "old-version",
      });
      sb.mockPids.add(mock.pid);

      // Plant a stale cross-namespace .restart lock colliding with our own live PID.
      fs.mkdirSync(restartLockDir, { mode: 0o700 });
      fs.writeFileSync(path.join(restartLockDir, "ns"), foreignNs, "utf8");
      fs.writeFileSync(path.join(restartLockDir, "pid"), String(process.pid), "utf8");

      const t0 = Date.now();
      const res = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--json"], { timeoutMs: 25000 });
      const elapsedMs = Date.now() - t0;

      assert.strictEqual(res.status, 0, `upgrade outline failed: ${res.stdout}\n${res.stderr}`);
      assert.strictEqual(res.json.ok, true);
      assert.ok(elapsedMs < 6000, `stale cross-ns restart lock must evict promptly (<6s), took ${elapsedMs}ms`);
      assert.strictEqual(fs.existsSync(restartLockDir), false, ".restart lock must be cleaned up after upgrade");

      const methods = readLoggedMethods(logPath);
      assert.ok(methods.includes("stop"), `old mock daemon must have received stop, saw ${JSON.stringify(methods)}`);

      const st = await sb.c80(["status", "--root", sb.ws, "--json"]);
      assert.strictEqual(st.json.result.running, true);
      assert.strictEqual(st.json.result.version, CURRENT_CLI_VERSION);

      await sb.cleanup();
    } finally {
      await sb.cleanup({ bestEffort: true });
    }
  },
);

test(
  "1A: live cross-namespace listener is preserved (not evicted) when a second c80d starts directly",
  { skip: !IS_LINUX },
  async () => {
    const sb = createSandbox("1a-live-cross-ns", TS_FIXTURE, { linkTs: true });
    try {
      const cold = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const socketPath = cold.json.result.socketPath;
      const lockDir = socketPath.replace(/\.sock$/, ".lock");
      const currentNs = fs.readlinkSync("/proc/self/ns/pid").trim();
      const foreignNs = currentNs === "pid:[6666666666]" ? "pid:[6666666665]" : "pid:[6666666666]";

      const logPath = path.join(sb.baseDir, "live-cross-ns.log");
      const mock = await spawnMockDaemon({
        socketPath,
        logPath,
        version: CURRENT_CLI_VERSION,
        mode: "old-version",
      });
      sb.mockPids.add(mock.pid);

      // Plant lock dir belonging to foreignNs alongside the live listening socket.
      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(path.join(lockDir, "owner"), "live-cross-ns-owner", "utf8");
      fs.writeFileSync(path.join(lockDir, "ns"), foreignNs, "utf8");
      fs.writeFileSync(path.join(lockDir, "pid"), String(process.pid), "utf8");

      // Launch c80d directly; it must detect the live socket immediately, exit 0,
      // and leave the foreign lock untouched.
      const c80dBin = path.join(REPO_ROOT, "dist", "c80d.cjs");
      const t0 = Date.now();
      const res = spawnSync(process.execPath, [c80dBin, sb.ws], {
        cwd: path.dirname(c80dBin),
        env: buildCliEnv(sb.runtimeDir),
        encoding: "utf8",
        timeout: 10000,
      });
      const elapsedMs = Date.now() - t0;

      assert.strictEqual(res.status, 0, `contending c80d should exit 0 as loser, got ${res.status}: ${res.stderr}`);
      assert.ok(elapsedMs < 1500, `contending c80d should detect live socket immediately, took ${elapsedMs}ms`);
      assert.strictEqual(
        fs.readFileSync(path.join(lockDir, "owner"), "utf8").trim(),
        "live-cross-ns-owner",
        "live cross-namespace daemon lock must NOT be evicted",
      );

      await sb.cleanup();
    } finally {
      await sb.cleanup({ bestEffort: true });
    }
  },
);

test("1A: concurrent same-namespace cold starts elect one c80d cleanly without leaking stale tomb dirs", async () => {
  const sb = createSandbox("1a-race-same-ns", TS_FIXTURE, { linkTs: true });
  try {
    const [r1, r2, r3] = await Promise.all([
      sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--json"]),
      sb.c80(["body", "src/service.ts::computeWidget", "--root", sb.ws, "--json"]),
      sb.c80(["find", "computeWidget", "--root", sb.ws, "--json"]),
    ]);
    for (const [label, res] of [
      ["outline", r1],
      ["body", r2],
      ["find", r3],
    ]) {
      assert.strictEqual(res.status, 0, `${label} failed under cold-start race: ${res.stdout}\n${res.stderr}`);
      assert.strictEqual(res.json.ok, true, `${label} json.ok must be true`);
    }

    const entries = fs.readdirSync(sb.runtimeDir);
    const leakedTombs = entries.filter((name) => name.includes(".stale."));
    assert.deepStrictEqual(leakedTombs, [], `concurrent cold start leaked tomb dirs: ${JSON.stringify(leakedTombs)}`);

    await sb.cleanup();
  } finally {
    await sb.cleanup({ bestEffort: true });
  }
});

// ===========================================================================
// 1B: Disconnect classification edge cases & full wired sever-recovery
// ===========================================================================

test("1B (unit): isTransientDaemonDisconnectError edge cases and requestWithRetry preserves code/cause on double transient failure", async () => {
  const mkErr = (msg, code) => Object.assign(new Error(msg), code !== undefined ? { code } : {});
  const cases = [
    { name: "Windows pipe ENOENT -> true", err: mkErr("connect ENOENT \\\\.\\pipe\\c80d-1000-abcd", "ENOENT"), expected: true },
    { name: "quoted .sock ENOENT -> true", err: mkErr("connect ENOENT '/tmp/c80/abcd.sock'", "ENOENT"), expected: true },
    { name: "non-socket .socket.ts ENOENT -> false", err: mkErr("ENOENT: open '/ws/src/foo.socket.ts'", "ENOENT"), expected: false },
    { name: "CLI daemon-error code -> false", err: mkErr("connection closed before reply", "daemon-error"), expected: false },
    { name: "CLI internal code -> false", err: mkErr("ECONNRESET", "internal"), expected: false },
    { name: "CLI ambiguous-language code -> false", err: mkErr("EPIPE", "ambiguous-language"), expected: false },
    { name: "plain string -> false", err: "connection closed before reply", expected: false },
    { name: "number -> false", err: 42, expected: false },
  ];
  for (const row of cases) {
    assert.strictEqual(
      mod.daemonClient.isTransientDaemonDisconnectError(row.err),
      row.expected,
      `row [${row.name}]`,
    );
  }

  const err2 = mkErr("read ECONNRESET", "ECONNRESET");
  await assert.rejects(
    () =>
      mod.daemonClient.requestWithRetry("/tmp/r", "body", {}, 5000, {
        ensure: async () => {},
        request: async () => {
          throw err2;
        },
      }),
    (thrown) => {
      assert.ok(thrown instanceof Error);
      assert.strictEqual(thrown.code, "ECONNRESET");
      assert.strictEqual(thrown.cause, err2);
      assert.ok(thrown.message.startsWith("read ECONNRESET "));
      assert.ok(thrown.message.includes("c80 warm --root <dir>"));
      return true;
    },
  );
});

test("1B (live E2E): all wired query, warm, and verify --remediate commands recover in 1 retry after mid-RPC socket sever", async () => {
  const brokenTsFixture = {
    ...TS_FIXTURE,
    "src/broken.ts": [
      'import { WidgetSpec } from "./types";',
      "",
      "export function brokenWidget(spec: WidgetSpec): number {",
      "  return spec.nonExistentField;",
      "}",
      "",
    ].join("\n"),
  };

  const scenarios = [
    {
      name: "outline",
      args: (ws) => ["outline", "src/service.ts", "--root", ws, "--json"],
      expectedMethod: "outline",
      expectedStatus: 0,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.ok(json.result.symbols.some((s) => s.name === "computeWidget"));
      },
    },
    {
      name: "body",
      args: (ws) => ["body", "src/service.ts::computeWidget", "--root", ws, "--json"],
      expectedMethod: "body",
      expectedStatus: 0,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.strictEqual(json.result.symbol, "computeWidget");
        assert.ok(String(json.result.body || "").includes("spec.id + spec.label.length"));
      },
    },
    {
      name: "find",
      args: (ws) => ["find", "computeWidget", "--root", ws, "--json"],
      expectedMethod: "find",
      expectedStatus: 0,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.ok(json.result.matches.some((m) => m.symbol === "computeWidget"));
      },
    },
    {
      name: "shape",
      args: (ws) => ["shape", "WidgetSpec", "--lang", "ts", "--root", ws, "--json"],
      expectedMethod: "shape",
      expectedStatus: 0,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.strictEqual(json.result.typeName, "WidgetSpec");
      },
    },
    {
      name: "callers",
      args: (ws) => ["callers", "src/service.ts::computeWidget", "--root", ws, "--json"],
      expectedMethod: "callers",
      expectedStatus: 0,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.ok(json.result.callers.some((c) => c.name === "invokeWidget"));
      },
    },
    {
      name: "refs",
      args: (ws) => ["refs", "src/types.ts::WidgetSpec::id", "--root", ws, "--json"],
      expectedMethod: "refs",
      expectedStatus: 0,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.ok(json.result.totalWorkspaceRefs >= 1);
      },
    },
    {
      name: "pack",
      args: (ws) => ["pack", "src/service.ts::computeWidget", "--root", ws, "--json"],
      expectedMethod: "pack",
      expectedStatus: 0,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.strictEqual(json.result.body.symbol, "computeWidget");
      },
    },
    {
      name: "warm",
      args: (ws) => ["warm", "--root", ws, "--lang", "ts", "--json"],
      expectedMethod: "warm",
      expectedStatus: 0,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.ok(Number.isInteger(json.result.pid) && json.result.pid > 1);
      },
    },
    {
      name: "verify --remediate",
      args: (ws) => ["verify", "src/broken.ts", "--remediate", "--root", ws, "--json"],
      expectedMethod: "remediate",
      expectedStatus: 1,
      verify: (json) => {
        assert.strictEqual(json.ok, true);
        assert.strictEqual(json.result.verdict, "errors");
        assert.ok(Array.isArray(json.result.remediation) && json.result.remediation.length >= 1);
        assert.ok(
          !(json.meta.warnings || []).some((w) => w.includes("remediation query degraded")),
          `verify --remediate must recover without degraded warning, got ${JSON.stringify(json.meta.warnings)}`,
        );
      },
    },
  ];

  for (const sc of scenarios) {
    const sb = createSandbox(`1b-${sc.name.replace(/\s+/g, "-")}`, brokenTsFixture, { linkTs: true });
    try {
      const cold = await sb.c80(["status", "--root", sb.ws, "--json"]);
      const socketPath = cold.json.result.socketPath;
      const logPath = path.join(sb.baseDir, `sever-${sc.name.replace(/\s+/g, "-")}.log`);
      const mock = await spawnMockDaemon({ socketPath, logPath, version: CURRENT_CLI_VERSION });
      sb.mockPids.add(mock.pid);

      const res = await sb.c80(sc.args(sb.ws), { timeoutMs: 45000 });
      assert.strictEqual(
        res.status,
        sc.expectedStatus,
        `${sc.name}: expected status ${sc.expectedStatus}, got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`,
      );
      sc.verify(res.json);

      const methods = readLoggedMethods(logPath);
      assert.ok(
        methods.includes(sc.expectedMethod),
        `${sc.name}: mock daemon must have received ${sc.expectedMethod} before severing, saw ${JSON.stringify(methods)}`,
      );

      await sb.cleanup();
    } finally {
      await sb.cleanup({ bestEffort: true });
    }
  }
});

// ===========================================================================
// 1C: Direct programmatic `run*` validation of `--root`
// ===========================================================================

test("1C (white-box): all 9 programmatic run* functions enforce validateExplicitRoot upfront without spawning c80d", async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p1i-1c-prog-"));
  tempDirsToClean.add(baseDir);
  const runtimeDir = path.join(baseDir, "rt");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  const missingRoot = path.join(baseDir, "missing-repo");
  const fileRoot = path.join(baseDir, "not-a-dir.txt");
  fs.writeFileSync(fileRoot, "x\n", "utf8");

  const prevRt = process.env.C80_RUNTIME_DIR;
  process.env.C80_RUNTIME_DIR = runtimeDir;
  try {
    const calls = [
      {
        cmd: "find",
        run: (root) => mod.runFind({ queries: ["Foo"], maxResults: 10, budget: 2000, root, waitReadyMs: 1000, noWait: true }),
      },
      {
        cmd: "outline",
        run: (root) => mod.runOutline({ files: ["src/a.ts"], exportedOnly: false, depth: 2, budget: 2000, root, waitReadyMs: 1000, noWait: true }),
      },
      {
        cmd: "body",
        run: (root) => mod.runBody({ targets: ["src/a.ts::foo"], noDoc: false, maxLines: 0, context: 0, budget: 2200, raw: false, withImports: false, root, waitReadyMs: 1000, noWait: true }),
      },
      {
        cmd: "pack",
        run: (root) => mod.runPack({ target: "src/a.ts::foo", budget: 2000, maxTypes: 16, maxLines: 0, maxCallers: 15, withImports: false, noShapes: false, noReach: false, noCallers: false, noTests: false, usages: false, root, waitReadyMs: 1000, noWait: true }),
      },
      {
        cmd: "shape",
        run: (root) => mod.runShape({ typeName: "Foo", typeNames: ["Foo"], lang: "ts", root, budget: 2200, budgetSpecified: false, waitReadyMs: 1000, noWait: true }),
      },
      {
        cmd: "callers",
        run: (root) => mod.runCallers({ target: "src/a.ts::foo", targets: ["src/a.ts::foo"], usages: false, reach: false, noTests: false, maxCallers: 15, budget: 2000, budgetSpecified: false, root, waitReadyMs: 1000, noWait: true }),
      },
      {
        cmd: "refs",
        run: (root) => mod.runRefs({ target: "src/a.ts::foo", targets: ["src/a.ts::foo"], noTests: false, noDef: false, context: 1, maxRefs: 25, budget: 2000, root, waitReadyMs: 1000, noWait: true }),
      },
      {
        cmd: "verify",
        run: (root) => mod.runVerify({ file: "src/a.ts", workspaceRoot: baseDir, root, remediate: false, json: true, noWait: true, waitReadyMs: 1000 }),
      },
      {
        cmd: "warm",
        run: (root) => mod.runWarm({ root }),
      },
    ];

    for (const c of calls) {
      const missOut = await c.run(missingRoot);
      assert.strictEqual(missOut.exitCode, 2, `${c.cmd} missingRoot exitCode`);
      assert.strictEqual(missOut.envelope.ok, false, `${c.cmd} missingRoot ok`);
      assert.strictEqual(missOut.envelope.error.code, "not-found", `${c.cmd} missingRoot code`);
      assert.strictEqual(
        missOut.envelope.error.message,
        `root directory not found: ${missingRoot} (resolved: ${path.resolve(missingRoot)}; check path or sandbox mount)`,
        `${c.cmd} missingRoot message`,
      );

      const fileOut = await c.run(fileRoot);
      assert.strictEqual(fileOut.exitCode, 2, `${c.cmd} fileRoot exitCode`);
      assert.strictEqual(fileOut.envelope.ok, false, `${c.cmd} fileRoot ok`);
      assert.strictEqual(fileOut.envelope.error.code, "not-found", `${c.cmd} fileRoot code`);
      assert.strictEqual(
        fileOut.envelope.error.message,
        `root path is not a directory: ${fileRoot} (resolved: ${path.resolve(fileRoot)})`,
        `${c.cmd} fileRoot message`,
      );
    }

    // Lifecycle controls succeed cleanly on missing root without spawning.
    const stOut = await mod.runStatus({ root: missingRoot });
    assert.strictEqual(stOut.exitCode, 0);
    assert.strictEqual(stOut.envelope.result.running, false);

    const statsOut = await mod.runStats({ root: missingRoot });
    assert.strictEqual(statsOut.exitCode, 0);
    assert.strictEqual(statsOut.envelope.result.running, false);

    const stopOut = await mod.runStop({ root: missingRoot });
    assert.strictEqual(stopOut.exitCode, 0);
    assert.strictEqual(stopOut.envelope.result.stopped, true);

    assert.deepStrictEqual(fs.readdirSync(runtimeDir), [], "no daemon files/sockets/locks may be created");
  } finally {
    if (prevRt === undefined) {
      delete process.env.C80_RUNTIME_DIR;
    } else {
      process.env.C80_RUNTIME_DIR = prevRt;
    }
  }
});

// ===========================================================================
// 1D: `resolveActorId` precedence & CLI `--actor` edge cases
// ===========================================================================

test("1D (unit): resolveActorId enforces explicitActor > C80_AGENT_ID > harness env > local with sanitization fallback", () => {
  const fullEnv = {
    C80_AGENT_ID: "env-c80",
    ANTIGRAVITY_CONVERSATION_ID: "env-ag",
    CLAUDE_CODE_SESSION_ID: "env-cc",
  };
  const rows = [
    { name: "explicit overrides env", env: fullEnv, explicit: "cli-actor", expected: "cli-actor" },
    { name: "explicit trims whitespace", env: fullEnv, explicit: "  cli-actor  ", expected: "cli-actor" },
    { name: "explicit empty falls back to C80_AGENT_ID", env: fullEnv, explicit: "", expected: "env-c80" },
    { name: "explicit whitespace falls back to C80_AGENT_ID", env: fullEnv, explicit: "   ", expected: "env-c80" },
    { name: "explicit control-only falls back to C80_AGENT_ID", env: fullEnv, explicit: "\x1b\x07\n", expected: "env-c80" },
    { name: "omitted falls back to C80_AGENT_ID", env: fullEnv, explicit: undefined, expected: "env-c80" },
    { name: "omitted with no C80_AGENT_ID falls back to harness env", env: { ANTIGRAVITY_CONVERSATION_ID: "env-ag" }, explicit: undefined, expected: "env-ag" },
    { name: "all empty falls back to local", env: {}, explicit: "   ", expected: "local" },
  ];
  for (const row of rows) {
    assert.strictEqual(
      mod.statsCore.resolveActorId(row.env, row.explicit),
      row.expected,
      `row [${row.name}]`,
    );
  }
});

test("1D (live E2E): --actor=<id> syntax, late --actor after earlier flag error, and control-char/--actor=/--actor --json refusals", async () => {
  const sb = createSandbox("1d-edge", TS_FIXTURE, { linkTs: true });
  try {
    const competingEnv = { C80_AGENT_ID: "env-competing" };

    // Equals syntax (`--actor=...`) works across recorded commands.
    const eqWarm = await sb.c80(["warm", "--root", sb.ws, "--lang", "ts", "--actor=eq-actor", "--json"], {
      envExtra: competingEnv,
    });
    assert.strictEqual(eqWarm.status, 0, eqWarm.stdout);

    const eqOutline = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, "--actor=eq-actor", "--json"], {
      envExtra: competingEnv,
    });
    assert.strictEqual(eqOutline.status, 0, eqOutline.stdout);

    // Earlier flag fails BEFORE `--actor` is parsed in the loop -> emitUsageError still attributes to `late-usage-actor`.
    const lateUsage = await sb.c80(
      ["body", "src/service.ts::computeWidget", "--context", "99", "--actor", "late-usage-actor", "--root", sb.ws, "--json"],
      { envExtra: competingEnv },
    );
    assert.strictEqual(lateUsage.status, 2);
    assert.strictEqual(lateUsage.json.error.code, "usage");

    // Verify stats recorded both `eq-actor` and `late-usage-actor`, and NOT `env-competing`.
    const stEq = await sb.c80(["stats", "--actor", "eq-actor", "--root", sb.ws, "--json"]);
    assert.strictEqual(stEq.status, 0);
    assert.strictEqual(stEq.json.result.totalCalls, 2);

    const stLate = await sb.c80(["stats", "--actor", "late-usage-actor", "--root", sb.ws, "--json"]);
    assert.strictEqual(stLate.status, 0);
    assert.strictEqual(stLate.json.result.totalCalls, 1);
    assert.strictEqual(stLate.json.result.byErrorCode.usage, 1);

    const stEnv = await sb.c80(["stats", "--actor", "env-competing", "--root", sb.ws, "--json"]);
    assert.strictEqual(stEnv.status, 0);
    assert.strictEqual(stEnv.json.result.totalCalls, 0);

    // Control-char-only, `--actor=`, and `--actor --json` all refuse with `--actor must not be empty`.
    for (const [label, extra] of [
      ["control-only", ["--actor", "\x1b\x07", "--json"]],
      ["equals-empty", ["--actor=", "--json"]],
      ["followed-by-flag", ["--actor", "--json"]],
    ]) {
      const res = await sb.c80(["outline", "src/service.ts", "--root", sb.ws, ...extra]);
      assert.strictEqual(res.status, 2, `${label}: expected exit 2`);
      assert.strictEqual(res.json.error.code, "usage", `${label}: expected usage`);
      assert.ok(
        res.json.error.message.includes("--actor must not be empty"),
        `${label}: expected '--actor must not be empty', got ${JSON.stringify(res.json.error.message)}`,
      );
    }

    // Non-recorded lifecycle commands (`status`, `stop`) reject `--actor` as unknown option.
    for (const cmd of ["status", "stop"]) {
      const res = await sb.c80([cmd, "--root", sb.ws, "--actor", "nope", "--json"]);
      assert.strictEqual(res.status, 2, `${cmd} --actor must exit 2`);
      assert.strictEqual(res.json.error.code, "usage", `${cmd} --actor must be usage error`);
    }

    await sb.cleanup();
  } finally {
    await sb.cleanup({ bestEffort: true });
  }
});
