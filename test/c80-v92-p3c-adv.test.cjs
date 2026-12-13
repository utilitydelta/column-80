"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "c80.cjs");
const WORKSPACE_NODE_MODULES = path.join(REPO_ROOT, "node_modules");

function hasBin(bin, args = ["--version"]) {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 5000 });
  return res.status === 0;
}

const HAS_RUST = hasBin("rust-analyzer") && hasBin("cargo");

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function runC80(args, cwd, runtimeDir) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: {
        ...process.env,
        C80_RUNTIME_DIR: runtimeDir,
        C80_AGENT_ID: "v92-p3-l3-adv-test",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60000,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

function stopDaemon(repoDir, runtimeDir) {
  runC80(["stop", "--root", repoDir], repoDir, runtimeDir);
  const st = runC80(["status", "--root", repoDir, "--json"], repoDir, runtimeDir);
  if (st.status === 0 && st.stdout.trim().startsWith("{")) {
    const parsed = JSON.parse(st.stdout);
    assert.equal(parsed.result?.running, false, "c80d must be cleanly stopped with zero orphans");
  }
}

let cachedUnitBundle;
let unitBundleDir;
function loadBodyAndOutlineUnit() {
  if (cachedUnitBundle !== undefined) {
    return cachedUnitBundle;
  }
  unitBundleDir = makeTempDir("c80-v92-p3c-unit-");
  const outFile = path.join(unitBundleDir, "bundle.cjs");
  esbuild.buildSync({
    stdin: {
      contents: [
        'export { computeSymbolBodySpan, findStrictLeadingTriviaStart } from "./src/cli/bodyCore.ts";',
        'export { extractAttachedDocSummary } from "./src/cli/outlineCore.ts";',
      ].join("\n"),
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: outFile,
  });
  cachedUnitBundle = require(outFile);
  return cachedUnitBundle;
}

test.after(() => {
  if (unitBundleDir !== undefined) {
    fs.rmSync(unitBundleDir, { recursive: true, force: true });
    unitBundleDir = undefined;
  }
});

// ============================================================================
// P3c-F1 [HIGH] — rustReexports.ts:1016-1022 defIsFullFileModule regression
// on nested same-name file/directory modules (src/nested/nested.rs,
// src/dirnested/dirnested/mod.rs) containing a line-1 pub use with no trailing
// newline.
// ============================================================================
test(
  "P3c-F1 [HIGH] (Live Rust, Section 5 / P3b-F1): nested same-name file & directory modules (src/nested/nested.rs, src/dirnested/dirnested/mod.rs) with no trailing newline must refuse nonexistent barrel::mod::real_fn instead of hijacking inner.rs with false provenZero: true",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  () => {
    const repo = makeTempDir("c80-v92-p3c-f1-");
    const rt = makeTempDir("c80-v92-p3c-f1-rt-");
    try {
      fs.writeFileSync(
        path.join(repo, "Cargo.toml"),
        '[package]\nname = "p3c_f1_probe"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      fs.mkdirSync(path.join(repo, "src/nested"), { recursive: true });
      fs.mkdirSync(path.join(repo, "src/dirnested/dirnested"), { recursive: true });

      fs.writeFileSync(
        path.join(repo, "src/lib.rs"),
        [
          "pub mod inner;",
          "pub mod samehop;",
          "pub mod nested;",
          "pub mod dirnested;",
          "pub mod barrel;",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(repo, "src/inner.rs"),
        [
          "pub mod samehop { pub fn real_fn() -> i32 { 1 } }",
          "pub mod nested { pub fn real_fn() -> i32 { 2 } }",
          "pub mod dirnested { pub fn real_fn() -> i32 { 3 } }",
          "",
        ].join("\n"),
      );
      // Control: explicit 2-hop same-name inner item (barrel::samehop::real_fn IS valid Rust).
      fs.writeFileSync(
        path.join(repo, "src/samehop.rs"),
        "pub use crate::inner::samehop;",
      );
      // Case 1: nested same-name FILE module src/nested/nested.rs (NO trailing newline).
      // crate::barrel::nested IS module src/nested/nested.rs, which exports nested::real_fn,
      // NOT real_fn directly.
      fs.writeFileSync(path.join(repo, "src/nested/mod.rs"), "pub mod nested;\n");
      fs.writeFileSync(
        path.join(repo, "src/nested/nested.rs"),
        "pub use crate::inner::nested;",
      );
      // Case 2: nested same-name DIRECTORY module src/dirnested/dirnested/mod.rs (NO trailing newline).
      fs.writeFileSync(path.join(repo, "src/dirnested/mod.rs"), "pub mod dirnested;\n");
      fs.writeFileSync(
        path.join(repo, "src/dirnested/dirnested/mod.rs"),
        "pub use crate::inner::dirnested;",
      );
      fs.writeFileSync(
        path.join(repo, "src/barrel.rs"),
        [
          "pub use crate::samehop::samehop;",
          "pub use crate::nested::nested;",
          "pub use crate::dirnested::dirnested;",
          "",
        ].join("\n"),
      );

      // Control must remain valid and resolve to inner.rs.
      const ctrlBody = runC80(["body", "src/barrel.rs::samehop::real_fn", "--root", repo, "--json"], repo, rt);
      assert.equal(ctrlBody.status, 0, `explicit 2-hop samehop::real_fn must resolve: ${ctrlBody.stdout}`);
      assert.ok(
        JSON.parse(ctrlBody.stdout).result.file.endsWith(path.join("src", "inner.rs")),
        "samehop::real_fn must resolve to src/inner.rs",
      );

      // Valid paths through nested & dirnested (2 hops: nested::nested::real_fn) must resolve.
      for (const validTarget of [
        "src/barrel.rs::nested::nested::real_fn",
        "src/barrel.rs::dirnested::dirnested::real_fn",
      ]) {
        const res = runC80(["body", validTarget, "--root", repo, "--json"], repo, rt);
        assert.equal(res.status, 0, `${validTarget} must resolve cleanly: ${res.stdout}`);
        assert.ok(
          JSON.parse(res.stdout).result.file.endsWith(path.join("src", "inner.rs")),
          `${validTarget} must resolve to src/inner.rs`,
        );
      }

      // Nonexistent 1-hop paths MUST refuse not-found across body, refs, and callers.
      for (const invalidTarget of [
        "src/barrel.rs::nested::real_fn",
        "src/barrel.rs::dirnested::real_fn",
      ]) {
        for (const verb of ["body", "refs", "callers"]) {
          const res = runC80([verb, invalidTarget, "--root", repo, "--json"], repo, rt);
          const parsed = JSON.parse(res.stdout);
          assert.equal(
            res.status,
            2,
            `${verb} ${invalidTarget} must exit 2 (not-found), got status=${res.status}: ${res.stdout}`,
          );
          assert.equal(
            parsed.error?.code,
            "not-found",
            `${verb} ${invalidTarget} must return error.code === "not-found"`,
          );
        }
      }
    } finally {
      stopDaemon(repo, rt);
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(rt, { recursive: true, force: true });
    }
  },
);

// ============================================================================
// P3c-F2 [HIGH] — bodyCore.ts:863-898 & outlineCore.ts:738-744 drop doc +
// attribute/decorator opener whenever an indented declaration has a multi-line
// string inside an attribute/decorator closing at column 0 on head0 (TS, Rust, C#).
// ============================================================================
test("P3c-F2a [HIGH] (Live TypeScript, Section 3A / P3b-F2+F3): indented class method/property with @Dec(`a\\nb`) closing at column 0 on head0 must preserve JSDoc in outline and full doc + decorator in body (and --no-doc) without leaking to siblings", () => {
  const repo = makeTempDir("c80-v92-p3c-f2ts-");
  const rt = makeTempDir("c80-v92-p3c-f2ts-rt-");
  try {
    fs.symlinkSync(WORKSPACE_NODE_MODULES, path.join(repo, "node_modules"));
    fs.writeFileSync(
      path.join(repo, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          experimentalDecorators: true,
        },
      }),
    );
    fs.writeFileSync(
      path.join(repo, "dec.ts"),
      [
        "function Dec(..._args: any[]): any { return (..._a: any[]) => () => {}; }",
        "export class Foo {",
        "  /** Doc for tmpl */",
        "  @Dec(`a",
        "b`) tmpl() {",
        "    return 3;",
        "  }",
        "  sibAfterTmpl() {",
        "    return 4;",
        "  }",
        "",
        "  /** Doc for tmplProp */",
        "  @Dec(`a",
        "b`) tmplProp = 1;",
        "  sibAfterProp = 2;",
        "}",
        "",
      ].join("\n"),
    );

    const outRes = runC80(["outline", "dec.ts", "--root", repo, "--json"], repo, rt);
    assert.equal(outRes.status, 0, `outline failed: ${outRes.stdout}`);
    const fooChildren = JSON.parse(outRes.stdout).result.symbols.find((s) => s.name === "Foo").children;
    const byName = Object.fromEntries(fooChildren.map((c) => [c.name, c]));

    assert.equal(byName.tmpl.doc, "Doc for tmpl", "outline must preserve JSDoc on @Dec(`a\\nb`) tmpl()");
    assert.equal(byName.sibAfterTmpl.doc, undefined, "undocumented sibling must not steal tmpl JSDoc");
    assert.equal(byName.tmplProp.doc, "Doc for tmplProp", "outline must preserve JSDoc on @Dec(`a\\nb`) tmplProp");
    assert.equal(byName.sibAfterProp.doc, undefined, "undocumented sibling must not steal tmplProp JSDoc");

    const tmplBody = JSON.parse(runC80(["body", "dec.ts::Foo.tmpl", "--root", repo, "--json"], repo, rt).stdout).result;
    assert.equal(tmplBody.startLine, 3, "body Foo.tmpl must start at JSDoc line 3");
    assert.ok(tmplBody.body.includes("/** Doc for tmpl */"), "body Foo.tmpl must include JSDoc");
    assert.ok(tmplBody.body.includes("@Dec(`a"), "body Foo.tmpl must include opening @Dec(`a line");

    const tmplNoDoc = JSON.parse(
      runC80(["body", "dec.ts::Foo.tmpl", "--no-doc", "--root", repo, "--json"], repo, rt).stdout,
    ).result;
    assert.equal(tmplNoDoc.startLine, 4, "body --no-doc Foo.tmpl must start at @Dec(`a line 4");
    assert.ok(!tmplNoDoc.body.includes("Doc for tmpl"), "--no-doc must strip JSDoc");
    assert.ok(tmplNoDoc.body.includes("@Dec(`a"), "--no-doc must keep opening @Dec(`a line");

    const sibBody = JSON.parse(
      runC80(["body", "dec.ts::Foo.sibAfterTmpl", "--root", repo, "--json"], repo, rt).stdout,
    ).result;
    assert.equal(sibBody.startLine, 8, "undocumented sibling must start at line 8");

    const propBody = JSON.parse(
      runC80(["body", "dec.ts::Foo.tmplProp", "--root", repo, "--json"], repo, rt).stdout,
    ).result;
    assert.equal(propBody.startLine, 12, "body Foo.tmplProp must start at JSDoc line 12");
    assert.ok(propBody.body.includes("@Dec(`a"), "body Foo.tmplProp must include opening @Dec(`a line");
  } finally {
    stopDaemon(repo, rt);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(rt, { recursive: true, force: true });
  }
});

test(
  "P3c-F2b [HIGH] (Live Rust, Section 3A / P3b-F2+F3): indented Rust fn and struct with #[doc = \"a\\nb\"] closing at column 0 on head0 must preserve doc in outline and full doc + attribute in body (and --no-doc) without leaking to siblings",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  () => {
    const repo = makeTempDir("c80-v92-p3c-f2rs-");
    const rt = makeTempDir("c80-v92-p3c-f2rs-rt-");
    try {
      fs.writeFileSync(
        path.join(repo, "Cargo.toml"),
        '[package]\nname = "p3c_f2_rust"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      fs.mkdirSync(path.join(repo, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, "src/lib.rs"),
        [
          "pub mod m {",
          "    /// Indented doc for struct S",
          '    #[doc = "a',
          'b"] pub struct S;',
          "    pub struct T;",
          "",
          "    /// Indented doc for fn inner_f",
          '    #[doc = "a',
          'b"] pub fn inner_f() -> i32 { 5 }',
          "    pub fn inner_g() -> i32 { 6 }",
          "}",
          "",
        ].join("\n"),
      );

      const outRes = runC80(["outline", "src/lib.rs", "--root", repo, "--json"], repo, rt);
      assert.equal(outRes.status, 0, `outline failed: ${outRes.stdout}`);
      const mChildren = JSON.parse(outRes.stdout).result.symbols.find((s) => s.name === "m").children;
      const byName = Object.fromEntries(mChildren.map((c) => [c.name, c]));

      assert.equal(byName.S.doc, "Indented doc for struct S", "outline must preserve doc on indented m::S");
      assert.equal(byName.T.doc, undefined, "undocumented m::T must not steal m::S doc");
      assert.equal(byName.inner_f.doc, "Indented doc for fn inner_f", "outline must preserve doc on indented m::inner_f");
      assert.equal(byName.inner_g.doc, undefined, "undocumented m::inner_g must not steal m::inner_f doc");

      const sBody = JSON.parse(runC80(["body", "src/lib.rs::m::S", "--root", repo, "--json"], repo, rt).stdout).result;
      assert.equal(sBody.startLine, 2, "body m::S must start at doc line 2");
      assert.ok(sBody.body.includes('#[doc = "a'), "body m::S must keep opening #[doc attribute");

      const sNoDoc = JSON.parse(
        runC80(["body", "src/lib.rs::m::S", "--no-doc", "--root", repo, "--json"], repo, rt).stdout,
      ).result;
      assert.equal(sNoDoc.startLine, 3, "body --no-doc m::S must start at #[doc line 3");
      assert.ok(!sNoDoc.body.includes("Indented doc"), "--no-doc must strip /// doc");

      const fBody = JSON.parse(
        runC80(["body", "src/lib.rs::m::inner_f", "--root", repo, "--json"], repo, rt).stdout,
      ).result;
      assert.equal(fBody.startLine, 7, "body m::inner_f must start at doc line 7");
      assert.ok(fBody.body.includes('#[doc = "a'), "body m::inner_f must keep opening #[doc attribute");

      const gBody = JSON.parse(
        runC80(["body", "src/lib.rs::m::inner_g", "--root", repo, "--json"], repo, rt).stdout,
      ).result;
      assert.equal(gBody.startLine, 10, "undocumented sibling m::inner_g must start at line 10");
    } finally {
      stopDaemon(repo, rt);
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(rt, { recursive: true, force: true });
    }
  },
);

test("P3c-F2c [HIGH] (Unit C#, Section 3A / P3b-F2+F3): indented C# methods with [Description(@\"a\\nb\")] or [Description(\"\"\"\\nhello\\n\"\"\")] closing at column 0 on head0 must preserve XML doc and opening attribute in outline & body (and --no-doc)", () => {
  const { computeSymbolBodySpan, extractAttachedDocSummary } = loadBodyAndOutlineUnit();

  const cases = [
    {
      label: 'C# verbatim @"a\\nb" closing at col 0',
      lines: [
        "public class Sample {",
        "    /// <summary>Doc Verbatim0</summary>",
        '    [Description(@"a',
        'b")] public void Verbatim0() {}',
        "    public void Sib() {}",
        "}",
      ],
      symbol: "Sample.Verbatim0",
      docLine: 2,
      attrLine: 3,
      defLine: 4,
      sibLine: 5,
      expectedDoc: "Doc Verbatim0",
      attrMarker: '[Description(@"a',
    },
    {
      label: 'C# raw """\\nhello\\n""" closing at col 0',
      lines: [
        "public class Sample {",
        "    /// <summary>Doc Raw0</summary>",
        '    [Description("""',
        "hello",
        '""")] public void Raw0() {}',
        "    public void Sib() {}",
        "}",
      ],
      symbol: "Sample.Raw0",
      docLine: 2,
      attrLine: 3,
      defLine: 5,
      sibLine: 6,
      expectedDoc: "Doc Raw0",
      attrMarker: '[Description("""',
    },
  ];

  for (const c of cases) {
    assert.equal(
      extractAttachedDocSummary(c.lines, c.defLine - 1, c.defLine - 1, "csharp"),
      c.expectedDoc,
      `${c.label}: extractAttachedDocSummary must preserve XML doc`,
    );
    assert.equal(
      extractAttachedDocSummary(c.lines, c.sibLine - 1, c.sibLine - 1, "csharp"),
      undefined,
      `${c.label}: sibling must not steal XML doc`,
    );

    const full = computeSymbolBodySpan(c.lines, {
      symbol: c.symbol,
      defLine: c.defLine,
      rangeStartLine: c.attrLine,
      rangeEndLine: c.defLine,
      isCallable: true,
      languageId: "csharp",
      noDoc: false,
      maxLines: 0,
    });
    assert.equal(full.startLine, c.docLine, `${c.label}: body must start at XML doc line ${c.docLine}`);
    assert.ok(full.body.includes(c.attrMarker), `${c.label}: body must include opening attribute`);

    const noDoc = computeSymbolBodySpan(c.lines, {
      symbol: c.symbol,
      defLine: c.defLine,
      rangeStartLine: c.attrLine,
      rangeEndLine: c.defLine,
      isCallable: true,
      languageId: "csharp",
      noDoc: true,
      maxLines: 0,
    });
    assert.equal(noDoc.startLine, c.attrLine, `${c.label}: --no-doc must start at attribute line ${c.attrLine}`);
    assert.ok(noDoc.body.includes(c.attrMarker), `${c.label}: --no-doc must include opening attribute`);
    assert.ok(!noDoc.body.includes("<summary>"), `${c.label}: --no-doc must strip XML doc`);

    const sib = computeSymbolBodySpan(c.lines, {
      symbol: "Sample.Sib",
      defLine: c.sibLine,
      rangeStartLine: c.sibLine,
      rangeEndLine: c.sibLine,
      isCallable: true,
      languageId: "csharp",
      noDoc: false,
      maxLines: 0,
    });
    assert.equal(sib.startLine, c.sibLine, `${c.label}: undocumented sibling must start at line ${c.sibLine}`);
  }
});

// ============================================================================
// P3c-F3 [MEDIUM] — bodyCore.ts:863-898 (!hasBlankLineBetween + attachRunStart)
// & outlineCore.ts:738-744 drop doc + opening attribute whenever a multi-line
// attribute/string closing on head0 contains an internal blank line, even at
// matching indentation (top-level Rust & indented C# raw string).
// ============================================================================
test(
  "P3c-F3a [MEDIUM] (Live Rust, Section 3A / P3b-F2+F3): top-level Rust multi-line #[doc] and #[cfg] with internal blank line closing on head0 must preserve doc in outline and full doc + attribute in body (and --no-doc) without stealing comments across external blank lines",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  () => {
    const repo = makeTempDir("c80-v92-p3c-f3rs-");
    const rt = makeTempDir("c80-v92-p3c-f3rs-rt-");
    try {
      fs.writeFileSync(
        path.join(repo, "Cargo.toml"),
        '[package]\nname = "p3c_f3_rust"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      fs.mkdirSync(path.join(repo, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, "src/lib.rs"),
        [
          "// Unrelated section header",
          "",
          "/// Doc before blank-line doc attr",
          '#[doc = "para 1',
          "",
          'para 2"] pub fn blank_doc_f() -> i32 { 1 }',
          "pub fn blank_doc_g() -> i32 { 2 }",
          "",
          "/// Doc before blank-line cfg attr",
          "#[cfg(all(",
          "    unix,",
          "",
          '    not(target_os = "wasi")',
          "))] pub fn blank_cfg_f() -> i32 { 3 }",
          "pub fn blank_cfg_g() -> i32 { 4 }",
          "",
        ].join("\n"),
      );

      const outRes = runC80(["outline", "src/lib.rs", "--root", repo, "--json"], repo, rt);
      assert.equal(outRes.status, 0, `outline failed: ${outRes.stdout}`);
      const syms = Object.fromEntries(JSON.parse(outRes.stdout).result.symbols.map((s) => [s.name, s]));

      assert.equal(syms.blank_doc_f.doc, "Doc before blank-line doc attr");
      assert.equal(syms.blank_doc_g.doc, undefined, "blank_doc_g must not steal blank_doc_f doc");
      assert.equal(syms.blank_cfg_f.doc, "Doc before blank-line cfg attr");
      assert.equal(syms.blank_cfg_g.doc, undefined, "blank_cfg_g must not steal blank_cfg_f doc");

      const docBody = JSON.parse(
        runC80(["body", "src/lib.rs::blank_doc_f", "--root", repo, "--json"], repo, rt).stdout,
      ).result;
      assert.equal(docBody.startLine, 3, "blank_doc_f must start at line 3 (not steal line 1 section comment)");
      assert.ok(docBody.body.includes('#[doc = "para 1'), "blank_doc_f must keep full #[doc attribute");
      assert.ok(!docBody.body.includes("Unrelated section header"), "must not cross external blank line");

      const cfgNoDoc = JSON.parse(
        runC80(["body", "src/lib.rs::blank_cfg_f", "--no-doc", "--root", repo, "--json"], repo, rt).stdout,
      ).result;
      assert.equal(cfgNoDoc.startLine, 10, "blank_cfg_f --no-doc must start at #[cfg(all( line 10");
      assert.ok(cfgNoDoc.body.includes("#[cfg(all("), "blank_cfg_f --no-doc must keep full #[cfg attribute");
      assert.ok(!cfgNoDoc.body.includes("Doc before blank-line cfg attr"), "--no-doc must strip /// doc");

      const cfgSib = JSON.parse(
        runC80(["body", "src/lib.rs::blank_cfg_g", "--root", repo, "--json"], repo, rt).stdout,
      ).result;
      assert.equal(cfgSib.startLine, 15, "blank_cfg_g must start at line 15");
    } finally {
      stopDaemon(repo, rt);
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(rt, { recursive: true, force: true });
    }
  },
);

test("P3c-F3b [MEDIUM] (Unit C#, Section 3A / P3b-F2+F3): C# multi-line raw string [Description(\"\"\"...\"\"\")] with internal blank line and matching 4-space indentation must preserve XML doc and full attribute in outline & body (and --no-doc)", () => {
  const { computeSymbolBodySpan, extractAttachedDocSummary } = loadBodyAndOutlineUnit();
  const lines = [
    "public class Sample {",
    "    /// <summary>Doc RawBlank</summary>",
    '    [Description("""',
    "    para 1",
    "",
    "    para 2",
    '    """)] public void RawBlank() {}',
    "    public void Sib() {}",
    "}",
  ];

  assert.equal(
    extractAttachedDocSummary(lines, 6, 6, "csharp"),
    "Doc RawBlank",
    "extractAttachedDocSummary must preserve XML doc across internal blank line inside raw string",
  );
  assert.equal(
    extractAttachedDocSummary(lines, 7, 7, "csharp"),
    undefined,
    "undocumented sibling must not steal XML doc",
  );

  const full = computeSymbolBodySpan(lines, {
    symbol: "Sample.RawBlank",
    defLine: 7,
    rangeStartLine: 3,
    rangeEndLine: 7,
    isCallable: true,
    languageId: "csharp",
    noDoc: false,
    maxLines: 0,
  });
  assert.equal(full.startLine, 2, "body must start at XML doc line 2");
  assert.ok(full.body.includes('[Description("""'), "body must include opening [Description(\"\"\"");

  const noDoc = computeSymbolBodySpan(lines, {
    symbol: "Sample.RawBlank",
    defLine: 7,
    rangeStartLine: 3,
    rangeEndLine: 7,
    isCallable: true,
    languageId: "csharp",
    noDoc: true,
    maxLines: 0,
  });
  assert.equal(noDoc.startLine, 3, "--no-doc must start at [Description(\"\"\" line 3");
  assert.ok(!noDoc.body.includes("<summary>"), "--no-doc must strip XML doc");

  const sib = computeSymbolBodySpan(lines, {
    symbol: "Sample.Sib",
    defLine: 8,
    rangeStartLine: 8,
    rangeEndLine: 8,
    isCallable: true,
    languageId: "csharp",
    noDoc: false,
    maxLines: 0,
  });
  assert.equal(sib.startLine, 8, "undocumented sibling must start at line 8");
});
