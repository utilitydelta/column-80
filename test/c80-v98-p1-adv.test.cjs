"use strict";

// Frame-free adversarial tests for Phase 1 (T1-3 + T1-5).
// Controls (expected to pass) and adversarial probes (expected to fail only if a
// real defect exists in Phase 1 code) are cleanly separated.
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p1-adv.test.cjs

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
  "c80-v98-p1-adv",
  [
    'export { isIgnoredWorkspaceDepDir, isIgnoredScanDir } from "../src/cli/ignoreDirs";',
    'export { isTestFilePath, queryNamesTestContainer, findCSharpTestMethodSpans, isTestReferenceSite } from "../src/cli/testSite";',
    'export { skipCSharpStringOrChar } from "../src/core/csharpLex";',
    'export { callersWithExtractor, isWorkspaceOwnedFile, isTestCaller } from "../src/cli/callersCore";',
    'export { resolveCallableTarget, resolveAnySymbolTarget } from "../src/cli/addressing";',
    'export { isWorkspaceOwnedFindFile } from "../src/cli/findCore";',
    'export { collectOutlineDirectoryFiles } from "../src/cli/outlineCore";',
    'export { scanInactiveRustFeatureCandidates } from "../src/cli/rustFeatures";',
  ].join("\n"),
);

const tempDirs = [];

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return fs.realpathSync(full);
}

function linkTsNodeModules(ws) {
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  const dst = path.join(nm, "typescript");
  if (!fs.existsSync(dst)) {
    fs.symlinkSync(TYPESCRIPT_DIR, dst, "dir");
  }
}

function runC80(args, cwd) {
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  let json;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = undefined;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function stopDaemon(ws) {
  try {
    runC80(["daemon", "stop", "--root", ws], ws);
  } catch {
    // ignore cleanup failures
  }
}

test.after(() => {
  for (const dir of tempDirs) {
    stopDaemon(dir);
  }
  cleanup();
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

// ---------------------------------------------------------------------------
// CONTROLS (passing checks covering Phase 1 boundaries across 5 languages)
// ---------------------------------------------------------------------------

test("CONTROL [ignoreDirs]: case sensitivity, empty suffix/prefix, and workspace-dep vs scan split", () => {
  // Always ignored by both profiles (case-insensitive)
  for (const seg of [
    ".git",
    ".GIT",
    ".cargo",
    "target",
    "TARGET",
    "target-",
    "target-gate",
    "TARGET-CI",
    "node_modules",
    "vendor",
    ".venv",
    ".venv-",
    ".venv-312",
    "venv",
    "venv-",
    "VENV-DEV",
    "site-packages",
    "dist-packages",
    "__pycache__",
    ".tox",
    ".nox",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "pkg.egg-info",
    "PKG.EGG-INFO",
    ".egg-info",
    "obj",
    ".vs",
    ".next",
    ".nuxt",
    ".turbo",
  ]) {
    assert.strictEqual(mod.isIgnoredWorkspaceDepDir(seg), true, `dep should ignore ${seg}`);
    assert.strictEqual(mod.isIgnoredScanDir(seg), true, `scan should ignore ${seg}`);
    assert.strictEqual(mod.isIgnoredScanDir(seg, { skipHidden: true }), true, `scan+hidden should ignore ${seg}`);
  }

  // Allowed in dep profile, ignored in scan profile
  for (const seg of ["bin", "BIN", "dist", "DIST", "build", "out", "coverage", "htmlcov", ".svelte-kit"]) {
    assert.strictEqual(mod.isIgnoredWorkspaceDepDir(seg), false, `dep should keep ${seg}`);
    assert.strictEqual(mod.isIgnoredScanDir(seg), true, `scan should ignore ${seg}`);
  }

  // Allowed in both profiles (unless skipHidden for dot-dir)
  for (const seg of ["src", "pkg", "cmd", "tests", "lib", "crates", "internal", "packages", "my-target-foo", "targetfoo", "egg-info", "my-venv"]) {
    assert.strictEqual(mod.isIgnoredWorkspaceDepDir(seg), false, `dep should keep ${seg}`);
    assert.strictEqual(mod.isIgnoredScanDir(seg), false, `scan should keep ${seg}`);
  }

  assert.strictEqual(mod.isIgnoredScanDir(".custom"), false);
  assert.strictEqual(mod.isIgnoredScanDir(".custom", { skipHidden: true }), true);
  assert.strictEqual(mod.isIgnoredWorkspaceDepDir(".custom"), false);
});

test("CONTROL [queryNamesTestContainer]: explicit test containers vs legit production names", () => {
  for (const prod of [
    "contest::run",
    "latest::get",
    "attest::verify",
    "aspects::apply",
    "protest::file",
    "manifest::load",
    "inspect::dump",
    "OrderContest.Run",
    "PriceLatest.Get",
    "tests",
    "test",
    "spec",
    "specs",
    "OrderTests",
    "FooSpec",
  ]) {
    assert.strictEqual(mod.queryNamesTestContainer(prod), false, `prod query must not trip: ${prod}`);
  }

  for (const testQ of [
    "tests::new",
    "test::new",
    "mod_a::tests::helper",
    "__tests__::helper",
    "OrderTests.Create",
    "OrderTest.Create",
    "FooSpec.Run",
    "FooSpecs.Run",
    "my_test::helper",
    "my_specs::run",
    "unit-test.run",
    "unit.spec.run",
    "OrderTests<int>.Create",
  ]) {
    assert.strictEqual(mod.queryNamesTestContainer(testQ), true, `test query must match: ${testQ}`);
  }
});

test("CONTROL [isTestFilePath]: 5-language classification & ancestor isolation", () => {
  const ws = "/tmp/test/specs/my-ws";
  // Production files under test/specs ancestor stay false when inWorkspace=true
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/src/app.ts`, ws, true), false);
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/src/contest.ts`, ws, true), false);
  assert.strictEqual(mod.isTestFilePath("python", `${ws}/app/service.py`, ws, true), false);
  assert.strictEqual(mod.isTestFilePath("csharp", `${ws}/Services/OrderService.cs`, ws, true), false);
  assert.strictEqual(mod.isTestFilePath("csharp", `${ws}/Services/Contest.cs`, ws, true), false);
  assert.strictEqual(mod.isTestFilePath("go", `${ws}/pkg/store.go`, ws, true), false);
  assert.strictEqual(mod.isTestFilePath("rust", `${ws}/src/lib.rs`, ws, true), false);

  // Test files across all 5 languages
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/specs/client.ts`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/Tests/client.ts`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/src/client_test.ts`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/src/client_test.tsx`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/src/client_test.js`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/src/client_spec.ts`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/src/client_spec.js`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("typescript", `${ws}/src/client.test.mts`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("python", `${ws}/Tests/check.py`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("python", `${ws}/app/service_tests.py`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("python", `${ws}/app/test_service.py`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("python", `${ws}/app/service_test.py`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("csharp", `${ws}/OrderSpec.cs`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("csharp", `${ws}/OrderSpecs.cs`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("csharp", `${ws}/DataTests/Helper.cs`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("rust", `${ws}/tests/integration.rs`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("rust", `${ws}/src/foo_test.rs`, ws, true), true);
  assert.strictEqual(mod.isTestFilePath("go", `${ws}/pkg/store_test.go`, ws, true), true);
});

test("CONTROL [findCSharpTestMethodSpans]: attributes, comments, strings, primary ctors, expression bodies, list patterns", () => {
  const lines = [
    "// [TestClass]",
    "/* [TestClass] */",
    "/// <summary>[TestClass]</summary>",
    "public class ProdLeading {",
    '  public string S = "[TestClass] } {";',
    '  public string V = @"[TestClass] "" } {";',
    '  public string R = """[TestClass] } { """;',
    '  public string I = $"{(true ? "}" : "{")}";',
    "  public void Run() { }",
    "}",
    "[method: TestClass]",
    "public class BadTarget {",
    "  public void Run() { }",
    "}",
    "[type: TestClass]",
    '[Obsolete("reason with { } and ] and ,")]',
    "public class PrimaryTests(object dep) : System.Object {",
    "  public void Helper() => dep.ToString();",
    "}",
    "public class ProdAfterPrimary {",
    "  public void Keep() { }",
    "}",
    "[Serializable, TestFixture(typeof(int))]",
    "public class NestedHost {",
    "  public void HelperInFixture() { }",
    "}",
    "public class OuterProd {",
    "  public void Before() { }",
    "  [TestClass]",
    "  public class InnerTest {",
    "    public void Inside() { }",
    "  }",
    "  public void After() { }",
    "}",
    "public class MethodCases {",
    "  [FactAttribute] public void OneLine() { }",
    "  public void RightAfterOneLine() { }",
    "  [DisplayName(\"a, Fact\")]",
    "  public void NotATest() { }",
    "  [Trait(\"k\", \"v\"), Fact]",
    "  [InlineData(new[] { 1, 2 })]",
    "  public void ExprBody() =>",
    "    Helper(new object { }, () => { });",
    "  public void AfterExprBody() { }",
    "  public int ListPat(int[] xs) => xs switch { [Fact] => 1, [Test] when xs.Length > 0 => 2, [Test] or [Fact] => 3, _ => 0 };",
    "  public void AfterListPat() { }",
    "}",
  ];
  const spans = mod.findCSharpTestMethodSpans(lines, "/ws/Mixed.cs");
  const isCovered = (line1) => spans.some((s) => line1 - 1 >= s.startLine0 && line1 - 1 <= s.endLine0);

  assert.strictEqual(isCovered(9), false, "ProdLeading.Run");
  assert.strictEqual(isCovered(13), false, "BadTarget.Run ([method: TestClass])");
  assert.strictEqual(isCovered(18), true, "PrimaryTests.Helper ([type: TestClass] + primary ctor + expr body)");
  assert.strictEqual(isCovered(21), false, "ProdAfterPrimary.Keep");
  assert.strictEqual(isCovered(25), true, "NestedHost.HelperInFixture ([Serializable, TestFixture])");
  assert.strictEqual(isCovered(28), false, "OuterProd.Before");
  assert.strictEqual(isCovered(31), true, "InnerTest.Inside");
  assert.strictEqual(isCovered(33), false, "OuterProd.After");
  assert.strictEqual(isCovered(36), true, "OneLine [FactAttribute]");
  assert.strictEqual(isCovered(37), false, "RightAfterOneLine (no lookback bleed)");
  assert.strictEqual(isCovered(39), false, "NotATest ([DisplayName(\"a, Fact\")])");
  assert.strictEqual(isCovered(42), true, "ExprBody ([Trait, Fact] + [InlineData(new[]{})])");
  assert.strictEqual(isCovered(44), false, "AfterExprBody");
  assert.strictEqual(isCovered(46), false, "AfterListPat");
});

test("CONTROL [CLI TS]: batch callers/refs with --no-tests, bare symbols, and all-test refusal", () => {
  const ws = mkTempDir("c80-v98-p1-adv-ts-");
  linkTsNodeModules(ws);
  writeFile(ws, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS", strict: true }, include: ["src/**/*", "specs/**/*", "Tests/**/*"] }));
  writeFile(ws, "src/a.ts", "export function buildA(): number { return 1; }\nexport function callA(): number { return buildA(); }\n");
  writeFile(ws, "src/a.test.ts", "export function buildA(): number { return 2; }\n");
  writeFile(ws, "src/b.ts", "export function buildB(): number { return 3; }\n");
  writeFile(ws, "specs/b.ts", "export function buildB(): number { return 4; }\n");
  writeFile(ws, "src/only.test.ts", "export function onlyTest(): number { return 5; }\n");
  writeFile(ws, "specs/only.ts", "export function onlyTest(): number { return 6; }\n");
  writeFile(ws, "src/single.ts", "export function solo(): number { return 7; }\nexport function callSolo(): number { return solo(); }\n");

  const callersBatch = runC80(["callers", "buildA", "buildB", "onlyTest", "--no-tests", "--json", "--root", ws], ws);
  assert.strictEqual(callersBatch.status, 0, `expected exit 0 on partial success batch: ${callersBatch.stderr} ${callersBatch.stdout}`);
  const cResults = callersBatch.json.result.results;
  assert.strictEqual(cResults.length, 3);
  assert.strictEqual(cResults[0].ok, true, JSON.stringify(cResults[0]));
  assert.match(cResults[0].result.file, /src\/a\.ts$/);
  assert.strictEqual(cResults[1].ok, true, JSON.stringify(cResults[1]));
  assert.match(cResults[1].result.file, /src\/b\.ts$/);
  assert.strictEqual(cResults[2].ok, false, JSON.stringify(cResults[2]));
  assert.strictEqual(cResults[2].error.code, "ambiguous-symbol", JSON.stringify(cResults[2]));

  const refsBatch = runC80(["refs", "buildA", "buildB", "onlyTest", "--no-tests", "--json", "--root", ws], ws);
  assert.strictEqual(refsBatch.status, 0, `expected exit 0 on partial success batch: ${refsBatch.stderr} ${refsBatch.stdout}`);
  const rResults = refsBatch.json.result.results;
  assert.strictEqual(rResults[0].ok, true, JSON.stringify(rResults[0]));
  assert.match(rResults[0].result.file, /src\/a\.ts$/);
  assert.strictEqual(rResults[1].ok, true, JSON.stringify(rResults[1]));
  assert.match(rResults[1].result.file, /src\/b\.ts$/);
  assert.strictEqual(rResults[2].ok, false, JSON.stringify(rResults[2]));
  assert.strictEqual(rResults[2].error.code, "ambiguous-symbol", JSON.stringify(rResults[2]));

  // Explicit test file path still works under --no-tests
  const explicitTest = runC80(["refs", "src/a.test.ts::buildA", "--no-tests", "--json", "--root", ws], ws);
  assert.strictEqual(explicitTest.status, 0, `explicit test target failed: ${explicitTest.stderr} ${explicitTest.stdout}`);
  assert.match(explicitTest.json.result.file, /src\/a\.test\.ts$/);

  // Explicit <file>:<line> still works under --no-tests
  const lineTarget = runC80(["refs", "src/a.test.ts:1", "--no-tests", "--json", "--root", ws], ws);
  assert.strictEqual(lineTarget.status, 0, `line target failed: ${lineTarget.stderr} ${lineTarget.stdout}`);
  assert.match(lineTarget.json.result.file, /src\/a\.test\.ts$/);

  // Non-ambiguous pack --no-tests --no-callers still emits warning and omits callers
  const packSolo = runC80(["pack", "src/single.ts::solo", "--no-tests", "--no-callers", "--json", "--root", ws], ws);
  assert.strictEqual(packSolo.status, 0, `pack solo failed: ${packSolo.stderr} ${packSolo.stdout}`);
  assert.strictEqual(packSolo.json.result.callers, undefined);
  assert.ok(packSolo.json.meta.warnings.includes("--no-tests ignored because --no-callers is set"));
});

test("CONTROL [ignoreDirs walkers]: outline & find skip target-*, venv-*, __pycache__, dist, build, .next, *.egg-info", () => {
  const ws = mkTempDir("c80-v98-p1-adv-walk-");
  writeFile(ws, "src/keep.py", "def keep(): return 1\n");
  writeFile(ws, "target-gate/leak.rs", "fn leak() {}\n");
  writeFile(ws, "target-/leak2.rs", "fn leak2() {}\n");
  writeFile(ws, "venv-312/leak.py", "def leak_v(): return 1\n");
  writeFile(ws, "__pycache__/leak.py", "def leak_pc(): return 1\n");
  writeFile(ws, "pkg.egg-info/leak.py", "def leak_egg(): return 1\n");
  writeFile(ws, ".egg-info/leak.py", "def leak_bare_egg(): return 1\n");
  writeFile(ws, "dist/leak.ts", "export function leakDist() {}\n");
  writeFile(ws, "build/leak.ts", "export function leakBuild() {}\n");
  writeFile(ws, ".next/leak.ts", "export function leakNext() {}\n");

  const collected = mod.collectOutlineDirectoryFiles([ws], ws);
  const files = collected.files.map((f) => f.relPath);
  assert.deepStrictEqual(files, ["src/keep.py"]);

  assert.strictEqual(mod.isWorkspaceOwnedFindFile(path.join(ws, "src/keep.py"), ws), true);
  for (const bad of [
    "target-gate/leak.rs",
    "target-/leak2.rs",
    "venv-312/leak.py",
    "__pycache__/leak.py",
    "pkg.egg-info/leak.py",
    ".egg-info/leak.py",
    "dist/leak.ts",
    "build/leak.ts",
    ".next/leak.ts",
  ]) {
    assert.strictEqual(mod.isWorkspaceOwnedFindFile(path.join(ws, bad), ws), false, `find must reject ${bad}`);
  }
});

test("CONTROL [rustFeatures]: scanInactiveRustFeatureCandidates skips target-, target-gate, TARGET-CI", () => {
  const ws = mkTempDir("c80-v98-p1-adv-rsfeat-");
  writeFile(ws, "Cargo.toml", '[package]\nname = "adv"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\nextra = []\n');
  const srcLib = writeFile(
    ws,
    "src/lib.rs",
    [
      "pub fn target_fn() {}",
      '#[cfg(feature = "extra")]',
      "pub fn real_caller() { target_fn(); }",
      "",
    ].join("\n"),
  );
  writeFile(
    ws,
    "target-gate/fake.rs",
    ['#[cfg(feature = "extra")]', "pub fn fake_gate() { target_fn(); }", ""].join("\n"),
  );
  writeFile(
    ws,
    "target-/fake2.rs",
    ['#[cfg(feature = "extra")]', "pub fn fake_dash() { target_fn(); }", ""].join("\n"),
  );
  writeFile(
    ws,
    "TARGET-CI/fake3.rs",
    ['#[cfg(feature = "extra")]', "pub fn fake_ci() { target_fn(); }", ""].join("\n"),
  );

  const scan = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: srcLib,
    targetDefLine0: 0,
    targetSymbol: "target_fn",
    mode: "refs",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 2,
  });
  const candidateFiles = scan.candidates.map((c) => path.relative(ws, c.file).split(path.sep).join("/"));
  assert.deepStrictEqual(candidateFiles, ["src/lib.rs"]);
});

// ---------------------------------------------------------------------------
// ADVERSARIAL PROBES (each assertion verifies a concrete, suspected defect)
// ---------------------------------------------------------------------------

test("ADV-1 [C# isTestCaller vs isTestReferenceSite]: [TestClass] helper & 1-line [Fact] lookback bleed in callersCore", () => {
  const ws = mkTempDir("c80-v98-p1-adv-cs-caller-");
  const checksFile = writeFile(
    ws,
    "Services/OrderChecks.cs",
    [
      "using Microsoft.VisualStudio.TestTools.UnitTesting;",
      "[TestClass]",
      "public class OrderChecks",
      "{",
      "    private void Helper() { Svc.Run(); }",
      "}",
      "public class Mixed",
      "{",
      "    [Fact] public void OneLine() { Assert.True(true); }",
      "    public void ProdAfter() { Svc.Run(); }",
      "}",
      "",
    ].join("\n"),
  );
  const lines = fs.readFileSync(checksFile, "utf8").split("\n");

  // Oracle: isTestReferenceSite (new Phase 1 classifier)
  assert.strictEqual(
    mod.isTestReferenceSite({
      languageId: "csharp",
      filePath: checksFile,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      line0: 4, // Helper() inside [TestClass]
    }),
    true,
  );
  assert.strictEqual(
    mod.isTestReferenceSite({
      languageId: "csharp",
      filePath: checksFile,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      line0: 9, // ProdAfter() immediately after 1-line [Fact]
    }),
    false,
  );

  // Check callersCore.isTestCaller parity on [TestClass] helper
  assert.strictEqual(
    mod.isTestCaller({
      languageId: "csharp",
      name: "OrderChecks.Helper",
      filePath: checksFile,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      rangeStartLine0: 4,
      selectionStartLine0: 4,
    }),
    true,
    "isTestCaller must classify helper inside [TestClass] as test (matches isTestReferenceSite)",
  );
});

test("ADV-1b [C# isTestCaller vs isTestReferenceSite]: 1-line [Fact] lookback bleed onto next production method", () => {
  const ws = mkTempDir("c80-v98-p1-adv-cs-bleed-");
  const checksFile = writeFile(
    ws,
    "Services/Mixed.cs",
    [
      "public class Mixed",
      "{",
      "    [Fact] public void OneLine() { Assert.True(true); }",
      "    public void ProdAfter() { Svc.Run(); }",
      "}",
      "",
    ].join("\n"),
  );
  const lines = fs.readFileSync(checksFile, "utf8").split("\n");
  assert.strictEqual(
    mod.isTestReferenceSite({
      languageId: "csharp",
      filePath: checksFile,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      line0: 3,
    }),
    false,
  );
  assert.strictEqual(
    mod.isTestCaller({
      languageId: "csharp",
      name: "Mixed.ProdAfter",
      filePath: checksFile,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      rangeStartLine0: 3,
      selectionStartLine0: 3,
    }),
    false,
    "isTestCaller must not bleed 1-line [Fact] onto immediately following production method",
  );
});

test.todo("ADV-2 [deferred P1-D1]: NUnit 4 / C# 11 [TestFixture<T>] and [TestCase<T>]");

test.todo("ADV-3 [deferred P1-D2]: plural *_tests.ts / *_specs.ts / *.tests.ts and Rust Tests/");

test("ADV-4 [addressing resolveCallableTarget]: omitted workspaceRoot under /tmp/test/ ancestor breaks --no-tests tie-break", async () => {
  const outer = mkTempDir("c80-v98-p1-adv-anc-");
  const ws = path.join(outer, "test", "my-crate");
  const file = writeFile(
    ws,
    "src/lib.rs",
    [
      "pub struct Foo;",
      "impl Foo {",
      "    pub fn new() -> Foo { Foo }",
      "}",
      "#[cfg(test)]",
      "mod tests {",
      "    pub fn new() {}",
      "}",
      "",
    ].join("\n"),
  );
  const uri = pathToFileURL(file).href;
  const extractor = {
    documentSymbols: async (u) => {
      assert.strictEqual(u, uri);
      return [
        {
          name: "Foo",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
          selectionRange: { start: { line: 1, character: 5 }, end: { line: 1, character: 8 } },
          children: [
            {
              name: "new",
              kind: 6,
              range: { start: { line: 2, character: 4 }, end: { line: 2, character: 33 } },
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
              range: { start: { line: 6, character: 4 }, end: { line: 6, character: 18 } },
              selectionRange: { start: { line: 6, character: 11 }, end: { line: 6, character: 14 } },
            },
          ],
        },
      ];
    },
  };
  // Same test under /tmp/.../tests/my-crate/src/lib.rs WITHOUT workspaceRoot
  const ws2 = path.join(outer, "tests", "my-crate");
  const file2 = writeFile(
    ws2,
    "src/lib.rs",
    [
      "pub struct Foo;",
      "impl Foo {",
      "    pub fn new() -> Foo { Foo }",
      "}",
      "#[cfg(test)]",
      "mod tests {",
      "    pub fn new() {}",
      "}",
      "",
    ].join("\n"),
  );
  const uri2 = pathToFileURL(file2).href;
  const res = await mod.resolveCallableTarget(
    {
      documentSymbols: async (u) => {
        assert.strictEqual(u, uri2);
        return [
          {
            name: "Foo",
            kind: 5,
            range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
            selectionRange: { start: { line: 1, character: 5 }, end: { line: 1, character: 8 } },
            children: [
              {
                name: "new",
                kind: 6,
                range: { start: { line: 2, character: 4 }, end: { line: 2, character: 33 } },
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
                range: { start: { line: 6, character: 4 }, end: { line: 6, character: 18 } },
                selectionRange: { start: { line: 6, character: 11 }, end: { line: 6, character: 14 } },
              },
            ],
          },
        ];
      },
    },
    file2,
    { kind: "symbol", symbolSpec: "new" },
    "lsp",
    "rust",
    { noTests: true },
  );
  assert.strictEqual(res.status, "ok", `expected ok even when ancestor path contains /tests/, got: ${JSON.stringify(res)}`);
});

test("ADV-5 [C# findCSharpTestMethodSpans]: [TestClass] with empty C# 12 primary-ctor semicolon before prod class", () => {
  const lines = [
    "[TestClass]",
    "public class EmptySuite;",
    "public class ProdClass",
    "{",
    "    public void Run() { }",
    "}",
    "",
  ];
  const spans = mod.findCSharpTestMethodSpans(lines, "/ws/EmptySuite.cs");
  const isCovered = (line1) => spans.some((s) => line1 - 1 >= s.startLine0 && line1 - 1 <= s.endLine0);
  assert.strictEqual(isCovered(5), false, "ProdClass.Run must not be swallowed after [TestClass] class;");
});

test("ADV-6 [C# findCSharpTestMethodSpans]: multi-line attribute with comment containing brace before [TestClass] body", () => {
  const lines = [
    "[TestClass /* { */]",
    "[Description(\"\"\"",
    "  not a } closing brace",
    "\"\"\")]",
    "public class AttrBraceTests<T>",
    "    where T : class",
    "{",
    "    public void Helper() { Svc.Run(); }",
    "}",
    "public class ProdAfter",
    "{",
    "    public void Run() { }",
    "}",
    "",
  ];
  const spans = mod.findCSharpTestMethodSpans(lines, "/ws/AttrBrace.cs");
  const isCovered = (line1) => spans.some((s) => line1 - 1 >= s.startLine0 && line1 - 1 <= s.endLine0);
  assert.strictEqual(isCovered(8), true, "Helper inside AttrBraceTests should be covered");
  assert.strictEqual(isCovered(12), false, "ProdAfter.Run should not be covered");
});

test("ADV-8 [ignoreDirs]: TS callers isWorkspaceOwnedFile keeps src/bin & dist, drops target & obj", () => {
  const ws = mkTempDir("c80-v98-p1-adv-owned-");
  const srcBin = writeFile(ws, "src/bin/tool.ts", "export function f() {}\n");
  const distFile = writeFile(ws, "dist/index.js", "exports.f = () => {};\n");
  const targetFile = writeFile(ws, "target/gen.ts", "export function g() {}\n");
  const objFile = writeFile(ws, "obj/gen.cs", "class C {}\n");
  assert.strictEqual(mod.isWorkspaceOwnedFile(srcBin, ws), true);
  assert.strictEqual(mod.isWorkspaceOwnedFile(distFile, ws), true);
  assert.strictEqual(mod.isWorkspaceOwnedFile(targetFile, ws), false);
  assert.strictEqual(mod.isWorkspaceOwnedFile(objFile, ws), false);
});

test("CONTROL [Rust pack]: explicit tests::new and --no-tests without --no-callers", () => {
  const ws = mkTempDir("c80-v98-p1-adv-rs-pack-");
  writeFile(
    ws,
    "Cargo.toml",
    '[package]\nname = "advpack"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  writeFile(
    ws,
    "src/lib.rs",
    [
      "pub struct EventBatchMetadata;",
      "impl EventBatchMetadata {",
      "    pub fn new() -> Self { Self }",
      "}",
      "#[cfg(test)]",
      "mod tests {",
      "    pub fn new() {}",
      "}",
      "",
    ].join("\n"),
  );
  // Explicit test container under --no-tests --no-callers must still resolve tests::new
  const testTarget = runC80(["pack", "src/lib.rs::tests::new", "--no-tests", "--no-callers", "--json", "--root", ws], ws);
  assert.strictEqual(testTarget.status, 0, `tests::new failed: ${testTarget.stderr} ${testTarget.stdout}`);
  assert.strictEqual(testTarget.json.result.body.defLine, 7, JSON.stringify(testTarget.json.result));
  assert.strictEqual(testTarget.json.result.callers, undefined);
  assert.ok(testTarget.json.meta.warnings.includes("--no-tests ignored because --no-callers is set"));

  // Without --no-callers, --no-tests resolves EventBatchMetadata::new and must NOT emit the ignored warning
  const prodWithCallers = runC80(["pack", "src/lib.rs::new", "--no-tests", "--json", "--root", ws], ws);
  assert.strictEqual(prodWithCallers.status, 0, `new --no-tests failed: ${prodWithCallers.stderr} ${prodWithCallers.stdout}`);
  assert.strictEqual(prodWithCallers.json.result.body.defLine, 3, JSON.stringify(prodWithCallers.json.result));
  assert.ok(!prodWithCallers.json.meta.warnings.includes("--no-tests ignored because --no-callers is set"));
});

test("ADV-10 [C# findCSharpTestMethodSpans]: attribute with verbatim string containing ] and raw string containing }", () => {
  const lines = [
    "[TestClass]",
    '[Description(@"]")]',
    "public class VerbatimBracketTests",
    "{",
    "    public void Helper() { Svc.Run(); }",
    "}",
    "public class ProdClean",
    "{",
    "    public void Run() { }",
    "}",
    "",
  ];
  const spans = mod.findCSharpTestMethodSpans(lines, "/ws/VerbatimBracket.cs");
  const isCovered = (line1) => spans.some((s) => line1 - 1 >= s.startLine0 && line1 - 1 <= s.endLine0);
  assert.strictEqual(isCovered(5), true, "Helper inside VerbatimBracketTests");
  assert.strictEqual(isCovered(9), false, "ProdClean.Run");
});

test("ADV-11 [C# csharpLex]: interpolated verbatim/raw string edge cases in class bodies", () => {
  const text = '$$"""{{new { A = "}" }}}""" + ";";';
  const end = mod.skipCSharpStringOrChar(text, 0);
  assert.strictEqual(text.slice(end), ' + ";";', `raw interp string end wrong: ${text.slice(end)}`);

  const text2 = 'var s = """line1\n} [TestClass] {\n""";';
  const start2 = text2.indexOf('"""');
  const end2 = mod.skipCSharpStringOrChar(text2, start2);
  assert.strictEqual(text2.slice(end2), ";", `raw multiline string end wrong: ${text2.slice(end2)}`);

  const text3 = '$$"""{{x:0}}}""" + ";";';
  const end3 = mod.skipCSharpStringOrChar(text3, 0);
  assert.strictEqual(text3.slice(end3), ' + ";";', `raw interp format string end wrong: ${text3.slice(end3)}`);
});
