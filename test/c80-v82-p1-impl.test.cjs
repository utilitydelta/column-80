"use strict";

// White-box unit tests for `c80 shape` hardening helpers:
//   - Rust `#[derive(...)]` scanning & prepending (extractRustDerivesAbove, prependRustDerives)
//   - Go `const` enum variant parsing & budgeted rendering (isGoScalarTypeDef, extractGoConstSpecsForType, appendGoConstBlock)
//   - Go exported-first member & method priority (isGoExportedName, orderGoMembersExportedFirst, goMembersFromDocumentSymbols, prioritizeGoMethods)
//   - Go `pkg.Type` parsing & workspace/symbol candidate filtering (parseGoQualifiedTypeName, extractGoTypeCandidates)
//   - `--file` disambiguation tiers across languages (disambiguateCandidatesByFile)
//   - TS primitive/literal-union suppression & `definedLine` propagation in `shapeWithExtractor`
//   - Text header & batch outcome formatting / exit codes (formatShapeText, buildBatchShapeOutcome)
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v82-p1-impl",
  [
    'export { extractRustDerivesAbove, prependRustDerives, isGoScalarTypeDef, extractGoConstSpecsForType, appendGoConstBlock, prioritizeGoMethods, shapeWithExtractor } from "../src/cli/shapeCore";',
    'export { disambiguateCandidatesByFile, preferWorkspaceTsCandidates, parseGoQualifiedTypeName, extractGoTypeCandidates } from "../src/cli/addressing";',
    'export { formatShapeText, buildBatchShapeOutcome, runShape } from "../src/cli/commands/shape";',
    'export { isGoExportedName, orderGoMembersExportedFirst, goMembersFromDocumentSymbols, parseGoPackageClause, parseGoHoverFields } from "../src/core/goExtraction";',
  ].join("\n") + "\n",
);

test.after(() => cleanup());

const {
  extractRustDerivesAbove,
  prependRustDerives,
  isGoScalarTypeDef,
  extractGoConstSpecsForType,
  appendGoConstBlock,
  prioritizeGoMethods,
  shapeWithExtractor,
  disambiguateCandidatesByFile,
  preferWorkspaceTsCandidates,
  parseGoQualifiedTypeName,
  extractGoTypeCandidates,
  formatShapeText,
  buildBatchShapeOutcome,
  runShape,
  isGoExportedName,
  orderGoMembersExportedFirst,
  goMembersFromDocumentSymbols,
  parseGoPackageClause,
  parseGoHoverFields,
} = mod;

// ===========================================================================
// 1. Rust #[derive(...)] scanning and prepending
// ===========================================================================

test("extractRustDerivesAbove preserves contiguous derives across comments/attrs and never leaks across boundaries", () => {
  const rows = [
    {
      name: "single-line derive across doc comments and #[allow]",
      src: [
        "/// Options doc",
        "#[derive(Debug, Clone, Default)]",
        "/// Interleaved doc",
        "#[allow(dead_code)]",
        "pub struct PutOptions {",
        "    pub flag: bool,",
        "}",
      ].join("\n"),
      declLine0: 4,
      want: ["#[derive(Debug, Clone, Default)]"],
    },
    {
      name: "multi-line derive across #[cfg] and #[allow]",
      src: [
        "#[derive(",
        "    Debug,",
        "    Clone,",
        "    PartialEq,",
        "    Eq,",
        ")]",
        "/// Mode doc",
        '#[cfg(not(target_os = "none"))]',
        "#[allow(dead_code)]",
        "pub enum PutMode {",
        "    Create,",
        "}",
      ].join("\n"),
      declLine0: 9,
      want: ["#[derive(\n    Debug,\n    Clone,\n    PartialEq,\n    Eq,\n)]"],
    },
    {
      name: "multiple stacked derives preserved in source order",
      src: [
        "#[derive(Debug, Clone)]",
        "#[derive(PartialEq, Eq)]",
        "pub struct Stacked {",
        "    x: u32,",
        "}",
      ].join("\n"),
      declLine0: 2,
      want: ["#[derive(Debug, Clone)]", "#[derive(PartialEq, Eq)]"],
    },
    {
      name: "indented module item dedents multi-line derive cleanly",
      src: [
        "mod inner {",
        "    #[derive(",
        "        Debug,",
        "        Clone,",
        "    )]",
        "    pub struct Indented {",
        "        x: u32,",
        "    }",
        "}",
      ].join("\n"),
      declLine0: 5,
      want: ["#[derive(\n    Debug,\n    Clone,\n)]"],
    },
    {
      name: "same-line derive before struct declaration",
      src: "#[derive(Debug)] pub struct Inline { pub x: u32 }",
      declLine0: 0,
      want: ["#[derive(Debug)]"],
    },
    {
      name: "blank line inside #[doc = ...] string does not break derive contiguity",
      src: [
        "#[derive(Debug)]",
        '#[doc = "line one',
        "",
        'line two"]',
        "pub struct DocStr {",
        "}",
      ].join("\n"),
      declLine0: 4,
      want: ["#[derive(Debug)]"],
    },
    {
      name: "nested block comment between derive and struct preserves derive",
      src: [
        "#[derive(Clone)]",
        "/* outer /* inner */ still comment */",
        "pub struct Commented {",
        "}",
      ].join("\n"),
      declLine0: 2,
      want: ["#[derive(Clone)]"],
    },
    {
      name: "blank line blocks previous derive from leaking",
      src: [
        "#[derive(Debug)]",
        "// commented out item",
        "",
        "pub struct PlainRecord {",
        "}",
      ].join("\n"),
      declLine0: 3,
      want: [],
    },
    {
      name: "previous struct without blank line does not leak its derive",
      src: [
        "#[derive(Debug)]",
        "pub struct First { x: u32 }",
        "pub struct Second { y: u32 }",
      ].join("\n"),
      declLine0: 2,
      want: [],
    },
    {
      name: "inner attribute #![allow(...)] resets pending derives",
      src: [
        "#[derive(Debug)]",
        "#![allow(dead_code)]",
        "pub struct AfterInner {}",
      ].join("\n"),
      declLine0: 2,
      want: [],
    },
    {
      name: "derive text inside raw string literal does not leak",
      src: [
        'const SAMPLE: &str = r#"',
        "#[derive(Fake)]",
        '"#;',
        "pub struct RealStruct {}",
      ].join("\n"),
      declLine0: 3,
      want: [],
    },
    {
      name: "out-of-range declaration line degrades to empty array",
      src: "#[derive(Debug)]\npub struct Only {}",
      declLine0: 99,
      want: [],
    },
  ];

  for (const row of rows) {
    assert.deepStrictEqual(
      extractRustDerivesAbove(row.src, row.declLine0),
      row.want,
      `row "${row.name}" failed`,
    );
  }
});

test("prependRustDerives prepends onto struct/enum, skips duplicates and non-struct/enum items", () => {
  const rows = [
    {
      name: "prepends above pub struct",
      def: "pub struct Foo {\n    pub x: u32,\n}",
      derives: ["#[derive(Debug, Clone)]"],
      want: "#[derive(Debug, Clone)]\npub struct Foo {\n    pub x: u32,\n}",
    },
    {
      name: "prepends above pub(crate) enum with leading #[non_exhaustive]",
      def: "#[non_exhaustive]\npub(crate) enum Err {\n    Io,\n}",
      derives: ["#[derive(Debug)]"],
      want: "#[derive(Debug)]\n#[non_exhaustive]\npub(crate) enum Err {\n    Io,\n}",
    },
    {
      name: "does not duplicate when def already starts with #[derive(...)]",
      def: "#[derive(Debug)]\npub struct Foo {}",
      derives: ["#[derive(Debug)]"],
      want: "#[derive(Debug)]\npub struct Foo {}",
    },
    {
      name: "does not duplicate when #[derive(...)] follows #[repr(C)]",
      def: "#[repr(C)]\n#[derive(Debug)]\npub struct Foo {}",
      derives: ["#[derive(Debug)]"],
      want: "#[repr(C)]\n#[derive(Debug)]\npub struct Foo {}",
    },
    {
      name: "does not prepend onto trait or type alias",
      def: "pub trait Runner {\n    fn run(&self);\n}",
      derives: ["#[derive(Debug)]"],
      want: "pub trait Runner {\n    fn run(&self);\n}",
    },
    {
      name: "empty derives list returns def unchanged",
      def: "pub struct Foo {}",
      derives: [],
      want: "pub struct Foo {}",
    },
  ];

  for (const row of rows) {
    assert.strictEqual(prependRustDerives(row.def, row.derives), row.want, `row "${row.name}" failed`);
  }
});

// ===========================================================================
// 2. Go scalar type detection, const enum extraction, and budgeted rendering
// ===========================================================================

test("isGoScalarTypeDef recognizes named scalar types and rejects composites", () => {
  const rows = [
    { def: "type Mode int", want: "Mode" },
    { def: "type CompressionType uint32", want: "CompressionType" },
    { def: "type Level string", want: "Level" },
    { def: "type Übersicht int", want: "Übersicht" },
    { def: "type Alias = uint64", want: "Alias" },
    { def: "type Options struct {\n\tDir string\n}", want: undefined },
    { def: "type Empty struct{}", want: undefined },
    { def: "type Reader interface {\n\tRead() error\n}", want: undefined },
    { def: "type AnyAlias any", want: undefined },
    { def: "type Handler func(int)", want: undefined },
    { def: "type Bytes []byte", want: undefined },
    { def: "type Dict map[string]int", want: undefined },
  ];

  for (const row of rows) {
    assert.strictEqual(isGoScalarTypeDef(row.def), row.want, `def=${JSON.stringify(row.def)}`);
  }
});

test("extractGoConstSpecsForType extracts typed and iota-inherited specs without leaking unrelated constants", () => {
  const rows = [
    {
      name: "iota block with unrelated constants and another enum type",
      src: [
        "package badger",
        "",
        "const UnrelatedMagic = 999",
        "",
        "type OtherKind int",
        "const (",
        "\tOtherAlpha OtherKind = iota",
        "\tOtherBeta",
        ")",
        "",
        "type Mode int",
        "const (",
        "\tModeOff Mode = iota // default",
        "\tModeFast",
        "\tModeStrict",
        ")",
      ].join("\n"),
      typeName: "Mode",
      want: ["ModeOff Mode = iota", "ModeFast", "ModeStrict"],
    },
    {
      name: "mixed types inside a single const block reset inheritance cleanly",
      src: [
        "package p",
        "const (",
        "\tA OtherKind = iota",
        "\tB",
        "\tModeOff Mode = iota",
        "\tModeFast",
        "\tUntyped = 42",
        "\tStillUntyped",
        "\tModeExplicit = Mode(9)",
        ")",
      ].join("\n"),
      typeName: "Mode",
      want: ["ModeOff Mode = iota", "ModeFast", "ModeExplicit = Mode(9)"],
    },
    {
      name: "single-line const and inline const (...) block",
      src: [
        "package p",
        'const LevelInfo Level = "info"',
        'const ( LevelWarn Level = "warn"; LevelErr Level = "err" )',
      ].join("\n"),
      typeName: "Level",
      want: ['LevelInfo Level = "info"', 'LevelWarn Level = "warn"', 'LevelErr Level = "err"'],
    },
    {
      name: "multi-line block comment closing before variant and indented function-local const ignored",
      src: [
        "package p",
        "const (",
        "\tModeOff Mode = iota",
        "\t/* multi",
        "\t   comment */ ModeFast",
        ")",
        "func f() {",
        "\tconst localOnly Mode = 99",
        "}",
      ].join("\n"),
      typeName: "Mode",
      want: ["ModeOff Mode = iota", "ModeFast"],
    },
    {
      name: "only blank identifier spec yields empty list",
      src: "package p\nconst (\n\t_ Mode = iota\n)\n",
      typeName: "Mode",
      want: [],
    },
    {
      name: "inline const with semicolons inside quotes does not split string literals",
      src: 'package p\nconst ( SemiA SemiEnum = "a;b"; SemiB SemiEnum = "c;d" )\n',
      typeName: "SemiEnum",
      want: ['SemiA SemiEnum = "a;b"', 'SemiB SemiEnum = "c;d"'],
    },
    {
      name: "multi-line raw backtick string preserves balanced backticks and closing paren on same line",
      src: [
        "package p",
        "const (",
        "\tRawA RawEnum = `line1",
        "line2`",
        "\tRawB RawEnum = `solo",
        "end`)",
      ].join("\n"),
      typeName: "RawEnum",
      want: ["RawA RawEnum = `line1\nline2`", "RawB RawEnum = `solo\nend`"],
    },
    {
      name: "closing paren on same line as last spec keeps last variant and exits const block",
      src: [
        "package p",
        "const (",
        "\tInlA InlineEnum = iota",
        "\tInlB )",
        "const After InlineEnum = 99",
      ].join("\n"),
      typeName: "InlineEnum",
      want: ["InlA InlineEnum = iota", "InlB", "After InlineEnum = 99"],
    },
    {
      name: "leading block comments before top-level const and Unicode identifiers are extracted",
      src: [
        "package p",
        "/* doc */ const (",
        "\tÜbersicht DocEnum = iota",
        "\tDocB",
        ")",
        "/* single */ const DocC DocEnum = 7",
        "func hidden() {",
        "\t/* inner */ const Local DocEnum = 9",
        "}",
      ].join("\n"),
      typeName: "DocEnum",
      want: ["Übersicht DocEnum = iota", "DocB", "DocC DocEnum = 7"],
    },
    {
      name: "multi-line parenthesized expression collapses cleanly without closing const block early",
      src: [
        "package p",
        "const (",
        "\tMaskA MaskParen = 1",
        "\tMaskB MaskParen = 2",
        "\tMaskAll MaskParen = (",
        "\t\tMaskA |",
        "\t\t\tMaskB",
        "\t)",
        "\tMaskAfter MaskParen = 8",
        ")",
      ].join("\n"),
      typeName: "MaskParen",
      want: [
        "MaskA MaskParen = 1",
        "MaskB MaskParen = 2",
        "MaskAll MaskParen = (MaskA | MaskB)",
        "MaskAfter MaskParen = 8",
      ],
    },
    {
      name: "multi-line binary-operator continuation and single-const continuation emit single complete specs",
      src: [
        "package p",
        "const (",
        "\tFlagA FlagBin = 1 << iota",
        "\tFlagB",
        "\tFlagAll FlagBin = FlagA | // combine",
        "\t\tFlagB",
        "\tFlagClosed FlagBin = (",
        "\t\tFlagA | FlagB",
        "\t))",
        "const FlagSolo FlagBin =",
        "\tFlagA +",
        "\tFlagB",
      ].join("\n"),
      typeName: "FlagBin",
      want: [
        "FlagA FlagBin = 1 << iota",
        "FlagB",
        "FlagAll FlagBin = FlagA | FlagB",
        "FlagClosed FlagBin = (FlagA | FlagB)",
        "FlagSolo FlagBin = FlagA + FlagB",
      ],
    },
  ];

  for (const row of rows) {
    assert.deepStrictEqual(
      extractGoConstSpecsForType(row.src, row.typeName),
      row.want,
      `row "${row.name}" failed`,
    );
  }
});

test("appendGoConstBlock renders full const block when within budget and truncates cleanly when over budget", () => {
  const base = "type Mode int";
  const specs = ["ModeOff Mode = iota", "ModeFast", "ModeStrict", "ModeParanoid"];

  const full = appendGoConstBlock(base, specs, 500);
  assert.strictEqual(
    full,
    "type Mode int\nconst (\n\tModeOff Mode = iota\n\tModeFast\n\tModeStrict\n\tModeParanoid\n)",
  );

  // Tight budget strictly below full.length that fits 2 specs + marker + close but not all 4
  const budget = full.length - 10;
  const truncated = appendGoConstBlock(base, specs, budget);
  assert.ok(truncated.length <= budget, `truncated length ${truncated.length} exceeded budget ${budget}:\n${truncated}`);
  assert.ok(truncated.includes("ModeOff"), "first variant kept");
  assert.ok(!truncated.includes("ModeParanoid"), "tail variant truncated");
  assert.match(truncated, /\/\/ \.\.\. \d+ more/, "omission marker rendered");
  assert.ok(truncated.endsWith("\n)"), "const block closed cleanly");

  // Budget too small for even 1 spec keeps base def verbatim
  const tooSmall = appendGoConstBlock(base, specs, 20);
  assert.strictEqual(tooSmall, base);
});

// ===========================================================================
// 3. Go exported-first member and method ordering
// ===========================================================================

test("isGoExportedName, orderGoMembersExportedFirst, and prioritizeGoMethods rank exported symbols ahead of unexported", () => {
  assert.strictEqual(isGoExportedName("Flush"), true);
  assert.strictEqual(isGoExportedName("Übersicht"), true);
  assert.strictEqual(isGoExportedName("helper01"), false);
  assert.strictEqual(isGoExportedName("_internal"), false);

  const ordered = orderGoMembersExportedFirst([
    { name: "b" },
    { name: "Alpha" },
    { name: "a" },
    { name: "Beta" },
  ]);
  assert.deepStrictEqual(
    ordered.map((x) => x.name),
    ["Alpha", "Beta", "b", "a"],
  );

  const unexported = Array.from({ length: 25 }, (_, i) => `helper${String(i + 1).padStart(2, "0")}() int`);
  const exported = ["Flush() error", "Übersicht() error", "SetEntry(k []byte, v []byte) error", "Commit() error"];
  const prioritized = prioritizeGoMethods([...unexported, ...exported], 24);
  assert.strictEqual(prioritized.length, 24);
  assert.deepStrictEqual(prioritized.slice(0, 4), exported);
  assert.strictEqual(prioritized[4], "helper01() int");
  assert.strictEqual(prioritized[23], "helper20() int");

  const range = (l) => ({ start: { line: l, character: 0 }, end: { line: l, character: 10 } });
  const docSyms = [
    {
      name: "WriteBatch",
      kind: 23,
      range: range(1),
      selectionRange: range(1),
      children: [
        { name: "MaxBatchSize", kind: 8, detail: "int64", range: range(2), selectionRange: range(2) },
        { name: "synced", kind: 8, detail: "bool", range: range(3), selectionRange: range(3) },
      ],
    },
    { name: "(*WriteBatch).helper01", kind: 6, detail: "func() int", range: range(5), selectionRange: range(5) },
    { name: "(*WriteBatch).Flush", kind: 6, detail: "func() error", range: range(6), selectionRange: range(6) },
    { name: "(*WriteBatch).helper02", kind: 6, detail: "func() int", range: range(7), selectionRange: range(7) },
    { name: "(*WriteBatch).Commit", kind: 6, detail: "func() error", range: range(8), selectionRange: range(8) },
  ];
  const members = goMembersFromDocumentSymbols(docSyms, { uri: "file:///wb.go", line: 1, character: 5 });
  assert.deepStrictEqual(
    members.map((m) => `${m.kind}:${m.name}`),
    ["field:MaxBatchSize", "field:synced", "method:Flush", "method:Commit", "method:helper01", "method:helper02"],
  );
});

// ===========================================================================
// 4. Go pkg.Type parsing and workspace/symbol candidate filtering
// ===========================================================================

test("parseGoQualifiedTypeName splits valid qualified Go type queries and preserves bare/invalid inputs", () => {
  const rows = [
    { input: "Options", want: { bareName: "Options" } },
    { input: "table.Options", want: { qualifier: "table", bareName: "Options" } },
    { input: "options.CompressionType", want: { qualifier: "options", bareName: "CompressionType" } },
    { input: "example.com/badger/table.Options", want: { qualifier: "example.com/badger/table", bareName: "Options" } },
    { input: ".Options", want: { bareName: ".Options" } },
    { input: "table.", want: { bareName: "table." } },
    { input: "table..Options", want: { bareName: "table..Options" } },
  ];

  for (const row of rows) {
    assert.deepStrictEqual(parseGoQualifiedTypeName(row.input), row.want, `input=${JSON.stringify(row.input)}`);
  }
});

test("extractGoTypeCandidates matches Go container hits, filters by pkg qualifier, and prefers workspace over external", () => {
  const root = "/ws/badger";
  const files = {
    "/ws/badger/options.go": "package badger\ntype Options struct{}\n",
    "/ws/badger/table/table.go": "package table\ntype Options struct{}\n",
    "/ws/badger/store-go/types.go": "package storepkg\ntype Options struct{}\n",
    "/go/pkg/mod/other/options.go": "package other\ntype Options struct{}\n",
  };
  const readFile = (p) => files[p];
  const sym = (name, kind, containerName, filePath, line) => ({
    name,
    kind,
    containerName,
    location: { uri: pathToFileURL(filePath).href, range: { start: { line, character: 5 } } },
  });

  const raw = [
    sym("Options", 23, "example.com/badger", "/ws/badger/options.go", 1),
    sym("table.Options", 23, "example.com/badger/table", "/ws/badger/table/table.go", 1),
    sym("Options", 23, "example.com/badger/store-go", "/ws/badger/store-go/types.go", 1),
    sym("Options", 23, "example.com/external/other", "/go/pkg/mod/other/options.go", 1),
    sym("Options.Dir", 8, "example.com/badger", "/ws/badger/options.go", 2),
    sym("(*Options).Close", 6, "example.com/badger", "/ws/badger/options.go", 3),
    sym("OptionsConst", 14, "example.com/badger", "/ws/badger/options.go", 4),
  ];

  // Unqualified bare query keeps all 3 workspace hits and excludes external GOMODCACHE + field/method/const
  const bare = extractGoTypeCandidates(raw, "Options", root, readFile);
  assert.deepStrictEqual(
    bare.map((c) => c.uri),
    [
      pathToFileURL("/ws/badger/options.go").href,
      pathToFileURL("/ws/badger/table/table.go").href,
      pathToFileURL("/ws/badger/store-go/types.go").href,
    ],
  );

  // Qualified by directory/containerName
  const tableOnly = extractGoTypeCandidates(raw, "table.Options", root, readFile);
  assert.deepStrictEqual(
    tableOnly.map((c) => c.uri),
    [pathToFileURL("/ws/badger/table/table.go").href],
  );

  // Qualified by Go package clause when directory name differs (`store-go` -> `package storepkg`)
  const pkgClauseOnly = extractGoTypeCandidates(raw, "storepkg.Options", root, readFile);
  assert.deepStrictEqual(
    pkgClauseOnly.map((c) => c.uri),
    [pathToFileURL("/ws/badger/store-go/types.go").href],
  );

  // Non-matching qualifier returns empty
  assert.deepStrictEqual(extractGoTypeCandidates(raw, "missing.Options", root, readFile), []);

  // When only external hits match qualifier, external fallback still resolves
  const extOnly = extractGoTypeCandidates(raw, "other.Options", root, readFile);
  assert.deepStrictEqual(
    extOnly.map((c) => c.uri),
    [pathToFileURL("/go/pkg/mod/other/options.go").href],
  );
});

// ===========================================================================
// 5. --file disambiguation tiers
// ===========================================================================

test("disambiguateCandidatesByFile enforces exact-file -> same-dir/pkg -> ambiguous tiers without guessing", () => {
  const cA = { uri: pathToFileURL("/ws/src/a/types.ts").href, line: 4, character: 17 };
  const cB = { uri: pathToFileURL("/ws/src/b/types.ts").href, line: 9, character: 17 };
  const cA2 = { uri: pathToFileURL("/ws/src/a/types.ts").href, line: 20, character: 17 };

  // 0 candidates -> not-found
  assert.deepStrictEqual(disambiguateCandidatesByFile([]), { status: "not-found" });

  // Duplicate identical cursors collapse to 1 -> ok
  assert.deepStrictEqual(disambiguateCandidatesByFile([cA, { ...cA }]), { status: "ok", cursor: cA });

  // No --file -> ambiguous listing all candidates with 1-based line numbers
  assert.deepStrictEqual(disambiguateCandidatesByFile([cA, cB]), {
    status: "ambiguous",
    candidates: [
      { file: "/ws/src/a/types.ts", line: 5, character: 17 },
      { file: "/ws/src/b/types.ts", line: 10, character: 17 },
    ],
  });

  // Tier 1: exact file match
  assert.deepStrictEqual(disambiguateCandidatesByFile([cA, cB], "/ws/src/a/types.ts"), {
    status: "ok",
    cursor: cA,
  });

  // Tier 2: same directory sibling file
  assert.deepStrictEqual(disambiguateCandidatesByFile([cA, cB], "/ws/src/a/use.ts"), {
    status: "ok",
    cursor: cA,
  });

  // Tier 3: unrelated directory stays ambiguous with all candidates
  const unrel = disambiguateCandidatesByFile([cA, cB], "/ws/src/c/other.ts");
  assert.strictEqual(unrel.status, "ambiguous");
  assert.strictEqual(unrel.candidates.length, 2);

  // Two declarations inside the same exact file stay ambiguous (never guess)
  const sameFileDup = disambiguateCandidatesByFile([cA, cA2], "/ws/src/a/types.ts");
  assert.strictEqual(sameFileDup.status, "ambiguous");
  assert.strictEqual(sameFileDup.candidates.length, 2);

  // Go same-directory package tie-breaker (`package table` vs `package table_test`)
  const goPkg = { uri: pathToFileURL("/ws/table/table.go").href, line: 3, character: 5 };
  const goTestPkg = { uri: pathToFileURL("/ws/table/ext_test.go").href, line: 3, character: 5 };
  const goFiles = {
    "/ws/table/table.go": "package table\ntype Options struct{}\n",
    "/ws/table/helper.go": "package table\n",
    "/ws/table/ext_test.go": "package table_test\ntype Options struct{}\n",
  };
  assert.deepStrictEqual(
    disambiguateCandidatesByFile([goPkg, goTestPkg], "/ws/table/helper.go", (p) => goFiles[p]),
    { status: "ok", cursor: goPkg },
  );
});

// ===========================================================================
// 6. TypeScript primitive/literal-union suppression & definedLine in shapeWithExtractor
// ===========================================================================

test("shapeWithExtractor suppresses TS prototype methods on primitive aliases while keeping object methods and 1-based definedLine", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80v82-p1-impl-")));
  try {
    const file = path.join(tmp, "aliases.ts");
    const src = [
      "// spacer",
      "// spacer",
      'export type DropCause = "depth" | "breadth" | "node" | "budget";',
      "export interface Box { value: number; bump(): number; }",
    ].join("\n");
    fs.writeFileSync(file, src, "utf8");
    const uri = pathToFileURL(file).href;

    const fakeEx = {
      completeMembers: async () => [],
      example: async () => undefined,
      qualifyImport: async () => undefined,
      definition: async (c) => ({
        uri: c.uri,
        range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 9 },
      }),
      hoverSurface: async (c) =>
        c.line === 2
          ? { signature: 'type DropCause = "depth" | "breadth" | "node" | "budget"' }
          : { signature: "interface Box" },
      membersOfType: async (c) =>
        c.line === 2
          ? [
              { name: "length", kind: "field", signature: "length: number" },
              { name: "charAt", kind: "method", signature: "charAt(pos: number): string" },
              { name: "toString", kind: "method", signature: "toString(): string" },
            ]
          : [
              { name: "value", kind: "field", signature: "value: number" },
              { name: "bump", kind: "method", signature: "bump(): number" },
            ],
      isPrimitiveAliasType: (c) => c.line === 2,
    };

    const aliasRes = await shapeWithExtractor(
      fakeEx,
      "typescript",
      { typeName: "DropCause", budget: 600, projectRoot: tmp },
      async () => ({ status: "ok", cursor: { uri, line: 2, character: 12 } }),
    );
    assert.strictEqual(aliasRes.status, "ok");
    assert.strictEqual(aliasRes.shape.definedLine, 3);
    assert.strictEqual(aliasRes.shape.block, 'type DropCause = "depth" | "breadth" | "node" | "budget"');
    assert.ok(!aliasRes.shape.block.includes("charAt"));
    assert.ok(!aliasRes.shape.block.includes("toString"));
    assert.ok(!aliasRes.shape.block.includes("length"));

    // Control: object interface keeps both field def and callable method
    const objRes = await shapeWithExtractor(
      fakeEx,
      "typescript",
      { typeName: "Box", budget: 600, projectRoot: tmp },
      async () => ({ status: "ok", cursor: { uri, line: 3, character: 17 } }),
    );
    assert.strictEqual(objRes.status, "ok");
    assert.strictEqual(objRes.shape.definedLine, 4);
    assert.ok(objRes.shape.block.includes("value: number"));
    assert.ok(objRes.shape.block.includes("bump(): number"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 7. Text header formatting & batch outcome assembly / exit codes
// ===========================================================================

test("formatShapeText renders <definedIn>:<definedLine> and omits :<line> only when unavailable", () => {
  const withLine = formatShapeText({
    typeName: "Order",
    languageId: "rust",
    definedIn: "/ws/src/lib.rs",
    definedLine: 12,
    importLine: "use crate::Order;",
    defs: [{ name: "Order", def: "pub struct Order {}" }],
    block: "pub struct Order {}",
    dropped: [],
    droppedBy: [],
  });
  assert.strictEqual(
    withLine,
    "Order (rust) in /ws/src/lib.rs:12\nimport: use crate::Order;\npub struct Order {}",
  );

  const withoutLine = formatShapeText({
    typeName: "Order",
    languageId: "rust",
    definedIn: "/ws/src/lib.rs",
    defs: [{ name: "Order", def: "pub struct Order {}" }],
    block: "pub struct Order {}",
    dropped: [],
    droppedBy: [],
  });
  assert.strictEqual(withoutLine, "Order (rust) in /ws/src/lib.rs\npub struct Order {}");
});

test("buildBatchShapeOutcome handles partial success (exit 0) and all-failure (exit 2) with exact separators and envelopes", () => {
  const shapeA = {
    typeName: "ValidA",
    languageId: "typescript",
    definedIn: "/ws/src/batch.ts",
    definedLine: 4,
    defs: [{ name: "ValidA", def: "interface ValidA {\n  a: number;\n}" }],
    block: "interface ValidA {\n  a: number;\n}",
    dropped: [],
    droppedBy: [],
  };

  const partial = buildBatchShapeOutcome({
    rawItems: [
      { typeName: "ValidA", status: "ok", shape: shapeA },
      { typeName: "MissingB", status: "not-found" },
      {
        typeName: "Config",
        status: "ambiguous",
        candidates: [
          { file: "/ws/src/a/types.ts", line: 3, character: 17 },
          { file: "/ws/src/b/types.ts", line: 3, character: 17 },
        ],
      },
    ],
    languageId: "typescript",
    projectRoot: "/ws",
    workspaceRoot: "/ws",
    started: Date.now(),
  });
  assert.strictEqual(partial.exitCode, 0);
  assert.strictEqual(partial.envelope.ok, true);
  assert.strictEqual(partial.envelope.command, "shape");
  assert.strictEqual(partial.envelope.result.batch, true);
  assert.strictEqual(partial.envelope.result.results.length, 3);
  assert.strictEqual(partial.envelope.result.results[0].ok, true);
  assert.strictEqual(partial.envelope.result.results[1].ok, false);
  assert.strictEqual(partial.envelope.result.results[1].error.code, "not-found");
  assert.strictEqual(partial.envelope.result.results[2].ok, false);
  assert.strictEqual(partial.envelope.result.results[2].error.code, "ambiguous-symbol");

  const sections = partial.text.split("\n---\n");
  assert.strictEqual(sections.length, 3);
  assert.ok(sections[0].startsWith("ValidA (typescript) in /ws/src/batch.ts:4"));
  assert.match(sections[1], /^MissingB: not-found: /);
  assert.match(sections[2], /^Config: ambiguous-symbol: .*\/ws\/src\/a\/types\.ts:3.*\/ws\/src\/b\/types\.ts:3/);

  const allFail = buildBatchShapeOutcome({
    rawItems: [
      { typeName: "MissingX", status: "not-found" },
      { typeName: "MissingY", status: "error", message: "spawn gopls ENOENT" },
    ],
    languageId: "go",
    projectRoot: "/ws",
    workspaceRoot: "/ws",
    started: Date.now(),
  });
  assert.strictEqual(allFail.exitCode, 2);
  assert.strictEqual(allFail.envelope.ok, false);
  assert.strictEqual(allFail.envelope.result.batch, true);
  assert.strictEqual(allFail.envelope.error.code, "not-found");
  assert.strictEqual(allFail.envelope.error.details.batch, true);
  assert.strictEqual(allFail.envelope.result.results[0].error.code, "not-found");
  assert.strictEqual(allFail.envelope.result.results[1].error.code, "toolchain-missing");
  assert.strictEqual(allFail.text.split("\n---\n").length, 2);
});

// ===========================================================================
// 8. Comment-aware Go package parsing, vendor/ & explicit package precedence,
//    TS workspace candidate preference, branded primitive suppression, exact
//    Go transitive enum budget fit, and empty positional arg validation
// ===========================================================================

test("parseGoPackageClause skips leading comments and BOM and rejects unclosed comments", () => {
  const rows = [
    { name: "plain clause", src: "package foo\n", want: "foo" },
    { name: "leading line comment with fake package", src: "// package fake\npackage real\n", want: "real" },
    {
      name: "leading block comment with fake package",
      src: "/* Copyright\npackage fake\n*/\npackage realpkg\n",
      want: "realpkg",
    },
    { name: "UTF-8 BOM and Unicode package name", src: "\uFEFF/* doc */ package über\n", want: "über" },
    { name: "unclosed block comment returns undefined", src: "/* package fake\npackage real\n", want: undefined },
    { name: "undefined input returns undefined", src: undefined, want: undefined },
  ];

  for (const row of rows) {
    assert.strictEqual(parseGoPackageClause(row.src), row.want, `row "${row.name}" failed`);
  }
});

test("extractGoTypeCandidates deprioritizes vendor/ and treats explicit Go package clause as authoritative", () => {
  const root = "/ws/app";
  const files = {
    "/ws/app/real/u.go": "package real\ntype Unique struct{}\n",
    "/ws/app/vendor/ext/u.go": "package ext\ntype Unique struct{}\n",
    "/ws/app/vendor/onlyvend/v.go": "package onlyvend\ntype VendOnly struct{}\n",
    "/ws/app/bar/b.go": "/*\npackage fake\n*/\npackage baz\ntype Collide struct{}\n",
    "/ws/app/other/c.go": "package bar\ntype Collide struct{}\n",
  };
  const readFile = (p) => files[p];
  const sym = (name, containerName, filePath, line) => ({
    name,
    kind: 23,
    containerName,
    location: { uri: pathToFileURL(filePath).href, range: { start: { line, character: 5 } } },
  });

  // Non-vendored workspace hit beats vendor/ hit under projectRoot
  const uniqSyms = [
    sym("Unique", "example.com/app/real", "/ws/app/real/u.go", 1),
    sym("Unique", "example.com/app/vendor/ext", "/ws/app/vendor/ext/u.go", 1),
  ];
  assert.deepStrictEqual(
    extractGoTypeCandidates(uniqSyms, "Unique", root, readFile).map((c) => c.uri),
    [pathToFileURL("/ws/app/real/u.go").href],
  );
  // Explicit allowVendored=true retains both (used when --file points inside vendor/)
  assert.strictEqual(extractGoTypeCandidates(uniqSyms, "Unique", root, readFile, true).length, 2);
  // Vendored-only fallback still resolves when no non-vendored match exists
  assert.deepStrictEqual(
    extractGoTypeCandidates(
      [sym("VendOnly", "example.com/app/vendor/onlyvend", "/ws/app/vendor/onlyvend/v.go", 1)],
      "VendOnly",
      root,
      readFile,
    ).map((c) => c.uri),
    [pathToFileURL("/ws/app/vendor/onlyvend/v.go").href],
  );

  // Explicit `package baz` in dir `bar/` is authoritative over dir name `bar`
  const colSyms = [
    sym("Collide", "example.com/app/bar", "/ws/app/bar/b.go", 4),
    sym("Collide", "example.com/app/other", "/ws/app/other/c.go", 1),
  ];
  assert.deepStrictEqual(
    extractGoTypeCandidates(colSyms, "bar.Collide", root, readFile).map((c) => c.uri),
    [pathToFileURL("/ws/app/other/c.go").href],
  );
  assert.deepStrictEqual(
    extractGoTypeCandidates(colSyms, "baz.Collide", root, readFile).map((c) => c.uri),
    [pathToFileURL("/ws/app/bar/b.go").href],
  );
  assert.deepStrictEqual(extractGoTypeCandidates(colSyms, "fake.Collide", root, readFile), []);
});

test("preferWorkspaceTsCandidates ranks workspace .ts > workspace .d.ts > node_modules unless targetFile overrides", () => {
  const wsTs = { uri: pathToFileURL("/ws/packages/core/src/types.ts").href, line: 0, character: 17 };
  const wsDts = { uri: pathToFileURL("/ws/packages/core/dist/types.d.ts").href, line: 0, character: 25 };
  const wsDmts = { uri: pathToFileURL("/ws/packages/core/dist/types.d.mts").href, line: 0, character: 25 };
  const nmTs = { uri: pathToFileURL("/ws/node_modules/pkg/index.ts").href, line: 0, character: 17 };

  assert.deepStrictEqual(preferWorkspaceTsCandidates([wsDts, wsDmts, nmTs, wsTs]), [wsTs]);
  assert.deepStrictEqual(preferWorkspaceTsCandidates([wsDts, nmTs]), [wsDts]);
  // Explicit --file targeting a .d.ts keeps both so disambiguateCandidatesByFile picks the exact .d.ts
  assert.deepStrictEqual(preferWorkspaceTsCandidates([wsDts, wsTs], "/ws/packages/core/dist/types.d.ts"), [wsDts, wsTs]);
  // Explicit --file targeting an unrelated .d.ts consumer must still prefer workspace .ts over dist .d.ts
  assert.deepStrictEqual(preferWorkspaceTsCandidates([wsDts, wsTs], "/ws/packages/app/types/consumer.d.ts"), [wsTs]);
  // Explicit --file targeting node_modules keeps node_modules candidate when in same file/dir
  assert.deepStrictEqual(preferWorkspaceTsCandidates([nmTs, wsTs], "/ws/node_modules/pkg/index.ts"), [nmTs, wsTs]);
  // Explicit --file in an unrelated node_modules package must still prefer workspace .ts
  assert.deepStrictEqual(preferWorkspaceTsCandidates([nmTs, wsTs], "/ws/node_modules/other/consumer.ts"), [wsTs]);

  // Unicode Go struct hover parsing preserves Unicode struct and field identifiers
  assert.deepStrictEqual(
    parseGoHoverFields("```go\ntype ÜberStruct struct {\n\tGröße int\n\tName string\n}\n```"),
    [
      { name: "Größe", typeName: "int" },
      { name: "Name", typeName: "string" },
    ],
  );
});

test("shapeWithExtractor strips primitive prototype methods from branded intersections while keeping own object methods", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80v82-p1-brand-")));
  try {
    const file = path.join(tmp, "brand.ts");
    fs.writeFileSync(
      file,
      'export type Branded = string & { readonly __brand: "id"; fmt(): string };\n',
      "utf8",
    );
    const uri = pathToFileURL(file).href;

    const fakeEx = {
      completeMembers: async () => [],
      example: async () => undefined,
      qualifyImport: async () => undefined,
      definition: async (c) => ({
        uri: c.uri,
        range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 7 },
      }),
      hoverSurface: async () => ({
        signature: 'type Branded = string & { readonly __brand: "id"; fmt(): string }',
      }),
      membersOfType: async () => [
        { name: "__brand", kind: "field", signature: '__brand: "id"' },
        { name: "fmt", kind: "method", signature: "fmt(): string" },
        { name: "charAt", kind: "method", signature: "charAt(pos: number): string" },
        { name: "toString", kind: "method", signature: "toString(): string" },
      ],
      isPrimitiveAliasType: () => false,
      primitivePrototypeMemberNames: () => new Set(["charAt", "toString"]),
    };

    const res = await shapeWithExtractor(
      fakeEx,
      "typescript",
      { typeName: "Branded", budget: 600, projectRoot: tmp },
      async () => ({ status: "ok", cursor: { uri, line: 0, character: 12 } }),
    );
    assert.strictEqual(res.status, "ok");
    assert.ok(res.shape.block.includes("fmt(): string"), `expected own method fmt():\n${res.shape.block}`);
    assert.ok(!res.shape.block.includes("charAt"), `primitive proto leaked:\n${res.shape.block}`);
    assert.ok(!res.shape.block.includes("toString"), `primitive proto leaked:\n${res.shape.block}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("shapeWithExtractor sizes transitive Go scalar const enum to exact renderDefsWithinBudget boundary", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80v82-p1-gobudget-")));
  try {
    const file = path.join(tmp, "enum.go");
    const variants = Array.from(
      { length: 12 },
      (_, i) => `\tVal${String(i).padStart(2, "0")}${i === 0 ? " BigEnum = iota" : ""}`,
    );
    const lines = [
      "package p",
      "type BigEnum int",
      "const (",
      ...variants,
      ")",
      "type Holder struct {",
      "\tKind BigEnum",
      "}",
    ];
    fs.writeFileSync(file, lines.join("\n"), "utf8");
    const uri = pathToFileURL(file).href;
    const enumLine = lines.indexOf("type BigEnum int");
    const holderLine = lines.indexOf("type Holder struct {");
    const kindFieldLine = lines.indexOf("\tKind BigEnum");
    const holderCursor = { uri, line: holderLine, character: 5 };
    const enumCursor = { uri, line: enumLine, character: 5 };

    const fakeEx = {
      completeMembers: async () => [],
      example: async () => undefined,
      qualifyImport: async () => undefined,
      definition: async (c) =>
        c.line === kindFieldLine
          ? { uri, range: { startLine: enumLine, startCharacter: 5, endLine: enumLine, endCharacter: 12 } }
          : { uri, range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 6 } },
      hoverSurface: async (c) =>
        c.line === enumLine
          ? { signature: "type BigEnum int" }
          : { signature: "type Holder struct {\n\tKind BigEnum\n}" },
      membersOfType: async (c) =>
        c.line === enumLine ? [] : [{ name: "Kind", kind: "field", signature: "Kind BigEnum" }],
    };

    // Sweep tight budgets (in tokens -> walkCharBudget = floor(budget * 0.7) * 4):
    // neither root Holder nor transitive BigEnum may drop on an off-by-one.
    for (const budget of [50, 60, 75, 100, 150]) {
      const res = await shapeWithExtractor(
        fakeEx,
        "go",
        { typeName: "Holder", budget, projectRoot: tmp },
        async () => ({ status: "ok", cursor: holderCursor }),
      );
      assert.strictEqual(res.status, "ok");
      assert.ok(res.shape.defs.some((d) => d.name === "Holder"), `Holder dropped at budget=${budget}`);
      assert.ok(
        res.shape.defs.some((d) => d.name === "BigEnum"),
        `BigEnum dropped at budget=${budget}: defs=${JSON.stringify(res.shape.defs)} dropped=${JSON.stringify(res.shape.dropped)}`,
      );
    }

    // Root scalar enum at tight budget never drops to empty defs
    const rootRes = await shapeWithExtractor(
      fakeEx,
      "go",
      { typeName: "BigEnum", budget: 40, projectRoot: tmp },
      async () => ({ status: "ok", cursor: enumCursor }),
    );
    assert.strictEqual(rootRes.status, "ok");
    assert.strictEqual(rootRes.shape.defs.length, 1);
    assert.strictEqual(rootRes.shape.defs[0].name, "BigEnum");
    assert.ok(rootRes.shape.block.includes("type BigEnum int"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runShape rejects empty or whitespace-only positional type names with usage error before daemon spawn", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80v82-p1-usage-")));
  try {
    const cases = [
      { name: "single empty", opts: { typeName: "", typeNames: [""], lang: "typescript", budget: 600, waitReadyMs: 0, noWait: true, json: true, cwd: tmp } },
      { name: "single whitespace", opts: { typeName: "   ", typeNames: ["   "], lang: "typescript", budget: 600, waitReadyMs: 0, noWait: true, json: true, cwd: tmp } },
      { name: "batch with empty second arg", opts: { typeName: "Foo", typeNames: ["Foo", ""], lang: "typescript", budget: 600, waitReadyMs: 0, noWait: true, json: true, cwd: tmp } },
      { name: "batch with whitespace arg", opts: { typeName: "Foo", typeNames: ["Foo", " \t "], lang: "typescript", budget: 600, waitReadyMs: 0, noWait: true, json: true, cwd: tmp } },
    ];
    for (const row of cases) {
      const outcome = await runShape(row.opts);
      assert.strictEqual(outcome.exitCode, 2, `row "${row.name}" exitCode`);
      assert.strictEqual(outcome.envelope.ok, false, `row "${row.name}" ok`);
      assert.strictEqual(outcome.envelope.error.code, "usage", `row "${row.name}" error.code`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
