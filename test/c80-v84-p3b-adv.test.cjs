"use strict";

// Loop 2 adversarial review proof tests for session-v84 Phase 3.
// Covers:
//   - P3b-F1: withCSharpVerifyLock stale 0-byte / corrupt lockfile recovery
//   - P3b-F2: standalone / unreferenced .csproj transitive <ProjectReference>
//             restore-health, auto-restore suppression, and manifest tracking
//   - P3b-F3: CsLspExtractor missing logRoot creation, $/progress null guard,
//             and numeric vs string ProgressToken separation
//   - P3b-F4: roslynDiscovery conditional/CDATA ImportDirectoryBuildProps and
//             unclosed XML comment handling
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p3b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

function probeDotnetSdk() {
  const res = spawnSync("dotnet", ["--version"], { encoding: "utf8", timeout: 15000 });
  if (res.error || res.status !== 0) return null;
  const raw = (res.stdout || "").trim().split(/\r?\n/)[0]?.trim() || "";
  const m = raw.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  const major = Number(m[1]);
  return { raw, major, tfm: `net${major}.0` };
}

function hasFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function probeHostRoslyn() {
  if (hasFile(process.env.C80_ROSLYN_BIN)) return process.env.C80_ROSLYN_BIN;
  if (hasFile(process.env.C80_ROSLYN_DLL)) return process.env.C80_ROSLYN_DLL;
  const exeName = process.platform === "win32" ? "roslyn-language-server.exe" : "roslyn-language-server";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (dir && hasFile(path.join(dir, exeName))) return path.join(dir, exeName);
  }
  const homeTool = path.join(os.homedir(), ".dotnet", "tools", exeName);
  if (hasFile(homeTool)) return homeTool;
  const nativeName =
    process.platform === "win32"
      ? "Microsoft.CodeAnalysis.LanguageServer.exe"
      : "Microsoft.CodeAnalysis.LanguageServer";
  for (const parent of [".vscode", ".vscode-server", ".cursor", ".antigravity"]) {
    const extDir = path.join(os.homedir(), parent, "extensions");
    let entries;
    try {
      entries = fs.readdirSync(extDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("ms-dotnettools.csharp-")) continue;
      const bin = path.join(extDir, entry, ".roslyn", nativeName);
      if (hasFile(bin)) return bin;
      const dll = path.join(extDir, entry, ".roslyn", "Microsoft.CodeAnalysis.LanguageServer.dll");
      if (hasFile(dll)) return dll;
    }
  }
  return null;
}

const HOST_DOTNET = probeDotnetSdk();
const HOST_ROSLYN = probeHostRoslyn();

function listCsLspLogDirs(baseDir = os.tmpdir()) {
  try {
    return fs
      .readdirSync(baseDir)
      .filter((name) => name.startsWith("cs-lsp-log-"))
      .map((name) => path.join(baseDir, name));
  } catch {
    return [];
  }
}

const BASELINE_TMP_LOGS = new Set(listCsLspLogDirs());
const tempDirs = [];
const bundleCleanups = [];
const activeDaemons = new Set();

let cachedMod = null;
function getModules() {
  if (!cachedMod) {
    const bundle = bundleCore(
      "c84p3b-adv",
      `
        export * from "../src/cli/roslynDiscovery";
        export * from "../src/core/csLspExtractor";
      `,
    );
    bundleCleanups.push(bundle.cleanup);
    cachedMod = bundle.mod;
  }
  return cachedMod;
}

function mkTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir() {
  const dir = mkTmp("c80p3b-rt-");
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o700);
  }
  return dir;
}

function writeFile(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function canon(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "600000",
        ...envExtra,
      },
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
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\n${stdout}\n${stderr}`));
        return;
      }
      let json = null;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        // non-JSON
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

async function withDaemon(repoRoot, fn, envExtra = {}) {
  const runtimeDir = mkRuntimeDir();
  const token = { repoRoot, runtimeDir, envExtra };
  activeDaemons.add(token);
  try {
    return await fn({ runtimeDir, envExtra });
  } finally {
    activeDaemons.delete(token);
    await runC80(["stop", "--root", repoRoot, "--json"], {
      cwd: repoRoot,
      runtimeDir,
      envExtra,
      timeoutMs: 30000,
    }).catch(() => {});
  }
}

function makeFakeRoslynBin(dir) {
  const scriptPath = path.join(dir, "fake-roslyn.cjs");
  writeFile(
    scriptPath,
    `"use strict";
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
  );
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "fake-roslyn.cmd");
    writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return cmdPath;
  }
  const binPath = path.join(dir, "fake-roslyn");
  writeFile(binPath, `#!${process.execPath}\nrequire(${JSON.stringify(scriptPath)});\n`);
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function makeFakeProc() {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { write() {} }),
    kill() {},
    exitCode: null,
    signalCode: null,
  });
}

function emitLsp(proc, msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  proc.stdout.emit("data", Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
}

test.after(async () => {
  for (const token of [...activeDaemons]) {
    await runC80(["stop", "--root", token.repoRoot, "--json"], {
      cwd: token.repoRoot,
      runtimeDir: token.runtimeDir,
      envExtra: token.envExtra,
      timeoutMs: 15000,
    }).catch(() => {});
  }
  await sleep(100);
  for (const cleanup of bundleCleanups.splice(0)) {
    try {
      cleanup();
    } catch {
      // best effort
    }
  }
  for (const logDir of listCsLspLogDirs()) {
    if (!BASELINE_TMP_LOGS.has(logDir)) {
      try {
        fs.rmSync(logDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

// ---------------------------------------------------------------------------
// P3b-F1: withCSharpVerifyLock must recover cleanly from a stale 0-byte or
//         corrupt lockfile (e.g. SIGKILL between openSync("wx") and writeFileSync)
//         instead of spinning for 60s and leaving the broken lock behind.
// ---------------------------------------------------------------------------

test("P3b-F1: withCSharpVerifyLock recovers from stale 0-byte and corrupt verify lockfiles without stalling", async (t) => {
  if (!HOST_DOTNET) return t.skip("dotnet SDK is not installed on this host");

  const ws = mkTmp("c80-p3bf1-");
  const rt = mkRuntimeDir();
  writeFile(
    path.join(ws, "App.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup></Project>\n`,
  );
  writeFile(path.join(ws, "Foo.cs"), "public sealed class Foo { public int X() => 1; }\n");

  const rr = spawnSync("dotnet", ["restore", "App.csproj"], { cwd: ws, encoding: "utf8" });
  assert.strictEqual(rr.status, 0, `dotnet restore failed: ${rr.stderr}`);

  const key = crypto.createHash("sha256").update(canon(ws)).digest("hex").slice(0, 16);
  const lockPath = path.join(rt, `verify-${key}.lock`);

  for (const variant of [
    { name: "0-byte stale lockfile (SIGKILL before writeFileSync)", content: "" },
    { name: "corrupt non-numeric stale lockfile", content: "corrupt-lock-header" },
  ]) {
    fs.writeFileSync(lockPath, variant.content, { mode: 0o600 });
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const res = await runC80(["verify", "Foo.cs", "--json"], {
      cwd: ws,
      runtimeDir: rt,
      timeoutMs: 12000,
    });
    assert.strictEqual(res.status, 0, `${variant.name}: expected clean verify; got ${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.json?.result?.verdict, "clean");
    assert.strictEqual(
      fs.existsSync(lockPath),
      false,
      `${variant.name}: stale lockfile must be recovered and removed after verify finishes`,
    );
  }
});

// ---------------------------------------------------------------------------
// P3b-F2: Standalone / unreferenced .csproj workspaces (mode: "projects") must
//         expand transitive <ProjectReference> projects so restore health,
//         automatic-restore suppression, and manifest invalidation cover them.
// ---------------------------------------------------------------------------

test("P3b-F2a: discoverCSharpWorkspace and collectCSharpManifests expand transitive <ProjectReference> in project-only mode", () => {
  const { discoverCSharpWorkspace, hasCSharpPackageReferences, csharpRestoreHealthFor, collectCSharpManifests } =
    getModules();

  const ws = mkTmp("c80-p3bf2a-");
  const appCsproj = path.join(ws, "App", "App.csproj");
  const appCs = path.join(ws, "App", "Program.cs");
  const libCsproj = path.join(ws, "Lib", "Lib.csproj");
  const libCs = path.join(ws, "Lib", "Helper.cs");

  writeFile(
    appCsproj,
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>\n',
  );
  writeFile(appCs, "public sealed class App { public int Run() => Lib.Helper.Val(); }\n");
  writeFile(
    libCsproj,
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Probe.Transitive.FakePkg" Version="1.0.0" /></ItemGroup></Project>\n',
  );
  writeFile(libCs, "namespace Lib; public static class Helper { public static int Val() => 42; }\n");

  const discovered = discoverCSharpWorkspace(appCs);
  assert.ok(discovered, "workspace must be discovered");
  assert.strictEqual(discovered.mode, "projects");
  assert.ok(
    discovered.projects.map(canon).includes(canon(libCsproj)),
    `mode:"projects" must include transitive ProjectReference Lib.csproj; got ${JSON.stringify(discovered.projects)}`,
  );
  assert.strictEqual(
    hasCSharpPackageReferences(discovered.projects),
    true,
    "hasCSharpPackageReferences must see transitive Lib.csproj PackageReference",
  );
  const health = csharpRestoreHealthFor(discovered.projectRoot, appCs);
  assert.strictEqual(health.restored, false, `expected unrestored verdict for transitive Lib.csproj; got ${JSON.stringify(health)}`);
  assert.match(String(health.warning || ""), /Lib\.csproj/);

  const manifests = collectCSharpManifests(discovered.projectRoot).map(canon);
  assert.ok(
    manifests.includes(canon(libCsproj)),
    `collectCSharpManifests in project-only mode must track transitive Lib.csproj; got ${JSON.stringify(manifests)}`,
  );
});

test("P3b-F2b (live Roslyn): standalone .csproj with unrestored transitive <ProjectReference> surfaces roslyn-unrestored-project and never mutates Lib/obj/project.assets.json", async (t) => {
  if (!HOST_DOTNET || !HOST_ROSLYN) return t.skip("dotnet SDK or Roslyn is not installed on this host");

  const ws = mkTmp("c80-p3bf2b-");
  const emptyCache = mkTmp("c80-p3bf2b-cache-");
  writeFile(
    path.join(ws, "App", "App.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>\n`,
  );
  writeFile(
    path.join(ws, "App", "Program.cs"),
    "public sealed class App { public int Run() => Lib.Helper.Val(); }\n",
  );
  writeFile(
    path.join(ws, "Lib", "Lib.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Probe.Transitive.FakePkg" Version="1.0.0" /></ItemGroup></Project>\n`,
  );
  writeFile(
    path.join(ws, "Lib", "Helper.cs"),
    "namespace Lib; public static class Helper { public static int Val() => 42; }\n",
  );

  await withDaemon(
    ws,
    async ({ runtimeDir, envExtra }) => {
      const shapeRes = await runC80(
        ["shape", "App", "--file", "App/Program.cs", "--wait-ready", "60000", "--json"],
        { cwd: ws, runtimeDir, envExtra },
      );
      const callersRes = await runC80(["callers", "App/Program.cs::App.Run", "--json"], {
        cwd: ws,
        runtimeDir,
        envExtra,
      });

      assert.strictEqual(
        fs.existsSync(path.join(ws, "Lib", "obj", "project.assets.json")),
        false,
        "Roslyn must disable automatic restore when a transitive ProjectReference has NuGet packages (must not write failed Lib/obj/project.assets.json)",
      );
      assert.ok(
        (shapeRes.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project.*Lib\.csproj/i.test(w)),
        `shape meta.warnings must flag unrestored transitive Lib.csproj; got ${JSON.stringify(shapeRes.json?.meta?.warnings)}`,
      );
      assert.ok(
        (callersRes.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project.*Lib\.csproj/i.test(w)),
        `callers meta.warnings must flag unrestored transitive Lib.csproj; got ${JSON.stringify(callersRes.json?.meta?.warnings)}`,
      );
      assert.match(
        String(callersRes.json?.result?.unverifiedReason || ""),
        /roslyn-unrestored-project/i,
        `0-caller query must report roslyn-unrestored-project; got ${JSON.stringify(callersRes.json?.result)}`,
      );
    },
    { NUGET_PACKAGES: emptyCache },
  );
});

// ---------------------------------------------------------------------------
// P3b-F3: CsLspExtractor missing logRoot creation, $/progress null guard,
//         and distinct numeric vs string ProgressToken tracking.
// ---------------------------------------------------------------------------

test("P3b-F3a: CsLspExtractor.start creates a non-existent logRoot directory and cleans cs-lsp-log-* on dispose", async () => {
  const { CsLspExtractor } = getModules();
  const dir = mkTmp("c80-p3bf3a-");
  const fakeBin = makeFakeRoslynBin(dir);
  const csproj = path.join(dir, "App.csproj");
  writeFile(csproj, '<Project Sdk="Microsoft.NET.Sdk" />\n');

  const nestedLogRoot = path.join(dir, "not-yet-created", "logs");
  assert.strictEqual(fs.existsSync(nestedLogRoot), false);

  const ex = await CsLspExtractor.start({
    projectRoot: dir,
    serverBin: fakeBin,
    csproj,
    logRoot: nestedLogRoot,
    offlineNugetRestore: true,
    lazyOpen: false,
  });
  try {
    await ex.whenReady(5000);
    assert.strictEqual(fs.existsSync(nestedLogRoot), true, "logRoot directory must be created");
    const activeLogs = listCsLspLogDirs(nestedLogRoot);
    assert.strictEqual(activeLogs.length, 1, `expected one cs-lsp-log-* inside logRoot; got ${JSON.stringify(activeLogs)}`);
  } finally {
    ex.dispose();
  }
  assert.deepStrictEqual(
    listCsLspLogDirs(nestedLogRoot),
    [],
    "dispose() must remove cs-lsp-log-* (and offline.nuget.config) from logRoot",
  );
});

test("P3b-F3b: CsLspExtractor handles $/progress with null params/value without throwing and distinguishes numeric vs string ProgressTokens", async () => {
  const { CsLspExtractor } = getModules();
  const dir = mkTmp("c80-p3bf3b-");

  // 1. Null params and null value must not crash dispatch().
  const proc1 = makeFakeProc();
  const ex1 = new CsLspExtractor(proc1, dir);
  assert.doesNotThrow(() => {
    emitLsp(proc1, { jsonrpc: "2.0", method: "$/progress", params: null });
    emitLsp(proc1, { jsonrpc: "2.0", method: "$/progress", params: { token: 1, value: null } });
  }, "$/progress with null params or null value must not throw TypeError");
  ex1.dispose();

  // 2. Numeric token 1 (Restore begin) must NOT be cleared by string token "1" (unrelated end).
  const proc2 = makeFakeProc();
  const ex2 = new CsLspExtractor(proc2, dir, true, false, false, true);
  emitLsp(proc2, { jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
  emitLsp(proc2, { jsonrpc: "2.0", method: "$/progress", params: { token: 1, value: { kind: "begin", title: "Restore" } } });
  emitLsp(proc2, { jsonrpc: "2.0", method: "$/progress", params: { token: "1", value: { kind: "end" } } });

  const started = Date.now();
  await ex2.whenReady(450);
  const elapsed = Date.now() - started;
  ex2.dispose();

  assert.ok(
    elapsed >= 350,
    `string token "1" end must not clear numeric Restore token 1 (expected whenReady(450) to wait >= 350ms, elapsed=${elapsed}ms)`,
  );
});

// ---------------------------------------------------------------------------
// P3b-F4: roslynDiscovery XML scanner handles conditional/CDATA
//         ImportDirectoryBuildProps and unclosed <!-- comments honestly.
// ---------------------------------------------------------------------------

test("P3b-F4: conditional/CDATA ImportDirectoryBuildProps=false must not suppress Directory.Build.props, and unclosed <!-- must not emit active PackageReference", () => {
  const { hasCSharpPackageReferences, checkCSharpRestoreHealth } = getModules();

  // 4a: Conditional PropertyGroup with ImportDirectoryBuildProps=false
  const dirCond = mkTmp("c80-p3bf4a-");
  writeFile(
    path.join(dirCond, "Directory.Build.props"),
    '<Project><ItemGroup><PackageReference Include="Outer.Required.Pkg" Version="1.0.0" /></ItemGroup></Project>\n',
  );
  const csprojCond = path.join(dirCond, "App.csproj");
  writeFile(
    csprojCond,
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup Condition="false"><ImportDirectoryBuildProps>false</ImportDirectoryBuildProps></PropertyGroup></Project>\n',
  );
  assert.strictEqual(
    hasCSharpPackageReferences([csprojCond]),
    true,
    "conditional <PropertyGroup Condition=\"false\"><ImportDirectoryBuildProps>false</ImportDirectoryBuildProps> must not disable ancestor Directory.Build.props",
  );
  assert.strictEqual(checkCSharpRestoreHealth([csprojCond]).restored, false);

  // 4b: CDATA containing ImportDirectoryBuildProps=false
  const dirCdata = mkTmp("c80-p3bf4b-");
  writeFile(
    path.join(dirCdata, "Directory.Build.props"),
    '<Project><ItemGroup><PackageReference Include="Outer.Cdata.Pkg" Version="1.0.0" /></ItemGroup></Project>\n',
  );
  const csprojCdata = path.join(dirCdata, "App.csproj");
  writeFile(
    csprojCdata,
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><Note><![CDATA[<ImportDirectoryBuildProps>false</ImportDirectoryBuildProps>]]></Note></PropertyGroup></Project>\n',
  );
  assert.strictEqual(
    hasCSharpPackageReferences([csprojCdata]),
    true,
    "CDATA containing <ImportDirectoryBuildProps>false</ImportDirectoryBuildProps> must not disable ancestor Directory.Build.props",
  );

  // 4c: Unclosed <!-- comment containing <PackageReference>
  const dirComment = mkTmp("c80-p3bf4c-");
  const csprojComment = path.join(dirComment, "App.csproj");
  writeFile(
    csprojComment,
    '<Project Sdk="Microsoft.NET.Sdk"><!-- <ItemGroup><PackageReference Include="CommentedOut" Version="1.0.0" /></ItemGroup></Project>\n',
  );
  assert.strictEqual(
    hasCSharpPackageReferences([csprojComment]),
    false,
    "unclosed <!-- comment must not leak commented-out <PackageReference> tags as active dependencies",
  );
});
