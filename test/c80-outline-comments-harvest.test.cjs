"use strict";
// The body-comment harvest behind fn-gen and `c80 outline --comments`:
// literals that look like structure, braced return types, and scan cost.
const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");
const { mod, cleanup } = bundleCore(
  "c80-outline-comments-harvest",
  'export { bodyCommentHits, bodyTextOfSpan, harvestBodyComments } from "../src/core/scaffold";\n',
);
test.after(() => cleanup());

const harvest = (lang, text) => mod.harvestBodyComments(mod.bodyTextOfSpan(text, lang), lang, "").comments;

// Each body is one statement that used to derail the scan, between two comments.
const TS_STATEMENTS = {
  "regex holding a quote": 'const m = /^"(a|b)/.exec(s);',
  "regex holding an apostrophe": "const m = /it's/.test(s);",
  "regex holding a backtick": "const m = s.split(/`/);",
  "regex holding an open bracket": "const m = /\\(/.exec(s);",
  "regex class holding a slash and a brace": "const m = s.replace(/[/{]/g, x);",
  "regex holding //": 'const m = s.replace(/a[//]"/, x);',
  "regex after return": "if (a) return /[{'\"]/.test(s);",
  "regex after an if header": "if (a) /['{]/.exec(s);",
  "division is not a regex": "const m = (a + b) / 2 + '/'.length / c;",
  "division after an index": "const m = a[0] / 2; const n = '{' / 1;",
  "nested template": "const m = `a ${f(`it's {`)} b`;",
  "string in a template hole": 'const m = `${s === "`" ? "{" : 1}`;',
  "division after a non-ASCII name": "const m = σ / 2; const n = `${σ / 2}`; // after",
  "// in a string": 'const m = "http://x/{";',
};
for (const lang of ["typescript", "javascript"]) {
  for (const [name, statement] of Object.entries(TS_STATEMENTS)) {
    test(`${lang}: ${name}`, () => {
      const text = `function f(s) {\n  // before\n  ${statement}\n  // after\n  if (s) {\n    // nested\n  }\n  // last\n}`;
      const trailing = statement.endsWith("// after") ? ["after"] : [];
      assert.deepEqual(harvest(lang, text), ["before", ...trailing, "after", "last"]);
    });
  }
}

test("tsx: markup neither opens a regex nor a string that outlives its line", () => {
  const text = [
    "function F(p) {",
    "  // before",
    "  const a = <p>Don't {p.x}</p>;",
    "  const b = <B {...p} />;",
    "  // after",
    "  return a;",
    "}",
  ].join("\n");
  assert.deepEqual(harvest("typescriptreact", text), ["before", "after"]);
});

const BRACED_TYPES = [
  "function f(a: string): (p: string) => { partial: string } | undefined {",
  "function f(a: string): (p: string) => { partial: string } {",
  "function f(a: string): { a: 1 } | { b: 2 } | undefined {",
  "function f(a: unknown): a is { b: string } {",
  "function f(a: string): keyof { b: string } {",
  "function f(a: string): () => { b: string }[] {",
  "const f: (p: string) => { b: string } = (p) => {",
  "const f = (p: string): (() => { b: string }) => {",
];
for (const head of BRACED_TYPES) {
  test(`typescript body starts after: ${head}`, () => {
    const text = `${head}\n  // one\n  if (a) {\n    // nested\n  }\n  // two\n}`;
    assert.deepEqual(harvest("typescript", text), ["one", "two"]);
  });
}

test("typescript: a body is not mistaken for a type by what follows it", () => {
  assert.deepEqual(harvest("typescript", "const f = () => {\n  // one\n};"), ["one"]);
  assert.deepEqual(harvest("typescript", "f() {\n  // one\n}\n[k]() {\n  // two\n}"), ["one"]);
  // No closing brace at all: a reply cut short.
  assert.deepEqual(harvest("typescript", "function f() {\n  // one\n  g("), ["one"]);
});

test("typescript: a promise executor's comments are nested", () => {
  const text = "const f = () =>\n  new Promise((resolve) => {\n    // nested\n    resolve(1);\n  });";
  assert.deepEqual(harvest("typescript", text), []);
});

const OTHER = [
  ["go", "go: an interface{} result is not the body", "func f(v string) interface{} {\n\t// one\n\tif v == \"\" {\n\t\t// nested\n\t}\n\t// two\n}"],
  ["go", "go: a struct result is not the body", "func f() (struct{}, error) {\n\t// one\n\t// two\n}"],
  ["go", "go: map of struct{} result", "func f() map[string]struct{} {\n\t// one\n\t// two\n}"],
  ["go", "go: a raw string has no escapes", "func f() {\n\t// one\n\tp := `C:\\`\n\tq := `{ // x`\n\t// two\n}"],
  ["go", "go: rune literals", "func f() {\n\t// one\n\tr := []rune{'{', '\"', '\\''}\n\t// two\n}"],
  ["rust", "rust: raw strings", 'fn f() {\n    // one\n    let a = r#"say "{ // x"#;\n    let b = r"C:\\";\n    // two\n}'],
  ["rust", "rust: char literals and lifetimes", "fn f<'a>(s: &'a str) -> char {\n    // one\n    let q = '\"';\n    let b = '{';\n    // two\n    q\n}"],
  ["rust", "rust: a deref write is not a comment", "fn f(slot: &mut u32) {\n    // one\n    *slot |= MARK;\n    /* two */\n    let c = |x| {\n        // nested\n        x\n    };\n}"],
  ["rust", "rust: a braced const generic in the result", "fn f<const N: usize>() -> Result<Vec<u8, { /* cap */ N }>, E>\nwhere\n    E: X,\n{\n    // one\n    /* two */\n}"],
  ["rust", "rust: escaped char literals", "fn f() {\n    // one\n    let a = ['\\u{1}','\"','\\x7f','{'];\n    // two\n}"],
  ["csharp", "c#: verbatim strings", 'void F() {\n    // one\n    var p = @"C:\\";\n    var q = @"a "" { // x";\n    // two\n}'],
  ["csharp", "c#: raw and interpolated strings", 'void F() {\n    // one\n    var p = """say "{ // x""";\n    var q = $"{d["{"]} // x";\n    // two\n}'],
  ["csharp", "c#: expression body", "int F() =>\n    // one\n    /* two */\n    Run(() => {\n        // nested\n        return 1;\n    });"],
  ["python", "python: strings, closures and nested blocks", 'def f(a: str = "x:y") -> "T":\n    """Doc. # not"""\n    # one\n    s = "# not"\n    t = """\n    # not\n    """\n    if a:\n        # nested\n        pass\n    # two\n    return s'],
];
for (const [lang, name, text] of OTHER) {
  test(name, () => assert.deepEqual(harvest(lang, text), ["one", "two"]));
}

for (const [lang, text] of [
  ["rust", "fn f(&self) -> u32;"],
  ["go", "F(key string) error"],
  ["csharp", "int F(string s);"],
  ["typescript", "f(a: string): void;"],
]) {
  test(`${lang}: a bodyless signature harvests nothing`, () => assert.deepEqual(harvest(lang, text), []));
}

test("a body with thousands of comments is one forward pass", () => {
  const time = (n) => {
    const body = "  // step {\n  g(a, [1], { b: 1 });\n".repeat(n);
    const start = process.hrtime.bigint();
    const { comments } = mod.harvestBodyComments(`${body}}`, "typescript", "");
    assert.equal(comments.length, n);
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  time(500);
  const best = (n) => Math.min(time(n), time(n), time(n));
  // Four times the input: about 4x when linear, 16x when each comment rescans.
  const small = best(2000);
  const large = best(8000);
  assert.ok(large < small * 9, `2k ${small.toFixed(1)}ms, 8k ${large.toFixed(1)}ms`);
});
