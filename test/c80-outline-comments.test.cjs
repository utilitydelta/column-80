"use strict";
// `c80 outline --comments`: whole doc text and body-depth comments for indexing tools.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");
const { mod, cleanup } = bundleCore("c80-outline-comments", 'export * from "../src/cli/outlineCore";\n');

const REPO_ROOT = path.resolve(__dirname, "..");
const BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-outline-comments-")));
const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-oc-rt-")));
const env = { ...process.env, C80_RUNTIME_DIR: runtimeDir };
test.after(() => {
  cleanup();
  if (fs.existsSync(BIN)) spawnSync(process.execPath, [BIN, "stop", "--root", dir], { env, timeout: 15000 });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(runtimeDir, { recursive: true, force: true });
});

const KIND = { method: 6, ctor: 9, function: 12, struct: 23 };
const EXT = { rust: "rs", typescript: "ts", javascript: "js", go: "go", python: "py", csharp: "cs" };
let files = 0;

/** Outline one declaration named `f` that starts on the first line containing `decl` and runs to the end. */
async function outlineOne(languageId, text, decl, opts = {}) {
  const lines = text.split("\n");
  const def = lines.findIndex((l) => l.includes(decl));
  const col = lines[def].indexOf(opts.name ?? "f(");
  const file = path.join(dir, `one${files++}.${EXT[languageId]}`);
  fs.writeFileSync(file, text);
  const symbol = {
    name: "f",
    kind: opts.kind ?? KIND.function,
    range: { start: { line: opts.start ?? def, character: 0 }, end: { line: lines.length - 1, character: lines.at(-1).length } },
    selectionRange: { start: { line: def, character: col }, end: { line: def, character: col + 1 } },
    children: [],
  };
  const outcome = await mod.outlineWithExtractor(
    { documentSymbols: async () => [symbol] },
    { file, languageId, exportedOnly: false, depth: 2, budget: 0, ...(opts.off ? {} : { comments: true }) },
  );
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.result.symbols.length, 1);
  return outcome.result.symbols[0];
}

const ROWS = [
  {
    name: "rust: paragraphs, attributes between, nested comments, a deref write",
    lang: "rust",
    decl: "pub fn f",
    text: [
      "/// Marks the slot. Twice is fine.", "///", "/// # Panics", "/// When `slot` is gone:", "///     f(1)",
      "#[inline]", '#[cfg(feature = "a{")]', "pub fn f(slot: &mut u32) {",
      '    let url = "http://x";', "    // step one", "    *slot |= MARK;", "    /* step", "     * two */",
      "    if *slot > 1 {", "        // nested", "    }", "    let c = |x| {", "        // closure", "        x", "    };", "}",
    ],
    docText: "Marks the slot. Twice is fine.\n\n# Panics\nWhen `slot` is gone:\n    f(1)",
    doc: "Marks the slot. Twice is fine.",
    bodyComments: ["step one", "step", "two"],
  },
  {
    name: "typescript: JSDoc with tags, a decorator between",
    lang: "typescript",
    decl: "  f(a",
    kind: KIND.method,
    text: [
      "/**", " * Reads it.", " *", " * Second paragraph,", " *   indented.", " * @param a the a", " */", "@Dec({ a: 1 })",
      "  f(a: string): (p: string) => { b: string } | undefined {", '    const u = "// not";', "    // one", "    return a.match(/[\"{]/)",
      "      ? undefined", "      : g;", "    // two", "  }",
    ],
    docText: "Reads it.\n\nSecond paragraph,\n  indented.\n@param a the a",
    doc: "Reads it.",
    bodyComments: ["one", "two"],
  },
  {
    name: "typescript: a // run directly above stands in for JSDoc in docText only",
    lang: "typescript",
    decl: "function f",
    text: ["// a heading, not a doc", "", "// Reads it.", "//", "// Then more.", "// eslint-disable-next-line x", "function f() {}"],
    docText: "Reads it.\n\nThen more.",
  },
  {
    name: "typescript: JSDoc wins over a // run",
    lang: "typescript",
    decl: "function f",
    text: ["/** The doc. */", "// a note", "function f() {}"],
    docText: "The doc.",
    doc: "The doc.",
  },
  {
    name: "typescript: a // run a blank line away is not attached",
    lang: "typescript",
    decl: "function f",
    text: ["// a heading", "", "function f() {}"],
  },
  {
    name: "javascript: a concise arrow",
    lang: "javascript",
    decl: "const f",
    nameAt: "f =",
    text: ["// Adds.", "const f = (a) =>", "  // carry", "  a + [", "    // nested", "    1,", "  ];"],
    docText: "Adds.",
    bodyComments: ["carry"],
  },
  {
    name: "typescript: a bodyless signature",
    lang: "typescript",
    decl: "f(a: string): void;",
    kind: KIND.method,
    text: ["/** Doc. */", "f(a: string): void;"],
    docText: "Doc.",
    doc: "Doc.",
  },
  {
    name: "go: directives dropped, a code sample kept",
    lang: "go",
    decl: "func f",
    text: [
      "// f reads it.", "//", "//\tf(1)", "//", "// Done.", "//go:noinline", "func f(v string) interface{} {",
      "\t// one", "\tfor {", "\t\t// nested", "\t}", '\ts := "// not"', "\t/* two */", "}",
    ],
    docText: "f reads it.\n\n\tf(1)\n\nDone.",
    doc: "f reads it.",
    bodyComments: ["one", "two"],
  },
  {
    name: "python: docstring once, a decorator above, nested comments out",
    lang: "python",
    decl: "def f",
    text: [
      "@dec(a)", "def f(a: int = 1) -> str:", '    """Reads it.', "", "    Args:", "        a: the # a.", '    """',
      "    # one", '    s = "# not"', "    if a:", "        # nested", "        pass", "    def g():", "        # inner", "        pass", "    # two", "    return s",
    ],
    docText: "Reads it.\n\nArgs:\n    a: the # a.",
    doc: "Reads it.",
    bodyComments: ["one", "two"],
  },
  {
    name: "c#: every XML section, an attribute between",
    lang: "csharp",
    decl: "public int f",
    kind: KIND.method,
    text: [
      "/// <summary>", "/// Reads <see cref=\"T:Head\"/> &amp; more.", "/// </summary>", '/// <param name="n">The n.</param>', "/// <returns>A count.</returns>",
      '[Obsolete("{")]', "public int f(int n)", "{", "    // one", '    var p = @"C:\\";', "    lock (p)", "    {", "        // nested", "    }", "    // two", "}",
    ],
    docText: "Reads Head & more.\n\nn: The n.\n\nA count.",
    doc: "Reads Head & more.",
    bodyComments: ["one", "two"],
  },
  {
    name: "c#: an expression body",
    lang: "csharp",
    decl: "int f(",
    kind: KIND.method,
    text: ["int f() =>", "    // one", "    Run(() => {", "        // nested", "        return 1;", "    });"],
    bodyComments: ["one"],
  },
];
for (const row of ROWS) {
  test(row.name, async () => {
    const text = row.text.join("\n");
    const opts = { kind: row.kind, name: row.nameAt };
    const on = await outlineOne(row.lang, text, row.decl, opts);
    assert.deepEqual(
      { doc: on.doc, docText: on.docText, bodyComments: on.bodyComments },
      { doc: row.doc, docText: row.docText, bodyComments: row.bodyComments },
    );
    for (const field of ["docText", "bodyComments"]) assert.equal(field in on, row[field] !== undefined, `${field} is omitted when empty`);
    // Without the flag: the same symbol minus the two fields.
    const { docText: _d, bodyComments: _b, ...rest } = on;
    assert.deepEqual(await outlineOne(row.lang, text, row.decl, { ...opts, off: true }), rest);
  });
}

test("docText has no length cap, and only callables carry bodyComments", async () => {
  const long = Array.from({ length: 150 }, (_, i) => `/// Line ${i} of a long doc comment.`);
  const text = [...long, "pub struct f(", "    // not a body", "    u32", ");"].join("\n");
  const sym = await outlineOne("rust", text, "pub struct", { kind: KIND.struct });
  assert.equal(sym.docText.split("\n").length, 150);
  assert.ok(sym.doc.length <= 240);
  assert.equal(sym.bodyComments, undefined);
});

test("pinned output without --comments", async () => {
  const { name: _n, ...sym } = await outlineOne("typescript", "/** Reads it. More\n * text. */\nexport function f(a: string): void {\n  // one\n}", "function f", { off: true });
  assert.equal(
    JSON.stringify(sym),
    '{"qualifiedName":"f","kind":"function","signature":"export function f(a: string): void","startLine":3,"endLine":5,"defLine":3,"exported":true,"doc":"Reads it."}',
  );
});

// ---------------------------------------------------------------------------
// Through the real CLI and daemon.
// ---------------------------------------------------------------------------

const run = (args) => {
  const out = spawnSync(process.execPath, [BIN, "outline", ...args, "--root", dir], { cwd: dir, env, encoding: "utf8", timeout: 120000, maxBuffer: 1 << 28 });
  return { code: out.status, stdout: out.stdout, stderr: out.stderr };
};
const skipCli = fs.existsSync(BIN) ? false : "dist/c80.cjs missing; run npm run build:cli";

test("usage errors", { skip: skipCli }, () => {
  const target = path.join(dir, "u.ts");
  fs.writeFileSync(target, "// Doc.\nexport function f() {}\n");
  const plain = run([target, "--comments"]);
  assert.equal(plain.code, 2);
  assert.match(plain.stderr, /--comments needs --json/);
  for (const [flags, message] of [
    [["--no-doc"], /--no-doc/],
    [["--budget", "500"], /--budget/],
  ]) {
    const { code, stdout } = run([target, "--comments", "--json", ...flags]);
    assert.equal(code, 2);
    const { ok, error } = JSON.parse(stdout);
    assert.equal(ok, false);
    assert.equal(error.code, "usage");
    assert.match(error.message, message);
  }
});

test("a whole directory over 5 MB arrives through a pipe with no file, symbol or comment missing", { skip: skipCli, timeout: 180000 }, async () => {
  const FILES = 70;
  const FUNCTIONS = 60;
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(dir, "node_modules"), "junction");
  fs.writeFileSync(path.join(dir, "tsconfig.json"), '{"compilerOptions":{"strict":true},"include":["big"]}');
  fs.mkdirSync(path.join(dir, "big"));
  const paragraph = "Reads the head of the queue and returns it to the caller. ".repeat(20);
  for (let i = 0; i < FILES; i++) {
    const text = Array.from(
      { length: FUNCTIONS },
      (_, j) => `/**\n * ${paragraph}\n *\n * End of f${i}_${j}.\n */\nexport function f${i}_${j}(): void {\n  // step ${j}\n}\n`,
    ).join("\n");
    fs.writeFileSync(path.join(dir, "big", `m${i}.ts`), text);
  }
  const child = spawn(process.execPath, [BIN, "outline", "big", "--all", "--json", "--comments", "--root", dir], { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
  const chunks = [];
  // A slow reader: the pipe fills and the writer has to wait.
  child.stdout.pause();
  setTimeout(() => child.stdout.resume(), 4000);
  child.stdout.on("data", (c) => chunks.push(c));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0);
  const raw = Buffer.concat(chunks);
  assert.ok(raw.length > 5 * 1024 * 1024, `${raw.length} bytes`);
  const { result } = JSON.parse(raw.toString("utf8"));
  assert.equal(result.totalFiles, FILES);
  assert.equal(result.omittedFiles, 0);
  assert.equal(result.results.length, FILES);
  for (const item of result.results) {
    assert.equal(item.ok, true, item.file);
    assert.equal(item.result.truncated, false);
    assert.equal(item.result.compaction, undefined);
    assert.equal(item.result.symbols.length, FUNCTIONS);
    for (const [j, s] of item.result.symbols.entries()) {
      assert.ok(s.docText.endsWith(`End of ${s.name}.`));
      assert.deepEqual(s.bodyComments, [`step ${j}`]);
    }
  }

  // The same tree without the flag keeps its cap and its budget, and one file is compacted.
  const capped = JSON.parse(run(["big", "--all", "--json"]).stdout).result;
  assert.equal(capped.omittedFiles, FILES - mod.DEFAULT_OUTLINE_DIR_MAX_FILES);
  const one = JSON.parse(run(["big/m0.ts", "--json"]).stdout).result;
  assert.ok(one.compaction !== undefined || one.truncated);
  const whole = JSON.parse(run(["big/m0.ts", "--json", "--comments", "--budget", "0"]).stdout).result;
  assert.equal(whole.symbols.filter((s) => s.docText !== undefined && s.doc !== undefined).length, FUNCTIONS);

  // A bad file in a batch reports its own status.
  const mixed = JSON.parse(run(["big/m0.ts", "big/gone.ts", "--json", "--comments"]).stdout).result.results;
  assert.deepEqual(mixed.map((r) => [r.ok, r.error?.code]), [[true, undefined], [false, "not-found"]]);
});

const hasRust = ["rust-analyzer", "cargo"].every((bin) => spawnSync(bin, ["--version"], { stdio: "ignore" }).status === 0);
test("rust: a method three levels deep needs --depth, on a file and on a directory", { skip: skipCli || (hasRust ? false : "rust-analyzer or cargo not installed"), timeout: 180000 }, (t) => {
  const crate = path.join(dir, "crate");
  fs.mkdirSync(path.join(crate, "src"), { recursive: true });
  fs.writeFileSync(path.join(crate, "Cargo.toml"), '[package]\nname = "nested"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\n');
  fs.writeFileSync(
    path.join(crate, "src", "lib.rs"),
    [
      "mod queue {", "    pub struct Head(u32);", "    impl Head {", "        /// Reads the head.", "        ///", "        /// Never blocks.",
      "        fn read(&self) -> u32 {", "            // step one", "            if self.0 > 1 {", "                // nested", "            }", "            self.0", "        }", "    }", "}", "",
    ].join("\n"),
  );
  const outline = (...args) => {
    const out = spawnSync(process.execPath, [BIN, "outline", ...args, "--all", "--json", "--comments", "--root", crate], { cwd: crate, env, encoding: "utf8", timeout: 120000 });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    const { result } = JSON.parse(out.stdout);
    return result.batch ? result.results[0].result : result;
  };
  t.after(() => spawnSync(process.execPath, [BIN, "stop", "--root", crate], { env, timeout: 15000 }));
  for (const target of ["src/lib.rs", "src"]) {
    const [mod_] = outline(target, "--depth", "6").symbols;
    const impl = mod_.children.find((s) => s.kind === "impl");
    const [read] = impl.children;
    assert.deepEqual([mod_.kind, read.name], ["module", "read"], target);
    assert.equal(read.docText, "Reads the head.\n\nNever blocks.", target);
    assert.deepEqual(read.bodyComments, ["step one"], target);
  }
  // --comments leaves the directory default alone: depth 1, so no members.
  assert.deepEqual(outline("src").symbols.map((s) => [s.name, s.children]), [["queue", undefined]]);
});
