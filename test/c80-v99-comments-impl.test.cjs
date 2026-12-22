"use strict";
// Whole-sentence doc summaries, docs filling leftover outline budget, `shape --docs`.
const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");
const { mod, cleanup } = bundleCore(
  "c80-v99-comments-impl",
  'export * from "../src/cli/outlineCore";\nexport { summarizeDocLines } from "../src/cli/docSummary";\n',
);
test.after(() => cleanup());

test("summarizeDocLines: whole sentences, joined over line breaks", () => {
  const rows = [
    [["Reads the head and", "returns its length. More."], "Reads the head and returns its length."],
    [["Kept in order. One call", "may add two."], "Kept in order."],
    [["One. Two."], "One. Two."],
    [["One. two without a stop"], "One. two without a stop"],
    [["Accepts names, e.g.", "`a. b` and v1.5 of a.b, etc. and so", "on. Next."], "Accepts names, e.g. `a. b` and v1.5 of a.b, etc. and so on."],
    [["No stop here", "", "Second paragraph."], "No stop here"],
    [["Modes", "- one", "- two"], "Modes"],
    [["Summary text", "@param x the x"], "Summary text"],
    [["Summary text", "Args:", "    x: the x."], "Summary text"],
    [["Title", "=====", "Body."], "Title"],
    [["# Errors", "Fails when full."], "# Errors"],
    [["", "  "], undefined],
  ];
  for (const [lines, want] of rows) assert.strictEqual(mod.summarizeDocLines(lines), want, JSON.stringify(lines));
  const long = mod.summarizeDocLines(["word ".repeat(40), "word ".repeat(40)]);
  assert.ok(long.length <= 240 && long.endsWith("..."));
});

test("extractAttachedDocSummary joins the sentence in all five languages", () => {
  const want = "Reads the head and returns its length.";
  const rows = [
    ["rust", ["/// Reads the head and", "/// returns its length. More.", "pub fn f() {}"], 2, 2],
    ["rust", ["/**", " * Reads the head and", " * returns its length.", " */", "pub fn f() {}"], 4, 4],
    ["go", ["// Reads the head and", "// returns its length.", "func F() {}"], 2, 2],
    ["typescript", ["/**", " * Reads the head and", " * returns its length.", " * @returns n", " */", "export function f() {}"], 5, 5],
    ["csharp", ["/// <summary>", "/// Reads the head and", "/// returns its length.", "/// </summary>", "public void F() {}"], 4, 4],
    ["python", ["def f():", '    """Reads the head and', "    returns its length.", "", "    More.", '    """', "    return 1"], 0, 6],
    ["python", ["# Reads the head and", "# returns its length.", "def f():", "    return 1"], 2, 3],
  ];
  for (const [lang, lines, def0, end0] of rows)
    assert.strictEqual(mod.extractAttachedDocSummary(lines, def0, end0, lang), want, lang);
});

const bytes = (syms) => Buffer.byteLength(syms.flatMap((s) => mod.renderOutlineSymbolLines(s, 1)).join("\n"), "utf8");
const strip = (syms) =>
  syms.map(({ doc, children, ...s }) => ({ ...s, ...(children ? { children: strip(children) } : {}) }));
const fn = (i, doc, exported = true) => ({
  name: `f${i}`, qualifiedName: `f${i}`, kind: "function", signature: `fn f${i}(input: usize) -> usize`,
  startLine: i + 1, endLine: i + 1, exported, ...(doc ? { doc } : {}),
});
const opts = { budget: 500, budgetSpecified: false, depth: 2, depthSpecified: false };
const doc = "Reads the whole head from the receive space and returns its length in bytes.";

test("docs that do not all fit fill the spare bytes, exported first", () => {
  const syms = Array.from({ length: 35 }, (_, i) => fn(i, doc, i >= 30));
  const out = mod.applyOutlineBudget(syms, opts);
  assert.strictEqual(out.compaction.stage, "docs-omitted");
  assert.deepStrictEqual(strip(out.symbols), strip(syms));
  assert.ok(bytes(out.symbols) <= 2000);
  const withDoc = out.symbols.filter((s) => s.doc !== undefined);
  assert.ok(withDoc.every((s) => s.doc === doc));
  assert.strictEqual(out.compaction.docsShown, withDoc.length);
  assert.strictEqual(out.compaction.docsTotal, 35);
  const exportedShown = withDoc.filter((s) => s.exported).length;
  assert.ok(exportedShown === 5 || withDoc.length === exportedShown, "exported docs come first");
  assert.ok(withDoc.length > 0);
  assert.match(mod.formatOutlineCompactionFooter(out.compaction), new RegExp(`${35 - withDoc.length} of 35 doc summaries omitted to fit 500-token`));
});

test("collapsed containers get their docs back; hidden members do not count", () => {
  const syms = Array.from({ length: 6 }, (_, c) => ({
    ...fn(c * 100, `Container ${c}.`), kind: "class", children: Array.from({ length: 20 }, (_, i) => fn(c * 100 + i + 1, doc)),
  }));
  const out = mod.applyOutlineBudget(syms, opts);
  assert.strictEqual(out.compaction.stage, "depth-collapsed");
  assert.deepStrictEqual(out.symbols.map((s) => s.doc), syms.map((s) => s.doc));
  assert.strictEqual(out.compaction.docsTotal, 6);
});

test("batch: docs never cost a symbol in a later file", () => {
  const file = (n, d) => ({ file: `/r/${n}.rs`, languageId: "rust", totalLines: 900, truncated: false, omittedCount: 0, symbols: Array.from({ length: n }, (_, i) => fn(i, d)) });
  for (const sizes of [[20, 60, 90], [40, 41, 42], [10, 200, 12]]) {
    const args = (d) => ({ results: sizes.map((n) => file(n, d)), headerTexts: sizes.map((n) => `${n}.rs (rust, 900 lines)`), budget: 2000, budgetSpecified: false, depth: 2, depthSpecified: false, totalBatchItems: sizes.length });
    const withDocs = mod.allocateBatchOutlineBudgets(args(doc));
    const text = withDocs.map((r) => mod.formatOutlineResultText(r, "/r")).join("\n---\n");
    assert.ok(Buffer.byteLength(text, "utf8") <= 8000, `${sizes}: ${Buffer.byteLength(text, "utf8")}`);
    withDocs.forEach((r) => { if (r.compaction) assert.ok(r.compaction.docsShown <= r.compaction.docsTotal); });
    if (withDocs.every((r) => !r.truncated)) assert.ok(withDocs.some((r) => r.symbols.some((s) => s.doc)));
  }
});

test("directory: spare bytes go to docs across files, within the cap", () => {
  const items = [0, 1, 2].map((f) => ({ file: `/r/${f}.rs`, ok: true, result: { file: `/r/${f}.rs`, languageId: "rust", totalLines: 90, truncated: false, omittedCount: 0, symbols: Array.from({ length: 30 }, (_, i) => fn(i, doc)) } }));
  const out = mod.budgetDirectoryOutlineResults({ items, workspaceRoot: "/r", budget: 2000, budgetSpecified: false, capOmittedFiles: 0, exportedOnly: true });
  assert.ok(Buffer.byteLength(out.text, "utf8") <= 8000);
  const shown = out.items.map((it) => it.result.symbols.filter((s) => s.doc).length);
  assert.ok(Math.min(...shown) > 0 && Math.max(...shown) - Math.min(...shown) <= 1, `${shown}`);
  assert.match(out.text, new RegExp(`${90 - shown[0] - shown[1] - shown[2]} of 90 doc summaries omitted`));
});

test("sentences run past roles, scoped packages, abbreviations; stop at directives", () => {
  const rows = [
    [["Return a list of", ":class:`Foo` items."], "Return a list of :class:`Foo` items."],
    [["Reads from", "@scope/pkg at load."], "Reads from @scope/pkg at load."],
    [["Uses No. 5 of the", "table (see Fig. 3)."], "Uses No. 5 of the table (see Fig. 3)."],
    [["Counts U.S. Dollars and", "cents."], "Counts U.S. Dollars and cents."],
    [["Is it safe? No. Use", "the other."], "Is it safe? No."],
    [["Reads x", ">>> f()"], "Reads x"],
    [["Reads x", ":param x: the x"], "Reads x"],
  ];
  for (const [lines, want] of rows) assert.strictEqual(mod.summarizeDocLines(lines), want);
});

test("outline --no-doc: no docs, no doc wording, and more symbols for an explicit budget", async () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v99nd-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "a.ts");
  const n = 60;
  fs.writeFileSync(file, Array.from({ length: n }, (_, i) => `/** ${doc} */\nexport function f${i}(input: number): number { return input; }`).join("\n"));
  const at = (l) => ({ start: { line: l, character: 0 }, end: { line: l, character: 70 } });
  const extractor = { documentSymbols: async () => Array.from({ length: n }, (_, i) => ({ name: `f${i}`, kind: 12, range: at(2 * i + 1), selectionRange: { start: { line: 2 * i + 1, character: 16 }, end: { line: 2 * i + 1, character: 18 } } })) };
  const run = async (extra) => (await mod.outlineWithExtractor(extractor, { file, languageId: "typescript", exportedOnly: false, depth: 2, budget: 600, budgetSpecified: true, ...extra })).result;
  const [withDocs, without] = [await run({}), await run({ noDoc: true })];
  assert.ok(withDocs.symbols[0].doc);
  assert.ok(without.symbols.every((s) => s.doc === undefined));
  assert.ok(without.symbols.length > withDocs.symbols.length);
  const small = await run({ noDoc: true, budgetSpecified: false, budget: 2000 });
  assert.strictEqual(small.symbols.length, n);
  assert.strictEqual(small.compaction, undefined);
});

test("shape docs: each method gets its own doc, unclear names get none", () => {
  const { bundleCore: bundle } = require("./.blind-util.cjs");
  const { mod: m, cleanup: done } = bundle("c80-v99-shape-docs", 'export { applyShapeDocs } from "../src/cli/commands/shapeDocs";\n');
  test.after(() => done());
  const methods = { take: "Takes one.", len: "How many.", "Take(int)": "Takes n.", far: "Other file's." };
  const shape = (languageId, lines, def) => ({
    typeName: "Pool", languageId, dropped: [], droppedBy: [], defs: [{ name: "Pool", def }],
    block: `Methods of \`Pool\`:\n${lines.join("\n")}\n\n${def}`,
    defDocs: [{ name: "Pool", doc: "A pool.", members: { r: "Radius.", type: "Kind." }, methods }],
  });
  const rust = shape("rust", ["pub fn take(&mut self) -> u32", "fn len(&self) -> usize", "// in other.rs", "pub fn far(&self)"], "pub struct Pool {\n    pub r#type: u8,\n    pub r: u32,\n}");
  const [out] = m.applyShapeDocs([rust], Infinity);
  assert.strictEqual(out.block, [
    "Methods of `Pool`:", "pub fn take(&mut self) -> u32  // Takes one.", "fn len(&self) -> usize  // How many.", "// in other.rs", "pub fn far(&self)", "",
    "// A pool.", "pub struct Pool {", "    pub r#type: u8,  // Kind.", "    pub r: u32,  // Radius.", "}",
  ].join("\n"));
  assert.strictEqual(out.defDocs, undefined);
  assert.strictEqual(m.applyShapeDocs([rust], 0)[0].block, rust.block);
  assert.strictEqual(m.applyShapeDocs([rust], 15)[0].block, rust.block.replace("-> u32", "-> u32  // Takes one."));
  const [cs] = m.applyShapeDocs([shape("csharp", ["Take() : int", "Take(int) : int"], "class Pool")], Infinity);
  assert.match(cs.block, /^Take\(\) : int$/m);
  assert.match(cs.block, /^Take\(int\) : int  \/\/ Takes n\.$/m);
});
