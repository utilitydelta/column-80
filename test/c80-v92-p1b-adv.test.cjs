"use strict";

// Loop-2 adversarial defect-proof suite for session-v92 Phase 1 (`c80` v0.7.0).
// Every test below asserts the required contract behavior and FAILS empirically
// against the Phase 1 Loop-2 implementation, proving defects P1b-F1 through P1b-F3.
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p1b-adv.test.cjs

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
const HAS_GO = hasBinary("go") && hasBinary("gopls");

const { mod: pathsMod, cleanup: cleanupPathsBundle } = bundleCore(
  "c80-v92-p1b-adv",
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
// P1b-F1 [MEDIUM] (Go): `c80 shape` must map gopls SymbolKind.Class (5) for
// Go defined scalar types (`type Foo int`) and type aliases (`type Foo = string`)
// to `kind: "type"` (`[type]`), matching `outline`, `find`, and `body` — never
// `[class]` (Go has no classes).
// ---------------------------------------------------------------------------
test(
  "P1b-F1 [MEDIUM] (Go): c80 shape ambiguity on Go defined/alias types must emit kind 'type' ([type]), never 'class' ([class])",
  { skip: !HAS_GO },
  async () => {
    const sb = makeSandbox("c80-v92-p1b-f1-go-");
    try {
      writeFile(sb.ws, "go.mod", "module example.com/p1bf1\n\ngo 1.22\n");
      const pStruct = writeFile(sb.ws, "p1/a.go", "package p1\n\ntype Foo struct { X int }\n");
      const pIface = writeFile(sb.ws, "p2/b.go", "package p2\n\ntype Foo interface { Bar() int }\n");
      const pScalar = writeFile(sb.ws, "p3/c.go", "package p3\n\ntype Foo int\n");
      const pAlias = writeFile(sb.ws, "p4/d.go", "package p4\n\ntype Foo = string\n");

      const findRes = await runC80(["find", "Foo", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.equal(findRes.code, 0);
      const findKindByFile = new Map(findRes.json.result.matches.map((m) => [m.file, m.kind]));
      assert.equal(findKindByFile.get(pScalar), "type", "sanity: c80 find classifies Go `type Foo int` as 'type'");
      assert.equal(findKindByFile.get(pAlias), "type", "sanity: c80 find classifies Go `type Foo = string` as 'type'");

      const shapeJson = await runC80(["shape", "Foo", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.equal(shapeJson.code, 2);
      assert.equal(shapeJson.json.error.code, "ambiguous-symbol");
      const cands = shapeJson.json.error.details.candidates;
      assert.equal(cands.length, 4, `expected 4 candidates, got ${JSON.stringify(cands)}`);
      const kindByFile = new Map(cands.map((c) => [c.file, c.kind]));
      assert.equal(kindByFile.get(pStruct), "struct");
      assert.equal(kindByFile.get(pIface), "interface");
      assert.equal(
        kindByFile.get(pScalar),
        "type",
        `Go 'type Foo int' must be kind 'type' (matching find/outline/body), got '${kindByFile.get(pScalar)}'`,
      );
      assert.equal(
        kindByFile.get(pAlias),
        "type",
        `Go 'type Foo = string' must be kind 'type' (matching find/outline/body), got '${kindByFile.get(pAlias)}'`,
      );

      const shapeText = await runC80(["shape", "Foo", "--lang", "go"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.equal(shapeText.code, 2);
      const out = `${shapeText.stdout}\n${shapeText.stderr}`;
      assert.match(out, /\[type\]/, `expected [type] tag in Go shape ambiguity text:\n${out}`);
      assert.doesNotMatch(out, /\[class\]/, `Go has no classes; must not emit [class]:\n${out}`);
    } finally {
      await stopAndCleanSandbox(sb);
    }
  },
);

// ---------------------------------------------------------------------------
// P1b-F2 [HIGH] (Daemon): `acquireRestartLock` must NOT evict a LIVE owner's
// `.restart` lock solely on `mtime > 10s`, and concurrent callers racing a
// hanging-`stop` stale daemon must serialize cleanly (`stopCalls === 1`) and
// never leave an unreachable orphan `c80d` process after `c80 stop`.
// ---------------------------------------------------------------------------
test("P1b-F2 [HIGH] (Daemon): acquireRestartLock must not evict a LIVE owner's .restart lock on mtime age", async () => {
  const sb = makeSandbox("c80-v92-p1b-f2-live-");
  const prevRt = process.env.C80_RUNTIME_DIR;
  process.env.C80_RUNTIME_DIR = sb.runtimeDir;
  let srv;
  const openSockets = new Set();
  try {
    const sockPath = pathsMod.socketPathFor(sb.ws);
    const lockPath = pathsMod.lockPathFor(sb.ws);
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
    fs.mkdirSync(lockPath, { recursive: true });

    // Simulate a legitimate live lock holder (this live process!) whose slow
    // `stopStaleDaemon` critical section has run past RESTART_LOCK_STALE_MS (10s).
    const restartLock = `${lockPath}.restart`;
    fs.mkdirSync(restartLock, { recursive: true });
    fs.writeFileSync(path.join(restartLock, "pid"), String(process.pid), "utf8");
    const past = new Date(Date.now() - 11_000);
    fs.utimesSync(restartLock, past, past);

    let advertisedVersion = "0.5.0";
    let stopCalls = 0;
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
              JSON.stringify({
                id: req.id,
                ok: true,
                result: { pong: true, pid: 999991, version: advertisedVersion },
              }) + "\n",
            );
          } else if (req.method === "warm") {
            sock.write(JSON.stringify({ id: req.id, ok: true, result: { warmed: [], warnings: [] } }) + "\n");
          } else if (req.method === "stop") {
            stopCalls += 1;
            sock.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\n");
            srv.close(() => {
              try { fs.rmSync(sockPath, { force: true }); } catch {}
              try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch {}
            });
          }
        }
      });
    });
    await new Promise((r) => srv.listen(sockPath, r));

    // Caller B starts while Caller A (live process.pid) still holds `.restart`.
    const callerB = runC80(["warm", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 15000 });

    // After 400ms, Caller A finishes upgrading to current version and releases `.restart`.
    await new Promise((r) => setTimeout(r, 400));
    advertisedVersion = pathsMod.C80_VERSION;
    try {
      fs.rmSync(restartLock, { recursive: true, force: true });
    } catch {
      // ignore
    }

    const resB = await callerB;
    assert.equal(resB.code, 0, `Caller B should succeed after live holder finishes: ${resB.stdout}\n${resB.stderr}`);
    assert.equal(
      stopCalls,
      0,
      `Caller B must NOT evict a LIVE holder's .restart lock and send a duplicate stop (got stopCalls=${stopCalls})`,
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

test("P1b-F2b [HIGH] (Daemon): two concurrent callers racing a hanging-stop stale daemon must not break .restart mutual exclusion or orphan c80d", async () => {
  const sb = makeSandbox("c80-v92-p1b-f2-hang-");
  const prevRt = process.env.C80_RUNTIME_DIR;
  process.env.C80_RUNTIME_DIR = sb.runtimeDir;
  let srv;
  const openSockets = new Set();
  try {
    const sockPath = pathsMod.socketPathFor(sb.ws);
    const lockPath = pathsMod.lockPathFor(sb.ws);
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
    fs.mkdirSync(lockPath, { recursive: true });

    let stopCalls = 0;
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
              JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: 999992, version: "0.5.0" } }) + "\n",
            );
          } else if (req.method === "stop") {
            stopCalls += 1;
            // Deliberately hang without replying or closing socket.
          }
        }
      });
    });
    await new Promise((r) => srv.listen(sockPath, r));

    const [r1, r2] = await Promise.all([
      runC80(["warm", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }),
      runC80(["warm", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }),
    ]);
    assert.equal(r1.code, 0, `caller 1 failed: ${r1.stdout}\n${r1.stderr}`);
    assert.equal(r2.code, 0, `caller 2 failed: ${r2.stdout}\n${r2.stderr}`);
    const liveDaemons = listPsEntries().filter((e) => e.command.includes(sb.base) && e.command.includes("c80d.cjs"));
    assert.equal(
      stopCalls,
      1,
      `hanging-stop stale daemon must receive at most 1 serialized stop under .restart lock (got stopCalls=${stopCalls}, liveDaemons=${liveDaemons.length}: ${JSON.stringify(liveDaemons)})`,
    );
    assert.equal(
      liveDaemons.length,
      1,
      `expected exactly 1 live c80d daemon after serialized restart, got ${liveDaemons.length}: ${JSON.stringify(liveDaemons)}`,
    );
  } finally {
    for (const s of openSockets) {
      try { s.destroy(); } catch {}
    }
    try { srv?.close(); } catch {}
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
    await stopAndCleanSandbox(sb, { assertNoOrphans: false });
  }
});

// ---------------------------------------------------------------------------
// P1b-F3 [MEDIUM] (Rust): `fileHasPlausibleRustImplHeader` (`c80d.ts`) and
// `extractRustImplDiskHeader` (`addressing.ts`) must handle valid comment-
// adjacent `impl/*...*/` and `impl//...\n` headers across files.
// ---------------------------------------------------------------------------
test(
  "P1b-F3 [MEDIUM] (Rust): cross-file bare impl scan and disk-header extraction must handle comment-adjacent impl/*...*/ and impl//... syntax",
  { skip: !HAS_RUST },
  async () => {
    const sb = makeSandbox("c80-v92-p1b-f3-rs-");
    try {
      writeFile(sb.ws, "Cargo.toml", '[package]\nname = "p1bf3"\nversion = "0.1.0"\nedition = "2021"\n');
      writeFile(
        sb.ws,
        "src/lib.rs",
        "pub mod ops;\npub struct C1;\npub struct C2;\npub struct G1<T>(pub T);\n",
      );
      const opsFile = writeFile(
        sb.ws,
        "src/ops.rs",
        [
          "use crate::{C1, C2, G1};",
          "impl/*block*/C1 {",
          "    pub fn a(&self) -> i32 { 1 }",
          "}",
          "impl//line",
          "C2 {",
          "    pub fn b(&self) -> i32 { 2 }",
          "}",
          "impl/*block*/<T: Clone> G1<T> {",
          "    pub fn g(&self) -> i32 { 3 }",
          "}",
        ].join("\n") + "\n",
      );

      const r1 = await runC80(["body", "impl C1", "--lang", "rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.equal(r1.code, 0, `bare 'impl C1' (impl/*block*/C1 in ops.rs) failed: ${r1.stdout}\n${r1.stderr}`);
      assert.equal(r1.json.result.file, opsFile);
      assert.equal(r1.json.result.kind, "impl");

      const r2 = await runC80(["body", "impl C2", "--lang", "rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.equal(r2.code, 0, `bare 'impl C2' (impl//line\\nC2 in ops.rs) failed: ${r2.stdout}\n${r2.stderr}`);
      assert.equal(r2.json.result.file, opsFile);
      assert.equal(r2.json.result.kind, "impl");

      const r3 = await runC80(["body", "impl G1", "--lang", "rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.equal(r3.code, 0, `bare 'impl G1' (impl/*block*/<T: Clone> G1<T> in ops.rs) failed: ${r3.stdout}\n${r3.stderr}`);
      assert.equal(r3.json.result.file, opsFile);
      assert.equal(
        r3.json.result.symbol,
        "impl<T: Clone> G1<T>",
        `extractRustImplDiskHeader must preserve generic bounds across comment-adjacent impl/*block*/<T: Clone>, got '${r3.json.result.symbol}'`,
      );
    } finally {
      await stopAndCleanSandbox(sb);
    }
  },
);
