// session-v97 M1b, white-box: the Set Up Models surface and the first-run seam.
//
// What the blind oracle (blind-v97-m1b-setup-models) binds from the contract,
// this file binds from the implementation's own choices: the B1 driver section
// and which rows reach it, the first-run seam's three outcomes inside
// registerFirstRun, the one-offer-per-activation guard between the first-run and
// upgrade offers in either registration order, the Ollama set-up arms (tag on
// disk, declined, server down, autocomplete's model), the connect refusal, the
// zero-network browse (B4), the "(current)" mark and the toast's article.
//
// Hermetic: a small vscode stub of this file's own (the activation stub has no
// showInputBox, no QuickPickItemKind and drops openTextDocument content), an
// injected probe that spawns nothing, injected listModels and pull, and fetch
// refused and counted.
//
// Run: SKIP_LIVE=1 node --test test/impl-v97-m1b-setup-models.test.cjs
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const esbuild = require("esbuild");

const STUB = `
const state = {
  config: {}, updates: [], messages: [], quickPicks: [], inputs: [], docs: [], shown: [], commands: {}, statusItems: [],
  respond: { info: () => undefined, warn: () => undefined, error: () => undefined, quickPick: () => undefined, input: () => undefined },
};
function reset() {
  state.config = {}; state.workspace = {}; state.updates = []; state.messages = []; state.quickPicks = []; state.inputs = [];
  state.docs = []; state.shown = []; state.commands = {}; state.statusItems = [];
  state.respond = { info: () => undefined, warn: () => undefined, error: () => undefined, quickPick: () => undefined, input: () => undefined };
}
const disposable = () => ({ dispose() {} });
const conf = (section) => {
  const full = (k) => (section ? section + "." + k : k);
  const ws = () => state.workspace || {};
  return {
    get: (k, f) => (full(k) in ws() ? ws()[full(k)] : full(k) in state.config ? state.config[full(k)] : f),
    has: (k) => full(k) in state.config || full(k) in ws(),
    inspect: (k) => ({ key: full(k), globalValue: state.config[full(k)], workspaceValue: ws()[full(k)] }),
    update: async (k, v, target) => {
      if (v === undefined) delete state.config[full(k)]; else state.config[full(k)] = v;
      state.updates.push({ key: full(k), value: v, target });
    },
  };
};
module.exports = {
  __state: state, __reset: reset,
  QuickPickItemKind: { Separator: -1, Default: 0 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  Uri: { parse: (s) => ({ toString: () => s }) },
  env: { remoteName: undefined, openExternal: async () => true },
  workspace: {
    getConfiguration: conf,
    openTextDocument: async (arg) => { const d = { language: arg.language, content: arg.content, getText: () => arg.content }; state.docs.push(d); return d; },
  },
  window: {
    showInformationMessage: async (message, ...actions) => { state.messages.push({ kind: "info", message, actions }); return state.respond.info(message, actions); },
    showWarningMessage: async (message, ...actions) => { state.messages.push({ kind: "warn", message, actions }); return state.respond.warn(message, actions); },
    showErrorMessage: async (message, ...actions) => { state.messages.push({ kind: "error", message, actions }); return state.respond.error(message, actions); },
    showQuickPick: async (items, opts) => { const list = await items; state.quickPicks.push({ items: list, opts }); return state.respond.quickPick(list, opts); },
    showInputBox: async (opts) => { state.inputs.push(opts); return state.respond.input(opts); },
    showTextDocument: async (doc, opts) => { state.shown.push({ doc, opts }); return {}; },
    withProgress: async (opts, task) => task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => disposable() }),
    terminals: [],
    createStatusBarItem: () => { const it = { text: "", tooltip: "", command: undefined, visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} }; state.statusItems.push(it); return it; },
    createTerminal: () => ({ show() {}, sendText() {} }),
  },
  commands: { registerCommand: (id, fn) => { state.commands[id] = fn; return disposable(); } },
};
`;

const stubFile = path.join(__dirname, ".impl-v97-m1b-vscode-stub.cjs");
const entry = path.join(__dirname, ".impl-v97-m1b.entry.ts");
const outfile = path.join(__dirname, ".impl-v97-m1b.bundle.cjs");
fs.writeFileSync(stubFile, STUB);
fs.writeFileSync(
  entry,
  `export { registerSetupModels, runSetupModels, makeManagedOffer, registerUpgradeOffer, registerSetupNudge } from "../src/vscode/setupModels";
export { registerFirstRun } from "../src/vscode/firstRun";
export { LOCAL_OPENAI_LOOPBACK_RULE } from "../src/vscode/config";
export { __state, __reset } from "vscode";
export { CATALOGUE as __catalogue } from "../src/core/catalogue";
export * as __transition from "../src/vscode/setupTransition";
`,
);
esbuild.buildSync({ entryPoints: [entry], bundle: true, outfile, format: "cjs", platform: "node", alias: { vscode: stubFile } });
const M = require(outfile);

/** `ollama --version` with a running server, as the CLI prints it. */
const ollamaAt = (v) => async (cmd, args) => {
  assert.deepEqual([cmd, args], ["ollama", ["--version"]]);
  return { stdout: `ollama version is ${v}\n`, exitCode: 0 };
};
/** Every set-up here answers the version check from a current Ollama unless the
 *  test says otherwise, so no test spawns the host's real `ollama`. */
const runSetup = (c, out, deps = {}, ...rest) => M.runSetupModels(c, out, { ollamaCheck: ollamaAt("0.40.24"), ...deps }, ...rest);
const { __state: S } = M;

test.after(() => {
  for (const f of [stubFile, entry, outfile]) fs.rmSync(f, { force: true });
});

const GB = 2 ** 30;

/** A probe that spawns nothing; records every command it is asked to run. */
function probe({ gpu = "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303", platform = "linux", arch = "x64", ramGB = 64, glibc = "2.39", remoteName } = {}) {
  const ran = [];
  return {
    ran,
    opts: {
      runCommand: async (cmd, args) => {
        ran.push([cmd, ...args].join(" "));
        if (cmd === "nvidia-smi") return gpu ? { exitCode: 0, stdout: gpu + "\n" } : { exitCode: 127, stdout: "" };
        if (cmd === "sysctl") return { exitCode: 0, stdout: args.includes("machdep.cpu.brand_string") ? "Apple M4 Pro" : "1" };
        return { exitCode: 1, stdout: "" };
      },
      totalMemBytes: () => ramGB * GB,
      platformInfo: () => ({ platform, arch }),
      processReport: () => ({ header: { glibcVersionRuntime: glibc } }),
      freeDiskBytes: async () => 500e9,
      ...(remoteName ? { remoteName } : {}),
    },
  };
}

function channel() {
  const lines = [];
  return { lines, appendLine: (l) => lines.push(String(l)), append() {}, show() {}, dispose() {} };
}

function memento(store = {}) {
  return { store, get: (k, f) => (k in store ? store[k] : f), update: async (k, v) => { store[k] = v; }, keys: () => Object.keys(store) };
}

const ctx = (store) => ({ subscriptions: [], globalState: memento(store), workspaceState: memento() });

async function countingFetch(fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    throw new TypeError("test refuses network");
  };
  try {
    return { calls, value: await fn() };
  } finally {
    globalThis.fetch = real;
  }
}

const labels = (items) => items.map((i) => i.label);
const byLabel = (re) => (items) => items.find((i) => re.test(i.label));
const setupLines = (out) => out.lines.filter((l) => l.startsWith("[setup]"));

function fresh() {
  M.__reset();
}

// ---------------------------------------------------------------------------
// B1: the driver section
// ---------------------------------------------------------------------------

test("B1: a 5080 on driver 560 lists the llama-server and Basalt rows under 'Needs a newer NVIDIA driver' with the full version", async () => {
  fresh();
  const p = probe({ gpu: "NVIDIA GeForce RTX 5080, 12.0, 560.35.03, 16303" });
  await runSetup(ctx({}), channel(), { probe: p.opts });
  const items = S.quickPicks[0].items;
  const sep = items.findIndex((i) => i.label === "Needs a newer NVIDIA driver");
  assert.ok(sep > 0, "the driver separator is present");
  assert.equal(items[sep].kind, -1);
  const gemma = items.find((i) => i.label.startsWith("Gemma 4 26B + MTP — update the driver"));
  assert.ok(gemma, labels(items).join("\n"));
  assert.equal(gemma.label, "Gemma 4 26B + MTP — update the driver to 570+ (this machine has 560.35.03)");
  const basalt = items.find((i) => /Basalt|Qwen4/.test(i.label) && i.label.includes("update the driver to 580+"));
  assert.ok(basalt, "the Basalt row needs 580: " + labels(items).join("\n"));
});

test("B1: a row that also fails compute capability is not offered as a driver fix", async () => {
  fresh();
  const p = probe({ gpu: "NVIDIA GeForce RTX 4080, 8.9, 560.35.03, 16376" });
  await runSetup(ctx({}), channel(), { probe: p.opts });
  const items = S.quickPicks[0].items;
  assert.ok(items.some((i) => i.label.startsWith("Gemma 4 26B + MTP — update the driver to 570+")));
  assert.ok(!items.some((i) => /update the driver/.test(i.label) && /Qwen4|Basalt/.test(i.label)), "compute 8.9 is not a driver problem");
});

test("B1: picking a driver item opens that row's guide, whose Before-you-start names the driver step", async () => {
  fresh();
  const p = probe({ gpu: "NVIDIA GeForce RTX 5080, 12.0, 560.35.03, 16303" });
  S.respond.quickPick = byLabel(/^Gemma 4 26B \+ MTP — update the driver/);
  const out = channel();
  await runSetup(ctx({}), out, { probe: p.opts });
  assert.equal(S.docs.length, 1);
  assert.equal(S.docs[0].language, "markdown");
  assert.match(S.docs[0].content, /Before you start/);
  assert.match(S.docs[0].content, /560\.35\.03/);
  assert.match(S.docs[0].content, /570/);
  assert.equal(S.shown.length, 1);
  assert.ok(setupLines(out).some((l) => l.startsWith("[setup] picked driver update row=gemma4-26b-mtp-16gb")));
  assert.deepEqual(S.updates, [], "a guide writes no setting");
});

test("'Why are some models missing?' opens every exclusion reason; absent when nothing is excluded", async () => {
  fresh();
  const p = probe({ gpu: "NVIDIA GeForce RTX 4080, 8.9, 580.95.05, 16376" });
  S.respond.quickPick = byLabel(/^Why are some models missing\?$/);
  const out = channel();
  await runSetup(ctx({}), out, { probe: p.opts });
  assert.equal(S.docs.length, 1);
  assert.match(S.docs[0].content, /compute 12\.x/);
  assert.ok(setupLines(out).some((l) => l.startsWith("[setup] why missing opened")));

  fresh();
  const rows = [];
  await runSetup(ctx({}), channel(), { probe: probe().opts, rows });
  assert.ok(!labels(S.quickPicks[0].items).includes("Why are some models missing?"));
});

// ---------------------------------------------------------------------------
// The surface's shape
// ---------------------------------------------------------------------------

test("surface: summary separator first, recommended first option, fixed items, and a remote line when remote", async () => {
  fresh();
  await runSetup(ctx({}), channel(), { probe: probe({ remoteName: "ssh-remote" }).opts });
  const items = S.quickPicks[0].items;
  assert.equal(items[0].kind, -1);
  assert.match(items[0].label, /RTX 5080/);
  assert.equal(items[1].kind, -1);
  assert.match(items[1].label, /remote host "ssh-remote"/);
  assert.equal(items[2].description, "recommended");
  for (const fixed of ["Connect to a server I started", "Use Ollama (the tier picker)", "Turn autocomplete off"]) {
    assert.ok(labels(items).includes(fixed), fixed);
  }
});

test("surface: an Ollama row whose tag is column80.fnGenModel is marked (current); local-openai marks nothing", async () => {
  fresh();
  const mac = { gpu: undefined, platform: "darwin", arch: "arm64", ramGB: 48 };
  S.config["column80.fnGenModel"] = "gemma4:26b-nvfp4";
  await runSetup(ctx({}), channel(), { probe: probe(mac).opts });
  const current = S.quickPicks[0].items.filter((i) => i.label.endsWith(" (current)"));
  assert.equal(current.length, 1);
  assert.match(current[0].label, /^Gemma 4 26B \(MLX\)/);

  fresh();
  S.config["column80.fnGenModel"] = "gemma4:26b-nvfp4";
  S.config["column80.fnGenProvider"] = "local-openai";
  await runSetup(ctx({}), channel(), { probe: probe(mac).opts });
  assert.equal(S.quickPicks[0].items.filter((i) => i.label.endsWith(" (current)")).length, 0);
});

test("B3: the autocomplete item reads the setting and writes fimMode at Global with one [setup] line", async () => {
  fresh();
  S.config["column80.fimMode"] = "off";
  S.respond.quickPick = byLabel(/^Turn autocomplete on$/);
  const out = channel();
  await runSetup(ctx({}), out, { probe: probe().opts });
  assert.deepEqual(S.updates, [{ key: "column80.fimMode", value: "on", target: 1 }]);
  assert.ok(setupLines(out).includes("[setup] autocomplete on"));
});

test("B4: browsing, opening a guide and dismissing make no network request and run only nvidia-smi", async () => {
  fresh();
  const p = probe();
  let n = 0;
  // M2c built the installer: a managed row on linux-x64 asks Set it up for me /
  // Show me the steps; the steps open its guide and nothing else runs.
  S.respond.quickPick = (items) =>
    n++ === 0 ? items.find((i) => i.description === "recommended") : items.find((i) => i.label === "Show me the steps");
  const { calls } = await countingFetch(() => runSetup(ctx({}), channel(), { probe: p.opts }));
  assert.deepEqual(calls, []);
  assert.deepEqual(p.ran.map((c) => c.split(" ")[0]), ["nvidia-smi"]);
  assert.equal(S.docs.length, 1, "Show me the steps opens the guide");
  assert.equal(S.quickPicks.length, 2, "the surface, then Set it up for me / Show me the steps");
});

// ---------------------------------------------------------------------------
// Ollama "Set it up for me"
// ---------------------------------------------------------------------------

function macPick(which) {
  let n = 0;
  return (items) => {
    n += 1;
    if (n === 1) return items.find((i) => i.description === "recommended");
    if (n === 2) return items.find((i) => i.label === which);
    return undefined;
  };
}
const MAC = { gpu: undefined, platform: "darwin", arch: "arm64", ramGB: 48 };

test("Ollama set up: tag already on disk writes provider+model with no pull offer and tells the session", async () => {
  fresh();
  S.config["column80.fnGenProvider"] = "local-openai";
  S.respond.quickPick = macPick("Set it up for me");
  const pulls = [];
  let changed = 0;
  const out = channel();
  const list = async () => [
    "qwen4:35b-a3b-dflash2-nvfp4",
    "qwen3.8:27b-dflash2-nvfp4",
    "gemma4:26b-nvfp4",
    "gemma4:12b-mlx",
    "qwen2.5-coder:1.5b-base",
  ];
  await runSetup(ctx({}), out, {
    probe: probe(MAC).opts,
    listModels: list,
    pull: async (...a) => pulls.push(a),
    fnGenModelChanged: () => changed++,
  });
  const lead = S.quickPicks[1].items.map((i) => i.label);
  assert.deepEqual(lead, ["Set it up for me", "Show me the steps"]);
  const tag = S.updates.find((u) => u.key === "column80.fnGenModel");
  assert.ok(tag, JSON.stringify(S.updates));
  assert.deepEqual(S.updates.find((u) => u.key === "column80.fnGenProvider"), { key: "column80.fnGenProvider", value: "ollama", target: 1 });
  assert.equal(pulls.length, 0);
  assert.equal(S.messages.length, 0, "no download offer");
  assert.equal(changed, 1);
  assert.ok(setupLines(out).some((l) => l.startsWith("[setup] applied row=")));
});

test("Ollama set up: a declined pull writes nothing; a server that does not answer writes nothing and offers to start it", async () => {
  fresh();
  S.respond.quickPick = macPick("Set it up for me");
  const out = channel();
  await runSetup(ctx({}), out, { probe: probe(MAC).opts, listModels: async () => [], pull: async () => assert.fail("declined") });
  assert.deepEqual(S.updates, []);
  assert.equal(S.messages.length, 1);
  assert.deepEqual(S.messages[0].actions, ["Download"]);
  assert.ok(setupLines(out).some((l) => l.includes("was not downloaded, so no setting changed")));

  fresh();
  S.respond.quickPick = macPick("Set it up for me");
  const out2 = channel();
  await runSetup(ctx({}), out2, { probe: probe(MAC).opts, listModels: async () => undefined });
  assert.deepEqual(S.updates, []);
  assert.deepEqual(S.messages[0].actions, ["Start ollama serve"]);
});

test("Ollama set up: a landed model is followed by autocomplete's model offer when it is missing", async () => {
  fresh();
  S.respond.quickPick = macPick("Set it up for me");
  S.respond.info = () => "Download";
  const pulled = [];
  await runSetup(ctx({}), channel(), {
    probe: probe(MAC).opts,
    listModels: async () => [],
    pull: async (_base, model) => pulled.push(model),
  });
  assert.equal(pulled.length, 2, JSON.stringify(pulled));
  assert.match(pulled[1], /qwen2\.5-coder/);
});

// ---------------------------------------------------------------------------
// Connect to a server I started
// ---------------------------------------------------------------------------

test("connect: default value, loopback writes provider+base and tells the session; non-loopback is refused with the shared sentence", async () => {
  fresh();
  S.respond.quickPick = byLabel(/^Connect to a server I started$/);
  S.respond.input = () => " http://127.0.0.1:8081/v1 ";
  let changed = 0;
  const out = channel();
  await runSetup(ctx({}), out, { probe: probe().opts, fnGenModelChanged: () => changed++ });
  assert.equal(S.inputs[0].value, "http://127.0.0.1:8080/v1");
  assert.deepEqual(
    S.updates.map((u) => [u.key, u.value, u.target]),
    [["column80.localApiBase", "http://127.0.0.1:8081/v1", 1], ["column80.fnGenModel", undefined, 1], ["column80.fnGenProvider", "local-openai", 1]],
  );
  assert.equal(changed, 1);

  fresh();
  S.respond.quickPick = byLabel(/^Connect to a server I started$/);
  S.respond.input = () => "http://192.168.1.9:8080/v1\n[setup] forged";
  const out2 = channel();
  await runSetup(ctx({}), out2, { probe: probe().opts });
  assert.deepEqual(S.updates, []);
  assert.ok(S.messages[0].message.includes(M.LOCAL_OPENAI_LOOPBACK_RULE));
  assert.ok(!out2.lines.includes("[setup] forged"), "the typed URL is escaped on the channel");
});

test("the shared loopback sentence is the v96 wording byte for byte", () => {
  assert.equal(
    `Function generation is disabled: ${M.LOCAL_OPENAI_LOOPBACK_RULE}`,
    'Function generation is disabled: column80.localApiBase must be a local loopback http(s) URL (localhost, 127.0.0.1, or [::1]). For off-machine servers, set column80.fnGenProvider to "openai-compatible".',
  );
});

// ---------------------------------------------------------------------------
// §6: the first-run seam inside registerFirstRun
// ---------------------------------------------------------------------------

const tierDeps = () => {
  const probes = [];
  return {
    probes,
    deps: {
      probe: { runCommand: async (c) => { probes.push(c); return { exitCode: 127, stdout: "" }; }, totalMemBytes: () => 64 * GB, platformInfo: () => ({ platform: "linux", arch: "x64" }) },
      listModels: async () => [],
      pull: async () => {},
    },
  };
};
const settle = () => new Promise((r) => setTimeout(r, 30));

const ROCKET = "$(rocket) Set up the smartest models for this machine";
const item = (open = async () => {}) => ({ label: ROCKET, description: "Lead — 375 tok/s", detail: "RTX 5080 · 16 GB", open });

/** Runs the first run through registerFirstRun and waits for it to settle. */
async function firstRun(c, out, extraDeps) {
  M.registerFirstRun(c, out, { ...tierDeps().deps, ...extraDeps });
  await settle();
}

test("B8 seam: an item rides at the TOP of the one tier picker; the rest of the picker is unchanged", async () => {
  fresh();
  await firstRun(ctx({}), channel(), {});
  const plain = S.quickPicks[0].items;
  fresh();
  let asked = 0;
  await firstRun(ctx({}), channel(), { managedOffer: async () => (asked++, item()) });
  assert.equal(asked, 1);
  assert.equal(S.quickPicks.length, 1, "one picker: the first run still asks once");
  const items = S.quickPicks[0].items;
  assert.equal(items[0].label, ROCKET);
  assert.equal(items[0].description, "Lead — 375 tok/s");
  assert.equal(items[0].detail, "RTX 5080 · 16 GB");
  assert.deepEqual(items.slice(1), plain);
  assert.equal(S.messages.length, 0, "no toast at first run");
});

test("B8 seam: an undefined item or a throwing seam leaves the picker exactly as unset", async () => {
  fresh();
  await firstRun(ctx({}), channel(), {});
  const plain = S.quickPicks[0].items;
  fresh();
  await firstRun(ctx({}), channel(), { managedOffer: async () => undefined });
  assert.deepEqual(S.quickPicks[0].items, plain);
  fresh();
  const out = channel();
  await firstRun(ctx({}), out, { managedOffer: async () => { throw new Error("x\n[setup] forged"); } });
  assert.deepEqual(S.quickPicks[0].items, plain);
  assert.ok(out.lines.some((l) => l.startsWith("[setup] first-run offer failed: Error: x")));
  assert.ok(!out.lines.includes("[setup] forged"));
});

test("B8 seam: picking the item opens Set Up Models and ends the first run there", async () => {
  fresh();
  let opened = 0;
  S.respond.quickPick = (items) => items[0];
  await firstRun(ctx({}), channel(), { managedOffer: async () => item(async () => { opened++; }) });
  assert.equal(opened, 1);
  assert.equal(S.quickPicks.length, 1);
  assert.deepEqual(S.updates, [], "nothing written, nothing pulled");
});

test("B8: rocket -> 'Use Ollama (the tier picker)' runs the tier flow once, and that picker has no rocket", async () => {
  fresh();
  const c = ctx({});
  let n = 0;
  S.respond.quickPick = (items) => {
    n += 1;
    if (n === 1) return items[0];
    if (n === 2) return items.find((i) => i.label === "Use Ollama (the tier picker)");
    return undefined;
  };
  const t = tierDeps();
  M.registerFirstRun(c, channel(), { ...t.deps, managedOffer: M.makeManagedOffer(c, channel(), { ...t.deps, probe: probe().opts }) });
  // Three pickers chained through real promise hops: wait on the condition,
  // not a fixed sleep, so a loaded parallel run cannot starve it.
  for (let i = 0; i < 200 && S.quickPicks.length < 3; i++) await settle();
  await settle();
  assert.equal(S.quickPicks.length, 3, "tier picker, Set Up Models, the tier picker again");
  assert.equal(S.quickPicks[2].opts.title, "Column 80: hardware tier");
  assert.ok(!S.quickPicks[2].items.some((i) => i.label === ROCKET));
});

test("B8 seam: picking a tier runs the old flow as if the seam were unset", async () => {
  const run = async (withSeam) => {
    fresh();
    S.respond.quickPick = (items) => items.find((i) => i.label === "16gb-low-ram");
    const out = channel();
    await firstRun(ctx({}), out, withSeam ? { managedOffer: async () => item(async () => assert.fail("not picked")) } : {});
    return { lines: out.lines, updates: S.updates, messages: S.messages.map((m) => m.message) };
  };
  assert.deepEqual(await run(true), await run(false));
});

test("B8 seam: Select Hardware Tier never carries the item, and the seam is asked only on the first run", async () => {
  fresh();
  let asked = 0;
  const c = ctx({ "column80.firstRunDone": true });
  M.registerFirstRun(c, channel(), { ...tierDeps().deps, managedOffer: async () => (asked++, item()) });
  await S.commands["column80.selectHardwareTier"]();
  assert.equal(asked, 0);
  assert.ok(!S.quickPicks[0].items.some((i) => i.label === ROCKET));
});

test("makeManagedOffer: the item for a 5080 names the leading option and the machine, spends the key, and opens the surface", async () => {
  fresh();
  const c = ctx({});
  const out = channel();
  const it = await M.makeManagedOffer(c, out, { probe: probe().opts })();
  assert.equal(it.label, ROCKET);
  assert.match(it.description, /^Qwen3\.8 27B \+ DFlash2 — 224 tok\/s/, "the smartest verified row leads (G1/G2)");
  assert.match(it.detail, /^RTX 5080 · 16 GB/);
  assert.equal(c.globalState.store["column80.setupOfferShown"], true);
  let tier = 0;
  const it2 = await M.makeManagedOffer(ctx({}), channel(), { probe: probe().opts, runTierFlow: async () => { tier++; } })();
  S.respond.quickPick = byLabel(/^Use Ollama \(the tier picker\)$/);
  await it2.open();
  assert.equal(tier, 1, "Use Ollama from the surface runs the tier flow once");
});

test("B7a/B6: no item for a non-Ollama provider (no probe) or when the configuration is the leading row", async () => {
  fresh();
  S.config["column80.fnGenProvider"] = "anthropic";
  const p = probe();
  assert.equal(await M.makeManagedOffer(ctx({}), channel(), { probe: p.opts })(), undefined);
  assert.deepEqual(p.ran, []);
  fresh();
  S.config["column80.fnGenModel"] = "qwen3.8:27b-dflash2-nvfp4";
  const c = ctx({});
  assert.equal(await M.makeManagedOffer(c, channel(), { probe: probe(MAC).opts })(), undefined);
  assert.equal(c.globalState.store["column80.setupOfferShown"], undefined, "a skip spends nothing");
});

test("first run and upgrade nudge never both fire in one activation, in either order", async () => {
  for (const order of ["upgrade-first", "firstrun-first"]) {
    fresh();
    const c = ctx({});
    const deps = { probe: probe().opts };
    const up = () => M.registerSetupNudge(c, channel(), deps);
    const first = () => M.registerFirstRun(c, channel(), { ...tierDeps().deps, managedOffer: M.makeManagedOffer(c, channel(), deps) });
    if (order === "upgrade-first") {
      up();
      first();
    } else {
      first();
      up();
    }
    await settle();
    assert.equal(S.statusItems.length, 0, order);
    assert.equal(S.quickPicks[0].items[0].label, ROCKET, order);
    assert.equal(S.messages.length, 0, order);
  }
});

// ---------------------------------------------------------------------------
// Upgraders: the one-time status-bar nudge (B8)
// ---------------------------------------------------------------------------

test("registerUpgradeOffer is registerSetupNudge (B6 name, B8 shape)", () => {
  assert.equal(M.registerUpgradeOffer, M.registerSetupNudge);
});

test("upgrade nudge: one status-bar item, no toast, key set, opens Set Up Models; running the command hides it", async () => {
  fresh();
  const c = ctx({ "column80.firstRunDone": true });
  const out = channel();
  const deps = { probe: probe().opts };
  M.registerSetupModels(c, out, deps);
  M.registerUpgradeOffer(c, out, deps);
  M.registerUpgradeOffer(c, out, deps);
  await settle();
  assert.equal(S.statusItems.length, 1);
  const it = S.statusItems[0];
  assert.equal(it.visible, true);
  assert.equal(it.command, "column80.setUpModels");
  assert.equal(it.tooltip, "Column 80 found an RTX 5080. Set up the smartest models for it?");
  assert.equal(S.messages.length, 0, "the nudge never toasts");
  assert.equal(c.globalState.store["column80.setupOfferShown"], true);
  assert.ok(setupLines(out).some((l) => l.startsWith("[setup] upgrade nudge shown")));
  await S.commands["column80.setUpModels"]();
  assert.equal(it.visible, false);
});

test("upgrade nudge tooltip article: 'a GTX 1080 Ti', 'an Apple M4 Pro'", async () => {
  for (const [p, want] of [
    [{ gpu: "NVIDIA GeForce GTX 1080 Ti, 6.1, 580.95.05, 11264" }, "Column 80 found a GTX 1080 Ti. Set up the smartest models for it?"],
    [MAC, "Column 80 found an Apple M4 Pro. Set up the smartest models for it?"],
  ]) {
    fresh();
    M.registerUpgradeOffer(ctx({ "column80.firstRunDone": true }), channel(), { probe: probe(p).opts });
    await settle();
    assert.equal(S.statusItems[0].tooltip, want);
  }
});

test("upgrade nudge: never on a first run, never again once shown, never for a non-Ollama provider (no probe), never when current", async () => {
  fresh();
  const p0 = probe();
  M.registerUpgradeOffer(ctx({}), channel(), { probe: p0.opts });
  M.registerUpgradeOffer(ctx({ "column80.firstRunDone": true, "column80.setupOfferShown": true }), channel(), { probe: p0.opts });
  await settle();
  assert.equal(S.statusItems.length, 0);
  assert.deepEqual(p0.ran, []);

  fresh();
  S.config["column80.fnGenProvider"] = "claude-code";
  const p = probe();
  M.registerUpgradeOffer(ctx({ "column80.firstRunDone": true }), channel(), { probe: p.opts });
  await settle();
  assert.equal(S.statusItems.length, 0);
  assert.deepEqual(p.ran, []);

  fresh();
  S.config["column80.fnGenModel"] = "qwen3.8:27b-dflash2-nvfp4";
  const c = ctx({ "column80.firstRunDone": true });
  const out = channel();
  M.registerUpgradeOffer(c, out, { probe: probe(MAC).opts });
  await settle();
  assert.ok(setupLines(out).includes("[setup] upgrade nudge skipped: the configuration already runs mac-qwen38-27b-dflash2-32gb"), out.lines.join("\n"));
  assert.equal(S.statusItems.length, 0);
  assert.equal(c.globalState.store["column80.setupOfferShown"], undefined);
});

test("wiring: production passes managedOffer to registerFirstRun and registers the upgrade nudge before it", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "vscode", "extension.ts"), "utf8");
  assert.match(src, /registerSetupModels\(context, output, setupDeps\)/);
  assert.match(src, /managedOffer: makeManagedOffer\(context, output, setupDeps\)/);
  assert.match(src, /remoteName: vscode\.env\.remoteName/);
  const up = src.indexOf("registerSetupNudge(context, output, setupDeps)");
  assert.ok(up > 0 && up < src.indexOf("registerFirstRun(context, output"), "the upgrade nudge registers first");
});

// ---------------------------------------------------------------------------
// M1b loop 2: review-m1b.md items 1-8
// ---------------------------------------------------------------------------

const keysWritten = () => S.updates.map((u) => [u.key.replace("column80.", ""), u.value]);

test("item 1: Use Ollama from local-openai with fimMode off clears the model, switches the provider LAST, and the tier picker appears", async () => {
  fresh();
  S.config["column80.fnGenProvider"] = "local-openai";
  S.config["column80.fnGenModel"] = "gemma4-26b";
  S.config["column80.fimMode"] = "off";
  S.config["column80.localApiBase"] = "http://127.0.0.1:8080/v1";
  let n = 0;
  S.respond.quickPick = (items) =>
    n++ === 0 ? items.find((i) => i.label === "Use Ollama (the tier picker)") : items.find((i) => i.label.startsWith("$(check) Use detected tier"));
  const t = tierDeps();
  const out = channel();
  await runSetup(ctx({}), out, { ...t.deps });
  assert.deepEqual(keysWritten(), [["fnGenModel", undefined], ["fnGenProvider", "ollama"]]);
  assert.deepEqual(t.probes, ["nvidia-smi", "nvidia-smi"], "Set Up Models' probe and the tier flow's both ran on the injected runner");
  assert.equal(S.config["column80.fimMode"], "off", "fimMode untouched");
  assert.equal(S.config["column80.localApiBase"], "http://127.0.0.1:8080/v1", "localApiBase untouched");
  assert.equal(S.quickPicks.length, 2, "Set Up Models, then the tier picker");
  assert.equal(S.quickPicks[1].opts.title, "Column 80: hardware tier");
  assert.ok(setupLines(out).some((l) => l.startsWith("[setup] use ollama: the tier picker (fnGenModel=cleared fnGenProvider=ollama)")));
});

test("item 1: on Ollama, a catalogue tag is cleared but a tag the user typed stays; hardwareTier is never touched", async () => {
  fresh();
  S.config["column80.fnGenModel"] = "gemma4:26b-nvfp4";
  S.config["column80.hardwareTier"] = "16gb-low-ram";
  S.respond.quickPick = byLabel(/^Use Ollama \(the tier picker\)$/);
  await runSetup(ctx({}), channel(), { probe: probe(MAC).opts, runTierFlow: async () => {} });
  assert.deepEqual(keysWritten(), [["fnGenModel", undefined]]);

  fresh();
  S.config["column80.fnGenModel"] = "my-own:7b";
  S.respond.quickPick = byLabel(/^Use Ollama \(the tier picker\)$/);
  await runSetup(ctx({}), channel(), { probe: probe(MAC).opts, runTierFlow: async () => {} });
  assert.deepEqual(keysWritten(), []);
});

test("item 2: Connect while already on local-openai keeps the model id; base first, provider last", async () => {
  fresh();
  S.config["column80.fnGenProvider"] = "local-openai";
  S.config["column80.fnGenModel"] = "gemma4-26b";
  S.respond.quickPick = byLabel(/^Connect to a server I started$/);
  S.respond.input = () => "http://127.0.0.1:8081/v1";
  await runSetup(ctx({}), channel(), { probe: probe().opts });
  assert.deepEqual(keysWritten(), [["localApiBase", "http://127.0.0.1:8081/v1"], ["fnGenProvider", "local-openai"]]);
  assert.equal(S.config["column80.fnGenModel"], "gemma4-26b");
});

test("item 3/6a/7: Ollama set up writes model, fimMode per option, tier back to auto, provider LAST", async () => {
  fresh();
  S.config["column80.fimMode"] = "off";
  S.config["column80.hardwareTier"] = "below-12gb";
  S.respond.quickPick = macPick("Set it up for me");
  S.respond.info = () => "Download";
  const pulled = [];
  await runSetup(ctx({}), channel(), {
    probe: probe(MAC).opts,
    listModels: async () => ["qwen3.8:27b-dflash2-nvfp4"],
    pull: async (_b, m) => pulled.push(m),
  });
  const lead = S.quickPicks[0].items.find((i) => i.description === "recommended");
  const autocomplete = !/no autocomplete/.test(lead.label);
  assert.deepEqual(keysWritten(), [
    ["fnGenModel", "qwen3.8:27b-dflash2-nvfp4"],
    ["fimMode", autocomplete ? "on" : "off"],
    ["hardwareTier", "auto"],
    ["fnGenProvider", "ollama"],
  ]);
  assert.deepEqual(pulled, autocomplete ? ["qwen2.5-coder:1.5b-base"] : [], "the FIM offer reads the NEW fimMode");
});

test("item 3: the 24 GB Mac's no-autocomplete lead turns fimMode off and offers no FIM download", async () => {
  fresh();
  S.respond.quickPick = macPick("Set it up for me");
  S.respond.info = () => "Download";
  const pulled = [];
  await runSetup(ctx({}), channel(), {
    probe: probe({ ...MAC, ramGB: 24 }).opts,
    listModels: async () => ["gemma4:26b-nvfp4"],
    pull: async (_b, m) => pulled.push(m),
  });
  assert.match(S.quickPicks[0].items.find((i) => i.description === "recommended").label, /^Gemma 4 26B \(MLX\) — .*no autocomplete/);
  assert.deepEqual(keysWritten(), [["fnGenModel", "gemma4:26b-nvfp4"], ["fimMode", "off"], ["fnGenProvider", "ollama"]]);
  assert.deepEqual(pulled, []);
});

test("item 4: a blocked driver opens a guide that names the version, the range and the fix, beside the unchanged floor line", async () => {
  fresh();
  const p = probe({ gpu: "NVIDIA GeForce RTX 5080, 12.0, 615.20.00, 16303" });
  S.respond.quickPick = (items) => items.find((i) => i.label.includes("update the driver to 615.71.09+"));
  await runSetup(ctx({}), channel(), { probe: p.opts });
  const guide = S.docs[0].content;
  assert.match(guide, /- NVIDIA driver 580 or newer; this machine has 615\.20\.00\./);
  assert.match(guide, /- This driver \(615\.20\.00\) is in a blocked range, 615 builds before 615\.71\.09: .+\. Update to 615\.71\.09 or newer\./);
});

test("item 5: a first run carrying the seam spends setupOfferShown up front, with firstRunDone; unset writes only firstRunDone", async () => {
  fresh();
  const c = ctx({});
  M.registerFirstRun(c, channel(), { ...tierDeps().deps, managedOffer: () => new Promise(() => {}) });
  assert.equal(c.globalState.store["column80.firstRunDone"], true);
  assert.equal(c.globalState.store["column80.setupOfferShown"], true, "before the offer resolves");
  fresh();
  const c2 = ctx({});
  M.registerFirstRun(c2, channel(), tierDeps().deps);
  assert.deepEqual(Object.keys(c2.globalState.store), ["column80.firstRunDone"]);
});

test("item 6b: a workspace override defeats a Global write: one warning, an overridden line, no applied line", async () => {
  fresh();
  S.workspace["column80.fimMode"] = "off";
  S.respond.quickPick = byLabel(/^Turn autocomplete on$/);
  const out = channel();
  await runSetup(ctx({}), out, { probe: probe().opts });
  assert.equal(S.messages.length, 1);
  assert.equal(S.messages[0].message, "Column 80: a workspace or folder setting still sets column80.fimMode. Change it there.");
  assert.ok(setupLines(out).includes("[setup] fimMode wrote on at Global but the effective value is off (overridden in another scope)"));
  assert.ok(!setupLines(out).includes("[setup] autocomplete on"));

  fresh();
  S.workspace["column80.localApiBase"] = "http://127.0.0.1:9999/v1";
  S.config["column80.fnGenProvider"] = "local-openai";
  S.respond.quickPick = byLabel(/^Connect to a server I started$/);
  S.respond.input = () => "http://127.0.0.1:8080/v1";
  const out2 = channel();
  await runSetup(ctx({}), out2, { probe: probe().opts });
  assert.ok(setupLines(out2).includes("[setup] localApiBase wrote http://127.0.0.1:8080/v1 at Global but the effective value is http://127.0.0.1:9999/v1 (overridden in another scope)"));
  assert.ok(!setupLines(out2).some((l) => l.startsWith("[setup] connect fnGenProvider=")), "no applied line");
});

// ---------------------------------------------------------------------------
// M1b loop 3: review-m1b-l2.md items 1-4
// ---------------------------------------------------------------------------

test("l2 item 1: every Mac catalogue row carries think:false; no NVIDIA row carries think", () => {
  const cat = require(outfile).__catalogue;
  const mac = cat.filter((r) => r.runtime === "ollama");
  assert.equal(mac.length, 4);
  for (const r of mac) assert.equal(r.think, false, r.id);
  for (const r of cat.filter((r) => r.runtime !== "ollama")) assert.equal("think" in r, false, r.id);
});

test("l2 item 1: fnGen.ts applies the catalogue row's think only when the user set no fnGenThinking", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "vscode", "fnGen.ts"), "utf8");
  assert.match(src, /CATALOGUE\.find\(\(r\) => r\.runtime === "ollama" && r\.ollamaTag === config\.model\)\?\.think/);
  assert.match(src, /if \(config\.think === undefined && catalogueThink !== undefined\)/);
});

for (const [from, set] of [
  ["anthropic", { "column80.fnGenProvider": "anthropic", "column80.fnGenModel": "claude-sonnet-4-6" }],
  ["local-openai", { "column80.fnGenProvider": "local-openai", "column80.fnGenModel": "gemma4-12b" }],
  ["a Mac catalogue tag", { "column80.fnGenModel": "gemma4:26b-nvfp4" }],
]) {
  test(`l2 item 2: Use Ollama then Escape at the tier picker, from ${from}: Global values restored, one rebuild-worth transition`, async () => {
    fresh();
    Object.assign(S.config, set);
    let n = 0;
    S.respond.quickPick = (items) => (n++ === 0 ? items.find((i) => i.label === "Use Ollama (the tier picker)") : undefined);
    const t = tierDeps();
    const out = channel();
    await runSetup(ctx({}), out, { ...t.deps });
    assert.equal(S.quickPicks.length, 2, "the tier picker was shown");
    for (const [k, v] of Object.entries(set)) assert.equal(S.config[k], v, k);
    assert.equal("column80.fnGenProvider" in S.config, "column80.fnGenProvider" in set);
    assert.ok(setupLines(out).includes("[setup] use ollama dismissed at the tier picker; fnGenModel and fnGenProvider restored"));
  });
}

test("l2 item 3a: configuration events inside a transition coalesce into one call after it", async () => {
  const T = require(outfile).__transition;
  const calls = [];
  T.afterTransition("k", () => calls.push("now"));
  assert.deepEqual(calls, ["now"], "outside a transition: immediate");
  await T.runTransition(async () => {
    T.afterTransition("k", () => calls.push("a"));
    await T.runTransition(async () => T.afterTransition("k", () => calls.push("b")));
    assert.equal(T.inTransition(), true);
    assert.deepEqual(calls, ["now"], "nested end does not flush");
    T.afterTransition("k", () => calls.push("c"));
  });
  assert.deepEqual(calls, ["now", "c"], "one call, the last registered");
  assert.equal(T.inTransition(), false);
  await assert.rejects(T.runTransition(async () => { T.afterTransition("k", () => calls.push("d")); throw new Error("x"); }));
  assert.deepEqual(calls, ["now", "c", "d"], "a throwing transition still flushes");
});

test("l2 item 3a: the fn-gen settings rebuild goes through afterTransition, and every Set Up Models transition through runTransition", () => {
  const fngen = fs.readFileSync(path.join(__dirname, "..", "src", "vscode", "fnGen.ts"), "utf8");
  assert.match(fngen, /afterTransition\("fngen-rebuild", \(\) => \{\s*tierReady = rebuildLogged\(\);/);
  const setup = fs.readFileSync(path.join(__dirname, "..", "src", "vscode", "setupModels.ts"), "utf8");
  assert.equal((setup.match(/runTransition\(/g) || []).length, 4, "set up, connect, use ollama, managed set up");
});

for (const [what, pick] of [
  ["connect", (items) => items.find((i) => i.label === "Connect to a server I started")],
  ["use ollama", (items) => items.find((i) => i.label === "Use Ollama (the tier picker)")],
]) {
  for (const key of ["fnGenProvider", "fnGenModel"]) {
    test(`l2 item 3b: ${what} with column80.${key} set for the workspace is refused before any write or prompt`, async () => {
      fresh();
      S.workspace[`column80.${key}`] = key === "fnGenProvider" ? "anthropic" : "pinned:1b";
      S.respond.quickPick = pick;
      S.respond.input = () => "http://127.0.0.1:8080/v1";
      let tier = 0;
      const out = channel();
      await runSetup(ctx({}), out, { probe: probe().opts, runTierFlow: async () => { tier++; } });
      assert.deepEqual(S.updates, []);
      assert.equal(S.inputs.length, 0);
      assert.equal(tier, 0);
      assert.equal(
        S.messages[0].message,
        `Column 80: column80.${key} is set for this workspace; Set Up Models changes your user settings. Remove the workspace setting first.`,
      );
      assert.ok(setupLines(out).includes(`[setup] ${what} refused: column80.${key} is set for this workspace; no setting changed`));
    });
  }
}

test("l2 item 3b: Ollama set up is refused before the download offer when the workspace pins the provider", async () => {
  fresh();
  S.workspace["column80.fnGenProvider"] = "anthropic";
  S.respond.quickPick = macPick("Set it up for me");
  let listed = 0;
  await runSetup(ctx({}), channel(), { probe: probe(MAC).opts, listModels: async () => { listed++; return []; } });
  assert.equal(listed, 0);
  assert.deepEqual(S.updates, []);
});

test("l2 item 4: a blank workspace value is not an override: no warning, the applied line lands", async () => {
  fresh();
  S.workspace["column80.fnGenModel"] = "";
  S.workspace["column80.fnGenProvider"] = "  ";
  S.respond.quickPick = byLabel(/^Connect to a server I started$/);
  S.respond.input = () => "http://127.0.0.1:8080/v1";
  const out = channel();
  await runSetup(ctx({}), out, { probe: probe().opts });
  assert.deepEqual(S.messages, []);
  assert.ok(setupLines(out).some((l) => l.startsWith("[setup] connect fnGenProvider=local-openai")));
});

test("item 8: the driver group follows recommend() order: Qwen3.8, then Gemma, then Basalt awaiting its live check", async () => {
  fresh();
  await runSetup(ctx({}), channel(), { probe: probe({ gpu: "NVIDIA GeForce RTX 5080, 12.0, 560.35.03, 16303" }).opts });
  const driver = S.quickPicks[0].items.filter((i) => i.label.includes("update the driver to")).map((i) => i.label);
  assert.match(driver[0], /^Qwen3\.8 27B \+ DFlash2/, JSON.stringify(driver));
  const gemma = driver.findIndex((l) => /^Gemma 4 26B \+ MTP/.test(l));
  const basalt = driver.findIndex((l) => /Qwen4/.test(l));
  assert.ok(gemma > 0 && basalt > gemma, JSON.stringify(driver));
  assert.equal(new Set(driver.map((l) => l.split(" — ")[0])).size, driver.length, "one item per row");
});

// ---------------------------------------------------------------------------
// package.json
// ---------------------------------------------------------------------------

test("package.json: column80.setUpModels reads 'Column 80: Set Up Models' in the palette; Select Hardware Tier stays", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  const cmds = pkg.contributes.commands;
  const setUp = cmds.find((c) => c.command === "column80.setUpModels");
  assert.ok(setUp);
  assert.equal(`${setUp.category}: ${setUp.title}`, "Column 80: Set Up Models");
  assert.ok(cmds.some((c) => c.command === "column80.selectHardwareTier"));
});

test("registerSetupModels registers the command; a fault inside it is one warning plus a [setup] line", async () => {
  fresh();
  const c = ctx({});
  const out = channel();
  S.respond.quickPick = byLabel(/^Use Ollama \(the tier picker\)$/);
  M.registerSetupModels(c, out, { probe: probe().opts, runTierFlow: async () => { throw new Error("boom\n[setup] forged"); } });
  assert.equal(typeof S.commands["column80.setUpModels"], "function");
  await S.commands["column80.setUpModels"]();
  assert.equal(S.messages.length, 1);
  assert.equal(S.messages[0].kind, "warn");
  assert.ok(out.lines.some((l) => l.startsWith("[setup] Set Up Models failed: Error: boom")));
  assert.ok(!out.lines.includes("[setup] forged"));
});

// ---------------------------------------------------------------------------
// session-v98 F1: the Ollama floor gates "Set it up for me"
// (docs/triage-2026-12-20-macos-setup.md). Live: Ollama 0.33.0 pulled
// qwen3.8:27b-dflash2-nvfp4 (it needs 0.40.12), then fnGenModel named a model
// the server could not load.
// ---------------------------------------------------------------------------

/** The 48 GB Mac's lead: an Ollama row with a floor. */
function macLead() {
  const lead = S.quickPicks[0].items.find((i) => i.description === "recommended");
  assert.ok(lead);
  return lead;
}

test("F1: an Ollama older than the row's floor refuses before the download offer; nothing pulled, nothing written", async () => {
  fresh();
  S.respond.quickPick = macPick("Set it up for me");
  S.respond.info = () => "Download";
  const pulls = [];
  const out = channel();
  await runSetup(ctx({}), out, {
    probe: probe(MAC).opts,
    listModels: async () => [],
    pull: async (_b, m) => pulls.push(m),
    // Server 0.33.0, CLI already upgraded: the server is what loads the model.
    ollamaCheck: async () => ({ stdout: "ollama version is 0.33.0\nWarning: client version is 0.40.24\n", exitCode: 0 }),
  });
  assert.match(macLead().label, /^Qwen3\.8 27B \+ DFlash2 \(MLX\)/);
  assert.deepEqual(pulls, []);
  assert.deepEqual(S.updates, []);
  assert.equal(S.messages.length, 1, JSON.stringify(S.messages));
  const m = S.messages[0];
  assert.equal(m.kind, "warn");
  assert.match(m.message, /needs Ollama 0\.40\.12 or newer, and the running Ollama is 0\.33\.0/);
  assert.match(m.message, /Nothing was downloaded/);
  assert.deepEqual(m.actions, ["Get Ollama"]);
  assert.ok(setupLines(out).some((l) => /^\[setup\] not applied row=mac-qwen38-27b-dflash2-32gb: Ollama 0\.33\.0 is older than 0\.40\.12/.test(l)), setupLines(out).join("\n"));
});

test("F1: the floor holds with the tag already on disk: an old server cannot load it whenever it was pulled", async () => {
  fresh();
  S.respond.quickPick = macPick("Set it up for me");
  let changed = 0;
  await runSetup(ctx({}), channel(), {
    probe: probe(MAC).opts,
    listModels: async () => ["qwen3.8:27b-dflash2-nvfp4", "qwen2.5-coder:1.5b-base"],
    pull: async () => assert.fail("no pull"),
    fnGenModelChanged: () => changed++,
    ollamaCheck: ollamaAt("0.39.9"),
  });
  assert.deepEqual(S.updates, []);
  assert.equal(changed, 0);
  assert.equal(S.messages[0].kind, "warn");
});

test("F1: at the floor exactly, the set-up runs and logs the version it saw", async () => {
  fresh();
  S.respond.quickPick = macPick("Set it up for me");
  S.respond.info = () => "Download";
  const pulls = [];
  const out = channel();
  await runSetup(ctx({}), out, {
    probe: probe(MAC).opts,
    listModels: async () => [],
    pull: async (_b, m) => pulls.push(m),
    ollamaCheck: ollamaAt("0.40.12"),
  });
  assert.equal(pulls[0], "qwen3.8:27b-dflash2-nvfp4");
  assert.ok(setupLines(out).includes("[setup] ollama version=0.40.12 floor=0.40.12 row=mac-qwen38-27b-dflash2-32gb"));
  assert.doesNotMatch(S.messages[0].message, /runs only on Ollama/, "a known-good version needs no caveat");
  assert.equal(S.updates.find((u) => u.key === "column80.fnGenModel").value, "qwen3.8:27b-dflash2-nvfp4");
});

test("F1: a version the CLI cannot tell (no server reached, or no CLI) does not refuse; the download offer states the floor", async () => {
  const noServer = async () => ({ stdout: "Warning: could not connect to a running Ollama instance\nWarning: client version is 0.40.24\n", exitCode: 0 });
  const noCli = async () => { throw Object.assign(new Error("spawn ollama ENOENT"), { code: "ENOENT" }); };
  for (const [what, ollamaCheck] of [["no server", noServer], ["no CLI", noCli]]) {
    fresh();
    S.respond.quickPick = macPick("Set it up for me");
    S.respond.info = () => "Download";
    const pulls = [];
    const out = channel();
    await runSetup(ctx({}), out, { probe: probe(MAC).opts, listModels: async () => [], pull: async (_b, m) => pulls.push(m), ollamaCheck });
    const offer = S.messages[0];
    assert.equal(offer.kind, "info", what);
    assert.deepEqual(offer.actions, ["Download"], what);
    assert.match(offer.message, /needs qwen3\.8:27b-dflash2-nvfp4, which runs only on Ollama 0\.40\.12 or newer \(check with `ollama --version`\)\. Download qwen3\.8:27b-dflash2-nvfp4\?$/, what);
    assert.ok(setupLines(out).some((l) => l.startsWith("[setup] ollama version unknown row=mac-qwen38-27b-dflash2-32gb floor=0.40.12")), what);
    assert.equal(pulls[0], "qwen3.8:27b-dflash2-nvfp4", what);
  }
});

test("F1: a row with no floor asks no version", async () => {
  fresh();
  S.respond.quickPick = macPick("Set it up for me");
  const rows = M.__catalogue.map((r) => (r.runtime === "ollama" ? { ...r, ollamaMinVersion: undefined } : r));
  await runSetup(ctx({}), channel(), {
    probe: probe(MAC).opts,
    rows,
    listModels: async () => ["qwen3.8:27b-dflash2-nvfp4", "qwen2.5-coder:1.5b-base"],
    ollamaCheck: async () => assert.fail("no floor, no version check"),
  });
  assert.ok(S.updates.some((u) => u.key === "column80.fnGenProvider"));
});

// ---------------------------------------------------------------------------
// session-v98 F2: an Ollama tag's size is an upper bound in the picker
// ---------------------------------------------------------------------------

test("F2: an Ollama option's detail says 'up to' the download; a managed option's does not", async () => {
  fresh();
  await runSetup(ctx({}), channel(), { probe: probe(MAC).opts });
  const lead = macLead();
  assert.match(lead.detail, / · up to 19\.4 GB download · /, lead.detail);

  fresh();
  await runSetup(ctx({}), channel(), { probe: probe({ gpu: "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303" }).opts });
  const managed = S.quickPicks[0].items.find((i) => i.description === "recommended");
  assert.match(managed.detail, / · \d+\.\d GB download · /);
  assert.doesNotMatch(managed.detail, /up to/);
});
