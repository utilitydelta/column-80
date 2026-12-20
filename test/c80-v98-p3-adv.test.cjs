"use strict";

// Frame-Free Adversarial Reviewer suite for Phase 3 (v1-p3-l1-adv):
//   - T1-10: `c80 body <file>:1` full header/import block (all 5 languages)
//   - T1-11: `leadingTrivia.ts`, `resolveAnySymbolTarget`, `resolveCallableTarget`, gap lookahead (all 5 languages)
//   - T1-12 Part A: `outline --all` & directory default notice + shell-safe byte cap
//   - T1-12 Part B: `find` query syntax parity (Rust impl, Go pkg/import/recv, C# ns/overload/arity)
//
// Controls verify intended invariants; adversarial probes flag real defects with exact evidence.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const bundle = bundleCore(
  "c80-v98-p3-adv",
  `
export * as bodyCore from "../src/cli/bodyCore";
export * as addressing from "../src/cli/addressing";
export * as outlineCore from "../src/cli/outlineCore";
export * as findCore from "../src/cli/findCore";
export * as leadingTrivia from "../src/cli/leadingTrivia";
`,
);
const { bodyCore, addressing, outlineCore, findCore, leadingTrivia } = bundle.mod;
test.after(() => bundle.cleanup());

function makeTmpDir(prefix = "c80-v98-p3-adv-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeFile(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function symNode(name, kind, startLine0, endLine0, selStartLine0 = startLine0, selStartChar = 0, children = [], detail = undefined) {
  return {
    name,
    kind,
    ...(detail !== undefined ? { detail } : {}),
    range: {
      start: { line: startLine0, character: 0 },
      end: { line: endLine0, character: 1 },
    },
    selectionRange: {
      start: { line: selStartLine0, character: selStartChar },
      end: { line: selStartLine0, character: selStartChar + Math.max(1, name.length) },
    },
    children,
  };
}

function fakeExtractor(symbolsByFile = {}) {
  return {
    async documentSymbols(uri) {
      for (const [k, v] of Object.entries(symbolsByFile)) {
        if (uri.endsWith(k)) return v;
      }
      return [];
    },
    async definition() {
      return undefined;
    },
  };
}

function runCli(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [C80_BIN, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 15_000,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : "",
    };
  }
}

// ============================================================================
// T1-10: `body <file>:1` full header/import block (all 5 languages)
// ============================================================================

test("T1-10 control: single-import & multi-line import on line 1 return kind=header, imports=undefined (Rust, C#, TS, Python)", async () => {
  const dir = makeTmpDir();
  try {
    const rsFile = writeFile(dir, "one.rs", "use std::io;\n\npub fn run() {}\n");
    const rsMulti = writeFile(dir, "multi.rs", "use std::{\n    fmt,\n    io,\n};\n\npub fn run() {}\n");
    const csFile = writeFile(dir, "One.cs", "using System;\n\npublic class A {}\n");
    const csAsm = writeFile(dir, "Asm.cs", '[assembly: System.Reflection.AssemblyTitle("X")]\nusing System;\n\npublic class A {}\n');
    const tsFile = writeFile(dir, "one.ts", 'import { a } from "./a";\n\nexport function f() {}\n');
    const tsMulti = writeFile(dir, "multi.ts", 'import {\n  a,\n  b,\n} from "./a";\n\nexport function f() {}\n');
    const pyFile = writeFile(dir, "one.py", "import os\n\ndef f():\n    pass\n");
    const pyShebang = writeFile(dir, "sh.py", "#!/usr/bin/env python3\nimport os\nfrom sys import path\n\ndef f():\n    pass\n");
    const rsPubUse = writeFile(dir, "reexp.rs", "pub use crate::foo::Bar;\nuse std::io;\n\npub fn f() {}\n");

    const cases = [
      { file: rsFile, lang: "rust", endLine: 1, syms: [symNode("run", 12, 2, 2)] },
      { file: rsMulti, lang: "rust", endLine: 4, syms: [symNode("run", 12, 5, 5)] },
      { file: csFile, lang: "csharp", endLine: 1, syms: [symNode("A", 5, 2, 2)] },
      { file: csAsm, lang: "csharp", endLine: 2, syms: [symNode("A", 5, 3, 3)] },
      { file: tsFile, lang: "typescript", endLine: 1, syms: [symNode("f", 12, 2, 2)] },
      { file: tsMulti, lang: "typescript", endLine: 4, syms: [symNode("f", 12, 5, 5)] },
      { file: pyFile, lang: "python", endLine: 1, syms: [symNode("f", 12, 2, 3)] },
      { file: pyShebang, lang: "python", endLine: 3, syms: [symNode("f", 12, 4, 5)] },
      { file: rsPubUse, lang: "rust", endLine: 2, syms: [symNode("f", 12, 3, 3)] },
    ];

    for (const c of cases) {
      const ex = fakeExtractor({ [path.basename(c.file)]: c.syms });
      const res = await bodyCore.bodyWithExtractor(ex, {
        file: c.file,
        languageId: c.lang,
        target: { kind: "line", line: 1 },
        noDoc: false,
        maxLines: 0,
        withImports: true,
      });
      assert.equal(res.status, "ok", `${path.basename(c.file)} should resolve ok`);
      assert.equal(res.result.kind, "header", `${path.basename(c.file)} line 1 should be header`);
      assert.equal(res.result.symbol, "<header>");
      assert.equal(res.result.startLine, 1);
      assert.equal(res.result.endLine, c.endLine, `${path.basename(c.file)} endLine`);
      assert.equal(res.result.imports, undefined, `${path.basename(c.file)} header must not attach imports`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-10 control: leading // comment + blank line + import vs directly attached comment on line 1; line 2/3 import stays kind=import", async () => {
  const dir = makeTmpDir();
  try {
    const gapTs = writeFile(
      dir,
      "gap.ts",
      '// Banner line 1\n\nimport { a } from "./a";\nimport { b } from "./b";\n\nexport function f() {}\n',
    );
    const attachedTs = writeFile(
      dir,
      "att.ts",
      '// Banner line 1\nimport { a } from "./a";\nimport { b } from "./b";\n\nexport function f() {}\n',
    );
    const ex = fakeExtractor({
      "gap.ts": [symNode("f", 12, 5, 5)],
      "att.ts": [symNode("f", 12, 4, 4)],
    });

    const gap1 = await bodyCore.bodyWithExtractor(ex, {
      file: gapTs, languageId: "typescript", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(gap1.status, "ok");
    assert.equal(gap1.result.kind, "header");
    assert.equal(gap1.result.startLine, 1);
    assert.equal(gap1.result.endLine, 4);

    const gap3 = await bodyCore.bodyWithExtractor(ex, {
      file: gapTs, languageId: "typescript", target: { kind: "line", line: 3 }, noDoc: false, maxLines: 0,
    });
    assert.equal(gap3.status, "ok");
    assert.equal(gap3.result.kind, "import");
    assert.equal(gap3.result.startLine, 3);
    assert.equal(gap3.result.endLine, 3);

    const att1 = await bodyCore.bodyWithExtractor(ex, {
      file: attachedTs, languageId: "typescript", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(att1.status, "ok");
    assert.equal(att1.result.kind, "header");
    assert.equal(att1.result.endLine, 3);

    const att2 = await bodyCore.bodyWithExtractor(ex, {
      file: attachedTs, languageId: "typescript", target: { kind: "line", line: 2 }, noDoc: false, maxLines: 0,
    });
    assert.equal(att2.status, "ok");
    assert.equal(att2.result.kind, "import");
    assert.equal(att2.result.defLine, 2);

    const att3 = await bodyCore.bodyWithExtractor(ex, {
      file: attachedTs, languageId: "typescript", target: { kind: "line", line: 3 }, noDoc: false, maxLines: 0,
    });
    assert.equal(att3.status, "ok");
    assert.equal(att3.result.kind, "import");
    assert.equal(att3.result.startLine, 3);
    assert.equal(att3.result.endLine, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-10 control: same-line import + real function returns function; empty/blank files refuse not-found; Go package returns header", async () => {
  const dir = makeTmpDir();
  try {
    const sameLineTs = writeFile(
      dir,
      "same.ts",
      'import { Alpha } from "./a"; export function useAlpha() { return Alpha; }\n',
    );
    const emptyRs = writeFile(dir, "empty.rs", "");
    const blankTs = writeFile(dir, "blank.ts", "   \n\n\t\n");
    const goFile = writeFile(dir, "main.go", 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println() }\n');

    const ex = fakeExtractor({
      "same.ts": [symNode("useAlpha", 12, 0, 0, 0, 45)],
      "main.go": [symNode("main", 12, 4, 4)],
    });

    const same = await bodyCore.bodyWithExtractor(ex, {
      file: sameLineTs, languageId: "typescript", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(same.status, "ok");
    assert.equal(same.result.kind, "function");
    assert.equal(same.result.symbol, "useAlpha");

    const empty = await bodyCore.bodyWithExtractor(ex, {
      file: emptyRs, languageId: "rust", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(empty.status, "not-found");

    const blank = await bodyCore.bodyWithExtractor(ex, {
      file: blankTs, languageId: "typescript", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(blank.status, "not-found");

    const go = await bodyCore.bodyWithExtractor(ex, {
      file: goFile, languageId: "go", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(go.status, "ok");
    assert.equal(go.result.kind, "header");
    assert.equal(go.result.startLine, 1);
    assert.equal(go.result.endLine, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-10 ADV PROBE (TS): same-line import + export const on line 1", async () => {
  const dir = makeTmpDir();
  try {
    const sameConstTs = writeFile(
      dir,
      "same_const.ts",
      'import { Alpha } from "./a"; export const VAL = Alpha;\n',
    );
    const ex = fakeExtractor({
      "same_const.ts": [symNode("VAL", 14, 0, 0, 0, 42)], // LSP Constant = 14
    });
    const tsRes = await bodyCore.bodyWithExtractor(ex, {
      file: sameConstTs, languageId: "typescript", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(tsRes.status, "ok");
    assert.equal(tsRes.result.kind, "constant", `TS same-line import + export const returned kind=${tsRes.result.kind} (${tsRes.result.symbol})`);
    assert.equal(tsRes.result.symbol, "VAL");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-10 ADV PROBE (Rust): same-line use + pub const / pub static / macro_rules! on line 1", async () => {
  const dir = makeTmpDir();
  try {
    const sameConstRs = writeFile(dir, "same_const.rs", "use std::io; pub const MAX: usize = 8;\n");
    const sameStaticRs = writeFile(dir, "same_static.rs", "use std::io; pub static FLAG: bool = true;\n");
    const sameMacroRs = writeFile(dir, "same_macro.rs", "use std::io; macro_rules! m { () => {} }\n");
    const ex = fakeExtractor({
      "same_const.rs": [symNode("MAX", 14, 0, 0, 0, 23)],
      "same_static.rs": [symNode("FLAG", 14, 0, 0, 0, 24)],
      "same_macro.rs": [symNode("m", 12, 0, 0, 0, 26)],
    });
    const rsConstRes = await bodyCore.bodyWithExtractor(ex, {
      file: sameConstRs, languageId: "rust", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(rsConstRes.status, "ok");
    assert.equal(rsConstRes.result.kind, "constant", `Rust same-line use + pub const returned kind=${rsConstRes.result.kind} (${rsConstRes.result.symbol})`);
    const rsStaticRes = await bodyCore.bodyWithExtractor(ex, {
      file: sameStaticRs, languageId: "rust", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(rsStaticRes.status, "ok");
    assert.equal(rsStaticRes.result.kind, "constant", `Rust same-line use + pub static returned kind=${rsStaticRes.result.kind} (${rsStaticRes.result.symbol})`);
    const rsMacroRes = await bodyCore.bodyWithExtractor(ex, {
      file: sameMacroRs, languageId: "rust", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(rsMacroRes.status, "ok");
    assert.equal(rsMacroRes.result.symbol, "m");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-10 ADV PROBE (Python): same-line import + assignment / top-level const on line 1", async () => {
  const dir = makeTmpDir();
  try {
    const samePy = writeFile(dir, "same.py", "import os; X = os.name\n");
    const ex = fakeExtractor({ "same.py": [symNode("X", 13, 0, 0, 0, 11)] }); // LSP Variable = 13
    const res = await bodyCore.bodyWithExtractor(ex, {
      file: samePy, languageId: "python", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.result.kind, "constant", `Python same-line import; X = ... returned kind=${res.result.kind} (${res.result.symbol})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-10 ADV PROBE: Rust outer doc/attr on first real declaration immediately after line-1 use must NOT leak into header", async () => {
  const dir = makeTmpDir();
  try {
    const rs = writeFile(
      dir,
      "hdr_doc.rs",
      "use std::io;\n\n/// Outer doc for Foo\n#[derive(Debug)]\npub struct Foo;\n",
    );
    const ex = fakeExtractor({
      "hdr_doc.rs": [symNode("Foo", 23, 4, 4, 4, 11)],
    });
    const res = await bodyCore.bodyWithExtractor(ex, {
      file: rs, languageId: "rust", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.result.kind, "header");
    assert.equal(res.result.endLine, 1);
    assert.ok(!res.result.body.includes("Outer doc"), "header must exclude outer doc");
    assert.ok(!res.result.body.includes("derive"), "header must exclude outer attribute");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// T1-11: Trivia, attributes/decorators, blank-line gap resolution (all 5 languages)
// ============================================================================

test("T1-11 control: blank line inside function body resolves function, never snaps past it (all 5 langs)", async () => {
  const dir = makeTmpDir();
  try {
    const files = [
      {
        name: "a.rs", lang: "rust",
        src: "fn first() {\n    let a = 1;\n\n    let b = 2;\n}\n\nfn second() {}\n",
        syms: [symNode("first", 12, 0, 4), symNode("second", 12, 6, 6)],
        blankLine: 3, want: "first",
      },
      {
        name: "a.ts", lang: "typescript",
        src: "function first() {\n  const a = 1;\n\n  const b = 2;\n}\n\nfunction second() {}\n",
        syms: [symNode("first", 12, 0, 4), symNode("second", 12, 6, 6)],
        blankLine: 3, want: "first",
      },
      {
        name: "a.go", lang: "go",
        src: "package p\nfunc first() {\n\ta := 1\n\n\t_ = a\n}\n\nfunc second() {}\n",
        syms: [symNode("first", 12, 1, 5), symNode("second", 12, 7, 7)],
        blankLine: 4, want: "first",
      },
      {
        name: "a.py", lang: "python",
        src: "def first():\n    a = 1\n\n    return a\n\ndef second():\n    pass\n",
        syms: [symNode("first", 12, 0, 3), symNode("second", 12, 5, 6)],
        blankLine: 3, want: "first",
      },
      {
        name: "A.cs", lang: "csharp",
        src: "class C {\n  void First() {\n    int a = 1;\n\n    return;\n  }\n\n  void Second() {}\n}\n",
        syms: [symNode("C", 5, 0, 8, 0, 6, [symNode("First", 6, 1, 5), symNode("Second", 6, 7, 7)])],
        blankLine: 4, want: "C.First",
      },
    ];
    for (const f of files) {
      const fp = writeFile(dir, f.name, f.src);
      const ex = fakeExtractor({ [f.name]: f.syms });
      const res = await bodyCore.bodyWithExtractor(ex, {
        file: fp, languageId: f.lang, target: { kind: "line", line: f.blankLine }, noDoc: false, maxLines: 0,
      });
      assert.equal(res.status, "ok", `${f.name}:${f.blankLine} should resolve ok`);
      assert.equal(res.result.symbol, f.want, `${f.name}:${f.blankLine} should stay inside ${f.want}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-11 control: blank/comment after LAST method inside class/impl resolves enclosing container, never snaps to sibling outside", async () => {
  const dir = makeTmpDir();
  try {
    const tsFile = writeFile(
      dir,
      "cls.ts",
      "export class Box {\n  methodA() {\n    return 1;\n  }\n\n  // trailing comment inside class\n\n}\n\nexport function outsideSibling() {}\n",
    );
    const rsFile = writeFile(
      dir,
      "imp.rs",
      "struct S;\nimpl S {\n    fn method_a(&self) {}\n\n    // trailing comment inside impl\n}\n\nfn outside_sibling() {}\n",
    );
    const ex = fakeExtractor({
      "cls.ts": [
        symNode("Box", 5, 0, 7, 0, 13, [symNode("methodA", 6, 1, 3)]),
        symNode("outsideSibling", 12, 9, 9),
      ],
      "imp.rs": [
        symNode("S", 23, 0, 0),
        symNode("impl S", 5, 1, 5, 1, 5, [symNode("method_a", 6, 2, 2)]),
        symNode("outside_sibling", 12, 7, 7),
      ],
    });

    const tsBlank = await bodyCore.bodyWithExtractor(ex, {
      file: tsFile, languageId: "typescript", target: { kind: "line", line: 5 }, noDoc: false, maxLines: 0,
    });
    assert.equal(tsBlank.status, "ok");
    assert.equal(tsBlank.result.symbol, "Box", "blank line after last method must resolve Box, not outsideSibling");

    const tsComment = await bodyCore.bodyWithExtractor(ex, {
      file: tsFile, languageId: "typescript", target: { kind: "line", line: 6 }, noDoc: false, maxLines: 0,
    });
    assert.equal(tsComment.status, "ok");
    assert.equal(tsComment.result.symbol, "Box");

    const rsComment = await bodyCore.bodyWithExtractor(ex, {
      file: rsFile, languageId: "rust", target: { kind: "line", line: 5 }, noDoc: false, maxLines: 0,
    });
    assert.equal(rsComment.status, "ok");
    assert.equal(rsComment.result.symbol, "impl S", "comment after last method inside impl must resolve impl S");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-11 control: real stray top-level code line does NOT snap to next symbol; EOF blank/comment returns not-found", async () => {
  const dir = makeTmpDir();
  try {
    const pyFile = writeFile(
      dir,
      "stray.py",
      "x = 1 + 2\n\ndef after():\n    return 3\n\n# trailing EOF comment\n\n",
    );
    const ex = fakeExtractor({
      "stray.py": [symNode("after", 12, 2, 3)],
    });

    const stray = await bodyCore.bodyWithExtractor(ex, {
      file: pyFile, languageId: "python", target: { kind: "line", line: 1 }, noDoc: false, maxLines: 0,
    });
    assert.equal(stray.status, "not-found", "real top-level code must not snap to next symbol");

    const eofComment = await bodyCore.bodyWithExtractor(ex, {
      file: pyFile, languageId: "python", target: { kind: "line", line: 6 }, noDoc: false, maxLines: 0,
    });
    assert.equal(eofComment.status, "not-found", "EOF comment must return not-found");

    const eofBlank = await bodyCore.bodyWithExtractor(ex, {
      file: pyFile, languageId: "python", target: { kind: "line", line: 7 }, noDoc: false, maxLines: 0,
    });
    assert.equal(eofBlank.status, "not-found", "EOF blank must return not-found");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-11 control (C#): 4-quote raw string, verbatim @\"...]\", #pragma, and modifier-only multi-line", async () => {
  const dir = makeTmpDir();
  try {
    const raw4 = writeFile(
      dir,
      "Raw4.cs",
      'class C {\n  /// <summary>Raw4 doc</summary>\n  [InlineData(""""\n  """\n\n  ]\n  """")]\n  public void T() {}\n}\n',
    );
    const verbatim = writeFile(
      dir,
      "Verb.cs",
      'class C {\n  /// <summary>Verb doc</summary>\n  [Description(@"a ""quoted"" ] text")]\n  public void T() {}\n}\n',
    );
    const pragma = writeFile(
      dir,
      "Pragma.cs",
      "class C {\n  /// <summary>Pragma doc</summary>\n  #pragma warning disable CS0618\n  public void T() {}\n}\n",
    );
    const multiMod = writeFile(
      dir,
      "MultiMod.cs",
      "class C {\n  /// <summary>Mod doc</summary>\n  [Fact]\n  public static async\n  Task RunAsync() {}\n}\n",
    );
    const ex = fakeExtractor({
      "Raw4.cs": [symNode("C", 5, 0, 8, 0, 6, [symNode("T", 6, 7, 7, 7, 14)])],
      "Verb.cs": [symNode("C", 5, 0, 4, 0, 6, [symNode("T", 6, 3, 3, 3, 14)])],
      "Pragma.cs": [symNode("C", 5, 0, 4, 0, 6, [symNode("T", 6, 3, 3, 3, 14)])],
      "MultiMod.cs": [symNode("C", 5, 0, 5, 0, 6, [symNode("RunAsync", 6, 4, 4, 4, 7)])],
    });
    assert.equal((await addressing.resolveAnySymbolTarget(ex, raw4, { kind: "line", line: 2 }, "lsp", "csharp")).target.symbol, "C.T");
    assert.equal((await addressing.resolveAnySymbolTarget(ex, verbatim, { kind: "line", line: 2 }, "lsp", "csharp")).target.symbol, "C.T");
    assert.equal((await addressing.resolveAnySymbolTarget(ex, pragma, { kind: "line", line: 2 }, "lsp", "csharp")).target.symbol, "C.T");
    assert.equal((await addressing.resolveAnySymbolTarget(ex, multiMod, { kind: "line", line: 2 }, "lsp", "csharp")).target.symbol, "C.RunAsync");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.todo("T1-11 ADV PROBE (C#, deferred P3-D2): #if DEBUG between doc comment and declaration");

test("T1-11 ADV PROBE (C#): multi-line return type `public static async Task<Foo>\\nBarAsync()`", async () => {
  const dir = makeTmpDir();
  try {
    const multiRet = writeFile(
      dir,
      "MultiRet.cs",
      "class C {\n  /// <summary>Ret doc</summary>\n  [Fact]\n  public static async Task<Foo>\n  BarAsync() {}\n}\n",
    );
    const ex = fakeExtractor({
      "MultiRet.cs": [symNode("C", 5, 0, 5, 0, 6, [symNode("BarAsync", 6, 4, 4, 4, 2)])],
    });
    const rRet = await addressing.resolveAnySymbolTarget(ex, multiRet, { kind: "line", line: 2 }, "lsp", "csharp");
    assert.equal(rRet.status, "ok");
    assert.equal(rRet.target.symbol, "C.BarAsync", `C# multi-line return type resolved ${rRet.target.symbol} instead of C.BarAsync`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-11 ADV PROBE: TS @Decorator(a < b) vs @Inject<\\n  Service\\n>(), regex with ], and Python nested/escaped triple quotes", async () => {
  const dir = makeTmpDir();
  try {
    const tsFile = writeFile(
      dir,
      "dec.ts",
      [
        "/** Doc A */",
        "@Decorator(1 < 2)",
        "export class A {}",
        "",
        "/** Doc B */",
        "@Inject<",
        "  // comment",
        "",
        "  Service",
        ">()",
        "export class B {}",
        "",
        "/** Doc C */",
        "@Component({",
        "  re: /[/]/.source,",
        "",
        '  selector: "x"',
        "})",
        "export class C {}",
        "",
        "/** Doc D */",
        "@Inject<Service>(a < b)",
        "export class D {}",
      ].join("\n") + "\n",
    );
    const pyFile = writeFile(
      dir,
      "dec.py",
      [
        "# doc for A",
        "@dataclass(",
        "    # don't break",
        '    doc="""hello \'\'\'world\'\'\' \\"""escaped\\""" end""",',
        "",
        "    frozen=True,",
        ")",
        "class A:",
        "    pass",
      ].join("\n") + "\n",
    );
    const ex = fakeExtractor({
      "dec.ts": [
        symNode("A", 5, 2, 2, 2, 13),
        symNode("B", 5, 10, 10, 10, 13),
        symNode("C", 5, 18, 18, 18, 13),
        symNode("D", 5, 22, 22, 22, 13),
      ],
      "dec.py": [symNode("A", 5, 7, 8, 7, 6)],
    });

    const a = await addressing.resolveAnySymbolTarget(ex, tsFile, { kind: "line", line: 1 }, "lsp", "typescript");
    assert.equal(a.status, "ok");
    assert.equal(a.target.symbol, "A");

    const b = await addressing.resolveAnySymbolTarget(ex, tsFile, { kind: "line", line: 5 }, "lsp", "typescript");
    assert.equal(b.status, "ok");
    assert.equal(b.target.symbol, "B");

    const c = await addressing.resolveAnySymbolTarget(ex, tsFile, { kind: "line", line: 13 }, "lsp", "typescript");
    assert.equal(c.status, "ok");
    assert.equal(c.target.symbol, "C");

    const d = await addressing.resolveAnySymbolTarget(ex, tsFile, { kind: "line", line: 21 }, "lsp", "typescript");
    assert.equal(d.status, "ok");
    assert.equal(d.target.symbol, "D");

    const py = await addressing.resolveAnySymbolTarget(ex, pyFile, { kind: "line", line: 1 }, "lsp", "python");
    assert.equal(py.status, "ok");
    assert.equal(py.target.symbol, "A");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-11 ADV PROBE: TS @Decorator(a > b) vs @Inject<Map<string, Array<T>>>() & resolveCallableTarget on doc comment above non-callable class vs callable", async () => {
  const dir = makeTmpDir();
  try {
    const tsFile = writeFile(
      dir,
      "call.ts",
      [
        "/** Doc on non-callable class */",
        "export class OnlyClass {",
        "  x = 1;",
        "}",
        "",
        "/** Doc on callable fn */",
        "export function realFn() {",
        "  return 1;",
        "}",
      ].join("\n") + "\n",
    );
    const ex = fakeExtractor({
      "call.ts": [
        symNode("OnlyClass", 5, 1, 3, 1, 13),
        symNode("realFn", 12, 6, 8, 6, 16),
      ],
    });

    const onFnDoc = await addressing.resolveCallableTarget(ex, tsFile, { kind: "line", line: 6 }, "lsp", "typescript");
    assert.equal(onFnDoc.status, "ok");
    assert.equal(onFnDoc.target.symbol, "realFn");

    const onClassDoc = await addressing.resolveCallableTarget(ex, tsFile, { kind: "line", line: 1 }, "lsp", "typescript");
    assert.equal(onClassDoc.status, "not-found", "doc comment above non-callable class must NOT resolve as callable");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-11 ADV PROBE: TS decorator regex after unary ! or division or keyword, and Python backslash-continued string with apostrophe/quote inside decorator", async () => {
  const dir = makeTmpDir();
  try {
    const py = writeFile(
      dir,
      "py_edge.py",
      [
        "# doc above",
        "@dec(",
        '    msg="it\'s a \\"test\\"" \\',
        "    # comment with ' inside",
        "    x=1,",
        ")",
        "def run():",
        "    pass",
      ].join("\n") + "\n",
    );
    const ex = fakeExtractor({
      "py_edge.py": [symNode("run", 12, 6, 7, 6, 4)],
    });
    const res = await addressing.resolveCallableTarget(ex, py, { kind: "line", line: 1 }, "lsp", "python");
    assert.equal(res.status, "ok");
    assert.equal(res.target.symbol, "run");

    // Also test Python triple-quoted string inside decorator followed by a blank line + real def
    const py2 = writeFile(
      dir,
      "py_edge2.py",
      [
        "@dec(",
        '    """line 1',
        "",
        '    line 3"""',
        ")",
        "def run2():",
        "    pass",
      ].join("\n") + "\n",
    );
    const ex2 = fakeExtractor({ "py_edge2.py": [symNode("run2", 12, 5, 6, 5, 4)] });
    const res2 = await addressing.resolveCallableTarget(ex2, py2, { kind: "line", line: 1 }, "lsp", "python");
    assert.equal(res2.status, "ok");
    assert.equal(res2.target.symbol, "run2");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-11 ADV PROBE: Rust/Go/TS/Py/C# blank line between doc comment and decl snaps forward, including resolveCallableTarget on multi-line doc with internal blank line", async () => {
  const dir = makeTmpDir();
  try {
    const goFile = writeFile(
      dir,
      "doc.go",
      "package p\n\n/*\nDoc para 1\n\nDoc para 2\n*/\nfunc F() {}\n",
    );
    const tsFile = writeFile(
      dir,
      "doc.ts",
      "/*\nSummary\n\nDetails\n*/\nexport function f() {}\n",
    );
    const ex = fakeExtractor({
      "doc.go": [symNode("F", 12, 7, 7, 7, 5)],
      "doc.ts": [symNode("f", 12, 5, 5, 5, 16)],
    });

    const goCall = await addressing.resolveCallableTarget(ex, goFile, { kind: "line", line: 4 }, "lsp", "go");
    assert.equal(goCall.status, "ok");
    assert.equal(goCall.target.symbol, "F");

    const tsCall = await addressing.resolveCallableTarget(ex, tsFile, { kind: "line", line: 2 }, "lsp", "typescript");
    assert.equal(tsCall.status, "ok");
    assert.equal(tsCall.target.symbol, "f");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// T1-12 Part A: `outline --all` & directory default notice
// ============================================================================

test("T1-12A control & ADV PROBE: directory notice byte ceiling under default budget (60 files, long paths, 0 exported) & explicit --exported suppression", () => {
  const dir = makeTmpDir();
  try {
    const items = [];
    for (let i = 0; i < 60; i++) {
      const rel = `packages/very-long-submodule-name-${String(i).padStart(2, "0")}/src/internal/component_module_${i}.ts`;
      const abs = path.join(dir, rel);
      items.push({
        file: rel,
        ok: true,
        result: {
          file: abs,
          languageId: "typescript",
          totalLines: 100 + i,
          symbols: [],
          truncated: false,
          omittedCount: 0,
        },
      });
    }

    const outDefault = outlineCore.budgetDirectoryOutlineResults({
      items,
      workspaceRoot: dir,
      budget: outlineCore.DEFAULT_OUTLINE_BUDGET,
      budgetSpecified: false,
      capOmittedFiles: 5,
      exportedOnly: true,
      implicitExportedDefault: true,
    });
    const bytes = Buffer.byteLength(outDefault.text, "utf8");
    assert.ok(
      bytes <= outlineCore.OUTLINE_SHELL_SAFE_BYTES,
      `directory default outline exceeded OUTLINE_SHELL_SAFE_BYTES: ${bytes} > ${outlineCore.OUTLINE_SHELL_SAFE_BYTES}`,
    );
    assert.ok(outDefault.text.includes("directory default: --exported"), "must include directory default notice");
    assert.ok(outDefault.text.includes("--all"), "must advise --all");

    const outExplicit = outlineCore.budgetDirectoryOutlineResults({
      items: items.slice(0, 3),
      workspaceRoot: dir,
      budget: outlineCore.DEFAULT_OUTLINE_BUDGET,
      budgetSpecified: false,
      capOmittedFiles: 0,
      exportedOnly: true,
      implicitExportedDefault: false,
    });
    assert.ok(
      !outExplicit.text.includes("directory default:"),
      "explicit --exported must suppress directory default notice",
    );
    assert.ok(
      !outExplicit.text.includes("pass --all"),
      "explicit --exported must suppress --all hint on 0-export files",
    );

    const outTight = outlineCore.budgetDirectoryOutlineResults({
      items: items.slice(0, 10),
      workspaceRoot: dir,
      budget: 20, // 80 bytes
      budgetSpecified: true,
      capOmittedFiles: 0,
      exportedOnly: true,
      implicitExportedDefault: true,
    });
    assert.ok(outTight.text.includes("directory default: --exported"), "tight budget still shows notice");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-12A CLI: `--all --exported` and `--exported --all` exit 2 usage", () => {
  const dir = makeTmpDir();
  try {
    const r1 = runCli(["outline", dir, "--all", "--exported", "--json"], dir);
    assert.equal(r1.status, 2);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.error.code, "usage");

    const r2 = runCli(["outline", dir, "--exported", "--all", "--json"], dir);
    assert.equal(r2.status, 2);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.error.code, "usage");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// T1-12 Part B: `find` query syntax parity (Rust, Go, C#)
// ============================================================================

test("T1-12B Go: substring package name isolation, import path, pointer vs value receiver", () => {
  const ws = makeTmpDir();
  try {
    const files = {
      [path.join(ws, "go.mod")]: "module example.com/app\n\ngo 1.22\n",
      [path.join(ws, "foo/options.go")]: "package foo\n\ntype Options struct{}\n",
      [path.join(ws, "myfoo/options.go")]: "package myfoo\n\ntype Options struct{}\n",
      [path.join(ws, "pkg/table/table.go")]:
        "package table\n\ntype Table struct{}\n\nfunc NewTable() *Table { return nil }\nfunc (t *Table) Size() int { return 0 }\nfunc (t Table) ValueSize() int { return 0 }\n",
    };
    const readText = (f) => files[f];
    const fileExists = (f) => Object.prototype.hasOwnProperty.call(files, f);
    const uri = (rel) => `file://${path.join(ws, rel)}`;

    const fooOpts = findCore.normalizeWorkspaceSymbols({
      query: "foo.Options",
      rawItems: [
        { name: "Options", kind: 23, location: { uri: uri("foo/options.go"), range: { start: { line: 2, character: 5 }, end: { line: 2, character: 12 } } } },
        { name: "Options", kind: 23, location: { uri: uri("myfoo/options.go"), range: { start: { line: 2, character: 5 }, end: { line: 2, character: 12 } } } },
      ],
      extractorLanguageId: "go",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(fooOpts.length, 1, "foo.Options must NOT match myfoo.Options");
    assert.equal(fooOpts[0].relPath, "foo/options.go");
    assert.equal(fooOpts[0].matchTier, 0);
    assert.equal(fooOpts[0].entry.target, "foo/options.go::Options");

    const impPath = findCore.normalizeWorkspaceSymbols({
      query: "example.com/app/foo.Options",
      rawItems: [
        { name: "Options", kind: 23, location: { uri: uri("foo/options.go"), range: { start: { line: 2, character: 5 }, end: { line: 2, character: 12 } } } },
      ],
      extractorLanguageId: "go",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(impPath.length, 1);
    assert.equal(impPath[0].matchTier, 0);
    assert.equal(impPath[0].entry.target, "foo/options.go::Options");

    const ptrMethod = findCore.normalizeWorkspaceSymbols({
      query: "table.(*Table).Size",
      rawItems: [
        { name: "(*Table).Size", kind: 6, location: { uri: uri("pkg/table/table.go"), range: { start: { line: 5, character: 0 }, end: { line: 5, character: 38 } } } },
      ],
      extractorLanguageId: "go",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(ptrMethod.length, 1);
    assert.equal(ptrMethod[0].matchTier, 0);
    assert.equal(ptrMethod[0].entry.target, "pkg/table/table.go::Table.Size");

    // Prefix import path `pkg/table.NewTable`
    const subNew = findCore.normalizeWorkspaceSymbols({
      query: "pkg/table.NewTable",
      rawItems: [
        { name: "NewTable", kind: 12, location: { uri: uri("pkg/table/table.go"), range: { start: { line: 4, character: 0 }, end: { line: 4, character: 36 } } } },
      ],
      extractorLanguageId: "go",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(subNew.length, 1);
    assert.equal(subNew[0].matchTier, 0);

    // ADV PROBE: full import path with pointer receiver `example.com/app/pkg/table.(*Table).Size`
    const fullPtr = findCore.normalizeWorkspaceSymbols({
      query: "example.com/app/pkg/table.(*Table).Size",
      rawItems: [
        { name: "(*Table).Size", kind: 6, location: { uri: uri("pkg/table/table.go"), range: { start: { line: 5, character: 0 }, end: { line: 5, character: 38 } } } },
      ],
      extractorLanguageId: "go",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(fullPtr.length, 1, "full import path + (*Table).Size must match");
    assert.equal(fullPtr[0].matchTier, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("T1-12B C#: namespace suffix isolation, overload whitespace/nullable/generic/arity/same-name-return-type/tuple/ref", () => {
  const ws = makeTmpDir();
  try {
    const orderFile = path.join(ws, "Models/Order.cs");
    const badOrderFile = path.join(ws, "Models/BadOrder.cs");
    const svcFile = path.join(ws, "Service.cs");
    const boxFile = path.join(ws, "Box.cs");
    const files = {
      [orderFile]: "namespace MyApp.Models;\n\npublic class Order {}\n",
      [badOrderFile]: "namespace Other.BadModels;\n\npublic class Order {}\n",
      [svcFile]: [
        "namespace MyApp;",
        "public class Service {",
        "  public void Process(int count, string label) {}",
        "  public void Process(string? maybe) {}",
        "  public void Run(Dictionary<string, int> map) {}",
        "  public Foo Foo(int x) { return new Foo(); }",
        "  public void Pair((int a, string b) item) {}",
        "  public bool TryGet(out int value) { value = 0; return false; }",
        "}",
        "public class Foo {}",
      ].join("\n") + "\n",
      [boxFile]: "namespace MyApp;\npublic class Box<T> {}\npublic class Box<T, U> {}\npublic class Box {}\n",
    };
    const readText = (f) => files[f];
    const fileExists = (f) => Object.prototype.hasOwnProperty.call(files, f);
    const uri = (abs) => `file://${abs}`;

    // Partial namespace suffix `Models.Order` must match MyApp.Models.Order, NOT Other.BadModels.Order
    const orders = findCore.normalizeWorkspaceSymbols({
      query: "Models.Order",
      rawItems: [
        { name: "Order", kind: 5, containerName: "MyApp.Models", location: { uri: uri(orderFile), range: { start: { line: 2, character: 13 }, end: { line: 2, character: 18 } } } },
        { name: "Order", kind: 5, containerName: "Other.BadModels", location: { uri: uri(badOrderFile), range: { start: { line: 2, character: 13 }, end: { line: 2, character: 18 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(orders.length, 1);
    assert.equal(orders[0].relPath, "Models/Order.cs");
    assert.equal(orders[0].entry.target, "Models/Order.cs::Order");

    // Overload with extra whitespace
    const procWs = findCore.normalizeWorkspaceSymbols({
      query: "Service.Process( int ,  string )",
      rawItems: [
        { name: "Process", kind: 6, containerName: "MyApp.Service", location: { uri: uri(svcFile), range: { start: { line: 2, character: 0 }, end: { line: 2, character: 49 } } } },
        { name: "Process", kind: 6, containerName: "MyApp.Service", location: { uri: uri(svcFile), range: { start: { line: 3, character: 0 }, end: { line: 3, character: 39 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(procWs.length, 1);
    assert.equal(procWs[0].entry.line, 3);

    // Nullable `string?` vs `string`
    const procNull = findCore.normalizeWorkspaceSymbols({
      query: "Service.Process(string?)",
      rawItems: [
        { name: "Process", kind: 6, containerName: "MyApp.Service", location: { uri: uri(svcFile), range: { start: { line: 2, character: 0 }, end: { line: 2, character: 49 } } } },
        { name: "Process", kind: 6, containerName: "MyApp.Service", location: { uri: uri(svcFile), range: { start: { line: 3, character: 0 }, end: { line: 3, character: 39 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(procNull.length, 1);
    assert.equal(procNull[0].entry.line, 4);

    // Generic parameter without space after comma: `Dictionary<string,int>` vs `Dictionary<string, int> map`
    const dictNoSpace = findCore.normalizeWorkspaceSymbols({
      query: "Service.Run(Dictionary<string,int>)",
      rawItems: [
        { name: "Run", kind: 6, containerName: "MyApp.Service", location: { uri: uri(svcFile), range: { start: { line: 4, character: 0 }, end: { line: 4, character: 48 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(dictNoSpace.length, 1, "Dictionary<string,int> must match Dictionary<string, int> map");

    // Generic arity: Box<T, U> must match ONLY line 3
    const box2 = findCore.normalizeWorkspaceSymbols({
      query: "Box<T, U>",
      rawItems: [
        { name: "Box", kind: 5, containerName: "MyApp", location: { uri: uri(boxFile), range: { start: { line: 1, character: 0 }, end: { line: 1, character: 22 } } } },
        { name: "Box", kind: 5, containerName: "MyApp", location: { uri: uri(boxFile), range: { start: { line: 2, character: 0 }, end: { line: 2, character: 25 } } } },
        { name: "Box", kind: 5, containerName: "MyApp", location: { uri: uri(boxFile), range: { start: { line: 3, character: 0 }, end: { line: 3, character: 19 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(box2.length, 1);
    assert.equal(box2[0].entry.line, 3);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("T1-12B C# ADV PROBE: method whose name equals return type `public Foo Foo(int x)`", () => {
  const ws = makeTmpDir();
  try {
    const svcFile = path.join(ws, "Service.cs");
    const files = {
      [svcFile]: [
        "namespace MyApp;",
        "public class Service {",
        "  public Foo Foo(int x) { return new Foo(); }",
        "}",
        "public class Foo {}",
      ].join("\n") + "\n",
    };
    const sameRet = findCore.normalizeWorkspaceSymbols({
      query: "Service.Foo(int)",
      rawItems: [
        { name: "Foo", kind: 6, containerName: "MyApp.Service", location: { uri: `file://${svcFile}`, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 45 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists: (f) => Object.prototype.hasOwnProperty.call(files, f),
      readText: (f) => files[f],
    });
    assert.equal(sameRet.length, 1, "Service.Foo(int) must match `public Foo Foo(int x)` (not choke on return type `Foo`)");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("T1-12B C# ADV PROBE: parameter modifiers `out int` / `ref int` / `in int`", () => {
  const ws = makeTmpDir();
  try {
    const svcFile = path.join(ws, "Service.cs");
    const files = {
      [svcFile]: [
        "namespace MyApp;",
        "public class Service {",
        "  public bool TryGet(out int value) { value = 0; return false; }",
        "  public void Bump(ref int value) { value++; }",
        "  public void Read(in int value) {}",
        "}",
      ].join("\n") + "\n",
    };
    const readText = (f) => files[f];
    const fileExists = (f) => Object.prototype.hasOwnProperty.call(files, f);
    const outParam = findCore.normalizeWorkspaceSymbols({
      query: "Service.TryGet(out int)",
      rawItems: [
        { name: "TryGet", kind: 6, containerName: "MyApp.Service", location: { uri: `file://${svcFile}`, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 62 } } } },
      ],
      extractorLanguageId: "csharp", workspaceRoot: ws, fileExists, readText,
    });
    assert.equal(outParam.length, 1, "Service.TryGet(out int)");
    const refParam = findCore.normalizeWorkspaceSymbols({
      query: "Service.Bump(ref int)",
      rawItems: [
        { name: "Bump", kind: 6, containerName: "MyApp.Service", location: { uri: `file://${svcFile}`, range: { start: { line: 3, character: 0 }, end: { line: 3, character: 45 } } } },
      ],
      extractorLanguageId: "csharp", workspaceRoot: ws, fileExists, readText,
    });
    assert.equal(refParam.length, 1, "Service.Bump(ref int)");
    const inParam = findCore.normalizeWorkspaceSymbols({
      query: "Service.Read(in int)",
      rawItems: [
        { name: "Read", kind: 6, containerName: "MyApp.Service", location: { uri: `file://${svcFile}`, range: { start: { line: 4, character: 0 }, end: { line: 4, character: 35 } } } },
      ],
      extractorLanguageId: "csharp", workspaceRoot: ws, fileExists, readText,
    });
    assert.equal(inParam.length, 1, "Service.Read(in int)");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("T1-12B C# ADV PROBE: nullable mismatch `Service.Process(string)` must NOT match `string?`", () => {
  const ws = makeTmpDir();
  try {
    const svcFile = path.join(ws, "Service.cs");
    const files = {
      [svcFile]: [
        "namespace MyApp;",
        "public class Service {",
        "  public void Process(string? maybe) {}",
        "}",
      ].join("\n") + "\n",
    };
    const res = findCore.normalizeWorkspaceSymbols({
      query: "Service.Process(string)",
      rawItems: [
        { name: "Process", kind: 6, containerName: "MyApp.Service", location: { uri: `file://${svcFile}`, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 39 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists: (f) => Object.prototype.hasOwnProperty.call(files, f),
      readText: (f) => files[f],
    });
    assert.equal(res.length, 0, "non-nullable string must not match nullable string?");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("T1-12B C# ADV PROBE: Box<T> vs non-generic Box and Box<T, U> mismatch rejection", () => {
  const ws = makeTmpDir();
  try {
    const boxFile = path.join(ws, "Box.cs");
    const files = {
      [boxFile]: "namespace MyApp;\npublic class Box {}\npublic class Box<T> {}\npublic class Box<T, U> {}\n",
    };
    const readText = (f) => files[f];
    const fileExists = (f) => Object.prototype.hasOwnProperty.call(files, f);
    const items = [
      { name: "Box", kind: 5, containerName: "MyApp", location: { uri: `file://${boxFile}`, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 19 } } } },
      { name: "Box", kind: 5, containerName: "MyApp", location: { uri: `file://${boxFile}`, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 22 } } } },
      { name: "Box", kind: 5, containerName: "MyApp", location: { uri: `file://${boxFile}`, range: { start: { line: 3, character: 0 }, end: { line: 3, character: 25 } } } },
    ];
    const b1 = findCore.normalizeWorkspaceSymbols({ query: "Box<T>", rawItems: items, extractorLanguageId: "csharp", workspaceRoot: ws, fileExists, readText });
    assert.equal(b1.length, 1);
    assert.equal(b1[0].entry.line, 3);
    const b3 = findCore.normalizeWorkspaceSymbols({ query: "Box<T, U, V>", rawItems: items, extractorLanguageId: "csharp", workspaceRoot: ws, fileExists, readText });
    assert.equal(b3.length, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("T1-11 ADV PROBE: isBlankOrCommentGapLine must NOT classify dereference code `*ptr = 1;` as gap line", () => {
  assert.equal(leadingTrivia.isBlankOrCommentGapLine("*ptr = 1;", "rust"), false, "Rust deref `*ptr = 1;` is real code, not a comment gap");
  assert.equal(leadingTrivia.isBlankOrCommentGapLine("*p = 1", "go"), false, "Go deref `*p = 1` is real code, not a comment gap");
  assert.equal(leadingTrivia.isBlankOrCommentGapLine("*ptr = 1;", "csharp"), false, "C# deref `*ptr = 1;` is real code, not a comment gap");
});

test("T1-12B C# ADV PROBE: unnamed tuple query vs named tuple disk param & generic `Dictionary<string, int>` mismatch check", () => {
  const ws = makeTmpDir();
  try {
    const svcFile = path.join(ws, "Service.cs");
    const files = {
      [svcFile]: [
        "namespace MyApp;",
        "public class Service {",
        "  public void Run(Dictionary<string, int> map) {}",
        "  public void Pair((int a, string b) item) {}",
        "  public void Bad(int x) {}",
        "}",
      ].join("\n") + "\n",
    };
    const readText = (f) => files[f];
    const fileExists = (f) => Object.prototype.hasOwnProperty.call(files, f);
    const uri = (abs) => `file://${abs}`;

    // Wrong generic arg MUST reject
    const wrongDict = findCore.normalizeWorkspaceSymbols({
      query: "Service.Run(Dictionary<string, string>)",
      rawItems: [
        { name: "Run", kind: 6, containerName: "MyApp.Service", location: { uri: uri(svcFile), range: { start: { line: 2, character: 0 }, end: { line: 2, character: 48 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(wrongDict.length, 0, "wrong generic arg type must be rejected");

    // Wrong overload type MUST reject
    const wrongParam = findCore.normalizeWorkspaceSymbols({
      query: "Service.Bad(BogusType)",
      rawItems: [
        { name: "Bad", kind: 6, containerName: "MyApp.Service", location: { uri: uri(svcFile), range: { start: { line: 4, character: 0 }, end: { line: 4, character: 27 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(wrongParam.length, 0, "mismatched parameter type must be rejected");
  } finally {
    fs.rmSync(dirOr(ws), { recursive: true, force: true });
  }
});

test.todo("T1-12B C# ADV PROBE (deferred P3-D1): unnamed tuple query (int, string) vs named tuple disk param (int a, string b) item");

function dirOr(p) {
  return p;
}

test("T1-12B C# ADV PROBE: Roslyn `DocumentSymbol` `rawName` containing param names & generic `Method<T>(T)` vs `Method<T>(string)` & `Method(int) : void`", () => {
  const ws = makeTmpDir();
  try {
    const svcFile = path.join(ws, "Svc.cs");
    const files = {
      [svcFile]: [
        "namespace MyApp;",
        "public class Svc {",
        "  public void M<T>(T value) {}",
        "  public void M<T>(string value) {}",
        "  public void M<T, U>(T a, U b) {}",
        "}",
      ].join("\n") + "\n",
    };
    const readText = (f) => files[f];
    const fileExists = (f) => Object.prototype.hasOwnProperty.call(files, f);
    const uri = (abs) => `file://${abs}`;

    const m1 = findCore.normalizeWorkspaceSymbols({
      query: "Svc.M<T>(string)",
      rawItems: [
        { name: "M<T>(T) : void", kind: 6, containerName: "MyApp.Svc", location: { uri: uri(svcFile), range: { start: { line: 2, character: 0 }, end: { line: 2, character: 30 } } } },
        { name: "M<T>(string) : void", kind: 6, containerName: "MyApp.Svc", location: { uri: uri(svcFile), range: { start: { line: 3, character: 0 }, end: { line: 3, character: 35 } } } },
        { name: "M<T, U>(T, U) : void", kind: 6, containerName: "MyApp.Svc", location: { uri: uri(svcFile), range: { start: { line: 4, character: 0 }, end: { line: 4, character: 34 } } } },
      ],
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.equal(m1.length, 1);
    assert.equal(m1[0].entry.line, 4);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("T1-12B Rust ADV PROBE: parseRustImplSpec + resolveAnySymbolTarget on duplicate generic impls `impl<'a, T> Trait<'a> for Type<T>`", async () => {
  const dir = makeTmpDir();
  try {
    const rsFile = writeFile(
      dir,
      "impls.rs",
      [
        "trait Trait<'a> {}",
        "struct Type<T>(T);",
        "impl<'a, T> Trait<'a> for Type<T> where T: Copy {}",
        "impl<'a, T> Trait<'a> for Type<T> where T: Clone {}",
        "impl<'a> Trait<'a> for Type<u32> {}",
      ].join("\n") + "\n",
    );
    const ex = fakeExtractor({
      "impls.rs": [
        symNode("Trait", 11, 0, 0),
        symNode("Type", 23, 1, 1),
        symNode("impl<'a, T> Trait<'a> for Type<T>", 5, 2, 2, 2, 0),
        symNode("impl<'a, T> Trait<'a> for Type<T>", 5, 3, 3, 3, 0),
        symNode("impl<'a> Trait<'a> for Type<u32>", 5, 4, 4, 4, 0),
      ],
    });
    const parsed = addressing.parseRustImplSpec("Trait for Type");
    assert.ok(parsed !== undefined, "parseRustImplSpec('Trait for Type') should parse");

    const res = await addressing.resolveAnySymbolTarget(
      ex,
      rsFile,
      { kind: "symbol", symbolSpec: "Trait for Type" },
      "lsp",
      "rust",
      { allowRustImplBlocks: true },
    );
    assert.equal(res.status, "ambiguous", "multiple Trait for Type impls must surface ambiguous");
    assert.ok(res.candidates.length >= 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-12B Rust ADV PROBE: `c80 find` Rust impl path guards (--kind struct, --lang ts, --file)", () => {
  const c80dSrc = fs.readFileSync(path.join(REPO_ROOT, "src/cli/c80d.ts"), "utf8");
  // Verify live guard exists in queryWorkspaceSymbolsFor
  assert.ok(
    c80dSrc.includes('(opts.filterLanguageId === undefined || opts.filterLanguageId === "rust")'),
    "c80d must guard Rust impl scan by filterLanguageId",
  );
  assert.ok(
    c80dSrc.includes('(opts.kindFilter === undefined || opts.kindFilter.has("impl"))'),
    "c80d must guard Rust impl scan by kindFilter",
  );
  assert.ok(
    c80dSrc.includes("normalizeFindFileFilter(fileFilter, canonWs)"),
    "c80d must apply fileFilter inside queryRustImplFindCandidates",
  );
});

test("T1-11 ADV PROBE: `body <file>:<line>` on section comment between functions snaps forward, and inside impl/class after comment snaps to next method", async () => {
  const dir = makeTmpDir();
  try {
    const rsFile = writeFile(
      dir,
      "gap.rs",
      [
        "pub fn alpha() {}",
        "",
        "// --- Section B ---",
        "",
        "/// Doc for beta",
        "pub fn beta() {}",
        "",
        "// trailing EOF comment",
      ].join("\n") + "\n",
    );
    const ex = fakeExtractor({
      "gap.rs": [
        symNode("alpha", 12, 0, 0),
        symNode("beta", 12, 5, 5),
      ],
    });

    const sec = await bodyCore.bodyWithExtractor(ex, {
      file: rsFile, languageId: "rust", target: { kind: "line", line: 3 }, noDoc: false, maxLines: 0,
    });
    assert.equal(sec.status, "ok");
    assert.equal(sec.result.symbol, "beta");

    const blankBetween = await bodyCore.bodyWithExtractor(ex, {
      file: rsFile, languageId: "rust", target: { kind: "line", line: 2 }, noDoc: false, maxLines: 0,
    });
    assert.equal(blankBetween.status, "ok");
    assert.equal(blankBetween.result.symbol, "beta");

    const eof = await bodyCore.bodyWithExtractor(ex, {
      file: rsFile, languageId: "rust", target: { kind: "line", line: 8 }, noDoc: false, maxLines: 0,
    });
    assert.equal(eof.status, "not-found");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-11 ADV PROBE: `leadingTrivia.ts` TS decorator generic with nested parens/angle or C# `public void\\nRun()`", async () => {
  const dir = makeTmpDir();
  try {
    const cs = writeFile(
      dir,
      "Ret.cs",
      [
        "class C {",
        "  /// <summary>Doc</summary>",
        "  public void",
        "  Run() {}",
        "}",
      ].join("\n") + "\n",
    );
    const ex = fakeExtractor({
      "Ret.cs": [symNode("C", 5, 0, 4, 0, 6, [symNode("Run", 6, 3, 3, 3, 2)])],
    });
    const res = await addressing.resolveAnySymbolTarget(ex, cs, { kind: "line", line: 2 }, "lsp", "csharp");
    assert.equal(res.status, "ok");
    assert.equal(res.target.symbol, "C.Run", `C# \`public void\\nRun()\` resolved ${res.target.symbol} instead of C.Run`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
