"use strict";

// White-box unit & integration tests for Phase 1 (T1-3 + T1-5):
//   - `ignoreDirs.ts` profile separation (`isIgnoredWorkspaceDepDir` vs `isIgnoredScanDir`)
//   - `testSite.ts` (`isTestFilePath`, `queryNamesTestContainer`, `findCSharpTestMethodSpans`, `isTestReferenceSite`)
//   - `callersCore.ts` (`collectWorkspaceUsages` via `callersWithExtractor` with `usages: true, noTests: true`)
//   - `addressing.ts` (`resolveCallableTarget` / `resolveAnySymbolTarget` `--no-tests` tie-breaking edge cases)
//   - `packCore.ts` (`packWithExtractor` with `noTests: true, noCallers: true`)
//   - `c80d.ts` / CLI bare-symbol `--no-tests` all-test collision refusal & `pack` warning preservation
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = fs.realpathSync(path.join(REPO_ROOT, "node_modules", "typescript"));

const { mod, cleanup } = bundleCore(
  "c80-v98-p1-impl",
  [
    'export { isIgnoredWorkspaceDepDir, isIgnoredScanDir } from "../src/cli/ignoreDirs";',
    'export { isTestFilePath, queryNamesTestContainer, findCSharpTestMethodSpans, isTestReferenceSite } from "../src/cli/testSite";',
    'export { callersWithExtractor, isTestCaller, isWorkspaceOwnedFile } from "../src/cli/callersCore";',
    'export { resolveCallableTarget, resolveAnySymbolTarget } from "../src/cli/addressing";',
    'export { packWithExtractor } from "../src/cli/packCore";',
  ].join("\n"),
);

const tempDirs = [];

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix) {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function linkTs(ws) {
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  const dst = path.join(ws, "node_modules", "typescript");
  if (!fs.existsSync(dst)) {
    fs.symlinkSync(TYPESCRIPT_DIR, dst, "dir");
  }
}

function runCli(args, { cwd, runtimeDir }) {
  return spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      XDG_RUNTIME_DIR: runtimeDir,
      C80_RUNTIME_DIR: runtimeDir,
    },
  });
}

function stopDaemon(root, runtimeDir) {
  runCli(["stop", "--root", root, "--json"], { cwd: root, runtimeDir });
}

test.after(() => {
  cleanup();
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. ignoreDirs.ts profile separation
// ---------------------------------------------------------------------------

test("ignoreDirs separates workspace-dep dirs from scan-only build dirs while preserving packages/", () => {
  const rows = [
    // [segment, dep, scan, scanSkipHidden]
    [".git", true, true, true],
    [".cargo", true, true, true],
    ["target", true, true, true],
    ["target-gate", true, true, true],
    ["Target-CI", true, true, true],
    ["node_modules", true, true, true],
    ["vendor", true, true, true],
    [".venv", true, true, true],
    [".venv-312", true, true, true],
    ["venv", true, true, true],
    ["venv-py3", true, true, true],
    ["site-packages", true, true, true],
    ["dist-packages", true, true, true],
    ["__pycache__", true, true, true],
    [".tox", true, true, true],
    [".nox", true, true, true],
    [".pytest_cache", true, true, true],
    [".mypy_cache", true, true, true],
    [".ruff_cache", true, true, true],
    ["my_pkg.egg-info", true, true, true],
    ["obj", true, true, true],
    [".vs", true, true, true],
    [".next", true, true, true],
    [".nuxt", true, true, true],
    [".turbo", true, true, true],
    // Scan-only build outputs (workspace-owned in callersCore/refsCore).
    ["bin", false, true, true],
    ["dist", false, true, true],
    ["build", false, true, true],
    ["out", false, true, true],
    ["coverage", false, true, true],
    ["htmlcov", false, true, true],
    [".svelte-kit", false, true, true],
    // Hidden dirs only skipped when skipHidden=true.
    [".custom-hidden", false, false, true],
    // Real source dirs (including monorepo `packages/`).
    ["packages", false, false, false],
    ["src", false, false, false],
    ["lib", false, false, false],
    ["tests", false, false, false],
    ["pkg", false, false, false],
    ["cmd", false, false, false],
    ["crates", false, false, false],
    ["internal", false, false, false],
  ];

  for (const [seg, expectedDep, expectedScan, expectedScanHidden] of rows) {
    assert.strictEqual(
      mod.isIgnoredWorkspaceDepDir(seg),
      expectedDep,
      `isIgnoredWorkspaceDepDir(${JSON.stringify(seg)})`,
    );
    assert.strictEqual(
      mod.isIgnoredScanDir(seg),
      expectedScan,
      `isIgnoredScanDir(${JSON.stringify(seg)})`,
    );
    assert.strictEqual(
      mod.isIgnoredScanDir(seg, { skipHidden: true }),
      expectedScanHidden,
      `isIgnoredScanDir(${JSON.stringify(seg)}, { skipHidden: true })`,
    );
  }
});

test("isWorkspaceOwnedFile keeps src/bin and project-ref dist while rejecting target-* and *.egg-info", () => {
  const ws = mkTempDir("c80-v98-wsown-");
  const rows = [
    ["src/bin/main.ts", true],
    ["packages/core/dist/index.d.ts", true],
    ["packages/core/src/lib.ts", true],
    ["target/debug/gen.rs", false],
    ["target-gate/debug/gen.rs", false],
    ["pkg.egg-info/PKG-INFO", false],
    [".venv-ci/lib/mod.py", false],
    [".pytest_cache/v/cache.py", false],
    [".next/server/app.js", false],
  ];
  for (const [rel, expected] of rows) {
    assert.strictEqual(
      mod.isWorkspaceOwnedFile(path.join(ws, rel), ws),
      expected,
      `isWorkspaceOwnedFile(${rel})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. queryNamesTestContainer + isTestFilePath parameterized tables
// ---------------------------------------------------------------------------

test("queryNamesTestContainer identifies explicit test containers without flagging bare names or prod substrings", () => {
  const rows = [
    ["tests::new", true],
    ["mod_a::tests::helper", true],
    ["test::build", true],
    ["spec::run", true],
    ["specs::run", true],
    ["__tests__::render", true],
    ["OrderTests.Create", true],
    ["OrderSpec.Create", true],
    ["OrderSpecs.Create", true],
    ["my_tests::create", true],
    ["my_test::create", true],
    ["new", false],
    ["test_helper", false],
    ["EventBatchMetadata::new", false],
    ["Contest.Run", false],
    ["Inspector.Check", false],
    ["Protest::new", false],
  ];
  for (const [query, expected] of rows) {
    assert.strictEqual(mod.queryNamesTestContainer(query), expected, `queryNamesTestContainer(${JSON.stringify(query)})`);
  }
});

test("isTestFilePath covers cross-language test suffixes and case-insensitive dirs", () => {
  const ws = "/ws";
  const rows = [
    ["typescript", "/ws/specs/client.ts", true],
    ["typescript", "/ws/Tests/client.ts", true],
    ["typescript", "/ws/Spec/client.ts", true],
    ["typescript", "/ws/src/client_test.ts", true],
    ["typescript", "/ws/src/client_spec.js", true],
    ["typescript", "/ws/src/client_test.tsx", true],
    ["typescript", "/ws/src/contest.ts", false],
    ["typescript", "/ws/src/app.ts", false],
    ["python", "/ws/Tests/helper.py", true],
    ["python", "/ws/app/worker_tests.py", true],
    ["python", "/ws/app/service.py", false],
    ["csharp", "/ws/Domain/OrderSpec.cs", true],
    ["csharp", "/ws/Domain/OrderSpecs.cs", true],
    ["csharp", "/ws/Services/Inspector.cs", false],
    ["csharp", "/ws/Services/OrderService.cs", false],
  ];
  for (const [lang, filePath, expected] of rows) {
    assert.strictEqual(
      mod.isTestFilePath(lang, filePath, ws, true),
      expected,
      `isTestFilePath(${lang}, ${filePath})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. collectWorkspaceUsages C# brace-balanced test spans & zero lookback bleed
// ---------------------------------------------------------------------------

test("collectWorkspaceUsages excludes C# multi-line [Fact], [FactAttribute], [TestClass] helpers and keeps prod line after closed [Fact]", async () => {
  const ws = mkTempDir("c80-v98-cs-usages-");
  const targetSrc = [
    "namespace Demo;",
    "public class Worker {",
    "    public int Compute(int x) => x + 1;",
    "}",
  ].join("\n");
  // Non-*Tests.cs file combining all edge cases.
  const mixedSrc = [
    "namespace Demo;",
    "public class MixedSuite {",
    "    [Fact]",
    "    public void LongFact() {",
    "        var a = 1;",
    "        var b = 2;",
    "        var c = 3;",
    "        var d = 4;",
    "        var e = 5;",
    "        var f = 6;",
    "        var g = 7;",
    "        var h = 8;",
    "        new Worker().Compute(a + b + c + d + e + f + g + h);", // line 12 (0-based)
    "    }",
    "    [FactAttribute]",
    "    public void FullAttr() {",
    "        new Worker().Compute(99);", // line 16 (0-based)
    "    }",
    "    [Fact] public void OneLineFact() { new Worker().Compute(1); }", // line 18 (0-based)
    "    public int ProdRightAfterFact() => new Worker().Compute(2);", // line 19 (0-based, 1 line after closed [Fact])
    "}",
    "[TestClass]",
    "public class HelperSuite {",
    "    private int SharedHelper() {",
    "        return new Worker().Compute(7);", // line 24 (0-based, inside [TestClass] helper!)
    "    }",
    "}",
    "public class ProdAfterTestClass {",
    "    public int Run() => new Worker().Compute(8);", // line 28 (0-based, immediately after closed [TestClass]!)
    "}",
  ].join("\n");
  writeFiles(ws, {
    "Worker.cs": targetSrc,
    "MixedSuite.cs": mixedSrc,
  });

  const workerFile = path.join(ws, "Worker.cs");
  const mixedFile = path.join(ws, "MixedSuite.cs");
  const workerUri = pathToFileURL(workerFile).href;
  const mixedUri = pathToFileURL(mixedFile).href;

  const docSymbols = [
    {
      name: "Worker",
      kind: 5,
      range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
      selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 19 } },
      children: [
        {
          name: "Compute",
          kind: 6,
          range: { start: { line: 2, character: 4 }, end: { line: 2, character: 38 } },
          selectionRange: { start: { line: 2, character: 15 }, end: { line: 2, character: 22 } },
        },
      ],
    },
  ];
  const allRefs = [12, 16, 18, 19, 24, 28].map((line) => ({ uri: mixedUri, line, character: 21 }));

  const fakeExtractor = {
    supportsCallHierarchy: () => false,
    documentSymbols: async (uri) => (uri === workerUri ? docSymbols : []),
    prepareCallHierarchy: async () => [],
    incomingCalls: async () => [],
    references: async () => allRefs,
  };

  const withTests = await mod.callersWithExtractor(fakeExtractor, {
    file: workerFile,
    languageId: "csharp",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Compute" },
    usages: true,
    context: 0,
    noTests: false,
    maxCallers: 50,
    budget: 0,
  });
  assert.strictEqual(withTests.status, "ok");
  const allWindows = (withTests.result.usages ?? []).map((w) => [w.startLine, w.endLine]);
  assert.deepStrictEqual(allWindows, [[13, 13], [17, 17], [19, 20], [25, 25], [29, 29]], "baseline keeps all 6 reference sites (adjacent 19-20 merged)");

  const noTests = await mod.callersWithExtractor(fakeExtractor, {
    file: workerFile,
    languageId: "csharp",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Compute" },
    usages: true,
    context: 0,
    noTests: true,
    maxCallers: 50,
    budget: 0,
  });
  assert.strictEqual(noTests.status, "ok");
  const prodWindows = (noTests.result.usages ?? []).map((w) => [w.startLine, w.endLine]);
  assert.deepStrictEqual(
    prodWindows,
    [[20, 20], [29, 29]],
    "noTests excludes multi-line [Fact], [FactAttribute], 1-line [Fact], and [TestClass] helper while preserving prod lines 20 and 29",
  );
});

// ---------------------------------------------------------------------------
// 4. addressing.ts & packCore.ts edge cases
// ---------------------------------------------------------------------------

test("resolveCallableTarget and resolveAnySymbolTarget handle C# [TestClass] collision and all-test collision", async () => {
  const ws = mkTempDir("c80-v98-addr-");
  const csMixed = [
    "namespace Demo;",
    "public class Prod {",
    "    public void Build() {}",
    "}",
    "[TestClass]",
    "public class Suite {",
    "    public void Build() {}",
    "}",
  ].join("\n");
  const csAllTest = [
    "namespace Demo;",
    "[TestClass]",
    "public class SuiteA {",
    "    public void Dup() {}",
    "}",
    "[TestFixtureAttribute]",
    "public class SuiteB {",
    "    public void Dup() {}",
    "}",
  ].join("\n");
  writeFiles(ws, {
    "Mixed.cs": csMixed,
    "AllTest.cs": csAllTest,
  });

  const mixedFile = path.join(ws, "Mixed.cs");
  const allTestFile = path.join(ws, "AllTest.cs");
  const mkMethod = (name, line) => ({
    name,
    kind: 6,
    range: { start: { line, character: 4 }, end: { line, character: 26 } },
    selectionRange: { start: { line, character: 16 }, end: { line, character: 16 + name.length } },
  });
  const mkClass = (name, start, end, methodName, methodLine) => ({
    name,
    kind: 5,
    range: { start: { line: start, character: 0 }, end: { line: end, character: 1 } },
    selectionRange: { start: { line: start, character: 13 }, end: { line: start, character: 13 + name.length } },
    children: [mkMethod(methodName, methodLine)],
  });

  const fakeMixed = {
    documentSymbols: async () => [mkClass("Prod", 1, 3, "Build", 2), mkClass("Suite", 5, 7, "Build", 6)],
  };
  const fakeAllTest = {
    documentSymbols: async () => [mkClass("SuiteA", 2, 4, "Dup", 3), mkClass("SuiteB", 6, 8, "Dup", 7)],
  };

  // Mixed: ambiguous without noTests, prod with noTests=true.
  const callAmb = await mod.resolveCallableTarget(fakeMixed, mixedFile, { kind: "symbol", symbolSpec: "Build" }, "lsp", "csharp");
  assert.strictEqual(callAmb.status, "ambiguous");
  const callOk = await mod.resolveCallableTarget(
    fakeMixed,
    mixedFile,
    { kind: "symbol", symbolSpec: "Build" },
    "lsp",
    "csharp",
    { noTests: true, workspaceRoot: ws },
  );
  assert.strictEqual(callOk.status, "ok");
  assert.strictEqual(callOk.target.defLine, 3);

  const anyOk = await mod.resolveAnySymbolTarget(
    fakeMixed,
    mixedFile,
    { kind: "symbol", symbolSpec: "Build" },
    "lsp",
    "csharp",
    { noTests: true, workspaceRoot: ws },
  );
  assert.strictEqual(anyOk.status, "ok");
  assert.strictEqual(anyOk.target.defLine, 3);

  // Explicit test container still resolves test target even with noTests=true.
  const explicitTest = await mod.resolveCallableTarget(
    fakeMixed,
    mixedFile,
    { kind: "symbol", symbolSpec: "Suite.Build" },
    "lsp",
    "csharp",
    { noTests: true, workspaceRoot: ws },
  );
  assert.strictEqual(explicitTest.status, "ok");
  assert.strictEqual(explicitTest.target.defLine, 7);

  // All-test collision stays honest ambiguous (never not-found).
  const allTestAmb = await mod.resolveCallableTarget(
    fakeAllTest,
    allTestFile,
    { kind: "symbol", symbolSpec: "Dup" },
    "lsp",
    "csharp",
    { noTests: true, workspaceRoot: ws },
  );
  assert.strictEqual(allTestAmb.status, "ambiguous");
  assert.strictEqual(allTestAmb.candidates.length, 2);
});

test("packWithExtractor resolves prod Rust impl method under noTests=true + noCallers=true and omits callers", async () => {
  const ws = mkTempDir("c80-v98-packcore-");
  const rsSrc = [
    "pub struct BatchMeta { pub id: u64 }",
    "impl BatchMeta {",
    "    pub fn new(id: u64) -> Self { Self { id } }",
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "    fn new() -> u64 { 0 }",
    "}",
  ].join("\n");
  writeFiles(ws, { "src/lib.rs": rsSrc });
  const file = path.join(ws, "src/lib.rs");

  const docSymbols = [
    {
      name: "impl BatchMeta",
      kind: 5,
      range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
      selectionRange: { start: { line: 1, character: 5 }, end: { line: 1, character: 14 } },
      children: [
        {
          name: "new",
          kind: 6,
          range: { start: { line: 2, character: 4 }, end: { line: 2, character: 47 } },
          selectionRange: { start: { line: 2, character: 11 }, end: { line: 2, character: 14 } },
        },
      ],
    },
    {
      name: "tests",
      kind: 2,
      range: { start: { line: 5, character: 0 }, end: { line: 7, character: 1 } },
      selectionRange: { start: { line: 5, character: 4 }, end: { line: 5, character: 9 } },
      children: [
        {
          name: "new",
          kind: 12,
          range: { start: { line: 6, character: 4 }, end: { line: 6, character: 25 } },
          selectionRange: { start: { line: 6, character: 7 }, end: { line: 6, character: 10 } },
        },
      ],
    },
  ];

  let callersCalled = 0;
  let receivedCallersParams;
  const fakeHandle = {
    documentSymbols: async () => docSymbols,
    callers: async (p) => {
      callersCalled += 1;
      receivedCallersParams = p;
      return {
        status: "ok",
        result: {
          target: { symbol: "BatchMeta::new", file, line: 3, character: 12 },
          callers: [],
          blastCount: 0,
          provenZero: true,
          truncated: false,
          reach: [],
        },
      };
    },
  };

  const out = await mod.packWithExtractor(fakeHandle, {
    file,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "new" },
    budget: 2000,
    maxTypes: 6,
    maxLines: 100,
    maxCallers: 20,
    noShapes: true,
    noReach: false,
    noCallers: true,
    noTests: true,
    usages: false,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.body.startLine, 3);
  assert.strictEqual(out.result.callers, undefined);
  assert.strictEqual(callersCalled, 1);
  assert.strictEqual(receivedCallersParams.skipCallers, true);
  assert.strictEqual(receivedCallersParams.noTests, true);
});

// ---------------------------------------------------------------------------
// 5. CLI bare-symbol all-test collision stays ambiguous-symbol
// ---------------------------------------------------------------------------

test("CLI bare-symbol --no-tests keeps all-test TS collision ambiguous-symbol (never not-found)", () => {
  const ws = mkTempDir("c80-v98-ts-alltest-");
  const runtimeDir = mkRuntimeDir("c80-v98-rt-");
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2020", module: "commonjs", strict: true } }),
    "src/a.test.ts": "export function onlyTestSym(x: number): number { return x; }\n",
    "specs/b.ts": "export function onlyTestSym(x: number): number { return x + 1; }\n",
  });
  linkTs(ws);
  try {
    for (const cmd of ["callers", "refs"]) {
      const res = runCli([cmd, "onlyTestSym", "--no-tests", "--root", ws, "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(res.status, 2, `${cmd} expected exit 2, got ${res.status}: ${res.stdout} ${res.stderr}`);
      const env = JSON.parse(res.stdout);
      assert.strictEqual(env.error.code, "ambiguous-symbol", `${cmd} must stay ambiguous-symbol`);
    }
  } finally {
    stopDaemon(ws, runtimeDir);
  }
});

test("isTestCaller classifies C# [TestClass]/[TestFixture] helpers as test and avoids 1-line [Fact] lookback bleed", () => {
  const ws = mkTempDir("c80-v98-cs-caller-");
  const lines = [
    "namespace Demo;",
    "public class Mixed {",
    "    [Fact] public void OneLineTest() { Target(); }",
    "    public void ProdAfterFact() { Target(); }",
    "}",
    "[TestClass]",
    "public class Suite {",
    "    public void Helper() { Target(); }",
    "}",
    "[TestFixture]",
    "public class NUnitSuite {",
    "    public void FixtureHelper() { Target(); }",
    "}",
  ];
  const filePath = path.join(ws, "Mixed.cs");
  writeFiles(ws, { "Mixed.cs": lines.join("\n") });
  const cache = new Map();

  const rows = [
    { name: "OneLineTest", line0: 2, expected: true },
    { name: "ProdAfterFact", line0: 3, expected: false },
    { name: "Helper", line0: 7, expected: true },
    { name: "FixtureHelper", line0: 11, expected: true },
  ];
  for (const row of rows) {
    assert.strictEqual(
      mod.isTestCaller({
        languageId: "csharp",
        name: row.name,
        filePath,
        workspaceRoot: ws,
        inWorkspace: true,
        lines,
        rangeStartLine0: row.line0,
        selectionStartLine0: row.line0,
        csharpTestSpanCache: cache,
      }),
      row.expected,
      `row [${row.name}]`,
    );
  }
  assert.strictEqual(cache.has(filePath), true, "expected csharpTestSpanCache to be populated");
});

test("same-file --no-tests tie-breaker ignores ancestor /tests/ dir when workspaceRoot is omitted", async () => {
  const outer = mkTempDir("c80-v98-anc-tests-");
  const rsDir = path.join(outer, "tests", "my-crate", "src");
  const csDir = path.join(outer, "tests", "my-app", "src");
  const rsSrc = [
    "pub fn dup() -> i32 { 1 }",
    "#[cfg(test)]",
    "mod inner {",
    "    pub fn dup() -> i32 { 2 }",
    "}",
    "#[test]",
    "fn smoke() {}",
  ].join("\n");
  const csSrc = [
    "namespace Demo;",
    "public class Prod {",
    "    public void Run() {}",
    "}",
    "[TestClass]",
    "public class Suite {",
    "    public void Run() {}",
    "}",
  ].join("\n");
  const rsFile = path.join(rsDir, "lib.rs");
  const csFile = path.join(csDir, "Svc.cs");
  fs.mkdirSync(rsDir, { recursive: true });
  fs.mkdirSync(csDir, { recursive: true });
  fs.writeFileSync(rsFile, rsSrc, "utf8");
  fs.writeFileSync(csFile, csSrc, "utf8");

  const fakeRs = {
    documentSymbols: async () => [
      {
        name: "dup",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 25 } },
        selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } },
      },
      {
        name: "inner",
        kind: 2,
        range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
        selectionRange: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } },
        children: [
          {
            name: "dup",
            kind: 12,
            range: { start: { line: 3, character: 4 }, end: { line: 3, character: 29 } },
            selectionRange: { start: { line: 3, character: 11 }, end: { line: 3, character: 14 } },
          },
        ],
      },
    ],
  };
  const fakeCs = {
    documentSymbols: async () => [
      {
        name: "Prod",
        kind: 5,
        range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
        selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 17 } },
        children: [
          {
            name: "Run",
            kind: 6,
            range: { start: { line: 2, character: 4 }, end: { line: 2, character: 24 } },
            selectionRange: { start: { line: 2, character: 16 }, end: { line: 2, character: 19 } },
          },
        ],
      },
      {
        name: "Suite",
        kind: 5,
        range: { start: { line: 5, character: 0 }, end: { line: 7, character: 1 } },
        selectionRange: { start: { line: 5, character: 13 }, end: { line: 5, character: 18 } },
        children: [
          {
            name: "Run",
            kind: 6,
            range: { start: { line: 6, character: 4 }, end: { line: 6, character: 24 } },
            selectionRange: { start: { line: 6, character: 16 }, end: { line: 6, character: 19 } },
          },
        ],
      },
    ],
  };

  for (const [label, resolver] of [
    ["resolveCallableTarget", mod.resolveCallableTarget],
    ["resolveAnySymbolTarget", mod.resolveAnySymbolTarget],
  ]) {
    const rsOut = await resolver(
      fakeRs,
      rsFile,
      { kind: "symbol", symbolSpec: "dup" },
      "lsp",
      "rust",
      { noTests: true },
    );
    assert.strictEqual(rsOut.status, "ok", `${label} Rust under /tests/ must resolve prod`);
    assert.strictEqual(rsOut.target.defLine, 1);

    const csOut = await resolver(
      fakeCs,
      csFile,
      { kind: "symbol", symbolSpec: "Run" },
      "lsp",
      "csharp",
      { noTests: true },
    );
    assert.strictEqual(csOut.status, "ok", `${label} C# under /tests/ must resolve prod`);
    assert.strictEqual(csOut.target.defLine, 3);
  }
});
