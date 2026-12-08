// Adversarial evidence tests (Phase 2 disk sync + project identity). Failing
// rows are findings. Run:
//   SKIP_LIVE=1 node --test test/c80p2-adv-disksync.test.cjs
//
// Finding 3: ProjectPool keys on path.resolve(projectRoot), not
//   fs.realpathSync(projectRoot), so two spellings of one project (macOS
//   /var vs /private/var, or any symlinked root) start a SECOND language
//   server for the same files. goal.md hard-constraint 6 requires realpath.
//
// Finding 4: staleness is detected by mtimeMs+size only. diskSync claims a
//   "hash tiebreak" and tsLsExtractor's getScriptVersion encodes mtime:size,
//   so a same-length edit whose mtime is preserved (rsync -t / tar / restored
//   checkout) answers from the stale overlay.
//
// Finding 5: a source file created after the daemon started is invisible to
//   resolveType until a tsconfig edit restarts the worker: TsLsExtractor
//   freezes parsed.fileNames at construction, and getScriptFileNames only
//   adds overlay keys.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { spawnSync } = require("child_process");
const { pathToFileURL } = require("url");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const DAEMON = path.join(REPO, "dist", "c80d.cjs");
const NODE = process.execPath;
const TYPESCRIPT = path.join(REPO, "node_modules", "typescript");

const scratch = [];
const pids = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mkdir = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80adv-${tag}-`)));
  scratch.push(dir);
  return dir;
};
const mkRuntime = (tag) => {
  const dir = mkdir(tag);
  fs.chmodSync(dir, 0o700);
  return dir;
};
const envFor = (runtimeDir) => ({ ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" });
const canon = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

let rpcId = 1;
const rpc = (socketPath, method, params, timeout = 30000) =>
  new Promise((resolve, reject) => {
    const id = rpcId++;
    const sock = net.createConnection(socketPath);
    let buf = "";
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`rpc ${method} timed out`)), timeout);
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      const payload = { id, method };
      if (params !== undefined) payload.params = params;
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, nl)); } catch (e) { return finish(e); }
      if (msg.id !== id) return finish(new Error(`id mismatch ${msg.id} != ${id}`));
      if (msg.ok) finish(null, msg.result);
      else finish(new Error(msg.error?.message ?? "refused"));
    });
    sock.on("error", (e) => finish(e));
    sock.on("close", () => { if (!done) finish(new Error("socket closed before response")); });
  });

function fixture(tag) {
  const root = mkdir(tag);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ include: ["src"] }, null, 2) + "\n");
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT, path.join(root, "node_modules", "typescript"), process.platform === "win32" ? "junction" : "dir");
  return root;
}

async function startDaemon(root, runtimeDir) {
  const env = envFor(runtimeDir);
  const warm = spawnSync(NODE, [BIN, "warm", "--root", root, "--lang", "typescript", "--json"], {
    cwd: root, encoding: "utf8", timeout: 60000, env,
  });
  assert.strictEqual(warm.status, 0, `warm exits 0; stdout=${JSON.stringify(warm.stdout)} stderr=${JSON.stringify(warm.stderr)}`);
  const envWarm = JSON.parse((warm.stdout || "").trim());
  const { pid, socketPath } = envWarm.result;
  pids.add(pid);
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const st = await rpc(socketPath, "status");
    const ex = (st.extractors || []).find((e) => e.languageId === "typescript");
    if (ex && ex.state === "ready") return { pid, socketPath, root: canon(root) };
    if (ex && ex.state === "error") assert.fail(`typescript extractor errored: ${JSON.stringify(ex)}`);
    await sleep(250);
  }
  assert.fail(`typescript extractor never became ready for ${root}`);
}

function stopDaemon(root, runtimeDir) {
  spawnSync(NODE, [BIN, "stop", "--root", root, "--json"], {
    cwd: root, encoding: "utf8", timeout: 20000, env: envFor(runtimeDir),
  });
}

test("project identity: a symlinked projectRoot must not start a second extractor [finding: path.resolve instead of realpath]", async (ctx) => {
  if (!fs.existsSync(BIN) || !fs.existsSync(DAEMON)) return ctx.skip("dist/c80*.cjs missing");
  const root = fixture("ident-root");
  fs.writeFileSync(path.join(root, "src", "m.ts"), "export interface Ident { a: number }\n");
  const runtimeDir = mkRuntime("ident-rt");
  const linkParent = mkdir("ident-linkparent");
  const link = path.join(linkParent, "root-link");
  fs.symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  const d = await startDaemon(root, runtimeDir);
  try {
    await rpc(d.socketPath, "resolveType", { projectRoot: link, languageId: "typescript", name: "Ident" });
    const st = await rpc(d.socketPath, "status");
    const sameProject = (st.extractors || []).filter(
      (e) => e.languageId === "typescript" && canon(e.projectRoot) === canon(root)
    );
    assert.strictEqual(
      sameProject.length,
      1,
      `one physical project must have one extractor; got ${JSON.stringify(st.extractors)} - the symlinked spelling created a duplicate`
    );
  } finally {
    stopDaemon(root, runtimeDir);
  }
});

test("stat drain: a same-size edit with a preserved mtime must still be visible [finding: no hash tiebreak]", async (ctx) => {
  if (!fs.existsSync(BIN) || !fs.existsSync(DAEMON)) return ctx.skip("dist/c80*.cjs missing");
  const root = fixture("hash-root");
  const file = path.join(root, "src", "m.ts");
  fs.writeFileSync(file, "export interface OldSym { a: number }\n");
  // Pin a whole-second mtime before priming statCache: on Linux ext4/tmpfs,
  // statSync().mtimeMs carries sub-microsecond nanoseconds that utimesSync
  // truncates, so restoring a fresh write's raw float mtimeMs drifts.
  const pinnedSec = Math.floor(Date.now() / 1000) - 5;
  fs.utimesSync(file, pinnedSec, pinnedSec);
  const runtimeDir = mkRuntime("hash-rt");
  const d = await startDaemon(root, runtimeDir);
  try {
    // Prime statCache for m.ts and put its text in the overlay.
    await rpc(d.socketPath, "symbols", { projectRoot: root, languageId: "typescript", uri: pathToFileURL(file).href });
    const before = await rpc(d.socketPath, "resolveType", { projectRoot: root, languageId: "typescript", name: "OldSym" });
    assert.ok(before && before.uri, "OldSym resolves before the edit");
    const st = fs.statSync(file);
    fs.writeFileSync(file, "export interface NewSym { a: number }\n"); // same byte length
    fs.utimesSync(file, pinnedSec, pinnedSec);
    const st2 = fs.statSync(file);
    assert.ok(st2.mtimeMs === st.mtimeMs && st2.size === st.size, "the test restored mtime and size exactly");

    const after = await rpc(d.socketPath, "resolveType", { projectRoot: root, languageId: "typescript", name: "NewSym" });
    assert.ok(after && after.uri, `NewSym must be visible after a same-size mtime-preserving edit; got ${JSON.stringify(after)} (stale overlay)`);
  } finally {
    stopDaemon(root, runtimeDir);
  }
});

test("new file after startup: a file created under the project must be resolvable [finding: fixed root file list]", async (ctx) => {
  if (!fs.existsSync(BIN) || !fs.existsSync(DAEMON)) return ctx.skip("dist/c80*.cjs missing");
  const root = fixture("newfile-root");
  fs.writeFileSync(path.join(root, "src", "m.ts"), "export const existing: number = 1;\n");
  const runtimeDir = mkRuntime("newfile-rt");
  const d = await startDaemon(root, runtimeDir);
  try {
    fs.writeFileSync(path.join(root, "src", "later.ts"), "export interface Later { y: number }\n");
    const res = await rpc(d.socketPath, "resolveType", { projectRoot: root, languageId: "typescript", name: "Later" });
    assert.ok(res && res.uri, `a file created after startup must be visible to resolveType; got ${JSON.stringify(res)}`);
  } finally {
    stopDaemon(root, runtimeDir);
  }
});

test.after(() => {
  for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch {} }
  for (const dir of scratch) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});
