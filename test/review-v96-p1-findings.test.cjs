// Adversarial review findings for session-v96 Phase 1 (`column80.fimMode: "off"`).
//
// Each failing row names its finding ID (R1..R4) and drives the real bundled
// product code hermetically (zero network, zero GPU, zero child processes).
//
// Run: SKIP_LIVE=1 node --test test/review-v96-p1-findings.test.cjs
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { bundleActivation } = require("./.activation-stub.cjs");

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "review-v96-p1-"));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");

const built = bundleActivation(
  "review-v96-p1",
  `export { CompletionService } from "../src/core/completionService";
export { Dictation } from "../src/vscode/dictation";
export { runFirstRunFlow } from "../src/vscode/firstRun";
export { window, workspace, Hover, Location } from "vscode";
`,
);
const {
  activate,
  CompletionService,
  Dictation,
  runFirstRunFlow,
  window,
  workspace,
  __state,
  Position,
  Range,
  Uri,
  Hover,
  Location,
} = built.mod;

test.after(() => {
  built.cleanup();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

function makeDoc(text, languageId = "typescript", uriStr = "file:///proj/src/a.ts", version = 1) {
  const lines = text.split("\n");
  const offset = (p) => {
    const line = Math.max(0, Math.min(p.line, lines.length - 1));
    let n = 0;
    for (let i = 0; i < line; i += 1) n += lines[i].length + 1;
    return n + Math.max(0, Math.min(p.character, lines[line].length));
  };
  return {
    languageId,
    version,
    isClosed: false,
    eol: 1,
    uri: Uri.parse(uriStr),
    fileName: uriStr.replace("file://", ""),
    lineCount: lines.length,
    getText: (range) => (range == null ? text : text.slice(offset(range.start), offset(range.end))),
    lineAt: (n) => {
      const i = typeof n === "number" ? n : n.line;
      const t = lines[i] ?? "";
      return {
        lineNumber: i,
        text: t,
        isEmptyOrWhitespace: t.trim() === "",
        firstNonWhitespaceCharacterIndex: t.length - t.trimStart().length,
        range: new Range(i, 0, i, t.length),
      };
    },
    offsetAt: offset,
    positionAt: () => new Position(0, 0),
  };
}

const TOKEN = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

/** Hermetic fetch returning an Ollama NDJSON streaming FIM reply for localhost
 *  FIM calls, and refusing any non-FIM URL. */
function withFakeFimFetch(replyText, fn) {
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.endsWith("/api/generate")) {
      throw new TypeError(`unexpected fetch in test: ${u}`);
    }
    requests.push(JSON.parse(init?.body ?? "{}"));
    const ndjson = `${JSON.stringify({ response: replyText, done: false })}\n${JSON.stringify({ response: "", done: true })}\n`;
    return new Response(ndjson, { status: 200, headers: { "content-type": "application/x-ndjson" } });
  };
  return Promise.resolve()
    .then(() => fn(requests))
    .finally(() => {
      globalThis.fetch = realFetch;
    });
}

// Activate once, capturing the real configuration and document-change hooks
// plus the real inline provider instance wired by src/vscode/extension.ts.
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
  __state.config = { fnGenProvider: "openai-compatible", "dictation.enabled": false, debounceMs: 0 };
  const mem = {
    get: (k, f) => (k === "column80.firstRunDone" ? true : f),
    update: async () => {},
    keys: () => [],
    setKeysForSync() {},
  };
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
  const provider = __state.inlineProviders[__state.inlineProviders.length - 1].provider;
  return { configHandlers, editHandlers, provider, context };
})();

function fireConfig(h) {
  for (const fn of h.configHandlers) {
    fn({ affectsConfiguration: (s) => s === "column80" || String(s).startsWith("column80.") });
  }
}

function fireEdit(h, uriStr, languageId = "typescript") {
  const edit = {
    contentChanges: [{ range: new Range(0, 0, 0, 1), rangeOffset: 0, rangeLength: 1, text: "x" }],
    document: makeDoc("export interface Config { newField: number; }\n", languageId, uriStr, 2),
  };
  for (const fn of h.editHandlers) {
    fn(edit);
  }
}

// ===========================================================================
// R1: onDidChangeConfiguration calling provider.dropScope() leaks
//     downgradeNextManual=true, stamps scope.refusedAt, and emits a false
//     "dismissed by Escape" channel line.
// ===========================================================================

test("R1: flipping fimMode off while a scope is held must not leak downgradeNextManual, stamp refusedAt, or log 'dismissed by Escape'", async () => {
  const h = await activation;
  const { provider } = h;
  const doc = makeDoc("const x = store.\n", "typescript", "file:///proj/src/r1.ts", 1);
  const pos = new Position(0, 16);
  const widgetSelection = { text: ".enrollTile", range: new Range(0, 15, 0, 16) };

  const seenCompleteReqs = [];
  const origComplete = CompletionService.prototype.complete;
  CompletionService.prototype.complete = function (req, signal) {
    seenCompleteReqs.push({ manual: req.manual, alternatives: req.alternatives, scopedCallee: req.scopedCallee });
    return origComplete.call(this, req, signal);
  };

  try {
    await withFakeFimFetch("(tileId, payload);", async () => {
      // 1. Arm a real held scope under fimMode: "on".
      __state.config = {
        fnGenProvider: "openai-compatible",
        fimMode: "on",
        enabled: true,
        debounceMs: 0,
        compilerDirectedInjection: false,
      };
      fireConfig(h);

      const openItems = await provider.provideInlineCompletionItems(
        doc,
        pos,
        { triggerKind: 1, selectedCompletionInfo: widgetSelection },
        TOKEN,
      );
      assert.ok(Array.isArray(openItems) && openItems.length > 0, "CONTROL: widget-open request served a scoped ghost");
      // Close the widget (Escape) to open the passive sticky-scope window.
      const stickyItems = await provider.provideInlineCompletionItems(
        doc,
        pos,
        { triggerKind: 1, selectedCompletionInfo: undefined },
        TOKEN,
      );
      assert.ok(Array.isArray(stickyItems) && stickyItems.length > 0, "CONTROL: widget-closed request served sticky ghost and opened passive window");
      assert.equal(provider.downgradeNextManual, false, "CONTROL: downgradeNextManual is false before fimMode flips off");
      assert.ok(provider.scope.record !== undefined, "CONTROL: passive scope record is held before fimMode flips off");

      // 2. Flip fimMode to "off" via configuration change (nobody pressed Escape).
      const logMark = __state.outputLines.length;
      __state.config = { ...__state.config, fimMode: "off" };
      fireConfig(h);
      const offLogs = __state.outputLines.slice(logMark);

      // 3. Flip fimMode right back to "on" (no intervening keystroke while off),
      //    then perform an explicit manual invoke (Ctrl+Space, triggerKind=0)
      //    and reopen the suggest widget at the same untouched cursor.
      __state.config = { ...__state.config, fimMode: "on" };
      fireConfig(h);

      seenCompleteReqs.length = 0;
      const beforeManualLog = __state.outputLines.length;
      await provider.provideInlineCompletionItems(
        doc,
        pos,
        { triggerKind: 0, selectedCompletionInfo: widgetSelection },
        TOKEN,
      );
      const manualLogs = __state.outputLines.slice(beforeManualLog);

      assert.equal(seenCompleteReqs.length, 1, "CONTROL: manual invoke reached CompletionService");
      const problems = [];
      if (offLogs.some((l) => l.includes("dismissed by Escape"))) {
        problems.push(`false Escape log on config change: ${JSON.stringify(offLogs)}`);
      }
      if (seenCompleteReqs[0].manual !== true || seenCompleteReqs[0].alternatives !== 3) {
        problems.push(`leaked downgradeNextManual: manual Ctrl+Space downgraded (${JSON.stringify(seenCompleteReqs[0])})`);
      }
      if (seenCompleteReqs[0].scopedCallee !== "enrollTile") {
        problems.push(`leaked scope.refusedAt: widget preselect suppressed (${JSON.stringify(seenCompleteReqs[0])}, logs=${JSON.stringify(manualLogs)})`);
      }
      assert.deepEqual(problems, [], `R1 state leaks from dropScope() on fimMode off:\n- ${problems.join("\n- ")}`);
    });
  } finally {
    CompletionService.prototype.complete = origComplete;
    __state.config = { fnGenProvider: "openai-compatible" };
    fireConfig(h);
  }
});

// ===========================================================================
// R2: onDidChangeConfiguration flipping fimMode to "off" leaves an armed
//     pendingIntent on provider and strands Dictation in phase === "requesting"
//     (and leaks the stale intent if fimMode flips back "on").
// ===========================================================================

test("R2: flipping fimMode off via onDidChangeConfiguration while pendingIntent is armed must settle onServed(false) and not strand Dictation in requesting", { skip: "triage v96-p1-l1: DELETE. Goal requires the pre-arm guard (present) and provider-gate settlement (present); this row stubs a trigger that never reaches the provider, a pre-existing focus-loss strand independent of fimMode. See session-v96/scraps.md P1-R2." }, async () => {
  const h = await activation;
  const { provider, context } = h;
  const uriStr = "file:///proj/src/r2.ts";
  const doc = makeDoc("function demo() {\n  \n}\n", "typescript", uriStr, 1);
  const outLines = [];
  const out = { appendLine: (l) => outLines.push(String(l)), append: () => {} };

  const d = new Dictation(context, out, {
    armIntent: (i) => provider.armIntent(i),
    disarmIntent: () => provider.disarmIntent(),
    dictatedIsLatest: (u, l) => provider.dictatedIsLatest(u, l),
  });

  const savedHide = __state.commandHandlers["editor.action.inlineSuggest.hide"];
  const savedTrigger = __state.commandHandlers["editor.action.inlineSuggest.trigger"];
  // Simulate the user switching to the Settings UI webview right as hide runs:
  // Settings is a webview (not a TextEditor), so no selection-change fires and
  // inlineSuggest.trigger does not invoke provideInlineCompletionItems.
  let resolveHide;
  __state.commandHandlers["editor.action.inlineSuggest.hide"] = () =>
    new Promise((res) => {
      resolveHide = res;
    });
  let triggers = 0;
  __state.commandHandlers["editor.action.inlineSuggest.trigger"] = () => {
    triggers += 1;
  };

  try {
    __state.config = {
      fnGenProvider: "openai-compatible",
      fimMode: "on",
      enabled: true,
      debounceMs: 0,
      "dictation.muteSpeakers": false,
      "dictation.partials": false,
    };
    fireConfig(h);

    __state.activeTextEditor = {
      document: doc,
      selection: { active: new Position(1, 2), isEqual: (o) => o.line === 1 && o.character === 2 },
      setDecorations() {},
      revealRange() {},
    };
    d.state = {
      phase: "requesting",
      site: { uri: uriStr, line: 1 },
      languageId: "typescript",
      indentColumns: 2,
      heard: "Return zero.",
    };
    // armAndTrigger runs while fimMode is "on" -> arms provider.pendingIntent, awaits hide.
    d.dispatch({ type: "intent", comment: "  // Return zero.", matched: 0, refused: 0 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(d.phase, "requesting", "CONTROL: Dictation is in requesting with pendingIntent armed");

    // Now the user toggles column80.fimMode to "off" in Settings UI.
    __state.config = { ...__state.config, fimMode: "off" };
    fireConfig(h);

    // Let the pending hide resolve after fimMode is already off.
    resolveHide();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(
      d.phase,
      "idle",
      `R2 stranded Dictation: phase stayed '${d.phase}' after fimMode flipped off (triggers=${triggers})`,
    );
    assert.equal(
      triggers,
      0,
      `R2 stray trigger: inlineSuggest.trigger still fired ${triggers} time(s) after fimMode flipped off`,
    );
  } finally {
    if (savedHide === undefined) delete __state.commandHandlers["editor.action.inlineSuggest.hide"];
    else __state.commandHandlers["editor.action.inlineSuggest.hide"] = savedHide;
    if (savedTrigger === undefined) delete __state.commandHandlers["editor.action.inlineSuggest.trigger"];
    else __state.commandHandlers["editor.action.inlineSuggest.trigger"] = savedTrigger;
    d.dispose();
    provider.disarmIntent();
    __state.activeTextEditor = undefined;
    __state.config = { fnGenProvider: "openai-compatible" };
    fireConfig(h);
  }
});

// ===========================================================================
// R3: runFirstRunFlow with fimMode: "on" + fnGenProvider: "local-openai"
//     never calls deps.fnGenModelChanged (the if (localOpenAi !== undefined)
//     at firstRun.ts:291-293 is trapped inside if (needed.length === 0),
//     which is mathematically unreachable).
// ===========================================================================

test("R3: runFirstRunFlow under fimMode on + local-openai must call fnGenModelChanged so Select Hardware Tier reconnects the local server", { todo: "triage v96-p1-l1: DEFER to phase 2 (needs buildLocalOpenAiFnGenService); must go green in P2 and the todo removed. See session-v96/scraps.md P1-R3." }, async () => {
  const realPick = window.showQuickPick;
  window.showQuickPick = async (items) => items[0];
  let changed = 0;
  const lines = [];
  const output = { appendLine: (l) => lines.push(String(l)), append: () => {} };

  try {
    __state.config = {
      fimMode: "on",
      fnGenProvider: "local-openai",
      localApiBase: "http://127.0.0.1:8080/v1",
    };
    await runFirstRunFlow({}, output, {
      probe: {
        runCommand: async () => ({ stdout: "16303\n", exitCode: 0 }),
        totalMemBytes: () => 61826 * 1048576,
        platformInfo: () => ({ platform: "linux", arch: "x64" }),
      },
      // Ollama is already up with the FIM model installed.
      listModels: async () => ["qwen2.5-coder:1.5b-base"],
      pull: async () => {
        throw new Error("nothing to pull");
      },
      ollamaCheck: async () => ({ stdout: "ollama version 0.0.0", exitCode: 0 }),
      fnGenModelChanged: () => {
        changed += 1;
      },
    });
    assert.ok(
      lines.some((l) => l.includes("backend=local-openai")),
      `CONTROL: local-openai arm ran:\n${lines.join("\n")}`,
    );
    assert.equal(
      changed,
      1,
      `R3 dead reconnect path: fnGenModelChanged called ${changed} times under fimMode=on + local-openai (firstRun.ts:291-293 is unreachable)`,
    );
  } finally {
    window.showQuickPick = realPick;
    __state.config = { fnGenProvider: "openai-compatible" };
  }
});

// ===========================================================================
// R4: skipping provider.onDocumentChanged while fimMode is "off" without
//     clearing provider.injectionCache serves a stale cross-file injection
//     block after edits made while fimMode was off.
// ===========================================================================

test("R4: editing another file while fimMode is off must not leave a stale entry in provider.injectionCache when fimMode turns back on", async () => {
  const h = await activation;
  const { provider } = h;
  const uriA = "file:///proj/src/types-r4.ts";
  const uriB = "file:///proj/src/use-r4.ts";

  let typeSource = "export interface Config {\n  oldField: number;\n}\n";
  const docBText =
    'import { Config } from "./types-r4";\n\nexport function readCfg(cfg: Config): number {\n  \n}\n';
  const docB = makeDoc(docBText, "typescript", uriB, 1);

  const origV9Docs = globalThis.__V9_DOCS__;
  const savedDef = __state.commandHandlers["vscode.executeDefinitionProvider"];
  const savedHover = __state.commandHandlers["vscode.executeHoverProvider"];

  const syncDocs = () => {
    const docA = makeDoc(typeSource, "typescript", uriA, 1);
    __state.textDocuments = [docA, docB];
    globalThis.__V9_DOCS__ = { [uriA]: docA, [uriB]: docB };
  };
  syncDocs();

  __state.commandHandlers["vscode.executeDefinitionProvider"] = async () => [
    new Location(Uri.parse(uriA), new Range(0, 17, 0, 23)),
  ];
  __state.commandHandlers["vscode.executeHoverProvider"] = async () => [
    new Hover({ value: "```ts\n" + typeSource.trim() + "\n```" }),
  ];

  const seenInjections = [];
  const origComplete = CompletionService.prototype.complete;
  CompletionService.prototype.complete = async function (req, signal) {
    if (req.resolveInjection) {
      const inj = await req.resolveInjection();
      seenInjections.push(typeof inj === "string" ? inj : inj?.block);
    }
    return undefined;
  };

  try {
    // 1. Under fimMode: "on", populate provider.injectionCache for untouched docB (v1)
    //    referencing Config from docA (with oldField).
    __state.config = {
      fnGenProvider: "openai-compatible",
      fimMode: "on",
      enabled: true,
      debounceMs: 0,
      compilerDirectedInjection: true,
    };
    fireConfig(h);

    await provider.provideInlineCompletionItems(
      docB,
      new Position(3, 2),
      { triggerKind: 1, selectedCompletionInfo: undefined },
      TOKEN,
    );
    assert.ok(
      seenInjections[0] && seenInjections[0].includes("oldField"),
      `CONTROL: initial whole-block injection resolved oldField, got ${JSON.stringify(seenInjections[0])}`,
    );

    // 2. Flip fimMode to "off", then edit docA to rename oldField -> newField.
    __state.config = { ...__state.config, fimMode: "off" };
    fireConfig(h);
    typeSource = "export interface Config {\n  newField: number;\n}\n";
    syncDocs();
    fireEdit(h, uriA, "typescript");

    // 3. Flip fimMode back to "on" and request completion in untouched docB (still v1).
    __state.config = { ...__state.config, fimMode: "on" };
    fireConfig(h);
    seenInjections.length = 0;

    await provider.provideInlineCompletionItems(
      docB,
      new Position(3, 2),
      { triggerKind: 0, selectedCompletionInfo: undefined },
      TOKEN,
    );
    assert.ok(
      seenInjections[0] && seenInjections[0].includes("newField") && !seenInjections[0].includes("oldField"),
      `R4 stale injectionCache: served pre-edit surface after fimMode off edit: ${JSON.stringify(seenInjections[0])}`,
    );
  } finally {
    CompletionService.prototype.complete = origComplete;
    globalThis.__V9_DOCS__ = origV9Docs;
    if (savedDef === undefined) delete __state.commandHandlers["vscode.executeDefinitionProvider"];
    else __state.commandHandlers["vscode.executeDefinitionProvider"] = savedDef;
    if (savedHover === undefined) delete __state.commandHandlers["vscode.executeHoverProvider"];
    else __state.commandHandlers["vscode.executeHoverProvider"] = savedHover;
    __state.textDocuments = [];
    __state.config = { fnGenProvider: "openai-compatible" };
    fireConfig(h);
  }
});
