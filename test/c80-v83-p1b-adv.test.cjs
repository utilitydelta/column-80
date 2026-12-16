"use strict";

/**
 * Phase 1 Adversarial Review Test Suite (Round 2) — `c80 outline` & `c80 body`
 * across TypeScript/JS, Rust, Go, and Python.
 *
 * Each F10..F18 test reproduces a verified end-to-end defect against
 * `dist/c80.cjs` in an isolated workspace + `C80_RUNTIME_DIR`, stopping every
 * daemon in both `finally` and `test.after`.
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawn, spawnSync } = require("node:child_process");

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

function runC80Async(args, { cwd, runtimeDir }) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: { ...process.env, C80_RUNTIME_DIR: runtimeDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => {
      stdout += d;
    });
    p.stderr.on("data", (d) => {
      stderr += d;
    });
    p.on("close", (status) => {
      let json = null;
      if (stdout.trim().startsWith("{")) {
        try {
          json = JSON.parse(stdout);
        } catch {
          json = null;
        }
      }
      resolve({ status, stdout, stderr, json });
    });
  });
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `c80p1b-${tag}-`));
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
    "dir",
  );
  fs.writeFileSync(path.join(ws, "package.json"), JSON.stringify({ name: "p1b-adv", version: "1.0.0" }));
  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "CommonJS",
        strict: true,
        ...extraCompilerOptions,
      },
      include: ["src/**/*"],
    }),
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function setupRustProject(ws, files) {
  fs.writeFileSync(
    path.join(ws, "Cargo.toml"),
    '[package]\nname = "p1b_adv"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function setupGoProject(ws, files) {
  fs.writeFileSync(path.join(ws, "go.mod"), "module example.com/p1badv\n\ngo 1.22\n");
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function flattenOutline(syms, out = []) {
  for (const s of syms || []) {
    out.push(s);
    if (Array.isArray(s.children)) {
      flattenOutline(s.children, out);
    }
  }
  return out;
}

test.after(() => {
  for (const sb of [...activeWorkspaces]) {
    stopWorkspace(sb);
  }
});

// ===========================================================================
// F10 [Go]: `<-chan` / `chan<-` channel return types dump function body into
// `c80 outline` signature because `<` increments `angle` in Go.
// ===========================================================================

test("F10 [Go]: c80 outline must not leak function body into signature on <-chan / chan<- return types", { skip: !HAS_GO }, async () => {
  await withWorkspace("f10go", async ({ ws, rt }) => {
    setupGoProject(ws, {
      "chan.go": [
        "package p1badv",
        "",
        "func Stream(n int) <-chan int {",
        "\tch := make(chan int, n)",
        "\tclose(ch)",
        "\treturn ch",
        "}",
        "",
        "func Sink() chan<- string {",
        "\tch := make(chan string)",
        "\treturn ch",
        "}",
        "",
        "type Bus struct{}",
        "",
        "func (b *Bus) Events() <-chan int {",
        "\tch := make(chan int)",
        "\treturn ch",
        "}",
      ].join("\n") + "\n",
    });

    const out = runC80(["outline", "chan.go", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = flattenOutline(out.json.result.symbols);
    const stream = syms.find((s) => s.qualifiedName === "Stream");
    const sink = syms.find((s) => s.qualifiedName === "Sink");
    const events = syms.find((s) => s.qualifiedName === "Bus.Events");

    assert.ok(stream, "Stream missing from outline");
    assert.ok(sink, "Sink missing from outline");
    assert.ok(events, "Bus.Events missing from outline");

    assert.strictEqual(stream.signature, "func Stream(n int) <-chan int");
    assert.strictEqual(sink.signature, "func Sink() chan<- string");
    assert.strictEqual(events.signature, "func (b *Bus) Events() <-chan int");
  });
});

// ===========================================================================
// F11 [Rust/TS/Python]: Exact container-qualified `outline` names (`Store::new`,
// `B.run`, `Inner.run`) fail `c80 body` with false `ambiguous-symbol` when a
// nested module/namespace/class defines a same-named container.
// ===========================================================================

test("F11a [Rust]: c80 body resolves top-level Store::new unambiguously alongside tests::Store::new", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f11rs", async ({ ws, rt }) => {
    setupRustProject(ws, {
      "src/lib.rs": [
        "pub struct Store;",
        "impl Store {",
        "    pub fn new() -> Self { Store }",
        "}",
        "",
        "pub mod tests {",
        "    pub struct Store;",
        "    impl Store {",
        "        pub fn new() -> Self { Store }",
        "    }",
        "}",
      ].join("\n") + "\n",
    });

    const out = runC80(["outline", "src/lib.rs", "--depth", "3", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = flattenOutline(out.json.result.symbols);
    assert.ok(syms.some((s) => s.qualifiedName === "Store::new"));
    assert.ok(syms.some((s) => s.qualifiedName === "tests::Store::new"));

    const topBody = runC80(["body", "src/lib.rs::Store::new", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(
      topBody.status,
      0,
      `expected Store::new to resolve cleanly, got: ${topBody.stdout}`,
    );
    assert.strictEqual(topBody.json.result.symbol, "Store::new");
    assert.strictEqual(topBody.json.result.defLine, 3);

    const nestedBody = runC80(["body", "src/lib.rs::tests::Store::new", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(nestedBody.status, 0, nestedBody.stdout);
    assert.strictEqual(nestedBody.json.result.symbol, "tests::Store::new");
    assert.strictEqual(nestedBody.json.result.defLine, 9);
  });
});

test("F11b [TypeScript]: c80 body resolves top-level B.run unambiguously alongside a.B.run", async () => {
  await withWorkspace("f11ts", async ({ ws, rt }) => {
    setupTsProject(ws, {
      "src/mod.ts": [
        "export class B {",
        "  run(): number { return 1; }",
        "}",
        "",
        "export namespace a {",
        "  export class B {",
        "    run(): number { return 2; }",
        "  }",
        "}",
      ].join("\n") + "\n",
    });

    const out = runC80(["outline", "src/mod.ts", "--depth", "3", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = flattenOutline(out.json.result.symbols);
    assert.ok(syms.some((s) => s.qualifiedName === "B.run"));
    assert.ok(syms.some((s) => s.qualifiedName === "a.B.run"));

    const topBody = runC80(["body", "src/mod.ts::B.run", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(topBody.status, 0, `expected B.run to resolve cleanly, got: ${topBody.stdout}`);
    assert.strictEqual(topBody.json.result.symbol, "B.run");
    assert.strictEqual(topBody.json.result.defLine, 2);

    const nestedBody = runC80(["body", "src/mod.ts::a.B.run", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(nestedBody.status, 0, nestedBody.stdout);
    assert.strictEqual(nestedBody.json.result.symbol, "a.B.run");
    assert.strictEqual(nestedBody.json.result.defLine, 7);
  });
});

test("F11c [Python]: c80 body resolves top-level Inner.run unambiguously alongside Outer.Inner.run", { skip: !HAS_PYTHON }, async () => {
  await withWorkspace("f11py", async ({ ws, rt }) => {
    fs.writeFileSync(
      path.join(ws, "mod.py"),
      [
        "class Inner:",
        "    def run(self) -> int:",
        "        return 1",
        "",
        "class Outer:",
        "    class Inner:",
        "        def run(self) -> int:",
        "            return 2",
      ].join("\n") + "\n",
    );

    const out = runC80(["outline", "mod.py", "--depth", "3", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = flattenOutline(out.json.result.symbols);
    assert.ok(syms.some((s) => s.qualifiedName === "Inner.run"));
    assert.ok(syms.some((s) => s.qualifiedName === "Outer.Inner.run"));

    const topBody = runC80(["body", "mod.py::Inner.run", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(topBody.status, 0, `expected Inner.run to resolve cleanly, got: ${topBody.stdout}`);
    assert.strictEqual(topBody.json.result.symbol, "Inner.run");
    assert.strictEqual(topBody.json.result.defLine, 2);

    const nestedBody = runC80(["body", "mod.py::Outer.Inner.run", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(nestedBody.status, 0, nestedBody.stdout);
    assert.strictEqual(nestedBody.json.result.symbol, "Outer.Inner.run");
    assert.strictEqual(nestedBody.json.result.defLine, 7);
  });
});

// ===========================================================================
// F12 [TypeScript]: Multi-line `export { ... }` with inline comments, multiple
// specifiers per line, or closing `}` on a specifier line still leak duplicate
// symbols and break `c80 body` with `ambiguous-symbol`.
// ===========================================================================

test("F12 [TypeScript]: multi-line export lists with comments, multi-specifier lines, or closing brace must be filtered cleanly", async () => {
  await withWorkspace("f12ts", async ({ ws, rt }) => {
    setupTsProject(ws, {
      "src/other.ts": "export type Foo = string;\nexport const Bar = 1;\n",
      "src/exports.ts": [
        "function alpha(): number { return 1; }",
        "function beta(): number { return 2; }",
        "function gamma(): number { return 3; }",
        "function delta(): number { return 4; }",
        "function two(): number { return 5; }",
        "export const obj = { a: 1, b: 2 };",
        "export type ObjType = { a: number; b: string };",
        "export {",
        "  alpha, // public API",
        "  beta,",
        "};",
        "export {",
        "  gamma, delta",
        "};",
        "export {",
        "  two };",
        "export {",
        "  type Foo, // re-exported type",
        "  Bar,",
        '} from "./other";',
      ].join("\n") + "\n",
    });

    const out = runC80(["outline", "src/exports.ts", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = out.json.result.symbols;
    // session-v88 Amendment 2: local non-`from` export lists remain filtered, while
    // `export { type Foo, Bar } from "./other";` is preserved as a single `reexport` entry.
    const names = syms.filter((s) => s.kind !== "reexport").map((s) => s.qualifiedName).sort();
    const reexports = syms.filter((s) => s.kind === "reexport");

    assert.deepStrictEqual(
      names,
      ["ObjType", "alpha", "beta", "delta", "gamma", "obj", "two"],
      `unexpected/duplicate outline symbols: ${JSON.stringify(syms.map((s) => ({ name: s.qualifiedName, kind: s.kind, line: s.defLine })))}`,
    );
    assert.strictEqual(reexports.length, 1, `expected 1 barrel reexport, got ${JSON.stringify(reexports)}`);
    assert.strictEqual(reexports[0].qualifiedName, "{ type Foo, Bar }");
    assert.strictEqual(reexports[0].exported, true);
    assert.ok(reexports[0].signature.includes("./other"), `unexpected reexport signature: ${reexports[0].signature}`);

    // Every locally declared exported function must round-trip cleanly in c80 body.
    for (const name of ["alpha", "beta", "gamma", "delta", "two", "obj", "ObjType"]) {
      const b = runC80(["body", `src/exports.ts::${name}`, "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(b.status, 0, `c80 body ${name} failed: ${b.stdout}`);
      assert.strictEqual(b.json.result.symbol, name);
    }
  });
});

// ===========================================================================
// F13 [Rust/Go/TS]: `c80 body <file>:<line>` on single-line container
// declarations (`enum`, `struct`, `trait`, `interface`, `class`) refuses with
// false duplicate-line `ambiguous-symbol`.
// ===========================================================================

test("F13a [Rust]: c80 body <file>:<line> on single-line enum/struct/trait resolves the container instead of ambiguous-symbol", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f13rs", async ({ ws, rt }) => {
    setupRustProject(ws, {
      "src/lib.rs": [
        "pub enum Color { Red, Green(u8), Blue { alpha: u8 } }",
        "pub struct Point { pub x: i32, y: i32 }",
        "pub trait Runner { fn run(&self); fn stop(&self); }",
      ].join("\n") + "\n",
    });

    for (const [line, expectedSymbol, expectedKind] of [
      [1, "Color", "enum"],
      [2, "Point", "struct"],
      [3, "Runner", "trait"],
    ]) {
      const b = runC80(["body", `src/lib.rs:${line}`, "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(b.status, 0, `src/lib.rs:${line} failed: ${b.stdout}`);
      assert.strictEqual(b.json.result.symbol, expectedSymbol);
      assert.strictEqual(b.json.result.kind, expectedKind);
    }
  });
});

test("F13b [Go]: c80 body <file>:<line> on single-line interface/struct resolves the container instead of ambiguous-symbol", { skip: !HAS_GO }, async () => {
  await withWorkspace("f13go", async ({ ws, rt }) => {
    setupGoProject(ws, {
      "one.go": [
        "package p1badv",
        "",
        "type OneLine interface { Run(x int) error; Close() error }",
        "type Box[K comparable, V any] struct { Key K; Val V }",
      ].join("\n") + "\n",
    });

    for (const [line, expectedSymbol, expectedKind] of [
      [3, "OneLine", "interface"],
      [4, "Box", "struct"],
    ]) {
      const b = runC80(["body", `one.go:${line}`, "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(b.status, 0, `one.go:${line} failed: ${b.stdout}`);
      assert.strictEqual(b.json.result.symbol, expectedSymbol);
      assert.strictEqual(b.json.result.kind, expectedKind);
    }
  });
});

test("F13c [TypeScript]: c80 body <file>:<line> on single-line interface/class/enum resolves the container instead of ambiguous-symbol", async () => {
  await withWorkspace("f13ts", async ({ ws, rt }) => {
    setupTsProject(ws, {
      "src/one.ts": [
        "export interface Point { x: number; y: number }",
        "export class Box { private secret = 1; public open = 2; }",
        "export enum Dir { Up, Down }",
      ].join("\n") + "\n",
    });

    for (const [line, expectedSymbol, expectedKind] of [
      [1, "Point", "interface"],
      [2, "Box", "class"],
      [3, "Dir", "enum"],
    ]) {
      const b = runC80(["body", `src/one.ts:${line}`, "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(b.status, 0, `src/one.ts:${line} failed: ${b.stdout}`);
      assert.strictEqual(b.json.result.symbol, expectedSymbol);
      assert.strictEqual(b.json.result.kind, expectedKind);
    }
  });
});

// ===========================================================================
// F14 [Rust & TypeScript]: Same-line attributes/decorators (`#[inline] pub fn`,
// `#[allow(...)] pub struct`, `@Seal export class`) get `exported: false` and
// vanish from `c80 outline --exported`.
// ===========================================================================

test("F14a [Rust]: same-line #[inline] / #[allow(...)] attributes preserve exported: true on pub items and impl blocks", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f14rs", async ({ ws, rt }) => {
    setupRustProject(ws, {
      "src/lib.rs": [
        "#[inline] pub fn fast(x: i32) -> i32 { x + 1 }",
        "#[allow(dead_code)] pub struct InlineAttr { pub v: i32 }",
        "pub struct Wrapper<T> { pub item: T }",
        "impl<T: Clone> Wrapper<T> {",
        "    #[inline] pub fn cloned(&self) -> T {",
        "        self.item.clone()",
        "    }",
        "}",
      ].join("\n") + "\n",
    });

    const out = runC80(["outline", "src/lib.rs", "--exported", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = flattenOutline(out.json.result.symbols);
    const names = syms.map((s) => s.qualifiedName);
    assert.ok(names.includes("fast"), `#[inline] pub fn fast missing from --exported: ${JSON.stringify(names)}`);
    assert.ok(names.includes("InlineAttr"), `#[allow(...)] pub struct InlineAttr missing from --exported: ${JSON.stringify(names)}`);
    assert.ok(names.includes("Wrapper::cloned"), `#[inline] pub fn Wrapper::cloned missing from --exported: ${JSON.stringify(names)}`);
  });
});

test("F14b [TypeScript]: same-line @Decorator export class preserves exported: true under --exported", async () => {
  await withWorkspace("f14ts", async ({ ws, rt }) => {
    setupTsProject(
      ws,
      {
        "src/deco.ts": [
          "function Seal(_c: unknown) {}",
          "@Seal export class InlineDeco {",
          "  run(): number { return 1; }",
          "}",
        ].join("\n") + "\n",
      },
      { experimentalDecorators: true },
    );

    const out = runC80(["outline", "src/deco.ts", "--exported", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = flattenOutline(out.json.result.symbols);
    const names = syms.map((s) => s.qualifiedName);
    assert.ok(names.includes("InlineDeco"), `@Seal export class InlineDeco missing from --exported: ${JSON.stringify(names)}`);
    assert.ok(names.includes("InlineDeco.run"), `InlineDeco.run missing from --exported: ${JSON.stringify(names)}`);
  });
});

// ===========================================================================
// F15 [Rust]: Lifetimes (`'a`, `'static`) break `stripTrailingLineComment`,
// leaking inline `//` comments into `c80 outline` signatures.
// ===========================================================================

test("F15 [Rust]: lifetimes on header lines must not leak inline // comments into c80 outline signatures", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f15rs", async ({ ws, rt }) => {
    setupRustProject(ws, {
      "src/lib.rs": [
        "pub fn borrow<'a>(",
        "    s: &'a str, // borrowed input",
        ") -> &'a str {",
        "    s",
        "}",
        "",
        'pub const GREETING: &\'static str = "hi"; // trailing note',
      ].join("\n") + "\n",
    });

    const out = runC80(["outline", "src/lib.rs", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = out.json.result.symbols;
    const borrow = syms.find((s) => s.qualifiedName === "borrow");
    const greeting = syms.find((s) => s.qualifiedName === "GREETING");

    assert.ok(borrow);
    assert.ok(greeting);
    assert.strictEqual(borrow.signature, "pub fn borrow<'a>(s: &'a str,) -> &'a str");
    assert.strictEqual(greeting.signature, 'pub const GREETING: &\'static str = "hi";');
  });
});

// ===========================================================================
// F16 [TypeScript]: Class/interface properties named `type` (`type = "ident"`,
// `type ?: string`, `type : string`) misclassify as `kind: "type"`.
// ===========================================================================

test("F16 [TypeScript]: class and interface properties named `type` classify as kind 'field', not 'type'", async () => {
  await withWorkspace("f16ts", async ({ ws, rt }) => {
    setupTsProject(ws, {
      "src/prop.ts": [
        "export class Token {",
        '  type = "ident";',
        "}",
        "export interface OptEvent {",
        "  type ?: string;",
        "}",
        "export interface SpacedEvent {",
        "  type : string;",
        "}",
      ].join("\n") + "\n",
    });

    const out = runC80(["outline", "src/prop.ts", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const syms = flattenOutline(out.json.result.symbols);
    for (const qn of ["Token.type", "OptEvent.type", "SpacedEvent.type"]) {
      const sym = syms.find((s) => s.qualifiedName === qn);
      assert.ok(sym, `${qn} missing`);
      assert.strictEqual(sym.kind, "field", `${qn} got wrong kind '${sym.kind}' (sig: ${sym.signature})`);
    }
  });
});

// ===========================================================================
// F17 [TypeScript]: Assigned `function` expression with function-typed return
// annotation truncates its signature at the return type's `=>`.
// ===========================================================================

// Deferred [Phase 1 / F17] in session-v83/scraps.md: rare TS assigned anonymous
// `function` expression with unparenthesized function-type return annotation.
test.skip("F17 [TypeScript, deferred]: assigned function expression returning a function type preserves full return type in signature", async () => {
  await withWorkspace("f17ts", async ({ ws, rt }) => {
    setupTsProject(ws, {
      "src/fnexpr.ts": [
        "export const runFnExpr = function (x: number): (y: number) => number {",
        "  return (y) => x + y;",
        "};",
      ].join("\n") + "\n",
    });

    const out = runC80(["outline", "src/fnexpr.ts", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const sym = out.json.result.symbols.find((s) => s.qualifiedName === "runFnExpr");
    assert.ok(sym);
    assert.strictEqual(
      sym.signature,
      "export const runFnExpr = function (x: number): (y: number) => number",
    );
  });
});

// ===========================================================================
// F18 [Python]: Augmented `__all__ += [...]` exports are ignored by
// `extractPythonDunderAll` under `c80 outline --exported`.
// ===========================================================================

// Deferred [Phase 1 / F18] in session-v83/scraps.md: imperative Python
// `__all__ += [...]` mutations are outside Phase 1's static `__all__` literal scope.
test.skip("F18 [Python, deferred]: augmented __all__ += [...] exports are preserved under c80 outline --exported", async () => {
  await withWorkspace("f18py", async ({ ws, rt }) => {
    fs.writeFileSync(
      path.join(ws, "mod.py"),
      [
        '__all__ = ["alpha"]',
        '__all__ += ["gamma"]',
        "",
        "def alpha() -> int:",
        "    return 1",
        "",
        "def gamma() -> int:",
        "    return 2",
        "",
        "def hidden() -> int:",
        "    return 3",
      ].join("\n") + "\n",
    );

    const out = runC80(["outline", "mod.py", "--exported", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const names = out.json.result.symbols.map((s) => s.qualifiedName);
    assert.ok(names.includes("alpha"), `alpha missing: ${JSON.stringify(names)}`);
    assert.ok(names.includes("gamma"), `augmented __all__ += ["gamma"] missing: ${JSON.stringify(names)}`);
    assert.ok(!names.includes("hidden"), `non-exported hidden leaked: ${JSON.stringify(names)}`);
  });
});

// ===========================================================================
// Passing regression suite: Round 2 verified invariants across TS/Go/Rust/Py
// ===========================================================================

test("Verified Round 2 invariants: standalone fields, complex TS/Go/Rust/Py signatures, doc/attr :line, concurrency & disk sync", async () => {
  await withWorkspace("r2inv", async ({ ws, rt }) => {
    setupTsProject(
      ws,
      {
        "src/mod.ts": [
          "/**",
          " * File header separated by blank line.",
          " */",
          "",
          "export function makeMulti(x: number): {",
          "  a: number;",
          "  b: string;",
          "} {",
          '  return { a: x, b: "" };',
          "}",
          "export function pick<T extends { a: number; b: string }>(obj: T): number {",
          "  return obj.a;",
          "}",
          "export const makeObj = (x: number): { a: number } => ({ a: x });",
          "export function listItems(): { id: number }[] {",
          "  return [];",
          "}",
          "export class Accessors {",
          "  private static _inst: Accessors;",
          "  static get instance(): Accessors { return Accessors._inst; }",
          "  async fetchData(): Promise<number> { return 42; }",
          "  get: number = 1;",
          "  set?: string;",
          "}",
          "/**",
          " * Multi-line JSDoc line 1",
          " * Multi-line JSDoc line 2",
          " */",
          "export function documented(): number {",
          "  return 9;",
          "}",
        ].join("\n") + "\n",
        "src/def_async.ts": "export default async (\n  x: number,\n): Promise<number> => x + 1;\n",
        "src/def_gen.ts": "export default <T extends Array<string>>(items: T) => items.length;\n",
      },
    );

    // TS signatures + accessors + default exports
    const tsOut = runC80(["outline", "src/mod.ts", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(tsOut.status, 0, tsOut.stdout + tsOut.stderr);
    const tsSyms = flattenOutline(tsOut.json.result.symbols);
    assert.strictEqual(
      tsSyms.find((s) => s.qualifiedName === "makeMulti").signature,
      "export function makeMulti(x: number): { a: number; b: string; }",
    );
    assert.strictEqual(
      tsSyms.find((s) => s.qualifiedName === "pick").signature,
      "export function pick<T extends { a: number; b: string }>(obj: T): number",
    );
    assert.strictEqual(
      tsSyms.find((s) => s.qualifiedName === "makeObj").signature,
      "export const makeObj = (x: number): { a: number } =>",
    );
    assert.strictEqual(
      tsSyms.find((s) => s.qualifiedName === "listItems").signature,
      "export function listItems(): { id: number }[]",
    );
    assert.strictEqual(tsSyms.find((s) => s.qualifiedName === "Accessors.instance").kind, "method");
    assert.strictEqual(tsSyms.find((s) => s.qualifiedName === "Accessors.get").kind, "field");
    assert.strictEqual(tsSyms.find((s) => s.qualifiedName === "Accessors.set").kind, "field");

    const defAsync = runC80(["outline", "src/def_async.ts", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(defAsync.json.result.symbols[0].kind, "function");
    assert.strictEqual(defAsync.json.result.symbols[0].signature, "export default async (x: number,): Promise<number> =>");
    const defGen = runC80(["outline", "src/def_gen.ts", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(defGen.json.result.symbols[0].kind, "function");
    assert.strictEqual(defGen.json.result.symbols[0].signature, "export default <T extends Array<string>>(items: T) =>");

    // F8: blank-separated header comment does NOT attach; interior JSDoc line DOES attach
    const hdrLine = runC80(["body", "src/mod.ts:2", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(hdrLine.status, 0, hdrLine.stdout + hdrLine.stderr);
    assert.strictEqual(hdrLine.json.result.kind, "header");
    assert.strictEqual(hdrLine.json.result.symbol, "<header>");
    assert.strictEqual(hdrLine.json.result.startLine, 1);
    assert.strictEqual(hdrLine.json.result.endLine, 3);
    const docInterior = runC80(["body", "src/mod.ts:26", "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(docInterior.status, 0, docInterior.stdout);
    assert.strictEqual(docInterior.json.result.symbol, "documented");
    assert.strictEqual(docInterior.json.result.startLine, 25);

    // Concurrent outline + body + live disk edit freshness
    fs.writeFileSync(
      path.join(ws, "src/def_async.ts"),
      "export default async (x: number): Promise<number> => x + 1;\nexport function addedLive(): number { return 7; }\n",
    );
    const [r1, r2, r3] = await Promise.all([
      runC80Async(["outline", "src/def_async.ts", "--json"], { cwd: ws, runtimeDir: rt }),
      runC80Async(["body", "src/def_async.ts::addedLive", "--json"], { cwd: ws, runtimeDir: rt }),
      runC80Async(["body", "src/mod.ts::Accessors.get", "--json"], { cwd: ws, runtimeDir: rt }),
    ]);
    assert.strictEqual(r1.status, 0);
    assert.strictEqual(r2.status, 0);
    assert.strictEqual(r2.json.result.symbol, "addedLive");
    assert.strictEqual(r3.status, 0);
    assert.strictEqual(r3.json.result.symbol, "Accessors.get");

    // Go multi-file package methods + inline struct param/return + new-file disk sync
    if (HAS_GO) {
      setupGoProject(ws, {
        "types.go": [
          "package p1badv",
          "",
          "type Server struct { Port int }",
          "func Transform(in struct{ A int }) struct{ B int } {",
          "\treturn struct{ B int }{B: in.A}",
          "}",
          "func Build(x int) struct {",
          "\tA int",
          "\tB string",
          "} {",
          '\treturn struct{ A int; B string }{A: x, B: "ok"}',
          "}",
        ].join("\n") + "\n",
        "methods.go": [
          "package p1badv",
          "",
          "// Start starts the server.",
          "func (s *Server) Start() int {",
          "\treturn s.Port",
          "}",
        ].join("\n") + "\n",
      });

      const goOut = runC80(["outline", "types.go", "methods.go", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(goOut.status, 0, goOut.stdout + goOut.stderr);
      const typesSyms = flattenOutline(goOut.json.result.results[0].result.symbols);
      assert.strictEqual(
        typesSyms.find((s) => s.qualifiedName === "Transform").signature,
        "func Transform(in struct{ A int }) struct{ B int }",
      );
      assert.strictEqual(
        typesSyms.find((s) => s.qualifiedName === "Build").signature,
        "func Build(x int) struct { A int B string }",
      );
      const startBody = runC80(["body", "methods.go::Server.Start", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(startBody.status, 0);
      assert.strictEqual(startBody.json.result.symbol, "Server.Start");

      // Brand-new Go file while warm
      fs.writeFileSync(path.join(ws, "added.go"), "package p1badv\n\nfunc AddedGo() int { return 3 }\n");
      const newGo = runC80(["outline", "added.go", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(newGo.status, 0);
      assert.ok(newGo.json.result.symbols.some((s) => s.qualifiedName === "AddedGo"));
    }

    // Python F9 multi-line def + # in params + r""" + ''' + multi-line @decorator
    if (HAS_PYTHON) {
      fs.writeFileSync(
        path.join(ws, "py_ok.py"),
        [
          "# File header separated by blank line",
          "",
          '__all__ = ("alpha", "beta", "tagged")',
          "",
          "def tag(**kwargs):",
          "    return lambda fn: fn",
          "",
          "def alpha(",
          "    x: int,  # param: with colon",
          '    y: str = "a:b",',
          ") -> int:",
          "    # note before raw docstring",
          '    r"""Raw docstring summary."""',
          "    return x",
          "",
          "def beta() -> int:",
          "    # note before single-quoted docstring",
          "    '''",
          "    Single quoted summary.",
          "    '''",
          "    return 2",
          "",
          "# Comment above multi-line decorator",
          "@tag(",
          '    name="v1",',
          ")",
          "def tagged(x: int) -> int:",
          "    return x",
        ].join("\n") + "\n",
      );

      const pyOut = runC80(["outline", "py_ok.py", "--exported", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(pyOut.status, 0, pyOut.stdout + pyOut.stderr);
      const pySyms = pyOut.json.result.symbols;
      assert.strictEqual(pySyms.find((s) => s.qualifiedName === "alpha").doc, "Raw docstring summary.");
      assert.strictEqual(pySyms.find((s) => s.qualifiedName === "beta").doc, "Single quoted summary.");
      const pyNoDoc = runC80(["body", "py_ok.py::tagged", "--no-doc", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(pyNoDoc.status, 0);
      assert.strictEqual(pyNoDoc.json.result.body.split("\n")[0], "@tag(");
      const pyAtDeco = runC80(["body", "py_ok.py:25", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(pyAtDeco.status, 0);
      assert.strictEqual(pyAtDeco.json.result.symbol, "tagged");
      const pyHdr = runC80(["body", "py_ok.py:1", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(pyHdr.status, 0, pyHdr.stdout + pyHdr.stderr);
      assert.strictEqual(pyHdr.json.result.kind, "header");
      assert.strictEqual(pyHdr.json.result.symbol, "<header>");
      assert.strictEqual(pyHdr.json.result.startLine, 1);
      assert.strictEqual(pyHdr.json.result.endLine, 1);
    }

    // Rust standalone field + where clause + interleaved /// + #[derive] + ///
    if (HAS_RUST) {
      setupRustProject(ws, {
        "src/lib.rs": [
          "pub struct OnlyField { pub timeout: u64 }",
          "",
          "pub fn transform<T, U>(input: T) -> U",
          "where",
          "    T: Into<U> + Clone,",
          "    U: Default,",
          "{",
          "    let _ = input.clone();",
          "    input.into()",
          "}",
          "",
          "/// Leading doc",
          "#[derive(",
          "    Debug,",
          "    Clone,",
          ")]",
          "/// Interleaved doc",
          "pub struct Interleaved {",
          "    pub a: i32,",
          "}",
        ].join("\n") + "\n",
      });

      const rsOnly = runC80(["body", "src/lib.rs::OnlyField::timeout", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(rsOnly.status, 0, rsOnly.stdout);
      assert.strictEqual(rsOnly.json.result.symbol, "OnlyField::timeout");
      assert.strictEqual(rsOnly.json.result.kind, "field");

      const rsOut = runC80(["outline", "src/lib.rs", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(rsOut.status, 0);
      assert.strictEqual(
        rsOut.json.result.symbols.find((s) => s.qualifiedName === "transform").signature,
        "pub fn transform<T, U>(input: T) -> U where T: Into<U> + Clone, U: Default,",
      );
      const rsAttrLine = runC80(["body", "src/lib.rs:14", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(rsAttrLine.status, 0);
      assert.strictEqual(rsAttrLine.json.result.symbol, "Interleaved");
      const rsNoDoc = runC80(["body", "src/lib.rs::Interleaved", "--no-doc", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(rsNoDoc.status, 0);
      assert.strictEqual(rsNoDoc.json.result.startLine, 13);
      assert.strictEqual(rsNoDoc.json.result.body.split("\n")[0], "#[derive(");
    }
  });
});
