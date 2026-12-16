"use strict";

// White-box unit tests for Session 4G (`c80` v0.7.1) Phase 2 + Loop 1 carryovers:
//   - P1c-F1: `normalizeRustTypeExpr` preserves `: ::` and `= ::`
//   - P1c-F2: `extractAttachedDocSummary` skips attr/decorator strings & non-doc `/* ... */`
//   - 4A/4B: `SKIP_DIRS`, `MAX_AUTO_RUST_ROOTS`, `cargoManifestNeedsUnlockedMetadata`,
//            `rustAnalyzerInitOptionsFor`, BFS tiered `languagesAtRoot`
//   - 4C: `preferWorkspaceScopeCandidates`, `resolveRustTypeByName`, `resolveGoTypeByName`
//   - 5: `applyCallersBudget`, `applyBatchCallersBudget`, `formatCallersText`, footer
//
// Run: SKIP_LIVE=1 node --test test/c80-v93-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));

const tempDirs = new Set();
let bundleDir;
let mod;

function loadBundle() {
  if (mod !== undefined) return mod;
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-v93-p2-impl-"));
  tempDirs.add(bundleDir);
  const outFile = path.join(bundleDir, "bundle.cjs");
  esbuild.buildSync({
    stdin: {
      contents: [
        'export * as addressing from "./src/cli/addressing.ts";',
        'export * as bodyCore from "./src/cli/bodyCore.ts";',
        'export * as outlineCore from "./src/cli/outlineCore.ts";',
        'export * as projectPool from "./src/cli/projectPool.ts";',
        'export * as callersCore from "./src/cli/callersCore.ts";',
        'export * as callersCmd from "./src/cli/commands/callers.ts";',
        'export * as rustFeatures from "./src/cli/rustFeatures.ts";',
        'export * as diskSync from "./src/cli/diskSync.ts";',
      ].join("\n"),
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: outFile,
  });
  mod = require(outFile);
  return mod;
}

function mkTmp(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93p2i-${prefix}-`));
  tempDirs.add(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return fs.realpathSync(dir);
}

function relFrom(root, absPath) {
  const rel = path.relative(fs.realpathSync(root), fs.realpathSync(absPath)).replace(/\\/g, "/");
  return rel === "" ? "." : rel;
}

test.after(() => {
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tempDirs.clear();
});

// ---------------------------------------------------------------------------
// P1c-F1: normalizeRustTypeExpr preserves `: ::` and `= ::`
// ---------------------------------------------------------------------------
test("P1c-F1: normalizeRustTypeExpr preserves space before global :: after single colon and equals without breaking path collapse", () => {
  const { addressing } = loadBundle();
  const rows = [
    {
      name: "fn parameter with global path",
      input: "fn(x: ::core::num::NonZeroUsize) -> usize",
      expected: "fn(x: ::core::num::NonZeroUsize) -> usize",
    },
    {
      name: "fn parameter and global return type",
      input: "fn(x: ::core::num::NonZeroUsize) -> ::core::option::Option<usize>",
      expected: "fn(x: ::core::num::NonZeroUsize) -> ::core::option::Option<usize>",
    },
    {
      name: "generic trait bound with global path",
      input: "impl<T: ::core::fmt::Debug> ::core::fmt::Display for Wrapper<T>",
      expected: "impl<T: ::core::fmt::Debug> ::core::fmt::Display for Wrapper<T>",
    },
    {
      name: "associated type equality with global path",
      input: "Iterator<Item = ::ext::Val>",
      expected: "Iterator<Item = ::ext::Val>",
    },
    {
      name: "associated type bound with global path",
      input: "::ext::Trait<Item: ::core::fmt::Debug>",
      expected: "::ext::Trait<Item: ::core::fmt::Debug>",
    },
    {
      name: "qualified projection still collapses space before ::",
      input: "<T as Trait> ::Assoc",
      expected: "<T as Trait>::Assoc",
    },
    {
      name: "type path segment space still collapses",
      input: "std :: fmt :: Display",
      expected: "std::fmt::Display",
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      addressing.normalizeRustTypeExpr(row.input),
      row.expected,
      `row '${row.name}'`,
    );
  }
});

// ---------------------------------------------------------------------------
// P1c-F2: extractAttachedDocSummary skips attr/decorator strings & non-doc /* */
// ---------------------------------------------------------------------------
test("P1c-F2: extractAttachedDocSummary ignores fake docs inside attr/decorator strings and non-doc block comments while preserving real docs", () => {
  const { outlineCore } = loadBundle();
  const rows = [
    {
      name: "Rust multi-line attr string with /** closing on defLine0",
      lang: "rust",
      defLine0: 2,
      lines: ['#[deprecated(note = "', "/**", '")] pub fn f() -> i32 { /* body */ 1 }'],
      expected: undefined,
    },
    {
      name: "Rust multi-line attr string with /// inside",
      lang: "rust",
      defLine0: 3,
      lines: ['#[deprecated(note = "', "/// fake doc", '")]', "pub fn f() -> i32 { 1 }"],
      expected: undefined,
    },
    {
      name: "Rust raw string inside attr with /** and ///",
      lang: "rust",
      defLine0: 4,
      lines: ['#[deprecated(note = r#"', "/// fake", "/** fake */", '"#)]', "pub fn f() -> i32 { 1 }"],
      expected: undefined,
    },
    {
      name: "TS decorator template literal with /** closing on defLine0",
      lang: "typescript",
      defLine0: 2,
      lines: ["@Dec(`", "/**", "`) export function f() { /* body */ return 1; }"],
      expected: undefined,
    },
    {
      name: "Rust non-doc /* ... */ containing nested /** ... */",
      lang: "rust",
      defLine0: 3,
      lines: ["/* non-doc", "/** nested fake doc */", "*/", "pub fn f() -> i32 { 1 }"],
      expected: undefined,
    },
    {
      name: "TS non-doc /* ... */ containing /** closing on defLine0",
      lang: "typescript",
      defLine0: 2,
      lines: ["/* regular comment", "/**", " * Not JSDoc */ export function f() { return 1; }"],
      expected: undefined,
    },
    {
      name: "C# verbatim string inside attribute containing /// <summary>",
      lang: "csharp",
      defLine0: 3,
      lines: ['[Obsolete(@"', "/// <summary>fake</summary>", '")]', "public void F() {}"],
      expected: undefined,
    },
    {
      name: "Rust real /// doc BEFORE multi-line attr with fake /**",
      lang: "rust",
      defLine0: 3,
      lines: ["/// Real summary", '#[deprecated(note = "', "/**", '")] pub fn f() -> i32 { /* body */ 1 }'],
      expected: "Real summary",
    },
    {
      name: "Rust real /// doc AFTER multi-line attr with fake /**",
      lang: "rust",
      defLine0: 4,
      lines: ['#[deprecated(note = "', "/**", '")]', "/// After attr summary", "pub fn f() -> i32 { 1 }"],
      expected: "After attr summary",
    },
    {
      name: "Rust real multi-line /** closing on defLine0",
      lang: "rust",
      defLine0: 1,
      lines: ["/**", " * Real head0 summary */ pub fn f() -> i32 { /* body */ 1 }"],
      expected: "Real head0 summary",
    },
    {
      name: "Rust real multi-line /** with nested /* inner */ closing on defLine0",
      lang: "rust",
      defLine0: 1,
      lines: ["/**", " * /* inner */ outer summary */ pub fn f() -> i32 { 1 }"],
      expected: "/* inner */ outer summary",
    },
    {
      name: "TS real JSDoc before multi-line template decorator closing on defLine0",
      lang: "typescript",
      defLine0: 5,
      lines: ["/** Real TS doc */", "@Dec(`", "line1", "", "line2", "`) export function f() { /* body */ }"],
      expected: "Real TS doc",
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      outlineCore.extractAttachedDocSummary(row.lines, row.defLine0, row.defLine0, row.lang),
      row.expected,
      `row '${row.name}'`,
    );
  }
});

// ---------------------------------------------------------------------------
// Section 4B: cargoManifestNeedsUnlockedMetadata & rustAnalyzerInitOptionsFor
// ---------------------------------------------------------------------------
test("Section 4B: cargoManifestNeedsUnlockedMetadata distinguishes [workspace]/path-deps from comments, [[bin]], [lib], and multiline strings", () => {
  const { projectPool } = loadBundle();
  assert.strictEqual(typeof projectPool.cargoManifestNeedsUnlockedMetadata, "function");
  assert.strictEqual(typeof projectPool.rustAnalyzerInitOptionsFor, "function");

  const pkg = '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n';
  const rows = [
    { name: "missing Cargo.toml", toml: null, expected: false },
    { name: "plain standalone crate", toml: pkg, expected: false },
    { name: "registry dep only", toml: `${pkg}\n[dependencies]\nserde = "1.0"\n`, expected: false },
    { name: "[[bin]] path is NOT a dep", toml: `${pkg}\n[[bin]]\nname = "demo"\npath = "src/main.rs"\n`, expected: false },
    { name: "[lib] path is NOT a dep", toml: `${pkg}\n[lib]\npath = "src/lib.rs"\n`, expected: false },
    { name: "[[test]] path is NOT a dep", toml: `${pkg}\n[[test]]\nname = "it"\npath = "tests/it.rs"\n`, expected: false },
    {
      name: "commented [workspace] and commented path dep ignored",
      toml: `# [workspace]\n${pkg}\n[dependencies]\n# foo = { path = "../foo" }\nserde = "1.0" # path = "../fake"\n`,
      expected: false,
    },
    {
      name: "multiline package description containing [workspace] and path =",
      toml: `${pkg}description = """\n[workspace]\n[dependencies]\nfoo = { path = "../fake" }\n"""\n`,
      expected: false,
    },
    {
      name: "string feature value mentioning path = inside inline dep table",
      toml: `${pkg}\n[dependencies]\nserde = { version = "1.0", features = ["path = \\"fake\\""] }\n`,
      expected: false,
    },
    { name: "[workspace] root", toml: '[workspace]\nmembers = ["a"]\n', expected: true },
    { name: "inline [dependencies] path =", toml: `${pkg}\n[dependencies]\nhelper = { path = "../helper" }\n`, expected: true },
    { name: "inline [dependencies] single-quoted path =", toml: `${pkg}\n[dependencies]\nhelper = { version = "0.1", path = '../helper' }\n`, expected: true },
    { name: "dotted key [dependencies] helper.path =", toml: `${pkg}\n[dependencies]\nhelper.path = "../helper"\n`, expected: true },
    { name: "subtable [dependencies.helper] path =", toml: `${pkg}\n[dependencies.helper]\npath = "../helper"\n`, expected: true },
    { name: "subtable [dev-dependencies.kit] path =", toml: `${pkg}\n[dev-dependencies.kit]\npath = "../kit"\n`, expected: true },
    { name: "inline [build-dependencies] path =", toml: `${pkg}\n[build-dependencies]\ncg = { path = "../cg" }\n`, expected: true },
    { name: "target-specific [target.'cfg(unix)'.dependencies.u] path =", toml: `${pkg}\n[target.'cfg(unix)'.dependencies.u]\npath = "../u"\n`, expected: true },
    { name: "target-specific [target.'cfg(unix)'.dependencies] inline path =", toml: `${pkg}\n[target.'cfg(unix)'.dependencies]\nu = { path = "../u" }\n`, expected: true },
  ];

  for (const row of rows) {
    const dir = mkTmp("cargo-meta", row.toml === null ? {} : { "Cargo.toml": row.toml });
    assert.strictEqual(
      projectPool.cargoManifestNeedsUnlockedMetadata(dir),
      row.expected,
      `row '${row.name}'`,
    );
    const opts = projectPool.rustAnalyzerInitOptionsFor(dir);
    assert.strictEqual(
      Array.isArray(opts.cargo?.extraArgs) && opts.cargo.extraArgs.includes("--locked"),
      !row.expected,
      `row '${row.name}': lockless rustAnalyzerInitOptionsFor --locked mismatch`,
    );
  }
});

// ---------------------------------------------------------------------------
// Section 4A & 4B: BFS tiered languagesAtRoot + non-starvation by TS dirs
// ---------------------------------------------------------------------------
test("Section 4B: languagesAtRoot prioritizes Rust tiers without starvation by 12+ TS packages and admits depth-2 [workspace] while skipping Tier 4 when depth-1 exists", () => {
  const { projectPool } = loadBundle();
  assert.strictEqual(projectPool.MAX_AUTO_RUST_ROOTS, 4);

  const files = {};
  // 14 depth-1 TS packages that sort BEFORE "z_rust_ws"
  for (let i = 1; i <= 14; i += 1) {
    const id = String(i).padStart(2, "0");
    files[`a_ts_${id}/tsconfig.json`] = "{}\n";
  }
  // 1 depth-1 locked Rust workspace + 1 depth-2 locked Rust workspace + 2 depth-2 locked standalone crates
  files["z_rust_ws/Cargo.toml"] = '[workspace]\nmembers = ["m1"]\n';
  files["z_rust_ws/Cargo.lock"] = 'version = 4\n';
  files["z_rust_ws/m1/Cargo.toml"] = '[package]\nname = "m1"\nversion = "0.1.0"\n';
  files["sub/nested_ws/Cargo.toml"] = '[workspace]\nmembers = []\n';
  files["sub/nested_ws/Cargo.lock"] = 'version = 4\n';
  files["sub/solo1/Cargo.toml"] = '[package]\nname = "solo1"\nversion = "0.1.0"\n';
  files["sub/solo1/Cargo.lock"] = 'version = 4\n';
  files["sub/solo2/Cargo.toml"] = '[package]\nname = "solo2"\nversion = "0.1.0"\n';
  files["sub/solo2/Cargo.lock"] = 'version = 4\n';

  const ws = mkTmp("bfs-nonstarve", files);
  const discovered = projectPool.languagesAtRoot(ws);
  const rustRels = discovered.filter((e) => e.languageId === "rust").map((e) => relFrom(ws, e.projectRoot));
  // Depth-1 workspace AND depth-2 workspace admitted; depth-2 standalone crates skipped because depth-1 exists!
  assert.deepStrictEqual(rustRels, ["z_rust_ws", "sub/nested_ws"]);
  assert.ok(discovered.length <= 12, `languagesAtRoot must stay bounded <= 12, got ${discovered.length}`);
});

// ---------------------------------------------------------------------------
// Section 4C: resolveRustTypeByName & resolveGoTypeByName workspace preference
// ---------------------------------------------------------------------------
test("Section 4C: resolveRustTypeByName applies workspaceRoot preference both pre- and post-definition collapse", async () => {
  const { addressing } = loadBundle();
  const base = mkTmp("s4c-rust", {
    "ws/src/lib.rs": "pub use ext::Heard;\n",
    "ws/src/a.rs": "pub struct Heard { pub x: u32 }\n",
    "ws/src/b.rs": "pub struct Dup;\n",
    "ws/src/c.rs": "pub struct Dup;\n",
    "ws_ext/src/lib.rs": "pub struct Heard { pub y: u32 }\n",
    "ext/src/lib.rs": "pub struct Heard { pub z: u32 }\n",
  });

  const wsRoot = path.join(base, "ws");
  const wsLibUri = pathToFileURL(path.join(base, "ws/src/lib.rs")).href;
  const wsAUri = pathToFileURL(path.join(base, "ws/src/a.rs")).href;
  const wsBUri = pathToFileURL(path.join(base, "ws/src/b.rs")).href;
  const wsCUri = pathToFileURL(path.join(base, "ws/src/c.rs")).href;
  const sibUri = pathToFileURL(path.join(base, "ws_ext/src/lib.rs")).href;
  const extUri = pathToFileURL(path.join(base, "ext/src/lib.rs")).href;

  // Case 1: Post-definition collapse — ws/src/lib.rs re-exports ext::Heard, ws/src/a.rs defines Heard.
  const exReexport = {
    workspaceSymbols: async () => [
      { name: "Heard", kind: 23, location: { uri: wsLibUri, range: { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } } } },
      { name: "Heard", kind: 23, location: { uri: wsAUri, range: { start: { line: 0, character: 11 }, end: { line: 0, character: 16 } } } },
    ],
    definition: async (c) =>
      c.uri === wsLibUri
        ? { uri: extUri, range: { startLine: 0, startCharacter: 11, endLine: 0, endCharacter: 16 } }
        : { uri: c.uri, range: { startLine: 0, startCharacter: 11, endLine: 0, endCharacter: 16 } },
  };
  const postRes = await addressing.resolveRustTypeByName(exReexport, "Heard", undefined, wsRoot);
  assert.strictEqual(postRes.status, "ok");
  assert.strictEqual(postRes.cursor.uri, wsAUri);

  // Case 2: Sibling prefix `ws_ext` does NOT match `ws`; explicit external targetFile bypasses narrowing.
  const exSib = {
    workspaceSymbols: async () => [
      { name: "Heard", kind: 23, location: { uri: wsAUri, range: { start: { line: 0, character: 11 }, end: { line: 0, character: 16 } } } },
      { name: "Heard", kind: 23, location: { uri: sibUri, range: { start: { line: 0, character: 11 }, end: { line: 0, character: 16 } } } },
    ],
  };
  const narrowed = await addressing.resolveRustTypeByName(exSib, "Heard", undefined, wsRoot);
  assert.strictEqual(narrowed.status, "ok");
  assert.strictEqual(narrowed.cursor.uri, wsAUri);

  const extOverride = await addressing.resolveRustTypeByName(exSib, "Heard", path.join(base, "ws_ext/src/lib.rs"), wsRoot);
  assert.strictEqual(extOverride.status, "ok");
  assert.strictEqual(extOverride.cursor.uri, sibUri);

  // Case 3: Duplicate in-root stays ambiguous.
  const exDup = {
    workspaceSymbols: async () => [
      { name: "Dup", kind: 23, location: { uri: wsBUri, range: { start: { line: 0, character: 11 }, end: { line: 0, character: 14 } } } },
      { name: "Dup", kind: 23, location: { uri: wsCUri, range: { start: { line: 0, character: 11 }, end: { line: 0, character: 14 } } } },
    ],
  };
  const dupRes = await addressing.resolveRustTypeByName(exDup, "Dup", undefined, wsRoot);
  assert.strictEqual(dupRes.status, "ambiguous");
  assert.strictEqual(dupRes.candidates.length, 2);
});

test("Section 4C: resolveGoTypeByName prefers workspaceRoot and honors explicit external targetFile outside projectRoot", async () => {
  const { addressing } = loadBundle();
  const base = mkTmp("s4c-go", {
    "app/heard.go": "package app\ntype Heard struct{}\n",
    "ext/heard.go": "package ext\ntype Heard struct{}\n",
  });
  const appRoot = path.join(base, "app");
  const appUri = pathToFileURL(path.join(base, "app/heard.go")).href;
  const extUri = pathToFileURL(path.join(base, "ext/heard.go")).href;
  const ex = {
    workspaceSymbols: async () => [
      { name: "Heard", kind: 23, location: { uri: appUri, range: { start: { line: 1, character: 5 } } } },
      { name: "Heard", kind: 23, location: { uri: extUri, range: { start: { line: 1, character: 5 } } } },
    ],
  };

  // Monorepo projectRoot = base, workspaceRoot = base/app -> narrows to app/heard.go
  const inApp = await addressing.resolveGoTypeByName(ex, "Heard", undefined, base, appRoot);
  assert.strictEqual(inApp.status, "ok");
  assert.strictEqual(inApp.cursor.uri, appUri);

  // Explicit external targetFile outside both projectRoot=appRoot and workspaceRoot=appRoot -> resolves ext/heard.go
  const extExplicit = await addressing.resolveGoTypeByName(ex, "Heard", path.join(base, "ext/heard.go"), appRoot, appRoot);
  assert.strictEqual(extExplicit.status, "ok");
  assert.strictEqual(extExplicit.cursor.uri, extUri);
});

// ---------------------------------------------------------------------------
// Section 5: applyCallersBudget & applyBatchCallersBudget
// ---------------------------------------------------------------------------
test("Section 5: applyCallersBudget enforces exact UTF-8 bytes, reverse-priority drop order, blastCount preservation, and epistemic honesty", () => {
  const { callersCore } = loadBundle();
  assert.strictEqual(callersCore.DEFAULT_CALLERS_BUDGET, 2_000);
  assert.strictEqual(callersCore.CALLERS_SHELL_SAFE_BYTES, 9_500);
  assert.strictEqual(typeof callersCore.applyCallersBudget, "function");
  assert.strictEqual(typeof callersCore.formatCallersText, "function");

  const ws = "/tmp/fake-ws";
  const rich = {
    symbol: "hot_fn",
    file: `${ws}/src/lib.rs`,
    line: 10,
    languageId: "rust",
    callers: Array.from({ length: 6 }, (_, i) => ({
      name: `caller_${i + 1}`,
      file: `${ws}/src/c${i + 1}.rs`,
      line: 20 + i,
      column: 4,
      callerDefLine: 18 + i,
      inWorkspace: true,
      snippet: `hot_fn("日本語-payload-${i + 1}")`,
    })),
    blastCount: 6,
    provenZero: false,
    truncated: false,
    inactiveCfgCandidates: [
      {
        file: `${ws}/src/feat.rs`,
        line: 30,
        featureExpr: 'feature = "extra"',
        snippet: "hot_fn(feat)",
        isTest: false,
        window: { startLine: 29, endLine: 32, text: "line29\n    hot_fn(feat)\nline31\nline32" },
      },
    ],
    usages: Array.from({ length: 4 }, (_, i) => ({
      file: `${ws}/src/c${i + 1}.rs`,
      startLine: 19,
      endLine: 22,
      text: `    // usage window ${i + 1} with multibyte 日本語 padding\n    hot_fn(${i + 1});`,
    })),
    reach: Array.from({ length: 4 }, (_, i) => ({
      name: `callee_${i + 1}`,
      file: `${ws}/src/callees.rs`,
      line: 5 + i,
      signature: `pub fn callee_${i + 1}(x: usize) -> usize`,
    })),
  };

  // budget === 0 is unlimited and leaves result unchanged
  const unlim = callersCore.applyCallersBudget(rich, ws, 0);
  assert.strictEqual(unlim, rich);

  // Sweep multiple tight budgets verifying exact UTF-8 byte ceiling (incl. trailing \n) and reverse priority
  for (const budget of [280, 200, 140, 90, 50]) {
    const trimmed = callersCore.applyCallersBudget(rich, ws, budget);
    const text = callersCore.formatCallersText(trimmed, ws);
    const bytes = Buffer.byteLength(text, "utf8") + 1;
    assert.ok(bytes <= budget * 4, `budget=${budget}: ${bytes} B exceeded ${budget * 4} B:\n${text}`);
    assert.strictEqual(trimmed.truncated, true, `budget=${budget}: truncated must be true`);
    assert.strictEqual(trimmed.blastCount, 6, `budget=${budget}: blastCount must remain 6`);
    assert.strictEqual(trimmed.provenZero, false);
    if ((trimmed.reach ?? []).length > 0) {
      assert.strictEqual((trimmed.usages ?? []).length, 4, `budget=${budget}: dropped usages before reach`);
    }
    if ((trimmed.usages ?? []).length > 0) {
      assert.strictEqual(trimmed.callers.length, 6, `budget=${budget}: dropped callers before usages`);
    }
    if (trimmed.callers.length === 0) {
      // Must NOT print "0 callers" when blastCount is 6!
      assert.ok(text.includes("6 callers"), `budget=${budget}: text must preserve blastCount=6:\n${text}`);
      assert.ok(!text.includes("0 callers"), `budget=${budget}: text must not lie with '0 callers':\n${text}`);
    }
  }

  // Epistemic honesty: 0-caller provenZero: true function whose --reach overflows MUST flip provenZero -> false
  const unused = {
    symbol: "unused_fn",
    file: `${ws}/src/lib.rs`,
    line: 1,
    languageId: "rust",
    callers: [],
    blastCount: 0,
    provenZero: true,
    truncated: false,
    reach: Array.from({ length: 12 }, (_, i) => ({
      name: `helper_callee_${i + 1}`,
      file: `${ws}/src/h.rs`,
      line: i + 1,
      signature: `pub fn helper_callee_${i + 1}(seed: usize) -> usize`,
    })),
  };
  const trimmedUnused = callersCore.applyCallersBudget(unused, ws, 70);
  const unusedBytes = Buffer.byteLength(callersCore.formatCallersText(trimmedUnused, ws), "utf8") + 1;
  assert.ok(unusedBytes <= 280, `unused budget=70 exceeded 280 B: ${unusedBytes}`);
  assert.strictEqual(trimmedUnused.truncated, true);
  assert.strictEqual(trimmedUnused.provenZero, false);
  assert.ok(typeof trimmedUnused.unverifiedReason === "string" && trimmedUnused.unverifiedReason.length > 0);
});

test("Section 5: applyBatchCallersBudget water-fills, prioritizes ok items on omission, and emits exact footer within byte ceiling", () => {
  const { callersCore } = loadBundle();
  assert.strictEqual(typeof callersCore.applyBatchCallersBudget, "function");
  assert.strictEqual(typeof callersCore.formatBatchCallersOmittedFooter, "function");

  const ws = "/tmp/fake-batch-ws";
  const mkItem = (idx) => ({
    target: `src/m.ts::op${idx}`,
    ok: true,
    result: {
      symbol: `op${idx}`,
      file: `${ws}/src/m.ts`,
      line: idx,
      languageId: "typescript",
      callers: Array.from({ length: 5 }, (_, c) => ({
        name: `caller_${idx}_${c}`,
        file: `${ws}/src/u.ts`,
        line: 10 + c,
        column: 2,
        callerDefLine: 9 + c,
        inWorkspace: true,
        snippet: `op${idx}(x)`,
      })),
      blastCount: 5,
      provenZero: false,
      truncated: false,
      usages: [
        {
          file: `${ws}/src/u.ts`,
          startLine: 9,
          endLine: 12,
          text: `function f${idx}() {\n  return op${idx}(1);\n}`,
        },
      ],
    },
  });

  // 10 items under tight budget=160 (640 B): must omit trailing items with exact footer and fit <= 640 B
  const tenItems = Array.from({ length: 10 }, (_, i) => mkItem(i + 1));
  const out = callersCore.applyBatchCallersBudget({ items: tenItems, budget: 160, workspaceRoot: ws });
  assert.strictEqual(out.truncated, true);
  assert.ok(out.omittedCount > 0, `expected omittedCount > 0, got ${out.omittedCount}`);
  assert.strictEqual(out.items.length + out.omittedCount, 10);

  const footer = callersCore.formatBatchCallersOmittedFooter(out.omittedCount);
  assert.strictEqual(
    footer,
    `\n... (${out.omittedCount} target(s) omitted due to --budget; split batch into fewer targets or narrow with --no-tests)`,
  );
  const rendered =
    out.items.map((it) => callersCore.formatCallersText(it.result, ws)).join("\n---\n") + footer;
  assert.ok(
    Buffer.byteLength(rendered, "utf8") + 1 <= 640,
    `batch rendered bytes (${Buffer.byteLength(rendered, "utf8") + 1}) exceeded 640 B:\n${rendered}`,
  );

  // Leading failure + trailing ok under tight omission -> prioritizes ok item so exit 0 survives!
  const mixed = [
    ...Array.from({ length: 8 }, (_, i) => ({
      target: `src/missing${i}.ts::nope`,
      ok: false,
      error: { code: "not-found", message: `file not found: src/missing${i}.ts` },
    })),
    mkItem(99),
  ];
  const mixedOut = callersCore.applyBatchCallersBudget({ items: mixed, budget: 80, workspaceRoot: ws });
  assert.strictEqual(mixedOut.truncated, true);
  assert.ok(mixedOut.items.some((it) => it.ok), "omission must prioritize ok item ahead of leading failures");
});

// ---------------------------------------------------------------------------
// P2-F1: case-insensitive skip of spikes/scratch/sessions across rustFeatures,
// outlineCore, and diskSync (while keeping explicit roots and fixtures intact)
// ---------------------------------------------------------------------------
test("P2-F1: rustFeatures, outlineCore, and diskSync skip spikes/scratch/sessions case-insensitively without blocking explicit roots or fixtures", async () => {
  const { rustFeatures, outlineCore, diskSync } = loadBundle();
  const dir = mkTmp("p2f1", {
    "Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub fn real_fn() -> u32 { 1 }\n",
    "fixtures/sample.rs": "pub fn fixture_fn() -> u32 { 2 }\n",
    "__fixtures__/sample2.rs": "pub fn fixture2_fn() -> u32 { 3 }\n",
    "testdata/sample3.rs": "pub fn testdata_fn() -> u32 { 4 }\n",
    "spikes/exp/Cargo.toml": '[package]\nname = "exp"\nversion = "0.1.0"\n[features]\nspike_feat = []\n',
    "spikes/exp/src/lib.rs": '#[cfg(feature = "spike_feat")]\npub fn s1() { real_fn(); }\n',
    "SPIKES/exp2/Cargo.toml": '[package]\nname = "exp2"\nversion = "0.1.0"\n[features]\nupper_feat = []\n',
    "SPIKES/exp2/src/lib.rs": '#[cfg(feature = "upper_feat")]\npub fn s2() { real_fn(); }\n',
    "Scratch/tmp/src/lib.rs": "pub fn sc() {}\n",
    "Sessions/s1/src/lib.rs": "pub fn ss() {}\n",
  });

  // 1. rustFeatures skips spikes/SPIKES/Scratch/Sessions from workspace root
  const feats = rustFeatures.discoverCargoOptionalFeatures(dir, dir);
  assert.deepStrictEqual(feats.inactiveFeatures, []);
  const scan = rustFeatures.scanInactiveRustFeatureCandidates({
    workspaceRoot: dir,
    projectRoot: dir,
    targetFile: path.join(dir, "src/lib.rs"),
    targetDefLine0: 0,
    targetSymbol: "real_fn",
    mode: "callers",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 2,
    maxWindowBytes: 4000,
    lineCache: new Map(),
  });
  assert.deepStrictEqual(scan.candidates, []);

  // Explicit projectRoot inside spikes/exp still discovers its own features
  const spikeRoot = path.join(dir, "spikes/exp");
  const spikeFeats = rustFeatures.discoverCargoOptionalFeatures(spikeRoot, spikeRoot);
  assert.deepStrictEqual(spikeFeats.inactiveFeatures, ["spike_feat"]);

  // 2. outlineCore skips spikes/SPIKES/Scratch/Sessions, keeps fixtures/__fixtures__/testdata & explicit spikes/exp
  const rootOutline = outlineCore.collectOutlineDirectoryFiles([dir], dir).files.map((f) => f.relPath).sort();
  assert.deepStrictEqual(rootOutline, [
    "__fixtures__/sample2.rs",
    "fixtures/sample.rs",
    "src/lib.rs",
    "testdata/sample3.rs",
  ]);
  const explicitSpikeOutline = outlineCore
    .collectOutlineDirectoryFiles([spikeRoot], dir)
    .files.map((f) => f.relPath);
  assert.deepStrictEqual(explicitSpikeOutline, ["spikes/exp/src/lib.rs"]);

  // 3. diskSync skips spikes/SPIKES/Scratch/Sessions case-insensitively while watching src, fixtures, and explicit spikes/exp
  const notified = [];
  const fakePool = {
    withWrite: async (_root, lang, fn) =>
      await fn({
        languageId: lang,
        trackedUris: async () => [],
        ensureOpen: async () => {},
        updateDocument: async () => {},
        closeDocument: async () => {},
        notifyWatchedFiles: async (changes) => {
          notified.push(...changes.map((c) => c.uri));
        },
      }),
    restart: async () => {},
  };
  const sync = new diskSync.DiskSync(fakePool);
  sync.prime(dir, "rust");
  fs.writeFileSync(path.join(dir, "src/added.rs"), "pub fn added() {}\n");
  fs.writeFileSync(path.join(dir, "fixtures/added_fix.rs"), "pub fn added_fix() {}\n");
  fs.writeFileSync(path.join(dir, "spikes/exp/src/added_spike.rs"), "pub fn added_spike() {}\n");
  fs.writeFileSync(path.join(dir, "SPIKES/exp2/src/added_upper.rs"), "pub fn added_upper() {}\n");
  fs.writeFileSync(path.join(dir, "Scratch/tmp/src/added_sc.rs"), "pub fn added_sc() {}\n");
  fs.writeFileSync(path.join(dir, "Sessions/s1/src/added_ss.rs"), "pub fn added_ss() {}\n");
  await sync.sync(dir, "rust", []);
  const relNotified = notified
    .map((u) => path.relative(dir, new URL(u).pathname).replace(/\\/g, "/"))
    .sort();
  assert.deepStrictEqual(relNotified, ["fixtures/added_fix.rs", "src/added.rs"]);

  // Explicit projectRoot inside spikes/exp still watches its own .rs files
  notified.length = 0;
  sync.prime(spikeRoot, "rust");
  fs.writeFileSync(path.join(spikeRoot, "src/explicit_watch.rs"), "pub fn w() {}\n");
  await sync.sync(spikeRoot, "rust", []);
  const explicitRel = notified.map((u) => path.relative(spikeRoot, new URL(u).pathname).replace(/\\/g, "/"));
  assert.deepStrictEqual(explicitRel, ["src/explicit_watch.rs"]);
});

// ---------------------------------------------------------------------------
// P2-F2: cargoManifestNeedsUnlockedMetadata ([patch.*], [replace], root dotted,
// 4/5-quote multiline TOML strings) & rustProjectRoot multiline [workspace]
// ---------------------------------------------------------------------------
test("P2-F2: cargoManifestNeedsUnlockedMetadata covers [patch.*]/[replace]/root dotted/4-5 quote strings and rustProjectRoot ignores multiline string [workspace]", () => {
  const { projectPool } = loadBundle();
  const rows = [
    {
      name: "[patch.crates-io] inline path",
      toml: '[package]\nname = "a"\n[patch.crates-io]\nfoo = { path = "../foo" }\n',
      expected: true,
    },
    {
      name: "[patch.<url>] inline path",
      toml: '[package]\nname = "a"\n[patch."https://github.com/org/repo"]\nfoo = { path = "../foo" }\n',
      expected: true,
    },
    {
      name: "[patch.crates-io.foo] subtable path",
      toml: '[package]\nname = "a"\n[patch.crates-io.foo]\npath = "../foo"\n',
      expected: true,
    },
    {
      name: "[replace] inline path",
      toml: '[package]\nname = "a"\n[replace]\n"foo:0.1.0" = { path = "../foo" }\n',
      expected: true,
    },
    {
      name: "[replace.<spec>] subtable path",
      toml: '[package]\nname = "a"\n[replace."foo:0.1.0"]\npath = "../foo"\n',
      expected: true,
    },
    {
      name: "root dotted dependencies.foo.path",
      toml: 'package.name = "a"\ndependencies.foo.path = "../foo"\n',
      expected: true,
    },
    {
      name: "root dotted dev-dependencies.foo.path",
      toml: 'package.name = "a"\ndev-dependencies.foo.path = "../foo"\n',
      expected: true,
    },
    {
      name: "root dotted build-dependencies.foo.path",
      toml: 'package.name = "a"\nbuild-dependencies.foo.path = "../foo"\n',
      expected: true,
    },
    {
      name: "root dotted target.cfg.dependencies.foo.path",
      toml: 'package.name = "a"\ntarget.\'cfg(unix)\'.dependencies.foo.path = "../foo"\n',
      expected: true,
    },
    {
      name: "root dotted patch.crates-io.foo.path",
      toml: 'package.name = "a"\npatch.crates-io.foo.path = "../foo"\n',
      expected: true,
    },
    {
      name: "root dotted replace.spec.path",
      toml: 'package.name = "a"\nreplace."foo:0.1.0".path = "../foo"\n',
      expected: true,
    },
    {
      name: "root dotted dependencies.foo inline table path",
      toml: 'package.name = "a"\ndependencies.foo = { path = "../foo" }\n',
      expected: true,
    },
    {
      name: "root dotted patch.crates-io.foo inline table path",
      toml: 'package.name = "a"\npatch.crates-io.foo = { path = "../foo" }\n',
      expected: true,
    },
    {
      name: "4-quote basic multiline terminator before path",
      toml: '[package]\nname = "a"\n[dependencies]\nfoo = { version = """1"""", path = "../foo" }\n',
      expected: true,
    },
    {
      name: "5-quote basic multiline terminator before path",
      toml: '[package]\nname = "a"\n[dependencies]\nfoo = { version = """1""""", path = "../foo" }\n',
      expected: true,
    },
    {
      name: "4-quote literal multiline terminator before path",
      toml: "[package]\nname = \"a\"\n[dependencies]\nfoo = { version = '''1'''', path = '../foo' }\n",
      expected: true,
    },
    {
      name: "5-quote literal multiline terminator before path",
      toml: "[package]\nname = \"a\"\n[dependencies]\nfoo = { version = '''1''''', path = '../foo' }\n",
      expected: true,
    },
    {
      name: "[patch.crates-io] git-only stays locked",
      toml: '[package]\nname = "a"\n[patch.crates-io]\nfoo = { git = "https://example.com/foo" }\n',
      expected: false,
    },
    {
      name: "[[bin]] path stays locked",
      toml: '[package]\nname = "a"\n[[bin]]\nname = "a"\npath = "src/main.rs"\n',
      expected: false,
    },
    {
      name: "[package.metadata] inline path stays locked",
      toml: '[package]\nname = "a"\n[package.metadata]\nfoo = { path = "../x" }\n',
      expected: false,
    },
  ];
  for (const row of rows) {
    const dir = mkTmp("p2f2-row", { "Cargo.toml": row.toml });
    assert.strictEqual(projectPool.cargoManifestNeedsUnlockedMetadata(dir), row.expected, `row '${row.name}'`);
  }

  // rustProjectRoot must ignore [workspace] inside multiline strings and comments
  const outer = mkTmp("p2f2-root", {
    "Cargo.toml": '[package]\nname = "outer"\ndescription = """\n[workspace]\n"""\n# [workspace]\n',
    "sub/Cargo.toml": '[package]\nname = "inner"\n',
  });
  const inner = path.join(outer, "sub");
  assert.strictEqual(fs.realpathSync(projectPool.rustProjectRoot(inner)), fs.realpathSync(inner));

  // Real root dotted workspace.members still recognized by rustProjectRoot
  const dottedWs = mkTmp("p2f2-dotted-ws", {
    "Cargo.toml": 'workspace.members = ["sub"]\n',
    "sub/Cargo.toml": '[package]\nname = "inner"\n',
  });
  assert.strictEqual(
    fs.realpathSync(projectPool.rustProjectRoot(path.join(dottedWs, "sub"))),
    fs.realpathSync(dottedWs),
  );
});

// ---------------------------------------------------------------------------
// P2-F3: inactive #[cfg(feature)] syncing, warnings, --budget 0 unlimited,
// formatCallersText truncated note, and out-of-workspace callers trimmed to 0
// ---------------------------------------------------------------------------
test("P2-F3: inactive candidates sync unverifiedReason & warnings, --budget 0 is unclipped, and blastCount===0 never prints unverified: unknown", async () => {
  const { callersCore, rustFeatures } = loadBundle();
  const ws = "/tmp/fake-p2f3-ws";

  // 1. applyCallersBudget trims 6 inactive candidates (feat_alpha + feat_beta) -> syncs "<N> of 6 ... (truncated)" & preserves feat_beta
  const inactiveResult = {
    symbol: "target_fn",
    file: `${ws}/src/lib.rs`,
    line: 1,
    languageId: "rust",
    callers: [],
    blastCount: 0,
    provenZero: false,
    unverifiedReason: "0 active callers, but 6 inactive #[cfg(feature)] candidate(s): feat_alpha, feat_beta",
    truncated: false,
    inactiveCfgCandidates: [
      ...Array.from({ length: 3 }, (_, i) => ({
        file: `${ws}/src/alpha.rs`,
        line: 10 + i,
        featureExpr: 'feature = "feat_alpha"',
        snippet: `target_fn(${i});`,
        isTest: false,
        window: { startLine: 8 + i, endLine: 12 + i, text: `fn a${i}() { /* ${"x".repeat(120)} */ target_fn(); }` },
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        file: `${ws}/src/beta.rs`,
        line: 20 + i,
        featureExpr: 'feature = "feat_beta"',
        snippet: `target_fn(${i});`,
        isTest: false,
        window: { startLine: 18 + i, endLine: 22 + i, text: `fn b${i}() { /* ${"y".repeat(120)} */ target_fn(); }` },
      })),
    ],
  };

  const trimmed = callersCore.applyCallersBudget(inactiveResult, ws, 90, { budgetSpecified: true });
  const shown = (trimmed.inactiveCfgCandidates ?? []).length;
  assert.ok(shown > 0 && shown < 6, `expected 0 < shown < 6, got ${shown}`);
  assert.strictEqual(trimmed.truncated, true);
  assert.strictEqual(trimmed.provenZero, false);
  assert.ok(
    trimmed.unverifiedReason.includes(`${shown} of 6 inactive #[cfg(feature)] candidate(s) (truncated)`),
    `unverifiedReason must sync shown of total: ${trimmed.unverifiedReason}`,
  );
  assert.ok(trimmed.unverifiedReason.includes("feat_beta"), `must preserve feat_beta: ${trimmed.unverifiedReason}`);
  const trimmedBytes = Buffer.byteLength(callersCore.formatCallersText(trimmed, ws), "utf8") + 1;
  assert.ok(trimmedBytes <= 360, `synced text must still fit <= 360 B, got ${trimmedBytes}`);

  // inactiveFeatureWarningsFor recovers full total (6) and trimmed feature (feat_beta)
  const warns = rustFeatures.inactiveFeatureWarningsFor(trimmed.inactiveCfgCandidates, trimmed.unverifiedReason);
  assert.strictEqual(warns.length, 1);
  assert.ok(warns[0].includes("6"), `warning must reflect total 6: ${warns[0]}`);
  assert.ok(warns[0].includes("feat_alpha") && warns[0].includes("feat_beta"), `warning lost feature: ${warns[0]}`);

  // Untruncated warning remains concise & unchanged
  const plainWarns = rustFeatures.inactiveFeatureWarningsFor(
    [inactiveResult.inactiveCfgCandidates[0]],
    "0 active callers, but 1 inactive #[cfg(feature)] candidate(s): feat_alpha",
  );
  assert.deepStrictEqual(plainWarns, [
    "inactive #[cfg(feature)] warning: 1 candidate(s) found under inactive Cargo feature(s): feat_alpha",
  ]);

  // 2. applyBatchCallersBudget also syncs unverifiedReason on Pass 3b
  const batchOut = callersCore.applyBatchCallersBudget({
    items: [{ target: "src/lib.rs::target_fn", ok: true, result: inactiveResult }],
    budget: 90,
    workspaceRoot: ws,
    budgetSpecified: true,
  });
  const bRes = batchOut.items[0].result;
  const bShown = (bRes.inactiveCfgCandidates ?? []).length;
  assert.ok(bShown > 0 && bShown < 6, `batch expected 0 < shown < 6, got ${bShown}`);
  assert.ok(
    bRes.unverifiedReason.includes(`${bShown} of 6 inactive #[cfg(feature)] candidate(s) (truncated)`),
    `batch unverifiedReason not synced: ${bRes.unverifiedReason}`,
  );

  // 3. formatCallersText includes "truncated" when blastCount===0 && callers.length===0 && truncated===true
  const strippedWindowOnly = {
    ...inactiveResult,
    truncated: true,
    inactiveCfgCandidates: inactiveResult.inactiveCfgCandidates.map(({ window: _w, ...rest }) => rest),
  };
  const strippedText = callersCore.formatCallersText(strippedWindowOnly, ws);
  assert.ok(strippedText.includes("truncated"), `text must include truncated:\n${strippedText}`);
  // Does not duplicate "truncated" when already in unverifiedReason
  const syncedText = callersCore.formatCallersText(trimmed, ws);
  assert.strictEqual((syncedText.match(/truncated/gi) ?? []).length, 1, `should not duplicate truncated:\n${syncedText}`);

  // 4. Out-of-workspace callers (blastCount===0, callers.length>0) trimmed to 0 sets budget reason, never "unverified: unknown"
  const extCallers = {
    symbol: "ext_fn",
    file: `${ws}/src/lib.rs`,
    line: 1,
    languageId: "rust",
    callers: Array.from({ length: 4 }, (_, i) => ({
      name: `ext_${i}`,
      file: "/outside/dep/src/lib.rs",
      line: 10 + i,
      inWorkspace: false,
      snippet: `ext_fn(${i});`,
    })),
    blastCount: 0,
    provenZero: false,
    truncated: false,
  };
  const extTrimmed = callersCore.applyCallersBudget(extCallers, ws, 20, { budgetSpecified: true });
  assert.strictEqual(extTrimmed.callers.length, 0);
  assert.ok(extTrimmed.unverifiedReason?.includes("callers were truncated by --budget bound"));
  const extText = callersCore.formatCallersText(extTrimmed, ws);
  assert.ok(!extText.includes("unverified: unknown"), `unexpected unverified: unknown:\n${extText}`);

  // 5. callersWithExtractor with budget: 0 does NOT cap inactive #[cfg(feature)] windows at 4000 B
  const bigAlpha = Array.from(
    { length: 12 },
    (_, i) =>
      `#[cfg(feature = "feat_big")]\npub fn c_${i}() -> usize {\n    let s = "${"z".repeat(220)}";\n    target_fn() + s.len()\n}\n`,
  ).join("\n");
  const rustDir = mkTmp("p2f3-unlim", {
    "Cargo.toml": '[package]\nname = "biginact"\nversion = "0.1.0"\n[features]\nfeat_big = []\n',
    "src/lib.rs": "pub mod big;\npub fn target_fn() -> usize { 1 }\n",
    "src/big.rs": `use crate::target_fn;\n${bigAlpha}`,
  });
  const libAbs = path.join(rustDir, "src/lib.rs");
  const fakeEx = {
    documentSymbols: async () => [
      {
        name: "target_fn",
        kind: 12,
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 34 } },
        selectionRange: { start: { line: 1, character: 7 }, end: { line: 1, character: 16 } },
      },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [],
    incomingCalls: async () => [],
    references: async () => [],
    verifyRustLinked: async () => true,
  };
  const unlimOut = await callersCore.callersWithExtractor(fakeEx, {
    file: libAbs,
    languageId: "rust",
    projectRoot: rustDir,
    workspaceRoot: rustDir,
    target: { kind: "symbol", symbolSpec: "target_fn" },
    usages: true,
    context: 3,
    reach: false,
    maxCallers: 50,
    budget: 0,
  });
  assert.strictEqual(unlimOut.status, "ok");
  assert.strictEqual(unlimOut.result.inactiveCfgCandidates?.length, 12);
  assert.strictEqual(unlimOut.result.truncated, false);
});

// ---------------------------------------------------------------------------
// P2-F4: applyBatchCallersBudget re-budgets surviving picked items from
// original untrimmed clones when Pass 5 omits oversized items
// ---------------------------------------------------------------------------
test("P2-F4: applyBatchCallersBudget preserves surviving ok target callers and provenZero when Pass 5 omits oversized failed items", () => {
  const { callersCore } = loadBundle();
  const ws = "/tmp/fake-p2f4-ws";
  const makeOk = (name, callerCount, withUsages = false) => ({
    target: `src/${name}.ts::${name}`,
    ok: true,
    result: {
      symbol: name,
      file: `${ws}/src/${name}.ts`,
      line: 1,
      languageId: "typescript",
      callers: Array.from({ length: callerCount }, (_, i) => ({
        name: `caller_${i}`,
        file: `${ws}/src/u.ts`,
        line: 10 + i,
        inWorkspace: true,
        snippet: `${name}(${i});`,
      })),
      blastCount: callerCount,
      provenZero: callerCount === 0,
      truncated: false,
      ...(withUsages
        ? {
            usages: Array.from({ length: 4 }, (_, i) => ({
              file: `${ws}/src/u.ts`,
              startLine: 10 + i * 5,
              endLine: 13 + i * 5,
              text: `function u_${i}() {\n  return ${name}(${i}); // ${"w".repeat(100)}\n}`,
            })),
          }
        : {}),
    },
  });
  const bigFail = {
    target: "src/amb.ts::dup",
    ok: false,
    error: { code: "ambiguous-symbol", message: `multiple: ${"x".repeat(1650)}` },
  };

  // 1. Single ok item (15 callers) + bigFail under budget 400 (1600 B): all 15 callers survive!
  const out1 = callersCore.applyBatchCallersBudget({
    items: [makeOk("targetA", 15), bigFail],
    budget: 400,
    workspaceRoot: ws,
    budgetSpecified: true,
  });
  assert.strictEqual(out1.omittedCount, 1);
  assert.strictEqual(out1.truncated, true);
  assert.strictEqual(out1.items.length, 1);
  assert.strictEqual(out1.items[0].result.callers.length, 15);
  assert.strictEqual(out1.items[0].result.truncated, false);

  // 2. Two ok items (callers + usages) + bigFail under budget 420 (1680 B): trims usages, keeps all callers, fits cap!
  const out2 = callersCore.applyBatchCallersBudget({
    items: [makeOk("targetA", 8, true), makeOk("targetB", 8, true), bigFail],
    budget: 420,
    workspaceRoot: ws,
    budgetSpecified: true,
  });
  assert.strictEqual(out2.omittedCount, 1);
  assert.strictEqual(out2.items.length, 2);
  assert.strictEqual(out2.items[0].result.callers.length, 8);
  assert.strictEqual(out2.items[1].result.callers.length, 8);
  const rendered2 =
    out2.items.map((it) => callersCore.formatCallersText(it.result, ws)).join("\n---\n") +
    callersCore.formatBatchCallersOmittedFooter(out2.omittedCount);
  assert.ok(Buffer.byteLength(rendered2, "utf8") + 1 <= 1680, `exceeded 1680 B: ${Buffer.byteLength(rendered2, "utf8") + 1}`);

  // 3. Untrimmed 0-caller provenZero ok item + bigFail keeps provenZero: true when it fits untouched after omission!
  const out3 = callersCore.applyBatchCallersBudget({
    items: [makeOk("unusedOk", 0), bigFail],
    budget: 200,
    workspaceRoot: ws,
    budgetSpecified: true,
  });
  assert.strictEqual(out3.omittedCount, 1);
  assert.strictEqual(out3.items.length, 1);
  assert.strictEqual(out3.items[0].result.provenZero, true);
  assert.strictEqual(out3.items[0].result.truncated, false);
});

// ---------------------------------------------------------------------------
// P2-F5: scanLeadingTrivia tracks templateExprBraceDepths for TS/JS `${...}`
// ---------------------------------------------------------------------------
test("P2-F5: scanLeadingTrivia tracks TS/JS template literal ${...} interpolations in both main loop and head0 scan", () => {
  const { bodyCore, outlineCore } = loadBundle();
  const rows = [
    {
      name: "block comment with backtick inside ${...} does not leak fake JSDoc",
      lines: ["@Dec(`prefix ${/* ` */ (1)}", "/** FAKE DOC", "*/ `) export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: undefined,
    },
    {
      name: "double-quoted backtick inside ${...} preserves real JSDoc and decorator",
      lines: ["/** Real JSDoc summary */", '@Dec(`prefix ${"`"}`)', "export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Real JSDoc summary",
    },
    {
      name: "nested template literal inside ${...} preserves real JSDoc",
      lines: ["/** Nested tpl doc */", '@Dec(`outer ${`inner ${"`"}`} end`)', "export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Nested tpl doc",
    },
    {
      name: "object literal braces inside ${...} do not corrupt attrDepth",
      lines: ["/** Object brace doc */", "@Dec(`val=${({ a: 1 }).a}`)", "export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Object brace doc",
    },
    {
      name: "multiline ${...} interpolation closing on head0 with quoted backtick",
      lines: ["/** Multiline interp doc */", "@Dec(`a ${", '  "`"', "} b`) export function f() { return 1; }"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "Multiline interp doc",
    },
    {
      name: "multiline ${...} block comment closing on head0",
      lines: ["@Dec(`a ${ /*", " * /** NOT DOC */", " */ 1 }`) export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: undefined,
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      bodyCore.findAttachedLeadingTriviaStart(row.lines, row.head0, "typescript", true),
      row.expectedStart,
      `start row '${row.name}'`,
    );
    assert.strictEqual(
      outlineCore.extractAttachedDocSummary(row.lines, row.head0, row.head0, "typescript"),
      row.expectedDoc,
      `doc row '${row.name}'`,
    );
  }
});

// ---------------------------------------------------------------------------
// P2-F6: resolveRustTypeByName follows ex.definition() on single pub use re-export
// ---------------------------------------------------------------------------
test("P2-F6: resolveRustTypeByName follows ex.definition() when sole in-root candidate is a pub use re-export", async () => {
  const { addressing } = loadBundle();
  const root = mkTmp("p2f6", {
    "ext_dep/src/lib.rs": "// 1\n// 2\npub struct Heard { pub ext_val: u64 }\npub struct Bar { pub x: u8 }\n",
    "app/src/lib.rs": "pub use ext_dep::Heard;\npub use ext_dep::Bar as Aliased;\n",
    "app/src/local.rs": "pub struct LocalOnly { pub y: u16 }\n",
  });
  const appDir = path.join(root, "app");
  const appLib = path.join(appDir, "src/lib.rs");
  const appLocal = path.join(appDir, "src/local.rs");
  const extLib = path.join(root, "ext_dep/src/lib.rs");

  // 1. Plain `pub use ext_dep::Heard;` must fall through ex.definition() to ext_dep/src/lib.rs:2 (0-based)
  let defCalls = 0;
  const exReexp = {
    workspaceSymbols: async () => [
      { name: "Heard", kind: 23, location: { uri: pathToFileURL(appLib).href, range: { start: { line: 0, character: 17 }, end: { line: 0, character: 22 } } } },
      { name: "Heard", kind: 23, location: { uri: pathToFileURL(extLib).href, range: { start: { line: 2, character: 11 }, end: { line: 2, character: 16 } } } },
    ],
    definition: async () => {
      defCalls += 1;
      return {
        uri: pathToFileURL(extLib).href,
        range: { startLine: 2, startCharacter: 11, endLine: 2, endCharacter: 16 },
      };
    },
  };
  const r1 = await addressing.resolveRustTypeByName(exReexp, "Heard", undefined, appDir);
  assert.strictEqual(r1.status, "ok");
  assert.strictEqual(defCalls, 1, "must invoke ex.definition() for pub use re-export");
  assert.strictEqual(r1.cursor.uri, pathToFileURL(extLib).href);
  assert.strictEqual(r1.cursor.line, 2);

  // 2. Aliased `pub use ext_dep::Bar as Aliased;` keeps alias cursor via early return
  defCalls = 0;
  const exAlias = {
    workspaceSymbols: async () => [
      { name: "Aliased", kind: 23, location: { uri: pathToFileURL(appLib).href, range: { start: { line: 1, character: 24 }, end: { line: 1, character: 31 } } } },
    ],
    definition: async () => {
      defCalls += 1;
      return {
        uri: pathToFileURL(extLib).href,
        range: { startLine: 3, startCharacter: 11, endLine: 3, endCharacter: 14 },
      };
    },
  };
  const r2 = await addressing.resolveRustTypeByName(exAlias, "Aliased", undefined, appDir);
  assert.strictEqual(r2.status, "ok");
  assert.strictEqual(defCalls, 0, "alias decl early-returns so downstream resolveCrossFileShape follows alias");
  assert.strictEqual(r2.cursor.uri, pathToFileURL(appLib).href);

  // 3. Real local struct declaration early-returns without calling ex.definition()
  defCalls = 0;
  const exLocal = {
    workspaceSymbols: async () => [
      { name: "LocalOnly", kind: 23, location: { uri: pathToFileURL(appLocal).href, range: { start: { line: 0, character: 11 }, end: { line: 0, character: 20 } } } },
    ],
    definition: async () => {
      defCalls += 1;
      return undefined;
    },
  };
  const r3 = await addressing.resolveRustTypeByName(exLocal, "LocalOnly", undefined, appDir);
  assert.strictEqual(r3.status, "ok");
  assert.strictEqual(defCalls, 0);
  assert.strictEqual(r3.cursor.uri, pathToFileURL(appLocal).href);
});

// ---------------------------------------------------------------------------
// P2-F7: normalizeRustTypeExpr & endsWithRustGenericKeywordClose treat r#<kw>
// as raw identifiers, not keywords before `::`
// ---------------------------------------------------------------------------
test("P2-F7: normalizeRustTypeExpr collapses :: after raw-identifier keywords while preserving true keywords", () => {
  const { addressing } = loadBundle();
  const rows = [
    { name: "r#for :: Ping", input: "r#for :: Ping", expected: "r#for::Ping" },
    { name: "r#const :: Type", input: "r#const :: Type", expected: "r#const::Type" },
    { name: "r#impl<T> ::Assoc", input: "r#impl<T> ::Assoc", expected: "r#impl<T>::Assoc" },
    { name: "r#for<'a> ::Assoc", input: "r#for<'a> ::Assoc", expected: "r#for<'a>::Assoc" },
    { name: "r#impl <T> ::Assoc", input: "r#impl <T> ::Assoc", expected: "r#impl<T>::Assoc" },
    { name: "impl r#for :: Ping for S", input: "impl r#for :: Ping for S", expected: "impl r#for::Ping for S" },
    { name: "true keyword impl ::core", input: "impl ::core::fmt::Debug", expected: "impl ::core::fmt::Debug" },
    { name: "true keyword impl<T> ::core", input: "impl<T> ::core::fmt::Debug", expected: "impl<T> ::core::fmt::Debug" },
    { name: "true keyword for<'a> ::core", input: "for<'a> ::core::fmt::Debug", expected: "for<'a> ::core::fmt::Debug" },
  ];
  for (const row of rows) {
    assert.strictEqual(addressing.normalizeRustTypeExpr(row.input), row.expected, `row '${row.name}'`);
  }
  const parsed = addressing.parseRustImplSpec("impl r#for :: Ping for S");
  assert.strictEqual(parsed?.isTraitImpl, true);
  assert.strictEqual(parsed?.traitPath, "r#for::Ping");
  assert.strictEqual(parsed?.targetPath, "S");
});

// ---------------------------------------------------------------------------
// P2b-F1: Cargo.toml parser ignores nested arrays in [package.metadata.*] and
// detects path = inside inline-table dependency maps (without false positives)
// ---------------------------------------------------------------------------
test("P2b-F1a: Cargo.toml table header parsing ignores nested arrays and inline tables across multiline values", () => {
  const { projectPool } = loadBundle();

  // Nested arrays ["workspace"], ["replace"], ["dependencies"] under [package.metadata.*]
  // must neither spoof [workspace] nor corrupt currentTableSegs.
  const outer = mkTmp("p2bf1a-meta", {
    "Cargo.toml": [
      "[package]",
      'name = "meta_nested"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
      "[package.metadata.ci]",
      "groups = [",
      '  ["workspace"],',
      '  ["replace"],',
      '  ["dependencies"]',
      "]",
      'path = "../still_metadata_not_dep"',
      "matrix = [",
      "  [",
      '    ["workspace"]',
      "  ]",
      "]",
      "objs = [",
      "  {",
      '    tags = ["workspace"],',
      '    path = "../still_not_dep"',
      "  }",
      "]",
      "",
    ].join("\n"),
    "sub/Cargo.toml": '[package]\nname = "sub"\nversion = "0.1.0"\n',
  });
  const inner = path.join(outer, "sub");
  assert.strictEqual(fs.realpathSync(projectPool.rustProjectRoot(inner)), fs.realpathSync(inner));
  assert.strictEqual(projectPool.cargoManifestNeedsUnlockedMetadata(outer), false);
  assert.deepStrictEqual(projectPool.rustAnalyzerInitOptionsFor(outer).cargo?.extraArgs, ["--locked"]);

  // Real [workspace] or [dependencies] AFTER closing the multiline array must still be detected.
  const afterWs = mkTmp("p2bf1a-after-ws", {
    "Cargo.toml": [
      "[package]",
      'name = "after_ws"',
      "[package.metadata.ci]",
      "groups = [",
      '  ["not_ws"]',
      "]",
      "[workspace]",
      'members = ["sub"]',
      "",
    ].join("\n"),
    "sub/Cargo.toml": '[package]\nname = "sub"\n',
  });
  assert.strictEqual(fs.realpathSync(projectPool.rustProjectRoot(path.join(afterWs, "sub"))), fs.realpathSync(afterWs));
  assert.strictEqual(projectPool.cargoManifestNeedsUnlockedMetadata(afterWs), true);

  const afterDep = mkTmp("p2bf1a-after-dep", {
    "Cargo.toml": [
      "[package]",
      'name = "after_dep"',
      "[package.metadata.ci]",
      "groups = [",
      '  ["workspace"]',
      "]",
      "[dependencies]",
      'local = { path = "../local" }',
      "",
    ].join("\n"),
  });
  assert.strictEqual(projectPool.cargoManifestNeedsUnlockedMetadata(afterDep), true);

  // Root-level multiline array containing ["workspace"] must not spoof [workspace],
  // and quoted brackets inside string values must not leave bracketDepth stuck open.
  const rootArr = mkTmp("p2bf1a-root-arr", {
    "Cargo.toml": [
      "extra = [",
      '  ["workspace"]',
      "]",
      "[package]",
      'name = "root_arr"',
      'description = "unclosed [ in string"',
      "",
    ].join("\n"),
    "sub/Cargo.toml": '[package]\nname = "sub"\n',
  });
  assert.strictEqual(fs.realpathSync(projectPool.rustProjectRoot(path.join(rootArr, "sub"))), fs.realpathSync(path.join(rootArr, "sub")));
  assert.strictEqual(projectPool.cargoManifestNeedsUnlockedMetadata(rootArr), false);

  const quotedBracketBeforeWs = mkTmp("p2bf1a-qbr", {
    "Cargo.toml": [
      "[package]",
      'name = "qbr"',
      'description = "has [ and { inside string"',
      "[workspace]",
      'members = ["sub"]',
      "",
    ].join("\n"),
    "sub/Cargo.toml": '[package]\nname = "sub"\n',
  });
  assert.strictEqual(
    fs.realpathSync(projectPool.rustProjectRoot(path.join(quotedBracketBeforeWs, "sub"))),
    fs.realpathSync(quotedBracketBeforeWs),
  );
  assert.strictEqual(projectPool.cargoManifestNeedsUnlockedMetadata(quotedBracketBeforeWs), true);
});

test("P2b-F1b: cargoManifestNeedsUnlockedMetadata detects inline-table dependency maps without false positives", () => {
  const { projectPool } = loadBundle();
  const rows = [
    {
      name: "root dependencies inline map",
      toml: 'dependencies = { my_dep = { path = "../dep" } }\n[package]\nname = "a"\n',
      expected: true,
    },
    {
      name: "root dev-dependencies inline map with multiple entries",
      toml: 'dev-dependencies = { serde = "1.0", my_dep = { version = "0.1", path = "../dep" } }\n[package]\nname = "a"\n',
      expected: true,
    },
    {
      name: "root build-dependencies inline map with dotted inner key",
      toml: 'build-dependencies = { my_dep.path = "../dep" }\n[package]\nname = "a"\n',
      expected: true,
    },
    {
      name: "multiline inline-table dependencies map at root",
      toml: 'dependencies = {\n  a = "1.0",\n  my_dep = {\n    path = "../dep"\n  }\n}\n[package]\nname = "a"\n',
      expected: true,
    },
    {
      name: "negative: dependencies inline map under [package] is package.dependencies, not root deps",
      toml: '[package]\nname = "a"\ndependencies = { my_dep = { path = "../dep" } }\n',
      expected: false,
    },
    {
      name: "[patch] crates-io inline map",
      toml: '[package]\nname = "a"\n[patch]\ncrates-io = { my_dep = { path = "../dep" } }\n',
      expected: true,
    },
    {
      name: "root patch parent inline map",
      toml: 'patch = { "https://github.com/org/repo" = { my_dep = { path = "../dep" } } }\n[package]\nname = "a"\n',
      expected: true,
    },
    {
      name: "[target.'cfg(unix)'] dependencies inline map",
      toml: '[package]\nname = "a"\n[target.\'cfg(unix)\']\ndependencies = { my_dep = { path = "../dep" } }\n',
      expected: true,
    },
    {
      name: "root target.<cfg> parent inline map",
      toml: 'target.\'cfg(unix)\' = { dev-dependencies = { my_dep = { path = "../dep" } } }\n[package]\nname = "a"\n',
      expected: true,
    },
    {
      name: "root target parent inline map",
      toml: 'target = { \'cfg(unix)\' = { build-dependencies = { my_dep = { path = "../dep" } } } }\n[package]\nname = "a"\n',
      expected: true,
    },
    {
      name: "root replace inline map",
      toml: 'replace = { "foo:0.1.0" = { path = "../foo" } }\n[package]\nname = "a"\n',
      expected: true,
    },
    {
      name: "negative: [package.metadata.*] dependencies inline map stays locked",
      toml: '[package]\nname = "a"\n[package.metadata.tools]\ndependencies = { my_dep = { path = "../dep" } }\n',
      expected: false,
    },
    {
      name: "negative: [[bin]] path and nested inline map stay locked",
      toml: '[package]\nname = "a"\n[[bin]]\nname = "a"\npath = "src/main.rs"\n',
      expected: false,
    },
    {
      name: "negative: [lib] path stays locked",
      toml: '[package]\nname = "a"\n[lib]\npath = "src/lib.rs"\n',
      expected: false,
    },
    {
      name: "negative: inline dep map with git-only / registry-only stays locked",
      toml: '[package]\nname = "a"\n[patch]\ncrates-io = { my_dep = { git = "https://example.com/dep" } }\n',
      expected: false,
    },
    {
      name: "negative: inline dep map with array of inline tables containing path stays locked",
      toml: 'dependencies = { my_dep = { version = "1.0", features = [{ path = "../fake" }] } }\n[package]\nname = "a"\n',
      expected: false,
    },
    {
      name: "negative: deeply nested non-path table inside dep entry stays locked",
      toml: 'dependencies = { my_dep = { version = "1.0", extra = { path = "../fake" } } }\n[package]\nname = "a"\n',
      expected: false,
    },
  ];
  for (const row of rows) {
    const dir = mkTmp("p2bf1b-row", { "Cargo.toml": row.toml });
    assert.strictEqual(projectPool.cargoManifestNeedsUnlockedMetadata(dir), row.expected, `row '${row.name}'`);
    assert.strictEqual(
      Boolean(projectPool.rustAnalyzerInitOptionsFor(dir).cargo?.extraArgs?.includes("--locked")),
      !row.expected,
      `row '${row.name}' --locked mismatch`,
    );
  }
});

// ---------------------------------------------------------------------------
// P2b-F2: callersBatch computes inactiveFeatureWarningsFor AFTER
// applyBatchCallersBudget so meta.warnings matches trimmed shown count
// ---------------------------------------------------------------------------
test("P2b-F2: finalizeBatchCallersOutcome computes inactiveFeatureWarningsFor from post-budget items", () => {
  const { callersCmd } = loadBundle();
  assert.strictEqual(typeof callersCmd.finalizeBatchCallersOutcome, "function");

  const ws = "/tmp/fake-p2bf2-ws";
  const targetItem = {
    target: "src/lib.rs::target_fn",
    ok: true,
    result: {
      symbol: "target_fn",
      file: `${ws}/src/lib.rs`,
      line: 3,
      languageId: "rust",
      callers: [],
      blastCount: 0,
      provenZero: false,
      truncated: false,
      unverifiedReason: "0 active callers, but 12 inactive #[cfg(feature)] candidate(s): feat_alpha, feat_beta",
      inactiveCfgCandidates: Array.from({ length: 12 }, (_, i) => ({
        file: `${ws}/src/${i < 6 ? "alpha" : "beta"}.rs`,
        line: 10 + i,
        featureExpr: i < 6 ? 'feature = "feat_alpha"' : 'feature = "feat_beta"',
        snippet: `target_fn(${i})`,
        isTest: false,
        window: {
          startLine: 9 + i,
          endLine: 11 + i,
          text: `  ${9 + i} | let s = "${"x".repeat(70)}";\n> ${10 + i} | target_fn(${i});`,
        },
      })),
    },
  };
  const busyItem = {
    target: "src/lib.rs::busy_fn",
    ok: true,
    result: {
      symbol: "busy_fn",
      file: `${ws}/src/lib.rs`,
      line: 4,
      languageId: "rust",
      callers: Array.from({ length: 10 }, (_, i) => ({
        name: `busy_caller_${i}`,
        file: `${ws}/src/lib.rs`,
        line: 20 + i,
        inWorkspace: true,
        snippet: `busy_fn() + ${i}`,
      })),
      blastCount: 10,
      provenZero: false,
      truncated: false,
    },
  };

  // 1. Partial trim (0 < shown < 12): meta.warnings must say "(<shown> shown)" and list both features.
  const partial = callersCmd.finalizeBatchCallersOutcome({
    items: [targetItem, busyItem],
    workspaceRoot: ws,
    started: Date.now(),
    effectiveBudget: 260,
    budgetSpecified: true,
    baseWarnings: ["base-warning"],
  });
  const p0 = partial.envelope.result.results[0].result;
  const pShown = (p0.inactiveCfgCandidates ?? []).length;
  assert.ok(pShown > 0 && pShown < 12, `expected 0 < shown < 12, got ${pShown}`);
  const pWarns = partial.envelope.meta.warnings.join("\n");
  assert.ok(pWarns.includes("base-warning"), `lost base warning: ${pWarns}`);
  assert.ok(
    pWarns.includes(`(${pShown} shown)`) && pWarns.includes("feat_alpha") && pWarns.includes("feat_beta"),
    `partial warning mismatch (shown=${pShown}): ${JSON.stringify(partial.envelope.meta.warnings)}`,
  );

  // 2. Full trim to 0 shown: meta.warnings must say "0 of 12" and list both features.
  const zeroShown = callersCmd.finalizeBatchCallersOutcome({
    items: [targetItem, busyItem],
    workspaceRoot: ws,
    started: Date.now(),
    effectiveBudget: 90,
    budgetSpecified: true,
  });
  const z0 = zeroShown.envelope.result.results[0].result;
  assert.strictEqual(z0.inactiveCfgCandidates, undefined);
  const zWarns = zeroShown.envelope.meta.warnings.join("\n");
  assert.ok(
    zWarns.includes("0 of 12") && zWarns.includes("feat_alpha") && zWarns.includes("feat_beta"),
    `zero-shown warning mismatch: ${JSON.stringify(zeroShown.envelope.meta.warnings)}`,
  );

  // 3. Unlimited budget (0): preserves all 12 candidates and emits untruncated warning.
  const unlim = callersCmd.finalizeBatchCallersOutcome({
    items: [targetItem, busyItem],
    workspaceRoot: ws,
    started: Date.now(),
    effectiveBudget: 0,
    budgetSpecified: true,
  });
  assert.strictEqual(unlim.envelope.result.results[0].result.inactiveCfgCandidates?.length, 12);
  const uWarns = unlim.envelope.meta.warnings.join("\n");
  assert.ok(uWarns.includes("12 candidate(s)") && !uWarns.includes("shown)"), `unlim warning unexpected: ${uWarns}`);

  // 4. Omitted trailing item with inactive features does not emit orphan warning.
  const omittedTrailing = callersCmd.finalizeBatchCallersOutcome({
    items: [busyItem, targetItem],
    workspaceRoot: ws,
    started: Date.now(),
    effectiveBudget: 60,
    budgetSpecified: true,
  });
  assert.strictEqual(omittedTrailing.envelope.result.omittedCount, 1);
  assert.strictEqual(omittedTrailing.envelope.result.results.length, 1);
  assert.deepStrictEqual(omittedTrailing.envelope.meta.warnings, []);
});

// ---------------------------------------------------------------------------
// P2b-F4: scanLeadingTrivia handles TS regex literals in decorators/templates
// (without breaking division/comments) and backslash line-continued strings
// ---------------------------------------------------------------------------
test("P2b-F4a: scanLeadingTrivia handles TS regex literals inside decorators and preserves division/comments", () => {
  const { bodyCore, outlineCore } = loadBundle();
  const rows = [
    {
      name: "regex /`/ inside ${...} preserves real JSDoc & decorator",
      lines: ["/** Real regex JSDoc */", '@Dec(`${/`/.test("a")}`)', "export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Real regex JSDoc",
    },
    {
      name: "regex with char class /[}`))//]/ inside ${...} never leaks fake JSDoc",
      lines: ['@Dec(`${/[}`))//]/.test("a")}', "/** FAKE REGEX DOC */", "`) export function f() { return 2; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: undefined,
    },
    {
      name: "direct regex with escaped slash and char class inside @Dec(...)",
      lines: ["/** Direct regex doc */", '@Dec(/foo\\/[)\\]]/gi.test("a"))', "export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Direct regex doc",
    },
    {
      name: "regex after return keyword inside arrow callback in @Dec",
      lines: ["/** Return regex doc */", '@Dec(() => { return /)/.test(")"); })', "export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Return regex doc",
    },
    {
      name: "regex after unary ! inside @Dec",
      lines: ["/** Unary bang regex doc */", '@Dec(!/)/.test(")"))', "export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Unary bang regex doc",
    },
    {
      name: "regex on head0 line inside multiline decorator closing on head0",
      lines: ["/** Head0 regex doc */", "@Dec(`${", '  /`/.test("a")}`) export function f() { return 1; }'],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Head0 regex doc",
    },
    {
      name: "regex after block comment inside multiline decorator",
      lines: ["/** Comment before regex */", "@Dec(", "  /* comment */", '  /[})]/g.test("a")', ")", "export function f() {}"],
      head0: 5,
      expectedStart: 0,
      expectedDoc: "Comment before regex",
    },
    {
      name: "division expressions with two slashes on same line stay intact",
      lines: ["/** Division doc */", "@Dec((10 / 2) + (20 / 4))", "export function f() { return 1; }"],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Division doc",
    },
    {
      name: "chained identifier/postfix/non-null/property-keyword divisions stay intact",
      lines: [
        "/** Chained div doc */",
        '@Dec((a / b) + (x! / y) + (obj.return / 2) + (n++ / 3) + ")".length / 2)',
        "export function f() { return 1; }",
      ],
      head0: 2,
      expectedStart: 0,
      expectedDoc: "Chained div doc",
    },
    {
      name: "line comment after division inside multiline decorator stays intact",
      lines: ["/** Div comment doc */", "@Dec(10 / 2 // comment with ) and /", "  + 1)", "export function f() { return 1; }"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "Div comment doc",
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      bodyCore.findAttachedLeadingTriviaStart(row.lines, row.head0, "typescript", true),
      row.expectedStart,
      `start row '${row.name}'`,
    );
    assert.strictEqual(
      outlineCore.extractAttachedDocSummary(row.lines, row.head0, row.head0, "typescript"),
      row.expectedDoc,
      `doc row '${row.name}'`,
    );
  }
});

test("P2b-F4b: scanLeadingTrivia preserves backslash line-continued strings in TS/JS and Python without affecting C# or even backslashes", () => {
  const { bodyCore, outlineCore } = loadBundle();
  const rows = [
    {
      name: "TS double-quoted backslash continuation preserves JSDoc & decorator",
      lang: "typescript",
      lines: ["/** Real cont doc */", '@Dec("hello \\', ') world")', "export function f() { return 1; }"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "Real cont doc",
    },
    {
      name: "TS single-quoted backslash continuation preserves JSDoc & decorator",
      lang: "typescript",
      lines: ["/** Real single cont */", "@Dec('hello \\", ") world')", "export function f() { return 1; }"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "Real single cont",
    },
    {
      name: "TS multi-line continuation closing on head0 never leaks fake JSDoc",
      lang: "typescript",
      lines: ['@Dec("hello \\', ") // \\", "/** FAKE CONT DOC */ // \\", '") export function f() { return 2; }'],
      head0: 3,
      expectedStart: 0,
      expectedDoc: undefined,
    },
    {
      name: "TS triple trailing backslash (escaped backslash + continuation) continues across EOL",
      lang: "typescript",
      lines: ["/** Triple bs doc */", '@Dec("hello \\\\\\', ') world")', "export function f() { return 1; }"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "Triple bs doc",
    },
    {
      name: "TS CRLF line ending with trailing backslash continues across EOL",
      lang: "typescript",
      lines: ["/** CRLF cont doc */", '@Dec("hello \\\r', ') world")', "export function f() { return 1; }"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "CRLF cont doc",
    },
    {
      name: "Python backslash continuation inside decorator preserves comment",
      lang: "python",
      lines: ["# Real py cont doc", '@dec("hello \\', ') world")', "def f(): pass"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "Real py cont doc",
    },
    {
      name: "TS even trailing backslashes (escaped backslash) do NOT continue across EOL",
      lang: "typescript",
      lines: ["/** Even bs doc */", '@Dec("unclosed \\\\', ")", "export function f() { return 1; }"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "Even bs doc",
    },
    {
      name: "C# regular string does NOT line-continue on trailing backslash",
      lang: "csharp",
      lines: ["/// <summary>Real cs doc</summary>", '[Attr("unclosed \\', ")]", "public void F() {}"],
      head0: 3,
      expectedStart: 0,
      expectedDoc: "Real cs doc",
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      bodyCore.findAttachedLeadingTriviaStart(row.lines, row.head0, row.lang, true),
      row.expectedStart,
      `start row '${row.name}'`,
    );
    assert.strictEqual(
      outlineCore.extractAttachedDocSummary(row.lines, row.head0, row.head0, row.lang),
      row.expectedDoc,
      `doc row '${row.name}'`,
    );
  }
});

// ---------------------------------------------------------------------------
// P2b-F5: raw identifiers r#where and r#as do not trigger keyword boundaries
// ---------------------------------------------------------------------------
test("P2b-F5: raw identifiers r#where and r#as do not break impl parsing, trait-impl member specs, or normalizeRustTypeExpr", () => {
  const { addressing } = loadBundle();

  // P2b-F5a: r#where in trait path and target type, with and without trailing real where clause
  const implRows = [
    {
      name: "impl r#where::Ping for S",
      input: "impl r#where::Ping for S",
      traitPath: "r#where::Ping",
      targetPath: "S",
    },
    {
      name: "impl r#where::Ping for S with trailing real where clause",
      input: "impl r#where::Ping for S where S: Clone {",
      traitPath: "r#where::Ping",
      targetPath: "S",
    },
    {
      name: "impl Ping for r#where::S",
      input: "impl Ping for r#where::S",
      traitPath: "Ping",
      targetPath: "r#where::S",
    },
    {
      name: "impl Ping for r#where::S with real where clause",
      input: "impl<T> Ping for r#where::S<T> where T: Copy {",
      traitPath: "Ping",
      targetPath: "r#where::S",
    },
  ];
  for (const row of implRows) {
    const parsed = addressing.parseRustImplSpec(row.input);
    assert.ok(parsed !== undefined && parsed.isTraitImpl === true, `row '${row.name}': ${JSON.stringify(parsed)}`);
    assert.strictEqual(parsed.traitPath, row.traitPath, `row '${row.name}' traitPath`);
    assert.strictEqual(parsed.targetPath, row.targetPath, `row '${row.name}' targetPath`);
  }

  const m1 = addressing.parseRustTraitImplMemberSpec("r#where::Ping for S::ping");
  assert.ok(m1 !== undefined && m1.memberName === "ping" && m1.implSpec.traitPath === "r#where::Ping");
  const m2 = addressing.parseRustTraitImplMemberSpec("Ping for r#where::S::ping");
  assert.ok(m2 !== undefined && m2.memberName === "ping" && m2.implSpec.targetPath === "r#where::S");
  // Real `where` clause in member targetExpr is still rejected.
  assert.strictEqual(addressing.parseRustTraitImplMemberSpec("Ping for S where S: Clone::ping"), undefined);
  assert.strictEqual(addressing.parseRustTraitImplMemberSpec("Ping for S<T>where T: Copy::ping"), undefined);

  // P2b-F5b: r#as inside impl<...> generic bounds vs real `<T as Trait> ::Assoc`
  const normRows = [
    {
      name: "impl<T: r#as::Bound> ::ext::Trait keeps space before global ::",
      input: "impl<T: r#as::Bound> ::ext::Trait",
      expected: "impl<T: r#as::Bound> ::ext::Trait",
    },
    {
      name: "real <T as Trait> ::Assoc still collapses",
      input: "<T as Trait> ::Assoc",
      expected: "<T as Trait>::Assoc",
    },
    {
      name: "real <T as r#as::Trait> ::Assoc still collapses",
      input: "<T as r#as::Trait> ::Assoc",
      expected: "<T as r#as::Trait>::Assoc",
    },
    {
      name: "real <r#as::T as Trait> ::Assoc still collapses",
      input: "<r#as::T as Trait> ::Assoc",
      expected: "<r#as::T as Trait>::Assoc",
    },
  ];
  for (const row of normRows) {
    assert.strictEqual(addressing.normalizeRustTypeExpr(row.input), row.expected, `row '${row.name}'`);
  }
});

test("batch callers budget preserves pre-truncated item flag under unlimited/non-positive budgets", () => {
  const { callersCore, callersCmd } = loadBundle();
  const ws = "/tmp/fake-pretrunc-ws";
  const makeOkItem = (name, truncated) => ({
    target: `src/ops.ts::${name}`,
    ok: true,
    result: {
      symbol: name,
      file: `${ws}/src/ops.ts`,
      line: 1,
      languageId: "typescript",
      callers: [
        {
          name: "c1",
          file: `${ws}/src/callers.ts`,
          line: 2,
          inWorkspace: true,
          snippet: `${name}(s)`,
        },
      ],
      blastCount: truncated ? 3 : 1,
      provenZero: false,
      truncated,
    },
  });
  const failedItem = {
    target: "src/ops.ts::missing",
    ok: false,
    error: { code: "not-found", message: "symbol not found" },
  };

  const rows = [
    {
      name: "budget 0 with pre-truncated ok items",
      items: [makeOkItem("opA", true), makeOkItem("opB", true)],
      budget: 0,
      expectedTruncated: true,
      expectedEnvelopeTruncated: true,
    },
    {
      name: "budget 0 with one pre-truncated ok item and one failed item",
      items: [failedItem, makeOkItem("opA", true)],
      budget: 0,
      expectedTruncated: true,
      expectedEnvelopeTruncated: true,
    },
    {
      name: "budget 0 with no pre-truncated ok items",
      items: [makeOkItem("opA", false), makeOkItem("opB", false)],
      budget: 0,
      expectedTruncated: false,
      expectedEnvelopeTruncated: undefined,
    },
    {
      name: "budget 0 with all failed items",
      items: [failedItem],
      budget: 0,
      expectedTruncated: false,
      expectedEnvelopeTruncated: undefined,
    },
    {
      name: "budget 0 with empty items",
      items: [],
      budget: 0,
      expectedTruncated: false,
      expectedEnvelopeTruncated: undefined,
    },
    {
      name: "negative budget with pre-truncated ok item",
      items: [makeOkItem("opA", true)],
      budget: -1,
      expectedTruncated: true,
      expectedEnvelopeTruncated: true,
    },
    {
      name: "non-overflowing budget 2000 with pre-truncated ok items matches budget 0",
      items: [makeOkItem("opA", true), makeOkItem("opB", true)],
      budget: 2000,
      expectedTruncated: true,
      expectedEnvelopeTruncated: true,
    },
  ];

  for (const row of rows) {
    const applied = callersCore.applyBatchCallersBudget({
      items: row.items,
      budget: row.budget,
      workspaceRoot: ws,
      budgetSpecified: true,
    });
    assert.strictEqual(applied.truncated, row.expectedTruncated, `applyBatchCallersBudget truncated (${row.name})`);
    assert.strictEqual(applied.omittedCount, 0, `applyBatchCallersBudget omittedCount (${row.name})`);
    assert.strictEqual(applied.items.length, row.items.length, `applyBatchCallersBudget length (${row.name})`);

    const finalized = callersCmd.finalizeBatchCallersOutcome({
      items: row.items,
      workspaceRoot: ws,
      started: Date.now(),
      effectiveBudget: row.budget,
      budgetSpecified: true,
    });
    assert.strictEqual(
      finalized.envelope.result.truncated,
      row.expectedEnvelopeTruncated,
      `finalizeBatchCallersOutcome truncated (${row.name})`,
    );
    assert.strictEqual(
      finalized.envelope.result.omittedCount,
      undefined,
      `finalizeBatchCallersOutcome omittedCount (${row.name})`,
    );
    assert.strictEqual(
      finalized.envelope.result.results.length,
      row.items.length,
      `finalizeBatchCallersOutcome results length (${row.name})`,
    );
  }
});
