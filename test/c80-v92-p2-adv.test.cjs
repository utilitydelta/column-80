"use strict";

// Adversarial failing proof tests for session-v92 Phase 2 Loop 1 (`c80` v0.7.0).
// Every test below proves a real defect empirically against the current Phase 2
// implementation (`dist/c80.cjs` and `src/cli/*`).
//
// Findings covered:
//   P2-F1  [HIGH]   Section 5:  unambiguous `pub use mod::a::sym` fails with false
//                               `ambiguous-symbol` in refs/callers/body despite exact LSP `definition()`
//   P2-F2  [HIGH]   Section 3A: single-line wrapper macros (`cfg_net! { pub ... }`) get
//                               `exported: false` (dropped by `outline --exported`) & garbled
//                               signatures; multiline heads drop modifiers & attached doc
//   P2-F3  [HIGH]   Section 3A: LSP-wins `impl` dedup collides distinct `impl` blocks on the
//                               same type (`impl Stream` vs `impl Drop for Stream`) under
//                               overlapping spans, deleting the second `impl` & mis-parenting methods
//   P2-F4  [HIGH]   Section 3A+5: `c80 callers` returns `not-found` on Rust methods inside
//                               wrapper macros (`cfg_not_wasip1!`) directly and via `pub use`
//                               barrels even though `outline`/`body`/`refs` & `prepareCallHierarchy` work
//   P2-F5  [HIGH]   Section 3B: `c80 body <file>:<line>` on a declarative macro invocation
//                               inside an inline `mod` returns `mod` instead of the `macro`
//   P2-F6  [HIGH]   Section 5:  single-target `c80 refs --budget <N>` through a `pub use`
//                               barrel with `inactiveCfgCandidates` exceeds `budget * 4` bytes
//   P2-F7  [MEDIUM] Section 3A: `unsafe impl Trait for Type` inside a wrapper macro breaks
//                               `containerAliasesFor`, corrupting `qualifiedName` and breaking
//                               `c80 body file.rs::Type::method`
//   P2-F8  [MEDIUM] Section 3A: `lazy_static! { pub static ref NAME: T = ...; }` synthesizes
//                               bogus constant symbols named `"ref"` and hides `NAME`
//   P2-F9  [MEDIUM] Section 3A: wrapper macros starting with `extern crate` / `extern "C"` are
//                               skipped by `bodyLooksLikeWrapperMacro`, and same-line
//                               `#[cfg(...)] cfg_net! { ... }` causes `bodyCore` to falsely widen
//                               an LSP-resolved item to the entire macro block
//   P2-F10 [MEDIUM] Section 3B: batch `c80 body` truncates large `macro_rules!` generated-method
//                               targets top-down instead of centering on `defLine` (`fn since`)
//   P2-F11 [MEDIUM] Section 3A: multi-line `#[cfg(unix)]` / `#[cfg(windows)]` wrapper-macro arms
//                               refuse `ambiguous-symbol` instead of merging into `variants[]`
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p2-adv.test.cjs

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

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v92-p2-adv",
  [
    'export { scanRustWrapperMacros, isRustBraceWrapperMacroAtLine } from "../src/cli/rustMacros";',
    'export { outlineWithExtractor } from "../src/cli/outlineCore";',
    'export { bodyWithExtractor } from "../src/cli/bodyCore";',
    'export { resolveAnySymbolTarget, containerAliasesFor } from "../src/cli/addressing";',
    'export { splitNormalizedLines } from "../src/cli/verbatimWindows";',
  ].join("\n"),
);

const activeSandboxes = new Set();
const trackedPids = new Set();
const tmpDirs = [];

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

function mkTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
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
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v92p2adv-${prefix}-`));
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

function docSym(name, kind, startLine0, endLine0, opts = {}) {
  const selLine = opts.selLine ?? startLine0;
  const selChar = opts.selChar ?? 0;
  return {
    name,
    kind,
    range: {
      start: { line: startLine0, character: opts.startChar ?? 0 },
      end: { line: endLine0, character: opts.endChar ?? 1 },
    },
    selectionRange: {
      start: { line: selLine, character: selChar },
      end: { line: selLine, character: selChar + Math.max(1, name.length) },
    },
    ...(opts.children ? { children: opts.children } : {}),
  };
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
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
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
// White-box / unit proof tests (P2-F2, P2-F3, P2-F7, P2-F8, P2-F9)
// ---------------------------------------------------------------------------

test("P2-F2 [HIGH] (Section 3A): single-line wrapper macros must stay exported with clean signatures, and multiline heads must keep modifiers & docs", async () => {
  const dir = mkTmp("c80-p2f2-");
  const rsFile = path.join(dir, "src", "single.rs");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2f2"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/single.rs": [
      "cfg_net! { pub struct OneLineStream { pub fd: i32 } }",
      "cfg_a! { cfg_b! { cfg_c! { cfg_d! { pub fn four_deep() -> i32 { 4 } } } } }",
      "impl OneLineStream {",
      "    cfg_not_wasip1! { pub async fn quick_connect() -> i32 { 0 } }",
      "}",
      "cfg_net! {",
      "    /// Connects with a multiline head.",
      "    pub async fn",
      "        multiline_connect() -> i32 { 1 }",
      "}",
      "",
    ].join("\n"),
  });
  const emptyEx = { async documentSymbols() { return []; } };

  const outExp = await mod.outlineWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    exportedOnly: true,
    depth: 3,
    budget: 0,
  });
  assert.strictEqual(outExp.status, "ok");

  const oneLine = outExp.result.symbols.find((s) => s.name === "OneLineStream");
  assert.ok(oneLine, "single-line `cfg_net! { pub struct OneLineStream ... }` must survive --exported");
  assert.ok(
    oneLine.signature.includes("pub struct OneLineStream") && !oneLine.signature.includes("cfg_net!"),
    `expected clean struct signature, got ${JSON.stringify(oneLine.signature)}`,
  );

  const fourDeep = outExp.result.symbols.find((s) => s.name === "four_deep");
  assert.ok(fourDeep, "single-line depth-4 `pub fn four_deep` must survive --exported");
  assert.ok(
    fourDeep.signature.includes("pub fn four_deep") && !fourDeep.signature.includes("cfg_a!"),
    `expected clean fn signature without wrapper macros, got ${JSON.stringify(fourDeep.signature)}`,
  );

  const implNode = outExp.result.symbols.find((s) => s.kind === "impl");
  assert.ok(implNode, "impl OneLineStream must survive --exported via single-line wrapped pub async fn quick_connect");
  const quickConn = (implNode.children || []).find((c) => c.name === "quick_connect");
  assert.ok(quickConn, "single-line inside-impl `cfg_not_wasip1! { pub async fn quick_connect }` must survive --exported");
  assert.ok(
    !quickConn.signature.includes("cfg_not_wasip1!"),
    `expected clean method signature without wrapper macro, got ${JSON.stringify(quickConn.signature)}`,
  );

  const multi = outExp.result.symbols.find((s) => s.name === "multiline_connect");
  assert.ok(multi, "multiline_connect must be present");
  assert.ok(
    multi.signature.includes("pub async fn"),
    `multiline declaration head must keep modifiers in signature, got ${JSON.stringify(multi.signature)}`,
  );
  assert.strictEqual(
    multi.doc,
    "Connects with a multiline head.",
    `multiline declaration head must preserve attached doc comment, got ${JSON.stringify(multi.doc)}`,
  );
});

test("P2-F3 [HIGH] (Section 3A): LSP-wins impl deduplication must not swallow distinct impl blocks on the same type under overlapping macro spans", async () => {
  const dir = mkTmp("c80-p2f3-");
  const rsFile = path.join(dir, "src", "dedup.rs");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2f3"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/dedup.rs": [
      "pub struct Stream;",
      "cfg_net! {",
      "    impl Stream {",
      "        pub fn a(&self) {}",
      "    }",
      "    impl Drop for Stream {",
      "        fn drop(&mut self) {}",
      "    }",
      "}",
      "",
    ].join("\n"),
  });

  // Simulate rust-analyzer reporting `impl Stream` with range covering the entire
  // enclosing macro invocation (L2-L9, 0-based 1..8) while omitting `impl Drop for Stream`.
  const macroSpanLspEx = {
    async documentSymbols() {
      return [
        docSym("Stream", 23, 0, 0, { selLine: 0, selChar: 11 }),
        docSym("impl Stream", 19, 1, 8, {
          selLine: 1,
          children: [docSym("a", 6, 1, 8, { selLine: 1 })],
        }),
      ];
    },
  };

  const out = await mod.outlineWithExtractor(macroSpanLspEx, {
    file: rsFile,
    languageId: "rust",
    exportedOnly: false,
    depth: 3,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");

  const impls = out.result.symbols.filter((s) => s.kind === "impl");
  const dropImpl = impls.find((s) => s.name.includes("Drop"));
  assert.ok(dropImpl, `impl Drop for Stream must not be swallowed by overlapping LSP impl Stream; got ${JSON.stringify(impls)}`);
  const inherentImpl = impls.find((s) => !s.name.includes("Drop"));
  assert.strictEqual(
    (inherentImpl?.children || []).some((c) => c.name === "drop"),
    false,
    "fn drop from impl Drop for Stream must not be mis-parented into inherent impl Stream",
  );

  const dropBody = await mod.resolveAnySymbolTarget(
    macroSpanLspEx,
    rsFile,
    { kind: "symbol", symbolSpec: "impl Drop for Stream" },
    "lsp",
    "rust",
  );
  assert.strictEqual(
    dropBody.status,
    "ok",
    `c80 body 'impl Drop for Stream' must resolve cleanly, got ${JSON.stringify(dropBody)}`,
  );
});

test("P2-F7 [MEDIUM] (Section 3A): unsafe impl Trait for Type inside wrapper macro must resolve Type::method and emit Type::method qualifiedName", async () => {
  const dir = mkTmp("c80-p2f7-");
  const rsFile = path.join(dir, "src", "unsafe_impl.rs");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2f7"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/unsafe_impl.rs": [
      "pub struct Stream;",
      "pub trait UnsafeIo { fn poke(&self); }",
      "cfg_net! {",
      "    unsafe impl UnsafeIo for Stream {",
      "        fn poke(&self) {}",
      "    }",
      "}",
      "",
    ].join("\n"),
  });
  const emptyEx = { async documentSymbols() { return []; } };

  const aliases = mod.containerAliasesFor("unsafe impl UnsafeIo for Stream");
  assert.strictEqual(
    aliases.primary,
    "Stream",
    `containerAliasesFor must strip leading 'unsafe ', got ${JSON.stringify(aliases)}`,
  );

  const out = await mod.outlineWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    exportedOnly: false,
    depth: 3,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");
  const implNode = out.result.symbols.find((s) => s.kind === "impl");
  const poke = (implNode?.children || []).find((c) => c.name === "poke");
  assert.ok(poke);
  assert.strictEqual(poke.qualifiedName, "Stream::poke");

  const resolved = await mod.resolveAnySymbolTarget(
    emptyEx,
    rsFile,
    { kind: "symbol", symbolSpec: "Stream::poke" },
    "lsp",
    "rust",
  );
  assert.strictEqual(resolved.status, "ok", `Stream::poke must resolve, got ${JSON.stringify(resolved)}`);
});

test("P2-F8 [MEDIUM] (Section 3A): lazy_static! { pub static ref NAME: T = ...; } must not synthesize bogus constant named 'ref'", async () => {
  const dir = mkTmp("c80-p2f8-");
  const rsFile = path.join(dir, "src", "lazy.rs");
  const src = [
    "lazy_static! {",
    "    pub static ref GLOBAL_CACHE: usize = 42;",
    "    static ref PRIVATE_CACHE: usize = 7;",
    "}",
    "",
  ].join("\n");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2f8"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lazy.rs": src,
  });

  const items = mod.scanRustWrapperMacros(mod.splitNormalizedLines(src));
  assert.strictEqual(
    items.some((i) => i.name === "ref"),
    false,
    `scanRustWrapperMacros must never emit bogus symbol named 'ref': ${JSON.stringify(items.map((i) => i.name))}`,
  );
  assert.ok(
    items.some((i) => i.name === "GLOBAL_CACHE"),
    `expected GLOBAL_CACHE in scanned items (or empty if lazy_static! is skipped), got ${JSON.stringify(items.map((i) => i.name))}`,
  );
});

test("P2-F9 [MEDIUM] (Section 3A): wrapper macros starting with extern crate/extern block must be scanned, and same-line #[cfg(...)] cfg_net! must not over-widen body", async () => {
  const dir = mkTmp("c80-p2f9-");
  const externFile = path.join(dir, "src", "ext.rs");
  const sameLineAttrFile = path.join(dir, "src", "same_line_attr.rs");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2f9"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/ext.rs": [
      "cfg_net! {",
      "    extern crate std as my_std;",
      "    pub struct AfterExternCrate;",
      "}",
      "cfg_net! {",
      '    extern "C" { fn ext_c(); }',
      "    pub struct AfterExternBlock;",
      "}",
      "",
    ].join("\n"),
    "src/same_line_attr.rs": [
      "#[cfg(unix)] cfg_net! {",
      "    pub struct Alpha { pub a: u8 }",
      "    pub struct Beta { pub b: u8 }",
      "}",
      "",
    ].join("\n"),
  });

  const extItems = mod.scanRustWrapperMacros(mod.splitNormalizedLines(fs.readFileSync(externFile, "utf8")));
  assert.ok(
    extItems.some((i) => i.name === "AfterExternCrate"),
    `wrapper macro starting with 'extern crate' must still expose AfterExternCrate; got ${JSON.stringify(extItems.map((i) => i.name))}`,
  );
  assert.ok(
    extItems.some((i) => i.name === "AfterExternBlock"),
    `wrapper macro starting with 'extern \"C\"' must still expose AfterExternBlock; got ${JSON.stringify(extItems.map((i) => i.name))}`,
  );

  const sameLineLines = mod.splitNormalizedLines(fs.readFileSync(sameLineAttrFile, "utf8"));
  assert.strictEqual(
    mod.isRustBraceWrapperMacroAtLine(sameLineLines, 0),
    true,
    "isRustBraceWrapperMacroAtLine must skip leading #[cfg(unix)] attribute on the same line",
  );
  const activeLspEx = {
    async documentSymbols() {
      return [
        docSym("Alpha", 23, 1, 1, { selLine: 1, selChar: 15 }),
        docSym("Beta", 23, 2, 2, { selLine: 2, selChar: 15 }),
      ];
    },
  };
  const alphaBody = await mod.bodyWithExtractor(activeLspEx, {
    file: sameLineAttrFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Alpha" },
    noDoc: false,
    maxLines: 0,
    budget: 0,
    workspaceRoot: dir,
  });
  assert.strictEqual(alphaBody.status, "ok");
  assert.strictEqual(
    alphaBody.result.startLine,
    2,
    `Alpha body must not widen to enclosing #[cfg(unix)] cfg_net! wrapper (got L${alphaBody.result.startLine}-L${alphaBody.result.endLine})`,
  );
  assert.strictEqual(alphaBody.result.endLine, 2);
  assert.strictEqual(alphaBody.result.body.includes("Beta"), false);
});

// ---------------------------------------------------------------------------
// Live rust-analyzer proof tests (P2-F1, P2-F4, P2-F5, P2-F6, P2-F10, P2-F11)
// ---------------------------------------------------------------------------

test("Live Rust Phase 2 adversarial proofs (P2-F1, P2-F4, P2-F5, P2-F6, P2-F10, P2-F11)", { skip: !HAS_RUST }, async (t) => {
  const manyCallersLines = [
    "use crate::very_long_module_directory_name::barrel_reexports_for_budget_test::hot_target;",
    "use crate::shard::run_split;",
    "",
  ];
  for (let i = 0; i < 15; i++) {
    manyCallersLines.push(`pub fn active_caller_${i}() -> u64 { hot_target() + run_split() + ${i} }`);
  }
  for (let i = 0; i < 8; i++) {
    manyCallersLines.push('#[cfg(feature = "disabled_feat")]');
    manyCallersLines.push(`pub fn inactive_caller_${i}() -> u64 { hot_target() + ${i} }`);
  }

  const sb = makeSandbox("live", {
    "Cargo.toml": [
      "[package]",
      'name = "p2adv"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
      "[features]",
      "default = []",
      "disabled_feat = []",
      "",
    ].join("\n"),
    "src/lib.rs": [
      "#[macro_export]",
      "macro_rules! cfg_net { ($($item:item)*) => { $($item)* }; }",
      "#[macro_export]",
      "macro_rules! cfg_not_wasip1 { ($($item:item)*) => { $($item)* }; }",
      "pub mod stream;",
      "pub mod net_barrel;",
      "pub mod positions;",
      "pub mod shard;",
      "pub mod very_long_module_directory_name;",
      "pub mod callers_many;",
      "",
    ].join("\n"),
    "src/stream.rs": [
      "cfg_net! {",
      "    pub struct ActiveStream { pub fd: i32 }",
      "}",
      "impl ActiveStream {",
      "    cfg_not_wasip1! {",
      "        pub async fn connect_active(&self) -> i32 { self.fd }",
      "    }",
      "}",
      "pub async fn call_connect(s: &ActiveStream) -> i32 {",
      "    s.connect_active().await",
      "}",
      "",
      "#[cfg(unix)]",
      "crate::cfg_net! {",
      "    pub fn outer_cfg_multiline() -> u8 { 1 }",
      "}",
      "#[cfg(windows)]",
      "crate::cfg_net! {",
      "    pub fn outer_cfg_multiline() -> u8 { 2 }",
      "}",
      "",
    ].join("\n"),
    "src/net_barrel.rs": "pub use crate::stream::ActiveStream;\n",
    "src/positions.rs": [
      "/// Macro doc.",
      "macro_rules! disk_start_pos {",
      "    ($name:ident) => {",
      "        pub struct $name(pub u64);",
      "        impl $name {",
      "            // pad 1",
      "            // pad 2",
      "            // pad 3",
      "            // pad 4",
      "            // pad 5",
      "            // pad 6",
      "            // pad 7",
      "            // pad 8",
      "            // pad 9",
      "            // pad 10",
      "            pub fn since(self, other: Self) -> u64 {",
      "                self.0.saturating_sub(other.0)",
      "            }",
      "        }",
      "    };",
      "}",
      "",
      "disk_start_pos! {",
      "    MetablockDiskStartPos",
      "}",
      "",
      "pub mod inner {",
      "    /// Inner pos doc.",
      "    disk_start_pos! {",
      "        InnerPos",
      "    }",
      "}",
      "",
    ].join("\n"),
    "src/shard/mod.rs": [
      "pub mod disambig;",
      "pub mod leaf;",
      "pub use disambig::a::run_split;",
      "",
    ].join("\n"),
    "src/shard/disambig.rs": [
      "pub mod a {",
      "    pub fn run_split() -> u64 { 1 }",
      "}",
      "pub mod b {",
      "    pub fn run_split() -> u64 { 2 }",
      "}",
      "",
    ].join("\n"),
    "src/shard/leaf.rs": "pub fn deep_fn() -> u64 { 7 }\n",
    "src/very_long_module_directory_name/mod.rs": [
      "pub mod barrel_reexports_for_budget_test;",
      "pub mod impl_file;",
      "",
    ].join("\n"),
    "src/very_long_module_directory_name/barrel_reexports_for_budget_test.rs":
      "pub use super::impl_file::hot_target;\n",
    "src/very_long_module_directory_name/impl_file.rs":
      "pub fn hot_target() -> u64 { 42 }\n",
    "src/callers_many.rs": manyCallersLines.join("\n") + "\n",
  });

  try {
    await t.test("P2-F1 [HIGH] (Section 5): unambiguous pub use disambig::a::run_split must resolve in refs, callers, and body without false ambiguous-symbol", async () => {
      const refsRes = await sb.c80(["refs", "src/shard/mod.rs::run_split", "--json"]);
      assert.strictEqual(refsRes.status, 0, `refs failed: ${refsRes.stdout}\n${refsRes.stderr}`);
      assert.strictEqual(refsRes.json?.ok, true);
      assert.strictEqual(refsRes.json.result.line, 2, "must resolve disambig::a::run_split at L2");
      assert.strictEqual(path.relative(sb.ws, refsRes.json.result.reexportedFrom.file), "src/shard/mod.rs");

      const callersRes = await sb.c80(["callers", "src/shard/mod.rs::run_split", "--json"]);
      assert.strictEqual(callersRes.status, 0, `callers failed: ${callersRes.stdout}\n${callersRes.stderr}`);
      assert.strictEqual(callersRes.json?.ok, true);
      assert.strictEqual(callersRes.json.result.line, 2);
      assert.ok(callersRes.json.result.callers.length >= 1, "must find callers of disambig::a::run_split");

      const bodyRes = await sb.c80(["body", "src/shard/mod.rs::run_split", "--json"]);
      assert.strictEqual(bodyRes.status, 0, `body failed: ${bodyRes.stdout}\n${bodyRes.stderr}`);
      assert.strictEqual(bodyRes.json?.ok, true);
      assert.strictEqual(bodyRes.json.result.defLine, 2);
    });

    await t.test("P2-F4 [HIGH] (Section 3A+5): c80 callers must resolve methods inside active wrapper macros directly and through pub use barrels", async () => {
      const direct = await sb.c80(["callers", "src/stream.rs::ActiveStream::connect_active", "--json"]);
      assert.strictEqual(direct.status, 0, `direct callers failed: ${direct.stdout}\n${direct.stderr}`);
      assert.strictEqual(direct.json?.ok, true);
      assert.ok(
        direct.json.result.callers.some((c) => c.name.includes("call_connect")),
        `expected call_connect caller, got ${JSON.stringify(direct.json.result.callers)}`,
      );

      const viaBarrel = await sb.c80(["callers", "src/net_barrel.rs::ActiveStream::connect_active", "--json"]);
      assert.strictEqual(viaBarrel.status, 0, `barrel callers failed: ${viaBarrel.stdout}\n${viaBarrel.stderr}`);
      assert.strictEqual(viaBarrel.json?.ok, true);
      assert.strictEqual(path.relative(sb.ws, viaBarrel.json.result.reexportedFrom.file), "src/net_barrel.rs");
      assert.ok(viaBarrel.json.result.callers.some((c) => c.name.includes("call_connect")));
    });

    await t.test("P2-F5 [HIGH] (Section 3B): c80 body <file>:<line> on declarative macro invocation inside inline mod must extract the macro, not the enclosing mod", async () => {
      // L30 is `        InnerPos` inside `pub mod inner { disk_start_pos! { InnerPos } }` (L27-L32).
      const res = await sb.c80(["body", "src/positions.rs:30", "--json"]);
      assert.strictEqual(res.status, 0, `body :line failed: ${res.stdout}\n${res.stderr}`);
      assert.strictEqual(res.json?.ok, true);
      assert.strictEqual(
        res.json.result.kind,
        "macro",
        `expected kind 'macro' for InnerPos invocation inside mod inner, got ${JSON.stringify(res.json.result)}`,
      );
      assert.strictEqual(res.json.result.symbol, "inner::InnerPos");
      assert.strictEqual(res.json.result.startLine, 28);
      assert.strictEqual(res.json.result.endLine, 31);
    });

    await t.test("P2-F6 [HIGH] (Section 5): single-target c80 refs --budget 300 with reexportedFrom and inactiveCfgCandidates must stay <= budget * 4 bytes", async () => {
      const res = await sb.c80([
        "refs",
        "src/very_long_module_directory_name/barrel_reexports_for_budget_test.rs::hot_target",
        "--budget",
        "300",
      ]);
      assert.strictEqual(res.status, 0, `refs failed: ${res.stdout}\n${res.stderr}`);
      const bytes = Buffer.byteLength(res.stdout, "utf8");
      assert.ok(
        bytes <= 300 * 4,
        `expected single-target refs --budget 300 <= 1200 bytes, got ${bytes} bytes:\n${res.stdout}`,
      );
    });

    await t.test("P2-F10 [MEDIUM] (Section 3B): batch c80 body on oversized macro_rules! generated-method target must center on defLine (fn since)", async () => {
      const res = await sb.c80([
        "body",
        "src/positions.rs::MetablockDiskStartPos::since",
        "src/shard/leaf.rs::deep_fn",
        "--budget",
        "120",
        "--json",
      ]);
      assert.strictEqual(res.status, 0, `batch body failed: ${res.stdout}\n${res.stderr}`);
      assert.strictEqual(res.json?.ok, true);
      const first = res.json.result.results[0];
      assert.strictEqual(first.ok, true);
      const r = first.result;
      assert.strictEqual(r.defLine, 16, "fn since is on L16");
      assert.ok(
        r.startLine <= r.defLine && r.defLine <= r.endLine,
        `batch body must center truncated macro_rules! on fn since (L${r.defLine}), got L${r.startLine}-L${r.endLine} (anchoredLine=${r.anchoredLine})`,
      );
      assert.strictEqual(r.anchoredLine, 16);
    });

    await t.test("P2-F11 [MEDIUM] (Section 3A): multi-line #[cfg(unix)] / #[cfg(windows)] wrapper-macro arms must merge into variants[]", async () => {
      const res = await sb.c80(["body", "src/stream.rs::outer_cfg_multiline", "--json"]);
      assert.strictEqual(res.status, 0, `expected cfg arms to merge into variants[], got: ${res.stdout}\n${res.stderr}`);
      assert.strictEqual(res.json?.ok, true);
      assert.strictEqual(res.json.result.variants?.length, 2);
    });
  } finally {
    await stopAndCleanSandbox(sb);
  }
});
