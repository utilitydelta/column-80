"use strict";

// White-box unit tests for Phase 1 modules:
//   - src/cli/verbatimWindows.ts (splitNormalizedLines, collectVerbatimWindows)
//   - src/cli/importsSlice.ts (extractFileImports across 5 languages + edge cases)
//   - src/cli/bodyCore.ts & src/cli/commands/body.ts (--context, --raw, --with-imports)
//   - src/cli/callersCore.ts (verbatim usage windows + --context)
//   - src/cli/packCore.ts & src/cli/commands/pack.ts (--context split default,
//     type-mining isolation from --context padding, --with-imports priority & budget)
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v87-p1-impl",
  [
    'export * from "../src/cli/verbatimWindows";',
    'export * from "../src/cli/importsSlice";',
    'export { computeSymbolBodySpan, bodyWithExtractor } from "../src/cli/bodyCore";',
    'export { formatBodyText, buildBatchBodyOutcome } from "../src/cli/commands/body";',
    'export { callersWithExtractor } from "../src/cli/callersCore";',
    'export { packWithExtractor } from "../src/cli/packCore";',
    'export { formatPackText } from "../src/cli/commands/pack";',
    "",
  ].join("\n"),
);

const tmpDirs = [];

function makeTmpDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

test.after(() => {
  cleanup();
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. verbatimWindows.ts
// ---------------------------------------------------------------------------

test("splitNormalizedLines normalizes BOM, CRLF, CR, and trailing newline while keeping horizontal whitespace verbatim", () => {
  const rows = [
    { name: "empty string", input: "", expected: [] },
    { name: "single newline", input: "\n", expected: [""] },
    { name: "no trailing newline", input: "a\nb", expected: ["a", "b"] },
    { name: "single trailing newline dropped", input: "a\nb\n", expected: ["a", "b"] },
    { name: "double trailing newline preserves blank line", input: "a\nb\n\n", expected: ["a", "b", ""] },
    {
      name: "BOM + CRLF + mixed indent + trailing spaces preserved",
      input: "\uFEFF\t  first  \r\n    second\t\r\n",
      expected: ["\t  first  ", "    second\t"],
    },
    { name: "standalone CR normalized", input: "  a\r\tb\r", expected: ["  a", "\tb"] },
  ];
  for (const row of rows) {
    assert.deepStrictEqual(mod.splitNormalizedLines(row.input), row.expected, `row failed: ${row.name}`);
  }
});

test("collectVerbatimWindows handles empty/invalid/unreadable inputs and exclude matching", () => {
  const files = new Map([
    ["/repo/a.rs", "fn a() {\n    call(1);\n    call(2);\n}\n"],
    ["/repo/b.rs", "fn b() {\n    call(1);\n}\n"],
    ["/repo/empty.rs", ""],
  ]);
  const readFileText = (f) => files.get(f);

  assert.deepStrictEqual(
    mod.collectVerbatimWindows([], { linesBefore: 2, linesAfter: 2, maxWindows: 8, maxChars: 4000, readFileText }),
    { windows: [], truncated: false },
  );

  const res = mod.collectVerbatimWindows(
    [
      { file: "/repo/missing.rs", line: 0 },
      { file: "/repo/empty.rs", line: 0 },
      { file: "/repo/a.rs", line: -1 },
      { file: "/repo/a.rs", line: 99 },
      { file: "/repo/a.rs", line: 1.5 },
      { file: "/repo/a.rs", line: 1 }, // excluded
      { file: "/repo/b.rs", line: 1 }, // same line in different file -> kept!
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 8,
      maxChars: 4000,
      exclude: { file: "/repo/a.rs", line: 1 },
      readFileText,
    },
  );
  assert.strictEqual(res.truncated, false);
  assert.deepStrictEqual(res.windows, [
    { file: "/repo/b.rs", startLine: 2, endLine: 2, text: "    call(1);" },
  ]);
});

test("collectVerbatimWindows preserves blank target lines, internal blanks, trailing spaces, and asymmetric context", () => {
  const text = [
    "", // L1 (idx 0)
    "", // L2 (idx 1)
    "    ", // L3 (idx 2) blank target line with 4 spaces
    "", // L4 (idx 3)
    "  keepTrailing   ", // L5 (idx 4)
    "", // L6 (idx 5) internal blank
    "\t  targetLine()  ", // L7 (idx 6)
    "", // L8 (idx 7) edge blank
    "", // L9 (idx 8)
  ].join("\r\n");

  const blankTargetRes = mod.collectVerbatimWindows([{ file: "/f.ts", line: 2 }], {
    linesBefore: 2,
    linesAfter: 1,
    maxWindows: 4,
    maxChars: 4000,
    readFileText: () => text,
  });
  assert.strictEqual(blankTargetRes.truncated, false);
  assert.deepStrictEqual(blankTargetRes.windows, [
    { file: "/f.ts", startLine: 3, endLine: 3, text: "    " },
  ]);

  const asymRes = mod.collectVerbatimWindows([{ file: "/f.ts", line: 6 }], {
    linesBefore: 2,
    linesAfter: 2,
    maxWindows: 4,
    maxChars: 4000,
    readFileText: () => text,
  });
  assert.strictEqual(asymRes.truncated, false);
  assert.deepStrictEqual(asymRes.windows, [
    {
      file: "/f.ts",
      startLine: 5,
      endLine: 7,
      text: "  keepTrailing   \n\n\t  targetLine()  ",
    },
  ]);
});

test("collectVerbatimWindows preserves caller priority order across files/sites while coalescing unsorted same-file overlaps", () => {
  const src = [
    'import { target } from "./t";', // L1 (idx 0)
    "", // L2 (idx 1) blank separator prevents merging L1 into L3!
    "function a() {", // L3 (idx 2)
    "    target(1);", // L4 (idx 3)
    "    target(2);", // L5 (idx 4)
    "}", // L6 (idx 5)
    "", // L7 (idx 6)
    "function b() {", // L8 (idx 7)
    "    target(3);", // L9 (idx 8)
    "}", // L10 (idx 9)
  ].join("\n");

  // Call sites passed ahead of import site (with unsorted lines inside call sites).
  const res = mod.collectVerbatimWindows(
    [
      { file: "/ws/c.ts", line: 4 }, // L5 (call site)
      { file: "/ws/c.ts", line: 3 }, // L4 (overlaps L5 -> coalesces to L3..L6)
      { file: "/ws/c.ts", line: 8 }, // L9 (call site -> L8..L10)
      { file: "/ws/c.ts", line: 0 }, // L1 (import site -> L1..L1, trailing blank L2 trimmed)
    ],
    {
      linesBefore: 1,
      linesAfter: 1,
      maxWindows: 2,
      maxChars: 4000,
      readFileText: () => src,
    },
  );
  assert.strictEqual(res.truncated, true, "third window (import site) exceeds maxWindows=2");
  assert.deepStrictEqual(
    res.windows.map((w) => [w.startLine, w.endLine]),
    [
      [3, 6],
      [8, 10],
    ],
    "call sites must win maxWindows ahead of import site at line 1",
  );
});

test("collectVerbatimWindows dedupes identical ranges without falsely triggering maxWindows truncation and keeps identical-text distinct ranges", () => {
  const lines = [
    "fn f() {",
    "    if ok {",
    "        foo();",
    "    }",
    "}",
    "",
    "fn g() {",
    "    if ok {",
    "        foo();",
    "    }",
    "}",
  ];
  const res = mod.collectVerbatimWindows(
    [
      { file: "/f.rs", line: 2 },
      { file: "/f.rs", line: 2 }, // duplicate site -> same range
      { file: "/f.rs", line: 8 }, // identical verbatim text at distinct range
    ],
    {
      linesBefore: 1,
      linesAfter: 1,
      maxWindows: 2,
      maxChars: 4000,
      readLines: () => lines,
    },
  );
  assert.strictEqual(res.truncated, false, "duplicate site must not falsely trip maxWindows=2");
  assert.strictEqual(res.windows.length, 2);
  assert.strictEqual(res.windows[0].startLine, 2);
  assert.strictEqual(res.windows[0].endLine, 4);
  assert.strictEqual(res.windows[1].startLine, 8);
  assert.strictEqual(res.windows[1].endLine, 10);
  assert.strictEqual(res.windows[0].text, res.windows[1].text);

  // Duplicate arriving AFTER maxWindows=2 is already saturated must still not trip truncated.
  const resAfterCap = mod.collectVerbatimWindows(
    [
      { file: "/f.rs", line: 2 },
      { file: "/f.rs", line: 8 },
      { file: "/f.rs", line: 2 },
    ],
    {
      linesBefore: 1,
      linesAfter: 1,
      maxWindows: 2,
      maxChars: 4000,
      readLines: () => lines,
    },
  );
  assert.strictEqual(resAfterCap.truncated, false, "post-cap duplicate must not falsely trip maxWindows=2");
  assert.deepStrictEqual(resAfterCap.windows, res.windows);
});

test("collectVerbatimWindows bounds dense overlapping coalescing under tight maxChars and skips oversized first windows", () => {
  // Dense file: 20 lines of 25 chars each, every other line is a site.
  const denseLines = Array.from({ length: 20 }, (_, i) => `    call_site_${String(i + 1).padStart(2, "0")}_abcdefg;`);
  const denseSites = [1, 3, 5, 7, 9, 11, 13, 15, 17].map((line) => ({ file: "/dense.rs", line }));

  const denseRes = mod.collectVerbatimWindows(denseSites, {
    linesBefore: 1,
    linesAfter: 1,
    maxWindows: 8,
    maxChars: 160,
    readLines: () => denseLines,
  });
  assert.strictEqual(denseRes.truncated, true);
  assert.ok(
    denseRes.windows.length >= 1,
    "dense overlapping chain must coalesce up to maxChars rather than returning 0 windows",
  );
  for (const w of denseRes.windows) {
    assert.ok(w.text.length <= 160, `window length ${w.text.length} exceeded maxChars=160`);
    assert.strictEqual(w.text, denseLines.slice(w.startLine - 1, w.endLine).join("\n"));
  }

  // Oversized first window is skipped whole while smaller second window still fits.
  const hugeLine = "    " + "x".repeat(200);
  const smallLine = "    small();";
  const skipRes = mod.collectVerbatimWindows(
    [
      { file: "/a.rs", line: 0 },
      { file: "/b.rs", line: 0 },
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 8,
      maxChars: 50,
      perWindowChars: 10,
      readLines: (f) => (f === "/a.rs" ? [hugeLine] : [smallLine]),
    },
  );
  assert.strictEqual(skipRes.truncated, true);
  assert.deepStrictEqual(skipRes.windows, [
    { file: "/b.rs", startLine: 1, endLine: 1, text: smallLine },
  ]);

  // Lower-priority bridging site that pushes a 3-way union over maxChars must
  // leave both higher-priority flanking windows intact.
  const bridgeLines = [
    "    first_high_priority_site();", // L1 (31 chars)
    "    low_bridge();", // L2 (17 chars)
    "    second_high_priority_site();", // L3 (32 chars)
  ];
  const bridgeRes = mod.collectVerbatimWindows(
    [
      { file: "/bridge.rs", line: 0 }, // priority 0
      { file: "/bridge.rs", line: 2 }, // priority 1
      { file: "/bridge.rs", line: 1 }, // priority 2 (bridges L1+L3 -> 82 chars > 70)
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 8,
      maxChars: 70,
      readLines: () => bridgeLines,
    },
  );
  assert.strictEqual(bridgeRes.truncated, true);
  assert.deepStrictEqual(bridgeRes.windows, [
    { file: "/bridge.rs", startLine: 1, endLine: 1, text: bridgeLines[0] },
    { file: "/bridge.rs", startLine: 3, endLine: 3, text: bridgeLines[2] },
  ]);
});

// ---------------------------------------------------------------------------
// 2. importsSlice.ts
// ---------------------------------------------------------------------------

test("extractFileImports covers subtle language edge cases across all 5 languages + unsupported", () => {
  const rows = [
    {
      name: "Rust: BOM + multi-line #[cfg] + stacked attrs + #[macro_use] extern crate + pub(in ...) use + ; inside comment",
      lang: "rust",
      text: [
        "\uFEFF#[cfg(", // L1
        "    all(", // L2
        '        unix, feature = "x"', // L3
        "    )", // L4
        ")]", // L5
        "#[allow(unused_imports)]", // L6
        "pub(in crate::parent) use crate::a::{", // L7
        "    One, // comment with ; inside", // L8
        "    /* nested /* ; */ comment */", // L9
        "    Two,", // L10
        "};", // L11
        "#[macro_use]", // L12
        "extern crate log;", // L13
        "", // L14
        "/// Doc on extern fn", // L15
        'extern "C" fn abi_hook() {}', // L16
      ].join("\n"),
      startLine: 1,
      endLine: 13,
    },
    {
      name: "Rust: #[cfg(test)] mod tests alone returns undefined",
      lang: "rust",
      text: "#[cfg(test)]\nmod tests {\n    use super::*;\n}\n",
      expectedUndefined: true,
    },
    {
      name: "TS: shebang + multiple directives + ASI + import equals + import attributes + `from` identifier + stops at dynamic import()",
      lang: "typescript",
      text: [
        "#!/usr/bin/env ts-node", // L1
        '"use client";', // L2
        "'use strict'", // L3
        'import from from "./from"', // L4
        'import { type A, b as from } from "./mod"', // L5
        'import fs = require("node:fs")', // L6
        'import cfg from "./cfg.json" with { type: "json" }', // L7
        "", // L8
        'const lazy = import("./lazy");', // L9
      ].join("\n"),
      startLine: 4,
      endLine: 7,
    },
    {
      name: "TS: stops cleanly before top-level import.meta and bare import()",
      lang: "typescript",
      text: [
        'import { x } from "./x";', // L1
        "import.meta.url;", // L2
        'import { late } from "./late";', // L3
      ].join("\n"),
      startLine: 1,
      endLine: 1,
    },
    {
      name: "Go: build tags + dot/blank/backtick imports + comment containing ) inside grouped import",
      lang: "go",
      text: [
        "//go:build linux", // L1
        "// +build linux", // L2
        "", // L3
        "package netutil", // L4
        "", // L5
        'import . "math"', // L6
        'import _ "net/http/pprof"', // L7
        "import (", // L8
        '\t"fmt" // note: not closed here )', // L9
        "\t`strings`", // L10
        ")", // L11
        "", // L12
        "var Ready = true", // L13
      ].join("\n"),
      startLine: 4,
      endLine: 11,
    },
    {
      name: "Python: raw docstring + relative imports + backslash continuation + comment with ) and ' inside parens",
      lang: "python",
      text: [
        "#!/usr/bin/env python3", // L1
        'r"""Raw doc with \\" quote and import fake."""', // L2
        "", // L3
        "from . import sibling", // L4
        "from ..utils import a, \\", // L5
        "    b", // L6
        "from typing import (", // L7
        "    Dict,  # don't stop at )", // L8
        "    List,", // L9
        ")", // L10
        "", // L11
        "from_value = 42", // L12
      ].join("\n"),
      startLine: 4,
      endLine: 10,
    },
    {
      name: "Python: single-line docstring + from_value only returns undefined",
      lang: "python",
      text: '"Only a docstring."\n\nfrom_value = 1\nimport_map = {}\n',
      expectedUndefined: true,
    },
    {
      name: "C#: preprocessor directives + file-scoped namespace BEFORE using + tuple alias + stops at using var",
      lang: "csharp",
      text: [
        "#nullable enable", // L1
        "namespace Demo.Tools;", // L2
        "", // L3
        "global using static System.Console;", // L4
        "using Point = (int X, int Y);", // L5
        "", // L6
        "#region Main", // L7
        "using var stream = System.IO.Stream.Null;", // L8
      ].join("\n"),
      startLine: 2,
      endLine: 5,
    },
    {
      name: "C#: file-scoped namespace with zero using directives returns undefined",
      lang: "csharp",
      text: "#nullable enable\nnamespace Demo.Empty;\n\npublic class Bare {}\n",
      expectedUndefined: true,
    },
    {
      name: "C#: top-level using (...) statement is not mistaken for using directive",
      lang: "csharp",
      text: "using (var s = System.IO.Stream.Null) {}\n",
      expectedUndefined: true,
    },
    {
      name: "C#: alias directives (simple, unsafe pointer, global unsafe, @-escaped, generic static)",
      lang: "csharp",
      text: [
        "using Alias = System.Collections.Generic.List<int>;", // L1
        "using unsafe Ptr = int*;", // L2
        "global using unsafe BytePtr = byte*;", // L3
        "using @out = System.IO.Stream;", // L4
        "using static System.Collections.Generic.List<int>;", // L5
        "using global::System.Text;", // L6
        "", // L7
        "using MemoryStream ms = new();", // L8 (local decl stops scan)
      ].join("\n"),
      startLine: 1,
      endLine: 6,
    },
    {
      name: "C#: leading #if DEBUG ... using ... #endif is balanced on both ends",
      lang: "csharp",
      text: [
        "#if DEBUG", // L1
        "using System.Diagnostics;", // L2
        "#endif", // L3
        "", // L4
        "public class App {}", // L5
      ].join("\n"),
      startLine: 1,
      endLine: 3,
    },
    {
      name: "C#: nested #if blocks with #else and trailing empty #if block without using",
      lang: "csharp",
      text: [
        "#if NET8_0", // L1
        "#if DEBUG", // L2
        "using System.Diagnostics;", // L3
        "#else", // L4
        "using System.Runtime;", // L5
        "#endif", // L6
        "#endif", // L7
        "#if EMPTY_BLOCK", // L8
        "#endif", // L9
        "public class App {}", // L10
      ].join("\n"),
      startLine: 1,
      endLine: 7,
    },
    {
      name: "C#: extern alias inside #if before using stays balanced",
      lang: "csharp",
      text: [
        "#if USE_GRID", // L1
        "extern alias GridV1;", // L2
        "#endif", // L3
        "using System;", // L4
        "public class App {}", // L5
      ].join("\n"),
      startLine: 1,
      endLine: 4,
    },
    {
      name: "C#: extern alias alone without any using returns undefined",
      lang: "csharp",
      text: "extern alias GridV1;\n\npublic class App {}\n",
      expectedUndefined: true,
    },
    {
      name: "Python: chained semicolon imports and trailing semicolon with comment",
      lang: "python",
      text: [
        "import os; import sys", // L1
        "import json; from typing import Any; # trailing", // L2
        "from pathlib import Path;", // L3
        "X = 1", // L4
      ].join("\n"),
      startLine: 1,
      endLine: 3,
    },
    {
      name: "Python: multi-line parenthesized import followed by `; non-import` stops before non-import line",
      lang: "python",
      text: [
        "import os", // L1
        "from typing import (", // L2
        "    Dict,", // L3
        "); X = 1", // L4
        "import json", // L5
      ].join("\n"),
      startLine: 1,
      endLine: 1,
    },
    {
      name: "TS: multi-line import-equals with dotted namespace splits and inline comments",
      lang: "typescript",
      text: [
        "import A =", // L1
        "  Ns.", // L2
        "  Sub;", // L3
        "import B = Ns", // L4
        "  .Other", // L5
        "import fs = // rhs on next line", // L6
        '  require("node:fs");', // L7
        "export const ok = true;", // L8
      ].join("\n"),
      startLine: 1,
      endLine: 7,
    },
    {
      name: "TS/JS: ASI directive prologue before multi-line block comment captures imports",
      lang: "javascript",
      text: [
        "'use client' /* multi-line", // L1
        " * header comment", // L2
        " */", // L3
        'import { ok } from "./ok";', // L4
      ].join("\n"),
      startLine: 4,
      endLine: 4,
    },
    {
      name: "TS/JS: non-directive string expression before import stops scan",
      lang: "javascript",
      text: '"not" + "directive";\nimport { ok } from "./ok";\n',
      expectedUndefined: true,
    },
    {
      name: "Unsupported language returns undefined",
      lang: "markdown",
      text: "import foo from 'bar';\n",
      expectedUndefined: true,
    },
  ];

  for (const row of rows) {
    const got = mod.extractFileImports(row.text, row.lang);
    if (row.expectedUndefined) {
      assert.strictEqual(got, undefined, `row [${row.name}]: expected undefined, got ${JSON.stringify(got)}`);
      continue;
    }
    assert.ok(got !== undefined, `row [${row.name}]: expected ImportsSlice, got undefined`);
    assert.strictEqual(got.startLine, row.startLine, `row [${row.name}]: startLine mismatch`);
    assert.strictEqual(got.endLine, row.endLine, `row [${row.name}]: endLine mismatch`);
    assert.strictEqual(got.truncated, undefined, `row [${row.name}]: small block must omit truncated`);
    const expectedText = mod.splitNormalizedLines(row.text).slice(row.startLine - 1, row.endLine).join("\n");
    assert.strictEqual(got.text, expectedText, `row [${row.name}]: text must match disk lines verbatim`);
  }
});

// ---------------------------------------------------------------------------
// 3. bodyCore.ts & commands/body.ts
// ---------------------------------------------------------------------------

test("computeSymbolBodySpan handles context clamping, --no-doc, and --max-lines with symbolStartLine/symbolEndLine", () => {
  const lines = [
    "pub const BEFORE: i32 = 0;", // L1
    "/// L2 doc", // L2
    "pub fn alpha() -> i32 {", // L3
    "    let a = 1;", // L4
    "    let b = 2;", // L5
    "    a + b", // L6
    "}", // L7
    "pub const AFTER: i32 = 9;", // L8
  ];

  const base = mod.computeSymbolBodySpan(lines, {
    symbol: "alpha",
    defLine: 3,
    rangeStartLine: 3,
    rangeEndLine: 7,
    isCallable: true,
    languageId: "rust",
    noDoc: false,
    maxLines: 0,
    context: 0,
  });
  assert.strictEqual(base.startLine, 2);
  assert.strictEqual(base.endLine, 7);
  assert.strictEqual(base.symbolStartLine, undefined);
  assert.strictEqual(base.symbolEndLine, undefined);

  const paddedFull = mod.computeSymbolBodySpan(lines, {
    symbol: "alpha",
    defLine: 3,
    rangeStartLine: 3,
    rangeEndLine: 7,
    isCallable: true,
    languageId: "rust",
    noDoc: true,
    maxLines: 0,
    context: 5,
  });
  assert.strictEqual(paddedFull.truncated, false);
  assert.strictEqual(paddedFull.symbolStartLine, 3);
  assert.strictEqual(paddedFull.symbolEndLine, 7);
  assert.strictEqual(paddedFull.startLine, 1, "clamped to line 1");
  assert.strictEqual(paddedFull.endLine, 8, "clamped to fileLineCount when untruncated");
  assert.strictEqual(paddedFull.body, lines.join("\n"));

  const paddedNoDoc = mod.computeSymbolBodySpan(lines, {
    symbol: "alpha",
    defLine: 3,
    rangeStartLine: 3,
    rangeEndLine: 7,
    isCallable: true,
    languageId: "rust",
    noDoc: true,
    maxLines: 2,
    context: 5,
  });
  assert.strictEqual(paddedNoDoc.truncated, true);
  assert.strictEqual(paddedNoDoc.symbolStartLine, 3);
  assert.strictEqual(paddedNoDoc.symbolEndLine, 4);
  assert.strictEqual(paddedNoDoc.startLine, 1, "leading context clamped to line 1");
  assert.strictEqual(paddedNoDoc.endLine, 4, "never pad below --max-lines truncation cut-off");
  assert.strictEqual(paddedNoDoc.body, lines.slice(0, 4).join("\n"));
});

test("formatBodyText and buildBatchBodyOutcome render raw vs numbered text with and without imports", () => {
  const res = {
    symbol: "work",
    kind: "function",
    file: "/ws/src/a.ts",
    languageId: "typescript",
    startLine: 10,
    endLine: 12,
    symbolStartLine: 11,
    symbolEndLine: 11,
    defLine: 11,
    totalSymbolLines: 1,
    truncated: false,
    body: "// pre\nexport function work() { return 1; }\n// post",
    imports: {
      startLine: 1,
      endLine: 2,
      text: 'import { a } from "./a";\nimport { b } from "./b";',
    },
  };

  const rawText = mod.formatBodyText(res, "/ws", { raw: true });
  assert.strictEqual(
    rawText,
    [
      "work (function, typescript) in src/a.ts:10-12",
      "// pre",
      "export function work() { return 1; }",
      "// post",
      "--- imports (src/a.ts:1-2) ---",
      'import { a } from "./a";',
      'import { b } from "./b";',
    ].join("\n"),
  );

  const numText = mod.formatBodyText(res, "/ws", { raw: false });
  assert.ok(numText.includes("10 | // pre"));
  assert.ok(numText.includes("--- imports (src/a.ts:1-2) ---"));
  assert.ok(numText.includes('1 | import { a } from "./a";'));

  const batch = mod.buildBatchBodyOutcome({
    items: [{ target: "src/a.ts::work", ok: true, result: res }],
    workspaceRoot: "/ws",
    started: Date.now(),
    raw: true,
  });
  assert.strictEqual(batch.exitCode, 0);
  assert.strictEqual(batch.text, rawText);
});

// ---------------------------------------------------------------------------
// 4. callersCore.ts & packCore.ts white-box integration with lightweight fakes
// ---------------------------------------------------------------------------

test("callersWithExtractor honors verbatim indentation, --context 0/3, and workspace boundary", async () => {
  const ws = makeTmpDir("c87-impl-callers-");
  const targetFile = path.join(ws, "target.rs");
  const callerFile = path.join(ws, "caller.rs");
  const extDir = makeTmpDir("c87-impl-ext-");
  const extFile = path.join(extDir, "outside.rs");

  fs.writeFileSync(targetFile, "pub fn target() -> u32 {\n    7\n}\n", "utf8");
  const callerSrc = [
    "pub fn run(ok: bool) -> u32 {", // L1
    "    if ok {", // L2
    "        if ok {", // L3
    "            let v = target();", // L4 (12 spaces!)
    "            return v;", // L5
    "        }", // L6
    "    }", // L7
    "    0", // L8
    "}", // L9
  ].join("\n") + "\n";
  fs.writeFileSync(callerFile, callerSrc, "utf8");
  fs.writeFileSync(extFile, "fn external() { target(); }\n", "utf8");

  const fakeExtractor = {
    documentSymbols: async () => [
      {
        name: "target",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
        selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } },
      },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [
      {
        name: "target",
        kind: 12,
        uri: pathToFileURL(targetFile).href,
        range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
        selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } },
      },
    ],
    incomingCalls: async () => [],
    references: async () => [
      { uri: pathToFileURL(targetFile).href, line: 0, character: 7 }, // declaration (excluded)
      { uri: pathToFileURL(extFile).href, line: 0, character: 16 }, // external (filtered out)
      { uri: pathToFileURL(callerFile).href, line: 3, character: 20 }, // L4 in workspace
    ],
  };

  const out0 = await mod.callersWithExtractor(fakeExtractor, {
    file: targetFile,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: true,
    context: 0,
    reach: false,
    maxCallers: 20,
  });
  assert.strictEqual(out0.status, "ok");
  assert.deepStrictEqual(out0.result.usages, [
    { file: callerFile, startLine: 4, endLine: 4, text: "            let v = target();" },
  ]);

  const out3 = await mod.callersWithExtractor(fakeExtractor, {
    file: targetFile,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: true,
    context: 3,
    reach: false,
    maxCallers: 20,
  });
  assert.strictEqual(out3.status, "ok");
  assert.strictEqual(out3.result.usages.length, 1);
  assert.strictEqual(out3.result.usages[0].startLine, 1);
  assert.strictEqual(out3.result.usages[0].endLine, 7);
  assert.strictEqual(
    out3.result.usages[0].text,
    callerSrc.trimEnd().split("\n").slice(0, 7).join("\n"),
  );
});

test("packWithExtractor isolates type mining from --context padding, splits default context (body=0, usages=2), and orders/budgets imports", async () => {
  const ws = makeTmpDir("c87-impl-pack-");
  const modFile = path.join(ws, "mod.ts");
  const modSrc = [
    'import type { RealArg } from "./types";', // L1
    'import type { PaddingNoise } from "./noise";', // L2
    "", // L3
    "export const NOISE_ABOVE: PaddingNoise = {} as PaddingNoise;", // L4 (context padding only!)
    "export function targetFn(arg: RealArg): number {", // L5
    "  return arg.v;", // L6
    "}", // L7
    "export const NOISE_BELOW: PaddingNoise = {} as PaddingNoise;", // L8 (context padding only!)
    "",
  ].join("\n");
  fs.writeFileSync(modFile, modSrc, "utf8");

  const queriedShapes = [];
  const callersCalls = [];
  const fakeHandle = {
    documentSymbols: async () => [
      {
        name: "targetFn",
        kind: 12,
        range: { start: { line: 4, character: 0 }, end: { line: 6, character: 1 } },
        selectionRange: { start: { line: 4, character: 16 }, end: { line: 4, character: 24 } },
      },
    ],
    shape: async (p) => {
      queriedShapes.push(p.typeName);
      return {
        status: "ok",
        shape: {
          typeName: p.typeName,
          languageId: "typescript",
          definedIn: path.join(ws, "types.ts"),
          definedLine: 1,
          defs: [{ name: p.typeName, def: `interface ${p.typeName} { v: number; }` }],
          block: `interface ${p.typeName} { v: number; }`,
          dropped: [],
        },
      };
    },
    callers: async (p) => {
      callersCalls.push(p);
      return {
        status: "ok",
        result: {
          symbol: "targetFn",
          file: modFile,
          line: 5,
          languageId: "typescript",
          callers: [],
          blastCount: 0,
          provenZero: true,
          truncated: false,
          ...(p.usages ? { usages: [] } : {}),
          ...(p.reach ? { reach: [] } : {}),
        },
      };
    },
  };

  // 1. No explicit context, usages: true -> body context=0, callers context=2
  const outDefault = await mod.packWithExtractor(fakeHandle, {
    file: modFile,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "targetFn" },
    budget: 2000,
    maxTypes: 6,
    maxLines: 0,
    maxCallers: 15,
    noShapes: false,
    noReach: true,
    noCallers: false,
    usages: true,
    withImports: true,
  });
  assert.strictEqual(outDefault.status, "ok");
  assert.strictEqual(outDefault.result.body.startLine, 5);
  assert.strictEqual(outDefault.result.body.endLine, 7);
  assert.strictEqual(outDefault.result.body.symbolStartLine, undefined);
  assert.strictEqual(outDefault.result.imports.startLine, 1);
  assert.strictEqual(outDefault.result.imports.endLine, 2);
  assert.strictEqual(callersCalls[0].context, 2, "pack --usages without --context must pass default usage context 2");

  // 2. Explicit context=1 -> body expands to L4..L8, BUT PaddingNoise in L4/L8 MUST NOT be mined as a shape!
  queriedShapes.length = 0;
  callersCalls.length = 0;
  const outCtx1 = await mod.packWithExtractor(fakeHandle, {
    file: modFile,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "targetFn" },
    budget: 2000,
    maxTypes: 6,
    maxLines: 0,
    maxCallers: 15,
    context: 1,
    withImports: true,
    noShapes: false,
    noReach: true,
    noCallers: false,
    usages: true,
  });
  assert.strictEqual(outCtx1.status, "ok");
  assert.strictEqual(outCtx1.result.body.startLine, 4);
  assert.strictEqual(outCtx1.result.body.endLine, 8);
  assert.strictEqual(outCtx1.result.body.symbolStartLine, 5);
  assert.strictEqual(outCtx1.result.body.symbolEndLine, 7);
  assert.strictEqual(callersCalls[0].context, 1, "explicit --context 1 must propagate to usages");
  assert.ok(queriedShapes.includes("RealArg"), "symbol parameter type must be mined");
  assert.ok(
    !queriedShapes.includes("PaddingNoise"),
    `--context padding lines must never pollute shape mining; queried=${JSON.stringify(queriedShapes)}`,
  );

  // 3. Text format puts verbatim imports directly between body and shapes
  const text = mod.formatPackText(outCtx1.result, ws);
  const idxBody = text.indexOf("=== body ===");
  const idxImp = text.indexOf(`--- imports (mod.ts:1-2) ---\n${outCtx1.result.imports.text}`);
  const idxShapes = text.indexOf("=== shapes ===");
  assert.ok(idxBody >= 0 && idxImp > idxBody && idxShapes > idxImp, `bad pack text ordering:\n${text}`);
});

// ---------------------------------------------------------------------------
// 5. Property tests & preprocessor stack edge cases
// ---------------------------------------------------------------------------

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function randInt(rng, lo, hi) {
  return lo + Math.floor(rng() * (hi - lo + 1));
}

function assertCSharpDirectivesStackBalanced(text, label) {
  const stack = [];
  for (const line of text.split("\n")) {
    const m = /^\s*#\s*(if|elif|else|endif|region|endregion)\b/.exec(line);
    if (!m) {
      continue;
    }
    const dir = m[1];
    if (dir === "if" || dir === "region") {
      stack.push(dir);
    } else if (dir === "elif" || dir === "else") {
      assert.strictEqual(
        stack[stack.length - 1],
        "if",
        `${label}: #${dir} outside active #if block in:\n${text}`,
      );
    } else if (dir === "endif") {
      assert.strictEqual(
        stack.pop(),
        "if",
        `${label}: unmatched #endif in:\n${text}`,
      );
    } else if (dir === "endregion") {
      assert.strictEqual(
        stack.pop(),
        "region",
        `${label}: unmatched #endregion in:\n${text}`,
      );
    }
  }
  assert.strictEqual(
    stack.length,
    0,
    `${label}: unclosed preprocessor blocks [${stack.join(", ")}] in:\n${text}`,
  );
}

test("collectVerbatimWindows satisfies global budget, non-overlap, disk-exactness, and prefix-coverage monotonicity across 500 seeded random trials", () => {
  const SEED = 0xc80_0040;
  const rng = makeRng(SEED);
  const TRIALS = 500;

  for (let trial = 0; trial < TRIALS; trial++) {
    const numFiles = randInt(rng, 1, 4);
    const files = new Map();
    const fileNames = [];
    for (let f = 0; f < numFiles; f++) {
      const name = `/ws/f${f}.rs`;
      fileNames.push(name);
      const lineCount = randInt(rng, 1, 18);
      const lines = [];
      for (let i = 0; i < lineCount; i++) {
        if (rng() < 0.25) {
          lines.push(rng() < 0.5 ? "" : "   ");
        } else {
          const indent = rng() < 0.5 ? "    " : "\t  ";
          const payloadLen = randInt(rng, 4, 32);
          lines.push(`${indent}s${f}_${i}_${"x".repeat(payloadLen)};`);
        }
      }
      files.set(name, lines);
    }

    const siteCount = randInt(rng, 0, 14);
    const sites = [];
    for (let i = 0; i < siteCount; i++) {
      const file = fileNames[randInt(rng, 0, numFiles - 1)];
      const len = files.get(file).length;
      const line = rng() < 0.1 ? len + 2 : randInt(rng, 0, len - 1);
      sites.push({ file, line });
    }

    const linesBefore = randInt(rng, 0, 3);
    const linesAfter = randInt(rng, 0, 3);
    const maxWindows = rng() < 0.15 ? 0 : randInt(rng, 1, 6);
    const maxChars = rng() < 0.15 ? 0 : randInt(rng, 25, 260);
    const perWindowChars = rng() < 0.4 ? 0 : randInt(rng, 1, 16);
    const exclude =
      sites.length > 0 && rng() < 0.3
        ? { file: sites[randInt(rng, 0, sites.length - 1)].file, line: sites[0].line }
        : undefined;

    const opts = {
      linesBefore,
      linesAfter,
      maxWindows,
      maxChars,
      perWindowChars,
      exclude,
      readLines: (f) => files.get(f),
    };

    const res = mod.collectVerbatimWindows(sites, opts);
    const label = `trial=${trial} seed=${SEED} maxW=${maxWindows} maxC=${maxChars} perW=${perWindowChars}`;

    if (maxWindows > 0) {
      assert.ok(res.windows.length <= maxWindows, `${label}: windows.length ${res.windows.length} > ${maxWindows}`);
    }

    let renderedChars = 0;
    const byFile = new Map();
    for (let i = 0; i < res.windows.length; i++) {
      const w = res.windows[i];
      const diskLines = files.get(w.file);
      assert.ok(diskLines !== undefined, `${label}: unknown file ${w.file}`);
      assert.ok(w.startLine >= 1 && w.endLine >= w.startLine && w.endLine <= diskLines.length, `${label}: invalid range`);
      assert.strictEqual(
        w.text,
        diskLines.slice(w.startLine - 1, w.endLine).join("\n"),
        `${label}: window text must match disk verbatim`,
      );
      renderedChars += w.text.length + perWindowChars + (i > 0 ? 1 : 0);
      let list = byFile.get(w.file);
      if (!list) {
        list = [];
        byFile.set(w.file, list);
      }
      list.push(w);
    }

    if (maxChars > 0) {
      assert.ok(renderedChars <= maxChars, `${label}: renderedChars ${renderedChars} > maxChars ${maxChars}`);
    }

    // No overlapping or adjacent windows within any file.
    for (const [file, list] of byFile.entries()) {
      list.sort((a, b) => a.startLine - b.startLine);
      for (let i = 1; i < list.length; i++) {
        assert.ok(
          list[i - 1].endLine + 1 < list[i].startLine,
          `${label}: file ${file} has uncoalesced overlapping/adjacent windows ${list[i - 1].startLine}-${list[i - 1].endLine} and ${list[i].startLine}-${list[i].endLine}`,
        );
      }
    }

    // Untruncated results must cover every valid non-excluded site.
    if (!res.truncated) {
      for (const s of sites) {
        if (exclude && s.file === exclude.file && s.line === exclude.line) {
          continue;
        }
        const diskLines = files.get(s.file);
        if (!diskLines || s.line < 0 || s.line >= diskLines.length) {
          continue;
        }
        const covered = res.windows.some(
          (w) => w.file === s.file && w.startLine <= s.line + 1 && s.line + 1 <= w.endLine,
        );
        assert.ok(covered, `${label}: untruncated result missed site ${s.file}:${s.line + 1}`);
      }
    }

    // Prefix-coverage monotonicity: adding lower-priority sites may never evict
    // any line already admitted by a higher-priority prefix.
    const coveredSet = (windows) => {
      const set = new Set();
      for (const w of windows) {
        for (let ln = w.startLine; ln <= w.endLine; ln++) {
          set.add(`${w.file}\u0000${ln}`);
        }
      }
      return set;
    };
    let prevCovered = new Set();
    for (let k = 1; k <= sites.length; k++) {
      const sub = mod.collectVerbatimWindows(sites.slice(0, k), opts);
      const curCovered = coveredSet(sub.windows);
      for (const key of prevCovered) {
        assert.ok(
          curCovered.has(key),
          `${label}: priority prefix k=${k} evicted previously admitted line ${JSON.stringify(key)}`,
        );
      }
      prevCovered = curCovered;
    }

    // Appending an exact duplicate of any valid non-excluded site from an
    // untruncated run must keep emitted windows identical and truncated=false
    // (including when windowCount is already at maxWindows).
    if (!res.truncated && res.windows.length > 0) {
      const validSite = sites.find((s) => {
        if (exclude && s.file === exclude.file && s.line === exclude.line) {
          return false;
        }
        const diskLines = files.get(s.file);
        return diskLines !== undefined && s.line >= 0 && s.line < diskLines.length;
      });
      if (validSite !== undefined) {
        const withDup = mod.collectVerbatimWindows([...sites, validSite], opts);
        assert.strictEqual(withDup.truncated, false, `${label}: duplicate site falsely set truncated=true`);
        assert.deepStrictEqual(
          withDup.windows,
          res.windows,
          `${label}: duplicate site altered emitted windows`,
        );
      }
    }
  }
});

test("extractFileImports (C#) keeps preprocessor #if/#region blocks strictly stack-balanced across edge cases and 1000 seeded random trials", () => {
  const edgeRows = [
    {
      name: "whole-file #region wrapping using and class drops unclosed #region",
      src: ["#region File", "using System;", "public class App {}", "#endregion", ""].join("\n"),
      startLine: 2,
      endLine: 2,
    },
    {
      name: "mid-header unclosed #region wrapping using and class keeps outer using only",
      src: ["using System;", "#region Body", "using System.IO;", "public class App {}", "#endregion", ""].join("\n"),
      startLine: 1,
      endLine: 1,
    },
    {
      name: "#if empty branch 1 + #else using + class returns balanced #else using only",
      src: ["#if A", "// empty", "#else", "using System;", "public class App {}", "#endif", ""].join("\n"),
      startLine: 4,
      endLine: 4,
    },
    {
      name: "#if extern alias in branch 1 + #else using + class does not span across #else",
      src: ["#if A", "extern alias G;", "#else", "using System;", "public class App {}", "#endif", ""].join("\n"),
      startLine: 4,
      endLine: 4,
    },
    {
      name: "#if extern alias in branch 1 + #else empty + #endif + using keeps balanced #if block",
      src: ["#if A", "extern alias G;", "#else", "// none", "#endif", "using System;", "public class App {}", ""].join(
        "\n",
      ),
      startLine: 1,
      endLine: 6,
    },
    {
      name: "#if using + #elif using + #else class freezes fallback strictly inside branch 1",
      src: [
        "#if A",
        "using System;",
        "#elif B",
        "using System.IO;",
        "#else",
        "public class Fallback {}",
        "#endif",
        "",
      ].join("\n"),
      startLine: 2,
      endLine: 2,
    },
    {
      name: "closed #region nested inside unclosed whole-file #if keeps balanced inner #region",
      src: [
        "#if NET8_0",
        "#region Imports",
        "using System;",
        "#endregion",
        "public class App {}",
        "#endif",
        "",
      ].join("\n"),
      startLine: 2,
      endLine: 4,
    },
    {
      name: "mismatched #if / #region / #endif never emits unbalanced directives",
      src: ["#if A", "#region R", "using System;", "#endif", "public class App {}", ""].join("\n"),
      startLine: 3,
      endLine: 3,
    },
    {
      name: "stray #endif between two usings stops before stray #endif",
      src: ["using System;", "#endif", "using System.IO;", ""].join("\n"),
      startLine: 1,
      endLine: 1,
    },
  ];

  for (const row of edgeRows) {
    const got = mod.extractFileImports(row.src, "csharp");
    assert.ok(got !== undefined, `edge [${row.name}]: expected slice, got undefined`);
    assertCSharpDirectivesStackBalanced(got.text, `edge [${row.name}]`);
    assert.strictEqual(got.startLine, row.startLine, `edge [${row.name}]: startLine mismatch`);
    assert.strictEqual(got.endLine, row.endLine, `edge [${row.name}]: endLine mismatch`);
    assert.ok(!got.text.includes("public class"), `edge [${row.name}]: leaked class into imports`);
  }

  // Randomized 1000-trial C# preprocessor fuzzer: arbitrary nesting of
  // #if/#elif/#else/#endif/#region/#endregion with usings, extern aliases,
  // file-scoped namespaces, non-block directives, comments, and stoppers must
  // NEVER emit unbalanced preprocessor directives or non-import code.
  const SEED = 0xc5_0040;
  const rng = makeRng(SEED);
  const TRIALS = 1000;

  for (let trial = 0; trial < TRIALS; trial++) {
    const lines = [];
    const openStack = [];
    const steps = randInt(rng, 3, 24);
    for (let s = 0; s < steps; s++) {
      const indent = rng() < 0.25 ? "  " : "";
      const r = rng();
      if (r < 0.16 && openStack.length < 4) {
        lines.push(`${indent}#if FLAG_${s}`);
        openStack.push("if");
      } else if (r < 0.27 && openStack.length < 4) {
        lines.push(`${indent}#region R_${s}`);
        openStack.push("region");
      } else if (r < 0.35 && openStack.length > 0 && openStack[openStack.length - 1] === "if") {
        lines.push(rng() < 0.5 ? `${indent}#elif ALT_${s}` : `${indent}#else // alt`);
      } else if (r < 0.49 && openStack.length > 0) {
        const top = openStack.pop();
        lines.push(top === "if" ? `${indent}#endif // end` : `${indent}#endregion`);
      } else if (r < 0.69) {
        lines.push(`${indent}using Ns${s}.Sub;`);
      } else if (r < 0.76) {
        lines.push(`${indent}extern alias Ext${s};`);
      } else if (r < 0.82) {
        lines.push(`${indent}namespace Demo.N${s};`);
      } else if (r < 0.86) {
        lines.push(`${indent}#nullable enable`);
      } else if (r < 0.90) {
        lines.push("");
      } else if (r < 0.96) {
        lines.push(rng() < 0.7 ? `${indent}public class Type${s} {}` : `${indent}using var s${s} = Stream.Null;`);
      } else {
        // Occasional malformed/stray directive to test robustness.
        lines.push(rng() < 0.5 ? `${indent}#endif` : `${indent}#endregion`);
      }
    }
    while (openStack.length > 0 && rng() < 0.8) {
      const top = openStack.pop();
      lines.push(top === "if" ? "#endif" : "#endregion");
    }

    const src = lines.join("\n") + "\n";
    const got = mod.extractFileImports(src, "csharp");
    if (got === undefined) {
      continue;
    }
    const label = `csharp-fuzz trial=${trial} seed=${SEED}`;
    assertCSharpDirectivesStackBalanced(got.text, label);
    assert.ok(!got.text.includes("public class"), `${label}: leaked class:\n${got.text}`);
    assert.ok(!got.text.includes("using var "), `${label}: leaked using var:\n${got.text}`);
    assert.ok(/\busing\b/.test(got.text), `${label}: slice without using:\n${got.text}`);
    assert.strictEqual(
      got.text,
      lines.slice(got.startLine - 1, got.endLine).join("\n"),
      `${label}: text mismatch with disk lines`,
    );
  }
});
