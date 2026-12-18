// session-v96 phase 1, white-box: `column80.fimMode: "off"` (fn-gen-only mode).
//
// Covers goal.md Test Plan item 1: the carve release in core, the inert FIM
// provider, the config-change scope drop and the toggle refusal at activation,
// the dictation refusal precedence and mid-take guard, and the first-run flow's
// zero-Ollama short-circuit.
//
// Hermetic: the shared activation stub stands in for vscode, the hardware probe,
// listModels and pull are injected on every first-run row, and `fetch` is
// counted (and refused) wherever a row claims zero network.
//
// Run: SKIP_LIVE=1 node --test test/impl-v96-p1-fim-off.test.cjs
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { bundleCore } = require("./.blind-util.cjs");
const { bundleActivation } = require("./.activation-stub.cjs");

const core = bundleCore(
  "impl-v96-p1-core",
  `export { computeTier, selectionForTier, tierLogLine, TIER_TABLE } from "../src/core/tiers";
export { reduce, IDLE } from "../src/core/dictationGesture";
export { refusalSentence } from "../src/core/dictation";
`,
);
const { computeTier, selectionForTier, tierLogLine, reduce, IDLE, refusalSentence } = core.mod;

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "impl-v96-p1-"));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");
const built = bundleActivation(
  "impl-v96-p1",
  `export { Dictation, refusalStatusText } from "../src/vscode/dictation";
export { runFirstRunFlow } from "../src/vscode/firstRun";
export { warnIfFimNotReady, resolveToggleWhileEnabled } from "../src/vscode/extension";
export { readConfig, readCloudConfig, readLocalOpenAiConfig } from "../src/vscode/config";
export { window, workspace } from "vscode";
`,
);
const {
  activate,
  providerModule,
  Dictation,
  refusalStatusText,
  runFirstRunFlow,
  warnIfFimNotReady,
  resolveToggleWhileEnabled,
  readConfig,
  readCloudConfig,
  readLocalOpenAiConfig,
  window,
  workspace,
  __state,
  Position,
} = built.mod;

test.after(() => {
  core.cleanup();
  built.cleanup();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

const FIM_OFF_LINE = "[fim] no ghost: column80.fimMode is off (fn-gen-only mode); said once, and again if turned back on";
const FIM_DISABLED_SENTENCE =
  'Column 80: code-line dictation needs tab completion, and column80.fimMode is off. Set column80.fimMode to "on", or dictate inside a comment or markdown file.';
const TOGGLE_MESSAGE =
  'Column 80: tab completion is disabled by column80.fimMode ("off"). Set column80.fimMode to "on" to re-enable it.';

/** Counts every fetch for the duration of `fn` and refuses it, so a row that
 *  claims zero network fails loudly instead of dialling a real server. */
async function countingFetch(fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    throw new TypeError("fetch failed (test refuses network)");
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
}

function channel() {
  const lines = [];
  return { lines, output: { appendLine: (l) => lines.push(String(l)), append: () => {} } };
}

// ===========================================================================
// 1B. core: the carve release
// ===========================================================================

test("1B computeTier { fimEnabled: false } strips fnGenNumGpu key-absent on 16gb-large-ram, keeps the model", () => {
  const off = computeTier(16303, 61826, { fimEnabled: false });
  assert.equal(off.id, "16gb-large-ram");
  assert.equal("fnGenNumGpu" in off, false, "the carve is key-absent, never value-undefined");
  assert.equal(off.fnGenModel, "qwen3-coder:30b");
  assert.equal(off.fnGenEnabled, true);
  assert.equal(off.provisional, false);
});

test("1B computeTier is byte-identical when opts are omitted or fimEnabled is true", () => {
  const base = computeTier(16303, 61826);
  assert.equal(base.fnGenNumGpu, 30);
  assert.deepEqual(computeTier(16303, 61826, { fimEnabled: true }), base);
  assert.deepEqual(computeTier(16303, 61826, {}), base);
  for (const [v, r] of [[24576, 32768], [16303, 15900], [8000, 61826], [undefined, undefined]]) {
    assert.deepEqual(computeTier(v, r, { fimEnabled: true }), computeTier(v, r), `vram=${v} ram=${r}`);
  }
});

test("1B selectionForTier { fimEnabled: false } strips the carve and keeps fnGenThink; identical otherwise", () => {
  const off = selectionForTier("16gb-large-ram", { fimEnabled: false });
  assert.equal("fnGenNumGpu" in off, false);
  assert.equal(off.fnGenModel, "qwen3-coder:30b");
  assert.deepEqual(selectionForTier("16gb-large-ram", { fimEnabled: true }), selectionForTier("16gb-large-ram"));
  const big = selectionForTier("24gb", { fimEnabled: false });
  assert.equal(big.fnGenModel, "qwen3.8:27b", "FIM off alone never swaps in the MLX build");
  assert.equal(big.fnGenThink, false);
  const mac = selectionForTier("24gb", { unifiedMemory: true, fimEnabled: false });
  assert.equal(mac.fnGenModel, "qwen3.8:27b-mlx", "unified memory still substitutes with FIM off");
  assert.equal(mac.fnGenThink, false);
});

test("1B tierLogLine appends ' fim=off' iff fimEnabled === false", () => {
  const sel = computeTier(16303, 61826, { fimEnabled: false });
  assert.equal(
    tierLogLine(sel, 16303, 61826, "auto", { fimEnabled: false }),
    "[carve] tier=16gb-large-ram reason=auto vram=16303 ram=61826 numGpu=- fnGen=qwen3-coder:30b provisional=false fim=off",
  );
  const on = computeTier(16303, 61826);
  const plain = tierLogLine(on, 16303, 61826, "auto");
  assert.equal(plain, "[carve] tier=16gb-large-ram reason=auto vram=16303 ram=61826 numGpu=30 fnGen=qwen3-coder:30b provisional=false");
  assert.equal(tierLogLine(on, 16303, 61826, "auto", { fimEnabled: true }), plain);
  assert.equal(tierLogLine(on, 16303, 61826, "auto", {}), plain);
  const mac = computeTier(24576, 24576, { unifiedMemory: true, fimEnabled: false });
  assert.ok(tierLogLine(mac, 24576, 24576, "auto", { fimEnabled: false }).endsWith(" apple-silicon fim=off"));
});

// ===========================================================================
// 1A. config read
// ===========================================================================

test("1A readConfig().fimMode: only an explicit 'off' (any case, trimmed) is off", () => {
  const cases = [
    [undefined, "on"],
    ["on", "on"],
    ["off", "off"],
    [" OFF ", "off"],
    ["Off", "off"],
    ["", "on"],
    ["bogus", "on"],
    [42, "on"],
    [false, "on"],
    [["off"], "on"],
  ];
  for (const [raw, want] of cases) {
    __state.config = raw === undefined ? {} : { fimMode: raw };
    assert.equal(readConfig().fimMode, want, `fimMode=${JSON.stringify(raw)}`);
  }
  __state.config = {};
});

test("1A package.json: column80.fimMode sits beside column80.enabled with aligned enumDescriptions", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  const props = pkg.contributes.configuration.properties;
  const keys = Object.keys(props);
  assert.equal(keys.indexOf("column80.fimMode"), keys.indexOf("column80.enabled") + 1);
  const s = props["column80.fimMode"];
  assert.equal(s.type, "string");
  assert.deepEqual(s.enum, ["on", "off"]);
  assert.equal(s.default, "on");
  assert.equal(s.enumDescriptions.length, 2);
  assert.ok(props["column80.enabled"].description.includes("column80.fimMode"));
});

test("2C seam: readCloudConfig is undefined for local-openai in any case; readLocalOpenAiConfig keeps a blank base", () => {
  for (const provider of ["local-openai", "Local-OpenAI", " LOCAL-OPENAI "]) {
    __state.config = { fnGenProvider: provider, cloudApiBase: "https://leftover.invalid/v1", cloudApiKey: "sk-x" };
    assert.equal(readCloudConfig(), undefined, provider);
    assert.deepEqual(readLocalOpenAiConfig(), { baseUrl: "" });
  }
  __state.config = { fnGenProvider: "local-openai", localApiBase: " http://127.0.0.1:8080/v1 " };
  assert.deepEqual(readLocalOpenAiConfig(), { baseUrl: "http://127.0.0.1:8080/v1" });
  __state.config = { fnGenProvider: "local-openai", localApiBase: 8080 };
  assert.deepEqual(readLocalOpenAiConfig(), { baseUrl: "" });
  __state.config = { fnGenProvider: 42 };
  assert.equal(readCloudConfig(), undefined);
  assert.equal(readLocalOpenAiConfig(), undefined);
  __state.config = { fnGenProvider: "ollama" };
  assert.equal(readLocalOpenAiConfig(), undefined);
  __state.config = { fnGenProvider: "claude-code" };
  assert.equal(readLocalOpenAiConfig(), undefined);
  assert.equal(readCloudConfig().provider, "claude-code");
  __state.config = {};
});

// ===========================================================================
// 1C. the provider
// ===========================================================================

function makeDoc(text, languageId = "typescript", uri = "file:///w/v96/a.ts") {
  const lines = text.split("\n");
  const offset = (p) => {
    const line = Math.max(0, Math.min(p.line, lines.length - 1));
    let n = 0;
    for (let i = 0; i < line; i += 1) n += lines[i].length + 1;
    return n + Math.max(0, Math.min(p.character, lines[line].length));
  };
  return {
    languageId,
    version: 1,
    eol: 1,
    uri: { toString: () => uri, scheme: "file" },
    lineCount: lines.length,
    getText: (range) => (range == null ? text : text.slice(offset(range.start), offset(range.end))),
    lineAt: (n) => {
      const i = typeof n === "number" ? n : n.line;
      const t = lines[i] ?? "";
      return { text: t, range: { start: new Position(i, 0), end: new Position(i, t.length) } };
    },
    offsetAt: offset,
  };
}

/** A provider whose service getter counts: with FIM off nothing may reach it. */
function newProvider() {
  const { lines, output } = channel();
  let serviceAsks = 0;
  let lspAsks = 0;
  const provider = new providerModule.FimCompletionProvider(
    () => {
      serviceAsks += 1;
      throw new Error("the service was reached with fimMode off");
    },
    output,
    () => {
      lspAsks += 1;
    },
  );
  const ask = (doc, line, character, triggerKind = 1) =>
    provider.provideInlineCompletionItems(
      doc,
      new Position(line, character),
      { triggerKind, selectedCompletionInfo: undefined },
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
    );
  return { provider, lines, ask, counts: () => ({ serviceAsks, lspAsks }) };
}

test("1C provider: fimMode off returns undefined on keystrokes with zero service/LSP calls and one log line", async () => {
  __state.config = { fimMode: "off" };
  const h = newProvider();
  const doc = makeDoc("const tiles = 1;\nconst x = ti");
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await h.ask(doc, 1, 12), undefined);
    assert.equal(await h.ask(doc, 1, 12, 0), undefined, "an explicit invoke is refused too");
  }
  assert.deepEqual(h.counts(), { serviceAsks: 0, lspAsks: 0 });
  assert.deepEqual(h.lines, [FIM_OFF_LINE], "one line per transition and nothing else (no [fim] invoked)");
  __state.config = {};
});

test("1C provider: the once-per-transition line re-arms after fimMode goes back on", async () => {
  const h = newProvider();
  const doc = makeDoc("let a = 1;");
  __state.config = { fimMode: "off" };
  await h.ask(doc, 0, 3);
  await h.ask(doc, 0, 3);
  // Back on with keystroke FIM disabled: the enabled gate answers without the service.
  __state.config = { fimMode: "on", enabled: false };
  await h.ask(doc, 0, 3);
  __state.config = { fimMode: "off" };
  await h.ask(doc, 0, 3);
  assert.equal(h.lines.filter((l) => l === FIM_OFF_LINE).length, 2);
  assert.equal(h.counts().serviceAsks, 0);
  __state.config = {};
});

test("1C provider: an armed dictated intent is cleared and answered onServed(false) under fimMode off", async () => {
  __state.config = { fimMode: "off" };
  const h = newProvider();
  const served = [];
  const uri = "file:///w/v96/a.ts";
  h.provider.armIntent({ id: 1, uri, line: 1, comment: "// next", onServed: (ghost) => served.push(ghost) });
  const r = await h.ask(makeDoc("fn a() {\n", "typescript", uri), 1, 0, 0);
  assert.equal(r, undefined);
  assert.deepEqual(served, [false], "the gesture is told nothing was served, exactly once");
  assert.equal(h.provider.pendingIntent, undefined, "no intent leaks to a later request");
  assert.deepEqual(h.counts(), { serviceAsks: 0, lspAsks: 0 });
  __state.config = {};
});

// ===========================================================================
// 1C. activation: config-change scope drop, edit hook, toggle
// ===========================================================================

const activation = (async () => {
  const configHandlers = [];
  const editHandlers = [];
  workspace.onDidChangeConfiguration = (fn) => {
    configHandlers.push(fn);
    return { dispose() {} };
  };
  workspace.onDidChangeTextDocument = (fn) => {
    editHandlers.push(fn);
    return { dispose() {} };
  };
  const proto = providerModule.FimCompletionProvider.prototype;
  const spies = { dropScope: 0, docChanged: 0 };
  const realDrop = proto.dropScope;
  proto.dropScope = function (...args) {
    spies.dropScope += 1;
    return realDrop.apply(this, args);
  };
  const realDoc = proto.onDocumentChanged;
  proto.onDocumentChanged = function (...args) {
    spies.docChanged += 1;
    return realDoc.apply(this, args);
  };
  // openai-compatible with no base: the fn-gen rebuild fails closed with no
  // probe and no network, which keeps activation hermetic.
  __state.config = { fnGenProvider: "openai-compatible", "dictation.enabled": false };
  const mem = { get: (k, f) => (k === "column80.firstRunDone" ? true : f), update: async () => {}, keys: () => [], setKeysForSync() {} };
  const context = {
    subscriptions: [],
    globalState: mem,
    workspaceState: mem,
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {}, onDidChange: () => ({ dispose() {} }) },
    extensionUri: { fsPath: SCRATCH, toString: () => `file://${SCRATCH}` },
    extensionPath: SCRATCH,
    extensionMode: 1,
    asAbsolutePath: (p) => path.join(SCRATCH, p),
    globalStorageUri: { fsPath: SCRATCH, toString: () => `file://${SCRATCH}` },
    logUri: { fsPath: SCRATCH, toString: () => `file://${SCRATCH}` },
    environmentVariableCollection: { replace() {}, append() {}, prepend() {}, clear() {} },
  };
  await activate(context);
  return { configHandlers, editHandlers, spies };
})();

const fireConfig = (h) => {
  for (const fn of h.configHandlers) {
    fn({ affectsConfiguration: (s) => s === "column80" || s.startsWith("column80.") });
  }
};

test("1C onDidChangeConfiguration calls provider.dropScope() when fimMode is off, not when on", async () => {
  const h = await activation;
  const before = h.spies.dropScope;
  __state.config = { fnGenProvider: "openai-compatible", fimMode: "on" };
  fireConfig(h);
  assert.equal(h.spies.dropScope, before, "fimMode on: the scope is left alone");
  __state.config = { fnGenProvider: "openai-compatible", fimMode: "off" };
  fireConfig(h);
  assert.equal(h.spies.dropScope, before + 1);
  __state.config = { fnGenProvider: "openai-compatible" };
});

test("1C onDidChangeTextDocument skips FIM eviction under fimMode off", async () => {
  const h = await activation;
  const edit = {
    contentChanges: [{ range: { start: { line: 0 } }, text: "x" }],
    document: { uri: { scheme: "file", toString: () => "file:///w/v96/b.ts" }, languageId: "typescript" },
  };
  __state.config = { fnGenProvider: "openai-compatible", fimMode: "off" };
  const before = h.spies.docChanged;
  for (const fn of h.editHandlers) fn(edit);
  assert.equal(h.spies.docChanged, before);
  __state.config = { fnGenProvider: "openai-compatible", fimMode: "on" };
  for (const fn of h.editHandlers) fn(edit);
  assert.equal(h.spies.docChanged, before + 1, "CONTROL: fimMode on still evicts");
  __state.config = { fnGenProvider: "openai-compatible" };
});

// A held passive scope with an armed window timer, plus one injection-cache
// entry, seeded straight into the provider's private state.
function seedHeldScope(provider) {
  const stateKey = "file:///w/v96/a.ts\u00001\u00000:16";
  provider.scope.record = { stateKey, text: ".enrollTile", name: "enrollTile", snippet: false, served: true, deadline: 9e15 };
  provider.scope.session = { key: stateKey, initial: ".enrollTile", active: false };
  const timer = { cancelled: 0 };
  provider.cancelExpiry = () => {
    timer.cancelled += 1;
  };
  provider.injectionCache.set("file:///w/v96/other.ts", 1, "// stale block");
  return { stateKey, timer };
}

test("R1 dropScope('fim-off'): drops the scope and its timer, no Escape side effects, honest log", () => {
  const h = newProvider();
  const { timer } = seedHeldScope(h.provider);
  assert.equal(h.provider.dropScope("fim-off"), true);
  assert.equal(h.provider.scope.record, undefined, "the scope is dropped");
  assert.equal(timer.cancelled, 1, "the window timer is cancelled");
  assert.equal(h.provider.cancelExpiry, undefined);
  assert.equal(h.provider.scope.refusedAt, undefined, "no refusal record: nobody pressed Escape");
  assert.notEqual(h.provider.scope.session, undefined, "no widget-session reset");
  assert.equal(h.provider.downgradeNextManual, false, "the next Ctrl+Space is not downgraded");
  assert.deepEqual(h.lines, ["[fim] scope for enrollTile dropped: column80.fimMode is off"]);
});

test("R1 dropScope('fim-off') with no scope held: returns false, logs nothing", () => {
  const h = newProvider();
  assert.equal(h.provider.dropScope("fim-off"), false);
  assert.deepEqual(h.lines, []);
  assert.equal(h.provider.downgradeNextManual, false);
});

test("R1 dropScope() default (the dismissScopedGhost / second-Escape path) is unchanged", () => {
  const h = newProvider();
  const { stateKey, timer } = seedHeldScope(h.provider);
  assert.equal(h.provider.dropScope(), true);
  assert.equal(h.provider.scope.record, undefined);
  assert.equal(timer.cancelled, 1);
  assert.equal(h.provider.scope.refusedAt, stateKey, "Escape stamps the refusal");
  assert.equal(h.provider.scope.session, undefined, "Escape resets the widget session");
  assert.equal(h.provider.downgradeNextManual, true, "Escape disowns the re-render");
  assert.deepEqual(h.lines, ["[fim] scope for enrollTile dismissed by Escape"]);
  assert.equal(h.provider.injectionCache.get("file:///w/v96/other.ts", 1), "// stale block", "Escape leaves the injection cache alone");
  assert.equal(newProvider().provider.dropScope(), false, "CONTROL: no scope held, Escape falls through");
});

test("R4 dropScope('fim-off') empties the injection cache, held scope or not", () => {
  const h = newProvider();
  seedHeldScope(h.provider);
  h.provider.dropScope("fim-off");
  assert.equal(h.provider.injectionCache.get("file:///w/v96/other.ts", 1), undefined);
  const bare = newProvider();
  bare.provider.injectionCache.set("file:///w/v96/other.ts", 1, "// stale block");
  bare.provider.dropScope("fim-off");
  assert.equal(bare.provider.injectionCache.get("file:///w/v96/other.ts", 1), undefined);
});

test("R1+R4 activation: only a flip to fimMode off drops with 'fim-off' and clears the cache", async () => {
  const h = await activation;
  const provider = __state.inlineProviders[__state.inlineProviders.length - 1].provider;
  const reasons = [];
  const realDrop = provider.dropScope;
  provider.dropScope = function (...args) {
    reasons.push(args[0]);
    return realDrop.apply(this, args);
  };
  const KEY = "file:///w/v96/other.ts";
  const cached = () => provider.injectionCache.get(KEY, 1);
  try {
    provider.injectionCache.set(KEY, 1, "// block");
    __state.config = { fnGenProvider: "openai-compatible", fimMode: "on" };
    fireConfig(h);
    assert.equal(cached(), "// block", "a column80 change with fimMode on keeps the cache");
    __state.config = { fnGenProvider: "openai-compatible", fimMode: "off" };
    for (const fn of h.configHandlers) fn({ affectsConfiguration: () => false });
    assert.equal(cached(), "// block", "an unrelated config change keeps the cache");
    assert.deepEqual(reasons, [], "neither drops the scope");
    fireConfig(h);
    assert.deepEqual(reasons, ["fim-off"], "the config flip is not an Escape");
    assert.equal(cached(), undefined, "the flip to off empties the cache");
    assert.equal(provider.downgradeNextManual, false);
  } finally {
    delete provider.dropScope;
    __state.config = { fnGenProvider: "openai-compatible" };
  }
});

test("1C column80.toggle refuses under fimMode off: no write, no listModels, no Start ollama serve", async () => {
  await activation;
  const updates = [];
  const realGet = workspace.getConfiguration;
  workspace.getConfiguration = (section) => {
    const c = realGet(section);
    return { ...c, update: async (k, v) => updates.push([k, v]) };
  };
  __state.config = { fnGenProvider: "openai-compatible", fimMode: "off", enabled: true };
  __state.messages = [];
  const markLines = __state.outputLines.length;
  try {
    const calls = await countingFetch(() => __state.commands["column80.toggle"]());
    assert.deepEqual(calls, [], "the toggle dialled nothing");
  } finally {
    workspace.getConfiguration = realGet;
  }
  assert.deepEqual(updates, [], "column80.enabled is not written");
  assert.deepEqual(__state.messages.map((m) => m.message), [TOGGLE_MESSAGE]);
  assert.ok(!__state.messages.some((m) => m.actions.includes("Start ollama serve")));
  assert.ok(__state.outputLines.slice(markLines).includes("[fim] toggle refused: column80.fimMode is off"));
  __state.config = { fnGenProvider: "openai-compatible" };
});

test("1C warnIfFimNotReady and resolveToggleWhileEnabled return early under fimMode off with zero listModels", async () => {
  __state.config = { fimMode: "off" };
  __state.messages = [];
  let lists = 0;
  const list = async () => {
    lists += 1;
    return undefined;
  };
  const { output } = channel();
  assert.equal(await warnIfFimNotReady(output, list), false);
  assert.equal(await resolveToggleWhileEnabled(output, list), "leave-enabled");
  assert.equal(lists, 0);
  assert.deepEqual(__state.messages, []);
  __state.config = { fimMode: "on" };
  assert.equal(await warnIfFimNotReady(output, list), true, "CONTROL: fimMode on still checks");
  assert.equal(lists, 1);
  __state.config = {};
});

// ===========================================================================
// 1D. dictation
// ===========================================================================

const READY = { remote: false, binaryPresent: true, modelPresent: true, recogniserAlive: true, served: true, commentRow: true, inComment: false };
const press = (ready, languageId = "rust") =>
  reduce(IDLE, { type: "press", site: { uri: "file:///a", line: 3 }, languageId, indentColumns: 0, now: 0, ready, ghostVisible: false });
const refusalOf = (step) => step.actions.find((a) => a.type === "refuse");

test("1D refusalSentence('fim-disabled') and refusalStatusText delegate to the exact sentence", () => {
  assert.equal(refusalSentence("fim-disabled"), FIM_DISABLED_SENTENCE);
  assert.equal(refusalStatusText("fim-disabled"), FIM_DISABLED_SENTENCE);
});

test("1D precedence: remote -> no-comment-row -> fim-disabled -> not-served -> machine checks", () => {
  assert.equal(refusalOf(press({ ...READY, remote: true, fimDisabled: true })).kind, "remote");
  for (const lang of ["json", "zig"]) {
    const r = refusalOf(press({ ...READY, commentRow: false, served: false, fimDisabled: true }, lang));
    assert.equal(r.kind, "no-comment-row", lang);
    assert.equal(r.detail, lang);
  }
  // fim-disabled fires before every later check, each failing on its own.
  for (const broken of [{ served: false }, { binaryPresent: false }, { modelPresent: false }, { recogniserAlive: false }, {}]) {
    const step = press({ ...READY, ...broken, fimDisabled: true });
    assert.deepEqual(refusalOf(step), { type: "refuse", kind: "fim-disabled" }, JSON.stringify(broken));
    assert.ok(step.actions.some((a) => a.type === "log" && a.line === "[dictate] refused: fim-disabled"));
  }
  assert.equal(press({ ...READY, fimDisabled: false }).state.phase, "arming", "CONTROL: fimDisabled false arms");
  assert.equal(press(READY).state.phase, "arming", "CONTROL: absent fimDisabled arms");
});

test("1D comment-site and prose-site presses arm unchanged under fimDisabled", () => {
  const comment = press({ ...READY, inComment: true, served: false, fimDisabled: true });
  assert.equal(refusalOf(comment), undefined);
  assert.equal(comment.state.phase, "arming");
  assert.equal(comment.state.commentSite, true);
  const prose = press({ ...READY, prose: true, commentRow: false, served: false, fimDisabled: true }, "markdown");
  assert.equal(refusalOf(prose), undefined);
  assert.equal(prose.state.proseSite, true);
  // And the comment take still inserts and tightens: no FIM on that path.
  const step = reduce({ ...comment.state, phase: "finalising" }, { type: "transcript", text: "Returns the tile count.", decodeMs: 5 });
  const kinds = step.actions.map((a) => a.type);
  assert.ok(kinds.includes("insert-comment"), kinds.join(","));
  assert.ok(!kinds.includes("trigger-fim") && !kinds.includes("build-intent"), kinds.join(","));
});

const URI = "file:///w/v96/mod.ts";
function newDictation(output, wiring) {
  const context = { extensionPath: SCRATCH, subscriptions: [], globalStorageUri: { fsPath: SCRATCH } };
  return new Dictation(context, output, wiring ?? { armIntent() {} });
}
function editorAt(line, text, languageId = "typescript") {
  const doc = makeDoc(text, languageId, URI);
  return {
    document: doc,
    selection: { active: new Position(line, text.split("\n")[line]?.length ?? 0) },
    setDecorations() {},
    revealRange() {},
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("1D adapter press: code line under fimMode off refuses fim-disabled before the speech model check", () => {
  __state.config = { fimMode: "off", enabled: false, "dictation.muteSpeakers": false, "dictation.partials": false };
  const { lines, output } = channel();
  const d = newDictation(output);
  const refused = [];
  d.refuse = (kind) => refused.push(kind);
  __state.activeTextEditor = editorAt(1, "fn a() {\n    \n}", "rust");
  d.press();
  assert.deepEqual(refused, ["fim-disabled"], lines.join("\n"));
  assert.equal(d.phase, "idle");
  assert.ok(
    !lines.some((l) => l.includes("keystroke FIM is off (column80.enabled)")),
    "the enabled:false note is not emitted when fimMode is off",
  );
  __state.activeTextEditor = undefined;
  __state.config = {};
});

test("1D adapter press: a comment site under fimMode off is not refused for FIM", () => {
  __state.config = { fimMode: "off", "dictation.muteSpeakers": false, "dictation.partials": false };
  const { lines, output } = channel();
  const d = newDictation(output);
  const refused = [];
  d.refuse = (kind) => refused.push(kind);
  __state.activeTextEditor = editorAt(0, "// Returns the ", "typescript");
  d.press();
  // The scratch dir has no recorder binary, so the comment press gets as far as
  // the machine checks: anything but fim-disabled proves FIM did not gate it.
  assert.equal(refused.length, 1, lines.join("\n"));
  assert.notEqual(refused[0], "fim-disabled");
  __state.activeTextEditor = undefined;
  __state.config = {};
});

test("1D adapter: armAndTrigger under fimMode off dispatches fim-disabled, arms nothing, and leaves requesting", async () => {
  __state.config = { fimMode: "off", "dictation.muteSpeakers": false, "dictation.partials": false };
  const { lines, output } = channel();
  const provider = new providerModule.FimCompletionProvider(() => ({}), output);
  const armed = [];
  const d = newDictation(output, {
    armIntent: (i) => {
      armed.push(i);
      provider.armIntent(i);
    },
    disarmIntent: () => provider.disarmIntent(),
  });
  const refused = [];
  d.refuse = (kind) => refused.push(kind);
  __state.activeTextEditor = editorAt(10, "\n".repeat(30));
  __state.executeCalls = [];
  d.state = { phase: "requesting", site: { uri: URI, line: 10 }, languageId: "typescript", indentColumns: 0, heard: "A point." };
  d.dispatch({ type: "intent", comment: "// A point.", matched: 0, refused: 0 });
  await sleep(20);
  assert.equal(d.phase, "idle", lines.join("\n"));
  assert.deepEqual(refused, ["fim-disabled"]);
  assert.deepEqual(armed, []);
  assert.equal(provider.pendingIntent, undefined);
  assert.equal(__state.executeCalls.filter((c) => c.id === "editor.action.inlineSuggest.trigger").length, 0);
  assert.ok(lines.includes("[dictate] error: tab completion is off (column80.fimMode)"), lines.join("\n"));
  __state.activeTextEditor = undefined;
  __state.config = {};
});

// ===========================================================================
// 1E. first-run flow
// ===========================================================================

function firstRunRig({ vramMB = 16303 } = {}) {
  const counts = { probe: 0, list: 0, pull: 0, changed: 0, quickPicks: 0 };
  const listed = [];
  const pulled = [];
  const deps = {
    probe: {
      runCommand: async () => {
        counts.probe += 1;
        return { stdout: `${vramMB}\n`, exitCode: 0 };
      },
      totalMemBytes: () => 61826 * 1048576,
      platformInfo: () => ({ platform: "linux", arch: "x64" }),
    },
    listModels: async (apiBase) => {
      counts.list += 1;
      listed.push(apiBase);
      return [];
    },
    pull: async (apiBase, model) => {
      counts.pull += 1;
      pulled.push(model);
    },
    ollamaCheck: async () => {
      throw new Error("the ollama PATH check ran");
    },
    fnGenModelChanged: () => {
      counts.changed += 1;
    },
  };
  return { counts, listed, pulled, deps };
}

async function runFlow(config, rig) {
  __state.config = config;
  __state.messages = [];
  const picks = [];
  const realPick = window.showQuickPick;
  window.showQuickPick = async (items) => {
    rig.counts.quickPicks += 1;
    picks.push(items);
    return items[0];
  };
  const { lines, output } = channel();
  let fetches;
  try {
    fetches = await countingFetch(() => runFirstRunFlow({}, output, rig.deps));
  } finally {
    window.showQuickPick = realPick;
    __state.config = {};
  }
  return { lines, fetches, picks, messages: __state.messages };
}

const offerings = (messages) => messages.filter((m) => m.actions.includes("Download")).map((m) => m.message);

for (const [label, config, backend] of [
  ["local-openai", { fimMode: "off", fnGenProvider: "local-openai", localApiBase: "http://127.0.0.1:8080/v1" }, "[carve] fn-gen backend=local-openai host=http://127.0.0.1:8080/v1 (no local fn-gen model pull)"],
  ["cloud", { fimMode: "off", fnGenProvider: "openai", cloudApiKey: "sk-test" }, "[carve] fn-gen backend=cloud provider=openai (no local fn-gen model pull)"],
  ["claude-code", { fimMode: "off", fnGenProvider: "claude-code" }, "[carve] fn-gen backend=cloud provider=claude-code (no local fn-gen model pull)"],
  ["remote Ollama", { fimMode: "off", apiBase: "http://gpu-box.invalid:11434" }, "[carve] fn-gen backend=remote host=http://gpu-box.invalid:11434 (no local fn-gen model pull)"],
]) {
  test(`1E runFirstRunFlow, ${label} + fimMode off: short-circuits before the probe, picker and Ollama`, async () => {
    const rig = firstRunRig();
    const r = await runFlow(config, rig);
    assert.deepEqual(rig.counts, { probe: 0, list: 0, pull: 0, changed: 1, quickPicks: 0 });
    assert.deepEqual(r.fetches, []);
    assert.deepEqual(r.messages, [], "no toast at all, so no Start ollama serve");
    assert.deepEqual(r.lines, [
      "[carve] fim=off (no FIM model pull)",
      backend,
      "[carve] no local Ollama models needed; skipping hardware tier picker and Ollama readiness check",
    ]);
  });
}

test("1E runFirstRunFlow, local Ollama 16gb-large-ram + fimMode off: offers only the 30B, carve released", async () => {
  const rig = firstRunRig();
  const r = await runFlow({ fimMode: "off" }, rig);
  assert.equal(rig.counts.probe, 1);
  assert.equal(rig.counts.quickPicks, 1);
  assert.equal(rig.counts.list, 1);
  assert.deepEqual(offerings(r.messages), ["Column 80: function generation needs its model. Download qwen3-coder:30b?"]);
  assert.ok(r.lines.includes("[carve] fim=off (no FIM model pull)"), r.lines.join("\n"));
  assert.ok(
    r.lines.includes("[carve] tier=16gb-large-ram reason=auto vram=16303 ram=61826 numGpu=- fnGen=qwen3-coder:30b provisional=false fim=off"),
    r.lines.join("\n"),
  );
  assert.ok(!r.messages.some((m) => m.actions.includes("Start ollama serve")));
  const large = r.picks[0].find((i) => i.value === "16gb-large-ram");
  assert.ok(!large.detail.includes("beside"), large.detail);
});

test("1E runFirstRunFlow, local Ollama below-12gb + fimMode off: listModels never called after the pick", async () => {
  const rig = firstRunRig({ vramMB: 8000 });
  const r = await runFlow({ fimMode: "off" }, rig);
  assert.equal(rig.counts.probe, 1);
  assert.equal(rig.counts.list, 0);
  assert.deepEqual(r.messages, []);
  assert.ok(r.lines.includes("[carve] no local Ollama models needed; skipping Ollama readiness check"), r.lines.join("\n"));
  assert.equal(rig.counts.changed, 0, "local Ollama: nothing to re-resolve");
});

test("1E CONTROL runFirstRunFlow, fimMode on + local Ollama: the FIM model is still checked and offered", async () => {
  const rig = firstRunRig();
  const r = await runFlow({}, rig);
  assert.equal(rig.counts.list, 1);
  assert.deepEqual(offerings(r.messages), [
    "Column 80: tab completion needs its model. Download qwen2.5-coder:1.5b-base?",
    "Column 80: function generation needs its model. Download qwen3-coder:30b?",
  ]);
  assert.ok(r.lines.includes("[carve] tier=16gb-large-ram reason=auto vram=16303 ram=61826 numGpu=30 fnGen=qwen3-coder:30b provisional=false"));
  assert.ok(!r.lines.some((l) => l.includes("fim=off")));
});

test("1E fimMode on + local-openai with a leftover remote apiBase: FIM only, no backend=remote double-log", async () => {
  const rig = firstRunRig();
  const r = await runFlow(
    { fnGenProvider: "local-openai", localApiBase: "http://127.0.0.1:8080/v1", apiBase: "http://gpu-box.invalid:11434" },
    rig,
  );
  assert.deepEqual(rig.listed, ["http://localhost:11434"], "FIM's local host is the one asked");
  assert.deepEqual(offerings(r.messages), ["Column 80: tab completion needs its model. Download qwen2.5-coder:1.5b-base?"]);
  assert.ok(r.lines.includes("[carve] fn-gen backend=local-openai host=http://127.0.0.1:8080/v1 (no local fn-gen model pull)"));
  assert.ok(!r.lines.some((l) => l.includes("backend=remote")), r.lines.join("\n"));
  assert.ok(!r.lines.some((l) => l.startsWith("[carve] fn-gen disabled")));
});
