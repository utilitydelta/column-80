// Blind oracle: session-v80 Phase 1 hardening contracts
// (session-v80/goal.md, Phase 1 ONLY).
//
// Black-box only. Nothing here reads src/** internals. Tests drive the built
// `dist/c80.cjs` + `dist/c80d.cjs` binaries over CLI / NDJSON Unix sockets and
// exercise public exported class/function surfaces via `bundleCore`.
//
// Every daemon test isolates C80_RUNTIME_DIR with a real 0700 directory from
// fs.realpathSync(fs.mkdtempSync(...)), stops its daemon in finally/test.after,
// and cleans up all scratch directories and child processes.
//
// Run: SKIP_LIVE=1 node --test test/c80-v80-p1-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { spawnSync } = require("child_process");
const { pathToFileURL } = require("url");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const DAEMON = path.join(REPO, "dist", "c80d.cjs");
const NODE = process.execPath;
const TYPESCRIPT = path.join(REPO, "node_modules", "typescript");

// ---------------------------------------------------------------------------
// Scratch, daemon, and child process bookkeeping.
// ---------------------------------------------------------------------------

const scratch = [];
const daemonTargets = []; // { root, runtimeDir }
const livePids = new Set();
const pidLogFiles = [];

const mkTmp = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80v80p1-${tag}-`)));
  scratch.push(dir);
  return dir;
};

const mkRuntimeDir = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80v80p1-rt-${tag}-`)));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
  scratch.push(dir);
  return dir;
};

const canon = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const cliEnv = (runtimeDir, extra) => {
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

const parseEnvelope = (res, label) => {
  const stdout = res.stdout || "";
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    assert.fail(
      `${label}: stdout must be one JSON object; status=${res.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    assert.fail(
      `${label}: invalid JSON (${e.message}); status=${res.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
};

const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen !== -1) {
        const state = stat.slice(closeParen + 2).trim()[0];
        if (state === "Z") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
};

const waitDead = async (pid, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await sleep(30);
  }
  return !processAlive(pid);
};

const stopNow = (root, runtimeDir) => {
  try {
    runCli(["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 20000 });
  } catch {
    /* test.after kills by pid as backstop */
  }
};

const linkTs = (dir) => {
  fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  const dst = path.join(dir, "node_modules", "typescript");
  if (!fs.existsSync(dst)) {
    fs.symlinkSync(TYPESCRIPT, dst, process.platform === "win32" ? "junction" : "dir");
  }
};

// ---------------------------------------------------------------------------
// NDJSON wire client (one connection per request).
// ---------------------------------------------------------------------------

let rpcId = 1;

const rpc = (socketPath, method, params, opts = {}) => {
  const timeout = opts.timeout || 30000;
  return new Promise((resolve, reject) => {
    const id = rpcId++;
    const sock = net.createConnection(socketPath);
    let buffered = "";
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(
      () => finish(new Error(`rpc ${method} timed out after ${timeout}ms on ${socketPath}`)),
      timeout
    );

    sock.setEncoding("utf8");
    sock.on("connect", () => {
      const payload = { id, method };
      if (params !== undefined) payload.params = params;
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on("data", (chunk) => {
      buffered += chunk;
      const nl = buffered.indexOf("\n");
      if (nl === -1) return;
      const line = buffered.slice(0, nl);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        return finish(new Error(`rpc ${method}: non-JSON response (${e.message}): ${JSON.stringify(line)}`));
      }
      if (msg.id !== id) {
        return finish(new Error(`rpc ${method}: response id ${JSON.stringify(msg.id)} != ${id}`));
      }
      if (msg.ok === true) {
        return finish(null, msg.result === undefined ? null : msg.result);
      }
      const err = msg.error || {};
      return finish(
        new Error(`rpc ${method} refused: ${err.code || "unknown"}: ${err.message || JSON.stringify(msg)}`)
      );
    });
    sock.on("error", (e) => finish(new Error(`rpc ${method} socket error: ${e.message}`)));
    sock.on("close", () => {
      if (!settled) finish(new Error(`rpc ${method}: socket closed before response`));
    });
  });
};

const collectSymbolNames = (node, out = []) => {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectSymbolNames(item, out);
    return out;
  }
  if (typeof node === "object") {
    if (typeof node.name === "string") out.push(node.name);
    if (Array.isArray(node.children)) collectSymbolNames(node.children, out);
  }
  return out;
};

const findExtractor = (status, projectRoot, languageId) => {
  const list = status && Array.isArray(status.extractors) ? status.extractors : [];
  const wantRoot = canon(projectRoot);
  return list.find((e) => e && e.languageId === languageId && canon(e.projectRoot) === wantRoot) || null;
};

const waitExtractorReady = async (socketPath, projectRoot, languageId, timeoutMs = 60000) => {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  while (Date.now() < deadline) {
    lastStatus = await rpc(socketPath, "status", undefined, { timeout: 15000 });
    const ex = findExtractor(lastStatus, projectRoot, languageId);
    if (ex && ex.state === "ready") return ex;
    if (ex && ex.state === "error") {
      assert.fail(`extractor (${languageId}, ${projectRoot}) entered error state: ${JSON.stringify(ex)}`);
    }
    await sleep(150);
  }
  assert.fail(
    `extractor (${languageId}, ${projectRoot}) never reached ready within ${timeoutMs}ms; last status=${JSON.stringify(lastStatus)}`
  );
};

// ---------------------------------------------------------------------------
// Bundled public surfaces (compiled lazily once per test run, cleaned up in after).
// ---------------------------------------------------------------------------

let bundled = null;
const getBundle = () => {
  if (!bundled) {
    bundled = bundleCore(
      "c80-v80-p1-oracle",
      [
        `export { RaLspExtractor } from "../src/core/raLspClient";`,
        `export { GoLspExtractor } from "../src/core/goLspExtractor";`,
        `export { PyLspExtractor } from "../src/core/pyLspExtractor";`,
        `export { CsLspExtractor } from "../src/core/csLspExtractor";`,
        `export { TsLsExtractor } from "../src/core/tsLsExtractor";`,
        `export { ProjectPool } from "../src/cli/projectPool";`,
        `export { runtimeDir } from "../src/cli/paths";`,
      ].join("\n")
    );
  }
  return bundled.mod;
};

// ---------------------------------------------------------------------------
// Deterministic fake stdio LSP server shim.
//
// Speaks standard Content-Length framed JSON-RPC over stdio:
// - Appends its PID to FAKE_LSP_PID_LOG on startup (line number = 1-based spawn count).
// - Handles initialize, initialized, shutdown, exit, textDocument/didOpen,
//   textDocument/documentSymbol (returns symbol "Pid_<pid>"), workspace/symbol.
// - If spawnCount <= Number(FAKE_LSP_CRASH_SPAWNS || 0), exits with code 1
//   shortly after receiving `initialized` (causing whenReady() to fail).
// ---------------------------------------------------------------------------

const FAKE_LSP_SCRIPT = `#!${NODE}
const fs = require("fs");

const pidLog = process.env.FAKE_LSP_PID_LOG;
let spawnNum = 1;
if (pidLog) {
  fs.appendFileSync(pidLog, String(process.pid) + "\\n");
  try {
    spawnNum = fs.readFileSync(pidLog, "utf8").trim().split("\\n").filter(Boolean).length;
  } catch {}
}

const crashSpawns = Number(process.env.FAKE_LSP_CRASH_SPAWNS || "0");

const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "utf8");
  try {
    process.stdout.write(Buffer.concat([header, body]));
  } catch {}
};

let buf = Buffer.alloc(0);

const handleMessage = (msg) => {
  if (msg.method === "initialize" && msg.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 2,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          hoverProvider: true,
          definitionProvider: true,
          completionProvider: { triggerCharacters: ["."] },
        },
      },
    });
    return;
  }
  if (msg.method === "initialized") {
    if (crashSpawns > 0 && spawnNum <= crashSpawns) {
      setTimeout(() => process.exit(1), 25);
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "experimental/serverStatus",
      params: { health: "ok", quiescent: true },
    });
    send({
      jsonrpc: "2.0",
      method: "workspace/projectInitializationComplete",
      params: {},
    });
    return;
  }
  if (msg.method === "project/open" || msg.method === "solution/open") {
    if (!(crashSpawns > 0 && spawnNum <= crashSpawns)) {
      send({
        jsonrpc: "2.0",
        method: "workspace/projectInitializationComplete",
        params: {},
      });
    }
    return;
  }
  if (msg.method === "textDocument/didOpen" && msg.params && msg.params.textDocument) {
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: msg.params.textDocument.uri, diagnostics: [] },
    });
    return;
  }
  if (msg.method === "shutdown" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") {
    process.exit(0);
    return;
  }
  if (msg.method === "textDocument/documentSymbol" && msg.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "Pid_" + process.pid,
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
          selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
        },
      ],
    });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: [] });
  }
};

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const header = buf.slice(0, sep).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) {
      buf = buf.slice(sep + 4);
      continue;
    }
    const len = Number(m[1]);
    const total = sep + 4 + len;
    if (buf.length < total) break;
    const raw = buf.slice(sep + 4, total).toString("utf8");
    buf = buf.slice(total);
    try {
      handleMessage(JSON.parse(raw));
    } catch {}
  }
});
`;

const makeFakeLspBinDir = (tag, names) => {
  const dir = mkTmp(`fakelsp-${tag}`);
  const pidLog = path.join(dir, "pids.log");
  fs.writeFileSync(pidLog, "");
  pidLogFiles.push(pidLog);
  const paths = {};
  for (const name of names) {
    const binPath = path.join(dir, name);
    fs.writeFileSync(binPath, FAKE_LSP_SCRIPT, { mode: 0o755 });
    fs.chmodSync(binPath, 0o755);
    paths[name] = binPath;
  }
  return { dir, pidLog, paths };
};

const readPidLog = (pidLog) =>
  fs
    .readFileSync(pidLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n > 0);

const withEnvOverrides = async (overrides, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

// ===========================================================================
// 1. URI-only daemon RPC (`symbols` without `projectRoot` / `languageId`)
// ===========================================================================

test("1. URI-only daemon RPC: symbols with only { uri } resolves a POSIX TS file without stripping leading /", async () => {
  assert.ok(fs.existsSync(BIN) && fs.existsSync(DAEMON), "built dist/c80.cjs and dist/c80d.cjs must exist");
  // Place tsconfig.json in a nested package (NOT at repoRoot) so a corrupted
  // relative path from stripping leading '/' cannot accidentally fall back to
  // repoRoot and find a tsconfig there.
  const repoRoot = mkTmp("uri-only");
  const runtimeDir = mkRuntimeDir("uri-only");
  daemonTargets.push({ root: repoRoot, runtimeDir });

  linkTs(repoRoot);
  const pkgApp = path.join(repoRoot, "packages", "app");
  const srcDir = path.join(pkgApp, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(pkgApp, "tsconfig.json"), JSON.stringify({ include: ["src"] }, null, 2) + "\n");

  const alphaFile = path.join(srcDir, "alpha.ts");
  fs.writeFileSync(
    alphaFile,
    "export interface AlphaTarget { id: number; }\nexport function computeAlpha(x: number): number { return x + 1; }\n"
  );
  const peerFile = path.join(srcDir, "peer.ts");
  fs.writeFileSync(peerFile, "export interface PeerInSameProject { ok: boolean; }\n");
  const spacedFile = path.join(srcDir, "my module.ts");
  fs.writeFileSync(spacedFile, "export interface SpacedTarget { name: string; }\n");

  const warm = runCli(["warm", "--root", repoRoot, "--json"], { cwd: repoRoot, runtimeDir });
  assert.strictEqual(warm.status, 0, `warm failed: stdout=${warm.stdout} stderr=${warm.stderr}`);
  const env = parseEnvelope(warm, "warm uri-only");
  livePids.add(env.result.pid);
  const { socketPath } = env.result;

  try {
    // Deliberately send ONLY { uri } — no projectRoot, no languageId.
    const alphaSyms = await rpc(socketPath, "symbols", {
      uri: pathToFileURL(alphaFile).href,
    });
    assert.ok(alphaSyms !== null && alphaSyms !== undefined, `URI-only symbols returned null for ${alphaFile}`);
    const alphaNames = collectSymbolNames(alphaSyms);
    assert.ok(
      alphaNames.includes("AlphaTarget") && alphaNames.includes("computeAlpha"),
      `URI-only symbols must resolve AlphaTarget and computeAlpha, got ${JSON.stringify(alphaNames)}`
    );

    // Verify URI-only RPC routed to pkgApp's extractor (trackedUris >= 1) and did NOT
    // corrupt the POSIX path into a bogus extractor outside repoRoot.
    const status = await rpc(socketPath, "status");
    const foreign = (status.extractors || []).filter((e) => !canon(e.projectRoot).startsWith(repoRoot));
    assert.strictEqual(
      foreign.length,
      0,
      `URI-only RPC must not route to a foreign projectRoot outside ${repoRoot}, got ${JSON.stringify(status.extractors)}`
    );
    const pkgEx = findExtractor(status, pkgApp, "typescript");
    assert.ok(
      pkgEx && pkgEx.trackedUris >= 1,
      `URI-only symbols must track the opened URI under ${pkgApp}, got ${JSON.stringify(status.extractors)}`
    );

    // Sibling file symbol lookup anchored only by alphaFile's URI proves the real pkgApp tsconfig was loaded.
    const peerRes = await rpc(socketPath, "resolveType", {
      uri: pathToFileURL(alphaFile).href,
      name: "PeerInSameProject",
    });
    assert.ok(
      peerRes && typeof peerRes === "object" && decodeURIComponent(peerRes.uri || "").includes("/packages/app/src/peer.ts"),
      `URI-only resolveType must find sibling PeerInSameProject in pkgApp, got ${JSON.stringify(peerRes)}`
    );

    // Also verify percent-encoded paths decode properly via fileURLToPath.
    const spacedSyms = await rpc(socketPath, "symbols", {
      uri: pathToFileURL(spacedFile).href,
    });
    assert.ok(spacedSyms !== null && spacedSyms !== undefined, `URI-only symbols returned null for ${spacedFile}`);
    const spacedNames = collectSymbolNames(spacedSyms);
    assert.ok(
      spacedNames.includes("SpacedTarget"),
      `URI-only symbols for percent-encoded URI must resolve SpacedTarget, got ${JSON.stringify(spacedNames)}`
    );
  } finally {
    stopNow(repoRoot, runtimeDir);
  }
});

// ===========================================================================
// 2a. Stdio transport `isAlive()` across all four LSP extractors
// ===========================================================================

test("2a. Stdio extractors expose isAlive(): true while running, false after child exits", async () => {
  const { RaLspExtractor, GoLspExtractor, PyLspExtractor, CsLspExtractor } = getBundle();
  const fake = makeFakeLspBinDir("isalive", ["rust-analyzer", "gopls", "pyright-langserver", "dotnet"]);
  const proj = mkTmp("isalive-proj");
  const csprojPath = path.join(proj, "App.csproj");
  const fakeDll = path.join(proj, "fake.dll");
  fs.writeFileSync(csprojPath, "<Project />\n");
  fs.writeFileSync(fakeDll, "");
  fs.writeFileSync(path.join(proj, "main.py"), "def hello():\n    return 1\n");

  const cases = [
    {
      name: "RaLspExtractor",
      start: () => RaLspExtractor.start({ workspaceRoot: proj }),
    },
    {
      name: "GoLspExtractor",
      start: () => GoLspExtractor.start({ projectRoot: proj, goplsPath: fake.paths["gopls"] }),
    },
    {
      name: "PyLspExtractor",
      start: () => PyLspExtractor.start({ projectRoot: proj, serverPath: fake.paths["pyright-langserver"] }),
    },
    {
      name: "CsLspExtractor",
      start: () =>
        CsLspExtractor.start({
          projectRoot: proj,
          csproj: pathToFileURL(csprojPath).href,
          serverDll: fakeDll,
        }),
    },
  ];

  await withEnvOverrides(
    {
      PATH: `${fake.dir}${path.delimiter}${process.env.PATH || ""}`,
      FAKE_LSP_PID_LOG: fake.pidLog,
      FAKE_LSP_CRASH_SPAWNS: "0",
    },
    async () => {
      for (const row of cases) {
        const beforeCount = readPidLog(fake.pidLog).length;
        const ex = await row.start();
        try {
          assert.strictEqual(
            typeof ex.isAlive,
            "function",
            `${row.name} must expose an isAlive(): boolean method`
          );
          assert.strictEqual(
            ex.isAlive(),
            true,
            `${row.name}.isAlive() must return true while its child LSP process is running`
          );

          // Wait briefly for the spawned fake LSP to log its PID.
          let pids = readPidLog(fake.pidLog);
          const pidDeadline = Date.now() + 2000;
          while (pids.length <= beforeCount && Date.now() < pidDeadline) {
            await sleep(20);
            pids = readPidLog(fake.pidLog);
          }
          assert.ok(pids.length > beforeCount, `${row.name}: fake child PID was not recorded`);
          const childPid = pids[pids.length - 1];
          livePids.add(childPid);

          process.kill(childPid, "SIGKILL");
          const dead = await waitDead(childPid, 3000);
          assert.ok(dead, `${row.name}: killed child ${childPid} did not exit`);

          // Allow Node's child 'exit' event to fire on the parent.
          const flagDeadline = Date.now() + 2000;
          while (ex.isAlive() !== false && Date.now() < flagDeadline) {
            await sleep(25);
          }
          assert.strictEqual(
            ex.isAlive(),
            false,
            `${row.name}.isAlive() must return false after its child LSP process exits`
          );
        } finally {
          try {
            ex.dispose();
          } catch {
            /* already exited */
          }
        }
      }
    }
  );
});

// ===========================================================================
// 2b. ProjectPool crash detection + restart on dead stdio child
// ===========================================================================

test("2b. ProjectPool restarts a dead stdio extractor on the next withRead / get", async () => {
  const { ProjectPool } = getBundle();
  const fake = makeFakeLspBinDir("pool-recover", ["rust-analyzer"]);
  const proj = mkTmp("pool-recover-proj");
  fs.writeFileSync(path.join(proj, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n');
  fs.mkdirSync(path.join(proj, "src"), { recursive: true });
  const rsFile = path.join(proj, "src", "lib.rs");
  fs.writeFileSync(rsFile, "pub fn hi() -> i32 { 1 }\n");
  const rsUri = pathToFileURL(rsFile).href;

  await withEnvOverrides(
    {
      PATH: `${fake.dir}${path.delimiter}${process.env.PATH || ""}`,
      FAKE_LSP_PID_LOG: fake.pidLog,
      FAKE_LSP_CRASH_SPAWNS: "0",
    },
    async () => {
      const pool = new ProjectPool();
      try {
        const syms1 = await pool.withRead(proj, "rust", (h) => h.documentSymbols(rsUri));
        assert.strictEqual(await pool.waitReady(proj, "rust", 5000), true, "precondition: initial extractor ready");
        const names1 = collectSymbolNames(syms1);
        const pids1 = readPidLog(fake.pidLog);
        assert.strictEqual(pids1.length, 1, `expected 1 initial spawn, got ${JSON.stringify(pids1)}`);
        const pid1 = pids1[0];
        livePids.add(pid1);
        assert.ok(
          names1.includes(`Pid_${pid1}`),
          `first withRead must hit child ${pid1}, got ${JSON.stringify(names1)}`
        );

        // Kill the stdio child behind the pool's back.
        process.kill(pid1, "SIGKILL");
        const died = await waitDead(pid1, 3000);
        assert.ok(died, `child ${pid1} must be dead before recovery query`);
        await sleep(100);

        // Next withRead must detect the dead handle and start a fresh live child.
        const syms2 = await pool.withRead(proj, "rust", (h) => h.documentSymbols(rsUri));
        const names2 = collectSymbolNames(syms2);
        const pids2 = readPidLog(fake.pidLog);
        assert.ok(pids2.length >= 2, `pool must spawn a fresh child after crash; pids=${JSON.stringify(pids2)}`);
        const pid2 = pids2[pids2.length - 1];
        livePids.add(pid2);
        assert.notStrictEqual(pid2, pid1, "restarted extractor must have a new PID");
        assert.ok(
          names2.includes(`Pid_${pid2}`),
          `recovery withRead must be served by fresh child ${pid2}, got ${JSON.stringify(names2)}`
        );
      } finally {
        await pool.dispose();
      }
    }
  );
});

// ===========================================================================
// 2c. ProjectPool.waitReady honesty when whenReady() fails
// ===========================================================================

test("2c. ProjectPool.waitReady does not loop returning false as warming when whenReady fails", async () => {
  const { ProjectPool } = getBundle();

  // Case 1: Persistent whenReady failure -> must surface an error promptly,
  // never burn the whole timeout and silently return false ("warming").
  {
    const fake = makeFakeLspBinDir("waitready-perm", ["rust-analyzer"]);
    const proj = mkTmp("waitready-perm-proj");
    fs.writeFileSync(path.join(proj, "Cargo.toml"), '[package]\nname = "perm"\nversion = "0.1.0"\n');

    await withEnvOverrides(
      {
        PATH: `${fake.dir}${path.delimiter}${process.env.PATH || ""}`,
        FAKE_LSP_PID_LOG: fake.pidLog,
        FAKE_LSP_CRASH_SPAWNS: "99",
      },
      async () => {
        const pool = new ProjectPool();
        try {
          await pool.get(proj, "rust");
          const t0 = Date.now();
          let outcome;
          let caught = null;
          try {
            outcome = await pool.waitReady(proj, "rust", 4000);
          } catch (err) {
            caught = err;
          }
          const elapsed = Date.now() - t0;

          assert.ok(
            caught instanceof Error,
            `waitReady on persistently crashing LSP must reject with an Error instead of returning ${JSON.stringify(outcome)} after ${elapsed}ms`
          );
          assert.ok(
            elapsed < 3000,
            `waitReady must fail promptly on error state instead of looping for the 4000ms timeout (took ${elapsed}ms)`
          );
        } finally {
          await pool.dispose();
        }
      }
    );
  }

  // Case 2: Transient failure on spawn #1, healthy on spawn #2 -> either waitReady
  // recovers directly (returns true) or rejects & evicts so the retry returns true.
  {
    const fake = makeFakeLspBinDir("waitready-transient", ["rust-analyzer"]);
    const proj = mkTmp("waitready-transient-proj");
    fs.writeFileSync(path.join(proj, "Cargo.toml"), '[package]\nname = "trans"\nversion = "0.1.0"\n');

    await withEnvOverrides(
      {
        PATH: `${fake.dir}${path.delimiter}${process.env.PATH || ""}`,
        FAKE_LSP_PID_LOG: fake.pidLog,
        FAKE_LSP_CRASH_SPAWNS: "1",
      },
      async () => {
        const pool = new ProjectPool();
        try {
          await pool.get(proj, "rust");
          // Let spawn #1 die and enter state === "error".
          const errDeadline = Date.now() + 2000;
          let sawError = false;
          while (Date.now() < errDeadline) {
            const st = await pool.status();
            if (st.some((e) => e.languageId === "rust" && e.state === "error")) {
              sawError = true;
              break;
            }
            await sleep(25);
          }
          assert.ok(sawError, "precondition: spawn #1 must enter state === 'error' after crashing during whenReady");

          let firstReady = false;
          let firstErr = null;
          const t0 = Date.now();
          try {
            firstReady = await pool.waitReady(proj, "rust", 5000);
          } catch (err) {
            firstErr = err;
          }
          const elapsed = Date.now() - t0;

          if (firstErr) {
            // Rejected & evicted on error: a subsequent retry must recover to ready!
            assert.ok(elapsed < 3000, `error rejection must be prompt, took ${elapsed}ms`);
            const retryReady = await pool.waitReady(proj, "rust", 5000);
            assert.strictEqual(
              retryReady,
              true,
              "retry waitReady after errored extractor eviction must restart and reach ready"
            );
          } else {
            assert.strictEqual(
              firstReady,
              true,
              `waitReady after error state must not return false ('warming') after ${elapsed}ms`
            );
          }

          const pids = readPidLog(fake.pidLog);
          for (const p of pids) livePids.add(p);
          assert.ok(pids.length >= 2, `recovery must have spawned a 2nd child, pids=${JSON.stringify(pids)}`);
        } finally {
          await pool.dispose();
        }
      }
    );
  }
});

// ===========================================================================
// 3. `diskSync` + `ProjectPool` for `.tsx` / `typescriptreact`
// ===========================================================================

test("3. diskSync + ProjectPool for .tsx / typescriptreact: editing tsconfig.json increments invalidations and restarts TS extractor", async () => {
  const fixture = mkTmp("tsx-manifest");
  const runtimeDir = mkRuntimeDir("tsx-manifest");
  daemonTargets.push({ root: fixture, runtimeDir });

  const srcDir = path.join(fixture, "src");
  const extraDir = path.join(fixture, "extra");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  linkTs(fixture);

  const tsconfigPath = path.join(fixture, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify({ compilerOptions: { jsx: "preserve", strict: true }, include: ["src"] }, null, 2) + "\n"
  );

  const appTsx = path.join(srcDir, "App.tsx");
  fs.writeFileSync(
    appTsx,
    "export interface AppProps { label: string; }\nexport function App(props: AppProps) { return null; }\n"
  );
  const extraTsx = path.join(extraDir, "ExtraComp.tsx");
  fs.writeFileSync(
    extraTsx,
    "export interface ExtraWidget { count: number; }\nexport function ExtraComp(props: ExtraWidget) { return null; }\n"
  );

  const warm = runCli(["warm", "--root", fixture, "--lang", "typescript", "--json"], { cwd: fixture, runtimeDir });
  assert.strictEqual(warm.status, 0, `warm failed: stdout=${warm.stdout} stderr=${warm.stderr}`);
  const env = parseEnvelope(warm, "warm tsx");
  livePids.add(env.result.pid);
  const { socketPath } = env.result;

  try {
    await waitExtractorReady(socketPath, fixture, "typescript");

    // Query .tsx using languageId "typescriptreact".
    const appSyms = await rpc(socketPath, "symbols", {
      projectRoot: fixture,
      languageId: "typescriptreact",
      uri: pathToFileURL(appTsx).href,
    });
    assert.ok(
      collectSymbolNames(appSyms).includes("AppProps"),
      `App.tsx symbols must include AppProps, got ${JSON.stringify(appSyms)}`
    );

    // ExtraWidget lives in extra/, excluded by initial tsconfig.json.
    const beforeExtra = await rpc(socketPath, "resolveType", {
      projectRoot: fixture,
      languageId: "typescriptreact",
      name: "ExtraWidget",
    });
    assert.strictEqual(beforeExtra, null, `ExtraWidget must be null before tsconfig includes extra/, got ${JSON.stringify(beforeExtra)}`);

    const statusBefore = await rpc(socketPath, "status");
    const exBefore = findExtractor(statusBefore, fixture, "typescript");
    assert.ok(exBefore, `expected typescript extractor in status: ${JSON.stringify(statusBefore)}`);
    const invBefore = exBefore.invalidations;

    // Edit tsconfig.json to include extra/.
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify({ compilerOptions: { jsx: "preserve", strict: true }, include: ["src", "extra"] }, null, 2) + "\n"
    );

    // ONE query with languageId "typescriptreact" must invalidate AND restart the TS extractor.
    const afterExtra = await rpc(socketPath, "resolveType", {
      projectRoot: fixture,
      languageId: "typescriptreact",
      name: "ExtraWidget",
    });

    const statusAfter = await rpc(socketPath, "status");
    const exAfter = findExtractor(statusAfter, fixture, "typescript");
    assert.ok(exAfter, `expected typescript extractor after edit: ${JSON.stringify(statusAfter)}`);

    assert.ok(
      exAfter.invalidations > invBefore,
      `typescriptreact manifest edit must increment TS extractor invalidations (${invBefore} -> ${exAfter.invalidations})`
    );
    assert.ok(
      afterExtra && typeof afterExtra === "object" && decodeURIComponent(afterExtra.uri || "").includes("ExtraComp.tsx"),
      `restarted TS extractor must see ExtraWidget from newly included extra/ in one query, got ${JSON.stringify(afterExtra)}`
    );
  } finally {
    stopNow(fixture, runtimeDir);
  }
});

// ===========================================================================
// 4. Monorepo nested package `git checkout` / `.git` detection
// ===========================================================================

test("4. Monorepo nested packages: .git/HEAD and .git/index changes trigger same-size mtime-preserved re-sync on sibling packages", async () => {
  const repoRoot = mkTmp("monorepo");
  const runtimeDir = mkRuntimeDir("monorepo");
  daemonTargets.push({ root: repoRoot, runtimeDir });

  // Initialize a real git repository at <repoRoot>/.git.
  const gitInit = spawnSync("git", ["init"], { cwd: repoRoot, encoding: "utf8", timeout: 15000 });
  assert.strictEqual(gitInit.status, 0, `git init failed: ${gitInit.stderr}`);

  linkTs(repoRoot);

  const pkgApp = path.join(repoRoot, "packages", "app");
  const pkgB = path.join(repoRoot, "packages", "b");
  fs.mkdirSync(path.join(pkgApp, "src"), { recursive: true });
  fs.mkdirSync(path.join(pkgB, "src"), { recursive: true });

  fs.writeFileSync(path.join(pkgApp, "tsconfig.json"), JSON.stringify({ include: ["src"] }, null, 2) + "\n");
  fs.writeFileSync(path.join(pkgB, "tsconfig.json"), JSON.stringify({ include: ["src"] }, null, 2) + "\n");

  // Pad files above small-file unconditional hashing thresholds so same-size,
  // mtime-preserved edits rely specifically on enclosing `.git` change detection.
  const PAD = `/* ${"x".repeat(1_200_000)} */\n`;
  const APP_V1 = `${PAD}export interface AppOldSym { v: number; }\n`;
  const APP_V2 = `${PAD}export interface AppNewSym { v: number; }\n`;
  const PKGB_V1 = `${PAD}export interface PkgBOldSym { v: number; }\n`;
  const PKGB_V2 = `${PAD}export interface PkgBNewSym { v: number; }\n`;
  assert.strictEqual(Buffer.byteLength(APP_V1), Buffer.byteLength(APP_V2), "precondition: APP versions same byte length");
  assert.strictEqual(Buffer.byteLength(PKGB_V1), Buffer.byteLength(PKGB_V2), "precondition: PKGB versions same byte length");

  const appMod = path.join(pkgApp, "src", "mod.ts");
  const pkgBMod = path.join(pkgB, "src", "mod.ts");
  fs.writeFileSync(appMod, APP_V1);
  fs.writeFileSync(pkgBMod, PKGB_V1);

  // Stage & commit so .git/HEAD and .git/index both exist as real git state.
  const gitAdd = spawnSync("git", ["add", "packages"], { cwd: repoRoot, encoding: "utf8", timeout: 15000 });
  assert.strictEqual(gitAdd.status, 0, `git add failed: ${gitAdd.stderr}`);
  const gitCommit = spawnSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
    { cwd: repoRoot, encoding: "utf8", timeout: 15000 }
  );
  assert.strictEqual(gitCommit.status, 0, `git commit failed: ${gitCommit.stderr}`);

  // Pin whole-second mtime BEFORE priming statCache so Linux ns vs us truncation cannot mask the test.
  const PINNED_SEC = Math.floor(Date.now() / 1000) - 120;
  fs.utimesSync(appMod, PINNED_SEC, PINNED_SEC);
  fs.utimesSync(pkgBMod, PINNED_SEC, PINNED_SEC);
  assert.strictEqual(fs.statSync(appMod).mtimeMs, PINNED_SEC * 1000, "precondition: appMod pinned mtimeMs");
  assert.strictEqual(fs.statSync(pkgBMod).mtimeMs, PINNED_SEC * 1000, "precondition: pkgBMod pinned mtimeMs");

  const warm = runCli(["warm", "--root", repoRoot, "--json"], { cwd: repoRoot, runtimeDir });
  assert.strictEqual(warm.status, 0, `warm failed: stdout=${warm.stdout} stderr=${warm.stderr}`);
  const env = parseEnvelope(warm, "warm monorepo");
  livePids.add(env.result.pid);
  const { socketPath } = env.result;

  try {
    // Prime both nested package extractors (symbols opens/tracks mod.ts, resolveType primes lookup).
    const appSyms0 = await rpc(socketPath, "symbols", {
      projectRoot: pkgApp,
      languageId: "typescript",
      uri: pathToFileURL(appMod).href,
    });
    assert.ok(collectSymbolNames(appSyms0).includes("AppOldSym"), "precondition: AppOldSym visible in packages/app");

    const pkgBSyms0 = await rpc(socketPath, "symbols", {
      projectRoot: pkgB,
      languageId: "typescript",
      uri: pathToFileURL(pkgBMod).href,
    });
    assert.ok(collectSymbolNames(pkgBSyms0).includes("PkgBOldSym"), "precondition: PkgBOldSym visible in packages/b");

    assert.strictEqual(
      await rpc(socketPath, "resolveType", { projectRoot: pkgApp, languageId: "typescript", name: "AppNewSym" }),
      null,
      "precondition: AppNewSym absent before checkout"
    );
    assert.strictEqual(
      await rpc(socketPath, "resolveType", { projectRoot: pkgB, languageId: "typescript", name: "PkgBNewSym" }),
      null,
      "precondition: PkgBNewSym absent before checkout"
    );

    // Phase A: simulate git checkout changing .git/HEAD plus same-size mtime-preserved edits in BOTH sibling packages.
    fs.writeFileSync(appMod, APP_V2);
    fs.utimesSync(appMod, PINNED_SEC, PINNED_SEC);
    fs.writeFileSync(pkgBMod, PKGB_V2);
    fs.utimesSync(pkgBMod, PINNED_SEC, PINNED_SEC);

    assert.strictEqual(fs.statSync(appMod).size, Buffer.byteLength(APP_V1), "precondition: appMod size unchanged");
    assert.strictEqual(fs.statSync(appMod).mtimeMs, PINNED_SEC * 1000, "precondition: appMod mtimeMs unchanged");
    assert.strictEqual(fs.statSync(pkgBMod).size, Buffer.byteLength(PKGB_V1), "precondition: pkgBMod size unchanged");
    assert.strictEqual(fs.statSync(pkgBMod).mtimeMs, PINNED_SEC * 1000, "precondition: pkgBMod mtimeMs unchanged");

    const gitHead = path.join(repoRoot, ".git", "HEAD");
    fs.writeFileSync(gitHead, "ref: refs/heads/checkout-branch-2\n");

    // ONE query on packages/app must pick up AppNewSym via enclosing <repoRoot>/.git/HEAD.
    const appRes1 = await rpc(socketPath, "resolveType", {
      projectRoot: pkgApp,
      languageId: "typescript",
      name: "AppNewSym",
    });
    assert.ok(
      appRes1 && typeof appRes1 === "object" && decodeURIComponent(appRes1.uri || "").includes("/packages/app/src/mod.ts"),
      `packages/app must see AppNewSym in one query after .git/HEAD change, got ${JSON.stringify(appRes1)}`
    );

    // ONE query on sibling packages/b (WITHOUT touching .git/HEAD again) must ALSO pick up PkgBNewSym.
    const pkgBRes1 = await rpc(socketPath, "resolveType", {
      projectRoot: pkgB,
      languageId: "typescript",
      name: "PkgBNewSym",
    });
    assert.ok(
      pkgBRes1 && typeof pkgBRes1 === "object" && decodeURIComponent(pkgBRes1.uri || "").includes("/packages/b/src/mod.ts"),
      `sibling packages/b must ALSO see PkgBNewSym in one query after the same .git/HEAD change, got ${JSON.stringify(pkgBRes1)}`
    );

    // Phase B: mutate .git/index and alternate query order (packages/b first, then packages/app).
    fs.writeFileSync(pkgBMod, PKGB_V1);
    fs.utimesSync(pkgBMod, PINNED_SEC, PINNED_SEC);
    fs.writeFileSync(appMod, APP_V1);
    fs.utimesSync(appMod, PINNED_SEC, PINNED_SEC);

    const gitIndex = path.join(repoRoot, ".git", "index");
    fs.appendFileSync(gitIndex, Buffer.from("0123456789abcdef"));

    const pkgBRes2 = await rpc(socketPath, "resolveType", {
      projectRoot: pkgB,
      languageId: "typescript",
      name: "PkgBOldSym",
    });
    assert.ok(
      pkgBRes2 && typeof pkgBRes2 === "object" && decodeURIComponent(pkgBRes2.uri || "").includes("/packages/b/src/mod.ts"),
      `packages/b must see PkgBOldSym in one query after .git/index change, got ${JSON.stringify(pkgBRes2)}`
    );

    const appRes2 = await rpc(socketPath, "resolveType", {
      projectRoot: pkgApp,
      languageId: "typescript",
      name: "AppOldSym",
    });
    assert.ok(
      appRes2 && typeof appRes2 === "object" && decodeURIComponent(appRes2.uri || "").includes("/packages/app/src/mod.ts"),
      `packages/app must see AppOldSym in one query after the same .git/index change, got ${JSON.stringify(appRes2)}`
    );
  } finally {
    stopNow(repoRoot, runtimeDir);
  }
});

// ===========================================================================
// 5. Canonical repo-root daemon sharing from subdirectories
// ===========================================================================

test("5. Canonical repo-root daemon sharing: warm in subdirectory and status at repo root share one socketPath and PID", () => {
  const repoRoot = mkTmp("subdir-share");
  const runtimeDir = mkRuntimeDir("subdir-share");
  daemonTargets.push({ root: repoRoot, runtimeDir });

  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, ".git", "HEAD"), "ref: refs/heads/main\n");

  const pkgApp = path.join(repoRoot, "packages", "app");
  const pkgLib = path.join(repoRoot, "packages", "lib");
  fs.mkdirSync(pkgApp, { recursive: true });
  fs.mkdirSync(pkgLib, { recursive: true });
  daemonTargets.push({ root: pkgApp, runtimeDir });

  try {
    // Run `c80 warm` from <repoRoot>/packages/app WITHOUT --root.
    const warmSub = runCli(["warm", "--json"], { cwd: pkgApp, runtimeDir });
    assert.strictEqual(warmSub.status, 0, `warm from subdir failed: stdout=${warmSub.stdout} stderr=${warmSub.stderr}`);
    const envWarm = parseEnvelope(warmSub, "warm from packages/app");
    assert.strictEqual(envWarm.ok, true);
    const warmPid = envWarm.result.pid;
    const warmSocket = envWarm.result.socketPath;
    livePids.add(warmPid);

    // Run `c80 status` from <repoRoot> WITHOUT --root.
    const statusRoot = runCli(["status", "--json"], { cwd: repoRoot, runtimeDir });
    assert.strictEqual(statusRoot.status, 0, `status at root failed: stdout=${statusRoot.stdout} stderr=${statusRoot.stderr}`);
    const envStatusRoot = parseEnvelope(statusRoot, "status at repoRoot");
    assert.strictEqual(
      envStatusRoot.result.socketPath,
      warmSocket,
      `status from repoRoot must address the same socketPath as warm from packages/app (${envStatusRoot.result.socketPath} vs ${warmSocket})`
    );
    assert.strictEqual(
      envStatusRoot.result.running,
      true,
      "daemon warmed from packages/app must appear running when queried from repoRoot"
    );
    assert.strictEqual(
      envStatusRoot.result.pid,
      warmPid,
      `status from repoRoot must report the same daemon PID (${envStatusRoot.result.pid} vs ${warmPid})`
    );

    // Also verify sibling subdirectory and warm from repoRoot agree on the same PID/socket.
    const statusLib = runCli(["status", "--json"], { cwd: pkgLib, runtimeDir });
    assert.strictEqual(statusLib.status, 0);
    const envStatusLib = parseEnvelope(statusLib, "status from packages/lib");
    assert.strictEqual(envStatusLib.result.socketPath, warmSocket, "sibling subdir must map to the same socketPath");
    assert.strictEqual(envStatusLib.result.running, true);
    assert.strictEqual(envStatusLib.result.pid, warmPid);

    const warmRoot = runCli(["warm", "--json"], { cwd: repoRoot, runtimeDir });
    assert.strictEqual(warmRoot.status, 0);
    const envWarmRoot = parseEnvelope(warmRoot, "warm at repoRoot");
    livePids.add(envWarmRoot.result.pid);
    assert.strictEqual(envWarmRoot.result.socketPath, warmSocket);
    assert.strictEqual(envWarmRoot.result.pid, warmPid, "only one c80d daemon must be spawned for the git repo");

    // Stopping from subdirectory stops the shared repo daemon.
    const stopSub = runCli(["stop", "--json"], { cwd: pkgApp, runtimeDir });
    assert.strictEqual(stopSub.status, 0, `stop from subdir failed: ${stopSub.stderr}`);
    const afterStop = parseEnvelope(
      runCli(["status", "--json"], { cwd: repoRoot, runtimeDir }),
      "status after stop from subdir"
    );
    assert.strictEqual(afterStop.result.running, false, "stop from subdir must shut down the shared repo daemon");
  } finally {
    stopNow(repoRoot, runtimeDir);
    stopNow(pkgApp, runtimeDir);
  }
});

// ===========================================================================
// 6. `TsLsExtractor` close + reopen version stability
// ===========================================================================

test("6. TsLsExtractor: closeDocument followed immediately by openDocument(V2) never reuses stale version", async () => {
  const { TsLsExtractor } = getBundle();
  const ts = require(TYPESCRIPT);

  const proj = mkTmp("tsls-ver");
  const srcDir = path.join(proj, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(proj, "tsconfig.json"), JSON.stringify({ include: ["src"] }, null, 2) + "\n");

  const typesFile = path.join(srcDir, "types.ts");
  fs.writeFileSync(typesFile, "export interface DiskSeed { seed: number; }\n");
  const uri = pathToFileURL(typesFile).href;

  const ex = await TsLsExtractor.start({ projectRoot: proj, ts });
  try {
    await ex.whenReady();

    // Open V1 defining Alpha and resolve it so TS LanguageService caches the snapshot at the initial overlay version.
    ex.openDocument(uri, "export interface Alpha { a: number; }\n");
    const alpha1 = await ex.resolveTypeCursorByName("Alpha");
    assert.ok(alpha1, "precondition: Alpha must resolve after openDocument(V1)");
    assert.strictEqual(await ex.resolveTypeCursorByName("Beta"), undefined, "precondition: Beta absent in V1");

    // Close and IMMEDIATELY reopen with V2 (defining Beta) WITHOUT an intermediate query.
    ex.closeDocument(uri);
    ex.openDocument(uri, "export interface Beta { b: string; }\n");

    const beta = await ex.resolveTypeCursorByName("Beta");
    assert.ok(
      beta && decodeURIComponent(beta.uri || "").includes("types.ts"),
      `Beta must resolve immediately after closeDocument + openDocument(V2), got ${JSON.stringify(beta)}`
    );
    const alpha2 = await ex.resolveTypeCursorByName("Alpha");
    assert.strictEqual(
      alpha2,
      undefined,
      `Alpha must be gone after closeDocument + openDocument(V2), got ${JSON.stringify(alpha2)}`
    );

    // Repeat with applyEdit (higher version) -> closeDocument -> openDocument -> applyEdit to guard multi-step reuse.
    ex.applyEdit(uri, "export interface Gamma { g: boolean; }\n");
    assert.ok(await ex.resolveTypeCursorByName("Gamma"), "precondition: Gamma must resolve after applyEdit");
    ex.closeDocument(uri);
    ex.openDocument(uri, "export interface Delta { d: number; }\n");
    ex.applyEdit(uri, "export interface Epsilon { e: number; }\n");

    assert.ok(await ex.resolveTypeCursorByName("Epsilon"), "Epsilon must resolve after close + open + edit");
    assert.strictEqual(await ex.resolveTypeCursorByName("Gamma"), undefined, "Gamma must be gone");

    // Guard file-list caching: newly added and deleted disk files remain visible on the next query.
    const addedFile = path.join(srcDir, "added.ts");
    fs.writeFileSync(addedFile, "export interface NewlyAddedType { n: number; }\n");
    const added = await ex.resolveTypeCursorByName("NewlyAddedType");
    assert.ok(added, "newly created file on disk must be discovered on the next query");
    fs.rmSync(addedFile, { force: true });
    const afterDelete = await ex.resolveTypeCursorByName("NewlyAddedType");
    assert.strictEqual(afterDelete, undefined, "deleted file on disk must disappear on the next query");
  } finally {
    ex.dispose();
  }
});

// ===========================================================================
// 7. Shared `/tmp` symlink / ownership safety (`paths.ts`)
// ===========================================================================

test("7. paths.runtimeDir() accepts a real owned dir and refuses a symlinked C80_RUNTIME_DIR on POSIX", async (ctx) => {
  if (process.platform === "win32") {
    return ctx.skip("POSIX symlink/uid ownership hardening applies to POSIX platforms");
  }
  const { runtimeDir } = getBundle();
  const base = mkTmp("paths-safety");
  const realTarget = path.join(base, "real-rt");
  fs.mkdirSync(realTarget, { mode: 0o700 });
  const symlinkRt = path.join(base, "symlink-rt");
  fs.symlinkSync(realTarget, symlinkRt, "dir");

  // Real owned directory succeeds.
  await withEnvOverrides({ C80_RUNTIME_DIR: realTarget }, async () => {
    const resolved = runtimeDir();
    assert.strictEqual(resolved, realTarget, "real non-symlink runtime dir must be accepted");
    const mode = fs.lstatSync(resolved).mode & 0o777;
    assert.strictEqual(mode, 0o700, `runtimeDir must keep 0700 mode, got 0o${mode.toString(8)}`);
  });

  // Symlinked runtime dir must be refused loudly.
  await withEnvOverrides({ C80_RUNTIME_DIR: symlinkRt }, async () => {
    assert.throws(
      () => runtimeDir(),
      (err) => {
        assert.ok(err instanceof Error, `expected an Error, got ${err}`);
        assert.match(
          err.message,
          /symlink|symbolic|owner|uid|unsafe|not a.*dir|refus/i,
          `error should explain symlink/ownership refusal, got: ${err.message}`
        );
        return true;
      },
      "runtimeDir() must refuse a symlinked C80_RUNTIME_DIR"
    );
  });
});

// ===========================================================================
// Global cleanup backstop: stop daemons, SIGKILL stragglers, clean bundle & scratch.
// ===========================================================================

test.after(async () => {
  for (const { root, runtimeDir } of daemonTargets) {
    stopNow(root, runtimeDir);
  }
  for (const pidLog of pidLogFiles) {
    try {
      for (const pid of readPidLog(pidLog)) livePids.add(pid);
    } catch {
      /* ignore */
    }
  }
  for (const pid of livePids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already dead */
    }
  }
  if (bundled) {
    try {
      bundled.cleanup();
    } catch {
      /* ignore */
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
