"use strict";

// Blind Oracle contract tests for session-v87 Phase 1 (`c80` v0.4.0):
//   1. Verbatim disk-indented usage windows (`c80 callers --usages`,
//      `c80 pack --usages`, `src/cli/verbatimWindows.ts`):
//      - Byte-for-byte preservation of leading indentation (spaces, tabs, mixed
//        tabs+spaces, deep 12-space Rust indents) matching disk lines
//        `startLine..endLine` (1-based inclusive), zero dedenting.
//      - CRLF normalization to `\n` while preserving indentation; trailing
//        blank lines at window edges trimmed only when outside the target line;
//        internal blank lines and the target line itself preserved.
//      - Overlapping and adjacent usage windows in the same file coalesced
//        cleanly (even when LSP references arrive unsorted); separated sites
//        stay distinct; declaration site excluded.
//      - `maxChars` ceiling drops whole windows (never cuts mid-line) and
//        `pack --usages --budget` reports `budget.truncated: true` +
//        `{ section: "usages", cause: "budget" }` honestly.
//      - Distinct sites with identical trimmed (or identical verbatim) text at
//        different line ranges are NOT erroneously deduplicated; identical
//        `(file, startLine, endLine)` ranges ARE deduplicated.
//      - `--context <n>` on `c80 callers --usages` and `c80 pack --usages`:
//        default `2`, valid integer bounds `0..20`, invalid values refuse with
//        exit `2` and `error.code === "usage"`; `--context` without `--usages`
//        on `c80 callers` refuses with exit `2` and `error.code === "usage"`.
//      - Text output format: `${displayPath(u.file, workspaceRoot)}:${u.startLine}-${u.endLine}`
//        followed immediately by verbatim `u.text`.
//   2. `--context <n>` and `--raw` on `c80 body` and `c80 pack`:
//      - Default `--context` is `0` on `body` and `pack` (exact v0.3.0 body
//        span; `symbolStartLine` / `symbolEndLine` omitted when `context === 0`).
//      - When `context > 0`: expands returned body span by `context` lines
//        above and below, clamped to `1..fileLineCount`, updates `startLine`,
//        `endLine`, and `body` verbatim from disk, and populates
//        `symbolStartLine` and `symbolEndLine` with the exact declaration span.
//      - Rust multi-arm `#[cfg(...)]` `BodyVariant`s expanded & clamped
//        independently with per-variant `symbolStartLine`/`symbolEndLine` and
//        verbatim disk lines.
//      - Invalid `--context` values (`-1`, `21`, `foo`, `2.5`, empty/missing)
//        refuse with exit `2` and `error.code === "usage"`.
//      - `--raw` on `c80 body` (default `false`): omits `${ln} | ` prefix in
//        text mode while preserving `file:startLine-endLine` header and
//        emitting verbatim disk text directly usable as exact-whitespace
//        `edit_file` target (tested alone and combined with `--context`,
//        `--with-imports`, batch mode, and Rust `#[cfg]` variants).
//   3. File-level imports (`--with-imports` on `c80 body` and `c80 pack`,
//      `src/cli/importsSlice.ts` -> `extractFileImports(fileText, languageId)`):
//      - Default `false`: `imports` omitted from JSON and text output.
//      - Pure `extractFileImports` across all 5 languages (Rust, TS/JS/TSX/JSX,
//        Go, Python, C#), zero-imports -> `undefined`, CRLF normalization, and
//        `MAX_IMPORT_LINES = 120` truncation boundary (`truncated: true`).
//      - Text rendering: `--- imports (${displayPath}:${startLine}-${endLine}) ---`
//        followed by verbatim `imports.text` (respecting `--raw` vs `${ln} | `
//        on `body`; verbatim on `pack`).
//      - In `c80 pack`: `imports` packs immediately after `body`
//        (`body -> imports -> shapes -> reach -> callers -> usages`), accounted
//        against `--budget`, and dropped whole with `{ section: "imports",
//        cause: "budget" }` in `budget.dropped[]` when a tight budget cannot
//        fit it.
//
// Bound strictly to session-v87/goal.md ("Invariants", "Hard Constraints",
// "Frozen Wire & CLI Contract Sections 1 & 2", and "Phased Delivery -> Phase 1").
//
// Isolation: every CLI/daemon test uses a fresh 0700 C80_RUNTIME_DIR under
// os.tmpdir() with short socket path (< 100 bytes), stops any spawned c80d in
// finally, cleans up all temporary directories, and reaps any tracked PIDs in
// test.after so ZERO orphan c80d or LSP processes remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p1-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

// ---------------------------------------------------------------------------
// Lazy TS core bundlers: allow the entire oracle suite to load and report
// clean RED/GREEN per test even before Phase 1 modules exist on disk.
// ---------------------------------------------------------------------------

const bundleCleanups = [];
let importsSliceState = null;
let verbatimWindowsState = null;

function getImportsSliceMod() {
  if (importsSliceState === null) {
    const tag = "c80-v87-p1-imports";
    try {
      const { mod, cleanup } = bundleCore(tag, 'export * from "../src/cli/importsSlice";\n');
      bundleCleanups.push(cleanup);
      importsSliceState = { mod, error: null };
    } catch (err) {
      fs.rmSync(path.join(__dirname, `.${tag}.entry.ts`), { force: true });
      fs.rmSync(path.join(__dirname, `.${tag}.bundle.cjs`), { force: true });
      importsSliceState = { mod: null, error: err };
    }
  }
  if (importsSliceState.error !== null) {
    assert.fail(`src/cli/importsSlice.ts unavailable: ${importsSliceState.error.message}`);
  }
  assert.strictEqual(
    typeof importsSliceState.mod.extractFileImports,
    "function",
    "src/cli/importsSlice.ts must export extractFileImports(fileText, languageId)",
  );
  return importsSliceState.mod;
}

function getVerbatimWindowsMod() {
  if (verbatimWindowsState === null) {
    const tag = "c80-v87-p1-verbatim";
    try {
      const { mod, cleanup } = bundleCore(tag, 'export * from "../src/cli/verbatimWindows";\n');
      bundleCleanups.push(cleanup);
      verbatimWindowsState = { mod, error: null };
    } catch (err) {
      fs.rmSync(path.join(__dirname, `.${tag}.entry.ts`), { force: true });
      fs.rmSync(path.join(__dirname, `.${tag}.bundle.cjs`), { force: true });
      verbatimWindowsState = { mod: null, error: err };
    }
  }
  if (verbatimWindowsState.error !== null) {
    assert.fail(`src/cli/verbatimWindows.ts unavailable: ${verbatimWindowsState.error.message}`);
  }
  assert.strictEqual(
    typeof verbatimWindowsState.mod.collectVerbatimWindows,
    "function",
    "src/cli/verbatimWindows.ts must export collectVerbatimWindows",
  );
  return verbatimWindowsState.mod;
}

// Eager bundler for existing read-only Roslyn host check (only to skip live C#
// subtest gracefully when Roslyn is not installed on the machine).
let roslynMod = null;
try {
  const bundled = bundleCore(
    "c80-v87-p1-roslyn-probe",
    'export { resolveDotnetBin, resolveRoslynServer } from "../src/cli/roslynDiscovery";\n',
  );
  roslynMod = bundled.mod;
  bundleCleanups.push(bundled.cleanup);
} catch {
  roslynMod = null;
}

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs.
// ---------------------------------------------------------------------------

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasBinary(name, customPath = PATH_WITH_BIN) {
  const dirs = String(customPath || "").split(path.delimiter).filter(Boolean);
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

function lineOf(content, pattern) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern.test(lines[i])) {
      matches.push(i + 1);
    }
  }
  assert.strictEqual(
    matches.length,
    1,
    `fixture bug: expected 1 line matching ${pattern}, found ${matches.length} (${matches.join(", ")})`,
  );
  return matches[0];
}

function normalizedDiskLines(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function displayRelPath(absPath, workspaceRoot) {
  const realFile = fs.realpathSync(absPath);
  const realRoot = fs.realpathSync(workspaceRoot);
  return path.relative(realRoot, realFile).split(path.sep).join("/");
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `repo typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: PATH_WITH_BIN,
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "600000",
      ...envExtra,
    };
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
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
        reject(
          new Error(
            `c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        const trimmed = stdout.trim();
        if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
          parseError = new Error(`stdout is not a single JSON object: ${JSON.stringify(stdout)}`);
        } else {
          try {
            json = JSON.parse(trimmed);
          } catch (err) {
            parseError = err;
          }
        }
      }
      resolve({ status, signal, stdout, stderr, json, parseError });
    });
  });
}

function recordDaemonPidSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return null;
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
        return env.result.pid;
      }
    }
  } catch {
    // best-effort pid tracking
  }
  return null;
}

function stopDaemonSync(root, runtimeDir) {
  recordDaemonPidSync(root, runtimeDir);
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best-effort shutdown; test.after kills tracked pids
  }
}

function readPidLog(pidLog) {
  if (!pidLog || !fs.existsSync(pidLog)) return [];
  return fs
    .readFileSync(pidLog, "utf8")
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 1);
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    recordDaemonPidSync(r, sb.runtimeDir);
    if (fs.existsSync(r)) {
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 15000,
        });
      } catch {
        stopDaemonSync(r, sb.runtimeDir);
      }
    }
  }

  for (const pidLog of sb.pidLogs) {
    for (const pid of readPidLog(pidLog)) {
      trackedPids.add(pid);
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited cleanly
      }
    }
  }

  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  for (const d of sb.extraDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

async function withIsolatedWorkspace(tag, fn) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN} (run npm run build:cli)`);
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c87-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "c80d.sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`,
  );
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c87-${tag}-w-`)));
  initGitRepo(ws);
  const sb = { runtimeDir, ws, extraRoots: [], extraDirs: [], pidLogs: [] };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await cleanupSandbox(sb);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  await sleep(50);
  for (const cleanup of bundleCleanups) {
    try {
      cleanup();
    } catch {
      // ignore
    }
  }
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Shared Black-Box Contract Assertions
// ---------------------------------------------------------------------------

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: JSON envelope must be an object`);
  assert.strictEqual(
    res.json.command,
    expectedCommand,
    `${label}: envelope.command must be ${JSON.stringify(expectedCommand)}, got ${JSON.stringify(res.json.command)}`,
  );
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be an object`);
  assert.strictEqual(typeof res.json.meta.workspaceRoot, "string", `${label}: meta.workspaceRoot must be string`);
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: meta.warnings must be array`);
}

function assertUsageRefusal(res, label, expectedCommand) {
  assert.strictEqual(
    res.status,
    2,
    `${label}: expected exit 2 usage refusal, got status=${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assertValidEnvelope(res, label, expectedCommand);
  assert.strictEqual(res.json.ok, false, `${label}: envelope.ok must be false`);
  assert.ok(res.json.error && typeof res.json.error === "object", `${label}: envelope.error must be object`);
  assert.strictEqual(
    res.json.error.code,
    "usage",
    `${label}: error.code must be "usage", got ${JSON.stringify(res.json.error.code)} (message=${res.json.error.message})`,
  );
}

/** Verify every UsageWindowEntry matches exact on-disk lines `startLine..endLine`
 *  byte-for-byte (with CRLF normalized to `\n`, zero dedenting). */
function assertUsageWindowsMatchDisk(usages, label) {
  assert.ok(Array.isArray(usages), `${label}: usages must be an array`);
  for (let i = 0; i < usages.length; i += 1) {
    const u = usages[i];
    assert.strictEqual(typeof u.file, "string", `${label}: usages[${i}].file must be string`);
    assert.ok(Number.isInteger(u.startLine) && u.startLine >= 1, `${label}: usages[${i}].startLine invalid: ${u.startLine}`);
    assert.ok(Number.isInteger(u.endLine) && u.endLine >= u.startLine, `${label}: usages[${i}].endLine invalid: ${u.endLine}`);
    assert.strictEqual(typeof u.text, "string", `${label}: usages[${i}].text must be string`);
    assert.ok(!u.text.includes("\r"), `${label}: usages[${i}].text must normalize CRLF to \\n (found \\r)`);

    const diskLines = normalizedDiskLines(u.file);
    assert.ok(
      u.endLine <= diskLines.length,
      `${label}: usages[${i}].endLine (${u.endLine}) exceeds file line count (${diskLines.length})`,
    );
    const expectedText = diskLines.slice(u.startLine - 1, u.endLine).join("\n");
    assert.strictEqual(
      u.text,
      expectedText,
      `${label}: usages[${i}] (${u.file}:${u.startLine}-${u.endLine}) must match disk lines verbatim (zero dedenting).\nExpected:\n${JSON.stringify(expectedText)}\nActual:\n${JSON.stringify(u.text)}`,
    );
    assert.strictEqual(
      u.endLine - u.startLine + 1,
      u.text.split("\n").length,
      `${label}: usages[${i}] line span must equal text line count`,
    );
  }
}

function assertBodySliceMatchesDisk(slice, filePath, label) {
  const diskLines = normalizedDiskLines(filePath);
  assert.ok(Number.isInteger(slice.startLine) && slice.startLine >= 1, `${label}: invalid startLine=${slice.startLine}`);
  assert.ok(
    Number.isInteger(slice.endLine) && slice.endLine >= slice.startLine && slice.endLine <= diskLines.length,
    `${label}: invalid endLine=${slice.endLine} (fileLines=${diskLines.length})`,
  );
  assert.ok(!slice.body.includes("\r"), `${label}: body must not contain \\r`);
  const expected = diskLines.slice(slice.startLine - 1, slice.endLine).join("\n");
  assert.strictEqual(
    slice.body,
    expected,
    `${label}: body (${slice.startLine}-${slice.endLine}) must match disk lines verbatim.\nExpected:\n${JSON.stringify(expected)}\nActual:\n${JSON.stringify(slice.body)}`,
  );
  assert.strictEqual(slice.endLine - slice.startLine + 1, slice.body.split("\n").length);
}

function assertImportsSliceMatchesDisk(importsSlice, fileText, label) {
  assert.ok(importsSlice && typeof importsSlice === "object", `${label}: imports slice must be an object`);
  const lines = fileText.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  assert.ok(Number.isInteger(importsSlice.startLine) && importsSlice.startLine >= 1, `${label}: invalid startLine=${importsSlice.startLine}`);
  assert.ok(
    Number.isInteger(importsSlice.endLine) &&
      importsSlice.endLine >= importsSlice.startLine &&
      importsSlice.endLine <= lines.length,
    `${label}: invalid endLine=${importsSlice.endLine} (fileLines=${lines.length})`,
  );
  assert.strictEqual(typeof importsSlice.text, "string", `${label}: imports.text must be string`);
  assert.ok(!importsSlice.text.includes("\r"), `${label}: imports.text must not contain \\r`);
  const expected = lines.slice(importsSlice.startLine - 1, importsSlice.endLine).join("\n");
  assert.strictEqual(
    importsSlice.text,
    expected,
    `${label}: imports.text (${importsSlice.startLine}-${importsSlice.endLine}) must match disk lines verbatim.\nExpected:\n${JSON.stringify(expected)}\nActual:\n${JSON.stringify(importsSlice.text)}`,
  );
  assert.strictEqual(
    importsSlice.endLine - importsSlice.startLine + 1,
    importsSlice.text.split("\n").length,
    `${label}: imports line span must match text line count`,
  );
}

// ===========================================================================
// SECTION 1: Pure Contract — `verbatimWindows.ts` export & `extractFileImports`
//            across all 5 languages (Rust, TS/JS, Go, Python, C#)
// ===========================================================================

test("Section 1.1: src/cli/verbatimWindows.ts exists and exports collectVerbatimWindows", () => {
  const mod = getVerbatimWindowsMod();
  assert.strictEqual(typeof mod.collectVerbatimWindows, "function");
});

test("Section 1.2: extractFileImports(fileText, languageId) extracts exact verbatim top-of-file imports across all 5 languages (Rust, TS/JS/TSX/JSX, Go, Python, C#)", async (t) => {
  const { extractFileImports } = getImportsSliceMod();

  const langRows = [
    {
      name: "Rust: //! docs + #![...] skipped; extern crate, use, pub use, pub(crate) use, pub(super) use, #[cfg]-attached use, multi-line brace group captured; stops before #[derive] struct / fn / mod",
      languageId: "rust",
      text: [
        "//! Module documentation for the shard router.", // L1
        "//! Second doc line.", // L2
        "#![allow(dead_code)]", // L3
        "", // L4
        "extern crate alloc;", // L5
        "use std::fmt;", // L6
        "pub use crate::api::Response;", // L7
        "pub(crate) use crate::internal::State;", // L8
        "pub(super) use super::parent::Helper;", // L9
        '#[cfg(feature = "extra")]', // L10
        "use crate::extra::Extra;", // L11
        "use crate::shard::{", // L12
        "    Alpha,", // L13
        "    nested::{", // L14
        "        Beta,", // L15
        "        Gamma,", // L16
        "    },", // L17
        "};", // L18
        "", // L19
        "#[derive(Debug)]", // L20
        "pub struct Engine {", // L21
        "    pub id: u64,", // L22
        "}", // L23
        "", // L24
        "pub fn run() {", // L25
        "    use std::io;", // L26
        "    let _ = std::mem::size_of::<io::Error>();", // L27
        "}", // L28
        "", // L29
        "mod inner {", // L30
        "    use std::fs;", // L31
        "}", // L32
        "",
      ].join("\n"),
      expectedStartLine: 5,
      expectedEndLine: 18,
      mustInclude: [
        "extern crate alloc;",
        "pub use crate::api::Response;",
        "pub(crate) use crate::internal::State;",
        "pub(super) use super::parent::Helper;",
        '#[cfg(feature = "extra")]',
        "use crate::extra::Extra;",
        "        Beta,",
      ],
      mustExclude: [
        "//!",
        "#![allow(dead_code)]",
        "#[derive(Debug)]",
        "pub struct Engine",
        "use std::io;",
        "mod inner",
      ],
    },
    {
      name: "TypeScript: leading comments + 'use strict' skipped; single, import type, multi-line, side-effect imports captured",
      languageId: "typescript",
      text: [
        "// File header comment", // L1
        "/*", // L2
        " * Block header comment", // L3
        " */", // L4
        '"use strict";', // L5
        "", // L6
        'import * as fs from "fs";', // L7
        'import type { Config, Entry } from "./types";', // L8
        "import {", // L9
        "  alpha,", // L10
        "  beta,", // L11
        '} from "./helpers";', // L12
        'import "./polyfill";', // L13
        "", // L14
        "export interface RecordItem {", // L15
        "  id: string;", // L16
        "}", // L17
        "", // L18
        "export function work(): number {", // L19
        "  return 1;", // L20
        "}", // L21
        "",
      ].join("\n"),
      expectedStartLine: 7,
      expectedEndLine: 13,
      mustInclude: [
        'import * as fs from "fs";',
        'import type { Config, Entry } from "./types";',
        "  alpha,",
        'import "./polyfill";',
      ],
      mustExclude: ["// File header", '"use strict";', "export interface RecordItem", "export function work"],
    },
    {
      name: "JavaScript: top-of-file ESM imports after 'use strict'",
      languageId: "javascript",
      text: [
        "'use strict';", // L1
        'import path from "node:path";', // L2
        "import {", // L3
        "  format,", // L4
        '} from "./fmt.js";', // L5
        "", // L6
        "export function render(x) { return format(path.basename(x)); }", // L7
        "",
      ].join("\n"),
      expectedStartLine: 2,
      expectedEndLine: 5,
      mustInclude: ['import path from "node:path";', "  format,"],
      mustExclude: ["'use strict';", "export function render"],
    },
    {
      name: "TSX (typescriptreact): top-of-file imports + type import",
      languageId: "typescriptreact",
      text: [
        'import type { FC } from "react";', // L1
        'import { Panel } from "./Panel";', // L2
        "", // L3
        "export const App: FC = () => null;", // L4
        "",
      ].join("\n"),
      expectedStartLine: 1,
      expectedEndLine: 2,
      mustInclude: ['import type { FC } from "react";', 'import { Panel } from "./Panel";'],
      mustExclude: ["export const App"],
    },
    {
      name: "JSX (javascriptreact): top-of-file imports",
      languageId: "javascriptreact",
      text: [
        "// UI widget", // L1
        'import { Card } from "./Card.jsx";', // L2
        "", // L3
        "export function Widget() { return null; }", // L4
        "",
      ].join("\n"),
      expectedStartLine: 2,
      expectedEndLine: 2,
      mustInclude: ['import { Card } from "./Card.jsx";'],
      mustExclude: ["// UI widget", "export function Widget"],
    },
    {
      name: "Go: package clause + single-line import + tab-indented grouped import (...) block",
      languageId: "go",
      text: [
        "// Package engine implements request routing.", // L1
        "package engine", // L2
        "", // L3
        'import "errors"', // L4
        "", // L5
        "import (", // L6
        '\t"context"', // L7
        '\t"fmt"', // L8
        "", // L9
        '\talias "example.com/pkg/sub"', // L10
        ")", // L11
        "", // L12
        "type Router struct {", // L13
        "\tName string", // L14
        "}", // L15
        "", // L16
        "func New(ctx context.Context) (*Router, error) {", // L17
        "\tif ctx == nil {", // L18
        '\t\treturn nil, errors.New("nil ctx")', // L19
        "\t}", // L20
        '\treturn &Router{Name: fmt.Sprint(alias.Tag)}, nil', // L21
        "}", // L22
        "",
      ].join("\n"),
      expectedStartLine: 2,
      expectedEndLine: 11,
      mustInclude: [
        "package engine",
        'import "errors"',
        "import (",
        '\t"context"',
        '\talias "example.com/pkg/sub"',
        ")",
      ],
      mustExclude: ["// Package engine", "type Router", "func New"],
    },
    {
      name: "Go: package clause + single-line import only",
      languageId: "go",
      text: [
        "package util", // L1
        "", // L2
        'import "fmt"', // L3
        "", // L4
        'func Hello() string { return fmt.Sprintf("hi") }', // L5
        "",
      ].join("\n"),
      expectedStartLine: 1,
      expectedEndLine: 3,
      mustInclude: ["package util", 'import "fmt"'],
      mustExclude: ["func Hello"],
    },
    {
      name: "Python: shebang + encoding comment + triple-quoted module docstring (containing 'import fake') skipped; import & parenthesized from...import captured",
      languageId: "python",
      text: [
        "#!/usr/bin/env python3", // L1
        "# -*- coding: utf-8 -*-", // L2
        '"""Module summary for pipeline.', // L3
        "", // L4
        "Example note: import fake_module_inside_docstring", // L5
        '"""', // L6
        "", // L7
        "from __future__ import annotations", // L8
        "import os", // L9
        "import sys as system", // L10
        "from typing import (", // L11
        "    Dict,", // L12
        "    List,", // L13
        "    Optional,", // L14
        ")", // L15
        "", // L16
        "MAX_RETRIES = 3", // L17
        "", // L18
        "def run() -> int:", // L19
        "    import json", // L20
        "    return len(json.dumps({}))", // L21
        "",
      ].join("\n"),
      expectedStartLine: 8,
      expectedEndLine: 15,
      mustInclude: [
        "from __future__ import annotations",
        "import os",
        "import sys as system",
        "from typing import (",
        "    Dict,",
        "    Optional,",
      ],
      mustExclude: [
        "#!/usr/bin/env python3",
        "fake_module_inside_docstring",
        "MAX_RETRIES",
        "import json",
      ],
    },
    {
      name: "C#: global using, using, using static, alias using, and file-scoped namespace X;",
      languageId: "csharp",
      text: [
        "// Copyright header", // L1
        "", // L2
        "global using System;", // L3
        "using System.Collections.Generic;", // L4
        "using static System.Math;", // L5
        "using Sb = System.Text.StringBuilder;", // L6
        "", // L7
        "namespace Demo.Core;", // L8
        "", // L9
        "public sealed class Processor", // L10
        "{", // L11
        "    public int Execute() => 1;", // L12
        "}", // L13
        "",
      ].join("\n"),
      expectedStartLine: 3,
      expectedEndLine: 8,
      mustInclude: [
        "global using System;",
        "using System.Collections.Generic;",
        "using static System.Math;",
        "using Sb = System.Text.StringBuilder;",
        "namespace Demo.Core;",
      ],
      mustExclude: ["// Copyright header", "public sealed class Processor"],
    },
    {
      name: "C#: top-of-file using directives stop before block-scoped namespace",
      languageId: "csharp",
      text: [
        "using System;", // L1
        "using System.IO;", // L2
        "", // L3
        "namespace Demo.Legacy", // L4
        "{", // L5
        "    public class LegacyWorker {}", // L6
        "}", // L7
        "",
      ].join("\n"),
      expectedStartLine: 1,
      expectedEndLine: 2,
      mustInclude: ["using System;", "using System.IO;"],
      mustExclude: ["namespace Demo.Legacy", "LegacyWorker"],
    },
  ];

  for (const row of langRows) {
    await t.test(row.name, () => {
      const slice = extractFileImports(row.text, row.languageId);
      assertImportsSliceMatchesDisk(slice, row.text, row.name);
      assert.strictEqual(
        slice.startLine,
        row.expectedStartLine,
        `${row.name}: startLine expected ${row.expectedStartLine}, got ${slice.startLine}\ntext:\n${slice.text}`,
      );
      assert.strictEqual(
        slice.endLine,
        row.expectedEndLine,
        `${row.name}: endLine expected ${row.expectedEndLine}, got ${slice.endLine}\ntext:\n${slice.text}`,
      );
      assert.notStrictEqual(slice.truncated, true, `${row.name}: small import header must not set truncated: true`);
      for (const needle of row.mustInclude) {
        assert.ok(slice.text.includes(needle), `${row.name}: imports.text missing ${JSON.stringify(needle)}:\n${slice.text}`);
      }
      for (const forbidden of row.mustExclude) {
        assert.ok(!slice.text.includes(forbidden), `${row.name}: imports.text must exclude ${JSON.stringify(forbidden)}:\n${slice.text}`);
      }
    });
  }

  await t.test("Rust stops cleanly before every non-import item kind (struct, enum, fn, impl, trait, type, const, static, mod {)", () => {
    const stoppers = [
      ["struct", "pub struct S;"],
      ["enum", "pub enum E { A }"],
      ["fn", "pub fn f() { use std::io; }"],
      ["impl", "impl S { fn m() {} }"],
      ["trait", "pub trait T { fn m(&self); }"],
      ["type", "pub type Alias = u64;"],
      ["const", "pub const LIMIT: usize = 8;"],
      ["static", "pub static FLAG: bool = true;"],
      ["mod block", "mod inner {\n    use std::path::Path;\n}"],
    ];
    for (const [kind, itemCode] of stoppers) {
      const src = [
        "use std::fmt;", // L1
        "", // L2
        itemCode, // L3+
        "",
        "use std::collections::HashMap;", // trailing use after non-import item must NOT be pulled in
        "",
      ].join("\n");
      const slice = extractFileImports(src, "rust");
      assertImportsSliceMatchesDisk(slice, src, `rust stopper [${kind}]`);
      assert.strictEqual(slice.startLine, 1, `rust stopper [${kind}]: startLine must be 1`);
      assert.strictEqual(slice.endLine, 1, `rust stopper [${kind}]: endLine must stop at line 1, got ${slice.endLine}`);
      assert.strictEqual(slice.text, "use std::fmt;");
    }
  });
});

test("Section 1.3: extractFileImports handles zero-import files (-> undefined), CRLF normalization, and MAX_IMPORT_LINES = 120 cap", async (t) => {
  const { extractFileImports } = getImportsSliceMod();

  await t.test("zero-import files across all 5 languages return undefined cleanly (never invent lines)", () => {
    const emptyCases = [
      ["empty file (rust)", "rust", ""],
      [
        "Rust only //! + #![...] + function-local use",
        "rust",
        "//! doc\n#![allow(dead_code)]\n\npub fn main() {\n    use std::fmt;\n    let _ = std::mem::size_of::<fmt::Error>();\n}\n",
      ],
      ["TypeScript comments + export fn only", "typescript", "// comment\n\"use strict\";\nexport function add(a: number, b: number): number { return a + b; }\n"],
      ["Go package-only with zero import statements", "go", "// Package bare\npackage bare\n\nfunc Add(a, b int) int { return a + b }\n"],
      ["Python shebang + docstring + def only", "python", "#!/usr/bin/env python3\n\"\"\"Doc only.\"\"\"\n\ndef add(a: int, b: int) -> int:\n    return a + b\n"],
      ["C# comments + class only", "csharp", "// no usings\npublic class Bare { public int X => 1; }\n"],
    ];
    for (const [name, lang, src] of emptyCases) {
      const got = extractFileImports(src, lang);
      assert.strictEqual(
        got,
        undefined,
        `zero-imports [${name}]: expected undefined, got ${JSON.stringify(got)}`,
      );
    }
  });

  await t.test("CRLF input normalizes to \\n while preserving exact leading spaces and tabs", () => {
    const goCrlf =
      "package crlfpkg\r\n\r\nimport (\r\n\t\"fmt\"\r\n\t\"strings\"\r\n)\r\n\r\nfunc Work() {}\r\n";
    const goSlice = extractFileImports(goCrlf, "go");
    assertImportsSliceMatchesDisk(goSlice, goCrlf, "go CRLF");
    assert.strictEqual(goSlice.startLine, 1);
    assert.strictEqual(goSlice.endLine, 6);
    assert.strictEqual(goSlice.text, 'package crlfpkg\n\nimport (\n\t"fmt"\n\t"strings"\n)');

    const pyCrlf =
      "#!/usr/bin/env python3\r\nfrom typing import (\r\n    Dict,\r\n    List,\r\n)\r\n\r\ndef run():\r\n    pass\r\n";
    const pySlice = extractFileImports(pyCrlf, "python");
    assertImportsSliceMatchesDisk(pySlice, pyCrlf, "python CRLF");
    assert.strictEqual(pySlice.startLine, 2);
    assert.strictEqual(pySlice.endLine, 5);
    assert.strictEqual(pySlice.text, "from typing import (\n    Dict,\n    List,\n)");
  });

  await t.test("MAX_IMPORT_LINES = 120 boundary: 120 lines not truncated, 121 and 145 lines capped at 120 with truncated: true", () => {
    const mkRustUses = (n, leadingComments = 0) => {
      const lines = [];
      for (let i = 0; i < leadingComments; i += 1) {
        lines.push(`//! Header line ${i + 1}`);
      }
      for (let i = 1; i <= n; i += 1) {
        lines.push(`use crate::m${String(i).padStart(3, "0")}::Item${String(i).padStart(3, "0")};`);
      }
      lines.push("", "pub fn sentinel() -> usize { 1 }", "");
      return lines.join("\n");
    };

    // Exactly 120 import lines -> NOT truncated
    const src120 = mkRustUses(120);
    const slice120 = extractFileImports(src120, "rust");
    assertImportsSliceMatchesDisk(slice120, src120, "120 lines");
    assert.strictEqual(slice120.startLine, 1);
    assert.strictEqual(slice120.endLine, 120);
    assert.strictEqual(slice120.text.split("\n").length, 120);
    assert.notStrictEqual(slice120.truncated, true, "exactly 120 import lines must NOT set truncated: true");

    // 121 import lines -> capped at 120, truncated: true
    const src121 = mkRustUses(121);
    const slice121 = extractFileImports(src121, "rust");
    assertImportsSliceMatchesDisk(slice121, src121, "121 lines");
    assert.strictEqual(slice121.startLine, 1);
    assert.strictEqual(slice121.endLine, 120);
    assert.strictEqual(slice121.text.split("\n").length, 120);
    assert.strictEqual(slice121.truncated, true, "121 import lines must set truncated: true");
    assert.ok(!slice121.text.includes("Item121"), "line 121 must be omitted after cap");

    // 145 import lines starting after 3 //! doc comment lines -> lines 4..123 (120 lines), truncated: true
    const src145 = mkRustUses(145, 3);
    const slice145 = extractFileImports(src145, "rust");
    assertImportsSliceMatchesDisk(slice145, src145, "145 lines after 3 doc lines");
    assert.strictEqual(slice145.startLine, 4);
    assert.strictEqual(slice145.endLine, 123);
    assert.strictEqual(slice145.text.split("\n").length, 120);
    assert.strictEqual(slice145.truncated, true);
    assert.ok(slice145.text.includes("Item001") && slice145.text.includes("Item120"));
    assert.ok(!slice145.text.includes("Item121"));
  });
});

// ===========================================================================
// SECTION 2: CLI Usage Validation & Flag Refusals (Exit 2, error.code="usage")
// ===========================================================================

test("Section 2.1: table-driven invalid --context bounds & callers --context without --usages refuse with exit 2 usage without spawning c80d", async () => {
  await withIsolatedWorkspace("usage", async (sb) => {
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", noEmit: true }, include: ["src"] }),
      "src/sample.ts": "export function alpha(x: number): number {\n  return x + 1;\n}\n",
    });

    const rows = [
      // callers: --context without --usages MUST refuse
      { label: "callers --context 2 without --usages", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--context", "2", "--json"] },
      { label: "callers --context 0 without --usages", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--context", "0", "--json"] },
      { label: "callers --context=2 without --usages", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--context=2", "--json"] },

      // callers --usages: invalid --context values
      { label: "callers --usages --context -1", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--usages", "--context", "-1", "--json"] },
      { label: "callers --usages --context 21", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--usages", "--context", "21", "--json"] },
      { label: "callers --usages --context abc", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--usages", "--context", "abc", "--json"] },
      { label: "callers --usages --context 1.5", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--usages", "--context", "1.5", "--json"] },
      { label: "callers --usages --context= (empty)", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--usages", "--context=", "--json"] },
      { label: "callers --usages --context missing value", cmd: "callers", args: ["callers", "src/sample.ts::alpha", "--usages", "--context", "--json"] },

      // body: invalid --context values
      { label: "body --context -1", cmd: "body", args: ["body", "src/sample.ts::alpha", "--context", "-1", "--json"] },
      { label: "body --context 21", cmd: "body", args: ["body", "src/sample.ts::alpha", "--context", "21", "--json"] },
      { label: "body --context foo", cmd: "body", args: ["body", "src/sample.ts::alpha", "--context", "foo", "--json"] },
      { label: "body --context 2.5", cmd: "body", args: ["body", "src/sample.ts::alpha", "--context", "2.5", "--json"] },
      { label: "body --context= (empty)", cmd: "body", args: ["body", "src/sample.ts::alpha", "--context=", "--json"] },
      { label: "body --context missing value", cmd: "body", args: ["body", "src/sample.ts::alpha", "--context", "--json"] },

      // pack: invalid --context values (with and without --usages)
      { label: "pack --context -1", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--context", "-1", "--json"] },
      { label: "pack --context 21", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--context", "21", "--json"] },
      { label: "pack --context foo", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--context", "foo", "--json"] },
      { label: "pack --context 2.5", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--context", "2.5", "--json"] },
      { label: "pack --context= (empty)", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--context=", "--json"] },
      { label: "pack --usages --context -1", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--usages", "--context", "-1", "--json"] },
      { label: "pack --usages --context 21", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--usages", "--context", "21", "--json"] },
      { label: "pack --usages --context abc", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--usages", "--context", "abc", "--json"] },
      { label: "pack --usages --context 1.5", cmd: "pack", args: ["pack", "src/sample.ts::alpha", "--usages", "--context", "1.5", "--json"] },
    ];

    for (const row of rows) {
      const res = await runC80(row.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assertUsageRefusal(res, row.label, row.cmd);
    }

    // Non-JSON usage refusal also exits 2 cleanly.
    const textRefusal = await runC80(["callers", "src/sample.ts::alpha", "--context", "2"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(textRefusal.status, 2, `non-JSON refusal must exit 2, got ${textRefusal.status}`);
    assert.ok((textRefusal.stdout + textRefusal.stderr).trim().length > 0, "non-JSON refusal must emit diagnostic text");

    // Usage refusals must NOT have spawned c80d.
    const statusRes = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statusRes.status, 0);
    assert.strictEqual(statusRes.json.result.running, false, "usage refusals must not spawn c80d");
  });
});

// ===========================================================================
// SECTION 3: Verbatim Usage Windows Wire Proof (Fake Stdio `gopls` via CLI)
// ===========================================================================

// Configurable fake stdio `gopls` reading its reference table from a JSON
// scenario file on disk (re-read on every `textDocument/references` call so a
// single warm daemon cleanly exercises all verbatim-window edge cases!).
const FAKE_GOPLS_VERBATIM_SCRIPT = `#!${process.execPath}
"use strict";
const fs = require("fs");
const path = require("path");
const { fileURLToPath, pathToFileURL } = require("url");

if (process.argv.includes("version")) {
  process.stdout.write("golang.org/x/tools/gopls v0.16.0\\n");
  process.exit(0);
}

const pidLog = process.env.FAKE_GOPLS_PID_LOG;
const scenarioFile = process.env.FAKE_GOPLS_SCENARIO;
if (pidLog) {
  try { fs.appendFileSync(pidLog, String(process.pid) + "\\n"); } catch {}
}

const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "utf8");
  try { process.stdout.write(Buffer.concat([header, body])); } catch {}
};

let rootDir = null;
const mkRange = (l, c1, c2) => ({ start: { line: l, character: c1 }, end: { line: l, character: c2 } });

const loadScenario = () => {
  if (!scenarioFile || !fs.existsSync(scenarioFile)) return { refs: [] };
  try { return JSON.parse(fs.readFileSync(scenarioFile, "utf8")); } catch { return { refs: [] }; }
};

const handleMessage = (msg) => {
  if (msg.method === "initialize" && msg.id !== undefined) {
    const uri = (msg.params && msg.params.rootUri) || "";
    if (uri) { try { rootDir = fileURLToPath(uri); } catch {} }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 2,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          callHierarchyProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === "shutdown" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") {
    process.exit(0);
  }
  if (msg.id === undefined) return;

  if (msg.method === "textDocument/documentSymbol") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "Target",
          kind: 12,
          range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
          selectionRange: mkRange(2, 5, 11),
          children: [],
        },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/prepareCallHierarchy") {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "Target",
          kind: 12,
          uri,
          range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
          selectionRange: mkRange(2, 5, 11),
        },
      ],
    });
    return;
  }
  if (msg.method === "callHierarchy/incomingCalls") {
    const sc = loadScenario();
    const calls = (sc.callers || []).map((c) => ({
      from: {
        name: c.name,
        kind: 12,
        uri: pathToFileURL(path.join(rootDir, c.rel)).href,
        range: mkRange(c.line0, 0, 20),
        selectionRange: mkRange(c.line0, 0, Math.min(10, c.name.length)),
      },
      fromRanges: [mkRange(c.line0, 4, 10)],
    }));
    send({ jsonrpc: "2.0", id: msg.id, result: calls });
    return;
  }
  if (msg.method === "textDocument/references") {
    const sc = loadScenario();
    const refs = (sc.refs || []).map((r) => ({
      uri: pathToFileURL(path.join(rootDir, r.rel)).href,
      range: mkRange(r.line0, r.char0 || 0, (r.char0 || 0) + 6),
    }));
    send({ jsonrpc: "2.0", id: msg.id, result: refs });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: [] });
};

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const header = buf.slice(0, sep).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.slice(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const body = buf.slice(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.slice(sep + 4 + len);
    try { handleMessage(JSON.parse(body)); } catch {}
  }
});
`;

test("Section 3.1 [CLI Wire Proof via fake stdio gopls]: verbatim indentation (mixed tabs+spaces & 12-space), CRLF normalization, edge blank trimming, overlapping/adjacent coalescing, identical-trimmed-text retention vs identical-range dedupe, maxChars whole-window drop, and --context 0/2/5/20", async (t) => {
  await withIsolatedWorkspace("wire-verb", async (sb) => {
    const fakeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c87-fgo-")));
    sb.extraDirs.push(fakeDir);
    fs.writeFileSync(path.join(fakeDir, "gopls"), FAKE_GOPLS_VERBATIM_SCRIPT, { mode: 0o755 });
    const pidLog = path.join(fakeDir, "pids.log");
    const scenarioFile = path.join(fakeDir, "scenario.json");
    sb.pidLogs.push(pidLog);

    // 1. Mixed tabs+spaces, 12-space indents, CRLF line endings, blank edge lines, internal blank lines
    const crlfLines = [
      "package pkg", // L1
      "", // L2
      "func mixedIndentCase() {", // L3
      "\tif cond {", // L4
      "\t  \tif deep {", // L5
      "            _ = Target(101) // mixed-and-12-space", // L6 (site 1: line0=5)
      "\t  \t}", // L7
      "\t}", // L8
      "}", // L9
      "", // L10
      "func trailingBlankEdgeCase() {", // L11
      "\tpreAnchorA()", // L12
      "\tpreAnchorB()", // L13
      "\t  Target(202) // trailing-blank-below", // L14 (site 2: line0=13)
      "\tpostAnchor()", // L15
      "", // L16 <- trailing blank outside target line with --context 2
      "}", // L17
      "", // L18
      "func internalBlankCase() {", // L19
      "\tbeforeGap()", // L20
      "", // L21 <- internal blank inside window (MUST stay!)
      "\t\tTarget(303) // internal-blanks", // L22 (site 3: line0=21)
      "", // L23 <- internal blank inside window (MUST stay!)
      "\tafterGap()", // L24
      "}", // L25
      "", // L26
      "func surroundedByBlanks() {", // L27
      "", // L28
      "", // L29
      "\t  Target(404) // target-line-never-trimmed", // L30 (site 4: line0=29)
      "", // L31
      "", // L32
      "}", // L33
      "",
    ];
    const crlfContent = crlfLines.join("\r\n");

    // 2. Coalescing fixture (zero blank lines across lines 1..42 so ranges are exact)
    const coalesceLines = [];
    for (let i = 1; i <= 42; i += 1) {
      if (i === 1) coalesceLines.push("package pkg");
      else if (i === 10) coalesceLines.push("        _ = Target(10) // overlap_A");
      else if (i === 13) coalesceLines.push("        _ = Target(13) // overlap_B");
      else if (i === 22) coalesceLines.push("\t\t_ = Target(22) // adjacent_C");
      else if (i === 27) coalesceLines.push("\t\t_ = Target(27) // adjacent_D");
      else if (i === 36) coalesceLines.push("            _ = Target(36) // separated_E");
      else coalesceLines.push(`    // filler_line_${String(i).padStart(2, "0")}`);
    }

    // 3. Identical-trimmed-text vs identical-(file, startLine, endLine) fixture
    const dedupeLines = ["package pkg"];
    for (let i = 2; i <= 60; i += 1) {
      if (i === 11) dedupeLines.push("    if ready {");
      else if (i === 12) dedupeLines.push("        _ = Target(777)");
      else if (i === 13) dedupeLines.push("    }");
      else if (i === 31) dedupeLines.push("        if ready {");
      else if (i === 32) dedupeLines.push("            _ = Target(777)");
      else if (i === 33) dedupeLines.push("        }");
      else if (i === 51) dedupeLines.push("    if ready {");
      else if (i === 52) dedupeLines.push("        _ = Target(777)");
      else if (i === 53) dedupeLines.push("    }");
      else dedupeLines.push(`// pad_${String(i).padStart(2, "0")}`);
    }

    // 4. maxChars whole-window drop fixture (6 sites spaced 20 lines apart:
    //    site 0 compact ~250 chars; sites 1..5 each ~2600 chars so 6 sites > 13,000 chars)
    const bigLines = ["package pkg"];
    const longPad = "x".repeat(480);
    for (let i = 2; i <= 140; i += 1) {
      if (i >= 8 && i <= 12) {
        bigLines.push(i === 10 ? "    _ = Target(0) // compact_window_0" : `    // compact_${i}`);
      } else if (i === 30 || i === 50 || i === 70 || i === 90 || i === 110) {
        bigLines.push(`        _ = Target(${i}) // ${longPad}`);
      } else if (
        (i >= 28 && i <= 32) ||
        (i >= 48 && i <= 52) ||
        (i >= 68 && i <= 72) ||
        (i >= 88 && i <= 92) ||
        (i >= 108 && i <= 112)
      ) {
        bigLines.push(`        // heavy_context_${i}_${longPad}`);
      } else {
        bigLines.push(`// gap_${i}`);
      }
    }

    // 5. --context 0/2/5/20 bounds fixture (55 compact lines, call site at line 28)
    const boundsLines = ["package pkg"];
    for (let i = 2; i <= 55; i += 1) {
      boundsLines.push(
        i === 28
          ? "\t  \t_ = Target(28) // bounds_center"
          : `    // bounds_line_${String(i).padStart(2, "0")}`,
      );
    }

    writeFiles(sb.ws, {
      "go.mod": "module example.com/verbwire\n\ngo 1.21\n",
      "pkg/target.go": "package pkg\n\nfunc Target(v int) int {\n\treturn v + 1\n}\n",
      "pkg/crlf_indent.go": crlfContent,
      "pkg/coalesce.go": coalesceLines.join("\n") + "\n",
      "pkg/dedupe.go": dedupeLines.join("\n") + "\n",
      "pkg/big_windows.go": bigLines.join("\n") + "\n",
      "pkg/bounds.go": boundsLines.join("\n") + "\n",
    });

    const envExtra = {
      PATH: `${fakeDir}${path.delimiter}${PATH_WITH_BIN}`,
      FAKE_GOPLS_PID_LOG: pidLog,
      FAKE_GOPLS_SCENARIO: scenarioFile,
      GOPROXY: "off",
      GOWORK: "off",
    };

    const setScenario = (sc) => fs.writeFileSync(scenarioFile, JSON.stringify(sc), "utf8");

    await t.test("3.1a: mixed tabs+spaces, 12-space indent, CRLF -> \\n, edge blank trimming, internal blank preservation, declaration exclusion, and text format", async () => {
      setScenario({
        callers: [{ name: "mixedIndentCase", rel: "pkg/crlf_indent.go", line0: 5 }],
        refs: [
          // Include the declaration line itself to prove exclusion!
          { rel: "pkg/target.go", line0: 2, char0: 5 },
          { rel: "pkg/crlf_indent.go", line0: 5, char0: 16 },
          { rel: "pkg/crlf_indent.go", line0: 13, char0: 3 },
          { rel: "pkg/crlf_indent.go", line0: 21, char0: 2 },
          { rel: "pkg/crlf_indent.go", line0: 29, char0: 3 },
        ],
      });

      const jsonRes = await runC80(["callers", "pkg/target.go::Target", "--usages", "--wait-ready", "20000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assert.strictEqual(jsonRes.status, 0, `wire callers failed: ${jsonRes.stdout}\n${jsonRes.stderr}`);
      assertValidEnvelope(jsonRes, "3.1a json", "callers");

      const usages = jsonRes.json.result.usages;
      assertUsageWindowsMatchDisk(usages, "3.1a");
      assert.strictEqual(usages.length, 4, `expected 4 usage windows (declaration excluded), got ${usages.length}: ${JSON.stringify(usages)}`);
      assert.ok(
        usages.every((u) => !u.file.endsWith("target.go")),
        `declaration site in target.go must be excluded: ${JSON.stringify(usages)}`,
      );

      // Site 1: mixed \t  \t and 12-space indent preserved byte-for-byte
      const w1 = usages.find((u) => u.text.includes("Target(101)"));
      assert.ok(w1, "missing mixed-indent window");
      assert.strictEqual(w1.startLine, 4);
      assert.strictEqual(w1.endLine, 8);
      assert.ok(w1.text.includes("\n\t  \tif deep {\n            _ = Target(101) // mixed-and-12-space\n\t  \t}\n"), `mixed tabs+spaces & 12-space indent corrupted:\n${JSON.stringify(w1.text)}`);

      // Site 2: trailing blank line L16 trimmed outside target L14 -> endLine === 15
      const w2 = usages.find((u) => u.text.includes("Target(202)"));
      assert.ok(w2, "missing trailing-blank-edge window");
      assert.strictEqual(w2.startLine, 12);
      assert.strictEqual(w2.endLine, 15, `trailing blank L16 must be trimmed; got ${w2.startLine}-${w2.endLine}`);
      assert.ok(w2.text.includes("\t  Target(202) // trailing-blank-below"), "mixed tab+2-space indent must survive");

      // Site 3: internal blank lines L21 & L23 preserved between non-blank L20 & L24
      const w3 = usages.find((u) => u.text.includes("Target(303)"));
      assert.ok(w3, "missing internal-blank window");
      assert.strictEqual(w3.startLine, 20);
      assert.strictEqual(w3.endLine, 24);
      assert.strictEqual(w3.text, "\tbeforeGap()\n\n\t\tTarget(303) // internal-blanks\n\n\tafterGap()");

      // Site 4: target line L30 surrounded by blanks -> trailing blanks L31..L32 trimmed, target L30 preserved
      const w4 = usages.find((u) => u.text.includes("Target(404)"));
      assert.ok(w4, "missing blank-surrounded target window");
      assert.strictEqual(w4.endLine, 30, `trailing blanks below L30 must be trimmed; got endLine=${w4.endLine}`);
      assert.ok(w4.startLine <= 30, `target line L30 must remain inside window; got startLine=${w4.startLine}`);
      assert.ok(w4.text.includes("\t  Target(404) // target-line-never-trimmed"));

      // Text output format: `${displayPath}:${startLine}-${endLine}\n${text}` verbatim
      const textRes = await runC80(["callers", "pkg/target.go::Target", "--usages"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assert.strictEqual(textRes.status, 0);
      for (const u of usages) {
        const expectedBlock = `${displayRelPath(u.file, sb.ws)}:${u.startLine}-${u.endLine}\n${u.text}`;
        assert.ok(
          textRes.stdout.includes(expectedBlock),
          `callers text output missing exact verbatim block:\n${JSON.stringify(expectedBlock)}\nActual stdout:\n${JSON.stringify(textRes.stdout)}`,
        );
      }
    });

    await t.test("3.1b: overlapping and adjacent usage windows coalesce cleanly (even when refs arrive unsorted), while separated windows stay distinct", async () => {
      // Deliberately provide refs out of line order!
      setScenario({
        callers: [],
        refs: [
          { rel: "pkg/coalesce.go", line0: 12, char0: 12 }, // L13 (overlaps L10)
          { rel: "pkg/coalesce.go", line0: 9, char0: 12 }, // L10
          { rel: "pkg/coalesce.go", line0: 26, char0: 6 }, // L27 (adjacent to L22: 20..24 + 25..29)
          { rel: "pkg/coalesce.go", line0: 21, char0: 6 }, // L22
          { rel: "pkg/coalesce.go", line0: 35, char0: 16 }, // L36 (separated: 34..38)
        ],
      });

      const res = await runC80(["callers", "pkg/target.go::Target", "--usages", "--context", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assert.strictEqual(res.status, 0);
      assertValidEnvelope(res, "3.1b coalesce", "callers");

      const usages = res.json.result.usages;
      assertUsageWindowsMatchDisk(usages, "3.1b coalesce");
      assert.strictEqual(
        usages.length,
        3,
        `expected exactly 3 windows after coalescing overlapping (8..15) + adjacent (20..29) + separated (34..38), got ${usages.length}: ${JSON.stringify(usages.map((u) => [u.startLine, u.endLine]))}`,
      );
      const ranges = usages
        .map((u) => [u.startLine, u.endLine])
        .sort((a, b) => a[0] - b[0]);
      assert.deepStrictEqual(ranges, [
        [8, 15],
        [20, 29],
        [34, 38],
      ]);
      const combined = usages.map((u) => u.text).join("\n");
      for (const marker of ["overlap_A", "overlap_B", "adjacent_C", "adjacent_D", "separated_E"]) {
        assert.ok(combined.includes(marker), `coalesced windows missing call site ${marker}`);
      }
    });

    await t.test("3.1c: distinct sites with identical trimmed (or identical verbatim) text are NOT deduplicated; identical (file, startLine, endLine) ranges ARE deduplicated", async () => {
      setScenario({
        callers: [],
        refs: [
          { rel: "pkg/dedupe.go", line0: 11, char0: 12 }, // L12 (8-space indent)
          { rel: "pkg/dedupe.go", line0: 31, char0: 16 }, // L32 (12-space indent, identical trimmed text!)
          { rel: "pkg/dedupe.go", line0: 51, char0: 12 }, // L52 (8-space indent, identical verbatim text!)
          { rel: "pkg/dedupe.go", line0: 51, char0: 18 }, // L52 duplicate ref -> identical (file, 51, 53) range!
        ],
      });

      const res = await runC80(["callers", "pkg/target.go::Target", "--usages", "--context", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assert.strictEqual(res.status, 0);
      assertValidEnvelope(res, "3.1c dedupe", "callers");

      const usages = res.json.result.usages;
      assertUsageWindowsMatchDisk(usages, "3.1c dedupe");
      assert.strictEqual(
        usages.length,
        3,
        `expected 3 distinct line-range windows (duplicate L52 collapsed, identical-text L12/L32/L52 all kept), got ${usages.length}: ${JSON.stringify(usages.map((u) => [u.startLine, u.endLine]))}`,
      );
      const ranges = usages
        .map((u) => [u.startLine, u.endLine])
        .sort((a, b) => a[0] - b[0]);
      assert.deepStrictEqual(ranges, [
        [11, 13],
        [31, 33],
        [51, 53],
      ]);
      const w32 = usages.find((u) => u.startLine === 31);
      assert.ok(w32.text.includes("            _ = Target(777)"), "L32 must keep exact 12-space indent");
    });

    await t.test("3.1d: maxChars ceiling drops whole windows (never cuts mid-line)", async () => {
      setScenario({
        callers: [],
        refs: [
          { rel: "pkg/big_windows.go", line0: 9, char0: 8 },
          { rel: "pkg/big_windows.go", line0: 29, char0: 12 },
          { rel: "pkg/big_windows.go", line0: 49, char0: 12 },
          { rel: "pkg/big_windows.go", line0: 69, char0: 12 },
          { rel: "pkg/big_windows.go", line0: 89, char0: 12 },
          { rel: "pkg/big_windows.go", line0: 109, char0: 12 },
        ],
      });

      const res = await runC80(["callers", "pkg/target.go::Target", "--usages", "--context", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra,
      });
      assert.strictEqual(res.status, 0);
      assertValidEnvelope(res, "3.1d maxChars", "callers");

      const usages = res.json.result.usages;
      assert.ok(
        usages.length >= 1 && usages.length < 6,
        `maxChars ceiling must drop whole windows from 6 giant sites (>13KB total), got ${usages.length} windows`,
      );
      // Every retained window must match disk startLine..endLine byte-for-byte (ZERO mid-line cut!).
      assertUsageWindowsMatchDisk(usages, "3.1d maxChars");
    });

    await t.test("3.1e: --context 0, default (2), 5, and upper bound 20 on callers --usages", async () => {
      setScenario({
        callers: [],
        refs: [{ rel: "pkg/bounds.go", line0: 27, char0: 7 }], // 1-based line 28
      });

      const cases = [
        { label: "context 0", args: ["--context", "0"], startLine: 28, endLine: 28 },
        { label: "default (2)", args: [], startLine: 26, endLine: 30 },
        { label: "context 5", args: ["--context", "5"], startLine: 23, endLine: 33 },
        { label: "context 20", args: ["--context", "20"], startLine: 8, endLine: 48 },
      ];
      for (const c of cases) {
        const res = await runC80(["callers", "pkg/target.go::Target", "--usages", ...c.args, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra,
        });
        assert.strictEqual(res.status, 0, `${c.label} failed: ${res.stdout}\n${res.stderr}`);
        assertValidEnvelope(res, `3.1e ${c.label}`, "callers");
        const usages = res.json.result.usages;
        assertUsageWindowsMatchDisk(usages, `3.1e ${c.label}`);
        assert.strictEqual(usages.length, 1, `${c.label}: expected 1 usage window`);
        assert.strictEqual(usages[0].startLine, c.startLine, `${c.label}: startLine mismatch`);
        assert.strictEqual(usages[0].endLine, c.endLine, `${c.label}: endLine mismatch`);
        assert.ok(
          usages[0].text.includes("\t  \t_ = Target(28) // bounds_center"),
          `${c.label}: exact mixed indentation must be preserved`,
        );
      }
    });
  });
});

// ===========================================================================
// SECTION 4: Rust Multi-Arm `#[cfg(...)]` `BodyVariant`s with `--context`,
//            `--raw`, and `--with-imports` (Fake Stdio `rust-analyzer` CLI)
// ===========================================================================

const FAKE_RA_CFG_SCRIPT = `#!${process.execPath}
"use strict";
const fs = require("fs");

const pidLog = process.env.FAKE_RA_PID_LOG;
const symbolsFile = process.env.FAKE_RA_SYMBOLS;
if (pidLog) {
  try { fs.appendFileSync(pidLog, String(process.pid) + "\\n"); } catch {}
}

const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "utf8");
  try { process.stdout.write(Buffer.concat([header, body])); } catch {}
};

const handleMessage = (msg) => {
  if (msg.method === "initialize" && msg.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 2,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          callHierarchyProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === "initialized") {
    // Signal cachePriming complete so raLspClient.whenReady() resolves immediately.
    send({
      jsonrpc: "2.0",
      method: "$/progress",
      params: { token: "rustAnalyzer/cachePriming", value: { kind: "begin", title: "Indexing" } },
    });
    send({
      jsonrpc: "2.0",
      method: "$/progress",
      params: { token: "rustAnalyzer/cachePriming", value: { kind: "end" } },
    });
    return;
  }
  if (msg.method === "shutdown" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") {
    process.exit(0);
  }
  if (msg.id === undefined) return;

  if (msg.method === "rust-analyzer/analyzerStatus") {
    send({ jsonrpc: "2.0", id: msg.id, result: "ready" });
    return;
  }
  if (msg.method === "textDocument/documentSymbol") {
    let syms = [];
    if (symbolsFile && fs.existsSync(symbolsFile)) {
      syms = JSON.parse(fs.readFileSync(symbolsFile, "utf8"));
    }
    send({ jsonrpc: "2.0", id: msg.id, result: syms });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: [] });
};

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const header = buf.slice(0, sep).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.slice(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const body = buf.slice(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.slice(sep + 4 + len);
    try { handleMessage(JSON.parse(body)); } catch {}
  }
});
`;

test("Section 4.1 [CLI Wire Proof via fake stdio rust-analyzer]: Rust #[cfg] multi-arm c80 body expands/clamps each BodyVariant independently with --context, renders --raw verbatim, and emits --with-imports", async () => {
  await withIsolatedWorkspace("wire-ra-cfg", async (sb) => {
    const fakeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c87-fra-")));
    sb.extraDirs.push(fakeDir);
    fs.writeFileSync(path.join(fakeDir, "rust-analyzer"), FAKE_RA_CFG_SCRIPT, { mode: 0o755 });
    const pidLog = path.join(fakeDir, "pids.log");
    const symbolsFile = path.join(fakeDir, "symbols.json");
    sb.pidLogs.push(pidLog);

    const limitsRs = [
      "//! Limits module doc.", // L1
      "#![allow(dead_code)]", // L2
      "", // L3
      "use std::fmt;", // L4
      '#[cfg(feature = "extra")]', // L5
      "use std::io;", // L6
      "use std::collections::{", // L7
      "    BTreeMap,", // L8
      "    HashMap,", // L9
      "};", // L10
      "", // L11
      "pub struct Limits {", // L12
      "    pub max_bytes: usize,", // L13
      "}", // L14
      "", // L15
      "impl Limits {", // L16
      "    pub const ANCHOR_BEFORE_ARM0_A: usize = 1;", // L17
      "    pub const ANCHOR_BEFORE_ARM0_B: usize = 2;", // L18
      "    /// Arm 0 doc.", // L19
      '    #[cfg(feature = "fast-path")]', // L20
      "    pub fn largest_charge(&self) -> usize {", // L21
      "        self.max_bytes * 2", // L22
      "    }", // L23
      "    pub const ANCHOR_AFTER_ARM0_A: usize = 3;", // L24
      "    pub const ANCHOR_AFTER_ARM0_B: usize = 4;", // L25
      "", // L26
      "    pub fn gap_sentinel(&self) -> usize {", // L27
      "        999", // L28
      "    }", // L29
      "    pub const ANCHOR_BEFORE_ARM1_A: usize = 5;", // L30
      "    pub const ANCHOR_BEFORE_ARM1_B: usize = 6;", // L31
      "    /// Arm 1 fallback doc.", // L32
      '    #[cfg(not(feature = "fast-path"))]', // L33
      "    pub fn largest_charge(&self) -> usize {", // L34
      "        self.max_bytes", // L35
      "    }", // L36
      "}", // L37 (EOF -> context 3 below L36 MUST clamp to L37!)
      "",
    ].join("\n");
    const totalLines = 37;

    const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const fakeSyms = [
      {
        name: "Limits",
        kind: 23,
        range: mkR(11, 0, 13, 1),
        selectionRange: mkR(11, 11, 11, 17),
        children: [],
      },
      {
        name: "impl Limits",
        kind: 19,
        range: mkR(15, 0, 36, 1),
        selectionRange: mkR(15, 5, 15, 11),
        children: [
          {
            name: "largest_charge",
            kind: 6,
            range: mkR(18, 4, 22, 5),
            selectionRange: mkR(20, 11, 20, 25),
            children: [],
          },
          {
            name: "gap_sentinel",
            kind: 6,
            range: mkR(26, 4, 28, 5),
            selectionRange: mkR(26, 11, 26, 23),
            children: [],
          },
          {
            name: "largest_charge",
            kind: 6,
            range: mkR(31, 4, 35, 5),
            selectionRange: mkR(33, 11, 33, 25),
            children: [],
          },
        ],
      },
    ];
    fs.writeFileSync(symbolsFile, JSON.stringify(fakeSyms), "utf8");

    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "cfg_ctx"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub mod limits;\n",
      "src/limits.rs": limitsRs,
    });
    const limitsAbs = fs.realpathSync(path.join(sb.ws, "src/limits.rs"));
    const envExtra = {
      PATH: `${fakeDir}${path.delimiter}${PATH_WITH_BIN}`,
      FAKE_RA_PID_LOG: pidLog,
      FAKE_RA_SYMBOLS: symbolsFile,
    };

    // 1. Default (context 0, no --with-imports): exact v0.3.0 spans, symbolStartLine/symbolEndLine omitted
    const defRes = await runC80(["body", "src/limits.rs::Limits::largest_charge", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(defRes.status, 0, `default cfg body failed: ${defRes.stdout}\n${defRes.stderr}`);
    assertValidEnvelope(defRes, "ra-cfg default", "body");
    const defBody = defRes.json.result;
    assert.strictEqual(defBody.variants.length, 2);
    assert.strictEqual(defBody.imports, undefined);
    assert.strictEqual(defBody.symbolStartLine, undefined);
    assert.strictEqual(defBody.symbolEndLine, undefined);
    assert.strictEqual(defBody.variants[0].startLine, 19);
    assert.strictEqual(defBody.variants[0].endLine, 23);
    assert.strictEqual(defBody.variants[0].symbolStartLine, undefined);
    assert.strictEqual(defBody.variants[0].symbolEndLine, undefined);
    assert.strictEqual(defBody.variants[1].startLine, 32);
    assert.strictEqual(defBody.variants[1].endLine, 36);
    assert.strictEqual(defBody.variants[1].symbolStartLine, undefined);
    assert.strictEqual(defBody.variants[1].symbolEndLine, undefined);

    // 2. Explicit --context 0: also omits symbolStartLine/symbolEndLine
    const ctx0Res = await runC80(["body", "src/limits.rs::Limits::largest_charge", "--context", "0", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra,
    });
    assert.strictEqual(ctx0Res.status, 0);
    assert.strictEqual(ctx0Res.json.result.symbolStartLine, undefined);
    assert.strictEqual(ctx0Res.json.result.variants[0].symbolStartLine, undefined);
    assert.strictEqual(ctx0Res.json.result.variants[1].symbolEndLine, undefined);

    // 3. --context 3 --with-imports --json: independent per-variant expansion + bottom clamp + imports
    const ctxRes = await runC80(
      ["body", "src/limits.rs::Limits::largest_charge", "--context", "3", "--with-imports", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    assert.strictEqual(ctxRes.status, 0, `cfg --context 3 --with-imports failed: ${ctxRes.stdout}\n${ctxRes.stderr}`);
    assertValidEnvelope(ctxRes, "ra-cfg context 3", "body");
    const r = ctxRes.json.result;
    assert.strictEqual(r.variants.length, 2);

    const [v0, v1] = r.variants;
    assert.strictEqual(v0.symbolStartLine, 19);
    assert.strictEqual(v0.symbolEndLine, 23);
    assert.strictEqual(v0.startLine, 16);
    assert.strictEqual(v0.endLine, 26);
    assertBodySliceMatchesDisk(v0, limitsAbs, "ra-cfg v0");

    assert.strictEqual(v1.symbolStartLine, 32);
    assert.strictEqual(v1.symbolEndLine, 36);
    assert.strictEqual(v1.startLine, 29);
    assert.strictEqual(v1.endLine, totalLines, `v1 endLine must clamp to fileLineCount (${totalLines})`);
    assertBodySliceMatchesDisk(v1, limitsAbs, "ra-cfg v1");

    // Top-level mirrors v0
    assert.strictEqual(r.startLine, v0.startLine);
    assert.strictEqual(r.endLine, v0.endLine);
    assert.strictEqual(r.symbolStartLine, 19);
    assert.strictEqual(r.symbolEndLine, 23);
    assertBodySliceMatchesDisk(r, limitsAbs, "ra-cfg top-level");

    // Imports slice extracted cleanly after //! and #![...]
    assertImportsSliceMatchesDisk(r.imports, limitsRs, "ra-cfg imports");
    assert.strictEqual(r.imports.startLine, 4);
    assert.strictEqual(r.imports.endLine, 10);

    // 4. --context 3 --raw --with-imports (text mode): zero `${ln} | ` prefixes, exact verbatim sections
    const rawTextRes = await runC80(
      ["body", "src/limits.rs::Limits::largest_charge", "--context", "3", "--raw", "--with-imports"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    assert.strictEqual(rawTextRes.status, 0);
    const rawOut = rawTextRes.stdout;
    assert.strictEqual(
      rawOut.split("\n")[0],
      "Limits::largest_charge (method, rust, 2 #[cfg] variants) in src/limits.rs",
    );
    assert.ok(!/^\s*\d+\s*\|/m.test(rawOut), `--raw multi-variant body must omit line-number prefixes:\n${rawOut}`);
    assert.ok(
      rawOut.includes(`--- imports (src/limits.rs:${r.imports.startLine}-${r.imports.endLine}) ---\n${r.imports.text}`),
      `--raw multi-variant missing verbatim imports section:\n${rawOut}`,
    );
    assert.ok(
      rawOut.includes(`--- ${v0.cfg} (src/limits.rs:${v0.startLine}-${v0.endLine}) ---\n${v0.body}`),
      `--raw multi-variant missing verbatim v0 section:\n${rawOut}`,
    );
    assert.ok(
      rawOut.includes(`--- ${v1.cfg} (src/limits.rs:${v1.startLine}-${v1.endLine}) ---\n${v1.body}`),
      `--raw multi-variant missing verbatim v1 section:\n${rawOut}`,
    );

    // 5. --context 3 --with-imports WITHOUT --raw (default numbered text mode)
    const numTextRes = await runC80(
      ["body", "src/limits.rs::Limits::largest_charge", "--context", "3", "--with-imports"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    assert.strictEqual(numTextRes.status, 0);
    const numOut = numTextRes.stdout;
    assert.ok(numOut.includes(`--- imports (src/limits.rs:${r.imports.startLine}-${r.imports.endLine}) ---`));
    assert.match(numOut, /^\s*4 \| use std::fmt;$/m, `numbered imports missing line 4:\n${numOut}`);
    assert.match(numOut, /^\s*8 \|     BTreeMap,$/m, `numbered imports must preserve 4-space indent:\n${numOut}`);
    assert.match(numOut, /^\s*16 \| impl Limits \{$/m, `numbered v0 context missing line 16:\n${numOut}`);
    assert.match(numOut, /^\s*37 \| \}$/m, `numbered v1 clamped context missing line 37:\n${numOut}`);
  });
});

// ===========================================================================
// SECTION 5: Live Multi-Language CLI E2E (`dist/c80.cjs` + Real LSPs)
// ===========================================================================

test("Section 5.1 [Live TypeScript CLI E2E]: c80 body (--context, --raw, --with-imports, batch), c80 callers --usages (--context, verbatim indentation), and c80 pack (--context, --with-imports, --usages, priority order & --budget drops)", async (t) => {
  await withIsolatedWorkspace("live-ts", async (sb) => {
    linkTypeScript(sb.ws);

    const typesTs = [
      "export interface MetricInput {",
      "  readonly shardId: number;",
      "  readonly weight: number;",
      "}",
      "",
      "export interface BigPayload {",
      ...Array.from({ length: 24 }, (_, i) => `  readonly metric_field_${String(i + 1).padStart(2, "0")}: number;`),
      "}",
      "",
      ...Array.from({ length: 48 }, (_, i) => `export const K_${String(i + 1).padStart(2, "0")} = ${i + 1};`),
      "",
    ].join("\n");

    const serviceTs = [
      "// Service module header", // L1
      '"use strict";', // L2
      "", // L3
      'import type { MetricInput } from "./types";', // L4
      "import {", // L5
      "  K_01,", // L6
      "  K_02,", // L7
      '} from "./types";', // L8
      "", // L9
      "export function topHelper(x: number): number {", // L10
      "  return x + K_01;", // L11
      "}", // L12
      "", // L13
      "export const CONTEXT_ABOVE_MIDDLE_1 = 101;", // L14
      "export const CONTEXT_ABOVE_MIDDLE_2 = 102;", // L15
      "/** Compute weighted score. */", // L16
      "export function middleWork(input: MetricInput): number {", // L17
      "  const base = topHelper(input.shardId);", // L18
      "  return base * input.weight + K_02;", // L19
      "}", // L20
      "export const CONTEXT_BELOW_MIDDLE_1 = 201;", // L21
      "export const CONTEXT_BELOW_MIDDLE_2 = 202;", // L22
      "", // L23
      "export function bottomTail(n: number): number {", // L24
      "  return n * 3;", // L25
      "}", // L26 (EOF)
      "",
    ].join("\n");

    const noImportsTs = [
      "// Pure math file with zero imports.", // L1
      "export function pureAdd(a: number, b: number): number {", // L2
      "  return a + b;", // L3
      "}", // L4
      "",
    ].join("\n");

    const manyImportsTs = [
      "import type { BigPayload } from \"./types\";", // L1
      "import {", // L2
      ...Array.from({ length: 48 }, (_, i) => `  K_${String(i + 1).padStart(2, "0")},`), // L3..L50
      '} from "./types";', // L51
      "", // L52
      "export function summarizePayload(p: BigPayload): number {", // L53
      "  return p.metric_field_01 + K_01 + K_48;", // L54
      "}", // L55
      "",
    ].join("\n");

    const consumersTs = [
      'import { middleWork } from "./service";', // L1
      'import { summarizePayload } from "./many_imports";', // L2
      'import type { BigPayload } from "./types";', // L3
      "", // L4
      "export function nestedSpacesCaller(flag: boolean): number {", // L5
      "    if (flag) {", // L6
      "        if (flag) {", // L7
      "            const res = middleWork({ shardId: 1, weight: 2 });", // L8 (12 spaces!)
      "            return res + 1;", // L9
      "        }", // L10
      "    }", // L11
      "    return 0;", // L12
      "}", // L13
      "", // L14
      "export function tabIndentedCaller(flag: boolean): number {", // L15
      "\tif (flag) {", // L16
      "\t\tconst val = middleWork({ shardId: 3, weight: 4 });", // L17 (2 tabs!)
      "\t\treturn val;", // L18
      "\t}", // L19
      "\treturn 0;", // L20
      "}", // L21
      "", // L22
      "export function callSummarize(p: BigPayload): number {", // L23
      "    return summarizePayload(p);", // L24
      "}", // L25
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src"],
        },
        null,
        2,
      ),
      "src/types.ts": typesTs,
      "src/service.ts": serviceTs,
      "src/no_imports.ts": noImportsTs,
      "src/many_imports.ts": manyImportsTs,
      "src/consumers.ts": consumersTs,
    });

    const serviceAbs = fs.realpathSync(path.join(sb.ws, "src/service.ts"));
    const manyImportsAbs = fs.realpathSync(path.join(sb.ws, "src/many_imports.ts"));

    await t.test("5.1a: c80 body default (context=0), --context 2/10/20 clamping, --raw, --with-imports, zero-imports, and batch mode", async () => {
      // 1. Default body (context 0, withImports false) -> exact v0.3.0 span
      const defJson = await runC80(["body", "src/service.ts::middleWork", "--wait-ready", "30000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assert.strictEqual(defJson.status, 0, `ts body default failed: ${defJson.stdout}\n${defJson.stderr}`);
      assertValidEnvelope(defJson, "ts body default", "body");
      const b0 = defJson.json.result;
      assert.strictEqual(b0.startLine, 16);
      assert.strictEqual(b0.endLine, 20);
      assert.strictEqual(b0.defLine, 17);
      assert.strictEqual(b0.symbolStartLine, undefined, "context=0 must omit symbolStartLine");
      assert.strictEqual(b0.symbolEndLine, undefined, "context=0 must omit symbolEndLine");
      assert.strictEqual(b0.imports, undefined, "default body must omit imports");
      assertBodySliceMatchesDisk(b0, serviceAbs, "ts body default");

      // Explicit --context 0 matches default byte-for-byte
      const ctx0Json = await runC80(["body", "src/service.ts::middleWork", "--context", "0", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(ctx0Json.status, 0);
      assert.deepStrictEqual(ctx0Json.json.result, b0, "explicit --context 0 must match default byte-for-byte");

      // 2. --context 2 expands middleWork symmetrically and records symbolStartLine/symbolEndLine
      const ctx2Json = await runC80(["body", "src/service.ts::middleWork", "--context", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(ctx2Json.status, 0);
      assertValidEnvelope(ctx2Json, "ts body --context 2", "body");
      const b2 = ctx2Json.json.result;
      assert.strictEqual(b2.startLine, 14);
      assert.strictEqual(b2.endLine, 22);
      assert.strictEqual(b2.defLine, 17);
      assert.strictEqual(b2.symbolStartLine, 16);
      assert.strictEqual(b2.symbolEndLine, 20);
      assertBodySliceMatchesDisk(b2, serviceAbs, "ts body --context 2");
      assert.ok(b2.body.includes("CONTEXT_ABOVE_MIDDLE_1") && b2.body.includes("CONTEXT_BELOW_MIDDLE_2"));

      // 3. Top and bottom clamping (plus upper bound --context 20)
      const topClamp = await runC80(["body", "src/service.ts::topHelper", "--context", "20", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(topClamp.status, 0);
      assert.strictEqual(topClamp.json.result.startLine, 1, "top clamp must hit line 1");
      assert.strictEqual(topClamp.json.result.endLine, 26, "bottom clamp must hit fileLineCount 26");
      assert.strictEqual(topClamp.json.result.symbolStartLine, 10);
      assert.strictEqual(topClamp.json.result.symbolEndLine, 12);
      assertBodySliceMatchesDisk(topClamp.json.result, serviceAbs, "ts body top/bottom clamp");

      const botClamp = await runC80(["body", "src/service.ts::bottomTail", "--context", "5", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(botClamp.status, 0);
      assert.strictEqual(botClamp.json.result.startLine, 19);
      assert.strictEqual(botClamp.json.result.endLine, 26);
      assert.strictEqual(botClamp.json.result.symbolStartLine, 24);
      assert.strictEqual(botClamp.json.result.symbolEndLine, 26);
      assertBodySliceMatchesDisk(botClamp.json.result, serviceAbs, "ts body bottom clamp");

      // 4. --raw omits `${ln} | ` while keeping header `file:startLine-endLine` and exact edit_file target text
      const rawOnly = await runC80(["body", "src/service.ts::middleWork", "--raw"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(rawOnly.status, 0);
      const rawOnlyNoTrail = rawOnly.stdout.endsWith("\n") ? rawOnly.stdout.slice(0, -1) : rawOnly.stdout;
      const firstNl = rawOnlyNoTrail.indexOf("\n");
      assert.ok(firstNl > 0);
      assert.strictEqual(rawOnlyNoTrail.slice(0, firstNl), "middleWork (function, typescript) in src/service.ts:16-20");
      const rawOnlyBody = rawOnlyNoTrail.slice(firstNl + 1);
      assert.strictEqual(rawOnlyBody, b0.body, "--raw body text must equal disk lines verbatim (no line numbers)");
      assert.ok(serviceTs.includes(rawOnlyBody), "--raw output must match disk file directly as edit_file target");

      // --raw --context 2
      const rawCtx = await runC80(["body", "src/service.ts::middleWork", "--raw", "--context", "2"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(rawCtx.status, 0);
      const rawCtxNoTrail = rawCtx.stdout.endsWith("\n") ? rawCtx.stdout.slice(0, -1) : rawCtx.stdout;
      const nl2 = rawCtxNoTrail.indexOf("\n");
      assert.strictEqual(rawCtxNoTrail.slice(0, nl2), "middleWork (function, typescript) in src/service.ts:14-22");
      assert.strictEqual(rawCtxNoTrail.slice(nl2 + 1), b2.body);
      assert.ok(serviceTs.includes(rawCtxNoTrail.slice(nl2 + 1)));

      // --raw --json still succeeds with identical valid JSON result
      const rawJson = await runC80(["body", "src/service.ts::middleWork", "--raw", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(rawJson.status, 0);
      assertValidEnvelope(rawJson, "ts body --raw --json", "body");
      assert.deepStrictEqual(rawJson.json.result, b0);

      // 5. --with-imports (JSON + numbered text + --raw text)
      const impJson = await runC80(["body", "src/service.ts::middleWork", "--with-imports", "--context", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(impJson.status, 0);
      assertValidEnvelope(impJson, "ts body --with-imports", "body");
      const imp = impJson.json.result.imports;
      assertImportsSliceMatchesDisk(imp, serviceTs, "ts body imports");
      assert.strictEqual(imp.startLine, 4);
      assert.strictEqual(imp.endLine, 8);

      const impNumText = await runC80(["body", "src/service.ts::middleWork", "--with-imports", "--context", "1"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(impNumText.status, 0);
      assert.ok(impNumText.stdout.includes("--- imports (src/service.ts:4-8) ---"));
      assert.match(impNumText.stdout, /^\s*4 \| import type \{ MetricInput \} from "\.\/types";$/m);
      assert.match(impNumText.stdout, /^\s*6 \|   K_01,$/m);
      assert.match(impNumText.stdout, /^\s*15 \| export const CONTEXT_ABOVE_MIDDLE_2 = 102;$/m);

      const impRawText = await runC80(
        ["body", "src/service.ts::middleWork", "--with-imports", "--context", "1", "--raw"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(impRawText.status, 0);
      assert.ok(!/^\s*\d+\s*\|/m.test(impRawText.stdout), "--raw --with-imports must omit all line-number prefixes");
      assert.ok(
        impRawText.stdout.includes(`--- imports (src/service.ts:4-8) ---\n${imp.text}`),
        `--raw --with-imports missing verbatim imports:\n${impRawText.stdout}`,
      );
      assert.ok(
        impRawText.stdout.includes(impJson.json.result.body),
        `--raw --with-imports missing verbatim body:\n${impRawText.stdout}`,
      );

      // 6. --with-imports on zero-imports file omits `imports` cleanly
      const noImpJson = await runC80(["body", "src/no_imports.ts::pureAdd", "--with-imports", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(noImpJson.status, 0);
      assert.strictEqual(noImpJson.json.result.imports, undefined, "zero-imports file must omit imports");

      const noImpText = await runC80(["body", "src/no_imports.ts::pureAdd", "--with-imports", "--raw"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(noImpText.status, 0);
      assert.ok(!noImpText.stdout.includes("--- imports"), "zero-imports text must not emit imports header");

      // 7. Batch mode with --context, --raw, --with-imports
      const batchRes = await runC80(
        ["body", "src/service.ts::middleWork", "src/no_imports.ts::pureAdd", "--context", "1", "--raw", "--with-imports"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(batchRes.status, 0);
      assert.ok(!/^\s*\d+\s*\|/m.test(batchRes.stdout), "batch --raw must omit line-number prefixes");
      assert.ok(batchRes.stdout.includes(`--- imports (src/service.ts:4-8) ---\n${imp.text}`));
      assert.ok(batchRes.stdout.includes("pureAdd (function, typescript) in src/no_imports.ts:1-4"));
    });

    await t.test("5.1b: c80 callers --usages preserves exact 12-space & tab indentation and honors --context 0/2/4", async () => {
      const defUsages = await runC80(["callers", "src/service.ts::middleWork", "--usages", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(defUsages.status, 0);
      assertValidEnvelope(defUsages, "ts callers --usages", "callers");
      const usages = defUsages.json.result.usages;
      assertUsageWindowsMatchDisk(usages, "ts callers --usages");
      const spaceWin = usages.find((u) => u.text.includes("middleWork({ shardId: 1"));
      const tabWin = usages.find((u) => u.text.includes("middleWork({ shardId: 3"));
      assert.ok(spaceWin, `missing 12-space usage window: ${JSON.stringify(usages)}`);
      assert.ok(tabWin, `missing tab-indented usage window: ${JSON.stringify(usages)}`);
      assert.ok(
        spaceWin.text.includes("            const res = middleWork({ shardId: 1, weight: 2 });"),
        `12-space indent was dedented/corrupted:\n${JSON.stringify(spaceWin.text)}`,
      );
      assert.ok(
        tabWin.text.includes("\t\tconst val = middleWork({ shardId: 3, weight: 4 });"),
        `tab indent was dedented/corrupted:\n${JSON.stringify(tabWin.text)}`,
      );
      // Default context is 2 lines above/below
      assert.strictEqual(spaceWin.startLine, 6);
      assert.strictEqual(spaceWin.endLine, 10);

      // Text output format
      const textUsages = await runC80(["callers", "src/service.ts::middleWork", "--usages"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(textUsages.status, 0);
      assert.ok(
        textUsages.stdout.includes(`src/consumers.ts:${spaceWin.startLine}-${spaceWin.endLine}\n${spaceWin.text}`),
      );
      assert.ok(
        textUsages.stdout.includes(`src/consumers.ts:${tabWin.startLine}-${tabWin.endLine}\n${tabWin.text}`),
      );

      // --context 0 -> exact 1-line verbatim indented slices
      const ctx0Usages = await runC80(["callers", "src/service.ts::middleWork", "--usages", "--context", "0", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(ctx0Usages.status, 0);
      assertUsageWindowsMatchDisk(ctx0Usages.json.result.usages, "ts callers --context 0");
      const s0 = ctx0Usages.json.result.usages.find((u) => u.text.includes("shardId: 1"));
      assert.strictEqual(s0.startLine, 8);
      assert.strictEqual(s0.endLine, 8);
      assert.strictEqual(s0.text, "            const res = middleWork({ shardId: 1, weight: 2 });");
    });

    await t.test("5.1c: c80 pack --context, --usages, --with-imports section order, budget accounting, and whole-section budget dropping", async () => {
      // 1. Default pack: context=0 on body, imports omitted
      const packDef = await runC80(["pack", "src/service.ts::middleWork", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(packDef.status, 0);
      assertValidEnvelope(packDef, "ts pack default", "pack");
      assert.strictEqual(packDef.json.result.body.startLine, 16);
      assert.strictEqual(packDef.json.result.body.endLine, 20);
      assert.strictEqual(packDef.json.result.body.symbolStartLine, undefined);
      assert.strictEqual(packDef.json.result.imports, undefined);

      // 2. pack --usages (NO --context): body stays context=0, usages use default context=2 verbatim!
      const packUsages = await runC80(["pack", "src/service.ts::middleWork", "--usages", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(packUsages.status, 0);
      assert.strictEqual(packUsages.json.result.body.startLine, 16);
      assert.strictEqual(packUsages.json.result.body.symbolStartLine, undefined);
      assertUsageWindowsMatchDisk(packUsages.json.result.callers.usages, "ts pack --usages");
      const pSpace = packUsages.json.result.callers.usages.find((u) => u.text.includes("shardId: 1"));
      assert.ok(pSpace, "pack --usages missing 12-space usage window");
      assert.strictEqual(pSpace.startLine, 6);
      assert.strictEqual(pSpace.endLine, 10);
      assert.ok(pSpace.text.includes("            const res = middleWork({ shardId: 1, weight: 2 });"));

      // 3. pack --context 2 WITHOUT --usages is valid and expands body!
      const packCtxOnly = await runC80(["pack", "src/service.ts::middleWork", "--context", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(packCtxOnly.status, 0);
      assert.strictEqual(packCtxOnly.json.result.body.startLine, 14);
      assert.strictEqual(packCtxOnly.json.result.body.endLine, 22);
      assert.strictEqual(packCtxOnly.json.result.body.symbolStartLine, 16);
      assert.strictEqual(packCtxOnly.json.result.body.symbolEndLine, 20);
      assertBodySliceMatchesDisk(packCtxOnly.json.result.body, serviceAbs, "ts pack --context 2");

      // 4. pack --usages --context 3 expands BOTH body and usages; --usages --context 0 shrinks usages to 1 line while keeping body context=0
      const packUsagesCtx3 = await runC80(
        ["pack", "src/service.ts::middleWork", "--usages", "--context", "3", "--with-imports", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(packUsagesCtx3.status, 0);
      assert.strictEqual(packUsagesCtx3.json.result.body.startLine, 13);
      assert.strictEqual(packUsagesCtx3.json.result.body.endLine, 23);
      assert.strictEqual(packUsagesCtx3.json.result.body.symbolStartLine, 16);
      assert.strictEqual(packUsagesCtx3.json.result.body.symbolEndLine, 20);
      assertImportsSliceMatchesDisk(packUsagesCtx3.json.result.imports, serviceTs, "ts pack imports");
      assertUsageWindowsMatchDisk(packUsagesCtx3.json.result.callers.usages, "ts pack --usages --context 3");
      const p3Space = packUsagesCtx3.json.result.callers.usages.find((u) => u.text.includes("shardId: 1"));
      assert.strictEqual(p3Space.startLine, 5);
      assert.strictEqual(p3Space.endLine, 11);

      const packUsagesCtx0 = await runC80(
        ["pack", "src/service.ts::middleWork", "--usages", "--context", "0", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(packUsagesCtx0.status, 0);
      assert.strictEqual(packUsagesCtx0.json.result.body.symbolStartLine, undefined);
      const p0Space = packUsagesCtx0.json.result.callers.usages.find((u) => u.text.includes("shardId: 1"));
      assert.strictEqual(p0Space.startLine, 8);
      assert.strictEqual(p0Space.endLine, 8);

      // 5. pack --with-imports --usages text ordering: body -> imports -> shapes -> reach -> callers -> usages -> budget
      const packText = await runC80(
        ["pack", "src/service.ts::middleWork", "--with-imports", "--usages"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(packText.status, 0);
      const out = packText.stdout;
      const imp = packUsagesCtx3.json.result.imports;
      const expectedImpBlock = `--- imports (src/service.ts:${imp.startLine}-${imp.endLine}) ---\n${imp.text}`;
      assert.ok(out.includes(expectedImpBlock), `pack text missing verbatim imports block:\n${out}`);
      const idxBody = out.indexOf("=== body ===");
      const idxImports = out.indexOf(expectedImpBlock);
      const idxShapes = out.indexOf("=== shapes ===");
      const idxReach = out.indexOf("=== reach ===");
      const idxCallers = out.indexOf("=== callers ===");
      const idxUsages = out.indexOf("=== usages ===");
      const idxBudget = out.indexOf("budget:");
      assert.ok(
        idxBody >= 0 &&
          idxImports > idxBody &&
          idxShapes > idxImports &&
          idxReach > idxShapes &&
          idxCallers > idxReach &&
          idxUsages > idxCallers &&
          idxBudget > idxUsages,
        `pack section order must be body -> imports -> shapes -> reach -> callers -> usages -> budget; indices=${JSON.stringify({ idxBody, idxImports, idxShapes, idxReach, idxCallers, idxUsages, idxBudget })}\nstdout:\n${out}`,
      );
      assert.ok(
        out.includes(`src/consumers.ts:${pSpace.startLine}-${pSpace.endLine}\n${pSpace.text}`),
        `pack text missing verbatim usage block:\n${out}`,
      );

      // 6. pack --with-imports on zero-imports file omits imports cleanly
      const packZeroImp = await runC80(["pack", "src/no_imports.ts::pureAdd", "--with-imports", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(packZeroImp.status, 0);
      assert.strictEqual(packZeroImp.json.result.imports, undefined);
      assert.ok(!packZeroImp.json.result.budget.dropped.some((d) => d.section === "imports"));

      // 7. Dynamic budget proof on src/many_imports.ts:
      //    (a) tight budget drops imports whole with { section: "imports", cause: "budget" }
      //    (b) mid budget keeps imports while dropping shapes/callers (proving body -> imports -> shapes priority!)
      const bodyOnly = await runC80(
        ["pack", "src/many_imports.ts::summarizePayload", "--no-shapes", "--no-reach", "--no-callers", "--budget", "0", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(bodyOnly.status, 0);
      const bodyTokens = bodyOnly.json.result.budget.usedTokens;

      const bodyPlusImp = await runC80(
        [
          "pack",
          "src/many_imports.ts::summarizePayload",
          "--with-imports",
          "--no-shapes",
          "--no-reach",
          "--no-callers",
          "--budget",
          "0",
          "--json",
        ],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(bodyPlusImp.status, 0);
      assertImportsSliceMatchesDisk(bodyPlusImp.json.result.imports, manyImportsTs, "many_imports slice");
      const bodyPlusImpTokens = bodyPlusImp.json.result.budget.usedTokens;
      assert.ok(
        bodyPlusImpTokens > bodyTokens + 20,
        `rig sanity: --with-imports must add budget tokens (body=${bodyTokens}, body+imports=${bodyPlusImpTokens})`,
      );

      const fullMany = await runC80(
        ["pack", "src/many_imports.ts::summarizePayload", "--with-imports", "--budget", "0", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(fullMany.status, 0);
      assert.ok(
        Array.isArray(fullMany.json.result.shapes) && fullMany.json.result.shapes.length >= 1,
        "rig sanity: summarizePayload must mine BigPayload shape",
      );
      assert.ok(
        fullMany.json.result.budget.usedTokens > bodyPlusImpTokens + 40,
        `rig sanity: shapes+callers must exceed body+imports tokens`,
      );

      // (a) Tight budget: fits body, CANNOT fit imports -> drops imports whole
      const tightBudget = bodyTokens + 5;
      assert.ok(tightBudget < bodyPlusImpTokens, "rig sanity: tightBudget < bodyPlusImpTokens");
      const droppedImpJson = await runC80(
        ["pack", "src/many_imports.ts::summarizePayload", "--with-imports", "--budget", String(tightBudget), "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(droppedImpJson.status, 0);
      const dr = droppedImpJson.json.result;
      assertBodySliceMatchesDisk(dr.body, manyImportsAbs, "tight-budget body");
      assert.strictEqual(dr.imports, undefined, "tight budget must drop imports whole (undefined)");
      assert.strictEqual(dr.budget.truncated, true, "dropping imports must set budget.truncated: true");
      assert.ok(dr.budget.usedTokens <= tightBudget, `usedTokens (${dr.budget.usedTokens}) must stay <= tightBudget (${tightBudget})`);
      assert.ok(
        dr.budget.dropped.some((d) => d.section === "imports" && d.cause === "budget"),
        `budget.dropped must include { section: "imports", cause: "budget" }, got ${JSON.stringify(dr.budget.dropped)}`,
      );

      const droppedImpText = await runC80(
        ["pack", "src/many_imports.ts::summarizePayload", "--with-imports", "--budget", String(tightBudget)],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(droppedImpText.status, 0);
      assert.ok(!droppedImpText.stdout.includes("--- imports"), "dropped imports must not render in text mode");
      assert.ok(droppedImpText.stdout.includes("imports(budget)"), `text budget footer must note imports(budget):\n${droppedImpText.stdout}`);

      // (b) Mid budget: fits body + imports, CANNOT fit shapes -> keeps imports, drops shapes/callers!
      const midBudget = bodyPlusImpTokens + 5;
      assert.ok(midBudget < fullMany.json.result.budget.usedTokens, "rig sanity: midBudget < fullMany");
      const midJson = await runC80(
        ["pack", "src/many_imports.ts::summarizePayload", "--with-imports", "--budget", String(midBudget), "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(midJson.status, 0);
      assertImportsSliceMatchesDisk(midJson.json.result.imports, manyImportsTs, "mid-budget kept imports");
      assert.ok(
        !midJson.json.result.budget.dropped.some((d) => d.section === "imports"),
        "mid budget must keep imports ahead of shapes/callers",
      );
      assert.ok(
        midJson.json.result.budget.dropped.some((d) => d.section === "shape" && d.cause === "budget"),
        `mid budget must drop shapes after keeping imports; dropped=${JSON.stringify(midJson.json.result.budget.dropped)}`,
      );

      // (c) Tight budget for usages on src/service.ts::middleWork: drops usages whole with { section: "usages", cause: "budget" }
      const withoutUsages = await runC80(
        ["pack", "src/service.ts::middleWork", "--no-shapes", "--no-reach", "--budget", "0", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const withUsagesFull = await runC80(
        ["pack", "src/service.ts::middleWork", "--no-shapes", "--no-reach", "--usages", "--context", "4", "--budget", "0", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(withoutUsages.status, 0);
      assert.strictEqual(withUsagesFull.status, 0);
      const noUsagesTok = withoutUsages.json.result.budget.usedTokens;
      const withUsagesTok = withUsagesFull.json.result.budget.usedTokens;
      assert.ok(withUsagesTok > noUsagesTok + 10, "rig sanity: usages add tokens");
      const usagesTight = noUsagesTok + 2;
      const droppedUsagesRes = await runC80(
        [
          "pack",
          "src/service.ts::middleWork",
          "--no-shapes",
          "--no-reach",
          "--usages",
          "--context",
          "4",
          "--budget",
          String(usagesTight),
          "--json",
        ],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(droppedUsagesRes.status, 0);
      assert.strictEqual(droppedUsagesRes.json.result.budget.truncated, true);
      assert.ok(
        droppedUsagesRes.json.result.budget.dropped.some((d) => d.section === "usages" && d.cause === "budget"),
        `expected usages budget drop, got ${JSON.stringify(droppedUsagesRes.json.result.budget.dropped)}`,
      );
      if (droppedUsagesRes.json.result.callers?.usages) {
        assertUsageWindowsMatchDisk(droppedUsagesRes.json.result.callers.usages, "tight usages retained");
      }
    });
  });
});

test("Section 5.2 [Live Rust CLI E2E via real rust-analyzer]: 12-space Rust verbatim --usages, duplicate-trimmed-text sites kept, c80 body --context --raw --with-imports, and c80 pack --usages --with-imports", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not installed in sandbox");
    return;
  }

  await withIsolatedWorkspace("live-rs", async (sb) => {
    const libRs = [
      "//! Core library doc.", // L1
      "#![allow(dead_code)]", // L2
      "", // L3
      "pub mod worker;", // L4
      "", // L5
      "pub fn compute_key(seed: u64) -> u64 {", // L6
      "    seed.wrapping_mul(31) + 7", // L7
      "}", // L8
      "",
    ].join("\n");

    const workerRs = [
      "//! Worker module doc.", // L1
      "#![allow(dead_code)]", // L2
      "", // L3
      "use std::fmt;", // L4
      "pub(crate) use crate::compute_key;", // L5
      "use std::collections::{", // L6
      "    BTreeMap,", // L7
      "    HashMap,", // L8
      "};", // L9
      "", // L10
      "pub struct Engine {", // L11
      "    pub scale: u64,", // L12
      "}", // L13
      "", // L14
      "impl Engine {", // L15
      "    pub const CTX_BEFORE_1: u64 = 1;", // L16
      "    pub const CTX_BEFORE_2: u64 = 2;", // L17
      "    pub fn process(&self, ready: bool, mode: u8) -> u64 {", // L18
      "        if ready {", // L19
      "            match mode {", // L20
      "                1 => compute_key(self.scale),", // L21 (16-space indent!)
      "                _ => {", // L22
      "                    compute_key(self.scale + 1)", // L23
      "                }", // L24
      "            }", // L25
      "        } else {", // L26
      "            0", // L27
      "        }", // L28
      "    }", // L29
      "    pub const CTX_AFTER_1: u64 = 3;", // L30
      "    pub const CTX_AFTER_2: u64 = 4;", // L31
      "", // L32
      "    pub fn mirror_a(&self, ok: bool) -> u64 {", // L33
      "        if ok {", // L34
      "            let v = compute_key(99);", // L35 (12-space indent!)
      "            return v;", // L36
      "        }", // L37
      "        0", // L38
      "    }", // L39
      "", // L40
      "    pub fn mirror_b(&self, ok: bool) -> u64 {", // L41
      "        if ok {", // L42
      "            let v = compute_key(99);", // L43 (12-space indent, IDENTICAL trimmed & verbatim text to L35!)
      "            return v;", // L44
      "        }", // L45
      "        let _ = fmt::Error;", // L46
      "        let _: (BTreeMap<u64, u64>, HashMap<u64, u64>) = Default::default();", // L47
      "        0", // L48
      "    }", // L49
      "}", // L50
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "c80_v87_p1_rust"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": libRs,
      "src/worker.rs": workerRs,
    });
    const workerAbs = fs.realpathSync(path.join(sb.ws, "src/worker.rs"));
    const envExtra = { CARGO_NET_OFFLINE: "true" };

    // 1. Default c80 callers --usages (context=2) -> preserves 12-space & 16-space Rust indents verbatim (zero dedenting)
    const callersDef = await runC80(
      ["callers", "src/lib.rs::compute_key", "--usages", "--wait-ready", "60000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 120000 },
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(callersDef.status, 0, `rust callers default --usages failed: ${callersDef.stdout}\n${callersDef.stderr}`);
    assertValidEnvelope(callersDef, "rust callers default --usages", "callers");
    assertUsageWindowsMatchDisk(callersDef.json.result.usages, "rust callers default --usages");
    const defDeep = callersDef.json.result.usages.find((u) => u.text.includes("1 => compute_key(self.scale),"));
    assert.ok(defDeep, `missing deep-indented Rust usage window: ${JSON.stringify(callersDef.json.result.usages)}`);
    assert.ok(
      defDeep.text.includes("                1 => compute_key(self.scale),"),
      `16-space Rust indent was dedented:\n${JSON.stringify(defDeep.text)}`,
    );

    // 1b. c80 callers --usages --context 1 -> keeps BOTH identical-text 12-space mirror_a & mirror_b sites!
    const callersJson = await runC80(
      ["callers", "src/lib.rs::compute_key", "--usages", "--context", "1", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 120000 },
    );
    assert.strictEqual(callersJson.status, 0, `rust callers --context 1 failed: ${callersJson.stdout}\n${callersJson.stderr}`);
    assertValidEnvelope(callersJson, "rust callers --usages --context 1", "callers");

    const usages = callersJson.json.result.usages;
    assertUsageWindowsMatchDisk(usages, "rust callers --usages --context 1");
    const deepWin = usages.find((u) => u.text.includes("1 => compute_key(self.scale),"));
    const mirrorWins = usages.filter((u) => u.text.includes("let v = compute_key(99);"));
    assert.ok(deepWin, `missing deep-indented Rust usage window: ${JSON.stringify(usages)}`);
    assert.ok(
      deepWin.text.includes("                1 => compute_key(self.scale),"),
      `16-space Rust indent was dedented:\n${JSON.stringify(deepWin.text)}`,
    );
    assert.strictEqual(
      mirrorWins.length,
      2,
      `both identical-text 12-space mirror_a & mirror_b sites must be kept, got ${mirrorWins.length}: ${JSON.stringify(mirrorWins)}`,
    );
    for (const mw of mirrorWins) {
      assert.ok(
        mw.text.includes("            let v = compute_key(99);"),
        `12-space Rust indent must be preserved verbatim:\n${JSON.stringify(mw.text)}`,
      );
    }

    // 2. c80 body --context 2 --with-imports (--json + --raw)
    const bodyJson = await runC80(
      ["body", "src/worker.rs::Engine::process", "--context", "2", "--with-imports", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    assert.strictEqual(bodyJson.status, 0, `rust body failed: ${bodyJson.stdout}\n${bodyJson.stderr}`);
    assertValidEnvelope(bodyJson, "rust body --context 2 --with-imports", "body");
    const br = bodyJson.json.result;
    assert.strictEqual(br.symbolStartLine, 18);
    assert.strictEqual(br.symbolEndLine, 29);
    assert.strictEqual(br.startLine, 16);
    assert.strictEqual(br.endLine, 31);
    assertBodySliceMatchesDisk(br, workerAbs, "rust body expanded");
    assertImportsSliceMatchesDisk(br.imports, workerRs, "rust body imports");
    assert.strictEqual(br.imports.startLine, 4);
    assert.strictEqual(br.imports.endLine, 9);

    const bodyRaw = await runC80(
      ["body", "src/worker.rs::Engine::process", "--context", "2", "--with-imports", "--raw"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    assert.strictEqual(bodyRaw.status, 0);
    assert.ok(!/^\s*\d+\s*\|/m.test(bodyRaw.stdout));
    assert.ok(bodyRaw.stdout.includes(`--- imports (src/worker.rs:4-9) ---\n${br.imports.text}`));
    assert.ok(bodyRaw.stdout.includes(br.body));
    assert.ok(workerRs.includes(br.body), "rust --raw body must be exact edit_file target");

    // 3. c80 pack --usages --with-imports --context 1 on src/worker.rs::Engine::process
    const packJson = await runC80(
      ["pack", "src/lib.rs::compute_key", "--usages", "--context", "1", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    assert.strictEqual(packJson.status, 0, `rust pack failed: ${packJson.stdout}\n${packJson.stderr}`);
    assertValidEnvelope(packJson, "rust pack --usages", "pack");
    assertUsageWindowsMatchDisk(packJson.json.result.callers.usages, "rust pack --usages");
    assert.ok(
      packJson.json.result.callers.usages.some((u) => u.text.includes("            let v = compute_key(99);")),
      "rust pack --usages must preserve 12-space indent verbatim",
    );
  });
});

test("Section 5.3 [Live Go CLI E2E via real gopls]: tab-indented Go verbatim --usages & c80 body --context --with-imports --raw", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not installed in sandbox");
    return;
  }

  await withIsolatedWorkspace("live-go", async (sb) => {
    const calcGo = [
      "package pkg", // L1
      "", // L2
      "func Score(n int) int {", // L3
      "\treturn n*2 + 1", // L4
      "}", // L5
      "",
    ].join("\n");

    const runnerGo = [
      "// Package pkg runs batch scoring.", // L1
      "package pkg", // L2
      "", // L3
      "import (", // L4
      '\t"fmt"', // L5
      '\t"strings"', // L6
      ")", // L7
      "", // L8
      "const beforeRunBatch = 1", // L9
      "func RunBatch(items []int, enabled bool) string {", // L10
      "\tparts := make([]string, 0, len(items))", // L11
      "\tif enabled {", // L12
      "\t\tfor _, item := range items {", // L13
      "\t\t\tparts = append(parts, fmt.Sprint(Score(item)))", // L14 (3 tabs!)
      "\t\t}", // L15
      "\t}", // L16
      '\treturn strings.Join(parts, ",")', // L17
      "}", // L18
      "const afterRunBatch = 2", // L19
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "go.mod": "module example.com/c80v87go\n\ngo 1.21\n",
      "pkg/calc.go": calcGo,
      "pkg/runner.go": runnerGo,
    });
    const runnerAbs = fs.realpathSync(path.join(sb.ws, "pkg/runner.go"));
    const envExtra = { GOPROXY: "off", GOWORK: "off" };

    // 1. c80 callers --usages preserves exact `\t\t\t` tabs verbatim
    const callersJson = await runC80(
      ["callers", "pkg/calc.go::Score", "--usages", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 90000 },
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(callersJson.status, 0, `go callers failed: ${callersJson.stdout}\n${callersJson.stderr}`);
    assertValidEnvelope(callersJson, "go callers --usages", "callers");

    const usages = callersJson.json.result.usages;
    assertUsageWindowsMatchDisk(usages, "go callers --usages");
    const tabWin = usages.find((u) => u.text.includes("Score(item)"));
    assert.ok(tabWin, `missing Go usage window: ${JSON.stringify(usages)}`);
    assert.ok(
      tabWin.text.includes("\t\t\tparts = append(parts, fmt.Sprint(Score(item)))"),
      `Go 3-tab indentation must be preserved byte-for-byte:\n${JSON.stringify(tabWin.text)}`,
    );

    // 2. c80 body --context 1 --with-imports (--json + --raw)
    const bodyJson = await runC80(
      ["body", "pkg/runner.go::RunBatch", "--context", "1", "--with-imports", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    assert.strictEqual(bodyJson.status, 0, `go body failed: ${bodyJson.stdout}\n${bodyJson.stderr}`);
    assertValidEnvelope(bodyJson, "go body --context 1 --with-imports", "body");
    const br = bodyJson.json.result;
    assertBodySliceMatchesDisk(br, runnerAbs, "go body expanded");
    assert.ok(br.symbolStartLine !== undefined && br.symbolEndLine !== undefined);
    assert.ok(br.startLine < br.symbolStartLine && br.endLine > br.symbolEndLine);
    assertImportsSliceMatchesDisk(br.imports, runnerGo, "go body imports");
    assert.strictEqual(br.imports.startLine, 2);
    assert.strictEqual(br.imports.endLine, 7);
    assert.ok(br.imports.text.includes("package pkg") && br.imports.text.includes('\t"fmt"'));

    const bodyRaw = await runC80(
      ["body", "pkg/runner.go::RunBatch", "--context", "1", "--with-imports", "--raw"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra },
    );
    assert.strictEqual(bodyRaw.status, 0);
    assert.ok(!/^\s*\d+\s*\|/m.test(bodyRaw.stdout));
    assert.ok(bodyRaw.stdout.includes(`--- imports (pkg/runner.go:2-7) ---\n${br.imports.text}`));
    assert.ok(bodyRaw.stdout.includes(br.body));
    assert.ok(runnerGo.includes(br.body));
  });
});

test("Section 5.4 [Live Python CLI E2E via real pyright-langserver]: deep-indented Python verbatim --usages & c80 body --context --with-imports --raw", async (t) => {
  if (!hasBinary("pyright-langserver", PATH_WITH_BIN)) {
    t.skip("pyright-langserver not installed in sandbox");
    return;
  }

  await withIsolatedWorkspace("live-py", async (sb) => {
    const corePy = [
      "def score(value: int) -> int:", // L1
      "    return value * 3 + 1", // L2
      "",
    ].join("\n");

    const runnerPy = [
      "#!/usr/bin/env python3", // L1
      '"""Pipeline runner module.', // L2
      "", // L3
      'Contains runner helpers."""', // L4
      "", // L5
      "from __future__ import annotations", // L6
      "from typing import (", // L7
      "    Dict,", // L8
      "    List,", // L9
      ")", // L10
      "from core import score", // L11
      "", // L12
      "BEFORE_PIPELINE_1 = 10", // L13
      "BEFORE_PIPELINE_2 = 20", // L14
      "def run_pipeline(items: List[int], enabled: bool) -> Dict[int, int]:", // L15
      "    out: Dict[int, int] = {}", // L16
      "    if enabled:", // L17
      "        for item in items:", // L18
      "            if item > 0:", // L19
      "                out[item] = score(item)", // L20 (16-space indent; window L18..L22 all >= 8 spaces!)
      "                out[item] += 1", // L21
      "        total = len(out)", // L22
      "        _ = total", // L23
      "    return out", // L24
      "AFTER_PIPELINE_1 = 30", // L25
      "AFTER_PIPELINE_2 = 40", // L26
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
      "core.py": corePy,
      "runner.py": runnerPy,
    });
    const runnerAbs = fs.realpathSync(path.join(sb.ws, "runner.py"));

    // 1. c80 callers --usages preserves exact 16-space Python indent (entire L18..L22 window >= 8 spaces)
    const callersJson = await runC80(
      ["callers", "core.py::score", "--usages", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 90000 },
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(callersJson.status, 0, `python callers failed: ${callersJson.stdout}\n${callersJson.stderr}`);
    assertValidEnvelope(callersJson, "python callers --usages", "callers");

    const usages = callersJson.json.result.usages;
    assertUsageWindowsMatchDisk(usages, "python callers --usages");
    const callWin = usages.find((u) => u.text.includes("out[item] = score(item)"));
    assert.ok(callWin, `missing Python call-site usage window: ${JSON.stringify(usages)}`);
    assert.ok(
      callWin.text.includes("                out[item] = score(item)"),
      `16-space Python indent must be preserved verbatim:\n${JSON.stringify(callWin.text)}`,
    );

    // 2. c80 body --context 2 --with-imports (--json + --raw)
    const bodyJson = await runC80(
      ["body", "runner.py::run_pipeline", "--context", "2", "--with-imports", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    assert.strictEqual(bodyJson.status, 0, `python body failed: ${bodyJson.stdout}\n${bodyJson.stderr}`);
    assertValidEnvelope(bodyJson, "python body --context 2 --with-imports", "body");
    const br = bodyJson.json.result;
    assert.strictEqual(br.symbolStartLine, 15);
    assert.strictEqual(br.symbolEndLine, 24);
    assert.strictEqual(br.startLine, 13);
    assert.strictEqual(br.endLine, 26);
    assertBodySliceMatchesDisk(br, runnerAbs, "python body expanded");
    assertImportsSliceMatchesDisk(br.imports, runnerPy, "python body imports");
    assert.strictEqual(br.imports.startLine, 6);
    assert.strictEqual(br.imports.endLine, 11);

    const bodyRaw = await runC80(
      ["body", "runner.py::run_pipeline", "--context", "2", "--with-imports", "--raw"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    assert.strictEqual(bodyRaw.status, 0);
    assert.ok(!/^\s*\d+\s*\|/m.test(bodyRaw.stdout));
    assert.ok(bodyRaw.stdout.includes(`--- imports (runner.py:6-11) ---\n${br.imports.text}`));
    assert.ok(bodyRaw.stdout.includes(br.body));
    assert.ok(runnerPy.includes(br.body));
  });
});

test("Section 5.5 [Live C# CLI E2E via Roslyn — skipped gracefully if Roslyn absent]: c80 body --context --with-imports --raw", async (t) => {
  const roslynCheck = roslynMod ? roslynMod.resolveRoslynServer() : { ok: false };
  if (!hasBinary("dotnet") || !roslynCheck.ok) {
    t.skip("Roslyn language server not installed in sandbox (C# extractFileImports pure contract ran unconditionally in Section 1)");
    return;
  }

  await withIsolatedWorkspace("live-cs", async (sb) => {
    const csproj = [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup>",
      "    <TargetFramework>net8.0</TargetFramework>",
      "    <ImplicitUsings>disable</ImplicitUsings>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n");

    const serviceCs = [
      "// Demo C# service", // L1
      "global using System;", // L2
      "using System.Collections.Generic;", // L3
      "", // L4
      "namespace Demo;", // L5
      "", // L6
      "public sealed class Service", // L7
      "{", // L8
      "    private const int CtxBeforeExecute = 1;", // L9
      "    public int Execute(List<int> items)", // L10
      "    {", // L11
      "        return items.Count;", // L12
      "    }", // L13
      "    private const int CtxAfterExecute = 2;", // L14
      "}", // L15
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Demo.csproj": csproj,
      "Service.cs": serviceCs,
    });
    const serviceAbs = fs.realpathSync(path.join(sb.ws, "Service.cs"));

    const bodyJson = await runC80(
      ["body", "Service.cs::Service::Execute", "--context", "1", "--with-imports", "--wait-ready", "60000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 120000 },
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(bodyJson.status, 0, `csharp body failed: ${bodyJson.stdout}\n${bodyJson.stderr}`);
    assertValidEnvelope(bodyJson, "csharp body", "body");
    const br = bodyJson.json.result;
    assertBodySliceMatchesDisk(br, serviceAbs, "csharp body expanded");
    assert.strictEqual(br.symbolStartLine, 10);
    assert.strictEqual(br.symbolEndLine, 13);
    assert.strictEqual(br.startLine, 9);
    assert.strictEqual(br.endLine, 14);
    assertImportsSliceMatchesDisk(br.imports, serviceCs, "csharp body imports");
    assert.strictEqual(br.imports.startLine, 2);
    assert.strictEqual(br.imports.endLine, 5);

    const bodyRaw = await runC80(
      ["body", "Service.cs::Service::Execute", "--context", "1", "--with-imports", "--raw"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    assert.strictEqual(bodyRaw.status, 0);
    assert.ok(!/^\s*\d+\s*\|/m.test(bodyRaw.stdout));
    assert.ok(bodyRaw.stdout.includes(`--- imports (Service.cs:2-5) ---\n${br.imports.text}`));
    assert.ok(bodyRaw.stdout.includes(br.body));
  });
});
