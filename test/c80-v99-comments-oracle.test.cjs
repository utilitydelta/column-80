"use strict";

// Blind oracle for the comment-intent contract:
//   P1  extractAttachedDocSummary: which words of a doc comment are the summary.
//   P2  applyOutlineBudget and `c80 outline`: docs fill the bytes the skeleton leaves.
//   P3  `c80 shape <Type...>`.
// Written from the contract only. Test titles name the clause they check.
//
// "rig:" in a failure message means a fixture did not reach the state the test
// needs. It is not a contract violation.
//
// Run: node --test test/c80-v99-comments-oracle.test.cjs   (needs a built dist/c80.cjs)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const PATH_WITH_BIN = [path.join(REPO_ROOT, "node_modules", ".bin"), process.env.PATH]
  .filter(Boolean)
  .join(path.delimiter);

const BATCH_CEILING_BYTES = 8_000;
const DIRECTORY_CEILING_BYTES = 9_500;

const LANGS = ["rust", "go", "typescript", "csharp", "python"];

// ---------------------------------------------------------------------------
// Module bundle, in a temp dir
// ---------------------------------------------------------------------------

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v99-mod-"));
const activeSandboxes = new Set();
let mod = null;
let bundleError = null;
try {
  const outfile = path.join(bundleDir, "contract.cjs");
  esbuild.buildSync({
    stdin: {
      contents: [
        'export { applyOutlineBudget, extractAttachedDocSummary, outlineWithExtractor } from "./src/cli/outlineCore";',
        'export { formatOutlineText } from "./src/cli/commands/outline";',
      ].join("\n"),
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    outfile,
    format: "cjs",
    platform: "node",
    logLevel: "silent",
  });
  mod = require(outfile);
} catch (err) {
  bundleError = err;
}

function api() {
  assert.strictEqual(bundleError, null, `could not bundle the contract exports: ${bundleError?.message}`);
  return mod;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) await sb.cleanup();
  fs.rmSync(bundleDir, { recursive: true, force: true });
});

const bytes = (s) => Buffer.byteLength(s, "utf8");
const clone = (v) => JSON.parse(JSON.stringify(v));

// ===========================================================================
// P1
// ===========================================================================

/** Source lines for one documented function. `doc` is the comment's text lines. */
function docFixture(lang, doc) {
  const mark = (prefix) => doc.map((l) => (l === "" ? prefix : `${prefix} ${l}`));
  let head;
  let def;
  switch (lang) {
    case "rust":
      head = mark("///");
      def = ["pub fn run() -> i32 {", "    1", "}"];
      break;
    case "go":
      head = mark("//");
      def = ["func Run() int {", "\treturn 1", "}"];
      break;
    case "typescript":
      head = doc.length === 0 ? [] : ["/**", ...mark(" *"), " */"];
      def = ["export function run(): number {", "  return 1;", "}"];
      break;
    case "csharp":
      head = doc.length === 0 ? [] : ["/// <summary>", ...mark("///"), "/// </summary>"];
      def = ["public int Run() {", "    return 1;", "}"];
      break;
    case "python": {
      const inner =
        doc.length === 0
          ? []
          : [`    """${doc[0]}`, ...doc.slice(1).map((l) => (l === "" ? "" : `    ${l}`)), '    """'];
      const lines = ["def run():", ...inner, "    return 1"];
      return { lines, defLine0: 0, endLine0: lines.length - 1 };
    }
    default:
      throw new Error(`no fixture for ${lang}`);
  }
  const lines = [...head, ...def];
  return { lines, defLine0: head.length, endLine0: lines.length - 1 };
}

function summarize(lang, doc) {
  const { lines, defLine0, endLine0 } = docFixture(lang, doc);
  return api().extractAttachedDocSummary(lines, defLine0, endLine0, lang);
}

/** rows: { name, doc, want, langs? } */
function checkSummaries(rows) {
  for (const row of rows) {
    for (const lang of row.langs ?? LANGS) {
      assert.strictEqual(
        summarize(lang, row.doc),
        row.want,
        `${lang}, ${row.name}: doc ${JSON.stringify(row.doc)}`,
      );
    }
  }
}

test("P1.1 the summary never reads past the first paragraph", () => {
  const stops = [
    { name: "blank doc line", line: "" },
    { name: "@tag line", line: "@param x the thing" },
    { name: ":param line", line: ":param x: the thing" },
    { name: "heading", line: "# Examples" },
    { name: "dash list item", line: "- first item" },
    { name: "star list item", line: "* first item" },
    { name: "numbered list item", line: "1. first item" },
    { name: "code fence", line: "```" },
    { name: "Args section", line: "Args:" },
    { name: "Returns section", line: "Returns:" },
    { name: "Raises section", line: "Raises:" },
    { name: "<para>", line: "<para>Second part.</para>", langs: ["csharp"] },
    { name: "<br>", line: "<br>", langs: ["csharp"] },
    { name: "<br/>", line: "<br/>", langs: ["csharp"] },
  ];
  checkSummaries(
    stops.flatMap(({ name, line, langs }) => [
      {
        name: `${name} after one unfinished line`,
        doc: ["Reads the header", line, "unrelated words follow."],
        want: "Reads the header",
        langs,
      },
      {
        name: `${name} after two unfinished lines`,
        doc: ["Reads the header", "and checks it", line, "unrelated words follow."],
        want: "Reads the header and checks it",
        langs,
      },
    ]),
  );
});

test("P1.2 sentences ending on the first line are kept up to the last one", () => {
  checkSummaries([
    { name: "one line", doc: ["Reads the header."], want: "Reads the header." },
    {
      name: "one sentence, more below",
      doc: ["Reads the header.", "Then closes the file."],
      want: "Reads the header.",
    },
    {
      name: "two whole sentences",
      doc: ["Reads the header. Checks the magic.", "Then closes the file."],
      want: "Reads the header. Checks the magic.",
    },
    {
      name: "start of a sentence that runs on, after one sentence",
      doc: ["Reads the header. It then", "closes the file."],
      want: "Reads the header.",
    },
    {
      name: "start of a sentence that runs on, after two sentences",
      doc: ["Reads the header. Checks the magic. It then", "closes the file."],
      want: "Reads the header. Checks the magic.",
    },
  ]);
});

test("P1.2 a one-line paragraph is kept whole, with or without a final period", () => {
  checkSummaries([
    { name: "no sentence end", doc: ["Reads the header"], want: "Reads the header" },
    {
      name: "second sentence without a period",
      doc: ["Reads the header. Closes the file"],
      want: "Reads the header. Closes the file",
    },
    {
      name: "the same, with a second paragraph",
      doc: ["Reads the header. Closes the file", "", "Unrelated words."],
      want: "Reads the header. Closes the file",
    },
  ]);
});

test("P1.3 an unfinished first line joins the following ones until a sentence or the paragraph ends", () => {
  checkSummaries([
    {
      name: "sentence ends on line two",
      doc: ["Reads the header and", "returns the offset."],
      want: "Reads the header and returns the offset.",
    },
    {
      name: "only the first sentence is taken",
      doc: ["Reads the header and", "returns the offset. Checks it. Then it", "closes the file."],
      want: "Reads the header and returns the offset.",
    },
    {
      name: "sentence ends on line three",
      doc: ["Reads the header", "from the start of the file", "and checks it. Done."],
      want: "Reads the header from the start of the file and checks it.",
    },
    {
      name: "paragraph ends with no sentence end",
      doc: ["Reads the header", "from the file"],
      want: "Reads the header from the file",
    },
    {
      name: "sentence ends exactly at the end of the second line",
      doc: ["Reads the header", "from the file.", "Closes it."],
      want: "Reads the header from the file.",
    },
  ]);
});

test("P1.4 what ends a sentence", () => {
  checkSummaries([
    { name: "!", doc: ["Never call this! It then", "breaks."], want: "Never call this!" },
    { name: "?", doc: ["Is it open? It then", "closes."], want: "Is it open?" },
    { name: "closing quote", doc: ['Prints "done." It then', "exits."], want: 'Prints "done."' },
    { name: "closing paren", doc: ["Reads it (see notes.) It then", "exits."], want: "Reads it (see notes.)" },
    { name: "closing bracket", doc: ["Reads it [see notes.] It then", "exits."], want: "Reads it [see notes.]" },
    { name: "end after a backtick span", doc: ["Returns `x`. It then", "exits."], want: "Returns `x`." },
    {
      name: "etc. before a capital ends the sentence",
      doc: ["Skips tabs, spaces, etc. It then", "exits."],
      want: "Skips tabs, spaces, etc.",
    },
  ]);
});

test("P1.4 what does not end a sentence", () => {
  // The false end sits on line one, so a wrong rule cuts there instead of joining line two.
  const phrases = [
    ["e.g.", "Uses a map, e.g. a hash map"],
    ["i.e.", "Uses the key, i.e. the id"],
    ["etc. before a lower-case word", "Skips tabs, spaces, etc. in the line"],
    ["vs.", "Compares old vs. new values"],
    ["cf.", "Hashes the key, cf. the spec"],
    ["period and space inside backticks", "Splits `a. b` into parts"],
    ["question mark inside backticks", "Expands `a? b : c` into parts"],
    ["a.b", "Calls foo.bar with the key"],
    ["1.5", "Waits 1.5 seconds per try"],
  ];
  checkSummaries(
    phrases.flatMap(([name, text]) => [
      { name: `${name}, joined`, doc: [text, "and returns. More."], want: `${text} and returns.` },
      { name: `${name}, on the first line`, doc: [`${text}. It then`, "exits."], want: `${text}.` },
    ]),
  );
});

test("P1.5 a summary longer than 240 characters is cut to at most 240 and ends with ...", () => {
  const words = (n) => "word ".repeat(Math.ceil(n / 5)).slice(0, n - 1).replace(/ $/, "x");
  const exact = `${words(240)}.`;
  assert.strictEqual(exact.length, 240, "rig: exact fixture length");
  const over = `x${exact}`;
  const joined = ["alpha ".repeat(15).trim(), "bravo ".repeat(15).trim(), `${"gamma ".repeat(15).trim()}.`];

  for (const lang of LANGS) {
    assert.strictEqual(summarize(lang, [exact]), exact, `${lang}: 240 characters stay whole`);
    for (const [name, doc] of [
      ["241 on one line", [over]],
      ["600 on one line", [`${words(600)}.`]],
      ["joined from three lines", joined],
    ]) {
      const got = summarize(lang, doc);
      assert.strictEqual(typeof got, "string", `${lang}, ${name}`);
      assert.ok(got.length <= 240, `${lang}, ${name}: ${got.length} characters`);
      assert.ok(got.endsWith("..."), `${lang}, ${name}: ${JSON.stringify(got)}`);
      assert.ok(doc.join(" ").startsWith(got.slice(0, -3)), `${lang}, ${name}: the kept part starts the text`);
    }
  }
});

test("P1.5 the cut never splits a surrogate pair", () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (const lang of LANGS) {
    // Shifting by one unit puts the cut on both halves of a pair.
    for (const pad of ["", "a", "ab", "abc"]) {
      const got = summarize(lang, [`${pad}${"\u{1F600}".repeat(300)}`]);
      assert.strictEqual(typeof got, "string", `${lang}, pad ${pad.length}`);
      assert.ok(got.endsWith("..."), `${lang}, pad ${pad.length}: must be cut`);
      assert.ok([...got].length <= 240, `${lang}, pad ${pad.length}: ${[...got].length} characters`);
      assert.ok(!lone.test(got), `${lang}, pad ${pad.length}: lone surrogate in ${JSON.stringify(got.slice(-8))}`);
    }
  }
});

test("P1.7 no doc gives undefined", () => {
  for (const lang of LANGS) {
    assert.strictEqual(summarize(lang, []), undefined, lang);
  }
});

test("P1.7 C# reads <summary> and resolves tags to names", () => {
  const read = (head) => {
    const lines = [...head, "public int Run() {", "    return 1;", "}"];
    return api().extractAttachedDocSummary(lines, head.length, lines.length - 1, "csharp");
  };
  assert.strictEqual(read(["/// <summary>Reads the header.</summary>"]), "Reads the header.");
  assert.strictEqual(
    read(["/// <summary>", "/// Reads the header.", "/// </summary>", '/// <param name="x">Unrelated.</param>']),
    "Reads the header.",
  );
  for (const [tag, name] of [
    ['<see cref="Header"/>', "Header"],
    ['<paramref name="offset"/>', "offset"],
  ]) {
    const got = read(["/// <summary>", `/// Reads ${tag} first.`, "/// </summary>"]);
    assert.ok(got.includes(name), `${tag} must resolve to ${name}: ${got}`);
    assert.ok(!/[<>]/.test(got), `${tag} must not leave markup: ${got}`);
  }
});

// ===========================================================================
// P2 helpers
// ===========================================================================

function walk(symbols, visit) {
  for (const s of symbols) {
    visit(s);
    walk(s.children ?? [], visit);
  }
}

/** Every symbol in source order, a parent before its children. */
function flat(symbols) {
  const out = [];
  walk(symbols, (s) => out.push(s));
  return out;
}

function withoutDocs(symbols) {
  const copy = clone(symbols);
  walk(copy, (s) => {
    delete s.doc;
  });
  return copy;
}

const docsByName = (symbols) =>
  new Map(flat(symbols).filter((s) => s.doc !== undefined).map((s) => [s.name, s.doc]));

/** A real OutlineResult, so the formatter always gets every field it expects. */
let basePromise = null;
function outlineBase() {
  basePromise ??= (async () => {
    const file = path.join(bundleDir, "base.ts");
    fs.writeFileSync(file, "export function base(): void {}\n");
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 31 } };
    const selectionRange = { start: { line: 0, character: 16 }, end: { line: 0, character: 20 } };
    const out = await api().outlineWithExtractor(
      { documentSymbols: async () => [{ name: "base", kind: 12, range, selectionRange, children: [] }] },
      {
        file,
        languageId: "typescript",
        exportedOnly: false,
        depth: 2,
        budget: 0,
        budgetSpecified: true,
        depthSpecified: false,
      },
    );
    assert.strictEqual(out.status, "ok", "rig: base outline");
    return out.result;
  })();
  return basePromise;
}

const sentinel = (name) => ({
  name,
  kind: "function",
  signature: `function ${name}(): void`,
  startLine: 1,
  endLine: 1,
  exported: true,
});

/** The printed text of the symbols alone: whatever the formatter puts between two marker symbols. */
function makeRenderer(base) {
  return (symbols) => {
    const text = api().formatOutlineText(
      {
        ...base,
        symbols: [sentinel("SENTINEL_OPEN"), ...symbols, sentinel("SENTINEL_CLOSE")],
        truncated: false,
        omittedCount: 0,
        compaction: undefined,
      },
      bundleDir,
    );
    const lines = text.split("\n");
    const open = lines.findIndex((l) => l.includes("SENTINEL_OPEN"));
    const close = lines.findIndex((l) => l.includes("SENTINEL_CLOSE"));
    assert.ok(open >= 0 && close > open, `rig: markers missing from\n${text}`);
    return lines.slice(open + 1, close).join("\n");
  };
}

const budgetArgs = (budget, extra = {}) => ({
  budget,
  budgetSpecified: false,
  depth: 2,
  depthSpecified: false,
  ...extra,
});

let nextLine = 1;
function symbol(name, { doc, exported = true, kind = "function", children, pad = 20 } = {}) {
  const startLine = nextLine;
  nextLine += 5;
  return {
    name,
    kind,
    signature: kind === "class" ? `class ${name}` : `function ${name}(${"p".repeat(pad)}: string): number`,
    startLine,
    endLine: startLine + 3,
    exported,
    ...(doc === undefined ? {} : { doc }),
    ...(children === undefined ? {} : { children }),
  };
}

const sizedDoc = (tag, length) => `${`${tag} ${"x".repeat(length)}`.slice(0, length - 1)}.`;

/** 10 classes of 8 methods, all documented. */
function classTree(docLength = 190) {
  return Array.from({ length: 10 }, (_, c) => {
    const children = Array.from({ length: 8 }, (_, m) =>
      symbol(`method_${c}_${m}`, { kind: "method", doc: sizedDoc(`m${c}.${m}`, docLength) }),
    );
    return symbol(`Class_${c}`, { kind: "class", children, doc: sizedDoc(`c${c}`, docLength) });
  });
}

/** What a depth-collapsed outline prints for a two-level tree, before any fill. */
const collapsed = (tree) =>
  withoutDocs(tree).map(({ children, ...s }) => ({ ...s, childCount: children.length }));

const flatFunctions = (n, docLength = 190) =>
  Array.from({ length: n }, (_, i) => symbol(`func_${i}`, { doc: sizedDoc(`f${i}`, docLength) }));

const isCallable = (s) => ["function", "method", "constructor"].includes(s.kind);

/** Symbol names in the order P2.3 gives them the spare bytes. Array sort is stable. */
const fillOrder = (symbols) =>
  flat(symbols)
    .sort((a, b) => Number(isCallable(b)) - Number(isCallable(a)) || Number(b.exported) - Number(a.exported))
    .map((s) => s.name);

/** The names P2.2 and P2.3 say get their doc back, by direct replay of the rule. */
function replayFill(render, skeleton, docs, ceiling) {
  const work = clone(skeleton);
  const byName = new Map(flat(work).map((s) => [s.name, s]));
  const shown = [];
  for (const name of fillOrder(work)) {
    if (!docs.has(name)) continue;
    byName.get(name).doc = docs.get(name);
    if (bytes(render(work)) <= ceiling) {
      shown.push(name);
    } else {
      delete byName.get(name).doc;
    }
  }
  return shown;
}

// ===========================================================================
// P2.1 to P2.6
// ===========================================================================

test("P2.1 the tiers come out in order with the same symbols", async (t) => {
  const { applyOutlineBudget } = api();
  const render = makeRenderer(await outlineBase());
  const tokens = (symbols) => Math.ceil(bytes(render(symbols)) / 4) + 80;

  const input = flatFunctions(40);
  const trimmed = clone(input);
  walk(trimmed, (s) => {
    s.doc = `${s.doc.slice(0, 57)}...`;
  });

  await t.test("everything fits: untouched", () => {
    const got = applyOutlineBudget(clone(input), budgetArgs(tokens(input)));
    assert.deepStrictEqual(clone(got.symbols), input);
    assert.strictEqual(got.compaction, undefined);
    assert.strictEqual(got.truncated, false);
    assert.strictEqual(got.omittedCount, 0);
  });

  await t.test("no 60-character tier: docs are whole or absent", () => {
    const got = applyOutlineBudget(clone(input), budgetArgs(tokens(trimmed)));
    assert.strictEqual(got.compaction?.stage, "docs-omitted");
    assert.deepStrictEqual(withoutDocs(got.symbols), withoutDocs(input));
    got.symbols.forEach((s, i) => assert.ok(s.doc === undefined || s.doc === input[i].doc));
    assert.ok(got.compaction.docsShown > 0);
  });

  await t.test("docs-omitted: every symbol stays", () => {
    const got = applyOutlineBudget(clone(input), budgetArgs(tokens(withoutDocs(input))));
    assert.strictEqual(got.compaction?.stage, "docs-omitted");
    assert.deepStrictEqual(withoutDocs(got.symbols), withoutDocs(input));
    assert.strictEqual(got.truncated, false);
    assert.strictEqual(got.omittedCount, 0);
  });

  const tree = classTree();
  const tops = collapsed(tree);

  await t.test("depth-collapsed: top level stays, members become childCount", () => {
    const got = applyOutlineBudget(clone(tree), budgetArgs(tokens(tops)));
    assert.strictEqual(got.compaction?.stage, "depth-collapsed");
    assert.strictEqual(got.compaction.collapsedChildren, 80);
    assert.deepStrictEqual(got.symbols.map((s) => s.name), tree.map((s) => s.name));
    for (const s of got.symbols) {
      assert.strictEqual(s.childCount, 8);
      assert.strictEqual((s.children ?? []).length, 0);
    }
    assert.strictEqual(got.truncated, false);
  });

  await t.test("truncated: a prefix of the top level, the rest counted", () => {
    const got = applyOutlineBudget(clone(tree), budgetArgs(Math.floor(bytes(render(tops)) / 8)));
    assert.strictEqual(got.truncated, true);
    assert.ok(got.omittedCount > 0);
    assert.strictEqual(got.symbols.length + got.omittedCount, tree.length);
    assert.deepStrictEqual(
      got.symbols.map((s) => s.name),
      tree.slice(0, got.symbols.length).map((s) => s.name),
    );
  });
});

test("P2.2 docs come back whole in docs-omitted and depth-collapsed", async (t) => {
  const { applyOutlineBudget } = api();
  const render = makeRenderer(await outlineBase());
  const functions = flatFunctions(40);
  const tree = classTree();
  for (const [stage, input, skeleton] of [
    ["docs-omitted", functions, withoutDocs(functions)],
    ["depth-collapsed", tree, collapsed(tree)],
  ]) {
    await t.test(stage, () => {
      const budget = Math.ceil(bytes(render(skeleton)) / 4) + 200;
      const got = applyOutlineBudget(clone(input), budgetArgs(budget));
      assert.strictEqual(got.compaction?.stage, stage, "rig: stage");
      const original = docsByName(input);
      const shown = docsByName(got.symbols);
      assert.ok(shown.size > 0, "800 spare bytes must hold at least one 190-character doc");
      for (const [name, doc] of shown) assert.strictEqual(doc, original.get(name), name);
      assert.ok(bytes(render(got.symbols)) <= budget * 4);
    });
  }
});

test("P2.2 the ceiling counts UTF-8 bytes, not characters", async () => {
  const { applyOutlineBudget } = api();
  const render = makeRenderer(await outlineBase());
  const input = Array.from({ length: 40 }, (_, i) => symbol(`wide_${i}`, { doc: `${i} ${"漢".repeat(180)}` }));
  const budget = Math.ceil(bytes(render(withoutDocs(input))) / 4) + 300;
  const got = applyOutlineBudget(clone(input), budgetArgs(budget));
  assert.strictEqual(got.compaction?.stage, "docs-omitted", "rig: stage");
  assert.ok(docsByName(got.symbols).size > 0, "1,200 spare bytes must hold one doc of about 550");
  assert.ok(bytes(render(got.symbols)) <= budget * 4, `${bytes(render(got.symbols))} bytes over ${budget * 4}`);
});

test("P2.3 functions before data, exported before private, then source order", async () => {
  const { applyOutlineBudget } = api();
  const render = makeRenderer(await outlineBase());
  const doc = (name) => sizedDoc(name, 120);
  const leaf = (name, exported) => symbol(name, { kind: "method", exported, doc: doc(name) });
  // Private symbols come first in the source, and exported members come before
  // exported top-level functions, so plain source order and outer-first both fail.
  const input = [
    symbol("priv_fn_a", { exported: false, doc: doc("priv_fn_a") }),
    symbol("PrivClass", {
      kind: "class",
      exported: false,
      doc: doc("PrivClass"),
      children: [leaf("priv_m_a", false), leaf("priv_m_b", false)],
    }),
    symbol("ExpClass", {
      kind: "class",
      doc: doc("ExpClass"),
      children: [leaf("exp_m_a", true), leaf("priv_m_c", false), leaf("exp_m_b", true)],
    }),
    symbol("exp_fn_a", { doc: doc("exp_fn_a") }),
    symbol("exp_fn_b", { doc: doc("exp_fn_b") }),
    symbol("priv_fn_b", { exported: false, doc: doc("priv_fn_b") }),
  ];
  const order = ["exp_m_a", "exp_m_b", "exp_fn_a", "exp_fn_b"];

  const skeleton = withoutDocs(input);
  const skeletonBytes = bytes(render(skeleton));
  const oneDoc = clone(skeleton);
  oneDoc[0].doc = doc("priv_fn_a");
  const cost = bytes(render(oneDoc)) - skeletonBytes;

  for (let k = 1; k <= 4; k += 1) {
    const budget = Math.floor((skeletonBytes + k * cost + cost / 2) / 4);
    const got = applyOutlineBudget(clone(input), budgetArgs(budget, { depthSpecified: true }));
    assert.strictEqual(got.compaction?.stage, "docs-omitted", `rig: stage for ${k}`);
    assert.deepStrictEqual([...docsByName(got.symbols).keys()], order.slice(0, k), `room for ${k} docs`);
  }
});

test("P2.3 a doc that does not fit is skipped and later ones are still tried", async () => {
  const { applyOutlineBudget } = api();
  const render = makeRenderer(await outlineBase());
  const input = [
    symbol("big_first", { doc: sizedDoc("big", 240) }),
    ...Array.from({ length: 14 }, (_, i) => symbol(`small_${i}`, { doc: sizedDoc(`s${i}`, 40) })),
  ];
  const budget = Math.ceil(bytes(render(withoutDocs(input))) / 4) + 40;
  const got = applyOutlineBudget(clone(input), budgetArgs(budget));
  assert.strictEqual(got.compaction?.stage, "docs-omitted", "rig: stage");
  const shown = docsByName(got.symbols);
  assert.ok(!shown.has("big_first"), "a 240-byte doc cannot fit in 160 bytes");
  assert.ok(shown.has("small_0"), `small docs after it must be tried: ${[...shown.keys()]}`);
});

test("P2.4 docsShown and docsTotal", async (t) => {
  const { applyOutlineBudget } = api();
  const render = makeRenderer(await outlineBase());

  await t.test("docs of collapsed and truncated symbols do not count", () => {
    const tree = classTree();
    const topBytes = bytes(render(collapsed(tree)));
    for (const [budget, truncated] of [
      [Math.ceil(topBytes / 4) + 200, false],
      [Math.floor(topBytes / 8), true],
    ]) {
      const got = applyOutlineBudget(clone(tree), budgetArgs(budget));
      assert.strictEqual(got.compaction?.stage, "depth-collapsed", "rig: stage");
      assert.strictEqual(got.truncated, truncated, "rig: truncated");
      assert.ok(got.symbols.length > 0, "rig: something must print");
      assert.strictEqual(got.compaction.docsTotal, got.symbols.length, `budget ${budget}`);
      assert.strictEqual(got.compaction.docsShown, docsByName(got.symbols).size, `budget ${budget}`);
    }
  });

  await t.test("docs of printed members count, undocumented symbols do not", () => {
    const tree = classTree();
    walk(tree, (s) => {
      if (/_0$/.test(s.name)) delete s.doc;
    });
    const documented = docsByName(tree).size;
    const got = applyOutlineBudget(
      clone(tree),
      budgetArgs(Math.ceil(bytes(render(withoutDocs(tree))) / 4) + 150),
    );
    assert.strictEqual(got.compaction?.stage, "docs-omitted", "rig: stage");
    assert.strictEqual(got.compaction.docsTotal, documented);
    assert.strictEqual(got.compaction.docsShown, docsByName(got.symbols).size);
  });

  await t.test("no docs in the input: neither field", () => {
    const tree = withoutDocs(classTree());
    const got = applyOutlineBudget(clone(tree), budgetArgs(Math.floor(bytes(render(tree)) / 8)));
    assert.ok(got.compaction, "rig: must compact");
    assert.strictEqual(got.compaction.docsShown, undefined);
    assert.strictEqual(got.compaction.docsTotal, undefined);
  });
});

test("P2.5 footer wording", async (t) => {
  const { applyOutlineBudget, formatOutlineText } = api();
  const base = await outlineBase();
  const render = makeRenderer(base);
  const printed = (got) => formatOutlineText({ ...base, ...got }, bundleDir);

  await t.test("docs-omitted with some shown", () => {
    const input = flatFunctions(40);
    const budget = Math.ceil(bytes(render(withoutDocs(input))) / 4) + 200;
    const got = applyOutlineBudget(clone(input), budgetArgs(budget));
    const { stage, docsShown, docsTotal } = got.compaction ?? {};
    assert.ok(stage === "docs-omitted" && docsShown > 0, `rig: ${JSON.stringify(got.compaction)}`);
    const want = `${docsTotal - docsShown} of ${docsTotal} doc summaries omitted to fit ${budget}-token budget`;
    assert.ok(printed(got).includes(want), `missing ${JSON.stringify(want)} in\n${printed(got).slice(-400)}`);
  });

  await t.test("docs-omitted with none shown", () => {
    const input = flatFunctions(40, 240);
    const skeletonBytes = bytes(render(withoutDocs(input)));
    // The first budget the skeleton fits leaves less room than one 240-character doc.
    let budget = Math.floor(skeletonBytes / 4) - 1;
    let got;
    do {
      budget += 1;
      got = applyOutlineBudget(clone(input), budgetArgs(budget));
    } while ((got.compaction?.stage !== "docs-omitted" || got.truncated) && budget * 4 < skeletonBytes + 200);
    assert.ok(got.compaction?.stage === "docs-omitted" && !got.truncated, `rig: ${JSON.stringify(got.compaction)}`);
    assert.strictEqual(got.compaction.docsShown, 0);
    assert.strictEqual(got.compaction.docsTotal, 40);
    assert.match(printed(got), /doc summaries omitted/);
    assert.doesNotMatch(printed(got), /\d+ of \d+ doc summaries/);
  });

  await t.test("depth-collapsed", () => {
    const tree = classTree();
    const budget = Math.ceil(bytes(render(collapsed(tree))) / 4) + 200;
    const got = applyOutlineBudget(clone(tree), budgetArgs(budget));
    const { stage, docsShown, docsTotal } = got.compaction ?? {};
    assert.ok(
      stage === "depth-collapsed" && docsShown > 0 && docsShown < docsTotal,
      `rig: ${JSON.stringify(got.compaction)}`,
    );
    const want = `80 depth-2 members collapsed, ${docsTotal - docsShown} of ${docsTotal} doc summaries omitted`;
    assert.ok(printed(got).includes(want), `missing ${JSON.stringify(want)} in\n${printed(got).slice(-400)}`);
  });
});

test("P2.6 an explicit budget keeps docs whole, drops trailing symbols and adds no fields", async () => {
  const { applyOutlineBudget } = api();
  const render = makeRenderer(await outlineBase());
  for (const input of [flatFunctions(40), classTree()]) {
    const fullTokens = Math.ceil(bytes(render(input)) / 4);
    for (const share of [0.2, 0.5, 0.8]) {
      const got = applyOutlineBudget(
        clone(input),
        budgetArgs(Math.floor(fullTokens * share), { budgetSpecified: true }),
      );
      assert.strictEqual(got.compaction, undefined);
      assert.strictEqual(got.truncated, true);
      assert.strictEqual(got.symbols.length + got.omittedCount, input.length);
      assert.deepStrictEqual(clone(got.symbols), input.slice(0, got.symbols.length));
    }
    const unlimited = applyOutlineBudget(clone(input), budgetArgs(0, { budgetSpecified: true }));
    assert.deepStrictEqual(clone(unlimited.symbols), input);
    assert.strictEqual(unlimited.compaction, undefined);
  }
});

// ---------------------------------------------------------------------------
// P2 properties over random trees
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCase(seed) {
  const rnd = mulberry32(seed);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  // An explicit --depth 3 is the only way depth-3 symbols reach the budget step.
  const depthSpecified = rnd() < 0.4;
  const maxDepth = depthSpecified ? 3 : 2;
  const alphabet = [..."abcdefghij klmnop", "é", "漢", "\u{1F600}"];
  let id = 0;

  const make = (depth) => {
    const name = `sym_${id++}_`;
    const container = depth < maxDepth && rnd() < 0.4;
    const options = { exported: rnd() < 0.6, pad: int(1, 50), kind: container ? "class" : "function" };
    if (rnd() < 0.75) {
      const body = Array.from({ length: int(4, 200) }, () => alphabet[int(0, alphabet.length - 1)]);
      options.doc = `D${body.join("")}.`;
    }
    const made = symbol(name, options);
    if (container) made.children = Array.from({ length: int(1, 5) }, () => make(depth + 1));
    return made;
  };

  nextLine = 1;
  const symbols = Array.from({ length: int(4, 28) }, () => make(1));
  return { symbols, options: { depth: maxDepth, depthSpecified }, share: rnd() };
}

test("P2.1-P2.4 property: docs cost no symbol, stay in the ceiling, come back whole and fill greedily", async () => {
  const { applyOutlineBudget } = api();
  const render = makeRenderer(await outlineBase());
  const seen = { "docs-omitted": 0, "depth-collapsed": 0, truncated: 0, partial: 0, skippedThenShown: 0 };

  for (let seed = 1; seed <= 200; seed += 1) {
    const { symbols: input, options, share } = randomCase(seed);
    const bare = withoutDocs(input);
    const bareText = render(bare);
    for (const s of flat(bare)) {
      assert.ok(bareText.includes(s.name), `rig: seed ${seed}, formatter must print ${s.name}`);
    }

    // From well under the skeleton to just over the documented size.
    const low = bytes(bareText) * 0.3;
    const high = bytes(render(input)) * 1.05;
    const budget = Math.max(1, Math.floor((low + share * (high - low)) / 4));
    const ceiling = budget * 4;
    const ctx = `seed ${seed}, budget ${budget}`;

    const got = applyOutlineBudget(clone(input), budgetArgs(budget, options));
    const control = applyOutlineBudget(clone(bare), budgetArgs(budget, options));

    // Docs never cost a symbol, a signature, a span or a childCount.
    assert.deepStrictEqual(withoutDocs(got.symbols), withoutDocs(control.symbols), ctx);
    assert.strictEqual(got.truncated, control.truncated, ctx);
    assert.strictEqual(got.omittedCount, control.omittedCount, ctx);

    const stage = got.compaction?.stage;
    if (stage !== "docs-omitted" && stage !== "depth-collapsed") continue;

    const original = docsByName(input);
    const shown = docsByName(got.symbols);
    for (const [name, doc] of shown) {
      assert.strictEqual(doc, original.get(name), `${ctx}: ${name} must be whole`);
    }
    const candidates = fillOrder(got.symbols).filter((name) => original.has(name));
    if (candidates.length > 0 && shown.size === candidates.length && got.compaction?.stage !== "depth-collapsed") {
      assert.strictEqual(got.compaction, undefined, `${ctx}: no docs left out, so no notice`);
    } else if (candidates.length > 0) {
      assert.strictEqual(got.compaction.docsTotal, candidates.length, ctx);
      assert.strictEqual(got.compaction.docsShown, shown.size, ctx);
    } else {
      assert.strictEqual(got.compaction.docsTotal, undefined, ctx);
      assert.strictEqual(got.compaction.docsShown, undefined, ctx);
    }

    if (shown.size > 0) {
      const used = bytes(render(got.symbols));
      assert.ok(used <= ceiling, `${ctx}: ${used} bytes over ${ceiling}`);
    }

    // A skipped doc really did not fit. One byte of slack: the contract does not
    // say whether the last line's newline counts.
    for (const name of candidates) {
      if (shown.has(name)) continue;
      const more = clone(got.symbols);
      flat(more).find((s) => s.name === name).doc = original.get(name);
      const size = bytes(render(more));
      assert.ok(size + 1 > ceiling, `${ctx}: ${name} was skipped but ${size} bytes fit in ${ceiling}`);
    }

    // The exact choice, under either reading of that newline.
    const skeleton = withoutDocs(got.symbols);
    const names = JSON.stringify([...shown.keys()].sort());
    const allowed = [ceiling, ceiling - 1].map((c) =>
      JSON.stringify(replayFill(render, skeleton, original, c).sort()),
    );
    assert.ok(allowed.includes(names), `${ctx}: shown ${names}, expected ${allowed[0]}`);

    seen[stage] += 1;
    if (got.truncated) seen.truncated += 1;
    if (shown.size > 0 && shown.size < candidates.length) seen.partial += 1;
    const firstSkipped = candidates.findIndex((name) => !shown.has(name));
    if (firstSkipped >= 0 && candidates.slice(firstSkipped).some((name) => shown.has(name))) {
      seen.skippedThenShown += 1;
    }
  }

  for (const [what, count] of Object.entries(seen)) {
    assert.ok(count >= 3, `rig: the generator reached "${what}" only ${count} times: ${JSON.stringify(seen)}`);
  }
});

// ===========================================================================
// CLI sandbox
// ===========================================================================

function runC80(args, { cwd, runtimeDir, timeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "600000",
        C80_AGENT_ID: "v99-oracle",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createSandbox(files) {
  assert.ok(fs.existsSync(C80_BIN), `rig: built CLI missing at ${C80_BIN}`);
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `rig: typescript missing at ${TYPESCRIPT_DIR}`);
  const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80v99-")));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"), "dir");
  spawnSync("git", ["init", "-q"], { cwd: ws, timeout: 10_000 });
  const all = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true, skipLibCheck: true },
      include: ["src/**/*.ts"],
    }),
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }

  const run = (args) => runC80(args, { cwd: ws, runtimeDir });
  const sb = {
    async text(...args) {
      const res = await run(args);
      assert.strictEqual(res.status, 0, `c80 ${args.join(" ")}\n${res.stdout}\n${res.stderr}`);
      return res.stdout;
    },
    async json(...args) {
      const envelope = JSON.parse(await sb.text(...args, "--json"));
      assert.strictEqual(envelope.ok, true, `c80 ${args.join(" ")}: ${JSON.stringify(envelope)}`);
      return envelope.result;
    },
    async cleanup() {
      if (!activeSandboxes.delete(sb)) return;
      let pid;
      try {
        pid = JSON.parse((await run(["status", "--root", ws, "--json"])).stdout).result?.pid;
      } catch {
        // no daemon to track
      }
      await run(["stop", "--root", ws, "--json"]).catch(() => {});
      if (Number.isInteger(pid)) {
        for (let i = 0; i < 50 && isAlive(pid); i += 1) await new Promise((r) => setTimeout(r, 100));
        if (isAlive(pid)) process.kill(pid, "SIGKILL");
      }
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
  activeSandboxes.add(sb);
  return sb;
}

// ===========================================================================
// P2.7
// ===========================================================================

// Three equal files of 24 functions. The skeletons should take about 6,500 bytes, so
// they fit both ceilings, while even 60-character docs on all 72 functions do not.
// The nodocs_ twin has a blank line where each comment was, so spans match.
const TURN_FILES = ["aa", "bb", "cc"];
const FNS_PER_FILE = 24;
const turnFn = (file, i) => `${file}_pipeline_stage_${String(i).padStart(2, "0")}`;
const turnDoc = (file, i) =>
  `Doc ${file}${String(i).padStart(2, "0")} validates the shard payload and then computes a stable routing key for every active replica in the set.`;

function turnFixture() {
  const files = {};
  for (const file of TURN_FILES) {
    for (const documented of [true, false]) {
      const lines = [];
      for (let i = 0; i < FNS_PER_FILE; i += 1) {
        lines.push(
          documented ? `/** ${turnDoc(file, i)} */` : "",
          `export function ${turnFn(file, i)}(value: string, count: number): number {`,
          `  return value.length + count + ${i};`,
          "}",
        );
      }
      files[`src/${documented ? "withdoc" : "nodocs_"}/${file}.ts`] = `${lines.join("\n")}\n`;
    }
  }
  // Large enough that a directory outline falls back to grouped one-line summaries.
  for (let f = 0; f < 25; f += 1) {
    const lines = [];
    for (let i = 0; i < 10; i += 1) {
      lines.push(`/** Grouped helper doc ${f}.${i} for the shard. */`);
      lines.push(`export function grouped_${f}_${i}(arg: string): number { return arg.length + ${i}; }`);
    }
    files[`src/many/mod_${String(f).padStart(2, "0")}.ts`] = `${lines.join("\n")}\n`;
  }
  return files;
}

test("P2.7 batch and directory outlines fill what every file's skeleton leaves", async (t) => {
  const sb = createSandbox(turnFixture());
  try {
    const paths = (dir) => TURN_FILES.map((f) => `src/${dir}/${f}.ts`);
    const items = async (dir) => (await sb.json("outline", ...paths(dir))).results.map((r) => r.result);

    await t.test("batch: no symbol lost, docs whole, files take turns, within 8,000 bytes", async () => {
      const render = makeRenderer(await outlineBase());
      const documented = await items("withdoc");
      const bare = await items("nodocs_");

      const names = (r) => flat(r.symbols).map((s) => s.name);
      assert.deepStrictEqual(documented.map(names), bare.map(names), "docs must not change which symbols show");
      assert.deepStrictEqual(
        documented.map((r) => r.omittedCount),
        bare.map((r) => r.omittedCount),
      );

      const counts = documented.map((r, f) => {
        assert.strictEqual(r.compaction?.stage, "docs-omitted", `rig: stage of ${TURN_FILES[f]}`);
        const shown = docsByName(r.symbols);
        for (let i = 0; i < FNS_PER_FILE; i += 1) {
          const name = turnFn(TURN_FILES[f], i);
          if (shown.has(name)) assert.strictEqual(shown.get(name), turnDoc(TURN_FILES[f], i), name);
        }
        assert.strictEqual(r.compaction.docsTotal, names(r).length);
        assert.strictEqual(r.compaction.docsShown, shown.size);
        return shown.size;
      });
      assert.ok(Math.min(...counts) >= 1, `every file must get a doc: ${counts}`);
      assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `equal files taking turns: ${counts}`);

      const total = documented.reduce((sum, r) => sum + bytes(render(r.symbols)), 0);
      assert.ok(total <= BATCH_CEILING_BYTES, `${total} bytes of symbols in the batch`);
    });

    await t.test("batch text prints the same docs as the JSON", async () => {
      const text = await sb.text("outline", ...paths("withdoc"));
      const shown = new Set((await items("withdoc")).flatMap((r) => [...docsByName(r.symbols).values()]));
      for (const file of TURN_FILES) {
        for (let i = 0; i < FNS_PER_FILE; i += 1) {
          const doc = turnDoc(file, i);
          assert.strictEqual(text.includes(doc), shown.has(doc), `${file} ${i}`);
        }
      }
    });

    await t.test("directory: no symbol lost, docs whole, files take turns, within 9,500 bytes", async () => {
      const documented = await sb.text("outline", "src/withdoc");
      const bare = await sb.text("outline", "src/nodocs_");
      assert.ok(bytes(documented) <= DIRECTORY_CEILING_BYTES, `${bytes(documented)} bytes`);

      let listed = 0;
      const counts = TURN_FILES.map((file) => {
        let shown = 0;
        for (let i = 0; i < FNS_PER_FILE; i += 1) {
          const name = turnFn(file, i);
          if (bare.includes(name)) {
            listed += 1;
            assert.ok(documented.includes(name), `${name} shows without docs and is lost with them`);
          }
          const doc = turnDoc(file, i);
          if (documented.includes(doc.slice(0, 20))) {
            assert.ok(documented.includes(doc), `${name}: a restored doc must be whole`);
            shown += 1;
          }
        }
        return shown;
      });
      assert.doesNotMatch(bare, /grouped summaries/i, "rig: this directory must print symbol lines");
      assert.strictEqual(listed, TURN_FILES.length * FNS_PER_FILE, "rig: the undocumented twin must list every symbol");
      assert.ok(bytes(bare) <= DIRECTORY_CEILING_BYTES - 1_000, `rig: ${bytes(bare)} bytes leave no room for docs`);
      assert.ok(Math.min(...counts) >= 1, `every file must get a doc: ${counts}`);
      assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `equal files taking turns: ${counts}`);
    });

    await t.test("directory in grouped one-line summaries gets no fill", async () => {
      const text = await sb.text("outline", "src/many");
      assert.match(text, /grouped summaries/i, "rig: 25 files must fall back to grouped summaries");
      assert.ok(!text.includes("Grouped helper doc"), "grouped summaries must not carry docs");
      assert.ok(bytes(text) <= DIRECTORY_CEILING_BYTES, `${bytes(text)} bytes`);
    });
  } finally {
    await sb.cleanup();
  }
});

// ===========================================================================
// P3
// ===========================================================================

// These docs are all the same length. A comment line ("// " and a newline) and a line
// tail ("  // ") then cost within a byte of each other, so spare bytes map to a doc count.
// The keys are in the order P3.4 gives.
const EVEN_DOCS = {
  EvenRoot: "Root type summary text.",
  even_a: "Root field a, the text.",
  even_b: "Root field b, the text.",
  even_c: "Root field c, the text.",
  even_child: "Root field d, the text.",
  EvenChild: "Child type summary txt.",
  leaf_a: "Leaf field a, the text.",
  leaf_b: "Leaf field b, the text.",
};
const SKIP_LONG_DOC = sizedDoc("Long", 230);

const SHAPE_SOURCE = `/** A customer order. */
export interface Order {
  /** Stable order key. */
  order_id: string;
  /**
   * Who pays for it,
   * even for gifts. Never shown to the courier.
   */
  customer: Customer;
  plain_total: number;
  /**
   * Set once shipped. The courier
   * fills it in.
   */
  shipped_at: string;
}

/** The paying party. */
export interface Customer {
  /** Name on the invoice. */
  display_name: string;
  plain_age: number;
}

/** Where an order stands. */
export enum OrderState {
  /** Not paid yet. */
  Open = "open",
  Closed = "closed",
}

export interface Bare {
  bare_one: string;
  bare_two: number;
}

/** Pair of sides. */
export interface OneLine { left_side: number; right_side: number }

/** ${EVEN_DOCS.EvenRoot} */
export interface EvenRoot {
  /** ${EVEN_DOCS.even_a} */
  even_a: string;
  /** ${EVEN_DOCS.even_b} */
  even_b: string;
  /** ${EVEN_DOCS.even_c} */
  even_c: string;
  /** ${EVEN_DOCS.even_child} */
  even_child: EvenChild;
}

/** ${EVEN_DOCS.EvenChild} */
export interface EvenChild {
  /** ${EVEN_DOCS.leaf_a} */
  leaf_a: string;
  /** ${EVEN_DOCS.leaf_b} */
  leaf_b: string;
}

/** ${SKIP_LONG_DOC} */
export interface SkipRoot {
  /** Short one. */
  skip_a: string;
  /** Short two. */
  skip_b: string;
}
`;

/** Drops comment lines and line tails. The fixtures print no other "// ". */
const stripComments = (text) =>
  text
    .split("\n")
    .filter((line) => !/^\s*\/\/ /.test(line))
    .map((line) => line.replace(/ {2}\/\/ .*$/, ""))
    .join("\n");

function lineWith(text, needle) {
  const hits = text.split("\n").filter((l) => stripComments(l).includes(needle));
  assert.strictEqual(hits.length, 1, `rig: one printed line with ${needle} in\n${text}`);
  return hits[0];
}

const defOf = (result, name) => {
  const hit = result.defs.find((d) => d.name === name);
  assert.ok(hit, `rig: ${name} must be printed, got ${result.defs.map((d) => d.name)}`);
  return hit.def;
};

function assertOnlyCommentsAdded(docs, plain, ctx) {
  assert.strictEqual(stripComments(docs.block), plain.block, `${ctx}: block`);
  assert.deepStrictEqual(
    docs.defs.map((d) => ({ name: d.name, def: stripComments(d.def) })),
    plain.defs.map((d) => ({ name: d.name, def: d.def })),
    `${ctx}: defs`,
  );
  assert.deepStrictEqual(docs.dropped, plain.dropped, `${ctx}: dropped`);
}

test("P3 c80 shape docs on TypeScript", async (t) => {
  const sb = createSandbox({ "src/models.ts": SHAPE_SOURCE });
  // Docs are the default; a call that does not ask for WITH_DOCS is the --no-doc control.
  const WITH_DOCS = Symbol("docs");
  const cliFlags = (flags) =>
    flags.includes(WITH_DOCS) ? flags.filter((flag) => flag !== WITH_DOCS) : [...flags, "--no-doc"];
  const shape = (types, ...flags) => sb.json("shape", ...types, "--lang", "typescript", ...cliFlags(flags));
  const shapeText = (types, ...flags) => sb.text("shape", ...types, "--lang", "typescript", ...cliFlags(flags));
  try {
    await t.test("P3.1 without the flag no doc text is printed", async () => {
      const text = await shapeText(["Order"]);
      assert.ok(text.includes("order_id"), `rig: fields must print\n${text}`);
      for (const words of ["A customer order", "Stable order key", "Who pays", "paying party"]) {
        assert.ok(!text.includes(words), `default output must not carry ${JSON.stringify(words)}`);
      }
      const plain = await shape(["Order"]);
      assert.strictEqual(stripComments(plain.block), plain.block, "rig: default output has no comments");
    });

    await t.test("P3.2 type doc above the definition, field docs at line ends", async () => {
      const plain = await shape(["Order"]);
      const docs = await shape(["Order"], WITH_DOCS);
      for (const [type, summary] of [
        ["Order", "A customer order."],
        ["Customer", "The paying party."],
      ]) {
        const [first, second] = defOf(docs, type).split("\n");
        assert.strictEqual(first, `// ${summary}`);
        assert.strictEqual(second, defOf(plain, type).split("\n")[0]);
      }
      for (const [type, field, summary] of [
        ["Order", "order_id", "Stable order key."],
        ["Order", "customer", "Who pays for it, even for gifts."],
        ["Order", "shipped_at", "Set once shipped."],
        ["Customer", "display_name", "Name on the invoice."],
      ]) {
        const before = lineWith(defOf(plain, type), field);
        assert.strictEqual(lineWith(defOf(docs, type), field), `${before}  // ${summary}`);
      }
      for (const [type, field] of [
        ["Order", "plain_total"],
        ["Customer", "plain_age"],
      ]) {
        assert.strictEqual(lineWith(defOf(docs, type), field), lineWith(defOf(plain, type), field));
      }
    });

    await t.test("P3.2 enum variants", async () => {
      const before = defOf(await shape(["OrderState"]), "OrderState");
      const after = defOf(await shape(["OrderState"], WITH_DOCS), "OrderState");
      assert.strictEqual(after.split("\n")[0], "// Where an order stands.");
      assert.strictEqual(lineWith(after, "Open"), `${lineWith(before, "Open")}  // Not paid yet.`);
      assert.strictEqual(lineWith(after, "Closed"), lineWith(before, "Closed"));
    });

    await t.test("P3.2 a one-line type gets its own doc and no field docs", async () => {
      const before = defOf(await shape(["OneLine"]), "OneLine");
      const after = defOf(await shape(["OneLine"], WITH_DOCS), "OneLine");
      assert.ok(before.includes("right_side"), `rig: fields must print\n${before}`);
      assert.strictEqual(after, `// Pair of sides.\n${before}`);
    });

    await t.test("P3.2 an undocumented type prints exactly as without the flag", async () => {
      assert.strictEqual(await shapeText(["Bare"], WITH_DOCS), await shapeText(["Bare"]));
    });

    await t.test("P3.3 at any budget docs only use what is left", async () => {
      for (const type of ["Order", "EvenRoot", "SkipRoot"]) {
        for (const budget of [0, 20, 30, 45, 60, 80, 110, 150, 1000]) {
          const flags = ["--budget", String(budget)];
          const ctx = `${type} --budget ${budget}`;
          const plain = await shape([type], ...flags);
          const docs = await shape([type], ...flags, WITH_DOCS);
          assertOnlyCommentsAdded(docs, plain, ctx);
          if (budget > 0 && docs.block !== plain.block) {
            assert.ok(bytes(docs.block) <= budget * 4, `${ctx}: ${bytes(docs.block)} bytes`);
          }
        }
      }
    });

    await t.test("P3.4 the requested type, then its fields, then nested types", async () => {
      const plain = await shape(["EvenRoot"], "--budget", "0");
      defOf(plain, "EvenChild");
      const order = Object.values(EVEN_DOCS);
      assert.strictEqual(new Set(order.map((d) => d.length)).size, 1, "rig: docs of one length");
      const cost = order[0].length + 5;
      const seen = new Set();
      for (let k = 0; k <= order.length; k += 1) {
        const budget = Math.floor((bytes(plain.block) + k * cost + cost / 2) / 4);
        const docs = await shape(["EvenRoot"], "--budget", String(budget), WITH_DOCS);
        const shown = order.filter((d) => docs.block.includes(d));
        assert.deepStrictEqual(shown, order.slice(0, shown.length), `--budget ${budget}: docs out of order`);
        seen.add(shown.length);
      }
      assert.ok(
        [...seen].filter((n) => n > 0 && n < order.length).length >= 3,
        `rig: budgets must show partial sets, got counts ${[...seen]}`,
      );
    });

    await t.test("P3.4 a doc that does not fit is skipped", async () => {
      const plain = await shape(["SkipRoot"], "--budget", "0");
      const budget = Math.ceil((bytes(plain.block) + 120) / 4);
      const docs = await shape(["SkipRoot"], "--budget", String(budget), WITH_DOCS);
      assert.ok(!docs.block.includes("Long x"), "a 230-byte doc cannot fit in about 120 bytes");
      assert.ok(docs.block.includes("Short one."), `the first field doc must be tried:\n${docs.block}`);
      const roomy = await shape(["SkipRoot"], "--budget", "0", WITH_DOCS);
      assert.ok(roomy.block.includes(SKIP_LONG_DOC), "with room the long doc shows whole");
    });

    await t.test("P3.5 one type: JSON defs, JSON block and text all carry the docs", async () => {
      const plain = await shape(["Order"]);
      const docs = await shape(["Order"], WITH_DOCS);
      const text = await shapeText(["Order"], WITH_DOCS);
      assertOnlyCommentsAdded(docs, plain, "Order");
      assert.strictEqual(stripComments(text), await shapeText(["Order"]));
      for (const summary of ["// A customer order.", "  // Stable order key.", "// The paying party."]) {
        assert.ok(docs.defs.some((d) => d.def.includes(summary)), `defs: ${summary}`);
        assert.ok(docs.block.includes(summary), `block: ${summary}`);
        assert.ok(text.includes(summary), `text: ${summary}`);
      }
    });

    await t.test("P3.5 a batch: every item carries its docs", async () => {
      const types = ["Customer", "OrderState", "Bare"];
      const plain = await shape(types);
      const docs = await shape(types, WITH_DOCS);
      const text = await shapeText(types, WITH_DOCS);
      assert.strictEqual(docs.results.length, types.length);
      docs.results.forEach((item, i) => {
        assertOnlyCommentsAdded(item.result, plain.results[i].result, types[i]);
      });
      assert.strictEqual(stripComments(text), await shapeText(types));
      for (const [i, summary] of [
        [0, "// The paying party."],
        [1, "// Where an order stands."],
      ]) {
        const { result } = docs.results[i];
        assert.ok(defOf(result, types[i]).includes(summary), `defs: ${summary}`);
        assert.ok(result.block.includes(summary), `block: ${summary}`);
        assert.ok(text.includes(summary), `text: ${summary}`);
      }
    });

    await t.test("P3.6 c80 --help lists shape --no-doc", async () => {
      assert.match(await sb.text("--help"), /shape .*\[--no-doc\]/);
    });
  } finally {
    await sb.cleanup();
  }
});
