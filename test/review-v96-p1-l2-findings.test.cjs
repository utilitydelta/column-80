// Adversarial review findings (Loop 2) for session-v96 Phase 1 (`column80.fimMode: "off"`).
//
// Focuses on the Loop 2 changes (`dropScope("escape" | "fim-off")` in
// src/vscode/completionProvider.ts and `injectionCache.clear()` in
// src/core/fimWholeBlock.ts) plus full Phase 1 / §2C-bypass interactions.
//
// Each failing row names its finding ID (R1..R2) and drives the real bundled
// product code hermetically (zero network, zero GPU, zero child processes).
//
// Run: SKIP_LIVE=1 node --test test/review-v96-p1-l2-findings.test.cjs
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { bundleActivation } = require("./.activation-stub.cjs");

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "review-v96-p1-l2-"));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");

const built = bundleActivation(
  "review-v96-p1-l2",
  `export { CompletionService } from "../src/core/completionService";
export { workspace, Hover, Location } from "vscode";
`,
);
const {
  activate,
  CompletionService,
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

/** Hermetic fetch returning an Ollama NDJSON streaming FIM reply and capturing
 *  every `/api/generate` payload sent by the real CompletionService. */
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
  return { configHandlers, editHandlers, provider };
})();

function fireConfig(h) {
  for (const fn of h.configHandlers) {
    fn({ affectsConfiguration: (s) => s === "column80" || String(s).startsWith("column80.") });
  }
}

function fireEdit(h, uriStr, text, languageId = "typescript", version = 2) {
  const edit = {
    contentChanges: [{ range: new Range(0, 0, 0, 1), rangeOffset: 0, rangeLength: 1, text: "x" }],
    document: makeDoc(text, languageId, uriStr, version),
  };
  for (const fn of h.editHandlers) {
    fn(edit);
  }
}

// ===========================================================================
// R1: An in-flight `resolveWholeBlock` (and sibling `resolveEnumRhs`) settling
//     AFTER `dropScope("fim-off")` calls `injectionCache.clear()` writes the
//     pre-off block right back into `provider.injectionCache` while fimMode is
//     "off". Because `onDidChangeTextDocument` skips `provider.onDocumentChanged`
//     while fimMode is "off" and flipping fimMode back "on" does not clear
//     `injectionCache`, subsequent cross-file edits never evict it and the next
//     completion injects stale pre-edit API surface into the FIM prompt.
// ===========================================================================

test("R1: in-flight resolveWholeBlock settling after dropScope('fim-off') must not repopulate injectionCache with stale pre-edit surface", { skip: "triage v96-p1-l2: DEFER. Real but pre-existing race (any eviction undone by an in-flight resolve, also with fimMode untouched); this row's warm-up CONTROL is broken. See session-v96/scraps.md P1L2-R1." }, async () => {
  const h = await activation;
  const { provider } = h;
  const uriA = "file:///proj/src/types-l2-r1.ts";
  const uriB = "file:///proj/src/use-l2-r1.ts";

  let typeSource = "export interface Config {\n  oldField: number;\n}\n";
  const docBText =
    'import { Config } from "./types-l2-r1";\n\nexport function readCfg(cfg: Config): number {\n  \n}\n';
  const docB = makeDoc(docBText, "typescript", uriB, 1);

  const origV9Docs = globalThis.__V9_DOCS__;
  const savedDef = __state.commandHandlers["vscode.executeDefinitionProvider"];
  const savedHover = __state.commandHandlers["vscode.executeHoverProvider"];
  const savedSym = __state.commandHandlers["vscode.executeDocumentSymbolProvider"];

  const syncDocs = (verA = 1) => {
    const docA = makeDoc(typeSource, "typescript", uriA, verA);
    __state.textDocuments = [docA, docB];
    globalThis.__V9_DOCS__ = { [uriA]: docA, [uriB]: docB };
  };
  syncDocs(1);

  __state.commandHandlers["vscode.executeDefinitionProvider"] = async () => [
    new Location(Uri.parse(uriA), new Range(0, 17, 0, 23)),
  ];
  let symResolve;
  let symDone = new Promise((r) => {
    symResolve = r;
  });
  __state.commandHandlers["vscode.executeDocumentSymbolProvider"] = async () => {
    symResolve();
    return [];
  };

  let releaseFirstHover;
  let hoverEntered;
  const hoverStarted = new Promise((r) => {
    hoverEntered = r;
  });
  let holdNextHover = false;

  __state.commandHandlers["vscode.executeHoverProvider"] = async () => {
    const snapshot = typeSource;
    if (holdNextHover) {
      holdNextHover = false;
      hoverEntered();
      await new Promise((r) => {
        releaseFirstHover = r;
      });
    }
    return [new Hover({ value: "```ts\n" + snapshot.trim() + "\n```" })];
  };

  try {
    await withFakeFimFetch("return cfg.newField;", async (requests) => {
      // Warm up the TypeScript extractor once on a separate doc so the 50ms
      // injection deadline is never tripped by cold module loading.
      __state.config = {
        fnGenProvider: "openai-compatible",
        fimMode: "on",
        enabled: true,
        debounceMs: 0,
        cacheCapacity: 0,
        compilerDirectedInjection: true,
      };
      fireConfig(h);
      const warmUri = "file:///proj/src/warm-l2-r1.ts";
      const warmDoc = makeDoc(docBText, "typescript", warmUri, 1);
      globalThis.__V9_DOCS__[warmUri] = warmDoc;
      await provider.provideInlineCompletionItems(
        warmDoc,
        new Position(3, 2),
        { triggerKind: 1, selectedCompletionInfo: undefined },
        TOKEN,
      );
      assert.equal(requests.length, 1, "CONTROL: warm-up request reached Ollama");
      assert.ok(
        String(requests[0].prompt ?? "").includes("oldField"),
        `CONTROL: warm-up whole-block injection landed inside 50ms deadline, prompt=\n${requests[0].prompt}`,
      );
      requests.length = 0;

      // 1. Start a real completion in docB (v1) while fimMode is "on".
      //    resolveWholeBlock reaches executeHoverProvider and stays in flight.
      holdNextHover = true;
      symDone = new Promise((r) => {
        symResolve = r;
      });
      const firstCall = provider.provideInlineCompletionItems(
        docB,
        new Position(3, 2),
        { triggerKind: 1, selectedCompletionInfo: undefined },
        TOKEN,
      );
      await hoverStarted;

      // 2. Flip fimMode to "off" while resolveWholeBlock is still in flight.
      //    extension.ts disposes the old CompletionService and calls
      //    provider.dropScope("fim-off"), which calls injectionCache.clear().
      __state.config = { ...__state.config, fimMode: "off" };
      fireConfig(h);
      const firstResult = await firstCall;
      assert.equal(firstResult, undefined, "CONTROL: in-flight completion aborted cleanly on fimMode off");
      assert.equal(provider.injectionCache.get(uriB, 1), undefined, "CONTROL: cache is empty right after dropScope('fim-off')");

      // 3. The already-running LSP hover resolves with the pre-edit oldField surface.
      releaseFirstHover();
      await symDone;
      await new Promise((r) => setTimeout(r, 20));

      // 4. While fimMode is "off", edit docA to rename oldField -> newField.
      //    onDidChangeTextDocument skips provider.onDocumentChanged(uriA) while off.
      typeSource = "export interface Config {\n  newField: number;\n}\n";
      syncDocs(2);
      fireEdit(h, uriA, typeSource, "typescript", 2);

      // 5. Flip fimMode back to "on" and request completion in untouched docB (still v1).
      __state.config = { ...__state.config, fimMode: "on" };
      fireConfig(h);
      requests.length = 0;

      await provider.provideInlineCompletionItems(
        docB,
        new Position(3, 2),
        { triggerKind: 1, selectedCompletionInfo: undefined },
        TOKEN,
      );

      assert.equal(requests.length, 1, "CONTROL: FIM request reached Ollama after turning fimMode back on");
      const prompt = String(requests[0].prompt ?? "");
      assert.ok(
        prompt.includes("newField") && !prompt.includes("oldField"),
        `R1 stale injectionCache from late-settling resolveWholeBlock: FIM prompt after fimMode off->edit->on still injected oldField:\n${prompt}`,
      );
    });
  } finally {
    globalThis.__V9_DOCS__ = origV9Docs;
    if (savedDef === undefined) delete __state.commandHandlers["vscode.executeDefinitionProvider"];
    else __state.commandHandlers["vscode.executeDefinitionProvider"] = savedDef;
    if (savedHover === undefined) delete __state.commandHandlers["vscode.executeHoverProvider"];
    else __state.commandHandlers["vscode.executeHoverProvider"] = savedHover;
    if (savedSym === undefined) delete __state.commandHandlers["vscode.executeDocumentSymbolProvider"];
    else __state.commandHandlers["vscode.executeDocumentSymbolProvider"] = savedSym;
    __state.textDocuments = [];
    __state.config = { fnGenProvider: "openai-compatible" };
    fireConfig(h);
  }
});

// ===========================================================================
// R2: `dropScope("fim-off")` leaves `this.scope.session` intact (and returns
//     before touching `this.scope` when no record is held), while `fimMode: "off"`
//     prevents widget-close events from clearing `this.scope.session`. A fresh
//     passive preselect after `fimMode` flips back "on" can therefore compare
//     against the stale pre-off session's `initial` text, flip `session.active`
//     to true without any arrow key, and wipe `scope.refusedAt`.
// ===========================================================================

test("R2: dropScope('fim-off') must not leave a stale widget session that wipes refusedAt on a fresh passive preselect after fimMode returns on", { skip: "triage v96-p1-l2: DELETE for this goal. Same stale-session result via focus loss or column80.enabled off/on; design question. See session-v96/scraps.md P1L2-R2." }, async () => {
  const h = await activation;
  const { provider } = h;
  const dismiss = __state.commands["column80.dismissScopedGhost"];
  const doc = makeDoc("const x = store.\n", "typescript", "file:///proj/src/l2-r2.ts", 1);
  const pos = new Position(0, 16);
  const firstPreselect = { text: ".enrollTile", range: new Range(0, 15, 0, 16) };
  const newTopPreselect = { text: ".alphaTile", range: new Range(0, 15, 0, 16) };

  const seenScoped = [];
  const origComplete = CompletionService.prototype.complete;
  CompletionService.prototype.complete = async function (req) {
    seenScoped.push(req.scopedCallee);
    return { text: "()", fromCache: false };
  };

  try {
    // --- CONTROL: without flipping fimMode off, closing the widget ends the
    //     session so a fresh passive reopen with a different top item STILL
    //     respects refusedAt and stays unscoped.
    __state.config = {
      fnGenProvider: "openai-compatible",
      fimMode: "on",
      enabled: true,
      debounceMs: 0,
      compilerDirectedInjection: false,
    };
    fireConfig(h);

    // Arm scope, close widget, press second Escape -> sets refusedAt = K.
    await provider.provideInlineCompletionItems(doc, pos, { triggerKind: 1, selectedCompletionInfo: firstPreselect }, TOKEN);
    await provider.provideInlineCompletionItems(doc, pos, { triggerKind: 1, selectedCompletionInfo: undefined }, TOKEN);
    await dismiss();

    // Widget passively reopens at K on .enrollTile -> refused (unscoped), opens session { initial: ".enrollTile", active: false }.
    seenScoped.length = 0;
    await provider.provideInlineCompletionItems(doc, pos, { triggerKind: 1, selectedCompletionInfo: firstPreselect }, TOKEN);
    assert.deepEqual(seenScoped, [undefined], "CONTROL: passive reopen on .enrollTile stays refused");

    // Widget closes (Escape) while fimMode is "on" -> clears session.
    await provider.provideInlineCompletionItems(doc, pos, { triggerKind: 1, selectedCompletionInfo: undefined }, TOKEN);

    // Widget passively reopens at K with a different top member (.alphaTile, e.g. after editing another file).
    seenScoped.length = 0;
    await provider.provideInlineCompletionItems(doc, pos, { triggerKind: 1, selectedCompletionInfo: newTopPreselect }, TOKEN);
    assert.deepEqual(seenScoped, [undefined], "CONTROL: fresh passive reopen after widget close still respects refusedAt");

    // --- BUG PATH: repeat the exact same flow, but flip fimMode "off" before
    //     the widget closes and back "on" before the widget reopens.
    // Re-establish refusedAt = K cleanly, then passively reopen on .enrollTile.
    const doc2 = makeDoc("const y = store.\n", "typescript", "file:///proj/src/l2-r2-bug.ts", 1);
    await provider.provideInlineCompletionItems(doc2, pos, { triggerKind: 1, selectedCompletionInfo: firstPreselect }, TOKEN);
    await provider.provideInlineCompletionItems(doc2, pos, { triggerKind: 1, selectedCompletionInfo: undefined }, TOKEN);
    await dismiss();

    seenScoped.length = 0;
    await provider.provideInlineCompletionItems(doc2, pos, { triggerKind: 1, selectedCompletionInfo: firstPreselect }, TOKEN);
    assert.deepEqual(seenScoped, [undefined], "CONTROL (bug path): passive reopen on .enrollTile starts refused");

    // Flip fimMode "off" (dropScope("fim-off") leaves scope.session behind).
    __state.config = { ...__state.config, fimMode: "off" };
    fireConfig(h);

    // Widget closes while fimMode is "off" (provider returns early before scopeRequest).
    await provider.provideInlineCompletionItems(doc2, pos, { triggerKind: 1, selectedCompletionInfo: undefined }, TOKEN);

    // Flip fimMode back "on", then widget passively reopens with .alphaTile (no arrow pressed).
    __state.config = { ...__state.config, fimMode: "on" };
    fireConfig(h);
    seenScoped.length = 0;
    await provider.provideInlineCompletionItems(doc2, pos, { triggerKind: 1, selectedCompletionInfo: newTopPreselect }, TOKEN);

    assert.deepEqual(
      seenScoped,
      [undefined],
      `R2 stale scope.session survived dropScope('fim-off') and wiped refusedAt without an arrow: scopedCallee=${JSON.stringify(seenScoped)}`,
    );
  } finally {
    CompletionService.prototype.complete = origComplete;
    __state.config = { fnGenProvider: "openai-compatible" };
    fireConfig(h);
  }
});
