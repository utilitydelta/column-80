"use strict";

// Blind Oracle contract tests for session-v88 Phase 2 (`c80` v0.5.0):
//
//   1. Barrel `mod.rs` / `index.ts` / `.js` Re-Exports in `c80 outline`:
//      - Rust pure barrel `src/shard/mod.rs` with `pub use`, `pub(crate) use`,
//        `pub(super) use`, multi-line grouped `pub use crate::sub::{ Alpha, Beta };`,
//        and private `use std::collections::HashMap;`:
//        * Emits non-empty `symbols[]` with `kind === "reexport"`, `exported === true`,
//          single-line compacted signatures, while private `use` stays filtered.
//        * Respects `--exported` and `--budget` compaction cleanly.
//      - TypeScript `src/index.ts` and JavaScript `src/barrel.js` pure barrels with
//        `export { ... } from`, `export * from`, `export type { ... } from`, and
//        private `import`:
//        * Emits `kind === "reexport"`, `exported === true`, single-line signatures,
//          while private `import` stays filtered.
//   2. `c80 body <file>:<line>` on Module-Level `use` / `import` Lines (Rust + TS):
//      - Targeting lines inside single-line or multi-line `use` / `import` blocks
//        (including attached doc comments and `#[cfg(...)]`) returns exit `0`,
//        `kind === "import"`, and exact contiguous statement span.
//      - Respects `--no-doc`, `--context <n>`, `--raw`, and `--with-imports`.
//      - Lines on normal functions/structs still return the normal symbol (not `"import"`).
//   3. Rust `pub use` Re-Export & Macro-Declared Struct Fallback in `c80 body <file>::<Sym>`:
//      - Direct `pub use`, multi-line grouped `pub use`, and `pub(crate) use` resolve
//        the target definition from its source module and attach
//        `reexportedFrom: { file, line }` pointing to the barrel re-export.
//      - Non-existent symbols and private `use` items still exit `2` (`not-found`).
//      - Top-level macro-declared structs (`monotonic_seq!(LogSegmentSeq, u64);` and
//        multi-line `define_id!(pub struct CustomId ...);`) return exit `0`, the full
//        macro invocation span with attached doc/attributes, and `kind` in `["macro", "struct"]`.
//   4. `c80 shape` Deduplication, Shell-Safe Batch Budget, Visibility/`#[cfg]`,
//      and Cross-Module Inherent Impls:
//      - Cross-batch transitive deduplication (TS & Rust, JSON & text): shared transitive
//        type renders full body ONCE under the first queried type and emits a 1-line
//        `// <TypeName> (shown above)` note under subsequent types, with zero leak into
//        separate single-type invocations.
//      - Shell-safe default batch budget (`< 10,240` bytes when `--budget` omitted on
//        2+ types) with deterministic fair allocation across all queried types, while
//        single-type queries preserve default `--budget 4000`, explicit `--budget 0` is
//        unlimited, and explicit `--budget <n>` honors `<n>`.
//      - Rust method visibility (`pub`, `pub(crate)`, `pub(super)`, `pub(in ...)`,
//        private with NO bogus `pub`) and `#[cfg(test)]` preserved in `c80 shape`.
//      - Rust cross-module inherent `impl` (including generic `impl<T>`) in sibling `.rs`
//        merged into `c80 shape` with concise `// in ...grid.rs` comments, preserving
//        visibility/`#[cfg]`, while excluding trait impls (`Display::fmt`) and unrelated structs.
//   5. Multi-Line Verbatim Window Auto-Extension & `c80 body --budget <tokens>`:
//      - `c80 callers --usages` and `c80 refs` (Rust & TS) auto-extend `endLine` past
//        `targetLine + linesAfter` on unclosed `(` (multi-line calls) and `{` (multi-line
//        `match`, struct literal, object literal) with 100% verbatim on-disk indentation.
//      - Strictly enforces `+8` extra-line cap beyond `targetLine + linesAfter`, clamps
//        to `fileLineCount`, obeys `maxChars` whole-window dropping, and leaves
//        single-line calls / field reads unchanged (`[line - before, line + after]`).
//      - Additive `c80 body --budget <tokens>` (TS & Rust, batch & single): default
//        omitted / `--budget 0` unlimited & byte-identical; tight `--budget` caps output
//        by dropping trailing symbols whole or truncating with `truncated: true`;
//        invalid `--budget` values exit `2` (`usage`).
//
// Bound strictly to session-v88/goal.md ("Invariants", "Hard Constraints",
// "Frozen Wire & CLI Contract Sections 3, 4 & 5", "Phased Delivery -> Phase 2").
//
// Isolation: every CLI/daemon test uses a fresh 0700 C80_RUNTIME_DIR under
// os.tmpdir() with short socket path (< 100 bytes), stops any spawned c80d in
// finally, removes temp dirs, and reaps tracked PIDs in test.after so ZERO
// orphan c80d / LSP processes remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v88-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();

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

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");

function normalizedDiskLines(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function lineOf(content, pattern) {
  const lines = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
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

function countOccurrences(haystack, needle) {
  assert.ok(needle.length > 0, "needle must be non-empty");
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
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
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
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
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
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

function recordDaemonPidSync(root, runtimeDir, envExtra = {}) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return null;
  try {
    const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: buildCliEnv(runtimeDir, envExtra),
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const parsed = JSON.parse((res.stdout || "").trim());
      if (parsed && parsed.result && Number.isInteger(parsed.result.pid)) {
        trackedPids.add(parsed.result.pid);
        return parsed.result.pid;
      }
    }
  } catch {
    // best-effort pid tracking
  }
  return null;
}

function stopDaemonSync(root, runtimeDir, envExtra = {}) {
  recordDaemonPidSync(root, runtimeDir, envExtra);
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: buildCliEnv(runtimeDir, envExtra),
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best-effort shutdown; test.after kills tracked pids
  }
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    recordDaemonPidSync(r, sb.runtimeDir, sb.envExtra);
    if (fs.existsSync(r)) {
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
          timeoutMs: 15000,
        });
      } catch {
        stopDaemonSync(r, sb.runtimeDir, sb.envExtra);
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c88p2-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "c80d.sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`,
  );
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c88p2-${tag}-w-`)));
  initGitRepo(ws);
  const sb = {
    runtimeDir,
    ws,
    extraRoots: [],
    extraDirs: [],
    envExtra: {},
  };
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
});

// ---------------------------------------------------------------------------
// Shared Black-Box Wire & Contract Assertions
// ---------------------------------------------------------------------------

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: JSON envelope must be an object`);
  if (expectedCommand) {
    assert.strictEqual(
      res.json.command,
      expectedCommand,
      `${label}: envelope.command expected ${JSON.stringify(expectedCommand)}, got ${JSON.stringify(res.json.command)}`,
    );
  }
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be an object`);
  assert.strictEqual(typeof res.json.meta.workspaceRoot, "string", `${label}: meta.workspaceRoot must be string`);
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: meta.warnings must be an array`);
}

function assertOk(res, label, expectedCommand) {
  assert.strictEqual(
    res.status,
    0,
    `${label}: expected exit 0, got status=${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assertValidEnvelope(res, label, expectedCommand);
  assert.strictEqual(
    res.json.ok,
    true,
    `${label}: expected envelope.ok === true, got ${JSON.stringify(res.json.error || res.json)}`,
  );
  return res.json;
}

function assertRefusal(res, label, expectedCode, expectedCommand) {
  assert.strictEqual(
    res.status,
    2,
    `${label}: expected exit 2 (${expectedCode}), got status=${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assertValidEnvelope(res, label, expectedCommand);
  assert.strictEqual(res.json.ok, false, `${label}: envelope.ok must be false`);
  assert.ok(res.json.error && typeof res.json.error === "object", `${label}: envelope.error must be object`);
  assert.strictEqual(
    res.json.error.code,
    expectedCode,
    `${label}: error.code expected ${JSON.stringify(expectedCode)}, got ${JSON.stringify(res.json.error.code)} (message=${res.json.error.message})`,
  );
  assert.ok(
    typeof res.json.error.message === "string" && res.json.error.message.trim().length > 0,
    `${label}: error.message must be non-empty string`,
  );
}

function assertVerbatimWindow(win, diskLines, label) {
  assert.ok(win && typeof win === "object", `${label}: window must be object`);
  assert.ok(
    Number.isInteger(win.startLine) && win.startLine >= 1 && win.startLine <= diskLines.length,
    `${label}: window.startLine (${win.startLine}) out of bounds 1..${diskLines.length}`,
  );
  assert.ok(
    Number.isInteger(win.endLine) && win.endLine >= win.startLine && win.endLine <= diskLines.length,
    `${label}: window.endLine (${win.endLine}) out of bounds ${win.startLine}..${diskLines.length}`,
  );
  assert.strictEqual(typeof win.text, "string", `${label}: window.text must be string`);
  const expected = diskLines.slice(win.startLine - 1, win.endLine).join("\n");
  assert.strictEqual(
    win.text,
    expected,
    `${label}: window.text must preserve 100% verbatim on-disk indentation for lines ${win.startLine}..${win.endLine}`,
  );
}

function assertOutlineReexportSymbolShape(sym, totalLines, label) {
  assert.ok(sym && typeof sym === "object", `${label}: symbol must be object`);
  assert.strictEqual(sym.kind, "reexport", `${label}: kind must be "reexport", got ${JSON.stringify(sym.kind)}`);
  assert.strictEqual(sym.exported, true, `${label}: exported must be true, got ${JSON.stringify(sym.exported)}`);
  assert.ok(
    typeof sym.name === "string" && sym.name.trim().length > 0,
    `${label}: name must be non-empty string, got ${JSON.stringify(sym.name)}`,
  );
  assert.ok(
    typeof sym.signature === "string" && sym.signature.trim().length > 0,
    `${label}: signature must be non-empty string, got ${JSON.stringify(sym.signature)}`,
  );
  assert.ok(
    !sym.signature.includes("\n") && !sym.signature.includes("\r"),
    `${label}: signature must be single-line compacted, got ${JSON.stringify(sym.signature)}`,
  );
  assert.ok(
    Number.isInteger(sym.startLine) && sym.startLine >= 1 && sym.startLine <= totalLines,
    `${label}: startLine (${sym.startLine}) invalid for totalLines=${totalLines}`,
  );
  assert.ok(
    Number.isInteger(sym.endLine) && sym.endLine >= sym.startLine && sym.endLine <= totalLines,
    `${label}: endLine (${sym.endLine}) invalid for startLine=${sym.startLine}, totalLines=${totalLines}`,
  );
  assert.ok(
    Number.isInteger(sym.defLine) && sym.defLine >= sym.startLine && sym.defLine <= sym.endLine,
    `${label}: defLine (${sym.defLine}) must fall within ${sym.startLine}..${sym.endLine}`,
  );
}

// ===========================================================================
// SURFACE 1: Barrel `mod.rs` / `index.ts` / `.js` Re-Exports in `c80 outline`
// ===========================================================================

test(
  "Surface 1A [Live rust-analyzer E2E]: Rust pure barrel src/shard/mod.rs preserves public re-exports in c80 outline while filtering private use",
  { skip: !HAS_RUST && "rust-analyzer/cargo not available on PATH" },
  async (t) => {
    await withIsolatedWorkspace("rs-brl", async (sb) => {
      const extraNames = [
        "MetricAlpha01",
        "MetricBeta02",
        "MetricGamma03",
        "MetricDelta04",
        "MetricEpsilon05",
        "MetricZeta06",
        "MetricEta07",
        "MetricTheta08",
        "MetricIota09",
        "MetricKappa10",
      ];

      const subRs = [
        "pub const MAX_BATCH: usize = 64;",
        "pub struct Alpha { pub id: u64 }",
        "pub struct Beta { pub tag: u32 }",
        "pub(crate) struct CrateHelper { pub active: bool }",
        "pub(crate) struct SuperGuard { pub level: u8 }",
        ...extraNames.map((n) => `pub struct ${n} { pub value: u64 }`),
        "",
      ].join("\n");

      // Pure barrel: zero `fn`/`struct`/`enum`/`mod` declarations — only private `use` + public re-exports.
      const shardModRs = [
        "use std::collections::HashMap;",
        "",
        "pub use crate::sub::MAX_BATCH;",
        "pub use crate::sub::{",
        "    Alpha,",
        "    Beta,",
        "};",
        "pub(crate) use crate::sub::CrateHelper;",
        "pub(super) use crate::sub::SuperGuard;",
        ...extraNames.map((n) => `pub use crate::sub::${n};`),
        "",
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": [
          "[package]",
          'name = "barrel_probe"',
          'version = "0.1.0"',
          'edition = "2021"',
          "",
        ].join("\n"),
        "src/lib.rs": "pub mod sub;\npub mod shard;\n",
        "src/sub.rs": subRs,
        "src/shard/mod.rs": shardModRs,
      });

      const privateUseLine = lineOf(shardModRs, /^use std::collections::HashMap;$/);
      const groupedStartLine = lineOf(shardModRs, /^pub use crate::sub::\{$/);
      const groupedEndLine = lineOf(shardModRs, /^\};$/);
      const crateUseLine = lineOf(shardModRs, /^pub\(crate\) use crate::sub::CrateHelper;$/);
      const superUseLine = lineOf(shardModRs, /^pub\(super\) use crate::sub::SuperGuard;$/);

      await t.test(
        "outline emits kind=reexport exported=true single-line entries for pub/pub(crate)/pub(super) and grouped pub use while filtering private use",
        async () => {
          const res = await runC80(["outline", "src/shard/mod.rs", "--budget", "0", "--wait-ready", "60000", "--json"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          const env = assertOk(res, "rust barrel outline --json", "outline");
          const result = env.result;

          assert.strictEqual(result.languageId, "rust");
          assert.strictEqual(canon(result.file), canon(path.join(sb.ws, "src/shard/mod.rs")));
          assert.ok(
            Array.isArray(result.symbols) && result.symbols.length >= 4,
            `pure Rust barrel must return non-empty reexport symbols (>= 4), got ${JSON.stringify(result.symbols)}`,
          );

          for (let i = 0; i < result.symbols.length; i += 1) {
            assertOutlineReexportSymbolShape(result.symbols[i], result.totalLines, `rust barrel symbols[${i}]`);
          }

          // Private `use std::collections::HashMap;` MUST remain filtered out.
          assert.strictEqual(
            result.symbols.some(
              (s) =>
                s.startLine === privateUseLine ||
                s.name.includes("HashMap") ||
                s.signature.includes("HashMap"),
            ),
            false,
            `private use std::collections::HashMap must stay filtered out; got ${JSON.stringify(result.symbols)}`,
          );

          // Direct `pub use crate::sub::MAX_BATCH;`
          const maxBatchSym = result.symbols.find((s) => s.signature.includes("MAX_BATCH"));
          assert.ok(maxBatchSym, `expected reexport entry for MAX_BATCH in ${JSON.stringify(result.symbols)}`);
          assert.match(maxBatchSym.signature, /\bpub\s+use\b/);

          // Multi-line grouped `pub use crate::sub::{ Alpha, Beta };` compacted onto single line.
          const groupedSyms = result.symbols.filter(
            (s) => s.startLine >= groupedStartLine && s.endLine <= groupedEndLine,
          );
          assert.ok(
            groupedSyms.length >= 1,
            `expected reexport entry covering multi-line grouped pub use (lines ${groupedStartLine}..${groupedEndLine}), got ${JSON.stringify(result.symbols)}`,
          );
          const groupedCombinedSig = groupedSyms.map((s) => s.signature).join(" ");
          assert.ok(
            groupedCombinedSig.includes("Alpha") && groupedCombinedSig.includes("Beta"),
            `grouped pub use signatures must include Alpha and Beta, got ${JSON.stringify(groupedSyms)}`,
          );
          assert.match(groupedCombinedSig, /\bpub\s+use\b/);

          // `pub(crate) use`
          const crateSym = result.symbols.find(
            (s) => s.startLine === crateUseLine || s.signature.includes("CrateHelper"),
          );
          assert.ok(crateSym, `expected reexport entry for pub(crate) use CrateHelper`);
          assert.match(crateSym.signature, /pub\(crate\)\s+use\b/);

          // `pub(super) use`
          const superSym = result.symbols.find(
            (s) => s.startLine === superUseLine || s.signature.includes("SuperGuard"),
          );
          assert.ok(superSym, `expected reexport entry for pub(super) use SuperGuard`);
          assert.match(superSym.signature, /pub\(super\)\s+use\b/);

          // Text rendering omits private HashMap and includes public re-exports.
          const textRes = await runC80(["outline", "src/shard/mod.rs", "--budget", "0"], {
            cwd: sb.ws,
            runtimeDir: sb.runtimeDir,
          });
          assert.strictEqual(textRes.status, 0, `rust barrel text outline failed: ${textRes.stderr}`);
          assert.ok(textRes.stdout.includes("MAX_BATCH"), `text outline missing MAX_BATCH:\n${textRes.stdout}`);
          assert.ok(textRes.stdout.includes("CrateHelper"), `text outline missing CrateHelper:\n${textRes.stdout}`);
          assert.ok(textRes.stdout.includes("SuperGuard"), `text outline missing SuperGuard:\n${textRes.stdout}`);
          assert.strictEqual(
            textRes.stdout.includes("HashMap"),
            false,
            `text outline must filter private HashMap:\n${textRes.stdout}`,
          );
        },
      );

      await t.test("outline --exported retains all public re-exports and excludes private use", async () => {
        const res = await runC80(["outline", "src/shard/mod.rs", "--exported", "--budget", "0", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust barrel --exported --json", "outline");
        const syms = env.result.symbols;
        assert.ok(syms.length >= 4, `expected >= 4 exported reexports, got ${syms.length}`);
        for (let i = 0; i < syms.length; i += 1) {
          assertOutlineReexportSymbolShape(syms[i], env.result.totalLines, `exported[${i}]`);
        }
        assert.ok(syms.some((s) => s.signature.includes("MAX_BATCH")), "--exported missing MAX_BATCH");
        assert.ok(syms.some((s) => s.signature.includes("CrateHelper")), "--exported missing pub(crate) CrateHelper");
        assert.ok(syms.some((s) => s.signature.includes("SuperGuard")), "--exported missing pub(super) SuperGuard");
        assert.strictEqual(
          syms.some((s) => s.signature.includes("HashMap")),
          false,
          "--exported must not include private HashMap",
        );
      });

      await t.test("outline --budget compacts barrel re-exports cleanly relative to --budget 0", async () => {
        const fullJsonRes = await runC80(["outline", "src/shard/mod.rs", "--budget", "0", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const fullEnv = assertOk(fullJsonRes, "rust barrel --budget 0 --json", "outline");
        assert.ok(
          fullEnv.result.symbols.length >= 10,
          `expected full barrel to expose >= 10 reexports, got ${fullEnv.result.symbols.length}`,
        );

        const fullTextRes = await runC80(["outline", "src/shard/mod.rs", "--budget", "0"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(fullTextRes.status, 0);

        const tightJsonRes = await runC80(["outline", "src/shard/mod.rs", "--budget", "40", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(tightJsonRes, "rust barrel --budget 40 --json", "outline");
        const tight = env.result;
        assert.ok(
          tight.truncated === true ||
            tight.omittedCount > 0 ||
            tight.symbols.length < fullEnv.result.symbols.length,
          `--budget 40 must compact 14-entry barrel (full=${fullEnv.result.symbols.length}, tight=${tight.symbols.length}, truncated=${tight.truncated}, omitted=${tight.omittedCount})`,
        );

        const tightTextRes = await runC80(["outline", "src/shard/mod.rs", "--budget", "40"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(tightTextRes.status, 0);
        assert.ok(
          Buffer.byteLength(tightTextRes.stdout, "utf8") < Buffer.byteLength(fullTextRes.stdout, "utf8"),
          `--budget 40 text (${Buffer.byteLength(tightTextRes.stdout)}B) must be smaller than --budget 0 (${Buffer.byteLength(fullTextRes.stdout)}B)`,
        );
      });
    });
  },
);

test("Surface 1B [Live TS/JS E2E]: TypeScript src/index.ts and JavaScript src/barrel.js preserve public re-exports in c80 outline while filtering private imports", async (t) => {
  await withIsolatedWorkspace("ts-brl", async (sb) => {
    linkTypeScript(sb.ws);
    const tsIndexSrc = [
      'import { internal } from "./internal";',
      "",
      "export {",
      "  Foo,",
      "  Bar,",
      '} from "./types";',
      'export * from "./helpers";',
      'export type { Baz } from "./types";',
      'export { Extra01, Extra02 } from "./extras";',
      'export { Extra03, Extra04 } from "./extras";',
      'export { Extra05, Extra06 } from "./extras";',
      'export { Extra07, Extra08 } from "./extras";',
      'export { Extra09, Extra10 } from "./extras";',
      "",
    ].join("\n");

    const jsBarrelSrc = [
      'import { jsSecret } from "./jsInternal.js";',
      "",
      'export { jsAdd, JS_TAG } from "./jsHelpers.js";',
      'export * from "./jsHelpers.js";',
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Node",
            allowJs: true,
            checkJs: false,
            strict: true,
          },
          include: ["src/**/*"],
        },
        null,
        2,
      ),
      "src/internal.ts": "export const internal = 42;\n",
      "src/types.ts": [
        "export interface Foo { id: string; }",
        "export interface Bar { count: number; }",
        "export type Baz = Foo | Bar;",
        "",
      ].join("\n"),
      "src/helpers.ts": "export function compute(x: number): number { return x * 2; }\n",
      "src/extras.ts": Array.from({ length: 10 }, (_, i) => {
        const n = String(i + 1).padStart(2, "0");
        return `export const Extra${n} = ${i + 1};`;
      }).join("\n") + "\n",
      "src/index.ts": tsIndexSrc,
      "src/jsInternal.js": "export const jsSecret = 99;\n",
      "src/jsHelpers.js": 'export function jsAdd(a, b) { return a + b; }\nexport const JS_TAG = "v1";\n',
      "src/barrel.js": jsBarrelSrc,
    });

    const tsPrivateImportLine = lineOf(tsIndexSrc, /^import \{ internal \}/);
    const tsGroupedStart = lineOf(tsIndexSrc, /^export \{$/);
    const tsGroupedEnd = lineOf(tsIndexSrc, /^\} from "\.\/types";$/);
    const jsPrivateImportLine = lineOf(jsBarrelSrc, /^import \{ jsSecret \}/);

    await t.test("TS pure barrel src/index.ts emits kind=reexport exported=true, filters private import, respects --exported and --budget", async () => {
      const res = await runC80(["outline", "src/index.ts", "--budget", "0", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(res, "ts barrel outline --json", "outline");
      const result = env.result;
      assert.strictEqual(result.languageId, "typescript");
      assert.ok(
        Array.isArray(result.symbols) && result.symbols.length >= 3,
        `TS pure barrel must return non-empty reexport symbols (>= 3), got ${JSON.stringify(result.symbols)}`,
      );

      for (let i = 0; i < result.symbols.length; i += 1) {
        assertOutlineReexportSymbolShape(result.symbols[i], result.totalLines, `ts barrel symbols[${i}]`);
      }

      // Plain `import { internal } from "./internal";` stays filtered out.
      assert.strictEqual(
        result.symbols.some(
          (s) =>
            s.startLine === tsPrivateImportLine ||
            s.name.includes("internal") ||
            s.signature.includes("internal"),
        ),
        false,
        `plain TS import must stay filtered out; got ${JSON.stringify(result.symbols)}`,
      );

      // Multi-line `export { Foo, Bar } from "./types";` compacted onto single line.
      const grouped = result.symbols.filter(
        (s) => s.startLine >= tsGroupedStart && s.endLine <= tsGroupedEnd,
      );
      assert.ok(grouped.length >= 1, `missing multi-line export { Foo, Bar } entry in ${JSON.stringify(result.symbols)}`);
      const groupedSig = grouped.map((s) => s.signature).join(" ");
      assert.ok(groupedSig.includes("Foo") && groupedSig.includes("Bar") && groupedSig.includes("./types"));

      // `export * from "./helpers";`
      assert.ok(
        result.symbols.some((s) => /export\s+\*\s+from\b/.test(s.signature) && s.signature.includes("./helpers")),
        `missing export * from "./helpers" in ${JSON.stringify(result.symbols)}`,
      );

      // `export type { Baz } from "./types";`
      assert.ok(
        result.symbols.some((s) => s.signature.includes("Baz") && s.signature.includes("./types")),
        `missing export type { Baz } in ${JSON.stringify(result.symbols)}`,
      );

      // `--exported` retains reexports and excludes private import.
      const expRes = await runC80(["outline", "src/index.ts", "--exported", "--budget", "0", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const expEnv = assertOk(expRes, "ts barrel --exported --json", "outline");
      assert.strictEqual(expEnv.result.symbols.length, result.symbols.length);

      // `--budget 35` compacts cleanly.
      const tightRes = await runC80(["outline", "src/index.ts", "--budget", "35", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const tightEnv = assertOk(tightRes, "ts barrel --budget 35 --json", "outline");
      assert.ok(
        tightEnv.result.truncated === true ||
          tightEnv.result.omittedCount > 0 ||
          tightEnv.result.symbols.length < result.symbols.length,
        `--budget 35 must compact TS barrel (full=${result.symbols.length}, tight=${tightEnv.result.symbols.length})`,
      );
    });

    await t.test("JS pure barrel src/barrel.js emits kind=reexport exported=true and filters private import", async () => {
      const res = await runC80(["outline", "src/barrel.js", "--budget", "0", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(res, "js barrel outline --json", "outline");
      const result = env.result;
      assert.strictEqual(result.languageId, "javascript");
      assert.ok(
        Array.isArray(result.symbols) && result.symbols.length >= 2,
        `JS pure barrel must return >= 2 reexports, got ${JSON.stringify(result.symbols)}`,
      );
      for (let i = 0; i < result.symbols.length; i += 1) {
        assertOutlineReexportSymbolShape(result.symbols[i], result.totalLines, `js barrel symbols[${i}]`);
      }
      assert.strictEqual(
        result.symbols.some(
          (s) =>
            s.startLine === jsPrivateImportLine ||
            s.name.includes("jsSecret") ||
            s.signature.includes("jsSecret"),
        ),
        false,
        `plain JS import must stay filtered out; got ${JSON.stringify(result.symbols)}`,
      );
      assert.ok(
        result.symbols.some((s) => s.signature.includes("jsAdd") && s.signature.includes("JS_TAG")),
        `JS barrel missing export { jsAdd, JS_TAG } in ${JSON.stringify(result.symbols)}`,
      );
      assert.ok(
        result.symbols.some((s) => /export\s+\*\s+from\b/.test(s.signature) && s.signature.includes("./jsHelpers.js")),
        `JS barrel missing export * from "./jsHelpers.js" in ${JSON.stringify(result.symbols)}`,
      );
    });
  });
});

// ===========================================================================
// SURFACE 2: `c80 body <file>:<line>` on Module-Level `use` / `import` Lines
// ===========================================================================

test(
  "Surface 2A [Live rust-analyzer E2E]: Rust c80 body <file>:<line> extracts contiguous module-level use statements and respects flags",
  { skip: !HAS_RUST && "rust-analyzer/cargo not available on PATH" },
  async (t) => {
    await withIsolatedWorkspace("rs-imp", async (sb) => {
      const importsTargetRs = [
        "use std::fmt;",
        "use std::io;",
        "",
        "/// Attached doc comment for grouped import.",
        '#[cfg(not(target_os = "none"))]',
        "use std::collections::{",
        "    BTreeMap,",
        "    HashMap,",
        "};",
        "",
        "pub fn use_maps() -> usize {",
        "    let mut a: BTreeMap<u8, u8> = BTreeMap::new();",
        "    let mut b: HashMap<u8, u8> = HashMap::new();",
        "    a.insert(1, 2);",
        "    b.insert(3, 4);",
        "    let _ = fmt::Error;",
        "    a.len() + b.len()",
        "}",
        "",
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": [
          "[package]",
          'name = "imports_body_probe"',
          'version = "0.1.0"',
          'edition = "2021"',
          "",
        ].join("\n"),
        "src/lib.rs": "pub mod imports_target;\n",
        "src/imports_target.rs": importsTargetRs,
      });

      const targetPath = path.join(sb.ws, "src/imports_target.rs");
      const diskLines = normalizedDiskLines(targetPath);
      const headerUseLine = lineOf(importsTargetRs, /^use std::fmt;$/);
      const singleUseLine = lineOf(importsTargetRs, /^use std::io;$/);
      const docLine = lineOf(importsTargetRs, /^\/\/\/ Attached doc comment/);
      const cfgLine = lineOf(importsTargetRs, /^#\[cfg\(not\(target_os = "none"\)\)\]$/);
      const interiorUseLine = lineOf(importsTargetRs, /^\s+BTreeMap,$/);
      const useEndLine = lineOf(importsTargetRs, /^\};$/);
      const fnInteriorLine = lineOf(importsTargetRs, /^\s+let mut a: BTreeMap/);

      await t.test("interior line of multi-line use returns kind=import with attached doc and #[cfg]", async () => {
        const res = await runC80(
          ["body", `src/imports_target.rs:${interiorUseLine}`, "--wait-ready", "60000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const env = assertOk(res, "rust multi-line use body --json", "body");
        const r = env.result;
        assert.strictEqual(r.kind, "import");
        assert.strictEqual(r.languageId, "rust");
        assert.strictEqual(canon(r.file), canon(targetPath));
        assert.strictEqual(r.startLine, docLine, `expected startLine=${docLine} (doc comment), got ${r.startLine}`);
        assert.strictEqual(r.endLine, useEndLine, `expected endLine=${useEndLine}, got ${r.endLine}`);
        assert.strictEqual(r.truncated, false);
        assert.strictEqual(r.body, diskLines.slice(docLine - 1, useEndLine).join("\n"));
      });

      await t.test("line 1 import returns full header (T1-10) and line > 1 single-line use returns only that statement", async () => {
        const hdrRes = await runC80(["body", `src/imports_target.rs:${headerUseLine}`, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const hdrEnv = assertOk(hdrRes, "rust line-1 header body --json", "body");
        assert.strictEqual(hdrEnv.result.kind, "header");
        assert.strictEqual(hdrEnv.result.startLine, 1);
        assert.strictEqual(hdrEnv.result.endLine, useEndLine);

        const res = await runC80(["body", `src/imports_target.rs:${singleUseLine}`, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust single-line use body --json", "body");
        const r = env.result;
        assert.strictEqual(r.kind, "import");
        assert.strictEqual(r.startLine, singleUseLine);
        assert.strictEqual(r.endLine, singleUseLine);
        assert.strictEqual(r.body, "use std::io;");
      });

      await t.test("--no-doc strips attached doc comment while preserving #[cfg] and use body", async () => {
        const res = await runC80(["body", `src/imports_target.rs:${interiorUseLine}`, "--no-doc", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust use body --no-doc --json", "body");
        const r = env.result;
        assert.strictEqual(r.kind, "import");
        assert.strictEqual(r.body.includes("/// Attached doc comment"), false, "--no-doc must strip doc comment");
        assert.strictEqual(r.startLine, cfgLine, `expected --no-doc startLine=${cfgLine} (#[cfg]), got ${r.startLine}`);
        assert.strictEqual(r.endLine, useEndLine);
        assert.strictEqual(r.body, diskLines.slice(cfgLine - 1, useEndLine).join("\n"));
      });

      await t.test("--context 1 expands surrounding lines verbatim", async () => {
        const res = await runC80(["body", `src/imports_target.rs:${interiorUseLine}`, "--context", "1", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust use body --context 1 --json", "body");
        const r = env.result;
        assert.strictEqual(r.kind, "import");
        assert.strictEqual(r.startLine, docLine - 1);
        assert.strictEqual(r.endLine, useEndLine + 1);
        assert.strictEqual(r.body, diskLines.slice(docLine - 2, useEndLine + 1).join("\n"));
      });

      await t.test("--raw outputs unnumbered verbatim import lines in text mode", async () => {
        const res = await runC80(["body", `src/imports_target.rs:${interiorUseLine}`, "--raw"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(res.status, 0, `rust use --raw failed: ${res.stderr}`);
        const expectedRaw = diskLines.slice(docLine - 1, useEndLine).join("\n");
        assert.ok(
          res.stdout.includes(expectedRaw),
          `--raw output must contain verbatim unnumbered lines:\nexpected:\n${expectedRaw}\ngot:\n${res.stdout}`,
        );
        assert.doesNotMatch(res.stdout, /^\s*\d+\s*\|\s*use std::collections::\{/m);
      });

      await t.test("--with-imports attaches top-of-file imports block alongside import body", async () => {
        const res = await runC80(["body", `src/imports_target.rs:${interiorUseLine}`, "--with-imports", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust use body --with-imports --json", "body");
        const r = env.result;
        assert.strictEqual(r.kind, "import");
        assert.ok(r.imports && typeof r.imports === "object", "--with-imports must attach result.imports");
        assert.strictEqual(r.imports.startLine, 1);
        assert.strictEqual(r.imports.endLine, useEndLine);
        assert.strictEqual(r.imports.text, diskLines.slice(0, useEndLine).join("\n"));
      });

      await t.test("line inside normal function still resolves normal function symbol (not kind=import)", async () => {
        const res = await runC80(["body", `src/imports_target.rs:${fnInteriorLine}`, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust normal fn body --json", "body");
        assert.strictEqual(env.result.symbol, "use_maps");
        assert.strictEqual(env.result.kind, "function");
      });
    });
  },
);

test("Surface 2B [Live TS E2E]: TypeScript c80 body <file>:<line> extracts contiguous module-level import statements and respects flags", async (t) => {
  await withIsolatedWorkspace("ts-imp", async (sb) => {
    linkTypeScript(sb.ws);
    const consumerTs = [
      "/** Doc note for alpha/beta import. */",
      "import {",
      "  AlphaType,",
      "  BetaType,",
      '} from "./mod";',
      'import { gamma } from "./other";',
      "",
      "export function combine(a: AlphaType, b: BetaType): number {",
      "  return a.value + b.value + gamma();",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "src/mod.ts": "export interface AlphaType { value: number; }\nexport interface BetaType { value: number; }\n",
      "src/other.ts": "export function gamma(): number { return 7; }\n",
      "src/consumer.ts": consumerTs,
    });

    const consumerPath = path.join(sb.ws, "src/consumer.ts");
    const diskLines = normalizedDiskLines(consumerPath);
    const docLine = lineOf(consumerTs, /^\/\*\* Doc note/);
    const importOpenLine = lineOf(consumerTs, /^import \{$/);
    const interiorImportLine = lineOf(consumerTs, /^\s+AlphaType,$/);
    const multiImportEnd = lineOf(consumerTs, /^\} from "\.\/mod";$/);
    const secondImportLine = lineOf(consumerTs, /^import \{ gamma \}/);
    const fnBodyLine = lineOf(consumerTs, /^\s+return a\.value/);

    await t.test("opening, interior, and closing lines of multi-line TS import all return kind=import with exact contiguous span", async () => {
      for (const [desc, ln] of [
        ["import open line", importOpenLine],
        ["interior specifier line", interiorImportLine],
        ["closing from line", multiImportEnd],
      ]) {
        const res = await runC80(["body", `src/consumer.ts:${ln}`, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, `ts multi-line import (${desc}, line ${ln}) --json`, "body");
        const r = env.result;
        assert.strictEqual(r.kind, "import", `${desc}: expected kind=import, got ${JSON.stringify(r.kind)}`);
        assert.strictEqual(r.languageId, "typescript");
        assert.strictEqual(canon(r.file), canon(consumerPath));
        assert.strictEqual(r.startLine, docLine, `${desc}: startLine expected ${docLine}, got ${r.startLine}`);
        assert.strictEqual(r.endLine, multiImportEnd, `${desc}: endLine expected ${multiImportEnd}, got ${r.endLine}`);
        assert.strictEqual(r.truncated, false);
        assert.strictEqual(r.body, diskLines.slice(docLine - 1, multiImportEnd).join("\n"));
        assert.strictEqual(r.body.includes("gamma"), false, `${desc}: must not swallow sibling import on next line`);
      }
    });

    await t.test("single-line TS import returns exact 1-line span", async () => {
      const res = await runC80(["body", `src/consumer.ts:${secondImportLine}`, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(res, "ts single-line import body --json", "body");
      assert.strictEqual(env.result.kind, "import");
      assert.strictEqual(env.result.startLine, secondImportLine);
      assert.strictEqual(env.result.endLine, secondImportLine);
      assert.strictEqual(env.result.body, 'import { gamma } from "./other";');
    });

    await t.test("TS import line respects --no-doc, --context 1, --raw, and --with-imports", async () => {
      const noDocRes = await runC80(["body", `src/consumer.ts:${importOpenLine}`, "--no-doc", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const noDocEnv = assertOk(noDocRes, "ts import --no-doc --json", "body");
      assert.strictEqual(noDocEnv.result.kind, "import");
      assert.strictEqual(noDocEnv.result.startLine, importOpenLine);
      assert.strictEqual(noDocEnv.result.endLine, multiImportEnd);
      assert.strictEqual(noDocEnv.result.body, diskLines.slice(importOpenLine - 1, multiImportEnd).join("\n"));

      const ctxRes = await runC80(["body", `src/consumer.ts:${importOpenLine}`, "--context", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const ctxEnv = assertOk(ctxRes, "ts import --context 1 --json", "body");
      assert.strictEqual(ctxEnv.result.kind, "import");
      assert.strictEqual(ctxEnv.result.startLine, 1);
      assert.strictEqual(ctxEnv.result.endLine, multiImportEnd + 1);
      assert.strictEqual(ctxEnv.result.body, diskLines.slice(0, multiImportEnd + 1).join("\n"));

      const rawRes = await runC80(["body", `src/consumer.ts:${importOpenLine}`, "--raw"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(rawRes.status, 0);
      assert.ok(rawRes.stdout.includes(diskLines.slice(docLine - 1, multiImportEnd).join("\n")));
      assert.doesNotMatch(rawRes.stdout, /^\s*\d+\s*\|\s*import \{/m);

      const withImpRes = await runC80(["body", `src/consumer.ts:${importOpenLine}`, "--with-imports", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const withImpEnv = assertOk(withImpRes, "ts import --with-imports --json", "body");
      assert.ok(withImpEnv.result.imports && typeof withImpEnv.result.imports === "object");
      assert.strictEqual(withImpEnv.result.imports.endLine, secondImportLine);
      assert.ok(withImpEnv.result.imports.text.includes('import { gamma } from "./other";'));
    });

    await t.test("line inside normal TS function resolves function symbol (not kind=import)", async () => {
      const res = await runC80(["body", `src/consumer.ts:${fnBodyLine}`, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(res, "ts normal fn body --json", "body");
      assert.strictEqual(env.result.symbol, "combine");
      assert.strictEqual(env.result.kind, "function");
    });
  });
});

// ===========================================================================
// SURFACE 3: Rust `pub use` Re-Export & Macro-Declared Struct Fallback in `c80 body`
// ===========================================================================

test(
  "Surface 3 [Live rust-analyzer E2E]: Rust c80 body <file>::<Sym> resolves pub use re-exports with reexportedFrom and macro-declared structs",
  { skip: !HAS_RUST && "rust-analyzer/cargo not available on PATH" },
  async (t) => {
    await withIsolatedWorkspace("rs-reexp", async (sb) => {
      const innerRs = [
        "/// Maximum items allowed in one batch.",
        "pub const MAGIC_LIMIT: usize = 4096;",
        "",
        "/// Core execution engine.",
        "pub struct Engine {",
        "    pub workers: usize,",
        "}",
        "",
        "pub struct Helper {",
        "    pub tag: u32,",
        "}",
        "",
        "/// Crate-internal capability token.",
        "pub(crate) struct InternalCap {",
        "    pub level: u8,",
        "}",
        "",
        "pub struct PrivateOnly {",
        "    pub secret: u8,",
        "}",
        "",
      ].join("\n");

      const barrelModRs = [
        "use crate::inner::PrivateOnly;",
        "",
        "pub use crate::inner::MAGIC_LIMIT;",
        "pub use crate::inner::{",
        "    Engine,",
        "    Helper,",
        "};",
        "pub(crate) use crate::inner::InternalCap;",
        "",
      ].join("\n");

      const monotonicSeqRs = [
        "macro_rules! monotonic_seq {",
        "    ($name:ident, $inner:ty) => {",
        "        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]",
        "        pub struct $name(pub $inner);",
        "    };",
        "}",
        "",
        "macro_rules! define_id {",
        "    ($vis:vis struct $name:ident($field_vis:vis $inner:ty);) => {",
        "        #[derive(Debug, Clone, Copy, PartialEq, Eq)]",
        "        $vis struct $name($field_vis $inner);",
        "    };",
        "}",
        "",
        "/// Monotonic sequence number for WAL log segments.",
        "#[allow(dead_code)]",
        "monotonic_seq!(LogSegmentSeq, u64);",
        "",
        "/// Custom typed identifier built via struct-form macro.",
        "#[allow(dead_code)]",
        "define_id!(",
        "    pub struct CustomId(pub u32);",
        ");",
        "",
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": [
          "[package]",
          'name = "reexport_macro_probe"',
          'version = "0.1.0"',
          'edition = "2021"',
          "",
        ].join("\n"),
        "src/lib.rs": "pub mod inner;\npub mod barrel;\npub mod monotonic_seq;\n",
        "src/inner.rs": innerRs,
        "src/barrel/mod.rs": barrelModRs,
        "src/monotonic_seq.rs": monotonicSeqRs,
      });

      const innerPath = path.join(sb.ws, "src/inner.rs");
      const barrelPath = path.join(sb.ws, "src/barrel/mod.rs");
      const seqPath = path.join(sb.ws, "src/monotonic_seq.rs");
      const innerLines = normalizedDiskLines(innerPath);
      const seqLines = normalizedDiskLines(seqPath);

      const magicReexpLine = lineOf(barrelModRs, /^pub use crate::inner::MAGIC_LIMIT;$/);
      const groupStartLine = lineOf(barrelModRs, /^pub use crate::inner::\{$/);
      const groupEndLine = lineOf(barrelModRs, /^\};$/);
      const capReexpLine = lineOf(barrelModRs, /^pub\(crate\) use crate::inner::InternalCap;$/);

      const seqDocLine = lineOf(monotonicSeqRs, /^\/\/\/ Monotonic sequence number/);
      const seqInvokeLine = lineOf(monotonicSeqRs, /^monotonic_seq!\(LogSegmentSeq, u64\);$/);
      const customDocLine = lineOf(monotonicSeqRs, /^\/\/\/ Custom typed identifier/);
      const customEndLine = lineOf(monotonicSeqRs, /^\);$/);

      await t.test("direct pub use (MAGIC_LIMIT) resolves body from src/inner.rs and attaches reexportedFrom", async () => {
        const res = await runC80(["body", "src/barrel/mod.rs::MAGIC_LIMIT", "--wait-ready", "60000", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust pub use MAGIC_LIMIT --json", "body");
        const r = env.result;
        assert.strictEqual(canon(r.file), canon(innerPath), `expected resolved file src/inner.rs, got ${r.file}`);
        assert.ok(r.body.includes("pub const MAGIC_LIMIT: usize = 4096;"), `unexpected body:\n${r.body}`);
        assert.strictEqual(r.body, innerLines.slice(r.startLine - 1, r.endLine).join("\n"));
        assert.ok(r.reexportedFrom && typeof r.reexportedFrom === "object", "must attach reexportedFrom");
        assert.strictEqual(canon(r.reexportedFrom.file), canon(barrelPath));
        assert.strictEqual(r.reexportedFrom.line, magicReexpLine);
      });

      await t.test("multi-line grouped pub use (Engine) and pub(crate) use (InternalCap) resolve with reexportedFrom", async () => {
        const engRes = await runC80(["body", "src/barrel/mod.rs::Engine", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const engEnv = assertOk(engRes, "rust grouped pub use Engine --json", "body");
        const eng = engEnv.result;
        assert.strictEqual(canon(eng.file), canon(innerPath));
        assert.ok(eng.body.includes("pub struct Engine") && eng.body.includes("pub workers: usize,"));
        assert.strictEqual(eng.body, innerLines.slice(eng.startLine - 1, eng.endLine).join("\n"));
        assert.ok(eng.reexportedFrom && typeof eng.reexportedFrom === "object");
        assert.strictEqual(canon(eng.reexportedFrom.file), canon(barrelPath));
        assert.ok(
          eng.reexportedFrom.line >= groupStartLine && eng.reexportedFrom.line <= groupEndLine,
          `reexportedFrom.line (${eng.reexportedFrom.line}) must fall inside grouped pub use ${groupStartLine}..${groupEndLine}`,
        );

        const capRes = await runC80(["body", "src/barrel/mod.rs::InternalCap", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const capEnv = assertOk(capRes, "rust pub(crate) use InternalCap --json", "body");
        const cap = capEnv.result;
        assert.strictEqual(canon(cap.file), canon(innerPath));
        assert.ok(cap.body.includes("pub(crate) struct InternalCap"));
        assert.ok(cap.reexportedFrom && typeof cap.reexportedFrom === "object");
        assert.strictEqual(canon(cap.reexportedFrom.file), canon(barrelPath));
        assert.strictEqual(cap.reexportedFrom.line, capReexpLine);
      });

      await t.test("non-existent symbol and private use on barrel exit 2 with error.code=not-found", async () => {
        const missingRes = await runC80(["body", "src/barrel/mod.rs::NoSuchSym", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assertRefusal(missingRes, "barrel NoSuchSym", "not-found", "body");

        const privRes = await runC80(["body", "src/barrel/mod.rs::PrivateOnly", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assertRefusal(privRes, "barrel private use PrivateOnly", "not-found", "body");
      });

      await t.test("macro-declared struct monotonic_seq!(LogSegmentSeq, u64) returns macro span with doc/attr and kind in [macro, struct]", async () => {
        const res = await runC80(["body", "src/monotonic_seq.rs::LogSegmentSeq", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust macro LogSegmentSeq --json", "body");
        const r = env.result;
        assert.strictEqual(canon(r.file), canon(seqPath));
        assert.ok(
          r.kind === "macro" || r.kind === "struct",
          `expected kind in ["macro", "struct"], got ${JSON.stringify(r.kind)}`,
        );
        assert.strictEqual(r.startLine, seqDocLine, `expected startLine=${seqDocLine} (with doc/attr), got ${r.startLine}`);
        assert.strictEqual(r.endLine, seqInvokeLine, `expected endLine=${seqInvokeLine}, got ${r.endLine}`);
        assert.strictEqual(r.body, seqLines.slice(seqDocLine - 1, seqInvokeLine).join("\n"));
      });

      await t.test("multi-line macro define_id!(pub struct CustomId ...) returns full macro span with doc/attr", async () => {
        const res = await runC80(["body", "src/monotonic_seq.rs::CustomId", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust macro CustomId --json", "body");
        const r = env.result;
        assert.strictEqual(canon(r.file), canon(seqPath));
        assert.ok(
          r.kind === "macro" || r.kind === "struct",
          `expected kind in ["macro", "struct"], got ${JSON.stringify(r.kind)}`,
        );
        assert.strictEqual(r.startLine, customDocLine, `expected startLine=${customDocLine}, got ${r.startLine}`);
        assert.strictEqual(r.endLine, customEndLine, `expected endLine=${customEndLine}, got ${r.endLine}`);
        assert.strictEqual(r.body, seqLines.slice(customDocLine - 1, customEndLine).join("\n"));
      });

      await t.test("non-existent symbol in macro file still exits 2 with error.code=not-found", async () => {
        const res = await runC80(["body", "src/monotonic_seq.rs::MissingSeq", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assertRefusal(res, "macro file MissingSeq", "not-found", "body");
      });
    });
  },
);

// ===========================================================================
// SURFACE 4: `c80 shape` Dedupe, Batch Budget, Rust Visibility & Cross-Mod Impl
// ===========================================================================

test("Surface 4A [Live TS E2E]: c80 shape cross-batch transitive deduplication and shell-safe default batch budget", async (t) => {
  await withIsolatedWorkspace("ts-shp", async (sb) => {
    linkTypeScript(sb.ws);

    const sharedVariants = [
      "VariantAlpha01",
      "VariantBeta02",
      "VariantGamma03",
      "VariantDelta04",
      "VariantEpsilon05",
      "VariantZeta06",
      "VariantEta07",
      "VariantTheta08",
      "VariantIota09",
      "VariantKappa10",
      "VariantLambda11",
      "VariantMu12",
    ];

    const dedupeTs = [
      "export enum SharedError {",
      ...sharedVariants.map((v) => `  ${v} = "${v}",`),
      "}",
      "",
      "export interface TypeA {",
      "  err: SharedError;",
      "  payloadA: string;",
      "}",
      "",
      "export interface TypeB {",
      "  err: SharedError;",
      "  payloadB: number;",
      "}",
      "",
      "export interface TypeC {",
      "  err: SharedError;",
      "  payloadC: boolean;",
      "}",
      "",
    ].join("\n");

    // 4 large batch types (~5 KB each -> ~20 KB combined unbudgeted > 15 KB),
    // plus SoloBig (~12.2 KB -> > 10,240B batch cap and < 16,000B single-type default 4000 tokens).
    const bigLines = [];
    for (const tag of ["A", "B", "C", "D"]) {
      for (let i = 1; i <= 10; i += 1) {
        const idx = String(i).padStart(2, "0");
        bigLines.push(`export interface Sub${tag}${idx} {`);
        for (let f = 1; f <= 10; f += 1) {
          bigLines.push(`  property_descriptor_slot_${tag}_${idx}_${f}: string;`);
        }
        bigLines.push("}");
      }
      bigLines.push(`export interface Big${tag} {`);
      for (let i = 1; i <= 10; i += 1) {
        const idx = String(i).padStart(2, "0");
        bigLines.push(`  sub${idx}: Sub${tag}${idx};`);
      }
      bigLines.push("}");
      bigLines.push("");
    }

    for (let i = 1; i <= 24; i += 1) {
      const idx = String(i).padStart(2, "0");
      bigLines.push(`export interface SoloSub${idx} {`);
      for (let f = 1; f <= 10; f += 1) {
        bigLines.push(`  solo_descriptor_field_${idx}_${f}: number;`);
      }
      bigLines.push("}");
    }
    bigLines.push("export interface SoloBig {");
    for (let i = 1; i <= 24; i += 1) {
      const idx = String(i).padStart(2, "0");
      bigLines.push(`  part${idx}: SoloSub${idx};`);
    }
    bigLines.push("}");
    bigLines.push("");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "src/dedupe.ts": dedupeTs,
      "src/bigBatch.ts": bigLines.join("\n"),
    });

    await t.test("batched shape TypeA TypeB TypeC renders SharedError once under TypeA and emits // SharedError (shown above) under TypeB and TypeC", async () => {
      const jsonRes = await runC80(["shape", "TypeA", "TypeB", "TypeC", "--lang", "ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(jsonRes, "ts shape dedupe --json", "shape");
      assert.strictEqual(env.result.batch, true);
      assert.strictEqual(env.result.results.length, 3);
      for (const item of env.result.results) {
        assert.strictEqual(item.ok, true, `expected ok for ${item.typeName}`);
      }

      const [a, b, c] = env.result.results.map((x) => x.result);
      assert.ok(
        a.block.includes("VariantAlpha01") && a.block.includes("VariantMu12"),
        `TypeA block must render full SharedError definition:\n${a.block}`,
      );

      for (const [name, r] of [
        ["TypeB", b],
        ["TypeC", c],
      ]) {
        assert.strictEqual(
          r.block.includes("VariantAlpha01") || r.block.includes("VariantMu12"),
          false,
          `${name} block must NOT repeat SharedError body:\n${r.block}`,
        );
        assert.ok(
          r.block.includes("// SharedError (shown above)"),
          `${name} block must emit 1-line "// SharedError (shown above)" note:\n${r.block}`,
        );
      }

      // Text mode renders SharedError body exactly once and includes two shown-above notes.
      const textRes = await runC80(["shape", "TypeA", "TypeB", "TypeC", "--lang", "ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(textRes.status, 0);
      assert.strictEqual(
        countOccurrences(textRes.stdout, "VariantAlpha01"),
        1,
        `text batch must render SharedError variants exactly once:\n${textRes.stdout}`,
      );
      assert.strictEqual(
        countOccurrences(textRes.stdout, "// SharedError (shown above)"),
        2,
        `text batch must emit two "// SharedError (shown above)" notes:\n${textRes.stdout}`,
      );
    });

    await t.test("single-type shape TypeB renders SharedError in full (no cross-invocation dedup leak)", async () => {
      const res = await runC80(["shape", "TypeB", "--lang", "ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(res, "ts single shape TypeB --json", "shape");
      assert.strictEqual(env.result.typeName, "TypeB");
      assert.ok(env.result.block.includes("VariantAlpha01") && env.result.block.includes("VariantMu12"));
      assert.strictEqual(env.result.block.includes("(shown above)"), false);
    });

    await t.test("explicit --budget 0 emits full > 15 KB batch output with zero dropped defs", async () => {
      const textRes = await runC80(["shape", "BigA", "BigB", "BigC", "BigD", "--lang", "ts", "--budget", "0"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(textRes.status, 0);
      const unbudgetedBytes = Buffer.byteLength(textRes.stdout, "utf8");
      assert.ok(
        unbudgetedBytes > 15000,
        `fixture bug: unbudgeted BigA..BigD must exceed 15,000 bytes, got ${unbudgetedBytes}`,
      );

      const jsonRes = await runC80(
        ["shape", "BigA", "BigB", "BigC", "BigD", "--lang", "ts", "--budget", "0", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      const env = assertOk(jsonRes, "ts batch --budget 0 --json", "shape");
      assert.strictEqual(env.result.batch, true);
      for (const item of env.result.results) {
        assert.strictEqual(item.ok, true);
        assert.deepStrictEqual(
          item.result.dropped,
          [],
          `--budget 0 must not drop any defs for ${item.typeName}`,
        );
      }
    });

    await t.test("omitted --budget on 4-type batch stays < 10,240 bytes with deterministic fair allocation across all 4 types", async () => {
      const run1 = await runC80(["shape", "BigA", "BigB", "BigC", "BigD", "--lang", "ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(run1.status, 0);
      const defaultBatchBytes = Buffer.byteLength(run1.stdout, "utf8");
      assert.ok(
        defaultBatchBytes < 10240,
        `default multi-type batch text must stay < 10,240 bytes, got ${defaultBatchBytes} bytes`,
      );

      // Deterministic across repeat runs.
      const run2 = await runC80(["shape", "BigA", "BigB", "BigC", "BigD", "--lang", "ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(run2.status, 0);
      assert.strictEqual(run2.stdout, run1.stdout, "default batch allocation must be deterministic");

      // Fair allocation across all 4 types (no Type 1 eating 100% and starving Types 2-4).
      const jsonRes = await runC80(["shape", "BigA", "BigB", "BigC", "BigD", "--lang", "ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(jsonRes, "ts default batch --json", "shape");
      assert.strictEqual(env.result.batch, true);
      assert.strictEqual(env.result.results.length, 4);

      const lengths = [];
      for (const item of env.result.results) {
        assert.strictEqual(item.ok, true, `${item.typeName} must succeed`);
        assert.ok(
          item.result.block.includes(`interface ${item.typeName}`),
          `${item.typeName} must be represented with its primary interface (not starved):\n${item.result.block}`,
        );
        lengths.push(item.result.block.length);
      }
      const totalBlockChars = lengths.reduce((a, b) => a + b, 0);
      assert.ok(totalBlockChars > 0);
      for (let i = 0; i < lengths.length; i += 1) {
        const share = lengths[i] / totalBlockChars;
        assert.ok(
          share >= 0.1 && share <= 0.5,
          `unfair batch budget allocation across BigA..BigD: block lengths=${JSON.stringify(lengths)} (item ${i} share=${share.toFixed(2)})`,
        );
      }
    });

    await t.test("single-type SoloBig uses shell-safe default <= 9,500 B while explicit --budget 4000 exceeds 10,240 B", async () => {
      const defaultRes = await runC80(["shape", "SoloBig", "--lang", "ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(defaultRes.status, 0);
      const defaultBytes = Buffer.byteLength(defaultRes.stdout, "utf8");
      assert.ok(
        defaultBytes <= 9500,
        `SoloBig single-type default (--budget 2200) must stay <= 9,500 B, got ${defaultBytes}B`,
      );

      const textRes = await runC80(["shape", "SoloBig", "--lang", "ts", "--budget", "4000"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(textRes.status, 0);
      const soloBytes = Buffer.byteLength(textRes.stdout, "utf8");
      assert.ok(
        soloBytes > 10240,
        `SoloBig explicit --budget 4000 must exceed batch cap 10,240B, got ${soloBytes}B`,
      );

      const jsonRes = await runC80(["shape", "SoloBig", "--lang", "ts", "--budget", "4000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(jsonRes, "ts single SoloBig --budget 4000 --json", "shape");
      assert.deepStrictEqual(env.result.dropped, [], "SoloBig must fit explicit --budget 4000 without drops");
    });

    await t.test("explicit --budget <n> on batch honors tighter and looser budgets", async () => {
      const defaultRes = await runC80(["shape", "BigA", "BigB", "BigC", "BigD", "--lang", "ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(defaultRes.status, 0);
      const defaultBytes = Buffer.byteLength(defaultRes.stdout, "utf8");

      const tightRes = await runC80(["shape", "BigA", "BigB", "BigC", "BigD", "--lang", "ts", "--budget", "400"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(tightRes.status, 0);
      const tightBytes = Buffer.byteLength(tightRes.stdout, "utf8");
      assert.ok(
        tightBytes < defaultBytes && tightBytes < 6000,
        `--budget 400 (${tightBytes}B) must be smaller than default batch (${defaultBytes}B) and under 6000B`,
      );
      for (const name of ["BigA", "BigB", "BigC", "BigD"]) {
        assert.ok(tightRes.stdout.includes(`interface ${name}`), `--budget 400 starved ${name}`);
      }

      const looseRes = await runC80(["shape", "BigA", "BigB", "BigC", "BigD", "--lang", "ts", "--budget", "5000"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(looseRes.status, 0);
      const looseBytes = Buffer.byteLength(looseRes.stdout, "utf8");
      assert.ok(
        looseBytes > defaultBytes && looseBytes > 12000,
        `--budget 5000 (${looseBytes}B) must exceed default batch (${defaultBytes}B) and 12000B`,
      );
    });
  });
});

test(
  "Surface 4B [Live rust-analyzer E2E]: Rust c80 shape transitive dedupe, method visibility/#[cfg] fidelity, and cross-module inherent impls",
  { skip: !HAS_RUST && "rust-analyzer/cargo not available on PATH" },
  async (t) => {
    await withIsolatedWorkspace("rs-shp", async (sb) => {
      const dedupeRs = [
        "pub enum SharedFault {",
        "    DiskFull,",
        "    ChecksumMismatch,",
        "    SequenceGap,",
        "    LeaseExpired,",
        "    WriteStalled,",
        "    CorruptionDetected,",
        "    ReplayAborted,",
        "    SegmentClosed,",
        "}",
        "",
        "pub struct WriterState {",
        "    pub last_fault: Option<SharedFault>,",
        "    pub epoch: u64,",
        "}",
        "",
        "pub struct ReaderState {",
        "    pub last_fault: Option<SharedFault>,",
        "    pub cursor: u64,",
        "}",
        "",
      ].join("\n");

      const ledgerRs = [
        "pub struct Ledger {",
        "    pub entries: u64,",
        "    dirty: bool,",
        "}",
        "",
        "impl Ledger {",
        "    pub fn open(entries: u64) -> Self {",
        "        Self { entries, dirty: false }",
        "    }",
        "",
        "    pub(crate) fn flush(&mut self) -> u64 {",
        "        self.dirty = false;",
        "        self.entries",
        "    }",
        "",
        "    pub(super) fn compact(&mut self) -> usize {",
        "        self.dirty = true;",
        "        self.entries as usize",
        "    }",
        "",
        "    pub(in crate::storage) fn seal(&mut self) -> bool {",
        "        !self.dirty",
        "    }",
        "",
        "    fn internal_check(&self) -> bool {",
        "        self.entries > 0 || !self.dirty",
        "    }",
        "",
        "    #[cfg(test)]",
        "    pub fn reset_for_test(&mut self) {",
        "        self.entries = 0;",
        "        self.dirty = false;",
        "    }",
        "}",
        "",
      ].join("\n");

      const typesRs = [
        "/// Block size on the storage grid.",
        "pub struct MetablockSize {",
        "    pub bytes: usize,",
        "}",
        "",
        "/// Unrelated struct whose impl in grid.rs must never leak into MetablockSize.",
        "pub struct OtherGridType {",
        "    pub slots: usize,",
        "}",
        "",
        "/// Generic ring buffer with inherent impl in sibling grid.rs.",
        "pub struct RingBuf<T> {",
        "    pub items: Vec<T>,",
        "}",
        "",
      ].join("\n");

      const gridRs = [
        "use std::fmt;",
        "use crate::types::{MetablockSize, OtherGridType, RingBuf};",
        "",
        "impl MetablockSize {",
        "    pub fn new(bytes: usize) -> Self {",
        "        Self { bytes }",
        "    }",
        "",
        "    pub(crate) fn align_up(&self, offset: usize) -> usize {",
        "        let b = self.bytes.max(1);",
        "        ((offset + b - 1) / b) * b",
        "    }",
        "",
        "    #[cfg(test)]",
        "    pub fn test_default() -> Self {",
        "        Self { bytes: 4096 }",
        "    }",
        "}",
        "",
        "impl fmt::Display for MetablockSize {",
        "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
        '        write!(f, "{}B", self.bytes)',
        "    }",
        "}",
        "",
        "impl OtherGridType {",
        "    pub fn unrelated_slot_count(&self) -> usize {",
        "        self.slots",
        "    }",
        "}",
        "",
        "impl<T> RingBuf<T> {",
        "    pub fn capacity_hint(&self) -> usize {",
        "        self.items.capacity()",
        "    }",
        "}",
        "",
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": [
          "[package]",
          'name = "shape_rust_probe"',
          'version = "0.1.0"',
          'edition = "2021"',
          "",
        ].join("\n"),
        "src/lib.rs": "pub mod dedupe;\npub mod storage;\npub mod types;\npub mod grid;\n",
        "src/dedupe.rs": dedupeRs,
        "src/storage/mod.rs": "pub mod ledger;\n",
        "src/storage/ledger.rs": ledgerRs,
        "src/types.rs": typesRs,
        "src/grid.rs": gridRs,
      });

      await t.test("Rust batched shape WriterState ReaderState deduplicates SharedFault with // SharedFault (shown above)", async () => {
        const res = await runC80(
          ["shape", "WriterState", "ReaderState", "--lang", "rs", "--wait-ready", "60000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const env = assertOk(res, "rust shape dedupe --json", "shape");
        assert.strictEqual(env.result.batch, true);
        assert.strictEqual(env.result.results.length, 2);
        const [writer, reader] = env.result.results.map((x) => {
          assert.strictEqual(x.ok, true);
          return x.result;
        });

        assert.ok(
          writer.block.includes("DiskFull") && writer.block.includes("SegmentClosed"),
          `WriterState block must include full SharedFault:\n${writer.block}`,
        );
        assert.strictEqual(
          reader.block.includes("DiskFull") || reader.block.includes("SegmentClosed"),
          false,
          `ReaderState block must NOT repeat SharedFault variants:\n${reader.block}`,
        );
        assert.ok(
          reader.block.includes("// SharedFault (shown above)"),
          `ReaderState block must emit "// SharedFault (shown above)":\n${reader.block}`,
        );

        const textRes = await runC80(["shape", "WriterState", "ReaderState", "--lang", "rs"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(textRes.status, 0);
        assert.strictEqual(countOccurrences(textRes.stdout, "DiskFull"), 1);
        assert.strictEqual(countOccurrences(textRes.stdout, "// SharedFault (shown above)"), 1);

        // Single-type query on ReaderState still renders SharedFault in full.
        const soloRes = await runC80(["shape", "ReaderState", "--lang", "rs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const soloEnv = assertOk(soloRes, "rust solo ReaderState --json", "shape");
        assert.ok(soloEnv.result.block.includes("DiskFull") && soloEnv.result.block.includes("SegmentClosed"));
      });

      await t.test("Rust shape Ledger preserves exact visibility prefixes and #[cfg(test)]", async () => {
        const res = await runC80(["shape", "Ledger", "--lang", "rs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust shape Ledger --json", "shape");
        const block = env.result.block;
        const lines = block.split("\n");

        const findMethodLine = (name) => {
          const idx = lines.findIndex((l) => new RegExp(`\\b${name}\\s*\\(`).test(l));
          assert.ok(idx >= 0, `method ${name} missing from Ledger shape:\n${block}`);
          return { idx, line: lines[idx], prev: idx > 0 ? lines[idx - 1] : "" };
        };

        const open = findMethodLine("open");
        assert.match(open.line, /^\s*pub\s+(?:fn\s+)?open\b/, `open must preserve 'pub': ${open.line}`);
        assert.doesNotMatch(open.line, /pub\(/, `open must be plain pub: ${open.line}`);

        const flush = findMethodLine("flush");
        assert.match(
          flush.line,
          /^\s*pub\(crate\)\s+(?:fn\s+)?flush\b/,
          `flush must preserve 'pub(crate)': ${flush.line}`,
        );

        const compact = findMethodLine("compact");
        assert.match(
          compact.line,
          /^\s*pub\(super\)\s+(?:fn\s+)?compact\b/,
          `compact must preserve 'pub(super)': ${compact.line}`,
        );

        const seal = findMethodLine("seal");
        assert.match(
          seal.line,
          /^\s*pub\(in\s+crate::storage\)\s+(?:fn\s+)?seal\b/,
          `seal must preserve 'pub(in crate::storage)': ${seal.line}`,
        );

        const internalCheck = findMethodLine("internal_check");
        assert.doesNotMatch(
          internalCheck.line,
          /\bpub\b/,
          `private internal_check must NOT get bogus 'pub': ${internalCheck.line}`,
        );

        const reset = findMethodLine("reset_for_test");
        assert.match(
          reset.line,
          /\bpub\s+(?:fn\s+)?reset_for_test\b/,
          `reset_for_test must preserve 'pub': ${reset.line}`,
        );
        assert.ok(
          reset.line.includes("#[cfg(test)]") || reset.prev.trim() === "#[cfg(test)]",
          `reset_for_test must preserve #[cfg(test)] (prev=${JSON.stringify(reset.prev)}, line=${JSON.stringify(reset.line)})\nfull block:\n${block}`,
        );
      });

      await t.test("Rust shape MetablockSize merges cross-module inherent impl from src/grid.rs with // in ...grid.rs and excludes Display::fmt & OtherGridType", async () => {
        const res = await runC80(["shape", "MetablockSize", "--lang", "rs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust shape MetablockSize --json", "shape");
        const block = env.result.block;
        const lines = block.split("\n");

        assert.strictEqual(canon(env.result.definedIn), canon(path.join(sb.ws, "src/types.rs")));
        assert.ok(block.includes("struct MetablockSize") && block.includes("pub bytes: usize"));

        // Concise `// in ...grid.rs` provenance comment.
        assert.match(
          block,
          /\/\/\s*in\s+[^\n]*grid\.rs/,
          `cross-module inherent impl must include concise '// in ...grid.rs' comment:\n${block}`,
        );

        const findMethod = (name) => {
          const idx = lines.findIndex((l) => new RegExp(`\\b${name}\\s*\\(`).test(l));
          assert.ok(idx >= 0, `cross-module inherent method ${name} missing from MetablockSize shape:\n${block}`);
          return { line: lines[idx], prev: idx > 0 ? lines[idx - 1] : "" };
        };

        const mNew = findMethod("new");
        assert.match(mNew.line, /\bpub\s+(?:fn\s+)?new\b/, `new must preserve 'pub': ${mNew.line}`);

        const mAlign = findMethod("align_up");
        assert.match(
          mAlign.line,
          /\bpub\(crate\)\s+(?:fn\s+)?align_up\b/,
          `align_up must preserve 'pub(crate)': ${mAlign.line}`,
        );

        const mTest = findMethod("test_default");
        assert.match(mTest.line, /\bpub\s+(?:fn\s+)?test_default\b/, `test_default must preserve 'pub': ${mTest.line}`);
        assert.ok(
          mTest.line.includes("#[cfg(test)]") || mTest.prev.trim() === "#[cfg(test)]",
          `test_default must preserve #[cfg(test)] (prev=${JSON.stringify(mTest.prev)}, line=${JSON.stringify(mTest.line)})`,
        );

        // Trait impl (`impl fmt::Display for MetablockSize`) and unrelated struct impl MUST NOT appear.
        assert.doesNotMatch(
          block,
          /\bfmt\s*\(/,
          `Display::fmt trait impl must NOT be included in MetablockSize shape:\n${block}`,
        );
        assert.strictEqual(
          block.includes("unrelated_slot_count"),
          false,
          `unrelated OtherGridType impl must NOT leak into MetablockSize shape:\n${block}`,
        );
      });

      await t.test("Rust shape RingBuf merges generic cross-module inherent impl<T> RingBuf<T> from src/grid.rs", async () => {
        const res = await runC80(["shape", "RingBuf", "--lang", "rs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust shape RingBuf --json", "shape");
        const block = env.result.block;
        assert.match(block, /\bpub\s+(?:fn\s+)?capacity_hint\b/, `RingBuf missing generic cross-module method:\n${block}`);
        assert.match(block, /\/\/\s*in\s+[^\n]*grid\.rs/, `RingBuf missing '// in ...grid.rs' comment:\n${block}`);
      });
    });
  },
);

// ===========================================================================
// SURFACE 5: Multi-Line Verbatim Window Auto-Extension & `c80 body --budget`
// ===========================================================================

test(
  "Surface 5A [Live rust-analyzer E2E]: Rust multi-line verbatim window auto-extension on callers --usages and refs (+8 cap, maxChars drop, single-line negative control)",
  { skip: !HAS_RUST && "rust-analyzer/cargo not available on PATH" },
  async (t) => {
    await withIsolatedWorkspace("rs-win", async (sb) => {
      const coalesceRs = [
        "pub struct RangeItem {",
        "    pub start: u64,",
        "    pub end: u64,",
        "}",
        "",
        "pub fn coalesce_ranges<F>(",
        "    ranges: Vec<RangeItem>,",
        "    key: F,",
        "    limit: usize,",
        "    max_parallel: usize,",
        ") -> usize",
        "where",
        "    F: Fn(&RangeItem) -> u64,",
        "{",
        "    ranges.iter().map(key).count() + limit + max_parallel",
        "}",
        "",
      ].join("\n");

      const multiCallRs = [
        "use crate::coalesce::{coalesce_ranges, RangeItem};",
        "",
        "pub fn run_multiline_call(ranges: Vec<RangeItem>) -> usize {",
        "    let limit = 16;",
        "    let max_parallel = 4;",
        "    // before multiline call",
        "    let total = coalesce_ranges(",
        "        ranges,",
        "        |range| range.start,",
        "        limit,",
        "        max_parallel,",
        "    );",
        "    // after multiline call 1",
        "    // after multiline call 2",
        "    // after multiline call 3",
        "    total",
        "}",
        "",
      ].join("\n");

      // 21-line multi-line call: tests exact `+8` extra-line cap beyond `targetLine + linesAfter`.
      const longCallRs = [
        "use crate::coalesce::{coalesce_ranges, RangeItem};",
        "",
        "pub fn run_very_long_call(ranges: Vec<RangeItem>) -> usize {",
        "    // long before 1",
        "    // long before 2",
        "    let total = coalesce_ranges(",
        "        ranges,",
        "        |range| {",
        "            let a = range.start;",
        "            let b = range.end;",
        "            let c = a.saturating_add(1);",
        "            let d = b.saturating_add(2);",
        "            let e = c.saturating_add(3);",
        "            let f = d.saturating_add(4);",
        "            let g = e.saturating_add(5);",
        "            let h = f.saturating_add(6);",
        "            let i = g.saturating_add(7);",
        "            let j = h.saturating_add(8);",
        "            let k = i.saturating_add(9);",
        "            let l = j.saturating_add(10);",
        "            let m = k.saturating_add(11);",
        "            l.saturating_add(m)",
        "        },",
        "        32,",
        "        8,",
        "    );",
        "    // long after 1",
        "    // long after 2",
        "    // long after 3",
        "    total",
        "}",
        "",
      ].join("\n");

      const singleCallRs = [
        "use crate::coalesce::{coalesce_ranges, RangeItem};",
        "",
        "pub fn run_single_line_call(ranges: Vec<RangeItem>) -> usize {",
        "    // single before 1",
        "    // single before 2",
        "    // single before 3",
        "    let total = coalesce_ranges(ranges, |r| r.start, 4, 2);",
        "    // single after 1",
        "    // single after 2",
        "    // single after 3",
        "    // single after 4",
        "    total",
        "}",
        "",
      ].join("\n");

      const stateRs = [
        "pub struct EngineConfig {",
        "    pub slow_path: bool,",
        "    pub batch_limit: usize,",
        "    pub retry_budget: usize,",
        "    pub flush_interval_ms: u64,",
        "}",
        "",
      ].join("\n");

      const matchUserRs = [
        "use crate::state::EngineConfig;",
        "",
        "pub fn choose_mode(cfg: &EngineConfig) -> &'static str {",
        "    // match before 1",
        "    // match before 2",
        "    let label = match cfg.slow_path {",
        "        true => {",
        '            "slow-safe-path"',
        "        }",
        "        false => {",
        '            "fast-direct-path"',
        "        }",
        "    };",
        "    // match after 1",
        "    // match after 2",
        "    // match after 3",
        "    label",
        "}",
        "",
      ].join("\n");

      const singleRefRs = [
        "use crate::state::EngineConfig;",
        "",
        "pub fn is_slow(cfg: &EngineConfig) -> bool {",
        "    // single ref before 1",
        "    // single ref before 2",
        "    let flag = cfg.slow_path;",
        "    // single ref after 1",
        "    // single ref after 2",
        "    // single ref after 3",
        "    flag",
        "}",
        "",
      ].join("\n");

      // Struct literal far from `use` line and fn returns `usize` so no signature ref merges.
      const structUserRs = [
        "use crate::state::EngineConfig;",
        "",
        "pub fn default_limit() -> usize {",
        "    // pad 1",
        "    // pad 2",
        "    // pad 3",
        "    // pad 4",
        "    // pad 5",
        "    // pad 6",
        "    let cfg = EngineConfig {",
        "        slow_path: false,",
        "        batch_limit: 128,",
        "        retry_budget: 3,",
        "        flush_interval_ms: 250,",
        "    };",
        "    // after lit 1",
        "    // after lit 2",
        "    // after lit 3",
        "    cfg.batch_limit",
        "}",
        "",
      ].join("\n");

      // 6 well-spaced multi-line match blocks for `maxChars` whole-window dropping check.
      const manyRefsRs = [
        "use crate::state::EngineConfig;",
        "",
        ...Array.from({ length: 6 }, (_, i) =>
          [
            `pub fn probe_many_${i}(cfg: &EngineConfig) -> usize {`,
            `    // spacing ${i} a`,
            `    // spacing ${i} b`,
            "    let val = match cfg.slow_path {",
            `        true => ${i + 10},`,
            `        false => ${i + 1},`,
            "    };",
            `    // trailing ${i} a`,
            `    // trailing ${i} b`,
            "    val",
            "}",
            "",
          ].join("\n"),
        ),
      ].join("\n");

      writeFiles(sb.ws, {
        "Cargo.toml": [
          "[package]",
          'name = "verbatim_windows_probe"',
          'version = "0.1.0"',
          'edition = "2021"',
          "",
        ].join("\n"),
        "src/lib.rs": [
          "pub mod coalesce;",
          "pub mod multi_call;",
          "pub mod long_call;",
          "pub mod single_call;",
          "pub mod state;",
          "pub mod match_user;",
          "pub mod single_ref;",
          "pub mod struct_user;",
          "pub mod many_refs;",
          "",
        ].join("\n"),
        "src/coalesce.rs": coalesceRs,
        "src/multi_call.rs": multiCallRs,
        "src/long_call.rs": longCallRs,
        "src/single_call.rs": singleCallRs,
        "src/state.rs": stateRs,
        "src/match_user.rs": matchUserRs,
        "src/single_ref.rs": singleRefRs,
        "src/struct_user.rs": structUserRs,
        "src/many_refs.rs": manyRefsRs,
      });

      const multiPath = path.join(sb.ws, "src/multi_call.rs");
      const longPath = path.join(sb.ws, "src/long_call.rs");
      const singleCallPath = path.join(sb.ws, "src/single_call.rs");
      const matchPath = path.join(sb.ws, "src/match_user.rs");
      const singleRefPath = path.join(sb.ws, "src/single_ref.rs");
      const structPath = path.join(sb.ws, "src/struct_user.rs");

      const multiCallStart = lineOf(multiCallRs, /let total = coalesce_ranges\(/);
      const multiCallClose = lineOf(multiCallRs, /^\s+\);$/);
      const longCallStart = lineOf(longCallRs, /let total = coalesce_ranges\(/);
      const singleCallLine = lineOf(singleCallRs, /let total = coalesce_ranges\(ranges,/);
      const matchStart = lineOf(matchUserRs, /let label = match cfg\.slow_path \{/);
      const matchClose = lineOf(matchUserRs, /^\s+\};$/);
      const singleRefLine = lineOf(singleRefRs, /let flag = cfg\.slow_path;/);
      const structLitStart = lineOf(structUserRs, /let cfg = EngineConfig \{/);
      const structLitClose = lineOf(structUserRs, /^\s+\};$/);

      await t.test("callers --usages --context 2 auto-extends 6-line Rust call to closing ), caps 21-line call at +8, and keeps single-line call exact", async () => {
        const res = await runC80(
          ["callers", "src/coalesce.rs::coalesce_ranges", "--usages", "--context", "2", "--wait-ready", "60000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const env = assertOk(res, "rust callers --usages --context 2 --json", "callers");
        const usages = env.result.usages;
        assert.ok(Array.isArray(usages) && usages.length >= 3, `expected >= 3 usage windows, got ${JSON.stringify(usages)}`);

        const findWin = (filePath, targetLine) => {
          const w = usages.find(
            (u) => canon(u.file) === canon(filePath) && u.startLine <= targetLine && u.endLine >= targetLine,
          );
          assert.ok(w, `missing usage window for ${path.basename(filePath)}:${targetLine} in ${JSON.stringify(usages)}`);
          return w;
        };

        // 1. 6-line call auto-extends past `multiCallStart + 2` to exact `multiCallClose`.
        const multiWin = findWin(multiPath, multiCallStart);
        assert.strictEqual(multiWin.startLine, multiCallStart - 2);
        assert.strictEqual(
          multiWin.endLine,
          multiCallClose,
          `6-line Rust call must auto-extend endLine to closing ')' at line ${multiCallClose} (not clipped at ${multiCallStart + 2}), got ${multiWin.endLine}`,
        );
        assertVerbatimWindow(multiWin, normalizedDiskLines(multiPath), "rust 6-line call");

        // 2. 21-line call caps at exact `longCallStart + linesAfter(2) + 8`.
        const longWin = findWin(longPath, longCallStart);
        assert.strictEqual(longWin.startLine, longCallStart - 2);
        assert.strictEqual(
          longWin.endLine,
          longCallStart + 2 + 8,
          `21-line Rust call must cap auto-extension at targetLine + linesAfter(2) + 8 = ${longCallStart + 10}, got ${longWin.endLine}`,
        );
        assertVerbatimWindow(longWin, normalizedDiskLines(longPath), "rust 21-line capped call");

        // 3. Negative control: single-line call stays exact `[line - 2, line + 2]`.
        const singleWin = findWin(singleCallPath, singleCallLine);
        assert.strictEqual(singleWin.startLine, singleCallLine - 2);
        assert.strictEqual(
          singleWin.endLine,
          singleCallLine + 2,
          `single-line Rust call must NOT spuriously extend past ${singleCallLine + 2}, got ${singleWin.endLine}`,
        );
        assertVerbatimWindow(singleWin, normalizedDiskLines(singleCallPath), "rust single-line call");
      });

      await t.test("refs --context 1 auto-extends multi-line Rust match block verbatim and keeps single-line field read exact", async () => {
        const res = await runC80(["refs", "src/state.rs::EngineConfig::slow_path", "--context", "1", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust refs slow_path --context 1 --json", "refs");
        const windows = env.result.windows;
        assert.ok(Array.isArray(windows) && windows.length >= 2);

        const matchWin = windows.find(
          (w) => canon(w.file) === canon(matchPath) && w.startLine <= matchStart && w.endLine >= matchStart,
        );
        assert.ok(matchWin, `missing match window in ${JSON.stringify(windows)}`);
        assert.strictEqual(matchWin.startLine, matchStart - 1);
        assert.strictEqual(
          matchWin.endLine,
          matchClose,
          `multi-line match block must auto-extend to closing '};' at line ${matchClose} (not ${matchStart + 1}), got ${matchWin.endLine}`,
        );
        assertVerbatimWindow(matchWin, normalizedDiskLines(matchPath), "rust match block");

        const singleWin = windows.find(
          (w) => canon(w.file) === canon(singleRefPath) && w.startLine <= singleRefLine && w.endLine >= singleRefLine,
        );
        assert.ok(singleWin, `missing single ref window in ${JSON.stringify(windows)}`);
        assert.strictEqual(singleWin.startLine, singleRefLine - 1);
        assert.strictEqual(
          singleWin.endLine,
          singleRefLine + 1,
          `single-line field read must NOT spuriously extend past ${singleRefLine + 1}, got ${singleWin.endLine}`,
        );
        assertVerbatimWindow(singleWin, normalizedDiskLines(singleRefPath), "rust single field read");
      });

      await t.test("refs --context 1 auto-extends multi-line Rust struct literal verbatim", async () => {
        const res = await runC80(["refs", "src/state.rs::EngineConfig", "--context", "1", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const env = assertOk(res, "rust refs EngineConfig --context 1 --json", "refs");
        const litWin = env.result.windows.find(
          (w) => canon(w.file) === canon(structPath) && w.startLine <= structLitStart && w.endLine >= structLitStart,
        );
        assert.ok(litWin, `missing struct literal window in ${JSON.stringify(env.result.windows)}`);
        assert.strictEqual(litWin.startLine, structLitStart - 1);
        assert.strictEqual(
          litWin.endLine,
          structLitClose,
          `multi-line struct literal must auto-extend to closing '};' at line ${structLitClose}, got ${litWin.endLine}`,
        );
        assertVerbatimWindow(litWin, normalizedDiskLines(structPath), "rust struct literal");
      });

      await t.test("refs --context 1 --budget 120 obeys maxChars whole-window dropping with verbatim windows", async () => {
        const fullRes = await runC80(
          ["refs", "src/state.rs::EngineConfig::slow_path", "--context", "1", "--budget", "0", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const fullEnv = assertOk(fullRes, "rust refs slow_path --budget 0", "refs");

        const tightRes = await runC80(
          ["refs", "src/state.rs::EngineConfig::slow_path", "--context", "1", "--budget", "120", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        const tightEnv = assertOk(tightRes, "rust refs slow_path --budget 120", "refs");
        assert.strictEqual(tightEnv.result.truncated, true, "tight budget must set truncated: true");
        assert.ok(
          tightEnv.result.windows.length < fullEnv.result.windows.length,
          `tight budget must drop trailing windows whole (tight=${tightEnv.result.windows.length}, full=${fullEnv.result.windows.length})`,
        );
        for (let i = 0; i < tightEnv.result.windows.length; i += 1) {
          const w = tightEnv.result.windows[i];
          assertVerbatimWindow(w, normalizedDiskLines(w.file), `budget-dropped window[${i}]`);
        }
      });
    });
  },
);

test("Surface 5B [Live TS E2E]: TypeScript multi-line verbatim window auto-extension, +8 cap, EOF clamp, and single-line negative control", async (t) => {
  await withIsolatedWorkspace("ts-win", async (sb) => {
    linkTypeScript(sb.ws);

    const tsWindows = [
      "export interface SharedConfig {",
      "  slowPath: boolean;",
      "  batchLimit: number;",
      "  retryBudget: number;",
      "  flushMs: number;",
      "}",
      "",
      "export function scheduleBatch(",
      "  items: number[],",
      "  concurrency: number,",
      "  retries: number,",
      "  label: string,",
      "): number {",
      "  return items.length + concurrency + retries + label.length;",
      "}",
      "",
    ].join("\n");

    const tsCallerMulti = [
      'import { scheduleBatch } from "./tsWindows";',
      "",
      "export function runMulti(): number {",
      "  // before multi",
      "  const count = scheduleBatch(",
      "    [1, 2, 3],",
      "    4,",
      "    2,",
      '    "nightly",',
      "  );",
      "  // after multi 1",
      "  // after multi 2",
      "  return count;",
      "}",
      "",
    ].join("\n");

    const tsCallerSingle = [
      'import { scheduleBatch } from "./tsWindows";',
      "",
      "export function runSingle(): number {",
      "  // before single",
      '  const count = scheduleBatch([1], 1, 0, "ok");',
      "  // after single 1",
      "  // after single 2",
      "  return count;",
      "}",
      "",
    ].join("\n");

    // 18-line multi-line call: tests `+8` cap on TS (`targetLine + linesAfter(1) + 8`).
    const tsCallerHuge = [
      'import { scheduleBatch } from "./tsWindows";',
      "",
      "export function runHuge(): number {",
      "  // before huge",
      "  const count = scheduleBatch(",
      "    [",
      "      1,",
      "      2,",
      "      3,",
      "      4,",
      "      5,",
      "      6,",
      "      7,",
      "      8,",
      "      9,",
      "      10,",
      "      11,",
      "      12,",
      "    ],",
      "    4,",
      "    2,",
      '    "huge",',
      "  );",
      "  // after huge 1",
      "  // after huge 2",
      "  return count;",
      "}",
      "",
    ].join("\n");

    // Multi-line call whose closing `)` sits right at EOF (tests `fileLineCount` clamping cleanly).
    const tsCallerEof = [
      'import { scheduleBatch } from "./tsWindows";',
      "export const eofTotal = scheduleBatch(",
      "  [10, 20],",
      "  2,",
      "  1,",
      '  "eof",',
      ");",
    ].join("\n");

    const tsObjectLit = [
      'import type { SharedConfig } from "./tsWindows";',
      "",
      "export function buildCfg(): number {",
      "  // pad 1",
      "  // pad 2",
      "  // pad 3",
      "  // pad 4",
      "  // pad 5",
      "  const cfg: SharedConfig = {",
      "    slowPath: true,",
      "    batchLimit: 64,",
      "    retryBudget: 3,",
      "    flushMs: 250,",
      "  };",
      "  // after obj 1",
      "  // after obj 2",
      "  return cfg.batchLimit;",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "src/tsWindows.ts": tsWindows,
      "src/tsCallerMulti.ts": tsCallerMulti,
      "src/tsCallerSingle.ts": tsCallerSingle,
      "src/tsCallerHuge.ts": tsCallerHuge,
      "src/tsCallerEof.ts": tsCallerEof,
      "src/tsObjectLit.ts": tsObjectLit,
    });

    const multiPath = path.join(sb.ws, "src/tsCallerMulti.ts");
    const singlePath = path.join(sb.ws, "src/tsCallerSingle.ts");
    const hugePath = path.join(sb.ws, "src/tsCallerHuge.ts");
    const eofPath = path.join(sb.ws, "src/tsCallerEof.ts");
    const objPath = path.join(sb.ws, "src/tsObjectLit.ts");

    const multiStart = lineOf(tsCallerMulti, /const count = scheduleBatch\(/);
    const multiClose = lineOf(tsCallerMulti, /^\s+\);$/);
    const singleLine = lineOf(tsCallerSingle, /const count = scheduleBatch\(\[1\]/);
    const hugeStart = lineOf(tsCallerHuge, /const count = scheduleBatch\(/);
    const eofStart = lineOf(tsCallerEof, /export const eofTotal = scheduleBatch\(/);
    const eofLines = normalizedDiskLines(eofPath);
    const objStart = lineOf(tsObjectLit, /const cfg: SharedConfig = \{/);
    const objClose = lineOf(tsObjectLit, /^\s+\};$/);

    await t.test("TS callers --usages --context 1 auto-extends 6-line call, caps 18-line call at +8, clamps EOF call, and keeps 1-line call exact", async () => {
      const res = await runC80(["callers", "src/tsWindows.ts::scheduleBatch", "--usages", "--context", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(res, "ts callers --usages --context 1 --json", "callers");
      const usages = env.result.usages;
      const findWin = (filePath, targetLine) => {
        const w = usages.find(
          (u) => canon(u.file) === canon(filePath) && u.startLine <= targetLine && u.endLine >= targetLine,
        );
        assert.ok(w, `missing usage window for ${path.basename(filePath)}:${targetLine}`);
        return w;
      };

      const multiWin = findWin(multiPath, multiStart);
      assert.strictEqual(multiWin.startLine, multiStart - 1);
      assert.strictEqual(multiWin.endLine, multiClose, `TS 6-line call must extend to ${multiClose}, got ${multiWin.endLine}`);
      assertVerbatimWindow(multiWin, normalizedDiskLines(multiPath), "ts 6-line call");

      const hugeWin = findWin(hugePath, hugeStart);
      assert.strictEqual(hugeWin.startLine, hugeStart - 1);
      assert.strictEqual(
        hugeWin.endLine,
        hugeStart + 1 + 8,
        `TS 18-line call must cap at targetLine + linesAfter(1) + 8 = ${hugeStart + 9}, got ${hugeWin.endLine}`,
      );
      assertVerbatimWindow(hugeWin, normalizedDiskLines(hugePath), "ts 18-line capped call");

      const eofWin = findWin(eofPath, eofStart);
      assert.strictEqual(eofWin.endLine, eofLines.length, `TS EOF call must clamp to EOF line ${eofLines.length}`);
      assertVerbatimWindow(eofWin, eofLines, "ts EOF call");

      const singleWin = findWin(singlePath, singleLine);
      assert.strictEqual(singleWin.startLine, singleLine - 1);
      assert.strictEqual(singleWin.endLine, singleLine + 1, "TS single-line call must NOT spuriously extend");
      assertVerbatimWindow(singleWin, normalizedDiskLines(singlePath), "ts single-line call");
    });

    await t.test("TS refs --context 1 auto-extends multi-line object literal verbatim", async () => {
      const res = await runC80(["refs", "src/tsWindows.ts::SharedConfig", "--context", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const env = assertOk(res, "ts refs SharedConfig --context 1 --json", "refs");
      const objWin = env.result.windows.find(
        (w) => canon(w.file) === canon(objPath) && w.startLine <= objStart && w.endLine >= objStart,
      );
      assert.ok(objWin, `missing TS object literal window in ${JSON.stringify(env.result.windows)}`);
      assert.strictEqual(objWin.startLine, objStart - 1);
      assert.strictEqual(
        objWin.endLine,
        objClose,
        `TS object literal must auto-extend to closing '};' at line ${objClose}, got ${objWin.endLine}`,
      );
      assertVerbatimWindow(objWin, normalizedDiskLines(objPath), "ts object literal");
    });
  });
});

test("Surface 5C [Live TS + Rust E2E]: Additive c80 body --budget <tokens> on batches, single targets, and invalid budget refusals", async (t) => {
  await t.test("TypeScript c80 body --budget 0/omitted unlimited, batch --budget 200 cap, single --budget 120 cap, and invalid --budget refusals", async () => {
    await withIsolatedWorkspace("ts-bbud", async (sb) => {
      linkTypeScript(sb.ws);
      const makeBigTsFn = (name) => {
        const lines = [`export function ${name}(seed: number): number {`, "  let acc = seed;"];
        for (let i = 1; i <= 36; i += 1) {
          lines.push(`  acc = (acc * 31 + ${i * 7}) ^ (seed + ${i});`);
        }
        lines.push("  return acc;");
        lines.push("}");
        return lines.join("\n");
      };

      writeFiles(sb.ws, {
        "tsconfig.json": JSON.stringify(
          {
            compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
            include: ["src/**/*.ts"],
          },
          null,
          2,
        ),
        "src/bigBodies.ts": [makeBigTsFn("bigA"), "", makeBigTsFn("bigB"), "", makeBigTsFn("bigC"), ""].join("\n"),
      });

      const targets = ["src/bigBodies.ts::bigA", "src/bigBodies.ts::bigB", "src/bigBodies.ts::bigC"];

      // 1. Default (omitted) vs explicit `--budget 0` are identical and unlimited.
      const defaultJsonRes = await runC80(["body", ...targets, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const defaultEnv = assertOk(defaultJsonRes, "ts body batch omitted budget --json", "body");
      assert.strictEqual(defaultEnv.result.batch, true);
      assert.strictEqual(defaultEnv.result.results.length, 3);
      for (const item of defaultEnv.result.results) {
        assert.strictEqual(item.ok, true);
        assert.strictEqual(item.result.truncated, false);
      }

      const zeroJsonRes = await runC80(["body", ...targets, "--budget", "0", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const zeroEnv = assertOk(zeroJsonRes, "ts body batch --budget 0 --json", "body");
      assert.strictEqual(zeroEnv.result.batch, true);
      assert.strictEqual(zeroEnv.result.results.length, 3);
      for (let i = 0; i < 3; i += 1) {
        assert.strictEqual(zeroEnv.result.results[i].result.body, defaultEnv.result.results[i].result.body);
        assert.strictEqual(zeroEnv.result.results[i].result.truncated, false);
      }

      const defaultText = await runC80(["body", ...targets], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      const zeroText = await runC80(["body", ...targets, "--budget", "0"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assert.strictEqual(defaultText.status, 0);
      assert.strictEqual(zeroText.status, 0);
      assert.strictEqual(zeroText.stdout, defaultText.stdout, "--budget 0 text must match default byte-for-byte");

      const fullBodyByTarget = new Map(
        defaultEnv.result.results.map((it) => [it.target, it.result.body]),
      );
      const unbudgetedBodyChars = defaultEnv.result.results.reduce((n, it) => n + it.result.body.length, 0);
      const unbudgetedTextBytes = Buffer.byteLength(defaultText.stdout, "utf8");
      assert.ok(unbudgetedBodyChars > 4000, `fixture bug: expected > 4000 body chars, got ${unbudgetedBodyChars}`);

      // 2. Multi-symbol batch with `--budget 200` (and `--budget=200`).
      for (const budgetFlags of [["--budget", "200"], ["--budget=200"]]) {
        const capJsonRes = await runC80(["body", ...targets, ...budgetFlags, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const capEnv = assertOk(capJsonRes, `ts body batch ${budgetFlags.join(" ")} --json`, "body");
        assert.strictEqual(capEnv.result.batch, true);
        const emittedResults = capEnv.result.results;
        const emittedBodyChars = emittedResults.reduce(
          (n, it) => n + (it.ok && it.result ? it.result.body.length : 0),
          0,
        );
        assert.ok(emittedBodyChars > 0, "capped batch must still emit body content for at least the first symbol");
        assert.ok(
          emittedBodyChars <= 1400 && emittedBodyChars < unbudgetedBodyChars * 0.45,
          `--budget 200 must cap batch body chars (emitted=${emittedBodyChars}, unbudgeted=${unbudgetedBodyChars})`,
        );

        // No symbol may be silently truncated without `truncated: true`.
        for (const it of emittedResults) {
          if (it.ok && it.result) {
            const fullBody = fullBodyByTarget.get(it.target);
            if (fullBody && it.result.body.length < fullBody.length) {
              assert.strictEqual(
                it.result.truncated,
                true,
                `${it.target} body was shortened (${it.result.body.length} < ${fullBody.length}) without truncated: true`,
              );
            }
          }
        }
        const droppedTrailing = emittedResults.length < 3;
        const markedTruncated =
          capEnv.result.truncated === true ||
          emittedResults.some((it) => it.ok && it.result && it.result.truncated === true);
        assert.ok(
          droppedTrailing || markedTruncated,
          `--budget 200 must drop trailing symbols whole or mark truncated: true (len=${emittedResults.length})`,
        );
      }

      const capTextRes = await runC80(["body", ...targets, "--budget", "200"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(capTextRes.status, 0);
      const capTextBytes = Buffer.byteLength(capTextRes.stdout, "utf8");
      assert.ok(
        capTextBytes <= 2200 && capTextBytes < unbudgetedTextBytes * 0.5,
        `--budget 200 text (${capTextBytes}B) must stay well under unbudgeted (${unbudgetedTextBytes}B)`,
      );

      // 3. Single target with tight `--budget 120` truncates cleanly with `truncated: true`.
      const fullSingleBody = fullBodyByTarget.get(targets[0]);
      const singleCapRes = await runC80(["body", targets[0], "--budget", "120", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      const singleCapEnv = assertOk(singleCapRes, "ts single body --budget 120 --json", "body");
      assert.strictEqual(singleCapEnv.result.batch, undefined);
      assert.strictEqual(singleCapEnv.result.symbol, "bigA");
      assert.strictEqual(singleCapEnv.result.truncated, true);
      assert.ok(
        singleCapEnv.result.body.length > 0 &&
          singleCapEnv.result.body.length < fullSingleBody.length &&
          singleCapEnv.result.body.length <= 800,
        `single --budget 120 body length (${singleCapEnv.result.body.length}) invalid vs full (${fullSingleBody.length})`,
      );
    });
  });

  await t.test("c80 body rejects invalid --budget values (-1, abc, 2.5, missing, empty) with exit 2 and error.code=usage", async () => {
    await withIsolatedWorkspace("ts-bbad", async (sb) => {
      linkTypeScript(sb.ws);
      writeFiles(sb.ws, {
        "tsconfig.json": JSON.stringify(
          {
            compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
            include: ["src/**/*.ts"],
          },
          null,
          2,
        ),
        "src/sample.ts": "export function demo(): number { return 1; }\n",
      });

      const invalidBudgetRows = [
        { label: "negative -1", flags: ["--budget", "-1"] },
        { label: "non-numeric abc", flags: ["--budget", "abc"] },
        { label: "float 2.5", flags: ["--budget", "2.5"] },
        { label: "missing value", flags: ["--budget"] },
        { label: "empty equals", flags: ["--budget="] },
      ];
      for (const row of invalidBudgetRows) {
        const badRes = await runC80(["body", "src/sample.ts::demo", ...row.flags, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assertRefusal(badRes, `body invalid --budget (${row.label})`, "usage", "body");
        assert.doesNotMatch(
          badRes.json.error.message,
          /unknown (option|flag)/i,
          `body --budget must be a recognized flag that rejects ${row.label}, not 'unknown option' (${badRes.json.error.message})`,
        );
      }
    });
  });

  await t.test(
    "Rust c80 body --budget 0/omitted unlimited, batch --budget 200 cap, and single --budget 120 cap",
    { skip: !HAS_RUST && "rust-analyzer/cargo not available on PATH" },
    async () => {
      await withIsolatedWorkspace("rs-bbud", async (sb) => {
        const makeBigRsFn = (name) => {
          const lines = [`pub fn ${name}(seed: u64) -> u64 {`, "    let mut acc = seed;"];
          for (let i = 1; i <= 36; i += 1) {
            lines.push(`    acc = acc.wrapping_mul(31).wrapping_add(${i * 7}) ^ (seed + ${i});`);
          }
          lines.push("    acc");
          lines.push("}");
          return lines.join("\n");
        };

        writeFiles(sb.ws, {
          "Cargo.toml": [
            "[package]",
            'name = "body_budget_rs"',
            'version = "0.1.0"',
            'edition = "2021"',
            "",
          ].join("\n"),
          "src/lib.rs": "pub mod big_bodies;\n",
          "src/big_bodies.rs": [
            makeBigRsFn("big_alpha"),
            "",
            makeBigRsFn("big_beta"),
            "",
            makeBigRsFn("big_gamma"),
            "",
          ].join("\n"),
        });

        const targets = [
          "src/big_bodies.rs::big_alpha",
          "src/big_bodies.rs::big_beta",
          "src/big_bodies.rs::big_gamma",
        ];

        const fullRes = await runC80(["body", ...targets, "--wait-ready", "60000", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const fullEnv = assertOk(fullRes, "rust body batch omitted budget --json", "body");
        const unbudgetedChars = fullEnv.result.results.reduce((n, it) => n + it.result.body.length, 0);
        const fullByTarget = new Map(fullEnv.result.results.map((it) => [it.target, it.result.body]));

        const capRes = await runC80(["body", ...targets, "--budget", "200", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const capEnv = assertOk(capRes, "rust body batch --budget 200 --json", "body");
        assert.strictEqual(capEnv.result.batch, true);
        const emittedChars = capEnv.result.results.reduce(
          (n, it) => n + (it.ok && it.result ? it.result.body.length : 0),
          0,
        );
        assert.ok(
          emittedChars > 0 && emittedChars <= 1400 && emittedChars < unbudgetedChars * 0.45,
          `Rust batch --budget 200 must cap body chars (emitted=${emittedChars}, unbudgeted=${unbudgetedChars})`,
        );
        for (const it of capEnv.result.results) {
          if (it.ok && it.result) {
            const fullBody = fullByTarget.get(it.target);
            if (fullBody && it.result.body.length < fullBody.length) {
              assert.strictEqual(it.result.truncated, true, `${it.target} shortened without truncated: true`);
            }
          }
        }
        assert.ok(
          capEnv.result.results.length < 3 ||
            capEnv.result.truncated === true ||
            capEnv.result.results.some((it) => it.ok && it.result && it.result.truncated === true),
        );

        const singleRes = await runC80(["body", targets[0], "--budget", "120", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        const singleEnv = assertOk(singleRes, "rust single body --budget 120 --json", "body");
        assert.strictEqual(singleEnv.result.truncated, true);
        assert.ok(
          singleEnv.result.body.length > 0 &&
            singleEnv.result.body.length < fullByTarget.get(targets[0]).length &&
            singleEnv.result.body.length <= 800,
        );
      });
    },
  );
});
