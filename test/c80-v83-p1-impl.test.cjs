"use strict";

// White-box unit tests for session-v83 Phase 1:
//   1. Frontier-default lift on `c80 shape` (DEFAULT_SHAPE_BUDGET = 4000, B_MAX=48, N_MAX=48)
//   2. General symbol classification & addressing (`resolveAnySymbolTarget` + helpers)
//   3. `outlineCore.ts` (`outlineWithExtractor`, signatures, docs, __all__, Rust impls, Go receivers, budgets)
//   4. `bodyCore.ts` (`bodyWithExtractor`, `computeSymbolBodySpan`, --no-doc, --max-lines, bodyless fallback)
//   5. CLI formatters, batch outcome builders, and pre-daemon validation (`commands/outline.ts`, `commands/body.ts`)
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v83-p1-impl",
  [
    'export { contextBoundsFor } from "../src/core/budgetProfile";',
    'export { DEFAULT_SHAPE_BUDGET, shapeWithExtractor } from "../src/cli/shapeCore";',
    'export { effectiveRangeEndLine0, effectiveRangeStartLine0, isAnonymousSymbolName, isImportDeclarationLine, isImportOrReexportNode, mapOutlineSymbolKind, resolveAnySymbolTarget, resolveCallableTarget, stripLeadingRustAttributes, stripLeadingTsDecorators } from "../src/cli/addressing";',
    'export { DEFAULT_OUTLINE_BUDGET, DEFAULT_OUTLINE_DEPTH, extractAttachedDocSummary, extractCompactSignature, extractPythonDunderAll, extractTsExplicitExports, outlineWithExtractor, renderOutlineSymbolLines } from "../src/cli/outlineCore";',
    'export { DEFAULT_BODY_MAX_LINES, bodyWithExtractor, computeSymbolBodySpan } from "../src/cli/bodyCore";',
    'export { buildBatchOutlineOutcome, formatOutlineText, runOutline } from "../src/cli/commands/outline";',
    'export { buildBatchBodyOutcome, formatBodyText, runBody } from "../src/cli/commands/body";',
  ].join("\n") + "\n",
);

const tmpDirs = [];

function mkTmpFile(relName, content) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c83-p1-unit-")));
  tmpDirs.push(dir);
  const full = path.join(dir, relName);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return { dir, file: full, uri: pathToFileURL(full).href };
}

function mkRange(startLine, startChar, endLine, endChar) {
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function sym(name, kind, startLine, endLine, opts = {}) {
  const defLine = opts.defLine ?? startLine;
  const selChar = opts.selChar ?? 0;
  return {
    name,
    kind,
    range: mkRange(startLine, opts.startChar ?? 0, endLine, opts.endChar ?? 1),
    selectionRange: mkRange(defLine, selChar, defLine, selChar + name.length),
    children: opts.children ?? [],
  };
}

test.after(() => {
  cleanup();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ===========================================================================
// 1. Frontier-default lift on `c80 shape`
// ===========================================================================

test("DEFAULT_SHAPE_BUDGET tracks frontier profile and shapeWithExtractor resolves 10 nested types without local-30B truncation", async () => {
  const frontier = mod.contextBoundsFor("frontier");
  assert.strictEqual(mod.DEFAULT_SHAPE_BUDGET, frontier.surfaceBudgetTok);
  assert.strictEqual(mod.DEFAULT_SHAPE_BUDGET, 4000);

  const lines = [];
  const nestedCount = 10;
  const lineByType = new Map();
  for (let i = 1; i <= nestedCount; i++) {
    lineByType.set(`Child${i}`, lines.length);
    lines.push(
      `export interface Child${i} {`,
      `  c${i}Key: string;`,
      `  c${i}Count: number;`,
      `}`,
      "",
    );
  }
  lineByType.set("WideParent", lines.length);
  lines.push("export interface WideParent {");
  for (let i = 1; i <= nestedCount; i++) {
    lines.push(`  f${i}: Child${i};`);
  }
  lines.push("}", "");

  const { dir, file, uri } = mkTmpFile("wide.ts", lines.join("\n"));

  const fakeExtractor = {
    completeMembers: async () => [],
    hoverSurface: async (cursor) => {
      for (const [name, line] of lineByType.entries()) {
        if (cursor.line === line) {
          return { signature: `interface ${name}` };
        }
      }
      return undefined;
    },
    example: async () => undefined,
    definition: async (cursor) => {
      const text = lines[cursor.line] ?? "";
      const m = /\b(WideParent|Child\d+)\b/.exec(text);
      if (m !== null && lineByType.has(m[1])) {
        const defLine = lineByType.get(m[1]);
        return {
          uri,
          range: { startLine: defLine, startCharacter: 17, endLine: defLine, endCharacter: 17 + m[1].length },
        };
      }
      return undefined;
    },
    qualifyImport: async () => undefined,
    membersOfType: async (cursor) => {
      if (cursor.line === lineByType.get("WideParent")) {
        return Array.from({ length: nestedCount }, (_, idx) => ({
          name: `f${idx + 1}`,
          kind: "field",
          signature: `f${idx + 1}: Child${idx + 1}`,
        }));
      }
      for (let i = 1; i <= nestedCount; i++) {
        if (cursor.line === lineByType.get(`Child${i}`)) {
          return [
            { name: `c${i}Key`, kind: "field", signature: `c${i}Key: string` },
            { name: `c${i}Count`, kind: "field", signature: `c${i}Count: number` },
          ];
        }
      }
      return [];
    },
  };

  const rootCursor = { uri, line: lineByType.get("WideParent"), character: 17 };
  const full = await mod.shapeWithExtractor(
    fakeExtractor,
    "typescript",
    { typeName: "WideParent", languageId: "typescript", targetFile: file, budget: mod.DEFAULT_SHAPE_BUDGET, projectRoot: dir },
    async () => ({ status: "ok", cursor: rootCursor }),
  );
  assert.strictEqual(full.status, "ok");
  assert.strictEqual(full.shape.defs.length, nestedCount + 1);
  assert.deepStrictEqual(full.shape.dropped, []);
  assert.deepStrictEqual(full.shape.droppedBy, []);
  for (let i = 1; i <= nestedCount; i++) {
    assert.ok(full.shape.defs.some((d) => d.name === `Child${i}`), `missing Child${i}`);
  }

  const tight = await mod.shapeWithExtractor(
    fakeExtractor,
    "typescript",
    { typeName: "WideParent", languageId: "typescript", targetFile: file, budget: 20, projectRoot: dir },
    async () => ({ status: "ok", cursor: rootCursor }),
  );
  assert.strictEqual(tight.status, "ok");
  assert.ok(tight.shape.dropped.length > 0);
  assert.ok(tight.shape.droppedBy.some((d) => d.cause === "budget"));
});

// ===========================================================================
// 2. General symbol classification & `resolveAnySymbolTarget`
// ===========================================================================

test("effectiveRangeEndLine0, isAnonymousSymbolName, and isImportDeclarationLine handle boundary cases", () => {
  assert.strictEqual(mod.effectiveRangeEndLine0(mkRange(2, 0, 5, 0)), 4);
  assert.strictEqual(mod.effectiveRangeEndLine0(mkRange(2, 0, 5, 1)), 5);
  assert.strictEqual(mod.effectiveRangeEndLine0(mkRange(2, 0, 2, 0)), 2);

  for (const anon of ["", "   ", "<function>", "<callback>", "(anonymous)", "values.map() callback"]) {
    assert.strictEqual(mod.isAnonymousSymbolName(anon), true, `expected anonymous: ${JSON.stringify(anon)}`);
  }
  for (const real of ["computeDiscount", "(*Store).Put", "impl Ledger", "__init__"]) {
    assert.strictEqual(mod.isAnonymousSymbolName(real), false, `expected real symbol: ${JSON.stringify(real)}`);
  }

  assert.strictEqual(mod.isImportDeclarationLine('import { foo } from "./bar";', "typescript"), true);
  assert.strictEqual(mod.isImportDeclarationLine("export function importData() {}", "typescript"), false);
  assert.strictEqual(mod.isImportDeclarationLine("from typing import Callable", "python"), true);
  assert.strictEqual(mod.isImportDeclarationLine("pub use crate::foo::Bar;", "rust"), true);
  assert.strictEqual(mod.isImportDeclarationLine('import "fmt"', "go"), true);
});

test("mapOutlineSymbolKind maps LSP kinds accurately across Rust, Go, TS, and Python", () => {
  const rows = [
    { name: "Rust impl (Object=19)", lspKind: 19, rawName: "impl Ledger", bareName: "impl Ledger", line: "impl Ledger {", languageId: "rust", want: "impl" },
    { name: "Rust trait (Interface=11)", lspKind: 11, rawName: "Storage", bareName: "Storage", line: "pub trait Storage {", languageId: "rust", want: "trait" },
    { name: "Rust impl method (Function=12 under impl)", lspKind: 12, rawName: "new", bareName: "new", line: "    pub fn new() -> Self {", languageId: "rust", parentKind: "impl", want: "method" },
    { name: "Rust const fn is function not constant", lspKind: 12, rawName: "size", bareName: "size", line: "pub const fn size() -> usize {", languageId: "rust", want: "function" },
    { name: "Go struct", lspKind: 23, rawName: "Store", bareName: "Store", line: "type Store struct {", languageId: "go", want: "struct" },
    { name: "Go named scalar type (Class=5)", lspKind: 5, rawName: "Mode", bareName: "Mode", line: "type Mode int", languageId: "go", want: "type" },
    { name: "Go receiver method", lspKind: 6, rawName: "(*Store).Put", bareName: "Put", line: "func (s *Store) Put() {}", languageId: "go", want: "method" },
    { name: "TS arrow const -> function", lspKind: 14, rawName: "calc", bareName: "calc", line: "export const calc = (x: number): number => x + 1;", languageId: "typescript", want: "function" },
    { name: "TS plain const -> constant", lspKind: 14, rawName: "LIMIT", bareName: "LIMIT", line: "export const LIMIT = 42;", languageId: "typescript", want: "constant" },
    { name: "TS type alias", lspKind: 26, rawName: "Id", bareName: "Id", line: "export type Id = string;", languageId: "typescript", want: "type" },
    { name: "Python __init__ -> constructor", lspKind: 6, rawName: "__init__", bareName: "__init__", line: "    def __init__(self):", languageId: "python", parentKind: "class", want: "constructor" },
    { name: "Python ALL_CAPS var -> constant", lspKind: 13, rawName: "DEFAULT_TAX", bareName: "DEFAULT_TAX", line: "DEFAULT_TAX = 0.08", languageId: "python", want: "constant" },
  ];
  for (const row of rows) {
    const got = mod.mapOutlineSymbolKind({
      lspKind: row.lspKind,
      kindScheme: "lsp",
      rawName: row.rawName,
      bareName: row.bareName,
      lines: [row.line],
      defLine0: 0,
      rangeStartLine0: 0,
      rangeEndLine0: 0,
      languageId: row.languageId,
      parentKind: row.parentKind,
    });
    assert.strictEqual(got, row.want, `row ${row.name}: expected ${row.want}, got ${got}`);
  }
});

test("resolveAnySymbolTarget disambiguates Rust struct vs impl, primary trait vs impl Trait, TS local shadow, and CJS duplicates", async () => {
  // Rust: struct Foo + impl Foo + trait Storage + impl Storage for Foo
  const rsSrc = [
    "pub struct Foo {",
    "    pub x: i32,",
    "}",
    "pub trait Storage {",
    "    fn capacity(&self) -> usize;",
    "}",
    "impl Foo {",
    "    pub fn run(&self) -> i32 { self.x }",
    "}",
    "impl Storage for Foo {",
    "    fn capacity(&self) -> usize { 1 }",
    "}",
  ].join("\n") + "\n";
  const rs = mkTmpFile("lib.rs", rsSrc);
  const rsEx = {
    documentSymbols: async () => [
      sym("Foo", 23, 0, 2, { selChar: 11 }),
      sym("Storage", 11, 3, 5, { selChar: 10, children: [sym("capacity", 6, 4, 4, { selChar: 7 })] }),
      // Even if an LSP node names an impl block bare "Foo" with kind=19, struct Foo must win!
      sym("Foo", 19, 6, 8, { selChar: 5, children: [sym("run", 6, 7, 7, { selChar: 11 })] }),
      sym("impl Storage for Foo", 19, 9, 11, { selChar: 17, children: [sym("capacity", 6, 10, 10, { selChar: 7 })] }),
    ],
  };

  const bareFoo = await mod.resolveAnySymbolTarget(rsEx, rs.file, { kind: "symbol", symbolSpec: "Foo" }, "lsp", "rust");
  assert.strictEqual(bareFoo.status, "ok");
  assert.strictEqual(bareFoo.target.kind, "struct");
  assert.strictEqual(bareFoo.target.defLine, 1);

  const fooRun = await mod.resolveAnySymbolTarget(rsEx, rs.file, { kind: "symbol", symbolSpec: "Foo::run" }, "lsp", "rust");
  assert.strictEqual(fooRun.status, "ok");
  assert.strictEqual(fooRun.target.kind, "method");
  assert.strictEqual(fooRun.target.defLine, 8);

  // Storage::capacity prefers primary container `trait Storage` over secondary alias `impl Storage for Foo`.
  const storageCap = await mod.resolveAnySymbolTarget(rsEx, rs.file, { kind: "symbol", symbolSpec: "Storage::capacity" }, "lsp", "rust");
  assert.strictEqual(storageCap.status, "ok");
  assert.strictEqual(storageCap.target.defLine, 5);

  const fooCap = await mod.resolveAnySymbolTarget(rsEx, rs.file, { kind: "symbol", symbolSpec: "Foo::capacity" }, "lsp", "rust");
  assert.strictEqual(fooCap.status, "ok");
  assert.strictEqual(fooCap.target.defLine, 11);

  // TS: top-level const shadowed locally + exports.fn = function fn() collapse + genuine collision
  const tsSrc = [
    "export const MAX = 3;",
    "function helper() {",
    "  const MAX = 99;",
    "  return MAX;",
    "}",
    "exports.dup = function dup() { return 1; };",
    "export class A { go() { return 1; } }",
    "export class B { go() { return 2; } }",
  ].join("\n") + "\n";
  const tsFile = mkTmpFile("sample.ts", tsSrc);
  const tsEx = {
    documentSymbols: async () => [
      sym("MAX", 14, 0, 0, { selChar: 13 }),
      sym("helper", 12, 1, 4, { selChar: 9, children: [sym("MAX", 14, 2, 2, { selChar: 8 })] }),
      sym("exports.dup", 13, 5, 5, {
        selChar: 8,
        endChar: 43,
        children: [sym("dup", 12, 5, 5, { startChar: 14, selChar: 23, endChar: 42 })],
      }),
      sym("A", 5, 6, 6, { selChar: 13, children: [sym("go", 6, 6, 6, { selChar: 17 })] }),
      sym("B", 5, 7, 7, { selChar: 13, children: [sym("go", 6, 7, 7, { selChar: 17 })] }),
    ],
  };

  const maxRes = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "symbol", symbolSpec: "MAX" }, "lsp", "typescript");
  assert.strictEqual(maxRes.status, "ok");
  assert.strictEqual(maxRes.target.defLine, 1);

  const dupRes = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "symbol", symbolSpec: "dup" }, "lsp", "typescript");
  assert.strictEqual(dupRes.status, "ok");
  assert.strictEqual(dupRes.target.defLine, 6);

  const ambigRes = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "symbol", symbolSpec: "go" }, "lsp", "typescript");
  assert.strictEqual(ambigRes.status, "ambiguous");
  assert.strictEqual(ambigRes.candidates.length, 2);

  // :line inside helper body ignores local `const MAX = 99` and returns enclosing `helper`.
  const lineRes = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 3 }, "lsp", "typescript");
  assert.strictEqual(lineRes.status, "ok");
  assert.strictEqual(lineRes.target.symbol, "helper");
  assert.strictEqual(lineRes.target.defLine, 2);

  const oobRes = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 999 }, "lsp", "typescript");
  assert.strictEqual(oobRes.status, "not-found");
});

// ===========================================================================
// 3. `outlineCore.ts` helpers & `outlineWithExtractor`
// ===========================================================================

test("extractCompactSignature strips bodies across Rust, Go, TS, and Python", () => {
  const rows = [
    {
      name: "Rust multi-line fn with where clause",
      lines: ["pub fn transform<T>(x: T) -> T", "where", "    T: Clone,", "{", '    let s = "SECRET";', "    x", "}"],
      defLine0: 0,
      endLine0: 6,
      kind: "function",
      languageId: "rust",
      want: "pub fn transform<T>(x: T) -> T where T: Clone,",
    },
    {
      name: "Go func returning interface{}",
      lines: ["func Wrap(v int) interface{} {", '    return "SECRET"', "}"],
      defLine0: 0,
      endLine0: 2,
      kind: "function",
      languageId: "go",
      want: "func Wrap(v int) interface{}",
    },
    {
      name: "TS arrow fn with function-typed annotation before =",
      lines: ["export const fn: (a: number) => number = (x: number): number => {", '  return x + "SECRET".length;', "};"],
      defLine0: 0,
      endLine0: 2,
      kind: "function",
      languageId: "typescript",
      want: "export const fn: (a: number) => number = (x: number): number =>",
    },
    {
      name: "TS method with inline object return type",
      lines: ["create(id: string): { ok: boolean } {", '  return { ok: true }; // SECRET', "}"],
      defLine0: 0,
      endLine0: 2,
      kind: "method",
      languageId: "typescript",
      want: "create(id: string): { ok: boolean }",
    },
    {
      name: "Python one-line def strips body after colon",
      lines: ['def quick(x: int) -> str: return "SECRET"'],
      defLine0: 0,
      endLine0: 0,
      kind: "function",
      languageId: "python",
      want: "def quick(x: int) -> str:",
    },
    {
      name: "Python multi-line def collapses cleanly",
      lines: ["def build(", "    a: int, # arg a", "    b: str,", ") -> bool:", "    return True"],
      defLine0: 0,
      endLine0: 4,
      kind: "function",
      languageId: "python",
      want: "def build(a: int, b: str,) -> bool:",
    },
  ];
  for (const row of rows) {
    const sig = mod.extractCompactSignature(row.lines, row.defLine0, row.endLine0, row.kind, row.languageId, "fallback");
    assert.strictEqual(sig, row.want, `row ${row.name}`);
    assert.ok(!sig.includes("SECRET"), `row ${row.name} leaked body`);
  }
});

test("extractAttachedDocSummary handles Rust multi-line derive, Go directives, long JSDoc truncation, and Python docstrings", () => {
  const rsLines = [
    "//// Not a doc comment",
    "/// First Rust doc line.",
    "/// Second Rust doc line.",
    "#[derive(",
    "    Debug,",
    "    Clone,",
    ")]",
    "pub enum Event {",
    "    A,",
    "}",
  ];
  assert.strictEqual(mod.extractAttachedDocSummary(rsLines, 7, 9, "rust"), "First Rust doc line.");

  const goLines = [
    "//go:generate mockgen",
    "// Store holds entries.",
    "// Extra paragraph.",
    "type Store struct {}",
  ];
  assert.strictEqual(mod.extractAttachedDocSummary(goLines, 3, 3, "go"), "Store holds entries.");

  const longLine = "A".repeat(300);
  const tsLines = [`/** ${longLine} */`, "export function f() {}"];
  const tsDoc = mod.extractAttachedDocSummary(tsLines, 1, 1, "typescript");
  assert.ok(tsDoc !== undefined && tsDoc.length === 240 && tsDoc.endsWith("..."));

  const pyMulti = [
    "class Order:",
    '    """',
    "    Summary on second line.",
    "",
    "    Ignored detail.",
    '    """',
    "    pass",
  ];
  assert.strictEqual(mod.extractAttachedDocSummary(pyMulti, 0, 6, "python"), "Summary on second line.");

  const pyComment = [
    "# type: ignore",
    "# Fallback hash comment.",
    "@traced",
    "def ship():",
    "    return 1",
  ];
  assert.strictEqual(mod.extractAttachedDocSummary(pyComment, 3, 4, "python"), "Fallback hash comment.");
});

test("extractPythonDunderAll and extractTsExplicitExports parse module export lists accurately", () => {
  const pyLines = [
    "__all__ = (",
    '    "PublicFn",  # exported',
    "    'PublicClass',",
    ")",
  ];
  const all = mod.extractPythonDunderAll(pyLines);
  assert.deepStrictEqual([...all].sort(), ["PublicClass", "PublicFn"]);
  assert.strictEqual(mod.extractPythonDunderAll(["def f(): pass"]), undefined);

  const tsLines = [
    "function helper() {}",
    "class Engine {}",
    'export { other } from "./other";',
    "export { helper as renamed, type Foo };",
    "export default Engine;",
  ];
  const tsExp = mod.extractTsExplicitExports(tsLines);
  assert.strictEqual(tsExp.has("helper"), true);
  assert.strictEqual(tsExp.has("Foo"), true);
  assert.strictEqual(tsExp.has("Engine"), true);
  assert.strictEqual(tsExp.has("other"), false);
});

test("outlineWithExtractor preserves Rust impl visibility at --exported --depth 1, respects Python __all__, and enforces --budget", async () => {
  // Rust: inherent impl with pub fn + private impl + trait impl
  const rsSrc = [
    "pub struct Bag {}",
    "impl Bag {",
    "    pub fn push(&mut self) {}",
    "    fn secret(&self) {}",
    "}",
    "struct Hidden {}",
    "impl Hidden {",
    "    fn hidden_op(&self) {}",
    "}",
    "impl Clone for Bag {",
    "    fn clone(&self) -> Self { Bag {} }",
    "}",
  ].join("\n") + "\n";
  const rs = mkTmpFile("bag.rs", rsSrc);
  const rsEx = {
    documentSymbols: async () => [
      sym("Bag", 23, 0, 0, { selChar: 11 }),
      sym("impl Bag", 19, 1, 4, {
        selChar: 5,
        children: [
          sym("push", 6, 2, 2, { selChar: 11 }),
          sym("secret", 6, 3, 3, { selChar: 7 }),
        ],
      }),
      sym("Hidden", 23, 5, 5, { selChar: 7 }),
      sym("impl Hidden", 19, 6, 8, {
        selChar: 5,
        children: [sym("hidden_op", 6, 7, 7, { selChar: 7 })],
      }),
      sym("impl Clone for Bag", 19, 9, 11, {
        selChar: 15,
        children: [sym("clone", 6, 10, 10, { selChar: 7 })],
      }),
    ],
  };

  // --exported --depth 1 MUST keep `impl Bag` and `impl Clone for Bag` while dropping `impl Hidden`
  const expD1 = await mod.outlineWithExtractor(rsEx, {
    file: rs.file,
    languageId: "rust",
    exportedOnly: true,
    depth: 1,
    budget: 0,
  });
  assert.strictEqual(expD1.status, "ok");
  assert.deepStrictEqual(
    expD1.result.symbols.map((s) => s.qualifiedName),
    ["Bag", "impl Bag", "impl Clone for Bag"],
  );
  for (const s of expD1.result.symbols) {
    assert.strictEqual(s.children, undefined);
  }

  // --exported --depth 2 keeps Bag::push and Bag::clone, drops Bag::secret
  const expD2 = await mod.outlineWithExtractor(rsEx, {
    file: rs.file,
    languageId: "rust",
    exportedOnly: true,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(expD2.status, "ok");
  const implBag = expD2.result.symbols.find((s) => s.qualifiedName === "impl Bag");
  assert.deepStrictEqual(implBag.children.map((c) => c.qualifiedName), ["Bag::push"]);
  const implClone = expD2.result.symbols.find((s) => s.qualifiedName === "impl Clone for Bag");
  assert.deepStrictEqual(implClone.children.map((c) => c.qualifiedName), ["Bag::clone"]);

  // Python __all__ overrides underscore default
  const pySrc = [
    '__all__ = ["_chosen"]',
    "def _chosen():",
    "    return 1",
    "def unexported_public_name():",
    "    return 2",
  ].join("\n") + "\n";
  const py = mkTmpFile("dunder.py", pySrc);
  const pyEx = {
    documentSymbols: async () => [
      sym("_chosen", 12, 1, 2, { selChar: 4 }),
      sym("unexported_public_name", 12, 3, 4, { selChar: 4 }),
    ],
  };
  const pyOut = await mod.outlineWithExtractor(pyEx, {
    file: py.file,
    languageId: "python",
    exportedOnly: true,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(pyOut.status, "ok");
  assert.deepStrictEqual(pyOut.result.symbols.map((s) => s.qualifiedName), ["_chosen"]);

  // Tiny budget drops cleanly without splitting symbols and reports exact omittedCount
  const budgetTiny = await mod.outlineWithExtractor(rsEx, {
    file: rs.file,
    languageId: "rust",
    exportedOnly: false,
    depth: 2,
    budget: 1,
  });
  assert.strictEqual(budgetTiny.status, "ok");
  assert.strictEqual(budgetTiny.result.truncated, true);
  assert.strictEqual(budgetTiny.result.symbols.length, 0);
  assert.strictEqual(budgetTiny.result.omittedCount, 5);
});

// ===========================================================================
// 4. `bodyCore.ts` (`computeSymbolBodySpan` & `bodyWithExtractor`)
// ===========================================================================

test("computeSymbolBodySpan handles Rust multi-line derives, Python indent guard, bodyless trait methods, --no-doc, and --max-lines", () => {
  const rsLines = [
    "/// Event doc.",
    "#[derive(",
    "    Debug,",
    "    Clone,",
    ")]",
    "pub enum Event {",
    "    A,",
    "    B,",
    "}",
  ];
  const rsFull = mod.computeSymbolBodySpan(rsLines, {
    symbol: "Event",
    defLine: 6,
    rangeStartLine: 6,
    rangeEndLine: 9,
    isCallable: false,
    languageId: "rust",
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(rsFull.startLine, 1);
  assert.strictEqual(rsFull.endLine, 9);
  assert.strictEqual(rsFull.totalSymbolLines, 9);
  assert.strictEqual(rsFull.truncated, false);

  const rsNoDoc = mod.computeSymbolBodySpan(rsLines, {
    symbol: "Event",
    defLine: 6,
    rangeStartLine: 6,
    rangeEndLine: 9,
    isCallable: false,
    languageId: "rust",
    noDoc: true,
    maxLines: 0,
  });
  assert.strictEqual(rsNoDoc.startLine, 2);
  assert.strictEqual(rsNoDoc.endLine, 9);
  assert.ok(!rsNoDoc.body.includes("/// Event doc."));
  assert.ok(rsNoDoc.body.startsWith("#[derive("));

  const rsTrunc = mod.computeSymbolBodySpan(rsLines, {
    symbol: "Event",
    defLine: 6,
    rangeStartLine: 6,
    rangeEndLine: 9,
    isCallable: false,
    languageId: "rust",
    noDoc: false,
    maxLines: 4,
  });
  assert.strictEqual(rsTrunc.truncated, true);
  assert.strictEqual(rsTrunc.startLine, 1);
  assert.strictEqual(rsTrunc.endLine, 4);
  assert.strictEqual(rsTrunc.totalSymbolLines, 9);
  assert.strictEqual(rsTrunc.body.split("\n").length, 4);

  // Python deeper-indented trailing comment from previous function must NEVER attach to next def
  const pyLines = [
    "def prev():",
    "    return 1",
    "    # trailing comment inside prev",
    "def next_fn():",
    "    return 2",
  ];
  const pyNext = mod.computeSymbolBodySpan(pyLines, {
    symbol: "next_fn",
    defLine: 4,
    rangeStartLine: 4,
    rangeEndLine: 5,
    isCallable: true,
    languageId: "python",
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(pyNext.startLine, 4);
  assert.strictEqual(pyNext.endLine, 5);
  assert.ok(!pyNext.body.includes("trailing comment"));

  // Bodyless Rust trait signature falls back cleanly when sliceFunction returns undefined
  const traitLines = [
    "pub trait Storage {",
    "    /// Capacity in bytes.",
    "    fn capacity(&self) -> usize;",
    "}",
  ];
  const cap = mod.computeSymbolBodySpan(traitLines, {
    symbol: "Storage::capacity",
    defLine: 3,
    rangeStartLine: 3,
    rangeEndLine: 3,
    isCallable: true,
    languageId: "rust",
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(cap.startLine, 2);
  assert.strictEqual(cap.endLine, 3);
  assert.strictEqual(cap.body, "    /// Capacity in bytes.\n    fn capacity(&self) -> usize;");
});

test("bodyWithExtractor resolves Go receiver method and returns not-found for missing symbol", async () => {
  const goSrc = [
    "package p",
    "",
    "// Put saves a value.",
    "func (s *Store) Put(k string) {",
    "    _ = k",
    "}",
  ].join("\n") + "\n";
  const goFile = mkTmpFile("store.go", goSrc);
  const goEx = {
    documentSymbols: async () => [sym("(*Store).Put", 6, 3, 5, { selChar: 16 })],
  };

  const ok = await mod.bodyWithExtractor(goEx, {
    file: goFile.file,
    languageId: "go",
    target: { kind: "symbol", symbolSpec: "Store.Put" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(ok.status, "ok");
  assert.strictEqual(ok.result.symbol, "Store.Put");
  assert.strictEqual(ok.result.kind, "method");
  assert.strictEqual(ok.result.startLine, 3);
  assert.strictEqual(ok.result.endLine, 6);
  assert.strictEqual(ok.result.defLine, 4);
  assert.strictEqual(ok.result.totalSymbolLines, 4);
  assert.strictEqual(ok.result.truncated, false);

  const miss = await mod.bodyWithExtractor(goEx, {
    file: goFile.file,
    languageId: "go",
    target: { kind: "symbol", symbolSpec: "Store.Missing" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(miss.status, "not-found");
});

// ===========================================================================
// 5. CLI text formatters, batch outcome builders, and usage validation
// ===========================================================================

test("formatOutlineText, formatBodyText, and batch outcome builders match wire contract", () => {
  const ws = "/tmp/ws";
  const outlineRes = {
    file: "/tmp/ws/src/a.ts",
    languageId: "typescript",
    totalLines: 20,
    symbols: [
      {
        name: "Foo",
        qualifiedName: "Foo",
        kind: "class",
        signature: "export class Foo",
        startLine: 1,
        endLine: 10,
        defLine: 1,
        exported: true,
        doc: "Main class.",
        children: [
          {
            name: "bar",
            qualifiedName: "Foo.bar",
            kind: "method",
            signature: "bar(): void",
            startLine: 2,
            endLine: 5,
            defLine: 2,
            exported: true,
          },
        ],
      },
    ],
    truncated: true,
    omittedCount: 3,
  };
  const outlineText = mod.formatOutlineText(outlineRes, ws);
  assert.ok(outlineText.startsWith("src/a.ts (typescript, 20 lines)\n"));
  assert.ok(outlineText.includes("  L1-L10  export class Foo  // Main class."));
  assert.ok(outlineText.includes("    L2-L5  bar(): void"));
  assert.ok(outlineText.includes("... (+3 more symbols omitted by --budget)"));

  const bodyRes = {
    symbol: "Foo.bar",
    kind: "method",
    file: "/tmp/ws/src/a.ts",
    languageId: "typescript",
    startLine: 9,
    endLine: 11,
    defLine: 9,
    totalSymbolLines: 8,
    truncated: true,
    body: "bar() {\n\n  return 1;",
  };
  const bodyText = mod.formatBodyText(bodyRes, ws);
  assert.ok(bodyText.startsWith("Foo.bar (method, typescript) in src/a.ts:9-11\n"));
  assert.ok(bodyText.includes(" 9 | bar() {"));
  assert.ok(bodyText.includes("10 |"));
  assert.ok(bodyText.includes("11 |   return 1;"));
  assert.ok(bodyText.includes("truncated: showing 3 of 8 lines; re-run with --max-lines 0 for full body"));

  // Batch outline: partial -> exit 0; all-fail -> exit 2
  const outPartial = mod.buildBatchOutlineOutcome({
    items: [
      { file: "src/a.ts", ok: true, result: outlineRes },
      { file: "src/missing.ts", ok: false, error: { code: "not-found", message: "file not found: src/missing.ts" } },
    ],
    workspaceRoot: ws,
    started: Date.now(),
  });
  assert.strictEqual(outPartial.exitCode, 0);
  assert.strictEqual(outPartial.envelope.ok, true);
  assert.strictEqual(outPartial.text.split("\n---\n").length, 2);

  const outAllFail = mod.buildBatchOutlineOutcome({
    items: [
      { file: "m1.ts", ok: false, error: { code: "not-found", message: "missing" } },
      { file: "m2.ts", ok: false, error: { code: "not-found", message: "missing" } },
    ],
    workspaceRoot: ws,
    started: Date.now(),
  });
  assert.strictEqual(outAllFail.exitCode, 2);
  assert.strictEqual(outAllFail.envelope.ok, false);
  assert.strictEqual(outAllFail.envelope.result.batch, true);
  assert.strictEqual(outAllFail.envelope.error.details.batch, true);

  // Batch body: all-fail -> exit 2
  const bodyAllFail = mod.buildBatchBodyOutcome({
    items: [
      { target: "a.ts::x", ok: false, error: { code: "not-found", message: "missing" } },
      { target: "b.ts::y", ok: false, error: { code: "ambiguous-symbol", message: "ambig" } },
    ],
    workspaceRoot: ws,
    started: Date.now(),
  });
  assert.strictEqual(bodyAllFail.exitCode, 2);
  assert.strictEqual(bodyAllFail.envelope.ok, false);
  assert.strictEqual(bodyAllFail.envelope.error.code, "not-found");
  assert.strictEqual(bodyAllFail.envelope.result.batch, true);
});

test("runOutline and runBody refuse invalid options with exit 2 usage before touching daemon", async () => {
  const badDepth = await mod.runOutline({
    files: ["a.ts"],
    exportedOnly: false,
    depth: 0,
    budget: 0,
    waitReadyMs: 1000,
    noWait: false,
  });
  assert.strictEqual(badDepth.exitCode, 2);
  assert.strictEqual(badDepth.envelope.error.code, "usage");

  const badBudget = await mod.runOutline({
    files: ["a.ts"],
    exportedOnly: false,
    depth: 2,
    budget: -5,
    waitReadyMs: 1000,
    noWait: false,
  });
  assert.strictEqual(badBudget.exitCode, 2);
  assert.strictEqual(badBudget.envelope.error.code, "usage");

  const badMaxLines = await mod.runBody({
    targets: ["a.ts::foo"],
    noDoc: false,
    maxLines: -1,
    waitReadyMs: 1000,
    noWait: false,
  });
  assert.strictEqual(badMaxLines.exitCode, 2);
  assert.strictEqual(badMaxLines.envelope.error.code, "usage");

  const badTarget = await mod.runBody({
    targets: ["a.ts"],
    noDoc: false,
    maxLines: 0,
    waitReadyMs: 1000,
    noWait: false,
  });
  assert.strictEqual(badTarget.exitCode, 2);
  assert.strictEqual(badTarget.envelope.error.code, "usage");
});

// ===========================================================================
// 6. Round-1 hardening white-box unit tests (F1..F9)
// ===========================================================================

test("F1: resolveAnySymbolTarget prefers top-level over nested members on bare queries and non-field over field on qualified queries", async () => {
  // Rust Config::timeout (struct field + impl getter method) + standalone Config::other_field
  const rsSrc = [
    "pub struct Config {",
    "    pub timeout: u64,",
    "    pub other_field: u64,",
    "}",
    "impl Config {",
    "    pub fn timeout(&self) -> u64 { self.timeout }",
    "}",
  ].join("\n") + "\n";
  const rs = mkTmpFile("cfg.rs", rsSrc);
  const rsEx = {
    documentSymbols: async () => [
      sym("Config", 23, 0, 3, {
        selChar: 11,
        children: [
          sym("timeout", 8, 1, 1, { selChar: 8 }),
          sym("other_field", 8, 2, 2, { selChar: 8 }),
        ],
      }),
      sym("impl Config", 19, 4, 6, {
        selChar: 5,
        children: [sym("timeout", 6, 5, 5, { selChar: 11 })],
      }),
    ],
  };

  const getter = await mod.resolveAnySymbolTarget(rsEx, rs.file, { kind: "symbol", symbolSpec: "Config::timeout" }, "lsp", "rust");
  assert.strictEqual(getter.status, "ok");
  assert.strictEqual(getter.target.kind, "method");
  assert.strictEqual(getter.target.defLine, 6);

  const standaloneField = await mod.resolveAnySymbolTarget(rsEx, rs.file, { kind: "symbol", symbolSpec: "Config::other_field" }, "lsp", "rust");
  assert.strictEqual(standaloneField.status, "ok");
  assert.strictEqual(standaloneField.target.kind, "field");
  assert.strictEqual(standaloneField.target.defLine, 3);

  // Bare top-level function sharing name with interface field resolves top-level,
  // while member-vs-member collision with no top-level declaration stays ambiguous.
  const tsSrc = [
    "export interface Service { format: string; }",
    "export function format(x: string): string { return x; }",
    "export class X { step() {} }",
    "export class Y { step() {} }",
  ].join("\n") + "\n";
  const tsFile = mkTmpFile("f1.ts", tsSrc);
  const tsEx = {
    documentSymbols: async () => [
      sym("Service", 11, 0, 0, { selChar: 17, children: [sym("format", 7, 0, 0, { startChar: 27, selChar: 27, endChar: 41 })] }),
      sym("format", 12, 1, 1, { selChar: 16 }),
      sym("X", 5, 2, 2, { selChar: 13, children: [sym("step", 6, 2, 2, { startChar: 17, selChar: 17, endChar: 26 })] }),
      sym("Y", 5, 3, 3, { selChar: 13, children: [sym("step", 6, 3, 3, { startChar: 17, selChar: 17, endChar: 26 })] }),
    ],
  };

  const topFmt = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "symbol", symbolSpec: "format" }, "lsp", "typescript");
  assert.strictEqual(topFmt.status, "ok");
  assert.strictEqual(topFmt.target.kind, "function");
  assert.strictEqual(topFmt.target.defLine, 2);

  const memberAmbig = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "symbol", symbolSpec: "step" }, "lsp", "typescript");
  assert.strictEqual(memberAmbig.status, "ambiguous");
  assert.strictEqual(memberAmbig.candidates.length, 2);
});

test("F2 & F3: extractCompactSignature never probes past body '{' on comment '}' and preserves syntactic inline return types", () => {
  const rows = [
    {
      name: "F2 TS comment with '}' followed by body '{'",
      lines: ["export function parse(input: string): number {", "  // closing } inside comment", "  if (input.length > 0) {", "    return 1;", "  }", "}"],
      languageId: "typescript",
      kind: "function",
      want: "export function parse(input: string): number",
    },
    {
      name: "F2 Rust nested block comment and lifetime in body",
      lines: ["pub fn parse<'a>(input: &'a str) -> usize {", "    /* outer /* } */ */", "    if !input.is_empty() {", "        return 1;", "    }", "    0", "}"],
      languageId: "rust",
      kind: "function",
      want: "pub fn parse<'a>(input: &'a str) -> usize",
    },
    {
      name: "F2 Go body comment with '}' followed by if '{'",
      lines: ["func Parse(s string) int {", "    // closing }", "    if len(s) > 0 {", "        return len(s)", "    }", "}"],
      languageId: "go",
      kind: "function",
      want: "func Parse(s string) int",
    },
    {
      name: "F3 TS bodyless interface method with inline object return type",
      lines: ["  fetch(id: string): { ok: boolean; data: string };"],
      languageId: "typescript",
      kind: "method",
      want: "fetch(id: string): { ok: boolean; data: string };",
    },
    {
      name: "F3 TS expression-bodied arrow with inline object return type",
      lines: ["export const buildInline = (id: string): { ok: boolean } => makeDefault(id);"],
      languageId: "typescript",
      kind: "function",
      want: "export const buildInline = (id: string): { ok: boolean } =>",
    },
    {
      name: "F3 TS conditional inline object return type",
      lines: ["export function pick<T>(x: T): T extends string ? { s: string } : { n: number } {", "  return {} as never;", "}"],
      languageId: "typescript",
      kind: "function",
      want: "export function pick<T>(x: T): T extends string ? { s: string } : { n: number }",
    },
    {
      name: "F3 Go interface method returning interface{}",
      lines: ["    Run(x int) interface{}"],
      languageId: "go",
      kind: "method",
      want: "Run(x int) interface{}",
    },
    {
      name: "F3 Go interface method returning inline struct{ Name string }",
      lines: ["    Info() struct{ Name string }"],
      languageId: "go",
      kind: "method",
      want: "Info() struct{ Name string }",
    },
  ];
  for (const row of rows) {
    const got = mod.extractCompactSignature(row.lines, 0, row.lines.length - 1, row.kind, row.languageId, "fallback");
    assert.strictEqual(got, row.want, `row ${row.name}`);
  }
});

test("F4: single-line Rust and Go structs classify inline child fields as 'field' with per-field visibility and signature", async () => {
  const rsSrc = "/// Point doc.\npub struct Point { pub x: i32, y: i32 }\n";
  const rs = mkTmpFile("pt.rs", rsSrc);
  const rsEx = {
    documentSymbols: async () => [
      sym("Point", 23, 1, 1, {
        startChar: 0,
        selChar: 11,
        endChar: 39,
        children: [
          sym("x", 8, 1, 1, { startChar: 19, selChar: 23, endChar: 29 }),
          sym("y", 8, 1, 1, { startChar: 31, selChar: 31, endChar: 37 }),
        ],
      }),
    ],
  };
  const rsOut = await mod.outlineWithExtractor(rsEx, {
    file: rs.file,
    languageId: "rust",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(rsOut.status, "ok");
  const pt = rsOut.result.symbols[0];
  assert.strictEqual(pt.doc, "Point doc.");
  const fx = pt.children.find((c) => c.name === "x");
  const fy = pt.children.find((c) => c.name === "y");
  assert.strictEqual(fx.kind, "field");
  assert.strictEqual(fy.kind, "field");
  assert.strictEqual(fx.exported, true);
  assert.strictEqual(fy.exported, false);
  assert.strictEqual(fx.signature, "pub x: i32");
  assert.strictEqual(fy.signature, "y: i32");
  assert.strictEqual(fx.doc, undefined);
  assert.strictEqual(fy.doc, undefined);

  const goSrc = "package p\ntype Box[T any] struct { Val T }\n";
  const goFile = mkTmpFile("box.go", goSrc);
  const goEx = {
    documentSymbols: async () => [
      sym("Box", 23, 1, 1, {
        startChar: 0,
        selChar: 5,
        endChar: 32,
        children: [sym("Val", 8, 1, 1, { startChar: 25, selChar: 25, endChar: 30 })],
      }),
    ],
  };
  const goOut = await mod.outlineWithExtractor(goEx, {
    file: goFile.file,
    languageId: "go",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(goOut.status, "ok");
  const val = goOut.result.symbols[0].children[0];
  assert.strictEqual(val.kind, "field");
  assert.strictEqual(val.signature, "Val T");
});

test("F5: TS export { ... }, export type { ... }, export * from, and multi-line export lists are filtered without dropping real declarations", () => {
  const lines = [
    "function delayedExport(): number { return 42; }",
    "export { delayedExport };",
    "export type { Foo } from './types';",
    "export * from './all';",
    "export {",
    "  delayedExport,",
    "};",
    "export default (n: number) => n + 1;",
    "export const ok = 1;",
    "export type MyId = string;",
  ];
  assert.strictEqual(mod.isImportOrReexportNode(lines, 0, 0, "typescript"), false);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 1, 1, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 2, 2, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 3, 3, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 5, 4, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 5, 5, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 7, 7, "typescript"), false);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 8, 8, "typescript"), false);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 9, 9, "typescript"), false);
});

test("F6a: outlineWithExtractor preserves parent mod prefix for nested Rust impl methods", async () => {
  const rsSrc = [
    "pub mod mod_a {",
    "    pub struct Boxed;",
    "    impl Boxed {",
    "        pub fn val(&self) -> usize { 1 }",
    "    }",
    "}",
  ].join("\n") + "\n";
  const rs = mkTmpFile("nested_mod.rs", rsSrc);
  const rsEx = {
    documentSymbols: async () => [
      sym("mod_a", 2, 0, 5, {
        selChar: 8,
        children: [
          sym("Boxed", 23, 1, 1, { selChar: 15 }),
          sym("impl Boxed", 19, 2, 4, {
            selChar: 9,
            children: [sym("val", 6, 3, 3, { selChar: 15 })],
          }),
        ],
      }),
    ],
  };
  const out = await mod.outlineWithExtractor(rsEx, {
    file: rs.file,
    languageId: "rust",
    exportedOnly: false,
    depth: 3,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");
  const modA = out.result.symbols[0];
  const implBoxed = modA.children.find((c) => c.kind === "impl");
  assert.strictEqual(implBoxed.children[0].qualifiedName, "mod_a::Boxed::val");
});

test("F7: TS get/set accessors classify as method, plain get/set fields stay field, and export default arrow strips body without breaking named fn return types", () => {
  const accLines = [
    "export class Box {",
    "  get count(): number { return this.hidden; }",
    "  set count(v: number) { this.hidden = v; }",
    "  get: number;",
    "  set?: string;",
    "}",
  ];
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 7,
      kindScheme: "lsp",
      rawName: "count",
      bareName: "count",
      lines: accLines,
      defLine0: 1,
      rangeStartLine0: 1,
      rangeEndLine0: 1,
      languageId: "typescript",
      parentKind: "class",
    }),
    "method",
  );
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 7,
      kindScheme: "lsp",
      rawName: "count",
      bareName: "count",
      lines: accLines,
      defLine0: 2,
      rangeStartLine0: 2,
      rangeEndLine0: 2,
      languageId: "typescript",
      parentKind: "class",
    }),
    "method",
  );
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 7,
      kindScheme: "lsp",
      rawName: "get",
      bareName: "get",
      lines: accLines,
      defLine0: 3,
      rangeStartLine0: 3,
      rangeEndLine0: 3,
      languageId: "typescript",
      parentKind: "class",
    }),
    "field",
  );
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 7,
      kindScheme: "lsp",
      rawName: "set",
      bareName: "set",
      lines: accLines,
      defLine0: 4,
      rangeStartLine0: 4,
      rangeEndLine0: 4,
      languageId: "typescript",
      parentKind: "class",
    }),
    "field",
  );

  assert.strictEqual(
    mod.extractCompactSignature(accLines, 1, 1, "method", "typescript", "count"),
    "get count(): number",
  );
  assert.strictEqual(
    mod.extractCompactSignature(accLines, 2, 2, "method", "typescript", "count"),
    "set count(v: number)",
  );
  assert.strictEqual(
    mod.extractCompactSignature(["export default (n: number) => n + 1;"], 0, 0, "function", "typescript", "default"),
    "export default (n: number) =>",
  );
  assert.strictEqual(
    mod.extractCompactSignature(
      ["export default function makeAdder(): (b: number) => number {", "  return (b) => b + 1;", "}"],
      0,
      2,
      "function",
      "typescript",
      "makeAdder",
    ),
    "export default function makeAdder(): (b: number) => number",
  );
  assert.strictEqual(
    mod.extractCompactSignature(
      ["export function makeAdder(): (b: number) => number {", "  return (b) => b + 1;", "}"],
      0,
      2,
      "function",
      "typescript",
      "makeAdder",
    ),
    "export function makeAdder(): (b: number) => number",
  );
});

test("F8: resolveAnySymbolTarget resolves <file>:<docLine> via attachedCandidateIndex for top-level and class methods without hijacking blank-separated comments", async () => {
  const tsSrc = [
    "// File banner separated by blank line.",
    "",
    "/** Top-level alpha doc. */",
    "export function alpha(): number {",
    "  return 1;",
    "}",
    "",
    "/** Greeter class doc. */",
    "export class Greeter {",
    "  /** Method greet doc. */",
    "  greet(): string {",
    "    return 'hi';",
    "  }",
    "}",
  ].join("\n") + "\n";
  const tsFile = mkTmpFile("docs.ts", tsSrc);
  const tsEx = {
    documentSymbols: async () => [
      sym("alpha", 12, 3, 5, { selChar: 16 }),
      sym("Greeter", 5, 8, 13, {
        selChar: 13,
        children: [sym("greet", 6, 10, 12, { selChar: 2 })],
      }),
    ],
  };

  // Line 1 (blank-separated banner) must not attach to alpha.
  const banner = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 1 }, "lsp", "typescript");
  assert.strictEqual(banner.status, "not-found");

  // Line 3 (alpha JSDoc) resolves alpha.
  const topDoc = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 3 }, "lsp", "typescript");
  assert.strictEqual(topDoc.status, "ok");
  assert.strictEqual(topDoc.target.symbol, "alpha");

  // Line 8 (Greeter class JSDoc) resolves Greeter (container guard).
  const clsDoc = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 8 }, "lsp", "typescript");
  assert.strictEqual(clsDoc.status, "ok");
  assert.strictEqual(clsDoc.target.symbol, "Greeter");

  // Line 10 (Greeter.greet JSDoc) resolves Greeter.greet, NOT Greeter.
  const methDoc = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 10 }, "lsp", "typescript");
  assert.strictEqual(methDoc.status, "ok");
  assert.strictEqual(methDoc.target.symbol, "Greeter.greet");
});

test("F9: extractAttachedDocSummary extracts Python body docstring even when preceded by # comments inside the body", () => {
  const pyLines = [
    "# unrelated header comment",
    "def compute(x: int) -> int:",
    "    # note before docstring",
    "    # second note",
    '    """',
    "    Real docstring summary.",
    '    """',
    "    return x * 2",
  ];
  assert.strictEqual(
    mod.extractAttachedDocSummary(pyLines, 1, 7, "python"),
    "Real docstring summary.",
  );
});

// ===========================================================================
// 7. Round-2 hardening white-box unit tests (F10..F16)
// ===========================================================================

test("F10: Go <-chan and chan<- return types do not corrupt angle tracking or leak function bodies", () => {
  const rows = [
    {
      name: "receive-only channel return",
      lines: [
        "func Stream(n int) <-chan int {",
        "\tch := make(chan int, n)",
        "\tclose(ch)",
        "\treturn ch",
        "}",
      ],
      want: "func Stream(n int) <-chan int",
    },
    {
      name: "send-only channel return",
      lines: ["func Sink() chan<- string {", "\tch := make(chan string)", "\treturn ch", "}"],
      want: "func Sink() chan<- string",
    },
    {
      name: "receiver method returning <-chan struct{}",
      lines: ["func (b *Bus) Notify() <-chan struct{} {", "\treturn b.done", "}"],
      want: "func (b *Bus) Notify() <-chan struct{}",
    },
    {
      name: "generic Go function with directional channels",
      lines: ["func Pipe[T comparable](in <-chan T) chan<- T {", "\treturn make(chan T)", "}"],
      want: "func Pipe[T comparable](in <-chan T) chan<- T",
    },
  ];
  for (const row of rows) {
    const got = mod.extractCompactSignature(row.lines, 0, row.lines.length - 1, "function", "go", "fallback");
    assert.strictEqual(got, row.want, row.name);
  }
});

test("F11: resolveAnySymbolTarget prefers exact full-length container matches while keeping suffix-only collisions ambiguous", async () => {
  const rsSrc = [
    "pub struct Store;",
    "impl Store {",
    "    pub fn new() -> Self { Store }",
    "}",
    "pub mod tests {",
    "    pub struct Store;",
    "    impl Store {",
    "        pub fn new() -> Self { Store }",
    "    }",
    "}",
    "pub mod mod_a {",
    "    pub struct Boxed;",
    "    impl Boxed {",
    "        pub fn val(&self) -> usize { 1 }",
    "    }",
    "}",
    "pub mod mod_b {",
    "    pub struct Boxed;",
    "    impl Boxed {",
    "        pub fn val(&self) -> usize { 2 }",
    "    }",
    "}",
  ].join("\n") + "\n";
  const rs = mkTmpFile("f11.rs", rsSrc);
  const rsEx = {
    documentSymbols: async () => [
      sym("Store", 23, 0, 0, { selChar: 11 }),
      sym("impl Store", 19, 1, 3, { selChar: 5, children: [sym("new", 6, 2, 2, { selChar: 11 })] }),
      sym("tests", 2, 4, 9, {
        selChar: 8,
        children: [
          sym("Store", 23, 5, 5, { selChar: 15 }),
          sym("impl Store", 19, 6, 8, { selChar: 9, children: [sym("new", 6, 7, 7, { selChar: 15 })] }),
        ],
      }),
      sym("mod_a", 2, 10, 15, {
        selChar: 8,
        children: [
          sym("Boxed", 23, 11, 11, { selChar: 15 }),
          sym("impl Boxed", 19, 12, 14, { selChar: 9, children: [sym("val", 6, 13, 13, { selChar: 15 })] }),
        ],
      }),
      sym("mod_b", 2, 16, 21, {
        selChar: 8,
        children: [
          sym("Boxed", 23, 17, 17, { selChar: 15 }),
          sym("impl Boxed", 19, 18, 20, { selChar: 9, children: [sym("val", 6, 19, 19, { selChar: 15 })] }),
        ],
      }),
    ],
  };

  // Exact top-level container wins cleanly over nested `tests::Store::new`.
  const topStore = await mod.resolveAnySymbolTarget(rsEx, rs.file, { kind: "symbol", symbolSpec: "Store::new" }, "lsp", "rust");
  assert.strictEqual(topStore.status, "ok");
  assert.strictEqual(topStore.target.symbol, "Store::new");
  assert.strictEqual(topStore.target.defLine, 3);

  // Explicit nested path still resolves the nested declaration.
  const nestedStore = await mod.resolveAnySymbolTarget(
    rsEx,
    rs.file,
    { kind: "symbol", symbolSpec: "tests::Store::new" },
    "lsp",
    "rust",
  );
  assert.strictEqual(nestedStore.status, "ok");
  assert.strictEqual(nestedStore.target.symbol, "tests::Store::new");
  assert.strictEqual(nestedStore.target.defLine, 8);

  // Suffix-only ambiguity (no top-level `Boxed::val`) MUST remain ambiguous.
  const suffixAmbig = await mod.resolveAnySymbolTarget(
    rsEx,
    rs.file,
    { kind: "symbol", symbolSpec: "Boxed::val" },
    "lsp",
    "rust",
  );
  assert.strictEqual(suffixAmbig.status, "ambiguous");
  assert.strictEqual(suffixAmbig.candidates.length, 2);
});

test("F12: isImportOrReexportNode filters multi-line TS exports with comments, multiple specifiers, and closing braces without crossing closed blocks", () => {
  const lines = [
    "export {",
    "  alpha, // public API",
    "  beta /* block */, gamma, delta",
    "  two };",
    "export {",
    "  type Foo, // re-exported type",
    '  Bar } from "./other";',
    "export const obj = {",
    "  shorthandA,",
    "  shorthandB,",
    "};",
    "export {",
    "  closedOne };",
    "  orphanAfterClosed,",
    "/* comment */ };",
    "  afterCommentClose,",
  ];

  // Inside multi-line export blocks -> filtered.
  assert.strictEqual(mod.isImportOrReexportNode(lines, 1, 1, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 2, 2, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 3, 3, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 5, 5, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 6, 6, "typescript"), true);

  // Shorthand properties inside `export const obj = { ... }` -> NOT filtered.
  assert.strictEqual(mod.isImportOrReexportNode(lines, 7, 7, "typescript"), false);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 8, 8, "typescript"), false);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 9, 9, "typescript"), false);

  // Line below a closed `closedOne };` must NOT cross the closing `}` into the earlier `export {`.
  assert.strictEqual(mod.isImportOrReexportNode(lines, 12, 12, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 13, 13, "typescript"), false);
  assert.strictEqual(mod.isImportOrReexportNode(lines, 15, 15, "typescript"), false);
});

test("F13: resolveAnySymbolTarget :line selects unique enclosing container on single-line declarations while keeping same-line siblings ambiguous", async () => {
  const tsSrc = [
    "export interface Point { x: number; y: number }",
    "export function a() {} export function b() {}",
    "export class A { x = 1 } export class B { y = 2 }",
  ].join("\n") + "\n";
  const tsFile = mkTmpFile("f13.ts", tsSrc);
  const tsEx = {
    documentSymbols: async () => [
      sym("Point", 11, 0, 0, {
        startChar: 0,
        selChar: 17,
        endChar: 47,
        children: [
          sym("x", 7, 0, 0, { startChar: 25, selChar: 25, endChar: 35 }),
          sym("y", 7, 0, 0, { startChar: 36, selChar: 36, endChar: 45 }),
        ],
      }),
      sym("a", 12, 1, 1, { startChar: 0, selChar: 16, endChar: 22 }),
      sym("b", 12, 1, 1, { startChar: 23, selChar: 39, endChar: 45 }),
      sym("A", 5, 2, 2, {
        startChar: 0,
        selChar: 13,
        endChar: 24,
        children: [sym("x", 7, 2, 2, { startChar: 17, selChar: 17, endChar: 22 })],
      }),
      sym("B", 5, 2, 2, {
        startChar: 25,
        selChar: 38,
        endChar: 49,
        children: [sym("y", 7, 2, 2, { startChar: 42, selChar: 42, endChar: 47 })],
      }),
    ],
  };

  // Single-line container with inline fields resolves the unique container root.
  const pt = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 1 }, "lsp", "typescript");
  assert.strictEqual(pt.status, "ok");
  assert.strictEqual(pt.target.symbol, "Point");
  assert.strictEqual(pt.target.kind, "interface");

  // Genuine same-line sibling functions remain strictly ambiguous.
  const sibFns = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 2 }, "lsp", "typescript");
  assert.strictEqual(sibFns.status, "ambiguous");
  assert.strictEqual(sibFns.candidates.length, 2);

  // Genuine same-line sibling containers remain strictly ambiguous.
  const sibClasses = await mod.resolveAnySymbolTarget(tsEx, tsFile.file, { kind: "line", line: 3 }, "lsp", "typescript");
  assert.strictEqual(sibClasses.status, "ambiguous");
});

test("F14: same-line Rust attributes and TS decorators preserve visibility and kind classification", async () => {
  // Pure attribute/decorator stripping edge cases.
  assert.strictEqual(
    mod.stripLeadingRustAttributes('#[cfg(all(unix, feature = "a]b"))] #[inline] pub(crate) fn f() {}'),
    "pub(crate) fn f() {}",
  );
  assert.strictEqual(
    mod.stripLeadingRustAttributes('#[doc = r#"raw ] text"#] pub const X: i32 = 1;'),
    "pub const X: i32 = 1;",
  );
  assert.strictEqual(
    mod.stripLeadingRustAttributes('#[doc = "pub fn"] fn hidden() {}'),
    "fn hidden() {}",
  );
  assert.strictEqual(
    mod.stripLeadingTsDecorators('@ns.Dec<Record<string, () => void>>({ a: ")" }) @Seal export class C {'),
    "export class C {",
  );
  assert.strictEqual(
    mod.stripLeadingTsDecorators('@(makeDeco(")")) export class Expr {'),
    "export class Expr {",
  );
  assert.strictEqual(
    mod.stripLeadingTsDecorators('@Dec("export class") class Hidden {'),
    "class Hidden {",
  );

  // End-to-end outlineWithExtractor for Rust same-line attributes + inherent impl export propagation.
  const rsSrc = [
    "#[inline] pub fn fast(x: i32) -> i32 { x + 1 }",
    '#[doc = "pub fn"] fn private_attr() {}',
    "#[allow(dead_code)] pub struct InlineAttr { pub v: i32 }",
    "impl InlineAttr {",
    "    #[inline] pub fn val(&self) -> i32 { self.v }",
    "}",
  ].join("\n") + "\n";
  const rs = mkTmpFile("f14.rs", rsSrc);
  const rsEx = {
    documentSymbols: async () => [
      sym("fast", 12, 0, 0, { selChar: 17 }),
      sym("private_attr", 12, 1, 1, { selChar: 21 }),
      sym("InlineAttr", 23, 2, 2, { startChar: 0, selChar: 31, endChar: 56 }),
      sym("impl InlineAttr", 19, 3, 5, {
        selChar: 5,
        children: [sym("val", 6, 4, 4, { selChar: 21 })],
      }),
    ],
  };
  const rsOut = await mod.outlineWithExtractor(rsEx, {
    file: rs.file,
    languageId: "rust",
    exportedOnly: true,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(rsOut.status, "ok");
  const rsNames = rsOut.result.symbols.flatMap((s) => [s.qualifiedName, ...(s.children ?? []).map((c) => c.qualifiedName)]);
  assert.ok(rsNames.includes("fast"));
  assert.ok(rsNames.includes("InlineAttr"));
  assert.ok(rsNames.includes("InlineAttr::val"));
  assert.ok(!rsNames.includes("private_attr"));

  // End-to-end outlineWithExtractor for TS same-line decorator on export class, private method, and getter.
  const tsSrc = [
    '@Dec({ a: 1 }) export class InlineDeco {',
    "  @Log() private secret(): number { return 0; }",
    "  @Memo() get value(): number { return 1; }",
    "}",
    '@Dec("export") class HiddenDeco {}',
  ].join("\n") + "\n";
  const tsFile = mkTmpFile("f14.ts", tsSrc);
  const tsEx = {
    documentSymbols: async () => [
      sym("InlineDeco", 5, 0, 3, {
        selChar: 28,
        children: [
          sym("secret", 6, 1, 1, { selChar: 17 }),
          sym("value", 7, 2, 2, { selChar: 14 }),
        ],
      }),
      sym("HiddenDeco", 5, 4, 4, { selChar: 21 }),
    ],
  };
  const tsOut = await mod.outlineWithExtractor(tsEx, {
    file: tsFile.file,
    languageId: "typescript",
    exportedOnly: true,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(tsOut.status, "ok");
  assert.deepStrictEqual(
    tsOut.result.symbols.map((s) => s.qualifiedName),
    ["InlineDeco"],
  );
  const decoChildren = tsOut.result.symbols[0].children ?? [];
  assert.deepStrictEqual(
    decoChildren.map((c) => ({ qn: c.qualifiedName, kind: c.kind })),
    [{ qn: "InlineDeco.value", kind: "method" }],
  );
});

test("F15: Rust lifetimes and char literals do not corrupt trailing // comment stripping in signatures", () => {
  const fnLines = [
    "pub fn borrow<'a>(",
    "    s: &'a str, // borrowed input",
    ") -> &'a str {",
    "    s",
    "}",
  ];
  assert.strictEqual(
    mod.extractCompactSignature(fnLines, 0, 4, "function", "rust", "borrow"),
    "pub fn borrow<'a>(s: &'a str,) -> &'a str",
  );
  assert.strictEqual(
    mod.extractCompactSignature(
      ['pub const GREETING: &\'static str = "hi"; // trailing note'],
      0,
      0,
      "constant",
      "rust",
      "GREETING",
    ),
    'pub const GREETING: &\'static str = "hi";',
  );
  assert.strictEqual(
    mod.extractCompactSignature(
      ["pub const SLASH: char = '/'; // slash char"],
      0,
      0,
      "constant",
      "rust",
      "SLASH",
    ),
    "pub const SLASH: char = '/';",
  );
  assert.strictEqual(
    mod.extractCompactSignature(
      ["pub const QUOTE: char = '\\''; // escaped quote"],
      0,
      0,
      "constant",
      "rust",
      "QUOTE",
    ),
    "pub const QUOTE: char = '\\'';",
  );
  assert.strictEqual(
    mod.extractCompactSignature(
      ['pub const URL: &\'static str = "https://example.com"; // url comment'],
      0,
      0,
      "constant",
      "rust",
      "URL",
    ),
    'pub const URL: &\'static str = "https://example.com";',
  );
});

test("F16: TS class and interface properties named `type` stay kind 'field' while real type aliases stay kind 'type'", () => {
  const lines = [
    "export class Token {",
    '  type = "ident";',
    "}",
    "export interface OptEvent {",
    "  type ?: string;",
    "  type : string;",
    "}",
    "export type OrderId = string;",
    "export namespace ns {",
    "  export type LocalId = number;",
    "}",
  ];
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 7,
      kindScheme: "lsp",
      rawName: "type",
      bareName: "type",
      lines,
      defLine0: 1,
      rangeStartLine0: 1,
      rangeEndLine0: 1,
      languageId: "typescript",
      parentKind: "class",
    }),
    "field",
  );
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 7,
      kindScheme: "lsp",
      rawName: "type",
      bareName: "type",
      lines,
      defLine0: 4,
      rangeStartLine0: 4,
      rangeEndLine0: 4,
      languageId: "typescript",
      parentKind: "interface",
    }),
    "field",
  );
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 7,
      kindScheme: "lsp",
      rawName: "type",
      bareName: "type",
      lines,
      defLine0: 5,
      rangeStartLine0: 5,
      rangeEndLine0: 5,
      languageId: "typescript",
      parentKind: "interface",
    }),
    "field",
  );
  // Real type aliases (both LSP kind 26 and kind 14 fallback) stay "type".
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 26,
      kindScheme: "lsp",
      rawName: "OrderId",
      bareName: "OrderId",
      lines,
      defLine0: 7,
      rangeStartLine0: 7,
      rangeEndLine0: 7,
      languageId: "typescript",
    }),
    "type",
  );
  assert.strictEqual(
    mod.mapOutlineSymbolKind({
      lspKind: 14,
      kindScheme: "lsp",
      rawName: "LocalId",
      bareName: "LocalId",
      lines,
      defLine0: 9,
      rangeStartLine0: 9,
      rangeEndLine0: 9,
      languageId: "typescript",
      parentKind: "module",
    }),
    "type",
  );
});

// ===========================================================================
// 8. Round-3 close-out white-box unit tests (F19, F20a, F20b)
// ===========================================================================

test("F19: effectiveRangeStartLine0 strips shared trailing comments from previous declarations without breaking inline code or single-line children", async () => {
  const rsLines = [
    "pub struct Point { pub x: i32 } // trailing struct comment",
    "impl Point {",
    "    pub fn get_x(&self) -> i32 { self.x } // trailing method comment",
    "    pub fn get_y(&self) -> i32 { 0 }",
    "}",
    "pub const A: u32 = 1; /* multi-line",
    " * /* nested */ trailing block",
    " */",
    "",
    "/// Real doc for B.",
    "pub const B: u32 = 2;",
    "export function a() {} /* doc for b */ export function b() {",
    "  return 1;",
    "}",
  ];

  // Mid-line trailing `//` comment on previous line advances to next line.
  assert.strictEqual(
    mod.effectiveRangeStartLine0(mkRange(0, 32, 4, 1), rsLines, "rust"),
    1,
  );
  assert.strictEqual(
    mod.effectiveRangeStartLine0(mkRange(2, 42, 3, 36), rsLines, "rust"),
    3,
  );
  // Multi-line nested trailing block comment + blank line advances to `/// Real doc for B.`.
  assert.strictEqual(
    mod.effectiveRangeStartLine0(mkRange(5, 22, 10, 21), rsLines, "rust"),
    9,
  );
  // Mid-line comment followed by real code on the SAME line (`fn a() {} /* doc */ fn b() {`) stays on that line.
  assert.strictEqual(
    mod.effectiveRangeStartLine0(mkRange(11, 23, 13, 1), rsLines, "typescript"),
    11,
  );
  // Single-line inline child (`pub x: i32`) stays on line 0 (`start === end`).
  assert.strictEqual(
    mod.effectiveRangeStartLine0(mkRange(0, 19, 0, 29), rsLines, "rust"),
    0,
  );

  // End-to-end outline + body + callable target resolution on rust-analyzer-shaped mid-line ranges.
  const rsSrc = [
    "pub struct Point { pub x: i32 } // trailing struct comment",
    "impl Point {",
    "    pub fn get_x(&self) -> i32 { self.x } // trailing method comment",
    "    pub fn get_y(&self) -> i32 { 0 }",
    "}",
    "pub fn first() {} // end of first",
    "/// Real doc for second.",
    "pub fn second() {}",
  ].join("\n") + "\n";
  const rsFile = mkTmpFile("f19.rs", rsSrc);
  const rsEx = {
    documentSymbols: async () => [
      sym("Point", 23, 0, 0, {
        startChar: 0,
        selChar: 11,
        endChar: 31,
        children: [sym("x", 8, 0, 0, { startChar: 19, selChar: 23, endChar: 29 })],
      }),
      {
        name: "impl Point",
        kind: 19,
        range: mkRange(0, 32, 4, 1),
        selectionRange: mkRange(1, 5, 1, 10),
        children: [
          sym("get_x", 6, 2, 2, { startChar: 4, selChar: 11, endChar: 41 }),
          {
            name: "get_y",
            kind: 6,
            range: mkRange(2, 42, 3, 36),
            selectionRange: mkRange(3, 11, 3, 16),
            children: [],
          },
        ],
      },
      sym("first", 12, 5, 5, { startChar: 0, selChar: 7, endChar: 17 }),
      {
        name: "second",
        kind: 12,
        range: mkRange(5, 18, 7, 18),
        selectionRange: mkRange(7, 7, 7, 13),
        children: [],
      },
    ],
  };

  const out = await mod.outlineWithExtractor(rsEx, {
    file: rsFile.file,
    languageId: "rust",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");
  const implSym = out.result.symbols.find((s) => s.kind === "impl");
  assert.strictEqual(implSym.signature, "impl Point");
  assert.strictEqual(implSym.startLine, 2);
  assert.strictEqual(implSym.defLine, 2);
  const getY = implSym.children.find((c) => c.name === "get_y");
  assert.strictEqual(getY.startLine, 4);
  const sec = out.result.symbols.find((s) => s.name === "second");
  assert.strictEqual(sec.startLine, 7);
  assert.strictEqual(sec.defLine, 8);

  const bodyGetY = await mod.bodyWithExtractor(rsEx, {
    file: rsFile.file,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Point::get_y" },
    noDoc: true,
    maxLines: 0,
  });
  assert.strictEqual(bodyGetY.status, "ok");
  assert.strictEqual(bodyGetY.result.startLine, 4);
  assert.ok(!bodyGetY.result.body.includes("get_x"));

  const bodySec = await mod.bodyWithExtractor(rsEx, {
    file: rsFile.file,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "second" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(bodySec.status, "ok");
  assert.strictEqual(bodySec.result.startLine, 7);
  assert.ok(!bodySec.result.body.includes("first"));

  const callableSec = await mod.resolveCallableTarget(
    rsEx,
    rsFile.file,
    { kind: "symbol", symbolSpec: "second" },
    "lsp",
    "rust",
  );
  assert.strictEqual(callableSec.status, "ok");
  assert.strictEqual(callableSec.target.rangeStartLine, 7);
});

test("F20a & F20b: isImportOrReexportNode handles >50-specifier TS export lists and multi-line block comments safely", () => {
  // F20a: 60-specifier multi-line export list (exceeding old 50-line cap).
  const barrelLines = ["export {"];
  for (let i = 1; i <= 60; i++) {
    barrelLines.push(`  fn${i},`);
  }
  barrelLines.push("};");
  assert.strictEqual(mod.isImportOrReexportNode(barrelLines, 60, 60, "typescript"), true);

  // F20b: multi-line `/* ...\n * text */` block comments, consecutive block comments,
  // opener after `export {`, and closed-block boundary safety (`/* c */ }; /* open`).
  const commentLines = [
    "export { /* open comment",
    "  alpha,",
    "  still comment */",
    "  firstSpec,",
    "  /* group two",
    "   * helpers */",
    "  secondSpec,",
    "  /* block a",
    "   */ /* block b",
    "   */ thirdSpec,",
    "  fourthSpec,",
    "};",
    "export {",
    "  /* block",
    "     text */ };",
    "  outsideAfterClosedBlock,",
    "export {",
    "  a,",
    "/* c1 */ }; /* multi",
    " * comment */",
    "  outsideAfterSneakyClose,",
  ];
  assert.strictEqual(mod.isImportOrReexportNode(commentLines, 3, 3, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(commentLines, 6, 6, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(commentLines, 10, 10, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(commentLines, 15, 15, "typescript"), false);
  assert.strictEqual(mod.isImportOrReexportNode(commentLines, 20, 20, "typescript"), false);
});

test("outlineWithExtractor stably sorts out-of-order symbols and inline children by source order and budgets leading symbols first", async () => {
  const tsSrc = [
    "export interface Zebra {",
    "  zField: string;",
    "  aField: number;",
    "}",
    "export interface Inline { second: number; first: string; }",
    "export function middleFn(z: Zebra): number {",
    "  return z.aField;",
    "}",
    "export const alphaArrow = (x: number): number => {",
    "  return x + 1;",
    "};",
  ].join("\n") + "\n";

  const tsFile = mkTmpFile("order.ts", tsSrc);

  // Mimic TS `getNavigationTree()` alphabetical emission for both top-level and child symbols,
  // including two same-line fields on line 4 emitted out of column order.
  const tsEx = {
    documentSymbols: async () => [
      sym("alphaArrow", 14, 8, 10, { defLine: 8, selChar: 13 }),
      sym("Inline", 11, 4, 4, {
        defLine: 4,
        selChar: 17,
        children: [
          sym("first", 7, 4, 4, { startChar: 42, endChar: 56, defLine: 4, selChar: 42 }),
          sym("second", 7, 4, 4, { startChar: 26, endChar: 41, defLine: 4, selChar: 26 }),
        ],
      }),
      sym("middleFn", 12, 5, 7, { defLine: 5, selChar: 16 }),
      sym("Zebra", 11, 0, 3, {
        defLine: 0,
        selChar: 17,
        children: [
          sym("aField", 7, 2, 2, { defLine: 2, selChar: 2 }),
          sym("zField", 7, 1, 1, { defLine: 1, selChar: 2 }),
        ],
      }),
    ],
  };

  const full = await mod.outlineWithExtractor(tsEx, {
    file: tsFile.file,
    languageId: "typescript",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(full.status, "ok");
  assert.deepStrictEqual(
    full.result.symbols.map((s) => s.name),
    ["Zebra", "Inline", "middleFn", "alphaArrow"],
  );
  assert.deepStrictEqual(
    full.result.symbols[0].children.map((c) => c.name),
    ["zField", "aField"],
  );
  assert.deepStrictEqual(
    full.result.symbols[1].children.map((c) => c.name),
    ["second", "first"],
  );

  // Tight budget sized to fit only the first symbol (`Zebra`) retains the leading symbol
  // in declaration order and drops trailing ones.
  const firstSymbolTokens = Math.ceil(mod.renderOutlineSymbolLines(full.result.symbols[0], 1).join("\n").length / 4);
  const tight = await mod.outlineWithExtractor(tsEx, {
    file: tsFile.file,
    languageId: "typescript",
    exportedOnly: false,
    depth: 2,
    budget: firstSymbolTokens,
  });
  assert.strictEqual(tight.status, "ok");
  assert.strictEqual(tight.result.truncated, true);
  assert.strictEqual(tight.result.omittedCount, 3);
  assert.deepStrictEqual(
    tight.result.symbols.map((s) => s.name),
    ["Zebra"],
  );
});
