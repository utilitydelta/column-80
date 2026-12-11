"use strict";

// White-box unit tests for session-v82 Phase 2 modules:
//   - src/core/callHierarchyLsp.ts
//   - src/core/reachResolver.ts
//   - src/core/surfaceRelevance.ts
//   - src/cli/addressing.ts (parseCallableTargetSpec + resolveCallableTarget)
//   - src/cli/callersCore.ts (isInsideWorkspace + callersWithExtractor)
//   - src/cli/commands/callers.ts (formatCallersText)
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v82-p2-impl",
  [
    `export * from "../src/core/callHierarchyLsp";`,
    `export { REACH_BUDGET_MS, resolveReachFacts, resolveWorkspaceReach } from "../src/core/reachResolver";`,
    `export { orderSurfaceByRelevance } from "../src/core/surfaceRelevance";`,
    `export { criticizeLangFor } from "../src/core/criticizeLang";`,
    `export { sliceFunction } from "../src/core/criticizeSlice";`,
    `export { reachQueries } from "../src/core/criticizeReach";`,
    `export { bodyLines } from "../src/core/criticizeTypes";`,
    `export { parseCallableTargetSpec, resolveCallableTarget, looksLikeJsFunctionBinding } from "../src/cli/addressing";`,
    `export { isInsideWorkspace, callersWithExtractor } from "../src/cli/callersCore";`,
    `export { formatCallersText } from "../src/cli/commands/callers";`,
    `export { ProjectPool, tsProjectRoot } from "../src/cli/projectPool";`,
    `export { DiskSync } from "../src/cli/diskSync";`,
    `export { tsProjectSpecsFor, tsconfigReferencesLeaf } from "../src/cli/tsConfigRefs";`,
    `export { TsLsExtractor } from "../src/core/tsLsExtractor";`,
  ].join("\n"),
);

const ts = require(path.join(__dirname, "..", "node_modules", "typescript"));

const tempDirs = [];
function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  cleanup();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. callHierarchyLsp: capability detection and wire parsers
// ---------------------------------------------------------------------------

test("callHierarchyLsp: hasCallHierarchyCapability handles every LSP wire shape", () => {
  const rows = [
    { row: "boolean true", caps: { callHierarchyProvider: true }, want: true },
    { row: "empty options object", caps: { callHierarchyProvider: {} }, want: true },
    { row: "workDoneProgress options", caps: { callHierarchyProvider: { workDoneProgress: true } }, want: true },
    { row: "boolean false", caps: { callHierarchyProvider: false }, want: false },
    { row: "null provider", caps: { callHierarchyProvider: null }, want: false },
    { row: "omitted provider", caps: { hoverProvider: true }, want: false },
    { row: "null capabilities", caps: null, want: false },
    { row: "undefined capabilities", caps: undefined, want: false },
    { row: "primitive capabilities", caps: "yes", want: false },
  ];

  for (const { row, caps, want } of rows) {
    assert.strictEqual(mod.hasCallHierarchyCapability(caps), want, `row [${row}]`);
  }
  assert.deepStrictEqual(mod.callHierarchyClientCapabilities(), { dynamicRegistration: false });
});

test("callHierarchyLsp: parseCallHierarchyItems and parseIncomingCalls preserve opaque data and reject malformed entries", () => {
  const validRange = { start: { line: 4, character: 2 }, end: { line: 4, character: 10 } };
  const rawItem = {
    name: "compute",
    kind: 12,
    tags: [1],
    detail: "pkg.mod",
    uri: "file:///repo/a.go",
    range: validRange,
    selectionRange: validRange,
    data: { token: "opaque-42", nested: [1, 2] },
  };

  assert.deepStrictEqual(mod.parseCallHierarchyItems(null), []);
  assert.deepStrictEqual(mod.parseCallHierarchyItems(undefined), []);
  assert.deepStrictEqual(mod.parseCallHierarchyItems(rawItem), [rawItem]);
  assert.deepStrictEqual(
    mod.parseCallHierarchyItems([rawItem, { name: "missing-uri" }, null, { name: "bad-range", uri: "file:///x", range: {} }]),
    [rawItem],
  );

  const callRange = { start: { line: 9, character: 4 }, end: { line: 9, character: 11 } };
  const parsedCalls = mod.parseIncomingCalls([
    { from: rawItem, fromRanges: [callRange, { bad: true }] },
    { from: { name: "invalid" }, fromRanges: [callRange] },
    { from: rawItem, fromRanges: [] },
  ]);
  assert.deepStrictEqual(parsedCalls, [
    { from: rawItem, fromRanges: [callRange] },
    { from: rawItem, fromRanges: [] },
  ]);
  assert.deepStrictEqual(mod.parseIncomingCalls("not-an-array"), []);
});

// ---------------------------------------------------------------------------
// 2. reachResolver: classification, isolation, deduplication, bounds
// ---------------------------------------------------------------------------

test("reachResolver: classifies local/file/workspace/external/unresolved, deduplicates, and honors hop and clock bounds", async () => {
  const tsLang = mod.criticizeLangFor("typescript");
  const ws = "/repo/ws";
  const filePath = `${ws}/src/handler.ts`;
  const fileUri = pathToFileURL(filePath).href;
  const helperPath = `${ws}/src/helper.ts`;
  const siblingPath = "/repo/ws-external/leak.ts";

  const files = new Map([
    [
      filePath,
      [
        "function sameFileHelper(x: number): number {",
        "  return x + 1;",
        "}",
        "export function target(a: number): number {",
        "  return sameFileHelper(a) + wsCallee(a) + wsAlias(a) + extFn(a) + brokenFn(a);",
        "}",
      ],
    ],
    [
      helperPath,
      [
        "// helper doc",
        "export function wsCallee(n: number): number {",
        "  return n * 2;",
        "}",
      ],
    ],
    [
      siblingPath,
      [
        "export function extFn(n: number): number {",
        "  return n * 9;",
        "}",
      ],
    ],
  ]);

  const defs = new Map([
    ["a", { uri: fileUri, range: { startLine: 3, startCharacter: 23, endLine: 3, endCharacter: 24 } }],
    ["sameFileHelper", { uri: fileUri, range: { startLine: 0, startCharacter: 9, endLine: 0, endCharacter: 23 } }],
    ["wsCallee", { uri: pathToFileURL(helperPath).href, range: { startLine: 1, startCharacter: 16, endLine: 1, endCharacter: 24 } }],
    ["wsAlias", { uri: pathToFileURL(helperPath).href, range: { startLine: 1, startCharacter: 16, endLine: 1, endCharacter: 24 } }],
    ["extFn", { uri: pathToFileURL(siblingPath).href, range: { startLine: 0, startCharacter: 16, endLine: 0, endCharacter: 21 } }],
  ]);

  const queries = [
    { name: "a", line: 5, character: 24 },
    { name: "sameFileHelper", line: 5, character: 9 },
    { name: "brokenFn", line: 5, character: 67 },
    { name: "wsCallee", line: 5, character: 29 },
    { name: "wsAlias", line: 5, character: 43 },
    { name: "extFn", line: 5, character: 56 },
  ];

  const deps = {
    definition: async (cursor) => {
      const q = queries.find((it) => it.line - 1 === cursor.line && it.character === cursor.character);
      if (q && q.name === "brokenFn") {
        throw new Error("server timeout on one identifier");
      }
      return q ? defs.get(q.name) : undefined;
    },
    readLines: (p) => files.get(p),
    isInWorkspace: (p) => p === ws || p.startsWith(`${ws}/`),
    uriToPath: (u) => u.replace(/^file:\/\//, ""),
    workspaceRelative: (p) => path.relative(ws, p),
  };

  const facts = await mod.resolveReachFacts(
    { fileUri, filePath, queries, fnRange: { from: 4, to: 6 }, lang: tsLang },
    deps,
  );
  assert.deepStrictEqual(
    facts.map((f) => ({ name: f.name, where: f.where })),
    [
      { name: "a", where: "this-function" },
      { name: "sameFileHelper", where: "this-file" },
      { name: "brokenFn", where: "unresolved" },
      { name: "wsCallee", where: "this-workspace" },
      { name: "wsAlias", where: "this-workspace" },
      { name: "extFn", where: "external" },
    ],
  );

  // resolveWorkspaceReach keeps only this-file & this-workspace, excludes locals/external/unresolved,
  // and deduplicates wsAlias -> same (helperPath, line 2) as wsCallee.
  const reach = await mod.resolveWorkspaceReach(
    { fileUri, filePath, queries, fnRange: { from: 4, to: 6 }, lang: tsLang },
    deps,
  );
  assert.deepStrictEqual(reach, [
    {
      name: "sameFileHelper",
      file: filePath,
      line: 1,
      signature: "function sameFileHelper(x: number): number {",
    },
    {
      name: "wsCallee",
      file: helperPath,
      line: 2,
      signature: "export function wsCallee(n: number): number {",
    },
  ]);

  // Bounded maxHops stops cleanly at 2 queries.
  const boundedHops = await mod.resolveReachFacts(
    { fileUri, filePath, queries, fnRange: { from: 4, to: 6 }, lang: tsLang, maxHops: 2 },
    deps,
  );
  assert.strictEqual(boundedHops.length, 2);

  // Deterministic clock budget stops when expired.
  let tick = 0;
  const boundedClock = await mod.resolveReachFacts(
    { fileUri, filePath, queries, fnRange: { from: 4, to: 6 }, lang: tsLang, budgetMs: 10 },
    { ...deps, now: () => (tick++ === 0 ? 100 : 120) },
  );
  assert.strictEqual(boundedClock.length, 0);
});

// ---------------------------------------------------------------------------
// 3. surfaceRelevance: multi-language headers & fence delimiters
// ---------------------------------------------------------------------------

test("surfaceRelevance: handles API surface, Members of, Methods of, subset headers, tagged/long/tilde fences, and leaves non-member blocks untouched", () => {
  const cases = [
    {
      row: "Methods of with go fence",
      header: "Methods of `Store` (real signatures, use these exact names, do not invent):",
      open: "```go",
      close: "```",
    },
    {
      row: "Members of real member names with cs 4-backtick fence",
      header: "Members of `Store` (real member names from the type; use only these, do not invent):",
      open: "````cs",
      close: "````",
    },
    {
      row: "Members of subset with tilde python fence",
      header: "Members of `Store` (a subset — first 2 of 50; real signatures, use these exact names, do not invent):",
      open: "~~~python",
      close: "~~~",
    },
  ];

  for (const c of cases) {
    const input = [
      "Data shape of `Store`:",
      "```go",
      "type Store struct { Alpha int }",
      "```",
      "",
      c.header,
      c.open,
      "firstUnrelated()",
      "targetNeedleMethod()",
      c.close,
    ].join("\n");
    const out = mod.orderSurfaceByRelevance(input, { targetText: "s.targetNeedleMethod()" });
    const lines = out.split("\n");
    assert.strictEqual(lines[2], "type Store struct { Alpha int }", `${c.row}: data shape must stay untouched`);
    assert.strictEqual(lines[6], c.open, `${c.row}: tagged opener must stay verbatim`);
    assert.strictEqual(lines[7], "targetNeedleMethod()", `${c.row}: matching member must rank first`);
    assert.strictEqual(lines[8], "firstUnrelated()", `${c.row}: unrelated member must move below`);
    assert.strictEqual(lines[9], c.close, `${c.row}: matching closer must stay verbatim`);
  }

  // Unfenced Methods of block stays byte-identical.
  const unfenced = "Methods of `Store`:\nfirstUnrelated()\ntargetNeedleMethod()";
  assert.strictEqual(mod.orderSurfaceByRelevance(unfenced, { targetText: "targetNeedleMethod()" }), unfenced);
});

// ---------------------------------------------------------------------------
// 4. addressing: parseCallableTargetSpec & resolveCallableTarget
// ---------------------------------------------------------------------------

test("addressing: parseCallableTargetSpec parses valid specs and rejects malformed ones", () => {
  const rows = [
    { raw: "src/model.ts::computeScore", want: { kind: "symbol", filePath: "src/model.ts", symbolSpec: "computeScore" } },
    { raw: "src/lib.rs::Store::insert", want: { kind: "symbol", filePath: "src/lib.rs", symbolSpec: "Store::insert" } },
    { raw: "src/model.ts::Order.total", want: { kind: "symbol", filePath: "src/model.ts", symbolSpec: "Order.total" } },
    { raw: "store/store.go::(*Store).Save", want: { kind: "symbol", filePath: "store/store.go", symbolSpec: "(*Store).Save" } },
    { raw: "src/model.ts:17", want: { kind: "line", filePath: "src/model.ts", line: 17 } },
    { raw: "C:\\repo\\model.ts:9", want: { kind: "line", filePath: "C:\\repo\\model.ts", line: 9 } },
    { raw: "", want: undefined },
    { raw: "src/model.ts", want: undefined },
    { raw: "src/model.ts:0", want: undefined },
    { raw: "src/model.ts:-3", want: undefined },
    { raw: "src/model.ts:abc", want: undefined },
    { raw: "::foo", want: undefined },
    { raw: "src/model.ts::", want: undefined },
  ];

  for (const { raw, want } of rows) {
    assert.deepStrictEqual(mod.parseCallableTargetSpec(raw), want, `raw=${JSON.stringify(raw)}`);
  }
});

test("addressing: resolveCallableTarget handles Rust impl/attributes, Go generic receivers, ambiguity, KindScheme, and TS arrow fallback", async () => {
  const dir = mkTempDir("c80p2-addr-");

  // Rust file with attribute above fn and two impl blocks sharing a method name.
  const rsFile = path.join(dir, "lib.rs");
  fs.writeFileSync(
    rsFile,
    [
      "impl<T> Store<T> {",
      "    /// Docs",
      "    #[inline]",
      "    pub fn run(&self) {}",
      "}",
      "impl Display for Other {",
      "    fn run(&self) {}",
      "}",
      "",
    ].join("\n"),
  );
  const rsExtractor = {
    documentSymbols: async () => [
      {
        name: "impl<T> Store<T>",
        kind: 19,
        range: { start: { line: 0, character: 0 }, end: { line: 4, character: 1 } },
        selectionRange: { start: { line: 0, character: 8 }, end: { line: 0, character: 16 } },
        children: [
          {
            name: "run",
            kind: 6,
            // Deliberately start range at doc comment + selectionRange at `pub` to verify narrowing!
            range: { start: { line: 1, character: 4 }, end: { line: 3, character: 24 } },
            selectionRange: { start: { line: 3, character: 4 }, end: { line: 3, character: 14 } },
          },
        ],
      },
      {
        name: "impl Display for Other",
        kind: 19,
        range: { start: { line: 5, character: 0 }, end: { line: 7, character: 1 } },
        selectionRange: { start: { line: 5, character: 5 }, end: { line: 5, character: 22 } },
        children: [
          {
            name: "run",
            kind: 6,
            range: { start: { line: 6, character: 4 }, end: { line: 6, character: 20 } },
            selectionRange: { start: { line: 6, character: 7 }, end: { line: 6, character: 10 } },
          },
        ],
      },
    ],
  };

  // Unqualified `run` is ambiguous between Store::run and Other::run.
  const amb = await mod.resolveCallableTarget(rsExtractor, rsFile, { kind: "symbol", symbolSpec: "run" }, "lsp", "rust");
  assert.strictEqual(amb.status, "ambiguous");
  assert.strictEqual(amb.candidates.length, 2);

  // Qualified `Store::run` narrows past `#[inline]` and `pub fn` directly to `run` col 11.
  const storeRun = await mod.resolveCallableTarget(rsExtractor, rsFile, { kind: "symbol", symbolSpec: "Store::run" }, "lsp", "rust");
  assert.strictEqual(storeRun.status, "ok");
  assert.strictEqual(storeRun.target.symbol, "Store::run");
  assert.strictEqual(storeRun.target.defLine, 4);
  assert.strictEqual(storeRun.target.cursor.line, 3);
  assert.strictEqual(storeRun.target.cursor.character, 11);

  // Trait impl matches both `Other::run` and `Display::run`.
  const otherRun = await mod.resolveCallableTarget(rsExtractor, rsFile, { kind: "symbol", symbolSpec: "Other::run" }, "lsp", "rust");
  assert.strictEqual(otherRun.status, "ok");
  assert.strictEqual(otherRun.target.defLine, 7);

  // Explicit KindScheme = "vscode" does NOT confuse LSP kind 6 (Method) with VS Code Method (5).
  const wrongScheme = await mod.resolveCallableTarget(
    rsExtractor,
    rsFile,
    { kind: "symbol", symbolSpec: "Store::run" },
    "vscode",
    "rust",
  );
  assert.strictEqual(wrongScheme.status, "not-found");

  // Go file with generic pointer receiver `(*Store[K, V]).Save` (comma + space inside brackets).
  const goFile = path.join(dir, "store.go");
  fs.writeFileSync(goFile, "package store\n\nfunc (s *Store[K, V]) Save(k K) {}\n");
  const goExtractor = {
    documentSymbols: async () => [
      {
        name: "(*Store[K, V]).Save",
        kind: 6,
        range: { start: { line: 2, character: 0 }, end: { line: 2, character: 34 } },
        selectionRange: { start: { line: 2, character: 22 }, end: { line: 2, character: 26 } },
      },
    ],
  };
  for (const symbolSpec of ["Save", "Store.Save", "(*Store[K, V]).Save"]) {
    const res = await mod.resolveCallableTarget(goExtractor, goFile, { kind: "symbol", symbolSpec }, "lsp", "go");
    assert.strictEqual(res.status, "ok", `Go spec ${symbolSpec} must resolve`);
    assert.strictEqual(res.target.defLine, 3);
    assert.strictEqual(res.target.cursor.character, 22);
  }

  // TS arrow function fallback for both ::symbol and :line, plus out-of-range line refusal.
  const tsFile = path.join(dir, "fn.ts");
  fs.writeFileSync(tsFile, "export const compute = (x: number) => x * 2;\n");
  const tsExtractor = {
    documentSymbols: async () => [
      {
        name: "compute",
        kind: 14, // LSP Constant
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 44 } },
        selectionRange: { start: { line: 0, character: 13 }, end: { line: 0, character: 20 } },
      },
    ],
  };
  const tsSym = await mod.resolveCallableTarget(tsExtractor, tsFile, { kind: "symbol", symbolSpec: "compute" }, "lsp", "typescript");
  assert.strictEqual(tsSym.status, "ok");
  assert.strictEqual(tsSym.target.cursor.character, 13);

  const tsLine = await mod.resolveCallableTarget(tsExtractor, tsFile, { kind: "line", line: 1 }, "lsp", "typescript");
  assert.strictEqual(tsLine.status, "ok");
  assert.strictEqual(tsLine.target.symbol, "compute");

  const oob = await mod.resolveCallableTarget(tsExtractor, tsFile, { kind: "line", line: 99 }, "lsp", "typescript");
  assert.strictEqual(oob.status, "not-found");
});

// ---------------------------------------------------------------------------
// 5. callersCore: isInsideWorkspace boundary + provenZero honesty + usages/reach
// ---------------------------------------------------------------------------

test("callersCore: isInsideWorkspace blocks sibling prefix and symlink escapes", () => {
  const parent = mkTempDir("c80p2-ws-");
  const ws = path.join(parent, "ws");
  const sibling = path.join(parent, "ws-external");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  const inside = path.join(ws, "src", "ok.ts");
  const outside = path.join(sibling, "leak.ts");
  const symlinkEscape = path.join(ws, "src", "escape.ts");
  fs.writeFileSync(inside, "export const x = 1;\n");
  fs.writeFileSync(outside, "export const y = 2;\n");
  fs.symlinkSync(outside, symlinkEscape);

  const rows = [
    { row: "exact workspace root", candidate: ws, want: true },
    { row: "nested file inside workspace", candidate: inside, want: true },
    { row: "same-prefix sibling directory", candidate: outside, want: false },
    { row: "parent directory", candidate: parent, want: false },
    { row: "symlink inside workspace pointing outside", candidate: symlinkEscape, want: false },
  ];

  for (const { row, candidate, want } of rows) {
    assert.strictEqual(mod.isInsideWorkspace(candidate, ws), want, `row [${row}]`);
  }
});

test("callersCore: epistemic provenZero honesty, pyright duplicate-range dedup, empty fromRanges fallback, workspace-only usages, and opt-in reach", async () => {
  const parent = mkTempDir("c80p2-core-");
  const ws = path.join(parent, "ws");
  const ext = path.join(parent, "ws-external");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(ext, { recursive: true });

  const targetFile = path.join(ws, "src", "target.ts");
  const callerFile = path.join(ws, "src", "caller.ts");
  const extFile = path.join(ext, "outside.ts");
  fs.writeFileSync(
    targetFile,
    [
      "function localCallee(x: number): number {",
      "  return x + 1;",
      "}",
      "export function targetFn(n: number): number {",
      "  return localCallee(n);",
      "}",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    callerFile,
    [
      'import { targetFn } from "./target";',
      "export function wsCaller(): number {",
      "  return targetFn(1);",
      "}",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    extFile,
    [
      'import { targetFn } from "../ws/src/target";',
      "export function extCaller(): number {",
      "  return targetFn(2);",
      "}",
      "",
    ].join("\n"),
  );

  const targetUri = pathToFileURL(targetFile).href;
  const callerUri = pathToFileURL(callerFile).href;
  const extUri = pathToFileURL(extFile).href;

  const docSymbols = [
    {
      name: "localCallee",
      kind: 12,
      range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
      selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 20 } },
    },
    {
      name: "targetFn",
      kind: 12,
      range: { start: { line: 3, character: 0 }, end: { line: 5, character: 1 } },
      selectionRange: { start: { line: 3, character: 16 }, end: { line: 3, character: 24 } },
    },
  ];
  const rootItem = {
    name: "targetFn",
    kind: 12,
    uri: targetUri,
    range: { start: { line: 3, character: 0 }, end: { line: 5, character: 1 } },
    selectionRange: { start: { line: 3, character: 16 }, end: { line: 3, character: 24 } },
  };
  const wsFrom = {
    name: "wsCaller",
    kind: 12,
    uri: callerUri,
    range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
    selectionRange: { start: { line: 1, character: 16 }, end: { line: 1, character: 24 } },
  };
  const extFrom = {
    name: "extCaller",
    kind: 12,
    uri: extUri,
    range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
    selectionRange: { start: { line: 1, character: 16 }, end: { line: 1, character: 25 } },
  };

  const baseParams = {
    file: targetFile,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "targetFn" },
    usages: false,
    reach: false,
    maxCallers: 200,
  };

  // Parameterized epistemic table
  let prepareCalledOnUnsupported = false;
  const honestyRows = [
    {
      row: "capability unsupported",
      ex: {
        documentSymbols: async () => docSymbols,
        supportsCallHierarchy: () => false,
        prepareCallHierarchy: async () => {
          prepareCalledOnUnsupported = true;
          return [rootItem];
        },
        incomingCalls: async () => [],
      },
      wantProvenZero: false,
      wantReason: true,
      wantTruncated: false,
      wantCallers: 0,
      wantBlast: 0,
    },
    {
      row: "prepareCallHierarchy throws",
      ex: {
        documentSymbols: async () => docSymbols,
        supportsCallHierarchy: () => true,
        prepareCallHierarchy: async () => {
          throw new Error("prepare boom");
        },
        incomingCalls: async () => [],
      },
      wantProvenZero: false,
      wantReason: true,
      wantTruncated: false,
      wantCallers: 0,
      wantBlast: 0,
    },
    {
      row: "prepareCallHierarchy returns empty",
      ex: {
        documentSymbols: async () => docSymbols,
        supportsCallHierarchy: () => true,
        prepareCallHierarchy: async () => [],
        incomingCalls: async () => [],
      },
      wantProvenZero: false,
      wantReason: true,
      wantTruncated: false,
      wantCallers: 0,
      wantBlast: 0,
    },
    {
      row: "incomingCalls throws",
      ex: {
        documentSymbols: async () => docSymbols,
        supportsCallHierarchy: () => true,
        prepareCallHierarchy: async () => [rootItem],
        incomingCalls: async () => {
          throw new Error("incoming -32603");
        },
      },
      wantProvenZero: false,
      wantReason: true,
      wantTruncated: false,
      wantCallers: 0,
      wantBlast: 0,
    },
    {
      row: "clean zero",
      ex: {
        documentSymbols: async () => docSymbols,
        supportsCallHierarchy: () => true,
        prepareCallHierarchy: async () => [rootItem],
        incomingCalls: async () => [],
      },
      wantProvenZero: true,
      wantReason: false,
      wantTruncated: false,
      wantCallers: 0,
      wantBlast: 0,
    },
  ];

  for (const r of honestyRows) {
    const out = await mod.callersWithExtractor(r.ex, baseParams);
    assert.strictEqual(out.status, "ok", `row [${r.row}]`);
    assert.strictEqual(out.result.provenZero, r.wantProvenZero, `row [${r.row}]: provenZero`);
    assert.strictEqual(out.result.truncated, r.wantTruncated, `row [${r.row}]: truncated`);
    assert.strictEqual(out.result.callers.length, r.wantCallers, `row [${r.row}]: callers.length`);
    assert.strictEqual(out.result.blastCount, r.wantBlast, `row [${r.row}]: blastCount`);
    if (r.wantReason) {
      assert.ok(typeof out.result.unverifiedReason === "string" && out.result.unverifiedReason.length > 0, `row [${r.row}]: unverifiedReason`);
    } else {
      assert.strictEqual(out.result.unverifiedReason, undefined, `row [${r.row}]: unverifiedReason omitted`);
    }
  }
  assert.strictEqual(prepareCalledOnUnsupported, false, "must not call prepareCallHierarchy when supportsCallHierarchy() is false");

  // Duplicate fromRanges dedup + empty fromRanges fallback + workspace priority + usages filtering + opt-in reach.
  let refCalls = 0;
  let defCalls = 0;
  const fullEx = {
    documentSymbols: async () => docSymbols,
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [rootItem],
    incomingCalls: async () => [
      {
        from: extFrom,
        fromRanges: [], // empty fromRanges falls back to caller def line (line 2)
      },
      {
        from: wsFrom,
        // Duplicate identical fromRanges (pyright shape) must dedup to 1 entry!
        fromRanges: [
          { start: { line: 2, character: 9 }, end: { line: 2, character: 17 } },
          { start: { line: 2, character: 9 }, end: { line: 2, character: 17 } },
        ],
      },
    ],
    references: async () => {
      refCalls += 1;
      return [
        { uri: extUri, line: 2, character: 9, endLine: 2, endCharacter: 17 },
        { uri: callerUri, line: 2, character: 9, endLine: 2, endCharacter: 17 },
      ];
    },
    definition: async (cursor) => {
      defCalls += 1;
      if (cursor.line === 4 && cursor.character === 9) {
        return { uri: targetUri, range: { startLine: 0, startCharacter: 9, endLine: 0, endCharacter: 20 } };
      }
      return undefined;
    },
  };

  // Default: 0 ref calls, 0 def calls, workspace caller prioritized ahead of external caller.
  const defOut = await mod.callersWithExtractor(fullEx, { ...baseParams, maxCallers: 1 });
  assert.strictEqual(defOut.status, "ok");
  assert.strictEqual(refCalls, 0);
  assert.strictEqual(defCalls, 0);
  assert.strictEqual(defOut.result.truncated, true);
  assert.strictEqual(defOut.result.provenZero, false);
  assert.strictEqual(defOut.result.blastCount, 1);
  assert.strictEqual(defOut.result.callers.length, 1);
  assert.strictEqual(defOut.result.callers[0].name, "wsCaller");
  assert.strictEqual(defOut.result.callers[0].inWorkspace, true);
  assert.strictEqual(defOut.result.usages, undefined);
  assert.strictEqual(defOut.result.reach, undefined);

  // With --usages and --reach and uncapped maxCallers:
  const richOut = await mod.callersWithExtractor(fullEx, { ...baseParams, usages: true, reach: true });
  assert.strictEqual(richOut.status, "ok");
  assert.strictEqual(refCalls, 1);
  assert.ok(defCalls >= 1);
  assert.strictEqual(richOut.result.callers.length, 2);
  const extEntry = richOut.result.callers.find((c) => c.name === "extCaller");
  assert.deepStrictEqual(extEntry, {
    name: "extCaller",
    file: extFile,
    line: 2,
    column: 17,
    callerDefLine: 2,
    inWorkspace: false,
    isTest: false,
    snippet: "export function extCaller(): number {",
  });
  // Usages strictly exclude ../ws-external/outside.ts!
  assert.strictEqual(richOut.result.usages.length, 1);
  assert.strictEqual(richOut.result.usages[0].file, callerFile);
  assert.ok(richOut.result.usages[0].text.includes("targetFn(1)"));
  // Reach surfaces same-file callee `localCallee`.
  assert.deepStrictEqual(richOut.result.reach, [
    {
      name: "localCallee",
      file: targetFile,
      line: 1,
      signature: "function localCallee(x: number): number {",
    },
  ]);
});

// ---------------------------------------------------------------------------
// 6. formatCallersText: every formatting branch
// ---------------------------------------------------------------------------

test("formatCallersText: formats provenZero, unverified zero, singular/plural callers, usages, and reach cleanly", () => {
  const ws = "/repo/ws";
  const file = "/repo/ws/src/mod.ts";

  const zeroProven = mod.formatCallersText(
    {
      symbol: "unused",
      file,
      line: 5,
      languageId: "typescript",
      callers: [],
      blastCount: 0,
      provenZero: true,
      truncated: false,
    },
    ws,
  );
  assert.strictEqual(zeroProven, "unused (typescript) in src/mod.ts:5\n0 callers (provenZero)");

  const zeroUnverified = mod.formatCallersText(
    {
      symbol: "unused",
      file,
      line: 5,
      languageId: "go",
      callers: [],
      blastCount: 0,
      provenZero: false,
      unverifiedReason: "no capability",
      truncated: false,
    },
    ws,
  );
  assert.strictEqual(zeroUnverified, "unused (go) in src/mod.ts:5\n0 callers (unverified: no capability)");

  const full = mod.formatCallersText(
    {
      symbol: "Order.total",
      file,
      line: 8,
      languageId: "typescript",
      callers: [
        {
          name: "billAlpha",
          file: "/repo/ws/src/alpha.ts",
          line: 12,
          column: 10,
          callerDefLine: 10,
          inWorkspace: true,
          snippet: "return order.total(rate);",
        },
      ],
      blastCount: 1,
      provenZero: false,
      truncated: true,
      usages: [{ file: "/repo/ws/src/alpha.ts", startLine: 11, endLine: 13, text: "return order.total(rate);" }],
      reach: [{ name: "round", file: "/repo/ws/src/math.ts", line: 2, signature: "export function round(n: number): number {" }],
    },
    ws,
  );
  assert.strictEqual(
    full,
    [
      "Order.total (typescript) in src/mod.ts:8",
      "1 caller (truncated)",
      "  src/alpha.ts:12  billAlpha  | return order.total(rate);",
      "--- usages ---",
      "src/alpha.ts:11-13",
      "return order.total(rate);",
      "--- reach ---",
      "  src/math.ts:2  round  | export function round(n: number): number {",
    ].join("\n"),
  );
});

// ---------------------------------------------------------------------------
// 7. Regression tests for Phase 2 hardening invariants (DO-1 through DO-9)
// ---------------------------------------------------------------------------

test("tsConfigRefs & tsProjectRoot: promotes referenced packages transitively, isolates unrelated nested packages, and preserves sibling tsconfig.*.json specs", () => {
  const root = mkTempDir("c80p2-tsrefs-");
  const write = (rel, content) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  };

  // Transitive solution: root -> packages -> packages/pkg-b, plus unrelated outer/isolated
  write("sol/tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./packages" }] }));
  write("sol/packages/tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./pkg-b" }] }));
  write("sol/packages/pkg-b/tsconfig.json", JSON.stringify({ compilerOptions: { composite: true } }));
  write("sol/packages/pkg-b/src/lib.ts", "export const x = 1;\n");
  write("sol/unrelated/tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }));
  write("sol/unrelated/src/u.ts", "export const u = 1;\n");

  // Sibling tsconfigs in one directory + missing explicit reference
  write(
    "sib/tsconfig.json",
    JSON.stringify({
      files: [],
      references: [{ path: "./tsconfig.app.json" }, { path: "./tsconfig.test.json" }, { path: "./tsconfig.missing.json" }],
    }),
  );
  write("sib/tsconfig.app.json", JSON.stringify({ include: ["src"] }));
  write("sib/tsconfig.test.json", JSON.stringify({ include: ["tests"] }));

  assert.strictEqual(
    mod.tsProjectRoot(path.join(root, "sol", "packages", "pkg-b", "src")),
    path.join(root, "sol"),
    "must promote transitively referenced leaf package to outermost solution root",
  );
  assert.strictEqual(
    mod.tsProjectRoot(path.join(root, "sol", "unrelated", "src")),
    path.join(root, "sol", "unrelated"),
    "must NEVER promote an unreferenced nested package to an outer solution tsconfig",
  );

  const specs = mod.tsProjectSpecsFor(path.join(root, "sib"));
  assert.deepStrictEqual(
    specs.map((s) => path.basename(s.configPath || "")),
    ["tsconfig.app.json", "tsconfig.test.json", "tsconfig.missing.json"],
    "must keep sibling tsconfig.*.json references distinct and preserve missing explicit refs for honest failure reporting",
  );
});

test("DiskSync: watched-file snapshot diff detects untracked create/edit/delete, ignores vendor dirs, and skips tracked URIs for type=2", async () => {
  const dir = mkTempDir("c80p2-disksync-");
  const libFile = path.join(dir, "lib.go");
  const callerFile = path.join(dir, "caller.go");
  const newFile = path.join(dir, "caller2.go");
  const vendorFile = path.join(dir, "vendor", "dep.go");
  fs.mkdirSync(path.dirname(vendorFile), { recursive: true });
  fs.writeFileSync(libFile, "package p\nfunc Target() {}\n");
  fs.writeFileSync(callerFile, "package p\nfunc First() {}\n");
  fs.writeFileSync(vendorFile, "package dep\nfunc Ignored() {}\n");

  const libUri = pathToFileURL(libFile).href;
  const callerUri = pathToFileURL(callerFile).href;
  const newUri = pathToFileURL(newFile).href;
  const watchedBatches = [];

  const pool = new mod.ProjectPool();
  pool.start = async (kind, projectRoot) => ({
    languageId: kind,
    projectRoot,
    healthy: () => true,
    trackedUris: async () => [libUri],
    ensureOpen: async () => {},
    applyEdit: async () => {},
    closeDocument: async () => {},
    notifyWatchedFiles: async (changes) => {
      watchedBatches.push(changes);
    },
    documentSymbols: async () => [],
    resolveType: async () => undefined,
    dispose: async () => {},
  });

  const disk = new mod.DiskSync(pool);
  pool.setBeforeStart((root, lang) => disk.prime(root, lang));

  try {
    await disk.sync(dir, "go", [libUri]);
    assert.strictEqual(watchedBatches.length, 0, "no watched changes on clean initial sync");

    // Edit tracked lib.go (handled by ensureOpen), edit untracked caller.go, create caller2.go, edit ignored vendor/dep.go.
    fs.writeFileSync(libFile, "package p\nfunc Target(x int) int { return x }\n");
    fs.writeFileSync(callerFile, "package p\nfunc First() { Target(1) }\n");
    fs.writeFileSync(newFile, "package p\nfunc Second() { Target(2) }\n");
    fs.writeFileSync(vendorFile, "package dep\nfunc Ignored2() {}\n");

    await disk.sync(dir, "go", [libUri]);
    assert.strictEqual(watchedBatches.length, 1);
    const batch1 = new Map(watchedBatches[0].map((c) => [c.uri, c.type]));
    assert.strictEqual(batch1.get(callerUri), 2, "untracked modified file emits type=2");
    assert.strictEqual(batch1.get(newUri), 1, "new file emits type=1");
    assert.strictEqual(batch1.has(libUri), false, "tracked file does not duplicate type=2");
    assert.strictEqual(batch1.has(pathToFileURL(vendorFile).href), false, "ignored vendor/ dir is excluded");

    // Delete caller2.go -> emits type=3.
    fs.unlinkSync(newFile);
    await disk.sync(dir, "go", [libUri]);
    assert.strictEqual(watchedBatches.length, 2);
    assert.deepStrictEqual(watchedBatches[1], [{ uri: newUri, type: 3 }]);
  } finally {
    await pool.dispose();
  }
});

test("ProjectPool RW-lock: concurrent withRead runs in parallel and queued withWrite after restart receives fresh handle", async () => {
  const dir = mkTempDir("c80p2-rwlock-");
  const pool = new mod.ProjectPool();
  let gen = 0;
  pool.start = async (kind, projectRoot) => {
    const id = ++gen;
    return {
      id,
      languageId: kind,
      projectRoot,
      disposed: false,
      healthy() {
        return !this.disposed;
      },
      trackedUris: async () => [],
      ensureOpen: async () => {},
      applyEdit: async () => {},
      closeDocument: async () => {},
      documentSymbols: async () => [],
      resolveType: async () => undefined,
      dispose: async function () {
        this.disposed = true;
      },
    };
  };

  try {
    // Two concurrent reads enter simultaneously under shared read lock.
    let activeReads = 0;
    let maxConcurrentReads = 0;
    let releaseRead1;
    const read1Entered = new Promise((resolve) => {
      void pool.withRead(dir, "typescript", async () => {
        activeReads += 1;
        maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
        resolve();
        await new Promise((r) => {
          releaseRead1 = r;
        });
        activeReads -= 1;
      });
    });
    await read1Entered;
    const read2Done = pool.withRead(dir, "typescript", async () => {
      activeReads += 1;
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
      activeReads -= 1;
    });
    await read2Done;
    releaseRead1();
    assert.strictEqual(maxConcurrentReads, 2, "shared withRead must permit concurrent readers");

    // Queued withWrite behind withWrite+restart must receive post-restart handle #2.
    let releaseFirstWrite;
    const firstWriteStarted = new Promise((resolve) => {
      void pool.withWrite(dir, "typescript", async () => {
        resolve();
        await new Promise((r) => {
          releaseFirstWrite = r;
        });
        await pool.restart(dir, "typescript");
      });
    });
    await firstWriteStarted;
    const queuedWrite = pool.withWrite(dir, "typescript", async (h) => ({ id: h.id, disposed: h.disposed }));
    releaseFirstWrite();
    const seen = await queuedWrite;
    assert.deepStrictEqual(seen, { id: 2, disposed: false });
  } finally {
    await pool.dispose();
  }
});

test("looksLikeJsFunctionBinding: balanced scanner accepts typed/generic/multiline arrows and rejects non-callable expressions", () => {
  const rows = [
    { row: "simple arrow", lines: ["export const f = (x: number) => x + 1;"], name: "f", want: true },
    { row: "typed arrow with => in annotation", lines: ["export const typed: (x: number) => number = (x) => x + 1;"], name: "typed", want: true },
    { row: "generic arrow", lines: ["export const gen = <T>(x: T): T => x;"], name: "gen", want: true },
    { row: "generic async arrow with function constraint", lines: ["export const gen2 = async <T extends (a: number) => void>(x: T): Promise<T> => x;"], name: "gen2", want: true },
    { row: "bare single-param arrow", lines: ["const inc = x => x + 1;"], name: "inc", want: true },
    { row: "function expression", lines: ["export const fn = async function named(x: number) { return x; };"], name: "fn", want: true },
    {
      row: "multi-line typed arrow",
      lines: ["export const ml: (", "  a: number,", ") => number = (", "  x: number,", "): number => x * 2;"],
      name: "ml",
      want: true,
    },
    { row: "arrow returning function type", lines: ["export const curried = (x: number): ((y: number) => number) => (y) => x + y;"], name: "curried", want: true },
    { row: "parenthesized arithmetic constant", lines: ["export const NOT_A_FN = (1 + 2) * 3;"], name: "NOT_A_FN", want: false },
    { row: "parenthesized ternary", lines: ["export const TERN = (a) ? b : c;"], name: "TERN", want: false },
    { row: "parenthesized type cast", lines: ["export const CAST = (x) as Foo;"], name: "CAST", want: false },
    { row: "parenthesized object literal", lines: ["export const OBJ = ({ a: 1 });"], name: "OBJ", want: false },
    { row: "typed non-arrow value", lines: ["export const VAL: (x: number) => number = getHandler();"], name: "VAL", want: false },
  ];

  for (const r of rows) {
    assert.strictEqual(
      mod.looksLikeJsFunctionBinding(r.lines, 0, r.lines.length - 1, r.name),
      r.want,
      `row [${r.row}]`,
    );
  }
});

test("criticizeSlice + criticizeReach + reachResolver: semicolon-less/typed arrows, member-qualified keywords, import/comment filtering, and module-top shadow rejection", async () => {
  const tsLang = mod.criticizeLangFor("typescript");
  const goLang = mod.criticizeLangFor("go");
  const rsLang = mod.criticizeLangFor("rust");
  const pyLang = mod.criticizeLangFor("python");

  // Semicolon-less TS arrow slices cleanly and queries `helper`.
  const noSemi = ["export const arrowNoSemi = (x: number): number => helper(x)"];
  const noSemiFn = mod.sliceFunction(noSemi, 1, 1, "arrowNoSemi", tsLang);
  assert.ok(noSemiFn !== undefined, "semicolon-less arrow must slice cleanly");
  assert.deepStrictEqual(
    mod.reachQueries(noSemiFn, tsLang).map((q) => q.name),
    ["helper"],
  );

  // Typed TS arrow splits at the body `=>`, NOT the type annotation `=>`.
  const typedLines = ["export const typedArrow: (x: number) => number = (x) => helper(x)"];
  const typedFn = mod.sliceFunction(typedLines, 1, 1, "typedArrow", tsLang);
  assert.ok(typedFn !== undefined, "typed semicolon-less arrow must slice cleanly");
  const typedBody = mod.bodyLines(typedFn, tsLang);
  assert.strictEqual(typedBody.length, 1);
  assert.ok(!typedBody[0].masked.includes("number"), `body must not leak type annotation: ${typedBody[0].masked}`);
  assert.deepStrictEqual(
    mod.reachQueries(typedFn, tsLang).map((q) => q.name),
    ["helper"],
  );

  // Truncated declaration heads with function-type `=>` MUST still refuse.
  assert.strictEqual(
    mod.sliceFunction(["export const trunc: (x: number) => number"], 1, 1, "trunc", tsLang),
    undefined,
    "truncated typed const without initializer must refuse",
  );
  assert.strictEqual(
    mod.sliceFunction(["export function f(x: number): (a: number) => number"], 1, 1, "f", tsLang),
    undefined,
    "truncated function return type must refuse",
  );

  // Member-qualified `.from(...)` and `.use(...)` bypass NEVER_ASK; bare `from`/`use` stay skipped.
  const memberFn = mod.sliceFunction(
    ["export function build(b: Builder) {", '  return b.from("a").use("b");', "}"],
    1,
    3,
    "build",
    tsLang,
  );
  assert.deepStrictEqual(
    mod.reachQueries(memberFn, tsLang).map((q) => q.name),
    ["from", "use"],
  );

  // resolveWorkspaceReach: keeps TS `from`/`use` methods, rejects Go quoted imports, Rust `pub mod` & `///`, and Python module-top shadow.
  const ws = "/repo/ws";
  const files = new Map([
    [
      `${ws}/helpers.ts`,
      ["export class Builder {", "  from(src: string): this { return this; }", "  use(name: string): this { return this; }", "}"],
    ],
    [`${ws}/main.go`, ["package main", "import (", '\t"example.com/ws/store"', '\t_ "example.com/ws/side"', '\tst "example.com/ws/alias"', ")"]],
    [`${ws}/lib.rs`, ["pub mod helpers;", "/// Doc banner", "#[inline]", "pub fn real_fn() {}"]],
    [`${ws}/utils.py`, ["def scale(x: int) -> int:", "    return x * 2"]],
  ]);
  const makeDeps = (defMap) => ({
    definition: async (c) => defMap.get(`${c.line}:${c.character}`),
    readLines: (p) => files.get(p),
    isInWorkspace: (p) => p === ws || p.startsWith(`${ws}/`),
    uriToPath: (u) => u.replace(/^file:\/\//, ""),
  });

  // TS methods `from`/`use`
  const tsReach = await mod.resolveWorkspaceReach(
    {
      fileUri: `file://${ws}/app.ts`,
      filePath: `${ws}/app.ts`,
      queries: [
        { name: "from", line: 2, character: 10 },
        { name: "use", line: 2, character: 20 },
      ],
      fnRange: { from: 1, to: 3 },
      lang: tsLang,
    },
    makeDeps(
      new Map([
        ["1:10", { uri: `file://${ws}/helpers.ts`, range: { startLine: 1, startCharacter: 2, endLine: 1, endCharacter: 6 } }],
        ["1:20", { uri: `file://${ws}/helpers.ts`, range: { startLine: 2, startCharacter: 2, endLine: 2, endCharacter: 5 } }],
      ]),
    ),
  );
  assert.deepStrictEqual(tsReach.map((e) => e.name), ["from", "use"]);

  // Go quoted import specs rejected
  const goReach = await mod.resolveWorkspaceReach(
    {
      fileUri: `file://${ws}/use.go`,
      filePath: `${ws}/use.go`,
      queries: [
        { name: "store", line: 2, character: 1 },
        { name: "side", line: 2, character: 8 },
        { name: "st", line: 2, character: 15 },
      ],
      fnRange: { from: 1, to: 3 },
      lang: goLang,
    },
    makeDeps(
      new Map([
        ["1:1", { uri: `file://${ws}/main.go`, range: { startLine: 2, startCharacter: 1, endLine: 2, endCharacter: 24 } }],
        ["1:8", { uri: `file://${ws}/main.go`, range: { startLine: 3, startCharacter: 1, endLine: 3, endCharacter: 25 } }],
        ["1:15", { uri: `file://${ws}/main.go`, range: { startLine: 4, startCharacter: 1, endLine: 4, endCharacter: 27 } }],
      ]),
    ),
  );
  assert.deepStrictEqual(goReach, []);

  // Rust `pub mod`, `///`, `#[inline]` rejected; `pub fn real_fn` kept
  const rsReach = await mod.resolveWorkspaceReach(
    {
      fileUri: `file://${ws}/app.rs`,
      filePath: `${ws}/app.rs`,
      queries: [
        { name: "helpers", line: 2, character: 1 },
        { name: "doc_hit", line: 2, character: 10 },
        { name: "attr_hit", line: 2, character: 20 },
        { name: "real_fn", line: 2, character: 30 },
      ],
      fnRange: { from: 1, to: 3 },
      lang: rsLang,
    },
    makeDeps(
      new Map([
        ["1:1", { uri: `file://${ws}/lib.rs`, range: { startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 15 } }],
        ["1:10", { uri: `file://${ws}/lib.rs`, range: { startLine: 1, startCharacter: 0, endLine: 1, endCharacter: 14 } }],
        ["1:20", { uri: `file://${ws}/lib.rs`, range: { startLine: 2, startCharacter: 0, endLine: 2, endCharacter: 9 } }],
        ["1:30", { uri: `file://${ws}/lib.rs`, range: { startLine: 3, startCharacter: 7, endLine: 3, endCharacter: 14 } }],
      ]),
    ),
  );
  assert.deepStrictEqual(rsReach.map((e) => e.name), ["real_fn"]);

  // Python module jump `utils` -> (utils.py, line 1) does not shadow real callee `scale`
  const pyReach = await mod.resolveWorkspaceReach(
    {
      fileUri: `file://${ws}/model.py`,
      filePath: `${ws}/model.py`,
      queries: [
        { name: "utils", line: 2, character: 11 },
        { name: "scale", line: 2, character: 17 },
      ],
      fnRange: { from: 1, to: 3 },
      lang: pyLang,
    },
    makeDeps(
      new Map([
        ["1:11", { uri: `file://${ws}/utils.py`, range: { startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 0 } }],
        ["1:17", { uri: `file://${ws}/utils.py`, range: { startLine: 0, startCharacter: 4, endLine: 0, endCharacter: 9 } }],
      ]),
    ),
  );
  assert.deepStrictEqual(pyReach.map((e) => e.name), ["scale"]);
});

test("surfaceRelevance: CRLF inputs reorder relevant members and preserve CRLF line endings; LF stays byte-identical", () => {
  const crlfIn = [
    "Members of `Cache` (real signatures, use these exact names, do not invent):",
    "```cs",
    "Alpha(): void",
    "EvictExpired(long now): int",
    "```",
  ].join("\r\n");
  const crlfOut = mod.orderSurfaceByRelevance(crlfIn, { targetText: "cache.EvictExpired(now)" });
  assert.ok(crlfOut.includes("\r\n"), "CRLF line endings must be preserved");
  assert.strictEqual(
    crlfOut,
    [
      "Members of `Cache` (real signatures, use these exact names, do not invent):",
      "```cs",
      "EvictExpired(long now): int",
      "Alpha(): void",
      "```",
    ].join("\r\n"),
  );

  // Unmatched context returns LF input byte-identical.
  const lfIn = crlfIn.replace(/\r\n/g, "\n");
  assert.strictEqual(mod.orderSurfaceByRelevance(lfIn, { targetText: "" }), lfIn);
});

test("callersCore: multi-root failure on items[1] forces provenZero: false with unverifiedReason", async () => {
  const dir = mkTempDir("c80p2-multiroot-err-");
  const file = path.join(dir, "t.ts");
  fs.writeFileSync(file, "export function foo() { return 1; }\n");
  const uri = pathToFileURL(file).href;

  const out = await mod.callersWithExtractor(
    {
      documentSymbols: async () => [
        {
          name: "foo",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
        },
      ],
      supportsCallHierarchy: () => true,
      prepareCallHierarchy: async () => [
        { name: "foo", kind: 12, uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } }, selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } }, data: "ok" },
        { name: "foo", kind: 12, uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } }, selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } }, data: "fail" },
      ],
      incomingCalls: async (item) => {
        if (item.data === "fail") {
          throw new Error("second root failed");
        }
        return [];
      },
    },
    {
      file,
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "foo" },
      usages: false,
      reach: false,
      maxCallers: 200,
    },
  );
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.provenZero, false);
  assert.match(out.result.unverifiedReason, /second root failed/);
});

// ---------------------------------------------------------------------------
// Loop 3 edge-case & guardrail white-box tests (L2-DO-1 through L2-DO-7)
// ---------------------------------------------------------------------------

test("tsConfigRefs (Loop 3): extends cycle guard, explicit include:[], array precedence, and unrelated shared-ref isolation", () => {
  const root = mkTempDir("c80p2-l3-tsconfig-");
  const writeJson = (rel, obj) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(obj), "utf8");
  };

  // 1. Explicit `"include": []` overrides base `"include": ["src"]` -> stays solution shell.
  writeJson("override/tsconfig.base.json", { include: ["src"] });
  writeJson("override/tsconfig.json", {
    extends: "./tsconfig.base.json",
    files: [],
    include: [],
    references: [{ path: "./pkg" }],
  });
  writeJson("override/pkg/tsconfig.json", { compilerOptions: { composite: true }, include: ["src"] });
  const overrideSpecs = mod.tsProjectSpecsFor(path.join(root, "override"));
  assert.deepStrictEqual(
    overrideSpecs.map((s) => path.relative(path.join(root, "override"), s.configPath || "")),
    [path.join("pkg", "tsconfig.json")],
    "explicit include:[] must override base include and keep root omitted as solution shell",
  );

  // 2. TS 5.0+ array `extends`: later entry wins over earlier entry.
  writeJson("arr/base-src.json", { include: ["src"] });
  writeJson("arr/base-empty.json", { include: [] });
  writeJson("arr/tsconfig.json", {
    extends: ["./base-src", "./base-empty"],
    files: [],
    references: [{ path: "./pkg" }],
  });
  writeJson("arr/pkg/tsconfig.json", { compilerOptions: { composite: true }, include: ["src"] });
  assert.deepStrictEqual(
    mod.tsProjectSpecsFor(path.join(root, "arr")).map((s) => path.relative(path.join(root, "arr"), s.configPath || "")),
    [path.join("pkg", "tsconfig.json")],
    "later extends entry with include:[] must override earlier include:['src']",
  );

  writeJson("arr2/base-src.json", { include: ["src"] });
  writeJson("arr2/base-empty.json", { include: [] });
  writeJson("arr2/tsconfig.json", {
    extends: ["@tsconfig/nonexistent/tsconfig.json", "./base-empty", "./base-src"],
    files: [],
    references: [{ path: "./pkg" }],
  });
  writeJson("arr2/pkg/tsconfig.json", { compilerOptions: { composite: true }, include: ["src"] });
  assert.deepStrictEqual(
    mod.tsProjectSpecsFor(path.join(root, "arr2")).map((s) => path.relative(path.join(root, "arr2"), s.configPath || "")),
    ["tsconfig.json", path.join("pkg", "tsconfig.json")],
    "later extends entry with include:['src'] must override earlier include:[] and keep root active",
  );

  // 3. Cyclic extends (`a -> b -> a`) terminates cleanly without stack overflow.
  writeJson("cyc/a.json", { extends: "./b.json" });
  writeJson("cyc/b.json", { extends: "./a.json" });
  writeJson("cyc/tsconfig.json", { extends: "./a.json", files: [], references: [{ path: "./pkg" }] });
  writeJson("cyc/pkg/tsconfig.json", { compilerOptions: { composite: true }, include: ["src"] });
  assert.deepStrictEqual(
    mod.tsProjectSpecsFor(path.join(root, "cyc")).map((s) => path.relative(path.join(root, "cyc"), s.configPath || "")),
    [path.join("pkg", "tsconfig.json")],
    "cyclic extends must terminate cleanly as solution shell",
  );

  // 4. Shared sibling reference (`../common`) must NOT hijack an unrelated nested package.
  writeJson("shared/common/tsconfig.json", { compilerOptions: { composite: true }, include: ["src"] });
  writeJson("shared/tsconfig.json", { files: [], references: [{ path: "./common" }] });
  writeJson("shared/pkg-b/tsconfig.json", {
    compilerOptions: { composite: true },
    references: [{ path: "../common" }],
    include: ["src"],
  });
  assert.strictEqual(
    mod.tsconfigReferencesLeaf(
      path.join(root, "shared", "tsconfig.json"),
      path.join(root, "shared", "pkg-b", "tsconfig.json"),
    ),
    false,
    "unrelated ancestor referencing shared ../common must never match pkg-b",
  );
});

test("TsLsExtractor (Loop 3): .d.ts declare const rejects unused imports/typeof/args and CJS preserves shadowed-local exclusion & callback attribution", async () => {
  // 1. .d.ts declare const arrow: unused import, typeof, and argument passing must stay provenZero: true;
  //    ns.arrowExport(3) and aliased import call must be reported.
  const dtsRoot = mkTempDir("c80p2-l3-dts-");
  const write = (base, rel, content) => {
    const abs = path.join(base, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  };
  write(dtsRoot, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS", strict: true }, include: ["src", "types"] }));
  write(dtsRoot, "types/lib.d.ts", "export declare const arrowExport: (x: number) => number;\n");
  write(
    dtsRoot,
    "src/unused.ts",
    [
      'import { arrowExport } from "../types/lib";',
      "export type FnType = typeof arrowExport;",
      "export const ref = arrowExport;",
      "function pass(fn: (x: number) => number) { return fn; }",
      "export function nonCall() { return pass(arrowExport); }",
    ].join("\n"),
  );
  const exUnused = await mod.TsLsExtractor.start({ projectRoot: dtsRoot, ts });
  try {
    const dtsUri = pathToFileURL(path.join(dtsRoot, "types", "lib.d.ts")).href;
    const calls = await exUnused.incomingCalls({
      name: "arrowExport",
      kind: 12,
      uri: dtsUri,
      range: { start: { line: 0, character: 21 }, end: { line: 0, character: 32 } },
      selectionRange: { start: { line: 0, character: 21 }, end: { line: 0, character: 32 } },
    });
    assert.deepStrictEqual(calls, [], "unused import, typeof, and argument reference must never count as callers");
  } finally {
    exUnused.dispose();
  }

  write(
    dtsRoot,
    "src/called.ts",
    [
      'import * as ns from "../types/lib";',
      'import { arrowExport as ae } from "../types/lib";',
      "export const viaNs = () => ns.arrowExport(1);",
      "export function viaAlias() { return ae(2); }",
    ].join("\n"),
  );
  const exCalled = await mod.TsLsExtractor.start({ projectRoot: dtsRoot, ts });
  try {
    const dtsUri = pathToFileURL(path.join(dtsRoot, "types", "lib.d.ts")).href;
    const calls = await exCalled.incomingCalls({
      name: "arrowExport",
      kind: 12,
      uri: dtsUri,
      range: { start: { line: 0, character: 21 }, end: { line: 0, character: 32 } },
      selectionRange: { start: { line: 0, character: 21 }, end: { line: 0, character: 32 } },
    });
    const names = calls.map((c) => c.from.name).sort();
    assert.deepStrictEqual(names, ["viaAlias", "viaNs"]);
  } finally {
    exCalled.dispose();
  }

  // 2. CJS: anonymous callback walks up to outer, exports.run = () => attributes to run, shadowed local excluded.
  const cjsRoot = mkTempDir("c80p2-l3-cjs-");
  write(cjsRoot, "lib.js", "function helper(x) { return x + 1; }\nmodule.exports = { helper: helper };\n");
  write(
    cjsRoot,
    "caller.js",
    [
      'const { helper: imported } = require("./lib");',
      "function outer() { return [1].map(() => imported(1)); }",
      "exports.run = () => imported(2);",
      "function shadowed() { function helper(x) { return x; } return helper(3); }",
      "module.exports = { outer, shadowed };",
    ].join("\n"),
  );
  const exCjs = await mod.TsLsExtractor.start({ projectRoot: cjsRoot, ts });
  try {
    const out = await mod.callersWithExtractor(exCjs, {
      file: path.join(cjsRoot, "lib.js"),
      languageId: "javascript",
      projectRoot: cjsRoot,
      workspaceRoot: cjsRoot,
      target: { kind: "symbol", symbolSpec: "helper" },
      usages: false,
      reach: false,
      maxCallers: 50,
    });
    assert.strictEqual(out.status, "ok");
    const names = out.result.callers.map((c) => c.name).sort();
    assert.deepStrictEqual(names, ["outer", "run"], `shadowed local must be excluded; got ${JSON.stringify(names)}`);
  } finally {
    exCjs.dispose();
  }
});

test("addressing (Loop 3): separate same-line functions stay ambiguous; nested resolves outer top-level (session-v88 Amendment 1)", async () => {
  const dir = mkTempDir("c80p2-l3-ambig-");
  const sepFile = path.join(dir, "sep.js");
  const nestedFile = path.join(dir, "nested.js");
  fs.writeFileSync(sepFile, "function helper() {} function helper() {}\n");
  fs.writeFileSync(nestedFile, "function helper() {\n  function helper() {}\n}\n");

  // Fake DocumentSymbol provider with two separate same-line `helper` declarations
  // (plus a same-line nested `function helper() { function helper() {} }` with no `=`).
  const sepFake = {
    documentSymbols: async () => [
      {
        name: "helper",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 20 } },
        selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 15 } },
      },
      {
        name: "helper",
        kind: 12,
        range: { start: { line: 0, character: 21 }, end: { line: 0, character: 41 } },
        selectionRange: { start: { line: 0, character: 30 }, end: { line: 0, character: 36 } },
      },
    ],
  };
  const sepRes = await mod.resolveCallableTarget(
    sepFake,
    sepFile,
    { kind: "symbol", symbolSpec: "helper" },
    "lsp",
    "javascript",
  );
  assert.strictEqual(sepRes.status, "ambiguous", "two separate same-line functions must stay ambiguous");

  const sameLineNestedFile = path.join(dir, "same-line-nested.js");
  fs.writeFileSync(sameLineNestedFile, "function helper() { function helper() {} }\n");
  const sameLineNestedFake = {
    documentSymbols: async () => [
      {
        name: "helper",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 42 } },
        selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 15 } },
        children: [
          {
            name: "helper",
            kind: 12,
            range: { start: { line: 0, character: 20 }, end: { line: 0, character: 40 } },
            selectionRange: { start: { line: 0, character: 29 }, end: { line: 0, character: 35 } },
          },
        ],
      },
    ],
  };
  const sameLineNestedRes = await mod.resolveCallableTarget(
    sameLineNestedFake,
    sameLineNestedFile,
    { kind: "symbol", symbolSpec: "helper" },
    "lsp",
    "javascript",
  );
  assert.strictEqual(sameLineNestedRes.status, "ok", "outer top-level helper must win over nested inner helper");
  assert.strictEqual(sameLineNestedRes.target.defLine, 1);

  const ex = await mod.TsLsExtractor.start({ projectRoot: dir, ts });
  try {
    const nestedRes = await mod.resolveCallableTarget(
      ex,
      nestedFile,
      { kind: "symbol", symbolSpec: "helper" },
      "lsp",
      "javascript",
    );
    assert.strictEqual(nestedRes.status, "ok", "outer top-level helper must win over multi-line nested inner helper");
    assert.strictEqual(nestedRes.target.defLine, 1);
  } finally {
    ex.dispose();
  }
});

test("DiskSync + ProjectPool (Loop 3): known Go dir cap avoids restart & bogus deletes, and locks map stays continuous across waitReady(0) eviction", async () => {
  // 1. Known Go dir exceeding MAX_WATCHED_FILES: no restart, emits type=1 for new file, zero bogus type=3, real delete emits type=3.
  const ws = mkTempDir("c80p2-l3-gocap-");
  fs.writeFileSync(path.join(ws, "root_existing.go"), "package root\n");
  fs.mkdirSync(path.join(ws, "a"));
  fs.mkdirSync(path.join(ws, "z"));
  for (let i = 0; i < 2501; i++) {
    fs.writeFileSync(path.join(ws, "a", `f${String(i).padStart(4, "0")}.go`), "package a\n");
    fs.writeFileSync(path.join(ws, "z", `f${String(i).padStart(4, "0")}.go`), "package z\n");
  }
  const notified = [];
  let startCalls = 0;
  const pool = new mod.ProjectPool();
  pool.start = async () => {
    startCalls += 1;
    return {
      languageId: "go",
      projectRoot: ws,
      healthy: () => true,
      trackedUris: async () => [],
      ensureOpen: async () => {},
      applyEdit: async () => {},
      closeDocument: async () => {},
      notifyWatchedFiles: async (changes) => notified.push(...changes),
      documentSymbols: async () => [],
      resolveType: async () => undefined,
      dispose: async () => {},
    };
  };
  try {
    const disk = new mod.DiskSync(pool);
    disk.prime(ws, "go");
    const added = path.join(ws, "root_added.go");
    fs.writeFileSync(added, "package root\n");
    await disk.sync(ws, "go", []);
    assert.strictEqual(startCalls, 1, "new file in already-known Go dir must NOT restart pool");
    assert.deepStrictEqual(notified, [{ uri: pathToFileURL(added).href, type: 1 }]);

    // Genuine deletion emits type=3 for the deleted file and zero bogus deletes.
    notified.length = 0;
    fs.unlinkSync(added);
    await disk.sync(ws, "go", []);
    assert.strictEqual(startCalls, 1, "deleting a file in known Go dir must NOT restart pool");
    assert.deepStrictEqual(
      notified.filter((c) => c.type === 3),
      [{ uri: pathToFileURL(added).href, type: 3 }],
    );
  } finally {
    await pool.dispose();
  }

  // 2. ProjectPool status() drops errored entry on waitReady(0) while keeping RWLock continuous.
  const pool2 = new mod.ProjectPool();
  let failReady;
  let releaseWrite;
  let writeDone = false;
  let readSawWriteDone = false;
  pool2.start = async () => ({
    languageId: "go",
    projectRoot: "/tmp/l3-lock-cont",
    healthy: () => true,
    whenReady: () =>
      failReady === undefined
        ? new Promise((_, reject) => {
            failReady = () => reject(new Error("boom"));
          })
        : Promise.resolve(),
    trackedUris: async () => [],
    ensureOpen: async () => {},
    applyEdit: async () => {},
    closeDocument: async () => {},
    documentSymbols: async () => [],
    resolveType: async () => undefined,
    dispose: async () => {},
  });
  try {
    const w = pool2.withWrite("/tmp/l3-lock-cont", "go", async () => {
      await new Promise((r) => {
        releaseWrite = r;
      });
      writeDone = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    failReady();
    await new Promise((r) => setTimeout(r, 15));
    await assert.rejects(() => pool2.waitReady("/tmp/l3-lock-cont", "go", 0), /boom/);
    assert.deepStrictEqual(await pool2.status(), [], "waitReady(0) eviction must keep status() free of ghost warming entries");
    const r = pool2.withRead("/tmp/l3-lock-cont", "go", async () => {
      readSawWriteDone = writeDone;
    });
    await new Promise((r2) => setTimeout(r2, 15));
    releaseWrite();
    await Promise.all([w, r]);
    assert.strictEqual(readSawWriteDone, true, "withRead must wait for active withWrite across waitReady(0) entry eviction");
  } finally {
    await pool2.dispose();
  }
});

test("criticizeSlice + callersCore (Loop 3): TS single-line/union return types, truncated field refusal, and clean truncation unverifiedReason", async () => {
  const tsLang = mod.criticizeLangFor("typescript");
  const rows = [
    {
      row: "single-line block with no return type",
      lines: ["export function f(x: number) { return { a: helper(x) }; }"],
      mustInclude: ["helper"],
      mustExclude: ["ReturnBox"],
    },
    {
      row: "single-line block with named return type",
      lines: ["export function f(x: number): ReturnBox { return { val: helper(x) }; }"],
      mustInclude: ["helper"],
      mustExclude: ["ReturnBox"],
    },
    {
      row: "single-line block with union inline object return type",
      lines: ["export function f(x: number): { box: ReturnBox } | null { return { box: { val: helper(x) } }; }"],
      mustInclude: ["helper"],
      mustExclude: ["ReturnBox"],
    },
    {
      row: "single-line method returning function type",
      lines: ["  make(x: number): (y: number) => ReturnBox { return (y) => helper(x + y); }"],
      mustInclude: ["helper"],
      mustExclude: ["ReturnBox"],
    },
  ];
  for (const r of rows) {
    const fn = mod.sliceFunction(r.lines, 1, r.lines.length, "f", tsLang);
    assert.ok(fn !== undefined, `row [${r.row}] must slice cleanly`);
    const names = mod.reachQueries(fn, tsLang).map((q) => q.name);
    for (const inc of r.mustInclude) {
      assert.ok(names.includes(inc), `row [${r.row}]: missing '${inc}' in ${JSON.stringify(names)}`);
    }
    for (const exc of r.mustExclude) {
      assert.ok(!names.includes(exc), `row [${r.row}]: leaked '${exc}' into ${JSON.stringify(names)}`);
    }
  }
  assert.strictEqual(
    mod.sliceFunction(["  public trunc: (x: number) => number"], 1, 1, "trunc", tsLang),
    undefined,
    "truncated typed class field without initializer must refuse",
  );

  // callersCore: truncated=true with callers.length > 0 and unmappedCount === 0 keeps unverifiedReason undefined.
  const dir = mkTempDir("c80p2-l3-trunc-");
  const file = path.join(dir, "a.ts");
  fs.writeFileSync(file, "export function t() {}\nexport function c1() { t(); }\nexport function c2() { t(); }\n");
  const uri = pathToFileURL(file).href;
  const out = await mod.callersWithExtractor(
    {
      documentSymbols: async () => [
        { name: "t", kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 22 } }, selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 17 } } },
      ],
      supportsCallHierarchy: () => true,
      prepareCallHierarchy: async () => [
        { name: "t", kind: 12, uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 22 } }, selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 17 } } },
      ],
      incomingCalls: async () => [
        { from: { name: "c1", kind: 12, uri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 29 } }, selectionRange: { start: { line: 1, character: 16 }, end: { line: 1, character: 18 } } }, fromRanges: [{ start: { line: 1, character: 23 }, end: { line: 1, character: 24 } }] },
        { from: { name: "c2", kind: 12, uri, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 29 } }, selectionRange: { start: { line: 2, character: 16 }, end: { line: 2, character: 18 } } }, fromRanges: [{ start: { line: 2, character: 23 }, end: { line: 2, character: 24 } }] },
      ],
    },
    {
      file,
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "t" },
      usages: false,
      reach: false,
      maxCallers: 1,
    },
  );
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.truncated, true);
  assert.strictEqual(out.result.callers.length, 1);
  assert.strictEqual(out.result.unverifiedReason, undefined, "clean truncation with unmappedCount=0 must leave unverifiedReason undefined");
});
