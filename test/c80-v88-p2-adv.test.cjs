"use strict";

/**
 * Phase 2 Adversarial Review (Loop 1) — Session 4D (`c80` v0.5.0).
 *
 * Empirically verified failing RED reproductions (`P2-F1` .. `P2-F12`) covering
 * all 5 Phase 2 surfaces in `session-v88/goal.md` (Sections 3, 4, 5 & Invariants):
 *   - Surface 1: Barrel re-exports in `c80 outline` (`src/cli/outlineCore.ts`)
 *   - Surface 2: `c80 body <file>:<line>` on import lines (`src/cli/bodyCore.ts`)
 *   - Surface 3: Rust `pub use` re-exports & macro-declared structs (`src/cli/bodyCore.ts`)
 *   - Surface 4: `c80 shape` batch budget, Rust `#[cfg]` fidelity & cross-module impls
 *                (`src/cli/c80d.ts`, `src/cli/shapeCore.ts`, `src/cli/commands/shape.ts`)
 *   - Surface 5: Verbatim multi-line window extension, `--usages` import filter,
 *                and `c80 body --budget <tokens>`
 *                (`src/cli/verbatimWindows.ts`, `src/cli/callersCore.ts`,
 *                 `src/cli/bodyCore.ts`, `src/cli/commands/body.ts`)
 *
 * Every Rust fixture compiles cleanly with `cargo check`; every TypeScript
 * fixture typechecks cleanly with `tsc --noEmit`. Every test uses an isolated
 * `0700` `C80_RUNTIME_DIR` (< 100-byte socket path) and stops `c80d` in `finally`.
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `c80a-${prefix}-`));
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

// ===========================================================================
// P2-F1 [HIGH] — Surface 1 (`src/cli/outlineCore.ts:2366-2481`)
// `extractTsPublicReexports` does not lex TS/JS regex literals: `/[{]/`
// corrupts `braceDepth` and drops every subsequent barrel re-export, while
// `/export { Fake } from "./fake"/` fabricates a phantom `reexport` entry.
// ===========================================================================
test("P2-F1 [Surface 1 / TS]: c80 outline must not let regex literals corrupt braceDepth or fabricate phantom re-exports", async (t) => {
  await withWorkspace("f1", async ({ ws, c80 }) => {
    setupTsProject(ws, {
      "src/a.ts": "export const Alpha = 1;\n",
      "src/regex_barrel.ts": [
        "export const OPEN_BRACE = /[{]/;",
        'export { Alpha } from "./a";',
      ].join("\n") + "\n",
      "src/fake_re.ts": [
        "export const PATTERN =",
        '  /export { Fake } from "fake"/;',
      ].join("\n") + "\n",
    });

    await t.test("P2-F1a: regex /[{]/ must not corrupt braceDepth and drop subsequent barrel re-exports", () => {
      const realOut = c80(["outline", "src/regex_barrel.ts", "--json"]);
      assert.strictEqual(realOut.status, 0, realOut.stdout + realOut.stderr);
      const realSyms = realOut.json.result.symbols;
      assert.ok(
        realSyms.some((s) => s.kind === "reexport" && s.signature.includes("Alpha")),
        `expected real re-export after /[{]/ regex to be preserved, got: ${JSON.stringify(realSyms)}`,
      );
    });

    await t.test("P2-F1b: regex literal containing export-from text must not fabricate a phantom reexport symbol", () => {
      const fakeOut = c80(["outline", "src/fake_re.ts", "--json"]);
      assert.strictEqual(fakeOut.status, 0, fakeOut.stdout + fakeOut.stderr);
      const fakeSyms = fakeOut.json.result.symbols;
      assert.strictEqual(
        fakeSyms.some((s) => s.kind === "reexport"),
        false,
        `regex literal must not fabricate a phantom reexport symbol, got: ${JSON.stringify(fakeSyms)}`,
      );
    });
  });
});

// ===========================================================================
// P2-F2 [MEDIUM] — Surface 1 (`src/cli/outlineCore.ts:2878-2887`)
// `outlineWithExtractor` deduplicates re-exports by line range only
// (`startLine/endLine` or `defLine`), silently dropping valid same-line
// re-exports in Rust (`pub mod inner; pub use inner::Orig;`) and TypeScript
// (`export { Alpha } from "./a"; export { Gamma } from "./b";`).
// ===========================================================================
test("P2-F2 [Surface 1 / Rust + TS]: c80 outline must preserve same-line public re-exports instead of dropping them as line-range duplicates", async (t) => {
  await t.test("P2-F2a [TS]: two export-from re-exports on the same line must both appear in outline", async () => {
    await withWorkspace("f2ts", ({ ws, c80 }) => {
      setupTsProject(ws, {
        "src/a.ts": "export const Alpha = 1;\n",
        "src/b.ts": "export const Gamma = 2;\n",
        "src/sameline.ts": 'export { Alpha } from "./a"; export { Gamma } from "./b";\n',
      });

      const out = c80(["outline", "src/sameline.ts", "--json"]);
      assert.strictEqual(out.status, 0, out.stdout + out.stderr);
      const reexports = out.json.result.symbols.filter((s) => s.kind === "reexport");
      assert.strictEqual(
        reexports.length,
        2,
        `expected both same-line TS re-exports (Alpha and Gamma), got: ${JSON.stringify(reexports)}`,
      );
    });
  });

  await t.test("P2-F2b [Rust]: pub use sharing a line with pub mod must not be dropped as covered", { skip: !HAS_RUST }, async () => {
    await withWorkspace("f2rs", ({ ws, c80 }) => {
      writeFiles(ws, {
        "Cargo.toml": '[package]\nname = "f2rs"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/inner.rs": "pub struct Orig { pub id: u64 }\n",
        "src/lib.rs": "pub mod inner; pub use inner::Orig;\n",
      });
      assertCargoCheck(ws);

      const out = c80(["outline", "src/lib.rs", "--json"]);
      assert.strictEqual(out.status, 0, out.stdout + out.stderr);
      const syms = out.json.result.symbols;
      assert.ok(
        syms.some((s) => s.kind === "reexport" && s.signature.includes("inner::Orig")),
        `expected same-line Rust pub use inner::Orig alongside pub mod inner, got: ${JSON.stringify(syms)}`,
      );
    });
  });
});

// ===========================================================================
// P2-F3 [HIGH] — Surface 2 (`src/cli/bodyCore.ts:2639-2650`)
// `c80 body <file>:<line>` overrides a real non-import declaration sharing a
// line with an import statement (`import { Alpha } from "./a"; export function
// useAlpha() ...`) into `kind: "import"`.
// ===========================================================================
test("P2-F3 [Surface 2 / TS]: c80 body <file>:<line> must not hijack a real same-line function declaration as kind=import", async () => {
  await withWorkspace("f3", ({ ws, c80 }) => {
    setupTsProject(ws, {
      "src/a.ts": "export const Alpha = 1;\n",
      "src/mixed.ts": 'import { Alpha } from "./a"; export function useAlpha(): number { return Alpha; }\n',
    });

    const out = c80(["body", "src/mixed.ts:1", "--json"]);
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const res = out.json.result;
    assert.strictEqual(
      res.kind,
      "function",
      `same-line export function useAlpha must resolve as kind=function (not hijacked as import), got: ${JSON.stringify(res)}`,
    );
    assert.strictEqual(res.symbol, "useAlpha");
  });
});

// ===========================================================================
// P2-F4 [HIGH] — Surface 3 (`src/cli/bodyCore.ts:2703-2723`)
// Resolving a Rust `pub use` re-export of a multi-arm `#[cfg]` symbol queries
// `byLine` on the single LSP definition line first and returns only the active
// arm, silently dropping sibling `#[cfg]` variants that direct `c80 body`
// surfaces.
// ===========================================================================
test("P2-F4 [Surface 3 / Rust]: c80 body <barrel>::<Sym> on a re-exported multi-arm #[cfg] symbol must preserve all #[cfg] variants", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f4", ({ ws, c80 }) => {
    writeFiles(ws, {
      "Cargo.toml": '[package]\nname = "f4"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/inner.rs": [
        "#[cfg(unix)]",
        "pub fn platform_op() -> u32 { 1 }",
        "#[cfg(not(unix))]",
        "pub fn platform_op() -> u32 { 2 }",
      ].join("\n") + "\n",
      "src/barrel.rs": "pub use crate::inner::platform_op;\n",
      "src/lib.rs": "pub mod inner;\npub mod barrel;\n",
    });
    assertCargoCheck(ws);

    const direct = c80(["body", "src/inner.rs::platform_op", "--json"]);
    assert.strictEqual(direct.status, 0, direct.stdout + direct.stderr);
    assert.strictEqual(direct.json.result.variants?.length, 2, "baseline direct query must return 2 #[cfg] variants");

    const reexp = c80(["body", "src/barrel.rs::platform_op", "--json"]);
    assert.strictEqual(reexp.status, 0, reexp.stdout + reexp.stderr);
    assert.strictEqual(
      reexp.json.result.variants?.length,
      2,
      `re-exported multi-arm #[cfg] symbol must preserve both variants, got: ${JSON.stringify(reexp.json.result)}`,
    );
    assert.ok(reexp.json.result.reexportedFrom, "reexportedFrom metadata must be attached");
  });
});

// ===========================================================================
// P2-F5 [HIGH] — Surface 3 (`src/cli/bodyCore.ts:2025-2036`)
// `resolveRustSiblingModuleFiles` starts `super` resolution at `barrelDir`
// instead of `moduleDir`, climbing one directory too high for non-`mod.rs`
// files (e.g. `src/shard/barrel.rs` using `pub use super::sibling::EXTRA_VAL;`)
// whenever `definition()` returns empty (e.g. inactive `#[cfg(feature)]`).
// ===========================================================================
test("P2-F5 [Surface 3 / Rust]: c80 body resolves pub use super::sibling::Sym in non-mod.rs files when definition() falls back", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f5", ({ ws, c80 }) => {
    writeFiles(ws, {
      "Cargo.toml": [
        "[package]",
        'name = "f5"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        "default = []",
        "extra = []",
      ].join("\n") + "\n",
      "src/shard/sibling.rs": "pub const EXTRA_VAL: u64 = 777;\n",
      "src/shard/barrel.rs": [
        '#[cfg(feature = "extra")]',
        "pub use super::sibling::EXTRA_VAL;",
      ].join("\n") + "\n",
      "src/shard/mod.rs": [
        '#[cfg(feature = "extra")]',
        "pub mod sibling;",
        "pub mod barrel;",
        '#[cfg(feature = "extra")]',
        "pub use self::sibling::EXTRA_VAL;",
      ].join("\n") + "\n",
      "src/lib.rs": "pub mod shard;\n",
    });
    assertCargoCheck(ws);
    assertCargoCheck(ws, ["--features", "extra"]);

    // Baseline: `src/shard/mod.rs` (`self::sibling::EXTRA_VAL`) resolves via sibling fallback.
    const modRes = c80(["body", "src/shard/mod.rs::EXTRA_VAL", "--json"]);
    assert.strictEqual(modRes.status, 0, modRes.stdout + modRes.stderr);

    // Non-`mod.rs` sibling `src/shard/barrel.rs` (`super::sibling::EXTRA_VAL`) must resolve identically.
    const barrelRes = c80(["body", "src/shard/barrel.rs::EXTRA_VAL", "--json"]);
    assert.strictEqual(
      barrelRes.status,
      0,
      `expected pub use super::sibling::EXTRA_VAL in src/shard/barrel.rs to resolve, got: ${barrelRes.stdout}`,
    );
    assert.ok(barrelRes.json.result.body.includes("pub const EXTRA_VAL: u64 = 777;"));
  });
});

// ===========================================================================
// P2-F6 [MEDIUM] — Surface 3 (`src/cli/bodyCore.ts:2233-2274`)
// `findRustMacroDeclaredSymbols` rejects valid Rust 2018+ absolute macro paths
// beginning with `::` (e.g. `::dep_macros::mk_seq!(RootPathSeq, u64);`).
// ===========================================================================
test("P2-F6 [Surface 3 / Rust]: c80 body resolves macro-declared structs invoked via leading :: absolute macro path", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f6", ({ ws, c80 }) => {
    writeFiles(ws, {
      "Cargo.toml": '[workspace]\nmembers = ["dep_macros", "app"]\nresolver = "2"\n',
      "dep_macros/Cargo.toml": '[package]\nname = "dep_macros"\nversion = "0.1.0"\nedition = "2021"\n',
      "dep_macros/src/lib.rs": [
        "#[macro_export]",
        "macro_rules! mk_seq {",
        "    ($name:ident, $ty:ty) => { pub struct $name(pub $ty); };",
        "}",
      ].join("\n") + "\n",
      "app/Cargo.toml": [
        "[package]",
        'name = "app"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'dep_macros = { path = "../dep_macros" }',
      ].join("\n") + "\n",
      "app/src/lib.rs": [
        "/// Sequence generated via absolute crate macro path.",
        "::dep_macros::mk_seq!(RootPathSeq, u64);",
      ].join("\n") + "\n",
    });
    assertCargoCheck(ws);

    const out = c80(["body", "app/src/lib.rs::RootPathSeq", "--json"]);
    assert.strictEqual(
      out.status,
      0,
      `expected ::dep_macros::mk_seq!(RootPathSeq, u64) to resolve, got: ${out.stdout}`,
    );
    assert.ok(out.json.result.body.includes("::dep_macros::mk_seq!(RootPathSeq, u64);"));
  });
});

// ===========================================================================
// P2-F7 [HIGH] — Surface 4 (`src/cli/c80d.ts:763-830`, `src/cli/commands/shape.ts:89-162`)
// Batched `c80 shape` with omitted `--budget` caps `overheadTokens` at
// `batchBudget / 4` and ignores rendered header/`import:`/separator bytes,
// exceeding the `< 10,240`-byte shell-safe batch cap (`goal.md:47, 127, 179`).
// ===========================================================================
test("P2-F7 [Surface 4 / TS]: batched c80 shape with omitted --budget must stay strictly under 10,240 bytes even on 18 nested types", async () => {
  await withWorkspace("f7", ({ ws, c80 }) => {
    const files = {};
    const names = [];
    for (let i = 1; i <= 18; i++) {
      const idx = String(i).padStart(2, "0");
      const name = `StorageRecordDescriptor_${idx}`;
      names.push(name);
      const fields = Array.from({ length: 25 }, (_, f) => `  readonly field_descriptor_${f}: string;`).join("\n");
      files[`src/packages/storage-engine/sequencer/records/storage_record_descriptor_${idx}.ts`] =
        `export interface ${name} {\n${fields}\n}\n`;
    }
    setupTsProject(ws, files);

    const out = c80(["shape", ...names]);
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const totalBytes = Buffer.byteLength(out.stdout, "utf8");
    assert.ok(
      totalBytes < 10_240,
      `omitted --budget on 18-type shape batch must stay < 10,240 bytes, got ${totalBytes} bytes`,
    );
  });
});

// ===========================================================================
// P2-F8 [HIGH] — Surface 4 (`src/cli/shapeCore.ts:989-1011`)
// `dedupeRustMethodEntries` clears `cfgKey = ""` whenever two entries share
// `baseSig` with different `#[cfg]` strings — even when the features are NOT
// complementary (e.g. `#[cfg(feature = "feat_a")]` + `#[cfg(feature = "feat_b")]`),
// falsely presenting inactive feature-gated methods as unconditional.
// ===========================================================================
test("P2-F8 [Surface 4 / Rust]: c80 shape must not strip #[cfg(feature)] guards when collapsing non-complementary feature-gated methods", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f8", ({ ws, c80 }) => {
    writeFiles(ws, {
      "Cargo.toml": [
        "[package]",
        'name = "f8"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        "default = []",
        "feat_a = []",
        "feat_b = []",
      ].join("\n") + "\n",
      "src/grid.rs": [
        "use crate::Ledger;",
        "impl Ledger {",
        '    #[cfg(feature = "feat_a")]',
        "    pub fn gated_probe(&self) -> u64 { 1 }",
        '    #[cfg(feature = "feat_b")]',
        "    pub fn gated_probe(&self) -> u64 { 2 }",
        "}",
      ].join("\n") + "\n",
      "src/lib.rs": [
        "pub mod grid;",
        "pub struct Ledger { pub id: u64 }",
      ].join("\n") + "\n",
    });
    assertCargoCheck(ws);
    assertCargoCheck(ws, ["--features", "feat_a"]);
    assertCargoCheck(ws, ["--features", "feat_b"]);

    const out = c80(["shape", "Ledger"]);
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const probeLines = out.stdout
      .split("\n")
      .filter((l) => l.includes("gated_probe"));
    assert.ok(probeLines.length > 0, `expected gated_probe in shape output:\n${out.stdout}`);
    assert.ok(
      probeLines.every((l) => l.includes("#[cfg(")),
      `non-complementary #[cfg(feature = "feat_a")] / #[cfg(feature = "feat_b")] methods must retain #[cfg(...)], got:\n${probeLines.join("\n")}`,
    );
  });
});

// ===========================================================================
// P2-F9 [HIGH] — Surface 4 (`src/cli/shapeCore.ts:1634-1650`)
// `extractRustInherentImplMethodsForType` accepts any sibling `impl` whose
// bare self-type matches `typeName` and whose entire `impl ... where ... {`
// line span contains any LSP reference line, misattributing methods from an
// unrelated same-named local struct whose `where` clause names the queried type.
// ===========================================================================
test("P2-F9 [Surface 4 / Rust]: c80 shape cross-module inherent impl lookup must not pull methods from an unrelated local struct of the same name", { skip: !HAS_RUST }, async () => {
  await withWorkspace("f9", ({ ws, c80 }) => {
    writeFiles(ws, {
      "Cargo.toml": '[package]\nname = "f9"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/inner.rs": "pub struct RealTarget { pub id: u64 }\n",
      "src/decoy_grid.rs": [
        "pub struct RealTarget { pub local_only: bool }",
        "impl RealTarget",
        "where",
        "    crate::inner::RealTarget: Send,",
        "{",
        "    pub fn wrong_struct_method(&self) -> bool { self.local_only }",
        "}",
      ].join("\n") + "\n",
      "src/lib.rs": "pub mod inner;\npub mod decoy_grid;\n",
    });
    assertCargoCheck(ws);

    const out = c80(["shape", "RealTarget", "--file", "src/inner.rs"]);
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    assert.strictEqual(
      out.stdout.includes("wrong_struct_method"),
      false,
      `methods from unrelated local decoy_grid::RealTarget must NOT appear on inner::RealTarget:\n${out.stdout}`,
    );
  });
});

// ===========================================================================
// P2-F10 [HIGH] — Surface 5 (`src/cli/callersCore.ts:1895-1901, 1956-1972`)
// `isImportLine` matches `/^(?:import|from|use)\b/` across non-C# languages
// without syntax/language checks, silently suppressing real call sites on
// lines starting with `from:` (Rust/TS field init) or `use(` (TS call) in
// `c80 callers --usages`.
// ===========================================================================
test("P2-F10 [Surface 5 / Rust + TS]: c80 callers --usages must not suppress real call sites on lines starting with `from:` or `use(`", async (t) => {
  await t.test("P2-F10a [TS]: lines starting with `from:` and `use(` are preserved in callers --usages", async () => {
    await withWorkspace("f10ts", ({ ws, c80 }) => {
      setupTsProject(ws, {
        "src/callee.ts": "export function computeVal(): number { return 42; }\n",
        "src/caller.ts": [
          'import { computeVal } from "./callee";',
          "function use(n: number): number { return n; }",
          "export function firstSite() {",
          "  return {",
          "    from: computeVal(),",
          "  };",
          "}",
          ...Array.from({ length: 15 }, (_, i) => `export const padA${i} = ${i};`),
          "export function secondSite() {",
          "  use(computeVal());",
          "}",
          ...Array.from({ length: 15 }, (_, i) => `export const padB${i} = ${i};`),
          "export function thirdSite() {",
          "  return computeVal();",
          "}",
        ].join("\n") + "\n",
      });

      const out = c80(["callers", "src/callee.ts::computeVal", "--usages", "--context", "1", "--json"]);
      assert.strictEqual(out.status, 0, out.stdout + out.stderr);
      const usages = out.json.result.usages ?? [];
      const combined = usages.map((u) => u.text).join("\n");
      assert.ok(
        combined.includes("from: computeVal()"),
        `TS call site 'from: computeVal()' was falsely suppressed as an import line; usages: ${JSON.stringify(usages)}`,
      );
      assert.ok(
        combined.includes("use(computeVal())"),
        `TS call site 'use(computeVal())' was falsely suppressed as an import line; usages: ${JSON.stringify(usages)}`,
      );
    });
  });

  await t.test("P2-F10b [Rust]: struct literal field line starting with `from:` is preserved in callers --usages", { skip: !HAS_RUST }, async () => {
    await withWorkspace("f10rs", ({ ws, c80 }) => {
      writeFiles(ws, {
        "Cargo.toml": '[package]\nname = "f10rs"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          "pub struct RangeCfg { pub from: usize, pub to: usize }",
          "pub fn compute_num() -> usize { 42 }",
          "pub fn caller_with_from() -> usize {",
          "    let cfg = RangeCfg {",
          "        from: compute_num(),",
          "        to: 10,",
          "    };",
          "    let p1 = 1;",
          "    let p2 = 2;",
          "    let p3 = 3;",
          "    let p4 = 4;",
          "    let p5 = 5;",
          "    let p6 = 6;",
          "    let p7 = 7;",
          "    let p8 = 8;",
          "    let p9 = 9;",
          "    let p10 = 10;",
          "    cfg.from + compute_num() + p1 + p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9 + p10",
          "}",
        ].join("\n") + "\n",
      });
      assertCargoCheck(ws);

      const out = c80(["callers", "src/lib.rs::compute_num", "--usages", "--context", "1", "--json"]);
      assert.strictEqual(out.status, 0, out.stdout + out.stderr);
      const usages = out.json.result.usages ?? [];
      const combined = usages.map((u) => u.text).join("\n");
      assert.ok(
        combined.includes("from: compute_num()"),
        `Rust call site 'from: compute_num()' was falsely suppressed as an import line; usages: ${JSON.stringify(usages)}`,
      );
    });
  });
});

// ===========================================================================
// P2-F11 [HIGH] — Surface 5 (`src/cli/verbatimWindows.ts:223-233, 290-328`)
// `scanLineForDelimiters` mishandles:
//   (a) Rust multi-line `"..."` strings (resets `state.quote` at EOL without
//       checking `!opts.isRust`, clipping multi-line calls on `)` inside string)
//   (b) TS/JS nested template literals `` `prefix ${wrap(`)`)} suffix` ``
//       (flat backtick scan ignores `${...}` and exposes `)` as real code)
//   (c) TS/JS regex literals `/[)]/` (clips multi-line call) and `/[(]/`
//       (spuriously extends a single-line call by +8 extra lines)
// ===========================================================================
test("P2-F11 [Surface 5 / Rust + TS]: multi-line verbatim window extension must respect Rust multi-line strings, TS nested templates, and TS regex literals", async (t) => {
  await withWorkspace("f11ts", async ({ ws, c80 }) => {
    setupTsProject(ws, {
      "src/target.ts": [
        "export function fmtCall(a: string, b: number, c: number, d: number): string { return a + b + c + d; }",
        "export function rxCall(r: RegExp, a: number, b: number, c: number): boolean { return r.test(String(a + b + c)); }",
      ].join("\n") + "\n",
      "src/callers.ts": [
        'import { fmtCall, rxCall } from "./target";',
        "function wrap(s: string): string { return s; }",
        "export function runFmt() {",
        "  return fmtCall(",
        "    `prefix ${wrap(`)`)} suffix`,",
        "    10,",
        "    20,",
        "    30,",
        "  );",
        "}",
        "export function runRxMulti() {",
        "  return rxCall(",
        "    /[)]/,",
        "    10,",
        "    20,",
        "    30,",
        "  );",
        "}",
        "export function runRxSingle() {",
        "  const ok = rxCall(/[(]/, 1, 2, 3);",
        "  const line1 = 1;",
        "  const line2 = 2;",
        "  const line3 = 3;",
        "  const line4 = 4;",
        "  const line5 = 5;",
        "  const line6 = 6;",
        "  const line7 = 7;",
        "  const line8 = 8;",
        "  return ok ? line1 + line2 + line3 + line4 + line5 + line6 + line7 + line8 : 0;",
        "}",
      ].join("\n") + "\n",
    });

    await t.test("P2-F11a [TS]: nested template literal inside ${...} must not clip multi-line call early", () => {
      const fmtOut = c80(["callers", "src/target.ts::fmtCall", "--usages", "--context", "0", "--json"]);
      assert.strictEqual(fmtOut.status, 0, fmtOut.stdout + fmtOut.stderr);
      const fmtWin = fmtOut.json.result.usages[0];
      assert.strictEqual(
        fmtWin.endLine,
        9,
        `nested TS template literal must not clip multi-line fmtCall early; got lines ${fmtWin.startLine}-${fmtWin.endLine}:\n${fmtWin.text}`,
      );
    });

    await t.test("P2-F11b [TS]: regex /[)]/ must not clip multi-line call and /[(]/ must not spuriously extend single-line call", () => {
      const rxOut = c80(["callers", "src/target.ts::rxCall", "--usages", "--context", "0", "--json"]);
      assert.strictEqual(rxOut.status, 0, rxOut.stdout + rxOut.stderr);
      const multiWin = rxOut.json.result.usages.find((u) => u.startLine === 12);
      const singleWin = rxOut.json.result.usages.find((u) => u.startLine === 20);
      assert.strictEqual(
        multiWin.endLine,
        17,
        `TS regex /[)]/ must not clip multi-line rxCall early; got lines ${multiWin.startLine}-${multiWin.endLine}`,
      );
      assert.strictEqual(
        singleWin.endLine,
        20,
        `single-line rxCall(/[(]/, ...) must not spuriously extend past line 20; got lines ${singleWin.startLine}-${singleWin.endLine}`,
      );
    });
  });

  await t.test("P2-F11c [Rust]: multi-line double-quoted string containing ')' must not clip multi-line call early", { skip: !HAS_RUST }, async () => {
    await withWorkspace("f11rs", ({ ws, c80 }) => {
      writeFiles(ws, {
        "Cargo.toml": '[package]\nname = "f11rs"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          "pub fn multi_str_target(s: &str, a: usize, b: usize, c: usize) -> usize { s.len() + a + b + c }",
          "pub fn caller_multi_str() -> usize {",
          "    multi_str_target(",
          '        "line1',
          '        ) still inside string",',
          "        10,",
          "        20,",
          "        30,",
          "    )",
          "}",
        ].join("\n") + "\n",
      });
      assertCargoCheck(ws);

      const out = c80(["callers", "src/lib.rs::multi_str_target", "--usages", "--context", "0", "--json"]);
      assert.strictEqual(out.status, 0, out.stdout + out.stderr);
      const win = out.json.result.usages[0];
      assert.strictEqual(
        win.endLine,
        9,
        `Rust multi-line double-quoted string containing ')' must not clip call early; got lines ${win.startLine}-${win.endLine}:\n${win.text}`,
      );
    });
  });
});

// ===========================================================================
// P2-F12 [HIGH] — Surface 5 (`src/cli/bodyCore.ts:2380-2514`, `src/cli/commands/body.ts:132-167`)
// `c80 body --budget <tokens>`:
//   (a) ignores `--with-imports` payloads in `applyBodyBudget` (emitting 1,352B
//       with `truncated: false` on `--budget 40` = 160 chars) and in batch
//       first-symbol capping (emitting 1,393B on `--budget 40`)
//   (b) ignores rendered headers, `NN | ` line-number prefixes, and `---`
//       separators in `applyBatchBodyBudget` (emitting 794B on `--budget 120`)
//   (c) drops the `#[cfg]` variant header and emits a misleading `--max-lines 0`
//       footer when `--budget` trims a multi-arm Rust symbol down to 1 variant
// ===========================================================================
test("P2-F12 [Surface 5 / TS + Rust]: c80 body --budget must account for --with-imports, rendered batch overhead, and multi-arm #[cfg] variant truncation honesty", async (t) => {
  await withWorkspace("f12ts", async ({ ws, c80 }) => {
    const files = {};
    const imports = [];
    for (let i = 0; i < 30; i++) {
      files[`src/imp_${i}.ts`] = `export const IMP_${i} = ${i};\n`;
      imports.push(`import { IMP_${i} } from "./imp_${i}";`);
    }
    files["src/big_imports.ts"] = [
      ...imports,
      "export function tiny(): number {",
      "  return IMP_0 + IMP_1;",
      "}",
      "export function tiny2(): number {",
      "  return IMP_2 + IMP_3;",
      "}",
    ].join("\n") + "\n";
    files["src/short_lines.ts"] = [1, 2, 3, 4]
      .map((n) =>
        [
          `export function f${n}() {`,
          "  const a = 1;",
          "  const b = 2;",
          "  const c = 3;",
          "  const d = 4;",
          "  return a + b + c + d;",
          "}",
        ].join("\n"),
      )
      .join("\n") + "\n";
    setupTsProject(ws, files);

    await t.test("P2-F12a [TS]: single and batch body --with-imports --budget 40 must cap imports payload too", () => {
      const singleImp = c80(["body", "src/big_imports.ts::tiny", "--with-imports", "--budget", "40"]);
      assert.strictEqual(singleImp.status, 0, singleImp.stdout + singleImp.stderr);
      const singleImpBytes = Buffer.byteLength(singleImp.stdout, "utf8");
      assert.ok(
        singleImpBytes <= 400,
        `single body --with-imports --budget 40 must bound total output (imports included), got ${singleImpBytes} bytes`,
      );
    });

    await t.test("P2-F12b [TS]: batch body --budget 120 must account for headers, line-number prefixes, and separators", () => {
      const batchShort = c80([
        "body",
        "src/short_lines.ts::f1",
        "src/short_lines.ts::f2",
        "src/short_lines.ts::f3",
        "src/short_lines.ts::f4",
        "--budget",
        "120",
      ]);
      assert.strictEqual(batchShort.status, 0, batchShort.stdout + batchShort.stderr);
      const batchShortBytes = Buffer.byteLength(batchShort.stdout, "utf8");
      assert.ok(
        batchShortBytes <= 560,
        `batch body --budget 120 (480B) must account for headers/line-numbers/separators, got ${batchShortBytes} bytes`,
      );
    });
  });

  await t.test("P2-F12c [Rust]: budget-trimmed multi-arm #[cfg] output must keep variant context and not suggest --max-lines 0", { skip: !HAS_RUST }, async () => {
    await withWorkspace("f12rs", ({ ws, c80 }) => {
      writeFiles(ws, {
        "Cargo.toml": '[package]\nname = "f12rs"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          "#[cfg(unix)]",
          "pub fn multi_arm() -> &'static str {",
          '    let a = "11111111111111111111111111111111111111111111111111";',
          '    let b = "22222222222222222222222222222222222222222222222222";',
          '    let c = "33333333333333333333333333333333333333333333333333";',
          "    let _ = (b, c);",
          "    a",
          "}",
          "#[cfg(not(unix))]",
          "pub fn multi_arm() -> &'static str {",
          '    let x = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";',
          '    let y = "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy";',
          "    let _ = y;",
          "    x",
          "}",
        ].join("\n") + "\n",
      });
      assertCargoCheck(ws);

      const out = c80(["body", "src/lib.rs::multi_arm", "--budget", "40"]);
      assert.strictEqual(out.status, 0, out.stdout + out.stderr);
      assert.ok(
        out.stdout.includes("#[cfg] variants") || out.stdout.includes("variant"),
        `budget-trimmed multi-arm #[cfg] text output must still indicate sibling #[cfg] variants exist:\n${out.stdout}`,
      );
      assert.strictEqual(
        out.stdout.includes("re-run with --max-lines 0"),
        false,
        `budget-caused truncation must not falsely instruct 're-run with --max-lines 0' when --max-lines is already 0:\n${out.stdout}`,
      );
    });
  });
});
