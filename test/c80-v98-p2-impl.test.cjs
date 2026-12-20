// White-box tests for body type mining precision (repairTypes.ts) and C#
// qualified usage wiring in packCore.ts.
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v98-p2-impl",
  `export { spanTypesInPlay, csTypesFromQualifiedUsage } from "../src/core/repairTypes";
export { minePackTypeCandidates } from "../src/cli/packCore";\n`,
);
const { spanTypesInPlay, csTypesFromQualifiedUsage, minePackTypeCandidates } = mod;
test.after(cleanup);

test("lowercase-root member chains drop intermediate PascalCase segments while keeping PascalCase roots", () => {
  const cases = [
    {
      name: "C# 4-hop lowercase root chain a.B.C.D",
      languageId: "csharp",
      code: "void F() { var v = a.B.C.D; }",
      expected: [],
    },
    {
      name: "C# 4-hop property chain order.Billing.Address.Zip",
      languageId: "csharp",
      code: "void F() { var z = order.Billing.Address.Zip; }",
      expected: [],
    },
    {
      name: "C# multiline lowercase root chain",
      languageId: "csharp",
      code: "void F() {\n  var n = order\n    .Customer.Name;\n}",
      expected: [],
    },
    {
      name: "C# this.Config.Mode",
      languageId: "csharp",
      code: "void F() { var m = this.Config.Mode; }",
      expected: [],
    },
    {
      name: "Go req.Header.Get",
      languageId: "go",
      code: 'func f() { _ = req.Header.Get("X") }',
      expected: [],
    },
    {
      name: "Go cfg.Server.Host",
      languageId: "go",
      code: "func f() { _ = cfg.Server.Host }",
      expected: [],
    },
    {
      name: "Go s.Table.Size()",
      languageId: "go",
      code: "func f() { _ = s.Table.Size() }",
      expected: [],
    },
    {
      name: "TS this.Config.Mode",
      languageId: "typescript",
      code: "function f() { return this.Config.Mode; }",
      expected: [],
    },
    {
      name: "Python self.Config.Mode",
      languageId: "python",
      code: "def f(self):\n    return self.Config.Mode",
      expected: [],
    },
    {
      name: "positive: C# PascalCase-rooted 4-hop chain keeps leaf qualifier",
      languageId: "csharp",
      code: "void F() { var v = Outer.Inner.Leaf.Value; }",
      expected: ["Leaf"],
    },
    {
      name: "positive: C# LodBand.Regional and Cursor.Mode",
      languageId: "csharp",
      code: "void F() { var a = LodBand.Regional; var b = Cursor.Mode; }",
      expected: ["LodBand", "Cursor"],
    },
    {
      name: "positive: C# MyNs.MyType.Create()",
      languageId: "csharp",
      code: "void F() { var x = MyNs.MyType.Create(); }",
      expected: ["MyType"],
    },
    {
      name: "positive: Rust mod_a::MyType::new() preserves :: path",
      languageId: "rust",
      code: "fn f() { let _ = mod_a::MyType::new(); }",
      expected: ["MyType"],
    },
  ];
  for (const row of cases) {
    assert.deepEqual(
      spanTypesInPlay({ languageId: row.languageId, code: row.code }),
      row.expected,
      row.name,
    );
  }
});

test("new A.B.Widget() captures trailing type segment and drops namespace prefixes unless spelled bare", () => {
  const cases = [
    {
      name: "bare new Cursor()",
      code: "void F() { var c = new Cursor(); }",
      expected: ["Cursor"],
    },
    {
      name: "single-prefix new Atlas.Cursor()",
      code: "void F() { var c = new Atlas.Cursor(); }",
      expected: ["Cursor"],
    },
    {
      name: "multi-prefix new A.B.Widget()",
      code: "void F() { var w = new A.B.Widget(); }",
      expected: ["Widget"],
    },
    {
      name: "generic qualified new MyNs.Box<Item>()",
      code: "void F() { var b = new MyNs.Box<Item>(); }",
      expected: ["Box", "Item"],
    },
    {
      name: "object initializer new Atlas.Cursor { Field = 1 }",
      code: "void F() { var c = new Atlas.Cursor { Field = 1 }; }",
      expected: ["Cursor"],
    },
    {
      name: "outer segment spelled bare elsewhere stays in play (first-seen order)",
      code: "void F() { var a = new Atlas.Cursor(); var b = new Atlas(); }",
      expected: ["Atlas", "Cursor"],
    },
  ];
  for (const row of cases) {
    assert.deepEqual(
      spanTypesInPlay({ languageId: "csharp", code: row.code }),
      row.expected,
      row.name,
    );
  }
});

test("Go composite literals mine types with/without pointers and slices while ignoring block headers and non-Go syntax", () => {
  const cases = [
    {
      name: "bare composite literal",
      code: "func f() { _ = Cursor{} }",
      expected: ["Cursor"],
    },
    {
      name: "package-qualified composite literal",
      code: "func f() { _ = atlas.Cursor{} }",
      expected: ["Cursor"],
    },
    {
      name: "address-of package-qualified composite literal with field",
      code: "func f() { _ = &atlas.Cursor{Field: 1} }",
      expected: ["Cursor"],
    },
    {
      name: "slice of package-qualified composite literals",
      code: "func f() { _ = []atlas.Cursor{{}} }",
      expected: ["Cursor"],
    },
    {
      name: "block headers produce no candidates",
      code: [
        "func f() {",
        "  if cfg.Enabled {",
        "    if err == sql.ErrNoRows {",
        "      switch req.Method {",
        "      default:",
        "      }",
        "    }",
        "  }",
        "  for _, x := range cache.Entries {",
        "    if mode == ModeFast {",
        "      _ = x",
        "    }",
        "  }",
        "}",
      ].join("\n"),
      expected: [],
    },
    {
      name: "non-Go <, :, and (Type) positions produce no candidates",
      code: [
        "func f() {",
        "  if n < MaxBatchSize {",
        "    _ = Config{Timeout: DefaultTimeout}",
        "    _ = buf[0:MaxLen]",
        "    process(DefaultCfg)",
        "  }",
        "}",
      ].join("\n"),
      expected: ["Config"],
    },
  ];
  for (const row of cases) {
    assert.deepEqual(
      spanTypesInPlay({ languageId: "go", code: row.code }),
      row.expected,
      row.name,
    );
  }
});

test("Rust brace rule rejects enum struct variants and keeps struct literals including lowercase/mixed module paths", () => {
  const cases = [
    {
      name: "crate::m::MyStruct {",
      code: "fn f() { let _ = crate::m::MyStruct { x: 1 }; }",
      expected: ["MyStruct"],
    },
    {
      name: "mod_a::MyStruct {",
      code: "fn f() { let _ = mod_a::MyStruct { x: 1 }; }",
      expected: ["MyStruct"],
    },
    {
      name: "mod_A::MyStruct { does not misfire on underscore-joined uppercase",
      code: "fn f() { let _ = mod_A::MyStruct { x: 1 }; }",
      expected: ["MyStruct"],
    },
    {
      name: "bare MyStruct {",
      code: "fn f() { let _ = MyStruct { x: 1 }; }",
      expected: ["MyStruct"],
    },
    {
      name: "BugKind::Room { keeps BugKind only",
      code: "fn f() { let _ = BugKind::Room { list: OpenList::Sealed }; }",
      expected: ["BugKind", "OpenList"],
    },
    {
      name: "BugKind :: Room { with whitespace around ::",
      code: "fn f() { let _ = BugKind :: Room { x: 1 }; }",
      expected: ["BugKind"],
    },
    {
      name: "Self::Room { mines nothing",
      code: "fn f() { let _ = Self::Room { x: 1 }; }",
      expected: [],
    },
    {
      name: "Outer::Inner::Room { keeps Inner qualifier only",
      code: "fn f() { let _ = Outer::Inner::Room { x: 1 }; }",
      expected: ["Inner"],
    },
    {
      name: "Rust rejects (Type) call args",
      code: "fn f() { foo(Sentinel); }",
      expected: [],
    },
  ];
  for (const row of cases) {
    assert.deepEqual(
      spanTypesInPlay({ languageId: "rust", code: row.code }),
      row.expected,
      row.name,
    );
  }
});

test("language cast/annotation rules match per-language syntax and preserve C# G6", () => {
  const cases = [
    {
      name: "TS rejects (Type) call args",
      languageId: "typescript",
      code: "function f() { wrap(Config); fn(DefaultOpts); }",
      expected: [],
    },
    {
      name: "JS rejects (Type) call args",
      languageId: "javascript",
      code: "function f() { wrap(Config); fn(DefaultOpts); }",
      expected: [],
    },
    {
      name: "Python rejects < and (Type) call args",
      languageId: "python",
      code: "def f(retries):\n    if retries < DefaultRetries:\n        foo(Sentinel)",
      expected: [],
    },
    {
      name: "C# rejects ternary and named-argument colons",
      languageId: "csharp",
      code: "void F() { var x = flag ? First : Second; Run(mode: FastMode); }",
      expected: [],
    },
    {
      name: "C# preserves casts (Cursor)obj and (Cursor)(x)",
      languageId: "csharp",
      code: "void F() { var a = (Cursor)obj; var b = (Cursor)(x); }",
      expected: ["Cursor"],
    },
    {
      name: "C# preserves frozen blind-v55-p11 G6 shape Log(Alpha)",
      languageId: "csharp",
      code: "void F() { Log(Alpha); }",
      expected: ["Alpha"],
    },
  ];
  for (const row of cases) {
    assert.deepEqual(
      spanTypesInPlay({ languageId: row.languageId, code: row.code }),
      row.expected,
      row.name,
    );
  }
});

test("minePackTypeCandidates wires csTypesFromQualifiedUsage for C# without leaking namespace prefixes", () => {
  const cases = [
    {
      name: "single-segment using with qualified constructor",
      fullText: "using MyNs;\nclass App { void Run() { var w = new MyNs.Widget(); } }",
      symbol: "Run",
      signature: "void Run()",
      docComment: "",
      code: "void Run() {\n  var w = new MyNs.Widget();\n}",
      expected: ["Widget"],
    },
    {
      name: "multi-segment using with qualified static call",
      fullText: "using MyApp.Models;\nclass App { void Run() { var x = MyApp.Models.Order.Parse(raw); } }",
      symbol: "Run",
      signature: "void Run()",
      docComment: "",
      code: "void Run() {\n  var x = MyApp.Models.Order.Parse(raw);\n}",
      expected: ["Order"],
    },
    {
      name: "multi-segment using with qualified constructor",
      fullText: "using MyNs.Inner;\nclass App { void Run() { var w = new MyNs.Inner.Widget(); } }",
      symbol: "Run",
      signature: "void Run()",
      docComment: "",
      code: "void Run() {\n  var w = new MyNs.Inner.Widget();\n}",
      expected: ["Widget"],
    },
    {
      name: "qualified usage preserves first-seen deduped order and filters std types",
      fullText: "using MyApp.Models;\nclass App { void Run(Cursor c) { var x = MyApp.Models.Order.Parse(raw); var d = MyApp.Models.String.Empty; } }",
      symbol: "Run",
      signature: "void Run(Cursor c)",
      docComment: "",
      code: "void Run(Cursor c) {\n  var x = MyApp.Models.Order.Parse(raw);\n  var d = MyApp.Models.String.Empty;\n}",
      expected: ["Cursor", "Order"],
    },
    {
      name: "qualified reference only in doc comment is picked up by csTypesFromQualifiedUsage",
      fullText: "using MyApp.Models;\nclass App { void Run() {} }",
      symbol: "Run",
      signature: "void Run()",
      docComment: "/// Converts into MyApp.Models.Invoice.",
      code: "void Run() {}",
      expected: ["Invoice"],
    },
    {
      name: "shadowed namespace root does not mine Widget via csTypesFromQualifiedUsage",
      fullText: "using MyNs;\nclass App { void Run() { var MyNs = new Other(); var x = MyNs.Widget; } }",
      symbol: "Run",
      signature: "void Run()",
      docComment: "",
      code: "void Run() { var MyNs = new Other(); var x = MyNs.Widget; }",
      // spanTypesInPlay sees `MyNs.` with no fullText/scope info; csTypesFromQualifiedUsage refuses `Widget`.
      expected: ["Other", "MyNs"],
    },
  ];

  for (const row of cases) {
    const actual = minePackTypeCandidates({
      languageId: "csharp",
      symbol: row.symbol,
      signature: row.signature,
      docComment: row.docComment,
      code: row.code,
      fullText: row.fullText,
    });
    assert.deepEqual(actual, row.expected, row.name);
  }

  // Confirm the shadowed case specifically comes from csTypesFromQualifiedUsage refusing it.
  assert.deepEqual(
    csTypesFromQualifiedUsage(
      "void Run()",
      undefined,
      "void Run() { var MyNs = new Other(); var x = MyNs.Widget; }",
      "using MyNs;\n",
    ),
    [],
  );
});

test("[F1] isLowercaseRootMemberChain handles ?., !., [...], and (...) receivers in linear time", () => {
  const cases = [
    {
      name: "C# optional chain prefix order?.Customer.Name",
      languageId: "csharp",
      code: "void F() { var n = order?.Customer.Name; }",
      expected: [],
    },
    {
      name: "C# null-forgiving prefix order!.Customer.Name",
      languageId: "csharp",
      code: "void F() { var n = order!.Customer.Name; }",
      expected: [],
    },
    {
      name: "C# indexer chain order.Items[0].Customer.Name",
      languageId: "csharp",
      code: "void F() { var n = order.Items[0].Customer.Name; }",
      expected: [],
    },
    {
      name: "C# nested indexer matrix[a[0]][j].Cell.Value",
      languageId: "csharp",
      code: "void F() { var v = matrix[a[0]][j].Cell.Value; }",
      expected: [],
    },
    {
      name: "C# call receiver GetOrder().Customer.Name",
      languageId: "csharp",
      code: "void F() { var n = GetOrder().Customer.Name; }",
      expected: [],
    },
    {
      name: "C# combined call + indexer + ?. + !. receiver",
      languageId: "csharp",
      code: "void F() { var n = GetOrder()[0]?.Customer!.Name; }",
      expected: [],
    },
    {
      name: "Go req.Clone().Header.Get",
      languageId: "go",
      code: 'func f() { _ = req.Clone().Header.Get("X") }',
      expected: [],
    },
    {
      name: "Go items[0].Header.Get",
      languageId: "go",
      code: 'func f() { _ = items[0].Header.Get("X") }',
      expected: [],
    },
    {
      name: "TS this?.Config.Mode and this!.Config.Mode",
      languageId: "typescript",
      code: "function f() { return this?.Config.Mode ?? this!.Other.Mode; }",
      expected: [],
    },
    {
      name: "TS getObj().Config.Mode and obj.items[0].Config.Mode",
      languageId: "typescript",
      code: "function f() { return getObj().Config.Mode ?? obj.items[0].Other.Mode; }",
      expected: [],
    },
    {
      name: "Python get_cfg().Section.Name and items[0].Config.Mode",
      languageId: "python",
      code: "def f():\n    return get_cfg().Section.Name or items[0].Config.Mode",
      expected: [],
    },
    {
      name: "positive: C# PascalCase root after comparison stays intact",
      languageId: "csharp",
      code: "void F() { if (a == Outer.Inner.Leaf.Value) {} }",
      expected: ["Leaf"],
    },
    {
      name: "positive: C# attribute bracket does not interfere with PascalCase qualifier",
      languageId: "csharp",
      code: "void F() { var a = [0]; LodBand.Regional.ToString(); }",
      expected: ["Regional"],
    },
    {
      name: "failure path: unbalanced closing paren/bracket never throws",
      languageId: "csharp",
      code: "void F() { ).Foo.Bar; ].Baz.Qux; }",
      expected: ["Foo", "Baz"],
    },
  ];
  for (const row of cases) {
    assert.deepEqual(
      spanTypesInPlay({ languageId: row.languageId, code: row.code }),
      row.expected,
      row.name,
    );
  }
  const t0 = performance.now();
  spanTypesInPlay({ languageId: "csharp", code: `void F() { a${"[0]".repeat(5000)}.${"B.".repeat(2000)}C; }` });
  assert.ok(performance.now() - t0 < 200);
});

test("[F2] C# new global::MyNs.Widget() and generic variant yield Widget without leaking MyNs", () => {
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var w = new global::MyNs.Widget(); }" }),
    ["Widget"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var w = new global::MyNs.Widget<int>(); }" }),
    ["Widget"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var w = new global::MyNs.Sub.Widget<Item>(); }" }),
    ["Widget", "Item"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var w = new global::Widget(); }" }),
    ["Widget"],
  );
  assert.deepEqual(
    csTypesFromQualifiedUsage(
      "void F()",
      undefined,
      "void F() { var w = new global::MyNs.Widget(); }",
      "using MyNs;\n",
    ),
    ["Widget"],
  );
  assert.deepEqual(
    minePackTypeCandidates({
      languageId: "csharp",
      symbol: "F",
      signature: "void F()",
      docComment: "",
      code: "void F() { var w = new global::MyNs.Widget<int>(); }",
      fullText: "using MyNs;\nclass C { void F() { var w = new global::MyNs.Widget<int>(); } }",
    }),
    ["Widget"],
  );
});

test("[F3] Rust isRustEnumVariantPath rejects turbofish enum struct variants while keeping struct literals", () => {
  const cases = [
    {
      name: "BugKind::<u32>::Room {",
      code: "fn f() { let y = BugKind::<u32>::Room { x: 1 }; }",
      expected: ["BugKind"],
    },
    {
      name: "crate::BugKind::<u32>::Room {",
      code: "fn f() { let y = crate::BugKind::<u32>::Room { x: 1 }; }",
      expected: ["BugKind"],
    },
    {
      name: "mod_a::MyEnum::<T>::Variant {",
      code: "fn f() { let y = mod_a::MyEnum::<T>::Variant { a: 1 }; }",
      expected: ["MyEnum"],
    },
    {
      name: "multiline BugKind::<u32>::\\n  Room {",
      code: "fn f() { let y = BugKind::<u32>::\n  Room { x: 1 }; }",
      expected: ["BugKind"],
    },
    {
      name: "nested generic BugKind::<Vec<u32>>::Room {",
      code: "fn f() { let y = BugKind::<Vec<u32>>::Room { x: 1 }; }",
      expected: ["BugKind"],
    },
    {
      name: "positive: bare MyStruct { x: 1 }",
      code: "fn f() { let y = MyStruct { x: 1 }; }",
      expected: ["MyStruct"],
    },
    {
      name: "positive: mod_a::MyStruct { x: 1 }",
      code: "fn f() { let y = mod_a::MyStruct { x: 1 }; }",
      expected: ["MyStruct"],
    },
    {
      name: "positive: crate::mod_a::MyStruct { x: 1 }",
      code: "fn f() { let y = crate::mod_a::MyStruct { x: 1 }; }",
      expected: ["MyStruct"],
    },
    {
      name: "positive: mod_A::MyStruct { x: 1 }",
      code: "fn f() { let y = mod_A::MyStruct { x: 1 }; }",
      expected: ["MyStruct"],
    },
  ];
  for (const row of cases) {
    assert.deepEqual(
      spanTypesInPlay({ languageId: "rust", code: row.code }),
      row.expected,
      row.name,
    );
  }
  const t0 = performance.now();
  spanTypesInPlay({
    languageId: "rust",
    code: `fn f() { let y = BugKind::<${"Vec<".repeat(200)}u32${">".repeat(200)}>::Room { x: 1 }; }`,
  });
  assert.ok(performance.now() - t0 < 200);
});

test("[F4] csQualifierIsLocal ignores C# keywords while still shadowing var and real Type locals", () => {
  const nonShadowingKeywords = [
    "return", "new", "await", "throw", "yield", "case", "else",
    "in", "is", "as", "if", "while", "for", "foreach", "using",
    "lock", "switch", "out", "ref", "typeof", "nameof",
  ];
  for (const kw of nonShadowingKeywords) {
    assert.deepEqual(
      csTypesFromQualifiedUsage(
        "void F()",
        undefined,
        `void F() {\n  ${kw} MyNs.Widget;\n}`,
        "using MyNs;",
      ),
      ["Widget"],
      `keyword ${kw} must not shadow MyNs`,
    );
  }
  // Shadowing still works for `var` and real type declarations, even after a keyword usage.
  assert.deepEqual(
    csTypesFromQualifiedUsage(
      "void F()",
      undefined,
      "void F() {\n  var MyNs = new Other();\n  return MyNs.Widget;\n}",
      "using MyNs;",
    ),
    [],
  );
  assert.deepEqual(
    csTypesFromQualifiedUsage(
      "void F()",
      undefined,
      "void F() {\n  return MyNs.Widget;\n  OtherType MyNs = null;\n}",
      "using MyNs;",
    ),
    [],
  );
});

test("[F5a] per-language rule tables drop GENERIC_COMMA_RULE in Go/Py and C_DECL_RULE outside C#", () => {
  const cases = [
    {
      name: "Go drops call-arg comma and multiline assign",
      languageId: "go",
      code: "func f() { process(ctx, DefaultCfg); m := ModeFast\ncount = 0; return nil, ErrNotFound }",
      expected: [],
    },
    {
      name: "Go keeps GO_DECL_RULE and GO_BRACE_LITERAL_RULE",
      languageId: "go",
      code: "func f() { var c Cursor; _ = Config{} }",
      expected: ["Cursor", "Config"],
    },
    {
      name: "Python drops call-arg comma and multiline assign",
      languageId: "python",
      code: "def f():\n    foo(x, Sentinel)\n    x = ModeFast\n    y = 1",
      expected: [],
    },
    {
      name: "Python keeps annotations and binding ctors",
      languageId: "python",
      code: "def f():\n    c: Cursor | None = None\n    s = Sink()",
      expected: ["Cursor", "Sink"],
    },
    {
      name: "TS drops multiline C_DECL_RULE while keeping GENERIC_COMMA_RULE",
      languageId: "typescript",
      code: "function f() { const m = ModeFast\ncount = 0; return new Box<Alpha, Beta>(); }",
      expected: ["Box", "Alpha", "Beta"],
    },
    {
      name: "Rust drops multiline C_DECL_RULE while keeping GENERIC_COMMA_RULE",
      languageId: "rust",
      code: "fn f() { let x = DefaultMode\ny = 1; let r: Result<Alpha, Beta> = todo!(); }",
      expected: ["Alpha", "Beta"],
    },
    {
      name: "C# keeps both GENERIC_COMMA_RULE and C_DECL_RULE",
      languageId: "csharp",
      code: "void F() { Dictionary<string, Foo> d = null; Widget w = Get(); }",
      expected: ["Foo", "Widget"],
    },
  ];
  for (const row of cases) {
    assert.deepEqual(
      spanTypesInPlay({ languageId: row.languageId, code: row.code }),
      row.expected,
      row.name,
    );
  }
});
