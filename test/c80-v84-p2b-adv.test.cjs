"use strict";

// Adversarial failing proof tests for session-v84 Phase 2 (Loop 2).
// Every test reproduces a concrete, empirically verified defect in the Loop 2
// C# semantic precision helpers across addressing, outline, body, callers,
// shape, and pack.
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p2b-adv.test.cjs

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
  "c84p2b-adv",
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
// P2b-F1: narrowCallableCursor discards Roslyn's exact selectionRange on C#
// operators (`<`, `==`, `+`, `implicit operator int`) and moves the cursor
// onto the `operator` / `implicit` keyword, causing prepareCallHierarchy to
// return [] and drop all real callers.
// ---------------------------------------------------------------------------

test("P2b-F1: resolveCallableTarget preserves Roslyn selectionRange token on C# operators and conversion operators", async () => {
  const dir = mkTempDir("c84p2b-adv-f1-");
  const filePath = path.join(dir, "Num.cs");
  const src = [
    "namespace Demo;",
    "public class Num",
    "{",
    "    public int V;",
    "    public static bool operator <(Num a, Num b) => a.V < b.V;",
    "    public static bool operator ==(Num a, Num b) => a.V == b.V;",
    "    public static implicit operator int(Num n) => n.V;",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);
  const uri = pathToFileURL(filePath).href;

  // Exact selectionRange positions emitted by real Roslyn 11.10.7:
  // `<` at col 32, `==` at col 32, `int` at col 36.
  const ltCol = src.split("\n")[4].indexOf("<");
  const eqCol = src.split("\n")[5].indexOf("==");
  const intCol = src.split("\n")[6].indexOf("int(");

  const rawSymbols = [
    {
      name: "Demo",
      kind: 3,
      range: { start: { line: 0, character: 0 }, end: { line: 7, character: 1 } },
      selectionRange: { start: { line: 0, character: 10 }, end: { line: 0, character: 14 } },
      children: [
        {
          name: "Num",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 7, character: 1 } },
          selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 16 } },
          children: [
            {
              name: "operator <(Num, Num) : bool",
              detail: "operator <(Num, Num) : bool",
              kind: 25,
              range: { start: { line: 4, character: 4 }, end: { line: 4, character: 61 } },
              selectionRange: { start: { line: 4, character: ltCol }, end: { line: 4, character: ltCol + 1 } },
              children: [],
            },
            {
              name: "operator ==(Num, Num) : bool",
              detail: "operator ==(Num, Num) : bool",
              kind: 25,
              range: { start: { line: 5, character: 4 }, end: { line: 5, character: 63 } },
              selectionRange: { start: { line: 5, character: eqCol }, end: { line: 5, character: eqCol + 2 } },
              children: [],
            },
            {
              name: "implicit operator int(Num)",
              detail: "implicit operator int(Num)",
              kind: 25,
              range: { start: { line: 6, character: 4 }, end: { line: 6, character: 54 } },
              selectionRange: { start: { line: 6, character: intCol }, end: { line: 6, character: intCol + 3 } },
              children: [],
            },
          ],
        },
      ],
    },
  ];

  // Fake Roslyn call hierarchy that mirrors real Roslyn 11.10.7: succeeds ONLY
  // when cursor lands on `<`, `==`, or `int` (selectionRange), NOT on `operator`/`implicit`.
  const fakeEx = {
    documentSymbols: async () => rawSymbols,
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async (cursor) => {
      if (
        (cursor.line === 4 && cursor.character === ltCol) ||
        (cursor.line === 5 && cursor.character === eqCol) ||
        (cursor.line === 6 && cursor.character === intCol)
      ) {
        return [
          {
            name: `op@${cursor.line}`,
            kind: 25,
            uri,
            range: { start: { line: cursor.line, character: 4 }, end: { line: cursor.line, character: 50 } },
            selectionRange: { start: { line: cursor.line, character: cursor.character }, end: { line: cursor.line, character: cursor.character + 1 } },
          },
        ];
      }
      return [];
    },
    incomingCalls: async () => [
      {
        from: {
          name: "Caller.Use(Num, Num)",
          kind: 6,
          uri,
          range: { start: { line: 1, character: 0 }, end: { line: 2, character: 1 } },
          selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 16 } },
        },
        fromRanges: [{ start: { line: 1, character: 13 }, end: { line: 1, character: 16 } }],
      },
    ],
  };

  for (const [spec, expectedCol] of [
    ["Num.operator <", ltCol],
    ["Num.operator ==", eqCol],
    ["Num.implicit operator int", intCol],
  ]) {
    const res = await addressing.resolveCallableTarget(
      fakeEx,
      filePath,
      { kind: "symbol", symbolSpec: spec },
      "lsp",
      "csharp",
    );
    assert.strictEqual(res.status, "ok");
    assert.strictEqual(
      res.target.cursor.character,
      expectedCol,
      `${spec} cursor moved off selectionRange col ${expectedCol} to col ${res.target.cursor.character}`,
    );

    const callersRes = await callersCore.callersWithExtractor(fakeEx, {
      file: filePath,
      languageId: "csharp",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: spec },
      usages: false,
      reach: false,
      maxCallers: 50,
      restoreHealth: { restored: true, unrestoredProjects: [] },
    });
    assert.strictEqual(callersRes.status, "ok");
    assert.strictEqual(
      callersRes.result.callers.length,
      1,
      `${spec} lost its caller because cursor missed Roslyn's operator token: ${JSON.stringify(callersRes.result)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// P2b-F2: Generic conversion operator overloads (`explicit operator List<int>`
// vs `explicit operator List<string>`) and C# 11 `operator checked +` +
// `operator +` pairs (mandatory pair per CS9025) fail outline -> body/callers
// round-trip with ambiguous-symbol.
// ---------------------------------------------------------------------------

test("P2b-F2: generic conversion operator overloads and checked/unchecked operator pairs round-trip outline -> body/callers", async () => {
  const dir = mkTempDir("c84p2b-adv-f2-");
  const filePath = path.join(dir, "ConvOps.cs");
  const src = [
    "using System.Collections.Generic;",
    "namespace Demo;",
    "public class Num",
    "{",
    "    public static Num operator +(Num a, Num b) => a;",
    "    public static Num operator checked +(Num a, Num b) => a;",
    "    public static explicit operator List<int>(Num n) => new();",
    "    public static explicit operator List<string>(Num n) => new();",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);

  // Exact DocumentSymbol wire shape emitted by real Roslyn 11.10.7:
  // Roslyn emits `"operator +(Num, Num) : Num"` for BOTH regular and checked `+`.
  const rawSymbols = [
    {
      name: "Demo",
      kind: 3,
      range: { start: { line: 1, character: 0 }, end: { line: 8, character: 1 } },
      selectionRange: { start: { line: 1, character: 10 }, end: { line: 1, character: 14 } },
      children: [
        {
          name: "Num",
          kind: 5,
          range: { start: { line: 2, character: 0 }, end: { line: 8, character: 1 } },
          selectionRange: { start: { line: 2, character: 13 }, end: { line: 2, character: 16 } },
          children: [
            {
              name: "operator +(Num, Num) : Num",
              detail: "operator +(Num, Num) : Num",
              kind: 25,
              range: { start: { line: 4, character: 4 }, end: { line: 4, character: 52 } },
              selectionRange: { start: { line: 4, character: 31 }, end: { line: 4, character: 32 } },
              children: [],
            },
            {
              name: "operator +(Num, Num) : Num",
              detail: "operator +(Num, Num) : Num",
              kind: 25,
              range: { start: { line: 5, character: 4 }, end: { line: 5, character: 60 } },
              selectionRange: { start: { line: 5, character: 39 }, end: { line: 5, character: 40 } },
              children: [],
            },
            {
              name: "explicit operator List<int>(Num)",
              detail: "explicit operator List<int>(Num)",
              kind: 25,
              range: { start: { line: 6, character: 4 }, end: { line: 6, character: 62 } },
              selectionRange: { start: { line: 6, character: 36 }, end: { line: 6, character: 40 } },
              children: [],
            },
            {
              name: "explicit operator List<string>(Num)",
              detail: "explicit operator List<string>(Num)",
              kind: 25,
              range: { start: { line: 7, character: 4 }, end: { line: 7, character: 65 } },
              selectionRange: { start: { line: 7, character: 36 }, end: { line: 7, character: 40 } },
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
  const children = out.result.symbols[0].children;
  const qNames = children.map((c) => c.qualifiedName);
  assert.strictEqual(
    new Set(qNames).size,
    children.length,
    `checked/unchecked and generic conversion operators must emit unique qualifiedNames, got: ${JSON.stringify(qNames)}`,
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
});

// ---------------------------------------------------------------------------
// P2b-F3: skipCSharpInterpolationHole treats C# interpolated format clauses
// (`:foo/*bar`, `:foo//bar`, `:o'clock`, `:0\"`) as C# code instead of raw
// format text, corrupting inspectCSharpTypeAtLine, resolveCSharpTypeByName,
// shape importLine, and findCSharpTopLevelArrow/trimSignatureTail.
// ---------------------------------------------------------------------------

test("P2b-F3: C# interpolated string format clauses do not corrupt namespace/outerTypes, shape importLine, or => stop", async () => {
  const formatMethods = [
    ["/* in $\"...\"", '        public string M(int x) => $"{x:foo/*bar}";'],
    ["// in $\"...\"", '        public string M(int x) => $"{x:foo//bar}";'],
    ["single quote in $\"...\"", '        public string M(DateTime dt) => $"{dt:o\'clock}";'],
    ['escaped quote in $"..."', '        public string M(int x) => $"{x:0\\"}" + "ok";'],
    ['/* in $$"""..."""', '        public string M(int x) => $$"""{{x:foo/*bar}}""";'],
    ["single quote in $$\"\"\"...\"\"\"", '        public string M(int x) => $$"""{{x:foo\'bar}}""";'],
  ];

  for (const [label, methodLine] of formatMethods) {
    const src = [
      "using System;",
      "namespace Alpha",
      "{",
      "    public class First",
      "    {",
      methodLine,
      "    }",
      "    public class Sibling { }",
      "}",
      "namespace Beta",
      "{",
      "    public class Second { }",
      "}",
      "",
    ].join("\n");

    const sib = addressing.inspectCSharpTypeAtLine(src, 7, "Sibling");
    assert.strictEqual(sib.namespace, "Alpha", `[${label}] Sibling namespace corrupted: ${JSON.stringify(sib)}`);
    assert.deepStrictEqual(sib.outerTypes, [], `[${label}] Sibling falsely nested inside First: ${JSON.stringify(sib)}`);

    const sec = addressing.inspectCSharpTypeAtLine(src, 11, "Second");
    assert.strictEqual(sec.namespace, "Beta", `[${label}] Second namespace corrupted: ${JSON.stringify(sec)}`);
    assert.deepStrictEqual(sec.outerTypes, [], `[${label}] Second outerTypes corrupted: ${JSON.stringify(sec)}`);
  }

  // End-to-end impact on shape importLine + resolveCSharpTypeByName:
  const dir = mkTempDir("c84p2b-adv-f3-");
  const filePath = path.join(dir, "FmtNs.cs");
  const src = [
    "using System;",
    "namespace Alpha",
    "{",
    "    public class First",
    "    {",
    '        public string M(int x) => $"{x:foo/*bar}";',
    "    }",
    "}",
    "namespace Beta",
    "{",
    "    public class Second { }",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);
  const uri = pathToFileURL(filePath).href;

  const fakeEx = {
    workspaceSymbols: async () => [
      {
        name: "Second",
        kind: 5,
        containerName: "in Beta (project Demo (net10.0))",
        location: {
          uri,
          range: { start: { line: 10, character: 17 }, end: { line: 10, character: 23 } },
        },
      },
    ],
    completeMembers: async () => [],
    hoverSurface: async () => ({ signature: "class Beta.Second" }),
    definition: async (c) => ({
      uri: c.uri,
      range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 6 },
    }),
    example: async () => undefined,
    qualifyImport: async () => undefined,
    membersOfType: async () => [],
    documentSymbols: async () => [],
  };

  const resolved = await addressing.resolveCSharpTypeByName(fakeEx, "Beta.Second", undefined, dir);
  assert.strictEqual(resolved.status, "ok", `Beta.Second must resolve cleanly, got: ${JSON.stringify(resolved)}`);

  const shaped = await shapeCore.shapeWithExtractor(
    fakeEx,
    "csharp",
    { typeName: "Beta.Second", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => resolved,
  );
  assert.strictEqual(shaped.status, "ok");
  assert.strictEqual(
    shaped.shape.importLine,
    "using Beta;",
    `Beta.Second must emit 'using Beta;', got: ${JSON.stringify(shaped.shape.importLine)}`,
  );

  // Format clause in interpolated string before `=>` must not swallow `=>`:
  const arrowLine = 'public string F(string s = $"{1:foo//bar}") => s + "SECRET_BODY";';
  const arrowIdx = outlineCore.findCSharpTopLevelArrow(arrowLine);
  assert.ok(arrowIdx > 0, "findCSharpTopLevelArrow missed => after interpolated format clause");
  assert.strictEqual(packCore.trimSignatureTail(arrowLine, "csharp"), 'public string F(string s = $"{1:foo//bar}")');
});

// ---------------------------------------------------------------------------
// P2b-F4: Multi-line C# field/const/event declarations and multi-declarator
// fields with brace initializers (`public int[] ArrA = { 1, 2 }, ArrB = { 3 };`)
// fail --exported, lose modifiers/type/XML docs in outline, and truncate body.
// ---------------------------------------------------------------------------

test("P2b-F4: multi-line C# fields/events and brace-initializer multi-declarator fields preserve exported, signature, doc, and body", async () => {
  const dir = mkTempDir("c84p2b-adv-f4-");
  const filePath = path.join(dir, "MultiLineFields.cs");
  const src = [
    "using System;",
    "using System.Collections.Generic;",
    "namespace Demo;",
    "public class Holder",
    "{",
    "    /// <summary>Multi-line field doc.</summary>",
    '    [Obsolete("ml")]',
    "    public static readonly",
    "        int SplitModField = 5;",
    "    public readonly Dictionary<",
    "        string,",
    "        int> SplitGenField = new();",
    "    public event EventHandler<EventArgs>?",
    "        SplitEvent;",
    "    public readonly int",
    "        First = 1,",
    "        Second = 2;",
    "    public int[] ArrA = { 1, 2 }, ArrB = { 3 };",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);

  // Exact DocumentSymbol ranges emitted by real Roslyn 11.10.7 (VariableDeclaratorSyntax).
  const rawSymbols = [
    {
      name: "Demo",
      kind: 3,
      range: { start: { line: 2, character: 0 }, end: { line: 18, character: 1 } },
      selectionRange: { start: { line: 2, character: 10 }, end: { line: 2, character: 14 } },
      children: [
        {
          name: "Holder",
          kind: 5,
          range: { start: { line: 3, character: 0 }, end: { line: 18, character: 1 } },
          selectionRange: { start: { line: 3, character: 13 }, end: { line: 3, character: 19 } },
          children: [
            {
              name: "SplitModField : int",
              detail: "SplitModField : int",
              kind: 8,
              range: { start: { line: 8, character: 12 }, end: { line: 8, character: 29 } },
              selectionRange: { start: { line: 8, character: 12 }, end: { line: 8, character: 25 } },
              children: [],
            },
            {
              name: "SplitGenField : Dictionary<string, int>",
              detail: "SplitGenField : Dictionary<string, int>",
              kind: 8,
              range: { start: { line: 11, character: 13 }, end: { line: 11, character: 34 } },
              selectionRange: { start: { line: 11, character: 13 }, end: { line: 11, character: 26 } },
              children: [],
            },
            {
              name: "SplitEvent : EventHandler<EventArgs>?",
              detail: "SplitEvent : EventHandler<EventArgs>?",
              kind: 24,
              range: { start: { line: 13, character: 8 }, end: { line: 13, character: 18 } },
              selectionRange: { start: { line: 13, character: 8 }, end: { line: 13, character: 18 } },
              children: [],
            },
            {
              name: "First : int",
              detail: "First : int",
              kind: 8,
              range: { start: { line: 15, character: 8 }, end: { line: 15, character: 17 } },
              selectionRange: { start: { line: 15, character: 8 }, end: { line: 15, character: 13 } },
              children: [],
            },
            {
              name: "Second : int",
              detail: "Second : int",
              kind: 8,
              range: { start: { line: 16, character: 8 }, end: { line: 16, character: 18 } },
              selectionRange: { start: { line: 16, character: 8 }, end: { line: 16, character: 14 } },
              children: [],
            },
            {
              name: "ArrA : int[]",
              detail: "ArrA : int[]",
              kind: 8,
              range: { start: { line: 17, character: 17 }, end: { line: 17, character: 32 } },
              selectionRange: { start: { line: 17, character: 17 }, end: { line: 17, character: 21 } },
              children: [],
            },
            {
              name: "ArrB : int[]",
              detail: "ArrB : int[]",
              kind: 8,
              range: { start: { line: 17, character: 34 }, end: { line: 17, character: 46 } },
              selectionRange: { start: { line: 17, character: 34 }, end: { line: 17, character: 38 } },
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
  const byName = Object.fromEntries(out.result.symbols[0].children.map((c) => [c.name, c]));

  for (const fieldName of ["SplitModField", "SplitGenField", "SplitEvent", "First", "Second", "ArrA", "ArrB"]) {
    assert.strictEqual(
      byName[fieldName].exported,
      true,
      `public member ${fieldName} must be exported=true, got: ${JSON.stringify(byName[fieldName])}`,
    );
  }
  assert.match(byName.SplitModField.signature, /^public static readonly int SplitModField\b/);
  assert.strictEqual(byName.SplitModField.doc, "Multi-line field doc.");
  assert.match(byName.SplitGenField.signature, /^public readonly Dictionary<string, int> SplitGenField\b/);
  assert.match(byName.SplitEvent.signature, /^public event EventHandler<EventArgs>\? SplitEvent\b/);

  const b = await bodyCore.bodyWithExtractor(fakeEx, {
    file: filePath,
    languageId: "csharp",
    target: { kind: "symbol", symbolSpec: "Holder.SplitModField" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(b.status, "ok");
  assert.match(
    b.result.body,
    /Multi-line field doc[\s\S]*\[Obsolete\("ml"\)\][\s\S]*public static readonly[\s\S]*int SplitModField = 5;/,
    `body of multi-line field lost leading doc, attribute, and modifiers:\n${b.result.body}`,
  );
});

// ---------------------------------------------------------------------------
// P2b-F5: stripLeadingCSharpAttributes breaks on `/* ] */` comments and 4+-quote
// raw strings inside `[Attribute(...)]`, and extractCompactSignature leaf branch
// breaks on `{` inside attribute strings and multi-line C# operators.
// ---------------------------------------------------------------------------

test("P2b-F5: stripLeadingCSharpAttributes and extractCompactSignature handle comments, raw strings, and multi-line operators", () => {
  assert.strictEqual(
    outlineCore.isCSharpExported('[Obsolete(/* ] */ "msg")] public int Prop => 2;'),
    true,
    "block comment containing ']' inside attribute must not hide public modifier",
  );
  assert.strictEqual(
    outlineCore.isCSharpExported('[Obsolete(""""a ] b"""")] public int Prop => 3;'),
    true,
    "4-quote C# 11 raw string containing ']' inside attribute must not hide public modifier",
  );

  const attrBraceProp = [
    '    [Obsolete("{x}")] public int Prop {',
    "        get { return 1; }",
    "    }",
  ];
  const propSig = outlineCore.extractCompactSignature(attrBraceProp, 0, 2, "field", "csharp", "Prop");
  assert.strictEqual(
    propSig,
    '[Obsolete("{x}")] public int Prop',
    `extractCompactSignature truncated at '{' inside attribute string: ${JSON.stringify(propSig)}`,
  );

  const multiLineOp = [
    "    public static bool operator <(",
    "        Tricky a,",
    "        Tricky b) => a.X < b.X;",
  ];
  const opSig = outlineCore.extractCompactSignature(multiLineOp, 0, 2, "other", "csharp", "operator <");
  assert.strictEqual(
    opSig,
    "public static bool operator <(Tricky a, Tricky b)",
    `multi-line C# operator signature was truncated at first line: ${JSON.stringify(opSig)}`,
  );
});

// ---------------------------------------------------------------------------
// P2b-F6: shapeCore compactCSharpDeclHeader ignores child.range.start.character
// on single-line nested types, rendering the OUTER type header as a nested subtype.
// ---------------------------------------------------------------------------

test("P2b-F6: shapeCore renders the nested subtype header on single-line nested C# types, not the outer type header", async () => {
  const dir = mkTempDir("c84p2b-adv-f6-");
  const filePath = path.join(dir, "SingleLineNested.cs");
  const src = [
    "namespace Demo;",
    "public abstract record Op { public sealed record Write(long Id) : Op; }",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, src);
  const uri = pathToFileURL(filePath).href;

  const docSymbols = [
    {
      name: "Demo",
      kind: 3,
      range: { start: { line: 0, character: 0 }, end: { line: 1, character: 71 } },
      selectionRange: { start: { line: 0, character: 10 }, end: { line: 0, character: 14 } },
      children: [
        {
          name: "Op",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 71 } },
          selectionRange: { start: { line: 1, character: 23 }, end: { line: 1, character: 25 } },
          children: [
            {
              name: "Write",
              kind: 5,
              range: { start: { line: 1, character: 28 }, end: { line: 1, character: 69 } },
              selectionRange: { start: { line: 1, character: 49 }, end: { line: 1, character: 54 } },
              children: [],
            },
          ],
        },
      ],
    },
  ];

  const fakeEx = {
    completeMembers: async () => [],
    hoverSurface: async () => ({ signature: "record Demo.Op" }),
    definition: async (c) => ({
      uri: c.uri,
      range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 2 },
    }),
    example: async () => undefined,
    qualifyImport: async () => undefined,
    membersOfType: async () => [],
    documentSymbols: async () => docSymbols,
  };

  const res = await shapeCore.shapeWithExtractor(
    fakeEx,
    "csharp",
    { typeName: "Op", languageId: "csharp", budget: 2000, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri, line: 1, character: 23 } }),
  );
  assert.strictEqual(res.status, "ok");
  assert.match(
    res.shape.block,
    /public sealed record Write\(long Id\) : Op;/,
    `single-line nested subtype lost and replaced by outer type header:\n${res.shape.block}`,
  );
  assert.doesNotMatch(
    res.shape.block,
    /^\s+public abstract record Op$/m,
    `outer type header must not be emitted as its own nested subtype:\n${res.shape.block}`,
  );
});

// ---------------------------------------------------------------------------
// Live Roslyn end-to-end confirmation (runs when real Roslyn + dist/c80.cjs exist)
// ---------------------------------------------------------------------------

test("P2b-LIVE: real Roslyn end-to-end proof for F1 (operator callers), F2 (generic conv + checked ops), F3 (format clause importLine), F4 (multi-line fields)", (t) => {
  const roslyn = roslynDiscovery.resolveRoslynServer();
  if (!roslyn.ok || !fs.existsSync(C80_BIN)) {
    t.skip("real Roslyn server or dist/c80.cjs unavailable");
    return;
  }

  const wsDir = mkTempDir("c84p2b-adv-live-");
  const rtDir = mkTempDir("c84p2b-adv-rt-");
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
      path.join(wsDir, "LiveAdv2.csproj"),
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
      path.join(wsDir, "Ops.cs"),
      `using System;
using System.Collections.Generic;
namespace LiveAdv2;

public class Num
{
    public int V;
    public Num(int v) { V = v; }
    public static Num operator +(Num a, Num b) => new(a.V + b.V);
    public static Num operator checked +(Num a, Num b) => new(checked(a.V + b.V));
    public static bool operator <(Num a, Num b) => a.V < b.V;
    public static bool operator >(Num a, Num b) => a.V > b.V;
    public static explicit operator List<int>(Num n) => new() { n.V };
    public static explicit operator List<string>(Num n) => new() { n.V.ToString() };

    public static readonly
        int SplitModField = 5;
    public int[] ArrA = { 1, 2 }, ArrB = { 3 };
}

public static class Caller
{
    public static bool Check(Num a, Num b) => a < b;
}
`,
    );

    fs.writeFileSync(
      path.join(wsDir, "Fmt.cs"),
      `using System;
namespace Alpha
{
    public class First
    {
        public string M(int x) => $"{x:foo/*bar}";
    }
}
namespace Beta
{
    public class Second { }
}
`,
    );

    // F1 live: `c80 callers Ops.cs::Num.operator <` must find Caller.Check!
    const opCallers = runC80(["callers", "Ops.cs::Num.operator <", "--json"]);
    assert.strictEqual(opCallers.status, 0, opCallers.stdout || opCallers.stderr);
    assert.ok(
      opCallers.json.result.callers.some((c) => c.name.includes("Check")),
      `live Roslyn callers missed Caller.Check on 'Num.operator <': ${JSON.stringify(opCallers.json.result)}`,
    );

    // F2 + F4 live: outline Ops.cs --exported must include SplitModField and ArrB,
    // and every operator qualifiedName must round-trip cleanly into body.
    const opsOut = runC80(["outline", "Ops.cs", "--exported", "--json"]);
    assert.strictEqual(opsOut.status, 0, opsOut.stdout || opsOut.stderr);
    const numSym = opsOut.json.result.symbols.find((s) => s.name === "Num");
    const expNames = new Set(numSym.children.map((c) => c.name));
    assert.ok(expNames.has("SplitModField"), `SplitModField dropped from --exported: ${JSON.stringify([...expNames])}`);
    assert.ok(expNames.has("ArrB"), `ArrB dropped from --exported: ${JSON.stringify([...expNames])}`);
    const listIntOp = numSym.children.find((c) => c.qualifiedName.includes("List<int>"));
    assert.ok(listIntOp, "expected List<int> conversion operator in outline");
    const listIntBody = runC80(["body", `Ops.cs::${listIntOp.qualifiedName}`, "--json"]);
    assert.strictEqual(
      listIntBody.status,
      0,
      `outline qualifiedName '${listIntOp.qualifiedName}' failed live body round-trip: ${listIntBody.stdout}`,
    );

    // F3 live: shape Beta.Second must succeed and emit `using Beta;`
    const shapeBeta = runC80(["shape", "Beta.Second", "--json"]);
    assert.strictEqual(shapeBeta.status, 0, `Beta.Second shape failed: ${shapeBeta.stdout}`);
    assert.strictEqual(shapeBeta.json.result.importLine, "using Beta;");
  } finally {
    runC80(["stop", "--json"]);
  }
});
