// Adversarial review evidence tests for session-v80 Phase 1.
// Every test below reproduces a real defect verified live on Linux against the
// Phase 1 changes. See session-v80/review-p1.md for full analysis and traces.
//
// Run: SKIP_LIVE=1 node --test test/c80-v80-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const { pathToFileURL } = require("url");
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
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80v80adv-${tag}-`)));
  scratch.push(dir);
  return dir;
};

const mkRuntime = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80v80adv-rt-${tag}-`)));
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
      "c80-v80-p1-adv",
      [
        `export { runtimeDir } from "../src/cli/paths";`,
        `export { ProjectPool } from "../src/cli/projectPool";`,
        `export { TsLsExtractor } from "../src/core/tsLsExtractor";`,
        `export { shapeWithExtractor } from "../src/cli/shapeCore";`,
      ].join("\n")
    );
    bundles.push(sharedBundle);
  }
  return sharedBundle.mod;
};

// ===========================================================================
// F1 [HIGH]: Displaced daemon shutdown() calls server.close() before ownsLock(),
// unlinking the live replacement daemon's Unix domain socket.
// ===========================================================================
test("F1: displaced c80d SIGTERM must not unlink the live replacement daemon socket", async (ctx) => {
  if (process.platform === "win32") return ctx.skip("POSIX Unix domain socket unlink behavior");
  const root = mkTmp("f1-displaced");
  const rt = mkRuntime("f1-displaced");
  daemons.push({ root, runtimeDir: rt });

  const key = repoKey(root);
  const lockPath = path.join(rt, `${key}.lock`);
  const sockPath = path.join(rt, `${key}.sock`);

  const warmA = JSON.parse(runCli(["warm", "--root", root, "--json"], { cwd: root, runtimeDir: rt }).stdout);
  const pidA = warmA.result.pid;
  livePids.add(pidA);

  // Displace Daemon A with Daemon B owning lockPath + sockPath.
  fs.rmSync(lockPath, { recursive: true, force: true });
  const dB = spawn(NODE, [DAEMON, root], {
    cwd: path.join(REPO, "dist"),
    env: { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "60000" },
    stdio: "ignore",
  });
  livePids.add(dB.pid);

  try {
    await sleep(300);
    const before = JSON.parse(runCli(["status", "--root", root, "--json"], { cwd: root, runtimeDir: rt }).stdout);
    assert.strictEqual(before.result.running, true, "precondition: Daemon B is running");
    assert.strictEqual(before.result.pid, dB.pid, "precondition: status answers from Daemon B");

    // Terminate displaced Daemon A: it no longer owns lockPath and must leave Daemon B's socket intact.
    process.kill(pidA, "SIGTERM");
    await sleep(400);

    assert.strictEqual(fs.existsSync(sockPath), true, "displaced Daemon A must not unlink Daemon B's socketPath");
    const after = JSON.parse(runCli(["status", "--root", root, "--json"], { cwd: root, runtimeDir: rt }).stdout);
    assert.strictEqual(after.result.running, true, "Daemon B must remain reachable via status after Daemon A exits");
    assert.strictEqual(after.result.pid, dB.pid);
  } finally {
    try { process.kill(pidA, "SIGKILL"); } catch {}
    stopNow(root, rt);
    try { dB.kill("SIGKILL"); } catch {}
  }
});

// ===========================================================================
// F2 [HIGH]: c80 shape from a monorepo package subdir queries sibling package
// instead of cwd's tsconfig project.
// ===========================================================================
test("F2: c80 shape from a monorepo package subdir resolves types in cwd's package, not a sibling", () => {
  const repo = mkTmp("f2-monorepo");
  const rt = mkRuntime("f2-monorepo");
  daemons.push({ root: repo, runtimeDir: rt });

  spawnSync("git", ["init"], { cwd: repo });
  linkTs(repo);

  const pkgA = path.join(repo, "packages", "a");
  const pkgB = path.join(repo, "packages", "b");
  for (const d of [pkgA, pkgB]) {
    fs.mkdirSync(path.join(d, "src"), { recursive: true });
    fs.writeFileSync(path.join(d, "tsconfig.json"), JSON.stringify({ include: ["src"] }) + "\n");
  }
  fs.writeFileSync(path.join(pkgA, "src", "a.ts"), "export interface TypeA { a: number; }\n");
  fs.writeFileSync(path.join(pkgB, "src", "b.ts"), "export interface TypeB { b: string; }\n");

  try {
    const res = runCli(["shape", "TypeB", "--lang", "typescript", "--json"], { cwd: pkgB, runtimeDir: rt });
    const env = JSON.parse(res.stdout);
    assert.strictEqual(
      res.status,
      0,
      `c80 shape TypeB --lang typescript from packages/b must resolve packages/b, got status=${res.status} body=${res.stdout}`
    );
    assert.strictEqual(env.ok, true);
    assert.strictEqual(env.result.typeName, "TypeB");
    assert.ok(env.result.definedIn.includes(path.join("packages", "b", "src", "b.ts")));
  } finally {
    stopNow(repo, rt);
  }
});

// ===========================================================================
// F3 [HIGH]: ProjectPool.waitReady with --no-wait (timeoutMs <= 0) loops
// reporting "warming" forever on an already-errored extractor.
// ===========================================================================
test("F3: c80 shape --no-wait on an already-errored extractor surfaces the error instead of looping warming", () => {
  const tmp = mkTmp("f3-nowait");
  const rt = mkRuntime("f3-nowait");
  const emptyBin = path.join(tmp, "empty-bin");
  fs.mkdirSync(emptyBin);
  const crate = path.join(tmp, "crate");
  fs.mkdirSync(path.join(crate, "src"), { recursive: true });
  fs.writeFileSync(path.join(crate, "Cargo.toml"), '[package]\nname = "x"\nversion = "0.1.0"\n');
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

    // Wait for ENOENT to transition the rust extractor into state === "error".
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    const st = JSON.parse(runCli(["status", "--root", crate, "--json"], { cwd: crate, runtimeDir: rt, env: { PATH: emptyBin } }).stdout);
    assert.strictEqual(st.result.extractors[0].state, "error", "precondition: rust extractor is in error state");

    const res = runCli(["shape", "Demo", "--lang", "rust", "--no-wait", "--json"], {
      cwd: crate,
      runtimeDir: rt,
      env: { PATH: emptyBin },
    });
    const env = JSON.parse(res.stdout);
    assert.notStrictEqual(
      env.error?.code,
      "warming",
      `--no-wait on an already-errored extractor must not report 'warming' forever; got ${res.stdout}`
    );
  } finally {
    stopNow(crate, rt);
  }
});

// ===========================================================================
// F4 [HIGH]: paths.runtimeDir() symlink check bypassed by trailing slash on POSIX.
// ===========================================================================
test("F4: paths.runtimeDir() refuses symlinked C80_RUNTIME_DIR even with a trailing slash", (ctx) => {
  if (process.platform === "win32") return ctx.skip("POSIX symlink trailing-slash behavior");
  const { runtimeDir } = getBundle();
  const base = mkTmp("f4-slash");
  const realTarget = path.join(base, "real-rt");
  fs.mkdirSync(realTarget, { mode: 0o700 });
  const sym = path.join(base, "sym-rt");
  fs.symlinkSync(realTarget, sym, "dir");

  const saved = process.env.C80_RUNTIME_DIR;
  try {
    process.env.C80_RUNTIME_DIR = `${sym}/`;
    assert.throws(
      () => runtimeDir(),
      /symlink|unsafe|not a.*dir/i,
      "runtimeDir() must reject symlinked C80_RUNTIME_DIR with trailing '/'"
    );
  } finally {
    if (saved === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = saved;
  }
});

// ===========================================================================
// F5a [HIGH]: DiskSync misses tsconfig.json edits made between c80 warm and first query.
// ===========================================================================
test("F5a: DiskSync detects tsconfig.json edit made after c80 warm before the first query", async () => {
  const proj = mkTmp("f5a-warm-manifest");
  const rt = mkRuntime("f5a-warm-manifest");
  daemons.push({ root: proj, runtimeDir: rt });
  linkTs(proj);
  fs.mkdirSync(path.join(proj, "src"), { recursive: true });
  fs.mkdirSync(path.join(proj, "extra"), { recursive: true });
  const tsconfig = path.join(proj, "tsconfig.json");
  fs.writeFileSync(tsconfig, JSON.stringify({ include: ["src"] }) + "\n");
  fs.writeFileSync(path.join(proj, "src", "a.ts"), "export interface A { a: number; }\n");
  fs.writeFileSync(path.join(proj, "extra", "b.ts"), "export interface ExtraAfterWarm { b: string; }\n");

  const warm = JSON.parse(runCli(["warm", "--root", proj, "--lang", "typescript", "--json"], { cwd: proj, runtimeDir: rt }).stdout);
  livePids.add(warm.result.pid);
  const sock = warm.result.socketPath;

  try {
    for (let i = 0; i < 40; i++) {
      const st = await rpc(sock, "status");
      if (st.extractors.some((e) => e.state === "ready")) break;
      await sleep(50);
    }
    // Edit tsconfig BEFORE any query has called disk.sync().
    fs.writeFileSync(tsconfig, JSON.stringify({ include: ["src", "extra"] }) + "\n");
    const found = await rpc(sock, "resolveType", { projectRoot: proj, languageId: "typescript", name: "ExtraAfterWarm" });
    assert.ok(
      found && found.uri && found.uri.includes("extra/b.ts"),
      `tsconfig edit after warm and before first query must restart TS extractor, got ${JSON.stringify(found)}`
    );
  } finally {
    stopNow(proj, rt);
  }
});

// ===========================================================================
// F5b [HIGH]: DiskSync polyglot manifestCache signal stealing across languages.
// ===========================================================================
test("F5b: DiskSync manifestCache must not let a Python query swallow a tsconfig.json invalidation for TypeScript", async () => {
  const poly = mkTmp("f5b-poly-manifest");
  const rt = mkRuntime("f5b-poly-manifest");
  daemons.push({ root: poly, runtimeDir: rt });
  linkTs(poly);
  fs.mkdirSync(path.join(poly, "src"), { recursive: true });
  fs.mkdirSync(path.join(poly, "extra"), { recursive: true });
  const tsconfig = path.join(poly, "tsconfig.json");
  fs.writeFileSync(tsconfig, JSON.stringify({ include: ["src"] }) + "\n");
  fs.writeFileSync(path.join(poly, "pyproject.toml"), '[project]\nname = "poly"\n');
  fs.writeFileSync(path.join(poly, "src", "a.ts"), "export interface A { a: number; }\n");
  fs.writeFileSync(path.join(poly, "extra", "b.ts"), "export interface PolyExtra { b: number; }\n");
  const pyFile = path.join(poly, "src", "m.py");
  fs.writeFileSync(pyFile, "class PyModel:\n    x: int = 1\n");

  const warm = JSON.parse(runCli(["warm", "--root", poly, "--json"], { cwd: poly, runtimeDir: rt }).stdout);
  livePids.add(warm.result.pid);
  const sock = warm.result.socketPath;

  try {
    assert.strictEqual(
      await rpc(sock, "resolveType", { projectRoot: poly, languageId: "typescript", name: "PolyExtra" }),
      null
    );
    await rpc(sock, "symbols", { projectRoot: poly, languageId: "python", uri: pathToFileURL(pyFile).href });

    // Edit tsconfig.json, query Python first, then query TypeScript.
    fs.writeFileSync(tsconfig, JSON.stringify({ include: ["src", "extra"] }) + "\n");
    await rpc(sock, "symbols", { projectRoot: poly, languageId: "python", uri: pathToFileURL(pyFile).href });
    const after = await rpc(sock, "resolveType", { projectRoot: poly, languageId: "typescript", name: "PolyExtra" });
    assert.ok(
      after && after.uri && after.uri.includes("extra/b.ts"),
      `Python query must not swallow tsconfig.json invalidation for TS; got ${JSON.stringify(after)}`
    );
  } finally {
    stopNow(poly, rt);
  }
});

// ===========================================================================
// F6 [HIGH]: Symlinked file:// URI permanently poisons TS resolveType.
// ===========================================================================
test("F6: symbols with a symlinked file:// URI must not poison TS resolveType with duplicate files", async () => {
  const base = mkTmp("f6-sym-uri");
  const rt = mkRuntime("f6-sym-uri");
  const repo = path.join(base, "real-repo");
  const pkg = path.join(repo, "pkg");
  const src = path.join(pkg, "src");
  fs.mkdirSync(src, { recursive: true });
  linkTs(repo);
  fs.writeFileSync(path.join(pkg, "tsconfig.json"), JSON.stringify({ include: ["src"] }) + "\n");
  const realFile = path.join(src, "real.ts");
  fs.writeFileSync(realFile, "export interface RealSym { r: number; }\n");
  const symRepo = path.join(base, "sym-repo");
  fs.symlinkSync(repo, symRepo, "dir");
  daemons.push({ root: repo, runtimeDir: rt });

  const warm = JSON.parse(runCli(["warm", "--root", repo, "--json"], { cwd: repo, runtimeDir: rt }).stdout);
  livePids.add(warm.result.pid);
  const sock = warm.result.socketPath;

  try {
    const before = await rpc(sock, "resolveType", { uri: pathToFileURL(realFile).href, name: "RealSym" });
    assert.ok(before && before.uri, "precondition: RealSym resolves before symlink symbols call");

    await rpc(sock, "symbols", { uri: pathToFileURL(path.join(symRepo, "pkg", "src", "real.ts")).href });

    const after = await rpc(sock, "resolveType", { uri: pathToFileURL(realFile).href, name: "RealSym" });
    assert.ok(
      after && after.uri,
      `RealSym must still resolve after querying symbols via a symlinked file:// URI, got ${JSON.stringify(after)}`
    );
  } finally {
    stopNow(repo, rt);
  }
});

// ===========================================================================
// F7 [HIGH]: Stdio LSP extractors crash host with uncaught EPIPE when child
// emits a server-to-client request immediately before exiting.
// ===========================================================================
test("F7: stdio LSP child exiting right after a server-to-client request must not crash host with uncaught EPIPE", () => {
  const tmp = mkTmp("f7-epipe");
  const fakeGopls = path.join(tmp, "gopls");
  fs.writeFileSync(
    fakeGopls,
    `#!${NODE}
const fs = require("fs");
const sendSync = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  fs.writeSync(1, Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n"), body]));
};
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) break;
    const len = Number(/Content-Length:\\s*(\\d+)/i.exec(buf.slice(0, sep).toString("ascii"))[1]);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.slice(sep + 4 + len);
    if (msg.method === "initialize") sendSync({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    else if (msg.method === "initialized") {
      setTimeout(() => {
        fs.closeSync(0);
        sendSync({ jsonrpc: "2.0", id: 99, method: "workspace/configuration", params: { items: [{}] } });
        process.exit(1);
      }, 20);
    }
  }
});
`,
    { mode: 0o755 }
  );

  const probe = path.join(tmp, "probe.cjs");
  const bundleTag = `adv-f7-${process.pid}`;
  fs.writeFileSync(
    probe,
    `
const { bundleCore } = require(${JSON.stringify(path.join(REPO, "test", ".blind-util.cjs"))});
const b = bundleCore(${JSON.stringify(bundleTag)}, 'export { GoLspExtractor } from "../src/core/goLspExtractor";');
(async () => {
  try {
    const ex = await b.mod.GoLspExtractor.start({ projectRoot: ${JSON.stringify(tmp)}, goplsPath: ${JSON.stringify(fakeGopls)} });
    await new Promise(r => setTimeout(r, 200));
    process.stdout.write("ALIVE=" + ex.isAlive() + "\\n");
  } finally {
    b.cleanup();
  }
})();
`
  );

  try {
    const res = spawnSync(NODE, [probe], { encoding: "utf8", timeout: 10000 });
    assert.strictEqual(
      res.status,
      0,
      `host process must survive child exit + server request without uncaught EPIPE; status=${res.status} stderr=${res.stderr}`
    );
    assert.match(res.stdout, /ALIVE=false/);
  } finally {
    fs.rmSync(path.join(REPO, "test", `.${bundleTag}.bundle.cjs`), { force: true });
    fs.rmSync(path.join(REPO, "test", `.${bundleTag}.entry.ts`), { force: true });
  }
});

// ===========================================================================
// F8 [MEDIUM]: acquireLock() leaks .stale.* tomb dir on failed restore and
// deletes a live starter's lock dir between pid and owner writes.
// ===========================================================================
test("F8: acquireLock() must clean up tomb on failed restore and must not delete a live pid-only lock", async () => {
  const tmp = mkTmp("f8-lock");
  const rt = mkRuntime("f8-lock");

  // Part A: tomb leak when renameSync(tomb, lockPath) fails because another starter recreated lockPath.
  const rootA = path.join(tmp, "tomb-leak");
  fs.mkdirSync(rootA);
  const keyA = repoKey(rootA);
  const lockA = path.join(rt, `${keyA}.lock`);
  fs.mkdirSync(lockA, { mode: 0o700 });
  fs.writeFileSync(path.join(lockA, "pid"), "999999");
  fs.writeFileSync(path.join(lockA, "owner"), "dead-owner");

  const hookA = path.join(tmp, "hookA.cjs");
  fs.writeFileSync(
    hookA,
    `
const fs = require("fs");
const path = require("path");
const origRename = fs.renameSync;
let done = false;
fs.renameSync = function(src, dst) {
  if (!done && String(src).endsWith(".lock") && String(dst).includes(".stale.")) {
    done = true;
    fs.writeFileSync(path.join(src, "pid"), String(process.ppid));
    fs.writeFileSync(path.join(src, "owner"), "live-starter-B");
    const r = origRename.call(this, src, dst);
    fs.mkdirSync(src, { mode: 0o700 });
    fs.writeFileSync(path.join(src, "pid"), String(process.ppid));
    fs.writeFileSync(path.join(src, "owner"), "live-starter-C");
    return r;
  }
  return origRename.call(this, src, dst);
};
`
  );

  const childA = spawn(NODE, ["-r", hookA, DAEMON, rootA], {
    cwd: path.join(REPO, "dist"),
    env: { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "1000" },
    stdio: "ignore",
  });
  livePids.add(childA.pid);
  try {
    await sleep(500);
    const tombs = fs.readdirSync(rt).filter((n) => n.startsWith(`${keyA}.lock.stale.`));
    assert.strictEqual(tombs.length, 0, `failed tomb restore must not leak stale tomb dirs: ${JSON.stringify(tombs)}`);
  } finally {
    try { childA.kill("SIGKILL"); } catch {}
  }

  // Part B: evictor must not delete a lock recreated by a live starter that wrote pid but not owner yet.
  const rootB = path.join(tmp, "live-no-owner");
  fs.mkdirSync(rootB);
  const keyB = repoKey(rootB);
  const lockB = path.join(rt, `${keyB}.lock`);
  fs.mkdirSync(lockB, { mode: 0o700 });
  fs.writeFileSync(path.join(lockB, "pid"), "999999");
  fs.writeFileSync(path.join(lockB, "owner"), "dead-owner");

  const hookB = path.join(tmp, "hookB.cjs");
  fs.writeFileSync(
    hookB,
    `
const fs = require("fs");
const path = require("path");
const origRename = fs.renameSync;
let done = false;
fs.renameSync = function(src, dst) {
  if (!done && String(src).endsWith(".lock") && String(dst).includes(".stale.")) {
    done = true;
    fs.rmSync(src, { recursive: true, force: true });
    fs.mkdirSync(src, { mode: 0o700 });
    fs.writeFileSync(path.join(src, "pid"), String(process.ppid));
    return origRename.call(this, src, dst);
  }
  return origRename.call(this, src, dst);
};
`
  );

  const childB = spawn(NODE, ["-r", hookB, DAEMON, rootB], {
    cwd: path.join(REPO, "dist"),
    env: { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "60000" },
    stdio: "ignore",
  });
  livePids.add(childB.pid);
  try {
    await sleep(500);
    const lockPid = fs.existsSync(path.join(lockB, "pid"))
      ? Number(fs.readFileSync(path.join(lockB, "pid"), "utf8").trim())
      : undefined;
    assert.notStrictEqual(
      lockPid,
      childB.pid,
      "evictor must not delete and steal a live starter's lock between pid and owner writes"
    );
  } finally {
    try { childB.kill("SIGKILL"); } catch {}
    stopNow(rootB, rt);
  }
});

// ===========================================================================
// F9 [MEDIUM]: ProjectPool async dispose() clobbers freshly started entry.handle.
// ===========================================================================
test("F9: ProjectPool.waitReady async dispose() must not clobber a concurrent replacement handle", async () => {
  const { ProjectPool } = getBundle();
  const root = mkTmp("f9-clobber");
  const pool = new ProjectPool();

  let startCount = 0;
  let h1Disposing = false;
  const disposed = [];
  pool.start = async (kind, projectRoot) => {
    const id = ++startCount;
    let alive = true;
    return {
      languageId: kind,
      projectRoot,
      id,
      healthy: () => alive,
      whenReady: async () => {
        if (id === 1) {
          await sleep(10);
          alive = false;
          throw new Error("spawn 1 crashed");
        }
        await sleep(5);
      },
      trackedUris: async () => [],
      ensureOpen: async () => {},
      applyEdit: async () => {},
      closeDocument: async () => {},
      documentSymbols: async () => [],
      resolveType: async () => undefined,
      dispose: async () => {
        disposed.push(id);
        if (id === 1 && !h1Disposing) {
          h1Disposing = true;
          await sleep(80);
        }
        alive = false;
      },
    };
  };

  try {
    const w1 = pool.waitReady(root, "rust", 5000).catch((e) => e);
    await sleep(25);
    const w2 = pool.waitReady(root, "rust", 5000);
    const [r1, r2] = await Promise.all([w1, w2]);
    assert.ok(r1 instanceof Error, "first waiter rejects");
    assert.strictEqual(r2, true, "second waiter recovers with handle #2");
    await sleep(100);
    const h = await pool.get(root, "rust");
    assert.strictEqual(
      h.id,
      2,
      `handle #2 must remain active and not be clobbered/orphaned by handle #1's async dispose (got handle #${h.id}, starts=${startCount})`
    );
  } finally {
    await pool.dispose();
  }
});

// ===========================================================================
// F10 [MEDIUM]: TsLsExtractor.currentFileNames() microtask cache walks disk on
// nearly every async call (10/11) and misses same-tick synchronous file creation.
// ===========================================================================
test("F10: TsLsExtractor.currentFileNames() catches same-tick file create and avoids redundant walks across unchanged awaits", async () => {
  const { TsLsExtractor } = getBundle();
  const realTs = require(TYPESCRIPT);
  const proj = mkTmp("f10-tsls-cache");
  const src = path.join(proj, "src");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(proj, "tsconfig.json"), JSON.stringify({ include: ["src"] }) + "\n");
  fs.writeFileSync(path.join(src, "a.ts"), "export interface Alpha { a: number; }\n");

  let parseCalls = 0;
  const wrappedTs = {
    ...realTs,
    parseJsonConfigFileContent(...args) {
      parseCalls += 1;
      return realTs.parseJsonConfigFileContent(...args);
    },
  };

  const ex = await TsLsExtractor.start({ projectRoot: proj, ts: wrappedTs });
  try {
    await ex.whenReady();

    // 1. Same-tick synchronous file create must be visible without waiting for a microtask boundary.
    const p1 = ex.resolveTypeCursorByName("Alpha");
    fs.writeFileSync(path.join(src, "b.ts"), "export interface SyncCreated { b: string; }\n");
    const p2 = ex.resolveTypeCursorByName("SyncCreated");
    const [, r2] = await Promise.all([p1, p2]);
    assert.ok(r2, "same-tick created file b.ts must be discovered by resolveTypeCursorByName");

    // 2. Repeated read-only queries with zero filesystem changes must not re-walk via parseJsonConfigFileContent on every await.
    const cursor = await ex.resolveTypeCursorByName("Alpha");
    const before = parseCalls;
    for (let i = 0; i < 10; i++) {
      await ex.hoverSurface(cursor);
      await ex.membersOfType(cursor);
    }
    const walks = parseCalls - before;
    assert.ok(
      walks <= 2,
      `20 read-only awaits with zero directory changes must not re-run parseJsonConfigFileContent 20 times (ran ${walks} times)`
    );
  } finally {
    ex.dispose();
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
