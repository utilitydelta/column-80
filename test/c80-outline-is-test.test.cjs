"use strict";
// `c80 outline --comments`: `isTest` follows the rules of `--no-tests`, asked about each symbol's `defLine`.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { bundleCore } = require("./.blind-util.cjs");
const { mod, cleanup } = bundleCore("c80-outline-is-test", 'export * from "../src/cli/outlineCore";\nexport { isTestReferenceSite } from "../src/cli/testSite";\n');

// The workspace sits below a folder called `tests`, which must not count.
const above = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-is-test-")));
const root = path.join(above, "tests", "ws");
fs.mkdirSync(root, { recursive: true });
test.after(() => {
  cleanup();
  fs.rmSync(above, { recursive: true, force: true });
});

/** One symbol per declaration in the text, nested by indentation, as a language server would report them. */
function symbolsOf(text) {
  const lines = text.split("\n");
  const top = [];
  const open = [];
  for (const [at, line] of lines.entries()) {
    const found = /\b(mod|class|fn|func|function|def|void)\s+(\w+)/.exec(line);
    if (found === null || /^\s*(?:\/\/|#)/.test(line)) continue;
    const indent = line.search(/\S/);
    let end = at;
    while (end + 1 < lines.length && (lines[end + 1].trim() === "" || lines[end + 1].search(/\S/) > indent)) end += 1;
    if (/^\s*\}/.test(lines[end + 1] ?? "")) end += 1;
    const character = line.indexOf(found[2], found.index + found[1].length);
    const symbol = {
      name: found[2],
      kind: found[1] === "mod" ? 2 : found[1] === "class" ? 5 : 12,
      range: { start: { line: at, character: indent }, end: { line: end, character: lines[end].length } },
      selectionRange: { start: { line: at, character }, end: { line: at, character: character + found[2].length } },
      children: [],
    };
    while (open.length > 0 && open.at(-1).indent >= indent) open.pop();
    (open.at(-1)?.symbol.children ?? top).push(symbol);
    open.push({ indent, symbol });
  }
  return top;
}

const flat = (symbols) => symbols.flatMap((s) => [s, ...flat(s.children ?? [])]);

async function outline(languageId, name, text, opts = { comments: true }) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const outcome = await mod.outlineWithExtractor(
    { documentSymbols: async () => symbolsOf(text) },
    { file, languageId, exportedOnly: false, depth: 6, budget: 0, workspaceRoot: root, ...opts },
  );
  assert.equal(outcome.status, "ok");
  return { file, symbols: outcome.result.symbols };
}

const RUST = [
  "fn real() {}", "", "#[cfg(test)]", "fn helper() {}", "", "#[cfg(not(test))]", "fn shipped() {}", "",
  "mod outer {", "    fn kept() {}", "    #[cfg(test)]", "    mod tests {", "        fn setup() {}", "        #[test]", "        fn checks() {}", "    }", "}", "",
  "// #[cfg(test)]", "fn after_comment() {}",
].join("\n");
const CSHARP = [
  "class Queue", "{", "    void Push() { }", "}", "class Checks", "{", "    void Helper() { }", "    [Fact]", "    void Pushes() { }", "}",
  "[TestClass]", "class Suite", "{", "    void Setup() { }", "}",
].join("\n");
const PLAIN = { go: "func Real() {}\nfunc TestLike() {}", typescript: "function real() {}", javascript: "function real() {}", python: "def real(): pass\ndef test_like(): pass" };

const ROWS = [
  ["rust", "src/lib.rs", RUST, ["helper", "tests", "setup", "checks"]],
  ["rust", "src/queue/tests/push.rs", "fn real() {}", ["real"]],
  ["rust", "src/tests.rs", "fn real() {}", ["real"]],
  ["rust", "src/contests.rs", "fn real() {}", []],
  ["csharp", "src/Queue.cs", CSHARP, ["Pushes", "Suite", "Setup"]],
  ["csharp", "Queue.Tests/Helper.cs", "class Helper\n{\n    void Make() { }\n}", ["Helper", "Make"]],
  ["go", "queue.go", PLAIN.go, []],
  ["go", "queue_test.go", PLAIN.go, ["Real", "TestLike"]],
  ["typescript", "src/queue.ts", PLAIN.typescript, []],
  ["typescript", "src/queue.test.ts", PLAIN.typescript, ["real"]],
  ["javascript", "spec/queue.js", PLAIN.javascript, ["real"]],
  ["python", "queue.py", PLAIN.python, []],
  ["python", "test_queue.py", PLAIN.python, ["real", "test_like"]],
];
for (const [languageId, name, text, expected] of ROWS) {
  test(`${name}: ${expected.length === 0 ? "nothing" : expected.join(", ")} marked`, async () => {
    const { file, symbols } = await outline(languageId, name, text);
    const all = flat(symbols);
    assert.equal(all.length, flat(symbolsOf(text)).length, "every declaration is outlined");
    assert.deepEqual(all.filter((s) => s.isTest === true).map((s) => s.name), expected);
    assert.ok(all.every((s) => s.isTest === true || !("isTest" in s)), "absent, never false");
    for (const s of all) {
      const asked = { languageId, filePath: file, workspaceRoot: root, inWorkspace: true, lines: text.split("\n"), line0: s.defLine - 1 };
      assert.equal(s.isTest === true, mod.isTestReferenceSite(asked), `${s.qualifiedName} differs from --no-tests`);
    }
  });
}

test("a re-export in a test file is marked", async () => {
  const { symbols } = await outline("typescript", "test/index.ts", 'export { a } from "./a";\n');
  assert.deepEqual(symbols.map((s) => [s.kind, s.isTest]), [["reexport", true]]);
});

test("--match keeps the marks", async () => {
  const { symbols } = await outline("rust", "src/lib.rs", RUST, { comments: true, match: "checks|real" });
  assert.deepEqual(flat(symbols).filter((s) => /checks|real/.test(s.name)).map((s) => [s.name, s.isTest]), [["real", undefined], ["checks", true]]);
});

test("--exported keeps the marks", async () => {
  const text = "pub fn real() {}\nfn hidden() {}\n#[cfg(test)]\npub fn helper() {}";
  const { symbols } = await outline("rust", "src/lib.rs", text, { comments: true, exportedOnly: true });
  assert.deepEqual(symbols.map((s) => [s.name, s.isTest]), [["real", undefined], ["helper", true]]);
});

test("without --comments nothing is marked", async () => {
  const { symbols } = await outline("rust", "src/tests.rs", RUST, {});
  assert.ok(flat(symbols).length > 5 && flat(symbols).every((s) => !("isTest" in s)));
});
