"use strict";

// Blind Oracle contract tests for session-v84 Phase 1:
//   1. scripts/stage-cli-pkg.mjs zero-vscode module-import guard
//   2. src/cli/roslynDiscovery.ts (resolveDotnetBin, resolveRoslynServer,
//      discoverCSharpWorkspace, checkCSharpRestoreHealth)
//   3. src/core/csLspExtractor.ts backward compatibility, CallHierarchyCapable,
//      workspaceSymbols, and lazyOpen discipline
//   4. c80d + ProjectPool + DiskSync + verify --remediate C# wiring (lifecycle,
//      toolchain-missing refusal, manifest-edit restart, RW-lock discipline)
//
// Black-box only. Bound strictly to session-v84/goal.md (Invariants, Hard
// Constraints, Frozen Wire & CLI Contract Sections 1 & 2, Phase 1 deliverables)
// and public module/CLI facades.
//
// Isolation: every daemon/LSP test creates a fresh 0700 C80_RUNTIME_DIR (< 100
// byte socket path), pins C80_IDLE_MS=600000, stops c80d in finally + after,
// verifies zero orphan processes, and cleans up temp dirs and cs-lsp-log-* dirs.
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p1-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const ROSLYN_INSTALL_CMD = "dotnet tool install --global roslyn-language-server --prerelease";

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated temp/runtime dirs, daemons, PIDs, and logs.
// ---------------------------------------------------------------------------

const tempDirs = [];
const bundleCleanups = [];
const trackedDaemons = []; // { root, runtimeDir }
const trackedPids = new Set();
const trackedLogDirs = new Set();
const preExistingCsLogDirs = new Set(listCsLspLogDirs());

function listCsLspLogDirs() {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("cs-lsp-log-"))
      .map((name) => path.join(os.tmpdir(), name));
  } catch {
    return [];
  }
}

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c84p1-rt-") {
  const dir = mkTempDir(prefix);
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // best effort
  }
  assert.ok(
    path.join(dir, "0".repeat(32) + ".sock").length < 100,
    `socket path under ${dir} must stay < 100 bytes for macOS/Linux parity`
  );
  return dir;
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
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

function hasBinary(name) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, process.platform === "win32" ? `${name}.exe` : name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

function detectHostDotnetTfm() {
  const res = spawnSync("dotnet", ["--list-sdks"], { encoding: "utf8", timeout: 15000 });
  if (res.status !== 0) return "net8.0";
  let bestMajor = 8;
  for (const line of (res.stdout || "").split(/\r?\n/)) {
    const m = /^\s*(\d+)\.\d+\.\d+/.exec(line);
    if (m) {
      const maj = Number(m[1]);
      if (maj > bestMajor) bestMajor = maj;
    }
  }
  return `net${bestMajor}.0`;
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

async function waitDead(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(30);
  }
  return !isPidAlive(pid);
}

function cliEnv(runtimeDir, extra = {}) {
  return {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
    ...extra,
  };
}

function runC80Sync(args, { cwd = REPO_ROOT, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env: cliEnv(runtimeDir, envExtra),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function runC80Async(args, { cwd = REPO_ROOT, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: cliEnv(runtimeDir, envExtra),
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
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function parseEnvelope(res, label) {
  const trimmed = (res.stdout || "").trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    assert.fail(
      `${label}: stdout must be one JSON object; status=${res.status} stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    assert.fail(
      `${label}: invalid JSON (${err.message}); status=${res.status} stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
}

function stopDaemonSync(root, runtimeDir, envExtra = {}) {
  try {
    runC80Sync(["stop", "--root", root, "--json"], {
      cwd: fs.existsSync(root) ? root : os.tmpdir(),
      runtimeDir,
      envExtra,
      timeoutMs: 20000,
    });
  } catch {
    // best effort; test.after kills any surviving tracked PIDs
  }
}

let nextRpcId = 1;
function rpcRaw(socketPath, method, params, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++;
    const sock = net.createConnection(socketPath);
    let buf = "";
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`RPC ${method} timed out after ${timeoutMs}ms`)), timeoutMs);
    sock.on("error", (err) => finish(err));
    sock.on("connect", () => {
      const payload = params === undefined ? { id, method } : { id, method, params };
      sock.write(JSON.stringify(payload) + "\n");
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const msg = JSON.parse(buf.slice(0, nl));
        finish(null, msg);
      } catch (err) {
        finish(err);
      }
    });
  });
}

async function rpcOk(socketPath, method, params, timeoutMs = 30000) {
  const res = await rpcRaw(socketPath, method, params, timeoutMs);
  assert.strictEqual(res.ok, true, `RPC ${method} failed: ${JSON.stringify(res)}`);
  return res.result;
}

function assertRefusalMessage(message, context) {
  assert.strictEqual(typeof message, "string", `${context}: refusal message must be a string`);
  assert.ok(
    message.includes(ROSLYN_INSTALL_CMD),
    `${context}: refusal message must name "${ROSLYN_INSTALL_CMD}"; got: ${JSON.stringify(message)}`
  );
  assert.ok(
    message.includes("C80_ROSLYN_BIN"),
    `${context}: refusal message must name C80_ROSLYN_BIN; got: ${JSON.stringify(message)}`
  );
  assert.ok(
    message.includes("C80_ROSLYN_DLL"),
    `${context}: refusal message must name C80_ROSLYN_DLL; got: ${JSON.stringify(message)}`
  );
}

async function withEnvOverrides(overrides, fn) {
  const saved = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// ---------------------------------------------------------------------------
// Virtual fsProbe helper for cross-platform roslynDiscovery tests.
// ---------------------------------------------------------------------------

function normalizeVirtualPath(p, platform) {
  let s = String(p).replace(/\\/g, "/");
  s = s.replace(/\/+/g, "/");
  if (s.length > 1 && s.endsWith("/") && !(platform === "win32" && /^[A-Za-z]:\/$/.test(s))) {
    s = s.slice(0, -1);
  }
  return platform === "win32" ? s.toLowerCase() : s;
}

function makeFsProbe({ files = [], dirs = [] }, platform = "linux") {
  const fileSet = new Set();
  const dirSet = new Set();
  // Map normalized parent dir -> Map(normalizedEntry -> originalEntryName)
  const children = new Map();

  const registerDirAndParents = (rawDir) => {
    const rawSlashes = String(rawDir).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
    const parts = rawSlashes.split("/").filter(Boolean);
    const leadingSlash = rawSlashes.startsWith("/");
    let acc = leadingSlash ? "" : "";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const prev = i === 0 ? (leadingSlash ? "/" : "") : acc;
      acc = i === 0 ? (leadingSlash ? `/${part}` : part) : `${acc}/${part}`;
      dirSet.add(normalizeVirtualPath(acc, platform));
      if (prev) {
        const pKey = normalizeVirtualPath(prev, platform);
        if (!children.has(pKey)) children.set(pKey, new Map());
        const eKey = platform === "win32" ? part.toLowerCase() : part;
        if (!children.get(pKey).has(eKey)) children.get(pKey).set(eKey, part);
      }
    }
  };

  for (const d of dirs) registerDirAndParents(d);
  for (const f of files) {
    const norm = normalizeVirtualPath(f, platform);
    fileSet.add(norm);
    const rawSlashes = String(f).replace(/\\/g, "/").replace(/\/+/g, "/");
    const lastSlash = rawSlashes.lastIndexOf("/");
    if (lastSlash > 0) {
      const parentRaw = rawSlashes.slice(0, lastSlash);
      const base = rawSlashes.slice(lastSlash + 1);
      registerDirAndParents(parentRaw);
      const pKey = normalizeVirtualPath(parentRaw, platform);
      if (!children.has(pKey)) children.set(pKey, new Map());
      const eKey = platform === "win32" ? base.toLowerCase() : base;
      children.get(pKey).set(eKey, base);
    }
  }

  return {
    existsSync(p) {
      const k = normalizeVirtualPath(p, platform);
      return fileSet.has(k) || dirSet.has(k);
    },
    isFileSync(p) {
      return fileSet.has(normalizeVirtualPath(p, platform));
    },
    readdirSync(p) {
      const k = normalizeVirtualPath(p, platform);
      if (!dirSet.has(k)) {
        const err = new Error(`ENOENT: no such file or directory, scandir '${p}'`);
        err.code = "ENOENT";
        throw err;
      }
      const m = children.get(k);
      return m ? [...m.values()] : [];
    },
  };
}

function normExpectedPath(p, platform) {
  if (p === undefined) return undefined;
  return platform === "win32" ? path.win32.normalize(p) : path.posix.normalize(p);
}

// ---------------------------------------------------------------------------
// Fake Roslyn LSP server generator (executable Node script over stdio).
// ---------------------------------------------------------------------------

function readTrace(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  const raw = fs.readFileSync(tracePath, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function waitForTraceEvent(tracePath, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = readTrace(tracePath);
    const hit = events.find(predicate);
    if (hit) return hit;
    await sleep(15);
  }
  return null;
}

function captureSpawnArtifacts(tracePath) {
  const events = readTrace(tracePath);
  const pids = [];
  const logDirs = [];
  for (const ev of events) {
    if (ev.event === "spawn" || ev.event === "dotnet-spawn") {
      if (Number.isInteger(ev.pid)) {
        pids.push(ev.pid);
        trackedPids.add(ev.pid);
      }
      if (Array.isArray(ev.argv)) {
        const idx = ev.argv.indexOf("--extensionLogDirectory");
        if (idx >= 0 && typeof ev.argv[idx + 1] === "string") {
          logDirs.push(ev.argv[idx + 1]);
          trackedLogDirs.add(ev.argv[idx + 1]);
        }
      }
    }
  }
  return { pids, logDirs };
}

function writeFakeRoslynScript(scriptPath, config) {
  const cfgJson = JSON.stringify(config);
  const src = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const cfg = ${cfgJson};
const tracePath = cfg.tracePath;
const record = (ev) => {
  if (!tracePath) return;
  fs.appendFileSync(tracePath, JSON.stringify({ t: Date.now(), pid: process.pid, ...ev }) + "\\n");
};

record({ event: cfg.spawnEvent || "spawn", argv: process.argv.slice(2), cwd: process.cwd() });

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}

let inSlowRead = false;
let inSlowIncoming = false;
let buf = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx < 0) return;
    const header = buf.subarray(0, idx).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) {
      buf = buf.subarray(idx + 4);
      continue;
    }
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.subarray(idx + 4 + len);
    handle(msg);
  }
});
process.stdin.resume();

function handle(msg) {
  if (msg.method) {
    record({
      event: "rpc",
      method: msg.method,
      id: msg.id,
      params: msg.params,
      inSlowRead,
      inSlowIncoming,
    });
  } else if (msg.id !== undefined) {
    record({ event: "client-reply", id: msg.id, result: msg.result, error: msg.error });
    return;
  }

  if (msg.method === "initialize") {
    const capabilities = {
      textDocumentSync: 1,
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      completionProvider: { triggerCharacters: ["."] },
    };
    if (cfg.callHierarchyProvider !== "__OMIT__") {
      capabilities.callHierarchyProvider = cfg.callHierarchyProvider;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { capabilities } });
    return;
  }

  if (msg.method === "initialized") {
    if (cfg.sendRegisterCapability) {
      send({
        jsonrpc: "2.0",
        id: "reg-watch-1",
        method: "client/registerCapability",
        params: {
          registrations: [
            { id: "watch-cs", method: "workspace/didChangeWatchedFiles" },
          ],
        },
      });
    }
    return;
  }

  if (msg.method === "solution/open" || msg.method === "project/open") {
    send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    return;
  }

  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }

  if (msg.method === "exit") {
    process.exit(0);
  }

  if (msg.method === "workspace/symbol") {
    const query = msg.params?.query || "";
    const result = Array.isArray(cfg.workspaceSymbols) ? cfg.workspaceSymbols : [];
    if (cfg.slowWorkspaceSymbolQuery && query === cfg.slowWorkspaceSymbolQuery) {
      inSlowRead = true;
      record({ event: "slow-read-start", query });
      setTimeout(() => {
        inSlowRead = false;
        record({ event: "slow-read-end", query });
        send({ jsonrpc: "2.0", id: msg.id, result });
      }, cfg.slowDelayMs || 400);
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }

  if (msg.method === "textDocument/documentSymbol") {
    const uri = msg.params?.textDocument?.uri || "";
    const byUri = cfg.documentSymbolsByUri || {};
    const result = byUri[uri] || cfg.defaultDocumentSymbols || [
      {
        name: "Pid_" + process.pid,
        kind: 5,
        range: { start: { line: 0, character: 0 }, end: { line: 4, character: 1 } },
        selectionRange: { start: { line: 0, character: 13 }, end: { line: 0, character: 20 } },
        children: [
          {
            name: "Ping() : int",
            kind: 6,
            range: { start: { line: 2, character: 4 }, end: { line: 2, character: 30 } },
            selectionRange: { start: { line: 2, character: 15 }, end: { line: 2, character: 19 } },
          },
        ],
      },
    ];
    send({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }

  if (msg.method === "textDocument/hover") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: cfg.hoverResult || {
        contents: { kind: "plaintext", value: "class Demo.Widget" },
      },
    });
    return;
  }

  if (msg.method === "textDocument/definition") {
    const uri = msg.params?.textDocument?.uri;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: cfg.definitionResult || [
        {
          uri,
          range: { start: { line: 1, character: 13 }, end: { line: 1, character: 19 } },
        },
      ],
    });
    return;
  }

  if (msg.method === "textDocument/completion") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        isIncomplete: false,
        items: cfg.completionItems || [
          { label: "ComputeTotal", kind: 2, detail: "int Order.ComputeTotal(int tax)" },
        ],
      },
    });
    return;
  }

  if (msg.method === "textDocument/references") {
    const uri = msg.params?.textDocument?.uri;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: cfg.referencesResult || [
        {
          uri,
          range: { start: { line: 2, character: 15 }, end: { line: 2, character: 19 } },
        },
      ],
    });
    return;
  }

  if (msg.method === "textDocument/prepareCallHierarchy") {
    if (cfg.prepareCallHierarchyError) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: cfg.prepareCallHierarchyError },
      });
      return;
    }
    const uri = msg.params?.textDocument?.uri;
    const item = cfg.prepareCallHierarchyItem || {
      name: "Ping",
      kind: 6,
      uri,
      range: { start: { line: 2, character: 4 }, end: { line: 2, character: 30 } },
      selectionRange: { start: { line: 2, character: 15 }, end: { line: 2, character: 19 } },
      data: cfg.opaqueData || { symbolKey: "M:Demo.Widget.Ping", projectId: "p-1", tags: [1, "x"] },
    };
    send({ jsonrpc: "2.0", id: msg.id, result: [item] });
    return;
  }

  if (msg.method === "callHierarchy/incomingCalls") {
    if (cfg.incomingCallsError) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: cfg.incomingCallsError },
      });
      return;
    }
    const item = msg.params?.item;
    const reply = {
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          from: {
            name: "Main",
            kind: 6,
            uri: item?.uri || "file:///tmp/Main.cs",
            range: { start: { line: 6, character: 4 }, end: { line: 8, character: 5 } },
            selectionRange: { start: { line: 6, character: 20 }, end: { line: 6, character: 24 } },
          },
          fromRanges: [{ start: { line: 7, character: 8 }, end: { line: 7, character: 12 } }],
        },
      ],
    };
    if (cfg.slowIncomingCallName && item?.name === cfg.slowIncomingCallName) {
      inSlowIncoming = true;
      record({ event: "slow-incoming-start", name: item.name });
      setTimeout(() => {
        inSlowIncoming = false;
        record({ event: "slow-incoming-end", name: item.name });
        send(reply);
      }, cfg.slowDelayMs || 400);
      return;
    }
    send(reply);
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  }
}
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
  return scriptPath;
}

// In-memory bidirectional fake ChildProcess for 2-arg CsLspExtractor unit tests.
function makeBidirectionalFakeProc() {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const proc = new EventEmitter();
  const writes = [];
  let inBuf = Buffer.alloc(0);

  const emitResponse = (msg) => {
    const body = Buffer.from(JSON.stringify(msg), "utf8");
    const framed = Buffer.concat([
      Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"),
      body,
    ]);
    setImmediate(() => stdout.emit("data", framed));
  };

  proc.writes = writes;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.killed = false;
  proc.exitCode = null;
  proc.kill = () => {
    proc.killed = true;
    proc.exitCode = 0;
  };
  proc.stdin = {
    write(chunk) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      writes.push(b.toString("utf8"));
      inBuf = Buffer.concat([inBuf, b]);
      for (;;) {
        const idx = inBuf.indexOf("\r\n\r\n");
        if (idx < 0) break;
        const header = inBuf.subarray(0, idx).toString("utf8");
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) {
          inBuf = inBuf.subarray(idx + 4);
          continue;
        }
        const len = Number(m[1]);
        if (inBuf.length < idx + 4 + len) break;
        const msg = JSON.parse(inBuf.subarray(idx + 4, idx + 4 + len).toString("utf8"));
        inBuf = inBuf.subarray(idx + 4 + len);
        if (msg.id !== undefined) {
          if (msg.method === "textDocument/documentSymbol") {
            emitResponse({ jsonrpc: "2.0", id: msg.id, result: [] });
          } else {
            emitResponse({ jsonrpc: "2.0", id: msg.id, result: null });
          }
        }
      }
      return true;
    },
  };
  return proc;
}

function parseFramedWrites(writes) {
  const stream = writes.join("");
  const out = [];
  const header = /Content-Length:\s*(\d+)\r\n\r\n/g;
  let m;
  while ((m = header.exec(stream)) !== null) {
    const start = header.lastIndex;
    const len = Number(m[1]);
    out.push(JSON.parse(stream.slice(start, start + len)));
    header.lastIndex = start + len;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lazy bundle loaders (via bundleCore) so missing modules fail red cleanly
// inside tests instead of crashing before test registration.
// ---------------------------------------------------------------------------

function loadBundleOnce(tag, entrySource) {
  let state;
  return () => {
    if (!state) {
      try {
        const { mod, cleanup } = bundleCore(tag, entrySource);
        bundleCleanups.push(cleanup);
        state = { ok: true, mod };
      } catch (err) {
        state = { ok: false, err };
      }
    }
    if (!state.ok) {
      assert.fail(`bundle "${tag}" failed to compile: ${state.err.message}`);
    }
    return state.mod;
  };
}

const getRoslynDiscovery = loadBundleOnce(
  "c80-v84-p1-roslyn",
  `export { resolveDotnetBin, resolveRoslynServer, discoverCSharpWorkspace, checkCSharpRestoreHealth } from "../src/cli/roslynDiscovery";\n`
);

const getCsExtractorBundle = loadBundleOnce(
  "c80-v84-p1-csextractor",
  `export { CsLspExtractor } from "../src/core/csLspExtractor";\n`
);

const getPoolBundle = loadBundleOnce(
  "c80-v84-p1-pool",
  `export { ProjectPool, languagesAtRoot, projectRootForFile, projectRootForLanguage } from "../src/cli/projectPool";\n`
);

// ---------------------------------------------------------------------------
// Global cleanup backstop: zero orphan daemons/children, zero temp/log leaks.
// ---------------------------------------------------------------------------

test.after(() => {
  for (const { root, runtimeDir } of trackedDaemons) {
    stopDaemonSync(root, runtimeDir);
  }
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
  for (const fn of bundleCleanups) {
    try {
      fn();
    } catch {
      // best effort
    }
  }
  for (const logDir of trackedLogDirs) {
    try {
      fs.rmSync(logDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  for (const logDir of listCsLspLogDirs()) {
    if (!preExistingCsLogDirs.has(logDir)) {
      try {
        fs.rmSync(logDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

// ===========================================================================
// 1. scripts/stage-cli-pkg.mjs — zero-vscode module-import guard
// ===========================================================================

test("S1a. stage-cli-pkg.mjs exports assertZeroVscodeCodeRefs and does not execute main() on import", async () => {
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import * as m from ${JSON.stringify(pathToFileURL(STAGE_SCRIPT).href)};\n` +
        `if (typeof m.assertZeroVscodeCodeRefs !== "function") process.exit(42);\n`,
    ],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 15000 }
  );
  assert.strictEqual(
    probe.status,
    0,
    `scripts/stage-cli-pkg.mjs must export assertZeroVscodeCodeRefs(bundlePath); exit=${probe.status} stdout=${JSON.stringify(probe.stdout)} stderr=${JSON.stringify(probe.stderr)}`
  );
  assert.strictEqual(
    (probe.stdout || "").trim(),
    "",
    `importing scripts/stage-cli-pkg.mjs must NOT execute main(); got stdout=${JSON.stringify(probe.stdout)}`
  );
});

test("S1b. assertZeroVscodeCodeRefs permits benign editor extension paths and strings mentioning vscode", async () => {
  const { assertZeroVscodeCodeRefs } = await import(pathToFileURL(STAGE_SCRIPT).href);
  assert.strictEqual(typeof assertZeroVscodeCodeRefs, "function");

  const dir = mkTempDir("c84p1-guard-ok-");
  const rows = [
    {
      name: "literal .vscode/extensions path",
      code: 'const d = ".vscode/extensions";\nmodule.exports = d;\n',
    },
    {
      name: "literal .vscode-server/extensions path",
      code: 'const d = ".vscode-server/extensions";\nmodule.exports = d;\n',
    },
    {
      name: "literal .cursor/extensions and .antigravity/extensions paths",
      code: 'const dirs = [".cursor/extensions", ".antigravity/extensions"];\nmodule.exports = dirs;\n',
    },
    {
      name: "full roslynDiscovery-like extension scan + comment + benign require",
      code: [
        'const path = require("node:path");',
        "// Discover ms-dotnettools.csharp under ~/.vscode/extensions or ~/.vscode-server/extensions",
        "function extensionDirs(home) {",
        '  return [',
        '    path.join(home, ".vscode", "extensions"),',
        '    path.join(home, ".vscode-server", "extensions"),',
        '    path.join(home, ".cursor", "extensions"),',
        '    path.join(home, ".antigravity", "extensions"),',
        "  ];",
        "}",
        'module.exports = { extensionDirs, hint: "VS Code C# extension" };',
        "",
      ].join("\n"),
    },
  ];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const file = path.join(dir, `ok-${i}.cjs`);
    fs.writeFileSync(file, row.code, "utf8");
    assert.doesNotThrow(
      () => assertZeroVscodeCodeRefs(file),
      `assertZeroVscodeCodeRefs must PASS on benign row "${row.name}"`
    );
  }
});

test("S1c. assertZeroVscodeCodeRefs fails loudly on any real vscode module import/load or @types/vscode reference", async () => {
  const { assertZeroVscodeCodeRefs } = await import(pathToFileURL(STAGE_SCRIPT).href);
  assert.strictEqual(typeof assertZeroVscodeCodeRefs, "function");

  const dir = mkTempDir("c84p1-guard-bad-");
  const rows = [
    { name: 'require("vscode")', code: 'const v = require("vscode");\nmodule.exports = v;\n' },
    { name: "require('vscode')", code: "const v = require('vscode');\nmodule.exports = v;\n" },
    { name: '__require("vscode")', code: 'const v = __require("vscode");\nmodule.exports = v;\n' },
    { name: 'require.resolve("vscode")', code: 'const p = require.resolve("vscode");\nmodule.exports = p;\n' },
    { name: 'from "vscode"', code: 'import { window } from "vscode";\nexport { window };\n' },
    { name: 'import * as v from "vscode"', code: 'import * as v from "vscode";\nexport { v };\n' },
    { name: 'import("vscode")', code: 'async function load() { return await import("vscode"); }\nmodule.exports = load;\n' },
    { name: 'bare import "vscode"', code: 'import "vscode";\n' },
    { name: 'require("@types/vscode")', code: 'const t = require("@types/vscode");\nmodule.exports = t;\n' },
    { name: '/// <reference types="@types/vscode" />', code: '/// <reference types="@types/vscode" />\nmodule.exports = {};\n' },
  ];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const file = path.join(dir, `bad-${i}.cjs`);
    fs.writeFileSync(file, row.code, "utf8");
    assert.throws(
      () => assertZeroVscodeCodeRefs(file),
      Error,
      `assertZeroVscodeCodeRefs must THROW on forbidden row "${row.name}"`
    );
  }
});

test("S1d. scripts/stage-cli-pkg.mjs CLI stages built dist/c80*.cjs bundles into an isolated temp dir", () => {
  const stageDir = mkTempDir("c84p1-stage-");
  const res = spawnSync(process.execPath, [STAGE_SCRIPT, "--out", stageDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.strictEqual(
    res.status,
    0,
    `stage-cli-pkg.mjs failed (exit ${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`
  );
  const tgz = fs.readdirSync(stageDir).find((f) => f.endsWith(".tgz"));
  assert.ok(tgz, `expected staged .tgz in ${stageDir}; got ${JSON.stringify(fs.readdirSync(stageDir))}`);
});

// ===========================================================================
// 2. src/cli/roslynDiscovery.ts — dotnet & Roslyn discovery, workspace, restore
// ===========================================================================

test("S2a. roslynDiscovery exports the full Phase 1 public facade", () => {
  const mod = getRoslynDiscovery();
  for (const fn of [
    "resolveDotnetBin",
    "resolveRoslynServer",
    "discoverCSharpWorkspace",
    "checkCSharpRestoreHealth",
  ]) {
    assert.strictEqual(typeof mod[fn], "function", `roslynDiscovery.${fn} must be a function`);
  }
});

test("S2b. resolveDotnetBin resolves dotnet across Linux, macOS, and Windows with strict precedence", () => {
  const { resolveDotnetBin } = getRoslynDiscovery();

  const rows = [
    {
      name: "linux: PATH beats DOTNET_ROOT, DOTNET_CLI_HOME, homeDir/.dotnet, and OS roots",
      platform: "linux",
      homeDir: "/home/alice",
      env: {
        PATH: "/custom/bin:/usr/bin",
        DOTNET_ROOT: "/opt/dotnet-root",
        DOTNET_CLI_HOME: "/srv/cli-home",
      },
      fs: {
        files: [
          "/custom/bin/dotnet",
          "/opt/dotnet-root/dotnet",
          "/srv/cli-home/.dotnet/dotnet",
          "/home/alice/.dotnet/dotnet",
          "/usr/share/dotnet/dotnet",
        ],
      },
      want: "/custom/bin/dotnet",
    },
    {
      name: "linux: DOTNET_ROOT beats DOTNET_CLI_HOME, homeDir/.dotnet, and OS roots",
      platform: "linux",
      homeDir: "/home/alice",
      env: {
        PATH: "/usr/bin",
        DOTNET_ROOT: "/opt/dotnet-root",
        DOTNET_CLI_HOME: "/srv/cli-home",
      },
      fs: {
        files: [
          "/opt/dotnet-root/dotnet",
          "/srv/cli-home/.dotnet/dotnet",
          "/home/alice/.dotnet/dotnet",
          "/usr/share/dotnet/dotnet",
        ],
      },
      want: "/opt/dotnet-root/dotnet",
    },
    {
      name: "linux: DOTNET_CLI_HOME/.dotnet beats homeDir/.dotnet and OS roots",
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "/usr/bin", DOTNET_CLI_HOME: "/srv/cli-home" },
      fs: {
        files: [
          "/srv/cli-home/.dotnet/dotnet",
          "/home/alice/.dotnet/dotnet",
          "/usr/share/dotnet/dotnet",
        ],
      },
      want: "/srv/cli-home/.dotnet/dotnet",
    },
    {
      name: "linux: homeDir/.dotnet beats /usr/share/dotnet when DOTNET_CLI_HOME unset",
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "/usr/bin" },
      fs: {
        files: ["/home/alice/.dotnet/dotnet", "/usr/share/dotnet/dotnet"],
      },
      want: "/home/alice/.dotnet/dotnet",
    },
    {
      name: "linux: falls back to /usr/share/dotnet then /usr/lib/dotnet",
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "" },
      fs: { files: ["/usr/share/dotnet/dotnet", "/usr/lib/dotnet/dotnet"] },
      want: "/usr/share/dotnet/dotnet",
    },
    {
      name: "linux: falls back to /usr/lib/dotnet when /usr/share/dotnet absent",
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "" },
      fs: { files: ["/usr/lib/dotnet/dotnet"] },
      want: "/usr/lib/dotnet/dotnet",
    },
    {
      name: "linux: skips a directory named dotnet and continues to next valid file",
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "/fake/bin" },
      fs: { dirs: ["/fake/bin/dotnet"], files: ["/usr/lib/dotnet/dotnet"] },
      want: "/usr/lib/dotnet/dotnet",
    },
    {
      name: "linux: returns undefined when dotnet is missing everywhere",
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "/usr/bin" },
      fs: { files: [] },
      want: undefined,
    },
    {
      name: "darwin: finds /usr/local/share/dotnet/dotnet",
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { PATH: "/usr/bin" },
      fs: { files: ["/usr/local/share/dotnet/dotnet"] },
      want: "/usr/local/share/dotnet/dotnet",
    },
    {
      name: "darwin: finds /opt/homebrew/opt/dotnet/libexec/dotnet",
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { PATH: "/usr/bin" },
      fs: { files: ["/opt/homebrew/opt/dotnet/libexec/dotnet"] },
      want: "/opt/homebrew/opt/dotnet/libexec/dotnet",
    },
    {
      name: "win32: splits PATH on semicolon despite drive colons and requires dotnet.exe",
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { PATH: "C:\\Tools;D:\\CustomDotnet" },
      fs: {
        files: [
          "C:\\Tools\\dotnet", // extensionless must be ignored on win32
          "D:\\CustomDotnet\\dotnet.exe",
        ],
      },
      want: "D:\\CustomDotnet\\dotnet.exe",
    },
    {
      name: "win32: resolves DOTNET_ROOT before DOTNET_ROOT(x86)",
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {
        PATH: "C:\\Tools",
        DOTNET_ROOT: "E:\\Dotnet64",
        "DOTNET_ROOT(x86)": "C:\\Program Files (x86)\\dotnet",
      },
      fs: {
        files: [
          "E:\\Dotnet64\\dotnet.exe",
          "C:\\Program Files (x86)\\dotnet\\dotnet.exe",
        ],
      },
      want: "E:\\Dotnet64\\dotnet.exe",
    },
    {
      name: "win32: resolves DOTNET_ROOT(x86) when DOTNET_ROOT absent",
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {
        PATH: "C:\\Tools",
        "DOTNET_ROOT(x86)": "C:\\Program Files (x86)\\dotnet",
      },
      fs: {
        files: [
          "C:\\Program Files (x86)\\dotnet\\dotnet.exe",
          "C:\\Program Files\\dotnet\\dotnet.exe",
        ],
      },
      want: "C:\\Program Files (x86)\\dotnet\\dotnet.exe",
    },
    {
      name: "win32: resolves homeDir\\.dotnet\\dotnet.exe",
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { PATH: "" },
      fs: {
        files: [
          "C:\\Users\\alice\\.dotnet\\dotnet.exe",
          "C:\\Program Files\\dotnet\\dotnet.exe",
        ],
      },
      want: "C:\\Users\\alice\\.dotnet\\dotnet.exe",
    },
    {
      name: "win32: resolves default C:\\Program Files\\dotnet\\dotnet.exe when ProgramFiles unset",
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { PATH: "" },
      fs: { files: ["C:\\Program Files\\dotnet\\dotnet.exe"] },
      want: "C:\\Program Files\\dotnet\\dotnet.exe",
    },
    {
      name: "win32: honors custom ProgramFiles env var",
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { PATH: "", ProgramFiles: "D:\\Programs" },
      fs: { files: ["D:\\Programs\\dotnet\\dotnet.exe"] },
      want: "D:\\Programs\\dotnet\\dotnet.exe",
    },
  ];

  for (const row of rows) {
    const probe = makeFsProbe(row.fs, row.platform);
    const got = resolveDotnetBin(row.env, row.platform, probe, row.homeDir);
    assert.strictEqual(
      normExpectedPath(got, row.platform),
      normExpectedPath(row.want, row.platform),
      `row "${row.name}": got ${JSON.stringify(got)}, want ${JSON.stringify(row.want)}`
    );
  }
});

test("S2c. resolveRoslynServer enforces precedence order across env pins, PATH, dotnet tools, and all 4 editor extension dirs", () => {
  const { resolveRoslynServer } = getRoslynDiscovery();

  const home = "/home/dev";
  const allCandidatesFs = {
    files: [
      "/pin/roslyn-bin",
      "/pin/Roslyn.dll",
      "/usr/local/bin/roslyn-language-server",
      "/srv/cli/.dotnet/tools/roslyn-language-server",
      `${home}/.dotnet/tools/roslyn-language-server`,
      `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
      "/usr/share/dotnet/dotnet",
    ],
  };

  // 1. C80_ROSLYN_BIN wins over everything.
  {
    const r = resolveRoslynServer(
      {
        C80_ROSLYN_BIN: "/pin/roslyn-bin",
        C80_ROSLYN_DLL: "/pin/Roslyn.dll",
        PATH: "/usr/local/bin",
        DOTNET_CLI_HOME: "/srv/cli",
      },
      "linux",
      makeFsProbe(allCandidatesFs, "linux"),
      home
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.kind, "bin");
    assert.strictEqual(r.serverBin, "/pin/roslyn-bin");
    assert.ok(typeof r.source === "string" && r.source.length > 0);
  }

  // 2. C80_ROSLYN_DLL wins over PATH, tools, extensions and pairs with resolved dotnetBin.
  {
    const r = resolveRoslynServer(
      {
        C80_ROSLYN_DLL: "/pin/Roslyn.dll",
        PATH: "/usr/local/bin",
        DOTNET_CLI_HOME: "/srv/cli",
      },
      "linux",
      makeFsProbe(allCandidatesFs, "linux"),
      home
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.kind, "dll");
    assert.strictEqual(r.serverDll, "/pin/Roslyn.dll");
    assert.strictEqual(r.dotnetBin, "/usr/share/dotnet/dotnet");
    assert.ok(typeof r.source === "string" && r.source.length > 0);
  }

  // 3. PATH wins over DOTNET_CLI_HOME/.dotnet/tools, homeDir/.dotnet/tools, extensions.
  {
    const r = resolveRoslynServer(
      { PATH: "/usr/local/bin", DOTNET_CLI_HOME: "/srv/cli" },
      "linux",
      makeFsProbe(allCandidatesFs, "linux"),
      home
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.kind, "bin");
    assert.strictEqual(r.serverBin, "/usr/local/bin/roslyn-language-server");
  }

  // 4. DOTNET_CLI_HOME/.dotnet/tools wins over homeDir/.dotnet/tools and extensions.
  {
    const r = resolveRoslynServer(
      { PATH: "/empty", DOTNET_CLI_HOME: "/srv/cli" },
      "linux",
      makeFsProbe(allCandidatesFs, "linux"),
      home
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.kind, "bin");
    assert.strictEqual(r.serverBin, "/srv/cli/.dotnet/tools/roslyn-language-server");
  }

  // 5. homeDir/.dotnet/tools wins over extensions.
  {
    const r = resolveRoslynServer(
      { PATH: "/empty" },
      "linux",
      makeFsProbe(allCandidatesFs, "linux"),
      home
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.kind, "bin");
    assert.strictEqual(r.serverBin, `${home}/.dotnet/tools/roslyn-language-server`);
  }

  // 6. All four editor extension directories discover native apphost (even with no dotnet) and dll (with dotnet).
  for (const extDir of [
    ".vscode/extensions",
    ".vscode-server/extensions",
    ".cursor/extensions",
    ".antigravity/extensions",
  ]) {
    const nativePath = `${home}/${extDir}/ms-dotnettools.csharp-11.10.7-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`;
    const rNative = resolveRoslynServer(
      { PATH: "" },
      "linux",
      makeFsProbe({ files: [nativePath] }, "linux"),
      home
    );
    assert.strictEqual(rNative.ok, true, `${extDir} native apphost must resolve without dotnet`);
    assert.strictEqual(rNative.kind, "bin");
    assert.strictEqual(rNative.serverBin, nativePath);

    const dllPath = `${home}/${extDir}/ms-dotnettools.csharp-2.50.3/.roslyn/Microsoft.CodeAnalysis.LanguageServer.dll`;
    const rDll = resolveRoslynServer(
      { PATH: "" },
      "linux",
      makeFsProbe({ files: [dllPath, "/usr/share/dotnet/dotnet"] }, "linux"),
      home
    );
    assert.strictEqual(rDll.ok, true, `${extDir} dll must resolve when dotnet exists`);
    assert.strictEqual(rDll.kind, "dll");
    assert.strictEqual(rDll.serverDll, dllPath);
    assert.strictEqual(rDll.dotnetBin, "/usr/share/dotnet/dotnet");
  }

  // 7. Windows (.exe on PATH, homeDir\.dotnet\tools, and extension .roslyn\*.exe / *.dll).
  {
    const winHome = "C:\\Users\\dev";
    const rPath = resolveRoslynServer(
      { PATH: "C:\\Bin;D:\\Tools" },
      "win32",
      makeFsProbe({ files: ["D:\\Tools\\roslyn-language-server.exe"] }, "win32"),
      winHome
    );
    assert.strictEqual(rPath.ok, true);
    assert.strictEqual(rPath.kind, "bin");
    assert.strictEqual(
      normExpectedPath(rPath.serverBin, "win32"),
      "D:\\Tools\\roslyn-language-server.exe"
    );

    const winExtExe = `${winHome}\\.vscode\\extensions\\ms-dotnettools.csharp-11.10.7-win32-x64\\.roslyn\\Microsoft.CodeAnalysis.LanguageServer.exe`;
    const rExt = resolveRoslynServer(
      { PATH: "" },
      "win32",
      makeFsProbe({ files: [winExtExe] }, "win32"),
      winHome
    );
    assert.strictEqual(rExt.ok, true);
    assert.strictEqual(rExt.kind, "bin");
    assert.strictEqual(normExpectedPath(rExt.serverBin, "win32"), winExtExe);
  }
});

test("S2d. resolveRoslynServer sorts editor extension versions by numeric semver descending, never lexically", () => {
  const { resolveRoslynServer } = getRoslynDiscovery();
  const home = "/home/semver";

  const rows = [
    {
      name: "major numeric: 11.10.7 beats 2.140.9 (lexical order would be inverted)",
      files: [
        `${home}/.vscode/extensions/ms-dotnettools.csharp-2.140.9-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
      ],
      wantSubstr: "ms-dotnettools.csharp-11.10.7-linux-x64",
    },
    {
      name: "prerelease tiebreak: stable 11.10.7 beats 11.10.7-preview.1",
      files: [
        `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7-preview.1/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
      ],
      wantSubstr: "ms-dotnettools.csharp-11.10.7/.roslyn",
    },
    {
      name: "minor numeric: 2.100.1 beats 2.99.9",
      files: [
        `${home}/.vscode/extensions/ms-dotnettools.csharp-2.99.9-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        `${home}/.vscode/extensions/ms-dotnettools.csharp-2.100.1-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
      ],
      wantSubstr: "ms-dotnettools.csharp-2.100.1-linux-x64",
    },
    {
      name: "patch numeric: 2.10.12 beats 2.10.2",
      files: [
        `${home}/.vscode/extensions/ms-dotnettools.csharp-2.10.2/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        `${home}/.vscode/extensions/ms-dotnettools.csharp-2.10.12/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
      ],
      wantSubstr: "ms-dotnettools.csharp-2.10.12/",
    },
    {
      name: "cross-editor highest semver: .cursor 11.10.7 beats .vscode 2.140.9",
      files: [
        `${home}/.vscode/extensions/ms-dotnettools.csharp-2.140.9-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        `${home}/.cursor/extensions/ms-dotnettools.csharp-11.10.7-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
      ],
      wantSubstr: ".cursor/extensions/ms-dotnettools.csharp-11.10.7-linux-x64",
    },
    {
      name: "ignores non-csharp extensions and empty/corrupt higher-version dirs",
      files: [
        `${home}/.vscode/extensions/ms-dotnettools.csdevkit-99.0.0/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        `${home}/.vscode/extensions/ms-dotnettools.csharp-99.0.0/README.md`,
        `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
      ],
      wantSubstr: "ms-dotnettools.csharp-11.10.7/",
    },
  ];

  for (const row of rows) {
    const r = resolveRoslynServer({ PATH: "" }, "linux", makeFsProbe({ files: row.files }, "linux"), home);
    assert.strictEqual(r.ok, true, `row "${row.name}": expected ok=true, got ${JSON.stringify(r)}`);
    assert.strictEqual(r.kind, "bin", `row "${row.name}": expected kind="bin"`);
    assert.ok(
      r.serverBin.includes(row.wantSubstr),
      `row "${row.name}": expected serverBin to include "${row.wantSubstr}", got ${JSON.stringify(r.serverBin)}`
    );
  }
});

test("S2e. resolveRoslynServer fails fast on broken env pins (no fallback) and refuses missing toolchain/dotnet", () => {
  const { resolveRoslynServer } = getRoslynDiscovery();
  const home = "/home/refuse";
  const validFallbacks = {
    files: [
      "/usr/local/bin/roslyn-language-server",
      `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
      "/usr/share/dotnet/dotnet",
    ],
    dirs: ["/a/directory-not-file"],
  };

  const rows = [
    {
      name: "C80_ROSLYN_BIN missing path does NOT fall back to PATH or editor extensions",
      env: { C80_ROSLYN_BIN: "/nonexistent/roslyn", PATH: "/usr/local/bin" },
      fs: validFallbacks,
    },
    {
      name: "C80_ROSLYN_BIN pointing to a directory does NOT fall back",
      env: { C80_ROSLYN_BIN: "/a/directory-not-file", PATH: "/usr/local/bin" },
      fs: validFallbacks,
    },
    {
      name: "C80_ROSLYN_DLL missing path does NOT fall back to PATH or editor extensions",
      env: { C80_ROSLYN_DLL: "/nonexistent/Roslyn.dll", PATH: "/usr/local/bin" },
      fs: validFallbacks,
    },
    {
      name: "C80_ROSLYN_DLL existing file refuses when resolveDotnetBin returns undefined",
      env: { C80_ROSLYN_DLL: "/pin/Roslyn.dll", PATH: "" },
      fs: { files: ["/pin/Roslyn.dll"] },
    },
    {
      name: "extension .dll only refuses when resolveDotnetBin returns undefined",
      env: { PATH: "" },
      fs: {
        files: [
          `${home}/.vscode/extensions/ms-dotnettools.csharp-2.50.0/.roslyn/Microsoft.CodeAnalysis.LanguageServer.dll`,
        ],
      },
    },
    {
      name: "no Roslyn found anywhere refuses with toolchain-missing",
      env: { PATH: "/usr/bin" },
      fs: { files: ["/usr/share/dotnet/dotnet"] },
    },
  ];

  for (const row of rows) {
    const r = resolveRoslynServer(row.env, "linux", makeFsProbe(row.fs, "linux"), home);
    assert.strictEqual(r.ok, false, `row "${row.name}": expected ok=false, got ${JSON.stringify(r)}`);
    assert.strictEqual(r.code, "toolchain-missing", `row "${row.name}": expected code="toolchain-missing"`);
    assertRefusalMessage(r.message, row.name);
  }
});

test("S2f. discoverCSharpWorkspace handles .slnx/.sln precedence, separators, unreferenced sibling fallback, multi-project, and repoRoot boundary", async (t) => {
  const { discoverCSharpWorkspace } = getRoslynDiscovery();

  await t.test("solution precedence: .slnx > .sln, dir-matching basename, shortest filename, lexicographical", () => {
    // 1. .slnx beats .sln even when .sln matches directory name and is shorter.
    const d1 = mkTempDir("c84p1-slnx-");
    const appDir1 = path.join(d1, "Atlas");
    writeFiles(appDir1, {
      "Atlas.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "src\\Core\\Core.csproj", "{1}"\nEndProject\n',
      "ZetaWorkspace.slnx": '<Solution><Project Path="src/Core/Core.csproj" /></Solution>\n',
      "src/Core/Core.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "src/Core/Foo.cs": "namespace Core; public class Foo {}\n",
    });
    const r1 = discoverCSharpWorkspace(path.join(appDir1, "src/Core/Foo.cs"), appDir1);
    assert.ok(r1, "expected workspace for .slnx");
    assert.strictEqual(r1.mode, "solution");
    assert.strictEqual(canon(r1.projectRoot), canon(appDir1));
    assert.strictEqual(canon(r1.solution), canon(path.join(appDir1, "ZetaWorkspace.slnx")));

    // 2. Directory-matching basename wins over shorter non-matching .sln.
    const d2 = mkTempDir("c84p1-sln-dirmatch-");
    const appDir2 = path.join(d2, "Atlas");
    writeFiles(appDir2, {
      "A.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "Core/Core.csproj", "{1}"\nEndProject\n',
      "Atlas.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "Core/Core.csproj", "{1}"\nEndProject\n',
      "Core/Core.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "Core/Foo.cs": "namespace Core; public class Foo {}\n",
    });
    const r2 = discoverCSharpWorkspace(path.join(appDir2, "Core/Foo.cs"), appDir2);
    assert.ok(r2);
    assert.strictEqual(r2.mode, "solution");
    assert.strictEqual(canon(r2.solution), canon(path.join(appDir2, "Atlas.sln")));

    // 3. Shortest filename tiebreak when neither matches dir name.
    const d3 = mkTempDir("c84p1-sln-short-");
    writeFiles(d3, {
      "App.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "Core/Core.csproj", "{1}"\nEndProject\n',
      "LongerSolution.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "Core/Core.csproj", "{1}"\nEndProject\n',
      "Core/Core.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "Core/Foo.cs": "namespace Core; public class Foo {}\n",
    });
    const r3 = discoverCSharpWorkspace(path.join(d3, "Core/Foo.cs"), d3);
    assert.ok(r3);
    assert.strictEqual(r3.mode, "solution");
    assert.strictEqual(canon(r3.solution), canon(path.join(d3, "App.sln")));
  });

  await t.test("Windows backslash and POSIX slash project paths + unreferenced sibling .csproj fallback", () => {
    const repo = mkTempDir("c84p1-sibling-");
    writeFiles(repo, {
      "Repo.sln": [
        "Microsoft Visual Studio Solution File, Format Version 12.00",
        'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "src\\Core\\Core.csproj", "{11111111-1111-1111-1111-111111111111}"',
        "EndProject",
        "",
      ].join("\n"),
      "src/Core/Core.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "src/Core/Core.cs": "namespace Core; public class Widget {}\n",
      "tools/Standalone/Standalone.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "tools/Standalone/Program.cs": "namespace Standalone; public class Tool {}\n",
    });

    // Referenced project -> solution mode rooted at repo.
    const refWs = discoverCSharpWorkspace(path.join(repo, "src/Core/Core.cs"), repo);
    assert.ok(refWs);
    assert.strictEqual(refWs.mode, "solution");
    assert.strictEqual(canon(refWs.projectRoot), canon(repo));
    assert.strictEqual(canon(refWs.solution), canon(path.join(repo, "Repo.sln")));
    assert.ok(
      refWs.projects.map(canon).includes(canon(path.join(repo, "src/Core/Core.csproj"))),
      `solution projects should include Core.csproj; got ${JSON.stringify(refWs.projects)}`
    );

    // Unreferenced sibling project -> projects mode rooted at Standalone dir.
    const sibWs = discoverCSharpWorkspace(path.join(repo, "tools/Standalone/Program.cs"), repo);
    assert.ok(sibWs);
    assert.strictEqual(sibWs.mode, "projects");
    assert.strictEqual(canon(sibWs.projectRoot), canon(path.join(repo, "tools/Standalone")));
    assert.strictEqual(sibWs.solution, undefined);
    assert.deepStrictEqual(
      sibWs.projects.map(canon),
      [canon(path.join(repo, "tools/Standalone/Standalone.csproj"))]
    );
  });

  await t.test("multi-project workspace without solution skips bin/, obj/, .git/, node_modules/", () => {
    const ws = mkTempDir("c84p1-multi-");
    writeFiles(ws, {
      "A/A.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "A/A.cs": "public class A {}\n",
      "B/B.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "B/B.cs": "public class B {}\n",
      "bin/Debug/IgnoredBin.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "obj/Debug/IgnoredObj.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      ".git/hooks/IgnoredGit.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "node_modules/pkg/IgnoredNm.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
    });

    const r = discoverCSharpWorkspace(ws, ws);
    assert.ok(r);
    assert.strictEqual(r.mode, "projects");
    assert.strictEqual(canon(r.projectRoot), canon(ws));
    assert.strictEqual(r.solution, undefined);
    const projs = r.projects.map(canon).sort();
    assert.deepStrictEqual(projs, [
      canon(path.join(ws, "A/A.csproj")),
      canon(path.join(ws, "B/B.csproj")),
    ]);
  });

  await t.test("walk-up is strictly bounded by repoRoot and returns undefined for non-C# dirs", () => {
    const outer = mkTempDir("c84p1-bound-");
    writeFiles(outer, {
      "Outer.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Inner", "inner\\src\\Inner.csproj", "{1}"\nEndProject\n',
      "inner/src/Inner.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />\n",
      "inner/src/Program.cs": "public class P {}\n",
      "empty/readme.txt": "no csharp here\n",
    });

    const innerRepo = path.join(outer, "inner");
    const r = discoverCSharpWorkspace(path.join(innerRepo, "src/Program.cs"), innerRepo);
    assert.ok(r);
    assert.strictEqual(r.mode, "projects", "must NOT walk above repoRoot to Outer.sln");
    assert.strictEqual(r.solution, undefined);
    assert.strictEqual(canon(r.projectRoot), canon(path.join(innerRepo, "src")));

    const emptyRepo = path.join(outer, "empty");
    const none = discoverCSharpWorkspace(path.join(emptyRepo, "readme.txt"), emptyRepo);
    assert.strictEqual(none, undefined, "non-C# repo inside outer dir must return undefined");
  });
});

test("S2g. checkCSharpRestoreHealth flags unrestored NuGet projects and never falsely flags zero-NuGet SDK projects", () => {
  const { checkCSharpRestoreHealth } = getRoslynDiscovery();
  const root = mkTempDir("c84p1-restore-");

  const nugetUnrestored = path.join(root, "Unrestored/Unrestored.csproj");
  const nugetRestored = path.join(root, "Restored/Restored.csproj");
  const zeroDep = path.join(root, "ZeroDep/ZeroDep.csproj");

  writeFiles(root, {
    "Unrestored/Unrestored.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup></Project>\n',
    "Restored/Restored.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Serilog" Version="4.0.0" /></ItemGroup></Project>\n',
    "Restored/obj/project.assets.json": '{"version": 3}\n',
    "ZeroDep/ZeroDep.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n',
  });

  // 1. Unrestored NuGet project -> restored: false, named in unrestoredProjects and warning.
  const r1 = checkCSharpRestoreHealth([nugetUnrestored]);
  assert.strictEqual(r1.restored, false);
  assert.deepStrictEqual(r1.unrestoredProjects.map(canon), [canon(nugetUnrestored)]);
  assert.ok(
    typeof r1.warning === "string" && r1.warning.includes("Unrestored.csproj"),
    `warning must name Unrestored.csproj; got ${JSON.stringify(r1.warning)}`
  );

  // 2. Restored NuGet project -> restored: true.
  const r2 = checkCSharpRestoreHealth([nugetRestored]);
  assert.strictEqual(r2.restored, true);
  assert.deepStrictEqual(r2.unrestoredProjects, []);
  assert.strictEqual(r2.warning, undefined);

  // 3. Zero-NuGet SDK project without obj/project.assets.json -> restored: true (no false positive!).
  const r3 = checkCSharpRestoreHealth([zeroDep]);
  assert.strictEqual(r3.restored, true, "zero-NuGet SDK project without obj/project.assets.json must NOT be flagged");
  assert.deepStrictEqual(r3.unrestoredProjects, []);
  assert.strictEqual(r3.warning, undefined);

  // 4. Mixed workspace flags ONLY the unrestored NuGet project.
  const r4 = checkCSharpRestoreHealth([zeroDep, nugetRestored, nugetUnrestored]);
  assert.strictEqual(r4.restored, false);
  assert.deepStrictEqual(r4.unrestoredProjects.map(canon), [canon(nugetUnrestored)]);
  assert.ok(typeof r4.warning === "string" && r4.warning.includes("Unrestored.csproj"));

  // 5. Empty list -> restored: true.
  const r5 = checkCSharpRestoreHealth([]);
  assert.strictEqual(r5.restored, true);
  assert.deepStrictEqual(r5.unrestoredProjects, []);
});

// ===========================================================================
// 3. src/core/csLspExtractor.ts — compat, Call Hierarchy, workspaceSymbols, lazyOpen
// ===========================================================================

test("S3a. CsLspExtractor 2-arg constructor remains backward-compatible and defaults lazyOpen to true", async () => {
  const { CsLspExtractor } = getCsExtractorBundle();
  const dir = mkTempDir("c84p1-cs2arg-");
  const csFile = path.join(dir, "Sample.cs");
  fs.writeFileSync(csFile, "namespace Demo;\npublic class Sample { public int Ping() => 1; }\n");
  const uri = pathToFileURL(csFile).href;

  const proc = makeBidirectionalFakeProc();
  const ex = new CsLspExtractor(proc, os.tmpdir());

  for (const method of [
    "trackedUris",
    "ensureOpen",
    "closeDocument",
    "notifyWatchedFiles",
    "supportsCallHierarchy",
    "prepareCallHierarchy",
    "incomingCalls",
    "workspaceSymbols",
  ]) {
    assert.strictEqual(typeof ex[method], "function", `CsLspExtractor.${method} must be public`);
  }

  // Default lazyOpen: true -> reading an unopened file emits textDocument/didOpen.
  await ex.documentSymbols(uri);
  const sentMethods = parseFramedWrites(proc.writes).map((m) => m.method);
  assert.ok(
    sentMethods.includes("textDocument/didOpen"),
    `2-arg CsLspExtractor must default lazyOpen=true and emit textDocument/didOpen; sent=${JSON.stringify(sentMethods)}`
  );
  assert.deepStrictEqual(ex.trackedUris(), [uri]);
});

test("S3b. CsLspExtractor.start(serverBin + solution + lazyOpen: false) spawns cleanly, advertises capabilities, sends solution/open, and emits ZERO didOpen/didChange on reads", async () => {
  const { CsLspExtractor } = getCsExtractorBundle();
  const dir = mkTempDir("c84p1-csbin-");
  const slnPath = path.join(dir, "Demo.sln");
  const csPath = path.join(dir, "Unopened.cs");
  writeFiles(dir, {
    "Demo.sln": "Microsoft Visual Studio Solution File, Format Version 12.00\n",
    "Unopened.cs": "namespace Demo;\npublic class Widget {\n    public int Ping() => 42;\n}\n",
  });
  const slnUri = pathToFileURL(slnPath).href;
  const csUri = pathToFileURL(csPath).href;

  const tracePath = path.join(dir, "roslyn-trace.jsonl");
  const fakeBin = writeFakeRoslynScript(path.join(dir, "fake-roslyn"), {
    tracePath,
    callHierarchyProvider: true,
    sendRegisterCapability: true,
    workspaceSymbols: [
      {
        name: "Widget",
        kind: 5,
        containerName: "Demo",
        location: {
          uri: csUri,
          range: { start: { line: 1, character: 13 }, end: { line: 1, character: 19 } },
        },
      },
    ],
  });

  const ex = await CsLspExtractor.start({
    projectRoot: dir,
    serverBin: fakeBin,
    solution: slnPath,
    lazyOpen: false,
  });

  let capturedLogDir;
  try {
    await ex.whenReady?.(10000);

    // Wait briefly for initialize / solution/open / registerCapability round-trip.
    await waitForTraceEvent(tracePath, (e) => e.event === "rpc" && e.method === "solution/open", 3000);
    await waitForTraceEvent(tracePath, (e) => e.event === "client-reply" && e.id === "reg-watch-1", 3000);

    const { logDirs } = captureSpawnArtifacts(tracePath);
    capturedLogDir = logDirs[0];
    const eventsBeforeReads = readTrace(tracePath);

    // 1. Spawn flags.
    const spawnEv = eventsBeforeReads.find((e) => e.event === "spawn");
    assert.ok(spawnEv, "fake server must record spawn");
    assert.ok(spawnEv.argv.includes("--stdio"), `argv must include --stdio: ${JSON.stringify(spawnEv.argv)}`);
    assert.ok(
      spawnEv.argv.includes("--logLevel") && spawnEv.argv[spawnEv.argv.indexOf("--logLevel") + 1] === "Warning",
      `argv must include --logLevel Warning: ${JSON.stringify(spawnEv.argv)}`
    );
    assert.ok(
      spawnEv.argv.includes("--extensionLogDirectory") && Boolean(capturedLogDir),
      `argv must include --extensionLogDirectory <dir>: ${JSON.stringify(spawnEv.argv)}`
    );
    assert.ok(
      !spawnEv.argv.includes("--autoLoadProjects"),
      `argv must NEVER include --autoLoadProjects: ${JSON.stringify(spawnEv.argv)}`
    );

    // 2. Initialize capabilities.
    const initEv = eventsBeforeReads.find((e) => e.event === "rpc" && e.method === "initialize");
    assert.ok(initEv, "initialize request must be sent");
    const caps = initEv.params?.capabilities || {};
    assert.deepStrictEqual(
      caps.textDocument?.callHierarchy,
      { dynamicRegistration: false },
      `initialize must advertise textDocument.callHierarchy: { dynamicRegistration: false }; got ${JSON.stringify(caps.textDocument?.callHierarchy)}`
    );
    assert.deepStrictEqual(
      caps.workspace?.didChangeWatchedFiles,
      { dynamicRegistration: true },
      `initialize must advertise workspace.didChangeWatchedFiles: { dynamicRegistration: true }; got ${JSON.stringify(caps.workspace?.didChangeWatchedFiles)}`
    );
    assert.deepStrictEqual(
      caps.textDocument?.completion?.completionItem?.documentationFormat,
      ["plaintext"],
      `initialize must advertise documentationFormat: ["plaintext"]; got ${JSON.stringify(caps.textDocument?.completion)}`
    );

    // 3. client/registerCapability answered with null.
    const regReply = eventsBeforeReads.find((e) => e.event === "client-reply" && e.id === "reg-watch-1");
    assert.ok(regReply, "client/registerCapability must receive a reply");
    assert.strictEqual(regReply.result, null);

    // 4. solution/open sent with file URI (and NOT project/open).
    const slnOpen = eventsBeforeReads.find((e) => e.event === "rpc" && e.method === "solution/open");
    assert.ok(slnOpen, "solution/open notification must be sent");
    assert.strictEqual(slnOpen.params?.solution, slnUri);
    assert.strictEqual(
      eventsBeforeReads.some((e) => e.event === "rpc" && e.method === "project/open"),
      false,
      "solution mode must NOT send project/open"
    );

    // 5. lazyOpen: false — invoke EVERY read method on an UNOPENED URI.
    const cursor = { uri: csUri, line: 2, character: 15 };
    assert.ok(
      typeof ex.hover === "function" || typeof ex.hoverSurface === "function",
      "CsLspExtractor must expose hover or hoverSurface"
    );
    if (typeof ex.hover === "function") await ex.hover(cursor);
    if (typeof ex.hoverSurface === "function") await ex.hoverSurface(cursor);
    await ex.definition(cursor);
    await ex.completeMembers(cursor);
    await ex.membersOfType(cursor);
    if (typeof ex.references === "function") await ex.references(cursor);
    await ex.documentSymbols(csUri);
    const items = await ex.prepareCallHierarchy(cursor);
    assert.strictEqual(items.length, 1);
    const incoming = await ex.incomingCalls(items[0]);
    assert.strictEqual(incoming.length, 1);
    const wsyms = await ex.workspaceSymbols("Widget");
    assert.strictEqual(wsyms.length, 1);

    const allRpcs = readTrace(tracePath).filter((e) => e.event === "rpc");
    const rpcMethods = new Set(allRpcs.map((e) => e.method));

    // Prove the reads genuinely hit the server (no vacuous short-circuit).
    for (const expectedMethod of [
      "textDocument/hover",
      "textDocument/definition",
      "textDocument/completion",
      "textDocument/documentSymbol",
      "textDocument/prepareCallHierarchy",
      "callHierarchy/incomingCalls",
      "workspace/symbol",
    ]) {
      assert.ok(
        rpcMethods.has(expectedMethod),
        `expected read method ${expectedMethod} to hit server; saw ${JSON.stringify([...rpcMethods])}`
      );
    }

    // Prove ZERO overlay mutations occurred under lazyOpen: false.
    const overlayMutations = allRpcs.filter(
      (e) => e.method === "textDocument/didOpen" || e.method === "textDocument/didChange"
    );
    assert.deepStrictEqual(
      overlayMutations,
      [],
      `lazyOpen: false must emit ZERO didOpen/didChange on reads; saw ${JSON.stringify(overlayMutations)}`
    );
    assert.deepStrictEqual(ex.trackedUris(), []);
  } finally {
    ex.dispose();
  }

  if (capturedLogDir) {
    assert.strictEqual(
      fs.existsSync(capturedLogDir),
      false,
      `CsLspExtractor.dispose() must remove extension log dir ${capturedLogDir}`
    );
  }
});

test("S3c. CsLspExtractor.start(serverDll + dotnetBin + csproj) preserves legacy signature, sends project/open, and defaults lazyOpen to true", async () => {
  const { CsLspExtractor } = getCsExtractorBundle();
  const dir = mkTempDir("c84p1-csdll-");
  const csprojPath = path.join(dir, "App.csproj");
  const csPath = path.join(dir, "Program.cs");
  const fakeDllPath = path.join(dir, "Microsoft.CodeAnalysis.LanguageServer.dll");
  writeFiles(dir, {
    "App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "Program.cs": "namespace App;\npublic class Program { public static void Main() {} }\n",
    "Microsoft.CodeAnalysis.LanguageServer.dll": "fake-dll\n",
  });
  const csprojUri = pathToFileURL(csprojPath).href;
  const csUri = pathToFileURL(csPath).href;

  // Test both filesystem path and legacy file:// URI for csproj.
  for (const row of [
    { name: "filesystem path csproj", csprojArg: csprojPath },
    { name: "legacy file:// URI csproj", csprojArg: csprojUri },
  ]) {
    const tracePath = path.join(dir, `dotnet-trace-${row.name.replace(/\W+/g, "_")}.jsonl`);
    const fakeDotnet = writeFakeRoslynScript(
      path.join(dir, `fake-dotnet-${row.name.replace(/\W+/g, "_")}`),
      {
        tracePath,
        spawnEvent: "dotnet-spawn",
        callHierarchyProvider: true,
      }
    );

    const ex = await CsLspExtractor.start({
      projectRoot: dir,
      serverDll: fakeDllPath,
      dotnetBin: fakeDotnet,
      csproj: row.csprojArg,
      // lazyOpen intentionally omitted -> must default to true
    });

    try {
      await ex.whenReady?.(10000);
      await waitForTraceEvent(tracePath, (e) => e.event === "rpc" && e.method === "project/open", 3000);
      captureSpawnArtifacts(tracePath);

      const events = readTrace(tracePath);
      const spawnEv = events.find((e) => e.event === "dotnet-spawn");
      assert.ok(spawnEv, `${row.name}: fake dotnetBin must be spawned`);
      assert.strictEqual(
        spawnEv.argv[0],
        fakeDllPath,
        `${row.name}: dotnetBin argv[0] must be serverDll; got ${JSON.stringify(spawnEv.argv)}`
      );
      assert.ok(spawnEv.argv.includes("--stdio"), `${row.name}: argv must include --stdio`);
      assert.ok(!spawnEv.argv.includes("--autoLoadProjects"), `${row.name}: argv must NOT include --autoLoadProjects`);

      const projOpen = events.find((e) => e.event === "rpc" && e.method === "project/open");
      assert.ok(projOpen, `${row.name}: project/open must be sent`);
      assert.deepStrictEqual(
        projOpen.params?.projects,
        [csprojUri],
        `${row.name}: project/open must carry exact [csprojUri]`
      );

      // Default lazyOpen: true -> reading an unopened file emits textDocument/didOpen.
      await ex.documentSymbols(csUri);
      const didOpen = readTrace(tracePath).find(
        (e) => e.event === "rpc" && e.method === "textDocument/didOpen" && e.params?.textDocument?.uri === csUri
      );
      assert.ok(didOpen, `${row.name}: default lazyOpen=true must emit textDocument/didOpen on read`);
    } finally {
      ex.dispose();
    }
  }
});

test("S3d. CsLspExtractor supportsCallHierarchy, verbatim item.data round-trip, JSON-RPC error propagation, and workspaceSymbols", async (t) => {
  const { CsLspExtractor } = getCsExtractorBundle();

  await t.test("supportsCallHierarchy reflects server initialize capabilities accurately", async () => {
    const rows = [
      { name: "callHierarchyProvider: true", cap: true, want: true },
      { name: "callHierarchyProvider: object", cap: { workDoneProgress: true }, want: true },
      { name: "callHierarchyProvider: false", cap: false, want: false },
      { name: "callHierarchyProvider omitted", cap: "__OMIT__", want: false },
    ];
    for (const row of rows) {
      const dir = mkTempDir("c84p1-chcap-");
      const slnPath = path.join(dir, "Cap.sln");
      fs.writeFileSync(slnPath, "\n");
      const tracePath = path.join(dir, "trace.jsonl");
      const fakeBin = writeFakeRoslynScript(path.join(dir, "roslyn"), {
        tracePath,
        callHierarchyProvider: row.cap,
      });
      const ex = await CsLspExtractor.start({
        projectRoot: dir,
        serverBin: fakeBin,
        solution: slnPath,
        lazyOpen: false,
      });
      try {
        await ex.whenReady?.(10000);
        captureSpawnArtifacts(tracePath);
        assert.strictEqual(
          ex.supportsCallHierarchy(),
          row.want,
          `row "${row.name}": supportsCallHierarchy() must return ${row.want}`
        );
      } finally {
        ex.dispose();
      }
    }
  });

  await t.test("prepareCallHierarchy + incomingCalls preserve opaque item.data verbatim and workspaceSymbols parses entries", async () => {
    const dir = mkTempDir("c84p1-chdata-");
    const slnPath = path.join(dir, "Data.sln");
    const csPath = path.join(dir, "Service.cs");
    writeFiles(dir, {
      "Data.sln": "\n",
      "Service.cs": "namespace Demo;\npublic class Service { public int Run() => 1; }\n",
    });
    const csUri = pathToFileURL(csPath).href;
    const opaqueData = {
      symbolKey: "M:Demo.Service.Run()",
      projectId: "4f7a-9999",
      nested: { depth: 2, flags: [true, false, "roslyn"] },
    };
    const tracePath = path.join(dir, "trace.jsonl");
    const fakeBin = writeFakeRoslynScript(path.join(dir, "roslyn"), {
      tracePath,
      callHierarchyProvider: true,
      opaqueData,
      workspaceSymbols: [
        {
          name: "Service",
          kind: 5,
          containerName: "in Demo (project Data (net10.0))",
          location: {
            uri: csUri,
            range: { start: { line: 1, character: 13 }, end: { line: 1, character: 20 } },
          },
        },
      ],
    });
    const ex = await CsLspExtractor.start({
      projectRoot: dir,
      serverBin: fakeBin,
      solution: slnPath,
      lazyOpen: false,
    });
    try {
      await ex.whenReady?.(10000);
      captureSpawnArtifacts(tracePath);

      const items = await ex.prepareCallHierarchy({ uri: csUri, line: 1, character: 34 });
      assert.strictEqual(items.length, 1);
      assert.deepStrictEqual(items[0].data, opaqueData, "prepareCallHierarchy must preserve item.data verbatim");

      const calls = await ex.incomingCalls(items[0]);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].from.name, "Main");
      assert.ok(Array.isArray(calls[0].fromRanges) && calls[0].fromRanges.length === 1);

      const inboundIncoming = readTrace(tracePath).find(
        (e) => e.event === "rpc" && e.method === "callHierarchy/incomingCalls"
      );
      assert.ok(inboundIncoming, "callHierarchy/incomingCalls must be sent");
      assert.deepStrictEqual(
        inboundIncoming.params?.item?.data,
        opaqueData,
        "incomingCalls must transmit item.data verbatim on round-trip"
      );

      const syms = await ex.workspaceSymbols("Service");
      assert.strictEqual(syms.length, 1);
      assert.strictEqual(syms[0].name, "Service");
      assert.strictEqual(syms[0].kind, 5);
      assert.strictEqual(syms[0].containerName, "in Demo (project Data (net10.0))");
      assert.strictEqual(syms[0].location.uri, csUri);
    } finally {
      ex.dispose();
    }
  });

  await t.test("prepareCallHierarchy and incomingCalls propagate JSON-RPC errors (never swallow into [])", async () => {
    // 1. prepareCallHierarchy JSON-RPC error rejects.
    {
      const dir = mkTempDir("c84p1-cherr1-");
      const slnPath = path.join(dir, "Err1.sln");
      const csPath = path.join(dir, "A.cs");
      writeFiles(dir, { "Err1.sln": "\n", "A.cs": "public class A {}\n" });
      const tracePath = path.join(dir, "trace.jsonl");
      const fakeBin = writeFakeRoslynScript(path.join(dir, "roslyn"), {
        tracePath,
        callHierarchyProvider: true,
        prepareCallHierarchyError: "roslyn-prepare-boom",
      });
      const ex = await CsLspExtractor.start({
        projectRoot: dir,
        serverBin: fakeBin,
        solution: slnPath,
        lazyOpen: false,
      });
      try {
        await ex.whenReady?.(10000);
        captureSpawnArtifacts(tracePath);
        await assert.rejects(
          () => ex.prepareCallHierarchy({ uri: pathToFileURL(csPath).href, line: 0, character: 13 }),
          /roslyn-prepare-boom/,
          "prepareCallHierarchy must reject on JSON-RPC error, never swallow into []"
        );
      } finally {
        ex.dispose();
      }
    }

    // 2. incomingCalls JSON-RPC error rejects.
    {
      const dir = mkTempDir("c84p1-cherr2-");
      const slnPath = path.join(dir, "Err2.sln");
      const csPath = path.join(dir, "A.cs");
      writeFiles(dir, { "Err2.sln": "\n", "A.cs": "public class A {}\n" });
      const csUri = pathToFileURL(csPath).href;
      const tracePath = path.join(dir, "trace.jsonl");
      const fakeBin = writeFakeRoslynScript(path.join(dir, "roslyn"), {
        tracePath,
        callHierarchyProvider: true,
        incomingCallsError: "roslyn-incoming-boom",
      });
      const ex = await CsLspExtractor.start({
        projectRoot: dir,
        serverBin: fakeBin,
        solution: slnPath,
        lazyOpen: false,
      });
      try {
        await ex.whenReady?.(10000);
        captureSpawnArtifacts(tracePath);
        const items = await ex.prepareCallHierarchy({ uri: csUri, line: 0, character: 13 });
        await assert.rejects(
          () => ex.incomingCalls(items[0]),
          /roslyn-incoming-boom/,
          "incomingCalls must reject on JSON-RPC error, never swallow into []"
        );
      } finally {
        ex.dispose();
      }
    }
  });
});

// ===========================================================================
// 4. Daemon (c80d) + ProjectPool + DiskSync + verify --remediate C# wiring
// ===========================================================================

test("S4a. ProjectPool helpers (languagesAtRoot, projectRootForFile, projectRootForLanguage) wire C# for .slnx, .sln, and .csproj", () => {
  const { languagesAtRoot, projectRootForFile, projectRootForLanguage } = getPoolBundle();

  // .sln workspace + unreferenced sibling .csproj
  const slnWs = mkTempDir("c84p1-pool-sln-");
  writeFiles(slnWs, {
    "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/Program.cs": "public class Program {}\n",
    "tools/Tool/Tool.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "tools/Tool/Tool.cs": "public class Tool {}\n",
  });
  assert.ok(
    languagesAtRoot(slnWs).some((e) => e.languageId === "csharp"),
    "languagesAtRoot must detect .sln workspace"
  );
  assert.strictEqual(canon(projectRootForLanguage(slnWs, "csharp")), canon(slnWs));
  assert.strictEqual(
    canon(projectRootForFile(path.join(slnWs, "src/App/Program.cs"), "csharp")),
    canon(slnWs),
    "referenced .cs file must map to .sln root"
  );
  assert.strictEqual(
    canon(projectRootForFile(path.join(slnWs, "tools/Tool/Tool.cs"), "csharp")),
    canon(path.join(slnWs, "tools/Tool")),
    "unreferenced sibling .cs file must fall back to its .csproj dir"
  );

  // .slnx workspace
  const slnxWs = mkTempDir("c84p1-pool-slnx-");
  writeFiles(slnxWs, {
    "Modern.slnx": '<Solution><Project Path="App/App.csproj" /></Solution>\n',
    "App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "App/Program.cs": "public class Program {}\n",
  });
  assert.ok(
    languagesAtRoot(slnxWs).some((e) => e.languageId === "csharp"),
    "languagesAtRoot must detect .slnx workspace"
  );
  assert.strictEqual(canon(projectRootForLanguage(slnxWs, "csharp")), canon(slnxWs));

  // standalone .csproj workspace
  const projWs = mkTempDir("c84p1-pool-proj-");
  writeFiles(projWs, {
    "Solo.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "Solo.cs": "public class Solo {}\n",
  });
  assert.ok(
    languagesAtRoot(projWs).some((e) => e.languageId === "csharp"),
    "languagesAtRoot must detect standalone .csproj workspace"
  );
  assert.strictEqual(canon(projectRootForLanguage(projWs, "csharp")), canon(projWs));
});

test("S4b. Missing Roslyn (C80_ROSLYN_BIN=/nonexistent) refuses with toolchain-missing and actionable install/env message", async (t) => {
  const ws = mkTempDir("c84p1-missing-");
  const rt = mkRuntimeDir("c84p1-miss-rt-");
  trackedDaemons.push({ root: ws, runtimeDir: rt });
  writeFiles(ws, {
    "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/Program.cs": "namespace App; public class Program {}\n",
  });
  const programUri = pathToFileURL(path.join(ws, "src/App/Program.cs")).href;
  const missingEnv = { C80_ROSLYN_BIN: "/nonexistent/roslyn-missing" };

  await t.test("CLI c80 warm --lang csharp / daemon query surfaces toolchain-missing with install cmd + env vars", async () => {
    try {
      const warm = runC80Sync(["warm", "--root", ws, "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: rt,
        envExtra: missingEnv,
      });
      const env = parseEnvelope(warm, "warm --lang csharp missing Roslyn");

      if (warm.status === 2) {
        assert.strictEqual(env.ok, false);
        assert.strictEqual(
          env.error?.code,
          "toolchain-missing",
          `expected error.code="toolchain-missing", got ${JSON.stringify(env.error)}`
        );
        assertRefusalMessage(env.error?.message, "c80 warm --lang csharp");
      } else {
        // Async fire-and-forget warm (matching rust/go): status must enter error and RPC must refuse toolchain-missing.
        assert.strictEqual(warm.status, 0, `unexpected warm exit ${warm.status}: ${warm.stdout}`);
        if (Number.isInteger(env.result?.pid)) trackedPids.add(env.result.pid);
        const socketPath = env.result?.socketPath;
        assert.strictEqual(typeof socketPath, "string", "warm must return socketPath");

        // Poll status for csharp error state (must not stick in warming or reach ready).
        const deadline = Date.now() + 5000;
        let csEntry = null;
        while (Date.now() < deadline) {
          const st = await rpcOk(socketPath, "status");
          csEntry = (st.extractors || []).find((e) => e.languageId === "csharp") || null;
          if (csEntry && csEntry.state === "error") break;
          await sleep(50);
        }
        assert.ok(csEntry, "c80 status must report the csharp extractor");
        assert.strictEqual(
          csEntry.state,
          "error",
          `missing Roslyn extractor must enter state="error", got ${JSON.stringify(csEntry)}`
        );
        assertRefusalMessage(csEntry.error, "c80 status csharp error");

        // Daemon query must refuse with code="toolchain-missing" and full refusal message.
        const symRes = await rpcRaw(socketPath, "symbols", {
          projectRoot: ws,
          languageId: "csharp",
          uri: programUri,
        });
        assert.strictEqual(symRes.ok, false, `expected symbols RPC failure, got ${JSON.stringify(symRes)}`);
        assert.strictEqual(
          symRes.error?.code,
          "toolchain-missing",
          `expected RPC error.code="toolchain-missing", got ${JSON.stringify(symRes.error)}`
        );
        assertRefusalMessage(symRes.error?.message, "c80d symbols missing Roslyn");
      }
    } finally {
      stopDaemonSync(ws, rt, missingEnv);
    }
  });

  await t.test("ProjectPool rejects with toolchain-missing on C80_ROSLYN_BIN and C80_ROSLYN_DLL missing pins", async () => {
    const { ProjectPool } = getPoolBundle();
    for (const envPair of [
      { label: "C80_ROSLYN_BIN", env: { C80_ROSLYN_BIN: "/nonexistent/roslyn-missing", C80_ROSLYN_DLL: undefined } },
      { label: "C80_ROSLYN_DLL", env: { C80_ROSLYN_BIN: undefined, C80_ROSLYN_DLL: "/nonexistent/Roslyn.dll" } },
    ]) {
      await withEnvOverrides(envPair.env, async () => {
        const pool = new ProjectPool();
        try {
          let caught = null;
          try {
            await pool.withRead(ws, "csharp", (h) => h.documentSymbols(programUri));
          } catch (err) {
            caught = err;
          }
          assert.ok(caught instanceof Error, `${envPair.label}: ProjectPool must reject`);
          assert.ok(
            caught.code === "toolchain-missing" || /toolchain-missing/i.test(caught.message),
            `${envPair.label}: error must signal toolchain-missing; got code=${caught.code} msg=${caught.message}`
          );
          assertRefusalMessage(caught.message, `ProjectPool ${envPair.label}`);
        } finally {
          await pool.dispose();
        }
      });
    }
  });
});

test("S4c. c80 warm (auto-detect), status ready, and stop cleanly reap fake Roslyn and /tmp/cs-lsp-log-*", async () => {
  const ws = mkTempDir("c84p1-life-");
  const rt = mkRuntimeDir("c84p1-life-rt-");
  trackedDaemons.push({ root: ws, runtimeDir: rt });
  const slnPath = path.join(ws, "Demo.sln");
  writeFiles(ws, {
    "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/Program.cs": "namespace App; public class Program {}\n",
  });

  const binDir = mkTempDir("c84p1-life-bin-");
  const tracePath = path.join(binDir, "roslyn.jsonl");
  const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
    tracePath,
    callHierarchyProvider: true,
  });
  const envExtra = { C80_ROSLYN_BIN: fakeRoslyn };

  let daemonPid = null;
  let fakePid = null;
  let capturedLogDir = null;

  try {
    // Deliberately omit `--lang csharp` to prove `languagesAtRoot` detects C# at root!
    const warm = runC80Sync(["warm", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
      envExtra,
    });
    assert.strictEqual(warm.status, 0, `warm failed: stdout=${warm.stdout} stderr=${warm.stderr}`);
    const warmEnv = parseEnvelope(warm, "warm auto-detect csharp");
    assert.strictEqual(warmEnv.ok, true);
    assert.strictEqual(warmEnv.command, "warm");
    daemonPid = warmEnv.result.pid;
    assert.ok(Number.isInteger(daemonPid));
    trackedPids.add(daemonPid);

    // Poll c80 status --json until csharp extractor reaches ready.
    const deadline = Date.now() + 15000;
    let csEntry = null;
    while (Date.now() < deadline) {
      const stRes = runC80Sync(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: rt,
        envExtra,
      });
      assert.strictEqual(stRes.status, 0, `status failed: ${stRes.stderr}`);
      const stEnv = parseEnvelope(stRes, "status csharp");
      csEntry = (stEnv.result.extractors || []).find(
        (e) => e.languageId === "csharp" && canon(e.projectRoot) === canon(ws)
      );
      if (csEntry && csEntry.state === "ready") break;
      if (csEntry && csEntry.state === "error") {
        assert.fail(`csharp extractor entered state="error": ${JSON.stringify(csEntry)}`);
      }
      await sleep(100);
    }
    assert.ok(csEntry, "c80 status must report csharp extractor for root");
    assert.strictEqual(csEntry.state, "ready", `expected csharp state="ready", got ${JSON.stringify(csEntry)}`);

    const { pids, logDirs } = captureSpawnArtifacts(tracePath);
    assert.ok(pids.length >= 1, "fake Roslyn must have been spawned");
    fakePid = pids[0];
    capturedLogDir = logDirs[0];
    assert.ok(capturedLogDir, "fake Roslyn must receive --extensionLogDirectory");

    const slnOpen = readTrace(tracePath).find((e) => e.event === "rpc" && e.method === "solution/open");
    assert.ok(slnOpen, "daemon must open workspace via solution/open");
    assert.strictEqual(slnOpen.params?.solution, pathToFileURL(slnPath).href);

    // c80 stop exits 0 and reaps both c80d and fake Roslyn + cleans extensionLogDirectory.
    const stopRes = runC80Sync(["stop", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
      envExtra,
    });
    assert.strictEqual(stopRes.status, 0, `stop failed: stdout=${stopRes.stdout} stderr=${stopRes.stderr}`);
    const stopEnv = parseEnvelope(stopRes, "stop csharp");
    assert.strictEqual(stopEnv.ok, true);
    assert.strictEqual(stopEnv.command, "stop");

    assert.strictEqual(await waitDead(daemonPid, 5000), true, `c80d pid ${daemonPid} must exit on c80 stop`);
    assert.strictEqual(await waitDead(fakePid, 5000), true, `fake Roslyn pid ${fakePid} must be reaped on c80 stop`);
    assert.strictEqual(
      fs.existsSync(capturedLogDir),
      false,
      `c80 stop must remove extension log directory ${capturedLogDir}`
    );
  } finally {
    stopDaemonSync(ws, rt, envExtra);
  }
});

test("S4d. DiskSync restarts Roslyn on .csproj, Directory.Build.props, and .sln edits without manual c80 stop", async () => {
  const ws = mkTempDir("c84p1-manifest-");
  const rt = mkRuntimeDir("c84p1-man-rt-");
  trackedDaemons.push({ root: ws, runtimeDir: rt });

  const slnPath = path.join(ws, "Demo.sln");
  const propsPath = path.join(ws, "Directory.Build.props");
  const csprojPath = path.join(ws, "src/App/App.csproj");
  const csPath = path.join(ws, "src/App/Program.cs");
  writeFiles(ws, {
    "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
    "Directory.Build.props": "<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>\n",
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n',
    "src/App/Program.cs": "namespace App;\npublic class Program { public static void Main() {} }\n",
  });
  const csUri = pathToFileURL(csPath).href;

  const binDir = mkTempDir("c84p1-man-bin-");
  const tracePath = path.join(binDir, "roslyn.jsonl");
  const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
    tracePath,
    callHierarchyProvider: true,
  });
  const envExtra = { C80_ROSLYN_BIN: fakeRoslyn };

  let mtimeBump = 10;
  const editManifest = (filePath, newContent) => {
    fs.writeFileSync(filePath, newContent, "utf8");
    const futureSec = Math.floor(Date.now() / 1000) + mtimeBump;
    mtimeBump += 10;
    fs.utimesSync(filePath, futureSec, futureSec);
  };

  try {
    const warm = runC80Sync(["warm", "--root", ws, "--lang", "csharp", "--json"], {
      cwd: ws,
      runtimeDir: rt,
      envExtra,
    });
    assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout} ${warm.stderr}`);
    const warmEnv = parseEnvelope(warm, "warm manifest");
    trackedPids.add(warmEnv.result.pid);
    const socketPath = warmEnv.result.socketPath;

    // Wait for ready.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const st = await rpcOk(socketPath, "status");
      const cs = (st.extractors || []).find((e) => e.languageId === "csharp");
      if (cs && cs.state === "ready") break;
      if (cs && cs.state === "error") assert.fail(`csharp error: ${JSON.stringify(cs)}`);
      await sleep(80);
    }

    // Initial query primes DiskSync manifest snapshots.
    const syms0 = await rpcOk(socketPath, "symbols", { projectRoot: ws, languageId: "csharp", uri: csUri });
    assert.ok(Array.isArray(syms0) && syms0.length >= 1);
    const st0 = await rpcOk(socketPath, "status");
    let lastInv = st0.extractors.find((e) => e.languageId === "csharp").invalidations;
    let prevPids = captureSpawnArtifacts(tracePath).pids;
    assert.strictEqual(prevPids.length, 1, `expected 1 initial spawn; got ${JSON.stringify(prevPids)}`);
    let lastPid = prevPids[0];

    const edits = [
      {
        label: ".csproj edit",
        file: csprojPath,
        content:
          '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><!-- edit1 --></PropertyGroup></Project>\n',
      },
      {
        label: "Directory.Build.props edit",
        file: propsPath,
        content:
          "<Project><PropertyGroup><Nullable>enable</Nullable><!-- edit2 --></PropertyGroup></Project>\n",
      },
      {
        label: ".sln edit",
        file: slnPath,
        content:
          '# edited solution\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
      },
    ];

    for (const step of edits) {
      editManifest(step.file, step.content);

      // Single query must detect manifest change and restart Roslyn automatically.
      const syms = await rpcOk(socketPath, "symbols", { projectRoot: ws, languageId: "csharp", uri: csUri });
      assert.ok(Array.isArray(syms) && syms.length >= 1, `${step.label}: symbols query must succeed after restart`);

      const { pids } = captureSpawnArtifacts(tracePath);
      const newPid = pids[pids.length - 1];
      assert.notStrictEqual(
        newPid,
        lastPid,
        `${step.label}: Roslyn must restart with a fresh PID; stayed at ${lastPid}`
      );
      assert.strictEqual(
        await waitDead(lastPid, 5000),
        true,
        `${step.label}: previous Roslyn PID ${lastPid} must be reaped after restart`
      );
      const initCount = readTrace(tracePath).filter((e) => e.event === "rpc" && e.method === "initialize").length;
      assert.ok(initCount >= pids.length, `${step.label}: initialize count must grow on restart`);

      const st = await rpcOk(socketPath, "status");
      const inv = st.extractors.find((e) => e.languageId === "csharp").invalidations;
      assert.ok(
        inv > lastInv,
        `${step.label}: invalidations must increase (before=${lastInv}, after=${inv})`
      );

      lastPid = newPid;
      lastInv = inv;
    }
  } finally {
    stopDaemonSync(ws, rt, envExtra);
  }
});

test("S4e. RW-lock discipline: ZERO textDocument/didOpen or textDocument/didChange emitted during concurrent pool.withRead", async (t) => {
  await t.test("c80d daemon socket: concurrent resolveType slow read vs unopened symbols & disk-edited symbols", async () => {
    const ws = mkTempDir("c84p1-rw-daemon-");
    const rt = mkRuntimeDir("c84p1-rw-rt-");
    trackedDaemons.push({ root: ws, runtimeDir: rt });

    const widgetPath = path.join(ws, "src/App/Widget.cs");
    const unopenedPath = path.join(ws, "src/App/Unopened.cs");
    writeFiles(ws, {
      "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
      "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
      "src/App/Widget.cs": "namespace App;\npublic class SlowWidget { public int Id { get; set; } }\n",
      "src/App/Unopened.cs": "namespace App;\npublic class Unopened { public int Alpha() => 1; }\n",
    });
    const widgetUri = pathToFileURL(widgetPath).href;
    const unopenedUri = pathToFileURL(unopenedPath).href;

    const binDir = mkTempDir("c84p1-rw-bin-");
    const tracePath = path.join(binDir, "roslyn.jsonl");
    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      tracePath,
      callHierarchyProvider: true,
      slowWorkspaceSymbolQuery: "SlowWidget",
      slowDelayMs: 450,
      workspaceSymbols: [
        {
          name: "SlowWidget",
          kind: 5,
          containerName: "App",
          location: {
            uri: widgetUri,
            range: { start: { line: 1, character: 13 }, end: { line: 1, character: 23 } },
          },
        },
      ],
    });
    const envExtra = { C80_ROSLYN_BIN: fakeRoslyn };

    try {
      const warm = runC80Sync(["warm", "--root", ws, "--lang", "csharp", "--json"], {
        cwd: ws,
        runtimeDir: rt,
        envExtra,
      });
      assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout} ${warm.stderr}`);
      const warmEnv = parseEnvelope(warm, "warm rw-lock");
      trackedPids.add(warmEnv.result.pid);
      const socketPath = warmEnv.result.socketPath;

      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const st = await rpcOk(socketPath, "status");
        const cs = (st.extractors || []).find((e) => e.languageId === "csharp");
        if (cs && cs.state === "ready") break;
        if (cs && cs.state === "error") assert.fail(`csharp error: ${JSON.stringify(cs)}`);
        await sleep(80);
      }
      captureSpawnArtifacts(tracePath);

      // Phase A: Slow read overlaps with symbols on UNOPENED file (must emit didOpen ONLY after slow read finishes).
      fs.writeFileSync(tracePath, "", "utf8");
      const slowRead1 = rpcOk(socketPath, "resolveType", {
        projectRoot: ws,
        languageId: "csharp",
        name: "SlowWidget",
      });
      const started1 = await waitForTraceEvent(tracePath, (e) => e.event === "slow-read-start", 4000);
      assert.ok(started1, "precondition: slow workspace/symbol must enter inSlowRead window");

      const symOpenReq = rpcOk(socketPath, "symbols", {
        projectRoot: ws,
        languageId: "csharp",
        uri: unopenedUri,
      });
      await Promise.all([slowRead1, symOpenReq]);

      const eventsA = readTrace(tracePath);
      const didOpenA = eventsA.filter(
        (e) => e.event === "rpc" && e.method === "textDocument/didOpen" && e.params?.textDocument?.uri === unopenedUri
      );
      assert.ok(didOpenA.length >= 1, "precondition: Unopened.cs must have been opened via textDocument/didOpen");
      const violationsA = eventsA.filter(
        (e) =>
          e.event === "rpc" &&
          (e.method === "textDocument/didOpen" || e.method === "textDocument/didChange") &&
          e.inSlowRead === true
      );
      assert.deepStrictEqual(
        violationsA,
        [],
        `overlay mutated while sibling reader held pool.withRead: ${JSON.stringify(violationsA)}`
      );

      // Phase B: Slow read overlaps with disk edit + symbols on ALREADY-OPEN file (must emit didChange ONLY after slow read finishes).
      fs.writeFileSync(tracePath, "", "utf8");
      const slowRead2 = rpcOk(socketPath, "resolveType", {
        projectRoot: ws,
        languageId: "csharp",
        name: "SlowWidget",
      });
      const started2 = await waitForTraceEvent(tracePath, (e) => e.event === "slow-read-start", 4000);
      assert.ok(started2, "precondition: second slow workspace/symbol must enter inSlowRead window");

      fs.writeFileSync(
        unopenedPath,
        "namespace App;\npublic class Unopened { public int Alpha() => 2; public int Beta() => 3; }\n",
        "utf8"
      );
      const futureSec = Math.floor(Date.now() / 1000) + 20;
      fs.utimesSync(unopenedPath, futureSec, futureSec);

      const symChangeReq = rpcOk(socketPath, "symbols", {
        projectRoot: ws,
        languageId: "csharp",
        uri: unopenedUri,
      });
      await Promise.all([slowRead2, symChangeReq]);

      const eventsB = readTrace(tracePath);
      const didChangeB = eventsB.filter(
        (e) => e.event === "rpc" && e.method === "textDocument/didChange" && e.params?.textDocument?.uri === unopenedUri
      );
      assert.ok(didChangeB.length >= 1, "precondition: edited Unopened.cs must have synced via textDocument/didChange");
      const violationsB = eventsB.filter(
        (e) =>
          e.event === "rpc" &&
          (e.method === "textDocument/didOpen" || e.method === "textDocument/didChange") &&
          e.inSlowRead === true
      );
      assert.deepStrictEqual(
        violationsB,
        [],
        `didChange emitted while sibling reader held pool.withRead: ${JSON.stringify(violationsB)}`
      );
    } finally {
      stopDaemonSync(ws, rt, envExtra);
    }
  });

  await t.test("ProjectPool direct: concurrent slow callHierarchy/incomingCalls + unopened documentSymbols + queued withWrite ensureOpen", async () => {
    const { ProjectPool } = getPoolBundle();
    const ws = mkTempDir("c84p1-rw-pool-");
    const unopenedPath = path.join(ws, "src/App/Unopened.cs");
    const csText = "namespace App;\npublic class Target { public int SlowTarget() => 1; }\n";
    writeFiles(ws, {
      "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
      "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
      "src/App/Unopened.cs": csText,
    });
    const unopenedUri = pathToFileURL(unopenedPath).href;

    const binDir = mkTempDir("c84p1-rw-pool-bin-");
    const tracePath = path.join(binDir, "roslyn.jsonl");
    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      tracePath,
      callHierarchyProvider: true,
      slowIncomingCallName: "SlowTarget",
      slowDelayMs: 450,
    });

    await withEnvOverrides({ C80_ROSLYN_BIN: fakeRoslyn }, async () => {
      const pool = new ProjectPool();
      try {
        await pool.get(ws, "csharp");
        assert.strictEqual(await pool.waitReady(ws, "csharp", 10000), true, "csharp handle must reach ready");
        captureSpawnArtifacts(tracePath);
        fs.writeFileSync(tracePath, "", "utf8");

        const slowItem = {
          name: "SlowTarget",
          kind: 6,
          uri: unopenedUri,
          range: { start: { line: 1, character: 22 }, end: { line: 1, character: 50 } },
          selectionRange: { start: { line: 1, character: 33 }, end: { line: 1, character: 43 } },
        };

        // Hold pool.withRead inside slow callHierarchy/incomingCalls.
        const slowIncoming = pool.withRead(ws, "csharp", (h) => h.incomingCalls(slowItem));
        const started = await waitForTraceEvent(tracePath, (e) => e.event === "slow-incoming-start", 4000);
        assert.ok(started, "precondition: slow callHierarchy/incomingCalls must enter inSlowIncoming window");

        // Concurrent read on unopened URI (ProjectPool MUST have started CsLspExtractor with lazyOpen: false)
        // AND concurrent write queued behind withRead.
        const concurrentRead = pool.withRead(ws, "csharp", (h) => h.documentSymbols(unopenedUri));
        const queuedWrite = pool.withWrite(ws, "csharp", (h) => {
          h.ensureOpen(unopenedUri, csText);
        });

        await Promise.all([slowIncoming, concurrentRead, queuedWrite]);
        await waitForTraceEvent(
          tracePath,
          (e) => e.event === "rpc" && e.method === "textDocument/didOpen" && e.params?.textDocument?.uri === unopenedUri,
          4000
        );

        const events = readTrace(tracePath);
        const docSymDuringSlow = events.find(
          (e) => e.event === "rpc" && e.method === "textDocument/documentSymbol" && e.inSlowIncoming === true
        );
        assert.ok(
          docSymDuringSlow,
          "precondition: sibling withRead documentSymbols must actually execute concurrently during slow incomingCalls"
        );
        const didOpenAfter = events.find(
          (e) => e.event === "rpc" && e.method === "textDocument/didOpen" && e.params?.textDocument?.uri === unopenedUri
        );
        assert.ok(didOpenAfter, "precondition: queued withWrite ensureOpen must emit textDocument/didOpen");

        const violations = events.filter(
          (e) =>
            e.event === "rpc" &&
            (e.method === "textDocument/didOpen" || e.method === "textDocument/didChange") &&
            e.inSlowIncoming === true
        );
        assert.deepStrictEqual(
          violations,
          [],
          `didOpen/didChange emitted during active callHierarchy/incomingCalls withRead: ${JSON.stringify(violations)}`
        );
      } finally {
        await pool.dispose();
      }
    });
  });
});

test("S4f. c80 verify <file.cs> --remediate --json routes C# remediation through .sln-rooted Roslyn daemon", async (t) => {
  if (!hasBinary("dotnet")) {
    t.skip("dotnet SDK not available on host PATH");
    return;
  }

  const ws = mkTempDir("c84p1-verify-");
  const rt = mkRuntimeDir("c84p1-ver-rt-");
  trackedDaemons.push({ root: ws, runtimeDir: rt });

  const tfm = detectHostDotnetTfm();
  const slnPath = path.join(ws, "Shop.sln");
  const brokenPath = path.join(ws, "src/App/Broken.cs");
  writeFiles(ws, {
    "Shop.sln": [
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{11111111-1111-1111-1111-111111111111}"',
      "EndProject",
      "",
    ].join("\n"),
    "src/App/App.csproj": [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup>",
      `    <TargetFramework>${tfm}</TargetFramework>`,
      "    <OutputType>Library</OutputType>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n"),
    "src/App/Broken.cs": [
      "namespace Shop;",
      "public sealed class Order {",
      "    public int ComputeTotal(int tax) => tax + 1;",
      "}",
      "public static class Runner {",
      "    public static int Run(Order order) {",
      "        return order.NonExistentMember();",
      "    }",
      "}",
      "",
    ].join("\n"),
  });

  // Restore the zero-NuGet SDK project offline so CsOracle's --no-restore build reaches CS1061.
  const restore = spawnSync("dotnet", ["restore", path.join(ws, "src/App/App.csproj")], {
    cwd: ws,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.strictEqual(
    restore.status,
    0,
    `fixture setup dotnet restore failed (exit ${restore.status}):\nstdout=${restore.stdout}\nstderr=${restore.stderr}`
  );

  const binDir = mkTempDir("c84p1-ver-bin-");
  const tracePath = path.join(binDir, "roslyn.jsonl");
  const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
    tracePath,
    callHierarchyProvider: true,
    completionItems: [
      { label: "ComputeTotal", kind: 2, detail: "int Order.ComputeTotal(int tax)" },
    ],
  });
  const envExtra = { C80_ROSLYN_BIN: fakeRoslyn };

  try {
    const res = await runC80Async(["verify", "src/App/Broken.cs", "--remediate", "--json"], {
      cwd: ws,
      runtimeDir: rt,
      envExtra,
      timeoutMs: 90000,
    });
    const env = parseEnvelope(res, "verify --remediate csharp");
    assert.strictEqual(res.status, 1, `expected exit 1 on CS1061; stdout=${res.stdout} stderr=${res.stderr}`);
    assert.strictEqual(env.ok, true);
    assert.strictEqual(env.command, "verify");
    assert.strictEqual(env.result.verdict, "errors");
    assert.strictEqual(env.result.languageId, "csharp");

    const { pids, logDirs } = captureSpawnArtifacts(tracePath);
    assert.ok(pids.length >= 1, "verify --remediate must route csharp through c80d + Roslyn daemon");

    const events = readTrace(tracePath);
    const slnOpen = events.find((e) => e.event === "rpc" && e.method === "solution/open");
    assert.ok(slnOpen, "remediation daemon must open the enclosing .sln workspace");
    assert.strictEqual(slnOpen.params?.solution, pathToFileURL(slnPath).href);

    const didOpenBroken = events.find(
      (e) =>
        e.event === "rpc" &&
        e.method === "textDocument/didOpen" &&
        e.params?.textDocument?.uri === pathToFileURL(brokenPath).href
    );
    assert.ok(didOpenBroken, "remediation must open Broken.cs via textDocument/didOpen under write lock");

    assert.ok(
      Array.isArray(env.result.remediation) && env.result.remediation.length >= 1,
      `expected non-empty remediation array from Roslyn, got ${JSON.stringify(env.result.remediation)}`
    );
    assert.ok(
      env.result.remediation.some((r) => typeof r.payload === "string" && r.payload.includes("ComputeTotal")),
      `expected remediation payload to include ComputeTotal; got ${JSON.stringify(env.result.remediation)}`
    );

    stopDaemonSync(ws, rt, envExtra);
    for (const pid of pids) {
      assert.strictEqual(await waitDead(pid, 5000), true, `fake Roslyn pid ${pid} must exit on stop`);
    }
    for (const ld of logDirs) {
      assert.strictEqual(fs.existsSync(ld), false, `log dir ${ld} must be cleaned up on stop`);
    }
  } finally {
    stopDaemonSync(ws, rt, envExtra);
  }
});
