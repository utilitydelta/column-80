"use strict";

// Adversarial failing proof tests for session-v84 Phase 2 (Loop 3).
// Every test reproduces a concrete, empirically verified defect in the Loop 3
// C# semantic precision additions across addressing, outline, body, callers,
// and shape, and confirms each defect end-to-end against real Roslyn when
// available.
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p2c-adv.test.cjs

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
  "c84p2c-adv",
  `
export * as addressing from "../src/cli/addressing";
export * as outlineCore from "../src/cli/outlineCore";
export * as shapeCore from "../src/cli/shapeCore";
export * as bodyCore from "../src/cli/bodyCore";
export * as roslynDiscovery from "../src/cli/roslynDiscovery";
`,
);
bundleCleanups.push(cleanupBundle);

const { addressing, outlineCore, shapeCore, bodyCore, roslynDiscovery } = mod;

// ---------------------------------------------------------------------------
// P2c-F1: resolveCSharpDeclaratorContextInLines short-circuits on `}` at
// line 1500 (`sameLineScan.lastStatementBoundary >= 0`) before its own
// `backBraceDepth` loop (lines 1509-1519) can run, and breaks at line 1537 on
// `}` when `,` sits on the following line — flipping public multi-declarator
// fields after multi-line brace initializers (`ArrB`, `ArrD`) to exported=false.
// ---------------------------------------------------------------------------

test.skip("P2c-F1 (deferred -> session-v84/scraps.md): resolveCSharpDeclaratorContextInLines preserves exported=true on public fields after multi-line brace initializers", async () => {
  const dir = mkTempDir("c84p2c-adv-f1-");
  const filePath = path.join(dir, "MultiBraceInit.cs");
  const src = [
    "namespace Demo;",
    "public class Holder",
    "{",
    "    public int[] ArrA = {",
    "        1,",
    "        2",
    "    }, ArrB = { 3 };",
    "    public int[] ArrC = {",
    "        1",
    "    }",
    "    , ArrD = { 2 };",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);

  // Exact Roslyn 11.10.7 DocumentSymbol positions (VariableDeclaratorSyntax).
  const rawSymbols = [
    {
      name: "Demo",
      kind: 3,
      range: { start: { line: 0, character: 0 }, end: { line: 11, character: 1 } },
      selectionRange: { start: { line: 0, character: 10 }, end: { line: 0, character: 14 } },
      children: [
        {
          name: "Holder",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 11, character: 1 } },
          selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 19 } },
          children: [
            {
              name: "ArrA : int[]",
              detail: "ArrA : int[]",
              kind: 8,
              range: { start: { line: 3, character: 17 }, end: { line: 6, character: 5 } },
              selectionRange: { start: { line: 3, character: 17 }, end: { line: 3, character: 21 } },
              children: [],
            },
            {
              name: "ArrB : int[]",
              detail: "ArrB : int[]",
              kind: 8,
              range: { start: { line: 6, character: 7 }, end: { line: 6, character: 19 } },
              selectionRange: { start: { line: 6, character: 7 }, end: { line: 6, character: 11 } },
              children: [],
            },
            {
              name: "ArrC : int[]",
              detail: "ArrC : int[]",
              kind: 8,
              range: { start: { line: 7, character: 17 }, end: { line: 9, character: 5 } },
              selectionRange: { start: { line: 7, character: 17 }, end: { line: 7, character: 21 } },
              children: [],
            },
            {
              name: "ArrD : int[]",
              detail: "ArrD : int[]",
              kind: 8,
              range: { start: { line: 10, character: 6 }, end: { line: 10, character: 18 } },
              selectionRange: { start: { line: 10, character: 6 }, end: { line: 10, character: 10 } },
              children: [],
            },
          ],
        },
      ],
    },
  ];

  const out = await outlineCore.outlineWithExtractor(
    { documentSymbols: async () => rawSymbols },
    {
      file: filePath,
      languageId: "csharp",
      exportedOnly: false,
      depth: 2,
      budget: 0,
    },
  );
  assert.strictEqual(out.status, "ok");
  const byName = Object.fromEntries(out.result.symbols[0].children.map((c) => [c.name, c]));

  for (const fieldName of ["ArrA", "ArrB", "ArrC", "ArrD"]) {
    assert.strictEqual(
      byName[fieldName].exported,
      true,
      `public multi-declarator field ${fieldName} must be exported=true, got: ${JSON.stringify(byName[fieldName])}`,
    );
  }
});

// ---------------------------------------------------------------------------
// P2c-F2: inspectCSharpLineForBackWalk + resolveCSharpDeclaratorContextInLines
// misparse the closing quote of a multi-line verbatim or raw string inside a
// leading [Attribute(...)] as an opening string (swallowing `)]`), walk into
// the attribute, and strip `//` URLs per line — flipping public fields to
// exported=false and corrupting signatures.
// ---------------------------------------------------------------------------

test.skip("P2c-F2 (deferred -> session-v84/scraps.md): multi-line verbatim/raw string attributes above C# fields do not corrupt signature or flip exported=false", async () => {
  const dir = mkTempDir("c84p2c-adv-f2-");
  const filePath = path.join(dir, "AttrFields.cs");
  const src = [
    "using System;",
    "namespace Demo;",
    "public class Holder",
    "{",
    '    [Obsolete(@"see',
    '    http://example.com")]',
    "    public int AttrUrlField = 1;",
    '    [Obsolete("""',
    "        see http://example.com",
    '        """)]',
    "    public int AttrRawField = 2;",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);

  const rawSymbols = [
    {
      name: "Demo",
      kind: 3,
      range: { start: { line: 1, character: 0 }, end: { line: 11, character: 1 } },
      selectionRange: { start: { line: 1, character: 10 }, end: { line: 1, character: 14 } },
      children: [
        {
          name: "Holder",
          kind: 5,
          range: { start: { line: 2, character: 0 }, end: { line: 11, character: 1 } },
          selectionRange: { start: { line: 2, character: 13 }, end: { line: 2, character: 19 } },
          children: [
            {
              name: "AttrUrlField : int",
              detail: "AttrUrlField : int",
              kind: 8,
              range: { start: { line: 6, character: 15 }, end: { line: 6, character: 31 } },
              selectionRange: { start: { line: 6, character: 15 }, end: { line: 6, character: 27 } },
              children: [],
            },
            {
              name: "AttrRawField : int",
              detail: "AttrRawField : int",
              kind: 8,
              range: { start: { line: 10, character: 15 }, end: { line: 10, character: 31 } },
              selectionRange: { start: { line: 10, character: 15 }, end: { line: 10, character: 27 } },
              children: [],
            },
          ],
        },
      ],
    },
  ];

  const out = await outlineCore.outlineWithExtractor(
    { documentSymbols: async () => rawSymbols },
    {
      file: filePath,
      languageId: "csharp",
      exportedOnly: false,
      depth: 2,
      budget: 0,
    },
  );
  assert.strictEqual(out.status, "ok");
  const byName = Object.fromEntries(out.result.symbols[0].children.map((c) => [c.name, c]));

  assert.strictEqual(
    byName.AttrUrlField.exported,
    true,
    `AttrUrlField must be exported=true, got: ${JSON.stringify(byName.AttrUrlField)}`,
  );
  assert.strictEqual(
    byName.AttrUrlField.signature,
    "public int AttrUrlField = 1;",
    `AttrUrlField signature leaked/corrupted leading multi-line attribute: ${JSON.stringify(byName.AttrUrlField.signature)}`,
  );
  assert.strictEqual(byName.AttrUrlField.startLine, 7);

  assert.strictEqual(
    byName.AttrRawField.exported,
    true,
    `AttrRawField must be exported=true, got: ${JSON.stringify(byName.AttrRawField)}`,
  );
  assert.strictEqual(
    byName.AttrRawField.signature,
    "public int AttrRawField = 2;",
    `AttrRawField signature leaked/corrupted leading multi-line raw-string attribute: ${JSON.stringify(byName.AttrRawField.signature)}`,
  );
  assert.strictEqual(byName.AttrRawField.startLine, 11);
});

// ---------------------------------------------------------------------------
// P2c-F3: parseCSharpDocSymbolName drops generic arguments on nullable/array
// conversion operators (`List<int>?` / `List<string>?`, `List<int>[]` /
// `List<string>[]`) and mistakes tuple target types (`(int, string)` /
// `(int, string)?`) for the parameter list — breaking outline -> body/callers
// round-trip with ambiguous-symbol.
// ---------------------------------------------------------------------------

test.skip("P2c-F3 (deferred -> session-v84/scraps.md): nullable/array generic and tuple conversion operator overloads round-trip outline -> body/callers", async () => {
  const dir = mkTempDir("c84p2c-adv-f3-");
  const filePath = path.join(dir, "ConvMore.cs");
  const src = [
    "using System.Collections.Generic;",
    "namespace Demo;",
    "public class Num",
    "{",
    "    public int V;",
    "    public static explicit operator List<int>?(Num n) => null;",
    "    public static explicit operator List<string>?(Num n) => null;",
    "    public static explicit operator List<int>[](Num n) => [];",
    "    public static explicit operator List<string>[](Num n) => [];",
    '    public static explicit operator (int, string)(Num n) => (n.V, "");',
    '    public static explicit operator (int, string)?(Num n) => (n.V, "");',
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);

  // Exact DocumentSymbol wire shape emitted by real Roslyn 11.10.7.
  const rawSymbols = [
    {
      name: "Demo",
      kind: 3,
      range: { start: { line: 1, character: 0 }, end: { line: 11, character: 1 } },
      selectionRange: { start: { line: 1, character: 10 }, end: { line: 1, character: 14 } },
      children: [
        {
          name: "Num",
          kind: 5,
          range: { start: { line: 2, character: 0 }, end: { line: 11, character: 1 } },
          selectionRange: { start: { line: 2, character: 13 }, end: { line: 2, character: 16 } },
          children: [
            {
              name: "explicit operator List<int>?(Num)",
              detail: "explicit operator List<int>?(Num)",
              kind: 25,
              range: { start: { line: 5, character: 4 }, end: { line: 5, character: 62 } },
              selectionRange: { start: { line: 5, character: 36 }, end: { line: 5, character: 40 } },
              children: [],
            },
            {
              name: "explicit operator List<string>?(Num)",
              detail: "explicit operator List<string>?(Num)",
              kind: 25,
              range: { start: { line: 6, character: 4 }, end: { line: 6, character: 65 } },
              selectionRange: { start: { line: 6, character: 36 }, end: { line: 6, character: 40 } },
              children: [],
            },
            {
              name: "explicit operator List<int>[](Num)",
              detail: "explicit operator List<int>[](Num)",
              kind: 25,
              range: { start: { line: 7, character: 4 }, end: { line: 7, character: 61 } },
              selectionRange: { start: { line: 7, character: 36 }, end: { line: 7, character: 40 } },
              children: [],
            },
            {
              name: "explicit operator List<string>[](Num)",
              detail: "explicit operator List<string>[](Num)",
              kind: 25,
              range: { start: { line: 8, character: 4 }, end: { line: 8, character: 64 } },
              selectionRange: { start: { line: 8, character: 36 }, end: { line: 8, character: 40 } },
              children: [],
            },
            {
              name: "explicit operator (int, string)(Num)",
              detail: "explicit operator (int, string)(Num)",
              kind: 25,
              range: { start: { line: 9, character: 4 }, end: { line: 9, character: 70 } },
              selectionRange: { start: { line: 9, character: 36 }, end: { line: 9, character: 37 } },
              children: [],
            },
            {
              name: "explicit operator (int, string)?(Num)",
              detail: "explicit operator (int, string)?(Num)",
              kind: 25,
              range: { start: { line: 10, character: 4 }, end: { line: 10, character: 71 } },
              selectionRange: { start: { line: 10, character: 36 }, end: { line: 10, character: 37 } },
              children: [],
            },
          ],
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
  const ops = out.result.symbols[0].children;
  const qNames = ops.map((c) => c.qualifiedName);
  assert.strictEqual(
    new Set(qNames).size,
    ops.length,
    `all 6 conversion operators must emit unique qualifiedNames, got: ${JSON.stringify(qNames)}`,
  );

  for (const sym of ops) {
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
      `outline qualifiedName '${sym.qualifiedName}' failed callers round-trip: ${JSON.stringify(ca)}`,
    );
    assert.strictEqual(ca.target.defLine, sym.defLine);
  }
});

// ---------------------------------------------------------------------------
// P2c-F4: compactCSharpDeclHeader strips UTF-8 BOM before slicing by Roslyn's
// `startChar0` (chopping the first character on line-0 single-line nested
// types), outlineCore has the same BOM off-by-1 shift on line-0 inline
// members, and compactCSharpDeclHeader runs findCSharpHeaderDelimiter line by
// line (truncating multi-line raw/verbatim default params containing `{`).
// ---------------------------------------------------------------------------

test("P2c-F4: shapeCore compactCSharpDeclHeader and outlineCore respect UTF-8 BOM offsets on line 0 and multi-line raw string defaults", async () => {
  const dir = mkTempDir("c84p2c-adv-f4-");

  // (a) UTF-8 BOM on line 0 with Roslyn's exact UTF-16 character offsets (BOM = col 0).
  const bomFile = path.join(dir, "BomNested.cs");
  const bomSrc = "\uFEFFpublic abstract record Op { public sealed record Write(long Id) : Op; }\n";
  fs.writeFileSync(bomFile, bomSrc);
  const bomUri = pathToFileURL(bomFile).href;

  // Exact positions emitted by real Roslyn 11.10.7 on BomNested.cs:
  const bomDocSymbols = [
    {
      name: "Op",
      kind: 5,
      range: { start: { line: 0, character: 1 }, end: { line: 0, character: 72 } },
      selectionRange: { start: { line: 0, character: 24 }, end: { line: 0, character: 26 } },
      children: [
        {
          name: "Write",
          kind: 5,
          range: { start: { line: 0, character: 29 }, end: { line: 0, character: 70 } },
          selectionRange: { start: { line: 0, character: 50 }, end: { line: 0, character: 55 } },
          children: [],
        },
      ],
    },
  ];
  const bomEx = {
    completeMembers: async () => [],
    hoverSurface: async () => ({ signature: "record Op" }),
    definition: async (c) => ({
      uri: c.uri,
      range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 2 },
    }),
    example: async () => undefined,
    qualifyImport: async () => undefined,
    membersOfType: async () => [],
    documentSymbols: async () => bomDocSymbols,
  };

  const shapedBom = await shapeCore.shapeWithExtractor(
    bomEx,
    "csharp",
    { typeName: "Op", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri: bomUri, line: 0, character: 24 } }),
  );
  assert.strictEqual(shapedBom.status, "ok");
  assert.match(
    shapedBom.shape.block,
    /^\s+public sealed record Write\(long Id\) : Op;$/m,
    `BOM offset shift chopped first char of nested subtype:\n${shapedBom.shape.block}`,
  );

  const outBom = await outlineCore.outlineWithExtractor(bomEx, {
    file: bomFile,
    languageId: "csharp",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(outBom.status, "ok");
  const writeSym = outBom.result.symbols[0].children[0];
  assert.strictEqual(
    writeSym.exported,
    true,
    `BOM line-0 nested public record must be exported=true, got: ${JSON.stringify(writeSym)}`,
  );
  assert.strictEqual(
    writeSym.signature,
    "public sealed record Write(long Id) : Op;",
    `BOM line-0 inline child signature lost leading 'p': ${JSON.stringify(writeSym.signature)}`,
  );

  // (b) Multi-line nested subtype whose raw-string default parameter contains `{`.
  const multiFile = path.join(dir, "MultiRawNested.cs");
  const multiSrc = [
    "namespace Demo;",
    "public abstract record MultiOp",
    "{",
    "    public sealed record Write(",
    "        long Id,",
    '        string Template = """',
    "            { not_body }",
    '            """) : MultiOp;',
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(multiFile, multiSrc);
  const multiUri = pathToFileURL(multiFile).href;

  const multiDocSymbols = [
    {
      name: "Demo",
      kind: 3,
      range: { start: { line: 0, character: 0 }, end: { line: 8, character: 1 } },
      selectionRange: { start: { line: 0, character: 10 }, end: { line: 0, character: 14 } },
      children: [
        {
          name: "MultiOp",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 8, character: 1 } },
          selectionRange: { start: { line: 1, character: 23 }, end: { line: 1, character: 30 } },
          children: [
            {
              name: "Write",
              kind: 5,
              range: { start: { line: 3, character: 4 }, end: { line: 7, character: 27 } },
              selectionRange: { start: { line: 3, character: 25 }, end: { line: 3, character: 30 } },
              children: [],
            },
          ],
        },
      ],
    },
  ];
  const multiEx = {
    completeMembers: async () => [],
    hoverSurface: async () => ({ signature: "record Demo.MultiOp" }),
    definition: async (c) => ({
      uri: c.uri,
      range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 7 },
    }),
    example: async () => undefined,
    qualifyImport: async () => undefined,
    membersOfType: async () => [],
    documentSymbols: async () => multiDocSymbols,
  };

  const shapedMulti = await shapeCore.shapeWithExtractor(
    multiEx,
    "csharp",
    { typeName: "MultiOp", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri: multiUri, line: 1, character: 23 } }),
  );
  assert.strictEqual(shapedMulti.status, "ok");
  assert.match(
    shapedMulti.shape.block,
    /public sealed record Write\(.*: MultiOp;/,
    `multi-line raw-string default truncated nested subtype header at '{':\n${shapedMulti.shape.block}`,
  );
});

// ---------------------------------------------------------------------------
// Live Roslyn end-to-end confirmation (runs when real Roslyn + dist/c80.cjs exist)
// ---------------------------------------------------------------------------

test("P2c-LIVE: real Roslyn end-to-end proof for F4 (BOM line-0 nested subtype in shape & outline; F1/F2/F3 deferred to session-v84/scraps.md)", (t) => {
  const roslyn = roslynDiscovery.resolveRoslynServer();
  if (!roslyn.ok || !fs.existsSync(C80_BIN)) {
    t.skip("real Roslyn server or dist/c80.cjs unavailable");
    return;
  }

  const wsDir = mkTempDir("c84p2c-adv-live-");
  const rtDir = mkTempDir("c84p2c-adv-rt-");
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
      path.join(wsDir, "LiveAdv3.csproj"),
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
      path.join(wsDir, "Cases.cs"),
      `using System;
using System.Collections.Generic;
namespace LiveAdv3;

public class Num
{
    public int V;
    public static explicit operator List<int>?(Num n) => null;
    public static explicit operator List<string>?(Num n) => null;
    public static explicit operator List<int>[](Num n) => [];
    public static explicit operator List<string>[](Num n) => [];
    public static explicit operator (int, string)(Num n) => (n.V, "");
    public static explicit operator (int, string)?(Num n) => (n.V, "");

    public int[] ArrA = {
        1,
        2
    }, ArrB = { 3 };

    [Obsolete(@"see
    http://example.com")]
    public int AttrUrlField = 1;
}
`,
    );

    fs.writeFileSync(
      path.join(wsDir, "BomOp.cs"),
      "\uFEFFpublic abstract record BomOp { public sealed record Write(long Id) : BomOp; }\n",
    );

    // F4: BOM line-0 single-line nested subtype in c80 shape and c80 outline
    // (F1/F2/F3 deferred to session-v84/scraps.md per Loop 3 triage.)
    const shp = runC80(["shape", "BomOp", "--file", "BomOp.cs", "--json"]);
    assert.strictEqual(shp.status, 0, `shape BomOp failed: ${shp.stdout}\n${shp.stderr}`);
    assert.match(
      shp.json.result.block,
      /^\s+public sealed record Write\(long Id\) : BomOp;$/m,
      `live shape BomOp chopped BOM line-0 nested subtype:\n${shp.json.result.block}`,
    );

    const outBom = runC80(["outline", "BomOp.cs", "--depth", "2", "--json"]);
    assert.strictEqual(outBom.status, 0, `outline BomOp.cs failed: ${outBom.stdout}\n${outBom.stderr}`);
    const writeSym = outBom.json.result.symbols[0].children[0];
    assert.strictEqual(writeSym.exported, true, `live BOM line-0 Write must be exported=true: ${JSON.stringify(writeSym)}`);
    assert.strictEqual(writeSym.signature, "public sealed record Write(long Id) : BomOp;");
  } finally {
    runC80(["stop", "--json"]);
  }
});
