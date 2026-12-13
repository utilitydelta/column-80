"use strict";

// Loop-3 Final Gate adversarial defect-proof suite for session-v92 Phase 1 (`c80` v0.7.0).
// Every test below asserts the required contract behavior and FAILS empirically
// against the Phase 1 Loop-3 implementation, proving defects P1c-F1 and P1c-F2.
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p1c-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH ? `${NODE_BIN}${path.delimiter}${process.env.PATH}` : NODE_BIN;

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

const { mod: pathsMod, cleanup: cleanupPathsBundle } = bundleCore(
  "c80-v92-p1c-adv",
  [
    'export { socketPathFor, lockPathFor } from "../src/cli/paths";',
    'export { C80_VERSION } from "../src/cli/version";',
  ].join("\n"),
);

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

const activeSandboxes = new Set();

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

async function waitPidsExit(pids, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = [...pids].filter((p) => isPidAlive(p));
    if (alive.length === 0) return [];
    await new Promise((r) => setTimeout(r, 50));
  }
  return [...pids].filter((p) => isPidAlive(p));
}

function buildCliEnv(runtimeDir) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "120000",
    NO_COLOR: "1",
  };
  for (const k of ACTOR_ENV_VARS) delete env[k];
  return env;
}

function runC80(args, { cwd, runtimeDir, timeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: buildCliEnv(runtimeDir),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        // text mode
      }
      resolve({ code, stdout, stderr, json });
    });
  });
}

function makeSandbox(prefix) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const runtimeDir = path.join(base, "rt");
  const ws = path.join(base, "ws");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  const sb = { base, runtimeDir, ws };
  activeSandboxes.add(sb);
  return sb;
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

async function stopAndCleanSandbox(sb, { assertNoOrphans = true } = {}) {
  const daemonPids = new Set();
  try {
    const st = await runC80(["status", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 5000 });
    if (st.json?.result?.running && Number.isInteger(st.json.result.pid)) {
      daemonPids.add(st.json.result.pid);
    }
  } catch {
    // best effort
  }
  await runC80(["stop"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 10000 }).catch(() => {});
  if (daemonPids.size > 0) {
    const lingering = await waitPidsExit(daemonPids, 5000);
    for (const p of lingering) {
      try {
        process.kill(p, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  const orphans = listPsEntries().filter((e) => e.command.includes(sb.base));
  for (const o of orphans) {
    try {
      process.kill(o.pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  activeSandboxes.delete(sb);
  fs.rmSync(sb.base, { recursive: true, force: true });
  if (assertNoOrphans) {
    assert.equal(orphans.length, 0, `orphan processes left for ${sb.base}: ${JSON.stringify(orphans)}`);
  }
  return orphans;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await stopAndCleanSandbox(sb).catch(() => {});
  }
  cleanupPathsBundle();
});

// ---------------------------------------------------------------------------
// P1c-F1a [MEDIUM] (Daemon): `stopStaleDaemon` must NOT treat a `pid-mismatch`
// rejection from a still-stale daemon as `"already-upgraded"`. If a stale
// daemon rotates PID between `recheck` and `stop` (replying `{ stopped: false,
// reason: "pid-mismatch", pid: <newPid>, version: "0.5.0" }`), `ensureDaemon`
// must stop the rotated stale daemon and spawn a current-version `c80d` rather
// than silently talking to the stale `"0.5.0"` daemon.
// ---------------------------------------------------------------------------
test("P1c-F1a [MEDIUM] (Daemon): stopStaleDaemon must not treat stale pid-mismatch reply as already-upgraded", async () => {
  const sb = makeSandbox("c80-v92-p1c-f1a-");
  const prevRt = process.env.C80_RUNTIME_DIR;
  process.env.C80_RUNTIME_DIR = sb.runtimeDir;
  let srv;
  const openSockets = new Set();
  try {
    const sockPath = pathsMod.socketPathFor(sb.ws);
    const lockPath = pathsMod.lockPathFor(sb.ws);
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
    fs.mkdirSync(lockPath, { recursive: true });

    let stopReqs = 0;
    let staleWarmCalls = 0;
    srv = net.createServer((sock) => {
      openSockets.add(sock);
      sock.on("close", () => openSockets.delete(sock));
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        const parts = buf.split("\n");
        buf = parts.pop() ?? "";
        for (const line of parts) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.method === "ping") {
            const pid = stopReqs === 0 ? 111111 : 222222;
            sock.write(
              JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid, version: "0.5.0" } }) + "\n",
            );
          } else if (req.method === "stop") {
            stopReqs += 1;
            if (req.params && req.params.expectedPid === 111111) {
              // Simulate a stale daemon whose PID rotated to 222222 (still version 0.5.0)
              // right between `recheck` and `stop`.
              sock.write(
                JSON.stringify({
                  id: req.id,
                  ok: true,
                  result: { stopped: false, reason: "pid-mismatch", pid: 222222, version: "0.5.0" },
                }) + "\n",
              );
            } else {
              sock.write(
                JSON.stringify({ id: req.id, ok: true, result: { stopped: true, pid: 222222, version: "0.5.0" } }) +
                  "\n",
              );
              srv.close(() => {
                try { fs.rmSync(sockPath, { force: true }); } catch {}
                try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch {}
              });
            }
          } else if (req.method === "warm") {
            staleWarmCalls += 1;
            sock.write(
              JSON.stringify({ id: req.id, ok: true, result: { pid: 222222, socketPath: sockPath, warming: [] } }) +
                "\n",
            );
          } else if (req.method === "status") {
            sock.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                result: { pid: 222222, socketPath: sockPath, version: "0.5.0", uptimeMs: 1, idleMs: 60000, extractors: [] },
              }) + "\n",
            );
          }
        }
      });
    });
    await new Promise((r) => srv.listen(sockPath, r));

    const warmRes = await runC80(["warm", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 25000 });
    assert.equal(warmRes.code, 0, `c80 warm should upgrade and succeed: ${warmRes.stdout}\n${warmRes.stderr}`);
    assert.equal(
      staleWarmCalls,
      0,
      `warm RPC must NEVER be sent to stale 0.5.0 daemon after pid-mismatch stop reply (got staleWarmCalls=${staleWarmCalls})`,
    );

    const statusRes = await runC80(["status", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 10000 });
    assert.equal(statusRes.code, 0);
    assert.equal(statusRes.json?.result?.running, true);
    assert.equal(
      statusRes.json?.result?.version,
      pathsMod.C80_VERSION,
      `daemon must be upgraded to ${pathsMod.C80_VERSION}, got ${statusRes.json?.result?.version}`,
    );
  } finally {
    for (const s of openSockets) {
      try { s.destroy(); } catch {}
    }
    try { srv?.close(); } catch {}
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await stopAndCleanSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// P1c-F1b [MEDIUM] (Daemon): If a daemon replies `{ stopped: false }` and then
// exits before `probePing` confirms a live `C80_VERSION` daemon, `stopStaleDaemon`
// must NOT blindly return `"already-upgraded"` and leave `ensureDaemon` returning
// with no running daemon.
// ---------------------------------------------------------------------------
test("P1c-F1b [MEDIUM] (Daemon): stopStaleDaemon must not return already-upgraded when daemon dies after stopped:false", async () => {
  const sb = makeSandbox("c80-v92-p1c-f1b-");
  const prevRt = process.env.C80_RUNTIME_DIR;
  process.env.C80_RUNTIME_DIR = sb.runtimeDir;
  let srv;
  const openSockets = new Set();
  try {
    const sockPath = pathsMod.socketPathFor(sb.ws);
    const lockPath = pathsMod.lockPathFor(sb.ws);
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
    fs.mkdirSync(lockPath, { recursive: true });

    srv = net.createServer((sock) => {
      openSockets.add(sock);
      sock.on("close", () => openSockets.delete(sock));
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        const parts = buf.split("\n");
        buf = parts.pop() ?? "";
        for (const line of parts) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.method === "ping") {
            sock.write(
              JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: 444444, version: "0.5.0" } }) + "\n",
            );
          } else if (req.method === "stop") {
            // Reply stopped:false then immediately tear down the socket & lock
            // (simulating a daemon exiting right after rejecting stop).
            sock.write(
              JSON.stringify({
                id: req.id,
                ok: true,
                result: { stopped: false, reason: "version-matches", pid: 444444, version: pathsMod.C80_VERSION },
              }) + "\n",
            );
            for (const s of openSockets) {
              try { s.end(); } catch {}
            }
            srv.close(() => {
              try { fs.rmSync(sockPath, { force: true }); } catch {}
              try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch {}
            });
          }
        }
      });
    });
    await new Promise((r) => srv.listen(sockPath, r));

    const warmRes = await runC80(["warm", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 25000 });
    assert.equal(
      warmRes.code,
      0,
      `ensureDaemon must spawn a live current daemon when the socket disappears after stopped:false: ${warmRes.stdout}\n${warmRes.stderr}`,
    );

    const statusRes = await runC80(["status", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 10000 });
    assert.equal(statusRes.code, 0);
    assert.equal(statusRes.json?.result?.running, true);
    assert.equal(statusRes.json?.result?.version, pathsMod.C80_VERSION);
  } finally {
    for (const s of openSockets) {
      try { s.destroy(); } catch {}
    }
    try { srv?.close(); } catch {}
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await stopAndCleanSandbox(sb);
  }
});

// ---------------------------------------------------------------------------
// P1c-F2 [MEDIUM] (Rust): `normalizeRustTypeExpr` and `isValidRustTypeOrTraitExpr`
// (`src/cli/addressing.ts`) must handle valid Rust `impl` headers with comment-
// adjacent or multi-line generic arguments (`Type/*c*/<T>`, `Type\n<T>`,
// `Trait/*c*/<T> for Type/*c*/<T>`) and spaced/comment-split lifetime references
// (`&/*c*/'a T`, `& 'a mut T`), both bare and file-scoped.
// ---------------------------------------------------------------------------
test(
  "P1c-F2 [MEDIUM] (Rust): impl headers with comment-adjacent/multiline generic args and spaced lifetime refs must resolve bare and file-scoped",
  { skip: !HAS_RUST },
  async () => {
    const sb = makeSandbox("c80-v92-p1c-f2-rs-");
    try {
      writeFile(sb.ws, "Cargo.toml", '[package]\nname = "p1cf2"\nversion = "0.1.0"\nedition = "2021"\n');
      writeFile(
        sb.ws,
        "src/lib.rs",
        [
          "pub mod ops;",
          "pub struct S1<T>(pub T);",
          "pub struct M1<T>(pub T);",
          "pub struct G2<T>(pub T);",
          "pub struct R1;",
          "pub struct R2;",
          "pub trait MyTrait2<T> { fn t2(&self) -> i32; }",
          "pub trait RefTrait { fn go(&self) -> i32; }",
        ].join("\n") + "\n",
      );
      const opsFile = writeFile(
        sb.ws,
        "src/ops.rs",
        [
          "use crate::{S1, M1, G2, R1, R2, MyTrait2, RefTrait};",
          "",
          "impl S1/*c*/<u8> {",
          "    pub fn s_u8(&self) -> i32 { 1 }",
          "}",
          "",
          "impl S1/*c*/<String> {",
          "    pub fn s_str(&self) -> i32 { 2 }",
          "}",
          "",
          "impl M1",
          "    <u8>",
          "{",
          "    pub fn m_u8(&self) -> i32 { 3 }",
          "}",
          "",
          "impl M1",
          "    <String>",
          "{",
          "    pub fn m_str(&self) -> i32 { 4 }",
          "}",
          "",
          "impl /* outer /* nested */ comment */ <T: Clone> MyTrait2/*c*/<T> /*c*/ for /*c*/ G2/*c*/<T> {",
          "    fn t2(&self) -> i32 { 5 }",
          "}",
          "",
          "impl<'a> RefTrait for &/*c*/'a R1 {",
          "    fn go(&self) -> i32 { 6 }",
          "}",
          "",
          "impl<'a> RefTrait for & 'a mut R2 {",
          "    fn go(&self) -> i32 { 7 }",
          "}",
        ].join("\n") + "\n",
      );

      // Verify fixture is 100% valid standard Edition 2021 Rust.
      const cargoCheck = spawnSync("cargo", ["check"], {
        cwd: sb.ws,
        env: buildCliEnv(sb.runtimeDir),
        encoding: "utf8",
        timeout: 60000,
      });
      assert.equal(cargoCheck.status, 0, `fixture must compile cleanly with cargo check:\n${cargoCheck.stderr}`);

      const cases = [
        {
          label: "bare comment-adjacent generic specialization S1<u8>",
          args: ["body", "impl S1<u8>", "--lang", "rs", "--json"],
          expectedLine: 3,
          expectedSymbol: "impl S1<u8>",
        },
        {
          label: "file-scoped comment-adjacent generic specialization S1<String>",
          args: ["body", "src/ops.rs::impl S1<String>", "--json"],
          expectedLine: 7,
          expectedSymbol: "impl S1<String>",
        },
        {
          label: "bare multiline generic specialization M1<u8>",
          args: ["body", "impl M1<u8>", "--lang", "rs", "--json"],
          expectedLine: 11,
          expectedSymbol: "impl M1<u8>",
        },
        {
          label: "file-scoped multiline generic specialization M1<String>",
          args: ["body", "src/ops.rs::impl M1<String>", "--json"],
          expectedLine: 17,
          expectedSymbol: "impl M1<String>",
        },
        {
          label: "bare comment-adjacent generic trait+target impl MyTrait2 for G2",
          args: ["body", "impl MyTrait2 for G2", "--lang", "rs", "--json"],
          expectedLine: 23,
          expectedSymbol: "impl<T: Clone> MyTrait2<T> for G2<T>",
        },
        {
          label: "file-scoped comment-adjacent generic trait+target impl",
          args: ["body", "src/ops.rs::impl MyTrait2<T> for G2<T>", "--json"],
          expectedLine: 23,
          expectedSymbol: "impl<T: Clone> MyTrait2<T> for G2<T>",
        },
        {
          label: "bare comment-split lifetime ref &/*c*/'a R1",
          args: ["body", "impl RefTrait for &R1", "--lang", "rs", "--json"],
          expectedLine: 27,
          expectedSymbol: "impl<'a> RefTrait for &'a R1",
        },
        {
          label: "file-scoped comment-split lifetime ref &/*c*/'a R1",
          args: ["body", "src/ops.rs::impl<'a> RefTrait for &'a R1", "--json"],
          expectedLine: 27,
          expectedSymbol: "impl<'a> RefTrait for &'a R1",
        },
        {
          label: "bare spaced lifetime mut ref & 'a mut R2",
          args: ["body", "impl RefTrait for &mut R2", "--lang", "rs", "--json"],
          expectedLine: 31,
          expectedSymbol: "impl<'a> RefTrait for &'a mut R2",
        },
        {
          label: "file-scoped spaced lifetime mut ref & 'a mut R2",
          args: ["body", "src/ops.rs::impl<'a> RefTrait for &'a mut R2", "--json"],
          expectedLine: 31,
          expectedSymbol: "impl<'a> RefTrait for &'a mut R2",
        },
      ];

      for (const tc of cases) {
        const res = await runC80(tc.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
        assert.equal(res.code, 0, `${tc.label}: expected exit 0, got ${res.code}:\n${res.stdout}\n${res.stderr}`);
        assert.equal(res.json?.result?.file, opsFile, `${tc.label}: wrong file`);
        assert.equal(res.json?.result?.kind, "impl", `${tc.label}: wrong kind`);
        assert.equal(res.json?.result?.startLine, tc.expectedLine, `${tc.label}: wrong startLine`);
        assert.equal(res.json?.result?.symbol, tc.expectedSymbol, `${tc.label}: wrong normalized symbol`);
      }
    } finally {
      await stopAndCleanSandbox(sb);
    }
  },
);
