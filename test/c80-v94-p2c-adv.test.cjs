"use strict";

/**
 * Phase 2 Loop 3 Adversarial Review (session-v94, c80 v0.7.2)
 *
 * Reproduces two genuine production defects uncovered while auditing Loop 3 DO fixes
 * (DO-1 outlineCore.ts, DO-2 commands/shape.ts, DO-3 bodyCore.ts, DO-4 importsSlice.ts)
 * and verifies passing adversarial controls with isolated C80_RUNTIME_DIR and 0-orphan teardown.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { execFile, spawnSync } = require("node:child_process");
const { promisify } = require("node:util");
const esbuild = require("esbuild");

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_DIST = path.join(REPO_ROOT, "dist", "c80.cjs");

function loadTsModule(relEntry) {
  const bundle = esbuild.buildSync({
    entryPoints: [path.join(REPO_ROOT, relEntry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    target: "node20",
  }).outputFiles[0].text;
  const filename = path.basename(relEntry).replace(/\.ts$/, ".cjs");
  const m = new Module(filename, module);
  m.paths = Module._nodeModulePaths(REPO_ROOT);
  m._compile(bundle, filename);
  return m.exports;
}

const outlineCore = loadTsModule("src/cli/outlineCore.ts");
const bodyCore = loadTsModule("src/cli/bodyCore.ts");
const importsSlice = loadTsModule("src/cli/importsSlice.ts");

function hasBin(bin, args = ["--version"]) {
  try {
    const r = spawnSync(bin, args, { stdio: "pipe", timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

const HAS_RUST = hasBin("cargo") && hasBin("rust-analyzer");

function minimalCargoToml(name) {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;
}

function listProcessesReferencing(needle) {
  if (process.platform !== "linux") {
    return [];
  }
  const r = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8", stdio: "pipe" });
  if (r.status !== 0 || !r.stdout) {
    return [];
  }
  const matches = [];
  for (const line of r.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const sp = trimmed.indexOf(" ");
    const pid = Number(sp > 0 ? trimmed.slice(0, sp) : trimmed);
    if (pid === process.pid) {
      continue;
    }
    if (trimmed.includes(needle)) {
      matches.push(trimmed);
    }
  }
  return matches;
}

async function runC80(args, opts) {
  const env = { ...process.env, C80_RUNTIME_DIR: opts.runtimeDir };
  delete env.C80_AGENT_ID;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_DIST, ...args], {
      cwd: opts.cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
      timeout: opts.timeoutMs ?? 60_000,
    });
    let json;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
    return { status: 0, stdout, stderr, json };
  } catch (err) {
    const stdout = typeof err.stdout === "string" ? err.stdout : "";
    const stderr = typeof err.stderr === "string" ? err.stderr : "";
    const status = typeof err.code === "number" ? err.code : 1;
    let json;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
    return { status, stdout, stderr, json };
  }
}

async function withSandbox(prefix, files, opts, fn) {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p2c-${prefix}-`));
  const ws = path.join(rootTmp, "ws");
  const runtimeDir = path.join(rootTmp, "rt");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  if (opts?.linkNodeModules) {
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(ws, "node_modules"), "dir");
  }

  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }

  if (opts?.rustLockDirs) {
    for (const relDir of opts.rustLockDirs) {
      const targetDir = relDir === "." ? ws : path.join(ws, relDir);
      const gen = spawnSync("cargo", ["generate-lockfile"], { cwd: targetDir, stdio: "pipe", timeout: 30_000 });
      assert.strictEqual(gen.status, 0, `cargo generate-lockfile failed in ${targetDir}: ${gen.stderr}`);
    }
  }

  try {
    await fn({ ws, runtimeDir, run: (args, cwd = ws) => runC80(args, { cwd, runtimeDir }) });
  } finally {
    await runC80(["stop", "--json"], { cwd: ws, runtimeDir });
    // Brief settle for child LSP reap, then verify 0 orphans referencing this isolated runtimeDir/ws.
    for (let attempt = 0; attempt < 20; attempt++) {
      if (listProcessesReferencing(runtimeDir).length === 0 && listProcessesReferencing(ws).length === 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const leftovers = [...listProcessesReferencing(runtimeDir), ...listProcessesReferencing(ws)];
    fs.rmSync(rootTmp, { recursive: true, force: true });
    assert.deepStrictEqual(leftovers, [], `orphan c80d / LSP processes survived teardown: ${JSON.stringify(leftovers)}`);
  }
}

// ============================================================================
// DEFECT P2c-F1 [Section 2D / DO-2]: commands/shape.ts fabricates "typescript"
// when all inline files are missing or a missing inline .rs is paired with a bare target
// ============================================================================

test("P2c-F1 [Section 2D / DO-2, Live E2E]: inline shape batches with missing non-TS files must NOT fabricate 'typescript' in meta.languageId or error messages", async (t) => {
  await t.test("P2c-F1a: all-missing inline .rs batch in pure Rust repo & .go+.py missing batch must NOT emit meta.languageId === 'typescript'", async () => {
    await withSandbox(
      "f1a-missing-rs",
      {
        "Cargo.toml": minimalCargoToml("pure_rust_f1a"),
        "src/lib.rs": "pub struct LiveRs { pub v: i32 }\n",
      },
      { rustLockDirs: ["."] },
      async (sb) => {
        // Control: single missing inline .rs omits meta.languageId cleanly
        const single = await sb.run(["shape", "src/missing1.rs::Foo", "--json"]);
        assert.strictEqual(single.status, 2);
        assert.notStrictEqual(single.json?.meta?.languageId, "typescript", "control: single missing .rs never reports typescript");

        // Bug: 2 missing inline .rs files in a pure Rust repo fabricate meta.languageId === "typescript"
        const batchRs = await sb.run(["shape", "src/missing1.rs::Foo", "src/missing2.rs::Bar", "--json"]);
        assert.strictEqual(batchRs.status, 2);
        assert.notStrictEqual(
          batchRs.json?.meta?.languageId,
          "typescript",
          `P2c-F1a: pure Rust all-missing batch fabricated meta.languageId='typescript'; got meta=${JSON.stringify(batchRs.json?.meta)}`,
        );

        // Bug: 2 missing inline files of DIFFERENT languages (.go + .py) fabricate meta.languageId === "typescript"
        const batchMixed = await sb.run(["shape", "src/missing.go::Foo", "src/missing.py::Bar", "--json"]);
        assert.strictEqual(batchMixed.status, 2);
        assert.strictEqual(
          batchMixed.json?.meta?.languageId,
          undefined,
          `P2c-F1a: mixed .go + .py missing batch must omit meta.languageId (not fabricate 'typescript'); got meta=${JSON.stringify(batchMixed.json?.meta)}`,
        );
      },
    );
  });

  await t.test("P2c-F1b: missing inline .rs + bare target without Cargo manifest must NOT blame 'typescript' in error.message or meta.languageId", async () => {
    await withSandbox("f1b-missing-rs-bare", {}, {}, async (sb) => {
      const res = await sb.run(["shape", "src/missing.rs::Foo", "BareType", "--json"]);
      assert.strictEqual(res.status, 2);
      assert.notStrictEqual(
        res.json?.meta?.languageId,
        "typescript",
        `P2c-F1b: missing .rs + bare target must NOT emit meta.languageId='typescript'; got meta=${JSON.stringify(res.json?.meta)}`,
      );
      const bareItem = res.json?.result?.results?.[1];
      assert.ok(bareItem && !bareItem.ok, `expected failed bare item; got ${JSON.stringify(bareItem)}`);
      assert.strictEqual(
        /typescript/i.test(bareItem.error?.message ?? ""),
        false,
        `P2c-F1b: BareType error message must NOT blame 'typescript' when inline target was .rs; got: ${bareItem.error?.message}`,
      );
    });
  });
});

// ============================================================================
// DEFECT P2c-F2 [Section 2D / DO-1]: hasInactiveRustCfgItems misses cfg_if!
// blocks that begin with use / pub use / extern crate before item declarations
// ============================================================================

test("P2c-F2 [Section 2D / DO-1]: hasInactiveRustCfgItems & live Rust outline must detect cfg_if! blocks whose leading statement is use / pub use / extern crate", async (t) => {
  await t.test("P2c-F2a [Unit]: hasInactiveRustCfgItems detects cfg_if! with leading use/pub use/extern crate while excluding use-only blocks", () => {
    const positiveRows = [
      {
        name: "cfg_if with leading use + pub fn",
        src: [
          "cfg_if::cfg_if! {",
          '    if #[cfg(target_os = "none")] {',
          "        use core::arch::asm;",
          "",
          "        pub fn _start() -> ! {",
          "            loop {}",
          "        }",
          "    }",
          "}",
          "",
        ].join("\n"),
      },
      {
        name: "cfg_if with leading pub use + pub struct",
        src: [
          "cfg_if::cfg_if! {",
          '    if #[cfg(target_os = "none")] {',
          "        pub use crate::Helper;",
          "        pub struct ThumbReg { pub addr: usize }",
          "    }",
          "}",
          "",
        ].join("\n"),
      },
      {
        name: "cfg_if with leading extern crate + pub fn",
        src: [
          "cfg_if::cfg_if! {",
          '    if #[cfg(target_os = "none")] {',
          "        extern crate alloc;",
          "        pub fn init() {}",
          "    }",
          "}",
          "",
        ].join("\n"),
      },
    ];

    for (const row of positiveRows) {
      assert.strictEqual(
        outlineCore.hasInactiveRustCfgItems(row.src),
        true,
        `P2c-F2a [${row.name}]: expected hasInactiveRustCfgItems === true, got false`,
      );
    }

    // Negative control: cfg_if block containing ONLY a private use statement (zero item declarations)
    const useOnly = [
      "cfg_if::cfg_if! {",
      '    if #[cfg(target_os = "none")] {',
      "        use core::fmt;",
      "    }",
      "}",
      "",
    ].join("\n");
    assert.strictEqual(
      outlineCore.hasInactiveRustCfgItems(useOnly),
      false,
      "control: cfg_if block with only private use and no item declarations must stay false",
    );
  });

  await t.test("P2c-F2b [Live Rust E2E]: c80 outline on cfg_if_use.rs (default, --exported, dir mode) must emit inactiveCfgHint: true and warning", async (st) => {
    if (!HAS_RUST) {
      st.skip("cargo / rust-analyzer unavailable");
      return;
    }
    const cfgIfUseSrc = [
      "cfg_if::cfg_if! {",
      '    if #[cfg(target_os = "none")] {',
      "        use core::arch::asm;",
      "",
      "        pub fn _start() -> ! {",
      "            loop {}",
      "        }",
      "    }",
      "}",
      "",
    ].join("\n");

    await withSandbox(
      "f2b-cfg-if-use",
      {
        "Cargo.toml": minimalCargoToml("f2b_cfg_if_use"),
        "src/lib.rs": "pub mod cfg_if_use;\npub fn host_entry() -> i32 { 1 }\n",
        "src/cfg_if_use.rs": cfgIfUseSrc,
      },
      { rustLockDirs: ["."] },
      async (sb) => {
        const def = await sb.run(["outline", "src/cfg_if_use.rs", "--json"]);
        assert.strictEqual(def.status, 0, def.stdout + def.stderr);
        assert.deepStrictEqual(def.json?.result?.symbols, [], "rig sanity: host rust-analyzer returns 0 active symbols");
        assert.strictEqual(
          def.json?.result?.inactiveCfgHint,
          true,
          `P2c-F2b: default outline on cfg_if_use.rs must set inactiveCfgHint: true; got result=${JSON.stringify(def.json?.result)}`,
        );
        assert.ok(
          (def.json?.meta?.warnings ?? []).some((w) => w.includes("cfg_if_use.rs") && /#\[cfg/i.test(w)),
          `P2c-F2b: meta.warnings must include cfg_if_use.rs hint; got ${JSON.stringify(def.json?.meta?.warnings)}`,
        );

        const dir = await sb.run(["outline", "src", "--json"]);
        assert.strictEqual(dir.status, 0, dir.stdout + dir.stderr);
        const entry = dir.json?.result?.results?.find((r) => path.basename(r.file) === "cfg_if_use.rs");
        assert.strictEqual(
          entry?.result?.inactiveCfgHint,
          true,
          `P2c-F2b: directory outline must set inactiveCfgHint: true on cfg_if_use.rs; got ${JSON.stringify(entry)}`,
        );
      },
    );
  });
});

// ============================================================================
// VERIFIED CONTROLS (DO-1, DO-2, DO-3, DO-4)
// ============================================================================

test("Control 1 [DO-1, Live Rust E2E]: #[cfg(test)]-only, pub use + #[cfg(test)], and filtered cfg_if! behave cleanly across default/--exported/--match/--kind/dir", async (st) => {
  if (!HAS_RUST) {
    st.skip("cargo / rust-analyzer unavailable");
    return;
  }
  await withSandbox(
    "ctrl1-do1",
    {
      "Cargo.toml": minimalCargoToml("ctrl1_do1"),
      "src/lib.rs": [
        "pub mod only_tests;",
        "pub mod reexp_tests;",
        "pub mod cfg_if_mod;",
        "pub struct ExportedThing { pub v: i32 }",
        "",
      ].join("\n"),
      "src/only_tests.rs": "#[cfg(test)]\nmod tests {\n    #[test]\n    fn ok() { assert_eq!(1, 1); }\n}\n",
      "src/reexp_tests.rs": "pub use crate::ExportedThing;\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn ok() { assert_eq!(1, 1); }\n}\n",
      "src/cfg_if_mod.rs": [
        '#![cfg_attr(target_os = "none", no_std)]',
        "cfg_if::cfg_if! {",
        '    if #[cfg(target_os = "none")] {',
        "        pub struct ThumbTimer { pub ticks: u64 }",
        "    }",
        "}",
        "",
      ].join("\n"),
    },
    { rustLockDirs: ["."] },
    async (sb) => {
      // only_tests.rs under --exported must NOT emit inactiveCfgHint (has active mod tests before --exported)
      const otExp = await sb.run(["outline", "src/only_tests.rs", "--exported", "--json"]);
      assert.strictEqual(otExp.status, 0);
      assert.deepStrictEqual(otExp.json.result.symbols, []);
      assert.strictEqual(otExp.json.result.inactiveCfgHint, undefined);

      // reexp_tests.rs under --exported keeps ExportedThing reexport and no false hint
      const reExp = await sb.run(["outline", "src/reexp_tests.rs", "--exported", "--json"]);
      assert.strictEqual(reExp.status, 0);
      assert.strictEqual(reExp.json.result.symbols.length, 1);
      assert.strictEqual(reExp.json.result.symbols[0].kind, "reexport");
      assert.strictEqual(reExp.json.result.inactiveCfgHint, undefined);

      // cfg_if_mod.rs: unfiltered -> hint true; --match / --kind -> hint undefined
      const ciExp = await sb.run(["outline", "src/cfg_if_mod.rs", "--exported", "--json"]);
      assert.strictEqual(ciExp.json.result.inactiveCfgHint, true);
      const ciMatch = await sb.run(["outline", "src/cfg_if_mod.rs", "--match", "Thumb", "--json"]);
      assert.strictEqual(ciMatch.json.result.inactiveCfgHint, undefined);
      const ciKind = await sb.run(["outline", "src/cfg_if_mod.rs", "--kind", "struct", "--json"]);
      assert.strictEqual(ciKind.json.result.inactiveCfgHint, undefined);

      // Directory mode: cfg_if_mod.rs gets hint, only_tests.rs & reexp_tests.rs do NOT
      const dir = await sb.run(["outline", "src", "--json"]);
      assert.strictEqual(dir.status, 0);
      const byBase = new Map(dir.json.result.results.map((r) => [path.basename(r.file), r.result]));
      assert.strictEqual(byBase.get("cfg_if_mod.rs")?.inactiveCfgHint, true);
      assert.strictEqual(byBase.get("only_tests.rs")?.inactiveCfgHint, undefined);
      assert.strictEqual(byBase.get("reexp_tests.rs")?.inactiveCfgHint, undefined);
    },
  );
});

test("Control 2 [DO-2, Live TS + Rust E2E]: homogeneous, 2-root same-lang, and tight --budget 200 / 50 cross-lang shape batches honor meta & byte ceilings", async (st) => {
  if (!HAS_RUST) {
    st.skip("cargo / rust-analyzer unavailable");
    return;
  }
  const tsconfig = JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs", strict: true } });
  await withSandbox(
    "ctrl2-do2",
    {
      "pkgA/tsconfig.json": tsconfig,
      "pkgB/tsconfig.json": tsconfig,
      "pkgA/src/a.ts": [
        "export interface TypeA { id: string; }",
        "export interface BigTs {",
        ...Array.from({ length: 30 }, (_, i) => `  field_${i}: string;`),
        "}",
        "",
      ].join("\n"),
      "pkgA/src/a2.ts": "export interface TypeA2 { name: string; }\n",
      "pkgB/src/b.ts": "export interface TypeB { ok: boolean; }\n",
      "crateR/Cargo.toml": minimalCargoToml("ctrl2_crate_r"),
      "crateR/src/lib.rs": [
        "pub mod m1 { pub struct Dup { pub a: i32 } }",
        "pub mod m2 { pub struct Dup { pub b: i32 } }",
        "pub struct BigRs {",
        ...Array.from({ length: 30 }, (_, i) => `    pub field_${i}: u64,`),
        "}",
        "",
      ].join("\n"),
    },
    { linkNodeModules: true, rustLockDirs: ["crateR"] },
    async (sb) => {
      // 1-root homogeneous preserves both meta.languageId and meta.projectRoot
      const homo = await sb.run(["shape", "pkgA/src/a.ts::TypeA", "pkgA/src/a2.ts::TypeA2", "--json"]);
      assert.strictEqual(homo.status, 0, homo.stdout + homo.stderr);
      assert.strictEqual(homo.json.meta.languageId, "typescript");
      assert.ok(homo.json.meta.projectRoot.endsWith("pkgA"));

      // 2-root same-lang preserves meta.languageId and omits meta.projectRoot
      const twoRoots = await sb.run(["shape", "pkgA/src/a.ts::TypeA", "pkgB/src/b.ts::TypeB", "--json"]);
      assert.strictEqual(twoRoots.status, 0, twoRoots.stdout + twoRoots.stderr);
      assert.strictEqual(twoRoots.json.meta.languageId, "typescript");
      assert.strictEqual(twoRoots.json.meta.projectRoot, undefined);

      // Cross-lang mixed ok + ambiguous + not-found under --budget 200 and --budget 50
      for (const b of [200, 50]) {
        const args = [
          "shape",
          "pkgA/src/a.ts::BigTs",
          "crateR/src/lib.rs::BigRs",
          "crateR/src/lib.rs::Dup",
          "crateR/src/lib.rs::NoSuch",
          "--budget",
          String(b),
        ];
        const resT = await sb.run(args);
        const resJ = await sb.run([...args, "--json"]);
        assert.strictEqual(resT.status, 0, resT.stdout + resT.stderr);
        assert.strictEqual(resJ.status, 0, resJ.stdout + resJ.stderr);
        assert.ok(Buffer.byteLength(resT.stdout, "utf8") <= b * 4, `budget ${b} exceeded ${b * 4} B`);
        assert.strictEqual(resT.stdout.includes("--budget 0"), false);
        assert.strictEqual(resJ.json.meta.languageId, undefined);
        assert.strictEqual(resJ.json.meta.projectRoot, undefined);
      }

      // Single-target non-regression
      const single = await sb.run(["shape", "pkgA/src/a.ts::TypeA", "--json"]);
      assert.strictEqual(single.status, 0);
      assert.strictEqual(single.json.meta.languageId, "typescript");
      assert.ok(single.json.meta.projectRoot.endsWith("pkgA"));
    },
  );
});

test("Control 3 [DO-3, Unit]: applyBodyBudget multi-variant --max-lines + --with-imports and centered header near 9,500 B never overflow or coach '--budget 0'", () => {
  const ws = "/ws";
  const rel = "crates/very_long_workspace_crate/src/deeply/nested/module_file.rs";
  const file = path.join(ws, rel);
  const makeBodyOfBytes = (targetBytes, nLines) => {
    const per = Math.max(1, Math.floor((targetBytes - (nLines - 1)) / nLines));
    const rem = Math.max(0, targetBytes - (nLines - 1) - per * nLines);
    return Array.from({ length: nLines }, (_, i) => "a".repeat(per + (i === nLines - 1 ? rem : 0))).join("\n");
  };
  const importsLarge = {
    startLine: 1,
    endLine: 30,
    text: Array.from({ length: 30 }, (_, i) => `use crate::mod_${i}::Item${i};`).join("\n"),
  };

  // Multi-variant with v0 pre-truncated by --max-lines + imports + tight ceiling forcing v1 drop/truncation
  for (const budgetTokens of [2375, 2200, 500]) {
    const maxBytes = budgetTokens * 4;
    for (const raw of [false, true]) {
      for (const strictMaxBytes of [false, true]) {
        for (let delta = -350; delta <= 150; delta += 25) {
          const perVarRaw = Math.max(80, Math.floor((maxBytes + delta) / 2) - 25 * (raw ? 0 : 6));
          const v0 = {
            cfg: "#[cfg(unix)]",
            defLine: 15,
            startLine: 15,
            endLine: 39,
            totalSymbolLines: 120,
            truncated: true,
            truncatedBy: "max-lines",
            body: makeBodyOfBytes(perVarRaw, 25),
          };
          const v1 = {
            cfg: "#[cfg(windows)]",
            defLine: 215,
            startLine: 215,
            endLine: 239,
            totalSymbolLines: 25,
            truncated: false,
            body: makeBodyOfBytes(perVarRaw, 25),
          };
          const res = {
            file,
            languageId: "rust",
            symbol: "multi_fn",
            kind: "fn",
            defLine: 15,
            startLine: 15,
            endLine: 39,
            totalSymbolLines: 120,
            truncated: true,
            truncatedBy: "max-lines",
            body: v0.body,
            variants: [v0, v1],
            totalVariants: 2,
            imports: importsLarge,
          };
          const out = bodyCore.applyBodyBudget(res, budgetTokens, { raw, headerPath: rel, strictMaxBytes });
          const text = bodyCore.formatBodyText(out, ws, { raw });
          const bytes = Buffer.byteLength(text, "utf8");
          assert.strictEqual(text.includes("--budget 0"), false, "no --budget 0 coaching");
          assert.ok(bytes <= 9500, `shell overflow: ${bytes} > 9500`);
          if (strictMaxBytes) {
            assert.ok(bytes <= maxBytes, `strictMaxBytes overflow: ${bytes} > ${maxBytes}`);
          }
        }
      }
    }
  }

  // Centered <header> with --max-lines near 9,500 B
  for (const raw of [false, true]) {
    for (const strictMaxBytes of [false, true]) {
      for (let delta = -300; delta <= 100; delta += 25) {
        const targetRaw = Math.max(100, 9500 + delta - 40 * (raw ? 0 : 6));
        const res = {
          file,
          languageId: "rust",
          symbol: "<header>",
          kind: "header",
          defLine: 1,
          startLine: 100,
          endLine: 139,
          totalSymbolLines: 300,
          truncated: true,
          truncatedBy: "max-lines",
          anchoredLine: 120,
          body: makeBodyOfBytes(targetRaw, 40),
        };
        const out = bodyCore.applyBodyBudget(res, 2375, { raw, headerPath: rel, strictMaxBytes, anchorLine: 120 });
        const text = bodyCore.formatBodyText(out, ws, { raw });
        const bytes = Buffer.byteLength(text, "utf8");
        assert.strictEqual(text.includes("--budget 0"), false);
        assert.ok(bytes <= 9500, `centered header overflow: ${bytes} > 9500`);
      }
    }
  }
});

test("Control 4 [DO-4, Unit]: extractFileHeaderSlice preserves Rust /** exclusion and TS/JS/Go/C# blank-line-or-EOF barrier", () => {
  // Rust blank-separated /** doc */ MUST return undefined; plain /* banner */ returns 1..3
  assert.strictEqual(
    importsSlice.extractFileHeaderSlice("/**\n * Rust doc\n */\n\npub fn f() {}\n", "rust", 1),
    undefined,
  );
  const rustPlain = importsSlice.extractFileHeaderSlice("/*\n * Banner\n */\n\npub fn f() {}\n", "rust", 1);
  assert.deepStrictEqual([rustPlain?.startLine, rustPlain?.endLine], [1, 3]);

  // TS contiguous /** doc */ MUST return undefined; blank-separated /** header */ returns 1..3
  assert.strictEqual(
    importsSlice.extractFileHeaderSlice("/**\n * Doc for f\n */\nexport function f() {}\n", "typescript", 1),
    undefined,
  );
  const tsHdr = importsSlice.extractFileHeaderSlice("/**\n * File header\n */\n\nexport function f() {}\n", "typescript", 2);
  assert.deepStrictEqual([tsHdr?.startLine, tsHdr?.endLine], [1, 3]);

  // Go & C# blank-separated /** header */ vs contiguous /** doc */ and C# /// XML doc exclusion
  const goHdr = importsSlice.extractFileHeaderSlice("/**\n * Go header\n */\n\nfunc main() {}\n", "go", 1);
  assert.deepStrictEqual([goHdr?.startLine, goHdr?.endLine], [1, 3]);
  assert.strictEqual(
    importsSlice.extractFileHeaderSlice("/**\n * Go doc\n */\nfunc main() {}\n", "go", 1),
    undefined,
  );
  const csHdr = importsSlice.extractFileHeaderSlice("/**\n * CS header\n */\n\npublic class A {}\n", "csharp", 1);
  assert.deepStrictEqual([csHdr?.startLine, csHdr?.endLine], [1, 3]);
  assert.strictEqual(
    importsSlice.extractFileHeaderSlice("/// <summary>Doc</summary>\n\npublic class A {}\n", "csharp", 1),
    undefined,
  );
});
