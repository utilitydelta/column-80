"use strict";

// Implementation unit tests for session-v84 Phase 1:
//   - scripts/stage-cli-pkg.mjs AST guard edge cases
//   - src/cli/roslynDiscovery.ts cross-platform edge cases
//   - src/core/csLspExtractor.ts validation, cleanup, multi-csproj, lazyOpen
//   - src/cli/projectPool.ts & src/cli/diskSync.ts C# wiring & RW-lock invariant
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");

const tempDirs = [];
const bundleCleanups = [];
const trackedDaemons = [];
const trackedPids = new Set();
const trackedLogDirs = new Set();

function listCsLogDirs(baseDir = os.tmpdir()) {
  try {
    return fs
      .readdirSync(baseDir)
      .filter((name) => name.startsWith("cs-lsp-log-"))
      .map((name) => path.join(baseDir, name));
  } catch {
    return [];
  }
}

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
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
  "c80-v84-p1-impl-disc",
  `export { resolveDotnetBin, resolveRoslynServer, discoverCSharpWorkspace, checkCSharpRestoreHealth, hasCSharpPackageReferences, collectCSharpManifests } from "../src/cli/roslynDiscovery";\n`
);
const getCsExtractor = loadBundleOnce(
  "c80-v84-p1-impl-csex",
  `export { CsLspExtractor } from "../src/core/csLspExtractor";\n`
);
const getPoolAndSync = loadBundleOnce(
  "c80-v84-p1-impl-pool",
  `export { ProjectPool, languagesAtRoot, projectRootForFile, projectRootForLanguage } from "../src/cli/projectPool";\n` +
    `export { DiskSync } from "../src/cli/diskSync";\n`
);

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

async function waitForTraceEvent(tracePath, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = readTrace(tracePath).find(predicate);
    if (hit) return hit;
    await sleep(15);
  }
  return null;
}

function writeFakeRoslyn(scriptPath, cfg) {
  const src = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const cfg = ${JSON.stringify(cfg)};
const record = (ev) => {
  if (!cfg.tracePath) return;
  fs.appendFileSync(cfg.tracePath, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");
};
record({ event: "spawn", argv: process.argv.slice(2) });
if (cfg.exitImmediately) process.exit(1);

const send = (m) => {
  const b = Buffer.from(JSON.stringify(m), "utf8");
  process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n");
  process.stdout.write(b);
};
let inSlow = false;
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
    if (msg.method) record({ event: "rpc", method: msg.method, params: msg.params, inSlow });
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { callHierarchyProvider: true, documentSymbolProvider: true } } });
    } else if (msg.method === "solution/open" || msg.method === "project/open") {
      send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    } else if (msg.method === "callHierarchy/incomingCalls" && cfg.slowDelayMs) {
      inSlow = true;
      record({ event: "slow-start" });
      setTimeout(() => {
        inSlow = false;
        record({ event: "slow-end" });
        send({ jsonrpc: "2.0", id: msg.id, result: [] });
      }, cfg.slowDelayMs);
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
    }
  }
});
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
  return scriptPath;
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
    try {
      spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
        cwd: fs.existsSync(root) ? root : os.tmpdir(),
        env: { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
        encoding: "utf8",
        timeout: 15000,
      });
    } catch {
      // best effort
    }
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
  for (const dir of trackedLogDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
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

test("stage-cli-pkg AST guard rejects obscured vscode imports and allows comments/strings", async () => {
  const { assertZeroVscodeCodeRefs } = await import(pathToFileURL(STAGE_SCRIPT).href);
  const dir = mkTempDir("c84p1-impl-ast-");

  const forbiddenRows = [
    { name: "template literal require", code: "const v = require(`vscode`);\n" },
    { name: "parenthesized specifier", code: 'const v = require(("vscode"));\n' },
    { name: "member require", code: 'const v = globalThis.require("vscode");\n' },
    { name: "bracket __require.resolve", code: 'const p = __require["resolve"]("vscode");\n' },
    { name: "re-export from vscode", code: 'export * from "vscode";\n' },
    { name: "TS import equals", code: 'import v = require("vscode");\n', ext: ".ts" },
    { name: "triple-slash path @types/vscode", code: '/// <reference path="./node_modules/@types/vscode/index.d.ts" />\n' },
    { name: "member createRequire call", code: 'const v = mod.createRequire(__filename)("vscode");\n' },
    { name: "bracket createRequire resolve", code: 'const p = mod["createRequire"](__filename)["resolve"]("vscode");\n' },
    { name: "comma-wrapped specifier", code: 'const v = require((0, "vscode"));\n' },
  ];
  for (let i = 0; i < forbiddenRows.length; i++) {
    const row = forbiddenRows[i];
    const file = path.join(dir, `bad-${i}${row.ext || ".cjs"}`);
    fs.writeFileSync(file, row.code, "utf8");
    assert.throws(() => assertZeroVscodeCodeRefs(file), Error, `must reject: ${row.name}`);
  }

  const allowedRows = [
    { name: "comment mentioning require vscode", code: '// do not call require("vscode")\nmodule.exports = 1;\n' },
    { name: "plain string mentioning @types/vscode", code: 'const msg = "avoid @types/vscode";\nmodule.exports = msg;\n' },
    { name: "extension path array", code: 'module.exports = [".vscode/extensions", ".vscode-server/extensions"];\n' },
    { name: "benign createRequire non-vscode module", code: 'const ts = createRequire(import.meta.url)("typescript");\nmodule.exports = ts;\n' },
  ];
  for (let i = 0; i < allowedRows.length; i++) {
    const row = allowedRows[i];
    const file = path.join(dir, `ok-${i}.cjs`);
    fs.writeFileSync(file, row.code, "utf8");
    assert.doesNotThrow(() => assertZeroVscodeCodeRefs(file), `must permit: ${row.name}`);
  }
});

test("roslynDiscovery handles Windows Path casing/quotes, prerelease semver, and DLL-without-dotnet fallback to native apphost", () => {
  const { resolveDotnetBin, resolveRoslynServer } = getDiscovery();

  // Case-insensitive `Path` + quoted PATH entry on Windows
  const winDotnet = resolveDotnetBin(
    { Path: '"C:\\Program Files\\Custom Dotnet";D:\\Other' },
    "win32",
    makeFsProbe({ files: ["C:\\Program Files\\Custom Dotnet\\dotnet.exe"] }, "win32"),
    "C:\\Users\\bob"
  );
  assert.strictEqual(winDotnet, "C:\\Program Files\\Custom Dotnet\\dotnet.exe");

  // DOTNET_CLI_HOME set without dotnet falls through to homeDir/.dotnet
  const fallbackHome = resolveDotnetBin(
    { PATH: "", DOTNET_CLI_HOME: "/empty-cli" },
    "linux",
    makeFsProbe({ files: ["/home/bob/.dotnet/dotnet"] }, "linux"),
    "/home/bob"
  );
  assert.strictEqual(fallbackHome, "/home/bob/.dotnet/dotnet");

  const home = "/home/semver2";
  // Numeric prerelease segment comparison + stable platform build > prerelease platform build
  const rPre = resolveRoslynServer(
    { PATH: "" },
    "linux",
    makeFsProbe(
      {
        files: [
          `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7-preview.2/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
          `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7-preview.10/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        ],
      },
      "linux"
    ),
    home
  );
  assert.strictEqual(rPre.ok, true);
  assert.ok(rPre.serverBin.includes("11.10.7-preview.10"), `expected preview.10 > preview.2, got ${rPre.serverBin}`);

  const rPlat = resolveRoslynServer(
    { PATH: "" },
    "linux",
    makeFsProbe(
      {
        files: [
          `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7-preview.1-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
          `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7-linux-x64/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        ],
      },
      "linux"
    ),
    home
  );
  assert.strictEqual(rPlat.ok, true);
  assert.ok(
    rPlat.serverBin.includes("11.10.7-linux-x64"),
    `stable platform build must beat prerelease platform build; got ${rPlat.serverBin}`
  );

  // Higher-version DLL with no dotnet falls through to lower-version native apphost
  const rNativeFallback = resolveRoslynServer(
    { PATH: "" },
    "linux",
    makeFsProbe(
      {
        files: [
          `${home}/.vscode/extensions/ms-dotnettools.csharp-12.0.0/.roslyn/Microsoft.CodeAnalysis.LanguageServer.dll`,
          `${home}/.vscode/extensions/ms-dotnettools.csharp-11.10.7/.roslyn/Microsoft.CodeAnalysis.LanguageServer`,
        ],
      },
      "linux"
    ),
    home
  );
  assert.strictEqual(rNativeFallback.ok, true);
  assert.strictEqual(rNativeFallback.kind, "bin");
  assert.ok(rNativeFallback.serverBin.includes("11.10.7"));
});

test("discoverCSharpWorkspace ignores XML comments, solution folders, depth > 4, and checkCSharpRestoreHealth ignores commented PackageReference", () => {
  const { discoverCSharpWorkspace, checkCSharpRestoreHealth } = getDiscovery();

  const root = mkTempDir("c84p1-impl-ws-");
  writeFiles(root, {
    "Modern.slnx": [
      "<Solution>",
      '  <!-- <Project Path="Ghost/Ghost.csproj" /> -->',
      '  <Project Path="Real/Real.csproj" />',
      "</Solution>",
    ].join("\n"),
    "Real/Real.csproj": '<Project Sdk="Microsoft.NET.Sdk"><!-- <PackageReference Include="Fake" Version="1.0.0" /> --></Project>\n',
    "Real/App.cs": "public class App {}\n",
    "Ghost/Ghost.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "Ghost/Ghost.cs": "public class Ghost {}\n",
  });

  const wsReal = discoverCSharpWorkspace(path.join(root, "Real/App.cs"), root);
  assert.strictEqual(wsReal.mode, "solution");
  assert.deepStrictEqual(wsReal.projects.map(canon), [canon(path.join(root, "Real/Real.csproj"))]);

  // Commented-out Ghost.csproj is NOT referenced -> falls back to projects mode rooted at Ghost
  const wsGhost = discoverCSharpWorkspace(path.join(root, "Ghost/Ghost.cs"), root);
  assert.strictEqual(wsGhost.mode, "projects");
  assert.strictEqual(canon(wsGhost.projectRoot), canon(path.join(root, "Ghost")));

  // Commented-out <PackageReference must NOT falsely flag unrestored
  const health = checkCSharpRestoreHealth([path.join(root, "Real/Real.csproj"), path.join(root, "Real/Real.csproj")]);
  assert.strictEqual(health.restored, true);
  assert.deepStrictEqual(health.unrestoredProjects, []);
  assert.strictEqual(health.warning, undefined);

  // Depth-4 boundary (depth 4 included, depth 5 excluded)
  const deep = mkTempDir("c84p1-impl-deep-");
  writeFiles(deep, {
    "d1/d2/d3/d4/Ok.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "d1/d2/d3/d4/d5/TooDeep.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
  });
  const wsDeep = discoverCSharpWorkspace(deep, deep);
  assert.ok(wsDeep);
  assert.deepStrictEqual(wsDeep.projects.map(canon), [canon(path.join(deep, "d1/d2/d3/d4/Ok.csproj"))]);
});

test("CsLspExtractor validates start options without leaking log dirs, cleans up on init failure, and preserves os.tmpdir on 2-arg dispose", async () => {
  const { CsLspExtractor } = getCsExtractor();
  const dir = mkTempDir("c84p1-impl-cs-");
  const sln = path.join(dir, "Demo.sln");
  const projA = path.join(dir, "A.csproj");
  const projB = path.join(dir, "B.csproj");
  writeFiles(dir, {
    "Demo.sln": "\n",
    "A.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "B.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
  });

  // Isolate TMPDIR so parallel test processes creating cs-lsp-log-* dirs never
  // pollute this test's leak assertions.
  const isolatedTmp = mkTempDir("c84p1-impl-tmp-");
  await withEnv({ TMPDIR: isolatedTmp, TMP: isolatedTmp, TEMP: isolatedTmp }, async () => {
    await assert.rejects(
      () => CsLspExtractor.start({ projectRoot: dir, solution: sln }),
      /serverBin or serverDll/
    );
    await assert.rejects(
      () => CsLspExtractor.start({ projectRoot: dir, serverBin: "/bin/true" }),
      /solution or csproj/
    );
    assert.deepStrictEqual(
      listCsLogDirs(isolatedTmp),
      [],
      "invalid start options must not leak cs-lsp-log-* dirs"
    );

    // Init failure (server exits immediately) must clean up its log dir
    const crashTrace = path.join(dir, "crash.jsonl");
    const crashBin = writeFakeRoslyn(path.join(dir, "crash-roslyn"), { tracePath: crashTrace, exitImmediately: true });
    await assert.rejects(
      () => CsLspExtractor.start({ projectRoot: dir, serverBin: crashBin, solution: sln }),
      /exited before replying/
    );
    const crashSpawn = readTrace(crashTrace).find((e) => e.event === "spawn");
    const logIdx = crashSpawn?.argv?.indexOf("--extensionLogDirectory") ?? -1;
    if (logIdx >= 0 && typeof crashSpawn.argv[logIdx + 1] === "string") {
      assert.strictEqual(
        fs.existsSync(crashSpawn.argv[logIdx + 1]),
        false,
        "failed start must clean up its exact cs-lsp-log-* dir"
      );
    }
    assert.deepStrictEqual(
      listCsLogDirs(isolatedTmp),
      [],
      "failed start must clean up cs-lsp-log-* dir"
    );
  });

  // 2-arg constructor dispose must NOT delete os.tmpdir()
  const fakeProc = new EventEmitter();
  fakeProc.stdout = new EventEmitter();
  fakeProc.stderr = new EventEmitter();
  fakeProc.stdin = { write() { return true; } };
  fakeProc.kill = () => true;
  const ex2 = new CsLspExtractor(fakeProc, os.tmpdir());
  ex2.dispose();
  assert.strictEqual(fs.existsSync(os.tmpdir()), true, "2-arg dispose must never remove os.tmpdir()");

  // Multi-csproj project/open normalizes mixed fs paths and file:// URIs
  const tracePath = path.join(dir, "multi.jsonl");
  const okBin = writeFakeRoslyn(path.join(dir, "ok-roslyn"), { tracePath });
  const exMulti = await CsLspExtractor.start({
    projectRoot: dir,
    serverBin: okBin,
    csproj: [projA, pathToFileURL(projB).href],
    lazyOpen: false,
  });
  try {
    await exMulti.whenReady(5000);
    const projOpen = await waitForTraceEvent(tracePath, (e) => e.event === "rpc" && e.method === "project/open", 3000);
    assert.ok(projOpen);
    assert.deepStrictEqual(projOpen.params.projects, [pathToFileURL(projA).href, pathToFileURL(projB).href]);
  } finally {
    exMulti.dispose();
  }
});

test("ProjectPool languagesAtRoot returns structured entries, deduplicates solution projects, and enforces RW-lock zero-didOpen-in-withRead", async () => {
  const { ProjectPool, languagesAtRoot } = getPoolAndSync();
  const ws = mkTempDir("c84p1-impl-pool-");
  const csPath = path.join(ws, "src/App/App.cs");
  const csText = "namespace App; public class App { public int Run() => 1; }\n";
  writeFiles(ws, {
    "App.slnx": '<Solution><Project Path="src/App/App.csproj" /></Solution>\n',
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/App.cs": csText,
  });

  const entries = languagesAtRoot(ws);
  const csEntries = entries.filter((e) => e.languageId === "csharp");
  assert.strictEqual(csEntries.length, 1, `referenced subproject must dedupe onto .slnx root; got ${JSON.stringify(csEntries)}`);
  assert.strictEqual(canon(csEntries[0].projectRoot), canon(ws));

  const tracePath = path.join(ws, "rw.jsonl");
  const fakeBin = writeFakeRoslyn(path.join(ws, "fake-roslyn"), { tracePath, slowDelayMs: 300 });
  const csUri = pathToFileURL(csPath).href;

  await withEnv({ C80_ROSLYN_BIN: fakeBin }, async () => {
    const pool = new ProjectPool();
    try {
      await pool.get(ws, "csharp");
      assert.strictEqual(await pool.waitReady(ws, "csharp", 10000), true);
      for (const ev of readTrace(tracePath)) {
        if (ev.event === "spawn" && Number.isInteger(ev.pid)) trackedPids.add(ev.pid);
      }
      fs.writeFileSync(tracePath, "", "utf8");

      const slowItem = {
        name: "Run",
        kind: 6,
        uri: csUri,
        range: { start: { line: 0, character: 34 }, end: { line: 0, character: 55 } },
        selectionRange: { start: { line: 0, character: 45 }, end: { line: 0, character: 48 } },
      };

      const slowRead = pool.withRead(ws, "csharp", (h) => h.incomingCalls(slowItem));
      assert.ok(await waitForTraceEvent(tracePath, (e) => e.event === "slow-start", 3000));

      const siblingRead = pool.withRead(ws, "csharp", (h) => h.documentSymbols(csUri));
      const queuedWrite = pool.withWrite(ws, "csharp", (h) => h.ensureOpen(csUri, csText));
      await Promise.all([slowRead, siblingRead, queuedWrite]);

      const didOpen = await waitForTraceEvent(
        tracePath,
        (e) => e.event === "rpc" && e.method === "textDocument/didOpen" && e.params?.textDocument?.uri === csUri,
        3000
      );
      assert.ok(didOpen, "queued withWrite ensureOpen must emit textDocument/didOpen");
      assert.strictEqual(didOpen.inSlow, false, "textDocument/didOpen must never fire while pool.withRead is active");

      const events = readTrace(tracePath);
      const docSymInSlow = events.find(
        (e) => e.event === "rpc" && e.method === "textDocument/documentSymbol" && e.inSlow === true
      );
      assert.ok(docSymInSlow, "sibling withRead must run concurrently without mutating overlays");
    } finally {
      await pool.dispose();
    }
  });
});

test("DiskSync C# manifest lifecycle: Directory.Build.props create/delete invalidates once, solution ignores unreferenced sibling .csproj, and tracks transitive ProjectReference", async () => {
  const { ProjectPool, DiskSync } = getPoolAndSync();
  const repo = mkTempDir("c84p1-impl-man-");
  const propsPath = path.join(repo, "Directory.Build.props");
  const sharedCsproj = path.join(repo, "src/Shared/Shared.csproj");
  const sibRoot = path.join(repo, "tools/Standalone");
  const sibCsproj = path.join(sibRoot, "Standalone.csproj");

  writeFiles(repo, {
    "Repo.sln": [
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"',
      "EndProject",
      "",
    ].join("\n"),
    "src/App/App.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\Shared\\Shared.csproj" /></ItemGroup></Project>\n',
    "src/App/App.cs": "namespace App; public class App {}\n",
    "src/Shared/Shared.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/Shared/Shared.cs": "namespace Shared; public class Shared {}\n",
    "tools/Standalone/Standalone.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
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
      await pool.get(repo, "csharp");
      await pool.waitReady(repo, "csharp", 10000);
      await pool.get(sibRoot, "csharp");
      await pool.waitReady(sibRoot, "csharp", 10000);
      await disk.sync(repo, "csharp", [appUri]);
      await disk.sync(sibRoot, "csharp", [toolUri]);

      // 1. Editing unreferenced sibling Standalone.csproj must NOT restart Repo.sln
      fs.writeFileSync(sibCsproj, '<Project Sdk="Microsoft.NET.Sdk"><!-- sib-edit --></Project>\n');
      const t1 = Math.floor(Date.now() / 1000) + 10;
      fs.utimesSync(sibCsproj, t1, t1);
      const repoSyncAfterSibEdit = await disk.sync(repo, "csharp", [appUri]);
      assert.strictEqual(repoSyncAfterSibEdit.invalidated, 0, "solution root must not restart on unreferenced sibling .csproj edit");
      const sibSyncAfterSibEdit = await disk.sync(sibRoot, "csharp", [toolUri]);
      assert.ok(sibSyncAfterSibEdit.invalidated >= 1, "sibling root must invalidate on its own .csproj edit");

      // 2. Editing transitive <ProjectReference> Shared.csproj MUST restart Repo.sln
      fs.writeFileSync(sharedCsproj, '<Project Sdk="Microsoft.NET.Sdk"><!-- shared-edit --></Project>\n');
      const t2 = Math.floor(Date.now() / 1000) + 20;
      fs.utimesSync(sharedCsproj, t2, t2);
      const repoSyncAfterShared = await disk.sync(repo, "csharp", [appUri]);
      assert.ok(repoSyncAfterShared.invalidated >= 1, "solution root must invalidate on transitive ProjectReference edit");
      assert.strictEqual((await disk.sync(repo, "csharp", [appUri])).invalidated, 0, "steady-state sync must not re-invalidate");

      // 3. Creating and deleting Directory.Build.props each invalidate once
      fs.writeFileSync(propsPath, "<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>\n");
      assert.ok((await disk.sync(repo, "csharp", [appUri])).invalidated >= 1, "creating Directory.Build.props must invalidate");
      assert.strictEqual((await disk.sync(repo, "csharp", [appUri])).invalidated, 0, "steady-state after props create must not re-invalidate");
      fs.unlinkSync(propsPath);
      assert.ok((await disk.sync(repo, "csharp", [appUri])).invalidated >= 1, "deleting Directory.Build.props must invalidate");
      assert.strictEqual((await disk.sync(repo, "csharp", [appUri])).invalidated, 0, "steady-state after props delete must not re-invalidate");

      for (const ev of readTrace(tracePath)) {
        if (ev.event === "spawn" && Number.isInteger(ev.pid)) trackedPids.add(ev.pid);
      }
    } finally {
      await pool.dispose();
    }
  });
});

test("c80d shapeBatch and pack retry unopened C# collaborator files under pool.withWrite when Roslyn requires open docs", async () => {
  const ws = mkTempDir("c84p1-impl-collab-");
  const rt = mkTempDir("c84p1-impl-collabrt-");
  try { fs.chmodSync(rt, 0o700); } catch { /* ignore */ }
  trackedDaemons.push({ root: ws, runtimeDir: rt });

  const runnerPath = path.join(ws, "src/App/Runner.cs");
  const outerPath = path.join(ws, "src/App/Outer.cs");
  const innerPath = path.join(ws, "src/App/Inner.cs");
  writeFiles(ws, {
    "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/Runner.cs": "namespace Demo;\npublic class Runner {\n    public int Run(Inner x) {\n        return x.Value;\n    }\n}\n",
    "src/App/Outer.cs": "namespace Demo;\npublic class Outer {\n    public Inner Child;\n}\n",
    "src/App/Inner.cs": "namespace Demo;\npublic class Inner {\n    public int Value;\n}\n",
  });
  const runnerUri = pathToFileURL(runnerPath).href;
  const outerUri = pathToFileURL(outerPath).href;
  const innerUri = pathToFileURL(innerPath).href;

  const binDir = mkTempDir("c84p1-impl-collabbin-");
  const fakeScript = path.join(binDir, "strict-roslyn");
  const cfg = {
    workspaceSymbols: [
      { name: "Outer", kind: 5, containerName: "Demo", location: { uri: outerUri, range: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } } } },
      { name: "Inner", kind: 5, containerName: "Demo", location: { uri: innerUri, range: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } } } },
    ],
    documentSymbolsByUri: {
      [runnerUri]: [
        {
          name: "Runner",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 5, character: 1 } },
          selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 19 } },
          children: [
            {
              name: "Run",
              kind: 6,
              range: { start: { line: 2, character: 4 }, end: { line: 4, character: 5 } },
              selectionRange: { start: { line: 2, character: 15 }, end: { line: 2, character: 18 } },
            },
          ],
        },
      ],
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
  };
  fs.writeFileSync(
    fakeScript,
    `#!/usr/bin/env node
"use strict";
const cfg = ${JSON.stringify(cfg)};
const openUris = new Set();
const send = (m) => { const b = Buffer.from(JSON.stringify(m), "utf8"); process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n"); process.stdout.write(b); };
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
    if (msg.method === "textDocument/didOpen") { if (msg.params?.textDocument?.uri) openUris.add(msg.params.textDocument.uri); continue; }
    if (msg.method === "textDocument/didClose") { if (msg.params?.textDocument?.uri) openUris.delete(msg.params.textDocument.uri); continue; }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true, documentSymbolProvider: true, workspaceSymbolProvider: true, callHierarchyProvider: true } } });
    } else if (msg.method === "solution/open" || msg.method === "project/open") {
      send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    } else if (msg.method === "workspace/symbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: cfg.workspaceSymbols });
    } else if (msg.method === "textDocument/documentSymbol") {
      const uri = msg.params?.textDocument?.uri || "";
      send({ jsonrpc: "2.0", id: msg.id, result: openUris.has(uri) ? (cfg.documentSymbolsByUri[uri] || []) : [] });
    } else if (msg.method === "textDocument/definition") {
      const key = (msg.params?.textDocument?.uri || "") + ":" + msg.params?.position?.line + ":" + msg.params?.position?.character;
      send({ jsonrpc: "2.0", id: msg.id, result: cfg.definitionsByKey[key] || [] });
    } else if (msg.method === "textDocument/hover") {
      send({ jsonrpc: "2.0", id: msg.id, result: cfg.hoverByUri[msg.params?.textDocument?.uri || ""] || null });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
    }
  }
});
`,
    { mode: 0o755 }
  );

  const rpc = (socketPath, method, params) =>
    new Promise((resolve, reject) => {
      const sock = net.createConnection(socketPath);
      let buf = "";
      sock.on("error", reject);
      sock.on("connect", () => sock.write(JSON.stringify({ id: 1, method, params }) + "\n"));
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          sock.destroy();
          resolve(JSON.parse(buf.slice(0, nl)));
        }
      });
    });

  const envExtra = { C80_ROSLYN_BIN: fakeScript };
  const stopNow = () => {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", ws, "--json"], {
      cwd: ws,
      env: { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "600000", ...envExtra },
      encoding: "utf8",
      timeout: 15000,
    });
  };

  try {
    // 1. Test `pack` with unopened Inner.cs (only Runner.cs is pre-opened)
    const warm1 = spawnSync(process.execPath, [C80_BIN, "warm", "--root", ws, "--lang", "csharp", "--json"], {
      cwd: ws,
      env: { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "600000", ...envExtra },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(warm1.status, 0);
    const sock1 = JSON.parse(warm1.stdout.trim()).result.socketPath;
    trackedPids.add(JSON.parse(warm1.stdout.trim()).result.pid);
    for (let i = 0; i < 60; i++) {
      const st = await rpc(sock1, "status");
      if ((st.result?.extractors || []).some((e) => e.languageId === "csharp" && e.state === "ready")) break;
      await sleep(50);
    }

    const packRes = await rpc(sock1, "pack", {
      projectRoot: ws,
      workspaceRoot: ws,
      languageId: "csharp",
      file: runnerPath,
      target: { kind: "symbol", symbolSpec: "Runner.Run" },
      noCallers: true,
      noReach: true,
    });
    assert.strictEqual(packRes.ok, true, `pack failed: ${JSON.stringify(packRes)}`);
    assert.strictEqual(packRes.result?.status, "ok", `pack status failed: ${JSON.stringify(packRes.result)}`);
    const innerShape = (packRes.result?.result?.shapes || []).find((s) => s.typeName === "Inner");
    assert.ok(
      innerShape && innerShape.defs.some((d) => d.name === "Inner" && d.def.includes("Value")),
      `pack must retry unopened collaborator Inner.cs; got ${JSON.stringify(packRes.result)}`
    );
    stopNow();

    // 2. Fresh daemon: test `shapeBatch` with unopened collaborator Inner.cs
    const warm2 = spawnSync(process.execPath, [C80_BIN, "warm", "--root", ws, "--lang", "csharp", "--json"], {
      cwd: ws,
      env: { ...process.env, C80_RUNTIME_DIR: rt, C80_IDLE_MS: "600000", ...envExtra },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(warm2.status, 0);
    const sock2 = JSON.parse(warm2.stdout.trim()).result.socketPath;
    trackedPids.add(JSON.parse(warm2.stdout.trim()).result.pid);
    for (let i = 0; i < 60; i++) {
      const st = await rpc(sock2, "status");
      if ((st.result?.extractors || []).some((e) => e.languageId === "csharp" && e.state === "ready")) break;
      await sleep(50);
    }

    const batchRes = await rpc(sock2, "shapeBatch", {
      projectRoot: ws,
      languageId: "csharp",
      typeNames: ["Outer"],
      waitReadyMs: 10000,
    });
    assert.strictEqual(batchRes.ok, true, `shapeBatch failed: ${JSON.stringify(batchRes)}`);
    const outerItem = batchRes.result?.items?.[0];
    assert.strictEqual(outerItem?.status, "ok");
    const batchInner = (outerItem?.shape?.defs || []).find((d) => d.name === "Inner");
    assert.ok(
      batchInner && batchInner.def.includes("Value"),
      `shapeBatch must retry unopened collaborator Inner.cs; got ${JSON.stringify(batchRes.result)}`
    );
  } finally {
    stopNow();
  }
});

test("CsLspExtractor notifyWatchedFilesAndSettle lexes raw/verbatim/interpolated strings, chars, directives, delegates, and mixed batches", async () => {
  const { CsLspExtractor } = getCsExtractor();
  const dir = mkTempDir("c84p1-impl-cslex-");
  const sln = path.join(dir, "Demo.sln");

  const rows = [
    {
      file: "Verbatim.cs",
      expected: "RealVerbatim",
      code: [
        "namespace Demo;",
        '[System.ComponentModel.Description(@"class Fake1 ""class Fake2""',
        '/* unclosed in verbatim")]',
        "public class RealVerbatim {}",
        "/* trailing block */",
        "",
      ].join("\n"),
    },
    {
      file: "InterpolatedVerbatim.cs",
      expected: "RealInterpVerbatim",
      code: [
        "using System;",
        "namespace Demo;",
        'var s = $@"line1 {"class Fake1"} ""class Fake2""',
        '{DateTime.Now:HH\'h\'mm} /*";',
        "public struct RealInterpVerbatim {}",
        "/* trailing */",
        "",
      ].join("\n"),
    },
    {
      file: "RawStrings.cs",
      expected: "RealAfterRaw",
      code: [
        "\uFEFF#region Don't treat /* as comment or class FakeRegion",
        "namespace Demo;",
        'using System.ComponentModel;',
        '[Description("""',
        '  public class FakeRaw1 {}',
        '  /* unclosed inside raw */',
        '""")]',
        '[Description($$"""{{ "class FakeRaw2" }} /* {{DateTime.Now:HH\'h\'mm}} */ """)]',
        "public readonly record struct RealAfterRaw(int X);",
        "#endregion",
        "/* trailing block */",
        "",
      ].join("\r\n"),
    },
    {
      file: "GenericDelegate.cs",
      expected: "FetchAsync",
      code: [
        "using System.Collections.Generic;",
        "using System.Threading.Tasks;",
        "namespace Demo;",
        "public delegate Task<Dictionary<string, int[]?>>? FetchAsync<in T, out TResult>(T key);",
        "",
      ].join("\n"),
    },
    {
      file: "TupleRefDelegate.cs",
      expected: "MakePair",
      code: [
        "namespace Demo;",
        "public delegate (int A, string? B)? MakePair(int x);",
        "",
      ].join("\n"),
    },
    {
      file: "RefReadonlyDelegate.cs",
      expected: "Borrow",
      code: [
        "using System;",
        "namespace Demo;",
        "public delegate ref readonly Span<byte> Borrow(int len);",
        "",
      ].join("\n"),
    },
    {
      file: "AnonDelegateAndChars.cs",
      expected: "RealAfterAnon",
      code: [
        "using System;",
        "const char c1 = '\\'';",
        "const char c2 = '\\\\';",
        'const char c3 = \'"\';',
        'var s = $"prefix {"/*"} {DateTime.Now:HH\'h\'mm} {"class FakeInterp"}";',
        "Action<int> f = delegate (int x) { Console.WriteLine(x); };",
        "public file class RealAfterAnon {}",
        "/* trailing */",
        "",
      ].join("\n"),
    },
    {
      file: "VerbatimIdent.cs",
      expected: "event",
      code: "namespace Demo;\npublic record class @event(int Id);\n",
    },
  ];

  const files = {
    "Demo.sln": "\n",
    "TypelessAttrOnly.cs": '[assembly: System.Reflection.AssemblyTitle("Demo")]\n',
  };
  const wsByQuery = {};
  for (const row of rows) {
    files[row.file] = row.code;
    const uri = pathToFileURL(path.join(dir, row.file)).href;
    wsByQuery[row.expected] = [
      { name: row.expected, kind: 5, location: { uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } } },
    ];
  }
  writeFiles(dir, files);

  const tracePath = path.join(dir, "lex-trace.jsonl");
  const fakeScript = path.join(dir, "fake-lex-roslyn");
  fs.writeFileSync(
    fakeScript,
    `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const tracePath = ${JSON.stringify(tracePath)};
const wsByQuery = ${JSON.stringify(wsByQuery)};
const record = (ev) => fs.appendFileSync(tracePath, JSON.stringify({ pid: process.pid, ...ev }) + "\\n");
record({ event: "spawn" });
const send = (m) => { const b = Buffer.from(JSON.stringify(m), "utf8"); process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n"); process.stdout.write(b); };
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
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { workspaceSymbolProvider: true, documentSymbolProvider: true } } });
    } else if (msg.method === "solution/open" || msg.method === "project/open") {
      send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    } else if (msg.method === "workspace/symbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: wsByQuery[String(msg.params?.query || "")] || [] });
    } else if (msg.method === "textDocument/documentSymbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  }
});
`,
    { mode: 0o755 }
  );

  const ex = await CsLspExtractor.start({ projectRoot: dir, serverBin: fakeScript, solution: sln, lazyOpen: false });
  try {
    await ex.whenReady(5000);
    for (const ev of readTrace(tracePath)) {
      if (ev.event === "spawn" && Number.isInteger(ev.pid)) trackedPids.add(ev.pid);
    }
    fs.writeFileSync(tracePath, "", "utf8");

    // Put the typeless file FIRST in the batch to prove type-bearing files are probed first without starvation.
    const changes = [
      { uri: pathToFileURL(path.join(dir, "TypelessAttrOnly.cs")).href, type: 1 },
      ...rows.map((r) => ({ uri: pathToFileURL(path.join(dir, r.file)).href, type: 1 })),
    ];
    await ex.notifyWatchedFilesAndSettle(changes, 900);

    const rpcs = readTrace(tracePath).filter((e) => e.event === "rpc");
    const wsQueries = rpcs.filter((e) => e.method === "workspace/symbol").map((e) => e.params?.query);
    for (const row of rows) {
      assert.ok(
        wsQueries.includes(row.expected),
        `row ${row.file}: expected workspace/symbol probe for ${row.expected}; got ${JSON.stringify(wsQueries)}`
      );
    }
    const firstDocSymIdx = rpcs.findIndex((e) => e.method === "textDocument/documentSymbol");
    const lastWsSymIdx = rpcs.map((e) => e.method).lastIndexOf("workspace/symbol");
    assert.ok(
      firstDocSymIdx < 0 || lastWsSymIdx < firstDocSymIdx,
      "type-bearing files must be probed via workspace/symbol before typeless documentSymbol fallback"
    );
  } finally {
    ex.dispose();
  }
});

test("discoverCSharpWorkspace handles explicit .sln transitive closure, explicit .csproj without .sln, and empty .sln with zero vs nested .csproj", () => {
  const { discoverCSharpWorkspace } = getDiscovery();

  // 1. Explicit .sln startPath expands multi-hop transitive <ProjectReference> (A -> B -> C).
  const chain = mkTempDir("c84p1-impl-chain-");
  writeFiles(chain, {
    "Chain.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "A", "A\\A.csproj", "{1}"\nEndProject\n',
    "A/A.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\B\\B.csproj" /></ItemGroup></Project>\n',
    "B/B.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\C\\C.csproj" /></ItemGroup></Project>\n',
    "C/C.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
  });
  const explicitSln = discoverCSharpWorkspace(path.join(chain, "Chain.sln"), chain);
  assert.ok(explicitSln);
  assert.strictEqual(explicitSln.mode, "solution");
  assert.deepStrictEqual(
    explicitSln.projects.map(canon).sort(),
    ["A/A.csproj", "B/B.csproj", "C/C.csproj"].map((p) => canon(path.join(chain, p))).sort()
  );

  // 2. Explicit .csproj without any .sln only selects that specific .csproj even when a sibling shares the directory.
  const noSln = mkTempDir("c84p1-impl-nosln-");
  writeFiles(noSln, {
    "One.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "Two.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
  });
  const explicitProj = discoverCSharpWorkspace(path.join(noSln, "Two.csproj"), noSln);
  assert.ok(explicitProj);
  assert.strictEqual(explicitProj.mode, "projects");
  assert.deepStrictEqual(explicitProj.projects.map(canon), [canon(path.join(noSln, "Two.csproj"))]);

  // 3. 0-project Empty.sln with ZERO .csproj files preserves solution mode.
  const pureEmpty = mkTempDir("c84p1-impl-pureempty-");
  writeFiles(pureEmpty, {
    "Empty.sln": "Microsoft Visual Studio Solution File, Format Version 12.00\n",
    "Notes.cs": "public class Notes {}\n",
  });
  const pureEmptyWs = discoverCSharpWorkspace(pureEmpty, pureEmpty);
  assert.ok(pureEmptyWs);
  assert.strictEqual(pureEmptyWs.mode, "solution");
  assert.deepStrictEqual(pureEmptyWs.projects, []);

  // 4. 0-project Empty.sln with nested src/App/App.csproj falls back to projects mode on directory-anchored call.
  const nestedEmpty = mkTempDir("c84p1-impl-nestedempty-");
  writeFiles(nestedEmpty, {
    "Empty.sln": "Microsoft Visual Studio Solution File, Format Version 12.00\n",
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
  });
  const nestedEmptyWs = discoverCSharpWorkspace(nestedEmpty, nestedEmpty);
  assert.ok(nestedEmptyWs);
  assert.strictEqual(nestedEmptyWs.mode, "projects");
  assert.deepStrictEqual(nestedEmptyWs.projects.map(canon), [canon(path.join(nestedEmpty, "src/App/App.csproj"))]);
});

test("checkCSharpRestoreHealth distinguishes failed/corrupt obj/project.assets.json from healthy and minimal fixtures", () => {
  const { checkCSharpRestoreHealth, hasCSharpPackageReferences } = getDiscovery();

  const nugetCsproj =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup>' +
    '<ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup></Project>\n';

  const rows = [
    {
      name: "missing project.assets.json",
      assets: null,
      wantRestored: false,
      wantWarningRe: /missing obj\/project\.assets\.json/,
    },
    {
      name: "Roslyn 11.10.7 failed restore with NU1101 Error log and empty libraries",
      assets: JSON.stringify({
        version: 4,
        targets: { "net11.0": {} },
        libraries: {},
        projectFileDependencyGroups: { "net11.0": ["Newtonsoft.Json >= 13.0.3"] },
        logs: [
          {
            code: "NU1101",
            level: "Error",
            message: "Unable to find package Newtonsoft.Json.",
            libraryId: "Newtonsoft.Json",
            targetGraphs: ["net11.0"],
          },
        ],
      }),
      wantRestored: false,
      wantWarningRe: /has failed obj\/project\.assets\.json/,
    },
    {
      name: "partial restore failure (non-empty libraries + Error log)",
      assets: JSON.stringify({
        version: 4,
        libraries: { "Serilog/4.0.0": { type: "package" } },
        logs: [{ code: "NU1101", level: "error", message: "Unable to find package Newtonsoft.Json." }],
      }),
      wantRestored: false,
      wantWarningRe: /has failed obj\/project\.assets\.json/,
    },
    {
      name: "failed restore with empty libraries and active projectFileDependencyGroups (no logs)",
      assets: JSON.stringify({
        version: 4,
        targets: { "net11.0": {} },
        libraries: {},
        projectFileDependencyGroups: { "net11.0": ["Newtonsoft.Json >= 13.0.3"] },
      }),
      wantRestored: false,
      wantWarningRe: /has failed obj\/project\.assets\.json/,
    },
    {
      name: "failed restore with empty libraries and project.frameworks dependencies (no logs or depGroups)",
      assets: JSON.stringify({
        version: 4,
        libraries: {},
        project: {
          frameworks: {
            "net11.0": {
              dependencies: { "Newtonsoft.Json": { target: "Package", version: "[13.0.3, )" } },
            },
          },
        },
      }),
      wantRestored: false,
      wantWarningRe: /has failed obj\/project\.assets\.json/,
    },
    {
      name: "empty file",
      assets: "   \n",
      wantRestored: false,
      wantWarningRe: /has failed obj\/project\.assets\.json/,
    },
    {
      name: "truncated invalid JSON",
      assets: '{ "version": 4, ',
      wantRestored: false,
      wantWarningRe: /has failed obj\/project\.assets\.json/,
    },
    {
      name: "JSON array instead of object",
      assets: "[]\n",
      wantRestored: false,
      wantWarningRe: /has failed obj\/project\.assets\.json/,
    },
    {
      name: "JSON null",
      assets: "null\n",
      wantRestored: false,
      wantWarningRe: /has failed obj\/project\.assets\.json/,
    },
    {
      name: "healthy full NuGet restore",
      assets: JSON.stringify({
        version: 4,
        targets: { "net11.0": { "Newtonsoft.Json/13.0.3": { type: "package" } } },
        libraries: { "Newtonsoft.Json/13.0.3": { type: "package" } },
        projectFileDependencyGroups: { "net11.0": ["Newtonsoft.Json >= 13.0.3"] },
      }),
      wantRestored: true,
    },
    {
      name: "healthy NuGet restore with warning-only logs",
      assets: JSON.stringify({
        version: 4,
        libraries: { "Newtonsoft.Json/13.0.3": { type: "package" } },
        logs: [{ code: "NU1903", level: "Warning", message: "Package vulnerability advisory" }],
      }),
      wantRestored: true,
    },
    {
      name: "healthy NuGet restore with leading UTF-8 BOM",
      assets: `\uFEFF${JSON.stringify({ version: 4, libraries: { "Newtonsoft.Json/13.0.3": { type: "package" } } })}`,
      wantRestored: true,
    },
    {
      name: "stale zero-NuGet assets after adding unconditional PackageReference",
      assets: JSON.stringify({
        version: 4,
        targets: { "net11.0": {} },
        libraries: {},
        projectFileDependencyGroups: { "net11.0": [] },
      }),
      wantRestored: false,
      wantWarningRe: /has stale obj\/project\.assets\.json.*Newtonsoft\.Json/,
    },
    {
      name: "conditional PackageReference inactive on active TFM",
      csproj:
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup>' +
        '<ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" Condition="\'$(TargetFramework)\' == \'net8.0\'" /></ItemGroup></Project>\n',
      assets: JSON.stringify({
        version: 4,
        targets: { "net11.0": {} },
        libraries: {},
        projectFileDependencyGroups: { "net11.0": [] },
      }),
      wantRestored: true,
    },
    {
      name: "minimal synthetic fixture {}",
      assets: "{}\n",
      wantRestored: true,
    },
    {
      name: 'minimal synthetic fixture {"version": 3}',
      assets: '{"version": 3}\n',
      wantRestored: true,
    },
  ];

  for (const row of rows) {
    const dir = mkTempDir("c84p1-impl-assets-");
    const proj = path.join(dir, "Sample.csproj");
    const files = { "Sample.csproj": row.csproj ?? nugetCsproj };
    if (row.assets !== null) {
      files["obj/project.assets.json"] = row.assets;
    }
    writeFiles(dir, files);

    assert.strictEqual(hasCSharpPackageReferences([proj]), true, `${row.name}: hasCSharpPackageReferences must be true`);
    const health = checkCSharpRestoreHealth([proj]);
    assert.strictEqual(health.restored, row.wantRestored, `${row.name}: restored mismatch (got ${JSON.stringify(health)})`);
    if (row.wantRestored) {
      assert.deepStrictEqual(health.unrestoredProjects, [], `${row.name}: expected empty unrestoredProjects`);
      assert.strictEqual(health.warning, undefined, `${row.name}: expected no warning`);
    } else {
      assert.deepStrictEqual(health.unrestoredProjects.map(canon), [canon(proj)], `${row.name}: unrestoredProjects mismatch`);
      assert.ok(typeof health.warning === "string", `${row.name}: expected warning string`);
      assert.match(health.warning, /roslyn-unrestored-project/, `${row.name}: warning must carry roslyn-unrestored-project`);
      assert.match(health.warning, /Sample\.csproj/, `${row.name}: warning must name Sample.csproj`);
      assert.match(health.warning, row.wantWarningRe, `${row.name}: warning detail mismatch: ${health.warning}`);
    }
  }

  // Mixed missing + failed workspace flags both projects cleanly.
  const mixed = mkTempDir("c84p1-impl-mixed-assets-");
  writeFiles(mixed, {
    "Missing/Missing.csproj": nugetCsproj,
    "Failed/Failed.csproj": nugetCsproj,
    "Failed/obj/project.assets.json": JSON.stringify({
      version: 4,
      libraries: {},
      logs: [{ code: "NU1101", level: "Error", message: "restore failed" }],
    }),
    "Zero/Zero.csproj": '<Project Sdk="Microsoft.NET.Sdk"><!-- <PackageReference Include="No" Version="1.0" /> --></Project>\n',
  });
  const missingProj = path.join(mixed, "Missing/Missing.csproj");
  const failedProj = path.join(mixed, "Failed/Failed.csproj");
  const zeroProj = path.join(mixed, "Zero/Zero.csproj");
  assert.strictEqual(hasCSharpPackageReferences([zeroProj]), false);
  const mixedHealth = checkCSharpRestoreHealth([missingProj, failedProj, zeroProj]);
  assert.strictEqual(mixedHealth.restored, false);
  assert.deepStrictEqual(
    mixedHealth.unrestoredProjects.map(canon),
    [canon(missingProj), canon(failedProj)]
  );
  assert.match(mixedHealth.warning, /Missing\.csproj.*Failed\.csproj/);
  assert.match(mixedHealth.warning, /missing or failed obj\/project\.assets\.json/);
});

test("CsLspExtractor answers workspace/configuration with false for automatic-restore keys only when disableAutomaticRestore is enabled", async () => {
  const { CsLspExtractor } = getCsExtractor();

  for (const row of [
    {
      name: "default (disableAutomaticRestore omitted)",
      disableAutomaticRestore: undefined,
      want: [null, null, null],
    },
    {
      name: "disableAutomaticRestore: true",
      disableAutomaticRestore: true,
      want: [false, false, null],
    },
  ]) {
    const dir = mkTempDir("c84p1-impl-cfg-");
    const sln = path.join(dir, "Cfg.sln");
    const tracePath = path.join(dir, "trace.jsonl");
    writeFiles(dir, { "Cfg.sln": "\n" });

    const fakeBin = path.join(dir, "fake-cfg-roslyn");
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const tracePath = ${JSON.stringify(tracePath)};
function rec(obj) { fs.appendFileSync(tracePath, JSON.stringify(obj) + "\\n"); }
rec({ event: "spawn", pid: process.pid });
function send(msg) {
  const b = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n");
  process.stdout.write(b);
}
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"));
    if (!m) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.id === "cfg-pull-1" && msg.method === undefined) {
      rec({ event: "cfg-reply", result: msg.result });
      send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    } else if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { callHierarchyProvider: true } } });
    } else if (msg.method === "initialized") {
      send({
        jsonrpc: "2.0",
        id: "cfg-pull-1",
        method: "workspace/configuration",
        params: {
          items: [
            { section: "projects.dotnet_enable_automatic_restore" },
            { section: "dotnet.projects.enableAutomaticRestore" },
            { section: "csharp|completion.dotnet_provide_regex_completions" },
          ],
        },
      });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  }
});
`,
      { mode: 0o755 }
    );

    const ex = await CsLspExtractor.start({
      projectRoot: dir,
      serverBin: fakeBin,
      solution: sln,
      lazyOpen: false,
      ...(row.disableAutomaticRestore !== undefined ? { disableAutomaticRestore: row.disableAutomaticRestore } : {}),
    });
    try {
      await ex.whenReady(5000);
      for (const ev of readTrace(tracePath)) {
        if (ev.event === "spawn" && Number.isInteger(ev.pid)) trackedPids.add(ev.pid);
      }
      const reply = readTrace(tracePath).find((e) => e.event === "cfg-reply");
      assert.ok(reply, `${row.name}: fake server must record workspace/configuration reply`);
      assert.deepStrictEqual(reply.result, row.want, `${row.name}: workspace/configuration reply mismatch`);
    } finally {
      ex.dispose();
    }
  }
});

test("MSBuild auto-imported props/targets/CPM/PackageDownload collector, stale-assets matching, and Directory.Build.targets manifest tracking", () => {
  const { checkCSharpRestoreHealth, hasCSharpPackageReferences, collectCSharpManifests } = getDiscovery();
  const baseCsproj =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>\n';

  const rows = [
    {
      name: "ancestor Directory.Build.props PackageReference",
      files: {
        "Directory.Build.props":
          '<Project><ItemGroup><PackageReference Include="Props.Pkg" Version="1.0.0" /></ItemGroup></Project>\n',
        "App/App.csproj": baseCsproj,
      },
      projRel: "App/App.csproj",
      wantHasPkg: true,
      wantRestored: false,
      wantWarningRe: /App\.csproj missing obj\/project\.assets\.json/,
    },
    {
      name: "Directory.Packages.props GlobalPackageReference (CPM)",
      files: {
        "Directory.Packages.props":
          '<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup>' +
          '<ItemGroup><GlobalPackageReference Include="Global.Cpm.Pkg" Version="1.0.0" /></ItemGroup></Project>\n',
        "App/App.csproj": baseCsproj,
      },
      projRel: "App/App.csproj",
      wantHasPkg: true,
      wantRestored: false,
      wantWarningRe: /App\.csproj missing obj\/project\.assets\.json/,
    },
    {
      name: "Directory.Packages.props with PackageVersion ONLY does not falsely flag zero-NuGet project",
      files: {
        "Directory.Packages.props":
          '<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup>' +
          '<ItemGroup><PackageVersion Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup></Project>\n',
        "App/App.csproj": baseCsproj,
      },
      projRel: "App/App.csproj",
      wantHasPkg: false,
      wantRestored: true,
    },
    {
      name: "Directory.Build.targets PackageReference",
      files: {
        "Directory.Build.targets":
          '<Project><ItemGroup><PackageReference Include="Targets.Pkg" Version="1.0.0" /></ItemGroup></Project>\n',
        "App/App.csproj": baseCsproj,
      },
      projRel: "App/App.csproj",
      wantHasPkg: true,
      wantRestored: false,
      wantWarningRe: /App\.csproj missing obj\/project\.assets\.json/,
    },
    {
      name: "chained GetPathOfFileAbove Directory.Build.props inherits outer PackageReference",
      files: {
        "Directory.Build.props":
          '<Project><ItemGroup><PackageReference Include="Outer.Chained.Pkg" Version="1.0.0" /></ItemGroup></Project>\n',
        "src/Directory.Build.props":
          '<Project><Import Project="$([MSBuild]::GetPathOfFileAbove(\'Directory.Build.props\', \'$(MSBuildThisFileDirectory)../\'))" /></Project>\n',
        "src/App/App.csproj": baseCsproj,
      },
      projRel: "src/App/App.csproj",
      wantHasPkg: true,
      wantRestored: false,
    },
    {
      name: "nearest Directory.Build.props without GetPathOfFileAbove stops MSBuild upward walk",
      files: {
        "Directory.Build.props":
          '<Project><ItemGroup><PackageReference Include="Outer.Unchained.Pkg" Version="1.0.0" /></ItemGroup></Project>\n',
        "src/Directory.Build.props": "<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>\n",
        "src/App/App.csproj": baseCsproj,
      },
      projRel: "src/App/App.csproj",
      wantHasPkg: false,
      wantRestored: true,
    },
    {
      name: "PackageReference Remove in csproj cancels ancestor Directory.Build.props PackageReference",
      files: {
        "Directory.Build.props":
          '<Project><ItemGroup><PackageReference Include="Removed.Pkg" Version="1.0.0" /></ItemGroup></Project>\n',
        "App/App.csproj":
          '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Remove="Removed.Pkg" /></ItemGroup></Project>\n',
      },
      projRel: "App/App.csproj",
      wantHasPkg: false,
      wantRestored: true,
    },
    {
      name: "PackageReference Update does not add an active dependency",
      files: {
        "App/App.csproj":
          '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Update="UpdateOnly.Pkg" PrivateAssets="all" /></ItemGroup></Project>\n',
      },
      projRel: "App/App.csproj",
      wantHasPkg: false,
      wantRestored: true,
    },
    {
      name: "PackageDownload restored in downloadDependencies stays clean",
      files: {
        "App/App.csproj":
          '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageDownload Include="Download.Pkg" Version="[1.0.0]" /></ItemGroup></Project>\n',
        "App/obj/project.assets.json": JSON.stringify({
          version: 4,
          libraries: {},
          project: {
            frameworks: {
              "net11.0": {
                downloadDependencies: [{ name: "download.pkg", version: "[1.0.0]" }],
              },
            },
          },
        }),
      },
      projRel: "App/App.csproj",
      wantHasPkg: true,
      wantRestored: true,
    },
    {
      name: "stale assets missing newly added PackageDownload is flagged",
      files: {
        "App/App.csproj":
          '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageDownload Include="Missing.Download.Pkg" Version="[1.0.0]" /></ItemGroup></Project>\n',
        "App/obj/project.assets.json": JSON.stringify({
          version: 4,
          libraries: {},
          projectFileDependencyGroups: { "net11.0": [] },
        }),
      },
      projRel: "App/App.csproj",
      wantHasPkg: true,
      wantRestored: false,
      wantWarningRe: /stale obj\/project\.assets\.json.*Missing\.Download\.Pkg/,
    },
    {
      name: "conditional ItemGroup + > inside quoted Condition + MSBuild macro stay clean when healthy package is restored",
      files: {
        "App/App.csproj": [
          '<Project Sdk="Microsoft.NET.Sdk">',
          "  <ItemGroup>",
          '    <PackageReference Include="Serilog" Version="4.0.0" />',
          '    <PackageReference Include="$(DynamicPkg)" Version="1.0.0" />',
          '    <PackageReference Include="Gt.Cond.Pkg" Version="1.0.0" Condition="\'$(A)\' > \'1\'" />',
          "  </ItemGroup>",
          '  <ItemGroup Condition="\'$(Configuration)\' == \'Debug\'">',
          '    <PackageReference Include="Debug.Only.Pkg" Version="1.0.0" />',
          "  </ItemGroup>",
          "</Project>",
          "",
        ].join("\n"),
        "App/obj/project.assets.json": JSON.stringify({
          version: 4,
          libraries: { "serilog/4.0.0": { type: "package" } },
          projectFileDependencyGroups: { "net11.0": ["Serilog >= 4.0.0"] },
        }),
      },
      projRel: "App/App.csproj",
      wantHasPkg: true,
      wantRestored: true,
    },
  ];

  for (const row of rows) {
    const dir = mkTempDir("c84p1-impl-msbuild-");
    writeFiles(dir, row.files);
    const proj = path.join(dir, row.projRel);
    assert.strictEqual(hasCSharpPackageReferences([proj]), row.wantHasPkg, `${row.name}: hasCSharpPackageReferences`);
    const health = checkCSharpRestoreHealth([proj]);
    assert.strictEqual(health.restored, row.wantRestored, `${row.name}: restored (got ${JSON.stringify(health)})`);
    if (row.wantWarningRe) {
      assert.match(String(health.warning ?? ""), row.wantWarningRe, `${row.name}: warning mismatch`);
    }
  }

  // collectCSharpManifests includes Directory.Build.targets alongside Directory.Build.props / Directory.Packages.props
  const manDir = mkTempDir("c84p1-impl-targets-man-");
  writeFiles(manDir, {
    "Directory.Build.targets": "<Project />\n",
    "App/App.csproj": baseCsproj,
  });
  const appManifests = collectCSharpManifests(path.join(manDir, "App")).map(canon);
  assert.ok(
    appManifests.includes(canon(path.join(manDir, "App", "Directory.Build.targets"))),
    `expected App/Directory.Build.targets in manifests: ${JSON.stringify(appManifests)}`
  );
  assert.ok(
    appManifests.includes(canon(path.join(manDir, "Directory.Build.targets"))),
    `expected ancestor Directory.Build.targets in manifests: ${JSON.stringify(appManifests)}`
  );
});

test("CsLspExtractor offlineNugetRestore injects ephemeral <clear /> RestoreConfigFile inside logDir and cleans up on dispose", async () => {
  const { CsLspExtractor } = getCsExtractor();

  for (const row of [
    { name: "default (offlineNugetRestore omitted)", offlineNugetRestore: undefined },
    { name: "offlineNugetRestore: true", offlineNugetRestore: true },
  ]) {
    const dir = mkTempDir("c84p1-impl-offline-env-");
    const sln = path.join(dir, "Env.sln");
    const tracePath = path.join(dir, "trace.jsonl");
    writeFiles(dir, { "Env.sln": "\n" });

    const fakeBin = path.join(dir, "fake-env-roslyn");
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}
"use strict";
const fs = require("node:fs");
const tracePath = ${JSON.stringify(tracePath)};
const cfgPath = process.env.RestoreConfigFile || null;
const cfgXml = cfgPath && fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : null;
fs.appendFileSync(tracePath, JSON.stringify({
  event: "spawn",
  pid: process.pid,
  RestoreConfigFile: cfgPath,
  cfgXml,
  RestoreSources: process.env.RestoreSources ?? null,
  RestoreAdditionalProjectSources: process.env.RestoreAdditionalProjectSources ?? null,
  NuGetAudit: process.env.NuGetAudit ?? null,
  MSBUILDDISABLENODEREUSE: process.env.MSBUILDDISABLENODEREUSE ?? null,
  DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER: process.env.DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER ?? null,
}) + "\\n");
function send(msg) {
  const b = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n");
  process.stdout.write(b);
}
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"));
    if (!m) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { callHierarchyProvider: true } } });
    } else if (msg.method === "initialized") {
      send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  }
});
`,
      { mode: 0o755 }
    );

    const ex = await CsLspExtractor.start({
      projectRoot: dir,
      serverBin: fakeBin,
      solution: sln,
      lazyOpen: false,
      ...(row.offlineNugetRestore !== undefined ? { offlineNugetRestore: row.offlineNugetRestore } : {}),
    });
    let capturedCfgPath = null;
    try {
      await ex.whenReady(5000);
      const spawnEv = readTrace(tracePath).find((e) => e.event === "spawn");
      assert.ok(spawnEv, `${row.name}: spawn trace missing`);
      if (Number.isInteger(spawnEv.pid)) trackedPids.add(spawnEv.pid);
      capturedCfgPath = spawnEv.RestoreConfigFile;
      if (row.offlineNugetRestore) {
        assert.ok(typeof spawnEv.RestoreConfigFile === "string" && spawnEv.RestoreConfigFile.includes("cs-lsp-log-"));
        assert.match(String(spawnEv.cfgXml || ""), /<clear\s*\/>/);
        assert.strictEqual(spawnEv.RestoreSources, "");
        assert.strictEqual(spawnEv.RestoreAdditionalProjectSources, "");
        assert.strictEqual(spawnEv.NuGetAudit, "false");
        assert.strictEqual(spawnEv.MSBUILDDISABLENODEREUSE, "1");
        assert.strictEqual(spawnEv.DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER, "1");
      } else {
        assert.strictEqual(spawnEv.RestoreConfigFile, process.env.RestoreConfigFile ?? null);
      }
    } finally {
      ex.dispose();
    }
    if (row.offlineNugetRestore && capturedCfgPath) {
      assert.strictEqual(fs.existsSync(capturedCfgPath), false, "dispose() must delete offline.nuget.config with logDir");
    }
  }
});
