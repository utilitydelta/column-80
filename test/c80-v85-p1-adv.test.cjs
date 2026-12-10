"use strict";

// Adversarial evidence suite for session-v85 Phase 1 (Loop 1).
// Every test below backs a specific finding (P1-F1 .. P1-F9) against the
// frozen Phase 1 contract in session-v85/goal.md and ARCHITECTURE.md.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p1-adv.test.cjs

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
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v85-p1-adv",
  [
    'export { DEFAULT_OUTLINE_BUDGET, allocateBatchOutlineBudgets, applyOutlineBudget, formatOutlineCompactionFooter, renderOutlineSymbolLines } from "../src/cli/outlineCore";',
    'export { formatOutlineText } from "../src/cli/commands/outline";',
    'export { bodyWithExtractor, extractRustLeadingCfgAttributes, findEnclosingRustBlockCfgs } from "../src/cli/bodyCore";',
    'export { callersWithExtractor, isTestCaller } from "../src/cli/callersCore";',
  ].join("\n") + "\n",
);

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function mkTmpDir(tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85adv-${tag}-`)));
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

function linkTypeScript(ws) {
  const dst = path.join(ws, "node_modules", "typescript");
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, dst, "dir");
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
    signature: opts.signature ?? `export function ${name}(x: number): number`,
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
// P1-F1 [HIGH]: Rust #[cfg] multi-arm body MUST NOT falsely merge distinct
// trait impls (e.g. Display::fmt vs Debug::fmt) or inherent vs trait impl
// ===========================================================================

test("P1-F1 [Unit]: bodyWithExtractor refuses distinct #[cfg]-guarded trait impls (Display::fmt vs Debug::fmt) as ambiguous", async () => {
  const dir = mkTmpDir("f1-unit");
  const file = path.join(dir, "lib.rs");
  const src = [
    "use std::fmt;",
    "pub struct Token;",
    "",
    "#[cfg(unix)]",
    "impl fmt::Display for Token {",
    "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
    '        write!(f, "display")',
    "    }",
    "}",
    "",
    "#[cfg(unix)]",
    "impl fmt::Debug for Token {",
    "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
    '        write!(f, "debug")',
    "    }",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(file, src, "utf8");

  const extractor = {
    documentSymbols: async () => [
      {
        name: "Token",
        kind: 23,
        range: range(1, 0, 1, 17),
        selectionRange: range(1, 11, 1, 16),
      },
      {
        name: "impl fmt::Display for Token",
        kind: 19,
        range: range(3, 0, 8, 1),
        selectionRange: range(4, 0, 4, 27),
        children: [
          {
            name: "fmt",
            kind: 6,
            range: range(5, 4, 7, 5),
            selectionRange: range(5, 7, 5, 10),
          },
        ],
      },
      {
        name: "impl fmt::Debug for Token",
        kind: 19,
        range: range(10, 0, 15, 1),
        selectionRange: range(11, 0, 11, 25),
        children: [
          {
            name: "fmt",
            kind: 6,
            range: range(12, 4, 14, 5),
            selectionRange: range(12, 7, 12, 10),
          },
        ],
      },
    ],
  };

  const out = await mod.bodyWithExtractor(extractor, {
    file,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Token::fmt" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(
    out.status,
    "ambiguous",
    `distinct trait impls Display::fmt and Debug::fmt under identical #[cfg(unix)] must refuse as ambiguous, not merge; got ${JSON.stringify(out)}`,
  );
});

test("P1-F1 [CLI E2E Rust]: c80 body refuses Display::fmt vs Debug::fmt under #[cfg(unix)] with ambiguous-symbol", async () => {
  await withIsolatedWorkspace("f1-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "cfg_traits"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "use std::fmt;",
        "",
        "pub struct Token;",
        "",
        "#[cfg(unix)]",
        "impl fmt::Display for Token {",
        "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
        '        write!(f, "display")',
        "    }",
        "}",
        "",
        "#[cfg(unix)]",
        "impl fmt::Debug for Token {",
        "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
        '        write!(f, "debug")',
        "    }",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(["body", "src/lib.rs::Token::fmt", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(
      res.status,
      2,
      `Display::fmt and Debug::fmt must refuse with exit 2 ambiguous-symbol, got status=${res.status} stdout=${res.stdout}`,
    );
    assert.strictEqual(res.json?.ok, false);
    assert.strictEqual(res.json?.error?.code, "ambiguous-symbol");
  });
});

// ===========================================================================
// P1-F2 [HIGH]: Rust #[cfg] leading attribute missed after inner attribute #![...]
// ===========================================================================

test("P1-F2 [Unit]: extractRustLeadingCfgAttributes and bodyWithExtractor find #[cfg] immediately after inner attribute #![...]", async () => {
  const dir = mkTmpDir("f2-unit");
  const file = path.join(dir, "lib.rs");
  const lines = [
    "#![allow(dead_code)]",
    '#[cfg(feature = "a")]',
    "pub fn compute() -> usize {",
    "    1",
    "}",
    "",
    '#[cfg(not(feature = "a"))]',
    "pub fn compute() -> usize {",
    "    2",
    "}",
  ];
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");

  const cfgs = mod.extractRustLeadingCfgAttributes(lines, 2, 1);
  assert.deepStrictEqual(
    cfgs,
    ['#[cfg(feature = "a")]'],
    `inner attribute #![allow(dead_code)] on line 0 must not abort scanning #[cfg(feature = "a")] on line 1; got ${JSON.stringify(cfgs)}`,
  );

  const extractor = {
    documentSymbols: async () => [
      {
        name: "compute",
        kind: 12,
        range: range(1, 0, 4, 1),
        selectionRange: range(2, 7, 2, 14),
      },
      {
        name: "compute",
        kind: 12,
        range: range(6, 0, 9, 1),
        selectionRange: range(7, 7, 7, 14),
      },
    ],
  };
  const out = await mod.bodyWithExtractor(extractor, {
    file,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "compute" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(
    out.status,
    "ok",
    `valid 2-arm #[cfg] symbol following #![allow(dead_code)] must resolve ok, got ${JSON.stringify(out)}`,
  );
  assert.strictEqual(out.result.variants?.length, 2);
});

test("P1-F2 [CLI E2E Rust]: c80 body resolves #[cfg] multi-arm function immediately after #![allow(dead_code)]", async () => {
  await withIsolatedWorkspace("f2-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "inner_attr_cfg"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\na = []\n',
      "src/lib.rs": [
        "#![allow(dead_code)]",
        '#[cfg(feature = "a")]',
        "pub fn compute() -> usize {",
        "    1",
        "}",
        "",
        '#[cfg(not(feature = "a"))]',
        "pub fn compute() -> usize {",
        "    2",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(["body", "src/lib.rs::compute", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(
      res.status,
      0,
      `c80 body on #[cfg] arms after #![allow(dead_code)] must succeed, got status=${res.status} stdout=${res.stdout}`,
    );
    assert.strictEqual(res.json?.result?.variants?.length, 2);
  });
});

// ===========================================================================
// P1-F3 [HIGH]: Rust enclosing #[cfg] fallback skipped when unguarded inner
// impl is in enclosingRustBlocks, and single-line #[cfg] impl { fn } missed
// ===========================================================================

test("P1-F3 [Unit]: bodyWithExtractor falls back to findEnclosingRustBlockCfgs when enclosingRustBlocks has unguarded impl inside #[cfg] mod, and handles single-line #[cfg] impl", async () => {
  const dir = mkTmpDir("f3-unit");
  const file = path.join(dir, "lib.rs");
  const src = [
    "pub struct Worker;",
    "",
    '#[cfg(feature = "a")]',
    "mod backend {",
    "    impl crate::Worker {",
    "        pub fn run(&self) -> usize { 1 }",
    "    }",
    "}",
    "",
    '#[cfg(not(feature = "a"))]',
    "mod backend {",
    "    impl crate::Worker {",
    "        pub fn run(&self) -> usize { 2 }",
    "    }",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(file, src, "utf8");

  // LSP returns impl -> fn hierarchy without wrapping mod nodes (e.g. flat-mod shape).
  const extractor = {
    documentSymbols: async () => [
      {
        name: "impl crate::Worker",
        kind: 19,
        range: range(4, 4, 6, 5),
        selectionRange: range(4, 4, 4, 22),
        children: [
          {
            name: "run",
            kind: 6,
            range: range(5, 8, 5, 40),
            selectionRange: range(5, 15, 5, 18),
          },
        ],
      },
      {
        name: "impl crate::Worker",
        kind: 19,
        range: range(11, 4, 13, 5),
        selectionRange: range(11, 4, 11, 22),
        children: [
          {
            name: "run",
            kind: 6,
            range: range(12, 8, 12, 40),
            selectionRange: range(12, 15, 12, 18),
          },
        ],
      },
    ],
  };

  const out = await mod.bodyWithExtractor(extractor, {
    file,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Worker::run" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(
    out.status,
    "ok",
    `unguarded impl inside #[cfg] mod must fall back to findEnclosingRustBlockCfgs instead of returning ambiguous; got ${JSON.stringify(out)}`,
  );
  assert.strictEqual(out.result.variants?.length, 2);

  // Single-line `#[cfg(...)] impl Foo { pub fn run(...) }` on line 0 and line 2
  const singleLine0 = ['#[cfg(feature = "a")] impl Foo { pub fn run(&self) -> usize { 1 } }'];
  assert.deepStrictEqual(
    mod.findEnclosingRustBlockCfgs(singleLine0, 0),
    ['#[cfg(feature = "a")]'],
    "single-line #[cfg] impl on line 0 must detect enclosing #[cfg]",
  );
});

// ===========================================================================
// P1-F4 [HIGH]: Rust isTestCaller misclassifies #[cfg(test)] fn and
// #[cfg(test)] impl helpers as production callers
// ===========================================================================

test("P1-F4 [Unit]: isTestCaller classifies #[cfg(test)] free fn and #[cfg(test)] impl methods as test callers", () => {
  const dir = mkTmpDir("f4-unit");
  const file = path.join(dir, "src", "lib.rs");
  const lines = [
    "pub fn target() -> usize { 42 }",
    "",
    "pub fn prod_caller() -> usize { target() }",
    "",
    "#[cfg(test)]",
    "fn cfg_test_helper() -> usize {",
    "    target()",
    "}",
    "",
    "pub struct Svc;",
    "",
    "#[cfg(test)]",
    "impl Svc {",
    "    pub fn test_only_builder(&self) -> usize {",
    "        target()",
    "    }",
    "}",
  ];
  writeFiles(dir, { "src/lib.rs": lines.join("\n") + "\n" });

  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "prod_caller",
      filePath: file,
      workspaceRoot: dir,
      inWorkspace: true,
      lines,
      rangeStartLine0: 2,
      selectionStartLine0: 2,
    }),
    false,
    "prod_caller must remain non-test",
  );

  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "cfg_test_helper",
      filePath: file,
      workspaceRoot: dir,
      inWorkspace: true,
      lines,
      rangeStartLine0: 4,
      selectionStartLine0: 5,
    }),
    true,
    "#[cfg(test)] fn cfg_test_helper() compiles ONLY under cfg(test) and must classify as isTest: true",
  );

  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "test_only_builder",
      filePath: file,
      workspaceRoot: dir,
      inWorkspace: true,
      lines,
      rangeStartLine0: 13,
      selectionStartLine0: 13,
    }),
    true,
    "method inside #[cfg(test)] impl Svc compiles ONLY under cfg(test) and must classify as isTest: true",
  );
});

test("P1-F4 [CLI E2E Rust]: c80 callers --no-tests excludes #[cfg(test)] fn and #[cfg(test)] impl helpers", async () => {
  await withIsolatedWorkspace("f4-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "cfg_test_callers"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub fn target() -> usize {",
        "    42",
        "}",
        "",
        "pub fn prod_caller() -> usize {",
        "    target()",
        "}",
        "",
        "#[cfg(test)]",
        "fn cfg_test_helper() -> usize {",
        "    target()",
        "}",
        "",
        "pub struct Svc;",
        "",
        "#[cfg(test)]",
        "impl Svc {",
        "    pub fn test_only_builder(&self) -> usize {",
        "        target()",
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
    const names = r.callers.map((c) => c.name);
    assert.deepStrictEqual(
      names,
      ["prod_caller"],
      `--no-tests must exclude #[cfg(test)] fn and #[cfg(test)] impl callers; got callers=${JSON.stringify(names)}`,
    );
    assert.strictEqual(r.filteredTestCount, 2);
  });
});

// ===========================================================================
// P1-F5 [MEDIUM-HIGH]: callers --no-tests --usages ignores --no-tests when
// collecting usage windows, filling windows with test files & starving prod
// ===========================================================================

test("P1-F5 [Unit & CLI E2E TS]: --no-tests --usages must exclude test-file usage windows instead of starving production usages", async () => {
  await withIsolatedWorkspace("f5-ts", async (sb) => {
    linkTypeScript(sb.ws);
    // 10 test call sites in a_test.test.ts (sorted before z_prod.ts) + 1 prod call site in z_prod.ts
    const testLines = ['import { targetFn } from "./lib";', ""];
    for (let i = 0; i < 10; i++) {
      testLines.push(`export function case_${i}(): number {`);
      testLines.push(`  return targetFn(${i});`);
      testLines.push("}", "", "", "", "", ""); // spaced > 5 lines so windows don't merge
    }
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src"],
        },
        null,
        2,
      ),
      "src/lib.ts": "export function targetFn(x: number): number {\n  return x + 1;\n}\n",
      "src/a_suite.test.ts": testLines.join("\n"),
      "src/z_prod.ts": 'import { targetFn } from "./lib";\n\nexport function prodUse(): number {\n  return targetFn(99);\n}\n',
    });

    const res = await runC80(
      ["callers", "src/lib.ts::targetFn", "--no-tests", "--usages", "--wait-ready", "30000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}\n${res.stderr}`);
    const r = res.json.result;
    assert.ok(r.filteredTestCount >= 10, `expected >= 10 excluded test callers, got ${r.filteredTestCount}`);
    assert.ok(Array.isArray(r.usages) && r.usages.length >= 1);
    const testUsages = r.usages.filter((u) => u.file.endsWith("a_suite.test.ts"));
    const prodUsages = r.usages.filter((u) => u.file.endsWith("z_prod.ts"));
    assert.strictEqual(
      testUsages.length,
      0,
      `--no-tests --usages must not return excluded test-file usage windows; got ${testUsages.length} test windows`,
    );
    assert.ok(
      prodUsages.length >= 1,
      `--no-tests --usages must surface z_prod.ts usage window instead of starving it behind 8 test windows; got ${JSON.stringify(r.usages.map((u) => u.file))}`,
    );
  });
});

// ===========================================================================
// P1-F6 [MEDIUM]: allocateBatchOutlineBudgets (a) unit mismatch UTF-8 bytes
// vs UTF-16 chars under explicit --budget blows past budget & starves file 2;
// (b) unconditional compactReserve = 155 zeros out non-compactable files
// ===========================================================================

test("P1-F6a [Unit]: allocateBatchOutlineBudgets with explicit --budget must not blow past budget or starve file 2 on multi-byte UTF-8", () => {
  const jpDoc = "データベース接続プールを初期化してトランザクション境界を検証します。"; // 33 UTF-16 chars, 99 UTF-8 bytes
  const makeUtf8Result = (name, count) => ({
    file: `/ws/src/${name}.ts`,
    languageId: "typescript",
    totalLines: count * 5,
    symbols: Array.from({ length: count }, (_, i) =>
      mkOutlineSym(`${name}_fn_${String(i).padStart(2, "0")}`, i * 4 + 1, {
        signature: `export function ${name}_fn_${String(i).padStart(2, "0")}(x: number): number`,
        doc: jpDoc,
      }),
    ),
    truncated: false,
    omittedCount: 0,
  });

  const headers = [
    "src/a.ts (typescript, 80 lines)",
    "src/b.ts (typescript, 80 lines)",
  ];
  const budget = 500; // 2000 bytes
  const out = mod.allocateBatchOutlineBudgets({
    results: [makeUtf8Result("a", 16), makeUtf8Result("b", 16)],
    headerTexts: headers,
    budget,
    budgetSpecified: true,
    depth: 2,
    depthSpecified: false,
    totalBatchItems: 2,
  });

  const rendered = out
    .map((r, i) => {
      const lines = [headers[i]];
      for (const s of r.symbols) lines.push(...mod.renderOutlineSymbolLines(s, 1));
      if (r.truncated && r.omittedCount > 0) lines.push(`... (+${r.omittedCount} more symbols omitted by --budget)`);
      return lines.join("\n");
    })
    .join("\n---\n");

  const totalBytes = Buffer.byteLength(rendered, "utf8");
  assert.ok(
    totalBytes <= budget * 4,
    `explicit --budget ${budget} batch UTF-8 output (${totalBytes} bytes) must stay <= ${budget * 4} bytes`,
  );
  assert.ok(
    out[1].symbols.length > 0,
    `file 2 must not be starved to 0 symbols by file 1's UTF-8/UTF-16 unit mismatch (file0=${out[0].symbols.length}, file1=${out[1].symbols.length})`,
  );
});

test("P1-F6b [Unit]: allocateBatchOutlineBudgets must not zero out non-compactable files via phantom 155-byte compaction reserve", () => {
  // 28 files with ~100-byte headers and flat functions (zero docs, zero children -> compaction can NEVER fire).
  // Remaining per-file share is ~280 bytes: header (~96) + truncFooter (~49) = ~146 bytes, leaving ~134 bytes
  // (enough for >= 2 symbols per file!). A blind compactReserve=155 pushes symBudgetWithTrunc to 0.
  const files = Array.from({ length: 28 }, (_, i) => ({
    file: `/ws/crates/storage/src/engine/compaction/segment_worker_${String(i).padStart(2, "0")}.rs`,
    languageId: "rust",
    totalLines: 120,
    symbols: Array.from({ length: 12 }, (_, s) =>
      mkOutlineSym(`step_${String(s).padStart(2, "0")}`, s * 5 + 1, {
        signature: `pub fn step_${String(s).padStart(2, "0")}(x: u64) -> u64`,
      }),
    ),
    truncated: false,
    omittedCount: 0,
  }));
  const headers = files.map(
    (_, i) =>
      `crates/storage/src/engine/compaction/segment_worker_${String(i).padStart(2, "0")}.rs (rust, 120 lines)`,
  );

  const out = mod.allocateBatchOutlineBudgets({
    results: files,
    headerTexts: headers,
    budget: 2000,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    totalBatchItems: 28,
  });

  assert.ok(
    out[0].symbols.length >= 1,
    `file 0 has ~134 free bytes after header+truncFooter and no docs/children (compaction never emits), yet got ${out[0].symbols.length} symbols due to phantom 155-byte reserve`,
  );
});

// ===========================================================================
// P1-F7 [MEDIUM]: applyOutlineBudget emits stale pre-truncation compaction
// and collapsedChildren when Tier 3 drops collapsed containers
// ===========================================================================

test("P1-F7 [Unit]: applyOutlineBudget compaction metadata must honestly reflect retained symbols after Tier 3 truncation", () => {
  // Case A: 140 plain functions (0 docs, 0 children, ~8600 bytes) followed by 30 classes (300 children).
  // Tier 3 keeps ONLY plain functions and drops all 30 classes; zero retained symbols were compacted.
  const symsA = [];
  for (let i = 0; i < 140; i++) {
    symsA.push(
      mkOutlineSym(`plain_fn_${String(i).padStart(3, "0")}`, i * 3 + 1, {
        signature: `export function plain_fn_${String(i).padStart(3, "0")}(alpha: string, beta: number): number`,
      }),
    );
  }
  for (let c = 0; c < 30; c++) {
    symsA.push(
      mkOutlineSym(`TailClass_${c}`, 500 + c * 20, {
        kind: "class",
        signature: `export class TailClass_${c}`,
        children: Array.from({ length: 10 }, (_, m) =>
          mkOutlineSym(`m_${m}`, 501 + c * 20 + m, {
            kind: "method",
            signature: `public m_${m}(): void`,
          }),
        ),
      }),
    );
  }

  const outA = mod.applyOutlineBudget(symsA, {
    budget: 2000,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
  });
  assert.strictEqual(outA.truncated, true);
  assert.ok(
    outA.symbols.every((s) => s.kind === "function"),
    "rig sanity: all retained symbols are plain functions with no collapsed children",
  );
  assert.strictEqual(
    outA.compaction,
    undefined,
    `compaction must not falsely report depth-collapsed when zero retained symbols had collapsed children; got ${JSON.stringify(outA.compaction)}`,
  );

  // Case B: 300 classes (5 methods each = 1500 children); Tier 3 retains K < 300 classes.
  // compaction.collapsedChildren must equal sum(s.childCount) of retained symbols, not 1500.
  const symsB = Array.from({ length: 300 }, (_, c) =>
    mkOutlineSym(`BigService_${String(c).padStart(3, "0")}`, c * 15 + 1, {
      kind: "class",
      signature: `export class BigService_${String(c).padStart(3, "0")}`,
      children: Array.from({ length: 5 }, (_, m) =>
        mkOutlineSym(`handle_${m}`, c * 15 + 2 + m, {
          kind: "method",
          signature: `public handle_${m}(): void`,
        }),
      ),
    }),
  );
  const outB = mod.applyOutlineBudget(symsB, {
    budget: 2000,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
  });
  assert.strictEqual(outB.truncated, true);
  assert.ok(outB.symbols.length > 0 && outB.symbols.length < 300);
  const retainedCollapsed = outB.symbols.reduce((sum, s) => sum + (s.childCount ?? 0), 0);
  assert.strictEqual(
    outB.compaction?.collapsedChildren,
    retainedCollapsed,
    `compaction.collapsedChildren (${outB.compaction?.collapsedChildren}) must match sum of retained childCount (${retainedCollapsed}), not pre-truncation total 1500`,
  );
});

// ===========================================================================
// P1-F8 [MEDIUM]: trimDocToCap splits UTF-16 surrogate pairs (emoji) at char 57
// ===========================================================================

test("P1-F8 [Unit]: docs-trimmed compaction must not split UTF-16 surrogate pairs at the 60-char boundary", () => {
  // Emoji 🚀 (\uD83D\uDE80) sits at UTF-16 indices 56..57 so slice(0, 57) leaves a lone high surrogate!
  const emojiDoc = "a".repeat(56) + "🚀" + " trailing explanation text exceeding sixty characters by a large margin";
  assert.strictEqual(emojiDoc.isWellFormed(), true);
  const syms = Array.from({ length: 55 }, (_, i) =>
    mkOutlineSym(`fn_${String(i).padStart(2, "0")}`, i * 3 + 1, {
      signature: `export function fn_${String(i).padStart(2, "0")}(x: number): number`,
      doc: emojiDoc,
    }),
  );

  const out = mod.applyOutlineBudget(syms, {
    budget: 2000,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
  });
  assert.strictEqual(out.compaction?.stage, "docs-trimmed", `rig sanity: expected docs-trimmed, got ${JSON.stringify(out.compaction)}`);
  for (const sym of out.symbols) {
    assert.ok(sym.doc !== undefined && sym.doc.length <= 60);
    assert.strictEqual(
      sym.doc.isWellFormed(),
      true,
      `trimmed doc must be well-formed UTF-16 with no lone surrogates; got ${JSON.stringify(sym.doc)}`,
    );
  }
});

// ===========================================================================
// P1-F9 [MEDIUM]: c80d positiveInt parses C80_IDLE_MS=0.5 as idleMs=0
// (immediate reap) instead of rejecting non-integer / falling back to 1_800_000
// ===========================================================================

test("P1-F9 [CLI E2E]: c80d rejects fractional C80_IDLE_MS=0.5 and falls back to DEFAULT_IDLE_MS (1_800_000)", async () => {
  await withIsolatedWorkspace("f9-idle", async (sb) => {
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true } }),
      "src/a.ts": "export const x = 1;\n",
    });

    const warm = await runC80(["warm", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_IDLE_MS: "0.5" },
    });
    assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout}\n${warm.stderr}`);
    if (warm.json?.result?.pid) trackedPids.add(warm.json.result.pid);

    // Wait briefly (150ms) so a bogus 0ms idle timer would fire and kill the daemon.
    await new Promise((r) => setTimeout(r, 150));

    const st = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_IDLE_MS: "0.5" },
    });
    assert.strictEqual(st.status, 0);
    assert.strictEqual(
      st.json?.result?.running,
      true,
      `daemon spawned with invalid fractional C80_IDLE_MS=0.5 must stay alive with default 1800000ms timeout, not immediately self-reap (got ${JSON.stringify(st.json?.result)})`,
    );
    assert.strictEqual(
      st.json?.result?.idleMs,
      1_800_000,
      `invalid fractional C80_IDLE_MS=0.5 must fall back to 1800000, got ${st.json?.result?.idleMs}`,
    );
  });
});
