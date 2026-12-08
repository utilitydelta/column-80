// Adversarial evidence tests (Phase 2 headless transports). These run the
// SHIPPED transport classes against fake LSP servers, so no real toolchain is
// involved. Run:
//   SKIP_LIVE=1 node --test test/c80p2-adv-transports.test.cjs
//
// Verified-good rows (they should PASS):
//   - RaLspExtractor sends initializationOptions.cargo.targetDir === true and
//     buildScripts.enable === true.
//   - RaLspExtractor.whenReady() resolves on a live server that sends no
//     cachePriming progress (quiet-window probe fallback), and REJECTS when
//     the server dies - it neither hangs nor resolves against a corpse.
//   - PyLspExtractor.start() opens a workspace .py file, and a stub .pyi query
//     does not burn the 9s publishDiagnostics poll.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { bundleCore } = require("./.blind-util.cjs");

let mod = {};
let cleanup = () => {};
let bundleError;
try {
  ({ mod, cleanup } = bundleCore(
    "c80p2-adv-transports",
    `export { RaLspExtractor } from "../src/core/raLspClient";\n` +
      `export { PyLspExtractor } from "../src/core/pyLspExtractor";\n`
  ));
} catch (e) {
  bundleError = e;
}
const { RaLspExtractor, PyLspExtractor } = mod;

const scratch = [];
const mk = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80adv-t-${tag}-`)));
  scratch.push(dir);
  return dir;
};

// A minimal LSP server. Answers every request (initialize with capabilities,
// everything else with null), logs every inbound message, and optionally exits
// shortly after the initialize reply.
const FAKE_LSP = `#!/usr/bin/env node
const fs = require("fs");
const log = process.env.FAKE_LSP_LOG;
let buf = Buffer.alloc(0);
function send(o) {
  const b = Buffer.from(JSON.stringify(o));
  process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n");
  process.stdout.write(b);
}
process.stdin.on("data", (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const m = /Content-Length: (\\d+)/i.exec(buf.subarray(0, sep).toString());
    if (!m) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const body = buf.subarray(sep + 4, sep + 4 + len).toString();
    buf = buf.subarray(sep + 4 + len);
    const msg = JSON.parse(body);
    if (log) fs.appendFileSync(log, JSON.stringify(msg) + "\\n");
    if (msg.id !== undefined) {
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
        if (process.env.FAKE_LSP_EXIT_AFTER_INIT === "1") setTimeout(() => process.exit(0), 250);
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: null });
      }
    }
  }
});
process.stdin.resume();
`;

function fakeBin(dir, name) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, FAKE_LSP);
  fs.chmodSync(p, 0o755);
  return p;
}
function logMessages(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("ra: initialize carries cargo.targetDir=true and buildScripts.enable=true, and whenReady resolves via the quiet-window probe", async (ctx) => {
  if (bundleError) return ctx.skip(`bundle failed: ${bundleError.message}`);
  const binDir = mk("ra-bin");
  fakeBin(binDir, "rust-analyzer");
  const root = mk("ra-root");
  const log = path.join(binDir, "ra.log");
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;
  process.env.FAKE_LSP_LOG = log;
  delete process.env.FAKE_LSP_EXIT_AFTER_INIT;
  let ex;
  try {
    ex = await RaLspExtractor.start({ workspaceRoot: root });
    const t0 = Date.now();
    await ex.whenReady(8000);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 7000, `whenReady must not hang; took ${elapsed}ms`);
    const init = logMessages(log).find((m) => m.method === "initialize");
    assert.ok(init, "the fake server received initialize");
    const opts = init.params.initializationOptions || {};
    assert.strictEqual(opts.cargo?.targetDir, true, "initializationOptions.cargo.targetDir is true");
    assert.strictEqual(opts.cargo?.buildScripts?.enable, true, "initializationOptions.cargo.buildScripts.enable is true");
  } finally {
    if (ex) ex.dispose();
    process.env.PATH = oldPath;
    delete process.env.FAKE_LSP_LOG;
    delete process.env.FAKE_LSP_EXIT_AFTER_INIT;
  }
});

test("ra: whenReady rejects when the server dies instead of hanging or resolving", async (ctx) => {
  if (bundleError) return ctx.skip(`bundle failed: ${bundleError.message}`);
  const binDir = mk("ra-dead-bin");
  fakeBin(binDir, "rust-analyzer");
  const root = mk("ra-dead-root");
  const log = path.join(binDir, "ra.log");
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;
  process.env.FAKE_LSP_LOG = log;
  process.env.FAKE_LSP_EXIT_AFTER_INIT = "1";
  let ex;
  try {
    ex = await RaLspExtractor.start({ workspaceRoot: root });
    const t0 = Date.now();
    let resolved = false;
    let rejected = false;
    try {
      await ex.whenReady(8000);
      resolved = true;
    } catch {
      rejected = true;
    }
    const elapsed = Date.now() - t0;
    assert.strictEqual(resolved, false, "whenReady must not resolve against a dead server");
    assert.strictEqual(rejected, true, "whenReady must reject when the server dies");
    assert.ok(elapsed < 7000, `the rejection must be bounded; took ${elapsed}ms`);
  } finally {
    if (ex) ex.dispose();
    process.env.PATH = oldPath;
    delete process.env.FAKE_LSP_LOG;
    delete process.env.FAKE_LSP_EXIT_AFTER_INIT;
  }
});

test("py: start opens a workspace .py file and a stub .pyi query does not burn the 9s poll", async (ctx) => {
  if (bundleError) return ctx.skip(`bundle failed: ${bundleError.message}`);
  const binDir = mk("py-bin");
  const server = fakeBin(binDir, "fake-pyright");
  const root = mk("py-root");
  fs.writeFileSync(path.join(root, "a.py"), "X = 1\n");
  const stub = path.join(root, "types.pyi");
  fs.writeFileSync(stub, "class X: ...\n");
  const log = path.join(binDir, "py.log");
  const old = process.env.FAKE_LSP_LOG;
  process.env.FAKE_LSP_LOG = log;
  let ex;
  try {
    ex = await PyLspExtractor.start({ projectRoot: root, serverPath: server });
    // The didOpen is written after the initialize reply; let the fake read it.
    const expectedUri = pathToFileURL(path.join(root, "a.py")).href;
    const openDeadline = Date.now() + 3000;
    let opened = [];
    while (Date.now() < openDeadline) {
      opened = logMessages(log).filter((m) => m.method === "textDocument/didOpen");
      if (opened.some((m) => m.params?.textDocument?.uri === expectedUri)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(
      opened.some((m) => m.params?.textDocument?.uri === expectedUri),
      `start must open a workspace .py so workspace/symbol is armed; sent ${JSON.stringify(opened)}`
    );

    const t0 = Date.now();
    await ex.documentSymbolsForTest(pathToFileURL(stub).href);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3000, `a .pyi stub symbol query must not wait on publishDiagnostics; took ${elapsed}ms`);
  } finally {
    if (ex) ex.dispose();
    if (old === undefined) delete process.env.FAKE_LSP_LOG; else process.env.FAKE_LSP_LOG = old;
  }
});

test.after(() => {
  for (const dir of scratch) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  cleanup();
});
