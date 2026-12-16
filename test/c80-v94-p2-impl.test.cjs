"use strict";

// White-box unit & programmatic integration tests for Session 4H (`c80` v0.7.2) Phase 2:
//   - Section 2A: Budget-footer hygiene across all formatters + byte accounting + static source check
//   - Section 2B: `extractFileHeaderSlice` 5-language boundaries/slicing + `bodyWithExtractor` fallback & EACCES honesty
//   - Section 2C: `rustAllSymbolsQuery` + `mapOutlineSymbolKind` macro classification edge cases
//   - Section 2D: Multi-file `runVerify` compiler-run deduplication & fail-closed matrix,
//                 `parseShapeTargetSpec` / directory candidate filtering / `runShape` guards,
//                 `hasInactiveRustCfgItems` lexer edges & `outlineWithExtractor` hint rendering.
//
// Run: SKIP_LIVE=1 node --test test/c80-v94-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p2-impl-mod-"));
const bundleOutfile = path.join(bundleDir, "impl.cjs");

esbuild.buildSync({
  stdin: {
    contents: [
      'export * as addressing from "./src/cli/addressing";',
      'export * as bodyCore from "./src/cli/bodyCore";',
      'export * as callersCore from "./src/cli/callersCore";',
      'export * as findCore from "./src/cli/findCore";',
      'export * as importsSlice from "./src/cli/importsSlice";',
      'export * as outlineCore from "./src/cli/outlineCore";',
      'export * as refsCore from "./src/cli/refsCore";',
      'export * as shapeCore from "./src/cli/shapeCore";',
      'export * as bodyCmd from "./src/cli/commands/body";',
      'export * as outlineCmd from "./src/cli/commands/outline";',
      'export * as shapeCmd from "./src/cli/commands/shape";',
      'export * as verifyCmd from "./src/cli/commands/verify";',
    ].join("\n"),
    resolveDir: REPO_ROOT,
    loader: "ts",
  },
  bundle: true,
  outfile: bundleOutfile,
  format: "cjs",
  platform: "node",
});

const mod = require(bundleOutfile);
const tempDirs = new Set([bundleDir]);

function mkTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p2-impl-${prefix}-`));
  tempDirs.add(dir);
  return fs.realpathSync(dir);
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function linkTypeScript(ws) {
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

test.after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// SECTION 2A — Budget-Footer Hygiene & Byte Accounting
// ===========================================================================

test("Section 2A [White-Box]: zero runtime truncation/compaction/omission footers emit '--budget 0' and byte ceilings hold", () => {
  const ws = "/ws";

  // 1. Static source check across runtime Core and Command files (comments excluded).
  const runtimeFiles = [
    "src/cli/bodyCore.ts",
    "src/cli/outlineCore.ts",
    "src/cli/shapeCore.ts",
    "src/cli/callersCore.ts",
    "src/cli/refsCore.ts",
    "src/cli/findCore.ts",
    "src/cli/commands/body.ts",
    "src/cli/commands/outline.ts",
    "src/cli/commands/shape.ts",
    "src/cli/commands/callers.ts",
    "src/cli/commands/refs.ts",
    "src/cli/commands/find.ts",
  ];
  for (const rel of runtimeFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    const nonCommentLines = src
      .split(/\r?\n/)
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line));
    const hits = nonCommentLines.filter((line) => line.includes("--budget 0"));
    assert.deepStrictEqual(
      hits,
      [],
      `${rel} must not contain runtime '--budget 0' string literals:\n${hits.join("\n")}`,
    );
  }

  // 2. Parameterized footer checks across all formatter functions.
  const longBody = Array.from(
    { length: 40 },
    (_, i) => `  acc += ${i} * 17; // deterministic padding payload line ${String(i).padStart(2, "0")}`,
  ).join("\n");
  const sampleBody = {
    symbol: "bigFn",
    kind: "function",
    file: "/ws/src/mod.ts",
    languageId: "typescript",
    startLine: 1,
    endLine: 40,
    defLine: 1,
    totalSymbolLines: 40,
    truncated: false,
    body: longBody,
  };
  const truncBody = mod.bodyCore.applyBodyBudget(sampleBody, 80, { headerPath: "src/mod.ts" });
  const truncBodyText = mod.bodyCore.formatBodyText(truncBody, ws);

  const batchBodyOutcome = mod.bodyCmd.buildBatchBodyOutcome({
    items: [{ target: "src/mod.ts::bigFn", ok: true, result: sampleBody }],
    workspaceRoot: ws,
    started: Date.now(),
    truncated: true,
    omittedCount: 3,
  });

  const outlineComp = mod.outlineCore.formatOutlineCompactionFooter({
    stage: "depth-collapsed",
    budgetTokens: 2000,
    collapsedChildren: 12,
  });
  const outlineTruncText = mod.outlineCore.formatOutlineResultText(
    {
      file: "/ws/src/big.ts",
      languageId: "typescript",
      totalLines: 500,
      symbols: [],
      truncated: true,
      omittedCount: 9,
    },
    ws,
  );
  const dirDocsFooter = mod.outlineCore.budgetDirectoryOutlineResults({
    items: Array.from({ length: 12 }, (_, i) => ({
      file: `src/f${i}.ts`,
      ok: true,
      result: {
        file: `/ws/src/f${i}.ts`,
        languageId: "typescript",
        totalLines: 40,
        symbols: Array.from({ length: 6 }, (_, s) => ({
          name: `fn_${i}_${s}`,
          qualifiedName: `fn_${i}_${s}`,
          kind: "function",
          signature: `export function fn_${i}_${s}(x: number): number`,
          doc: "Long verbose docstring repeated across every function to trigger directory docs-omitted compaction tier cleanly.",
          startLine: s * 4 + 1,
          endLine: s * 4 + 3,
          defLine: s * 4 + 1,
          exported: true,
        })),
        truncated: false,
        omittedCount: 0,
      },
    })),
    workspaceRoot: ws,
    budget: 2000,
    budgetSpecified: false,
    capOmittedFiles: 0,
    exportedOnly: true,
  }).text;

  const dirGroupedFooter = mod.outlineCore.budgetDirectoryOutlineResults({
    items: Array.from({ length: 30 }, (_, i) => ({
      file: `src/g${i}.ts`,
      ok: true,
      result: {
        file: `/ws/src/g${i}.ts`,
        languageId: "typescript",
        totalLines: 80,
        symbols: Array.from({ length: 12 }, (_, s) => ({
          name: `groupedOp_${i}_${s}`,
          qualifiedName: `groupedOp_${i}_${s}`,
          kind: "function",
          signature: `export function groupedOp_${i}_${s}(payload: string, retries: number): number`,
          startLine: s * 4 + 1,
          endLine: s * 4 + 3,
          defLine: s * 4 + 1,
          exported: true,
        })),
        truncated: false,
        omittedCount: 0,
      },
    })),
    workspaceRoot: ws,
    budget: 200,
    budgetSpecified: true,
    capOmittedFiles: 2,
    exportedOnly: true,
  }).text;

  const callersBatchFooter = mod.callersCore.formatBatchCallersOmittedFooter(4);
  const refsBatchFooter = mod.refsCore.formatBatchRefsOmittedFooter(4);
  const findSingleFooter = mod.findCore.formatFindText(
    {
      query: "Foo",
      languageId: "typescript",
      totalMatches: 25,
      shownMatches: 2,
      truncated: true,
      matches: [
        {
          symbol: "FooA",
          qualifiedName: "FooA",
          kind: "function",
          file: "/ws/src/a.ts",
          line: 1,
          languageId: "typescript",
          signature: "export function FooA()",
          isTest: false,
          target: "src/a.ts::FooA",
        },
      ],
    },
    ws,
  );
  const findBatchFooter = mod.findCore.formatBatchFindOmittedFooter(5);

  const footerRows = [
    { name: "body single truncated", text: truncBodyText, mustMatch: /use src\/mod\.ts:<line> --max-lines 80/ },
    { name: "body batch omitted", text: batchBodyOutcome.text, mustMatch: /split batch into fewer targets or narrow with --max-lines 80/ },
    { name: "outline compaction", text: outlineComp, mustMatch: /filter with --match <re>, --kind <kinds>, or --exported/ },
    { name: "outline omitted symbols", text: outlineTruncText, mustMatch: /\(\+9 more symbols omitted by --budget\) \[filter with --match <re> or target a subdirectory\]/ },
    { name: "outline dir docs-omitted", text: dirDocsFooter, mustMatch: /doc summaries omitted to fit 2000-token budget; filter with --match <re> or --exported/ },
    { name: "outline dir grouped+omitted", text: dirGroupedFooter, mustMatch: /filter with --match <re> or target a subdirectory/ },
    { name: "callers batch omitted", text: callersBatchFooter, mustMatch: /split batch into fewer targets or narrow with --no-tests/ },
    { name: "refs batch omitted", text: refsBatchFooter, mustMatch: /\(\+4 more target\(s\) omitted by --budget\) \[split batch into fewer targets or narrow with --no-tests\]/ },
    { name: "find single omitted", text: findSingleFooter, mustMatch: /narrow with --kind, --file, or --max-results/ },
    { name: "find batch omitted", text: findBatchFooter, mustMatch: /split batch into fewer targets or narrow with --file or --kind/ },
  ];

  for (const row of footerRows) {
    assert.strictEqual(row.text.includes("--budget 0"), false, `row [${row.name}] must NOT include '--budget 0':\n${row.text}`);
    assert.match(row.text, row.mustMatch, `row [${row.name}] did not match expected guidance:\n${row.text}`);
  }
});

test("Section 2A [White-Box]: applyBodyBudget preserves whole function body and omits imports cleanly when remaining headroom is smaller than imports footer", () => {
  const bodyLines = Array.from({ length: 12 }, (_, i) => `  total += v_${i} * 3; // line ${i}`);
  const fullBody = ["export function tightImportsBody(): number {", "  let total = 0;", ...bodyLines, "  return total;", "}"].join("\n");
  const importsText = Array.from({ length: 30 }, (_, i) => `import { v_${i} } from "./m_${i}";`).join("\n");
  const res = {
    symbol: "tightImportsBody",
    kind: "function",
    file: "/ws/src/tight.ts",
    languageId: "typescript",
    startLine: 35,
    endLine: 50,
    defLine: 35,
    totalSymbolLines: 16,
    truncated: false,
    body: fullBody,
    imports: { startLine: 1, endLine: 30, text: importsText },
  };

  // Compute exact body + header byte size and give only +20B headroom (< footer bytes).
  const bodyOnlyText = mod.bodyCore.formatBodyText({ ...res, imports: undefined }, "/ws");
  const bodyOnlyBytes = Buffer.byteLength(bodyOnlyText, "utf8");
  const tightBudgetTokens = Math.ceil((bodyOnlyBytes + 20) / 4);

  const budgeted = mod.bodyCore.applyBodyBudget(res, tightBudgetTokens, { headerPath: "src/tight.ts" });
  assert.strictEqual(budgeted.startLine, 35);
  assert.strictEqual(budgeted.endLine, 50, "full body lines must remain intact instead of chopping closing brace");
  assert.strictEqual(budgeted.body, fullBody);
  assert.strictEqual(budgeted.imports, undefined, "imports must be omitted cleanly");
  assert.strictEqual(budgeted.truncated, true);
  assert.strictEqual(budgeted.truncatedBy, "budget");
  assert.strictEqual(budgeted.importsTruncated, true);

  const rendered = mod.bodyCore.formatBodyText(budgeted, "/ws");
  assert.ok(rendered.includes("... (imports omitted by --budget; fetch fewer targets or raise --budget)"), rendered);
  assert.strictEqual(rendered.includes("--budget 0"), false, rendered);
});

// ===========================================================================
// SECTION 2B — File-Header Slice & Honest Non-ENOENT I/O Errors
// ===========================================================================

test("Section 2B [White-Box]: extractFileHeaderSlice edge cases across all 5 languages plus slicing & invalid targets", () => {
  const { extractFileHeaderSlice } = mod.importsSlice;

  const cases = [
    {
      name: "Rust inner block doc + raw-ident external mod + stops before outer doc",
      lang: "rust",
      src: [
        "/*! Inner block doc",       // 1
        " *  second line */",        // 2
        "mod r#type;",               // 3
        "pub(crate) use crate::a;",  // 4
        "",                          // 5
        "/// Outer doc",             // 6
        "pub fn run() {}",           // 7
      ].join("\n") + "\n",
      target: 2,
      wantStart: 1,
      wantEnd: 4,
      wantDefLine: 1,
    },
    {
      name: "Rust leading non-doc banner separated by blank line (no imports)",
      lang: "rust",
      src: [
        "// Copyright 2026 Acme",    // 1
        "// SPDX: MIT",              // 2
        "",                          // 3
        "pub fn run() {}",           // 4
      ].join("\n") + "\n",
      target: 1,
      wantStart: 1,
      wantEnd: 2,
      wantDefLine: 1,
    },
    {
      name: "Rust contiguous outer doc directly above struct has NO header",
      lang: "rust",
      src: "/// Doc for S\npub struct S;\n",
      target: 1,
      wantUndefined: true,
    },
    {
      name: "TS shebang + export type from + export * as from; stops before local export",
      lang: "typescript",
      src: [
        "#!/usr/bin/env node",                 // 1
        '"use strict";',                       // 2
        'import type { A } from "./a";',       // 3
        'export type { A } from "./a";',       // 4
        'export * as ns from "./ns";',         // 5
        "",                                    // 6
        "const local = 1;",                    // 7
        "export { local };",                   // 8
      ].join("\n") + "\n",
      target: 5,
      wantStart: 1,
      wantEnd: 5,
      wantDefLine: 1,
    },
    {
      name: "TS dynamic import() stops header cleanly",
      lang: "typescript",
      src: 'import("./lazy");\n',
      target: 1,
      wantUndefined: true,
    },
    {
      name: "Go legacy // +build + single-line aliased import",
      lang: "go",
      src: [
        "// +build linux,amd64",       // 1
        "",                            // 2
        "package netutil",             // 3
        'import _ "net/http/pprof"',   // 4
        "",                            // 5
        "// Run starts server",        // 6
        "func Run() {}",               // 7
      ].join("\n") + "\n",
      target: 1,
      wantStart: 1,
      wantEnd: 4,
      wantDefLine: 1,
    },
    {
      name: "Python single-quoted triple docstring + multiline from import; excludes comment on @decorator",
      lang: "python",
      src: [
        "'''",                         // 1
        "Single-quoted docstring.",    // 2
        "'''",                         // 3
        "from pkg import (",           // 4
        "    alpha,",                  // 5
        "    beta,",                   // 6
        ")",                           // 7
        "",                            // 8
        "# attached to decorator",     // 9
        "@decorator",                  // 10
        "def f(): pass",               // 11
      ].join("\n") + "\n",
      target: 2,
      wantStart: 1,
      wantEnd: 7,
      wantDefLine: 1,
    },
    {
      name: "C# extern alias + global using static + [module:] + stops before block namespace",
      lang: "csharp",
      src: [
        "#pragma warning disable CS0168",       // 1
        "extern alias Core;",                   // 2
        "global using static System.Math;",     // 3
        "[module: System.CLSCompliant(true)]",  // 4
        "",                                     // 5
        "[Serializable]",                       // 6
        "namespace Legacy {",                   // 7
        "  public class C {}",                  // 8
        "}",                                    // 9
      ].join("\n") + "\n",
      target: 4,
      wantStart: 1,
      wantEnd: 4,
      wantDefLine: 1,
    },
    {
      name: "Leading blank lines shift defLine to first non-blank line",
      lang: "rust",
      src: "\n\n//! Doc on line 3\nuse std::io;\n\npub struct X;\n",
      target: 3,
      wantStart: 1,
      wantEnd: 4,
      wantDefLine: 3,
    },
    {
      name: "Unsupported language returns undefined",
      lang: "markdown",
      src: "# Title\n\nBody\n",
      target: 1,
      wantUndefined: true,
    },
    {
      name: "Non-integer targetLine returns undefined",
      lang: "rust",
      src: "//! Doc\n",
      target: 1.5,
      wantUndefined: true,
    },
  ];

  for (const row of cases) {
    const slice = extractFileHeaderSlice(row.src, row.lang, row.target);
    if (row.wantUndefined) {
      assert.strictEqual(slice, undefined, `row [${row.name}] expected undefined, got ${JSON.stringify(slice)}`);
    } else {
      assert.ok(slice !== undefined, `row [${row.name}] expected FileHeaderSlice, got undefined`);
      assert.strictEqual(slice.startLine, row.wantStart, `row [${row.name}] startLine`);
      assert.strictEqual(slice.endLine, row.wantEnd, `row [${row.name}] endLine`);
      assert.strictEqual(slice.defLine, row.wantDefLine, `row [${row.name}] defLine`);
      assert.strictEqual(slice.truncated, false, `row [${row.name}] truncated`);
    }
  }

  // Centered maxLines clamping near end of preamble (target=29 of 30, maxLines=8 -> 23..30, anchoredLine=29).
  const thirtyLines = Array.from({ length: 30 }, (_, i) => `//! Line ${i + 1}`).join("\n") + "\npub struct Z;\n";
  const tailCentered = extractFileHeaderSlice(thirtyLines, "rust", 29, { maxLines: 8 });
  assert.ok(tailCentered);
  assert.strictEqual(tailCentered.startLine, 23);
  assert.strictEqual(tailCentered.endLine, 30);
  assert.strictEqual(tailCentered.anchoredLine, 29);
  assert.strictEqual(tailCentered.truncated, true);
  assert.strictEqual(tailCentered.totalHeaderLines, 30);
});

test("Section 2B [White-Box]: bodyWithExtractor header fallback omits duplicate imports and distinguishes ENOENT/EISDIR from EACCES", async () => {
  const ws = mkTempDir("sec2b-io");
  const headerFile = path.join(ws, "lib.rs");
  const subDir = path.join(ws, "adir");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(
    headerFile,
    ["//! Crate header.", "#![allow(dead_code)]", "use std::fmt;", "", "pub struct Foo;"].join("\n") + "\n",
    "utf8",
  );

  const emptyEx = { async documentSymbols() { return []; } };

  // Header fallback returns kind: "header", symbol: "<header>", imports: undefined even when withImports: true.
  const hdrOut = await mod.bodyCore.bodyWithExtractor(emptyEx, {
    file: headerFile,
    languageId: "rust",
    target: { kind: "line", line: 1 },
    noDoc: false,
    maxLines: 0,
    withImports: true,
    workspaceRoot: ws,
  });
  assert.strictEqual(hdrOut.status, "ok");
  assert.strictEqual(hdrOut.result.kind, "header");
  assert.strictEqual(hdrOut.result.symbol, "<header>");
  assert.strictEqual(hdrOut.result.startLine, 1);
  assert.strictEqual(hdrOut.result.endLine, 3);
  assert.strictEqual(hdrOut.result.defLine, 1);
  assert.strictEqual(hdrOut.result.imports, undefined);

  // Import line (line 3) still resolves as kind: "import" ahead of header fallback.
  const impOut = await mod.bodyCore.bodyWithExtractor(emptyEx, {
    file: headerFile,
    languageId: "rust",
    target: { kind: "line", line: 3 },
    noDoc: false,
    maxLines: 0,
    workspaceRoot: ws,
  });
  assert.strictEqual(impOut.status, "ok");
  assert.strictEqual(impOut.result.kind, "import");

  // ENOENT and EISDIR still return honest status: "not-found".
  const missingOut = await mod.bodyCore.bodyWithExtractor(emptyEx, {
    file: path.join(ws, "nope.rs"),
    languageId: "rust",
    target: { kind: "line", line: 1 },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(missingOut.status, "not-found");
  assert.match(missingOut.message, /file not found/i);

  const dirOut = await mod.bodyCore.bodyWithExtractor(emptyEx, {
    file: subDir,
    languageId: "rust",
    target: { kind: "line", line: 1 },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(dirOut.status, "not-found");
  assert.match(dirOut.message, /file not found/i);

  // Non-ENOENT (EACCES) throws Error with code: "io-error" and `read failed (EACCES): ...`.
  if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
    const lockedFile = path.join(ws, "locked.rs");
    fs.writeFileSync(lockedFile, "pub fn hidden() {}\n", "utf8");
    fs.chmodSync(lockedFile, 0o000);
    try {
      await assert.rejects(
        () =>
          mod.bodyCore.bodyWithExtractor(emptyEx, {
            file: lockedFile,
            languageId: "rust",
            target: { kind: "line", line: 1 },
            noDoc: false,
            maxLines: 0,
          }),
        (err) => {
          assert.strictEqual(err.code, "io-error");
          assert.match(err.message, /read failed \(EACCES\):/);
          return true;
        },
      );
    } finally {
      fs.chmodSync(lockedFile, 0o644);
    }
  }
});

// ===========================================================================
// SECTION 2C — Rust `find` Completeness (`#` All-Symbols + `macro_rules!`)
// ===========================================================================

test("Section 2C [White-Box]: rustAllSymbolsQuery and mapOutlineSymbolKind macro classification boundaries", () => {
  const queryRows = [
    { input: "", want: "" },
    { input: "sent", want: "sent#" },
    { input: "Lead::sent", want: "Lead::sent#" },
    { input: "sent#", want: "sent#" },
    { input: "Vec*", want: "Vec*" },
    { input: "wake", want: "wake#" },
  ];
  for (const row of queryRows) {
    assert.strictEqual(
      mod.findCore.rustAllSymbolsQuery(row.input),
      row.want,
      `rustAllSymbolsQuery(${JSON.stringify(row.input)})`,
    );
  }

  const kindRows = [
    { name: "macro_rules! with #[macro_export] on same line", head: "#[macro_export] macro_rules! wake { () => {} }", lspKind: 12, want: "macro" },
    { name: "pub(super) macro", head: "pub(super) macro m($x:expr) { $x }", lspKind: 12, want: "macro" },
    { name: "pub(in crate::net) macro", head: "pub(in crate::net) macro net_m() {}", lspKind: 6, want: "macro" },
    { name: "fn macro_rules_runner stays function", head: "pub fn macro_rules_runner() {}", lspKind: 12, want: "function" },
    { name: "struct MacroHelper stays struct", head: "pub struct MacroHelper;", lspKind: 23, want: "struct" },
    { name: "const MACRO_VAL stays constant", head: "pub const MACRO_VAL: usize = 1;", lspKind: 14, want: "constant" },
  ];
  for (const row of kindRows) {
    const got = mod.addressing.mapOutlineSymbolKind({
      lspKind: row.lspKind,
      kindScheme: "lsp",
      rawName: "sym",
      bareName: "sym",
      lines: [row.head],
      defLine0: 0,
      rangeStartLine0: 0,
      rangeEndLine0: 0,
      languageId: "rust",
    });
    assert.strictEqual(got, row.want, `row [${row.name}]: got ${got}`);
  }
});

// ===========================================================================
// SECTION 2D — CLI Ergonomic Parity (Verify Batch Dedup, Shape Parity, Cfg Hint)
// ===========================================================================

test("Section 2D.1 [White-Box]: multi-file runVerify deduplicates compiler runs per (languageId, projectRoot) and enforces fail-closed exit codes 0/1/2", async () => {
  // 1. Cache key behavior across languages.
  assert.strictEqual(
    mod.verifyCmd.verifyProjectCacheKey("typescript", "/ws", "/ws/src/a.ts"),
    mod.verifyCmd.verifyProjectCacheKey("typescriptreact", "/ws", "/ws/src/b.tsx"),
    "TS/TSX sharing projectRoot must share cache key",
  );
  assert.strictEqual(
    mod.verifyCmd.verifyProjectCacheKey("rust", "/ws", "/ws/src/a.rs"),
    mod.verifyCmd.verifyProjectCacheKey("rust", "/ws", "/ws/src/b.rs"),
    "Rust files sharing Cargo root must share cache key",
  );
  assert.notStrictEqual(
    mod.verifyCmd.verifyProjectCacheKey("python", "/ws", "/ws/a.py"),
    mod.verifyCmd.verifyProjectCacheKey("python", "/ws", "/ws/b.py"),
    "Python files must keep distinct per-file cache keys",
  );

  // 2. TypeScript 2-file batch via injectable runCommand: 1 coverage probe + 1 tsc check total.
  const tsWs = mkTempDir("sec2d-verify-ts");
  writeFiles(tsWs, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true, strict: true }, include: ["src/**/*.ts"] }) + "\n",
    "src/a.ts": "export const a: number = 1;\n",
    "src/b.ts": "export const b: number = 2;\n",
    "src/notes.txt": "plain text\n",
  });
  linkTypeScript(tsWs);

  const aAbs = path.join(tsWs, "src/a.ts");
  const bAbs = path.join(tsWs, "src/b.ts");
  let probeSpawns = 0;
  let checkSpawns = 0;
  const fakeTsRun = async (cmd) => {
    if (cmd.args.includes("--listFilesOnly")) {
      probeSpawns += 1;
      return { exitCode: 0, stdout: `${aAbs}\n${bAbs}\n`, stderr: "" };
    }
    checkSpawns += 1;
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const cleanBatch = await mod.verifyCmd.runVerify({
    file: "src/a.ts",
    files: ["src/a.ts", "src/b.ts"],
    workspaceRoot: tsWs,
    root: tsWs,
    remediate: false,
    json: true,
    runCommand: fakeTsRun,
  });
  assert.strictEqual(cleanBatch.exitCode, 0);
  assert.strictEqual(probeSpawns, 1, "shared tsconfig coverage probe must run exactly once");
  assert.strictEqual(checkSpawns, 1, "shared tsc --noEmit check must run exactly once");
  assert.strictEqual(cleanBatch.envelope.ok, true);
  assert.strictEqual(cleanBatch.envelope.result.batch, true);
  assert.strictEqual(cleanBatch.envelope.result.results.length, 2);
  assert.strictEqual(cleanBatch.envelope.result.results[0].result.verdict, "clean");
  assert.strictEqual(cleanBatch.envelope.result.results[1].result.verdict, "clean");

  // 3. Rust 2-file batch: 1 `cargo check` spawn total; diagnostic attributed ONLY to `src/b.rs`.
  const rsWs = mkTempDir("sec2d-verify-rs");
  writeFiles(rsWs, {
    "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub mod a;\npub mod b;\n",
    "src/a.rs": "pub fn ok() -> i32 { 1 }\n",
    "src/b.rs": "pub fn bad() -> i32 { \"nope\" }\n",
  });
  let cargoSpawns = 0;
  const fakeCargoJson = JSON.stringify({
    reason: "compiler-message",
    message: {
      message: "mismatched types",
      code: { code: "E0308" },
      level: "error",
      rendered: "error[E0308]: mismatched types",
      spans: [
        {
          file_name: "src/b.rs",
          byte_start: 22,
          byte_end: 28,
          line_start: 1,
          line_end: 1,
          column_start: 23,
          column_end: 29,
          is_primary: true,
        },
      ],
    },
  });
  const fakeRustRun = async () => {
    cargoSpawns += 1;
    return { exitCode: 101, stdout: `${fakeCargoJson}\n`, stderr: "" };
  };

  const rsMixed = await mod.verifyCmd.runVerify({
    file: "src/a.rs",
    files: ["src/a.rs", "src/b.rs"],
    workspaceRoot: rsWs,
    root: rsWs,
    remediate: false,
    json: true,
    runCommand: fakeRustRun,
  });
  assert.strictEqual(cargoSpawns, 1, "shared Cargo crate must spawn cargo check exactly once");
  assert.strictEqual(rsMixed.exitCode, 1, "1 clean + 1 error must exit 1");
  assert.strictEqual(rsMixed.envelope.ok, true);
  assert.strictEqual(rsMixed.envelope.result.batch, true);
  assert.strictEqual(rsMixed.envelope.result.results[0].result.verdict, "clean");
  assert.deepStrictEqual(rsMixed.envelope.result.results[0].result.diagnostics, []);
  assert.strictEqual(rsMixed.envelope.result.results[1].result.verdict, "errors");
  assert.strictEqual(rsMixed.envelope.result.results[1].result.diagnostics.length, 1);

  // 4. Fail-closed exit 2 precedence: error + unsupported -> 2; clean + crashed -> 2; clean + inapplicable -> 2.
  const errPlusUnsupported = await mod.verifyCmd.runVerify({
    file: "src/b.ts",
    files: ["src/b.ts", "src/notes.txt"],
    workspaceRoot: tsWs,
    root: tsWs,
    remediate: false,
    json: true,
    runCommand: async (cmd) =>
      cmd.args.includes("--listFilesOnly")
        ? { exitCode: 0, stdout: `${bAbs}\n`, stderr: "" }
        : { exitCode: 2, stdout: `src/b.ts(1,1): error TS2322: bad\n`, stderr: "" },
  });
  assert.strictEqual(errPlusUnsupported.exitCode, 2, "unsupported file must dominate diagnostics -> exit 2");
  assert.strictEqual(errPlusUnsupported.envelope.ok, false);
  assert.strictEqual(errPlusUnsupported.envelope.result.batch, true);
  assert.strictEqual(errPlusUnsupported.envelope.result.results[1].status, "error");
  assert.strictEqual(errPlusUnsupported.envelope.result.results[1].error.code, "unsupported-language");

  const cleanPlusCrashed = await mod.verifyCmd.runVerify({
    file: "src/a.rs",
    files: ["src/a.rs", "src/b.rs"],
    workspaceRoot: rsWs,
    root: rsWs,
    remediate: false,
    json: true,
    runCommand: async () => {
      throw new Error("spawn cargo ENOENT");
    },
  });
  assert.strictEqual(cleanPlusCrashed.exitCode, 2, "crashed compiler must exit 2");
  assert.strictEqual(cleanPlusCrashed.envelope.result.results[0].result.verdict, "crashed");
  assert.strictEqual(cleanPlusCrashed.envelope.error.code, "toolchain-missing");

  const isolatedWs = mkTempDir("sec2d-verify-inapp");
  writeFiles(isolatedWs, { "lonely.rs": "pub fn f() {}\n" });
  const cleanPlusInapp = await mod.verifyCmd.runVerify({
    file: path.join(rsWs, "src/a.rs"),
    files: [path.join(rsWs, "src/a.rs"), path.join(isolatedWs, "lonely.rs")],
    workspaceRoot: rsWs,
    remediate: false,
    json: true,
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });
  assert.strictEqual(cleanPlusInapp.exitCode, 2, "inapplicable item in batch must fail-closed exit 2");
  assert.strictEqual(cleanPlusInapp.envelope.result.results[1].result.verdict, "inapplicable");

  // Single-file inapplicable control remains exit 0 (backward-compatible).
  const singleInapp = await mod.verifyCmd.runVerify({
    file: path.join(isolatedWs, "lonely.rs"),
    workspaceRoot: isolatedWs,
    remediate: false,
    json: true,
  });
  assert.strictEqual(singleInapp.exitCode, 0);
  assert.strictEqual(singleInapp.envelope.result.verdict, "inapplicable");
  assert.strictEqual(singleInapp.envelope.result.batch, undefined);
});

test("Section 2D.2 [White-Box]: parseShapeTargetSpec, directory narrowing (nested/empty/ambiguous), and runShape guards", async () => {
  // 1. parseShapeTargetSpec table.
  const parseRows = [
    { raw: "src/a.ts::DupType", filePath: "src/a.ts", typeName: "DupType" },
    { raw: "celeriant_core/src/shard/tests.rs::Rig", filePath: "celeriant_core/src/shard/tests.rs", typeName: "Rig" },
    { raw: "src/a.rs::sub::Nested", filePath: "src/a.rs", typeName: "sub::Nested" },
    { raw: "table.Options", filePath: undefined, typeName: "table.Options" },
    { raw: "mod::Type", filePath: undefined, typeName: "mod::Type" },
    { raw: "crate::foo::Bar", filePath: undefined, typeName: "crate::foo::Bar" },
    { raw: "foo.bar::Baz", filePath: undefined, typeName: "foo.bar::Baz" },
    { raw: "src/a.ts::", filePath: "src/a.ts", typeName: "", invalidEmptyType: true },
  ];
  for (const row of parseRows) {
    const got = mod.shapeCmd.parseShapeTargetSpec(row.raw);
    assert.strictEqual(got.filePath, row.filePath, `parseShapeTargetSpec(${row.raw}) filePath`);
    assert.strictEqual(got.typeName, row.typeName, `parseShapeTargetSpec(${row.raw}) typeName`);
    assert.strictEqual(Boolean(got.invalidEmptyType), Boolean(row.invalidEmptyType), `parseShapeTargetSpec(${row.raw}) invalidEmptyType`);
  }

  // 2. Directory candidate filtering in disambiguateCandidatesByFile (including nested subdirs & 0-match miss when global pool=1).
  const dirWs = mkTempDir("sec2d-shape-dir");
  writeFiles(dirWs, {
    "subA/nested/t.ts": "export interface Scoped {}\n",
    "subB/t.ts": "export interface Scoped {}\n",
    "subDup/x.ts": "export interface Dup {}\n",
    "subDup/y.ts": "export interface Dup {}\n",
    "subEmpty/other.ts": "export interface Other {}\n",
    "subPoly/a.ts": "export interface A {}\n",
    "subPoly/b.rs": "pub struct B;\n",
    "subNoCode/README.md": "# no code\n",
  });
  const mkCursor = (rel) => ({ uri: pathToFileURL(path.join(dirWs, rel)).href, line: 0, character: 0 });

  // Nested file inside subA matches `--file subA`.
  const nestedHit = mod.addressing.disambiguateCandidatesByFile(
    [mkCursor("subA/nested/t.ts"), mkCursor("subB/t.ts")],
    path.join(dirWs, "subA"),
  );
  assert.strictEqual(nestedHit.status, "ok");
  assert.strictEqual(nestedHit.cursor.uri, mkCursor("subA/nested/t.ts").uri);

  // Global pool size 1 OUTSIDE subEmpty still refuses `not-found` when filtering by subEmpty!
  const singleOutside = mod.addressing.disambiguateCandidatesByFile(
    [mkCursor("subA/nested/t.ts")],
    path.join(dirWs, "subEmpty"),
  );
  assert.strictEqual(singleOutside.status, "not-found");

  // 2 candidates inside subDup -> ambiguous with ONLY the 2 in-dir candidates (excluding subB).
  const dupInside = mod.addressing.disambiguateCandidatesByFile(
    [mkCursor("subDup/x.ts"), mkCursor("subDup/y.ts"), mkCursor("subB/t.ts")],
    path.join(dirWs, "subDup"),
  );
  assert.strictEqual(dupInside.status, "ambiguous");
  assert.strictEqual(dupInside.candidates.length, 2);

  // resolveRustTypeByName with single workspace match outside targetDir -> `not-found` (not early-returned).
  const fakeRsEx = {
    async workspaceSymbols() {
      return [
        {
          name: "OnlyInB",
          kind: 23,
          location: {
            uri: pathToFileURL(path.join(dirWs, "subPoly/b.rs")).href,
            range: { start: { line: 0, character: 11 }, end: { line: 0, character: 18 } },
          },
        },
      ];
    },
  };
  const rsMissDir = await mod.addressing.resolveRustTypeByName(
    fakeRsEx,
    "OnlyInB",
    path.join(dirWs, "subEmpty"),
    dirWs,
  );
  assert.strictEqual(rsMissDir.status, "not-found");

  // 3. runShape upfront validation guards (polyglot dir, empty dir, inline vs --file conflict, inline vs --lang conflict, empty RHS).
  const polyRes = await mod.shapeCmd.runShape({
    typeNames: ["A"],
    file: "subPoly",
    root: dirWs,
    budget: 2200,
    waitReadyMs: 1000,
    noWait: true,
  });
  assert.strictEqual(polyRes.exitCode, 2);
  assert.strictEqual(polyRes.envelope.error.code, "ambiguous-language");

  const emptyDirRes = await mod.shapeCmd.runShape({
    typeNames: ["A"],
    file: "subNoCode",
    root: dirWs,
    budget: 2200,
    waitReadyMs: 1000,
    noWait: true,
  });
  assert.strictEqual(emptyDirRes.exitCode, 2);
  assert.strictEqual(emptyDirRes.envelope.error.code, "not-found");

  const conflictDirRes = await mod.shapeCmd.runShape({
    typeNames: ["subA/nested/t.ts::Scoped"],
    file: "subA",
    root: dirWs,
    budget: 2200,
    waitReadyMs: 1000,
    noWait: true,
  });
  assert.strictEqual(conflictDirRes.exitCode, 2);
  assert.strictEqual(conflictDirRes.envelope.error.code, "usage");

  const conflictLangRes = await mod.shapeCmd.runShape({
    typeNames: ["subA/nested/t.ts::Scoped", "subB/t.ts::Scoped"],
    lang: "rs",
    root: dirWs,
    budget: 2200,
    waitReadyMs: 1000,
    noWait: true,
  });
  assert.strictEqual(conflictLangRes.exitCode, 2);
  assert.strictEqual(conflictLangRes.envelope.error.code, "usage");

  const emptyRhsRes = await mod.shapeCmd.runShape({
    typeNames: ["subA/nested/t.ts::"],
    root: dirWs,
    budget: 2200,
    waitReadyMs: 1000,
    noWait: true,
  });
  assert.strictEqual(emptyRhsRes.exitCode, 2);
  assert.strictEqual(emptyRhsRes.envelope.error.code, "usage");
});

test("Section 2D.3 [White-Box]: hasInactiveRustCfgItems lexer edge cases and outlineWithExtractor inactiveCfgHint gating", async () => {
  const { hasInactiveRustCfgItems, outlineWithExtractor, formatOutlineResultText } = mod.outlineCore;

  const rows = [
    { name: "raw string decoy r#\"#[cfg(unix)] struct X;\"#", src: 'const S: &str = r#"#[cfg(unix)] pub struct Fake;"#;\n', want: false },
    { name: "nested block comment decoy", src: '/* outer /* #[cfg(unix)] pub fn fake() {} */ still comment */\n', want: false },
    { name: "chained attrs + pub(crate) async unsafe fn", src: '#[cfg(unix)]\n#[allow(dead_code)]\npub(crate) async unsafe fn gated() {}\n', want: true },
    { name: "cfg_if block without inner #[cfg] on item", src: 'cfg_if::cfg_if! {\n    if #[cfg(target_os = "none")] {\n        pub struct Bare;\n    }\n}\n', want: true },
    { name: "crate-level #![cfg(target_os)] gating fn", src: '#![cfg(target_os = "none")]\npub fn bare() {}\n', want: true },
    { name: "crate-level #![cfg_attr] with NO items", src: '#![cfg_attr(target_os = "none", no_std)]\n// empty\n', want: false },
    { name: "outer #[cfg] on non-item expression", src: '#[cfg(unix)]\nsome_call();\n', want: false },
  ];
  for (const row of rows) {
    assert.strictEqual(
      hasInactiveRustCfgItems(row.src),
      row.want,
      `row [${row.name}]: expected ${row.want}`,
    );
  }

  // Programmatic outlineWithExtractor check: sets inactiveCfgHint ONLY on unfiltered empty Rust file.
  const ws = mkTempDir("sec2d-cfg-unit");
  const cfgRs = path.join(ws, "gated.rs");
  const cfgTs = path.join(ws, "gated.ts");
  const cfgSrc = '#[cfg(target_os = "none")]\npub struct OnlyEmbedded;\n';
  fs.writeFileSync(cfgRs, cfgSrc, "utf8");
  fs.writeFileSync(cfgTs, "// empty ts file\n", "utf8");
  const emptyEx = { async documentSymbols() { return []; } };

  const unfiltered = await outlineWithExtractor(emptyEx, {
    file: cfgRs,
    languageId: "rust",
    exportedOnly: false,
    depth: 2,
    budget: 2000,
  });
  assert.strictEqual(unfiltered.status, "ok");
  assert.strictEqual(unfiltered.result.inactiveCfgHint, true);
  const rendered = formatOutlineResultText(unfiltered.result, ws);
  assert.ok(rendered.includes("(0 active symbols; file contains inactive #[cfg(...)] items)"), rendered);

  const matchFiltered = await outlineWithExtractor(emptyEx, {
    file: cfgRs,
    languageId: "rust",
    exportedOnly: false,
    depth: 2,
    budget: 2000,
    match: "OnlyEmbedded",
  });
  assert.strictEqual(matchFiltered.status, "ok");
  assert.strictEqual(matchFiltered.result.inactiveCfgHint, undefined);

  const kindFiltered = await outlineWithExtractor(emptyEx, {
    file: cfgRs,
    languageId: "rust",
    exportedOnly: false,
    depth: 2,
    budget: 2000,
    kinds: ["struct"],
  });
  assert.strictEqual(kindFiltered.status, "ok");
  assert.strictEqual(kindFiltered.result.inactiveCfgHint, undefined);

  const tsEmpty = await outlineWithExtractor(emptyEx, {
    file: cfgTs,
    languageId: "typescript",
    exportedOnly: false,
    depth: 2,
    budget: 2000,
  });
  assert.strictEqual(tsEmpty.status, "ok");
  assert.strictEqual(tsEmpty.result.inactiveCfgHint, undefined);

  // Under --exported, truly inactive file (0 raw active symbols) STILL emits inactiveCfgHint: true...
  const exportedEmpty = await outlineWithExtractor(emptyEx, {
    file: cfgRs,
    languageId: "rust",
    exportedOnly: true,
    depth: 1,
    budget: 2000,
  });
  assert.strictEqual(exportedEmpty.status, "ok");
  assert.strictEqual(exportedEmpty.result.inactiveCfgHint, true);

  // ...whereas a file with active private symbols + #[cfg(test)] emits inactiveCfgHint: undefined.
  const privRs = path.join(ws, "internal.rs");
  fs.writeFileSync(
    privRs,
    "fn helper(x: i32) -> i32 { x + 1 }\n#[cfg(test)]\nmod tests { #[test] fn ok() {} }\n",
    "utf8",
  );
  const privEx = {
    async documentSymbols() {
      return [
        {
          name: "helper",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 34 } },
          selectionRange: { start: { line: 0, character: 3 }, end: { line: 0, character: 9 } },
        },
      ];
    },
  };
  const exportedPriv = await outlineWithExtractor(privEx, {
    file: privRs,
    languageId: "rust",
    exportedOnly: true,
    depth: 1,
    budget: 2000,
  });
  assert.strictEqual(exportedPriv.status, "ok");
  assert.deepStrictEqual(exportedPriv.result.symbols, []);
  assert.strictEqual(exportedPriv.result.inactiveCfgHint, undefined);
  assert.ok(
    mod.outlineCore
      .formatCompactDirectoryOutlineLine(exportedPriv.result, "internal.rs", { exportedOnly: true })
      .includes("(0 exported symbols)"),
  );
});

test("Section 2D.1 [White-Box]: multi-file C# failing build memoizes parsed SARIF diagnostics before unlink (no false crashed on file #2+)", async () => {
  const ws = mkTempDir("sec2d-cs-sarif-memo");
  writeFiles(ws, {
    "Demo.csproj":
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
    "BrokenA.cs": "public class BrokenA {\n  public int Run() { return MissingA; }\n}\n",
    "BrokenB.cs": "public class BrokenB {\n  public int Run() { return MissingB; }\n}\n",
    "CleanC.cs": "public class CleanC {\n  public int Run() { return 1; }\n}\n",
  });
  const brokenAAbs = path.join(ws, "BrokenA.cs");
  const brokenBAbs = path.join(ws, "BrokenB.cs");
  const cleanCAbs = path.join(ws, "CleanC.cs");

  let msbuildSpawns = 0;
  let buildSpawns = 0;
  let writtenSarifPath;

  const runCs = async (cmd) => {
    if (cmd.args.includes("msbuild") && cmd.args.some((a) => a.startsWith("-getItem:Compile"))) {
      msbuildSpawns += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          Items: {
            Compile: [{ FullPath: brokenAAbs }, { FullPath: brokenBAbs }, { FullPath: cleanCAbs }],
          },
        }),
        stderr: "",
      };
    }
    buildSpawns += 1;
    const errLogArg = cmd.args.find((a) => a.startsWith("/p:ErrorLog="));
    assert.ok(errLogArg, `expected /p:ErrorLog= arg in dotnet build args: ${JSON.stringify(cmd.args)}`);
    const sarifPath = errLogArg.slice("/p:ErrorLog=".length).replace(/%2cversion=2$/i, "");
    writtenSarifPath = sarifPath;
    const sarif = {
      version: "2.1.0",
      runs: [
        {
          results: [
            {
              ruleId: "CS0103",
              level: "error",
              message: { text: "The name 'MissingA' does not exist in the current context" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: pathToFileURL(brokenAAbs).href },
                    region: { startLine: 2, startColumn: 29, endLine: 2, endColumn: 37 },
                  },
                },
              ],
            },
            {
              ruleId: "CS0103",
              level: "error",
              message: { text: "The name 'MissingB' does not exist in the current context" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: pathToFileURL(brokenBAbs).href },
                    region: { startLine: 2, startColumn: 29, endLine: 2, endColumn: 37 },
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    fs.writeFileSync(sarifPath, JSON.stringify(sarif), "utf8");
    return { exitCode: 1, stdout: "", stderr: "" };
  };

  const out = await mod.verifyCmd.runVerify({
    file: "BrokenA.cs",
    files: ["BrokenA.cs", "BrokenB.cs", "CleanC.cs"],
    workspaceRoot: ws,
    root: ws,
    remediate: false,
    json: true,
    runCommand: runCs,
  });

  assert.strictEqual(out.exitCode, 1, `expected exitCode 1 (errors, not crashed): ${JSON.stringify(out.envelope)}`);
  assert.strictEqual(msbuildSpawns, 1, "dotnet msbuild coverage probe must spawn once");
  assert.strictEqual(buildSpawns, 1, "dotnet build must spawn once");
  assert.ok(writtenSarifPath, "mock dotnet build must have written SARIF");
  assert.strictEqual(fs.existsSync(writtenSarifPath), false, "CsOracle must have unlinked SARIF after first parse");

  const results = out.envelope.result.results;
  assert.strictEqual(results.length, 3);
  assert.strictEqual(results[0].result.verdict, "errors");
  assert.strictEqual(results[0].result.diagnostics.length, 1);
  assert.match(results[0].result.diagnostics[0].message, /MissingA/);

  assert.strictEqual(
    results[1].result.verdict,
    "errors",
    `file #2 must receive cached SARIF diagnostics instead of false crashed: ${JSON.stringify(results[1])}`,
  );
  assert.strictEqual(results[1].result.diagnostics.length, 1);
  assert.match(results[1].result.diagnostics[0].message, /MissingB/);

  assert.strictEqual(
    results[2].result.verdict,
    "clean",
    `clean sibling file #3 must report clean instead of crashed: ${JSON.stringify(results[2])}`,
  );
  assert.strictEqual(results[2].result.diagnostics.length, 0);
});

test("Section 2A & 2B [White-Box]: strictMaxBytes on batch body capping, Rust noDoc import clamp, TS amd-module directive, and Python shebang banner", async () => {
  // 1. strictMaxBytes in applyBatchBodyBudget must keep rendered output <= budget * 4.
  const bodyLines = Array.from({ length: 18 }, (_, i) => `  total += v_${i} * 3; // deterministic batch line ${i}`);
  const fullBody = ["export function batchTight(): number {", "  let total = 0;", ...bodyLines, "  return total;", "}"].join("\n");
  const importsText = Array.from({ length: 20 }, (_, i) => `import { v_${i} } from "./m_${i}";`).join("\n");
  const res = {
    symbol: "batchTight",
    kind: "function",
    file: "/ws/src/tight.ts",
    languageId: "typescript",
    startLine: 25,
    endLine: 46,
    defLine: 25,
    totalSymbolLines: 22,
    truncated: false,
    body: fullBody,
    imports: { startLine: 1, endLine: 20, text: importsText },
  };
  const bodyOnlyBytes = Buffer.byteLength(mod.bodyCore.formatBodyText({ ...res, imports: undefined }, "/ws"), "utf8");
  const tightBatchTokens = Math.ceil((bodyOnlyBytes + 20) / 4);
  const cappedStrict = mod.bodyCore.applyBodyBudget(res, tightBatchTokens, {
    headerPath: "src/tight.ts",
    strictMaxBytes: true,
  });
  const renderedStrict = mod.bodyCore.formatBodyText(cappedStrict, "/ws");
  assert.ok(
    Buffer.byteLength(renderedStrict, "utf8") <= tightBatchTokens * 4,
    `strictMaxBytes must stay <= ${tightBatchTokens * 4} B, got ${Buffer.byteLength(renderedStrict, "utf8")} B`,
  );

  // 2. Rust import with intermediate /// and noDoc=true must NOT leak #![allow(dead_code)].
  const ws = mkTempDir("sec2b-rust-nodoc-clamp");
  const rsFile = path.join(ws, "lib.rs");
  fs.writeFileSync(
    rsFile,
    ["//! Crate docs", "#![allow(dead_code)]", "/// Item doc", "pub use std::io;", "", "pub struct S;"].join("\n") + "\n",
    "utf8",
  );
  const emptyEx = { async documentSymbols() { return []; } };
  const noDocOut = await mod.bodyCore.bodyWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    target: { kind: "line", line: 4 },
    noDoc: true,
    maxLines: 0,
    workspaceRoot: ws,
  });
  assert.strictEqual(noDocOut.status, "ok");
  assert.strictEqual(noDocOut.result.kind, "import");
  assert.strictEqual(noDocOut.result.startLine, 4);
  assert.strictEqual(noDocOut.result.body.includes("#![allow(dead_code)]"), false);

  // 3. TS /// <amd-module /> directive and Python shebang + copyright banner (vs contiguous comment).
  const tsAmd = '/// <amd-module name="Core" />\n\nexport const v = 1;\n';
  const amdSlice = mod.importsSlice.extractFileHeaderSlice(tsAmd, "typescript", 1);
  assert.ok(amdSlice && amdSlice.startLine === 1 && amdSlice.endLine === 1);

  const pyShebangBanner = "#!/usr/bin/env python3\n# Copyright 2026 Acme\n\ndef main():\n    return 1\n";
  const pyBannerSlice = mod.importsSlice.extractFileHeaderSlice(pyShebangBanner, "python", 2);
  assert.ok(pyBannerSlice && pyBannerSlice.startLine === 1 && pyBannerSlice.endLine === 2);

  const pyContigComment = "# Doc for main\ndef main():\n    return 1\n";
  assert.strictEqual(mod.importsSlice.extractFileHeaderSlice(pyContigComment, "python", 1), undefined);
});

test("Section 2A [White-Box]: applyBodyBudget multi-variant --max-lines near 9,500 B (with and without --with-imports) never overflows ceiling", () => {
  const longRelPath = "crates/celeriant_core/src/shard/os_dispatch_impl.rs";
  const importsText = Array.from({ length: 40 }, (_, i) => `use std::sync::atomic::AtomicU64 as A${i};`).join("\n");

  function makeMultiVariantMaxLinesResult(targetNoFooterBytes, { withImports, explicitVariantCause }) {
    const mkLines = (tag, count) => {
      const out = [`#[cfg(${tag})]`, `pub fn dispatch_${tag}() -> i32 {`, "    let mut acc = 0;"];
      for (let i = 0; i < count; i++) {
        out.push(
          `    acc += ${String(i).padStart(3, "0")} * 11; // ${tag} deterministic payload segment ${String(i).padStart(3, "0")}`,
        );
      }
      return out;
    };
    const v1 = mkLines("unix", 55);
    const v2 = mkLines("windows", 55);

    const measureNoFooters = () => {
      const header = `dispatch (function, rust, 2 #[cfg] variants) in ${longRelPath}`;
      const fmtVar = (cfg, start, lines) => {
        const end = start + lines.length - 1;
        const w = String(end).length;
        const sub = `--- ${cfg} (${longRelPath}:${start}-${end}) ---`;
        const body = lines.map((l, idx) => `${String(start + idx).padStart(w, " ")} | ${l}`).join("\n");
        return `${sub}\n${body}`;
      };
      return Buffer.byteLength(
        `${header}\n${fmtVar("#[cfg(unix)]", 10, v1)}\n${fmtVar("#[cfg(windows)]", 400, v2)}`,
        "utf8",
      );
    };

    while (v1.length > 4 && v2.length > 4 && measureNoFooters() > targetNoFooterBytes) {
      if (v2.length >= v1.length) v2.pop();
      else v1.pop();
    }
    const deficit = targetNoFooterBytes - measureNoFooters();
    assert.ok(deficit >= 0, `multi-variant fixture could not fit ${targetNoFooterBytes} B`);
    if (deficit > 0) {
      v2[v2.length - 1] += "x".repeat(deficit);
    }
    assert.strictEqual(measureNoFooters(), targetNoFooterBytes);

    const v1Body = v1.join("\n");
    const v2Body = v2.join("\n");
    const v1End = 10 + v1.length - 1;
    const v2End = 400 + v2.length - 1;
    const varCause = explicitVariantCause ? { truncatedBy: "max-lines" } : {};
    return {
      symbol: "dispatch",
      kind: "function",
      file: `/ws/${longRelPath}`,
      languageId: "rust",
      startLine: 10,
      endLine: v1End,
      defLine: 11,
      totalSymbolLines: 600,
      truncated: true,
      truncatedBy: "max-lines",
      body: v1Body,
      variants: [
        {
          cfg: "#[cfg(unix)]",
          startLine: 10,
          endLine: v1End,
          defLine: 11,
          totalSymbolLines: 300,
          truncated: true,
          ...varCause,
          body: v1Body,
        },
        {
          cfg: "#[cfg(windows)]",
          startLine: 400,
          endLine: v2End,
          defLine: 401,
          totalSymbolLines: 300,
          truncated: true,
          ...varCause,
          body: v2Body,
        },
      ],
      ...(withImports ? { imports: { startLine: 1, endLine: 40, text: importsText } } : {}),
    };
  }

  const rows = [
    {
      name: "no-imports near 9,500 B (explicit variant truncatedBy=max-lines, default strictMaxBytes=false)",
      targetNoFooterBytes: 9460,
      withImports: false,
      explicitVariantCause: true,
      strictMaxBytes: false,
    },
    {
      name: "no-imports near 9,500 B (explicit variant truncatedBy=max-lines, strictMaxBytes=true)",
      targetNoFooterBytes: 9460,
      withImports: false,
      explicitVariantCause: true,
      strictMaxBytes: true,
    },
    {
      name: "no-imports near 9,500 B (inherited variant truncatedBy=undefined, strictMaxBytes=true)",
      targetNoFooterBytes: 9460,
      withImports: false,
      explicitVariantCause: false,
      strictMaxBytes: true,
    },
    {
      name: "with-imports partial-imports near 9,500 B (explicit variant truncatedBy=max-lines)",
      targetNoFooterBytes: 9220,
      withImports: true,
      explicitVariantCause: true,
      strictMaxBytes: false,
    },
    {
      name: "with-imports omitted-imports near 9,500 B (explicit variant truncatedBy=max-lines, strictMaxBytes=true)",
      targetNoFooterBytes: 9380,
      withImports: true,
      explicitVariantCause: true,
      strictMaxBytes: true,
    },
    {
      name: "with-imports partial-imports near 9,500 B (inherited variant truncatedBy=undefined -> flips to budget footer)",
      targetNoFooterBytes: 9120,
      withImports: true,
      explicitVariantCause: false,
      strictMaxBytes: false,
    },
    {
      name: "with-imports omitted-imports near 9,500 B (inherited variant truncatedBy=undefined -> flips to budget footer)",
      targetNoFooterBytes: 9180,
      withImports: true,
      explicitVariantCause: false,
      strictMaxBytes: true,
    },
  ];

  for (const row of rows) {
    const fixture = makeMultiVariantMaxLinesResult(row.targetNoFooterBytes, {
      withImports: row.withImports,
      explicitVariantCause: row.explicitVariantCause,
    });
    const out = mod.bodyCore.applyBodyBudget(fixture, 2375, {
      headerPath: longRelPath,
      strictMaxBytes: row.strictMaxBytes,
    });
    const rendered = mod.bodyCore.formatBodyText(out, "/ws");
    const bytes = Buffer.byteLength(rendered, "utf8");
    assert.ok(
      bytes <= 9500,
      `${row.name}: rendered ${bytes} B > 9500 B:\n--- tail ---\n${rendered.slice(-400)}`,
    );
    assert.strictEqual(rendered.includes("--budget 0"), false, `${row.name}: must not emit '--budget 0'`);
  }

  // Control: small untruncated multi-variant fits untouched without losing budget to footer reserves.
  const smallUntruncated = {
    symbol: "smallCfg",
    kind: "function",
    file: `/ws/${longRelPath}`,
    languageId: "rust",
    startLine: 1,
    endLine: 3,
    defLine: 2,
    totalSymbolLines: 6,
    truncated: false,
    body: "#[cfg(unix)]\npub fn small_cfg() -> i32 {\n    1\n}",
    variants: [
      {
        cfg: "#[cfg(unix)]",
        startLine: 1,
        endLine: 4,
        defLine: 2,
        totalSymbolLines: 4,
        truncated: false,
        body: "#[cfg(unix)]\npub fn small_cfg() -> i32 {\n    1\n}",
      },
      {
        cfg: "#[cfg(windows)]",
        startLine: 10,
        endLine: 13,
        defLine: 11,
        totalSymbolLines: 4,
        truncated: false,
        body: "#[cfg(windows)]\npub fn small_cfg() -> i32 {\n    2\n}",
      },
    ],
  };
  const exactBytes = Buffer.byteLength(mod.bodyCore.formatBodyText(smallUntruncated, "/ws"), "utf8");
  const exactTokens = Math.ceil(exactBytes / 4);
  const kept = mod.bodyCore.applyBodyBudget(smallUntruncated, exactTokens, { headerPath: longRelPath });
  assert.strictEqual(kept, smallUntruncated, "untruncated multi-variant fitting exactly inside maxBytes must return untouched");
});

test("Section 2D [White-Box]: buildBatchShapeOutcome per-item languageId/projectRoot attribution and meta omission across mixed batches", () => {
  const tsOkShape = {
    typeName: "TsAlpha",
    languageId: "typescript",
    definedIn: "/ws/pkgA/src/a.ts",
    definedLine: 1,
    defs: [{ name: "TsAlpha", def: "interface TsAlpha { id: number; }" }],
    block: "interface TsAlpha { id: number; }",
    dropped: [],
    droppedBy: [],
  };

  // 1. Cross-language + cross-root batch: item errors use item's own languageId & projectRoot; meta omits both.
  const mixedOut = mod.shapeCmd.buildBatchShapeOutcome({
    rawItems: [
      { typeName: "TsAlpha", status: "ok", shape: tsOkShape, languageId: "typescript", projectRoot: "/ws/pkgA" },
      { typeName: "MissingRs", status: "not-found", languageId: "rust", projectRoot: "/ws/crate_rs" },
      {
        typeName: "DupRs",
        status: "ambiguous",
        candidates: [{ file: "/ws/crate_rs/src/lib.rs", line: 1, label: "m1::DupRs" }],
        languageId: "rust",
        projectRoot: "/ws/crate_rs",
      },
    ],
    languageId: "typescript",
    projectRoot: "/ws/pkgA",
    workspaceRoot: "/ws",
    started: Date.now(),
  });
  assert.strictEqual(mixedOut.exitCode, 0);
  const mixedResults = mixedOut.envelope.result.results;
  assert.ok(mixedResults[1].error.message.includes("rust") && mixedResults[1].error.message.includes("/ws/crate_rs"));
  assert.strictEqual(mixedResults[2].error.details.languageId, "rust");
  assert.strictEqual(mixedResults[2].error.details.projectRoot, "/ws/crate_rs");
  assert.ok(mixedResults[2].error.message.includes("rust"));
  assert.strictEqual("languageId" in mixedOut.envelope.meta, false, "mixed-language batch must omit meta.languageId");
  assert.strictEqual("projectRoot" in mixedOut.envelope.meta, false, "mixed-root batch must omit meta.projectRoot");

  // 2. Same-language cross-root batch: meta keeps languageId, omits projectRoot.
  const sameLangDiffRoot = mod.shapeCmd.buildBatchShapeOutcome({
    rawItems: [
      { typeName: "TsAlpha", status: "ok", shape: tsOkShape, languageId: "typescript", projectRoot: "/ws/pkgA" },
      { typeName: "MissingBeta", status: "not-found", languageId: "typescript", projectRoot: "/ws/pkgB" },
    ],
    languageId: "typescript",
    projectRoot: "/ws/pkgA",
    workspaceRoot: "/ws",
    started: Date.now(),
  });
  assert.strictEqual(sameLangDiffRoot.envelope.meta.languageId, "typescript");
  assert.strictEqual("projectRoot" in sameLangDiffRoot.envelope.meta, false, "multi-root batch must omit meta.projectRoot");
  assert.ok(sameLangDiffRoot.envelope.result.results[1].error.message.includes("/ws/pkgB"));

  // 3. Homogeneous batch: meta preserves both languageId and projectRoot identically.
  const homogeneous = mod.shapeCmd.buildBatchShapeOutcome({
    rawItems: [
      { typeName: "TsAlpha", status: "ok", shape: tsOkShape },
      { typeName: "MissingOther", status: "not-found" },
    ],
    languageId: "typescript",
    projectRoot: "/ws/pkgA",
    workspaceRoot: "/ws",
    started: Date.now(),
  });
  assert.strictEqual(homogeneous.envelope.meta.languageId, "typescript");
  assert.strictEqual(homogeneous.envelope.meta.projectRoot, "/ws/pkgA");
  assert.ok(homogeneous.envelope.result.results[1].error.message.includes("/ws/pkgA"));
});
