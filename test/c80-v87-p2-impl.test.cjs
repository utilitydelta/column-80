"use strict";

// White-box unit tests for session-v87 Phase 2 (`c80 refs`):
//   1. Identifier-token cursor anchoring (`anchorIdentifierColumn`,
//      `extractDeclaredIdentifierOnLine`, `ensureRefsIdentifierCursor`) across
//      Rust, Go, TypeScript/JS, Python, and C#.
//   2. Reference-site test classification (`isTestReferenceSite`,
//      `findCSharpTestMethodSpans`) across all 5 languages, including zero
//      3-line lookback bleed across closed test functions.
//   3. `collectVerbatimWindows` additive options (`stopOnBudgetOverflow`,
//      `measureBytes`, `windowHeaderChars`, `onSiteAdmitted`).
//   4. `refsWithExtractor` full pipeline invariants: declaration exclusion,
//      workspace boundary & `externalCount`, unmappable URIs, code-unit
//      prod-first sort, dedup, `--no-tests` ordering, field-vs-method
//      ambiguity, `:line` member fallback, tight/UTF-8 budget truncation,
//      and the complete `provenZero` honesty matrix.
//   5. `formatRefsText` rendering invariants.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v87-p2-impl",
  [
    'export { anchorIdentifierColumn, extractDeclaredIdentifierOnLine, narrowAnySymbolCursor, resolveAnySymbolTarget } from "../src/cli/addressing";',
    'export { findCSharpTestMethodSpans, findRustCfgTestModSpans, isTestReferenceSite } from "../src/cli/callersCore";',
    'export { collectVerbatimWindows } from "../src/cli/verbatimWindows";',
    'export { DEFAULT_REFS_BUDGET, DEFAULT_REFS_CONTEXT, DEFAULT_REFS_MAX, ensureRefsIdentifierCursor, refsWithExtractor } from "../src/cli/refsCore";',
    'export { formatRefsText } from "../src/cli/commands/refs";',
    'export { resolveMapSourceToCanonical } from "../src/cli/tsWorker";',
  ].join("\n") + "\n",
);

const tmpDirs = [];

function mkTmpWorkspace(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

test.after(() => {
  try {
    cleanup();
  } catch {
    // ignore
  }
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. Identifier-token cursor anchoring across all 5 languages
// ---------------------------------------------------------------------------

test("anchorIdentifierColumn lands directly on target identifier token across all 5 languages", () => {
  const rows = [
    // Rust
    {
      label: "rust pub(super) field",
      lang: "rust",
      line: "    pub(super) seal_spare: usize,",
      name: "seal_spare",
      expectedSubstr: "seal_spare",
      expectedCol: 15,
    },
    {
      label: "rust pub(in crate::count) does not hijack field count",
      lang: "rust",
      line: "    pub(in crate::count) count: usize,",
      name: "count",
      expectedSubstr: "count",
      expectedCol: 25,
    },
    {
      label: "rust attribute string does not hijack field count",
      lang: "rust",
      line: '    #[serde(rename = "count")] pub count: usize,',
      name: "count",
      expectedSubstr: "count",
      expectedCol: 35,
    },
    {
      label: "rust block comment does not hijack field count",
      lang: "rust",
      line: "    /* count */ pub count: usize,",
      name: "count",
      expectedSubstr: "count",
      expectedCol: 20,
    },
    {
      label: "rust raw identifier r#type queried as bare 'type'",
      lang: "rust",
      line: "    pub(crate) r#type: usize,",
      name: "type",
      expectedSubstr: "type",
      expectedCol: 17,
    },
    {
      label: "rust raw identifier r#type queried as 'r#type'",
      lang: "rust",
      line: "    pub(crate) r#type: usize,",
      name: "r#type",
      expectedSubstr: "type",
      expectedCol: 17,
    },
    {
      label: "rust raw identifier r#super after pub(super)",
      lang: "rust",
      line: "    pub(super) r#super: bool,",
      name: "r#super",
      expectedSubstr: "super",
      expectedCol: 17,
    },
    {
      label: "rust enum unit variant",
      lang: "rust",
      line: "    Wait,",
      name: "Wait",
      expectedSubstr: "Wait",
      expectedCol: 4,
    },
    {
      label: "rust enum tuple variant",
      lang: "rust",
      line: "    Data(usize),",
      name: "Data",
      expectedSubstr: "Data",
      expectedCol: 4,
    },
    {
      label: "rust enum struct variant",
      lang: "rust",
      line: "    Record { count: usize },",
      name: "Record",
      expectedSubstr: "Record",
      expectedCol: 4,
    },
    {
      label: "rust static mut item",
      lang: "rust",
      line: "pub static mut COUNTER: usize = 0;",
      name: "COUNTER",
      expectedSubstr: "COUNTER",
      expectedCol: 15,
    },
    // Go
    {
      label: "go struct field with tab indent",
      lang: "go",
      line: "\tMaxRetries  int",
      name: "MaxRetries",
      expectedSubstr: "MaxRetries",
      expectedCol: 1,
    },
    {
      label: "go struct field with json tag repeating name",
      lang: "go",
      line: '\tMaxRetries int `json:"MaxRetries"`',
      name: "MaxRetries",
      expectedSubstr: "MaxRetries",
      expectedCol: 1,
    },
    {
      label: "go struct field with same name as type",
      lang: "go",
      line: "\tConfig Config",
      name: "Config",
      expectedSubstr: "Config",
      expectedCol: 1,
    },
    {
      label: "go comment before field",
      lang: "go",
      line: "\t/* MaxRetries */ MaxRetries int",
      name: "MaxRetries",
      expectedSubstr: "MaxRetries",
      expectedCol: 18,
    },
    {
      label: "go generic receiver method",
      lang: "go",
      line: "func (s *Store[T]) Save(v T) error {",
      name: "Save",
      expectedSubstr: "Save",
      expectedCol: 19,
    },
    // TypeScript
    {
      label: "ts readonly interface property",
      lang: "typescript",
      line: "  readonly timeoutMs: number;",
      name: "timeoutMs",
      expectedSubstr: "timeoutMs",
      expectedCol: 11,
    },
    {
      label: "ts optional readonly property",
      lang: "typescript",
      line: "  readonly unusedFlag?: boolean;",
      name: "unusedFlag",
      expectedSubstr: "unusedFlag",
      expectedCol: 11,
    },
    {
      label: "ts definite assignment field",
      lang: "typescript",
      line: "  private count!: number;",
      name: "count",
      expectedSubstr: "count",
      expectedCol: 10,
    },
    {
      label: "ts decorator with matching string argument",
      lang: "typescript",
      line: '  @Inject("token") readonly token: string;',
      name: "token",
      expectedSubstr: "token",
      expectedCol: 28,
    },
    {
      label: "ts literal union type alias",
      lang: "typescript",
      line: 'export type Mode = "fast" | "safe";',
      name: "Mode",
      expectedSubstr: "Mode",
      expectedCol: 12,
    },
    // Python
    {
      label: "python annotated class attribute",
      lang: "python",
      line: "    max_jobs: int = 8",
      name: "max_jobs",
      expectedSubstr: "max_jobs",
      expectedCol: 4,
    },
    {
      label: "python self attribute assignment",
      lang: "python",
      line: "        self.max_jobs = 8",
      name: "max_jobs",
      expectedSubstr: "max_jobs",
      expectedCol: 13,
    },
    {
      label: "python module constant",
      lang: "python",
      line: "MODULE_LIMIT: int = 128",
      name: "MODULE_LIMIT",
      expectedSubstr: "MODULE_LIMIT",
      expectedCol: 0,
    },
    // C#
    {
      label: "csharp property",
      lang: "csharp",
      line: "    public decimal Total { get; set; }",
      name: "Total",
      expectedSubstr: "Total",
      expectedCol: 19,
    },
    {
      label: "csharp same-name type and property selects property not type",
      lang: "csharp",
      line: "    public Order Order { get; set; }",
      name: "Order",
      expectedSubstr: "Order",
      expectedCol: 17,
    },
    {
      label: "csharp verbatim @event queried as 'event'",
      lang: "csharp",
      line: "    public int @event { get; set; }",
      name: "event",
      expectedSubstr: "event",
      expectedCol: 16,
    },
    {
      label: "csharp verbatim @event queried as '@event'",
      lang: "csharp",
      line: "    public int @event { get; set; }",
      name: "@event",
      expectedSubstr: "event",
      expectedCol: 16,
    },
    {
      label: "csharp attribute string does not hijack property Total",
      lang: "csharp",
      line: '    [JsonProperty("Total")] public decimal Total { get; set; }',
      name: "Total",
      expectedSubstr: "Total",
      expectedCol: 43,
    },
    {
      label: "csharp expression-bodied property",
      lang: "csharp",
      line: "    public decimal Total => _total;",
      name: "Total",
      expectedSubstr: "Total",
      expectedCol: 19,
    },
  ];

  for (const row of rows) {
    const col = mod.anchorIdentifierColumn(row.line, row.name, row.lang);
    assert.strictEqual(col, row.expectedCol, `${row.label}: expected col ${row.expectedCol}, got ${col}`);
    assert.strictEqual(
      row.line.slice(col, col + row.expectedSubstr.length),
      row.expectedSubstr,
      `${row.label}: slice mismatch at col ${col}`,
    );
  }

  // Comment-only lines must return undefined (never anchor inside comments).
  assert.strictEqual(mod.anchorIdentifierColumn("    # max_jobs", "max_jobs", "python"), undefined);
  assert.strictEqual(mod.anchorIdentifierColumn("    // seal_spare", "seal_spare", "rust"), undefined);
});

test("extractDeclaredIdentifierOnLine handles fields, variants, generic C# types, and rejects comment/noise lines", () => {
  const rows = [
    { label: "rust pub(super) field", lang: "rust", line: "    pub(super) seal_spare: usize,", name: "seal_spare", col: 15 },
    { label: "rust raw ident field", lang: "rust", line: "    pub(crate) r#type: usize,", name: "type", col: 17 },
    { label: "rust enum variant", lang: "rust", line: "    Wait,", name: "Wait", col: 4 },
    { label: "go struct field", lang: "go", line: "\tMaxRetries int", name: "MaxRetries", col: 1 },
    { label: "ts readonly optional prop", lang: "typescript", line: "  readonly unusedFlag?: boolean;", name: "unusedFlag", col: 11 },
    { label: "python annotated attr", lang: "python", line: "    max_jobs: int = 8", name: "max_jobs", col: 4 },
    { label: "python self attr", lang: "python", line: "        self.max_jobs = 8", name: "max_jobs", col: 13 },
    {
      label: "csharp generic Dictionary field ignores 'string,' inside <...>",
      lang: "csharp",
      line: "    public Dictionary<string, int> Counts = new();",
      name: "Counts",
      col: 35,
    },
    { label: "csharp same-name property", lang: "csharp", line: "    public Order Order { get; set; }", name: "Order", col: 17 },
    { label: "csharp verbatim @event", lang: "csharp", line: "    public int @event;", name: "event", col: 16 },
    { label: "csharp verbatim keyword @class", lang: "csharp", line: "    public int @class { get; set; }", name: "class", col: 16 },
  ];

  for (const row of rows) {
    const res = mod.extractDeclaredIdentifierOnLine(row.line, row.lang);
    assert.deepStrictEqual(res, { name: row.name, column: row.col }, row.label);
  }

  assert.strictEqual(mod.extractDeclaredIdentifierOnLine("    // nothing here", "rust"), undefined);
  assert.strictEqual(mod.extractDeclaredIdentifierOnLine("    return 0;", "rust"), undefined);
});

test("ensureRefsIdentifierCursor shifts off col 0, pub, r#, and @ sigils onto identifier body", () => {
  const rsLines = ["pub struct S {", "    pub(super) seal_spare: usize,", "    pub r#type: u32,", "}"];
  const fixedCol0 = mod.ensureRefsIdentifierCursor(
    { uri: "file:///s.rs", line: 1, character: 0 },
    "S::seal_spare",
    rsLines,
    "rust",
  );
  assert.strictEqual(fixedCol0.character, 15);

  const fixedPub = mod.ensureRefsIdentifierCursor(
    { uri: "file:///s.rs", line: 1, character: 4 },
    "S::seal_spare",
    rsLines,
    "rust",
  );
  assert.strictEqual(fixedPub.character, 15);

  const fixedRaw = mod.ensureRefsIdentifierCursor(
    { uri: "file:///s.rs", line: 2, character: 8 }, // 'r' of 'r#type'
    "S::r#type",
    rsLines,
    "rust",
  );
  assert.strictEqual(fixedRaw.character, 10); // 't' of 'r#type'

  const csLines = ["class C {", "    public int @event { get; set; }", "}"];
  const fixedAt = mod.ensureRefsIdentifierCursor(
    { uri: "file:///C.cs", line: 1, character: 15 }, // '@' of '@event'
    "C.event",
    csLines,
    "csharp",
  );
  assert.strictEqual(fixedAt.character, 16); // 'e' of '@event'
});

// ---------------------------------------------------------------------------
// 2. Reference-site test classification without 3-line lookback bleed
// ---------------------------------------------------------------------------

test("isTestReferenceSite classifies enclosing test blocks accurately with zero lookback bleed across closed tests", () => {
  // Put workspace under a parent directory named "test" to prove ancestor path
  // segments above workspaceRoot never cause false test classification!
  const outer = mkTmpWorkspace("c87p2-anc-");
  const ws = path.join(outer, "test", "repo");
  fs.mkdirSync(ws, { recursive: true });

  // Rust: closed #[test] fn immediately followed by prod fn 2 lines below + #[cfg(test)] mod
  const rsLines = [
    "#[test]", // 0
    "fn quick_test() { let _ = x.f; }", // 1
    "pub fn prod_after_test() {", // 2
    "    let _ = x.f;", // 3  <- MUST be prod (false), NOT bleeding from line 0!
    "}", // 4
    "#[cfg(test)]", // 5
    "mod tests {", // 6
    '    const S: &str = r#"}}}"#;', // 7  <- raw string braces must not prematurely close mod tests
    "    fn helper() {", // 8
    "        let _ = x.f;", // 9  <- MUST be test (true)!
    "    }", // 10
    "}", // 11
    "pub fn prod_after_mod() { let _ = x.f; }", // 12 <- MUST be prod (false)!
  ];
  const rsFile = path.join(ws, "src", "lib.rs");
  const rsCache = new Map();
  assert.strictEqual(
    mod.isTestReferenceSite({ languageId: "rust", filePath: rsFile, workspaceRoot: ws, inWorkspace: true, lines: rsLines, line0: 1, rustCfgTestCache: rsCache }),
    true,
    "standalone #[test] body must be test",
  );
  assert.strictEqual(
    mod.isTestReferenceSite({ languageId: "rust", filePath: rsFile, workspaceRoot: ws, inWorkspace: true, lines: rsLines, line0: 3, rustCfgTestCache: rsCache }),
    false,
    "prod fn 2 lines after closed #[test] must NOT bleed as test",
  );
  assert.strictEqual(
    mod.isTestReferenceSite({ languageId: "rust", filePath: rsFile, workspaceRoot: ws, inWorkspace: true, lines: rsLines, line0: 9, rustCfgTestCache: rsCache }),
    true,
    "helper inside #[cfg(test)] mod after raw-string braces must be test",
  );
  assert.strictEqual(
    mod.isTestReferenceSite({ languageId: "rust", filePath: rsFile, workspaceRoot: ws, inWorkspace: true, lines: rsLines, line0: 12, rustCfgTestCache: rsCache }),
    false,
    "prod fn after closing #[cfg(test)] mod must be prod",
  );

  // C#: non-*Tests.cs file containing [Fact], [Theory], expression-bodied [TestMethod],
  // commented /* [Fact] */, and prod method right after a closed [Fact] with `new[] { ... }`!
  const csLines = [
    "namespace Demo;", // 0
    "public class Mixed", // 1
    "{", // 2
    "    [Fact] public void QuickFact() { var a = o.Total; }", // 3
    "    public decimal ProdRightAfter()", // 4
    "    {", // 5
    "        var arr = new[] { 1, 2 };", // 6 <- '[' in `new[]` must NOT bleed from line 3!
    "        return o.Total;", // 7 <- MUST be prod (false)!
    "    }", // 8
    "    /* [Fact] */", // 9
    "    public decimal ProdAfterBlockComment()", // 10
    "    {", // 11
    "        return o.Total;", // 12 <- MUST be prod (false)!
    "    }", // 13
    "    [Theory]", // 14
    "    [InlineData(1)]", // 15
    "    public void DeepTheory(int x)", // 16
    "    {", // 17
    "        var a = 1;", // 18
    "        var b = 2;", // 19
    "        var c = 3;", // 20
    "        var d = 4;", // 21
    "        var t = o.Total + x;", // 22 <- 8 lines below [Theory], MUST be test (true)!
    "    }", // 23
    "    [TestMethod]", // 24
    "    public void ExprTest() =>", // 25
    "        Assert(o.Total > 0);", // 26 <- expression-bodied test, MUST be test (true)!
    "}", // 27
  ];
  const csFile = path.join(ws, "Mixed.cs");
  const csCache = new Map();
  const csCheck = (line0, expected, label) => {
    assert.strictEqual(
      mod.isTestReferenceSite({
        languageId: "csharp",
        filePath: csFile,
        workspaceRoot: ws,
        inWorkspace: true,
        lines: csLines,
        line0,
        csharpTestSpanCache: csCache,
      }),
      expected,
      label,
    );
  };
  csCheck(3, true, "single-line [Fact] method must be test");
  csCheck(6, false, "new[] inside prod method after closed [Fact] must NOT bleed");
  csCheck(7, false, "prod method body 4 lines after closed [Fact] must be prod");
  csCheck(12, false, "block-commented /* [Fact] */ must NOT classify prod method as test");
  csCheck(22, true, "deep line inside [Theory] method must be test");
  csCheck(26, true, "expression-bodied [TestMethod] must be test");

  // File-path table across Go, TS, Python (under `/test/repo/...` ancestor trap!)
  const pathRows = [
    { lang: "go", rel: "pkg/run.go", expected: false },
    { lang: "go", rel: "pkg/run_test.go", expected: true },
    { lang: "typescript", rel: "src/app.ts", expected: false },
    { lang: "typescript", rel: "src/app.test.ts", expected: true },
    { lang: "typescript", rel: "src/__tests__/helper.ts", expected: true },
    { lang: "python", rel: "worker.py", expected: false },
    { lang: "python", rel: "test_worker.py", expected: true },
    { lang: "python", rel: "worker_test.py", expected: true },
    { lang: "python", rel: "conftest.py", expected: true },
    { lang: "python", rel: "tests/util.py", expected: true },
  ];
  for (const row of pathRows) {
    assert.strictEqual(
      mod.isTestReferenceSite({
        languageId: row.lang,
        filePath: path.join(ws, row.rel),
        workspaceRoot: ws,
        inWorkspace: true,
        lines: ["x = 1"],
        line0: 0,
      }),
      row.expected,
      `${row.lang} ${row.rel} expected isTest=${row.expected}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. collectVerbatimWindows additive budgeting options
// ---------------------------------------------------------------------------

test("collectVerbatimWindows stopOnBudgetOverflow prevents tiny trailing sites from leapfrogging dropped higher-priority sites and measures UTF-8 bytes", () => {
  const bigLine = "a".repeat(200);
  const cjkLine = "日".repeat(40); // 40 UTF-16 chars, 120 UTF-8 bytes!
  const files = new Map([
    ["/repo/heavy.rs", [bigLine, bigLine, bigLine].join("\n")],
    ["/repo/tiny.rs", "x\n"],
    ["/repo/cjk.rs", [cjkLine, cjkLine].join("\n")],
  ]);
  const readFileText = (f) => files.get(f);

  // Without stopOnBudgetOverflow: tiny.rs would leapfrog heavy.rs
  const leapfrog = mod.collectVerbatimWindows(
    [
      { file: "/repo/heavy.rs", line: 1 },
      { file: "/repo/tiny.rs", line: 0 },
    ],
    { linesBefore: 0, linesAfter: 0, maxWindows: 0, maxChars: 50, readFileText },
  );
  assert.strictEqual(leapfrog.truncated, true);
  assert.strictEqual(leapfrog.windows.length, 1);
  assert.strictEqual(leapfrog.windows[0].file, "/repo/tiny.rs");

  // With stopOnBudgetOverflow: heavy.rs overflows -> stops immediately, tiny.rs NEVER leapfrogs!
  const admitted = [];
  const strictPrefix = mod.collectVerbatimWindows(
    [
      { file: "/repo/heavy.rs", line: 1 },
      { file: "/repo/tiny.rs", line: 0 },
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 0,
      maxChars: 50,
      stopOnBudgetOverflow: true,
      onSiteAdmitted: (idx) => admitted.push(idx),
      readFileText,
    },
  );
  assert.strictEqual(strictPrefix.truncated, true);
  assert.deepStrictEqual(strictPrefix.windows, []);
  assert.deepStrictEqual(admitted, []);

  // UTF-8 byte measurement: 40 CJK chars = 120 UTF-8 bytes (> 80 maxChars in byte mode, <= 80 in char mode)
  const charMode = mod.collectVerbatimWindows([{ file: "/repo/cjk.rs", line: 0 }], {
    linesBefore: 0,
    linesAfter: 0,
    maxWindows: 0,
    maxChars: 80,
    measureBytes: false,
    readFileText,
  });
  assert.strictEqual(charMode.windows.length, 1);

  const byteMode = mod.collectVerbatimWindows([{ file: "/repo/cjk.rs", line: 0 }], {
    linesBefore: 0,
    linesAfter: 0,
    maxWindows: 0,
    maxChars: 80,
    measureBytes: true,
    stopOnBudgetOverflow: true,
    readFileText,
  });
  assert.strictEqual(byteMode.windows.length, 0);
  assert.strictEqual(byteMode.truncated, true);
});

// ---------------------------------------------------------------------------
// 4. refsWithExtractor full pipeline invariants & provenZero matrix
// ---------------------------------------------------------------------------

test("refsWithExtractor enforces workspace boundary, code-unit sort, dedup, field-vs-method ambiguity, :line fallback, budget cap, and complete provenZero matrix", async () => {
  const ws = mkTmpWorkspace("c87p2-core-");
  const siblingExt = `${ws}-ext`;
  fs.mkdirSync(siblingExt, { recursive: true });
  tmpDirs.push(siblingExt);

  const shardRs = [
    "pub struct Config {", // 1
    "    pub(super) timeout: u64,", // 2
    "}", // 3
    "impl Config {", // 4
    "    pub fn timeout(&self) -> u64 { self.timeout }", // 5
    "}", // 6
    "pub struct Lone {", // 7
    "    pub(super) slot: usize,", // 8
    "}", // 9
    "",
  ].join("\n");

  writeFiles(ws, {
    "src/shard.rs": shardRs,
    "src/A_cjk.rs": `pub fn cjk(l: &Lone) -> usize {\n    // ${"漢".repeat(120)}\n    l.slot\n}\n`,
    "src/B_upper.rs": "pub fn b(l: &Lone) -> usize {\n    l.slot\n}\n",
    "src/a_lower.rs": "pub fn a(l: &Lone) -> usize {\n    l.slot + l.slot\n}\n",
    "vendor/v.rs": "pub fn v() { let _ = l.slot; }\n",
    "node_modules/n.rs": "pub fn n() { let _ = l.slot; }\n",
  });
  fs.writeFileSync(path.join(siblingExt, "out.rs"), "pub fn ext() { let _ = l.slot; }\n", "utf8");

  const shardAbs = path.join(ws, "src/shard.rs");
  const bAbs = path.join(ws, "src/B_upper.rs");
  const aAbs = path.join(ws, "src/a_lower.rs");
  const cjkAbs = path.join(ws, "src/A_cjk.rs");
  const vendorAbs = path.join(ws, "vendor/v.rs");
  const nmAbs = path.join(ws, "node_modules/n.rs");
  const extAbs = path.join(siblingExt, "out.rs");

  const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const docSyms = [
    {
      name: "Config",
      kind: 23,
      range: mkR(0, 0, 2, 1),
      selectionRange: mkR(0, 11, 0, 17),
      children: [
        { name: "timeout", kind: 8, range: mkR(1, 0, 1, 28), selectionRange: mkR(1, 4, 1, 7), children: [] },
      ],
    },
    {
      name: "impl Config",
      kind: 5,
      range: mkR(3, 0, 5, 1),
      selectionRange: mkR(3, 0, 3, 11),
      children: [
        { name: "timeout", kind: 6, range: mkR(4, 4, 4, 49), selectionRange: mkR(4, 11, 4, 18), children: [] },
      ],
    },
    {
      name: "Lone",
      kind: 23,
      range: mkR(6, 0, 8, 1),
      selectionRange: mkR(6, 11, 6, 15),
      // Deliberately omit child `slot` in one sub-case below to test :line fallback!
      children: [
        { name: "slot", kind: 8, range: mkR(7, 0, 7, 26), selectionRange: mkR(7, 0, 7, 4), children: [] },
      ],
    },
  ];

  // 1. Field-vs-method collision (`Config::timeout`) stays strictly ambiguous with qualified labels in `refs`
  {
    const ex = { documentSymbols: async () => docSyms, references: async () => [] };
    const ambig = await mod.refsWithExtractor(ex, {
      file: shardAbs,
      languageId: "rust",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "Config::timeout" },
    });
    assert.strictEqual(ambig.status, "ambiguous");
    assert.deepStrictEqual(
      ambig.candidates.map((c) => c.line).sort((x, y) => x - y),
      [2, 5],
    );
    assert.ok(ambig.candidates.every((c) => c.label === "Config::timeout"));
  }

  // 2. `:line` member fallback when `documentSymbol` omits child `slot` inside `struct Lone`
  {
    let seenCursor = null;
    const omitChildSyms = docSyms.map((s) => (s.name === "Lone" ? { ...s, children: [] } : s));
    const ex = {
      documentSymbols: async () => omitChildSyms,
      references: async (cursor) => {
        seenCursor = cursor;
        return [];
      },
    };
    const res = await mod.refsWithExtractor(ex, {
      file: shardAbs,
      languageId: "rust",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "line", line: 8 },
    });
    assert.strictEqual(res.status, "ok");
    assert.strictEqual(res.result.symbol, "Lone::slot");
    assert.strictEqual(res.result.line, 8);
    assert.deepStrictEqual(seenCursor, { uri: pathToFileURL(shardAbs).href, line: 7, character: 15 });
  }

  // 3. Code-unit sorting (`B_upper.rs` < `a_lower.rs`), exact dedup, decl exclusion,
  //    external/vendor/node_modules counting, and same-line multi-column preservation
  {
    const ex = {
      documentSymbols: async () => docSyms,
      references: async () => [
        // Declaration site -> excluded (NOT counted in externalCount!)
        { uri: pathToFileURL(shardAbs).href, line: 7, character: 15, endLine: 7, endCharacter: 19 },
        // External sibling + vendor + node_modules (including duplicate external) -> externalCount = 3
        { uri: pathToFileURL(extAbs).href, line: 0, character: 23, endLine: 0, endCharacter: 27 },
        { uri: pathToFileURL(extAbs).href, line: 0, character: 23, endLine: 0, endCharacter: 27 },
        { uri: pathToFileURL(vendorAbs).href, line: 0, character: 23, endLine: 0, endCharacter: 27 },
        { uri: pathToFileURL(nmAbs).href, line: 0, character: 23, endLine: 0, endCharacter: 27 },
        // Workspace refs unsorted + exact duplicate
        { uri: pathToFileURL(aAbs).href, line: 1, character: 15, endLine: 1, endCharacter: 19 },
        { uri: pathToFileURL(aAbs).href, line: 1, character: 6, endLine: 1, endCharacter: 10 },
        { uri: pathToFileURL(aAbs).href, line: 1, character: 6, endLine: 1, endCharacter: 10 }, // dup!
        { uri: pathToFileURL(bAbs).href, line: 1, character: 6, endLine: 1, endCharacter: 10 },
      ],
    };
    const out = await mod.refsWithExtractor(ex, {
      file: shardAbs,
      languageId: "rust",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "Lone::slot" },
    });
    assert.strictEqual(out.status, "ok");
    const r = out.result;
    assert.strictEqual(r.externalCount, 3);
    assert.strictEqual(r.totalWorkspaceRefs, 3);
    assert.strictEqual(r.shownRefs, 3);
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.provenZero, false);
    assert.deepStrictEqual(
      r.refs.map((e) => [path.basename(e.file), e.line, e.column]),
      [
        ["B_upper.rs", 2, 7],
        ["a_lower.rs", 2, 7],
        ["a_lower.rs", 2, 16],
      ],
    );
  }

  // 4. Ultra-tight `--budget 1` drops cleanly to 0 shown refs (never treats <=0 remaining bytes as unlimited!)
  //    AND multi-byte CJK respects UTF-8 byte budget strictly!
  {
    const ex = {
      documentSymbols: async () => docSyms,
      references: async () => [
        { uri: pathToFileURL(cjkAbs).href, line: 2, character: 6, endLine: 2, endCharacter: 10 },
        { uri: pathToFileURL(bAbs).href, line: 1, character: 6, endLine: 1, endCharacter: 10 },
      ],
    };
    const tiny = await mod.refsWithExtractor(ex, {
      file: shardAbs,
      languageId: "rust",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "Lone::slot" },
      budget: 1,
    });
    assert.strictEqual(tiny.status, "ok");
    assert.strictEqual(tiny.result.totalWorkspaceRefs, 2);
    assert.strictEqual(tiny.result.shownRefs, 0);
    assert.strictEqual(tiny.result.windows.length, 0);
    assert.strictEqual(tiny.result.truncated, true);
    assert.strictEqual(tiny.result.provenZero, false);
    assert.ok(typeof tiny.result.unverifiedReason === "string" && tiny.result.unverifiedReason.includes("--budget"));

    // CJK window is ~385 UTF-8 bytes; with budget 100 (= 400 bytes total, minus header ~180 = ~220 window bytes),
    // CJK overflows and `stopOnBudgetOverflow` prevents `B_upper.rs` from leapfrogging it!
    const cjkTight = await mod.refsWithExtractor(ex, {
      file: shardAbs,
      languageId: "rust",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "Lone::slot" },
      budget: 100,
    });
    assert.strictEqual(cjkTight.status, "ok");
    assert.strictEqual(cjkTight.result.truncated, true);
    assert.strictEqual(cjkTight.result.shownRefs, 0);
  }

  // 5. Complete `provenZero` matrix
  // 5a. Missing `references` method -> provenZero: false + unverifiedReason
  {
    const out = await mod.refsWithExtractor(
      { documentSymbols: async () => docSyms },
      { file: shardAbs, languageId: "rust", projectRoot: ws, workspaceRoot: ws, target: { kind: "symbol", symbolSpec: "Lone::slot" } },
    );
    assert.strictEqual(out.status, "ok");
    assert.strictEqual(out.result.provenZero, false);
    assert.match(out.result.unverifiedReason, /references\(\)/);
  }

  // 5b. Throwing `references()` -> provenZero: false + unverifiedReason
  {
    const out = await mod.refsWithExtractor(
      {
        documentSymbols: async () => docSyms,
        references: async () => {
          throw new Error("RPC channel closed");
        },
      },
      { file: shardAbs, languageId: "rust", projectRoot: ws, workspaceRoot: ws, target: { kind: "symbol", symbolSpec: "Lone::slot" } },
    );
    assert.strictEqual(out.status, "ok");
    assert.strictEqual(out.result.provenZero, false);
    assert.match(out.result.unverifiedReason, /RPC channel closed/);
  }

  // 5c. Extractor dies during `references()` and returns [] (core stdio transport contract!) -> provenZero: false!
  {
    let alive = true;
    const out = await mod.refsWithExtractor(
      {
        documentSymbols: async () => docSyms,
        isAlive: () => alive,
        references: async () => {
          alive = false;
          return [];
        },
      },
      { file: shardAbs, languageId: "rust", projectRoot: ws, workspaceRoot: ws, target: { kind: "symbol", symbolSpec: "Lone::slot" } },
    );
    assert.strictEqual(out.status, "ok");
    assert.strictEqual(out.result.provenZero, false);
    assert.match(out.result.unverifiedReason, /exited|unhealthy/i);
  }

  // 5d. Unmappable non-file URI -> provenZero: false + externalCount: 1 + unverifiedReason
  {
    const out = await mod.refsWithExtractor(
      {
        documentSymbols: async () => docSyms,
        references: async () => [{ uri: "vscode-vfs://virtual/file.rs", line: 0, character: 0, endLine: 0, endCharacter: 4 }],
      },
      { file: shardAbs, languageId: "rust", projectRoot: ws, workspaceRoot: ws, target: { kind: "symbol", symbolSpec: "Lone::slot" } },
    );
    assert.strictEqual(out.status, "ok");
    assert.strictEqual(out.result.provenZero, false);
    assert.strictEqual(out.result.externalCount, 1);
    assert.match(out.result.unverifiedReason, /unmappable/);
  }

  // 5e. C# unrestored vs restored both stay conservatively provenZero: false with distinct reasons
  {
    const csDir = mkTmpWorkspace("c87p2-cs-");
    writeFiles(csDir, {
      "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
      "Order.cs": "namespace Demo;\npublic class Order { public int Id { get; set; } }\n",
    });
    const orderAbs = path.join(csDir, "Order.cs");
    const csSyms = [
      {
        name: "Order",
        kind: 5,
        range: mkR(1, 0, 1, 52),
        selectionRange: mkR(1, 13, 1, 18),
        children: [{ name: "Id : int", kind: 7, range: mkR(1, 21, 1, 50), selectionRange: mkR(1, 32, 1, 34), children: [] }],
      },
    ];
    const ex = { documentSymbols: async () => csSyms, references: async () => [] };

    const unrestored = await mod.refsWithExtractor(ex, {
      file: orderAbs,
      languageId: "csharp",
      projectRoot: csDir,
      workspaceRoot: csDir,
      target: { kind: "symbol", symbolSpec: "Order::Id" },
      restoreHealth: { restored: false, unrestoredProjects: [path.join(csDir, "App.csproj")] },
    });
    assert.strictEqual(unrestored.status, "ok");
    assert.strictEqual(unrestored.result.provenZero, false);
    assert.match(unrestored.result.unverifiedReason, /project\.assets\.json|unrestored/i);

    const restored = await mod.refsWithExtractor(ex, {
      file: orderAbs,
      languageId: "csharp",
      projectRoot: csDir,
      workspaceRoot: csDir,
      target: { kind: "symbol", symbolSpec: "Order::Id" },
      restoreHealth: { restored: true, unrestoredProjects: [] },
    });
    assert.strictEqual(restored.status, "ok");
    assert.strictEqual(restored.result.provenZero, false);
    assert.match(restored.result.unverifiedReason, /roslyn/i);
  }
});

// ---------------------------------------------------------------------------
// 5. formatRefsText rendering invariants
// ---------------------------------------------------------------------------

test("formatRefsText formats provenZero, unverified (--no-tests), truncated, and verbatim windows accurately", () => {
  assert.strictEqual(mod.DEFAULT_REFS_BUDGET, 2_000);
  assert.strictEqual(mod.DEFAULT_REFS_MAX, 25);
  assert.strictEqual(mod.DEFAULT_REFS_CONTEXT, 1);

  const ws = "/tmp/ws-format";
  const base = {
    symbol: "ShardCore::seal_spare",
    kind: "field",
    file: `${ws}/src/shard.rs`,
    line: 2,
    languageId: "rust",
    refs: [],
    windows: [],
    totalWorkspaceRefs: 0,
    shownRefs: 0,
    truncated: false,
    externalCount: 0,
    provenZero: true,
  };

  const provenText = mod.formatRefsText(base, ws);
  assert.strictEqual(
    provenText,
    "ShardCore::seal_spare (field, rust) in src/shard.rs:2\n0 refs (provenZero)",
  );

  const maskedText = mod.formatRefsText(
    {
      ...base,
      filteredTestCount: 2,
      provenZero: false,
      unverifiedReason: "0 production refs (2 test ref(s) excluded by --no-tests)",
    },
    ws,
  );
  assert.ok(!maskedText.includes("provenZero"));
  assert.strictEqual(
    maskedText,
    "ShardCore::seal_spare (field, rust) in src/shard.rs:2\n0 refs (unverified: 0 production refs (2 test ref(s) excluded by --no-tests))",
  );

  const truncText = mod.formatRefsText(
    {
      ...base,
      refs: [{ file: `${ws}/src/a.rs`, line: 4, column: 13, isTest: false }],
      windows: [{ file: `${ws}/src/a.rs`, startLine: 3, endLine: 5, text: "\t{\n\t    let x = c.seal_spare;\n\t}" }],
      totalWorkspaceRefs: 10,
      shownRefs: 1,
      truncated: true,
      filteredTestCount: 3,
      provenZero: false,
    },
    ws,
  );
  assert.strictEqual(
    truncText,
    [
      "ShardCore::seal_spare (field, rust) in src/shard.rs:2",
      "1/10 refs (3 test refs excluded by --no-tests; truncated)",
      "src/a.rs:3-5",
      "\t{\n\t    let x = c.seal_spare;\n\t}",
    ].join("\n"),
  );
});

// ---------------------------------------------------------------------------
// 6. Root-cause regression & seeded property tests (P2-F1..P2-F7)
// ---------------------------------------------------------------------------

function makeSeededRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

test("refsWithExtractor degrades honestly on non-array replies and ignores malformed ref elements", async () => {
  const ws = mkTmpWorkspace("c87p2-nonarr-");
  writeFiles(ws, {
    "src/lib.rs": "pub struct S {\n    pub slot: usize,\n}\npub fn use_it(s: &S) -> usize {\n    s.slot\n}\n",
  });
  const file = path.join(ws, "src/lib.rs");
  const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const docSyms = [
    {
      name: "S",
      kind: 23,
      range: mkR(0, 0, 2, 1),
      selectionRange: mkR(0, 11, 0, 12),
      children: [{ name: "slot", kind: 8, range: mkR(1, 4, 1, 19), selectionRange: mkR(1, 8, 1, 12), children: [] }],
    },
  ];

  const badReplies = [
    { label: "undefined", value: undefined },
    { label: "null", value: null },
    { label: "object", value: { items: [] } },
    { label: "string", value: "error" },
    { label: "number", value: 42 },
  ];
  for (const row of badReplies) {
    const out = await mod.refsWithExtractor(
      { documentSymbols: async () => docSyms, references: async () => row.value },
      { file, languageId: "rust", projectRoot: ws, workspaceRoot: ws, target: { kind: "symbol", symbolSpec: "S::slot" } },
    );
    assert.strictEqual(out.status, "ok", row.label);
    assert.strictEqual(out.result.provenZero, false, `${row.label}: must never claim provenZero`);
    assert.match(out.result.unverifiedReason, /non-array/i, `${row.label}: expected descriptive unverifiedReason`);
  }

  // Malformed array elements must be skipped without throwing while keeping valid refs.
  const mixed = await mod.refsWithExtractor(
    {
      documentSymbols: async () => docSyms,
      references: async () => [
        null,
        undefined,
        { uri: 123, line: 4, character: 6 },
        { uri: pathToFileURL(file).href, line: -1, character: 0 },
        { uri: pathToFileURL(file).href, line: 4, character: 6, endLine: 4, endCharacter: 10 },
      ],
    },
    { file, languageId: "rust", projectRoot: ws, workspaceRoot: ws, target: { kind: "symbol", symbolSpec: "S::slot" } },
  );
  assert.strictEqual(mixed.status, "ok");
  assert.strictEqual(mixed.result.totalWorkspaceRefs, 1);
  assert.strictEqual(mixed.result.refs[0].line, 5);
  assert.strictEqual(mixed.result.refs[0].column, 7);
});

test("Rust attribute scrubber preserves field anchoring across raw strings, byte/char literals, lifetimes, nested comments (table + seeded property)", () => {
  const rows = [
    { label: "r# raw string with quote+bracket", line: '    #[doc = r#"a" ] b"#] pub count: usize,' },
    { label: "r## raw string hijacking ident", line: '    #[doc = r##"a"# ] count: b"##] pub count: usize,' },
    { label: "br# byte raw string", line: '    #[attr(br#"x" ] count: y"#)] pub count: usize,' },
    { label: "cr# c-raw string", line: '    #[attr(cr#"x" ] count: y"#)] pub count: usize,' },
    { label: "plain r raw string", line: '    #[doc = r"] count: "] pub count: usize,' },
    { label: "char literal closing bracket", line: "    #[attr(']', count = 1)] pub count: usize," },
    { label: "byte literal closing bracket", line: "    #[attr(b']', count = 1)] pub count: usize," },
    { label: "escaped quote char literal", line: "    #[attr('\\'', ']', count = 1)] pub count: usize," },
    { label: "hex/unicode char literal", line: "    #[attr('\\x5d', '\\u{5d}', count = 1)] pub count: usize," },
    { label: "lifetimes inside attribute", line: "    #[attr('a, 'static, count = 1)] pub count: usize," },
    { label: "nested block comment with bracket", line: "    #[attr(/* outer /* ] */ count = 1 */)] pub count: usize," },
    { label: "spaced # [ ... ] attribute", line: '    # [doc = r#"a" ] count: "#] pub count: usize,' },
  ];
  for (const row of rows) {
    const expected = row.line.lastIndexOf("count");
    assert.strictEqual(mod.anchorIdentifierColumn(row.line, "count", "rust"), expected, row.label);
  }

  // Seeded property test: 60 randomized Rust attributes with raw strings, char/byte
  // literals, lifetimes, nested comments, and decoy `count:` / `count = 1` tokens.
  const rng = makeSeededRng(0x87f6a11c);
  const rawPrefixes = ["r", "br", "cr"];
  const fragments = [
    () => {
      const p = pick(rng, rawPrefixes);
      const hashes = "#".repeat(Math.floor(rng() * 3) + 1);
      return `${p}${hashes}"a" ] count: b"${hashes}`;
    },
    () => "']', count = 1",
    () => "b']', count: usize",
    () => "'\\'', ']', count = 2",
    () => "'a, 'static, count = 3",
    () => "/* outer /* ] count: */ inner ] */",
    () => '"escaped \\"] count:"',
  ];
  for (let trial = 0; trial < 60; trial++) {
    const countFrags = 1 + Math.floor(rng() * 3);
    const body = Array.from({ length: countFrags }, () => pick(rng, fragments)()).join(", ");
    const vis = pick(rng, ["pub ", "pub(crate) ", "pub(in crate::count) ", ""]);
    const line = `    #[cfg_attr(all(), meta(${body}))] ${vis}count: usize,`;
    const want = line.lastIndexOf("count");
    const got = mod.anchorIdentifierColumn(line, "count", "rust");
    assert.strictEqual(got, want, `seed=0x87f6a11c trial=${trial} line=${JSON.stringify(line)}`);
  }
});

test("C# member anchoring & multi-language extractDeclaredIdentifierOnLine handle modifiers, generics, tuples, and embeds (table + seeded property)", () => {
  const csAnchorRows = [
    { label: "static same-name field", line: "    public static Order Order;", name: "Order", want: 24 },
    { label: "const same-name field", line: "    public const Order Order = null;", name: "Order", want: 23 },
    { label: "event same-name field", line: "    public event Order Order;", name: "Order", want: 23 },
    { label: "volatile same-name field", line: "    private volatile Order Order;", name: "Order", want: 27 },
    { label: "ref readonly property", line: "    public ref readonly Order Order => ref _order;", name: "Order", want: 30 },
    { label: "nullable array property", line: "    public Order?[] Order { get; set; }", name: "Order", want: 20 },
    { label: "unsafe pointer field", line: "    public unsafe Order* Order;", name: "Order", want: 25 },
    { label: "nested generic property", line: "    public Dictionary<Func<Order, Order>, int> Order { get; set; }", name: "Order", want: 47 },
    { label: "named tuple array property", line: "    public (Order First, int Second)[] Order { get; set; }", name: "Order", want: 39 },
    { label: "generic method with generic return", line: "    public Dictionary<Run, int> Run<T>(Run x)", name: "Run", want: 32 },
    { label: "explicit interface property", line: "    Order IHasOrder<Order>.Order { get; set; }", name: "Order", want: 27 },
    { label: "delegate with tuple return", line: "    public delegate (Order, int) Order(Order input);", name: "Order", want: 33 },
    { label: "constructor with same-name param", line: "    public Order(Order other)", name: "Order", want: 11 },
    {
      label: "multi-declarator field skips generic initializer args",
      line: "    public Func<A, Order, int> First = new Func<A, Order, int>(), Order = null;",
      name: "Order",
      want: 66,
    },
  ];
  for (const row of csAnchorRows) {
    assert.strictEqual(mod.anchorIdentifierColumn(row.line, row.name, "csharp"), row.want, row.label);
  }

  // Multi-language extractDeclaredIdentifierOnLine
  const declRows = [
    { label: "C# const field", lang: "csharp", line: "    public const int MaxRetries = 3;", name: "MaxRetries", col: 21 },
    { label: "C# static readonly", lang: "csharp", line: "    public static readonly int Count = 0;", name: "Count", col: 31 },
    { label: "C# event field", lang: "csharp", line: "    public event EventHandler Changed;", name: "Changed", col: 30 },
    { label: "C# tuple property", lang: "csharp", line: "    public (Order, int) Order { get; set; }", name: "Order", col: 24 },
    { label: "C# delegate", lang: "csharp", line: "    public delegate void Handler(int x);", name: "Handler", col: 25 },
    { label: "C# sealed record class", lang: "csharp", line: "public sealed record class Order(int Id);", name: "Order", col: 27 },
    { label: "Rust static mut", lang: "rust", line: "pub static mut COUNTER: usize = 0;", name: "COUNTER", col: 15 },
    { label: "Rust const fn", lang: "rust", line: "pub const fn compute() -> usize { 1 }", name: "compute", col: 13 },
    { label: "Rust const unsafe extern fn", lang: "rust", line: 'pub const unsafe extern "C" fn raw_op() {}', name: "raw_op", col: 31 },
    { label: "Rust let mut", lang: "rust", line: "    let mut count = 1;", name: "count", col: 12 },
    { label: "Rust const raw ident", lang: "rust", line: "pub const r#type: usize = 0;", name: "type", col: 12 },
    { label: "TS static readonly", lang: "typescript", line: "  static readonly count: number = 0;", name: "count", col: 18 },
    { label: "TS const enum", lang: "typescript", line: "export const enum Mode { Fast }", name: "Mode", col: 18 },
    { label: "TS declare const enum", lang: "typescript", line: "export declare const enum Mode { Fast }", name: "Mode", col: 26 },
    { label: "TS async generator", lang: "typescript", line: "export async function* stream() {}", name: "stream", col: 23 },
    { label: "TS generic static method", lang: "typescript", line: "  static run<T>(x: T): void {", name: "run", col: 9 },
    { label: "Go pointer-embedded field", lang: "go", line: "\t*Inner", name: "Inner", col: 2 },
    { label: "Go pkg pointer-embedded field", lang: "go", line: "\t*pkg.Inner", name: "Inner", col: 6 },
    { label: "Go pkg value-embedded field", lang: "go", line: "\tpkg.Inner", name: "Inner", col: 5 },
    { label: "Go generic pointer-embedded with tag", lang: "go", line: '\t*Inner[T] `json:"inner"`', name: "Inner", col: 2 },
    { label: "Python async def", lang: "python", line: "async def fetch_all():", name: "fetch_all", col: 10 },
  ];
  for (const row of declRows) {
    assert.deepStrictEqual(mod.extractDeclaredIdentifierOnLine(row.line, row.lang), { name: row.name, column: row.col }, row.label);
  }

  // Seeded property test: 60 generated C# declarations where type repeats member name `Order`.
  const rng = makeSeededRng(0x87f4c5e2);
  const access = ["public", "private", "internal", "protected"];
  const extraMods = [[], ["static"], ["readonly"], ["static", "readonly"], ["const"], ["event"], ["volatile"], ["new", "static"], ["ref", "readonly"]];
  const types = [
    "Order",
    "Order?",
    "Order[]",
    "Order?[]",
    "Dictionary<Order, int>",
    "Dictionary<Func<Order, Order>, List<Order>>",
    "(Order, int)",
    "(Order Key, (int, Order) Val)?",
    "global::Demo.Map<Order, Order>[]",
  ];
  const tails = [";", " = null;", " { get; set; }", " => _order;", "(Order x)", "<T>(Order x)"];
  for (let trial = 0; trial < 60; trial++) {
    const mods = [pick(rng, access), ...pick(rng, extraMods)].join(" ");
    const ty = pick(rng, types);
    const tail = pick(rng, tails);
    const prefix = `    ${mods} ${ty} `;
    const line = `${prefix}Order${tail}`;
    const expectedCol = prefix.length;
    const gotAnchor = mod.anchorIdentifierColumn(line, "Order", "csharp");
    const gotDecl = mod.extractDeclaredIdentifierOnLine(line, "csharp");
    assert.strictEqual(gotAnchor, expectedCol, `anchor seed=0x87f4c5e2 trial=${trial} line=${JSON.stringify(line)}`);
    assert.deepStrictEqual(gotDecl, { name: "Order", column: expectedCol }, `decl seed=0x87f4c5e2 trial=${trial} line=${JSON.stringify(line)}`);
  }
});

test("findCSharpTestMethodSpans / isTestReferenceSite handle complex attributes, expr bodies, strings, indexers (table + seeded property)", () => {
  const csLines = [
    "namespace Demo;", // 0
    "public class Suite", // 1
    "{", // 2
    "    #region Tests", // 3
    "    [Trait(\"k\", \"v\"), Fact]", // 4
    "    #pragma warning disable CS0168", // 5
    "    public void CommaFact() { var a = o.Total; }", // 6 -> TEST
    "    [method: global::Xunit.Theory]", // 7
    "    [InlineData(new[] { 1, 2 }, \"]\")]", // 8
    "    public void MethodTargetTheory(int[] xs, string s)", // 9
    "    {", // 10
    "        var a = o.Total;", // 11 -> TEST
    "    }", // 12
    "    [Fact]", // 13
    "    public void ExprWithLambdaAndInit() =>", // 14
    "        Run(", // 15
    "            () => { var tmp = new Order { Id = 1 }; return tmp; },", // 16 -> TEST
    "            o.Total);", // 17 -> TEST
    "    #endregion", // 18
    "    [DisplayName(\"a, Fact\")]", // 19
    "    public string ProdStrings(int[] arr)", // 20
    "    {", // 21
    '        var a = "[Fact]";', // 22
    '        var b = @"[Theory]";', // 23
    '        var c = $"[Fact] {arr[Test]}";', // 24
    '        var d = """', // 25
    "        [Fact]", // 26
    '        """;', // 27
    "        int[] e = [Fact];", // 28
    "        if (arr[Test] == 1) { return o.Total.ToString(); }", // 29 -> PROD
    "        return arr[Fact] + o.Total.ToString();", // 30 -> PROD
    "    }", // 31
    "    [return: Fact]", // 32 (non-method target must NOT mark prod method as test)
    "    public decimal ProdReturnTarget() => o.Total;", // 33 -> PROD
    "}", // 34
  ];
  const check = (line0, expected, label) => {
    assert.strictEqual(
      mod.isTestReferenceSite({
        languageId: "csharp",
        filePath: "/ws/Suite.cs",
        workspaceRoot: "/ws",
        inWorkspace: true,
        lines: csLines,
        line0,
      }),
      expected,
      label,
    );
  };
  check(6, true, "[Trait, Fact] across #region/#pragma must be test");
  check(11, true, "[method: global::Xunit.Theory][InlineData(new[] { 1, 2 }, \"]\")] body must be test");
  check(16, true, "lambda+initializer inside expr-bodied [Fact] must be test");
  check(17, true, "trailing line of expr-bodied [Fact] must be test");
  check(29, false, "prod method with strings/raw strings/collection expr/arr[Test] must be prod");
  check(30, false, "prod return arr[Fact] + o.Total must be prod");
  check(33, false, "non-method target [return: Fact] must not mark prod method as test");

  // Seeded property test: 40 generated C# classes mixing test methods and decoy prod methods.
  const rng = makeSeededRng(0x87f5c501);
  for (let trial = 0; trial < 40; trial++) {
    const lines = ["namespace Demo;", "public class Gen", "{"];
    const probes = [];
    const nMethods = 3 + Math.floor(rng() * 4);
    for (let m = 0; m < nMethods; m++) {
      const isTest = rng() < 0.5;
      if (isTest) {
        const variant = Math.floor(rng() * 3);
        if (variant === 0) {
          lines.push("    [Theory]");
          lines.push('    [InlineData(new[] { 1, 2 }, "[ ]")]');
          lines.push(`    public void T${m}(int[] xs, string s)`);
          lines.push("    {");
          probes.push({ line0: lines.length, expected: true, kind: "theory-block" });
          lines.push("        var v = o.Total;");
          lines.push("    }");
        } else if (variant === 1) {
          lines.push("    [Fact]");
          lines.push(`    public void T${m}() =>`);
          lines.push("        Check(");
          lines.push("            new Order { Id = 1 },");
          probes.push({ line0: lines.length, expected: true, kind: "expr-body" });
          lines.push("            o.Total);");
        } else {
          lines.push('    [Trait("cat", "unit"), TestMethod]');
          lines.push(`    public void T${m}() { var v = o.Total; }`);
          probes.push({ line0: lines.length - 1, expected: true, kind: "single-line-test" });
        }
      } else {
        const decoy = pick(rng, [
          'string tag = "[Fact]"',
          'string tag = @"[Theory]"',
          'string tag = """[Test]"""',
          "int[] arr",
        ]);
        lines.push(`    public decimal P${m}(int[] arr, ${decoy === "int[] arr" ? "int x" : decoy})`);
        lines.push("    {");
        lines.push("        if (arr[Test] == 1) {");
        probes.push({ line0: lines.length, expected: false, kind: "prod-if-indexer" });
        lines.push("            return o.Total;");
        lines.push("        }");
        probes.push({ line0: lines.length, expected: false, kind: "prod-return-indexer" });
        lines.push("        return arr[Fact] + o.Total;");
        lines.push("    }");
      }
    }
    lines.push("}");
    const cache = new Map();
    for (const p of probes) {
      const got = mod.isTestReferenceSite({
        languageId: "csharp",
        filePath: "/ws/Gen.cs",
        workspaceRoot: "/ws",
        inWorkspace: true,
        lines,
        line0: p.line0,
        csharpTestSpanCache: cache,
      });
      assert.strictEqual(got, p.expected, `seed=0x87f5c501 trial=${trial} kind=${p.kind} line0=${p.line0}`);
    }
  }
});

test("Rust #[cfg(test)] non-callable items (struct/enum/union/const/static/type/use/extern/macro) classify as test without spilling", () => {
  const rsLines = [
    "pub const MAX_ITEMS: usize = 64;", // 0 -> prod
    "#[cfg(test)]", // 1
    "/// Doc comment on const", // 2
    "#[allow(dead_code)]", // 3
    "pub(crate) const TEST_LIMIT: usize = MAX_ITEMS;", // 4 -> test
    "pub fn prod_1() -> usize { MAX_ITEMS }", // 5 -> prod
    "#[cfg(test)]", // 6
    "const HARNESS: H = H {", // 7 -> test
    "    spare: MAX_ITEMS,", // 8 -> test
    "};", // 9 -> test
    "#[cfg(test)]", // 10
    "const CMP_FLAG: bool = 1 < MAX_ITEMS;", // 11 -> test (`<` comparison must not swallow file!)
    "pub fn prod_2() -> usize { MAX_ITEMS }", // 12 -> prod
    "#[cfg(test)]", // 13
    "static mut TEST_STAT: usize = { MAX_ITEMS };", // 14 -> test
    "#[cfg(test)]", // 15
    "use crate::foo::{", // 16 -> test
    "    MAX_ITEMS,", // 17 -> test
    "};", // 18 -> test
    "#[cfg(test)]", // 19
    "enum TestEnum { A(SealSpare), B { x: usize } }", // 20 -> test
    "#[cfg(test)]", // 21
    "union TestUnion { a: u32, b: f32 }", // 22 -> test
    "#[cfg(test)]", // 23
    "pub struct TupleTest(pub SealSpare);", // 24 -> test
    "#[cfg(test)]", // 25
    "struct UnitTest;", // 26 -> test
    "#[cfg(test)]", // 27
    "pub const fn const_test_helper() -> usize {", // 28 -> test
    "    MAX_ITEMS", // 29 -> test
    "}", // 30 -> test
    "#[cfg(test)]", // 31
    'extern "C" {', // 32 -> test
    "    fn foreign_test();", // 33 -> test
    "}", // 34 -> test
    "#[cfg(test)]", // 35
    "my_macro!(MAX_ITEMS);", // 36 -> test
    "#[cfg(test)]", // 37
    "my_macro! {", // 38 -> test
    "    MAX_ITEMS", // 39 -> test
    "}", // 40 -> test
    "pub fn prod_final() -> usize { MAX_ITEMS }", // 41 -> prod
  ];
  const cache = new Map();
  const check = (line0, expected, label) => {
    assert.strictEqual(
      mod.isTestReferenceSite({
        languageId: "rust",
        filePath: "/ws/src/lib.rs",
        workspaceRoot: "/ws",
        inWorkspace: true,
        lines: rsLines,
        line0,
        rustCfgTestCache: cache,
      }),
      expected,
      label,
    );
  };
  check(0, false, "top prod const");
  check(4, true, "#[cfg(test)] stacked doc+attr pub(crate) const");
  check(5, false, "prod_1 after const");
  check(8, true, "multi-line #[cfg(test)] const with struct literal braces");
  check(11, true, "#[cfg(test)] const with `<` comparison");
  check(12, false, "prod_2 after const with `<` comparison");
  check(14, true, "#[cfg(test)] static mut with block expr");
  check(17, true, "multi-line #[cfg(test)] use tree with braces");
  check(20, true, "#[cfg(test)] enum");
  check(22, true, "#[cfg(test)] union");
  check(24, true, "#[cfg(test)] tuple struct");
  check(26, true, "#[cfg(test)] unit struct");
  check(29, true, "#[cfg(test)] pub const fn body");
  check(33, true, "#[cfg(test)] extern C block");
  check(36, true, "#[cfg(test)] macro!(...);");
  check(39, true, "#[cfg(test)] macro! { ... }");
  check(41, false, "prod_final after all #[cfg(test)] items");

  // Legacy findRustCfgTestModSpans contract still excludes bodyless `mod;` and `fn;`
  const legacyLines = ["#[cfg(test)]", "mod external_tests;", "#[cfg(test)]", "fn proto();", "pub fn prod() {}"];
  assert.deepStrictEqual(mod.findRustCfgTestModSpans(legacyLines), []);
});

// ---------------------------------------------------------------------------
// 7. Regression tests: file:// sourceRoot, anchored decl regexes,
//    C# dictionary initializers / generic attrs, Rust #[cfg(test)] items & nested all()
// ---------------------------------------------------------------------------

test("resolveMapSourceToCanonical handles file:// sourceRoot with/without trailing slash, percent encoding, traversal, and # filenames", () => {
  const ws = mkTmpWorkspace("c87p2-smap-");
  const coreSrc = path.join(ws, "packages", "core", "src");
  const spacedDir = path.join(ws, "my pkg", "src");
  const sharedDir = path.join(ws, "packages", "shared");
  const mapDir = path.join(ws, "packages", "core", "dist");
  writeFiles(ws, {
    "packages/core/src/types.ts": "export type A = number;\n",
    "packages/core/src/foo#bar.ts": "export type B = number;\n",
    "packages/shared/common.ts": "export type C = number;\n",
    "my pkg/src/my file.ts": "export type D = number;\n",
  });

  const coreUrlNoSlash = pathToFileURL(coreSrc).href;
  const coreUrlSlash = `${coreUrlNoSlash}/`;
  const spacedUrlNoSlash = pathToFileURL(spacedDir).href;

  const rows = [
    {
      label: "file:// sourceRoot with trailing slash",
      sourceRoot: coreUrlSlash,
      entry: "types.ts",
      want: path.join(coreSrc, "types.ts"),
    },
    {
      label: "file:// sourceRoot without trailing slash",
      sourceRoot: coreUrlNoSlash,
      entry: "types.ts",
      want: path.join(coreSrc, "types.ts"),
    },
    {
      label: "file:// sourceRoot with parent traversal",
      sourceRoot: coreUrlSlash,
      entry: "../../shared/common.ts",
      want: path.join(sharedDir, "common.ts"),
    },
    {
      label: "file:// sourceRoot with percent-encoded dir & entry",
      sourceRoot: spacedUrlNoSlash,
      entry: "my%20file.ts",
      want: path.join(spacedDir, "my file.ts"),
    },
    {
      label: "file:// sourceRoot with literal # in sourceEntry",
      sourceRoot: coreUrlSlash,
      entry: "foo#bar.ts",
      want: path.join(coreSrc, "foo#bar.ts"),
    },
    {
      label: "file:// sourceEntry takes precedence",
      sourceRoot: coreUrlSlash,
      entry: pathToFileURL(path.join(sharedDir, "common.ts")).href,
      want: path.join(sharedDir, "common.ts"),
    },
  ];
  for (const row of rows) {
    const got = mod.resolveMapSourceToCanonical(mapDir, row.sourceRoot, row.entry);
    assert.ok(
      got.includes(row.want),
      `${row.label}: expected ${row.want} in ${JSON.stringify(got)}`,
    );
  }
});

test("anchored declaration regexes & balanced TS angle skipper resist type/RHS keywords across Rust, Go, TS, Python", () => {
  const declRows = [
    { label: "Rust &'static str field", lang: "rust", line: "    pub data: &'static str,", name: "data", col: 8 },
    { label: "Rust *const raw pointer field", lang: "rust", line: "    pub(crate) ptr: *const Node,", name: "ptr", col: 15 },
    { label: "Rust fn-pointer field", lang: "rust", line: "    pub cb: unsafe extern \"C\" fn(i32) -> Foo,", name: "cb", col: 8 },
    { label: "Rust raw ident with &'static", lang: "rust", line: "    pub r#type: &'static str,", name: "type", col: 10 },
    { label: "Go func(...) field", lang: "go", line: "\tOnRequest func(ctx context.Context) error", name: "OnRequest", col: 1 },
    { label: "Go map of func field", lang: "go", line: "\tHandlers map[string]func() Handler", name: "Handlers", col: 1 },
    { label: "TS nested generic method", lang: "typescript", line: "  load<T extends Map<string, number>>(id: string): T {", name: "load", col: 2 },
    { label: "TS arrow default type param", lang: "typescript", line: "  load<T = () => void>(id: string): T {", name: "load", col: 2 },
    { label: "TS const type param", lang: "typescript", line: "  build<const T>(value: T): T {", name: "build", col: 2 },
    { label: "TS RHS named function expr", lang: "typescript", line: "  readonly factory = function create() { return 1; };", name: "factory", col: 11 },
  ];
  for (const row of declRows) {
    assert.deepStrictEqual(mod.extractDeclaredIdentifierOnLine(row.line, row.lang), { name: row.name, column: row.col }, row.label);
  }

  // Non-declarations must return undefined
  assert.strictEqual(mod.extractDeclaredIdentifierOnLine("    x == 1", "python"), undefined);
  assert.strictEqual(mod.extractDeclaredIdentifierOnLine("    self.x == 1", "python"), undefined);
  assert.strictEqual(mod.extractDeclaredIdentifierOnLine("  a < b && c > d;", "typescript"), undefined);

  // Anchor column edge cases where member name repeats in type/body
  const anchorRows = [
    { label: "Rust *const same-name type", lang: "rust", line: "    pub Node: *const Node,", name: "Node", want: 8 },
    { label: "Rust &'static same-name type", lang: "rust", line: "    pub Header: &'static Header,", name: "Header", want: 8 },
    { label: "Go func multi-return same-name", lang: "go", line: "\tHandler func(h Handler) (Handler, error)", name: "Handler", want: 1 },
    { label: "TS nested generic + recursive call on same line", lang: "typescript", line: "  load<T extends Map<string, number>>(id: string): T { return load(id); }", name: "load", want: 2 },
    { label: "TS RHS named function matching field name", lang: "typescript", line: "  readonly create = function create() { return 1; };", name: "create", want: 11 },
  ];
  for (const row of anchorRows) {
    assert.strictEqual(mod.anchorIdentifierColumn(row.line, row.name, row.lang), row.want, row.label);
  }
});

test("C# test span scanner distinguishes dictionary initializers, list patterns, generic attributes, and comparison args in attributes", () => {
  const csLines = [
    "namespace Demo;", // 0
    "public class EdgeCases", // 1
    "{", // 2
    "    public Dictionary<string, Order> Dict(Order o) => new()", // 3
    "    {", // 4
    "        [Test] /* k */ = new Order { Total = o.Total },", // 5 -> PROD
    "        [Fact] = () => o.Total,", // 6 -> PROD
    "    };", // 7
    "    public decimal ListPattern(string[] xs, Order o) => xs switch", // 8
    "    {", // 9
    "        [Fact] => o.Total,", // 10 -> PROD
    "        _ => 0m,", // 11
    "    };", // 12
    "    [Mapper<Source, Dict<Fact, Test>, Target>]", // 13
    "    public decimal ProdGenericAttr(Order o) { return o.Total; }", // 14 -> PROD
    "    [Mapper<Source, Dict<Fact, Test>, Target>, Fact]", // 15
    "    public void TestAfterGenericAttr(Order o) { var x = o.Total; }", // 16 -> TEST
    "    [MyAttr(1 < 2), Fact]", // 17
    "    public void TestAfterLtInCtorArg(Order o) { var x = o.Total; }", // 18 -> TEST
    "}", // 19
  ];
  const check = (line0, want, label) => {
    assert.strictEqual(
      mod.isTestReferenceSite({
        languageId: "csharp",
        filePath: "/ws/EdgeCases.cs",
        workspaceRoot: "/ws",
        inWorkspace: true,
        lines: csLines,
        line0,
      }),
      want,
      label,
    );
  };
  check(5, false, "dictionary initializer [Test] /* k */ = new Order must be prod");
  check(6, false, "dictionary initializer [Fact] = () => must be prod");
  check(10, false, "C# 11 list pattern [Fact] => must be prod");
  check(14, false, "C# 11 nested generic attribute [Mapper<Source, Dict<Fact, Test>, Target>] must be prod");
  check(16, true, "trailing Fact after generic attribute must still classify as test");
  check(18, true, "comparison `<` inside attribute ctor args must not suppress splitting trailing Fact");
});

test("Rust #[cfg(test)] scanner handles HashMap<K, V> fields, unbalanced `<` comparisons, where clauses, nested all()/not(test), and closing-brace boundaries", () => {
  const rsLines = [
    "pub struct Bag {", // 0
    "    #[cfg(test)]", // 1
    "    pub map: HashMap<K, V>,", // 2 -> test (comma inside <K, V> must not cut short)
    "    #[cfg(test)]", // 3
    "    pub arr: Arr<{ CAP }, SealSpare>,", // 4 -> test
    "    #[cfg(test)]", // 5
    "    pub r#type: SealSpare,", // 6 -> test (raw ident field)
    "    pub prod_after_generics: SealSpare,", // 7 -> prod
    "    #[cfg(test)]", // 8
    "    pub last_no_comma: SealSpare", // 9 -> test (closed by `}`)
    "} pub fn prod_same_line_as_close() { let _ = SealSpare; }", // 10 -> prod (must not bleed onto line 10!)
    "pub fn with_comparisons(a: usize, b: usize, c: usize, d: usize, s: &ShardCore) {", // 11
    "    #[cfg(test)]", // 12
    "    let cmp_flag = a < b;", // 13 -> test
    "    #[cfg(test)]", // 14
    "    flag = a < b;", // 15 -> test (unbalanced `<` in non-let stmt must bail on `;`)
    "    let _ = s.seal_spare;", // 16 -> prod
    "    #[cfg(test)]", // 17
    "    if a < b {", // 18 -> test (`{` after `b` bails `<` skip and opens block)
    "        log(s.seal_spare);", // 19 -> test
    "    }", // 20 -> test
    "    if c > d { let _ = s.seal_spare; }", // 21 -> prod
    "    #[cfg(test)]", // 22
    "    MyType::<A, B>::log(s.seal_spare);", // 23 -> test (turbofish path)
    "    let _ = s.seal_spare;", // 24 -> prod
    "}", // 25
    "#[cfg(test)]", // 26
    "pub struct WhereStruct<A, B>", // 27 -> test
    "where", // 28 -> test
    "    A: Clone,", // 29 -> test (comma in where clause must NOT end struct!)
    "    B: Copy,", // 30 -> test
    "{", // 31 -> test
    "    pub field: SealSpare,", // 32 -> test
    "}", // 33 -> test
    "#[cfg(all(unix, all(test, not(miri))))]", // 34
    "pub fn nested_all_true() { let _ = SealSpare; }", // 35 -> test
    "#[cfg(all(unix, all(not(test), not(miri))))]", // 36
    "pub fn nested_not_test() { let _ = SealSpare; }", // 37 -> prod
    "#[cfg(all(unix, any(test, miri)))]", // 38
    "pub fn nested_any_test() { let _ = SealSpare; }", // 39 -> prod
    "#[cfg(not(all(test, unix)))]", // 40
    "pub fn negated_all_test() { let _ = SealSpare; }", // 41 -> prod
    '#[cfg(all(feature = "a,b", all(test, unix)))]', // 42
    "pub fn string_comma_in_all() { let _ = SealSpare; }", // 43 -> test
  ];
  const cache = new Map();
  const check = (line0, want, label) => {
    assert.strictEqual(
      mod.isTestReferenceSite({
        languageId: "rust",
        filePath: "/ws/src/lib.rs",
        workspaceRoot: "/ws",
        inWorkspace: true,
        lines: rsLines,
        line0,
        rustCfgTestCache: cache,
      }),
      want,
      `${label} (line0=${line0})`,
    );
  };
  check(2, true, "HashMap<K, V> field under #[cfg(test)]");
  check(4, true, "const-generic Arr<{ CAP }, SealSpare> field under #[cfg(test)]");
  check(6, true, "raw ident r#type field under #[cfg(test)]");
  check(7, false, "prod field after generic #[cfg(test)] fields");
  check(9, true, "last field without trailing comma under #[cfg(test)]");
  check(10, false, "prod fn on same line as enclosing struct close brace");
  check(13, true, "#[cfg(test)] let with < comparison");
  check(15, true, "#[cfg(test)] assignment stmt with unbalanced < comparison");
  check(16, false, "prod stmt after unbalanced < comparison stmt");
  check(19, true, "#[cfg(test)] if a < b { ... } body");
  check(21, false, "prod if c > d after #[cfg(test)] if a < b");
  check(23, true, "#[cfg(test)] turbofish MyType::<A, B>::log(...)");
  check(24, false, "prod stmt after turbofish call");
  check(32, true, "#[cfg(test)] struct body after multi-line where clause with commas");
  check(35, true, "nested cfg(all(unix, all(test, not(miri))))");
  check(37, false, "nested cfg(all(unix, all(not(test), not(miri)))) must stay prod");
  check(39, false, "cfg(all(unix, any(test, miri))) must stay prod");
  check(41, false, "cfg(not(all(test, unix))) must stay prod");
  check(43, true, 'cfg(all(feature = "a,b", all(test, unix))) with comma in string');

  // Legacy findRustCfgTestModSpans must stay unchanged for non-block items
  assert.deepStrictEqual(
    mod.findRustCfgTestModSpans([
      "pub struct S {",
      "    #[cfg(test)]",
      "    pub f: SealSpare,",
      "}",
      "pub fn p() { #[cfg(test)] { let _ = 1; } }",
    ]),
    [],
  );
});
