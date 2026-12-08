"use strict";

// Adversarial review evidence tests for session-v80 Phase 3 (`P3-F1`–`P3-F8`).
// Every test here proves a real, empirically observed defect in Phase 3 code.
// All daemon-touching tests use isolated `C80_RUNTIME_DIR` + guaranteed cleanup.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const BENCH_SCRIPT = path.join(REPO, "scripts", "c80-bench.mjs");
const ISOLATION_SCRIPT = path.join(REPO, "scripts", "check-cli-isolation.mjs");

const scratch = [];

function mkTmpDir(prefix = "c80v80p3adv-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80p3adv-rt-") {
  const dir = mkTmpDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function initGitRepo(dir) {
  const gitDir = path.join(dir, ".git");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
}

function runC80(args, { cwd = REPO, runtimeDir, envExtra = {}, timeout = 30000 } = {}) {
  const env = { ...process.env, ...envExtra };
  if (runtimeDir !== undefined) {
    env.C80_RUNTIME_DIR = runtimeDir;
  }
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  let json = null;
  const trimmed = (res.stdout || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = null;
    }
  }
  return { ...res, json };
}

function stopDaemon(runtimeDir, root, envExtra = {}) {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [BIN, "stop", "--root", root, "--json"], {
      cwd: REPO,
      env: { ...process.env, ...envExtra, C80_RUNTIME_DIR: runtimeDir },
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best-effort cleanup
  }
}

function createNestedTsRepo() {
  const repoRoot = mkTmpDir("c80p3adv-mono-");
  initGitRepo(repoRoot);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(repoRoot, "node_modules"), "dir");
  const pkgDir = path.join(repoRoot, "packages", "subpkg");
  const srcDir = path.join(pkgDir, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "tsconfig.json"),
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
  const brokenFile = path.join(srcDir, "broken.ts");
  fs.writeFileSync(
    brokenFile,
    'import type { Widget } from "./model";\nexport function bad(w: Widget): number {\n  return w.noSuchMethod();\n}\n',
  );
  return { repoRoot, pkgDir, srcDir, modelFile, brokenFile };
}

test.after(() => {
  for (const dir of scratch) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P3-F1: scripts/check-cli-isolation.mjs scanner bypasses (including real files!)
// ---------------------------------------------------------------------------

test("P3-F1a: check-cli-isolation catches vscode type import appended to real repo files with backtick regexes", () => {
  const realFiles = [
    "src/core/compilerOracle.ts",
    "src/core/fnGenService.ts",
    "src/core/tightenFlags.ts",
  ];
  for (const rel of realFiles) {
    const dir = mkTmpDir("c80p3adv-iso-real-");
    const orig = fs.readFileSync(path.join(REPO, rel), "utf8");
    const copy = path.join(dir, path.basename(rel));
    fs.writeFileSync(copy, `${orig}\nimport type { Uri } from "vscode";\nexport type LeakedUri = Uri;\n`);
    const res = spawnSync(process.execPath, [ISOLATION_SCRIPT, dir], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(
      res.status,
      1,
      `[${rel}] guard must catch vscode import appended after real regexes; got exit ${res.status} (${res.stdout.trim()})`,
    );
  }
});

test("P3-F1b: check-cli-isolation catches regex desync, no-space import, template expressions/specifiers, and BOM triple-slash", () => {
  const bypasses = [
    { name: 'no-space import"vscode"', code: 'import"vscode";\nexport const x = 1;\n' },
    { name: "no-space import'vscode'", code: "import'vscode';\nexport const x = 1;\n" },
    { name: "BOM + /// <reference types='vscode' />", code: '\uFEFF/// <reference types="vscode" />\nexport const x = 1;\n' },
    { name: 'template ${import("vscode")}', code: 'export const x = `${void import("vscode")}`;\n' },
    { name: 'template ${require("vscode")}', code: 'export const x = `${require("vscode")}`;\n' },
    { name: "dynamic import(`vscode`)", code: "export const x = import(`vscode`);\n" },
    { name: "require(`vscode`)", code: "export const x = require(`vscode`);\n" },
    { name: 'regex /"/ same line desync', code: 'export const re = /"/; import type { Uri } from "vscode";\n' },
    { name: "regex /`/ multiline desync", code: 'export const re = /`/;\nimport type { Uri } from "vscode";\nexport type U = Uri;\n' },
    { name: "regex /\\/\\*/ block-comment desync", code: 'export const re = /\\/\\*/;\nimport type { Uri } from "vscode";\nexport type U = Uri;\n' },
  ];

  for (const row of bypasses) {
    const dir = mkTmpDir("c80p3adv-iso-byp-");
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

// ---------------------------------------------------------------------------
// P3-F2: scripts/check-cli-isolation.mjs walk() skips .mts/.cts/.tsx/symlinks
// ---------------------------------------------------------------------------

test("P3-F2: check-cli-isolation scans .mts, .cts, .tsx, and symlinked .ts files", () => {
  const extensions = ["bad.mts", "bad.cts", "bad.tsx"];
  for (const fname of extensions) {
    const dir = mkTmpDir("c80p3adv-iso-ext-");
    fs.writeFileSync(path.join(dir, fname), 'import type { Uri } from "vscode";\nexport type U = Uri;\n');
    const res = spawnSync(process.execPath, [ISOLATION_SCRIPT, dir], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(
      res.status,
      1,
      `[${fname}] isolation guard must scan ${path.extname(fname)} files and exit 1; got ${res.status}`,
    );
  }

  const targetDir = mkTmpDir("c80p3adv-iso-symtgt-");
  const targetFile = path.join(targetDir, "real-bad.ts");
  fs.writeFileSync(targetFile, 'import type { Uri } from "vscode";\nexport type U = Uri;\n');
  const scanDir = mkTmpDir("c80p3adv-iso-symdir-");
  fs.symlinkSync(targetFile, path.join(scanDir, "linked.ts"));
  const symRes = spawnSync(process.execPath, [ISOLATION_SCRIPT, scanDir], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(
    symRes.status,
    1,
    `symlinked .ts file must be scanned and rejected with exit 1; got ${symRes.status}`,
  );
});

// ---------------------------------------------------------------------------
// P3-F3: scripts/c80-bench.mjs orphans c80d on non-JSON subdir runs + explicit --runtime-dir
// ---------------------------------------------------------------------------

test("P3-F3a: c80-bench.mjs stops c80d keyed at enclosing .git root after non-JSON shape with explicit --runtime-dir", () => {
  const { repoRoot, modelFile } = createNestedTsRepo();
  const otherCwd = mkTmpDir("c80p3adv-othercwd-");
  const explicitRt = mkRuntimeDir("c80p3adv-ert-");
  const sentinelRt = mkRuntimeDir("c80p3adv-sent-");

  try {
    const bench = spawnSync(
      process.execPath,
      [BENCH_SCRIPT, "--runs", "1", "--runtime-dir", explicitRt, "--", "shape", "Widget", "--file", modelFile],
      {
        cwd: otherCwd,
        env: { ...process.env, C80_RUNTIME_DIR: sentinelRt },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.strictEqual(bench.status, 0, `bench non-JSON shape failed: ${bench.stdout} ${bench.stderr}`);
    assert.ok(fs.existsSync(explicitRt), "user-supplied --runtime-dir must NOT be deleted");

    const st = runC80(["status", "--root", repoRoot, "--json"], { cwd: otherCwd, runtimeDir: explicitRt });
    assert.strictEqual(st.status, 0);
    assert.strictEqual(
      st.json?.result?.running,
      false,
      `c80d keyed at git root ${repoRoot} was orphaned after non-JSON shape; status=${JSON.stringify(st.json)}`,
    );
  } finally {
    stopDaemon(explicitRt, repoRoot);
    stopDaemon(sentinelRt, repoRoot);
  }
});

test("P3-F3b: c80-bench.mjs stops c80d after non-JSON verify --wait-ready <ms> <subdir-file> --remediate with explicit --runtime-dir", () => {
  const { repoRoot, brokenFile } = createNestedTsRepo();
  const otherCwd = mkTmpDir("c80p3adv-othercwd-");
  const explicitRt = mkRuntimeDir("c80p3adv-ert-");
  const sentinelRt = mkRuntimeDir("c80p3adv-sent-");

  try {
    const bench = spawnSync(
      process.execPath,
      [
        BENCH_SCRIPT,
        "--runs",
        "1",
        "--runtime-dir",
        explicitRt,
        "--",
        "verify",
        "--wait-ready",
        "15000",
        brokenFile,
        "--remediate",
      ],
      {
        cwd: otherCwd,
        env: { ...process.env, C80_RUNTIME_DIR: sentinelRt },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.strictEqual(bench.status, 0, `bench non-JSON verify --remediate failed: ${bench.stdout} ${bench.stderr}`);
    assert.ok(fs.existsSync(explicitRt), "user-supplied --runtime-dir must NOT be deleted");

    const st = runC80(["status", "--root", repoRoot, "--json"], { cwd: otherCwd, runtimeDir: explicitRt });
    assert.strictEqual(st.status, 0);
    assert.strictEqual(
      st.json?.result?.running,
      false,
      `c80d keyed at git root ${repoRoot} was orphaned after non-JSON verify --remediate; status=${JSON.stringify(st.json)}`,
    );
  } finally {
    stopDaemon(explicitRt, repoRoot);
    stopDaemon(sentinelRt, repoRoot);
  }
});

test("P3-F3c: c80-bench.mjs stops c80d after non-JSON warm run from a git repo subdir with explicit --runtime-dir", () => {
  const { repoRoot, pkgDir } = createNestedTsRepo();
  const explicitRt = mkRuntimeDir("c80p3adv-ert-");
  const sentinelRt = mkRuntimeDir("c80p3adv-sent-");

  try {
    const bench = spawnSync(
      process.execPath,
      [BENCH_SCRIPT, "--runs", "1", "--runtime-dir", explicitRt, "--", "warm"],
      {
        cwd: pkgDir,
        env: { ...process.env, C80_RUNTIME_DIR: sentinelRt },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.strictEqual(bench.status, 0, `bench non-JSON warm failed: ${bench.stdout} ${bench.stderr}`);
    assert.ok(fs.existsSync(explicitRt), "user-supplied --runtime-dir must NOT be deleted");

    const st = runC80(["status", "--root", repoRoot, "--json"], { cwd: pkgDir, runtimeDir: explicitRt });
    assert.strictEqual(st.status, 0);
    assert.strictEqual(
      st.json?.result?.running,
      false,
      `c80d keyed at git root ${repoRoot} was orphaned after non-JSON warm from subdir; status=${JSON.stringify(st.json)}`,
    );
  } finally {
    stopDaemon(explicitRt, repoRoot);
    stopDaemon(sentinelRt, repoRoot);
  }
});

// ---------------------------------------------------------------------------
// P3-F4: scripts/c80-bench.mjs empty --runtime-dir= bypasses isolation & kills live daemon
// ---------------------------------------------------------------------------

test("P3-F4: c80-bench.mjs rejects empty --runtime-dir=, --out=, and --root= instead of killing live default daemon", () => {
  const { repoRoot, modelFile } = createNestedTsRepo();
  const fakeTmp = mkTmpDir("c80p3adv-ftmp-");
  const sentinelRt = mkRuntimeDir("c80p3adv-sent-");

  const envDefault = { ...process.env, TMPDIR: fakeTmp };
  delete envDefault.C80_RUNTIME_DIR;

  try {
    // Start a simulated live user daemon in the default runtime dir under fakeTmp.
    const warm = spawnSync(process.execPath, [BIN, "warm", "--root", repoRoot, "--json"], {
      cwd: repoRoot,
      env: envDefault,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout} ${warm.stderr}`);

    // Empty --runtime-dir= must fail loudly and NEVER touch or stop the live default daemon.
    const emptyRt = spawnSync(
      process.execPath,
      [BENCH_SCRIPT, "--runs", "1", "--runtime-dir=", "--", "shape", "Widget", "--file", modelFile, "--json"],
      {
        cwd: repoRoot,
        env: { ...process.env, TMPDIR: fakeTmp, C80_RUNTIME_DIR: sentinelRt },
        encoding: "utf8",
        timeout: 30000,
      },
    );
    assert.notStrictEqual(
      emptyRt.status,
      0,
      `--runtime-dir= must fail with non-zero exit instead of silently falling back to default runtime dir`,
    );

    const after = JSON.parse(
      spawnSync(process.execPath, [BIN, "status", "--root", repoRoot, "--json"], {
        cwd: repoRoot,
        env: envDefault,
        encoding: "utf8",
      }).stdout.trim(),
    );
    assert.strictEqual(
      after.result?.running,
      true,
      `empty --runtime-dir= leaked into default runtime dir and killed live daemon!`,
    );

    // Empty --out= and --root= must also fail loudly instead of silently degrading.
    const emptyOut = spawnSync(
      process.execPath,
      [BENCH_SCRIPT, "--runs", "1", "--out=", "--", "status", "--root", repoRoot, "--json"],
      { cwd: repoRoot, env: { ...process.env, C80_RUNTIME_DIR: sentinelRt }, encoding: "utf8" },
    );
    assert.notStrictEqual(emptyOut.status, 0, `--out= must fail with non-zero exit`);

    const emptyRoot = spawnSync(
      process.execPath,
      [BENCH_SCRIPT, "--runs", "1", "--root=", "--", "status", "--json"],
      { cwd: repoRoot, env: { ...process.env, C80_RUNTIME_DIR: sentinelRt }, encoding: "utf8" },
    );
    assert.notStrictEqual(emptyRoot.status, 0, `--root= must fail with non-zero exit`);
  } finally {
    spawnSync(process.execPath, [BIN, "stop", "--root", repoRoot, "--json"], {
      cwd: repoRoot,
      env: envDefault,
      encoding: "utf8",
      timeout: 15000,
    });
    stopDaemon(sentinelRt, repoRoot);
  }
});

// ---------------------------------------------------------------------------
// P3-F5: scripts/c80-bench.mjs treats verify --json exit 1 non-JSON crash as succeeded=true
// ---------------------------------------------------------------------------

test("P3-F5: c80-bench.mjs must NOT report succeeded=true when `verify --json` crashes with exit 1 and non-JSON stdout", () => {
  const fakeRepo = mkTmpDir("c80p3adv-unbuilt-");
  fs.mkdirSync(path.join(fakeRepo, "scripts"), { recursive: true });
  fs.copyFileSync(BENCH_SCRIPT, path.join(fakeRepo, "scripts", "c80-bench.mjs"));
  // Intentionally omit dist/c80.cjs so Node crashes with exit 1 (MODULE_NOT_FOUND) and empty stdout.

  const res = spawnSync(
    process.execPath,
    [path.join(fakeRepo, "scripts", "c80-bench.mjs"), "--runs", "1", "--", "verify", "src/foo.ts", "--json"],
    { cwd: fakeRepo, encoding: "utf8", timeout: 15000 },
  );
  assert.strictEqual(
    res.status,
    1,
    `c80-bench must exit 1 when verify --json crashes without valid JSON; got exit ${res.status}, stdout=${res.stdout}`,
  );
  const summary = JSON.parse(res.stdout.trim());
  assert.strictEqual(
    summary.succeeded,
    false,
    `summary.succeeded must be false on non-JSON exit-1 crash; got ${JSON.stringify(summary.statuses)}`,
  );
});

// ---------------------------------------------------------------------------
// P3-F6: src/cli/c80.ts status/stop silently accept and ignore --lang
// ---------------------------------------------------------------------------

test("P3-F6: c80 status and c80 stop reject unsupported --lang option with exit 2 usage (must not stop running daemon)", () => {
  const { repoRoot, modelFile } = createNestedTsRepo();
  const rt = mkRuntimeDir("c80p3adv-langflag-");

  try {
    // Start a TypeScript daemon first.
    const sh = runC80(["shape", "Widget", "--file", modelFile, "--json"], { cwd: repoRoot, runtimeDir: rt });
    assert.strictEqual(sh.status, 0, `setup shape failed: ${sh.stdout} ${sh.stderr}`);

    // `status --lang bogus` must refuse with exit 2 usage, not silently succeed.
    const stBad = runC80(["status", "--lang", "bogus", "--json"], { cwd: repoRoot, runtimeDir: rt });
    assert.strictEqual(
      stBad.status,
      2,
      `c80 status --lang must exit 2 usage; got ${stBad.status} stdout=${stBad.stdout}`,
    );
    assert.strictEqual(stBad.json?.error?.code, "usage");

    // `stop --lang rust` must refuse with exit 2 usage AND must NOT kill the running TypeScript daemon!
    const stopBad = runC80(["stop", "--lang", "rust", "--json"], { cwd: repoRoot, runtimeDir: rt });
    assert.strictEqual(
      stopBad.status,
      2,
      `c80 stop --lang must exit 2 usage; got ${stopBad.status} stdout=${stopBad.stdout}`,
    );
    assert.strictEqual(stopBad.json?.error?.code, "usage");

    const stillRunning = runC80(["status", "--root", repoRoot, "--json"], { cwd: repoRoot, runtimeDir: rt });
    assert.strictEqual(
      stillRunning.json?.result?.running,
      true,
      `rejected 'c80 stop --lang rust' must NOT have stopped the running daemon`,
    );
  } finally {
    stopDaemon(rt, repoRoot);
  }
});

// ---------------------------------------------------------------------------
// P3-F7: src/cli/commands/shape.ts returns not-found instead of unsupported-language for --lang csharp / bogus
// ---------------------------------------------------------------------------

test("P3-F7: c80 shape --lang csharp (in a C# project) and --lang bogus return error.code='unsupported-language'", () => {
  const csDir = mkTmpDir("c80p3adv-cs-");
  initGitRepo(csDir);
  fs.writeFileSync(path.join(csDir, "App.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
  fs.writeFileSync(path.join(csDir, "Foo.cs"), "public class Foo { public int X { get; set; } }\n");
  const rt = mkRuntimeDir("c80p3adv-csrt-");

  try {
    const csLang = runC80(["shape", "Foo", "--lang", "csharp", "--json"], { cwd: csDir, runtimeDir: rt });
    assert.strictEqual(csLang.status, 2);
    assert.strictEqual(
      csLang.json?.error?.code,
      "unsupported-language",
      `--lang csharp must return unsupported-language (matching --file Foo.cs), got ${JSON.stringify(csLang.json?.error)}`,
    );

    const bogusLang = runC80(["shape", "Foo", "--lang", "bogus", "--json"], { cwd: csDir, runtimeDir: rt });
    assert.strictEqual(bogusLang.status, 2);
    assert.strictEqual(
      bogusLang.json?.error?.code,
      "unsupported-language",
      `--lang bogus must return unsupported-language, got ${JSON.stringify(bogusLang.json?.error)}`,
    );
  } finally {
    stopDaemon(rt, csDir);
  }
});

// ---------------------------------------------------------------------------
// P3-F8: src/cli/commands/shape.ts --file on marker-less project falls back to cwdRoot instead of target repo/dir
// ---------------------------------------------------------------------------

test("P3-F8: c80 shape --file on a marker-less Python repo works when invoked from an unrelated cwd", () => {
  const pyRepo = mkTmpDir("c80p3adv-pyrepo-");
  initGitRepo(pyRepo);
  const pyFile = path.join(pyRepo, "app.py");
  fs.writeFileSync(pyFile, "class PyModel:\n    value: int\n    label: str\n");
  const otherCwd = mkTmpDir("c80p3adv-pyother-");
  const rt = mkRuntimeDir("c80p3adv-pyrt-");

  try {
    const res = runC80(["shape", "PyModel", "--file", pyFile, "--json"], {
      cwd: otherCwd,
      runtimeDir: rt,
      timeout: 60000,
    });
    assert.strictEqual(
      res.status,
      0,
      `shape PyModel --file ${pyFile} from unrelated cwd ${otherCwd} must succeed; got exit ${res.status} stdout=${res.stdout} stderr=${res.stderr}`,
    );
    assert.strictEqual(res.json?.ok, true);
    assert.strictEqual(res.json?.result?.typeName, "PyModel");
    assert.strictEqual(res.json?.meta?.projectRoot, pyRepo);
  } finally {
    stopDaemon(rt, pyRepo);
    stopDaemon(rt, otherCwd);
  }
});
