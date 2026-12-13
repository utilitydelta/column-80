"use strict";

// White-box unit tests for session-v92 Phase 2 (`c80` v0.7.0):
//   - `rustMacros.ts` (top-level, mod-level, inside-impl, depth-4 cap,
//     strings/raw-strings/nested-comments/chars, exclusions, LSP-wins dedup,
//     outline `--exported` propagation, declarative-macro `:line` &
//     same-file `macro_rules!` generated-method lookup)
//   - `rustReexports.ts` (direct, grouped, nested, `pub(crate)`/`pub(super)`/
//     `pub(in ...)`, aliased `as`, module re-exports, multi-hop chains,
//     cycle guard, ambiguous barrel refusal, `ensureOpen` on cold sibling
//     targets in `refsWithExtractor` & `callersWithExtractor`)
//   - `P1c-F2` `normalizeRustTypeExpr` & `parseRustImplSpec` edge cases
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v92-p2-impl",
  [
    'export {',
    '  MAX_WRAPPER_MACRO_DEPTH,',
    '  scanRustWrapperMacros,',
    '  isRustBraceWrapperMacroAtLine,',
    '  findRustMacroInvocationAtLine,',
    '  extractRustMacroDeclaredPrimaryName,',
    '  findRustMacroRulesDefinitions,',
    '  findRustFnInMacroRulesBody,',
    '} from "../src/cli/rustMacros";',
    'export {',
    '  MAX_REEXPORT_HOPS,',
    '  parseRustPublicReexports,',
    '  resolveRustSiblingModuleFiles,',
    '  inlineQualifiedSpecForFile,',
    '  resolveRustPublicReexportHop,',
    '} from "../src/cli/rustReexports";',
    'export { outlineWithExtractor } from "../src/cli/outlineCore";',
    'export { bodyWithExtractor, formatBodyText } from "../src/cli/bodyCore";',
    'export { refsWithExtractor, applyBatchRefsBudget, formatRefsResultText } from "../src/cli/refsCore";',
    'export { callersWithExtractor } from "../src/cli/callersCore";',
    'export { formatCallersText } from "../src/cli/commands/callers";',
    'export {',
    '  normalizeRustTypeExpr,',
    '  parseRustImplSpec,',
    '  rustImplHeadersMatch,',
    '  containerAliasesFor,',
    '  resolveAnySymbolTarget,',
    '} from "../src/cli/addressing";',
    'export { splitNormalizedLines } from "../src/cli/verbatimWindows";',
  ].join("\n"),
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

function docSym(name, kind, startLine0, endLine0, opts = {}) {
  const selLine = opts.selLine ?? startLine0;
  const selChar = opts.selChar ?? 0;
  return {
    name,
    kind,
    range: {
      start: { line: startLine0, character: opts.startChar ?? 0 },
      end: { line: endLine0, character: opts.endChar ?? 1 },
    },
    selectionRange: {
      start: { line: selLine, character: selChar },
      end: { line: selLine, character: selChar + Math.max(1, name.length) },
    },
    ...(opts.children ? { children: opts.children } : {}),
  };
}

test.after(() => {
  cleanupBundle();
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

// ---------------------------------------------------------------------------
// 1. rustMacros.ts — wrapper-macro lexical scanner & exclusions
// ---------------------------------------------------------------------------

test("rustMacros: scans top-level, mod-level, inside-impl, and depth-4 wrappers while capping depth 5 and excluding decoys", () => {
  const src = [
    "pub struct PlainBaseline { pub id: u32 }",
    "",
    "cfg_net! {",
    "    /// Doc for TcpStream",
    "    #[derive(Debug)]",
    "    pub struct TcpStream {",
    "        pub fd: i32,",
    "    }",
    "    pub const MAX_CONNS: usize = 64;",
    "    pub static mut GLOBAL_CNT: i32 = 0;",
    "    pub type ConnId = u64;",
    "    pub enum ConnState { Open, Closed }",
    "    pub union RawHandle { fd: i32, ptr: usize }",
    "    pub unsafe trait Transport { fn send(&self); }",
    "    pub mod ext_mod;",
    "}",
    "",
    "impl TcpStream {",
    "    pub fn raw_fd(&self) -> i32 { self.fd }",
    "    cfg_not_wasip1! {",
    "        /// Connects asynchronously.",
    "        pub async fn connect(addr: &str) -> i32 {",
    '            let _a = "pub fn fake_str() {}";',
    '            let _b = r##"pub struct FakeRaw { x: i32 }"##;',
    '            let _c = br#"pub fn fake_braw() {}"#;',
    '            let _d = cr#"pub fn fake_craw() {}"#;',
    "            let _e = '{'; let _f = '}'; let _g = b'{';",
    "            /* outer /* nested pub fn fake_nested_comment() {} */ pub struct FakeComment; */",
    "            my_block! { struct ExprStruct; fn expr_fn() {} }",
    "            let _ = addr; 0",
    "        }",
    "    }",
    "}",
    "",
    "pub mod plain_mod {",
    "    cfg_b! {",
    "        pub struct ModWrapped { pub x: u8 }",
    "    }",
    "}",
    "",
    "cfg_a! {",
    "    pub mod wrapped_mod {",
    "        cfg_b! {",
    "            pub struct DeepItem { pub x: u8 }",
    "        }",
    "    }",
    "}",
    "",
    "cfg_a! { cfg_b! { cfg_c! { cfg_d! { pub fn four_deep() -> i32 { 4 } } } } }",
    "cfg_a! { cfg_b! { cfg_c! { cfg_d! { cfg_e! { pub fn five_deep() -> i32 { 5 } } } } } }",
    "",
    "macro_rules! tpl_macro {",
    "    ($name:ident) => {",
    "        pub struct $name;",
    "        impl $name { pub fn tpl_method(&self) {} }",
    "    };",
    "}",
    "",
    "disk_start_pos! { MetablockDiskStartPos, \"doc\" }",
    "define_id!(pub struct CustomId(pub u32););",
    "",
  ].join("\n");

  const lines = mod.splitNormalizedLines(src);
  const items = mod.scanRustWrapperMacros(lines);

  const flatNames = [];
  const walk = (list) => {
    for (const it of list) {
      flatNames.push({ name: it.name, kind: it.kind, depth: it.macroDepth, hosts: it.hostContainers.map((h) => h.name) });
      if (it.children && it.children.length > 0) walk(it.children);
    }
  };
  walk(items);

  const findOne = (name) => {
    const hits = flatNames.filter((x) => x.name === name);
    assert.strictEqual(hits.length, 1, `expected 1 hit for ${name}, got ${JSON.stringify(hits)}`);
    return hits[0];
  };

  assert.strictEqual(findOne("TcpStream").kind, "struct");
  assert.strictEqual(findOne("MAX_CONNS").kind, "constant");
  assert.strictEqual(findOne("GLOBAL_CNT").kind, "constant");
  assert.strictEqual(findOne("ConnId").kind, "type");
  assert.strictEqual(findOne("ConnState").kind, "enum");
  assert.strictEqual(findOne("RawHandle").kind, "struct");
  assert.strictEqual(findOne("Transport").kind, "trait");
  assert.strictEqual(findOne("ext_mod").kind, "module");

  const conn = findOne("connect");
  assert.strictEqual(conn.kind, "method");
  assert.deepStrictEqual(conn.hosts, ["impl TcpStream"]);

  const modWrapped = findOne("ModWrapped");
  assert.strictEqual(modWrapped.kind, "struct");
  assert.deepStrictEqual(modWrapped.hosts, ["plain_mod"]);

  assert.strictEqual(findOne("wrapped_mod").kind, "module");
  assert.strictEqual(findOne("DeepItem").kind, "struct");
  assert.strictEqual(findOne("four_deep").depth, 4);

  // Strict exclusions: non-macro items, depth-5 macro, macro_rules! templates,
  // expression macros, struct fields, string/raw/comment decoys, non-wrapper macros.
  const allNameSet = new Set(flatNames.map((x) => x.name));
  for (const bad of [
    "PlainBaseline",
    "raw_fd",
    "five_deep",
    "$name",
    "tpl_method",
    "ExprStruct",
    "expr_fn",
    "fake_str",
    "FakeRaw",
    "fake_braw",
    "fake_craw",
    "fake_nested_comment",
    "FakeComment",
    "fd",
    "x",
    "MetablockDiskStartPos",
    "CustomId",
  ]) {
    assert.strictEqual(allNameSet.has(bad), false, `unexpected leaked symbol: ${bad}`);
  }

  // `isRustBraceWrapperMacroAtLine` distinguishes brace wrapper macros from
  // token-list macros and paren-delimited macros.
  assert.strictEqual(mod.isRustBraceWrapperMacroAtLine(lines, 2), true);
  assert.strictEqual(mod.isRustBraceWrapperMacroAtLine(lines, lines.length - 3), false);
  assert.strictEqual(mod.isRustBraceWrapperMacroAtLine(lines, lines.length - 2), false);
});

test("rustMacros: LSP-wins deduplication in outlineWithExtractor and resolveAnySymbolTarget, plus post-merge --exported propagation", async () => {
  const dir = mkTmp("c80-v92-p2-dedup-");
  const rsFile = path.join(dir, "src", "stream.rs");
  const src = [
    "cfg_net! {",
    "    /// Stream doc.",
    "    pub struct TcpStream { pub fd: i32 }",
    "}",
    "",
    "impl TcpStream {",
    "    fn helper(&self) -> i32 { self.fd }",
    "    cfg_not_wasip1! {",
    "        /// Connects.",
    "        pub async fn connect(&self) -> i32 { self.helper() }",
    "    }",
    "}",
    "",
  ].join("\n");
  writeFiles(dir, { "Cargo.toml": '[package]\nname = "dedup"\nversion = "0.1.0"\nedition = "2021"\n', "src/stream.rs": src });

  // Case 1: LSP already expanded TcpStream AND connect -> LSP symbols win, zero duplicates.
  const fullLspEx = {
    async documentSymbols() {
      return [
        docSym("TcpStream", 23, 2, 2, { selLine: 2, selChar: 15 }),
        docSym("impl TcpStream", 19, 5, 11, {
          selLine: 5,
          children: [
            docSym("helper", 6, 6, 6, { selLine: 6, selChar: 7 }),
            docSym("connect", 6, 9, 9, { selLine: 9, selChar: 21 }),
          ],
        }),
      ];
    },
  };
  const outFull = await mod.outlineWithExtractor(fullLspEx, {
    file: rsFile,
    languageId: "rust",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(outFull.status, "ok");
  assert.strictEqual(outFull.result.symbols.filter((s) => s.name === "TcpStream").length, 1);
  const implFull = outFull.result.symbols.find((s) => s.kind === "impl");
  assert.strictEqual(implFull.children.filter((c) => c.name === "connect").length, 1);

  const resBodyFull = await mod.resolveAnySymbolTarget(
    fullLspEx,
    rsFile,
    { kind: "symbol", symbolSpec: "TcpStream::connect" },
    "lsp",
    "rust",
  );
  assert.strictEqual(resBodyFull.status, "ok");
  assert.strictEqual(resBodyFull.target.fromWrapperMacro, undefined, "LSP symbol must win over wrapper-macro synthesis");

  // Case 2: LSP omits wrapper-macro items -> outline merges connect & flips impl exported=true under --exported.
  const partialLspEx = {
    async documentSymbols() {
      return [
        docSym("impl TcpStream", 19, 5, 11, {
          selLine: 5,
          children: [docSym("helper", 6, 6, 6, { selLine: 6, selChar: 7 })],
        }),
      ];
    },
  };
  const outExported = await mod.outlineWithExtractor(partialLspEx, {
    file: rsFile,
    languageId: "rust",
    exportedOnly: true,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(outExported.status, "ok");
  assert.strictEqual(outExported.result.symbols.some((s) => s.name === "TcpStream" && s.exported), true);
  const implExp = outExported.result.symbols.find((s) => s.kind === "impl");
  assert.ok(implExp, "impl TcpStream must survive --exported via macro-wrapped pub fn connect");
  assert.strictEqual(implExp.exported, true);
  assert.deepStrictEqual(implExp.children.map((c) => c.name), ["connect"]);
});

test("rustMacros & bodyCore (Section 3B): :line extraction, same-file macro_rules! lookup with centering, missing method, and imported macro note", async () => {
  const dir = mkTmp("c80-v92-p2-s3b-");
  const rsFile = path.join(dir, "src", "positions.rs");
  const src = [
    "/// Generates a disk start position type.",
    "macro_rules! disk_start_pos {",
    "    ($name:ident) => {",
    "        pub struct $name(pub u64);",
    "        impl $name {",
    '            // fn fake_in_comment() {}',
    '            const NOTE: &str = "fn fake_in_str() {}";',
    "            pub fn since(self, earlier: Self) -> u64 {",
    "                self.0.saturating_sub(earlier.0)",
    "            }",
    "        }",
    "    };",
    "}",
    "",
    "/// Metablock start position.",
    "#[cfg(all())]",
    "disk_start_pos! {",
    "    MetablockDiskStartPos",
    "}",
    "",
    "define_id!(ExternalId);",
    "",
  ].join("\n");
  writeFiles(dir, { "Cargo.toml": '[package]\nname = "s3b"\nversion = "0.1.0"\nedition = "2021"\n', "src/positions.rs": src });

  const lines = mod.splitNormalizedLines(src);
  const defs = mod.findRustMacroRulesDefinitions(lines, "disk_start_pos");
  assert.strictEqual(defs.length, 1);
  assert.strictEqual(mod.findRustFnInMacroRulesBody(lines, defs[0], "since"), 7);
  assert.strictEqual(mod.findRustFnInMacroRulesBody(lines, defs[0], "fake_in_comment"), undefined);
  assert.strictEqual(mod.findRustFnInMacroRulesBody(lines, defs[0], "fake_in_str"), undefined);
  assert.strictEqual(mod.findRustFnInMacroRulesBody(lines, defs[0], "missing"), undefined);

  const inv = mod.findRustMacroInvocationAtLine(lines, 18);
  assert.ok(inv);
  assert.strictEqual(inv.macroName, "disk_start_pos");
  assert.strictEqual(mod.extractRustMacroDeclaredPrimaryName(inv.rawArgs), "MetablockDiskStartPos");

  const emptyEx = { async documentSymbols() { return []; } };

  // `:line` extraction with --no-doc skips doc comment while keeping #[cfg(all())].
  const byLineNoDoc = await mod.bodyWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    target: { kind: "line", line: 18 },
    noDoc: true,
    maxLines: 0,
    workspaceRoot: dir,
  });
  assert.strictEqual(byLineNoDoc.status, "ok");
  assert.strictEqual(byLineNoDoc.result.kind, "macro");
  assert.strictEqual(byLineNoDoc.result.startLine, 16);
  assert.strictEqual(byLineNoDoc.result.endLine, 19);

  // Same-file generated method under tight --max-lines centers on `fn since` (L8).
  const genCentered = await mod.bodyWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "MetablockDiskStartPos::since" },
    noDoc: false,
    maxLines: 4,
    budget: 0,
    workspaceRoot: dir,
  });
  assert.strictEqual(genCentered.status, "ok");
  assert.strictEqual(genCentered.result.defLine, 8);
  assert.ok(genCentered.result.startLine <= 8 && 8 <= genCentered.result.endLine);
  assert.deepStrictEqual(genCentered.result.macroGenerated, {
    macroName: "disk_start_pos",
    invocationStartLine: 17,
    invocationEndLine: 19,
  });
  const text = mod.formatBodyText(genCentered.result, dir);
  assert.ok(text.split("\n")[0].includes("(generated via disk_start_pos! at L17-L19)"));

  // Missing method refuses cleanly.
  const missing = await mod.bodyWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "MetablockDiskStartPos::nope" },
    noDoc: false,
    maxLines: 0,
    workspaceRoot: dir,
  });
  assert.strictEqual(missing.status, "not-found");

  // Imported macro refuses with actionable macro & line note.
  const imported = await mod.bodyWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "ExternalId::raw" },
    noDoc: false,
    maxLines: 0,
    workspaceRoot: dir,
  });
  assert.strictEqual(imported.status, "not-found");
  assert.ok(imported.message.includes("define_id!"));
  assert.ok(imported.message.includes("L21-L21"));
});

// ---------------------------------------------------------------------------
// 2. rustReexports.ts — parsing, sibling resolution, cycles, ambiguity, refs/callers
// ---------------------------------------------------------------------------

test("rustReexports: parseRustPublicReexports handles direct, grouped, nested, visibility modifiers, aliases, self, #[cfg], and ignores private/scoped uses", () => {
  const src = [
    "use private::Hidden;",
    "pub use prepare::WriteEntry;",
    "pub use prepare::{admit_writes, unused as unused_alias};",
    "pub use a::{b::{c, d as d_alias}, e, self};",
    "pub(crate) use copy::Effect as CopyEffect;",
    "pub(super) use super::parent_mod::ParentItem;",
    "pub(in crate::shard) use self::sub;",
    "pub use trait_mod::SomeTrait as _;",
    '#[cfg(feature = "alt_a")]',
    "pub use ambig_a::{DupSym, dup_fn};",
    '#[cfg(feature = "alt_b")]',
    "pub use ambig_b::{DupSym, dup_fn};",
    "fn inside_fn() {",
    "    pub use should_not_match::InsideFn;",
    "}",
  ].join("\n");

  const entries = mod.parseRustPublicReexports(src);
  const summary = entries.map((e) => ({
    exp: e.exportedName,
    orig: e.origName,
    path: e.pathSegments.join("::"),
  }));

  assert.deepStrictEqual(summary, [
    { exp: "WriteEntry", orig: "WriteEntry", path: "prepare::WriteEntry" },
    { exp: "admit_writes", orig: "admit_writes", path: "prepare::admit_writes" },
    { exp: "unused_alias", orig: "unused", path: "prepare::unused" },
    { exp: "c", orig: "c", path: "a::b::c" },
    { exp: "d_alias", orig: "d", path: "a::b::d" },
    { exp: "e", orig: "e", path: "a::e" },
    { exp: "a", orig: "a", path: "a" },
    { exp: "CopyEffect", orig: "Effect", path: "copy::Effect" },
    { exp: "ParentItem", orig: "ParentItem", path: "super::parent_mod::ParentItem" },
    { exp: "sub", orig: "sub", path: "self::sub" },
    { exp: "DupSym", orig: "DupSym", path: "ambig_a::DupSym" },
    { exp: "dup_fn", orig: "dup_fn", path: "ambig_a::dup_fn" },
    { exp: "DupSym", orig: "DupSym", path: "ambig_b::DupSym" },
    { exp: "dup_fn", orig: "dup_fn", path: "ambig_b::dup_fn" },
  ]);
});

test("rustReexports: refsWithExtractor & callersWithExtractor resolve 2-hop chains with ensureOpen, refuse ambiguous barrels, and terminate cycles", async () => {
  const dir = mkTmp("c80-v92-p2-reexp-");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "reexp"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub mod shard;\n",
    "src/shard/mod.rs": [
      "pub mod mid;",
      "pub mod prepare;",
      "pub mod cycle_a;",
      "pub mod cycle_b;",
      "pub use mid::admit_writes as chained_admit;",
      '#[cfg(feature = "a")]',
      "pub use prepare::Dup;",
      '#[cfg(feature = "b")]',
      "pub use mid::Dup;",
    ].join("\n") + "\n",
    "src/shard/mid.rs": "pub use crate::shard::prepare::admit_writes;\n",
    "src/shard/prepare.rs": "pub fn admit_writes() -> bool {\n    true\n}\n",
    "src/shard/cycle_a.rs": "pub use super::cycle_b::Ghost;\n",
    "src/shard/cycle_b.rs": "pub use super::cycle_a::Ghost;\n",
    "src/use_site.rs": "pub fn caller_fn() -> bool {\n    crate::shard::chained_admit()\n}\n",
  });

  const modFile = path.join(dir, "src/shard/mod.rs");
  const prepareFile = path.join(dir, "src/shard/prepare.rs");
  const useSiteFile = path.join(dir, "src/use_site.rs");
  const cycleAFile = path.join(dir, "src/shard/cycle_a.rs");

  const openedFiles = [];
  const fakeEx = {
    async ensureOpen(uri) {
      openedFiles.push(uri);
    },
    async documentSymbols(uri) {
      if (uri === pathToFileURL(prepareFile).href) {
        return [docSym("admit_writes", 12, 0, 2, { selLine: 0, selChar: 7 })];
      }
      return [];
    },
    async definition() {
      // Force Step B sibling-module multi-hop resolution (`mod.rs` -> `mid.rs` -> `prepare.rs`).
      return undefined;
    },
    isAlive() {
      return true;
    },
    async references(cursor) {
      if (cursor.uri === pathToFileURL(prepareFile).href && cursor.line === 0) {
        return [{ uri: pathToFileURL(useSiteFile).href, line: 1, character: 18 }];
      }
      return [];
    },
    supportsCallHierarchy() {
      return true;
    },
    async prepareCallHierarchy(cursor) {
      if (cursor.uri === pathToFileURL(prepareFile).href && cursor.line === 0) {
        return [
          {
            name: "admit_writes",
            kind: 12,
            uri: cursor.uri,
            range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
            selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 19 } },
          },
        ];
      }
      return [];
    },
    async incomingCalls() {
      return [
        {
          from: {
            name: "caller_fn",
            kind: 12,
            uri: pathToFileURL(useSiteFile).href,
            range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
            selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 16 } },
          },
          fromRanges: [{ start: { line: 1, character: 4 }, end: { line: 1, character: 31 } }],
        },
      ];
    },
  };

  // 2-hop refs preserves entry barrel origin (`mod.rs:5`) and calls `ensureOpen`.
  const ensuredByParam = [];
  const refsOut = await mod.refsWithExtractor(fakeEx, {
    file: modFile,
    languageId: "rust",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "chained_admit" },
    ensureOpen: async (f) => {
      ensuredByParam.push(f);
    },
  });
  assert.strictEqual(refsOut.status, "ok");
  assert.strictEqual(refsOut.result.file, prepareFile);
  assert.deepStrictEqual(refsOut.result.reexportedFrom, { file: modFile, line: 5 });
  assert.ok(ensuredByParam.includes(prepareFile), "params.ensureOpen must be invoked for cold prepare.rs");
  assert.ok(openedFiles.includes(pathToFileURL(prepareFile).href), "extractor.ensureOpen must be invoked");
  const refsText = mod.formatRefsResultText(refsOut.result, dir);
  assert.ok(refsText.split("\n")[0].includes("(re-exported from src/shard/mod.rs:5)"));

  // 2-hop callers preserves entry barrel origin (`mod.rs:5`) and renders header.
  const callersOut = await mod.callersWithExtractor(fakeEx, {
    file: modFile,
    languageId: "rust",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "chained_admit" },
    usages: false,
    reach: false,
    maxCallers: 20,
  });
  assert.strictEqual(callersOut.status, "ok");
  assert.strictEqual(callersOut.result.file, prepareFile);
  assert.deepStrictEqual(callersOut.result.reexportedFrom, { file: modFile, line: 5 });
  assert.strictEqual(callersOut.result.callers.length, 1);
  const callersText = mod.formatCallersText(callersOut.result, dir);
  assert.ok(callersText.split("\n")[0].includes("(re-exported from src/shard/mod.rs:5)"));

  // Ambiguous barrel refusal in both refs and callers.
  const ambigRefs = await mod.refsWithExtractor(fakeEx, {
    file: modFile,
    languageId: "rust",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "Dup" },
  });
  assert.strictEqual(ambigRefs.status, "ambiguous");
  assert.deepStrictEqual(
    ambigRefs.candidates.map((c) => c.line),
    [7, 9],
  );
  assert.ok(ambigRefs.candidates.every((c) => c.kind === "reexport"));

  const ambigCallers = await mod.callersWithExtractor(fakeEx, {
    file: modFile,
    languageId: "rust",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "Dup" },
    usages: false,
    reach: false,
    maxCallers: 20,
  });
  assert.strictEqual(ambigCallers.status, "ambiguous");
  assert.deepStrictEqual(
    ambigCallers.candidates.map((c) => c.line),
    [7, 9],
  );

  // Cycle guard terminates cleanly as `not-found` in both refs and callers.
  const cycleRefs = await mod.refsWithExtractor(fakeEx, {
    file: cycleAFile,
    languageId: "rust",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "Ghost" },
  });
  assert.strictEqual(cycleRefs.status, "not-found");

  const cycleCallers = await mod.callersWithExtractor(fakeEx, {
    file: cycleAFile,
    languageId: "rust",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "Ghost" },
    usages: false,
    reach: false,
    maxCallers: 20,
  });
  assert.strictEqual(cycleCallers.status, "not-found");
});

// ---------------------------------------------------------------------------
// 3. P1c-F2 — normalizeRustTypeExpr & parseRustImplSpec edge cases
// ---------------------------------------------------------------------------

test("P1c-F2 unit: normalizeRustTypeExpr & parseRustImplSpec handle lifetimes, HRTB, nested generics, and keyword guards", () => {
  const cases = [
    ["&'a <T as Tr>::Assoc", "&'a <T as Tr>::Assoc"],
    ["& 'a R1", "&'a R1"],
    ["& 'a mut R2", "&'a mut R2"],
    ["for <'a> Fn(& 'a u8)", "for<'a> Fn(&'a u8)"],
    ["Outer <Inner <u8>>", "Outer<Inner<u8>>"],
    ["Trait for <T as Tr>::Assoc", "Trait for <T as Tr>::Assoc"],
    ["impl <T: Clone> MyTrait2 <T> for G2 <T>", "impl<T: Clone> MyTrait2<T> for G2<T>"],
    ["&mut <T as Tr>::Assoc", "&mut <T as Tr>::Assoc"],
    ["dyn <T as Tr>::Assoc", "dyn <T as Tr>::Assoc"],
    ["const <T>", "const <T>"],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(
      mod.normalizeRustTypeExpr(input),
      expected,
      `normalizeRustTypeExpr(${JSON.stringify(input)})`,
    );
  }

  const parsedGeneric = mod.parseRustImplSpec("impl S1/*c*/<u8>");
  assert.ok(parsedGeneric);
  assert.strictEqual(parsedGeneric.targetWithGenerics, "S1<u8>");
  assert.strictEqual(parsedGeneric.isTraitImpl, false);

  const parsedMultiline = mod.parseRustImplSpec("impl M1\n    <String>");
  assert.ok(parsedMultiline);
  assert.strictEqual(parsedMultiline.targetWithGenerics, "M1<String>");

  const parsedLifetimeRef = mod.parseRustImplSpec("impl<'a> RefTrait for &/*c*/'a R1");
  assert.ok(parsedLifetimeRef);
  assert.strictEqual(parsedLifetimeRef.isTraitImpl, true);
  assert.strictEqual(parsedLifetimeRef.targetWithGenerics, "&'a R1");

  const parsedMutRef = mod.parseRustImplSpec("impl<'a> RefTrait for & 'a mut R2");
  assert.ok(parsedMutRef);
  assert.strictEqual(parsedMutRef.targetWithGenerics, "&'a mut R2");
});

// ---------------------------------------------------------------------------
// 4. Phase 2 Loop 2 white-box unit tests (rustImplHeadersMatch,
//    inlineQualifiedSpecForFile, lazy_static! static ref, extern wrapper macros,
//    unsafe/default impl containerAliasesFor)
// ---------------------------------------------------------------------------

test("rustImplHeadersMatch: distinguishes inherent vs trait impls, distinct traits, and distinct generic args while matching qualified/unqualified forms", () => {
  assert.strictEqual(mod.rustImplHeadersMatch("impl Stream", "impl Stream"), true);
  assert.strictEqual(mod.rustImplHeadersMatch("impl<T> Stream<T>", "impl Stream"), true);
  assert.strictEqual(mod.rustImplHeadersMatch("impl fmt::Display for Stream", "impl Display for Stream"), true);
  assert.strictEqual(mod.rustImplHeadersMatch("unsafe impl UnsafeIo for Stream", "impl UnsafeIo for Stream"), true);

  assert.strictEqual(mod.rustImplHeadersMatch("impl Stream", "impl Drop for Stream"), false);
  assert.strictEqual(mod.rustImplHeadersMatch("impl AsRawSocket for TcpStream", "impl AsSocket for TcpStream"), false);
  assert.strictEqual(mod.rustImplHeadersMatch("impl From<u32> for Stream", "impl From<String> for Stream"), false);
  assert.strictEqual(mod.rustImplHeadersMatch("impl Stream<u32>", "impl Stream<String>"), false);
  assert.strictEqual(
    mod.rustImplHeadersMatch("impl std::fmt::Display for Stream", "impl core::fmt::Display for Stream"),
    false,
  );
  // Fallback when unparseable.
  assert.strictEqual(mod.rustImplHeadersMatch("non_impl", "non_impl"), true);
  assert.strictEqual(mod.rustImplHeadersMatch("non_impl_a", "non_impl_b"), false);
});

test("inlineQualifiedSpecForFile: derives inline module prefixes for file modules, mod.rs, and lib.rs/main.rs", () => {
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/shard/disambig.rs", ["disambig", "a", "run_split"], "run_split"),
    "a::run_split",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile(
      "/repo/src/shard/disambig.rs",
      ["crate", "shard", "disambig", "a", "b", "Type"],
      "Type::method",
    ),
    "a::b::Type::method",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/shard/mod.rs", ["crate", "shard", "inner", "Foo"], "Foo"),
    "inner::Foo",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/lib.rs", ["crate", "a", "run_split"], "run_split"),
    "a::run_split",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/main.rs", ["self", "a", "b", "Item"], "Item::call"),
    "a::b::Item::call",
  );
  // No inline segments strictly between file segment and leaf -> undefined.
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/shard/prepare.rs", ["prepare", "admit_writes"], "admit_writes"),
    undefined,
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/lib.rs", ["crate", "top_fn"], "top_fn"),
    undefined,
  );
  // Unmatched intermediate module file -> undefined.
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/shard/prepare.rs", ["super", "mid", "admit_writes"], "admit_writes"),
    undefined,
  );
});

test("rustMacros: handles lazy_static! static ref, extern wrapper macros, extern $abi template rejection, and leading-attribute isRustBraceWrapperMacroAtLine", () => {
  const src = [
    "lazy_static! {",
    "    pub static ref GLOBAL_CACHE: usize = 42;",
    "    static ref LOCAL_CACHE: usize = 7;",
    "}",
    "cfg_net! {",
    "    extern crate core as my_core;",
    "    pub struct AfterExternCrate;",
    "}",
    "cfg_net! {",
    '    extern "C" { fn c_hook(); }',
    "    pub struct AfterExternC;",
    "}",
    "cfg_net! {",
    "    extern { fn bare_hook(); }",
    "    pub struct AfterBareExtern;",
    "}",
    "tpl_extern! {",
    "    extern $abi { fn should_skip(); }",
    "    pub struct ShouldNotScanFromTemplate;",
    "}",
    "#[cfg(unix)] cfg_net! {",
    "    pub struct SameLineAttrItem;",
    "}",
    "",
  ].join("\n");

  const lines = mod.splitNormalizedLines(src);
  const items = mod.scanRustWrapperMacros(lines);
  const names = items.map((i) => i.name);

  assert.strictEqual(names.includes("ref"), false, `unexpected bogus 'ref' symbol in ${JSON.stringify(names)}`);
  assert.ok(names.includes("GLOBAL_CACHE"));
  assert.ok(names.includes("LOCAL_CACHE"));
  assert.ok(names.includes("AfterExternCrate"));
  assert.ok(names.includes("AfterExternC"));
  assert.ok(names.includes("AfterBareExtern"));
  assert.ok(names.includes("SameLineAttrItem"));
  assert.strictEqual(
    names.includes("ShouldNotScanFromTemplate"),
    false,
    "extern $abi template macro must not be treated as a wrapper macro",
  );

  const sameLineAttrIdx = lines.findIndex((l) => l.startsWith("#[cfg(unix)] cfg_net!"));
  assert.ok(sameLineAttrIdx >= 0);
  assert.strictEqual(mod.isRustBraceWrapperMacroAtLine(lines, sameLineAttrIdx), true);
});

test("containerAliasesFor: handles unsafe impl and default impl prefixes", () => {
  const unsafeTrait = mod.containerAliasesFor("unsafe impl UnsafeIo for Stream");
  assert.strictEqual(unsafeTrait.primary, "Stream");
  assert.ok(unsafeTrait.aliases.includes("Stream"));
  assert.ok(unsafeTrait.aliases.includes("UnsafeIo"));

  const defaultUnsafe = mod.containerAliasesFor("default unsafe impl<T> Send for Boxed<T>");
  assert.strictEqual(defaultUnsafe.primary, "Boxed");
  assert.ok(defaultUnsafe.aliases.includes("Boxed"));
  assert.ok(defaultUnsafe.aliases.includes("Send"));

  const unsafeInherent = mod.containerAliasesFor("unsafe impl RawBuf");
  assert.strictEqual(unsafeInherent.primary, "RawBuf");
});

// ---------------------------------------------------------------------------
// 5. Phase 2 Loop 3 white-box unit tests (stripTypeParams `->`, `static ref mut`,
//    applyBatchRefsBudget +1 newline byte & Pass 2 unverifiedReason sync,
//    inlineQualifiedSpecForFile with barrelFile)
// ---------------------------------------------------------------------------

test("stripTypeParams / containerAliasesFor: ignores -> and => inside generic parameter bounds", () => {
  const fnBound = mod.containerAliasesFor("impl<F: Fn(u8) -> u8> FnGeneric<F>");
  assert.strictEqual(fnBound.primary, "FnGeneric");
  assert.ok(fnBound.aliases.includes("FnGeneric"));
  assert.strictEqual(fnBound.aliases.some((a) => a.startsWith("u8>")), false);

  const traitFnBound = mod.containerAliasesFor("impl<F: Fn() -> Result<u8, ()>> Runner for FnGeneric<F>");
  assert.strictEqual(traitFnBound.primary, "FnGeneric");
  assert.ok(traitFnBound.aliases.includes("Runner"));
  assert.ok(traitFnBound.aliases.includes("FnGeneric"));
});

test("rustMacros: handles chained static ref mut / static mut ref and preserves raw static r#mut", () => {
  const src = [
    "lazy_static! {",
    "    pub static ref mut BAR: usize = 1;",
    "    pub static mut ref BAZ: usize = 2;",
    "    pub static r#mut: usize = 3;",
    "}",
    "",
  ].join("\n");
  const items = mod.scanRustWrapperMacros(mod.splitNormalizedLines(src));
  const names = items.map((i) => i.name);
  assert.deepStrictEqual(names, ["BAR", "BAZ", "mut"]);
});

test("applyBatchRefsBudget: reserves +1 CLI trailing-newline byte and syncs unverifiedReason in Pass 2", () => {
  const fakeWs = "/tmp/c80-p2l3-budget";
  const single = {
    target: "src/a.rs::f",
    ok: true,
    result: {
      symbol: "f",
      kind: "function",
      file: `${fakeWs}/src/a.rs`,
      languageId: "rust",
      line: 1,
      refs: [{ file: `${fakeWs}/src/b.rs`, line: 2, isTest: false }],
      windows: [{ file: `${fakeWs}/src/b.rs`, startLine: 2, endLine: 2, text: "a".repeat(240) }],
      totalWorkspaceRefs: 1,
      shownRefs: 1,
      truncated: false,
      externalCount: 0,
      provenZero: false,
    },
  };
  const len0 = Buffer.byteLength(mod.formatRefsResultText(single.result, fakeWs), "utf8");
  single.result.windows[0].text += "b".repeat((4 - (len0 % 4)) % 4);
  const exactBytes = Buffer.byteLength(mod.formatRefsResultText(single.result, fakeWs), "utf8");
  const budget = exactBytes / 4;
  const exactOut = mod.applyBatchRefsBudget({ items: [single], budget, workspaceRoot: fakeWs });
  assert.strictEqual(exactOut.truncated, true);
  assert.ok(
    Buffer.byteLength(mod.formatRefsResultText(exactOut.items[0].result, fakeWs) + "\n", "utf8") <= budget * 4,
  );

  const makeInactive = (sym, count, unverifiedReason) => ({
    target: `src/b.rs::${sym}`,
    ok: true,
    result: {
      symbol: sym,
      kind: "function",
      file: `${fakeWs}/src/deep.rs`,
      languageId: "rust",
      line: 1,
      definitionWindow: {
        file: `${fakeWs}/src/deep.rs`,
        startLine: 1,
        endLine: 1,
        text: `pub fn ${sym}() -> u64 { 1 }`,
      },
      refs: [{ file: `${fakeWs}/src/c.rs`, line: 4, isTest: false }],
      windows: [{ file: `${fakeWs}/src/c.rs`, startLine: 3, endLine: 5, text: `fn c() { ${sym}(); }` }],
      totalWorkspaceRefs: 1,
      shownRefs: 1,
      truncated: false,
      externalCount: 0,
      inactiveCfgCandidates: Array.from({ length: count }, (_, i) => ({
        file: `${fakeWs}/src/c.rs`,
        line: 10 + i,
        featureExpr: 'feature = "off"',
        snippet: `fn off_${i}() { ${sym}(); }`,
        isTest: false,
        window: {
          file: `${fakeWs}/src/c.rs`,
          startLine: 9 + i,
          endLine: 11 + i,
          text: `#[cfg(feature = "off")]\nfn off_${i}() { ${sym}(); }`,
        },
      })),
      provenZero: false,
      unverifiedReason,
    },
  });

  const out = mod.applyBatchRefsBudget({
    items: [
      makeInactive("alpha", 4, '1 active ref(s), plus 4 inactive #[cfg(feature)] candidate(s): feature = "off"'),
      makeInactive("beta", 2, '1 active ref(s), plus 2 of 8 inactive #[cfg(feature)] candidate(s) (truncated): feature = "off"'),
    ],
    budget: 120,
    workspaceRoot: fakeWs,
  });
  for (const it of out.items) {
    const shown = it.result.inactiveCfgCandidates?.length ?? 0;
    const expectedTotal = it.result.symbol === "alpha" ? 4 : 8;
    assert.strictEqual(shown, 0);
    assert.match(
      it.result.unverifiedReason || "",
      new RegExp(`0 of ${expectedTotal} inactive #\\[cfg\\(feature\\)\\] candidate\\(s\\) \\(truncated\\)`),
    );
    assert.strictEqual((it.result.unverifiedReason.match(/\(truncated\)/g) || []).length, 1);
  }
});

test("inlineQualifiedSpecForFile: barrelFile-aware self::/super:: anchoring and same-name inline mods", () => {
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile(
      "/repo/src/shard/mod.rs",
      ["super", "a", "SubWidget"],
      "SubWidget::f",
      "/repo/src/shard/child.rs",
    ),
    "a::SubWidget::f",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile(
      "/repo/src/shard/mod.rs",
      ["self", "a", "SubWidget"],
      "SubWidget::f",
      "/repo/src/shard/mod.rs",
    ),
    "a::SubWidget::f",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile(
      "/repo/src/foo.rs",
      ["self", "foo", "FooWidget"],
      "FooWidget::f",
      "/repo/src/foo.rs",
    ),
    "foo::FooWidget::f",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile(
      "/repo/src/foo.rs",
      ["crate", "foo", "foo", "FooWidget"],
      "FooWidget::f",
      "/repo/src/same_name_barrel.rs",
    ),
    "foo::FooWidget::f",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile(
      "/repo/src/shard/prepare.rs",
      ["super", "mid", "admit_writes"],
      "admit_writes",
      "/repo/src/shard/child.rs",
    ),
    undefined,
  );
});
