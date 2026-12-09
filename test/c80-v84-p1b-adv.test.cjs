"use strict";

// Adversarial Review proof tests for session-v84 Phase 1 (Loop 2).
// Every test reproduces a concrete, real defect remaining after Loop 2 fixes
// and is expected to FAIL before fixes and PASS once fixed.
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p1b-adv.test.cjs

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

function mkRuntimeDir(prefix = "c84p1b-rt-") {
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
  "c80-v84-p1b-adv-disc",
  `export { resolveRoslynServer, discoverCSharpWorkspace, checkCSharpRestoreHealth, collectCSharpManifests } from "../src/cli/roslynDiscovery";\n`
);
const getCsExtractor = loadBundleOnce(
  "c80-v84-p1b-adv-csex",
  `export { CsLspExtractor } from "../src/core/csLspExtractor";\n`
);
const getPool = loadBundleOnce(
  "c80-v84-p1b-adv-pool",
  `export { languagesAtRoot, projectRootForFile, projectRootForLanguage } from "../src/cli/projectPool";\n`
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

function writeFakeRoslyn(scriptPath, cfg) {
  const src = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const cfg = ${JSON.stringify(cfg)};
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

    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            documentSymbolProvider: true,
            workspaceSymbolProvider: true,
            callHierarchyProvider: true,
          },
        },
      });
    } else if (msg.method === "solution/open" || msg.method === "project/open") {
      send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    } else if (msg.method === "workspace/symbol") {
      const q = String(msg.params?.query || "");
      const byQuery = cfg.workspaceSymbolsByQuery || {};
      send({ jsonrpc: "2.0", id: msg.id, result: byQuery[q] || [] });
    } else if (msg.method === "textDocument/documentSymbol") {
      const uri = msg.params?.textDocument?.uri || "";
      const byUri = cfg.documentSymbolsByUri || {};
      send({ jsonrpc: "2.0", id: msg.id, result: byUri[uri] || [] });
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
// [P1-F10] src/core/csLspExtractor.ts: firstCsTypeDeclName in
// notifyWatchedFilesAndSettle is fooled by string literals, `#region`
// directives, `"/*"` inside strings, and `delegate` declarations — causing
// 2500ms timeout stalls / batch starvation AND premature syntactic-fallback
// exits that return false `null` on live Roslyn!
// ===========================================================================
test("P1-F10a: notifyWatchedFilesAndSettle extracts real C# type names past strings, #region, /* in strings, and delegates without spinning timeout", async () => {
  const { CsLspExtractor } = getCsExtractor();
  const dir = mkTempDir("c84p1b-f10a-");
  const sln = path.join(dir, "Demo.sln");

  const attrPath = path.join(dir, "AttrNew.cs");
  const regionPath = path.join(dir, "RegionNew.cs");
  const slashStarPath = path.join(dir, "SlashStarNew.cs");
  const delPath = path.join(dir, "DelegateNew.cs");

  writeFiles(dir, {
    "Demo.sln": "\n",
    "AttrNew.cs": [
      "using System;",
      "namespace Demo;",
      '[Obsolete("Use class FakeOld instead")]',
      "public sealed class RealFromAttr { public int X { get; set; } }",
      "",
    ].join("\n"),
    "RegionNew.cs": [
      "#region Helper class definitions",
      "namespace Demo;",
      "public sealed class RealFromRegion { public int X { get; set; } }",
      "#endregion",
      "",
    ].join("\n"),
    "SlashStarNew.cs": [
      "using System.ComponentModel;",
      "namespace Demo;",
      '[Description("/*")]',
      "public sealed class RealFromSlashStar { public int X { get; set; } }",
      "/* trailing note */",
      "",
    ].join("\n"),
    "DelegateNew.cs": [
      "namespace Demo;",
      "public delegate int RealDelegate(int x);",
      "",
    ].join("\n"),
  });

  const attrUri = pathToFileURL(attrPath).href;
  const regionUri = pathToFileURL(regionPath).href;
  const slashStarUri = pathToFileURL(slashStarPath).href;
  const delUri = pathToFileURL(delPath).href;

  const tracePath = path.join(dir, "trace.jsonl");
  const fakeBin = writeFakeRoslyn(path.join(dir, "fake-roslyn"), {
    tracePath,
    workspaceSymbolsByQuery: {
      RealFromAttr: [{ name: "RealFromAttr", kind: 5, location: { uri: attrUri, range: { start: { line: 3, character: 20 }, end: { line: 3, character: 32 } } } }],
      RealFromRegion: [{ name: "RealFromRegion", kind: 5, location: { uri: regionUri, range: { start: { line: 2, character: 20 }, end: { line: 2, character: 34 } } } }],
      RealFromSlashStar: [{ name: "RealFromSlashStar", kind: 5, location: { uri: slashStarUri, range: { start: { line: 3, character: 20 }, end: { line: 3, character: 37 } } } }],
      RealDelegate: [{ name: "RealDelegate", kind: 12, location: { uri: delUri, range: { start: { line: 1, character: 20 }, end: { line: 1, character: 32 } } } }],
    },
  });

  const ex = await CsLspExtractor.start({
    projectRoot: dir,
    serverBin: fakeBin,
    solution: sln,
    lazyOpen: false,
  });
  try {
    await ex.whenReady(5000);
    for (const ev of readTrace(tracePath)) {
      if (ev.event === "spawn" && Number.isInteger(ev.pid)) trackedPids.add(ev.pid);
    }
    fs.writeFileSync(tracePath, "", "utf8");

    const t0 = Date.now();
    await ex.notifyWatchedFilesAndSettle(
      [
        { uri: attrUri, type: 1 },
        { uri: regionUri, type: 1 },
        { uri: slashStarUri, type: 1 },
        { uri: delUri, type: 1 },
      ],
      600
    );
    const elapsed = Date.now() - t0;

    const wsQueries = readTrace(tracePath)
      .filter((e) => e.event === "rpc" && e.method === "workspace/symbol")
      .map((e) => e.params?.query);

    assert.ok(
      elapsed < 450,
      `notifyWatchedFilesAndSettle must settle immediately on real type names instead of spinning until timeout (${elapsed}ms); workspace/symbol queries=${JSON.stringify(wsQueries)}`
    );
    for (const expectedName of ["RealFromAttr", "RealFromRegion", "RealFromSlashStar", "RealDelegate"]) {
      assert.ok(
        wsQueries.includes(expectedName),
        `expected workspace/symbol probe for ${expectedName}; got queries=${JSON.stringify(wsQueries)}`
      );
    }
  } finally {
    ex.dispose();
  }
});

test("P1-F10b: live Roslyn resolves newly created .cs files containing /* in strings or delegate declarations on the very next query", async (t) => {
  const { resolveRoslynServer } = getDiscovery();
  const resolved = resolveRoslynServer();
  if (!resolved.ok) {
    t.skip("no local Roslyn server installed on host");
    return;
  }

  const ws = mkTempDir("c84p1b-f10b-");
  const rt = mkRuntimeDir("c84p1b-f10brt-");
  trackedDaemons.push({ root: ws, runtimeDir: rt });

  writeFiles(ws, {
    "Demo.sln": [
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
    "src/App/Core.cs": "namespace Demo;\npublic sealed class Core { public int Run() => 1; }\n",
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

    // 1. Newly created file with "/*" inside an attribute string and a trailing /* */ comment:
    // naive regex strips the real class, falls back to syntactic documentSymbol (returns in ~15ms),
    // and resolveType immediately returns null!
    writeFiles(ws, {
      "src/App/SlashStarType.cs": [
        "using System.ComponentModel;",
        "namespace Demo;",
        '[Description("/*")]',
        "public sealed class HiddenByBlockComment { public int V { get; set; } }",
        "/* trailing note */",
        "",
      ].join("\n"),
    });
    const r1 = await rpcRaw(sock, "resolveType", {
      projectRoot: ws,
      languageId: "csharp",
      name: "HiddenByBlockComment",
      waitReadyMs: 15000,
    });
    assert.strictEqual(r1.ok, true);
    assert.ok(
      r1.result && typeof r1.result.uri === "string" && r1.result.uri.endsWith("SlashStarType.cs"),
      `newly created SlashStarType.cs must be visible on the very next query; got ${JSON.stringify(r1)}`
    );

    // 2. Newly created file with [Obsolete("Use class FakeOld instead")] must not spin the full 2500ms timeout.
    writeFiles(ws, {
      "src/App/ObsoleteAttr.cs": [
        "using System;",
        "namespace Demo;",
        '[Obsolete("Use class FakeOld instead")]',
        "public sealed class RealAfterAttr { public int V { get; set; } }",
        "",
      ].join("\n"),
    });
    const tAttr = Date.now();
    const r2 = await rpcRaw(sock, "resolveType", {
      projectRoot: ws,
      languageId: "csharp",
      name: "RealAfterAttr",
      waitReadyMs: 15000,
    });
    const attrMs = Date.now() - tAttr;
    assert.strictEqual(r2.ok, true);
    assert.ok(
      r2.result && typeof r2.result.uri === "string" && r2.result.uri.endsWith("ObsoleteAttr.cs"),
      `newly created ObsoleteAttr.cs must resolve; got ${JSON.stringify(r2)}`
    );
    assert.ok(
      attrMs < 2000,
      `ObsoleteAttr.cs must settle when RealAfterAttr indexes (~500ms) instead of spinning full 2500ms timeout on FakeOld; took ${attrMs}ms`
    );
  } finally {
    stopDaemonSync(ws, rt);
  }
});

// ===========================================================================
// [P1-F11] src/cli/roslynDiscovery.ts: discoverCSharpWorkspace ignores
// transitive <ProjectReference> edges of .sln/.slnx workspaces, routing
// transitive projects to isolated half-blind .csproj roots and spawning
// duplicate Roslyn servers!
// ===========================================================================
test("P1-F11: discoverCSharpWorkspace, projectRootForFile, languagesAtRoot, and restore health include transitive <ProjectReference> projects (with cycle safety)", () => {
  const { discoverCSharpWorkspace, checkCSharpRestoreHealth } = getDiscovery();
  const { languagesAtRoot, projectRootForFile } = getPool();

  const repo = mkTempDir("c84p1b-f11-");
  writeFiles(repo, {
    "Repo.sln": [
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{11111111-1111-1111-1111-111111111111}"',
      "EndProject",
      "",
    ].join("\n"),
    "src/App/App.csproj": [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>",
      '  <ItemGroup><ProjectReference Include="..\\Shared\\Shared.csproj" /></ItemGroup>',
      "</Project>",
      "",
    ].join("\n"),
    "src/App/Caller.cs": "namespace App; public class Caller { public int Go() => Shared.Lib.Helper(); }\n",
    "src/Shared/Shared.csproj": [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>",
      '  <ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup>',
      "</Project>",
      "",
    ].join("\n"),
    "src/Shared/Lib.cs": "namespace Shared; public static class Lib { public static int Helper() => 7; }\n",
    "tools/Standalone/Standalone.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "tools/Standalone/Tool.cs": "namespace Tool; public class Tool {}\n",
  });

  // 1. Transitive <ProjectReference> Shared.csproj belongs to Repo.sln (not isolated src/Shared).
  const sharedWs = discoverCSharpWorkspace(path.join(repo, "src/Shared/Lib.cs"), repo);
  assert.ok(sharedWs, "expected workspace for transitive Shared/Lib.cs");
  assert.strictEqual(
    sharedWs.mode,
    "solution",
    `transitive <ProjectReference> Shared.csproj must resolve to enclosing Repo.sln so cross-project callers from App work; got ${JSON.stringify(sharedWs)}`
  );
  assert.strictEqual(canon(sharedWs.projectRoot), canon(repo));
  assert.strictEqual(canon(sharedWs.solution), canon(path.join(repo, "Repo.sln")));

  // 2. projectRootForFile routes Shared/Lib.cs to Repo.sln root (same root as App/Caller.cs).
  assert.strictEqual(
    canon(projectRootForFile(path.join(repo, "src/Shared/Lib.cs"), "csharp")),
    canon(repo),
    "projectRootForFile must route transitive ProjectReference file to the solution root"
  );

  // 3. languagesAtRoot deduplicates src/Shared onto repo (leaving only repo + unreferenced tools/Standalone).
  const csRoots = languagesAtRoot(repo)
    .filter((e) => e.languageId === "csharp")
    .map((e) => canon(e.projectRoot))
    .sort();
  assert.deepStrictEqual(
    csRoots,
    [canon(repo), canon(path.join(repo, "tools/Standalone"))].sort(),
    `languagesAtRoot must not spawn a duplicate Roslyn server for transitive Shared.csproj; got ${JSON.stringify(csRoots)}`
  );

  // 4. Unreferenced sibling tools/Standalone STILL falls back to projects mode.
  const sibWs = discoverCSharpWorkspace(path.join(repo, "tools/Standalone/Tool.cs"), repo);
  assert.ok(sibWs);
  assert.strictEqual(sibWs.mode, "projects");
  assert.strictEqual(canon(sibWs.projectRoot), canon(path.join(repo, "tools/Standalone")));

  // 5. Unrestored NuGet package inside transitive Shared.csproj is surfaced by checkCSharpRestoreHealth(ws.projects).
  const rootWs = discoverCSharpWorkspace(repo, repo);
  assert.ok(rootWs);
  const health = checkCSharpRestoreHealth(rootWs.projects);
  assert.strictEqual(
    health.restored,
    false,
    `unrestored NuGet package in transitive Shared.csproj must be detected via ws.projects; got projects=${JSON.stringify(rootWs.projects)}`
  );

  // 6. <ProjectReference> cycle (A -> B -> A) must terminate cleanly.
  const cyc = mkTempDir("c84p1b-f11-cyc-");
  writeFiles(cyc, {
    "Cycle.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "A", "A\\A.csproj", "{1}"\nEndProject\n',
    "A/A.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\B\\B.csproj" /></ItemGroup></Project>\n',
    "B/B.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\A\\A.csproj" /></ItemGroup></Project>\n',
    "B/B.cs": "namespace B; public class B {}\n",
  });
  const cycWs = discoverCSharpWorkspace(path.join(cyc, "B/B.cs"), cyc);
  assert.ok(cycWs);
  assert.strictEqual(cycWs.mode, "solution");
  assert.strictEqual(canon(cycWs.projectRoot), canon(cyc));
});

// ===========================================================================
// [P1-F12] src/cli/roslynDiscovery.ts: discoverCSharpWorkspace opens a
// 0-project empty .sln instead of falling back to existing .csproj files, AND
// ignores explicit unreferenced .csproj startPath when a referenced sibling
// .csproj shares the same directory!
// ===========================================================================
test("P1-F12: discoverCSharpWorkspace falls back from 0-project empty .sln to real .csproj files and respects explicit unreferenced .csproj startPath", () => {
  const { discoverCSharpWorkspace } = getDiscovery();

  // 1. Empty.sln (0 projects) alongside root App.csproj + Program.cs:
  // both file-anchored and directory-anchored discovery must fall back to App.csproj
  // rather than loading a 0-project empty solution into Roslyn.
  const emptyRoot = mkTempDir("c84p1b-f12-empty-");
  writeFiles(emptyRoot, {
    "Empty.sln": "Microsoft Visual Studio Solution File, Format Version 12.00\n",
    "App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "Program.cs": "namespace App; public class Program {}\n",
  });
  const emptyFileWs = discoverCSharpWorkspace(path.join(emptyRoot, "Program.cs"), emptyRoot);
  assert.ok(emptyFileWs);
  assert.strictEqual(
    emptyFileWs.mode,
    "projects",
    `file-anchored discovery must not open 0-project Empty.sln when App.csproj is present; got ${JSON.stringify(emptyFileWs)}`
  );
  assert.deepStrictEqual(emptyFileWs.projects.map(canon), [canon(path.join(emptyRoot, "App.csproj"))]);

  const emptyDirWs = discoverCSharpWorkspace(emptyRoot, emptyRoot);
  assert.ok(emptyDirWs);
  assert.strictEqual(
    emptyDirWs.mode,
    "projects",
    `dir-anchored discovery must not open 0-project Empty.sln when App.csproj is present; got ${JSON.stringify(emptyDirWs)}`
  );
  assert.deepStrictEqual(emptyDirWs.projects.map(canon), [canon(path.join(emptyRoot, "App.csproj"))]);

  // 2. Explicit .csproj startPath when a directory holds BOTH a referenced App.csproj
  // and an unreferenced Scratch.csproj: Scratch.csproj must NOT be hijacked into Repo.sln!
  const dualProj = mkTempDir("c84p1b-f12-dual-");
  writeFiles(dualProj, {
    "Repo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{1}"\nEndProject\n',
    "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/Scratch.csproj": '<Project Sdk="Microsoft.NET.Sdk" />\n',
    "src/App/Program.cs": "namespace App; public class Program {}\n",
  });
  const refProjWs = discoverCSharpWorkspace(path.join(dualProj, "src/App/App.csproj"), dualProj);
  assert.ok(refProjWs);
  assert.strictEqual(refProjWs.mode, "solution", "referenced App.csproj should open Repo.sln");

  const unrefProjWs = discoverCSharpWorkspace(path.join(dualProj, "src/App/Scratch.csproj"), dualProj);
  assert.ok(unrefProjWs);
  assert.strictEqual(
    unrefProjWs.mode,
    "projects",
    `explicit unreferenced Scratch.csproj must fall back to projects mode instead of Repo.sln; got ${JSON.stringify(unrefProjWs)}`
  );
  assert.deepStrictEqual(unrefProjWs.projects.map(canon), [canon(path.join(dualProj, "src/App/Scratch.csproj"))]);
});
