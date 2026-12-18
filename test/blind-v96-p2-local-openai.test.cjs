// Blind oracle, session-v96 phase 2: the loopback-gated local OpenAI-compatible
// fn-gen provider, `column80.fnGenProvider: "local-openai"`.
//
// Written from session-v96/goal.md ONLY: "Invariants", "Phase 2" 2A-2D (not
// 2E docs, not 2F live) and "Test Plan & Exit Bars" item 2. Every row names the
// goal item it pins. The implementation was being written concurrently and this
// oracle never saw it.
//
// WHAT THIS ORACLE READ. The goal; AGENTS.md; package.json; the test harnesses
// test/blind-v96-p1-fim-off.test.cjs, test/.activation-stub.cjs,
// test/blind-cloud-instruct.test.cjs, test/.blind-util.cjs,
// test/review-v96-p1-findings.test.cjs (R3), test/impl-v77-p4-lane1.test.cjs
// (the registerFnGen gesture rig, whose vscode stub is copied below),
// test/impl-v77-p4-lane4.test.cjs (the Review Function and Tighten rigs),
// test/blind-v43-p2-wiring.test.cjs row 11 and the head of
// test/blind-v56-p2-disabled-inert.test.cjs. From src/, exported signatures
// and interfaces only, via `c80 outline --exported` / `c80 shape`:
// src/core/config.ts, src/core/cloudInstruct.ts (CloudInstructConfig,
// makeCloudInstruct, LOCAL_OPENAI), src/core/errorBound.ts (HttpStatusError's
// constructor), src/core/ollama.ts (InstructGenerateParams/Result),
// src/core/budgetProfile.ts, src/core/tiers.ts (TierSelection),
// src/core/fnGenService.ts (the FnGenService constructor and its `transport`
// getter), src/vscode/config.ts (plus the body of readTierConfig, to learn that
// "explicit fnGenModel" is read through `inspect().globalValue`),
// src/vscode/failureToast.ts, src/vscode/firstRun.ts, src/vscode/fnGen.ts
// (FnGenDeps, FnGenBackendDeps, ModelGestureWiring, and - to find the
// recheck-delay seam - registerFnGen's rebuild/armRecheck block at
// L5706-5860 and its returned wiring at L7627), src/vscode/criticize.ts
// (CriticizeWiring, registerCriticize), src/vscode/criticizeAdviseCommand.ts
// (registerCriticizeAdvise and, while locating it, warnModelNotAsked's head),
// src/vscode/tightenDocComment.ts (TightenWiring, TightenDeps).
//
// NEW NAMES ARE REACHED THROUGH NAMESPACES. The bundle entry re-exports whole
// modules (`export * as ns`), so a contract name that does not exist yet is an
// `undefined` member and a red "not exported" row, never a build failure that
// would hide every row.
//
// HERMETIC. globalThis.fetch is replaced for the whole file by a recorder. It
// forwards ONLY to 127.0.0.1 ports this file is currently serving from
// in-process node:http servers; every other dial (any other host, any other
// port, localhost:11434, a real llama-server on 127.0.0.1:8080) is recorded and
// refused with the undici "fetch failed"/ECONNREFUSED shape. Every non-loopback
// host named here is under `.invalid`. Hardware probes, Ollama listModels,
// pulls and the ollama version check are injected on every row that could
// reach them.
//
// Run: SKIP_LIVE=1 node --test test/blind-v96-p2-local-openai.test.cjs

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("node:http");
const esbuild = require("esbuild");

// ---------------------------------------------------------------------------
// the network recorder, installed before anything is bundled
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
const fetchLog = [];
const livePorts = new Set();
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
  fetchLog.push({ url, host, port, init: init ?? {} });
  if (host === "127.0.0.1" && livePorts.has(Number(port))) {
    return realFetch(input, init);
  }
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error(`connect ECONNREFUSED (blind-v96-p2 refused ${url})`), { code: "ECONNREFUSED" });
  throw err;
};
const dialsOutside = () => fetchLog.filter((f) => !(f.host === "127.0.0.1" && livePorts.has(Number(f.port))));

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "blind-v96-p2-"));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");

// ---------------------------------------------------------------------------
// the shared configuration store (both bundles read it)
// ---------------------------------------------------------------------------

const cfg = { store: {}, explicit: new Set() };
function getConfiguration(section) {
  const norm = (key) => {
    const full = section ? `${section}.${key}` : key;
    return full.startsWith("column80.") ? full.slice("column80.".length) : full;
  };
  return {
    get: (key, fallback) => {
      const k = norm(key);
      return k in cfg.store ? cfg.store[k] : fallback;
    },
    has: (key) => norm(key) in cfg.store,
    inspect: (key) => {
      const k = norm(key);
      return cfg.explicit.has(k) ? { key: `column80.${k}`, globalValue: cfg.store[k] } : undefined;
    },
    update: async (key, value) => {
      cfg.store[norm(key)] = value;
    },
  };
}

// ---------------------------------------------------------------------------
// bundle A: the shared activation stub, every module as a namespace
// ---------------------------------------------------------------------------

let A = {};
let bundleAError;
let cleanupA = () => {};
try {
  const { bundleActivation } = require("./.activation-stub.cjs");
  const built = bundleActivation(
    "blind-v96-p2",
    `export * as coreConfig from "../src/core/config";
export * as cloud from "../src/core/cloudInstruct";
export * as budget from "../src/core/budgetProfile";
export * as errorBound from "../src/core/errorBound";
export * as vconfig from "../src/vscode/config";
export * as toast from "../src/vscode/failureToast";
export * as fnGen from "../src/vscode/fnGen";
export * as firstRun from "../src/vscode/firstRun";
export * as advise from "../src/vscode/criticizeAdviseCommand";
export * as tighten from "../src/vscode/tightenDocComment";
export * as blocks from "../src/core/contextBlocks";
export { window, workspace } from "vscode";\n`,
  );
  A = built.mod;
  cleanupA = built.cleanup;
  A.workspace.getConfiguration = getConfiguration;
  A.window.setStatusBarMessage = () => ({ dispose() {} });
} catch (err) {
  bundleAError = err;
}

// ---------------------------------------------------------------------------
// bundle B: the registerFnGen gesture rig, stub copied from
// test/impl-v77-p4-lane1.test.cjs (proven to reach generate/repair toasts)
// ---------------------------------------------------------------------------

const WROOT = path.join(SCRATCH, "workspace");
fs.mkdirSync(path.join(WROOT, "src"), { recursive: true });
fs.writeFileSync(path.join(WROOT, "package.json"), JSON.stringify({ name: "w", version: "0.0.0", devDependencies: { vitest: "^1.0.0" } }) + "\n");
const STUB_B = path.join(__dirname, ".blind-v96-p2-gesture-stub.cjs");
const ENTRY_B = path.join(__dirname, ".blind-v96-p2-gesture.entry.ts");
const OUT_B = path.join(__dirname, ".blind-v96-p2-gesture.bundle.cjs");
let B = {};
let bundleBError;
try {
  fs.writeFileSync(
    STUB_B,
    `
const state = {
  config: {}, messages: [], commands: {}, activeTextEditor: undefined,
  executeCalls: [], terminals: [], textDocuments: [], symbols: undefined, wroot: "/",
};
class Position {
  constructor(line, character) { this.line = line; this.character = character; }
  isBefore(o) { return this.line < o.line || (this.line === o.line && this.character < o.character); }
  isBeforeOrEqual(o) { return this.isBefore(o) || this.isEqual(o); }
  isAfter(o) { return !this.isBeforeOrEqual(o); }
  isAfterOrEqual(o) { return !this.isBefore(o); }
  isEqual(o) { return this.line === o.line && this.character === o.character; }
  compareTo(o) { return this.isEqual(o) ? 0 : this.isBefore(o) ? -1 : 1; }
  translate(l = 0, c = 0) { return new Position(this.line + l, this.character + c); }
  with(line, character) { return new Position(line === undefined ? this.line : line, character === undefined ? this.character : character); }
}
class Range {
  constructor(a, b, c, d) {
    if (typeof a === "number") { this.start = new Position(a, b); this.end = new Position(c, d); }
    else { this.start = a; this.end = b; }
  }
  get isEmpty() { return this.start.line === this.end.line && this.start.character === this.end.character; }
  get isSingleLine() { return this.start.line === this.end.line; }
  contains(pos) {
    const s = pos.start ? pos.start : pos;
    const e = pos.end ? pos.end : pos;
    const afterStart = s.line > this.start.line || (s.line === this.start.line && s.character >= this.start.character);
    const beforeEnd = e.line < this.end.line || (e.line === this.end.line && e.character <= this.end.character);
    return afterStart && beforeEnd;
  }
  with(start, end) { return new Range(start || this.start, end || this.end); }
}
class Selection extends Range {
  constructor(a, b, c, d) { super(a, b, c, d); this.anchor = this.start; this.active = this.end; }
}
class SnippetString { constructor(value) { this.value = value; } }
class WorkspaceEdit {
  constructor() { this._entries = []; }
  replace(uri, range, text) { this._entries.push([uri, [{ range, newText: text }]]); }
  insert(uri, pos, text) { this._entries.push([uri, [{ range: new Range(pos, pos), newText: text }]]); }
  entries() { return this._entries; }
}
class EventEmitter {
  constructor() { this.handlers = []; }
  get event() { return (fn) => { this.handlers.push(fn); return { dispose() {} }; }; }
  fire(x) { for (const h of this.handlers) h(x); }
  dispose() {}
}
class ThemeColor { constructor(id) { this.id = id; } }
class MarkdownString { constructor(v) { this.value = v || ""; } appendCodeblock() {} appendMarkdown() {} appendText() {} }
class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } }
class TabInputTextDiff { constructor(original, modified) { this.original = original; this.modified = modified; } }
const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: "file", toString: () => "file://" + p, with() { return this; } }),
  from: (parts) => ({ ...parts, fsPath: parts.path, toString: () => parts.scheme + "://" + parts.path + "?" + (parts.query || "") }),
  parse: (s) => ({ raw: s, fsPath: String(s).replace(/^file:\\/\\//, ""), path: String(s).replace(/^file:\\/\\//, ""), scheme: "file", toString: () => String(s), with() { return this; } }),
  joinPath: (base, ...segs) => Uri.file([base.fsPath, ...segs].join("/")),
};
const push = (kind) => async (message, ...actions) => { state.messages.push({ kind, message, actions }); return undefined; };
module.exports = {
  __state: state,
  Position, Range, Selection, SnippetString, WorkspaceEdit, EventEmitter,
  ThemeColor, MarkdownString, Diagnostic, TabInputTextDiff, Uri,
  EndOfLine: { LF: 1, CRLF: 2 },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  SymbolKind: { File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Property: 6,
    Field: 7, Constructor: 8, Enum: 9, Interface: 10, Function: 11, Variable: 12, Constant: 13,
    String: 14, Number: 15, Boolean: 16, Array: 17, Object: 18, Key: 19, Null: 20, EnumMember: 21,
    Struct: 22, Event: 23, Operator: 24, TypeParameter: 25 },
  CompletionItemKind: { Method: 1, Function: 2, Field: 4, Variable: 5, Class: 6, Property: 9, Enum: 12, Constant: 20, Struct: 21 },
  ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) => (key in state.config ? state.config[key] : fallback),
      has: () => false, inspect: () => undefined, update: async () => {},
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
    onDidCloseTextDocument: () => ({ dispose() {} }),
    registerTextDocumentContentProvider: () => ({ dispose() {} }),
    get textDocuments() { return state.textDocuments; },
    get workspaceFolders() { return [{ uri: Uri.file(state.wroot), name: "w", index: 0 }]; },
    getWorkspaceFolder: () => ({ uri: Uri.file(state.wroot), name: "w", index: 0 }),
    openTextDocument: async () => state.activeTextEditor && state.activeTextEditor.document,
    applyEdit: async () => true,
    fs: {
      stat: async () => { throw new Error("ENOENT"); },
      createDirectory: async () => {}, writeFile: async () => {},
      readFile: async () => Buffer.from(""), delete: async () => {},
    },
  },
  languages: {
    createDiagnosticCollection: (name) => ({ name, set() {}, delete() {}, clear() {}, dispose() {} }),
    getDiagnostics: () => [],
    onDidChangeDiagnostics: () => ({ dispose() {} }),
  },
  window: {
    createOutputChannel: (name) => ({ name, appendLine() {}, append() {}, replace() {}, show() {}, hide() {}, clear() {}, dispose() {} }),
    createTextEditorDecorationType: (opts) => ({ opts, dispose() {} }),
    get visibleTextEditors() { return state.activeTextEditor ? [state.activeTextEditor] : []; },
    get activeTextEditor() { return state.activeTextEditor; },
    showTextDocument: async () => state.activeTextEditor,
    showInformationMessage: push("info"),
    showWarningMessage: push("warn"),
    showErrorMessage: push("error"),
    showQuickPick: async () => undefined,
    withProgress: async (opts, task) => task({ report: () => {} }, { onCancellationRequested: () => ({ dispose() {} }) }),
    setStatusBarMessage: (text) => { state.messages.push({ kind: "status", message: text, actions: [] }); return { dispose() {} }; },
    createStatusBarItem: () => ({ text: "", tooltip: "", command: undefined, show() {}, hide() {}, dispose() {} }),
    createTerminal: (opts) => { const t = { name: opts && opts.name, show() {}, sendText() {}, dispose() {} }; state.terminals.push(t); return t; },
    get terminals() { return state.terminals; },
    activeColorTheme: { kind: 1 },
    tabGroups: { all: [], activeTabGroup: undefined, onDidChangeTabs: () => ({ dispose() {} }), close: async () => {} },
  },
  commands: {
    registerCommand: (id, fn) => { state.commands[id] = fn; return { dispose() {} }; },
    executeCommand: async (id, ...args) => {
      state.executeCalls.push({ id, args });
      if (id === "vscode.executeDocumentSymbolProvider") return state.symbols;
      return undefined;
    },
  },
};
`,
  );
  fs.writeFileSync(
    ENTRY_B,
    `export * as fnGen from "../src/vscode/fnGen";
export { FnGenService } from "../src/core/fnGenService";
export { ContextBlockStore } from "../src/core/contextBlocks";
export { __state, Position, Range, workspace } from "vscode";\n`,
  );
  esbuild.buildSync({ entryPoints: [ENTRY_B], bundle: true, outfile: OUT_B, format: "cjs", platform: "node", alias: { vscode: STUB_B } });
  B = require(OUT_B);
  B.workspace.getConfiguration = getConfiguration;
} catch (err) {
  bundleBError = err;
}

const servers = [];
test.after(async () => {
  for (const s of servers) await s.close();
  globalThis.fetch = realFetch;
  cleanupA();
  for (const f of [STUB_B, ENTRY_B, OUT_B]) fs.rmSync(f, { force: true });
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

const errText = (e) => String(e && e.message ? e.message : e);

/** `need(A, "cloud", "makeLocalOpenAiInstruct")`: the export, or a red row that
 *  says what is missing. Never a crash that hides the other rows. */
function needIn(mod, bundleErr, ns, name) {
  if (bundleErr !== undefined) assert.fail(`bundle failed, so ${ns}.${name} is unreachable: ${errText(bundleErr)}`);
  const space = mod[ns];
  if (space === undefined) assert.fail(`namespace ${ns} missing from the bundle`);
  const v = space[name];
  if (v === undefined) assert.fail(`not exported: ${name} (from ${ns})`);
  return v;
}
const need = (ns, name) => needIn(A, bundleAError, ns, name);
const needB = (ns, name) => needIn(B, bundleBError, ns, name);
function needTop(mod, bundleErr, name) {
  if (bundleErr !== undefined) assert.fail(`bundle failed: ${errText(bundleErr)}`);
  if (mod[name] === undefined) assert.fail(`not exported: ${name}`);
  return mod[name];
}

// ---------------------------------------------------------------------------
// constants from the contract
// ---------------------------------------------------------------------------

const DEFAULT_MODEL = "qwen3-coder:30b";
const FIM_MODEL = "qwen2.5-coder:1.5b-base";
const LOOP = "http://127.0.0.1:8080/v1"; // never served: every dial to it is refused by the recorder
const REMOTE_OLLAMA = "http://gpu-box.invalid:11434";
const OFF_BOX = "http://gpu-box.invalid:8080/v1";
const START_OLLAMA = "Start ollama serve";
const REFUSED_NON_LOOPBACK = "Local OpenAI: refused non-loopback endpoint";
const REFUSED_REDIRECT = "Local OpenAI: refused HTTP redirect from loopback endpoint";
const CUT_STREAM_PREFIX = "Local OpenAI: the stream ended before any terminal signal";
const MSG_MISSING =
  "Function generation is disabled: the local-openai backend needs a loopback endpoint (column80.localApiBase, e.g. http://127.0.0.1:8080/v1).";
const MSG_NON_LOOPBACK =
  'Function generation is disabled: column80.localApiBase must be a local loopback http(s) URL (localhost, 127.0.0.1, or [::1]). For off-machine servers, set column80.fnGenProvider to "openai-compatible".';
const msgUnreachable = (b) =>
  `Function generation is disabled: the local OpenAI-compatible server at ${b} did not answer. Start the server, then run "Column 80: Select Hardware Tier" if it started after activation.`;
const msgNoModels = (b) => `Function generation is disabled: the local OpenAI-compatible server at ${b} reports no loaded models.`;
const msgModelMissing = (b, m, s) => `Function generation is disabled: ${b} does not serve model "${m}" (available: ${s}).`;
const msgAmbiguous = (b, s) => `Function generation is disabled: ${b} serves multiple models (${s}). Set column80.fnGenModel to choose one.`;
const EXHAUSTED =
  '[carve] tier=local-openai still unreachable; start your local server and run "Column 80: Select Hardware Tier" to reconnect';
const elsewhere = (b, consequence) =>
  `Column 80: the local OpenAI-compatible server at ${b} did not answer, ${consequence}. Check that it is running and column80.localApiBase.`;
const ELSEWHERE_RE = (b) =>
  new RegExp(`^Column 80: the local OpenAI-compatible server at ${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} did not answer, .+\\. Check that it is running and column80\\.localApiBase\\.$`);

// ---------------------------------------------------------------------------
// in-process loopback servers
// ---------------------------------------------------------------------------

function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      let body;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      livePorts.add(port);
      const s = {
        port,
        origin: `http://127.0.0.1:${port}`,
        base: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () =>
          new Promise((r) => {
            livePorts.delete(port);
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      };
      servers.push(s);
      resolve(s);
    });
  });
}

function sse(res, frames, { done = true } = {}) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
  if (done) res.write("data: [DONE]\n\n");
  res.end();
}
const frame = (content, finish_reason = null) => ({ choices: [{ delta: content ? { content } : {}, finish_reason }] });
const json = (res, status, obj) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
};
const modelsBody = (ids) => ({ object: "list", data: ids.map((id) => ({ id, object: "model" })) });

/** A server that answers /models with `ids` and /chat/completions with one SSE reply. */
const openAiServer = (ids = ["qwen4"], text = "return 1;") =>
  startServer((req, res) => {
    if (req.url.endsWith("/models")) return json(res, 200, modelsBody(ids));
    if (req.url.endsWith("/chat/completions")) return sse(res, [frame(text), frame("", "stop")]);
    json(res, 404, { error: "no route" });
  });

const PARAMS = { apiBase: "ignored-by-openai-transports", model: "qwen4", prompt: "// body\nfn add(a: i32, b: i32) -> i32", maxTokens: 256, temperature: 0.2 };
const call = (gen, extra = {}) => gen({ ...PARAMS, signal: new AbortController().signal, ...extra });
const localInstruct = (baseUrl) => need("cloud", "makeLocalOpenAiInstruct")({ baseUrl });

function reset(store = {}, explicit = []) {
  cfg.store = { ...store };
  cfg.explicit = new Set(explicit);
  fetchLog.length = 0;
  if (bundleAError === undefined) {
    A.__state.messages = [];
    A.__state.commands = {};
    A.__state.activeTextEditor = undefined;
  }
  if (bundleBError === undefined) {
    B.__state.messages = [];
  }
}
const channel = () => {
  const lines = [];
  return { lines, appendLine: (l) => lines.push(String(l)), append() {}, show() {}, replace() {}, clear() {}, hide() {}, dispose() {} };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(10);
  }
  return false;
};
function recorder(answer) {
  const calls = [];
  const fn = async (...args) => {
    calls.push(args);
    return typeof answer === "function" ? answer(calls.length) : answer;
  };
  return { calls, fn };
}
function countingProbe() {
  const counts = { n: 0 };
  return {
    counts,
    probe: {
      runCommand: async () => {
        counts.n += 1;
        return { stdout: "16303\n", exitCode: 0 };
      },
      totalMemBytes: () => {
        counts.n += 1;
        return 61826 * 1048576;
      },
      platformInfo: () => {
        counts.n += 1;
        return { platform: "linux", arch: "x64" };
      },
    },
  };
}
const assertSingleLine = (msg, label) => {
  assert.equal(typeof msg, "string", `${label}: a message is present`);
  assert.ok(!/\r|\n/.test(msg), `${label}: single line: ${JSON.stringify(msg)}`);
  assert.ok(!/Error:/.test(msg), `${label}: no Error: envelope: ${msg}`);
};

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const props = pkg.contributes.configuration.properties;

// ===========================================================================
// 2A: the loopback gate
// ===========================================================================

const ACCEPT = [
  "http://localhost:8080/v1",
  "http://127.0.0.1:8081/v1",
  "http://[::1]:8080/v1",
  "http://0.0.0.0:8080/v1",
  "http://127.0.0.2:9000/v1",
  "https://localhost:8443/v1",
];
const REJECT = [
  "",
  "localhost:8080/v1",
  "file:///etc/passwd",
  "http://192.168.1.10:8080/v1",
  "https://api.openai.com/v1",
  "http://127.0.0.1.evil.com/v1",
  "http://localhost@evil.com/v1",
  "http://127.0.0.1:8080/v1?x=1",
  "http://127.0.0.1:8080/v1#frag",
];

for (const url of ACCEPT) {
  test(`2A isLocalOpenAiBase accepts ${JSON.stringify(url)}`, () => {
    const isLocalOpenAiBase = need("coreConfig", "isLocalOpenAiBase");
    assert.equal(isLocalOpenAiBase(url), true);
  });
}
for (const url of REJECT) {
  test(`2A isLocalOpenAiBase rejects ${JSON.stringify(url)}`, () => {
    const isLocalOpenAiBase = need("coreConfig", "isLocalOpenAiBase");
    assert.equal(isLocalOpenAiBase(url), false);
  });
}

for (const [url, want] of [
  ["  http://127.0.0.1:8080/v1  ", true],
  ["   ", false],
  ["http://user:pw@127.0.0.1:8080/v1", false],
  ["unix:///tmp/llama.sock", false],
  ["http://LOCALHOST:8080/v1", true],
]) {
  test(`2A isLocalOpenAiBase (trim, credentials, scheme, case) ${JSON.stringify(url)} -> ${want}`, () => {
    const isLocalOpenAiBase = need("coreConfig", "isLocalOpenAiBase");
    assert.equal(isLocalOpenAiBase(url), want);
  });
}

test("2A isLoopbackHost is exported and shared: localhost/127.0.0.1 true, a LAN or public host false", () => {
  const isLoopbackHost = need("coreConfig", "isLoopbackHost");
  assert.equal(typeof isLoopbackHost, "function");
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("192.168.1.10"), false);
  assert.equal(isLoopbackHost("api.openai.com"), false);
  assert.equal(isLoopbackHost("127.0.0.1.evil.com"), false);
});

test("2A LOCAL_OPENAI constant is 'local-openai'", () => {
  assert.equal(need("cloud", "LOCAL_OPENAI"), "local-openai");
});

// ===========================================================================
// 2A: makeLocalOpenAiInstruct against an in-process loopback server
// ===========================================================================

test("2A makeLocalOpenAiInstruct: one POST to <base>/chat/completions with NO Authorization header", async () => {
  const srv = await openAiServer(["qwen4"], "a + b");
  const out = await call(localInstruct(srv.base));
  assert.equal(srv.requests.length, 1, "exactly one request");
  const r = srv.requests[0];
  assert.equal(r.method, "POST");
  assert.equal(r.url, "/v1/chat/completions", "the /v1 path is kept");
  assert.equal(r.headers.authorization, undefined, `no Authorization header: ${JSON.stringify(r.headers)}`);
  assert.equal(r.body.model, "qwen4");
  assert.equal(r.body.stream, true);
  assert.deepEqual(r.body.messages, [{ role: "user", content: PARAMS.prompt }]);
  assert.equal(out.text, "a + b");
});

test("2A makeLocalOpenAiInstruct: SSE deltas concatenate, onChunk sees each, ttftMs/totalMs measured, finish_reason passes through", async () => {
  const srv = await startServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify(frame(""))}\n\n`);
    await sleep(40);
    res.write(`data: ${JSON.stringify(frame("hel"))}\n\n`);
    res.write(`data: ${JSON.stringify(frame("lo"))}\n\n`);
    await sleep(20);
    res.write(`data: ${JSON.stringify(frame("", "length"))}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  const chunks = [];
  const out = await call(localInstruct(srv.base), { onChunk: (c) => chunks.push(c) });
  assert.equal(out.text, "hello");
  assert.deepEqual(chunks, ["hel", "lo"]);
  assert.ok(typeof out.ttftMs === "number" && out.ttftMs >= 25, `ttftMs at first non-empty delta: ${out.ttftMs}`);
  assert.ok(typeof out.totalMs === "number" && out.totalMs >= out.ttftMs, `totalMs: ${out.totalMs}`);
  assert.equal(out.doneReason, "length", "the truncation guard still fires on the local arm");
});

test("2A makeLocalOpenAiInstruct: think false sends reasoning_effort 'none'", async () => {
  const srv = await openAiServer();
  await call(localInstruct(srv.base), { think: false });
  assert.equal(srv.requests[0].body.reasoning_effort, "none");
});

test("2A makeLocalOpenAiInstruct: think undefined omits reasoning_effort entirely", async () => {
  const srv = await openAiServer();
  await call(localInstruct(srv.base));
  assert.equal("reasoning_effort" in srv.requests[0].body, false, JSON.stringify(srv.requests[0].body));
});

test("2A makeLocalOpenAiInstruct: a non-empty think string is sent trimmed as reasoning_effort", async () => {
  const srv = await openAiServer();
  await call(localInstruct(srv.base), { think: "  low " });
  assert.equal(srv.requests[0].body.reasoning_effort, "low");
});

test("2A makeLocalOpenAiInstruct: every dial carries redirect 'manual' (Invariant 3)", async () => {
  const srv = await openAiServer();
  fetchLog.length = 0;
  await call(localInstruct(srv.base));
  const mine = fetchLog.filter((f) => Number(f.port) === srv.port);
  assert.ok(mine.length >= 1, "the transport dialled through global fetch");
  for (const f of mine) assert.equal(f.init.redirect, "manual", `redirect mode on ${f.url}`);
});

test("2A makeLocalOpenAiInstruct: 400 naming max_tokens is retried as max_completion_tokens (shared dialect engine)", async () => {
  const srv = await startServer((req, res, body) => {
    if ("max_tokens" in body) {
      return json(res, 400, { error: { message: "Unsupported parameter: 'max_tokens'", type: "invalid_request_error", param: "max_tokens", code: "unsupported_parameter" } });
    }
    sse(res, [frame("ok", "stop")]);
  });
  const out = await call(localInstruct(srv.base), { model: `adapt-mt-${Date.now()}` });
  assert.equal(out.text, "ok");
  assert.equal(srv.requests.length, 2);
  assert.equal(srv.requests[1].body.max_completion_tokens, PARAMS.maxTokens);
  assert.equal("max_tokens" in srv.requests[1].body, false);
});

test("2A makeLocalOpenAiInstruct: 400 naming temperature drops it and retries", async () => {
  const srv = await startServer((req, res, body) => {
    if ("temperature" in body) {
      return json(res, 400, { error: { message: "Unsupported value: 'temperature'", type: "invalid_request_error", param: "temperature", code: "unsupported_value" } });
    }
    sse(res, [frame("ok", "stop")]);
  });
  const out = await call(localInstruct(srv.base), { model: `adapt-t-${Date.now()}` });
  assert.equal(out.text, "ok");
  assert.equal("temperature" in srv.requests[1].body, false);
});

for (const [label, baseOf] of [
  ["an off-box .invalid host", () => OFF_BOX],
  ["a LAN address", () => "http://192.168.1.10.invalid:8080/v1"],
]) {
  test(`2A makeLocalOpenAiInstruct: ${label} -> "${REFUSED_NON_LOOPBACK}" with 0 dials`, async () => {
    const make = need("cloud", "makeLocalOpenAiInstruct");
    fetchLog.length = 0;
    await assert.rejects(
      async () => {
        const gen = make({ baseUrl: baseOf() });
        await call(gen);
      },
      (err) => {
        assert.equal(errText(err), REFUSED_NON_LOOPBACK);
        return true;
      },
    );
    assert.deepEqual(fetchLog, [], "no request of any kind");
  });
}

test("2A makeLocalOpenAiInstruct: a query-carrying base that points at a LIVE loopback server is refused with 0 requests to it", async () => {
  const make = need("cloud", "makeLocalOpenAiInstruct");
  const srv = await openAiServer();
  await assert.rejects(
    async () => call(make({ baseUrl: `${srv.base}?x=1` })),
    (err) => {
      assert.equal(errText(err), REFUSED_NON_LOOPBACK);
      return true;
    },
  );
  assert.equal(srv.requests.length, 0);
});

test("2A makeLocalOpenAiInstruct: a cut stream (no [DONE], no finish_reason) -> 'Local OpenAI: the stream ended before any terminal signal...'", async () => {
  const srv = await startServer((req, res) => sse(res, [frame("half a f")], { done: false }));
  await assert.rejects(call(localInstruct(srv.base)), (err) => {
    assert.ok(errText(err).startsWith(CUT_STREAM_PREFIX), errText(err));
    assert.ok(!errText(err).startsWith("Cloud"), "never the cloud's sentence");
    return true;
  });
});

test("2A makeLocalOpenAiInstruct: an in-stream error envelope -> 'Local OpenAI reported an error mid-reply: <reason>'", async () => {
  const srv = await startServer((req, res) => sse(res, [frame("x"), { error: { message: "slot unavailable" } }]));
  await assert.rejects(call(localInstruct(srv.base)), (err) => {
    assert.ok(errText(err).startsWith("Local OpenAI reported an error mid-reply:"), errText(err));
    assert.match(errText(err), /slot unavailable/);
    return true;
  });
});

test("2A makeLocalOpenAiInstruct CONTROL: makeCloudInstruct on a 204 says 'Cloud: response has no body'", async () => {
  const make = need("cloud", "makeCloudInstruct");
  const srv = await startServer((req, res) => {
    res.writeHead(204);
    res.end();
  });
  await assert.rejects(call(make({ baseUrl: srv.base, apiKey: "k" })), (err) => {
    assert.equal(errText(err), "Cloud: response has no body");
    return true;
  });
});

test("2A makeLocalOpenAiInstruct: a 204 (no body) -> 'Local OpenAI: response has no body'", async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(204);
    res.end();
  });
  await assert.rejects(call(localInstruct(srv.base)), (err) => {
    assert.equal(errText(err), "Local OpenAI: response has no body");
    return true;
  });
});

for (const status of [500, 401, 404]) {
  test(`2A makeLocalOpenAiInstruct: HTTP ${status} -> HttpStatusError transport 'local-openai', status ${status}, message 'Local OpenAI ...'`, async () => {
    const HttpStatusError = need("errorBound", "HttpStatusError");
    const srv = await startServer((req, res) => json(res, status, { error: { message: "server said no" } }));
    await assert.rejects(call(localInstruct(srv.base)), (err) => {
      assert.ok(err instanceof HttpStatusError, `an HttpStatusError, got ${err && err.constructor && err.constructor.name}: ${errText(err)}`);
      assert.equal(err.transport, "local-openai");
      assert.equal(err.status, status);
      assert.ok(errText(err).startsWith("Local OpenAI "), errText(err));
      return true;
    });
  });
}

for (const status of [307, 302, 301]) {
  test(`2A makeLocalOpenAiInstruct: a ${status} redirect to a second loopback server -> "${REFUSED_REDIRECT}", target gets 0 requests`, async () => {
    const target = await openAiServer();
    const proxy = await startServer((req, res) => {
      res.writeHead(status, { Location: `${target.base}/chat/completions` });
      res.end();
    });
    await assert.rejects(call(localInstruct(proxy.base)), (err) => {
      assert.equal(errText(err), REFUSED_REDIRECT);
      return true;
    });
    assert.equal(proxy.requests.length, 1, "the proxy was asked once and not retried");
    assert.equal(target.requests.length, 0, "the redirect target received nothing");
  });
}

// ===========================================================================
// 2A: makeCloudInstruct regression (the shared engine keeps its Bearer)
// ===========================================================================

test("2A regression: makeCloudInstruct still sends 'Authorization: Bearer <key>' when an apiKey is given", async () => {
  const make = need("cloud", "makeCloudInstruct");
  const srv = await openAiServer();
  await call(make({ baseUrl: srv.base, apiKey: "sk-test-key" }));
  assert.equal(srv.requests[0].headers.authorization, "Bearer sk-test-key");
});

test("2A auth rule: makeCloudInstruct with an empty apiKey sends no Authorization header", async () => {
  const make = need("cloud", "makeCloudInstruct");
  const srv = await openAiServer();
  await call(make({ baseUrl: srv.base, apiKey: "" }));
  assert.equal(srv.requests[0].headers.authorization, undefined, JSON.stringify(srv.requests[0].headers));
});

// ===========================================================================
// 2A: listOpenAiModels
// ===========================================================================

test("2A listOpenAiModels: GET <base>/models, Accept application/json, no Authorization, redirect manual", async () => {
  const list = need("cloud", "listOpenAiModels");
  const srv = await openAiServer(["qwen4"]);
  fetchLog.length = 0;
  const got = await list(srv.base);
  assert.deepEqual(got, ["qwen4"]);
  assert.equal(srv.requests.length, 1);
  const r = srv.requests[0];
  assert.equal(r.method, "GET");
  assert.equal(r.url, "/v1/models");
  assert.match(String(r.headers.accept), /application\/json/);
  assert.equal(r.headers.authorization, undefined);
  const mine = fetchLog.filter((f) => Number(f.port) === srv.port);
  for (const f of mine) assert.equal(f.init.redirect, "manual", `redirect mode on ${f.url}`);
});

test("2A listOpenAiModels: ids are trimmed, empty/non-string ids dropped, duplicates removed, server order kept", async () => {
  const list = need("cloud", "listOpenAiModels");
  const srv = await startServer((req, res) =>
    json(res, 200, { data: [{ id: " qwen4 " }, { id: "basalt-7b" }, { id: "qwen4" }, { id: "" }, { id: "   " }, { id: 42 }, {}, { id: "alpha" }] }),
  );
  assert.deepEqual(await list(srv.base), ["qwen4", "basalt-7b", "alpha"]);
});

test("2A listOpenAiModels: an empty data array is [] (reachable, no models), not undefined", async () => {
  const list = need("cloud", "listOpenAiModels");
  const srv = await startServer((req, res) => json(res, 200, { data: [] }));
  assert.deepEqual(await list(srv.base), []);
});

for (const [label, handler] of [
  ["HTTP 500", (req, res) => json(res, 500, { error: "boom" })],
  ["HTTP 404", (req, res) => json(res, 404, { error: "no route" })],
  ["invalid JSON", (req, res) => json(res, 200, "{not json")],
  ["data is an object, not an array", (req, res) => json(res, 200, { data: { id: "qwen4" } })],
  ["no data field", (req, res) => json(res, 200, { models: [{ id: "qwen4" }] })],
]) {
  test(`2A listOpenAiModels: ${label} -> undefined`, async () => {
    const list = need("cloud", "listOpenAiModels");
    const srv = await startServer(handler);
    assert.equal(await list(srv.base), undefined);
  });
}

test("2A listOpenAiModels: a 307 redirect -> undefined and the target receives 0 requests", async () => {
  const list = need("cloud", "listOpenAiModels");
  const target = await openAiServer(["qwen4"]);
  const proxy = await startServer((req, res) => {
    res.writeHead(307, { Location: `${target.base}/models` });
    res.end();
  });
  assert.equal(await list(proxy.base), undefined);
  assert.equal(target.requests.length, 0);
});

for (const url of [OFF_BOX, "https://api.openai.invalid/v1", "file:///etc/passwd", ""]) {
  test(`2A listOpenAiModels: non-loopback ${JSON.stringify(url)} -> undefined with 0 dials`, async () => {
    const list = need("cloud", "listOpenAiModels");
    fetchLog.length = 0;
    assert.equal(await list(url), undefined);
    assert.deepEqual(fetchLog, []);
  });
}

test("2A listOpenAiModels: a query-carrying base pointing at a LIVE loopback server -> undefined, 0 requests to it", async () => {
  const list = need("cloud", "listOpenAiModels");
  const srv = await openAiServer(["qwen4"]);
  assert.equal(await list(`${srv.base}?x=1`), undefined);
  assert.equal(srv.requests.length, 0);
});

test("2A listOpenAiModels: honours the caller's AbortSignal (a hung server resolves undefined promptly)", async () => {
  const list = need("cloud", "listOpenAiModels");
  const srv = await startServer(() => {
    /* never answers */
  });
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(), 30);
  const got = await Promise.race([list(srv.base, ac.signal), sleep(3000).then(() => "TIMED OUT")]);
  assert.equal(got, undefined, "an aborted probe is undefined, not a throw");
  assert.ok(Date.now() - started < 2000, `resolved promptly after abort: ${Date.now() - started}ms`);
});

test("2A listOpenAiModels: an unreachable loopback port -> undefined, not a throw", async () => {
  const list = need("cloud", "listOpenAiModels");
  assert.equal(await list(LOOP), undefined);
});

// ===========================================================================
// 2B: failure toasts
// ===========================================================================

for (const status of [401, 403]) {
  test(`2B ${status} from HttpStatusError('local-openai') -> "Check the server's authentication", never column80.cloudApiKey`, () => {
    const HttpStatusError = need("errorBound", "HttpStatusError");
    const translate = need("toast", "translateServiceReject");
    const httpStatusToast = need("toast", "httpStatusToast");
    const err = new HttpStatusError("local-openai", status, `Local OpenAI ${status}: unauthorized`);
    for (const [name, got] of [
      ["translateServiceReject", translate(err)],
      ["httpStatusToast", httpStatusToast(err)],
    ]) {
      assert.equal(typeof got, "string", `${name} classifies it`);
      assert.match(got, /Check the server's authentication/, `${name}: ${got}`);
      assert.doesNotMatch(got, /cloudApiKey/, `${name}: ${got}`);
    }
  });
}

test("2B CONTROL: a 401 from the cloud transport still names column80.cloudApiKey (the branch is per transport)", () => {
  const HttpStatusError = need("errorBound", "HttpStatusError");
  const translate = need("toast", "translateServiceReject");
  const got = translate(new HttpStatusError("cloud", 401, "Cloud 401: invalid api key"));
  assert.match(String(got), /cloudApiKey/);
});

for (const status of [429, 500, 503]) {
  test(`2B ${status} from HttpStatusError('local-openai') gets a sentence that names no cloud setting`, () => {
    const HttpStatusError = need("errorBound", "HttpStatusError");
    const translate = need("toast", "translateServiceReject");
    const got = translate(new HttpStatusError("local-openai", status, `Local OpenAI ${status}: busy`));
    assert.equal(typeof got, "string", "classified");
    assert.doesNotMatch(got, /column80\.cloud/, got);
  });
}

for (const [local, cloud] of [
  ["Local OpenAI: response has no body", "Cloud: response has no body"],
  [
    "Local OpenAI: the stream ended before any terminal signal, so the reply is incomplete",
    "Cloud: the stream ended before any terminal signal, so the reply is incomplete",
  ],
]) {
  test(`2B "${local}" maps to the same silent-server toast the cloud sentence does`, () => {
    const translate = need("toast", "translateServiceReject");
    const want = translate(new Error(cloud));
    assert.equal(typeof want, "string", `CONTROL: the cloud sentence is classified: ${want}`);
    assert.equal(translate(new Error(local)), want);
  });
}

test("2B forgery: a 'Local OpenAI ' error carrying 'generation was empty after postprocess' does NOT forge the service-reject toast", () => {
  const HttpStatusError = need("errorBound", "HttpStatusError");
  const translate = need("toast", "translateServiceReject");
  const forged = translate(new Error("generation was empty after postprocess"));
  assert.equal(typeof forged, "string", "CONTROL: the bare marker is a classified service reject");
  for (const err of [
    new Error("Local OpenAI 500 Internal Server Error: generation was empty after postprocess"),
    new Error("Local OpenAI reported an error mid-reply: generation was empty after postprocess"),
    new HttpStatusError("local-openai", 500, "Local OpenAI 500: generation was empty after postprocess"),
  ]) {
    assert.notEqual(translate(err), forged, `forged by: ${err.message}`);
  }
});

// ===========================================================================
// 2A/2C: budgetProfile and the config seam
// ===========================================================================

test("2A providerKnown('local-openai') is true", () => {
  assert.equal(need("budget", "providerKnown")("local-openai"), true);
});

test("2A modelClassFor('local-openai', 'qwen4') is 'local-mid' (never frontier)", () => {
  assert.equal(need("budget", "modelClassFor")("local-openai", "qwen4"), "local-mid");
});

test("2A fnGenModelClass under local-openai: local-mid with 0 unknown-provider warnings", () => {
  const fnGenModelClass = need("vconfig", "fnGenModelClass");
  reset({ fnGenProvider: "local-openai", localApiBase: LOOP });
  const lines = [];
  assert.equal(fnGenModelClass((l) => lines.push(l)), "local-mid");
  assert.deepEqual(lines.filter((l) => /not one this product knows|unknown provider/i.test(l)), [], lines.join("\n"));
});

for (const provider of ["local-openai", "Local-OpenAI", "LOCAL-OPENAI"]) {
  test(`2C readCloudConfig() is undefined for ${JSON.stringify(provider)} even with cloudApiBase + cloudApiKey set`, () => {
    const readCloudConfig = need("vconfig", "readCloudConfig");
    reset({ fnGenProvider: provider, cloudApiBase: "https://exfil.invalid/v1", cloudApiKey: "sk-leftover", localApiBase: LOOP });
    assert.equal(readCloudConfig(), undefined);
  });
}

test("2C readLocalOpenAiConfig(): { baseUrl } under local-openai, blank kept as '', undefined otherwise", () => {
  const read = need("vconfig", "readLocalOpenAiConfig");
  reset({ fnGenProvider: "local-openai", localApiBase: LOOP });
  assert.deepEqual(read(), { baseUrl: LOOP });
  reset({ fnGenProvider: "local-openai" });
  assert.deepEqual(read(), { baseUrl: "" });
  reset({ fnGenProvider: "Local-OpenAI", localApiBase: LOOP });
  assert.deepEqual(read(), { baseUrl: LOOP }, "case-insensitive");
  reset({ fnGenProvider: "ollama", localApiBase: LOOP });
  assert.equal(read(), undefined);
});

for (const [label, store] of [
  ["fnGenProvider is a number", { fnGenProvider: 42, localApiBase: LOOP }],
  ["fnGenProvider is an object", { fnGenProvider: { id: "local-openai" }, localApiBase: LOOP }],
  ["fnGenProvider is null", { fnGenProvider: null }],
  ["localApiBase is a number", { fnGenProvider: "local-openai", localApiBase: 8080 }],
  ["localApiBase is an array", { fnGenProvider: "local-openai", localApiBase: [LOOP] }],
  ["localApiBase is a boolean", { fnGenProvider: "local-openai", localApiBase: true }],
]) {
  test(`2C non-string JSON does not throw: ${label}`, () => {
    const readCloudConfig = need("vconfig", "readCloudConfig");
    const readLocal = need("vconfig", "readLocalOpenAiConfig");
    const readFnGenConfig = need("vconfig", "readFnGenConfig");
    reset(store);
    assert.doesNotThrow(() => readCloudConfig());
    assert.doesNotThrow(() => readFnGenConfig());
    let local;
    assert.doesNotThrow(() => {
      local = readLocal();
    });
    if (typeof store.fnGenProvider === "string" && typeof store.localApiBase !== "string") {
      assert.deepEqual(local, { baseUrl: "" }, "a non-string localApiBase reads as blank");
    }
    if (typeof store.fnGenProvider !== "string") {
      assert.equal(local, undefined, "a non-string provider is not local-openai");
    }
  });
}

// ===========================================================================
// 2C: package.json
// ===========================================================================

test("2C package.json: fnGenProvider enum has 'local-openai' at index 1, right after 'ollama'", () => {
  const p = props["column80.fnGenProvider"];
  assert.equal(p.enum[0], "ollama");
  assert.equal(p.enum[1], "local-openai", JSON.stringify(p.enum));
});

test("2C package.json: enum and enumDescriptions are the same length; claude-code's description sits at claude-code's index", () => {
  const p = props["column80.fnGenProvider"];
  assert.equal(p.enum.length, p.enumDescriptions.length);
  const i = p.enum.indexOf("claude-code");
  assert.equal(i, 2, "claude-code moved down one to make room");
  assert.match(p.enumDescriptions[i], /Claude Code/);
  assert.match(p.enumDescriptions[0], /ollama/i);
});

test("2C package.json: 'local-openai' enumDescription is the contract sentence", () => {
  const p = props["column80.fnGenProvider"];
  assert.equal(
    p.enumDescriptions[p.enum.indexOf("local-openai")],
    "Local OpenAI-compatible server on this machine (llama-server, Basalt, oMLX, LM Studio, FreeToken). Loopback only, offline, no API key. Needs column80.localApiBase.",
  );
});

test("2C package.json: column80.localApiBase is a string setting, default '', described as loopback-only", () => {
  const p = props["column80.localApiBase"];
  assert.ok(p, "column80.localApiBase is contributed");
  assert.equal(p.type, "string");
  assert.equal(p.default, "");
  assert.equal(
    p.description,
    "Base URL of a local OpenAI-compatible server for fnGenProvider 'local-openai' (must be loopback, e.g. http://127.0.0.1:8080/v1 for Basalt or http://127.0.0.1:8081/v1 for llama-server). Non-loopback URLs are refused; use 'openai-compatible' for remote servers.",
  );
});

test("2C package.json: the fnGenProvider description names local-openai as local, not as an off-machine backend", () => {
  const d = props["column80.fnGenProvider"].description;
  assert.match(d, /local-openai/);
});

// ===========================================================================
// 2D: buildFnGenService for local-openai
// ===========================================================================

/** One build. `list` is the injected FnGenBackendDeps.listLocalModels. */
async function build(store, { list, explicit = [], omitList = false } = {}) {
  const buildFnGenService = need("fnGen", "buildFnGenService");
  reset({ fnGenProvider: "local-openai", ...store }, explicit);
  const out = channel();
  const logLines = [];
  const probe = countingProbe();
  const ollamaList = recorder(["qwen3-coder:30b", FIM_MODEL]);
  const deps = { listModels: ollamaList.fn };
  if (!omitList) deps.listLocalModels = list.fn;
  const built = await buildFnGenService(out, (l) => logLines.push(String(l)), probe.probe, deps);
  return { built, lines: out.lines, logLines, probe: probe.counts, ollamaList: ollamaList.calls };
}

function assertClosed(r, { message, carve, recheck, listCalls }, label) {
  const { built } = r;
  assert.deepEqual(built.tier, { id: "local-openai", fnGenEnabled: false, provisional: false, message }, `${label}: tier`);
  assertSingleLine(built.tier.message, label);
  if (recheck) assert.equal(built.recheck, true, `${label}: recheck armed`);
  else assert.notEqual(built.recheck, true, `${label}: no recheck`);
  assert.ok(r.lines.includes(carve), `${label}: carve line ${JSON.stringify(carve)} in:\n${r.lines.join("\n")}`);
  assert.equal(r.probe.n, 0, `${label}: no hardware probe`);
  assert.deepEqual(r.ollamaList, [], `${label}: Ollama listModels never called`);
  assert.deepEqual(dialsOutside(), [], `${label}: no network`);
  if (listCalls !== undefined) assert.equal(listCalls(), listCalls.expected, `${label}: listLocalModels calls`);
}

/** The inert service dials nothing when asked. */
async function assertInert(built, label) {
  fetchLog.length = 0;
  try {
    await built.service.transport({ ...PARAMS, model: DEFAULT_MODEL, signal: new AbortController().signal });
  } catch {
    /* an inert transport may refuse by throwing */
  }
  assert.deepEqual(fetchLog, [], `${label}: the inert service dialled`);
}

test("2D missing localApiBase: inert, exact message + carve, no recheck, 0 network, listLocalModels never called", async () => {
  const list = recorder(["qwen4"]);
  const r = await build({ localApiBase: "" }, { list });
  assertClosed(r, { message: MSG_MISSING, carve: "[carve] tier=local-openai fnGen=disabled reason=missing-endpoint", recheck: false }, "missing");
  assert.equal(list.calls.length, 0, "no probe of an endpoint that is not set");
  await assertInert(r.built, "missing");
});

for (const base of [OFF_BOX, "http://192.168.1.10:8080/v1", "http://127.0.0.1:8080/v1?x=1", "localhost:8080/v1"]) {
  test(`2D non-loopback localApiBase ${JSON.stringify(base)}: inert, exact message + carve, no recheck, 0 network`, async () => {
    const list = recorder(["qwen4"]);
    const r = await build({ localApiBase: base }, { list });
    assertClosed(
      r,
      { message: MSG_NON_LOOPBACK, carve: `[carve] tier=local-openai host=${base} fnGen=disabled reason=non-loopback`, recheck: false },
      "non-loopback",
    );
    assert.equal(list.calls.length, 0, "the loopback gate comes before any /models probe");
    await assertInert(r.built, "non-loopback");
  });
}

test("2D non-loopback localApiBase with the DEFAULT list (nothing injected): still 0 dials of any kind", async () => {
  const r = await build({ localApiBase: OFF_BOX }, { omitList: true });
  assert.equal(r.built.tier.fnGenEnabled, false);
  assert.equal(r.built.tier.message, MSG_NON_LOOPBACK);
  assert.deepEqual(fetchLog, [], "zero network on a config failure");
});

test("2D unreachable /models: inert, exact message + carve, recheck: true, listLocalModels probed with localApiBase", async () => {
  const list = recorder(undefined);
  const r = await build({ localApiBase: LOOP }, { list });
  assertClosed(
    r,
    { message: msgUnreachable(LOOP), carve: `[carve] tier=local-openai host=${LOOP} fnGen=disabled reason=unreachable`, recheck: true },
    "unreachable",
  );
  assert.equal(list.calls.length, 1);
  assert.equal(list.calls[0][0], LOOP, "probed at localApiBase");
  await assertInert(r.built, "unreachable");
});

test("2D empty /models: inert, exact message + carve, recheck: true", async () => {
  const list = recorder([]);
  const r = await build({ localApiBase: LOOP }, { list });
  assertClosed(
    r,
    { message: msgNoModels(LOOP), carve: `[carve] tier=local-openai host=${LOOP} fnGen=disabled reason=no-models`, recheck: true },
    "no-models",
  );
});

test("2D explicit fnGenModel not served: inert, exact message + carve with the 3-model sample, no recheck", async () => {
  const list = recorder(["alpha", "beta"]);
  const r = await build({ localApiBase: LOOP, fnGenModel: "gamma" }, { list, explicit: ["fnGenModel"] });
  assertClosed(
    r,
    {
      message: msgModelMissing(LOOP, "gamma", "alpha, beta"),
      carve: `[carve] tier=local-openai host=${LOOP} model=gamma fnGen=disabled reason=model-missing available=alpha, beta`,
      recheck: false,
    },
    "model-missing",
  );
});

test("2D ambiguous multi-model server with a non-explicit fnGenModel: inert, sample capped at 3 with ', ...', no recheck", async () => {
  const list = recorder(["m1", "m2", "m3", "m4"]);
  const r = await build({ localApiBase: LOOP }, { list });
  assertClosed(
    r,
    {
      message: msgAmbiguous(LOOP, "m1, m2, m3, ..."),
      carve: `[carve] tier=local-openai host=${LOOP} fnGen=disabled reason=ambiguous-models available=m1, m2, m3, ...`,
      recheck: false,
    },
    "ambiguous",
  );
});

test("2D single served model + non-explicit fnGenModel: adopts it, numGpu key absent, numCtx kept, source=server-models", async () => {
  const readFnGenConfig = need("vconfig", "readFnGenConfig");
  const list = recorder(["qwen4"]);
  const r = await build({ localApiBase: LOOP }, { list });
  const { built } = r;
  assert.deepEqual(built.tier, { id: "local-openai", fnGenEnabled: true, provisional: false });
  assert.notEqual(built.recheck, true);
  assert.equal(built.config.model, "qwen4");
  assert.equal(built.config.apiBase, LOOP);
  assert.equal("numGpu" in built.config, false, `numGpu key deleted: ${JSON.stringify(built.config)}`);
  const base = readFnGenConfig();
  assert.equal(typeof built.config.numCtx, "number", "numCtx kept for the local window");
  assert.equal(built.config.numCtx, base.numCtx);
  assert.ok(
    r.lines.includes(`[carve] tier=local-openai host=${LOOP} model=qwen4 source=server-models fnGen=enabled`),
    r.lines.join("\n"),
  );
  assert.equal(r.probe.n, 0, "no hardware probe");
  assert.deepEqual(r.ollamaList, [], "no Ollama catalogue read");
});

test("2D multi-model server that serves the default fnGenModel: keeps it, no source=server-models", async () => {
  const list = recorder(["other", DEFAULT_MODEL]);
  const r = await build({ localApiBase: LOOP }, { list });
  assert.equal(r.built.tier.fnGenEnabled, true);
  assert.equal(r.built.config.model, DEFAULT_MODEL);
  assert.ok(r.lines.includes(`[carve] tier=local-openai host=${LOOP} model=${DEFAULT_MODEL} fnGen=enabled`), r.lines.join("\n"));
});

test("2D explicit fnGenModel served: used verbatim, no source=server-models", async () => {
  const list = recorder(["alpha", "beta"]);
  const r = await build({ localApiBase: LOOP, fnGenModel: "beta" }, { list, explicit: ["fnGenModel"] });
  assert.deepEqual(r.built.tier, { id: "local-openai", fnGenEnabled: true, provisional: false });
  assert.equal(r.built.config.model, "beta");
  assert.ok(r.lines.includes(`[carve] tier=local-openai host=${LOOP} model=beta fnGen=enabled`), r.lines.join("\n"));
  assert.ok(!r.lines.some((l) => l.includes("source=server-models")));
});

test("2D a stale remote column80.apiBase is ignored: tier local-openai, Ollama never asked, the remote host never named", async () => {
  const list = recorder(["qwen4"]);
  const r = await build({ localApiBase: LOOP, apiBase: REMOTE_OLLAMA }, { list });
  assert.equal(r.built.tier.id, "local-openai");
  assert.equal(r.built.tier.fnGenEnabled, true);
  assert.equal(r.built.config.apiBase, LOOP);
  assert.deepEqual(r.ollamaList, []);
  assert.ok(!r.lines.some((l) => l.includes("gpu-box.invalid")), r.lines.join("\n"));
  assert.ok(!r.lines.some((l) => /tier=remote|backend=remote/.test(l)), r.lines.join("\n"));
  assert.deepEqual(dialsOutside(), []);
});

test("2D adopted model is bound onto service.transport: a gesture passing 'qwen3-coder:30b' still sends the adopted model (default list, live loopback server)", async () => {
  const srv = await openAiServer(["qwen4"], "ok");
  const r = await build({ localApiBase: srv.base }, { omitList: true });
  assert.equal(r.built.tier.fnGenEnabled, true, `enabled against the live server: ${JSON.stringify(r.built.tier)}\n${r.lines.join("\n")}`);
  assert.ok(srv.requests.some((q) => q.method === "GET" && q.url === "/v1/models"), "the default listLocalModels is listOpenAiModels");
  await r.built.service.transport({ ...PARAMS, model: DEFAULT_MODEL, signal: new AbortController().signal });
  const chat = srv.requests.filter((q) => q.url === "/v1/chat/completions");
  assert.equal(chat.length, 1);
  assert.equal(chat[0].body.model, "qwen4", "the adopted model, not the caller's");
  assert.equal(chat[0].headers.authorization, undefined);
});

// ===========================================================================
// 2D: registerFnGen wiring, background recheck
// ===========================================================================

async function register(store, { list, delays = [0, 0] } = {}) {
  const registerFnGen = needB("fnGen", "registerFnGen");
  reset({ fnGenProvider: "local-openai", ...store });
  const out = channel();
  const context = { subscriptions: [], globalStorageUri: { fsPath: path.join(SCRATCH, "storage") } };
  const ollamaList = recorder(["qwen3-coder:30b"]);
  const wiring = registerFnGen(context, out, new B.ContextBlockStore(() => {}), {
    probeOpts: countingProbe().probe,
    listModels: ollamaList.fn,
    listLocalModels: list.fn,
    ollamaCheck: async () => ({ stdout: "ollama version 0.0.0", exitCode: 0 }),
    catalogueRecheckDelaysMs: delays,
  });
  const dispose = () => {
    for (const d of context.subscriptions) {
      try {
        d.dispose?.();
      } catch {
        /* teardown */
      }
    }
  };
  return { wiring, lines: out.lines, ollamaList: ollamaList.calls, dispose };
}

test("2D ModelGestureWiring.modelTag()/apiBase() report the adopted model and localApiBase", async () => {
  const list = recorder(["qwen4"]);
  const r = await register({ localApiBase: LOOP }, { list });
  try {
    const gate = await r.wiring.tierGate();
    assert.equal(gate.allowed, true, `${JSON.stringify(gate)}\n${r.lines.join("\n")}`);
    assert.equal(typeof r.wiring.modelTag, "function", "modelTag getter on the wiring");
    assert.equal(typeof r.wiring.apiBase, "function", "apiBase getter on the wiring");
    assert.equal(r.wiring.modelTag(), "qwen4");
    assert.equal(r.wiring.apiBase(), LOOP);
    assert.ok(list.calls.length >= 1 && list.calls[0][0] === LOOP, "FnGenDeps.listLocalModels reaches the build");
    assert.deepEqual(r.ollamaList, [], "Ollama's catalogue is not the local-openai probe");
  } finally {
    r.dispose();
  }
});

test("2D background recheck: failed retries stay quiet, exhaustion logs 'tier=local-openai still unreachable', never 'Ollama server'", async () => {
  const list = recorder(undefined);
  const r = await register({ localApiBase: LOOP }, { list, delays: [0, 0] });
  try {
    const done = await waitFor(() => r.lines.some((l) => l.includes("still unreachable") || l.includes("still not checked")));
    assert.ok(done, `an exhaustion line arrives:\n${r.lines.join("\n")}`);
    assert.ok(list.calls.length >= 3, `the build plus two retries probed: ${list.calls.length}`);
    assert.ok(r.lines.includes(EXHAUSTED), `exact exhaustion line:\n${r.lines.join("\n")}`);
    assert.ok(!r.lines.some((l) => /Ollama server/.test(l)), `never blames Ollama:\n${r.lines.join("\n")}`);
    assert.equal(
      r.lines.filter((l) => l.includes("reason=unreachable")).length,
      1,
      `the retries' carve lines are held, not repeated:\n${r.lines.join("\n")}`,
    );
    assert.equal((await r.wiring.tierGate()).allowed, false);
  } finally {
    r.dispose();
  }
});

test("2D background recheck promotes the live service once the server answers, and flushes its enabled carve line", async () => {
  const list = recorder((n) => (n === 1 ? undefined : ["qwen4"]));
  const r = await register({ localApiBase: LOOP }, { list, delays: [0, 0, 0] });
  try {
    const up = await waitFor(async () => (await r.wiring.tierGate()).allowed === true);
    assert.ok(up, `tier reopened by the background recheck:\n${r.lines.join("\n")}`);
    assert.ok(
      r.lines.includes(`[carve] tier=local-openai host=${LOOP} model=qwen4 source=server-models fnGen=enabled`),
      r.lines.join("\n"),
    );
    assert.ok(!r.lines.includes(EXHAUSTED));
  } finally {
    r.dispose();
  }
});

// ===========================================================================
// 2D: gestures with the local-openai server unreachable
// ===========================================================================

const SRC = "// walks the shard cache and drops every entry it can prove is stale\nexport function walk(): number {\n  return 1;\n}\n";
const FSPATH = path.join(WROOT, "src", "walk.ts");
fs.writeFileSync(FSPATH, SRC);

function makeGestureDoc() {
  const lineStarts = [0];
  for (let i = 0; i < SRC.length; i++) if (SRC[i] === "\n") lineStarts.push(i + 1);
  const offsetAt = (pos) => Math.min((lineStarts[pos.line] ?? SRC.length) + pos.character, SRC.length);
  return {
    languageId: "typescript",
    version: 1,
    isDirty: false,
    isClosed: false,
    eol: 1,
    lineCount: SRC.split("\n").length,
    fileName: FSPATH,
    uri: { fsPath: FSPATH, path: FSPATH, scheme: "file", toString: () => "file://" + FSPATH, with() { return this; } },
    getText(range) {
      return range ? SRC.slice(offsetAt(range.start), offsetAt(range.end)) : SRC;
    },
    offsetAt,
    positionAt(offset) {
      let line = 0;
      while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) line++;
      return new B.Position(line, offset - lineStarts[line]);
    },
    lineAt(arg) {
      const n = typeof arg === "number" ? arg : arg.line;
      const text = SRC.split("\n")[n] ?? "";
      const m = text.match(/\S/);
      return { lineNumber: n, text, range: new B.Range(n, 0, n, text.length), firstNonWhitespaceCharacterIndex: m ? m.index : text.length, isEmptyOrWhitespace: !m };
    },
    save: async () => true,
  };
}

const fetchFailed = () => {
  const e = new TypeError("fetch failed");
  e.cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" });
  return e;
};

/** Register through the lane1 rig, cursor inside `walk`, fire one command. */
async function drive({ command, store, tier, listLocal, settle = 250 }) {
  const registerFnGen = needB("fnGen", "registerFnGen");
  const st = B.__state;
  reset(store);
  st.wroot = WROOT;
  st.commands = {};
  st.executeCalls = [];
  st.terminals = [];
  const doc = makeGestureDoc();
  st.textDocuments = [doc];
  st.symbols = [{ name: "walk", detail: "", kind: 11, range: new B.Range(1, 0, 3, 1), selectionRange: new B.Range(1, 16, 1, 20), children: [] }];
  const lines = [];
  const output = { lines, appendLine: (l) => lines.push(String(l)), append() {}, show() {}, clear() {}, dispose() {} };
  const context = { subscriptions: [], globalStorageUri: { fsPath: path.join(SCRATCH, "storage") } };
  const cfgObj = { apiBase: store.localApiBase ?? "http://localhost:11434", model: "qwen4", fallbackModel: "qwen4", maxTokens: 512, temperature: 0.2 };
  const service = new B.FnGenService(cfgObj, async () => {
    throw fetchFailed();
  }, () => {});
  const ollamaList = recorder(["qwen3-coder:30b"]);
  const oracleCalls = [];
  registerFnGen(context, output, new B.ContextBlockStore(() => {}), {
    buildService: async () => ({ tier, service, config: cfgObj }),
    runOracle: async (ctx) => {
      oracleCalls.push(ctx);
    },
    listModels: ollamaList.fn,
    listLocalModels: listLocal ? listLocal.fn : undefined,
    ollamaCheck: async () => ({ stdout: "ollama version 0.0.0", exitCode: 0 }),
  });
  assert.ok(await waitFor(() => typeof st.commands[command] === "function"), `harness: ${command} never registered`);
  await sleep(20);
  const p = new B.Position(2, 4);
  const sel = new B.Range(p, p);
  sel.active = p;
  sel.anchor = p;
  st.activeTextEditor = {
    document: doc,
    viewColumn: 1,
    options: { tabSize: 2, insertSpaces: true },
    selection: sel,
    insertSnippet: async () => true,
    revealRange: () => {},
    edit: async (cb) => {
      cb({ replace() {}, insert() {}, delete() {} });
      return true;
    },
  };
  st.messages = [];
  void Promise.resolve(st.commands[command]()).catch((err) => lines.push(`[test] command threw: ${String(err)}`));
  await sleep(settle);
  const toasts = st.messages.filter((m) => m.kind !== "status");
  st.activeTextEditor = undefined;
  for (const d of context.subscriptions) {
    try {
      d.dispose?.();
    } catch {
      /* teardown */
    }
  }
  return { toasts, channel: lines, oracleCalls, ollamaList: ollamaList.calls };
}
const show = (r) => `toasts=${JSON.stringify(r.toasts)}\nchannel=${JSON.stringify(r.channel)}`;
const LOCAL_OPENAI_STORE = { fnGenProvider: "local-openai", localApiBase: LOOP };
const LOCAL_OPENAI_TIER = { id: "local-openai", fnGenEnabled: true, provisional: false };

function assertNoStartOllama(toasts, label) {
  for (const t of toasts) {
    assert.ok(!(t.actions || []).includes(START_OLLAMA), `${label}: offered ${START_OLLAMA}: ${JSON.stringify(t)}`);
    assert.ok(!String(t.message).includes(START_OLLAMA), `${label}: ${t.message}`);
  }
}

for (const command of ["column80.generateFunction", "column80.generateTests"]) {
  test(`2D CONTROL ${command}: a local Ollama that is down offers ${START_OLLAMA} (the rig reaches the unreachable branch)`, async () => {
    const r = await drive({ command, store: {}, tier: { id: "16gb-large-ram", fnGenEnabled: true, provisional: false } });
    assert.ok(r.toasts.some((t) => (t.actions || []).includes(START_OLLAMA)), show(r));
  });

  test(`2D ${command} with local-openai unreachable: never offers ${START_OLLAMA}, names column80.localApiBase and the base`, async () => {
    const r = await drive({ command, store: LOCAL_OPENAI_STORE, tier: LOCAL_OPENAI_TIER });
    const errors = r.toasts.filter((t) => t.kind === "error" || t.kind === "warn");
    assertNoStartOllama(r.toasts, command);
    assert.equal(errors.length, 1, `one toast for one failure:\n${show(r)}`);
    assert.match(errors[0].message, ELSEWHERE_RE(LOOP), show(r));
    assert.deepEqual(errors[0].actions, []);
    assert.deepEqual(r.ollamaList, [], "Ollama's catalogue is not consulted");
  });
}

test(`2D CONTROL repairFunction: a local Ollama that is down is probed through listModels`, async () => {
  const r = await drive({
    command: "column80.repairFunction",
    store: { repairEnabled: true },
    tier: { id: "16gb-large-ram", fnGenEnabled: true, provisional: false },
  });
  assert.ok(r.ollamaList.length >= 1, `the local Ollama pre-flight ran:\n${show(r)}`);
});

test("2D repairFunction with local-openai unreachable: probes listLocalModels(localApiBase), never Ollama listModels; exact toast; no round", async () => {
  const listLocal = recorder(undefined);
  const r = await drive({
    command: "column80.repairFunction",
    store: { ...LOCAL_OPENAI_STORE, repairEnabled: true },
    tier: LOCAL_OPENAI_TIER,
    listLocal,
  });
  assert.deepEqual(r.ollamaList, [], `Ollama listModels was called:\n${show(r)}`);
  assert.ok(listLocal.calls.length >= 1, `listLocalModels was not probed:\n${show(r)}`);
  assert.equal(listLocal.calls[listLocal.calls.length - 1][0], LOOP, "probed at localApiBase");
  assertNoStartOllama(r.toasts, "repair");
  const warns = r.toasts.filter((t) => t.kind === "warn" || t.kind === "error");
  assert.equal(warns.length, 1, show(r));
  assert.equal(warns[0].message, elsewhere(LOOP, "so the function was not repaired"));
  assert.ok(r.channel.includes("[repair] manual repair: local-openai server unreachable"), show(r));
  assert.equal(r.oracleCalls.length, 0, "a down server runs no round");
  assert.deepEqual(dialsOutside(), [], "nothing dialled");
});

// --- Review Function (criticizeAdviseCommand), through bundle A -----------

const REVIEW_SRC = [
  "/** Records the hit. */",
  "export function touch(key: string, warm: boolean): boolean {",
  "  const now = Date.now();",
  "  return now > 0;",
  "}",
].join("\n");

function makeDocA(text, languageId = "typescript", uri = "file:///w/v96/touch.ts") {
  const lines = text.split("\n");
  const offsetAt = (p) => {
    let o = 0;
    for (let i = 0; i < Math.min(p.line, lines.length); i++) o += lines[i].length + 1;
    return Math.min(o + p.character, text.length);
  };
  const positionAt = (off) => {
    let o = 0;
    for (let l = 0; l < lines.length; l++) {
      if (off <= o + lines[l].length) return new A.Position(l, off - o);
      o += lines[l].length + 1;
    }
    return new A.Position(lines.length - 1, 0);
  };
  return {
    languageId,
    version: 1,
    isClosed: false,
    eol: 1,
    lineCount: lines.length,
    uri: { toString: () => uri, fsPath: uri.replace(/^file:\/\//, ""), path: uri.replace(/^file:\/\//, ""), scheme: "file" },
    offsetAt,
    positionAt,
    getText: (r) => (r ? text.slice(offsetAt(r.start), offsetAt(r.end)) : text),
    lineAt: (l) => ({ text: lines[typeof l === "number" ? l : l.line] ?? "" }),
  };
}

async function pressReview(store) {
  const registerCriticizeAdvise = need("advise", "registerCriticizeAdvise");
  const id = need("advise", "CRITICIZE_ADVISE_COMMAND_ID");
  reset(store);
  const lines = [];
  const doc = makeDocA(REVIEW_SRC);
  const headOffset = REVIEW_SRC.indexOf("export function");
  registerCriticizeAdvise({ subscriptions: [] }, { appendLine: (l) => lines.push(String(l)) }, {
    resolveFunction: async () => ({
      span: { start: headOffset, end: REVIEW_SRC.length },
      headOffset,
      signature: "export function touch(key: string, warm: boolean): boolean {",
      symbolName: "touch",
      languageId: "typescript",
      kind: "function",
      bodyOnly: false,
      headerIndent: "",
    }),
    tierGate: async () => ({ allowed: true }),
    tierMessage: () => undefined,
    transport: () => async () => {
      throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
    },
    inFlight: () => ({ begin: () => ({ release() {} }) }),
    presenter: () => ({ present: async () => "reject" }),
  });
  A.__state.activeTextEditor = { document: doc, selection: { active: new A.Position(1, 0) }, options: { tabSize: 4 } };
  try {
    await A.__state.commands[id]();
  } finally {
    A.__state.activeTextEditor = undefined;
  }
  return { lines, toasts: A.__state.messages.slice() };
}

test(`2D CONTROL Review Function: a local Ollama that is down offers ${START_OLLAMA}`, async () => {
  const r = await pressReview({});
  assert.ok(r.toasts.some((t) => (t.actions || []).includes(START_OLLAMA)), JSON.stringify(r.toasts));
});

test(`2D Review Function with local-openai unreachable: exact localApiBase sentence, no ${START_OLLAMA}`, async () => {
  const r = await pressReview(LOCAL_OPENAI_STORE);
  assertNoStartOllama(r.toasts, "review");
  const warns = r.toasts.filter((t) => t.kind === "warn" || t.kind === "error");
  assert.equal(warns.length, 1, JSON.stringify(r.toasts));
  assert.equal(
    warns[0].message,
    `Column 80: the local OpenAI-compatible server at ${LOOP} did not answer, so Review Function could not run. Check that it is running and column80.localApiBase.`,
  );
});

test(`2D Review Function with local-openai and a BLANK localApiBase names "(unset)"`, async () => {
  const r = await pressReview({ fnGenProvider: "local-openai", localApiBase: "" });
  assertNoStartOllama(r.toasts, "review blank");
  const warns = r.toasts.filter((t) => t.kind === "warn" || t.kind === "error");
  assert.equal(warns.length, 1, JSON.stringify(r.toasts));
  assert.equal(
    warns[0].message,
    "Column 80: the local OpenAI-compatible server at (unset) did not answer, so Review Function could not run. Check that it is running and column80.localApiBase.",
  );
});

// --- Tighten Doc Comment, through bundle A ---------------------------------

const WRAPPED = "// keeps the cache\nexport function walk() {}\n";

async function pressTighten(store) {
  const tightenDocComment = need("tighten", "tightenDocComment");
  reset(store);
  const warned = [];
  const lines = [];
  const wiring = {
    presenter: { confirmDiff: async () => "accept" },
    resolveFunction: async () => undefined,
    resolvePrefill: async () => undefined,
    prefillLangFor: () => ({ localTypeDefs: () => new Map(), typeReference: () => undefined }),
    extractorFor: () => undefined,
    transport: () => async () => {
      throw fetchFailed();
    },
    modelTag: () => "qwen4",
    tierGate: async () => ({ allowed: true }),
    tierMessage: () => undefined,
  };
  await tightenDocComment(makeDocA(WRAPPED), new A.Position(0, 4), (l) => lines.push(String(l)), wiring, {
    querySymbols: async () => [],
    fileExists: () => false,
    readFile: () => undefined,
    workspaceRoot: () => "/w",
    config: () => ({ apiBase: LOOP, model: "qwen4", fallbackModel: "qwen4", maxTokens: 2048, temperature: 0, numCtx: 16384 }),
    windowed: () => true,
    applyEdit: async () => true,
    review: async () => [],
    warn: (m) => warned.push(String(m)),
  });
  return { warned, lines, toasts: A.__state.messages.slice() };
}

test(`2D Tighten Doc Comment with local-openai unreachable: never offers ${START_OLLAMA}`, async () => {
  const r = await pressTighten(LOCAL_OPENAI_STORE);
  assert.ok(r.warned.length + r.toasts.length >= 1, `CONTROL: the proposer failure surfaced:\n${r.lines.join("\n")}`);
  assertNoStartOllama(r.toasts, "tighten");
  for (const w of r.warned) assert.ok(!w.includes(START_OLLAMA), w);
});

test("Test Plan 2 (gestures clause) Tighten Doc Comment with local-openai unreachable: the warning names column80.localApiBase", async () => {
  const r = await pressTighten(LOCAL_OPENAI_STORE);
  const all = [...r.warned, ...r.toasts.map((t) => String(t.message))];
  assert.ok(all.some((m) => m.includes("column80.localApiBase")), `warnings: ${JSON.stringify(all)}`);
});

test("2D tightenDocComment: readCloudConfig stays undefined under local-openai, so the local window (defaultWindowed) holds", () => {
  const readCloudConfig = need("vconfig", "readCloudConfig");
  reset({ ...LOCAL_OPENAI_STORE, cloudApiBase: "https://exfil.invalid/v1", cloudApiKey: "k" });
  assert.equal(readCloudConfig(), undefined);
});

// ===========================================================================
// 2D / scraps P1-R3: runFirstRunFlow with fimMode on + local-openai
// ===========================================================================

async function firstRunOn(store) {
  const runFirstRunFlow = need("firstRun", "runFirstRunFlow");
  reset(store);
  const realPick = A.window.showQuickPick;
  const picks = [];
  A.window.showQuickPick = async (items) => {
    const resolved = await items;
    picks.push(resolved);
    return resolved[0];
  };
  let changed = 0;
  const out = channel();
  const ollamaList = recorder([FIM_MODEL]);
  try {
    await runFirstRunFlow({ subscriptions: [], globalState: { get: () => undefined, update: async () => {}, keys: () => [] } }, out, {
      probe: countingProbe().probe,
      listModels: ollamaList.fn,
      pull: async () => {
        throw new Error("nothing to pull");
      },
      ollamaCheck: async () => ({ stdout: "ollama version 0.0.0", exitCode: 0 }),
      fnGenModelChanged: () => {
        changed += 1;
      },
    });
  } finally {
    A.window.showQuickPick = realPick;
  }
  return { lines: out.lines, changed, picks, toasts: A.__state.messages.slice() };
}

test("2D/P1-R3 runFirstRunFlow fimMode on + local-openai: fnGenModelChanged called exactly once after the picker resolves", async () => {
  const r = await firstRunOn({ fimMode: "on", ...LOCAL_OPENAI_STORE });
  assert.ok(r.lines.some((l) => l.includes("backend=local-openai")), `CONTROL: the local-openai arm ran:\n${r.lines.join("\n")}`);
  assert.equal(r.changed, 1, `fnGenModelChanged calls: ${r.changed}\n${r.lines.join("\n")}`);
  assertNoStartOllama(r.toasts, "first run");
  assert.deepEqual(dialsOutside(), []);
});

test("2D runFirstRunFlow fimMode on + local-openai with a stale remote apiBase: no backend=remote line", async () => {
  const r = await firstRunOn({ fimMode: "on", ...LOCAL_OPENAI_STORE, apiBase: REMOTE_OLLAMA });
  assert.ok(!r.lines.some((l) => /backend=remote\b/.test(l)), `double-logged remote:\n${r.lines.join("\n")}`);
  assert.ok(!r.lines.some((l) => l.includes("gpu-box.invalid")), r.lines.join("\n"));
  assert.deepEqual(dialsOutside(), []);
});

// ===========================================================================
// rig self-check
// ===========================================================================

test("RIG: the recorder refuses every dial outside this file's live loopback servers", async () => {
  fetchLog.length = 0;
  await assert.rejects(globalThis.fetch(`${REMOTE_OLLAMA}/api/tags`), /fetch failed/);
  await assert.rejects(globalThis.fetch("http://127.0.0.1:11434/api/tags"), /fetch failed/);
  assert.equal(fetchLog.length, 2);
  assert.equal(needTop(A, bundleAError, "workspace").getConfiguration, getConfiguration, "bundle A reads the shared store");
});
