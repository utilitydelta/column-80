// Frame-free adversarial review tests for Phase 2 (T1-4 body type mining
// precision in repairTypes.ts & packCore.ts across all 5 languages).
// Actor: v1-p2-l1-adv
//
// Passing controls verify behaviors that hold today (including ReDoS bounds).
// Red tests ([F1]-[F9]) assert the contractually correct output to prove real
// defects with executed evidence. Never edits src/.
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p2-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v98-p2-adv",
  `export { spanTypesInPlay, csTypesFromQualifiedUsage } from "../src/core/repairTypes";
export { minePackTypeCandidates } from "../src/cli/packCore";\n`,
);
const { spanTypesInPlay, csTypesFromQualifiedUsage, minePackTypeCandidates } = mod;
test.after(cleanup);

// --- Passing Controls ---

test("CONTROL [Rust]: multiline enum struct variant, mod_a::MyStruct, Self::Room, Outer::Inner::Room", () => {
  assert.deepEqual(
    spanTypesInPlay({ languageId: "rust", code: "fn f() { let y = BugKind::\n  Room { x: 1 }; }" }),
    ["BugKind"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "rust", code: "fn f() { let y = BugKind::/*c*/Room { x: 1 }; }" }),
    ["BugKind"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "rust", code: "fn f() { let y = mod_a::MyStruct { x: 1 }; }" }),
    ["MyStruct"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "rust", code: "fn f() { let y = crate::mod_a::MyStruct { x: 1 }; }" }),
    ["MyStruct"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "rust", code: "fn f() { let y = BugKind::Room { list: OpenList::Sealed }; }" }),
    ["BugKind", "OpenList"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "rust", code: "fn f() { let y = Self::Room { x: 1 }; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "rust", code: "fn f() { let y = Outer::Inner::Room { x: 1 }; }" }),
    ["Inner"],
  );
});

test("CONTROL [Go]: composite literals, brace headers, lowercase chains, comparisons, colons, single call arg", () => {
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { m := map[string]Cursor{} }" }),
    ["Cursor"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { s := []Cursor{} }" }),
    ["Cursor"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { s := struct{}{} }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { c := atlas.Cursor{} }" }),
    ["Cursor"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { var x = pkg.Type{} }" }),
    ["Type"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { if a == B{} {} }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: 'func f() { req.Header.Get("X") }' }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { pkg.Type.Method() }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { switch m { case ModeFast: return } }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { process(DefaultCfg) }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { if n < MaxBatchSize {} }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { c := Config{Timeout: DefaultTimeout} }" }),
    ["Config"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { s := buf[0:MaxLen] }" }),
    [],
  );
});

test("CONTROL [C#]: new MyNs.Widget<int>(), initializer, lowercase chains, ternaries, named args", () => {
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var w = new MyNs.Widget<int>(); }" }),
    ["Widget"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var w = new MyNs.Widget { A = 1 }; }" }),
    ["Widget"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { this.Service.Run(); }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { base.Service.Run(); }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var x = a.b.C.D; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var n = order?.Customer?.Name; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var x = flag ? First : Second; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { Run(mode: FastMode); }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var c = (Cursor)obj; }" }),
    ["Cursor"],
  );
});

test("CONTROL [TS/JS & Python]: lowercase chains, single call args, annotations, ctors", () => {
  assert.deepEqual(
    spanTypesInPlay({ languageId: "typescript", code: "function f() { return this?.Config?.Mode; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "typescript", code: "function f() { return new Ns.Widget<Foo>(); }" }),
    ["Widget", "Foo"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "typescript", code: "function f() { wrap(Config); }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f(self):\n    return self.config.Mode.VALUE" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f():\n    return a.b.Foo.bar()" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f(cls):\n    return cls.Config.Mode" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f():\n    cursor: Cursor | None = g()" }),
    ["Cursor"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f():\n    cursor = Cursor()" }),
    ["Cursor"],
  );
});

test("CONTROL [ReDoS]: pathological chains and Rust lookbehind stay under 200ms", () => {
  const cases = [
    () => spanTypesInPlay({ languageId: "rust", code: `fn f() { ${"A".repeat(20000)}   B {}` }),
    () => spanTypesInPlay({ languageId: "rust", code: `fn f() { ${"A::".repeat(5000)}B {}` }),
    () =>
      spanTypesInPlay({
        languageId: "rust",
        code: `fn f() { ${`A${" ".repeat(20)}::${" ".repeat(20)}`.repeat(500)}B {}`,
      }),
    () => spanTypesInPlay({ languageId: "csharp", code: `void F() { a.${"B.".repeat(5000)}C; }` }),
    () => spanTypesInPlay({ languageId: "csharp", code: `void F() { new ${"A.".repeat(5000)}B(); }` }),
    () => spanTypesInPlay({ languageId: "csharp", code: `void F() { ${"A.".repeat(5000)}B x = 1; }` }),
  ];
  for (const run of cases) {
    const t0 = performance.now();
    run();
    assert.ok(performance.now() - t0 < 200);
  }
});

// --- Proven Red Findings ---

test("[F1] isLowercaseRootMemberChain stops at ?., !., [], and () across C#, TS, Go, Python", () => {
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var n = order?.Customer.Name; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var n = order!.Customer.Name; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var n = order.Items[0].Customer.Name; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var n = GetOrder().Customer.Name; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "typescript", code: "function f() { return this?.Config.Mode; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "typescript", code: "function f() { return this!.Config.Mode; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "typescript", code: "function f() { return obj.items[0].Config.Mode; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "typescript", code: "function f() { return getObj().Config.Mode; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: 'func f() { items[0].Header.Get("X") }' }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: 'func f() { req.Clone().Header.Get("X") }' }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f():\n    return items[0].Config.Mode" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f():\n    return get_cfg().Section.Name" }),
    [],
  );
});

test("[F2] C# new global::MyNs.Widget() leaks MyNs and misses Widget in repairTypes & packCore", () => {
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var w = new global::MyNs.Widget(); }" }),
    ["Widget"],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "csharp", code: "void F() { var w = new global::MyNs.Widget<int>(); }" }),
    ["Widget"],
  );
  assert.deepEqual(
    minePackTypeCandidates({
      languageId: "csharp",
      symbol: "F",
      signature: "void F()",
      docComment: "",
      code: "void F() { var w = new global::MyNs.Widget(); }",
      fullText: "using MyNs;\nclass C { void F() { var w = new global::MyNs.Widget(); } }",
    }),
    ["Widget"],
  );
});

test("[F3] Rust turbofish enum struct variants leak variant names", () => {
  assert.deepEqual(
    spanTypesInPlay({
      languageId: "rust",
      code: "fn f(x: BugKind<u32>) { let y = BugKind::<u32>::Room { x: 1 }; }",
    }),
    ["BugKind"],
  );
  assert.deepEqual(
    spanTypesInPlay({
      languageId: "rust",
      code: "fn f() { let y = crate::BugKind::<u32>::Room { x: 1 }; }",
    }),
    ["BugKind"],
  );
  assert.deepEqual(
    spanTypesInPlay({
      languageId: "rust",
      code: "fn f() { let y = mod_a::MyEnum::<T>::Variant { a: 1 }; }",
    }),
    ["MyEnum"],
  );
  assert.deepEqual(
    spanTypesInPlay({
      languageId: "rust",
      code: "fn f() { let y = BugKind::<u32>::\n  Room { x: 1 }; }",
    }),
    ["BugKind"],
  );
});

test("[F4] csQualifierIsLocal treats return/new/await/throw as type names shadowing namespace MyNs", () => {
  assert.deepEqual(
    csTypesFromQualifiedUsage(
      "void F()",
      undefined,
      "void F() {\n  return MyNs.Widget.Create();\n}",
      "using MyNs;",
    ),
    ["Widget"],
  );
  assert.deepEqual(
    csTypesFromQualifiedUsage(
      "void F()",
      undefined,
      "void F() {\n  new MyNs.Widget();\n}",
      "using MyNs;",
    ),
    ["Widget"],
  );
  const packRet = minePackTypeCandidates({
    languageId: "csharp",
    symbol: "F",
    signature: "object F()",
    docComment: "",
    code: "object F() {\n  return MyNs.Widget;\n}",
    fullText: "using MyNs;\nclass C { object F() {\n  return MyNs.Widget;\n} }",
  });
  assert.ok(packRet.includes("Widget"), `expected Widget in ${JSON.stringify(packRet)}`);
  const packThrow = minePackTypeCandidates({
    languageId: "csharp",
    symbol: "F",
    signature: "void F()",
    docComment: "",
    code: "void F() {\n  throw MyNs.CustomEx;\n}",
    fullText: "using MyNs;\nclass C { void F() {\n  throw MyNs.CustomEx;\n} }",
  });
  assert.ok(packThrow.includes("CustomEx"), `expected CustomEx in ${JSON.stringify(packThrow)}`);
});

test("[F5a] GENERIC_COMMA_RULE dropped in Go/Python and C_DECL_RULE dropped outside C#", () => {
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { process(ctx, DefaultCfg) }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { return nil, ErrNotFound }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "go", code: "func f() { m := ModeFast\ncount = 0 }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f():\n    foo(x, Sentinel)" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "python", code: "def f():\n    x = Sentinel\n    y = 1" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "typescript", code: "function f() { const m = ModeFast\ncount = 0; }" }),
    [],
  );
  assert.deepEqual(
    spanTypesInPlay({ languageId: "rust", code: "fn f() { let x = DefaultMode\ny = 1; }" }),
    [],
  );
});

test.todo("[F5b deferred P2-D2] TS GENERIC_COMMA_RULE call args wrap(x, Config) without breaking Map<K, V>");
test.todo("[F6 deferred P2-D3] C# parent using intermediate namespace & qualified cast (MyNs.Widget)obj");
test.todo("[F7 deferred P2-D4] Go uppercase import alias Atlas.Cursor{} & unformatted if a == ModeFast{}");
test.todo("[F8 deferred P2-D5] C# 5+ segment new path beyond {0,4} bound");
test.todo("[F9 deferred P2-D6] TS/JS lowercase namespace construction new ns.Widget()");
