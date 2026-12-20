"use strict";

// White-box unit & edge-case tests for Phase 3 (T1-10, T1-11, T1-12).
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p3-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const LSP_KIND = {
  Class: 5,
  Method: 6,
  Function: 12,
  Struct: 23,
};

const tempDirs = [];
const activeDaemons = [];
const bundleCleanups = [];

function mkTempDir(prefix = "c80-p3-impl-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

function lspRange(startLine1, startCol0, endLine1, endCol0) {
  return {
    start: { line: startLine1 - 1, character: startCol0 },
    end: { line: endLine1 - 1, character: endCol0 },
  };
}

function makeLspSymbol(name, kind, startLine1, endLine1, selLine1 = startLine1, children = []) {
  return {
    name,
    kind,
    range: lspRange(startLine1, 0, endLine1, 1),
    selectionRange: lspRange(selLine1, 0, selLine1, name.length),
    children,
  };
}

function bundleCli(tag, entrySource) {
  const entry = path.join(__dirname, `.${tag}.entry.ts`);
  const outfile = path.join(__dirname, `.${tag}.bundle.cjs`);
  fs.writeFileSync(entry, entrySource, "utf8");
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    outfile,
    format: "cjs",
    platform: "node",
  });
  const mod = require(outfile);
  bundleCleanups.push(() => {
    delete require.cache[require.resolve(outfile)];
    fs.rmSync(entry, { force: true });
    fs.rmSync(outfile, { force: true });
  });
  return mod;
}

const mod = bundleCli(
  "c80-v98-p3-impl",
  [
    'export * as leadingTrivia from "../src/cli/leadingTrivia";',
    'export * as bodyCore from "../src/cli/bodyCore";',
    'export * as addressing from "../src/cli/addressing";',
    'export * as outlineCore from "../src/cli/outlineCore";',
    'export * as findCore from "../src/cli/findCore";',
  ].join("\n"),
);

test.after(() => {
  for (const { runtimeDir, root } of activeDaemons.splice(0)) {
    try {
      spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
        cwd: root,
        env: { ...process.env, C80_RUNTIME_DIR: runtimeDir },
        timeout: 15000,
      });
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const fn of bundleCleanups.splice(0)) {
    fn();
  }
});

test("leadingTrivia.ts has zero imports from src/cli/* and bodyCore re-exports its helpers", () => {
  const triviaSrc = fs.readFileSync(path.join(REPO_ROOT, "src/cli/leadingTrivia.ts"), "utf8");
  const importSpecs = [...triviaSrc.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
  assert.deepStrictEqual(importSpecs, ["../core/symbols"], `unexpected imports in leadingTrivia.ts: ${importSpecs}`);

  assert.strictEqual(typeof mod.bodyCore.collectLeadingTriviaComments, "function");
  assert.strictEqual(typeof mod.bodyCore.findStrictLeadingTriviaStart, "function");
  assert.strictEqual(typeof mod.bodyCore.findAttachedLeadingTriviaStart, "function");
});

test("leadingTrivia edge cases: TS arrow generic decorator, C# directives/modifiers, Python single-triple string", () => {
  const cases = [
    {
      name: "TS generic decorator with nested Map and arrow type",
      languageId: "typescript",
      lines: [
        "@Inject<",
        "  Map<string, (x: number) => boolean>",
        ">()",
        "export class Service {}",
      ],
      head0: 3,
      expectedStart0: 0,
    },
    {
      name: "C# nullable/region directives and modifier line with comment",
      languageId: "csharp",
      lines: [
        "/// Summary",
        "#nullable enable",
        "#region Helpers",
        "public static async // async helper",
        "Task RunAsync() {}",
      ],
      head0: 4,
      expectedStart0: 0,
    },
    {
      name: "Python single-quote triple string with internal blank line and apostrophe",
      languageId: "python",
      lines: [
        "@meta(",
        "    '''",
        "    don't split",
        "",
        "    still inside",
        "    '''",
        ")",
        "def run():",
        "    pass",
      ],
      head0: 7,
      expectedStart0: 0,
    },
  ];

  for (const row of cases) {
    const start0 = mod.leadingTrivia.findAttachedLeadingTriviaStart(row.lines, row.head0, row.languageId);
    assert.strictEqual(start0, row.expectedStart0, `${row.name}: start0`);
  }
});

test("findNextGapSymbolIndex refuses real code lines, EOF gaps, and container closing braces", () => {
  const cases = [
    {
      name: "real code line between symbols",
      languageId: "rust",
      lines: ["pub fn a() {}", "let x = 1;", "pub fn b() {}"],
      defLines0: [0, 2],
      targetLine0: 1,
      expected: -1,
    },
    {
      name: "trailing blank/comment lines at EOF",
      languageId: "typescript",
      lines: ["export function a() {}", "", "// end"],
      defLines0: [0],
      targetLine0: 1,
      expected: -1,
    },
    {
      name: "block comment gap snaps to next symbol",
      languageId: "go",
      lines: ["package p", "", "/* section", "   note */", "", "func B() {}"],
      defLines0: [5],
      targetLine0: 1,
      expected: 0,
    },
    {
      name: "empty file returns -1",
      languageId: "python",
      lines: [],
      defLines0: [],
      targetLine0: 0,
      expected: -1,
    },
    {
      name: "closing brace inside class stops gap scan",
      languageId: "csharp",
      lines: ["class C {", "  void A() {}", "", "}"],
      defLines0: [1],
      targetLine0: 2,
      expected: -1,
    },
  ];

  for (const row of cases) {
    const idx = mod.leadingTrivia.findNextGapSymbolIndex(row.defLines0, row.targetLine0, row.lines, row.languageId);
    assert.strictEqual(idx, row.expected, `${row.name}: idx`);
  }
});

test("T1-10: multi-line leading comment contiguous with import returns full header on line 1 and line 2", async () => {
  const ws = mkTempDir("c80-p3-hdr-");
  const abs = writeFile(
    ws,
    "mod.ts",
    [
      "/* Header banner",
      " * line two",
      " */",
      'import { a } from "./a";',
      'import { b } from "./b";',
      "",
      "export function run() { return a + b; }",
      "",
    ].join("\n"),
  );
  const ex = { documentSymbols: async () => [makeLspSymbol("run", LSP_KIND.Function, 7, 7, 7)] };

  for (const line of [1, 2]) {
    const out = await mod.bodyCore.bodyWithExtractor(ex, {
      file: abs,
      languageId: "typescript",
      target: { kind: "line", line },
      noDoc: false,
      maxLines: 0,
      workspaceRoot: ws,
    });
    assert.strictEqual(out.status, "ok", `line ${line}`);
    assert.strictEqual(out.result.kind, "header", `line ${line}`);
    assert.strictEqual(out.result.symbol, "<header>", `line ${line}`);
    assert.strictEqual(out.result.startLine, 1, `line ${line}`);
    assert.strictEqual(out.result.endLine, 5, `line ${line}`);
    assert.strictEqual(out.result.imports, undefined, `line ${line}`);
  }

  // Direct import line after header still returns kind: "import".
  const impOut = await mod.bodyCore.bodyWithExtractor(ex, {
    file: abs,
    languageId: "typescript",
    target: { kind: "line", line: 4 },
    noDoc: false,
    maxLines: 0,
    workspaceRoot: ws,
  });
  assert.strictEqual(impOut.status, "ok");
  assert.strictEqual(impOut.result.kind, "import");
});

test("T1-11: blank line before closing brace of C# class stays on class C", async () => {
  const ws = mkTempDir("c80-p3-brace-");
  const abs = writeFile(
    ws,
    "C.cs",
    ["public class C {", "  public void A() {}", "", "}"].join("\n"),
  );
  const ex = {
    documentSymbols: async () => [
      makeLspSymbol("C", LSP_KIND.Class, 1, 4, 1, [makeLspSymbol("A", LSP_KIND.Method, 2, 2, 2)]),
    ],
  };
  const out = await mod.bodyCore.bodyWithExtractor(ex, {
    file: abs,
    languageId: "csharp",
    target: { kind: "line", line: 3 },
    noDoc: false,
    maxLines: 0,
    workspaceRoot: ws,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.symbol, "C");
  assert.strictEqual(out.result.kind, "class");
});

test("T1-12 Part A: directory default notice appears across budget tiers and stays <= 9500 bytes", () => {
  const ws = mkTempDir("c80-p3-out-");
  const makeItem = (i, syms) => ({
    file: `src/f${i}.ts`,
    ok: true,
    result: {
      file: path.join(ws, `src/f${i}.ts`),
      languageId: "typescript",
      totalLines: 10,
      symbols: syms,
      truncated: false,
      omittedCount: 0,
    },
  });

  // Tier 0 with 0-symbol file.
  const t0 = mod.outlineCore.budgetDirectoryOutlineResults({
    items: [makeItem(0, [])],
    workspaceRoot: ws,
    budget: 2000,
    budgetSpecified: false,
    capOmittedFiles: 0,
    exportedOnly: true,
    implicitExportedDefault: true,
  });
  assert.match(t0.text, /0 exported symbols; pass --all to include private\/test items/);
  assert.match(t0.text, /directory default: --exported --depth 1; pass --all/);

  // Explicit --exported omits the --all notice.
  const explicit = mod.outlineCore.budgetDirectoryOutlineResults({
    items: [makeItem(0, [])],
    workspaceRoot: ws,
    budget: 2000,
    budgetSpecified: false,
    capOmittedFiles: 0,
    exportedOnly: true,
    implicitExportedDefault: false,
  });
  assert.doesNotMatch(explicit.text, /pass --all/);

  // Unlimited budget includes notice.
  const unlimited = mod.outlineCore.budgetDirectoryOutlineResults({
    items: [makeItem(0, [])],
    workspaceRoot: ws,
    budget: 0,
    budgetSpecified: true,
    capOmittedFiles: 0,
    exportedOnly: true,
    implicitExportedDefault: true,
  });
  assert.match(unlimited.text, /directory default: --exported --depth 1; pass --all/);

  // Large directory (Tier 2 compaction) stays strictly <= 9500 bytes and preserves notice.
  const many = Array.from({ length: 180 }, (_, i) =>
    makeItem(i, [
      {
        name: `ExportedFunc_${i}`,
        kind: "function",
        line: 1,
        endLine: 5,
        signature: `export function ExportedFunc_${i}(input: string): number`,
        exported: true,
      },
    ]),
  );
  const large = mod.outlineCore.budgetDirectoryOutlineResults({
    items: many,
    workspaceRoot: ws,
    budget: 2400,
    budgetSpecified: false,
    capOmittedFiles: 0,
    exportedOnly: true,
    implicitExportedDefault: true,
  });
  assert.ok(Buffer.byteLength(large.text, "utf8") <= 9500, `bytes=${Buffer.byteLength(large.text, "utf8")}`);
  assert.match(large.text, /directory default: --exported --depth 1; pass --all/);
});

test("T1-12 Part B: Go go.mod import paths, C# matching overload/arity, and scopePrefix isolation", () => {
  const ws = mkTempDir("c80-p3-find-");
  const goMod = writeFile(ws, "go.mod", "module github.com/acme/repo\n\ngo 1.22\n");
  const goFile = writeFile(
    ws,
    "internal/table/table.go",
    [
      "package table",
      "",
      "type Options struct{}",
      "type Table struct{}",
      "func (t *Table) Size() int { return 0 }",
      "",
    ].join("\n"),
  );
  const csFile = writeFile(
    ws,
    "Service.cs",
    [
      "namespace Acme.Core;",
      "",
      "public class Service {",
      "  public void Process(string value) {}",
      "  public void Process(int count) {}",
      "}",
      "public class Box<T, U> {}",
      "",
    ].join("\n"),
  );
  const files = new Map([
    [goMod, fs.readFileSync(goMod, "utf8")],
    [goFile, fs.readFileSync(goFile, "utf8")],
    [csFile, fs.readFileSync(csFile, "utf8")],
  ]);
  const fileExists = (f) => files.has(path.resolve(f));
  const readText = (f) => files.get(path.resolve(f));

  const goRaw = [
    {
      name: "Options",
      kind: LSP_KIND.Struct,
      containerName: "",
      location: { uri: pathToFileURL(goFile).href, range: lspRange(3, 5, 3, 12) },
    },
    {
      name: "(*Table).Size",
      kind: LSP_KIND.Method,
      containerName: "",
      location: { uri: pathToFileURL(goFile).href, range: lspRange(5, 16, 5, 20) },
    },
  ];
  for (const row of [
    { query: "github.com/acme/repo/internal/table.Options", expectTarget: "internal/table/table.go::Options" },
    { query: "github.com/acme/repo/internal/table.(*Table).Size", expectTarget: "internal/table/table.go::Table.Size" },
    { query: "internal/table.Options", expectTarget: "internal/table/table.go::Options" },
  ]) {
    const res = mod.findCore.normalizeWorkspaceSymbols({
      query: row.query,
      rawItems: goRaw,
      extractorLanguageId: "go",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.strictEqual(res.length, 1, `${row.query}: len`);
    assert.strictEqual(res[0].matchTier, 0, `${row.query}: tier`);
    assert.strictEqual(res[0].entry.target, row.expectTarget, `${row.query}: target`);
  }

  // Unrelated scope prefix must NOT match.
  assert.strictEqual(mod.findCore.computeFindMatchTier("other.Options", "Options", "Options", ["table"]), null);

  // C# overload matching by disk signature even when LSP name omits parameter list.
  const csRaw = [
    {
      name: "Process",
      kind: LSP_KIND.Method,
      containerName: "Service",
      location: { uri: pathToFileURL(csFile).href, range: lspRange(4, 14, 4, 21) },
    },
    {
      name: "Process",
      kind: LSP_KIND.Method,
      containerName: "Service",
      location: { uri: pathToFileURL(csFile).href, range: lspRange(5, 14, 5, 21) },
    },
    {
      name: "Box",
      kind: LSP_KIND.Class,
      containerName: "Acme.Core",
      location: { uri: pathToFileURL(csFile).href, range: lspRange(7, 13, 7, 16) },
    },
  ];
  const procStr = mod.findCore.normalizeWorkspaceSymbols({
    query: "Service.Process(string)",
    rawItems: csRaw,
    extractorLanguageId: "csharp",
    workspaceRoot: ws,
    fileExists,
    readText,
  });
  assert.strictEqual(procStr.length, 1);
  assert.strictEqual(procStr[0].entry.line, 4);

  const box2 = mod.findCore.normalizeWorkspaceSymbols({
    query: "Box<T, U>",
    rawItems: csRaw,
    extractorLanguageId: "csharp",
    workspaceRoot: ws,
    fileExists,
    readText,
  });
  assert.strictEqual(box2.length, 1);
  assert.strictEqual(box2[0].matchTier, 0);

  const box1 = mod.findCore.normalizeWorkspaceSymbols({
    query: "Box<T>",
    rawItems: csRaw,
    extractorLanguageId: "csharp",
    workspaceRoot: ws,
    fileExists,
    readText,
  });
  assert.strictEqual(box1.length, 0);
});

test("Loop 2 #1: Python never attaches deeper-indented trailing comments from prior method while keeping multi-line decorators", () => {
  const cases = [
    {
      name: "deeper-indented trailing comment inside prior method",
      lines: [
        "class C:",
        "    def prev(self):",
        "        # trailing comment inside prev",
        "    def next_fn(self):",
        "        return 1",
      ],
      head0: 3,
      expectedStart0: 3,
    },
    {
      name: "deeper-indented comment before decorator does not leak past decorator",
      lines: [
        "class C:",
        "    def prev(self):",
        "        # trailing comment inside prev",
        "    @dec(",
        "        1,",
        "",
        "        2,",
        "    )",
        "    def next_fn(self):",
        "        return 1",
      ],
      head0: 8,
      expectedStart0: 3,
    },
    {
      name: "top-level multi-line decorator with internal blank line",
      lines: [
        "@dataclass(",
        "    frozen=True,",
        "",
        "    slots=True,",
        ")",
        "class C:",
        "    x: int",
      ],
      head0: 5,
      expectedStart0: 0,
    },
  ];
  for (const row of cases) {
    assert.strictEqual(
      mod.leadingTrivia.findAttachedLeadingTriviaStart(row.lines, row.head0, "python"),
      row.expectedStart0,
      row.name,
    );
  }
});

test("Loop 2 #2/#4: C# parameter modifiers and method name matching return type", () => {
  const ws = mkTempDir("c80-p3-cs-l2-");
  const csFile = writeFile(
    ws,
    "Api.cs",
    [
      "public class Foo {}",
      "public class Api {",
      "  public Foo Foo(int x) { return new Foo(); }",
      "  public Foo<int> Foo(string s) { return new Foo<int>(); }",
      "  public bool TryGet(out int value) { value = 0; return true; }",
      "  public bool Swap(ref int value) { return true; }",
      "  public bool Read(in int value) { return true; }",
      "  public bool Span(scoped ref readonly int value) { return true; }",
      "}",
      "",
    ].join("\n"),
  );
  const files = new Map([[csFile, fs.readFileSync(csFile, "utf8")]]);
  const fileExists = (f) => files.has(path.resolve(f));
  const readText = (f) => files.get(path.resolve(f));
  const raw = [
    { name: "Foo", kind: LSP_KIND.Method, containerName: "Api", location: { uri: pathToFileURL(csFile).href, range: lspRange(3, 13, 3, 16) } },
    { name: "Foo", kind: LSP_KIND.Method, containerName: "Api", location: { uri: pathToFileURL(csFile).href, range: lspRange(4, 18, 4, 21) } },
    { name: "TryGet", kind: LSP_KIND.Method, containerName: "Api", location: { uri: pathToFileURL(csFile).href, range: lspRange(5, 14, 5, 20) } },
    { name: "Swap", kind: LSP_KIND.Method, containerName: "Api", location: { uri: pathToFileURL(csFile).href, range: lspRange(6, 14, 6, 18) } },
    { name: "Read", kind: LSP_KIND.Method, containerName: "Api", location: { uri: pathToFileURL(csFile).href, range: lspRange(7, 14, 7, 18) } },
    { name: "Span", kind: LSP_KIND.Method, containerName: "Api", location: { uri: pathToFileURL(csFile).href, range: lspRange(8, 14, 8, 18) } },
  ];

  const cases = [
    { query: "Api.Foo(int)", expectLine: 3 },
    { query: "Api.Foo(string)", expectLine: 4 },
    { query: "Api.TryGet(out int)", expectLine: 5 },
    { query: "Api.Swap(ref int)", expectLine: 6 },
    { query: "Api.Read(in int)", expectLine: 7 },
    { query: "Api.Span(scoped ref readonly int)", expectLine: 8 },
    { query: "Api.TryGet(ref int)", expectLine: null },
  ];
  for (const row of cases) {
    const res = mod.findCore.normalizeWorkspaceSymbols({
      query: row.query,
      rawItems: raw,
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    if (row.expectLine === null) {
      assert.strictEqual(res.length, 0, `${row.query}: expected no match`);
    } else {
      assert.strictEqual(res.length, 1, `${row.query}: len`);
      assert.strictEqual(res[0].entry.line, row.expectLine, `${row.query}: line`);
    }
  }
});

test("Loop 2 #3: same-line import plus constant/static/macro/variable declarations are not swallowed into header", async () => {
  const ws = mkTempDir("c80-p3-same-l2-");
  const cases = [
    {
      name: "TS export const",
      file: "same.ts",
      languageId: "typescript",
      content: 'import { A } from "./a"; export const VAL = A;\n',
      symbols: [makeLspSymbol("VAL", 14, 1, 1, 1)],
      expectKind: "constant",
      expectSymbol: "VAL",
    },
    {
      name: "Rust pub const",
      file: "same_const.rs",
      languageId: "rust",
      content: "use std::fmt; pub const MAX: u32 = 1;\n",
      symbols: [makeLspSymbol("MAX", 14, 1, 1, 1)],
      expectKind: "constant",
      expectSymbol: "MAX",
    },
    {
      name: "Rust pub static",
      file: "same_static.rs",
      languageId: "rust",
      content: "use std::fmt; pub static FLAG: bool = true;\n",
      symbols: [makeLspSymbol("FLAG", 14, 1, 1, 1)],
      expectKind: "constant",
      expectSymbol: "FLAG",
    },
    {
      name: "Rust macro_rules!",
      file: "same_macro.rs",
      languageId: "rust",
      content: "use std::fmt; macro_rules! m { () => {} }\n",
      symbols: [makeLspSymbol("m", 12, 1, 1, 1)],
      expectKind: "function",
      expectSymbol: "m",
    },
    {
      name: "Python ALL_CAPS assignment with floor division",
      file: "same.py",
      languageId: "python",
      content: "import os; X = 4 // 2\n",
      symbols: [makeLspSymbol("X", 13, 1, 1, 1)],
      expectKind: "constant",
      expectSymbol: "X",
    },
    {
      name: "Python lowercase variable assignment",
      file: "same_var.py",
      languageId: "python",
      content: "import os; cur_name = os.name\n",
      symbols: [makeLspSymbol("cur_name", 13, 1, 1, 1)],
      expectKind: "variable",
      expectSymbol: "cur_name",
    },
    {
      name: "Python annotated assignment",
      file: "same_ann.py",
      languageId: "python",
      content: "import os; NAME: str = os.name\n",
      symbols: [makeLspSymbol("NAME", 13, 1, 1, 1)],
      expectKind: "constant",
      expectSymbol: "NAME",
    },
  ];
  for (const row of cases) {
    const abs = writeFile(ws, row.file, row.content);
    const ex = { documentSymbols: async () => row.symbols };
    const out = await mod.bodyCore.bodyWithExtractor(ex, {
      file: abs,
      languageId: row.languageId,
      target: { kind: "line", line: 1 },
      noDoc: false,
      maxLines: 0,
      workspaceRoot: ws,
    });
    assert.strictEqual(out.status, "ok", `${row.name}: status`);
    assert.strictEqual(out.result.kind, row.expectKind, `${row.name}: kind`);
    assert.strictEqual(out.result.symbol, row.expectSymbol, `${row.name}: symbol`);
  }
});

test("Loop 2 #6/#8: C# multi-line return type doc attachment and isBlankOrCommentGapLine deref rejection", async () => {
  const ws = mkTempDir("c80-p3-cs-ret-");
  const cases = [
    {
      name: "public static async Task<Foo>\\nBarAsync()",
      file: "Async.cs",
      content: [
        "class C {",
        "  /// <summary>Doc</summary>",
        "  [Fact]",
        "  public static async Task<Foo>",
        "  BarAsync() {}",
        "}",
      ].join("\n"),
      classEnd: 6,
      methodName: "BarAsync",
      methodLine: 5,
    },
    {
      name: "public void\\nRun()",
      file: "Void.cs",
      content: [
        "class C {",
        "  /// <summary>Doc</summary>",
        "  public void",
        "  Run() {}",
        "}",
      ].join("\n"),
      classEnd: 5,
      methodName: "Run",
      methodLine: 4,
    },
    {
      name: "public (int, string)\\nGetPair()",
      file: "Tuple.cs",
      content: [
        "class C {",
        "  /// <summary>Doc</summary>",
        "  public (int, string)",
        "  GetPair() { return (1, \"a\"); }",
        "}",
      ].join("\n"),
      classEnd: 5,
      methodName: "GetPair",
      methodLine: 4,
    },
  ];
  for (const row of cases) {
    const abs = writeFile(ws, row.file, row.content);
    const ex = {
      documentSymbols: async () => [
        makeLspSymbol("C", LSP_KIND.Class, 1, row.classEnd, 1, [
          makeLspSymbol(row.methodName, LSP_KIND.Method, row.methodLine, row.methodLine, row.methodLine),
        ]),
      ],
    };
    const out = await mod.addressing.resolveAnySymbolTarget(ex, abs, { kind: "line", line: 2 }, "lsp", "csharp");
    assert.strictEqual(out.status, "ok", row.name);
    assert.strictEqual(out.target.symbol, `C.${row.methodName}`, row.name);
  }

  // Statement/header lines must NOT be treated as C# return-type continuations.
  for (const bad of ["  public int X = 1;", "  public class Inner {", "  public void Prev() {}"]) {
    const lines = ["class C {", "  /// <summary>Doc</summary>", bad, "  Run() {}", "}"];
    assert.strictEqual(mod.leadingTrivia.findAttachedLeadingTriviaStart(lines, 3, "csharp"), 3, bad);
  }

  // isBlankOrCommentGapLine rejects dereference statements while keeping comment interiors.
  assert.strictEqual(mod.leadingTrivia.isBlankOrCommentGapLine("*ptr = 1;", "rust"), false);
  assert.strictEqual(mod.leadingTrivia.isBlankOrCommentGapLine("*foo;", "rust"), false);
  assert.strictEqual(mod.leadingTrivia.isBlankOrCommentGapLine(" * doc line", "rust"), true);
  assert.strictEqual(mod.leadingTrivia.isBlankOrCommentGapLine(" *\tdoc line", "rust"), true);
  assert.strictEqual(mod.leadingTrivia.isBlankOrCommentGapLine(" *", "rust"), true);
  assert.strictEqual(mod.leadingTrivia.isBlankOrCommentGapLine(" */", "rust"), true);
});
