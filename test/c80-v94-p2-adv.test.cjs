"use strict";

// Adversarial Reviewer Tests for Session 4H (`c80` v0.7.2) Phase 2 (Sections 2A-2D).
//
// Part 1: Empirical failing reproducers for Phase 2 Loop 1 findings (P2-F1 .. P2-F9).
// Part 2: Adversarial corner-case verification controls across Sections 2A, 2B, 2C, and 2D.
//
// Run: SKIP_LIVE=1 node --test test/c80-v94-p2-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH ? `${NODE_BIN}${path.delimiter}${process.env.PATH}` : NODE_BIN;
const AGENT_ID = "v94-p2-l1-adv";

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

function hasBinary(name) {
  const dirs = String(PATH_WITH_BIN || "").split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, process.platform === "win32" ? `${name}.exe` : name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");
const IS_NON_ROOT_POSIX =
  process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0);

// Bundle CLI modules into a disposable temp dir (zero repo mutations).
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p2-adv-mod-"));
const bundleOutfile = path.join(bundleDir, "adv.cjs");
esbuild.buildSync({
  stdin: {
    contents: [
      'export * as addressing from "./src/cli/addressing";',
      'export * as bodyCore from "./src/cli/bodyCore";',
      'export * as callersCore from "./src/cli/callersCore";',
      'export * as findCore from "./src/cli/findCore";',
      'export * as importsSlice from "./src/cli/importsSlice";',
      'export * as outlineCore from "./src/cli/outlineCore";',
      'export * as refsCore from "./src/cli/refsCore";',
      'export * as shapeCore from "./src/cli/shapeCore";',
      'export * as bodyCmd from "./src/cli/commands/body";',
      'export * as outlineCmd from "./src/cli/commands/outline";',
      'export * as shapeCmd from "./src/cli/commands/shape";',
      'export * as verifyCmd from "./src/cli/commands/verify";',
    ].join("\n"),
    resolveDir: REPO_ROOT,
    loader: "ts",
  },
  bundle: true,
  outfile: bundleOutfile,
  format: "cjs",
  platform: "node",
});
const mod = require(bundleOutfile);

const activeSandboxes = new Set();
const trackedPids = new Set();
const tempDirs = new Set([bundleDir]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canon(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function mkTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p2-adv-${prefix}-`));
  tempDirs.add(dir);
  return fs.realpathSync(dir);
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
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function minimalTsConfig(include = ["src/**/*.ts"]) {
  return (
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          moduleResolution: "node",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include,
      },
      null,
      2,
    ) + "\n"
  );
}

function minimalCargoToml(name) {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;
}

function generateCargoLockOffline(manifestDir) {
  const res = spawnSync("cargo", ["generate-lockfile", "--offline"], {
    cwd: manifestDir,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(res.status, 0, `cargo generate-lockfile failed: ${res.stderr}`);
}

function buildCliEnv(runtimeDir, envExtra = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
  };
  for (const key of ACTOR_ENV_VARS) {
    delete env[key];
  }
  env.C80_AGENT_ID = AGENT_ID;
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: buildCliEnv(runtimeDir, envExtra),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        const trimmed = stdout.trim();
        try {
          json = JSON.parse(trimmed);
        } catch (err) {
          parseError = err;
        }
      }
      resolve({ status, signal, stdout, stderr, json, parseError });
    });
  });
}

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 10000 });
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0) {
        const state = stat.slice(close + 1).trimStart()[0];
        if (state === "Z" || state === "X") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function snapshotSandboxDaemons(sb) {
  const psEntries = listPsEntries();
  for (const e of psEntries) {
    if (e.pid === process.pid) continue;
    if (e.command.includes(sb.runtimeDir)) {
      if (e.command.includes("c80d")) sb.daemonPids.add(e.pid);
      else sb.childPids.add(e.pid);
      trackedPids.add(e.pid);
    }
  }
  const queue = [...sb.daemonPids];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const e of psEntries) {
      if (e.ppid === parent && !seen.has(e.pid) && e.pid !== process.pid) {
        seen.add(e.pid);
        sb.childPids.add(e.pid);
        trackedPids.add(e.pid);
        queue.push(e.pid);
      }
    }
  }
}

async function waitPidsExit(pids, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = [...pids].filter((pid) => pid !== process.pid && isPidAlive(pid));
    if (alive.length === 0) return [];
    await sleep(60);
  }
  return [...pids].filter((pid) => pid !== process.pid && isPidAlive(pid));
}

function createSandbox(prefix, files, opts = {}) {
  const { linkTs = false, rustLock = false } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p2-adv-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  initGitRepo(ws);
  if (files && Object.keys(files).length > 0) writeFiles(ws, files);
  if (linkTs) linkTypeScript(ws);
  if (rustLock) generateCargoLockOffline(ws);

  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    daemonPids: new Set(),
    childPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      const res = await runC80(args, {
        cwd: callOpts.cwd ?? this.ws,
        runtimeDir: this.runtimeDir,
        envExtra: callOpts.envExtra ?? {},
        timeoutMs: callOpts.timeoutMs ?? 120000,
      });
      snapshotSandboxDaemons(this);
      return res;
    },
    async cleanup({ bestEffort = false } = {}) {
      if (this.cleaned) return;
      this.cleaned = true;
      let survivors = [];
      try {
        snapshotSandboxDaemons(this);
        if (fs.existsSync(this.ws)) {
          await runC80(["stop", "--root", this.ws, "--json"], {
            cwd: this.ws,
            runtimeDir: this.runtimeDir,
            timeoutMs: 30000,
          }).catch(() => {});
        }
        const allPids = new Set([...this.daemonPids, ...this.childPids]);
        survivors = await waitPidsExit(allPids, 6000);
        for (const pid of survivors) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        if (survivors.length > 0) await waitPidsExit(survivors, 2000);
      } finally {
        fs.rmSync(this.baseDir, { recursive: true, force: true });
        activeSandboxes.delete(this);
      }
      if (!bestEffort) {
        assert.deepStrictEqual(survivors, [], `sandbox ${prefix} left surviving PIDs: ${survivors.join(", ")}`);
      }
    },
  };
  activeSandboxes.add(sb);
  return sb;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await sb.cleanup({ bestEffort: true }).catch(() => {});
  }
  const alive = await waitPidsExit(trackedPids, 3000);
  for (const pid of alive) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  assert.deepStrictEqual(alive, [], `orphan c80d/LSP PIDs survived teardown: ${alive.join(", ")}`);
});

// ===========================================================================
// PART 1: EMPIRICAL FAILING REPRODUCERS (P2-F1 .. P2-F9)
// ===========================================================================

test("P2-F1a [Section 2D]: multi-file Go verify must NOT skip GoOracle.fileCovered via projectCheckCache (false clean & hidden compile errors)", async (t) => {
  const ws = mkTempDir("f1a-go");
  writeFiles(ws, {
    "go.mod": "module example.com/demo\n\ngo 1.22\n",
    "covered.go": "package demo\n\nfunc Ok() int { return 1 }\n",
    "excluded_windows.go": "//go:build windows\n\npackage demo\n\nfunc WinOnly() int { return 2 }\n",
    "broken.go": "package demo\n\nfunc Bad() int { return nope }\n",
  });

  await t.test("forward [covered.go, excluded_windows.go] must fail-closed exit 2 (NOT clean/0)", async () => {
    let goListSpawnsA = 0;
    let goTestSpawnsA = 0;
    const runGoA = async (cmd) => {
      if (cmd.args[0] === "list") {
        goListSpawnsA += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Dir: ws,
            GoFiles: ["covered.go"],
            IgnoredGoFiles: ["excluded_windows.go"],
          }),
          stderr: "",
        };
      }
      goTestSpawnsA += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const forward = await mod.verifyCmd.runVerify({
      file: "covered.go",
      files: ["covered.go", "excluded_windows.go"],
      workspaceRoot: ws,
      root: ws,
      remediate: false,
      json: true,
      runCommand: runGoA,
    });
    assert.strictEqual(
      forward.exitCode,
      2,
      `P2-F1a forward [covered.go, excluded_windows.go] must fail-closed exit 2 (inapplicable); got exitCode=${forward.exitCode}, results=${JSON.stringify(forward.envelope.result)}`,
    );
    assert.strictEqual(forward.envelope.result.results[0].result.verdict, "clean");
    assert.strictEqual(forward.envelope.result.results[1].result.verdict, "inapplicable");
    assert.strictEqual(goListSpawnsA, 1, "go list coverage probe must still be deduplicated to 1 spawn");
    assert.strictEqual(goTestSpawnsA, 1, "go test -c must still be deduplicated to 1 spawn");
  });

  await t.test("reversed [excluded_windows.go, broken.go] must report broken.go compile errors (NOT cached inapplicable)", async () => {
    let goListSpawnsB = 0;
    let goTestSpawnsB = 0;
    const runGoB = async (cmd) => {
      if (cmd.args[0] === "list") {
        goListSpawnsB += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Dir: ws,
            GoFiles: ["covered.go", "broken.go"],
            IgnoredGoFiles: ["excluded_windows.go"],
          }),
          stderr: "",
        };
      }
      goTestSpawnsB += 1;
      return { exitCode: 1, stdout: "", stderr: "./broken.go:3:25: undefined: nope\n" };
    };

    const reversed = await mod.verifyCmd.runVerify({
      file: "excluded_windows.go",
      files: ["excluded_windows.go", "broken.go"],
      workspaceRoot: ws,
      root: ws,
      remediate: false,
      json: true,
      runCommand: runGoB,
    });
    assert.strictEqual(reversed.exitCode, 2, "inapplicable dominates errors -> exit 2");
    assert.strictEqual(reversed.envelope.result.results[0].result.verdict, "inapplicable");
    assert.strictEqual(
      reversed.envelope.result.results[1].result.verdict,
      "errors",
      `P2-F1a reversed [excluded_windows.go, broken.go]: broken.go must report real compile errors, not cached inapplicable: ${JSON.stringify(reversed.envelope.result.results[1])}`,
    );
    assert.strictEqual(reversed.envelope.result.results[1].result.diagnostics.length, 1);
    assert.strictEqual(goListSpawnsB, 1);
    assert.strictEqual(goTestSpawnsB, 1);
  });
});

test("P2-F1b [Section 2D]: multi-file C# verify must NOT skip CsOracle.fileCovered via projectCheckCache (covered + Compile-Removed)", async (t) => {
  const ws = mkTempDir("f1b-cs");
  writeFiles(ws, {
    "Demo.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
    "Covered.cs": "public class Covered {}\n",
    "Excluded.cs": "public class Excluded {}\n",
  });
  const coveredAbs = path.join(ws, "Covered.cs");

  const runCs = async (cmd) => {
    if (cmd.args.includes("msbuild") && cmd.args.some((a) => a.startsWith("-getItem:Compile"))) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ Items: { Compile: [{ FullPath: coveredAbs }] } }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  await t.test("forward [Covered.cs, Excluded.cs] must fail-closed exit 2 (NOT clean/0)", async () => {
    const forward = await mod.verifyCmd.runVerify({
      file: "Covered.cs",
      files: ["Covered.cs", "Excluded.cs"],
      workspaceRoot: ws,
      root: ws,
      remediate: false,
      json: true,
      runCommand: runCs,
    });
    assert.strictEqual(
      forward.exitCode,
      2,
      `P2-F1b [Covered.cs, Excluded.cs] must fail-closed exit 2 (Excluded.cs inapplicable); got exitCode=${forward.exitCode}, results=${JSON.stringify(forward.envelope.result)}`,
    );
    assert.strictEqual(forward.envelope.result.results[0].result.verdict, "clean");
    assert.strictEqual(forward.envelope.result.results[1].result.verdict, "inapplicable");
  });

  await t.test("reversed [Excluded.cs, Covered.cs] must verify Covered.cs clean (NOT inherit inapplicable)", async () => {
    const reversed = await mod.verifyCmd.runVerify({
      file: "Excluded.cs",
      files: ["Excluded.cs", "Covered.cs"],
      workspaceRoot: ws,
      root: ws,
      remediate: false,
      json: true,
      runCommand: runCs,
    });
    assert.strictEqual(reversed.exitCode, 2);
    assert.strictEqual(reversed.envelope.result.results[0].result.verdict, "inapplicable");
    assert.strictEqual(
      reversed.envelope.result.results[1].result.verdict,
      "clean",
      `P2-F1b reversed [Excluded.cs, Covered.cs]: Covered.cs must verify clean, not inherit Excluded.cs inapplicable: ${JSON.stringify(reversed.envelope.result.results[1])}`,
    );
  });
});

test(
  "P2-F2 [Section 2B]: batch c80 body must surface EACCES on unreadable parent directory honestly (NOT disguised as not-found)",
  { skip: !IS_NON_ROOT_POSIX && "requires non-root POSIX chmod 0o000" },
  async () => {
    const sb = createSandbox(
      "f2-eacces",
      {
        "tsconfig.json": minimalTsConfig(["src/**/*.ts"]),
        "src/ok.ts": "export function ok(): number {\n  return 1;\n}\n",
        "src/locked_dir/secret.ts": "export function secret(): number {\n  return 2;\n}\n",
        "src/locked_file.ts": "export function hidden(): number {\n  return 3;\n}\n",
      },
      { linkTs: true },
    );

    const lockedDir = path.join(sb.ws, "src/locked_dir");
    const lockedFile = path.join(sb.ws, "src/locked_file.ts");
    try {
      fs.chmodSync(lockedFile, 0o000);
      fs.chmodSync(lockedDir, 0o000);

      // Control 1: single-target body on locked_dir/secret.ts surfaces EACCES honestly (NOT not-found).
      const singleDirRes = await sb.c80(["body", "src/locked_dir/secret.ts:1", "--json"]);
      assert.strictEqual(singleDirRes.status, 2);
      assert.notStrictEqual(singleDirRes.json?.error?.code, "not-found", `single control: ${singleDirRes.stdout}`);
      assert.match(singleDirRes.json?.error?.message ?? "", /EACCES|read failed/i);

      // Control 2: batch body with chmod 0o000 FILE surfaces EACCES honestly without breaking sibling ok target.
      const batchFileRes = await sb.c80(["body", "src/ok.ts::ok", "src/locked_file.ts:1", "--json"]);
      assert.strictEqual(batchFileRes.status, 0, `batch with chmod-000 file: ${batchFileRes.stdout}`);
      assert.strictEqual(batchFileRes.json?.result?.results?.[0]?.ok, true);
      assert.strictEqual(batchFileRes.json?.result?.results?.[1]?.ok, false);
      assert.notStrictEqual(
        batchFileRes.json?.result?.results?.[1]?.error?.code,
        "not-found",
        `chmod-000 file in batch must not be not-found: ${batchFileRes.stdout}`,
      );
      assert.match(batchFileRes.json?.result?.results?.[1]?.error?.message ?? "", /EACCES|read failed/i);

      // Attack: batch body with file inside chmod 0o000 DIRECTORY must also surface EACCES honestly (NOT not-found!).
      const batchDirRes = await sb.c80(["body", "src/ok.ts::ok", "src/locked_dir/secret.ts:1", "--json"]);
      assert.strictEqual(batchDirRes.status, 0, `batch partial success: ${batchDirRes.stdout}`);
      const second = batchDirRes.json?.result?.results?.[1];
      assert.strictEqual(second?.ok, false);
      assert.notStrictEqual(
        second?.error?.code,
        "not-found",
        `P2-F2: batch body disguised EACCES on locked_dir/secret.ts as not-found: ${JSON.stringify(second)}`,
      );
      assert.match(
        second?.error?.message ?? "",
        /EACCES|read failed/i,
        `P2-F2: expected EACCES/read failed message, got: ${JSON.stringify(second)}`,
      );
    } finally {
      try {
        fs.chmodSync(lockedDir, 0o755);
      } catch {
        // ignore
      }
      try {
        fs.chmodSync(lockedFile, 0o644);
      } catch {
        // ignore
      }
      await sb.cleanup();
    }
  },
);

test("P2-F3 [Section 2B]: resolveImportStatementAtLine leaks Rust //! and #![...] across intermediate comments and mis-scans ']' inside multi-line #![...] strings", async (t) => {
  const ws = mkTempDir("f3-rust-import-inner");
  const emptyEx = { async documentSymbols() { return []; } };

  await t.test("P2-F3a: intermediate /// comment between //! / #![...] and pub use leaks crate header into import body", async () => {
    const fileA = path.join(ws, "a.rs");
    fs.writeFileSync(
      fileA,
      [
        "//! Crate-level docs.",       // 1
        "#![allow(dead_code)]",        // 2
        "/// Re-export IO module.",    // 3
        "pub use std::io;",            // 4
        "",                            // 5
        "pub struct S;",               // 6
      ].join("\n") + "\n",
      "utf8",
    );
    const outA = await mod.bodyCore.bodyWithExtractor(emptyEx, {
      file: fileA,
      languageId: "rust",
      target: { kind: "line", line: 4 },
      noDoc: false,
      maxLines: 0,
      workspaceRoot: ws,
    });
    assert.strictEqual(outA.status, "ok");
    assert.strictEqual(outA.result.kind, "import");
    assert.strictEqual(
      outA.result.startLine,
      3,
      `P2-F3a: import body at line 4 must start at line 3 (not leak //! and #![...] from lines 1-2); got startLine=${outA.result.startLine}\nbody:\n${outA.result.body}`,
    );
    assert.strictEqual(outA.result.body.includes("//! Crate-level docs."), false);
    assert.strictEqual(outA.result.body.includes("#![allow(dead_code)]"), false);
  });

  await t.test("P2-F3b: multi-line #![...] containing ']' inside a string literal must not prematurely close inner-attr scan", async () => {
    const fileB = path.join(ws, "b.rs");
    fs.writeFileSync(
      fileB,
      [
        "#![",                                  // 1
        '    doc = "closing bracket ] in str",', // 2
        "    allow(dead_code)",                 // 3
        "]",                                    // 4
        "use std::io;",                         // 5
        "",                                     // 6
        "pub struct S;",                        // 7
      ].join("\n") + "\n",
      "utf8",
    );
    const outB = await mod.bodyCore.bodyWithExtractor(emptyEx, {
      file: fileB,
      languageId: "rust",
      target: { kind: "line", line: 3 },
      noDoc: false,
      maxLines: 0,
      workspaceRoot: ws,
    });
    assert.strictEqual(outB.status, "ok");
    assert.strictEqual(
      outB.result.kind,
      "header",
      `P2-F3b: line 3 inside multi-line #![...] must resolve as kind="header", not kind="${outB.result.kind}" (${outB.result.symbol})`,
    );
    assert.strictEqual(outB.result.symbol, "<header>");
  });
});

test("P2-F4 [Section 2B]: extractFileHeaderSlice handles TypeScript /// <reference>, blank-line-separated file JSDoc, and Python leading # banners", async (t) => {
  const { extractFileHeaderSlice } = mod.importsSlice;

  await t.test("P2-F4a: TypeScript /// <reference> directives (standalone and after 'use strict')", () => {
    const tsRefOnly = [
      '/// <reference types="node" />',
      '/// <reference path="./env.d.ts" />',
      "",
      "export function boot(): number {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    const sliceA1 = extractFileHeaderSlice(tsRefOnly, "typescript", 1);
    assert.ok(
      sliceA1 !== undefined && sliceA1.startLine === 1 && sliceA1.endLine === 2,
      `P2-F4a1: TS /// <reference> header must return lines 1..2, got ${JSON.stringify(sliceA1)}`,
    );

    const tsStrictAndRef = [
      '"use strict";',
      '/// <reference types="node" />',
      "",
      "export function boot(): number {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    const sliceA2 = extractFileHeaderSlice(tsStrictAndRef, "typescript", 2);
    assert.ok(
      sliceA2 !== undefined && sliceA2.startLine === 1 && sliceA2.endLine === 2,
      `P2-F4a2: TS /// <reference> after "use strict"; must be included in lines 1..2, got ${JSON.stringify(sliceA2)}`,
    );
  });

  await t.test("P2-F4b: Python leading # copyright/module comment banner separated by blank line", () => {
    const pyBanner = [
      "# Copyright 2026 Acme Corp",
      "# SPDX-License-Identifier: MIT",
      "",
      "def main():",
      "    return 42",
      "",
    ].join("\n");
    const sliceB = extractFileHeaderSlice(pyBanner, "python", 1);
    assert.ok(
      sliceB !== undefined && sliceB.startLine === 1 && sliceB.endLine === 2,
      `P2-F4b: Python leading # comment banner separated by blank line must return lines 1..2, got ${JSON.stringify(sliceB)}`,
    );
  });

  await t.test("P2-F4c: TS blank-line-separated file-level JSDoc /** ... */ (while contiguous JSDoc stays excluded)", () => {
    const tsFileJsdoc = [
      "/**",
      " * @fileoverview Core shard routing utilities.",
      " */",
      "",
      "export function route(): number {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    const sliceC = extractFileHeaderSlice(tsFileJsdoc, "typescript", 1);
    assert.ok(
      sliceC !== undefined && sliceC.startLine === 1 && sliceC.endLine === 3,
      `P2-F4c: TS file-level JSDoc separated by blank line must return lines 1..3, got ${JSON.stringify(sliceC)}`,
    );
    const tsAttachedJsdoc = "/** Doc for route */\nexport function route(): number { return 1; }\n";
    assert.strictEqual(
      extractFileHeaderSlice(tsAttachedJsdoc, "typescript", 1),
      undefined,
      "Control: contiguous JSDoc directly above export function must NOT be treated as header",
    );
  });
});

test("P2-F5a [Section 2A]: applyBodyBudget must NOT overflow maxBytes or BODY_SHELL_SAFE_BYTES (9,500 B) when body fits with tight headroom and imports are omitted", () => {
  const importsText = Array.from({ length: 30 }, (_, i) => `import { helper_${i} } from "./h_${i}";`).join("\n");
  // Build a body whose body-only formatted text sits within 10 B of BODY_SHELL_SAFE_BYTES (9,500 B).
  const lines = ["export function nearCeiling(): number {", "  let acc = 0;"];
  for (let i = 0; i < 110; i++) {
    lines.push(`  acc += ${String(i).padStart(3, "0")} * 13; // deterministic body payload padding segment number ${String(i).padStart(3, "0")}`);
  }
  lines.push("  return acc;", "}");
  const baseBody = lines.join("\n");
  const baseRes = {
    symbol: "nearCeiling",
    kind: "function",
    file: "/ws/src/mod.ts",
    languageId: "typescript",
    startLine: 35,
    endLine: 35 + lines.length - 1,
    defLine: 35,
    totalSymbolLines: lines.length,
    truncated: false,
    body: baseBody,
  };
  // Pad last comment line so body-only text is strictly <= 9,500 B and within 10 B of 9,500 B.
  const baseBytes = Buffer.byteLength(mod.bodyCore.formatBodyText(baseRes, "/ws"), "utf8");
  const padNeeded = 9492 - baseBytes;
  assert.ok(padNeeded >= 0, `fixture bug: baseBytes=${baseBytes} already > 9492`);
  lines[lines.length - 2] = `  return acc; // ${"x".repeat(Math.max(0, padNeeded - 4))}`;
  const fittedBody = lines.join("\n");
  const fittedRes = {
    ...baseRes,
    body: fittedBody,
    imports: { startLine: 1, endLine: 30, text: importsText },
  };
  const bodyOnlyBytes = Buffer.byteLength(mod.bodyCore.formatBodyText({ ...fittedRes, imports: undefined }, "/ws"), "utf8");
  assert.ok(bodyOnlyBytes <= 9500 && bodyOnlyBytes >= 9485, `fixture sanity: bodyOnlyBytes=${bodyOnlyBytes}`);

  // At budget=2375 (maxBytes = 9,500 B = BODY_SHELL_SAFE_BYTES), rendered output MUST stay <= 9,500 B!
  const budgeted = mod.bodyCore.applyBodyBudget(fittedRes, 2375, { headerPath: "src/mod.ts" });
  const rendered = mod.bodyCore.formatBodyText(budgeted, "/ws");
  const renderedBytes = Buffer.byteLength(rendered, "utf8");
  assert.ok(
    renderedBytes <= 9500,
    `P2-F5a: applyBodyBudget overflowed maxBytes=9500 (BODY_SHELL_SAFE_BYTES) by ${renderedBytes - 9500} B (got ${renderedBytes} B):\n--- tail ---\n${rendered.slice(-260)}`,
  );
});

test("P2-F5b [Section 2A]: applyBodyBudget on multi-variant Rust #[cfg] symbol preserves both variants and omits imports cleanly when only imports overflow", () => {
  const v1Body = [
    "#[cfg(unix)]",
    "pub fn open_fd(path: &str) -> i32 {",
    "    let len = path.len() as i32;",
    "    len + 1",
    "}",
  ].join("\n");
  const v2Body = [
    "#[cfg(windows)]",
    "pub fn open_fd(path: &str) -> i32 {",
    "    let len = path.len() as i32;",
    "    len + 2",
    "}",
  ].join("\n");
  const importsText = Array.from({ length: 30 }, (_, i) => `use std::collections::HashMap as Map${i};`).join("\n");
  const baseVariants = {
    symbol: "open_fd",
    kind: "function",
    file: "/ws/src/sys.rs",
    languageId: "rust",
    startLine: 40,
    endLine: 44,
    defLine: 41,
    totalSymbolLines: 5,
    truncated: false,
    body: v1Body,
    totalVariants: 2,
    variants: [
      { cfg: "#[cfg(unix)]", startLine: 40, endLine: 44, defLine: 41, totalSymbolLines: 5, truncated: false, body: v1Body },
      { cfg: "#[cfg(windows)]", startLine: 50, endLine: 54, defLine: 51, totalSymbolLines: 5, truncated: false, body: v2Body },
    ],
  };

  const variantsOnlyBytes = Buffer.byteLength(mod.bodyCore.formatBodyText(baseVariants, "/ws"), "utf8");
  // Give enough budget for BOTH variants + the 74 B imports-omitted footer (+112 B headroom),
  // which is STILL smaller than `truncFooterReserveBytes` (~215 B for multi-variant).
  const budgetTokens = Math.ceil((variantsOnlyBytes + 112) / 4);
  const resWithImports = { ...baseVariants, imports: { startLine: 1, endLine: 30, text: importsText } };

  const budgeted = mod.bodyCore.applyBodyBudget(resWithImports, budgetTokens, { headerPath: "src/sys.rs" });
  const rendered = mod.bodyCore.formatBodyText(budgeted, "/ws");
  assert.strictEqual(
    budgeted.variants.length,
    2,
    `P2-F5b: both #[cfg] variants fit cleanly alongside imports-omitted footer; got ${budgeted.variants.length} variant(s):\n${rendered}`,
  );
  assert.strictEqual(
    budgeted.variants[0].truncated,
    false,
    `P2-F5b: variant 1 must not be amputated when only imports overflow:\n${rendered}`,
  );
  assert.strictEqual(
    budgeted.variants[1].truncated,
    false,
    `P2-F5b: variant 2 must not be amputated when only imports overflow:\n${rendered}`,
  );
  assert.strictEqual(budgeted.importsTruncated, true);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= budgetTokens * 4, `must fit budget=${budgetTokens * 4} B`);
});

test(
  "P2-F6a [Section 2D, Live Rust E2E]: multi-file c80 outline must populate meta.warnings for inactive-#[cfg] Rust files (parity with single-file and directory mode)",
  { skip: !HAS_RUST && "rust-analyzer or cargo not installed" },
  async () => {
    const sb = createSandbox(
      "f6a-outline-multi",
      {
        "Cargo.toml": minimalCargoToml("cfg_multi_demo"),
        "src/lib.rs": "pub mod active;\npub mod thumb;\n",
        "src/active.rs": "pub struct Active { pub v: i32 }\n",
        "src/thumb.rs": [
          '#![cfg_attr(target_os = "none", no_std)]',
          "cfg_if::cfg_if! {",
          '    if #[cfg(target_os = "none")] {',
          '        #[cfg(target_os = "none")]',
          "        pub mod entry {",
          "            pub fn _start() -> ! { loop {} }",
          "        }",
          "    }",
          "}",
          "",
        ].join("\n"),
      },
      { rustLock: true },
    );
    try {
      const multiRes = await sb.c80(["outline", "src/active.rs", "src/thumb.rs", "--json"]);
      assert.strictEqual(multiRes.status, 0, `multi-file outline failed: ${multiRes.stdout}\n${multiRes.stderr}`);
      const items = multiRes.json?.result?.results;
      assert.strictEqual(
        items?.[1]?.result?.inactiveCfgHint,
        true,
        `rig sanity: thumb.rs sets inactiveCfgHint; got ${JSON.stringify(items?.[1])}`,
      );
      const warnings = multiRes.json?.meta?.warnings ?? [];
      assert.ok(
        warnings.some((w) => /#\[cfg/i.test(w) && w.includes("thumb.rs")),
        `P2-F6a: multi-file outline meta.warnings must include inactive-#[cfg] warning for src/thumb.rs (matching single-file & dir mode); got warnings=${JSON.stringify(warnings)}`,
      );
    } finally {
      await sb.cleanup();
    }
  },
);

test("P2-F6b [Section 2D]: Tier-2 compacted directory outline must preserve inactive #[cfg(...)] hint instead of '(0 exported symbols)'", () => {
  const thumbResult = {
    file: "/ws/src/thumb.rs",
    languageId: "rust",
    totalLines: 19,
    symbols: [],
    truncated: false,
    omittedCount: 0,
    inactiveCfgHint: true,
  };
  const compactLine = mod.outlineCore.formatCompactDirectoryOutlineLine(thumbResult, "src/thumb.rs", {
    exportedOnly: true,
  });
  assert.match(
    compactLine,
    /inactive #\[cfg/i,
    `P2-F6b: formatCompactDirectoryOutlineLine erased inactiveCfgHint: got ${JSON.stringify(compactLine)}`,
  );

  // Also verify via budgetDirectoryOutlineResults triggering Tier-2 grouped compaction.
  const dirItems = [
    { file: "src/thumb.rs", ok: true, result: thumbResult },
    ...Array.from({ length: 24 }, (_, i) => ({
      file: `src/mod_${String(i).padStart(2, "0")}.rs`,
      ok: true,
      result: {
        file: `/ws/src/mod_${String(i).padStart(2, "0")}.rs`,
        languageId: "rust",
        totalLines: 80,
        symbols: Array.from({ length: 10 }, (_, s) => ({
          name: `op_${i}_${s}`,
          qualifiedName: `op_${i}_${s}`,
          kind: "function",
          signature: `pub fn op_${i}_${s}(input: &[u8], flags: u32) -> Result<usize, Error>`,
          startLine: s * 5 + 1,
          endLine: s * 5 + 4,
          defLine: s * 5 + 1,
          exported: true,
        })),
        truncated: false,
        omittedCount: 0,
      },
    })),
  ];
  const budgeted = mod.outlineCore.budgetDirectoryOutlineResults({
    items: dirItems,
    workspaceRoot: "/ws",
    budget: 2000,
    budgetSpecified: false,
    capOmittedFiles: 0,
    exportedOnly: true,
  });
  assert.strictEqual(budgeted.compacted, true, "fixture sanity: must trigger Tier-2 grouped summaries");
  assert.match(
    budgeted.text,
    /src\/thumb\.rs.*inactive #\[cfg/i,
    `P2-F6b: Tier-2 compacted directory outline erased inactive #[cfg] hint for src/thumb.rs:\n${budgeted.text.slice(0, 600)}`,
  );
});

test("P2-F7 [Section 2D, Live TS E2E]: mixed c80 shape batch drops matching --file for bare targets and misreports missing inline file as wrong-language symbol miss", async (t) => {
  const sb = createSandbox(
    "f7-shape-mixed",
    {
      "tsconfig.json": minimalTsConfig(),
      "src/a.ts": "export interface Alpha { a: number; }\nexport interface DupType { alphaField: string; }\n",
      "src/b.ts": "export interface DupType { betaField: number; }\n",
    },
    { linkTs: true },
  );

  try {
    await t.test("P2-F7a: mixed batch with matching --file src/a.ts must preserve --file for bare DupType", async () => {
      const mixedRes = await sb.c80(["shape", "src/a.ts::Alpha", "DupType", "--file", "src/a.ts", "--json"]);
      assert.strictEqual(mixedRes.status, 0, `mixed batch exit 0: ${mixedRes.stdout}`);
      const results = mixedRes.json?.result?.results;
      assert.strictEqual(results?.[0]?.ok, true);
      assert.strictEqual(
        results?.[1]?.ok,
        true,
        `P2-F7a: bare DupType in mixed batch with matching --file src/a.ts must resolve to src/a.ts instead of ambiguous-symbol: ${JSON.stringify(results?.[1])}`,
      );
      assert.strictEqual(canon(results[1].result.definedIn), canon(path.join(sb.ws, "src/a.ts")));
      assert.ok(results[1].result.block.includes("alphaField"));
    });

    await t.test("P2-F7b: missing inline .rs file in TS batch must report file-not-found (not wrong-language symbol miss)", async () => {
      const missRes = await sb.c80(["shape", "missing.rs::Foo", "src/a.ts::Alpha", "--json"]);
      assert.strictEqual(missRes.status, 0);
      const missItem = missRes.json?.result?.results?.[0];
      assert.strictEqual(missItem?.ok, false);
      assert.strictEqual(missItem?.error?.code, "not-found");
      assert.match(
        missItem?.error?.message ?? "",
        /file not found.*missing\.rs/i,
        `P2-F7b: missing inline file in batch reported wrong language/reason: ${JSON.stringify(missItem)}`,
      );
    });
  } finally {
    await sb.cleanup();
  }
});

test(
  "P2-F8 [Section 2D, Live Rust+TS E2E]: mixed-language c80 verify --remediate --no-wait must NOT let a warming Rust extractor suppress remediation on an already-warm TypeScript file",
  { skip: !HAS_RUST && "rust-analyzer or cargo not installed" },
  async () => {
    const sb = createSandbox(
      "f8-verify-warming",
      {
        "Cargo.toml": minimalCargoToml("mixed_verify_demo"),
        "src/lib.rs": "pub struct Holder { pub n: i32 }\npub fn bad_rs(h: &Holder) -> i32 { h.missing_method() }\n",
        "tsconfig.json": minimalTsConfig(),
        "src/service.ts": "export class BillingService { public computeTotal(units: number): number { return units * 10; } }\n",
        "src/broken.ts":
          'import { BillingService } from "./service";\nexport function runBad(svc: BillingService): number { return svc.totallyWrongMethodName(3); }\n',
      },
      { linkTs: true, rustLock: true },
    );

    try {
      // Warm ONLY TypeScript so TS is warm and Rust is cold/unloaded!
      const warmTs = await sb.c80(["warm", "--lang", "ts", "--json"]);
      assert.strictEqual(warmTs.status, 0, `warm --lang ts failed: ${warmTs.stdout}\n${warmTs.stderr}`);

      // Put cold Rust file FIRST, warm TS file SECOND, with --remediate --no-wait.
      const res = await sb.c80(["verify", "src/lib.rs", "src/broken.ts", "--remediate", "--no-wait", "--json"]);
      assert.strictEqual(res.status, 1, `expected exit 1 diagnostics: ${res.stdout}\n${res.stderr}`);
      const warnings = res.json?.meta?.warnings ?? [];
      assert.ok(
        warnings.some((w) => /rust.*warming/i.test(w)),
        `rig sanity: Rust must return warming under --no-wait; warnings=${JSON.stringify(warnings)}`,
      );
      const tsItem = res.json?.result?.results?.[1];
      assert.strictEqual(tsItem?.result?.verdict, "errors");
      const tsRem = tsItem?.result?.remediation ?? [];
      assert.ok(
        tsRem.some((r) => typeof r.payload === "string" && r.payload.includes("computeTotal")),
        `P2-F8: warming Rust extractor poisoned shared.daemonWarming and suppressed LSP remediation on warm TypeScript file! tsItem=${JSON.stringify(tsItem)}, warnings=${JSON.stringify(warnings)}`,
      );
    } finally {
      await sb.cleanup();
    }
  },
);

test("P2-F9 [Section 2C & 2D]: Rust macro_rules! whitespace variants in mapOutlineSymbolKind and gated extern blocks / unions / macro_rules!name in hasInactiveRustCfgItems", async (t) => {
  await t.test("P2-F9a: mapOutlineSymbolKind macro_rules! whitespace variants", () => {
    const macroHeads = [
      { name: "macro_rules!wake (no space after !)", head: "macro_rules!wake { () => {} }" },
      { name: "macro_rules ! wake (space before !)", head: "macro_rules ! wake { () => {} }" },
      { name: "multiline macro_rules! head line", head: "macro_rules!" },
    ];
    for (const row of macroHeads) {
      const got = mod.addressing.mapOutlineSymbolKind({
        lspKind: 12,
        kindScheme: "lsp",
        rawName: "wake",
        bareName: "wake",
        lines: [row.head],
        defLine0: 0,
        rangeStartLine0: 0,
        rangeEndLine0: 0,
        languageId: "rust",
      });
      assert.strictEqual(got, "macro", `P2-F9a [${row.name}]: expected "macro", got "${got}"`);
    }
  });

  await t.test("P2-F9b: hasInactiveRustCfgItems gated extern blocks, unions, and no-space macro_rules!name", () => {
    const cfgItems = [
      {
        name: 'gated extern "C" block',
        src: '#[cfg(target_os = "none")]\nextern "C" {\n    fn abort() -> !;\n}\n',
      },
      {
        name: "gated pub union item",
        src: '#[cfg(target_os = "none")]\npub union Regs { a: u32, b: [u8; 4] }\n',
      },
      {
        name: "gated macro_rules!boot (no space after !)",
        src: '#[cfg(target_os = "none")]\nmacro_rules!boot { () => {} }\n',
      },
    ];
    for (const row of cfgItems) {
      assert.strictEqual(
        mod.outlineCore.hasInactiveRustCfgItems(row.src),
        true,
        `P2-F9b [${row.name}]: expected hasInactiveRustCfgItems === true, got false`,
      );
    }
  });
});

// ===========================================================================
// PART 2: VERIFIED ADVERSARIAL CORNER-CASE CONTROLS (2A, 2B, 2C, 2D)
// ===========================================================================

test("Controls [Section 2B]: extractFileHeaderSlice tricky cross-language boundaries (nested Rust comments, derive non-leak, use with //, Go build tags, Python multiline docstring/from, C# using var non-leak, centered header slicing)", () => {
  const { extractFileHeaderSlice } = mod.importsSlice;

  // Rust: nested /* /* */ */ + multi-line #[cfg_attr] on pub mod vs #[derive] on pub struct + // inside use {} + pub(crate) mod inline stop.
  const rustTricky = [
    "/*! Outer /* nested */ inner doc */",       // 1
    "#![no_std]",                                // 2
    "use core::{",                               // 3
    "    // comment with ; semicolon inside",    // 4
    "    fmt,",                                  // 5
    "};",                                        // 6
    "#[cfg_attr(",                               // 7
    '    feature = "a",',                        // 8
    '    doc = "mod a"',                         // 9
    ")]",                                        // 10
    "pub(crate) mod a;",                         // 11
    "#[derive(Debug)]",                          // 12
    "pub struct X;",                             // 13
  ].join("\n") + "\n";
  const rsSlice = extractFileHeaderSlice(rustTricky, "rust", 1);
  assert.ok(rsSlice && rsSlice.startLine === 1 && rsSlice.endLine === 11, `Rust nested/attr header: ${JSON.stringify(rsSlice)}`);
  assert.strictEqual(rsSlice.text.includes("#[derive(Debug)]"), false, "#[derive(Debug)] must NOT leak into header");

  // Rust: `#![no_std]` immediately followed by `pub fn f()` with no blank line.
  const rsNoBlank = "#![no_std]\npub fn f() {}\n";
  const rsNoBlankSlice = extractFileHeaderSlice(rsNoBlank, "rust", 1);
  assert.ok(rsNoBlankSlice && rsNoBlankSlice.startLine === 1 && rsNoBlankSlice.endLine === 1);

  // Rust: `pub(crate) mod inline { ... }` must NOT be included.
  const rsInlineMod = "mod a;\npub(crate) mod inline {\n    pub fn x() {}\n}\n";
  const rsInlineSlice = extractFileHeaderSlice(rsInlineMod, "rust", 1);
  assert.ok(rsInlineSlice && rsInlineSlice.startLine === 1 && rsInlineSlice.endLine === 1);

  // Rust: `macro_rules!` at line 1 has no header.
  assert.strictEqual(extractFileHeaderSlice("macro_rules! m { () => {} }\n", "rust", 1), undefined);

  // TS: `"use client";` + `export type { Foo } from "./foo";` stops before `export const x = 1;`.
  const tsClient = [
    '"use client";',
    'export type { Foo } from "./foo";',
    "export const x = 1;",
  ].join("\n") + "\n";
  const tsSlice = extractFileHeaderSlice(tsClient, "typescript", 1);
  assert.ok(tsSlice && tsSlice.startLine === 1 && tsSlice.endLine === 2);
  assert.strictEqual(tsSlice.text.includes("export const x"), false);

  // Go: `//go:build` + blank + `package` + multi-line `import (...)` stops before `// Foo doc`.
  const goSrc = [
    "//go:build linux",
    "",
    "package demo",
    "",
    "import (",
    '    "fmt"',
    '    alias "os"',
    ")",
    "",
    "// Foo doc",
    "func Foo() {}",
  ].join("\n") + "\n";
  const goSlice = extractFileHeaderSlice(goSrc, "go", 1);
  assert.ok(goSlice && goSlice.startLine === 1 && goSlice.endLine === 8);
  assert.strictEqual(goSlice.text.includes("// Foo doc"), false);

  // Python: raw docstring containing `def fake():` + `from __future__ import annotations` + stops before `# comment\n@dec`.
  const pySrc = [
    'r"""Module doc.',
    "def fake_inside_docstring():",
    '    pass"""',
    "from __future__ import annotations",
    "from pkg import (",
    "    a,",
    "    b,",
    ")",
    "",
    "# comment attached to decorator",
    "@decorator",
    "def real():",
    "    pass",
  ].join("\n") + "\n";
  const pySlice = extractFileHeaderSlice(pySrc, "python", 2);
  assert.ok(pySlice && pySlice.startLine === 1 && pySlice.endLine === 8);
  assert.strictEqual(pySlice.text.includes("# comment attached"), false);

  // C#: file-scoped `namespace Demo;` included, block-scoped `namespace Demo {` excluded, `using var` top-level statement excluded, XML `/// <summary>` excluded.
  const csFileScoped = [
    "global using System;",
    "using static System.Math;",
    "[assembly: System.Reflection.AssemblyTitle(",
    '    "Demo ] title"',
    ")]",
    "namespace Demo;",
    "",
    "/// <summary>App doc</summary>",
    "public class App {}",
  ].join("\n") + "\n";
  const csSlice = extractFileHeaderSlice(csFileScoped, "csharp", 3);
  assert.ok(csSlice && csSlice.startLine === 1 && csSlice.endLine === 6);
  assert.strictEqual(csSlice.text.includes("<summary>"), false);

  const csTopUsingVar = [
    "using System;",
    'using var stream = System.IO.File.OpenRead("a.txt");',
    "Console.WriteLine(stream.Length);",
  ].join("\n") + "\n";
  const csUsingVarSlice = extractFileHeaderSlice(csTopUsingVar, "csharp", 1);
  assert.ok(csUsingVarSlice && csUsingVarSlice.startLine === 1 && csUsingVarSlice.endLine === 1);

  // Centered slicing on 50-line header: target=30, maxLines=5 -> 28..32, anchoredLine=30.
  const fiftyHeader = Array.from({ length: 50 }, (_, i) => `//! Doc line ${i + 1}`).join("\n") + "\npub fn f() {}\n";
  const centered = extractFileHeaderSlice(fiftyHeader, "rust", 30, { maxLines: 5 });
  assert.ok(centered);
  assert.strictEqual(centered.startLine, 28);
  assert.strictEqual(centered.endLine, 32);
  assert.strictEqual(centered.anchoredLine, 30);
  assert.strictEqual(centered.truncated, true);
});

test(
  "Controls [Section 2C, Live Rust E2E]: c80 find wake --kind fn EXCLUDES macro_rules! wake while --kind macro INCLUDES it",
  { skip: !HAS_RUST && "rust-analyzer or cargo not installed" },
  async () => {
    const sb = createSandbox(
      "ctrl-2c-macro-fn",
      {
        "Cargo.toml": minimalCargoToml("macro_kind_excl_demo"),
        "src/lib.rs": [
          "#[macro_export]",
          "macro_rules! wake {",
          "    ($x:expr) => { $x };",
          "}",
          "pub fn wake_helper() -> i32 { 1 }",
          "",
        ].join("\n"),
      },
      { rustLock: true },
    );
    try {
      const fnRes = await sb.c80(["find", "wake", "--kind", "fn", "--lang", "rs", "--json"]);
      assert.strictEqual(fnRes.status, 0, fnRes.stdout);
      const fnMatches = fnRes.json?.result?.matches ?? [];
      assert.strictEqual(
        fnMatches.some((m) => m.symbol === "wake"),
        false,
        `find wake --kind fn must EXCLUDE macro_rules! wake; got ${JSON.stringify(fnMatches)}`,
      );
      const macroRes = await sb.c80(["find", "wake", "--kind", "macro", "--lang", "rs", "--json"]);
      assert.strictEqual(macroRes.status, 0, macroRes.stdout);
      assert.ok((macroRes.json?.result?.matches ?? []).some((m) => m.symbol === "wake" && m.kind === "macro"));
    } finally {
      await sb.cleanup();
    }
  },
);

test("Controls [Section 2D, Live TS E2E]: shape --file sub never prefix-matches sub2, works with --root from /tmp, batch --file <dir>, and verify stats batchCount/diagnosticsCalls/errorCalls/--actor", async () => {
  const sb = createSandbox(
    "ctrl-2d-ts",
    {
      "tsconfig.json": minimalTsConfig(),
      "src/sub/a.ts": "export interface Target { fromSub: boolean; }\nexport interface Extra { e: number; }\n",
      "src/sub2/b.ts": "export interface Target { fromSub2: string; }\nexport interface OnlySub2 { s: string; }\n",
      "src/clean.ts": "export const ok: number = 1;\n",
      "src/bad.ts": 'export const bad: number = "oops";\n',
    },
    { linkTs: true },
  );

  try {
    // Prefix safety: `--file src/sub` resolves `Target` from `src/sub/a.ts` (NOT ambiguous with `src/sub2/b.ts`),
    // and `OnlySub2` inside `--file src/sub` refuses `not-found`!
    const subHit = await sb.c80(["shape", "Target", "--file", "src/sub", "--root", sb.ws, "--json"], {
      cwd: os.tmpdir(),
    });
    assert.strictEqual(subHit.status, 0, subHit.stdout);
    assert.strictEqual(canon(subHit.json.result.definedIn), canon(path.join(sb.ws, "src/sub/a.ts")));
    assert.ok(subHit.json.result.block.includes("fromSub"));
    assert.strictEqual(subHit.json.result.block.includes("fromSub2"), false);

    const sub2Miss = await sb.c80(["shape", "OnlySub2", "--file", "src/sub", "--lang", "ts", "--json"]);
    assert.strictEqual(sub2Miss.status, 2);
    assert.strictEqual(sub2Miss.json?.error?.code, "not-found");

    // Batch mode with `--file <dir>`: `c80 shape Target Extra --file src/sub --lang ts`.
    const dirBatch = await sb.c80(["shape", "Target", "Extra", "--file", "src/sub", "--lang", "ts", "--json"]);
    assert.strictEqual(dirBatch.status, 0, dirBatch.stdout);
    assert.strictEqual(dirBatch.json?.result?.batch, true);
    assert.strictEqual(dirBatch.json?.result?.results?.[0]?.ok, true);
    assert.strictEqual(dirBatch.json?.result?.results?.[1]?.ok, true);

    // Nonexistent `<file>::<Type>` refuses `not-found`.
    const missingInline = await sb.c80(["shape", "src/does_not_exist.ts::Target", "--json"]);
    assert.strictEqual(missingInline.status, 2);
    assert.strictEqual(missingInline.json?.error?.code, "not-found");

    // Verify batch stats: duplicate paths + diagnosticsCalls + errorCalls + --actor attribution.
    const dupVerify = await sb.c80(["verify", "src/clean.ts", "./src/clean.ts", "--actor", "adv-bot", "--json"]);
    assert.strictEqual(dupVerify.status, 0, dupVerify.stdout);
    assert.strictEqual(dupVerify.json?.result?.batch, true);
    assert.strictEqual(dupVerify.json?.result?.results?.length, 2);

    const diagVerify = await sb.c80(["verify", "src/clean.ts", "src/bad.ts", "--actor", "adv-bot", "--json"]);
    assert.strictEqual(diagVerify.status, 1, diagVerify.stdout);

    const errVerify = await sb.c80(["verify", "src/clean.ts", "src/nope.ts", "--actor", "adv-bot", "--json"]);
    assert.strictEqual(errVerify.status, 2, errVerify.stdout);

    const statsRes = await sb.c80(["stats", "--actor", "adv-bot", "--recent", "5", "--json"]);
    assert.strictEqual(statsRes.status, 0, statsRes.stdout);
    const snap = statsRes.json?.result;
    assert.strictEqual(snap.totalCalls, 3);
    assert.strictEqual(snap.okCalls, 1);
    assert.strictEqual(snap.diagnosticsCalls, 1);
    assert.strictEqual(snap.errorCalls, 1);
    assert.ok(snap.recent.every((ev) => ev.batchCount === 2 && ev.actor === "adv-bot"));
  } finally {
    await sb.cleanup();
  }
});
