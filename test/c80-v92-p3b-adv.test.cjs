"use strict";

// Adversarial failing proof tests for session-v92 Phase 3 Loop 2 (`c80` v0.7.0).
// Every test below proves a real remaining defect empirically against the Phase 3
// Loop 2 implementation (`dist/c80.cjs` and `src/cli/*`).
//
// Findings covered:
//   P3b-F1 [HIGH]   Section 5 (P3-F1 / rustReexports.ts:1015-1030):
//                   `defIsSingleLineFileModule` only guards `defRawLines.length === 1`.
//                   When a Rust file module (`sub_3l_only.rs`) or directory module
//                   (`dir_3l_only/mod.rs`) consists of a multi-line same-name
//                   `pub use crate::inner::{\n    sub_3l_only,\n};` without a trailing
//                   newline, `rust-analyzer`'s full-file `targetRange` matches the
//                   statement span, falsely setting `defIsReexportOfEntryAtLine = true`
//                   and disabling both `defIsFileModuleOrigin` and the hijack guard.
//                   Querying the NON-EXISTENT path `barrel.rs::sub_3l_only::real_fn`
//                   (or `barrel.rs::dir_3l_only::real_fn`) across `body`, `refs`, and
//                   `callers` exits `0` and silently hijacks `inner.rs` instead of
//                   refusing `not-found` (exit `2`).
//   P3b-F2 [HIGH]   Section 3A (P3-F2 / bodyCore.ts:839, 860):
//                   `computeSymbolBodySpan` calls `findStrictLeadingTriviaStart`
//                   without `allowAttributeCloseOnHead = true`. On plain Rust,
//                   `cfg_net!` wrapper-macro Rust, and C# declarations whose
//                   multi-line attribute closes on the declaration line
//                   (`#[cfg(all(\n...\n))] #[inline] pub fn ...` or
//                   `[Description(\n"foo"\n)] public void M1()`), `c80 outline`
//                   preserves the full span and doc comment while `c80 body` chops
//                   off BOTH the doc comment and the opening attribute, returning
//                   syntactically broken code starting with unmatched `))]` / `)]`.
//   P3b-F3 [MEDIUM] Section 3A (P3-F2 / bodyCore.ts:603-612):
//                   `auditPureLeadingTrivia`'s `allowAttributeCloseOnHead` guard
//                   requires `attrKind === "bracket" && blockCommentDepth === 0 &&
//                   rawHashes < 0 && !csVerbatimString && csRawQuotes === 0 &&
//                   literal === undefined`, rendering its own `head0` continuation
//                   handlers (lines 617-687) dead code for trivia carried over from
//                   `head0 - 1` and excluding TS `attrKind === "decorator"`. Both
//                   `c80 outline` (drops attached doc -> `undefined`) and `c80 body`
//                   (chops mid-string / mid-comment / mid-decorator) break on Rust
//                   `#[doc = "hello\nworld"] pub fn`, `#[doc = r#"hello\nworld"#]`,
//                   `#[cfg(all(unix /*\ncomment */))] pub fn`, C# verbatim/raw
//                   attribute strings, and TS `@Dec(\n 1\n) m()`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p3b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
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
const HAS_TS = fs.existsSync(path.join(REPO_ROOT, "node_modules", "typescript"));

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v92-p3b-adv",
  [
    'export { extractAttachedDocSummary } from "../src/cli/outlineCore";',
    'export { computeSymbolBodySpan } from "../src/cli/bodyCore";',
  ].join("\n"),
);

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
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\n${stdout}\n${stderr}`));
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

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 10000 });
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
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
  if (fs.existsSync(sb.ws) && fs.existsSync(sb.runtimeDir)) {
    try {
      const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        env: buildCliEnv(sb.runtimeDir),
        encoding: "utf8",
        timeout: 15000,
      });
      if (res.status === 0) {
        const parsed = JSON.parse((res.stdout || "").trim());
        if (parsed?.result && Number.isInteger(parsed.result.pid)) {
          sb.daemonPids.add(parsed.result.pid);
          trackedPids.add(parsed.result.pid);
        }
      }
    } catch {
      // ignore
    }
  }
  const psEntries = listPsEntries();
  for (const e of psEntries) {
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
      if (e.ppid === parent && !seen.has(e.pid)) {
        seen.add(e.pid);
        sb.childPids.add(e.pid);
        trackedPids.add(e.pid);
        queue.push(e.pid);
      }
    }
  }
}

async function waitPidsExit(pids, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = [...pids].filter((pid) => isPidAlive(pid));
    if (alive.length === 0) return [];
    await sleep(60);
  }
  return [...pids].filter((pid) => isPidAlive(pid));
}

function makeSandbox(prefix, files) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v92p3badv-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  initGitRepo(ws);
  if (files) writeFiles(ws, files);
  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    daemonPids: new Set(),
    childPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      return runC80(args, {
        cwd: callOpts.cwd || sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: callOpts.envExtra || {},
        timeoutMs: callOpts.timeoutMs || 120000,
      });
    },
  };
  activeSandboxes.add(sb);
  return sb;
}

async function stopAndCleanSandbox(sb) {
  if (!sb || sb.cleaned) return;
  sb.cleaned = true;
  let cleanupErr = null;
  try {
    snapshotSandboxDaemons(sb);
    if (fs.existsSync(sb.ws)) {
      try {
        await runC80(["stop", "--root", sb.ws, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 20000,
        });
      } catch {
        // ignore
      }
    }
    const allTracked = new Set([...sb.daemonPids, ...sb.childPids]);
    let survivors = await waitPidsExit(allTracked, 5000);
    for (const e of listPsEntries()) {
      if (e.command.includes(sb.runtimeDir) && isPidAlive(e.pid)) {
        survivors.push(e.pid);
      }
    }
    survivors = [...new Set(survivors)].filter((pid) => pid !== process.pid && isPidAlive(pid));
    if (survivors.length > 0) {
      for (const pid of survivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      cleanupErr = new Error(`orphan processes survived c80 stop: ${survivors.join(", ")}`);
    }
  } finally {
    activeSandboxes.delete(sb);
    try {
      fs.rmSync(sb.baseDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  if (cleanupErr) throw cleanupErr;
}

test.after(async () => {
  cleanupBundle();
  for (const sb of [...activeSandboxes]) {
    try {
      await stopAndCleanSandbox(sb);
    } catch {
      // ignore
    }
  }
  for (const pid of [...trackedPids]) {
    if (pid !== process.pid && isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Unit proofs (P3b-F2, P3b-F3)
// ---------------------------------------------------------------------------

test("P3b-F2 [HIGH] (unit, Section 3A / bodyCore.ts): computeSymbolBodySpan must preserve leading doc and multi-line attribute closing on declaration line (Rust & C#) without stealing sibling docs", () => {
  const rsLines = [
    "/// Doc for f1 ONLY.",
    '#[cfg(feature = "a]b")] pub fn f1() -> i32 { 1 }',
    "pub fn f2_no_doc() -> i32 { 2 }",
    "/// Doc for f3 ONLY.",
    "#[cfg(all(",
    "    unix,",
    '    not(target_os = "wasi")',
    "))] #[inline] pub fn f3() -> i32 { 3 }",
    "pub fn f4_no_doc() -> i32 { 4 }",
  ];

  const f3Span = mod.computeSymbolBodySpan(rsLines, {
    symbol: "f3",
    defLine: 8,
    rangeStartLine: 4,
    rangeEndLine: 8,
    isCallable: true,
    languageId: "rust",
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(
    f3Span.startLine,
    4,
    `Rust computeSymbolBodySpan chopped doc+attribute closing on decl line: got L${f3Span.startLine}-L${f3Span.endLine} (${JSON.stringify(f3Span.body)})`,
  );
  assert.match(f3Span.body, /^\/\/\/ Doc for f3 ONLY\./);

  const f2Span = mod.computeSymbolBodySpan(rsLines, {
    symbol: "f2_no_doc",
    defLine: 3,
    rangeStartLine: 3,
    rangeEndLine: 3,
    isCallable: true,
    languageId: "rust",
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(f2Span.startLine, 3, "undocumented sibling must never steal preceding doc");

  const f4Span = mod.computeSymbolBodySpan(rsLines, {
    symbol: "f4_no_doc",
    defLine: 9,
    rangeStartLine: 9,
    rangeEndLine: 9,
    isCallable: true,
    languageId: "rust",
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(f4Span.startLine, 9, "undocumented sibling after multi-line attr must never steal preceding doc");

  const csLines = [
    "/// <summary>Doc for M1.</summary>",
    "[Description(",
    '    "foo"',
    ")] public void M1() {}",
    "public void M1Sibling() {}",
  ];
  const csSpan = mod.computeSymbolBodySpan(csLines, {
    symbol: "M1",
    defLine: 4,
    rangeStartLine: 2,
    rangeEndLine: 4,
    isCallable: true,
    languageId: "csharp",
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(
    csSpan.startLine,
    1,
    `C# computeSymbolBodySpan chopped XML doc+attribute closing on decl line: got L${csSpan.startLine}-L${csSpan.endLine} (${JSON.stringify(csSpan.body)})`,
  );
  assert.match(csSpan.body, /^\/\/\/ <summary>Doc for M1\.<\/summary>/);
});

test("P3b-F3 [MEDIUM] (unit, Section 3A / bodyCore.ts): auditPureLeadingTrivia must allow carried-over multi-line strings, raw strings, block comments, and TS decorators closing on head0", () => {
  const rsLines = [
    "/// Doc for mstr.",
    '#[doc = "hello',
    'world"] pub fn mstr() -> i32 { 1 }',
    "/// Doc for rawstr.",
    '#[doc = r#"hello',
    'world"#] pub fn rawstr() -> i32 { 2 }',
    "/// Doc for bcmt.",
    "#[cfg(all(unix /*",
    "comment */))] pub fn bcmt() -> i32 { 3 }",
  ];
  assert.strictEqual(
    mod.extractAttachedDocSummary(rsLines, 2, 2, "rust"),
    "Doc for mstr.",
    "Rust multi-line string inside attribute closing on head0 must preserve doc",
  );
  assert.strictEqual(
    mod.extractAttachedDocSummary(rsLines, 5, 5, "rust"),
    "Doc for rawstr.",
    "Rust raw string inside attribute closing on head0 must preserve doc",
  );
  assert.strictEqual(
    mod.extractAttachedDocSummary(rsLines, 8, 8, "rust"),
    "Doc for bcmt.",
    "Rust block comment inside attribute closing on head0 must preserve doc",
  );

  const csLines = [
    "/// <summary>Doc for M2.</summary>",
    '[Description(@"hello',
    'world")] public void M2() {}',
    "/// <summary>Doc for M3.</summary>",
    '[Description("""',
    "hello",
    '""")] public void M3() {}',
  ];
  assert.strictEqual(
    mod.extractAttachedDocSummary(csLines, 2, 2, "csharp"),
    "Doc for M2.",
    "C# verbatim string inside attribute closing on head0 must preserve XML doc",
  );
  assert.strictEqual(
    mod.extractAttachedDocSummary(csLines, 6, 6, "csharp"),
    "Doc for M3.",
    "C# raw string inside attribute closing on head0 must preserve XML doc",
  );

  const tsLines = [
    "/** Doc for tsM. */",
    "@Dec(",
    "  1",
    ") tsM() {}",
    "tsSibling() {}",
  ];
  assert.strictEqual(
    mod.extractAttachedDocSummary(tsLines, 3, 3, "typescript"),
    "Doc for tsM.",
    "TS multi-line decorator closing on head0 must preserve JSDoc",
  );
  assert.strictEqual(
    mod.extractAttachedDocSummary(tsLines, 4, 4, "typescript"),
    undefined,
    "TS undocumented sibling after decorator closing on decl line must not steal doc",
  );
});

// ---------------------------------------------------------------------------
// Live rust-analyzer proofs (P3b-F1, P3b-F2, P3b-F3)
// ---------------------------------------------------------------------------

test("Live Rust Phase 3 Loop 2 adversarial proofs (P3b-F1, P3b-F2, P3b-F3)", { skip: !HAS_RUST }, async (t) => {
  const sb = makeSandbox("rs", {
    "Cargo.toml": [
      "[package]",
      'name = "p3badv"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
    ].join("\n"),
    "src/lib.rs": [
      "#[macro_export]",
      "macro_rules! cfg_net { ($($item:item)*) => { $($item)* }; }",
      "pub mod inner;",
      "pub mod sub_3l_only;",
      "pub mod dir_3l_only;",
      "pub mod barrel;",
      "pub mod callers;",
      "pub mod attr_edge;",
      "",
    ].join("\n"),
    "src/inner.rs": [
      "pub mod sub_3l_only {",
      "    pub fn real_fn() -> u64 {",
      "        903",
      "    }",
      "}",
      "pub mod dir_3l_only {",
      "    pub fn real_fn() -> u64 {",
      "        904",
      "    }",
      "}",
      "",
    ].join("\n"),
    // Multi-line pub use spanning the entire file module with no trailing newline.
    "src/sub_3l_only.rs": "pub use crate::inner::{\n    sub_3l_only,\n};",
    "src/dir_3l_only/mod.rs": "pub use crate::inner::{\n    dir_3l_only,\n};",
    "src/barrel.rs": [
      "pub use crate::sub_3l_only;",
      "pub use crate::dir_3l_only;",
      "",
    ].join("\n"),
    "src/callers.rs": [
      "pub fn call_all() -> u64 {",
      "    crate::barrel::sub_3l_only::sub_3l_only::real_fn()",
      "    + crate::barrel::dir_3l_only::dir_3l_only::real_fn()",
      "}",
      "",
    ].join("\n"),
    "src/attr_edge.rs": [
      "/// Doc for multi_attr.",
      "#[cfg(all(",
      "    unix,",
      '    not(target_os = "wasi")',
      "))] #[inline] pub fn multi_attr() -> i32 { 1 }",
      "pub fn after_multi_attr() -> i32 { 2 }",
      "/// Doc for multiline_str.",
      '#[doc = "hello',
      'world"] pub fn multiline_str() -> i32 { 3 }',
      "/// Doc for cmt_cross_head.",
      "#[cfg(all(unix /*",
      "comment */))] pub fn cmt_cross_head() -> i32 { 4 }",
      "cfg_net! {",
      "    /// Doc for w_multi.",
      "    #[cfg(all(",
      "        unix,",
      '        not(target_os = "wasi")',
      "    ))] #[inline] pub fn w_multi() -> i32 { 5 }",
      "    pub fn w_after_multi() -> i32 { 6 }",
      "}",
      "",
    ].join("\n"),
  });

  try {
    await t.test("P3b-F1 [HIGH] (Section 5 / P3-F1): multi-line pub use spanning a file or directory module without trailing newline must refuse nonexistent barrel::mod::real_fn instead of hijacking inner.rs", async () => {
      const innerFile = canon(path.join(sb.ws, "src/inner.rs"));

      // Non-existent paths in Rust (`barrel::sub_3l_only::real_fn` and
      // `barrel::dir_3l_only::real_fn`) MUST return not-found (exit 2), NEVER
      // silently hijack `src/inner.rs`.
      for (const target of [
        "src/barrel.rs::sub_3l_only::real_fn",
        "src/barrel.rs::dir_3l_only::real_fn",
      ]) {
        for (const verb of ["body", "refs", "callers"]) {
          const res = await sb.c80([verb, target, "--json"]);
          assert.strictEqual(
            res.status,
            2,
            `c80 ${verb} ${target} must refuse nonexistent path (not-found), instead hijacked ${res.json?.result?.file}: ${res.stdout}`,
          );
          assert.strictEqual(res.json?.error?.code, "not-found", res.stdout);
        }
      }

      // Valid paths (`barrel::sub_3l_only::sub_3l_only::real_fn`) must still resolve cleanly.
      const validBody = await sb.c80(["body", "src/barrel.rs::sub_3l_only::sub_3l_only::real_fn", "--json"]);
      assert.strictEqual(validBody.status, 0, validBody.stdout);
      assert.strictEqual(validBody.json?.result?.file, innerFile);
    });

    await t.test("P3b-F2 [HIGH] (Section 3A / P3-F2): live Rust c80 body must preserve doc + multi-line attribute closing on declaration line (plain & cfg_net!)", async () => {
      const plainBody = await sb.c80(["body", "src/attr_edge.rs::multi_attr", "--json"]);
      assert.strictEqual(plainBody.status, 0, plainBody.stdout);
      assert.strictEqual(
        plainBody.json?.result?.startLine,
        1,
        `c80 body attr_edge.rs::multi_attr chopped doc+attribute: got L${plainBody.json?.result?.startLine}-L${plainBody.json?.result?.endLine} (${JSON.stringify(plainBody.json?.result?.body)})`,
      );
      assert.match(plainBody.json?.result?.body || "", /^\/\/\/ Doc for multi_attr\./);

      const wrapBody = await sb.c80(["body", "src/attr_edge.rs::w_multi", "--json"]);
      assert.strictEqual(wrapBody.status, 0, wrapBody.stdout);
      assert.strictEqual(
        wrapBody.json?.result?.startLine,
        14,
        `c80 body attr_edge.rs::w_multi chopped doc+attribute: got L${wrapBody.json?.result?.startLine}-L${wrapBody.json?.result?.endLine} (${JSON.stringify(wrapBody.json?.result?.body)})`,
      );
      assert.match(wrapBody.json?.result?.body || "", /^\s*\/\/\/ Doc for w_multi\./);
    });

    await t.test("P3b-F3 [MEDIUM] (Section 3A / P3-F2): live Rust outline and body must preserve docs + attributes when multi-line string or block comment inside attribute closes on declaration line", async () => {
      const outlineRes = await sb.c80(["outline", "src/attr_edge.rs", "--json"]);
      assert.strictEqual(outlineRes.status, 0, outlineRes.stdout);
      const syms = outlineRes.json?.result?.symbols || [];
      const mstr = syms.find((s) => s.name === "multiline_str");
      const cmt = syms.find((s) => s.name === "cmt_cross_head");
      assert.ok(mstr && cmt, `expected multiline_str and cmt_cross_head in outline: ${outlineRes.stdout}`);
      assert.strictEqual(
        mstr.doc,
        "Doc for multiline_str.",
        `outline dropped doc on multi-line string attribute closing on decl line: ${JSON.stringify(mstr)}`,
      );
      assert.strictEqual(
        cmt.doc,
        "Doc for cmt_cross_head.",
        `outline dropped doc on block comment inside attribute closing on decl line: ${JSON.stringify(cmt)}`,
      );

      const mstrBody = await sb.c80(["body", "src/attr_edge.rs::multiline_str", "--json"]);
      assert.strictEqual(mstrBody.status, 0, mstrBody.stdout);
      assert.strictEqual(
        mstrBody.json?.result?.startLine,
        7,
        `body chopped multi-line string attribute: got L${mstrBody.json?.result?.startLine} (${JSON.stringify(mstrBody.json?.result?.body)})`,
      );

      const cmtBody = await sb.c80(["body", "src/attr_edge.rs::cmt_cross_head", "--json"]);
      assert.strictEqual(cmtBody.status, 0, cmtBody.stdout);
      assert.strictEqual(
        cmtBody.json?.result?.startLine,
        10,
        `body chopped block-comment attribute: got L${cmtBody.json?.result?.startLine} (${JSON.stringify(cmtBody.json?.result?.body)})`,
      );
    });
  } finally {
    await stopAndCleanSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// Live TypeScript proof (P3b-F3)
// ---------------------------------------------------------------------------

test("Live TypeScript Phase 3 Loop 2 adversarial proof (P3b-F3): multi-line decorator closing on declaration line must preserve JSDoc in outline and full span in body", { skip: !HAS_TS }, async () => {
  const sb = makeSandbox("ts", {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "CommonJS",
        strict: true,
        experimentalDecorators: true,
      },
    }),
    "src/dec.ts": [
      "function Dec(_n: number) { return (_t: unknown, _k: string, _d?: PropertyDescriptor) => {}; }",
      "export class Decorated {",
      "  /** Doc for m. */",
      "  @Dec(",
      "    1",
      "  ) m(): number { return 1; }",
      "  mNoDoc(): number { return 2; }",
      "}",
      "",
    ].join("\n"),
  });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(sb.ws, "node_modules"), "dir");

  try {
    const out = await sb.c80(["outline", "src/dec.ts", "--json"]);
    assert.strictEqual(out.status, 0, out.stdout);
    const cls = (out.json?.result?.symbols || []).find((s) => s.name === "Decorated");
    const m = cls?.children?.find((c) => c.name === "m");
    const mNoDoc = cls?.children?.find((c) => c.name === "mNoDoc");
    assert.ok(m && mNoDoc, `expected Decorated.m and mNoDoc: ${out.stdout}`);
    assert.strictEqual(
      m.doc,
      "Doc for m.",
      `TS outline dropped JSDoc across multi-line decorator closing on decl line: ${JSON.stringify(m)}`,
    );
    assert.strictEqual(mNoDoc.doc, undefined, `undocumented TS sibling stole doc: ${JSON.stringify(mNoDoc)}`);

    const bodyRes = await sb.c80(["body", "src/dec.ts::Decorated.m", "--json"]);
    assert.strictEqual(bodyRes.status, 0, bodyRes.stdout);
    assert.strictEqual(
      bodyRes.json?.result?.startLine,
      3,
      `TS body chopped JSDoc+decorator closing on decl line: got L${bodyRes.json?.result?.startLine} (${JSON.stringify(bodyRes.json?.result?.body)})`,
    );
  } finally {
    await stopAndCleanSandbox(sb);
  }
});
