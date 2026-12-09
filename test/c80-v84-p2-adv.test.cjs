"use strict";

// Adversarial failing proof tests for session-v84 Phase 2 (Loop 1).
// Every test reproduces a concrete, empirically verified defect in Phase 2
// C# semantic precision across addressing, shape, outline, body, callers, and pack.
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p2-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = path.resolve(__dirname, "..");
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const bundleCleanups = [];
const tempDirs = [];

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const cleanup of bundleCleanups) {
    try {
      cleanup();
    } catch {
      // ignore cleanup failures
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c84p2-adv",
  `
export * as addressing from "../src/cli/addressing";
export * as outlineCore from "../src/cli/outlineCore";
export * as shapeCore from "../src/cli/shapeCore";
export * as bodyCore from "../src/cli/bodyCore";
export * as callersCore from "../src/cli/callersCore";
export * as packCore from "../src/cli/packCore";
export * as roslynDiscovery from "../src/cli/roslynDiscovery";
`,
);
bundleCleanups.push(cleanupBundle);

const { addressing, outlineCore, shapeCore, bodyCore, callersCore, packCore, roslynDiscovery } = mod;

// ---------------------------------------------------------------------------
// P2-F1: Real Roslyn field/const/event DocumentSymbol ranges start at the
// VariableDeclaratorSyntax name (after `public readonly int `), tripping
// `isInlineChild` in outlineCore.ts and corrupting exported, signature, & doc.
// ---------------------------------------------------------------------------

test("P2-F1: C# outline preserves exported=true, full signature, and XML doc on real Roslyn field/const/event ranges", async () => {
  const dir = mkTempDir("c84p2-adv-f1-");
  const filePath = path.join(dir, "Snapshot.cs");
  const src = [
    "using System;",
    "namespace Demo;",
    "",
    "public sealed class Snapshot",
    "{",
    "    /// <summary>Public field doc.</summary>",
    '    [Obsolete("field")]',
    "    public readonly int MaxItems = 10;",
    "    public readonly bool Stopped;",
    "    public const int DefaultCap = 4;",
    "    public event Action? Changed;",
    "    private int _count;",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);

  // Exact wire shape emitted by real Roslyn 11.10.7:
  // fields (kind=8), consts (kind=14), and events (kind=24) have range.start at
  // the VariableDeclaratorSyntax identifier, NOT column 4.
  const rawSymbols = [
    {
      name: "Demo",
      detail: "Demo",
      kind: 3,
      range: { start: { line: 1, character: 0 }, end: { line: 12, character: 1 } },
      selectionRange: { start: { line: 1, character: 10 }, end: { line: 1, character: 14 } },
      children: [
        {
          name: "Snapshot",
          detail: "Snapshot",
          kind: 5,
          range: { start: { line: 3, character: 0 }, end: { line: 12, character: 1 } },
          selectionRange: { start: { line: 3, character: 20 }, end: { line: 3, character: 28 } },
          children: [
            {
              name: "MaxItems : int",
              detail: "MaxItems : int",
              kind: 8,
              range: { start: { line: 7, character: 24 }, end: { line: 7, character: 37 } },
              selectionRange: { start: { line: 7, character: 24 }, end: { line: 7, character: 32 } },
              children: [],
            },
            {
              name: "Stopped : bool",
              detail: "Stopped : bool",
              kind: 8,
              range: { start: { line: 8, character: 25 }, end: { line: 8, character: 32 } },
              selectionRange: { start: { line: 8, character: 25 }, end: { line: 8, character: 32 } },
              children: [],
            },
            {
              name: "DefaultCap : int",
              detail: "DefaultCap : int",
              kind: 14,
              range: { start: { line: 9, character: 21 }, end: { line: 9, character: 35 } },
              selectionRange: { start: { line: 9, character: 21 }, end: { line: 9, character: 31 } },
              children: [],
            },
            {
              name: "Changed : Action?",
              detail: "Changed : Action?",
              kind: 24,
              range: { start: { line: 10, character: 25 }, end: { line: 10, character: 32 } },
              selectionRange: { start: { line: 10, character: 25 }, end: { line: 10, character: 32 } },
              children: [],
            },
            {
              name: "_count : int",
              detail: "_count : int",
              kind: 8,
              range: { start: { line: 11, character: 16 }, end: { line: 11, character: 22 } },
              selectionRange: { start: { line: 11, character: 16 }, end: { line: 11, character: 22 } },
              children: [],
            },
          ],
        },
      ],
    },
  ];

  const fakeEx = { documentSymbols: async () => rawSymbols };
  const all = await outlineCore.outlineWithExtractor(fakeEx, {
    file: filePath,
    languageId: "csharp",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(all.status, "ok");
  const children = all.result.symbols[0].children;
  const byName = Object.fromEntries(children.map((c) => [c.name, c]));

  assert.strictEqual(byName.MaxItems.exported, true, "public readonly field MaxItems must be exported");
  assert.match(byName.MaxItems.signature, /^public readonly int MaxItems\b/, `lost modifiers/type: ${byName.MaxItems.signature}`);
  assert.strictEqual(byName.MaxItems.doc, "Public field doc.", "XML doc on public field must not be dropped");

  assert.strictEqual(byName.Stopped.exported, true, "public readonly field Stopped must be exported");
  assert.match(byName.Stopped.signature, /^public readonly bool Stopped\b/, `lost modifiers/type: ${byName.Stopped.signature}`);

  assert.strictEqual(byName.DefaultCap.exported, true, "public const DefaultCap must be exported");
  assert.match(byName.DefaultCap.signature, /^public const int DefaultCap\b/, `lost modifiers/type: ${byName.DefaultCap.signature}`);

  assert.strictEqual(byName.Changed.exported, true, "public event Changed must be exported");
  assert.match(byName.Changed.signature, /^public event Action\? Changed\b/, `lost modifiers/type: ${byName.Changed.signature}`);

  assert.strictEqual(byName._count.exported, false, "private field _count must stay non-exported");
  assert.match(byName._count.signature, /^private int _count\b/, `lost modifiers/type: ${byName._count.signature}`);

  const exportedOnly = await outlineCore.outlineWithExtractor(fakeEx, {
    file: filePath,
    languageId: "csharp",
    exportedOnly: true,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(exportedOnly.status, "ok");
  const expNames = exportedOnly.result.symbols[0].children.map((c) => c.name);
  assert.deepStrictEqual(expNames, ["MaxItems", "Stopped", "DefaultCap", "Changed"]);
});

// ---------------------------------------------------------------------------
// P2-F2: Global-namespace partial types across files receive Roslyn
// containerName `"<File>.cs - <Project> (<TFM>)"`, causing false ambiguity.
// ---------------------------------------------------------------------------

test("P2-F2: parseRoslynContainerName and resolveCSharpTypeByName group global-namespace partial types across files", async () => {
  assert.strictEqual(
    addressing.parseRoslynContainerName("GlobalPartial1.cs - Edge (net10.0)"),
    "",
    "Roslyn partial file-project containerName must parse to empty container, not leak filename",
  );

  const dir = mkTempDir("c84p2-adv-f2-");
  const p1 = path.join(dir, "GlobalPartial1.cs");
  const p2 = path.join(dir, "GlobalPartial2.cs");
  fs.writeFileSync(p1, "public partial class GlobalPart\n{\n    public int A => 1;\n}\n");
  fs.writeFileSync(p2, "public partial class GlobalPart\n{\n    public int B => 2;\n}\n");

  const fakeEx = {
    workspaceSymbols: async () => [
      {
        name: "GlobalPart",
        kind: 5,
        containerName: "GlobalPartial1.cs - Edge (net10.0)",
        location: {
          uri: pathToFileURL(p1).href,
          range: { start: { line: 0, character: 21 }, end: { line: 0, character: 31 } },
        },
      },
      {
        name: "GlobalPart",
        kind: 5,
        containerName: "GlobalPartial2.cs - Edge (net10.0)",
        location: {
          uri: pathToFileURL(p2).href,
          range: { start: { line: 0, character: 21 }, end: { line: 0, character: 31 } },
        },
      },
    ],
  };

  const resolved = await addressing.resolveCSharpTypeByName(fakeEx, "GlobalPart", undefined, dir);
  assert.strictEqual(
    resolved.status,
    "ok",
    `global-namespace partial type must resolve cleanly, got: ${JSON.stringify(resolved)}`,
  );
  assert.strictEqual(resolved.cursor.uri, pathToFileURL(p1).href);
});

// ---------------------------------------------------------------------------
// P2-F3: C# 8+ explicitly-typed `using Type x = expr;` declarations are real
// usages, NOT `using` import directives, and must not be dropped by --usages.
// ---------------------------------------------------------------------------

test("P2-F3: isImportLine & callers --usages do not drop C# 8+ explicitly-typed using declarations", async () => {
  assert.strictEqual(
    callersCore.isImportLine("using MyRes r = MyRes.Open();", "csharp"),
    false,
    "explicitly-typed C# 8 using declaration is NOT an import directive",
  );
  assert.strictEqual(
    callersCore.isImportLine("using System.IO.MemoryStream ms = CreateStream();", "csharp"),
    false,
    "qualified-type C# 8 using declaration is NOT an import directive",
  );
  assert.strictEqual(
    addressing.isImportDeclarationLine("using MyRes r = MyRes.Open();", "csharp"),
    false,
    "isImportDeclarationLine must not classify C# 8 using declarations as imports",
  );
  // Real using directives must still match true:
  assert.strictEqual(callersCore.isImportLine("using System;", "csharp"), true);
  assert.strictEqual(callersCore.isImportLine("global using System.Text;", "csharp"), true);
  assert.strictEqual(callersCore.isImportLine("using static System.Math;", "csharp"), true);
  assert.strictEqual(callersCore.isImportLine("using Alias = Foo.Bar;", "csharp"), true);

  const dir = mkTempDir("c84p2-adv-f3-");
  const filePath = path.join(dir, "UsingDecl.cs");
  const src = [
    "using System;",
    "namespace Demo;",
    "public sealed class MyRes : IDisposable",
    "{",
    "    public void Dispose() {}",
    "    public static MyRes Open() => new MyRes();",
    "}",
    "public static class Caller",
    "{",
    "    public static void Run()",
    "    {",
    "        using MyRes r = MyRes.Open();",
    "        _ = r;",
    "    }",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);
  const uri = pathToFileURL(filePath).href;

  const fakeEx = {
    documentSymbols: async () => [
      {
        name: "MyRes",
        kind: 5,
        range: { start: { line: 2, character: 0 }, end: { line: 6, character: 1 } },
        selectionRange: { start: { line: 2, character: 20 }, end: { line: 2, character: 25 } },
        children: [
          {
            name: "Open() : MyRes",
            kind: 6,
            range: { start: { line: 5, character: 4 }, end: { line: 5, character: 46 } },
            selectionRange: { start: { line: 5, character: 24 }, end: { line: 5, character: 28 } },
            children: [],
          },
        ],
      },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [
      {
        name: "MyRes.Open()",
        kind: 6,
        uri,
        range: { start: { line: 5, character: 4 }, end: { line: 5, character: 46 } },
        selectionRange: { start: { line: 5, character: 24 }, end: { line: 5, character: 28 } },
      },
    ],
    incomingCalls: async () => [],
    references: async () => [
      { uri, line: 11, character: 30, endLine: 11, endCharacter: 34 },
    ],
  };

  const out = await callersCore.callersWithExtractor(fakeEx, {
    file: filePath,
    languageId: "csharp",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "MyRes.Open" },
    usages: true,
    reach: false,
    maxCallers: 50,
    restoreHealth: { restored: true, unrestoredProjects: [] },
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.usages.length,
    1,
    `call site on 'using MyRes r = MyRes.Open();' must appear in usages, got ${JSON.stringify(out.result.usages)}`,
  );
  assert.match(out.result.usages[0].text, /using MyRes r = MyRes\.Open\(\);/);
});

// ---------------------------------------------------------------------------
// P2-F4: C# shape emits WRONG importLine (`using Alpha;` instead of `using Beta;`)
// for multi-namespace files and for `record struct` / `record class`.
// ---------------------------------------------------------------------------

test("P2-F4: C# shape emits the cursor's true enclosing namespace (Beta) in multi-namespace files and record structs", async () => {
  const dir = mkTempDir("c84p2-adv-f4-");
  const filePath = path.join(dir, "MultiNs.cs");
  const src = [
    "namespace Alpha",
    "{",
    "    public record Written(int A);",
    "    public class Other {}",
    "}",
    "",
    "namespace Beta",
    "{",
    "    public record Written(string B);",
    "    public readonly record struct Coord(int X, int Y);",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);
  const uri = pathToFileURL(filePath).href;

  const makeFakeEx = (hoverSig) => ({
    completeMembers: async () => [],
    hoverSurface: async () => ({ signature: hoverSig }),
    definition: async (c) => ({
      uri: c.uri,
      range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 5 },
    }),
    example: async () => undefined,
    qualifyImport: async () => undefined,
    membersOfType: async () => [],
    documentSymbols: async () => [],
  });

  const writtenRes = await shapeCore.shapeWithExtractor(
    makeFakeEx("record Beta.Written"),
    "csharp",
    { typeName: "Beta.Written", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri, line: 8, character: 18 } }),
  );
  assert.strictEqual(writtenRes.status, "ok");
  assert.strictEqual(
    writtenRes.shape.importLine,
    "using Beta;",
    `Beta.Written must emit 'using Beta;', got ${JSON.stringify(writtenRes.shape.importLine)}`,
  );

  const coordRes = await shapeCore.shapeWithExtractor(
    makeFakeEx("readonly record struct Beta.Coord"),
    "csharp",
    { typeName: "Beta.Coord", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri, line: 9, character: 34 } }),
  );
  assert.strictEqual(coordRes.status, "ok");
  assert.strictEqual(
    coordRes.shape.importLine,
    "using Beta;",
    `Beta.Coord (record struct) must emit 'using Beta;', got ${JSON.stringify(coordRes.shape.importLine)}`,
  );
});

// ---------------------------------------------------------------------------
// P2-F5: Generic-arity overloads (`Create<T>()` vs `Create()`), comparison/shift
// operators (`operator <`, `operator <=`, `operator <<`), and overloaded operators
// (`operator +`) break `outline` -> `body`/`callers` round-trip.
// ---------------------------------------------------------------------------

test("P2-F5: generic-arity overloads, comparison/shift operators, and overloaded operators round-trip outline -> body/callers", async () => {
  // 1. parseCSharpDocSymbolName must not treat `<` in `operator <` / `operator <=` / `operator <<` as a generic opener
  const ltParsed = addressing.parseCSharpDocSymbolName("operator <(Tricky, Tricky) : bool");
  assert.strictEqual(ltParsed.bareName, "operator <", `operator < corrupted to ${JSON.stringify(ltParsed.bareName)}`);
  assert.strictEqual(ltParsed.paramList, "(Tricky, Tricky)");

  const leParsed = addressing.parseCSharpDocSymbolName("operator <=(Tricky, Tricky) : bool");
  assert.strictEqual(leParsed.bareName, "operator <=", `operator <= corrupted to ${JSON.stringify(leParsed.bareName)}`);
  assert.strictEqual(leParsed.paramList, "(Tricky, Tricky)");

  const shlParsed = addressing.parseCSharpDocSymbolName("operator <<(Tricky, int) : Tricky");
  assert.strictEqual(shlParsed.bareName, "operator <<", `operator << corrupted to ${JSON.stringify(shlParsed.bareName)}`);
  assert.strictEqual(shlParsed.paramList, "(Tricky, int)");

  // 2. Full outline -> body & callers round-trip on generic-arity overloads + operators
  const dir = mkTempDir("c84p2-adv-f5-");
  const filePath = path.join(dir, "Ops.cs");
  const src = [
    "namespace Demo;",
    "public sealed class Tricky",
    "{",
    "    public T Create<T>() where T : new() => new T();",
    "    public object Create() => new object();",
    "    public static bool operator <(Tricky a, Tricky b) => false;",
    "    public static bool operator <=(Tricky a, Tricky b) => true;",
    "    public static Tricky operator +(Tricky a, Tricky b) => a;",
    "    public static Tricky operator +(Tricky a, int n) => a;",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);

  const rawSymbols = [
    {
      name: "Tricky",
      detail: "Tricky",
      kind: 5,
      range: { start: { line: 1, character: 0 }, end: { line: 9, character: 1 } },
      selectionRange: { start: { line: 1, character: 20 }, end: { line: 1, character: 26 } },
      children: [
        {
          name: "Create<T>() : T",
          detail: "Create<T>() : T",
          kind: 6,
          range: { start: { line: 3, character: 4 }, end: { line: 3, character: 52 } },
          selectionRange: { start: { line: 3, character: 13 }, end: { line: 3, character: 19 } },
          children: [],
        },
        {
          name: "Create() : object",
          detail: "Create() : object",
          kind: 6,
          range: { start: { line: 4, character: 4 }, end: { line: 4, character: 43 } },
          selectionRange: { start: { line: 4, character: 18 }, end: { line: 4, character: 24 } },
          children: [],
        },
        {
          name: "operator <(Tricky, Tricky) : bool",
          detail: "operator <(Tricky, Tricky) : bool",
          kind: 25,
          range: { start: { line: 5, character: 4 }, end: { line: 5, character: 63 } },
          selectionRange: { start: { line: 5, character: 32 }, end: { line: 5, character: 33 } },
          children: [],
        },
        {
          name: "operator <=(Tricky, Tricky) : bool",
          detail: "operator <=(Tricky, Tricky) : bool",
          kind: 25,
          range: { start: { line: 6, character: 4 }, end: { line: 6, character: 63 } },
          selectionRange: { start: { line: 6, character: 32 }, end: { line: 6, character: 34 } },
          children: [],
        },
        {
          name: "operator +(Tricky, Tricky) : Tricky",
          detail: "operator +(Tricky, Tricky) : Tricky",
          kind: 25,
          range: { start: { line: 7, character: 4 }, end: { line: 7, character: 61 } },
          selectionRange: { start: { line: 7, character: 34 }, end: { line: 7, character: 35 } },
          children: [],
        },
        {
          name: "operator +(Tricky, int) : Tricky",
          detail: "operator +(Tricky, int) : Tricky",
          kind: 25,
          range: { start: { line: 8, character: 4 }, end: { line: 8, character: 58 } },
          selectionRange: { start: { line: 8, character: 34 }, end: { line: 8, character: 35 } },
          children: [],
        },
      ],
    },
  ];
  const fakeEx = { documentSymbols: async () => rawSymbols };

  const out = await outlineCore.outlineWithExtractor(fakeEx, {
    file: filePath,
    languageId: "csharp",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");
  const children = out.result.symbols[0].children;
  const qNames = children.map((c) => c.qualifiedName);
  assert.strictEqual(
    new Set(qNames).size,
    children.length,
    `every overload/operator must emit a unique qualifiedName, got: ${JSON.stringify(qNames)}`,
  );

  for (const sym of children) {
    const b = await bodyCore.bodyWithExtractor(fakeEx, {
      file: filePath,
      languageId: "csharp",
      target: { kind: "symbol", symbolSpec: sym.qualifiedName },
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(
      b.status,
      "ok",
      `outline qualifiedName '${sym.qualifiedName}' failed body round-trip: ${JSON.stringify(b)}`,
    );
    assert.strictEqual(b.result.defLine, sym.defLine);
    if (sym.kind === "method") {
      const ca = await addressing.resolveCallableTarget(
        fakeEx,
        filePath,
        { kind: "symbol", symbolSpec: sym.qualifiedName },
        "lsp",
        "csharp",
      );
      assert.strictEqual(
        ca.status,
        "ok",
        `outline qualifiedName '${sym.qualifiedName}' failed callers target round-trip: ${JSON.stringify(ca)}`,
      );
      assert.strictEqual(ca.target.defLine, sym.defLine);
    }
  }
});

// ---------------------------------------------------------------------------
// P2-F6: C# verbatim strings `@"\"`, `<` operators, and block-bodied properties
// leak bodies in findCSharpTopLevelArrow, extractCompactSignature, & trimSignatureTail.
// ---------------------------------------------------------------------------

test("P2-F6: verbatim strings @\"\\\" and operator < stop at => and block properties stop at { without leaking bodies", () => {
  const verbatimMethod = '    public string Join(string sep = @"\\") => sep + "SECRET_BODY";';
  const arrowIdx = outlineCore.findCSharpTopLevelArrow(verbatimMethod);
  assert.ok(arrowIdx > 0, `findCSharpTopLevelArrow missed => after verbatim string @\"\\\"`);
  assert.strictEqual(verbatimMethod.slice(0, arrowIdx).trim(), 'public string Join(string sep = @"\\")');

  const compactVerbatim = outlineCore.extractCompactSignature([verbatimMethod], 0, 0, "method", "csharp", "Join");
  assert.strictEqual(compactVerbatim, 'public string Join(string sep = @"\\")');

  const trimmedVerbatim = packCore.trimSignatureTail(verbatimMethod, "csharp");
  assert.strictEqual(trimmedVerbatim, 'public string Join(string sep = @"\\")');

  const opLt = "    public static bool operator <(Tricky a, Tricky b) => a.GetHashCode() < b.GetHashCode();";
  const opArrowIdx = outlineCore.findCSharpTopLevelArrow(opLt);
  assert.ok(opArrowIdx > 0, "findCSharpTopLevelArrow missed => on operator <");
  assert.strictEqual(opLt.slice(0, opArrowIdx).trim(), "public static bool operator <(Tricky a, Tricky b)");

  const compactOpLt = outlineCore.extractCompactSignature([opLt], 0, 0, "other", "csharp", "operator <");
  assert.strictEqual(compactOpLt, "public static bool operator <(Tricky a, Tricky b)");

  const trimmedOpLt = packCore.trimSignatureTail(opLt, "csharp");
  assert.strictEqual(trimmedOpLt, "public static bool operator <(Tricky a, Tricky b)");

  const blockProp = "public int ComplexProp\n{\n    get { var leaf = new Leaf(); return leaf.Code; }\n}";
  const trimmedProp = packCore.trimSignatureTail(blockProp, "csharp");
  assert.strictEqual(
    trimmedProp,
    "public int ComplexProp",
    `trimSignatureTail must stop before '{' on C# block-bodied properties, got: ${JSON.stringify(trimmedProp)}`,
  );
});

// ---------------------------------------------------------------------------
// P2-F7: inspectCSharpTypeAtLine misses single-line namespaces/nested types and
// corrupts brace depth on C# 11+ interpolated strings containing nested quotes.
// ---------------------------------------------------------------------------

test("P2-F7: inspectCSharpTypeAtLine handles single-line ns/nested types and interpolated strings with nested quotes", async () => {
  // 1. Single-line namespace
  const singleNsSrc = "namespace InlineNs { public class OneLine { public int X; } }\n";
  const info1 = addressing.inspectCSharpTypeAtLine(singleNsSrc, 0, "OneLine");
  assert.strictEqual(info1.namespace, "InlineNs", `expected namespace InlineNs, got ${JSON.stringify(info1)}`);

  // 2. Single-line nested type
  const singleNestedSrc = [
    "namespace InlineNested",
    "{",
    "    public abstract record Op { public sealed record Write(long Id) : Op; }",
    "}",
    "",
  ].join("\n");
  const info2 = addressing.inspectCSharpTypeAtLine(singleNestedSrc, 2, "Write");
  assert.strictEqual(info2.namespace, "InlineNested");
  assert.deepStrictEqual(info2.outerTypes, ["Op"], `expected outerTypes ['Op'], got ${JSON.stringify(info2)}`);

  // 3. C# 11+ interpolated string with nested quoted brace
  const interpSrc = [
    "namespace MyApp",
    "{",
    "    public class Helper",
    "    {",
    '        public string Format(string? x) => $"val={x ?? "{"}";',
    "    }",
    "",
    "    public class AfterHelper",
    "    {",
    "        public int Value;",
    "    }",
    "}",
    "",
  ].join("\n");
  const info3 = addressing.inspectCSharpTypeAtLine(interpSrc, 7, "AfterHelper");
  assert.strictEqual(info3.namespace, "MyApp");
  assert.deepStrictEqual(
    info3.outerTypes,
    [],
    `AfterHelper is top-level in MyApp, not nested inside Helper: ${JSON.stringify(info3)}`,
  );
});

// ---------------------------------------------------------------------------
// P2-F8: extractCSharpXmlDocSummary smashes <see cref="X">text</see> words
// together and falls through self-closing <summary/> into <remarks>.
// ---------------------------------------------------------------------------

test("P2-F8: extractCSharpXmlDocSummary preserves <see cref> inner display text and respects empty <summary/>", () => {
  const withDisplayText = outlineCore.extractCSharpXmlDocSummary([
    '    /// <summary>See <see cref="Tricky">the tricky class</see> for details.</summary>',
  ]);
  assert.ok(
    withDisplayText !== undefined && !/Trickythe/.test(withDisplayText) && withDisplayText.includes("the tricky class"),
    `must not smash cref into display text, got: ${JSON.stringify(withDisplayText)}`,
  );

  const emptySummary = outlineCore.extractCSharpXmlDocSummary([
    "    /// <summary/>",
    "    /// <remarks>Remarks only, summary is empty.</remarks>",
  ]);
  assert.strictEqual(
    emptySummary,
    undefined,
    `empty self-closing <summary/> must not leak <remarks> as summary, got: ${JSON.stringify(emptySummary)}`,
  );
});

// ---------------------------------------------------------------------------
// P2-F9: shapeCore.ts nested subtype header & record primary params strip
// everything after `//` inside string literals (e.g. "https://...").
// ---------------------------------------------------------------------------

test("P2-F9: shapeCore preserves '//' inside string literals on nested subtype headers and record primary params", async () => {
  const dir = mkTempDir("c84p2-adv-f9-");
  const filePath = path.join(dir, "Urls.cs");
  const src = [
    "using System;",
    "namespace Demo;",
    "public abstract record UrlBase",
    "{",
    '    [Obsolete("see https://example.com")] public sealed record Child(string U = "https://x") : UrlBase;',
    "}",
    'public record Endpoint(string Url = "https://localhost");',
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);
  const uri = pathToFileURL(filePath).href;

  const docSymbols = [
    {
      name: "UrlBase",
      kind: 5,
      range: { start: { line: 2, character: 0 }, end: { line: 5, character: 1 } },
      selectionRange: { start: { line: 2, character: 23 }, end: { line: 2, character: 30 } },
      children: [
        {
          name: "Child",
          kind: 5,
          range: { start: { line: 4, character: 4 }, end: { line: 4, character: 105 } },
          selectionRange: { start: { line: 4, character: 64 }, end: { line: 4, character: 69 } },
          children: [],
        },
      ],
    },
    {
      name: "Endpoint",
      kind: 5,
      range: { start: { line: 6, character: 0 }, end: { line: 6, character: 57 } },
      selectionRange: { start: { line: 6, character: 14 }, end: { line: 6, character: 22 } },
      children: [],
    },
  ];

  const makeFakeEx = (hoverSig) => ({
    completeMembers: async () => [],
    hoverSurface: async () => ({ signature: hoverSig }),
    definition: async (c) => ({
      uri: c.uri,
      range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 5 },
    }),
    example: async () => undefined,
    qualifyImport: async () => undefined,
    membersOfType: async () => [],
    documentSymbols: async () => docSymbols,
  });

  const urlBase = await shapeCore.shapeWithExtractor(
    makeFakeEx("record Demo.UrlBase"),
    "csharp",
    { typeName: "UrlBase", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri, line: 2, character: 23 } }),
  );
  assert.strictEqual(urlBase.status, "ok");
  assert.match(
    urlBase.shape.block,
    /Child\(string U = "https:\/\/x"\)/,
    `nested subtype header truncated at '//' inside string:\n${urlBase.shape.block}`,
  );

  const endpoint = await shapeCore.shapeWithExtractor(
    makeFakeEx("record Demo.Endpoint"),
    "csharp",
    { typeName: "Endpoint", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri, line: 6, character: 14 } }),
  );
  assert.strictEqual(endpoint.status, "ok");
  assert.match(
    endpoint.shape.block,
    /record Demo\.Endpoint\(string Url = "https:\/\/localhost"\)/,
    `record primary constructor params lost due to '//' inside string:\n${endpoint.shape.block}`,
  );
});

// ---------------------------------------------------------------------------
// Live Roslyn end-to-end confirmation (runs when real Roslyn + dist/c80.cjs exist)
// ---------------------------------------------------------------------------

test("P2-LIVE: real Roslyn end-to-end proof for F1 (fields), F2 (global partial), F3 (using decl usages), F4 (multi-ns importLine)", (t) => {
  const roslyn = roslynDiscovery.resolveRoslynServer();
  if (!roslyn.ok || !fs.existsSync(C80_BIN)) {
    t.skip("real Roslyn server or dist/c80.cjs unavailable");
    return;
  }

  const wsDir = mkTempDir("c84p2-adv-live-");
  const rtDir = mkTempDir("c84p2-adv-rt-");
  const runC80 = (args) => {
    const res = spawnSync(process.execPath, [C80_BIN, ...args], {
      cwd: wsDir,
      env: { ...process.env, C80_RUNTIME_DIR: rtDir },
      encoding: "utf8",
    });
    let json;
    try {
      json = JSON.parse(res.stdout);
    } catch {
      json = undefined;
    }
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
  };

  try {
    execFileSync("git", ["init", "-q"], { cwd: wsDir });
    fs.writeFileSync(
      path.join(wsDir, "LiveAdv.csproj"),
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
</Project>
`,
    );

    fs.writeFileSync(
      path.join(wsDir, "Fields.cs"),
      `namespace LiveAdv;
public sealed class Snap
{
    /// <summary>Live field doc.</summary>
    public readonly bool Stopped;
    public const int Cap = 4;
}
`,
    );

    fs.writeFileSync(path.join(wsDir, "GlobalP1.cs"), "public partial class GlobalP { public int A => 1; }\n");
    fs.writeFileSync(path.join(wsDir, "GlobalP2.cs"), "public partial class GlobalP { public int B => 2; }\n");

    fs.writeFileSync(
      path.join(wsDir, "Usages.cs"),
      `using System;
namespace LiveAdv;
public sealed class Res : IDisposable
{
    public void Dispose() {}
    public static Res Open() => new Res();
}
public static class Caller
{
    public static void Go()
    {
        using Res r = Res.Open();
        _ = r;
    }
}
`,
    );

    fs.writeFileSync(
      path.join(wsDir, "MultiNs.cs"),
      `namespace Alpha { public record Item(int A); }
namespace Beta { public record Item(string B); public readonly record struct Coord(int X, int Y); }
`,
    );

    const warm = runC80(["warm", "--lang", "csharp", "--json"]);
    assert.strictEqual(warm.status, 0, warm.stdout);

    // F1 live
    const out = runC80(["outline", "Fields.cs", "--exported", "--json"]);
    assert.strictEqual(out.status, 0, out.stdout);
    const snapChildren = out.json.result.symbols[0].children || [];
    const stopped = snapChildren.find((c) => c.name === "Stopped");
    assert.ok(stopped, `F1 live: public readonly field Stopped dropped from --exported: ${JSON.stringify(snapChildren)}`);
    assert.match(stopped.signature, /^public readonly bool Stopped\b/);
    assert.strictEqual(stopped.doc, "Live field doc.");

    // F2 live
    const gp = runC80(["shape", "GlobalP", "--json"]);
    assert.strictEqual(gp.status, 0, `F2 live: global partial refused: ${gp.stdout}`);

    // F3 live
    const cal = runC80(["callers", "Usages.cs::Res.Open", "--usages", "--json"]);
    assert.strictEqual(cal.status, 0, cal.stdout);
    assert.strictEqual(
      cal.json.result.usages.length,
      1,
      `F3 live: 'using Res r = Res.Open();' dropped from --usages: ${cal.stdout}`,
    );

    // F4 live
    const betaCoord = runC80(["shape", "Beta.Coord", "--json"]);
    assert.strictEqual(betaCoord.status, 0, betaCoord.stdout);
    assert.strictEqual(betaCoord.json.result.importLine, "using Beta;", `F4 live: wrong importLine: ${betaCoord.stdout}`);
  } finally {
    runC80(["stop", "--json"]);
  }
});
