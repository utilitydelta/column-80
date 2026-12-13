"use strict";

// Blind Oracle contract tests for session-v92 Phase 1 (`c80` v0.7.0):
//   Section 1:  Rust `impl`-block addressing in `c80 body` (inherent, lifetime,
//               generic, specialization, trait `for`, module-scoped, duplicates,
//               `#[cfg]` variants, non-`impl` generic tolerance, bare workspace
//               `impl` targets, and callers/refs guardrails).
//   Section 2:  Contiguous line-centered slicing on `c80 body <file>:<line>`
//               under `--budget` and `--max-lines` (TS + Rust, `--raw` & exact
//               line-number honesty, preamble, tiny budget, `--context`, and
//               unclipped/near-top invariance).
//   Section 4:  Kind-tagged `ambiguous-symbol` candidates (`[field]`/`[method]`
//               in Rust, bare workspace & same-file TS collisions, 150-way
//               shell-safe byte ceiling).
//   Section 6A: `P3c-F1` mixed `c80 body` batch headroom sizing (7.1 KB + 150-way
//               ambiguous, and two 5 KB + 150-way ambiguous).
//   Section 6B: `P3c-F2` case-insensitive `SKIP_DIRS` for PascalCase `Fixtures/`
//               and `TestData/` containing broken `Cargo.toml`.
//   Section 6C: `c80d` version-mismatch auto-restart (stale `"0.5.0"` and
//               pre-`0.7.0` version-less mock Unix-socket daemons, strict
//               non-spawning `status`/`stats`, automatic `stop` + respawn).
//
// Strictly black-box against `node dist/c80.cjs` and the frozen CLI/wire
// contract in `session-v92/goal.md`. Zero `src/` or `bundleCore` imports.
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p1-oracle.test.cjs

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

function getCurrentCliVersion() {
  const res = spawnSync(process.execPath, [C80_BIN, "--version"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.strictEqual(
    res.status,
    0,
    `c80 --version failed (${res.status}): ${res.stderr}`,
  );
  const version = (res.stdout || "").trim().split(/\r?\n/)[0]?.trim() || "";
  assert.match(version, /^\d+\.\d+\.\d+/, `unexpected c80 --version output: ${JSON.stringify(res.stdout)}`);
  return version;
}

const CURRENT_CLI_VERSION = getCurrentCliVersion();

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated C80_RUNTIME_DIR, zombie-aware PID checks,
// zero orphan c80d / child LSP / mock daemon processes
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

  // BFS descendants of tracked daemon PIDs.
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

function createSandbox(prefix, files, opts = {}) {
  const { initGit = true, linkTs = false, envExtra = {} } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v92-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (files && Object.keys(files).length > 0) writeFiles(ws, files);
  if (linkTs) linkTypeScript(ws);

  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    extraRoots: [],
    envExtra,
    daemonPids: new Set(),
    childPids: new Set(),
    mockPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      const res = await runC80(args, {
        cwd: callOpts.cwd || sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: { ...sb.envExtra, ...(callOpts.envExtra || {}) },
        timeoutMs: callOpts.timeoutMs || 120000,
      });
      return res;
    },
    async cleanup() {
      if (sb.cleaned) return;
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
        // Reap any mock helper processes tracked by this sandbox.
        for (const pid of sb.mockPids) {
          if (isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // ignore
            }
          }
        }
        // Wait for daemon and LSP children to exit cleanly after `c80 stop`.
        const allTracked = new Set([...sb.daemonPids, ...sb.childPids, ...sb.mockPids]);
        let survivors = await waitPidsExit(allTracked, 5000);
        // Also check ps for any process still referencing sb.runtimeDir.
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
    },
  };

  activeSandboxes.add(sb);
  return sb;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    try {
      await sb.cleanup();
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
// Text / disk / line-number verification helpers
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

function verifyNumberedTextMatchesDisk(stdout, diskLines, expectedStart, expectedEnd, label) {
  const lines = stdout.replace(/\r\n/g, "\n").split("\n");
  const numbered = [];
  for (const line of lines) {
    const m = line.match(/^\s*(\d+) \| (.*)$/);
    if (m) {
      numbered.push({ ln: Number(m[1]), text: m[2] });
    }
  }
  assert.ok(numbered.length > 0, `${label}: expected numbered code lines in text output:\n${stdout}`);
  if (expectedStart !== undefined) {
    assert.strictEqual(
      numbered[0].ln,
      expectedStart,
      `${label}: first numbered line expected ${expectedStart}, got ${numbered[0].ln}`,
    );
  }
  if (expectedEnd !== undefined) {
    assert.strictEqual(
      numbered[numbered.length - 1].ln,
      expectedEnd,
      `${label}: last numbered line expected ${expectedEnd}, got ${numbered[numbered.length - 1].ln}`,
    );
  }
  for (let i = 0; i < numbered.length; i += 1) {
    const expectedLn = numbered[0].ln + i;
    assert.strictEqual(
      numbered[i].ln,
      expectedLn,
      `${label}: non-contiguous line number at index ${i}: expected ${expectedLn}, got ${numbered[i].ln}`,
    );
    assert.strictEqual(
      numbered[i].text,
      diskLines[expectedLn - 1],
      `${label}: numbered line ${expectedLn} does not match disk verbatim`,
    );
  }
  return { startLine: numbered[0].ln, endLine: numbered[numbered.length - 1].ln };
}

function verifyRawTextMatchesDisk(rawStdout, diskLines, targetLine, label) {
  const rawLines = rawStdout.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  assert.ok(rawLines.length >= 2, `${label}: expected header + raw body lines, got:\n${rawStdout}`);

  const header = rawLines[0];
  const m = header.match(/in\s+[^\s:]+:(\d+)-(\d+)/);
  assert.ok(m, `${label}: could not parse <start>-<end> from --raw header: ${JSON.stringify(header)}`);
  const startLine = Number(m[1]);
  const endLine = Number(m[2]);

  assert.ok(
    startLine <= targetLine && targetLine <= endLine,
    `${label}: --raw range ${startLine}-${endLine} does not include targetLine ${targetLine}`,
  );

  let bodyStartIdx = 1;
  // Optional preamble line outside the code block (never injected inside code lines).
  if (rawLines[bodyStartIdx] && rawLines[bodyStartIdx].startsWith("... (lines omitted above;")) {
    bodyStartIdx += 1;
  }
  let bodyEndIdx = rawLines.length;
  // Optional trailing truncation footer.
  if (bodyEndIdx > bodyStartIdx && rawLines[bodyEndIdx - 1].startsWith("... (truncated")) {
    bodyEndIdx -= 1;
  }

  const codeLines = rawLines.slice(bodyStartIdx, bodyEndIdx);
  const expected = diskLines.slice(startLine - 1, endLine);
  assert.deepStrictEqual(
    codeLines,
    expected,
    `${label}: --raw code lines must equal exact contiguous verbatim disk lines ${startLine}-${endLine} with zero synthetic comments`,
  );
  return { startLine, endLine };
}

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function buildRustPhase1Files() {
  const cargoToml = [
    "[package]",
    'name = "v92_p1_fixture"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
  ].join("\n");

  const libRs = [
    "pub mod tape;",
    "pub mod scoped;",
    "pub mod response_head;",
    "pub mod seam_ledger;",
    "pub mod generics;",
    "pub mod traits;",
    "pub mod duplicate;",
    "pub mod cfg_impl;",
    "pub mod cross_a;",
    "pub mod cross_b;",
    "pub mod large;",
    "",
  ].join("\n");

  const tapeRs = [
    "pub struct Tape {",
    "    pub events: Vec<u32>,",
    "}",
    "",
    "impl Tape {",
    "    pub fn new() -> Self {",
    "        Self { events: Vec::new() }",
    "    }",
    "",
    "    pub fn push(&mut self, event: u32) {",
    "        self.events.push(event);",
    "    }",
    "}",
    "",
  ].join("\n");

  const scopedRs = [
    "pub struct PlainScoped {",
    "    pub outer_v: u32,",
    "}",
    "",
    "impl PlainScoped {",
    "    pub fn outer_val(&self) -> u32 {",
    "        self.outer_v",
    "    }",
    "}",
    "",
    "pub mod inner_plain {",
    "    pub struct PlainScoped {",
    "        pub inner_v: u32,",
    "    }",
    "",
    "    impl PlainScoped {",
    "        pub fn inner_val(&self) -> u32 {",
    "            self.inner_v",
    "        }",
    "    }",
    "}",
    "",
    "pub struct ScopedTape<'a> {",
    "    pub outer_slice: &'a [u8],",
    "}",
    "",
    "impl<'a> ScopedTape<'a> {",
    "    pub fn outer_len(&self) -> usize {",
    "        self.outer_slice.len()",
    "    }",
    "}",
    "",
    "pub mod inner {",
    "    pub struct ScopedTape<'a> {",
    "        pub nested_slice: &'a [u8],",
    "    }",
    "",
    "    impl<'a> ScopedTape<'a> {",
    "        pub fn nested_len(&self) -> usize {",
    "            self.nested_slice.len()",
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");

  const responseHeadRs = [
    "pub struct ResponseHead<'a> {",
    "    pub raw: &'a [u8],",
    "    pub head_length: usize,",
    "}",
    "",
    "impl<'a> ResponseHead<'a> {",
    "    pub fn head_length(&self) -> usize {",
    "        self.head_length",
    "    }",
    "",
    "    pub fn as_bytes(&self) -> &'a [u8] {",
    "        self.raw",
    "    }",
    "}",
    "",
    "pub fn inspect_head(h: &ResponseHead<'_>) -> usize {",
    "    h.head_length + h.head_length()",
    "}",
    "",
  ].join("\n");

  const seamLedgerRs = [
    "pub struct SeamLedger<T> {",
    "    pub entries: Vec<T>,",
    "}",
    "",
    "impl<T> SeamLedger<T> {",
    "    pub fn new() -> Self {",
    "        Self { entries: Vec::new() }",
    "    }",
    "",
    "    pub fn record(&mut self, item: T) {",
    "        self.entries.push(item);",
    "    }",
    "}",
    "",
  ].join("\n");

  const genericsRs = [
    "pub struct Boxed<T>(pub T);",
    "",
    "impl Boxed<u8> {",
    "    pub fn as_byte(&self) -> u8 {",
    "        self.0",
    "    }",
    "}",
    "",
    "impl Boxed<String> {",
    "    pub fn as_text(&self) -> &str {",
    "        &self.0",
    "    }",
    "}",
    "",
  ].join("\n");

  const traitsRs = [
    "use std::fmt;",
    "",
    "pub struct Run {",
    "    pub id: u64,",
    "}",
    "",
    "impl Drop for Run {",
    "    fn drop(&mut self) {",
    "        let _ = self.id;",
    "    }",
    "}",
    "",
    "pub trait RxBuf {}",
    "",
    "pub trait AsyncWrite {",
    "    fn poll_flush_bytes(&mut self) -> usize;",
    "}",
    "",
    "pub struct TcpStream<B> {",
    "    pub buf: B,",
    "}",
    "",
    "impl<B: RxBuf + Unpin> AsyncWrite for TcpStream<B> {",
    "    fn poll_flush_bytes(&mut self) -> usize {",
    "        42",
    "    }",
    "}",
    "",
    "pub struct Item {",
    "    pub code: u32,",
    "}",
    "",
    "impl fmt::Display for Item {",
    "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
    '        write!(f, "item:{}", self.code)',
    "    }",
    "}",
    "",
  ].join("\n");

  const duplicateRs = [
    "pub struct Multi {",
    "    pub left: u32,",
    "    pub right: u32,",
    "}",
    "",
    "impl Multi {",
    "    pub fn left_val(&self) -> u32 {",
    "        self.left",
    "    }",
    "}",
    "",
    "impl Multi {",
    "    pub fn right_val(&self) -> u32 {",
    "        self.right",
    "    }",
    "}",
    "",
  ].join("\n");

  const cfgImplRs = [
    "pub struct CfgTarget;",
    "",
    "#[cfg(unix)]",
    "impl CfgTarget {",
    "    pub fn flavor(&self) -> &'static str {",
    '        "unix"',
    "    }",
    "}",
    "",
    "#[cfg(not(unix))]",
    "impl CfgTarget {",
    "    pub fn flavor(&self) -> &'static str {",
    '        "non-unix"',
    "    }",
    "}",
    "",
    "pub struct CfgGeneric<T>(pub T);",
    "",
    "#[cfg(unix)]",
    "impl<T> CfgGeneric<T> {",
    "    pub fn tag(&self) -> &'static str {",
    '        "unix-generic"',
    "    }",
    "}",
    "",
    "#[cfg(not(unix))]",
    "impl<T> CfgGeneric<T> {",
    "    pub fn tag(&self) -> &'static str {",
    '        "non-unix-generic"',
    "    }",
    "}",
    "",
  ].join("\n");

  const crossARs = [
    "pub struct SharedImpl;",
    "",
    "impl SharedImpl {",
    "    pub fn origin_a(&self) -> u8 {",
    "        1",
    "    }",
    "}",
    "",
  ].join("\n");

  const crossBRs = [
    "pub struct SharedImpl;",
    "",
    "impl SharedImpl {",
    "    pub fn origin_b(&self) -> u8 {",
    "        2",
    "    }",
    "}",
    "",
  ].join("\n");

  // ~180L large Rust function (> 12 KB so default --budget 2200 also truncates).
  const largeLines = [
    "/// Large Rust function for Section 2 line-centered slicing.",
    "pub fn settle_large_batch(seed: u64) -> u64 {",
    "    let mut acc: u64 = seed.wrapping_add(1);",
  ];
  for (let i = 1; i <= 176; i += 1) {
    const tag = i === 135 ? "RUST_ANCHOR_135" : `rust_step_${String(i).padStart(3, "0")}`;
    largeLines.push(
      `    acc = acc.wrapping_add(seed.wrapping_mul(${i}) ^ 0x9e37); // ${tag} padding_bytes_for_budget`,
    );
  }
  largeLines.push("    acc");
  largeLines.push("}");
  largeLines.push("");
  largeLines.push("pub fn tiny_rust_helper(x: u64) -> u64 {");
  largeLines.push("    x.wrapping_add(7)");
  largeLines.push("}");
  largeLines.push("");

  return {
    "Cargo.toml": cargoToml,
    "src/lib.rs": libRs,
    "src/tape.rs": tapeRs,
    "src/scoped.rs": scopedRs,
    "src/response_head.rs": responseHeadRs,
    "src/seam_ledger.rs": seamLedgerRs,
    "src/generics.rs": genericsRs,
    "src/traits.rs": traitsRs,
    "src/duplicate.rs": duplicateRs,
    "src/cfg_impl.rs": cfgImplRs,
    "src/cross_a.rs": crossARs,
    "src/cross_b.rs": crossBRs,
    "src/large.rs": largeLines.join("\n"),
  };
}

function buildLargeTsFile() {
  // ~260L large TS function (> 18 KB so default --budget 2200 also truncates).
  const lines = [
    "export const TS_MODULE_SEED = 17;",
    "",
    "// Large TypeScript function for Section 2 line-centered slicing.",
    "export function processLargePipeline(input: number): number {",
    "  let acc = input + TS_MODULE_SEED;",
  ];
  for (let i = 1; i <= 254; i += 1) {
    const tag = i === 190 ? "TS_ANCHOR_190" : `ts_step_${String(i).padStart(3, "0")}`;
    lines.push(
      `  acc = (acc + (input * ${i})) % 1000003; // ${tag} padding_for_default_budget_truncation`,
    );
  }
  lines.push("  return acc;");
  lines.push("}");
  lines.push("");
  lines.push("export function tinyTsHelper(v: number): number {");
  lines.push("  return v * 2;");
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

function buildFillerTsFunction(fnName, targetBytes) {
  const lines = [`export function ${fnName}(seed: number): number {`, "  let acc = seed;"];
  let idx = 1;
  while (Buffer.byteLength(lines.join("\n"), "utf8") < targetBytes - 60) {
    lines.push(
      `  acc = (acc + seed + ${idx}) % 9973; // ${fnName}_line_${String(idx).padStart(3, "0")} filler_padding`,
    );
    idx += 1;
  }
  lines.push("  return acc;");
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Mock stale Unix-socket daemon helper for Section 6C
// ---------------------------------------------------------------------------

function spawnMockStaleDaemon({ socketPath, logPath, versionMode }) {
  // Runs in an isolated child process so its own process.pid is returned in
  // `ping` and `status`, and closing/unlinking on `stop` never affects the test
  // runner process even if stopDaemon signals or waits on pid exit.
  const serverScript = `
    const fs = require("node:fs");
    const net = require("node:net");

    const socketPath = process.env.MOCK_SOCK;
    const logPath = process.env.MOCK_LOG;
    const versionMode = process.env.MOCK_VERSION_MODE;

    function logMethod(method) {
      fs.appendFileSync(logPath, method + "\\n", "utf8");
    }

    const pingResult = versionMode === "omit"
      ? { pong: true, pid: process.pid, uptimeMs: 5 }
      : { pong: true, pid: process.pid, uptimeMs: 5, version: versionMode };

    const statusResult = versionMode === "omit"
      ? { running: true, pid: process.pid, socketPath, uptimeMs: 5, extractors: [] }
      : { running: true, pid: process.pid, socketPath, uptimeMs: 5, version: versionMode, extractors: [] };

    const srv = net.createServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        buf += chunk;
        while (buf.includes("\\n")) {
          const idx = buf.indexOf("\\n");
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          let req;
          try { req = JSON.parse(line); } catch { conn.end(); return; }
          logMethod(req.method || "unknown");
          if (req.method === "ping") {
            conn.write(JSON.stringify({ id: req.id, ok: true, result: pingResult }) + "\\n");
          } else if (req.method === "status") {
            conn.write(JSON.stringify({ id: req.id, ok: true, result: statusResult }) + "\\n");
          } else if (req.method === "stats") {
            conn.write(JSON.stringify({ id: req.id, ok: true, result: { totalCalls: 0, byCommand: {}, byActor: {}, recent: [] } }) + "\\n");
          } else if (req.method === "stop") {
            conn.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n", () => {
              conn.end();
              srv.close(() => {
                try { fs.unlinkSync(socketPath); } catch {}
                process.exit(0);
              });
              try { fs.unlinkSync(socketPath); } catch {}
              setTimeout(() => process.exit(0), 50).unref();
            });
          } else {
            // Reply immediately with a clear error so pre-0.7.0 clients fail fast instead of hanging.
            conn.write(JSON.stringify({
              id: req.id,
              ok: false,
              error: { code: "stale-mock-daemon", message: "stale mock daemon received non-lifecycle RPC: " + req.method },
            }) + "\\n");
          }
        }
      });
    });

    try { fs.unlinkSync(socketPath); } catch {}
    srv.listen(socketPath, () => {
      process.stdout.write("READY:" + process.pid + "\\n");
    });
    process.on("SIGTERM", () => {
      try { fs.unlinkSync(socketPath); } catch {}
      process.exit(0);
    });
  `;

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", serverScript], {
      env: {
        ...process.env,
        MOCK_SOCK: socketPath,
        MOCK_LOG: logPath,
        MOCK_VERSION_MODE: versionMode,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackedPids.add(child.pid);

    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`mock daemon did not become ready: stderr=${err}`));
    }, 10000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      out += d;
      if (!settled && out.includes("READY:")) {
        settled = true;
        clearTimeout(timer);
        resolve({ pid: child.pid, child });
      }
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`mock daemon exited prematurely (${code}): ${err}`));
      }
    });
  });
}

function readLoggedMethods(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ===========================================================================
// SUITE 1: Section 1 — Rust `impl`-Block Addressing in `c80 body`
//          + Rust Section 2 (line-centered slicing)
//          + Rust Section 4 (`[field]` vs `[method]` ambiguity)
// ===========================================================================

test(
  "Section 1 + Rust Sections 2 & 4: Rust impl addressing, line-centered slicing, and field/method ambiguity",
  { skip: !HAS_RUST },
  async (t) => {
    const files = buildRustPhase1Files();
    const sb = createSandbox("rs-p1", files);

    try {
      // Warm rust-analyzer once so all subtests run fast on a single live daemon.
      const warm = await sb.c80(["warm", "--root", sb.ws, "--lang", "rs", "--json"]);
      assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout}\n${warm.stderr}`);

      // --- Section 1.1: Inherent simple impl + bare struct preservation ---
      await t.test("Section 1: inherent simple impl ('impl Tape') preserves bare struct Tape", async () => {
        const disk = readDiskLines(path.join(sb.ws, "src/tape.rs"));
        const structLine = lineOf(files["src/tape.rs"], /^pub struct Tape \{/);
        const implStart = lineOf(files["src/tape.rs"], /^impl Tape \{/);

        const implRes = await sb.c80(["body", "src/tape.rs::impl Tape", "--root", sb.ws, "--json"]);
        assert.strictEqual(implRes.status, 0, `impl Tape failed: ${implRes.stdout}\n${implRes.stderr}`);
        assert.strictEqual(implRes.json.ok, true);
        assert.strictEqual(implRes.json.result.kind, "impl");
        assert.strictEqual(implRes.json.result.startLine, implStart);
        assert.strictEqual(implRes.json.result.defLine, implStart);
        assert.ok(implRes.json.result.body.includes("pub fn push"), "expected top-level impl Tape body");
        assert.ok(!implRes.json.result.body.includes("nested_len"), "must not return nested inner::impl Tape");
        verifyBodyJsonMatchesDisk(implRes.json.result, disk, "impl Tape");

        // Bare file.rs::Tape MUST still resolve struct Tape (not merged with impl).
        const structRes = await sb.c80(["body", "src/tape.rs::Tape", "--root", sb.ws, "--json"]);
        assert.strictEqual(structRes.status, 0, `bare Tape failed: ${structRes.stdout}`);
        assert.strictEqual(structRes.json.result.kind, "struct");
        assert.strictEqual(structRes.json.result.startLine, structLine);
        assert.ok(structRes.json.result.body.includes("pub events: Vec<u32>"));
        assert.ok(!structRes.json.result.body.includes("pub fn push"));
      });

      // --- Section 1.2: Lifetime & generic inherent impls + non-impl generic type tolerance ---
      await t.test("Section 1: lifetime & generic inherent impls (all spellings) and ResponseHead<'a> struct tolerance", async () => {
        const rhDisk = readDiskLines(path.join(sb.ws, "src/response_head.rs"));
        const rhStructLine = lineOf(files["src/response_head.rs"], /^pub struct ResponseHead<'a>/);
        const rhImplLine = lineOf(files["src/response_head.rs"], /^impl<'a> ResponseHead<'a>/);

        for (const spec of [
          "src/response_head.rs::impl ResponseHead",
          "src/response_head.rs::impl<'a> ResponseHead<'a>",
          "src/response_head.rs::impl ResponseHead<'a>",
        ]) {
          const res = await sb.c80(["body", spec, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${spec} failed: ${res.stdout}\n${res.stderr}`);
          assert.strictEqual(res.json.ok, true);
          assert.strictEqual(res.json.result.kind, "impl", `${spec}: expected kind impl`);
          assert.strictEqual(res.json.result.startLine, rhImplLine, `${spec}: expected startLine ${rhImplLine}`);
          assert.ok(res.json.result.body.includes("pub fn as_bytes"));
          verifyBodyJsonMatchesDisk(res.json.result, rhDisk, spec);
        }

        // Non-impl Rust generic type tolerance: ResponseHead<'a> -> struct ResponseHead<'a>
        const genericStruct = await sb.c80([
          "body",
          "src/response_head.rs::ResponseHead<'a>",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(
          genericStruct.status,
          0,
          `ResponseHead<'a> failed: ${genericStruct.stdout}\n${genericStruct.stderr}`,
        );
        assert.strictEqual(genericStruct.json.ok, true);
        assert.strictEqual(genericStruct.json.result.kind, "struct");
        assert.strictEqual(genericStruct.json.result.startLine, rhStructLine);
        assert.ok(genericStruct.json.result.body.includes("pub head_length: usize"));

        // Generic inherent impl: SeamLedger<T> (all 3 spellings)
        const slDisk = readDiskLines(path.join(sb.ws, "src/seam_ledger.rs"));
        const slImplLine = lineOf(files["src/seam_ledger.rs"], /^impl<T> SeamLedger<T>/);
        for (const spec of [
          "src/seam_ledger.rs::impl SeamLedger",
          "src/seam_ledger.rs::impl<T> SeamLedger<T>",
          "src/seam_ledger.rs::impl SeamLedger<T>",
        ]) {
          const res = await sb.c80(["body", spec, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${spec} failed: ${res.stdout}\n${res.stderr}`);
          assert.strictEqual(res.json.ok, true);
          assert.strictEqual(res.json.result.kind, "impl", `${spec}: expected kind impl`);
          assert.strictEqual(res.json.result.startLine, slImplLine, `${spec}: expected startLine ${slImplLine}`);
          assert.ok(res.json.result.body.includes("pub fn record"));
          verifyBodyJsonMatchesDisk(res.json.result, slDisk, spec);
        }
      });

      // --- Section 1.3: Generic specialization & erased ambiguity ---
      await t.test("Section 1: generic specialization (Boxed<u8> vs Boxed<String>) and erased refusal", async () => {
        const disk = readDiskLines(path.join(sb.ws, "src/generics.rs"));
        const u8Line = lineOf(files["src/generics.rs"], /^impl Boxed<u8>/);
        const strLine = lineOf(files["src/generics.rs"], /^impl Boxed<String>/);

        const rU8 = await sb.c80(["body", "src/generics.rs::impl Boxed<u8>", "--root", sb.ws, "--json"]);
        assert.strictEqual(rU8.status, 0, `impl Boxed<u8> failed: ${rU8.stdout}`);
        assert.strictEqual(rU8.json.result.kind, "impl");
        assert.strictEqual(rU8.json.result.startLine, u8Line);
        assert.ok(rU8.json.result.body.includes("as_byte"));
        verifyBodyJsonMatchesDisk(rU8.json.result, disk, "impl Boxed<u8>");

        const rStr = await sb.c80(["body", "src/generics.rs::impl Boxed<String>", "--root", sb.ws, "--json"]);
        assert.strictEqual(rStr.status, 0, `impl Boxed<String> failed: ${rStr.stdout}`);
        assert.strictEqual(rStr.json.result.kind, "impl");
        assert.strictEqual(rStr.json.result.startLine, strLine);
        assert.ok(rStr.json.result.body.includes("as_text"));
        verifyBodyJsonMatchesDisk(rStr.json.result, disk, "impl Boxed<String>");

        // Erased query must refuse exit 2 (ambiguous-symbol) with distinct candidate labels.
        const rErased = await sb.c80(["body", "src/generics.rs::impl Boxed", "--root", sb.ws, "--json"]);
        assert.strictEqual(rErased.status, 2, `erased impl Boxed should exit 2, got ${rErased.status}: ${rErased.stdout}`);
        assert.strictEqual(rErased.json.ok, false);
        assert.strictEqual(rErased.json.error.code, "ambiguous-symbol");
        const cands = rErased.json.error.details?.candidates || [];
        assert.strictEqual(cands.length, 2, `expected 2 candidates, got ${JSON.stringify(cands)}`);
        const labels = new Set(cands.map((c) => c.label));
        assert.strictEqual(labels.size, 2, `expected distinct candidate labels for Boxed<u8> vs Boxed<String>, got ${JSON.stringify(cands)}`);
        for (const c of cands) {
          assert.strictEqual(c.kind, "impl", `candidate missing kind "impl": ${JSON.stringify(c)}`);
        }
        const labelArr = [...labels].join(" ");
        assert.ok(labelArr.includes("Boxed<u8>") && labelArr.includes("Boxed<String>"), `labels must distinguish Boxed<u8> and Boxed<String>: ${labelArr}`);
      });

      // --- Section 1.4: Trait impls + inherent/trait isolation ---
      await t.test("Section 1: trait impls (Drop, AsyncWrite, fmt::Display) and inherent/trait isolation", async () => {
        const disk = readDiskLines(path.join(sb.ws, "src/traits.rs"));
        const dropLine = lineOf(files["src/traits.rs"], /^impl Drop for Run/);
        const awLine = lineOf(files["src/traits.rs"], /^impl<B: RxBuf \+ Unpin> AsyncWrite for TcpStream<B>/);
        const dispLine = lineOf(files["src/traits.rs"], /^impl fmt::Display for Item/);

        for (const spec of ["src/traits.rs::impl Drop for Run", "src/traits.rs::Drop for Run"]) {
          const res = await sb.c80(["body", spec, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${spec} failed: ${res.stdout}\n${res.stderr}`);
          assert.strictEqual(res.json.result.kind, "impl");
          assert.strictEqual(res.json.result.startLine, dropLine);
          verifyBodyJsonMatchesDisk(res.json.result, disk, spec);
        }

        for (const spec of [
          "src/traits.rs::impl AsyncWrite for TcpStream",
          "src/traits.rs::AsyncWrite for TcpStream<B>",
          "src/traits.rs::impl<B: RxBuf + Unpin> AsyncWrite for TcpStream<B>",
        ]) {
          const res = await sb.c80(["body", spec, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${spec} failed: ${res.stdout}\n${res.stderr}`);
          assert.strictEqual(res.json.result.kind, "impl");
          assert.strictEqual(res.json.result.startLine, awLine);
          assert.ok(res.json.result.body.includes("poll_flush_bytes"));
          verifyBodyJsonMatchesDisk(res.json.result, disk, spec);
        }

        const dispRes = await sb.c80(["body", "src/traits.rs::Display for Item", "--root", sb.ws, "--json"]);
        assert.strictEqual(dispRes.status, 0, `Display for Item failed: ${dispRes.stdout}\n${dispRes.stderr}`);
        assert.strictEqual(dispRes.json.result.kind, "impl");
        assert.strictEqual(dispRes.json.result.startLine, dispLine);
        verifyBodyJsonMatchesDisk(dispRes.json.result, disk, "Display for Item");

        // Negative: inherent 'impl Run' MUST NOT falsely match 'impl Drop for Run'.
        const inherentMiss = await sb.c80(["body", "src/traits.rs::impl Run", "--root", sb.ws, "--json"]);
        assert.strictEqual(
          inherentMiss.status,
          2,
          `impl Run without inherent impl should exit 2, got ${inherentMiss.status}: ${inherentMiss.stdout}`,
        );
        assert.strictEqual(inherentMiss.json.ok, false);
        assert.strictEqual(inherentMiss.json.error.code, "not-found");
      });

      // --- Section 1.5: Module-scoped impls alongside top-level impls ---
      await t.test("Section 1: module-scoped impls ('inner::impl ...') cleanly separated from top-level impls", async () => {
        const disk = readDiskLines(path.join(sb.ws, "src/scoped.rs"));
        const outerPlainLine = lineOf(files["src/scoped.rs"], /^impl PlainScoped \{/);
        const innerPlainLine = lineOf(files["src/scoped.rs"], /^\s+impl PlainScoped \{/);
        const outerGenericLine = lineOf(files["src/scoped.rs"], /^impl<'a> ScopedTape<'a> \{/);
        const innerGenericLine = lineOf(files["src/scoped.rs"], /^\s+impl<'a> ScopedTape<'a> \{/);

        // Top-level PlainScoped impl must resolve top-level ONLY (not collide with inner_plain).
        const outerPlain = await sb.c80(["body", "src/scoped.rs::impl PlainScoped", "--root", sb.ws, "--json"]);
        assert.strictEqual(outerPlain.status, 0, `top-level impl PlainScoped failed: ${outerPlain.stdout}\n${outerPlain.stderr}`);
        assert.strictEqual(outerPlain.json.result.kind, "impl");
        assert.strictEqual(outerPlain.json.result.startLine, outerPlainLine);
        assert.ok(outerPlain.json.result.body.includes("outer_val") && !outerPlain.json.result.body.includes("inner_val"));
        verifyBodyJsonMatchesDisk(outerPlain.json.result, disk, "impl PlainScoped");

        const innerPlain = await sb.c80(["body", "src/scoped.rs::inner_plain::impl PlainScoped", "--root", sb.ws, "--json"]);
        assert.strictEqual(innerPlain.status, 0, `inner_plain::impl PlainScoped failed: ${innerPlain.stdout}\n${innerPlain.stderr}`);
        assert.strictEqual(innerPlain.json.result.kind, "impl");
        assert.strictEqual(innerPlain.json.result.startLine, innerPlainLine);
        assert.ok(innerPlain.json.result.body.includes("inner_val") && !innerPlain.json.result.body.includes("outer_val"));
        verifyBodyJsonMatchesDisk(innerPlain.json.result, disk, "inner_plain::impl PlainScoped");

        // Generic/lifetime top-level vs nested mod inner impls.
        const outerGen = await sb.c80(["body", "src/scoped.rs::impl ScopedTape", "--root", sb.ws, "--json"]);
        assert.strictEqual(outerGen.status, 0, `top-level impl ScopedTape failed: ${outerGen.stdout}\n${outerGen.stderr}`);
        assert.strictEqual(outerGen.json.result.kind, "impl");
        assert.strictEqual(outerGen.json.result.startLine, outerGenericLine);
        assert.ok(outerGen.json.result.body.includes("outer_len") && !outerGen.json.result.body.includes("nested_len"));
        verifyBodyJsonMatchesDisk(outerGen.json.result, disk, "impl ScopedTape");

        for (const spec of [
          "src/scoped.rs::inner::impl ScopedTape",
          "src/scoped.rs::inner::impl<'a> ScopedTape<'a>",
        ]) {
          const innerGen = await sb.c80(["body", spec, "--root", sb.ws, "--json"]);
          assert.strictEqual(innerGen.status, 0, `${spec} failed: ${innerGen.stdout}\n${innerGen.stderr}`);
          assert.strictEqual(innerGen.json.result.kind, "impl");
          assert.strictEqual(innerGen.json.result.startLine, innerGenericLine);
          assert.ok(innerGen.json.result.body.includes("nested_len") && !innerGen.json.result.body.includes("outer_len"));
          verifyBodyJsonMatchesDisk(innerGen.json.result, disk, spec);
        }
      });

      // --- Section 1.6: Duplicate inherent impls + file:line disambiguation ---
      await t.test("Section 1: duplicate inherent impls refuse ambiguous-symbol with [impl] and file:line hint", async () => {
        const lines = files["src/duplicate.rs"].split("\n");
        const implLines = [];
        lines.forEach((l, idx) => {
          if (/^impl Multi \{/.test(l)) implLines.push(idx + 1);
        });
        assert.strictEqual(implLines.length, 2, "fixture bug: expected 2 impl Multi blocks");
        const [firstLine, secondLine] = implLines;

        const dupJson = await sb.c80(["body", "src/duplicate.rs::impl Multi", "--root", sb.ws, "--json"]);
        assert.strictEqual(dupJson.status, 2, `duplicate impl Multi should exit 2: ${dupJson.stdout}`);
        assert.strictEqual(dupJson.json.ok, false);
        assert.strictEqual(dupJson.json.error.code, "ambiguous-symbol");
        const cands = dupJson.json.error.details?.candidates || [];
        assert.strictEqual(cands.length, 2, `expected 2 candidates: ${JSON.stringify(cands)}`);
        assert.deepStrictEqual(
          cands.map((c) => c.line).sort((a, b) => a - b),
          [firstLine, secondLine],
        );
        for (const c of cands) {
          assert.strictEqual(c.kind, "impl", `expected kind "impl" on candidate: ${JSON.stringify(c)}`);
        }
        assert.ok(
          dupJson.json.error.message.includes("[impl]"),
          `expected [impl] tag in message: ${dupJson.json.error.message}`,
        );
        assert.ok(
          dupJson.json.error.message.includes("; re-run with <file>:<line>"),
          `expected '; re-run with <file>:<line>' hint in message: ${dupJson.json.error.message}`,
        );

        // Text mode also displays [impl], both lines, and re-run hint.
        const dupText = await sb.c80(["body", "src/duplicate.rs::impl Multi", "--root", sb.ws]);
        assert.strictEqual(dupText.status, 2);
        const out = `${dupText.stderr}\n${dupText.stdout}`;
        assert.ok(out.includes("[impl]"), `text missing [impl]: ${out}`);
        assert.ok(out.includes(`:${firstLine}`) && out.includes(`:${secondLine}`), `text missing both lines: ${out}`);
        assert.ok(out.includes("; re-run with <file>:<line>"), `text missing disambiguation hint: ${out}`);

        // file:line resolves each block cleanly.
        const r1 = await sb.c80(["body", `src/duplicate.rs:${firstLine}`, "--root", sb.ws, "--json"]);
        assert.strictEqual(r1.status, 0, `file:${firstLine} failed: ${r1.stdout}`);
        assert.strictEqual(r1.json.result.kind, "impl");
        assert.ok(r1.json.result.body.includes("left_val") && !r1.json.result.body.includes("right_val"));

        const r2 = await sb.c80(["body", `src/duplicate.rs:${secondLine}`, "--root", sb.ws, "--json"]);
        assert.strictEqual(r2.status, 0, `file:${secondLine} failed: ${r2.stdout}`);
        assert.strictEqual(r2.json.result.kind, "impl");
        assert.ok(r2.json.result.body.includes("right_val") && !r2.json.result.body.includes("left_val"));
      });

      // --- Section 1.7: Multi-arm #[cfg(...)] impl variants merge (simple + generic) ---
      await t.test("Section 1: multi-arm #[cfg(...)] impl blocks merge into variants[]", async () => {
        for (const spec of [
          "src/cfg_impl.rs::impl CfgTarget",
          "src/cfg_impl.rs::impl CfgGeneric",
          "src/cfg_impl.rs::impl<T> CfgGeneric<T>",
        ]) {
          const res = await sb.c80(["body", spec, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${spec} failed: ${res.stdout}\n${res.stderr}`);
          assert.strictEqual(res.json.ok, true);
          assert.strictEqual(res.json.result.kind, "impl");
          const variants = res.json.result.variants;
          assert.ok(Array.isArray(variants) && variants.length === 2, `${spec}: expected 2 cfg variants, got ${JSON.stringify(res.json.result)}`);
          const cfgs = variants.map((v) => v.cfg);
          assert.ok(cfgs.some((c) => c.includes("unix") && !c.includes("not(")), `${spec}: missing #[cfg(unix)] in ${JSON.stringify(cfgs)}`);
          assert.ok(cfgs.some((c) => c.includes("not(unix)")), `${spec}: missing #[cfg(not(unix))] in ${JSON.stringify(cfgs)}`);
        }
      });

      // --- Section 1.8: Bare workspace impl targets + duplicates + callers/refs guardrails ---
      await t.test("Section 1: bare workspace impl targets, cross-file ambiguity, and callers/refs guardrails", async () => {
        const tapeImplLine = lineOf(files["src/tape.rs"], /^impl Tape \{/);
        const dropLine = lineOf(files["src/traits.rs"], /^impl Drop for Run/);
        const slImplLine = lineOf(files["src/seam_ledger.rs"], /^impl<T> SeamLedger<T>/);

        const bTape = await sb.c80(["body", "impl Tape", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(bTape.status, 0, `bare 'impl Tape' failed: ${bTape.stdout}\n${bTape.stderr}`);
        assert.strictEqual(bTape.json.result.kind, "impl");
        assert.ok(bTape.json.result.file.endsWith("src/tape.rs"));
        assert.strictEqual(bTape.json.result.startLine, tapeImplLine);

        const bDrop = await sb.c80(["body", "Drop for Run", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(bDrop.status, 0, `bare 'Drop for Run' failed: ${bDrop.stdout}\n${bDrop.stderr}`);
        assert.strictEqual(bDrop.json.result.kind, "impl");
        assert.ok(bDrop.json.result.file.endsWith("src/traits.rs"));
        assert.strictEqual(bDrop.json.result.startLine, dropLine);

        const bSl = await sb.c80(["body", "impl SeamLedger", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(bSl.status, 0, `bare 'impl SeamLedger' failed: ${bSl.stdout}\n${bSl.stderr}`);
        assert.strictEqual(bSl.json.result.kind, "impl");
        assert.ok(bSl.json.result.file.endsWith("src/seam_ledger.rs"));
        assert.strictEqual(bSl.json.result.startLine, slImplLine);

        // Cross-file duplicate workspace impl -> ambiguous-symbol with copy-pasteable candidates.
        const bDup = await sb.c80(["body", "impl SharedImpl", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(bDup.status, 2, `bare duplicate 'impl SharedImpl' should exit 2: ${bDup.stdout}`);
        assert.strictEqual(bDup.json.ok, false);
        assert.strictEqual(bDup.json.error.code, "ambiguous-symbol");
        const dupCands = bDup.json.error.details?.candidates || [];
        assert.strictEqual(dupCands.length, 2, `expected 2 workspace impl candidates: ${JSON.stringify(dupCands)}`);
        const candFiles = dupCands.map((c) => c.file);
        assert.ok(candFiles.some((f) => f.endsWith("cross_a.rs")), `missing cross_a.rs in ${JSON.stringify(candFiles)}`);
        assert.ok(candFiles.some((f) => f.endsWith("cross_b.rs")), `missing cross_b.rs in ${JSON.stringify(candFiles)}`);
        for (const c of dupCands) {
          assert.strictEqual(c.kind, "impl", `workspace impl candidate missing kind "impl": ${JSON.stringify(c)}`);
          assert.ok(typeof c.label === "string" && c.label.includes("::"), `candidate label should be copy-pasteable: ${JSON.stringify(c)}`);
        }
        // Re-running with first candidate's label must resolve cleanly.
        const roundTrip = await sb.c80(["body", dupCands[0].label, "--root", sb.ws, "--json"]);
        assert.strictEqual(roundTrip.status, 0, `candidate round-trip '${dupCands[0].label}' failed: ${roundTrip.stdout}`);
        assert.strictEqual(roundTrip.json.result.kind, "impl");

        // Guardrails: bare "impl Tape" passed to callers or refs MUST refuse cleanly (exit 2, never crash).
        for (const cmd of ["callers", "refs"]) {
          const guard = await sb.c80([cmd, "impl Tape", "--lang", "rs", "--root", sb.ws, "--json"]);
          assert.strictEqual(guard.status, 2, `${cmd} "impl Tape" must exit 2, got ${guard.status}: ${guard.stdout}`);
          assert.strictEqual(guard.parseError, undefined, `${cmd} "impl Tape" emitted invalid JSON: ${guard.stdout}`);
          assert.strictEqual(guard.json.ok, false);
        }
      });

      // --- Section 4 (Rust): field vs method collision on ResponseHead::head_length ---
      await t.test("Section 4 (Rust): field vs method ambiguity displays [field]/[method] and file:line resolves", async () => {
        const fieldLine = lineOf(files["src/response_head.rs"], /^\s+pub head_length: usize,/);
        const methodLine = lineOf(files["src/response_head.rs"], /^\s+pub fn head_length\(&self\)/);

        const ambigJson = await sb.c80([
          "refs",
          "src/response_head.rs::ResponseHead::head_length",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(ambigJson.status, 2, `expected exit 2: ${ambigJson.stdout}`);
        assert.strictEqual(ambigJson.json.ok, false);
        assert.strictEqual(ambigJson.json.error.code, "ambiguous-symbol");

        const cands = ambigJson.json.error.details?.candidates || [];
        assert.strictEqual(cands.length, 2, `expected 2 candidates: ${JSON.stringify(cands)}`);
        const byLine = new Map(cands.map((c) => [c.line, c]));
        assert.strictEqual(byLine.get(fieldLine)?.kind, "field", `expected kind "field" at L${fieldLine}: ${JSON.stringify(cands)}`);
        assert.strictEqual(byLine.get(methodLine)?.kind, "method", `expected kind "method" at L${methodLine}: ${JSON.stringify(cands)}`);

        const ambigText = await sb.c80([
          "refs",
          "src/response_head.rs::ResponseHead::head_length",
          "--root",
          sb.ws,
        ]);
        assert.strictEqual(ambigText.status, 2);
        const combined = `${ambigText.stderr}\n${ambigText.stdout}`;
        assert.ok(combined.includes("[field]"), `text missing [field]: ${combined}`);
        assert.ok(combined.includes("[method]"), `text missing [method]: ${combined}`);
        assert.ok(
          combined.includes("(ResponseHead::head_length)"),
          `text missing (ResponseHead::head_length): ${combined}`,
        );
        assert.ok(
          combined.includes("; re-run with <file>:<line>"),
          `text missing '; re-run with <file>:<line>': ${combined}`,
        );

        // Disambiguating via <file>:<fieldLine> succeeds cleanly with definitionWindow.
        const fieldRefs = await sb.c80([
          "refs",
          `src/response_head.rs:${fieldLine}`,
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(fieldRefs.status, 0, `refs at field line failed: ${fieldRefs.stdout}`);
        assert.strictEqual(fieldRefs.json.ok, true);
        assert.strictEqual(fieldRefs.json.result.kind, "field");
        assert.ok(fieldRefs.json.result.definitionWindow, "expected definitionWindow on resolved field refs");
        assert.ok(
          fieldRefs.json.result.definitionWindow.text.includes("head_length"),
          `definitionWindow should show head_length: ${JSON.stringify(fieldRefs.json.result.definitionWindow)}`,
        );
        assert.ok(
          fieldRefs.json.result.refs.length >= 1,
          `expected >= 1 reference to field head_length, got ${JSON.stringify(fieldRefs.json.result.refs)}`,
        );
      });

      // --- Section 2 (Rust): Line-centered slicing on large Rust function (~180L) ---
      await t.test("Section 2 (Rust): line-centered slicing under --budget, --max-lines, tiny budget, --context, and unclipped", async () => {
        const disk = readDiskLines(path.join(sb.ws, "src/large.rs"));
        const defLine = lineOf(files["src/large.rs"], /^pub fn settle_large_batch/);
        const targetLine = lineOf(files["src/large.rs"], /RUST_ANCHOR_135/);
        const nearTopLine = defLine + 3;
        const tinyLine = lineOf(files["src/large.rs"], /^pub fn tiny_rust_helper/);

        // 1. --budget 500
        const bJson = await sb.c80(["body", `src/large.rs:${targetLine}`, "--budget", "500", "--root", sb.ws, "--json"]);
        assert.strictEqual(bJson.status, 0, `Rust --budget 500 failed: ${bJson.stdout}`);
        const br = bJson.json.result;
        assert.ok(br.startLine <= targetLine && targetLine <= br.endLine, `targetLine ${targetLine} outside ${br.startLine}-${br.endLine}`);
        assert.ok(br.defLine < br.startLine, `expected defLine (${br.defLine}) < startLine (${br.startLine})`);
        assert.strictEqual(br.defLine, defLine);
        assert.strictEqual(br.anchoredLine, targetLine);
        assert.strictEqual(br.truncated, true);
        assert.strictEqual(br.truncatedBy, "budget");
        verifyBodyJsonMatchesDisk(br, disk, "Rust --budget 500");

        const bText = await sb.c80(["body", `src/large.rs:${targetLine}`, "--budget", "500", "--root", sb.ws]);
        assert.strictEqual(bText.status, 0);
        const expectedPreamble = `... (lines omitted above; centered on L${targetLine}, defined at L${defLine})`;
        assert.ok(bText.stdout.includes(expectedPreamble), `Rust text missing preamble ${JSON.stringify(expectedPreamble)}:\n${bText.stdout}`);
        const bTextRange = verifyNumberedTextMatchesDisk(bText.stdout, disk, br.startLine, br.endLine, "Rust --budget 500 text");
        assert.ok(bTextRange.startLine <= targetLine && targetLine <= bTextRange.endLine);

        const bRaw = await sb.c80(["body", `src/large.rs:${targetLine}`, "--budget", "500", "--raw", "--root", sb.ws]);
        assert.strictEqual(bRaw.status, 0);
        verifyRawTextMatchesDisk(bRaw.stdout, disk, targetLine, "Rust --budget 500 --raw");

        // 2. --max-lines 30
        const mJson = await sb.c80(["body", `src/large.rs:${targetLine}`, "--max-lines", "30", "--root", sb.ws, "--json"]);
        assert.strictEqual(mJson.status, 0, `Rust --max-lines 30 failed: ${mJson.stdout}`);
        const mr = mJson.json.result;
        assert.ok(mr.startLine <= targetLine && targetLine <= mr.endLine, `targetLine ${targetLine} outside ${mr.startLine}-${mr.endLine}`);
        assert.ok(mr.defLine < mr.startLine);
        assert.strictEqual(mr.anchoredLine, targetLine);
        assert.strictEqual(mr.truncated, true);
        assert.strictEqual(mr.truncatedBy, "max-lines");
        assert.ok(mr.endLine - mr.startLine + 1 <= 30);
        verifyBodyJsonMatchesDisk(mr, disk, "Rust --max-lines 30");

        const mText = await sb.c80(["body", `src/large.rs:${targetLine}`, "--max-lines", "30", "--root", sb.ws]);
        assert.strictEqual(mText.status, 0);
        assert.ok(mText.stdout.includes(expectedPreamble), `Rust --max-lines text missing preamble:\n${mText.stdout}`);
        verifyNumberedTextMatchesDisk(mText.stdout, disk, mr.startLine, mr.endLine, "Rust --max-lines 30 text");

        const mRaw = await sb.c80(["body", `src/large.rs:${targetLine}`, "--max-lines", "30", "--raw", "--root", sb.ws]);
        assert.strictEqual(mRaw.status, 0);
        verifyRawTextMatchesDisk(mRaw.stdout, disk, targetLine, "Rust --max-lines 30 --raw");

        // 3. Default budget (--budget 2200) stays <= 9,500 B and includes targetLine
        const dText = await sb.c80(["body", `src/large.rs:${targetLine}`, "--root", sb.ws]);
        assert.strictEqual(dText.status, 0);
        assertShellSafe(dText.stdout, "Rust default budget centered body");
        assert.ok(dText.stdout.includes("RUST_ANCHOR_135"), "default budget must include target line");
        assert.ok(dText.stdout.includes(expectedPreamble), "default budget must show centered preamble");

        // 4. Tiny budget (--budget 80): targetLine still inside [startLine, endLine]
        const tinyBudget = await sb.c80(["body", `src/large.rs:${targetLine}`, "--budget", "80", "--root", sb.ws, "--json"]);
        assert.strictEqual(tinyBudget.status, 0, `Rust --budget 80 failed: ${tinyBudget.stdout}`);
        const tbr = tinyBudget.json.result;
        assert.ok(tbr.startLine <= targetLine && targetLine <= tbr.endLine, `tiny budget missed targetLine ${targetLine}: ${tbr.startLine}-${tbr.endLine}`);
        assert.strictEqual(tbr.anchoredLine, targetLine);
        verifyBodyJsonMatchesDisk(tbr, disk, "Rust --budget 80");

        // 5. --context 5 --max-lines 25 keeps [targetLine - 5 .. targetLine + 5]
        const ctxRes = await sb.c80([
          "body",
          `src/large.rs:${targetLine}`,
          "--context",
          "5",
          "--max-lines",
          "25",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(ctxRes.status, 0, `Rust --context 5 --max-lines 25 failed: ${ctxRes.stdout}`);
        const cr = ctxRes.json.result;
        assert.ok(cr.startLine <= targetLine - 5 && cr.endLine >= targetLine + 5, `context window [${targetLine - 5}..${targetLine + 5}] not preserved in ${cr.startLine}-${cr.endLine}`);
        assert.ok(cr.endLine - cr.startLine + 1 <= 25);
        assert.strictEqual(cr.anchoredLine, targetLine);
        verifyBodyJsonMatchesDisk(cr, disk, "Rust --context 5 --max-lines 25");

        // 6. Unclipped (--budget 0 --max-lines 0), small fn, and near-top :line => anchoredLine undefined
        const unclipped = await sb.c80([
          "body",
          `src/large.rs:${targetLine}`,
          "--budget",
          "0",
          "--max-lines",
          "0",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(unclipped.status, 0);
        assert.strictEqual(unclipped.json.result.truncated, false);
        assert.strictEqual(unclipped.json.result.anchoredLine, undefined);

        const smallRes = await sb.c80(["body", `src/large.rs:${tinyLine}`, "--root", sb.ws, "--json"]);
        assert.strictEqual(smallRes.status, 0);
        assert.strictEqual(smallRes.json.result.truncated, false);
        assert.strictEqual(smallRes.json.result.anchoredLine, undefined);

        const nearTop = await sb.c80(["body", `src/large.rs:${nearTopLine}`, "--max-lines", "30", "--root", sb.ws, "--json"]);
        assert.strictEqual(nearTop.status, 0);
        assert.strictEqual(nearTop.json.result.anchoredLine, undefined);
        assert.strictEqual(nearTop.json.result.truncated, true);
      });
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// SUITE 2: Section 2 (TypeScript) — Line-Centered Slicing on Large TS Function
// ===========================================================================

test("Section 2 (TS): line-centered slicing on large TS function under --budget and --max-lines", async (t) => {
  const largeTs = buildLargeTsFile();
  const sb = createSandbox(
    "ts-slice",
    {
      "tsconfig.json": JSON.stringify(
        { compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" }, include: ["src/**/*.ts"] },
        null,
        2,
      ),
      "src/large.ts": largeTs,
    },
    { linkTs: true },
  );

  try {
    const disk = readDiskLines(path.join(sb.ws, "src/large.ts"));
    const defLine = lineOf(largeTs, /^export function processLargePipeline/);
    const targetLine = lineOf(largeTs, /TS_ANCHOR_190/);
    const nearTopLine = defLine + 3;
    const tinyLine = lineOf(largeTs, /^export function tinyTsHelper/);
    const expectedPreamble = `... (lines omitted above; centered on L${targetLine}, defined at L${defLine})`;

    await t.test("deep :line truncated via --budget 500 (JSON, text preamble & line numbers, --raw)", async () => {
      const rJson = await sb.c80(["body", `src/large.ts:${targetLine}`, "--budget", "500", "--root", sb.ws, "--json"]);
      assert.strictEqual(rJson.status, 0, `TS --budget 500 failed: ${rJson.stdout}\n${rJson.stderr}`);
      const r = rJson.json.result;
      assert.ok(r.startLine <= targetLine && targetLine <= r.endLine, `targetLine ${targetLine} not in ${r.startLine}-${r.endLine}`);
      assert.ok(r.defLine < r.startLine, `expected defLine (${r.defLine}) < startLine (${r.startLine})`);
      assert.strictEqual(r.defLine, defLine);
      assert.strictEqual(r.anchoredLine, targetLine);
      assert.strictEqual(r.truncated, true);
      assert.strictEqual(r.truncatedBy, "budget");
      verifyBodyJsonMatchesDisk(r, disk, "TS --budget 500 JSON");

      const rText = await sb.c80(["body", `src/large.ts:${targetLine}`, "--budget", "500", "--root", sb.ws]);
      assert.strictEqual(rText.status, 0);
      assert.ok(rText.stdout.includes(expectedPreamble), `missing preamble ${JSON.stringify(expectedPreamble)}:\n${rText.stdout}`);
      // Preamble must appear after header and before first numbered code line.
      const textLines = rText.stdout.replace(/\r\n/g, "\n").split("\n");
      const preambleIdx = textLines.findIndex((l) => l === expectedPreamble);
      const firstCodeIdx = textLines.findIndex((l) => /^\s*\d+ \| /.test(l));
      assert.ok(preambleIdx > 0 && preambleIdx < firstCodeIdx, `preamble must sit between header and numbered code:\n${rText.stdout}`);
      verifyNumberedTextMatchesDisk(rText.stdout, disk, r.startLine, r.endLine, "TS --budget 500 text");

      const rRaw = await sb.c80(["body", `src/large.ts:${targetLine}`, "--budget", "500", "--raw", "--root", sb.ws]);
      assert.strictEqual(rRaw.status, 0);
      verifyRawTextMatchesDisk(rRaw.stdout, disk, targetLine, "TS --budget 500 --raw");
    });

    await t.test("deep :line truncated via --max-lines 30 (JSON, text preamble & line numbers, --raw)", async () => {
      const rJson = await sb.c80(["body", `src/large.ts:${targetLine}`, "--max-lines", "30", "--root", sb.ws, "--json"]);
      assert.strictEqual(rJson.status, 0, `TS --max-lines 30 failed: ${rJson.stdout}`);
      const r = rJson.json.result;
      assert.ok(r.startLine <= targetLine && targetLine <= r.endLine, `targetLine ${targetLine} not in ${r.startLine}-${r.endLine}`);
      assert.ok(r.defLine < r.startLine);
      assert.strictEqual(r.defLine, defLine);
      assert.strictEqual(r.anchoredLine, targetLine);
      assert.strictEqual(r.truncated, true);
      assert.strictEqual(r.truncatedBy, "max-lines");
      assert.ok(r.endLine - r.startLine + 1 <= 30, `expected <= 30 lines, got ${r.endLine - r.startLine + 1}`);
      verifyBodyJsonMatchesDisk(r, disk, "TS --max-lines 30 JSON");

      const rText = await sb.c80(["body", `src/large.ts:${targetLine}`, "--max-lines", "30", "--root", sb.ws]);
      assert.strictEqual(rText.status, 0);
      assert.ok(rText.stdout.includes(expectedPreamble), `missing preamble:\n${rText.stdout}`);
      verifyNumberedTextMatchesDisk(rText.stdout, disk, r.startLine, r.endLine, "TS --max-lines 30 text");

      const rRaw = await sb.c80(["body", `src/large.ts:${targetLine}`, "--max-lines", "30", "--raw", "--root", sb.ws]);
      assert.strictEqual(rRaw.status, 0);
      verifyRawTextMatchesDisk(rRaw.stdout, disk, targetLine, "TS --max-lines 30 --raw");
    });

    await t.test("default --budget 2200 stays <= 9,500 B and centers on deep :line", async () => {
      const rJson = await sb.c80(["body", `src/large.ts:${targetLine}`, "--root", sb.ws, "--json"]);
      assert.strictEqual(rJson.status, 0);
      const r = rJson.json.result;
      assert.ok(r.startLine <= targetLine && targetLine <= r.endLine);
      assert.strictEqual(r.anchoredLine, targetLine);
      assert.strictEqual(r.truncated, true);
      assert.strictEqual(r.truncatedBy, "budget");

      const rText = await sb.c80(["body", `src/large.ts:${targetLine}`, "--root", sb.ws]);
      assert.strictEqual(rText.status, 0);
      assertShellSafe(rText.stdout, "TS default budget centered body");
      assert.ok(rText.stdout.includes(expectedPreamble));
      assert.ok(rText.stdout.includes("TS_ANCHOR_190"));
      verifyNumberedTextMatchesDisk(rText.stdout, disk, r.startLine, r.endLine, "TS default budget text");
    });

    await t.test("tiny budget (--budget 80) still includes targetLine", async () => {
      const rJson = await sb.c80(["body", `src/large.ts:${targetLine}`, "--budget", "80", "--root", sb.ws, "--json"]);
      assert.strictEqual(rJson.status, 0, `TS --budget 80 failed: ${rJson.stdout}`);
      const r = rJson.json.result;
      assert.ok(r.startLine <= targetLine && targetLine <= r.endLine, `targetLine ${targetLine} outside ${r.startLine}-${r.endLine}`);
      assert.strictEqual(r.anchoredLine, targetLine);
      assert.strictEqual(r.truncated, true);
      assert.strictEqual(r.truncatedBy, "budget");
      verifyBodyJsonMatchesDisk(r, disk, "TS --budget 80");
    });

    await t.test("--context 5 --max-lines 25 preserves [targetLine - 5 .. targetLine + 5]", async () => {
      const rJson = await sb.c80([
        "body",
        `src/large.ts:${targetLine}`,
        "--context",
        "5",
        "--max-lines",
        "25",
        "--root",
        sb.ws,
        "--json",
      ]);
      assert.strictEqual(rJson.status, 0, `TS --context 5 --max-lines 25 failed: ${rJson.stdout}`);
      const r = rJson.json.result;
      assert.ok(
        r.startLine <= targetLine - 5 && r.endLine >= targetLine + 5,
        `expected [${targetLine - 5}..${targetLine + 5}] inside ${r.startLine}-${r.endLine}`,
      );
      assert.ok(r.endLine - r.startLine + 1 <= 25);
      assert.strictEqual(r.anchoredLine, targetLine);
      assert.strictEqual(r.truncated, true);
      assert.strictEqual(r.truncatedBy, "max-lines");
      if (r.symbolStartLine !== undefined) {
        assert.ok(r.symbolStartLine >= r.startLine && r.symbolStartLine <= r.endLine);
      }
      if (r.symbolEndLine !== undefined) {
        assert.ok(r.symbolEndLine >= r.startLine && r.symbolEndLine <= r.endLine);
      }
      verifyBodyJsonMatchesDisk(r, disk, "TS --context 5 --max-lines 25");
    });

    await t.test("unclipped (--budget 0 --max-lines 0), small fn, and near-top :line leave anchoredLine undefined", async () => {
      const unclipped = await sb.c80([
        "body",
        `src/large.ts:${targetLine}`,
        "--budget",
        "0",
        "--max-lines",
        "0",
        "--root",
        sb.ws,
        "--json",
      ]);
      assert.strictEqual(unclipped.status, 0);
      assert.strictEqual(unclipped.json.result.truncated, false);
      assert.strictEqual(unclipped.json.result.anchoredLine, undefined);

      const smallRes = await sb.c80(["body", `src/large.ts:${tinyLine}`, "--root", sb.ws, "--json"]);
      assert.strictEqual(smallRes.status, 0);
      assert.strictEqual(smallRes.json.result.truncated, false);
      assert.strictEqual(smallRes.json.result.anchoredLine, undefined);

      const nearTopMax = await sb.c80(["body", `src/large.ts:${nearTopLine}`, "--max-lines", "30", "--root", sb.ws, "--json"]);
      assert.strictEqual(nearTopMax.status, 0);
      assert.strictEqual(nearTopMax.json.result.anchoredLine, undefined);
      assert.strictEqual(nearTopMax.json.result.truncated, true);

      const nearTopText = await sb.c80(["body", `src/large.ts:${nearTopLine}`, "--budget", "500", "--root", sb.ws]);
      assert.strictEqual(nearTopText.status, 0);
      assert.ok(!nearTopText.stdout.includes("lines omitted above"), `near-top slice must not show omitted-above preamble:\n${nearTopText.stdout}`);
    });
  } finally {
    await sb.cleanup();
  }
});

// ===========================================================================
// SUITE 3: Section 4 (TS) + Section 6A (P3c-F1) — Kind-Tagged Collisions,
//          150-Way Byte Ceiling & Mixed `c80 body` Batch Headroom Sizing
// ===========================================================================

test("Section 4 (TS) & Section 6A (P3c-F1): kind-tagged collisions, 150-way ceiling, and mixed body batches", async (t) => {
  const files = {
    "tsconfig.json": JSON.stringify(
      { compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" }, include: ["src/**/*.ts"] },
      null,
      2,
    ),
    "src/same.ts": [
      "export interface WidgetSpec {",
      "  id: number;",
      "}",
      "export const WidgetSpec = {",
      "  id: 1,",
      "};",
      "",
    ].join("\n"),
    "src/alpha.ts": "export class SharedItem {\n  value = 1;\n}\n",
    "src/beta.ts": "export function SharedItem(): number {\n  return 2;\n}\n",
    "src/big7k.ts": buildFillerTsFunction("bigSevenKb", 7100),
    "src/big5kA.ts": buildFillerTsFunction("bigFiveKbA", 5000),
    "src/big5kB.ts": buildFillerTsFunction("bigFiveKbB", 5000),
  };

  for (let i = 1; i <= 150; i += 1) {
    const pad = String(i).padStart(3, "0");
    files[`src/many/m${pad}.ts`] = `export function collide150(): number {\n  return ${i};\n}\n`;
  }

  const sb = createSandbox("ts-ambig", files, { linkTs: true });

  try {
    await t.test("Section 4 (TS): bare workspace & same-file collisions carry kind and [kind] tags", async () => {
      // Bare workspace collision across two files (class vs function).
      const bareJson = await sb.c80(["body", "SharedItem", "--root", sb.ws, "--json"]);
      assert.strictEqual(bareJson.status, 2, `bare SharedItem should exit 2: ${bareJson.stdout}`);
      assert.strictEqual(bareJson.json.error.code, "ambiguous-symbol");
      const bareCands = bareJson.json.error.details?.candidates || [];
      assert.strictEqual(bareCands.length, 2, `expected 2 candidates: ${JSON.stringify(bareCands)}`);
      const kinds = new Set(bareCands.map((c) => c.kind));
      assert.ok(kinds.has("class") && kinds.has("function"), `expected class & function kinds: ${JSON.stringify(bareCands)}`);

      const bareText = await sb.c80(["body", "SharedItem", "--root", sb.ws]);
      assert.strictEqual(bareText.status, 2);
      const bareOut = `${bareText.stderr}\n${bareText.stdout}`;
      assert.ok(bareOut.includes("[class]"), `missing [class] tag: ${bareOut}`);
      assert.ok(bareOut.includes("[function]"), `missing [function] tag: ${bareOut}`);
      assert.ok(bareOut.includes("(src/alpha.ts::SharedItem)"), `missing copy-pasteable alpha target: ${bareOut}`);
      assert.ok(bareOut.includes("(src/beta.ts::SharedItem)"), `missing copy-pasteable beta target: ${bareOut}`);

      // Bare workspace collision in `c80 refs` also carries kind and [kind] tags.
      const refsBareJson = await sb.c80(["refs", "SharedItem", "--root", sb.ws, "--json"]);
      assert.strictEqual(refsBareJson.status, 2);
      assert.strictEqual(refsBareJson.json.error.code, "ambiguous-symbol");
      const refsKinds = new Set((refsBareJson.json.error.details?.candidates || []).map((c) => c.kind));
      assert.ok(refsKinds.has("class") && refsKinds.has("function"), `refs SharedItem missing kinds: ${JSON.stringify(refsBareJson.json.error.details)}`);
      assert.ok(
        refsBareJson.json.error.message.includes("[class]") && refsBareJson.json.error.message.includes("[function]"),
        `refs SharedItem message missing [kind] tags: ${refsBareJson.json.error.message}`,
      );

      // Same-file collision (interface vs constant) with ; re-run with <file>:<line>.
      const sameJson = await sb.c80(["body", "src/same.ts::WidgetSpec", "--root", sb.ws, "--json"]);
      assert.strictEqual(sameJson.status, 2, `same-file WidgetSpec should exit 2: ${sameJson.stdout}`);
      assert.strictEqual(sameJson.json.error.code, "ambiguous-symbol");
      const sameCands = sameJson.json.error.details?.candidates || [];
      assert.strictEqual(sameCands.length, 2, `expected 2 same-file candidates: ${JSON.stringify(sameCands)}`);
      const sameKinds = new Set(sameCands.map((c) => c.kind));
      assert.ok(sameKinds.has("interface"), `expected interface kind: ${JSON.stringify(sameCands)}`);
      assert.ok(
        sameKinds.has("constant") || sameKinds.has("variable"),
        `expected constant/variable kind: ${JSON.stringify(sameCands)}`,
      );
      assert.ok(
        sameJson.json.error.message.includes("; re-run with <file>:<line>"),
        `same-file collision missing disambiguation hint: ${sameJson.json.error.message}`,
      );

      const sameText = await sb.c80(["body", "src/same.ts::WidgetSpec", "--root", sb.ws]);
      assert.strictEqual(sameText.status, 2);
      const sameOut = `${sameText.stderr}\n${sameText.stdout}`;
      assert.ok(sameOut.includes("[interface]"), `missing [interface] in text: ${sameOut}`);
      assert.ok(
        sameOut.includes("[constant]") || sameOut.includes("[variable]"),
        `missing [constant]/[variable] in text: ${sameOut}`,
      );
      assert.ok(sameOut.includes("; re-run with <file>:<line>"), `missing hint in text: ${sameOut}`);
    });

    await t.test("Section 4 (TS): 150-way collision carries kind on all 150 JSON candidates and stays <= 9,500 B in text", async () => {
      const c150Json = await sb.c80(["body", "collide150", "--root", sb.ws, "--json"]);
      assert.strictEqual(c150Json.status, 2);
      assert.strictEqual(c150Json.json.error.code, "ambiguous-symbol");
      const cands = c150Json.json.error.details?.candidates || [];
      assert.strictEqual(cands.length, 150, `expected all 150 JSON candidates, got ${cands.length}`);
      for (const c of cands) {
        assert.strictEqual(c.kind, "function", `expected kind "function" on every candidate: ${JSON.stringify(c)}`);
      }
      assertShellSafe(c150Json.json.error.message, "150-way JSON error.message");

      const c150Text = await sb.c80(["body", "collide150", "--root", sb.ws]);
      assert.strictEqual(c150Text.status, 2);
      const out = `${c150Text.stderr}${c150Text.stdout}`;
      assertShellSafe(out, "150-way text output");
      assert.ok(out.includes("[function]"), `150-way text missing [function]: ${out.slice(0, 400)}`);
      assert.ok(/\(src\/many\/m\d{3}\.ts::collide150\)/.test(out), `150-way text missing copy-pasteable target: ${out.slice(0, 400)}`);
    });

    await t.test("Section 6A (P3c-F1): ~7.1 KB valid body + 150-way ambiguous bare symbol under default budget", async () => {
      const bJson = await sb.c80(["body", "src/big7k.ts::bigSevenKb", "collide150", "--root", sb.ws, "--json"]);
      assert.strictEqual(bJson.status, 0, `mixed batch failed: ${bJson.stdout}\n${bJson.stderr}`);
      assert.strictEqual(bJson.json.ok, true);
      const res = bJson.json.result;
      assert.strictEqual(res.batch, true);
      assert.strictEqual(res.results.length, 2, `expected both items retained, got ${res.results.length} (omittedCount=${res.omittedCount})`);
      assert.strictEqual(res.omittedCount ?? 0, 0, `expected omittedCount === 0, got ${res.omittedCount}`);
      assert.strictEqual(res.results[0].ok, true);
      assert.strictEqual(res.results[0].result.symbol, "bigSevenKb");
      assert.strictEqual(res.results[1].ok, false);
      assert.strictEqual(res.results[1].error.code, "ambiguous-symbol");
      assert.strictEqual(
        res.results[1].error.details?.candidates?.length,
        150,
        "ambiguous item must retain all 150 JSON candidates",
      );

      const bText = await sb.c80(["body", "src/big7k.ts::bigSevenKb", "collide150", "--root", sb.ws]);
      assert.strictEqual(bText.status, 0, `mixed batch text failed: ${bText.stderr}`);
      assertShellSafe(bText.stdout, "P3c-F1 7.1KB + 150-way text");
      assert.ok(bText.stdout.includes("bigSevenKb"), "text must retain valid bigSevenKb body");
      assert.ok(bText.stdout.includes("collide150") && bText.stdout.includes("ambiguous-symbol"), "text must retain collide150 ambiguity summary");
    });

    await t.test("Section 6A (P3c-F1): two ~5 KB valid bodies + 150-way ambiguous bare symbol under default budget", async () => {
      const bJson = await sb.c80([
        "body",
        "src/big5kA.ts::bigFiveKbA",
        "src/big5kB.ts::bigFiveKbB",
        "collide150",
        "--root",
        sb.ws,
        "--json",
      ]);
      assert.strictEqual(bJson.status, 0, `3-item mixed batch failed: ${bJson.stdout}\n${bJson.stderr}`);
      assert.strictEqual(bJson.json.ok, true);
      const res = bJson.json.result;
      assert.strictEqual(res.batch, true);
      const ambigItem = res.results.find((item) => item.target === "collide150");
      assert.ok(ambigItem, `ambiguous item collide150 must be retained in results: ${JSON.stringify(res.results.map((x) => x.target))}`);
      assert.strictEqual(ambigItem.ok, false);
      assert.strictEqual(ambigItem.error.code, "ambiguous-symbol");
      assert.strictEqual(
        ambigItem.error.details?.candidates?.length,
        150,
        "ambiguous item must retain all 150 JSON candidates",
      );

      const bText = await sb.c80([
        "body",
        "src/big5kA.ts::bigFiveKbA",
        "src/big5kB.ts::bigFiveKbB",
        "collide150",
        "--root",
        sb.ws,
      ]);
      assert.strictEqual(bText.status, 0, `3-item mixed batch text failed: ${bText.stderr}`);
      assertShellSafe(bText.stdout, "P3c-F1 two 5KB + 150-way text");
      assert.ok(bText.stdout.includes("bigFiveKbA"), "text must retain first valid body");
      assert.ok(
        bText.stdout.includes("collide150") && bText.stdout.includes("ambiguous-symbol"),
        "text must retain collide150 ambiguity summary",
      );
      // Simulating admitted okIndices (not summing un-admitted 2nd 5KB body) leaves ~3.5KB headroom,
      // so the ambiguous summary must still surface concrete [function] candidates (never starved to 0).
      assert.ok(
        bText.stdout.includes("[function]") && /\(src\/many\/m\d{3}\.ts::collide150\)/.test(bText.stdout),
        `3-item mixed batch must not starve collide150 candidate summary:\n${bText.stdout.slice(-800)}`,
      );
    });
  } finally {
    await sb.cleanup();
  }
});

// ===========================================================================
// SUITE 4: Section 6B (P3c-F2) — PascalCase `Fixtures/` & `TestData/` Skipped
// ===========================================================================

test("Section 6B (P3c-F2): pure TS workspace skips PascalCase test/Fixtures and TestData Cargo.toml", async () => {
  const sb = createSandbox(
    "p3cf2",
    {
      "tsconfig.json": JSON.stringify(
        { compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" }, include: ["src/**/*.ts"] },
        null,
        2,
      ),
      "src/widget.ts": "export function renderUniqueWidgetV92(n: number): number {\n  return n + 42;\n}\n",
      "test/Fixtures/broken/Cargo.toml": [
        "[package]",
        'name = "broken_fixture_crate"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "test/Fixtures/broken/src/lib.rs": "pub fn fixture_rust_fn() -> u32 { 1 }\n",
      "TestData/broken/Cargo.toml": [
        "[package]",
        'name = "broken_testdata_crate"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "TestData/broken/src/lib.rs": "pub fn testdata_rust_fn() -> u32 { 2 }\n",
    },
    { linkTs: true },
  );

  try {
    // Run `c80 find` WITHOUT `--lang` so language discovery crawls the workspace.
    const findRes = await sb.c80(["find", "renderUniqueWidgetV92", "--root", sb.ws, "--json"]);
    assert.strictEqual(findRes.status, 0, `c80 find failed: ${findRes.stdout}\n${findRes.stderr}`);
    assert.strictEqual(findRes.json.ok, true);
    assert.strictEqual(
      findRes.json.meta?.languageId,
      "typescript",
      `expected pure typescript workspace (Fixtures/TestData skipped), got languageId=${JSON.stringify(findRes.json.meta?.languageId)}`,
    );
    const entries = findRes.json.result?.entries || findRes.json.result?.matches || [];
    assert.ok(
      entries.some((e) => e.name === "renderUniqueWidgetV92" || String(e.target || "").includes("renderUniqueWidgetV92")),
      `expected renderUniqueWidgetV92 in find results: ${JSON.stringify(findRes.json.result)}`,
    );

    // Neither Cargo.lock nor target/ may be written into Fixtures/ or TestData/.
    for (const rel of [
      "test/Fixtures/broken/Cargo.lock",
      "test/Fixtures/broken/target",
      "TestData/broken/Cargo.lock",
      "TestData/broken/target",
    ]) {
      assert.strictEqual(
        fs.existsSync(path.join(sb.ws, rel)),
        false,
        `c80 must not touch or generate ${rel}`,
      );
    }

    // Daemon must not have started any Rust extractor or emitted Rust warnings for skipped fixture crates.
    const warnings = (findRes.json.meta?.warnings || []).join("\n");
    assert.ok(
      !/rust|cargo|Fixtures|TestData/i.test(warnings),
      `unexpected Rust/Fixtures/TestData warning in pure TS workspace: ${warnings}`,
    );
    const st = await sb.c80(["status", "--root", sb.ws, "--json"]);
    assert.strictEqual(st.status, 0);
    const extractors = st.json.result?.extractors || [];
    assert.ok(
      extractors.every((e) => e.languageId !== "rust"),
      `unexpected rust extractor launched for Fixtures/TestData: ${JSON.stringify(extractors)}`,
    );
  } finally {
    await sb.cleanup();
  }
});

// ===========================================================================
// SUITE 5: Section 6C — `c80d` Version-Mismatch Auto-Restart
// ===========================================================================

test("Section 6C: c80 status reports version and stale mock daemons auto-restart without breaking non-spawning status/stats", async (t) => {
  const tsFiles = {
    "tsconfig.json": JSON.stringify(
      { compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" }, include: ["src/**/*.ts"] },
      null,
      2,
    ),
    "src/a.ts": "export function greetVersion(name: string): string {\n  return `hi ${name}`;\n}\n",
  };

  await t.test("real c80d reports result.version === c80 --version in c80 status --json", async () => {
    const sb = createSandbox("ver-real", tsFiles, { linkTs: true });
    try {
      const warm = await sb.c80(["warm", "--root", sb.ws, "--lang", "ts", "--json"]);
      assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout}\n${warm.stderr}`);

      const st = await sb.c80(["status", "--root", sb.ws, "--json"]);
      assert.strictEqual(st.status, 0, `status failed: ${st.stdout}`);
      assert.strictEqual(st.json.ok, true);
      assert.strictEqual(st.json.result.running, true);
      assert.strictEqual(
        st.json.result.version,
        CURRENT_CLI_VERSION,
        `expected status result.version === ${JSON.stringify(CURRENT_CLI_VERSION)}, got ${JSON.stringify(st.json.result.version)}`,
      );
    } finally {
      await sb.cleanup();
    }
  });

  for (const scenario of [
    { name: 'stale daemon version "0.5.0" restarted by c80 warm', versionMode: "0.5.0", triggerArgs: (ws) => ["warm", "--root", ws, "--lang", "ts", "--json"] },
    { name: "pre-0.7.0 daemon omitting version restarted by c80 outline", versionMode: "omit", triggerArgs: (ws) => ["outline", "src/a.ts", "--root", ws, "--json"] },
  ]) {
    await t.test(scenario.name, async () => {
      const sb = createSandbox("ver-mock", tsFiles, { linkTs: true });
      try {
        // Discover exact daemon socket path while stopped.
        const stStopped = await sb.c80(["status", "--root", sb.ws, "--json"]);
        assert.strictEqual(stStopped.status, 0);
        assert.strictEqual(stStopped.json.result.running, false);
        const socketPath = stStopped.json.result.socketPath;
        assert.ok(typeof socketPath === "string" && socketPath.length > 0, `missing socketPath: ${stStopped.stdout}`);

        const logPath = path.join(sb.baseDir, "mock-rpc.log");
        const mock = await spawnMockStaleDaemon({
          socketPath,
          logPath,
          versionMode: scenario.versionMode,
        });
        sb.mockPids.add(mock.pid);

        // Non-spawning invariant: `c80 status --json` MUST NOT send `stop` or restart mock daemon.
        const stMock = await sb.c80(["status", "--root", sb.ws, "--json"]);
        assert.strictEqual(stMock.status, 0, `status against mock failed: ${stMock.stdout}`);
        assert.strictEqual(stMock.json.result.running, true);
        assert.strictEqual(stMock.json.result.pid, mock.pid);
        assert.strictEqual(isPidAlive(mock.pid), true, "c80 status must not stop or kill stale daemon");
        assert.ok(
          !readLoggedMethods(logPath).includes("stop"),
          `c80 status unexpectedly sent stop: ${JSON.stringify(readLoggedMethods(logPath))}`,
        );

        // Non-spawning invariant: `c80 stats --json` MUST NOT send `stop` or restart mock daemon.
        const statsMock = await sb.c80(["stats", "--root", sb.ws, "--json"]);
        assert.strictEqual(statsMock.status, 0, `stats against mock failed: ${statsMock.stdout}`);
        assert.strictEqual(isPidAlive(mock.pid), true, "c80 stats must not stop or kill stale daemon");
        assert.ok(
          !readLoggedMethods(logPath).includes("stop"),
          `c80 stats unexpectedly sent stop: ${JSON.stringify(readLoggedMethods(logPath))}`,
        );

        // Normal command MUST send `stop` to stale mock daemon, respawn real c80d, and succeed exit 0.
        const trigger = await sb.c80(scenario.triggerArgs(sb.ws));
        assert.strictEqual(
          trigger.status,
          0,
          `trigger command failed against stale daemon: stdout=${trigger.stdout}\nstderr=${trigger.stderr}`,
        );
        assert.strictEqual(trigger.json.ok, true);

        const methods = readLoggedMethods(logPath);
        assert.ok(methods.includes("ping"), `expected ping to stale mock daemon, saw ${JSON.stringify(methods)}`);
        assert.ok(methods.includes("stop"), `expected stop sent to stale mock daemon, saw ${JSON.stringify(methods)}`);

        const mockSurvivors = await waitPidsExit([mock.pid], 3000);
        assert.strictEqual(mockSurvivors.length, 0, `stale mock daemon PID ${mock.pid} should have exited after stop`);

        // Subsequent c80 status --json must report the newly spawned real c80d at CURRENT_CLI_VERSION.
        const stAfter = await sb.c80(["status", "--root", sb.ws, "--json"]);
        assert.strictEqual(stAfter.status, 0, `status after restart failed: ${stAfter.stdout}`);
        assert.strictEqual(stAfter.json.result.running, true);
        assert.notStrictEqual(stAfter.json.result.pid, mock.pid, "daemon PID must change to newly spawned c80d");
        assert.strictEqual(
          stAfter.json.result.version,
          CURRENT_CLI_VERSION,
          `restarted daemon must report version ${JSON.stringify(CURRENT_CLI_VERSION)}, got ${JSON.stringify(stAfter.json.result.version)}`,
        );
      } finally {
        await sb.cleanup();
      }
    });
  }
});
