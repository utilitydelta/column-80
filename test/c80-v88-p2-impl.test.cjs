"use strict";

// White-box unit tests for session-v88 Phase 2 (`c80` v0.5.0):
//   1. Barrel `mod.rs` / `index.ts` / `.js` public re-export scanning in `outlineCore`.
//   2. Top-of-file module import statement extraction in `importsSlice` and
//      `bodyCore` (`<file>:<line>`).
//   3. Rust `pub use` re-export resolution (LSP `definition()` + same-crate sibling
//      fallback + cycle/ambiguity guards) and macro-declared struct fallback in `bodyCore`.
//   4. `shapeCore` cross-batch `seenTransitive` deduplication, `DEFAULT_SHAPE_BATCH_BUDGET`,
//      Rust same-file method visibility & `#[cfg(...)]` fidelity, complementary-cfg dedupe,
//      and same-crate cross-module inherent `impl` merging.
//   5. Multi-line verbatim window auto-extension (`computeMultilineExtendedEnd0`,
//      `collectVerbatimWindows`, `+8` cap, comment/string/lifetime safety, `callersCore`
//      same-file import suppression) and `body --budget` (`applyBodyBudget`,
//      `applyBatchBodyBudget`, `buildBatchBodyOutcome`, `formatBodyText`).
//
// Run: SKIP_LIVE=1 node --test test/c80-v88-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v88-p2-impl",
  [
    'export { extractPublicReexports, outlineWithExtractor } from "../src/cli/outlineCore";',
    'export { extractFileImportStatements } from "../src/cli/importsSlice";',
    'export { applyBatchBodyBudget, applyBodyBudget, bodyWithExtractor, DEFAULT_BODY_BUDGET, findRustMacroDeclaredSymbols, parseRustPublicReexports } from "../src/cli/bodyCore";',
    'export { buildBatchBodyOutcome, formatBodyText } from "../src/cli/commands/body";',
    'export { buildBatchShapeOutcome } from "../src/cli/commands/shape";',
    'export { areComplementaryRustCfgs, decorateRustSameFileMethods, DEFAULT_SHAPE_BATCH_BUDGET, extractRustInherentImplMethodsForType, findRustInherentImplSelfTypeSpan, isRustInherentImplForType, shapeDefKey, shapeWithExtractor } from "../src/cli/shapeCore";',
    'export { collectVerbatimWindows, computeMultilineExtendedEnd0, MAX_MULTILINE_EXTEND, skipTsRegexLiteral, splitNormalizedLines, TS_CONTROL_PAREN_KEYWORDS, TS_REGEX_PREFIX_KEYWORDS } from "../src/cli/verbatimWindows";',
    'export { callersWithExtractor, isImportLine } from "../src/cli/callersCore";',
    'export { isImportOrReexportNode, statementSliceAtCol } from "../src/cli/addressing";',
  ].join("\n") + "\n",
);

const tmpDirs = [];

function mkTmp(prefix) {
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

function docSym(name, kind, startLine, endLine, opts = {}) {
  const selLine = opts.selLine ?? startLine;
  const selChar = opts.selChar ?? 0;
  return {
    name,
    kind,
    ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    range: {
      start: { line: startLine, character: opts.startChar ?? 0 },
      end: { line: endLine, character: opts.endChar ?? 0 },
    },
    selectionRange: {
      start: { line: selLine, character: selChar },
      end: { line: selLine, character: selChar + name.length },
    },
    ...(opts.children !== undefined ? { children: opts.children } : {}),
  };
}

test.after(() => {
  try {
    cleanup();
  } catch {
    // ignore cleanup failure
  }
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ===========================================================================
// 1. Barrel Re-Exports in `c80 outline`
// ===========================================================================

test("extractPublicReexports: Rust public re-exports preserve visibility, grouped/nested/glob spans, docs, and ignore private use / comments / strings / fn bodies", () => {
  const src = [
    "//! Module doc.",
    "use std::collections::HashMap;",
    "use crate::private_helper::Secret;",
    "",
    "/// Re-exported batch limits.",
    "pub use self::limits::BatchLimits;",
    "pub(crate) use self::queue::{",
    "    QueueEntry,",
    "    QueueState as State,",
    "};",
    "pub(super) use super::shared::SharedToken;",
    "pub(in crate::storage) use self::wal::*;",
    "",
    "/* pub use fake::InBlockComment; */",
    "// pub use fake::InLineComment;",
    'const S: &str = "pub use fake::InString;";',
    'const R: &str = r#"pub use fake::InRawString;"#;',
    "pub fn helper() {",
    "    pub use inner::LocalOnly;",
    "}",
  ].join("\n");

  const entries = mod.extractPublicReexports(src.split("\n"), "rust");
  assert.strictEqual(entries.length, 4, `expected 4 public re-exports, got ${JSON.stringify(entries)}`);

  assert.strictEqual(entries[0].signature, "pub use self::limits::BatchLimits;");
  assert.strictEqual(entries[0].startLine, 6);
  assert.strictEqual(entries[0].endLine, 6);
  assert.strictEqual(entries[0].doc, "Re-exported batch limits.");

  assert.strictEqual(entries[1].signature, "pub(crate) use self::queue::{ QueueEntry, QueueState as State };");
  assert.strictEqual(entries[1].startLine, 7);
  assert.strictEqual(entries[1].endLine, 10);

  assert.strictEqual(entries[2].signature, "pub(super) use super::shared::SharedToken;");
  assert.strictEqual(entries[2].startLine, 11);
  assert.strictEqual(entries[2].endLine, 11);

  assert.strictEqual(entries[3].signature, "pub(in crate::storage) use self::wal::*;");
  assert.strictEqual(entries[3].startLine, 12);
  assert.strictEqual(entries[3].endLine, 12);

  const joined = entries.map((e) => e.signature).join("\n");
  for (const forbidden of ["HashMap", "Secret", "InBlockComment", "InLineComment", "InString", "InRawString", "LocalOnly"]) {
    assert.strictEqual(joined.includes(forbidden), false, `must not emit ${forbidden}: ${joined}`);
  }
});

test("extractPublicReexports: TS/JS barrel re-exports preserve export-from forms and exclude plain imports, local exports, comments, and strings", () => {
  const src = [
    'import { helper } from "./helper";',
    'import type { Hidden } from "./types";',
    "",
    "/** Public engine surface. */",
    'export { Engine, type EngineOpts } from "./engine";',
    "export type {",
    "  Alpha,",
    "  Beta as BetaAlias,",
    '} from "./types";',
    'export * from "./constants";',
    'export * as utils from "./utils";',
    'export type * from "./meta";',
    'export { cfg } from "./cfg.json" with { type: "json" };',
    "",
    "const local = 1;",
    "export { local };",
    '/* export * from "./in-comment"; */',
    'const tmpl = `export * from "./in-template";`;',
  ].join("\n");

  for (const lang of ["typescript", "javascript"]) {
    const entries = mod.extractPublicReexports(src.split("\n"), lang);
    assert.strictEqual(entries.length, 6, `${lang}: expected 6 re-exports, got ${JSON.stringify(entries)}`);
    assert.strictEqual(entries[0].startLine, 5);
    assert.strictEqual(entries[0].doc, "Public engine surface.");
    assert.strictEqual(entries[1].startLine, 6);
    assert.strictEqual(entries[1].endLine, 9);
    assert.ok(entries[1].signature.includes("Beta as BetaAlias"));
    assert.strictEqual(entries[2].signature, 'export * from "./constants";');
    assert.strictEqual(entries[3].signature, 'export * as utils from "./utils";');
    assert.strictEqual(entries[4].signature, 'export type * from "./meta";');
    assert.strictEqual(entries[5].signature, 'export { cfg } from "./cfg.json" with { type: "json" };');

    const joined = entries.map((e) => e.signature).join("\n");
    for (const forbidden of ["helper", "Hidden", "local", "in-comment", "in-template"]) {
      assert.strictEqual(joined.includes(forbidden), false, `${lang}: must not emit ${forbidden}`);
    }
  }
});

test("outlineWithExtractor: pure barrel file emits non-empty reexport entries, deduplicates overlapping LSP nodes, and honors --exported and --budget", async () => {
  const dir = mkTmp("c80-v88-p2-outline-");
  const modRs = path.join(dir, "mod.rs");
  const content = [
    "use std::fmt;",
    "pub use self::alpha::Alpha;",
    "pub(crate) use self::beta::Beta;",
    "pub fn barrel_helper() -> usize { 1 }",
    "fn private_helper() -> usize { 2 }",
  ].join("\n");
  fs.writeFileSync(modRs, content, "utf8");

  const fakeEx = {
    async documentSymbols() {
      return [
        // Simulate an LSP emitting a symbol at the exact same line as `pub use self::alpha::Alpha;`
        // plus two real functions.
        docSym("Alpha", 2, 1, 1),
        docSym("barrel_helper", 12, 3, 3, { detail: "fn() -> usize" }),
        docSym("private_helper", 12, 4, 4, { detail: "fn() -> usize" }),
      ];
    },
  };

  const full = await mod.outlineWithExtractor(fakeEx, {
    file: modRs,
    languageId: "rust",
    exportedOnly: false,
    depth: 0,
    budget: 0,
  });
  assert.strictEqual(full.status, "ok");
  const syms = full.result.symbols;
  assert.strictEqual(syms.length, 4, `expected 2 reexports + 2 fns (deduped), got ${JSON.stringify(syms)}`);
  assert.strictEqual(syms[0].kind, "reexport");
  assert.strictEqual(syms[0].exported, true);
  assert.strictEqual(syms[0].startLine, 2);
  assert.strictEqual(syms[1].kind, "reexport");
  assert.strictEqual(syms[1].exported, true);
  assert.strictEqual(syms[1].startLine, 3);
  assert.strictEqual(syms[2].name, "barrel_helper");
  assert.strictEqual(syms[3].name, "private_helper");

  const exported = await mod.outlineWithExtractor(fakeEx, {
    file: modRs,
    languageId: "rust",
    exportedOnly: true,
    depth: 0,
    budget: 0,
  });
  assert.strictEqual(exported.status, "ok");
  assert.strictEqual(exported.result.symbols.length, 3);
  assert.ok(exported.result.symbols.every((s) => s.exported === true));
});

// ===========================================================================
// 2. Module-Level Import Statements in `c80 body <file>:<line>`
// ===========================================================================

test("extractFileImportStatements: collects contiguous statement spans across Rust, TS, Go, Python, and C#", () => {
  const cases = [
    {
      lang: "rust",
      src: [
        "/// Leading doc",
        '#[cfg(unix)]',
        "use std::os::{",
        "    unix::fs::MetadataExt,",
        "};",
        "use std::path::PathBuf;",
        "",
        "pub fn f() {}",
      ].join("\n"),
      expected: [
        { startIdx: 1, headIdx: 2, endIdx: 4, startCol0: 0, endCol0: 1 },
        { startIdx: 5, headIdx: 5, endIdx: 5, startCol0: 0, endCol0: 22 },
      ],
    },
    {
      lang: "typescript",
      src: [
        "import {",
        "  alpha,",
        "  beta,",
        '} from "./ab";',
        'import type { Gamma } from "./g";',
        "export function run() {}",
      ].join("\n"),
      expected: [
        { startIdx: 0, headIdx: 0, endIdx: 3, startCol0: 0, endCol0: 13 },
        { startIdx: 4, headIdx: 4, endIdx: 4, startCol0: 0, endCol0: 32 },
      ],
    },
    {
      lang: "go",
      src: ['package p', "", "import (", '  "fmt"', '  "os"', ")", "", "func Run() {}"].join("\n"),
      expected: [{ startIdx: 2, headIdx: 2, endIdx: 5, startCol0: 0, endCol0: 0 }],
    },
    {
      lang: "python",
      src: ["from pkg import (", "    one,", "    two,", ")", "import sys", "", "def f(): pass"].join("\n"),
      expected: [
        { startIdx: 0, headIdx: 0, endIdx: 3, startCol0: 0, endCol0: 0 },
        { startIdx: 4, headIdx: 4, endIdx: 4, startCol0: 0, endCol0: 9 },
      ],
    },
    {
      lang: "csharp",
      src: ["global using System;", "using static System.Math;", "", "namespace N;"].join("\n"),
      expected: [
        { startIdx: 0, headIdx: 0, endIdx: 0, startCol0: 0, endCol0: 19 },
        { startIdx: 1, headIdx: 1, endIdx: 1, startCol0: 0, endCol0: 24 },
      ],
    },
  ];

  for (const row of cases) {
    const got = mod.extractFileImportStatements(row.src, row.lang);
    assert.deepStrictEqual(got, row.expected, `mismatch for ${row.lang}`);
  }
});

test("bodyWithExtractor: <file>:<line> extracts top-of-file import statements (overriding TS import specifier bindings) and respects --no-doc, --context, and normal declarations", async () => {
  const dir = mkTmp("c80-v88-p2-body-imp-");
  const tsFile = path.join(dir, "app.ts");
  const tsSrc = [
    "/** Import doc */",
    "import {",
    "  alpha,",
    "  beta,",
    '} from "./lib";',
    "",
    "export function compute(x: number): number {",
    "  return alpha(x) + beta(x);",
    "}",
  ].join("\n");
  fs.writeFileSync(tsFile, tsSrc, "utf8");

  // Fake TS LSP returning an import binding symbol at line 2 (`alpha,`) AND a real function at lines 6..8.
  const tsEx = {
    async documentSymbols() {
      return [
        docSym("alpha", 13, 2, 2, { selLine: 2, selChar: 2 }),
        docSym("compute", 12, 6, 8, { selLine: 6, selChar: 16 }),
      ];
    },
  };

  // Targeting interior line 3 (1-based) overrides the import-specifier LSP node and returns full import statement.
  const withDoc = await mod.bodyWithExtractor(tsEx, {
    file: tsFile,
    languageId: "typescript",
    target: { kind: "line", line: 3 },
    noDoc: false,
    maxLines: 0,
    context: 0,
    withImports: true,
  });
  assert.strictEqual(withDoc.status, "ok");
  assert.strictEqual(withDoc.result.kind, "import");
  assert.strictEqual(withDoc.result.startLine, 1);
  assert.strictEqual(withDoc.result.endLine, 5);
  assert.ok(withDoc.result.body.includes("/** Import doc */"));
  assert.ok(withDoc.result.body.includes('} from "./lib";'));
  assert.ok(withDoc.result.imports !== undefined);

  // `--no-doc` + `--context 1` strips doc comment from symbol bounds while expanding context cleanly.
  const noDocCtx = await mod.bodyWithExtractor(tsEx, {
    file: tsFile,
    languageId: "typescript",
    target: { kind: "line", line: 3 },
    noDoc: true,
    maxLines: 0,
    context: 1,
  });
  assert.strictEqual(noDocCtx.status, "ok");
  assert.strictEqual(noDocCtx.result.kind, "import");
  assert.strictEqual(noDocCtx.result.symbolStartLine, 2);
  assert.strictEqual(noDocCtx.result.symbolEndLine, 5);
  assert.strictEqual(noDocCtx.result.startLine, 1);
  assert.strictEqual(noDocCtx.result.endLine, 6);

  // Normal function line still resolves normal function symbol, never `kind: "import"`.
  const fnRes = await mod.bodyWithExtractor(tsEx, {
    file: tsFile,
    languageId: "typescript",
    target: { kind: "line", line: 8 },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(fnRes.status, "ok");
  assert.strictEqual(fnRes.result.kind, "function");
  assert.strictEqual(fnRes.result.symbol, "compute");
});

// ===========================================================================
// 3. Rust `pub use` Re-Exports & Macro-Declared Struct Fallback in `c80 body`
// ===========================================================================

test("parseRustPublicReexports: parses direct, grouped, nested, aliased, and scoped pub use with exact identifier coordinates while skipping globs, private use, comments, and fn bodies", () => {
  const src = [
    "use crate::hidden::PrivateItem;",
    "pub use self::inner::MAGIC_LIMIT;",
    "pub(crate) use self::engine::{",
    "    Engine,",
    "    sub::{OrigThing as RenamedThing, self},",
    "};",
    "pub(super) use super::wild::*;",
    "/* pub use fake::Commented; */",
    "fn inside() { pub use inner::LocalOnly; }",
  ].join("\n");

  const parsed = mod.parseRustPublicReexports(src);
  assert.strictEqual(parsed.length, 4, `expected 4 named public re-exports (including sub::self), got ${JSON.stringify(parsed)}`);

  assert.strictEqual(parsed[0].exportedName, "MAGIC_LIMIT");
  assert.strictEqual(parsed[0].origName, "MAGIC_LIMIT");
  assert.strictEqual(parsed[0].tokenLine0, 1);
  assert.strictEqual(src.split("\n")[1].slice(parsed[0].tokenChar0, parsed[0].tokenChar0 + "MAGIC_LIMIT".length), "MAGIC_LIMIT");

  assert.strictEqual(parsed[1].exportedName, "Engine");
  assert.strictEqual(parsed[1].origName, "Engine");
  assert.strictEqual(parsed[1].tokenLine0, 3);
  assert.strictEqual(src.split("\n")[3].slice(parsed[1].tokenChar0, parsed[1].tokenChar0 + "Engine".length), "Engine");

  assert.strictEqual(parsed[2].exportedName, "RenamedThing");
  assert.strictEqual(parsed[2].origName, "OrigThing");
  assert.strictEqual(parsed[2].tokenLine0, 4);
  assert.strictEqual(src.split("\n")[4].slice(parsed[2].tokenChar0, parsed[2].tokenChar0 + "OrigThing".length), "OrigThing");
  assert.deepStrictEqual(parsed[2].pathSegments, ["self", "engine", "sub", "OrigThing"]);

  assert.strictEqual(parsed[3].exportedName, "sub");
  assert.strictEqual(parsed[3].origName, "sub");
  assert.deepStrictEqual(parsed[3].pathSegments, ["self", "engine", "sub"]);
});

test("bodyWithExtractor: Rust pub use resolves via definition(), falls back to sibling modules for aliases/missing defs, guards cycles, reports duplicates as ambiguous, and rejects private use", async () => {
  const dir = mkTmp("c80-v88-p2-reexp-");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "reexp"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": [
      "mod inner;",
      "mod cycle_a;",
      "mod cycle_b;",
      "use self::inner::SecretVal;",
      "pub use self::inner::MAGIC_LIMIT;",
      "pub use self::inner::OriginalType as AliasedType;",
    ].join("\n"),
    "src/inner.rs": [
      "pub const SecretVal: u64 = 1;",
      "/// Magic limit doc.",
      "pub const MAGIC_LIMIT: usize = 4096;",
      "pub struct OriginalType {",
      "    pub count: u64,",
      "}",
    ].join("\n"),
    "src/cycle_a.rs": "pub use super::cycle_b::LoopSym;\n",
    "src/cycle_b.rs": "pub use super::cycle_a::LoopSym;\n",
    "src/dup.rs": "pub use self::inner::MAGIC_LIMIT;\npub use self::other::MAGIC_LIMIT;\n",
  });

  const libRs = path.join(dir, "src/lib.rs");
  const innerRs = path.join(dir, "src/inner.rs");
  const cycleA = path.join(dir, "src/cycle_a.rs");
  const dupRs = path.join(dir, "src/dup.rs");

  const symbolsByUri = new Map([
    [pathToFileURL(libRs).href, []],
    [pathToFileURL(cycleA).href, []],
    [pathToFileURL(path.join(dir, "src/cycle_b.rs")).href, []],
    [pathToFileURL(dupRs).href, []],
    [
      pathToFileURL(innerRs).href,
      [
        docSym("SecretVal", 14, 0, 0, { selLine: 0, selChar: 10 }),
        docSym("MAGIC_LIMIT", 14, 2, 2, { selLine: 2, selChar: 10 }),
        docSym("OriginalType", 23, 3, 5, { selLine: 3, selChar: 11 }),
      ],
    ],
  ]);

  // 1. LSP `definition()` hit on `MAGIC_LIMIT` attaches `reexportedFrom` and formats cleanly.
  const exWithDef = {
    async documentSymbols(uri) {
      return symbolsByUri.get(uri) ?? [];
    },
    async definition(cursor) {
      if (cursor.uri === pathToFileURL(libRs).href && cursor.line === 4) {
        return {
          uri: pathToFileURL(innerRs).href,
          range: { startLine: 2, startCharacter: 10, endLine: 2, endCharacter: 21 },
        };
      }
      return undefined;
    },
  };

  const viaDef = await mod.bodyWithExtractor(exWithDef, {
    file: libRs,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "MAGIC_LIMIT" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(viaDef.status, "ok");
  assert.strictEqual(viaDef.result.file, innerRs);
  assert.strictEqual(viaDef.result.symbol, "MAGIC_LIMIT");
  assert.deepStrictEqual(viaDef.result.reexportedFrom, { file: libRs, line: 5 });
  const text = mod.formatBodyText(viaDef.result, dir);
  assert.ok(text.includes("(re-exported from src/lib.rs:5)"), `expected re-export provenance in header:\n${text}`);

  // 2. Sibling fallback when `definition()` returns undefined (tests alias `OriginalType as AliasedType`).
  const viaFallback = await mod.bodyWithExtractor(exWithDef, {
    file: libRs,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "AliasedType" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(viaFallback.status, "ok");
  assert.strictEqual(viaFallback.result.file, innerRs);
  assert.strictEqual(viaFallback.result.symbol, "OriginalType");
  assert.deepStrictEqual(viaFallback.result.reexportedFrom, { file: libRs, line: 6 });

  // 3. Private `use` MUST still fail `not-found`.
  const priv = await mod.bodyWithExtractor(exWithDef, {
    file: libRs,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "SecretVal" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(priv.status, "not-found");

  // 4. Cyclic re-exports terminate cleanly with `not-found`.
  const cyc = await mod.bodyWithExtractor(exWithDef, {
    file: cycleA,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "LoopSym" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(cyc.status, "not-found");

  // 5. Duplicate public re-exports of same name return `ambiguous` with valid candidate coordinates.
  const dup = await mod.bodyWithExtractor(exWithDef, {
    file: dupRs,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "MAGIC_LIMIT" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(dup.status, "ambiguous");
  assert.strictEqual(dup.candidates.length, 2);
  assert.ok(dup.candidates.every((c) => Number.isInteger(c.character) && c.character >= 1));
});

test("findRustMacroDeclaredSymbols & bodyWithExtractor: resolves item-level macro structs, widens inner LSP ranges, skips macro_rules! and fn bodies", async () => {
  const dir = mkTmp("c80-v88-p2-macro-");
  const rsFile = path.join(dir, "ids.rs");
  const src = [
    "macro_rules! define_id {",
    "    (pub struct $name:ident($ty:ty)) => { pub struct $name($ty); };",
    "}",
    "",
    "/// Monotonic sequence ID.",
    "monotonic_seq!(LogSegmentSeq, u64);",
    "",
    "/// Custom ID with multi-line invocation.",
    "#[allow(dead_code)]",
    "define_id!(",
    "    pub struct CustomId(u64)",
    ");",
    "",
    "pub fn not_a_decl() {",
    "    println!(\"FakeInFn\");",
    "    monotonic_seq!(InsideFnBody, u64);",
    "}",
    "",
    "pub mod sub {",
    "    define_id!(pub struct NestedId(u32));",
    "}",
  ].join("\n");
  fs.writeFileSync(rsFile, src, "utf8");
  const lines = mod.splitNormalizedLines(src);

  assert.strictEqual(mod.findRustMacroDeclaredSymbols(lines, "FakeInFn", []).length, 0);
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(lines, "InsideFnBody", []).length, 0);
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(lines, "define_id", []).length, 0);

  const nested = mod.findRustMacroDeclaredSymbols(lines, "NestedId", ["sub"]);
  assert.strictEqual(nested.length, 1);
  assert.deepStrictEqual(nested[0].containers, ["sub"]);

  // Empty LSP symbols -> macro fallback returns full span + doc.
  const emptyEx = { async documentSymbols() { return []; } };
  const seqRes = await mod.bodyWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "LogSegmentSeq" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(seqRes.status, "ok");
  assert.strictEqual(seqRes.result.kind, "macro");
  assert.strictEqual(seqRes.result.startLine, 5);
  assert.strictEqual(seqRes.result.endLine, 6);
  assert.ok(seqRes.result.body.includes("/// Monotonic sequence ID."));

  // Inner LSP range inside multi-line `define_id!(...)` widens to full invocation + doc/attr.
  const innerRangeEx = {
    async documentSymbols() {
      return [docSym("CustomId", 23, 10, 10, { selLine: 10, selChar: 15 })];
    },
  };
  const widened = await mod.bodyWithExtractor(innerRangeEx, {
    file: rsFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "CustomId" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(widened.status, "ok");
  assert.strictEqual(widened.result.startLine, 8);
  assert.strictEqual(widened.result.endLine, 12);
  assert.ok(widened.result.body.includes("define_id!("));
  assert.ok(widened.result.body.includes(");"));
});

// ===========================================================================
// 4. `c80 shape` Dedupe, Batch Budget, Rust Visibility/#[cfg], Cross-Module Impls
// ===========================================================================

test("shapeWithExtractor: cross-batch seenTransitive emits // Type (shown above), avoids distinct-file name collisions, and keeps root un-collapsed", async () => {
  const dir = mkTmp("c80-v88-p2-shape-dedup-");
  const aTs = path.join(dir, "src/a.ts");
  const bTs = path.join(dir, "src/b.ts");
  writeFiles(dir, {
    "src/a.ts": [
      "export interface Shared { code: number; detail: string; }",
      "export interface TypeA { err: Shared; a: number; }",
      "export interface TypeB { err: Shared; refA: TypeA; b: string; }",
    ].join("\n"),
    "src/b.ts": [
      "export interface Shared { differentField: boolean; }",
      "export interface TypeOther { err: Shared; }",
    ].join("\n"),
  });

  const aUri = pathToFileURL(aTs).href;
  const bUri = pathToFileURL(bTs).href;
  const defs = new Map([
    [`${aUri}:0`, { sig: "interface Shared { code: number; detail: string; }", fields: [{ name: "code", signature: "code: number", kind: "field" }, { name: "detail", signature: "detail: string", kind: "field" }] }],
    [`${aUri}:1`, { sig: "interface TypeA { err: Shared; a: number; }", fields: [{ name: "err", signature: "err: Shared", kind: "field" }, { name: "a", signature: "a: number", kind: "field" }] }],
    [`${aUri}:2`, { sig: "interface TypeB { err: Shared; refA: TypeA; b: string; }", fields: [{ name: "err", signature: "err: Shared", kind: "field" }, { name: "refA", signature: "refA: TypeA", kind: "field" }, { name: "b", signature: "b: string", kind: "field" }] }],
    [`${bUri}:0`, { sig: "interface Shared { differentField: boolean; }", fields: [{ name: "differentField", signature: "differentField: boolean", kind: "field" }] }],
    [`${bUri}:1`, { sig: "interface TypeOther { err: Shared; }", fields: [{ name: "err", signature: "err: Shared", kind: "field" }] }],
  ]);

  const fakeEx = {
    async completeMembers() { return []; },
    async hoverSurface(c) {
      const d = defs.get(`${c.uri}:${c.line}`);
      return d ? { signature: d.sig, kind: "interface" } : undefined;
    },
    async example() { return undefined; },
    async definition(c) {
      const text = fs.readFileSync(c.uri === aUri ? aTs : bTs, "utf8").split("\n")[c.line] ?? "";
      const word = /^[A-Za-z0-9_]+/.exec(text.slice(c.character))?.[0];
      if (c.uri === aUri && word === "Shared") return { uri: aUri, range: { startLine: 0, startCharacter: 17, endLine: 0, endCharacter: 23 } };
      if (c.uri === aUri && word === "TypeA") return { uri: aUri, range: { startLine: 1, startCharacter: 17, endLine: 1, endCharacter: 22 } };
      if (c.uri === bUri && word === "Shared") return { uri: bUri, range: { startLine: 0, startCharacter: 17, endLine: 0, endCharacter: 23 } };
      return { uri: c.uri, range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 5 } };
    },
    async qualifyImport() { return undefined; },
    async membersOfType(c) {
      return defs.get(`${c.uri}:${c.line}`)?.fields ?? [];
    },
  };

  assert.strictEqual(mod.DEFAULT_SHAPE_BATCH_BUDGET, 2200);

  const outA = await mod.shapeWithExtractor(
    fakeEx,
    "typescript",
    { typeName: "TypeA", budget: 1000, projectRoot: dir, batchSlot: true },
    async () => ({ status: "ok", cursor: { uri: aUri, line: 1, character: 17 } }),
  );
  assert.strictEqual(outA.status, "ok");
  assert.ok(outA.shape.block.includes("code: number"));
  assert.ok(Array.isArray(outA.emittedDefKeys) && outA.emittedDefKeys.includes(mod.shapeDefKey("Shared", aUri)));
  assert.ok(outA.emittedDefKeys.includes(mod.shapeDefKey("TypeA", aUri)));

  // TypeB sees both `Shared` (from a.ts) and `TypeA` as already shown.
  const outB = await mod.shapeWithExtractor(
    fakeEx,
    "typescript",
    { typeName: "TypeB", budget: 1000, projectRoot: dir, batchSlot: true, seenTransitive: outA.emittedDefKeys },
    async () => ({ status: "ok", cursor: { uri: aUri, line: 2, character: 17 } }),
  );
  assert.strictEqual(outB.status, "ok");
  assert.ok(outB.shape.block.includes("// Shared (shown above)"));
  assert.ok(outB.shape.block.includes("// TypeA (shown above)"));
  assert.strictEqual(outB.shape.block.includes("code: number"), false);

  // TypeOther in b.ts references `b.ts`'s DIFFERENT `Shared` -> MUST NOT collide with `a.ts`'s `Shared`!
  const outOther = await mod.shapeWithExtractor(
    fakeEx,
    "typescript",
    { typeName: "TypeOther", budget: 1000, projectRoot: dir, batchSlot: true, seenTransitive: outA.emittedDefKeys },
    async () => ({ status: "ok", cursor: { uri: bUri, line: 1, character: 17 } }),
  );
  assert.strictEqual(outOther.status, "ok");
  assert.ok(outOther.shape.block.includes("differentField: boolean"));
  assert.strictEqual(outOther.shape.block.includes("(shown above)"), false);

  // Querying `Shared` (from a.ts) as the ROOT type itself still renders its full body!
  const outRootShared = await mod.shapeWithExtractor(
    fakeEx,
    "typescript",
    { typeName: "Shared", budget: 1000, projectRoot: dir, batchSlot: true, seenTransitive: outA.emittedDefKeys },
    async () => ({ status: "ok", cursor: { uri: aUri, line: 0, character: 17 } }),
  );
  assert.strictEqual(outRootShared.status, "ok");
  assert.ok(outRootShared.shape.block.includes("code: number"));
});

test("decorateRustSameFileMethods: preserves exact visibility/qualifiers/#[cfg], deduplicates complementary #[cfg] arms, and preserves synthetic members without declLine", () => {
  const src = [
    "pub struct Ledger;",
    "impl Ledger {",
    "    pub fn open(n: u64) -> Self { Self }",
    "    pub(crate) async fn flush(&mut self) -> u64 { 0 }",
    "    pub(super) fn compact(&mut self) -> usize { 0 }",
    "    pub(in crate::storage) const fn seal(&self) -> bool { true }",
    "    fn internal_check(&self) -> bool { true }",
    "    #[cfg(test)]",
    "    pub fn reset_for_test(&mut self) {}",
    '    #[cfg(feature = "recent-move")]',
    "    pub fn largest_charge(&self) -> usize { 1 }",
    '    #[cfg(not(feature = "recent-move"))]',
    "    pub fn largest_charge(&self) -> usize { 2 }",
    "}",
  ].join("\n");
  const lines = src.split("\n");

  const members = [
    { name: "open", kind: "method", signature: "open(u64) -> Self", declLine: 2 },
    { name: "flush", kind: "method", signature: "flush(&mut self) -> u64", declLine: 3 },
    { name: "compact", kind: "method", signature: "compact(&mut self) -> usize", declLine: 4 },
    { name: "seal", kind: "method", signature: "seal(&self) -> bool", declLine: 5 },
    { name: "internal_check", kind: "method", signature: "internal_check(&self) -> bool", declLine: 6 },
    { name: "reset_for_test", kind: "method", signature: "reset_for_test(&mut self)", declLine: 8 },
    { name: "largest_charge", kind: "method", signature: "largest_charge(&self) -> usize", declLine: 10 },
    { name: "largest_charge", kind: "method", signature: "largest_charge(&self) -> usize", declLine: 12 },
  ];

  const decorated = mod.decorateRustSameFileMethods(
    members.map((m) => m.signature),
    members,
    lines,
  );
  assert.deepStrictEqual(decorated, [
    "pub fn open(u64) -> Self",
    "pub(crate) async fn flush(&mut self) -> u64",
    "pub(super) fn compact(&mut self) -> usize",
    "pub(in crate::storage) const fn seal(&self) -> bool",
    "fn internal_check(&self) -> bool",
    "#[cfg(test)] pub fn reset_for_test(&mut self)",
    "pub fn largest_charge(&self) -> usize",
  ]);

  // Synthetic members without `declLine` stay verbatim and still deduplicate.
  const synthetic = mod.decorateRustSameFileMethods(
    ["fn largest_charge(self) -> usize", "  fn largest_charge(self) -> usize  ", "fn reset(&mut self)"],
    [
      { name: "largest_charge", kind: "method", signature: "fn largest_charge(self) -> usize" },
      { name: "largest_charge", kind: "method", signature: "  fn largest_charge(self) -> usize  " },
      { name: "reset", kind: "method", signature: "fn reset(&mut self)" },
    ],
    undefined,
  );
  assert.deepStrictEqual(synthetic, ["fn largest_charge(self) -> usize", "fn reset(&mut self)"]);
});

test("isRustInherentImplForType & extractRustInherentImplMethodsForType: distinguishes inherent impls from trait impls and unrelated types, preserving visibility and #[cfg]", () => {
  const headerCases = [
    { header: "impl MetablockSize", typeName: "MetablockSize", want: true },
    { header: "impl crate::types::MetablockSize", typeName: "MetablockSize", want: true },
    { header: "impl<T> RingBuf<T>", typeName: "RingBuf", want: true },
    { header: "impl<T: Clone> crate::types::RingBuf<T> where T: Send", typeName: "RingBuf", want: true },
    { header: "unsafe impl MetablockSize", typeName: "MetablockSize", want: true },
    { header: "impl fmt::Display for MetablockSize", typeName: "MetablockSize", want: false },
    { header: "impl<T> From<T> for RingBuf<T>", typeName: "RingBuf", want: false },
    { header: "impl OtherGridType", typeName: "MetablockSize", want: false },
    { header: "impl Wrapper<MetablockSize>", typeName: "MetablockSize", want: false },
  ];
  for (const row of headerCases) {
    assert.strictEqual(
      mod.isRustInherentImplForType(row.header, row.typeName),
      row.want,
      `header=${row.header} type=${row.typeName}`,
    );
  }

  const gridRs = [
    "use std::fmt;",
    "impl MetablockSize {",
    "    pub fn new(bytes: usize) -> Self { Self { bytes } }",
    "    pub(crate) fn align_up(&self, offset: usize) -> usize { offset }",
    "    fn private_helper(&self) -> usize { self.bytes }",
    "    #[cfg(test)]",
    "    pub fn test_default() -> Self { Self { bytes: 4096 } }",
    "}",
    "impl fmt::Display for MetablockSize {",
    "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { Ok(()) }",
    "}",
    "impl OtherGridType {",
    "    pub fn unrelated(&self) -> usize { 0 }",
    "}",
    "#[cfg(test)]",
    "mod extra_tests {",
    "    impl super::MetablockSize {",
    "        pub fn from_test_mod() -> Self { Self { bytes: 64 } }",
    "    }",
    "}",
  ].join("\n");

  const all = mod.extractRustInherentImplMethodsForType(gridRs, "MetablockSize");
  assert.deepStrictEqual(all, [
    "pub fn new(bytes: usize) -> Self",
    "pub(crate) fn align_up(&self, offset: usize) -> usize",
    "fn private_helper(&self) -> usize",
    "#[cfg(test)] pub fn test_default() -> Self",
    "#[cfg(test)] pub fn from_test_mod() -> Self",
  ]);

  // Filtering via `matchLines0` admits only the referenced impl block (line 1).
  const onlyFirst = mod.extractRustInherentImplMethodsForType(gridRs, "MetablockSize", new Set([1]));
  assert.strictEqual(onlyFirst.length, 4);
  assert.strictEqual(onlyFirst.some((m) => m.includes("from_test_mod")), false);
});

test("shapeWithExtractor: Rust cross-module inherent impls merge same-crate sibling files, reject other Cargo crates, and avoid orphan // in headers under tight budget", async () => {
  const dir = mkTmp("c80-v88-p2-rust-xmod-");
  writeFiles(dir, {
    "crate_a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\nedition = "2021"\n',
    "crate_a/src/types.rs": "pub struct Grid { pub size: usize }\n",
    "crate_a/src/ops.rs": "impl Grid {\n    pub fn span(&self) -> usize { self.size }\n}\n",
    "crate_b/Cargo.toml": '[package]\nname = "crate_b"\nversion = "0.1.0"\nedition = "2021"\n',
    "crate_b/src/other.rs": "impl Grid {\n    pub fn cross_crate_leak(&self) -> usize { 0 }\n}\n",
  });

  const typesRs = path.join(dir, "crate_a/src/types.rs");
  const opsRs = path.join(dir, "crate_a/src/ops.rs");
  const otherRs = path.join(dir, "crate_b/src/other.rs");
  const typesUri = pathToFileURL(typesRs).href;

  const fakeEx = {
    async completeMembers() { return []; },
    async hoverSurface() {
      return { signature: "pub struct Grid {\n    pub size: usize,\n}", kind: "struct" };
    },
    async example() { return undefined; },
    async definition() {
      return { uri: typesUri, range: { startLine: 0, startCharacter: 11, endLine: 0, endCharacter: 15 } };
    },
    async qualifyImport() { return undefined; },
    async membersOfType() {
      return [{ name: "size", kind: "field" }];
    },
    async references() {
      return [
        { uri: pathToFileURL(opsRs).href, line: 0, character: 5, endLine: 0, endCharacter: 9 },
        { uri: pathToFileURL(otherRs).href, line: 0, character: 5, endLine: 0, endCharacter: 9 },
      ];
    },
  };

  const out = await mod.shapeWithExtractor(
    fakeEx,
    "rust",
    { typeName: "Grid", budget: 500, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri: typesUri, line: 0, character: 11 } }),
  );
  assert.strictEqual(out.status, "ok");
  assert.ok(out.shape.block.includes("// in crate_a/src/ops.rs"));
  assert.ok(out.shape.block.includes("pub fn span(&self) -> usize"));
  assert.strictEqual(out.shape.block.includes("cross_crate_leak"), false, "must reject other Cargo crate");

  // Tight budget that fits `pub struct Grid { pub size: usize }` + `// in crate_a/src/ops.rs`
  // but NOT the method line underneath must NOT emit an orphan `// in ...` comment.
  const tight = await mod.shapeWithExtractor(
    fakeEx,
    "rust",
    { typeName: "Grid", budget: 25, projectRoot: dir },
    async () => ({ status: "ok", cursor: { uri: typesUri, line: 0, character: 11 } }),
  );
  assert.strictEqual(tight.status, "ok");
  if (tight.shape.block.includes("// in crate_a/src/ops.rs")) {
    assert.ok(tight.shape.block.includes("pub fn span"), "must not emit orphan // in comment");
  }
});

// ===========================================================================
// 5. Multi-Line Verbatim Windows & `c80 body --budget`
// ===========================================================================

test("computeMultilineExtendedEnd0 & collectVerbatimWindows: auto-extends unclosed ( and {, caps at +8 and EOF, respects strings/comments/lifetimes, keeps single-line exact", () => {
  assert.strictEqual(mod.MAX_MULTILINE_EXTEND, 8);

  // 1. Strings, comments, raw strings, and Rust lifetimes do NOT falsely balance or unbalance.
  const trickyRs = [
    "fn probe<'a>(s: &'a str) {",
    '    let x = call_with_tricky( // ) fake close in comment',
    '        ")", /* ) fake close in nested /* ) */ block comment */',
    "        ')',",
    '        r#")"# ,',
    "        s,",
    "    );",
    "    let single = ok('(', \")\", r#\"(\"#);",
    "    let chained = prev",
    "        ).next_call(",
    "            1,",
    "            2,",
    "        );",
    "}",
  ];
  // Line 1 opens `(`, skips all fake `)` on lines 1-4, closes on line 6.
  assert.strictEqual(mod.computeMultilineExtendedEnd0(trickyRs, 1, 2, "probe.rs"), 6);
  // Line 7 is balanced despite `(` inside char/string/raw-string -> unchanged at baseEnd0=8.
  assert.strictEqual(mod.computeMultilineExtendedEnd0(trickyRs, 7, 8, "probe.rs"), 8);
  // Line 9 has leading `)` then opens `(` -> closes on line 12.
  assert.strictEqual(mod.computeMultilineExtendedEnd0(trickyRs, 9, 10, "probe.rs"), 12);

  // 2. Python comments & triple-quoted strings ignored cleanly.
  const pyLines = [
    "res = invoke( # )",
    '    """)"""',
    "    1,",
    "    2,",
    ")",
    "after = 1",
  ];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(pyLines, 0, 1, "app.py"), 4);

  // 3. Combined `(` and `{` waits until BOTH close, capped at `baseEnd0 + 8` and EOF.
  const comboTs = [
    "const v = submit({",
    "  a: 1,",
    "  b: 2,",
    "  c: 3,",
    "  d: 4,",
    "});",
    "const next = 0;",
  ];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(comboTs, 0, 1, "app.ts"), 5);

  const hugeLines = ["call(", ...Array.from({ length: 20 }, (_, i) => `  arg${i},`), ");"];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(hugeLines, 0, 2, "app.ts"), 2 + 8);
  const shortEof = ["call(", "  a,", "  b,"];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(shortEof, 0, 1, "app.ts"), 2);

  // 4. Verbatim indentation & maxChars whole-window dropping preserved.
  const tabbed = [
    "\t// before",
    "\tlet a = run(",
    "\t\t1,",
    "\t\t2,",
    "\t\t3,",
    "\t);",
    "\t// sep1",
    "\t// sep2",
    "\tlet b = run(",
    "\t\t4,",
    "\t\t5,",
    "\t);",
  ];
  const res = mod.collectVerbatimWindows(
    [
      { file: "t.rs", line: 1 },
      { file: "t.rs", line: 8 },
    ],
    {
      linesBefore: 1,
      linesAfter: 1,
      maxWindows: 10,
      maxChars: tabbed.slice(0, 6).join("\n").length + 2,
      readLines: () => tabbed,
    },
  );
  assert.strictEqual(res.truncated, true);
  assert.strictEqual(res.windows.length, 1);
  assert.strictEqual(res.windows[0].startLine, 1);
  assert.strictEqual(res.windows[0].endLine, 6);
  assert.strictEqual(res.windows[0].text, tabbed.slice(0, 6).join("\n"));
});

test("callersWithExtractor: suppresses redundant same-file import lines in --usages while preserving import-only files", async () => {
  const dir = mkTmp("c80-v88-p2-usages-imp-");
  writeFiles(dir, {
    "src/def.rs": "pub fn target(x: usize) -> usize { x }\n",
    "src/caller.rs": [
      "use crate::def::target;",
      "",
      "pub fn go() -> usize {",
      "    // before 1",
      "    // before 2",
      "    target(",
      "        1",
      "    )",
      "}",
    ].join("\n"),
    "src/reexport_only.rs": "pub use crate::def::target;\n",
  });
  const defRs = path.join(dir, "src/def.rs");
  const callerRs = path.join(dir, "src/caller.rs");
  const reexpRs = path.join(dir, "src/reexport_only.rs");

  const fakeEx = {
    async documentSymbols(uri) {
      if (uri === pathToFileURL(defRs).href) {
        return [docSym("target", 12, 0, 0, { selLine: 0, selChar: 7 })];
      }
      return [];
    },
    supportsCallHierarchy() { return true; },
    async prepareCallHierarchy() { return []; },
    async incomingCalls() { return []; },
    async references() {
      return [
        { uri: pathToFileURL(callerRs).href, line: 0, character: 16, endLine: 0, endCharacter: 22 },
        { uri: pathToFileURL(callerRs).href, line: 5, character: 4, endLine: 5, endCharacter: 10 },
        { uri: pathToFileURL(reexpRs).href, line: 0, character: 20, endLine: 0, endCharacter: 26 },
      ];
    },
  };

  const out = await mod.callersWithExtractor(fakeEx, {
    file: defRs,
    languageId: "rust",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: true,
    context: 2,
    reach: false,
    noTests: false,
    maxCallers: 10,
  });
  assert.strictEqual(out.status, "ok");
  const callerWins = out.result.usages.filter((u) => u.file === callerRs);
  assert.strictEqual(callerWins.length, 1);
  assert.strictEqual(callerWins[0].startLine, 4, "import at line 1 must not merge into call window starting at line 4");
  assert.strictEqual(callerWins[0].endLine, 8);
  // Import-only file is still preserved as fallback.
  assert.strictEqual(out.result.usages.some((u) => u.file === reexpRs), true);
});

test("applyBodyBudget, applyBatchBodyBudget & buildBatchBodyOutcome: shell-safe 2200 default, unlimited 0, single truncation, batch trailing drops, first-symbol cap, and variant truncation", () => {
  assert.strictEqual(mod.DEFAULT_BODY_BUDGET, 2200);

  const makeResult = (symbol, lineCount) => {
    const lines = Array.from({ length: lineCount }, (_, i) => `  line_${symbol}_${String(i + 1).padStart(2, "0")} = ${i};`);
    return {
      symbol,
      kind: "function",
      file: "/ws/src/mod.ts",
      languageId: "typescript",
      startLine: 10,
      endLine: 10 + lineCount - 1,
      symbolStartLine: 11,
      symbolEndLine: 10 + lineCount - 1,
      defLine: 11,
      totalSymbolLines: lineCount,
      truncated: false,
      body: lines.join("\n"),
    };
  };

  const bigA = makeResult("bigA", 30);
  // budget 0 -> untouched reference.
  assert.strictEqual(mod.applyBodyBudget(bigA, 0), bigA);

  // Tight single budget -> truncates cleanly on line boundary with `truncated: true` & clamped `symbolEndLine`.
  const cappedSingle = mod.applyBodyBudget(bigA, 40); // 160 chars
  assert.strictEqual(cappedSingle.truncated, true);
  assert.ok(cappedSingle.body.length > 0 && cappedSingle.body.length <= 160);
  assert.strictEqual(cappedSingle.endLine, 10 + cappedSingle.body.split("\n").length - 1);
  assert.strictEqual(cappedSingle.symbolEndLine, cappedSingle.endLine);

  // Batch: smallA + smallB fit whole, bigC dropped whole with omittedCount=1.
  const smallA = makeResult("smallA", 4);
  const smallB = makeResult("smallB", 4);
  const bigC = makeResult("bigC", 30);
  const batchDrop = mod.applyBatchBodyBudget(
    [
      { target: "a", ok: true, result: smallA },
      { target: "b", ok: true, result: smallB },
      { target: "c", ok: true, result: bigC },
    ],
    Math.ceil((smallA.body.length + smallB.body.length + 12) / 4),
  );
  assert.strictEqual(batchDrop.truncated, true);
  assert.strictEqual(batchDrop.omittedCount, 1);
  assert.strictEqual(batchDrop.items.length, 2);
  assert.strictEqual(batchDrop.items[0].result.truncated, false);
  assert.strictEqual(batchDrop.items[1].result.truncated, false);

  // Batch outcome builder emits omitted footer in text and metadata in JSON ONLY when truncated.
  const outcome = mod.buildBatchBodyOutcome({
    items: batchDrop.items,
    workspaceRoot: "/ws",
    started: Date.now(),
    truncated: batchDrop.truncated,
    omittedCount: batchDrop.omittedCount,
  });
  assert.strictEqual(outcome.exitCode, 0);
  assert.strictEqual(outcome.envelope.result.truncated, true);
  assert.strictEqual(outcome.envelope.result.omittedCount, 1);
  assert.ok(outcome.text.includes("(+1 more target omitted by --budget; split batch into fewer targets or narrow with --max-lines 80)"));

  const unbudgetedOutcome = mod.buildBatchBodyOutcome({
    items: [{ target: "a", ok: true, result: smallA }],
    workspaceRoot: "/ws",
    started: Date.now(),
  });
  assert.strictEqual(unbudgetedOutcome.envelope.result.truncated, undefined);
  assert.strictEqual(unbudgetedOutcome.envelope.result.omittedCount, undefined);

  // Multi-variant `#[cfg]` body truncates cleanly across variants.
  const multiVariant = {
    ...bigA,
    variants: [
      {
        cfg: '#[cfg(feature = "a")]',
        startLine: 1,
        endLine: 20,
        defLine: 2,
        totalSymbolLines: 20,
        truncated: false,
        body: Array.from({ length: 20 }, (_, i) => `fn v1_${i}()`).join("\n"),
      },
      {
        cfg: '#[cfg(not(feature = "a"))]',
        startLine: 30,
        endLine: 49,
        defLine: 31,
        totalSymbolLines: 20,
        truncated: false,
        body: Array.from({ length: 20 }, (_, i) => `fn v2_${i}()`).join("\n"),
      },
    ],
  };
  const cappedVar = mod.applyBodyBudget(multiVariant, 25); // 100 chars
  assert.strictEqual(cappedVar.truncated, true);
  assert.strictEqual(cappedVar.variants.length, 1);
  assert.strictEqual(cappedVar.variants[0].truncated, true);
  assert.ok(cappedVar.variants[0].body.length <= 100);
});

// ===========================================================================
// 6. White-Box Regressions for Loop 1 Adversarial Fixes (P2-F1 .. P2-F12)
// ===========================================================================

test("P2-F1 regression: skipTsRegexLiteral and extractPublicReexports handle regex literals, escapes, char classes, templates, and division", () => {
  // Pure regex literal lexer edge cases.
  assert.strictEqual(mod.skipTsRegexLiteral("/[{]/;", 0), 5);
  assert.strictEqual(mod.skipTsRegexLiteral("/a\\/b[c/d]/gim;", 0), 14);
  assert.strictEqual(mod.skipTsRegexLiteral("// comment", 0), -1);
  assert.strictEqual(mod.skipTsRegexLiteral("/* block */", 0), -1);
  assert.strictEqual(mod.skipTsRegexLiteral("/unterminated\n/", 0), -1);
  assert.strictEqual(mod.skipTsRegexLiteral("/unterminated", 0), -1);
  assert.ok(mod.TS_REGEX_PREFIX_KEYWORDS.has("return") && mod.TS_REGEX_PREFIX_KEYWORDS.has("default"));

  // Regex containing `{` must not corrupt braceDepth; regex containing export-from must not fabricate reexport.
  const regexBarrel = [
    "export const OPEN_BRACE = /[{]/;",
    "export const DIV_CHECK = 10 / 2 + 20 / 4;",
    "export const TMPL = `a ${/}/} b`;",
    'export { Alpha } from "./a";',
  ];
  const realEntries = mod.extractPublicReexports(regexBarrel, "typescript");
  assert.strictEqual(realEntries.length, 1);
  assert.ok(realEntries[0].signature.includes("Alpha"));

  const fakeRegex = [
    "export const PATTERN =",
    '  /export { Fake } from "fake"/;',
    'export default /export * from "also-fake"/g;',
  ];
  assert.strictEqual(mod.extractPublicReexports(fakeRegex, "typescript").length, 0);
});

test("P2-F2 regression: outlineWithExtractor preserves same-line TS re-exports and Rust pub mod + pub use on one line", async () => {
  const dir = mkTmp("c80-v88-p2-f2-");
  const tsFile = path.join(dir, "sameline.ts");
  fs.writeFileSync(tsFile, 'export { Alpha } from "./a"; export { Gamma } from "./b";\n', "utf8");
  const tsOut = await mod.outlineWithExtractor(
    { async documentSymbols() { return []; } },
    { file: tsFile, languageId: "typescript", exportedOnly: false, depth: 0, budget: 0 },
  );
  assert.strictEqual(tsOut.status, "ok");
  const tsReexports = tsOut.result.symbols.filter((s) => s.kind === "reexport");
  assert.strictEqual(tsReexports.length, 2);
  assert.ok(tsReexports[0].signature.includes("Alpha"));
  assert.ok(tsReexports[1].signature.includes("Gamma"));

  const rsFile = path.join(dir, "lib.rs");
  fs.writeFileSync(rsFile, "pub mod inner; pub use inner::Orig;\n", "utf8");
  const rsOut = await mod.outlineWithExtractor(
    { async documentSymbols() { return [docSym("inner", 2, 0, 0, { startChar: 0, endChar: 14, selChar: 8 })]; } },
    { file: rsFile, languageId: "rust", exportedOnly: false, depth: 0, budget: 0 },
  );
  assert.strictEqual(rsOut.status, "ok");
  assert.ok(rsOut.result.symbols.some((s) => s.kind === "module" && s.name === "inner"));
  assert.ok(rsOut.result.symbols.some((s) => s.kind === "reexport" && s.signature.includes("inner::Orig")));
});

test("P2-F3 regression: bodyWithExtractor does not hijack a same-line declaration sharing a line with an import", async () => {
  const dir = mkTmp("c80-v88-p2-f3-");
  const mixedTs = path.join(dir, "mixed.ts");
  const line = 'import { Alpha } from "./a"; export function useAlpha(): number { return Alpha; }\n';
  fs.writeFileSync(mixedTs, line, "utf8");

  const spans = mod.extractFileImportStatements(line, "typescript");
  assert.strictEqual(spans.length, 1);
  assert.strictEqual(spans[0].startCol0, 0);
  assert.strictEqual(spans[0].endCol0, line.indexOf(";"));

  const fakeEx = {
    async documentSymbols() {
      const fnStart = line.indexOf("export function");
      const nameStart = line.indexOf("useAlpha");
      return [
        docSym("useAlpha", 12, 0, 0, { startChar: fnStart, endChar: line.length - 1, selLine: 0, selChar: nameStart }),
      ];
    },
  };
  const out = await mod.bodyWithExtractor(fakeEx, {
    file: mixedTs,
    languageId: "typescript",
    target: { kind: "line", line: 1 },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.kind, "function");
  assert.strictEqual(out.result.symbol, "useAlpha");
});

test("P2-F4 regression: Rust pub use re-export preserves all multi-arm #[cfg] variants via bySym-first resolution", async () => {
  const dir = mkTmp("c80-v88-p2-f4-");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "f4w"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/inner.rs": [
      "#[cfg(unix)]",
      "pub fn platform_op() -> u32 { 1 }",
      "#[cfg(not(unix))]",
      "pub fn platform_op() -> u32 { 2 }",
    ].join("\n") + "\n",
    "src/barrel.rs": "pub use crate::inner::platform_op;\n",
  });
  const innerRs = path.join(dir, "src/inner.rs");
  const barrelRs = path.join(dir, "src/barrel.rs");
  const innerUri = pathToFileURL(innerRs).href;
  const barrelUri = pathToFileURL(barrelRs).href;

  const fakeEx = {
    async documentSymbols(uri) {
      if (uri === innerUri) {
        return [
          docSym("platform_op", 12, 1, 1, { selLine: 1, selChar: 7 }),
          docSym("platform_op", 12, 3, 3, { selLine: 3, selChar: 7 }),
        ];
      }
      return [];
    },
    async definition(cursor) {
      if (cursor.uri === barrelUri && cursor.line === 0) {
        return {
          uri: innerUri,
          range: { startLine: 1, startCharacter: 7, endLine: 1, endCharacter: 18 },
        };
      }
      return undefined;
    },
  };

  const out = await mod.bodyWithExtractor(fakeEx, {
    file: barrelRs,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "platform_op" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.variants?.length, 2);
  assert.deepStrictEqual(out.result.reexportedFrom, { file: barrelRs, line: 1 });
});

test("P2-F5 regression: resolveRustSiblingModuleFiles resolves super:: from non-mod.rs files and Rust 2018 parent modules", async () => {
  const dir = mkTmp("c80-v88-p2-f5-");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "f5w"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/shard.rs": "pub const PARENT_VAL: u64 = 99;\n",
    "src/shard/sibling.rs": "pub const EXTRA_VAL: u64 = 777;\n",
    "src/shard/barrel.rs": [
      "pub use super::sibling::EXTRA_VAL;",
      "pub use super::PARENT_VAL;",
    ].join("\n") + "\n",
  });
  const shardRs = path.join(dir, "src/shard.rs");
  const siblingRs = path.join(dir, "src/shard/sibling.rs");
  const barrelRs = path.join(dir, "src/shard/barrel.rs");

  const fakeEx = {
    async documentSymbols(uri) {
      if (uri === pathToFileURL(siblingRs).href) {
        return [docSym("EXTRA_VAL", 14, 0, 0, { selLine: 0, selChar: 10 })];
      }
      if (uri === pathToFileURL(shardRs).href) {
        return [docSym("PARENT_VAL", 14, 0, 0, { selLine: 0, selChar: 10 })];
      }
      return [];
    },
    async definition() {
      return undefined;
    },
  };

  const sib = await mod.bodyWithExtractor(fakeEx, {
    file: barrelRs,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "EXTRA_VAL" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(sib.status, "ok");
  assert.strictEqual(sib.result.file, siblingRs);
  assert.ok(sib.result.body.includes("EXTRA_VAL: u64 = 777"));

  const par = await mod.bodyWithExtractor(fakeEx, {
    file: barrelRs,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "PARENT_VAL" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(par.status, "ok");
  assert.strictEqual(par.result.file, shardRs);
  assert.ok(par.result.body.includes("PARENT_VAL: u64 = 99"));
});

test("P2-F6 regression: findRustMacroDeclaredSymbols handles Rust 2018+ leading :: absolute macro paths", () => {
  const lines = [
    "/// Sequence generated via absolute crate macro path.",
    "::dep_macros::mk_seq!(RootPathSeq, u64);",
    "::mk_single!(SingleSegSeq, u32);",
    "pub fn f() {",
    "    ::dep_macros::mk_seq!(InsideFnSeq, u64);",
    "}",
  ];
  const m1 = mod.findRustMacroDeclaredSymbols(lines, "RootPathSeq", []);
  assert.strictEqual(m1.length, 1);
  assert.strictEqual(m1[0].macroName, "mk_seq");
  assert.strictEqual(m1[0].startLine0, 1);
  assert.strictEqual(m1[0].endLine0, 1);

  const m2 = mod.findRustMacroDeclaredSymbols(lines, "SingleSegSeq", []);
  assert.strictEqual(m2.length, 1);
  assert.strictEqual(m2[0].macroName, "mk_single");

  assert.strictEqual(mod.findRustMacroDeclaredSymbols(lines, "InsideFnSeq", []).length, 0);
});

test("P2-F7 regression: buildBatchShapeOutcome enforces < 10,240B default batch cap fairly and leaves explicit --budget untouched", () => {
  const mkItem = (idx) => {
    const name = `StorageRecordDescriptor_${String(idx).padStart(2, "0")}`;
    const fields = Array.from({ length: 20 }, (_, f) => `  readonly field_descriptor_${f}: string;`).join("\n");
    return {
      typeName: name,
      status: "ok",
      shape: {
        typeName: name,
        languageId: "typescript",
        definedIn: `/ws/src/packages/storage-engine/sequencer/records/storage_record_descriptor_${idx}.ts`,
        definedLine: 1,
        importLine: `import type { ${name} } from "./packages/storage-engine/sequencer/records/storage_record_descriptor_${idx}";`,
        defs: [],
        block: `export interface ${name} {\n${fields}\n}`,
        dropped: [],
        droppedBy: [],
      },
    };
  };
  const rawItems = Array.from({ length: 18 }, (_, i) => mkItem(i + 1));

  // Default omitted --budget (`budgetSpecified: false`): capped <= 10,000B (< 10,240B), fair, deterministic.
  const capped = mod.buildBatchShapeOutcome({
    rawItems,
    languageId: "typescript",
    projectRoot: "/ws",
    workspaceRoot: "/ws",
    started: Date.now(),
    budgetSpecified: false,
  });
  assert.strictEqual(capped.exitCode, 0);
  const cappedBytes = Buffer.byteLength(capped.text, "utf8");
  assert.ok(cappedBytes <= 10_000 && cappedBytes < 10_240, `expected <= 10,000B, got ${cappedBytes}B`);
  assert.strictEqual(capped.envelope.result.results.length, 18);
  assert.ok(capped.text.includes("// ... truncated by batch budget"));

  // Explicit --budget (`budgetSpecified: true`): safety cap does NOT run.
  const explicit = mod.buildBatchShapeOutcome({
    rawItems,
    languageId: "typescript",
    projectRoot: "/ws",
    workspaceRoot: "/ws",
    started: Date.now(),
    budgetSpecified: true,
  });
  assert.ok(Buffer.byteLength(explicit.text, "utf8") > 10_240);
});

test("P2-F8 regression: areComplementaryRustCfgs & method dedupe preserve non-complementary #[cfg(feature)] arms", () => {
  assert.strictEqual(mod.areComplementaryRustCfgs("", '#[cfg(feature = "a")]'), true);
  assert.strictEqual(mod.areComplementaryRustCfgs('#[cfg(unix)]', "#[cfg(not(unix))]"), true);
  assert.strictEqual(
    mod.areComplementaryRustCfgs('#[cfg(feature="a")]', '#[cfg( not( feature = "a" ) )]'),
    true,
  );
  assert.strictEqual(
    mod.areComplementaryRustCfgs('#[cfg(feature = "feat_a")]', '#[cfg(feature = "feat_b")]'),
    false,
  );
  assert.strictEqual(
    mod.areComplementaryRustCfgs('#[cfg(test)] #[cfg(unix)]', '#[cfg(test)] #[cfg(not(unix))]'),
    false,
  );

  const gridRs = [
    "impl Ledger {",
    '    #[cfg(feature = "feat_a")]',
    "    pub fn gated_probe(&self) -> u64 { 1 }",
    '    #[cfg(feature = "feat_b")]',
    "    pub fn gated_probe(&self) -> u64 { 2 }",
    "}",
  ].join("\n");
  const methods = mod.extractRustInherentImplMethodsForType(gridRs, "Ledger");
  assert.deepStrictEqual(methods, [
    '#[cfg(feature = "feat_a")] pub fn gated_probe(&self) -> u64',
    '#[cfg(feature = "feat_b")] pub fn gated_probe(&self) -> u64',
  ]);
});

test("P2-F9 regression: findRustInherentImplSelfTypeSpan rejects where-clause and type-arg references on decoy structs", () => {
  const header = "impl /* c */ crate::types::RingBuf<T> where crate::inner::RingBuf<u8>: Send";
  const span = mod.findRustInherentImplSelfTypeSpan(header, "RingBuf");
  assert.ok(span !== undefined);
  assert.strictEqual(header.slice(span.startOffset, span.endOffset), "crate::types::RingBuf");
  assert.strictEqual(mod.findRustInherentImplSelfTypeSpan("impl Display for RingBuf", "RingBuf"), undefined);

  const decoySrc = [
    "pub struct RealTarget { pub local_only: bool }",
    "impl RealTarget",
    "where",
    "    crate::inner::RealTarget: Send,",
    "{",
    "    pub fn wrong_struct_method(&self) -> bool { self.local_only }",
    "}",
    "impl RealTarget where crate::inner::RealTarget: Sync {",
    "    pub fn same_line_where_decoy(&self) -> bool { true }",
    "}",
  ].join("\n");

  // Cursor on `where` clause (line 3, col 18) and same-line `where` clause (line 7, col 36) MUST NOT match!
  const cursors = [
    { line: 3, character: 18 },
    { line: 7, character: 36 },
  ];
  assert.deepStrictEqual(mod.extractRustInherentImplMethodsForType(decoySrc, "RealTarget", undefined, cursors), []);
  // Line-only match on line 3 (`where` clause) must also NOT match self-type on line 1.
  assert.deepStrictEqual(mod.extractRustInherentImplMethodsForType(decoySrc, "RealTarget", new Set([3])), []);
  // Cursor strictly on self-type `RealTarget` (line 1, col 5) DOES match.
  assert.deepStrictEqual(
    mod.extractRustInherentImplMethodsForType(decoySrc, "RealTarget", undefined, [{ line: 1, character: 5 }]),
    ["pub fn wrong_struct_method(&self) -> bool"],
  );
});

test("P2-F10 regression: isImportLine is language- and syntax-aware and never suppresses from: or use( call sites", () => {
  assert.strictEqual(mod.isImportLine("from: computeVal(),", "typescript"), false);
  assert.strictEqual(mod.isImportLine("use(computeVal());", "typescript"), false);
  assert.strictEqual(mod.isImportLine('import("./dyn")', "typescript"), false);
  assert.strictEqual(mod.isImportLine("import.meta.url", "typescript"), false);
  assert.strictEqual(mod.isImportLine('import { computeVal } from "./callee";', "typescript"), true);
  assert.strictEqual(mod.isImportLine('import"./side";', "typescript"), true);

  assert.strictEqual(mod.isImportLine("from: compute_num(),", "rust"), false);
  assert.strictEqual(mod.isImportLine("use(compute_num());", "rust"), false);
  assert.strictEqual(mod.isImportLine("use crate::def::target;", "rust"), true);
  assert.strictEqual(mod.isImportLine("use::dep::target;", "rust"), true);
  assert.strictEqual(mod.isImportLine("extern crate alloc;", "rust"), true);

  assert.strictEqual(mod.isImportLine("from .pkg import f", "python"), true);
  assert.strictEqual(mod.isImportLine("import os", "python"), true);
  assert.strictEqual(mod.isImportLine("from_x = 1", "python"), false);

  assert.strictEqual(mod.isImportLine('import "fmt"', "go"), true);
  assert.strictEqual(mod.isImportLine("import (", "go"), true);
  assert.strictEqual(mod.isImportLine("from: val,", "go"), false);
});

test("P2-F11 regression: computeMultilineExtendedEnd0 respects Rust multi-line strings, TS nested templates, and TS regex literals", () => {
  const rsMultiStr = [
    "    multi_str_target(",
    '        "line1',
    '        ) still inside string",',
    "        10,",
    "        20,",
    "    )",
  ];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(rsMultiStr, 0, 0, "lib.rs"), 5);

  const tsNestedTmpl = [
    "  return fmtCall(",
    "    `prefix ${wrap(`)`)} suffix`,",
    "    10,",
    "    20,",
    "  );",
  ];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(tsNestedTmpl, 0, 0, "callers.ts"), 4);

  const tsRegexMulti = ["  return rxCall(", "    /[)]/,", "    10,", "    20,", "  );"];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(tsRegexMulti, 0, 0, "callers.ts"), 4);

  const tsRegexSingle = ["  const ok = rxCall(/[(]/, 1, 2, 3);", "  const a = 1;", "  const b = 2;"];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(tsRegexSingle, 0, 0, "callers.ts"), 0);

  const tsDiv = ["  const x = calc(a / b, c / d);", "  const after = 1;"];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(tsDiv, 0, 0, "callers.ts"), 0);
});

test("P2-F12 regression: applyBodyBudget, applyBatchBodyBudget, and formatBodyText account for imports, rendered overhead, and #[cfg] variant honesty", () => {
  const bigImports = Array.from({ length: 30 }, (_, i) => `import { IMP_${i} } from "./imp_${i}";`).join("\n");
  const withImp = {
    symbol: "tiny",
    kind: "function",
    file: "/ws/src/big_imports.ts",
    languageId: "typescript",
    startLine: 31,
    endLine: 33,
    defLine: 31,
    totalSymbolLines: 3,
    truncated: false,
    body: "export function tiny(): number {\n  return IMP_0 + IMP_1;\n}",
    imports: { startLine: 1, endLine: 30, text: bigImports },
  };

  // Tight --budget 40 (160B) omits imports, marks truncatedBy="budget", and stays compact.
  const cappedImp = mod.applyBodyBudget(withImp, 40, { headerPath: "src/big_imports.ts" });
  assert.strictEqual(cappedImp.truncated, true);
  assert.strictEqual(cappedImp.truncatedBy, "budget");
  assert.strictEqual(cappedImp.imports, undefined);
  const renderedImp = mod.formatBodyText(cappedImp, "/ws");
  assert.ok(Buffer.byteLength(renderedImp, "utf8") <= 400);
  assert.strictEqual(renderedImp.includes("--max-lines 0"), false);
  assert.ok(renderedImp.includes("imports omitted by --budget"), renderedImp);
  assert.strictEqual(renderedImp.includes("--budget 0"), false, renderedImp);

  // Moderate --budget 80 (320B) keeps partial imports with `imports.truncated === true`.
  const partialImp = mod.applyBodyBudget(withImp, 80, { headerPath: "src/big_imports.ts" });
  assert.strictEqual(partialImp.truncated, true);
  assert.strictEqual(partialImp.truncatedBy, "budget");
  assert.ok(partialImp.imports !== undefined && partialImp.imports.truncated === true);
  assert.ok(partialImp.imports.endLine < 30);

  // Batch measurement opts account for rendered headers, line numbers, and separators.
  const mkShort = (n) => ({
    target: `src/short.ts::f${n}`,
    ok: true,
    result: {
      symbol: `f${n}`,
      kind: "function",
      file: "/ws/src/short.ts",
      languageId: "typescript",
      startLine: (n - 1) * 7 + 1,
      endLine: n * 7,
      defLine: (n - 1) * 7 + 1,
      totalSymbolLines: 7,
      truncated: false,
      body: `export function f${n}() {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  const d = 4;\n  return a + b + c + d;\n}`,
    },
  });
  const shortItems = [1, 2, 3, 4].map(mkShort);
  const batchCapped = mod.applyBatchBodyBudget(shortItems, 120, {
    measureItemChars: (it) => Buffer.byteLength(mod.formatBodyText(it.result, "/ws"), "utf8"),
    separatorChars: 5,
    footerReserveChars: 64,
  });
  const batchOutcome = mod.buildBatchBodyOutcome({
    items: batchCapped.items,
    workspaceRoot: "/ws",
    started: Date.now(),
    truncated: batchCapped.truncated,
    omittedCount: batchCapped.omittedCount,
  });
  assert.ok(
    Buffer.byteLength(batchOutcome.text, "utf8") <= 560,
    `expected batch output <= 560B, got ${Buffer.byteLength(batchOutcome.text, "utf8")}B`,
  );

  // Multi-arm Rust #[cfg] trimmed down to 1 variant preserves variant header, omitted note, and --budget 0 footer.
  const multiArm = {
    symbol: "multi_arm",
    kind: "function",
    file: "/ws/src/lib.rs",
    languageId: "rust",
    startLine: 1,
    endLine: 8,
    defLine: 2,
    totalSymbolLines: 15,
    truncated: false,
    body: '#[cfg(unix)]\npub fn multi_arm() -> &str {\n    let a = "11111111111111111111111111111111111111111111111111";\n    a\n}',
    variants: [
      {
        cfg: "#[cfg(unix)]",
        startLine: 1,
        endLine: 8,
        defLine: 2,
        totalSymbolLines: 8,
        truncated: false,
        body: '#[cfg(unix)]\npub fn multi_arm() -> &str {\n    let a = "11111111111111111111111111111111111111111111111111";\n    a\n}',
      },
      {
        cfg: "#[cfg(not(unix))]",
        startLine: 9,
        endLine: 15,
        defLine: 10,
        totalSymbolLines: 7,
        truncated: false,
        body: '#[cfg(not(unix))]\npub fn multi_arm() -> &str {\n    let x = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";\n    x\n}',
      },
    ],
  };
  const cappedArm = mod.applyBodyBudget(multiArm, 40, { headerPath: "src/lib.rs" });
  assert.strictEqual(cappedArm.truncated, true);
  assert.strictEqual(cappedArm.truncatedBy, "budget");
  assert.strictEqual(cappedArm.totalVariants, 2);
  assert.strictEqual(cappedArm.variants.length, 1);
  const renderedArm = mod.formatBodyText(cappedArm, "/ws");
  assert.ok(renderedArm.includes("2 #[cfg] variants"), renderedArm);
  assert.ok(renderedArm.includes("+1 more #[cfg] variant omitted by --budget"), renderedArm);
  assert.ok(renderedArm.includes("use src/lib.rs:<line> --max-lines 80"), renderedArm);
  assert.strictEqual(renderedArm.includes("--budget 0"), false, renderedArm);
  assert.strictEqual(renderedArm.includes("re-run with --max-lines 0"), false, renderedArm);
});

test("P2b-F1 regression: TS lexer handles postfix non-null, newline/comment prefix !, and control-flow regex headers", () => {
  assert.ok(mod.TS_CONTROL_PAREN_KEYWORDS.has("if"));
  assert.ok(mod.TS_CONTROL_PAREN_KEYWORDS.has("while"));
  assert.ok(mod.TS_CONTROL_PAREN_KEYWORDS.has("for"));
  assert.ok(mod.TS_CONTROL_PAREN_KEYWORDS.has("with"));

  // Postfix non-null divisions (plain, indexed, call, double-bang, inside template) must not drop re-exports.
  const nonNullLines = [
    "export function f(x?: number, arr?: number[]) {",
    "  const a = make({ v: x! / 2 }, arr![0]! / 3, fn()! / 4, x!! / 5);",
    "  const t = `${make({ v: x! / 2 }, y! / 3)}`;",
    "  const d = obj.if(x) / 2;",
    "  return a + t.length + d;",
    "}",
    'export { Alpha } from "./a";',
  ];
  const r1 = mod.extractPublicReexports(nonNullLines, "typescript");
  assert.ok(r1.some((s) => s.signature.includes("Alpha")), JSON.stringify(r1));

  // Control-flow headers + newline/multiline-comment prefix `!` + `!=`/`!==` allow regex literals with `{`.
  const ctrlLines = [
    "export function g(cond: boolean, s: string, xs: AsyncIterable<string>) {",
    "  if (cond) /[{]/.test(s);",
    "  while (cond) /[{]/.test(s);",
    "  for (let i = 0; i < (10 / 2); i++) /[{]/.test(s);",
    "  for await (const x of xs) /[{]/.test(x);",
    "  const k = cond != /[{]/.test(s) && cond !== /[{]/.test(s);",
    "  const m = s",
    "  !/[{]/.test(s);",
    "  const n = s /*\n  */ !/[{]/.test(s);",
    "  return k && m && n;",
    "}",
    'export { Beta } from "./b";',
  ];
  const r2 = mod.extractPublicReexports(ctrlLines, "typescript");
  assert.ok(r2.some((s) => s.signature.includes("Beta")), JSON.stringify(r2));

  // verbatimWindows multiline extension: no early clip on `x! / 2`, no over-extend on single-line `x! / 2` or `if (cond) /[(]/`.
  const multiNonNull = ["  return target(", "    x! / 2, helper(y! / 3),", "    10,", "    20,", "  );"];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(multiNonNull, 0, 0, "callers.ts"), 4);

  const singleNonNull = ["  const r = target(helper(x! / 2), y! / 3);", "  const p = 1;"];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(singleNonNull, 0, 0, "callers.ts"), 0);

  const singleIfRegex = ["  if (cond) /[(]/.test(tagStr(s));", "  const q = 1;"];
  assert.strictEqual(mod.computeMultilineExtendedEnd0(singleIfRegex, 0, 0, "callers.ts"), 0);
});

test("P2b-F2 regression: applyBodyBudget & formatBodyText distinguish imports-only cuts and drop leading context on tight budgets", () => {
  // 1-line mid-line truncation without --with-imports must not claim 'imports omitted'.
  const oneLine = {
    symbol: "giantOneLine",
    kind: "function",
    file: "/ws/src/one.ts",
    languageId: "typescript",
    startLine: 1,
    endLine: 1,
    defLine: 1,
    totalSymbolLines: 1,
    truncated: false,
    body: `export function giantOneLine(): string { return "${"a".repeat(120)}"; }`,
  };
  const cutOne = mod.applyBodyBudget(oneLine, 25, { headerPath: "src/one.ts" });
  assert.strictEqual(cutOne.truncated, true);
  assert.strictEqual(cutOne.importsTruncated, undefined);
  const txtOne = mod.formatBodyText(cutOne, "/ws");
  assert.strictEqual(txtOne.includes("imports omitted"), false, txtOne);
  assert.ok(txtOne.includes("... (truncated by --budget; use src/one.ts:<line> --max-lines 80 or c80 outline src/one.ts --match <re>)"), txtOne);

  // Leading --context truncation drops leading context so startLine === symbolStartLine <= symbolEndLine <= endLine.
  const withCtx = {
    symbol: "shortFn",
    kind: "function",
    file: "/ws/src/ctx.ts",
    languageId: "typescript",
    startLine: 1,
    endLine: 8,
    symbolStartLine: 3,
    symbolEndLine: 6,
    defLine: 3,
    totalSymbolLines: 4,
    truncated: false,
    body: [
      `export const BEFORE_1 = "${"a".repeat(60)}";`,
      `export const BEFORE_2 = "${"b".repeat(60)}";`,
      "export function shortFn(): number {",
      "  const x = 1;",
      "  return x + 1;",
      "}",
      `export const AFTER_1 = "${"c".repeat(60)}";`,
      `export const AFTER_2 = "${"d".repeat(60)}";`,
    ].join("\n"),
  };
  const tightCtx = mod.applyBodyBudget(withCtx, 30, { headerPath: "src/ctx.ts" });
  assert.strictEqual(tightCtx.startLine, 3);
  assert.strictEqual(tightCtx.symbolStartLine, 3);
  assert.ok(tightCtx.symbolStartLine <= tightCtx.endLine);
  assert.ok(tightCtx.symbolEndLine <= tightCtx.endLine);
  assert.ok(tightCtx.body.includes("export function shortFn"));

  // Trailing --context drop without --with-imports must not claim 'imports omitted'.
  const trailingCtx = mod.applyBodyBudget(withCtx, 85, { headerPath: "src/ctx.ts" });
  assert.strictEqual(trailingCtx.truncated, true);
  assert.strictEqual(trailingCtx.importsTruncated, undefined);
  const txtTrail = mod.formatBodyText(trailingCtx, "/ws");
  assert.strictEqual(txtTrail.includes("imports omitted"), false, txtTrail);
  assert.ok(txtTrail.includes("truncated by --budget"), txtTrail);
});

test("P2b-F3 regression: batch shape strips dangling '(shown above)' after Phase 1 trim (even across Phase 2) and caps explicit positive --budget", () => {
  const mkExtra = (i) => {
    const name = `Extra_${i}`;
    const def = `interface ${name} {\n${Array.from({ length: 12 }, (_, f) => `  readonly field_${f}: string;`).join("\n")}\n}`;
    return {
      typeName: name,
      status: "ok",
      shape: {
        typeName: name,
        languageId: "typescript",
        definedIn: `/ws/src/very/long/nested/package/descriptors/extra_${i}.ts`,
        definedLine: 1,
        defs: [{ name, def }],
        block: def,
        dropped: [],
        droppedBy: [],
      },
    };
  };
  const sharedDef = [
    "enum SharedError {",
    ...Array.from({ length: 8 }, (_, k) => `  Code${k} = ${k},`),
    "}",
  ].join("\n");
  const typeADef = `interface TypeA {\n${Array.from({ length: 8 }, (_, f) => `  readonly p${f}: string;`).join("\n")}\n  readonly err: SharedError;\n}`;
  const typeBDef = "interface TypeB {\n  readonly id: number;\n  readonly err: SharedError;\n}";
  const rawItems = [
    {
      typeName: "TypeA",
      status: "ok",
      shape: {
        typeName: "TypeA",
        languageId: "typescript",
        definedIn: "/ws/src/type_a.ts",
        definedLine: 1,
        defs: [
          { name: "TypeA", def: typeADef },
          { name: "SharedError", def: sharedDef },
        ],
        block: `${typeADef}\n\n${sharedDef}`,
        dropped: [],
        droppedBy: [],
      },
    },
    {
      typeName: "TypeB",
      status: "ok",
      shape: {
        typeName: "TypeB",
        languageId: "typescript",
        definedIn: "/ws/src/type_b.ts",
        definedLine: 1,
        defs: [
          { name: "TypeB", def: typeBDef },
          { name: "SharedError", def: "// SharedError (shown above)" },
        ],
        block: `${typeBDef}\n\n// SharedError (shown above)`,
        dropped: [],
        droppedBy: [],
      },
    },
    ...Array.from({ length: 24 }, (_, i) => mkExtra(i + 1)),
  ];

  // Moderate explicit --budget 1200 (4800B) trims TypeA's SharedError in Phase 1 while leaving short TypeB intact:
  // post-Phase-1 dedupe pass must strip dangling `// SharedError (shown above)`, update defs/dropped, and never resurrect it.
  const mid = mod.buildBatchShapeOutcome({
    rawItems,
    languageId: "typescript",
    projectRoot: "/ws",
    workspaceRoot: "/ws",
    started: Date.now(),
    budgetSpecified: true,
    budget: 1200,
  });
  assert.strictEqual(mid.exitCode, 0);
  assert.ok(Buffer.byteLength(mid.text, "utf8") <= 4800, `got ${Buffer.byteLength(mid.text, "utf8")}B`);
  assert.strictEqual(mid.text.includes("enum SharedError"), false, "fixture must trim SharedError from TypeA");
  assert.strictEqual(mid.text.includes("// SharedError (shown above)"), false, "dangling shown-above must be stripped");
  const itemB = mid.envelope.result.results.find((r) => r.typeName === "TypeB");
  assert.ok(itemB && itemB.ok);
  assert.strictEqual(itemB.result.block.includes("(shown above)"), false);
  assert.strictEqual(itemB.result.defs.some((d) => d.name === "SharedError"), false);
  assert.ok(itemB.result.dropped.includes("SharedError"));

  // Explicit tight --budget 150 (600B) must stay <= 600B (enforced via Phase 1/2/3).
  const tight = mod.buildBatchShapeOutcome({
    rawItems,
    languageId: "typescript",
    projectRoot: "/ws",
    workspaceRoot: "/ws",
    started: Date.now(),
    budgetSpecified: true,
    budget: 150,
  });
  assert.strictEqual(tight.exitCode, 0);
  assert.ok(Buffer.byteLength(tight.text, "utf8") <= 600, `got ${Buffer.byteLength(tight.text, "utf8")}B`);
  assert.strictEqual(tight.text.includes("// SharedError (shown above)"), false);
});

test("P2b-F4 regression: Rust body resolves chained aliased pub use, module self re-export, and ignores macro string literals", async () => {
  const dir = mkTmp("c80-p2bf4-");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/deep.rs": [
      "#[cfg(unix)]",
      "pub fn deep_op() -> u32 { 1 }",
      "#[cfg(not(unix))]",
      "pub fn deep_op() -> u32 { 2 }",
    ].join("\n") + "\n",
    "src/inner.rs": "pub const INNER_CONST: u64 = 77;\n",
    "src/types.rs": "pub struct Engine;\npub fn new() -> u32 { 0 }\n",
    "src/barrel.rs": [
      "pub use dep_mid::mid_op;",
      "pub use crate::inner::{self, INNER_CONST};",
      "pub use crate::types::Engine;",
    ].join("\n") + "\n",
  });
  const deepFile = path.join(dir, "src/deep.rs");
  const innerFile = path.join(dir, "src/inner.rs");
  const typesFile = path.join(dir, "src/types.rs");
  const barrelFile = path.join(dir, "src/barrel.rs");

  const fakeEx = {
    async documentSymbols(uri) {
      if (uri === pathToFileURL(deepFile).href) {
        return [docSym("deep_op", 12, 1, 1), docSym("deep_op", 12, 3, 3)];
      }
      if (uri === pathToFileURL(innerFile).href) {
        return [docSym("INNER_CONST", 14, 0, 0)];
      }
      if (uri === pathToFileURL(typesFile).href) {
        return [docSym("Engine", 23, 0, 0), docSym("new", 12, 1, 1)];
      }
      return [];
    },
    async definition(cursor) {
      if (cursor.uri === pathToFileURL(barrelFile).href && cursor.line === 0) {
        return {
          uri: pathToFileURL(deepFile).href,
          range: { startLine: 1, startCharacter: 7, endLine: 1, endCharacter: 14 },
        };
      }
      return undefined;
    },
  };

  // Chained aliased pub use recovers both #[cfg] variants via resolved symbol re-query.
  const chained = await mod.bodyWithExtractor(fakeEx, {
    file: barrelFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "mid_op" },
    noDoc: false,
    maxLines: 200,
  });
  assert.strictEqual(chained.status, "ok");
  assert.strictEqual(chained.result.variants?.length, 2);
  assert.strictEqual(chained.result.reexportedFrom?.file, barrelFile);

  // Module self re-export resolves via Step B treatLeafAsModule fallback when definition() is absent.
  const modMember = await mod.bodyWithExtractor(fakeEx, {
    file: barrelFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "inner::INNER_CONST" },
    noDoc: false,
    maxLines: 200,
  });
  assert.strictEqual(modMember.status, "ok");
  assert.ok(modMember.result.body.includes("INNER_CONST"));

  // Non-module struct re-export (`crate::types::Engine`) must NOT false-match top-level `fn new` in `src/types.rs`.
  const noFalseNew = await mod.bodyWithExtractor(fakeEx, {
    file: barrelFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Engine::new" },
    noDoc: false,
    maxLines: 200,
  });
  assert.strictEqual(noFalseNew.status, "not-found");

  // Macro string / raw-string / byte-string / c-string literals must not falsely declare symbols.
  const macroLines = [
    'meta_note!("note: struct FakeNotDeclared is only in a string");',
    'meta_note!(r#"pub struct FakeRaw {}"#);',
    'meta_note!(b"enum FakeByte {}");',
    'meta_note!(c"trait FakeCStr {}");',
    'meta_note!("first", NotPositional);',
    'gen_item!(#[doc = "struct NotFromDoc"] pub struct RealDecl {});',
  ];
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(macroLines, "FakeNotDeclared").length, 0);
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(macroLines, "FakeRaw").length, 0);
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(macroLines, "FakeByte").length, 0);
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(macroLines, "FakeCStr").length, 0);
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(macroLines, "NotPositional").length, 0);
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(macroLines, "NotFromDoc").length, 0);
  assert.strictEqual(mod.findRustMacroDeclaredSymbols(macroLines, "RealDecl").length, 1);
});

test("P2b-F5 regression: multi-line private TS imports stay filtered and same-line import/use + exported decl keeps exported:true", async () => {
  // Rust lifetime guard in statementSliceAtCol.
  const rsLife = "fn a<'x>(s: &'x str) {}; pub fn b() {}";
  assert.strictEqual(mod.statementSliceAtCol(rsLife, rsLife.indexOf("b()"), "rust")?.trim(), "pub fn b() {}");
  const rsChar = "const SEMI: char = ';'; pub fn c() {}";
  assert.strictEqual(mod.statementSliceAtCol(rsChar, rsChar.indexOf("c()"), "rust")?.trim(), "pub fn c() {}");

  // Multi-line private TS imports (plain, type, default+named, same-line preceded) are detected.
  assert.strictEqual(mod.isImportOrReexportNode(["import {", "  A,", '} from "./a";'], 1, 1, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(["import type {", "  A,", '} from "./a";'], 1, 1, "typescript"), true);
  assert.strictEqual(mod.isImportOrReexportNode(["import Def, {", "  A,", '} from "./a";'], 1, 1, "typescript"), true);
  assert.strictEqual(
    mod.isImportOrReexportNode(['const x = 1; import {', "  A,", '} from "./a";'], 1, 1, "typescript"),
    true,
  );

  const dir = mkTmp("c80-p2bf5-");
  writeFiles(dir, {
    "src/imp_exp.ts": 'import { A } from "./a"; export const VAL = A; export function afterImport(): number { return A; }\n',
    "src/lib.rs": "use inner::X; pub fn after_use() -> u64 { X }\n",
  });
  const tsFile = path.join(dir, "src/imp_exp.ts");
  const tsLine = fs.readFileSync(tsFile, "utf8").trimEnd();
  const tsOut = await mod.outlineWithExtractor(
    {
      async documentSymbols() {
        return [
          docSym("VAL", 14, 0, 0, { startChar: tsLine.indexOf("VAL"), selChar: tsLine.indexOf("VAL") }),
          docSym("afterImport", 12, 0, 0, {
            startChar: tsLine.indexOf("export function"),
            selChar: tsLine.indexOf("afterImport"),
          }),
        ];
      },
    },
    { file: tsFile, languageId: "typescript", exportedOnly: true, depth: 2, budget: 0 },
  );
  assert.strictEqual(tsOut.status, "ok");
  assert.ok(tsOut.result.symbols.some((s) => s.name === "VAL" && s.exported === true));
  assert.ok(tsOut.result.symbols.some((s) => s.name === "afterImport" && s.exported === true));

  const rsFile = path.join(dir, "src/lib.rs");
  const rsLine = fs.readFileSync(rsFile, "utf8").trimEnd();
  const rsOut = await mod.outlineWithExtractor(
    {
      async documentSymbols() {
        return [
          docSym("after_use", 12, 0, 0, {
            startChar: rsLine.indexOf("pub fn"),
            selChar: rsLine.indexOf("after_use"),
          }),
        ];
      },
    },
    { file: rsFile, languageId: "rust", exportedOnly: true, depth: 2, budget: 0 },
  );
  assert.strictEqual(rsOut.status, "ok");
  assert.ok(rsOut.result.symbols.some((s) => s.name === "after_use" && s.exported === true));
});

test("P2b-F6 regression: isImportLine preserves Python raise-from lines and classifies Rust pub use as imports", () => {
  assert.strictEqual(mod.isImportLine("        from build_cause()", "python"), false);
  assert.strictEqual(mod.isImportLine("from e", "python"), false);
  assert.strictEqual(mod.isImportLine("        from build_cause()"), false);
  assert.strictEqual(mod.isImportLine("from callee import build_cause", "python"), true);
  assert.strictEqual(mod.isImportLine("from . import foo", "python"), true);
  assert.strictEqual(mod.isImportLine("from ..pkg.mod import (", "python"), true);
  assert.strictEqual(mod.isImportLine("from pkg import *", "python"), true);
  assert.strictEqual(mod.isImportLine("from pkg import \\", "python"), true);

  assert.strictEqual(mod.isImportLine("pub use crate::callee::single_target;", "rust"), true);
  assert.strictEqual(mod.isImportLine("pub(crate) use crate::callee::single_target;", "rust"), true);
  assert.strictEqual(mod.isImportLine("pub(super) use super::x;", "rust"), true);
  assert.strictEqual(mod.isImportLine("pub extern crate alloc;", "rust"), true);
  assert.strictEqual(mod.isImportLine("pub use crate::callee::single_target;"), true);
  assert.strictEqual(mod.isImportLine("pub fn use_thing() {}", "rust"), false);
});
