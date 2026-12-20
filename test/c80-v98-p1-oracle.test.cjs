"use strict";

// Black-box oracle tests for Phase 1:
// - T1-3: --no-tests target disambiguation & cross-language test classification
// - T1-5: ignoreDirs & target-* / cross-language mirror dir skipping
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p1-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { fileURLToPath } = require("node:url");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const tempDirs = [];
const bundleCleanups = [];

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80p1rt-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function tryBundleModule(tag, entrySource) {
  const entry = path.join(__dirname, `.${tag}.entry.ts`);
  const outfile = path.join(__dirname, `.${tag}.bundle.cjs`);
  try {
    fs.writeFileSync(entry, entrySource, "utf8");
    esbuild.buildSync({
      entryPoints: [entry],
      bundle: true,
      outfile,
      format: "cjs",
      platform: "node",
      logLevel: "silent",
    });
    const resolved = require.resolve(outfile);
    delete require.cache[resolved];
    const mod = require(outfile);
    const cleanup = () => {
      try {
        delete require.cache[resolved];
      } catch {
        // Ignore cache cleanup errors.
      }
      fs.rmSync(entry, { force: true });
      fs.rmSync(outfile, { force: true });
    };
    bundleCleanups.push(cleanup);
    return { ok: true, mod };
  } catch (err) {
    fs.rmSync(entry, { force: true });
    fs.rmSync(outfile, { force: true });
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function requireBundledExport(bundle, moduleName, exportName) {
  assert.ok(
    bundle.ok,
    `failed to bundle ${moduleName}: ${bundle.ok ? "" : bundle.error}`,
  );
  assert.strictEqual(
    typeof bundle.mod[exportName],
    "function",
    `expected ${moduleName} to export function ${exportName}`,
  );
  return bundle.mod[exportName];
}

function runBin(binPath, args, { cwd = REPO_ROOT, runtimeDir, timeout = 45000 } = {}) {
  const env = { ...process.env };
  if (runtimeDir !== undefined) {
    env.C80_RUNTIME_DIR = runtimeDir;
  }
  const res = spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  let json = null;
  const trimmed = (res.stdout || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = null;
    }
  }
  return { ...res, json };
}

function stopDaemon(binPath, runtimeDir, root) {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return;
  try {
    runBin(binPath, ["stop", "--root", root, "--json"], {
      cwd: root,
      runtimeDir,
      timeout: 15000,
    });
  } catch {
    // Best-effort cleanup.
  }
  try {
    for (const entry of fs.readdirSync(runtimeDir)) {
      if (!entry.endsWith(".pid")) continue;
      const pid = Number(fs.readFileSync(path.join(runtimeDir, entry), "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

function hasCommand(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 });
  return res.status === 0;
}

// Bundle target CLI modules lazily so a missing new module (e.g. ignoreDirs.ts)
// produces clear test failures instead of crashing the file at load time.
const ignoreDirsBundle = tryBundleModule(
  "c80-v98-p1-ignore-dirs",
  'export { isIgnoredWorkspaceDepDir, isIgnoredScanDir } from "../src/cli/ignoreDirs";\n',
);
const callersCoreBundle = tryBundleModule(
  "c80-v98-p1-callers-core",
  'export { isTestFilePath, isTestReferenceSite } from "../src/cli/callersCore";\n',
);
const addressingBundle = tryBundleModule(
  "c80-v98-p1-addressing",
  'export { resolveCallableTarget, resolveAnySymbolTarget } from "../src/cli/addressing";\n',
);
const rustFeaturesBundle = tryBundleModule(
  "c80-v98-p1-rust-features",
  'export { scanInactiveRustFeatureCandidates } from "../src/cli/rustFeatures";\n',
);

test.after(() => {
  for (const cleanup of bundleCleanups.splice(0)) {
    cleanup();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. src/cli/ignoreDirs.ts
// ---------------------------------------------------------------------------

test("ignoreDirs classifies VCS, dependency, cache, and build-mirror dirs accurately", () => {
  const isIgnoredWorkspaceDepDir = requireBundledExport(
    ignoreDirsBundle,
    "src/cli/ignoreDirs.ts",
    "isIgnoredWorkspaceDepDir",
  );
  const isIgnoredScanDir = requireBundledExport(
    ignoreDirsBundle,
    "src/cli/ignoreDirs.ts",
    "isIgnoredScanDir",
  );

  // [segment, expectedWorkspaceDep, expectedScan]
  const rows = [
    // VCS / Rust
    [".git", true, true],
    [".cargo", true, true],
    ["target", true, true],
    ["target-gate", true, true],
    ["target-ci", true, true],
    ["target-release", true, true],
    // C#
    ["obj", true, true],
    [".vs", true, true],
    ["packages", false, false],
    // Go
    ["vendor", true, true],
    ["bin", false, true],
    // TS / JS
    ["node_modules", true, true],
    ["dist", false, true],
    ["build", false, true],
    ["out", false, true],
    [".next", true, true],
    [".nuxt", true, true],
    [".turbo", true, true],
    [".svelte-kit", false, true],
    ["coverage", false, true],
    // Python
    [".venv", true, true],
    [".venv-312", true, true],
    ["venv", true, true],
    ["venv-dev", true, true],
    ["__pycache__", true, true],
    ["site-packages", true, true],
    ["dist-packages", true, true],
    [".tox", true, true],
    [".nox", true, true],
    [".pytest_cache", true, true],
    [".mypy_cache", true, true],
    [".ruff_cache", true, true],
    ["pkg.egg-info", true, true],
    ["my_lib.egg-info", true, true],
    ["htmlcov", false, true],
    // Negative controls (workspace source dirs)
    ["src", false, false],
    ["lib", false, false],
    ["tests", false, false],
    ["pkg", false, false],
    ["cmd", false, false],
    ["crates", false, false],
    ["internal", false, false],
    // Boundary non-matches
    ["targets", false, false],
    ["venv2", false, false],
    ["egg-info", false, false],
    ["pkg.egg-info.bak", false, false],
    ["not-target-gate", false, false],
  ];

  for (const [seg, expectedDep, expectedScan] of rows) {
    assert.strictEqual(
      isIgnoredWorkspaceDepDir(seg),
      expectedDep,
      `isIgnoredWorkspaceDepDir(${JSON.stringify(seg)}) expected ${expectedDep}`,
    );
    assert.strictEqual(
      isIgnoredScanDir(seg),
      expectedScan,
      `isIgnoredScanDir(${JSON.stringify(seg)}) expected ${expectedScan}`,
    );
  }

  // skipHidden option controls non-listed dot-dirs only.
  assert.strictEqual(isIgnoredScanDir(".hidden"), false, "default should not ignore .hidden");
  assert.strictEqual(isIgnoredScanDir(".hidden", { skipHidden: false }), false);
  assert.strictEqual(isIgnoredScanDir(".hidden", { skipHidden: true }), true);
  assert.strictEqual(isIgnoredScanDir(".idea", { skipHidden: true }), true);
  assert.strictEqual(isIgnoredScanDir("src", { skipHidden: true }), false);
  assert.strictEqual(isIgnoredScanDir("pkg", { skipHidden: true }), false);
});

// ---------------------------------------------------------------------------
// 2. src/cli/callersCore.ts: isTestFilePath & isTestReferenceSite
// ---------------------------------------------------------------------------

test("isTestFilePath classifies cross-language test files without flagging production source", () => {
  const isTestFilePath = requireBundledExport(
    callersCoreBundle,
    "src/cli/callersCore.ts",
    "isTestFilePath",
  );

  const wsRoot = "/ws";
  // [languageId, relPath, expected]
  const rows = [
    // TypeScript / JavaScript
    ["typescript", "specs/client.ts", true],
    ["typescript", "specs/nested/helper.ts", true],
    ["typescript", "Tests/client.ts", true],
    ["typescript", "tests/client.ts", true],
    ["typescript", "test/client.ts", true],
    ["typescript", "spec/client.ts", true],
    ["typescript", "__tests__/client.ts", true],
    ["typescript", "src/client.test.ts", true],
    ["typescript", "src/client.spec.ts", true],
    ["typescript", "src/client_test.ts", true],
    ["typescript", "src/client_test.tsx", true],
    ["typescript", "src/client_spec.ts", true],
    ["javascript", "specs/util.js", true],
    ["javascript", "Tests/util.js", true],
    ["javascript", "src/util_test.js", true],
    ["javascript", "src/util_spec.js", true],
    ["typescript", "src/app.ts", false],
    ["typescript", "src/client.ts", false],
    ["typescript", "src/specification.ts", false],
    ["javascript", "src/app.js", false],
    // Python
    ["python", "Tests/test_app.py", true],
    ["python", "Tests/helpers.py", true],
    ["python", "tests/helpers.py", true],
    ["python", "test/helpers.py", true],
    ["python", "pkg/test_service.py", true],
    ["python", "pkg/service_test.py", true],
    ["python", "pkg/service_tests.py", true],
    ["python", "app/service.py", false],
    ["python", "pkg/testing_utils.py", false],
    // C#
    ["csharp", "OrderSpec.cs", true],
    ["csharp", "OrderSpecs.cs", true],
    ["csharp", "OrderTest.cs", true],
    ["csharp", "OrderTests.cs", true],
    ["csharp", "Tests/OrderHelper.cs", true],
    ["csharp", "tests/OrderHelper.cs", true],
    ["csharp", "Services/OrderService.cs", false],
    ["csharp", "Models/SpecVersion.cs", false],
    // Go / Rust negative controls
    ["go", "pkg/store.go", false],
    ["rust", "src/lib.rs", false],
  ];

  for (const [languageId, relPath, expected] of rows) {
    const filePath = path.join(wsRoot, relPath);
    assert.strictEqual(
      isTestFilePath(languageId, filePath, wsRoot, true),
      expected,
      `isTestFilePath(${languageId}, ${relPath}) expected ${expected}`,
    );
  }
});

test("isTestReferenceSite classifies C# full-name attrs, TestClass/TestFixture helpers, multi-line Fact, and avoids lookback bleed", () => {
  const isTestReferenceSite = requireBundledExport(
    callersCoreBundle,
    "src/cli/callersCore.ts",
    "isTestReferenceSite",
  );

  const wsRoot = "/ws";
  const filePath = path.join(wsRoot, "Services", "Sample.cs");

  const attrCases = [
    ["FactAttribute", "[FactAttribute]"],
    ["TestMethodAttribute", "[TestMethodAttribute]"],
    ["TheoryAttribute", "[TheoryAttribute]"],
    ["TestAttribute", "[TestAttribute]"],
  ];
  for (const [label, attr] of attrCases) {
    const lines = [
      "public class Sample",
      "{",
      `    ${attr}`,
      "    public void Check()",
      "    {",
      "        Run();",
      "    }",
      "}",
    ];
    assert.strictEqual(
      isTestReferenceSite({
        languageId: "csharp",
        filePath,
        workspaceRoot: wsRoot,
        inWorkspace: true,
        lines,
        line0: 3,
      }),
      true,
      `${label} method signature should be classified as test site`,
    );
    assert.strictEqual(
      isTestReferenceSite({
        languageId: "csharp",
        filePath,
        workspaceRoot: wsRoot,
        inWorkspace: true,
        lines,
        line0: 5,
      }),
      true,
      `${label} call inside body should be classified as test site`,
    );
  }

  // [TestClass] and [TestFixture] helper methods without direct method attribute
  for (const classAttr of ["[TestClass]", "[TestFixture]"]) {
    const lines = [
      classAttr,
      "public class SuiteHolder",
      "{",
      "    private void SetupHelper()",
      "    {",
      "        var x = 1;",
      "        var y = x + 1;",
      "        var z = y + 1;",
      "        Run(z);",
      "    }",
      "}",
    ];
    assert.strictEqual(
      isTestReferenceSite({
        languageId: "csharp",
        filePath,
        workspaceRoot: wsRoot,
        inWorkspace: true,
        lines,
        line0: 8,
      }),
      true,
      `helper method call inside ${classAttr} class body should be classified as test site`,
    );
  }

  // Multi-line 12-line [Fact] method: call on line0=10 must still be classified as test.
  const longFactLines = [
    "public class Sample",
    "{",
    "    [Fact]",
    "    public void LongTest()",
    "    {",
    "        var a = 1;",
    "        var b = 2;",
    "        var c = 3;",
    "        var d = 4;",
    "        var e = 5;",
    "        Run(a + b + c + d + e);",
    "    }",
    "}",
  ];
  assert.strictEqual(
    isTestReferenceSite({
      languageId: "csharp",
      filePath,
      workspaceRoot: wsRoot,
      inWorkspace: true,
      lines: longFactLines,
      line0: 10,
    }),
    true,
    "call on line 10 inside 12-line [Fact] method must be classified as test site",
  );

  // Negative control: production call 1 and 2 lines after a closed 1-line [Fact] method.
  const bleedLines = [
    "public class Mixed",
    "{",
    "    [Fact]",
    "    public void QuickCheck() { Run(); }",
    "    public void ProdAfterOne() { Run(); }",
    "    public void ProdAfterTwo() { Run(); }",
    "}",
  ];
  assert.strictEqual(
    isTestReferenceSite({
      languageId: "csharp",
      filePath,
      workspaceRoot: wsRoot,
      inWorkspace: true,
      lines: bleedLines,
      line0: 3,
    }),
    true,
    "1-line [Fact] method itself must be classified as test site",
  );
  assert.strictEqual(
    isTestReferenceSite({
      languageId: "csharp",
      filePath,
      workspaceRoot: wsRoot,
      inWorkspace: true,
      lines: bleedLines,
      line0: 4,
    }),
    false,
    "production call 1 line after closed 1-line [Fact] method must NOT bleed as test",
  );
  assert.strictEqual(
    isTestReferenceSite({
      languageId: "csharp",
      filePath,
      workspaceRoot: wsRoot,
      inWorkspace: true,
      lines: bleedLines,
      line0: 5,
    }),
    false,
    "production call 2 lines after closed 1-line [Fact] method must NOT bleed as test",
  );
});

// ---------------------------------------------------------------------------
// 3. src/cli/addressing.ts: resolveCallableTarget & resolveAnySymbolTarget
// ---------------------------------------------------------------------------

function mkRange(startLine, startChar, endLine, endChar) {
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function mkSym(name, kind, startLine, endLine, selectionLine = startLine, children = []) {
  return {
    name,
    kind,
    range: mkRange(startLine, 0, endLine, 1),
    selectionRange: mkRange(selectionLine, 0, selectionLine, name.length),
    children,
  };
}

const LSP_KIND = {
  Module: 2,
  Class: 5,
  Method: 6,
  Function: 12,
  Struct: 23,
};

function mkMockExtractor(symbolsByFile) {
  const lookup = async (uriOrPath) => {
    const key =
      typeof uriOrPath === "string" && uriOrPath.startsWith("file://")
        ? fileURLToPath(uriOrPath)
        : uriOrPath;
    return symbolsByFile.get(key) || [];
  };
  return {
    documentSymbols: lookup,
  };
}

test("addressing disambiguates same-file Rust test vs production candidates only when noTests=true", async () => {
  const resolveCallableTarget = requireBundledExport(
    addressingBundle,
    "src/cli/addressing.ts",
    "resolveCallableTarget",
  );
  const resolveAnySymbolTarget = requireBundledExport(
    addressingBundle,
    "src/cli/addressing.ts",
    "resolveAnySymbolTarget",
  );

  const ws = mkTempDir("c80-p1-addr-rs-");
  const rsFile = path.join(ws, "src", "lib.rs");
  fs.mkdirSync(path.dirname(rsFile), { recursive: true });
  const source = [
    "pub struct Meta;",
    "",
    "impl Meta {",
    "    pub fn new() -> Self {",
    "        Meta",
    "    }",
    "}",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::*;",
    "",
    "    fn new() -> Meta {",
    "        Meta::new()",
    "    }",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(rsFile, source, "utf8");

  const symbols = [
    mkSym("Meta", LSP_KIND.Struct, 0, 0),
    mkSym("Meta", LSP_KIND.Struct, 2, 6, 2, [
      mkSym("new", LSP_KIND.Method, 3, 5, 3),
    ]),
    mkSym("tests", LSP_KIND.Module, 9, 15, 9, [
      mkSym("new", LSP_KIND.Function, 12, 14, 12),
    ]),
  ];
  const extractor = mkMockExtractor(new Map([[rsFile, symbols]]));

  for (const [fnName, resolver] of [
    ["resolveCallableTarget", resolveCallableTarget],
    ["resolveAnySymbolTarget", resolveAnySymbolTarget],
  ]) {
    // Default (noTests: false) -> ambiguous
    const amb = await resolver(extractor, rsFile, { kind: "symbol", symbolSpec: "new" }, "lsp", "rust", {
      noTests: false,
      workspaceRoot: ws,
    });
    assert.strictEqual(
      amb.status,
      "ambiguous",
      `${fnName} Rust new with noTests=false expected ambiguous, got ${JSON.stringify(amb)}`,
    );

    // noTests: true -> resolves production Meta::new (0-indexed line 3 / 1-indexed line 4)
    const prod = await resolver(extractor, rsFile, { kind: "symbol", symbolSpec: "new" }, "lsp", "rust", {
      noTests: true,
      workspaceRoot: ws,
    });
    assert.strictEqual(
      prod.status,
      "ok",
      `${fnName} Rust new with noTests=true expected ok, got ${JSON.stringify(prod)}`,
    );
    const prodLine = prod.target?.defLine ?? prod.defLine ?? prod.line;
    assert.ok(
      prodLine === 3 || prodLine === 4,
      `${fnName} Rust new with noTests=true resolved wrong line: ${JSON.stringify(prod)}`,
    );

    // Explicit test container tests::new with noTests=true -> still resolves tests::new (line 12/13)
    const explicitTest = await resolver(
      extractor,
      rsFile,
      { kind: "symbol", symbolSpec: "tests::new" },
      "lsp",
      "rust",
      {
        noTests: true,
        workspaceRoot: ws,
      },
    );
    assert.strictEqual(
      explicitTest.status,
      "ok",
      `${fnName} Rust tests::new with noTests=true expected ok, got ${JSON.stringify(explicitTest)}`,
    );
    const testLine = explicitTest.target?.defLine ?? explicitTest.defLine ?? explicitTest.line;
    assert.ok(
      testLine === 12 || testLine === 13,
      `${fnName} Rust tests::new resolved wrong line: ${JSON.stringify(explicitTest)}`,
    );
  }
});

test("addressing disambiguates same-file C# [Fact] vs production method when noTests=true", async () => {
  const resolveCallableTarget = requireBundledExport(
    addressingBundle,
    "src/cli/addressing.ts",
    "resolveCallableTarget",
  );
  const resolveAnySymbolTarget = requireBundledExport(
    addressingBundle,
    "src/cli/addressing.ts",
    "resolveAnySymbolTarget",
  );

  const ws = mkTempDir("c80-p1-addr-cs-");
  const csFile = path.join(ws, "Services", "Service.cs");
  fs.mkdirSync(path.dirname(csFile), { recursive: true });
  const source = [
    "using Xunit;",
    "",
    "public class Service",
    "{",
    "    public void Run()",
    "    {",
    "    }",
    "}",
    "",
    "public class ServiceChecks",
    "{",
    "    [Fact]",
    "    public void Run()",
    "    {",
    "    }",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(csFile, source, "utf8");

  const symbols = [
    mkSym("Service", LSP_KIND.Class, 2, 7, 2, [
      mkSym("Run", LSP_KIND.Method, 4, 6, 4),
    ]),
    mkSym("ServiceChecks", LSP_KIND.Class, 9, 15, 9, [
      mkSym("Run", LSP_KIND.Method, 12, 14, 12),
    ]),
  ];
  const extractor = mkMockExtractor(new Map([[csFile, symbols]]));

  for (const [fnName, resolver] of [
    ["resolveCallableTarget", resolveCallableTarget],
    ["resolveAnySymbolTarget", resolveAnySymbolTarget],
  ]) {
    const amb = await resolver(extractor, csFile, { kind: "symbol", symbolSpec: "Run" }, "lsp", "csharp", {
      noTests: false,
      workspaceRoot: ws,
    });
    assert.strictEqual(
      amb.status,
      "ambiguous",
      `${fnName} C# Run with noTests=false expected ambiguous, got ${JSON.stringify(amb)}`,
    );

    const prod = await resolver(extractor, csFile, { kind: "symbol", symbolSpec: "Run" }, "lsp", "csharp", {
      noTests: true,
      workspaceRoot: ws,
    });
    assert.strictEqual(
      prod.status,
      "ok",
      `${fnName} C# Run with noTests=true expected ok, got ${JSON.stringify(prod)}`,
    );
    const prodLine = prod.target?.defLine ?? prod.defLine ?? prod.line;
    assert.ok(
      prodLine === 4 || prodLine === 5,
      `${fnName} C# Run with noTests=true resolved wrong line: ${JSON.stringify(prod)}`,
    );
  }
});

test("addressing keeps all-test collision ambiguous when noTests=true (never not-found)", async () => {
  const resolveCallableTarget = requireBundledExport(
    addressingBundle,
    "src/cli/addressing.ts",
    "resolveCallableTarget",
  );
  const resolveAnySymbolTarget = requireBundledExport(
    addressingBundle,
    "src/cli/addressing.ts",
    "resolveAnySymbolTarget",
  );

  const ws = mkTempDir("c80-p1-addr-alltest-");
  const rsFile = path.join(ws, "src", "lib.rs");
  fs.mkdirSync(path.dirname(rsFile), { recursive: true });
  const source = [
    "#[cfg(test)]",
    "mod t1 {",
    "    fn dup() {}",
    "}",
    "",
    "#[cfg(test)]",
    "mod t2 {",
    "    fn dup() {}",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(rsFile, source, "utf8");

  const symbols = [
    mkSym("t1", LSP_KIND.Module, 1, 3, 1, [
      mkSym("dup", LSP_KIND.Function, 2, 2, 2),
    ]),
    mkSym("t2", LSP_KIND.Module, 6, 8, 6, [
      mkSym("dup", LSP_KIND.Function, 7, 7, 7),
    ]),
  ];
  const extractor = mkMockExtractor(new Map([[rsFile, symbols]]));

  for (const [fnName, resolver] of [
    ["resolveCallableTarget", resolveCallableTarget],
    ["resolveAnySymbolTarget", resolveAnySymbolTarget],
  ]) {
    const res = await resolver(extractor, rsFile, { kind: "symbol", symbolSpec: "dup" }, "lsp", "rust", {
      noTests: true,
      workspaceRoot: ws,
    });
    assert.strictEqual(
      res.status,
      "ambiguous",
      `${fnName} all-test collision with noTests=true must remain ambiguous, got ${JSON.stringify(res)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. src/cli/rustFeatures.ts: scanInactiveRustFeatureCandidates
// ---------------------------------------------------------------------------

test("scanInactiveRustFeatureCandidates skips target-gate/ and target-ci/ while finding src/ candidates", () => {
  const scanInactiveRustFeatureCandidates = requireBundledExport(
    rustFeaturesBundle,
    "src/cli/rustFeatures.ts",
    "scanInactiveRustFeatureCandidates",
  );

  const ws = mkTempDir("c80-p1-rustfeat-");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "target-gate", "debug"), { recursive: true });
  fs.mkdirSync(path.join(ws, "target-ci", "debug"), { recursive: true });

  fs.writeFileSync(
    path.join(ws, "Cargo.toml"),
    [
      "[package]",
      'name = "rustfeat_fixture"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
      "[features]",
      "extra = []",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "src", "lib.rs"),
    "pub fn target_fn() {}\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "src", "extra.rs"),
    [
      '#[cfg(feature = "extra")]',
      "pub fn from_src() {",
      "    crate::target_fn();",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "target-gate", "debug", "gen.rs"),
    [
      '#[cfg(feature = "extra")]',
      "pub fn from_target_gate() {",
      "    crate::target_fn();",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "target-ci", "debug", "gen.rs"),
    [
      '#[cfg(feature = "extra")]',
      "pub fn from_target_ci() {",
      "    crate::target_fn();",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const result = scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: path.join(ws, "src", "lib.rs"),
    targetDefLine0: 0,
    targetSymbol: "target_fn",
    mode: "refs",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 0,
  });
  assert.ok(
    result && Array.isArray(result.candidates),
    `expected scanInactiveRustFeatureCandidates to return { candidates: [] }, got: ${JSON.stringify(result)}`,
  );
  const files = result.candidates.map((c) => String(c.file));
  assert.ok(
    files.some((f) => /src[\\/]extra\.rs$/.test(f)),
    `expected positive control candidate from src/extra.rs, got: ${JSON.stringify(files)}`,
  );
  assert.ok(
    !files.some((f) => f.includes("target-gate")),
    `scanInactiveRustFeatureCandidates must NOT return candidates from target-gate/: ${JSON.stringify(files)}`,
  );
  assert.ok(
    !files.some((f) => f.includes("target-ci")),
    `scanInactiveRustFeatureCandidates must NOT return candidates from target-ci/: ${JSON.stringify(files)}`,
  );
});

// ---------------------------------------------------------------------------
// 5. CLI E2E against dist/c80.cjs
// ---------------------------------------------------------------------------

test("CLI E2E TypeScript: --no-tests disambiguates callers/refs and outline/find skip ignored mirror dirs", () => {
  const ws = mkTempDir("c80-p1-ts-e2e-");
  const rt = mkRuntimeDir("c80p1tsrt-");

  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "dist"), { recursive: true });
  fs.mkdirSync(path.join(ws, "build"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".next"), { recursive: true });
  fs.mkdirSync(path.join(ws, "venv"), { recursive: true });
  fs.mkdirSync(path.join(ws, "__pycache__"), { recursive: true });
  fs.mkdirSync(path.join(ws, "target-gate"), { recursive: true });
  fs.mkdirSync(path.join(ws, "pkg.egg-info"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules", "typescript"),
    path.join(ws, "node_modules", "typescript"),
  );

  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" },
      include: ["src", "dist"],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "src", "client.ts"),
    [
      "export function buildClient(name: string): string {",
      "  return `client:${name}`;",
      "}",
      "",
      "export function useClient(): string {",
      '  return buildClient("prod");',
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "src", "client.test.ts"),
    [
      "export function buildClient(name: string): string {",
      "  return `test-client:${name}`;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "dist", "generated.ts"),
    [
      "export function buildClient(name: string): string {",
      "  return `dist-client:${name}`;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "build", "out.ts"),
    "export function buildOutMarker(): number { return 1; }\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, ".next", "chunk.ts"),
    "export function nextChunkMarker(): number { return 1; }\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "venv", "lib.py"),
    "def venv_marker() -> int:\n    return 1\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "__pycache__", "junk.py"),
    "def pycache_marker() -> int:\n    return 1\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "target-gate", "foo.rs"),
    "pub fn target_gate_marker() -> i32 { 1 }\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "pkg.egg-info", "meta.py"),
    "def egg_info_marker() -> int:\n    return 1\n",
    "utf8",
  );

  try {
    // callers without --no-tests -> exit 2 ambiguous-symbol
    const ambCallers = runBin(C80_BIN, ["callers", "buildClient", "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(
      ambCallers.status,
      2,
      `callers buildClient expected exit 2, got ${ambCallers.status}: ${ambCallers.stdout}\n${ambCallers.stderr}`,
    );
    assert.strictEqual(ambCallers.json?.ok, false);
    assert.strictEqual(ambCallers.json?.error?.code, "ambiguous-symbol");

    // callers with --no-tests -> exit 0, resolves src/client.ts
    const okCallers = runBin(C80_BIN, ["callers", "buildClient", "--no-tests", "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(
      okCallers.status,
      0,
      `callers buildClient --no-tests expected exit 0, got ${okCallers.status}: ${okCallers.stdout}\n${okCallers.stderr}`,
    );
    assert.strictEqual(okCallers.json?.ok, true);
    const callersStr = JSON.stringify(okCallers.json.result);
    assert.match(callersStr, /src[\\/]client\.ts/);
    assert.doesNotMatch(callersStr, /src[\\/]client\.test\.ts/);

    // refs with --no-tests -> exit 0, resolves src/client.ts
    const okRefs = runBin(C80_BIN, ["refs", "buildClient", "--no-tests", "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(
      okRefs.status,
      0,
      `refs buildClient --no-tests expected exit 0, got ${okRefs.status}: ${okRefs.stdout}\n${okRefs.stderr}`,
    );
    assert.strictEqual(okRefs.json?.ok, true);
    const refsTargetStr = JSON.stringify(okRefs.json.result?.target ?? okRefs.json.result);
    assert.match(refsTargetStr, /src[\\/]client\.ts/);
    assert.doesNotMatch(refsTargetStr, /src[\\/]client\.test\.ts/);

    // outline . -> skips ignored mirror/cache/build dirs, includes src/client.ts
    const outline = runBin(C80_BIN, ["outline", ".", "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(
      outline.status,
      0,
      `outline . expected exit 0, got ${outline.status}: ${outline.stdout}\n${outline.stderr}`,
    );
    assert.strictEqual(outline.json?.ok, true);
    const outlineStr = JSON.stringify(outline.json.result);
    assert.match(outlineStr, /src[\\/]client\.ts/, "outline must include src/client.ts");
    for (const forbidden of [
      "dist/generated.ts",
      "build/out.ts",
      ".next/chunk.ts",
      "venv/lib.py",
      "__pycache__/junk.py",
      "target-gate/foo.rs",
      "pkg.egg-info/meta.py",
    ]) {
      assert.ok(
        !outlineStr.includes(forbidden),
        `outline . must skip ${forbidden}, got: ${outlineStr}`,
      );
    }

    // find buildClient -> skips dist/generated.ts, includes src/client.ts
    const find = runBin(C80_BIN, ["find", "buildClient", "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(
      find.status,
      0,
      `find buildClient expected exit 0, got ${find.status}: ${find.stdout}\n${find.stderr}`,
    );
    assert.strictEqual(find.json?.ok, true);
    const findStr = JSON.stringify(find.json.result);
    assert.match(findStr, /src[\\/]client\.ts/, "find must include src/client.ts");
    assert.ok(
      !findStr.includes("dist/generated.ts"),
      `find buildClient must skip dist/generated.ts, got: ${findStr}`,
    );
  } finally {
    stopDaemon(C80_BIN, rt, ws);
  }
});

test("CLI E2E Rust: pack --no-tests --no-callers resolves production impl method and preserves warning", (t) => {
  if (!hasCommand("rust-analyzer") || !hasCommand("cargo")) {
    t.skip("rust-analyzer or cargo not available");
    return;
  }

  const ws = mkTempDir("c80-p1-rs-e2e-");
  const rt = mkRuntimeDir("c80p1rsrt-");

  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "target-gate", "debug"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, "Cargo.toml"),
    [
      "[package]",
      'name = "v98_p1_rust_fixture"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
      "[features]",
      "extra = []",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "src", "lib.rs"),
    [
      "pub struct EventBatchMetadata {",
      "    pub count: usize,",
      "}",
      "",
      "impl EventBatchMetadata {",
      "    pub fn new(count: usize) -> Self {",
      "        Self { count }",
      "    }",
      "}",
      "",
      "pub fn make_batch() -> EventBatchMetadata {",
      "    EventBatchMetadata::new(1)",
      "}",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "",
      "    fn new() -> EventBatchMetadata {",
      "        EventBatchMetadata::new(0)",
      "    }",
      "",
      "    #[test]",
      "    fn smoke() {",
      "        assert_eq!(new().count, 0);",
      "    }",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(ws, "target-gate", "debug", "gen.rs"),
    [
      '#[cfg(feature = "extra")]',
      "pub fn from_target_gate() {",
      "    let _ = crate::EventBatchMetadata::new(42);",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  try {
    // Without --no-tests -> exit 2 ambiguous-symbol
    const amb = runBin(C80_BIN, ["pack", "src/lib.rs::new", "--no-callers", "--json"], {
      cwd: ws,
      runtimeDir: rt,
      timeout: 90000,
    });
    assert.strictEqual(
      amb.status,
      2,
      `pack src/lib.rs::new expected exit 2, got ${amb.status}: ${amb.stdout}\n${amb.stderr}`,
    );
    assert.strictEqual(amb.json?.ok, false);
    assert.strictEqual(amb.json?.error?.code, "ambiguous-symbol");

    // With --no-tests --no-callers -> exit 0, EventBatchMetadata::new, callers omitted, warning kept
    const prod = runBin(
      C80_BIN,
      ["pack", "src/lib.rs::new", "--no-tests", "--no-callers", "--json"],
      {
        cwd: ws,
        runtimeDir: rt,
        timeout: 90000,
      },
    );
    assert.strictEqual(
      prod.status,
      0,
      `pack src/lib.rs::new --no-tests --no-callers expected exit 0, got ${prod.status}: ${prod.stdout}\n${prod.stderr}`,
    );
    assert.strictEqual(prod.json?.ok, true);
    assert.strictEqual(prod.json?.result?.callers, undefined);
    const prodStr = JSON.stringify(prod.json.result);
    assert.match(prodStr, /EventBatchMetadata/, `expected EventBatchMetadata::new, got: ${prodStr}`);
    const warnings = prod.json?.meta?.warnings ?? [];
    assert.ok(
      Array.isArray(warnings) &&
        warnings.some((w) => String(w).includes("--no-tests ignored because --no-callers is set")),
      `expected meta.warnings to note --no-tests ignored under --no-callers, got: ${JSON.stringify(warnings)}`,
    );

    // Explicit test target tests::new with --no-tests --no-callers -> still resolves tests::new
    const testTarget = runBin(
      C80_BIN,
      ["pack", "src/lib.rs::tests::new", "--no-tests", "--no-callers", "--json"],
      {
        cwd: ws,
        runtimeDir: rt,
        timeout: 90000,
      },
    );
    assert.strictEqual(
      testTarget.status,
      0,
      `pack src/lib.rs::tests::new --no-tests --no-callers expected exit 0, got ${testTarget.status}: ${testTarget.stdout}\n${testTarget.stderr}`,
    );
    assert.strictEqual(testTarget.json?.ok, true);
    const testTargetStr = JSON.stringify(testTarget.json.result);
    assert.match(testTargetStr, /tests/, `expected tests::new target, got: ${testTargetStr}`);
    assert.match(testTargetStr, /fn new\(\)/, `expected fn new() body, got: ${testTargetStr}`);
  } finally {
    stopDaemon(C80_BIN, rt, ws);
  }
});
