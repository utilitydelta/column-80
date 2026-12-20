// Blind oracle, session-v97 milestone M1b: the VS Code surface "Column 80: Set
// Up Models" and the first-run seam.
//
// CONTRACT. session-v97/m1-surface.md §5, §6 and "M1b amendments" B1-B8, plus
// G1-G4 (intelligence order; the offer says "smartest") (the amendments win
// over §5/§6); goal.md M1, Invariants 2, 3, 6, 8; journeys J1,
// J2, J3 where M1 can satisfy them (M1 has no managed installer, so a managed
// option's "set up" is its guide, B5). Every row names the clause it pins.
//
// WHAT THIS ORACLE READ. The contract and goal; the journeys; the PUBLIC exports
// and types of the M1a core modules (src/core/machine.ts, catalogue.ts,
// recommend.ts, setupGuide.ts) - expected values below are computed by calling
// that already-tested core, never by restating its data; FirstRunDeps and the
// registerFirstRun/runFirstRunFlow/offerModelPull signatures in
// src/vscode/firstRun.ts; the harness files test/.blind-util.cjs,
// test/.activation-stub.cjs, test/blind-v55-p3-firstrun-once.test.cjs and the
// head of test/blind-v96-p2-local-openai.test.cjs; package.json. It never read
// src/vscode/setupModels.ts or the seam's implementation.
//
// NEW NAMES ARE REACHED THROUGH NAMESPACES. The bundle re-exports whole modules
// (`export * as setup`), so a missing export is a red "not exported" row, and a
// missing MODULE is a red build row - never a crash that hides the other rows.
// The seam-unset first-run row is bundled separately so it stays meaningful
// while setupModels.ts does not exist.
//
// HERMETIC. globalThis.fetch, http(s).request/get and every child_process
// launcher are replaced by recorders before anything runs: no row dials out or
// spawns. The machines are injected ProbeMachineOptions (an RTX 5080 Linux box,
// a Windows RTX 4080, an Apple M4 Pro Mac, a Linux box with no GPU, and a Linux
// RTX 4090 on driver 560). Ollama listModels / pull / version check are injected.
//
// REVISED for B7/B8 (coordinator, 2026-12-19): §6 rows now bind the offer as
// one extra item in the first-run tier picker plus the upgrader status-bar nudge
// (registerSetupNudge); exported signatures of setupModels.ts/firstRun.ts only.
//
// Run: SKIP_LIVE=1 node --test test/blind-v97-m1b-setup-models.test.cjs

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("node:http");
const https = require("node:https");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const esbuild = require("esbuild");

// ---------------------------------------------------------------------------
// network recorders, installed before anything is bundled or loaded
// ---------------------------------------------------------------------------

const netLog = [];
const livePorts = new Set();
const isLive = (host, port) => (host === "127.0.0.1" || host === "localhost") && livePorts.has(Number(port));

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input && input.url);
  let host = "";
  let port = "";
  try {
    const u = new URL(url);
    host = u.hostname;
    port = u.port;
  } catch {
    /* recorded as-is */
  }
  netLog.push({ via: "fetch", url, host, port });
  if (isLive(host, port)) {
    return realFetch(input, init);
  }
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error(`connect ECONNREFUSED (blind-v97-m1b refused ${url})`), { code: "ECONNREFUSED" });
  throw err;
};

function requestTarget(args) {
  const a0 = args[0];
  if (typeof a0 === "string" || a0 instanceof URL) {
    try {
      const u = new URL(String(a0));
      return { url: u.href, host: u.hostname, port: u.port };
    } catch {
      return { url: String(a0), host: "", port: "" };
    }
  }
  const o = a0 || {};
  const host = String(o.hostname || o.host || "");
  return { url: `${host}:${o.port || ""}${o.path || ""}`, host, port: String(o.port || "") };
}

function refusedRequest(target) {
  const req = new EventEmitter();
  const fail = () =>
    setImmediate(() =>
      req.emit(
        "error",
        Object.assign(new Error(`connect ECONNREFUSED (blind-v97-m1b refused ${target.url})`), { code: "ECONNREFUSED" }),
      ),
    );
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
  const realRequest = mod.request;
  const realGet = mod.get;
  mod.request = (...args) => {
    const target = requestTarget(args);
    netLog.push({ via: `${modName}.request`, ...target });
    if (isLive(target.host, target.port)) return realRequest(...args);
    return refusedRequest(target);
  };
  mod.get = (...args) => {
    const target = requestTarget(args);
    netLog.push({ via: `${modName}.get`, ...target });
    if (isLive(target.host, target.port)) return realGet(...args);
    const req = refusedRequest(target);
    req.end();
    return req;
  };
}

const outsideDials = () => netLog.filter((n) => !isLive(n.host, n.port));

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "blind-v97-m1b-"));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_STORE_DIR = path.join(SCRATCH, "store-env");
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");

// ---------------------------------------------------------------------------
// package.json configuration defaults: the stub's get() is faithful to VS Code,
// where a contributed default wins over the call's fallback argument
// ---------------------------------------------------------------------------

const PKG = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const CONFIG_DEFAULTS = {};
for (const block of [].concat(PKG.contributes.configuration || [])) {
  for (const [k, v] of Object.entries(block.properties || {})) {
    if ("default" in v) CONFIG_DEFAULTS[k.replace(/^column80\./, "")] = v.default;
  }
}

// ---------------------------------------------------------------------------
// the vscode stub
// ---------------------------------------------------------------------------

// Per-process names: two runs of this file at once must not delete each other's bundles.
const RUN = `${process.pid}`;
const STUB = path.join(__dirname, `.blind-v97-m1b-${RUN}-stub.cjs`);
fs.writeFileSync(
  STUB,
  `
const DEFAULTS = ${JSON.stringify(CONFIG_DEFAULTS)};
const state = {
  config: {}, updates: [],
  messages: [], msgResponder: null,
  quickPicks: [], qpQueue: [],
  inputs: [], inputQueue: [], inputRefusals: [],
  docs: [], fileOpens: [], shown: [], fsWrites: [],
  commands: {}, executeCalls: [], terminals: [], externals: [], events: [], statusItems: [],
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
  state.quickPicks.push({ items: resolved, opts });
  const responder = state.qpQueue.shift();
  return responder ? responder(resolved, opts) : undefined;
};
const showMessage = (kind) => async (message, ...rest) => {
  let options;
  if (rest.length && rest[0] && typeof rest[0] === "object" && typeof rest[0].title !== "string") options = rest.shift();
  const actions = rest.map((a) => (typeof a === "string" ? a : a.title));
  const entry = { kind, message, actions, options };
  state.messages.push(entry);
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
          state.updates.push({ key: k, value, target });
          if (value === undefined) delete state.config[k]; else state.config[k] = value;
        },
      };
    },
    onDidChangeConfiguration: () => disposable(),
    registerTextDocumentContentProvider: () => disposable(),
    openTextDocument: async (arg) => {
      if (arg && typeof arg === "object" && !arg.scheme && ("content" in arg || "language" in arg)) {
        untitled += 1;
        const doc = {
          uri: mkUri("untitled:Untitled-" + untitled), isUntitled: true,
          languageId: arg.language || "plaintext", version: 1,
          getText: () => String(arg.content || ""),
        };
        state.docs.push({ language: arg.language, content: arg.content, doc });
        state.events.push("doc");
        return doc;
      }
      state.fileOpens.push(String(arg));
      return { uri: arg, isUntitled: false, languageId: "plaintext", version: 1, getText: () => "" };
    },
    fs: {
      writeFile: async (uri) => { state.fsWrites.push(String(uri)); },
      stat: async () => ({ type: 1 }),
      readFile: async () => new Uint8Array(),
      createDirectory: async (uri) => { state.fsWrites.push("mkdir " + String(uri)); },
    },
    get workspaceFolders() { return undefined; },
  },
  languages: {
    setTextDocumentLanguage: async (doc, lang) => { doc.languageId = lang; return doc; },
  },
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
        if (text) { state.inputRefusals.push(String(text)); return undefined; }
      }
      return value;
    },
    showTextDocument: async (doc, opts) => {
      state.shown.push({ doc, opts });
      return { document: doc, selection: undefined, revealRange() {}, setDecorations() {} };
    },
    withProgress: async (opts, task) =>
      task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => disposable() }),
    setStatusBarMessage: () => disposable(),
    createStatusBarItem: (...args) => {
      const it = {
        args, text: "", tooltip: "", command: undefined, shown: false, disposed: false,
        show() { this.shown = true; state.events.push("statusbar:show"); },
        hide() { this.shown = false; },
        dispose() { this.disposed = true; this.shown = false; },
      };
      state.statusItems.push(it);
      return it;
    },
    createTerminal: (opts) => {
      const t = { name: opts && opts.name, sent: [], show() {}, sendText(s) { this.sent.push(s); }, dispose() {} };
      state.terminals.push(t);
      return t;
    },
    get terminals() { return state.terminals; },
    tabGroups: { all: [], onDidChangeTabs: () => disposable(), close: async () => {} },
  },
  commands: {
    registerCommand: (id, fn) => { state.commands[id] = fn; return disposable(); },
    executeCommand: async (id, ...args) => {
      state.executeCalls.push({ id, args });
      if (state.commands[id]) return state.commands[id](...args);
      return undefined;
    },
    getCommands: async () => Object.keys(state.commands),
  },
  env: {
    remoteName: undefined,
    appName: "stub",
    openExternal: async (uri) => { state.externals.push(String(uri)); return true; },
    clipboard: { writeText: async () => {} },
  },
};
`,
);

// ---------------------------------------------------------------------------
// bundles (all built before child_process is replaced: esbuild needs it)
// ---------------------------------------------------------------------------

const BUILT = [STUB];
function build(tag, source) {
  const entry = path.join(__dirname, `.blind-v97-m1b-${RUN}-${tag}.entry.ts`);
  const outfile = path.join(__dirname, `.blind-v97-m1b-${RUN}-${tag}.bundle.cjs`);
  BUILT.push(entry, outfile);
  fs.writeFileSync(entry, source);
  try {
    esbuild.buildSync({
      entryPoints: [entry],
      bundle: true,
      outfile,
      format: "cjs",
      platform: "node",
      logLevel: "silent",
      alias: { vscode: STUB },
    });
    return { outfile };
  } catch (err) {
    return { error: String(err && err.message ? err.message : err) };
  }
}

// Core, for expected values (machine, recommendation, guide text).
const CORE = build(
  "core",
  `export * as machine from "../src/core/machine";
export * as recommend from "../src/core/recommend";
export * as catalogue from "../src/core/catalogue";
export * as setupGuide from "../src/core/setupGuide";
`,
);
// The old first-run module alone: the seam-unset row must not depend on M1b.
const FR = build("firstrun", `export * as firstRun from "../src/vscode/firstRun";\nexport { __state } from "vscode";\n`);
// The surface under test, with firstRun from the SAME bundle (one vscode state).
const SM = build(
  "setup",
  `export * as firstRun from "../src/vscode/firstRun";
export * as setup from "../src/vscode/setupModels";
export { __state } from "vscode";
`,
);
// For the B2/B5 RTX 5080 row only (revised 2026-12-19, awaiting ratification
// as S43): the same surface with recommend.ts's MANAGED_INSTALLER_BUILT
// rewritten to false, the technique test/blind-v97-m2c-managed.test.cjs uses.
// esbuild plugins need the async API; the call starts esbuild's service before
// child_process is replaced below.
const SM_M1_HITS = { n: 0 };
const SM_M1_ENTRY = path.join(__dirname, `.blind-v97-m1b-${RUN}-setup-m1.entry.ts`);
const SM_M1_OUT = path.join(__dirname, `.blind-v97-m1b-${RUN}-setup-m1.bundle.cjs`);
BUILT.push(SM_M1_ENTRY, SM_M1_OUT);
fs.writeFileSync(
  SM_M1_ENTRY,
  `export * as firstRun from "../src/vscode/firstRun";
export * as setup from "../src/vscode/setupModels";
export { __state } from "vscode";
`,
);
const SM_M1_P = esbuild
  .build({
    entryPoints: [SM_M1_ENTRY],
    bundle: true,
    outfile: SM_M1_OUT,
    format: "cjs",
    platform: "node",
    logLevel: "silent",
    alias: { vscode: STUB },
    plugins: [
      {
        name: "blind-v97-m1b-installer-off",
        setup(b) {
          b.onLoad({ filter: /src[\\/]core[\\/]recommend\.ts$/ }, (args) => {
            const src = fs.readFileSync(args.path, "utf8").replace(
              /(export\s+const\s+MANAGED_INSTALLER_BUILT\b[^=]*=\s*)(true|false)\b/,
              (_m, head) => {
                SM_M1_HITS.n += 1;
                return `${head}false`;
              },
            );
            return { contents: src, loader: "ts" };
          });
        },
      },
    ],
  })
  .then(() => ({ outfile: SM_M1_OUT }))
  .catch((err) => ({ error: String(err && err.message ? err.message : err) }));

let ACT;
try {
  const { bundleActivation } = require("./.activation-stub.cjs");
  ACT = bundleActivation(`blind-v97-m1b-${RUN}`);
} catch (err) {
  ACT = { error: String(err && err.message ? err.message : err) };
}

test.after(() => {
  for (const f of BUILT) fs.rmSync(f, { force: true });
  if (ACT && ACT.cleanup) ACT.cleanup();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

assert.ok(CORE.outfile, `RIG: the M1a core must bundle: ${CORE.error}`);
const core = require(CORE.outfile);

// ---------------------------------------------------------------------------
// process and file-write recorders (installed after every build)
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
    const err = Object.assign(new Error(`spawn ${cmd} ENOENT (blind-v97-m1b)`), { code: "ENOENT", errno: -2, syscall: `spawn ${cmd}` });
    child.emit("error", err);
    child.emit("close", -2, null);
  });
  return child;
}
for (const name of ["spawn", "execFile", "exec", "fork"]) {
  childProcess[name] = (cmd, ...rest) => {
    spawnLog.push({ via: name, cmd: String(cmd), args: Array.isArray(rest[0]) ? rest[0] : [] });
    const cb = rest.find((r) => typeof r === "function");
    if (cb) {
      setImmediate(() => cb(Object.assign(new Error(`spawn ${cmd} ENOENT (blind-v97-m1b)`), { code: "ENOENT" }), "", ""));
    }
    return fakeChild(cmd);
  };
}
for (const name of ["spawnSync", "execFileSync", "execSync"]) {
  childProcess[name] = (cmd, ...rest) => {
    spawnLog.push({ via: name, cmd: String(cmd), args: Array.isArray(rest[0]) ? rest[0] : [] });
    throw Object.assign(new Error(`spawn ${cmd} ENOENT (blind-v97-m1b)`), { code: "ENOENT" });
  };
}

const fileWrites = [];
let watchWrites = false;
for (const name of ["writeFileSync", "writeFile", "appendFileSync", "appendFile", "mkdirSync", "mkdir", "createWriteStream", "renameSync", "rename"]) {
  const real = fs[name];
  fs[name] = function (...args) {
    if (watchWrites) fileWrites.push({ via: name, target: String(args[0]) });
    return real.apply(this, args);
  };
}
for (const name of ["writeFile", "appendFile", "mkdir", "rename"]) {
  const real = fs.promises[name];
  fs.promises[name] = function (...args) {
    if (watchWrites) fileWrites.push({ via: `promises.${name}`, target: String(args[0]) });
    return real.apply(this, args);
  };
}

// ---------------------------------------------------------------------------
// machines
// ---------------------------------------------------------------------------

const GiB = 1024 ** 3;
const STORE = "/nonexistent/blind-v97-m1b/store";
const FULL_QUERY = "compute_cap";

/** One injected machine. The same object serves probe v2 (ProbeMachineOptions)
 *  and the old probe (ProbeHardwareOptions), whose nvidia-smi query asks for
 *  memory.total only. Every runner call is counted: B4 allows the probe and
 *  nothing else. */
function machine({ platform, arch, smi, ramGB, glibc, chip }) {
  const calls = [];
  return {
    calls,
    opts: {
      platformInfo: () => ({ platform, arch }),
      runCommand: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === "nvidia-smi") {
          if (!smi) throw Object.assign(new Error("spawn nvidia-smi ENOENT"), { code: "ENOENT" });
          const full = args.join(" ").includes(FULL_QUERY);
          return { stdout: (full ? smi : smi.split(", ")[3]) + "\n", exitCode: 0 };
        }
        if (cmd === "sysctl" && platform === "darwin") {
          if (args.includes("machdep.cpu.brand_string")) return { stdout: `${chip}\n`, exitCode: 0 };
          if (args.includes("hw.optional.arm64")) return { stdout: "1\n", exitCode: 0 };
        }
        return { stdout: "", exitCode: 1 };
      },
      totalMemBytes: () => ramGB * GiB,
      processReport: () => ({ header: glibc ? { glibcVersionRuntime: glibc } : {} }),
      freeDiskBytes: async () => 200 * GiB,
      storeDir: STORE,
    },
  };
}

const MACHINES = {
  linux5080: () => machine({ platform: "linux", arch: "x64", smi: "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303", ramGB: 63, glibc: "2.39" }),
  win4080: () => machine({ platform: "win32", arch: "x64", smi: "NVIDIA GeForce RTX 4080, 8.9, 581.57, 16376", ramGB: 64 }),
  mac48: () => machine({ platform: "darwin", arch: "arm64", smi: null, ramGB: 48, chip: "Apple M4 Pro" }),
  noGpu: () => machine({ platform: "linux", arch: "x64", smi: null, ramGB: 32, glibc: "2.39" }),
  linux4090drv560: () => machine({ platform: "linux", arch: "x64", smi: "NVIDIA GeForce RTX 4090, 8.9, 560.35.03, 24564", ramGB: 63, glibc: "2.39" }),
};

/** What the already-tested core says about a machine. */
async function expected(name) {
  const m = await core.machine.probeMachine(MACHINES[name]().opts);
  const rec = core.recommend.recommend(m);
  return { m, rec };
}

/** The guide text the surface must open for an option: renderGuide over the same
 *  machine, port 8080 and the default store dir (B7 f; COLUMN80_STORE_DIR is set
 *  for this file, so the default is that override). */
function guideCandidates(option, m) {
  const storeDir = core.machine.defaultStoreDir(m.platform, process.env, os.homedir());
  return [core.setupGuide.renderGuide({ option, machine: m, storeDir, port: 8080 })];
}

// ---------------------------------------------------------------------------
// world: one extension host (one VS Code window) per call
// ---------------------------------------------------------------------------

const SEP = -1;
const FIXED = {
  connect: "Connect to a server I started",
  ollama: "Use Ollama (the tier picker)",
  acOff: "Turn autocomplete off",
  acOn: "Turn autocomplete on",
  why: "Why are some models missing?",
};
const SET_IT_UP = "Set it up for me";
const SHOW_STEPS = "Show me the steps";
const DRIVER_SEP = "Needs a newer NVIDIA driver";
const OFFER_ACTIONS = ["Set it up", "Show options", "Not now"];
const FIRST_RUN_KEY = "column80.firstRunDone";
const OFFER_KEY = "column80.setupOfferShown";
const FIM_MODEL = "qwen2.5-coder:1.5b-base";
const MODEL_30B = "qwen3-coder:30b";

function needSetup() {
  assert.ok(SM.outfile, `B6: src/vscode/setupModels.ts must exist and bundle beside firstRun.ts. Build error: ${SM.error}`);
}

function newHost(bundle = SM) {
  if (bundle === SM) needSetup();
  delete require.cache[require.resolve(bundle.outfile)];
  const world = require(bundle.outfile);
  world.events = world.__state.events;
  netLog.length = 0;
  spawnLog.length = 0;
  fileWrites.length = 0;
  return world;
}

function need(world, name) {
  const fn = world.setup && world.setup[name];
  assert.equal(typeof fn, "function", `B6: setupModels.ts must export ${name}()`);
  return fn;
}

/** One storage file shared by every window opened on it. Writes are visible at
 *  once (the extHostMemento model; cross-window debounce is the v55 file's
 *  subject, not this one's). */
function storage(initial = {}) {
  const blob = { ...initial };
  return {
    blob,
    context: () => ({
      subscriptions: [],
      globalState: {
        get: (k, f) => (k in blob ? blob[k] : f),
        update: async (k, v) => {
          blob[k] = v;
        },
        keys: () => Object.keys(blob),
        setKeysForSync: () => {},
      },
      workspaceState: { get: (k, f) => f, update: async () => {}, keys: () => [] },
      extensionUri: { fsPath: "/ext", toString: () => "file:///ext" },
      extensionPath: "/ext",
      globalStorageUri: { fsPath: path.join(SCRATCH, "global-storage"), toString: () => `file://${SCRATCH}/global-storage` },
    }),
  };
}

const channel = () => {
  const lines = [];
  return { lines, appendLine: (l) => lines.push(String(l)), append: (l) => lines.push(String(l)), show() {}, clear() {}, dispose() {} };
};

/** Deps for the surface. `installed` is what the injected Ollama lists. */
function deps(world, probe, { installed = [FIM_MODEL, MODEL_30B], ...over } = {}) {
  const rec = { pulls: [], changed: [], tierFlows: 0, lists: 0 };
  const d = {
    probe,
    listModels: async () => {
      rec.lists += 1;
      return [...installed];
    },
    pull: async (apiBase, model, signal, onProgress) => {
      rec.pulls.push({ apiBase, model });
      world.events.push(`pull:${model}`);
      if (typeof onProgress === "function") onProgress(1, "success");
    },
    ollamaCheck: async () => ({ stdout: "ollama version is 0.40.24", exitCode: 0 }),
    fnGenModelChanged: () => {
      rec.changed.push({ ...world.__state.config });
      world.events.push("fnGenModelChanged");
    },
    runTierFlow: async () => {
      rec.tierFlows += 1;
      world.events.push("runTierFlow");
    },
    ...over,
  };
  return { d, rec };
}

// ---- responders

const pick = (world, label) => (items) => {
  const it = items.find((i) => i.label === label);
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
const dismissPick = () => undefined;
const answer = (title) => (message, actions) => (actions.includes(title) ? title : undefined);
const downloadResponder = (message, actions) => actions.find((a) => /download/i.test(a));

// ---- readers

const selectable = (items) => items.filter((i) => i.kind !== SEP);
const isSurfacePick = (q) => q.items.some((i) => i.label === FIXED.connect);
const isSetupChoice = (q) => q.items.some((i) => i.label === SET_IT_UP || i.label === SHOW_STEPS);
const surfacePicks = (world) => world.__state.quickPicks.filter(isSurfacePick);
const tierPicks = (world) => world.__state.quickPicks.filter((q) => !isSurfacePick(q) && !isSetupChoice(q));
const flowsIn = (out) => out.lines.filter((l) => l.startsWith("[carve] probe vram=")).length;
const decisionLines = (out) => out.lines.filter((l) => l.startsWith("[setup]") && !l.startsWith("[setup] machine:"));
const offers = (world) => world.__state.messages.filter((m) => m.actions.includes("Show options"));
const isFixed = (label) => Object.values(FIXED).includes(label);
const isDriverItem = (label) => / — update the driver to /.test(label);
const optionItems = (items) => selectable(items).filter((i) => !isFixed(i.label) && !isDriverItem(i.label));
const stripCurrent = (label) => label.replace(/ \(current\)$/, "");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = () => sleep(120);
async function waitFor(pred, what, budgetMs = 3000) {
  for (let i = 0; i < budgetMs / 10; i++) {
    if (pred()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function assertHermetic(world, probeCalls, what) {
  assert.deepEqual(outsideDials(), [], `B4/Invariant 3: ${what} must make zero network requests`);
  assert.deepEqual(spawnLog, [], `B4: ${what} must spawn nothing (the probe goes through the injected runner)`);
  const nonProbe = probeCalls.filter(([cmd]) => cmd !== "nvidia-smi" && cmd !== "sysctl");
  assert.deepEqual(nonProbe, [], `B4: ${what} may run only the nvidia-smi / sysctl probe through the runner`);
}

/** Open the surface through the B6 facade with a queue of QuickPick answers. */
async function runSurface(world, { machineName, config = {}, picks = [], inputs = [], msg = null, depsOver = {}, store = storage() }) {
  const runSetupModels = need(world, "runSetupModels");
  const mc = MACHINES[machineName]();
  Object.assign(world.__state.config, config);
  world.__state.qpQueue = picks.map((p) => (typeof p === "function" ? p : pick(world, p)));
  world.__state.inputQueue = inputs.slice();
  world.__state.msgResponder = msg;
  const out = channel();
  const { d, rec } = deps(world, mc.opts, depsOver);
  watchWrites = true;
  try {
    await runSetupModels(store.context(), out, d);
    await settle();
  } finally {
    watchWrites = false;
  }
  return { out, rec, mc, st: world.__state };
}

// ===========================================================================
// §5: registration
// ===========================================================================

test("§5: package.json contributes column80.setUpModels, shown as \"Column 80: Set Up Models\"; Select Hardware Tier stays", () => {
  const cmds = PKG.contributes.commands;
  const setUp = cmds.find((c) => c.command === "column80.setUpModels");
  assert.ok(setUp, "§5: package.json must contribute the command column80.setUpModels");
  const shown = setUp.category ? `${setUp.category}: ${setUp.title}` : setUp.title;
  assert.equal(shown, "Column 80: Set Up Models", "§5: the palette title is exactly \"Column 80: Set Up Models\"");
  assert.ok(
    cmds.some((c) => c.command === "column80.selectHardwareTier"),
    "§5: column80.selectHardwareTier stays contributed",
  );
});

test("§5/B6: registerSetupModels registers column80.setUpModels, and running it shows the Set Up Models QuickPick", async () => {
  const world = newHost();
  const registerSetupModels = need(world, "registerSetupModels");
  const mc = MACHINES.linux5080();
  const out = channel();
  const ctx = storage().context();
  registerSetupModels(ctx, out, deps(world, mc.opts).d);
  const cmd = world.__state.commands["column80.setUpModels"];
  assert.equal(typeof cmd, "function", "B6: registerSetupModels registers column80.setUpModels");
  await cmd();
  await settle();
  assert.equal(surfacePicks(world).length, 1, "§5: the command opens the decision QuickPick once");
  assertHermetic(world, mc.calls, "opening Set Up Models");
});

test("§5: production activation registers column80.setUpModels AND column80.selectHardwareTier", async () => {
  assert.ok(ACT && ACT.mod, `RIG: the extension must bundle against the shared activation stub: ${ACT && ACT.error}`);
  const { activate, __state } = ACT.mod;
  __state.commands = {};
  const blob = { [FIRST_RUN_KEY]: true, [OFFER_KEY]: true }; // nothing may ask automatically in this row
  const context = {
    subscriptions: [],
    globalState: { get: (k, f) => (k in blob ? blob[k] : f), update: async (k, v) => (blob[k] = v), keys: () => Object.keys(blob), setKeysForSync() {} },
    workspaceState: { get: (k, f) => f, update: async () => {}, keys: () => [] },
    extensionUri: { fsPath: "/ext", toString: () => "file:///ext" },
    extensionPath: "/ext",
    globalStorageUri: { fsPath: path.join(SCRATCH, "act-storage"), toString: () => `file://${SCRATCH}/act-storage` },
  };
  await activate(context);
  await settle();
  const registered = Object.keys(__state.commands);
  assert.ok(registered.includes("column80.setUpModels"), `§5: activation registers column80.setUpModels. Registered: ${registered.join(", ")}`);
  assert.ok(registered.includes("column80.selectHardwareTier"), "§5: column80.selectHardwareTier stays registered");
});

// ===========================================================================
// §5/B6: QuickPick contents per machine
// ===========================================================================

test("§5/J1/J2 RTX 5080 Linux: summary separator, options in recommend() order with exact labels, the J2 pair first, fixed items once", async () => {
  const { rec } = await expected("linux5080");
  assert.ok(rec.j2, "RIG (G worked example a): the 5080's leading row has a J2 pair");
  assert.equal(rec.options[0].row.id, "qwen38-27b-dflash2-16gb", "RIG (G1/G2): Qwen3.8 leads on the 5080 (smartest not awaiting a live check)");

  const world = newHost();
  const { mc } = await runSurface(world, { machineName: "linux5080", picks: [dismissPick] });
  const qp = surfacePicks(world);
  assert.equal(qp.length, 1, "§5: one decision QuickPick");
  const items = qp[0].items;

  assert.equal(items[0].kind, SEP, "§5: the first item is the non-selectable summary separator");
  const firstOption = items.findIndex((i) => i.kind !== SEP);
  const headers = items.slice(0, firstOption).map((i) => [i.label, i.description, i.detail].join(" "));
  assert.ok(
    headers.some((h) => h.includes(rec.summary)),
    `§5: the summary separator carries the machine line "${rec.summary}"; got ${JSON.stringify(headers)}`,
  );

  const labels = optionItems(items).map((i) => i.label);
  assert.deepEqual(labels, rec.options.map((o) => o.label), "§5/B6: option items are Option.label, in recommend() order (best first)");
  assert.equal(labels[0], rec.j2.without.label, "J2: the option without autocomplete comes first");
  assert.equal(labels[1], rec.j2.with.label, "J2: the autocomplete option is the second item, shown as its own pick");
  assert.ok(labels[0].includes(`${rec.j2.without.tokS} tok/s, no autocomplete`), `J2: the pair is stated in the developer's terms (speed, autocomplete); got ${labels[0]}`);
  assert.ok(labels[1].includes(`+ autocomplete — ${rec.j2.with.tokS} tok/s`), `J2: the with-autocomplete price is visible; got ${labels[1]}`);
  assert.ok(!labels.some((l) => l.endsWith("(current)")), "B6: the default Ollama tier matches no row, so nothing is marked current");

  const sel = selectable(items).map((i) => i.label);
  for (const fixed of [FIXED.connect, FIXED.ollama, FIXED.acOff, FIXED.why]) {
    assert.equal(sel.filter((l) => l === fixed).length, 1, `B6: "${fixed}" appears exactly once`);
  }
  assert.ok(!sel.includes(FIXED.acOn), "B3: with fimMode on, the toggle reads \"Turn autocomplete off\"");
  assert.ok(sel.indexOf(FIXED.connect) > sel.indexOf(labels[labels.length - 1]), "§5: the fixed items follow the options");
  assert.ok(!items.some((i) => i.label === DRIVER_SEP), "B1: no driver-fixable exclusion on this machine, so no driver group");
  assert.equal(sel.length, rec.options.length + 4, "B1: nothing about excluded rows is listed beyond \"Why are some models missing?\"");
  assertHermetic(world, mc.calls, "browsing the options");
});

test("§5/G Windows RTX 4080: Basalt is absent (compute 8.9), Qwen3.8 leads with its J2 pair, labels match recommend()", async () => {
  const { rec } = await expected("win4080");
  assert.equal(rec.options[0].row.id, "qwen38-27b-dflash2-16gb", "RIG (G, worked example b): Qwen3.8 leads on a 4080");
  const world = newHost();
  await runSurface(world, { machineName: "win4080", picks: [dismissPick] });
  const labels = optionItems(surfacePicks(world)[0].items).map((i) => i.label);
  assert.deepEqual(labels, rec.options.map((o) => o.label), "§5: Windows options in recommend() order");
  assert.ok(!labels.some((l) => /Basalt/.test(l)), "worked example (b): Basalt is not offered on compute 8.9");
  assert.equal(labels[0], rec.j2.without.label, "J2 pair leads on the 4080 too");
});

test("B6 (current): on the Mac, the Ollama row whose ollamaTag is column80.fnGenModel is marked \" (current)\" - and only it", async () => {
  const { rec } = await expected("mac48");
  const current = rec.options.find((o) => o.row.id === "mac-gemma4-26b-24gb");
  assert.ok(current, "RIG: the 48 GB Mac is offered the Gemma 4 26B MLX row");
  const world = newHost();
  await runSurface(world, { machineName: "mac48", config: { fnGenModel: current.row.ollamaTag }, picks: [dismissPick] });
  const labels = optionItems(surfacePicks(world)[0].items).map((i) => i.label);
  assert.deepEqual(
    labels,
    rec.options.map((o) => (o === current ? `${o.label} (current)` : o.label)),
    "B6: the current configuration's option label gains \" (current)\"; every other label is Option.label verbatim",
  );
});

test("B6 (current): fnGenProvider local-openai matches no row, even when fnGenModel happens to equal a row's tag", async () => {
  const { rec } = await expected("mac48");
  const world = newHost();
  await runSurface(world, {
    machineName: "mac48",
    config: { fnGenProvider: "local-openai", localApiBase: "http://127.0.0.1:8080/v1", fnGenModel: rec.options[0].row.ollamaTag },
    picks: [dismissPick],
  });
  const labels = optionItems(surfacePicks(world)[0].items).map((i) => i.label);
  assert.deepEqual(labels, rec.options.map((o) => o.label), "B6: a connected local server is not any catalogue row; nothing is marked");
});

test("B6 (current): the 5080 on local-openai marks nothing", async () => {
  const world = newHost();
  await runSurface(world, {
    machineName: "linux5080",
    config: { fnGenProvider: "local-openai", localApiBase: "http://127.0.0.1:8080/v1" },
    picks: [dismissPick],
  });
  const labels = optionItems(surfacePicks(world)[0].items).map((i) => i.label);
  assert.ok(labels.length > 0, "the 5080 has options");
  assert.ok(!labels.some((l) => l.includes("(current)")), "B6: no row matches a connected server");
});

test("§5 no-GPU Linux: no options, the fixed items and \"Why are some models missing?\" are still there", async () => {
  const { rec } = await expected("noGpu");
  assert.equal(rec.options.length, 0, "RIG (worked example f): no NVIDIA rows on a box without a GPU");
  const world = newHost();
  const { mc } = await runSurface(world, { machineName: "noGpu", picks: [dismissPick] });
  const qp = surfacePicks(world);
  assert.equal(qp.length, 1, "§5: the surface still opens on a machine with no option, so J3's other changes stay reachable");
  const items = qp[0].items;
  assert.deepEqual(optionItems(items), [], "no option items");
  const sel = selectable(items).map((i) => i.label);
  for (const fixed of [FIXED.connect, FIXED.ollama, FIXED.acOff, FIXED.why]) {
    assert.ok(sel.includes(fixed), `B6: "${fixed}" is offered`);
  }
  assertHermetic(world, mc.calls, "Set Up Models on a no-GPU box");
});

/** B1: rows excluded on the real machine that a driver update alone would admit. */
async function driverOnly(name) {
  const { m, rec } = await expected(name);
  const bumped = { ...m, gpu: { ...m.gpu, driverVersion: "999.0" } };
  const fixed = core.recommend.recommend(bumped);
  const excludedIds = new Set(rec.excluded.map((e) => e.rowId));
  const rows = [];
  const seen = new Set();
  for (const o of fixed.options) {
    if (excludedIds.has(o.row.id) && !seen.has(o.row.id)) {
      seen.add(o.row.id);
      rows.push({ row: o.row, option: o });
    }
  }
  return { m, rec, rows };
}

// B7 (g): the machine's full driver version string.
const driverLabels = (row, m) => [`${row.name} — update the driver to ${row.gates.minDriver}+ (this machine has ${m.gpu.driverVersion})`];

test("B1 driver 560 RTX 4090: driver-only exclusions are listed under \"Needs a newer NVIDIA driver\"; rows that also fail VRAM or compute are not", async () => {
  const { m, rec, rows } = await driverOnly("linux4090drv560");
  assert.deepEqual(
    rows.map((r) => r.row.id).sort(),
    ["gemma4-26b-mtp-24gb", "qwen38-27b-q4kxl-dflash2-24gb"],
    "RIG: on a 24 GB card at driver 560 exactly the two 24 GB rows are held back by the driver alone",
  );
  const world = newHost();
  const { mc } = await runSurface(world, { machineName: "linux4090drv560", picks: [dismissPick] });
  const items = surfacePicks(world)[0].items;
  const sepAt = items.findIndex((i) => i.kind === SEP && i.label === DRIVER_SEP);
  assert.ok(sepAt >= 0, `B1: a separator labelled exactly "${DRIVER_SEP}"`);

  const driverItems = items.filter((i) => i.kind !== SEP && isDriverItem(i.label));
  assert.equal(driverItems.length, rows.length, `B1: one item per driver-only row; got ${JSON.stringify(driverItems.map((i) => i.label))}`);
  for (const { row } of rows) {
    const ok = driverLabels(row, m);
    const at = items.findIndex((i) => ok.includes(i.label));
    assert.ok(at >= 0, `B1: "${ok[0]}" is listed; got ${JSON.stringify(items.map((i) => i.label))}`);
    assert.ok(at > sepAt, "B1: the driver item sits under the \"Needs a newer NVIDIA driver\" separator");
  }
  assert.deepEqual(optionItems(items), [], "no row passes every gate on this machine, so there are no option items");
  const sel = selectable(items).map((i) => i.label);
  assert.equal(
    sel.length,
    rows.length + 4,
    `B1: nothing else about excluded rows is listed (16 GB, 12 GB, 8 GB, 32 GB and Basalt rows fail more than the driver); got ${JSON.stringify(sel)}`,
  );
  assert.ok(sel.includes(FIXED.why), "B1: \"Why are some models missing?\" is offered");
  assert.ok(rec.excluded.length > rows.length, "RIG: there are excluded rows that must NOT appear as driver items");
  assertHermetic(world, mc.calls, "browsing a driver-gated machine");
});

test("B1/J1: picking a driver item opens renderGuide for that row's option; its text names the driver floor and this machine's driver", async () => {
  const { m, rows } = await driverOnly("linux4090drv560");
  const target = rows.find((r) => r.row.id === "gemma4-26b-mtp-24gb");
  const labels = driverLabels(target.row, m);
  const world = newHost();
  const { mc, st, out } = await runSurface(world, {
    machineName: "linux4090drv560",
    picks: [pickWhere(world, labels[0], (i) => labels.includes(i.label))],
  });
  assert.equal(st.docs.length, 1, "B1/B2: exactly one guide tab is opened");
  const doc = st.docs[0];
  assert.equal(doc.language, "markdown", "B2: the guide is an untitled markdown document");
  assert.equal(
    doc.content,
    guideCandidates(target.option, m)[0],
    "B1: the tab's content is renderGuide({ option for that row, machine }) verbatim",
  );
  assert.ok(doc.content.includes(target.row.gates.minDriver), "B1/J1: the guide names the driver floor");
  assert.ok(doc.content.includes(m.gpu.driverVersion), "B1/J1: and this machine's driver version");
  assert.equal(st.shown.length, 1, "B2: the guide is shown with showTextDocument");
  assert.equal(st.shown[0].doc, doc.doc, "B2: the document shown is the one opened");
  assert.ok(!st.quickPicks.some(isSetupChoice), "B5: a guide item never asks \"Set it up for me\"");
  assert.ok(decisionLines(out).length > 0, "Invariant 8: the pick writes a [setup] line");
  assert.deepEqual(fileWrites, [], "B2: the extension writes no file");
  assertHermetic(world, mc.calls, "opening a guide");
});

test("B1: \"Why are some models missing?\" opens a markdown tab that lists every Exclusion.reason", async () => {
  for (const name of ["linux5080", "noGpu"]) {
    const { rec } = await expected(name);
    assert.ok(rec.excluded.length > 0, `RIG: ${name} has exclusions`);
    const world = newHost();
    const { st, mc, out } = await runSurface(world, { machineName: name, picks: [FIXED.why] });
    assert.equal(st.docs.length, 1, `B1 (${name}): one tab`);
    assert.equal(st.docs[0].language, "markdown", `B1/B2 (${name}): markdown, untitled`);
    for (const e of rec.excluded) {
      const reason = e.reason.replace(/\.$/, "");
      assert.ok(st.docs[0].content.includes(reason), `B1 (${name}): the tab lists "${reason}"`);
    }
    assert.equal(st.shown.length, 1, `B2 (${name}): shown with showTextDocument`);
    assert.ok(decisionLines(out).length > 0, `Invariant 8 (${name}): a [setup] line`);
    assert.deepEqual(fileWrites, [], `B2 (${name}): no file written`);
    assertHermetic(world, mc.calls, `the exclusion tab on ${name}`);
  }
});

// ===========================================================================
// B2/B5: a managed option opens its guide; no set-up pick in M1
// ===========================================================================

// B5 is an M1-only rule: "managed rows go straight to the guide in M1", i.e.
// while MANAGED_INSTALLER_BUILT is false. M2c flips the flag to true (goal.md
// M2), so this row now runs against a variant bundle that forces it false;
// every assertion is unchanged. The flag-true behaviour on linux-x64 is pinned
// by test/blind-v97-m2c-managed.test.cjs (F3 rows). Revised 2026-12-19,
// awaiting ratification as S43.
test("B2/B5 RTX 5080: every managed option opens an untitled markdown tab equal to renderGuide, with no \"Set it up for me\" step", async () => {
  const SM_M1 = await SM_M1_P;
  assert.ok(SM_M1.outfile, `B6: src/vscode/setupModels.ts must bundle with MANAGED_INSTALLER_BUILT forced false. Build error: ${SM_M1.error}`);
  assert.equal(SM_M1_HITS.n, 1, "RIG (S43): recommend.ts declares `export const MANAGED_INSTALLER_BUILT = true|false` once; the variant forces it false");
  const { m, rec } = await expected("linux5080");
  for (const option of rec.options) {
    assert.notEqual(option.row.runtime, "ollama", "RIG: every 5080 option is a managed row");
    const world = newHost(SM_M1);
    const { st, mc, out, rec: r } = await runSurface(world, { machineName: "linux5080", picks: [option.label] });
    assert.ok(
      !st.quickPicks.some(isSetupChoice),
      `B5: "${option.label}" goes straight to its guide (MANAGED_INSTALLER_BUILT = false), even though setUp is "${option.setUp}"`,
    );
    assert.equal(st.docs.length, 1, `B2: one guide tab for "${option.label}"`);
    assert.equal(st.docs[0].language, "markdown", "B2: language markdown");
    assert.equal(
    st.docs[0].content,
    guideCandidates(option, m)[0],
    `B2/§5: the tab for "${option.label}" is renderGuide for that option on this machine`,
    );
    assert.equal(st.shown.length, 1, "B2: shown with showTextDocument");
    assert.deepEqual(st.fileOpens, [], "B2: opened from content, not from a file");
    assert.deepEqual(fileWrites, [], "B2: the extension writes no file");
    assert.deepEqual(st.fsWrites, [], "B2: nor through workspace.fs");
    assert.equal(r.pulls.length, 0, "Invariant 3: a guide downloads nothing");
    assert.ok(decisionLines(out).length > 0, `Invariant 8: picking "${option.label}" writes a [setup] line`);
    assertHermetic(world, mc.calls, "opening a managed guide");
  }
});

// REVISED 2026-12-20 under S44 (docs/supersessions.md, ratified by the human):
// Windows managed rows are automatic, so the guide is reached through "Show me
// the steps". The guide's content, the point of this row, is pinned unchanged.
test("B2/Invariant 6 Windows (S44): \"Show me the steps\" on the managed option is renderGuide for Windows (with the Sysmem Fallback step)", async () => {
  const { m, rec } = await expected("win4080");
  const option = rec.j2.with;
  assert.equal(option.setUp, "automatic", "RIG (worked example c, as superseded by S44): Windows managed rows are automatic");
  const world = newHost();
  const { st, mc } = await runSurface(world, { machineName: "win4080", picks: [option.label, SHOW_STEPS] });
  assert.ok(st.quickPicks.some(isSetupChoice), "S44: a managed row on Windows offers the set-up choice");
  assert.equal(st.docs.length, 1, "one guide tab");
  assert.equal(
    st.docs[0].content,
    guideCandidates(option, m)[0],
    "B2: renderGuide verbatim");
  assert.match(st.docs[0].content, /Sysmem Fallback/, "§4: the Windows guide carries the Sysmem Fallback step");
  assertHermetic(world, mc.calls, "a Windows guide");
});

// ===========================================================================
// Ollama rows (the Mac): Set it up for me / Show me the steps
// ===========================================================================

async function macLeading() {
  const { m, rec } = await expected("mac48");
  const option = rec.options[0];
  assert.equal(option.row.runtime, "ollama", "RIG (worked example g): Mac options are Ollama rows");
  assert.equal(option.setUp, "automatic", "RIG: Ollama rows are automatic");
  return { m, rec, option };
}

test("B5/§5: picking an Ollama row asks exactly \"Set it up for me\" / \"Show me the steps\", and nothing is pulled while it asks", async () => {
  const { option } = await macLeading();
  const world = newHost();
  let seen;
  let pullsWhileAsking = -1;
  const { st, rec } = await runSurface(world, {
    machineName: "mac48",
    picks: [
      option.label,
      (items) => {
        seen = items;
        pullsWhileAsking = world.events.filter((e) => e.startsWith("pull:")).length;
        return undefined;
      },
    ],
  });
  assert.ok(seen, "§5: a second QuickPick follows the Ollama option");
  assert.deepEqual(
    selectable(seen).map((i) => i.label).sort(),
    [SET_IT_UP, SHOW_STEPS].sort(),
    "B5/B6: exactly two items, labelled \"Set it up for me\" and \"Show me the steps\"",
  );
  assert.equal(pullsWhileAsking, 0, "Invariant 3: nothing downloads before the click");
  assert.equal(rec.pulls.length, 0, "dismissing the set-up pick downloads nothing");
  assert.equal(st.docs.length, 0, "and opens no guide");
  assert.deepEqual(
    st.updates.filter((u) => ["fnGenModel", "fnGenProvider", "localApiBase", "fimMode"].includes(u.key)),
    [],
    "dismissing writes no setting",
  );
});

test("§5/J1: \"Set it up for me\" on an Ollama row reaches the injected pull exactly once, after the click, then writes fnGenModel and calls fnGenModelChanged", async () => {
  const { option } = await macLeading();
  const world = newHost();
  const { st, rec, mc, out } = await runSurface(world, {
    machineName: "mac48",
    picks: [option.label, SET_IT_UP],
    msg: downloadResponder,
    depsOver: { installed: [FIM_MODEL] },
  });
  assert.deepEqual(rec.pulls.map((p) => p.model), [option.row.ollamaTag], "§5: exactly one pull, of the row's ollamaTag");
  const clickAt = world.events.indexOf(`pick:${SET_IT_UP}`);
  const pullAt = world.events.indexOf(`pull:${option.row.ollamaTag}`);
  assert.ok(clickAt >= 0 && pullAt > clickAt, `Invariant 3: the pull follows the "Set it up for me" click; timeline ${JSON.stringify(world.events)}`);
  assert.equal(st.config.fnGenModel, option.row.ollamaTag, "§5: then the fn-gen model setting names the row's tag");
  assert.ok(rec.changed.length >= 1, "B6: fnGenModelChanged is called");
  assert.equal(rec.changed[rec.changed.length - 1].fnGenModel, option.row.ollamaTag, "fnGenModelChanged's last call sees the written model");
  assert.ok(decisionLines(out).length > 0, "Invariant 8: a [setup] line");
  assertHermetic(world, mc.calls, "an Ollama set-up (pull injected)");
});

test("§5/Invariant 3: declining the download after \"Set it up for me\" pulls nothing and leaves fnGenModel alone", async () => {
  const { option } = await macLeading();
  const world = newHost();
  const { st, rec } = await runSurface(world, {
    machineName: "mac48",
    picks: [option.label, SET_IT_UP],
    msg: () => undefined,
    depsOver: { installed: [FIM_MODEL] },
  });
  assert.equal(rec.pulls.length, 0, "Invariant 3: a declined download is no download");
  assert.ok(!("fnGenModel" in st.config), "a model that did not land is not written as the fn-gen model");
});

test("§5 (tag already pulled): \"Set it up for me\" downloads nothing and switches fnGenModel to the row's tag", async () => {
  const { option } = await macLeading();
  const world = newHost();
  const { st, rec } = await runSurface(world, {
    machineName: "mac48",
    picks: [option.label, SET_IT_UP],
    msg: downloadResponder,
    depsOver: { installed: [FIM_MODEL, option.row.ollamaTag] },
  });
  assert.equal(rec.pulls.length, 0, "B6 listModels: a tag already present is not pulled again");
  assert.equal(st.config.fnGenModel, option.row.ollamaTag, "the setting still moves to the row");
  assert.ok(rec.changed.length >= 1, "and fnGenModelChanged is called");
});

test("B7 (d)/J3: \"Set it up for me\" on an Ollama row moves a local-openai user back to Ollama", async () => {
  const { option } = await macLeading();
  const world = newHost();
  const { st } = await runSurface(world, {
    machineName: "mac48",
    config: { fnGenProvider: "local-openai", localApiBase: "http://127.0.0.1:8080/v1" },
    picks: [option.label, SET_IT_UP],
    msg: downloadResponder,
    depsOver: { installed: [FIM_MODEL, option.row.ollamaTag] },
  });
  assert.equal(st.config.fnGenModel, option.row.ollamaTag, "the Ollama tag is written");
  assert.equal(st.config.fnGenProvider, "ollama", "B7 (d)/J3: fnGenProvider is set back to \"ollama\"");
});

test("§5/B2: \"Show me the steps\" on an Ollama row opens renderGuide for it and downloads nothing", async () => {
  const { m, option } = await macLeading();
  const world = newHost();
  const { st, rec, mc } = await runSurface(world, { machineName: "mac48", picks: [option.label, SHOW_STEPS] });
  assert.equal(st.docs.length, 1, "one guide tab");
  assert.equal(st.docs[0].language, "markdown", "B2: markdown");
  assert.equal(
    st.docs[0].content,
    guideCandidates(option, m)[0],
    "B2: renderGuide verbatim");
  assert.equal(rec.pulls.length, 0, "Invariant 3: the steps download nothing");
  assert.ok(!("fnGenModel" in st.config), "and change no setting");
  assert.deepEqual(fileWrites, [], "B2: no file written");
  assertHermetic(world, mc.calls, "an Ollama guide");
});

// ===========================================================================
// Connect to a server I started
// ===========================================================================

async function loopbackServer() {
  const server = http.createServer((req, res) => {
    if (/\/models$/.test(req.url)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "gemma4-26b", object: "model" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  livePorts.add(port);
  return {
    base: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise((r) => {
        livePorts.delete(port);
        server.close(r);
      }),
  };
}

test("§5 Connect: the box suggests http://127.0.0.1:8080/v1; a loopback URL writes local-openai + localApiBase, then calls fnGenModelChanged", async (t) => {
  const srv = await loopbackServer();
  t.after(srv.close);
  const world = newHost();
  const { st, rec, mc, out } = await runSurface(world, {
    machineName: "linux5080",
    picks: [FIXED.connect],
    inputs: [srv.base],
  });
  assert.equal(st.inputs.length, 1, "§5: one input box");
  assert.equal(st.inputs[0].value, "http://127.0.0.1:8080/v1", "§5: the default base URL is http://127.0.0.1:8080/v1");
  assert.equal(st.config.fnGenProvider, "local-openai", "§5: fnGenProvider = \"local-openai\"");
  assert.equal(st.config.localApiBase, srv.base, "§5: localApiBase = the URL given");
  assert.ok(rec.changed.length >= 1, "§5: fnGenModelChanged is called");
  assert.equal(rec.changed[0].fnGenProvider, "local-openai", "§5: fnGenModelChanged runs after the provider is written");
  assert.equal(rec.changed[0].localApiBase, srv.base, "§5: and after localApiBase is written");
  assert.equal(rec.pulls.length, 0, "Connect downloads nothing");
  assert.ok(decisionLines(out).length > 0, "Invariant 8: a [setup] line");
  assertHermetic(world, mc.calls, "Connect to a loopback server");
});

for (const url of ["http://192.168.1.20:8080/v1", "https://api.example.invalid/v1", "http://127.0.0.1.example.invalid:8080/v1"]) {
  test(`§5/Invariant 4 Connect: non-loopback ${url} is refused with a loopback sentence and writes nothing`, async () => {
    const world = newHost();
    const { st, rec } = await runSurface(world, {
      machineName: "linux5080",
      picks: [FIXED.connect],
      inputs: [url, undefined],
    });
    const refusals = [...st.inputRefusals, ...st.messages.map((m) => m.message)];
    assert.ok(
      refusals.some((r) => /loopback/i.test(r)),
      `B7 (e): the refusal reuses the v96 wording, which says loopback; shown ${JSON.stringify(refusals)}`,
    );
    assert.ok(!("fnGenProvider" in st.config), "§5: fnGenProvider is not written");
    assert.ok(!("localApiBase" in st.config), "§5: localApiBase is not written");
    assert.equal(rec.changed.length, 0, "fnGenModelChanged is not called for a refused URL");
    assert.deepEqual(outsideDials(), [], "Invariant 4: a refused URL is never dialled");
  });
}

test("§5 Connect: dismissing the input box writes nothing", async () => {
  const world = newHost();
  const { st, rec } = await runSurface(world, { machineName: "linux5080", picks: [FIXED.connect], inputs: [undefined] });
  assert.deepEqual(st.updates, [], "a dismissed Connect writes no setting");
  assert.equal(rec.changed.length, 0, "and calls no fnGenModelChanged");
});

// ===========================================================================
// B3: Turn autocomplete off/on
// ===========================================================================

test("B3: with fimMode on, \"Turn autocomplete off\" writes fimMode \"off\" at Global scope and logs [setup] autocomplete off", async () => {
  const world = newHost();
  const { st, out, mc } = await runSurface(world, { machineName: "linux5080", picks: [FIXED.acOff] });
  const writes = st.updates.filter((u) => u.key === "fimMode");
  assert.equal(writes.length, 1, "B3: one fimMode write");
  assert.equal(writes[0].value, "off", "B3: flips to off");
  assert.ok(writes[0].target === 1 || writes[0].target === true, `B3: Global scope (ConfigurationTarget.Global); got ${writes[0].target}`);
  assert.ok(out.lines.some((l) => /^\[setup\] autocomplete off\b/.test(l)), `B3: a "[setup] autocomplete off" line; got ${JSON.stringify(out.lines)}`);
  assertHermetic(world, mc.calls, "the autocomplete toggle");
});

test("B3: with fimMode off the label reads \"Turn autocomplete on\", and picking it writes \"on\" at Global scope", async () => {
  const world = newHost();
  const { st, out } = await runSurface(world, { machineName: "linux5080", config: { fimMode: "off" }, picks: [FIXED.acOn] });
  const sel = selectable(surfacePicks(world)[0].items).map((i) => i.label);
  assert.ok(!sel.includes(FIXED.acOff), "B3: the label reflects the current value (off -> offer on)");
  const writes = st.updates.filter((u) => u.key === "fimMode");
  assert.equal(writes.length, 1, "B3: one fimMode write");
  assert.equal(writes[0].value, "on", "B3: flips to on");
  assert.ok(writes[0].target === 1 || writes[0].target === true, "B3: Global scope");
  assert.ok(out.lines.some((l) => /^\[setup\] autocomplete on\b/.test(l)), "B3: a \"[setup] autocomplete on\" line");
});

// ===========================================================================
// Use Ollama (the tier picker)
// ===========================================================================

test("§5/B6: \"Use Ollama (the tier picker)\" runs the injected runTierFlow once and downloads nothing", async () => {
  const world = newHost();
  const { rec, out, mc } = await runSurface(world, { machineName: "linux5080", picks: [FIXED.ollama] });
  assert.equal(rec.tierFlows, 1, "B6: runTierFlow is called exactly once");
  assert.equal(rec.pulls.length, 0, "nothing is pulled by choosing the tier picker");
  assert.ok(decisionLines(out).length > 0, "Invariant 8: a [setup] line");
  assertHermetic(world, mc.calls, "Use Ollama");
});

test("B4: opening Set Up Models and dismissing it writes nothing, opens nothing, dials nothing", async () => {
  const world = newHost();
  const { st, rec, mc } = await runSurface(world, { machineName: "linux5080", picks: [dismissPick] });
  assert.deepEqual(st.updates, [], "no setting written");
  assert.deepEqual(st.docs, [], "no tab opened");
  assert.equal(rec.pulls.length, 0, "no pull");
  assert.equal(rec.tierFlows, 0, "no tier flow");
  assertHermetic(world, mc.calls, "a dismissed Set Up Models");
});

// ===========================================================================
// §6 as superseded by B7/B8: the offer rides inside the one first-run ask
// ===========================================================================
//
// Production wiring per B8: registerSetupModels; registerFirstRun with
// `managedOffer: makeManagedOffer(...)` (whatever shape makeManagedOffer now
// returns, it is handed to the tier flow through that seam); registerSetupNudge
// for upgraders. Every "today" comparison is DIFFERENTIAL: the same machine,
// configuration and pick run through the seam-unset first run in the separate
// firstRun-only bundle, and the seam-set run must match it except for the one
// extra item.

// G4: the offer says "smartest" (every place that said "fastest models").
const ROCKET = "$(rocket) Set up the smartest models for this machine";
const OFFER_SENTENCE_5080 = /^Column 80 found (an? )?(NVIDIA )?(GeForce )?RTX 5080\. Set up the smartest models for it\?$/;
const tooltipText = (it) => (typeof it.tooltip === "string" ? it.tooltip : (it.tooltip && it.tooltip.value) || "");
const nudges = (world) => world.__state.statusItems.filter((i) => i.shown && /Set up the (smartest|fastest) models/.test(tooltipText(i) + " " + i.text));
const toasts = (world) => world.__state.messages.filter((m) => /Set up the (smartest|fastest) models/.test(m.message) || m.actions.includes("Show options"));
const rocketItems = (world) => world.__state.quickPicks.flatMap((q) => q.items.filter((i) => i.label === ROCKET));
const notSetup = (lines) => lines.filter((l) => !l.startsWith("[setup]"));

/** The seam-unset first run on the same inputs: what "exactly as today" means. */
async function baseline(machineName, { config = {}, picks = [] } = {}) {
  assert.ok(FR.outfile, `RIG: firstRun.ts bundles: ${FR.error}`);
  const world = newHost(FR);
  const mc = MACHINES[machineName]();
  const store = storage();
  const out = channel();
  Object.assign(world.__state.config, config);
  world.__state.qpQueue = picks.slice();
  const { d } = deps(world, mc.opts);
  delete d.runTierFlow;
  world.firstRun.registerFirstRun(store.context(), out, d);
  await waitFor(() => world.__state.quickPicks.length > 0 || flowsIn(out) > 0, "the seam-unset first run");
  await settle();
  return { world, out, store };
}

/** One activation of one window, wired the way B8 says production wires it. */
function activateWindow(world, ctx, out, mc, { nudge = true, nudgeFirst = false, over = {} } = {}) {
  const { d, rec } = deps(world, mc.opts, over);
  need(world, "registerSetupModels")(ctx, out, d);
  const managedOffer = need(world, "makeManagedOffer")(ctx, out, d);
  assert.notEqual(managedOffer, undefined, "B8: makeManagedOffer supplies the seam value");
  const registerSetupNudge = nudge ? need(world, "registerSetupNudge") : null;
  if (nudgeFirst && nudge) registerSetupNudge(ctx, out, d);
  world.firstRun.registerFirstRun(ctx, out, { ...d, managedOffer });
  if (!nudgeFirst && nudge) registerSetupNudge(ctx, out, d);
  return rec;
}

async function firstRunOn(machineName, picks = [], opts = {}) {
  const world = newHost();
  const mc = MACHINES[machineName]();
  const store = opts.store || storage(opts.blob || {});
  const out = channel();
  Object.assign(world.__state.config, opts.config || {});
  world.__state.msgResponder = opts.msg || null;
  world.__state.qpQueue = picks.map((p) => (p === FIRST_TIER ? firstTier(world) : typeof p === "function" ? p : pick(world, p)));
  const rec = activateWindow(world, store.context(), out, mc, opts);
  return { world, mc, store, out, rec };
}

const FIRST_TIER = Symbol("first tier");
const firstTier = (world) => pickWhere(world, "the first tier", (i) => i.kind !== SEP && i.label !== ROCKET);

test("§6/Invariant 2: with managedOffer unset, registerFirstRun is today's flow - one tier picker, no extra item, no toast", async () => {
  const { world, out, store } = await baseline("linux5080");
  assert.equal(flowsIn(out), 1, "§6: exactly one old flow");
  assert.equal(world.__state.quickPicks.length, 1, "§6: one tier picker");
  assert.equal(rocketItems(world).length, 0, "B8: seam unset, no extra item");
  assert.equal(toasts(world).length, 0, "no offer toast");
  assert.equal(store.blob[FIRST_RUN_KEY], true, "§6: the key is marked done");
});

test("B8 RTX 5080 first run: the one ask is the tier picker with the rocket item FIRST (leading option, machine summary); no toast; dismissal is the ask", async () => {
  const { rec: exp } = await expected("linux5080");
  const base = await baseline("linux5080");
  const { world, mc, store, out, rec } = await firstRunOn("linux5080", [dismissPick], { nudge: false });
  await waitFor(() => world.__state.quickPicks.length > 0, "the first-run tier picker");
  await settle();
  assert.equal(world.__state.quickPicks.length, 1, "Invariant 2: one automatic ask - one picker");
  const items = world.__state.quickPicks[0].items;
  const sel = selectable(items);
  assert.equal(sel[0].label, ROCKET, `B8: the first selectable item is exactly "${ROCKET}"`);
  assert.equal(sel[0].description, exp.options[0].label, "B8: its description is the leading option's label");
  assert.equal(sel[0].detail, exp.summary, "B8: its detail is the machine summary");
  assert.equal(rocketItems(world).length, 1, "B8: ONE extra item");
  assert.deepEqual(
    sel.slice(1).map((i) => i.label),
    selectable(base.world.__state.quickPicks[0].items).map((i) => i.label),
    "B8: the rest is today's tier picker, item for item",
  );
  assert.equal(toasts(world).length, 0, "B8: no toast at first run");
  assert.deepEqual(world.__state.messages, base.world.__state.messages, "B8: no message beyond what today's flow shows");
  assert.equal(store.blob[FIRST_RUN_KEY], true, "§6: the key is marked done");
  assert.equal(rec.pulls.length, 0, "Invariant 3: nothing downloads");
  assert.equal(flowsIn(out), 1, "one flow");
  assertHermetic(world, mc.calls, "the first-run picker");
});

test("B8/Invariant 2: a dismissed first-run picker counts as the ask - the next window asks nothing (no picker, no toast, no nudge)", async () => {
  const first = await firstRunOn("linux5080", [dismissPick]);
  await waitFor(() => first.world.__state.quickPicks.length > 0, "the first ask");
  await settle();
  assert.equal(first.world.__state.quickPicks.length, 1, "one picker, dismissed");
  assert.equal(nudges(first.world).length, 0, "Invariant 2: no nudge beside the first-run ask");
  const second = await firstRunOn("linux5080", [], { store: first.store });
  await settle();
  assert.deepEqual(second.world.__state.quickPicks, [], "Invariant 2: the second activation shows no picker");
  assert.deepEqual(second.world.__state.messages, [], "no message");
  assert.equal(nudges(second.world).length, 0, "Invariant 2: and no status-bar nudge - the install was already asked");
});

test("B8: picking the rocket item opens the Set Up Models QuickPick; nothing downloads or is written before a click there", async () => {
  const { rec: exp } = await expected("linux5080");
  const { world, mc, out, rec } = await firstRunOn("linux5080", [ROCKET, dismissPick], { nudge: false });
  await waitFor(() => surfacePicks(world).length > 0, "the Set Up Models QuickPick");
  await settle();
  const qp = surfacePicks(world);
  assert.equal(qp.length, 1, "B8: the §5 surface opens once");
  assert.deepEqual(optionItems(qp[0].items).map((i) => stripCurrent(i.label)), exp.options.map((o) => o.label), "B8: with this machine's options");
  assert.equal(world.__state.quickPicks.length, 2, "the tier picker, then Set Up Models - nothing else");
  assert.equal(rec.pulls.length, 0, "Invariant 3: nothing downloads before a click inside §5");
  assert.equal(rec.tierFlows, 0, "no tier flow runs");
  assert.deepEqual(world.__state.updates, [], "no setting written");
  assert.equal(toasts(world).length, 0, "no toast");
  assert.ok(decisionLines(out).length > 0, "Invariant 8: picking the rocket item writes a [setup] line");
  assertHermetic(world, mc.calls, "the rocket item");
});

test("B8: rocket -> \"Use Ollama (the tier picker)\" brings the tier picker back exactly once", async () => {
  const { world, rec } = await firstRunOn("linux5080", [ROCKET, FIXED.ollama, dismissPick], { nudge: false });
  await waitFor(() => rec.tierFlows > 0 || tierPicks(world).length > 1, "the tier picker again");
  await settle();
  const again = rec.tierFlows + (tierPicks(world).length - 1);
  assert.equal(again, 1, `§5/B8: one more tier picker, whichever route shows it (runTierFlow ${rec.tierFlows}, tier pickers ${tierPicks(world).length})`);
  assert.equal(rec.pulls.length, 0, "nothing downloads");
});

test("B8: picking a tier in the seam-set picker runs the old flow exactly as today (same settings written, same channel)", async () => {
  const today = await baseline("linux5080", { picks: [(items) => items.find((i) => i.kind !== SEP)] });
  const { world, out, rec } = await firstRunOn("linux5080", [FIRST_TIER], { nudge: false });
  await waitFor(() => world.__state.quickPicks.length > 0, "the picker");
  await settle();
  assert.deepEqual(world.__state.updates, today.world.__state.updates, "B8: the tier pick writes exactly what today's flow writes");
  assert.deepEqual(notSetup(out.lines), notSetup(today.out.lines), "B8: and the channel carries today's flow, line for line");
  assert.deepEqual(world.__state.messages, today.world.__state.messages, "and shows today's messages");
  assert.equal(surfacePicks(world).length, 0, "a tier pick does not open Set Up Models");
  assert.equal(rec.pulls.length, 0, "nothing downloads without its own click");
});

test("B8: a machine with nothing to offer (no GPU) gets today's tier picker with no extra item", async () => {
  const today = await baseline("noGpu");
  const { world, store, out } = await firstRunOn("noGpu", [dismissPick], { nudge: false });
  await waitFor(() => world.__state.quickPicks.length > 0 || flowsIn(out) > 0, "the old flow");
  await settle();
  assert.equal(rocketItems(world).length, 0, "B8: no extra item when nothing beats the current setup");
  assert.deepEqual(
    world.__state.quickPicks.map((q) => selectable(q.items).map((i) => i.label)),
    today.world.__state.quickPicks.map((q) => selectable(q.items).map((i) => i.label)),
    "B8: the picker is today's",
  );
  assert.equal(world.__state.quickPicks.length, 1, "exactly one picker");
  assert.equal(toasts(world).length, 0, "no toast");
  assert.equal(store.blob[FIRST_RUN_KEY], true, "the key is marked done");
});

for (const [label, config] of [
  ["local-openai", { fnGenProvider: "local-openai", localApiBase: "http://127.0.0.1:8080/v1" }],
  ["anthropic", { fnGenProvider: "anthropic" }],
  ["claude-code", { fnGenProvider: "claude-code" }],
]) {
  test(`B7 (a): a ${label} user is never asked - first run is today's, no extra item, no toast, no nudge`, async () => {
    const today = await baseline("linux5080", { config });
    const { world, rec } = await firstRunOn("linux5080", [dismissPick], { config });
    await settle();
    await settle();
    assert.equal(rocketItems(world).length, 0, "B7 (a): no extra item for a non-Ollama provider");
    assert.equal(toasts(world).length, 0, "B7 (a): no toast");
    assert.equal(nudges(world).length, 0, "B7 (a): no nudge");
    assert.equal(world.__state.quickPicks.length, today.world.__state.quickPicks.length, "B7 (a): the first run is today's");
    assert.equal(rec.pulls.length, 0, "nothing downloads");
  });
}

for (const nudgeFirst of [false, true]) {
  test(`B8/Invariant 2: a fresh install with the first-run seam AND the nudge wired (${nudgeFirst ? "nudge first" : "first-run first"}) asks exactly once`, async () => {
    const { world, rec } = await firstRunOn("linux5080", [dismissPick], { nudgeFirst });
    await waitFor(() => world.__state.quickPicks.length > 0, "the first-run picker");
    await settle();
    assert.equal(world.__state.quickPicks.length, 1, "Invariant 2: one picker");
    assert.equal(rocketItems(world).length, 1, "carrying the offer");
    assert.equal(nudges(world).length, 0, "B8: the nudge is for upgraders - not beside the first-run ask");
    assert.equal(toasts(world).length, 0, "no toast");
    assert.equal(rec.pulls.length, 0, "nothing downloads");
  });
}

// ---- upgraders: the one-time status-bar nudge

async function upgrade(machineName, { config = {}, blob = { [FIRST_RUN_KEY]: true }, store, picks = [] } = {}) {
  return firstRunOn(machineName, picks, { config, blob, store });
}

test("B8 upgrader on the 5080 (Ollama tier configured): one status-bar nudge whose tooltip is the offer sentence; no picker, no toast", async () => {
  const first = await upgrade("linux5080");
  await waitFor(() => nudges(first.world).length > 0, "the upgrader nudge");
  await settle();
  const n = nudges(first.world);
  assert.equal(n.length, 1, "B8: one nudge");
  assert.match(tooltipText(n[0]), OFFER_SENTENCE_5080, "B8: the tooltip is the offer sentence naming the GPU");
  assert.ok(n[0].command, "B8: the nudge has a command");
  assert.equal(first.store.blob[OFFER_KEY], true, "B8: recorded under column80.setupOfferShown");
  assert.deepEqual(first.world.__state.quickPicks, [], "the nudge opens nothing by itself");
  assert.equal(toasts(first.world).length, 0, "B8: no toast");
  assert.equal(first.rec.pulls.length, 0, "Invariant 3: nothing downloads");
  assertHermetic(first.world, first.mc.calls, "the upgrader nudge");

  const second = await upgrade("linux5080", { store: first.store });
  await settle();
  assert.equal(nudges(second.world).length, 0, "B8: one-time - the next window shows no nudge");
  assert.deepEqual(second.world.__state.quickPicks, [], "and no picker");
  assert.deepEqual(second.world.__state.messages, [], "and no message");
});

test("B8 upgrader: the nudge's command opens Set Up Models; nothing downloads before a click there", async () => {
  const { world, rec, mc } = await upgrade("linux5080", { picks: [dismissPick] });
  await waitFor(() => nudges(world).length > 0, "the nudge");
  const n = nudges(world)[0];
  const id = typeof n.command === "string" ? n.command : n.command.command;
  const args = typeof n.command === "string" ? [] : n.command.arguments || [];
  const handler = world.__state.commands[id];
  assert.equal(typeof handler, "function", `B8: the nudge's command "${id}" is registered`);
  await handler(...args);
  await settle();
  assert.equal(surfacePicks(world).length, 1, "B8: it opens the Set Up Models QuickPick");
  assert.equal(rec.pulls.length, 0, "Invariant 3: nothing downloads");
  assertHermetic(world, mc.calls, "the nudge's command");
});

test("B8 upgrader: setupOfferShown already true means no nudge", async () => {
  const { world } = await upgrade("linux5080", { blob: { [FIRST_RUN_KEY]: true, [OFFER_KEY]: true } });
  await settle();
  await settle();
  assert.equal(nudges(world).length, 0, "B8: one-time");
  assert.deepEqual(world.__state.quickPicks, [], "and no picker");
});

test("B6/B8 upgrader: when the current configuration IS the leading row, there is no nudge", async () => {
  const { option } = await macLeading();
  const { world } = await upgrade("mac48", { config: { fnGenModel: option.row.ollamaTag } });
  await settle();
  await settle();
  assert.equal(nudges(world).length, 0, "B6: the leading option does not beat the current configuration");
});

test("B7 (a) upgrader: a non-Ollama provider gets no nudge", async () => {
  const { world } = await upgrade("linux5080", { config: { fnGenProvider: "local-openai", localApiBase: "http://127.0.0.1:8080/v1" } });
  await settle();
  await settle();
  assert.equal(nudges(world).length, 0, "B7 (a): no automatic offer of any kind");
  assert.equal(toasts(world).length, 0, "no toast");
});
