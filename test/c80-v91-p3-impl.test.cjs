"use strict";

// White-box unit & integration tests for c80 v0.6.0 Phase 3 Loop 2 hardening:
//   - Fixture-directory exclusion (`SKIP_DIRS`) preserving explicit `--root` inside fixtures
//   - Deduplicated `roslyn-unrestored-project` warnings on C# `find` and bare-symbol refusals
//   - Shared & per-batch `ambiguous-symbol` text summary capping (`ambiguousSummaryMaxBytes`)
//     across `body`, `callers`, `refs`, `pack`, and `shape` (including `--budget 0` & small budgets)
//   - Forward-first, backward-fill `trimUsageWindowToTokens` boundary math
//   - Operator-aware shell parsing & `daemonStats` reconciliation in `runner-v06.mjs`
//
// Run: SKIP_LIVE=1 node --test test/c80-v91-p3-impl.test.cjs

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
  "c80-v91-p3-impl",
  [
    'export { languagesAtRoot, discoverWorkspaceLanguages, projectRootForLanguage } from "../src/cli/projectPool";',
    'export { findCsprojFiles, collectCSharpManifests, discoverCSharpWorkspace, csharpRestoreHealthFor, csharpWarningsFor } from "../src/cli/roslynDiscovery";',
    'export { DEFAULT_AMBIGUOUS_SUMMARY_MAX_BYTES, AMBIGUOUS_BATCH_SHELL_SAFE_BYTES, MIXED_BATCH_AMBIGUOUS_SUMMARY_MAX_BYTES, ambiguousSummaryMaxBytes, formatCandidateSummary } from "../src/cli/addressing";',
    'export { trimUsageWindowToTokens } from "../src/cli/packCore";',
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
  const ws = mkTempDir(`c80-p3-impl-${prefix}-`);
  const runtimeDir = mkRuntimeDir(`c80p3i-${prefix}-`);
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

// ---------------------------------------------------------------------------
// 1. Fixture-directory exclusion preserves explicit `--root` inside fixtures
// ---------------------------------------------------------------------------

test("explicit --root directly inside a fixture directory still detects its own manifest", () => {
  const ws = mkTempDir("c80-p3-impl-fixroot-");
  writeFiles(ws, {
    ".git/HEAD": "ref: refs/heads/main\n",
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }) + "\n",
    "src/main.ts": "export const x = 1;\n",
    "test/fixtures/rust-crate/Cargo.toml": '[package]\nname = "rfix"\nversion = "0.1.0"\nedition = "2021"\n',
    "test/fixtures/rust-crate/src/lib.rs": "pub fn f() {}\n",
    "testdata/go-mod/go.mod": "module example.com/gfix\n\ngo 1.22\n",
    "__fixtures__/js-pkg/package.json": JSON.stringify({ name: "jfix", version: "1.0.0" }) + "\n",
    "__fixtures__/js-pkg/jsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true } }) + "\n",
  });

  // Scanning from repo root skips all fixture directories.
  const fromRepo = mod.discoverWorkspaceLanguages(ws);
  assert.deepStrictEqual(
    fromRepo.map((e) => ({ lang: e.languageId, rel: path.relative(ws, e.projectRoot) || "." })),
    [{ lang: "typescript", rel: "." }],
  );

  // Explicit root inside each fixture still resolves its own root manifest.
  const cases = [
    { rel: "test/fixtures/rust-crate", expectedLang: "rust" },
    { rel: "testdata/go-mod", expectedLang: "go" },
    { rel: "__fixtures__/js-pkg", expectedLang: "typescript" },
  ];
  for (const row of cases) {
    const abs = path.join(ws, row.rel);
    const detected = mod.discoverWorkspaceLanguages(abs);
    assert.ok(
      detected.some((e) => e.languageId === row.expectedLang && e.projectRoot === abs),
      `${row.rel}: expected explicit root to detect ${row.expectedLang} at ${abs}, got ${JSON.stringify(detected)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Deduplicated `roslyn-unrestored-project` warnings on C# ambiguous & batch refusals
// ---------------------------------------------------------------------------

test("unrestored C# bare-symbol ambiguous & batch refusals emit deduplicated warning; restored project emits none", async () => {
  await withIsolatedWorkspace("cs-warn-dedupe", async (sb) => {
    const binDir = mkTempDir("c80-p3-impl-bin-");
    const fileA = path.join(sb.ws, "src", "A.cs");
    const fileB = path.join(sb.ws, "src", "B.cs");
    writeFiles(sb.ws, {
      "Demo.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>",
        '  <ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup>',
        "</Project>",
        "",
      ].join("\n"),
      "src/A.cs": "namespace Demo.A;\npublic class DupService { public void Run() {} }\n",
      "src/B.cs": "namespace Demo.B;\npublic class DupService { public void Run() {} }\n",
    });

    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      workspaceSymbols: [
        {
          name: "DupService",
          kind: 5,
          containerName: "Demo.A",
          location: {
            uri: pathToFileURL(fileA).href,
            range: { start: { line: 1, character: 13 }, end: { line: 1, character: 23 } },
          },
        },
        {
          name: "DupService",
          kind: 5,
          containerName: "Demo.B",
          location: {
            uri: pathToFileURL(fileB).href,
            range: { start: { line: 1, character: 13 }, end: { line: 1, character: 23 } },
          },
        },
      ],
    });
    sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };

    const countUnrestored = (res) =>
      (res.json?.meta?.warnings || []).filter((w) => /roslyn-unrestored-project|project\.assets\.json/i.test(w)).length;

    // Single bare ambiguous refusal
    const ambigBody = await runC80(["body", "DupService", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    await sb.snapshotDaemon();
    assert.strictEqual(ambigBody.status, 2);
    assert.strictEqual(ambigBody.json?.error?.code, "ambiguous-symbol");
    assert.strictEqual(countUnrestored(ambigBody), 1, "ambiguous refusal must emit exactly 1 deduplicated warning");

    // Batch bare refusals on body, callers, refs
    for (const verb of ["body", "callers", "refs"]) {
      const res = await runC80([verb, "MissingOne", "MissingTwo", "--lang", "cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(res.status, 2, `${verb} batch: ${res.stdout}`);
      assert.strictEqual(countUnrestored(res), 1, `${verb} batch must emit exactly 1 deduplicated unrestored warning`);
    }

    // Adding obj/project.assets.json marks project restored -> 0 unrestored warnings
    writeFiles(sb.ws, { "obj/project.assets.json": "{}\n" });
    const restoredFind = await runC80(["find", "DupService", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(restoredFind.status, 0, restoredFind.stdout);
    assert.strictEqual(countUnrestored(restoredFind), 0, "restored C# project must emit 0 unrestored warnings");
  });
});

// ---------------------------------------------------------------------------
// 3. `ambiguousSummaryMaxBytes` budget math & multi-ambiguous-item batches
// ---------------------------------------------------------------------------

test("ambiguousSummaryMaxBytes computes exact caps, batch splits, mixed-batch shares, zero-headroom, and unlimited mode", () => {
  assert.strictEqual(mod.DEFAULT_AMBIGUOUS_SUMMARY_MAX_BYTES, 7_500);
  assert.strictEqual(mod.AMBIGUOUS_BATCH_SHELL_SAFE_BYTES, 9_500);
  assert.strictEqual(mod.MIXED_BATCH_AMBIGUOUS_SUMMARY_MAX_BYTES, 1_800);
  const rows = [
    { name: "unlimited single (budget=0)", budget: 0, count: 1, opts: undefined, expected: undefined },
    { name: "unlimited batch (budget=0, count=4)", budget: 0, count: 4, opts: undefined, expected: undefined },
    { name: "unlimited mixed batch (budget=0, okCount=1)", budget: 0, count: 1, opts: { okCount: 1, totalItems: 2, overheadBytes: 100, maxTotalBytes: 8000 }, expected: undefined },
    { name: "unbudgeted single (callers)", budget: undefined, count: 1, opts: undefined, expected: 7_500 },
    { name: "unbudgeted 2-way batch", budget: undefined, count: 2, opts: undefined, expected: 3_750 },
    { name: "unbudgeted 3-way batch", budget: undefined, count: 3, opts: undefined, expected: 2_500 },
    { name: "unbudgeted 100-way batch divides without 128 B floor", budget: undefined, count: 100, opts: undefined, expected: 75 },
    { name: "default body/shape budget=2200 single", budget: 2_200, count: 1, opts: undefined, expected: 7_500 },
    { name: "default body/shape budget=2200 2-way", budget: 2_200, count: 2, opts: undefined, expected: 3_750 },
    { name: "default refs/pack budget=2000 single", budget: 2_000, count: 1, opts: undefined, expected: 7_500 },
    { name: "small budget=100 single", budget: 100, count: 1, opts: undefined, expected: 400 },
    { name: "small budget=100 2-way", budget: 100, count: 2, opts: undefined, expected: 200 },
    { name: "small budget=100 10-way divides without 128 B floor", budget: 100, count: 10, opts: undefined, expected: 40 },
    { name: "tiny budget=10 single floors at 128", budget: 10, count: 1, opts: undefined, expected: 128 },
    // Mixed-batch minority-share capping (`okCount > 0`)
    { name: "mixed refs (ok=1, ambig=1, budget=2000, cap=8000)", budget: 2_000, count: 1, opts: { okCount: 1, totalItems: 2, overheadBytes: 90, maxTotalBytes: 8_000 }, expected: 1_800 },
    { name: "mixed body (ok=1, ambig=1, budget=2200, cap=8800)", budget: 2_200, count: 1, opts: { okCount: 1, totalItems: 2, overheadBytes: 90, maxTotalBytes: 8_800 }, expected: 1_800 },
    { name: "mixed shape/callers (ok=1, ambig=1, unbudgeted, cap=9500)", budget: undefined, count: 1, opts: { okCount: 1, totalItems: 2, overheadBytes: 90, maxTotalBytes: 9_500 }, expected: 1_800 },
    { name: "mixed tight budget (ok=1, ambig=1, budget=200, cap=800 -> 25%)", budget: 200, count: 1, opts: { okCount: 1, totalItems: 2, overheadBytes: 90, maxTotalBytes: 800 }, expected: 200 },
    { name: "mixed 3-way ambiguous (ok=1, ambig=3, cap=9500)", budget: undefined, count: 3, opts: { okCount: 1, totalItems: 4, overheadBytes: 320, maxTotalBytes: 9_500 }, expected: 600 },
    { name: "mixed zero-headroom (overhead >= cap -> 0)", budget: 2_000, count: 2, opts: { okCount: 1, totalItems: 80, overheadBytes: 8_500, maxTotalBytes: 8_000 }, expected: 0 },
    // Multi-target all-failed overhead accounting (`okCount === 0`)
    { name: "all-failed 30-way callers subtracts overhead from 9500", budget: undefined, count: 30, opts: { okCount: 0, totalItems: 30, overheadBytes: 3_600, maxTotalBytes: 9_500 }, expected: 196 },
    { name: "all-failed 80-way callers zero headroom returns 0 (no floor)", budget: undefined, count: 80, opts: { okCount: 0, totalItems: 80, overheadBytes: 9_600, maxTotalBytes: 9_500 }, expected: 0 },
    { name: "all-failed tight budget=100 4-way with overhead=300 -> 25", budget: 100, count: 4, opts: { okCount: 0, totalItems: 4, overheadBytes: 300, maxTotalBytes: 400 }, expected: 25 },
  ];
  for (const row of rows) {
    assert.strictEqual(
      mod.ambiguousSummaryMaxBytes(row.budget, row.count, row.opts),
      row.expected,
      `${row.name}: mismatch`,
    );
  }
});

test("formatCandidateSummary enforces strict <= maxBytes invariant for zero, negative, NaN, and tiny positive caps", () => {
  const candidates = Array.from({ length: 10 }, (_, i) => ({
    file: `src/domain_${String(i).padStart(2, "0")}/handler.ts`,
    line: 10 + i,
    label: `sym_${i}`,
  }));
  const full = mod.formatCandidateSummary(candidates);
  assert.ok(Buffer.byteLength(full, "utf8") > 300);
  assert.strictEqual(mod.formatCandidateSummary(candidates, undefined), full);

  // Zero, negative, and NaN caps MUST suppress summary instead of returning full list.
  for (const badCap of [0, -1, -500, Number.NaN]) {
    assert.strictEqual(
      mod.formatCandidateSummary(candidates, badCap),
      "",
      `maxBytes=${String(badCap)} must return empty string`,
    );
  }

  // Tiny positive caps never produce broken partial strings or overflow maxBytes.
  assert.strictEqual(mod.formatCandidateSummary(candidates, 5), "");
  assert.strictEqual(mod.formatCandidateSummary(candidates, 10), "+10 more");
  assert.strictEqual(mod.formatCandidateSummary(candidates, 20), "... (+10 more)");

  for (const cap of [0, 1, 5, 10, 15, 30, 64, 128, 256, 1_800]) {
    const out = mod.formatCandidateSummary(candidates, cap);
    assert.ok(
      Buffer.byteLength(out, "utf8") <= cap,
      `cap=${cap}: rendered ${Buffer.byteLength(out, "utf8")} B > ${cap} B (${JSON.stringify(out)})`,
    );
  }
});

test("multi-ambiguous-item batches stay <= 9,500 B while --budget 0 stays unlimited and small --budget tightens single shape", async () => {
  await withIsolatedWorkspace("multi-ambig-batch", async (sb) => {
    linkTs(sb.ws);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
    };
    const count = 120;
    for (let i = 1; i <= count; i++) {
      const id = String(i).padStart(3, "0");
      files[`src/domains/service_unit_${id}/handlers.ts`] = [
        `export interface DupConfigA { readonly fieldA_${id}: number; }`,
        `export interface DupConfigB { readonly fieldB_${id}: number; }`,
        `export function dupAlpha(v: number): number { return v + ${i}; }`,
        `export function dupBeta(v: number): number { return v - ${i}; }`,
        "",
      ].join("\n");
    }
    writeFiles(sb.ws, files);

    // Multi-ambiguous-item batches across body, callers, refs, and shape
    const batchCases = [
      { label: "batch body (2x120)", args: ["body", "dupAlpha", "dupBeta", "--lang", "ts"] },
      { label: "batch callers (2x120)", args: ["callers", "dupAlpha", "dupBeta", "--lang", "ts"] },
      { label: "batch refs (2x120)", args: ["refs", "dupAlpha", "dupBeta", "--lang", "ts"] },
      { label: "batch shape (2x120)", args: ["shape", "DupConfigA", "DupConfigB", "--lang", "ts"] },
    ];
    for (const c of batchCases) {
      const textRes = await runC80(c.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      await sb.snapshotDaemon();
      assert.strictEqual(textRes.status, 2, `${c.label}: expected exit 2`);
      const bytes = Buffer.byteLength(textRes.stdout + textRes.stderr, "utf8");
      assert.ok(bytes <= SHELL_SAFE_BYTES, `${c.label}: ${bytes} B > ${SHELL_SAFE_BYTES} B`);

      const jsonRes = await runC80([...c.args, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assert.strictEqual(jsonRes.status, 2, `${c.label} --json: expected exit 2`);
      const results = jsonRes.json?.result?.results || [];
      assert.strictEqual(results.length, 2, `${c.label} --json: expected 2 batch items`);
      for (const item of results) {
        assert.strictEqual(item.error?.code, "ambiguous-symbol");
        assert.ok(
          Array.isArray(item.error?.details?.candidates) && item.error.details.candidates.length >= count,
          `${c.label} --json: expected >= ${count} candidates per item, got ${item.error?.details?.candidates?.length}`,
        );
      }
    }

    // `--budget 0` disables text summary capping on budgeted verbs
    const unlimitedBody = await runC80(["body", "dupAlpha", "--lang", "ts", "--budget", "0"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(unlimitedBody.status, 2);
    assert.doesNotMatch(unlimitedBody.stdout, /\.\.\. \(\+\d+ more\)/, "body --budget 0 must not omit candidates");
    assert.ok(Buffer.byteLength(unlimitedBody.stdout, "utf8") > SHELL_SAFE_BYTES);

    const unlimitedShape = await runC80(["shape", "DupConfigA", "--lang", "ts", "--budget", "0"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(unlimitedShape.status, 2);
    assert.doesNotMatch(unlimitedShape.stdout, /\.\.\. \(\+\d+ more\)/, "shape --budget 0 must not omit candidates");

    // Small explicit `--budget 100` bounds single `shape` summary to <= 400 B (+ prefix)
    const smallShape = await runC80(["shape", "DupConfigA", "--lang", "ts", "--budget", "100"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(smallShape.status, 2);
    const smallBytes = Buffer.byteLength(smallShape.stdout + smallShape.stderr, "utf8");
    assert.ok(smallBytes <= 600, `shape --budget 100 expected <= 600 B, got ${smallBytes} B`);
  });
});

// ---------------------------------------------------------------------------
// 4. `trimUsageWindowToTokens` forward-first & backward-fill boundary tests
// ---------------------------------------------------------------------------

test("trimUsageWindowToTokens boundary cases: forward-first, partial backward fill, anchor-only, overflow, clamping", () => {
  const win = {
    file: "/ws/src/a.ts",
    startLine: 10,
    endLine: 15,
    text: [
      "  // leading line zero " + "x".repeat(40),
      "  // leading line one",
      "  callSite(",
      "    argOne,",
      "    argTwo,",
      "  );",
    ].join("\n"),
  };

  // maxTokens <= 0 -> undefined
  assert.strictEqual(mod.trimUsageWindowToTokens(win, 0, "/ws", 2), undefined);
  assert.strictEqual(mod.trimUsageWindowToTokens(win, -5, "/ws", 2), undefined);

  // Too tight even for anchor line alone -> undefined
  assert.strictEqual(mod.trimUsageWindowToTokens(win, 1, "/ws", 2), undefined);

  // Tight budget that fits anchor + all forward lines + leading line 1, but NOT leading line 0
  const forwardPlusOne = mod.trimUsageWindowToTokens(win, 32, "/ws", 2);
  assert.ok(forwardPlusOne !== undefined);
  assert.ok(forwardPlusOne.cost <= 32);
  assert.strictEqual(forwardPlusOne.window.startLine, 11, "should keep closest leading line 11 after all forward lines");
  assert.strictEqual(forwardPlusOne.window.endLine, 15, "should retain all forward lines through line 15");
  assert.ok(forwardPlusOne.window.text.includes("leading line one"));
  assert.ok(!forwardPlusOne.window.text.includes("leading line zero"));

  // Tight budget that fits anchor + argOne only (stops forward expansion before argTwo, keeps zero leading lines)
  const partialForward = mod.trimUsageWindowToTokens(win, 15, "/ws", 2);
  assert.ok(partialForward !== undefined);
  assert.ok(partialForward.cost <= 15);
  assert.strictEqual(partialForward.window.startLine, 12, "must not include leading lines before forward lines fit");
  assert.ok(partialForward.window.text.includes("callSite("));

  // Clamping out-of-range and non-finite inputs
  const clampedLow = mod.trimUsageWindowToTokens(win, 500, "/ws", -10);
  assert.strictEqual(clampedLow.window.startLine, 10);
  assert.strictEqual(clampedLow.window.endLine, 15);
  const clampedHigh = mod.trimUsageWindowToTokens(win, 500, "/ws", 999);
  assert.strictEqual(clampedHigh.window.startLine, 10);
  assert.strictEqual(clampedHigh.window.endLine, 15);
  assert.strictEqual(mod.trimUsageWindowToTokens(win, Number.NaN, "/ws", 2), undefined);
  assert.strictEqual(mod.trimUsageWindowToTokens(win, Number.NEGATIVE_INFINITY, "/ws", 2), undefined);
  for (const badAnchor of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const res = mod.trimUsageWindowToTokens(win, 500, "/ws", badAnchor);
    assert.ok(res !== undefined, `anchorIdx=${String(badAnchor)} must clamp to 0 and succeed`);
    assert.strictEqual(res.window.startLine, 10);
    assert.strictEqual(res.window.endLine, 15);
  }
});

// ---------------------------------------------------------------------------
// 5. `runner-v06.mjs` operator-aware transcript parsing & daemonStats reconciliation
// ---------------------------------------------------------------------------

test("runner-v06.mjs splitShellSegments, operator-aware auditTranscript (no daemonStats), and daemonStats reconciliation", async (t) => {
  const runnerPath = path.join(REPO_ROOT, "session-v91", "bench", "runner-v06.mjs");
  if (!fs.existsSync(runnerPath)) {
    t.skip("gitignored session-v91/bench/runner-v06.mjs is not present in this checkout");
    return;
  }
  const runnerMod = await import(pathToFileURL(runnerPath).href);

  // Operator-aware splitting preserves quotes and prevOp/nextOp
  const segs = runnerMod.splitShellSegments(
    'c80 outline "a&&b||c.rs" && c80 refs foo || rg "x;y"; c80 find bar',
  );
  assert.deepStrictEqual(segs, [
    { text: 'c80 outline "a&&b||c.rs"', prevOp: null, nextOp: "&&" },
    { text: "c80 refs foo", prevOp: "&&", nextOp: "||" },
    { text: 'rg "x;y"', prevOp: "||", nextOp: ";" },
    { text: "c80 find bar", prevOp: ";", nextOp: null },
  ]);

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

  // Synthetic transcript WITHOUT daemonStats covering && short-circuit, || masked error, `;` reset, and verify exit 1
  const jsonl = [
    mkToolEvent(
      "c80 shape bad.rs::Foo && c80 refs bad.rs::Foo::x",
      "Command exited with code 2.\n\nCommand output:\nnot-found: no rust type named bad.rs::Foo\n",
    ),
    mkToolEvent(
      "c80 refs mod.rs::Missing 2>/dev/null || rg -n Missing src/",
      "Command exited with code 0.\n\nCommand output:\nnot-found: no symbol named 'Missing'\nsrc/a.rs:1:Missing\n",
    ),
    mkToolEvent(
      "c80 shape bad.rs::Foo && c80 refs skipped; c80 find Bar",
      "Command exited with code 0.\n\nCommand output:\nnot-found: no rust type named bad.rs::Foo\nfind \"Bar\" (rust, 1 match)\n",
    ),
    mkToolEvent(
      "c80 find Good && c80 shape MissingType",
      'Command exited with code 2.\n\nCommand output:\nfind "Good" (rust, 1 match)\nnot-found: no rust type named MissingType\n',
    ),
    mkToolEvent(
      "c80 verify src/lib.rs",
      "Command exited with code 1.\n\nCommand output:\nerrors: src/lib.rs\n",
    ),
  ].join("\n");

  const withoutDaemon = runnerMod.auditTranscript(jsonl, "v06", null);
  assert.strictEqual(withoutDaemon.c80Calls, 7, "short-circuited refs after failed && must not be counted, while ok && bad counts both");
  assert.strictEqual(withoutDaemon.c80Errors, 4, "must count && refusals + || masked refusal + trailing && failure, and not verify exit 1");
  assert.strictEqual(withoutDaemon.grepCalls, 1);
  assert.deepStrictEqual(withoutDaemon.c80ByVerb, { shape: 3, refs: 1, find: 2, verify: 1 });

  // Authoritative daemonStats reconciliation overrides transcript counts for v05/v06, never for Control arm A
  const fakeDaemonStats = {
    totalCalls: 4,
    errorCalls: 1,
    byCommand: {
      find: { calls: 2 },
      refs: { calls: 2 },
      shape: { calls: 0 },
    },
  };
  const withDaemon = runnerMod.auditTranscript(jsonl, "v06", fakeDaemonStats);
  assert.strictEqual(withDaemon.c80Calls, 4);
  assert.strictEqual(withDaemon.c80Errors, 1);
  assert.strictEqual(withDaemon.adopted, true);
  assert.deepStrictEqual(withDaemon.c80ByVerb, { find: 2, refs: 2 });

  const controlArm = runnerMod.reconcileWithDaemonStats(
    { c80Calls: 0, c80Errors: 0, c80ByVerb: {}, adopted: false },
    "A",
    fakeDaemonStats,
  );
  assert.strictEqual(controlArm.c80Calls, 0);
  assert.strictEqual(controlArm.adopted, false);
});

// ---------------------------------------------------------------------------
// 6. C# roslynDiscovery fixture exclusion & depth-0 explicit root preservation
// ---------------------------------------------------------------------------

test("roslynDiscovery skips nested fixtures/__fixtures__/testdata dirs while preserving depth-0 explicit fixture roots", () => {
  // Case A: Restored root C# project with unrestored nested fixture .csproj files
  const csWs = mkTempDir("c80-p3-impl-cs-fix-");
  writeFiles(csWs, {
    ".git/HEAD": "ref: refs/heads/main\n",
    "App.csproj": [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>",
      '  <ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup>',
      "</Project>",
      "",
    ].join("\n"),
    "obj/project.assets.json": "{}\n",
    "test/fixtures/broken/A.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="MissingA" Version="1.0.0" /></ItemGroup></Project>\n',
    "__fixtures__/broken/B.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="MissingB" Version="1.0.0" /></ItemGroup></Project>\n',
    "testdata/broken/C.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="MissingC" Version="1.0.0" /></ItemGroup></Project>\n',
    "tests/Fixtures/broken/D.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="MissingD" Version="1.0.0" /></ItemGroup></Project>\n',
  });

  const appCsproj = path.join(csWs, "App.csproj");
  assert.deepStrictEqual(mod.findCsprojFiles(csWs), [appCsproj]);
  const manifests = mod.collectCSharpManifests(csWs);
  assert.ok(manifests.includes(appCsproj));
  assert.strictEqual(
    manifests.some((m) => /(?:fixtures|__fixtures__|testdata)/i.test(path.relative(csWs, m))),
    false,
    `collectCSharpManifests leaked fixture manifest: ${JSON.stringify(manifests)}`,
  );
  assert.strictEqual(mod.csharpRestoreHealthFor(csWs).restored, true);
  assert.deepStrictEqual(mod.csharpWarningsFor("csharp", csWs), []);

  // Case B: Pure non-C# root with nested fixture .csproj dirs -> undefined at root, detected when rooted inside fixture
  const tsWs = mkTempDir("c80-p3-impl-ts-csfix-");
  writeFiles(tsWs, {
    ".git/HEAD": "ref: refs/heads/main\n",
    "package.json": JSON.stringify({ name: "ts-host", version: "1.0.0" }) + "\n",
    "fixtures/Direct.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
    "__fixtures__/sub/Sub.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
    "testdata/sub/Data.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
  });

  assert.deepStrictEqual(mod.findCsprojFiles(tsWs), []);
  assert.strictEqual(mod.discoverCSharpWorkspace(tsWs), undefined);
  assert.strictEqual(mod.projectRootForLanguage(tsWs, "csharp"), undefined);

  for (const rel of ["fixtures", "__fixtures__/sub", "testdata/sub"]) {
    const abs = path.join(tsWs, rel);
    assert.strictEqual(
      mod.findCsprojFiles(abs).length,
      1,
      `explicit fixture root ${rel} must still detect its depth-0 .csproj`,
    );
    assert.strictEqual(mod.projectRootForLanguage(abs, "csharp"), abs);
  }
});

// ---------------------------------------------------------------------------
// 7. `runner-v06.mjs` POSIX left-to-right `chainStatus` transitions
// ---------------------------------------------------------------------------

test("runner-v06.mjs chainStatus preserves state across skipped segments and resets on ;, |, and non-c80 segments", async (t) => {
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

  const rows = [
    {
      name: "ok || skipRg || skipC80 && runAfterOk preserves ok across skipped ||",
      cmd: "c80 find Good || rg -n Good src/ || c80 find Skip && c80 body After",
      out: 'Command exited with code 0.\n\nCommand output:\nfind "Good" (rust, 1 match)\nAfter (fn, rust) in src/lib.rs:1-3\n',
      expected: { c80Calls: 2, c80Errors: 0, grepCalls: 0, c80ByVerb: { find: 1, body: 1 } },
    },
    {
      name: "bad && skipC80 && skipRg || ok && afterOk preserves err across skipped && then recovers on ||",
      cmd: "c80 shape Bad && c80 refs Skip && rg -n Bad src/ || c80 find Ok && c80 body After",
      out: 'Command exited with code 0.\n\nCommand output:\nnot-found: no rust type named Bad\nfind "Ok" (rust, 1 match)\nAfter (fn, rust) in src/lib.rs:1-3\n',
      expected: { c80Calls: 3, c80Errors: 1, grepCalls: 0, c80ByVerb: { shape: 1, find: 1, body: 1 } },
    },
    {
      name: "executed non-c80 segment resets chainStatus to unknown so subsequent || rg is not skipped",
      cmd: "c80 find Good && false || rg -n Good src/",
      out: 'Command exited with code 0.\n\nCommand output:\nfind "Good" (rust, 1 match)\nsrc/lib.rs:1:Good\n',
      expected: { c80Calls: 1, c80Errors: 0, grepCalls: 1, c80ByVerb: { find: 1 } },
    },
    {
      name: "pipe resets chainStatus to unknown so piped grep counts normally",
      cmd: "c80 find Good | grep Good",
      out: 'Command exited with code 0.\n\nCommand output:\n  src/lib.rs:1  fn  pub fn Good()\n',
      expected: { c80Calls: 1, c80Errors: 0, grepCalls: 1, c80ByVerb: { find: 1 } },
    },
  ];

  for (const row of rows) {
    const res = runnerMod.auditTranscript(mkToolEvent(row.cmd, row.out), "v06", null);
    assert.strictEqual(res.c80Calls, row.expected.c80Calls, `${row.name}: c80Calls`);
    assert.strictEqual(res.c80Errors, row.expected.c80Errors, `${row.name}: c80Errors`);
    assert.strictEqual(res.grepCalls, row.expected.grepCalls, `${row.name}: grepCalls`);
    assert.deepStrictEqual(res.c80ByVerb, row.expected.c80ByVerb, `${row.name}: c80ByVerb`);
  }
});
