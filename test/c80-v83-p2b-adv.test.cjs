"use strict";

// Adversarial review tests for session-v83 Phase 2 (`c80 pack`), Round 2.
// Every test below proves a concrete, empirically reproduced defect against
// the frozen Phase 2 contract in `session-v83/goal.md` and Loop 2 fixes.
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p2b-adv.test.cjs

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
const HAS_PYRIGHT = hasBinary("pyright-langserver", [EXTRA_BIN]);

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
  const rt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c83-p2b-rt-")));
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
// P2B-F1 [Go]: Distinct Go types with identical struct body (alpha.Meta vs
// beta.Meta and alpha.Meta vs local main.Meta) must NOT be silently dropped
// by `seenDefSignatures` (which loses `definedIn`, `importLine`, and distinct
// receiver methods).
// ===========================================================================

test(
  "P2B-F1 [Go]: distinct Go types with byte-identical struct bodies must preserve both shapes and their distinct methods",
  { skip: !HAS_GOPLS && "gopls not on PATH" },
  async (t) => {
    const { dir, rt } = mkProject("c83-p2b-f1-", {
      "go.mod": "module example.com/p2bf1\n\ngo 1.22\n",
      "alpha/meta.go": [
        "package alpha",
        "",
        "type Meta struct {",
        "\tID int",
        "}",
        "",
        'func (m *Meta) AlphaOnly() string { return "alpha" }',
        "",
      ].join("\n"),
      "beta/meta.go": [
        "package beta",
        "",
        "type Meta struct {",
        "\tID int",
        "}",
        "",
        'func (m *Meta) BetaOnly() string { return "beta" }',
        "",
      ].join("\n"),
      "main.go": [
        "package main",
        "",
        "import (",
        '\t"example.com/p2bf1/alpha"',
        '\t"example.com/p2bf1/beta"',
        ")",
        "",
        "type Meta struct {",
        "\tID int",
        "}",
        "",
        'func (m *Meta) LocalOnly() string { return "local" }',
        "",
        "func CompareIdentical(a alpha.Meta, b beta.Meta) bool {",
        "\treturn a.ID == b.ID",
        "}",
        "",
        "func CompareCrossAndLocal(a alpha.Meta, b Meta) bool {",
        "\treturn a.ID == b.ID",
        "}",
        "",
      ].join("\n"),
    });

    try {
      await t.test("P2B-F1a: alpha.Meta and beta.Meta with identical struct fields both survive with distinct definedIn and methods", () => {
        const res = runC80(["pack", "main.go::CompareIdentical", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const shapes = env.result.shapes;
        const alphaShape = shapes.find((s) => s.definedIn === path.join(dir, "alpha", "meta.go"));
        const betaShape = shapes.find((s) => s.definedIn === path.join(dir, "beta", "meta.go"));
        assert.ok(alphaShape, `expected alpha/meta.go shape; got ${JSON.stringify(shapes)}`);
        assert.ok(betaShape, `expected beta/meta.go shape (silently dropped by seenDefSignatures); got ${JSON.stringify(shapes)}`);
        assert.ok(alphaShape.block.includes("AlphaOnly"), `alpha.Meta missing AlphaOnly method:\n${alphaShape.block}`);
        assert.ok(betaShape.block.includes("BetaOnly"), `beta.Meta missing BetaOnly method:\n${betaShape.block}`);
      });

      await t.test("P2B-F1b: cross-package alpha.Meta and same-package local Meta with identical struct fields both survive with distinct methods", () => {
        const res = runC80(["pack", "main.go::CompareCrossAndLocal", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const shapes = env.result.shapes;
        const alphaShape = shapes.find((s) => s.definedIn === path.join(dir, "alpha", "meta.go"));
        const localShape = shapes.find((s) => s.definedIn === path.join(dir, "main.go"));
        assert.ok(alphaShape, `expected alpha/meta.go shape; got ${JSON.stringify(shapes)}`);
        assert.ok(localShape, `expected local main.go Meta shape (silently dropped by seenDefSignatures); got ${JSON.stringify(shapes)}`);
        assert.ok(alphaShape.block.includes("AlphaOnly"), `alpha.Meta missing AlphaOnly method:\n${alphaShape.block}`);
        assert.ok(localShape.block.includes("LocalOnly"), `local Meta missing LocalOnly method:\n${localShape.block}`);
      });
    } finally {
      stopDaemon(dir, rt);
    }
  },
);

// ===========================================================================
// P2B-F2 [Go]: Unaliased Go imports whose `package` clause differs from the
// directory name (including hyphenated dirs like `my-opts` -> `package myopts`)
// must qualify cleanly instead of falling back to bare names that collide as
// false `ambiguous` or silently lose to a same-named local type.
// ===========================================================================

test(
  "P2B-F2 [Go]: unaliased imports whose package clause differs from directory name must qualify and resolve cleanly",
  { skip: !HAS_GOPLS && "gopls not on PATH" },
  async (t) => {
    const { dir, rt } = mkProject("c83-p2b-f2-", {
      "go.mod": "module example.com/p2bf2\n\ngo 1.22\n",
      "dir_alpha/policy.go": [
        "package realcfg",
        "",
        "type Policy struct {",
        "\tRealRule string",
        "}",
        "",
      ].join("\n"),
      "other/policy.go": [
        "package other",
        "",
        "type Policy struct {",
        "\tOtherRule string",
        "}",
        "",
      ].join("\n"),
      "my-opts/flag.go": [
        "package myopts",
        "",
        "type Flag struct {",
        "\tEnabled bool",
        "}",
        "",
      ].join("\n"),
      "alt/flag.go": [
        "package alt",
        "",
        "type Flag struct {",
        "\tAltCode int",
        "}",
        "",
      ].join("\n"),
      "main.go": [
        "package main",
        "",
        "import (",
        '\t"example.com/p2bf2/dir_alpha"',
        '\t"example.com/p2bf2/my-opts"',
        ")",
        "",
        "func UseDiffPkg(p realcfg.Policy) string {",
        "\treturn p.RealRule",
        "}",
        "",
        "func UseHyphenDir(f myopts.Flag) bool {",
        "\treturn f.Enabled",
        "}",
        "",
      ].join("\n"),
      "local_shadow/use.go": [
        "package localshadow",
        "",
        'import "example.com/p2bf2/dir_alpha"',
        "",
        "type Policy struct {",
        "\tLocalRule string",
        "}",
        "",
        "func UseLocalAndDiffPkg(a realcfg.Policy, b Policy) string {",
        "\treturn a.RealRule + b.LocalRule",
        "}",
        "",
      ].join("\n"),
    });

    try {
      await t.test("P2B-F2a: package clause != dir name (dir_alpha -> package realcfg) resolves without false ambiguous", () => {
        const res = runC80(["pack", "main.go::UseDiffPkg", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const shape = env.result.shapes.find((s) => s.definedIn === path.join(dir, "dir_alpha", "policy.go"));
        assert.ok(
          shape && shape.block.includes("RealRule"),
          `expected dir_alpha realcfg.Policy (RealRule) in shapes; got shapes=${JSON.stringify(env.result.shapes)} dropped=${JSON.stringify(env.result.budget.dropped)}`,
        );
        assert.strictEqual(
          env.result.budget.dropped.some((d) => d.cause === "ambiguous"),
          false,
          `must not emit false ambiguous drop; got ${JSON.stringify(env.result.budget.dropped)}`,
        );
      });

      await t.test("P2B-F2b: hyphenated dir name (my-opts -> package myopts) resolves without false ambiguous", () => {
        const res = runC80(["pack", "main.go::UseHyphenDir", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const shape = env.result.shapes.find((s) => s.definedIn === path.join(dir, "my-opts", "flag.go"));
        assert.ok(
          shape && shape.block.includes("Enabled"),
          `expected my-opts myopts.Flag (Enabled) in shapes; got shapes=${JSON.stringify(env.result.shapes)} dropped=${JSON.stringify(env.result.budget.dropped)}`,
        );
        assert.strictEqual(
          env.result.budget.dropped.some((d) => d.cause === "ambiguous"),
          false,
          `must not emit false ambiguous drop; got ${JSON.stringify(env.result.budget.dropped)}`,
        );
      });

      await t.test("P2B-F2c: package clause != dir name alongside same-named local Policy resolves BOTH types", () => {
        const res = runC80(["pack", "local_shadow/use.go::UseLocalAndDiffPkg", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const remote = env.result.shapes.find((s) => s.definedIn === path.join(dir, "dir_alpha", "policy.go"));
        const local = env.result.shapes.find((s) => s.definedIn === path.join(dir, "local_shadow", "use.go"));
        assert.ok(
          remote && remote.block.includes("RealRule"),
          `expected remote realcfg.Policy (RealRule); got shapes=${JSON.stringify(env.result.shapes)}`,
        );
        assert.ok(
          local && local.block.includes("LocalRule"),
          `expected local Policy (LocalRule); got shapes=${JSON.stringify(env.result.shapes)}`,
        );
      });
    } finally {
      stopDaemon(dir, rt);
    }
  },
);

// ===========================================================================
// P2B-F3 [Rust]: Lifetimes ('a, 'static) in `trimSignatureTail` must NOT be
// parsed as single-quoted string literals, which leaks single-line body code
// into `signature`, causes `pathQualifiersIn(signature)` to ban body enums,
// and emits spurious `not-found` drops for enum variants.
// ===========================================================================

test(
  "P2B-F3 [Rust]: lifetimes in single-line functions must not leak body into signature or ban body enums",
  { skip: !HAS_RUST_ANALYZER && "rust-analyzer not on PATH" },
  async (t) => {
    const { dir, rt } = mkProject("c83-p2b-f3-", {
      "Cargo.toml": '[package]\nname = "p2bf3"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub struct InputBuf {",
        "    pub len: usize,",
        "}",
        "pub struct OutputItem {",
        "    pub val: u32,",
        "}",
        "pub enum Kind {",
        "    Fast,",
        "    Slow,",
        "}",
        "",
        "pub fn peek_static(buf: &'static InputBuf) -> OutputItem { let _ = Kind::Fast; OutputItem { val: buf.len as u32 } }",
        "pub fn peek_lifetime<'a>(buf: &'a InputBuf) -> OutputItem { let _ = Kind::Fast; OutputItem { val: buf.len as u32 } }",
        "",
      ].join("\n"),
    });

    try {
      await t.test("P2B-F3a: &'static lifetime preserves body enum Kind and avoids spurious Fast not-found drop", () => {
        const res = runC80(["pack", "src/lib.rs::peek_static", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const names = env.result.shapes.map((s) => s.typeName);
        assert.ok(
          names.includes("Kind"),
          `expected Kind in shapes (banned by leaked body in signature); got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(env.result.budget.dropped)}`,
        );
        assert.strictEqual(
          env.result.budget.dropped.some((d) => d.name === "Fast"),
          false,
          `enum variant Fast must not leak into dropped; got ${JSON.stringify(env.result.budget.dropped)}`,
        );
      });

      await t.test("P2B-F3b: <'a>(buf: &'a InputBuf) preserves body enum Kind and avoids spurious Fast not-found drop", () => {
        const res = runC80(["pack", "src/lib.rs::peek_lifetime", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const env = JSON.parse(res.stdout);
        assert.strictEqual(env.ok, true);
        const names = env.result.shapes.map((s) => s.typeName);
        assert.ok(
          names.includes("Kind"),
          `expected Kind in shapes (banned by leaked body in signature); got shapes=${JSON.stringify(names)} dropped=${JSON.stringify(env.result.budget.dropped)}`,
        );
        assert.strictEqual(
          env.result.budget.dropped.some((d) => d.name === "Fast"),
          false,
          `enum variant Fast must not leak into dropped; got ${JSON.stringify(env.result.budget.dropped)}`,
        );
      });
    } finally {
      stopDaemon(dir, rt);
    }
  },
);

// ===========================================================================
// P2B-F4 [TS / Go / Python]: Signature slicing drops referenced types in
// (a) TypeScript inline object return types, (b) Go multi-line inline
// `struct{}` / `interface{}` return types, and (c) Python multi-line
// decorators containing a colon (e.g., `lambda`).
// ===========================================================================

test("P2B-F4a [TypeScript]: inline object return types (arrow, nested union, multi-line) mine all union return types", async (t) => {
  const { dir, rt } = mkProject(
    "c83-p2b-f4a-",
    {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
        include: ["src/**/*.ts"],
      }),
      "src/types.ts": [
        "export interface Req { id: string; }",
        "export interface PrimaryItem { p: number; }",
        "export interface SecondaryItem { s: string; }",
        "export interface FallbackItem { f: string; }",
        "",
      ].join("\n"),
      "src/app.ts": [
        'import { Req, PrimaryItem, SecondaryItem, FallbackItem } from "./types";',
        "",
        "export const arrowObjRetUnion = (req: Req): { item: PrimaryItem } | FallbackItem => ({ f: req.id });",
        "",
        "export function singleObjNestedUnion(req: Req): { item: PrimaryItem | SecondaryItem } | FallbackItem {",
        "  return { f: req.id };",
        "}",
        "",
        "export function multilineObjRet(req: Req): {",
        "  item: PrimaryItem;",
        "  alt: SecondaryItem | FallbackItem;",
        "} {",
        "  return { item: { p: 1 }, alt: { f: req.id } };",
        "}",
        "",
      ].join("\n"),
    },
    { linkNodeModules: true },
  );

  try {
    await t.test("arrow with inline object return + outer union mines FallbackItem", () => {
      const res = runC80(["pack", "src/app.ts::arrowObjRetUnion", "--root", dir, "--json"], dir, rt);
      assert.strictEqual(res.status, 0, res.stderr || res.stdout);
      const names = JSON.parse(res.stdout).result.shapes.map((s) => s.typeName);
      assert.ok(names.includes("FallbackItem"), `expected FallbackItem in shapes; got ${JSON.stringify(names)}`);
    });

    await t.test("function with inline object return containing union mines SecondaryItem", () => {
      const res = runC80(["pack", "src/app.ts::singleObjNestedUnion", "--root", dir, "--json"], dir, rt);
      assert.strictEqual(res.status, 0, res.stderr || res.stdout);
      const names = JSON.parse(res.stdout).result.shapes.map((s) => s.typeName);
      assert.ok(names.includes("SecondaryItem"), `expected SecondaryItem in shapes; got ${JSON.stringify(names)}`);
    });

    await t.test("function with multi-line inline object return mines FallbackItem", () => {
      const res = runC80(["pack", "src/app.ts::multilineObjRet", "--root", dir, "--json"], dir, rt);
      assert.strictEqual(res.status, 0, res.stderr || res.stdout);
      const names = JSON.parse(res.stdout).result.shapes.map((s) => s.typeName);
      assert.ok(names.includes("FallbackItem"), `expected FallbackItem in shapes; got ${JSON.stringify(names)}`);
    });
  } finally {
    stopDaemon(dir, rt);
  }
});

test(
  "P2B-F4b [Go]: multi-line inline struct{} and interface{} return types mine referenced field/method types",
  { skip: !HAS_GOPLS && "gopls not on PATH" },
  async (t) => {
    const { dir, rt } = mkProject("c83-p2b-f4b-", {
      "go.mod": "module example.com/p2bf4b\n\ngo 1.22\n",
      "main.go": [
        "package main",
        "",
        "type Input struct { X int }",
        "type Output struct { Y string }",
        "",
        "func MultilineInlineStructRet(in Input) struct {",
        "\tExtra Output",
        "} {",
        "\treturn struct{ Extra Output }{}",
        "}",
        "",
        "func MultilineInlineInterfaceRet(in Input) interface {",
        "\tDo(o Output)",
        "} {",
        "\treturn nil",
        "}",
        "",
      ].join("\n"),
    });

    try {
      await t.test("multi-line inline struct return mines Output", () => {
        const res = runC80(["pack", "main.go::MultilineInlineStructRet", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const names = JSON.parse(res.stdout).result.shapes.map((s) => s.typeName);
        assert.ok(names.includes("Output"), `expected Output in shapes; got ${JSON.stringify(names)}`);
      });

      await t.test("multi-line inline interface return mines Output", () => {
        const res = runC80(["pack", "main.go::MultilineInlineInterfaceRet", "--root", dir, "--json"], dir, rt);
        assert.strictEqual(res.status, 0, res.stderr || res.stdout);
        const names = JSON.parse(res.stdout).result.shapes.map((s) => s.typeName);
        assert.ok(names.includes("Output"), `expected Output in shapes; got ${JSON.stringify(names)}`);
      });
    } finally {
      stopDaemon(dir, rt);
    }
  },
);

test(
  "P2B-F4c [Python]: multi-line decorator with colon (lambda) must not truncate def signature or drop parameter/return union types",
  { skip: !HAS_PYRIGHT && "pyright-langserver not found" },
  () => {
    const { dir, rt } = mkProject("c83-p2b-f4c-", {
      "models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class OrderReq:",
        "    id: str",
        "",
        "@dataclass",
        "class OrderRes:",
        "    ok: bool",
        "",
        "@dataclass",
        "class FallbackRes:",
        "    reason: str",
        "",
      ].join("\n"),
      "app.py": [
        "from models import OrderReq, OrderRes, FallbackRes",
        "",
        "def retry(predicate):",
        "    def wrap(fn):",
        "        return fn",
        "    return wrap",
        "",
        "@retry(",
        "    predicate=lambda err: err is not None,",
        ")",
        "def with_multiline_dec(",
        "    reqs: list[OrderReq],",
        ") -> OrderRes | FallbackRes:",
        '    """Handle order under multi-line decorator."""',
        "    return OrderRes(ok=len(reqs) > 0)",
        "",
      ].join("\n"),
    });

    try {
      const res = runC80(["pack", "app.py::with_multiline_dec", "--root", dir, "--json"], dir, rt);
      assert.strictEqual(res.status, 0, res.stderr || res.stdout);
      const env = JSON.parse(res.stdout);
      assert.strictEqual(env.ok, true);
      const names = env.result.shapes.map((s) => s.typeName);
      assert.ok(names.includes("OrderReq"), `expected OrderReq in shapes; got ${JSON.stringify(names)}`);
      assert.ok(names.includes("OrderRes"), `expected OrderRes in shapes; got ${JSON.stringify(names)}`);
      assert.ok(names.includes("FallbackRes"), `expected FallbackRes in shapes; got ${JSON.stringify(names)}`);
    } finally {
      stopDaemon(dir, rt);
    }
  },
);
