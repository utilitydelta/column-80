"use strict";

// White-box unit tests for session-v88 Phase 1 (`c80` v0.5.0):
//   1. Cargo `[features]` TOML parser & workspace discovery (`parseCargoTomlFeatures`,
//      `parseCargoWorkspaceConfig`, `discoverCargoOptionalFeatures`).
//   2. Rust `cfg(...)` / `cfg_attr(...)` boolean evaluator & span scanner
//      (`evaluateRustCfgExpr`, `findRustInactiveCfgSpans`, `scanInactiveRustFeatureCandidates`).
//   3. Inactive-feature integration & `provenZero` honesty through `callersWithExtractor`,
//      `refsWithExtractor`, `packWithExtractor`, and text/warning formatters.
//   4. Short `--lang` alias parser (`parseLanguageFlag`) & batch outcome builders
//      (`buildBatchCallersOutcome`, `buildBatchRefsOutcome`).
//   5. `resolveCallableTarget` top-level bare-name tie-breaker parity.
//   6. `computeSymbolBodySpan` sibling one-line declaration over-capture guard.
//   7. Carryover `P2c-F1` (Rust `skipRustAngleBracketsSafe`) and `P2c-F2`
//      (C# `findCSharpTestMethodSpans` list-pattern switch arms).
//
// Run: SKIP_LIVE=1 node --test test/c80-v88-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v88-p1-impl",
  [
    'export { parseCargoTomlFeatures, parseCargoWorkspaceConfig, discoverCargoOptionalFeatures, evaluateRustCfgExpr, findRustInactiveCfgSpans, scanInactiveRustFeatureCandidates, isSiteInDefiniteInactiveRustCfg, extractCandidateFeatureNames, inactiveFeatureWarningsFor, formatInactiveCfgCandidatesLines } from "../src/cli/rustFeatures";',
    'export { resolveCommandFilePath } from "../src/cli/paths";',
    'export { callersWithExtractor, findCSharpTestMethodSpans, isTestReferenceSite, skipRustAngleBracketsSafe } from "../src/cli/callersCore";',
    'export { refsWithExtractor } from "../src/cli/refsCore";',
    'export { packWithExtractor } from "../src/cli/packCore";',
    'export { buildBatchCallersOutcome, formatCallersText } from "../src/cli/commands/callers";',
    'export { buildBatchRefsOutcome, formatRefsText } from "../src/cli/commands/refs";',
    'export { formatPackText } from "../src/cli/commands/pack";',
    'export { parseLanguageFlag } from "../src/cli/language";',
    'export { resolveCallableTarget } from "../src/cli/addressing";',
    'export { computeSymbolBodySpan } from "../src/cli/bodyCore";',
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
// 1. Cargo `[features]` TOML parsing & workspace discovery
// ---------------------------------------------------------------------------

test("parseCargoTomlFeatures computes transitive default closure and ignores dep:/crate-feature syntax safely", () => {
  const rows = [
    {
      label: "transitive defaults + inactive optional features",
      toml: `
[package]
name = "demo"
version = "0.1.0"

[features]
default = ["a"] # inline comment
a = ["b", "dep:serde", "other/feat_x"]
b = ["c"]
c = []
"plant-f4i" = []
plant_alt = ['dep:rand']
`,
      declared: ["a", "b", "c", "plant-f4i", "plant_alt"],
      active: ["a", "b", "c"],
      inactive: ["plant-f4i", "plant_alt"],
    },
    {
      label: "cyclic feature references terminate cleanly",
      toml: `
[features]
default = ["x"]
x = ["y"]
y = ["x"]
z = []
`,
      declared: ["x", "y", "z"],
      active: ["x", "y"],
      inactive: ["z"],
    },
    {
      label: "weak dep?/feat does not activate local feature while strong dep/feat does",
      toml: `
[features]
default = ["strong/sub", "weak?/sub"]
strong = ["dep:strong"]
weak = ["dep:weak"]
`,
      declared: ["strong", "weak"],
      active: ["strong"],
      inactive: ["weak"],
    },
    {
      label: "missing default marks all declared features inactive",
      toml: `
[features]
alpha = []
beta = ["alpha"]
`,
      declared: ["alpha", "beta"],
      active: [],
      inactive: ["alpha", "beta"],
    },
    {
      label: "triple-quoted package description containing decoy [features] header is ignored",
      toml: `
[package]
name = "tricky"
description = """
[features]
fake_inactive = []
"""

[features]
default = ["only_on"]
only_on = []
`,
      declared: ["only_on"],
      active: ["only_on"],
      inactive: [],
    },
  ];

  for (const row of rows) {
    const res = mod.parseCargoTomlFeatures(row.toml);
    assert.deepStrictEqual(res.declared, row.declared, `${row.label}: declared`);
    assert.deepStrictEqual(res.active, row.active, `${row.label}: active`);
    assert.deepStrictEqual(res.inactive, row.inactive, `${row.label}: inactive`);
  }
});

test("discoverCargoOptionalFeatures expands workspace member globs, honors exclude, and skips target/.git", () => {
  const ws = mkTmp("c88-cargo-");
  writeFiles(ws, {
    "Cargo.toml": [
      "[workspace]",
      'members = ["crates/*"]',
      'exclude = ["crates/excluded_crate"]',
      "",
    ].join("\n"),
    "crates/core/Cargo.toml": [
      "[package]",
      'name = "core"',
      "[features]",
      'default = ["on_a"]',
      'on_a = ["on_b"]',
      "on_b = []",
      "plant_core = []",
      "",
    ].join("\n"),
    "crates/app/Cargo.toml": [
      "[package]",
      'name = "app"',
      "[features]",
      "default = []",
      "plant_app = []",
      "",
    ].join("\n"),
    "crates/excluded_crate/Cargo.toml": [
      "[package]",
      'name = "excluded_crate"',
      "[features]",
      "should_not_appear = []",
      "",
    ].join("\n"),
    "target/debug/build/Cargo.toml": "[features]\ntarget_decoy = []\n",
    ".git/Cargo.toml": "[features]\ngit_decoy = []\n",
  });

  const discovered = mod.discoverCargoOptionalFeatures(ws);
  assert.deepStrictEqual(discovered.inactiveFeatures, ["plant_app", "plant_core"]);
  assert.strictEqual(discovered.crates.some((c) => c.inactive.includes("should_not_appear")), false);
  assert.strictEqual(discovered.crates.some((c) => c.inactive.includes("target_decoy")), false);
  assert.strictEqual(discovered.crates.some((c) => c.inactive.includes("git_decoy")), false);
});

// ---------------------------------------------------------------------------
// 2. Boolean `cfg(...)` evaluator & `findRustInactiveCfgSpans`
// ---------------------------------------------------------------------------

test("evaluateRustCfgExpr handles feature, not, all, any, nested combos, comments, and raw strings", () => {
  const active = new Set(["feat_on", "feat_on2"]);
  const inactive = new Set(["feat_off", "feat_off2"]);
  const rows = [
    { expr: 'feature = "feat_off"', state: "inactive", feats: ["feat_off"] },
    { expr: 'feature = r#"feat_off"#', state: "inactive", feats: ["feat_off"] },
    { expr: 'feature = "feat_on"', state: "active", feats: [] },
    { expr: 'not(feature = "feat_off")', state: "active", feats: [] },
    { expr: 'not(feature = "feat_on")', state: "inactive", feats: ["feat_on"] },
    { expr: 'all(unix, feature = "feat_off")', state: "inactive", feats: ["feat_off"] },
    { expr: 'all(test, feature = "feat_off")', state: "inactive", feats: ["feat_off"] },
    { expr: 'all(unix, feature = "feat_on")', state: "unknown", feats: [] },
    { expr: 'any(feature = "feat_on", feature = "feat_off")', state: "active", feats: [] },
    { expr: 'any(feature = "feat_off", feature = "feat_off2")', state: "inactive", feats: ["feat_off", "feat_off2"] },
    { expr: 'any(unix, feature = "feat_off")', state: "maybe-inactive", feats: ["feat_off"] },
    { expr: 'not(any(feature = "feat_off", feature = "feat_off2"))', state: "active", feats: [] },
    { expr: 'not(all(feature = "feat_on", feature = "feat_on2"))', state: "inactive", feats: ["feat_on", "feat_on2"] },
    { expr: '/* note */ all(feature = "feat_on", feature = "feat_off")', state: "inactive", feats: ["feat_off"] },
    { expr: "not(test)", state: "unknown", feats: [] },
  ];

  for (const row of rows) {
    const res = mod.evaluateRustCfgExpr(row.expr, active, inactive);
    assert.strictEqual(res.state, row.state, `${row.expr}: state`);
    assert.deepStrictEqual(res.inactiveFeatures, row.feats, `${row.expr}: inactiveFeatures`);
  }
});

test("findRustInactiveCfgSpans handles cfg_attr, if/else, inner #![cfg], match arms, and external mod without path-attr bleed", () => {
  const active = new Set(["feat_on"]);
  const inactive = new Set(["feat_off"]);
  const src = [
    '#[path = "other.rs"]',
    "mod active_mod;",
    "",
    '#[cfg(feature = "feat_off")]',
    "mod gated_mod;",
    "",
    '#[cfg_attr(feature = "feat_off", my_attr(target_fn))]',
    "pub fn active_with_cfg_attr() {",
    "    target_fn();",
    "}",
    "",
    '#[cfg_attr(not(feature = "feat_off"), cfg(any()))]',
    "pub fn disabled_via_cfg_attr() {",
    "    target_fn();",
    "}",
    "",
    "pub fn control_flow(flag: bool) {",
    '    #[cfg(feature = "feat_off")]',
    "    if flag {",
    "        target_fn();",
    "    } else {",
    "        target_fn();",
    "    }",
    "}",
    "",
  ];

  const spans = mod.findRustInactiveCfgSpans(src, active, inactive);
  const modSpan = spans.find((s) => s.externalModName === "gated_mod");
  assert.ok(modSpan, `expected externalModName gated_mod in ${JSON.stringify(spans)}`);
  assert.strictEqual(modSpan.externalModPathAttr, undefined, "active #[path] must NOT bleed onto later gated mod");

  // cfg_attr(feature = "feat_off", my_attr(target_fn)) covers only the attribute line, NOT active_with_cfg_attr body!
  const attrOnlySpan = spans.find((s) => s.attrTokensOnly === true);
  assert.ok(attrOnlySpan, "expected attrOnlyGuard span for cfg_attr(feature = 'feat_off', ...)");
  assert.strictEqual(attrOnlySpan.startLine0, 6);
  assert.strictEqual(attrOnlySpan.endLine0, 6);
  assert.strictEqual(
    spans.some((s) => s.attrTokensOnly !== true && s.startLine0 <= 8 && s.endLine0 >= 8),
    false,
    "active_with_cfg_attr body must NOT be marked inactive by cfg_attr(feature = 'feat_off', my_attr(...))",
  );

  // cfg_attr(not(feature = "feat_off"), cfg(any())) disables the entire function!
  assert.ok(
    spans.some((s) => s.attrTokensOnly !== true && s.startLine0 === 12 && s.endLine0 === 14),
    `expected disabled_via_cfg_attr span L12..14 in ${JSON.stringify(spans)}`,
  );

  // if/else span covers BOTH branches through the closing brace of else!
  assert.ok(
    spans.some((s) => s.startLine0 === 18 && s.endLine0 === 22),
    `expected if/else inactive span L18..22 in ${JSON.stringify(spans)}`,
  );

  // File-level inner #![cfg(feature = "feat_off")] covers entire file.
  const innerFile = ['#![cfg(feature = "feat_off")]', "pub fn inside() { target_fn(); }"];
  const innerSpans = mod.findRustInactiveCfgSpans(innerFile, active, inactive);
  assert.strictEqual(innerSpans.length, 1);
  assert.strictEqual(innerSpans[0].startLine0, 0);
  assert.strictEqual(innerSpans[0].endLine0, 1);
});

// ---------------------------------------------------------------------------
// 3. `scanInactiveRustFeatureCandidates` + `callersWithExtractor` / `refsWithExtractor`
// ---------------------------------------------------------------------------

test("scanInactiveRustFeatureCandidates matches calls/turbofish/fn-values, propagates external mod, skips use/decls/decoys, and flags large files honestly", () => {
  const ws = mkTmp("c88-scan-");
  writeFiles(ws, {
    "Cargo.toml": [
      "[package]",
      'name = "scan_demo"',
      "[features]",
      "default = []",
      "plant = []",
      "",
    ].join("\n"),
    "src/lib.rs": [
      '#[cfg(feature = "plant")]',
      "pub mod gated_sub;",
      "",
      "pub fn target_op(x: u32) -> u32 { x }",
      "",
      '#[cfg(feature = "plant")]',
      "pub fn caller_variants<T>(xs: Vec<u32>) {",
      "    use crate::target_op;",
      "    let _a = target_op(1);",
      "    let _b = crate::target_op::<u32>(2);",
      "    let _c: Vec<_> = xs.into_iter().map(target_op).collect();",
      "    let _d = crate::target_op;",
      "    let _not_call = obj.target_op;",
      '    let _decoy = "target_op(99)";',
      "    // target_op(88)",
      "    /* nested /* target_op(77) */ */",
      "}",
      "",
    ].join("\n"),
    "src/gated_sub.rs": [
      "use crate::target_op;",
      "pub fn from_external_mod() -> u32 {",
      "    target_op(42)",
      "}",
      "",
    ].join("\n"),
  });

  const libAbs = path.join(ws, "src/lib.rs");
  const subAbs = path.join(ws, "src/gated_sub.rs");
  const res = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    targetFile: libAbs,
    targetDefLine0: 3,
    targetSymbol: "target_op",
    mode: "callers",
    activeSites: new Set(),
    noTests: false,
    includeWindows: true,
    contextLines: 1,
  });

  const matched = res.candidates.map((c) => `${path.basename(c.file)}:${c.line}`);
  assert.deepStrictEqual(matched, [
    "gated_sub.rs:3",
    "lib.rs:9",
    "lib.rs:10",
    "lib.rs:11",
    "lib.rs:12",
  ]);
  assert.ok(res.candidates.every((c) => c.window && c.window.text.includes(c.snippet)));

  // Active site deduplication removes already-known LSP lines.
  const deduped = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    targetFile: libAbs,
    targetDefLine0: 3,
    targetSymbol: "target_op",
    mode: "callers",
    activeSites: new Set([`${subAbs}\u00003`]),
    noTests: false,
    includeWindows: false,
    contextLines: 0,
  });
  assert.ok(!deduped.candidates.some((c) => c.file === subAbs && c.line === 3));
  assert.ok(deduped.candidates.every((c) => c.window === undefined));

  // Large >2 MB `.rs` file is skipped cleanly and counted in skippedFiles.
  fs.writeFileSync(path.join(ws, "src/huge.rs"), "//" + "x".repeat(2 * 1024 * 1024 + 32) + "\n");
  const withHuge = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    targetFile: libAbs,
    targetDefLine0: 3,
    targetSymbol: "nonexistent_symbol",
    mode: "callers",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 0,
  });
  assert.strictEqual(withHuge.skippedFiles, 1);
  assert.strictEqual(withHuge.candidates.length, 0);
});

test("callersWithExtractor & refsWithExtractor refuse provenZero: true when inactive candidates or target-inside-inactive-cfg exist", async () => {
  const ws = mkTmp("c88-core-");
  const libRel = "src/lib.rs";
  const libSrc = [
    "pub fn active_fn() {}",
    "",
    '#[cfg(feature = "fault_x")]',
    "pub fn gated_fn() {",
    "    active_fn();",
    "}",
    "",
    '#[cfg(feature = "fault_x")]',
    "pub fn call_gated() {",
    "    gated_fn();",
    "}",
    "",
  ].join("\n");
  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "demo"\n[features]\ndefault = []\nfault_x = []\n',
    [libRel]: libSrc,
  });

  const libAbs = path.join(ws, libRel);
  const libUri = pathToFileURL(libAbs).href;
  const docSymbols = [
    {
      name: "active_fn",
      kind: 12,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 21 } },
      selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 16 } },
      children: [],
    },
    {
      name: "gated_fn",
      kind: 12,
      range: { start: { line: 3, character: 0 }, end: { line: 5, character: 1 } },
      selectionRange: { start: { line: 3, character: 7 }, end: { line: 3, character: 15 } },
      children: [],
    },
  ];

  const fakeExtractor = {
    documentSymbols: async (uri) => (uri === libUri ? docSymbols : []),
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async (cursor) =>
      cursor.line === 0
        ? [
            {
              name: "active_fn",
              kind: 12,
              uri: libUri,
              range: docSymbols[0].range,
              selectionRange: docSymbols[0].selectionRange,
            },
          ]
        : [],
    incomingCalls: async () => [],
    references: async () => [],
    isAlive: () => true,
  };

  // 1. Active target with 0 active callers and 1 inactive candidate -> provenZero: false
  const cActive = await mod.callersWithExtractor(fakeExtractor, {
    file: libAbs,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "active_fn" },
    usages: false,
    reach: false,
    maxCallers: 50,
  });
  assert.strictEqual(cActive.status, "ok");
  assert.strictEqual(cActive.result.provenZero, false);
  assert.ok(cActive.result.unverifiedReason.includes("fault_x"));
  assert.strictEqual(cActive.result.inactiveCfgCandidates.length, 1);
  assert.strictEqual(cActive.result.inactiveCfgCandidates[0].line, 5);

  const text = mod.formatCallersText(cActive.result, ws);
  assert.ok(text.includes("--- inactive #[cfg(feature)] candidates (1) ---"));
  assert.ok(text.includes('src/lib.rs:5  [feature = "fault_x"]  | active_fn();'));

  const warnings = mod.inactiveFeatureWarningsFor(cActive.result.inactiveCfgCandidates);
  assert.strictEqual(warnings.length, 1);
  assert.ok(warnings[0].includes("fault_x"));

  // 2. Target inside inactive #[cfg(feature = "fault_x")] (prepareCallHierarchy returns [])
  const cGated = await mod.callersWithExtractor(fakeExtractor, {
    file: libAbs,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "gated_fn" },
    usages: true,
    reach: false,
    maxCallers: 50,
  });
  assert.strictEqual(cGated.status, "ok");
  assert.strictEqual(cGated.result.provenZero, false);
  assert.ok(cGated.result.unverifiedReason.includes("fault_x"));
  assert.strictEqual(cGated.result.inactiveCfgCandidates.length, 1);
  assert.strictEqual(cGated.result.inactiveCfgCandidates[0].line, 10);
  assert.ok(cGated.result.inactiveCfgCandidates[0].window.text.includes("gated_fn();"));

  // 3. refsWithExtractor on active_fn with 0 active refs & 1 inactive ref
  const rActive = await mod.refsWithExtractor(fakeExtractor, {
    file: libAbs,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "active_fn" },
  });
  assert.strictEqual(rActive.status, "ok");
  assert.strictEqual(rActive.result.provenZero, false);
  assert.ok(rActive.result.unverifiedReason.includes("fault_x"));
  assert.strictEqual(rActive.result.inactiveCfgCandidates.length, 1);
  const refsText = mod.formatRefsText(rActive.result, ws);
  assert.ok(refsText.includes("--- inactive #[cfg(feature)] candidates (1) ---"));

  // 4. packWithExtractor preserves inactiveCfgCandidates & provenZero: false
  const packOut = await mod.packWithExtractor(
    {
      documentSymbols: fakeExtractor.documentSymbols,
      callers: (p) => mod.callersWithExtractor(fakeExtractor, p),
    },
    {
      file: libAbs,
      languageId: "rust",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "active_fn" },
      budget: 2000,
      maxTypes: 4,
      maxLines: 0,
      maxCallers: 15,
      noShapes: true,
      noReach: true,
      noCallers: false,
      usages: false,
    },
  );
  assert.strictEqual(packOut.status, "ok");
  assert.strictEqual(packOut.result.callers.provenZero, false);
  assert.strictEqual(packOut.result.callers.inactiveCfgCandidates.length, 1);
  const packText = mod.formatPackText(packOut.result, ws);
  assert.ok(packText.includes("--- inactive #[cfg(feature)] candidates (1) ---"));
});

// ---------------------------------------------------------------------------
// 4. Short `--lang` alias parser & batch outcome builders
// ---------------------------------------------------------------------------

test("parseLanguageFlag accepts canonical names and case-insensitive short aliases while rejecting invalid and prototype keys", () => {
  const rows = [
    ["rs", "rust"],
    ["RS", "rust"],
    ["rust", "rust"],
    ["ts", "typescript"],
    ["TS", "typescript"],
    ["typescript", "typescript"],
    ["tsx", "typescriptreact"],
    ["js", "javascript"],
    ["JS", "javascript"],
    ["javascript", "javascript"],
    ["jsx", "javascriptreact"],
    ["py", "python"],
    ["PY", "python"],
    ["python", "python"],
    ["cs", "csharp"],
    ["CS", "csharp"],
    ["csharp", "csharp"],
    ["go", "go"],
    ["  Rs  ", "rust"],
    ["", undefined],
    ["bogus", undefined],
    ["__proto__", undefined],
    ["constructor", undefined],
    ["toString", undefined],
  ];

  for (const [input, expected] of rows) {
    assert.strictEqual(mod.parseLanguageFlag(input), expected, `parseLanguageFlag(${JSON.stringify(input)})`);
  }
});

test("buildBatchCallersOutcome and buildBatchRefsOutcome enforce exit 0 on partial success and exit 2 when all fail", () => {
  const ws = "/tmp/fake-ws";
  const okCaller = {
    symbol: "alpha",
    file: "/tmp/fake-ws/src/a.ts",
    line: 1,
    languageId: "typescript",
    callers: [],
    blastCount: 0,
    provenZero: true,
    truncated: false,
  };
  const partialC = mod.buildBatchCallersOutcome({
    items: [
      { target: "src/a.ts::alpha", ok: true, result: okCaller },
      { target: "src/a.ts::missing", ok: false, error: { code: "not-found", message: "missing" } },
    ],
    workspaceRoot: ws,
    started: Date.now(),
  });
  assert.strictEqual(partialC.exitCode, 0);
  assert.strictEqual(partialC.envelope.ok, true);
  assert.strictEqual(partialC.envelope.result.batch, true);
  assert.ok(partialC.text.includes("\n---\n"));

  const allFailC = mod.buildBatchCallersOutcome({
    items: [
      { target: "src/a.ts::m1", ok: false, error: { code: "not-found", message: "m1" } },
      { target: "src/a.ts::m2", ok: false, error: { code: "usage", message: "m2" } },
    ],
    workspaceRoot: ws,
    started: Date.now(),
  });
  assert.strictEqual(allFailC.exitCode, 2);
  assert.strictEqual(allFailC.envelope.ok, false);
  assert.strictEqual(allFailC.envelope.error.code, "not-found");
  assert.strictEqual(allFailC.envelope.result.batch, true);

  const allFailR = mod.buildBatchRefsOutcome({
    items: [{ target: "src/a.ts::m1", ok: false, error: { code: "not-found", message: "m1" } }],
    workspaceRoot: ws,
    started: Date.now(),
  });
  assert.strictEqual(allFailR.exitCode, 2);
  assert.strictEqual(allFailR.envelope.ok, false);
  assert.strictEqual(allFailR.envelope.result.batch, true);
});

// ---------------------------------------------------------------------------
// 5. `resolveCallableTarget` top-level bare-name tie-breaker parity
// ---------------------------------------------------------------------------

test("resolveCallableTarget resolves bare top-level fn over impl method while keeping member-vs-member and top-vs-top ambiguous", async () => {
  const ws = mkTmp("c88-res-");
  const file = path.join(ws, "open_headers.rs");
  const src = [
    "pub struct LogCheck;",
    "impl LogCheck {",
    "    pub fn holds(&self) -> bool { true }",
    "}",
    "pub fn holds(x: bool) -> bool { x }",
    "pub struct Alpha;",
    "impl Alpha { pub fn run(&self) {} }",
    "pub struct Beta;",
    "impl Beta { pub fn run(&self) {} }",
    "#[cfg(unix)] pub fn dup() {}",
    "#[cfg(windows)] pub fn dup() {}",
    "",
  ].join("\n");
  fs.writeFileSync(file, src, "utf8");
  const uri = pathToFileURL(file).href;

  const mkR = (l, sc, ec) => ({ start: { line: l, character: sc }, end: { line: l, character: ec } });
  const symbols = [
    {
      name: "impl LogCheck",
      kind: 5,
      range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
      selectionRange: mkR(1, 5, 13),
      children: [{ name: "holds", kind: 6, range: mkR(2, 4, 40), selectionRange: mkR(2, 11, 16), children: [] }],
    },
    { name: "holds", kind: 12, range: mkR(4, 0, 35), selectionRange: mkR(4, 7, 12), children: [] },
    {
      name: "impl Alpha",
      kind: 5,
      range: mkR(6, 0, 35),
      selectionRange: mkR(6, 5, 10),
      children: [{ name: "run", kind: 6, range: mkR(6, 13, 33), selectionRange: mkR(6, 20, 23), children: [] }],
    },
    {
      name: "impl Beta",
      kind: 5,
      range: mkR(8, 0, 34),
      selectionRange: mkR(8, 5, 9),
      children: [{ name: "run", kind: 6, range: mkR(8, 12, 32), selectionRange: mkR(8, 19, 22), children: [] }],
    },
    { name: "dup", kind: 12, range: mkR(9, 0, 28), selectionRange: mkR(9, 20, 23), children: [] },
    { name: "dup", kind: 12, range: mkR(10, 0, 31), selectionRange: mkR(10, 23, 26), children: [] },
  ];

  const ex = { documentSymbols: async (u) => (u === uri ? symbols : []) };

  // Bare `holds` resolves to top-level fn holds (line 5)
  const bareHolds = await mod.resolveCallableTarget(ex, file, { kind: "symbol", symbolSpec: "holds" }, "lsp", "rust");
  assert.strictEqual(bareHolds.status, "ok");
  assert.strictEqual(bareHolds.target.defLine, 5);

  // Qualified `LogCheck::holds` resolves to method (line 3)
  const qualHolds = await mod.resolveCallableTarget(
    ex,
    file,
    { kind: "symbol", symbolSpec: "LogCheck::holds" },
    "lsp",
    "rust",
  );
  assert.strictEqual(qualHolds.status, "ok");
  assert.strictEqual(qualHolds.target.defLine, 3);

  // Member-vs-member `run` stays ambiguous
  const ambigRun = await mod.resolveCallableTarget(ex, file, { kind: "symbol", symbolSpec: "run" }, "lsp", "rust");
  assert.strictEqual(ambigRun.status, "ambiguous");
  assert.strictEqual(ambigRun.candidates.length, 2);

  // Two top-level `dup` stay ambiguous
  const ambigDup = await mod.resolveCallableTarget(ex, file, { kind: "symbol", symbolSpec: "dup" }, "lsp", "rust");
  assert.strictEqual(ambigDup.status, "ambiguous");
  assert.strictEqual(ambigDup.candidates.length, 2);
});

// ---------------------------------------------------------------------------
// 6. `computeSymbolBodySpan` sibling one-line declaration over-capture guard
// ---------------------------------------------------------------------------

test("computeSymbolBodySpan never over-captures preceding sibling declarations while keeping pure trivia across languages", () => {
  const rows = [
    {
      label: "Rust compact #[inline] pub fn sibling before target",
      lang: "rust",
      lines: [
        "impl WalSeq {",
        "    #[inline] pub fn prev(&self) -> u64 { self.0 }",
        "    pub fn span_at(&self) -> u64 { self.0 + 1 }",
        "}",
      ],
      symbol: "span_at",
      defLine: 3,
      rangeStartLine: 3,
      rangeEndLine: 3,
      expectedStart: 3,
      expectedEnd: 3,
    },
    {
      label: "Rust compact #[inline] sibling before doc + #[inline] + target",
      lang: "rust",
      lines: [
        "impl WalSeq {",
        "    #[inline] pub fn prev(&self) -> u64 { self.0 }",
        "    /// Doc for next",
        "    #[inline]",
        "    pub fn next(&self) -> u64 { self.0 + 1 }",
        "}",
      ],
      symbol: "next",
      defLine: 5,
      rangeStartLine: 5,
      rangeEndLine: 5,
      expectedStart: 3,
      expectedEnd: 5,
    },
    {
      label: "Rust compact sibling before multi-line #[allow(...)] attribute",
      lang: "rust",
      lines: [
        "impl WalSeq {",
        "    #[inline] pub fn prev(&self) -> u64 { self.0 }",
        "    #[allow(",
        "        dead_code",
        "    )]",
        "    pub fn next(&self) -> u64 { self.0 + 1 }",
        "}",
      ],
      symbol: "next",
      defLine: 6,
      rangeStartLine: 6,
      rangeEndLine: 6,
      expectedStart: 3,
      expectedEnd: 6,
    },
    {
      label: "Rust inline block comment + sibling fn does not leak",
      lang: "rust",
      lines: [
        "/* note */ pub fn prev() -> u64 { 1 }",
        "pub fn target() -> u64 { 2 }",
      ],
      symbol: "target",
      defLine: 2,
      rangeStartLine: 2,
      rangeEndLine: 2,
      expectedStart: 2,
      expectedEnd: 2,
    },
    {
      label: "C# compact [Fact] sibling method before target",
      lang: "csharp",
      lines: [
        "class C {",
        "    [Fact] public void Prev() => Foo();",
        "    public void Target() { Bar(); }",
        "}",
      ],
      symbol: "Target",
      defLine: 3,
      rangeStartLine: 3,
      rangeEndLine: 3,
      expectedStart: 3,
      expectedEnd: 3,
    },
    {
      label: "TypeScript inline JSDoc + sibling fn before multi-line decorator + target",
      lang: "typescript",
      lines: [
        "class Svc {",
        "  /** prev */ prev() { return 1; }",
        "  @Memo({",
        "    ttl: 5,",
        "  })",
        "  target() { return 2; }",
        "}",
      ],
      symbol: "target",
      defLine: 6,
      rangeStartLine: 6,
      rangeEndLine: 6,
      expectedStart: 3,
      expectedEnd: 6,
    },
    {
      label: "Python inline decorator + sibling def does not leak",
      lang: "python",
      lines: [
        "@dec def prev(): pass",
        "def target():",
        "    return 1",
      ],
      symbol: "target",
      defLine: 2,
      rangeStartLine: 2,
      rangeEndLine: 3,
      expectedStart: 2,
      expectedEnd: 3,
    },
  ];

  for (const row of rows) {
    const res = mod.computeSymbolBodySpan(row.lines, {
      symbol: row.symbol,
      defLine: row.defLine,
      rangeStartLine: row.rangeStartLine,
      rangeEndLine: row.rangeEndLine,
      isCallable: true,
      languageId: row.lang,
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(res.startLine, row.expectedStart, `${row.label}: startLine\nbody:\n${res.body}`);
    assert.strictEqual(res.endLine, row.expectedEnd, `${row.label}: endLine\nbody:\n${res.body}`);
  }
});

// ---------------------------------------------------------------------------
// 7. Carryover P2c-F1 (Rust `<` vs `>`) & P2c-F2 (C# 11 switch list patterns)
// ---------------------------------------------------------------------------

test("P2c-F1: Rust #[cfg(test)] arms/elements with `<` never swallow production lines containing `>`, while real generics stay isTest: true", () => {
  const lines = [
    "pub fn check(s: &S, n: usize) -> usize {",
    "    match n {",
    "        #[cfg(test)] x if x < 10 => s.seal_spare,",
    "        x if x > 20 => s.seal_spare,",
    "        _ => 0,",
    "    }",
    "}",
    "pub fn arr_no_and(s: &S, n: usize) -> usize {",
    "    let xs = [",
    "        #[cfg(test)] n < 10,",
    "        n > 20 && s.seal_spare == 1,",
    "        #[cfg(test)] n < 5,",
    "        n >= 30 && s.seal_spare == 2,",
    "        #[cfg(test)] a < b,",
    "        c > (d + s.seal_spare),",
    "    ];",
    "    xs.len()",
    "}",
    "pub struct Bag {",
    "    #[cfg(test)] pub map: HashMap<String, Vec<u8>>,",
    "    pub prod_field: usize,",
    "}",
    "pub fn turbo() {",
    "    #[cfg(test)] let _v = iter.collect::<Vec<u8>>();",
    "    let _prod = s.seal_spare;",
    "}",
  ];

  const isTestAt = (line1) =>
    mod.isTestReferenceSite({
      languageId: "rust",
      filePath: "/tmp/ws/src/p2cf1.rs",
      workspaceRoot: "/tmp/ws",
      inWorkspace: true,
      lines,
      line0: line1 - 1,
    });

  // #[cfg(test)] lines -> isTest: true
  for (const ln of [3, 10, 12, 14, 20, 24]) {
    assert.strictEqual(isTestAt(ln), true, `line ${ln} (${lines[ln - 1].trim()}) must be isTest: true`);
  }
  // Production lines following `<` comparisons or generic fields -> isTest: false
  for (const ln of [4, 11, 13, 15, 21, 25]) {
    assert.strictEqual(isTestAt(ln), false, `line ${ln} (${lines[ln - 1].trim()}) must be isTest: false`);
  }
});

test("P2c-F2: C# 11 switch list-pattern arms (when/or/and/is/var) are never classified as test methods, while real [Fact]/[Test] methods are", () => {
  const lines = [
    "public static class Pricing {",
    "    private const int Fact = 1;",
    "    private const int Test = 2;",
    "    public static decimal Compute(int[] tags, Order order) => tags switch {",
    "        [Fact] when order.Total > 0 => order.Total,",
    "        [Fact] when Check(order.Total) => order.Total + 1m,",
    "        [Test] or [Fact] => order.Total * 2m,",
    "        [Fact] and [> 0] => order.Total * 3m,",
    "        [Fact] var xs => Helper(order.Total),",
    "        _ => order.Total * 0.5m,",
    "    };",
    "    public static bool Probe(int[] tags) => tags is [Fact] is true;",
    "    [Fact] public void ExprTest() => Helper(order.Total);",
    "    [Theory, InlineData(1)]",
    "    public void GenericExprTest<T, U>(T a, U b) =>",
    "        Helper(order.Total);",
    "    [Test]",
    "    public void BlockTest() {",
    "        Helper(order.Total);",
    "    }",
    "}",
  ];

  const spans = mod.findCSharpTestMethodSpans(lines, "/tmp/ws/Pricing.cs");
  const isTestAt = (line1) => spans.some((s) => line1 - 1 >= s.startLine0 && line1 - 1 <= s.endLine0);

  // All C# 11 list pattern switch arms & `is` check -> isTest: false
  for (const ln of [5, 6, 7, 8, 9, 10, 12]) {
    assert.strictEqual(isTestAt(ln), false, `line ${ln} (${lines[ln - 1].trim()}) must be isTest: false`);
  }
  // Real expression-bodied and block-bodied test methods -> isTest: true
  for (const ln of [13, 15, 16, 18, 19]) {
    assert.strictEqual(isTestAt(ln), true, `line ${ln} (${lines[ln - 1].trim()}) must be isTest: true`);
  }
});

// ---------------------------------------------------------------------------
// 8. Loop 2 Regressions (P1-F1..F5, P1-F7..F10)
// ---------------------------------------------------------------------------

test("P1-F1 regression: findRustInactiveCfgSpans covers struct patterns, guards, or-patterns, while-let/for, slice/tuple patterns, parens, and closures without swallowing sibling statements", () => {
  const active = new Set();
  const inactive = new Set(["feat_off"]);
  const lines = [
    "pub fn all_forms(msg: Msg, slice: &[u64], pair: (u64, u64), flag: bool) {",
    "    match msg {",
    '        #[cfg(feature = "feat_off")]',
    "        Msg::Write { seq } => { target(seq) }",
    '        #[cfg(feature = "feat_off")]',
    "        Msg::Write { seq } if seq > 0 => { target(seq) }",
    '        #[cfg(feature = "feat_off")]',
    "        Msg::Write { seq } | Msg::Read { seq } => { target(seq) }",
    "        _ => 0,",
    "    };",
    '    #[cfg(feature = "feat_off")]',
    "    if let Msg::Write { seq } = msg {",
    "        target(seq);",
    "    } else if let Msg::Write { seq } = msg {",
    "        target(seq);",
    "    }",
    '    #[cfg(feature = "feat_off")]',
    "    while let Msg::Write { seq } = next() {",
    "        target(seq);",
    "    }",
    '    #[cfg(feature = "feat_off")]',
    "    for Msg::Write { seq } in msgs {",
    "        target(seq);",
    "    }",
    "    match slice {",
    '        #[cfg(feature = "feat_off")]',
    "        [1, x] => target(*x),",
    "        _ => 0,",
    "    };",
    "    match pair {",
    '        #[cfg(feature = "feat_off")]',
    "        (a, b) => target(a),",
    "        _ => 0,",
    "    };",
    '    #[cfg(feature = "feat_off")]',
    "    (target(7));",
    "    let fs = [",
    '        #[cfg(feature = "feat_off")]',
    "        |a, b| target(a + b),",
    '        #[cfg(feature = "feat_off")]',
    "        move |a, b| { target(a + b) },",
    '        #[cfg(feature = "feat_off")]',
    "        || target(0),",
    "    ];",
    '    #[cfg(feature = "feat_off")]',
    "    my_macro! { target(1); }",
    "    if flag { prod_target(2); }",
    "}",
  ];
  const spans = mod.findRustInactiveCfgSpans(lines, active, inactive);
  const covered = (line1) => spans.some((s) => line1 - 1 >= s.startLine0 && line1 - 1 <= s.endLine0);

  for (const [label, ln] of [
    ["match struct pattern", 4],
    ["match struct pattern + guard", 6],
    ["match struct or-pattern", 8],
    ["if let struct pattern", 13],
    ["else if let struct pattern", 15],
    ["while let struct pattern", 19],
    ["for struct pattern", 23],
    ["slice pattern", 27],
    ["tuple pattern", 32],
    ["parenthesized stmt", 36],
    ["multi-param closure", 39],
    ["move block closure", 41],
    ["zero-arg closure", 43],
    ["macro block", 46],
  ]) {
    assert.strictEqual(covered(ln), true, `${label} (line ${ln}) must be covered by inactive span`);
  }
  assert.strictEqual(covered(9), false, "wildcard production match arm line 9 must NOT be covered");
  assert.strictEqual(covered(47), false, "production if-statement line 47 after macro block must NOT be swallowed");
});

test("P1-F2 regression: active-only crate detects #[cfg(not(feature))] and parseCargoTomlFeatures retains implicit optional dep defaults", () => {
  const activeOnly = new Set(["metrics"]);
  const emptyInactive = new Set();
  const src = [
    '#[cfg(not(feature = "metrics"))]',
    "pub fn fallback() { target(); }",
  ];
  const spans = mod.findRustInactiveCfgSpans(src, activeOnly, emptyInactive);
  assert.strictEqual(spans.length, 1);
  assert.strictEqual(spans[0].definiteInactive, true);

  const cargo = {
    workspaceRoot: "/ws",
    inactiveFeatures: ["metrics"],
    crates: [
      { crateDir: "/ws/crates/a", manifestPath: "/ws/crates/a/Cargo.toml", declared: ["metrics"], active: ["metrics"], inactive: [] },
      { crateDir: "/ws/crates/b", manifestPath: "/ws/crates/b/Cargo.toml", declared: ["metrics"], active: [], inactive: ["metrics"] },
    ],
  };
  assert.strictEqual(
    mod.isSiteInDefiniteInactiveRustCfg({
      filePath: "/ws/crates/a/src/lib.rs",
      lines: src,
      line0: 1,
      char0: 20,
      cargoFeatures: cargo,
    }),
    true,
    "isSiteInDefiniteInactiveRustCfg must evaluate #[cfg(not(feature = \"metrics\"))] even when crate has 0 local inactive features",
  );

  const parsed = mod.parseCargoTomlFeatures(
    '[package]\nname = "a"\n[dependencies]\nserde = { version = "1", optional = true }\n[features]\ndefault = ["serde", "dep:hidden"]\nextra = []\n',
  );
  assert.deepStrictEqual(parsed.active, ["serde"]);
  assert.deepStrictEqual(parsed.inactive, ["extra"]);
});

test("P1-F3 & P1-F7 regression: external mod propagation covers #![cfg], inline mod stacks, #[path], nested all(..., test, ...), and split #[cfg(test)] without misclassifying not(test) or any(test)", () => {
  const ws = mkTmp("c88-f3f7-");
  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "f3f7"\n[features]\ndefault = []\nfeat_plant = []\n',
    "src/lib.rs": [
      "pub mod inner_attr_root;",
      '#[cfg(feature = "feat_plant")]',
      "pub mod inline_outer {",
      "    pub mod inline_child;",
      '    #[path = "custom_alt.rs"]',
      "    pub mod alt_child;",
      "}",
      '#[cfg(all(unix, all(test, feature = "feat_plant")))]',
      "mod nested_test_mod;",
      "#[cfg(test)]",
      "mod split_tests {",
      '    #[cfg(feature = "feat_plant")]',
      "    mod split_child;",
      "}",
      '#[cfg(all(not(test), feature = "feat_plant"))]',
      "mod prod_not_cfg_t;",
      '#[cfg(any(test, feature = "feat_plant"))]',
      "mod maybe_prod;",
      "pub fn target() -> u64 { 1 }",
      "",
    ].join("\n"),
    "src/inner_attr_root.rs": [
      '#! [cfg(feature = "feat_plant")]',
      "// mod comment_decoy;",
      'const _S: &str = "mod str_decoy;";',
      "pub mod deep;",
      "",
    ].join("\n"),
    "src/inner_attr_root/deep.rs": "pub mod leaf;\n",
    "src/inner_attr_root/deep/leaf.rs": "pub fn f() -> u64 { crate::target() }\n",
    "src/inline_outer/inline_child.rs": "pub fn f() -> u64 { crate::target() }\n",
    "src/inline_outer/custom_alt.rs": "pub fn f() -> u64 { crate::target() }\n",
    "src/nested_test_mod.rs": "pub fn f() -> u64 { crate::target() }\n",
    "src/split_tests/split_child.rs": "pub fn f() -> u64 { crate::target() }\n",
    "src/prod_not_cfg_t.rs": "pub fn f() -> u64 { crate::target() }\n",
    "src/maybe_prod.rs": "pub fn f() -> u64 { crate::target() }\n",
  });

  const scanAll = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: path.join(ws, "src/lib.rs"),
    targetDefLine0: 18,
    targetSymbol: "target",
    mode: "callers",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 1,
  });
  const byRel = new Map(
    scanAll.candidates.map((c) => [path.relative(ws, c.file).split(path.sep).join("/"), c.isTest]),
  );
  assert.strictEqual(byRel.get("src/inner_attr_root/deep/leaf.rs"), false);
  assert.strictEqual(byRel.get("src/inline_outer/inline_child.rs"), false);
  assert.strictEqual(byRel.get("src/inline_outer/custom_alt.rs"), false);
  assert.strictEqual(byRel.get("src/nested_test_mod.rs"), true);
  assert.strictEqual(byRel.get("src/split_tests/split_child.rs"), true);
  assert.strictEqual(byRel.get("src/prod_not_cfg_t.rs"), false);
  assert.strictEqual(byRel.get("src/maybe_prod.rs"), false);

  const scanNoTests = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: path.join(ws, "src/lib.rs"),
    targetDefLine0: 18,
    targetSymbol: "target",
    mode: "callers",
    activeSites: new Set(),
    noTests: true,
    includeWindows: false,
    contextLines: 1,
  });
  assert.strictEqual(scanNoTests.filteredTestCount, 2);
  assert.strictEqual(scanNoTests.candidates.every((c) => c.isTest === false), true);
});

test("P1-F4 regression: inactiveCfgCandidates enforces maxWindowBytes & pack --budget (including ultra-tight budget warning preservation)", async () => {
  const ws = mkTmp("c88-f4-");
  const bodyCalls = [];
  for (let i = 0; i < 120; i++) {
    bodyCalls.push(`    let _v${i} = target(${i}, "long_padding_for_budget_ceiling_test_case_${i}");`);
  }
  const libRs = [
    "pub fn target(n: usize, s: &str) -> usize { n + s.len() }",
    '#[cfg(feature = "feat_plant")]',
    "pub fn big() {",
    ...bodyCalls,
    "}",
    "",
  ].join("\n");
  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "f4"\n[features]\ndefault = []\nfeat_plant = []\n',
    "src/lib.rs": libRs,
  });
  const libFile = path.join(ws, "src/lib.rs");
  const libUri = pathToFileURL(libFile).href;

  // Both includeWindows: true and includeWindows: false respect maxWindowBytes strictly.
  for (const includeWindows of [true, false]) {
    const scan = mod.scanInactiveRustFeatureCandidates({
      workspaceRoot: ws,
      projectRoot: ws,
      targetFile: libFile,
      targetDefLine0: 0,
      targetSymbol: "target",
      mode: "callers",
      activeSites: new Set(),
      noTests: false,
      includeWindows,
      contextLines: 1,
      maxWindowBytes: 1024,
    });
    const renderedBytes = Buffer.byteLength(mod.formatInactiveCfgCandidatesLines(scan.candidates, ws).join("\n"), "utf8");
    assert.ok(renderedBytes <= 1024, `includeWindows=${includeWindows}: rendered ${renderedBytes} B > 1024 B`);
    assert.ok(scan.truncatedCount > 0, `includeWindows=${includeWindows}: expected truncatedCount > 0`);
    assert.deepStrictEqual(scan.truncatedFeatures, ["feat_plant"]);
  }

  const fake = {
    documentSymbols: async () => [
      {
        name: "target",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 58 } },
        selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } },
      },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async (cursor) => [
      {
        name: "target",
        kind: 12,
        uri: cursor.uri,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 58 } },
        selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } },
      },
    ],
    incomingCalls: async () => [],
    references: async () => [],
  };
  fake.callers = (p) => mod.callersWithExtractor(fake, p);

  // Refs respects default shell-safe ceiling (< 10 KB) and reports truncated: true.
  const refsOut = await mod.refsWithExtractor(fake, {
    file: libFile,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    budget: 2000,
  });
  assert.strictEqual(refsOut.status, "ok");
  assert.strictEqual(refsOut.result.provenZero, false);
  assert.strictEqual(refsOut.result.truncated, true);
  assert.ok(Buffer.byteLength(mod.formatRefsText(refsOut.result, ws), "utf8") < 10240);

  // Pack ultra-tight budget (20 tokens): drops all inactive candidates cleanly while
  // keeping budget.truncated, provenZero: false, unverifiedReason, and warning!
  const tightPack = await mod.packWithExtractor(fake, {
    file: libFile,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    budget: 20,
    maxTypes: 4,
    maxLines: 0,
    maxCallers: 15,
    noShapes: true,
    noReach: true,
    noCallers: false,
    usages: false,
  });
  assert.strictEqual(tightPack.status, "ok");
  assert.strictEqual(tightPack.result.budget.truncated, true);
  assert.strictEqual(tightPack.result.callers.provenZero, false);
  assert.strictEqual(tightPack.result.callers.inactiveCfgCandidates, undefined);
  assert.ok(
    tightPack.result.budget.dropped.some((d) => d.section === "callers" && d.name === "inactiveCfgCandidates" && d.cause === "budget"),
    `expected inactiveCfgCandidates budget drop in ${JSON.stringify(tightPack.result.budget.dropped)}`,
  );
  const fallbackWarnings = mod.inactiveFeatureWarningsFor(
    tightPack.result.callers.inactiveCfgCandidates,
    tightPack.result.callers.unverifiedReason,
  );
  assert.strictEqual(fallbackWarnings.length, 1);
  assert.ok(fallbackWarnings[0].includes("feat_plant"));
  assert.ok(libUri.startsWith("file://"));
});

test("P1-F5 regression: skipRustAngleBracketsSafe rejects >>, <<, and unary/block comparison followers across both #[cfg(test)] and #[cfg(feature)] while preserving turbofish struct literals", () => {
  const lines = [
    "pub fn check(a: i32, b: i32, p: &i32, x: &i32) -> [bool; 7] {",
    "    [",
    '        #[cfg(feature = "feat_off")] a < 10,',
    "        b > -1 && prod_a() > 0,",
    '        #[cfg(feature = "feat_off")] a < 10,',
    "        b >> 1 == prod_b(),",
    '        #[cfg(feature = "feat_off")] a < 10,',
    "        b > *p && prod_c() > 0,",
    '        #[cfg(feature = "feat_off")] a < 10,',
    "        b > &x && prod_d() > 0,",
    '        #[cfg(feature = "feat_off")] a < 10,',
    "        b > { prod_e() },",
    '        #[cfg(feature = "feat_off")] a << 2,',
    "        b > 1 && prod_f() > 0,",
    '        #[cfg(feature = "feat_off")] Foo::<u32> { val: gated_g() },',
    "    ]",
    "}",
  ];
  const spans = mod.findRustInactiveCfgSpans(lines, new Set(), new Set(["feat_off"]));
  const inInactive = (ln1) => spans.some((s) => ln1 - 1 >= s.startLine0 && ln1 - 1 <= s.endLine0);
  for (const prodLn of [4, 6, 8, 10, 12, 14]) {
    assert.strictEqual(inInactive(prodLn), false, `production line ${prodLn} must NOT be swallowed`);
  }
  assert.strictEqual(inInactive(15), true, "turbofish struct literal line 15 must remain in inactive span");
});

test("P1-F8 regression: Rust 2024 use<'a>/use<> keeps calls visible while real use imports are skipped, and extractCandidateFeatureNames parses raw strings without decoy bleed", () => {
  const ws = mkTmp("c88-f8-");
  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "f8"\nedition = "2024"\n[features]\ndefault = []\nfeat_plant = []\n',
    "src/lib.rs": [
      "pub fn target<'a>(s: &'a str) -> impl Iterator<Item = char> + use<'a> { s.chars() }",
      '#[cfg(feature = "feat_plant")]',
      "pub fn call_capture_empty(s: &str) -> impl Copy + use<> {",
      "    use crate::target;",
      "    let _ = target(s);",
      "    0u8",
      "}",
      '#[cfg(feature = "feat_plant")]',
      "pub fn call_tail<'a>(s: &'a str) -> impl Iterator<Item = char> + use<'a> {",
      "    target(s)",
      "}",
      "",
    ].join("\n"),
  });
  const scan = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: path.join(ws, "src/lib.rs"),
    targetDefLine0: 0,
    targetSymbol: "target",
    mode: "callers",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 1,
  });
  assert.deepStrictEqual(
    scan.candidates.map((c) => c.line),
    [5, 10],
    `expected call lines [5, 10] (skipping use import line 4); got ${JSON.stringify(scan.candidates)}`,
  );

  const extracted = mod.extractCandidateFeatureNames([
    {
      file: "/ws/src/lib.rs",
      line: 1,
      featureExpr: 'all(other = "feature = \\"decoy\\"", feature = r"f_r0", feature = r#"f_r1"#, feature = r##"f_r2"##, feature = "f_std")',
      snippet: "target();",
      isTest: false,
    },
  ]);
  assert.deepStrictEqual(extracted, ["f_r0", "f_r1", "f_r2", "f_std"]);
});

test("P1-F9 regression: computeSymbolBodySpan preserves chained/generic/parenthesized decorators, C# verbatim/raw strings, and Rust multi-line strings while still rejecting sibling declarations", () => {
  const rows = [
    {
      label: "Python multi-line chained & parenthesized decorators",
      lang: "python",
      lines: [
        "@dec(1)(2) def prev(): return 0",
        '@app.route(',
        '    "/items"',
        ").get",
        "@(dec_a or dec_b)",
        "def target():",
        "    return 1",
      ],
      symbol: "target",
      defLine: 6,
      rangeStartLine: 6,
      rangeEndLine: 7,
      expectedStart: 2,
    },
    {
      label: "TypeScript generic chained decorator with arrow type arg",
      lang: "typescript",
      lines: [
        "class Svc {",
        "  @dec() prev() { return 0; }",
        '  @factory<Map<string, (x: number) => void>>(1).wrap<Bar>(2)',
        "  target() { return 1; }",
        "}",
      ],
      symbol: "target",
      defLine: 4,
      rangeStartLine: 4,
      rangeEndLine: 4,
      expectedStart: 3,
    },
    {
      label: "C# multi-line verbatim string with doubled quotes and trailing backslash",
      lang: "csharp",
      lines: [
        "class C {",
        '    [Description(@"C:\\")] public int Prev() => 0;',
        '    [Description($@"first ""q"" line',
        '] second line\\")]',
        '    [Tag("""raw\\""")]',
        "    public int Target() => 1;",
        "}",
      ],
      symbol: "Target",
      defLine: 6,
      rangeStartLine: 6,
      rangeEndLine: 6,
      expectedStart: 3,
    },
    {
      label: "Rust multi-line regular string with escaped quotes and closing bracket inside attribute",
      lang: "rust",
      lines: [
        '#[doc = "prev"] pub fn prev() -> u32 { 0 }',
        '#[doc = "line \\"1\\"',
        '] line 2"]',
        "pub fn target() -> u32 { 1 }",
      ],
      symbol: "target",
      defLine: 4,
      rangeStartLine: 4,
      rangeEndLine: 4,
      expectedStart: 2,
    },
  ];
  for (const row of rows) {
    const res = mod.computeSymbolBodySpan(row.lines, {
      symbol: row.symbol,
      defLine: row.defLine,
      rangeStartLine: row.rangeStartLine,
      rangeEndLine: row.rangeEndLine,
      isCallable: true,
      languageId: row.lang,
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(res.startLine, row.expectedStart, `${row.label}: expected startLine=${row.expectedStart}, got ${res.startLine}`);
  }
});

test("P1-F10 regression: resolveCommandFilePath prefers --root over same-named file in unrelated cwd while honoring cwd inside --root", () => {
  const repoA = mkTmp("c88-f10-a-");
  const repoB = mkTmp("c88-f10-b-");
  writeFiles(repoA, { "src/app.ts": "export const a = 1;\n" });
  writeFiles(repoB, {
    "src/app.ts": "export const b = 2;\n",
    "packages/sub/local.ts": "export const s = 3;\n",
  });

  // Unrelated cwd (repoA) + --root repoB -> resolves repoB/src/app.ts
  assert.strictEqual(
    mod.resolveCommandFilePath("src/app.ts", repoA, repoB),
    path.join(repoB, "src/app.ts"),
  );
  // cwd inside --root (repoB/packages/sub) -> resolves cwd-relative file inside --root
  assert.strictEqual(
    mod.resolveCommandFilePath("local.ts", path.join(repoB, "packages/sub"), repoB),
    path.join(repoB, "packages/sub/local.ts"),
  );
  // No --root -> resolves from cwd (repoA)
  assert.strictEqual(
    mod.resolveCommandFilePath("src/app.ts", repoA, undefined),
    path.join(repoA, "src/app.ts"),
  );
  // Absolute path -> returned canonical regardless of cwd/--root
  assert.strictEqual(
    mod.resolveCommandFilePath(path.join(repoA, "src/app.ts"), repoB, repoB),
    path.join(repoA, "src/app.ts"),
  );
});

// ---------------------------------------------------------------------------
// 9. Loop 3 Regressions (P1b-F1..F5)
// ---------------------------------------------------------------------------

test("P1b-F1 regression: awaitingStack preserves outer #[cfg(feature)] let/const/block spans across nested #[cfg(feature)] fields and statements", () => {
  const lines = [
    "pub fn nested() -> u64 {",
    '    #[cfg(feature = "feat_a")]',
    "    let cfg = Config {",
    '        #[cfg(feature = "feat_b")]',
    "        extra: 1,",
    "        value: target(10),",
    "    };",
    '    #[cfg(feature = "feat_a")]',
    "    const VAL: u64 = {",
    '        #[cfg(feature = "feat_b")]',
    "        side_effect();",
    "        target(20)",
    "    };",
    "    prod_after()",
    "}",
  ];
  const spans = mod.findRustInactiveCfgSpans(lines, new Set(), new Set(["feat_a", "feat_b"]));
  const coveredByA = (ln1) =>
    spans.some((s) => s.features.includes("feat_a") && ln1 - 1 >= s.startLine0 && ln1 - 1 <= s.endLine0);
  const coveredAny = (ln1) => spans.some((s) => ln1 - 1 >= s.startLine0 && ln1 - 1 <= s.endLine0);

  assert.strictEqual(coveredByA(6), true, "line 6 (value: target(10)) must remain inside outer feat_a let span");
  assert.strictEqual(coveredByA(12), true, "line 12 (target(20)) must remain inside outer feat_a const block span");
  assert.strictEqual(coveredAny(14), false, "line 14 (prod_after()) must NOT be swallowed");
});

test("P1b-F2 regression: findRustInactiveCfgSpans handles expr-position if/if-let/else, leading <T as U>::path, chained blocks, block binops, and struct-literal match guards without swallowing next statements", () => {
  const lines = [
    "pub fn all(cond: bool, msg: Msg, p: &mut u64) -> u64 {",
    '    #[cfg(feature = "feat_a")]',
    "    return if cond { 1 } else { target(2) };",
    '    #[cfg(feature = "feat_a")]',
    "    return if let Msg::Write { seq } = msg { target(seq) } else { target(0) };",
    '    #[cfg(feature = "feat_a")]',
    "    x = if cond { 1 } else { target(3) };",
    '    #[cfg(feature = "feat_a")]',
    "    <Target as Runner>::run();",
    '    #[cfg(feature = "feat_a")]',
    "    unsafe { get_ctx() }.call(target(40));",
    '    #[cfg(feature = "feat_a")]',
    "    return { 1 } + target(30);",
    '    #[cfg(feature = "feat_a")]',
    "    return { 1 } - target(31);",
    '    #[cfg(feature = "feat_a")]',
    "    unsafe { side(); }",
    "    *p = prod_deref();",
    "    match msg {",
    '        #[cfg(feature = "feat_a")]',
    "        Msg::Write { seq } if Check { val: seq }.ok() => { target(seq) }",
    "        | Msg::Noop => prod_arm(),",
    "    }",
    "}",
  ];
  const text = lines.join("\n");
  const spans = mod.findRustInactiveCfgSpans(lines, new Set(), new Set(["feat_a"]));
  const covered = (ln1) => spans.some((s) => ln1 - 1 >= s.startLine0 && ln1 - 1 <= s.endLine0);

  for (const [label, ln] of [
    ["return if/else", 3],
    ["return if let/else", 5],
    ["assign if/else", 7],
    ["leading <Target as Runner>::run()", 9],
    ["chained unsafe block", 11],
    ["return block + rhs", 13],
    ["return block - rhs", 15],
    ["match arm struct-literal guard", 21],
  ]) {
    assert.strictEqual(covered(ln), true, `${label} (line ${ln}) must be covered`);
  }
  const qualSpan = spans.find((s) => 8 >= s.startLine0 && 8 <= s.endLine0);
  assert.ok(qualSpan && text.slice(qualSpan.startOffset, qualSpan.endOffset).includes("<Target as Runner>::run()"));
  assert.strictEqual(covered(18), false, "deref statement after non-chained unsafe block must NOT be swallowed");
  assert.strictEqual(covered(22), false, "sibling match arm with leading | must NOT be swallowed");
});

test("P1b-F3a/b regression: Cargo implicit optional deps (inline/dotted/subtable/target/build-deps, excluding workspace.dependencies) and active-only single-crate not(feature) refs", async () => {
  const toml = [
    "[workspace.dependencies]",
    'ws_only = { version = "1.0", optional = true }',
    "",
    "[dependencies]",
    'dep_a = { version = "1.0", optional = true }',
    'dep_b = { version = "1.0", optional = true }',
    'dep_d = { version = "1.0", optional = true }',
    'decoy = { version = "1.0", features = ["optional = true"], note = "optional = true", meta = { optional = true } }',
    "dep_dot.optional = true",
    "",
    "[dependencies.dep_c]",
    "optional = true",
    "",
    "[build-dependencies]",
    'cc_opt = { version = "1.0", optional = true }',
    "",
    "[target.'cfg(unix)'.dependencies]",
    'nix_opt = { version = "0.28", optional = true }',
    "",
    "[target.'cfg(unix)'.build-dependencies.bind_opt]",
    "optional = true",
    "",
    "[features]",
    'default = ["dep_d/extra"]',
    'with_b = ["dep:dep_b"]',
    "",
  ].join("\n");
  const parsed = mod.parseCargoTomlFeatures(toml);
  assert.deepStrictEqual(parsed.declared, [
    "bind_opt",
    "cc_opt",
    "dep_a",
    "dep_c",
    "dep_d",
    "dep_dot",
    "nix_opt",
    "with_b",
  ]);
  assert.deepStrictEqual(parsed.active, ["dep_d"]);
  assert.deepStrictEqual(parsed.inactive, ["bind_opt", "cc_opt", "dep_a", "dep_c", "dep_dot", "nix_opt", "with_b"]);

  // Single-crate active-only (`default = ["std"]`, `std = []`) must route
  // `#[cfg(not(feature = "std"))]` refs to inactiveCfgCandidates and refuse provenZero.
  const ws = mkTmp("c88-f3b-refs-");
  const libSrc = [
    "pub type Token = u64;",
    '#[cfg(not(feature = "std"))]',
    "pub fn fallback(t: Token) -> Token { t }",
    "",
  ].join("\n");
  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "nostd_solo"\nversion = "0.1.0"\n[features]\ndefault = ["std"]\nstd = []\n',
    "src/lib.rs": libSrc,
  });
  const libAbs = path.join(ws, "src/lib.rs");
  const libUri = pathToFileURL(libAbs).href;
  const fake = {
    documentSymbols: async () => [
      {
        name: "Token",
        kind: 5,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 21 } },
        selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } },
        children: [],
      },
    ],
    // Simulate rust-analyzer emitting a syntactic reference inside disabled not(feature = "std") body.
    references: async () => [{ uri: libUri, line: 2, character: 19 }],
    isAlive: () => true,
  };
  const refsOut = await mod.refsWithExtractor(fake, {
    file: libAbs,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Token" },
  });
  assert.strictEqual(refsOut.status, "ok");
  assert.strictEqual(refsOut.result.refs.length, 0, "definite-inactive syntactic ref must be routed out of active refs");
  assert.strictEqual(refsOut.result.provenZero, false);
  assert.deepStrictEqual((refsOut.result.inactiveCfgCandidates ?? []).map((c) => c.line), [3]);
});

test("P1b-F4 regression: resolveCommandFilePath never falls back to unrelated cwd when missing under explicit --root", () => {
  const repoA = mkTmp("c88-f4-a-");
  const repoB = mkTmp("c88-f4-b-");
  writeFiles(repoA, { "src/only_a.ts": "export const x = 1;\n" });
  writeFiles(repoB, { "src/only_b.ts": "export const y = 2;\n" });

  assert.strictEqual(
    mod.resolveCommandFilePath("src/only_a.ts", repoA, repoB),
    path.join(repoB, "src/only_a.ts"),
  );
});

test("P1b-F5 regression: skipRustAngleBracketsSafe rejects pre-< non-generic tokens and post-> < while preserving Vec2<T> and #[cfg] <T as U>", () => {
  const skipAt = (src) => mod.skipRustAngleBracketsSafe(src, src.indexOf("<"));

  assert.strictEqual(skipAt("(a + 1) < 10, p: b > ::core::i32::MIN"), -1);
  assert.strictEqual(skipAt('"a" < b, p: c > ::core::i32::MIN'), -1);
  assert.strictEqual(skipAt("'a' < b, p: c > ::core::i32::MIN"), -1);
  assert.strictEqual(skipAt("10u32 < b, p: c > ::core::i32::MIN"), -1);
  assert.strictEqual(skipAt("pair.0 < b, p: c > ::core::i32::MIN"), -1);
  assert.strictEqual(skipAt("a < 10, p: b > <i32>::MIN"), -1);

  assert.ok(skipAt("Vec2<u32>::new()") > 0, "identifier ending in digit (Vec2<u32>) must remain allowed");
  assert.ok(skipAt('#[cfg(feature = "a")]\n<Target as Runner>::run()') > 0, "] before <Target as Runner> must remain allowed");
});
