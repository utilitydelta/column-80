// session-v97 M2c, white-box: the managed llama-server wiring.
//
// What the blind oracle (blind-v97-m2c-managed) binds from the facade, this
// file binds from the implementation's own choices: the pure route and the FIM
// transport's bounded wait (managedRoute.ts), the plan that decides what is
// missing and the sentences said about it (managedPlan.ts), editorIdFor and
// readRegistrations (store.ts), the uninstall script on a store that does not
// exist, the flow's rollback that puts back a row's earlier registration, the
// one-flow guard, a Basalt option staying on its guide, autocomplete on/off
// with a record, and fn-gen's managed arm (the route's base replaces
// localApiBase; loading closes the gate without a request).
//
// Hermetic: fetch refused and counted, a vscode stub of this file's own, every
// managed effect a recording fake, and the store only in scratch dirs.
//
// Run: SKIP_LIVE=1 node --test test/impl-v97-m2c-managed.test.cjs
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const esbuild = require("esbuild");
const { bundleCore } = require("./.blind-util.cjs");
const { bundleActivation } = require("./.activation-stub.cjs");

const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impl-v97-m2c-")));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_STORE_DIR = path.join(SCRATCH, "store-env");
// The supervisor rendezvous lives in scratch (test hooks): nothing here can
// reach a real supervisor, even through a default connect. The dir is never
// created, so a connect-only attempt finds no supervisor.
process.env.COLUMN80_SUPERVISOR_TEST = "1";
process.env.COLUMN80_RUNTIME_DIR = path.join(SCRATCH, "runtime-none");
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");

const fetchCalls = [];
globalThis.fetch = async (input) => {
  fetchCalls.push(String(input && input.url ? input.url : input));
  throw new TypeError("fetch refused by impl-v97-m2c");
};

const core = bundleCore(
  "impl-v97-m2c-core",
  `export * from "../src/core/managedRoute";
export * from "../src/core/managedPlan";
export { editorIdFor, readRegistrations, register, objectPath, runtimeDir, ManifestUnreadableError } from "../src/core/store";
export { readRecordFile, writeRecordFile, recordPath, readJournal, writeJournal, journalPath, setupLockPath, withFileLock } from "../src/core/store";
export { optionFor, recommend } from "../src/core/recommend";
export { connectExisting, NoSupervisorError } from "../src/core/supervisor/supervisorClient";
export { PROTO } from "../src/core/supervisor/protocol";
export { probeMachine } from "../src/core/machine";
export { CATALOGUE, FIM_ROW, llamaRuntimeArtifacts, artifactsFor } from "../src/core/catalogue";
export { runUninstall } from "../src/core/uninstall";
`,
);
const C = core.mod;

// ---------------------------------------------------------------------------
// the Set Up Models bundle with a stub of this file's own
// ---------------------------------------------------------------------------

const STUB = `
const state = {};
function reset() {
  state.config = {}; state.updates = []; state.messages = []; state.quickPicks = []; state.docs = []; state.progress = 0;
  state.respond = { message: () => undefined, quickPick: [] };
}
reset();
const disposable = () => ({ dispose() {} });
const conf = (section) => {
  const full = (k) => (section ? section + "." + k : k);
  return {
    get: (k, f) => (full(k) in state.config ? state.config[full(k)] : f),
    has: (k) => full(k) in state.config,
    inspect: (k) => ({ key: full(k), globalValue: state.config[full(k)] }),
    update: async (k, v, target) => {
      if (v === undefined) delete state.config[full(k)]; else state.config[full(k)] = v;
      state.updates.push({ key: full(k), value: v, target });
    },
  };
};
const message = (kind) => async (text, ...rest) => {
  const actions = rest.filter((a) => typeof a === "string");
  state.messages.push({ kind, text, actions });
  return state.respond.message(text, actions);
};
module.exports = {
  __state: state, __reset: reset,
  QuickPickItemKind: { Separator: -1, Default: 0 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  Uri: { parse: (s) => ({ toString: () => s }) },
  env: { remoteName: undefined },
  workspace: {
    getConfiguration: conf,
    openTextDocument: async (arg) => { state.docs.push(arg); return { getText: () => arg.content }; },
  },
  window: {
    showInformationMessage: message("info"),
    showWarningMessage: message("warn"),
    showErrorMessage: message("error"),
    showQuickPick: async (items) => {
      const list = await items;
      state.quickPicks.push(list);
      const r = state.respond.quickPick.shift();
      return r ? r(list) : undefined;
    },
    showTextDocument: async () => ({}),
    withProgress: async (opts, task) => {
      state.progress += 1;
      return task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => disposable() });
    },
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
  },
  commands: { registerCommand: () => disposable() },
};
`;
const stubFile = path.join(__dirname, ".impl-v97-m2c-vscode-stub.cjs");
const entry = path.join(__dirname, ".impl-v97-m2c.entry.ts");
const outfile = path.join(__dirname, ".impl-v97-m2c.bundle.cjs");
fs.writeFileSync(stubFile, STUB);
fs.writeFileSync(
  entry,
  `export { runSetupModels } from "../src/vscode/setupModels";
export { managedRuntime } from "../src/vscode/managedRuntime";
export { __state, __reset } from "vscode";
`,
);
esbuild.buildSync({ entryPoints: [entry], bundle: true, outfile, format: "cjs", platform: "node", alias: { vscode: stubFile }, logLevel: "silent" });
const M = require(outfile);
const S = M.__state;

const act = bundleActivation(
  "impl-v97-m2c-fngen",
  `export { buildFnGenService } from "../src/vscode/fnGen";
export { managedRuntime, ManagedRuntime, writeManagedRecord } from "../src/vscode/managedRuntime";
export { warnIfFimNotReady, resolveToggleWhileEnabled } from "../src/vscode/extension";
`,
);
const B = act.mod;

test.after(() => {
  core.cleanup();
  act.cleanup();
  for (const f of [stubFile, entry, outfile]) fs.rmSync(f, { force: true });
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

const GB = 2 ** 30;
const PK = "linux-x64";
const row = (id) => C.CATALOGUE.find((r) => r.id === id);
const GEMMA = row("gemma4-26b-mtp-16gb");
const settle = () => new Promise((r) => setImmediate(r));

function probe(smi = "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303\n") {
  return {
    runCommand: async (cmd) => (cmd === "nvidia-smi" ? { exitCode: 0, stdout: smi } : { exitCode: 1, stdout: "" }),
    totalMemBytes: () => 64 * GB,
    platformInfo: () => ({ platform: "linux", arch: "x64" }),
    processReport: () => ({ header: { glibcVersionRuntime: "2.39" } }),
    freeDiskBytes: async () => 500e9,
  };
}

function context(blob = {}) {
  return {
    subscriptions: [],
    extensionPath: path.join(SCRATCH, "exts", "column80-9.9.9"),
    globalState: {
      get: (k) => blob[k],
      update: async (k, v) => {
        if (v === undefined) delete blob[k];
        else blob[k] = v;
      },
    },
    blob,
  };
}

function channel() {
  const lines = [];
  return { lines, appendLine: (l) => lines.push(l), append() {}, show() {}, dispose() {} };
}

/** Every managed effect as a recording fake; `sc` steers it. */
let storeSeq = 0;
function fakes(sc = {}) {
  const calls = [];
  const rec = (name) => async (...args) => {
    calls.push({ name, args });
    if (name === "downloadArtifact" && sc.downloadError) throw new Error(sc.downloadError);
    if (name === "installRuntime") return { exe: "/store/llama-server", libDirs: ["/store/lib"] };
    if (name === "collectGarbage") return { removed: [], freedBytes: 0 };
    if (name === "verifySetup") return sc.verify ?? { ok: true, stage: "speed", tokS: 300 };
    if (name === "readRegistrations") return sc.registrations ?? {};
    if (name === "freeBytes") return 500e9;
    return undefined;
  };
  const listeners = {};
  const session = {
    async ensure(setup, mode) {
      calls.push({ name: "ensure", args: [setup, mode] });
      if (sc.hold) await sc.hold;
      if (sc.ensureFails && sc.ensureFails(setup)) throw new Error(`could not start ${setup.rowId}`);
      const ready = { ev: "ready", genPort: 41001, genPid: 7, ...(setup.autocomplete ? { fimPort: 41002, fimPid: 8 } : {}), setup, gen: 1 };
      if (sc.emit) {
        // What a real supervisor tells every connected window.
        for (const fn of listeners.starting ?? []) fn({ ev: "starting", setup, gen: 1 });
        for (const fn of listeners.ready ?? []) fn(ready);
      }
      return ready;
    },
    async stop() {
      calls.push({ name: "stop", args: [] });
      return { ev: "down", reason: "stopped" };
    },
    async status() {
      calls.push({ name: "status", args: [] });
      return { ev: "status", state: sc.state ?? "ready" };
    },
    on: (ev, fn) => {
      (listeners[ev] ??= []).push(fn);
      return () => {
        listeners[ev] = listeners[ev].filter((f) => f !== fn);
      };
    },
    close() {
      calls.push({ name: "close", args: [] });
    },
  };
  // A store per row: F13 makes the store's record file the truth, so rows must
  // not see each other's records.
  storeSeq += 1;
  const deps = { platformKey: PK, storeDir: sc.storeDir ?? path.join(SCRATCH, `fake-store-${storeSeq}`), editorId: sc.editorId ?? "e".repeat(16) };
  for (const n of ["installRuntime", "downloadArtifact", "installFim", "register", "unregister", "collectGarbage", "freeBytes", "verifySetup", "readRegistrations"]) {
    deps[n] = rec(n);
  }
  deps.connectSupervisor = async (o) => {
    calls.push({ name: "connectSupervisor", args: [o] });
    return session;
  };
  return { deps, calls, session, named: (n) => calls.filter((c) => c.name === n) };
}

function surfaceDeps(managed, over = {}) {
  return { probe: probe(), listModels: async () => [], runTierFlow: async () => {}, managed, ...over };
}

const byLabel = (label) => (items) => items.find((i) => i.label === label || i.label === `${label} (current)`);
const byPrefix = (prefix) => (items) => items.find((i) => typeof i.label === "string" && i.label.startsWith(prefix));

// ===========================================================================
// managedRoute.ts
// ===========================================================================

test("managedRoute: none, loading, ready; the FIM base only with autocomplete AND a FIM port", () => {
  const rec = (autocomplete) => ({ rowId: "r", autocomplete, at: "t" });
  assert.deepEqual(C.managedRoute(undefined, { genPort: 1 }), { state: "none" });
  assert.deepEqual(C.managedRoute(rec(true), undefined), { state: "loading" });
  assert.deepEqual(C.managedRoute(rec(false), { genPort: 4100, fimPort: 4101 }), { state: "ready", fnGenApiBase: "http://127.0.0.1:4100/v1" });
  assert.deepEqual(C.managedRoute(rec(true), { genPort: 4100 }), { state: "ready", fnGenApiBase: "http://127.0.0.1:4100/v1" });
  assert.deepEqual(C.managedRoute(rec(true), { genPort: 4100, fimPort: 4101 }), {
    state: "ready",
    fnGenApiBase: "http://127.0.0.1:4100/v1",
    fimApiBase: "http://127.0.0.1:4101",
  });
  assert.equal(C.MANAGED_RECORD_KEY, "column80.managedSetup");
  assert.equal(C.LOADING_WAIT_MS, 20000);
});

test("isManagedRecord refuses what a hand edit or an older build can leave in globalState", () => {
  assert.ok(C.isManagedRecord({ rowId: "r", autocomplete: false, at: "t" }));
  for (const bad of [undefined, null, "r", {}, { rowId: "", autocomplete: true, at: "t" }, { rowId: "r", autocomplete: "yes", at: "t" }, { rowId: "r", autocomplete: true }]) {
    assert.equal(C.isManagedRecord(bad), false, JSON.stringify(bad));
  }
});

test("managedFimGenerate: ready sends to the FIM base; loading waits once, then refuses with the not-ready wording", async () => {
  const sent = [];
  const infill = async (p) => {
    sent.push(p.apiBase);
    return { text: "x", ttftMs: 1, totalMs: 1 };
  };
  let route = { state: "ready", fnGenApiBase: "http://127.0.0.1:1/v1", fimApiBase: "http://127.0.0.1:2" };
  const waits = [];
  const gen = C.managedFimGenerate({ route: () => route, waitReady: async (ms) => waits.push(ms), infill });
  const params = { apiBase: "http://127.0.0.1:11434", model: "m", prefix: "a", suffix: "b", maxTokens: 8, temperature: 0, signal: new AbortController().signal };
  assert.equal((await gen(params)).text, "x");
  assert.deepEqual(sent, ["http://127.0.0.1:2"], "the settings' apiBase is replaced by the route's FIM base");
  assert.deepEqual(waits, [], "no wait when ready");

  route = { state: "loading" };
  await assert.rejects(gen(params), new RegExp(C.MANAGED_NOT_READY));
  assert.deepEqual(waits, [20000], "one bounded wait of LOADING_WAIT_MS");

  // Ready arrives during the wait: the request goes through.
  const gen2 = C.managedFimGenerate({
    route: () => route,
    waitReady: async () => {
      route = { state: "ready", fnGenApiBase: "http://127.0.0.1:1/v1", fimApiBase: "http://127.0.0.1:3" };
    },
    infill,
  });
  route = { state: "loading" };
  await gen2(params);
  assert.equal(sent.at(-1), "http://127.0.0.1:3");

  // Ready without a FIM base (autocomplete off) refuses: never Ollama, never the gen server.
  route = { state: "ready", fnGenApiBase: "http://127.0.0.1:1/v1" };
  await assert.rejects(gen(params), new RegExp(C.MANAGED_NOT_READY));
});

// ===========================================================================
// managedPlan.ts
// ===========================================================================

test("planManagedSetup: objects carry FIM only with autocomplete; present objects, an extracted runtime and a local Ollama blob count 0", async () => {
  const store = fs.mkdtempSync(path.join(SCRATCH, "plan-"));
  const runtime = C.llamaRuntimeArtifacts(PK);
  const all = C.artifactsFor(GEMMA, PK);
  const weights = all.filter((a) => !runtime.some((r) => r.sha256 === a.sha256));
  const noBlobs = { ollamaBlobs: [path.join(store, "no-such-blob")] };

  const off = await C.planManagedSetup(store, GEMMA, false, PK, noBlobs);
  assert.deepEqual(off.objects.sort(), all.map((a) => a.sha256).sort());
  assert.equal(off.fim, undefined);
  assert.equal(off.downloadBytes, all.reduce((n, a) => n + a.sizeBytes, 0), "an empty store downloads every artifact");
  assert.deepEqual(off.runtime.map((a) => a.sha256), runtime.map((a) => a.sha256), "runtime archives in pinned order");

  const on = await C.planManagedSetup(store, GEMMA, true, PK, noBlobs);
  assert.ok(on.objects.includes(C.FIM_ROW.sha256), "autocomplete registers the FIM blob");
  assert.equal(on.downloadBytes, off.downloadBytes + C.FIM_ROW.sizeBytes);

  // One weight present at its size (sparse), the first runtime extracted, the
  // FIM blob in a local Ollama at its size.
  fs.mkdirSync(path.join(store, "objects"), { recursive: true });
  const w = weights[0];
  fs.closeSync(fs.openSync(C.objectPath(store, w.sha256), "w"));
  fs.truncateSync(C.objectPath(store, w.sha256), w.sizeBytes);
  fs.mkdirSync(C.runtimeDir(store, runtime[0].sha256), { recursive: true });
  const blob = path.join(store, "ollama-blob");
  fs.closeSync(fs.openSync(blob, "w"));
  fs.truncateSync(blob, C.FIM_ROW.sizeBytes);
  const seeded = await C.planManagedSetup(store, GEMMA, true, PK, { ollamaBlobs: [blob] });
  assert.equal(seeded.downloadBytes, off.downloadBytes - w.sizeBytes - runtime[0].sizeBytes, "F10: present objects and a reusable Ollama blob count 0");
  assert.ok(!seeded.missing.some((a) => a.sha256 === C.FIM_ROW.sha256));

  // A wrong-size object is still missing.
  fs.truncateSync(C.objectPath(store, w.sha256), 10);
  const wrong = await C.planManagedSetup(store, GEMMA, false, PK, noBlobs);
  assert.ok(wrong.missing.some((a) => a.sha256 === w.sha256));
});

test("confirm and done sentences: GB at 10^9 one decimal, minutes at 10 MB/s, the variant's own measured tok/s", () => {
  const plan = { downloadBytes: 15_860_000_000 };
  assert.equal(
    C.confirmText(GEMMA, plan, 200e9),
    `Set up Gemma 4 26B + MTP? Downloads 15.9 GB from ${GEMMA.hosts.join(", ")}. Free disk: 200.0 GB. About 26 min at 10 MB/s.`,
  );
  assert.ok(C.confirmText(GEMMA, plan, undefined).includes("Free disk: unknown."));
  assert.equal(C.minutesAt10MBs(0), 1, "never 'About 0 min'");
  assert.equal(C.diskTooSmall(undefined, 1e12), false, "unknown free space passes; the store checks again");
  assert.equal(C.diskTooSmall(2 * GB - 1, GB), true, "need + 1 GiB");
  assert.equal(C.diskTooSmall(2 * GB, GB), false);
  assert.equal(C.doneText(GEMMA, false, 371.2, false), "Gemma 4 26B + MTP is ready: 371.2 tok/s on this machine (375 on an RTX 5080).");
  assert.equal(
    C.doneText(GEMMA, true, 200, true),
    "Gemma 4 26B + MTP is ready: 200 tok/s on this machine (286 on an RTX 5080). That is slower than measured.",
  );
  const estimate = C.CATALOGUE.find((r) => r.runtime === "llama-server" && r.measured === undefined);
  assert.equal(C.doneText(estimate, false, 50, false), `${estimate.name} is ready: 50 tok/s on this machine.`, "an estimate names no reference speed");
});

// ===========================================================================
// store.ts additions and the uninstall script
// ===========================================================================

test("editorIdFor: 16 hex of the extensions dir's real path; stable across versions, followed through a symlink", () => {
  const exts = path.join(SCRATCH, "editor-a", "extensions");
  fs.mkdirSync(path.join(exts, "col-1.0.0"), { recursive: true });
  fs.mkdirSync(path.join(exts, "col-2.0.0"), { recursive: true });
  const id = C.editorIdFor(path.join(exts, "col-1.0.0"));
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(id, crypto.createHash("sha256").update(fs.realpathSync(exts)).digest("hex").slice(0, 16));
  assert.equal(C.editorIdFor(path.join(exts, "col-2.0.0")), id, "an update changes only the extension's own folder");
  const link = path.join(SCRATCH, "editor-link");
  fs.symlinkSync(exts, link);
  assert.equal(C.editorIdFor(path.join(link, "col-1.0.0")), id, "realpath: a symlinked extensions dir is the same editor");
  assert.notEqual(C.editorIdFor(path.join(SCRATCH, "editor-b", "extensions", "col-1.0.0")), id);
});

test("readRegistrations: empty without a manifest, this editor's rows only, and an unreadable manifest throws", async () => {
  const store = fs.mkdtempSync(path.join(SCRATCH, "regs-"));
  assert.deepEqual(await C.readRegistrations(store, "a"), {});
  await C.register(store, "a", "row1", ["1".repeat(64)]);
  await C.register(store, "b", "row2", ["2".repeat(64)]);
  assert.deepEqual(await C.readRegistrations(store, "a"), { row1: ["1".repeat(64)] });
  assert.deepEqual(await C.readRegistrations(store, "nobody"), {});
  fs.writeFileSync(path.join(store, "manifest.json"), "{nope");
  await assert.rejects(C.readRegistrations(store, "a"), C.ManifestUnreadableError);
});

test("uninstall on a machine that never set anything up creates no store and does not throw", async () => {
  const store = path.join(SCRATCH, "never-made");
  const lines = [];
  await C.runUninstall({ extensionPath: path.join(SCRATCH, "exts", "c-1"), storeDir: store, log: (l) => lines.push(l) });
  assert.equal(fs.existsSync(store), false);
  assert.ok(lines.some((l) => l.includes("no store")));
});

// ===========================================================================
// the flow's own choices
// ===========================================================================

/** F13: the record's truth is the store file; a row's record is seeded there
 *  (and in globalState, the copy F1 pins). */
async function seed(managed, blob) {
  if (blob["column80.managedSetup"] !== undefined) {
    await C.writeRecordFile(managed.storeDir, managed.editorId, blob["column80.managedSetup"]);
  }
}

async function runFlow(managed, { blob = {}, quickPicks, message, over = {}, config } = {}) {
  await seed(managed, blob);
  M.__reset();
  if (config) Object.assign(S.config, config);
  const ctx = context(blob);
  const out = channel();
  S.respond.quickPick = quickPicks ?? [byPrefix("Gemma 4 26B + MTP — "), byLabel("Set it up for me")];
  S.respond.message = message ?? ((text, actions) => (actions.includes("Download and set up") ? "Download and set up" : undefined));
  await M.runSetupModels(ctx, out, surfaceDeps(managed, over));
  await settle();
  return { ctx, out };
}

test("a failed re-setup of a row this editor already registered puts that row's earlier objects back (not unregister)", async () => {
  const prior = ["9".repeat(64)];
  const f = fakes({ downloadError: "boom", registrations: { [GEMMA.id]: prior } });
  const { out } = await runFlow(f.deps);
  const reg = f.named("register");
  assert.equal(reg.length, 2, "register before the downloads, then the rollback's register");
  assert.deepEqual(reg[1].args.slice(1, 4), [f.deps.editorId, GEMMA.id, prior]);
  assert.equal(f.named("unregister").length, 0, "the earlier registration is never dropped");
  assert.equal(f.named("collectGarbage").length, 1);
  assert.ok(out.lines.some((l) => l.startsWith("[setup] managed failed at download")), out.lines.join("\n"));
  assert.equal(S.docs.length, 1, "the guide opens with the reason");
  assert.ok(S.docs[0].content.includes("boom"));
});

test("one flow per window: a second Set it up for me while one runs says so and registers nothing", async () => {
  let release;
  const hold = new Promise((r) => (release = r));
  const f = fakes({ hold });
  M.__reset();
  const ctxA = context();
  S.respond.message = (text, actions) => (actions.includes("Download and set up") ? "Download and set up" : undefined);
  S.respond.quickPick = [byPrefix("Gemma 4 26B + MTP — "), byLabel("Set it up for me")];
  const first = M.runSetupModels(ctxA, channel(), surfaceDeps(f.deps));
  await waitUntil(() => f.named("ensure").length === 1, "RIG: the first flow is waiting on ensure");
  S.respond.quickPick = [byPrefix("Gemma 4 26B + MTP — "), byLabel("Set it up for me")];
  await M.runSetupModels(context(), channel(), surfaceDeps(f.deps));
  assert.ok(S.messages.some((m) => m.text === "A setup is already running."));
  assert.equal(f.named("register").length, 1, "the second click registered nothing");
  release();
  await first;
});

test("a Basalt option with the installer built still opens its guide: M2c installs llama-server only", async () => {
  const f = fakes();
  await runFlow(f.deps, { quickPicks: [byPrefix("Qwen4 35B-A3B on Basalt"), byLabel("Set it up for me")] });
  assert.equal(S.docs.length, 1, "the guide");
  assert.equal(f.calls.filter((c) => c.name !== "freeBytes").length, 0, "no managed effect");
  assert.equal(S.quickPicks.length, 1, "no Set it up / Show me the steps pick for Basalt");
});

test("autocomplete off with a managed record runs the flow for the same row without autocomplete and moves the record", async () => {
  const f = fakes();
  const blob = { "column80.managedSetup": { rowId: GEMMA.id, autocomplete: true, at: "t" } };
  await runFlow(f.deps, { blob, quickPicks: [byLabel("Turn autocomplete off")] });
  const e = f.named("ensure");
  assert.equal(e.length, 1);
  assert.deepEqual(e[0].args, [{ rowId: GEMMA.id, autocomplete: false }, "switch"]);
  assert.equal(blob["column80.managedSetup"].autocomplete, false);
  assert.equal(S.config["column80.fimMode"], "off");
  assert.equal(S.updates.at(-1).key, "column80.fnGenProvider", "the provider is the last write");
});

// ===========================================================================
// orchestrator rulings: Use Ollama's Escape keeps a managed setup; a failed
// switch puts the previous one back
// ===========================================================================

const QWEN = row("qwen38-27b-dflash2-16gb");
const KEY = "column80.managedSetup";

test("Use Ollama dismissed at the tier picker keeps the managed record, stops nothing and restores the settings", async () => {
  const f = fakes();
  const record = { rowId: GEMMA.id, autocomplete: false, at: "t" };
  const blob = { [KEY]: record };
  const { out } = await runFlow(f.deps, {
    blob,
    config: { "column80.fnGenProvider": "local-openai", "column80.fimMode": "off" },
    quickPicks: [byLabel("Use Ollama (the tier picker)")],
    over: { runTierFlow: async () => "dismissed" },
  });
  assert.deepEqual(blob[KEY], record, "Escape changes nothing: the record stays");
  assert.equal(f.named("stop").length, 0, "Escape stops nothing");
  assert.equal(S.config["column80.fnGenProvider"], "local-openai", "the provider is restored");
  assert.ok(out.lines.some((l) => l.includes("the managed setup is kept")), out.lines.join("\n"));
});

test("Use Ollama with a tier picked clears the record and sends stop, after the pick", async () => {
  const f = fakes();
  const blob = { [KEY]: { rowId: GEMMA.id, autocomplete: false, at: "t" } };
  const order = [];
  await runFlow(f.deps, {
    blob,
    config: { "column80.fnGenProvider": "local-openai" },
    quickPicks: [byLabel("Use Ollama (the tier picker)")],
    over: {
      runTierFlow: async () => {
        order.push(`tier stops=${f.named("stop").length} record=${blob[KEY] !== undefined}`);
        return undefined;
      },
    },
  });
  assert.deepEqual(order, ["tier stops=0 record=true"], "nothing is stopped or cleared before a tier is picked");
  assert.equal(f.named("stop").length, 1);
  assert.equal(blob[KEY], undefined);
  assert.equal(S.config["column80.fnGenProvider"], "ollama");
});

test("F11 with the real tier flow: the pick clears the record and sends stop BEFORE the tier write; Escape there stops nothing", async () => {
  for (const escape of [false, true]) {
    const f = fakes();
    const realStop = f.deps.connectSupervisor;
    f.deps.connectSupervisor = async (o) => {
      const sess = await realStop(o);
      const stop = sess.stop;
      sess.stop = async () => {
        S.updates.push({ key: "STOP" });
        return stop();
      };
      return sess;
    };
    const record = { rowId: GEMMA.id, autocomplete: false, at: "t" };
    const blob = { [KEY]: record };
    M.__reset();
    S.config["column80.fnGenProvider"] = "local-openai";
    const ctx = context(blob);
    S.respond.quickPick = [
      byLabel("Use Ollama (the tier picker)"),
      // The tier picker: Escape, or an explicit tier (not the detected one), which writes hardwareTier.
      (items) => (escape ? undefined : items.find((i) => typeof i.label === "string" && !i.label.startsWith("$(check)") && i.kind !== -1)),
    ];
    S.respond.message = () => undefined;
    const deps = surfaceDeps(f.deps);
    delete deps.runTierFlow;
    await seed(f.deps, blob);
    await M.runSetupModels(ctx, channel(), deps);
    await settle();
    const keys = S.updates.map((u) => u.key);
    if (escape) {
      assert.deepEqual(blob[KEY], record, "Escape: the record stays");
      assert.ok(!keys.includes("STOP"), "Escape: no stop");
      assert.equal(S.config["column80.fnGenProvider"], "local-openai", "Escape: the provider is restored");
    } else {
      assert.equal(blob[KEY], undefined, "a pick clears the record");
      const stopAt = keys.indexOf("STOP");
      const tierAt = keys.indexOf("column80.hardwareTier");
      assert.ok(stopAt >= 0 && tierAt >= 0, `RIG: a stop and a tier write; got ${JSON.stringify(keys)}`);
      assert.ok(stopAt < tierAt, `F11: stop before the tier flow's write; got ${JSON.stringify(keys)}`);
      assert.ok(keys.indexOf("column80.fnGenProvider") < stopAt, "F11: the provider switch is provisional, before the picker");
    }
  }
});

test("a failed switch from managed A to B re-ensures A with switch; A's record kept, no stop, a restored line", async () => {
  const f = fakes({ verify: { ok: false, stage: "residency", reason: "spilled or not on the GPU" } });
  const recordA = { rowId: GEMMA.id, autocomplete: false, at: "t" };
  const blob = { [KEY]: recordA };
  const { out } = await runFlow(f.deps, { blob, quickPicks: [byPrefix(`${QWEN.name} — `), byLabel("Set it up for me")] });
  assert.deepEqual(
    f.named("ensure").map((c) => c.args),
    [
      [{ rowId: QWEN.id, autocomplete: false }, "switch"],
      [{ rowId: GEMMA.id, autocomplete: false }, "switch"],
    ],
  );
  assert.equal(f.named("stop").length, 0, "F10's stop is only for a flow that started from no managed setup");
  assert.deepEqual(blob[KEY], recordA, "A's record is kept");
  assert.ok(out.lines.includes(`[setup] managed restored ${GEMMA.id}`), out.lines.join("\n"));
  assert.equal(f.named("unregister").length, 1, "B's registration is still rolled back");
  assert.equal(S.docs.length, 1, "the guide opens with the reason");
});

test("a failed switch whose restore also fails says so, keeps A's record and stops nothing", async () => {
  const f = fakes({
    verify: { ok: false, stage: "generation", reason: "the generation stream ended early" },
    ensureFails: (setup) => setup.rowId === GEMMA.id,
  });
  const recordA = { rowId: GEMMA.id, autocomplete: false, at: "t" };
  const blob = { [KEY]: recordA };
  const { out } = await runFlow(f.deps, { blob, quickPicks: [byPrefix(`${QWEN.name} — `), byLabel("Set it up for me")] });
  assert.equal(f.named("ensure").length, 2);
  assert.ok(out.lines.includes(`[setup] managed restore failed: could not start ${GEMMA.id}`), out.lines.join("\n"));
  assert.deepEqual(blob[KEY], recordA);
  assert.equal(f.named("stop").length, 0);
});

test("a failed setup from no managed setup still sends stop (F10)", async () => {
  const f = fakes({ verify: { ok: false, stage: "devices", reason: "running on CPU: no CUDA device" } });
  await runFlow(f.deps);
  assert.equal(f.named("ensure").length, 1, "nothing to restore");
  assert.equal(f.named("stop").length, 1);
});

// ===========================================================================
// fn-gen's managed arm
// ===========================================================================

test("fn-gen with a managed record: ready dials the route, not localApiBase, at the row's window; stopped closes the gate with no request", async () => {
  const rt = B.managedRuntime;
  const ctx = context();
  const record = { rowId: GEMMA.id, autocomplete: true, at: "t" };
  const session = { on: () => () => {}, close() {}, ensure: async () => undefined, stop: async () => undefined, status: async () => undefined };
  B.__state.config = { fnGenProvider: "local-openai", localApiBase: "http://127.0.0.1:9999/v1" };
  const seen = [];
  const listLocalModels = async (base) => {
    seen.push(base);
    return ["gemma4-26b"];
  };
  const out = channel();

  rt.adopt(ctx, out, record, session, { ev: "ready", genPort: 41001, genPid: 7, fimPort: 41002, setup: record, gen: 1 });
  const ready = await B.buildFnGenService(out, () => {}, undefined, { listLocalModels });
  assert.deepEqual(seen, ["http://127.0.0.1:41001/v1"], "the route's base, never localApiBase");
  assert.equal(ready.tier.fnGenEnabled, true);
  assert.equal(ready.config.apiBase, "http://127.0.0.1:41001/v1");
  assert.equal(ready.config.numCtx, GEMMA.fim.ctx, "G10: the row's -c (with autocomplete, fim.ctx)");
  assert.equal(ready.config.model, "gemma4-26b", "the managed server's one model is adopted");

  // The server stops: the gate closes without dialling.
  seen.length = 0;
  await rt.stopServers(async () => session, ctx, out, record);
  const closed = await B.buildFnGenService(out, () => {}, undefined, { listLocalModels });
  assert.equal(closed.tier.fnGenEnabled, false);
  assert.match(closed.tier.message, /not ready: the model server is still loading/);
  assert.deepEqual(seen, [], "a closed gate dials nothing");

  rt.clearFor(ctx);
  B.__state.config = {};
  assert.deepEqual(fetchCalls, [], "nothing in this file reached the network");
});

// ===========================================================================
// M2c loop 2: F13 (record file + sync), F14 (setup lock + journal), F15, and
// the review's E1-E7 as regression rows
// ===========================================================================

/** One in-memory supervisor every window's session talks to: what runs is
 *  shared, and every event reaches every connected session. */
function sharedSupervisor() {
  const sup = { running: undefined, gen: 0, sessions: new Set(), ops: [] };
  const readyFor = (setup) => ({
    ev: "ready",
    genPort: 42000 + sup.gen,
    genPid: 100 + sup.gen,
    ...(setup.autocomplete ? { fimPort: 43000 + sup.gen, fimPid: 200 + sup.gen } : {}),
    setup: { ...setup },
    gen: sup.gen,
  });
  const emit = (ev, m) => {
    for (const s of [...sup.sessions]) for (const fn of [...(s.l[ev] ?? [])]) fn(m);
  };
  sup.start = (setup) => {
    sup.gen += 1;
    sup.running = { rowId: setup.rowId, autocomplete: setup.autocomplete };
    emit("starting", { ev: "starting", setup: sup.running, gen: sup.gen });
    const r = readyFor(sup.running);
    emit("ready", r);
    return r;
  };
  sup.connect = async () => {
    const s = {
      l: {},
      on(ev, fn) {
        (this.l[ev] ??= []).push(fn);
        return () => {
          this.l[ev] = (this.l[ev] ?? []).filter((f) => f !== fn);
        };
      },
      async ensure(setup, mode) {
        sup.ops.push({ op: "ensure", setup, mode });
        if (sup.running && (mode === "attach" || (sup.running.rowId === setup.rowId && sup.running.autocomplete === setup.autocomplete))) {
          return readyFor(sup.running);
        }
        return sup.start(setup);
      },
      async stop() {
        sup.ops.push({ op: "stop" });
        sup.running = undefined;
        emit("down", { ev: "down", reason: "stopped" });
        return { ev: "down", reason: "stopped" };
      },
      async status() {
        if (!sup.running) return { ev: "status", state: "idle", gen: sup.gen };
        const r = readyFor(sup.running);
        return { ev: "status", state: "ready", setup: sup.running, genPort: r.genPort, genPid: r.genPid, ...(r.fimPort !== undefined ? { fimPort: r.fimPort, fimPid: r.fimPid } : {}), gen: sup.gen };
      },
      close() {
        sup.sessions.delete(s);
      },
    };
    sup.sessions.add(s);
    return s;
  };
  return sup;
}

const waitUntil = async (cond, what) => {
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const actContext = () => ({ ...context(), extension: { packageJSON: { version: "9.9.9" } } });
const storeFakes = () => {
  const calls = [];
  const rec = (name) => async (...args) => {
    calls.push({ name, args });
    if (name === "collectGarbage") return { removed: [], freedBytes: 0 };
  };
  return { calls, fns: { register: rec("register"), unregister: rec("unregister"), collectGarbage: rec("collectGarbage") } };
};

test("F13 store helpers: the record file is written by rename and read back; no store or no records folder is absent", async () => {
  const store = fs.mkdtempSync(path.join(SCRATCH, "rec-"));
  const ed = "a".repeat(16);
  assert.deepEqual(C.readRecordFile(path.join(store, "missing"), ed), { kind: "absent" }, "no store: no record yet");
  assert.deepEqual(C.readRecordFile(store, ed), { kind: "absent" }, "no records folder: no record yet");
  const record = { rowId: GEMMA.id, autocomplete: true, at: "2026-12-19T00:00:00.000Z" };
  await C.writeRecordFile(store, ed, record);
  assert.deepEqual(C.readRecordFile(store, ed), { kind: "present", value: record });
  assert.deepEqual(fs.readdirSync(path.join(store, "records")), [`${ed}.json`], "no tmp file left behind");
  await C.writeRecordFile(store, ed, undefined);
  assert.deepEqual(C.readRecordFile(store, ed), { kind: "absent" }, "cleared: absent");
  if (process.getuid && process.getuid() !== 0) {
    const locked = fs.mkdtempSync(path.join(SCRATCH, "rec-locked-"));
    fs.mkdirSync(path.join(locked, "records"), { mode: 0o000 });
    try {
      assert.equal(C.readRecordFile(locked, ed).kind, "unreadable", "a records folder that exists and cannot be listed");
    } finally {
      fs.chmodSync(path.join(locked, "records"), 0o700);
    }
  }
});

test("F13 two windows, one store, one supervisor: window 2 picks up window 1's setup on a settings change and drops it when window 1 clears", async () => {
  const sup = sharedSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "two-"));
  const editorId = "b".repeat(16);
  const W1 = new B.ManagedRuntime();
  const W2 = B.managedRuntime; // the one fn-gen reads
  const ctx1 = actContext();
  const ctx2 = actContext();
  const out1 = channel();
  const out2 = channel();
  W1.activate(ctx1, out1, sup.connect, { storeDir: store, editorId });
  W2.activate(ctx2, out2, sup.connect, { storeDir: store, editorId });
  assert.equal(sup.sessions.size, 0, "no record: neither window connects (Invariant 3)");

  // Window 1 sets up R: the supervisor switches, the record is written.
  const R = { rowId: GEMMA.id, autocomplete: false, at: "2026-12-19T01:00:00.000Z" };
  const s1 = await sup.connect();
  const ready = await s1.ensure(R, "switch");
  await B.writeManagedRecord(ctx1, store, editorId, R);
  W1.adopt(ctx1, out1, R, s1, ready);

  // E5: before the sync, window 2 knows nothing. Its settings change arrives.
  assert.equal(W2.currentRecord(), undefined);
  W2.sync("settings changed");
  assert.ok(out2.lines.includes(`[setup] managed record synced none -> ${GEMMA.id} (settings changed)`), out2.lines.join("\n"));
  await waitUntil(() => W2.currentState() === "ready", "window 2 ready");
  assert.deepEqual(sup.ops.filter((o) => o.op === "ensure").map((o) => o.mode), ["switch", "attach"], "window 2 attaches, never switches");
  assert.equal(W2.route().fnGenApiBase, `http://127.0.0.1:${ready.genPort}/v1`);
  B.__state.config = { fnGenProvider: "local-openai" };
  const seen = [];
  const built = await B.buildFnGenService(out2, () => {}, undefined, { listLocalModels: async (b) => (seen.push(b), ["m"]) });
  assert.equal(built.tier.fnGenEnabled, true, "E5: fn-gen in window 2 uses the managed server");
  assert.deepEqual(seen, [`http://127.0.0.1:${ready.genPort}/v1`]);

  // Window 1 clears (Connect, Use Ollama, Remove): stop, then the record goes.
  await W1.stopServers(sup.connect, ctx1, out1, undefined);
  await B.writeManagedRecord(ctx1, store, editorId, undefined);
  W1.clearFor(ctx1);
  W2.sync("settings changed");
  assert.ok(out2.lines.includes(`[setup] managed record synced ${GEMMA.id} -> none (settings changed)`), out2.lines.join("\n"));
  assert.equal(W2.currentRecord(), undefined);
  assert.deepEqual(W2.route(), { state: "none" }, "window 2 drops it: fn-gen follows the settings again");
  assert.equal(ctx2.blob[KEY], undefined, "window 2 never wrote a record of its own");
  W2.dispose();
  W1.dispose();
  B.__state.config = {};
});

test("F13: a supervisor ready for a setup this window did not expect re-reads the record (R -> R') and attaches", async () => {
  const sup = sharedSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "rr-"));
  const editorId = "c".repeat(16);
  const R = { rowId: GEMMA.id, autocomplete: false, at: "2026-12-19T01:00:00.000Z" };
  await B.writeManagedRecord(actContext(), store, editorId, R);
  const W = new B.ManagedRuntime();
  const out = channel();
  W.activate(actContext(), out, sup.connect, { storeDir: store, editorId });
  await waitUntil(() => W.currentState() === "ready", "attach to R");
  // Another window of this editor switches to R' and records it.
  const R2 = { rowId: QWEN.id, autocomplete: false, at: "2026-12-19T02:00:00.000Z" };
  await B.writeManagedRecord(actContext(), store, editorId, R2);
  const other = await sup.connect();
  await other.ensure(R2, "switch");
  await waitUntil(() => W.currentRecord()?.rowId === QWEN.id && W.currentState() === "ready", "R' adopted");
  assert.ok(out.lines.includes(`[setup] managed record synced ${GEMMA.id} -> ${QWEN.id} (supervisor starting)`), out.lines.join("\n"));
  assert.ok(!out.lines.some((l) => /set up in another editor/.test(l)), "the record and what runs agree again");
  W.dispose();
});

test("F13/E6: what RUNS routes; a setup from another editor is routed to and shown, never switched", async () => {
  const sup = sharedSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "run-"));
  const editorId = "d".repeat(16);
  const A = { rowId: GEMMA.id, autocomplete: true, at: "2026-12-19T01:00:00.000Z" };
  await B.writeManagedRecord(actContext(), store, editorId, A);
  sup.start({ rowId: QWEN.id, autocomplete: false }); // another editor's setup runs
  const W = new B.ManagedRuntime();
  const out = channel();
  W.activate(actContext(), out, sup.connect, { storeDir: store, editorId });
  await waitUntil(() => W.currentState() === "ready", "attach");
  const route = W.route();
  assert.equal(route.fnGenApiBase, `http://127.0.0.1:${42000 + sup.gen}/v1`);
  assert.equal(route.fimApiBase, undefined, "what runs has no FIM server");
  assert.equal(W.fimActive(), true, "loop 3 #1: the record has autocomplete, so FIM stays managed and is not ready; never Ollama");
  assert.deepEqual(W.runningSetup(), { rowId: QWEN.id, autocomplete: false });
  assert.equal(W.status.text, `$(warning) Column 80: running ${QWEN.name} (set up in another editor)`);
  assert.equal(W.status.command, "column80.setUpModels");
  assert.ok(!sup.ops.some((o) => o.mode === "switch"), "never switched automatically");
  assert.deepEqual(W.currentRecord(), A, "this editor's record is untouched");
  W.dispose();
});

test("F14/E6: activation finds a dead window's journal, takes the lock, puts `from` back and unregisters only that editor's row", async () => {
  const sup = sharedSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "jr-"));
  const editorId = "e".repeat(16);
  const A = { rowId: GEMMA.id, autocomplete: false, at: "2026-12-19T01:00:00.000Z" };
  await B.writeManagedRecord(actContext(), store, editorId, A);
  sup.start({ rowId: QWEN.id, autocomplete: false }); // the reload interrupted A -> B
  await C.writeJournal(store, { editorId, rowId: QWEN.id, prior: null, from: { rowId: A.rowId, autocomplete: false }, to: { rowId: QWEN.id, autocomplete: false }, at: "2026-12-19T02:00:00.000Z" });
  const sf = storeFakes();
  const W = new B.ManagedRuntime();
  const out = channel();
  W.activate(actContext(), out, sup.connect, { storeDir: store, editorId, store: sf.fns, connectOnly: sup.connect });
  await waitUntil(() => W.currentState() === "ready" && !fs.existsSync(C.journalPath(store)), "rollback + attach");
  assert.deepEqual(sup.ops.filter((o) => o.op === "ensure").map((o) => [o.setup.rowId, o.mode]), [[GEMMA.id, "switch"], [GEMMA.id, "attach"]]);
  assert.deepEqual(sf.calls.map((c) => [c.name, c.args[0], typeof c.args[1] === "string" ? c.args[1] : null, typeof c.args[2] === "string" ? c.args[2] : null]), [
    ["unregister", store, editorId, QWEN.id],
    ["collectGarbage", store, null, null],
  ]);
  assert.ok(out.lines.includes(`[setup] managed restored ${GEMMA.id}`), out.lines.join("\n"));
  assert.deepEqual(W.runningSetup(), { rowId: GEMMA.id, autocomplete: false }, "the verified setup runs again, not the unverified one");
  assert.equal(fs.existsSync(C.setupLockPath(store)), false, "the lock is released");
  W.dispose();
});

test("F14: activation leaves a journal alone while a live window holds the setup lock", async () => {
  const sup = sharedSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "jl-"));
  const editorId = "f".repeat(16);
  await C.writeJournal(store, { editorId, rowId: QWEN.id, prior: null, to: { rowId: QWEN.id, autocomplete: false }, at: "t" });
  let release;
  const held = C.withFileLock(C.setupLockPath(store), { label: "setup", what: "setting up a model" }, () => new Promise((r) => (release = r)));
  await waitUntil(() => fs.existsSync(C.setupLockPath(store)), "the other window's lock");
  const sf = storeFakes();
  const W = new B.ManagedRuntime();
  const out = channel();
  W.activate(actContext(), out, sup.connect, { storeDir: store, editorId, store: sf.fns });
  await waitUntil(() => out.lines.some((l) => l.includes("journal left to the window")), "the refusal line");
  assert.equal(sf.calls.length, 0, "nothing rolled back under a live setup");
  assert.ok(fs.existsSync(C.journalPath(store)));
  release();
  await held;
  W.dispose();
});

test("F14/E4: a setup running in another window refuses this one after the confirm; nothing registered", async () => {
  const f = fakes();
  let release;
  const held = C.withFileLock(C.setupLockPath(f.deps.storeDir), { label: "setup", what: "setting up a model" }, () => new Promise((r) => (release = r)));
  await waitUntil(() => fs.existsSync(C.setupLockPath(f.deps.storeDir)), "the other window's lock");
  const { out } = await runFlow(f.deps);
  assert.ok(S.messages.some((m) => m.text === "A setup is already running in another Column 80 window."), JSON.stringify(S.messages));
  assert.equal(f.named("register").length, 0);
  assert.equal(f.named("unregister").length, 0, "the other window's registration is never touched");
  assert.ok(out.lines.some((l) => l.includes("a setup is already running in another Column 80 window")));
  release();
  await held;
});

test("F14: the journal names the setup in flight while it runs and is gone after success and after a failure", async () => {
  for (const fail of [false, true]) {
    const f = fakes(fail ? { downloadError: "boom" } : {});
    let seen;
    const reg = f.deps.register;
    f.deps.register = async (...a) => {
      seen ??= C.readJournal(f.deps.storeDir);
      return reg(...a);
    };
    await runFlow(f.deps);
    const j = await seen;
    assert.equal(j.editorId, f.deps.editorId);
    assert.equal(j.rowId, GEMMA.id);
    assert.equal(j.prior, null);
    assert.deepEqual(j.to, { rowId: GEMMA.id, autocomplete: false });
    assert.equal(j.from, undefined);
    assert.equal(fs.existsSync(C.journalPath(f.deps.storeDir)), false, `journal deleted (fail=${fail})`);
    assert.equal(fs.existsSync(C.setupLockPath(f.deps.storeDir)), false, `lock released (fail=${fail})`);
  }
});

test("F14: a new flow rolls back a leftover journal before its own register", async () => {
  const f = fakes();
  await C.writeJournal(f.deps.storeDir, { editorId: f.deps.editorId, rowId: QWEN.id, prior: ["7".repeat(64)], to: { rowId: QWEN.id, autocomplete: false }, at: "t" });
  const { out } = await runFlow(f.deps);
  const order = f.calls.filter((c) => c.name === "register").map((c) => c.args[2]);
  assert.deepEqual(order, [QWEN.id, GEMMA.id], "the leftover row's prior list goes back first, then this flow registers");
  assert.deepEqual(f.named("register")[0].args[3], ["7".repeat(64)]);
  assert.ok(out.lines.some((l) => l.includes("rolling back an unfinished setup")), out.lines.join("\n"));
});

test("F13: the flow writes the record to the store file and globalState; reads prefer the file", async () => {
  const f = fakes();
  const blob = {};
  await runFlow(f.deps, { blob });
  const file = C.readRecordFile(f.deps.storeDir, f.deps.editorId);
  assert.equal(file.kind, "present");
  assert.deepEqual(file.value, blob[KEY], "the same record in both");
  // A stale globalState copy loses to the file.
  const f2 = fakes({ storeDir: f.deps.storeDir });
  const stale = { [KEY]: { rowId: QWEN.id, autocomplete: false, at: "old" } };
  M.__reset();
  S.respond.quickPick = [() => undefined];
  await M.runSetupModels(context(stale), channel(), surfaceDeps(f2.deps)); // no seed: only globalState is stale
  const items = S.quickPicks[0];
  assert.ok(items.some((i) => i.label.startsWith(GEMMA.name) && i.label.endsWith("(current)")), "the file's row is current");
});

test("coordinator (a): a window's own switch is not reported as another window's", async () => {
  const f = fakes({ emit: true });
  M.__reset();
  const blob = { [KEY]: { rowId: GEMMA.id, autocomplete: false, at: "t" } };
  const ctx = context(blob);
  const out = channel();
  const rt = M.managedRuntime;
  rt.adopt(ctx, out, blob[KEY], f.session, { ev: "ready", genPort: 41001, genPid: 7, setup: { rowId: GEMMA.id, autocomplete: false }, gen: 1 });
  S.respond.quickPick = [byPrefix(`${QWEN.name} — `), byLabel("Set it up for me")];
  S.respond.message = (text, actions) => (actions.includes("Download and set up") ? "Download and set up" : undefined);
  await seed(f.deps, blob);
  await M.runSetupModels(ctx, out, surfaceDeps(f.deps));
  await settle();
  assert.equal(f.named("connectSupervisor").length, 0, "RIG: the switch went through the bound session");
  assert.equal(blob[KEY].rowId, QWEN.id);
  assert.ok(!out.lines.some((l) => /another (window|editor)|record synced/.test(l)), out.lines.join("\n"));
  rt.clearFor(ctx);
});

test("coordinator (b): with nothing to download the confirm says so, without hosts, free disk or minutes", () => {
  const plan = { downloadBytes: 0 };
  assert.equal(C.confirmText(GEMMA, plan, 500e9), `Set up ${GEMMA.name}? Nothing to download.`);
  assert.match(C.confirmText(GEMMA, { downloadBytes: 2e9 }, 500e9), /Downloads 2\.0 GB from .*Free disk: 500\.0 GB\. About 3 min/);
});

test("F15/E3: a resumable .partial counts only what is left, in the plan, the disk check and the confirm", async () => {
  const store = fs.mkdtempSync(path.join(SCRATCH, "partial-"));
  const rt = C.llamaRuntimeArtifacts(PK);
  const big = C.artifactsFor(GEMMA, PK).filter((a) => !rt.some((r) => r.sha256 === a.sha256)).sort((a, b) => b.sizeBytes - a.sizeBytes)[0];
  fs.mkdirSync(path.join(store, "objects"), { recursive: true });
  const part = C.objectPath(store, big.sha256) + ".partial";
  fs.closeSync(fs.openSync(part, "w"));
  fs.truncateSync(part, big.sizeBytes - 1e9);
  const full = await C.planManagedSetup(fs.mkdtempSync(path.join(SCRATCH, "empty-")), GEMMA, false, PK, { ollamaBlobs: [] });
  const plan = await C.planManagedSetup(store, GEMMA, false, PK, { ollamaBlobs: [] });
  assert.equal(plan.remaining[big.sha256], 1e9);
  assert.equal(plan.downloadBytes, full.downloadBytes - (big.sizeBytes - 1e9));
  assert.equal(C.diskTooSmall(plan.downloadBytes + 2 * GB, plan.downloadBytes), false, "a resume that fits is not refused");
  assert.match(C.confirmText(GEMMA, plan, 500e9), new RegExp(`Downloads ${C.gb(plan.downloadBytes).replace(".", "\\.")} GB`));
  // One bigger than the pin is discarded by the store: the whole file again.
  fs.truncateSync(part, big.sizeBytes + 5);
  assert.equal((await C.planManagedSetup(store, GEMMA, false, PK, { ollamaBlobs: [] })).remaining[big.sha256], big.sizeBytes);
});

test("F15/E1: Remove the current row, then Escape at the tier picker: the provider stays ollama, fnGenModel cleared", async () => {
  const f = fakes({ registrations: { [GEMMA.id]: ["a".repeat(64)] } });
  const blob = { [KEY]: { rowId: GEMMA.id, autocomplete: false, at: "t" } };
  M.__reset();
  Object.assign(S.config, { "column80.fnGenProvider": "local-openai", "column80.fnGenModel": "gemma", "column80.fimMode": "off" });
  S.respond.quickPick = [byLabel("Remove downloaded models"), (items) => items.find((i) => i.description === GEMMA.id)];
  S.respond.message = (text, actions) => (actions.includes("Remove") ? "Remove" : undefined);
  const out = channel();
  await seed(f.deps, blob);
  await M.runSetupModels(context(blob), out, surfaceDeps(f.deps, { runTierFlow: async () => "dismissed" }));
  await settle();
  assert.equal(blob[KEY], undefined, "record cleared");
  assert.equal(C.readRecordFile(f.deps.storeDir, f.deps.editorId).kind, "absent", "and its store file");
  assert.equal(S.config["column80.fnGenProvider"], "ollama");
  assert.equal(S.config["column80.fnGenModel"], undefined);
  assert.equal(S.config["column80.hardwareTier"], undefined, "the tier is left to auto");
  assert.ok(out.lines.includes("[setup] use ollama dismissed after removal; provider stays ollama"), out.lines.join("\n"));
});

test("F15/E2: a 24 GB card whose catalogue lists only the autocomplete half can still turn autocomplete off", async () => {
  const id = "gemma4-26b-mtp-24gb";
  const f = fakes();
  const blob = { [KEY]: { rowId: id, autocomplete: true, at: "t" } };
  M.__reset();
  Object.assign(S.config, { "column80.fnGenProvider": "local-openai", "column80.fimMode": "on" });
  let shown;
  S.respond.quickPick = [(items) => ((shown = items.map((i) => i.label)), byLabel("Turn autocomplete off")(items))];
  S.respond.message = (text, actions) => (actions.includes("Download and set up") ? "Download and set up" : undefined);
  await seed(f.deps, blob);
  await M.runSetupModels(context(blob), channel(), surfaceDeps(f.deps, { probe: probe("NVIDIA GeForce RTX 4090, 8.9, 580.95.05, 24564\n") }));
  await settle();
  assert.ok(!shown.some((l) => l.startsWith(row(id).name) && l.endsWith("no autocomplete")), "RIG: recommend() lists only the autocomplete half");
  assert.deepEqual(f.named("ensure")[0].args, [{ rowId: id, autocomplete: false }, "switch"]);
  assert.equal(blob[KEY].autocomplete, false);
  assert.equal(S.config["column80.fimMode"], "off");
});

test("F15 optionFor: builds either half; autocomplete on a row without a FIM model is refused", () => {
  const off = C.optionFor(GEMMA, false, "automatic");
  assert.equal(off.autocomplete, false);
  assert.equal(off.ctx, GEMMA.ctx);
  assert.match(off.label, /no autocomplete$/);
  assert.equal(C.optionFor(GEMMA, true, "automatic").ctx, GEMMA.fim.ctx);
  const noFim = C.CATALOGUE.find((r) => !r.fim);
  assert.ok(noFim, "RIG: a row without fim");
  assert.equal(C.optionFor(noFim, true, "automatic"), undefined);
});

test("F15/E7: with managed autocomplete the toggle never asks Ollama: ready is ready, not ready offers Set Up Models", async () => {
  const rt = B.managedRuntime;
  const ctx = actContext();
  const record = { rowId: GEMMA.id, autocomplete: true, at: "t" };
  const session = { on: () => () => {}, close() {}, ensure: async () => undefined, stop: async () => undefined, status: async () => undefined };
  const out = channel();
  let listed = 0;
  const list = async () => {
    listed += 1;
    return undefined;
  };
  const noOllama = async () => ({ exitCode: 1, stdout: "" });
  B.__state.config = { fimMode: "on" };
  B.__state.messages.length = 0;
  rt.adopt(ctx, out, record, session, { ev: "ready", genPort: 41001, genPid: 7, fimPort: 41002, setup: record, gen: 1 });
  assert.equal(await B.warnIfFimNotReady(out, list, noOllama), false, "ready: no warning");
  assert.equal(await B.resolveToggleWhileEnabled(out, list, noOllama), "disable", "ready: turning off just turns off");
  await rt.stopServers(async () => session, ctx, out, record);
  assert.equal(await B.warnIfFimNotReady(out, list, noOllama), true);
  const w = B.__state.messages.at(-1);
  assert.match(w.message, /the model server is stopped/);
  assert.ok(w.actions.includes("Open Set Up Models"), JSON.stringify(w));
  assert.ok(!B.__state.messages.some((m) => /Ollama|ollama serve/.test(m.message + m.actions.join())), "nothing about Ollama");
  assert.equal(await B.resolveToggleWhileEnabled(out, list, noOllama), "leave-enabled", "a dismissed warning changes nothing");
  assert.equal(listed, 0, "Ollama was never asked");
  rt.clearFor(ctx);
  B.__state.config = {};
});

// ===========================================================================
// M2c loop 3 (review-m2c-l2 #1-#6), with the reviewer's L1-L6 as regressions
// ===========================================================================

const net = require("net");

/** A sharedSupervisor whose connects are counted per entry point. */
function countingSupervisor() {
  const sup = sharedSupervisor();
  sup.spawnConnects = 0;
  sup.onlyConnects = 0;
  sup.spawning = async (o) => {
    sup.spawnConnects += 1;
    return sup.connect(o);
  };
  sup.existing = async (o) => {
    sup.onlyConnects += 1;
    if (sup.dead) throw new C.NoSupervisorError("nothing answered");
    return sup.connect(o);
  };
  return sup;
}

test("connectExisting: no runtime dir, or no socket, is NoSupervisorError and creates nothing; a listening supervisor gives a session", async () => {
  const base = fs.mkdtempSync(path.join(SCRATCH, "rt-"));
  const env = (dir) => ({ ...process.env, COLUMN80_SUPERVISOR_TEST: "1", COLUMN80_RUNTIME_DIR: dir });
  const opts = (dir) => ({ supervisorJs: "/nonexistent/supervisor.js", clientVersion: "9.9.9", env: env(dir), timeoutMs: 1000 });
  const absent = path.join(base, "absent");
  await assert.rejects(C.connectExisting(opts(absent)), (e) => e.name === "NoSupervisorError");
  assert.equal(fs.existsSync(absent), false, "the runtime dir is not created");
  const empty = path.join(base, "empty");
  fs.mkdirSync(empty, { mode: 0o700 });
  await assert.rejects(C.connectExisting(opts(empty)), (e) => e.name === "NoSupervisorError");
  assert.deepEqual(fs.readdirSync(empty), [], "no spawn lock, no log, no socket: nothing was spawned");

  const live = path.join(base, "live");
  fs.mkdirSync(live, { mode: 0o700 });
  const hellos = [];
  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.op === "hello") {
          hellos.push(msg);
          sock.write(JSON.stringify({ ev: "hello", proto: C.PROTO, version: "t", id: msg.id }) + "\n");
        }
      }
    });
  });
  await new Promise((r) => server.listen(path.join(live, "sup.sock"), r));
  const session = await C.connectExisting(opts(live));
  assert.equal(hellos.length, 1, "one hello");
  assert.equal(session.version, "t");
  session.close();
  await new Promise((r) => server.close(r));
});

test("loop 3 #1 / L5: another window of THIS editor mid-switch A -> B: FIM is not ready (never Ollama) and nothing says 'another editor'", async () => {
  const sup = countingSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "l5-"));
  const editorId = "1".repeat(16);
  const A = { rowId: QWEN.id, autocomplete: true, at: "t0" };
  await C.writeRecordFile(store, editorId, A);
  const W = new B.ManagedRuntime();
  const out = channel();
  W.activate(actContext(), out, sup.spawning, { storeDir: store, editorId, connectOnly: sup.existing });
  await waitUntil(() => W.currentState() === "ready", "attach A");
  // Window 1's flow: its journal names B, then it switches.
  await C.writeJournal(store, { editorId, rowId: GEMMA.id, prior: null, from: { rowId: A.rowId, autocomplete: true }, to: { rowId: GEMMA.id, autocomplete: false }, at: "t1", ensureSent: true });
  const other = await sup.connect();
  await other.ensure({ rowId: GEMMA.id, autocomplete: false }, "switch");
  await waitUntil(() => W.runningSetup()?.rowId === GEMMA.id, "W sees B");
  assert.equal(W.fimActive(), true, "FIM stays on the managed route");
  assert.equal(W.route().fimApiBase, undefined, "with no FIM base: not ready");
  assert.ok(!out.lines.some((l) => /set up in another editor/.test(l)), out.lines.join("\n"));
  assert.ok(out.lines.some((l) => /another window of this editor is setting it up/.test(l)));
  assert.notEqual(W.status.text.includes("another editor"), true);
  // Only R -> none hands FIM back to Ollama.
  await C.writeRecordFile(store, editorId, undefined);
  W.sync("settings changed");
  assert.equal(W.fimActive(), false);
  W.dispose();
});

test("loop 3 #1: FIM readiness with a record that has autocomplete and a running setup without FIM: managed not-ready, Ollama never asked", async () => {
  const rt = B.managedRuntime;
  const ctx = actContext();
  const record = { rowId: GEMMA.id, autocomplete: true, at: "t" };
  const session = { on: () => () => {}, close() {}, ensure: async () => undefined, stop: async () => undefined, status: async () => undefined };
  rt.adopt(ctx, channel(), record, session, { ev: "ready", genPort: 41001, genPid: 7, setup: { rowId: QWEN.id, autocomplete: false }, gen: 1 });
  B.__state.config = { fimMode: "on" };
  B.__state.messages.length = 0;
  let listed = 0;
  assert.equal(await B.warnIfFimNotReady(channel(), async () => (listed++, undefined), async () => ({ exitCode: 1, stdout: "" })), true);
  assert.match(B.__state.messages.at(-1).message, /the model server is still loading/);
  assert.equal(listed, 0);
  rt.clearFor(ctx);
  B.__state.config = {};
});

test("loop 3 #2 / L3: after `lost`, a sync re-adopts a running supervisor connect-only (no spawn, no ensure); none answering stays stopped", async () => {
  const sup = countingSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "l3-"));
  const editorId = "2".repeat(16);
  const A = { rowId: QWEN.id, autocomplete: true, at: "t0" };
  await C.writeRecordFile(store, editorId, A);
  const W = new B.ManagedRuntime();
  const out = channel();
  W.activate(actContext(), out, sup.spawning, { storeDir: store, editorId, connectOnly: sup.existing });
  await waitUntil(() => W.currentState() === "ready", "attach");
  const spawnsBefore = sup.spawnConnects;
  // The supervisor dies: every connection is lost, and nothing answers.
  for (const s of [...sup.sessions]) for (const fn of [...(s.l.lost ?? [])]) fn({ ev: "lost" });
  sup.sessions.clear();
  sup.running = undefined;
  sup.dead = true;
  assert.equal(W.currentState(), "stopped");
  W.sync("window focused");
  await waitUntil(() => out.lines.some((l) => l.includes("no supervisor answers")), "the connect-only miss");
  assert.equal(W.currentState(), "stopped", "nothing answers: still stopped");
  // Another window starts it again.
  sup.dead = false;
  const other = await sup.connect();
  const ready = await other.ensure(A, "attach");
  const ensuresBefore = sup.ops.filter((o) => o.op === "ensure").length;
  W.sync("settings changed");
  await waitUntil(() => W.currentState() === "ready", "re-adopted");
  assert.equal(W.route().fnGenApiBase, `http://127.0.0.1:${ready.genPort}/v1`);
  assert.equal(W.route().fimApiBase, `http://127.0.0.1:${ready.fimPort}`);
  assert.equal(sup.spawnConnects, spawnsBefore, "no spawn-capable connect");
  assert.equal(sup.ops.filter((o) => o.op === "ensure").length, ensuresBefore, "no ensure (E5)");
  // It is a lease again: a later restart reaches it.
  await other.stop();
  assert.equal(W.currentState(), "stopped");
  W.dispose();
});

test("loop 3 #2: Set Up Models shows Start in a window with no session, even while the supervisor says ready", async () => {
  const f = fakes({ state: "ready" });
  const blob = { [KEY]: { rowId: GEMMA.id, autocomplete: false, at: "t" } };
  await seed(f.deps, blob);
  M.__reset();
  const ctx = context(blob);
  const out = channel();
  // This window's runtime: activated here, its attach failed, so no session.
  M.managedRuntime.activate(ctx, out, async () => {
    throw new Error("no supervisor");
  }, { storeDir: f.deps.storeDir, editorId: f.deps.editorId, connectOnly: async () => { throw new Error("none"); } });
  await waitUntil(() => M.managedRuntime.currentState() === "stopped", "stopped");
  let labels;
  S.respond.quickPick = [(items) => ((labels = items.map((i) => i.label)), undefined)];
  await M.runSetupModels(ctx, out, surfaceDeps(f.deps));
  assert.ok(labels.includes("Start the model server"), `the supervisor says ready, but this window has no session: ${labels.join(" | ")}`);
  assert.ok(out.lines.some((l) => l.includes("(this window has no session)")));
  M.managedRuntime.clearFor(ctx);
});

test("loop 3 #3 / L4: a record file that cannot be written fails the setup: rollback, the guide names the error, no globalState record, no settings", async (t) => {
  if (process.getuid && process.getuid() === 0) return t.skip("root writes anywhere");
  const f = fakes();
  fs.mkdirSync(path.join(f.deps.storeDir, "records"), { recursive: true });
  fs.chmodSync(path.join(f.deps.storeDir, "records"), 0o555);
  const blob = {};
  try {
    const { out } = await runFlow(f.deps, { blob });
    assert.equal(blob[KEY], undefined, "globalState is never written alone");
    assert.ok(out.lines.some((l) => l.startsWith("[setup] managed failed at record")), out.lines.join("\n"));
    assert.equal(f.named("stop").length, 1, "from none: the started server is stopped");
    assert.equal(f.named("unregister").length, 1);
    assert.equal(S.docs.length, 1);
    assert.match(S.docs[0].content, /stopped at the record step:.*could not be written/);
    assert.ok(!S.updates.some((u) => u.key === "column80.fnGenProvider"), "no settings");
  } finally {
    fs.chmodSync(path.join(f.deps.storeDir, "records"), 0o755);
  }
  // And the helper itself: throws, globalState untouched.
  const ro = fs.mkdtempSync(path.join(SCRATCH, "ro-"));
  fs.mkdirSync(path.join(ro, "records"), { mode: 0o555 });
  const ctx = actContext();
  await assert.rejects(B.writeManagedRecord(ctx, ro, "3".repeat(16), { rowId: GEMMA.id, autocomplete: false, at: "t" }));
  assert.equal(ctx.blob[KEY], undefined);
  fs.chmodSync(path.join(ro, "records"), 0o755);
});

test("loop 3 #4 / L1: activation with no record never spawns: a journal with no `from` and ensureSent false contacts no supervisor; otherwise connect-only", async () => {
  for (const ensureSent of [false, true]) {
    const sup = countingSupervisor();
    const store = fs.mkdtempSync(path.join(SCRATCH, "l1-"));
    const editorId = "4".repeat(16);
    await C.writeJournal(store, { editorId, rowId: GEMMA.id, prior: null, to: { rowId: GEMMA.id, autocomplete: false }, at: "t", ensureSent });
    const sf = storeFakes();
    const W = new B.ManagedRuntime();
    W.activate(actContext(), channel(), sup.spawning, { storeDir: store, editorId, store: sf.fns, connectOnly: sup.existing });
    await waitUntil(() => !fs.existsSync(C.journalPath(store)), "the journal rolled back");
    assert.equal(sup.spawnConnects, 0, `never a spawn-capable connect (ensureSent=${ensureSent})`);
    assert.equal(sup.onlyConnects, ensureSent ? 1 : 0, `connect-only only when ensure was sent (ensureSent=${ensureSent})`);
    assert.equal(sup.sessions.size, 0, "a rollback connection is closed");
    assert.equal(W.currentRecord(), undefined);
    assert.deepEqual(sf.calls.map((c) => c.name), ["unregister", "collectGarbage"]);
    W.dispose();
  }
});

test("loop 3 #4: the flow's journal says ensureSent false until just before the switch", async () => {
  const f = fakes();
  const seen = [];
  const reg = f.deps.register;
  f.deps.register = async (...a) => {
    seen.push((await C.readJournal(f.deps.storeDir)).ensureSent);
    return reg(...a);
  };
  const ens = f.session.ensure;
  f.session.ensure = async (...a) => {
    seen.push((await C.readJournal(f.deps.storeDir)).ensureSent);
    return ens(...a);
  };
  await runFlow(f.deps);
  assert.deepEqual(seen, [false, true]);
});

test("loop 3 #5: Remove downloaded models refuses while a setup holds the lock, in this same window too", async () => {
  let release;
  const hold = new Promise((r) => (release = r));
  const f = fakes({ hold, registrations: { [GEMMA.id]: ["a".repeat(64)] } });
  M.__reset();
  S.respond.message = (text, actions) => (actions.includes("Download and set up") ? "Download and set up" : actions.includes("Remove") ? "Remove" : undefined);
  S.respond.quickPick = [byPrefix("Gemma 4 26B + MTP — "), byLabel("Set it up for me")];
  const flow = M.runSetupModels(context(), channel(), surfaceDeps(f.deps));
  await waitUntil(() => f.named("ensure").length === 1, "the flow waits on ensure, holding the lock");
  const blob = { [KEY]: { rowId: QWEN.id, autocomplete: false, at: "t" } };
  await seed(f.deps, blob);
  S.respond.quickPick = [byLabel("Remove downloaded models"), (items) => items.find((i) => i.description === GEMMA.id)];
  const out = channel();
  await M.runSetupModels(context(blob), out, surfaceDeps(f.deps));
  assert.ok(S.messages.some((m) => m.text === "A setup is running; try again when it finishes."), JSON.stringify(S.messages));
  assert.equal(f.named("unregister").length, 0, "the in-flight row stays registered");
  assert.equal(f.named("collectGarbage").length, 0);
  release();
  await flow;
});

test("loop 3 #6: the flow's journal recovery uses a connect-only session and closes it", async () => {
  const f = fakes();
  await C.writeJournal(f.deps.storeDir, { editorId: f.deps.editorId, rowId: QWEN.id, prior: null, to: { rowId: QWEN.id, autocomplete: false }, at: "t", ensureSent: true });
  let closed = 0;
  let opened = 0;
  f.deps.connectExisting = async () => {
    opened += 1;
    return { ...f.session, status: async () => ({ ev: "status", state: "idle" }), close: () => (closed += 1), on: () => () => {} };
  };
  await runFlow(f.deps);
  assert.equal(opened, 1);
  assert.equal(closed, 1, "the recovery session is closed");
  assert.equal(f.named("ensure").length, 1, "then the flow's own switch, on its own session");
});

test("L2 + L6 regressions: two windows follow each other; a reload mid-switch restores A then attaches (covered above, re-run on the counting rig)", async () => {
  const sup = countingSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "l6-"));
  const editorId = "5".repeat(16);
  const A = { rowId: QWEN.id, autocomplete: true, at: "2026-01-01T00:00:00.000Z" };
  await C.writeRecordFile(store, editorId, A);
  await C.writeJournal(store, { editorId, rowId: GEMMA.id, prior: null, from: { rowId: QWEN.id, autocomplete: true }, to: { rowId: GEMMA.id, autocomplete: false }, at: new Date().toISOString(), ensureSent: true });
  sup.start({ rowId: GEMMA.id, autocomplete: false });
  const W = new B.ManagedRuntime();
  W.activate(actContext(), channel(), sup.spawning, { storeDir: store, editorId, store: storeFakes().fns, connectOnly: sup.existing });
  await waitUntil(() => W.currentState() === "ready" && !fs.existsSync(C.journalPath(store)), "restore + attach");
  assert.equal(sup.running.rowId, QWEN.id);
  assert.equal(W.route().fimApiBase !== undefined, true);
  W.dispose();
});

test("loop 3 #2: a re-adopt whose supervisor runs nothing takes the session and shows stopped; still no ensure", async () => {
  const sup = countingSupervisor();
  const store = fs.mkdtempSync(path.join(SCRATCH, "idle-"));
  const editorId = "6".repeat(16);
  await C.writeRecordFile(store, editorId, { rowId: QWEN.id, autocomplete: false, at: "t0" });
  const W = new B.ManagedRuntime();
  const out = channel();
  W.activate(actContext(), out, async () => {
    throw new Error("spawn refused in this row");
  }, { storeDir: store, editorId, connectOnly: sup.existing });
  await waitUntil(() => W.currentState() === "stopped", "attach failed");
  W.sync("window focused");
  await waitUntil(() => out.lines.some((l) => l.includes("nothing runs (idle)")), "the idle status");
  assert.equal(W.currentState(), "stopped");
  assert.equal(W.liveSession() !== undefined, true, "the session is the lease again");
  assert.equal(sup.ops.filter((o) => o.op === "ensure").length, 0);
  W.dispose();
});
