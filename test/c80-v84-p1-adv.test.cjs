"use strict";

// Adversarial Review proof tests for session-v84 Phase 1 (Loop 1).
// Every test reproduces a concrete, real defect in the current Phase 1
// implementation and is expected to FAIL before fixes and PASS once fixed.
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");

const tempDirs = [];
const bundleCleanups = [];
const trackedDaemons = [];
const trackedPids = new Set();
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

function mkRuntimeDir(prefix = "c84adv-rt-") {
  const dir = mkTempDir(prefix);
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // best effort
  }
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

function loadBundleOnce(tag, entrySource) {
  let state;
  return () => {
    if (!state) {
      const { mod, cleanup } = bundleCore(tag, entrySource);
      bundleCleanups.push(cleanup);
      state = mod;
    }
    return state;
  };
}

const getDiscovery = loadBundleOnce(
  "c80-v84-p1-adv-disc",
  `export { resolveDotnetBin, resolveRoslynServer, discoverCSharpWorkspace, checkCSharpRestoreHealth } from "../src/cli/roslynDiscovery";\n`
);
const getCsExtractor = loadBundleOnce(
  "c80-v84-p1-adv-csex",
  `export { CsLspExtractor } from "../src/core/csLspExtractor";\n`
);
const getPoolAndSync = loadBundleOnce(
  "c80-v84-p1-adv-pool",
  `export { ProjectPool, projectRootForFile } from "../src/cli/projectPool";\n` +
    `export { DiskSync } from "../src/cli/diskSync";\n`
);

function normalizeVirtualPath(p, platform) {
  let s = String(p).replace(/\\/g, "/").replace(/\/+/g, "/");
  if (s.length > 1 && s.endsWith("/") && !(platform === "win32" && /^[A-Za-z]:\/$/.test(s))) {
    s = s.slice(0, -1);
  }
  return platform === "win32" ? s.toLowerCase() : s;
}

function makeFsProbe({ files = [], dirs = [] }, platform = "linux") {
  const fileSet = new Set();
  const dirSet = new Set();
  const children = new Map();

  const registerDirAndParents = (rawDir) => {
    const rawSlashes = String(rawDir).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
    const parts = rawSlashes.split("/").filter(Boolean);
    const leadingSlash = rawSlashes.startsWith("/");
    let acc = "";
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
    fileSet.add(normalizeVirtualPath(f, platform));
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
        const err = new Error(`ENOENT: ${p}`);
        err.code = "ENOENT";
        throw err;
      }
      const m = children.get(k);
      return m ? [...m.values()] : [];
    },
  };
}

function readTrace(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, "utf8")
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

function writeFakeRoslyn(scriptPath, cfg) {
  const src = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const cfg = ${JSON.stringify(cfg)};
const openUris = new Set();
const record = (ev) => {
  if (!cfg.tracePath) return;
  fs.appendFileSync(cfg.tracePath, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");
};
record({ event: "spawn", argv: process.argv.slice(2), cwd: process.cwd() });

const send = (m) => {
  const b = Buffer.from(JSON.stringify(m), "utf8");
  process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n");
  process.stdout.write(b);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const i = buf.indexOf("\\r\\n\\r\\n");
    if (i < 0) return;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, i).toString("utf8"));
    if (!m) { buf = buf.subarray(i + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < i + 4 + len) return;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString("utf8"));
    buf = buf.subarray(i + 4 + len);
    if (msg.method) record({ event: "rpc", method: msg.method, params: msg.params });

    if (msg.method === "textDocument/didOpen") {
      const uri = msg.params?.textDocument?.uri;
      if (uri) openUris.add(uri);
      continue;
    }
    if (msg.method === "textDocument/didClose") {
      const uri = msg.params?.textDocument?.uri;
      if (uri) openUris.delete(uri);
      continue;
    }
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            hoverProvider: true,
            definitionProvider: true,
            documentSymbolProvider: true,
            workspaceSymbolProvider: true,
            callHierarchyProvider: true,
          },
        },
      });
    } else if (msg.method === "solution/open" || msg.method === "project/open") {
      send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    } else if (msg.method === "workspace/symbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: cfg.workspaceSymbols || [] });
    } else if (msg.method === "textDocument/documentSymbol") {
      const uri = msg.params?.textDocument?.uri || "";
      if (cfg.requireOpenForDocSymbols && !openUris.has(uri)) {
        send({ jsonrpc: "2.0", id: msg.id, result: [] });
      } else {
        const byUri = cfg.documentSymbolsByUri || {};
        send({ jsonrpc: "2.0", id: msg.id, result: byUri[uri] || [] });
      }
    } else if (msg.method === "textDocument/definition") {
      const uri = msg.params?.textDocument?.uri || "";
      const pos = msg.params?.position || {};
      const key = uri + ":" + pos.line + ":" + pos.character;
      const defs = cfg.definitionsByKey || {};
      const byUri = cfg.definitionsByUri || {};
      send({ jsonrpc: "2.0", id: msg.id, result: defs[key] || byUri[uri] || [] });
    } else if (msg.method === "textDocument/hover") {
      const uri = msg.params?.textDocument?.uri || "";
      const byUri = cfg.hoverByUri || {};
      send({ jsonrpc: "2.0", id: msg.id, result: byUri[uri] || null });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  }
});
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
  return scriptPath;
}

function rpcRaw(socketPath, method, params, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buf = "";
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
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
    sock.on("connect", () => sock.write(JSON.stringify({ id: 1, method, params }) + "\n"));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const i = buf.indexOf("\n");
      if (i >= 0) finish(null, JSON.parse(buf.slice(0, i)));
    });
  });
}

function stopDaemonSync(root, runtimeDir, envExtra = {}) {
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: fs.existsSync(root) ? root : os.tmpdir(),
      env: { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000", ...envExtra },
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best effort
  }
}

async function withEnv(overrides, fn) {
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

test.after(() => {
  for (const { root, runtimeDir } of trackedDaemons) {
    stopDaemonSync(root, runtimeDir);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
  for (const fn of bundleCleanups) {
    try {
      fn();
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
// [P1-F1] scripts/stage-cli-pkg.mjs: createRequire(...)("vscode") and bundler
// indirect comma calls `(0, require)("vscode")` / `(0, __require)("vscode")`
// bypass assertZeroVscodeCodeRefs!
// ===========================================================================
test("P1-F1: assertZeroVscodeCodeRefs rejects createRequire(...)('vscode') and indirect comma-call loaders", async () => {
  const { assertZeroVscodeCodeRefs } = await import(pathToFileURL(STAGE_SCRIPT).href);
  const dir = mkTempDir("c84adv-f1-");

  const bypasses = [
    {
      name: 'createRequire(import.meta.url)("vscode")',
      code: 'import { createRequire } from "node:module";\nconst v = createRequire(import.meta.url)("vscode");\nexport { v };\n',
    },
    {
      name: 'esbuild emitted (0, import_node_module.createRequire)(__filename)("vscode")',
      code: 'var import_node_module = require("node:module");\nvar v = (0, import_node_module.createRequire)(__filename)("vscode");\nmodule.exports = v;\n',
    },
    {
      name: 'createRequire(__filename).resolve("vscode")',
      code: 'const { createRequire } = require("node:module");\nconst p = createRequire(__filename).resolve("vscode");\nmodule.exports = p;\n',
    },
    {
      name: 'bundler indirect comma expression (0, require)("vscode")',
      code: 'const v = (0, require)("vscode");\nmodule.exports = v;\n',
    },
    {
      name: 'bundler indirect comma expression (0, __require)("vscode")',
      code: 'const v = (0, __require)("vscode");\nmodule.exports = v;\n',
    },
  ];

  for (let i = 0; i < bypasses.length; i++) {
    const row = bypasses[i];
    const file = path.join(dir, `bypass-${i}.cjs`);
    fs.writeFileSync(file, row.code, "utf8");
    assert.throws(
      () => assertZeroVscodeCodeRefs(file),
      Error,
      `assertZeroVscodeCodeRefs MUST reject bypass: ${row.name}`
    );
  }
});

// ===========================================================================
// [P1-F2] src/cli/roslynDiscovery.ts: directory-anchored discoverCSharpWorkspace
// (used by ProjectPool.start) drops Repo.sln whenever an unreferenced .csproj
// sits in the same directory as Repo.sln!
// ===========================================================================
test("P1-F2: discoverCSharpWorkspace(rootDir, rootDir) and ProjectPool.start keep solution mode when an unreferenced .csproj sits next to .sln", async () => {
  const { discoverCSharpWorkspace } = getDiscovery();
  const { ProjectPool, projectRootForFile } = getPoolAndSync();

  const repo = mkTempDir("c84adv-f2-");
  writeFiles(repo, {
    "Repo.sln": [
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{11111111-1111-1111-1111-111111111111}"',
      "EndProject",
      "",
    ].join("\n"),
    "Scratch.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/Program.cs": "namespace App; public class Program {}\n",
  });

  // File-anchored query inside src/App routes to projectRoot = repo (Repo.sln).
  const fileRoot = projectRootForFile(path.join(repo, "src/App/Program.cs"), "csharp");
  assert.strictEqual(canon(fileRoot), canon(repo));

  // Directory-anchored discovery at repo (what ProjectPool.start("csharp", repo) calls)
  // MUST keep solution mode for Repo.sln, NOT silently fall back to Scratch.csproj!
  const dirWs = discoverCSharpWorkspace(repo, repo);
  assert.ok(dirWs);
  assert.strictEqual(
    dirWs.mode,
    "solution",
    `directory-anchored discoverCSharpWorkspace must open Repo.sln, not drop it for sibling Scratch.csproj; got ${JSON.stringify(dirWs)}`
  );
  assert.strictEqual(canon(dirWs.solution), canon(path.join(repo, "Repo.sln")));

  // Prove ProjectPool.start actually sends solution/open (not project/open [Scratch.csproj]).
  const tracePath = path.join(repo, "trace.jsonl");
  const fakeBin = writeFakeRoslyn(path.join(repo, "fake-roslyn"), { tracePath });
  await withEnv({ C80_ROSLYN_BIN: fakeBin }, async () => {
    const pool = new ProjectPool();
    try {
      await pool.get(fileRoot, "csharp");
      await pool.waitReady(fileRoot, "csharp", 10000);
      for (const ev of readTrace(tracePath)) {
        if (ev.event === "spawn" && Number.isInteger(ev.pid)) trackedPids.add(ev.pid);
      }
      const events = readTrace(tracePath);
      const slnOpen = events.find((e) => e.event === "rpc" && e.method === "solution/open");
      assert.ok(
        slnOpen && slnOpen.params?.solution === pathToFileURL(path.join(repo, "Repo.sln")).href,
        `ProjectPool must open Repo.sln via solution/open; got RPCs: ${JSON.stringify(events.filter((e) => e.event === "rpc").map((e) => ({ m: e.method, p: e.params })))}`
      );
    } finally {
      await pool.dispose();
    }
  });
});

// ===========================================================================
// [P1-F3] src/cli/roslynDiscovery.ts: resolveDotnetBin & resolveRoslynServer
// ignore env.USERPROFILE (win32) and env.HOME (posix) when homeDir is omitted!
// ===========================================================================
test("P1-F3: resolveDotnetBin and resolveRoslynServer honor env.USERPROFILE on win32 and env.HOME on posix when homeDir is omitted", () => {
  const { resolveDotnetBin, resolveRoslynServer } = getDiscovery();

  // 1. Windows: 3-arg call with USERPROFILE in env (homeDir omitted)
  const winDotnet = resolveDotnetBin(
    { PATH: "", USERPROFILE: "C:\\Users\\alice" },
    "win32",
    makeFsProbe({ files: ["C:\\Users\\alice\\.dotnet\\dotnet.exe"] }, "win32")
  );
  assert.strictEqual(
    winDotnet,
    "C:\\Users\\alice\\.dotnet\\dotnet.exe",
    `resolveDotnetBin must honor env.USERPROFILE on win32 when homeDir is omitted; got ${JSON.stringify(winDotnet)}`
  );

  const winRoslyn = resolveRoslynServer(
    { PATH: "", USERPROFILE: "C:\\Users\\alice" },
    "win32",
    makeFsProbe({ files: ["C:\\Users\\alice\\.dotnet\\tools\\roslyn-language-server.exe"] }, "win32")
  );
  assert.strictEqual(
    winRoslyn.ok,
    true,
    `resolveRoslynServer must honor env.USERPROFILE on win32 when homeDir is omitted; got ${JSON.stringify(winRoslyn)}`
  );
  assert.strictEqual(winRoslyn.serverBin, "C:\\Users\\alice\\.dotnet\\tools\\roslyn-language-server.exe");

  // 2. POSIX: 3-arg call with HOME in env (homeDir omitted)
  const linuxRoslyn = resolveRoslynServer(
    { PATH: "", HOME: "/home/virtual-alice" },
    "linux",
    makeFsProbe({ files: ["/home/virtual-alice/.dotnet/tools/roslyn-language-server"] }, "linux")
  );
  assert.strictEqual(
    linuxRoslyn.ok,
    true,
    `resolveRoslynServer must honor env.HOME on posix when homeDir is omitted; got ${JSON.stringify(linuxRoslyn)}`
  );
  assert.strictEqual(linuxRoslyn.serverBin, "/home/virtual-alice/.dotnet/tools/roslyn-language-server");
});

// ===========================================================================
// [P1-F4] src/cli/diskSync.ts: Creating a NEW C# manifest (Directory.Build.props
// or a new LibB/LibB.csproj) after priming NEVER invalidates or restarts Roslyn!
// ===========================================================================
test("P1-F4: DiskSync invalidates and restarts Roslyn when a new .csproj or Directory.Build.props is created", async () => {
  const { ProjectPool, DiskSync } = getPoolAndSync();
  const ws = mkTempDir("c84adv-f4-");
  writeFiles(ws, {
    "A/A.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "A/A.cs": "namespace A; public class Alpha {}\n",
  });
  const aUri = pathToFileURL(path.join(ws, "A/A.cs")).href;

  const tracePath = path.join(ws, "trace.jsonl");
  const fakeBin = writeFakeRoslyn(path.join(ws, "fake-roslyn"), { tracePath });

  await withEnv({ C80_ROSLYN_BIN: fakeBin }, async () => {
    const pool = new ProjectPool();
    const disk = new DiskSync(pool);
    pool.setBeforeStart((root, lang) => disk.prime(root, lang));
    try {
      await pool.get(ws, "csharp");
      assert.strictEqual(await pool.waitReady(ws, "csharp", 10000), true);
      await disk.sync(ws, "csharp", [aUri]);

      const spawnsBefore = readTrace(tracePath).filter((e) => e.event === "spawn");
      for (const s of spawnsBefore) if (Number.isInteger(s.pid)) trackedPids.add(s.pid);
      assert.strictEqual(spawnsBefore.length, 1);

      // Create a brand new project B/B.csproj under ws!
      writeFiles(ws, {
        "B/B.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
        "B/B.cs": "namespace B; public class Beta {}\n",
      });
      const sync1 = await disk.sync(ws, "csharp", [aUri]);
      const spawnsAfterCsproj = readTrace(tracePath).filter((e) => e.event === "spawn");
      for (const s of spawnsAfterCsproj) if (Number.isInteger(s.pid)) trackedPids.add(s.pid);

      assert.ok(
        sync1.invalidated >= 1 && spawnsAfterCsproj.length >= 2,
        `creating new B/B.csproj must invalidate and restart Roslyn; got sync=${JSON.stringify(sync1)}, spawns=${spawnsAfterCsproj.length}`
      );

      // Also verify project/open on the restarted Roslyn now includes B.csproj!
      const projOpens = readTrace(tracePath).filter((e) => e.event === "rpc" && e.method === "project/open");
      const lastProjects = projOpens[projOpens.length - 1]?.params?.projects || [];
      assert.ok(
        lastProjects.includes(pathToFileURL(path.join(ws, "B/B.csproj")).href),
        `restarted Roslyn must open new B/B.csproj; got ${JSON.stringify(lastProjects)}`
      );
    } finally {
      await pool.dispose();
    }
  });
});

// ===========================================================================
// [P1-F5] src/cli/diskSync.ts: manifestCache key omits projectRoot, so syncing
// a root solution consumes edits to an unreferenced sibling .csproj and prevents
// the sibling extractor from ever restarting!
// ===========================================================================
test("P1-F5: DiskSync manifestCache must not let root solution sync consume manifest edits of a warm sibling .csproj extractor", async () => {
  const { ProjectPool, DiskSync } = getPoolAndSync();
  const repo = mkTempDir("c84adv-f5-");
  const sibRoot = path.join(repo, "tools/Standalone");
  const sibCsproj = path.join(sibRoot, "Standalone.csproj");
  writeFiles(repo, {
    "Repo.sln": [
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"',
      "EndProject",
      "",
    ].join("\n"),
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/App.cs": "namespace App; public class App {}\n",
    "tools/Standalone/Standalone.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n',
    "tools/Standalone/Tool.cs": "namespace Tool; public class Tool {}\n",
  });
  const appUri = pathToFileURL(path.join(repo, "src/App/App.cs")).href;
  const toolUri = pathToFileURL(path.join(sibRoot, "Tool.cs")).href;

  const tracePath = path.join(repo, "trace.jsonl");
  const fakeBin = writeFakeRoslyn(path.join(repo, "fake-roslyn"), { tracePath });

  await withEnv({ C80_ROSLYN_BIN: fakeBin }, async () => {
    const pool = new ProjectPool();
    const disk = new DiskSync(pool);
    pool.setBeforeStart((root, lang) => disk.prime(root, lang));
    try {
      // Warm BOTH the solution root AND the unreferenced sibling project root.
      await pool.get(repo, "csharp");
      await pool.waitReady(repo, "csharp", 10000);
      await pool.get(sibRoot, "csharp");
      await pool.waitReady(sibRoot, "csharp", 10000);
      await disk.sync(repo, "csharp", [appUri]);
      await disk.sync(sibRoot, "csharp", [toolUri]);

      for (const ev of readTrace(tracePath)) {
        if (ev.event === "spawn" && Number.isInteger(ev.pid)) trackedPids.add(ev.pid);
      }

      // Edit Standalone.csproj!
      fs.writeFileSync(
        sibCsproj,
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><!-- changed --></PropertyGroup></Project>\n'
      );
      const future = Math.floor(Date.now() / 1000) + 15;
      fs.utimesSync(sibCsproj, future, future);

      // Sync the solution root FIRST, then sync the sibling root!
      await disk.sync(repo, "csharp", [appUri]);
      const sibSync = await disk.sync(sibRoot, "csharp", [toolUri]);

      for (const ev of readTrace(tracePath)) {
        if (ev.event === "spawn" && Number.isInteger(ev.pid)) trackedPids.add(ev.pid);
      }
      const st = await pool.status();
      const sibEntry = st.find((e) => e.languageId === "csharp" && canon(e.projectRoot) === canon(sibRoot));

      assert.ok(
        sibSync.invalidated >= 1 && sibEntry && sibEntry.invalidations >= 1,
        `sibling extractor at ${sibRoot} MUST observe its own Standalone.csproj edit and restart even after root solution synced; got sibSync=${JSON.stringify(sibSync)}, sibEntry=${JSON.stringify(sibEntry)}`
      );
    } finally {
      await pool.dispose();
    }
  });
});

// ===========================================================================
// [P1-F6] Live Roslyn: editing an unopened collaborator .cs file or creating
// a new .cs file is NOT visible on the immediately following query because
// CsLspExtractor.notifyWatchedFiles has no settle barrier!
// ===========================================================================
test("P1-F6: live Roslyn sees edited unopened .cs file and newly created .cs file on the very next query (one-query guarantee)", async (t) => {
  const { resolveRoslynServer } = getDiscovery();
  const resolved = resolveRoslynServer();
  if (!resolved.ok) {
    t.skip("no local Roslyn server installed on host");
    return;
  }

  const ws = mkTempDir("c84adv-f6-");
  const rt = mkRuntimeDir("c84adv-f6rt-");
  trackedDaemons.push({ root: ws, runtimeDir: rt });

  const innerPath = path.join(ws, "src/App/Inner.cs");
  writeFiles(ws, {
    "WatchDemo.sln": [
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{11111111-1111-1111-1111-111111111111}"',
      "EndProject",
      "",
    ].join("\n"),
    "src/App/App.csproj": [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup>",
      "    <TargetFramework>net10.0</TargetFramework>",
      "    <OutputType>Library</OutputType>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n"),
    "src/App/Outer.cs": "namespace Demo;\npublic sealed class Outer {\n    public Inner Child { get; set; } = new Inner();\n}\n",
    "src/App/Inner.cs": "namespace Demo;\npublic sealed class Inner {\n    public int Alpha { get; set; }\n}\n",
  });

  const env = { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "600000" };
  try {
    const warm = spawnSync(process.execPath, [C80_BIN, "warm", "--root", ws, "--lang", "csharp", "--json"], {
      cwd: ws,
      env,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout} ${warm.stderr}`);
    const warmEnv = JSON.parse(warm.stdout.trim());
    trackedPids.add(warmEnv.result.pid);
    const sock = warmEnv.result.socketPath;

    const deadline = Date.now() + 25000;
    let ready = false;
    while (Date.now() < deadline) {
      const st = await rpcRaw(sock, "status");
      const cs = (st.result?.extractors || []).find((e) => e.languageId === "csharp");
      if (cs && cs.state === "ready") {
        ready = true;
        break;
      }
      if (cs && cs.state === "error") {
        assert.fail(`Roslyn entered error state: ${JSON.stringify(cs)}`);
      }
      await sleep(150);
    }
    assert.strictEqual(ready, true, "Roslyn must reach ready");

    // Initial shape establishes Outer.cs open while Inner.cs remains unopened.
    const s1 = await rpcRaw(sock, "shape", { projectRoot: ws, languageId: "csharp", typeName: "Outer", waitReadyMs: 15000 });
    assert.strictEqual(s1.ok, true);
    assert.ok(s1.result?.defs?.some((d) => d.name === "Inner" && d.def.includes("Alpha")));

    // 1. Edit UNOPENED Inner.cs on disk and immediately query shape Outer (no sleep!).
    fs.writeFileSync(
      innerPath,
      'namespace Demo;\npublic sealed class Inner {\n    public int Alpha { get; set; }\n    public string FreshField { get; set; } = "";\n}\n'
    );
    const future = Math.floor(Date.now() / 1000) + 15;
    fs.utimesSync(innerPath, future, future);

    const s2 = await rpcRaw(sock, "shape", { projectRoot: ws, languageId: "csharp", typeName: "Outer", waitReadyMs: 15000 });
    assert.strictEqual(s2.ok, true);
    const innerDef = s2.result?.defs?.find((d) => d.name === "Inner")?.def || "";
    assert.ok(
      innerDef.includes("FreshField"),
      `edited unopened Inner.cs must be visible within ONE query; got stale Inner def: ${JSON.stringify(innerDef)}`
    );

    // 2. Create brand new FreshType.cs on disk and immediately resolveType FreshType (no sleep!).
    fs.writeFileSync(
      path.join(ws, "src/App/FreshType.cs"),
      "namespace Demo;\npublic sealed class FreshType { public int X { get; set; } }\n"
    );
    const rFresh = await rpcRaw(sock, "resolveType", {
      projectRoot: ws,
      languageId: "csharp",
      name: "FreshType",
      waitReadyMs: 15000,
    });
    assert.strictEqual(rFresh.ok, true);
    assert.ok(
      rFresh.result && typeof rFresh.result.uri === "string" && rFresh.result.uri.endsWith("FreshType.cs"),
      `newly created FreshType.cs must be visible within ONE query; got ${JSON.stringify(rFresh)}`
    );
  } finally {
    stopDaemonSync(ws, rt);
  }
});

// ===========================================================================
// [P1-F7] src/core/csLspExtractor.ts: membersOfType under lazyOpen: false
// disables resolutionReachedWrongTree when defCursor.uri is not in this.texts,
// silently fabricating the enclosing class's members for a wrong-tree reference!
// ===========================================================================
test("P1-F7: CsLspExtractor.membersOfType enforces resolutionReachedWrongTree even under lazyOpen: false on unopened files", async () => {
  const { CsLspExtractor } = getCsExtractor();
  const dir = mkTempDir("c84adv-f7-");
  const csPath = path.join(dir, "Outer.cs");
  const slnPath = path.join(dir, "Demo.sln");
  const csText = [
    "namespace Demo;",
    "public class Outer {",
    "    public MissingType Field;",
    "    public int OwnProp { get; set; }",
    "}",
    "",
  ].join("\n");
  writeFiles(dir, {
    "Demo.sln": "\n",
    "Outer.cs": csText,
  });
  const csUri = pathToFileURL(csPath).href;

  const tracePath = path.join(dir, "trace.jsonl");
  const fakeBin = writeFakeRoslyn(path.join(dir, "fake-roslyn"), {
    tracePath,
    documentSymbolsByUri: {
      [csUri]: [
        {
          name: "Outer",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 4, character: 1 } },
          selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } },
          children: [
            {
              name: "OwnProp : int",
              kind: 7,
              range: { start: { line: 3, character: 4 }, end: { line: 3, character: 38 } },
              selectionRange: { start: { line: 3, character: 15 }, end: { line: 3, character: 22 } },
            },
          ],
        },
      ],
    },
  });

  // Cursor sits on `MissingType` inside `Outer` (line 2, char 11) — wrong-tree!
  const wrongTreeCursor = { uri: csUri, line: 2, character: 11 };

  // Baseline: lazyOpen: true correctly refuses with [].
  const exLazy = await CsLspExtractor.start({ projectRoot: dir, serverBin: fakeBin, solution: slnPath, lazyOpen: true });
  try {
    await exLazy.whenReady(5000);
    const lazyMembers = await exLazy.membersOfType(wrongTreeCursor);
    assert.deepStrictEqual(lazyMembers, [], "precondition: lazyOpen=true refuses wrong-tree cursor with []");
  } finally {
    exLazy.dispose();
  }

  // Under lazyOpen: false (daemon pool mode) on an unopened file, membersOfType
  // MUST still refuse with [] (without emitting didOpen!), NEVER fabricate Outer.OwnProp!
  const exStrict = await CsLspExtractor.start({ projectRoot: dir, serverBin: fakeBin, solution: slnPath, lazyOpen: false });
  try {
    await exStrict.whenReady(5000);
    const strictMembers = await exStrict.membersOfType(wrongTreeCursor);
    assert.deepStrictEqual(
      strictMembers,
      [],
      `lazyOpen=false on unopened file must NOT fabricate enclosing class members; got ${JSON.stringify(strictMembers)}`
    );
    assert.deepStrictEqual(exStrict.trackedUris(), [], "must still emit zero didOpen under lazyOpen=false");
  } finally {
    exStrict.dispose();
  }
});

// ===========================================================================
// [P1-F8] src/cli/c80d.ts: shape on C# never collects/opens unopened workspace
// collaborator .cs files under pool.withWrite + disk.sync before retrying when
// Roslyn requires open documents (violates session-v84/goal.md:93)!
// ===========================================================================
test("P1-F8: c80d shape pre-opens unopened C# collaborator files under pool.withWrite and retries when Roslyn requires open docs", async () => {
  const ws = mkTempDir("c84adv-f8-");
  const rt = mkRuntimeDir("c84adv-f8rt-");
  trackedDaemons.push({ root: ws, runtimeDir: rt });

  const outerPath = path.join(ws, "src/App/Outer.cs");
  const innerPath = path.join(ws, "src/App/Inner.cs");
  const outerText = "namespace Demo;\npublic class Outer {\n    public Inner Child;\n}\n";
  const innerText = "namespace Demo;\npublic class Inner {\n    public int Value;\n}\n";
  writeFiles(ws, {
    "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/Outer.cs": outerText,
    "src/App/Inner.cs": innerText,
  });
  const outerUri = pathToFileURL(outerPath).href;
  const innerUri = pathToFileURL(innerPath).href;

  const binDir = mkTempDir("c84adv-f8bin-");
  const tracePath = path.join(binDir, "trace.jsonl");
  // Strict Roslyn mock that returns [] for textDocument/documentSymbol unless the URI was opened via didOpen!
  const fakeBin = writeFakeRoslyn(path.join(binDir, "fake-roslyn"), {
    tracePath,
    requireOpenForDocSymbols: true,
    workspaceSymbols: [
      {
        name: "Outer",
        kind: 5,
        containerName: "Demo",
        location: { uri: outerUri, range: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } } },
      },
      {
        name: "Inner",
        kind: 5,
        containerName: "Demo",
        location: { uri: innerUri, range: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } } },
      },
    ],
    documentSymbolsByUri: {
      [outerUri]: [
        {
          name: "Outer",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
          selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } },
          children: [
            {
              name: "Child",
              detail: "Child : Inner",
              kind: 8,
              range: { start: { line: 2, character: 4 }, end: { line: 2, character: 23 } },
              selectionRange: { start: { line: 2, character: 17 }, end: { line: 2, character: 22 } },
            },
          ],
        },
      ],
      [innerUri]: [
        {
          name: "Inner",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
          selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } },
          children: [
            {
              name: "Value",
              detail: "Value : int",
              kind: 8,
              range: { start: { line: 2, character: 4 }, end: { line: 2, character: 21 } },
              selectionRange: { start: { line: 2, character: 15 }, end: { line: 2, character: 20 } },
            },
          ],
        },
      ],
    },
    definitionsByKey: {
      [`${outerUri}:1:13`]: [{ uri: outerUri, range: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } } }],
      [`${outerUri}:2:11`]: [{ uri: innerUri, range: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } } }],
      [`${innerUri}:1:13`]: [{ uri: innerUri, range: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } } }],
    },
    hoverByUri: {
      [outerUri]: { contents: { kind: "plaintext", value: "class Demo.Outer" } },
      [innerUri]: { contents: { kind: "plaintext", value: "class Demo.Inner" } },
    },
  });

  const envExtra = { C80_ROSLYN_BIN: fakeBin };
  try {
    const warm = spawnSync(process.execPath, [C80_BIN, "warm", "--root", ws, "--lang", "csharp", "--json"], {
      cwd: ws,
      env: { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "600000", ...envExtra },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(warm.status, 0);
    const warmEnv = JSON.parse(warm.stdout.trim());
    trackedPids.add(warmEnv.result.pid);
    const sock = warmEnv.result.socketPath;

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const st = await rpcRaw(sock, "status");
      const cs = (st.result?.extractors || []).find((e) => e.languageId === "csharp");
      if (cs && cs.state === "ready") break;
      await sleep(50);
    }

    const shapeRes = await rpcRaw(sock, "shape", {
      projectRoot: ws,
      languageId: "csharp",
      typeName: "Outer",
      waitReadyMs: 10000,
    });
    assert.strictEqual(shapeRes.ok, true, `shape failed: ${JSON.stringify(shapeRes)}`);
    const outerDef = (shapeRes.result?.defs || []).find((d) => d.name === "Outer");
    assert.ok(
      outerDef && outerDef.def.includes("Child : Inner"),
      `precondition: root Outer.cs (pre-opened) must render Child : Inner; got ${JSON.stringify(shapeRes.result)}`
    );
    const innerDef = (shapeRes.result?.defs || []).find((d) => d.name === "Inner");
    assert.ok(
      innerDef && innerDef.def.includes("Value"),
      `c80d shape must open collaborator Inner.cs under pool.withWrite and retry so Inner's fields render; got ${JSON.stringify(shapeRes.result)}`
    );
  } finally {
    stopDaemonSync(ws, rt, envExtra);
  }
});

// ===========================================================================
// [P1-F9] src/core/csLspExtractor.ts: CsLspExtractor.start leaks /tmp/cs-lsp-log-*
// if spawn() throws synchronously (because mkdtempSync runs outside try/catch)!
// ===========================================================================
test("P1-F9: CsLspExtractor.start cleans up cs-lsp-log-* when spawn throws synchronously", async () => {
  const { CsLspExtractor } = getCsExtractor();
  const dir = mkTempDir("c84adv-f9-");
  const sln = path.join(dir, "Demo.sln");
  fs.writeFileSync(sln, "\n");

  const before = new Set(listCsLspLogDirs());
  await assert.rejects(
    () =>
      CsLspExtractor.start({
        projectRoot: dir,
        serverBin: "/tmp/invalid\0roslyn-bin",
        solution: sln,
      }),
    Error
  );
  const leaked = listCsLspLogDirs().filter((d) => !before.has(d));
  try {
    assert.deepStrictEqual(
      leaked,
      [],
      `CsLspExtractor.start leaked cs-lsp-log-* dir(s) on synchronous spawn() error: ${JSON.stringify(leaked)}`
    );
  } finally {
    for (const d of leaked) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});
