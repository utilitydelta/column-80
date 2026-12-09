"use strict";

// Adversarial review tests for session-v83 Phase 2 (`c80 pack`), Round 3.
// Every test below empirically proves a genuine, reproducible defect in
// `src/cli/packCore.ts` (Loop 3 diff & regressions) against the frozen
// Phase 2 contract in `session-v83/goal.md`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p2c-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const CLI = path.join(REPO_ROOT, "dist", "c80.cjs");
const EXTRA_BIN = path.join(REPO_ROOT, "node_modules", ".bin");

const trackedDaemons = [];
const trackedDirs = [];

function hasBinary(bin, extraDirs = []) {
  const dirs = [...extraDirs, ...(process.env.PATH || "").split(path.delimiter)].filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, bin);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

const HAS_GOPLS = hasBinary("gopls");
const HAS_RUST_ANALYZER = hasBinary("rust-analyzer");

function runC80(args, cwd, rt, extraEnv = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      env: {
        ...process.env,
        C80_RUNTIME_DIR: rt,
        PATH: `${EXTRA_BIN}${path.delimiter}${process.env.PATH || ""}`,
        ...extraEnv,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 90_000,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? -1,
      stdout: err.stdout ? err.stdout.toString("utf8") : "",
      stderr: err.stderr ? err.stderr.toString("utf8") : "",
    };
  }
}

function mkProject(prefix, files, opts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const rt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c83-p2c-rt-")));
  trackedDirs.push(dir, rt);
  trackedDaemons.push({ dir, rt });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  if (opts.linkNodeModules) {
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(dir, "node_modules"));
  }
  return { dir, rt };
}

function stopDaemon(dir, rt) {
  try {
    runC80(["stop", "--root", dir], dir, rt);
  } catch {
    // best effort
  }
}

test.after(() => {
  for (const { dir, rt } of trackedDaemons) {
    stopDaemon(dir, rt);
  }
  for (const d of trackedDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

// ===========================================================================
// P2C-F1 [Rust]: neutralizeRustLifetimesForMask leaves Rust raw strings
// (`r#"..."#`, `br#"..."#`, `r"path\"`) and nested block comments
// (`/* /* */ */`) raw for `maskNonCode`, blanking subsequent body types
// to EOF and leaking fake PascalCase tokens from raw string contents.
// ===========================================================================

test(
  "P2C-F1 [Rust]: raw strings and nested block comments must not blank subsequent body types or leak fake types",
  { skip: !HAS_RUST_ANALYZER ? "rust-analyzer not installed" : false },
  async (t) => {
    const { dir, rt } = mkProject("c83-p2c-f1-rs-", {
      "Cargo.toml": [
        "[package]",
        'name = "p2c_f1_rs"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "src/lib.rs": [
        "pub struct Request { pub id: u32 }",
        "pub struct Response { pub ok: bool }",
        "pub struct Extra { pub n: i32 }",
        "",
        "pub fn with_multiline_raw_apostrophe<'a>(req: &'a Request) -> Response {",
        '    let _sql = r#"',
        "        SELECT 'ok",
        '    "#;',
        "    let _e = Extra { n: req.id as i32 };",
        "    Response { ok: true }",
        "}",
        "",
        "pub fn with_byte_raw_apostrophe(req: &Request) -> Response {",
        '    let _b = br#"',
        "        don't break",
        '    "#;',
        "    let _e = Extra { n: req.id as i32 };",
        "    Response { ok: true }",
        "}",
        "",
        "pub fn with_singleline_raw_same_line(req: &Request) -> Response {",
        '    let _ = (r#"hello"#, Extra { n: req.id as i32 });',
        "    Response { ok: true }",
        "}",
        "",
        "pub fn with_raw_trailing_backslash(req: &Request) -> Response {",
        '    let _p = r"C:\\";',
        "    let _e = Extra { n: req.id as i32 };",
        "    Response { ok: true }",
        "}",
        "",
        "pub fn with_multiline_raw_fake_type(req: &Request) -> Response {",
        '    let _doc = r#"',
        "        FakeRawType::Ghost",
        '    "#;',
        "    let _e = Extra { n: req.id as i32 };",
        "    Response { ok: true }",
        "}",
        "",
        "pub fn with_nested_block_comment(req: &Request) -> Response {",
        "    /* outer /* inner */ don't panic */",
        "    let _e = Extra { n: req.id as i32 };",
        "    Response { ok: true }",
        "}",
        "",
      ].join("\n"),
    });

    try {
      const pack = (fnName) => {
        const res = runC80(["pack", `src/lib.rs::${fnName}`, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, `${fnName} pack failed: ${res.stdout} ${res.stderr}`);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        return env.result;
      };

      await t.test("P2C-F1a: multi-line r#\"...\"# and br#\"...\"# containing apostrophe preserve body type Extra", () => {
        for (const fnName of ["with_multiline_raw_apostrophe", "with_byte_raw_apostrophe"]) {
          const r = pack(fnName);
          const names = r.shapes.map((s) => s.typeName);
          assert.ok(
            names.includes("Extra"),
            `${fnName} dropped body struct Extra after raw string apostrophe; got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(r.budget.dropped)}`,
          );
        }
      });

      await t.test("P2C-F1b: single-line r#\"...\"# on same line and r\"C:\\\\\" trailing backslash preserve body type Extra", () => {
        for (const fnName of ["with_singleline_raw_same_line", "with_raw_trailing_backslash"]) {
          const r = pack(fnName);
          const names = r.shapes.map((s) => s.typeName);
          assert.ok(
            names.includes("Extra"),
            `${fnName} dropped body struct Extra; got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(r.budget.dropped)}`,
          );
        }
      });

      await t.test("P2C-F1c: multi-line r#\"...\"# prose must not leak FakeRawType into budget.dropped", () => {
        const r = pack("with_multiline_raw_fake_type");
        const fakeDrops = r.budget.dropped.filter((d) => d.name === "FakeRawType");
        assert.deepStrictEqual(
          fakeDrops,
          [],
          `raw string text leaked FakeRawType into dropped: ${JSON.stringify(r.budget.dropped)}`,
        );
      });

      await t.test("P2C-F1d: nested Rust block comment containing apostrophe preserves body type Extra", () => {
        const r = pack("with_nested_block_comment");
        const names = r.shapes.map((s) => s.typeName);
        assert.ok(
          names.includes("Extra"),
          `with_nested_block_comment dropped body struct Extra; got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(r.budget.dropped)}`,
        );
      });
    } finally {
      stopDaemon(dir, rt);
    }
  },
);

// ===========================================================================
// P2C-F2 [TypeScript]: trimSignatureTail regression on `const f = function`
// returning a function type, plus inline object returns after `is`, `?`, and
// typed class arrow properties.
// ===========================================================================

test("P2C-F2 [TypeScript]: trimSignatureTail preserves return types across const function expressions, type predicates, conditionals, and typed class arrow fields", async (t) => {
  const { dir, rt } = mkProject(
    "c83-p2c-f2-ts-",
    {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "commonjs", strict: true },
        include: ["src/**/*.ts"],
      }),
      "src/types.ts": [
        "export interface Input { id: string; }",
        "export interface Mid { step: number; }",
        "export interface Output { result: string; }",
        "export interface Fallback { reason: string; }",
        "export interface OtherFallback { detail: number; }",
        "export interface Primary { value: number; }",
        "export interface Secondary { alt: boolean; }",
        "export interface Base { kind: string; }",
        "",
      ].join("\n"),
      "src/index.ts": [
        'import { Input, Mid, Output, Fallback, OtherFallback, Primary, Secondary, Base } from "./types";',
        "",
        "export const constFnExpr = function (x: Input): (y: Mid) => Output | Fallback {",
        "  return (_y) => ({ result: x.id });",
        "};",
        "",
        'export function typePred(x: unknown): x is { tag: "ok" } | Fallback | OtherFallback {',
        "  return x !== null;",
        "}",
        "",
        "export function condRet<T>(x: T): T extends Base ? { a: Primary } | Fallback : Secondary {",
        "  return null as any;",
        "}",
        "",
        "export class Svc {",
        "  run: (x: Input) => { p: Primary } | Fallback = (x) => ({ p: { value: x.id.length } });",
        "}",
        "",
      ].join("\n"),
    },
    { linkNodeModules: true },
  );

  try {
    const pack = (sym) => {
      const res = runC80(["pack", `src/index.ts::${sym}`, "--json"], dir, rt);
      assert.strictEqual(res.status, 0, `${sym} pack failed: ${res.stdout} ${res.stderr}`);
      const env = JSON.parse(res.stdout);
      assert.strictEqual(env.ok, true);
      return env.result;
    };

    await t.test("P2C-F2a: export const f = function(...): (...) => Output | Fallback mines Output (Loop 3 regression)", () => {
      const r = pack("constFnExpr");
      const names = r.shapes.map((s) => s.typeName);
      assert.ok(
        names.includes("Output"),
        `constFnExpr dropped Output from function-type return annotation; got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(r.budget.dropped)}`,
      );
    });

    await t.test("P2C-F2b: type predicate `x is { ... } | Fallback | OtherFallback` mines Fallback", () => {
      const r = pack("typePred");
      const names = r.shapes.map((s) => s.typeName);
      assert.ok(
        names.includes("Fallback"),
        `typePred dropped Fallback after inline object type predicate; got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(r.budget.dropped)}`,
      );
    });

    await t.test("P2C-F2c: conditional return `T extends Base ? { a: Primary } | Fallback : Secondary` mines Fallback", () => {
      const r = pack("condRet");
      const names = r.shapes.map((s) => s.typeName);
      assert.ok(
        names.includes("Fallback"),
        `condRet dropped Fallback after conditional inline object return; got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(r.budget.dropped)}`,
      );
    });

    await t.test("P2C-F2d: typed class arrow property `run: (x: Input) => { p: Primary } | Fallback = ...` mines Fallback", () => {
      const r = pack("Svc.run");
      const names = r.shapes.map((s) => s.typeName);
      assert.ok(
        names.includes("Fallback"),
        `Svc.run dropped Fallback after typed class property inline object return; got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(r.budget.dropped)}`,
      );
    });
  } finally {
    stopDaemon(dir, rt);
  }
});

// ===========================================================================
// P2C-F3: Shape deduplication bugs (`seenLocalDefNames` & `seenRootKeys`):
//   P2C-F3a: Cross-package/cross-file transitive def in `Wrapper` silently
//            drops distinct local parameter type `Meta` (Go & TypeScript).
//   P2C-F3b: Loop 3 `seenRootKeys` regression emits Go qualified nested type
//            `alpha.Shared` twice verbatim when both `alpha.Holder` and
//            `alpha.Shared` are parameters.
// ===========================================================================

test(
  "P2C-F3a [Go] & P2C-F3b [Go]: transitive cross-package defs must not mask local types, and shared qualified nested defs must not duplicate",
  { skip: !HAS_GOPLS ? "gopls not installed" : false },
  async (t) => {
    const { dir, rt } = mkProject("c83-p2c-f3-go-", {
      "go.mod": "module example.com/p2cf3go\n\ngo 1.21\n",
      "alpha/alpha.go": [
        "package alpha",
        "",
        "type Meta struct {",
        "\tAlphaTag string",
        "}",
        "",
        "type Shared struct {",
        "\tCode int",
        "}",
        "",
        "type Holder struct {",
        "\tS Shared",
        "}",
        "",
      ].join("\n"),
      "main.go": [
        "package main",
        "",
        'import "example.com/p2cf3go/alpha"',
        "",
        "type Meta struct {",
        "\tLocalFlag bool",
        "}",
        "",
        "type Wrapper struct {",
        "\tRemote alpha.Meta",
        "}",
        "",
        "func ProcessLocalAndWrapped(w Wrapper, m Meta) bool {",
        "\treturn m.LocalFlag && len(w.Remote.AlphaTag) > 0",
        "}",
        "",
        "func ProcessHolderAndShared(h alpha.Holder, s alpha.Shared) int {",
        "\treturn h.S.Code + s.Code",
        "}",
        "",
        "func main() {}",
        "",
      ].join("\n"),
    });

    try {
      await t.test("P2C-F3a [Go]: Wrapper's transitive alpha.Meta must not silently drop local main.Meta", () => {
        const res = runC80(["pack", "main.go::ProcessLocalAndWrapped", "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stdout + res.stderr);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const allBlocks = env.result.shapes.map((s) => s.block).join("\n\n");
        assert.ok(
          allBlocks.includes("LocalFlag"),
          `local main.Meta (LocalFlag) was silently dropped after Wrapper pulled in alpha.Meta; shapes=${JSON.stringify(env.result.shapes)} dropped=${JSON.stringify(env.result.budget.dropped)}`,
        );
      });

      await t.test("P2C-F3b [Go]: alpha.Shared already emitted inside alpha.Holder must not be duplicated verbatim", () => {
        const res = runC80(["pack", "main.go::ProcessHolderAndShared", "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stdout + res.stderr);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const sharedDefs = env.result.shapes
          .flatMap((s) => s.defs)
          .filter((d) => d.name === "Shared");
        assert.strictEqual(
          sharedDefs.length,
          1,
          `expected Shared def once across shapes (goal.md:231), got ${sharedDefs.length}: ${JSON.stringify(env.result.shapes)}`,
        );
      });
    } finally {
      stopDaemon(dir, rt);
    }
  },
);

test("P2C-F3a [TypeScript]: Wrapper's transitive remote Meta must not silently drop target file's local Meta", async () => {
  const { dir, rt } = mkProject(
    "c83-p2c-f3-ts-",
    {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "commonjs", strict: true },
        include: ["src/**/*.ts"],
      }),
      "src/remote.ts": "export interface Meta {\n  remoteTag: string;\n}\n",
      "src/wrap.ts": 'import { Meta } from "./remote";\nexport interface Wrapper {\n  remote: Meta;\n}\n',
      "src/index.ts": [
        'import { Wrapper } from "./wrap";',
        "",
        "export interface Meta {",
        "  localFlag: boolean;",
        "}",
        "",
        "export function processLocalAndWrapped(w: Wrapper, m: Meta): boolean {",
        "  return m.localFlag && w.remote.remoteTag.length > 0;",
        "}",
        "",
      ].join("\n"),
    },
    { linkNodeModules: true },
  );

  try {
    const res = runC80(["pack", "src/index.ts::processLocalAndWrapped", "--json"], dir, rt);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const env = JSON.parse(res.stdout);
    assert.strictEqual(env.ok, true);
    const allBlocks = env.result.shapes.map((s) => s.block).join("\n\n");
    assert.ok(
      allBlocks.includes("localFlag"),
      `local src/index.ts Meta (localFlag) was silently dropped after Wrapper pulled in src/remote.ts Meta; shapes=${JSON.stringify(env.result.shapes)} dropped=${JSON.stringify(env.result.budget.dropped)}`,
    );
  } finally {
    stopDaemon(dir, rt);
  }
});
