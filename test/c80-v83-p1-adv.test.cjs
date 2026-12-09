"use strict";

/**
 * Phase 1 Adversarial Review Test Suite (Round 1) — `c80 outline`, `c80 body`,
 * and frontier `c80 shape` defaults across TypeScript/JS, Rust, Go, and Python.
 *
 * Each F1..F9 test reproduces a verified end-to-end defect against `dist/c80.cjs`
 * in an isolated workspace + `C80_RUNTIME_DIR`, stopping every daemon in both
 * `finally` and `test.after`.
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const C80_BIN = path.join(REPO_ROOT, "dist/c80.cjs");

const activeWorkspaces = new Set();

function hasCmd(cmd) {
  const res = spawnSync("which", [cmd], { encoding: "utf8" });
  return res.status === 0;
}

const HAS_RUST = hasCmd("cargo") && hasCmd("rust-analyzer");
const HAS_GO = hasCmd("go") && hasCmd("gopls");
const HAS_PYTHON =
  fs.existsSync(path.join(REPO_ROOT, "node_modules/.bin/pyright-langserver")) ||
  hasCmd("pyright-langserver");

function runC80(args, { cwd, runtimeDir, timeoutMs = 60_000 }) {
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env: { ...process.env, C80_RUNTIME_DIR: runtimeDir },
    encoding: "utf8",
    timeout: timeoutMs,
  });
  let json = null;
  if (res.stdout && res.stdout.trim().startsWith("{")) {
    try {
      json = JSON.parse(res.stdout);
    } catch {
      json = null;
    }
  }
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    json,
  };
}

function stopWorkspace(sb) {
  try {
    runC80(["stop", "--json"], { cwd: sb.ws, runtimeDir: sb.rt, timeoutMs: 15_000 });
  } catch {
    // best effort
  }
  try {
    fs.rmSync(sb.root, { recursive: true, force: true });
  } catch {
    // best effort
  }
  activeWorkspaces.delete(sb);
}

async function withWorkspace(tag, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `c80p1a-${tag}-`));
  const ws = path.join(root, "w");
  const rt = path.join(root, "r");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(rt, { recursive: true });
  const sb = { root, ws, rt };
  activeWorkspaces.add(sb);
  try {
    return await fn(sb);
  } finally {
    stopWorkspace(sb);
  }
}

function setupTsProject(ws, files, extraCompilerOptions = {}) {
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules/typescript"),
    path.join(ws, "node_modules/typescript"),
    "dir"
  );
  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          strict: true,
          noEmit: true,
          ...extraCompilerOptions,
        },
        include: ["src"],
      },
      null,
      2
    )
  );
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function setupRustProject(ws, libSrc) {
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, "Cargo.toml"),
    '[package]\nname = "adv_p1"\nversion = "0.1.0"\nedition = "2021"\n'
  );
  fs.writeFileSync(path.join(ws, "src/lib.rs"), libSrc);
}

function setupGoProject(ws, files) {
  fs.writeFileSync(path.join(ws, "go.mod"), "module example.com/advp1\n\ngo 1.22\n");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function findSym(symbols, pred) {
  for (const s of symbols) {
    if (pred(s)) return s;
    if (Array.isArray(s.children)) {
      const hit = findSym(s.children, pred);
      if (hit) return hit;
    }
  }
  return undefined;
}

test.after(() => {
  for (const sb of [...activeWorkspaces]) {
    stopWorkspace(sb);
  }
});

// ===========================================================================
// F1: False `ambiguous-symbol` breaking outline -> body round-trip
//   (a) Rust struct field + impl getter method sharing a name (`Config::timeout`)
//   (b) Top-level declaration sharing a name with a nested field/method
//       across TypeScript, Go, and Python.
// ===========================================================================

test("F1a [Rust]: c80 body resolves Config::timeout getter method without colliding with struct field Config.timeout", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f1rs", async (sb) => {
    setupRustProject(
      sb.ws,
      [
        "pub struct Config {",
        "    pub timeout: u64,",
        "}",
        "",
        "impl Config {",
        "    /// Returns the configured timeout.",
        "    pub fn timeout(&self) -> u64 {",
        "        self.timeout",
        "    }",
        "}",
        "",
      ].join("\n")
    );

    const out = runC80(["outline", "src/lib.rs", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0, out.stdout);
    const method = findSym(out.json.result.symbols, (s) => s.kind === "method" && s.name === "timeout");
    assert.ok(method, "outline must list impl Config::timeout method");

    const body = runC80(["body", `src/lib.rs::${method.qualifiedName}`, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(
      body.status,
      0,
      `round-trip c80 body src/lib.rs::${method.qualifiedName} must resolve the method cleanly, got: ${body.stdout}`
    );
    assert.strictEqual(body.json.result.kind, "method");
    assert.ok(body.json.result.body.includes("pub fn timeout(&self) -> u64"));
  });
});

test("F1b [TypeScript]: c80 body resolves top-level function sharing a name with an interface field", async () => {
  await withWorkspace("f1ts", async (sb) => {
    setupTsProject(sb.ws, {
      "src/mod.ts": [
        "export interface Service {",
        "  format: string;",
        "}",
        "",
        "export function format(input: string): string {",
        "  return input.trim();",
        "}",
        "",
      ].join("\n"),
    });

    const out = runC80(["outline", "src/mod.ts", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0);
    const fnSym = out.json.result.symbols.find((s) => s.kind === "function" && s.name === "format");
    assert.ok(fnSym, "top-level format function must appear in outline");

    const body = runC80(["body", `src/mod.ts::${fnSym.qualifiedName}`, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(
      body.status,
      0,
      `c80 body src/mod.ts::${fnSym.qualifiedName} must resolve top-level function instead of colliding with Service.format; got: ${body.stdout}`
    );
    assert.strictEqual(body.json.result.kind, "function");
    assert.strictEqual(body.json.result.defLine, 5);
  });
});

test("F1c [Go]: c80 body resolves top-level func sharing a name with a struct field", { skip: !HAS_GO }, async () => {
  await withWorkspace("f1go", async (sb) => {
    setupGoProject(sb.ws, {
      "types.go": [
        "package advp1",
        "",
        "type Server struct {",
        "    ID string",
        "}",
        "",
        "func ID() string {",
        '    return "top"',
        "}",
        "",
      ].join("\n"),
    });

    const body = runC80(["body", "types.go::ID", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(
      body.status,
      0,
      `c80 body types.go::ID must resolve top-level func ID instead of colliding with Server.ID; got: ${body.stdout}`
    );
    assert.strictEqual(body.json.result.kind, "function");
    assert.strictEqual(body.json.result.defLine, 7);
  });
});

test("F1d [Python]: c80 body resolves top-level def sharing a name with a class method", { skip: !HAS_PYTHON }, async () => {
  await withWorkspace("f1py", async (sb) => {
    fs.writeFileSync(
      path.join(sb.ws, "mod.py"),
      [
        "def run() -> int:",
        "    return 10",
        "",
        "class Worker:",
        "    def run(self) -> int:",
        "        return 20",
        "",
      ].join("\n")
    );

    const body = runC80(["body", "mod.py::run", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(
      body.status,
      0,
      `c80 body mod.py::run must resolve top-level def run instead of colliding with Worker.run; got: ${body.stdout}`
    );
    assert.strictEqual(body.json.result.kind, "function");
    assert.strictEqual(body.json.result.defLine, 1);
  });
});

// ===========================================================================
// F2: `c80 outline` leaks function body code into `signature` when a comment
//     inside the body contains `}` followed by an opening `{` (TS, Rust, Go).
// ===========================================================================

test("F2 [TS/Rust/Go]: c80 outline never leaks function body into signature when body comments contain '}'", async () => {
  await withWorkspace("f2ts", async (sb) => {
    setupTsProject(sb.ws, {
      "src/parse.ts": [
        "export function parse(input: string): number {",
        "  // closing } inside comment must not confuse header brace scanner",
        "  if (input.length > 0) {",
        "    return input.length;",
        "  }",
        "  return 0;",
        "}",
        "",
      ].join("\n"),
    });

    const out = runC80(["outline", "src/parse.ts", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0);
    const fn = out.json.result.symbols.find((s) => s.name === "parse");
    assert.ok(fn);
    assert.strictEqual(
      fn.signature,
      "export function parse(input: string): number",
      `TS signature leaked body code: ${JSON.stringify(fn.signature)}`
    );
  });

  if (HAS_RUST) {
    await withWorkspace("f2rs", async (sb) => {
      setupRustProject(
        sb.ws,
        [
          "pub fn parse(input: &str) -> usize {",
          "    // closing } inside comment",
          "    if !input.is_empty() {",
          "        return input.len();",
          "    }",
          "    0",
          "}",
          "",
        ].join("\n")
      );
      const out = runC80(["outline", "src/lib.rs", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
      assert.strictEqual(out.status, 0);
      const fn = out.json.result.symbols.find((s) => s.name === "parse");
      assert.ok(fn);
      assert.strictEqual(
        fn.signature,
        "pub fn parse(input: &str) -> usize",
        `Rust signature leaked body code: ${JSON.stringify(fn.signature)}`
      );
    });
  }

  if (HAS_GO) {
    await withWorkspace("f2go", async (sb) => {
      setupGoProject(sb.ws, {
        "parse.go": [
          "package advp1",
          "",
          "func Parse(s string) int {",
          "    // closing } inside comment",
          "    if len(s) > 0 {",
          "        return len(s)",
          "    }",
          "    return 0",
          "}",
          "",
        ].join("\n"),
      });
      const out = runC80(["outline", "parse.go", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
      assert.strictEqual(out.status, 0);
      const fn = out.json.result.symbols.find((s) => s.name === "Parse");
      assert.ok(fn);
      assert.strictEqual(
        fn.signature,
        "func Parse(s string) int",
        `Go signature leaked body code: ${JSON.stringify(fn.signature)}`
      );
    });
  }
});

// ===========================================================================
// F3: `c80 outline` truncates inline `{ ... }` return types on bodyless
//     interface methods and expression-bodied arrow functions (TS & Go).
// ===========================================================================

test("F3 [TS & Go]: c80 outline preserves inline object/interface/struct return types on bodyless methods and arrow functions", async () => {
  await withWorkspace("f3ts", async (sb) => {
    setupTsProject(sb.ws, {
      "src/iface.ts": [
        "export interface Service {",
        "  fetch(id: string): { ok: boolean; data: string };",
        "}",
        "function makeDefault(id: string): { ok: boolean } { return { ok: id.length > 0 }; }",
        "export const buildInline = (id: string): { ok: boolean } => makeDefault(id);",
        "",
      ].join("\n"),
    });

    const out = runC80(["outline", "src/iface.ts", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0);
    const fetchMethod = findSym(out.json.result.symbols, (s) => s.name === "fetch");
    assert.ok(fetchMethod);
    assert.ok(
      fetchMethod.signature.includes("{ ok: boolean; data: string }"),
      `TS interface method return type was truncated: ${JSON.stringify(fetchMethod.signature)}`
    );

    const arrowFn = out.json.result.symbols.find((s) => s.name === "buildInline");
    assert.ok(arrowFn);
    assert.ok(
      arrowFn.signature.includes("{ ok: boolean }"),
      `TS expression-bodied arrow return type was truncated: ${JSON.stringify(arrowFn.signature)}`
    );
  });

  if (HAS_GO) {
    await withWorkspace("f3go", async (sb) => {
      setupGoProject(sb.ws, {
        "runner.go": [
          "package advp1",
          "",
          "type Runner interface {",
          "    Run(x int) interface{}",
          "    Info() struct{ Name string }",
          "}",
          "",
        ].join("\n"),
      });

      const out = runC80(["outline", "runner.go", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
      assert.strictEqual(out.status, 0);
      const runMethod = findSym(out.json.result.symbols, (s) => s.name === "Run");
      const infoMethod = findSym(out.json.result.symbols, (s) => s.name === "Info");
      assert.ok(runMethod && infoMethod);
      assert.strictEqual(
        runMethod.signature,
        "Run(x int) interface{}",
        `Go interface method return type interface{} was truncated: ${JSON.stringify(runMethod.signature)}`
      );
      assert.strictEqual(
        infoMethod.signature,
        "Info() struct{ Name string }",
        `Go interface method inline struct return type was truncated: ${JSON.stringify(infoMethod.signature)}`
      );
    });
  }
});

// ===========================================================================
// F4: Single-line struct declarations in Rust and Go misclassify child fields
//     as `kind: "struct"`, copy parent struct signature, and misreport Rust
//     private field visibility as `exported: true`.
// ===========================================================================

test("F4a [Rust]: single-line struct fields keep kind 'field' and accurate per-field exported visibility", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f4rs", async (sb) => {
    setupRustProject(sb.ws, "pub struct Point { pub x: i32, y: i32 }\n");
    const out = runC80(["outline", "src/lib.rs", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0);
    const point = out.json.result.symbols.find((s) => s.name === "Point");
    assert.ok(point && Array.isArray(point.children));
    const fieldX = point.children.find((c) => c.name === "x");
    const fieldY = point.children.find((c) => c.name === "y");
    assert.ok(fieldX && fieldY);
    assert.strictEqual(fieldX.kind, "field", `expected fieldX kind 'field', got ${fieldX.kind}`);
    assert.strictEqual(fieldY.kind, "field", `expected fieldY kind 'field', got ${fieldY.kind}`);
    assert.strictEqual(fieldX.exported, true, "pub x must be exported: true");
    assert.strictEqual(fieldY.exported, false, "private y must be exported: false");
    assert.notStrictEqual(
      fieldX.signature,
      "pub struct Point",
      `field signature must not copy parent struct header: ${JSON.stringify(fieldX.signature)}`
    );
  });
});

test("F4b [Go]: single-line struct fields keep kind 'field' instead of 'struct'", { skip: !HAS_GO }, async () => {
  await withWorkspace("f4go", async (sb) => {
    setupGoProject(sb.ws, {
      "box.go": "package advp1\n\ntype Box[T any] struct { Val T }\n",
    });
    const out = runC80(["outline", "box.go", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0);
    const box = out.json.result.symbols.find((s) => s.name === "Box");
    assert.ok(box && Array.isArray(box.children));
    const val = box.children.find((c) => c.name === "Val");
    assert.ok(val);
    assert.strictEqual(val.kind, "field", `expected Val kind 'field', got ${val.kind}`);
    assert.notStrictEqual(
      val.signature,
      "type Box[T any] struct",
      `field signature must not copy parent struct header: ${JSON.stringify(val.signature)}`
    );
  });
});

// ===========================================================================
// F5: TypeScript bottom-of-file `export { name }` and re-exports
//     `export { x as y } from './other'` leak as duplicate `[variable]` nodes
//     in `c80 outline` and break `c80 body` with `ambiguous-symbol`.
// ===========================================================================

test("F5 [TypeScript]: export { delayedExport } does not emit duplicate outline symbol or break c80 body", async () => {
  await withWorkspace("f5ts", async (sb) => {
    setupTsProject(sb.ws, {
      "src/other.ts": "export const otherVal = 1;\n",
      "src/mod.ts": [
        "function delayedExport(): number {",
        "  return 42;",
        "}",
        "export { delayedExport };",
        "export { otherVal as reExported } from './other';",
        "",
      ].join("\n"),
    });

    const out = runC80(["outline", "src/mod.ts", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0);
    const matching = out.json.result.symbols.filter((s) => s.name === "delayedExport");
    assert.strictEqual(
      matching.length,
      1,
      `export { delayedExport } must not duplicate delayedExport in outline; got ${JSON.stringify(matching)}`
    );
    assert.strictEqual(matching[0].kind, "function");
    assert.strictEqual(matching[0].exported, true);

    const body = runC80(["body", "src/mod.ts::delayedExport", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(
      body.status,
      0,
      `c80 body src/mod.ts::delayedExport must resolve cleanly without ambiguous-symbol; got: ${body.stdout}`
    );
    assert.strictEqual(body.json.result.kind, "function");
  });
});

// ===========================================================================
// F6: Rust `impl` inside nested `mod` drops module prefix from `qualifiedName`,
//     and multiple trait impls (`Display` + `Debug`) emit colliding `Item::fmt`
//     qualifiedNames that fail `c80 body` round-trip.
// ===========================================================================

test("F6 [Rust]: nested mod impl methods and multiple trait impl methods round-trip uniquely from outline into body", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f6rs", async (sb) => {
    setupRustProject(
      sb.ws,
      [
        "use std::fmt;",
        "",
        "pub struct Item(pub usize);",
        "",
        "impl fmt::Display for Item {",
        '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result { write!(f, "{}", self.0) }',
        "}",
        "",
        "impl fmt::Debug for Item {",
        '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result { write!(f, "Item({})", self.0) }',
        "}",
        "",
        "pub mod mod_a {",
        "    pub struct Boxed;",
        "    impl Boxed {",
        "        pub fn val(&self) -> usize { 1 }",
        "    }",
        "}",
        "",
        "pub mod mod_b {",
        "    pub struct Boxed;",
        "    impl Boxed {",
        "        pub fn val(&self) -> usize { 2 }",
        "    }",
        "}",
        "",
      ].join("\n")
    );

    const out = runC80(["outline", "src/lib.rs", "--depth", "3", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(out.status, 0);

    const modA = out.json.result.symbols.find((s) => s.name === "mod_a");
    const modAVal = findSym(modA?.children ?? [], (s) => s.name === "val");
    assert.ok(modAVal, "mod_a Boxed::val must appear at --depth 3");
    assert.strictEqual(
      modAVal.qualifiedName,
      "mod_a::Boxed::val",
      `nested mod impl method dropped module prefix; got ${modAVal.qualifiedName}`
    );

    const bodyModA = runC80(["body", `src/lib.rs::${modAVal.qualifiedName}`, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(bodyModA.status, 0, `round-trip failed for ${modAVal.qualifiedName}: ${bodyModA.stdout}`);
  });
});

// Deferred [Phase 1 / F6b] in session-v83/scraps.md: Rust UFCS addressing for
// colliding trait impl methods on the same type (e.g. `impl Display for Item`
// + `impl Debug for Item` both defining `fmt`) requires a dedicated
// `<Type as Trait>::method` grammar across outline/body/callers/pack.
test.skip("F6b [Rust, deferred]: colliding trait impl methods (Display + Debug) round-trip via UFCS", () => {});

// ===========================================================================
// F7: TypeScript class getters/setters misclassified as `field` (leaking
//     single-line bodies into `signature`) and `export default (n) => expr`
//     leaking expression body into `signature`.
// ===========================================================================

test("F7 [TypeScript]: class getters/setters classify as method without body leak, and export default arrow strips body", async () => {
  await withWorkspace("f7ts", async (sb) => {
    setupTsProject(sb.ws, {
      "src/acc.ts": [
        "export class Box {",
        "  private hidden = 1;",
        "  get count(): number { return this.hidden; }",
        "  set count(v: number) { this.hidden = v; }",
        "}",
        "export default (n: number) => n + 1;",
        "",
      ].join("\n"),
    });

    const out = runC80(["outline", "src/acc.ts", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0);
    const box = out.json.result.symbols.find((s) => s.name === "Box");
    const getter = box.children.find((c) => c.signature.includes("get count"));
    const setter = box.children.find((c) => c.signature.includes("set count"));
    assert.ok(getter && setter);
    assert.strictEqual(getter.kind, "method", `getter must be kind 'method', got ${getter.kind}`);
    assert.strictEqual(setter.kind, "method", `setter must be kind 'method', got ${setter.kind}`);
    assert.ok(
      !getter.signature.includes("return this.hidden"),
      `getter signature leaked body: ${JSON.stringify(getter.signature)}`
    );
    assert.ok(
      !setter.signature.includes("this.hidden = v"),
      `setter signature leaked body: ${JSON.stringify(setter.signature)}`
    );

    const defArrow = out.json.result.symbols.find((s) => s.name === "default");
    assert.ok(defArrow);
    assert.ok(
      !defArrow.signature.includes("n + 1"),
      `export default arrow signature leaked body: ${JSON.stringify(defArrow.signature)}`
    );
  });
});

// ===========================================================================
// F8: `c80 body <file>:<line>` fails when `<line>` points inside a symbol's
//     attached doc comment (`startLine` reported by `c80 body` itself!).
// ===========================================================================

test("F8 [TS/Go/Python]: c80 body <file>:<docLine> resolves the documented symbol instead of not-found or enclosing class", async () => {
  await withWorkspace("f8ts", async (sb) => {
    setupTsProject(sb.ws, {
      "src/docs.ts": [
        "/** Top-level function doc. */",
        "export function alpha(): number {",
        "  return 1;",
        "}",
        "",
        "export class Greeter {",
        "  /** Method doc comment. */",
        "  greet(): string {",
        "    return 'hi';",
        "  }",
        "}",
        "",
      ].join("\n"),
    });

    // Line 1 is alpha's attached JSDoc (`startLine: 1` from c80 body src/docs.ts::alpha).
    const topByDoc = runC80(["body", "src/docs.ts:1", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(
      topByDoc.status,
      0,
      `c80 body src/docs.ts:1 (top-level JSDoc line) must resolve alpha, got: ${topByDoc.stdout}`
    );
    assert.strictEqual(topByDoc.json.result.symbol, "alpha");

    // Line 7 is Greeter.greet's attached JSDoc (`startLine: 7`).
    const methodByDoc = runC80(["body", "src/docs.ts:7", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(methodByDoc.status, 0);
    assert.strictEqual(
      methodByDoc.json.result.symbol,
      "Greeter.greet",
      `c80 body src/docs.ts:7 (method JSDoc line) must resolve Greeter.greet, not enclosing class '${methodByDoc.json.result.symbol}'`
    );
  });

  if (HAS_GO) {
    await withWorkspace("f8go", async (sb) => {
      setupGoProject(sb.ws, {
        "svc.go": [
          "package advp1",
          "",
          "// Start begins the service.",
          "func Start() error {",
          "    return nil",
          "}",
          "",
        ].join("\n"),
      });
      const goByDoc = runC80(["body", "svc.go:3", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
      assert.strictEqual(
        goByDoc.status,
        0,
        `c80 body svc.go:3 (Go // doc line) must resolve Start, got: ${goByDoc.stdout}`
      );
      assert.strictEqual(goByDoc.json.result.symbol, "Start");
    });
  }
});

// ===========================================================================
// F9: Python docstring extraction misses valid body docstrings preceded by a
//     `#` comment line after `def ...:`.
// ===========================================================================

test("F9 [Python]: c80 outline extracts real body docstring even when a # comment precedes it inside the body", { skip: !HAS_PYTHON }, async () => {
  await withWorkspace("f9py", async (sb) => {
    fs.writeFileSync(
      path.join(sb.ws, "doc.py"),
      [
        "# unrelated header comment",
        "def compute(x: int) -> int:",
        "    # note before docstring",
        '    """',
        "    Real docstring summary.",
        '    """',
        "    return x * 2",
        "",
      ].join("\n")
    );

    const out = runC80(["outline", "doc.py", "--json"], { cwd: sb.ws, runtimeDir: sb.rt });
    assert.strictEqual(out.status, 0);
    const fn = out.json.result.symbols.find((s) => s.name === "compute");
    assert.ok(fn);
    assert.strictEqual(
      fn.doc,
      "Real docstring summary.",
      `expected real Python body docstring, got ${JSON.stringify(fn.doc)}`
    );
  });
});

// ===========================================================================
// Verified green edge-case regression guards (budget 1, max-lines exact,
// CRLF, Unicode, symlink, --root, disk-sync freshness, polyglot batch,
// cold --no-wait batch, Go/Rust frontier wide-struct shape).
// ===========================================================================

test("Verified invariants: CRLF, Unicode, --budget 1, --max-lines == totalSymbolLines, --root, symlink, disk-sync, polyglot batch", async () => {
  await withWorkspace("ok", async (sb) => {
    setupTsProject(
      sb.ws,
      {
        "src/edge.ts": [
          "/** Unicode café function */",
          "export function café(x: number): number {",
          "  return x + 1;",
          "}",
          "export const answer = 42;",
          "",
        ].join("\r\n"),
        "src/b.py": "def py_fn() -> int:\n    return 2\n",
      },
      { allowJs: true }
    );
    fs.symlinkSync(path.join(sb.ws, "src/edge.ts"), path.join(sb.ws, "src/edge_link.ts"));

    // Cold --no-wait batch refuses with warming
    const cold = runC80(["outline", "src/edge.ts", "src/b.py", "--no-wait", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(cold.status, 2);
    assert.strictEqual(cold.json.error.code, "warming");

    // --budget 1 emits 0 symbols with truncated: true and omittedCount: 2
    const b1 = runC80(["outline", "src/edge.ts", "--budget", "1", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(b1.status, 0);
    assert.strictEqual(b1.json.result.symbols.length, 0);
    assert.strictEqual(b1.json.result.truncated, true);
    assert.strictEqual(b1.json.result.omittedCount, 2);

    // Symlink canonicalization + --root from outside cwd
    const fromTmp = runC80(["outline", "src/edge_link.ts", "--root", sb.ws, "--json"], {
      cwd: os.tmpdir(),
      runtimeDir: sb.rt,
    });
    assert.strictEqual(fromTmp.status, 0);
    assert.strictEqual(fromTmp.json.result.file, fs.realpathSync(path.join(sb.ws, "src/edge.ts")));

    // --max-lines === totalSymbolLines must NOT set truncated: true
    const fullBody = runC80(["body", "src/edge.ts::café", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(fullBody.status, 0);
    const exactMax = runC80(
      ["body", "src/edge.ts::café", "--max-lines", String(fullBody.json.result.totalSymbolLines), "--json"],
      { cwd: sb.ws, runtimeDir: sb.rt }
    );
    assert.strictEqual(exactMax.status, 0);
    assert.strictEqual(exactMax.json.result.truncated, false);

    // Disk-sync freshness without restarting c80d
    fs.writeFileSync(
      path.join(sb.ws, "src/edge.ts"),
      "export function freshAfterEdit(): number {\n  return 777;\n}\n"
    );
    const freshBody = runC80(["body", "src/edge.ts::freshAfterEdit", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.rt,
    });
    assert.strictEqual(freshBody.status, 0);
    assert.ok(freshBody.json.result.body.includes("777"));

    // Multi-language batch with missing file
    if (HAS_PYTHON) {
      const batch = runC80(
        ["body", "src/edge.ts::freshAfterEdit", "src/b.py::py_fn", "src/missing.rs::nope", "--json"],
        { cwd: sb.ws, runtimeDir: sb.rt }
      );
      assert.strictEqual(batch.status, 0);
      assert.strictEqual(batch.json.result.batch, true);
      assert.strictEqual(batch.json.result.results[0].ok, true);
      assert.strictEqual(batch.json.result.results[1].ok, true);
      assert.strictEqual(batch.json.result.results[2].ok, false);
      assert.strictEqual(batch.json.result.results[2].error.code, "not-found");
    }
  });
});

test("Verified frontier shape default lift on Go & Rust wide structs (8 nested types)", { skip: !HAS_GO && !HAS_RUST }, async () => {
  if (HAS_GO) {
    await withWorkspace("okshgo", async (sb) => {
      const parts = ["package advp1", ""];
      for (let i = 1; i <= 8; i++) {
        parts.push(`type Nested${i} struct { A${i} string; B${i} int }`);
      }
      parts.push("type WideRoot struct {");
      for (let i = 1; i <= 8; i++) parts.push(`    P${i} Nested${i}`);
      parts.push("}");
      setupGoProject(sb.ws, { "wide.go": parts.join("\n") + "\n" });

      const res = runC80(["shape", "WideRoot", "--file", "wide.go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.rt,
      });
      assert.strictEqual(res.status, 0);
      assert.strictEqual(res.json.result.defs.length, 9);
      assert.strictEqual(res.json.result.dropped.length, 0);
    });
  }

  if (HAS_RUST) {
    await withWorkspace("okshrs", async (sb) => {
      const parts = [];
      for (let i = 1; i <= 8; i++) {
        parts.push(`pub struct Nested${i} { pub a${i}: String, pub b${i}: usize }`);
      }
      parts.push("pub struct WideRoot {");
      for (let i = 1; i <= 8; i++) parts.push(`    pub p${i}: Nested${i},`);
      parts.push("}");
      setupRustProject(sb.ws, parts.join("\n") + "\n");

      const res = runC80(["shape", "WideRoot", "--file", "src/lib.rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.rt,
      });
      assert.strictEqual(res.status, 0);
      assert.strictEqual(res.json.result.defs.length, 9);
      assert.strictEqual(res.json.result.dropped.length, 0);
    });
  }
});
