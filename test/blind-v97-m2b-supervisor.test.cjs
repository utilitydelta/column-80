// Blind oracle, session-v97 milestone M2b: the per-user model-server supervisor.
//
// CONTRACT. session-v97/m2-surface.md "M2b — supervisor" plus amendment D1
// (`ready` carries genPid/fimPid). The design it ports and the S1-S9 matrix are
// session-v97/spikes/lifecycle/README.md; spikes/lifecycle/test.js and
// fake-server.js show the matrix as it ran. Every assertion message names the
// clause it pins.
//
// WHAT THIS ORACLE READ. The contract, the spike README, test.js, fake-server.js,
// window.js, and the PUBLIC data of src/core/catalogue.ts (row ids, artifacts,
// launch args). It never read the spike's supervisor.js/client.js/common.js nor
// src/core/supervisor/**.
//
// BINDING. The contract names a wire protocol and a spawn recipe but no module
// exports, so this file binds to the PROTOCOL: it spawns the built entry
// `dist/supervisor.js` exactly as the contract says a window does
// (process.execPath, ELECTRON_RUN_AS_NODE=1, detached, stdio to a log file in
// the runtime dir) and speaks newline JSON to its socket. No dist/supervisor.js
// -> every row skips with the reason. NOTE: a stale dist is tested as-is; run
// `npm run build` first.
//
// SEAMS THE CONTRACT LEAVES OPEN, AND WHAT THIS FILE ASSUMES (all in KNOBS):
//   1. Socket path: E7 names the DIRECTORY (/run/user/<uid>/column80 when that
//      parent exists and is ours, else /tmp/column80-<uid>) but not the file. This
//      file finds the one socket-type entry in that dir (any name).
//   2. Runtime-dir override (E7): COLUMN80_RUNTIME_DIR, honoured only with
//      COLUMN80_SUPERVISOR_TEST=1. Read as THE socket dir itself (not a parent to
//      which "column80" is appended). Every row sets both, so no row but the
//      uid-rule row touches the real dir; that row skips if a supervisor or a
//      stale socket is already there, and removes what it created.
//   E8: every test variable is COLUMN80_SUPERVISOR_TEST*; the scenario tag that
//      lets drain find a scenario's processes is COLUMN80_SUPERVISOR_TEST_BLIND_TAG.
//   E9: the fake server lives INSIDE the store (each scenario dir is under
//      <store>/blind/), a regular file owned by the uid.
//   C10: lock bodies seeded by S5b are {pid, start, nonce}.
//   E10: a supervisor never unlinks a stale socket (EADDRINUSE -> exit 0); only a
//      window holding the spawn lock does, so S6/S9/E10 rows recover through
//      connectOrSpawn.
//   3. Store: COLUMN80_STORE_DIR (contract: defaultStoreDir). Seeded with SPARSE
//      files of each pinned artifact's exact size at <store>/objects/<sha256>
//      (no hash would match; a start-time re-hash of 14 GB is not expected).
//   4. Fake llama-server: E6 names the family `COLUMN80_SUPERVISOR_TEST_*`,
//      honoured only with COLUMN80_SUPERVISOR_TEST=1 in a non-release build. This
//      file sets COLUMN80_SUPERVISOR_TEST=1 and COLUMN80_SUPERVISOR_TEST_SERVER =
//      the fake's path (name taken from the built bundle's env strings). A copy
//      is also placed at <store>/runtimes/<archive sha256>/llama-b13435/llama-server
//      in case the implementation resolves it from the store layout.
//   5. Catalogue: the supervisor's COMPILED-IN catalogue (contract); rows are
//      chosen from the real CATALOGUE (llama-server, linux-x64, with fim).
//   6. idleMs: the contract makes it a constant (10 min). The test sets env
//      COLUMN80_SUPERVISOR_IDLE_MS, COLUMN80_SUPERVISOR_TEST_IDLE_MS and argv
//      `--idle-ms <n>` (the spike's spelling). A supervisor proto other than 1 is
//      COLUMN80_SUPERVISOR_TEST_PROTO (name from the built bundle).
//   7. `status`: E2 shape {ev:"status", id?, setup?, genPort?, genPid?, fimPort?,
//      fimPid?, state}. State after `stop` is unnamed: "idle" or "down" accepted.
//   8. Whether `stop` broadcasts `down` is unnamed: not asserted.
//   9. A window sends `hello` before anything else (assumed; always done here).
//  10. Crash restarts are AUTOMATIC after ready; a death while loading is an
//      `error`, never retried automatically (E3).
//  11. E4's marker `{proto, at}`: which proto it records (the retired supervisor's
//      or the newer hello's) is unnamed; only "a proto-1 window holds" is asserted.
//  12. E6: the client API reports store-mismatch either by rejecting
//      connectOrSpawn or by rejecting the first ensure; both are accepted.
//
// CLIENT ROWS (amendments E1-E6). src/core/supervisor/supervisorClient.ts is
// bound through its exports only: connectOrSpawn(opts) -> {proto, version,
// ensure, stop, status, on, close}, SupervisorVersionError, SupervisorRequestError,
// RETIRED_HOLD_MS. They cover the spawn lock (S5a/b), a higher-proto supervisor,
// the E4 marker, E5 (no self re-ensure) and E6 (store-mismatch).
//
// HERMETIC. Temp dirs under /tmp (short socket paths), a fake llama-server (node
// script: /health 503 then {"status":"ok"} after a delay, /crash, 400 ms exit
// after SIGTERM so overlap is observable - the spike's falsifier lesson), no GPU,
// no network. Every process this file causes carries the temp root in its argv
// or environ; each row drains its scenario (windows close, idle exit) and a
// final row asserts nothing was left that needed a SIGKILL.
//
// Run: SKIP_LIVE=1 node --test test/blind-v97-m2b-supervisor.test.cjs

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { bundleCore, sleep } = require("./.blind-util.cjs");

const REPO = path.resolve(__dirname, "..");
const SUP_JS = process.env.C80_BLIND_SUPERVISOR_JS || path.join(REPO, "dist", "supervisor.js");
const IDLE = 800;
const PROTO = 1;
const FAKE_DELAY = 250;
const FAKE_EXIT_DELAY = 400;
const KNOBS = {
  exeEnv: "COLUMN80_SUPERVISOR_TEST_SERVER",
  idleEnv: "COLUMN80_SUPERVISOR_IDLE_MS",
  testIdleEnv: "COLUMN80_SUPERVISOR_TEST_IDLE_MS",
  protoEnv: "COLUMN80_SUPERVISOR_TEST_PROTO",
  idleArgv: ["--idle-ms", String(IDLE)],
};

let SKIP = false;
if (process.platform !== "linux") SKIP = "linux only: the contract's M2b target and /proc token reaping";
else if (!fs.existsSync(SUP_JS)) SKIP = `${path.relative(REPO, SUP_JS)} is not built (M2b adds the esbuild entry; run npm run build)`;

// ---------------------------------------------------------------------------
// Catalogue (public data) and the rows the scenarios use

let CAT = null;
if (!SKIP) {
  try {
    const { mod, cleanup } = bundleCore("blind-v97-m2b", `export { CATALOGUE, FIM_ROW } from "../src/core/catalogue";\n`);
    test.after(cleanup);
    CAT = mod;
  } catch (e) {
    fs.rmSync(path.join(__dirname, ".blind-v97-m2b.entry.ts"), { force: true });
    fs.rmSync(path.join(__dirname, ".blind-v97-m2b.bundle.cjs"), { force: true });
    SKIP = `catalogue did not bundle: ${String(e.message || e).split("\n")[0]}`;
  }
}

const aliasOf = (launch) => { const i = launch.indexOf("--alias"); return i >= 0 ? launch[i + 1] : undefined; };
let ROWS = [];
if (CAT) {
  const seen = new Set();
  for (const r of CAT.CATALOGUE) {
    if (r.runtime !== "llama-server" || !r.gates.platforms.includes("linux-x64") || !r.fim || !r.fim.launch.length) continue;
    const a = aliasOf(r.launch);
    if (!a || seen.has(a)) continue;
    seen.add(a);
    ROWS.push({ id: r.id, alias: a, row: r });
  }
  if (ROWS.length < 3) SKIP = `need 3 llama-server linux-x64 rows with distinct aliases; catalogue has ${ROWS.length}`;
}
const [A, B, C] = ROWS;

// ---------------------------------------------------------------------------
// Temp root, fake server, store

const ROOT = SKIP ? null : fs.mkdtempSync(path.join(fs.existsSync("/tmp") ? "/tmp" : os.tmpdir(), "c80m2b-"));
const STORE = ROOT && path.join(ROOT, "store");
const FAKE_JS = ROOT && path.join(ROOT, "fake-llama-server.cjs");

const FAKE_SOURCE = `"use strict";
// Stand-in for llama-server (blind-v97-m2b). Role: --alias fim => fim, else gen.
const http = require("http"), fs = require("fs"), path = require("path");
const argv = process.argv.slice(2);
const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const ctl = arg("--ctl") || process.env.COLUMN80_SUPERVISOR_TEST_BLIND_CTL;
const port = Number(arg("--port"));
const alias = arg("--alias") || "?";
const role = alias === "fim" ? "fim" : "gen";
let mode = {}; try { mode = JSON.parse(fs.readFileSync(path.join(ctl, "mode.json"), "utf8")); } catch {}
const m = mode[role] || {};
const led = (o) => { try { fs.appendFileSync(path.join(ctl, "ledger.jsonl"), JSON.stringify({ pid: process.pid, role, alias, port, t: Date.now(), ...o }) + "\\n"); } catch {} };
led({ ev: "spawn", argv });
process.on("exit", (code) => led({ ev: "exit", code }));
const exitDelay = m.exitDelayMs ?? ${FAKE_EXIT_DELAY};
process.on("SIGTERM", () => setTimeout(() => process.exit(0), exitDelay));
process.on("SIGINT", () => setTimeout(() => process.exit(0), exitDelay));
let ready = false;
setTimeout(() => {
  ready = true; led({ ev: "ready" });
  if (m.crashAfterReadyMs != null) setTimeout(() => process.exit(3), m.crashAfterReadyMs);
}, m.delayMs ?? ${FAKE_DELAY});
if (m.crashAtMs != null) setTimeout(() => process.exit(4), m.crashAtMs);
http.createServer((req, res) => {
  res.setHeader("x-fake-pid", String(process.pid)); res.setHeader("x-fake-role", role); res.setHeader("content-type", "application/json");
  if (req.url === "/crash") { res.end("{}"); setImmediate(() => process.exit(3)); return; }
  if (req.url === "/health") {
    if (!ready) { res.statusCode = 503; res.end(JSON.stringify({ error: { code: 503, message: "Loading model" } })); return; }
    res.end(JSON.stringify({ status: "ok" })); return;
  }
  if (req.url === "/v1/models") { res.end(JSON.stringify({ data: [{ id: alias }] })); return; }
  res.statusCode = 404; res.end("{}");
}).listen(port, "127.0.0.1");
`;

function writeExe(file, extra) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_JS}" ${extra} "$@"\n`, { mode: 0o755 });
}

function seedStore() {
  const objs = path.join(STORE, "objects");
  fs.mkdirSync(objs, { recursive: true });
  const arts = [];
  for (const r of ROWS) for (const a of r.row.artifacts) if (!a.platform || a.platform === "linux-x64") arts.push(a);
  arts.push(CAT.FIM_ROW.artifact);
  for (const a of arts) {
    const p = path.join(objs, a.sha256);
    if (fs.existsSync(p)) continue;
    const fd = fs.openSync(p, "w");
    fs.ftruncateSync(fd, a.sizeBytes); // sparse: exact size, no disk
    fs.closeSync(fd);
  }
  for (const a of A.row.artifacts) {
    if (a.platform !== "linux-x64") continue;
    const dir = path.join(STORE, "runtimes", a.sha256, "llama-b13435");
    writeExe(path.join(dir, "llama-server"), "");
  }
}

if (ROOT) {
  fs.writeFileSync(FAKE_JS, FAKE_SOURCE);
  seedStore();
}

// ---------------------------------------------------------------------------
// /proc helpers

function isZombie(pid) {
  try { return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] === "Z"; } catch { return true; }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  return !isZombie(pid);
}
function procsMatching(needle) {
  const out = [];
  for (const p of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(p) || Number(p) === process.pid) continue;
    let cmd = "";
    try { cmd = fs.readFileSync(`/proc/${p}/cmdline`, "latin1"); } catch { continue; }
    let hit = cmd.includes(needle);
    if (!hit) { try { hit = fs.readFileSync(`/proc/${p}/environ`, "latin1").includes(needle); } catch {} }
    if (hit && !isZombie(Number(p))) out.push({ pid: Number(p), cmd: cmd.split("\0").join(" ").slice(0, 200) });
  }
  return out;
}

// A 10 ms /proc sampler of live fake GEN servers (a server still exiting after
// SIGTERM counts). Fakes carry ROOT and --port in argv; the supervisor does not.
const SAMPLER = { cls: new Map(), lastSeen: new Map(), timeline: [], timer: null };
function sampleOnce() {
  const now = Date.now();
  let gens = 0;
  let entries;
  try { entries = fs.readdirSync("/proc"); } catch { return; }
  for (const p of entries) {
    if (!/^\d+$/.test(p)) continue;
    const pid = Number(p);
    let c = SAMPLER.cls.get(pid);
    if (!c || (c.kind === "no" && now - c.first < 300)) {
      let cmd;
      try { cmd = fs.readFileSync(`/proc/${p}/cmdline`, "latin1"); } catch { continue; }
      const kind = cmd.includes(ROOT) && cmd.includes("\0--port\0") ? (cmd.includes("\0--alias\0fim") ? "fim" : "gen") : "no";
      c = { kind, first: c ? c.first : now };
      SAMPLER.cls.set(pid, c);
    }
    if (c.kind === "no") continue;
    if (isZombie(pid)) continue;
    SAMPLER.lastSeen.set(pid, now);
    if (c.kind === "gen") gens++;
  }
  const last = SAMPLER.timeline[SAMPLER.timeline.length - 1];
  if (!last || last.n !== gens) SAMPLER.timeline.push({ t: now, n: gens });
}
function maxGenSince(t0) {
  let max = 0;
  for (let i = 0; i < SAMPLER.timeline.length; i++) {
    const e = SAMPLER.timeline[i];
    const next = SAMPLER.timeline[i + 1];
    if ((next ? next.t : Infinity) >= t0) max = Math.max(max, e.n);
  }
  return max;
}

// ---------------------------------------------------------------------------
// Windows (newline-JSON socket clients)

class Win {
  constructor(sock) { this.sock = sock; this.events = []; this.closed = false; this.buf = ""; }
  static open(sock, ms = 3000) {
    return new Promise((resolve, reject) => {
      const w = new Win(sock);
      const s = net.connect(sock);
      w.s = s;
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; s.destroy(); reject(new Error(`connect ${sock}: timeout`)); } }, ms);
      s.on("connect", () => { if (!done) { done = true; clearTimeout(timer); resolve(w); } });
      s.on("error", (e) => { w.err = e; if (!done) { done = true; clearTimeout(timer); reject(e); } });
      s.on("data", (d) => {
        w.buf += d.toString("utf8");
        let i;
        while ((i = w.buf.indexOf("\n")) >= 0) {
          const line = w.buf.slice(0, i); w.buf = w.buf.slice(i + 1);
          if (!line.trim()) continue;
          try { w.events.push({ ...JSON.parse(line), _t: Date.now() }); } catch { w.events.push({ _raw: line, _t: Date.now() }); }
        }
      });
      s.on("close", () => { w.closed = true; w.closedAt = Date.now(); });
    });
  }
  send(o) { if (!this.closed) this.s.write(JSON.stringify(o) + "\n"); }
  mark() { return this.events.length; }
  find(pred, from = 0) { for (let i = from; i < this.events.length; i++) if (pred(this.events[i])) return this.events[i]; return undefined; }
  brief(from = 0) {
    return JSON.stringify(this.events.slice(from).filter((e) => e.ev !== "log").map(({ _t, ...e }) => e)).slice(0, 700);
  }
  async wait(pred, ms, what, from = 0) {
    const end = Date.now() + ms;
    for (;;) {
      const e = this.find(pred, from);
      if (e) return e;
      if (this.closed) { await sleep(20); const late = this.find(pred, from); if (late) return late; assert.fail(`${what}: socket closed first; events since: ${this.brief(from)}`); }
      if (Date.now() > end) assert.fail(`${what}: not seen within ${ms} ms; events since: ${this.brief(from)}${this.closed ? " [socket closed]" : ""}`);
      await sleep(10);
    }
  }
  lastReady() { for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].ev === "ready") return this.events[i]; return undefined; }
  close() { this.s.destroy(); }
}

async function hello(w, proto = PROTO) {
  const m = w.mark();
  w.send({ op: "hello", proto, client: "blind-oracle-m2b" });
  return w.wait((e) => e.ev === "hello", 3000, `hello{proto:${proto}} reply`, m);
}
async function ensure(w, row, { mode = "attach", autocomplete = false, extra = {}, setupExtra = {}, ms = 8000 } = {}) {
  const m = w.mark();
  w.send({ op: "ensure", mode, setup: { rowId: row.id || row, autocomplete, ...setupExtra }, ...extra });
  const e = await w.wait((x) => x.ev === "ready" || x.ev === "error", ms, `ensure(${mode}, ${row.id || row}) -> ready|error`, m);
  return e;
}
async function ensureReady(w, row, opts = {}) {
  const e = await ensure(w, row, opts);
  assert.equal(e.ev, "ready", `ensure(${opts.mode || "attach"}, ${row.id}) must answer ready; got ${JSON.stringify(e)}`);
  return e;
}

function httpGet(port, p) {
  return new Promise((resolve) => {
    const q = http.get({ host: "127.0.0.1", port, path: p, timeout: 1500 }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    q.on("error", () => resolve({ status: 0, headers: {}, body: "" }));
    q.on("timeout", () => { q.destroy(); resolve({ status: 0, headers: {}, body: "" }); });
  });
}
async function until(fn, ms, step = 20) { const end = Date.now() + ms; for (;;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(step); } }

// ---------------------------------------------------------------------------
// Scenarios: one temp runtime dir + ctl dir each, drained at the end

const LEFTOVERS = [];
let SEQ = 0;

class Scenario {
  constructor(tag) {
    this.tag = tag;
    this.dir = path.join(STORE, "blind", `s${SEQ++}`); // inside the store: E9 containment for the fake exe
    this.xdg = path.join(this.dir, "x");
    this.ctl = path.join(this.dir, "c");
    for (const d of [this.xdg, this.ctl]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    // A node script with a shebang: runs whether the supervisor execs it directly
    // or hands it to process.execPath.
    this.exe = path.join(this.dir, "llama-server.cjs");
    fs.writeFileSync(this.exe, `#!${process.execPath}\nprocess.argv.splice(2, 0, "--ctl", ${JSON.stringify(this.ctl)});\nrequire(${JSON.stringify(FAKE_JS)});\n`, { mode: 0o755 });
    this.runtimeDir = path.join(this.xdg, "column80");
    this.sups = [];
    this.wins = [];
    this.sessions = [];
    this.t0 = Date.now();
  }
  env() {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    Object.assign(env, {
      ELECTRON_RUN_AS_NODE: "1",
      COLUMN80_STORE_DIR: STORE,
      COLUMN80_SUPERVISOR_TEST: "1",
      [KNOBS.exeEnv]: this.exe,
      [KNOBS.idleEnv]: String(IDLE),
      [KNOBS.testIdleEnv]: String(IDLE),
      COLUMN80_RUNTIME_DIR: this.runtimeDir,
      COLUMN80_SUPERVISOR_TEST_BLIND_CTL: this.ctl,
      COLUMN80_SUPERVISOR_TEST_BLIND_TAG: this.dir,
    });
    return env;
  }
  mode(m) { fs.writeFileSync(path.join(this.ctl, "mode.json"), JSON.stringify(m)); }
  // The contract's spawn recipe: process.execPath, ELECTRON_RUN_AS_NODE=1,
  // detached, stdio to a log file in the runtime dir.
  spawnSup(extraEnv = {}) {
    let logDir = this.runtimeDir;
    try { fs.mkdirSync(logDir, { recursive: true, mode: 0o700 }); } catch { logDir = this.dir; }
    try { fs.accessSync(logDir, fs.constants.W_OK); } catch { logDir = this.dir; }
    this.logFile = path.join(logDir, "supervisor.log");
    const fd = fs.openSync(this.logFile, "a");
    const child = spawn(process.execPath, [SUP_JS, ...KNOBS.idleArgv], { env: { ...this.env(), ...extraEnv }, detached: true, stdio: ["ignore", fd, fd] });
    fs.closeSync(fd);
    child.exited = false;
    child.on("exit", (code, sig) => { child.exited = true; child.exitAt = Date.now(); child.exitCode2 = code; child.exitSig = sig; });
    child.on("error", () => { child.exited = true; });
    child.unref();
    this.sups.push(child);
    return child;
  }
  spawnSupRaw() { // for refusal rows: the runtime dir is prepared by the row, never touched here
    this.logFile = path.join(this.dir, "supervisor.log");
    const fd = fs.openSync(this.logFile, "a");
    const child = spawn(process.execPath, [SUP_JS, ...KNOBS.idleArgv], { env: this.env(), detached: true, stdio: ["ignore", fd, fd] });
    fs.closeSync(fd);
    child.exited = false;
    child.on("exit", (code, sig) => { child.exited = true; child.exitAt = Date.now(); child.exitCode2 = code; child.exitSig = sig; });
    child.unref();
    this.sups.push(child);
    return child;
  }
  socket() {
    try {
      for (const n of fs.readdirSync(this.runtimeDir)) {
        const p = path.join(this.runtimeDir, n);
        try { if (fs.lstatSync(p).isSocket()) return p; } catch {}
      }
    } catch {}
    return null;
  }
  async listening(ms = 6000) {
    let sock = null;
    const ok = await until(async () => {
      sock = this.socket();
      if (!sock) return false;
      try { const w = await Win.open(sock, 500); w.close(); return true; } catch { return false; }
    }, ms, 25);
    assert.ok(ok, `supervisor must listen on a socket in ${this.runtimeDir} (contract: rendezvous) within ${ms} ms; log: ${this.log().slice(-600)}`);
    return sock;
  }
  async start() { const sup = this.spawnSup(); const sock = await this.listening(); return { sup, sock }; }
  async win(sock = this.socket(), proto = PROTO) {
    const w = await Win.open(sock);
    this.wins.push(w);
    const h = await hello(w, proto);
    return { w, h };
  }
  log() { try { return fs.readFileSync(this.logFile, "utf8"); } catch { return ""; } }
  ledger() {
    try { return fs.readFileSync(path.join(this.ctl, "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  }
  spawns(role = "gen") { return this.ledger().filter((e) => e.ev === "spawn" && e.role === role); }
  // Max simultaneous live gen servers from the fakes' own spawn/exit records
  // (end = exit record, else the sampler's last sighting, else now if alive).
  maxGenOverlap() {
    const led = this.ledger();
    const iv = [];
    for (const s of led.filter((e) => e.ev === "spawn" && e.role === "gen")) {
      const x = led.find((e) => e.ev === "exit" && e.pid === s.pid);
      let end = x ? x.t : SAMPLER.lastSeen.get(s.pid);
      if (pidAlive(s.pid)) end = Infinity;
      iv.push([s.t, end ?? s.t]);
    }
    const pts = [];
    for (const [a, b] of iv) { pts.push([a, 1]); pts.push([b, -1]); }
    pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    let n = 0, max = 0;
    for (const [, d] of pts) { n += d; max = Math.max(max, n); }
    return Math.max(max, maxGenSince(this.t0));
  }
  liveGens() { return this.spawns("gen").filter((s) => pidAlive(s.pid)); }
  async drain() {
    for (const w of this.wins) w.close();
    for (const ss of this.sessions) { try { ss.close(); } catch {} }
    const gone = await until(() => this.sups.every((s) => s.exited) && procsMatching(this.dir).length === 0, IDLE + 3500, 50);
    if (!gone) {
      const left = procsMatching(this.dir);
      const sups = this.sups.filter((s) => !s.exited).map((s) => s.pid);
      LEFTOVERS.push({ scenario: this.tag, supervisors: sups, procs: left.map((p) => `${p.pid}: ${p.cmd}`) });
      for (const p of left) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
      for (const s of this.sups) { try { process.kill(s.pid, "SIGKILL"); } catch {} }
      await until(() => procsMatching(this.dir).length === 0, 2000);
    }
  }
}

async function withScenario(tag, opts, fn) {
  const sc = new Scenario(tag, opts);
  try { await fn(sc); } finally { await sc.drain(); }
}

const T = (name, fn) => test(name, { skip: SKIP, timeout: 30000 }, fn);

test.before(() => { if (!SKIP) SAMPLER.timer = setInterval(sampleOnce, 10); });
test.after(async () => {
  if (SAMPLER.timer) clearInterval(SAMPLER.timer);
  if (!ROOT) return;
  for (const p of procsMatching(ROOT)) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
  await sleep(100);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Rendezvous and the runtime dir (G14)

T("E7 test hook: with COLUMN80_SUPERVISOR_TEST=1 the socket is in COLUMN80_RUNTIME_DIR, created 0700; hello answers proto 1 and a version", async () => {
  await withScenario("rdir", {}, async (sc) => {
    const sup = sc.spawnSupRaw(); // the dir does not exist: the supervisor creates it
    const sock = await sc.listening();
    assert.equal(path.dirname(sock), sc.runtimeDir, "E7: the socket lives in COLUMN80_RUNTIME_DIR (test hooks on)");
    const st = fs.statSync(sc.runtimeDir);
    assert.equal(st.mode & 0o777, 0o700, "M2b rendezvous: runtime dir created with mode 0700");
    assert.equal(st.uid, process.getuid(), "M2b rendezvous: runtime dir owned by this uid");
    const { h } = await sc.win(sock);
    assert.equal(h.proto, PROTO, "M2b messages: {ev:'hello', proto} answers a proto-1 hello with proto 1");
    assert.equal(typeof h.version, "string", "M2b messages: {ev:'hello', proto, version} carries a version string");
    assert.equal(sup.exited, false, "supervisor stays up while a window is connected");
  });
});

function uidRuntimeDir() {
  const uid = process.getuid();
  try { const st = fs.statSync(`/run/user/${uid}`); if (st.isDirectory() && st.uid === uid) return `/run/user/${uid}/column80`; } catch {}
  return `/tmp/column80-${uid}`;
}

T("E7 uid rule: without COLUMN80_SUPERVISOR_TEST the socket dir comes from the uid; COLUMN80_RUNTIME_DIR, XDG_RUNTIME_DIR and TMPDIR are ignored", async (t) => {
  const real = uidRuntimeDir();
  const existed = fs.existsSync(real);
  const sockIn = (d) => { try { return fs.readdirSync(d).map((n) => path.join(d, n)).find((p) => fs.lstatSync(p).isSocket()) || null; } catch { return null; } };
  const pre = sockIn(real);
  if (pre) { t.skip(`a socket already exists in the real ${real}; not disturbing it`); return; }
  await withScenario("uidrule", {}, async (sc) => {
    const env = { ...sc.env(), XDG_RUNTIME_DIR: sc.xdg, TMPDIR: sc.xdg };
    delete env.COLUMN80_SUPERVISOR_TEST;
    sc.logFile = path.join(sc.dir, "supervisor.log");
    const fd = fs.openSync(sc.logFile, "a");
    const sup = spawn(process.execPath, [SUP_JS, ...KNOBS.idleArgv], { env, detached: true, stdio: ["ignore", fd, fd] });
    fs.closeSync(fd);
    sup.exited = false;
    sup.on("exit", () => { sup.exited = true; });
    sup.unref();
    sc.sups.push(sup);
    let sock = null;
    try {
      const up = await until(() => (sock = sockIn(real)) !== null || sup.exited, 6000, 25);
      assert.ok(up && sock, `E7: without test hooks the socket is in ${real}; log: ${sc.log().slice(-300)}`);
      const w = await Win.open(sock);
      sc.wins.push(w);
      const h = await hello(w);
      assert.equal(h.proto, PROTO, "the supervisor in the uid dir answers");
      assert.equal(sockIn(sc.runtimeDir), null, "E7: COLUMN80_RUNTIME_DIR is ignored without COLUMN80_SUPERVISOR_TEST=1");
      w.close();
    } finally {
      if (!sup.exited) { try { process.kill(sup.pid, "SIGTERM"); } catch {} }
      await until(() => sup.exited, 3000);
      if (!sup.exited) { try { process.kill(sup.pid, "SIGKILL"); } catch {} await until(() => sup.exited, 1000); }
      // remove only what this row created in the real dir
      const left = sockIn(real);
      if (left) {
        let live = false;
        try { const x = await Win.open(left, 300); x.close(); live = true; } catch {}
        if (!live) fs.rmSync(left, { force: true });
      }
      if (!existed) { try { fs.rmdirSync(real); } catch {} }
    }
  });
});

// Positive control: the same binary, env and spawn recipe DO listen in a good
// dir, so a refusal below is the dir check and not a binary that never listens.
async function positiveControl(tag) {
  await withScenario(`${tag}-ctl`, {}, async (sc) => {
    fs.mkdirSync(sc.runtimeDir, { recursive: true, mode: 0o700 });
    const sup = sc.spawnSupRaw();
    const sock = await sc.listening();
    const { h } = await sc.win(sock);
    assert.equal(h.proto, PROTO, "positive control: the supervisor answers hello in a 0700 dir it owns");
    assert.equal(sup.exited, false, "positive control: and stays up");
  });
}

T("G14: a runtime dir with group or other permission bits is refused (no socket, dir untouched, supervisor exits)", async () => {
  await positiveControl("perm");
  for (const bad of [0o750, 0o701]) {
    await withScenario(`perm${bad.toString(8)}`, {}, async (sc) => {
      fs.mkdirSync(sc.runtimeDir, { recursive: true });
      fs.chmodSync(sc.runtimeDir, bad);
      const sup = sc.spawnSupRaw();
      const exited = await until(() => sup.exited, 5000);
      assert.ok(exited, `G14: a supervisor must refuse runtime dir mode ${bad.toString(8)} and exit; still running. log: ${sc.log().slice(-400)}`);
      assert.equal(sc.socket(), null, `G14: no socket created in a mode-${bad.toString(8)} dir`);
      assert.equal(fs.statSync(sc.runtimeDir).mode & 0o777, bad, `G14: refuse, not repair: the mode-${bad.toString(8)} dir is left as found`);
    });
  }
});

T("G14: a runtime dir not owned by this uid is refused", async (t) => {
  await positiveControl("owner");
  await withScenario("owner", {}, async (sc) => {
    if (process.getuid() === 0) {
      fs.mkdirSync(sc.runtimeDir, { recursive: true, mode: 0o700 });
      fs.chownSync(sc.runtimeDir, 65534, 65534);
    } else {
      // No unprivileged way to own a foreign dir: point column80 at /root
      // (root-owned 0700). A supervisor that skips the owner check also fails
      // here (EACCES), so this row is weak for non-root runs.
      let st; try { st = fs.statSync("/root"); } catch { t.skip("no /root to stand in for a foreign-owned dir"); return; }
      if (st.uid === process.getuid()) { t.skip("/root is ours"); return; }
      fs.symlinkSync("/root", sc.runtimeDir);
    }
    const sup = sc.spawnSupRaw();
    const exited = await until(() => sup.exited, 5000);
    assert.ok(exited, `G14: a supervisor must refuse a runtime dir owned by another uid and exit. log: ${sc.log().slice(-400)}`);
    assert.equal(sc.socket(), null, "G14: no socket in a foreign-owned dir");
  });
});

T("listen mutex: a second supervisor on a live socket exits; the first keeps serving on the same socket", async () => {
  await withScenario("mutex", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    const second = sc.spawnSup();
    const exited = await until(() => second.exited, 5000);
    assert.ok(exited, "spike design (verbatim): a second supervisor finds a live one answering and exits");
    assert.equal(second.exitCode2, 0, "E10: EADDRINUSE -> exit 0");
    assert.equal(sup.exited, false, "the first supervisor is unaffected");
    assert.equal(sc.socket(), sock, "the live socket file was not removed by the second supervisor (stale check only after a refused connect)");
    const { w } = await sc.win(sock);
    await ensureReady(w, A);
    assert.equal(sc.spawns().length, 1, "one gen server");
  });
});

// ---------------------------------------------------------------------------
// S1/S2: one supervisor for N windows; ready shape (D1); log relay

T("S1/S2 + D1 + log relay: N windows share one supervisor and one gen server; ready carries genPort/genPid; a dropped lease changes nothing", async () => {
  await withScenario("nwin", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    const N = 5;
    const ws = (await Promise.all(Array.from({ length: N }, () => sc.win(sock)))).map((x) => x.w);
    const t0 = Date.now();
    const readies = await Promise.all(ws.map((w) => ensureReady(w, A)));
    assert.equal(sc.spawns().length, 1, `S1: ${N} concurrent ensure(attach) start exactly ONE gen server; spawns: ${JSON.stringify(sc.spawns().map((s) => s.pid))}`);
    assert.equal(sc.spawns("fim").length, 0, "autocomplete:false starts no FIM server");
    const r0 = readies[0];
    for (const r of readies) {
      assert.equal(r.genPort, r0.genPort, "S1: every window gets the same genPort");
      assert.equal(r.genPid, r0.genPid, "D1: every window gets the same genPid");
      assert.deepEqual(r.gen, r0.gen, "M2b ready.gen identifies one server generation for all windows");
    }
    assert.ok(Number.isInteger(r0.genPort) && r0.genPort > 0, `M2b ready.genPort is a port number; got ${r0.genPort}`);
    assert.ok(Number.isInteger(r0.genPid) && r0.genPid > 0, `D1 ready.genPid is a pid; got ${r0.genPid}`);
    assert.ok("gen" in r0, "M2b ready carries gen");
    assert.equal(r0.setup && r0.setup.rowId, A.id, "M2b ready.setup echoes the rowId");
    assert.equal(r0.setup && r0.setup.autocomplete, false, "M2b ready.setup echoes autocomplete");
    assert.equal(r0.fimPort, undefined, "fimPort absent without autocomplete");
    assert.equal(r0.fimPid, undefined, "fimPid absent without autocomplete");
    assert.equal(r0.genPid, sc.spawns()[0].pid, "D1: genPid is the pid of the launched server process");
    const h = await httpGet(r0.genPort, "/health");
    assert.equal(h.status, 200, "ready is announced only after /health ok");
    assert.equal(Number(h.headers["x-fake-pid"]), r0.genPid, "D1: genPort is served by genPid");
    assert.ok(ws.some((w) => w.find((e) => e.ev === "starting")), "M2b messages: {ev:'starting', setup} precedes a cold start's ready");
    const spawnArgv = sc.spawns()[0].argv;
    const hi = spawnArgv.indexOf("--host");
    assert.equal(spawnArgv[hi + 1], "127.0.0.1", "launch binds 127.0.0.1 (loopback)");
    assert.equal(spawnArgv[spawnArgv.indexOf("--port") + 1], String(r0.genPort), "the server listens on the announced genPort");
    assert.equal(spawnArgv[spawnArgv.indexOf("--alias") + 1], A.alias, "the server launched is the rowId's compiled-in row");
    // ev:"log" relay of [runtime] lines, and the log file in the runtime dir
    const logged = ws.some((w) => w.events.some((e) => e.ev === "log" && JSON.stringify(e).includes("[runtime]")));
    assert.ok(logged, `M2b: [runtime] lines are relayed to each window via ev:"log"; w0 got: ${JSON.stringify(ws[0].events.filter((e) => e.ev === "log")).slice(0, 300)}`);
    assert.ok(ws.every((w) => w.events.some((e) => e.ev === "log")), "M2b: ev:'log' is relayed to EACH window's channel");
    assert.match(sc.log(), /\[runtime\]/, "M2b: [runtime] lines go to the supervisor's log file (its stdio)");
    // S2: drop one lease (kernel close == kill -9 of a window)
    const marks = ws.map((w) => w.mark());
    ws[0].close();
    await sleep(600);
    for (let i = 1; i < N; i++) {
      assert.equal(ws[i].find((e) => e.ev === "down" || e.ev === "starting", marks[i]), undefined, "S2: other windows see no down/restart when one window dies");
      assert.equal(ws[i].closed, false, "S2: other windows stay connected");
    }
    assert.ok(pidAlive(r0.genPid), "S2: the gen server keeps running");
    const again = await ensureReady(ws[1], A);
    assert.equal(again.genPid, r0.genPid, "S2: attach after a dropped lease reuses the running server");
    assert.equal(sc.spawns().length, 1, "S2: no restart");
    assert.equal(sup.exited, false);
    assert.ok(Date.now() - t0 < 8000);
  });
});

// ---------------------------------------------------------------------------
// S7/S8: attach vs switch; never two gen servers

T("S7 attach vs switch: attach uses the running server; switch to the same setup is a no-op; switch to another restarts once, every window follows, never two gen alive", async () => {
  await withScenario("switch", {}, async (sc) => {
    const { sock } = await sc.start();
    const ws = (await Promise.all([1, 2, 3].map(() => sc.win(sock)))).map((x) => x.w);
    const rA = (await Promise.all(ws.map((w) => ensureReady(w, A))))[0];
    const att = await ensureReady(ws[2], B, { mode: "attach" });
    assert.equal(att.setup.rowId, A.id, "M2b attach: uses whatever server is running (setup stays A)");
    assert.equal(att.genPid, rA.genPid, "M2b attach: same server");
    assert.equal(sc.spawns().length, 1, "attach with a different setup starts nothing");
    const same = await ensureReady(ws[2], A, { mode: "switch" });
    assert.equal(same.genPid, rA.genPid, "switch to the running setup does not restart");
    assert.equal(sc.spawns().length, 1, "switch to the running setup does not restart");
    const marks = ws.map((w) => w.mark());
    const rB = await ensureReady(ws[2], B, { mode: "switch" });
    assert.equal(rB.setup.rowId, B.id, "M2b switch: ready names the new setup");
    assert.notEqual(rB.genPid, rA.genPid, "switch restarts on the new setup");
    for (const [i, w] of ws.entries()) {
      const e = await w.wait((x) => x.ev === "ready" && x.setup && x.setup.rowId === B.id, 3000, `S7: window ${i} follows the switch via ready`, marks[i]);
      assert.equal(e.genPid, rB.genPid);
      assert.equal(e.genPort, rB.genPort);
    }
    assert.equal(sc.spawns().length, 2, "S7: exactly one restart");
    assert.equal(pidAlive(rA.genPid), false, "S7: the old gen server is stopped");
    assert.equal(sc.spawns()[1].alias, B.alias, "the new server is row B's launch");
    assert.ok(sc.maxGenOverlap() <= 1, `M2b: never two gen servers alive (max seen ${sc.maxGenOverlap()})`);
  });
});

T("S8 racing switches: two windows switch to B then C; all converge on the last queued (C); never two gen alive", async () => {
  await withScenario("race", {}, async (sc) => {
    const { sock } = await sc.start();
    const ws = (await Promise.all([1, 2, 3].map(() => sc.win(sock)))).map((x) => x.w);
    await Promise.all(ws.map((w) => ensureReady(w, A)));
    ws[0].send({ op: "ensure", mode: "switch", setup: { rowId: B.id, autocomplete: false } });
    await sleep(30);
    ws[1].send({ op: "ensure", mode: "switch", setup: { rowId: C.id, autocomplete: false } });
    const ok = await until(() => ws.every((w) => { const r = w.lastReady(); return r && r.setup && r.setup.rowId === C.id; }), 10000);
    await sleep(FAKE_EXIT_DELAY + 300);
    assert.ok(ok, `S8: every window's latest ready is the last queued switch (C); got ${ws.map((w) => { const r = w.lastReady(); return r && r.setup && r.setup.rowId; })}`);
    const live = sc.liveGens();
    assert.equal(live.length, 1, `S8: one gen server left; live: ${JSON.stringify(live.map((s) => s.alias))}`);
    assert.equal(live[0].alias, C.alias, "S8: the survivor is C's");
    assert.ok(ws.every((w) => w.lastReady().genPid === live[0].pid), "S8: all windows agree on the survivor's pid");
    assert.ok(sc.maxGenOverlap() <= 1, `M2b: never two gen servers alive (max seen ${sc.maxGenOverlap()})`);
  });
});

// ---------------------------------------------------------------------------
// Autocomplete: FIM first; ready carries fimPort/fimPid; status; stop

T("autocomplete: FIM launched first and ready before gen; ready carries fimPort/fimPid; switching autocomplete off stops FIM", async () => {
  await withScenario("fim", {}, async (sc) => {
    const { sock } = await sc.start();
    const { w } = await sc.win(sock);
    const r = await ensureReady(w, A, { autocomplete: true });
    const fims = sc.spawns("fim"), gens = sc.spawns("gen");
    assert.equal(fims.length, 1, "M2b: two child servers when autocomplete is on (one FIM)");
    assert.equal(gens.length, 1, "M2b: two child servers when autocomplete is on (one gen)");
    const fimReady = sc.ledger().find((e) => e.ev === "ready" && e.pid === fims[0].pid);
    assert.ok(fims[0].t <= gens[0].t, "M2b/launch.ts order: the FIM server is launched FIRST");
    assert.ok(fimReady && fimReady.t <= gens[0].t, `launch.ts: FIM must be ready before the gen server starts (fim ready ${fimReady && fimReady.t}, gen spawn ${gens[0].t})`);
    assert.ok(Number.isInteger(r.fimPort) && r.fimPort > 0, `M2b ready.fimPort with autocomplete; got ${r.fimPort}`);
    assert.equal(r.fimPid, fims[0].pid, "D1: ready.fimPid is the FIM server's pid");
    assert.equal(r.genPid, gens[0].pid, "D1: ready.genPid is the gen server's pid");
    assert.notEqual(r.fimPort, r.genPort, "two servers, two ports");
    const fh = await httpGet(r.fimPort, "/health");
    assert.equal(fh.headers["x-fake-role"], "fim", "fimPort is served by the FIM server");
    assert.equal(Number(fh.headers["x-fake-pid"]), r.fimPid, "D1: fimPort is served by fimPid");
    assert.equal(r.setup.autocomplete, true, "ready.setup echoes autocomplete:true");
    const gArgv = gens[0].argv;
    for (const flag of A.row.fim.launch.filter((x) => x.startsWith("-"))) {
      assert.ok(gArgv.includes(flag), `launch.ts: with autocomplete the gen server runs the row's fim.launch (missing ${flag})`);
    }
    const rB = await ensureReady(w, B, { mode: "switch", autocomplete: false });
    assert.equal(rB.fimPort, undefined, "no fimPort after switching autocomplete off");
    const gone = await until(() => !pidAlive(r.fimPid) && !pidAlive(r.genPid), 3000);
    assert.ok(gone, "M2b: both servers stopped on switch");
    assert.equal(sc.liveGens().length, 1);
    assert.ok(sc.maxGenOverlap() <= 1, "M2b: never two gen servers alive");
  });
});

T("E2: status has the named shape and state; request ids are echoed; stop stops both servers, the supervisor and window stay, the next ensure starts again", async () => {
  await withScenario("stop", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    const { w } = await sc.win(sock);
    const status = async (id) => {
      const m = w.mark();
      w.send({ op: "status", id });
      const e = await w.wait((x) => x.ev === "status", 2000, `E2: {op:'status'} -> {ev:'status'}`, m);
      assert.equal(e.id, id, `E2: the status answering {op:'status', id:'${id}'} echoes the id; got ${JSON.stringify(e)}`);
      return e;
    };
    const s0 = await status("st-0");
    assert.equal(s0.state, "idle", `E2: state 'idle' before any ensure; got ${JSON.stringify(s0)}`);
    assert.equal(s0.genPort, undefined, "E2: no genPort while idle");
    let m = w.mark();
    w.send({ op: "ensure", id: "en-1", mode: "attach", setup: { rowId: A.id, autocomplete: true } });
    const r = await w.wait((e) => e.ev === "ready" || e.ev === "error", 8000, "ensure -> ready", m);
    assert.equal(r.ev, "ready");
    assert.equal(r.id, "en-1", "E2: the event answering a request echoes its id");
    const s1 = await status("st-1");
    assert.equal(s1.state, "ready", "E2: state 'ready'");
    assert.equal(s1.setup && s1.setup.rowId, A.id, "E2: status.setup.rowId");
    assert.equal(s1.setup && s1.setup.autocomplete, true, "E2: status.setup.autocomplete");
    assert.equal(s1.genPort, r.genPort, "E2: status.genPort");
    assert.equal(s1.genPid, r.genPid, "E2: status.genPid");
    assert.equal(s1.fimPort, r.fimPort, "E2: status.fimPort");
    assert.equal(s1.fimPid, r.fimPid, "E2: status.fimPid");
    m = w.mark();
    w.send({ op: "stop", id: "sp-1" });
    const stopped = await until(() => !pidAlive(r.genPid) && !pidAlive(r.fimPid), 4000);
    assert.ok(stopped, "M2b: stop stops BOTH child servers");
    await sleep(300);
    assert.equal(sup.exited, false, "stop stops the servers, not the supervisor (window still connected)");
    assert.equal(w.closed, false, "the window stays connected after stop");
    assert.equal(w.find((e) => e.ev === "starting", m), undefined, "stop does not restart anything");
    assert.equal(sc.spawns().length, 1, "stop is not a crash: no automatic restart");
    const s2 = await status("st-2");
    assert.ok(["idle", "down"].includes(s2.state), `E2: after stop the state is idle or down; got ${s2.state}`);
    assert.equal(s2.genPid, undefined, "E2: no genPid after stop");
    const r2 = await ensureReady(w, A);
    assert.notEqual(r2.genPid, r.genPid, "after stop, the next ensure starts a server again");
  });
});

// ---------------------------------------------------------------------------
// A window never passes argv/paths/URLs

T("a window never passes argv/paths: an unknown rowId gets ev:error; exe/args/url fields are ignored", async () => {
  await withScenario("noargv", {}, async (sc) => {
    const { sock } = await sc.start();
    const { w } = await sc.win(sock);
    for (const bad of ["no-such-row", "../../../etc/passwd", "/bin/sh"]) {
      const e = await ensure(w, bad);
      assert.equal(e.ev, "error", `M2b: ensure with unknown rowId ${JSON.stringify(bad)} answers {ev:'error'}; got ${JSON.stringify(e)}`);
      assert.equal(typeof e.reason, "string", "M2b {ev:'error', reason}");
    }
    assert.equal(sc.ledger().length, 0, "unknown rowIds launch nothing");
    const marker = path.join(sc.dir, "pwned");
    const evil = ["-c", `touch ${marker}`];
    const r = await ensureReady(w, A, {
      extra: { exe: "/bin/sh", args: evil, url: "http://203.0.113.1/", path: "/bin/sh" },
      setupExtra: { exe: "/bin/sh", args: evil, launch: evil, url: "http://203.0.113.1/", file: "/etc/passwd" },
    });
    await sleep(200);
    assert.equal(fs.existsSync(marker), false, "M2b: exe/args from a window are never executed");
    const s = sc.spawns();
    assert.equal(s.length, 1, "one server, from the compiled-in row");
    assert.equal(s[0].alias, A.alias, "the launch is the catalogue row's");
    assert.ok(!s[0].argv.includes("/etc/passwd") && !s[0].argv.some((x) => x.includes("touch")), "no window-supplied path or arg reaches argv");
    assert.ok(s[0].argv.some((x) => x.startsWith(path.join(STORE, "objects"))), `the model path comes from the store (COLUMN80_STORE_DIR): ${s[0].argv.join(" ").slice(0, 300)}`);
    assert.equal(r.genPid, s[0].pid);
  });
});

// ---------------------------------------------------------------------------
// Crashes

T("S4: a crash broadcasts down to every window; concurrent recovery restarts exactly once", async () => {
  await withScenario("crash", {}, async (sc) => {
    const { sock } = await sc.start();
    const ws = (await Promise.all([1, 2, 3].map(() => sc.win(sock)))).map((x) => x.w);
    const r = (await Promise.all(ws.map((w) => ensureReady(w, A))))[0];
    const marks = ws.map((w) => w.mark());
    await httpGet(r.genPort, "/crash");
    await Promise.all(ws.map((w, i) => w.wait((e) => e.ev === "down", 3000, `M2b: crash broadcasts {ev:'down'} to window ${i}`, marks[i])));
    const downs = ws.map((w, i) => w.find((e) => e.ev === "down", marks[i]));
    assert.ok(downs.every((d) => typeof d.reason === "string"), "M2b {ev:'down', reason}");
    // every window asks at once (the spike's next-request recovery)
    const backs = await Promise.all(ws.map((w) => ensureReady(w, A)));
    assert.ok(backs.every((b) => b.genPid === backs[0].genPid && b.genPid !== r.genPid), "S4: all windows re-attach to ONE new server");
    await sleep(500);
    assert.equal(sc.spawns().length, 2, `S4: exactly one restart; spawns ${sc.spawns().length}`);
    assert.ok(sc.maxGenOverlap() <= 1, "never two gen servers alive");
  });
});

T("crash backoff: at most 2 restarts in 60 s, then down 'crashed repeatedly', no automatic restart until the next ensure", async () => {
  await withScenario("backoff", {}, async (sc) => {
    sc.mode({ gen: { crashAfterReadyMs: 150 } });
    const { sock } = await sc.start();
    const { w } = await sc.win(sock);
    await ensureReady(w, A);
    const down = await w.wait((e) => e.ev === "down" && String(e.reason).startsWith("crashed repeatedly"), 15000, "M2b: after repeated crashes, {ev:'down', reason:'crashed repeatedly'}");
    const n = sc.spawns().length;
    assert.ok(n <= 3, `M2b: at most 2 restarts in 60 s (3 launches); saw ${n}`);
    assert.ok(n >= 2, `M2b: a crash is restarted automatically before giving up; saw ${n} launch(es)`);
    const m = w.mark();
    await sleep(2000);
    assert.equal(sc.spawns().length, n, "M2b: no automatic restart after 'crashed repeatedly'");
    assert.equal(sc.liveGens().length, 0, "nothing left running after giving up");
    assert.equal(w.find((e) => e.ev === "ready" || e.ev === "starting", m), undefined, "no ready/starting after giving up");
    sc.mode({});
    const r = await ensureReady(w, A);
    assert.equal(sc.spawns().length, n + 1, "M2b: the next ensure starts the server again");
    assert.ok(pidAlive(r.genPid));
    assert.ok(down._t > 0);
  });
});

T("E3: a server that dies while loading under an ensure is reported as error and not retried automatically; the next ensure retries", async () => {
  await withScenario("loadcrash", {}, async (sc) => {
    sc.mode({ gen: { crashAtMs: 100 } });
    const { sock } = await sc.start();
    const { w } = await sc.win(sock);
    const e = await ensure(w, A);
    assert.equal(e.ev, "error", `E3: a death while loading answers the ensure with {ev:'error'}; got ${JSON.stringify(e)}`);
    await sleep(2000);
    assert.equal(sc.spawns().length, 1, `E3: no automatic retry of a server that died while loading; saw ${sc.spawns().length} launches`);
    assert.equal(w.find((x) => x.ev === "ready"), undefined, "never ready");
    sc.mode({});
    const r = await ensureReady(w, A);
    assert.ok(pidAlive(r.genPid), "the next ensure retries");
  });
});

// ---------------------------------------------------------------------------
// Idle exit (S3)

T("S3 idle: stays up while any window is connected; exits idleMs after the last leaves, servers stopped first", async () => {
  await withScenario("idle", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    const a = (await sc.win(sock)).w, b = (await sc.win(sock)).w;
    const r = await ensureReady(a, A, { autocomplete: true });
    await ensureReady(b, A);
    a.close();
    await sleep(IDLE + 700);
    assert.equal(sup.exited, false, "M2b idle: stay up while >=1 window is connected");
    assert.ok(pidAlive(r.genPid) && pidAlive(r.fimPid), "M2b idle: servers stay loaded while a window is connected");
    const t0 = Date.now();
    b.close();
    const exited = await until(() => sup.exited, IDLE + 3000);
    assert.ok(exited, `M2b idle: supervisor exits idleMs(${IDLE}) after the last window leaves (idle knob: ${KNOBS.idleEnv} / ${KNOBS.idleArgv[0]})`);
    const took = sup.exitAt - t0;
    assert.ok(took >= IDLE - 100, `M2b idle: not before idleMs (${took} ms)`);
    assert.equal(pidAlive(r.genPid), false, "M2b idle: gen server stopped");
    assert.equal(pidAlive(r.fimPid), false, "M2b idle: FIM server stopped");
    const exits = sc.ledger().filter((e) => e.ev === "exit");
    assert.ok(exits.every((e) => e.t <= sup.exitAt + 50), "M2b idle: servers are stopped BEFORE the supervisor exits");
    assert.equal(procsMatching(sc.dir).length, 0, "nothing left behind");
  });
});

// ---------------------------------------------------------------------------
// S6: supervisor kill -9 -> stale socket, orphan reaping

const inoOf = (p) => { try { return fs.lstatSync(p).ino; } catch { return null; } };

T("S6 + E10: after kill -9 of the supervisor, a supervisor booted over the stale socket exits 0 without unlinking; windows recover through connectOrSpawn, the orphan is reaped, never two gen", async () => {
  needClient();
  await withScenario("stale", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    const ws = [(await sc.win(sock)).w, (await sc.win(sock)).w];
    const r = (await Promise.all(ws.map((w) => ensureReady(w, A))))[0];
    process.kill(sup.pid, "SIGKILL");
    await until(() => sup.exited && ws.every((w) => w.closed), 3000);
    assert.ok(ws.every((w) => w.closed), "windows see the socket close when the supervisor dies");
    const ino = inoOf(sock);
    assert.ok(ino !== null, "precondition: kill -9 leaves the socket file behind");
    assert.ok(pidAlive(r.genPid), "precondition: kill -9 leaves the gen server orphaned");
    const direct = sc.spawnSup();
    assert.ok(await until(() => direct.exited, 4000), "E10: a supervisor booted over a stale socket exits (EADDRINUSE)");
    assert.equal(direct.exitCode2, 0, "E10: EADDRINUSE -> exit 0");
    assert.equal(inoOf(sock), ino, "E10: the supervisor never unlinks the socket file");
    const counter = { spawns: 0, locked: 0 };
    const ss = await Promise.all([1, 2].map(() => clientOpen(sc, { counter })));
    assert.equal(counter.spawns, 1, "E10: a window holding the spawn lock replaces the stale socket and boots ONE supervisor");
    let r2 = null, lastErr = null;
    const ok = await until(async () => {
      try { r2 = await ss[0].ensure(setupOf(A), "attach"); return true; } catch (e) { lastErr = e; return false; }
    }, 5000, 100);
    assert.ok(ok, `S6: windows re-attach once the orphan is gone (E10: an orphan blocks ensure with an error until it exits); last error: ${lastErr && lastErr.message}`);
    const r3 = await ss[1].ensure(setupOf(A), "attach");
    assert.equal(r3.genPid, r2.genPid, "both windows share the new server");
    assert.notEqual(r2.genPid, r.genPid);
    assert.equal(pidAlive(r.genPid), false, "E1: the orphaned server is reaped by its launch token");
    assert.ok(sc.maxGenOverlap() <= 1, `M2b: never two gen servers alive (orphan vs new; max ${sc.maxGenOverlap()})`);
  });
});

T("E10: three concurrent boots over a stale socket end with exactly ONE supervisor", async () => {
  needClient();
  await withScenario("e10", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    process.kill(sup.pid, "SIGKILL");
    await until(() => sup.exited, 3000);
    const ino = inoOf(sock);
    assert.ok(ino !== null, "precondition: a stale socket file");
    const direct = [sc.spawnSup(), sc.spawnSup(), sc.spawnSup()];
    assert.ok(await until(() => direct.every((d) => d.exited), 5000), "E10: supervisors booted directly over a stale socket all exit");
    assert.deepEqual(direct.map((d) => d.exitCode2), [0, 0, 0], "E10: EADDRINUSE -> exit 0");
    assert.equal(inoOf(sock), ino, "E10: no supervisor unlinked the stale socket");
    const counter = { spawns: 0, locked: 0 };
    const ss = await Promise.all([1, 2, 3].map(() => clientOpen(sc, { counter })));
    await sleep(300);
    assert.equal(supervisorsOf(sc).length, 1, `E10: exactly one supervisor after 3 concurrent window boots; got ${JSON.stringify(supervisorsOf(sc))}`);
    assert.equal(counter.spawns, 1, `E10: one boot (onSpawn calls ${counter.spawns})`);
    { const x = await Win.open(sock, 1000); x.close(); } // the stale file was replaced by a live socket (inode numbers recycle, so connect is the check)
    const rs = await Promise.all(ss.map((x) => x.ensure(setupOf(A), "attach")));
    assert.ok(rs.every((x) => x.genPid === rs[0].genPid), "all three windows reach the same supervisor's server");
  });
});

// ---------------------------------------------------------------------------
// S9: a window arriving at the idle-exit instant

async function arrive(sc, row) {
  // the window path: connectOrSpawn, then ensure; a supervisor exiting under us is retried
  let last = null;
  for (let i = 0; i < 4; i++) {
    try {
      const ss = await clientOpen(sc, { timeoutMs: 5000 });
      return await ss.ensure(setupOf(row), "attach");
    } catch (e) { last = e; await sleep(100); }
  }
  assert.fail(`S9: the late window was never served: ${last && last.message}`);
}

T("S9: a window arriving around the idle-exit instant is served; never two gen alive", async () => {
  needClient();
  for (const off of [-30, 30]) {
    await withScenario(`s9${off}`, {}, async (sc) => {
      const { sock } = await sc.start();
      const { w } = await sc.win(sock);
      await ensureReady(w, A);
      w.close();
      await sleep(IDLE + off);
      const r = await arrive(sc, A);
      await sleep(FAKE_EXIT_DELAY + 200);
      assert.ok(pidAlive(r.genPid), `S9 (offset ${off} ms): the late window's server is alive`);
      assert.equal(sc.liveGens().length, 1, `S9 (offset ${off} ms): exactly one gen server`);
      assert.ok(sc.maxGenOverlap() <= 1, `S9 (offset ${off} ms): never two gen alive`);
    });
  }
});

// ---------------------------------------------------------------------------
// Protocol convergence

T("proto convergence: a higher-proto hello retires the supervisor after stopping its servers; an equal or lower one does not", async () => {
  await withScenario("protohigh", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    const { w } = await sc.win(sock);
    const r = await ensureReady(w, A, { autocomplete: true });
    const nw = await Win.open(sock);
    sc.wins.push(nw);
    nw.send({ op: "hello", proto: PROTO + 1, client: "blind-oracle-newer" });
    const exited = await until(() => sup.exited, 6000);
    assert.ok(exited, "M2b: a supervisor with a LOWER proto than a hello's retires");
    assert.equal(pidAlive(r.genPid), false, "M2b: it stops its gen server before retiring");
    assert.equal(pidAlive(r.fimPid), false, "M2b: it stops its FIM server before retiring");
    let connected = false;
    try { const x = await Win.open(sock, 500); x.close(); connected = true; } catch {}
    assert.equal(connected, false, "a retired supervisor no longer answers on the socket (the window spawns a new one)");
  });
  await withScenario("protolow", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    const { w } = await sc.win(sock);
    const r = await ensureReady(w, A);
    const old = await Win.open(sock);
    sc.wins.push(old);
    const h = await hello(old, PROTO - 1);
    assert.equal(h.proto, PROTO, "the supervisor answers an older window with its own proto (the window decides)");
    await sleep(800);
    assert.equal(sup.exited, false, "M2b: a supervisor retires only for a strictly newer proto");
    assert.ok(pidAlive(r.genPid), "an older hello does not stop the servers");
  });
});

// ---------------------------------------------------------------------------
// The client API (E1-E6): src/core/supervisor/supervisorClient.ts exports

let CLIENT = null, CLIENT_ERR = null;
const CLIENT_BUNDLE = path.join(__dirname, ".blind-v97-m2b-client.bundle.cjs");
if (!SKIP) {
  try {
    const { mod, cleanup } = bundleCore("blind-v97-m2b-client", `export * from "../src/core/supervisor/supervisorClient";\n`);
    test.after(cleanup);
    CLIENT = mod;
  } catch (e) {
    fs.rmSync(path.join(__dirname, ".blind-v97-m2b-client.entry.ts"), { force: true });
    fs.rmSync(CLIENT_BUNDLE, { force: true });
    CLIENT_ERR = String(e.message || e).split("\n")[0];
  }
}
function needClient() {
  assert.ok(CLIENT && typeof CLIENT.connectOrSpawn === "function", `E-amendments: supervisorClient.ts must export connectOrSpawn (${CLIENT_ERR || "missing export"})`);
}
// One window through the client. `spawns` counts onSpawn calls.
async function clientOpen(sc, opts = {}) {
  const counter = opts.counter || { spawns: 0, locked: 0 };
  const session = await CLIENT.connectOrSpawn({
    supervisorJs: SUP_JS,
    clientVersion: "0.0.0-blind",
    env: { ...sc.env(), ...(opts.env || {}) },
    timeoutMs: opts.timeoutMs ?? 8000,
    ...(opts.proto !== undefined ? { proto: opts.proto } : {}),
    ...(opts.supportedProtos ? { supportedProtos: opts.supportedProtos } : {}),
    hooks: { onSpawn: () => { counter.spawns++; }, onLocked: () => { counter.locked++; } },
  });
  sc.sessions.push(session);
  return session;
}
const supervisorsOf = (sc) => procsMatching(sc.dir).filter((p) => p.cmd.includes(path.basename(SUP_JS)));
const setupOf = (row, autocomplete = false) => ({ rowId: row.id, autocomplete });

let LOCK_NAME = null; // discovered by S5a: the file a window holds while spawning

T("S5a spawn lock: a window kill -9'd while holding the lock leaves it; then 3 concurrent clients break it and end with exactly ONE supervisor", async () => {
  needClient();
  await withScenario("s5a", {}, async (sc) => {
    const childJs = path.join(sc.dir, "dying-window.cjs");
    fs.writeFileSync(childJs, `const { connectOrSpawn } = require(${JSON.stringify(CLIENT_BUNDLE)});
connectOrSpawn({ supervisorJs: ${JSON.stringify(SUP_JS)}, clientVersion: "0.0.0-blind", env: process.env, timeoutMs: 5000,
  hooks: { onLocked: () => process.kill(process.pid, "SIGKILL") } }).catch(() => process.exit(2));
`);
    fs.mkdirSync(sc.runtimeDir, { recursive: true, mode: 0o700 });
    const before = new Set(fs.readdirSync(sc.runtimeDir));
    const dying = spawn(process.execPath, [childJs], { env: sc.env(), stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    dying.stderr.on("data", (d) => (stderr += d));
    const died = await new Promise((r) => dying.on("exit", (code, sig) => r(sig || `code ${code}`)));
    assert.equal(died, "SIGKILL", `precondition: the window died inside the lock (onLocked hook); stderr: ${stderr.slice(0, 400)}`);
    const fresh = fs.readdirSync(sc.runtimeDir).filter((n) => !before.has(n) && !n.endsWith(".tmp"));
    const lock = fresh.find((n) => { try { return typeof JSON.parse(fs.readFileSync(path.join(sc.runtimeDir, n), "utf8")).pid === "number"; } catch { return false; } });
    assert.ok(lock, `S5a precondition: the dead window's lock file {pid,t,nonce} is left in the runtime dir; new entries: ${JSON.stringify(fresh)}`);
    LOCK_NAME = lock;
    assert.equal(supervisorsOf(sc).length, 0, "precondition: the dying window spawned nothing");
    const counter = { spawns: 0, locked: 0 };
    const sessions = await Promise.all([1, 2, 3].map(() => clientOpen(sc, { counter })));
    await sleep(300);
    assert.equal(supervisorsOf(sc).length, 1, `S5a: exactly one supervisor after concurrent connectOrSpawn; got ${JSON.stringify(supervisorsOf(sc))}`);
    assert.equal(counter.spawns, 1, `S5a/S1: one supervisor boot per cold start (onSpawn calls: ${counter.spawns})`);
    const rs = await Promise.all(sessions.map((ss) => ss.ensure(setupOf(A), "attach")));
    assert.ok(rs.every((r) => r.genPid === rs[0].genPid), "all three share one gen server");
    assert.equal(sc.spawns().length, 1, "one gen server");
  });
});

function startTimeOf(pid) {
  try { return Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[19]); } catch { return undefined; }
}

T("S5b + C10: a lock whose holder is dead (or whose pid was reused) is broken, one supervisor, nothing signalled; a live holder with unknown start is never broken", async () => {
  needClient();
  const name = LOCK_NAME || "spawn.lock";
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const deadStart = await new Promise((r) => { const st = startTimeOf(dead.pid); dead.on("exit", () => r(st)); });
  const s1 = startTimeOf(1);
  const cases = {
    "dead pid": { pid: dead.pid, start: deadStart ?? 1, nonce: "d" },
    "pid=-1": { pid: -1, start: 1, nonce: "x" },
    "pid 1 reused (start differs)": { pid: 1, start: (s1 ?? 0) + 12345, nonce: "y" },
  };
  for (const [k, body] of Object.entries(cases)) {
    await withScenario(`s5b-${k}`, {}, async (sc) => {
      fs.mkdirSync(sc.runtimeDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(sc.runtimeDir, name), JSON.stringify(body));
      const counter = { spawns: 0, locked: 0 };
      const t0 = Date.now();
      await Promise.all([1, 2].map(() => clientOpen(sc, { counter })));
      await sleep(200);
      assert.equal(supervisorsOf(sc).length, 1, `S5b/C10 (${k}): exactly one supervisor`);
      assert.equal(counter.spawns, 1, `S5b/C10 (${k}): one boot`);
      assert.ok(pidAlive(1), `S5b (${k}): nothing is signalled on a lock pid`);
      assert.ok(Date.now() - t0 < 6000, `S5b (${k}): recovered promptly`);
    });
  }
  await withScenario("s5b-live", {}, async (sc) => {
    fs.mkdirSync(sc.runtimeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(sc.runtimeDir, name), JSON.stringify({ pid: 1, nonce: "z" }));
    const counter = { spawns: 0, locked: 0 };
    let err = null;
    try { await clientOpen(sc, { counter, timeoutMs: 1500 }); } catch (e) { err = e; }
    assert.ok(err, "C10a: a live holder with an unknown start keeps the lock; the window does not get past it");
    assert.equal(counter.spawns, 0, "C10a: the lock is never broken, so nothing is spawned");
    assert.equal(supervisorsOf(sc).length, 0, "C10a: no supervisor");
    assert.ok(pidAlive(1), "nothing is signalled on a lock pid");
  });
});

T("higher proto: a window meeting a supervisor with an unsupported higher proto reports 'update Column 80 in your other editor' and does not respawn; with it supported, it uses it", async () => {
  needClient();
  await withScenario("protoup", {}, async (sc) => {
    const sup = sc.spawnSup({ [KNOBS.protoEnv]: String(PROTO + 1) });
    const sock = await sc.listening();
    const { h } = await sc.win(sock);
    assert.equal(h.proto, PROTO + 1, `precondition: ${KNOBS.protoEnv} makes the supervisor speak proto ${PROTO + 1}`);
    const counter = { spawns: 0, locked: 0 };
    let err = null;
    try { await clientOpen(sc, { counter, supportedProtos: [PROTO], timeoutMs: 4000 }); } catch (e) { err = e; }
    assert.ok(err, "M2b: a window whose supported set lacks the supervisor's proto does not use it");
    assert.match(String(err.message), /update Column 80 in your other editor/, `M2b: reports "update Column 80 in your other editor"; got ${err && err.message}`);
    assert.equal(err.name, "SupervisorVersionError", "the client's SupervisorVersionError");
    assert.equal(counter.spawns, 0, "M2b: and does not respawn");
    await sleep(300);
    assert.equal(sup.exited, false, "the newer supervisor is not retired by an older window");
    assert.equal(supervisorsOf(sc).length, 1, "no second supervisor");
    const ok = await clientOpen(sc, { counter, supportedProtos: [PROTO, PROTO + 1] });
    assert.equal(ok.proto, PROTO + 1, "M2b: a window uses a higher proto that is in its supported set");
    assert.equal(counter.spawns, 0);
  });
});

T("E4: after a proto retirement the runtime dir holds retired.json {proto, at}; an older window does not spawn and says to reload", async () => {
  needClient();
  await withScenario("retired", {}, async (sc) => {
    const { sup, sock } = await sc.start();
    const w = await Win.open(sock);
    sc.wins.push(w);
    w.send({ op: "hello", proto: PROTO + 1, client: "blind-oracle-newer" });
    assert.ok(await until(() => sup.exited, 6000), "precondition: the supervisor retires on a higher hello");
    const mp = path.join(sc.runtimeDir, "retired.json");
    assert.ok(fs.existsSync(mp), "E4: retired.json is written in the runtime dir");
    const marker = JSON.parse(fs.readFileSync(mp, "utf8"));
    assert.equal(typeof marker.proto, "number", `E4: marker carries proto; got ${JSON.stringify(marker)}`);
    assert.ok(marker.at !== undefined, "E4: marker carries at");
    assert.ok(marker.proto >= PROTO, "E4: a proto-1 window is <= the marker's proto");
    const counter = { spawns: 0, locked: 0 };
    let err = null;
    const t0 = Date.now();
    try { await clientOpen(sc, { counter, timeoutMs: 2500 }); } catch (e) { err = e; }
    assert.ok(err, "E4: an older window does not get a session while the marker holds");
    assert.match(String(err.message), /Column 80 was updated in another editor; reload this window/, `E4: reports the reload message; got ${err && err.message}`);
    assert.equal(counter.spawns, 0, "E4: an older window does not spawn for 30 s");
    assert.equal(supervisorsOf(sc).length, 0, "E4: no supervisor started");
    assert.ok(Date.now() - t0 < 5000);
  });
});

T("E5: through the client, after down 'crashed repeatedly' or stop, no ensure is sent unless the caller asks", async () => {
  needClient();
  await withScenario("e5", {}, async (sc) => {
    sc.mode({ gen: { crashAfterReadyMs: 150 } });
    const ss = await clientOpen(sc);
    const downs = [];
    ss.on("down", (m) => downs.push(m));
    await ss.ensure(setupOf(A), "attach");
    assert.ok(await until(() => downs.some((d) => String(d.reason).startsWith("crashed repeatedly")), 15000), `precondition: down 'crashed repeatedly'; downs: ${JSON.stringify(downs)}`);
    const n = sc.spawns().length;
    sc.mode({});
    await sleep(2000);
    assert.equal(sc.spawns().length, n, "E5: the client never re-ensures on its own after 'crashed repeatedly'");
    const r = await ss.ensure(setupOf(A), "attach");
    assert.ok(pidAlive(r.genPid), "an explicit ensure (user gesture) starts it");
    await ss.stop();
    assert.ok(await until(() => !pidAlive(r.genPid), 3000), "stop() stops the server");
    const m = sc.spawns().length;
    await sleep(1500);
    assert.equal(sc.spawns().length, m, "E5: the client never re-ensures on its own after stop");
    const st = await ss.status();
    assert.equal(st.ev, "status", "E2: session.status() resolves with the status event");
    assert.ok(["idle", "down"].includes(st.state), `E2 state after stop; got ${st.state}`);
  });
});

T("E6: a window whose store dir differs gets store-mismatch on hello and starts no second supervisor", async () => {
  needClient();
  await withScenario("e6", {}, async (sc) => {
    const counter = { spawns: 0, locked: 0 };
    const first = await clientOpen(sc, { counter });
    await first.ensure(setupOf(A), "attach");
    const other = path.join(sc.dir, "other-store");
    fs.mkdirSync(other, { recursive: true });
    let err = null;
    try {
      const ss = await clientOpen(sc, { counter, env: { COLUMN80_STORE_DIR: other }, timeoutMs: 4000 });
      await ss.ensure(setupOf(A), "attach");
    } catch (e) { err = e; }
    assert.ok(err, "E6: a window with a different store dir is refused");
    assert.match(String(err.reason || err.message), /store-mismatch/, `E6: reason "store-mismatch"; got ${err && (err.reason || err.message)}`);
    assert.equal(counter.spawns, 1, "E6: never a second supervisor");
    assert.equal(supervisorsOf(sc).length, 1, "E6: one supervisor");
    assert.equal(sc.spawns().length, 1, "E6: nothing launched for the mismatched window");
  });
});

// ---------------------------------------------------------------------------
// Orphans

T("zero orphans: every scenario drained by closing its windows (no SIGKILL needed), nothing under the temp root left", async () => {
  assert.deepEqual(LEFTOVERS, [], `processes outlived their scenario's idle exit: ${JSON.stringify(LEFTOVERS).slice(0, 1200)}`);
  const left = procsMatching(ROOT);
  assert.deepEqual(left, [], "no process carrying the temp root survives");
});
