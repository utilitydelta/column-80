// Adversarial review evidence tests for session-v80 Phase 1 Loop 2.
// Every test below reproduces a real defect verified live on Linux against the
// Phase 1 Loop 2 code. See session-v80/review-p1b.md for full analysis and traces.
//
// Run: SKIP_LIVE=1 node --test test/c80-v80-p1b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const DAEMON = path.join(REPO, "dist", "c80d.cjs");
const NODE = process.execPath;
const TYPESCRIPT = path.join(REPO, "node_modules", "typescript");

const scratch = [];
const daemons = [];
const livePids = new Set();
const bundles = [];

const mkTmp = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80v80p1b-${tag}-`)));
  scratch.push(dir);
  return dir;
};

const mkRuntime = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80v80p1b-rt-${tag}-`)));
  fs.chmodSync(dir, 0o700);
  scratch.push(dir);
  return dir;
};

const linkTs = (dir) => {
  fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  const dst = path.join(dir, "node_modules", "typescript");
  if (!fs.existsSync(dst)) {
    fs.symlinkSync(TYPESCRIPT, dst, process.platform === "win32" ? "junction" : "dir");
  }
};

const repoKey = (root) =>
  crypto.createHash("sha256").update(fs.realpathSync(root)).digest("hex").slice(0, 16);

const runCli = (args, opts = {}) =>
  spawnSync(NODE, [BIN, ...args], {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 30000,
    env: {
      ...process.env,
      C80_RUNTIME_DIR: opts.runtimeDir,
      C80_IDLE_MS: "60000",
      ...(opts.env || {}),
    },
  });

const stopNow = (root, runtimeDir) => {
  try {
    runCli(["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 10000 });
  } catch {
    /* best effort */
  }
};

const isProcessLive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0) {
        const ch = stat.slice(close + 1).trimStart()[0];
        if (ch === "Z" || ch === "X") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
};

let nextRpcId = 1;
const rpc = (socketPath, method, params, timeout = 15000) =>
  new Promise((resolve, reject) => {
    const id = nextRpcId++;
    const sock = net.createConnection(socketPath);
    let buf = "";
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`rpc ${method} timed out`)), timeout);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(`${JSON.stringify({ id, method, params })}\n`));
    sock.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const msg = JSON.parse(buf.slice(0, nl));
      if (msg.ok) finish(null, msg.result);
      else finish(new Error(msg.error?.message || JSON.stringify(msg)));
    });
    sock.on("error", (e) => finish(e));
    sock.on("close", () => finish(new Error("socket closed before response")));
  });

let sharedBundle = null;
const getBundle = () => {
  if (!sharedBundle) {
    sharedBundle = bundleCore(
      "c80-v80-p1b-adv",
      [
        `export { ProjectPool } from "../src/cli/projectPool";`,
        `export { TsLsExtractor } from "../src/core/tsLsExtractor";`,
      ].join("\n")
    );
    bundles.push(sharedBundle);
  }
  return sharedBundle.mod;
};

// ===========================================================================
// R1a [HIGH]: TsLsExtractor.parseProjectFiles() unfiltered BFS from projectRoot
// hits the 256-dir cap on unrelated dirs and permanently misses new files in src/.
// ===========================================================================
test("R1a: TsLsExtractor discovers new file in src subdir even when projectRoot has >256 unrelated dirs", async () => {
  const { TsLsExtractor } = getBundle();
  const realTs = require(TYPESCRIPT);
  const proj = mkTmp("r1a-rootdirs");
  const src = path.join(proj, "src");
  const emptySub = path.join(src, "nested", "empty_sub");
  fs.mkdirSync(emptySub, { recursive: true });
  fs.writeFileSync(path.join(proj, "tsconfig.json"), JSON.stringify({ include: ["src"] }) + "\n");
  fs.writeFileSync(path.join(src, "a.ts"), "export interface Alpha { a: number; }\n");
  // 260 unrelated directories at projectRoot (not included by tsconfig.json)
  for (let i = 0; i < 260; i++) {
    fs.mkdirSync(path.join(proj, `artifact_${String(i).padStart(3, "0")}`), { recursive: true });
  }

  const ex = await TsLsExtractor.start({ projectRoot: proj, ts: realTs });
  try {
    await ex.whenReady();
    await sleep(20);
    fs.writeFileSync(path.join(emptySub, "created.ts"), "export interface MissedByRootDirs { ok: boolean; }\n");
    const found = await ex.resolveTypeCursorByName("MissedByRootDirs");
    assert.ok(
      found && found.uri && found.uri.includes("created.ts"),
      "TsLsExtractor must discover new files under tsconfig include ['src'] even when projectRoot has >256 unrelated dirs"
    );
  } finally {
    ex.dispose();
  }
});

// ===========================================================================
// R1b [HIGH]: TsLsExtractor 256-dir cap permanently misses new files in empty
// subdirs of a project with >=256 source directories.
// ===========================================================================
test("R1b: TsLsExtractor discovers new file in empty src subdir when project has >=256 source subdirs", async () => {
  const { TsLsExtractor } = getBundle();
  const realTs = require(TYPESCRIPT);
  const proj = mkTmp("r1b-many-src");
  const src = path.join(proj, "src");
  for (let i = 0; i < 260; i++) {
    const d = path.join(src, `m${String(i).padStart(3, "0")}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "f.ts"), `export const v${i} = ${i};\n`);
  }
  const emptySub = path.join(src, "zzz_empty");
  fs.mkdirSync(emptySub, { recursive: true });
  fs.writeFileSync(path.join(proj, "tsconfig.json"), JSON.stringify({ include: ["src"] }) + "\n");

  const ex = await TsLsExtractor.start({ projectRoot: proj, ts: realTs });
  try {
    await ex.whenReady();
    await sleep(20);
    fs.writeFileSync(path.join(emptySub, "newtype.ts"), "export interface MissedByCap { n: number; }\n");
    const found = await ex.resolveTypeCursorByName("MissedByCap");
    assert.ok(
      found && found.uri && found.uri.includes("newtype.ts"),
      "TsLsExtractor must not silently drop empty subdirs from watch tracking when source dir count exceeds 256"
    );
  } finally {
    ex.dispose();
  }
});

// ===========================================================================
// R2a [HIGH]: ProjectPool.dispose() ignores in-flight entry.starting promises,
// leaking live handles once start() resolves after dispose().
// ===========================================================================
test("R2a: ProjectPool.dispose() must dispose an LSP handle whose start() was in flight during dispose", async () => {
  const { ProjectPool } = getBundle();
  const tmp = mkTmp("r2a-dispose-inflight");

  const pool = new ProjectPool();
  let handleDisposed = false;
  pool.start = async (kind, projectRoot) => {
    await sleep(80);
    return {
      languageId: kind,
      projectRoot,
      healthy: () => !handleDisposed,
      trackedUris: async () => [],
      ensureOpen: async () => {},
      applyEdit: async () => {},
      closeDocument: async () => {},
      documentSymbols: async () => [],
      resolveType: async () => undefined,
      dispose: async () => {
        handleDisposed = true;
      },
    };
  };
  const pending = pool.get(tmp, "rust").catch(() => undefined);
  await sleep(15);
  await pool.dispose();
  await pending;
  await sleep(20);
  assert.strictEqual(
    handleDisposed,
    true,
    "handle created by an in-flight start() during pool.dispose() must be disposed, never leaked"
  );
});

// ===========================================================================
// R2b [HIGH]: c80 warm -> immediate c80 stop while LSP initialize is in flight
// exits c80d without waiting for/disposing the starting LSP, leaving an orphan.
// ===========================================================================
test("R2b: c80 stop during LSP initialize must dispose the spawned LSP instead of orphaning it", async () => {
  const tmp = mkTmp("r2b-stop-inflight");
  const rt = mkRuntime("r2b-stop-inflight");
  const binDir = path.join(tmp, "slow-bin");
  fs.mkdirSync(binDir);
  const pidFile = path.join(tmp, "slow-ra.pid");
  const slowRa = path.join(binDir, "rust-analyzer");
  fs.writeFileSync(
    slowRa,
    `#!${NODE}
const fs = require("fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
// Reply to initialize after 150ms (realistic slow startup), stay alive until signaled.
const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  try { process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n"), body])); } catch {}
};
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.slice(0, sep).toString("ascii"));
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.slice(sep + 4 + len);
    if (msg.method === "initialize") {
      setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } }), 500);
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
setInterval(() => {}, 10000);
`,
    { mode: 0o755 }
  );
  const crate = path.join(tmp, "crate");
  fs.mkdirSync(path.join(crate, "src"), { recursive: true });
  fs.writeFileSync(path.join(crate, "Cargo.toml"), '[package]\nname = "r2b"\nversion = "0.1.0"\n');
  fs.writeFileSync(path.join(crate, "src", "lib.rs"), "pub struct R2b;\n");
  daemons.push({ root: crate, runtimeDir: rt });

  let childPid = null;
  try {
    const warm = runCli(["warm", "--root", crate, "--lang", "rust", "--json"], {
      cwd: crate,
      runtimeDir: rt,
      env: { PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}` },
    });
    assert.strictEqual(warm.status, 0);
    livePids.add(JSON.parse(warm.stdout).result.pid);

    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) {
      await sleep(10);
    }
    assert.ok(fs.existsSync(pidFile), "precondition: slow rust-analyzer process spawned");
    childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    livePids.add(childPid);

    const stop = runCli(["stop", "--root", crate, "--json"], { cwd: crate, runtimeDir: rt });
    assert.strictEqual(stop.status, 0);
    await sleep(300);

    assert.strictEqual(
      isProcessLive(childPid),
      false,
      `c80 stop during LSP initialize must terminate child pid ${childPid}, not leave an orphan process`
    );
  } finally {
    if (childPid) {
      try { process.kill(childPid, "SIGKILL"); } catch {}
    }
    stopNow(crate, rt);
  }
});

// ===========================================================================
// R3 [MEDIUM]: ProjectPool.waitReady(..., 0) resets an errored entry to
// state === "warming" without starting anything, so c80 status lies "warming".
// ===========================================================================
test("R3: c80 status must not report state='warming' after --no-wait surfaces an extractor error", async () => {
  const tmp = mkTmp("r3-status-lie");
  const rt = mkRuntime("r3-status-lie");
  const emptyBin = path.join(tmp, "empty-bin");
  fs.mkdirSync(emptyBin);
  const crate = path.join(tmp, "crate");
  fs.mkdirSync(path.join(crate, "src"), { recursive: true });
  fs.writeFileSync(path.join(crate, "Cargo.toml"), '[package]\nname = "r3"\nversion = "0.1.0"\n');
  fs.writeFileSync(path.join(crate, "src", "lib.rs"), "pub struct Demo;\n");
  daemons.push({ root: crate, runtimeDir: rt });

  try {
    const warm = runCli(["warm", "--root", crate, "--lang", "rust", "--json"], {
      cwd: crate,
      runtimeDir: rt,
      env: { PATH: emptyBin },
    });
    assert.strictEqual(warm.status, 0);
    livePids.add(JSON.parse(warm.stdout).result.pid);
    await sleep(250);

    const shape = runCli(["shape", "Demo", "--lang", "rust", "--no-wait", "--json"], {
      cwd: crate,
      runtimeDir: rt,
      env: { PATH: emptyBin },
    });
    const shapeEnv = JSON.parse(shape.stdout);
    assert.strictEqual(shapeEnv.error?.code, "toolchain-missing", "precondition: --no-wait surfaces toolchain-missing");

    await sleep(150);
    const st = JSON.parse(
      runCli(["status", "--root", crate, "--json"], { cwd: crate, runtimeDir: rt, env: { PATH: emptyBin } }).stdout
    );
    const rustEntry = (st.result.extractors || []).find((e) => e.languageId === "rust");
    assert.ok(
      !rustEntry || rustEntry.state !== "warming",
      `status must not lie state='warming' when nothing is starting after --no-wait error eviction; got ${JSON.stringify(rustEntry)}`
    );
  } finally {
    stopNow(crate, rt);
  }
});

// ===========================================================================
// R4 [MEDIUM]: c80d warmTargets() omits resolveProjectRootParam(), so RPC warm
// with a relative projectRoot spawns a bogus extractor under dist/.
// ===========================================================================
test("R4: daemon RPC warm with a relative projectRoot resolves against repoRoot, not c80d cwd (dist/)", async () => {
  const repo = mkTmp("r4-warm-rel");
  const rt = mkRuntime("r4-warm-rel");
  const pkg = path.join(repo, "pkg");
  fs.mkdirSync(path.join(pkg, "src"), { recursive: true });
  linkTs(repo);
  fs.writeFileSync(path.join(pkg, "tsconfig.json"), JSON.stringify({ include: ["src"] }) + "\n");
  fs.writeFileSync(path.join(pkg, "src", "a.ts"), "export interface RelWarm { a: number; }\n");
  daemons.push({ root: repo, runtimeDir: rt });

  const warm = JSON.parse(runCli(["warm", "--root", repo, "--json"], { cwd: repo, runtimeDir: rt }).stdout);
  livePids.add(warm.result.pid);
  const sock = warm.result.socketPath;

  try {
    await rpc(sock, "warm", { projectRoot: "pkg", languageId: "typescript" });
    await sleep(300);
    const st = await rpc(sock, "status");
    const bogus = (st.extractors || []).filter((e) => !e.projectRoot.startsWith(repo));
    assert.strictEqual(
      bogus.length,
      0,
      `warm RPC with relative projectRoot='pkg' must not spawn an extractor outside repoRoot (${repo}); got ${JSON.stringify(st.extractors)}`
    );
  } finally {
    stopNow(repo, rt);
  }
});

// ===========================================================================
// R5 [MEDIUM]: acquireLock() reads inspectedOwner after wait (line 166) instead
// of alongside ownerPid (line 146), deleting a racing live starter's owner-only lock.
// ===========================================================================
test("R5: acquireLock() must not delete a racing live starter lock created between readLockPid and readLockOwner", async () => {
  const tmp = mkTmp("r5-inspected-owner");
  const rt = mkRuntime("r5-inspected-owner");
  const root = path.join(tmp, "repo");
  fs.mkdirSync(root);
  const key = repoKey(root);
  const lockPath = path.join(rt, `${key}.lock`);
  fs.mkdirSync(lockPath, { mode: 0o700 });
  fs.writeFileSync(path.join(lockPath, "owner"), "dead-owner");
  fs.writeFileSync(path.join(lockPath, "pid"), "999999");

  // Simulate Starter C replacing the dead lock with its own fresh lock (owner written, pid not yet written)
  // right after the evictor read dead ownerPid=999999 and right before line 166's readLockOwner().
  const hook = path.join(tmp, "hook-r5.cjs");
  fs.writeFileSync(
    hook,
    `
const fs = require("fs");
const path = require("path");
const origRead = fs.readFileSync;
let injected = false;
fs.readFileSync = function(p, ...args) {
  if (!injected && String(p).endsWith(path.join(".lock", "owner"))) {
    injected = true;
    const lockDir = path.dirname(String(p));
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(path.join(lockDir, "owner"), "live-starter-C");
  }
  return origRead.call(this, p, ...args);
};
`
  );

  const child = spawn(NODE, ["-r", hook, DAEMON, root], {
    cwd: path.join(REPO, "dist"),
    env: { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "60000" },
    stdio: "ignore",
  });
  livePids.add(child.pid);
  try {
    await sleep(400);
    const ownerNow = fs.existsSync(path.join(lockPath, "owner"))
      ? fs.readFileSync(path.join(lockPath, "owner"), "utf8").trim()
      : undefined;
    assert.strictEqual(
      ownerNow,
      "live-starter-C",
      `evictor must not delete live-starter-C's fresh lock dir and steal ownership (ownerNow=${JSON.stringify(ownerNow)})`
    );
  } finally {
    try { child.kill("SIGKILL"); } catch {}
    stopNow(root, rt);
  }
});

test.after(() => {
  for (const { root, runtimeDir } of daemons) stopNow(root, runtimeDir);
  for (const pid of livePids) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  for (const b of bundles) {
    try { b.cleanup(); } catch {}
  }
  for (const dir of scratch) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
