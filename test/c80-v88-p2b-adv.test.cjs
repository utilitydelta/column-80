"use strict";

/**
 * Phase 2 Adversarial Review (Loop 2) — Session 4D (`c80` v0.5.0).
 *
 * Empirically verified failing RED reproductions (`P2b-F1` .. `P2b-F6`) auditing
 * all 12 Loop 2 fixes (`P2-F1` .. `P2-F12`) and the full Phase 2 diff against
 * `session-v88/goal.md` (Sections 3, 4, 5 & Amendments 1-2):
 *   - P2b-F1: TS regex-vs-division lexer bugs in `outlineCore.ts` &
 *             `verbatimWindows.ts` (postfix non-null `x! / 2` and control-flow
 *             `if (cond) /regex/`)
 *   - P2b-F2: `c80 body --budget` false `"imports omitted by --budget"` footer
 *             on 1-line & `--context` truncation and invalid `symbolStartLine > endLine`
 *   - P2b-F3: Batched `c80 shape` dangling `// <Type> (shown above)` after
 *             Phase 1 trim, item-0 starvation on 55-type batches, and unbounded
 *             explicit `--budget 150` batches
 *   - P2b-F4: Rust `c80 body` chained aliased `pub use` re-exports,
 *             `pub use mod::{self, Item}` module re-exports, and macro string
 *             literal false positives
 *   - P2b-F5: `c80 outline` leaking multi-line private TS imports and dropping
 *             same-line `import`/`use` + exported declarations under `--exported`
 *   - P2b-F6: `callersCore.ts` `isImportLine` suppressing Python multi-line
 *             `raise ... from call()` sites and failing to classify Rust `pub use`
 *             as an import line
 *
 * Every TS fixture passes `tsc --noEmit` (`strict: true`); every Rust fixture
 * passes `cargo check`; every Python fixture passes `python3 -m py_compile`.
 * Every test uses an isolated `0700` `C80_RUNTIME_DIR` (< 100-byte socket path)
 * and stops `c80d` in `finally`.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_MODULES = path.join(REPO_ROOT, "node_modules");
const TSC_BIN = path.join(NODE_MODULES, ".bin", "tsc");

function hasCmd(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000 });
  return res.status === 0;
}

const HAS_RUST = hasCmd("cargo") && hasCmd("rust-analyzer");
const HAS_PYTHON = hasCmd("python3");

function runC80(args, { cwd, runtimeDir }) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: { ...process.env, C80_RUNTIME_DIR: runtimeDir },
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  let json;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = undefined;
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    json,
  };
}

async function withWorkspace(prefix, fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `c80b-${prefix}-`));
  const rt = path.join(base, "r");
  fs.mkdirSync(rt, { mode: 0o700 });
  const ws = path.join(base, "w");
  fs.mkdirSync(ws, { recursive: true });
  assert.ok(
    Buffer.byteLength(path.join(rt, "1234567890abcdef.sock"), "utf8") < 100,
    "runtime socket path must stay < 100 bytes",
  );
  try {
    return await fn({ ws, rt, c80: (args, cwd = ws) => runC80(args, { cwd, runtimeDir: rt }) });
  } finally {
    try {
      runC80(["stop"], { cwd: ws, runtimeDir: rt });
    } catch {
      // best effort cleanup
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function setupTsProject(ws, files) {
  fs.symlinkSync(NODE_MODULES, path.join(ws, "node_modules"), "dir");
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      },
      null,
      2,
    ),
    ...files,
  });
  const chk = spawnSync(TSC_BIN, ["--noEmit", "-p", path.join(ws, "tsconfig.json")], {
    cwd: ws,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.strictEqual(chk.status, 0, `TS fixture failed tsc --noEmit:\n${chk.stdout}\n${chk.stderr}`);
}

function assertCargoCheck(ws, extraArgs = [], cwd = ws) {
  const chk = spawnSync("cargo", ["check", ...extraArgs], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.strictEqual(chk.status, 0, `Rust fixture failed cargo check ${extraArgs.join(" ")}:\n${chk.stderr}`);
}

function assertPythonSyntax(ws, relFiles) {
  const absFiles = relFiles.map((f) => path.join(ws, f));
  const chk = spawnSync("python3", ["-m", "py_compile", ...absFiles], {
    cwd: ws,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.strictEqual(chk.status, 0, `Python fixture failed py_compile:\n${chk.stderr}`);
}

// ===========================================================================
// P2b-F1 [HIGH] — P2-F1 & P2-F11 (`src/cli/outlineCore.ts`, `src/cli/verbatimWindows.ts`)
// TS/JS regex-vs-division lexing mishandles:
//   (a) postfix non-null assertion `x! / 2`: `!` unconditionally sets
//       `allowRegex = true`, turning division `/ 2 ... /` into a regex literal
//       that swallows `{`, `}`, `(`, or `)` — dropping barrel re-exports in
//       `outlineCore.ts` (including inside `${...}` templates) and clipping or
//       over-extending calls in `verbatimWindows.ts`
//   (b) control-flow `if (cond) /regex/`: `)` unconditionally sets
//       `allowRegex = false`, letting `/[{]/` corrupt `braceDepth` in
//       `outlineCore.ts` and `/[(]/` over-extend single-line calls in
//       `verbatimWindows.ts`
// ===========================================================================
test("P2b-F1 [TS Lexer / outlineCore + verbatimWindows]: postfix non-null `x! / 2` and control-flow `if (cond) /regex/` must not corrupt delimiter balance", async (t) => {
  await withWorkspace("f1", async ({ ws, c80 }) => {
    setupTsProject(ws, {
      "src/a.ts": "export const Alpha = 1;\n",
      "src/nonnull_barrel.ts": [
        "function make(o: { a: number }, b: number): number { return o.a + b; }",
        "export function calc(x?: number, y?: number): number {",
        "  return make({ a: x! / 2 }, y! / 3);",
        "}",
        'export { Alpha } from "./a";',
      ].join("\n") + "\n",
      "src/tpl_nonnull_barrel.ts": [
        "function make(o: { a: number }, b: number): number { return o.a + b; }",
        "export function tpl(x?: number, y?: number): string {",
        "  return `${make({ a: x! / 2 }, y! / 3)}`;",
        "}",
        'export { Alpha } from "./a";',
      ].join("\n") + "\n",
      "src/ifregex_barrel.ts": [
        "export function check(cond: boolean, s: string): boolean {",
        "  if (cond) /[{]/.test(s);",
        "  return cond;",
        "}",
        'export { Alpha } from "./a";',
      ].join("\n") + "\n",
      "src/target.ts": [
        "export function target(a: number, b: number, c?: number, d?: number): number { return a + b + (c ?? 0) + (d ?? 0); }",
        "export function tagStr(s: string): string { return s; }",
      ].join("\n") + "\n",
      "src/callers.ts": [
        'import { target, tagStr } from "./target";',
        "function helper(n: number): number { return n; }",
        "export function multiClip(x?: number, y?: number): number {",
        "  return target(",
        "    x! / 2, helper(y! / 3),",
        "    10,",
        "    20,",
        "  );",
        "}",
        "export function singleExtend(x?: number, y?: number): number {",
        "  const r = target(helper(x! / 2), y! / 3);",
        "  const p1 = 1;",
        "  const p2 = 2;",
        "  const p3 = 3;",
        "  const p4 = 4;",
        "  const p5 = 5;",
        "  return r + p1 + p2 + p3 + p4 + p5;",
        "}",
        "export function ifRegexExtend(cond: boolean, s: string): boolean {",
        "  if (cond) /[(]/.test(tagStr(s));",
        "  const q1 = 1;",
        "  const q2 = 2;",
        "  const q3 = 3;",
        "  const q4 = 4;",
        "  return q1 + q2 + q3 + q4 > 0;",
        "}",
      ].join("\n") + "\n",
    });

    await t.test("P2b-F1a [outline]: postfix `x! / 2` (plain and inside template `${...}`) must not drop subsequent barrel re-exports", () => {
      const o1 = c80(["outline", "src/nonnull_barrel.ts", "--json"]);
      assert.strictEqual(o1.status, 0, o1.stdout + o1.stderr);
      assert.ok(
        o1.json.result.symbols.some((s) => s.kind === "reexport" && s.signature.includes("Alpha")),
        `x! / 2 division corrupted braceDepth and dropped barrel re-export: ${JSON.stringify(o1.json.result.symbols)}`,
      );

      const o2 = c80(["outline", "src/tpl_nonnull_barrel.ts", "--json"]);
      assert.strictEqual(o2.status, 0, o2.stdout + o2.stderr);
      assert.ok(
        o2.json.result.symbols.some((s) => s.kind === "reexport" && s.signature.includes("Alpha")),
        `template \${... x! / 2 ...} swallowed rest of file and dropped barrel re-export: ${JSON.stringify(o2.json.result.symbols)}`,
      );
    });

    await t.test("P2b-F1b [outline]: `if (cond) /[{]/.test(s);` must not corrupt braceDepth and drop subsequent barrel re-exports", () => {
      const o3 = c80(["outline", "src/ifregex_barrel.ts", "--json"]);
      assert.strictEqual(o3.status, 0, o3.stdout + o3.stderr);
      assert.ok(
        o3.json.result.symbols.some((s) => s.kind === "reexport" && s.signature.includes("Alpha")),
        `if (cond) /[{]/ corrupted braceDepth and dropped barrel re-export: ${JSON.stringify(o3.json.result.symbols)}`,
      );
    });

    await t.test("P2b-F1c [verbatimWindows]: `x! / 2` and `if (cond) /[(]/` must neither clip multi-line calls nor over-extend single-line calls", () => {
      const c1 = c80(["callers", "src/target.ts::target", "--usages", "--context", "0", "--json"]);
      assert.strictEqual(c1.status, 0, c1.stdout + c1.stderr);
      const multiWin = c1.json.result.usages.find((u) => u.startLine === 4);
      const singleWin = c1.json.result.usages.find((u) => u.startLine === 11);
      assert.ok(multiWin, `missing multi-line usage at line 4: ${JSON.stringify(c1.json.result.usages)}`);
      assert.strictEqual(
        multiWin.endLine,
        8,
        `x! / 2 division must not clip multi-line call early; got lines ${multiWin.startLine}-${multiWin.endLine}:\n${multiWin.text}`,
      );
      assert.ok(singleWin, `missing single-line usage at line 11: ${JSON.stringify(c1.json.result.usages)}`);
      assert.strictEqual(
        singleWin.endLine,
        11,
        `single-line target(helper(x! / 2), y! / 3) must not spuriously extend past line 11; got lines ${singleWin.startLine}-${singleWin.endLine}`,
      );

      const c2 = c80(["callers", "src/target.ts::tagStr", "--usages", "--context", "0", "--json"]);
      assert.strictEqual(c2.status, 0, c2.stdout + c2.stderr);
      const ifWin = c2.json.result.usages.find((u) => u.startLine === 20);
      assert.ok(ifWin, `missing single-line usage at line 20: ${JSON.stringify(c2.json.result.usages)}`);
      assert.strictEqual(
        ifWin.endLine,
        20,
        `single-line if (cond) /[(]/.test(tagStr(s)) must not spuriously extend past line 20; got lines ${ifWin.startLine}-${ifWin.endLine}`,
      );
    });
  });
});

// ===========================================================================
// P2b-F2 [HIGH] — P2-F12 (`src/cli/bodyCore.ts:2424-2480`, `src/cli/commands/body.ts:178-198`)
// `c80 body --budget`:
//   (a) emits a bogus `... (imports omitted by --budget)` footer when
//       mid-line truncating a 1-line symbol or dropping trailing `--context`
//       lines on a file with ZERO imports and NO `--with-imports` flag
//   (b) produces invalid `symbolStartLine > endLine` / `symbolEndLine > endLine`
//       metadata (and claims `showing 1 of N lines`) when `--context 2 --budget`
//       cuts inside the leading context lines before the symbol starts
// ===========================================================================
test("P2b-F2 [body --budget]: must not emit bogus 'imports omitted' footer without --with-imports or report symbolStartLine > endLine", async (t) => {
  await withWorkspace("f2", async ({ ws, c80 }) => {
    setupTsProject(ws, {
      "src/one.ts":
        'export function giantOneLine(): string { return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; }\n',
      "src/ctx.ts": [
        'export const BEFORE_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";',
        'export const BEFORE_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";',
        "export function shortFn(): number {",
        "  const x = 1;",
        "  return x + 1;",
        "}",
        'export const AFTER_1 = "cccccccccccccccccccccccccccccccccccccccccccccccccccc";',
        'export const AFTER_2 = "dddddddddddddddddddddddddddddddddddddddddddddddddddd";',
      ].join("\n") + "\n",
    });

    await t.test("P2b-F2a: mid-line truncation of 1-line function without --with-imports must not claim 'imports omitted by --budget'", () => {
      const res = c80(["body", "src/one.ts::giantOneLine", "--budget", "25"]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.strictEqual(
        res.stdout.includes("imports omitted"),
        false,
        `1-line body truncation without --with-imports must NOT say 'imports omitted':\n${res.stdout}`,
      );
      assert.ok(
        res.stdout.includes("truncated by --budget"),
        `1-line body truncation must report budget truncation honestly:\n${res.stdout}`,
      );
    });

    await t.test("P2b-F2b: dropping trailing --context lines without --with-imports must not claim 'imports omitted by --budget'", () => {
      const res = c80(["body", "src/ctx.ts::shortFn", "--context", "2", "--budget", "85"]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.strictEqual(
        res.stdout.includes("imports omitted"),
        false,
        `trailing --context truncation without --with-imports must NOT say 'imports omitted':\n${res.stdout}`,
      );
    });

    await t.test("P2b-F2c: tight --context 2 --budget must never emit symbolStartLine/symbolEndLine > endLine", () => {
      const jsonRes = c80(["body", "src/ctx.ts::shortFn", "--context", "2", "--budget", "30", "--json"]);
      assert.strictEqual(jsonRes.status, 0, jsonRes.stdout + jsonRes.stderr);
      const r = jsonRes.json.result;
      if (r.symbolStartLine !== undefined) {
        assert.ok(
          r.symbolStartLine <= r.endLine,
          `symbolStartLine (${r.symbolStartLine}) must not exceed endLine (${r.endLine}): ${JSON.stringify(r)}`,
        );
      }
      if (r.symbolEndLine !== undefined) {
        assert.ok(
          r.symbolEndLine <= r.endLine,
          `symbolEndLine (${r.symbolEndLine}) must not exceed endLine (${r.endLine}): ${JSON.stringify(r)}`,
        );
      }
    });
  });
});

// ===========================================================================
// P2b-F3 [HIGH] — P2-F7 (`src/cli/commands/shape.ts:90-273`, `src/cli/c80d.ts:798-845`)
// Batched `c80 shape`:
//   (a) `enforceDefaultBatchShapeByteCap` trims `TypeA` after `seenTransitive`
//       was populated, chopping `enum SharedError` completely off `TypeA` while
//       leaving `TypeB` with a dangling `// SharedError (shown above)` note
//   (b) `estOverheadPerItem = 160` before `observedOkCount > 0` starves item 0
//       (`Rec_01`) to an empty block (`block: ""`, `dropped: ["Rec_01"]`) on a
//       55-type batch whose total output (8,126B) fits well under 10,000B while
//       rendering `Rec_02..Rec_55` in full
//   (c) explicit `--budget 150` (600B) on a 40-type batch skips byte capping
//       and emits 10,716B (~18x over requested budget and > 10,240B)
// ===========================================================================
test("P2b-F3 [shape batch]: no dangling '(shown above)', no item-0 starvation on 55-type batch, and explicit --budget 150 must stay bounded", async (t) => {
  await t.test("P2b-F3a: Phase 1 batch byte-cap trim must never leave a dangling '// SharedError (shown above)'", async () => {
    await withWorkspace("f3a", ({ ws, c80 }) => {
      const files = {
        "src/shared.ts": [
          "export enum SharedError {",
          "  DiskFull = 1,",
          "  ChecksumMismatch = 2,",
          "  SequenceGap = 3,",
          "  LeaseExpired = 4,",
          "  WriteStalled = 5,",
          "  CorruptionDetected = 6,",
          "  ReplayAborted = 7,",
          "  SegmentClosed = 8,",
          "}",
        ].join("\n") + "\n",
        "src/type_a.ts": [
          'import { SharedError } from "./shared";',
          "export interface TypeA {",
          "  readonly p1: string;",
          "  readonly p2: string;",
          "  readonly p3: string;",
          "  readonly p4: string;",
          "  readonly p5: string;",
          "  readonly p6: string;",
          "  readonly err: SharedError;",
          "}",
        ].join("\n") + "\n",
        "src/type_b.ts": [
          'import { SharedError } from "./shared";',
          "export interface TypeB {",
          "  readonly id: number;",
          "  readonly err: SharedError;",
          "}",
        ].join("\n") + "\n",
      };
      const extras = [];
      for (let i = 1; i <= 22; i++) {
        const idx = String(i).padStart(2, "0");
        const name = `ExtraDesc_${idx}`;
        extras.push(name);
        files[
          `src/extremely_long_enterprise_storage_subsystem_namespace_v2/distributed_log_sequencer_records/partition_descriptors_v3/checkpoint_meta_journal_log/extra_desc_${idx}.ts`
        ] = [
          `export interface ${name} {`,
          ...Array.from({ length: 12 }, (_, f) => `  readonly descriptor_field_${f}: string;`),
          "}",
        ].join("\n") + "\n";
      }
      setupTsProject(ws, files);

      const res = c80(["shape", "TypeA", "TypeB", ...extras]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.ok(Buffer.byteLength(res.stdout, "utf8") < 10_240, "default batch must stay < 10,240B");
      if (res.stdout.includes("// SharedError (shown above)")) {
        assert.ok(
          res.stdout.includes("enum SharedError"),
          `dangling '// SharedError (shown above)' with no 'enum SharedError' anywhere in stdout:\n${res.stdout.split("\n---\n").slice(0, 2).join("\n---\n")}`,
        );
      }
    });
  });

  await t.test("P2b-F3b: 55-type default batch under 10 KB must not starve item 0 (Rec_01) to an empty block while rendering Rec_02..Rec_55", async () => {
    await withWorkspace("f3b", ({ ws, c80 }) => {
      const files = {};
      const names = [];
      for (let i = 1; i <= 55; i++) {
        const idx = String(i).padStart(2, "0");
        const name = `Rec_${idx}`;
        names.push(name);
        files[`src/r${idx}.ts`] = `export interface ${name} {\n  readonly a: string;\n  readonly b: number;\n}\n`;
      }
      setupTsProject(ws, files);

      const res = c80(["shape", ...names, "--json"]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const first = res.json.result.results[0];
      assert.strictEqual(first.ok, true);
      assert.ok(
        first.result.block.includes("interface Rec_01"),
        `first item Rec_01 was starved to empty block while Rec_02..Rec_55 rendered in full: ${JSON.stringify(first)}`,
      );
    });
  });

  await t.test("P2b-F3c: explicit tight --budget 150 on a 40-type batch must not blow past 10 KB (~18x over budget)", async () => {
    await withWorkspace("f3c", ({ ws, c80 }) => {
      const files = {};
      const names = [];
      for (let i = 1; i <= 40; i++) {
        const idx = String(i).padStart(2, "0");
        const name = `LongNamedStorageDescriptor_${idx}`;
        names.push(name);
        files[`src/deep/nested/package/storage/descriptors/long_named_storage_descriptor_${idx}.ts`] = [
          `export interface ${name} {`,
          `  readonly key_${idx}: string;`,
          "}",
        ].join("\n") + "\n";
      }
      setupTsProject(ws, files);

      const res = c80(["shape", ...names, "--budget", "150"]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const bytes = Buffer.byteLength(res.stdout, "utf8");
      assert.ok(
        bytes <= 1024,
        `explicit --budget 150 (~600B) on 40-type batch blew past budget: got ${bytes} bytes`,
      );
    });
  });
});

// ===========================================================================
// P2b-F4 [HIGH] — P2-F4 & P2-F6 (`src/cli/bodyCore.ts:2104-2146, 3006-3095`)
// Rust `c80 body <file>::<Sym>`:
//   (a) chained aliased `pub use` across crates (`app -> dep_mid (as mid_op)
//       -> dep_inner::deep_op`) or through an inline `mod` rejects the LSP
//       `definition()` target because `leaf !== entry.origName`, returning
//       `not-found`
//   (b) `pub use crate::inner::{self, DEEP_CONST};` queried as
//       `barrel.rs::inner::DEEP_CONST` fails `not-found`
//   (c) `macroArgsDeclareSymbol` does not strip Rust strings, so a top-level
//       macro call containing `"note: struct FakeNotDeclared ..."` falsely
//       resolves `FakeNotDeclared` as `kind: "macro"` instead of `not-found`
// ===========================================================================
test("P2b-F4 [Rust body re-exports & macros]: chained aliased pub use, module self re-export, and macro string literal hygiene", { skip: !HAS_RUST }, async (t) => {
  await withWorkspace("f4", async ({ ws, c80 }) => {
    writeFiles(ws, {
      "Cargo.toml": '[workspace]\nmembers = ["dep_inner", "dep_mid", "app"]\nresolver = "2"\n',
      "dep_inner/Cargo.toml": '[package]\nname = "dep_inner"\nversion = "0.1.0"\nedition = "2021"\n',
      "dep_inner/src/lib.rs": [
        "#[cfg(unix)]",
        "pub fn deep_op() -> u32 { 1 }",
        "#[cfg(not(unix))]",
        "pub fn deep_op() -> u32 { 2 }",
        "pub const DEEP_CONST: u64 = 99;",
      ].join("\n") + "\n",
      "dep_mid/Cargo.toml": [
        "[package]",
        'name = "dep_mid"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'dep_inner = { path = "../dep_inner" }',
      ].join("\n") + "\n",
      "dep_mid/src/lib.rs": "pub use dep_inner::deep_op as mid_op;\n",
      "app/Cargo.toml": [
        "[package]",
        'name = "app"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'dep_mid = { path = "../dep_mid" }',
      ].join("\n") + "\n",
      "app/src/inner.rs": [
        "#[cfg(unix)]",
        "pub fn local_op() -> u32 { 10 }",
        "#[cfg(not(unix))]",
        "pub fn local_op() -> u32 { 20 }",
        "pub const INNER_CONST: u64 = 77;",
      ].join("\n") + "\n",
      "app/src/barrel.rs": [
        "pub use dep_mid::mid_op;",
        "pub use crate::inner::{self, INNER_CONST};",
      ].join("\n") + "\n",
      "app/src/inline_barrel.rs": [
        "pub mod nested {",
        "    pub use crate::inner::local_op as nested_op;",
        "}",
        "pub use self::nested::nested_op;",
      ].join("\n") + "\n",
      "app/src/macro_str.rs": [
        "macro_rules! meta_note { ($s:expr) => {}; }",
        'meta_note!("note: struct FakeNotDeclared is only in a string");',
      ].join("\n") + "\n",
      "app/src/lib.rs": "pub mod inner;\npub mod barrel;\npub mod inline_barrel;\npub mod macro_str;\n",
    });
    assertCargoCheck(ws);

    await t.test("P2b-F4a: chained aliased pub use across workspace crates and inline mod must resolve all #[cfg] variants", () => {
      const rCrate = c80(["body", "app/src/barrel.rs::mid_op", "--json"]);
      assert.strictEqual(
        rCrate.status,
        0,
        `expected cross-crate chained aliased pub use mid_op to resolve, got: ${rCrate.stdout}`,
      );
      assert.strictEqual(rCrate.json.result.variants?.length, 2, `expected both #[cfg] variants: ${rCrate.stdout}`);

      const rInline = c80(["body", "app/src/inline_barrel.rs::nested_op", "--json"]);
      assert.strictEqual(
        rInline.status,
        0,
        `expected inline-mod chained aliased pub use nested_op to resolve, got: ${rInline.stdout}`,
      );
      assert.strictEqual(rInline.json.result.variants?.length, 2, `expected both #[cfg] variants: ${rInline.stdout}`);
    });

    await t.test("P2b-F4b: pub use crate::inner::{self, ...} must resolve qualified barrel::inner::INNER_CONST", () => {
      const rSelf = c80(["body", "app/src/barrel.rs::inner::INNER_CONST", "--json"]);
      assert.strictEqual(
        rSelf.status,
        0,
        `expected barrel.rs::inner::INNER_CONST via pub use crate::inner::{self, ...} to resolve, got: ${rSelf.stdout}`,
      );
      assert.ok(rSelf.json.result.body.includes("INNER_CONST"));
    });

    await t.test("P2b-F4c: macro invocation containing 'struct FakeNotDeclared' inside a string literal must return not-found", () => {
      const rFake = c80(["body", "app/src/macro_str.rs::FakeNotDeclared", "--json"]);
      assert.strictEqual(
        rFake.status,
        2,
        `string literal inside macro invocation must NOT falsely match as a macro-declared struct: ${rFake.stdout}`,
      );
      assert.strictEqual(rFake.json?.error?.code, "not-found");
    });
  });
});

// ===========================================================================
// P2b-F5 [MEDIUM] — P2-F2 & P2-F3 (`src/cli/outlineCore.ts`, `src/cli/addressing.ts`)
//   (a) Multi-line private TS `import {\n  A,\n} from "./a";` leaks `A` as a
//       symbol in `c80 outline` (`isImportOrReexportNode` only scans backward
//       for multi-line `export { ... }`, not multi-line `import { ... }`)
//   (b) Same-line `import ...; export function ...` (TS) and `use ...; pub fn ...`
//       (Rust) mark the exported declaration `exported: false` and drop it
//       under `c80 outline --exported`
// ===========================================================================
test("P2b-F5 [outline / TS + Rust]: filter multi-line private TS imports and preserve exported:true on same-line import/use + exported decl", async (t) => {
  await t.test("P2b-F5a [TS]: multi-line private import stays filtered and same-line import + export function keeps exported:true", async () => {
    await withWorkspace("f5ts", ({ ws, c80 }) => {
      setupTsProject(ws, {
        "src/a.ts": "export const A = 1;\n",
        "src/ml_imp.ts": ['import {', "  A,", '} from "./a";', "export const B = A;"].join("\n") + "\n",
        "src/imp_exp.ts": 'import { A } from "./a"; export function afterImport(): number { return A; }\n',
      });

      const oMl = c80(["outline", "src/ml_imp.ts", "--json"]);
      assert.strictEqual(oMl.status, 0, oMl.stdout + oMl.stderr);
      assert.strictEqual(
        oMl.json.result.symbols.some((s) => s.name === "A"),
        false,
        `private multi-line TS import specifier 'A' leaked into outline: ${JSON.stringify(oMl.json.result.symbols)}`,
      );

      const oExp = c80(["outline", "src/imp_exp.ts", "--exported", "--json"]);
      assert.strictEqual(oExp.status, 0, oExp.stdout + oExp.stderr);
      assert.ok(
        oExp.json.result.symbols.some((s) => s.name === "afterImport" && s.exported === true),
        `same-line export function afterImport lost exported:true under --exported: ${JSON.stringify(oExp.json.result.symbols)}`,
      );
    });
  });

  await t.test("P2b-F5b [Rust]: same-line `use ...; pub fn ...` keeps exported:true under --exported", { skip: !HAS_RUST }, async () => {
    await withWorkspace("f5rs", ({ ws, c80 }) => {
      writeFiles(ws, {
        "Cargo.toml": '[package]\nname = "f5rs"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/inner.rs": "pub const X: u64 = 1;\n",
        "src/lib.rs": "pub mod inner;\nuse inner::X; pub fn after_use() -> u64 { X }\n",
      });
      assertCargoCheck(ws);

      const oExp = c80(["outline", "src/lib.rs", "--exported", "--json"]);
      assert.strictEqual(oExp.status, 0, oExp.stdout + oExp.stderr);
      assert.ok(
        oExp.json.result.symbols.some((s) => s.name === "after_use" && s.exported === true),
        `same-line Rust pub fn after_use lost exported:true under --exported: ${JSON.stringify(oExp.json.result.symbols)}`,
      );
    });
  });
});

// ===========================================================================
// P2b-F6 [MEDIUM] — P2-F10 (`src/cli/callersCore.ts:1895-1917`)
// `isImportLine`:
//   (a) matches Python `/^from(?:\s+|\.)/` without checking for `import`,
//       silently suppressing valid multi-line `raise ... \\\n    from call()`
//       call sites in `c80 callers --usages`
//   (b) misses Rust `pub use ...` / `pub(crate) use ...`, misclassifying
//       re-export lines as real call sites and letting them claim usage
//       windows ahead of real calls in the same file
// ===========================================================================
test("P2b-F6 [callersCore isImportLine]: preserve Python multi-line `raise ... from call()` and treat Rust `pub use` as an import line", async (t) => {
  await t.test("P2b-F6a [Python]: multi-line `raise ... \\ from build_cause()` must not be suppressed as an import line", { skip: !HAS_PYTHON }, async () => {
    await withWorkspace("f6py", ({ ws, c80 }) => {
      writeFiles(ws, {
        "pyproject.toml": '[project]\nname = "f6py"\nversion = "0.1.0"\n',
        "callee.py": "def build_cause() -> Exception:\n    return ValueError('bad')\n",
        "caller.py": [
          "from callee import build_cause",
          "",
          "def trigger_raise() -> None:",
          "    raise RuntimeError('boom') \\",
          "        from build_cause()",
          "",
          ...Array.from({ length: 12 }, (_, i) => `PAD_${i} = ${i}`),
          "",
          "def other_call() -> Exception:",
          "    return build_cause()",
        ].join("\n") + "\n",
      });
      assertPythonSyntax(ws, ["callee.py", "caller.py"]);

      const res = c80(["callers", "callee.py::build_cause", "--usages", "--context", "0", "--json"]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const usages = res.json.result.usages ?? [];
      assert.ok(
        usages.some((u) => u.text.includes("from build_cause()")),
        `Python call site 'from build_cause()' was falsely suppressed as an import line: ${JSON.stringify(usages)}`,
      );
    });
  });

  await t.test("P2b-F6b [Rust]: `pub use` in a file that also has real call sites must not claim a usage window as a call site", { skip: !HAS_RUST }, async () => {
    await withWorkspace("f6rs", ({ ws, c80 }) => {
      writeFiles(ws, {
        "Cargo.toml": '[package]\nname = "f6rs"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/callee.rs": "pub fn single_target() -> u32 { 42 }\n",
        "src/caller_pub_use.rs": [
          "pub use crate::callee::single_target;",
          ...Array.from({ length: 12 }, (_, i) => `pub const PAD_${i}: u32 = ${i};`),
          "pub fn call_site() -> u32 { single_target() }",
        ].join("\n") + "\n",
        "src/lib.rs": "pub mod callee;\npub mod caller_pub_use;\n",
      });
      assertCargoCheck(ws);

      const res = c80(["callers", "src/callee.rs::single_target", "--usages", "--context", "0", "--json"]);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const usages = res.json.result.usages ?? [];
      assert.ok(
        usages.some((u) => u.text.includes("single_target()")),
        `expected real call site in usages: ${JSON.stringify(usages)}`,
      );
      assert.strictEqual(
        usages.some((u) => u.text.includes("pub use crate::callee::single_target;")),
        false,
        `pub use line in a file with real call sites must be deprioritized as an import line (just like plain use): ${JSON.stringify(usages)}`,
      );
    });
  });
});
