"use strict";

// Implementation unit tests for session-v84 Phase 2 pure C# helpers:
//   - src/cli/addressing.ts (splitQualifiedCallableSpec, parseCSharpDocSymbolName,
//     parseCSharpTypeName, parseRoslynContainerName, stripLeadingCSharpAttributes,
//     inspectCSharpTypeAtLine, resolveCSharpTypeByName, formatCandidateSummary)
//   - src/cli/outlineCore.ts (extractCSharpXmlDocSummary, findCSharpTopLevelArrow,
//     extractCompactSignature, isCSharpExported)
//   - src/cli/shapeCore.ts (CS_CLI_STD_TYPE_NAMES, isNonWorkspaceCSharpUri,
//     appendCSharpNestedSubtypes)
//   - src/cli/bodyCore.ts (computeSymbolBodySpan C# doc + attribute preservation / --no-doc)
//   - src/cli/callersCore.ts (isImportLine C# using/global using vs using var/using ())
//   - src/cli/packCore.ts (trimSignatureTail C# => stop, minePackTypeCandidates BCL filtering)
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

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
  "c84p2-impl",
  `
export * as addressing from "../src/cli/addressing";
export * as outlineCore from "../src/cli/outlineCore";
export * as shapeCore from "../src/cli/shapeCore";
export * as bodyCore from "../src/cli/bodyCore";
export * as callersCore from "../src/cli/callersCore";
export * as packCore from "../src/cli/packCore";
`,
);
bundleCleanups.push(cleanupBundle);

const { addressing, outlineCore, shapeCore, bodyCore, callersCore, packCore } = mod;

// ---------------------------------------------------------------------------
// 1. src/cli/addressing.ts pure helpers
// ---------------------------------------------------------------------------

test("splitQualifiedCallableSpec splits only at depth 0 outside (), <>, []", () => {
  assert.deepStrictEqual(
    addressing.splitQualifiedCallableSpec("MemStore.Parse(System.ReadOnlySpan<byte>)"),
    { containers: ["MemStore"], name: "Parse(System.ReadOnlySpan<byte>)" },
  );
  assert.deepStrictEqual(
    addressing.splitQualifiedCallableSpec("Outer.Inner.Run(System.Collections.Generic.List<Foo.Bar>)"),
    { containers: ["Outer", "Inner"], name: "Run(System.Collections.Generic.List<Foo.Bar>)" },
  );
  assert.deepStrictEqual(
    addressing.splitQualifiedCallableSpec("Box<T>.Map<U>(Func<T, U>, T)"),
    { containers: ["Box"], name: "Map<U>(Func<T, U>, T)" },
  );
  assert.deepStrictEqual(
    addressing.splitQualifiedCallableSpec("(*Store).Save"),
    { containers: ["Store"], name: "Save" },
  );
  assert.deepStrictEqual(
    addressing.splitQualifiedCallableSpec("Store::insert"),
    { containers: ["Store"], name: "insert" },
  );
  assert.deepStrictEqual(
    addressing.splitQualifiedCallableSpec("Process(int)"),
    { containers: [], name: "Process(int)" },
  );
});

test("parseCSharpDocSymbolName and normalizeCSharpParamList strip generics, return types, and normalize whitespace", () => {
  assert.deepStrictEqual(addressing.parseCSharpDocSymbolName("Box<T>"), {
    bareName: "Box",
    typeParams: "<T>",
    overloadName: "Box",
    signatureLabel: "Box<T>",
  });
  assert.deepStrictEqual(addressing.parseCSharpDocSymbolName("Count : int"), {
    bareName: "Count",
    overloadName: "Count",
    signatureLabel: "Count : int",
  });
  assert.deepStrictEqual(addressing.parseCSharpDocSymbolName("Map<U>(Func<T, U>, T) : U"), {
    bareName: "Map",
    typeParams: "<U>",
    paramList: "(Func<T, U>, T)",
    overloadName: "Map(Func<T, U>, T)",
    signatureLabel: "Map<U>(Func<T, U>, T) : U",
  });
  assert.deepStrictEqual(addressing.parseCSharpDocSymbolName("Process( int ,  string ) : int"), {
    bareName: "Process",
    paramList: "(int, string)",
    overloadName: "Process(int, string)",
    signatureLabel: "Process( int ,  string ) : int",
  });
  assert.deepStrictEqual(addressing.parseCSharpDocSymbolName("Parse(global::System.ReadOnlySpan<byte>) : int"), {
    bareName: "Parse",
    paramList: "(global::System.ReadOnlySpan<byte>)",
    overloadName: "Parse(global::System.ReadOnlySpan<byte>)",
    signatureLabel: "Parse(global::System.ReadOnlySpan<byte>) : int",
  });
  assert.deepStrictEqual(addressing.parseCSharpDocSymbolName("Process", "(int, string)"), {
    bareName: "Process",
    paramList: "(int, string)",
    overloadName: "Process(int, string)",
    signatureLabel: "Process(int, string)",
  });
});

test("parseCSharpTypeName and parseRoslynContainerName handle generics, nested types, and multi-TFM parens", () => {
  assert.deepStrictEqual(addressing.parseCSharpTypeName("KvCore"), { leafName: "KvCore" });
  assert.deepStrictEqual(addressing.parseCSharpTypeName("Box<T>"), { leafName: "Box" });
  assert.deepStrictEqual(addressing.parseCSharpTypeName("CoreCompletion.Written"), {
    qualifier: "CoreCompletion",
    leafName: "Written",
  });
  assert.deepStrictEqual(addressing.parseCSharpTypeName("Result<T, E>.Ok"), {
    qualifier: "Result",
    leafName: "Ok",
  });
  assert.deepStrictEqual(addressing.parseCSharpTypeName("Dst.Core.SharedWidget"), {
    qualifier: "Dst.Core",
    leafName: "SharedWidget",
  });

  assert.strictEqual(addressing.parseRoslynContainerName("in Dst.Core (project Demo (net10.0))"), "Dst.Core");
  assert.strictEqual(addressing.parseRoslynContainerName("in Result<T, E> (project Atlas (net10.0))"), "Result");
  assert.strictEqual(addressing.parseRoslynContainerName("in CoreCompletion (project Demo (net8.0))"), "CoreCompletion");
  assert.strictEqual(addressing.parseRoslynContainerName("project Contoso.LocalDb (net9.0)"), "");
  assert.strictEqual(addressing.parseRoslynContainerName("in ThirdParty"), "ThirdParty");
  assert.strictEqual(addressing.parseRoslynContainerName(undefined), "");
});

test("stripLeadingCSharpAttributes handles brackets in strings, verbatim strings, and block comments", () => {
  assert.strictEqual(
    addressing.stripLeadingCSharpAttributes('[Obsolete("bad]value")] public void Run()'),
    "public void Run()",
  );
  assert.strictEqual(
    addressing.stripLeadingCSharpAttributes('/* note */ [Tag(@"raw""]")] [Pure] file class Hidden'),
    "file class Hidden",
  );
});

test("inspectCSharpTypeAtLine handles BOM, file-scoped & nested block namespaces, bodyless siblings, raw strings, and partial", () => {
  const bomFile = "\uFEFFnamespace Bom.Ns;\n\npublic sealed partial class Widget\n{\n}\n";
  assert.deepStrictEqual(addressing.inspectCSharpTypeAtLine(bomFile, 2, "Widget"), {
    namespace: "Bom.Ns",
    outerTypes: [],
    isPartial: true,
  });

  const nestedNsFile = [
    "namespace Outer.Root",
    "{",
    "    namespace Inner.Leaf",
    "    {",
    "        public abstract record CoreCompletion",
    "        {",
    '            private const string Trap = """',
    "namespace Fake {",
    "class FakeOuter {",
    '""";',
    "            public sealed record Written(int Bytes) : CoreCompletion;",
    "            public sealed record Failed(string Reason) : CoreCompletion;",
    "        }",
    "    }",
    "}",
  ].join("\n");

  assert.deepStrictEqual(addressing.inspectCSharpTypeAtLine(nestedNsFile, 10, "Written"), {
    namespace: "Outer.Root.Inner.Leaf",
    outerTypes: ["CoreCompletion"],
    isPartial: false,
  });
  // Semicolon on Written must not push Written onto outerTypes for sibling Failed.
  assert.deepStrictEqual(addressing.inspectCSharpTypeAtLine(nestedNsFile, 11, "Failed"), {
    namespace: "Outer.Root.Inner.Leaf",
    outerTypes: ["CoreCompletion"],
    isPartial: false,
  });
});

test("resolveCSharpTypeByName filters kinds, deduplicates multi-TFM, groups same-ns partials, and refuses real collisions with labels", async () => {
  const ws = mkTempDir("c84p2-impl-ws-");
  const partA = path.join(ws, "MemStore.PartA.cs");
  const partB = path.join(ws, "MemStore.PartB.cs");
  const splitA = path.join(ws, "SplitA.cs");
  const splitB = path.join(ws, "SplitB.cs");
  const mixA = path.join(ws, "MixA.cs");
  const mixB = path.join(ws, "MixB.cs");
  const compA = path.join(ws, "CoreCompletion.cs");
  const compB = path.join(ws, "Completion.cs");

  const files = new Map([
    [partA, "namespace Dst.Core;\npublic partial class MemStore { }\n"],
    [partB, "namespace Dst.Core;\npublic partial class MemStore { }\n"],
    [splitA, "namespace Dst.Core;\npublic partial class Split { }\n"],
    [splitB, "namespace Dst.Alt;\npublic partial class Split { }\n"],
    [mixA, "namespace Dst.Core;\npublic partial class Mix { }\n"],
    [mixB, "namespace Dst.Core;\npublic class Mix { }\n"],
    [compA, "namespace Dst.Core;\npublic abstract record CoreCompletion {\n    public sealed record Written(int Bytes);\n}\n"],
    [compB, "namespace Dst.Core;\npublic abstract record Completion {\n    public sealed record Written(int Bytes);\n}\n"],
  ]);
  for (const [p, src] of files) {
    fs.writeFileSync(p, src, "utf8");
  }

  const uri = (p) => pathToFileURL(p).href;
  const loc = (p, line, ch = 21) => ({ uri: uri(p), range: { start: { line, character: ch }, end: { line, character: ch + 5 } } });

  const symbolsByQuery = {
    MemStore: [
      // Non-type kinds ignored + multi-TFM dupe + PartB before PartA
      { name: "MemStore", kind: 9, containerName: "in MemStore (project Demo (net10.0))", location: loc(partA, 1, 4) },
      { name: "MemStore", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: loc(partB, 1, 21) },
      { name: "MemStore", kind: 5, containerName: "in Dst.Core (project Demo (net8.0))", location: loc(partB, 1, 21) },
      { name: "MemStore", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: loc(partA, 1, 21) },
    ],
    Split: [
      { name: "Split", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: loc(splitA, 1, 21) },
      { name: "Split", kind: 5, containerName: "in Dst.Alt (project Demo (net10.0))", location: loc(splitB, 1, 21) },
    ],
    Mix: [
      { name: "Mix", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: loc(mixA, 1, 21) },
      { name: "Mix", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: loc(mixB, 1, 13) },
    ],
    Written: [
      { name: "Written", kind: 5, containerName: "in CoreCompletion (project Demo (net10.0))", location: loc(compA, 2, 25) },
      { name: "Written", kind: 5, containerName: "in Completion (project Demo (net10.0))", location: loc(compB, 2, 25) },
    ],
  };

  const fakeEx = { workspaceSymbols: async (q) => symbolsByQuery[q] ?? [] };
  const readFn = (p) => files.get(p);

  // Same-namespace partials group deterministically (PartA < PartB)
  const partDefault = await addressing.resolveCSharpTypeByName(fakeEx, "MemStore", undefined, ws, readFn);
  assert.strictEqual(partDefault.status, "ok");
  assert.strictEqual(partDefault.cursor.uri, uri(partA));

  // --file selects PartB
  const partSelB = await addressing.resolveCSharpTypeByName(fakeEx, "MemStore", partB, ws, readFn);
  assert.strictEqual(partSelB.status, "ok");
  assert.strictEqual(partSelB.cursor.uri, uri(partB));

  // Cross-namespace partials refuse
  const splitRes = await addressing.resolveCSharpTypeByName(fakeEx, "Split", undefined, ws, readFn);
  assert.strictEqual(splitRes.status, "ambiguous");
  assert.strictEqual(splitRes.candidates.length, 2);

  // Mixed partial + non-partial refuse
  const mixRes = await addressing.resolveCSharpTypeByName(fakeEx, "Mix", undefined, ws, readFn);
  assert.strictEqual(mixRes.status, "ambiguous");
  assert.strictEqual(mixRes.candidates.length, 2);

  // Nested collision carries container-qualified labels and disambiguates via Outer.Inner
  const writtenAmbig = await addressing.resolveCSharpTypeByName(fakeEx, "Written", undefined, ws, readFn);
  assert.strictEqual(writtenAmbig.status, "ambiguous");
  const summary = addressing.formatCandidateSummary(writtenAmbig.candidates);
  assert.ok(summary.includes("(Dst.Core.CoreCompletion.Written)"), `unexpected summary: ${summary}`);
  assert.ok(summary.includes("(Dst.Core.Completion.Written)"), `unexpected summary: ${summary}`);

  const writtenQual = await addressing.resolveCSharpTypeByName(fakeEx, "CoreCompletion.Written", undefined, ws, readFn);
  assert.strictEqual(writtenQual.status, "ok");
  assert.strictEqual(writtenQual.cursor.uri, uri(compA));
});

// ---------------------------------------------------------------------------
// 2. src/cli/outlineCore.ts pure helpers
// ---------------------------------------------------------------------------

test("extractCSharpXmlDocSummary strips XML tags, preserves see/paramref targets, keeps first para, and caps at 240 chars", () => {
  const doc = outlineCore.extractCSharpXmlDocSummary([
    "/// <summary>",
    '/// <para>Returns <see cref="T:Dst.Core.CoreRefusal"/> for <paramref name="key"/> when <see langword="null"/>.</para>',
    "/// <para>Second paragraph must never appear.</para>",
    "/// </summary>",
  ]);
  assert.strictEqual(doc, "Returns Dst.Core.CoreRefusal for key when null.");

  const longText = "A".repeat(320);
  const capped = outlineCore.extractCSharpXmlDocSummary([`/// <summary>${longText}</summary>`]);
  assert.ok(capped.length <= 240 && capped.endsWith("..."), `expected <= 240 capped string, got len=${capped.length}`);
});

test("findCSharpTopLevelArrow and extractCompactSignature stop at top-level => on C# properties and methods", () => {
  assert.strictEqual(
    outlineCore.extractCompactSignature(["public int Count => _items.Count;"], 0, 0, "field", "csharp", "Count"),
    "public int Count",
  );
  assert.strictEqual(
    outlineCore.extractCompactSignature(["public int Double(int x) => x * 2;"], 0, 0, "method", "csharp", "Double"),
    "public int Double(int x)",
  );
  assert.strictEqual(
    outlineCore.extractCompactSignature(
      ["public int Apply(Func<int, int> fn) => fn(42);"],
      0,
      0,
      "method",
      "csharp",
      "Apply",
    ),
    "public int Apply(Func<int, int> fn)",
  );
  assert.strictEqual(
    outlineCore.extractCompactSignature(
      ["public int Run(Func<int, int> fn = x => x + 1) => fn(0);"],
      0,
      0,
      "method",
      "csharp",
      "Run",
    ),
    "public int Run(Func<int, int> fn = x => x + 1)",
  );
  assert.strictEqual(
    outlineCore.extractCompactSignature(['public string Arrow() => "=>";'], 0, 0, "method", "csharp", "Arrow"),
    "public string Arrow()",
  );
});

test("isCSharpExported enforces C# accessibility modifiers, file-scoped types, and interface/enum defaults", () => {
  const pubClass = { kind: "class", exported: true };
  const privClass = { kind: "class", exported: false };
  const pubIface = { kind: "interface", exported: true };
  const pubEnum = { kind: "enum", exported: true };

  assert.strictEqual(outlineCore.isCSharpExported("public sealed class MemStore"), true);
  assert.strictEqual(outlineCore.isCSharpExported('[Obsolete("x")] public void Run()', pubClass), true);
  assert.strictEqual(outlineCore.isCSharpExported("protected virtual void OnFlush()", pubClass), true);
  assert.strictEqual(outlineCore.isCSharpExported("protected internal int Tag()", pubClass), true);
  assert.strictEqual(outlineCore.isCSharpExported("int Get(string key);", pubIface), true);
  assert.strictEqual(outlineCore.isCSharpExported("Stopped,", pubEnum), true);

  assert.strictEqual(outlineCore.isCSharpExported("private void Helper()", pubClass), false);
  assert.strictEqual(outlineCore.isCSharpExported("internal void Reset()", pubClass), false);
  assert.strictEqual(outlineCore.isCSharpExported("private protected void Secret()", pubClass), false);
  assert.strictEqual(outlineCore.isCSharpExported("void ImplicitPrivate()", pubClass), false);
  assert.strictEqual(outlineCore.isCSharpExported("class ImplicitInternal"), false);
  assert.strictEqual(outlineCore.isCSharpExported("internal class ExplicitInternal"), false);
  assert.strictEqual(outlineCore.isCSharpExported("file class FileScopedClass"), false);
  assert.strictEqual(outlineCore.isCSharpExported("file struct FileScopedStruct"), false);
  assert.strictEqual(outlineCore.isCSharpExported("file record FileScopedRecord(int X);"), false);
  assert.strictEqual(outlineCore.isCSharpExported("file interface IFileScoped"), false);
  assert.strictEqual(outlineCore.isCSharpExported("file enum FileScopedEnum"), false);
  assert.strictEqual(outlineCore.isCSharpExported("public void InsideInternal()", privClass), false);
});

// ---------------------------------------------------------------------------
// 3. src/cli/shapeCore.ts pure helpers
// ---------------------------------------------------------------------------

test("CS_CLI_STD_TYPE_NAMES, isNonWorkspaceCSharpUri, and appendCSharpNestedSubtypes behave cleanly", () => {
  for (const name of [
    "Random",
    "ImmutableArray",
    "ReadOnlyMemory",
    "IReadOnlySet",
    "Encoding",
    "Stopwatch",
    "TimeProvider",
    "BinaryPrimitives",
    "Regex",
    "JsonSerializer",
    "ConcurrentDictionary",
    "FileStream",
    "HttpClient",
    "CultureInfo",
    "StringComparison",
    "IDisposable",
    "IAsyncDisposable",
    "IEquatable",
    "IComparable",
  ]) {
    assert.ok(shapeCore.CS_CLI_STD_TYPE_NAMES.has(name), `missing BCL std type: ${name}`);
  }

  const ws = mkTempDir("c84p2-shape-ws-");
  const inside = pathToFileURL(path.join(ws, "src", "Payload.cs")).href;
  const outside = pathToFileURL(path.join(path.dirname(ws), "Outside.cs")).href;
  assert.strictEqual(shapeCore.isNonWorkspaceCSharpUri(inside, ws), false);
  assert.strictEqual(shapeCore.isNonWorkspaceCSharpUri(outside, ws), true);
  assert.strictEqual(shapeCore.isNonWorkspaceCSharpUri("roslyn-source-generated://0/Gen/Foo.g.cs", ws), true);
  assert.strictEqual(
    shapeCore.isNonWorkspaceCSharpUri("file:///tmp/MetadataAsSource/System.Private.CoreLib/Random.cs", ws),
    true,
  );
  assert.strictEqual(
    shapeCore.isNonWorkspaceCSharpUri("file:///tmp/%2FMetadataAsSource%2FRandom.cs", ws),
    true,
  );

  const expanded = shapeCore.appendCSharpNestedSubtypes(
    "class Dst.Core.CoreCompletion",
    [
      "public sealed record Written(int Bytes) : CoreCompletion;",
      "public sealed record Failed(string Reason) : CoreCompletion;",
    ],
    400,
  );
  assert.ok(expanded.includes("Written(int Bytes)"));
  assert.ok(expanded.includes("Failed(string Reason)"));

  const tight = shapeCore.appendCSharpNestedSubtypes(
    "class Dst.Core.CoreCompletion",
    [
      "public sealed record Written(int Bytes) : CoreCompletion;",
      "public sealed record Failed(string Reason) : CoreCompletion;",
    ],
    120,
  );
  assert.ok(tight.includes("Written(int Bytes)"));
  assert.ok(tight.includes("// ... 1 more"));
  assert.ok(tight.length <= 120, `expected <= 120 chars, got ${tight.length}`);
});

// ---------------------------------------------------------------------------
// 4. src/cli/bodyCore.ts, callersCore.ts, packCore.ts pure helpers
// ---------------------------------------------------------------------------

test("computeSymbolBodySpan preserves C# /// + [Attribute] by default and strips only comments on --no-doc", () => {
  const lines = [
    "public static class LogCodec",
    "{",
    "    /// <summary>",
    "    /// Encode frame.",
    "    /// </summary>",
    '    [Obsolete("legacy")]',
    '    [CustomTag("v1")]',
    "    public static byte[] Encode(string msg)",
    "    {",
    "        return Array.Empty<byte>();",
    "    }",
    "}",
  ];

  const withDoc = bodyCore.computeSymbolBodySpan(lines, {
    symbol: "Encode",
    defLine: 8,
    rangeStartLine: 6,
    rangeEndLine: 11,
    isCallable: true,
    languageId: "csharp",
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(withDoc.startLine, 3);
  assert.ok(withDoc.body.includes("/// Encode frame."));
  assert.ok(withDoc.body.includes('[Obsolete("legacy")]'));

  const noDoc = bodyCore.computeSymbolBodySpan(lines, {
    symbol: "Encode",
    defLine: 8,
    rangeStartLine: 6,
    rangeEndLine: 11,
    isCallable: true,
    languageId: "csharp",
    noDoc: true,
    maxLines: 0,
  });
  assert.strictEqual(noDoc.startLine, 6);
  assert.ok(!noDoc.body.includes("///"));
  assert.ok(noDoc.body.includes('[Obsolete("legacy")]'));
  assert.ok(noDoc.body.includes('[CustomTag("v1")]'));
});

test("isImportLine matches C# using / global using directives without matching using var or using statements", () => {
  assert.strictEqual(callersCore.isImportLine("using System;", "csharp"), true);
  assert.strictEqual(callersCore.isImportLine("global using static Dst.Core.LogCodec;", "csharp"), true);
  assert.strictEqual(callersCore.isImportLine("using Encode = Dst.Core.LogCodec;", "csharp"), true);
  assert.strictEqual(callersCore.isImportLine("using var stream = Open();", "csharp"), false);
  assert.strictEqual(callersCore.isImportLine("using await var stream = OpenAsync();", "csharp"), false);
  assert.strictEqual(callersCore.isImportLine("using (var s = Open())", "csharp"), false);
  assert.strictEqual(callersCore.isImportLine("using x = acquire();", "typescript"), false);
});

test("trimSignatureTail stops at top-level => on C# and minePackTypeCandidates filters CLI BCL types", () => {
  assert.strictEqual(
    packCore.trimSignatureTail("public int Double(int x) => x * 2;", "csharp"),
    "public int Double(int x)",
  );
  assert.strictEqual(
    packCore.trimSignatureTail("public int Count => _items.Count;", "csharp"),
    "public int Count",
  );
  assert.strictEqual(
    packCore.trimSignatureTail("public int Run(Func<int, int> f = a => a + 1) => f(5);", "csharp"),
    "public int Run(Func<int, int> f = a => a + 1)",
  );

  const candidates = packCore.minePackTypeCandidates({
    languageId: "csharp",
    symbol: "Driver.Submit",
    signature: "public static CoreRefusal Submit(Payload payload, MemStore store)",
    docComment: "",
    code: [
      "public static CoreRefusal Submit(Payload payload, MemStore store)",
      "{",
      "    var rng = new Random(1);",
      "    ImmutableArray<byte> buf = default;",
      "    IDisposable? handle = null;",
      "    return CoreRefusal.Stopped;",
      "}",
    ].join("\n"),
    fullText: "",
  });
  assert.ok(candidates.includes("CoreRefusal"));
  assert.ok(candidates.includes("Payload"));
  assert.ok(candidates.includes("MemStore"));
  assert.ok(!candidates.includes("Random"));
  assert.ok(!candidates.includes("ImmutableArray"));
  assert.ok(!candidates.includes("IDisposable"));
});

test("C# declarator inline context, raw/interpolated string skipping, operators, and global-ns shape edge cases", async () => {
  // Single-line container field keeps modifiers without copying container header or doc
  const inContainer = addressing.resolveCSharpDeclaratorContext(
    "public class Foo { public int X = 1; }",
    30,
    35,
  );
  assert.strictEqual(inContainer.isInlineChild, true);
  assert.strictEqual(inContainer.headLine, "public int X = 1;");
  assert.strictEqual(inContainer.visibilityLine, "public int X = 1;");

  // Comma-separated multi-declarator trailing field stays inline while preserving visibility
  const secondDecl = addressing.resolveCSharpDeclaratorContext("    public int A = 1, B = 2;", 22, 27);
  assert.strictEqual(secondDecl.isInlineChild, true);
  assert.strictEqual(secondDecl.headLine, "B = 2");
  assert.strictEqual(secondDecl.visibilityLine, "public int A = 1, B = 2;");

  // Generic field type containing comma inside <...> is NOT treated as inline child
  const dictField = addressing.resolveCSharpDeclaratorContext(
    "    public readonly Dictionary<string, int> Map = new();",
    44,
    55,
  );
  assert.strictEqual(dictField.isInlineChild, false);

  // Raw interpolated strings $$"""...""" with nested quoted braces scrub cleanly
  const rawInterpSrc = [
    "namespace RawApp",
    "{",
    "    public class First",
    "    {",
    '        public string S(string? x) => $$"""val={{x ?? "{"}}""";',
    "    }",
    "    public class Second { }",
    "}",
    "",
  ].join("\n");
  const secondInfo = addressing.inspectCSharpTypeAtLine(rawInterpSrc, 6, "Second");
  assert.strictEqual(secondInfo.namespace, "RawApp");
  assert.deepStrictEqual(secondInfo.outerTypes, []);

  // Scoped partial modifier on single-line nested type does not bleed from outer partial
  const nestedPartialSrc =
    "namespace N { public partial class Outer { public class Inner { } public partial class PartialInner { } } }\n";
  assert.strictEqual(addressing.inspectCSharpTypeAtLine(nestedPartialSrc, 0, "Inner").isPartial, false);
  assert.strictEqual(addressing.inspectCSharpTypeAtLine(nestedPartialSrc, 0, "PartialInner").isPartial, true);

  // stripCSharpLineComment keeps // inside regular, verbatim, and interpolated strings while stripping trailing //
  assert.strictEqual(
    addressing.stripCSharpLineComment('string u = "https://example.com"; // note'),
    'string u = "https://example.com";',
  );
  assert.strictEqual(
    addressing.stripCSharpLineComment('string v = @"\\https://x"; // trailing'),
    'string v = @"\\https://x";',
  );

  // Global-namespace type in a readable file with a later namespace emits importLine: undefined
  const dir = mkTempDir("c84p2-impl-globalns-");
  const filePath = path.join(dir, "MixedGlobal.cs");
  fs.writeFileSync(
    filePath,
    ["public class GlobalThing { public int X; }", "namespace Later { public class Other { } }", ""].join("\n"),
  );
  const uri = pathToFileURL(filePath).href;
  const fakeEx = {
    completeMembers: async () => [],
    hoverSurface: async () => ({ signature: "class GlobalThing" }),
    definition: async (c) => ({
      uri: c.uri,
      range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 5 },
    }),
    example: async () => undefined,
    qualifyImport: async () => undefined,
    membersOfType: async () => [],
    documentSymbols: async () => [],
  };
  const globalShape = await shapeCore.shapeWithExtractor(
    fakeEx,
    "csharp",
    { typeName: "GlobalThing", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri, line: 0, character: 13 } }),
  );
  assert.strictEqual(globalShape.status, "ok");
  assert.strictEqual(globalShape.shape.importLine, undefined);

  // Bare generic-arity collision (`Tricky.Create`) refuses ambiguous-symbol, while
  // `Tricky.operator +(Tricky, Tricky)` resolves in resolveCallableTarget too.
  const opsFile = path.join(dir, "OpsCheck.cs");
  fs.writeFileSync(
    opsFile,
    [
      "public sealed class Tricky",
      "{",
      "    public T Create<T>() => default!;",
      "    public object Create() => new object();",
      "    public static Tricky operator +(Tricky a, Tricky b) => a;",
      "    public static Tricky operator +(Tricky a, int n) => a;",
      "}",
      "",
    ].join("\n"),
  );
  const opsEx = {
    documentSymbols: async () => [
      {
        name: "Tricky",
        kind: 5,
        range: { start: { line: 0, character: 0 }, end: { line: 6, character: 1 } },
        selectionRange: { start: { line: 0, character: 20 }, end: { line: 0, character: 26 } },
        children: [
          {
            name: "Create<T>() : T",
            kind: 6,
            range: { start: { line: 2, character: 4 }, end: { line: 2, character: 37 } },
            selectionRange: { start: { line: 2, character: 13 }, end: { line: 2, character: 19 } },
          },
          {
            name: "Create() : object",
            kind: 6,
            range: { start: { line: 3, character: 4 }, end: { line: 3, character: 43 } },
            selectionRange: { start: { line: 3, character: 18 }, end: { line: 3, character: 24 } },
          },
          {
            name: "operator +(Tricky, Tricky) : Tricky",
            kind: 25,
            range: { start: { line: 4, character: 4 }, end: { line: 4, character: 61 } },
            selectionRange: { start: { line: 4, character: 34 }, end: { line: 4, character: 35 } },
          },
          {
            name: "operator +(Tricky, int) : Tricky",
            kind: 25,
            range: { start: { line: 5, character: 4 }, end: { line: 5, character: 58 } },
            selectionRange: { start: { line: 5, character: 34 }, end: { line: 5, character: 35 } },
          },
        ],
      },
    ],
  };
  const bareCreate = await addressing.resolveCallableTarget(
    opsEx,
    opsFile,
    { kind: "symbol", symbolSpec: "Tricky.Create" },
    "lsp",
    "csharp",
  );
  assert.strictEqual(bareCreate.status, "ambiguous");
  assert.strictEqual(bareCreate.candidates.length, 2);

  const opAdd = await addressing.resolveCallableTarget(
    opsEx,
    opsFile,
    { kind: "symbol", symbolSpec: "Tricky.operator +(Tricky, int)" },
    "lsp",
    "csharp",
  );
  assert.strictEqual(opAdd.status, "ok");
  assert.strictEqual(opAdd.target.defLine, 6);
});

test("C# interpolation format clauses (verbatim/global::/unterminated), declarator brace boundaries, and checked conversion ops", () => {
  // Verbatim interpolated format clause with doubled quote and `global::` alias qualifier
  const verbSrc = [
    "namespace N1",
    "{",
    "    public class A",
    "    {",
    '        public string V(int x) => $@"{global::System.Math.Abs(x):0""/*comment}" + "ok";',
    "    }",
    "    public class B { }",
    "}",
    "",
  ].join("\n");
  const infoB = addressing.inspectCSharpTypeAtLine(verbSrc, 6, "B");
  assert.strictEqual(infoB.namespace, "N1");
  assert.deepStrictEqual(infoB.outerTypes, []);

  // Unterminated regular interpolated format clause stops at newline without swallowing next type
  const untermSrc = [
    "namespace N2",
    "{",
    "    public class Broken",
    "    {",
    '        public string U(int x) => $"{x:unterminated',
    "    }",
    "    public class Clean { }",
    "}",
    "",
  ].join("\n");
  const infoClean = addressing.inspectCSharpTypeAtLine(untermSrc, 6, "Clean");
  assert.strictEqual(infoClean.namespace, "N2");
  assert.deepStrictEqual(infoClean.outerTypes, []);

  // Property block before field on same line stays a statement boundary (does not inherit public)
  const propThenField = addressing.resolveCSharpDeclaratorContext(
    "public class C { public int P { get; set; } int F; }",
    48,
    49,
  );
  assert.strictEqual(propThenField.isInlineChild, true);
  assert.strictEqual(propThenField.visibilityLine, "int F;");
  assert.strictEqual(outlineCore.isCSharpExported(propThenField.visibilityLine), false);

  // Multi-line brace initializer before secondary declarator preserves outer public modifier
  const mlLines = [
    "public class C",
    "{",
    "    public int[] ArrA = {",
    "        1,",
    "        2",
    "    },",
    "    ArrB = { 3 };",
    "}",
  ];
  const arrBCtx = addressing.resolveCSharpDeclaratorContextInLines(mlLines, 6, 4, 16);
  assert.strictEqual(arrBCtx.isInlineChild, true);
  assert.strictEqual(arrBCtx.declStartLine0, 2);
  assert.strictEqual(outlineCore.isCSharpExported(arrBCtx.visibilityLine), true);

  // Checked conversion operator recovers `checked` from source while ignoring comments/strings
  const convLines = [
    '    [Obsolete("operator checked")] public static explicit operator int(Num n) => n.V;',
    "    public static explicit operator checked int(Num n) => checked(n.V);",
  ];
  const uncheckedConv = addressing.parseCSharpDocSymbolWithSource(
    "explicit operator int(Num)",
    "explicit operator int(Num)",
    25,
    "lsp",
    { start: { line: 0, character: 4 }, end: { line: 0, character: 86 } },
    { start: { line: 0, character: 68 }, end: { line: 0, character: 71 } },
    convLines,
  );
  assert.strictEqual(uncheckedConv.bareName, "explicit operator int");

  const checkedConv = addressing.parseCSharpDocSymbolWithSource(
    "explicit operator int(Num)",
    "explicit operator int(Num)",
    25,
    "lsp",
    { start: { line: 1, character: 4 }, end: { line: 1, character: 71 } },
    { start: { line: 1, character: 44 }, end: { line: 1, character: 47 } },
    convLines,
  );
  assert.strictEqual(checkedConv.bareName, "explicit operator checked int");
});
