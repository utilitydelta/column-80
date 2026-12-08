"use strict";

// Blind Oracle contract tests for session-v80 Phase 3:
//   1. `c80 shape` failure meta.workspaceRoot (not-found + warming from package subdir)
//   2. `c80` CLI flag parsing (`--help`/`-h`, `--flag=value`, empty/bad values, `--file`+`--lang` conflict)
//   3. `scripts/c80-bench.mjs` (isolated C80_RUNTIME_DIR + c80d reaping for shape/verify --remediate,
//      and treating verify exit 1 verdict="errors" as a valid measured run)
//   4. `scripts/check-cli-isolation.mjs` (bare `import "vscode"`, `/// <reference types="vscode" />`,
//      no comment false positives, real tree clean)
//   5. Hygiene (no phase/session scaffolding comments in CLI files) & concurrent C# `c80 verify` SARIF check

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

function mkTmpDir(prefix = "c80v80p3-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80p3-rt-") {
  const dir = mkTmpDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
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

function runC80Async(args, { cwd = REPO, runtimeDir, envExtra = {}, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...envExtra };
    if (runtimeDir !== undefined) {
      env.C80_RUNTIME_DIR = runtimeDir;
    }
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout);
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
      let json = null;
      const trimmed = stdout.trim();
      if (trimmed.startsWith("{")) {
        try {
          json = JSON.parse(trimmed);
        } catch {
          json = null;
        }
      }
      resolve({ status, signal, stdout, stderr, json, timedOut });
    });
  });
}

function stopDaemon(runtimeDir, root) {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return;
  try {
    // Always use space-separated flags in cleanup so red pre-fix runs still reap c80d cleanly.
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

function stopDaemonsUnder(parentDir, root) {
  if (!parentDir || !fs.existsSync(parentDir)) return;
  stopDaemon(parentDir, root);
  try {
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        stopDaemon(path.join(parentDir, entry.name), root);
      }
    }
  } catch {
    // best-effort cleanup
  }
}

function createNestedTsMonorepoFixture() {
  const repoRoot = mkTmpDir("c80p3-mono-");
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
  fs.writeFileSync(
    modelFile,
    [
      "export interface Widget {",
      "  readonly id: number;",
      "  label: string;",
      "}",
      "",
    ].join("\n"),
  );
  return { repoRoot, pkgDir, modelFile };
}

function createCleanTsFixture() {
  const fixtureRoot = mkTmpDir("c80p3-ts-ok-");
  initGitRepo(fixtureRoot);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(fixtureRoot, "node_modules"), "dir");
  const srcDir = path.join(fixtureRoot, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(
    path.join(fixtureRoot, "tsconfig.json"),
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
  const cleanFile = path.join(srcDir, "model.ts");
  fs.writeFileSync(
    cleanFile,
    [
      "export interface Alpha {",
      "  readonly count: number;",
      "  title: string;",
      "  describe(): string;",
      "}",
      "",
      "export function makeAlpha(count: number, title: string): Alpha {",
      "  return { count, title, describe: () => `${title}:${count}` };",
      "}",
      "",
    ].join("\n"),
  );
  const readmeFile = path.join(fixtureRoot, "README.md");
  fs.writeFileSync(readmeFile, "# fixture\n");
  return { fixtureRoot, cleanFile, readmeFile };
}

function createBrokenTsFixture() {
  const { fixtureRoot, cleanFile, readmeFile } = createCleanTsFixture();
  const brokenFile = path.join(fixtureRoot, "src", "broken.ts");
  fs.writeFileSync(
    brokenFile,
    [
      'import { makeAlpha } from "./model";',
      "",
      "export function bad(): string {",
      '  const a = makeAlpha(1, "ok");',
      "  return a.nonExistentMember();",
      "}",
      "",
    ].join("\n"),
  );
  return { fixtureRoot, cleanFile, brokenFile, readmeFile };
}

function assertStatsObject(statsObj, label) {
  assert.ok(statsObj && typeof statsObj === "object", `${label} must be a non-null stats object`);
  for (const key of ["min", "p50", "p95", "max"]) {
    assert.strictEqual(
      typeof statsObj[key],
      "number",
      `${label}.${key} must be a number, got ${typeof statsObj[key]}`,
    );
    assert.ok(Number.isFinite(statsObj[key]), `${label}.${key} must be finite`);
  }
}

test.after(() => {
  for (const dir of scratch) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. `c80 shape` failure meta.workspaceRoot
// ---------------------------------------------------------------------------

test("1a. c80 shape not-found from a package subdir reports repo workspaceRoot (not nested package root)", () => {
  const { repoRoot, pkgDir, modelFile } = createNestedTsMonorepoFixture();
  const rt = mkRuntimeDir();
  try {
    // Sanity check: success path proves fixture distinguishes repo workspaceRoot from package projectRoot.
    const okRes = runC80(["shape", "Widget", "--file", modelFile, "--json"], {
      cwd: pkgDir,
      runtimeDir: rt,
    });
    assert.strictEqual(okRes.status, 0, `expected shape Widget to succeed: ${okRes.stdout} ${okRes.stderr}`);
    assert.ok(okRes.json && okRes.json.ok === true);
    assert.strictEqual(okRes.json.meta.workspaceRoot, repoRoot);
    assert.strictEqual(okRes.json.meta.projectRoot, pkgDir);
    assert.notStrictEqual(repoRoot, pkgDir);

    // Failure path 1: not-found via --file
    const nfFile = runC80(["shape", "NoSuchTypeXYZ", "--file", modelFile, "--json"], {
      cwd: pkgDir,
      runtimeDir: rt,
    });
    assert.strictEqual(nfFile.status, 2, `expected exit 2 on not-found: ${nfFile.stdout} ${nfFile.stderr}`);
    assert.ok(nfFile.json, `expected JSON envelope on stdout, got: ${nfFile.stdout}`);
    assert.strictEqual(nfFile.json.ok, false);
    assert.strictEqual(nfFile.json.command, "shape");
    assert.strictEqual(nfFile.json.error?.code, "not-found");
    assert.strictEqual(
      nfFile.json.meta?.workspaceRoot,
      repoRoot,
      `not-found (--file) meta.workspaceRoot must be repoRoot (${repoRoot}), not package root (${pkgDir})`,
    );

    // Failure path 2: not-found via --lang from package subdir
    const nfLang = runC80(["shape", "NoSuchTypeXYZ", "--lang", "typescript", "--json"], {
      cwd: pkgDir,
      runtimeDir: rt,
    });
    assert.strictEqual(nfLang.status, 2, `expected exit 2 on not-found: ${nfLang.stdout} ${nfLang.stderr}`);
    assert.ok(nfLang.json, `expected JSON envelope on stdout, got: ${nfLang.stdout}`);
    assert.strictEqual(nfLang.json.ok, false);
    assert.strictEqual(nfLang.json.command, "shape");
    assert.strictEqual(nfLang.json.error?.code, "not-found");
    assert.strictEqual(
      nfLang.json.meta?.workspaceRoot,
      repoRoot,
      `not-found (--lang) meta.workspaceRoot must be repoRoot (${repoRoot}), not package root (${pkgDir})`,
    );
  } finally {
    stopDaemon(rt, repoRoot);
  }
});

test("1b. c80 shape warming (--no-wait) from a package subdir reports repo workspaceRoot (not nested package root)", () => {
  const { repoRoot, pkgDir, modelFile } = createNestedTsMonorepoFixture();
  const rt = mkRuntimeDir();
  try {
    // Cold daemon + --no-wait must hit warming refusal on first TS worker startup.
    const res = runC80(["shape", "Widget", "--file", modelFile, "--no-wait", "--json"], {
      cwd: pkgDir,
      runtimeDir: rt,
    });
    assert.strictEqual(res.status, 2, `expected exit 2 warming refusal on cold --no-wait: ${res.stdout} ${res.stderr}`);
    assert.ok(res.json, `expected JSON envelope on stdout, got: ${res.stdout}`);
    assert.strictEqual(res.json.ok, false);
    assert.strictEqual(res.json.command, "shape");
    assert.strictEqual(
      res.json.error?.code,
      "warming",
      `expected error.code="warming" to verify warming branch, got: ${JSON.stringify(res.json)}`,
    );
    assert.strictEqual(
      res.json.meta?.workspaceRoot,
      repoRoot,
      `warming meta.workspaceRoot must be repoRoot (${repoRoot}), not package root (${pkgDir})`,
    );
  } finally {
    stopDaemon(rt, repoRoot);
  }
});

// ---------------------------------------------------------------------------
// 2. `c80` CLI flag parsing & `--help` / `-h`
// ---------------------------------------------------------------------------

test("2a. c80 --help and -h (top-level and every subcommand) print usage, exit 0, and spawn no daemon", () => {
  const rt = mkRuntimeDir();
  const cases = [
    { name: "top-level --help", args: ["--help"], expectMatch: /\bverify\b[\s\S]*\bshape\b[\s\S]*\bwarm\b/ },
    { name: "top-level -h", args: ["-h"], expectMatch: /\bverify\b[\s\S]*\bshape\b[\s\S]*\bwarm\b/ },
    { name: "verify --help", args: ["verify", "--help"], expectMatch: /\bverify\b/ },
    { name: "verify -h", args: ["verify", "-h"], expectMatch: /\bverify\b/ },
    { name: "shape --help", args: ["shape", "--help"], expectMatch: /\bshape\b/ },
    { name: "shape -h", args: ["shape", "-h"], expectMatch: /\bshape\b/ },
    { name: "warm --help", args: ["warm", "--help"], expectMatch: /\bwarm\b/ },
    { name: "warm -h", args: ["warm", "-h"], expectMatch: /\bwarm\b/ },
    { name: "status --help", args: ["status", "--help"], expectMatch: /\bstatus\b/ },
    { name: "status -h", args: ["status", "-h"], expectMatch: /\bstatus\b/ },
    { name: "stop --help", args: ["stop", "--help"], expectMatch: /\bstop\b/ },
    { name: "stop -h", args: ["stop", "-h"], expectMatch: /\bstop\b/ },
  ];

  for (const row of cases) {
    const res = runC80(row.args, { cwd: REPO, runtimeDir: rt });
    const output = `${res.stdout || ""}\n${res.stderr || ""}`;
    assert.strictEqual(
      res.status,
      0,
      `[${row.name}] must exit 0, got ${res.status}; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`,
    );
    assert.match(output, /\bc80\b/, `[${row.name}] usage output must mention c80`);
    assert.match(output, row.expectMatch, `[${row.name}] usage output missing expected command description`);
  }

  assert.deepStrictEqual(
    fs.readdirSync(rt),
    [],
    "help invocations must never spawn a daemon or write into C80_RUNTIME_DIR",
  );
});

test("2b. --flag=value syntax works uniformly across status, warm, shape, verify, and stop", () => {
  const { fixtureRoot, cleanFile } = createCleanTsFixture();
  const broken = createBrokenTsFixture();
  const otherCwd = mkTmpDir("c80p3-othercwd-");
  const rt = mkRuntimeDir();

  try {
    // status --root=<dir> from a different cwd proves --root= is actually honored
    const st0 = runC80([`status`, `--root=${fixtureRoot}`, `--json`], { cwd: otherCwd, runtimeDir: rt });
    assert.strictEqual(st0.status, 0, `status --root= failed: ${st0.stdout} ${st0.stderr}`);
    assert.strictEqual(st0.json?.ok, true);
    assert.strictEqual(st0.json?.command, "status");
    assert.strictEqual(st0.json?.result?.running, false);
    assert.strictEqual(st0.json?.meta?.workspaceRoot, fixtureRoot);

    // warm --root=<dir> --lang=<id>
    const warm = runC80([`warm`, `--root=${fixtureRoot}`, `--lang=typescript`, `--json`], {
      cwd: otherCwd,
      runtimeDir: rt,
    });
    assert.strictEqual(warm.status, 0, `warm --root= --lang= failed: ${warm.stdout} ${warm.stderr}`);
    assert.strictEqual(warm.json?.ok, true);
    assert.strictEqual(warm.json?.command, "warm");
    assert.strictEqual(typeof warm.json?.result?.pid, "number");
    assert.strictEqual(warm.json?.meta?.workspaceRoot, fixtureRoot);

    // status --root=<dir> now shows running: true
    const st1 = runC80([`status`, `--root=${fixtureRoot}`, `--json`], { cwd: otherCwd, runtimeDir: rt });
    assert.strictEqual(st1.status, 0, `status --root= (running) failed: ${st1.stdout} ${st1.stderr}`);
    assert.strictEqual(st1.json?.result?.running, true);
    assert.strictEqual(st1.json?.meta?.workspaceRoot, fixtureRoot);

    // shape <Type> --file=<path> --budget=<n> --wait-ready=<ms>
    const shFile = runC80(
      ["shape", "Alpha", `--file=${cleanFile}`, "--budget=200", "--wait-ready=15000", "--json"],
      { cwd: otherCwd, runtimeDir: rt },
    );
    assert.strictEqual(shFile.status, 0, `shape --file= --budget= --wait-ready= failed: ${shFile.stdout} ${shFile.stderr}`);
    assert.strictEqual(shFile.json?.ok, true);
    assert.strictEqual(shFile.json?.command, "shape");
    assert.strictEqual(shFile.json?.result?.typeName, "Alpha");
    assert.strictEqual(shFile.json?.result?.languageId, "typescript");
    assert.match(shFile.json?.result?.block || "", /Alpha/);

    // shape <Type> --lang=<id> --budget=<n>
    const shLang = runC80(
      ["shape", "Alpha", "--lang=typescript", "--budget=200", "--wait-ready=15000", "--json"],
      { cwd: fixtureRoot, runtimeDir: rt },
    );
    assert.strictEqual(shLang.status, 0, `shape --lang= --budget= failed: ${shLang.stdout} ${shLang.stderr}`);
    assert.strictEqual(shLang.json?.ok, true);
    assert.strictEqual(shLang.json?.command, "shape");
    assert.strictEqual(shLang.json?.result?.typeName, "Alpha");
    assert.strictEqual(shLang.json?.result?.languageId, "typescript");

    // verify <file> --wait-ready=<ms> (clean)
    const verClean = runC80(["verify", cleanFile, "--wait-ready=5000", "--json"], {
      cwd: otherCwd,
      runtimeDir: rt,
    });
    assert.strictEqual(verClean.status, 0, `verify --wait-ready= (clean) failed: ${verClean.stdout} ${verClean.stderr}`);
    assert.strictEqual(verClean.json?.ok, true);
    assert.strictEqual(verClean.json?.command, "verify");
    assert.strictEqual(verClean.json?.result?.verdict, "clean");

    // verify <file> --remediate --wait-ready=<ms> (errors)
    const verErr = runC80(["verify", broken.brokenFile, "--remediate", "--wait-ready=15000", "--json"], {
      cwd: otherCwd,
      runtimeDir: rt,
    });
    assert.strictEqual(verErr.status, 1, `verify --remediate --wait-ready= expected exit 1: ${verErr.stdout} ${verErr.stderr}`);
    assert.strictEqual(verErr.json?.ok, true);
    assert.strictEqual(verErr.json?.command, "verify");
    assert.strictEqual(verErr.json?.result?.verdict, "errors");

    // stop --root=<dir> from otherCwd
    const stop = runC80([`stop`, `--root=${fixtureRoot}`, `--json`], { cwd: otherCwd, runtimeDir: rt });
    assert.strictEqual(stop.status, 0, `stop --root= failed: ${stop.stdout} ${stop.stderr}`);
    assert.strictEqual(stop.json?.ok, true);
    assert.strictEqual(stop.json?.command, "stop");
    assert.strictEqual(stop.json?.meta?.workspaceRoot, fixtureRoot);

    // confirm daemon is stopped
    const st2 = runC80(["status", "--root", fixtureRoot, "--json"], { cwd: otherCwd, runtimeDir: rt });
    assert.strictEqual(st2.status, 0);
    assert.strictEqual(st2.json?.result?.running, false);
  } finally {
    stopDaemon(rt, fixtureRoot);
    stopDaemon(rt, broken.fixtureRoot);
  }
});

test("2c. empty --flag= values and non-numeric --budget=/--wait-ready= refuse with exit 2 and error.code='usage'", () => {
  const { fixtureRoot, cleanFile } = createCleanTsFixture();
  const rt = mkRuntimeDir();

  const cases = [
    { name: "status --root=", args: ["status", "--root=", "--json"] },
    { name: "warm --root=", args: ["warm", "--root=", "--json"] },
    { name: "warm --lang=", args: ["warm", "--lang=", "--json"] },
    { name: "stop --root=", args: ["stop", "--root=", "--json"] },
    { name: "shape --file=", args: ["shape", "Alpha", "--file=", "--json"] },
    { name: "shape --lang=", args: ["shape", "Alpha", "--lang=", "--json"] },
    { name: "shape --budget=", args: ["shape", "Alpha", "--file", cleanFile, "--budget=", "--json"] },
    { name: "shape --budget=abc", args: ["shape", "Alpha", "--file", cleanFile, "--budget=abc", "--json"] },
    { name: "shape --wait-ready=", args: ["shape", "Alpha", "--file", cleanFile, "--wait-ready=", "--json"] },
    { name: "shape --wait-ready=abc", args: ["shape", "Alpha", "--file", cleanFile, "--wait-ready=abc", "--json"] },
    { name: "verify --wait-ready=", args: ["verify", cleanFile, "--wait-ready=", "--json"] },
    { name: "verify --wait-ready=abc", args: ["verify", cleanFile, "--wait-ready=abc", "--json"] },
  ];

  try {
    for (const row of cases) {
      const res = runC80(row.args, { cwd: fixtureRoot, runtimeDir: rt });
      assert.strictEqual(
        res.status,
        2,
        `[${row.name}] must exit 2, got ${res.status}; stdout=${res.stdout} stderr=${res.stderr}`,
      );
      assert.ok(res.json, `[${row.name}] must emit JSON envelope on stdout; got: ${res.stdout}`);
      assert.strictEqual(res.json.ok, false, `[${row.name}] ok must be false`);
      assert.strictEqual(
        res.json.error?.code,
        "usage",
        `[${row.name}] error.code must be "usage", got ${JSON.stringify(res.json.error)}`,
      );
    }

    assert.deepStrictEqual(
      fs.readdirSync(rt),
      [],
      "rejected usage invocations must not spawn a daemon in C80_RUNTIME_DIR",
    );
  } finally {
    stopDaemon(rt, fixtureRoot);
  }
});

test("2d. c80 shape rejects conflicting --file + --lang with exit 2 usage, and handles agreeing --file + --lang cleanly", () => {
  const { fixtureRoot, cleanFile } = createCleanTsFixture();
  const rt = mkRuntimeDir();

  try {
    const conflicts = [
      { name: "space-separated ts file + rust lang", args: ["shape", "Alpha", "--file", cleanFile, "--lang", "rust", "--json"] },
      { name: "equals-joined ts file + rust lang", args: ["shape", "Alpha", `--file=${cleanFile}`, "--lang=rust", "--json"] },
      { name: "reversed order python lang + ts file", args: ["shape", "Alpha", "--lang", "python", "--file", cleanFile, "--json"] },
    ];

    for (const row of conflicts) {
      const res = runC80(row.args, { cwd: fixtureRoot, runtimeDir: rt });
      assert.strictEqual(
        res.status,
        2,
        `[${row.name}] must exit 2, got ${res.status}; stdout=${res.stdout} stderr=${res.stderr}`,
      );
      assert.ok(res.json, `[${row.name}] must emit JSON envelope; got: ${res.stdout}`);
      assert.strictEqual(res.json.ok, false);
      assert.strictEqual(res.json.command, "shape");
      assert.strictEqual(
        res.json.error?.code,
        "usage",
        `[${row.name}] error.code must be "usage", got ${JSON.stringify(res.json.error)}`,
      );
    }

    // Goal allows either validating agreement (succeeding) OR enforcing mutual exclusion (exit 2 usage).
    // It must never silently ignore --lang or crash/not-found.
    const agreeCases = [
      { name: "agreeing space-separated", args: ["shape", "Alpha", "--file", cleanFile, "--lang", "typescript", "--json"] },
      { name: "agreeing equals-joined", args: ["shape", "Alpha", `--file=${cleanFile}`, "--lang=typescript", "--json"] },
    ];
    for (const row of agreeCases) {
      const res = runC80(row.args, { cwd: fixtureRoot, runtimeDir: rt });
      assert.ok(res.json, `[${row.name}] must emit JSON envelope; got: ${res.stdout}`);
      if (res.status === 0) {
        assert.strictEqual(res.json.ok, true);
        assert.strictEqual(res.json.result?.typeName, "Alpha");
        assert.strictEqual(res.json.result?.languageId, "typescript");
      } else {
        assert.strictEqual(
          res.status,
          2,
          `[${row.name}] must either succeed (0) or refuse as mutually exclusive (2), got ${res.status}`,
        );
        assert.strictEqual(res.json.error?.code, "usage");
      }
    }
  } finally {
    stopDaemon(rt, fixtureRoot);
  }
});

// ---------------------------------------------------------------------------
// 3. `scripts/c80-bench.mjs`
// ---------------------------------------------------------------------------

function runBench(args, { envExtra = {}, timeout = 60000 } = {}) {
  const res = spawnSync(process.execPath, [BENCH_SCRIPT, ...args], {
    cwd: REPO,
    env: { ...process.env, ...envExtra },
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  let summary = null;
  const trimmed = (res.stdout || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      summary = JSON.parse(trimmed);
    } catch {
      summary = null;
    }
  }
  return { ...res, summary };
}

test("3a. scripts/c80-bench.mjs treats verify clean (exit 0) and verify errors (exit 1) as succeeded, and refusal (exit 2) as failed", () => {
  const clean = createCleanTsFixture();
  const broken = createBrokenTsFixture();
  const sentinelRt = mkRuntimeDir("c80p3-sent-");

  try {
    // Clean verify (exit 0)
    const cleanRes = runBench(["--runs", "2", "--", "verify", clean.cleanFile, "--json"], {
      envExtra: { C80_RUNTIME_DIR: sentinelRt },
    });
    assert.strictEqual(cleanRes.status, 0, `bench clean verify failed: ${cleanRes.stdout} ${cleanRes.stderr}`);
    assert.ok(cleanRes.summary, `expected JSON summary from bench`);
    assert.strictEqual(cleanRes.summary.succeeded, true);
    assert.strictEqual(cleanRes.summary.records.length, 2);
    assert.ok(cleanRes.summary.records.every((r) => r.status === 0 && r.verdict === "clean"));
    assertStatsObject(cleanRes.summary.stats.all.wallMs, "clean.stats.all.wallMs");
    assertStatsObject(cleanRes.summary.stats.all.queryMs, "clean.stats.all.queryMs");

    // Compiler-error verify (exit 1, verdict="errors") MUST be a valid measured run (succeeded: true, exit 0)
    const errRes = runBench(["--runs", "2", "--", "verify", broken.brokenFile, "--json"], {
      envExtra: { C80_RUNTIME_DIR: sentinelRt },
    });
    assert.strictEqual(
      errRes.status,
      0,
      `bench verify on error file must exit 0 (valid measured run), got ${errRes.status}; stderr=${errRes.stderr}`,
    );
    assert.ok(errRes.summary, `expected JSON summary from bench`);
    assert.strictEqual(
      errRes.summary.succeeded,
      true,
      `bench verify exit 1 (verdict="errors") must report succeeded=true, got ${JSON.stringify(errRes.summary.statuses)}`,
    );
    assert.strictEqual(errRes.summary.records.length, 2);
    assert.ok(
      errRes.summary.records.every((r) => r.status === 1 && r.verdict === "errors"),
      `every record must capture status=1 and verdict="errors": ${JSON.stringify(errRes.summary.records)}`,
    );
    assertStatsObject(errRes.summary.stats.all.wallMs, "errors.stats.all.wallMs");
    assertStatsObject(errRes.summary.stats.all.queryMs, "errors.stats.all.queryMs");
    assertStatsObject(errRes.summary.stats.hot.wallMs, "errors.stats.hot.wallMs");
    assertStatsObject(errRes.summary.stats.hot.queryMs, "errors.stats.hot.queryMs");

    // Refusal verify (exit 2, unsupported language) MUST remain succeeded: false, exit 1
    const refuseRes = runBench(["--runs", "1", "--", "verify", clean.readmeFile, "--json"], {
      envExtra: { C80_RUNTIME_DIR: sentinelRt },
    });
    assert.strictEqual(refuseRes.status, 1, `bench verify refusal (exit 2) must exit 1`);
    assert.ok(refuseRes.summary);
    assert.strictEqual(refuseRes.summary.succeeded, false);
    assert.strictEqual(refuseRes.summary.records[0].status, 2);
  } finally {
    stopDaemon(sentinelRt, clean.fixtureRoot);
    stopDaemon(sentinelRt, broken.fixtureRoot);
  }
});

test("3b. scripts/c80-bench.mjs isolates C80_RUNTIME_DIR and reaps c80d after `shape` runs", () => {
  const { fixtureRoot, cleanFile } = createCleanTsFixture();
  const sentinelRt = mkRuntimeDir("c80p3-sent-");
  const benchTmp = mkRuntimeDir("c80p3-btmp-");
  const explicitRt = mkRuntimeDir("c80p3-ert-");

  try {
    // Subcase i: without --runtime-dir, bench must isolate C80_RUNTIME_DIR (never touch sentinelRt) and clean up
    const autoRes = runBench(
      ["--runs", "2", "--root", fixtureRoot, "--", "shape", "Alpha", "--file", cleanFile, "--json"],
      { envExtra: { C80_RUNTIME_DIR: sentinelRt, TMPDIR: benchTmp } },
    );
    assert.strictEqual(autoRes.status, 0, `bench shape (auto) failed: ${autoRes.stdout} ${autoRes.stderr}`);
    assert.ok(autoRes.summary);
    assert.strictEqual(autoRes.summary.succeeded, true);
    assert.ok(autoRes.summary.records.every((r) => r.status === 0));
    assertStatsObject(autoRes.summary.stats.all.wallMs, "shape.stats.all.wallMs");
    assertStatsObject(autoRes.summary.stats.all.queryMs, "shape.stats.all.queryMs");

    assert.deepStrictEqual(
      fs.readdirSync(sentinelRt),
      [],
      `bench shape must NOT touch caller's C80_RUNTIME_DIR (${sentinelRt})`,
    );
    const sentinelStatus = runC80(["status", "--root", fixtureRoot, "--json"], { runtimeDir: sentinelRt });
    assert.strictEqual(sentinelStatus.json?.result?.running, false);

    const leftoverBenchDirs = fs.readdirSync(benchTmp).filter((n) => n.startsWith("c80bench-rt-"));
    assert.deepStrictEqual(
      leftoverBenchDirs,
      [],
      `bench shape must reap and remove its private runtime dir under TMPDIR; found: ${leftoverBenchDirs.join(", ")}`,
    );

    // Subcase ii: with explicit --runtime-dir, bench must stop/reap c80d in that runtime dir afterward
    const explicitRes = runBench(
      [
        "--runs",
        "2",
        "--runtime-dir",
        explicitRt,
        "--root",
        fixtureRoot,
        "--",
        "shape",
        "Alpha",
        "--file",
        cleanFile,
        "--json",
      ],
      { envExtra: { C80_RUNTIME_DIR: sentinelRt } },
    );
    assert.strictEqual(explicitRes.status, 0, `bench shape (explicit rt) failed: ${explicitRes.stdout} ${explicitRes.stderr}`);
    assert.strictEqual(explicitRes.summary?.succeeded, true);

    const explicitStatus = runC80(["status", "--root", fixtureRoot, "--json"], { runtimeDir: explicitRt });
    assert.strictEqual(explicitStatus.status, 0);
    assert.strictEqual(
      explicitStatus.json?.result?.running,
      false,
      `bench shape must stop/reap c80d in its runtime dir; status=${JSON.stringify(explicitStatus.json)}`,
    );
  } finally {
    stopDaemon(sentinelRt, fixtureRoot);
    stopDaemon(explicitRt, fixtureRoot);
    stopDaemonsUnder(benchTmp, fixtureRoot);
  }
});

test("3c. scripts/c80-bench.mjs isolates C80_RUNTIME_DIR, reaps c80d, and reports succeeded=true for `verify --remediate` on error file", () => {
  const { fixtureRoot, brokenFile } = createBrokenTsFixture();
  const sentinelRt = mkRuntimeDir("c80p3-sent-");
  const benchTmp = mkRuntimeDir("c80p3-btmp-");
  const explicitRt = mkRuntimeDir("c80p3-ert-");

  try {
    // Subcase i: without --runtime-dir, bench must isolate C80_RUNTIME_DIR, treat exit 1 errors as succeeded, and clean up
    const autoRes = runBench(
      ["--runs", "2", "--root", fixtureRoot, "--", "verify", brokenFile, "--remediate", "--json"],
      { envExtra: { C80_RUNTIME_DIR: sentinelRt, TMPDIR: benchTmp } },
    );
    assert.strictEqual(
      autoRes.status,
      0,
      `bench verify --remediate on error file must exit 0, got ${autoRes.status}; stderr=${autoRes.stderr}`,
    );
    assert.ok(autoRes.summary);
    assert.strictEqual(
      autoRes.summary.succeeded,
      true,
      `bench verify --remediate exit 1 (verdict="errors") must report succeeded=true`,
    );
    assert.ok(
      autoRes.summary.records.every((r) => r.status === 1 && r.verdict === "errors"),
      `records must reflect status=1 and verdict="errors": ${JSON.stringify(autoRes.summary.records)}`,
    );
    assertStatsObject(autoRes.summary.stats.all.wallMs, "remediate.stats.all.wallMs");
    assertStatsObject(autoRes.summary.stats.all.queryMs, "remediate.stats.all.queryMs");
    assertStatsObject(autoRes.summary.stats.hot.wallMs, "remediate.stats.hot.wallMs");

    assert.deepStrictEqual(
      fs.readdirSync(sentinelRt),
      [],
      `bench verify --remediate must NOT touch caller's C80_RUNTIME_DIR (${sentinelRt})`,
    );
    const leftoverBenchDirs = fs.readdirSync(benchTmp).filter((n) => n.startsWith("c80bench-rt-"));
    assert.deepStrictEqual(
      leftoverBenchDirs,
      [],
      `bench verify --remediate must reap and remove its private runtime dir under TMPDIR; found: ${leftoverBenchDirs.join(", ")}`,
    );

    // Subcase ii: with explicit --runtime-dir, bench must reap c80d afterward
    const explicitRes = runBench(
      [
        "--runs",
        "2",
        "--runtime-dir",
        explicitRt,
        "--root",
        fixtureRoot,
        "--",
        "verify",
        brokenFile,
        "--remediate",
        "--json",
      ],
      { envExtra: { C80_RUNTIME_DIR: sentinelRt } },
    );
    assert.strictEqual(explicitRes.status, 0, `bench verify --remediate (explicit rt) failed: ${explicitRes.stderr}`);
    assert.strictEqual(explicitRes.summary?.succeeded, true);

    const explicitStatus = runC80(["status", "--root", fixtureRoot, "--json"], { runtimeDir: explicitRt });
    assert.strictEqual(explicitStatus.status, 0);
    assert.strictEqual(
      explicitStatus.json?.result?.running,
      false,
      `bench verify --remediate must stop/reap c80d in its runtime dir; status=${JSON.stringify(explicitStatus.json)}`,
    );
  } finally {
    stopDaemon(sentinelRt, fixtureRoot);
    stopDaemon(explicitRt, fixtureRoot);
    stopDaemonsUnder(benchTmp, fixtureRoot);
  }
});

// ---------------------------------------------------------------------------
// 4. `scripts/check-cli-isolation.mjs`
// ---------------------------------------------------------------------------

test("4a. check-cli-isolation catches bare side-effect import and triple-slash reference to vscode", () => {
  const violations = [
    { name: 'bare import "vscode";', code: 'import "vscode";\nexport const x = 1;\n' },
    { name: "bare import 'vscode';", code: "import 'vscode';\nexport const x = 1;\n" },
    { name: 'bare import   "vscode" (no semicolon)', code: 'import   "vscode"\nexport const x = 1;\n' },
    { name: '/// <reference types="vscode" />', code: '/// <reference types="vscode" />\nexport const x = 1;\n' },
    { name: "/// <reference types='vscode' />", code: "/// <reference types='vscode' />\nexport const x = 1;\n" },
    { name: '/// <reference types="vscode"/> (compact)', code: '/// <reference types="vscode"/>\nexport const x = 1;\n' },
    { name: 'type-only import regression', code: 'import type { Uri } from "vscode";\nexport type U = Uri;\n' },
    { name: 'require("vscode") regression', code: 'const v = require("vscode");\nexport default v;\n' },
  ];

  for (const row of violations) {
    const dir = mkTmpDir("c80p3-iso-bad-");
    const file = path.join(dir, "bad.ts");
    fs.writeFileSync(file, row.code);
    const res = spawnSync(process.execPath, [ISOLATION_SCRIPT, dir], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(
      res.status,
      1,
      `[${row.name}] isolation guard must fail with exit 1; stdout=${res.stdout} stderr=${res.stderr}`,
    );
    assert.match(
      `${res.stdout}\n${res.stderr}`,
      /bad\.ts/,
      `[${row.name}] output must report bad.ts`,
    );
  }
});

test("4b. check-cli-isolation has no false positives on comments/strings and passes on real src/core + src/cli", () => {
  const cleanCases = [
    { name: "line comment mentioning bare import", code: '// never import "vscode" or import \'vscode\'\nexport const a = 1;\n' },
    { name: "block comment mentioning import and reference", code: '/* never import "vscode" or <reference types="vscode" /> */\nexport const b = 2;\n' },
    { name: "string literal mentioning vscode", code: 'export const note = "vscode must never be imported here";\n' },
  ];

  for (const row of cleanCases) {
    const dir = mkTmpDir("c80p3-iso-ok-");
    fs.writeFileSync(path.join(dir, "ok.ts"), row.code);
    const res = spawnSync(process.execPath, [ISOLATION_SCRIPT, dir], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(
      res.status,
      0,
      `[${row.name}] must pass with exit 0; stdout=${res.stdout} stderr=${res.stderr}`,
    );
  }

  const realRes = spawnSync(process.execPath, [ISOLATION_SCRIPT], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(
    realRes.status,
    0,
    `real src/core + src/cli tree must pass isolation check; stdout=${realRes.stdout} stderr=${realRes.stderr}`,
  );
});

// ---------------------------------------------------------------------------
// 5. Hygiene & multi-language C# `CsOracle` SARIF concurrency check
// ---------------------------------------------------------------------------

test("5a. hygiene: no leftover phase/session build-scaffolding comments in src/cli/*.ts, src/cli/commands/*.ts, esbuild.cli.mjs", () => {
  const targets = [path.join(REPO, "esbuild.cli.mjs")];
  for (const dir of [path.join(REPO, "src", "cli"), path.join(REPO, "src", "cli", "commands")]) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".ts")) {
        targets.push(path.join(dir, entry.name));
      }
    }
  }

  const scaffoldRe = /\b(?:phase\s+[123]|session\s+1)\b/i;
  const hits = [];
  for (const file of targets) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const rel = path.relative(REPO, file);
    for (let i = 0; i < lines.length; i++) {
      if (scaffoldRe.test(lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }

  assert.deepStrictEqual(
    hits,
    [],
    `Found leftover phase/session build-scaffolding text:\n${hits.join("\n")}`,
  );
});

function detectDotnetTfm() {
  const probe = spawnSync("dotnet", ["--list-sdks"], { encoding: "utf8", timeout: 10000 });
  if (probe.error || probe.status !== 0) return null;
  const majors = [];
  for (const line of (probe.stdout || "").split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\./);
    if (m) majors.push(Number(m[1]));
  }
  if (majors.length === 0) return null;
  if (majors.includes(8)) return "net8.0";
  return `net${majors[0]}.0`;
}

function createCsProject(prefix, projName, tfm, csFileName, csSource, csEnv) {
  const root = mkTmpDir(prefix);
  initGitRepo(root);
  fs.writeFileSync(
    path.join(root, "NuGet.Config"),
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      "<configuration>",
      "  <packageSources>",
      "    <clear />",
      "  </packageSources>",
      "</configuration>",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(root, `${projName}.csproj`),
    [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup>",
      "    <OutputType>Library</OutputType>",
      `    <TargetFramework>${tfm}</TargetFramework>`,
      "    <ImplicitUsings>disable</ImplicitUsings>",
      "    <Nullable>enable</Nullable>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n"),
  );
  const csFile = path.join(root, csFileName);
  fs.writeFileSync(csFile, csSource);
  // Pre-restore once so concurrent `dotnet build` calls exercise SARIF isolation rather than first-run restore races.
  const restore = spawnSync("dotnet", ["restore", "--nologo", "-v", "q"], {
    cwd: root,
    env: { ...process.env, ...csEnv },
    encoding: "utf8",
    timeout: 60000,
  });
  assert.strictEqual(
    restore.status,
    0,
    `dotnet restore failed for temp C# fixture: ${restore.stdout} ${restore.stderr}`,
  );
  return { root, csFile };
}

test("5b. two concurrent `c80 verify <csfile> --json` processes on a C# project do not collide on SARIF output", async (t) => {
  const tfm = detectDotnetTfm();
  if (!tfm) {
    t.skip("dotnet SDK not available on PATH");
    return;
  }

  const rt = mkRuntimeDir("c80p3-csrt-");
  const csHome = mkTmpDir("c80p3-cshome-");
  const csEnv = {
    HOME: csHome,
    DOTNET_CLI_HOME: csHome,
    NUGET_PACKAGES: path.join(csHome, "nuget-packages"),
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_NOLOGO: "1",
  };

  // Error project: both concurrent runs must parse their own SARIF diagnostics and return verdict="errors".
  const brokenProj = createCsProject(
    "c80p3-cs-err-",
    "BrokenSample",
    tfm,
    "Broken.cs",
    [
      "namespace BrokenSample;",
      "public class Broken",
      "{",
      '    public int Bad() => "not-an-int";',
      "}",
      "",
    ].join("\n"),
    csEnv,
  );

  // Clean project: both concurrent runs must complete cleanly and return verdict="clean".
  const cleanProj = createCsProject(
    "c80p3-cs-ok-",
    "CleanSample",
    tfm,
    "Clean.cs",
    [
      "namespace CleanSample;",
      "public class Clean",
      "{",
      "    public int Ok() => 42;",
      "}",
      "",
    ].join("\n"),
    csEnv,
  );

  try {
    const [errA, errB] = await Promise.all([
      runC80Async(["verify", brokenProj.csFile, "--json"], { cwd: brokenProj.root, runtimeDir: rt, envExtra: csEnv }),
      runC80Async(["verify", brokenProj.csFile, "--json"], { cwd: brokenProj.root, runtimeDir: rt, envExtra: csEnv }),
    ]);

    for (const [label, res] of [
      ["errA", errA],
      ["errB", errB],
    ]) {
      assert.strictEqual(res.timedOut, false, `[${label}] timed out`);
      assert.strictEqual(
        res.status,
        1,
        `[${label}] expected exit 1 (verdict="errors"), got ${res.status}; stdout=${res.stdout} stderr=${res.stderr}`,
      );
      assert.ok(res.json, `[${label}] must emit valid JSON envelope; got: ${res.stdout}`);
      assert.strictEqual(res.json.ok, true, `[${label}] ok must be true (verify completed with verdict="errors")`);
      assert.strictEqual(res.json.command, "verify");
      assert.strictEqual(res.json.result?.languageId, "csharp");
      assert.strictEqual(res.json.result?.verdict, "errors");
      assert.ok(
        Array.isArray(res.json.result?.diagnostics) && res.json.result.diagnostics.length >= 1,
        `[${label}] must contain >= 1 SARIF diagnostic; got: ${JSON.stringify(res.json.result?.diagnostics)}`,
      );
      assert.ok(
        res.json.result.diagnostics.some((d) => d.inTargetFile === true),
        `[${label}] must include at least one diagnostic with inTargetFile=true`,
      );
    }

    const [okA, okB] = await Promise.all([
      runC80Async(["verify", cleanProj.csFile, "--json"], { cwd: cleanProj.root, runtimeDir: rt, envExtra: csEnv }),
      runC80Async(["verify", cleanProj.csFile, "--json"], { cwd: cleanProj.root, runtimeDir: rt, envExtra: csEnv }),
    ]);

    for (const [label, res] of [
      ["okA", okA],
      ["okB", okB],
    ]) {
      assert.strictEqual(res.timedOut, false, `[${label}] timed out`);
      assert.strictEqual(
        res.status,
        0,
        `[${label}] expected exit 0 (verdict="clean"), got ${res.status}; stdout=${res.stdout} stderr=${res.stderr}`,
      );
      assert.ok(res.json, `[${label}] must emit valid JSON envelope; got: ${res.stdout}`);
      assert.strictEqual(res.json.ok, true, `[${label}] ok must be true`);
      assert.strictEqual(res.json.command, "verify");
      assert.strictEqual(res.json.result?.languageId, "csharp");
      assert.strictEqual(res.json.result?.verdict, "clean");
      assert.deepStrictEqual(res.json.result?.diagnostics, []);
    }
  } finally {
    stopDaemon(rt, brokenProj.root);
    stopDaemon(rt, cleanProj.root);
  }
});
