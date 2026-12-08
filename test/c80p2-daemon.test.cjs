// Blind oracle: the Phase 2 `c80d` daemon surface — socket path, lifecycle,
// concurrency, crash recovery, idle reap, stop
// (docs/c80-cli/01-daemon-verify-shape/goal.md, Phase 2; frozen contract in
// docs/c80-cli/01-daemon-verify-shape/.oracle-p2.md).
//
// Black-box only. Nothing here reads src/**. Every test drives the built
// `node dist/c80.cjs <command>` bundle and inspects the OS (process table,
// socket file). Each test isolates itself with a fresh C80_RUNTIME_DIR from
// fs.realpathSync(fs.mkdtempSync(...)) so no live workspace daemon is touched
// and every daemon is reaped in test.after.
//
// Expected RED today: `warm`/`status`/`stop` are refused with exit 2 and
// dist/c80d.cjs does not exist. Exactly one loud surface failure is reported;
// the remaining tests skip while the surface is missing. Once the daemon lands
// the whole suite runs.
//
// Run: SKIP_LIVE=1 node --test test/c80p2-daemon.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const DAEMON = path.join(REPO, "dist", "c80d.cjs");
const NODE = process.execPath;

// ---------------------------------------------------------------------------
// Scratch + daemon bookkeeping.
// ---------------------------------------------------------------------------

const scratch = [];
const daemonTargets = []; // { root, runtimeDir } to stop in test.after
const livePids = new Set();

// realpathSync everywhere: macOS mkdtemp lives under /var -> /private/var and
// the daemon canonicalizes the repo root, so an uncanonicalized scratch path
// would make the process-line and socket-identity assertions lie.
const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2-${tag}-`)));
  scratch.push(root);
  return root;
};

// C80_RUNTIME_DIR value: a real, 0700 directory. The task's isolation rule is
// explicit about mktemp + realpath; mkdtemp already creates 0700, chmod is
// belt-and-braces in case the process umask differs.
const mkRuntimeDir = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2-${tag}-`)));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* the mode assertion below reports if it did not take */
  }
  scratch.push(dir);
  return dir;
};

const track = (root, runtimeDir) => {
  daemonTargets.push({ root, runtimeDir });
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// CLI invocation helpers.
// ---------------------------------------------------------------------------

const cliEnv = (runtimeDir, extra) => {
  // C80_IDLE_MS is pinned high by default so an inherited value cannot reap a
  // daemon mid-test; tests that prove reaping override it.
  const env = { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" };
  if (extra) Object.assign(env, extra);
  return env;
};

const runCli = (args, opts = {}) =>
  spawnSync(NODE, [BIN, ...args], {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 60000,
    maxBuffer: 16 * 1024 * 1024,
    env: cliEnv(opts.runtimeDir, opts.env),
  });

const runCliAsync = (args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(NODE, [BIN, ...args], {
      cwd: opts.cwd || REPO,
      env: cliEnv(opts.runtimeDir, opts.env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, opts.timeout || 60000);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ status: null, signal: null, stdout, stderr: `${stderr}${e.message}` });
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });

// `--json` prints exactly one JSON object on stdout. Parsing the WHOLE trimmed
// stdout proves no log line was mixed in.
const parseEnvelope = (res, label) => {
  const stdout = res.stdout || "";
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    assert.fail(
      `${label}: stdout must be exactly one JSON object; status=${res.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    assert.fail(
      `${label}: stdout is not a single JSON value (${e.message}); status=${res.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
};

// ---------------------------------------------------------------------------
// Process-table helpers (macOS-compatible `ps -axo pid=,command=`).
// ---------------------------------------------------------------------------

const psLines = () => {
  const res = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", timeout: 20000 });
  if (res.status !== 0) throw new Error(`ps failed: ${res.stderr || res.error}`);
  return (res.stdout || "").split("\n").filter((line) => line.trim().length > 0);
};

// Both terms are required: the daemon bundle path and the canonical repo root.
// That excludes LSP children (which lack c80d.cjs) and unrelated daemons.
const daemonProcesses = (canonicalRoot) =>
  psLines().filter((line) => line.includes("c80d.cjs") && line.includes(canonicalRoot));

const isLinuxZombie = (pid) => {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return false;
    const state = stat.slice(close + 1).trimStart()[0];
    return state === "Z" || state === "X";
  } catch {
    return false;
  }
};

const processAlive = (pid) => {
  if (isLinuxZombie(pid)) return false;
  try {
    process.kill(pid, 0);
    return !isLinuxZombie(pid);
  } catch {
    return false;
  }
};

const waitDead = async (pid, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await sleep(50);
  }
  return !processAlive(pid);
};

const stopNow = (root, runtimeDir) => {
  try {
    runCli(["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 30000 });
  } catch {
    /* test.after kills by pid as a backstop */
  }
};

// ---------------------------------------------------------------------------
// Surface guard: one loud failure, every other test skips.
//
// `status --json` on a fresh runtime dir is the lightest probe of the whole
// surface: the frozen contract says it never spawns a daemon, exits 0, and
// returns { running:false, socketPath }. Today it exits 2 with
// "command status is not available yet" and dist/c80d.cjs is absent.
// ---------------------------------------------------------------------------

const probeDaemonSurface = () => {
  if (!fs.existsSync(BIN)) return `dist/c80.cjs is missing at ${BIN}`;
  if (!fs.existsSync(DAEMON)) return `dist/c80d.cjs is missing at ${DAEMON}`;

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80p2-guard-")));
  scratch.push(dir);
  const runtimeDir = path.join(dir, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

  const res = spawnSync(NODE, [BIN, "status", "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
  });
  if (res.error) return `status probe could not run: ${res.error.message}`;

  let env;
  try {
    env = JSON.parse((res.stdout || "").trim());
  } catch {
    return `c80 status --json did not print one JSON object (exit ${res.status}); stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`;
  }
  if (res.status !== 0 || !env || env.ok !== true || !env.result || typeof env.result.running !== "boolean") {
    return (
      `daemon surface is not implemented yet: c80 status --json exited ${res.status} with ${JSON.stringify(env)}. ` +
      `Frozen contract: exit 0 and {ok:true,command:"status",result:{running:false,socketPath}} on a fresh C80_RUNTIME_DIR.`
    );
  }
  return null;
};

const surfaceError = probeDaemonSurface();

test("surface: c80 warm/status/stop are implemented and dist/c80d.cjs exists", () => {
  if (surfaceError) assert.fail(surfaceError);
  assert.ok(true, "the daemon surface answered status --json as the frozen contract requires");
});

const gtest = (name, fn) =>
  test(name, (ctx) => {
    if (surfaceError) return ctx.skip(surfaceError);
    return fn(ctx);
  });

// ===========================================================================
// 1. Socket path.
// ===========================================================================

gtest("socket path: warm --json returns an absolute socket under 100 bytes inside a 0700 dir [surface: Phase 2 socket naming + C80_RUNTIME_DIR]", () => {
  const root = mkTmp("sock-root");
  const runtimeDir = mkRuntimeDir("sock-rt");
  track(root, runtimeDir);

  const res = runCli(["warm", "--json"], { cwd: root, runtimeDir });
  assert.strictEqual(
    res.status,
    0,
    `warm exits 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
  );
  const env = parseEnvelope(res, "warm");
  assert.strictEqual(env.ok, true, "warm reports ok");
  assert.strictEqual(env.command, "warm", "the envelope names the warm command");
  assert.ok(env.result && typeof env.result === "object", "warm result is present");

  const { pid, socketPath } = env.result;
  assert.ok(Number.isInteger(pid), `result.pid is an integer, got ${JSON.stringify(pid)}`);
  assert.strictEqual(typeof socketPath, "string", "result.socketPath is a string");
  assert.ok(path.isAbsolute(socketPath), `result.socketPath is absolute, got ${JSON.stringify(socketPath)}`);
  const bytes = Buffer.byteLength(socketPath);
  assert.ok(bytes < 100, `unix socket path must stay under 100 bytes (macOS sun_path), got ${bytes}: ${socketPath}`);
  assert.ok(Array.isArray(env.result.warming), "result.warming is an array of {projectRoot,languageId}");

  const mode = fs.statSync(path.dirname(socketPath)).mode & 0o777;
  assert.strictEqual(mode, 0o700, `the socket's parent directory mode is 0700, got 0o${mode.toString(8)}`);

  livePids.add(pid);
  stopNow(root, runtimeDir);
});

// ===========================================================================
// 2. realpath canonicalization (/var vs /private/var).
// ===========================================================================

gtest("realpath canonicalization: cwd on a real root and on a symlink to it yield the same socketPath [surface: Phase 2 realpathSync(repoRoot)]", () => {
  const real = mkTmp("realpath-real");
  const linkParent = mkTmp("realpath-link");
  const link = path.join(linkParent, "root-link");
  fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  const runtimeDir = mkRuntimeDir("realpath-rt");

  const fromReal = runCli(["status", "--json"], { cwd: real, runtimeDir });
  const fromLink = runCli(["status", "--json"], { cwd: link, runtimeDir });

  assert.strictEqual(fromReal.status, 0, `status from the real root exits 0; stderr=${JSON.stringify(fromReal.stderr)}`);
  assert.strictEqual(fromLink.status, 0, `status from the symlink exits 0; stderr=${JSON.stringify(fromLink.stderr)}`);

  const envReal = parseEnvelope(fromReal, "status real root");
  const envLink = parseEnvelope(fromLink, "status symlink root");
  assert.strictEqual(envReal.result.running, false, "no daemon runs for the fresh runtime dir");
  assert.strictEqual(envLink.result.running, false, "status itself must never spawn a daemon");
  assert.strictEqual(typeof envReal.result.socketPath, "string");
  assert.strictEqual(
    envReal.result.socketPath,
    envLink.result.socketPath,
    "a symlinked cwd canonicalizes to the same repo root and therefore the same socket"
  );
});

// ===========================================================================
// 3. Stopped status spawns nothing.
// ===========================================================================

gtest("stopped status: fresh runtime dir reports running:false with exit 0 and no c80d process appears [surface: Phase 2 'c80 status never spawns a daemon']", async () => {
  const root = mkTmp("stopped-root");
  const runtimeDir = mkRuntimeDir("stopped-rt");

  const res = runCli(["status", "--json"], { cwd: root, runtimeDir });
  assert.strictEqual(res.status, 0, `a stopped status exits 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`);
  const env = parseEnvelope(res, "stopped status");
  assert.strictEqual(env.ok, true);
  assert.strictEqual(env.command, "status");
  assert.ok(env.result && typeof env.result === "object", "status result is present");
  assert.strictEqual(env.result.running, false, "fresh runtime dir is stopped");
  assert.strictEqual(typeof env.result.socketPath, "string", "stopped status still reports its socketPath");

  await sleep(300);
  const procs = daemonProcesses(root);
  assert.strictEqual(procs.length, 0, `status must not spawn a daemon; found ${JSON.stringify(procs)}`);
});

// ===========================================================================
// 4. 10-way spawn chaos.
// ===========================================================================

gtest("10-way spawn: ten concurrent warm runs all succeed, agree on one pid, and leave exactly one c80d for the root [surface: Phase 2 '10-way parallel spawn chaos test']", async () => {
  const root = mkTmp("spawn-root");
  const runtimeDir = mkRuntimeDir("spawn-rt");
  track(root, runtimeDir);

  const runs = await Promise.all(
    Array.from({ length: 10 }, () => runCliAsync(["warm", "--json"], { cwd: root, runtimeDir }))
  );

  const pids = [];
  for (let i = 0; i < runs.length; i += 1) {
    const res = runs[i];
    assert.strictEqual(
      res.status,
      0,
      `concurrent warm #${i + 1} exits 0; status=${res.status} signal=${res.signal} stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
    const env = parseEnvelope(res, `concurrent warm #${i + 1}`);
    assert.strictEqual(env.ok, true, `warm #${i + 1} reports ok`);
    assert.strictEqual(env.command, "warm");
    assert.ok(env.result && Number.isInteger(env.result.pid), `warm #${i + 1} reports an integer pid`);
    pids.push(env.result.pid);
  }

  const uniquePids = [...new Set(pids)];
  assert.strictEqual(
    uniquePids.length,
    1,
    `all ten warm runs must report the same daemon pid, got ${JSON.stringify(pids)}`
  );
  livePids.add(uniquePids[0]);

  await sleep(250);
  const procs = daemonProcesses(root);
  assert.strictEqual(
    procs.length,
    1,
    `exactly one process whose command line names both dist/c80d.cjs and the canonical root, got ${JSON.stringify(procs)}`
  );

  stopNow(root, runtimeDir);
});

// ===========================================================================
// 5. Crash recovery (SIGKILL leaves a stale socket).
// ===========================================================================

gtest("crash recovery: after SIGKILL the next warm spawns a different pid despite the stale socket [surface: Phase 2 'connect-probe stale-socket recovery after SIGKILL']", async () => {
  const root = mkTmp("crash-root");
  const runtimeDir = mkRuntimeDir("crash-rt");
  track(root, runtimeDir);

  const first = runCli(["warm", "--json"], { cwd: root, runtimeDir });
  assert.strictEqual(first.status, 0, `first warm exits 0; stderr=${JSON.stringify(first.stderr)}`);
  const envFirst = parseEnvelope(first, "first warm");
  const firstPid = envFirst.result.pid;
  const socketPath = envFirst.result.socketPath;
  livePids.add(firstPid);

  // SIGKILL bypasses exit handlers, so the socket file and lock dir are left
  // behind. That stale artifact is exactly what the next command must survive.
  process.kill(firstPid, "SIGKILL");
  const died = await waitDead(firstPid);
  assert.ok(died, `the killed daemon pid ${firstPid} must be dead before recovery`);

  const second = runCli(["warm", "--json"], { cwd: root, runtimeDir });
  assert.strictEqual(
    second.status,
    0,
    `recovery warm exits 0 even with the stale socket on disk; stdout=${JSON.stringify(second.stdout)} stderr=${JSON.stringify(second.stderr)}`
  );
  const envSecond = parseEnvelope(second, "recovery warm");
  assert.strictEqual(envSecond.ok, true);
  assert.strictEqual(envSecond.command, "warm");
  const secondPid = envSecond.result.pid;
  assert.ok(Number.isInteger(secondPid), "recovery warm reports an integer pid");
  assert.notStrictEqual(secondPid, firstPid, `recovery must spawn a fresh daemon, not reuse ${firstPid}`);
  assert.strictEqual(envSecond.result.socketPath, socketPath, "the socket path is stable across recovery");
  livePids.add(secondPid);

  stopNow(root, runtimeDir);
});

// ===========================================================================
// 6. Idle reap.
// ===========================================================================

gtest("idle reap: C80_IDLE_MS=400 shuts the daemon down and removes its socket within ~6s [surface: Phase 2 'Idle reap test']", async () => {
  const root = mkTmp("idle-root");
  const runtimeDir = mkRuntimeDir("idle-rt");
  track(root, runtimeDir);
  const idleEnv = { C80_IDLE_MS: "400" };

  const warm = runCli(["warm", "--json"], { cwd: root, runtimeDir, env: idleEnv });
  assert.strictEqual(warm.status, 0, `warm exits 0; stderr=${JSON.stringify(warm.stderr)}`);
  const envWarm = parseEnvelope(warm, "idle warm");
  const pid = envWarm.result.pid;
  const socketPath = envWarm.result.socketPath;
  livePids.add(pid);

  // Give the idle deadline a full window to elapse before the first probe, and
  // space probes wider than the 400ms timeout so a status request cannot keep
  // resetting the idle clock.
  await sleep(700);

  let stopped = false;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const res = runCli(["status", "--json"], { cwd: root, runtimeDir, env: idleEnv });
    assert.strictEqual(res.status, 0, `status polling exits 0; stderr=${JSON.stringify(res.stderr)}`);
    const env = parseEnvelope(res, "idle status poll");
    if (env.result && env.result.running === false) {
      stopped = true;
      break;
    }
    await sleep(500);
  }

  assert.ok(stopped, `the daemon must reap itself after C80_IDLE_MS=400; it was still running after ~6s (pid ${pid})`);
  assert.strictEqual(fs.existsSync(socketPath), false, `the socket file must be removed on idle reap: ${socketPath}`);
  assert.strictEqual(processAlive(pid), false, `the old daemon pid ${pid} must be dead after idle reap`);
});

// ===========================================================================
// 7. Stop.
// ===========================================================================

gtest("stop: warm then stop is graceful, reports not running, removes the socket, and is idempotent [surface: Phase 2 'c80 stop']", () => {
  const root = mkTmp("stop-root");
  const runtimeDir = mkRuntimeDir("stop-rt");
  track(root, runtimeDir);

  const warm = runCli(["warm", "--json"], { cwd: root, runtimeDir });
  assert.strictEqual(warm.status, 0, `warm exits 0; stderr=${JSON.stringify(warm.stderr)}`);
  const envWarm = parseEnvelope(warm, "stop warm");
  const pid = envWarm.result.pid;
  const socketPath = envWarm.result.socketPath;
  livePids.add(pid);

  const stop = runCli(["stop", "--json"], { cwd: root, runtimeDir });
  assert.strictEqual(stop.status, 0, `stop exits 0; stdout=${JSON.stringify(stop.stdout)} stderr=${JSON.stringify(stop.stderr)}`);
  const envStop = parseEnvelope(stop, "stop");
  assert.strictEqual(envStop.ok, true, "stop reports ok");
  assert.strictEqual(envStop.command, "stop");

  const status = runCli(["status", "--json"], { cwd: root, runtimeDir });
  assert.strictEqual(status.status, 0, `status after stop exits 0; stderr=${JSON.stringify(status.stderr)}`);
  const envStatus = parseEnvelope(status, "status after stop");
  assert.strictEqual(envStatus.result.running, false, "status reports not running after stop");
  assert.strictEqual(fs.existsSync(socketPath), false, `stop removes the socket: ${socketPath}`);
  assert.strictEqual(processAlive(pid), false, `stopped daemon pid ${pid} is dead`);

  const stopAgain = runCli(["stop", "--json"], { cwd: root, runtimeDir });
  assert.strictEqual(
    stopAgain.status,
    0,
    `stop is idempotent when already stopped; stdout=${JSON.stringify(stopAgain.stdout)} stderr=${JSON.stringify(stopAgain.stderr)}`
  );
  const envStopAgain = parseEnvelope(stopAgain, "stop again");
  assert.strictEqual(envStopAgain.ok, true, "a second stop still reports ok");
});

// ===========================================================================
// 8. Build-lock concurrency (not publicly triggerable in Phase 2).
// ===========================================================================

test("build-lock concurrency", (ctx) => {
  if (surfaceError) return ctx.skip(surfaceError);
  // The Phase 2 frozen contract exposes no public trigger for a slow build, so
  // there is no honest way to observe the per-project-root build lock here.
  return ctx.skip("no public build-lock trigger in phase 2");
});

// ===========================================================================
// Cleanup: stop every daemon this file started, then SIGKILL by pid as a
// backstop, then remove scratch dirs.
// ===========================================================================

test.after(async () => {
  for (const { root, runtimeDir } of daemonTargets) {
    try {
      spawnSync(NODE, [BIN, "stop", "--root", root, "--json"], {
        cwd: root,
        encoding: "utf8",
        timeout: 20000,
        env: cliEnv(runtimeDir),
      });
    } catch {
      /* fall through to the pid kill */
    }
  }
  for (const pid of livePids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already dead */
    }
  }
  for (const dir of scratch) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});
