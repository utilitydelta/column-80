"use strict";

// Adversarial Review Loop 2 reproduction suite for session-v82 Phase 2:
//   Audits Loop 2 fixes (DO-1 through DO-9) across tsConfigRefs/projectPool/tsWorker,
//   tsLsExtractor (SourceMap v3, CommonJS, overloads), DiskSync/gopls, callersCore,
//   addressing, and criticizeSlice/criticizeTypes/reachResolver.
//
// Every test asserts REQUIRED Phase 2 contract behavior and MUST FAIL against the
// current Phase 2 Loop 2 implementation to prove each defect empirically.
//
// Isolation: every CLI/daemon test creates a fresh 0700 C80_RUNTIME_DIR with
// socket path < 100 bytes, tracks daemon PIDs, runs `c80 stop --root ...` plus
// fallback SIGKILL in try/finally and test.after, and deletes all temp dirs so
// ZERO orphan processes or temp dirs remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p2b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const { Worker } = require("node:worker_threads");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TS_WORKER_BIN = path.join(REPO_ROOT, "dist", "tsWorker.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const ts = require(TYPESCRIPT_DIR);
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2b-${tag}-rt-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2b-${tag}-ws-`)));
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

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v82-p2b-adv",
  [
    `export { TsLsExtractor } from "../src/core/tsLsExtractor";`,
    `export { callersWithExtractor } from "../src/cli/callersCore";`,
    `export { ProjectPool, tsProjectRoot } from "../src/cli/projectPool";`,
    `export { DiskSync } from "../src/cli/diskSync";`,
    `export { tsProjectSpecsFor } from "../src/cli/tsConfigRefs";`,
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
// L2-F1 (HIGH): tsConfigRefs & tsProjectRoot silently drop cross-project
// callers into false `provenZero: true` on named sibling tsconfig.*.json
// references, UTF-8 BOM tsconfig.json, and `extends` + `files: []` + references.
// ---------------------------------------------------------------------------

test("L2-F1a [TS solution CLI]: root referencing ./pkg-b/tsconfig.lib.json must promote pkg-b/src to solution root (never lie provenZero: true)", async () => {
  await withSandbox("l2f1a", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./pkg-b/tsconfig.lib.json" }, { path: "./pkg-a/tsconfig.lib.json" }],
      }),
      "pkg-b/tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.lib.json" }],
      }),
      "pkg-b/tsconfig.lib.json": JSON.stringify({
        compilerOptions: { composite: true, outDir: "dist", rootDir: "src", strict: true },
        include: ["src"],
      }),
      "pkg-a/tsconfig.lib.json": JSON.stringify({
        compilerOptions: { composite: true, outDir: "dist", rootDir: "src", strict: true },
        references: [{ path: "../pkg-b/tsconfig.lib.json" }],
        include: ["src"],
      }),
      "pkg-b/src/lib.ts": "export function compute(x: number): number {\n  return x * 2;\n}\n",
      "pkg-a/src/app.ts":
        'import { compute } from "../../pkg-b/src/lib";\nexport function run(): number {\n  return compute(21);\n}\n',
    });

    const res = await runC80(["callers", "pkg-b/src/lib.ts::compute", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(
      res.json.result.provenZero,
      false,
      `L2-F1a: pkg-a calls compute(21), yet c80 callers failed to promote to solution root and lied provenZero: true: ${JSON.stringify(res.json.result)}`,
    );
    assert.ok(
      res.json.result.callers.some((c) => c.name === "run" && c.file.endsWith(path.join("pkg-a", "src", "app.ts"))),
      `L2-F1a: missing cross-project caller pkg-a/src/app.ts::run: ${JSON.stringify(res.json.result)}`,
    );
  });
});

test("L2-F1b [TS solution BOM]: UTF-8 BOM in root tsconfig.json must not drop references into false provenZero: true", async () => {
  await withSandbox("l2f1b", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "tsconfig.json": "\uFEFF" + JSON.stringify({ files: [], references: [{ path: "./pkg-b" }, { path: "./pkg-a" }] }),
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
      "pkg-a/src/app.ts":
        'import { compute } from "../../pkg-b/src/lib";\nexport function run(): number {\n  return compute(21);\n}\n',
    });

    const res = await runC80(["callers", "pkg-b/src/lib.ts::compute", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(
      res.json.result.provenZero,
      false,
      `L2-F1b: BOM-prefixed root tsconfig.json silently broke reference parsing and lied provenZero: true: ${JSON.stringify(res.json.result)}`,
    );
    assert.ok(
      res.json.result.callers.some((c) => c.name === "run"),
      `L2-F1b: missing cross-project caller run: ${JSON.stringify(res.json.result)}`,
    );
  });
});

test("L2-F1c [TS extends + files:[] + references]: root tsconfig inheriting `include` via `extends` must not be omitted as a solution shell", async () => {
  await withSandbox("l2f1c", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
        include: ["src"],
      }),
      "tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        files: [],
        references: [{ path: "./pkg-b" }],
      }),
      "pkg-b/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true, outDir: "dist", rootDir: "src", strict: true },
        include: ["src"],
      }),
      "pkg-b/src/lib.ts": "export function compute(x: number): number {\n  return x * 2;\n}\n",
      "src/rootApp.ts":
        'import { compute } from "../pkg-b/src/lib";\nexport function rootCaller(): number {\n  return compute(9);\n}\n',
    });

    const res = await runC80(["callers", "pkg-b/src/lib.ts::compute", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(
      res.json.result.provenZero,
      false,
      `L2-F1c: root tsconfig inheriting include:['src'] via extends was wrongly omitted as a solution shell, lying provenZero: true: ${JSON.stringify(res.json.result)}`,
    );
    assert.ok(
      res.json.result.callers.some((c) => c.name === "rootCaller"),
      `L2-F1c: missing caller src/rootApp.ts::rootCaller: ${JSON.stringify(res.json.result)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// L2-F2 (HIGH): Composite TS `.d.ts` + `.d.ts.map` reverse mapping returns
// false `provenZero: true` for percent-encoded paths with spaces, exported
// `const` arrow functions, and block-comment / inline sourceMappingURLs.
// ---------------------------------------------------------------------------

test("L2-F2a [TS SourceMap %20 path]: composite .d.ts.map with percent-encoded space in sourceMappingURL must find cross-project callers", async () => {
  const ws = mkTempDir("c80p2b-l2f2a-");
  linkTypeScript(ws);
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./pkg-b" }, { path: "./pkg-a" }] }),
    "pkg-b/tsconfig.json": JSON.stringify({
      compilerOptions: { composite: true, declaration: true, declarationMap: true, outDir: "dist", rootDir: "src", strict: true },
      include: ["src"],
    }),
    "pkg-b/src/my lib.ts": "export function spacedFn(x: number): number {\n  return x + 1;\n}\n",
    "pkg-a/tsconfig.json": JSON.stringify({
      compilerOptions: {
        composite: true,
        outDir: "dist",
        rootDir: "src",
        strict: true,
        baseUrl: ".",
        paths: { "my-lib": ["../pkg-b/dist/my lib.d.ts"] },
      },
      include: ["src"],
    }),
    "pkg-a/src/app.ts": 'import { spacedFn } from "my-lib";\nexport function run(): number {\n  return spacedFn(7);\n}\n',
  });
  execFileSync(process.execPath, [path.join(TYPESCRIPT_DIR, "bin", "tsc"), "-p", path.join(ws, "pkg-b", "tsconfig.json")]);

  const outcome = await runTsWorkerQuery(ws, async (ask) => {
    return await ask("callers", {
      file: path.join(ws, "pkg-b", "src", "my lib.ts"),
      languageId: "typescript",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "spacedFn" },
      usages: false,
      reach: false,
      maxCallers: 50,
    });
  });

  assert.strictEqual(outcome.status, "ok", `unexpected outcome: ${JSON.stringify(outcome)}`);
  assert.strictEqual(
    outcome.result.provenZero,
    false,
    `L2-F2a: tsc emitted sourceMappingURL=my%20lib.d.ts.map and findMappedDeclarationItem failed to URL-decode it, lying provenZero: true: ${JSON.stringify(outcome.result)}`,
  );
  assert.ok(
    outcome.result.callers.some((c) => c.name === "run"),
    `L2-F2a: missing cross-project caller run via my%20lib.d.ts.map: ${JSON.stringify(outcome.result)}`,
  );
});

test("L2-F2b [TS SourceMap exported const arrow]: composite .d.ts declare const arrow must find cross-project callers (never lie provenZero: true)", async () => {
  const ws = mkTempDir("c80p2b-l2f2b-");
  linkTypeScript(ws);
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./pkg-b" }, { path: "./pkg-a" }] }),
    "pkg-b/tsconfig.json": JSON.stringify({
      compilerOptions: { composite: true, declaration: true, declarationMap: true, outDir: "dist", rootDir: "src", strict: true },
      include: ["src"],
    }),
    "pkg-b/src/lib.ts": "export const arrowExport = (x: number): number => x * 3;\n",
    "pkg-a/tsconfig.json": JSON.stringify({
      compilerOptions: {
        composite: true,
        outDir: "dist",
        rootDir: "src",
        strict: true,
        baseUrl: ".",
        paths: { "pkg-b-lib": ["../pkg-b/dist/lib.d.ts"] },
      },
      include: ["src"],
    }),
    "pkg-a/src/app.ts": 'import { arrowExport } from "pkg-b-lib";\nexport function run(): number {\n  return arrowExport(3);\n}\n',
  });
  execFileSync(process.execPath, [path.join(TYPESCRIPT_DIR, "bin", "tsc"), "-p", path.join(ws, "pkg-b", "tsconfig.json")]);

  const outcome = await runTsWorkerQuery(ws, async (ask) => {
    return await ask("callers", {
      file: path.join(ws, "pkg-b", "src", "lib.ts"),
      languageId: "typescript",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "arrowExport" },
      usages: false,
      reach: false,
      maxCallers: 50,
    });
  });

  assert.strictEqual(outcome.status, "ok", `unexpected outcome: ${JSON.stringify(outcome)}`);
  assert.strictEqual(
    outcome.result.provenZero,
    false,
    `L2-F2b: pkg-a calls arrowExport(3) via dist/lib.d.ts, yet TsWorker lied provenZero: true: ${JSON.stringify(outcome.result)}`,
  );
  assert.ok(
    outcome.result.callers.some((c) => c.name === "run"),
    `L2-F2b: missing cross-project caller run for exported const arrow: ${JSON.stringify(outcome.result)}`,
  );
});

// DEFERRED in session-v82/triage-p2b.md (L2-DEFER-1) -> session-v82/scraps.md:
// real `tsc --declarationMap` never emits block-comment or inline data: maps in `.d.ts`.
test.skip("L2-F2c [TS SourceMap block comment & inline data URL]: findMappedDeclarationItem must parse /*# sourceMappingURL=... */ and inline data: maps", async (t) => {
  const mapObj = {
    version: 3,
    file: "lib.d.ts",
    sourceRoot: "",
    sources: ["../src/lib.ts"],
    names: [],
    mappings: "AAAA,wBAAgB,OAAO,CAAC,CAAC,EAAE,MAAM,GAAG,MAAM,CAAsB",
  };
  const b64 = Buffer.from(JSON.stringify(mapObj), "utf8").toString("base64");
  const rows = [
    {
      label: "block comment /*# sourceMappingURL=lib.d.ts.map */",
      dts: "export declare function plainFn(x: number): number;\n/*# sourceMappingURL=lib.d.ts.map */\n",
      withMapFile: true,
    },
    {
      label: "inline data:application/json;base64,...",
      dts: `export declare function plainFn(x: number): number;\n//# sourceMappingURL=data:application/json;base64,${b64}\n`,
      withMapFile: false,
    },
  ];

  for (const row of rows) {
    await t.test(row.label, async () => {
      const ws = mkTempDir("c80p2b-l2f2c-");
      const files = {
        "pkg-b/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true, declaration: true, declarationMap: true, outDir: "dist", rootDir: "src", strict: true },
          include: ["src"],
        }),
        "pkg-b/src/lib.ts": "export function plainFn(x: number): number { return x + 1; }\n",
        "pkg-b/dist/lib.d.ts": row.dts,
        "pkg-a/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true, strict: true, baseUrl: ".", paths: { "pkg-b-lib": ["../pkg-b/dist/lib.d.ts"] } },
          include: ["src"],
        }),
        "pkg-a/src/app.ts": 'import { plainFn } from "pkg-b-lib";\nexport function run() { return plainFn(1); }\n',
      };
      if (row.withMapFile) {
        files["pkg-b/dist/lib.d.ts.map"] = JSON.stringify(mapObj);
      }
      writeFiles(ws, files);

      const exB = await mod.TsLsExtractor.start({ projectRoot: path.join(ws, "pkg-b"), ts });
      const exA = await mod.TsLsExtractor.start({ projectRoot: path.join(ws, "pkg-a"), ts });
      try {
        const items = await exB.prepareCallHierarchy({
          uri: pathToFileURL(path.join(ws, "pkg-b", "src", "lib.ts")).href,
          line: 0,
          character: 16,
        });
        assert.strictEqual(items.length, 1);
        const mapped = exA.findMappedDeclarationItem(items[0]);
        assert.ok(mapped !== undefined, `L2-F2c [${row.label}]: findMappedDeclarationItem returned undefined`);
        const calls = await exA.incomingCalls(mapped);
        assert.ok(
          calls.some((c) => c.from.name === "run"),
          `L2-F2c [${row.label}]: expected caller run, got ${JSON.stringify(calls)}`,
        );
      } finally {
        exA.dispose();
        exB.dispose();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// L2-F3 (HIGH): CommonJS incomingCalls & addressing drop real callers into
// false `provenZero: true` (arrow callers, top-level calls, non-shorthand /
// aliased module.exports) and refuse `exports.fn = function fn()` as ambiguous.
// ---------------------------------------------------------------------------

test("L2-F3 [CommonJS]: arrow callers, non-shorthand/aliased module.exports, top-level calls, and exports.fn = function fn() must resolve honestly", async (t) => {
  const rows = [
    {
      label: "L2-F3a: arrow-function caller `const run = () => helper(1)`",
      files: {
        "lib.js": "function helper(x) { return x + 1; }\nmodule.exports = { helper };\n",
        "caller.js": 'const { helper } = require("./lib");\nconst run = () => helper(1);\nmodule.exports = { run };\n',
      },
      expectCaller: "run",
    },
    {
      label: "L2-F3b-nonshorthand: `module.exports = { helper: helper }` with `lib.helper(1)`",
      files: {
        "lib.js": "function helper(x) { return x + 1; }\nmodule.exports = { helper: helper };\n",
        "caller.js": 'const lib = require("./lib");\nfunction run() { return lib.helper(1); }\nmodule.exports = { run };\n',
      },
      expectCaller: "run",
    },
    {
      label: "L2-F3b-aliased: `module.exports = { api: helper }` with `lib.api(1)`",
      files: {
        "lib.js": "function helper(x) { return x + 1; }\nmodule.exports = { api: helper };\n",
        "caller.js": 'const lib = require("./lib");\nfunction run() { return lib.api(1); }\nmodule.exports = { run };\n',
      },
      expectCaller: "run",
    },
    {
      label: "L2-F3b-toplevel: module top-level call `helper(1);`",
      files: {
        "lib.js": "function helper(x) { return x + 1; }\nmodule.exports = { helper };\n",
        "caller.js": 'const { helper } = require("./lib");\nhelper(1);\n',
      },
      expectCaller: null, // any caller at caller.js:2
    },
    {
      label: "L2-F3c: `exports.helper = function helper(x) {}` must not refuse as ambiguous",
      files: {
        "lib.js": "exports.helper = function helper(x) { return x + 1; };\n",
        "caller.js": 'const { helper } = require("./lib");\nfunction run() { return helper(1); }\nmodule.exports = { run };\n',
      },
      expectCaller: "run",
    },
  ];

  for (const row of rows) {
    await t.test(row.label, async () => {
      const ws = mkTempDir("c80p2b-l2f3-");
      writeFiles(ws, row.files);
      const ex = await mod.TsLsExtractor.start({ projectRoot: ws, ts });
      try {
        const outcome = await mod.callersWithExtractor(ex, {
          file: path.join(ws, "lib.js"),
          languageId: "javascript",
          projectRoot: ws,
          workspaceRoot: ws,
          target: { kind: "symbol", symbolSpec: "helper" },
          usages: false,
          reach: false,
          maxCallers: 50,
        });
        assert.strictEqual(
          outcome.status,
          "ok",
          `${row.label}: expected status ok, got ${JSON.stringify(outcome)}`,
        );
        assert.strictEqual(
          outcome.result.provenZero,
          false,
          `${row.label}: lied provenZero: true despite real call in caller.js: ${JSON.stringify(outcome.result)}`,
        );
        assert.ok(
          outcome.result.callers.length >= 1,
          `${row.label}: expected >= 1 caller in caller.js, got ${JSON.stringify(outcome.result)}`,
        );
        if (row.expectCaller !== null) {
          assert.ok(
            outcome.result.callers.some((c) => c.name === row.expectCaller),
            `${row.label}: expected caller '${row.expectCaller}', got ${JSON.stringify(outcome.result.callers)}`,
          );
        }
      } finally {
        ex.dispose();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// L2-F4 (HIGH): Go DiskSync + gopls misses new subpackage directories (false
// `provenZero: true`) and DiskSync fabricates bogus `type: 3` delete events
// for untouched files when MAX_WATCHED_FILES is exceeded.
// ---------------------------------------------------------------------------

test(
  "L2-F4a [Go diskSync new subpackage]: creating a caller in a brand-new Go subpackage directory must not remain stale provenZero: true",
  { skip: !hasBinary("gopls") && "gopls not installed on PATH" },
  async () => {
    await withSandbox("l2f4a", async ({ ws, runtimeDir }) => {
      writeFiles(ws, {
        "go.mod": "module example.com/l2f4go\n\ngo 1.22\n",
        "lib/lib.go": "package lib\n\nfunc Target(x int) int {\n\treturn x + 1\n}\n",
      });

      const r0 = await runC80(["callers", "lib/lib.go::Target", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(r0.status, 0, `warm query failed: ${r0.stdout}`);
      assert.strictEqual(r0.json.result.provenZero, true);

      // Add a brand-new Go package directory calling lib.Target.
      writeFiles(ws, {
        "newpkg/caller.go":
          'package newpkg\n\nimport "example.com/l2f4go/lib"\n\nfunc FromNewPkg() int {\n\treturn lib.Target(42)\n}\n',
      });

      const r1 = await runC80(["callers", "lib/lib.go::Target", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(r1.status, 0, `post-create query failed: ${r1.stdout}`);
      assert.strictEqual(
        r1.json.result.provenZero,
        false,
        `L2-F4a: newpkg/caller.go calls lib.Target(42), yet c80 callers remained stale provenZero: true: ${JSON.stringify(r1.json.result)}`,
      );
      assert.ok(
        r1.json.result.callers.some((c) => c.name === "FromNewPkg"),
        `L2-F4a: missing caller FromNewPkg from new subpackage: ${JSON.stringify(r1.json.result)}`,
      );
    });
  },
);

test("L2-F4b [DiskSync cap]: adding 1 file when repo exceeds MAX_WATCHED_FILES must not emit fabricated type=3 delete for untouched existing files", async () => {
  const ws = mkTempDir("c80p2b-l2f4b-");
  fs.mkdirSync(path.join(ws, "a"));
  fs.mkdirSync(path.join(ws, "z"));
  for (let i = 0; i < 2501; i++) {
    fs.writeFileSync(path.join(ws, "a", `f${String(i).padStart(4, "0")}.go`), "package a\n");
    fs.writeFileSync(path.join(ws, "z", `f${String(i).padStart(4, "0")}.go`), "package z\n");
  }

  const notified = [];
  const pool = new mod.ProjectPool();
  pool.start = async () => ({
    languageId: "go",
    projectRoot: ws,
    healthy: () => true,
    trackedUris: async () => [],
    ensureOpen: async () => {},
    applyEdit: async () => {},
    closeDocument: async () => {},
    notifyWatchedFiles: async (changes) => notified.push(...changes),
    documentSymbols: async () => [],
    resolveType: async () => undefined,
    dispose: async () => {},
  });

  try {
    const disk = new mod.DiskSync(pool);
    disk.prime(ws, "go");

    // Add 1 new file at root; NO files were deleted.
    fs.writeFileSync(path.join(ws, "root_new.go"), "package root\n");
    await disk.sync(ws, "go", []);

    const bogusDeletes = notified.filter((c) => {
      if (c.type !== 3) return false;
      const fsPath = decodeURIComponent(c.uri.replace(/^file:\/\//, ""));
      return fs.existsSync(fsPath);
    });
    assert.deepStrictEqual(
      bogusDeletes,
      [],
      `L2-F4b: DiskSync fabricated type=3 (Deleted) notification(s) for untouched files still on disk when MAX_WATCHED_FILES was exceeded: ${JSON.stringify(bogusDeletes)}`,
    );
  } finally {
    await pool.dispose();
  }
});

// ---------------------------------------------------------------------------
// L2-F5 (HIGH): ProjectPool.waitReady(..., 0) (`--no-wait`) deletes an entry
// holding an active RWLock, splitting locks across concurrent withWrite/withRead.
// ---------------------------------------------------------------------------

test("L2-F5 [ProjectPool RWLock split]: waitReady(0) on errored entry must not delete active RWLock and let withRead overlap withWrite", async () => {
  const pool = new mod.ProjectPool();
  let startCount = 0;
  let failReadiness;
  let releaseWrite1;
  let write1Active = false;
  let overlapDetected = false;

  pool.start = async () => {
    startCount += 1;
    const id = startCount;
    return {
      languageId: "go",
      projectRoot: "/tmp/l2f5-fake-root",
      healthy: () => true,
      whenReady: () =>
        id === 1
          ? new Promise((_, reject) => {
              failReadiness = () => reject(new Error("readiness boom"));
            })
          : Promise.resolve(),
      trackedUris: async () => [],
      ensureOpen: async () => {},
      applyEdit: async () => {},
      closeDocument: async () => {},
      documentSymbols: async () => [],
      resolveType: async () => undefined,
      dispose: async () => {},
    };
  };

  try {
    const w1 = pool.withWrite("/tmp/l2f5-fake-root", "go", async () => {
      write1Active = true;
      await new Promise((resolve) => {
        releaseWrite1 = resolve;
      });
      write1Active = false;
    });
    await sleep(20);
    assert.strictEqual(write1Active, true, "precondition: withWrite #1 must hold the write lock");

    // Server readiness fails while withWrite #1 is still in its critical section.
    failReadiness();
    await sleep(20);

    // A `--no-wait` call (`waitReady(..., 0)`) arrives while withWrite #1 holds entry1.lock.
    await assert.rejects(() => pool.waitReady("/tmp/l2f5-fake-root", "go", 0), /readiness boom/);

    // A new reader arrives; it MUST block behind withWrite #1 on the same RWLock.
    const r2 = pool.withRead("/tmp/l2f5-fake-root", "go", async () => {
      if (write1Active) {
        overlapDetected = true;
      }
    });
    await sleep(20);
    releaseWrite1();
    await Promise.all([w1, r2]);

    assert.strictEqual(
      overlapDetected,
      false,
      "L2-F5: withRead executed concurrently inside active withWrite after waitReady(0) deleted the entry's RWLock",
    );
  } finally {
    await pool.dispose();
  }
});

// ---------------------------------------------------------------------------
// L2-F6 (MEDIUM): criticizeSlice/criticizeTypes drop callees or leak return /
// overload type declarations in TS `--reach` on common arrow & overload shapes.
// ---------------------------------------------------------------------------

test("L2-F6 [TS --reach slicing]: multiline object-literal arrows, bare-param arrows, inline object return types, Allman arrow returns, and overloads", async (t) => {
  await withSandbox("l2f6", async ({ ws, runtimeDir }) => {
    linkTypeScript(ws);
    writeFiles(ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
        include: ["src"],
      }),
      "src/deps.ts": [
        "export interface ReturnBox { val: number; }",
        "export interface InputA { a: number; }",
        "export function realHelper(x: number): number { return x + 1; }",
      ].join("\n"),
      "src/arrows.ts": [
        'import { ReturnBox, InputA, realHelper } from "./deps";',
        "export const objArrowNoSemi = (x: number) => ({",
        "  val: realHelper(x)",
        "})",
        "export const objArrowSemi = (x: number) => ({",
        "  val: realHelper(x),",
        "});",
        "export const bareParamMulti = (x: number) =>",
        "  realHelper(x)",
        "export const bareNoParenMulti = x =>",
        "  realHelper(x)",
        "export const inlineObjRet = (x: number): { box: ReturnBox } => ({ box: { val: realHelper(x) } });",
        "export class Allman {",
        "  make(x: number): (y: number) => ReturnBox",
        "  {",
        "    return (y) => ({ val: realHelper(x + y) });",
        "  }",
        "}",
        "export function overFn(x: InputA): ReturnBox;",
        "export function overFn(x: number): ReturnBox;",
        "export function overFn(x: InputA | number): ReturnBox {",
        "  return { val: realHelper(typeof x === 'number' ? x : x.a) };",
        "}",
      ].join("\n"),
    });

    const rows = [
      {
        label: "L2-F6a-nosemi: multiline object-literal arrow without semicolon must surface realHelper",
        symbol: "objArrowNoSemi",
        mustInclude: ["realHelper"],
        mustExclude: [],
      },
      {
        label: "L2-F6a-semi: multiline object-literal arrow with semicolon must surface realHelper",
        symbol: "objArrowSemi",
        mustInclude: ["realHelper"],
        mustExclude: [],
      },
      {
        label: "L2-F6b: bare-param multiline arrow `x =>\\n  realHelper(x)` must surface realHelper",
        symbol: "bareNoParenMulti",
        mustInclude: ["realHelper"],
        mustExclude: [],
      },
      {
        label: "L2-F6c-inlineObj: inline object return type `: { box: ReturnBox }` must not leak ReturnBox as callee",
        symbol: "inlineObjRet",
        mustInclude: ["realHelper"],
        mustExclude: ["ReturnBox"],
      },
      {
        label: "L2-F6c-allman: Allman-brace method returning function type must not leak ReturnBox as callee",
        symbol: "Allman.make",
        mustInclude: ["realHelper"],
        mustExclude: ["ReturnBox"],
      },
      {
        label: "L2-F6d: overloaded TS function must not leak overload signature interfaces (InputA/ReturnBox) as callees",
        symbol: "overFn",
        mustInclude: ["realHelper"],
        mustExclude: ["InputA", "ReturnBox"],
      },
    ];

    for (const row of rows) {
      await t.test(row.label, async () => {
        const res = await runC80(["callers", `src/arrows.ts::${row.symbol}`, "--reach", "--json"], {
          cwd: ws,
          runtimeDir,
        });
        assert.strictEqual(res.status, 0, `${row.label}: expected exit 0, got ${res.status}: ${res.stdout}`);
        const reachNames = (res.json.result.reach || []).map((r) => r.name);
        for (const inc of row.mustInclude) {
          assert.ok(
            reachNames.includes(inc),
            `${row.label}: missing callee '${inc}' in reach=${JSON.stringify(res.json.result.reach)}`,
          );
        }
        for (const exc of row.mustExclude) {
          assert.ok(
            !reachNames.includes(exc),
            `${row.label}: leaked signature type '${exc}' into reach=${JSON.stringify(res.json.result.reach)}`,
          );
        }
      });
    }
  });
});

// ---------------------------------------------------------------------------
// L2-F7 (LOW): callersCore silently drops unverifiedReason for unmappable
// non-file caller URIs (`unmappedCount > 0`) when `--max-callers` truncates.
// ---------------------------------------------------------------------------

test("L2-F7 [callersCore]: unmapped non-file caller URIs must still populate unverifiedReason when --max-callers truncates", async () => {
  const ws = mkTempDir("c80p2b-l2f7-");
  const targetFile = path.join(ws, "a.ts");
  fs.writeFileSync(
    targetFile,
    "export function target() { return 1; }\nexport function c1() { return target(); }\nexport function c2() { return target(); }\n",
  );
  const uri = pathToFileURL(targetFile).href;
  const fakeEx = {
    documentSymbols: async () => [
      {
        name: "target",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 38 } },
        selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 22 } },
      },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [
      {
        name: "target",
        kind: 12,
        uri,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 38 } },
        selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 22 } },
      },
    ],
    incomingCalls: async () => [
      {
        from: {
          name: "c1",
          kind: 12,
          uri,
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 40 } },
          selectionRange: { start: { line: 1, character: 16 }, end: { line: 1, character: 18 } },
        },
        fromRanges: [{ start: { line: 1, character: 30 }, end: { line: 1, character: 36 } }],
      },
      {
        from: {
          name: "c2",
          kind: 12,
          uri,
          range: { start: { line: 2, character: 0 }, end: { line: 2, character: 40 } },
          selectionRange: { start: { line: 2, character: 16 }, end: { line: 2, character: 18 } },
        },
        fromRanges: [{ start: { line: 2, character: 30 }, end: { line: 2, character: 36 } }],
      },
      {
        from: {
          name: "virtualCaller",
          kind: 12,
          uri: "untitled:buf1",
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
          selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
        },
        fromRanges: [],
      },
    ],
  };

  const outcome = await mod.callersWithExtractor(fakeEx, {
    file: targetFile,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: false,
    reach: false,
    maxCallers: 1,
  });

  assert.strictEqual(outcome.status, "ok");
  assert.strictEqual(outcome.result.truncated, true);
  assert.strictEqual(outcome.result.provenZero, false);
  assert.ok(
    typeof outcome.result.unverifiedReason === "string" && outcome.result.unverifiedReason.includes("unmappable"),
    `L2-F7: unmapped non-file caller URI was silently swallowed when truncated=true; expected non-empty unverifiedReason, got ${JSON.stringify(outcome.result)}`,
  );
});
