// session-v97 M2b, white-box: the per-user model-server supervisor
// (src/core/supervisor/). The spike's lifecycle matrix S1-S9
// (session-v97/spikes/lifecycle/README.md) on the real code, with real
// concurrent processes: "window" processes driving the real client, the real
// supervisor bundle, and a fake llama-server (answers /health after a start
// delay, dies on /crash, takes 400 ms to exit after SIGTERM so an overlap of two
// servers is observable). Then the contract's changes (m2-surface.md "M2b" +
// D1): the 0700 owner-checked runtime dir, `hello` + protocol convergence,
// rowId-only ensure resolved against the catalogue and the store, FIM first,
// crash backoff, `ev:"log"`, the execPath + ELECTRON_RUN_AS_NODE spawn and the
// orphan reaper's token guard.
//
// Every process this file starts carries COLUMN80_SUPERVISOR_TEST_MARK=<temp root> in its
// environment; the after hook kills anything still carrying it and asserts
// there was nothing to kill.
//
// Run: SKIP_LIVE=1 node --test test/impl-v97-m2b-supervisor.test.cjs
// C80SV_REPS=10 repeats the matrix rows the spike ran ten times.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const test = require("node:test");
const assert = require("node:assert/strict");
const esbuild = require("esbuild");

const LINUX = process.platform === "linux";
const REPS = Number(process.env.C80SV_REPS || "1");
const IDLE = 1500;
const START_DELAY = 300;
const EXIT_DELAY = 400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "c80sv-"));
// The supervisor passes an allowlisted environment on (rendezvous.ts
// supervisorEnv); in a non-release build that includes COLUMN80_SUPERVISOR_*,
// so the test's own variables carry that prefix.
const MARK = `COLUMN80_SUPERVISOR_TEST_MARK=${ROOT}`;
const FAKE = "COLUMN80_SUPERVISOR_TEST_FAKE_";
const SRC = path.join(__dirname, "..", "src", "core");

// ---- bundles and fixtures --------------------------------------------------------

const SUP_JS = path.join(ROOT, "sup.js");
const CLIENT_JS = path.join(ROOT, "client.cjs");
esbuild.buildSync({ entryPoints: [path.join(SRC, "supervisor", "main.ts")], bundle: true, outfile: SUP_JS, format: "cjs", platform: "node", define: { __COLUMN80_VERSION__: '"9.9.9-test"', __RELEASE__: "false" } });
// The daemon as a module, for runners that patch process.kill (a SIGKILL-proof orphan).
const SUP_MOD = path.join(ROOT, "sup-mod.cjs");
esbuild.buildSync({ entryPoints: [path.join(SRC, "supervisor", "supervisor.ts")], bundle: true, outfile: SUP_MOD, format: "cjs", platform: "node", define: { __RELEASE__: "false" } });
// What `vscode:prepublish` builds (esbuild.mjs --release).
const SUP_RELEASE_JS = path.join(ROOT, "sup-release.js");
esbuild.buildSync({ entryPoints: [path.join(SRC, "supervisor", "main.ts")], bundle: true, outfile: SUP_RELEASE_JS, format: "cjs", platform: "node", define: { __COLUMN80_VERSION__: '"9.9.9-release"', __RELEASE__: "true" } });
fs.writeFileSync(
  path.join(ROOT, "client-entry.ts"),
  [
    `export * from ${JSON.stringify(path.join(SRC, "supervisor", "supervisorClient"))};`,
    `export * from ${JSON.stringify(path.join(SRC, "supervisor", "rendezvous"))};`,
    `export * from ${JSON.stringify(path.join(SRC, "supervisor", "protocol"))};`,
    `export { FIM_ROW, llamaRuntimeArtifacts } from ${JSON.stringify(path.join(SRC, "catalogue"))};`,
    `export { withFileLock, LockHeldError } from ${JSON.stringify(path.join(SRC, "store"))};`,
  ].join("\n"),
);
esbuild.buildSync({ entryPoints: [path.join(ROOT, "client-entry.ts")], bundle: true, outfile: CLIENT_JS, format: "cjs", platform: "node", define: { __RELEASE__: "false" } });
const client = require(CLIENT_JS);
// The window side as the packaged extension builds it.
const CLIENT_RELEASE_JS = path.join(ROOT, "client-release.cjs");
esbuild.buildSync({ entryPoints: [path.join(ROOT, "client-entry.ts")], bundle: true, outfile: CLIENT_RELEASE_JS, format: "cjs", platform: "node", define: { __RELEASE__: "true" } });
const clientRelease = require(CLIENT_RELEASE_JS);

const FAKE_SERVER = path.join(ROOT, "fake-server.cjs");
fs.writeFileSync(
  FAKE_SERVER,
  `"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const a = process.argv.slice(2);
const arg = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const port = Number(arg("--port"));
const model = path.basename(arg("-m") || "m");
const role = arg("--alias") === "fim" ? "fim" : "gen";
const E = (k) => process.env["${"COLUMN80_SUPERVISOR_TEST_FAKE_"}" + k];
const delay = Number((role === "gen" && E("GEN_DELAY_MS")) || E("DELAY_MS") || "${START_DELAY}");
const exitDelay = Number(E("EXIT_DELAY_MS") || "${EXIT_DELAY}");
if (E("LEDGER")) fs.appendFileSync(E("LEDGER"), JSON.stringify({ pid: process.pid, role, model, t: Date.now(), args: a, env: { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } }) + "\\n");
if ((E("DIE_ON_LOAD") || "").split(",").includes(model) || (E("DIE_FILE") && fs.existsSync(E("DIE_FILE")))) { console.error("fake: out of memory loading " + model); setTimeout(() => process.exit(1), 100); }
if (role === "fim" && E("FIM_DIE_MS")) setTimeout(() => { console.error("fake: fim out of memory"); process.exit(2); }, Number(E("FIM_DIE_MS")));
process.on("SIGTERM", () => setTimeout(() => process.exit(0), exitDelay));
let ready = false;
setTimeout(() => { ready = true; }, delay);
http.createServer((req, res) => {
  if (req.url === "/crash") { res.end("bye"); console.error("fake: crash requested"); setImmediate(() => process.exit(3)); return; }
  if (req.url === "/health" && role === "gen" && E("HEALTH_CRASH") && ready) { res.writeHead(200, { "content-type": "application/json", "content-length": "15" }); res.write('{"sta', () => setTimeout(() => process.exit(4), 20)); return; }
  if (req.url === "/health") {
    const answer = () => { if (!ready) { res.statusCode = 503; res.end('{"error":{"message":"Loading model"}}'); return; } res.end('{"status":"ok"}'); };
    if (role === "gen" && E("GEN_HEALTH_DELAY_MS")) { setTimeout(answer, Number(E("GEN_HEALTH_DELAY_MS"))); return; }
    answer(); return;
  }
  if (req.url === "/whoami") { res.end(JSON.stringify({ role, model, pid: process.pid })); return; }
  res.statusCode = 404; res.end();
}).listen(port, "127.0.0.1");
`,
);

// One VS Code window's extension host: attach, then use the server every 100 ms
// and re-ensure (attach) when a request fails, like the spike's window.js.
const WINDOW_JS = path.join(ROOT, "window.cjs");
fs.writeFileSync(
  WINDOW_JS,
  `"use strict";
const http = require("node:http");
const cfg = JSON.parse(process.argv[2]);
const client = require(cfg.client);
const out = (o) => process.stdout.write(JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + "\\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const opts = {
  supervisorJs: cfg.supervisorJs, clientVersion: "window-test", timeoutMs: 20000,
  hooks: {
    onLocked: () => { if (cfg.crashInLock) { out({ e: "dying-in-lock" }); process.kill(process.pid, "SIGKILL"); } },
    onSpawn: (pid) => out({ e: "spawned-supervisor", sup: pid }),
    onBreak: (body) => out({ e: "broke-stale-lock", body }),
    onStaleSocket: () => out({ e: "removed-stale-socket" }),
  },
};
let session = null, port = null, served = null, fixing = null;
function whoami(p) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: p, path: "/whoami", timeout: 1000 }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => { try { resolve(res.statusCode === 200 ? JSON.parse(b).model : null); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null)); req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}
async function attach(mode) {
  for (;;) {
    try {
      if (!session) {
        const s = await client.connectOrSpawn(opts);
        session = s;
        s.on("ready", (ev) => { port = ev.genPort; out({ e: "event-ready", port, rowId: ev.setup.rowId, gen: ev.gen }); });
        s.on("down", (ev) => out({ e: "event-down", reason: ev.reason }));
        s.on("error", (ev) => out({ e: "event-error", reason: ev.reason }));
        s.on("lost", () => { out({ e: "supervisor-lost" }); if (session === s) { session = null; port = null; } });
      }
      const r = await session.ensure({ rowId: cfg.rowId, autocomplete: !!cfg.autocomplete }, mode);
      port = r.genPort;
      out({ e: "attached", port, rowId: r.setup.rowId, gen: r.gen });
      return;
    } catch (err) {
      out({ e: "ensure-failed", error: String(err && err.message) });
      await sleep(100);
    }
  }
}
async function tick() {
  if (fixing) return;
  const got = port ? await whoami(port) : null;
  if (got !== null) { if (got !== served) out({ e: "serving", model: got, port }); served = got; return; }
  served = null;
  out({ e: "request-failed", port });
  fixing = attach("attach").finally(() => { fixing = null; });
}
(async () => {
  out({ e: "start", rowId: cfg.rowId, mode: cfg.mode });
  await attach(cfg.mode || "attach");
  setInterval(tick, 100);
})();
`,
);

// ---- the store and the test catalogue ------------------------------------------

const STORE = path.join(ROOT, "store");
const FILES = { A: "model-a.gguf", B: "model-b.gguf", C: "model-c.gguf", MISS: "model-missing.gguf", DIE: "model-dies.gguf" };
const SHA = Object.fromEntries(Object.entries(FILES).map(([k, f]) => [k, sha(f)]));
function row(id, file, extra = {}) {
  return {
    id,
    name: id,
    what: "test row",
    runtime: "llama-server",
    gates: { platforms: ["linux-x64"], minDiskGB: 1 },
    artifacts: [{ url: `https://example.invalid/${file}`, sizeBytes: 1, sha256: sha(file), file }],
    launch: ["-m", file, "-ngl", "99", "-c", "4096", "-np", "1"],
    ctx: 4096,
    fim: { tokS: 1, ctx: 2048, launch: ["-m", file, "-ngl", "99", "-c", "2048", "-np", "1"] },
    downloadBytes: 1,
    hosts: [],
    rank: 1,
    why: "test",
    licence: "test",
    ...extra,
  };
}
// Like the real catalogue: the row also lists the runtime archives it downloads.
const RTA_ARTIFACTS = [...row("RTA", FILES.A).artifacts, ...client.llamaRuntimeArtifacts("linux-x64")];
const ROWS = [row("RTA", FILES.A, { artifacts: RTA_ARTIFACTS }), row("A", FILES.A), row("B", FILES.B), row("C", FILES.C), row("MISS", FILES.MISS), row("DIE", FILES.DIE), row("OLL", FILES.A, { runtime: "ollama" }), row("NOFIM", FILES.A, { fim: undefined })];
const CATALOGUE_JSON = path.join(ROOT, "catalogue.json");
fs.writeFileSync(CATALOGUE_JSON, JSON.stringify(ROWS));
fs.mkdirSync(path.join(STORE, "objects"), { recursive: true });
for (const k of ["A", "B", "C", "DIE"]) fs.writeFileSync(path.join(STORE, "objects", SHA[k]), "weights");
fs.writeFileSync(path.join(STORE, "objects", client.FIM_ROW.sha256), "fim weights");
const RUNTIME_ARCHIVES = client.llamaRuntimeArtifacts("linux-x64");
for (const [i, a] of RUNTIME_ARCHIVES.entries()) {
  const d = path.join(STORE, "runtimes", a.sha256, i === 0 ? "llama-b0" : "cudart");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, i === 0 ? "llama-server" : "libcudart.so.12"), "");
}

// ---- process bookkeeping ---------------------------------------------------------

let seq = 0;
const windows = [];
const strays = [];

function scenario(tag, extraEnv = {}) {
  const rt = path.join(ROOT, `${tag}${seq++}`);
  const ledger = `${rt}.ledger`;
  const env = {
    ...process.env,
    COLUMN80_SUPERVISOR_TEST_MARK: ROOT,
    COLUMN80_SUPERVISOR_TEST: "1",
    COLUMN80_RUNTIME_DIR: rt,
    COLUMN80_STORE_DIR: STORE,
    COLUMN80_SUPERVISOR_TEST_SERVER: FAKE_SERVER,
    COLUMN80_SUPERVISOR_TEST_CATALOGUE: CATALOGUE_JSON,
    COLUMN80_SUPERVISOR_IDLE_MS: String(IDLE),
    [`${FAKE}LEDGER`]: ledger,
    ...extraEnv,
  };
  return { rt, ledger, env };
}

function procs(rt, kind) {
  const out = [];
  for (const p of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(p)) continue;
    let cmd;
    try { cmd = fs.readFileSync(`/proc/${p}/cmdline`, "utf8"); } catch { continue; }
    // A window's argv names the supervisor bundle too: classify windows first.
    const k = cmd.includes(WINDOW_JS) ? "window" : cmd.includes(FAKE_SERVER) ? (cmd.includes("--alias\0fim") ? "fim" : "gen") : cmd.includes(SUP_JS) || cmd.includes(SUP_RELEASE_JS) || cmd.includes("sup-runner") ? "supervisor" : null;
    if (k === null || (kind && kind !== k && !(kind === "server" && (k === "gen" || k === "fim")))) continue;
    let envBlock;
    try { envBlock = fs.readFileSync(`/proc/${p}/environ`, "utf8").split("\0"); } catch { continue; }
    if (!envBlock.includes(MARK)) continue;
    if (rt && !envBlock.includes(`COLUMN80_RUNTIME_DIR=${rt}`)) continue;
    let st = "";
    try { st = fs.readFileSync(`/proc/${p}/stat`, "utf8").split(") ")[1][0]; } catch { continue; }
    if (st !== "Z") out.push(Number(p));
  }
  return out;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function sampler(rt) {
  let max = 0;
  let on = true;
  (async () => { while (on) { max = Math.max(max, procs(rt, "gen").length); await sleep(10); } })();
  return { stop: () => { on = false; return max; } };
}

function win(sc, extra = {}) {
  const logf = path.join(ROOT, `win-${windows.length}.log`);
  const fd = fs.openSync(logf, "a");
  const cfg = { client: CLIENT_JS, supervisorJs: SUP_JS, rowId: "A", mode: "attach", ...extra };
  const c = spawn(process.execPath, [WINDOW_JS, JSON.stringify(cfg)], { stdio: ["ignore", fd, fd], env: sc.env });
  fs.closeSync(fd);
  const w = {
    c,
    events: () => fs.readFileSync(logf, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }),
  };
  windows.push(w);
  return w;
}

const servingModel = (w) => { const last = [...w.events()].reverse().find((e) => e.e === "serving"); return last ? last.model : null; };
const ledger = (sc) => { try { return fs.readFileSync(sc.ledger, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const genSpawns = (sc) => ledger(sc).filter((l) => l.role === "gen");
const supLog = (sc) => { try { return fs.readFileSync(path.join(sc.rt, "supervisor.log"), "utf8"); } catch { return ""; } };
const count = (s, re) => (s.match(re) || []).length;
async function until(fn, ms, step = 20) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(step); } return false; }
function httpGet(port, p) { return new Promise((r) => { const q = http.get({ host: "127.0.0.1", port, path: p }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => r({ status: res.statusCode, body: b })); }); q.on("error", () => r({ status: 0, body: "" })); }); }
const killAll = (ws, sig = "SIGTERM") => ws.forEach((w) => { if (w.c.exitCode === null && w.c.signalCode === null) w.c.kill(sig); });
async function drain(sc) { await until(() => procs(sc.rt).length === 0, IDLE + 5000); return procs(sc.rt); }

async function startWindows(sc, n, rowId = "A") {
  const t0 = Date.now();
  const ws = [];
  for (let i = 0; i < n; i++) ws.push(win(sc, { rowId }));
  const spread = Date.now() - t0;
  const ok = await until(() => ws.every((w) => servingModel(w) === SHA[rowId]), 15000);
  return { ws, spread, ok };
}

/** An in-process session (the test process holds the lease while it is open). */
function connect(sc, extra = {}) {
  return client.connectOrSpawn({ supervisorJs: SUP_JS, clientVersion: "inproc-test", env: sc.env, timeoutMs: 15000, ...extra });
}
const sessions = [];
const raws = [];
function rawSocket(sc) {
  const sock = net.connect(path.join(sc.rt, "sup.sock"));
  raws.push(sock);
  return sock;
}
async function open(sc, extra) { const s = await connect(sc, extra); sessions.push(s); return s; }

/** Every process this file started is gone; a survivor fails the file. */
test.after(async () => {
  for (const s of sessions) s.close();
  for (const r of raws) r.destroy();
  killAll(windows, "SIGKILL");
  for (const p of strays) { try { process.kill(p, "SIGKILL"); } catch {} }
  // The orphan census reads /proc, like the matrix it guards: off Linux the
  // matrix skipped, so there is nothing to count and no /proc to count it in.
  if (!LINUX) {
    fs.rmSync(ROOT, { recursive: true, force: true });
    return;
  }
  await until(() => procs(null).length === 0, IDLE + 5000);
  const left = procs(null);
  for (const p of left) { try { process.kill(p, "SIGKILL"); } catch {} }
  fs.rmSync(ROOT, { recursive: true, force: true });
  assert.deepEqual(left, [], `orphans after the whole run: ${left}`);
});

const opts = { skip: LINUX ? false : "the matrix reads /proc (Linux)", timeout: 180_000 };

// ---- the spike's matrix, S1-S9 ------------------------------------------------------

test("S1-S3: 5 windows within 50 ms -> 1 supervisor, 1 server, all serve; kill -9 the spawner -> no interruption; all leave -> nothing left after idle", opts, async () => {
  for (let r = 0; r < REPS; r++) {
    const sc = scenario("a");
    const smp = sampler(sc.rt);
    const { ws, spread, ok } = await startWindows(sc, 5);
    assert.ok(spread <= 100, `windows launched within ${spread} ms`);
    assert.ok(ok, "all five windows serve A");
    assert.equal(genSpawns(sc).length, 1, "one server started");
    assert.equal(count(supLog(sc), /supervisor boot/g), 1, "one supervisor process booted for a cold start");
    assert.equal(count(supLog(sc), /\] listening /g), 1, "one supervisor listening");
    const spawners = ws.filter((w) => w.events().some((e) => e.e === "spawned-supervisor"));
    assert.equal(spawners.length, 1, "exactly one window spawned the supervisor");
    // S2
    const victim = spawners[0];
    const tKill = Date.now();
    victim.c.kill("SIGKILL");
    await sleep(800);
    const rest = ws.filter((w) => w !== victim);
    const fails = rest.flatMap((w) => w.events()).filter((e) => e.t >= tKill && (e.e === "request-failed" || e.e === "supervisor-lost"));
    assert.deepEqual(fails, [], "no window noticed the spawner die");
    assert.ok(rest.every((w) => servingModel(w) === SHA.A));
    assert.equal(genSpawns(sc).length, 1, "no restart");
    // S3
    rest[0].c.kill("SIGKILL");
    killAll(rest.slice(1));
    const tExit = Date.now();
    const left = await drain(sc);
    const took = Date.now() - tExit;
    assert.deepEqual(left, [], "supervisor and server gone");
    assert.ok(took <= IDLE + EXIT_DELAY + 2000, `gone in ${took} ms (idle ${IDLE})`);
    assert.equal(smp.stop(), 1, "never two generation servers alive");
    assert.match(supLog(sc), /supervisor exit: idle/);
  }
});

test("S4: server crash -> restarted exactly once, every window serves again", opts, async () => {
  for (let r = 0; r < REPS; r++) {
    const sc = scenario("c");
    const smp = sampler(sc.rt);
    const { ws, ok } = await startWindows(sc, 3);
    assert.ok(ok);
    const port = ws[0].events().find((e) => e.e === "attached").port;
    const tCrash = Date.now();
    await httpGet(port, "/crash");
    const back = await until(() => genSpawns(sc).length >= 2 && ws.every((w) => { const ev = w.events().filter((e) => e.t >= tCrash); const i = ev.map((e) => e.e).lastIndexOf("request-failed"); return i < 0 ? ev.some((e) => e.e === "event-ready") && servingModel(w) === SHA.A : ev.slice(i).some((e) => e.e === "serving"); }), 10000);
    await sleep(500);
    assert.ok(back, "every window serves again");
    assert.equal(genSpawns(sc).length, 2, "exactly one restart");
    assert.equal(smp.stop(), 1);
    assert.ok(ws.some((w) => w.events().some((e) => e.e === "event-down" && /gen server exited \(code 3\)/.test(e.reason))), "down names the crash");
    killAll(ws);
    assert.deepEqual(await drain(sc), []);
  }
});

test("S5a: the spawner is kill -9'd holding the spawn lock -> the next windows break it, 1 server", opts, async () => {
  for (let r = 0; r < REPS; r++) {
    const sc = scenario("l");
    const dying = win(sc, { crashInLock: true });
    await until(() => dying.c.signalCode !== null, 5000);
    assert.ok(fs.existsSync(path.join(sc.rt, "spawn.lock")), "the dead window left its lock");
    const { ws, ok } = await startWindows(sc, 3);
    assert.ok(ok);
    assert.equal(genSpawns(sc).length, 1);
    assert.ok(ws.flatMap((w) => w.events()).some((e) => e.e === "broke-stale-lock"));
    killAll(ws);
    assert.deepEqual(await drain(sc), []);
  }
});

test("S5b: garbage and ancient lock bodies -> recovered, 1 server, nothing signalled", opts, async () => {
  const cases = { "pid=-1": { pid: -1, t: Date.now() }, "pid=abc": { pid: "abc", t: Date.now() }, "not-json": null, "pid=1 alive, another start time (reused)": { pid: 1, start: 1, nonce: "x" } };
  for (const [k, body] of Object.entries(cases)) {
    const sc = scenario("g");
    fs.mkdirSync(sc.rt, { mode: 0o700 });
    fs.writeFileSync(path.join(sc.rt, "spawn.lock"), body === null ? "{garbage" : JSON.stringify(body));
    const { ws, ok } = await startWindows(sc, 2);
    assert.ok(ok, k);
    assert.equal(genSpawns(sc).length, 1, k);
    assert.ok(pidAlive(1));
    killAll(ws);
    assert.deepEqual(await drain(sc), [], k);
  }
});

test("S6: supervisor kill -9 -> a window clears the stale socket (refused connect), orphan server reaped by its token, windows re-attach", opts, async () => {
  for (let r = 0; r < Math.max(1, Math.ceil(REPS / 2)); r++) {
    const sc = scenario("k");
    const { ws, ok } = await startWindows(sc, 3);
    assert.ok(ok);
    const supPid = JSON.parse(fs.readFileSync(path.join(sc.rt, "supervisor.json"), "utf8")).pid;
    const oldServer = procs(sc.rt, "gen")[0];
    const recorded = JSON.parse(fs.readFileSync(path.join(sc.rt, "server.json"), "utf8"));
    assert.equal(recorded.servers[0].pid, oldServer);
    assert.ok(fs.readFileSync(`/proc/${oldServer}/environ`, "utf8").split("\0").includes(`COLUMN80_LAUNCH_TOKEN=${recorded.servers[0].token}`), "the server carries its launch token");
    process.kill(supPid, "SIGKILL");
    const back = await until(
      () => !pidAlive(oldServer) && procs(sc.rt, "supervisor").length === 1 && procs(sc.rt, "gen").length === 1 && ws.every((w) => { const ev = w.events(); const i = ev.map((e) => e.e).lastIndexOf("supervisor-lost"); return i >= 0 && ev.slice(i).some((e) => e.e === "attached"); }),
      15000,
    );
    assert.ok(back, `back: servers=${procs(sc.rt, "gen")} sups=${procs(sc.rt, "supervisor")}`);
    assert.match(supLog(sc), /reaped orphan gen server pid=/);
    assert.ok(ws.some((w) => w.events().some((e) => e.e === "removed-stale-socket")), "the spawning window unlinked the refused socket");
    killAll(ws);
    assert.deepEqual(await drain(sc), []);
  }
});

test("S7: one window switches A -> B -> the server restarts once on B, the others follow, never two alive", opts, async () => {
  for (let r = 0; r < REPS; r++) {
    const sc = scenario("s");
    const smp = sampler(sc.rt);
    const { ws, ok } = await startWindows(sc, 3);
    assert.ok(ok);
    const sw = win(sc, { rowId: "B", mode: "switch" });
    const all = [...ws, sw];
    assert.ok(await until(() => all.every((w) => servingModel(w) === SHA.B), 10000));
    await sleep(300);
    assert.equal(genSpawns(sc).length, 2);
    assert.equal(smp.stop(), 1);
    killAll(all);
    assert.deepEqual(await drain(sc), []);
  }
});

test("S8: two windows switch to B and C at once -> everyone converges on one, never two alive", opts, async () => {
  for (let r = 0; r < REPS; r++) {
    const sc = scenario("x");
    const smp = sampler(sc.rt);
    const { ws, ok } = await startWindows(sc, 2);
    assert.ok(ok);
    const b = win(sc, { rowId: "B", mode: "switch" });
    const c = win(sc, { rowId: "C", mode: "switch" });
    const four = [...ws, b, c];
    const agreed = await until(() => { const m = four.map(servingModel); return m[0] !== SHA.A && m[0] !== null && m.every((x) => x === m[0]); }, 10000);
    await sleep(300);
    assert.ok(agreed, `serving: ${four.map(servingModel)}`);
    assert.equal(smp.stop(), 1);
    assert.equal(procs(sc.rt, "gen").length, 1);
    killAll(four);
    assert.deepEqual(await drain(sc), []);
  }
});

test("S9: a window arrives at the idle-shutdown instant -> served, never two alive", opts, async () => {
  const offsets = REPS > 1 ? [-60, -45, -30, -15, 0, 15, 30, 45, 60] : [-60, 0, 60];
  for (const off of offsets) {
    const sc = scenario("i");
    const smp = sampler(sc.rt);
    const { ws, ok } = await startWindows(sc, 1);
    assert.ok(ok);
    killAll(ws);
    await until(() => ws[0].c.exitCode !== null || ws[0].c.signalCode !== null, 3000);
    await sleep(IDLE + off);
    const late = win(sc);
    const served = await until(() => servingModel(late) === SHA.A, 15000);
    await sleep(200);
    assert.ok(served, `offset ${off}`);
    assert.equal(smp.stop(), 1, `offset ${off}`);
    assert.equal(procs(sc.rt, "gen").length, 1, `offset ${off}`);
    killAll([late]);
    assert.deepEqual(await drain(sc), []);
  }
});

// ---- the contract's changes ------------------------------------------------------

test("runtime dir: Linux from the uid (/run/user/<uid>/column80, else /tmp/column80-<uid>); COLUMN80_RUNTIME_DIR only with test hooks", () => {
  const host = (o) => ({ platform: "linux", uid: 1000, tmpdir: "/var/tmp/x", testHooks: false, runUserOk: () => true, ...o });
  // Linux: from the uid, never the environment.
  assert.equal(client.runtimeDirFor({ XDG_RUNTIME_DIR: "/elsewhere", TMPDIR: "/t" }, host()), "/run/user/1000/column80");
  assert.equal(client.runtimeDirFor({ XDG_RUNTIME_DIR: "/run/user/1000" }, host({ runUserOk: () => false })), "/tmp/column80-1000");
  // COLUMN80_RUNTIME_DIR only with the test hooks on.
  assert.equal(client.runtimeDirFor({ COLUMN80_RUNTIME_DIR: "/x/y" }, host()), "/run/user/1000/column80");
  assert.equal(client.runtimeDirFor({ COLUMN80_RUNTIME_DIR: "/x/y" }, host({ testHooks: true })), "/x/y");
  // macOS naming is unchanged (deferred to M5).
  assert.equal(client.runtimeDirFor({}, host({ platform: "darwin", uid: 501, tmpdir: "/var/folders/ab/T" })), "/var/folders/ab/T/column80-501");
  assert.ok(!/globalStorage/.test(client.runtimeDirFor({}, host({ platform: "darwin" }))));
  assert.equal(client.testHooksOn({ COLUMN80_SUPERVISOR_TEST: "1" }), true);
  assert.equal(client.testHooksOn({}), false);
  assert.equal(clientRelease.testHooksOn({ COLUMN80_SUPERVISOR_TEST: "1" }), false, "a release build has no test hooks");
});

test("runtime dir: created 0700; a group- or other-accessible dir or a symlink is refused and nothing is spawned", opts, async () => {
  fs.mkdirSync(path.join(ROOT, "rtfresh"));
  const fresh = path.join(ROOT, "rtfresh", "column80");
  client.ensureRuntimeDir(fresh);
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);

  const sc = scenario("perm");
  fs.mkdirSync(sc.rt, { mode: 0o700 });
  fs.chmodSync(sc.rt, 0o750);
  assert.throws(() => client.ensureRuntimeDir(sc.rt), (e) => e.name === "RuntimeDirError" && /mode is 750/.test(e.message));
  await assert.rejects(connect(sc), (e) => e.name === "RuntimeDirError");
  fs.chmodSync(sc.rt, 0o703);
  assert.throws(() => client.ensureRuntimeDir(sc.rt), /mode is 703/);
  assert.equal(fs.existsSync(path.join(sc.rt, "supervisor.log")), false, "no supervisor was started");

  const link = path.join(ROOT, "rtlink");
  fs.symlinkSync(fresh, link);
  assert.throws(() => client.ensureRuntimeDir(link), /symlink/);

  // The supervisor checks for itself, whoever started it.
  const sc2 = scenario("perm2");
  fs.mkdirSync(sc2.rt, { mode: 0o700 });
  fs.chmodSync(sc2.rt, 0o777);
  const sup = spawn(process.execPath, [SUP_JS], { env: sc2.env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  sup.stderr.on("data", (d) => (err += d));
  const code = await new Promise((r) => sup.on("exit", r));
  assert.equal(code, 1);
  assert.match(err, /refusing the supervisor runtime dir .*mode is 777/);
});

test("hello: the supervisor answers with its protocol and build version; status reports the state", opts, async () => {
  const sc = scenario("h");
  const s = await open(sc);
  assert.equal(s.proto, 1);
  assert.equal(s.version, "9.9.9-test");
  // Raw wire, no id.
  const sock = rawSocket(sc);
  const lines = [];
  let buf = "";
  // `ev:"log"` lines interleave with replies; the replies keep their order.
  sock.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.ev !== "log") lines.push(m); } });
  await new Promise((r) => sock.once("connect", r));
  sock.write(JSON.stringify({ op: "hello", proto: 1, client: "raw" }) + "\n");
  sock.write(JSON.stringify({ op: "status" }) + "\n");
  sock.write(JSON.stringify({ op: "bogus" }) + "\n");
  assert.ok(await until(() => lines.length >= 3, 3000));
  assert.deepEqual(lines[0], { ev: "hello", proto: 1, version: "9.9.9-test" });
  assert.equal(lines[1].ev, "status");
  assert.equal(lines[1].state, "idle");
  assert.equal(lines[1].clients, 2);
  assert.equal(lines[2].ev, "error");
  sock.destroy();
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("autocomplete: FIM starts and is ready before gen; ready carries both ports and pids (D1); switch and stop end both", opts, async () => {
  const sc = scenario("ac");
  const s = await open(sc);
  const logs = [];
  s.on("log", (m) => logs.push(m.line));
  const ready = await s.ensure({ rowId: "A", autocomplete: true }, "switch");
  assert.equal(ready.ev, "ready");
  assert.deepEqual(ready.setup, { rowId: "A", autocomplete: true });
  for (const k of ["genPort", "genPid", "fimPort", "fimPid"]) assert.ok(Number.isInteger(ready[k]) && ready[k] > 0, k);
  const fim = JSON.parse((await httpGet(ready.fimPort, "/whoami")).body);
  const gen = JSON.parse((await httpGet(ready.genPort, "/whoami")).body);
  assert.deepEqual([fim.role, fim.pid, fim.model], ["fim", ready.fimPid, client.FIM_ROW.sha256]);
  assert.deepEqual([gen.role, gen.pid, gen.model], ["gen", ready.genPid, SHA.A]);
  const l = ledger(sc);
  assert.deepEqual(l.map((x) => x.role), ["fim", "gen"], "FIM first");
  assert.ok(l[1].t - l[0].t >= START_DELAY - 50, `gen launched ${l[1].t - l[0].t} ms after FIM: after FIM was ready`);
  // The gen server runs the row's with-autocomplete launch, files resolved into the store, loopback appended.
  const genArgs = l[1].args;
  assert.equal(genArgs[genArgs.indexOf("-c") + 1], "2048");
  assert.equal(genArgs[genArgs.indexOf("-m") + 1], path.join(STORE, "objects", SHA.A));
  assert.equal(genArgs[genArgs.indexOf("--host") + 1], "127.0.0.1");
  assert.ok(logs.some((x) => /^\[runtime\] fim server ready/.test(x)), "[runtime] lines are relayed as ev:log");

  const off = await s.ensure({ rowId: "A", autocomplete: false }, "switch");
  assert.equal(off.fimPort, undefined);
  assert.ok(!pidAlive(ready.fimPid) && !pidAlive(ready.genPid), "both old servers exited before the new one answered");
  assert.equal(ledger(sc)[2].args[ledger(sc)[2].args.indexOf("-c") + 1], "4096");

  const down = await s.stop();
  assert.deepEqual([down.ev, down.reason], ["down", "stopped"]);
  assert.ok(!pidAlive(off.genPid));
  assert.equal((await s.status()).state, "idle");
  assert.equal(procs(sc.rt, "server").length, 0);
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("ensure resolves rowId against the catalogue and the store: missing object, unknown row, non-llama-server row, no FIM launch, a bad request", opts, async () => {
  const sc = scenario("res");
  const s = await open(sc);
  await assert.rejects(s.ensure({ rowId: "MISS", autocomplete: false }, "switch"), (e) => e.name === "SupervisorRequestError" && e.reason.startsWith("missing from the store: model-missing.gguf") && e.reason.includes(SHA.MISS));
  assert.equal(ledger(sc).length, 0, "nothing launched for a missing object");
  await assert.rejects(s.ensure({ rowId: "nope", autocomplete: false }), /unknown catalogue row "nope"/);
  await assert.rejects(s.ensure({ rowId: "OLL", autocomplete: false }), /runs on ollama/);
  await assert.rejects(s.ensure({ rowId: "NOFIM", autocomplete: true }), /no launch with autocomplete/);

  const a = await s.ensure({ rowId: "A", autocomplete: false }, "switch");
  await assert.rejects(s.ensure({ rowId: "MISS", autocomplete: false }, "switch"), /missing from the store/);
  assert.ok(pidAlive(a.genPid), "a switch to a row with missing files leaves the running server alone");
  assert.equal((await s.status()).genPid, a.genPid);

  // Raw: a window cannot pass argv, paths or binaries; extra fields are dropped.
  const sock = rawSocket(sc);
  const got = [];
  let buf = "";
  sock.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  await new Promise((r) => sock.once("connect", r));
  sock.write(JSON.stringify({ op: "ensure", mode: "switch", setup: { rowId: "B", autocomplete: false, exe: "/bin/sh", args: ["-c", "touch /tmp/pwned"] }, exe: "/bin/sh", id: 7 }) + "\n");
  sock.write(JSON.stringify({ op: "ensure", mode: "explode", setup: { rowId: "B", autocomplete: false }, id: 8 }) + "\n");
  sock.write(JSON.stringify({ op: "ensure", mode: "attach", setup: { rowId: "B" }, id: 9 }) + "\n");
  assert.ok(await until(() => got.some((m) => m.id === 7) && got.some((m) => m.id === 8) && got.some((m) => m.id === 9), 5000));
  assert.equal(got.find((m) => m.id === 7).ev, "ready");
  assert.equal(got.find((m) => m.id === 8).ev, "error");
  assert.equal(got.find((m) => m.id === 9).ev, "error");
  const last = ledger(sc).at(-1);
  assert.equal(last.model, SHA.B);
  assert.ok(!last.args.includes("/bin/sh"));
  sock.destroy();
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("crash backoff: at most 2 restarts in 60 s, then down 'crashed repeatedly' and no restart until the next ensure", opts, async () => {
  const sc = scenario("bo");
  const s = await open(sc);
  const downs = [];
  s.on("down", (m) => downs.push(m.reason));
  let ready = await s.ensure({ rowId: "A", autocomplete: false }, "switch");
  for (let i = 0; i < 2; i++) {
    const next = new Promise((r) => { const off = s.on("ready", (m) => { if (m.gen > ready.gen) { off(); r(m); } }); });
    await httpGet(ready.genPort, "/crash");
    ready = await next;
  }
  assert.equal(genSpawns(sc).length, 3);
  await httpGet(ready.genPort, "/crash");
  assert.ok(await until(() => downs.includes("crashed repeatedly"), 5000), `downs: ${downs}`);
  await sleep(1000);
  assert.equal(genSpawns(sc).length, 3, "no automatic restart after the third crash");
  assert.equal((await s.status()).state, "down");
  assert.deepEqual(s.lastProblem, { ev: "down", reason: "crashed repeatedly" }, "E5: the client exposes the reason and does not re-ensure");
  const again = await s.ensure({ rowId: "A", autocomplete: false }, "attach");
  assert.equal(s.lastProblem, undefined, "cleared by the next ready");
  assert.equal(genSpawns(sc).length, 4, "the next ensure starts it");
  assert.ok(pidAlive(again.genPid));
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("a server that dies while loading -> error naming it, no automatic retry, nothing left running", opts, async () => {
  const sc = scenario("dl", { [`${FAKE}DIE_ON_LOAD`]: SHA.DIE });
  const s = await open(sc);
  await assert.rejects(s.ensure({ rowId: "DIE", autocomplete: true }, "switch"), (e) => /gen server exited \(code 1\): fake: out of memory loading/.test(e.reason));
  await sleep(500);
  assert.deepEqual(ledger(sc).map((x) => x.role), ["fim", "gen"], "one attempt");
  assert.equal(procs(sc.rt, "server").length, 0, "the FIM server started for it was stopped too");
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("protocol convergence: a newer window retires an older supervisor after its servers stop; an older window uses a newer supervisor only if it supports it, and never respawns", opts, async () => {
  const sc = scenario("pv");
  const v1 = await open(sc);
  const lost = new Promise((r) => v1.on("lost", r));
  const a = await v1.ensure({ rowId: "A", autocomplete: false }, "switch");
  const v1Pid = (await v1.status()).pid;

  const env2 = { ...sc.env, COLUMN80_SUPERVISOR_TEST_PROTO: "2" };
  const v2 = await open(sc, { env: env2, proto: 2, supportedProtos: [1, 2] });
  assert.equal(v2.proto, 2);
  await lost;
  assert.ok(!pidAlive(a.genPid), "the old supervisor's server is gone");
  assert.ok(!pidAlive(v1Pid), "the old supervisor exited");
  const log = supLog(sc);
  assert.ok(log.indexOf("supervisor exit: retired") < log.lastIndexOf("supervisor boot"), "the old one was gone before the new one booted");

  // An older window that cannot speak 2: named error, no respawn.
  const boots = count(supLog(sc), /supervisor boot/g);
  await assert.rejects(connect(sc, { proto: 1, supportedProtos: [1] }), (e) => e.name === "SupervisorVersionError" && /update Column 80 in your other editor/.test(e.message));
  assert.equal(count(supLog(sc), /supervisor boot/g), boots, "the older window started nothing");
  // An older window that can.
  const v1b = await open(sc, { proto: 1, supportedProtos: [1, 2] });
  assert.equal(v1b.proto, 2);
  v1b.close();
  v2.close();
  assert.deepEqual(await drain(sc), []);
});

test("spawn: the supervisor runs on execPath with ELECTRON_RUN_AS_NODE=1, detached, its stdio in the runtime dir's log", opts, async () => {
  const sc = scenario("sp");
  const s = await open(sc);
  const st = await s.status();
  const cmd = fs.readFileSync(`/proc/${st.pid}/cmdline`, "utf8").split("\0");
  assert.equal(cmd[0], process.execPath);
  assert.equal(cmd[1], SUP_JS);
  assert.ok(fs.readFileSync(`/proc/${st.pid}/environ`, "utf8").split("\0").includes("ELECTRON_RUN_AS_NODE=1"));
  const stat = fs.readFileSync(`/proc/${st.pid}/stat`, "utf8").split(") ")[1].split(" ");
  assert.equal(Number(stat[3]), st.pid, "its own session (detached)");
  assert.match(supLog(sc), /\[runtime\] supervisor boot pid=\d+ protocol 1 version 9\.9\.9-test/);
  assert.equal(fs.statSync(path.join(sc.rt, "supervisor.log")).mode & 0o077, 0);
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("orphan reaper: a recorded pid without its launch token is left alone", opts, async () => {
  const sc = scenario("or");
  fs.mkdirSync(sc.rt, { mode: 0o700 });
  const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { env: { ...process.env }, stdio: "ignore" });
  strays.push(bystander.pid);
  fs.writeFileSync(path.join(sc.rt, "server.json"), JSON.stringify({ servers: [{ role: "gen", pid: bystander.pid, token: "deadbeef" }, { role: "fim", pid: -1, token: "x" }, { role: "gen", pid: "abc" }] }));
  const s = await open(sc);
  assert.ok(await until(() => /not ours, left alone/.test(supLog(sc)), 3000));
  assert.ok(pidAlive(bystander.pid), "a pid that does not carry the token is never signalled");
  assert.equal(fs.existsSync(path.join(sc.rt, "server.json")), false);
  bystander.kill("SIGKILL");
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("E6: the release bundle ignores every test variable (catalogue, server, proto, runtime dir), and so does a dev bundle without COLUMN80_SUPERVISOR_TEST=1", opts, async () => {
  // Without test hooks the rendezvous is the uid's own dir, so this runs the
  // bundle directly, talks to it on that socket, and stops it again. A live
  // supervisor already there (a real Column 80) makes the bundle exit at listen;
  // then only the boot line is checked.
  const uidDir = client.defaultRuntimeDir({});
  const existed = fs.existsSync(uidDir);
  for (const [label, js, extra] of [
    ["release bundle with TEST=1", SUP_RELEASE_JS, {}],
    ["dev bundle without TEST=1", SUP_JS, { COLUMN80_SUPERVISOR_TEST: "" }],
  ]) {
    const sc = scenario("rel", { COLUMN80_SUPERVISOR_TEST_PROTO: "7", ...extra });
    const sup = spawn(process.execPath, [js], { env: sc.env, stdio: ["ignore", "pipe", "pipe"] });
    strays.push(sup.pid);
    let out = "";
    sup.stdout.on("data", (d) => (out += d));
    assert.ok(await until(() => /listening |lost the start race/.test(out), 5000), `${label}: ${out}`);
    assert.match(out, /test-hooks off/, label);
    assert.equal(fs.existsSync(sc.rt), false, `${label}: COLUMN80_RUNTIME_DIR ignored`);
    if (/listening /.test(out)) {
      assert.ok(out.includes(`listening ${path.join(uidDir, "sup.sock")}`), label);
      const sock = net.connect(path.join(uidDir, "sup.sock"));
      raws.push(sock);
      const got = [];
      let buf = "";
      sock.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.ev !== "log") got.push(m); } });
      await new Promise((r) => sock.once("connect", r));
      sock.write(JSON.stringify({ op: "hello", proto: 1, client: "t", id: 1 }) + "\n");
      sock.write(JSON.stringify({ op: "ensure", mode: "switch", setup: { rowId: "A", autocomplete: false }, id: 2 }) + "\n");
      assert.ok(await until(() => got.length >= 2, 5000), label);
      assert.equal(got[0].proto, 1, `${label}: TEST_PROTO ignored`);
      assert.match(got[1].reason, /unknown catalogue row "A"/, `${label}: TEST_CATALOGUE ignored`);
      sock.destroy();
    }
    assert.equal(ledger(sc).length, 0, `${label}: TEST_SERVER never ran`);
    sup.kill("SIGTERM");
    await new Promise((r) => (sup.exitCode !== null ? r() : sup.once("exit", r)));
  }
  if (!existed) fs.rmSync(uidDir, { recursive: true, force: true });
});

test("E6 env allowlist: the supervisor and its servers never inherit NODE_OPTIONS, LD_PRELOAD, LD_LIBRARY_PATH, CUDA_* or LLAMA_*", opts, async () => {
  const hostile = { NODE_OPTIONS: "--require /nonexistent-c80.js", LD_PRELOAD: "/nonexistent-c80.so", LD_LIBRARY_PATH: "/evil/lib", CUDA_VISIBLE_DEVICES: "", LLAMA_ARG_N_GPU_LAYERS: "0", RANDOM_SECRET: "x", LC_ALL: "C" };
  const sc = scenario("env", hostile);
  const s = await open(sc);
  const ready = await s.ensure({ rowId: "A", autocomplete: false }, "switch");
  const envOf = (pid) => Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const supEnv = envOf((await s.status()).pid);
  const genEnv = envOf(ready.genPid);
  for (const k of ["NODE_OPTIONS", "LD_PRELOAD", "CUDA_VISIBLE_DEVICES", "LLAMA_ARG_N_GPU_LAYERS", "RANDOM_SECRET"]) {
    assert.equal(supEnv[k], undefined, `supervisor: ${k}`);
    assert.equal(genEnv[k], undefined, `server: ${k}`);
  }
  assert.equal(supEnv.LD_LIBRARY_PATH, undefined);
  assert.equal(supEnv.LC_ALL, "C", "LC_* passes");
  const libDir = path.join(STORE, "runtimes", RUNTIME_ARCHIVES[0].sha256, "llama-b0");
  assert.ok(genEnv.LD_LIBRARY_PATH.split(":").every((d) => d.startsWith(path.join(STORE, "runtimes"))), `server LD_LIBRARY_PATH ${genEnv.LD_LIBRARY_PATH}`);
  assert.equal(genEnv.LD_LIBRARY_PATH.split(":")[0], libDir);
  // The release build passes no test variable on at all.
  const rel = clientRelease.supervisorEnv({ ...hostile, COLUMN80_SUPERVISOR_TEST: "1", COLUMN80_SUPERVISOR_TEST_SERVER: "/x", COLUMN80_RUNTIME_DIR: "/y", PATH: "/bin", HOME: "/h" });
  assert.deepEqual(Object.keys(rel).sort(), ["HOME", "LC_ALL", "PATH"]);
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("E6: a window whose store dir differs gets store-mismatch on hello and starts nothing", opts, async () => {
  const sc = scenario("sm");
  const s = await open(sc);
  const boots = count(supLog(sc), /supervisor boot/g);
  await assert.rejects(connect(sc, { env: { ...sc.env, COLUMN80_STORE_DIR: path.join(ROOT, "other-store") } }), (e) => e.name === "SupervisorStoreMismatchError" && /store-mismatch/.test(e.message));
  assert.equal(count(supLog(sc), /supervisor boot/g), boots);
  const sock = rawSocket(sc);
  const got = [];
  let buf = "";
  sock.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.ev !== "log") got.push(m); } });
  await new Promise((r) => sock.once("connect", r));
  sock.write(JSON.stringify({ op: "hello", proto: 1, client: "raw", store: "/elsewhere", id: 3 }) + "\n");
  assert.ok(await until(() => got.length > 0, 3000));
  assert.deepEqual(got[0], { ev: "error", reason: "store-mismatch", id: 3 });
  sock.destroy();
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("E4: an older window that finds a fresh retirement marker does not spawn, and says Column 80 was updated", opts, async () => {
  const sc = scenario("rm");
  fs.mkdirSync(sc.rt, { mode: 0o700 });
  fs.writeFileSync(path.join(sc.rt, "retired.json"), JSON.stringify({ proto: 2, at: Date.now() }));
  await assert.rejects(connect(sc, { timeoutMs: 1500 }), (e) => e.name === "SupervisorUpdatedError" && e.message === "Column 80 was updated in another editor; reload this window");
  assert.equal(supLog(sc), "", "no supervisor was started");
  // A stale marker holds nothing.
  fs.writeFileSync(path.join(sc.rt, "retired.json"), JSON.stringify({ proto: 2, at: Date.now() - 31_000 }));
  const s = await open(sc);
  assert.equal(s.proto, 1);
  s.close();
  assert.deepEqual(await drain(sc), []);
});

// ---- review-m2b loop 2 -------------------------------------------------------------

/** A socket file nobody listens on: a listener SIGKILLed after bind. */
async function staleSocket(rt) {
  fs.mkdirSync(rt, { mode: 0o700, recursive: true });
  fs.chmodSync(rt, 0o700);
  const p = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(path.join(rt, "sup.sock"))}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
  strays.push(p.pid);
  await new Promise((r) => p.stdout.once("data", r));
  p.kill("SIGKILL");
  await new Promise((r) => p.once("exit", r));
  assert.ok(fs.existsSync(path.join(rt, "sup.sock")), "a stale socket file is left");
}

test("review 1+2: a stale socket and 3 concurrent windows -> exactly one supervisor; the supervisor itself never unlinks a socket", opts, async () => {
  for (let r = 0; r < REPS; r++) {
    const sc = scenario("st");
    await staleSocket(sc.rt);
    // A supervisor started straight onto the stale file exits at listen; it does not unlink it.
    const lone = spawn(process.execPath, [SUP_JS], { env: sc.env, stdio: "ignore" });
    strays.push(lone.pid);
    assert.equal(await new Promise((res) => lone.once("exit", res)), 0);
    assert.ok(fs.existsSync(path.join(sc.rt, "sup.sock")), "the supervisor left the file alone");
    const sessions3 = await Promise.all([0, 1, 2].map(() => open(sc)));
    assert.equal(procs(sc.rt, "supervisor").length, 1);
    assert.equal(new Set(await Promise.all(sessions3.map(async (x) => (await x.status()).pid))).size, 1);
    sessions3.forEach((x) => x.close());
    assert.deepEqual(await drain(sc), []);
  }
});

test("review 2: 6 concurrent connectOrSpawn -> one supervisor booted; the spawn lock is store.ts withFileLock", opts, async () => {
  for (let r = 0; r < REPS; r++) {
    const sc = scenario("six");
    const six = await Promise.all([0, 1, 2, 3, 4, 5].map(() => open(sc)));
    assert.equal(count(supLog(sc), /supervisor boot/g), 1, supLog(sc));
    assert.equal(procs(sc.rt, "supervisor").length, 1);
    assert.equal(fs.existsSync(path.join(sc.rt, "spawn.lock")), false, "released");
    six.forEach((x) => x.close());
    assert.deepEqual(await drain(sc), []);
  }
});

test("review 1: a socket that refuses for another reason (EACCES) is never unlinked and nothing spawns", opts, async () => {
  const sc = scenario("eacc");
  fs.mkdirSync(sc.rt, { mode: 0o700 });
  // A listener whose socket file has no permissions: connect fails EACCES.
  const p = spawn(process.execPath, ["-e", `const s=require("net").createServer().listen(${JSON.stringify(path.join(sc.rt, "sup.sock"))}, () => { require("fs").chmodSync(${JSON.stringify(path.join(sc.rt, "sup.sock"))}, 0); console.log("up"); }); setTimeout(()=>{}, 60000)`], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, COLUMN80_SUPERVISOR_TEST_MARK: ROOT } });
  strays.push(p.pid);
  await new Promise((r) => p.stdout.once("data", r));
  await assert.rejects(connect(sc, { timeoutMs: 1500 }), /could not reach/);
  assert.ok(fs.existsSync(path.join(sc.rt, "sup.sock")), "not unlinked");
  assert.equal(supLog(sc), "", "no supervisor spawned beside it");
  p.kill("SIGKILL");
  await new Promise((r) => p.once("exit", r));
});

test("review 4: a symlink in the store (exe, model object, runtime folder) is refused before anything runs", opts, async () => {
  const store2 = path.join(ROOT, "store2");
  fs.cpSync(STORE, store2, { recursive: true });
  const sc = scenario("sym", { COLUMN80_STORE_DIR: store2 });
  const s = await open(sc);
  const exe = path.join(store2, "runtimes", RUNTIME_ARCHIVES[0].sha256, "llama-b0", "llama-server");
  fs.rmSync(exe);
  fs.symlinkSync("/bin/true", exe);
  await assert.rejects(s.ensure({ rowId: "A", autocomplete: false }, "switch"), /refusing llama-server in the store .*symlink/);
  fs.rmSync(exe);
  fs.writeFileSync(exe, "");
  const obj = path.join(store2, "objects", SHA.B);
  fs.rmSync(obj);
  fs.symlinkSync(path.join(STORE, "objects", SHA.B), obj);
  await assert.rejects(s.ensure({ rowId: "B", autocomplete: false }, "switch"), /refusing model-b.gguf in the store .*symlink/);
  const rt0 = path.join(store2, "runtimes", RUNTIME_ARCHIVES[1].sha256);
  fs.renameSync(rt0, `${rt0}.real`);
  fs.symlinkSync(`${rt0}.real`, rt0);
  await assert.rejects(s.ensure({ rowId: "A", autocomplete: false }, "switch"), /refusing .* in the store .*symlink/);
  assert.equal(ledger(sc).length, 0, "nothing ran");
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("review 5: one restart attempt per crash; a restart that dies loading is down, never retried", opts, async () => {
  const dieFile = path.join(ROOT, "die-now");
  const sc = scenario("r1", { [`${FAKE}DIE_FILE`]: dieFile });
  const s = await open(sc);
  const downs = [];
  s.on("down", (m) => downs.push(m.reason));
  const a = await s.ensure({ rowId: "A", autocomplete: false }, "switch");
  fs.writeFileSync(dieFile, "");
  await httpGet(a.genPort, "/crash");
  assert.ok(await until(() => downs.some((d) => /out of memory/.test(d)), 5000), `downs: ${downs}`);
  await sleep(1500);
  assert.equal(genSpawns(sc).length, 2, "the crash got exactly one restart attempt");
  assert.equal((await s.status()).state, "down");
  fs.rmSync(dieFile);
  const b = await s.ensure({ rowId: "A", autocomplete: false }, "attach");
  assert.ok(pidAlive(b.genPid), "a user's ensure starts it again");
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("review 7: FIM dies while gen is loading -> error, never a ready with a dead child, nothing left running", opts, async () => {
  const sc = scenario("fd", { [`${FAKE}FIM_DIE_MS`]: "600", [`${FAKE}GEN_DELAY_MS`]: "2000" });
  const s = await open(sc);
  const readies = [];
  s.on("ready", (m) => readies.push(m));
  await assert.rejects(s.ensure({ rowId: "A", autocomplete: true }, "switch"), /fim server exited \(code 2\).*before the gen server was ready/);
  assert.deepEqual(readies, []);
  await sleep(300);
  assert.equal(procs(sc.rt, "server").length, 0);
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("review 8: the idle stop re-checks inside the queue: a window arriving during a switch keeps its server", opts, async () => {
  const sc = scenario("id", { [`${FAKE}GEN_DELAY_MS`]: String(IDLE + 1200) });
  const s1 = await open(sc);
  const pending = s1.ensure({ rowId: "A", autocomplete: false }, "switch").catch(() => undefined);
  await sleep(100);
  s1.close(); // the idle timer fires while the start is still loading
  await sleep(IDLE + 300);
  const s2 = await open(sc);
  const downs = [];
  s2.on("down", (m) => downs.push(m.reason));
  const r = await s2.ensure({ rowId: "A", autocomplete: false }, "attach");
  await pending;
  await sleep(800);
  assert.ok(pidAlive(r.genPid), "the server s2 was handed is alive");
  assert.deepEqual(downs, []);
  assert.equal((await s2.status()).state, "ready");
  s2.close();
  assert.deepEqual(await drain(sc), []);
});

test("review 9: a window that stops reading is dropped past 1 MiB unread; the supervisor stays up", opts, async () => {
  const sc = scenario("bp");
  const s = await open(sc);
  const sock = rawSocket(sc);
  await new Promise((r) => sock.once("connect", r));
  sock.on("error", () => undefined); // EPIPE: the supervisor dropped us mid-burst
  sock.pause();
  const burst = (JSON.stringify({ op: "status", id: "x".repeat(90) }) + "\n").repeat(20000);
  sock.write(burst);
  assert.ok(await until(async () => (await s.status()).clients === 1, 10000), "the paused window was dropped");
  assert.ok((await s.status()).pid > 0);
  sock.destroy();
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("review 10: ensureRuntimeDir refuses a trailing-slash symlink, a file, a missing parent and any mode but 0700, with RuntimeDirError", () => {
  const base = path.join(ROOT, "rd10");
  fs.mkdirSync(base);
  const real = path.join(base, "real");
  fs.mkdirSync(real, { mode: 0o700 });
  fs.chmodSync(real, 0o700);
  const link = path.join(base, "link");
  fs.symlinkSync(real, link);
  assert.throws(() => client.ensureRuntimeDir(`${link}/`), (e) => e.name === "RuntimeDirError" && /symlink/.test(e.message));
  const file = path.join(base, "file");
  fs.writeFileSync(file, "");
  assert.throws(() => client.ensureRuntimeDir(file), (e) => e.name === "RuntimeDirError" && /not a directory/.test(e.message));
  assert.throws(() => client.ensureRuntimeDir(path.join(base, "no", "such")), (e) => e.name === "RuntimeDirError" && /cannot create/.test(e.message));
  fs.chmodSync(real, 0o500);
  assert.throws(() => client.ensureRuntimeDir(real), /mode is 500/);
  fs.chmodSync(real, 0o700);
  client.ensureRuntimeDir(real);
});

test("review 11: close() is deliberate: no lost event, pending calls rejected, nothing delivered after", opts, async () => {
  const sc = scenario("cl");
  const s = await open(sc);
  const seen = [];
  s.on("lost", () => seen.push("lost"));
  s.on("log", () => seen.push("log"));
  const st = s.status();
  s.close();
  await assert.rejects(st, /closed/);
  await sleep(300);
  assert.deepEqual(seen, []);
  assert.deepEqual(await drain(sc), []);
});

test("review 12: a retirement marker written while this window holds the spawn lock stops the spawn", opts, async () => {
  const sc = scenario("rr");
  fs.mkdirSync(sc.rt, { mode: 0o700 });
  const hooks = { onLocked: () => fs.writeFileSync(path.join(sc.rt, "retired.json"), JSON.stringify({ proto: 2, at: Date.now() })) };
  await assert.rejects(connect(sc, { timeoutMs: 1500, hooks }), (e) => e.name === "SupervisorUpdatedError");
  assert.equal(supLog(sc), "", "no supervisor was started");
});

test("review 13: server.json is replaced whole (tmp + rename), never left half-written", opts, async () => {
  const sc = scenario("sj");
  const s = await open(sc);
  const r = await s.ensure({ rowId: "A", autocomplete: true }, "switch");
  const j = JSON.parse(fs.readFileSync(path.join(sc.rt, "server.json"), "utf8"));
  assert.deepEqual(j.servers.map((x) => [x.role, x.pid]), [["fim", r.fimPid], ["gen", r.genPid]]);
  assert.deepEqual(fs.readdirSync(sc.rt).filter((f) => f.endsWith(".tmp")), []);
  s.close();
  assert.deepEqual(await drain(sc), []);
});

// ---- review-m2b-l2 (loop 3) -------------------------------------------------------

test("L2 1: a server dying mid-/health answer never hangs the queue: the ensure fails, the supervisor answers and stops on SIGTERM", opts, async () => {
  const sc = scenario("hc", { [`${FAKE}HEALTH_CRASH`]: "1", COLUMN80_SUPERVISOR_READY_TIMEOUT_MS: "3000" });
  const s = await open(sc);
  const t0 = Date.now();
  await assert.rejects(s.ensure({ rowId: "A", autocomplete: false }, "switch"), /gen server exited \(code 4\)/);
  assert.ok(Date.now() - t0 < 3000, `settled in ${Date.now() - t0} ms`);
  const st = await s.status();
  assert.equal(st.state, "down");
  process.kill(st.pid, "SIGTERM");
  assert.ok(await until(() => !pidAlive(st.pid), 3000), "SIGTERM is not stuck behind the queue");
  s.close();
  assert.deepEqual(await drain(sc), []);
});

test("L2 2: FIM exits while gen's /health call is in flight -> error, never a ready", opts, async () => {
  const sc = scenario("fi", { [`${FAKE}GEN_HEALTH_DELAY_MS`]: "1500", [`${FAKE}FIM_DIE_MS`]: "1100" });
  const s = await open(sc);
  const readies = [];
  s.on("ready", (m) => readies.push(m));
  await assert.rejects(s.ensure({ rowId: "A", autocomplete: true }, "switch"), /fim server exited \(code 2\)/);
  await sleep(1800); // past the in-flight gen health answer
  assert.deepEqual(readies, []);
  assert.notEqual((await s.status()).state, "ready");
  assert.equal(procs(sc.rt, "server").length, 0);
  s.close();
  assert.deepEqual(await drain(sc), []);
});

/** A stand-in orphan carrying `token`; on SIGUSR1 it execs into a process
 *  without the token, keeping its pid (what a reused pid looks like). */
async function orphan(token) {
  const p = spawn("python3", ["-c", "import os,signal,time\nsignal.signal(signal.SIGUSR1, lambda s,f: os.execve('/bin/sleep', ['sleep','60'], {'COLUMN80_SUPERVISOR_TEST_MARK': os.environ['COLUMN80_SUPERVISOR_TEST_MARK']}))\nprint('up', flush=True)\ntime.sleep(60)"], { env: { PATH: process.env.PATH, COLUMN80_SUPERVISOR_TEST_MARK: ROOT, COLUMN80_LAUNCH_TOKEN: token }, stdio: ["ignore", "pipe", "ignore"] });
  strays.push(p.pid);
  await new Promise((r) => p.stdout.once("data", r));
  return p;
}

/** runSupervisor in a process where SIGKILL to `pids` is swallowed (a server stuck in D state). */
function stuckRunner(sc, pids) {
  const runner = path.join(ROOT, `sup-runner-${seq++}.cjs`);
  fs.writeFileSync(runner, `"use strict";
const realKill = process.kill.bind(process);
const blocked = new Set(${JSON.stringify(pids)});
process.kill = (pid, sig) => (blocked.has(pid) && sig === "SIGKILL" ? true : realKill(pid, sig));
require(${JSON.stringify(SUP_MOD)}).runSupervisor({ dir: ${JSON.stringify(sc.rt)}, storeDir: ${JSON.stringify(STORE)}, platformKey: "linux-x64", rows: ${JSON.stringify(ROWS)}, idleMs: 60000, readyTimeoutMs: 5000, proto: 1, version: "t", testServer: ${JSON.stringify(FAKE_SERVER)}, testHooks: true });
`);
  const sup = spawn(process.execPath, [runner], { env: sc.env, stdio: ["ignore", "pipe", "ignore"] });
  strays.push(sup.pid);
  let out = "";
  sup.stdout.on("data", (d) => (out += d));
  return { sup, out: () => out };
}

test("L2 3: surviving orphans are a list checked by token: ensure is blocked while ANY is still ours; a pid that lost its token is not ours", opts, async () => {
  const sc = scenario("so");
  fs.mkdirSync(sc.rt, { mode: 0o700 });
  const fim = await orphan("tok-fim");
  const gen = await orphan("tok-gen");
  fs.writeFileSync(path.join(sc.rt, "server.json"), JSON.stringify({ servers: [{ role: "fim", pid: fim.pid, token: "tok-fim" }, { role: "gen", pid: gen.pid, token: "tok-gen" }] }));
  const r = stuckRunner(sc, [fim.pid, gen.pid]);
  assert.ok(await until(() => (r.out().match(/survived SIGKILL/g) || []).length === 2, 15000), r.out());
  const s = await open(sc);
  await assert.rejects(s.ensure({ rowId: "A", autocomplete: false }, "switch"), new RegExp(`previous model server \\(pid ${fim.pid}\\) is still exiting`));
  gen.kill("SIGKILL"); // the gen orphan finally exits; the FIM orphan does not
  await new Promise((res) => gen.once("exit", res));
  await assert.rejects(s.ensure({ rowId: "A", autocomplete: false }, "switch"), /is still exiting/, "the FIM orphan still blocks");
  assert.ok(fs.existsSync(path.join(sc.rt, "server.json")), "server.json kept while any orphan is ours");
  fim.kill("SIGUSR1"); // same pid, no token: a reused pid
  assert.ok(await until(() => !fs.readFileSync(`/proc/${fim.pid}/environ`, "utf8").includes("tok-fim"), 3000));
  assert.ok(pidAlive(fim.pid));
  const ready = await s.ensure({ rowId: "A", autocomplete: false }, "switch");
  assert.ok(pidAlive(ready.genPid), "a pid that lost its token no longer blocks");
  s.close();
  fim.kill("SIGKILL");
  r.sup.kill("SIGTERM"); // its idle exit is 60 s: the reaping takes 10 s
  assert.deepEqual(await drain(sc), []);
});

test("L2 4: withFileLock honours waitMs while a stale lock's breaker is held by a live process", async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, "lk-"));
  const lock = path.join(dir, "spawn.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483646, start: 1, nonce: "dead" }));
  fs.writeFileSync(`${lock}.break`, JSON.stringify({ pid: process.pid, nonce: "live breaker" }));
  const t0 = Date.now();
  await assert.rejects(client.withFileLock(lock, { label: "spawn", what: "testing", waitMs: 300 }, async () => "got it"), (e) => e.name === "LockHeldError");
  const took = Date.now() - t0;
  assert.ok(took < 500, `gave up in ${took} ms`);
});

test("L2 5: a supervisor that exits 1 is started at most 3 times and the rejection names its reason", opts, async () => {
  const sc = scenario("x1");
  const bad = path.join(ROOT, "bad-sup.js");
  fs.writeFileSync(bad, `process.stderr.write("boom: the runtime is broken\\n"); process.exit(1);`);
  let spawned = 0;
  const t0 = Date.now();
  await assert.rejects(connect(sc, { supervisorJs: bad, timeoutMs: 20000, hooks: { onSpawn: () => spawned++ } }), /exited with code 1: boom: the runtime is broken/);
  assert.equal(spawned, 3);
  assert.ok(Date.now() - t0 >= 300, "backed off between starts");
});

test("L2 5: a listen error other than EADDRINUSE exits 1 with the reason; a dangling symlink at sup.sock is cleared and one supervisor starts", opts, async () => {
  const long = path.join(ROOT, "l".repeat(120 - ROOT.length));
  const sc = scenario("ln", { COLUMN80_RUNTIME_DIR: long });
  const sup = spawn(process.execPath, [SUP_JS], { env: sc.env, stdio: ["ignore", "ignore", "pipe"] });
  strays.push(sup.pid);
  let err = "";
  sup.stderr.on("data", (d) => (err += d));
  assert.equal(await new Promise((r) => sup.once("exit", r)), 1);
  assert.match(err, /cannot listen on .*sup\.sock/);

  const sc2 = scenario("dg");
  fs.mkdirSync(sc2.rt, { mode: 0o700 });
  fs.symlinkSync("/nonexistent-c80-target", path.join(sc2.rt, "sup.sock"));
  let stale = 0;
  const s = await open(sc2, { hooks: { onStaleSocket: () => stale++ } });
  assert.equal(stale, 1);
  assert.equal(count(supLog(sc2), /supervisor boot/g), 1);
  s.close();
  assert.deepEqual(await drain(sc2), []);
});

test("L2 6: a retirement that lands while recover() is stopping the crashed set starts no server", opts, async () => {
  const sc = scenario("rv", { [`${FAKE}EXIT_DELAY_MS`]: "600" });
  const s = await open(sc);
  const r = await s.ensure({ rowId: "A", autocomplete: true }, "switch");
  assert.equal(ledger(sc).length, 2);
  await httpGet(r.genPort, "/crash");
  await sleep(100); // recover() is inside stopSet(fim): 600 ms SIGTERM grace
  const sock = rawSocket(sc);
  await new Promise((res) => sock.once("connect", res));
  const got = [];
  let buf = "";
  sock.on("error", () => undefined);
  sock.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.ev === "hello") got.push(m); } });
  sock.write(JSON.stringify({ op: "hello", proto: 2, client: "newer", id: 1 }) + "\n");
  assert.ok(await until(() => got.length === 1, 3000));
  assert.equal(got[0].retiring, true);
  assert.ok(await until(() => procs(sc.rt).length === 0, 8000), "the supervisor retired");
  assert.equal(ledger(sc).length, 2, `no server started after retiring: ${JSON.stringify(ledger(sc).map((l) => l.role))}`);
  s.close();
  sock.destroy();
});

test("runtime is the extracted dir: a row listing the runtime archives starts with the dirs present and the archive objects collected", opts, async () => {
  for (const a of RUNTIME_ARCHIVES) {
    assert.equal(fs.existsSync(path.join(STORE, "objects", a.sha256)), false, "precondition: no archive object");
    assert.ok(fs.existsSync(path.join(STORE, "runtimes", a.sha256)), "precondition: extracted dir present");
  }
  const sc = scenario("rta");
  const s = await open(sc);
  const r = await s.ensure({ rowId: "RTA", autocomplete: true }, "switch");
  assert.ok(pidAlive(r.genPid) && pidAlive(r.fimPid));
  s.close();
  assert.deepEqual(await drain(sc), []);
});
