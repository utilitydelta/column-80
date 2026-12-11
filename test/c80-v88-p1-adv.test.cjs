"use strict";

// Phase 1 Adversarial Review (Loop 1) — Empirical RED reproduction suite for
// `session-v88` (`c80` CLI Session 4D — v0.5.0).
//
// Every test and subtest below reproduces an empirically verified defect in the
// Phase 1 implementation. Run:
//   SKIP_LIVE=1 node --test test/c80-v88-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = path.resolve(__dirname, "..");
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v88-p1-adv",
  [
    'export { parseCargoTomlFeatures, discoverCargoOptionalFeatures, evaluateRustCfgExpr, findRustInactiveCfgSpans, scanInactiveRustFeatureCandidates, extractCandidateFeatureNames, inactiveFeatureWarningsFor, formatInactiveCfgCandidatesLines } from "../src/cli/rustFeatures";',
    'export { callersWithExtractor, findCSharpTestMethodSpans, isTestReferenceSite } from "../src/cli/callersCore";',
    'export { refsWithExtractor } from "../src/cli/refsCore";',
    'export { packWithExtractor } from "../src/cli/packCore";',
    'export { computeSymbolBodySpan } from "../src/cli/bodyCore";',
  ].join("\n") + "\n",
);

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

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

function initGitRepo(dir) {
  spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
}

function linkTypeScript(wsDir) {
  const srcTs = path.join(REPO_ROOT, "node_modules", "typescript");
  if (!fs.existsSync(srcTs)) return;
  const nm = path.join(wsDir, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  const dst = path.join(nm, "typescript");
  if (!fs.existsSync(dst)) {
    fs.symlinkSync(srcTs, dst, "dir");
  }
}

function buildCliEnv(runtimeDir) {
  return {
    ...process.env,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "60000",
  };
}

function runC80(args, { cwd, runtimeDir, timeoutMs = 45000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: buildCliEnv(runtimeDir),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms`));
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

function recordAndStopDaemonSync(root, runtimeDir) {
  if (!fs.existsSync(runtimeDir)) return;
  try {
    const st = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: fs.existsSync(root) ? root : os.tmpdir(),
      env: buildCliEnv(runtimeDir),
      encoding: "utf8",
      timeout: 15000,
    });
    if (st.status === 0) {
      const parsed = JSON.parse((st.stdout || "").trim());
      if (parsed && parsed.result && Number.isInteger(parsed.result.pid)) {
        trackedPids.add(parsed.result.pid);
      }
    }
  } catch {
    // ignore
  }
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: fs.existsSync(root) ? root : os.tmpdir(),
      env: buildCliEnv(runtimeDir),
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // ignore
  }
}

async function withIsolatedRuntime(tag, fn) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c88a-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "0123456789abcdef.sock")) < 100,
    `socket path too long under ${runtimeDir}`,
  );
  const sb = { runtimeDir, roots: [], dirs: [] };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    activeSandboxes.delete(sb);
    for (const r of sb.roots) {
      recordAndStopDaemonSync(r, runtimeDir);
    }
    for (const d of sb.dirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
}

function makeFakeRustExtractor({ symbolsByFile, incomingCalls = [], refs = [] }) {
  return {
    documentSymbols: async (uri) => symbolsByFile[uri] ?? [],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async (cursor) => [
      {
        name: "target",
        kind: 12,
        uri: cursor.uri,
        range: { start: { line: cursor.line, character: 0 }, end: { line: cursor.line, character: 20 } },
        selectionRange: { start: { line: cursor.line, character: cursor.character }, end: { line: cursor.line, character: cursor.character + 6 } },
      },
    ],
    incomingCalls: async () => incomingCalls,
    references: async () => refs,
    definition: async () => undefined,
    hover: async () => undefined,
  };
}

function fnSym(name, line0, col0 = 7) {
  return {
    name,
    kind: 12,
    range: { start: { line: line0, character: 0 }, end: { line: line0 + 2, character: 1 } },
    selectionRange: { start: { line: line0, character: col0 }, end: { line: line0, character: col0 + name.length } },
  };
}

test.after(() => {
  for (const sb of [...activeSandboxes]) {
    for (const r of sb.roots) {
      recordAndStopDaemonSync(r, sb.runtimeDir);
    }
    for (const d of sb.dirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  try {
    cleanup();
  } catch {
    // ignore
  }
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ===========================================================================
// P1-F1: findRustInactiveCfgSpans prematurely closes or drops inactive spans
//        on struct patterns (match arms & if let / while let / for), slice &
//        tuple patterns / parenthesized calls, and multi-param closures.
// ===========================================================================

test("P1-F1: findRustInactiveCfgSpans captures struct patterns (match & if-let), slice/tuple patterns, parenthesized calls, and multi-arg closures", async (t) => {
  const ws = mkTmp("c88adv-f1-");
  const libRs = [
    "pub enum Msg {",
    "    Write { seq: u64 },",
    "    Noop,",
    "}",
    "",
    "pub fn target(v: u64) -> u64 { v + 1 }",
    "",
    "pub fn dispatch_struct_match(msg: Msg) -> u64 {",
    "    match msg {",
    '        #[cfg(feature = "feat_plant")]',
    "        Msg::Write { seq } => {",
    "            target(seq)",
    "        }",
    "        _ => 0,",
    "    }",
    "}",
    "",
    "pub fn dispatch_if_let(msg: Msg) -> u64 {",
    '    #[cfg(feature = "feat_plant")]',
    "    if let Msg::Write { seq } = msg {",
    "        return target(seq);",
    "    }",
    "    0",
    "}",
    "",
    "pub fn dispatch_slice_match(slice: &[u64]) -> u64 {",
    "    match slice {",
    '        #[cfg(feature = "feat_plant")]',
    "        [1, x] => target(*x),",
    "        _ => 0,",
    "    }",
    "}",
    "",
    "pub fn dispatch_paren_and_closure() -> u64 {",
    '    #[cfg(feature = "feat_plant")]',
    "    (target(7));",
    "    let fns: [fn(u64, u64) -> u64; 1] = [",
    '        #[cfg(feature = "feat_plant")]',
    "        |a, b| target(a + b),",
    "    ];",
    "    fns[0](1, 2)",
    "}",
    "",
  ].join("\n");

  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "f1"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = []\nfeat_plant = []\n',
    "src/lib.rs": libRs,
  });

  const libFile = path.join(ws, "src/lib.rs");
  const libUri = pathToFileURL(libFile).href;
  const fake = makeFakeRustExtractor({
    symbolsByFile: { [libUri]: [fnSym("target", 5)] },
    incomingCalls: [],
  });

  const outcome = await mod.callersWithExtractor(fake, {
    file: libFile,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: false,
    reach: false,
    maxCallers: 25,
    noTests: false,
  });
  assert.strictEqual(outcome.status, "ok");
  const lines = (outcome.result.inactiveCfgCandidates ?? []).map((c) => c.line);

  await t.test("provenZero must be false", () => {
    assert.strictEqual(outcome.result.provenZero, false);
  });
  await t.test("match arm with struct pattern Msg::Write { seq } => { target(seq) }", () => {
    assert.ok(lines.includes(12), `missed line 12; got ${JSON.stringify(lines)}`);
  });
  await t.test("if let Msg::Write { seq } = msg { return target(seq); }", () => {
    assert.ok(lines.includes(21), `missed line 21; got ${JSON.stringify(lines)}`);
  });
  await t.test("match arm with slice pattern [1, x] => target(*x)", () => {
    assert.ok(lines.includes(29), `missed line 29; got ${JSON.stringify(lines)}`);
  });
  await t.test("parenthesized statement (target(7));", () => {
    assert.ok(lines.includes(36), `missed line 36; got ${JSON.stringify(lines)}`);
  });
  await t.test("multi-param closure |a, b| target(a + b)", () => {
    assert.ok(lines.includes(39), `missed line 39; got ${JSON.stringify(lines)}`);
  });
});

// ===========================================================================
// P1-F2: Cargo feature discovery & per-crate active/inactive evaluation bugs
// ===========================================================================

test("P1-F2a: Crate A with default-active feature and 0 local inactive features still detects #[cfg(not(feature = \"metrics\"))] when workspace has inactive features", async () => {
  const ws = mkTmp("c88adv-f2a-");
  const crateALib = [
    "pub fn target() -> u64 { 1 }",
    "",
    '#[cfg(not(feature = "metrics"))]',
    "pub fn no_metrics_fallback() -> u64 {",
    "    target()",
    "}",
    "",
  ].join("\n");

  writeFiles(ws, {
    "Cargo.toml": '[workspace]\nmembers = ["crates/a", "crates/b"]\nresolver = "2"\n',
    "crates/a/Cargo.toml": '[package]\nname = "a"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = ["metrics"]\nmetrics = []\n',
    "crates/a/src/lib.rs": crateALib,
    "crates/b/Cargo.toml": '[package]\nname = "b"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\nmetrics = []\n',
    "crates/b/src/lib.rs": "pub fn b_noop() {}\n",
  });

  const libFile = path.join(ws, "crates/a/src/lib.rs");
  const libUri = pathToFileURL(libFile).href;
  const fake = makeFakeRustExtractor({
    symbolsByFile: { [libUri]: [fnSym("target", 0)] },
    incomingCalls: [],
  });

  const outcome = await mod.callersWithExtractor(fake, {
    file: libFile,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: false,
    reach: false,
    maxCallers: 25,
    noTests: false,
  });

  assert.strictEqual(outcome.status, "ok");
  assert.strictEqual(
    outcome.result.provenZero,
    false,
    "#[cfg(not(feature = \"metrics\"))] in Crate A (where metrics is active by default) MUST prevent provenZero: true",
  );
  const cands = outcome.result.inactiveCfgCandidates ?? [];
  assert.ok(
    cands.some((c) => c.line === 5),
    `expected inactive #[cfg(not(feature = "metrics"))] candidate at crates/a/src/lib.rs:5; got ${JSON.stringify(cands)}`,
  );
});

test("P1-F2b: parseCargoTomlFeatures retains default-enabled optional deps in active across single & multi-crate workspaces", async (t) => {
  const crateAToml = [
    "[package]",
    'name = "crate_a"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
    "[dependencies]",
    'serde = { version = "1.0", optional = true }',
    "",
    "[features]",
    'default = ["serde"]',
    "plant = []",
    "",
  ].join("\n");

  const ws = mkTmp("c88adv-f2b-");
  const crateALib = [
    "pub fn target() -> u64 { 1 }",
    "",
    '#[cfg(feature = "serde")]',
    "pub fn active_serde_caller() -> u64 {",
    "    target()",
    "}",
    "",
    '#[cfg(not(feature = "serde"))]',
    "pub fn inactive_no_serde_caller() -> u64 {",
    "    target()",
    "}",
    "",
  ].join("\n");

  writeFiles(ws, {
    "Cargo.toml": '[workspace]\nmembers = ["crates/a", "crates/b"]\nresolver = "2"\n',
    "crates/a/Cargo.toml": crateAToml,
    "crates/a/src/lib.rs": crateALib,
    "crates/b/Cargo.toml": '[package]\nname = "b"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\nserde = []\n',
    "crates/b/src/lib.rs": "pub fn b_noop() {}\n",
  });

  const parsedA = mod.parseCargoTomlFeatures(crateAToml);
  const scan = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: path.join(ws, "crates/a/src/lib.rs"),
    targetDefLine0: 0,
    targetSymbol: "target",
    mode: "callers",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 1,
  });
  const lines = scan.candidates.map((c) => c.line);

  await t.test("parseCargoTomlFeatures keeps default-enabled optional dep 'serde' in active[]", () => {
    assert.ok(parsedA.active.includes("serde"), `got ${JSON.stringify(parsedA)}`);
  });
  await t.test("Crate A ACTIVE #[cfg(feature = \"serde\")] site is NOT falsely marked inactive", () => {
    assert.ok(!lines.includes(5), `active line 5 falsely reported inactive: ${JSON.stringify(scan.candidates)}`);
  });
  await t.test("Crate A INACTIVE #[cfg(not(feature = \"serde\"))] site IS detected", () => {
    assert.ok(lines.includes(10), `inactive line 10 missed: ${JSON.stringify(scan.candidates)}`);
  });
});

// ===========================================================================
// P1-F3: External submodule propagation misses `pub mod child;` inside
//        file-level `#![cfg(feature = "...")]` files and inside inline
//        `#[cfg(feature = "...")] pub mod outer { pub mod inner; }` blocks.
// ===========================================================================

test("P1-F3: external mod propagation reaches child submodules of #![cfg(feature)] files and inline #[cfg(feature)] mod blocks", async (t) => {
  const ws = mkTmp("c88adv-f3-");
  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "f3"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = []\nfeat_plant = []\n',
    "src/lib.rs": [
      "pub mod gated_inner_attr;",
      "",
      '#[cfg(feature = "feat_plant")]',
      "pub mod inline_outer {",
      "    pub mod inline_child;",
      "}",
      "",
      "pub fn target() -> u64 { 1 }",
      "",
    ].join("\n"),
    "src/gated_inner_attr.rs": [
      '#! [cfg(feature = "feat_plant")]',
      "pub mod nested_child;",
      "",
    ].join("\n"),
    "src/gated_inner_attr/nested_child.rs": [
      "pub fn call_from_inner_attr_child() -> u64 {",
      "    crate::target()",
      "}",
      "",
    ].join("\n"),
    "src/inline_outer/inline_child.rs": [
      "pub fn call_from_inline_mod_child() -> u64 {",
      "    crate::target()",
      "}",
      "",
    ].join("\n"),
  });

  const scan = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: path.join(ws, "src/lib.rs"),
    targetDefLine0: 7,
    targetSymbol: "target",
    mode: "callers",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 1,
  });

  const hitFiles = scan.candidates.map((c) => path.relative(ws, c.file).split(path.sep).join("/"));
  await t.test("submodule of #![cfg(feature)] file", () => {
    assert.ok(hitFiles.includes("src/gated_inner_attr/nested_child.rs"), `got ${JSON.stringify(hitFiles)}`);
  });
  await t.test("submodule of inline #[cfg(feature)] mod block", () => {
    assert.ok(hitFiles.includes("src/inline_outer/inline_child.rs"), `got ${JSON.stringify(hitFiles)}`);
  });
});

// ===========================================================================
// P1-F4: Unbounded inactiveCfgCandidates blows past --budget / maxWindowBytes
//        and the 10 KB shell cap on refs, callers --usages, and pack.
// ===========================================================================

test("P1-F4: scanInactiveRustFeatureCandidates & packWithExtractor enforce shell-safe / --budget ceilings on inactiveCfgCandidates", async (t) => {
  const ws = mkTmp("c88adv-f4-");
  const manyCalls = [];
  for (let i = 0; i < 160; i++) {
    manyCalls.push(`    let _v${i} = target(${i}, "padding_identifier_segment_to_simulate_real_rust_call_site_${i}");`);
  }
  const libRs = [
    "pub fn target(n: usize, label: &str) -> usize { n + label.len() }",
    "",
    '#[cfg(feature = "feat_plant")]',
    "pub fn massive_planted_caller() {",
    ...manyCalls,
    "}",
    "",
  ].join("\n");

  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "f4"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = []\nfeat_plant = []\n',
    "src/lib.rs": libRs,
  });

  const libFile = path.join(ws, "src/lib.rs");

  await t.test("scanInactiveRustFeatureCandidates respects maxWindowBytes=1024", () => {
    const scan = mod.scanInactiveRustFeatureCandidates({
      workspaceRoot: ws,
      projectRoot: ws,
      targetFile: libFile,
      targetDefLine0: 0,
      targetSymbol: "target",
      mode: "refs",
      activeSites: new Set(),
      noTests: false,
      includeWindows: true,
      contextLines: 1,
      maxWindowBytes: 1024,
    });
    const renderedBytes = Buffer.byteLength(mod.formatInactiveCfgCandidatesLines(scan.candidates, ws).join("\n"), "utf8");
    assert.ok(
      renderedBytes <= 4096,
      `maxWindowBytes=1024 must bound rendered output (<= 4096 B), got ${renderedBytes} B across ${scan.candidates.length} candidates`,
    );
  });

  await t.test("packWithExtractor accounts for & bounds inactiveCfgCandidates under --budget 400", async () => {
    const libUri = pathToFileURL(libFile).href;
    const fake = makeFakeRustExtractor({
      symbolsByFile: { [libUri]: [fnSym("target", 0)] },
      incomingCalls: [],
    });
    fake.callers = (callersParams) => mod.callersWithExtractor(fake, callersParams);
    const packRes = await mod.packWithExtractor(fake, {
      file: libFile,
      languageId: "rust",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "target" },
      budget: 400,
      maxTypes: 4,
      maxLines: 50,
      maxCallers: 15,
      context: 1,
      withImports: false,
      noShapes: true,
      noReach: true,
      noCallers: false,
      noTests: false,
      usages: false,
    });
    assert.strictEqual(packRes.status, "ok");
    const packCands = packRes.result.callers?.inactiveCfgCandidates ?? [];
    assert.ok(packCands.length > 0, "rig sanity: pack must surface inactive candidates");
    const packInactiveBytes = Buffer.byteLength(
      mod.formatInactiveCfgCandidatesLines(packCands, ws).join("\n"),
      "utf8",
    );
    assert.ok(
      packInactiveBytes <= 4096,
      `pack --budget 400 must bound inactiveCfgCandidates (<= 4096 B), got ${packInactiveBytes} B (${packCands.length} candidates)`,
    );
  });
});

// ===========================================================================
// P1-F5: Carryover P2c-F1 incomplete — skipRustAngleBracketsSafe still
//        swallows across `,` into production array/call elements containing
//        `b > -1`, `b >> 1`, `b > *p`, or `b > { ... }`.
// ===========================================================================

test("P1-F5: Rust #[cfg(test)] array/call element with `<` followed by production element with `> -1`, `>> 1`, `> *p`, or `> { ... }` keeps production lines isTest: false", async (t) => {
  const ws = mkTmp("c88adv-f5-");
  const rsFile = path.join(ws, "src/lib.rs");
  const lines = [
    "pub fn check(a: i32, b: i32, p: &i32, seal_spare: i32) -> [bool; 6] {",
    "    [",
    "        #[cfg(test)]",
    "        a < 10,",
    "        b > -1 && seal_spare > 0,",
    "        #[cfg(test)]",
    "        a < 10,",
    "        b >> 1 == seal_spare,",
    "        #[cfg(test)]",
    "        a < 10,",
    "        b > *p && seal_spare > 0,",
    "        #[cfg(test)]",
    "        a < 10,",
    "        b > { seal_spare },",
    "    ]",
    "}",
  ];
  writeFiles(ws, { "src/lib.rs": lines.join("\n") + "\n" });

  for (const [label, prodLine0] of [
    ["b > -1", 4],
    ["b >> 1", 7],
    ["b > *p", 10],
    ["b > { seal_spare }", 13],
  ]) {
    await t.test(`production line ${prodLine0 + 1} (${label}) stays isTest: false`, () => {
      const isTest = mod.isTestReferenceSite({
        languageId: "rust",
        filePath: rsFile,
        workspaceRoot: ws,
        inWorkspace: true,
        lines,
        line0: prodLine0,
      });
      assert.strictEqual(isTest, false, `${label} falsely marked isTest: true`);
    });
  }
});

// ===========================================================================
// P1-F6: Carryover P2c-F2 incomplete — findCSharpTestMethodSpans still
//        misclassifies C# 11 switch list-pattern arms with var/discard/property
//        designations (`[Fact] var m when pred(m) => ...`) as test methods and
//        swallows every subsequent production switch arm into isTest: true.
// ===========================================================================

// Deferred in Phase 1 Loop 1 Triage (session-v88/scraps.md P1-F6: invalid C# 11 syntax in both repros).
test.skip("P1-F6: C# 11 switch expression list-pattern arms (`[Fact] var m when pred(m) =>`, `[Fact] { Length: 1 } =>`) must NOT mark production arms isTest: true", async (t) => {
  await t.test("var designation + when guard with call parens", () => {
    const csLines = [
      "public class Router {",
      "    private const int Fact = 1;",
      "    public int Route(int[] items, System.Func<int[], bool> pred) => items switch {",
      "        [Fact] var matched when pred(matched) => Target(matched),",
      "        _ => Target(items),",
      "    };",
      "    private int Target(int[] x) => x.Length;",
      "}",
    ];
    const spans = mod.findCSharpTestMethodSpans(csLines, "/ws/Router.cs");
    assert.strictEqual(spans.length, 0, `got false test spans ${JSON.stringify(spans)}`);
  });

  await t.test("property subpattern `[Fact] { Length: 1 } =>`", () => {
    const csLines = [
      "public class Router {",
      "    private const int Fact = 1;",
      "    public int Route(int[] items) => items switch {",
      "        [Fact] { Length: 1 } => Target(items),",
      "        _ => 0,",
      "    };",
      "    private int Target(int[] x) => x.Length;",
      "}",
    ];
    const spans = mod.findCSharpTestMethodSpans(csLines, "/ws/Router.cs");
    assert.strictEqual(spans.length, 0, `got false test spans ${JSON.stringify(spans)}`);
  });
});

// ===========================================================================
// P1-F7: External `#[cfg(all(test, feature = "..."))] mod helper;` candidates
//        are misclassified as `isTest: false` and escape `--no-tests`.
// ===========================================================================

test("P1-F7: external #[cfg(all(test, feature = \"feat_plant\"))] mod helper; marks candidates isTest: true and honors --no-tests", () => {
  const ws = mkTmp("c88adv-f7-");
  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "f7"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = []\nfeat_plant = []\n',
    "src/lib.rs": [
      '#[cfg(all(test, feature = "feat_plant"))]',
      "mod helper;",
      "",
      "pub fn target() -> u64 { 1 }",
      "",
    ].join("\n"),
    "src/helper.rs": [
      "pub fn run_test_helper() -> u64 {",
      "    crate::target()",
      "}",
      "",
    ].join("\n"),
  });

  const scanAll = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: path.join(ws, "src/lib.rs"),
    targetDefLine0: 3,
    targetSymbol: "target",
    mode: "callers",
    activeSites: new Set(),
    noTests: false,
    includeWindows: false,
    contextLines: 1,
  });
  assert.strictEqual(scanAll.candidates.length, 1);
  assert.strictEqual(
    scanAll.candidates[0].isTest,
    true,
    `candidate under #[cfg(all(test, feature = "feat_plant"))] mod helper; must have isTest: true; got ${JSON.stringify(scanAll.candidates[0])}`,
  );

  const scanNoTests = mod.scanInactiveRustFeatureCandidates({
    workspaceRoot: ws,
    projectRoot: ws,
    targetFile: path.join(ws, "src/lib.rs"),
    targetDefLine0: 3,
    targetSymbol: "target",
    mode: "callers",
    activeSites: new Set(),
    noTests: true,
    includeWindows: false,
    contextLines: 1,
  });
  assert.strictEqual(scanNoTests.candidates.length, 0);
  assert.strictEqual(scanNoTests.filteredTestCount, 1);
});

// ===========================================================================
// P1-F8: Rust 2024 `use<'a>` precise capturing traps `inUseStmt = true` and
//        drops tail-expression calls in `callers` mode; `extractCandidateFeatureNames`
//        fails on raw-string feature literals (`feature = r#"feat_plant"#`).
// ===========================================================================

test("P1-F8a: Rust 2024 precise-capturing `impl Trait + use<'a>` must NOT suppress calls inside the function body", () => {
  const ws = mkTmp("c88adv-f8a-");
  const libRs = [
    "pub fn target<'a>(s: &'a str) -> impl Iterator<Item = char> + use<'a> {",
    "    s.chars()",
    "}",
    "",
    '#[cfg(feature = "feat_plant")]',
    "pub fn caller_with_use_capture<'a>(s: &'a str) -> impl Iterator<Item = char> + use<'a> {",
    "    target(s)",
    "}",
    "",
  ].join("\n");

  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "f8a"\nversion = "0.1.0"\nedition = "2024"\n\n[features]\ndefault = []\nfeat_plant = []\n',
    "src/lib.rs": libRs,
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

  assert.ok(
    scan.candidates.some((c) => c.line === 7),
    `tail call target(s) after impl Trait + use<'a> at line 7 must NOT be dropped; got ${JSON.stringify(scan.candidates)}`,
  );
});

test("P1-F8b: extractCandidateFeatureNames extracts raw-string feature names (feature = r#\"...\"#) cleanly", () => {
  const names = mod.extractCandidateFeatureNames([
    {
      file: "/ws/src/lib.rs",
      line: 5,
      featureExpr: 'all(feature = r#"feat_alpha"#, feature = "feat_beta")',
      snippet: "target();",
      isTest: false,
    },
  ]);
  assert.deepStrictEqual(
    names,
    ["feat_alpha", "feat_beta"],
    `raw-string feature literal feat_alpha must be extracted alongside feat_beta; got ${JSON.stringify(names)}`,
  );
});

// ===========================================================================
// P1-F9: bodyCore.ts `auditPureLeadingTrivia` regresses valid Python/TS
//        chained/indexed decorators (`@app.route("/x").get`, `@handlers[0]`,
//        `@dec(1)(2)`), C# verbatim strings (`[Description(@"C:\")]`), and
//        Rust multi-line regular strings (`#[doc = "line1\n] line2"]`).
// ===========================================================================

test("P1-F9: computeSymbolBodySpan preserves Python chained/subscripted decorators, C# verbatim-backslash attributes, and Rust multi-line string attributes", async (t) => {
  await t.test("Python 3.9+ chained & subscripted decorators", () => {
    const pyLines = [
      'def prev(): return 0',
      '@app.route("/items").get',
      '@handlers[0]',
      '@dec(1)(2)',
      'def target():',
      '    return 1',
    ];
    const pySlice = mod.computeSymbolBodySpan(pyLines, {
      symbol: "target",
      defLine: 5,
      rangeStartLine: 5,
      rangeEndLine: 6,
      isCallable: true,
      languageId: "python",
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(pySlice.startLine, 2, `got startLine=${pySlice.startLine}`);
  });

  await t.test("C# attribute with verbatim string ending in backslash @\"C:\\\"", () => {
    const csLines = [
      "public class C {",
      "    public int Prev() => 0;",
      '    [Description(@"C:\\")]',
      "    public int Target() => 1;",
      "}",
    ];
    const csSlice = mod.computeSymbolBodySpan(csLines, {
      symbol: "Target",
      defLine: 4,
      rangeStartLine: 4,
      rangeEndLine: 4,
      isCallable: true,
      languageId: "csharp",
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(csSlice.startLine, 3, `got startLine=${csSlice.startLine}`);
  });

  await t.test("Rust attribute with multi-line standard string containing ']'", () => {
    const rsLines = [
      "pub fn prev() -> u32 { 0 }",
      '#[doc = "first line',
      '] second line"]',
      "pub fn target() -> u32 { 1 }",
    ];
    const rsSlice = mod.computeSymbolBodySpan(rsLines, {
      symbol: "target",
      defLine: 4,
      rangeStartLine: 4,
      rangeEndLine: 4,
      isCallable: true,
      languageId: "rust",
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(rsSlice.startLine, 2, `got startLine=${rsSlice.startLine}`);
  });
});

// ===========================================================================
// P1-F10: Worktree/sibling-repo `--root` path resolution inconsistency:
//         When `cwd` is repoA (which has `src/app.ts`) and `--root repoB` is
//         passed (which ALSO has `src/app.ts`), `verify` and `shape` resolve
//         `repoB/src/app.ts`, whereas `callers` and `refs` silently resolve
//         `repoA/src/app.ts` (the wrong repo!).
// ===========================================================================

test("P1-F10: `c80 callers --root <repoB>` and `c80 refs --root <repoB>` resolve relative paths against --root <repoB> when cwd repoA also has src/app.ts", async (t) => {
  await withIsolatedRuntime("f10", async (sb) => {
    const repoA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c88a-f10-a-")));
    const repoB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c88a-f10-b-")));
    sb.dirs.push(repoA, repoB);
    sb.roots.push(repoA, repoB);
    initGitRepo(repoA);
    initGitRepo(repoB);

    const tsconfig = JSON.stringify({
      compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
      include: ["src/**/*.ts"],
    });

    writeFiles(repoA, {
      "tsconfig.json": tsconfig,
      "src/app.ts": "export function onlyInA(): number { return 1; }\n",
    });
    writeFiles(repoB, {
      "tsconfig.json": tsconfig,
      "src/app.ts": [
        "export function onlyInB(): number { return 2; }",
        "export function useB(): number { return onlyInB(); }",
        "",
      ].join("\n"),
    });
    linkTypeScript(repoA);
    linkTypeScript(repoB);

    await t.test("callers --root <repoB> src/app.ts::onlyInB resolves repoB/src/app.ts", async () => {
      const callersRes = await runC80(
        ["callers", "--root", repoB, "src/app.ts::onlyInB", "--json"],
        { cwd: repoA, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(
        callersRes.status,
        0,
        `expected exit 0 from repoB/src/app.ts; stdout=${callersRes.stdout}`,
      );
      assert.strictEqual(
        fs.realpathSync(callersRes.json.result.file),
        fs.realpathSync(path.join(repoB, "src/app.ts")),
      );
    });

    await t.test("refs --root <repoB> src/app.ts::onlyInB resolves repoB/src/app.ts", async () => {
      const refsRes = await runC80(
        ["refs", "--root", repoB, "src/app.ts::onlyInB", "--json"],
        { cwd: repoA, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(
        refsRes.status,
        0,
        `expected exit 0 from repoB/src/app.ts; stdout=${refsRes.stdout}`,
      );
      assert.strictEqual(
        fs.realpathSync(refsRes.json.result.file),
        fs.realpathSync(path.join(repoB, "src/app.ts")),
      );
    });
  });
});
