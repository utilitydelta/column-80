"use strict";

// White-box unit tests for Session 4G (`c80` v0.7.1) Phase 1:
//   - Section 1B: `findAttachedLeadingTriviaStart`, `computeSymbolBodySpan`,
//                 and `extractAttachedDocSummary` (col-0 closing multi-line
//                 attributes/decorators & internal blank lines without sibling leaks).
//   - Section 2A: Container-specificity narrowing, Rust `trait`-first preference
//                 over same-file `impl Trait for Type`, and distinct qualified
//                 candidate labels in `resolveCallableTarget` & `resolveAnySymbolTarget`.
//   - Section 2B: `parseRustTraitImplMemberSpec`, `classifyTargetInput`, and
//                 4-tier `<Trait> for <Type>::<member>` / `impl <Trait> for <Type>::<member>`
//                 resolution (including module scoping, lifetimes, and body impl-block compat).
//   - Section 3A: `enclosingRustTraitImpl` metadata & `rust-trait-impl-dispatch:`
//                 epistemic honesty in `callersWithExtractor` & `refsWithExtractor`.
//   - Section 3B: `checkRustFileCargoMembership` (Layer A) and `verifyRustLinked`
//                 (Layer B) `rust-detached-file:` honesty in `callersWithExtractor` & `refsWithExtractor`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v93-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v93-p1-impl",
  [
    "export {",
    "  normalizeRustTypeExpr,",
    "  parseRustImplSpec,",
    "  parseRustTraitImplMemberSpec,",
    "  classifyTargetInput,",
    "  resolveCallableTarget,",
    "  resolveAnySymbolTarget,",
    '} from "../src/cli/addressing";',
    "export {",
    "  findAttachedLeadingTriviaStart,",
    "  computeSymbolBodySpan,",
    '} from "../src/cli/bodyCore";',
    'export { extractAttachedDocSummary } from "../src/cli/outlineCore";',
    'export { callersWithExtractor } from "../src/cli/callersCore";',
    'export { refsWithExtractor } from "../src/cli/refsCore";',
    'export { checkRustFileCargoMembership } from "../src/cli/rustFeatures";',
  ].join("\n"),
);

test.after(() => {
  cleanup();
});

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function makeRange(startLine, startChar, endLine, endChar) {
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function makeDocSym(name, kind, startLine, endLine, selLine, selChar, children) {
  return {
    name,
    kind,
    range: makeRange(startLine, 0, endLine, 1),
    selectionRange: makeRange(selLine, selChar, selLine, selChar + Math.max(1, name.length)),
    ...(children !== undefined ? { children } : {}),
  };
}

// ===========================================================================
// 1. Section 1B: findAttachedLeadingTriviaStart (P3c-F2 & P3c-F3)
// ===========================================================================

test("findAttachedLeadingTriviaStart preserves docs/attributes across col-0 closes and internal blank lines without leaking", () => {
  const cases = [
    {
      name: "TS indented method with col-0 closing template decorator",
      languageId: "typescript",
      lines: [
        "class Box {",
        "  /** Doc for tmpl */",
        "  @Dec(`first",
        "second`) tmpl() {}",
        "  next() {}",
        "}",
      ],
      head0: 3,
      wantStart0: 1,
      wantDoc: "Doc for tmpl",
      wantNoDocStartLine: 3, // 1-based line 3 (`  @Dec(...)`)
      siblingHead0: 4,
      wantSiblingStart0: 4,
    },
    {
      name: "Rust indented fn with #[doc] closing at col 0 on head0",
      languageId: "rust",
      lines: [
        "mod m {",
        "    /// Indented fn doc",
        '    #[doc = "line1',
        'line2"] pub fn run() {}',
        "    pub fn after() {}",
        "}",
      ],
      head0: 3,
      wantStart0: 1,
      wantDoc: "Indented fn doc",
      wantNoDocStartLine: 3,
      siblingHead0: 4,
      wantSiblingStart0: 4,
    },
    {
      name: "Rust top-level #[doc] with internal blank line closing on head0",
      languageId: "rust",
      lines: [
        "/// Stray comment above blank line",
        "",
        "/// Real doc before blank-line attr",
        '#[doc = "para 1',
        "",
        'para 2"] pub fn blank_attr() {}',
      ],
      head0: 5,
      wantStart0: 2,
      wantDoc: "Real doc before blank-line attr",
      wantNoDocStartLine: 4,
    },
    {
      name: "C# raw string attribute with internal blank line followed by sibling attribute at same indent",
      languageId: "csharp",
      lines: [
        "class Service {",
        "    /// <summary>Doc RawBlank</summary>",
        '    [Description("""',
        "    para 1",
        "",
        "    para 2",
        '    """)]',
        "    [Obsolete]",
        "    public void RawBlank() {}",
        "}",
      ],
      head0: 8,
      wantStart0: 1,
      wantDoc: "Doc RawBlank",
      wantNoDocStartLine: 3,
    },
    {
      name: "Rust external blank line blocks comment attachment",
      languageId: "rust",
      lines: [
        "/// Section banner",
        "",
        "pub fn bare_fn() {}",
      ],
      head0: 2,
      wantStart0: 2,
      wantDoc: undefined,
      wantNoDocStartLine: 3,
    },
    {
      name: "Python never falls back across external blank line",
      languageId: "python",
      lines: [
        "# Section comment",
        "",
        "def py_fn():",
        "    return 1",
      ],
      head0: 2,
      wantStart0: 2,
      wantDoc: undefined,
      wantNoDocStartLine: 3,
    },
  ];

  for (const row of cases) {
    const gotStart0 = mod.findAttachedLeadingTriviaStart(
      row.lines,
      row.head0,
      row.languageId,
      row.languageId !== "python",
    );
    assert.strictEqual(gotStart0, row.wantStart0, `${row.name}: start0 mismatch`);

    const gotDoc = mod.extractAttachedDocSummary(row.lines, row.head0, row.head0, row.languageId);
    assert.strictEqual(gotDoc, row.wantDoc, `${row.name}: extractAttachedDocSummary mismatch`);

    const spanWithDoc = mod.computeSymbolBodySpan(row.lines, {
      symbol: "sym",
      defLine: row.head0 + 1,
      rangeStartLine: row.head0 + 1,
      rangeEndLine: row.head0 + 1,
      isCallable: true,
      languageId: row.languageId,
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(spanWithDoc.startLine, row.wantStart0 + 1, `${row.name}: body with doc startLine mismatch`);

    const spanNoDoc = mod.computeSymbolBodySpan(row.lines, {
      symbol: "sym",
      defLine: row.head0 + 1,
      rangeStartLine: row.head0 + 1,
      rangeEndLine: row.head0 + 1,
      isCallable: true,
      languageId: row.languageId,
      noDoc: true,
      maxLines: 0,
    });
    assert.strictEqual(spanNoDoc.startLine, row.wantNoDocStartLine, `${row.name}: body --no-doc startLine mismatch`);

    if (row.siblingHead0 !== undefined) {
      const sibStart0 = mod.findAttachedLeadingTriviaStart(row.lines, row.siblingHead0, row.languageId, true);
      assert.strictEqual(sibStart0, row.wantSiblingStart0, `${row.name}: sibling must not steal trivia`);
      const sibDoc = mod.extractAttachedDocSummary(row.lines, row.siblingHead0, row.siblingHead0, row.languageId);
      assert.strictEqual(sibDoc, undefined, `${row.name}: sibling doc must stay undefined`);
    }
  }
});

// ===========================================================================
// 2. Section 2B: parseRustTraitImplMemberSpec & classifyTargetInput
// ===========================================================================

test("parseRustTraitImplMemberSpec parses valid trait-impl member forms and rejects non-member / pure-impl specs", () => {
  const validRows = [
    {
      raw: "SeamSubject for Probe::start",
      want: {
        memberName: "start",
        hasImplKeyword: false,
        moduleContainers: [],
        traitPath: "SeamSubject",
        traitTail: "SeamSubject",
        targetPath: "Probe",
        targetTail: "Probe",
      },
    },
    {
      raw: "impl SeamSubject for Probe::start",
      want: {
        memberName: "start",
        hasImplKeyword: true,
        moduleContainers: [],
        traitPath: "SeamSubject",
        traitTail: "SeamSubject",
        targetPath: "Probe",
        targetTail: "Probe",
      },
    },
    {
      raw: "impl<'a> SeamSubject for Probe<'a>::start",
      want: {
        memberName: "start",
        hasImplKeyword: true,
        moduleContainers: [],
        traitPath: "SeamSubject",
        traitTail: "SeamSubject",
        targetPath: "Probe",
        targetTail: "Probe",
      },
    },
    {
      raw: "impl<T: Clone> SeamSubject for Probe<T>::start",
      want: {
        memberName: "start",
        hasImplKeyword: true,
        moduleContainers: [],
        traitPath: "SeamSubject",
        traitTail: "SeamSubject",
        targetPath: "Probe",
        targetTail: "Probe",
      },
    },
    {
      raw: "SeamSubject for Probe<'_>::start",
      want: {
        memberName: "start",
        hasImplKeyword: false,
        moduleContainers: [],
        traitPath: "SeamSubject",
        traitTail: "SeamSubject",
        targetPath: "Probe",
        targetTail: "Probe",
      },
    },
    {
      raw: "fmt::Display for Item::fmt",
      want: {
        memberName: "fmt",
        hasImplKeyword: false,
        moduleContainers: [],
        traitPath: "fmt::Display",
        traitTail: "Display",
        targetPath: "Item",
        targetTail: "Item",
      },
    },
    {
      raw: "mod_a::SeamSubject for Probe::start",
      want: {
        memberName: "start",
        hasImplKeyword: false,
        moduleContainers: [],
        traitPath: "mod_a::SeamSubject",
        traitTail: "SeamSubject",
        targetPath: "Probe",
        targetTail: "Probe",
      },
    },
    {
      raw: "mod_a::impl SeamSubject for Probe::start",
      want: {
        memberName: "start",
        hasImplKeyword: true,
        moduleContainers: ["mod_a"],
        traitPath: "SeamSubject",
        traitTail: "SeamSubject",
        targetPath: "Probe",
        targetTail: "Probe",
      },
    },
    {
      raw: "impl Trait for Box<std::string::String>::run",
      want: {
        memberName: "run",
        hasImplKeyword: true,
        moduleContainers: [],
        traitPath: "Trait",
        traitTail: "Trait",
        targetPath: "Box",
        targetTail: "Box",
      },
    },
    {
      raw: "fmt::Display for sub::Err::fmt",
      want: {
        memberName: "fmt",
        hasImplKeyword: false,
        moduleContainers: [],
        traitPath: "fmt::Display",
        traitTail: "Display",
        targetPath: "sub::Err",
        targetTail: "Err",
      },
    },
  ];

  for (const row of validRows) {
    const parsed = mod.parseRustTraitImplMemberSpec(row.raw);
    assert.ok(parsed !== undefined, `valid row '${row.raw}' must parse`);
    assert.strictEqual(parsed.memberName, row.want.memberName, `${row.raw}: memberName`);
    assert.strictEqual(parsed.implSpec.isTraitImpl, true, `${row.raw}: isTraitImpl`);
    assert.strictEqual(parsed.implSpec.hasImplKeyword, row.want.hasImplKeyword, `${row.raw}: hasImplKeyword`);
    assert.deepStrictEqual(parsed.implSpec.moduleContainers, row.want.moduleContainers, `${row.raw}: moduleContainers`);
    assert.strictEqual(parsed.implSpec.traitPath, row.want.traitPath, `${row.raw}: traitPath`);
    assert.strictEqual(parsed.implSpec.traitTail, row.want.traitTail, `${row.raw}: traitTail`);
    assert.strictEqual(parsed.implSpec.targetPath, row.want.targetPath, `${row.raw}: targetPath`);
    assert.strictEqual(parsed.implSpec.targetTail, row.want.targetTail, `${row.raw}: targetTail`);

    const classified = mod.classifyTargetInput(row.raw, () => false);
    assert.deepStrictEqual(
      classified,
      { kind: "bare-symbol", symbolSpec: row.raw },
      `classifyTargetInput('${row.raw}') must classify as bare-symbol`,
    );
  }

  const invalidRows = [
    "",
    "impl Probe",
    "SeamSubject for Probe",
    "impl SeamSubject for Probe",
    "impl Trait for Box<std::string::String>",
    "SeamSubject for Probe::",
    "SeamSubject for Probe::123bad",
    "impl Trait for Probe where T: Bar::Baz",
    "src/lib.rs::SeamSubject for Probe::start",
    "Probe::start",
    "impl Probe::start",
  ];

  for (const raw of invalidRows) {
    assert.strictEqual(
      mod.parseRustTraitImplMemberSpec(raw),
      undefined,
      `invalid/pure-impl row '${raw}' must return undefined`,
    );
  }
});

// ===========================================================================
// 3. Section 2A & 2B: resolveCallableTarget & resolveAnySymbolTarget
// ===========================================================================

test("Rust Trait::method prefers trait declaration over same-file impls and refuses ambiguous dual impls with distinct copy-pasteable labels", async () => {
  const dir = makeTempDir("c80v93-impl-s2-");
  try {
    const sameFileRs = path.join(dir, "same_file.rs");
    const dualImplRs = path.join(dir, "dual_impl.rs");
    const singleImplRs = path.join(dir, "single_impl.rs");
    const multiTraitRs = path.join(dir, "multi_trait.rs");

    writeFiles(dir, {
      "same_file.rs": [
        "pub trait S3Downloader {",
        "    fn list_objects(&self);",
        "}",
        "pub struct Sidecar;",
        "impl S3Downloader for Sidecar {",
        "    fn list_objects(&self) {}",
        "}",
        "pub struct Stub;",
        "impl S3Downloader for Stub {",
        "    fn list_objects(&self) {}",
        "}",
      ].join("\n"),
      "dual_impl.rs": [
        "pub struct ImplA;",
        "impl S3Downloader for ImplA {",
        "    fn list_objects(&self) {}",
        "}",
        "pub struct ImplB;",
        "impl S3Downloader for ImplB {",
        "    fn list_objects(&self) {}",
        "}",
      ].join("\n"),
      "single_impl.rs": [
        "pub struct OnlyImpl;",
        "impl S3Downloader for OnlyImpl {",
        "    fn list_objects(&self) {}",
        "}",
      ].join("\n"),
      "multi_trait.rs": [
        "pub struct Probe<'a>(&'a str);",
        "impl<'a> SeamSubject for Probe<'a> {",
        "    fn start(&self) { fn local_helper() {} }",
        "}",
        "impl<'a> OtherTrait for Probe<'a> {",
        "    fn start(&self) {}",
        "}",
        "impl fmt::Display for sub::Err {",
        "    fn fmt(&self) {}",
        "}",
        "mod mod_a {",
        "    impl SeamSubject for Probe {",
        "        fn start(&self) {}",
        "    }",
        "}",
        "mod mod_b {",
        "    impl SeamSubject for Probe {",
        "        fn start(&self) {}",
        "    }",
        "}",
      ].join("\n"),
    });

    const symbolsByUri = new Map([
      [
        pathToFileURL(sameFileRs).href,
        [
          makeDocSym("S3Downloader", 11, 0, 2, 0, 10, [makeDocSym("list_objects", 6, 1, 1, 1, 7)]),
          makeDocSym("Sidecar", 23, 3, 3, 3, 11),
          makeDocSym("impl S3Downloader for Sidecar", 19, 4, 6, 4, 0, [makeDocSym("list_objects", 6, 5, 5, 5, 7)]),
          makeDocSym("Stub", 23, 7, 7, 7, 11),
          makeDocSym("impl S3Downloader for Stub", 19, 8, 10, 8, 0, [makeDocSym("list_objects", 6, 9, 9, 9, 7)]),
        ],
      ],
      [
        pathToFileURL(dualImplRs).href,
        [
          makeDocSym("ImplA", 23, 0, 0, 0, 11),
          makeDocSym("impl S3Downloader for ImplA", 19, 1, 3, 1, 0, [makeDocSym("list_objects", 6, 2, 2, 2, 7)]),
          makeDocSym("ImplB", 23, 4, 4, 4, 11),
          makeDocSym("impl S3Downloader for ImplB", 19, 5, 7, 5, 0, [makeDocSym("list_objects", 6, 6, 6, 6, 7)]),
        ],
      ],
      [
        pathToFileURL(singleImplRs).href,
        [
          makeDocSym("OnlyImpl", 23, 0, 0, 0, 11),
          makeDocSym("impl S3Downloader for OnlyImpl", 19, 1, 3, 1, 0, [makeDocSym("list_objects", 6, 2, 2, 2, 7)]),
        ],
      ],
      [
        pathToFileURL(multiTraitRs).href,
        [
          makeDocSym("Probe", 23, 0, 0, 0, 11),
          makeDocSym("impl SeamSubject for Probe<'a>", 19, 1, 3, 1, 0, [
            makeDocSym("start", 6, 2, 2, 2, 7, [makeDocSym("local_helper", 12, 2, 2, 2, 25)]),
          ]),
          makeDocSym("impl OtherTrait for Probe<'a>", 19, 4, 6, 4, 0, [makeDocSym("start", 6, 5, 5, 5, 7)]),
          makeDocSym("impl fmt::Display for sub::Err", 19, 7, 9, 7, 0, [makeDocSym("fmt", 6, 8, 8, 8, 7)]),
          makeDocSym("mod_a", 2, 10, 14, 10, 4, [
            makeDocSym("impl SeamSubject for Probe", 19, 11, 13, 11, 4, [makeDocSym("start", 6, 12, 12, 12, 11)]),
          ]),
          makeDocSym("mod_b", 2, 15, 19, 15, 4, [
            makeDocSym("impl SeamSubject for Probe", 19, 16, 18, 16, 4, [makeDocSym("start", 6, 17, 17, 17, 11)]),
          ]),
        ],
      ],
    ]);

    const ex = {
      documentSymbols: async (uri) => symbolsByUri.get(uri) ?? [],
    };

    // 2A: Same-file trait wins uniquely in BOTH resolveCallableTarget and resolveAnySymbolTarget.
    for (const [label, res] of [
      ["callable", await mod.resolveCallableTarget(ex, sameFileRs, { kind: "symbol", symbolSpec: "S3Downloader::list_objects" }, "lsp", "rust")],
      ["any", await mod.resolveAnySymbolTarget(ex, sameFileRs, { kind: "symbol", symbolSpec: "S3Downloader::list_objects" }, "lsp", "rust")],
    ]) {
      assert.strictEqual(res.status, "ok", `${label}: trait declaration must win uniquely`);
      assert.strictEqual(res.target.defLine, 2, `${label}: must point to trait method line 2`);
      assert.strictEqual(res.target.enclosingRustTraitImpl, undefined, `${label}: trait method is not a trait-impl`);
    }

    // 2A: Single impl without same-file trait resolves cleanly with enclosingRustTraitImpl.traitInSameFile === false.
    const singleCallable = await mod.resolveCallableTarget(
      ex,
      singleImplRs,
      { kind: "symbol", symbolSpec: "S3Downloader::list_objects" },
      "lsp",
      "rust",
    );
    assert.strictEqual(singleCallable.status, "ok");
    assert.strictEqual(singleCallable.target.defLine, 3);
    assert.deepStrictEqual(singleCallable.target.enclosingRustTraitImpl, {
      traitPath: "S3Downloader",
      traitTail: "S3Downloader",
      targetType: "OnlyImpl",
      traitInSameFile: false,
    });

    // 2A: Dual impl without same-file trait refuses ambiguous with distinct, round-trippable labels.
    for (const [label, res] of [
      ["callable", await mod.resolveCallableTarget(ex, dualImplRs, { kind: "symbol", symbolSpec: "S3Downloader::list_objects" }, "lsp", "rust")],
      ["any", await mod.resolveAnySymbolTarget(ex, dualImplRs, { kind: "symbol", symbolSpec: "S3Downloader::list_objects" }, "lsp", "rust", { includeQualifiedLabels: true })],
    ]) {
      assert.strictEqual(res.status, "ambiguous", `${label}: dual impl must stay ambiguous`);
      const labels = res.candidates.map((c) => c.label);
      assert.strictEqual(labels.length, 2, `${label}: expected 2 candidates`);
      assert.ok(labels.every((l) => typeof l === "string" && l.length > 0), `${label}: non-empty labels`);
      assert.notStrictEqual(labels[0], labels[1], `${label}: candidate labels must be distinct`);
      // Every emitted label must round-trip uniquely!
      for (let i = 0; i < labels.length; i++) {
        const rt =
          label === "callable"
            ? await mod.resolveCallableTarget(ex, dualImplRs, { kind: "symbol", symbolSpec: labels[i] }, "lsp", "rust")
            : await mod.resolveAnySymbolTarget(ex, dualImplRs, { kind: "symbol", symbolSpec: labels[i] }, "lsp", "rust");
        assert.strictEqual(rt.status, "ok", `${label}: label '${labels[i]}' must round-trip uniquely`);
        assert.strictEqual(rt.target.defLine, res.candidates[i].line, `${label}: label '${labels[i]}' line mismatch`);
      }
    }

    // 2B: Multi-trait on same type + lifetimes + qualified trait + module-scoped + body impl-block compat.
    const specRows = [
      { spec: "SeamSubject for Probe::start", wantLine: 3, wantTrait: "SeamSubject" },
      { spec: "impl SeamSubject for Probe<'a>::start", wantLine: 3, wantTrait: "SeamSubject" },
      { spec: "OtherTrait for Probe::start", wantLine: 6, wantTrait: "OtherTrait" },
      { spec: "fmt::Display for sub::Err::fmt", wantLine: 9, wantTrait: "fmt::Display" },
      { spec: "mod_a::SeamSubject for Probe::start", wantLine: 13, wantTrait: "SeamSubject" },
      { spec: "mod_b::impl SeamSubject for Probe::start", wantLine: 18, wantTrait: "SeamSubject" },
    ];
    for (const row of specRows) {
      const cRes = await mod.resolveCallableTarget(ex, multiTraitRs, { kind: "symbol", symbolSpec: row.spec }, "lsp", "rust");
      assert.strictEqual(cRes.status, "ok", `callable '${row.spec}' must resolve`);
      assert.strictEqual(cRes.target.defLine, row.wantLine, `callable '${row.spec}' line`);
      assert.strictEqual(cRes.target.enclosingRustTraitImpl?.traitPath, row.wantTrait, `callable '${row.spec}' traitPath`);

      const aRes = await mod.resolveAnySymbolTarget(ex, multiTraitRs, { kind: "symbol", symbolSpec: row.spec }, "lsp", "rust", {
        allowRustImplBlocks: false,
      });
      assert.strictEqual(aRes.status, "ok", `any '${row.spec}' must resolve`);
      assert.strictEqual(aRes.target.defLine, row.wantLine, `any '${row.spec}' line`);
      assert.strictEqual(aRes.target.enclosingRustTraitImpl?.traitPath, row.wantTrait, `any '${row.spec}' traitPath`);
    }

    // Body compat: `fmt::Display for sub::Err` resolves the actual impl block when allowRustImplBlocks !== false.
    const implBlockRes = await mod.resolveAnySymbolTarget(
      ex,
      multiTraitRs,
      { kind: "symbol", symbolSpec: "fmt::Display for sub::Err" },
      "lsp",
      "rust",
    );
    assert.strictEqual(implBlockRes.status, "ok");
    assert.strictEqual(implBlockRes.target.kind, "impl");
    assert.strictEqual(implBlockRes.target.defLine, 8);

    // Local fn nested inside trait-impl method must NOT match Trait for Type::local_helper nor get enclosingRustTraitImpl.
    const nestedMiss = await mod.resolveCallableTarget(
      ex,
      multiTraitRs,
      { kind: "symbol", symbolSpec: "SeamSubject for Probe::local_helper" },
      "lsp",
      "rust",
    );
    assert.strictEqual(nestedMiss.status, "not-found");
    const nestedDirect = await mod.resolveCallableTarget(
      ex,
      multiTraitRs,
      { kind: "symbol", symbolSpec: "local_helper" },
      "lsp",
      "rust",
    );
    assert.strictEqual(nestedDirect.status, "ok");
    assert.strictEqual(nestedDirect.target.enclosingRustTraitImpl, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 4. Section 3B Layer A: checkRustFileCargoMembership
// ===========================================================================

test("checkRustFileCargoMembership accurately classifies workspace members, excludes, path deps, single packages, and detached files", () => {
  const dir = makeTempDir("c80v93-impl-cargo-");
  try {
    // Layout 1: no Cargo.toml
    const noCargoDir = path.join(dir, "no-cargo");
    writeFiles(noCargoDir, { "standalone.rs": "pub fn alone() {}\n" });

    // Layout 2: virtual workspace + member + exclude + non-member + path dep
    const wsDir = path.join(dir, "virtual-ws");
    writeFiles(wsDir, {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crates/*"]',
        'exclude = ["crates/excluded"]',
        "",
        "[workspace.dependencies]",
        'ws_dep = { path = "../shared_ws_dep" }',
      ].join("\n"),
      "crates/alpha/Cargo.toml": [
        "[package]",
        'name = "alpha"',
        'version = "0.1.0"',
        "[dependencies.member_dep]",
        'path = "../../../shared_member_dep"',
      ].join("\n"),
      "crates/alpha/src/lib.rs": "pub fn a() {}\n",
      "crates/excluded/Cargo.toml": '[package]\nname = "excluded"\nversion = "0.1.0"\n',
      "crates/excluded/src/lib.rs": "pub fn ex() {}\n",
      "harness/sim/Cargo.toml": '[package]\nname = "sim"\nversion = "0.1.0"\n',
      "harness/sim/src/probe.rs": "pub fn detached() {}\n",
      "extra/loose.rs": "pub fn loose() {}\n",
    });
    writeFiles(path.join(dir, "shared_ws_dep"), {
      "Cargo.toml": '[package]\nname = "ws_dep"\nversion = "0.1.0"\n',
      "src/lib.rs": "pub fn d1() {}\n",
    });
    writeFiles(path.join(dir, "shared_member_dep"), {
      "Cargo.toml": '[package]\nname = "member_dep"\nversion = "0.1.0"\n',
      "src/lib.rs": "pub fn d2() {}\n",
    });

    // Layout 3: root [workspace] + [package]
    const hybridDir = path.join(dir, "hybrid-ws");
    writeFiles(hybridDir, {
      "Cargo.toml": [
        "[package]",
        'name = "root_pkg"',
        'version = "0.1.0"',
        "[workspace]",
        'members = ["sub"]',
      ].join("\n"),
      "src/lib.rs": "pub fn root_fn() {}\n",
      "sub/Cargo.toml": '[package]\nname = "sub"\nversion = "0.1.0"\n',
      "sub/src/lib.rs": "pub fn sub_fn() {}\n",
      "other/Cargo.toml": '[package]\nname = "other"\nversion = "0.1.0"\n',
      "other/src/lib.rs": "pub fn other_fn() {}\n",
    });

    // Layout 4: single [package] with nested unreferenced crate and referenced path dep
    const singleDir = path.join(dir, "single-pkg");
    writeFiles(singleDir, {
      "Cargo.toml": [
        "[package]",
        'name = "single"',
        'version = "0.1.0"',
        "[dependencies]",
        'nested_dep = { path = "nested_dep" }',
      ].join("\n"),
      "src/lib.rs": "pub fn main_fn() {}\n",
      "nested_dep/Cargo.toml": '[package]\nname = "nested_dep"\nversion = "0.1.0"\n',
      "nested_dep/src/lib.rs": "pub fn dep_fn() {}\n",
      "nested_unreferenced/Cargo.toml": '[package]\nname = "nested_unreferenced"\nversion = "0.1.0"\n',
      "nested_unreferenced/src/lib.rs": "pub fn rogue_fn() {}\n",
    });

    const rows = [
      { name: "no Cargo.toml", file: path.join(noCargoDir, "standalone.rs"), root: noCargoDir, wantAttached: false, reasonSubstr: "no Cargo.toml" },
      { name: "virtual ws member", file: path.join(wsDir, "crates/alpha/src/lib.rs"), root: wsDir, wantAttached: true },
      { name: "virtual ws excluded", file: path.join(wsDir, "crates/excluded/src/lib.rs"), root: wsDir, wantAttached: false },
      { name: "virtual ws non-member crate", file: path.join(wsDir, "harness/sim/src/probe.rs"), root: wsDir, wantAttached: false },
      { name: "virtual ws loose file without root [package]", file: path.join(wsDir, "extra/loose.rs"), root: wsDir, wantAttached: false },
      { name: "virtual ws [workspace.dependencies] path dep", file: path.join(dir, "shared_ws_dep/src/lib.rs"), root: wsDir, wantAttached: true },
      { name: "virtual ws member subtable path dep", file: path.join(dir, "shared_member_dep/src/lib.rs"), root: wsDir, wantAttached: true },
      { name: "hybrid root [package] file", file: path.join(hybridDir, "src/lib.rs"), root: hybridDir, wantAttached: true },
      { name: "hybrid member file", file: path.join(hybridDir, "sub/src/lib.rs"), root: hybridDir, wantAttached: true },
      { name: "hybrid non-member crate", file: path.join(hybridDir, "other/src/lib.rs"), root: hybridDir, wantAttached: false },
      { name: "single pkg own file", file: path.join(singleDir, "src/lib.rs"), root: singleDir, wantAttached: true },
      { name: "single pkg referenced path dep", file: path.join(singleDir, "nested_dep/src/lib.rs"), root: singleDir, wantAttached: true },
      { name: "single pkg unreferenced nested crate", file: path.join(singleDir, "nested_unreferenced/src/lib.rs"), root: singleDir, wantAttached: false },
      { name: "single pkg outside file", file: path.join(noCargoDir, "standalone.rs"), root: singleDir, wantAttached: false },
    ];

    for (const row of rows) {
      const got = mod.checkRustFileCargoMembership(row.file, row.root);
      assert.strictEqual(got.attached, row.wantAttached, `${row.name}: attached mismatch (got=${JSON.stringify(got)})`);
      if (!row.wantAttached) {
        assert.ok(typeof got.reason === "string" && got.reason.length > 0, `${row.name}: detached must provide reason`);
        if (row.reasonSubstr !== undefined) {
          assert.ok(got.reason.includes(row.reasonSubstr), `${row.name}: reason '${got.reason}' must contain '${row.reasonSubstr}'`);
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 5. Section 3A & 3B: Epistemic honesty in callersWithExtractor & refsWithExtractor
// ===========================================================================

test("callersWithExtractor and refsWithExtractor enforce trait-impl dispatch and detached/unlinked file honesty while preserving linked provenZero controls", async () => {
  const dir = makeTempDir("c80v93-impl-honesty-");
  try {
    writeFiles(dir, {
      "Cargo.toml": '[workspace]\nmembers = ["crates/core"]\n',
      "crates/core/Cargo.toml": '[package]\nname = "core"\nversion = "0.1.0"\n',
      "crates/core/src/same_file.rs": [
        "pub trait S3Downloader {",
        "    fn list_objects(&self);",
        "}",
        "pub struct Sidecar;",
        "impl S3Downloader for Sidecar {",
        "    fn list_objects(&self) {}",
        "}",
        "impl Sidecar {",
        "    pub fn unused_inherent(&self) {}",
        "}",
      ].join("\n"),
      "crates/core/src/cross_file.rs": [
        "pub struct RemoteSidecar;",
        "impl crate::traits::S3Downloader for RemoteSidecar {",
        "    fn list_objects(&self) {}",
        "}",
      ].join("\n"),
      "crates/core/src/orphan.rs": "pub fn orphan_fn() {}\n",
      "harness/probe.rs": "pub fn detached_fn() {}\n",
    });

    const sameFile = path.join(dir, "crates/core/src/same_file.rs");
    const crossFile = path.join(dir, "crates/core/src/cross_file.rs");
    const orphanFile = path.join(dir, "crates/core/src/orphan.rs");
    const detachedFile = path.join(dir, "harness/probe.rs");

    const syms = new Map([
      [
        pathToFileURL(sameFile).href,
        [
          makeDocSym("S3Downloader", 11, 0, 2, 0, 10, [makeDocSym("list_objects", 6, 1, 1, 1, 7)]),
          makeDocSym("Sidecar", 23, 3, 3, 3, 11),
          makeDocSym("impl S3Downloader for Sidecar", 19, 4, 6, 4, 0, [makeDocSym("list_objects", 6, 5, 5, 5, 7)]),
          makeDocSym("impl Sidecar", 19, 7, 9, 7, 0, [makeDocSym("unused_inherent", 6, 8, 8, 8, 11)]),
        ],
      ],
      [
        pathToFileURL(crossFile).href,
        [
          makeDocSym("RemoteSidecar", 23, 0, 0, 0, 11),
          makeDocSym("impl crate::traits::S3Downloader for RemoteSidecar", 19, 1, 3, 1, 0, [
            makeDocSym("list_objects", 6, 2, 2, 2, 7),
          ]),
        ],
      ],
      [pathToFileURL(orphanFile).href, [makeDocSym("orphan_fn", 12, 0, 0, 0, 7)]],
      [pathToFileURL(detachedFile).href, [makeDocSym("detached_fn", 12, 0, 0, 0, 7)]],
    ]);

    const linkedUris = new Set([pathToFileURL(sameFile).href, pathToFileURL(crossFile).href]);
    const makeExtractor = ({ emptyHierarchyForUnlinked = true, directCallerOnSameImpl = false } = {}) => ({
      documentSymbols: async (uri) => syms.get(uri) ?? [],
      supportsCallHierarchy: () => true,
      prepareCallHierarchy: async (cursor) => {
        if (emptyHierarchyForUnlinked && !linkedUris.has(cursor.uri)) {
          return [];
        }
        return [
          {
            name: "sym",
            kind: 6,
            uri: cursor.uri,
            range: makeRange(cursor.line, 0, cursor.line, 10),
            selectionRange: makeRange(cursor.line, cursor.character, cursor.line, cursor.character + 3),
          },
        ];
      },
      incomingCalls: async (item) => {
        if (directCallerOnSameImpl && item.uri === pathToFileURL(sameFile).href && item.selectionRange.start.line === 5) {
          return [
            {
              from: {
                name: "direct_caller",
                kind: 12,
                uri: pathToFileURL(sameFile).href,
                range: makeRange(8, 0, 8, 20),
                selectionRange: makeRange(8, 11, 8, 24),
              },
              fromRanges: [makeRange(8, 11, 8, 24)],
            },
          ];
        }
        return [];
      },
      references: async (cursor) => {
        if (directCallerOnSameImpl && cursor.uri === pathToFileURL(sameFile).href && cursor.line === 5) {
          return [{ uri: pathToFileURL(sameFile).href, line: 8, character: 11 }];
        }
        return [];
      },
      verifyRustLinked: async (cursor) => linkedUris.has(cursor.uri),
    });

    const ex = makeExtractor();

    // 3A same-file trait: impl method emits provenZero: false + rust-trait-impl-dispatch: advising <relPath>::S3Downloader::list_objects
    const sameCallers = await mod.callersWithExtractor(ex, {
      file: sameFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "Sidecar::list_objects" },
      usages: false,
      reach: false,
      maxCallers: 20,
    });
    assert.strictEqual(sameCallers.status, "ok");
    assert.strictEqual(sameCallers.result.provenZero, false);
    assert.ok(sameCallers.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"));
    assert.ok(sameCallers.result.unverifiedReason.includes("S3Downloader"));
    assert.ok(sameCallers.result.unverifiedReason.includes("c80 callers crates/core/src/same_file.rs::S3Downloader::list_objects"));

    const sameRefs = await mod.refsWithExtractor(ex, {
      file: sameFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "line", line: 6 },
    });
    assert.strictEqual(sameRefs.status, "ok");
    assert.strictEqual(sameRefs.result.provenZero, false);
    assert.ok(sameRefs.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"));
    assert.ok(sameRefs.result.unverifiedReason.includes("c80 refs crates/core/src/same_file.rs::S3Downloader::list_objects"));

    // 3A cross-file trait: advises bare `S3Downloader::list_objects --lang rs`
    const crossCallers = await mod.callersWithExtractor(ex, {
      file: crossFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "RemoteSidecar::list_objects" },
      usages: false,
      reach: false,
      maxCallers: 20,
    });
    assert.strictEqual(crossCallers.status, "ok");
    assert.strictEqual(crossCallers.result.provenZero, false);
    assert.ok(crossCallers.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"));
    assert.ok(crossCallers.result.unverifiedReason.includes("crate::traits::S3Downloader"));
    assert.ok(crossCallers.result.unverifiedReason.includes("c80 callers S3Downloader::list_objects --lang rs"));

    // 3A Controls: unused inherent method & unused trait method preserve provenZero: true
    for (const spec of ["Sidecar::unused_inherent", "S3Downloader::list_objects"]) {
      const cCtrl = await mod.callersWithExtractor(ex, {
        file: sameFile,
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: spec },
        usages: false,
        reach: false,
        maxCallers: 20,
      });
      assert.strictEqual(cCtrl.status, "ok", `${spec} callers ok`);
      assert.strictEqual(cCtrl.result.provenZero, true, `${spec} callers must preserve provenZero: true`);
      assert.strictEqual(cCtrl.result.unverifiedReason, undefined, `${spec} callers no unverifiedReason`);

      const rCtrl = await mod.refsWithExtractor(ex, {
        file: sameFile,
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: spec },
      });
      assert.strictEqual(rCtrl.status, "ok", `${spec} refs ok`);
      assert.strictEqual(rCtrl.result.provenZero, true, `${spec} refs must preserve provenZero: true`);
      assert.strictEqual(rCtrl.result.unverifiedReason, undefined, `${spec} refs no unverifiedReason`);
    }

    // 3A Control: directly-called trait-impl method emits non-zero callers/refs WITHOUT unverifiedReason
    const exDirect = makeExtractor({ directCallerOnSameImpl: true });
    const directCallers = await mod.callersWithExtractor(exDirect, {
      file: sameFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "Sidecar::list_objects" },
      usages: false,
      reach: false,
      maxCallers: 20,
    });
    assert.strictEqual(directCallers.status, "ok");
    assert.strictEqual(directCallers.result.callers.length, 1);
    assert.strictEqual(directCallers.result.provenZero, false);
    assert.strictEqual(directCallers.result.unverifiedReason, undefined);

    const directRefs = await mod.refsWithExtractor(exDirect, {
      file: sameFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "Sidecar::list_objects" },
    });
    assert.strictEqual(directRefs.status, "ok");
    assert.strictEqual(directRefs.result.totalWorkspaceRefs, 1);
    assert.strictEqual(directRefs.result.provenZero, false);
    assert.strictEqual(directRefs.result.unverifiedReason, undefined);

    // 3B Layer A (non-Cargo-member): emits rust-detached-file: in both callers and refs (preserving definitionWindow)
    const detCallers = await mod.callersWithExtractor(ex, {
      file: detachedFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "detached_fn" },
      usages: false,
      reach: false,
      maxCallers: 20,
    });
    assert.strictEqual(detCallers.status, "ok");
    assert.strictEqual(detCallers.result.provenZero, false);
    assert.ok(detCallers.result.unverifiedReason.startsWith("rust-detached-file:"));

    const detRefs = await mod.refsWithExtractor(ex, {
      file: detachedFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "detached_fn" },
    });
    assert.strictEqual(detRefs.status, "ok");
    assert.strictEqual(detRefs.result.provenZero, false);
    assert.ok(detRefs.result.unverifiedReason.startsWith("rust-detached-file:"));
    assert.ok(detRefs.result.definitionWindow !== undefined, "refs must preserve definitionWindow on detached files");

    // 3B Layer B (unlinked orphan.rs inside valid Cargo member): emits rust-detached-file: in both callers and refs
    for (const emptyHier of [true, false]) {
      const exOrphan = makeExtractor({ emptyHierarchyForUnlinked: emptyHier });
      const orphCallers = await mod.callersWithExtractor(exOrphan, {
        file: orphanFile,
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: "orphan_fn" },
        usages: false,
        reach: false,
        maxCallers: 20,
      });
      assert.strictEqual(orphCallers.status, "ok");
      assert.strictEqual(orphCallers.result.provenZero, false);
      assert.ok(
        orphCallers.result.unverifiedReason.startsWith("rust-detached-file:"),
        `orphan callers (emptyHier=${emptyHier}) must start with rust-detached-file:, got ${orphCallers.result.unverifiedReason}`,
      );
    }

    const orphRefs = await mod.refsWithExtractor(ex, {
      file: orphanFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "orphan_fn" },
    });
    assert.strictEqual(orphRefs.status, "ok");
    assert.strictEqual(orphRefs.result.provenZero, false);
    assert.ok(orphRefs.result.unverifiedReason.startsWith("rust-detached-file:"));
    assert.ok(orphRefs.result.definitionWindow !== undefined, "refs must preserve definitionWindow on unlinked files");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 6. Additional White-Box Regression Coverage (Sections 1B, 2A, 2B, 3A, 3B)
// ===========================================================================

test("container specificity preserves exactAlias before primaryMatches suffix, and body does not hijack Trait for Type::Type via Tier 4", async () => {
  const dir = makeTempDir("c80v93-impl-f2f3-");
  try {
    const f2File = path.join(dir, "f2.rs");
    const f3File = path.join(dir, "f3.rs");
    writeFiles(dir, {
      "f2.rs": [
        "pub struct Sidecar;",
        "impl S3Downloader for Sidecar {",
        "    fn list_objects(&self) -> usize { 1 }",
        "}",
        "pub mod nested {",
        "    pub struct S3Downloader;",
        "    impl S3Downloader {",
        "        pub fn list_objects(&self) -> usize { 2 }",
        "    }",
        "}",
      ].join("\n"),
      "f3.rs": [
        "pub trait Factory {",
        "    type Error;",
        "}",
        "pub struct Error;",
        "impl Factory for Error {",
        "    type Error = &'static str;",
        "}",
        "impl fmt::Display for outer::sub::Err {",
        "    fn fmt(&self) {}",
        "}",
      ].join("\n"),
    });

    const f2Syms = [
      makeDocSym("Sidecar", 23, 0, 0, 0, 11),
      makeDocSym("impl S3Downloader for Sidecar", 19, 1, 3, 1, 0, [makeDocSym("list_objects", 6, 2, 2, 2, 7)]),
      makeDocSym("nested", 2, 4, 9, 4, 8, [
        makeDocSym("S3Downloader", 23, 5, 5, 5, 15),
        makeDocSym("impl S3Downloader", 19, 6, 8, 6, 4, [makeDocSym("list_objects", 6, 7, 7, 7, 15)]),
      ]),
    ];
    const f3Syms = [
      makeDocSym("Factory", 11, 0, 2, 0, 10, [makeDocSym("Error", 26, 1, 1, 1, 9)]),
      makeDocSym("Error", 23, 3, 3, 3, 11),
      makeDocSym("impl Factory for Error", 19, 4, 6, 4, 0, [makeDocSym("Error", 26, 5, 5, 5, 9)]),
      makeDocSym("impl fmt::Display for outer::sub::Err", 19, 7, 9, 7, 0, [makeDocSym("fmt", 6, 8, 8, 8, 7)]),
    ];
    const map = new Map([
      [pathToFileURL(f2File).href, f2Syms],
      [pathToFileURL(f3File).href, f3Syms],
    ]);
    const ex = { documentSymbols: async (uri) => map.get(uri) ?? [] };

    // P1-F2: exactAlias at top-level beats nested primaryMatches suffix in both resolvers.
    const cF2 = await mod.resolveCallableTarget(ex, f2File, { kind: "symbol", symbolSpec: "S3Downloader::list_objects" }, "lsp", "rust");
    assert.strictEqual(cF2.status, "ok");
    assert.strictEqual(cF2.target.defLine, 3);
    const aF2 = await mod.resolveAnySymbolTarget(ex, f2File, { kind: "symbol", symbolSpec: "S3Downloader::list_objects" }, "lsp", "rust");
    assert.strictEqual(aF2.status, "ok");
    assert.strictEqual(aF2.target.defLine, 3);

    // P1-F3: body resolves associated `type Error` (not Tier-4 impl block), while Tier-4 impl without member falls back to impl block.
    const bodyAssoc = await mod.resolveAnySymbolTarget(ex, f3File, { kind: "symbol", symbolSpec: "Factory for Error::Error" }, "lsp", "rust");
    assert.strictEqual(bodyAssoc.status, "ok");
    assert.strictEqual(bodyAssoc.target.kind, "type");
    assert.strictEqual(bodyAssoc.target.defLine, 6);

    const bodyTier4Fallback = await mod.resolveAnySymbolTarget(
      ex,
      f3File,
      { kind: "symbol", symbolSpec: "fmt::Display for sub::Err" },
      "lsp",
      "rust",
    );
    assert.strictEqual(bodyTier4Fallback.status, "ok");
    assert.strictEqual(bodyTier4Fallback.target.kind, "impl");
    assert.strictEqual(bodyTier4Fallback.target.defLine, 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("same-file Rust trait detection respects module scopes, rejects external paths, and disambiguates duplicate nested trait names", async () => {
  const dir = makeTempDir("c80v93-impl-f5-");
  try {
    const file = path.join(dir, "scopes.rs");
    writeFiles(dir, {
      "scopes.rs": [
        "pub mod unrelated {",
        "    pub trait S3Downloader {",
        "        fn list(&self);",
        "    }",
        "}",
        "pub struct Sidecar;",
        "impl crate::real::S3Downloader for Sidecar {",
        "    fn list(&self) {}",
        "}",
        "impl ::ext::S3Downloader for Sidecar {",
        "    fn list(&self) {}",
        "}",
        "impl super::S3Downloader for Sidecar {",
        "    fn list(&self) {}",
        "}",
        "impl S3Downloader for Sidecar {",
        "    fn list(&self) {}",
        "}",
        "pub mod a {",
        "    pub trait Worker { fn run(&self); }",
        "    pub struct InA;",
        "    impl Worker for InA {",
        "        fn run(&self) {}",
        "    }",
        "}",
        "pub mod b {",
        "    pub trait Worker { fn run(&self); }",
        "}",
        "pub struct TopA;",
        "impl a::Worker for TopA {",
        "    fn run(&self) {}",
        "}",
        "pub mod outer {",
        "    pub trait Scoped {",
        "        fn go(&self);",
        "    }",
        "    pub mod inner {",
        "        pub struct Child;",
        "        impl super::Scoped for Child {",
        "            fn go(&self) {}",
        "        }",
        "        impl super::super::TopOnly for Child {",
        "            fn ping(&self) {}",
        "        }",
        "    }",
        "}",
        "pub trait TopOnly {",
        "    fn ping(&self);",
        "}",
        "impl TopOnly for TopA {",
        "    fn ping(&self) {}",
        "}",
        "pub mod single_mod {",
        "    pub trait OnlyNested {",
        "        fn act(&self);",
        "    }",
        "}",
        "impl single_mod::OnlyNested for TopA {",
        "    fn act(&self) {}",
        "}",
      ].join("\n"),
    });

    const docSyms = [
      makeDocSym("unrelated", 2, 0, 4, 0, 8, [
        makeDocSym("S3Downloader", 11, 1, 3, 1, 14, [makeDocSym("list", 6, 2, 2, 2, 11)]),
      ]),
      makeDocSym("Sidecar", 23, 5, 5, 5, 11),
      makeDocSym("impl crate::real::S3Downloader for Sidecar", 19, 6, 8, 6, 0, [makeDocSym("list", 6, 7, 7, 7, 7)]),
      makeDocSym("impl ::ext::S3Downloader for Sidecar", 19, 9, 11, 9, 0, [makeDocSym("list", 6, 10, 10, 10, 7)]),
      makeDocSym("impl super::S3Downloader for Sidecar", 19, 12, 14, 12, 0, [makeDocSym("list", 6, 13, 13, 13, 7)]),
      makeDocSym("impl S3Downloader for Sidecar", 19, 15, 17, 15, 0, [makeDocSym("list", 6, 16, 16, 16, 7)]),
      makeDocSym("a", 2, 18, 24, 18, 8, [
        makeDocSym("Worker", 11, 19, 19, 19, 14, [makeDocSym("run", 6, 19, 19, 19, 26)]),
        makeDocSym("InA", 23, 20, 20, 20, 15),
        makeDocSym("impl Worker for InA", 19, 21, 23, 21, 4, [makeDocSym("run", 6, 22, 22, 22, 11)]),
      ]),
      makeDocSym("b", 2, 25, 27, 25, 8, [
        makeDocSym("Worker", 11, 26, 26, 26, 14, [makeDocSym("run", 6, 26, 26, 26, 26)]),
      ]),
      makeDocSym("TopA", 23, 28, 28, 28, 11),
      makeDocSym("impl a::Worker for TopA", 19, 29, 31, 29, 0, [makeDocSym("run", 6, 30, 30, 30, 7)]),
      makeDocSym("outer", 2, 32, 45, 32, 8, [
        makeDocSym("Scoped", 11, 33, 35, 33, 14, [makeDocSym("go", 6, 34, 34, 34, 11)]),
        makeDocSym("inner", 2, 36, 44, 36, 12, [
          makeDocSym("Child", 23, 37, 37, 37, 19),
          makeDocSym("impl super::Scoped for Child", 19, 38, 40, 38, 8, [makeDocSym("go", 6, 39, 39, 39, 15)]),
          makeDocSym("impl super::super::TopOnly for Child", 19, 41, 43, 41, 8, [makeDocSym("ping", 6, 42, 42, 42, 15)]),
        ]),
      ]),
      makeDocSym("TopOnly", 11, 46, 48, 46, 10, [makeDocSym("ping", 6, 47, 47, 47, 7)]),
      makeDocSym("impl TopOnly for TopA", 19, 49, 51, 49, 0, [makeDocSym("ping", 6, 50, 50, 50, 7)]),
      makeDocSym("single_mod", 2, 52, 56, 52, 8, [
        makeDocSym("OnlyNested", 11, 53, 55, 53, 14, [makeDocSym("act", 6, 54, 54, 54, 11)]),
      ]),
      makeDocSym("impl single_mod::OnlyNested for TopA", 19, 57, 59, 57, 0, [makeDocSym("act", 6, 58, 58, 58, 7)]),
    ];
    const ex = { documentSymbols: async () => docSyms };

    const rows = [
      { spec: "crate::real::S3Downloader for Sidecar::list", wantSameFile: false, wantQueryPath: undefined },
      { spec: "::ext::S3Downloader for Sidecar::list", wantSameFile: false, wantQueryPath: undefined },
      { spec: "super::S3Downloader for Sidecar::list", wantSameFile: false, wantQueryPath: undefined },
      { spec: "S3Downloader for Sidecar::list", wantSameFile: false, wantQueryPath: undefined },
      { spec: "a::Worker for TopA::run", wantSameFile: true, wantQueryPath: "a::Worker" },
      { spec: "a::impl Worker for InA::run", wantSameFile: true, wantQueryPath: "a::Worker" },
      { spec: "outer::inner::impl super::Scoped for Child::go", wantSameFile: true, wantQueryPath: "outer::Scoped" },
      { spec: "outer::inner::impl super::super::TopOnly for Child::ping", wantSameFile: true, wantQueryPath: undefined },
      { spec: "TopOnly for TopA::ping", wantSameFile: true, wantQueryPath: undefined },
      { spec: "single_mod::OnlyNested for TopA::act", wantSameFile: true, wantQueryPath: "single_mod::OnlyNested" },
    ];

    for (const row of rows) {
      for (const [label, res] of [
        ["callable", await mod.resolveCallableTarget(ex, file, { kind: "symbol", symbolSpec: row.spec }, "lsp", "rust")],
        ["any", await mod.resolveAnySymbolTarget(ex, file, { kind: "symbol", symbolSpec: row.spec }, "lsp", "rust", { allowRustImplBlocks: false })],
      ]) {
        assert.strictEqual(res.status, "ok", `${label} '${row.spec}' must resolve`);
        assert.strictEqual(
          res.target.enclosingRustTraitImpl?.traitInSameFile,
          row.wantSameFile,
          `${label} '${row.spec}': traitInSameFile`,
        );
        assert.strictEqual(
          res.target.enclosingRustTraitImpl?.traitQueryPath,
          row.wantQueryPath,
          `${label} '${row.spec}': traitQueryPath`,
        );
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("trait-impl dispatch composes with inactive #[cfg]/--no-tests, unlinked files supersede both, and linked inactive-#[cfg]-gated targets keep their cfg guard", async () => {
  const dir = makeTempDir("c80v93-impl-f4f7-");
  try {
    writeFiles(dir, {
      "Cargo.toml": [
        "[package]",
        'name = "combo"',
        'version = "0.1.0"',
        'edition = "2021"',
        "[features]",
        "extra = []",
      ].join("\n"),
      "src/lib.rs": [
        "pub trait S3Downloader {",
        "    fn list(&self) -> usize;",
        "}",
        "pub struct Sidecar;",
        "impl S3Downloader for Sidecar {",
        "    fn list(&self) -> usize { 1 }",
        "}",
        '#[cfg(feature = "extra")]',
        "pub fn inactive_caller(s: &Sidecar) -> usize { s.list() + orphan_fn() }",
        '#[cfg(feature = "extra")]',
        "pub fn gated_target() -> usize { 9 }",
        "#[test]",
        "fn test_call(s: &Sidecar) { let _ = s.list(); }",
      ].join("\n"),
      "src/orphan.rs": [
        "pub fn orphan_fn() -> usize { 1 }",
        "pub trait LocalT {",
        "    fn run(&self);",
        "}",
        "pub struct LocalS;",
        "impl LocalT for LocalS {",
        "    fn run(&self) {}",
        "}",
      ].join("\n"),
    });

    const libFile = path.join(dir, "src/lib.rs");
    const orphanFile = path.join(dir, "src/orphan.rs");
    const libUri = pathToFileURL(libFile).href;
    const orphanUri = pathToFileURL(orphanFile).href;

    const syms = new Map([
      [
        libUri,
        [
          makeDocSym("S3Downloader", 11, 0, 2, 0, 10, [makeDocSym("list", 6, 1, 1, 1, 7)]),
          makeDocSym("Sidecar", 23, 3, 3, 3, 11),
          makeDocSym("impl S3Downloader for Sidecar", 19, 4, 6, 4, 0, [makeDocSym("list", 6, 5, 5, 5, 7)]),
          makeDocSym("gated_target", 12, 10, 10, 10, 7),
        ],
      ],
      [
        orphanUri,
        [
          makeDocSym("orphan_fn", 12, 0, 0, 0, 7),
          makeDocSym("LocalT", 11, 1, 3, 1, 10, [makeDocSym("run", 6, 2, 2, 2, 7)]),
          makeDocSym("LocalS", 23, 4, 4, 4, 11),
          makeDocSym("impl LocalT for LocalS", 19, 5, 7, 5, 0, [makeDocSym("run", 6, 6, 6, 6, 7)]),
        ],
      ],
    ]);

    const makeEx = ({ withTestSite = false } = {}) => ({
      documentSymbols: async (uri) => syms.get(uri) ?? [],
      supportsCallHierarchy: () => true,
      prepareCallHierarchy: async (cursor) => [
        {
          name: "sym",
          kind: 6,
          uri: cursor.uri,
          range: makeRange(cursor.line, 0, cursor.line, 20),
          selectionRange: makeRange(cursor.line, cursor.character, cursor.line, cursor.character + 3),
        },
      ],
      incomingCalls: async (item) => {
        if (withTestSite && item.uri === libUri && item.selectionRange.start.line === 5) {
          return [
            {
              from: {
                name: "test_call",
                kind: 12,
                uri: libUri,
                range: makeRange(12, 0, 12, 45),
                selectionRange: makeRange(12, 3, 12, 12),
              },
              fromRanges: [makeRange(12, 38, 12, 42)],
            },
          ];
        }
        return [];
      },
      references: async (cursor) => {
        if (withTestSite && cursor.uri === libUri && cursor.line === 5) {
          return [{ uri: libUri, line: 12, character: 38 }];
        }
        return [];
      },
      // Simulate real rust-analyzer: returns false for unlinked orphan.rs AND for inactive #[cfg]-gated target!
      verifyRustLinked: async (cursor) => cursor.uri === libUri && cursor.line !== 10,
    });

    // P1-F4: trait-impl + inactive #[cfg(feature)] composes both (including under tight refs --budget).
    const ex = makeEx();
    const cCombo = await mod.callersWithExtractor(ex, {
      file: libFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "S3Downloader for Sidecar::list" },
      usages: false,
      reach: false,
      maxCallers: 20,
    });
    assert.strictEqual(cCombo.status, "ok");
    assert.strictEqual(cCombo.result.provenZero, false);
    assert.ok(cCombo.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"));
    assert.ok(cCombo.result.unverifiedReason.includes("inactive #[cfg(feature)]"));

    for (const budget of [2000, 40]) {
      const rCombo = await mod.refsWithExtractor(ex, {
        file: libFile,
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: "S3Downloader for Sidecar::list" },
        budget,
      });
      assert.strictEqual(rCombo.status, "ok");
      assert.strictEqual(rCombo.result.provenZero, false);
      assert.ok(
        rCombo.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"),
        `refs budget=${budget} must keep rust-trait-impl-dispatch:, got: ${rCombo.result.unverifiedReason}`,
      );
      assert.ok(
        rCombo.result.unverifiedReason.includes("inactive #[cfg(feature)]"),
        `refs budget=${budget} must keep inactive #[cfg(feature)], got: ${rCombo.result.unverifiedReason}`,
      );
    }

    // P1-F4: trait-impl + --no-tests excluded test caller/ref composes both.
    const exTest = makeEx({ withTestSite: true });
    const cNoTest = await mod.callersWithExtractor(exTest, {
      file: libFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "S3Downloader for Sidecar::list" },
      noTests: true,
      usages: false,
      reach: false,
      maxCallers: 20,
    });
    assert.strictEqual(cNoTest.status, "ok");
    assert.strictEqual(cNoTest.result.provenZero, false);
    assert.ok(cNoTest.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"));
    assert.ok(cNoTest.result.unverifiedReason.includes("--no-tests"));

    const rNoTest = await mod.refsWithExtractor(exTest, {
      file: libFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "S3Downloader for Sidecar::list" },
      noTests: true,
    });
    assert.strictEqual(rNoTest.status, "ok");
    assert.strictEqual(rNoTest.result.provenZero, false);
    assert.ok(rNoTest.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"));
    assert.ok(rNoTest.result.unverifiedReason.includes("--no-tests"));

    // P1-F7: unlinked orphan_fn (despite inactive #[cfg] namesake) and unlinked trait-impl BOTH report rust-detached-file:.
    for (const spec of ["orphan_fn", "LocalT for LocalS::run"]) {
      const cOrph = await mod.callersWithExtractor(ex, {
        file: orphanFile,
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: spec },
        usages: false,
        reach: false,
        maxCallers: 20,
      });
      assert.strictEqual(cOrph.status, "ok");
      assert.strictEqual(cOrph.result.provenZero, false);
      assert.ok(
        cOrph.result.unverifiedReason.startsWith("rust-detached-file:"),
        `orphan callers '${spec}': got ${cOrph.result.unverifiedReason}`,
      );

      const rOrph = await mod.refsWithExtractor(ex, {
        file: orphanFile,
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: spec },
      });
      assert.strictEqual(rOrph.status, "ok");
      assert.strictEqual(rOrph.result.provenZero, false);
      assert.ok(
        rOrph.result.unverifiedReason.startsWith("rust-detached-file:"),
        `orphan refs '${spec}': got ${rOrph.result.unverifiedReason}`,
      );
    }

    // P1-F7 control: linked target gated by inactive #[cfg(feature = "extra")] keeps its cfg guard (NOT rust-detached-file:).
    const cGated = await mod.callersWithExtractor(ex, {
      file: libFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "gated_target" },
      usages: false,
      reach: false,
      maxCallers: 20,
    });
    assert.strictEqual(cGated.status, "ok");
    assert.strictEqual(cGated.result.provenZero, false);
    assert.ok(cGated.result.unverifiedReason.includes("inactive #[cfg("), `callers gated: ${cGated.result.unverifiedReason}`);
    assert.ok(!cGated.result.unverifiedReason.includes("rust-detached-file:"), `callers gated must not say detached`);

    const rGated = await mod.refsWithExtractor(ex, {
      file: libFile,
      languageId: "rust",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "gated_target" },
    });
    assert.strictEqual(rGated.status, "ok");
    assert.strictEqual(rGated.result.provenZero, false);
    assert.ok(rGated.result.unverifiedReason.includes("inactive #[cfg("), `refs gated: ${rGated.result.unverifiedReason}`);
    assert.ok(!rGated.result.unverifiedReason.includes("rust-detached-file:"), `refs gated must not say detached`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checkRustFileCargoMembership supports ** recursive globs, symlinked dirs with cycle guard, and ../ member segments", () => {
  const dir = makeTempDir("c80v93-impl-f6-");
  try {
    const ws = path.join(dir, "wrap", "ws");
    const sib = path.join(dir, "wrap", "sibling");
    const ext = path.join(dir, "ext_target");
    writeFiles(ws, {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crates/**", "links/*", "../sibling"]',
        'exclude = ["crates/ignored/**"]',
      ].join("\n"),
      "crates/a/b/Cargo.toml": '[package]\nname = "ab"\nversion = "0.1.0"\n',
      "crates/a/b/src/lib.rs": "pub fn ab() {}\n",
      "crates/ignored/sub/Cargo.toml": '[package]\nname = "ign"\nversion = "0.1.0"\n',
      "crates/ignored/sub/src/lib.rs": "pub fn ign() {}\n",
    });
    writeFiles(sib, {
      "Cargo.toml": '[package]\nname = "sib"\nversion = "0.1.0"\n',
      "src/lib.rs": "pub fn s() {}\n",
    });
    writeFiles(ext, {
      "Cargo.toml": '[package]\nname = "ext"\nversion = "0.1.0"\n',
      "src/lib.rs": "pub fn e() {}\n",
    });
    fs.mkdirSync(path.join(ws, "links"), { recursive: true });
    fs.symlinkSync(ext, path.join(ws, "links", "ext_link"), "dir");
    // Symlink cycle inside `crates/**` must terminate cleanly without hanging.
    fs.symlinkSync(path.join(ws, "crates"), path.join(ws, "crates", "a", "cycle_back"), "dir");

    assert.strictEqual(mod.checkRustFileCargoMembership(path.join(ws, "crates/a/b/src/lib.rs"), ws).attached, true);
    assert.strictEqual(mod.checkRustFileCargoMembership(path.join(ws, "crates/ignored/sub/src/lib.rs"), ws).attached, false);
    assert.strictEqual(mod.checkRustFileCargoMembership(path.join(ws, "links/ext_link/src/lib.rs"), ws).attached, true);
    assert.strictEqual(mod.checkRustFileCargoMembership(path.join(sib, "src/lib.rs"), ws).attached, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("findAttachedLeadingTriviaStart handles trailing comments on attr close, block comments with internal blank lines, and block comments closing on head0 without leaking", () => {
  const rows = [
    {
      name: "trailing line comment after multi-line #[cfg] close before #[inline]",
      languageId: "rust",
      lines: [
        "mod m {",
        "    /// Doc A",
        "    #[cfg(all(",
        "        unix,",
        "",
        '        not(target_os = "wasi")',
        "    ))] // guard",
        "    #[inline]",
        "    pub fn foo() -> i32 { 1 }",
        "}",
      ],
      head0: 8,
      wantStart0: 1,
    },
    {
      name: "block comment with internal blank line before #[inline]",
      languageId: "rust",
      lines: ["/**", "Para 1", "", "Para 2", "*/", "#[inline]", "pub fn bar() -> i32 { 2 }"],
      head0: 6,
      wantStart0: 0,
    },
    {
      name: "block comment closing on head0 for const without braces",
      languageId: "rust",
      lines: ["// External header", "", "/** Doc on head", "*/ pub const BAZ: i32 = 3;"],
      head0: 3,
      wantStart0: 2,
    },
    {
      name: "unclosed nested Rust block comment on head0 stays rejected",
      languageId: "rust",
      lines: ["/* outer /* inner", "*/ pub fn still_in_comment() {}"],
      head0: 1,
      wantStart0: 1,
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      mod.findAttachedLeadingTriviaStart(row.lines, row.head0, row.languageId, true),
      row.wantStart0,
      row.name,
    );
  }
});

// ===========================================================================
// 7. Edge-Case Regression Coverage (Rust Type Exprs, Cargo Globs, Trivia & --no-doc)
// ===========================================================================

test("normalizeRustTypeExpr preserves global-path ` ::` after lifetimes, `->`, and impl/for<...> while normalizing qualified associated paths", () => {
  const rows = [
    {
      name: "impl<T> global trait and target",
      input: "impl<T> ::ext::Trait<T> for ::ext::Type<T>",
      want: "impl<T> ::ext::Trait<T> for ::ext::Type<T>",
    },
    {
      name: "impl <T> with space before generic list",
      input: "impl <T> ::ext::Trait<T>",
      want: "impl<T> ::ext::Trait<T>",
    },
    {
      name: "impl<...> with arrow and nested global path",
      input: "impl<'a, F: Fn() -> ::ext::Out> ::ext::Trait<F>",
      want: "impl<'a, F: Fn() -> ::ext::Out> ::ext::Trait<F>",
    },
    {
      name: "impl<...> with nested qualified path inside bound",
      input: "impl<T: Foo<<U as V>::W>> ::ext::Trait",
      want: "impl<T: Foo<<U as V>::W>> ::ext::Trait",
    },
    {
      name: "HRTB for<'a> global trait",
      input: "for<'a> ::ext::Trait<'a>",
      want: "for<'a> ::ext::Trait<'a>",
    },
    {
      name: "HRTB for <'a> with space before lifetime binder",
      input: "for <'a> ::ext::Trait<'a>",
      want: "for<'a> ::ext::Trait<'a>",
    },
    {
      name: "fn return arrow before global path",
      input: "fn() -> ::ext::Out",
      want: "fn() -> ::ext::Out",
    },
    {
      name: "reference lifetime before global path",
      input: "&'a ::ext::Type<T>",
      want: "&'a ::ext::Type<T>",
    },
    {
      name: "anonymous lifetime before global path",
      input: "&'_ ::ext::Type",
      want: "&'_ ::ext::Type",
    },
    {
      name: "negative control: qualified associated path collapses space",
      input: "<T as Trait> ::Assoc",
      want: "<T as Trait>::Assoc",
    },
    {
      name: "negative control: impl Trait for qualified associated path collapses space",
      input: "impl Foo for <T as Trait> ::Assoc",
      want: "impl Foo for <T as Trait>::Assoc",
    },
    {
      name: "negative control: generic type path collapses space",
      input: "Vec<T> ::new",
      want: "Vec<T>::new",
    },
  ];
  for (const row of rows) {
    assert.strictEqual(mod.normalizeRustTypeExpr(row.input), row.want, row.name);
  }
});

test("checkRustFileCargoMembership admits build/dist/vendor/obj workspace members on * and ** while still skipping VCS/build artifact dirs", () => {
  const dir = makeTempDir("c80v93-impl-p1bf3-");
  try {
    writeFiles(dir, {
      "Cargo.toml": '[workspace]\nmembers = ["crates/*", "deep/**"]\n',
      "crates/build/Cargo.toml": '[package]\nname = "c_build"\nversion = "0.1.0"\n',
      "crates/build/src/lib.rs": "pub fn f1() {}\n",
      "crates/dist/Cargo.toml": '[package]\nname = "c_dist"\nversion = "0.1.0"\n',
      "crates/dist/src/lib.rs": "pub fn f2() {}\n",
      "crates/vendor/Cargo.toml": '[package]\nname = "c_vendor"\nversion = "0.1.0"\n',
      "crates/vendor/src/lib.rs": "pub fn f3() {}\n",
      "crates/obj/Cargo.toml": '[package]\nname = "c_obj"\nversion = "0.1.0"\n',
      "crates/obj/src/lib.rs": "pub fn f4() {}\n",
      "deep/build/sub/Cargo.toml": '[package]\nname = "d_build_sub"\nversion = "0.1.0"\n',
      "deep/build/sub/src/lib.rs": "pub fn f5() {}\n",
      "deep/target/fake/Cargo.toml": '[package]\nname = "d_target"\nversion = "0.1.0"\n',
      "deep/target/fake/src/lib.rs": "pub fn f6() {}\n",
      "deep/node_modules/fake/Cargo.toml": '[package]\nname = "d_nm"\nversion = "0.1.0"\n',
      "deep/node_modules/fake/src/lib.rs": "pub fn f7() {}\n",
    });

    const rows = [
      { rel: "crates/build/src/lib.rs", want: true },
      { rel: "crates/dist/src/lib.rs", want: true },
      { rel: "crates/vendor/src/lib.rs", want: true },
      { rel: "crates/obj/src/lib.rs", want: true },
      { rel: "deep/build/sub/src/lib.rs", want: true },
      { rel: "deep/target/fake/src/lib.rs", want: false },
      { rel: "deep/node_modules/fake/src/lib.rs", want: false },
    ];
    for (const row of rows) {
      const got = mod.checkRustFileCargoMembership(path.join(dir, row.rel), dir);
      assert.strictEqual(got.attached, row.want, `${row.rel}: got ${JSON.stringify(got)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractAttachedDocSummary extracts head0 block-doc text up to */ without mistaking declaration code for doc", () => {
  const rows = [
    {
      name: "Rust block doc text on head0",
      languageId: "rust",
      lines: ["/**", " * Doc on head0 */ pub fn f() -> i32 { 1 }"],
      defLine0: 1,
      want: "Doc on head0",
    },
    {
      name: "TS block doc with tag above and summary on head0",
      languageId: "typescript",
      lines: ["/**", " * @deprecated", " * Summary on head0 */ export function f() { return 1; }"],
      defLine0: 2,
      want: "Summary on head0",
    },
    {
      name: "Go block doc text on head0",
      languageId: "go",
      lines: ["/*", " * Go head0 doc */ func F() int { return 1 }"],
      defLine0: 1,
      want: "Go head0 doc",
    },
    {
      name: "negative control: empty block doc closing on head0 never reads decl code",
      languageId: "rust",
      lines: ["/**", " * */ pub fn f() -> i32 { 1 }"],
      defLine0: 1,
      want: undefined,
    },
    {
      name: "negative control: unclosed block doc with no */ on head0 never reads decl code",
      languageId: "rust",
      lines: ["/**", "pub fn f() -> i32 { 1 }"],
      defLine0: 1,
      want: undefined,
    },
    {
      name: "negative control: already-closed empty block doc before head0 never reads trailing comment on head0",
      languageId: "rust",
      lines: ["/**", " */", "pub fn f() -> i32 { 1 } /* trailing */"],
      defLine0: 2,
      want: undefined,
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      mod.extractAttachedDocSummary(row.lines, row.defLine0, row.defLine0, row.languageId),
      row.want,
      row.name,
    );
  }
});

test("findAttachedLeadingTriviaStart handles chained/inline TS decorator closes and Rust inline attrs after multi-line close without sibling leaks", () => {
  const rows = [
    {
      name: "TS chained .tag after multi-line decorator with internal blank line",
      languageId: "typescript",
      lines: [
        "class C {",
        "  /** Doc chained */",
        "  @Outer({",
        "    a: 1,",
        "",
        "    b: 2,",
        "  }).tag",
        "  @Inner",
        "  foo() {}",
        "}",
      ],
      head0: 8,
      wantStart0: 1,
    },
    {
      name: "TS inline @Inline after multi-line decorator with internal blank line",
      languageId: "typescript",
      lines: [
        "class C {",
        "  /** Doc inline */",
        "  @Outer({",
        "    a: 1,",
        "",
        "    b: 2,",
        "  }) @Inline",
        "  @Inner",
        "  foo() {}",
        "}",
      ],
      head0: 8,
      wantStart0: 1,
    },
    {
      name: "Rust multi-line #[cfg] closing with inline #[inline] before #[allow]",
      languageId: "rust",
      lines: [
        "mod m {",
        "    /// Doc cfg",
        "    #[cfg(all(",
        "        unix,",
        "",
        '        not(target_os = "wasi")',
        "    ))] #[inline]",
        "    #[allow(dead_code)]",
        "    pub fn run() {}",
        "}",
      ],
      head0: 8,
      wantStart0: 1,
    },
    {
      name: "negative control: preceding method ending in ) does not leak into @Inner",
      languageId: "typescript",
      lines: [
        "class C {",
        "  a() { return foo(1); }",
        "  @Inner",
        "  b() {}",
        "}",
      ],
      head0: 3,
      wantStart0: 2,
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      mod.findAttachedLeadingTriviaStart(row.lines, row.head0, row.languageId, true),
      row.wantStart0,
      row.name,
    );
  }
});

test("computeSymbolBodySpan --no-doc preserves trailing attributes after */ and tracks nested Rust block comments", () => {
  const rows = [
    {
      name: "Rust multi-line block doc followed by #[inline] on closing line",
      languageId: "rust",
      lines: ["/**", " * Doc", " */ #[inline]", "pub fn f() -> i32 { 1 }"],
      defLine: 4,
      wantStartLine: 3,
    },
    {
      name: "Rust single-line block doc followed by #[inline] on same line",
      languageId: "rust",
      lines: ["/** Doc */ #[inline]", "pub fn f() -> i32 { 1 }"],
      defLine: 2,
      wantStartLine: 1,
    },
    {
      name: "Rust nested block doc skipped completely before #[inline]",
      languageId: "rust",
      lines: ["/** outer", " * /* inner */", " * still outer", " */", "#[inline]", "pub fn f() -> i32 { 1 }"],
      defLine: 6,
      wantStartLine: 5,
    },
    {
      name: "Rust nested block doc closing on same line as #[inline]",
      languageId: "rust",
      lines: ["/** outer", " * /* inner */", " */ #[inline]", "pub fn f() -> i32 { 1 }"],
      defLine: 4,
      wantStartLine: 3,
    },
    {
      name: "Rust block doc closing line with trailing // comment advances past closing line",
      languageId: "rust",
      lines: ["/**", " * Doc", " */ // trailing note", "#[inline]", "pub fn f() -> i32 { 1 }"],
      defLine: 5,
      wantStartLine: 4,
    },
    {
      name: "TS non-nested block doc containing /* closes at first */",
      languageId: "typescript",
      lines: ["/**", " * /* not nested */", "@Dec", "export function f() { return 1; }"],
      defLine: 4,
      wantStartLine: 3,
    },
    {
      name: "TS single-line block doc followed by @Dec on same line",
      languageId: "typescript",
      lines: ["/** Doc */ @Dec", "export function f() { return 1; }"],
      defLine: 2,
      wantStartLine: 1,
    },
    {
      name: "Python # comment skipping stays untouched",
      languageId: "python",
      lines: ["# leading doc", "@dec", "def f():", "    return 1"],
      defLine: 3,
      wantStartLine: 2,
    },
  ];
  for (const row of rows) {
    const span = mod.computeSymbolBodySpan(row.lines, {
      symbol: "f",
      defLine: row.defLine,
      rangeStartLine: row.defLine,
      rangeEndLine: row.defLine,
      isCallable: true,
      languageId: row.languageId,
      noDoc: true,
      maxLines: 0,
    });
    assert.strictEqual(span.startLine, row.wantStartLine, row.name);
  }
});
