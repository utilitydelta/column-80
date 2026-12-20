// Blind oracle, session-v97 milestone M2c: the VS Code wiring of the managed
// llama-server (one click, Linux x64 NVIDIA).
//
// CONTRACT. session-v97/m2-surface.md "M2c — VS Code wiring" and "M2c facade
// (F1–F16)". F10 (oracle rulings) wins over F3–F7, F11/F16 over F7 for Use Ollama, F12 names the pick hook,
// F13 makes <store>/records/<editorId>.json the record's truth (globalState a copy), F14 adds the
// per-store setup lock and journal, F15 removal/toggle/partial rules; F wins over the M2c prose; both are bounded by the amendments
// C*/D*/E*. Intent: goal.md M2 and Invariants 2, 3, 5, 8; journeys J1, J2, J3.
// Every assertion names the clause it pins.
//
// WHAT THIS ORACLE READ. The contract, goal and journeys; the public exports
// (and JSDoc) of src/core/catalogue.ts, recommend.ts, machine.ts, setupGuide.ts,
// store.ts, verify.ts, supervisor/supervisorClient.ts and supervisor/protocol.ts;
// the export lines and SetupModelsDeps of src/vscode/setupModels.ts; the M1b
// harness (test/blind-v97-m1b-setup-models.test.cjs, test/.blind-util.cjs,
// test/.activation-stub.cjs); package.json scripts and esbuild.mjs's entries.
// It never read setupModels.ts internals, src/core/managedRoute.ts,
// src/core/uninstall.ts, or any new src/vscode file.
//
// HOW IT BINDS.
//   - F1/F2 are bundled through namespaces: a missing export is a red "not
//     exported" row, a missing module a red build row.
//   - F3/F4/F5/F7 drive runSetupModels with SetupModelsDeps.managed set to
//     recording fakes (installRuntime, downloadArtifact, installFim, register,
//     unregister, collectGarbage, freeBytes, connectSupervisor -> a fake
//     SupervisorSession, verifySetup). No byte is downloaded, no server runs.
//   - F6 has no injection seam in the facade: activation uses the real
//     connectOrSpawn. It is driven through the product's real activate() with
//     node:net patched so a connection to the supervisor's socket meets an
//     in-memory supervisor that speaks the M2b wire protocol (hello, ensure,
//     ready, down, error). The bundle defines __RELEASE__=false and sets
//     COLUMN80_SUPERVISOR_TEST=1 + COLUMN80_RUNTIME_DIR to a scratch dir so the
//     rendezvous stays out of /run/user (E6/E7).
//   - The MANAGED_INSTALLER_BUILT x MANAGED_AUTOMATION grid: the shipped value is
//     asserted, and each constant is varied by rewriting its declaration in a
//     separate bundle (an esbuild onLoad transform of recommend.ts); if the
//     declaration is not in the shape the rewrite finds, that row skips and says
//     so.
//
// ISOLATION (F13). Every row gets its own fresh store dir (the injected storeDir,
// or COLUMN80_STORE_DIR for activation rows) and seeds a record through the store
// file, plus the globalState copy where the row is about the copy.
//
// HERMETIC. globalThis.fetch, http(s).request/get, child_process launchers and
// node:net path connections are replaced before anything runs. The real store
// functions run only against scratch dirs (F7 Remove, F8 uninstall).
//
// Run: SKIP_LIVE=1 node --test test/blind-v97-m2c-managed.test.cjs

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { Duplex } = require("node:stream");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const esbuild = require("esbuild");

const ROOT = path.join(__dirname, "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const realSpawnSync = childProcess.spawnSync;

// The scratch dir name carries "column80" so a supervisor socket under it is
// recognised by the net patch below.
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "blind-v97-m2c-column80-")));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_STORE_DIR = path.join(SCRATCH, "store-env");
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");
process.env.COLUMN80_SUPERVISOR_TEST = "1";
process.env.COLUMN80_RUNTIME_DIR = path.join(SCRATCH, "runtime");
fs.mkdirSync(process.env.COLUMN80_RUNTIME_DIR, { recursive: true, mode: 0o700 });

// ---------------------------------------------------------------------------
// network recorders
// ---------------------------------------------------------------------------

const netLog = [];
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input && input.url);
  netLog.push({ via: "fetch", url });
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error(`connect ECONNREFUSED (blind-v97-m2c refused ${url})`), { code: "ECONNREFUSED" });
  throw err;
};
function refusedRequest(url) {
  const req = new EventEmitter();
  const fail = () =>
    setImmediate(() => req.emit("error", Object.assign(new Error(`connect ECONNREFUSED (blind-v97-m2c refused ${url})`), { code: "ECONNREFUSED" })));
  Object.assign(req, {
    write: () => true,
    end: () => {
      fail();
      return req;
    },
    destroy: () => req,
    abort: () => {},
    setTimeout: () => req,
    setHeader: () => {},
    setNoDelay: () => {},
    setSocketKeepAlive: () => {},
  });
  return req;
}
for (const [modName, mod] of [
  ["http", http],
  ["https", https],
]) {
  mod.request = (...args) => {
    const url = String(args[0] && (args[0].href || args[0].hostname || args[0].host || args[0]));
    netLog.push({ via: `${modName}.request`, url });
    return refusedRequest(url);
  };
  mod.get = (...args) => {
    const url = String(args[0] && (args[0].href || args[0].hostname || args[0].host || args[0]));
    netLog.push({ via: `${modName}.get`, url });
    const r = refusedRequest(url);
    r.end();
    return r;
  };
}

// ---------------------------------------------------------------------------
// the in-memory supervisor (F6): node:net path connections under a "column80"
// path speak the M2b wire protocol
// ---------------------------------------------------------------------------

const wire = {
  conns: [],
  ops: [],
  hold: false,
  pending: [],
  reset() {
    this.conns.length = 0;
    this.ops.length = 0;
    this.pending.length = 0;
    this.hold = false;
  },
};
const WIRE_GEN = { port: 41101, pid: 991 };
const WIRE_FIM = { port: 41102, pid: 992 };
function wireReady(op) {
  return {
    ev: "ready",
    ...(op.id !== undefined ? { id: op.id } : {}),
    genPort: WIRE_GEN.port,
    genPid: WIRE_GEN.pid,
    ...(op.setup && op.setup.autocomplete ? { fimPort: WIRE_FIM.port, fimPid: WIRE_FIM.pid } : {}),
    setup: op.setup,
    gen: 1,
  };
}
function fakeSupervisorSocket(target) {
  let buf = "";
  const conn = { target, send: null, sock: null };
  const sock = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let op;
        try {
          op = JSON.parse(line);
        } catch {
          continue;
        }
        wire.ops.push(op);
        const idPart = op.id !== undefined ? { id: op.id } : {};
        if (op.op === "hello") send({ ev: "hello", proto: 1, version: "blind-wire", ...idPart });
        else if (op.op === "status") send({ ev: "status", ...idPart, state: "idle" });
        else if (op.op === "stop") send({ ev: "down", ...idPart, reason: "stopped" });
        else if (op.op === "ensure") {
          if (wire.hold) wire.pending.push({ op, send });
          else send(wireReady(op));
        }
      }
      cb();
    },
  });
  const send = (obj) => {
    if (!sock.destroyed) sock.push(JSON.stringify(obj) + "\n");
  };
  conn.send = send;
  conn.sock = sock;
  for (const m of ["setNoDelay", "setKeepAlive", "setTimeout", "ref", "unref"]) sock[m] = () => sock;
  sock.connecting = true;
  wire.conns.push(conn);
  setImmediate(() => {
    sock.connecting = false;
    sock.emit("connect");
    sock.emit("ready");
  });
  return sock;
}
wire.releaseReady = () => {
  for (const { op, send } of wire.pending.splice(0)) send(wireReady(op));
};
wire.broadcast = (obj) => {
  for (const c of wire.conns) c.send(obj);
};
const realCreateConnection = net.createConnection;
function patchedConnect(...args) {
  const a0 = args[0];
  const p = typeof a0 === "string" ? a0 : a0 && typeof a0 === "object" && typeof a0.path === "string" ? a0.path : undefined;
  if (p !== undefined && p.includes("column80")) {
    const sock = fakeSupervisorSocket(p);
    const cb = args.find((x) => typeof x === "function");
    if (cb) sock.once("connect", cb);
    return sock;
  }
  if (p !== undefined) {
    netLog.push({ via: "net", url: p });
  }
  return realCreateConnection.apply(net, args);
}
net.createConnection = patchedConnect;
net.connect = patchedConnect;

// ---------------------------------------------------------------------------
// the vscode stub for the Set Up Models surface (derived from the M1b stub;
// adds a controllable withProgress and records config writes on the timeline)
// ---------------------------------------------------------------------------

const CONFIG_DEFAULTS = {};
for (const block of [].concat(PKG.contributes.configuration || [])) {
  for (const [k, v] of Object.entries(block.properties || {})) {
    if ("default" in v) CONFIG_DEFAULTS[k.replace(/^column80\./, "")] = v.default;
  }
}

const RUN = `${process.pid}`;
const STUB = path.join(__dirname, `.blind-v97-m2c-${RUN}-stub.cjs`);
fs.writeFileSync(
  STUB,
  `
const DEFAULTS = ${JSON.stringify(CONFIG_DEFAULTS)};
const state = {
  config: {}, updates: [],
  messages: [], msgResponder: null,
  quickPicks: [], qpQueue: [],
  inputs: [], inputQueue: [],
  docs: [], fileOpens: [], shown: [],
  commands: {}, executeCalls: [], events: [], statusItems: [], progress: [],
};
class EventEmitter {
  constructor() { this.handlers = []; }
  get event() { return (fn) => { this.handlers.push(fn); return { dispose() {} }; }; }
  fire(x) { for (const h of this.handlers) h(x); }
  dispose() {}
}
class Disposable {
  constructor(fn) { this.fn = fn; }
  dispose() { if (this.fn) this.fn(); }
  static from(...ds) { return new Disposable(() => ds.forEach((d) => d && d.dispose && d.dispose())); }
}
const disposable = () => ({ dispose() {} });
const mkUri = (s) => ({ scheme: String(s).split(":")[0], fsPath: String(s).replace(/^[a-z]+:\\/\\//, ""), path: String(s), toString: () => String(s), with() { return this; } });
const nextQp = async (items, opts) => {
  const resolved = await items;
  state.quickPicks.push({ items: resolved, opts, at: state.events.length });
  state.events.push("qp");
  const responder = state.qpQueue.shift();
  return responder ? responder(resolved, opts) : undefined;
};
const showMessage = (kind) => async (message, ...rest) => {
  let options;
  if (rest.length && rest[0] && typeof rest[0] === "object" && typeof rest[0].title !== "string") options = rest.shift();
  const actions = rest.map((a) => (typeof a === "string" ? a : a.title));
  const entry = { kind, message, actions, options, at: state.events.length };
  state.messages.push(entry);
  state.events.push("message");
  const r = state.msgResponder ? await state.msgResponder(message, actions, entry) : undefined;
  if (r === undefined) return undefined;
  const i = actions.indexOf(r);
  state.events.push("msg:" + r);
  return i >= 0 ? rest[i] : undefined;
};
let untitled = 0;
module.exports = {
  __state: state,
  version: "1.95.0",
  EventEmitter, Disposable,
  ThemeColor: class { constructor(id) { this.id = id; } },
  MarkdownString: class { constructor(v) { this.value = v || ""; } appendMarkdown(t) { this.value += t; return this; } },
  ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
  SymbolKind: { Function: 11, Method: 5, Constructor: 8 },
  Uri: { parse: (s) => mkUri(s), file: (p) => mkUri("file://" + p), joinPath: (b, ...s) => mkUri([String(b), ...s].join("/")) },
  workspace: {
    getConfiguration: (section) => {
      const norm = (key) => {
        const full = section ? section + "." + key : key;
        return full.startsWith("column80.") ? full.slice("column80.".length) : full;
      };
      return {
        get: (key, fallback) => {
          const k = norm(key);
          if (k in state.config) return state.config[k];
          if (k in DEFAULTS) return DEFAULTS[k];
          return fallback;
        },
        has: (key) => norm(key) in state.config || norm(key) in DEFAULTS,
        inspect: (key) => {
          const k = norm(key);
          const info = { key: "column80." + k, defaultValue: DEFAULTS[k] };
          if (k in state.config) info.globalValue = state.config[k];
          return info;
        },
        update: async (key, value, target) => {
          const k = norm(key);
          state.updates.push({ key: k, value, target, at: state.events.length });
          state.events.push("config:" + k);
          if (value === undefined) delete state.config[k]; else state.config[k] = value;
        },
      };
    },
    onDidChangeConfiguration: () => disposable(),
    registerTextDocumentContentProvider: () => disposable(),
    openTextDocument: async (arg) => {
      if (arg && typeof arg === "object" && !arg.scheme && ("content" in arg || "language" in arg)) {
        untitled += 1;
        const doc = { uri: mkUri("untitled:Untitled-" + untitled), isUntitled: true, languageId: arg.language || "plaintext", version: 1, getText: () => String(arg.content || "") };
        state.docs.push({ language: arg.language, content: String(arg.content || ""), doc, at: state.events.length });
        state.events.push("doc");
        return doc;
      }
      state.fileOpens.push(String(arg));
      return { uri: arg, isUntitled: false, languageId: "plaintext", version: 1, getText: () => "" };
    },
    fs: {
      writeFile: async () => {},
      stat: async () => ({ type: 1 }),
      readFile: async () => new Uint8Array(),
      createDirectory: async () => {},
    },
    get workspaceFolders() { return undefined; },
  },
  languages: { setTextDocumentLanguage: async (doc, lang) => { doc.languageId = lang; return doc; } },
  window: {
    showInformationMessage: showMessage("info"),
    showWarningMessage: showMessage("warn"),
    showErrorMessage: showMessage("error"),
    showQuickPick: async (items, opts) => nextQp(items, opts),
    createQuickPick: () => {
      const accept = [], hide = [], sel = [];
      const qp = {
        items: [], selectedItems: [], activeItems: [], value: "", title: undefined, placeholder: undefined,
        busy: false, enabled: true, ignoreFocusOut: false, matchOnDescription: false, matchOnDetail: false,
        canSelectMany: false, buttons: [],
        onDidAccept: (f) => { accept.push(f); return disposable(); },
        onDidHide: (f) => { hide.push(f); return disposable(); },
        onDidChangeSelection: (f) => { sel.push(f); return disposable(); },
        onDidChangeActive: () => disposable(), onDidChangeValue: () => disposable(),
        onDidTriggerButton: () => disposable(), onDidTriggerItemButton: () => disposable(),
        show() {
          setTimeout(async () => {
            const choice = await nextQp(qp.items, { title: qp.title, placeHolder: qp.placeholder });
            if (choice) {
              qp.selectedItems = [choice]; qp.activeItems = [choice];
              for (const f of sel) f([choice]);
              for (const f of accept) f();
            } else {
              for (const f of hide) f();
            }
          }, 0);
        },
        hide() { for (const f of hide) f(); },
        dispose() {},
      };
      return qp;
    },
    showInputBox: async (opts = {}) => {
      state.inputs.push(opts);
      const responder = state.inputQueue.shift();
      const value = typeof responder === "function" ? await responder(opts) : responder;
      if (value === undefined) return undefined;
      if (typeof opts.validateInput === "function") {
        const v = await opts.validateInput(value);
        const text = v && typeof v === "object" ? v.message : v;
        if (text) return undefined;
      }
      return value;
    },
    showTextDocument: async (doc, opts) => {
      state.shown.push({ doc, opts });
      return { document: doc, selection: undefined, revealRange() {}, setDecorations() {} };
    },
    withProgress: async (opts, task) => {
      const rec = { opts, reports: [], handlers: [] };
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: (f) => { rec.handlers.push(f); return disposable(); },
      };
      rec.cancel = () => { token.isCancellationRequested = true; for (const f of rec.handlers) f(); };
      state.progress.push(rec);
      state.events.push("progress:start");
      try {
        return await task({ report: (v) => { rec.reports.push(v); } }, token);
      } finally {
        state.events.push("progress:end");
      }
    },
    setStatusBarMessage: () => disposable(),
    onDidChangeWindowState: () => disposable(),
    createStatusBarItem: (...args) => {
      const it = { args, text: "", tooltip: "", command: undefined, shown: false, disposed: false,
        show() { this.shown = true; }, hide() { this.shown = false; }, dispose() { this.disposed = true; this.shown = false; } };
      state.statusItems.push(it);
      return it;
    },
    createTerminal: () => ({ show() {}, sendText() {}, dispose() {} }),
    get terminals() { return []; },
    tabGroups: { all: [], onDidChangeTabs: () => disposable(), close: async () => {} },
  },
  commands: {
    registerCommand: (id, fn) => { state.commands[id] = fn; return disposable(); },
    executeCommand: async (id, ...args) => {
      state.executeCalls.push({ id, args });
      state.events.push("exec:" + id);
      if (state.commands[id]) return state.commands[id](...args);
      return undefined;
    },
    getCommands: async () => Object.keys(state.commands),
  },
  env: { remoteName: undefined, appName: "stub", openExternal: async () => true, clipboard: { writeText: async () => {} } },
};
`,
);

// ---------------------------------------------------------------------------
// bundles (all built before child_process is replaced: esbuild needs it)
// ---------------------------------------------------------------------------

const BUILT = [STUB];
const DEFINE = { __RELEASE__: "false" };
function build(tag, source, { alias = { vscode: STUB } } = {}) {
  const entry = path.join(__dirname, `.blind-v97-m2c-${RUN}-${tag}.entry.ts`);
  const outfile = path.join(__dirname, `.blind-v97-m2c-${RUN}-${tag}.bundle.cjs`);
  BUILT.push(entry, outfile);
  fs.writeFileSync(entry, source);
  try {
    esbuild.buildSync({ entryPoints: [entry], bundle: true, outfile, format: "cjs", platform: "node", logLevel: "silent", alias, define: DEFINE });
    return { outfile };
  } catch (err) {
    return { error: String(err && err.message ? err.message : err) };
  }
}
/** Plugins need esbuild's async API. Called before child_process is replaced:
 *  the call starts esbuild's service process synchronously. */
function buildAsync(tag, source, plugins) {
  const entry = path.join(__dirname, `.blind-v97-m2c-${RUN}-${tag}.entry.ts`);
  const outfile = path.join(__dirname, `.blind-v97-m2c-${RUN}-${tag}.bundle.cjs`);
  BUILT.push(entry, outfile);
  fs.writeFileSync(entry, source);
  return esbuild
    .build({ entryPoints: [entry], bundle: true, outfile, format: "cjs", platform: "node", logLevel: "silent", alias: { vscode: STUB }, plugins, define: DEFINE })
    .then(() => ({ outfile }))
    .catch((err) => ({ error: String(err && err.message ? err.message : err) }));
}

/** Rewrites one declaration of recommend.ts in a variant bundle. `hits` says
 *  whether the declaration was found in the shape the rewrite expects. */
function rewriteRecommend(re, to) {
  const out = { hits: 0 };
  out.plugin = {
    name: "blind-v97-m2c-rewrite",
    setup(b) {
      b.onLoad({ filter: /src[\\/]core[\\/]recommend\.ts$/ }, (args) => {
        const src = fs.readFileSync(args.path, "utf8").replace(re, (...m) => {
          out.hits += 1;
          return to(...m);
        });
        return { contents: src, loader: "ts" };
      });
    },
  };
  return out;
}

const CORE = build(
  "core",
  `export * as machine from "../src/core/machine";
export * as recommend from "../src/core/recommend";
export * as catalogue from "../src/core/catalogue";
export * as setupGuide from "../src/core/setupGuide";
export * as store from "../src/core/store";
export * as sup from "../src/core/supervisor/supervisorClient";
`,
  { alias: {} },
);
const ROUTE = build("route", `export * as route from "../src/core/managedRoute";\n`, { alias: {} });
const SURFACE_SRC = `export * as setup from "../src/vscode/setupModels";\nexport { __state } from "vscode";\n`;
const SM = build("setup", SURFACE_SRC);
const BUILT_OFF = rewriteRecommend(/(export\s+const\s+MANAGED_INSTALLER_BUILT\b[^=]*=\s*)true\b/, (_m, head) => `${head}false`);
const SM_BUILT_OFF_P = buildAsync("setup-built-off", SURFACE_SRC, [BUILT_OFF.plugin]);
const AUTO_OFF = rewriteRecommend(/(export\s+const\s+MANAGED_AUTOMATION\b[^=]*=\s*)\{[^}]*\}/, (_m, head) => `${head}{}`);
const SM_AUTO_OFF_P = buildAsync("setup-auto-off", SURFACE_SRC, [AUTO_OFF.plugin]);
const FR = build("firstrun", `export * as firstRun from "../src/vscode/firstRun";\nexport { __state } from "vscode";\n`);
const UNINSTALL = build("uninstall", `export * as uninstall from "../src/core/uninstall";\n`, { alias: {} });

// Activation: the shared activation stub, extended to record status-bar items
// and configuration writes (the shared stub keeps neither).
const { ACTIVATION_STUB_SOURCE } = require("./.activation-stub.cjs");
const SB_ORIG = 'createStatusBarItem: () => ({ text: "", tooltip: "", command: undefined, backgroundColor: undefined, show() {}, hide() {}, dispose() {} }),';
const SB_REC =
  "createStatusBarItem: (...args) => { const it = { args, text: \"\", tooltip: \"\", command: undefined, backgroundColor: undefined, shown: false, disposed: false, show() { this.shown = true; }, hide() { this.shown = false; }, dispose() { this.disposed = true; this.shown = false; } }; state.statusItems.push(it); return it; },";
let ACT_STUB_SRC = ACTIVATION_STUB_SOURCE;
const actStubOk =
  ACT_STUB_SRC.includes(SB_ORIG) &&
  ACT_STUB_SRC.includes("const state = {") &&
  ACT_STUB_SRC.includes("update: async () => {},") &&
  ACT_STUB_SRC.includes("onDidChangeConfiguration: () => disposable(),") &&
  ACT_STUB_SRC.includes("onDidChangeActiveTextEditor: () => disposable(),");
ACT_STUB_SRC = ACT_STUB_SRC.replace(SB_ORIG, SB_REC)
  .replace("const state = {", "const state = {\n  statusItems: [], updates: [], configHandlers: [], windowStateHandlers: [],")
  .replace("onDidChangeConfiguration: () => disposable(),", "onDidChangeConfiguration: (f) => { state.configHandlers.push(f); return disposable(); },")
  .replace(
    "onDidChangeActiveTextEditor: () => disposable(),",
    "onDidChangeActiveTextEditor: () => disposable(),\n    onDidChangeWindowState: (f) => { state.windowStateHandlers.push(f); return disposable(); },",
  )
  .replace("update: async () => {},", "update: async (key, value, target) => { state.updates.push({ key, value, target }); },");
const ACT_STUB = path.join(__dirname, `.blind-v97-m2c-${RUN}-act-stub.cjs`);
fs.writeFileSync(ACT_STUB, ACT_STUB_SRC);
BUILT.push(ACT_STUB);
const ACT = build("activation", `export { activate } from "../src/vscode/extension";\nexport { __state } from "vscode";\n`, { alias: { vscode: ACT_STUB } });

test.after(() => {
  for (const f of BUILT) fs.rmSync(f, { force: true });
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

assert.ok(CORE.outfile, `RIG: the committed core must bundle: ${CORE.error}`);
const core = require(CORE.outfile);

// ---------------------------------------------------------------------------
// process recorders (after every build)
// ---------------------------------------------------------------------------

const spawnLog = [];
function fakeChild(cmd) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: () => true, end: () => {}, on: () => {} };
  child.pid = undefined;
  child.kill = () => true;
  child.unref = () => {};
  child.ref = () => {};
  setImmediate(() => {
    child.emit("error", Object.assign(new Error(`spawn ${cmd} ENOENT (blind-v97-m2c)`), { code: "ENOENT", errno: -2, syscall: `spawn ${cmd}` }));
    child.emit("close", -2, null);
  });
  return child;
}
for (const name of ["spawn", "execFile", "exec", "fork"]) {
  childProcess[name] = (cmd, ...rest) => {
    spawnLog.push({ via: name, cmd: String(cmd), args: Array.isArray(rest[0]) ? rest[0] : [] });
    const cb = rest.find((r) => typeof r === "function");
    if (cb) setImmediate(() => cb(Object.assign(new Error(`spawn ${cmd} ENOENT (blind-v97-m2c)`), { code: "ENOENT" }), "", ""));
    return fakeChild(cmd);
  };
}
for (const name of ["spawnSync", "execFileSync", "execSync"]) {
  childProcess[name] = (cmd, ...rest) => {
    spawnLog.push({ via: name, cmd: String(cmd), args: Array.isArray(rest[0]) ? rest[0] : [] });
    throw Object.assign(new Error(`spawn ${cmd} ENOENT (blind-v97-m2c)`), { code: "ENOENT" });
  };
}

// ---------------------------------------------------------------------------
// machines, expected values from the already-tested core
// ---------------------------------------------------------------------------

const GiB = 1024 ** 3;
function machine({ platform, arch, smi, ramGB, glibc }) {
  const calls = [];
  return {
    calls,
    opts: {
      platformInfo: () => ({ platform, arch }),
      runCommand: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === "nvidia-smi") {
          if (!smi) throw Object.assign(new Error("spawn nvidia-smi ENOENT"), { code: "ENOENT" });
          const full = args.join(" ").includes("compute_cap");
          return { stdout: (full ? smi : smi.split(", ")[3]) + "\n", exitCode: 0 };
        }
        return { stdout: "", exitCode: 1 };
      },
      totalMemBytes: () => ramGB * GiB,
      processReport: () => ({ header: glibc ? { glibcVersionRuntime: glibc } : {} }),
      freeDiskBytes: async () => 200 * GiB,
      storeDir: "/nonexistent/blind-v97-m2c/probe-store",
    },
  };
}
const MACHINES = {
  linux5080: () => machine({ platform: "linux", arch: "x64", smi: "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303", ramGB: 63, glibc: "2.39" }),
  win4080: () => machine({ platform: "win32", arch: "x64", smi: "NVIDIA GeForce RTX 4080, 8.9, 581.57, 16376", ramGB: 64 }),
};
async function expected(name) {
  const m = await core.machine.probeMachine(MACHINES[name]().opts);
  return { m, rec: core.recommend.recommend(m) };
}

const PK = "linux-x64";
const RUNTIME = core.catalogue.llamaRuntimeArtifacts(PK);
const RUNTIME_SHAS = new Set(RUNTIME.map((a) => a.sha256));
const FIM = core.catalogue.FIM_ROW.artifact;
const genArtifacts = (row) => core.catalogue.artifactsFor(row, PK).filter((a) => !RUNTIME_SHAS.has(a.sha256));
const totalBytes = (option) => core.catalogue.downloadBytesFor(option.row, PK) + (option.autocomplete ? FIM.sizeBytes : 0);
const hostOf = (u) => new URL(u).hostname;

/** The 5080's llama-server options, as recommend() orders them. */
async function llamaOptions() {
  const { m, rec } = await expected("linux5080");
  const opts = rec.options.filter((o) => o.row.runtime === "llama-server");
  assert.ok(opts.length >= 3, "RIG: the 5080 has at least three llama-server options (Gemma pair, Qwen3.8)");
  assert.equal(opts[0].autocomplete, false, "RIG: the leading llama-server option is the no-autocomplete one");
  assert.equal(opts[1].row.id, opts[0].row.id, "RIG: the second option is the same row with autocomplete (J2 pair)");
  assert.equal(opts[1].autocomplete, true, "RIG: ... with autocomplete");
  return { m, rec, opts };
}

// ---------------------------------------------------------------------------
// the world: one extension host per test
// ---------------------------------------------------------------------------

const SEP = -1;
const SET_IT_UP = "Set it up for me";
const SHOW_STEPS = "Show me the steps";
const CONNECT = "Connect to a server I started";
const USE_OLLAMA = "Use Ollama (the tier picker)";
const CONFIRM = "Download and set up";
const RECORD_KEY = "column80.managedSetup";
const J3 = { stop: "Stop the model server", start: "Start the model server", remove: "Remove downloaded models", redetect: "Re-detect hardware" };
const LOADING_TEXT = "$(sync~spin) Column 80: loading model";
const STOPPED_TEXT = "$(warning) Column 80: model server stopped";
const SETTING_KEYS = ["fnGenProvider", "fimMode", "localApiBase", "fnGenModel"];
const GEN = { port: 41001, pid: 4242 };
const FIMP = { port: 41002, pid: 4243 };
const EDITOR = "blindeditor00001";

function needSurface(bundle = SM) {
  assert.ok(bundle.outfile, `F3: src/vscode/setupModels.ts must bundle. Build error: ${bundle.error}`);
}
function newHost(bundle = SM) {
  needSurface(bundle);
  delete require.cache[require.resolve(bundle.outfile)];
  const world = require(bundle.outfile);
  world.events = world.__state.events;
  netLog.length = 0;
  spawnLog.length = 0;
  return world;
}
function runner(world) {
  const fn = world.setup && world.setup.runSetupModels;
  assert.equal(typeof fn, "function", "F3: setupModels.ts exports runSetupModels()");
  return fn;
}

let storeSeq = 0;
function freshStoreDir() {
  storeSeq += 1;
  const d = path.join(SCRATCH, `store-${storeSeq}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function storage(world, initial = {}, extensionPath = path.join(SCRATCH, "ext-default", "column80-ext")) {
  const blob = { ...initial };
  return {
    blob,
    context: () => ({
      subscriptions: [],
      globalState: {
        get: (k, f) => (k in blob ? blob[k] : f),
        update: async (k, v) => {
          world.events.push("gs:" + k);
          if (v === undefined) delete blob[k];
          else blob[k] = v;
        },
        keys: () => Object.keys(blob),
        setKeysForSync: () => {},
      },
      workspaceState: { get: (k, f) => f, update: async () => {}, keys: () => [] },
      extensionUri: { fsPath: extensionPath, toString: () => `file://${extensionPath}` },
      extensionPath,
      globalStorageUri: { fsPath: path.join(SCRATCH, "global-storage"), toString: () => `file://${SCRATCH}/global-storage` },
    }),
  };
}
/** F13: the record's truth, `<store>/records/<editorId>.json`, written as a peer window would. */
function seedRecord(storeDir, editorId, record) {
  const dir = path.join(storeDir, "records");
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${editorId}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, path.join(dir, `${editorId}.json`));
}
function recordFile(storeDir, editorId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(storeDir, "records", `${editorId}.json`), "utf8"));
  } catch (err) {
    if (err && err.code === "ENOENT") return undefined;
    throw err;
  }
}
const ACT_EDITOR = crypto.createHash("sha256").update(fs.realpathSync(path.dirname(ROOT))).digest("hex").slice(0, 16);

const channel = () => {
  const lines = [];
  return { lines, appendLine: (l) => lines.push(String(l)), append: (l) => lines.push(String(l)), show() {}, clear() {}, dispose() {} };
};

function abortError() {
  const e = new Error("download aborted");
  e.name = "AbortError";
  return e;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = () => sleep(120);
async function waitFor(pred, what, budgetMs = 3000) {
  for (let i = 0; i < budgetMs / 10; i++) {
    if (pred()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A SupervisorSession (supervisorClient.ts) that records and answers on command. */
function fakeSession(world, script, calls) {
  const handlers = new Map();
  const emit = (ev, msg) => {
    for (const f of handlers.get(ev) || []) f(msg);
  };
  const s = {
    proto: 1,
    version: "blind",
    lastProblem: script.state === "down" ? { ev: "down", reason: "stopped" } : undefined,
    async ensure(setup, mode) {
      calls.push({ name: "ensure", args: [setup, mode] });
      world.events.push(`ensure:${mode}`);
      const failure = typeof script.ensureFail === "function" ? script.ensureFail(setup, mode) : script.ensureError;
      if (failure) {
        s.lastProblem = { ev: "error", reason: failure };
        emit("error", { ev: "error", reason: failure });
        throw new core.sup.SupervisorRequestError(failure);
      }
      const ready = {
        ev: "ready",
        genPort: GEN.port,
        genPid: GEN.pid,
        ...(setup && setup.autocomplete ? { fimPort: FIMP.port, fimPid: FIMP.pid } : {}),
        setup: { ...setup },
        gen: 1,
      };
      script.state = "ready";
      script.setup = { ...setup };
      s.lastProblem = undefined;
      emit("starting", { ev: "starting", setup });
      emit("ready", ready);
      return ready;
    },
    async stop() {
      calls.push({ name: "stop", args: [] });
      world.events.push("stop");
      script.state = "down";
      const d = { ev: "down", reason: "stopped" };
      s.lastProblem = d;
      emit("down", d);
      return d;
    },
    async status() {
      calls.push({ name: "status", args: [] });
      return script.state === "ready" && script.setup
        ? { ev: "status", state: "ready", setup: script.setup, genPort: GEN.port, genPid: GEN.pid }
        : { ev: "status", state: script.state || "idle" };
    },
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(fn);
      return () => {
        const l = handlers.get(ev) || [];
        const i = l.indexOf(fn);
        if (i >= 0) l.splice(i, 1);
      };
    },
    close() {
      calls.push({ name: "close", args: [] });
    },
  };
  return s;
}

/** ManagedDeps (F3) as recording fakes. `script` steers failures. */
function managedFakes(world, script = {}) {
  const calls = [];
  const sc = {
    freeBytes: 200 * GiB,
    verify: { ok: true, stage: "speed", tokS: 301, belowMeasured: false },
    state: script.record ? "ready" : "idle",
    setup: script.record ? { rowId: script.record.rowId, autocomplete: script.record.autocomplete } : undefined,
    ...script,
  };
  const log = (name, args, ev = name) => {
    calls.push({ name, args });
    world.events.push(ev);
  };
  const progress = async (a, o) => {
    if (o && typeof o.onProgress === "function") {
      o.onProgress({ received: Math.floor(a.sizeBytes / 2), total: a.sizeBytes, bytesPerSec: 10_000_000, etaSec: Math.round(a.sizeBytes / 2 / 10_000_000) });
      o.onProgress({ received: a.sizeBytes, total: a.sizeBytes, bytesPerSec: 10_000_000, etaSec: 0 });
    }
  };
  const signals = [];
  const store = sc.storeDir || freshStoreDir();
  const deps = {
    platformKey: PK,
    storeDir: store,
    editorId: EDITOR,
    freeBytes: async (dir) => {
      calls.push({ name: "freeBytes", args: [dir] });
      return sc.freeBytes;
    },
    register: async (...a) => {
      log("register", a);
    },
    unregister: async (...a) => {
      log("unregister", a);
    },
    collectGarbage: async (...a) => {
      log("collectGarbage", a, "gc");
      return { removed: ["a".repeat(64)], freedBytes: 2_500_000_000 };
    },
    installRuntime: async (storeDir, platformKey, o) => {
      log("installRuntime", [storeDir, platformKey, o]);
      if (o && o.signal) signals.push(o.signal);
      if (sc.block) await sc.block;
      for (const a of RUNTIME) await progress(a, o);
      return { exe: path.join(storeDir, "runtimes", "blind", "llama-server"), libDirs: [path.join(storeDir, "runtimes", "blind")] };
    },
    downloadArtifact: async (storeDir, a, o) => {
      log("downloadArtifact", [storeDir, a, o], `download:${a.file}`);
      if (o && o.signal) signals.push(o.signal);
      if (sc.downloadError) throw new Error(sc.downloadError);
      if (sc.cancelOnDownload) {
        const p = world.__state.progress[world.__state.progress.length - 1];
        if (p) p.cancel();
        for (let i = 0; i < 50 && !(o && o.signal && o.signal.aborted); i++) await sleep(10);
        sc.signalAbortedOnCancel = Boolean(o && o.signal && o.signal.aborted);
        throw abortError();
      }
      await progress(a, o);
      return core.store.objectPath(storeDir, a.sha256);
    },
    installFim: async (storeDir, o) => {
      log("installFim", [storeDir, o]);
      if (o && o.signal) signals.push(o.signal);
      await progress(FIM, o);
      return core.store.objectPath(storeDir, FIM.sha256);
    },
    connectSupervisor: async (o) => {
      log("connectSupervisor", [o], "connect");
      return fakeSession(world, sc, calls);
    },
    readRegistrations: async (storeDir, editorId) => {
      calls.push({ name: "readRegistrations", args: [storeDir, editorId] });
      return JSON.parse(JSON.stringify(sc.registrations || {}));
    },
    verifySetup: async (input, d) => {
      log("verifySetup", [input, d], "verify");
      return typeof sc.verify === "function" ? sc.verify(input) : sc.verify;
    },
  };
  // F10: connectSupervisor = connectOrSpawn; offered under both names.
  deps.connectOrSpawn = deps.connectSupervisor;
  for (const k of sc.omit || []) delete deps[k];
  return { deps, calls, sc, signals, named: (n) => calls.filter((c) => c.name === n) };
}

function surfaceDeps(world, mc, managed, over = {}, { tierEscape = false } = {}) {
  const rec = { tierFlows: 0, changed: 0, lists: 0, tierEscape };
  return {
    rec,
    d: {
      probe: mc.opts,
      listModels: async () => {
        rec.lists += 1;
        return [];
      },
      pull: async () => {
        world.events.push("pull");
      },
      ollamaCheck: async () => ({ stdout: "ollama version is 0.40.24", exitCode: 0 }),
      fnGenModelChanged: () => {
        rec.changed += 1;
        world.events.push("fnGenModelChanged");
      },
      // F12: runTierFlow({ beforeTierWrites }); the hook runs once after a pick,
      // before the writes, never on dismissal (the real flow's half is pinned below).
      runTierFlow: async (opts) => {
        rec.tierFlows += 1;
        rec.tierOpts = opts;
        world.events.push("runTierFlow");
        if (rec.tierEscape) {
          world.events.push("tier:escape");
          return "dismissed";
        }
        world.events.push("tier:pick");
        if (opts && typeof opts.beforeTierWrites === "function") await opts.beforeTierWrites();
        world.events.push("tier:write");
        return undefined;
      },
      ...(managed ? { managed } : {}),
      ...over,
    },
  };
}

// ---- responders and readers

const pick = (world, label) => (items) => {
  const it = items.find((i) => i.label === label || i.label === `${label} (current)`);
  world.events.push(`pick:${label}`);
  assert.ok(it, `the QuickPick must offer "${label}"; it offered ${JSON.stringify(items.map((i) => i.label))}`);
  return it;
};
const pickWhere = (world, what, pred) => (items) => {
  const it = items.find(pred);
  world.events.push(`pick:${what}`);
  assert.ok(it, `the QuickPick must offer ${what}; it offered ${JSON.stringify(items.map((i) => i.label))}`);
  return it;
};
const confirmYes = (message, actions) => (actions.includes(CONFIRM) ? CONFIRM : undefined);
const selectable = (items) => items.filter((i) => i.kind !== SEP);
const isSurfacePick = (q) => q.items.some((i) => i.label === CONNECT);
const surfacePicks = (world) => world.__state.quickPicks.filter(isSurfacePick);
const managedLines = (out) => out.lines.filter((l) => l.startsWith("[setup] managed "));
const settingWrites = (st) => st.updates.filter((u) => SETTING_KEYS.includes(u.key));
const doneMessages = (st) => st.messages.filter((m) => / is ready: /.test(m.message));
const idx = (world, e) => world.events.indexOf(e);
const firstIdx = (world, pred) => world.events.findIndex(pred);
const isDownloadEv = (e) => e === "installRuntime" || e === "installFim" || e.startsWith("download:");
const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const names = (option) => [option.row.name]; // F10: <name> is the row's name

/** Opens Set Up Models on the 5080 and picks `option`, then "Set it up for me". */
async function runManaged(world, option, { script = {}, msg = confirmYes, record, extraPicks = [], extensionPath, depsOver = {}, omit } = {}) {
  const mc = MACHINES.linux5080();
  const mw = managedFakes(world, { ...script, record, omit });
  if (record) seedRecord(mw.deps.storeDir, mw.deps.editorId, record);
  const store = storage(world, record ? { [RECORD_KEY]: record } : {}, extensionPath);
  const out = channel();
  world.__state.qpQueue = [pick(world, option.label), pick(world, SET_IT_UP), ...extraPicks];
  world.__state.msgResponder = msg;
  const { d, rec } = surfaceDeps(world, mc, mw.deps, depsOver);
  await runner(world)(store.context(), out, d);
  await settle();
  return { mc, mw, store, out, rec, st: world.__state };
}
async function untilDone(world, what = "the done message") {
  await waitFor(() => doneMessages(world.__state).length > 0, what, 4000);
  await settle();
}
async function untilFailed(world, mw) {
  await waitFor(() => mw.named("collectGarbage").length > 0 && world.__state.docs.length > 0, "unregister + collectGarbage + the guide", 4000);
  await settle();
}

// ===========================================================================
// F1 — managedRoute
// ===========================================================================

function route() {
  assert.ok(ROUTE.outfile, `F1: src/core/managedRoute.ts must exist and bundle without vscode. Build error: ${ROUTE.error}`);
  const r = require(ROUTE.outfile).route;
  assert.equal(typeof r.managedRoute, "function", "F1: managedRoute.ts exports managedRoute()");
  return r;
}

test("F1: constants MANAGED_RECORD_KEY and LOADING_WAIT_MS", () => {
  const r = route();
  assert.equal(r.MANAGED_RECORD_KEY, "column80.managedSetup", "F1/M2c: the record lives at globalState column80.managedSetup");
  assert.equal(r.LOADING_WAIT_MS, 20_000, "F1/F6: a request while loading waits up to 20 s");
});

test("F1 truth table: none / loading / ready, fimApiBase only with autocomplete AND a fimPort", () => {
  const { managedRoute } = route();
  const recOff = { rowId: "gemma4-26b-mtp-16gb", autocomplete: false, at: "2026-12-19T00:00:00.000Z" };
  const recOn = { ...recOff, autocomplete: true };
  assert.deepEqual(managedRoute(undefined, undefined), { state: "none" }, "F1: no record, no ready -> none");
  assert.deepEqual(managedRoute(undefined, { genPort: 41001, fimPort: 41002 }), { state: "none" }, "F1: no record -> none even when a ready exists");
  assert.deepEqual(managedRoute(recOff, undefined), { state: "loading" }, "F1: a record and no ready -> loading");
  assert.deepEqual(managedRoute(recOn, undefined), { state: "loading" }, "F1: a record (autocomplete) and no ready -> loading");

  const a = managedRoute(recOff, { genPort: 41001, fimPort: 41002 });
  assert.equal(a.state, "ready", "F1: record + ready -> ready");
  assert.equal(a.fnGenApiBase, "http://127.0.0.1:41001/v1", "F1: fnGenApiBase = http://127.0.0.1:<genPort>/v1");
  assert.equal(a.fimApiBase, undefined, "F1: no fimApiBase when the record's autocomplete is off, even with a fimPort");

  const b = managedRoute(recOn, { genPort: 41001, fimPort: 41002 });
  assert.equal(b.state, "ready", "F1: ready");
  assert.equal(b.fnGenApiBase, "http://127.0.0.1:41001/v1", "F1: fnGenApiBase from genPort");
  assert.equal(b.fimApiBase, "http://127.0.0.1:41002", "F1: fimApiBase = http://127.0.0.1:<fimPort> (no /v1) with autocomplete");

  const c = managedRoute(recOn, { genPort: 41003 });
  assert.equal(c.state, "ready", "F1: ready without a fimPort");
  assert.equal(c.fnGenApiBase, "http://127.0.0.1:41003/v1", "F1: the port comes from the ready, not a constant");
  assert.equal(c.fimApiBase, undefined, "F1: autocomplete without a fimPort -> no fimApiBase");
});

test("F1: managedRoute is pure (same input, same output; the inputs are not mutated)", () => {
  const { managedRoute } = route();
  const rec = Object.freeze({ rowId: "x", autocomplete: true, at: "2026-12-19T00:00:00.000Z" });
  const ready = Object.freeze({ genPort: 5, fimPort: 6 });
  const one = managedRoute(rec, ready);
  const two = managedRoute(rec, ready);
  assert.deepEqual(one, two, "F1: pure (frozen inputs, equal outputs)");
  assert.deepEqual(ready, { genPort: 5, fimPort: 6 }, "F1: the ready is not mutated");
});

// ===========================================================================
// F2 — editorIdFor
// ===========================================================================

test("F2: editorIdFor = first 16 hex of sha256(realpath(dirname(extensionPath))), symlinks resolved, deterministic", () => {
  assert.equal(typeof core.store.editorIdFor, "function", "F2: store.ts exports editorIdFor()");
  const real = path.join(SCRATCH, "f2-exts-real");
  const other = path.join(SCRATCH, "f2-exts-other");
  fs.mkdirSync(path.join(real, "column80-1.0.0"), { recursive: true });
  fs.mkdirSync(path.join(other, "column80-1.0.0"), { recursive: true });
  const link = path.join(SCRATCH, "f2-exts-link");
  fs.symlinkSync(real, link);
  const want = crypto.createHash("sha256").update(fs.realpathSync(real)).digest("hex").slice(0, 16);

  const viaReal = core.store.editorIdFor(path.join(real, "column80-1.0.0"));
  assert.equal(viaReal, want, "F2: sha256 hex, first 16, of the realpath of the extensions dir");
  assert.match(viaReal, /^[0-9a-f]{16}$/, "F2: 16 lowercase hex chars");
  assert.equal(core.store.editorIdFor(path.join(real, "column80-1.0.0")), viaReal, "F2: deterministic");
  assert.equal(core.store.editorIdFor(path.join(link, "column80-1.0.0")), viaReal, "F2: realpath: a symlinked extensions dir is the same editor");
  assert.equal(core.store.editorIdFor(path.join(real, "column80-2.0.0")), viaReal, "F2: the editor is its extensions dir, so an upgraded extension keeps the id");
  assert.notEqual(core.store.editorIdFor(path.join(other, "column80-1.0.0")), viaReal, "F2: another editor's extensions dir is another id");
});

test("F10: store.ts exports readRegistrations(storeDir, editorId) -> { rowId: sha256[] } for that editor only", async () => {
  assert.equal(typeof core.store.readRegistrations, "function", "F10: store.ts exports readRegistrations()");
  const dir = freshStoreDir();
  await core.store.register(dir, EDITOR, "row-a", ["a".repeat(64)]);
  await core.store.register(dir, EDITOR, "row-b", ["b".repeat(64), "c".repeat(64)]);
  await core.store.register(dir, "othereditor00001", "row-z", ["d".repeat(64)]);
  assert.deepEqual(await core.store.readRegistrations(dir, EDITOR), { "row-a": ["a".repeat(64)], "row-b": ["b".repeat(64), "c".repeat(64)] }, "F10: this editor's rows and objects");
  assert.deepEqual(await core.store.readRegistrations(dir, "nobody0000000000"), {}, "F10: an editor with no registration has no rows");
});

// ===========================================================================
// MANAGED_INSTALLER_BUILT x MANAGED_AUTOMATION: managed flow vs guide
// ===========================================================================

// REVISED 2026-12-20 under S44 (docs/supersessions.md, ratified by the human):
// Windows is automated; the spill gate it waited on shipped in 7f55a9a.
test("M2c: MANAGED_INSTALLER_BUILT ships true; MANAGED_AUTOMATION has linux-x64 and win32-x64 (S44)", () => {
  assert.equal(core.recommend.MANAGED_INSTALLER_BUILT, true, "M2c: MANAGED_INSTALLER_BUILT = true");
  assert.equal(core.recommend.MANAGED_AUTOMATION["linux-x64"], true, "Invariant 6: linux-x64 automated");
  assert.equal(core.recommend.MANAGED_AUTOMATION["win32-x64"], true, "Invariant 6 as superseded by S44: Windows automated");
});

test("F3 built x linux-x64: a managed option asks \"Set it up for me\" / \"Show me the steps\"; nothing downloads while it asks", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const mw = managedFakes(world);
  const mc = MACHINES.linux5080();
  let seen;
  world.__state.qpQueue = [
    pick(world, opts[0].label),
    (items) => {
      seen = items;
      return undefined;
    },
  ];
  await runner(world)(storage(world).context(), channel(), surfaceDeps(world, mc, mw.deps).d);
  await settle();
  assert.ok(seen, "F3/M2c: a managed option on linux-x64 is followed by the set-up choice");
  assert.deepEqual(
    selectable(seen).map((i) => i.label).sort(),
    [SET_IT_UP, SHOW_STEPS].sort(),
    "F3/M2c: \"Set it up for me\" and \"Show me the steps\"",
  );
  assert.deepEqual(mw.calls.filter((c) => c.name !== "freeBytes" && c.name !== "connectSupervisor"), [], "Invariant 3: nothing registered or downloaded before the click");
});

test("F3/J1: \"Show me the steps\" on a managed option opens renderGuide and touches no managed dep", async () => {
  const { m, opts } = await llamaOptions();
  const world = newHost();
  const mw = managedFakes(world);
  const mc = MACHINES.linux5080();
  world.__state.qpQueue = [pick(world, opts[0].label), pick(world, SHOW_STEPS)];
  await runner(world)(storage(world).context(), channel(), surfaceDeps(world, mc, mw.deps).d);
  await settle();
  const st = world.__state;
  assert.ok(world.events.includes(`pick:${SHOW_STEPS}`), "F3/J1: with the installer built, the managed option offers \"Show me the steps\" beside \"Set it up for me\"");
  assert.equal(st.docs.length, 1, "J1: one guide tab");
  const storeDir = core.machine.defaultStoreDir(m.platform, process.env, os.homedir());
  assert.equal(st.docs[0].content, core.setupGuide.renderGuide({ option: opts[0], machine: m, storeDir, port: 8080 }), "M1 behaviour: the guide is renderGuide");
  assert.deepEqual(mw.named("register").concat(mw.named("installRuntime"), mw.named("downloadArtifact")), [], "Invariant 3: the guide downloads nothing");
});

test("F3 MANAGED_INSTALLER_BUILT=false (variant bundle): the managed option goes straight to its guide; no managed dep runs", async (t) => {
  const SM_BUILT_OFF = await SM_BUILT_OFF_P;
  needSurface(SM_BUILT_OFF);
  if (BUILT_OFF.hits === 0) {
    t.skip("MANAGED_INSTALLER_BUILT is not declared as `export const MANAGED_INSTALLER_BUILT = true` in recommend.ts; cannot vary it (the shipped-value row covers it)");
    return;
  }
  const { opts } = await llamaOptions();
  const world = newHost(SM_BUILT_OFF);
  const mw = managedFakes(world);
  const mc = MACHINES.linux5080();
  world.__state.qpQueue = [pick(world, opts[0].label), pick(world, SET_IT_UP)];
  await runner(world)(storage(world).context(), channel(), surfaceDeps(world, mc, mw.deps).d);
  await settle();
  assert.ok(!world.__state.quickPicks.some((q) => q.items.some((i) => i.label === SET_IT_UP)), "F3: not built -> no \"Set it up for me\" for a managed row");
  assert.equal(world.__state.docs.length, 1, "F3: M1 behaviour: the guide opens");
  assert.equal(mw.calls.filter((c) => c.name !== "freeBytes").length, 0, "F3: no managed dep is called when the installer is not built");
});

test("F3 MANAGED_AUTOMATION without linux-x64 (variant bundle): the guide, no managed dep", async (t) => {
  const SM_AUTO_OFF = await SM_AUTO_OFF_P;
  needSurface(SM_AUTO_OFF);
  if (AUTO_OFF.hits === 0) {
    t.skip("MANAGED_AUTOMATION is not declared as an object literal in recommend.ts; cannot vary it (the Windows row covers the off cell)");
    return;
  }
  assert.equal(core.recommend.MANAGED_INSTALLER_BUILT, true, "RIG: this row is the BUILT=true x AUTOMATION-off cell; MANAGED_INSTALLER_BUILT must ship true (M2c)");
  const { opts } = await llamaOptions();
  const world = newHost(SM_AUTO_OFF);
  const mw = managedFakes(world);
  const mc = MACHINES.linux5080();
  world.__state.qpQueue = [pick(world, opts[0].label), pick(world, SET_IT_UP)];
  await runner(world)(storage(world).context(), channel(), surfaceDeps(world, mc, mw.deps).d);
  await settle();
  assert.ok(!world.__state.quickPicks.some((q) => q.items.some((i) => i.label === SET_IT_UP)), "F3/Invariant 6: no automation for the platform -> no \"Set it up for me\"");
  assert.equal(world.__state.docs.length, 1, "F3: the guide opens");
  assert.equal(mw.calls.filter((c) => c.name !== "freeBytes").length, 0, "F3: no managed dep runs");
});

// REVISED 2026-12-20 under S44: the BUILT=true x win32-x64 cell now behaves as
// the linux-x64 one above. The second pick is dismissed, so nothing may run.
test("F3/Invariant 6 Windows RTX 4080 (built, S44): a managed option asks \"Set it up for me\" / \"Show me the steps\"; nothing downloads while it asks", async () => {
  const { rec } = await expected("win4080");
  const option = rec.options.find((o) => o.row.runtime === "llama-server");
  assert.ok(option, "RIG: the 4080 has a llama-server option");
  assert.equal(core.recommend.MANAGED_INSTALLER_BUILT, true, "RIG: this row is the BUILT=true x win32-x64 cell; MANAGED_INSTALLER_BUILT must ship true (M2c)");
  const world = newHost();
  const mw = managedFakes(world, {});
  mw.deps.platformKey = "win32-x64";
  const mc = MACHINES.win4080();
  let seen;
  world.__state.qpQueue = [
    pick(world, option.label),
    (items) => {
      seen = items;
      return undefined;
    },
  ];
  await runner(world)(storage(world).context(), channel(), surfaceDeps(world, mc, mw.deps).d);
  await settle();
  assert.ok(seen, "S44: a managed option on win32-x64 is followed by the set-up choice");
  assert.deepEqual(selectable(seen).map((i) => i.label).sort(), [SET_IT_UP, SHOW_STEPS].sort(), "S44: \"Set it up for me\" and \"Show me the steps\"");
  assert.deepEqual(mw.calls.filter((c) => c.name !== "freeBytes" && c.name !== "connectSupervisor"), [], "Invariant 3: nothing registered or downloaded before the click");
});

// ===========================================================================
// F4 — the confirm sheet and the disk refusal
// ===========================================================================

function parseConfirm(message, option) {
  const nameAlt = names(option).map(re).join("|");
  const m = new RegExp(`^Set up (${nameAlt})\\? Downloads (\\d+\\.\\d) GB from (.+)\\. Free disk: (\\d+(?:\\.\\d+)?) GB\\. About (\\d+) min at 10 MB/s\\.$`).exec(message);
  return m && { name: m[1], gb: Number(m[2]), hosts: m[3].split(", "), free: Number(m[4]), min: Number(m[5]) };
}
const near = (x, cands, tol) => cands.some((c) => Math.abs(x - c) <= tol);

for (const which of [0, 1]) {
  test(`F4 (1) confirm sheet, option ${which === 0 ? "without" : "with"} autocomplete: modal, exact sentence, sizes/hosts/minutes from the catalogue, button "${CONFIRM}"`, async () => {
    const { opts } = await llamaOptions();
    const option = opts[which];
    const world = newHost();
    let confirm;
    const { st, mw, out } = await runManaged(world, option, {
      msg: (message, actions, entry) => {
        if (actions.includes(CONFIRM)) confirm = entry;
        return undefined; // Cancel = dismiss
      },
    });
    assert.ok(confirm, `F4 (1): a confirm with the button "${CONFIRM}" is shown; messages: ${JSON.stringify(st.messages.map((m) => m.message))}`);
    assert.equal(confirm.options && confirm.options.modal, true, "F4 (1): the confirm is modal");
    const p = parseConfirm(confirm.message, option);
    assert.ok(p, `F4 (1): "Set up <name>? Downloads <X.X> GB from <hosts>. Free disk: <Y> GB. About <N> min at 10 MB/s." Got: ${confirm.message}`);
    const total = totalBytes(option);
    const totals = [total, total - (option.autocomplete ? FIM.sizeBytes : 0)];
    // F10: GB = 10^9 bytes, one decimal; only objects not yet in the (empty) store count. A reused
    // local Ollama FIM blob counts 0, so with autocomplete either total is right on this box.
    assert.ok(near(p.gb, totals.map((b) => Math.round(b / 1e8) / 10), 0.001), `F4 (1)/F10: <X.X> GB = bytes / 10^9 (${totals.join(" or ")} bytes); got ${p.gb}`);
    assert.ok(near(p.free, [200 * GiB / 1e9], 1), `F4 (1)/F10: Free disk is the injected freeBytes (200 GiB = 214.7 GB); got ${p.free}`);
    const mins = totals.map((b) => b / 10e6 / 60);
    assert.ok(near(p.min, mins, 1), `F4 (1): minutes at 10 MB/s (~${mins.map((x) => x.toFixed(1)).join("/")}); got ${p.min}`);
    const needHosts = new Set([...core.catalogue.artifactsFor(option.row, PK).map((a) => hostOf(a.url)), ...(option.autocomplete ? [hostOf(FIM.url)] : [])]);
    for (const h of needHosts) assert.ok(p.hosts.includes(h), `F4 (1): the hosts contacted name ${h}; got ${p.hosts.join(", ")}`);
    for (const h of p.hosts) assert.ok(option.row.hosts.includes(h) || needHosts.has(h), `F4 (1): every host named is one the row contacts; ${h} is not`);
    assert.equal(mw.named("register").length, 0, "F4: a dismissed confirm registers nothing");
    assert.equal(mw.named("installRuntime").length + mw.named("downloadArtifact").length + mw.named("installFim").length, 0, "Invariant 3: a dismissed confirm downloads nothing");
    assert.deepEqual(settingWrites(st), [], "F4: a dismissed confirm writes no setting");
    assert.equal(st.docs.length, 0, "F10: a dismissed confirm is a cancel: no guide");
    assert.ok(out.lines.some((l) => l.startsWith("[setup] managed cancelled at confirm")), `F10: "[setup] managed cancelled at confirm"; got ${JSON.stringify(managedLines(out))}`);
  });
}

test("F4 (1) disk refusal: free < need + 1 GiB -> the DiskSpaceError text, no confirm, nothing registered or downloaded", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const free = 3 * GiB;
  const { st, mw, store } = await runManaged(world, opts[0], { script: { freeBytes: free } });
  assert.ok(mw.named("freeBytes").length >= 1, "F3/F4: the free disk comes from the injected freeBytes");
  assert.ok(!st.messages.some((m) => m.actions.includes(CONFIRM)), "F4 (1): refuse with no confirm");
  const refusal = st.messages.find((m) => /not enough free disk/.test(m.message));
  assert.ok(refusal, `F4 (1): the refusal carries the DiskSpaceError text; messages: ${JSON.stringify(st.messages.map((m) => m.message))}`);
  assert.ok(refusal.message.includes(String(free)), "F4 (1)/store: the DiskSpaceError text names the free bytes");
  assert.equal(mw.named("register").length, 0, "F4: nothing registered");
  assert.equal(mw.named("installRuntime").length + mw.named("downloadArtifact").length, 0, "F4: nothing downloaded");
  assert.equal(store.blob[RECORD_KEY], undefined, "F4: no record");
  assert.deepEqual(settingWrites(st), [], "F4: no setting");
});

// ===========================================================================
// F4 — the flow, success
// ===========================================================================

for (const which of [0, 1]) {
  test(`F4 success, option ${which === 0 ? "without" : "with"} autocomplete: register FIRST with the row's objects, runtime -> artifacts -> FIM -> ensure(switch) -> verify -> record -> fnGenProvider LAST`, async () => {
    const { opts } = await llamaOptions();
    const option = opts[which];
    const world = newHost();
    const { st, mw, store, out } = await runManaged(world, option);
    await untilDone(world);
    const ev = world.events;

    // (2) register first (D2), with this editor, the row, and its objects (C7)
    const reg = mw.named("register");
    assert.equal(reg.length, 1, "F4 (2): register once");
    const [regStore, regEditor, regRow, regObjects] = reg[0].args;
    assert.equal(regStore, mw.deps.storeDir, "F3: register uses the injected storeDir");
    assert.equal(regEditor, EDITOR, "F2/F3: register uses the injected editorId");
    assert.equal(regRow, option.row.id, "F4 (2): register names the row");
    const want = new Set([...core.catalogue.artifactsFor(option.row, PK).map((a) => a.sha256), ...(option.autocomplete ? [FIM.sha256] : [])]);
    for (const sha of want) assert.ok((regObjects || []).includes(sha), `C7: register lists ${sha.slice(0, 12)}… (artifacts, runtime archive + cudart, FIM with autocomplete)`);
    if (!option.autocomplete) assert.ok(!(regObjects || []).includes(FIM.sha256), "C7: the FIM blob is listed only when installed with autocomplete");
    const regAt = idx(world, "register");
    assert.ok(regAt > idx(world, `msg:${CONFIRM}`), "Invariant 3: register follows the confirm click");
    assert.ok(regAt < firstIdx(world, isDownloadEv), `F4 (2)/D2: register BEFORE any download; timeline ${JSON.stringify(ev)}`);

    // (3) runtime -> each artifact -> FIM (autocomplete only)
    const rtAt = idx(world, "installRuntime");
    assert.ok(rtAt > regAt, "F4 (3): installRuntime runs");
    assert.equal(mw.named("installRuntime")[0].args[1], PK, "F4 (3): installRuntime for linux-x64");
    const genAts = genArtifacts(option.row).map((a) => {
      const at = idx(world, `download:${a.file}`);
      assert.ok(at >= 0, `F4 (3): downloadArtifact for ${a.file}`);
      return at;
    });
    assert.ok(genAts.every((at) => at > rtAt), "F4 (3): the runtime first, then the artifacts");
    for (const c of mw.named("downloadArtifact")) {
      assert.ok(c.args[2] && typeof c.args[2].signal === "object" && "aborted" in c.args[2].signal, "store: each download gets an AbortSignal");
    }
    const fimCalls = mw.named("installFim");
    if (option.autocomplete) {
      assert.equal(fimCalls.length, 1, "F4 (3): installFim once with autocomplete");
      assert.ok(idx(world, "installFim") > Math.max(...genAts), "F4 (3): FIM after the artifacts");
    } else {
      assert.equal(fimCalls.length, 0, "F4 (3): no FIM without autocomplete");
    }
    const lastDl = Math.max(rtAt, ...genAts, option.autocomplete ? idx(world, "installFim") : -1);

    // (4) ensure switch
    const ens = mw.named("ensure");
    assert.ok(ens.length >= 1, "F4 (4): ensure");
    assert.deepEqual(ens[0].args[0], { rowId: option.row.id, autocomplete: option.autocomplete }, "F4 (4): ensure({rowId, autocomplete})");
    assert.equal(ens[0].args[1], "switch", "F4 (4): the setup flow ensures with mode switch");
    assert.ok(idx(world, "ensure:switch") > lastDl, "F4 (4): ensure after the downloads");

    // (5) verify with the ready's pid/ports
    const ver = mw.named("verifySetup");
    assert.equal(ver.length, 1, "F4 (5): verifySetup once");
    const vin = ver[0].args[0];
    assert.ok(idx(world, "verify") > idx(world, "ensure:switch"), "F4 (5): verify after ensure");
    assert.equal(vin.platformKey, PK, "C5: verify platformKey");
    assert.equal(vin.genPid, GEN.pid, "D1: verify uses the ready's genPid");
    assert.match(String(vin.genBase), new RegExp(`^http://127\\.0\\.0\\.1:${GEN.port}(/v1)?/?$`), "F4 (5): genBase at the ready's genPort");
    if (option.autocomplete) assert.match(String(vin.fimBase), new RegExp(`^http://127\\.0\\.0\\.1:${FIMP.port}/?$`), "C5: fimBase at the ready's fimPort with autocomplete");
    assert.equal(vin.row && vin.row.id, option.row.id, "C5: verify gets the row");
    assert.equal(vin.autocomplete, option.autocomplete, "C5: verify gets autocomplete");
    assert.equal(vin.exe, path.join(mw.deps.storeDir, "runtimes", "blind", "llama-server"), "C5: verify's exe is the installed runtime's");

    // (6) the record and the settings
    const recd = store.blob[RECORD_KEY];
    assert.ok(recd, "F4 (6): the managed record is written");
    assert.equal(recd.rowId, option.row.id, "F1: record.rowId");
    assert.equal(recd.autocomplete, option.autocomplete, "F1: record.autocomplete");
    assert.ok(typeof recd.at === "string" && !Number.isNaN(Date.parse(recd.at)), "F1: record.at is a date string");
    assert.deepEqual(recordFile(mw.deps.storeDir, EDITOR), recd, "F13: the record's truth is <store>/records/<editorId>.json, equal to the globalState copy");
    assert.ok(!fs.existsSync(path.join(mw.deps.storeDir, "setup-journal.json")), "F14: the journal is deleted at the end");
    assert.ok(!fs.existsSync(path.join(mw.deps.storeDir, "locks", "setup.lock")), "F14: the setup lock is released");
    const sw = settingWrites(st);
    assert.equal(sw[sw.length - 1].key, "fnGenProvider", `F4 (6): fnGenProvider is written LAST; writes ${JSON.stringify(sw.map((u) => u.key))}`);
    assert.equal(sw[sw.length - 1].value, "local-openai", "F4 (6)/M2c: fnGenProvider = local-openai");
    assert.equal(sw[sw.length - 1].target, 1, "M2c: written at Global scope");
    const fim = sw.filter((u) => u.key === "fimMode");
    assert.equal(fim.length >= 1 ? fim[fim.length - 1].value : st.config.fimMode, option.autocomplete ? "on" : "off", "F4 (6): fimMode per autocomplete");
    const provAt = idx(world, "config:fnGenProvider");
    assert.ok(provAt > idx(world, "verify"), "F4 (6): settings only after verify succeeds");
    assert.ok(idx(world, `gs:${RECORD_KEY}`) < firstIdx(world, (e) => SETTING_KEYS.some((k) => e === `config:${k}`)), "F10: the record is written before the settings");
    assert.equal(mw.named("unregister").length, 0, "F4: success unregisters nothing");
    assert.equal(st.docs.length, 0, "F4: success opens no guide");

    // hermetic
    assert.deepEqual(netLog, [], "hermetic: no network");
    assert.deepEqual(spawnLog, [], "hermetic: no process");

    // F9 for this run
    const lines = managedLines(out);
    for (const stage of ["confirm", "register", "download", "install", "ensure", "verify", "done"]) {
      assert.ok(lines.some((l) => l.startsWith(`[setup] managed ${stage}`)), `F9: a "[setup] managed ${stage}" line; got ${JSON.stringify(lines)}`);
    }
  });
}

test("F4 (3) progress: Notification, cancellable, title \"Column 80: setting up <name>\", reports \"<MB> / <MB> MB\" and an ETA", async () => {
  const { opts } = await llamaOptions();
  const option = opts[0];
  const world = newHost();
  const { st } = await runManaged(world, option);
  await untilDone(world);
  assert.equal(st.progress.length, 1, "F4 (3): one withProgress");
  const p = st.progress[0];
  assert.equal(p.opts.location, 15, "F4 (3): ProgressLocation.Notification");
  assert.equal(p.opts.cancellable, true, "F4 (3): cancellable");
  assert.ok(names(option).some((n) => p.opts.title === `Column 80: setting up ${n}`), `F4 (3): title "Column 80: setting up <name>"; got ${p.opts.title}`);
  const texts = p.reports.map((r) => String(r && r.message));
  assert.ok(texts.some((t) => /\d[\d,]*(\.\d+)? \/ \d[\d,]*(\.\d+)? MB/.test(t)), `F4 (3): a report "<received MB> / <total MB> MB"; got ${JSON.stringify(texts)}`);
  assert.ok(texts.some((t) => /\b(ETA|left|remaining)\b|\d+ ?(s|sec|min|m)\b/i.test(t) && /\d+ ?(s|sec|min|m)\b/.test(t)), `F4 (3): a report carries an ETA; got ${JSON.stringify(texts)}`);
});

test("F3 defaults: no storeDir/editorId injected -> defaultStoreDir (COLUMN80_STORE_DIR) and editorIdFor(context.extensionPath)", async () => {
  const { opts } = await llamaOptions();
  const real = path.join(SCRATCH, "f3-exts-real");
  fs.mkdirSync(path.join(real, "column80-ext"), { recursive: true });
  const link = path.join(SCRATCH, "f3-exts-link");
  fs.symlinkSync(real, link);
  process.env.COLUMN80_STORE_DIR = freshStoreDir();
  const world = newHost();
  const { mw } = await runManaged(world, opts[0], { extensionPath: path.join(link, "column80-ext"), omit: ["storeDir", "editorId"] });
  await untilDone(world);
  const reg = mw.named("register");
  assert.equal(reg.length, 1, "F4 (2): register once");
  assert.equal(reg[0].args[0], process.env.COLUMN80_STORE_DIR, "F3/D3: the default store is defaultStoreDir (COLUMN80_STORE_DIR wins)");
  const want = crypto.createHash("sha256").update(fs.realpathSync(real)).digest("hex").slice(0, 16);
  assert.equal(reg[0].args[1], want, "F2/F3: the default editorId is editorIdFor(context.extensionPath)");
});

// ===========================================================================
// F4 — failure at each stage
// ===========================================================================

function assertFailedCleanly(world, mw, store, out, option, reason, { supervisorStarted, what }) {
  const st = world.__state;
  const un = mw.named("unregister");
  assert.ok(un.length >= 1, `F4/D2 ${what}: unregister the row`);
  assert.equal(un[0].args[2], option.row.id, `F4/D2 ${what}: unregister names the row (not the whole editor)`);
  assert.equal(un[0].args[1], EDITOR, `F4 ${what}: this editor's registration`);
  assert.ok(idx(world, "gc") > idx(world, "unregister"), `F4/D2 ${what}: collectGarbage after unregister`);
  assert.equal(store.blob[RECORD_KEY], undefined, `F4 ${what}: no record`);
  assert.equal(recordFile(mw.deps.storeDir, EDITOR), undefined, `F13 ${what}: no record file`);
  assert.ok(!fs.existsSync(path.join(mw.deps.storeDir, "setup-journal.json")), `F14 ${what}: the journal is gone after rollback`);
  assert.deepEqual(settingWrites(st), [], `F4 ${what}: no settings written`);
  assert.equal(doneMessages(st).length, 0, `F4 ${what}: no done message`);
  assert.ok(st.docs.length >= 1, `F4 ${what}: the guide opens`);
  const doc = st.docs[st.docs.length - 1];
  assert.equal(doc.language, "markdown", `F4 ${what}: the guide is markdown`);
  const top = doc.content.split("\n").slice(0, 12).join("\n");
  assert.ok(top.includes(reason), `F4 ${what}: the guide carries the reason "${reason}" at the top; top: ${JSON.stringify(top)}`);
  const stops = mw.named("stop");
  if (supervisorStarted) {
    assert.ok(stops.length >= 1, `F4 ${what}: the supervisor started for this flow is sent stop`);
    assert.ok(idx(world, "stop") > idx(world, "ensure:switch"), `F4 ${what}: stop after the ensure`);
  } else {
    assert.equal(mw.named("ensure").length, 0, `F4 ${what}: no ensure after a failed download`);
  }
  const failed = managedLines(out).filter((l) => l.startsWith("[setup] managed failed"));
  assert.ok(failed.length >= 1, `F9 ${what}: a "[setup] managed failed" line; got ${JSON.stringify(managedLines(out))}`);
}

test("F4 failure: a download throws -> unregister + GC, no record/settings, guide with the error text, no ensure", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const reason = "HTTP 503 from huggingface.co (blind-v97-m2c)";
  const { mw, store, out } = await runManaged(world, opts[0], { script: { downloadError: reason } });
  await untilFailed(world, mw);
  assertFailedCleanly(world, mw, store, out, opts[0], reason, { supervisorStarted: false, what: "(download)" });
  assert.ok(managedLines(out).some((l) => l.startsWith("[setup] managed failed") && /download/.test(l)), "F4/F9: the failed line names the download stage");
});

test("F10 cancel during a download: the signal aborts; rolled back like a failure (unregister + GC) but NO guide; \"[setup] managed cancelled at download\"", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const { mw, store, out } = await runManaged(world, opts[0], { script: { cancelOnDownload: true } });
  await waitFor(() => mw.named("collectGarbage").length > 0, "unregister + GC after cancel", 4000);
  await settle();
  const st = world.__state;
  assert.equal(mw.sc.signalAbortedOnCancel, true, "F4 (3): cancelling the progress aborts the in-flight download's signal");
  const un = mw.named("unregister");
  assert.equal(un[0].args[2], opts[0].row.id, "F10/D2: cancel unregisters the row");
  assert.equal(un[0].args[1], EDITOR, "F10: this editor");
  assert.ok(idx(world, "gc") > idx(world, "unregister"), "F10: collectGarbage after unregister");
  assert.equal(st.docs.length, 0, "F10: cancel is not a failure: NO guide");
  assert.equal(store.blob[RECORD_KEY], undefined, "F10: no record");
  assert.deepEqual(settingWrites(st), [], "F10: no settings");
  assert.equal(mw.named("ensure").length, 0, "F10: nothing ensured after a cancelled download");
  assert.equal(mw.named("stop").length, 0, "F10: no stop when no ensure was sent");
  assert.equal(doneMessages(st).length, 0, "F10: no done message");
  const lines = managedLines(out);
  assert.ok(lines.some((l) => l.startsWith("[setup] managed cancelled at download")), `F10: "[setup] managed cancelled at download"; got ${JSON.stringify(lines)}`);
  assert.ok(!lines.some((l) => l.startsWith("[setup] managed failed")), "F10: a cancel is not logged as failed");
});

test("F4 failure: ensure errors -> stop sent, unregister + GC, no record/settings, guide with the supervisor's reason", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const reason = "the server died while loading: CUDA error (blind-v97-m2c)";
  const { mw, store, out } = await runManaged(world, opts[1], { script: { ensureError: reason } });
  await untilFailed(world, mw);
  assertFailedCleanly(world, mw, store, out, opts[1], reason, { supervisorStarted: true, what: "(ensure)" });
  assert.equal(mw.named("verifySetup").length, 0, "F4: no verify after a failed ensure");
});

test("F4 failure: verify fails -> stop sent, unregister + GC, no record/settings, guide with VerifyResult.reason", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const reason = "spilled or not on the GPU: 1200 MiB held (blind-v97-m2c)";
  const { mw, store, out } = await runManaged(world, opts[0], { script: { verify: { ok: false, stage: "residency", reason } } });
  await untilFailed(world, mw);
  assertFailedCleanly(world, mw, store, out, opts[0], reason, { supervisorStarted: true, what: "(verify)" });
  assert.ok(managedLines(out).some((l) => l.startsWith("[setup] managed failed") && /verify|residency/.test(l)), "F4/F9: the failed line names the verify stage");
});

test("F4/F10: never two flows at once - a second Set it up while one runs registers nothing and says \"A setup is already running.\"", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  let release;
  const block = new Promise((r) => (release = r));
  const mc = MACHINES.linux5080();
  const mw = managedFakes(world, { block });
  const store = storage(world);
  const out = channel();
  world.__state.msgResponder = confirmYes;
  world.__state.qpQueue = [pick(world, opts[0].label), pick(world, SET_IT_UP)];
  const { d } = surfaceDeps(world, mc, mw.deps);
  const run = runner(world);
  const first = run(store.context(), out, d);
  await waitFor(() => mw.named("installRuntime").length === 1, "the first flow reaching its first download");
  const journalPath = path.join(mw.deps.storeDir, "setup-journal.json");
  assert.ok(fs.existsSync(journalPath), "F14: inside the lock the flow writes <store>/setup-journal.json");
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  assert.equal(journal.editorId, EDITOR, "F14: journal.editorId");
  assert.equal(journal.rowId, opts[0].row.id, "F14: journal.rowId");
  assert.deepEqual(journal.to, { rowId: opts[0].row.id, autocomplete: false }, "F14: journal.to is the setup being made");
  assert.ok(fs.existsSync(path.join(mw.deps.storeDir, "locks", "setup.lock")), "F14: the setup lock is held while the flow runs");
  world.__state.qpQueue = [pick(world, opts[2].label), pick(world, SET_IT_UP)];
  await Promise.race([run(store.context(), out, d), sleep(2500)]);
  await settle();
  assert.equal(mw.named("register").length, 1, "F4: the second click registers nothing");
  assert.equal(mw.named("installRuntime").length, 1, "F4: the second click downloads nothing");
  assert.ok(world.__state.messages.some((m) => m.message === "A setup is already running."), `F10: "A setup is already running."; messages ${JSON.stringify(world.__state.messages.map((m) => m.message))}`);
  release();
  await first;
  await untilDone(world, "the first flow finishing");
  assert.equal(store.blob[RECORD_KEY] && store.blob[RECORD_KEY].rowId, opts[0].row.id, "F4: the first flow completes unharmed");
});

// ===========================================================================
// F5 — done message
// ===========================================================================

test("F5: \"<name> is ready: <tokS> tok/s on this machine (<measured> on an RTX 5080).\" with no buttons when not belowMeasured", async () => {
  const { opts } = await llamaOptions();
  const option = opts[0];
  const world = newHost();
  const { st } = await runManaged(world, option);
  await untilDone(world);
  const done = doneMessages(st);
  assert.equal(done.length, 1, "F5: one done message");
  const okText = names(option).map((n) => `${n} is ready: 301 tok/s on this machine (${option.tokS} on an RTX 5080).`);
  assert.ok(okText.includes(done[0].message), `F5: exact text (one of ${JSON.stringify(okText)}); got ${JSON.stringify(done[0].message)}`);
  assert.equal(done[0].kind, "info", "F5: an information message");
  assert.ok(!done[0].actions.includes("Keep it") && !done[0].actions.includes("Step down"), "F5: no Keep/Step down when not belowMeasured");
});

test("F5 belowMeasured: \" That is slower than measured.\" + [Keep it] [Step down]; Keep it keeps the record and settings", async () => {
  const { opts } = await llamaOptions();
  const option = opts[1];
  const world = newHost();
  const { st, store } = await runManaged(world, option, {
    script: { verify: { ok: true, stage: "speed", tokS: 200, belowMeasured: true } },
    msg: (message, actions) => (actions.includes(CONFIRM) ? CONFIRM : actions.includes("Keep it") ? "Keep it" : undefined),
  });
  await untilDone(world);
  const done = doneMessages(st)[0];
  assert.equal(option.tokS, option.row.fim.tokS, "RIG: the autocomplete option's tokS is the row's fim.tokS");
  const okText = names(option).map((n) => `${n} is ready: 200 tok/s on this machine (${option.tokS} on an RTX 5080). That is slower than measured.`);
  assert.ok(okText.includes(done.message), `F5: the belowMeasured wording; got ${JSON.stringify(done.message)}`);
  assert.deepEqual(done.actions.filter((a) => a === "Keep it" || a === "Step down"), ["Keep it", "Step down"], "F5: [Keep it] [Step down]");
  await settle();
  assert.equal(store.blob[RECORD_KEY] && store.blob[RECORD_KEY].rowId, option.row.id, "F5 Keep it: the record stays");
  assert.equal(st.config.fnGenProvider, "local-openai", "F5 Keep it: the provider stays");
});

test("F5 Step down: re-runs Set Up Models filtered to the next option below", async () => {
  const { opts, rec } = await llamaOptions();
  const option = opts[1];
  const next = opts[2];
  const world = newHost();
  let after;
  await runManaged(world, option, {
    script: { verify: { ok: true, stage: "speed", tokS: 200, belowMeasured: true } },
    msg: (message, actions) => (actions.includes(CONFIRM) ? CONFIRM : actions.includes("Step down") ? "Step down" : undefined),
    extraPicks: [
      (items) => {
        after = items;
        return undefined;
      },
    ],
  });
  await untilDone(world);
  await waitFor(() => after !== undefined, "a QuickPick after Step down", 2000);
  const labels = after.map((i) => String(i.label).replace(/ \(current\)$/, ""));
  assert.ok(labels.includes(next.label), `F5 Step down: the re-run offers the next option below ("${next.label}"); got ${JSON.stringify(labels)}`);
  const at = rec.options.findIndex((o) => o.label === option.label);
  for (const o of rec.options.slice(0, at + 1)) {
    assert.ok(!labels.includes(o.label), `F10 Step down: only options ranked below the current one; "${o.label}" is not below it`);
  }
});

// ===========================================================================
// F7 — J3 with a record
// ===========================================================================

const RECORD = (rowId, autocomplete = false) => ({ rowId, autocomplete, at: "2026-12-19T10:00:00.000Z" });

async function openWithRecord(world, record, { picks = [], inputs = [], msg = null, script = {}, storeDir, tierEscape = false, config = {} } = {}) {
  const mc = MACHINES.linux5080();
  const mw = managedFakes(world, { record, ...script, ...(storeDir ? { storeDir } : {}) });
  if (record) seedRecord(mw.deps.storeDir, mw.deps.editorId, record);
  const store = storage(world, record ? { [RECORD_KEY]: record } : {});
  const out = channel();
  world.__state.qpQueue = picks.map((p) => (typeof p === "function" ? p : pick(world, p)));
  world.__state.inputQueue = inputs.slice();
  world.__state.msgResponder = msg;
  Object.assign(world.__state.config, config);
  const { d, rec } = surfaceDeps(world, mc, mw.deps, {}, { tierEscape });
  await runner(world)(store.context(), out, d);
  await settle();
  return { mc, mw, store, out, rec, st: world.__state };
}

test("F7: the record's option is marked \"(current)\"; Stop, Remove, Re-detect follow the options in order; no Start while running", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const record = RECORD(opts[1].row.id, true);
  await openWithRecord(world, record, { picks: [() => undefined] });
  const qp = surfacePicks(world);
  assert.equal(qp.length, 1, "F7: the Set Up Models QuickPick");
  const items = selectable(qp[0].items);
  const labels = items.map((i) => i.label);
  const current = labels.filter((l) => l.endsWith(" (current)"));
  assert.deepEqual(current, [`${opts[1].label} (current)`], "F7: exactly the record's option (row AND autocomplete) is marked (current)");
  const lastOption = Math.max(...opts.map((o) => labels.findIndex((l) => l === o.label || l === `${o.label} (current)`)));
  const at = (l) => labels.indexOf(l);
  assert.ok(at(J3.stop) > lastOption, `F7: "${J3.stop}" after the options; labels ${JSON.stringify(labels)}`);
  assert.ok(at(J3.remove) > at(J3.stop), `F7: "${J3.remove}" after Stop`);
  assert.ok(at(J3.redetect) > at(J3.remove), `F7: "${J3.redetect}" after Remove`);
  assert.equal(at(J3.start), -1, "F7: no Start while the server is running");
});

test("F7: when stopped, \"Start the model server\" appears between Stop and Remove, and picking it ensures ATTACH with the record", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const record = RECORD(opts[0].row.id, false);
  let labels;
  const { mw, store } = await openWithRecord(world, record, {
    script: { state: "down" },
    picks: [
      (items) => {
        labels = selectable(items).map((i) => i.label);
        return pick(world, J3.start)(items);
      },
    ],
  });
  const at = (l) => labels.indexOf(l);
  assert.ok(at(J3.start) >= 0, "F7: Start shows when stopped");
  if (at(J3.stop) >= 0) assert.ok(at(J3.start) > at(J3.stop), "F7: Start after Stop");
  assert.ok(at(J3.remove) > at(J3.start), "F7: Remove after Start");
  await waitFor(() => mw.named("ensure").length > 0, "ensure after Start");
  const e = mw.named("ensure")[0];
  assert.equal(e.args[1], "attach", "F7: Start = ensure attach");
  assert.deepEqual(e.args[0], { rowId: record.rowId, autocomplete: record.autocomplete }, "F7: Start ensures the record's setup");
  assert.deepEqual(store.blob[RECORD_KEY], record, "F7: Start keeps the record as it was");
});

test("F7: \"Stop the model server\" sends stop and keeps the record; no settings, no ensure", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const record = RECORD(opts[0].row.id, false);
  const { mw, store, st } = await openWithRecord(world, record, { picks: [J3.stop] });
  await waitFor(() => mw.named("stop").length > 0, "stop");
  assert.deepEqual(store.blob[RECORD_KEY], record, "F7: Stop keeps the record");
  assert.deepEqual(settingWrites(st), [], "F7: Stop writes no setting");
  assert.equal(mw.named("ensure").length, 0, "F7/E5: Stop never re-ensures");
});

test("F7: no Stop/Start items without a record", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const mw = managedFakes(world);
  world.__state.qpQueue = [() => undefined];
  await runner(world)(storage(world).context(), channel(), surfaceDeps(world, MACHINES.linux5080(), mw.deps).d);
  await settle();
  const labels = selectable(surfacePicks(world)[0].items).map((i) => i.label);
  assert.ok(!labels.includes(J3.stop) && !labels.includes(J3.start), "F7: the server items belong to a managed setup");
  assert.ok(!labels.some((l) => l.endsWith(" (current)") && opts.some((o) => l === `${o.label} (current)`)), "F7: no managed option is current without a record");
});

const regs = (rows) => Object.fromEntries(rows);
const rowItem = (row) => (i) => [i.label, i.description, i.detail].some((s) => typeof s === "string" && (s.includes(row.name) || s.includes(row.id)));
const yesNotCancel = (message, actions) => actions.find((a) => !/cancel|keep|no\b|not now/i.test(a));

test("F7 Remove a registered row that is not the record's: confirm modal names GB; unregister(row) + collectGarbage; record kept; freed GB shown", async () => {
  const { opts } = await llamaOptions();
  const gemma = opts[0].row;
  const qwen = opts[2].row;
  const storeDir = freshStoreDir();
  const registrations = regs([
    [gemma.id, ["a".repeat(64)]],
    [qwen.id, ["b".repeat(64)]],
  ]);
  const world = newHost();
  const record = RECORD(gemma.id, false);
  let removeItems;
  let confirm;
  const { mw, store, rec, st } = await openWithRecord(world, record, {
    script: { registrations, storeDir },
    picks: [
      J3.remove,
      (items) => {
        removeItems = items;
        return pickWhere(world, qwen.name, rowItem(qwen))(items);
      },
    ],
    msg: (message, actions, entry) => {
      if (!confirm && actions.length) confirm = entry;
      return yesNotCancel(message, actions);
    },
  });
  await waitFor(() => mw.named("collectGarbage").length > 0, "collectGarbage after Remove");
  await settle();
  assert.ok(mw.named("readRegistrations").some((c) => c.args[0] === storeDir && c.args[1] === EDITOR), "F10: the registered rows come from readRegistrations(storeDir, editorId)");
  assert.ok(removeItems.some(rowItem(gemma)) && removeItems.some(rowItem(qwen)), "F7: the Remove QuickPick lists the registered rows");
  assert.ok(removeItems.some((i) => i.label === "All"), "F7: ... plus \"All\"");
  assert.ok(confirm && confirm.options && confirm.options.modal === true, "F7: Remove confirms with a modal");
  assert.match(confirm.message, /\d+(\.\d+)? GB/, "F7: the confirm names the GB freed");
  assert.ok(confirm.at < idx(world, "unregister"), "F7: confirm before unregister");
  const un = mw.named("unregister");
  assert.deepEqual(un[0].args.slice(0, 3), [storeDir, EDITOR, qwen.id], "F7: unregister(store, editorId, row)");
  assert.ok(idx(world, "gc") > idx(world, "unregister"), "F7: collectGarbage after unregister");
  assert.deepEqual(store.blob[RECORD_KEY], record, "F7: removing another row keeps the record");
  assert.equal(rec.tierFlows, 0, "F7: no switch to the tier flow");
  assert.ok(st.messages.some((m) => m.at > idx(world, "gc") && /GB/.test(m.message)), "F7: shows the freed GB after collectGarbage");
});

test("F7 Remove the record's row: unregister + GC, the record is cleared, the tier flow runs", async () => {
  const { opts } = await llamaOptions();
  const gemma = opts[0].row;
  const storeDir = freshStoreDir();
  const registrations = regs([[gemma.id, ["c".repeat(64)]]]);
  const world = newHost();
  const record = RECORD(gemma.id, false);
  const { mw, store, rec } = await openWithRecord(world, record, {
    script: { registrations, storeDir },
    picks: [J3.remove, pickWhere(world, gemma.name, rowItem(gemma))],
    msg: yesNotCancel,
  });
  await waitFor(() => rec.tierFlows > 0, "the tier flow after removing the record's row", 3000);
  assert.equal(mw.named("unregister")[0].args[2], gemma.id, "F7: unregister the record's row");
  assert.ok(mw.named("collectGarbage").length >= 1, "F7: collectGarbage");
  assert.equal(store.blob[RECORD_KEY], undefined, "F7: removing the record's row clears the record");
  assert.equal(recordFile(mw.deps.storeDir, EDITOR), undefined, "F13: ... in the store file too");
  assert.equal(rec.tierFlows, 1, "F7: ... and switches to the tier flow");
});

test("F7 Remove \"All\": every row of this editor unregistered, GC, record cleared", async () => {
  const { opts } = await llamaOptions();
  const gemma = opts[0].row;
  const qwen = opts[2].row;
  const storeDir = freshStoreDir();
  const registrations = regs([
    [gemma.id, ["d".repeat(64)]],
    [qwen.id, ["e".repeat(64)]],
  ]);
  const world = newHost();
  const record = RECORD(gemma.id, false);
  const { mw, store } = await openWithRecord(world, record, {
    script: { registrations, storeDir },
    picks: [J3.remove, "All"],
    msg: yesNotCancel,
  });
  await waitFor(() => mw.named("collectGarbage").length > 0, "collectGarbage after Remove All");
  await settle();
  const un = mw.named("unregister");
  const whole = un.some((c) => c.args[1] === EDITOR && c.args[2] === undefined);
  const each = [gemma.id, qwen.id].every((id) => un.some((c) => c.args[1] === EDITOR && c.args[2] === id));
  assert.ok(whole || each, `F7 All: every row of this editor is unregistered; calls ${JSON.stringify(un.map((c) => c.args.slice(1, 3)))}`);
  assert.equal(store.blob[RECORD_KEY], undefined, "F7 All: the record's row is gone, so the record is cleared");
});

test("F7: dismissing the Remove confirm unregisters nothing", async () => {
  const { opts } = await llamaOptions();
  const gemma = opts[0].row;
  const storeDir = freshStoreDir();
  const registrations = regs([[gemma.id, ["f".repeat(64)]]]);
  const world = newHost();
  const record = RECORD(gemma.id, false);
  const { mw, store } = await openWithRecord(world, record, {
    script: { registrations, storeDir },
    picks: [J3.remove, pickWhere(world, gemma.name, rowItem(gemma))],
    msg: () => undefined,
  });
  assert.equal(mw.named("unregister").length, 0, "J3: never deletes silently");
  assert.equal(mw.named("collectGarbage").length, 0, "J3: no GC without the confirm");
  assert.deepEqual(store.blob[RECORD_KEY], record, "the record stays");
});

test("F7 Re-detect hardware: re-probes and re-renders the QuickPick", async () => {
  const world = newHost();
  const { opts } = await llamaOptions();
  const { mc } = await openWithRecord(world, RECORD(opts[0].row.id, false), { picks: [J3.redetect, () => undefined] });
  await waitFor(() => surfacePicks(world).length >= 2, "a second Set Up Models QuickPick");
  const probes = mc.calls.filter(([c]) => c === "nvidia-smi").length;
  assert.ok(probes >= 2, `F7: Re-detect probes again (nvidia-smi ran ${probes} times)`);
});

test("F7: Connect to a server I started clears the record and sends stop BEFORE its writes", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const { mw, store, st } = await openWithRecord(world, RECORD(opts[0].row.id, false), {
    picks: [CONNECT],
    inputs: ["http://127.0.0.1:8080/v1"],
  });
  await waitFor(() => st.config.localApiBase === "http://127.0.0.1:8080/v1", "the Connect writes");
  assert.ok(mw.named("stop").length >= 1, "F7/M2c: Connect sends supervisor stop");
  assert.equal(store.blob[RECORD_KEY], undefined, "F7/M2c: Connect clears the record");
  assert.equal(recordFile(mw.deps.storeDir, EDITOR), undefined, "F13: Connect clears the record file");
  const firstWrite = firstIdx(world, (e) => e.startsWith("config:"));
  assert.ok(idx(world, "stop") < firstWrite, `F7: stop BEFORE the Connect writes; timeline ${JSON.stringify(world.events)}`);
  assert.ok(idx(world, `gs:${RECORD_KEY}`) < firstWrite, "F7: the record is cleared before the Connect writes");
  assert.equal(st.config.fnGenProvider, "local-openai", "v96: Connect still writes local-openai");
});

const MANAGED_CONFIG = { fnGenProvider: "local-openai", fimMode: "off" };

test("F11 Use Ollama, tier PICKED: after the pick, the record is cleared and stop sent BEFORE the tier flow's writes", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const { mw, store, rec } = await openWithRecord(world, RECORD(opts[0].row.id, false), { picks: [USE_OLLAMA], config: MANAGED_CONFIG });
  await waitFor(() => rec.tierFlows > 0, "the tier flow");
  await waitFor(() => mw.named("stop").length > 0 && store.blob[RECORD_KEY] === undefined, "F11: stop + record cleared after a tier pick", 2000);
  const pickAt = idx(world, "tier:pick");
  const writeAt = idx(world, "tier:write");
  assert.ok(idx(world, "stop") > pickAt, `F11: stop is sent after the tier pick, not before the picker; timeline ${JSON.stringify(world.events)}`);
  assert.ok(idx(world, "stop") < writeAt, `F11: stop before the tier flow's model/tier writes; timeline ${JSON.stringify(world.events)}`);
  assert.ok(idx(world, `gs:${RECORD_KEY}`) > pickAt && idx(world, `gs:${RECORD_KEY}`) < writeAt, "F11: the record is cleared between the pick and the tier writes");
  assert.equal(mw.named("ensure").length, 0, "F11: no ensure");
  assert.equal(typeof (rec.tierOpts && rec.tierOpts.beforeTierWrites), "function", "F12: Use Ollama calls runTierFlow({ beforeTierWrites })");
});

test("F11 Use Ollama, Escape in the tier picker: settings restored, record kept, no stop, no restart", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const record = RECORD(opts[0].row.id, false);
  const { mw, store, rec, st } = await openWithRecord(world, record, { picks: [USE_OLLAMA], config: MANAGED_CONFIG, tierEscape: true });
  await waitFor(() => rec.tierFlows > 0, "the tier flow");
  await settle();
  assert.deepEqual(store.blob[RECORD_KEY], record, "F11: Escape keeps the record");
  assert.deepEqual(recordFile(mw.deps.storeDir, EDITOR), record, "F13: Escape keeps the record file");
  assert.equal(mw.named("stop").length, 0, "F11: Escape sends no stop");
  assert.equal(mw.named("ensure").length, 0, "F11: Escape restarts nothing");
  assert.equal(st.config.fnGenProvider, MANAGED_CONFIG.fnGenProvider, "F11: Escape restores fnGenProvider (the provisional switch is undone)");
  assert.equal(st.config.fimMode, MANAGED_CONFIG.fimMode, "F11: Escape restores fimMode");
});

test("M2c/J3: switching to another managed option with a record runs the flow and ensures SWITCH to the new setup; the record moves", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const { mw, store } = await runManaged(world, opts[2], { record: RECORD(opts[0].row.id, false) });
  await untilDone(world);
  const sw = mw.named("ensure").filter((c) => c.args[1] === "switch");
  assert.ok(sw.length >= 1, "M2c: switching = ensure(switch)");
  assert.deepEqual(sw[0].args[0], { rowId: opts[2].row.id, autocomplete: false }, "M2c: the new setup");
  assert.ok(idx(world, "ensure:switch") > firstIdx(world, isDownloadEv), "M2c: after its downloads");
  assert.equal(store.blob[RECORD_KEY].rowId, opts[2].row.id, "the record names the new row");
});

async function realTierFlow(pickFirst) {
  assert.ok(FR.outfile, `F12: src/vscode/firstRun.ts must bundle: ${FR.error}`);
  const world = newHost(FR);
  const fn = world.firstRun && world.firstRun.runFirstRunFlow;
  assert.equal(typeof fn, "function", "F12: firstRun.ts exports runFirstRunFlow()");
  const mc = MACHINES.linux5080();
  let hooks = 0;
  world.__state.qpQueue = [pickFirst ? (items) => selectable(items)[0] : () => undefined];
  world.__state.msgResponder = () => undefined;
  const outcome = await fn(storage(world).context(), channel(), {
    probe: mc.opts,
    listModels: async () => ["qwen2.5-coder:1.5b-base", "qwen3-coder:30b"],
    pull: async () => {},
    ollamaCheck: async () => ({ stdout: "ollama version is 0.40.24", exitCode: 0 }),
    fnGenModelChanged: () => {},
    beforeTierWrites: async () => {
      hooks += 1;
      world.events.push("hook");
    },
  });
  await settle();
  return { world, hooks, outcome };
}

test("F12: the real tier flow never calls beforeTierWrites when its picker is dismissed (Escape)", async () => {
  const { world, hooks, outcome } = await realTierFlow(false);
  assert.ok(world.__state.quickPicks.length >= 1, "RIG: the tier picker was shown");
  assert.equal(hooks, 0, "F12: beforeTierWrites is never called on dismissal");
  assert.equal(outcome, "dismissed", "F12: the flow reports the dismissal");
  assert.ok(!world.events.some((e) => e.startsWith("config:")), "F12/F11: Escape writes nothing");
});

test("F12: the real tier flow calls beforeTierWrites once after a pick, before any write", async () => {
  const { world, hooks } = await realTierFlow(true);
  assert.equal(hooks, 1, "F12: called once after a pick");
  const writeAt = firstIdx(world, (e) => e.startsWith("config:"));
  assert.ok(writeAt === -1 || idx(world, "hook") < writeAt, `F12: before the flow's writes; timeline ${JSON.stringify(world.events)}`);
  assert.ok(idx(world, "hook") > idx(world, "qp"), "F12: after the pick");
});

test("F11: a failed switch A -> B rolls B back and re-ensures A (switch), record A kept, \"[setup] managed restored <A>\"", async () => {
  const { opts } = await llamaOptions();
  const A = opts[0];
  const B = opts[2];
  const world = newHost();
  const recordA = RECORD(A.row.id, false);
  const reason = "spilled or not on the GPU (blind-v97-m2c F11)";
  const { mw, store, out, st } = await runManaged(world, B, {
    record: recordA,
    script: { verify: (input) => (input.row.id === B.row.id ? { ok: false, stage: "residency", reason } : { ok: true, stage: "speed", tokS: 301 }) },
  });
  await waitFor(() => mw.named("ensure").length >= 2, "F11: a second ensure restoring A", 4000);
  await settle();
  const ens = mw.named("ensure");
  assert.deepEqual(ens[0].args, [{ rowId: B.row.id, autocomplete: false }, "switch"], "F4: the flow switched to B first");
  const restore = ens[ens.length - 1];
  assert.deepEqual(restore.args, [{ rowId: A.row.id, autocomplete: A.autocomplete }, "switch"], "F11: A is re-ensured with mode switch");
  const unB = mw.named("unregister").filter((c) => c.args[2] === B.row.id);
  assert.ok(unB.length >= 1, "F11: B is rolled back (unregister B)");
  assert.ok(!mw.named("unregister").some((c) => c.args[2] === A.row.id || c.args[2] === undefined), "F11: A's registration is untouched");
  assert.ok(mw.named("collectGarbage").length >= 1, "F11: GC after rolling B back");
  assert.deepEqual(store.blob[RECORD_KEY], recordA, "F11: record A kept");
  assert.deepEqual(recordFile(mw.deps.storeDir, EDITOR), recordA, "F13: record file A kept");
  assert.deepEqual(settingWrites(st), [], "F11: no settings written");
  assert.ok(
    managedLines(out).some((l) => l.startsWith("[setup] managed restored ") && (l.includes(A.row.name) || l.includes(A.row.id))),
    `F11: "[setup] managed restored <A>"; got ${JSON.stringify(managedLines(out))}`,
  );
});

test("F11: when restoring A fails too: \"[setup] managed restore failed: <reason>\", record A kept", async () => {
  const { opts } = await llamaOptions();
  const A = opts[0];
  const B = opts[2];
  const world = newHost();
  const recordA = RECORD(A.row.id, false);
  const restoreReason = "the server died while loading (blind-v97-m2c restore)";
  const { mw, store, out } = await runManaged(world, B, {
    record: recordA,
    script: {
      verify: { ok: false, stage: "residency", reason: "spilled or not on the GPU (blind-v97-m2c F11)" },
      ensureFail: (setup) => (setup.rowId === A.row.id ? restoreReason : undefined),
    },
  });
  await waitFor(() => managedLines(out).some((l) => l.startsWith("[setup] managed restore failed")), "F11: the restore-failed line", 4000);
  const line = managedLines(out).find((l) => l.startsWith("[setup] managed restore failed"));
  assert.ok(line.startsWith(`[setup] managed restore failed: ${restoreReason}`), `F11: the line carries the reason; got ${line}`);
  assert.ok(mw.named("ensure").some((c) => c.args[0].rowId === A.row.id && c.args[1] === "switch"), "F11: A's restore was attempted with switch");
  assert.deepEqual(store.blob[RECORD_KEY], recordA, "F11: record A kept (shown stopped, not deleted)");
});

// ===========================================================================
// F13 — the record's truth is a store file
// ===========================================================================

test("F13: store.ts recordPath/writeRecordFile/readRecordFile: <store>/records/<editorId>.json, atomic, absent vs present", async () => {
  for (const n of ["recordPath", "writeRecordFile", "readRecordFile"]) assert.equal(typeof core.store[n], "function", `F13: store.ts exports ${n}()`);
  const dir = freshStoreDir();
  assert.equal(core.store.recordPath(dir, EDITOR), path.join(dir, "records", `${EDITOR}.json`), "F13: <store>/records/<editorId>.json");
  assert.deepEqual(core.store.readRecordFile(dir, EDITOR), { kind: "absent" }, "F13: no file -> absent");
  const record = RECORD("gemma4-26b-mtp-16gb", true);
  await core.store.writeRecordFile(dir, EDITOR, record);
  assert.deepEqual(recordFile(dir, EDITOR), record, "F13: the file holds the record");
  assert.deepEqual(core.store.readRecordFile(dir, EDITOR), { kind: "present", value: record }, "F13: present -> the value");
  assert.deepEqual(fs.readdirSync(path.join(dir, "records")), [`${EDITOR}.json`], "F13: written atomically (tmp+rename): no temp file left");
});

test("F13: a record only in globalState (store readable, file absent) is NOT read: nothing is marked current, no J3 server items", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const mw = managedFakes(world);
  const store = storage(world, { [RECORD_KEY]: RECORD(opts[0].row.id, false) });
  world.__state.qpQueue = [() => undefined];
  await runner(world)(store.context(), channel(), surfaceDeps(world, MACHINES.linux5080(), mw.deps).d);
  await settle();
  const labels = selectable(surfacePicks(world)[0].items).map((i) => i.label);
  assert.ok(!labels.includes(`${opts[0].label} (current)`), "F13: reads use the store file; the globalState copy alone is not a record");
  assert.ok(!labels.includes(J3.stop) && !labels.includes(J3.start), "F13: no managed setup -> no server items");
});

test("F13: a record only in the store file (no globalState copy) IS the record: its option is current", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  const mw = managedFakes(world, { record: RECORD(opts[1].row.id, true) });
  seedRecord(mw.deps.storeDir, EDITOR, RECORD(opts[1].row.id, true));
  world.__state.qpQueue = [() => undefined];
  await runner(world)(storage(world).context(), channel(), surfaceDeps(world, MACHINES.linux5080(), mw.deps).d);
  await settle();
  const labels = selectable(surfacePicks(world)[0].items).map((i) => i.label);
  assert.ok(labels.includes(`${opts[1].label} (current)`), `F13: the store file is the truth; labels ${JSON.stringify(labels)}`);
});

// ===========================================================================
// F14 — one setup at a time per store
// ===========================================================================

test("F14: a setup lock held elsewhere -> \"A setup is already running in another Column 80 window.\" after the confirm; nothing registered", async () => {
  const { opts } = await llamaOptions();
  const storeDir = freshStoreDir();
  let release;
  const held = new Promise((r) => (release = r));
  let entered;
  const inLock = new Promise((r) => (entered = r));
  const holder = core.store.withFileLock(path.join(storeDir, "locks", "setup.lock"), { label: "setup", what: "setting up (blind holder)" }, async () => {
    entered();
    await held;
  });
  await inLock;
  try {
    const world = newHost();
    const { mw, st, store } = await runManaged(world, opts[0], { script: { storeDir } });
    await waitFor(() => st.messages.some((m) => m.message === "A setup is already running in another Column 80 window."), "F14: the other-window refusal", 3000);
    const refusal = st.messages.find((m) => m.message === "A setup is already running in another Column 80 window.");
    assert.ok(idx(world, `msg:${CONFIRM}`) >= 0 && idx(world, `msg:${CONFIRM}`) < refusal.at, "F14: the lock is taken after the confirm");
    assert.equal(mw.named("register").length, 0, "F14: the lock is taken before register: nothing registered");
    assert.equal(mw.named("installRuntime").length + mw.named("downloadArtifact").length, 0, "F14: nothing downloaded");
    assert.equal(store.blob[RECORD_KEY], undefined, "F14: no record");
    assert.deepEqual(settingWrites(st), [], "F14: no settings");
  } finally {
    release();
    await holder;
  }
});

// ===========================================================================
// F15 — removal commits; autocomplete off; honest sizes; managed toggle
// ===========================================================================

test("F15: removing the current row then Escape at the tier picker leaves fnGenProvider \"ollama\", fnGenModel cleared, and says so", async () => {
  const { opts } = await llamaOptions();
  const gemma = opts[0].row;
  const world = newHost();
  const { mw, st, out, rec } = await openWithRecord(world, RECORD(gemma.id, false), {
    script: { registrations: regs([[gemma.id, ["7".repeat(64)]]]) },
    picks: [J3.remove, pickWhere(world, gemma.name, rowItem(gemma))],
    msg: yesNotCancel,
    tierEscape: true,
    config: { fnGenProvider: "local-openai", fnGenModel: "qwen3-coder:30b", fimMode: "off" },
  });
  await waitFor(() => rec.tierFlows > 0, "the tier flow after removal", 3000);
  await settle();
  assert.equal(st.config.fnGenProvider, "ollama", "F15: the removal commits: provider stays ollama after Escape");
  assert.equal(st.config.fnGenModel, undefined, "F15: fnGenModel cleared (tier auto)");
  assert.equal(recordFile(mw.deps.storeDir, EDITOR), undefined, "F15/F13: the record stays cleared");
  assert.ok(out.lines.includes("[setup] use ollama dismissed after removal; provider stays ollama"), `F15: the line; got ${JSON.stringify(out.lines.filter((l) => l.startsWith("[setup]")))}`);
});

test("F15: core optionFor(row, autocomplete, setUp) builds the options recommend() lists, and refuses autocomplete on a row without fim", async () => {
  assert.equal(typeof core.recommend.optionFor, "function", "F15: recommend.ts exports optionFor()");
  const { opts } = await llamaOptions();
  for (const o of opts.slice(0, 4)) {
    const built = core.recommend.optionFor(o.row, o.autocomplete, o.setUp);
    assert.ok(built, `F15: optionFor builds ${o.label}`);
    for (const k of ["label", "autocomplete", "tokS", "ctx", "estimate", "setUp"]) assert.deepEqual(built[k], o[k], `F15: optionFor(${o.row.id}, ${o.autocomplete}).${k} equals recommend()'s`);
    assert.equal(built.row.id, o.row.id, "F15: same row");
  }
  const noFim = core.catalogue.CATALOGUE.find((r) => !r.fim);
  if (noFim) assert.equal(core.recommend.optionFor(noFim, true, "automatic"), undefined, `F15: autocomplete on refuses a row with no fim (${noFim.id})`);
  const withFim = core.catalogue.CATALOGUE.find((r) => r.fim);
  const off = core.recommend.optionFor(withFim, false, "steps");
  assert.ok(off && off.autocomplete === false, "F15: the no-autocomplete option can always be built");
});

test("F15: with a managed autocomplete record, \"Turn autocomplete off\" is offered and picking it never probes Ollama", async () => {
  const { opts } = await llamaOptions();
  const world = newHost();
  let labels;
  const { rec } = await openWithRecord(world, RECORD(opts[1].row.id, true), {
    config: { fnGenProvider: "local-openai", fimMode: "on" },
    picks: [
      (items) => {
        labels = selectable(items).map((i) => i.label);
        return pick(world, "Turn autocomplete off")(items);
      },
      () => undefined,
      () => undefined,
    ],
    msg: () => undefined,
  });
  await settle();
  assert.ok(labels.includes("Turn autocomplete off"), "F15: autocomplete off is always offered on a managed row");
  assert.equal(rec.lists, 0, "F15: the managed toggle never lists Ollama models");
  assert.deepEqual(netLog.filter((n) => /11434/.test(n.url)), [], "F15: the managed toggle never probes Ollama");
});

test("F15: a resumable .partial counts: the confirm's size is total - partial, and the disk check uses the same number", async () => {
  const { opts } = await llamaOptions();
  const option = opts[0];
  const storeDir = freshStoreDir();
  const a = genArtifacts(option.row)[0];
  const partial = 5_000_000_000;
  const partialPath = `${core.store.objectPath(storeDir, a.sha256)}.partial`;
  fs.mkdirSync(path.dirname(partialPath), { recursive: true });
  const fd = fs.openSync(partialPath, "w");
  fs.ftruncateSync(fd, partial); // sparse: no real bytes
  fs.closeSync(fd);
  const remaining = totalBytes(option) - partial;
  const world = newHost();
  let confirm;
  const { st } = await runManaged(world, option, {
    script: { storeDir, freeBytes: remaining + 1.5 * GiB },
    msg: (message, actions, entry) => {
      if (actions.includes(CONFIRM)) confirm = entry;
      return undefined;
    },
  });
  assert.ok(!st.messages.some((m) => /not enough free disk/.test(m.message)), "F15: the disk check counts only what is left (free = remaining + 1.5 GiB passes)");
  assert.ok(confirm, "F15: the confirm is shown");
  const p = parseConfirm(confirm.message, option);
  assert.ok(p, `F4 shape; got ${confirm.message}`);
  assert.equal(p.gb, Math.round(remaining / 1e8) / 10, `F15: <X.X> GB = (total - partial) / 10^9; got ${p.gb}`);
});

// ===========================================================================
// F6 — activation with a record (real activate, in-memory supervisor)
// ===========================================================================

function actHost() {
  assert.ok(actStubOk, "RIG: the shared activation stub changed shape; this file's status-bar recorder no longer applies");
  assert.ok(ACT.outfile, `F6: the extension must bundle: ${ACT.error}`);
  delete require.cache[require.resolve(ACT.outfile)];
  const mod = require(ACT.outfile);
  wire.reset();
  spawnLog.length = 0;
  const storeDir = freshStoreDir();
  process.env.COLUMN80_STORE_DIR = storeDir; // F13 isolation: this window's store
  return { activate: mod.activate, __state: mod.__state, storeDir };
}
function actContext(blob) {
  return {
    subscriptions: [],
    globalState: { get: (k, f) => (k in blob ? blob[k] : f), update: async (k, v) => (blob[k] = v), keys: () => Object.keys(blob), setKeysForSync() {} },
    workspaceState: { get: (k, f) => f, update: async () => {}, keys: () => [] },
    extensionUri: { fsPath: ROOT, toString: () => `file://${ROOT}` },
    extensionPath: ROOT,
    asAbsolutePath: (p) => path.join(ROOT, p),
    extension: { id: `${PKG.publisher}.${PKG.name}`, packageJSON: PKG, extensionPath: ROOT },
    extensionMode: 1,
    globalStorageUri: { fsPath: path.join(SCRATCH, "act-storage"), toString: () => `file://${SCRATCH}/act-storage` },
    logUri: { fsPath: path.join(SCRATCH, "act-log"), toString: () => `file://${SCRATCH}/act-log` },
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {}, onDidChange: () => ({ dispose() {} }) },
  };
}
const quiet = { "column80.firstRunDone": true, "column80.setupOfferShown": true };
const ensures = () => wire.ops.filter((o) => o.op === "ensure");
const shownWith = (st, text) => st.statusItems.filter((i) => i.shown && i.text === text);
const commandId = (c) => (typeof c === "string" ? c : c && c.command);

test("RIG: the in-memory supervisor answers the real connectOrSpawn (hello, ensure attach -> ready) without spawning", async () => {
  wire.reset();
  spawnLog.length = 0;
  const s = await core.sup.connectOrSpawn({ supervisorJs: path.join(ROOT, "dist", "supervisor.js"), clientVersion: "blind", timeoutMs: 3000 });
  try {
    assert.equal(wire.conns.length, 1, "RIG: the client reached the in-memory supervisor");
    const ready = await s.ensure({ rowId: "gemma4-26b-mtp-16gb", autocomplete: true }, "attach");
    assert.equal(ready.genPort, WIRE_GEN.port, "RIG: ready carries the fake genPort");
    assert.equal(ready.fimPort, WIRE_FIM.port, "RIG: ... and fimPort with autocomplete");
    assert.ok(!spawnLog.some((x) => x.cmd === process.execPath), "RIG: nothing spawned");
  } finally {
    s.close();
  }
});

test("F6/Invariant 3: activation WITHOUT a record connects to no supervisor and spawns nothing new", async () => {
  const { activate } = actHost();
  await activate(actContext({ ...quiet }));
  await sleep(400);
  assert.equal(wire.conns.length, 0, "Invariant 3: no record -> no supervisor connection at activation");
  assert.ok(!spawnLog.some((s) => s.cmd === process.execPath), "Invariant 3: no supervisor spawn at activation");
});

test("F6: activation with a record ensures ATTACH (never switch); status bar \"loading model\" until ready, then hidden", async () => {
  const { activate, __state, storeDir } = actHost();
  wire.hold = true;
  const record = RECORD("gemma4-26b-mtp-16gb", true);
  seedRecord(storeDir, ACT_EDITOR, record);
  await activate(actContext({ ...quiet, [RECORD_KEY]: record }));
  await waitFor(() => ensures().length > 0, "F6: an ensure on the supervisor socket after activation", 5000);
  const e = ensures()[0];
  assert.equal(e.mode, "attach", "F6/G17: activation attaches");
  assert.deepEqual(e.setup, { rowId: record.rowId, autocomplete: record.autocomplete }, "F6: the record's setup, nothing else (M2b: row ids, never paths)");
  await waitFor(() => shownWith(__state, LOADING_TEXT).length > 0, `F6: a shown status item "${LOADING_TEXT}"`, 2000);
  wire.releaseReady();
  await waitFor(() => !__state.statusItems.some((i) => i.shown && /loading model/.test(i.text)), "F6: the loading item hidden after ready", 2000);
  await sleep(200);
  assert.ok(!wire.ops.some((o) => o.op === "ensure" && o.mode === "switch"), "F6: activation never switches");
  assert.ok(!spawnLog.some((s) => s.cmd === process.execPath), "F6: a supervisor that answers is attached to, not respawned");
});

for (const [kind, msg] of [
  ["down", { ev: "down", reason: "crashed repeatedly" }],
  ["error", { ev: "error", reason: "the server died while loading (blind)" }],
]) {
  test(`F6/E5: after \`${kind}\` the status bar shows "${STOPPED_TEXT}" opening Set Up Models; no automatic re-ensure`, async () => {
    const { activate, __state, storeDir } = actHost();
    const record = RECORD("gemma4-26b-mtp-16gb", false);
    seedRecord(storeDir, ACT_EDITOR, record);
    await activate(actContext({ ...quiet, [RECORD_KEY]: record }));
    await waitFor(() => ensures().length > 0, "the activation ensure", 5000);
    await sleep(100);
    wire.broadcast(msg);
    await waitFor(() => shownWith(__state, STOPPED_TEXT).length > 0, `F6: a shown status item "${STOPPED_TEXT}"`, 2000);
    const item = shownWith(__state, STOPPED_TEXT)[0];
    assert.equal(commandId(item.command), "column80.setUpModels", "F6: the stopped item opens Set Up Models");
    await sleep(600);
    assert.equal(ensures().length, 1, "F6/E5: never auto re-ensure after down/error");
  });
}

// ===========================================================================
// F13 sync and F14 leftover journal, through the real activate()
// ===========================================================================

const fireConfig = (st) => {
  const ev = { affectsConfiguration: (sec) => sec === "column80" || String(sec).startsWith("column80.") };
  for (const f of st.configHandlers) f(ev);
};
const syncedLines = (st) => st.outputLines.filter((l) => String(l).startsWith("[setup] managed record synced"));

test("F13 sync: a config event in window 2 adopts window 1's record (connect + ensure attach), and a clear drops it", async () => {
  const { activate, __state, storeDir } = actHost();
  await activate(actContext({ ...quiet }));
  await sleep(200);
  assert.equal(wire.conns.length, 0, "RIG: window 2 starts with no record and no supervisor");
  const record = RECORD("gemma4-26b-mtp-16gb", false);
  seedRecord(storeDir, ACT_EDITOR, record); // what window 1's setup writes
  fireConfig(__state);
  await waitFor(() => ensures().length > 0, "F13: window 2 attaches after the config event", 5000);
  assert.deepEqual(ensures()[0].setup, { rowId: record.rowId, autocomplete: false }, "F13: none -> R adopts R");
  assert.equal(ensures()[0].mode, "attach", "F13: adopt = attach, never switch");
  await waitFor(() => syncedLines(__state).length > 0, "F13: \"[setup] managed record synced <from> -> <to>\"", 2000);
  fs.rmSync(path.join(storeDir, "records", `${ACT_EDITOR}.json`));
  fireConfig(__state);
  await waitFor(() => syncedLines(__state).length > 1, "F13: a second synced line after the clear", 3000);
  assert.match(syncedLines(__state)[1], /none/, "F13: R -> none");
  await sleep(200);
  assert.equal(ensures().length, 1, "F13: a clear never ensures");
  assert.ok(wire.conns.every((c) => c.sock.destroyed || c.sock.writableEnded), "F13: R -> none drops the session");
});

for (const [label, prior] of [
  ["no prior registration -> unregister", null],
  ["a prior registration -> restored", ["8".repeat(64)]],
]) {
  test(`F14: activation finding a leftover setup-journal rolls it back (${label}); another editor's registration untouched`, async () => {
    const { activate, storeDir } = actHost();
    const row = "gemma4-26b-mtp-16gb";
    await core.store.register(storeDir, ACT_EDITOR, row, ["9".repeat(64)]);
    await core.store.register(storeDir, "othereditor00001", row, ["6".repeat(64)]);
    const journalPath = path.join(storeDir, "setup-journal.json");
    fs.writeFileSync(journalPath, JSON.stringify({ editorId: ACT_EDITOR, rowId: row, prior, to: { rowId: row, autocomplete: false } }));
    await activate(actContext({ ...quiet }));
    await waitFor(() => !fs.existsSync(journalPath), "F14: the leftover journal is rolled back and deleted", 5000);
    await sleep(100);
    const mine = await core.store.readRegistrations(storeDir, ACT_EDITOR);
    if (prior === null) assert.equal(mine[row], undefined, "F14: no prior -> the row is unregistered");
    else assert.deepEqual(mine[row], prior, "F14: the prior registration is restored");
    assert.deepEqual(await core.store.readRegistrations(storeDir, "othereditor00001"), { [row]: ["6".repeat(64)] }, "F14: rollback touches only this editor's registration");
  });
}

// ===========================================================================
// F8 — vscode:uninstall
// ===========================================================================

test("F8: package.json scripts[\"vscode:uninstall\"] = \"node ./dist/uninstall.js\"; esbuild builds it", () => {
  assert.equal(PKG.scripts && PKG.scripts["vscode:uninstall"], "node ./dist/uninstall.js", "F8: the uninstall script");
  const build = fs.readFileSync(path.join(ROOT, "esbuild.mjs"), "utf8");
  assert.match(build, /src\/core\/uninstall\.ts/, "F8: esbuild.mjs has the src/core/uninstall.ts entry");
  assert.match(build, /dist\/uninstall\.js/, "F8: ... written to dist/uninstall.js");
});

test("F8: src/core/uninstall.ts bundles without vscode", () => {
  assert.ok(
    UNINSTALL.outfile,
    /Could not resolve "vscode"/.test(String(UNINSTALL.error))
      ? "F8/Invariant 1: uninstall.ts must not import vscode"
      : `F8: src/core/uninstall.ts must exist and bundle: ${UNINSTALL.error}`,
  );
});

function runUninstall(storeDir) {
  return realSpawnSync(process.execPath, [path.join(ROOT, "dist", "uninstall.js")], {
    env: { PATH: process.env.PATH, HOME: path.join(SCRATCH, "home"), COLUMN80_STORE_DIR: storeDir },
    encoding: "utf8",
    timeout: 20_000,
  });
}

test("F8: dist/uninstall.js unregisters THIS editor (editorIdFor of the extension dir), collects garbage, keeps others, exits 0", async (t) => {
  const dist = path.join(ROOT, "dist", "uninstall.js");
  if (!fs.existsSync(dist)) {
    t.skip("dist/uninstall.js is not built (run `npm run build`)");
    return;
  }
  const storeDir = freshStoreDir();
  const me = crypto.createHash("sha256").update(fs.realpathSync(path.dirname(ROOT))).digest("hex").slice(0, 16);
  const mine = "1".repeat(64);
  const shared = "2".repeat(64);
  await core.store.register(storeDir, me, "gemma4-26b-mtp-16gb", [mine, shared]);
  await core.store.register(storeDir, "othereditor00001", "gemma4-26b-mtp-16gb", [shared]);
  for (const sha of [mine, shared]) {
    fs.mkdirSync(path.dirname(core.store.objectPath(storeDir, sha)), { recursive: true });
    fs.writeFileSync(core.store.objectPath(storeDir, sha), "x");
  }
  const r = runUninstall(storeDir);
  assert.equal(r.status, 0, `F8: exit 0; stderr ${r.stderr}`);
  assert.ok(String(r.stderr).length > 0, "F8: logs to stderr");
  const m = await core.store.readManifest(storeDir);
  assert.ok(!m.registrations[me] || Object.keys(m.registrations[me].rows).length === 0, "F8: this editor's registration is gone");
  assert.ok(m.registrations.othereditor00001, "F8: another editor's registration stays");
  assert.ok(!fs.existsSync(core.store.objectPath(storeDir, mine)), "F8: an object only this editor listed is collected");
  assert.ok(fs.existsSync(core.store.objectPath(storeDir, shared)), "F8/C7: an object another editor lists stays");
});

test("F8: dist/uninstall.js never throws: an unusable store still exits 0", (t) => {
  const dist = path.join(ROOT, "dist", "uninstall.js");
  if (!fs.existsSync(dist)) {
    t.skip("dist/uninstall.js is not built (run `npm run build`)");
    return;
  }
  const notADir = path.join(SCRATCH, "store-is-a-file");
  fs.writeFileSync(notADir, "not a directory");
  const r = runUninstall(notADir);
  assert.equal(r.status, 0, `F8: exit 0 whatever happens; stderr ${r.stderr}`);
});
