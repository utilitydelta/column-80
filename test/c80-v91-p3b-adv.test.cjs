"use strict";

// Adversarial Review Suite for Phase 3 Loop 2 Final Gate (`session-v91`, `c80 v0.6.0`).
//
// Every test below proves a concrete, empirically verified defect against the
// current implementation (`dist/c80.cjs`, `src/cli/*`, `session-v91/bench/runner-v06.mjs`):
//   - P3b-F1 [HIGH]: `src/cli/roslynDiscovery.ts` (`CS_SKIP_DIRS` / `findCsprojFiles`)
//            omits `fixtures`, `__fixtures__`, and `testdata`, causing:
//            (a) spurious `roslyn-unrestored-project` warnings on a fully restored C#
//                project that contains an embedded fixture `.csproj` under `test/fixtures/`,
//            (b) `c80 find <sym> --lang cs` on a pure TS workspace to crawl
//                `test/fixtures/*/*.csproj` via `projectRootForLanguage` and spawn Roslyn.
//   - P3b-F2 [HIGH]: Mixed batches (1 valid symbol + 1 multi-way ambiguous bare symbol)
//            allocate `ambiguousSummaryMaxBytes(budget, ambiguousCount=1) = 7,500 B`
//            (85%-94% of the entire batch budget) to the failed item, starving valid
//            `refs` to 0 shown references + dropped `definitionWindow`, dropping the
//            ambiguous item (and all 150 JSON candidates) from `body --json`, and
//            crushing valid `shape` root fields from 60 down to 10.
//   - P3b-F3 [MEDIUM]: Unbudgeted `c80 callers` batch with 30 ambiguous bare symbols
//            overflows both the 9,500 B and 10,240 B shell-truncation ceilings
//            (11,048 B) because `ambiguousSummaryMaxBytes` ignores per-item error
//            prefix overhead and floors at 128 B/item with no batch byte cap.
//   - P3b-F4 [MEDIUM]: `session-v91/bench/runner-v06.mjs` (`auditTranscript`) mishandles
//            `||` short-circuiting (`c80 ok || rg fallback` inflates `grepCalls` even
//            when `daemonStats` is present; `c80 ok || c80 fallback` double-counts
//            `c80Calls`) and fails to reset `andChainShortCircuited` on `||` in
//            `c80 bad && c80 skip || c80 ok && c80 afterOk`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v91-p3b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = fs.realpathSync(path.join(REPO_ROOT, "node_modules", "typescript"));
const SHELL_SAFE_BYTES = 9_500;
const SHELL_CAP_BYTES = 10_240;

const { mod, cleanup } = bundleCore(
  "c80-v91-p3b-adv",
  [
    'export { projectRootForLanguage } from "../src/cli/projectPool";',
    'export { csharpWarningsFor, discoverCSharpWorkspace, findCsprojFiles } from "../src/cli/roslynDiscovery";',
  ].join("\n"),
);

const tempDirs = [];
function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix) {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function linkTs(ws) {
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"));
}

function isLinuxZombie(pid) {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return false;
    const state = stat.slice(closeIdx + 1).trim().split(/\s+/)[0];
    return state === "Z" || state === "X";
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (isLinuxZombie(pid)) return false;
  try {
    process.kill(pid, 0);
    return !isLinuxZombie(pid);
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function listDescendantPids(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  try {
    const out = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
    const childrenByParent = new Map();
    for (const line of out.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length !== 2) continue;
      const p = Number(parts[0]);
      const pp = Number(parts[1]);
      if (!Number.isInteger(p) || !Number.isInteger(pp)) continue;
      if (!childrenByParent.has(pp)) childrenByParent.set(pp, []);
      childrenByParent.get(pp).push(p);
    }
    const found = [];
    const queue = [...(childrenByParent.get(rootPid) || [])];
    const seen = new Set([rootPid]);
    while (queue.length > 0) {
      const cur = queue.shift();
      if (seen.has(cur)) continue;
      seen.add(cur);
      found.push(cur);
      for (const nxt of childrenByParent.get(cur) || []) {
        if (!seen.has(nxt)) queue.push(nxt);
      }
    }
    return found;
  } catch {
    return [];
  }
}

async function waitForPidsDead(pids, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((p) => !isPidAlive(p))) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return pids.every((p) => !isPidAlive(p));
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      NO_COLOR: "1",
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "120000",
      ...envExtra,
    };
    delete env.C80_AGENT_ID;
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {}
      resolve({ status, stdout, stderr, json });
    });
  });
}

async function withIsolatedWorkspace(prefix, fn) {
  const ws = mkTempDir(`c80-p3b-adv-${prefix}-`);
  const runtimeDir = mkRuntimeDir(`c80p3brt-${prefix}-`);
  const trackedPids = new Set();
  const sb = {
    ws,
    runtimeDir,
    envExtra: {},
    async snapshotDaemon() {
      const st = await runC80(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir,
        envExtra: sb.envExtra,
        timeoutMs: 15000,
      });
      const pid = st.json?.result?.pid;
      if (Number.isInteger(pid) && pid > 0) {
        trackedPids.add(pid);
        for (const childPid of listDescendantPids(pid)) {
          trackedPids.add(childPid);
        }
      }
      return st;
    },
  };
  try {
    await fn(sb);
  } finally {
    try {
      await sb.snapshotDaemon();
      await runC80(["stop", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir,
        envExtra: sb.envExtra,
        timeoutMs: 15000,
      });
    } catch {}
    const pids = [...trackedPids];
    const allDead = await waitForPidsDead(pids, 8000);
    if (!allDead) {
      for (const pid of pids) {
        if (isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      await waitForPidsDead(pids, 3000);
    }
    const leftovers = pids.filter((p) => isPidAlive(p));
    assert.deepStrictEqual(leftovers, [], `orphan daemon/LSP PIDs survived teardown: ${leftovers.join(", ")}`);
  }
}

function writeFakeRoslynScript(scriptPath, config) {
  const src = `#!${process.execPath}
"use strict";
const cfg = ${JSON.stringify(config)};
function send(msg) {
  const body = JSON.stringify(msg);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body, "utf8") + "\\r\\n\\r\\n" + body);
}
function handle(msg) {
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          callHierarchyProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "solution/open" || msg.method === "project/open") {
    send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    return;
  }
  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") process.exit(0);
  if (msg.id === undefined) return;
  if (msg.method === "workspace/symbol") {
    const q = String((msg.params && msg.params.query) || "").toLowerCase();
    const list = (cfg.workspaceSymbols || []).filter((s) => {
      if (!q) return true;
      return String(s.name || "").toLowerCase().includes(q);
    });
    send({ jsonrpc: "2.0", id: msg.id, result: list });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: [] });
}
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const header = buf.subarray(0, sep).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    handle(msg);
  }
});
process.stdin.resume();
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
  return scriptPath;
}

test.after(() => {
  cleanup();
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

// ===========================================================================
// P3b-F1: `roslynDiscovery.ts` (`CS_SKIP_DIRS` / `findCsprojFiles`) crawls
//         fixture dirs (`fixtures`, `__fixtures__`, `testdata`)
// ===========================================================================

test("P3b-F1a [E2E Fake Roslyn]: restored C# project with unrestored fixture .csproj under test/fixtures/ must emit zero spurious roslyn-unrestored-project warnings", async () => {
  await withIsolatedWorkspace("f1a-cs-restored-fixture", async (sb) => {
    const binDir = mkTempDir("c80-p3b-f1a-bin-");
    const appCs = path.join(sb.ws, "src", "AppService.cs");
    writeFiles(sb.ws, {
      ".git/HEAD": "ref: refs/heads/main\n",
      "App.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>",
        '  <ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup>',
        "</Project>",
        "",
      ].join("\n"),
      "obj/project.assets.json": "{}\n",
      "src/AppService.cs": "namespace Demo;\npublic sealed class AppService { public int Run() => 1; }\n",
      "test/fixtures/broken/BrokenFixture.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>",
        '  <ItemGroup><PackageReference Include="MissingFixturePkg" Version="9.9.9" /></ItemGroup>',
        "</Project>",
        "",
      ].join("\n"),
      "test/fixtures/broken/Broken.cs": "namespace Broken;\npublic class Broken {}\n",
      "testdata/other/OtherFixture.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>",
        '  <ItemGroup><PackageReference Include="AnotherFixturePkg" Version="1.0.0" /></ItemGroup>',
        "</Project>",
        "",
      ].join("\n"),
    });

    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      workspaceSymbols: [
        {
          name: "AppService",
          kind: 5,
          containerName: "Demo",
          location: {
            uri: pathToFileURL(appCs).href,
            range: { start: { line: 1, character: 20 }, end: { line: 1, character: 30 } },
          },
        },
      ],
    });
    sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };

    const res = await runC80(["find", "AppService", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    await sb.snapshotDaemon();

    assert.strictEqual(res.status, 0, res.stdout);
    const warnings = res.json?.meta?.warnings || [];
    assert.deepStrictEqual(
      warnings.filter((w) => /roslyn-unrestored-project|project\.assets\.json/i.test(w)),
      [],
      `restored C# project must NOT emit spurious unrestored warning from test/fixtures or testdata; got ${JSON.stringify(warnings)}`,
    );
  });
});

test("P3b-F1b [E2E Fake Roslyn]: c80 find --lang cs on a pure TypeScript workspace must not crawl test/fixtures/*/*.csproj and spawn Roslyn", async () => {
  await withIsolatedWorkspace("f1b-ts-cs-fixture", async (sb) => {
    linkTs(sb.ws);
    const binDir = mkTempDir("c80-p3b-f1b-bin-");
    writeFiles(sb.ws, {
      ".git/HEAD": "ref: refs/heads/main\n",
      "package.json": JSON.stringify({ name: "ts-only", version: "1.0.0" }) + "\n",
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
      "src/app.ts": "export function tsFn(): number { return 1; }\n",
      "test/fixtures/cs-sample/Fixture.csproj":
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
      "test/fixtures/cs-sample/Program.cs": "public class Fix {}\n",
    });

    // Unit check: `projectRootForLanguage(ws, "csharp")` must not discover nested fixture `.csproj`.
    assert.strictEqual(
      mod.projectRootForLanguage(sb.ws, "csharp"),
      undefined,
      "projectRootForLanguage(ws, 'csharp') must ignore test/fixtures/*/*.csproj",
    );
    // Explicit root directly inside the fixture still detects its own manifest.
    const fixtureRoot = path.join(sb.ws, "test", "fixtures", "cs-sample");
    assert.strictEqual(mod.projectRootForLanguage(fixtureRoot, "csharp"), fixtureRoot);

    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), { workspaceSymbols: [] });
    sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };

    const res = await runC80(["find", "MissingCsSymbol", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    const st = await sb.snapshotDaemon();
    assert.strictEqual(res.status, 2);
    const csExtractors = (st.json?.result?.extractors || []).filter((e) => e.languageId === "csharp");
    assert.deepStrictEqual(
      csExtractors,
      [],
      `c80 find --lang cs must NOT spawn Roslyn against test/fixtures/; extractors=${JSON.stringify(st.json?.result?.extractors)}`,
    );
  });
});

// ===========================================================================
// P3b-F2: Mixed batch (1 valid symbol + 1 multi-way ambiguous symbol) starves
//         valid `refs`/`shape` output and drops ambiguous `body` JSON item
// ===========================================================================

test("P3b-F2 [Live TS E2E]: mixed batch (valid symbol + 150-way ambiguous bare symbol) must not starve valid refs/shape or erase ambiguous body JSON item", async (t) => {
  await withIsolatedWorkspace("f2-mixed-ambig-starve", async (sb) => {
    linkTs(sb.ws);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
    };
    for (let i = 1; i <= 150; i++) {
      const id = String(i).padStart(3, "0");
      files[`src/services/domain_module_${id}/handler.ts`] = [
        `export interface DupShape { readonly a_${id}: number; }`,
        `export function dupFn(x: number): number { return x + ${i}; }`,
      ].join("\n") + "\n";
    }
    const fields = Array.from(
      { length: 60 },
      (_, i) => `  readonly domainConfigurationField_${String(i).padStart(2, "0")}: string;`,
    );
    files["src/real.ts"] = [
      `export interface RealBigStruct {\n${fields.join("\n")}\n}`,
      "export function realTarget(x: number): number {",
      ...Array.from({ length: 60 }, (_, i) => `  const v${i} = x + ${i} + "some_padding_data_for_body_size";`),
      "  return x;",
      "}",
    ].join("\n") + "\n";
    const callerLines = ['import { realTarget } from "./real";'];
    for (let i = 1; i <= 30; i++) {
      callerLines.push(`export function caller_${i}() { return realTarget(${i}); }`);
    }
    files["src/real_callers.ts"] = callerLines.join("\n") + "\n";
    writeFiles(sb.ws, files);

    await t.test("P3b-F2a: mixed refs preserves valid target refs + definitionWindow alongside ambiguous item", async () => {
      const mixedRefsText = await runC80(["refs", "realTarget", "dupFn", "--lang", "ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      await sb.snapshotDaemon();
      assert.strictEqual(mixedRefsText.status, 0);
      assert.ok(
        Buffer.byteLength(mixedRefsText.stdout + mixedRefsText.stderr, "utf8") <= SHELL_SAFE_BYTES,
        "mixed refs text must stay <= 9,500 B",
      );
      const mixedRefsJson = await runC80(["refs", "realTarget", "dupFn", "--lang", "ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(mixedRefsJson.status, 0);
      const refItems = mixedRefsJson.json?.result?.results || [];
      assert.strictEqual(refItems.length, 2, "mixed refs must retain both batch items");
      assert.ok(
        refItems[0]?.ok === true && refItems[0]?.result?.shownRefs >= 1 && refItems[0]?.result?.definitionWindow,
        `failed ambiguous item starved valid refs item to shownRefs=${refItems[0]?.result?.shownRefs} / hasDef=${Boolean(refItems[0]?.result?.definitionWindow)}`,
      );
      assert.strictEqual(refItems[1]?.error?.code, "ambiguous-symbol");
      assert.ok(
        refItems[1]?.error?.details?.candidates?.length >= 150,
        "mixed refs --json must preserve all 150 structured candidates for ambiguous item",
      );
    });

    await t.test("P3b-F2b: mixed body retains ambiguous item and all 150 JSON candidates alongside valid target", async () => {
      const mixedBodyText = await runC80(["body", "realTarget", "dupFn", "--lang", "ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(mixedBodyText.status, 0);
      assert.ok(
        Buffer.byteLength(mixedBodyText.stdout + mixedBodyText.stderr, "utf8") <= SHELL_SAFE_BYTES,
        "mixed body text must stay <= 9,500 B",
      );
      const mixedBodyJson = await runC80(["body", "realTarget", "dupFn", "--lang", "ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(mixedBodyJson.status, 0);
      const bodyItems = mixedBodyJson.json?.result?.results || [];
      assert.strictEqual(
        bodyItems.length,
        2,
        `mixed body --json dropped the ambiguous item (results.length=${bodyItems.length}, omittedCount=${mixedBodyJson.json?.result?.omittedCount}) because its summary grabbed 7,500 B`,
      );
      assert.strictEqual(bodyItems[1]?.error?.code, "ambiguous-symbol");
      assert.ok(
        bodyItems[1]?.error?.details?.candidates?.length >= 150,
        "mixed body --json must preserve all 150 structured candidates for ambiguous item",
      );
    });

    await t.test("P3b-F2c: mixed shape does not crush valid 60-field struct to feed failed ambiguous summary", async () => {
      const mixedShapeText = await runC80(["shape", "RealBigStruct", "DupShape", "--lang", "ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(mixedShapeText.status, 0);
      assert.ok(
        Buffer.byteLength(mixedShapeText.stdout + mixedShapeText.stderr, "utf8") <= SHELL_SAFE_BYTES,
        "mixed shape text must stay <= 9,500 B",
      );
      const keptFieldMatches = mixedShapeText.stdout.match(/domainConfigurationField_\d+/g) || [];
      assert.ok(
        keptFieldMatches.length >= 40,
        `failed ambiguous item starved valid 60-field RealBigStruct down to ${keptFieldMatches.length} fields`,
      );
    });
  });
});

// ===========================================================================
// P3b-F3: Unbudgeted `c80 callers` batch with 30 ambiguous symbols overflows
//         the 9,500 B / 10,240 B shell-truncation cap
// ===========================================================================

test("P3b-F3 [Live TS E2E]: batched c80 callers with 30 ambiguous bare symbols must stay <= 9,500 B while keeping full JSON candidates", async () => {
  await withIsolatedWorkspace("f3-callers-30-ambig", async (sb) => {
    linkTs(sb.ws);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
    };
    const symCount = 30;
    const fileCount = 10;
    for (let f = 1; f <= fileCount; f++) {
      const fid = String(f).padStart(2, "0");
      const lines = [];
      for (let s = 1; s <= symCount; s++) {
        const sid = String(s).padStart(2, "0");
        lines.push(`export function handleDomainOrderEvent_${sid}(x: number): number { return x + ${f * 100 + s}; }`);
      }
      files[`src/domain_pkg_${fid}/event_handlers.ts`] = lines.join("\n") + "\n";
    }
    writeFiles(sb.ws, files);

    const syms = Array.from({ length: symCount }, (_, i) => `handleDomainOrderEvent_${String(i + 1).padStart(2, "0")}`);
    const textRes = await runC80(["callers", ...syms, "--lang", "ts"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    await sb.snapshotDaemon();
    assert.strictEqual(textRes.status, 2);
    const bytes = Buffer.byteLength(textRes.stdout + textRes.stderr, "utf8");
    assert.ok(
      bytes <= SHELL_SAFE_BYTES,
      `30-way ambiguous callers batch overflowed shell cap (${bytes} B > ${SHELL_SAFE_BYTES} B; shell truncation cap ${SHELL_CAP_BYTES} B)`,
    );

    const jsonRes = await runC80(["callers", ...syms, "--lang", "ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(jsonRes.status, 2);
    const results = jsonRes.json?.result?.results || [];
    assert.strictEqual(results.length, symCount);
    for (const item of results) {
      assert.strictEqual(item.error?.code, "ambiguous-symbol");
      assert.strictEqual(item.error?.details?.candidates?.length, fileCount);
    }
  });
});

// ===========================================================================
// P3b-F4: `runner-v06.mjs` (`auditTranscript`) mishandles `||` short-circuiting
//         and `&&` -> `||` -> `&&` state reset
// ===========================================================================

test("P3b-F4 [benchmark audit]: runner-v06.mjs must not count short-circuited || fallbacks (including grepCalls even with daemonStats) and must reset && short-circuit on ||", async (t) => {
  const runnerPath = path.join(REPO_ROOT, "session-v91", "bench", "runner-v06.mjs");
  if (!fs.existsSync(runnerPath)) {
    t.skip("gitignored session-v91/bench/runner-v06.mjs is not present in this checkout");
    return;
  }
  const runnerMod = await import(pathToFileURL(runnerPath).href);

  const mkToolEvent = (cmd, output) =>
    JSON.stringify({
      event: "step_update",
      step_update: {
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { parameters: { CommandLine: cmd }, output },
      },
    });

  await t.test("P3b-F4a: short-circuited `c80 ok || rg fallback` must not inflate grepCalls even with daemonStats", () => {
    const orRgJsonl = mkToolEvent(
      "c80 find Good || rg -n Good src/",
      'Command exited with code 0.\n\nCommand output:\nfind "Good" (rust, 1 match)\n  src/lib.rs:1  fn  pub fn Good()  -> src/lib.rs::Good\n',
    );
    const orRgWithDaemon = runnerMod.auditTranscript(orRgJsonl, "v06", {
      totalCalls: 1,
      errorCalls: 0,
      byCommand: { find: { calls: 1 } },
    });
    assert.strictEqual(orRgWithDaemon.grepCalls, 0, "short-circuited `|| rg` after successful c80 must NOT count as a grepCall");
  });

  await t.test("P3b-F4b: short-circuited `c80 ok || c80 fallback` must not double-count c80Calls", () => {
    const orC80Jsonl = mkToolEvent(
      "c80 find Good || c80 find Fallback",
      'Command exited with code 0.\n\nCommand output:\nfind "Good" (rust, 1 match)\n',
    );
    const orC80NoDaemon = runnerMod.auditTranscript(orC80Jsonl, "v06", null);
    assert.strictEqual(orC80NoDaemon.c80Calls, 1, "short-circuited `|| c80` after successful c80 must NOT be counted");
  });

  await t.test("P3b-F4c: `c80 bad && c80 skip || c80 ok && c80 afterOk` must reset && short-circuit on ||", () => {
    const recoverJsonl = mkToolEvent(
      "c80 shape Bad && c80 refs Skip || c80 find Ok && c80 body AfterOk",
      'Command exited with code 0.\n\nCommand output:\nnot-found: no rust type named Bad\nfind "Ok" (rust, 1 match)\nAfterOk (fn, rust) in src/lib.rs:1-3\n',
    );
    const recoverNoDaemon = runnerMod.auditTranscript(recoverJsonl, "v06", null);
    assert.strictEqual(
      recoverNoDaemon.c80Calls,
      3,
      "recovering via `|| c80 find Ok && c80 body AfterOk` must reset && short-circuit and count 3 executed c80 calls",
    );
    assert.strictEqual(recoverNoDaemon.c80Errors, 1);
    assert.deepStrictEqual(recoverNoDaemon.c80ByVerb, { shape: 1, find: 1, body: 1 });
  });
});
