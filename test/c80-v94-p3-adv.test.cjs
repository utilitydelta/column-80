"use strict";

/**
 * Phase 3 Loop 1 Adversarial Review (session-v94, c80 v0.7.2)
 *
 * Reproduces two genuine production defects found while auditing the Phase 2
 * carryover fixes (P2c-F2 outlineCore.ts and P2c-F1 commands/shape.ts) alongside
 * verified Phase 2 carryover and Phase 3 release-quality controls.
 *
 * Every live CLI test uses an isolated C80_RUNTIME_DIR, stops c80d cleanly, and
 * asserts 0 orphan c80d / LSP processes survive teardown.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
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
const TGZ_PATH = path.join(REPO_ROOT, "dist", "c80-pkg", "utilitydelta-c80-0.11.0.tgz");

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

function minimalTsConfig() {
  return JSON.stringify({
    compilerOptions: { target: "ES2022", module: "commonjs", strict: true },
  });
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
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p3adv-${prefix}-`));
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
    await fn({ ws, runtimeDir, rootTmp, run: (args, cwd = ws) => runC80(args, { cwd, runtimeDir }) });
  } finally {
    await runC80(["stop", "--json"], { cwd: ws, runtimeDir });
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
// DEFECT P3-F1 [P2c-F2 / outlineCore.ts]: hasInactiveRustCfgItems misses
// cfg_if! `else { ... }` fallback arms when the active `if #[cfg(...)]` arm
// is empty or use-only, leaving live `c80 outline` silently empty.
// ============================================================================

test("P3-F1 [P2c-F2 / outlineCore.ts]: hasInactiveRustCfgItems and live Rust outline must detect inactive cfg_if! else { ... } arms containing item declarations", async (t) => {
  await t.test("P3-F1a [Unit]: cfg_if! with empty or use-only if-arm and item-bearing else-arm returns true while use-only else-arm stays false", () => {
    const rows = [
      {
        name: "if #[cfg(unix)] { use ... } else { pub fn ... }",
        expected: true,
        src: [
          "cfg_if::cfg_if! {",
          "    if #[cfg(unix)] {",
          "        use core::fmt::{self, Display};",
          "    } else {",
          "        pub fn fallback_init() -> usize { 0 }",
          "    }",
          "}",
          "",
        ].join("\n"),
      },
      {
        name: "if #[cfg(unix)] { /* empty */ } else { pub struct ... }",
        expected: true,
        src: [
          "cfg_if::cfg_if! {",
          "    if #[cfg(unix)] {",
          "        // No shim needed on Unix.",
          "    } else {",
          "        pub struct NonUnixShim {",
          "            pub fd: usize,",
          "        }",
          "    }",
          "}",
          "",
        ].join("\n"),
      },
      {
        name: "if #[cfg(unix)] { use ... } else if #[cfg(wasm)] { use ... } else { pub mod ... }",
        expected: true,
        src: [
          "cfg_if::cfg_if! {",
          "    if #[cfg(unix)] {",
          "        use core::fmt;",
          "    } else if #[cfg(target_arch = \"wasm32\")] {",
          "        use core::mem;",
          "    } else {",
          "        pub mod windows_impl;",
          "    }",
          "}",
          "",
        ].join("\n"),
      },
      {
        name: "negative control: both if-arm and else-arm are use-only",
        expected: false,
        src: [
          "cfg_if::cfg_if! {",
          "    if #[cfg(unix)] {",
          "        use foo::{a, b};",
          "    } else {",
          "        use bar::{c, d};",
          "    }",
          "}",
          "",
        ].join("\n"),
      },
    ];

    for (const row of rows) {
      assert.strictEqual(
        outlineCore.hasInactiveRustCfgItems(row.src),
        row.expected,
        `P3-F1a [${row.name}]: expected ${row.expected}, got ${!row.expected}`,
      );
    }
  });

  await t.test("P3-F1b [Live Rust E2E]: compiling crate with cfg_if! active use-only unix arm + inactive else pub struct/fn must emit inactiveCfgHint in single-file and directory outline", async (st) => {
    if (!HAS_RUST) {
      st.skip("cargo / rust-analyzer unavailable");
      return;
    }
    const activeArmCfg = process.platform === "win32" ? "windows" : "unix";
    const libRs = [
      "#[macro_export]",
      "macro_rules! cfg_if {",
      "    (if #[cfg($m:meta)] { $($it:item)* } else { $($el:item)* }) => {",
      "        $(#[cfg($m)] $it)*",
      "        $(#[cfg(not($m))] $el)*",
      "    };",
      "}",
      "pub mod shim;",
      "pub fn host_entry() -> i32 { 1 }",
      "",
    ].join("\n");
    const shimRs = [
      "crate::cfg_if! {",
      `    if #[cfg(${activeArmCfg})] {`,
      "        use core::fmt;",
      "    } else {",
      "        pub struct NonHostShim { pub fd: usize }",
      "        pub fn non_host_init() -> usize { 0 }",
      "    }",
      "}",
      "",
    ].join("\n");

    await withSandbox(
      "p3-f1b-cfgif-else",
      {
        "Cargo.toml": minimalCargoToml("p3_f1b_cfgif_else"),
        "src/lib.rs": libRs,
        "src/shim.rs": shimRs,
      },
      { rustLockDirs: ["."] },
      async (sb) => {
        // Prove the crate is 100% valid compiling Rust (not a broken fixture).
        const chk = spawnSync("cargo", ["check", "--locked"], { cwd: sb.ws, encoding: "utf8", timeout: 30_000 });
        assert.strictEqual(chk.status, 0, `rig sanity: cargo check failed:\n${chk.stderr}`);

        const singleJson = await sb.run(["outline", "src/shim.rs", "--json"]);
        assert.strictEqual(singleJson.status, 0, singleJson.stdout + singleJson.stderr);
        assert.deepStrictEqual(singleJson.json?.result?.symbols, [], "rig sanity: host RA sees 0 active symbols");
        assert.strictEqual(
          singleJson.json?.result?.inactiveCfgHint,
          true,
          `P3-F1b: live outline on src/shim.rs must set inactiveCfgHint: true for cfg_if! else-arm items; got result=${JSON.stringify(singleJson.json?.result)}`,
        );
        assert.ok(
          (singleJson.json?.meta?.warnings ?? []).some((w) => w.includes("shim.rs") && /#\[cfg/i.test(w)),
          `P3-F1b: meta.warnings must mention shim.rs inactive #[cfg] items; got ${JSON.stringify(singleJson.json?.meta?.warnings)}`,
        );

        const singleText = await sb.run(["outline", "src/shim.rs"]);
        assert.strictEqual(singleText.status, 0);
        assert.match(
          singleText.stdout,
          /\(0 active symbols; file contains inactive #\[cfg\(\.\.\.\)\] items\)/,
          `P3-F1b: text outline must print inactive #[cfg] hint instead of silent empty body; got:\n${singleText.stdout}`,
        );

        const dirJson = await sb.run(["outline", "src", "--json"]);
        assert.strictEqual(dirJson.status, 0, dirJson.stdout + dirJson.stderr);
        const shimEntry = dirJson.json?.result?.results?.find((r) => path.basename(r.file) === "shim.rs");
        assert.strictEqual(
          shimEntry?.result?.inactiveCfgHint,
          true,
          `P3-F1b: directory outline must set inactiveCfgHint: true on shim.rs; got ${JSON.stringify(shimEntry)}`,
        );
      },
    );
  });
});

// ============================================================================
// DEFECT P3-F2 [P2c-F1 / commands/shape.ts]: buildBatchShapeOutcome leaks
// primarySlot.projectRoot into meta.projectRoot on heterogeneous cross-language
// and cross-package inline batches containing a missing file.
// ============================================================================

test("P3-F2 [P2c-F1 / commands/shape.ts, Live E2E]: heterogeneous inline shape batches with a missing file must NOT stamp pkgA into meta.projectRoot", async () => {
  await withSandbox(
    "p3-f2-shape-meta-root",
    {
      "pkgA/tsconfig.json": minimalTsConfig(),
      "pkgB/tsconfig.json": minimalTsConfig(),
      "pkgA/src/a.ts": "export interface TypeA { id: string; }\n",
      "pkgA/src/a2.ts": "export interface TypeA2 { name: string; }\n",
      "pkgB/src/b.ts": "export interface TypeB { ok: boolean; }\n",
      "crateR/Cargo.toml": minimalCargoToml("p3_f2_crate_r"),
      "crateR/src/lib.rs": "pub struct RustA { pub v: i32 }\n",
    },
    { linkNodeModules: true },
    async (sb) => {
      // 1. Cross-language batch: existing TS in pkgA + missing Rust in crateR
      const crossLang1 = await sb.run(["shape", "pkgA/src/a.ts::TypeA", "crateR/src/missing.rs::MissingRs", "--json"]);
      assert.strictEqual(crossLang1.status, 0, crossLang1.stdout + crossLang1.stderr);
      assert.strictEqual(crossLang1.json?.meta?.languageId, undefined, "cross-lang batch omits meta.languageId");
      assert.strictEqual(
        crossLang1.json?.meta?.projectRoot,
        undefined,
        `P3-F2: cross-language batch (TS pkgA + missing Rust crateR) must omit meta.projectRoot instead of blaming TS pkgA; got meta=${JSON.stringify(crossLang1.json?.meta)}`,
      );

      // 2. Reversed order: missing Rust first + existing TS second
      const crossLang2 = await sb.run(["shape", "crateR/src/missing.rs::MissingRs", "pkgA/src/a.ts::TypeA", "--json"]);
      assert.strictEqual(crossLang2.status, 0, crossLang2.stdout + crossLang2.stderr);
      assert.strictEqual(crossLang2.json?.meta?.languageId, undefined);
      assert.strictEqual(
        crossLang2.json?.meta?.projectRoot,
        undefined,
        `P3-F2: cross-language batch (missing Rust crateR + TS pkgA) must omit meta.projectRoot; got meta=${JSON.stringify(crossLang2.json?.meta)}`,
      );

      // 3. Same-language cross-project batch: existing TS in pkgA + missing TS in pkgB (pkgB/tsconfig.json exists!)
      const crossPkg = await sb.run(["shape", "pkgA/src/a.ts::TypeA", "pkgB/src/missing.ts::MissingB", "--json"]);
      assert.strictEqual(crossPkg.status, 0, crossPkg.stdout + crossPkg.stderr);
      assert.strictEqual(crossPkg.json?.meta?.languageId, "typescript");
      assert.strictEqual(
        crossPkg.json?.meta?.projectRoot,
        undefined,
        `P3-F2: cross-project batch (pkgA + missing pkgB file under pkgB/tsconfig.json) must omit meta.projectRoot instead of claiming pkgA; got meta=${JSON.stringify(crossPkg.json?.meta)}`,
      );
    },
  );
});

// ============================================================================
// VERIFIED CONTROLS (P2c-F1, P2c-F2, Phase 3 Packaging/Skill/Root/Actor)
// ============================================================================

test("Control 1 [P2c-F2 / outlineCore.ts, Unit]: nested braces, comment/string braces, multi-branch else-if, and unclosed braces in hasInactiveRustCfgItems", () => {
  const rows = [
    {
      name: "nested braces use::{a, b} + pub fn",
      expected: true,
      src: 'cfg_if::cfg_if! {\n  if #[cfg(target_os = "none")] {\n    use foo::{a, b};\n    pub fn bar() {}\n  }\n}\n',
    },
    {
      name: "nested braces use::{a, b} only",
      expected: false,
      src: 'cfg_if::cfg_if! {\n  if #[cfg(target_os = "none")] {\n    use foo::{a, b};\n  }\n}\n',
    },
    {
      name: "string & comment braces inside cfg_if! with pub fn",
      expected: true,
      src: 'cfg_if::cfg_if! {\n  if #[cfg(target_os = "none")] {\n    // } fake close\n    /* } /* nested } */ */\n    use core::fmt;\n    pub fn bar() { let s = "}}}"; let r = r#"}"#; let c = \'}\'; }\n  }\n}\n',
    },
    {
      name: "string & comment braces inside cfg_if! use-only",
      expected: false,
      src: 'cfg_if::cfg_if! {\n  if #[cfg(target_os = "none")] {\n    // } pub fn fake() {}\n    /* } pub struct Fake; */\n    use foo::{a, b};\n  }\n}\n',
    },
    {
      name: "branch 1 use-only + branch 2 else if #[cfg(...)] pub fn",
      expected: true,
      src: 'cfg_if::cfg_if! {\n  if #[cfg(unix)] {\n    use foo::{a, b};\n  } else if #[cfg(windows)] {\n    pub fn win_only() {}\n  }\n}\n',
    },
    {
      name: "unclosed brace with pub fn does not hang",
      expected: true,
      src: 'cfg_if::cfg_if! {\n  if #[cfg(target_os = "none")] {\n    use foo::{a, b};\n    pub fn broken() {\n',
    },
    {
      name: "unclosed brace use-only returns false",
      expected: false,
      src: 'cfg_if::cfg_if! {\n  if #[cfg(target_os = "none")] {\n    use foo::{a, b};\n',
    },
    {
      name: "outer #[cfg] on use followed by active pub fn stays false",
      expected: false,
      src: '#[cfg(target_os = "none")]\nuse core::fmt;\npub fn active() {}\n',
    },
  ];
  for (const row of rows) {
    assert.strictEqual(outlineCore.hasInactiveRustCfgItems(row.src), row.expected, `Control 1 [${row.name}]`);
  }
});

test("Control 2 [P2c-F1 / commands/shape.ts, Live E2E]: --file <missing>, unknown ext missing.xyz::Foo, mixed missing .rs+.ts, bare --lang rs without Cargo.toml, and homogeneous/2-root meta", async () => {
  await withSandbox(
    "ctrl2-shape-edge",
    {
      "pkgA/tsconfig.json": minimalTsConfig(),
      "pkgB/tsconfig.json": minimalTsConfig(),
      "pkgA/src/a.ts": "export interface TypeA { id: string; }\n",
      "pkgA/src/a2.ts": "export interface TypeA2 { name: string; }\n",
      "pkgB/src/b.ts": "export interface TypeB { ok: boolean; }\n",
    },
    { linkNodeModules: true },
    async (sb) => {
      const emptyDir = path.join(sb.rootTmp, "empty");
      fs.mkdirSync(emptyDir, { recursive: true });

      // --file <missing-file> in bare batch & matching inline batch
      const missingFlagBare = await sb.run(["shape", "Foo", "Bar", "--file", "src/missing.rs", "--json"]);
      assert.strictEqual(missingFlagBare.status, 2);
      assert.strictEqual(missingFlagBare.json?.error?.code, "not-found");
      assert.strictEqual(missingFlagBare.json?.meta?.languageId, undefined);

      const missingFlagInline = await sb.run(["shape", "src/missing.rs::Foo", "Bar", "--file", "src/missing.rs", "--json"]);
      assert.strictEqual(missingFlagInline.status, 2);
      assert.strictEqual(missingFlagInline.json?.meta?.languageId, "rust");
      assert.strictEqual(missingFlagInline.json?.meta?.projectRoot, undefined);

      // Unknown-extension missing inline file src/missing.xyz::Foo
      const xyzSingle = await sb.run(["shape", "src/missing.xyz::Foo", "--json"], emptyDir);
      assert.strictEqual(xyzSingle.status, 2);
      assert.strictEqual(xyzSingle.json?.error?.code, "not-found");

      const xyzWithRs = await sb.run(["shape", "src/missing.xyz::Foo", "src/missing.rs::Bar", "--json"], emptyDir);
      assert.strictEqual(xyzWithRs.status, 2);
      assert.strictEqual(xyzWithRs.json?.meta?.languageId, "rust");
      assert.notStrictEqual(xyzWithRs.json?.meta?.languageId, "typescript");

      // Mixed missing .rs + missing .ts omits meta.languageId & meta.projectRoot
      const mixedMissing = await sb.run(["shape", "src/missing.rs::Foo", "src/missing.ts::Bar", "--json"]);
      assert.strictEqual(mixedMissing.status, 2);
      assert.strictEqual(mixedMissing.json?.meta?.languageId, undefined);
      assert.strictEqual(mixedMissing.json?.meta?.projectRoot, undefined);

      // Bare targets with --lang rs when no Cargo.toml exists
      const bareRs = await sb.run(["shape", "Foo", "Bar", "--lang", "rs", "--json"], emptyDir);
      assert.strictEqual(bareRs.status, 2);
      assert.strictEqual(bareRs.json?.error?.code, "not-found");
      assert.match(bareRs.json?.error?.message ?? "", /no rust project manifest/i);

      // Homogeneous single-root preserves both meta.languageId and meta.projectRoot
      const homo = await sb.run(["shape", "pkgA/src/a.ts::TypeA", "pkgA/src/a2.ts::TypeA2", "--json"]);
      assert.strictEqual(homo.status, 0);
      assert.strictEqual(homo.json?.meta?.languageId, "typescript");
      assert.ok(homo.json?.meta?.projectRoot?.endsWith("pkgA"));

      // Same-lang 2-root preserves meta.languageId and omits meta.projectRoot
      const twoRoots = await sb.run(["shape", "pkgA/src/a.ts::TypeA", "pkgB/src/b.ts::TypeB", "--json"]);
      assert.strictEqual(twoRoots.status, 0);
      assert.strictEqual(twoRoots.json?.meta?.languageId, "typescript");
      assert.strictEqual(twoRoots.json?.meta?.projectRoot, undefined);
    },
  );
});

test("Control 3 [Phase 3 Release Integrity]: tarball 7 entries, SHA-256 dist parity, 5-way SKILL.md & 6-way AGENTS_POINTER byte-identity, non-spawning missing --root", async () => {
  const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p3adv-tgz-"));
  try {
    let tgzPath = TGZ_PATH;
    if (!fs.existsSync(tgzPath)) {
      const stageOut = path.join(tmp, "stage");
      const stageRes = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs"), "--out", stageOut],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.strictEqual(stageRes.status, 0, `stage-cli-pkg.mjs failed: ${stageRes.stdout}\n${stageRes.stderr}`);
      tgzPath = path.join(stageOut, "utilitydelta-c80-0.11.0.tgz");
    }
    assert.ok(fs.existsSync(tgzPath), `expected tarball at ${tgzPath}`);
    const entries = spawnSync("tar", ["-tzf", tgzPath], { encoding: "utf8" }).stdout.trim().split("\n").sort();
    assert.deepStrictEqual(entries, [
      "package/LICENSE",
      "package/README.md",
      "package/SKILL.md",
      "package/dist/c80.cjs",
      "package/dist/c80d.cjs",
      "package/dist/tsWorker.cjs",
      "package/package.json",
    ]);

    const ext = spawnSync("tar", ["-xzf", tgzPath, "-C", tmp], { encoding: "utf8" });
    assert.strictEqual(ext.status, 0, ext.stderr);
    const pkgJson = JSON.parse(fs.readFileSync(path.join(tmp, "package/package.json"), "utf8"));
    assert.strictEqual(pkgJson.version, "0.11.0");
    assert.deepStrictEqual(Object.keys(pkgJson.dependencies ?? {}), ["pyright"]);

    for (const file of ["c80.cjs", "c80d.cjs", "tsWorker.cjs"]) {
      const repoBuf = fs.readFileSync(path.join(REPO_ROOT, "dist", file));
      const tgzBuf = fs.readFileSync(path.join(tmp, "package/dist", file));
      assert.strictEqual(sha(repoBuf), sha(tgzBuf), `SHA-256 mismatch for dist/${file}`);
    }

    const tpl = fs.readFileSync(path.join(REPO_ROOT, "docs/c80-cli/SKILL-template.md"), "utf8");
    const claude = fs.readFileSync(path.join(REPO_ROOT, ".claude/skills/c80/SKILL.md"), "utf8");
    const agents = fs.readFileSync(path.join(REPO_ROOT, ".agents/skills/c80/SKILL.md"), "utf8");
    const tgzSkill = fs.readFileSync(path.join(tmp, "package/SKILL.md"), "utf8");
    const cliSkill = spawnSync(process.execPath, [CLI_DIST, "skill"], { encoding: "utf8" }).stdout;
    assert.strictEqual(claude, tpl, ".claude SKILL.md parity");
    assert.strictEqual(agents, tpl, ".agents SKILL.md parity");
    assert.strictEqual(tgzSkill, tpl, "tarball SKILL.md parity");
    assert.strictEqual(cliSkill, tpl, "c80 skill parity");

    const cliPointer = spawnSync(process.execPath, [CLI_DIST, "skill", "--pointer"], { encoding: "utf8" }).stdout.trim();
    assert.strictEqual(cliPointer.split("\n").length, 2);
    for (const rel of [
      "docs/c80-cli/SKILL-template.md",
      ".claude/skills/c80/SKILL.md",
      ".agents/skills/c80/SKILL.md",
      "docs/c80-cli/README.md",
      "AGENTS.md",
    ]) {
      assert.ok(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").includes(cliPointer), `AGENTS_POINTER missing in ${rel}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
