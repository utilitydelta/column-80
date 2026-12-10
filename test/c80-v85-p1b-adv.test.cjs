"use strict";

// Adversarial evidence suite for session-v85 Phase 1 (Loop 2).
// Every test below backs a NEW empirically confirmed finding (P1b-F1 .. P1b-F5)
// against the frozen Phase 1 contract in session-v85/goal.md and ARCHITECTURE.md.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p1b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v85-p1b-adv",
  [
    'export { allocateBatchOutlineBudgets, formatOutlineCompactionFooter, renderOutlineSymbolLines } from "../src/cli/outlineCore";',
    'export { bodyWithExtractor, findEnclosingRustBlockCfgs } from "../src/cli/bodyCore";',
    'export { callersWithExtractor, findRustCfgTestModSpans, isTestCaller } from "../src/cli/callersCore";',
  ].join("\n") + "\n",
);

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function mkTmpDir(tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85adv2-${tag}-`)));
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

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: PATH_WITH_BIN,
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "600000",
      ...envExtra,
    };
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`timeout running c80 ${args.join(" ")}`));
        return;
      }
      let json = null;
      if (args.includes("--json")) {
        try {
          json = JSON.parse(stdout.trim());
        } catch {
          json = null;
        }
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function recordDaemonPidSync(root, runtimeDir) {
  try {
    const st = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 10000,
    });
    if (st.status === 0) {
      const parsed = JSON.parse((st.stdout || "").trim());
      if (parsed?.result?.pid) trackedPids.add(parsed.result.pid);
    }
  } catch {
    // best effort
  }
}

function stopDaemonSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  recordDaemonPidSync(root, runtimeDir);
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 10000,
    });
  } catch {
    // best effort
  }
}

async function withIsolatedWorkspace(tag, fn) {
  const ws = mkTmpDir(`${tag}-ws`);
  const runtimeDir = mkTmpDir(`${tag}-rt`);
  const sb = { ws, runtimeDir };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    stopDaemonSync(ws, runtimeDir);
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    activeSandboxes.delete(sb);
  }
}

function range(sLine, sChar, eLine, eChar) {
  return {
    start: { line: sLine, character: sChar },
    end: { line: eLine, character: eChar },
  };
}

function mkOutlineSym(name, startLine, opts = {}) {
  return {
    name,
    qualifiedName: opts.qualifiedName ?? name,
    kind: opts.kind ?? "function",
    signature: opts.signature ?? `export function ${name}(value: number): number`,
    startLine,
    endLine: opts.endLine ?? startLine + 2,
    defLine: opts.defLine ?? startLine,
    exported: opts.exported ?? true,
    ...(opts.doc !== undefined ? { doc: opts.doc } : {}),
    ...(opts.children !== undefined ? { children: opts.children } : {}),
  };
}

test.after(() => {
  for (const sb of [...activeSandboxes]) {
    stopDaemonSync(sb.ws, sb.runtimeDir);
    fs.rmSync(sb.ws, { recursive: true, force: true });
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
    activeSandboxes.delete(sb);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
  cleanupBundle();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ===========================================================================
// P1b-F1 [HIGH]: collectWorkspaceUsages with noTests: true leaks Rust #[test]
// / #[tokio::test] / #[test_case] body references > 3 lines below the attribute
// into --usages and starves production usage windows
// ===========================================================================

test("P1b-F1 [Unit]: callersWithExtractor --no-tests --usages must exclude Rust #[test] fn body references > 3 lines below #[test]", async () => {
  const ws = mkTmpDir("f1-unit");
  const lines = ["pub fn target(x: usize) -> usize {", "    x + 1", "}", ""];
  const testCallLines0 = [];
  const testItemSpans = [];
  // 9 top-level #[test] functions (not inside #[cfg(test)] mod), each calling
  // target() 5 lines below #[test] (> ATTRIBUTE_LOOKBACK = 3), spaced > 5 lines
  // apart so usage windows do not coalesce.
  for (let i = 0; i < 9; i++) {
    const attrLine0 = lines.length;
    lines.push(i % 2 === 0 ? "#[test]" : "#[tokio::test]");
    const defLine0 = lines.length;
    lines.push(`fn test_case_${i}() {`);
    lines.push("    let a = 1;");
    lines.push("    let b = 2;");
    lines.push("    let c = 3;");
    const callLine0 = lines.length;
    lines.push(`    assert_eq!(target(a + b + c), 7);`);
    lines.push("}");
    const endLine0 = lines.length - 1;
    lines.push("", "", "", "", "");
    testCallLines0.push(callLine0);
    testItemSpans.push({ name: `test_case_${i}`, attrLine0, defLine0, callLine0, endLine0 });
  }
  const prodDefLine0 = lines.length;
  lines.push("pub fn prod_user() -> usize {");
  const prodCallLine0 = lines.length;
  lines.push("    target(99)");
  lines.push("}");
  const prodEndLine0 = lines.length - 1;

  writeFiles(ws, { "src/lib.rs": lines.join("\n") + "\n" });
  const file = path.join(ws, "src", "lib.rs");
  const uri = pathToFileURL(file).href;

  const rootItem = {
    name: "target",
    kind: 12,
    uri,
    range: range(0, 0, 2, 1),
    selectionRange: range(0, 7, 0, 13),
  };
  const incoming = [
    ...testItemSpans.map((t) => ({
      from: {
        name: t.name,
        kind: 12,
        uri,
        range: range(t.attrLine0, 0, t.endLine0, 1),
        selectionRange: range(t.defLine0, 3, t.defLine0, 3 + t.name.length),
      },
      fromRanges: [range(t.callLine0, 15, t.callLine0, 21)],
    })),
    {
      from: {
        name: "prod_user",
        kind: 12,
        uri,
        range: range(prodDefLine0, 0, prodEndLine0, 1),
        selectionRange: range(prodDefLine0, 7, prodDefLine0, 16),
      },
      fromRanges: [range(prodCallLine0, 4, prodCallLine0, 10)],
    },
  ];
  const refs = [
    ...testCallLines0.map((line0) => ({ uri, line: line0, character: 15 })),
    { uri, line: prodCallLine0, character: 4 },
  ];

  const extractor = {
    documentSymbols: async () => [
      { name: "target", kind: 12, range: range(0, 0, 2, 1), selectionRange: range(0, 7, 0, 13) },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [rootItem],
    incomingCalls: async () => incoming,
    references: async () => refs,
  };

  const out = await mod.callersWithExtractor(extractor, {
    file,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: true,
    reach: false,
    noTests: true,
    maxCallers: 20,
  });

  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.filteredTestCount, 9, "rig sanity: all 9 #[test] callers filtered");
  assert.deepStrictEqual(out.result.callers.map((c) => c.name), ["prod_user"]);
  const usages = out.result.usages ?? [];
  assert.strictEqual(
    usages.length,
    1,
    `--no-tests --usages must exclude all 9 #[test] body call sites and keep ONLY prod_user; got ${usages.length} windows: ${JSON.stringify(usages.map((u) => `${u.startLine}-${u.endLine}`))}`,
  );
  assert.ok(
    usages[0].text.includes("target(99)"),
    `--no-tests --usages must surface prod_user (target(99)) instead of starving it behind #[test] windows; got:\n${usages[0]?.text}`,
  );
});

test("P1b-F1 [CLI E2E Rust]: c80 callers --no-tests --usages excludes Rust #[test] fn body references", async () => {
  await withIsolatedWorkspace("f1-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "test_usage_filter"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub fn target(x: usize) -> usize {",
        "    x + 1",
        "}",
        "",
        "#[test]",
        "fn top_level_test_long_body() {",
        "    let a = 1;",
        "    let b = 2;",
        "    let c = 3;",
        "    let d = 4;",
        "    assert_eq!(target(a + b + c + d), 11);",
        "}",
        "",
        "",
        "",
        "",
        "pub fn prod_user() -> usize {",
        "    target(42)",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(
      ["callers", "src/lib.rs::target", "--no-tests", "--usages", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}\n${res.stderr}`);
    const r = res.json.result;
    assert.deepStrictEqual(r.callers.map((c) => c.name), ["prod_user"]);
    assert.strictEqual(r.filteredTestCount, 1);
    const leaked = (r.usages ?? []).filter((u) => u.text.includes("a + b + c + d"));
    assert.strictEqual(
      leaked.length,
      0,
      `--no-tests --usages must not leak #[test] fn body call sites into usages; got ${JSON.stringify(r.usages)}`,
    );
  });
});

// ===========================================================================
// P1b-F2 [HIGH]: findRustCfgTestModSpans / isTestCaller ignores Rust inner
// `#![cfg(test)]` attributes (file-level test helper modules and inline mods)
// ===========================================================================

test("P1b-F2 [Unit]: isTestCaller classifies Rust inner #![cfg(test)] file and inline mod helpers as tests", () => {
  const ws = mkTmpDir("f2-unit");
  const fileLevelLines = [
    "#![cfg(test)]",
    "",
    "pub fn fixture_helper() -> usize {",
    "    crate::target(7)",
    "}",
  ];
  const inlineModLines = [
    "pub fn prod_before() -> usize { target(1) }",
    "",
    "mod helpers {",
    "    #![cfg(all(unix, test))]",
    "    pub fn build_fixture() -> usize {",
    "        super::target(2)",
    "    }",
    "}",
    "",
    "mod prod_not_test {",
    "    #![cfg(not(test))]",
    "    pub fn prod_after() -> usize { super::target(3) }",
    "}",
  ];
  writeFiles(ws, {
    "src/fixtures.rs": fileLevelLines.join("\n") + "\n",
    "src/inline.rs": inlineModLines.join("\n") + "\n",
  });

  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "fixture_helper",
      filePath: path.join(ws, "src", "fixtures.rs"),
      workspaceRoot: ws,
      inWorkspace: true,
      lines: fileLevelLines,
      rangeStartLine0: 2,
      selectionStartLine0: 2,
    }),
    true,
    "file-level #![cfg(test)] compiles only under cfg(test) and must classify as isTest: true",
  );

  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "build_fixture",
      filePath: path.join(ws, "src", "inline.rs"),
      workspaceRoot: ws,
      inWorkspace: true,
      lines: inlineModLines,
      rangeStartLine0: 4,
      selectionStartLine0: 4,
    }),
    true,
    "inline mod with #![cfg(all(unix, test))] must classify its helpers as isTest: true",
  );

  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "prod_after",
      filePath: path.join(ws, "src", "inline.rs"),
      workspaceRoot: ws,
      inWorkspace: true,
      lines: inlineModLines,
      rangeStartLine0: 11,
      selectionStartLine0: 11,
    }),
    false,
    "#![cfg(not(test))] module must stay non-test",
  );
});

test("P1b-F2 [CLI E2E Rust]: c80 callers --no-tests excludes callers in a #![cfg(test)] helper module", async () => {
  await withIsolatedWorkspace("f2-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "inner_cfg_test"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/fixtures.rs": [
        "#![cfg(test)]",
        "",
        "pub fn fixture_helper() -> usize {",
        "    crate::target(7)",
        "}",
        "",
      ].join("\n"),
      "src/lib.rs": [
        "mod fixtures;",
        "",
        "pub fn target(x: usize) -> usize {",
        "    x + 1",
        "}",
        "",
        "pub fn prod_caller() -> usize {",
        "    target(1)",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(["callers", "src/lib.rs::target", "--no-tests", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}\n${res.stderr}`);
    const r = res.json.result;
    assert.deepStrictEqual(
      r.callers.map((c) => c.name),
      ["prod_caller"],
      `--no-tests must exclude fixture_helper in #![cfg(test)] src/fixtures.rs; got ${JSON.stringify(r.callers.map((c) => ({ name: c.name, isTest: c.isTest })))}`,
    );
    assert.strictEqual(r.filteredTestCount, 1);
  });
});

// ===========================================================================
// P1b-F3 [HIGH]: Const-generic brace expressions (`impl Arr<{ CAP }>`,
// `fn helper() -> Arr<{ CAP }>`) break both findRustCfgTestModSpans and
// findEnclosingRustBlocks
// ===========================================================================

test("P1b-F3 [Unit]: const-generic braces { CAP } must not terminate #[cfg(test)] spans or #[cfg] enclosing impl blocks", async () => {
  const ws = mkTmpDir("f3-unit");
  const testLines = [
    "pub const CAP: usize = 4;",
    "pub struct Arr<const N: usize>(pub [u8; N]);",
    "",
    "#[cfg(test)]",
    "impl Arr<{ CAP }> {",
    "    pub fn cfg_test_method(&self) -> usize {",
    "        target(CAP)",
    "    }",
    "}",
    "",
    "#[cfg(test)]",
    "fn cfg_test_ret_fn() -> Arr<{ CAP }> {",
    "    let _ = target(CAP);",
    "    Arr([0; CAP])",
    "}",
  ];
  writeFiles(ws, { "src/lib.rs": testLines.join("\n") + "\n" });
  const file = path.join(ws, "src", "lib.rs");

  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "cfg_test_method",
      filePath: file,
      workspaceRoot: ws,
      inWorkspace: true,
      lines: testLines,
      rangeStartLine0: 5,
      selectionStartLine0: 5,
    }),
    true,
    "method inside #[cfg(test)] impl Arr<{ CAP }> must classify as isTest: true",
  );
  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "cfg_test_ret_fn",
      filePath: file,
      workspaceRoot: ws,
      inWorkspace: true,
      lines: testLines,
      rangeStartLine0: 11,
      selectionStartLine0: 11,
    }),
    true,
    "#[cfg(test)] fn cfg_test_ret_fn() -> Arr<{ CAP }> must classify as isTest: true",
  );

  // Also verify bodyCore's findEnclosingRustBlockCfgs + flat SymbolInformation fallback.
  const bodyLines = [
    "pub const CAP: usize = 4;",
    "pub struct Arr<const N: usize>(pub [u8; N]);",
    "",
    '#[cfg(feature = "a")]',
    "impl Arr<{ CAP }> {",
    "    pub fn total(&self) -> usize { CAP }",
    "}",
    "",
    '#[cfg(not(feature = "a"))]',
    "impl Arr<{ CAP }> {",
    "    pub fn total(&self) -> usize { CAP * 2 }",
    "}",
  ];
  const bodyFile = path.join(ws, "src", "arr.rs");
  fs.writeFileSync(bodyFile, bodyLines.join("\n") + "\n", "utf8");

  assert.deepStrictEqual(
    mod.findEnclosingRustBlockCfgs(bodyLines, 5, 11),
    ['#[cfg(feature = "a")]'],
    "findEnclosingRustBlockCfgs must see #[cfg(feature = \"a\")] on impl Arr<{ CAP }>",
  );

  const flatExtractor = {
    documentSymbols: async () => [
      {
        name: "total",
        kind: 6,
        containerName: "Arr",
        location: { uri: pathToFileURL(bodyFile).href, range: range(5, 4, 5, 40) },
      },
      {
        name: "total",
        kind: 6,
        containerName: "Arr",
        location: { uri: pathToFileURL(bodyFile).href, range: range(10, 4, 10, 44) },
      },
    ],
  };
  const bodyOut = await mod.bodyWithExtractor(flatExtractor, {
    file: bodyFile,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Arr::total" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(
    bodyOut.status,
    "ok",
    `2-arm #[cfg] impl Arr<{ CAP }> must resolve ok under flat SymbolInformation fallback; got ${JSON.stringify(bodyOut)}`,
  );
  assert.strictEqual(bodyOut.result.variants?.length, 2);
});

test("P1b-F3 [CLI E2E Rust]: c80 callers --no-tests excludes #[cfg(test)] impl Arr<{ CAP }> caller", async () => {
  await withIsolatedWorkspace("f3-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "const_generic_cfg_test"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub const CAP: usize = 4;",
        "pub struct Arr<const N: usize>(pub [u8; N]);",
        "",
        "pub fn target(x: usize) -> usize {",
        "    x + 1",
        "}",
        "",
        "pub fn prod_caller() -> usize {",
        "    target(1)",
        "}",
        "",
        "#[cfg(test)]",
        "impl Arr<{ CAP }> {",
        "    pub fn cfg_test_const_generic(&self) -> usize {",
        "        target(CAP)",
        "    }",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(["callers", "src/lib.rs::target", "--no-tests", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}\n${res.stderr}`);
    const r = res.json.result;
    assert.deepStrictEqual(
      r.callers.map((c) => c.name),
      ["prod_caller"],
      `--no-tests must exclude cfg_test_const_generic inside #[cfg(test)] impl Arr<{ CAP }>; got ${JSON.stringify(r.callers.map((c) => ({ name: c.name, isTest: c.isTest })))}`,
    );
    assert.strictEqual(r.filteredTestCount, 1);
  });
});

// ===========================================================================
// P1b-F4 [MEDIUM-HIGH]: resolveRustCfgVariants duplicates outer mod #[cfg] and
// drops inner impl #[cfg] when mod and impl share a line
// ===========================================================================

test("P1b-F4 [CLI E2E Rust]: c80 body reports exact outer mod + inner impl #[cfg] when mod and impl share a line", async () => {
  await withIsolatedWorkspace("f4-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "same_line_mod_impl_cfg"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\na = []\n',
      "src/lib.rs": [
        "pub struct Foo;",
        "",
        "#[cfg(unix)]",
        'mod m { #[cfg(feature = "a")] impl Foo { pub fn run(&self) -> usize { 1 } } }',
        "",
        "#[cfg(unix)]",
        'mod m { #[cfg(not(feature = "a"))] impl Foo { pub fn run(&self) -> usize { 2 } } }',
        "",
      ].join("\n"),
    });

    const res = await runC80(["body", "src/lib.rs::Foo::run", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(res.status, 0, `body failed: ${res.stdout}\n${res.stderr}`);
    const cfgs = (res.json?.result?.variants ?? []).map((v) => v.cfg);
    assert.deepStrictEqual(
      cfgs,
      ['#[cfg(unix)] #[cfg(feature = "a")]', '#[cfg(unix)] #[cfg(not(feature = "a"))]'],
      `same-line nested mod + impl must preserve inner impl #[cfg] without duplicating outer mod #[cfg]; got ${JSON.stringify(cfgs)}`,
    );
  });
});

// ===========================================================================
// P1b-F5 [MEDIUM]: allocateBatchOutlineBudgets fails to reserve unsettled
// files' mandatory header+truncation floors during water-filling, blowing past
// budget * 4 bytes (and past 10,240-byte shell cap at default --budget 2000)
// ===========================================================================

test("P1b-F5 [Unit]: allocateBatchOutlineBudgets must reserve mandatory file floors so asymmetric-path batches never blow past budget*4 or 10,240-byte shell cap", () => {
  const renderBatch = (results, headers) =>
    results
      .map((r, i) => {
        const lines = [headers[i]];
        for (const s of r.symbols) lines.push(...mod.renderOutlineSymbolLines(s, 1));
        if (r.compaction) lines.push(mod.formatOutlineCompactionFooter(r.compaction));
        if (r.truncated && r.omittedCount > 0) {
          lines.push(`... (+${r.omittedCount} more symbols omitted by --budget)`);
        }
        return lines.join("\n");
      })
      .join("\n---\n");

  // 20 short-path small files + 20 long-path large files whose irreducible
  // minimum floor (headers + truncation footers + separators) is strictly < 8000 bytes.
  const results = [];
  const headers = [];
  for (let i = 0; i < 20; i++) {
    results.push({
      file: `/ws/s${i}.ts`,
      languageId: "typescript",
      totalLines: 20,
      symbols: Array.from({ length: 3 }, (_, s) => mkOutlineSym(`f_${s}`, s * 3 + 1)),
      truncated: false,
      omittedCount: 0,
    });
    headers.push(`s${i}.ts (typescript, 20 lines)`);
  }
  for (let i = 0; i < 20; i++) {
    const p =
      "packages/enterprise-platform/services/distributed-storage/engine/compaction/replication/" +
      "raft-consensus/manifest/wal-segment-recovery/handlers/storage/partitions/v2/replicas/" +
      `state-machine/coordinator-2/segment_compaction_worker_implementation_node_${String(i).padStart(2, "0")}.ts`;
    results.push({
      file: `/ws/${p}`,
      languageId: "typescript",
      totalLines: 500,
      symbols: Array.from({ length: 40 }, (_, s) => mkOutlineSym(`big_${s}`, s * 5 + 1)),
      truncated: false,
      omittedCount: 0,
    });
    headers.push(`${p} (typescript, 500 lines)`);
  }

  const minFloorBytes =
    (results.length - 1) * 5 +
    headers.reduce(
      (sum, h, i) =>
        sum +
        Buffer.byteLength(h, "utf8") +
        1 +
        Buffer.byteLength(`... (+${results[i].symbols.length} more symbols omitted by --budget)`, "utf8"),
      0,
    );
  assert.ok(
    minFloorBytes < 8000,
    `rig sanity: batch minimum floor (${minFloorBytes}) must fit under 8000 bytes`,
  );

  for (const budgetSpecified of [false, true]) {
    const out = mod.allocateBatchOutlineBudgets({
      results,
      headerTexts: headers,
      budget: 2000,
      budgetSpecified,
      depth: 2,
      depthSpecified: false,
      totalBatchItems: results.length,
    });
    const actualBytes = Buffer.byteLength(renderBatch(out, headers), "utf8");
    assert.ok(
      actualBytes <= 8000,
      `budgetSpecified=${budgetSpecified}: batch with minFloor=${minFloorBytes} < 8000 must stay <= 8000 bytes (and < 10,240 shell cap); got ${actualBytes} bytes`,
    );
  }
});
