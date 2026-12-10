"use strict";

// Adversarial Review (Loop 2) failing reproduction tests for session-v87 Phase 2 (`c80 refs`).
// Every test in this file reproduces an empirically verified defect (P2b-F1..P2b-F5)
// in the Loop 2 Phase 2 implementation and MUST fail RED against the unfixed tree.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p2b-adv.test.cjs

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
const PATH_WITH_BIN = process.env.PATH ? `${NODE_BIN}${path.delimiter}${process.env.PATH}` : NODE_BIN;

const { mod, cleanup } = bundleCore(
  "c80-v87-p2b-adv",
  [
    'export { anchorIdentifierColumn, extractDeclaredIdentifierOnLine, narrowAnySymbolCursor, resolveAnySymbolTarget } from "../src/cli/addressing";',
    'export { findCSharpTestMethodSpans, isTestReferenceSite } from "../src/cli/callersCore";',
    'export { refsWithExtractor } from "../src/cli/refsCore";',
    "",
  ].join("\n"),
);

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function makeTmpDir(prefix) {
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
  const res = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
}

function hasBinary(name) {
  const dirs = String(PATH_WITH_BIN || "").split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, process.platform === "win32" ? `${name}.exe` : name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

function buildCliEnv(runtimeDir, envExtra = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
  };
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: buildCliEnv(runtimeDir, envExtra),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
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
      resolve({ status, signal, stdout, stderr, json });
    });
  });
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);
  try {
    const st = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
      timeoutMs: 10000,
    });
    if (st.json?.result?.pid) trackedPids.add(st.json.result.pid);
  } catch {
    // ignore
  }
  try {
    await runC80(["stop", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
      timeoutMs: 10000,
    });
  } catch {
    // ignore
  }
  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withIsolatedWorkspace(tag, fn) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c87p2b-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c87p2b-${tag}-w-`)));
  initGitRepo(ws);
  const sb = { runtimeDir, ws, envExtra: {} };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await cleanupSandbox(sb);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  cleanup();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ===========================================================================
// P2b-F1: `resolveMapSourceToCanonical` in `src/cli/tsWorker.ts` fails on
//         `file://` `sourceRoot` in `.d.ts.map`, silently dropping cross-project
//         TS references and falsely claiming `provenZero: true`.
// ===========================================================================

test("P2b-F1 [CLI E2E multi-tsconfig TS]: declarationMap with file:// sourceRoot must resolve cross-project refs and NEVER lie provenZero: true", async () => {
  await withIsolatedWorkspace("tssr", async (sb) => {
    linkTypeScript(sb.ws);
    const coreSrcUrl = `${pathToFileURL(path.join(sb.ws, "packages", "core", "src")).href}/`;
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./packages/core" }, { path: "./packages/app" }],
      }),
      "packages/core/tsconfig.json": JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          declarationMap: true,
          sourceMap: true,
          sourceRoot: coreSrcUrl,
          outDir: "./dist",
          rootDir: "./src",
          module: "CommonJS",
          target: "ES2020",
        },
        include: ["src"],
      }),
      "packages/app/tsconfig.json": JSON.stringify({
        compilerOptions: {
          outDir: "./dist",
          rootDir: "./src",
          module: "CommonJS",
          target: "ES2020",
        },
        include: ["src"],
      }),
      "packages/core/src/types.ts": [
        "export interface Options {",
        "  readonly timeoutMs: number;",
        "}",
        'export type Mode = "fast" | "slow";',
        "",
      ].join("\n"),
      "packages/app/src/main.ts": [
        'import type { Options, Mode } from "../../core/dist/types";',
        "export function run(o: Options, m: Mode): number {",
        '  return m === "fast" ? o.timeoutMs + 1 : o.timeoutMs;',
        "}",
        "",
      ].join("\n"),
    });

    const tsc = spawnSync(path.join(NODE_BIN, "tsc"), ["-b", "packages/core"], {
      cwd: sb.ws,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(tsc.status, 0, `tsc -b packages/core failed: ${tsc.stdout}\n${tsc.stderr}`);

    const propRes = await runC80(["refs", "packages/core/src/types.ts::Options::timeoutMs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(propRes.status, 0, `Options::timeoutMs failed: ${propRes.stderr}`);
    assert.strictEqual(
      propRes.json.result.provenZero,
      false,
      `Options::timeoutMs is used in packages/app/src/main.ts and must NEVER lie provenZero: true (got ${JSON.stringify(propRes.json.result)})`,
    );
    const propFiles = propRes.json.result.refs.map((r) => path.relative(sb.ws, r.file).split(path.sep).join("/"));
    assert.ok(
      propFiles.includes("packages/app/src/main.ts"),
      `expected cross-project refs in packages/app/src/main.ts with file:// sourceRoot, got ${JSON.stringify(propFiles)}`,
    );

    const modeRes = await runC80(["refs", "packages/core/src/types.ts::Mode", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(modeRes.status, 0, `Mode failed: ${modeRes.stderr}`);
    assert.strictEqual(
      modeRes.json.result.provenZero,
      false,
      `Mode is used in packages/app/src/main.ts and must NEVER lie provenZero: true (got ${JSON.stringify(modeRes.json.result)})`,
    );
    const modeFiles = modeRes.json.result.refs.map((r) => path.relative(sb.ws, r.file).split(path.sep).join("/"));
    assert.ok(
      modeFiles.includes("packages/app/src/main.ts"),
      `expected cross-project ref in packages/app/src/main.ts for Mode, got ${JSON.stringify(modeFiles)}`,
    );
  });
});

// ===========================================================================
// P2b-F2: Unanchored keyword regexes in `extractDeclaredIdentifierOnLine` and
//         `buildIdentAnchorRegexes` / `anchorIdentifierColumn` match inside
//         Rust `&'static T` / `*const T`, Go `func(...) Ret`, TS `<const T>` /
//         RHS `function`, non-nested TS `<...>` generics, and Python `==`.
// ===========================================================================

test("P2b-F2a [addressing]: extractDeclaredIdentifierOnLine must not be hijacked by Rust &'static/*const, Go func(...) Ret, TS <const T>/nested generics/RHS fn, or Python ==", () => {
  const cases = [
    { label: "Rust &'static str struct field", lang: "rust", line: "    pub data: &'static str,", name: "data", col: 8 },
    { label: "Rust pub(super) &'static mut field", lang: "rust", line: "    pub(super) data: &'static mut Foo,", name: "data", col: 15 },
    { label: "Rust *const raw pointer field", lang: "rust", line: "    pub ptr: *const Node,", name: "ptr", col: 8 },
    { label: "Rust pub(crate) *const field", lang: "rust", line: "    pub(crate) ptr: *const ShardCore,", name: "ptr", col: 15 },
    { label: "Rust enum variant with &'static str", lang: "rust", line: "    Text(&'static str),", name: "Text", col: 4 },
    { label: "Rust enum variant with *const u8", lang: "rust", line: "    Raw(*const u8),", name: "Raw", col: 4 },
    { label: "Rust raw ident field with &'static str", lang: "rust", line: "    pub r#type: &'static str,", name: "type", col: 10 },
    { label: "Go func(...) Ret struct field", lang: "go", line: "\tOnRequest func(ctx context.Context) error", name: "OnRequest", col: 1 },
    { label: "Go func() Item struct field", lang: "go", line: "\tMakeItem func() Item", name: "MakeItem", col: 1 },
    { label: "Go map[string]func() Handler field", lang: "go", line: "\tHandlers map[string]func() Handler", name: "Handlers", col: 1 },
    { label: "Go interface method with func param", lang: "go", line: "\tApply(fn func(int) error) Result", name: "Apply", col: 1 },
    { label: "Go var-block func literal", lang: "go", line: "\tDefaultHook = func(x int) error { return nil }", name: "DefaultHook", col: 1 },
    { label: "TS const type parameter method", lang: "typescript", line: "  build<const T>(value: T): T {", name: "build", col: 2 },
    { label: "TS field initialized with named function expr", lang: "typescript", line: "  readonly factory = function create() { return 1; };", name: "factory", col: 11 },
    { label: "TS method with nested generic constraint", lang: "typescript", line: "  load<T extends Map<string, number>>(id: string): T {", name: "load", col: 2 },
    { label: "TS method with arrow default type param", lang: "typescript", line: "  load<T = () => void>(id: string): T {", name: "load", col: 2 },
  ];
  for (const c of cases) {
    const got = mod.extractDeclaredIdentifierOnLine(c.line, c.lang);
    assert.deepStrictEqual(got, { name: c.name, column: c.col }, c.label);
  }

  assert.strictEqual(
    mod.extractDeclaredIdentifierOnLine("    x == 1", "python"),
    undefined,
    "Python equality expression `x == 1` must not be extracted as a declaration",
  );
});

test("P2b-F2b [addressing + refsCore]: anchorIdentifierColumn & :line fallback must land on field name, not Rust &'static/*const or Go func() return type", async () => {
  const anchorCases = [
    { label: "Rust field named Node with *const Node type", lang: "rust", line: "    pub Node: *const Node,", name: "Node", want: 8 },
    { label: "Rust field named Header with &'static Header type", lang: "rust", line: "    pub Header: &'static Header,", name: "Header", want: 8 },
    { label: "Go field named Item with func() Item type", lang: "go", line: "\tItem func() Item", name: "Item", want: 1 },
    { label: "Go field named Handler with func(h Handler) Handler type", lang: "go", line: "\tHandler func(h Handler) Handler", name: "Handler", want: 1 },
  ];
  for (const c of anchorCases) {
    const got = mod.anchorIdentifierColumn(c.line, c.name, c.lang);
    assert.strictEqual(
      got,
      c.want,
      `${c.label}: expected col ${c.want} (${JSON.stringify(c.line.slice(c.want))}), got col ${got} (${JSON.stringify(got !== undefined ? c.line.slice(got) : undefined)})`,
    );
  }

  // End-to-end refsWithExtractor :line fallback proof on a Rust `&'static str` field
  const ws = makeTmpDir("c87p2b-rsline-");
  writeFiles(ws, {
    "src/lib.rs": ["pub struct Buffer {", "    pub data: &'static str,", "}", ""].join("\n"),
  });
  const file = path.join(ws, "src/lib.rs");
  const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  let seenCursor = null;
  const ex = {
    documentSymbols: async () => [
      { name: "Buffer", kind: 23, range: mkR(0, 0, 2, 1), selectionRange: mkR(0, 11, 0, 17), children: [] },
    ],
    references: async (cursor) => {
      seenCursor = cursor;
      return [];
    },
  };
  const out = await mod.refsWithExtractor(ex, {
    file,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "line", line: 2 },
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.symbol, "Buffer::data", `expected Buffer::data, got ${out.result.symbol}`);
  assert.strictEqual(seenCursor.character, 8, `expected cursor at 'data' col 8, got col ${seenCursor.character}`);
});

// ===========================================================================
// P2b-F3: C# `findCSharpTestMethodSpans` / `isCSharpTestAttributeBlock`
//         falsely classifies production dictionary index initializers
//         (`[Test] = new Order { ... }`, `[Fact] = () => ...`) AND C# 11
//         generic attributes (`[Mapper<Source, Fact, Target>]`) as TESTS and
//         drops production references under `--no-tests`!
// ===========================================================================

test("P2b-F3 [callersCore + refsCore C#]: production C# dictionary initializers [Test]=/{...} / [Fact]=()=> and C# 11 generic attributes [Mapper<Source, Fact, Target>] must NEVER be dropped by --no-tests", async () => {
  const ws = makeTmpDir("c87p2b-csprod-");
  const prodCs = [
    "namespace Demo;", // 0
    "public class Order { public decimal Total { get; set; } }", // 1
    "public class BillingService", // 2
    "{", // 3
    '    private const string Test = "test";', // 4
    '    private const string Fact = "fact";', // 5
    "    public Dictionary<string, Order> BuildMap(Order order)", // 6
    "    {", // 7
    "        return new Dictionary<string, Order>", // 8
    "        {", // 9
    "            [Test] = new Order", // 10
    "            {", // 11
    "                Total = order.Total,", // 12 -> PROD!
    "            },", // 13
    "        };", // 14
    "    }", // 15
    "    public Dictionary<string, Func<decimal>> BuildHandlers(Order order)", // 16
    "    {", // 17
    "        return new Dictionary<string, Func<decimal>>", // 18
    "        {", // 19
    "            [Fact] = () => order.Total,", // 20 -> PROD!
    "        };", // 21
    "    }", // 22
    "    [Mapper<Source, Fact, Target>]", // 23
    "    public decimal Compute(Order order)", // 24
    "    {", // 25
    "        return order.Total;", // 26 -> PROD!
    "    }", // 27
    "}", // 28
    "",
  ].join("\n");
  writeFiles(ws, { "BillingService.cs": prodCs });
  const file = path.join(ws, "BillingService.cs");
  const lines = prodCs.split("\n");

  assert.strictEqual(
    mod.isTestReferenceSite({ languageId: "csharp", filePath: file, workspaceRoot: ws, inWorkspace: true, lines, line0: 12 }),
    false,
    "production reference inside dictionary initializer `[Test] = new Order { Total = order.Total }` must NOT classify as test",
  );
  assert.strictEqual(
    mod.isTestReferenceSite({ languageId: "csharp", filePath: file, workspaceRoot: ws, inWorkspace: true, lines, line0: 20 }),
    false,
    "production reference inside dictionary initializer `[Fact] = () => order.Total` must NOT classify as test",
  );
  assert.strictEqual(
    mod.isTestReferenceSite({ languageId: "csharp", filePath: file, workspaceRoot: ws, inWorkspace: true, lines, line0: 26 }),
    false,
    "production method decorated with C# 11 generic attribute `[Mapper<Source, Fact, Target>]` must NOT classify as test",
  );

  const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const ex = {
    documentSymbols: async () => [
      {
        name: "Order",
        kind: 5,
        range: mkR(1, 0, 1, 57),
        selectionRange: mkR(1, 13, 1, 18),
        children: [{ name: "Total", kind: 7, range: mkR(1, 21, 1, 55), selectionRange: mkR(1, 36, 1, 41), children: [] }],
      },
    ],
    references: async () => [
      { uri: pathToFileURL(file).href, line: 12, character: 30, endLine: 12, endCharacter: 35 },
      { uri: pathToFileURL(file).href, line: 20, character: 33, endLine: 20, endCharacter: 38 },
      { uri: pathToFileURL(file).href, line: 26, character: 21, endLine: 26, endCharacter: 26 },
    ],
  };

  const out = await mod.refsWithExtractor(ex, {
    file,
    languageId: "csharp",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Order.Total" },
    noTests: true,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.totalWorkspaceRefs,
    3,
    `all 3 production C# references must survive --no-tests; got totalWorkspaceRefs=${out.result.totalWorkspaceRefs}, filteredTestCount=${out.result.filteredTestCount}`,
  );
  assert.strictEqual(out.result.filteredTestCount, undefined);
});

// ===========================================================================
// P2b-F4: Rust `scanRustTestSpans` / `isRustCfgTestAttr` misclassifies
//         `#[cfg(test)]` struct fields, enum variants, blocks/statements inside
//         production functions, and nested `#[cfg(all(..., all(test, ...)))]`
//         as PRODUCTION — leaking test-only refs through `c80 refs --no-tests`!
// ===========================================================================

test("P2b-F4a [callersCore Rust]: #[cfg(test)] struct fields, enum variants, function-body blocks/statements, and nested cfg(all(..., all(test, ...))) must classify as isTest: true without bleeding into prod", () => {
  const rsLines = [
    "pub struct ShardCore {", // 0
    "    pub prod_a: SealSpare,", // 1 -> prod
    "    #[cfg(test)]", // 2
    "    pub test_hook: SealSpare,", // 3 -> test
    "    pub prod_b: SealSpare,", // 4 -> prod
    "}", // 5
    "pub enum Mode {", // 6
    "    Prod(SealSpare),", // 7 -> prod
    "    #[cfg(test)]", // 8
    "    TestOnly(SealSpare),", // 9 -> test
    "    #[cfg(test)]", // 10
    "    Debug {", // 11
    "        spare: SealSpare,", // 12 -> test
    "    },", // 13
    "    AfterProd(SealSpare),", // 14 -> prod
    "}", // 15
    "pub fn process(s: &ShardCore) {", // 16
    "    #[cfg(test)]", // 17
    "    {", // 18
    "        let _ = s.seal_spare;", // 19 -> test
    "    }", // 20
    "    #[cfg(test)]", // 21
    "    log_for_test(s.seal_spare);", // 22 -> test
    "    let _ = s.seal_spare;", // 23 -> prod
    "}", // 24
    "#[cfg(all(unix, all(test, not(miri))))]", // 25
    "fn nested_all_test() {", // 26
    "    let _ = MAX_ITEMS;", // 27 -> test
    "}", // 28
    "pub fn prod_end() { let _ = MAX_ITEMS; }", // 29 -> prod
  ];
  const check = (line0, want, label) => {
    const got = mod.isTestReferenceSite({
      languageId: "rust",
      filePath: "/ws/src/lib.rs",
      workspaceRoot: "/ws",
      inWorkspace: true,
      lines: rsLines,
      line0,
    });
    assert.strictEqual(got, want, `${label} (line0=${line0}): expected isTest=${want}, got ${got}`);
  };
  check(1, false, "prod struct field before cfg(test) field");
  check(3, true, "#[cfg(test)] struct field");
  check(4, false, "prod struct field after cfg(test) field");
  check(7, false, "prod enum variant before cfg(test) variant");
  check(9, true, "#[cfg(test)] tuple enum variant");
  check(12, true, "#[cfg(test)] struct enum variant body");
  check(14, false, "prod enum variant after cfg(test) variant");
  check(19, true, "#[cfg(test)] block inside prod fn");
  check(22, true, "#[cfg(test)] call stmt inside prod fn");
  check(23, false, "prod stmt after cfg(test) stmt inside prod fn");
  check(27, true, "#[cfg(all(unix, all(test, not(miri))))] fn body");
  check(29, false, "prod fn after nested cfg(all) fn");
});

test(
  "P2b-F4b [Live Rust CLI E2E via real rust-analyzer]: #[cfg(test)] struct field, enum variant, and block must be excluded by `c80 refs --no-tests`",
  { skip: !hasBinary("rust-analyzer") ? "rust-analyzer not installed" : false },
  async () => {
    await withIsolatedWorkspace("racfg", async (sb) => {
      writeFiles(sb.ws, {
        "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          "pub struct SealSpare(pub usize);",
          "",
          "pub struct ShardCore {",
          "    pub prod_slot: usize,",
          "    #[cfg(test)]",
          "    pub test_hook: SealSpare,",
          "}",
          "",
          "pub enum Mode {",
          "    Prod,",
          "    #[cfg(test)]",
          "    TestOnly(SealSpare),",
          "}",
          "",
          "pub fn process() {",
          "    #[cfg(test)]",
          "    {",
          "        let _ = SealSpare(1);",
          "    }",
          "}",
          "",
        ].join("\n"),
      });

      const res = await runC80(["refs", "src/lib.rs::SealSpare", "--no-tests", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(res.status, 0, `c80 refs failed: ${res.stderr}`);
      assert.strictEqual(
        res.json.result.totalWorkspaceRefs,
        0,
        `all 3 references are under #[cfg(test)] and must be excluded by --no-tests (got ${JSON.stringify(res.json.result.refs)})`,
      );
      assert.strictEqual(res.json.result.filteredTestCount, 3);
      assert.strictEqual(res.json.result.provenZero, false);
    });
  },
);

// ===========================================================================
// P2b-F5: C# `extractCSharpDeclIdents` mishandles `delegate ref` / `delegate
//         ref readonly`, C# 9 `delegate*<...>` function-pointer fields, and
//         `unsafe fixed` buffer fields — mis-anchoring onto return/param types!
// ===========================================================================

test(
  "P2b-F5 [addressing C#]: extractDeclaredIdentifierOnLine and anchorIdentifierColumn must handle delegate ref, delegate*<...> function-pointer fields, and fixed buffers",
  { skip: "Deferred post-session (session-v87/scraps.md P2b-F5)" },
  () => {
  const declCases = [
    {
      label: "C# delegate ref return",
      line: "    public delegate ref Order OrderFactory(int x);",
      want: { name: "OrderFactory", column: 30 },
    },
    {
      label: "C# delegate ref readonly return",
      line: "    public delegate ref readonly Order OrderFactory(int x);",
      want: { name: "OrderFactory", column: 39 },
    },
    {
      label: "C# unsafe function-pointer field",
      line: "    public unsafe delegate*<Order, int> Order;",
      want: { name: "Order", column: 40 },
    },
    {
      label: "C# unsafe fixed buffer field",
      line: "    public unsafe fixed byte Buffer[16];",
      want: { name: "Buffer", column: 29 },
    },
  ];
  for (const c of declCases) {
    assert.deepStrictEqual(mod.extractDeclaredIdentifierOnLine(c.line, "csharp"), c.want, c.label);
  }

  assert.strictEqual(
    mod.anchorIdentifierColumn("    public unsafe delegate*<Order, int> Order;", "Order", "csharp"),
    40,
    "delegate*<Order, int> field must anchor on field 'Order' (col 40), not parameter type 'Order' (col 28)",
  );
  assert.strictEqual(
    mod.anchorIdentifierColumn("    public delegate ref Order Order(int x);", "Order", "csharp"),
    30,
    "delegate ref Order Order(int x) must anchor on delegate name 'Order' (col 30), not return type 'Order' (col 24)",
  );
});
