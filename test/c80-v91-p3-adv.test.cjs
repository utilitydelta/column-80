"use strict";

// Adversarial Review Suite for Phase 3 Loop 1 (`session-v91`, `c80 v0.6.0`).
//
// Every test below proves a concrete, empirically verified defect against the
// current implementation (`dist/c80.cjs` / `src/cli/*` / `session-v91/bench/*` /
// `docs/cli-roadmap.md`):
//   - P3-F1: `languagesAtRoot` / `discoverWorkspaceLanguages` crawl nested test
//            fixture dirs (`test/fixtures/`, `tests/fixtures/`, `fixtures/`,
//            `__fixtures__/`, `testdata/`), spawning `rust-analyzer` and
//            mutating `test/fixtures/*` with `Cargo.lock`/`target/` on read-only
//            `c80 find <sym>` (omitting `--lang`).
//   - P3-F2: `c80 find` (single & batch) and bare-symbol `body`/`callers`/`refs`
//            refusals omit `roslyn-unrestored-project` warnings on unrestored C#
//            projects (`csharpWarningsFor` parity).
//   - P3-F3: Bare-symbol `ambiguous-symbol` refusals on `c80 body`, `c80 callers`,
//            `c80 refs` (single & batch) and within-file `c80 pack` invoke
//            `formatCandidateSummary` with no `maxBytes` cap, overflowing the
//            9,500 B / 10,240 B shell-truncation ceiling.
//   - P3-F4: `trimUsageWindowToTokens` (`P2c-F1`) greedily consumes all leading
//            context lines (`startIdx = 0..anchor-1`) before expanding `endIdx`
//            through a multi-line call, amputating call arguments even when the
//            complete call fits inside `maxTokens`.
//   - P3-F5: `session-v91/bench/runner-v06.mjs` (`auditTranscript`) and
//            `analyze-v06.mjs` -> `report-v06.md` miscount `c80Calls`/`c80Errors`
//            on chained `&&` (`CEL-REF-1-v06-r2`: 8/2 vs daemon 7/1) and `||`
//            (`RUST-TRUNC-v05-r1`: err 0 vs daemon 1).
//   - P3-F6: `docs/cli-roadmap.md` still carries stale `"benchmark pending"` /
//            `"runs immediately after packaging"` placeholders after the 36-run
//            controlled benchmark completed.
//
// Run: SKIP_LIVE=1 node --test test/c80-v91-p3-adv.test.cjs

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

const { mod, cleanup } = bundleCore(
  "c80-v91-p3-adv",
  [
    'export { languagesAtRoot, discoverWorkspaceLanguages } from "../src/cli/projectPool";',
    'export { packWithExtractor, resolveUsageWindowAnchorIndex, trimUsageWindowToTokens } from "../src/cli/packCore";',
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

function hasBinary(cmd) {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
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
  const ws = mkTempDir(`c80-p3-adv-${prefix}-`);
  const runtimeDir = mkRuntimeDir(`c80p3rt-${prefix}-`);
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

function linkTs(ws) {
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"));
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
// P3-F1: `languagesAtRoot` / `discoverWorkspaceLanguages` crawl test fixtures
// ===========================================================================

test("P3-F1a [unit]: languagesAtRoot & discoverWorkspaceLanguages must not crawl test/fixtures, tests/fixtures, fixtures, __fixtures__, or testdata", () => {
  const ws = mkTempDir("c80-p3-f1a-");
  writeFiles(ws, {
    "package.json": JSON.stringify({ name: "host-ts-repo", version: "1.0.0" }) + "\n",
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
    "src/index.ts": "export function collectUsageWindows(): number { return 42; }\n",
    "test/fixtures/rust-crate/Cargo.toml": '[package]\nname = "rust_fixture"\nversion = "0.1.0"\nedition = "2021"\n',
    "test/fixtures/rust-crate/src/lib.rs": "pub fn fixture_rs() -> i32 { 1 }\n",
    "tests/fixtures/go-mod/go.mod": "module example.com/gofixture\n\ngo 1.22\n",
    "tests/fixtures/go-mod/main.go": "package gofixture\nfunc Fix() {}\n",
    "__fixtures__/py-pkg/pyproject.toml": '[project]\nname = "pyfix"\nversion = "0.1.0"\n',
    "__fixtures__/py-pkg/app.py": "def fix(): return 1\n",
    "testdata/cs-proj/Fixture.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
    "testdata/cs-proj/Program.cs": "public class Fix {}\n",
    "fixtures/js-pkg/package.json": JSON.stringify({ name: "js-fixture", version: "1.0.0" }) + "\n",
    "fixtures/js-pkg/index.js": "export function fixJs() { return 1; }\n",
  });

  const roots = mod.languagesAtRoot(ws);
  const discovered = mod.discoverWorkspaceLanguages(ws);

  const fixtureRootRe = /(?:^|\/)(?:test\/fixtures|tests\/fixtures|fixtures|__fixtures__|testdata)(?:\/|$)/;
  const badFromLangs = roots.filter((r) => fixtureRootRe.test(path.relative(ws, r.projectRoot).replace(/\\/g, "/")));
  const badFromDiscover = discovered.filter((r) =>
    fixtureRootRe.test(path.relative(ws, r.projectRoot).replace(/\\/g, "/")),
  );

  assert.deepStrictEqual(
    badFromLangs,
    [],
    `languagesAtRoot must skip nested fixture manifests; leaked: ${JSON.stringify(badFromLangs)}`,
  );
  assert.deepStrictEqual(
    badFromDiscover,
    [],
    `discoverWorkspaceLanguages must skip nested fixture manifests; leaked: ${JSON.stringify(badFromDiscover)}`,
  );
  assert.deepStrictEqual(
    discovered.map((d) => ({ lang: d.languageId, rel: path.relative(ws, d.projectRoot) || "." })),
    [{ lang: "typescript", rel: "." }],
    "only the root TypeScript workspace should be auto-detected",
  );
});

test("P3-F1b [Live E2E]: c80 find <tsSym> (without --lang) must not spawn rust-analyzer or write Cargo.lock/target/ inside test/fixtures/", async (t) => {
  if (!hasBinary("rust-analyzer") || !hasBinary("cargo")) {
    return t.skip("rust-analyzer / cargo not on PATH");
  }

  await withIsolatedWorkspace("f1b-fixtures", async (sb) => {
    linkTs(sb.ws);
    writeFiles(sb.ws, {
      "package.json": JSON.stringify({ name: "ts-with-rust-fixtures", version: "1.0.0" }) + "\n",
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
      "src/usageWindows.ts": "export function collectUsageWindows(count: number): number { return count + 1; }\n",
      "test/fixtures/sample-crate/Cargo.toml":
        '[package]\nname = "sample_crate"\nversion = "0.1.0"\nedition = "2021"\n',
      "test/fixtures/sample-crate/src/lib.rs": "pub fn sample_helper() -> usize { 7 }\n",
    });

    const fixtureDir = path.join(sb.ws, "test", "fixtures", "sample-crate");
    const beforeEntries = fs.readdirSync(fixtureDir).sort();

    const res = await runC80(["find", "collectUsageWindows", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      timeoutMs: 60000,
    });
    const st = await sb.snapshotDaemon();

    assert.strictEqual(res.status, 0, `c80 find failed: ${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.json?.ok, true);
    assert.strictEqual(res.json.result.matches[0]?.symbol, "collectUsageWindows");

    const extractors = st.json?.result?.extractors || [];
    const rustExtractors = extractors.filter((e) => e.languageId === "rust");
    assert.deepStrictEqual(
      rustExtractors,
      [],
      `c80 find without --lang must NOT spawn rust-analyzer on test/fixtures/; status extractors=${JSON.stringify(extractors)}`,
    );

    const afterEntries = fs.readdirSync(fixtureDir).sort();
    assert.deepStrictEqual(
      afterEntries,
      beforeEntries,
      `read-only c80 find mutated test/fixtures/sample-crate/ on disk (before=${JSON.stringify(beforeEntries)}, after=${JSON.stringify(afterEntries)})`,
    );
  });
});

// ===========================================================================
// P3-F2: Unrestored C# `roslyn-unrestored-project` warnings missing on `find`
//        and bare-symbol `body` / `callers` / `refs` refusals
// ===========================================================================

test("P3-F2 [E2E Fake Roslyn]: c80 find (single & batch) and bare-symbol body/callers/refs refusals must emit roslyn-unrestored-project warning on unrestored C# projects", async () => {
  await withIsolatedWorkspace("f2-cs-warn", async (sb) => {
    const binDir = mkTempDir("c80-p3-f2-bin-");
    const appCs = path.join(sb.ws, "src", "AppService.cs");
    writeFiles(sb.ws, {
      "Demo.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>",
        "  <ItemGroup>",
        '    <PackageReference Include="Microsoft.Data.Sqlite" Version="10.0.10" />',
        "  </ItemGroup>",
        "</Project>",
        "",
      ].join("\n"),
      "src/AppService.cs": [
        "namespace Demo;",
        "public sealed class AppService {",
        "  public int Compute() => 1;",
        "}",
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

    const assertHasUnrestoredWarning = (res, label) => {
      const warnings = res.json?.meta?.warnings || [];
      assert.ok(
        warnings.some((w) => /roslyn-unrestored-project|project\.assets\.json|dotnet restore/i.test(w)),
        `${label}: expected roslyn-unrestored-project warning in meta.warnings, got ${JSON.stringify(warnings)} (status=${res.status})`,
      );
    };

    // Single `c80 find` (both ok and not-found)
    const findOk = await runC80(["find", "AppService", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    await sb.snapshotDaemon();
    assert.strictEqual(findOk.status, 0, findOk.stdout);
    assertHasUnrestoredWarning(findOk, "c80 find AppService (ok)");

    const findMiss = await runC80(["find", "MissingUnrestoredType", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(findMiss.status, 2, findMiss.stdout);
    assertHasUnrestoredWarning(findMiss, "c80 find MissingUnrestoredType (not-found)");

    // Batched `c80 find`
    const findBatch = await runC80(["find", "AppService", "MissingUnrestoredType", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(findBatch.status, 0, findBatch.stdout);
    assertHasUnrestoredWarning(findBatch, "c80 find batch");

    // Bare-symbol `body`, `callers`, `refs` on unrestored `not-found`
    for (const verb of ["body", "callers", "refs"]) {
      const res = await runC80([verb, "MissingUnrestoredType", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(res.status, 2, `${verb}: ${res.stdout}`);
      assertHasUnrestoredWarning(res, `bare c80 ${verb} MissingUnrestoredType (not-found)`);
    }
  });
});

// ===========================================================================
// P3-F3: `ambiguous-symbol` shell-cap overflow on bare-symbol body/callers/refs
//        (single & batch) and within-file pack (incomplete P2c-F2c fix)
// ===========================================================================

test("P3-F3 [Live TS E2E]: 150-way ambiguous-symbol refusal on body, callers, refs (single & batch), and pack must stay <= 9,500 B while keeping full JSON candidates", async () => {
  await withIsolatedWorkspace("f3-ambig-cap", async (sb) => {
    linkTs(sb.ws);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
    };
    const count = 150;
    for (let i = 1; i <= count; i++) {
      const id = String(i).padStart(3, "0");
      files[`src/services/domain_module_${id}/request_handler.ts`] =
        `export function dupHandler(v: number): number { return v + ${i}; }\n`;
    }
    const manyLines = [];
    for (let i = 1; i <= count; i++) {
      const id = String(i).padStart(3, "0");
      manyLines.push(
        `export class VeryLongServiceModuleContainer_${id} { processRequest(x: number): number { return x + ${i}; } }`,
      );
    }
    files["src/many_methods.ts"] = manyLines.join("\n") + "\n";
    writeFiles(sb.ws, files);

    const checkRefusal = async (args, label) => {
      const textRes = await runC80(args, {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 60000,
      });
      await sb.snapshotDaemon();
      assert.strictEqual(textRes.status, 2, `${label}: expected exit 2, got ${textRes.status}`);
      const combined = textRes.stdout + textRes.stderr;
      const bytes = Buffer.byteLength(combined, "utf8");
      assert.ok(
        bytes <= SHELL_SAFE_BYTES,
        `${label}: ambiguous-symbol text output overflowed shell cap (${bytes} B > ${SHELL_SAFE_BYTES} B)`,
      );

      const jsonRes = await runC80([...args, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 60000,
      });
      assert.strictEqual(jsonRes.status, 2, `${label} --json: expected exit 2`);
      const err = jsonRes.json?.error;
      assert.strictEqual(err?.code, "ambiguous-symbol", `${label} --json: expected ambiguous-symbol`);
      const candidates = Array.isArray(err?.details?.candidates)
        ? err.details.candidates
        : jsonRes.json?.result?.results?.[0]?.error?.details?.candidates;
      assert.ok(
        Array.isArray(candidates) && candidates.length >= count,
        `${label} --json: must preserve all ${count} structured candidates in JSON, got ${candidates?.length}`,
      );
    };

    await checkRefusal(["body", "dupHandler", "--lang", "ts"], "single bare body dupHandler");
    await checkRefusal(["body", "dupHandler", "missingOther", "--lang", "ts"], "batch bare body dupHandler");
    await checkRefusal(["callers", "dupHandler", "--lang", "ts"], "single bare callers dupHandler");
    await checkRefusal(["callers", "dupHandler", "missingOther", "--lang", "ts"], "batch bare callers dupHandler");
    await checkRefusal(["refs", "dupHandler", "--lang", "ts"], "single bare refs dupHandler");
    await checkRefusal(["refs", "dupHandler", "missingOther", "--lang", "ts"], "batch bare refs dupHandler");
    await checkRefusal(["pack", "src/many_methods.ts::processRequest"], "within-file pack processRequest");
  });
});

// ===========================================================================
// P3-F4: `trimUsageWindowToTokens` (`P2c-F1`) amputates multi-line call
//        arguments in favor of unrelated leading context lines
// ===========================================================================

test("P3-F4 [unit]: trimUsageWindowToTokens must preserve multi-line call continuation lines before spending budget on unrelated leading context lines", () => {
  const win = {
    file: "/ws/src/caller.ts",
    startLine: 8,
    endLine: 14,
    text: [
      "  // " + "a".repeat(95),
      "  // " + "b".repeat(95),
      "  const out = targetFn(",
      "    firstLongArgumentNameForCall,",
      "    secondLongArgumentNameForCall,",
      "  );",
      "  return out;",
    ].join("\n"),
  };
  const callers = [
    {
      name: "runCaller",
      file: "/ws/src/caller.ts",
      line: 10,
      column: 15,
      callerDefLine: 1,
      inWorkspace: true,
    },
  ];
  const anchorIdx = mod.resolveUsageWindowAnchorIndex(win, callers, "targetFn", 2);
  assert.strictEqual(anchorIdx, 2, "anchor should point to line 10 (`const out = targetFn(`)");

  // Budget of 65 tokens (260 B): easily fits the entire 4-line multi-line call
  // (lines 10-13, ~120 B = 30 tokens) with room to spare, OR the two unrelated
  // 100-byte leading comment lines + only `const out = targetFn(` (~242 B = 61
  // tokens) while amputating every argument line and closing `);`.
  const trimmed = mod.trimUsageWindowToTokens(win, 65, "/ws", anchorIdx);
  assert.ok(trimmed !== undefined, "trimmed window must fit in 65 tokens");
  assert.ok(trimmed.cost <= 65, `trimmed cost ${trimmed.cost} must stay <= 65`);
  assert.ok(
    trimmed.window.text.includes("firstLongArgumentNameForCall") &&
      trimmed.window.text.includes("secondLongArgumentNameForCall") &&
      trimmed.window.text.includes(");"),
    `trimUsageWindowToTokens amputated multi-line call arguments in favor of leading comments:\n${trimmed.window.text}`,
  );
});

// ===========================================================================
// P3-F5: Benchmark transcript auditor double-counts short-circuited `&&` calls
//        and misses `||`-masked `c80` errors in `summary-v06-eval.json` / `report-v06.md`
// ===========================================================================

test("P3-F5 [benchmark audit]: summary-v06-eval.json and report-v06.md must match authoritative daemonStats on chained && / || c80 calls", (t) => {
  const summaryPath = path.join(REPO_ROOT, "session-v91", "bench", "summary-v06-eval.json");
  const reportPath = path.join(REPO_ROOT, "session-v91", "bench", "report-v06.md");
  if (!fs.existsSync(summaryPath) || !fs.existsSync(reportPath)) {
    t.skip("gitignored session-v91/bench artifacts are not present in this checkout");
    return;
  }
  const rows = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  const report = fs.readFileSync(reportPath, "utf8");

  const mismatches = [];
  for (const r of rows) {
    if (r.arm === "A" || !r.daemonStats) continue;
    const dCalls = r.daemonStats.totalCalls;
    const dErrs = r.daemonStats.errorCalls;
    if (r.c80Calls !== dCalls || r.c80Errors !== dErrs) {
      mismatches.push({
        runId: r.runId,
        txCalls: r.c80Calls,
        daemonCalls: dCalls,
        txErrors: r.c80Errors,
        daemonErrors: dErrs,
      });
    }
  }
  assert.deepStrictEqual(
    mismatches,
    [],
    `summary-v06-eval.json disagrees with authoritative live daemonStats on executed c80 calls/errors: ${JSON.stringify(mismatches)}`,
  );

  // Specifically verify report-v06.md does not report inflated v0.6.0 calls (70 (6) instead of 69 (5))
  // or under-reported v0.5.0 errors (27 (4) instead of 27 (5)).
  assert.doesNotMatch(
    report,
    /\|\s*`c80 v0\.6\.0`\s*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|\s*70 \(6\)\s*\|/,
    "report-v06.md Overall Summary inflated v0.6.0 calls/errors to 70 (6) due to short-circuited && in CEL-REF-1-v06-r2",
  );
  assert.doesNotMatch(
    report,
    /\|\s*`c80 v0\.5\.0`\s*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|[^|\n]*\|\s*27 \(4\)\s*\|/,
    "report-v06.md Overall Summary under-reported v0.5.0 errors as 27 (4) due to || fallback in RUST-TRUNC-v05-r1",
  );
});

// ===========================================================================
// P3-F6: `docs/cli-roadmap.md` still carries stale "benchmark pending" text
// ===========================================================================

test("P3-F6 [docs audit]: docs/cli-roadmap.md must replace stale Session 4E 'benchmark pending' placeholders with verified report-v06.md results", (t) => {
  const roadmapPath = path.join(REPO_ROOT, "docs", "cli-roadmap.md");
  if (!fs.existsSync(roadmapPath)) {
    t.skip("docs/cli-roadmap.md retired to private ../column-80-bots/docs/roadmap.md");
    return;
  }
  const roadmap = fs.readFileSync(roadmapPath, "utf8");
  const s4eIdx = roadmap.indexOf("## Session 4E");
  assert.ok(s4eIdx >= 0, "Session 4E section must exist in docs/cli-roadmap.md");
  const s4eSection = roadmap.slice(s4eIdx, roadmap.indexOf("## Session 4F", s4eIdx));

  assert.doesNotMatch(
    roadmap,
    /4E \(`v0\.6\.0`\).*benchmark pending/i,
    "docs/cli-roadmap.md overview table still marks Session 4E as 'benchmark pending'",
  );
  assert.doesNotMatch(
    s4eSection,
    /BENCHMARK PENDING|runs immediately after packaging/i,
    "docs/cli-roadmap.md Session 4E section still contains stale 'BENCHMARK PENDING' / 'runs immediately after packaging' placeholder",
  );
});
