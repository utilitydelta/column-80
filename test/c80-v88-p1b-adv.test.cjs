"use strict";

// Phase 1 Adversarial Review (Loop 2) — Empirical RED reproduction suite for
// `session-v88` (`c80` CLI Session 4D — v0.5.0).
//
// Every test and subtest below reproduces an empirically verified defect in the
// Phase 1 Loop 2 implementation using 100% valid stable Rust / TypeScript syntax.
// Run:
//   SKIP_LIVE=1 node --test test/c80-v88-p1b-adv.test.cjs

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
  "c80-v88-p1b-adv",
  [
    'export { parseCargoTomlFeatures, discoverCargoOptionalFeatures, findRustInactiveCfgSpans, scanInactiveRustFeatureCandidates } from "../src/cli/rustFeatures";',
    'export { resolveCommandFilePath } from "../src/cli/paths";',
    'export { callersWithExtractor, isTestReferenceSite } from "../src/cli/callersCore";',
    'export { refsWithExtractor } from "../src/cli/refsCore";',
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c88b-${tag}-r-`)));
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

function sym(name, kind, line0, col0 = 7) {
  return {
    name,
    kind,
    range: { start: { line: line0, character: 0 }, end: { line: line0 + 1, character: 1 } },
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
// P1b-F1: Nested `#[cfg(feature = "...")]` inside an outer `#[cfg(feature)]`
//         `let` / `const` / `static` struct literal or block initializer
//         clobbers the scalar awaiting state in `findRustInactiveCfgSpans`,
//         silently dropping subsequent calls/refs and returning provenZero: true.
// ===========================================================================

test("P1b-F1: nested #[cfg(feature)] inside #[cfg(feature)] let/const struct literal or block preserves outer inactive span", async (t) => {
  const ws = mkTmp("c88p1b-f1-");
  const libRs = [
    "pub struct Config {",
    '    #[cfg(feature = "feat_b")]',
    "    pub extra: u64,",
    "    pub value: u64,",
    "}",
    "",
    "pub fn target(v: u64) -> u64 { v + 1 }",
    "pub fn side_effect() {}",
    "",
    "pub fn nested_struct_init() -> u64 {",
    '    #[cfg(feature = "feat_a")]',
    "    let cfg = Config {",
    '        #[cfg(feature = "feat_b")]',
    "        extra: 1,",
    "        value: target(10),",
    "    };",
    '    #[cfg(feature = "feat_a")]',
    "    return cfg.value;",
    "    0",
    "}",
    "",
    "pub fn nested_block_init() -> u64 {",
    '    #[cfg(feature = "feat_a")]',
    "    let v = {",
    '        #[cfg(feature = "feat_b")]',
    "        side_effect();",
    "        target(20)",
    "    };",
    '    #[cfg(feature = "feat_a")]',
    "    return v;",
    "    0",
    "}",
    "",
  ].join("\n");

  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "p1bf1"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = []\nfeat_a = []\nfeat_b = []\n',
    "src/lib.rs": libRs,
  });

  const libFile = path.join(ws, "src/lib.rs");
  const libUri = pathToFileURL(libFile).href;
  const fake = makeFakeRustExtractor({
    symbolsByFile: { [libUri]: [sym("target", 12, 6)] },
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
  await t.test("captures value: target(10) after inner #[cfg(feature = \"feat_b\")] struct field", () => {
    assert.ok(lines.includes(15), `missed line 15; got ${JSON.stringify(lines)}`);
  });
  await t.test("captures target(20) after inner #[cfg(feature = \"feat_b\")] statement in let block", () => {
    assert.ok(lines.includes(27), `missed line 27; got ${JSON.stringify(lines)}`);
  });
});

// ===========================================================================
// P1b-F2: `findRustInactiveCfgSpans` drops inactive calls & refs in
//         `return if ... else ...`, `return if let StructPat = ...`,
//         leading qualified paths `<Target as Runner>::run()`,
//         `unsafe { ... }.call(target())`, `return { 1 } + target()`,
//         and match arms with struct-literal guards `Msg::Write { seq } if Check { val: seq }.ok() =>`.
// ===========================================================================

test("P1b-F2: findRustInactiveCfgSpans captures expression-position if/if-let/else, leading <T as Trait>::path, chained unsafe blocks, block binary ops, and struct-literal match guards", async (t) => {
  const ws = mkTmp("c88p1b-f2-");
  const libRs = [
    "pub enum Msg {",
    "    Write { seq: u64 },",
    "    Noop,",
    "}",
    "pub struct Check { pub val: u64 }",
    "impl Check { pub fn ok(&self) -> bool { self.val > 0 } }",
    "pub struct Ctx;",
    "impl Ctx { pub fn call(&self, v: u64) -> u64 { v } }",
    "pub trait Runner { fn run(); }",
    "pub struct Target;",
    "impl Runner for Target { fn run() {} }",
    "",
    "pub fn target(v: u64) -> u64 { v + 1 }",
    "pub fn get_ctx() -> Ctx { Ctx }",
    "",
    "pub fn return_if_else(cond: bool) -> u64 {",
    '    #[cfg(feature = "feat_a")]',
    "    return if cond {",
    "        1",
    "    } else {",
    "        target(2)",
    "    };",
    "    let _ = cond;",
    "    0",
    "}",
    "",
    "pub fn return_if_let_else(msg: Msg) -> u64 {",
    '    #[cfg(feature = "feat_a")]',
    "    return if let Msg::Write { seq } = msg {",
    "        target(seq)",
    "    } else {",
    "        target(0)",
    "    };",
    "    let _ = msg;",
    "    0",
    "}",
    "",
    "pub fn qualified_path_stmt() {",
    '    #[cfg(feature = "feat_a")]',
    "    <Target as Runner>::run();",
    "}",
    "",
    "pub fn block_binop_and_unsafe_chain() -> u64 {",
    '    #[cfg(feature = "feat_a")]',
    "    unsafe { get_ctx() }.call(target(40));",
    '    #[cfg(feature = "feat_a")]',
    "    return { 1 } + target(30);",
    "    0",
    "}",
    "",
    "pub fn match_struct_guard(msg: Msg) -> u64 {",
    "    match msg {",
    '        #[cfg(feature = "feat_a")]',
    "        Msg::Write { seq } if Check { val: seq }.ok() => {",
    "            target(seq)",
    "        }",
    "        _ => 0,",
    "    }",
    "}",
    "",
  ].join("\n");

  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "p1bf2"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = []\nfeat_a = []\n',
    "src/lib.rs": libRs,
  });

  const libFile = path.join(ws, "src/lib.rs");
  const libUri = pathToFileURL(libFile).href;
  const fake = makeFakeRustExtractor({
    symbolsByFile: {
      [libUri]: [sym("Target", 23, 9, 11), sym("target", 12, 12, 7)],
    },
    incomingCalls: [],
    refs: [],
  });

  const callersOut = await mod.callersWithExtractor(fake, {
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
  assert.strictEqual(callersOut.status, "ok");
  const callLines = (callersOut.result.inactiveCfgCandidates ?? []).map((c) => c.line);

  await t.test("return if cond { 1 } else { target(2) }; captures else branch", () => {
    assert.ok(callLines.includes(21), `missed line 21; got ${JSON.stringify(callLines)}`);
  });
  await t.test("return if let Msg::Write { seq } = msg { target(seq) } else { target(0) }; captures both arms", () => {
    assert.ok(callLines.includes(30), `missed line 30; got ${JSON.stringify(callLines)}`);
    assert.ok(callLines.includes(32), `missed line 32; got ${JSON.stringify(callLines)}`);
  });
  await t.test("unsafe { get_ctx() }.call(target(40)); captures chained method call after unsafe block", () => {
    assert.ok(callLines.includes(45), `missed line 45; got ${JSON.stringify(callLines)}`);
  });
  await t.test("return { 1 } + target(30); captures RHS after block binary operator", () => {
    assert.ok(callLines.includes(47), `missed line 47; got ${JSON.stringify(callLines)}`);
  });
  await t.test("match arm Msg::Write { seq } if Check { val: seq }.ok() => { target(seq) } captures arm body", () => {
    assert.ok(callLines.includes(55), `missed line 55; got ${JSON.stringify(callLines)}`);
  });

  const refsOut = await mod.refsWithExtractor(fake, {
    file: libFile,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Target" },
    noTests: false,
    context: 1,
    maxRefs: 25,
    budget: 2000,
  });
  assert.strictEqual(refsOut.status, "ok");
  const refLines = (refsOut.result.inactiveCfgCandidates ?? []).map((c) => c.line);

  await t.test("c80 refs on Target captures leading qualified path <Target as Runner>::run()", () => {
    assert.strictEqual(refsOut.result.provenZero, false, "provenZero must be false");
    assert.ok(refLines.includes(40), `missed <Target as Runner>::run() at line 40; got ${JSON.stringify(refLines)}`);
  });
});

// ===========================================================================
// P1b-F3: Cargo optional-feature discovery & single-crate default-active
//         `#[cfg(not(feature = "..."))]` gaps:
//   3a) `optional = true` dependencies in `[dependencies]` / `[dependencies.<name>]`
//       define implicit Cargo features (unless suppressed by `dep:<name>` in `[features]`),
//       and `default = ["dep_d/extra"]` activates implicit optional dep `dep_d`.
//   3b) Single-crate `default = ["std"]` / `std = []` repos with `#[cfg(not(feature = "std"))]`
//       short-circuit on `cargo.inactiveFeatures.length === 0` and return false `provenZero: true`.
// ===========================================================================

test("P1b-F3a: parseCargoTomlFeatures & callersWithExtractor recognize Cargo implicit optional=true dependency features", async (t) => {
  const noFeaturesTableToml = [
    "[package]",
    'name = "opt_only"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
    "[dependencies]",
    'serde = { version = "1.0", optional = true }',
    "",
  ].join("\n");

  const mixedToml = [
    "[package]",
    'name = "opt_mixed"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
    "[dependencies]",
    'dep_a = { version = "1.0", optional = true }',
    'dep_b = { version = "1.0", optional = true }',
    'dep_d = { version = "1.0", optional = true }',
    "",
    "[dependencies.dep_c]",
    'version = "1.0"',
    "optional = true",
    "",
    "[features]",
    'default = ["dep_d/extra"]',
    'with_b = ["dep:dep_b"]',
    "",
  ].join("\n");

  await t.test("optional=true dep without [features] section produces inactive feature 'serde'", () => {
    const parsed = mod.parseCargoTomlFeatures(noFeaturesTableToml);
    assert.ok(parsed.declared.includes("serde"), `expected 'serde' in declared; got ${JSON.stringify(parsed)}`);
    assert.ok(parsed.inactive.includes("serde"), `expected 'serde' in inactive; got ${JSON.stringify(parsed)}`);
  });

  await t.test("mixed inline/table optional deps honor dep: suppression and default dep/feat activation", () => {
    const parsed = mod.parseCargoTomlFeatures(mixedToml);
    assert.deepStrictEqual(parsed.declared, ["dep_a", "dep_c", "dep_d", "with_b"]);
    assert.deepStrictEqual(parsed.active, ["dep_d"]);
    assert.deepStrictEqual(parsed.inactive, ["dep_a", "dep_c", "with_b"]);
  });

  await t.test("callersWithExtractor detects #[cfg(feature = \"serde\")] on optional=true crate and refuses provenZero: true", async () => {
    const ws = mkTmp("c88p1b-f3a-");
    const libRs = [
      "pub fn target() -> u64 { 1 }",
      "",
      '#[cfg(feature = "serde")]',
      "pub fn serialize_target() -> u64 {",
      "    target()",
      "}",
      "",
    ].join("\n");
    writeFiles(ws, {
      "Cargo.toml": noFeaturesTableToml,
      "src/lib.rs": libRs,
    });
    const libFile = path.join(ws, "src/lib.rs");
    const libUri = pathToFileURL(libFile).href;
    const fake = makeFakeRustExtractor({
      symbolsByFile: { [libUri]: [sym("target", 12, 0)] },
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
    assert.strictEqual(outcome.result.provenZero, false, "must not falsely claim provenZero: true");
    const lines = (outcome.result.inactiveCfgCandidates ?? []).map((c) => c.line);
    assert.ok(lines.includes(5), `expected inactive candidate at line 5; got ${JSON.stringify(outcome.result.inactiveCfgCandidates)}`);
  });
});

test("P1b-F3b: single-crate workspace with default = [\"std\"] still detects #[cfg(not(feature = \"std\"))] fallback and refuses provenZero: true", async () => {
  const ws = mkTmp("c88p1b-f3b-");
  const libRs = [
    "pub fn target() -> u64 { 1 }",
    "",
    '#[cfg(not(feature = "std"))]',
    "pub fn no_std_fallback() -> u64 {",
    "    target()",
    "}",
    "",
  ].join("\n");
  writeFiles(ws, {
    "Cargo.toml": '[package]\nname = "solo_nostd"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = ["std"]\nstd = []\n',
    "src/lib.rs": libRs,
  });

  const libFile = path.join(ws, "src/lib.rs");
  const libUri = pathToFileURL(libFile).href;
  const fake = makeFakeRustExtractor({
    symbolsByFile: { [libUri]: [sym("target", 12, 0)] },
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
    '#[cfg(not(feature = "std"))] in single-crate default=["std"] workspace MUST prevent provenZero: true',
  );
  const lines = (outcome.result.inactiveCfgCandidates ?? []).map((c) => c.line);
  assert.ok(lines.includes(5), `expected inactive candidate at line 5; got ${JSON.stringify(outcome.result.inactiveCfgCandidates)}`);
});

// ===========================================================================
// P1b-F4: `resolveCommandFilePath` silently falls back to an unrelated `cwd`
//         file when `--root <repoB>` is explicitly passed and the relative
//         file does NOT exist in `repoB` (only in `repoA`), leaking `repoA`
//         code across all 7 workspace commands while reporting `workspaceRoot: repoB`.
// ===========================================================================

test("P1b-F4: --root <repoB> must NOT silently fall back to an unrelated cwd (repoA) file when missing in repoB", async (t) => {
  await withIsolatedRuntime("f4", async (sb) => {
    const repoA = mkTmp("c88p1b-f4-a-");
    const repoB = mkTmp("c88p1b-f4-b-");
    sb.dirs.push(repoA, repoB);
    sb.roots.push(repoB, repoA);

    writeFiles(repoA, {
      "tsconfig.json": '{"compilerOptions":{"target":"ES2022","module":"CommonJS","strict":true}}\n',
      "src/onlyInA.ts": [
        "export interface OnlyTypeA { a: number; }",
        "export function onlyInA(): number { return 42; }",
        "",
      ].join("\n"),
    });
    writeFiles(repoB, {
      "tsconfig.json": '{"compilerOptions":{"target":"ES2022","module":"CommonJS","strict":true}}\n',
      "src/onlyInB.ts": "export function onlyInB(): number { return 99; }\n",
    });
    initGitRepo(repoA);
    initGitRepo(repoB);
    linkTypeScript(repoA);
    linkTypeScript(repoB);

    await t.test("resolveCommandFilePath resolves missing relative file against --root repoB, never unrelated cwd repoA", () => {
      assert.strictEqual(
        mod.resolveCommandFilePath("src/onlyInA.ts", repoA, repoB),
        path.join(repoB, "src/onlyInA.ts"),
      );
    });

    for (const [label, args] of [
      ["body", ["body", "--root", repoB, "src/onlyInA.ts::onlyInA", "--json"]],
      ["outline", ["outline", "--root", repoB, "src/onlyInA.ts", "--json"]],
      ["callers", ["callers", "--root", repoB, "src/onlyInA.ts::onlyInA", "--json"]],
      ["refs", ["refs", "--root", repoB, "src/onlyInA.ts::onlyInA", "--json"]],
      ["pack", ["pack", "--root", repoB, "src/onlyInA.ts::onlyInA", "--json"]],
      ["verify", ["verify", "--root", repoB, "src/onlyInA.ts", "--json"]],
      ["shape --file", ["shape", "OnlyTypeA", "--root", repoB, "--file", "src/onlyInA.ts", "--json"]],
    ]) {
      await t.test(`c80 ${label} --root <repoB> on src/onlyInA.ts (absent from repoB) refuses with not-found`, async () => {
        const res = await runC80(args, { cwd: repoA, runtimeDir: sb.runtimeDir });
        assert.strictEqual(
          res.status,
          2,
          `${label}: expected exit 2 not-found, got exit=${res.status}, stdout=${res.stdout}`,
        );
        assert.strictEqual(res.json?.ok, false);
        assert.strictEqual(res.json?.error?.code, "not-found");
      });
    }
  });
});

// ===========================================================================
// P1b-F5: `skipRustAngleBracketsSafe` still swallows across `,` in valid
//         stable Rust struct literals when `<` follows `)` (or an identifier)
//         and the next production field contains `> ::path` or `> <Type>::...`,
//         marking production lines `isTest: true` and bleeding inactive spans
//         into active sibling fields.
// ===========================================================================

test("P1b-F5: skipRustAngleBracketsSafe does not swallow `,` into production struct-literal fields containing `> ::path` or `> <Type>::...`", async (t) => {
  const ws = mkTmp("c88p1b-f5-");
  const testLines = [
    "pub struct Flags {",
    "    #[cfg(test)]",
    "    pub t1: bool,",
    "    pub p1: bool,",
    "    #[cfg(test)]",
    "    pub t2: bool,",
    "    pub p2: bool,",
    "}",
    "",
    "pub fn build(a: i32, b: i32, seal_spare: i32) -> Flags {",
    "    Flags {",
    "        #[cfg(test)]",
    "        t1: (a + 1) < 10,",
    "        p1: b > ::core::primitive::i32::MIN && seal_spare > 0,",
    "        #[cfg(test)]",
    "        t2: a < 10,",
    "        p2: b > <i32>::MIN && seal_spare > 0,",
    "    }",
    "}",
  ];
  const rsFile = path.join(ws, "src/lib.rs");
  writeFiles(ws, { "src/lib.rs": testLines.join("\n") + "\n" });

  await t.test("production field p1 (`b > ::core::primitive::i32::MIN`) after `#[cfg(test)] t1: (a + 1) < 10,` stays isTest: false", () => {
    const isTest = mod.isTestReferenceSite({
      languageId: "rust",
      filePath: rsFile,
      workspaceRoot: ws,
      inWorkspace: true,
      lines: testLines,
      line0: 13,
    });
    assert.strictEqual(isTest, false, "p1 falsely marked isTest: true");
  });

  await t.test("production field p2 (`b > <i32>::MIN`) after `#[cfg(test)] t2: a < 10,` stays isTest: false", () => {
    const isTest = mod.isTestReferenceSite({
      languageId: "rust",
      filePath: rsFile,
      workspaceRoot: ws,
      inWorkspace: true,
      lines: testLines,
      line0: 16,
    });
    assert.strictEqual(isTest, false, "p2 falsely marked isTest: true");
  });

  await t.test("findRustInactiveCfgSpans does NOT bleed #[cfg(feature = \"feat_a\")] fields across `,` into active sibling fields p1/p2", () => {
    const inactiveLines = testLines.map((l) => l.replace("#[cfg(test)]", '#[cfg(feature = "feat_a")]'));
    const spans = mod.findRustInactiveCfgSpans(inactiveLines, new Set(), new Set(["feat_a"]));
    assert.strictEqual(
      spans.some((s) => 13 >= s.startLine0 && 13 <= s.endLine0),
      false,
      `active line 14 (p1) bled into inactive span: ${JSON.stringify(spans)}`,
    );
    assert.strictEqual(
      spans.some((s) => 16 >= s.startLine0 && 16 <= s.endLine0),
      false,
      `active line 17 (p2) bled into inactive span: ${JSON.stringify(spans)}`,
    );
  });
});
