// Blind black-box oracle for Phase 2 (T1-4): body type mining precision in
// repairTypes.spanTypesInPlay and packCore.minePackTypeCandidates across Rust,
// Go, Python, C#, and TypeScript/JavaScript.
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "v98-p2-oracle",
  `export { spanTypesInPlay } from "../src/core/repairTypes";
   export { minePackTypeCandidates } from "../src/cli/packCore";`
);
test.after(cleanup);

const { spanTypesInPlay, minePackTypeCandidates } = mod;

// Shared contract runner for spanTypesInPlay parameterized tables.
async function runSpanCases(t, cases) {
  for (const row of cases) {
    await t.test(row.name, () => {
      const got = spanTypesInPlay({
        languageId: row.languageId,
        code: row.code,
      });
      assert.ok(Array.isArray(got), `${row.name}: expected array result`);
      for (const expected of row.mustInclude || []) {
        assert.ok(
          got.includes(expected),
          `${row.name}: expected to mine "${expected}", got [${got.join(", ")}]`
        );
      }
      for (const forbidden of row.mustExclude || []) {
        assert.ok(
          !got.includes(forbidden),
          `${row.name}: must NOT mine "${forbidden}", got [${got.join(", ")}]`
        );
      }
    });
  }
}

test("Rust enum struct-variant guard rejects variant names while keeping qualifiers and struct literals", async (t) => {
  await runSpanCases(t, [
    {
      name: "enum struct-variant with qualified field value",
      languageId: "rust",
      code: "fn f() {\n  let _ = BugKind::Room { list: OpenList::Sealed };\n}",
      mustInclude: ["BugKind", "OpenList"],
      mustExclude: ["Room"],
    },
    {
      name: "Self enum struct-variant",
      languageId: "rust",
      code: "fn f() {\n  let _ = Self::Room { x: 1 };\n}",
      mustInclude: [],
      mustExclude: ["Room"],
    },
    {
      name: "multi-segment qualified enum struct-variant",
      languageId: "rust",
      code: "fn f() {\n  let _ = Outer::Inner::Room { x: 1 };\n}",
      mustInclude: ["Inner"],
      mustExclude: ["Room"],
    },
    {
      name: "positive: bare struct literal",
      languageId: "rust",
      code: "fn f() {\n  let _ = MyStruct { x: 1 };\n}",
      mustInclude: ["MyStruct"],
      mustExclude: [],
    },
    {
      name: "positive: lowercase-module-qualified struct literal",
      languageId: "rust",
      code: "fn f() {\n  let _ = mod_a::MyStruct { x: 1 };\n}",
      mustInclude: ["MyStruct"],
      mustExclude: ["mod_a"],
    },
  ]);
});

test("Go brace-block and non-Go-syntax guards reject values/fields while keeping composite literals and decls", async (t) => {
  await runSpanCases(t, [
    {
      name: "if block field access",
      languageId: "go",
      code: "func f() {\n  if cfg.Enabled {\n    return\n  }\n}",
      mustExclude: ["Enabled"],
    },
    {
      name: "if equality package sentinel",
      languageId: "go",
      code: "func f() {\n  if err == sql.ErrNoRows {\n    return\n  }\n}",
      mustExclude: ["ErrNoRows"],
    },
    {
      name: "switch block field access",
      languageId: "go",
      code: "func f() {\n  switch req.Method {\n  default:\n  }\n}",
      mustExclude: ["Method"],
    },
    {
      name: "for range block field access",
      languageId: "go",
      code: "func f() {\n  for _, x := range cache.Entries {\n    _ = x\n  }\n}",
      mustExclude: ["Entries"],
    },
    {
      name: "if equality PascalCase constant",
      languageId: "go",
      code: "func f() {\n  if mode == ModeFast {\n    return\n  }\n}",
      mustExclude: ["ModeFast"],
    },
    {
      name: "less-than comparison constant",
      languageId: "go",
      code: "func f() {\n  if n < MaxBatchSize {\n    return\n  }\n}",
      mustExclude: ["MaxBatchSize"],
    },
    {
      name: "struct-literal colon field value",
      languageId: "go",
      code: "func f() {\n  c := Config{Timeout: DefaultTimeout}\n  _ = c\n}",
      mustInclude: ["Config"],
      mustExclude: ["DefaultTimeout"],
    },
    {
      name: "slice colon upper bound",
      languageId: "go",
      code: "func f() {\n  s := buf[0:MaxLen]\n  _ = s\n}",
      mustExclude: ["MaxLen"],
    },
    {
      name: "parenthesized call argument",
      languageId: "go",
      code: "func f() {\n  process(DefaultCfg)\n}",
      mustExclude: ["DefaultCfg"],
    },
    {
      name: "positive: bare composite literal",
      languageId: "go",
      code: "func f() {\n  c := Cursor{}\n  _ = c\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive: package-qualified composite literal",
      languageId: "go",
      code: "func f() {\n  c := atlas.Cursor{}\n  _ = c\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive: address-of package-qualified composite literal with field",
      languageId: "go",
      code: "func f() {\n  c := &atlas.Cursor{Field: 1}\n  _ = c\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive: var declaration with package-qualified type",
      languageId: "go",
      code: "func f() {\n  var cursor atlas.Cursor\n  _ = cursor\n}",
      mustInclude: ["Cursor"],
    },
  ]);
});

test("Python non-Python-syntax guards reject comparisons and call args while keeping annotations, calls, and enums", async (t) => {
  await runSpanCases(t, [
    {
      name: "less-than comparison constant",
      languageId: "python",
      code: "def f(retries):\n    if retries < DefaultRetries:\n        return\n",
      mustExclude: ["DefaultRetries"],
    },
    {
      name: "parenthesized call argument",
      languageId: "python",
      code: "def f():\n    foo(Sentinel)\n",
      mustExclude: ["Sentinel"],
    },
    {
      name: "positive: annotated assignment",
      languageId: "python",
      code: "def f():\n    cursor: Cursor = f()\n",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive: union annotated assignment",
      languageId: "python",
      code: "def f():\n    cursor: Cursor | None = f()\n",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive: constructor call",
      languageId: "python",
      code: "def f():\n    cursor = Cursor()\n",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive: enum member access",
      languageId: "python",
      code: "def f():\n    return LodBand.Regional\n",
      mustInclude: ["LodBand"],
    },
  ]);
});

test("lowercase-root member-chain guard suppresses intermediate properties across C#, Go, TS, and Python", async (t) => {
  await runSpanCases(t, [
    {
      name: "C# order.Customer.Name",
      languageId: "csharp",
      code: "void f() {\n  var x = order.Customer.Name;\n}",
      mustExclude: ["Customer"],
    },
    {
      name: "C# ctx.Request.Headers",
      languageId: "csharp",
      code: "void f() {\n  var x = ctx.Request.Headers;\n}",
      mustExclude: ["Request"],
    },
    {
      name: "C# node.Left.Value",
      languageId: "csharp",
      code: "void f() {\n  var x = node.Left.Value;\n}",
      mustExclude: ["Left"],
    },
    {
      name: "C# this.Config.Mode",
      languageId: "csharp",
      code: "void f() {\n  var x = this.Config.Mode;\n}",
      mustExclude: ["Config"],
    },
    {
      name: "Go req.Header.Get",
      languageId: "go",
      code: 'func f() {\n  _ = req.Header.Get("X")\n}',
      mustExclude: ["Header"],
    },
    {
      name: "Go cfg.Server.Host",
      languageId: "go",
      code: "func f() {\n  _ = cfg.Server.Host\n}",
      mustExclude: ["Server"],
    },
    {
      name: "Go s.Table.Size",
      languageId: "go",
      code: "func f() {\n  _ = s.Table.Size()\n}",
      mustExclude: ["Table"],
    },
    {
      name: "TS this.Config.Mode",
      languageId: "typescript",
      code: "function f() {\n  return this.Config.Mode;\n}",
      mustExclude: ["Config"],
    },
    {
      name: "Python self.Config.Mode",
      languageId: "python",
      code: "def f(self):\n    return self.Config.Mode\n",
      mustExclude: ["Config"],
    },
    {
      name: "positive C#: PascalCase enum access LodBand.Regional",
      languageId: "csharp",
      code: "void f() {\n  var x = LodBand.Regional;\n}",
      mustInclude: ["LodBand"],
    },
    {
      name: "positive C#: PascalCase static/enum access Cursor.Mode",
      languageId: "csharp",
      code: "void f() {\n  var x = Cursor.Mode;\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive C#: qualified static call MyNs.MyType.Create()",
      languageId: "csharp",
      code: "void f() {\n  var x = MyNs.MyType.Create();\n}",
      mustInclude: ["MyType"],
    },
    {
      name: "positive TS: PascalCase enum access LodBand.Regional",
      languageId: "typescript",
      code: "function f() {\n  return LodBand.Regional;\n}",
      mustInclude: ["LodBand"],
    },
    {
      name: "positive Python: PascalCase enum access Cursor.Mode",
      languageId: "python",
      code: "def f():\n    return Cursor.Mode\n",
      mustInclude: ["Cursor"],
    },
  ]);
});

test("C# non-annotation and C-cast guards reject ternaries, named args, and plain call args while keeping real casts", async (t) => {
  await runSpanCases(t, [
    {
      name: "ternary else branch",
      languageId: "csharp",
      code: "void f(bool flag) {\n  var x = flag ? First : Second;\n}",
      mustExclude: ["Second"],
    },
    {
      name: "named call argument value",
      languageId: "csharp",
      code: "void f() {\n  Run(mode: FastMode);\n}",
      mustExclude: ["FastMode"],
    },
    // Deferred (P2-D1): tightening C# `Log(Message)` collides with frozen
    // `test/blind-v55-p11-exclude-name.test.cjs` G6 (`Log(Alpha);`), so C#
    // keeps its existing `(Type)` cast leg pending human supersession.
    {
      name: "positive: C# cast to identifier",
      languageId: "csharp",
      code: "void f(object obj) {\n  var c = (Cursor)obj;\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive: C# cast to parenthesized expression",
      languageId: "csharp",
      code: "void f(object x) {\n  var c = (Cursor)(x);\n}",
      mustInclude: ["Cursor"],
    },
  ]);
});

test("TypeScript and JavaScript reject C-style call-arg casts while keeping real TS/JS type positions", async (t) => {
  await runSpanCases(t, [
    {
      name: "TS plain call argument wrap(Config)",
      languageId: "typescript",
      code: "function f() {\n  wrap(Config);\n}",
      mustExclude: ["Config"],
    },
    {
      name: "TS plain call argument fn(DefaultOpts)",
      languageId: "typescript",
      code: "function f() {\n  fn(DefaultOpts);\n}",
      mustExclude: ["DefaultOpts"],
    },
    {
      name: "JS plain call argument wrap(Config)",
      languageId: "javascript",
      code: "function f() {\n  wrap(Config);\n}",
      mustExclude: ["Config"],
    },
    {
      name: "JS plain call argument fn(DefaultOpts)",
      languageId: "javascript",
      code: "function f() {\n  fn(DefaultOpts);\n}",
      mustExclude: ["DefaultOpts"],
    },
    {
      name: "positive TS: as assertion",
      languageId: "typescript",
      code: "function f(v: unknown) {\n  const x = v as Cursor;\n  return x;\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive TS: type annotation",
      languageId: "typescript",
      code: "function f() {\n  const c: Cursor = make();\n  return c;\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive TS: new expression",
      languageId: "typescript",
      code: "function f() {\n  return new Cursor();\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive TS: generic type argument",
      languageId: "typescript",
      code: "function f() {\n  const xs: Array<Cursor> = [];\n  return xs;\n}",
      mustInclude: ["Cursor"],
    },
    {
      name: "positive JS: new expression",
      languageId: "javascript",
      code: "function f() {\n  return new Cursor();\n}",
      mustInclude: ["Cursor"],
    },
  ]);
});

test("packCore C# qualified usage mines the referenced type without leaking namespace segments", async (t) => {
  const cases = [
    {
      name: "single-segment using + qualified constructor",
      symbol: "Build",
      signature: "public object Build()",
      code: "public object Build() {\n  var w = new MyNs.Widget();\n  return w;\n}",
      fullText: [
        "using MyNs;",
        "",
        "namespace Demo {",
        "  public class Service {",
        "    public object Build() {",
        "      var w = new MyNs.Widget();",
        "      return w;",
        "    }",
        "  }",
        "}",
      ].join("\n"),
      mustInclude: ["Widget"],
      mustExclude: ["MyNs"],
    },
    {
      name: "multi-segment using + qualified static call",
      symbol: "ParseItem",
      signature: "public object ParseItem(string raw)",
      code: "public object ParseItem(string raw) {\n  var o = MyApp.Models.Order.Parse(raw);\n  return o;\n}",
      fullText: [
        "using MyApp.Models;",
        "",
        "namespace Demo {",
        "  public class Service {",
        "    public object ParseItem(string raw) {",
        "      var o = MyApp.Models.Order.Parse(raw);",
        "      return o;",
        "    }",
        "  }",
        "}",
      ].join("\n"),
      mustInclude: ["Order"],
      mustExclude: ["MyApp", "Models"],
    },
  ];

  for (const row of cases) {
    await t.test(row.name, () => {
      const got = minePackTypeCandidates({
        languageId: "csharp",
        symbol: row.symbol,
        signature: row.signature,
        docComment: "",
        code: row.code,
        fullText: row.fullText,
      });
      assert.ok(Array.isArray(got), `${row.name}: expected array result`);
      for (const expected of row.mustInclude) {
        assert.ok(
          got.includes(expected),
          `${row.name}: expected to mine "${expected}", got [${got.join(", ")}]`
        );
      }
      for (const forbidden of row.mustExclude) {
        assert.ok(
          !got.includes(forbidden),
          `${row.name}: must NOT leak "${forbidden}", got [${got.join(", ")}]`
        );
      }
    });
  }
});
