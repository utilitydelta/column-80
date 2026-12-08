"use strict";

// Adversarial review evidence tests for session-v80 Phase 3 Loop 2 (`P3B-F1`–`P3B-F5`).
// Every test here proves a real, empirically observed High/Medium defect.
// All daemon-touching tests use isolated `C80_RUNTIME_DIR` + guaranteed cleanup.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const BENCH_SCRIPT = path.join(REPO, "scripts", "c80-bench.mjs");
const ISOLATION_SCRIPT = path.join(REPO, "scripts", "check-cli-isolation.mjs");

const scratch = [];

function mkTmpDir(prefix = "c80v80p3badv-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80p3badv-rt-") {
  const dir = mkTmpDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function initGitRepo(dir) {
  const gitDir = path.join(dir, ".git");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
}

function createTsFixture({ git = true } = {}) {
  const root = mkTmpDir("c80p3badv-ts-");
  if (git) initGitRepo(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  const srcDir = path.join(root, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
  );
  const modelFile = path.join(srcDir, "model.ts");
  fs.writeFileSync(modelFile, "export interface Widget {\n  readonly id: number;\n  label: string;\n}\n");
  return { root, modelFile };
}

function stopDaemon(runtimeDir, root) {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [BIN, "stop", "--root", root, "--json"], {
      cwd: REPO,
      env: { ...process.env, C80_RUNTIME_DIR: runtimeDir },
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best-effort cleanup
  }
}

function runStatus(runtimeDir, root) {
  const res = spawnSync(process.execPath, [BIN, "status", "--root", root, "--json"], {
    cwd: REPO,
    env: { ...process.env, C80_RUNTIME_DIR: runtimeDir },
    encoding: "utf8",
    timeout: 15000,
  });
  return JSON.parse((res.stdout || "").trim());
}

function spawnAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, opts.timeout ?? 25000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

test.after(() => {
  for (const dir of scratch) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P3B-F1: scripts/c80-bench.mjs requireHarnessValue lets missing-value flags swallow next --flag
// ---------------------------------------------------------------------------

test("P3B-F1: c80-bench.mjs rejects missing-value flags followed by another --flag without creating junk files", () => {
  const { root, modelFile } = createTsFixture({ git: true });
  const sentinelRt = mkRuntimeDir("c80p3badv-sent-");
  const dummyRt = mkRuntimeDir("c80p3badv-dummy-");
  const leakTag = `--out=p3bf1-leak-${process.pid}.json`;
  const distLeak = path.join(REPO, "dist", leakTag);

  const cases = [
    {
      name: "--out --runs=1",
      args: ["--out", "--runs=1", "--", "verify", modelFile, "--json"],
    },
    {
      name: "--out --runtime-dir=<rt>",
      args: ["--runs", "1", "--out", `--runtime-dir=${dummyRt}`, "--", "verify", modelFile, "--json"],
    },
    {
      name: "--root --runs=1",
      args: ["--root", "--runs=1", "--", "verify", modelFile, "--json"],
    },
    {
      name: "--runtime-dir --out=<file>",
      args: ["--runs", "1", "--runtime-dir", leakTag, "--", "shape", "Widget", "--file", modelFile, "--json"],
    },
  ];

  try {
    for (const row of cases) {
      const work = mkTmpDir("c80p3badv-work-");
      const res = spawnSync(process.execPath, [BENCH_SCRIPT, ...row.args], {
        cwd: work,
        env: { ...process.env, C80_RUNTIME_DIR: sentinelRt },
        encoding: "utf8",
        timeout: 25000,
      });
      const created = fs.readdirSync(work);
      assert.notStrictEqual(
        res.status,
        0,
        `[${row.name}] must fail with non-zero exit instead of swallowing the next --flag; stdout=${res.stdout.slice(0, 120)}`,
      );
      assert.deepStrictEqual(
        created,
        [],
        `[${row.name}] must not create junk files/dirs in cwd; found: ${JSON.stringify(created)}`,
      );
    }
    assert.strictEqual(
      fs.existsSync(distLeak),
      false,
      `missing-value --runtime-dir must never create ${distLeak}`,
    );
  } finally {
    if (fs.existsSync(distLeak)) {
      stopDaemon(distLeak, root);
      fs.rmSync(distLeak, { recursive: true, force: true });
    }
    stopDaemon(sentinelRt, root);
    stopDaemon(dummyRt, root);
  }
});

// ---------------------------------------------------------------------------
// P3B-F2: Relative --runtime-dir (c80-bench.mjs) & relative C80_RUNTIME_DIR (daemonClient.ts)
//         split client/daemon paths, pollute dist/, orphan c80d, and time out 15s
// ---------------------------------------------------------------------------

test("P3B-F2: relative --runtime-dir and relative C80_RUNTIME_DIR resolve against caller cwd and never pollute dist/", async () => {
  const { root, modelFile } = createTsFixture({ git: true });
  const workBench = mkTmpDir("c80p3badv-relbench-");
  const workCli = mkTmpDir("c80p3badv-relcli-");
  const benchRelName = `p3bf2-bench-rt-${process.pid}`;
  const cliRelName = `p3bf2-cli-rt-${process.pid}`;
  const benchDistLeak = path.join(REPO, "dist", benchRelName);
  const cliDistLeak = path.join(REPO, "dist", cliRelName);
  const benchAbsRt = path.join(workBench, benchRelName);
  const cliAbsRt = path.join(workCli, cliRelName);
  const sentinelRt = mkRuntimeDir("c80p3badv-sent-");

  try {
    const [benchRes, cliRes] = await Promise.all([
      spawnAsync(
        process.execPath,
        [BENCH_SCRIPT, "--runs", "1", "--runtime-dir", `./${benchRelName}`, "--", "shape", "Widget", "--file", modelFile, "--json"],
        { cwd: workBench, env: { ...process.env, C80_RUNTIME_DIR: sentinelRt }, timeout: 25000 },
      ),
      spawnAsync(
        process.execPath,
        [BIN, "warm", "--root", root, "--json"],
        { cwd: workCli, env: { ...process.env, C80_RUNTIME_DIR: `./${cliRelName}` }, timeout: 25000 },
      ),
    ]);

    assert.strictEqual(
      fs.existsSync(benchDistLeak),
      false,
      `c80-bench.mjs --runtime-dir ./${benchRelName} polluted ${benchDistLeak}`,
    );
    assert.strictEqual(
      fs.existsSync(cliDistLeak),
      false,
      `C80_RUNTIME_DIR=./${cliRelName} c80 warm polluted ${cliDistLeak}`,
    );
    assert.strictEqual(
      benchRes.status,
      0,
      `c80-bench.mjs with relative --runtime-dir must succeed (exit 0); got ${benchRes.status} stdout=${benchRes.stdout} stderr=${benchRes.stderr}`,
    );
    assert.strictEqual(
      cliRes.status,
      0,
      `c80 warm with relative C80_RUNTIME_DIR must succeed (exit 0); got ${cliRes.status} stdout=${cliRes.stdout} stderr=${cliRes.stderr}`,
    );
    assert.strictEqual(
      runStatus(benchAbsRt, root).result?.running,
      false,
      "c80-bench.mjs must reap c80d in relative --runtime-dir",
    );
  } finally {
    stopDaemon(benchAbsRt, root);
    stopDaemon(cliAbsRt, root);
    stopDaemon(sentinelRt, root);
    for (const leaked of [benchDistLeak, cliDistLeak]) {
      if (fs.existsSync(leaked)) {
        stopDaemon(leaked, root);
        fs.rmSync(leaked, { recursive: true, force: true });
      }
    }
  }
});

// ---------------------------------------------------------------------------
// P3B-F3: scripts/c80-bench.mjs --root drops runCwd from stopRoots -> orphans c80d on non-git --file
// ---------------------------------------------------------------------------

test("P3B-F3: c80-bench.mjs with --root and explicit --runtime-dir still reaps c80d keyed at runCwd for non-git --file", () => {
  const { root: nonGitPkg, modelFile } = createTsFixture({ git: false });
  const otherRoot = mkTmpDir("c80p3badv-otherroot-");
  const callerCwd = mkTmpDir("c80p3badv-callercwd-");
  const explicitRt = mkRuntimeDir("c80p3badv-ert-");
  const sentinelRt = mkRuntimeDir("c80p3badv-sent-");

  try {
    const res = spawnSync(
      process.execPath,
      [
        BENCH_SCRIPT,
        "--runs",
        "1",
        "--runtime-dir",
        explicitRt,
        "--root",
        otherRoot,
        "--",
        "shape",
        "Widget",
        "--file",
        modelFile,
      ],
      {
        cwd: callerCwd,
        env: { ...process.env, C80_RUNTIME_DIR: sentinelRt },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.strictEqual(res.status, 0, `bench shape failed: ${res.stdout} ${res.stderr}`);
    const st = runStatus(explicitRt, callerCwd);
    assert.strictEqual(
      st.result?.running,
      false,
      `c80d keyed at callerCwd (${callerCwd}) was orphaned when --root (${otherRoot}) was passed; status=${JSON.stringify(st)}`,
    );
  } finally {
    stopDaemon(explicitRt, callerCwd);
    stopDaemon(explicitRt, otherRoot);
    stopDaemon(explicitRt, nonGitPkg);
    stopDaemon(sentinelRt, callerCwd);
  }
});

// ---------------------------------------------------------------------------
// P3B-F4: scripts/check-cli-isolation.mjs fails open on missing dir and single-file args
// ---------------------------------------------------------------------------

test("P3B-F4: check-cli-isolation fails closed on missing path and scans single-file arguments", () => {
  const dir = mkTmpDir("c80p3badv-iso-root-");
  const missingPath = path.join(dir, "does-not-exist");

  const missRes = spawnSync(process.execPath, [ISOLATION_SCRIPT, missingPath], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.notStrictEqual(
    missRes.status,
    0,
    `missing path argument must fail closed (non-zero exit), not print 'cli isolation ok'; stdout=${missRes.stdout}`,
  );

  const badFile = path.join(dir, "single-bad.ts");
  fs.writeFileSync(badFile, 'import * as vscode from "vscode";\nexport const x = vscode.version;\n');
  const singleBadRes = spawnSync(process.execPath, [ISOLATION_SCRIPT, badFile], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(
    singleBadRes.status,
    1,
    `single-file argument importing vscode must exit 1, not silently pass; stdout=${singleBadRes.stdout} stderr=${singleBadRes.stderr}`,
  );
});

// ---------------------------------------------------------------------------
// P3B-F5: scripts/check-cli-isolation.mjs misses tsc+esbuild-clean vscode bypasses
// ---------------------------------------------------------------------------

test("P3B-F5: check-cli-isolation catches member/parenthesized require, wrapped import/require literals, and reference path", () => {
  const bypasses = [
    {
      name: 'module.require("vscode")',
      code: 'export const v = module.require("vscode");\n',
    },
    {
      name: 'globalThis.require("vscode")',
      code: 'declare global { var require: NodeRequire; }\nexport const v = globalThis.require("vscode");\n',
    },
    {
      name: 'window.require("vscode")',
      code: 'declare const window: { require: NodeRequire };\nexport const v = window.require("vscode");\n',
    },
    {
      name: 'require.resolve("vscode")',
      code: 'export const v = require.resolve("vscode");\n',
    },
    {
      name: '(require)("vscode")',
      code: 'export function f() { try { return (require)("vscode"); } catch { return undefined; } }\n',
    },
    {
      name: 'import("vscode" as const)',
      code: 'export const p = import("vscode" as const).catch(() => null);\n',
    },
    {
      name: 'import(("vscode"))',
      code: 'export const p = import(("vscode")).catch(() => null);\n',
    },
    {
      name: 'require("vscode" as const)',
      code: 'export function f() { try { return require("vscode" as const); } catch { return undefined; } }\n',
    },
    {
      name: 'require(("vscode"))',
      code: 'export function f() { try { return require(("vscode")); } catch { return undefined; } }\n',
    },
    {
      name: '/// <reference path=".../@types/vscode/index.d.ts" />',
      code: `/// <reference path="${REPO}/node_modules/@types/vscode/index.d.ts" />\nexport const x = 1;\n`,
    },
  ];

  for (const row of bypasses) {
    const dir = mkTmpDir("c80p3badv-iso-byp-");
    fs.writeFileSync(path.join(dir, "bad.ts"), row.code);
    const res = spawnSync(process.execPath, [ISOLATION_SCRIPT, dir], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(
      res.status,
      1,
      `[${row.name}] isolation guard must exit 1; got ${res.status} (stdout=${res.stdout.trim()})`,
    );
  }
});
