// Blind oracle, session-v96 phase 1: fn-gen-only mode, `column80.fimMode: "off"`.
//
// Written from session-v96/goal.md ONLY: "Invariants", "Phase 1" (1A-1E) and
// "Test Plan & Exit Bars" item 1. Every row names the goal item it pins. The
// implementation was being written concurrently and this oracle never saw it.
//
// WHAT THIS ORACLE READ. The goal; AGENTS.md; package.json; the test harnesses
// test/blind-v55-p8-fim-local.test.cjs, test/.activation-stub.cjs,
// test/blind-v67-p2-adapter.test.cjs and test/impl-v77-p4-lane3.test.cjs (for
// the bundle + `vscode` stub pattern, the Dictation rig and the activation rig).
// From src/, to find the facades and their injection seams:
//   * src/core/tiers.ts: exported signatures, the TierSelection interface, the
//     TIER_TABLE row ids/models, and (more than needed, read while locating the
//     suffix) the bodies of computeTier / selectionForTier / forMemory and the
//     one line of tierLogLine that adds " apple-silicon".
//   * src/core/dictationGesture.ts: the exported types (Readiness, GestureEvent,
//     Action, Step), the signature of `reduce`, and the body of `error()`.
//     `refusalFor` is NOT exported, so it is driven through `reduce` with a
//     `press` event, which is how the adapter reaches it.
//   * src/core/dictation.ts: DictationRefusal and refusalSentence.
//   * src/vscode/config.ts: ExtensionConfig, readConfig/readCloudConfig signatures
//     and the readCloudConfig body.
//   * src/vscode/firstRun.ts: FirstRunDeps, TIER_DESCRIPTIONS, overrideSelection,
//     the resolveTier/runFirstRunFlow signatures, and a grep for "backend=".
//   * src/vscode/extension.ts: the activate wiring around the provider, the
//     onDidChangeConfiguration / onDidChangeTextDocument hooks and the
//     column80.toggle handler; warnIfFimNotReady / resolveToggleWhileEnabled
//     signatures.
//   * src/vscode/completionProvider.ts: ScopeHooks, ArmedIntent, the
//     constructor, the head of provideInlineCompletionItems up to the enabled
//     gate, syncUnservedEpoch, reportDisabled, intentArmedFor.
//   * src/vscode/dictation.ts: the Dictation member list, the constructor,
//     resolvePaths, press(), dispatch(), the head of execute(), startCapture(),
//     triggerFim/focusSiteThenTrigger/armAndTrigger, refuse(), refusalStatusText.
//   * src/vscode/fnGen.ts: the head of buildFnGenService (to learn that a cloud
//     provider skips the hardware probe, which is what keeps `activate` hermetic).
//
// HOW EACH SURFACE IS DRIVEN.
//   * tiers / reduce / refusalSentence / readConfig / runFirstRunFlow /
//     resolveTier / warnIfFimNotReady / resolveToggleWhileEnabled: called
//     directly, every side-effect seam injected.
//   * FimCompletionProvider: constructed with a counting service getter and a
//     counting timer hook; dictated intents armed through its public armIntent.
//   * column80.toggle, onDidChangeConfiguration -> dropScope and
//     onDidChangeTextDocument: through the product's own `activate`, against the
//     shared activation stub, with the subscription hooks captured.
//   * Dictation adapter: the REAL Dictation class. The hermetic seam is the one
//     the existing impl tests use: the recogniser is replaced by a resident
//     object (`d.recogniser`), and `startCapture` is replaced on the instance so
//     a press that proceeds records "capture started" instead of spawning the
//     recorder. The binaries and the speech model are empty files in a scratch
//     dir (press() only stats them). The mid-take guard is reached through
//     `execute({type:"trigger-fim"})`, the action the reducer emits when the
//     intent is ready, with the gesture held in `requesting`.
//
// HERMETIC. No network: globalThis.fetch is replaced for the whole file and
// every call to it is counted and refused. No GPU: every hardware probe is
// injected (runCommand never spawns). No process: the capture binary is never
// started (startCapture is stubbed), and activation runs on a cloud fn-gen
// provider so it never probes hardware. Every host named is under `.invalid`.
//
// [P2-dep] rows use `column80.fnGenProvider: "local-openai"` +
// `column80.localApiBase`, which are phase-2 settings. They may be red until
// phase 2 lands; that is expected and named in the row title.
//
// Run: SKIP_LIVE=1 node --test test/blind-v96-p1-fim-off.test.cjs

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

// ---------------------------------------------------------------------------
// hermetic network guard, installed before anything is bundled or activated
// ---------------------------------------------------------------------------

const fetchCalls = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  throw new Error(`blind-v96-p1: network refused (${String(url)})`);
};

// ---------------------------------------------------------------------------
// scratch native dir: empty files press() stats; nothing here is ever executed
// ---------------------------------------------------------------------------

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "blind-v96-p1-"));
const EMPTY_DIR = path.join(SCRATCH, "empty");
const READY_DIR = path.join(SCRATCH, "ready");
fs.mkdirSync(EMPTY_DIR, { recursive: true });
fs.mkdirSync(READY_DIR, { recursive: true });
const exe = process.platform === "win32" ? ".exe" : "";
fs.writeFileSync(path.join(READY_DIR, `column80-capture${exe}`), "");
fs.writeFileSync(path.join(READY_DIR, `whisper-server${exe}`), "");
const MODEL_PRESENT = path.join(SCRATCH, "base.en.bin");
const MODEL_ABSENT = path.join(SCRATCH, "missing-base.en.bin");
fs.writeFileSync(MODEL_PRESENT, "");
process.env.COLUMN80_NATIVE_DIR = EMPTY_DIR;
process.env.COLUMN80_WHISPER_MODEL = MODEL_ABSENT;
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");

// ---------------------------------------------------------------------------
// the bundle, guarded so a build failure reports on every row, not as a crash
// ---------------------------------------------------------------------------

let M = {};
let bundleError;
let cleanup = () => {};
try {
  const { bundleActivation } = require("./.activation-stub.cjs");
  const built = bundleActivation(
    "blind-v96-p1",
    `export { computeTier, selectionForTier, tierLogLine, TIER_TABLE } from "../src/core/tiers";
export { reduce, IDLE } from "../src/core/dictationGesture";
export { refusalSentence } from "../src/core/dictation";
export { DEFAULT_FIM_CONFIG, DEFAULT_FNGEN_CONFIG } from "../src/core/config";
export { readConfig } from "../src/vscode/config";
export { runFirstRunFlow, resolveTier } from "../src/vscode/firstRun";
export { warnIfFimNotReady, resolveToggleWhileEnabled } from "../src/vscode/extension";
export { FimCompletionProvider } from "../src/vscode/completionProvider";
export { Dictation, refusalStatusText } from "../src/vscode/dictation";
export { window, workspace, env, commands } from "vscode";\n`,
  );
  M = built.mod;
  cleanup = built.cleanup;
} catch (err) {
  bundleError = err;
}

test.after(() => {
  globalThis.fetch = originalFetch;
  cleanup();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

/** The named export, or an assertion failure that says the bundle or the
 *  export is missing. Keeps a build failure to a red row, never a crash. */
function need(name) {
  if (bundleError !== undefined) {
    assert.fail(`bundle failed, so ${name} is unreachable: ${String(bundleError && bundleError.message ? bundleError.message : bundleError)}`);
  }
  const v = M[name];
  if (v === undefined) {
    assert.fail(`not exported at bundle time: ${name}`);
  }
  return v;
}

// ---------------------------------------------------------------------------
// constants from the contract
// ---------------------------------------------------------------------------

const FIM_MODEL = "qwen2.5-coder:1.5b-base";
const FNGEN_MODEL = "qwen3-coder:30b";
const REMOTE = "http://gpu-box.invalid:11434";
const LOOPBACK_OPENAI = "http://127.0.0.1:8080/v1";
const FIM_DISABLED_SENTENCE =
  'Column 80: code-line dictation needs tab completion, and column80.fimMode is off. Set column80.fimMode to "on", or dictate inside a comment or markdown file.';
const FIM_OFF_LOG = "[fim] no ghost: column80.fimMode is off (fn-gen-only mode); said once, and again if turned back on";
const TOGGLE_LOG = "[fim] toggle refused: column80.fimMode is off";
const TOGGLE_MESSAGE =
  'Column 80: tab completion is disabled by column80.fimMode ("off"). Set column80.fimMode to "on" to re-enable it.';
const EXAMPLE_TIER_LINE =
  "[carve] tier=16gb-large-ram reason=auto vram=16303 ram=61826 numGpu=- fnGen=qwen3-coder:30b provisional=false fim=off";
const FIM_OFF_CARVE = "[carve] fim=off (no FIM model pull)";
const NO_OLLAMA_SHORT = "[carve] no local Ollama models needed; skipping hardware tier picker and Ollama readiness check";
const NO_OLLAMA_POST = "[carve] no local Ollama models needed; skipping Ollama readiness check";
const START_OLLAMA = "Start ollama serve";
const TIER_IDS = ["24gb", "16gb-large-ram", "16gb-low-ram", "below-12gb"];

// ---------------------------------------------------------------------------
// the shared rig: configuration store, messages, status bar, quick picks
// ---------------------------------------------------------------------------

const cfg = { store: {} };
const messages = [];
const statusMessages = [];
const quickPicks = [];
let quickPickImpl = async () => undefined;
const configHandlers = [];
const docChangeHandlers = [];

if (bundleError === undefined) {
  const { workspace, window } = M;
  workspace.getConfiguration = (section) => {
    const full = (key) => (section ? `${section}.${key}` : key);
    return {
      get: (key, fallback) => {
        const k = full(key);
        return k in cfg.store ? cfg.store[k] : fallback;
      },
      has: (key) => full(key) in cfg.store,
      inspect: () => undefined,
      update: async (key, value, target) => {
        cfg.updates.push({ key: full(key), value, target });
        cfg.store[full(key)] = value;
      },
    };
  };
  workspace.onDidChangeConfiguration = (fn) => {
    configHandlers.push(fn);
    return { dispose() {} };
  };
  workspace.onDidChangeTextDocument = (fn) => {
    docChangeHandlers.push(fn);
    return { dispose() {} };
  };
  const record = (kind) => async (message, ...actions) => {
    messages.push({ kind, message: String(message), actions: actions.filter((a) => typeof a === "string") });
    // Click Download on any download offer; dismiss everything else. Never
    // click "Start ollama serve": a row that sees it offered fails on that.
    return actions.includes("Download") ? "Download" : undefined;
  };
  window.showInformationMessage = record("info");
  window.showWarningMessage = record("warn");
  window.showErrorMessage = record("error");
  window.showQuickPick = async (items, opts) => {
    const resolved = await items;
    quickPicks.push({ items: resolved, opts });
    return quickPickImpl(resolved, opts);
  };
  window.setStatusBarMessage = (text) => {
    statusMessages.push(String(text));
    return { dispose() {} };
  };
}

function reset(store = {}) {
  cfg.store = { "column80.dictation.muteSpeakers": false, "column80.dictation.partials": false, ...store };
  cfg.updates = [];
  messages.length = 0;
  statusMessages.length = 0;
  quickPicks.length = 0;
  quickPickImpl = async () => undefined;
  fetchCalls.length = 0;
  if (bundleError === undefined) {
    M.__state.messages = [];
    M.__state.executeCalls = [];
    M.__state.visibleTextEditors = [];
    M.__state.activeTextEditor = undefined;
    delete M.env.remoteName;
  }
}

const channel = () => {
  const lines = [];
  return { lines, appendLine: (l) => lines.push(String(l)), append() {}, show() {}, replace() {}, clear() {}, hide() {}, dispose() {} };
};
const memento = (store = {}) => ({ get: (k) => store[k], update: async (k, v) => { store[k] = v; }, keys: () => Object.keys(store) });
const extContext = () => ({
  subscriptions: [],
  extensionPath: SCRATCH,
  globalStorageUri: { fsPath: SCRATCH },
  globalState: memento({ "column80.firstRunDone": true }),
  workspaceState: memento(),
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const startOllamaOffers = () =>
  messages.filter((m) => m.actions.includes(START_OLLAMA) || m.message.includes(START_OLLAMA));

/** A probe that counts every touch and never spawns. */
function countingProbe({ vramStdout = "16303\n", ramMB = 61826, noGpu = false } = {}) {
  const counts = { runCommand: 0, totalMem: 0, platform: 0 };
  return {
    counts,
    probe: {
      runCommand: async () => {
        counts.runCommand += 1;
        if (noGpu) {
          throw Object.assign(new Error("spawn nvidia-smi ENOENT"), { code: "ENOENT" });
        }
        return { stdout: vramStdout, exitCode: 0 };
      },
      totalMemBytes: () => {
        counts.totalMem += 1;
        return ramMB * 1048576;
      },
      platformInfo: () => {
        counts.platform += 1;
        return { platform: "linux", arch: "x64" };
      },
    },
  };
}

function countingList(answer = []) {
  const calls = [];
  return { calls, fn: async (apiBase) => { calls.push(apiBase); return answer; } };
}

function recordingPull() {
  const calls = [];
  return {
    calls,
    pull: async (apiBase, model, signal, onProgress) => {
      calls.push({ apiBase, model });
      if (typeof onProgress === "function") {
        onProgress(undefined, "pulling manifest");
        onProgress(1, "success");
      }
    },
  };
}

function countingOllamaCheck() {
  const calls = [];
  return { calls, fn: async (...a) => { calls.push(a); return { stdout: "ollama version 0.0.0", exitCode: 0 }; } };
}

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const props = pkg.contributes.configuration.properties;

// ===========================================================================
// 1A: the setting and its config read
// ===========================================================================

test("1A package.json: column80.fimMode is a string enum [on, off], default on, two aligned enumDescriptions", () => {
  const p = props["column80.fimMode"];
  assert.ok(p, "column80.fimMode is contributed");
  assert.equal(p.type, "string");
  assert.deepEqual(p.enum, ["on", "off"]);
  assert.equal(p.default, "on");
  assert.ok(Array.isArray(p.enumDescriptions), "enumDescriptions present");
  assert.equal(p.enumDescriptions.length, 2, "one description per enum value");
  assert.ok(typeof p.description === "string" && p.description.trim() !== "", "a description is present");
});

test("1A package.json: the 'off' enumDescription says comment and markdown/plain-text dictation still work, and the VRAM carve is released", () => {
  const d = props["column80.fimMode"]?.enumDescriptions?.[1] ?? "";
  assert.match(d, /comment/i, d);
  assert.match(d, /markdown|plain/i, d);
  assert.match(d, /VRAM|GPU/i, d);
});

test("1A package.json: column80.fimMode sits right beside column80.enabled", () => {
  const keys = Object.keys(props);
  const a = keys.indexOf("column80.enabled");
  const b = keys.indexOf("column80.fimMode");
  assert.ok(a >= 0 && b >= 0, `both keys present: enabled=${a} fimMode=${b}`);
  assert.equal(Math.abs(a - b), 1, `placed right beside column80.enabled: enabled=${a} fimMode=${b}`);
});

test("1A package.json: column80.enabled's description points at column80.fimMode", () => {
  assert.match(props["column80.enabled"].description, /fimMode/);
});

test("1A readConfig().fimMode: unset reads 'on'", () => {
  const readConfig = need("readConfig");
  reset();
  assert.equal(readConfig().fimMode, "on");
});

for (const [raw, expected, why] of [
  ["on", "on", "the default spelled out"],
  ["off", "off", "the off value"],
  [" OFF ", "off", "trimmed and case-folded"],
  ["Off", "off", "case-folded"],
  ["", "on", "empty degrades to on"],
  ["disabled", "on", "garbage degrades to on"],
  ["offf", "on", "a near-miss is still garbage"],
  [false, "on", "a boolean is not a string"],
  [0, "on", "a number is not a string"],
  [null, "on", "null is not a string"],
  [["off"], "on", "an array is not a string"],
  [{ value: "off" }, "on", "an object is not a string"],
]) {
  test(`1A readConfig().fimMode: ${JSON.stringify(raw)} reads ${JSON.stringify(expected)} (${why})`, () => {
    const readConfig = need("readConfig");
    reset({ "column80.fimMode": raw });
    let got;
    assert.doesNotThrow(() => {
      got = readConfig().fimMode;
    }, "a hand-edited value never throws");
    assert.equal(got, expected);
  });
}

test("1A readConfig(): fimMode is present on default and remote apiBase alike (key-set parity)", () => {
  const readConfig = need("readConfig");
  reset();
  const onDefault = readConfig();
  reset({ "column80.apiBase": REMOTE });
  const onRemote = readConfig();
  assert.ok("fimMode" in onDefault, "fimMode is a key of the config");
  assert.deepEqual(Object.keys(onRemote).sort(), Object.keys(onDefault).sort());
  assert.equal(onRemote.fimMode, onDefault.fimMode);
});

// ===========================================================================
// 1B: releasing the carve in core
// ===========================================================================

const withoutNumGpu = (sel) => {
  const out = { ...sel };
  delete out.fnGenNumGpu;
  return out;
};

test("1B CONTROL: the reference box resolves to 16gb-large-ram carrying fnGenNumGpu 30 with no options", () => {
  const computeTier = need("computeTier");
  const sel = computeTier(16303, 61826);
  assert.equal(sel.id, "16gb-large-ram");
  assert.equal(sel.fnGenNumGpu, 30, "the carve this phase releases");
  assert.equal(sel.fnGenModel, FNGEN_MODEL);
});

test("1B computeTier {fimEnabled:false} on 16gb-large-ram: fnGenNumGpu key ABSENT, everything else identical", () => {
  const computeTier = need("computeTier");
  const base = computeTier(16303, 61826);
  const off = computeTier(16303, 61826, { fimEnabled: false });
  assert.equal("fnGenNumGpu" in off, false, `the key is deleted, not set undefined: ${JSON.stringify(off)}`);
  assert.equal(off.fnGenModel, base.fnGenModel, "fnGenModel kept");
  assert.equal("fnGenThink" in off, "fnGenThink" in base, "fnGenThink presence kept");
  assert.equal(off.fnGenThink, base.fnGenThink, "fnGenThink kept");
  assert.equal(off.provisional, base.provisional, "provisional kept");
  assert.deepStrictEqual(off, withoutNumGpu(base), "the ONLY difference is the absent carve");
});

test("1B selectionForTier {fimEnabled:false}: every tier is its no-option selection minus fnGenNumGpu", () => {
  const selectionForTier = need("selectionForTier");
  for (const id of TIER_IDS) {
    const base = selectionForTier(id);
    const off = selectionForTier(id, { fimEnabled: false });
    assert.equal("fnGenNumGpu" in off, false, `${id}: no carve key with FIM off`);
    assert.deepStrictEqual(off, withoutNumGpu(base), `${id}`);
  }
  assert.equal(selectionForTier("16gb-large-ram", { fimEnabled: false }).fnGenModel, FNGEN_MODEL);
});

test("1B byte-identical: opts omitted, {}, {fimEnabled:true} and {fimEnabled:undefined} all equal today's output", () => {
  const computeTier = need("computeTier");
  const selectionForTier = need("selectionForTier");
  const grid = [
    [undefined, undefined],
    [undefined, 61826],
    [8192, 16384],
    [12288, 8192],
    [16303, 16384],
    [16303, 61826],
    [24576, 65536],
    [49152, 131072],
  ];
  for (const [v, r] of grid) {
    const base = computeTier(v, r);
    for (const opts of [{}, { fimEnabled: true }, { fimEnabled: undefined }]) {
      assert.deepStrictEqual(computeTier(v, r, opts), base, `computeTier(${v}, ${r}, ${JSON.stringify(opts)})`);
    }
  }
  for (const id of TIER_IDS) {
    const base = selectionForTier(id);
    for (const opts of [{}, { fimEnabled: true }]) {
      assert.deepStrictEqual(selectionForTier(id, opts), base, `selectionForTier(${id}, ${JSON.stringify(opts)})`);
    }
  }
  assert.equal(computeTier(16303, 61826, { fimEnabled: true }).fnGenNumGpu, 30, "FIM on keeps the carve");
});

test("1B no aliasing: a fimEnabled:false selection does not strip the carve from later default selections", () => {
  const computeTier = need("computeTier");
  const selectionForTier = need("selectionForTier");
  computeTier(16303, 61826, { fimEnabled: false });
  selectionForTier("16gb-large-ram", { fimEnabled: false });
  assert.equal(computeTier(16303, 61826).fnGenNumGpu, 30);
  assert.equal(selectionForTier("16gb-large-ram").fnGenNumGpu, 30);
});

test("1B disabled tier: {fimEnabled:false} on below-12gb changes nothing (message and fnGenEnabled kept)", () => {
  const computeTier = need("computeTier");
  for (const [v, r] of [[undefined, 61826], [8192, 16384]]) {
    const base = computeTier(v, r);
    assert.equal(base.fnGenEnabled, false, "CONTROL: a disabled tier");
    assert.deepStrictEqual(computeTier(v, r, { fimEnabled: false }), base, `computeTier(${v}, ${r})`);
  }
});

test("1B unifiedMemory unchanged: {unifiedMemory:true} with fimEnabled true/absent/false all equal the unifiedMemory-only result", () => {
  const computeTier = need("computeTier");
  const selectionForTier = need("selectionForTier");
  const mac = computeTier(32768, 32768, { unifiedMemory: true });
  assert.equal(mac.fnGenModel, "qwen3.8:27b-mlx", "CONTROL: the MLX substitution is in force");
  assert.equal("fnGenNumGpu" in mac, false, "CONTROL: no carve on unified memory");
  assert.deepStrictEqual(computeTier(32768, 32768, { unifiedMemory: true, fimEnabled: true }), mac);
  assert.deepStrictEqual(computeTier(32768, 32768, { unifiedMemory: true, fimEnabled: false }), mac, "MLX substitution survives fim=off");
  for (const id of TIER_IDS) {
    const um = selectionForTier(id, { unifiedMemory: true });
    assert.deepStrictEqual(selectionForTier(id, { unifiedMemory: true, fimEnabled: false }), um, id);
    assert.deepStrictEqual(selectionForTier(id, { unifiedMemory: true, fimEnabled: true }), um, id);
  }
  // unifiedMemory:false behaves like omitted, with or without fimEnabled:true
  assert.deepStrictEqual(computeTier(16303, 61826, { unifiedMemory: false, fimEnabled: true }), computeTier(16303, 61826));
});

test("1B tierLogLine: the contract's example line, byte for byte", () => {
  const computeTier = need("computeTier");
  const tierLogLine = need("tierLogLine");
  const sel = computeTier(16303, 61826, { fimEnabled: false });
  assert.equal(tierLogLine(sel, 16303, 61826, "auto", { fimEnabled: false }), EXAMPLE_TIER_LINE);
});

test("1B tierLogLine: ' fim=off' is appended at the END iff fimEnabled === false, for every tier and reason", () => {
  const computeTier = need("computeTier");
  const selectionForTier = need("selectionForTier");
  const tierLogLine = need("tierLogLine");
  const cases = [
    [computeTier(16303, 61826), 16303, 61826],
    [computeTier(16303, 61826, { fimEnabled: false }), 16303, 61826],
    [computeTier(undefined, 61826), undefined, 61826],
    [computeTier(8192, 16384), 8192, 16384],
    ...TIER_IDS.map((id) => [selectionForTier(id), 20000, 40000]),
  ];
  for (const [sel, v, r] of cases) {
    for (const reason of ["auto", "override"]) {
      const base = tierLogLine(sel, v, r, reason);
      assert.ok(!base.includes("fim=off"), `no opts never says fim=off: ${base}`);
      assert.equal(tierLogLine(sel, v, r, reason, { fimEnabled: false }), `${base} fim=off`, `${sel.id}/${reason}`);
      assert.equal(tierLogLine(sel, v, r, reason, { fimEnabled: true }), base, `${sel.id}/${reason} fimEnabled:true`);
      assert.equal(tierLogLine(sel, v, r, reason, {}), base, `${sel.id}/${reason} {}`);
      assert.equal(tierLogLine(sel, v, r, reason, undefined), base, `${sel.id}/${reason} undefined`);
    }
  }
});

test("1B tierLogLine: ' fim=off' comes AFTER the ' apple-silicon' suffix", () => {
  const computeTier = need("computeTier");
  const tierLogLine = need("tierLogLine");
  const sel = computeTier(32768, 32768, { unifiedMemory: true, fimEnabled: false });
  const base = tierLogLine(sel, 32768, 32768, "auto");
  assert.ok(base.endsWith(" apple-silicon"), `CONTROL: the suffix is present: ${base}`);
  const off = tierLogLine(sel, 32768, 32768, "auto", { fimEnabled: false });
  assert.ok(off.endsWith(" apple-silicon fim=off"), off);
  assert.equal(off, `${base} fim=off`);
});

// ===========================================================================
// 1D (core): refusalFor precedence through reduce(), and the sentence
// ===========================================================================

const READY = Object.freeze({
  remote: false,
  binaryPresent: true,
  modelPresent: true,
  recogniserAlive: true,
  served: true,
  commentRow: true,
  inComment: false,
});
const press = (ready, languageId = "typescript") => ({
  type: "press",
  site: { uri: "file:///w/v96/a.ts", line: 3 },
  languageId,
  indentColumns: 0,
  now: 1000,
  ready,
  ghostVisible: false,
});
const refusalOf = (step) => step.actions.find((a) => a.type === "refuse");

function pressStep(ready, languageId) {
  const reduce = need("reduce");
  const IDLE = need("IDLE");
  return reduce(IDLE, press(ready, languageId));
}

test("1D refusalSentence('fim-disabled') is the contract sentence exactly", () => {
  const refusalSentence = need("refusalSentence");
  assert.equal(refusalSentence("fim-disabled"), FIM_DISABLED_SENTENCE);
});

test("1D refusalStatusText('fim-disabled') delegates to the same sentence", () => {
  const refusalStatusText = need("refusalStatusText");
  assert.equal(refusalStatusText("fim-disabled"), FIM_DISABLED_SENTENCE);
});

test("1D CONTROL: a ready code-line press without fimDisabled arms", () => {
  const step = pressStep({ ...READY }, "typescript");
  assert.equal(refusalOf(step), undefined, JSON.stringify(step.actions));
  assert.equal(step.state.phase, "arming");
});

test("1D precedence 1: remote wins over fim-disabled", () => {
  const step = pressStep({ ...READY, remote: true, fimDisabled: true }, "rust");
  assert.equal(refusalOf(step)?.kind, "remote", JSON.stringify(step.actions));
});

for (const lang of ["json", "zig", "yaml"]) {
  test(`1D precedence 2: ${lang} with fimDisabled still refuses no-comment-row first`, () => {
    const step = pressStep({ ...READY, commentRow: false, served: false, fimDisabled: true }, lang);
    assert.equal(refusalOf(step)?.kind, "no-comment-row", JSON.stringify(step.actions));
    assert.notEqual(step.state.phase, "arming");
  });
}

for (const lang of ["rust", "typescript", "go", "python", "csharp"]) {
  test(`1D precedence 3: ${lang} code line, fimDisabled, everything else ready -> fim-disabled`, () => {
    const step = pressStep({ ...READY, fimDisabled: true }, lang);
    assert.deepEqual(refusalOf(step), { type: "refuse", kind: "fim-disabled" }, JSON.stringify(step.actions));
    assert.equal(step.state.phase, "idle", "a refused press does not arm");
    assert.ok(!step.actions.some((a) => a.type === "start-capture"), "no capture on a refused press");
  });
}

for (const [field, value, wouldBe] of [
  ["served", false, "not-served"],
  ["binaryPresent", false, "binary-missing"],
  ["modelPresent", false, "model-missing"],
  ["recogniserAlive", false, "server-down"],
]) {
  test(`1D precedence 3: fim-disabled fires before ${field}=false (would otherwise be ${wouldBe})`, () => {
    const off = pressStep({ ...READY, [field]: value, fimDisabled: true }, "rust");
    assert.equal(refusalOf(off)?.kind, "fim-disabled", JSON.stringify(off.actions));
  });
}

test("1D precedence 3: fim-disabled fires before ALL of not-served/binary/model/recogniser at once", () => {
  const step = pressStep(
    { ...READY, served: false, binaryPresent: false, modelPresent: false, recogniserAlive: false, fimDisabled: true },
    "rust",
  );
  assert.equal(refusalOf(step)?.kind, "fim-disabled", JSON.stringify(step.actions));
  assert.ok(!step.actions.some((a) => a.type === "refuse" && a.kind === "model-missing"), "no 148 MB speech download offer");
});

test("1D precedence 4: not-served is unchanged when fimDisabled is false or absent", () => {
  for (const ready of [{ ...READY, served: false }, { ...READY, served: false, fimDisabled: false }]) {
    const step = pressStep(ready, "cpp");
    assert.equal(refusalOf(step)?.kind, "not-served", JSON.stringify(step.actions));
  }
});

test("Invariant 6 / 1D: a comment-site press (inComment) with fimDisabled is byte-identical to the same press with FIM on", () => {
  const onStep = pressStep({ ...READY, inComment: true }, "typescript");
  const offStep = pressStep({ ...READY, inComment: true, fimDisabled: true }, "typescript");
  assert.equal(onStep.state.phase, "arming", "CONTROL: a comment site arms");
  assert.deepStrictEqual(offStep, onStep);
});

test("Invariant 6 / 1D: a comment site in an unserved language with fimDisabled still arms", () => {
  const onStep = pressStep({ ...READY, inComment: true, served: false }, "cpp");
  const offStep = pressStep({ ...READY, inComment: true, served: false, fimDisabled: true }, "cpp");
  assert.deepStrictEqual(offStep, onStep);
  assert.equal(refusalOf(offStep)?.kind === "fim-disabled", false);
});

for (const lang of ["markdown", "plaintext"]) {
  test(`Invariant 6 / 1D: a prose-site press (${lang}) with fimDisabled is byte-identical to the same press with FIM on`, () => {
    const ready = { ...READY, prose: true, commentRow: false, served: false };
    const onStep = pressStep(ready, lang);
    const offStep = pressStep({ ...ready, fimDisabled: true }, lang);
    assert.equal(onStep.state.phase, "arming", `CONTROL: a prose site arms: ${JSON.stringify(onStep.actions)}`);
    assert.deepStrictEqual(offStep, onStep);
  });
}

test("1D refusals that are not FIM's still refuse a comment site as before with fimDisabled", () => {
  for (const [field, kind] of [["binaryPresent", "binary-missing"], ["modelPresent", "model-missing"]]) {
    const on = pressStep({ ...READY, inComment: true, [field]: false }, "rust");
    const off = pressStep({ ...READY, inComment: true, [field]: false, fimDisabled: true }, "rust");
    assert.equal(refusalOf(on)?.kind, kind, `CONTROL: ${JSON.stringify(on.actions)}`);
    assert.deepStrictEqual(off, on, field);
  }
});

test("1D mid-take (core): an error event carrying refusal fim-disabled ends a requesting gesture with that refusal", () => {
  const reduce = need("reduce");
  const requesting = { phase: "requesting", site: { uri: "file:///w/v96/a.ts", line: 3 }, languageId: "typescript", indentColumns: 0 };
  const step = reduce(requesting, { type: "error", message: "tab completion is off (column80.fimMode)", refusal: { kind: "fim-disabled" } });
  assert.equal(step.state.phase, "idle");
  assert.deepEqual(refusalOf(step), { type: "refuse", kind: "fim-disabled" });
});

// ===========================================================================
// 1C: the inert FIM provider
// ===========================================================================

function providerRig() {
  const FimCompletionProvider = need("FimCompletionProvider");
  const counts = { getService: 0, serviceTouches: [], timers: 0 };
  const service = new Proxy(
    {},
    {
      get(_t, prop) {
        counts.serviceTouches.push(String(prop));
        return () => {
          throw new Error(`service.${String(prop)} called with fimMode off`);
        };
      },
    },
  );
  const out = channel();
  const hooks = {
    now: () => 0,
    setTimer: () => {
      counts.timers += 1;
      return () => {};
    },
    onExpired: () => {},
    onScopedGhost: () => {},
  };
  const provider = new FimCompletionProvider(
    () => {
      counts.getService += 1;
      return service;
    },
    out,
    undefined,
    hooks,
  );
  return { provider, counts, lines: out.lines };
}

function docAt(text, uri = "file:///w/v96/fim.ts", languageId = "typescript") {
  const { Position, Uri } = M;
  const rows = () => text.split("\n");
  const offsetAt = (p) => {
    const r = rows();
    let o = 0;
    for (let i = 0; i < Math.min(p.line, r.length); i++) o += r[i].length + 1;
    return Math.min(o + p.character, text.length);
  };
  return {
    uri: Uri.parse(uri),
    fileName: uri.replace("file://", ""),
    languageId,
    version: 1,
    isClosed: false,
    eol: 1,
    get lineCount() {
      return rows().length;
    },
    getText: (range) => (range ? text.slice(offsetAt(range.start), offsetAt(range.end)) : text),
    offsetAt,
    positionAt: () => new Position(0, 0),
    lineAt: (n) => {
      const i = typeof n === "number" ? n : n.line;
      const t = rows()[i] ?? "";
      return { lineNumber: i, text: t, isEmptyOrWhitespace: t.trim() === "", firstNonWhitespaceCharacterIndex: t.length - t.trimStart().length, range: { start: new Position(i, 0), end: new Position(i, t.length) } };
    },
  };
}
const AUTOMATIC = { triggerKind: 1, selectedCompletionInfo: undefined };
const TOKEN = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

function intentAt(uri, line, served) {
  return {
    id: 7,
    uri,
    line,
    kind: "line",
    sentence: "Add the totals.",
    unit: "  ",
    comment: "// Add the totals.",
    roots: [],
    eol: "\n",
    indent: "",
    onServed: (ghost) => {
      served.push(ghost);
      return true;
    },
  };
}

test("1C provider: a keystroke with fimMode off returns undefined with zero service, timer and LSP calls", async () => {
  reset({ "column80.fimMode": "off", "column80.enabled": true });
  const { provider, counts } = providerRig();
  const doc = docAt("const total = items.\n");
  const got = await provider.provideInlineCompletionItems(doc, new M.Position(0, 20), AUTOMATIC, TOKEN);
  assert.equal(got, undefined);
  assert.equal(counts.getService, 0, "the service is never reached");
  assert.deepEqual(counts.serviceTouches, []);
  assert.equal(counts.timers, 0, "no debounce or scope timer");
  assert.deepEqual(M.__state.executeCalls, [], "no language-server query");
  assert.deepEqual(fetchCalls, [], "no Ollama request");
});

/** The pending intent is gone: a disarm finds nothing to disarm (it logs
 *  "intent disarmed" only when one is pending), and the one onServed answer
 *  already given is the only one. */
function assertIntentCleared(provider, lines) {
  provider.disarmIntent();
  assert.ok(!lines.some((l) => l.startsWith("[dictate] intent disarmed at")), `the pending intent was still armed:\n${lines.join("\n")}`);
}

test("1C provider CONTROL: the disarm probe sees an armed intent (so 'cleared' is not vacuous)", () => {
  const { provider, lines } = providerRig();
  provider.armIntent(intentAt("file:///w/v96/fim.ts", 0, []));
  provider.disarmIntent();
  assert.ok(lines.some((l) => l.startsWith("[dictate] intent disarmed at")), lines.join("\n"));
});

test("1C provider: an armed dictated intent AT its site with fimMode off -> undefined, onServed(false), intent cleared, zero service calls", async () => {
  reset({ "column80.fimMode": "off", "column80.enabled": true });
  const { provider, counts, lines } = providerRig();
  const uri = "file:///w/v96/fim.ts";
  const served = [];
  provider.armIntent(intentAt(uri, 0, served));
  const got = await provider.provideInlineCompletionItems(docAt("", uri), new M.Position(0, 0), AUTOMATIC, TOKEN);
  assert.equal(got, undefined);
  assert.deepEqual(served, [false], "the gesture is told nothing was served, so it never strands in requesting");
  assertIntentCleared(provider, lines);
  assert.equal(counts.getService, 0);
  assert.equal(counts.timers, 0);
  assert.deepEqual(M.__state.executeCalls, []);
});

test("1C provider: an armed intent ELSEWHERE is also cleared and told false on a fimMode-off keystroke", async () => {
  reset({ "column80.fimMode": "off", "column80.enabled": true });
  const { provider, counts, lines } = providerRig();
  const served = [];
  provider.armIntent(intentAt("file:///w/v96/other.ts", 4, served));
  const got = await provider.provideInlineCompletionItems(docAt("x\n"), new M.Position(0, 1), AUTOMATIC, TOKEN);
  assert.equal(got, undefined);
  assert.deepEqual(served, [false]);
  assertIntentCleared(provider, lines);
  assert.equal(counts.getService, 0);
});

test("1C provider: fimMode off wins even with column80.enabled false and an armed intent (no dictated serve)", async () => {
  reset({ "column80.fimMode": "off", "column80.enabled": false });
  const { provider, counts, lines } = providerRig();
  const uri = "file:///w/v96/fim.ts";
  const served = [];
  provider.armIntent(intentAt(uri, 0, served));
  const got = await provider.provideInlineCompletionItems(docAt("", uri), new M.Position(0, 0), AUTOMATIC, TOKEN);
  assert.equal(got, undefined);
  assert.deepEqual(served, [false]);
  assertIntentCleared(provider, lines);
  assert.equal(counts.getService, 0, "the dictated-request exemption of column80.enabled does not reach past fimMode");
});

test("1C provider: the fim=off line is said once per transition, and again after fimMode is turned back on", async () => {
  reset({ "column80.fimMode": "off", "column80.enabled": false });
  const { provider, lines } = providerRig();
  const doc = docAt("x\n");
  const ask = () => provider.provideInlineCompletionItems(doc, new M.Position(0, 1), AUTOMATIC, TOKEN);
  await ask();
  await ask();
  await ask();
  assert.equal(lines.filter((l) => l === FIM_OFF_LOG).length, 1, lines.join("\n"));
  cfg.store["column80.fimMode"] = "on"; // enabled stays false: no service on this request either
  await ask();
  assert.equal(lines.filter((l) => l === FIM_OFF_LOG).length, 1, "nothing said while on");
  cfg.store["column80.fimMode"] = "off";
  await ask();
  await ask();
  assert.equal(lines.filter((l) => l === FIM_OFF_LOG).length, 2, `said again after the round trip:\n${lines.join("\n")}`);
});

// ===========================================================================
// 1C: readiness helpers
// ===========================================================================

test("1C warnIfFimNotReady with fimMode off: returns false, 0 listModels, 0 ollama checks, no prompt", async () => {
  const warnIfFimNotReady = need("warnIfFimNotReady");
  reset({ "column80.fimMode": "off" });
  const list = countingList(undefined);
  const check = countingOllamaCheck();
  const got = await warnIfFimNotReady(channel(), list.fn, check.fn);
  assert.equal(got, false);
  assert.deepEqual(list.calls, [], "listModels is never called");
  assert.deepEqual(check.calls, []);
  assert.deepEqual(startOllamaOffers(), []);
  assert.deepEqual(messages, [], "nothing is raised");
});

test("1C warnIfFimNotReady CONTROL: with fimMode on and the server down, it does probe", async () => {
  const warnIfFimNotReady = need("warnIfFimNotReady");
  reset({ "column80.fimMode": "on" });
  const list = countingList(undefined);
  await warnIfFimNotReady(channel(), list.fn, countingOllamaCheck().fn);
  assert.ok(list.calls.length >= 1, "the rig reaches listModels when FIM is on");
});

test("1C resolveToggleWhileEnabled with fimMode off: 'leave-enabled', 0 listModels, no Start ollama serve", async () => {
  const resolveToggleWhileEnabled = need("resolveToggleWhileEnabled");
  reset({ "column80.fimMode": "off", "column80.enabled": true });
  const list = countingList(undefined);
  const check = countingOllamaCheck();
  const got = await resolveToggleWhileEnabled(channel(), list.fn, check.fn);
  assert.equal(got, "leave-enabled");
  assert.deepEqual(list.calls, []);
  assert.deepEqual(check.calls, []);
  assert.deepEqual(startOllamaOffers(), []);
});

// ===========================================================================
// 1C: activation - toggle, onDidChangeConfiguration -> dropScope, doc changes
// ===========================================================================
//
// Activation runs once, on a CLOUD fn-gen provider so its fn-gen build never
// probes hardware (buildFnGenService short-circuits a cloud provider). Every
// activation row keeps that provider in the store, because a configuration
// event re-runs the fn-gen build.

const ACTIVATION_STORE = {
  "column80.fnGenProvider": "anthropic",
  "column80.cloudApiKey": "test-key",
  "column80.cloudApiBase": "https://cloud.invalid/v1",
  "column80.dictation.enabled": false,
};
let activated;
async function activateOnce() {
  if (activated === undefined) {
    reset({ ...ACTIVATION_STORE });
    await need("activate")(extContext());
    const entry = M.__state.inlineProviders[M.__state.inlineProviders.length - 1];
    assert.ok(entry, "activation registered the inline completion provider");
    activated = { toggle: M.__state.commands["column80.toggle"], provider: entry.provider };
    assert.equal(typeof activated.toggle, "function", "activation registered column80.toggle");
  }
  return activated;
}
const outputLines = () => M.__state.outputLines.map(String);

test("1C toggle with fimMode off: refused with the exact message and log; no enabled write, 0 listModels, no Start ollama serve", async () => {
  const { toggle } = await activateOnce();
  for (const enabled of [true, false]) {
    reset({ ...ACTIVATION_STORE, "column80.fimMode": "off", "column80.enabled": enabled });
    const linesBefore = M.__state.outputLines.length;
    await toggle();
    await sleep(10);
    assert.deepEqual(
      cfg.updates.filter((u) => u.key === "column80.enabled"),
      [],
      `enabled=${enabled}: column80.enabled is not written`,
    );
    assert.equal(cfg.store["column80.enabled"], enabled);
    assert.deepEqual(fetchCalls, [], `enabled=${enabled}: no listModels (no network at all)`);
    assert.deepEqual(startOllamaOffers(), [], `enabled=${enabled}`);
    const shown = [...messages.map((m) => m.message), ...statusMessages];
    assert.ok(shown.includes(TOGGLE_MESSAGE), `enabled=${enabled}: the honest message, got ${JSON.stringify(shown)}`);
    assert.ok(
      M.__state.outputLines.slice(linesBefore).map(String).includes(TOGGLE_LOG),
      `enabled=${enabled}: the toggle-refused line, got:\n${M.__state.outputLines.slice(linesBefore).join("\n")}`,
    );
  }
});

test("1C onDidChangeConfiguration: flipping fimMode to off calls provider.dropScope()", async () => {
  const { provider } = await activateOnce();
  reset({ ...ACTIVATION_STORE, "column80.fimMode": "off" });
  let drops = 0;
  const own = Object.prototype.hasOwnProperty.call(provider, "dropScope");
  const original = provider.dropScope;
  provider.dropScope = function (...a) {
    drops += 1;
    return original.apply(this, a);
  };
  try {
    const event = { affectsConfiguration: (s) => s === "column80" || String(s).startsWith("column80.") };
    for (const h of configHandlers) {
      try {
        await h(event);
      } catch {
        /* a handler unrelated to this row may not like the stub; the count is the assertion */
      }
    }
    await sleep(10);
    assert.ok(configHandlers.length > 0, "CONTROL: activation subscribed to configuration changes");
    assert.ok(drops >= 1, `dropScope was called ${drops} times on a change to fimMode off`);
  } finally {
    if (own) provider.dropScope = original;
    else delete provider.dropScope;
  }
});

test("1C onDidChangeTextDocument: with fimMode off the provider's onDocumentChanged is skipped (control: called when on)", async () => {
  const { provider } = await activateOnce();
  const own = Object.prototype.hasOwnProperty.call(provider, "onDocumentChanged");
  const original = provider.onDocumentChanged;
  let calls = 0;
  provider.onDocumentChanged = function (...a) {
    calls += 1;
    return original.apply(this, a);
  };
  const fire = async () => {
    const doc = docAt("let a = 1;\n", "file:///proj/src/a.ts");
    const e = {
      document: doc,
      contentChanges: [{ range: new M.Range(0, 0, 0, 0), rangeOffset: 0, rangeLength: 0, text: "x" }],
      reason: undefined,
    };
    for (const h of docChangeHandlers) {
      try {
        await h(e);
      } catch {
        /* unrelated subscribers may reject the stub document */
      }
    }
  };
  try {
    reset({ ...ACTIVATION_STORE, "column80.fimMode": "on" });
    await fire();
    assert.ok(calls >= 1, "CONTROL: with FIM on, an edit reaches provider.onDocumentChanged");
    calls = 0;
    reset({ ...ACTIVATION_STORE, "column80.fimMode": "off" });
    await fire();
    assert.equal(calls, 0, "with fimMode off the edit hook skips the provider");
  } finally {
    if (own) provider.onDocumentChanged = original;
    else delete provider.onDocumentChanged;
  }
});

// ===========================================================================
// 1E: first run
// ===========================================================================

async function firstRun(store, { probe, list = countingList([]), pickFirst = true } = {}) {
  const runFirstRunFlow = need("runFirstRunFlow");
  reset(store);
  if (pickFirst) quickPickImpl = async (items) => items[0];
  const out = channel();
  const pull = recordingPull();
  const p = probe ?? countingProbe();
  let changed = 0;
  await runFirstRunFlow(
    { subscriptions: [], globalState: memento(), extensionPath: SCRATCH, globalStorageUri: { fsPath: SCRATCH } },
    out,
    {
      probe: p.probe,
      listModels: list.fn,
      pull: pull.pull,
      ollamaCheck: countingOllamaCheck().fn,
      fnGenModelChanged: () => {
        changed += 1;
      },
    },
  );
  return { lines: out.lines, probeCounts: p.counts, listCalls: list.calls, pulls: pull.calls, changed: () => changed };
}

function assertShortCircuit(r, label) {
  assert.equal(r.probeCounts.runCommand, 0, `${label}: 0 nvidia-smi spawns`);
  assert.equal(r.probeCounts.totalMem + r.probeCounts.platform, 0, `${label}: the hardware probe is not run at all`);
  assert.equal(quickPicks.length, 0, `${label}: 0 QuickPick popups`);
  assert.deepEqual(r.listCalls, [], `${label}: 0 listModels calls`);
  assert.deepEqual(r.pulls, [], `${label}: nothing pulled`);
  assert.deepEqual(startOllamaOffers(), [], `${label}: no Start ollama serve`);
  assert.deepEqual(fetchCalls, [], `${label}: no network`);
  assert.ok(r.changed() >= 1, `${label}: fnGenModelChanged is called so the session re-probes`);
  assert.ok(r.lines.includes(FIM_OFF_CARVE), `${label}: '${FIM_OFF_CARVE}'\n${r.lines.join("\n")}`);
  assert.ok(r.lines.includes(NO_OLLAMA_SHORT), `${label}: '${NO_OLLAMA_SHORT}'\n${r.lines.join("\n")}`);
}

test("1E short-circuit: fimMode off + cloud provider -> no probe, no picker, no listModels, fnGenModelChanged, backend=cloud", async () => {
  const r = await firstRun({
    "column80.fimMode": "off",
    "column80.fnGenProvider": "anthropic",
    "column80.cloudApiKey": "test-key",
    "column80.cloudApiBase": "https://cloud.invalid/v1",
  });
  assertShortCircuit(r, "cloud");
  assert.ok(r.lines.some((l) => /^\[carve\] .*backend=cloud\b/.test(l)), r.lines.join("\n"));
});

test("1E short-circuit: fimMode off + claude-code -> no probe, no picker, no listModels, fnGenModelChanged", async () => {
  const r = await firstRun({ "column80.fimMode": "off", "column80.fnGenProvider": "claude-code" });
  assertShortCircuit(r, "claude-code");
  assert.ok(r.lines.some((l) => /^\[carve\] .*backend=/.test(l)), `a backend line: ${r.lines.join("\n")}`);
});

test("1E short-circuit: fimMode off + remote Ollama apiBase -> no probe, no picker, no listModels, backend=remote", async () => {
  const r = await firstRun({ "column80.fimMode": "off", "column80.apiBase": REMOTE });
  assertShortCircuit(r, "remote");
  assert.ok(r.lines.some((l) => /^\[carve\] .*backend=remote\b/.test(l) && l.includes(REMOTE)), r.lines.join("\n"));
});

test("1E short-circuit [P2-dep]: fimMode off + local-openai -> no probe, no picker, no listModels, backend=local-openai", async () => {
  const r = await firstRun({
    "column80.fimMode": "off",
    "column80.fnGenProvider": "local-openai",
    "column80.localApiBase": LOOPBACK_OPENAI,
  });
  assertShortCircuit(r, "local-openai");
  assert.ok(r.lines.some((l) => /backend=local-openai\b/.test(l)), r.lines.join("\n"));
  assert.ok(!r.lines.some((l) => /backend=cloud\b/.test(l)), "local-openai is not reported as cloud");
});

test("1E short-circuit [P2-dep]: local-openai with a stale remote apiBase logs backend=local-openai and NOT backend=remote", async () => {
  const r = await firstRun({
    "column80.fimMode": "off",
    "column80.fnGenProvider": "local-openai",
    "column80.localApiBase": LOOPBACK_OPENAI,
    "column80.apiBase": REMOTE,
  });
  assertShortCircuit(r, "local-openai + stale apiBase");
  assert.ok(r.lines.some((l) => /backend=local-openai\b/.test(l)), r.lines.join("\n"));
  assert.ok(!r.lines.some((l) => /backend=remote\b/.test(l)), `no double backend line:\n${r.lines.join("\n")}`);
});

test("1E local Ollama 16gb-large-ram + fimMode off: pulls ONLY the fn-gen model, never the FIM model; fim=off logged", async () => {
  const r = await firstRun({ "column80.fimMode": "off" });
  assert.equal(r.probeCounts.runCommand >= 1, true, "CONTROL: local Ollama fn-gen still probes the hardware");
  assert.deepEqual(r.pulls.map((p) => p.model), [FNGEN_MODEL], `pulls: ${JSON.stringify(r.pulls)}`);
  assert.ok(!r.pulls.some((p) => p.model === FIM_MODEL), "the FIM model is never pulled");
  assert.ok(
    !messages.some((m) => m.message.includes(FIM_MODEL)),
    `the FIM model is never offered: ${JSON.stringify(messages.map((m) => m.message))}`,
  );
  assert.ok(r.lines.includes(FIM_OFF_CARVE), r.lines.join("\n"));
  assert.deepEqual(startOllamaOffers(), []);
});

test("1E local Ollama 16gb-large-ram + fimMode off: the tier line drops the carve and ends ' fim=off'", async () => {
  const r = await firstRun({ "column80.fimMode": "off" });
  const tierLines = r.lines.filter((l) => l.startsWith("[carve] tier=16gb-large-ram"));
  assert.ok(tierLines.length >= 1, r.lines.join("\n"));
  for (const l of tierLines) {
    assert.ok(l.endsWith(" fim=off"), l);
    assert.ok(l.includes(" numGpu=- "), `the carve is released: ${l}`);
  }
});

test("1E below-12gb + fimMode off: listModels is called 0 times and the post-pick short-circuit is logged", async () => {
  const r = await firstRun({ "column80.fimMode": "off" }, { probe: countingProbe({ noGpu: true }) });
  assert.deepEqual(r.listCalls, [], "nothing is needed from Ollama");
  assert.deepEqual(r.pulls, []);
  assert.deepEqual(startOllamaOffers(), []);
  assert.deepEqual(fetchCalls, []);
  assert.ok(r.lines.includes(NO_OLLAMA_POST), `'${NO_OLLAMA_POST}'\n${r.lines.join("\n")}`);
  assert.ok(r.lines.includes(FIM_OFF_CARVE), r.lines.join("\n"));
});

test("1E REGRESSION (Invariant 2): fimMode on, local Ollama 16gb-large-ram, both models still offered and no fim=off anywhere", async () => {
  const r = await firstRun({});
  assert.ok(r.pulls.some((p) => p.model === FIM_MODEL), `FIM model offered: ${JSON.stringify(r.pulls)}`);
  assert.ok(r.pulls.some((p) => p.model === FNGEN_MODEL), `fn-gen model offered: ${JSON.stringify(r.pulls)}`);
  assert.ok(!r.lines.some((l) => l.includes("fim=off")), r.lines.join("\n"));
  const tier = r.lines.find((l) => l.startsWith("[carve] tier=16gb-large-ram"));
  assert.ok(tier && tier.includes(" numGpu=30 "), `the carve stays on: ${tier}`);
});

test("1E resolveTier with fimMode off: the session's selection carries no carve (auto and override)", async () => {
  const resolveTier = need("resolveTier");
  for (const tierSetting of [undefined, "16gb-large-ram"]) {
    reset({ "column80.fimMode": "off", ...(tierSetting ? { "column80.hardwareTier": tierSetting } : {}) });
    const out = channel();
    const { selection } = await resolveTier(out, countingProbe().probe);
    assert.equal(selection.id, "16gb-large-ram", `${tierSetting ?? "auto"}`);
    assert.equal("fnGenNumGpu" in selection, false, `${tierSetting ?? "auto"}: ${JSON.stringify(selection)}`);
    assert.equal(selection.fnGenModel, FNGEN_MODEL);
    const tier = out.lines.find((l) => l.startsWith("[carve] tier="));
    assert.ok(tier && tier.endsWith(" fim=off"), `${tierSetting ?? "auto"}: ${tier}`);
  }
});

test("1E resolveTier CONTROL: fimMode on keeps the carve", async () => {
  const resolveTier = need("resolveTier");
  reset({});
  const { selection } = await resolveTier(channel(), countingProbe().probe);
  assert.equal(selection.fnGenNumGpu, 30);
});

// ===========================================================================
// 1D (adapter) / Invariant 6: the real Dictation class
// ===========================================================================

const DURI = "file:///w/v96/dict.ts";

function editorAt({ text, line, col, lang = "typescript", uri = DURI }) {
  const { Position } = M;
  let current = text;
  const rows = () => current.split("\n");
  const offsetAt = (p) => {
    const r = rows();
    let o = 0;
    for (let i = 0; i < Math.min(p.line, r.length); i++) o += r[i].length + 1;
    return Math.min(o + p.character, current.length);
  };
  return {
    edits: [],
    document: {
      uri: { toString: () => uri, scheme: "file", fsPath: uri.replace("file://", "") },
      languageId: lang,
      version: 1,
      eol: 1,
      get lineCount() {
        return rows().length;
      },
      getText: (range) => (range ? current.slice(offsetAt(range.start), offsetAt(range.end)) : current),
      offsetAt,
      positionAt: () => new Position(0, 0),
      lineAt: (n) => {
        const i = typeof n === "number" ? n : n.line;
        const t = rows()[i] ?? "";
        return { text: t, range: { start: new Position(i, 0), end: new Position(i, t.length) } };
      },
    },
    selection: { active: new Position(line, col) },
    setDecorations() {},
    revealRange() {},
    async edit() {
      return true;
    },
  };
}

/** A Dictation whose readiness is fully green (binaries and model present as
 *  files, recogniser resident) unless `ready:false`, and whose capture never
 *  spawns: startCapture is replaced on the instance. */
function dictationRig({ ready = true, store = {} } = {}) {
  const Dictation = need("Dictation");
  reset({ "column80.dictation.enabled": true, ...store });
  process.env.COLUMN80_NATIVE_DIR = ready ? READY_DIR : EMPTY_DIR;
  process.env.COLUMN80_WHISPER_MODEL = ready ? MODEL_PRESENT : MODEL_ABSENT;
  const out = channel();
  const armed = [];
  const d = new Dictation(extContext(), out, { armIntent: (i) => armed.push(i), disarmIntent: () => {} });
  d.recogniser = { alive: ready, dispose() {} };
  d.startRecogniser = () => Promise.resolve();
  let captures = 0;
  d.startCapture = () => {
    captures += 1;
  };
  return { d, lines: out.lines, armed, captures: () => captures };
}

const CODE_LINE = { text: "const total = 1;", line: 0, col: 16 };
const COMMENT_LINE = { text: "// ", line: 0, col: 3 };

test("1D adapter CONTROL: with fimMode on, a ready code-line press arms and starts the (stubbed) capture", async () => {
  const { d, captures } = dictationRig({ store: { "column80.fimMode": "on" } });
  try {
    M.__state.activeTextEditor = editorAt(CODE_LINE);
    await d.press();
    assert.equal(d.phase, "arming");
    assert.equal(captures(), 1);
  } finally {
    d.dispose();
  }
});

test("1D adapter: a ready code-line press with fimMode off refuses fim-disabled, never arms, never captures", async () => {
  const { d, armed, captures } = dictationRig({ store: { "column80.fimMode": "off" } });
  try {
    M.__state.activeTextEditor = editorAt(CODE_LINE);
    await d.press();
    await sleep(10);
    assert.equal(d.phase, "idle");
    assert.equal(captures(), 0, "no capture on a refused press");
    assert.deepEqual(armed, []);
    assert.ok(statusMessages.includes(FIM_DISABLED_SENTENCE), `status bar: ${JSON.stringify(statusMessages)}`);
  } finally {
    d.dispose();
  }
});

test("1D adapter: a code-line press with fimMode off and NOTHING ready still says fim-disabled (no speech-model offer)", async () => {
  const { d, captures } = dictationRig({ ready: false, store: { "column80.fimMode": "off" } });
  try {
    M.__state.activeTextEditor = editorAt(CODE_LINE);
    await d.press();
    await sleep(10);
    assert.equal(d.phase, "idle");
    assert.equal(captures(), 0);
    assert.ok(statusMessages.includes(FIM_DISABLED_SENTENCE), `status bar: ${JSON.stringify(statusMessages)}`);
    assert.ok(!messages.some((m) => /speech model/i.test(m.message)), `no speech download offered: ${JSON.stringify(messages)}`);
  } finally {
    d.dispose();
  }
});

test("1D adapter: a code line in an UNSERVED language with fimMode off says fim-disabled, not 'add it to fimLanguages'", async () => {
  const { d } = dictationRig({ store: { "column80.fimMode": "off" } });
  try {
    M.__state.activeTextEditor = editorAt({ ...CODE_LINE, lang: "cpp", uri: "file:///w/v96/a.cpp" });
    await d.press();
    await sleep(10);
    assert.ok(statusMessages.includes(FIM_DISABLED_SENTENCE), `status bar: ${JSON.stringify(statusMessages)}`);
    assert.ok(!statusMessages.some((s) => s.includes("fimLanguages")), JSON.stringify(statusMessages));
  } finally {
    d.dispose();
  }
});

test("1D adapter: remote still wins over fim-disabled at the press", async () => {
  const { d } = dictationRig({ store: { "column80.fimMode": "off" } });
  try {
    M.env.remoteName = "ssh-remote";
    M.__state.activeTextEditor = editorAt(CODE_LINE);
    await d.press();
    await sleep(10);
    assert.equal(d.phase, "idle");
    assert.ok(!statusMessages.includes(FIM_DISABLED_SENTENCE), JSON.stringify(statusMessages));
    assert.ok(statusMessages.some((s) => /Remote/.test(s)), JSON.stringify(statusMessages));
  } finally {
    delete M.env.remoteName;
    d.dispose();
  }
});

test("1D adapter line-560 guard: fimMode off + enabled false does NOT log 'keystroke FIM is off (column80.enabled)'", async () => {
  const { d, lines } = dictationRig({ store: { "column80.fimMode": "off", "column80.enabled": false } });
  try {
    M.__state.activeTextEditor = editorAt(COMMENT_LINE);
    await d.press();
    assert.ok(
      !lines.some((l) => l.includes("keystroke FIM is off (column80.enabled)")),
      lines.join("\n"),
    );
  } finally {
    d.dispose();
  }
});

test("1D adapter line-560 CONTROL: fimMode on + enabled false still logs the keystroke-FIM-off line", async () => {
  const { d, lines } = dictationRig({ store: { "column80.fimMode": "on", "column80.enabled": false } });
  try {
    M.__state.activeTextEditor = editorAt(COMMENT_LINE);
    await d.press();
    assert.ok(lines.some((l) => l.includes("keystroke FIM is off (column80.enabled)")), lines.join("\n"));
  } finally {
    d.dispose();
  }
});

for (const [name, row, lang, uri] of [
  ["comment site (// |)", COMMENT_LINE, "typescript", DURI],
  ["rust doc comment (/// |)", { text: "/// ", line: 0, col: 4 }, "rust", "file:///w/v96/a.rs"],
  ["python comment (# |)", { text: "# ", line: 0, col: 2 }, "python", "file:///w/v96/a.py"],
  ["markdown prose", { text: "Some notes", line: 0, col: 10 }, "markdown", "file:///w/v96/notes.md"],
  ["plaintext prose", { text: "Some notes", line: 0, col: 10 }, "plaintext", "file:///w/v96/notes.txt"],
]) {
  test(`Invariant 6 adapter: a ${name} press with fimMode off arms and captures exactly as with FIM on`, async () => {
    const results = {};
    for (const mode of ["on", "off"]) {
      const { d, captures } = dictationRig({ store: { "column80.fimMode": mode } });
      try {
        M.__state.activeTextEditor = editorAt({ ...row, lang, uri });
        await d.press();
        await sleep(5);
        results[mode] = { phase: d.phase, captures: captures(), status: [...statusMessages] };
      } finally {
        d.dispose();
      }
    }
    assert.equal(results.on.phase, "arming", `CONTROL: ${JSON.stringify(results.on)}`);
    assert.deepEqual(results.off, results.on, "fimMode off changes nothing at a comment or prose site");
    assert.ok(!results.off.status.includes(FIM_DISABLED_SENTENCE));
  });
}

// ---- the mid-take / re-record guard in armAndTrigger

async function triggerFromRequesting(mode) {
  const rig = dictationRig({ store: { "column80.fimMode": mode } });
  const { d } = rig;
  const site = { uri: DURI, line: 0 };
  const editor = editorAt({ text: "", line: 0, col: 0 });
  M.__state.activeTextEditor = editor;
  M.__state.visibleTextEditors = [editor];
  d.state = { phase: "requesting", site, languageId: "typescript", indentColumns: 0, pressedAt: Date.now() };
  d.execute({ type: "trigger-fim", site, comment: "// Add the totals." });
  await sleep(30);
  return rig;
}

test("1D mid-take CONTROL: with fimMode on, trigger-fim from requesting arms the intent", async () => {
  const { d, armed } = await triggerFromRequesting("on");
  try {
    assert.equal(armed.length, 1, "the rig reaches armAndTrigger");
  } finally {
    d.dispose();
  }
});

test("1D mid-take guard: with fimMode off, trigger-fim refuses fim-disabled, never arms or triggers, never strands in requesting", async () => {
  const { d, armed } = await triggerFromRequesting("off");
  try {
    assert.deepEqual(armed, [], "armIntent is never called");
    assert.deepEqual(
      M.__state.executeCalls.filter((c) => c.id === "editor.action.inlineSuggest.trigger"),
      [],
      "inlineSuggest.trigger is never sent",
    );
    assert.notEqual(d.phase, "requesting", "Dictation is not stranded in requesting");
    assert.equal(d.phase, "idle");
    assert.ok(statusMessages.includes(FIM_DISABLED_SENTENCE), `status bar: ${JSON.stringify(statusMessages)}`);
  } finally {
    d.dispose();
  }
});

// ===========================================================================
// Invariant 1: the core never imports vscode (the files this phase touches)
// ===========================================================================

test("Invariant 1: src/core/tiers.ts, dictation.ts and dictationGesture.ts do not import vscode", () => {
  for (const f of ["tiers.ts", "dictation.ts", "dictationGesture.ts"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "core", f), "utf8");
    assert.ok(!/from\s+["']vscode["']|require\(\s*["']vscode["']\s*\)/.test(src), f);
  }
});
