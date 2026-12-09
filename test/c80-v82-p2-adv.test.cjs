"use strict";

// Adversarial Review reproduction suite for session-v82 Phase 2:
//   Headless Call Hierarchy, `reachResolver`, `surfaceRelevance`, and `c80 callers`.
//
// Every test asserts the REQUIRED contract behavior and MUST FAIL against the
// current Phase 2 Loop 1 implementation to prove each finding empirically.
//
// Isolation: every CLI/daemon test creates a fresh 0700 C80_RUNTIME_DIR with
// socket path < 100 bytes, tracks daemon PIDs, runs `c80 stop --root ...` plus
// fallback SIGKILL in try/finally and test.after, and removes all temp dirs so
// ZERO orphan processes or temp directories remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p2-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawn, spawnSync } = require("node:child_process");
const { Worker } = require("node:worker_threads");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TS_WORKER_BIN = path.join(REPO_ROOT, "dist", "tsWorker.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const PYRIGHT_PKG_DIR = path.join(REPO_ROOT, "node_modules", "pyright");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH ? `${NODE_BIN}${path.delimiter}${process.env.PATH}` : NODE_BIN;

// ---------------------------------------------------------------------------
// Harness & cleanup bookkeeping (zero orphans, zero leaked temp dirs).
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();
const tempDirs = [];
const bundleCleanups = [];

function hasBinary(name) {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
}

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (res.status !== 0) {
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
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
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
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
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      let json = null;
      if (args.includes("--json")) {
        try {
          json = JSON.parse(stdout.trim());
        } catch {
          json = null;
        }
      }
      resolve({ status, signal, stdout, stderr, json });
    });
  });
}

function recordDaemonPidSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const env = JSON.parse((res.stdout || "").trim());
      if (env && env.result && Number.isInteger(env.result.pid)) {
        trackedPids.add(env.result.pid);
      }
    }
  } catch {
    // best-effort pid tracking
  }
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);
  recordDaemonPidSync(sb.ws, sb.runtimeDir);
  if (fs.existsSync(sb.ws)) {
    try {
      await runC80(["stop", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 15000,
      });
    } catch {
      spawnSync(process.execPath, [C80_BIN, "stop", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: sb.runtimeDir },
        timeout: 15000,
      });
    }
  }
  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withSandbox(tag, fn) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2adv-${tag}-rt-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2adv-${tag}-ws-`)));
  initGitRepo(ws);
  const sb = { ws, runtimeDir };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

async function runTsWorkerQuery(projectRoot, fn) {
  const worker = new Worker(TS_WORKER_BIN);
  let nextId = 1;
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const onMsg = (m) => {
        if (m.id === id) {
          worker.off("message", onMsg);
          if (m.ok) resolve(m.result);
          else reject(new Error(m.error?.message || "tsWorker error"));
        }
      };
      worker.on("message", onMsg);
      worker.postMessage({ id, method, params });
    });
  try {
    const startRes = await ask("start", { projectRoot });
    const result = await fn(ask, startRes);
    await ask("dispose", {});
    return result;
  } finally {
    await worker.terminate();
  }
}

// White-box bundle for pure/seam unit repros.
const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v82-p2-adv",
  [
    `export { orderSurfaceByRelevance } from "../src/core/surfaceRelevance";`,
    `export { TsLsExtractor } from "../src/core/tsLsExtractor";`,
    `export { resolveCallableTarget } from "../src/cli/addressing";`,
    `export { callersWithExtractor } from "../src/cli/callersCore";`,
    `export { ProjectPool } from "../src/cli/projectPool";`,
  ].join("\n"),
);
bundleCleanups.push(cleanupBundle);

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await cleanupSandbox(sb);
  }
  for (const fn of bundleCleanups.splice(0)) {
    try {
      fn();
    } catch {
      // best effort
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
  await sleep(50);
});

// ---------------------------------------------------------------------------
// F1 (HIGH): TypeScript solution-style tsconfig.json (`references`) drops
// cross-project callers, crashes sibling tsconfig references, and swallows
// failed referenced projects into false `provenZero: true`.
// ---------------------------------------------------------------------------

test("F1a [TS solution CLI]: c80 callers must find cross-project callers in referenced package (never lie provenZero: true)", async () => {
  await withSandbox("f1a", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./pkg-b" }, { path: "./pkg-a" }] }),
      "pkg-b/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true, outDir: "dist", rootDir: "src", strict: true },
        include: ["src"],
      }),
      "pkg-a/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true, outDir: "dist", rootDir: "src", strict: true },
        references: [{ path: "../pkg-b" }],
        include: ["src"],
      }),
      "pkg-b/src/lib.ts": "export function compute(x: number): number {\n  return x * 2;\n}\n",
      "pkg-a/src/app.ts": 'import { compute } from "../../pkg-b/src/lib";\nexport function run(): number {\n  return compute(21);\n}\n',
    });

    const res = await runC80(["callers", "pkg-b/src/lib.ts::compute", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(
      res.json.result.provenZero,
      false,
      `F1a: pkg-a/src/app.ts calls compute(21), yet c80 callers lied provenZero: true: ${JSON.stringify(res.json.result)}`,
    );
    assert.ok(
      res.json.result.callers.some((c) => c.name === "run" && c.file.endsWith(path.join("pkg-a", "src", "app.ts"))),
      `F1a: missing cross-project caller pkg-a/src/app.ts::run: ${JSON.stringify(res.json.result)}`,
    );
  });
});

test("F1b [TS solution composite .d.ts]: TsWorker must find cross-project callers via dist/*.d.ts + .d.ts.map (never lie provenZero: true)", async () => {
  const ws = mkTempDir("c80p2adv-f1b-");
  linkTypeScript(ws);
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./pkg-b" }, { path: "./pkg-a" }] }),
    "pkg-b/package.json": JSON.stringify({ name: "pkg-b", main: "./dist/lib.js", types: "./dist/lib.d.ts" }),
    "pkg-b/tsconfig.json": JSON.stringify({
      compilerOptions: { composite: true, declaration: true, declarationMap: true, outDir: "dist", rootDir: "src", strict: true },
      include: ["src"],
    }),
    "pkg-b/src/lib.ts": "export function compute(x: number): number {\n  return x * 2;\n}\n",
    "pkg-b/dist/lib.d.ts": "export declare function compute(x: number): number;\n//# sourceMappingURL=lib.d.ts.map\n",
    "pkg-b/dist/lib.d.ts.map": JSON.stringify({
      version: 3,
      file: "lib.d.ts",
      sourceRoot: "",
      sources: ["../src/lib.ts"],
      names: [],
      mappings: "AAAA,wBAAgB,OAAO,CAAC,CAAC,EAAE,MAAM,GAAG,MAAM,CAE1C",
    }),
    "pkg-a/tsconfig.json": JSON.stringify({
      compilerOptions: {
        composite: true,
        outDir: "dist",
        rootDir: "src",
        strict: true,
        baseUrl: ".",
        paths: { "pkg-b": ["../pkg-b/dist/lib.d.ts"] },
      },
      references: [{ path: "../pkg-b" }],
      include: ["src"],
    }),
    "pkg-a/src/app.ts": 'import { compute } from "pkg-b";\nexport function run(): number {\n  return compute(21);\n}\n',
  });

  const out = await runTsWorkerQuery(ws, (ask) =>
    ask("callers", {
      file: path.join(ws, "pkg-b", "src", "lib.ts"),
      languageId: "typescript",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "compute" },
      usages: false,
      reach: false,
      maxCallers: 200,
    }),
  );

  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.provenZero,
    false,
    `F1b: pkg-a calls pkg-b via composite dist/lib.d.ts + declarationMap, yet TsWorker lied provenZero: true: ${JSON.stringify(out.result)}`,
  );
  assert.ok(
    out.result.callers.some((c) => c.name === "run"),
    `F1b: missing cross-project caller run via composite .d.ts: ${JSON.stringify(out.result)}`,
  );
});

test("F1c [TS solution sibling tsconfigs]: root tsconfig.json referencing ./tsconfig.app.json + ./tsconfig.test.json must not fail to start", async () => {
  await withSandbox("f1c", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.test.json" }],
      }),
      "tsconfig.app.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
      "tsconfig.test.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["tests"] }),
      "src/lib.ts": "export function compute(x: number): number { return x * 2; }\n",
      "tests/lib.test.ts": 'import { compute } from "../src/lib";\nexport function testIt() { return compute(1); }\n',
    });

    const res = await runC80(["callers", "src/lib.ts::compute", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(
      res.status,
      0,
      `F1c: solution tsconfig referencing sibling tsconfig.app.json/tsconfig.test.json crashed: ${res.stdout}`,
    );
    assert.ok(
      res.json.result.callers.some((c) => c.name === "testIt"),
      `F1c: expected caller testIt from tsconfig.test.json: ${JSON.stringify(res.json.result)}`,
    );
  });
});

test("F1d [TS solution broken ref]: failed referenced project during TsWorker start must force provenZero: false with unverifiedReason", async () => {
  const ws = mkTempDir("c80p2adv-f1d-");
  linkTypeScript(ws);
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./pkg-b" }, { path: "./pkg-a" }] }),
    "pkg-b/tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }),
    "pkg-b/src/lib.ts": "export function compute(x: number): number { return x * 2; }\n",
    "pkg-a/tsconfig.json": JSON.stringify({ compilerOptions: { target: "BOGUS_TARGET" }, include: ["src"] }),
    "pkg-a/src/app.ts": 'import { compute } from "../../pkg-b/src/lib";\nexport function run() { return compute(21); }\n',
  });

  const out = await runTsWorkerQuery(ws, (ask) =>
    ask("callers", {
      file: path.join(ws, "pkg-b", "src", "lib.ts"),
      languageId: "typescript",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "compute" },
      usages: false,
      reach: false,
      maxCallers: 200,
    }),
  );

  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.provenZero,
    false,
    `F1d: pkg-a failed to start during solution expansion, yet TsWorker claimed provenZero: true: ${JSON.stringify(out.result)}`,
  );
  assert.ok(
    typeof out.result.unverifiedReason === "string" && out.result.unverifiedReason.length > 0,
    `F1d: expected non-empty unverifiedReason naming partial failure: ${JSON.stringify(out.result)}`,
  );
});

// ---------------------------------------------------------------------------
// F2 (HIGH): Stale gopls & pyright workspace indexes on untracked/new caller
// files return phantom callers and lie `provenZero: true` after real callers
// are added on disk.
// ---------------------------------------------------------------------------

test("F2a [Go diskSync 0->1]: editing untracked caller.go to call Target must not remain stale provenZero: true", async (t) => {
  if (!hasBinary("gopls")) {
    t.skip("gopls not on PATH");
    return;
  }
  await withSandbox("f2a", async ({ ws, runtimeDir }) => {
    writeFiles(ws, {
      "go.mod": "module example.com/f2a\n\ngo 1.21\n",
      "lib.go": "package f2a\n\nfunc Target(x int) int {\n\treturn x + 1\n}\n",
      "caller.go": "package f2a\n\nfunc First() int {\n\treturn 0\n}\n",
    });

    const before = await runC80(["callers", "lib.go::Target", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(before.status, 0);
    assert.strictEqual(before.json.result.provenZero, true);

    // Edit untracked caller.go on disk to call Target(1).
    fs.writeFileSync(path.join(ws, "caller.go"), "package f2a\n\nfunc First() int {\n\treturn Target(1)\n}\n");

    const after = await runC80(["callers", "lib.go::Target", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(after.status, 0);
    assert.strictEqual(
      after.json.result.provenZero,
      false,
      `F2a: caller.go now calls Target(1), yet gopls remained stale and lied provenZero: true: ${JSON.stringify(after.json.result)}`,
    );
    assert.ok(
      after.json.result.callers.some((c) => c.name === "First"),
      `F2a: missing newly added caller First after disk edit: ${JSON.stringify(after.json.result)}`,
    );
  });
});

test("F2b [Go diskSync 1->0 + new file]: removing call in caller.go and adding caller2.go must drop phantom First and find Second", async (t) => {
  if (!hasBinary("gopls")) {
    t.skip("gopls not on PATH");
    return;
  }
  await withSandbox("f2b", async ({ ws, runtimeDir }) => {
    writeFiles(ws, {
      "go.mod": "module example.com/f2b\n\ngo 1.21\n",
      "lib.go": "package f2b\n\nfunc Target(x int) int {\n\treturn x + 1\n}\n",
      "caller.go": "package f2b\n\nfunc First() int {\n\treturn Target(1)\n}\n",
    });

    const before = await runC80(["callers", "lib.go::Target", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(before.status, 0);
    assert.deepStrictEqual(before.json.result.callers.map((c) => c.name), ["First"]);

    // Remove call from caller.go AND create brand-new caller2.go calling Target(9).
    fs.writeFileSync(path.join(ws, "caller.go"), "package f2b\n\nfunc First() int {\n\treturn 42\n}\n");
    fs.writeFileSync(path.join(ws, "caller2.go"), "package f2b\n\nfunc Second() int {\n\treturn Target(9)\n}\n");

    const after = await runC80(["callers", "lib.go::Target", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(after.status, 0);
    const names = after.json.result.callers.map((c) => c.name);
    assert.deepStrictEqual(
      names,
      ["Second"],
      `F2b: gopls returned stale phantom caller First and missed new file Second: ${JSON.stringify(after.json.result)}`,
    );
  });
});

test("F2c [Python diskSync new file]: creating caller2.py calling target must not remain stale provenZero: true", async (t) => {
  if (!fs.existsSync(path.join(PYRIGHT_PKG_DIR, "langserver.index.js"))) {
    t.skip("pyright package not installed");
    return;
  }
  await withSandbox("f2c", async ({ ws, runtimeDir }) => {
    writeFiles(ws, {
      "pyproject.toml": '[project]\nname = "f2c"\nversion = "0.1.0"\n',
      "lib.py": "def target(x: int) -> int:\n    return x + 1\n",
    });

    const before = await runC80(["callers", "lib.py::target", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(before.status, 0);
    assert.strictEqual(before.json.result.provenZero, true);

    // Create a brand-new module caller2.py calling target(9).
    fs.writeFileSync(path.join(ws, "caller2.py"), "from lib import target\n\ndef second() -> int:\n    return target(9)\n");

    const after = await runC80(["callers", "lib.py::target", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(after.status, 0);
    assert.strictEqual(
      after.json.result.provenZero,
      false,
      `F2c: newly created caller2.py calls target(9), yet pyright lied provenZero: true: ${JSON.stringify(after.json.result)}`,
    );
    assert.ok(
      after.json.result.callers.some((c) => c.name === "second"),
      `F2c: missing caller second from newly created caller2.py: ${JSON.stringify(after.json.result)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// F3 (HIGH): Epistemic `provenZero: true` lies in callersCore.ts &
// tsLsExtractor.ts on multi-item prepareCallHierarchy, non-file URIs, and
// missing-file incomingCalls.
// ---------------------------------------------------------------------------

test("F3a [callersCore multi-root]: prepareCallHierarchy returning 2 items must walk all items, not drop items[1] into provenZero: true", async () => {
  const dir = mkTempDir("c80p2adv-f3a-");
  const file = path.join(dir, "target.ts");
  fs.writeFileSync(file, "export function foo() { return 1; }\nexport function caller() { return foo(); }\n");
  const uri = pathToFileURL(file).href;

  const out = await mod.callersWithExtractor(
    {
      documentSymbols: async () => [
        {
          name: "foo",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
        },
      ],
      supportsCallHierarchy: () => true,
      prepareCallHierarchy: async () => [
        {
          name: "foo",
          kind: 12,
          uri,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
          data: "overload-0",
        },
        {
          name: "foo",
          kind: 12,
          uri,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
          data: "overload-1",
        },
      ],
      incomingCalls: async (item) => {
        if (item.data === "overload-1") {
          return [
            {
              from: {
                name: "caller",
                kind: 12,
                uri,
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 42 } },
                selectionRange: { start: { line: 1, character: 16 }, end: { line: 1, character: 22 } },
              },
              fromRanges: [{ start: { line: 1, character: 34 }, end: { line: 1, character: 37 } }],
            },
          ];
        }
        return [];
      },
    },
    {
      file,
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "foo" },
      usages: false,
      reach: false,
      maxCallers: 200,
    },
  );

  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.provenZero,
    false,
    `F3a: items[1] had a caller, yet callersWithExtractor discarded items[1] and returned provenZero: true`,
  );
  assert.strictEqual(out.result.callers.length, 1);
  assert.strictEqual(out.result.callers[0].name, "caller");
});

test("F3b [callersCore non-file URI]: incoming call with non-file URI must never collapse to provenZero: true", async () => {
  const dir = mkTempDir("c80p2adv-f3b-");
  const file = path.join(dir, "target.ts");
  fs.writeFileSync(file, "export function foo() { return 1; }\n");
  const uri = pathToFileURL(file).href;

  const out = await mod.callersWithExtractor(
    {
      documentSymbols: async () => [
        {
          name: "foo",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
        },
      ],
      supportsCallHierarchy: () => true,
      prepareCallHierarchy: async () => [
        {
          name: "foo",
          kind: 12,
          uri,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
        },
      ],
      incomingCalls: async () => [
        {
          from: {
            name: "virtualCaller",
            kind: 12,
            uri: "untitled:scratch.ts",
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 20 } },
            selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 13 } },
          },
          fromRanges: [{ start: { line: 0, character: 15 }, end: { line: 0, character: 18 } }],
        },
      ],
    },
    {
      file,
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "foo" },
      usages: false,
      reach: false,
      maxCallers: 200,
    },
  );

  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.provenZero,
    false,
    `F3b: server returned an incoming caller with non-file URI, yet callersWithExtractor claimed provenZero: true`,
  );
  assert.ok(
    out.result.callers.length > 0 || (typeof out.result.unverifiedReason === "string" && out.result.unverifiedReason.length > 0),
    `F3b: must either surface the caller or populate unverifiedReason: ${JSON.stringify(out.result)}`,
  );
});

test("F3c [TsLsExtractor.incomingCalls]: missing/unreadable item.uri must reject instead of returning [] (which mimics provenZero)", async () => {
  const dir = mkTempDir("c80p2adv-f3c-");
  writeFiles(dir, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
    "a.ts": "export function a() {}\n",
  });
  const ex = await mod.TsLsExtractor.start({ projectRoot: dir, ts: require(TYPESCRIPT_DIR) });
  try {
    await assert.rejects(
      () =>
        ex.incomingCalls({
          name: "deletedFn",
          kind: 12,
          uri: pathToFileURL(path.join(dir, "deleted.ts")).href,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
          selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } },
        }),
      /deleted\.ts|missing|locate|not found/i,
      "F3c: TsLsExtractor.incomingCalls returned [] for missing file instead of throwing (breaks callHierarchyLsp honesty contract)",
    );
  } finally {
    ex.dispose();
  }
});

// ---------------------------------------------------------------------------
// F4 (HIGH): RW-lock & concurrency discipline defects in ProjectPool.withRead
// and resolveCallableTarget.
// ---------------------------------------------------------------------------

test("F4a [ProjectPool.withRead]: reader queued behind withWrite+restart must receive the fresh handle, not the disposed stale handle", async () => {
  const dir = mkTempDir("c80p2adv-f4a-");
  const pool = new mod.ProjectPool();
  let gen = 0;
  pool.start = async (kind, projectRoot) => {
    const id = ++gen;
    return {
      id,
      languageId: kind,
      projectRoot,
      disposed: false,
      healthy() {
        return !this.disposed;
      },
      async trackedUris() {
        return [];
      },
      async ensureOpen() {},
      async applyEdit() {},
      async closeDocument() {},
      async documentSymbols() {
        return [];
      },
      async resolveType() {
        return undefined;
      },
      async callers() {
        if (this.disposed) {
          throw new Error(`called callers() on DISPOSED handle #${this.id}`);
        }
        return { status: "ok", handleId: this.id };
      },
      async dispose() {
        this.disposed = true;
      },
    };
  };

  try {
    await pool.get(dir, "typescript");
    let releaseWrite;
    const writeStarted = new Promise((resolve) => {
      void pool.withWrite(dir, "typescript", async () => {
        resolve();
        await new Promise((r) => {
          releaseWrite = r;
        });
        await pool.restart(dir, "typescript");
      });
    });
    await writeStarted;

    const readPromise = pool.withRead(dir, "typescript", async (handle) => handle.callers({}));
    await sleep(20);
    releaseWrite();

    const outcome = await readPromise;
    assert.strictEqual(outcome.status, "ok");
    assert.strictEqual(outcome.handleId, 2, "F4a: expected reader to execute on restarted handle #2");
  } finally {
    await pool.dispose();
  }
});

test("F4b [Shared read isolation]: concurrent callersWithExtractor under shared withRead must not mutate extractor overlays mid-walk via ensureOpen", async () => {
  const dir = mkTempDir("c80p2adv-f4b-");
  const targetFile = path.join(dir, "t.ts");
  fs.writeFileSync(targetFile, "export function foo() { return 1; }\n");
  const targetUri = pathToFileURL(targetFile).href;

  let overlayVersion = 1;
  let mutatedDuringWalk = false;
  let notifyIncoming1Started;
  const incoming1Started = new Promise((resolve) => {
    notifyIncoming1Started = resolve;
  });
  let resumeIncoming1;
  const waitIncoming1 = new Promise((resolve) => {
    resumeIncoming1 = resolve;
  });
  let callNum = 0;

  const sharedExtractor = {
    ensureOpen(_uri, text) {
      if (typeof text === "string" && text.includes("return 2")) {
        overlayVersion = 2;
      }
    },
    documentSymbols: async () => [
      {
        name: "foo",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
        selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
      },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [
      {
        name: "foo",
        kind: 12,
        uri: targetUri,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
        selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
        data: { version: overlayVersion },
      },
    ],
    incomingCalls: async (item) => {
      if (++callNum === 1) {
        notifyIncoming1Started();
        await waitIncoming1;
        if (item.data.version !== overlayVersion) {
          mutatedDuringWalk = true;
        }
      }
      return [];
    },
  };

  const baseParams = {
    file: targetFile,
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "foo" },
    usages: false,
    reach: false,
    maxCallers: 200,
  };

  const req1 = mod.callersWithExtractor(sharedExtractor, baseParams);
  await incoming1Started;
  // Disk changes while req1 is mid-walk under shared read lock; concurrent req2 enters read path.
  fs.writeFileSync(targetFile, "export function foo() { return 2; }\n");
  const req2 = mod.callersWithExtractor(sharedExtractor, baseParams);
  await req2;
  resumeIncoming1();
  await req1;

  assert.strictEqual(
    mutatedDuringWalk,
    false,
    "F4b: concurrent read-path callersWithExtractor called ensureOpen(uri, newDiskText) and mutated overlay mid-walk",
  );
});

// ---------------------------------------------------------------------------
// F5 (HIGH): TypeScript/JavaScript addressing & documentSymbols defects:
// plain JS without tsconfig, typed/generic arrows, non-callable parenthesized
// constants, and overloaded TS functions.
// ---------------------------------------------------------------------------

test("F5a [Plain JS]: c80 callers on plain JavaScript project (no tsconfig.json) must resolve callers instead of failing not-found", async () => {
  await withSandbox("f5a", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "a.js": "function target(x) {\n  return x + 1;\n}\nmodule.exports = { target };\n",
      "b.js": 'const { target } = require("./a");\nfunction caller() {\n  return target(5);\n}\nmodule.exports = { caller };\n',
    });

    const res = await runC80(["callers", "a.js::target", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 0, `F5a: plain JS project refused with exit ${res.status}: ${res.stdout}`);
    assert.strictEqual(res.json.ok, true);
    assert.ok(
      res.json.result.callers.some((c) => c.name === "caller"),
      `F5a: expected caller from b.js, got: ${JSON.stringify(res.json.result)}`,
    );
  });
});

test("F5b/F5c/F5d [TS arrows, non-callable const, overloads]", async (t) => {
  await withSandbox("f5bcd", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "commonjs" }, include: ["src"] }),
      "src/helpers.ts": "export function helper(x: number): number {\n  return x + 1;\n}\n",
      "src/targets.ts": [
        'import { helper } from "./helpers";',
        "export const typedArrow: (x: number) => number = (x) => helper(x);",
        "export const genericArrow = <T>(x: T): T => x;",
        "export const NOT_A_FN = (1 + 2) * 3;",
        "export function parse(x: string): string;",
        "export function parse(x: number): number;",
        "export function parse(x: string | number): string | number {",
        "  return typeof x === 'number' ? helper(x) : x;",
        "}",
      ].join("\n") + "\n",
      "src/caller.ts": [
        'import { typedArrow, genericArrow, parse } from "./targets";',
        "export function main(): number {",
        "  parse(1);",
        "  return typedArrow(3) + genericArrow(4);",
        "}",
      ].join("\n") + "\n",
    });

    await t.test("F5b-typed: typed arrow function resolves and finds caller main", async () => {
      const res = await runC80(["callers", "src/targets.ts::typedArrow", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(res.status, 0, `F5b-typed: typedArrow must resolve cleanly, got exit ${res.status}: ${res.stdout}`);
      assert.ok(
        res.json.result.callers.some((c) => c.name === "main"),
        `F5b-typed: typedArrow must report caller main: ${JSON.stringify(res.json.result)}`,
      );
    });

    await t.test("F5b-generic: generic arrow function resolves and finds caller main", async () => {
      const res = await runC80(["callers", "src/targets.ts::genericArrow", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(res.status, 0, `F5b-generic: genericArrow must resolve cleanly, got exit ${res.status}: ${res.stdout}`);
      assert.ok(
        res.json.result.callers.some((c) => c.name === "main"),
        `F5b-generic: genericArrow must report caller main: ${JSON.stringify(res.json.result)}`,
      );
    });

    await t.test("F5c: non-callable parenthesized arithmetic constant refuses with exit 2 not-found", async () => {
      const nonCallable = await runC80(["callers", "src/targets.ts::NOT_A_FN", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(
        nonCallable.status,
        2,
        `F5c: non-callable constant NOT_A_FN must refuse exit 2, got exit ${nonCallable.status}: ${nonCallable.stdout}`,
      );
      assert.strictEqual(nonCallable.json.error.code, "not-found");
    });

    await t.test("F5d-line: overloaded function implementation line (:7) resolves cleanly", async () => {
      const ovLine = await runC80(["callers", "src/targets.ts:7", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(
        ovLine.status,
        0,
        `F5d-line: overloaded function impl line src/targets.ts:7 refused with exit ${ovLine.status}: ${ovLine.stdout}`,
      );
    });

    await t.test("F5d-reach: overloaded function --reach covers implementation body callees", async () => {
      const ovReach = await runC80(["callers", "src/targets.ts::parse", "--reach", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(ovReach.status, 0);
      assert.ok(
        ovReach.json.result.reach.some((r) => r.name === "helper"),
        `F5d-reach: overloaded parse --reach missed callee helper from impl body: ${JSON.stringify(ovReach.json.result.reach)}`,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// F6 (MEDIUM): `narrowCallableCursor` uses `indexOf(m[1], m.index)` and lands
// inside keywords (`fn`, `func`, `def`, `function`) or Go receiver names.
// ---------------------------------------------------------------------------

test("F6 [narrowCallableCursor]: short/substring callable names must land on the declaration identifier, never inside keywords or Go receiver", async (t) => {
  const dir = mkTempDir("c80p2adv-f6-");
  const rows = [
    {
      row: "Rust `pub fn n()` (must not land on `n` inside `fn` at col 5)",
      file: "short.rs",
      lang: "rust",
      text: "pub fn n() -> i32 { 1 }\n",
      symbol: { name: "n", kind: 12, location: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 23 } } } },
      spec: "n",
      wantCol: 7,
    },
    {
      row: "Go `func (s *Store) s()` (must not land on receiver `s` at col 6)",
      file: "recv.go",
      lang: "go",
      text: "package p\nfunc (s *Store) s() {}\n",
      symbol: { name: "(*Store).s", kind: 6, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 22 } } },
      spec: "Store.s",
      wantCol: 16,
    },
    {
      row: "Go `func c()` (must not land on `c` inside `func` at col 3)",
      file: "fn.go",
      lang: "go",
      text: "package p\nfunc c() {}\n",
      symbol: { name: "c", kind: 12, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 11 } } },
      spec: "c",
      wantCol: 5,
    },
    {
      row: "Python `def f():` (must not land on `f` inside `def` at col 2)",
      file: "short.py",
      lang: "python",
      text: "def f():\n    pass\n",
      symbol: { name: "f", kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 8 } } },
      spec: "f",
      wantCol: 4,
    },
    {
      row: "TS `function on()` (must not land on `on` inside `function` at col 6)",
      file: "short.ts",
      lang: "typescript",
      text: "function on() { return 1; }\n",
      symbol: { name: "on", kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 27 } } },
      spec: "on",
      wantCol: 9,
    },
  ];

  for (const r of rows) {
    await t.test(r.row, async () => {
      const filePath = path.join(dir, r.file);
      fs.writeFileSync(filePath, r.text);
      const out = await mod.resolveCallableTarget(
        { documentSymbols: async () => [r.symbol] },
        filePath,
        { kind: "symbol", symbolSpec: r.spec },
        "lsp",
        r.lang,
      );
      assert.strictEqual(out.status, "ok", `${r.row}: must resolve`);
      assert.strictEqual(
        out.target.cursor.character,
        r.wantCol,
        `F6 [${r.row}]: cursor landed at col ${out.target.cursor.character} instead of ${r.wantCol}`,
      );
    });
  }
});

// ---------------------------------------------------------------------------
// F7 (MEDIUM): `--reach` drops valid TS `from`/`use` methods and semicolon-less
// arrows, leaks Go import specs and Rust `pub mod` / doc comments, and lets
// Python module prefixes shadow and deduplicate away real callees.
// ---------------------------------------------------------------------------

test("F7a [TS --reach]: must keep `from`/`use` class methods and resolve callees in semicolon-less arrow functions", async (t) => {
  await withSandbox("f7a", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "commonjs" }, include: ["src"] }),
      "src/helpers.ts": [
        "export function helper(x: number): number {",
        "  return x + 1;",
        "}",
        "export class Builder {",
        "  from(src: string): this { return this; }",
        "  use(name: string): this { return this; }",
        "}",
      ].join("\n") + "\n",
      "src/targets.ts": [
        'import { helper, Builder } from "./helpers";',
        "export const arrowNoSemi = (x: number): number => helper(x)",
        "export class Svc {",
        "  build(): Builder {",
        "    const b = new Builder();",
        '    return b.from("a").use("b");',
        "  }",
        "}",
      ].join("\n") + "\n",
    });

    await t.test("F7a-methods: Builder.from and Builder.use must not be filtered out by isCalleeDeclarationLine", async () => {
      const r1 = await runC80(["callers", "src/targets.ts::Svc.build", "--reach", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(r1.status, 0);
      const names1 = r1.json.result.reach.map((e) => e.name);
      assert.ok(names1.includes("from"), `F7a-methods: Builder.from dropped: ${JSON.stringify(r1.json.result.reach)}`);
      assert.ok(names1.includes("use"), `F7a-methods: Builder.use dropped: ${JSON.stringify(r1.json.result.reach)}`);
    });

    await t.test("F7a-arrow: semicolon-less expression-bodied arrow function must resolve callee helper", async () => {
      const r2 = await runC80(["callers", "src/targets.ts::arrowNoSemi", "--reach", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(r2.status, 0);
      assert.ok(
        r2.json.result.reach.some((e) => e.name === "helper"),
        `F7a-arrow: semicolon-less arrow dropped callee helper: ${JSON.stringify(r2.json.result.reach)}`,
      );
    });
  });
});

test("F7b [Go --reach]: must not emit quoted Go import block spec as a callee", async (t) => {
  if (!hasBinary("gopls")) {
    t.skip("gopls not on PATH");
    return;
  }
  await withSandbox("f7b", async ({ ws, runtimeDir }) => {
    writeFiles(ws, {
      "go.mod": "module example.com/f7b\n\ngo 1.21\n",
      "store/store.go": "package store\n\nfunc Open(name string) string {\n\treturn name\n}\n",
      "main.go": [
        "package main",
        "",
        "import (",
        '\t"example.com/f7b/store"',
        ")",
        "",
        "func Run() string {",
        '\treturn store.Open("x")',
        "}",
      ].join("\n") + "\n",
    });

    const res = await runC80(["callers", "main.go::Run", "--reach", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 0);
    const leakedImport = res.json.result.reach.find((e) => /^".*"$/.test(e.signature.trim()));
    assert.strictEqual(
      leakedImport,
      undefined,
      `F7b: Go --reach leaked quoted import spec as a callee: ${JSON.stringify(res.json.result.reach)}`,
    );
  });
});

test("F7c [Rust --reach]: must not emit `pub mod` declarations or `///` doc comments as callees", async (t) => {
  if (!hasBinary("rust-analyzer")) {
    t.skip("rust-analyzer not on PATH");
    return;
  }
  await withSandbox("f7c", async ({ ws, runtimeDir }) => {
    writeFiles(ws, {
      "Cargo.toml": '[package]\nname = "f7c"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/helpers.rs": "/// Helper doc comment\n#[inline]\npub fn double_it(x: i32) -> i32 {\n    x * 2\n}\n",
      "src/lib.rs": "pub mod helpers;\n\npub fn entry(x: i32) -> i32 {\n    crate::helpers::double_it(x)\n}\n",
    });

    const res = await runC80(["callers", "src/lib.rs::entry", "--reach", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 0);
    const reach = res.json.result.reach;
    assert.ok(reach.some((e) => e.name === "double_it"), `expected double_it in reach: ${JSON.stringify(reach)}`);
    assert.strictEqual(
      reach.find((e) => /\bpub\s+mod\b/.test(e.signature)),
      undefined,
      `F7c: Rust --reach leaked pub mod declaration: ${JSON.stringify(reach)}`,
    );
    assert.strictEqual(
      reach.find((e) => e.signature.trim().startsWith("///")),
      undefined,
      `F7c: Rust --reach leaked /// doc comment as a callee: ${JSON.stringify(reach)}`,
    );
  });
});

test("F7d [Python --reach]: qualified module call `utils.scale(x)` must report callee `scale`, not shadow it with module name `utils`", async (t) => {
  if (!fs.existsSync(path.join(PYRIGHT_PKG_DIR, "langserver.index.js"))) {
    t.skip("pyright package not installed");
    return;
  }
  await withSandbox("f7d", async ({ ws, runtimeDir }) => {
    writeFiles(ws, {
      "pyproject.toml": '[project]\nname = "f7d"\nversion = "0.1.0"\n',
      "utils.py": "def scale(x: int) -> int:\n    return x * 2\n",
      "model.py": "import utils\n\ndef work(x: int) -> int:\n    return utils.scale(x)\n",
    });

    const res = await runC80(["callers", "model.py::work", "--reach", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 0);
    assert.ok(
      res.json.result.reach.some((e) => e.name === "scale"),
      `F7d: Python --reach shadowed real callee 'scale' with module name 'utils': ${JSON.stringify(res.json.result.reach)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// F8 (LOW): `collectWorkspaceUsages` applies maxResults=100 BEFORE workspace
// filtering, allowing external references to starve real workspace usages.
// ---------------------------------------------------------------------------

test("F8 [usages starvation]: >100 external references before a workspace reference must not starve workspace --usages to empty", async () => {
  const parent = mkTempDir("c80p2adv-f8-");
  const ws = path.join(parent, "ws");
  const ext = path.join(parent, "ext");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(ext, { recursive: true });

  const targetFile = path.join(ws, "t.ts");
  const callerFile = path.join(ws, "c.ts");
  const extFile = path.join(ext, "e.ts");
  fs.writeFileSync(targetFile, "export function t() { return 1; }\n");
  fs.writeFileSync(callerFile, 'import { t } from "./t";\nexport function c() { return t(); }\n');
  fs.writeFileSync(extFile, Array.from({ length: 120 }, (_, i) => `const x${i} = t();`).join("\n") + "\n");

  const out = await mod.callersWithExtractor(
    {
      documentSymbols: async () => [
        {
          name: "t",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 33 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 17 } },
        },
      ],
      supportsCallHierarchy: () => true,
      prepareCallHierarchy: async () => [
        {
          name: "t",
          kind: 12,
          uri: pathToFileURL(targetFile).href,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 33 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 17 } },
        },
      ],
      incomingCalls: async () => [],
      references: async (_cursor, query) => {
        const all = [
          ...Array.from({ length: 110 }, (_, i) => ({
            uri: pathToFileURL(extFile).href,
            line: i,
            character: 12,
            endLine: i,
            endCharacter: 13,
          })),
          { uri: pathToFileURL(callerFile).href, line: 1, character: 29, endLine: 1, endCharacter: 30 },
        ];
        return query?.maxResults ? all.slice(0, query.maxResults) : all;
      },
    },
    {
      file: targetFile,
      languageId: "typescript",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "t" },
      usages: true,
      reach: false,
      maxCallers: 200,
    },
  );

  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.usages.length,
    1,
    `F8: workspace usage in c.ts was starved by external references under pre-filter maxResults=100: ${JSON.stringify(out.result.usages)}`,
  );
  assert.strictEqual(out.result.usages[0].file, callerFile);
});

// ---------------------------------------------------------------------------
// F9 (LOW): `orderSurfaceByRelevance` fails to match headers/fences on CRLF.
// ---------------------------------------------------------------------------

test("F9 [surfaceRelevance CRLF]: orderSurfaceByRelevance must rank relevant members on CRLF-delimited surfaces", () => {
  const input = [
    "Members of `MemCache` (real signatures, use these exact names, do not invent):",
    "```ts",
    "alpha(): void",
    "evictExpired(now: number): number",
    "```",
  ].join("\r\n");

  const out = mod.orderSurfaceByRelevance(input, { targetText: "cache.evictExpired(now)" });
  const lines = out.split(/\r?\n/);
  assert.strictEqual(
    lines[2],
    "evictExpired(now: number): number",
    `F9: CRLF input failed to reorder relevant member first: ${JSON.stringify(out)}`,
  );
});
