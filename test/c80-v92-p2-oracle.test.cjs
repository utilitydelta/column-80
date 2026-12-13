"use strict";

// Blind Oracle contract tests for session-v92 Phase 2 (`c80` v0.7.0):
//   Section 3A: Rust wrapper-macro visibility in `c80 outline` and `c80 body`
//               (top-level `cfg_net!`/`cfg_io_util!`/`cfg_rt!`, inside-`impl`
//               `cfg_not_wasip1!`, nested wrappers up to depth 4, `--exported`
//               propagation after merging macro children, strict exclusion of
//               `macro_rules!` templates & expression macros, and strict
//               LSP-wins deduplication).
//   Section 3B: Declarative-macro `<file>:<line>` span extraction (including
//               attached doc comments/attributes) and same-file `macro_rules!`
//               generated-method lookup (`Type::method`, `macroGenerated` wire
//               metadata & header, honest `not-found` on missing methods and
//               actionable note on imported macros).
//   Section 5:  Rust `pub use` barrel re-export resolution in `c80 refs` and
//               `c80 callers` (direct, grouped, `pub(crate)` aliased, module
//               re-exports, associated field/method on re-exported struct,
//               2-hop chains, cold sibling `ensureOpen`, `--no-tests`,
//               `definitionWindow`, `provenZero: true`, `reexportedFrom` wire
//               metadata & text header, ambiguous barrel refusal, and cycle
//               termination).
//
// Strictly black-box against `node dist/c80.cjs` and the frozen CLI/wire
// contract in `session-v92/goal.md`. Zero `src/` or `bundleCore` imports.
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const SHELL_SAFE_BYTES = 9500;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// ---------------------------------------------------------------------------
// Host toolchain probes (black-box)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated 0o700 C80_RUNTIME_DIR, zombie-aware PID checks,
// zero orphan c80d / rust-analyzer child processes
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

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], {
    encoding: "utf8",
    timeout: 10000,
  });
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
  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    if (!fs.existsSync(r) || !fs.existsSync(sb.runtimeDir)) continue;
    try {
      const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", r, "--json"], {
        cwd: r,
        env: buildCliEnv(sb.runtimeDir, sb.envExtra),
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
      // best-effort status lookup
    }
  }

  try {
    for (const ent of fs.readdirSync(sb.runtimeDir)) {
      if (!ent.endsWith(".pid")) continue;
      const pid = Number(fs.readFileSync(path.join(sb.runtimeDir, ent), "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        sb.daemonPids.add(pid);
        trackedPids.add(pid);
      }
    }
  } catch {
    // ignore
  }

  const psEntries = listPsEntries();
  for (const e of psEntries) {
    if (e.command.includes(sb.runtimeDir)) {
      if (e.command.includes("c80d")) {
        sb.daemonPids.add(e.pid);
      } else {
        sb.childPids.add(e.pid);
      }
      trackedPids.add(e.pid);
    }
  }

  // BFS descendants of tracked daemon PIDs (catches rust-analyzer children).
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

function makeSandbox(prefix, files, opts = {}) {
  const { initGit = true, envExtra = {} } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v92p2-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (files && Object.keys(files).length > 0) writeFiles(ws, files);

  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    extraRoots: [],
    envExtra,
    daemonPids: new Set(),
    childPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      return runC80(args, {
        cwd: callOpts.cwd || sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: { ...sb.envExtra, ...(callOpts.envExtra || {}) },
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
    const roots = [sb.ws, ...sb.extraRoots];
    for (const r of roots) {
      if (!fs.existsSync(r)) continue;
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
          timeoutMs: 20000,
        });
      } catch {
        // ignore stop errors during teardown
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
      cleanupErr = new Error(
        `orphan daemon/LSP processes survived c80 stop for ${sb.runtimeDir}: PIDs ${survivors.join(", ")}`,
      );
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
  for (const sb of [...activeSandboxes]) {
    try {
      await stopAndCleanSandbox(sb);
    } catch {
      // best-effort fallback reap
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
// Text / disk / outline verification helpers
// ---------------------------------------------------------------------------

function readDiskLines(absPath) {
  const raw = fs.readFileSync(absPath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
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
    if (pattern.test(lines[i])) matches.push(i + 1);
  }
  assert.strictEqual(
    matches.length,
    1,
    `fixture bug: expected 1 line matching ${pattern}, found ${matches.length} (${matches.join(", ")})`,
  );
  return matches[0];
}

function assertShellSafe(text, label) {
  const bytes = Buffer.byteLength(text, "utf8");
  assert.ok(
    bytes <= SHELL_SAFE_BYTES,
    `${label}: expected <= ${SHELL_SAFE_BYTES} bytes, got ${bytes} bytes`,
  );
}

function verifyBodyJsonMatchesDisk(result, diskLines, label) {
  assert.ok(
    Number.isInteger(result.startLine) && Number.isInteger(result.endLine),
    `${label}: startLine/endLine must be integers`,
  );
  assert.ok(
    result.startLine >= 1 && result.endLine >= result.startLine && result.endLine <= diskLines.length,
    `${label}: invalid line range ${result.startLine}-${result.endLine} (disk has ${diskLines.length} lines)`,
  );
  const expected = diskLines.slice(result.startLine - 1, result.endLine).join("\n");
  assert.strictEqual(
    result.body,
    expected,
    `${label}: JSON result.body must equal exact contiguous disk lines ${result.startLine}-${result.endLine}`,
  );
}

function flattenOutline(symbols, parent = null, out = []) {
  for (const sym of symbols || []) {
    out.push({ sym, parent });
    if (Array.isArray(sym.children) && sym.children.length > 0) {
      flattenOutline(sym.children, sym, out);
    }
  }
  return out;
}

function assertNoOutlineDuplicates(symbols, label) {
  const flat = flattenOutline(symbols);
  const byNameStart = new Map();
  const byQualDef = new Map();
  for (const { sym } of flat) {
    const k1 = `${sym.name}@${sym.startLine}`;
    assert.ok(
      !byNameStart.has(k1),
      `${label}: duplicate outline symbol by (name, startLine): ${k1} (first=${JSON.stringify(byNameStart.get(k1))}, second=${JSON.stringify(sym)})`,
    );
    byNameStart.set(k1, sym);

    const k2 = `${sym.qualifiedName}@${sym.defLine}`;
    assert.ok(
      !byQualDef.has(k2),
      `${label}: duplicate outline symbol by (qualifiedName, defLine): ${k2} (first=${JSON.stringify(byQualDef.get(k2))}, second=${JSON.stringify(sym)})`,
    );
    byQualDef.set(k2, sym);
  }
}

function assertSortedByStartLine(symbols, label) {
  let prev = 0;
  for (const sym of symbols || []) {
    assert.ok(
      sym.startLine >= prev,
      `${label}: outline symbols out of source-line order: ${sym.qualifiedName} (L${sym.startLine}) after L${prev}`,
    );
    prev = sym.startLine;
    if (Array.isArray(sym.children) && sym.children.length > 0) {
      assertSortedByStartLine(sym.children, `${label} > ${sym.qualifiedName}`);
    }
  }
}

function assertJsonOk(res, label) {
  assert.ifError(res.parseError);
  assert.strictEqual(
    res.status,
    0,
    `${label}: expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(
    res.json?.ok,
    true,
    `${label}: expected ok=true JSON, got:\n${res.stdout}`,
  );
  return res.json.result;
}

function assertJsonError(res, expectedCode, label) {
  assert.ifError(res.parseError);
  assert.strictEqual(
    res.status,
    2,
    `${label}: expected exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(res.json?.ok, false, `${label}: expected ok=false JSON:\n${res.stdout}`);
  assert.strictEqual(
    res.json?.error?.code,
    expectedCode,
    `${label}: expected error.code=${expectedCode}, got ${JSON.stringify(res.json?.error)}`,
  );
  return res.json.error;
}

// ---------------------------------------------------------------------------
// Fixture 1: Section 3A — Rust Wrapper-Macro Visibility (`v92_p2_macros`)
// ---------------------------------------------------------------------------

function buildSection3AFiles() {
  const cargoToml = [
    "[package]",
    'name = "v92_p2_macros"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
  ].join("\n");

  const macrosRs = [
    "macro_rules! cfg_net {",
    "    ($($item:item)*) => {",
    "        $(",
    "            #[cfg(all())]",
    "            $item",
    "        )*",
    "    };",
    "}",
    "",
    "macro_rules! cfg_io_util {",
    "    ($($item:item)*) => {",
    "        $(",
    "            #[cfg(all())]",
    "            $item",
    "        )*",
    "    };",
    "}",
    "",
    "macro_rules! cfg_rt {",
    "    ($($item:item)*) => {",
    "        $(",
    "            #[cfg(all())]",
    "            $item",
    "        )*",
    "    };",
    "}",
    "",
    "macro_rules! cfg_not_wasip1 {",
    "    ($($item:item)*) => {",
    "        $(",
    '            #[cfg(not(target_os = "wasi"))]',
    "            $item",
    "        )*",
    "    };",
    "}",
    "",
    "macro_rules! cfg_a {",
    "    ($($item:item)*) => { $($item)* };",
    "}",
    "",
    "macro_rules! cfg_b {",
    "    ($($item:item)*) => { $($item)* };",
    "}",
    "",
    "macro_rules! cfg_c {",
    "    ($($item:item)*) => { $($item)* };",
    "}",
    "",
    "macro_rules! cfg_d {",
    "    ($($item:item)*) => { $($item)* };",
    "}",
    "",
    "macro_rules! my_block {",
    "    ($($body:tt)*) => {{ $($body)* }};",
    "}",
    "",
  ].join("\n");

  const libRs = [
    "#[macro_use]",
    "mod macros;",
    "",
    "pub mod stream;",
    "",
  ].join("\n");

  const streamRs = [
    "//! Stream fixture exercising top-level and inside-impl wrapper macros.",
    "",
    "/// Normal non-macro struct (LSP-visible baseline for dedup checks).",
    "pub struct PlainBaseline {",
    "    pub id: u32,",
    "}",
    "",
    "impl PlainBaseline {",
    "    /// Normal non-macro method (LSP-visible baseline).",
    "    pub fn baseline_id(&self) -> u32 {",
    "        self.id",
    "    }",
    "}",
    "",
    "cfg_net! {",
    "    /// Doc for TcpStream",
    "    #[derive(Debug)]",
    "    pub struct TcpStream {",
    "        pub fd: i32,",
    "    }",
    "}",
    "",
    "impl TcpStream {",
    "    /// Returns the raw file descriptor (normal LSP-visible method).",
    "    pub fn raw_fd(&self) -> i32 {",
    "        self.fd",
    "    }",
    "",
    "    cfg_not_wasip1! {",
    "        /// Connects asynchronously.",
    "        pub async fn connect(addr: &str) -> i32 {",
    '            let _decoy_str = "pub fn fake_inside_str() {}";',
    '            let _decoy_raw = r#"pub struct FakeInsideRaw { x: i32 }"#;',
    "            /* pub fn fake_inside_block_comment() {} */",
    "            let _ = addr;",
    "            my_block! {",
    "                let inner_val = 42;",
    "                struct LocalInsideExprMacro;",
    "                fn fn_inside_expr_macro() -> i32 { 0 }",
    "                let _ = LocalInsideExprMacro;",
    "                inner_val + fn_inside_expr_macro()",
    "            }",
    "        }",
    "    }",
    "}",
    "",
    "cfg_net! {",
    "    impl TcpStream {",
    "        /// Checks whether the stream is ready for I/O.",
    "        pub fn io_ready(&self) -> bool {",
    "            self.fd >= 0",
    "        }",
    "    }",
    "}",
    "",
    "cfg_io_util! {",
    "    /// Peer descriptor wrapped at top level.",
    "    pub struct NetPeer {",
    "        pub port: u16,",
    "    }",
    "",
    "    impl NetPeer {",
    "        /// Returns configured peer port.",
    "        pub fn peer_port(&self) -> u16 {",
    "            self.port",
    "        }",
    "",
    "        cfg_not_wasip1! {",
    "            /// Probes peer reachability inside nested wrapper macros.",
    "            pub fn probe_peer(&self) -> bool {",
    "                self.port > 0",
    "            }",
    "        }",
    "    }",
    "}",
    "",
    "cfg_rt! {",
    "    /// Spawns a background task.",
    "    pub fn spawn_task() -> i32 {",
    "        1",
    "    }",
    "}",
    "",
    "/// Struct whose only public method sits inside an inside-impl wrapper macro.",
    "pub struct OnlyWrapped {",
    "    val: i32,",
    "}",
    "",
    "impl OnlyWrapped {",
    "    fn helper(&self) -> i32 {",
    "        self.val",
    "    }",
    "",
    "    cfg_not_wasip1! {",
    "        /// Only public method on OnlyWrapped.",
    "        pub fn only_pub(&self) -> i32 {",
    "            self.helper() + 1",
    "        }",
    "    }",
    "}",
    "",
    "cfg_a! {",
    "    pub mod nested {",
    "        cfg_b! {",
    "            /// Deep item nested inside cfg_a! -> mod nested -> cfg_b!",
    "            pub struct DeepItem {",
    "                pub x: u8,",
    "            }",
    "        }",
    "    }",
    "}",
    "",
    "cfg_a! {",
    "    cfg_b! {",
    "        cfg_c! {",
    "            cfg_d! {",
    "                /// Four wrapper-macro levels deep.",
    "                pub fn four_deep() -> i32 {",
    "                    4",
    "                }",
    "            }",
    "        }",
    "    }",
    "}",
    "",
    "#[allow(unused_macros)]",
    "macro_rules! make_template {",
    "    ($name:ident) => {",
    "        pub struct $name;",
    "        impl $name {",
    "            pub fn tpl(&self) {}",
    "        }",
    "    };",
    "}",
    "",
    "/// Normal function using an expression/statement macro in its body.",
    "pub fn uses_expr_macro() -> i32 {",
    "    my_block! {",
    "        let x = 1;",
    "        struct BogusExprStruct;",
    "        fn bogus_expr_fn() -> i32 { 2 }",
    "        let _ = BogusExprStruct;",
    "        x + bogus_expr_fn()",
    "    }",
    "}",
    "",
  ].join("\n");

  return {
    files: {
      "Cargo.toml": cargoToml,
      "src/macros.rs": macrosRs,
      "src/lib.rs": libRs,
      "src/stream.rs": streamRs,
    },
    streamRs,
  };
}

// ---------------------------------------------------------------------------
// Fixture 2: Section 3B — Declarative-Macro Fallback (`v92_p2_positions`)
// ---------------------------------------------------------------------------

function buildSection3BFiles() {
  const cargoToml = [
    "[package]",
    'name = "v92_p2_positions"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
  ].join("\n");

  const libRs = [
    "pub mod helpers;",
    "pub mod positions;",
    "",
  ].join("\n");

  const helpersRs = [
    "macro_rules! define_id {",
    "    ($name:ident) => {",
    "        #[derive(Debug, Clone, Copy, PartialEq, Eq)]",
    "        pub struct $name(pub u64);",
    "",
    "        impl $name {",
    "            #[inline]",
    "            pub fn raw(self) -> u64 {",
    "                self.0",
    "            }",
    "        }",
    "    };",
    "}",
    "",
    "pub(crate) use define_id;",
    "",
  ].join("\n");

  const positionsRs = [
    "//! Disk start position newtypes generated via declarative macros.",
    "#![allow(unused_doc_comments)]",
    "",
    "use crate::helpers::define_id;",
    "",
    "/// Generates a typed disk start position newtype with `since` and `raw`.",
    "macro_rules! disk_start_pos {",
    "    ($name:ident, $doc:expr) => {",
    "        #[doc = $doc]",
    "        #[derive(Debug, Clone, Copy, PartialEq, Eq)]",
    "        pub struct $name(pub u64);",
    "",
    "        impl $name {",
    "            /// Distance in bytes since an earlier position.",
    "            #[inline]",
    "            pub fn since(self, earlier: Self) -> u64 {",
    "                self.0.saturating_sub(earlier.0)",
    "            }",
    "",
    "            /// Raw byte offset on disk.",
    "            #[inline]",
    "            pub fn raw(self) -> u64 {",
    "                self.0",
    "            }",
    "        }",
    "    };",
    "}",
    "",
    "/// Metablock region starting position on disk.",
    "#[cfg(all())]",
    "disk_start_pos! {",
    "    MetablockDiskStartPos,",
    '    "Metablock start pos"',
    "}",
    "",
    "disk_start_pos! {",
    "    WalDiskStartPos,",
    '    "WAL start pos"',
    "}",
    "",
    "/// Externally generated identifier via imported macro from helpers.rs.",
    "define_id!(ExternalId);",
    "",
    "pub fn sample_delta(a: MetablockDiskStartPos, b: MetablockDiskStartPos) -> u64 {",
    "    let id = ExternalId(a.raw());",
    "    let w = WalDiskStartPos(b.raw());",
    "    a.since(b) + id.raw() + w.raw()",
    "}",
    "",
  ].join("\n");

  return {
    files: {
      "Cargo.toml": cargoToml,
      "src/lib.rs": libRs,
      "src/helpers.rs": helpersRs,
      "src/positions.rs": positionsRs,
    },
    positionsRs,
  };
}

// ---------------------------------------------------------------------------
// Fixture 3: Section 5 — Rust `pub use` Barrel Re-Exports (`v92_p2_barrel`)
// ---------------------------------------------------------------------------

function buildSection5Files() {
  const cargoToml = [
    "[package]",
    'name = "v92_p2_barrel"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
    "[features]",
    "alt_a = []",
    "alt_b = []",
    "",
  ].join("\n");

  const libRs = [
    "pub mod shard;",
    "pub mod consumer;",
    "",
  ].join("\n");

  const prepareRs = [
    "/// A pending write entry admitted into the shard sequencer.",
    "pub struct WriteEntry {",
    "    pub seq: u64,",
    "}",
    "",
    "impl WriteEntry {",
    "    /// Validates that the sequence number is non-zero.",
    "    pub fn validate(&self) -> bool {",
    "        self.seq > 0",
    "    }",
    "}",
    "",
    "/// Admits a validated write entry.",
    "pub fn admit_writes(e: &WriteEntry) -> bool {",
    "    e.validate()",
    "}",
    "",
    "/// Re-exported via the barrel, but never called anywhere.",
    "pub fn unused_barrel_fn() -> u32 {",
    "    7",
    "}",
    "",
  ].join("\n");

  const copyRs = [
    "/// Side-effect record emitted by a copy stage.",
    "pub struct Effect {",
    "    pub code: u8,",
    "}",
    "",
    "/// Executes a copy side-effect and returns its status code.",
    "pub fn run_effect(e: &Effect) -> u8 {",
    "    e.code",
    "}",
    "",
  ].join("\n");

  const nestedModRs = [
    "pub mod sub;",
    "",
  ].join("\n");

  const subRs = [
    "/// Item exposed through a re-exported submodule.",
    "pub struct InnerItem {",
    "    pub tag: i32,",
    "}",
    "",
    "/// Submodule operation exposed via `pub use nested::sub;`.",
    "pub fn sub_op(item: &InnerItem) -> i32 {",
    "    item.tag + 9",
    "}",
    "",
  ].join("\n");

  const chainMidRs = [
    "pub use crate::shard::prepare::admit_writes;",
    "",
  ].join("\n");

  const ambigARs = [
    "pub struct DupSym {",
    "    pub a: u32,",
    "}",
    "",
    "pub fn dup_fn() -> u32 {",
    "    1",
    "}",
    "",
  ].join("\n");

  const ambigBRs = [
    "pub struct DupSym {",
    "    pub b: u32,",
    "}",
    "",
    "pub fn dup_fn() -> u32 {",
    "    2",
    "}",
    "",
  ].join("\n");

  const cycleARs = [
    '#[cfg(feature = "alt_a")]',
    "pub use super::cycle_b::Ghost;",
    "",
  ].join("\n");

  const cycleBRs = [
    '#[cfg(feature = "alt_a")]',
    "pub use super::cycle_a::Ghost;",
    "",
  ].join("\n");

  const shardModRs = [
    "pub mod prepare;",
    "pub mod copy;",
    "mod nested;",
    "pub mod chain_mid;",
    "pub mod ambig_a;",
    "pub mod ambig_b;",
    "pub mod cycle_a;",
    "pub mod cycle_b;",
    "",
    "pub use prepare::WriteEntry;",
    "pub use prepare::{admit_writes, unused_barrel_fn};",
    "pub(crate) use copy::Effect as CopyEffect;",
    "pub use copy::run_effect as exec_effect;",
    "pub use nested::sub;",
    "pub use chain_mid::admit_writes as chained_admit;",
    "",
    '#[cfg(feature = "alt_a")]',
    "pub use ambig_a::{DupSym, dup_fn};",
    '#[cfg(feature = "alt_b")]',
    "pub use ambig_b::{DupSym, dup_fn};",
    "",
  ].join("\n");

  const consumerRs = [
    "use crate::shard::copy::{run_effect, Effect};",
    "use crate::shard::{",
    "    admit_writes, chained_admit, exec_effect, sub, CopyEffect, WriteEntry,",
    "};",
    "",
    "pub fn drive_write(seq: u64) -> bool {",
    "    let entry = WriteEntry { seq };",
    "    let seq_nonzero = entry.seq > 0;",
    "    let ok_direct = entry.validate();",
    "    let ok_admit = admit_writes(&entry);",
    "    let ok_chained = chained_admit(&entry);",
    "    seq_nonzero && ok_direct && ok_admit && ok_chained",
    "}",
    "",
    "pub fn drive_effects(code: u8) -> i32 {",
    "    let direct_eff = Effect { code };",
    "    let alias_eff = CopyEffect { code };",
    "    let status = run_effect(&direct_eff).saturating_add(exec_effect(&alias_eff));",
    "    let item = sub::InnerItem { tag: i32::from(status) };",
    "    sub::sub_op(&item)",
    "}",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::*;",
    "",
    "    #[test]",
    "    fn test_barrel_callers_and_refs() {",
    "        let entry = WriteEntry { seq: 42 };",
    "        assert_eq!(entry.seq, 42);",
    "        assert!(entry.validate());",
    "        assert!(admit_writes(&entry));",
    "        assert!(chained_admit(&entry));",
    "        let direct_eff = Effect { code: 3 };",
    "        let alias_eff = CopyEffect { code: 3 };",
    "        assert_eq!(run_effect(&direct_eff), 3);",
    "        assert_eq!(exec_effect(&alias_eff), 3);",
    "        let item = sub::InnerItem { tag: 1 };",
    "        assert_eq!(sub::sub_op(&item), 10);",
    "    }",
    "}",
    "",
  ].join("\n");

  return {
    files: {
      "Cargo.toml": cargoToml,
      "src/lib.rs": libRs,
      "src/shard/mod.rs": shardModRs,
      "src/shard/prepare.rs": prepareRs,
      "src/shard/copy.rs": copyRs,
      "src/shard/nested/mod.rs": nestedModRs,
      "src/shard/nested/sub.rs": subRs,
      "src/shard/chain_mid.rs": chainMidRs,
      "src/shard/ambig_a.rs": ambigARs,
      "src/shard/ambig_b.rs": ambigBRs,
      "src/shard/cycle_a.rs": cycleARs,
      "src/shard/cycle_b.rs": cycleBRs,
      "src/consumer.rs": consumerRs,
    },
    shardModRs,
    prepareRs,
    copyRs,
    subRs,
    consumerRs,
  };
}

// ===========================================================================
// SECTION 3A — Rust Wrapper-Macro Visibility (`c80 outline` & `c80 body`)
// ===========================================================================

test(
  "Phase 2 / Section 3A: Rust wrapper-macro visibility in c80 outline and c80 body",
  { skip: !HAS_RUST },
  async (t) => {
    const { files, streamRs } = buildSection3AFiles();
    const sb = makeSandbox("s3a", files);
    const streamAbs = canon(path.join(sb.ws, "src/stream.rs"));
    const diskLines = readDiskLines(streamAbs);

    const tcpStructDefLine = lineOf(streamRs, /pub struct TcpStream/);
    const tcpStructDocLine = lineOf(streamRs, /\/\/\/ Doc for TcpStream/);
    const connectDefLine = lineOf(streamRs, /pub async fn connect/);
    const connectDocLine = lineOf(streamRs, /\/\/\/ Connects asynchronously\./);
    const connectInnerLine = lineOf(streamRs, /let _ = addr;/);
    const ioReadyDefLine = lineOf(streamRs, /pub fn io_ready/);
    const probePeerDefLine = lineOf(streamRs, /pub fn probe_peer/);
    const spawnTaskDefLine = lineOf(streamRs, /pub fn spawn_task/);
    const onlyPubDefLine = lineOf(streamRs, /pub fn only_pub/);
    const deepItemDefLine = lineOf(streamRs, /pub struct DeepItem/);
    const fourDeepDefLine = lineOf(streamRs, /pub fn four_deep/);

    try {
      await t.test("3A.1 outline --json surfaces top-level, inside-impl, and depth-4 macro-wrapped items with zero duplicates and zero template/expr leaks", async () => {
        const res = await sb.c80(["outline", "src/stream.rs", "--json"]);
        const result = assertJsonOk(res, "outline src/stream.rs");
        assert.strictEqual(canon(result.file), streamAbs);
        assert.strictEqual(result.languageId, "rust");

        assertNoOutlineDuplicates(result.symbols, "outline src/stream.rs");
        assertSortedByStartLine(result.symbols, "outline src/stream.rs");

        const flat = flattenOutline(result.symbols);
        const byName = (name) => flat.filter(({ sym }) => sym.name === name);

        // Top-level cfg_net! -> pub struct TcpStream
        const tcpStructs = byName("TcpStream");
        assert.strictEqual(tcpStructs.length, 1, `expected 1 TcpStream struct, got ${JSON.stringify(tcpStructs)}`);
        assert.strictEqual(tcpStructs[0].sym.kind, "struct");
        assert.strictEqual(tcpStructs[0].sym.exported, true);
        assert.strictEqual(tcpStructs[0].sym.defLine, tcpStructDefLine);
        assert.ok(
          (tcpStructs[0].sym.doc || "").includes("Doc for TcpStream"),
          `expected TcpStream doc comment, got ${JSON.stringify(tcpStructs[0].sym)}`,
        );

        // Inside-impl cfg_not_wasip1! -> pub async fn connect (child of impl TcpStream)
        const connects = byName("connect");
        assert.strictEqual(connects.length, 1, `expected 1 connect method, got ${JSON.stringify(connects)}`);
        assert.strictEqual(connects[0].sym.kind, "method");
        assert.strictEqual(connects[0].sym.exported, true);
        assert.strictEqual(connects[0].sym.defLine, connectDefLine);
        assert.ok(
          connects[0].sym.qualifiedName.endsWith("TcpStream::connect"),
          `expected qualifiedName ending in TcpStream::connect, got ${connects[0].sym.qualifiedName}`,
        );
        assert.ok(
          connects[0].parent && connects[0].parent.kind === "impl" && connects[0].parent.name.includes("TcpStream"),
          `expected connect parent to be impl TcpStream, got ${JSON.stringify(connects[0].parent)}`,
        );
        assert.ok(
          (connects[0].sym.doc || "").includes("Connects asynchronously"),
          `expected connect doc comment, got ${JSON.stringify(connects[0].sym)}`,
        );

        // Top-level cfg_net! -> impl TcpStream -> io_ready
        const ioReadys = byName("io_ready");
        assert.strictEqual(ioReadys.length, 1, `expected 1 io_ready method, got ${JSON.stringify(ioReadys)}`);
        assert.strictEqual(ioReadys[0].sym.kind, "method");
        assert.strictEqual(ioReadys[0].sym.exported, true);
        assert.strictEqual(ioReadys[0].sym.defLine, ioReadyDefLine);
        assert.ok(ioReadys[0].sym.qualifiedName.endsWith("TcpStream::io_ready"));
        assert.ok(ioReadys[0].parent && ioReadys[0].parent.kind === "impl");

        // Nested cfg_io_util! -> impl NetPeer -> cfg_not_wasip1! -> probe_peer
        const probePeers = byName("probe_peer");
        assert.strictEqual(probePeers.length, 1, `expected 1 probe_peer method, got ${JSON.stringify(probePeers)}`);
        assert.strictEqual(probePeers[0].sym.kind, "method");
        assert.strictEqual(probePeers[0].sym.exported, true);
        assert.strictEqual(probePeers[0].sym.defLine, probePeerDefLine);
        assert.ok(probePeers[0].sym.qualifiedName.endsWith("NetPeer::probe_peer"));

        // Top-level cfg_rt! -> pub fn spawn_task
        const spawns = byName("spawn_task");
        assert.strictEqual(spawns.length, 1, `expected 1 spawn_task fn, got ${JSON.stringify(spawns)}`);
        assert.strictEqual(spawns[0].sym.kind, "function");
        assert.strictEqual(spawns[0].sym.exported, true);
        assert.strictEqual(spawns[0].sym.defLine, spawnTaskDefLine);

        // Nested cfg_a! -> pub mod nested -> cfg_b! -> pub struct DeepItem
        const deeps = byName("DeepItem");
        assert.strictEqual(deeps.length, 1, `expected 1 DeepItem struct, got ${JSON.stringify(deeps)}`);
        assert.strictEqual(deeps[0].sym.kind, "struct");
        assert.strictEqual(deeps[0].sym.exported, true);
        assert.strictEqual(deeps[0].sym.defLine, deepItemDefLine);
        assert.ok(
          deeps[0].sym.qualifiedName.endsWith("nested::DeepItem"),
          `expected DeepItem under nested, got ${deeps[0].sym.qualifiedName}`,
        );

        // Depth-4 nested cfg_a! -> cfg_b! -> cfg_c! -> cfg_d! -> pub fn four_deep
        const fourDeeps = byName("four_deep");
        assert.strictEqual(fourDeeps.length, 1, `expected 1 four_deep fn, got ${JSON.stringify(fourDeeps)}`);
        assert.strictEqual(fourDeeps[0].sym.kind, "function");
        assert.strictEqual(fourDeeps[0].sym.exported, true);
        assert.strictEqual(fourDeeps[0].sym.defLine, fourDeepDefLine);

        // Inside-impl wrapper child on OnlyWrapped
        const onlyPubs = byName("only_pub");
        assert.strictEqual(onlyPubs.length, 1, `expected 1 only_pub method, got ${JSON.stringify(onlyPubs)}`);
        assert.strictEqual(onlyPubs[0].sym.kind, "method");
        assert.strictEqual(onlyPubs[0].sym.exported, true);
        assert.strictEqual(onlyPubs[0].sym.defLine, onlyPubDefLine);
        assert.ok(onlyPubs[0].sym.qualifiedName.endsWith("OnlyWrapped::only_pub"));

        // LSP-wins deduplication on normal (non-macro) items
        assert.strictEqual(byName("PlainBaseline").length, 1, "PlainBaseline must appear once");
        assert.strictEqual(byName("baseline_id").length, 1, "baseline_id must appear once");
        assert.strictEqual(byName("raw_fd").length, 1, "raw_fd must appear once");
        assert.strictEqual(byName("uses_expr_macro").length, 1, "uses_expr_macro must appear once");

        // Strict exclusion: macro_rules! template tokens, expression macros, string/comment decoys
        const forbiddenNames = [
          "$name",
          "tpl",
          "impl $name",
          "BogusExprStruct",
          "bogus_expr_fn",
          "LocalInsideExprMacro",
          "fn_inside_expr_macro",
          "fake_inside_str",
          "FakeInsideRaw",
          "fake_inside_block_comment",
          "x",
          "inner_val",
        ];
        const allNames = new Set(flat.map(({ sym }) => sym.name));
        for (const bad of forbiddenNames) {
          assert.ok(
            !allNames.has(bad),
            `outline leaked forbidden symbol ${JSON.stringify(bad)} (names=${JSON.stringify([...allNames])})`,
          );
        }
      });

      await t.test("3A.2 outline --exported retains impl OnlyWrapped and only_pub (post-merge propagation) while excluding private helper", async () => {
        const res = await sb.c80(["outline", "src/stream.rs", "--exported", "--json"]);
        const result = assertJsonOk(res, "outline --exported");
        assertNoOutlineDuplicates(result.symbols, "outline --exported");

        const flat = flattenOutline(result.symbols);
        const names = new Set(flat.map(({ sym }) => sym.name));

        // OnlyWrapped's ONLY pub method lives inside cfg_not_wasip1!
        const implOnlyWrapped = result.symbols.find(
          (s) => s.kind === "impl" && s.name.includes("OnlyWrapped"),
        );
        assert.ok(
          implOnlyWrapped,
          `--exported must retain impl OnlyWrapped via its macro-wrapped pub method; got ${JSON.stringify(result.symbols.map((s) => s.name))}`,
        );
        assert.strictEqual(implOnlyWrapped.exported, true);
        const onlyPub = (implOnlyWrapped.children || []).find((c) => c.name === "only_pub");
        assert.ok(onlyPub, "impl OnlyWrapped must retain child only_pub under --exported");
        assert.strictEqual(onlyPub.exported, true);
        assert.strictEqual(
          (implOnlyWrapped.children || []).some((c) => c.name === "helper"),
          false,
          "private helper must be excluded under --exported",
        );

        // Other exported macro-wrapped items remain visible
        for (const expected of ["TcpStream", "connect", "io_ready", "probe_peer", "spawn_task", "DeepItem", "four_deep"]) {
          assert.ok(names.has(expected), `--exported missing expected symbol ${expected}`);
        }
        assert.strictEqual(names.has("make_template"), false, "unexported macro_rules! make_template must be excluded under --exported");
      });

      await t.test("3A.3 outline --match connect, --kind method, --depth 1, and --budget 1200 work cleanly on merged macro trees", async () => {
        // --match connect
        const matchRes = await sb.c80(["outline", "src/stream.rs", "--match", "connect", "--json"]);
        const matchOut = assertJsonOk(matchRes, "outline --match connect");
        assertNoOutlineDuplicates(matchOut.symbols, "outline --match connect");
        const matchFlat = flattenOutline(matchOut.symbols);
        assert.ok(
          matchFlat.some(({ sym }) => sym.name === "connect" && sym.kind === "method"),
          `--match connect must surface TcpStream::connect, got ${JSON.stringify(matchOut.symbols)}`,
        );
        assert.strictEqual(
          matchFlat.some(({ sym }) => sym.name === "spawn_task" || sym.name === "four_deep"),
          false,
          "--match connect must filter out non-matching items",
        );

        // --kind method
        const kindRes = await sb.c80(["outline", "src/stream.rs", "--kind", "method", "--json"]);
        const kindOut = assertJsonOk(kindRes, "outline --kind method");
        assertNoOutlineDuplicates(kindOut.symbols, "outline --kind method");
        const kindFlat = flattenOutline(kindOut.symbols);
        const methodNames = new Set(
          kindFlat.filter(({ sym }) => sym.kind === "method").map(({ sym }) => sym.name),
        );
        for (const m of ["connect", "raw_fd", "io_ready", "peer_port", "probe_peer", "only_pub", "baseline_id"]) {
          assert.ok(methodNames.has(m), `--kind method missing ${m}; got ${JSON.stringify([...methodNames])}`);
        }
        assert.strictEqual(
          kindFlat.some(({ sym }) => sym.name === "spawn_task" || sym.name === "four_deep" || sym.name === "TcpStream"),
          false,
          "--kind method must exclude non-method items",
        );

        // --depth 1
        const depthRes = await sb.c80(["outline", "src/stream.rs", "--depth", "1", "--json"]);
        const depthOut = assertJsonOk(depthRes, "outline --depth 1");
        assertNoOutlineDuplicates(depthOut.symbols, "outline --depth 1");
        for (const top of depthOut.symbols) {
          assert.ok(
            !top.children || top.children.length === 0,
            `--depth 1 must omit children on ${top.name}, got ${JSON.stringify(top.children)}`,
          );
        }
        const topNames = new Set(depthOut.symbols.map((s) => s.name));
        for (const expectedTop of ["TcpStream", "spawn_task", "nested", "four_deep", "OnlyWrapped"]) {
          assert.ok(topNames.has(expectedTop), `--depth 1 missing top-level item ${expectedTop}`);
        }

        // --budget 1200 (JSON + text)
        const budgetJsonRes = await sb.c80(["outline", "src/stream.rs", "--budget", "1200", "--json"]);
        const budgetOut = assertJsonOk(budgetJsonRes, "outline --budget 1200 --json");
        assertNoOutlineDuplicates(budgetOut.symbols, "outline --budget 1200");
        const budgetFlat = flattenOutline(budgetOut.symbols);
        assert.ok(budgetFlat.some(({ sym }) => sym.name === "TcpStream"), "--budget 1200 must keep TcpStream");
        assert.ok(budgetFlat.some(({ sym }) => sym.name === "connect"), "--budget 1200 must keep connect");

        const budgetTextRes = await sb.c80(["outline", "src/stream.rs", "--budget", "1200"]);
        assert.strictEqual(budgetTextRes.status, 0, `outline --budget 1200 text failed: ${budgetTextRes.stderr}`);
        assertShellSafe(budgetTextRes.stdout, "outline --budget 1200 text");
        assert.ok(budgetTextRes.stdout.includes("TcpStream"), "outline text missing TcpStream");
        assert.ok(budgetTextRes.stdout.includes("connect"), "outline text missing connect");
      });

      await t.test("3A.4 c80 body resolves top-level wrapped struct, inside-impl wrapped method, :line inside wrapped method, and normal LSP items without ambiguity", async () => {
        // Top-level cfg_net! -> TcpStream (struct, NOT the enclosing cfg_net! macro)
        const structRes = await sb.c80(["body", "src/stream.rs::TcpStream", "--json"]);
        const structOut = assertJsonOk(structRes, "body TcpStream");
        assert.strictEqual(structOut.kind, "struct");
        assert.strictEqual(structOut.symbol, "TcpStream");
        assert.strictEqual(structOut.defLine, tcpStructDefLine);
        assert.ok(
          structOut.startLine <= tcpStructDocLine,
          `TcpStream body should include doc comment at L${tcpStructDocLine}, got startLine=${structOut.startLine}`,
        );
        assert.ok(structOut.body.includes("/// Doc for TcpStream"), "TcpStream body missing doc comment");
        assert.ok(structOut.body.includes("pub struct TcpStream"), "TcpStream body missing struct declaration");
        assert.strictEqual(
          structOut.body.includes("cfg_net!"),
          false,
          "TcpStream body must return the struct itself, NOT the enclosing cfg_net! macro",
        );
        verifyBodyJsonMatchesDisk(structOut, diskLines, "body TcpStream");

        // Inside-impl cfg_not_wasip1! -> TcpStream::connect
        const connectRes = await sb.c80(["body", "src/stream.rs::TcpStream::connect", "--json"]);
        const connectOut = assertJsonOk(connectRes, "body TcpStream::connect");
        assert.strictEqual(connectOut.kind, "method");
        assert.ok(
          connectOut.symbol.endsWith("TcpStream::connect"),
          `expected TcpStream::connect symbol, got ${connectOut.symbol}`,
        );
        assert.strictEqual(connectOut.defLine, connectDefLine);
        assert.ok(
          connectOut.startLine <= connectDocLine,
          `connect body should include doc comment at L${connectDocLine}, got startLine=${connectOut.startLine}`,
        );
        assert.ok(connectOut.body.includes("/// Connects asynchronously."), "connect body missing doc comment");
        assert.ok(connectOut.body.includes("pub async fn connect(addr: &str) -> i32"), "connect body missing fn signature");
        assert.strictEqual(
          connectOut.body.includes("cfg_not_wasip1!"),
          false,
          "connect body must NOT include enclosing cfg_not_wasip1! macro",
        );
        verifyBodyJsonMatchesDisk(connectOut, diskLines, "body TcpStream::connect");

        // Line targeting inside TcpStream::connect
        const byLineRes = await sb.c80(["body", `src/stream.rs:${connectInnerLine}`, "--json"]);
        const byLineOut = assertJsonOk(byLineRes, `body src/stream.rs:${connectInnerLine}`);
        assert.strictEqual(byLineOut.kind, "method");
        assert.ok(
          byLineOut.symbol.endsWith("TcpStream::connect"),
          `expected :line inside connect to resolve TcpStream::connect, got ${byLineOut.symbol}`,
        );
        assert.strictEqual(byLineOut.defLine, connectDefLine);
        assert.ok(
          byLineOut.startLine <= connectInnerLine && connectInnerLine <= byLineOut.endLine,
          `resolved connect span ${byLineOut.startLine}-${byLineOut.endLine} must cover L${connectInnerLine}`,
        );
        verifyBodyJsonMatchesDisk(byLineOut, diskLines, `body src/stream.rs:${connectInnerLine}`);

        // Additional wrapped targets (top-level wrapped impl method, nested wrapper method, depth-4 fn, nested mod struct)
        for (const [target, expectedKind, expectedDefLine] of [
          ["src/stream.rs::TcpStream::io_ready", "method", ioReadyDefLine],
          ["src/stream.rs::NetPeer::probe_peer", "method", probePeerDefLine],
          ["src/stream.rs::OnlyWrapped::only_pub", "method", onlyPubDefLine],
          ["src/stream.rs::spawn_task", "function", spawnTaskDefLine],
          ["src/stream.rs::four_deep", "function", fourDeepDefLine],
          ["src/stream.rs::nested::DeepItem", "struct", deepItemDefLine],
        ]) {
          const r = await sb.c80(["body", target, "--json"]);
          const o = assertJsonOk(r, `body ${target}`);
          assert.strictEqual(o.kind, expectedKind, `${target}: expected kind=${expectedKind}, got ${o.kind}`);
          assert.strictEqual(o.defLine, expectedDefLine, `${target}: expected defLine=${expectedDefLine}, got ${o.defLine}`);
          verifyBodyJsonMatchesDisk(o, diskLines, `body ${target}`);
        }

        // Strict LSP-wins dedup in c80 body: normal items must NOT fail with false ambiguous-symbol
        for (const target of [
          "src/stream.rs::PlainBaseline",
          "src/stream.rs::PlainBaseline::baseline_id",
          "src/stream.rs::TcpStream::raw_fd",
        ]) {
          const r = await sb.c80(["body", target, "--json"]);
          const o = assertJsonOk(r, `body LSP baseline ${target}`);
          verifyBodyJsonMatchesDisk(o, diskLines, `body LSP baseline ${target}`);
        }
      });
    } finally {
      await stopAndCleanSandbox(sb);
    }
  },
);

// ===========================================================================
// SECTION 3B — Declarative-Macro `<file>:<line>` & Generated-Method Fallback
// ===========================================================================

test(
  "Phase 2 / Section 3B: Rust declarative-macro :line extraction and generated-method fallback",
  { skip: !HAS_RUST },
  async (t) => {
    const { files, positionsRs } = buildSection3BFiles();
    const sb = makeSandbox("s3b", files);
    const posAbs = canon(path.join(sb.ws, "src/positions.rs"));
    const diskLines = readDiskLines(posAbs);

    const macroDefLine = lineOf(positionsRs, /^macro_rules! disk_start_pos/);
    const sinceFnLine = lineOf(positionsRs, /pub fn since\(/);
    const rawFnLine = lineOf(positionsRs, /pub fn raw\(/);

    const metaDocLine = lineOf(positionsRs, /\/\/\/ Metablock region starting position on disk\./);
    const metaAttrLine = lineOf(positionsRs, /#\[cfg\(all\(\)\)\]/);
    const metaTypeLine = lineOf(positionsRs, /^\s*MetablockDiskStartPos,/);
    const metaCallLine = metaAttrLine + 1;
    const metaEndLine = metaTypeLine + 2;

    const walTypeLine = lineOf(positionsRs, /^\s*WalDiskStartPos,/);
    const walCallLine = walTypeLine - 1;
    const walEndLine = walTypeLine + 2;

    const externalDocLine = lineOf(positionsRs, /\/\/\/ Externally generated identifier/);
    const externalInvLine = lineOf(positionsRs, /^define_id!\(ExternalId\);/);

    try {
      await t.test("3B.1 body <file>:<line> on declarative macro invocations extracts full invocation span including attached doc/attributes", async () => {
        // MetablockDiskStartPos invocation targeted on its inner type-name line
        const res = await sb.c80(["body", `src/positions.rs:${metaTypeLine}`, "--json"]);
        const out = assertJsonOk(res, `body positions.rs:${metaTypeLine}`);
        assert.strictEqual(canon(out.file), posAbs);
        assert.strictEqual(out.kind, "macro");
        assert.ok(
          out.startLine <= metaDocLine,
          `expected startLine <= attached doc L${metaDocLine}, got ${out.startLine}`,
        );
        assert.strictEqual(
          out.endLine,
          metaEndLine,
          `expected endLine === ${metaEndLine}, got ${out.endLine}`,
        );
        assert.ok(out.body.includes("/// Metablock region starting position on disk."));
        assert.ok(out.body.includes("#[cfg(all())]"));
        assert.ok(out.body.includes("disk_start_pos!"));
        assert.ok(out.body.includes("MetablockDiskStartPos"));
        assert.ok(out.body.includes('"Metablock start pos"'));
        verifyBodyJsonMatchesDisk(out, diskLines, `body positions.rs:${metaTypeLine}`);

        // Second invocation (WalDiskStartPos) resolves its own span, not MetablockDiskStartPos
        const walRes = await sb.c80(["body", `src/positions.rs:${walTypeLine}`, "--json"]);
        const walOut = assertJsonOk(walRes, `body positions.rs:${walTypeLine}`);
        assert.strictEqual(walOut.kind, "macro");
        assert.strictEqual(walOut.startLine, walCallLine);
        assert.strictEqual(walOut.endLine, walEndLine);
        assert.ok(walOut.body.includes("WalDiskStartPos"));
        assert.strictEqual(walOut.body.includes("MetablockDiskStartPos"), false);
        verifyBodyJsonMatchesDisk(walOut, diskLines, `body positions.rs:${walTypeLine}`);

        // Paren-delimited imported macro invocation by :line
        const extRes = await sb.c80(["body", `src/positions.rs:${externalInvLine}`, "--json"]);
        const extOut = assertJsonOk(extRes, `body positions.rs:${externalInvLine}`);
        assert.strictEqual(extOut.kind, "macro");
        assert.ok(extOut.startLine <= externalDocLine);
        assert.strictEqual(extOut.endLine, externalInvLine);
        assert.ok(extOut.body.includes("define_id!(ExternalId);"));
        verifyBodyJsonMatchesDisk(extOut, diskLines, `body positions.rs:${externalInvLine}`);
      });

      await t.test("3B.2 body <file>::MetablockDiskStartPos::since and WalDiskStartPos::raw resolve same-file macro_rules! with macroGenerated metadata and text header", async () => {
        // MetablockDiskStartPos::since (JSON)
        const jsonRes = await sb.c80([
          "body",
          "src/positions.rs::MetablockDiskStartPos::since",
          "--json",
        ]);
        const out = assertJsonOk(jsonRes, "body MetablockDiskStartPos::since --json");
        assert.strictEqual(canon(out.file), posAbs);
        assert.strictEqual(out.kind, "macro");
        assert.strictEqual(out.symbol, "MetablockDiskStartPos::since");
        assert.strictEqual(
          out.defLine,
          sinceFnLine,
          `expected defLine=${sinceFnLine} (pub fn since inside macro_rules!), got ${out.defLine}`,
        );
        assert.ok(out.startLine <= macroDefLine, `expected macro_rules! start <= L${macroDefLine}, got ${out.startLine}`);
        assert.ok(out.body.includes("macro_rules! disk_start_pos"), "body must contain macro_rules! disk_start_pos");
        assert.ok(out.body.includes("pub fn since"), "body must contain pub fn since");
        verifyBodyJsonMatchesDisk(out, diskLines, "body MetablockDiskStartPos::since");

        assert.ok(out.macroGenerated, `expected result.macroGenerated metadata, got ${JSON.stringify(out)}`);
        assert.strictEqual(out.macroGenerated.macroName, "disk_start_pos");
        assert.ok(
          out.macroGenerated.invocationStartLine >= metaDocLine &&
            out.macroGenerated.invocationStartLine <= metaCallLine,
          `invocationStartLine (${out.macroGenerated.invocationStartLine}) must be in [${metaDocLine}, ${metaCallLine}]`,
        );
        assert.strictEqual(out.macroGenerated.invocationEndLine, metaEndLine);

        // MetablockDiskStartPos::since (text header contract)
        const textRes = await sb.c80(["body", "src/positions.rs::MetablockDiskStartPos::since"]);
        assert.strictEqual(textRes.status, 0, `text output failed: ${textRes.stderr}`);
        assertShellSafe(textRes.stdout, "body MetablockDiskStartPos::since text");
        const firstLine = textRes.stdout.split(/\r?\n/)[0] || "";
        assert.ok(
          firstLine.includes("MetablockDiskStartPos::since (macro, rust)"),
          `text header missing 'MetablockDiskStartPos::since (macro, rust)': ${firstLine}`,
        );
        const expectedGenTag = `(generated via disk_start_pos! at L${out.macroGenerated.invocationStartLine}-L${out.macroGenerated.invocationEndLine})`;
        assert.ok(
          firstLine.includes(expectedGenTag),
          `text header missing '${expectedGenTag}': ${firstLine}`,
        );

        // Second invocation WalDiskStartPos::raw (no doc comment -> exact invocationStartLine === walCallLine)
        const walRes = await sb.c80(["body", "src/positions.rs::WalDiskStartPos::raw", "--json"]);
        const walOut = assertJsonOk(walRes, "body WalDiskStartPos::raw --json");
        assert.strictEqual(walOut.kind, "macro");
        assert.strictEqual(walOut.symbol, "WalDiskStartPos::raw");
        assert.strictEqual(walOut.defLine, rawFnLine);
        assert.deepStrictEqual(walOut.macroGenerated, {
          macroName: "disk_start_pos",
          invocationStartLine: walCallLine,
          invocationEndLine: walEndLine,
        });
        assert.ok(walOut.body.includes("pub fn raw"));
        verifyBodyJsonMatchesDisk(walOut, diskLines, "body WalDiskStartPos::raw");
      });

      await t.test("3B.3 nonexistent generated method refuses honestly with exit 2 not-found", async () => {
        const res = await sb.c80([
          "body",
          "src/positions.rs::MetablockDiskStartPos::nonexistent_method",
          "--json",
        ]);
        assertJsonError(res, "not-found", "body MetablockDiskStartPos::nonexistent_method");
      });

      await t.test("3B.4 imported-macro generated method refuses honestly with exit 2 not-found and actionable macro/line note", async () => {
        const res = await sb.c80(["body", "src/positions.rs::ExternalId::raw", "--json"]);
        const err = assertJsonError(res, "not-found", "body ExternalId::raw");
        assert.ok(
          err.message.includes("define_id!"),
          `expected actionable note naming declaring macro 'define_id!', got: ${err.message}`,
        );
        assert.ok(
          err.message.includes(String(externalInvLine)),
          `expected actionable note mentioning invocation line ${externalInvLine}, got: ${err.message}`,
        );
      });
    } finally {
      await stopAndCleanSandbox(sb);
    }
  },
);

// ===========================================================================
// SECTION 5 — Rust `pub use` Barrel Re-Export Resolution (`refs` & `callers`)
// ===========================================================================

test(
  "Phase 2 / Section 5: Rust pub use barrel re-export resolution in c80 refs and c80 callers",
  { skip: !HAS_RUST },
  async (t) => {
    const { files, shardModRs, prepareRs, copyRs, subRs } = buildSection5Files();
    const sb = makeSandbox("s5", files);

    const modAbs = canon(path.join(sb.ws, "src/shard/mod.rs"));
    const prepareAbs = canon(path.join(sb.ws, "src/shard/prepare.rs"));
    const copyAbs = canon(path.join(sb.ws, "src/shard/copy.rs"));
    const subAbs = canon(path.join(sb.ws, "src/shard/nested/sub.rs"));
    const consumerAbs = canon(path.join(sb.ws, "src/consumer.rs"));

    const writeEntryReexportLine = lineOf(shardModRs, /^pub use prepare::WriteEntry;/);
    const groupedPrepareReexportLine = lineOf(shardModRs, /^pub use prepare::\{admit_writes, unused_barrel_fn\};/);
    const copyEffectReexportLine = lineOf(shardModRs, /^pub\(crate\) use copy::Effect as CopyEffect;/);
    const execEffectReexportLine = lineOf(shardModRs, /^pub use copy::run_effect as exec_effect;/);
    const subReexportLine = lineOf(shardModRs, /^pub use nested::sub;/);
    const chainedAdmitReexportLine = lineOf(shardModRs, /^pub use chain_mid::admit_writes as chained_admit;/);
    const ambigALine = lineOf(shardModRs, /^pub use ambig_a::\{DupSym, dup_fn\};/);
    const ambigBLine = lineOf(shardModRs, /^pub use ambig_b::\{DupSym, dup_fn\};/);

    const writeEntryDefLine = lineOf(prepareRs, /^pub struct WriteEntry/);
    const seqFieldDefLine = lineOf(prepareRs, /pub seq: u64/);
    const validateDefLine = lineOf(prepareRs, /pub fn validate\(/);
    const admitWritesDefLine = lineOf(prepareRs, /^pub fn admit_writes\(/);
    const unusedBarrelDefLine = lineOf(prepareRs, /^pub fn unused_barrel_fn\(/);
    const effectDefLine = lineOf(copyRs, /^pub struct Effect/);
    const runEffectDefLine = lineOf(copyRs, /^pub fn run_effect\(/);
    const subOpDefLine = lineOf(subRs, /^pub fn sub_op\(/);

    try {
      // NOTE: Subtests 5.1-5.3 intentionally hit cold sibling modules (prepare.rs, copy.rs,
      // nested/sub.rs) through src/shard/mod.rs BEFORE any direct query touches them!
      await t.test("5.1 refs through direct pub use (cold prepare.rs): WriteEntry + --no-tests + text header", async () => {
        const res = await sb.c80(["refs", "src/shard/mod.rs::WriteEntry", "--json"]);
        const out = assertJsonOk(res, "refs mod.rs::WriteEntry");

        assert.strictEqual(canon(out.file), prepareAbs);
        assert.strictEqual(out.line, writeEntryDefLine);
        assert.deepStrictEqual(out.reexportedFrom, {
          file: modAbs,
          line: writeEntryReexportLine,
        });
        assert.ok(out.definitionWindow, "expected definitionWindow on resolved WriteEntry");
        assert.strictEqual(canon(out.definitionWindow.file), prepareAbs);
        assert.ok(out.definitionWindow.text.includes("pub struct WriteEntry"));
        assert.strictEqual(out.provenZero, false);

        const consumerRefs = out.refs.filter((r) => canon(r.file) === consumerAbs);
        assert.ok(
          consumerRefs.some((r) => !r.isTest),
          `expected non-test reference in src/consumer.rs, got ${JSON.stringify(out.refs)}`,
        );

        // --no-tests excludes #[cfg(test)] references while retaining production references
        const noTestRes = await sb.c80(["refs", "src/shard/mod.rs::WriteEntry", "--no-tests", "--json"]);
        const noTestOut = assertJsonOk(noTestRes, "refs mod.rs::WriteEntry --no-tests");
        assert.strictEqual(canon(noTestOut.file), prepareAbs);
        assert.deepStrictEqual(noTestOut.reexportedFrom, {
          file: modAbs,
          line: writeEntryReexportLine,
        });
        assert.ok(noTestOut.refs.every((r) => !r.isTest), "--no-tests must exclude all test refs");
        assert.ok(
          noTestOut.refs.some((r) => canon(r.file) === consumerAbs),
          "--no-tests must keep non-test consumer refs",
        );

        // Text header includes (re-exported from src/shard/mod.rs:<line>)
        const textRes = await sb.c80(["refs", "src/shard/mod.rs::WriteEntry"]);
        assert.strictEqual(textRes.status, 0, `refs text failed: ${textRes.stderr}`);
        assertShellSafe(textRes.stdout, "refs mod.rs::WriteEntry text");
        const header = textRes.stdout.split(/\r?\n/)[0] || "";
        assert.ok(
          header.includes(`(re-exported from src/shard/mod.rs:${writeEntryReexportLine})`),
          `refs text header missing re-export annotation: ${header}`,
        );
      });

      await t.test("5.2 refs through pub(crate) aliased re-export (cold copy.rs): CopyEffect -> Effect", async () => {
        const res = await sb.c80(["refs", "src/shard/mod.rs::CopyEffect", "--json"]);
        const out = assertJsonOk(res, "refs mod.rs::CopyEffect");

        assert.strictEqual(canon(out.file), copyAbs);
        assert.strictEqual(out.line, effectDefLine);
        assert.deepStrictEqual(out.reexportedFrom, {
          file: modAbs,
          line: copyEffectReexportLine,
        });
        assert.ok(out.definitionWindow && canon(out.definitionWindow.file) === copyAbs);
        assert.ok(
          out.refs.some((r) => canon(r.file) === consumerAbs),
          `expected CopyEffect/Effect reference in src/consumer.rs, got ${JSON.stringify(out.refs)}`,
        );

        const textRes = await sb.c80(["refs", "src/shard/mod.rs::CopyEffect"]);
        assert.strictEqual(textRes.status, 0);
        const header = textRes.stdout.split(/\r?\n/)[0] || "";
        assert.ok(
          header.includes(`(re-exported from src/shard/mod.rs:${copyEffectReexportLine})`),
          `CopyEffect refs header missing re-export annotation: ${header}`,
        );
      });

      await t.test("5.3 refs through module re-export (cold nested/sub.rs): sub::sub_op", async () => {
        const res = await sb.c80(["refs", "src/shard/mod.rs::sub::sub_op", "--json"]);
        const out = assertJsonOk(res, "refs mod.rs::sub::sub_op");

        assert.strictEqual(canon(out.file), subAbs);
        assert.strictEqual(out.line, subOpDefLine);
        assert.deepStrictEqual(out.reexportedFrom, {
          file: modAbs,
          line: subReexportLine,
        });
        assert.ok(out.definitionWindow && canon(out.definitionWindow.file) === subAbs);
        assert.ok(
          out.refs.some((r) => canon(r.file) === consumerAbs),
          `expected sub_op reference in src/consumer.rs, got ${JSON.stringify(out.refs)}`,
        );

        const textRes = await sb.c80(["refs", "src/shard/mod.rs::sub::sub_op"]);
        assert.strictEqual(textRes.status, 0);
        const header = textRes.stdout.split(/\r?\n/)[0] || "";
        assert.ok(
          header.includes(`(re-exported from src/shard/mod.rs:${subReexportLine})`),
          `sub::sub_op refs header missing re-export annotation: ${header}`,
        );
      });

      await t.test("5.4 associated members on re-exported struct: refs WriteEntry::seq and callers WriteEntry::validate", async () => {
        // Associated field via refs
        const fieldRes = await sb.c80(["refs", "src/shard/mod.rs::WriteEntry::seq", "--json"]);
        const fieldOut = assertJsonOk(fieldRes, "refs mod.rs::WriteEntry::seq");
        assert.strictEqual(canon(fieldOut.file), prepareAbs);
        assert.strictEqual(fieldOut.line, seqFieldDefLine);
        assert.deepStrictEqual(fieldOut.reexportedFrom, {
          file: modAbs,
          line: writeEntryReexportLine,
        });
        assert.ok(fieldOut.definitionWindow && canon(fieldOut.definitionWindow.file) === prepareAbs);
        assert.ok(
          fieldOut.refs.some((r) => canon(r.file) === consumerAbs && !r.isTest),
          `expected non-test WriteEntry::seq reference in src/consumer.rs, got ${JSON.stringify(fieldOut.refs)}`,
        );

        // Associated method via callers + --no-tests + text
        const methodRes = await sb.c80(["callers", "src/shard/mod.rs::WriteEntry::validate", "--json"]);
        const methodOut = assertJsonOk(methodRes, "callers mod.rs::WriteEntry::validate");
        assert.strictEqual(canon(methodOut.file), prepareAbs);
        assert.strictEqual(methodOut.line, validateDefLine);
        assert.deepStrictEqual(methodOut.reexportedFrom, {
          file: modAbs,
          line: writeEntryReexportLine,
        });
        assert.ok(
          methodOut.callers.some((c) => canon(c.file) === consumerAbs && c.name === "drive_write" && !c.isTest),
          `expected drive_write caller for WriteEntry::validate, got ${JSON.stringify(methodOut.callers)}`,
        );
        assert.ok(
          methodOut.callers.some((c) => canon(c.file) === consumerAbs && c.isTest),
          `expected test caller for WriteEntry::validate, got ${JSON.stringify(methodOut.callers)}`,
        );

        const methodNoTestRes = await sb.c80([
          "callers",
          "src/shard/mod.rs::WriteEntry::validate",
          "--no-tests",
          "--json",
        ]);
        const methodNoTestOut = assertJsonOk(methodNoTestRes, "callers WriteEntry::validate --no-tests");
        assert.ok(methodNoTestOut.callers.every((c) => !c.isTest), "--no-tests must exclude test callers");
        assert.ok(
          methodNoTestOut.callers.some((c) => c.name === "drive_write"),
          "--no-tests must retain drive_write",
        );

        const methodTextRes = await sb.c80(["callers", "src/shard/mod.rs::WriteEntry::validate"]);
        assert.strictEqual(methodTextRes.status, 0);
        const header = methodTextRes.stdout.split(/\r?\n/)[0] || "";
        assert.ok(
          header.includes(`(re-exported from src/shard/mod.rs:${writeEntryReexportLine})`),
          `WriteEntry::validate callers header missing re-export annotation: ${header}`,
        );
      });

      await t.test("5.5 callers through grouped (admit_writes --usages), aliased (exec_effect), and 2-hop chained (chained_admit) barrels with --no-tests and text headers", async () => {
        // Grouped pub use: admit_writes --usages
        const admitRes = await sb.c80([
          "callers",
          "src/shard/mod.rs::admit_writes",
          "--usages",
          "--json",
        ]);
        const admitOut = assertJsonOk(admitRes, "callers mod.rs::admit_writes --usages");
        assert.strictEqual(canon(admitOut.file), prepareAbs);
        assert.strictEqual(admitOut.line, admitWritesDefLine);
        assert.deepStrictEqual(admitOut.reexportedFrom, {
          file: modAbs,
          line: groupedPrepareReexportLine,
        });
        assert.ok(
          admitOut.callers.some((c) => canon(c.file) === consumerAbs && c.name === "drive_write" && !c.isTest),
          `expected drive_write caller for admit_writes, got ${JSON.stringify(admitOut.callers)}`,
        );
        assert.ok(
          admitOut.callers.some((c) => canon(c.file) === consumerAbs && c.isTest),
          `expected #[cfg(test)] caller for admit_writes, got ${JSON.stringify(admitOut.callers)}`,
        );
        assert.ok(
          Array.isArray(admitOut.usages) && admitOut.usages.some((u) => canon(u.file) === consumerAbs),
          `expected --usages to include src/consumer.rs window, got ${JSON.stringify(admitOut.usages)}`,
        );

        const admitNoTestRes = await sb.c80([
          "callers",
          "src/shard/mod.rs::admit_writes",
          "--no-tests",
          "--json",
        ]);
        const admitNoTestOut = assertJsonOk(admitNoTestRes, "callers admit_writes --no-tests");
        assert.ok(admitNoTestOut.callers.every((c) => !c.isTest), "admit_writes --no-tests must exclude test callers");
        assert.ok(admitNoTestOut.callers.some((c) => c.name === "drive_write"));

        const admitTextRes = await sb.c80(["callers", "src/shard/mod.rs::admit_writes"]);
        assert.strictEqual(admitTextRes.status, 0);
        assertShellSafe(admitTextRes.stdout, "callers mod.rs::admit_writes text");
        assert.ok(
          (admitTextRes.stdout.split(/\r?\n/)[0] || "").includes(
            `(re-exported from src/shard/mod.rs:${groupedPrepareReexportLine})`,
          ),
          `admit_writes callers text header missing re-export annotation: ${admitTextRes.stdout}`,
        );

        // Aliased fn: exec_effect -> copy::run_effect
        const execRes = await sb.c80(["callers", "src/shard/mod.rs::exec_effect", "--json"]);
        const execOut = assertJsonOk(execRes, "callers mod.rs::exec_effect");
        assert.strictEqual(canon(execOut.file), copyAbs);
        assert.strictEqual(execOut.line, runEffectDefLine);
        assert.deepStrictEqual(execOut.reexportedFrom, {
          file: modAbs,
          line: execEffectReexportLine,
        });
        assert.ok(
          execOut.callers.some((c) => canon(c.file) === consumerAbs && c.name === "drive_effects" && !c.isTest),
          `expected drive_effects caller for exec_effect, got ${JSON.stringify(execOut.callers)}`,
        );
        assert.ok(
          execOut.callers.some((c) => canon(c.file) === consumerAbs && c.isTest),
          `expected test caller for exec_effect, got ${JSON.stringify(execOut.callers)}`,
        );

        const execNoTestRes = await sb.c80([
          "callers",
          "src/shard/mod.rs::exec_effect",
          "--no-tests",
          "--json",
        ]);
        const execNoTestOut = assertJsonOk(execNoTestRes, "callers exec_effect --no-tests");
        assert.ok(execNoTestOut.callers.every((c) => !c.isTest));
        assert.ok(execNoTestOut.callers.some((c) => c.name === "drive_effects"));

        const execTextRes = await sb.c80(["callers", "src/shard/mod.rs::exec_effect"]);
        assert.strictEqual(execTextRes.status, 0);
        assert.ok(
          (execTextRes.stdout.split(/\r?\n/)[0] || "").includes(
            `(re-exported from src/shard/mod.rs:${execEffectReexportLine})`,
          ),
          `exec_effect callers header missing re-export annotation: ${execTextRes.stdout}`,
        );

        // 2-hop chained barrel (cold chain_mid.rs): chained_admit -> chain_mid::admit_writes -> prepare::admit_writes
        const chainRes = await sb.c80(["callers", "src/shard/mod.rs::chained_admit", "--json"]);
        const chainOut = assertJsonOk(chainRes, "callers mod.rs::chained_admit");
        assert.strictEqual(canon(chainOut.file), prepareAbs);
        assert.strictEqual(chainOut.line, admitWritesDefLine);
        assert.deepStrictEqual(chainOut.reexportedFrom, {
          file: modAbs,
          line: chainedAdmitReexportLine,
        });
        assert.ok(
          chainOut.callers.some((c) => canon(c.file) === consumerAbs && c.name === "drive_write" && !c.isTest),
          `expected drive_write caller through 2-hop chained_admit, got ${JSON.stringify(chainOut.callers)}`,
        );

        const chainNoTestRes = await sb.c80([
          "callers",
          "src/shard/mod.rs::chained_admit",
          "--no-tests",
          "--json",
        ]);
        const chainNoTestOut = assertJsonOk(chainNoTestRes, "callers chained_admit --no-tests");
        assert.ok(chainNoTestOut.callers.every((c) => !c.isTest));
        assert.ok(chainNoTestOut.callers.some((c) => c.name === "drive_write"));

        const chainTextRes = await sb.c80(["callers", "src/shard/mod.rs::chained_admit"]);
        assert.strictEqual(chainTextRes.status, 0);
        assert.ok(
          (chainTextRes.stdout.split(/\r?\n/)[0] || "").includes(
            `(re-exported from src/shard/mod.rs:${chainedAdmitReexportLine})`,
          ),
          `chained_admit callers header missing re-export annotation: ${chainTextRes.stdout}`,
        );
      });

      await t.test("5.6 callers on uncalled barrel re-export preserves honest provenZero: true and reexportedFrom", async () => {
        const res = await sb.c80(["callers", "src/shard/mod.rs::unused_barrel_fn", "--json"]);
        const out = assertJsonOk(res, "callers mod.rs::unused_barrel_fn");

        assert.strictEqual(canon(out.file), prepareAbs);
        assert.strictEqual(out.line, unusedBarrelDefLine);
        assert.deepStrictEqual(out.callers, []);
        assert.strictEqual(out.blastCount, 0);
        assert.strictEqual(out.provenZero, true);
        assert.deepStrictEqual(out.reexportedFrom, {
          file: modAbs,
          line: groupedPrepareReexportLine,
        });
      });

      await t.test("5.7 ambiguous barrel re-exports refuse honestly with exit 2 ambiguous-symbol in both refs and callers; cycles/missing refuse not-found", async () => {
        // Ambiguous struct re-export in refs
        const ambigRefsRes = await sb.c80(["refs", "src/shard/mod.rs::DupSym", "--json"]);
        const ambigRefsErr = assertJsonError(ambigRefsRes, "ambiguous-symbol", "refs mod.rs::DupSym");
        const refsLines = (ambigRefsErr.details?.candidates || []).map((c) => c.line);
        assert.ok(
          refsLines.includes(ambigALine) && refsLines.includes(ambigBLine),
          `expected ambiguous refs candidates to include L${ambigALine} and L${ambigBLine}, got ${JSON.stringify(ambigRefsErr)}`,
        );

        // Ambiguous fn re-export in callers
        const ambigCallersRes = await sb.c80(["callers", "src/shard/mod.rs::dup_fn", "--json"]);
        const ambigCallersErr = assertJsonError(ambigCallersRes, "ambiguous-symbol", "callers mod.rs::dup_fn");
        const callerLines = (ambigCallersErr.details?.candidates || []).map((c) => c.line);
        assert.ok(
          callerLines.includes(ambigALine) && callerLines.includes(ambigBLine),
          `expected ambiguous callers candidates to include L${ambigALine} and L${ambigBLine}, got ${JSON.stringify(ambigCallersErr)}`,
        );

        // Cycle termination and missing symbol honesty
        const cycleRefsRes = await sb.c80(["refs", "src/shard/cycle_a.rs::Ghost", "--json"]);
        assertJsonError(cycleRefsRes, "not-found", "refs cycle_a.rs::Ghost");

        const cycleCallersRes = await sb.c80(["callers", "src/shard/cycle_a.rs::Ghost", "--json"]);
        assertJsonError(cycleCallersRes, "not-found", "callers cycle_a.rs::Ghost");

        const missingRefsRes = await sb.c80(["refs", "src/shard/mod.rs::DoesNotExist", "--json"]);
        assertJsonError(missingRefsRes, "not-found", "refs mod.rs::DoesNotExist");

        const missingCallersRes = await sb.c80(["callers", "src/shard/mod.rs::does_not_exist", "--json"]);
        assertJsonError(missingCallersRes, "not-found", "callers mod.rs::does_not_exist");
      });
    } finally {
      await stopAndCleanSandbox(sb);
    }
  },
);
