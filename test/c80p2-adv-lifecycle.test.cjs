// Adversarial evidence tests (Phase 2 daemon lifecycle). These encode the
// contract; failing rows are findings, not flakes. Run:
//   SKIP_LIVE=1 node --test test/c80p2-adv-lifecycle.test.cjs
//
// Finding 1: the lock's 2s "no listener => stale" eviction is not an atomic
// compare-and-delete and the original owner never re-validates ownership, so
// two daemons can both listen (one orphaned). The window is widened with a
// test-only NODE_OPTIONS preload that sleeps 3s between mkdir(lock) and
// listen; the code path under test is the shipped daemon.
//
// Finding 2: `c80 stop` against a SIGKILLed daemon reports ok but leaves the
// stale socket + lock on disk, contrary to "stop removes the socket and lock
// dir" (goal.md / .oracle-p2.md).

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

const scratch = [];
const pids = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mk = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80adv-${tag}-`)));
  scratch.push(dir);
  return dir;
};

const psLines = () => {
  const res = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", timeout: 20000 });
  return (res.stdout || "").split("\n").filter((l) => l.trim().length > 0);
};
const daemonsFor = (root) => psLines().filter((l) => l.includes("c80d.cjs") && l.includes(root));
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const surfaceMissing = () => !fs.existsSync(BIN) || !fs.existsSync(DAEMON);

const runtimeEnv = (runtimeDir) => ({ ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" });

test("lock eviction race: one slow starter must not yield two live daemons for one root [finding: non-atomic lock eviction]", async (ctx) => {
  if (surfaceMissing()) return ctx.skip("dist/c80*.cjs missing; run npm run build:cli");
  const root = mk("race-root");
  const runtimeDir = mk("race-rt");
  fs.chmodSync(runtimeDir, 0o700);
  const preload = path.join(mk("race-pre"), "delay-lock.cjs");
  fs.writeFileSync(
    preload,
    [
      'const fs = require("fs");',
      "const orig = fs.mkdirSync;",
      "fs.mkdirSync = function (p, o) {",
      "  const r = orig.apply(fs, arguments);",
      '  if (typeof p === "string" && p.endsWith(".lock")) {',
      "    const end = Date.now() + 3000;",
      "    while (Date.now() < end) {}",
      "  }",
      "  return r;",
      "};",
      "",
    ].join("\n")
  );
  const env = runtimeEnv(runtimeDir);

  // A: acquire the lock, then stall before listen (test-only window widener).
  const a = spawn(NODE, [DAEMON, root], {
    cwd: root,
    env: { ...env, NODE_OPTIONS: `--require ${preload}` },
    stdio: "ignore",
    detached: true,
  });
  a.unref();
  if (a.pid) pids.add(a.pid);

  await sleep(350);
  // B: a second legitimately-started daemon sees the lock, waits 2s, evicts it.
  const b = spawn(NODE, [DAEMON, root], { cwd: root, env, stdio: "ignore", detached: true });
  b.unref();
  if (b.pid) pids.add(b.pid);

  await sleep(5000);
  const procs = daemonsFor(root);
  try {
    assert.strictEqual(
      procs.length,
      1,
      `exactly one daemon must serve ${root}; got ${JSON.stringify(procs)} - the slow owner resumed after its lock was evicted and listened too`
    );
  } finally {
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch {} }
    spawnSync(NODE, [BIN, "stop", "--root", root, "--json"], { cwd: root, encoding: "utf8", env, timeout: 10000 });
    try { fs.rmSync(runtimeDir, { recursive: true, force: true }); } catch {}
  }
});

test("stop after SIGKILL: a stopped command removes the stale socket and lock [finding: stale artifacts survive stop]", (ctx) => {
  if (surfaceMissing()) return ctx.skip("dist/c80*.cjs missing; run npm run build:cli");
  const root = mk("stale-root");
  const runtimeDir = mk("stale-rt");
  fs.chmodSync(runtimeDir, 0o700);
  const env = runtimeEnv(runtimeDir);

  const warm = spawnSync(NODE, [BIN, "warm", "--root", root, "--json"], { cwd: root, encoding: "utf8", env, timeout: 30000 });
  assert.strictEqual(warm.status, 0, `warm exits 0; stderr=${JSON.stringify(warm.stderr)}`);
  const envWarm = JSON.parse((warm.stdout || "").trim());
  const pid = envWarm.result.pid;
  pids.add(pid);
  const socketPath = envWarm.result.socketPath;
  const lockPath = socketPath.replace(/\.sock$/, ".lock");

  try { process.kill(pid, "SIGKILL"); } catch {}
  // wait for death
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && alive(pid)) { /* spin */ }
  assert.strictEqual(fs.existsSync(socketPath), true, "SIGKILL leaves the stale socket for this test");
  assert.strictEqual(fs.existsSync(lockPath), true, "SIGKILL leaves the stale lock for this test");

  const stop = spawnSync(NODE, [BIN, "stop", "--root", root, "--json"], { cwd: root, encoding: "utf8", env, timeout: 30000 });
  assert.strictEqual(stop.status, 0, `stop is idempotent and exits 0; stderr=${JSON.stringify(stop.stderr)}`);
  try {
    assert.strictEqual(fs.existsSync(socketPath), false, `stop must remove the stale socket ${socketPath}`);
    assert.strictEqual(fs.existsSync(lockPath), false, `stop must remove the stale lock ${lockPath}`);
  } finally {
    try { fs.rmSync(runtimeDir, { recursive: true, force: true }); } catch {}
  }
});

test.after(() => {
  for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch {} }
  for (const dir of scratch) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});
