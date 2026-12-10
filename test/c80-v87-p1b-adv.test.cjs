"use strict";

// Adversarial Review (Loop 2) failing reproduction tests for session-v87 Phase 1.
// Every test in this file reproduces an empirically verified defect (P1b-F1..P1b-F2)
// in the Loop 1-fixed Phase 1 implementation and MUST fail RED until fixed.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p1b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v87-p1b-adv",
  [
    'export * from "../src/cli/verbatimWindows";',
    'export * from "../src/cli/importsSlice";',
    "",
  ].join("\n"),
);

test.after(() => {
  cleanup();
});

// ===========================================================================
// P1b-F1: verbatimWindows.ts — per-file coalescing ignores global `usedChars`,
//         causing lower-priority sites to evict or destroy higher-priority
//         sites under a tight `maxChars` ceiling
// ===========================================================================

test("P1b-F1a [verbatimWindows]: cross-file lower-priority site adjacent to priority-0 must NOT piggyback on firstOrder=0 and evict priority-1 in another file", () => {
  // Priority 0: /ws/a.rs L1 (43 chars) — fits (used=43)
  // Priority 1: /ws/b.rs L1 (43 chars) — fits alongside P0 (43 + 1 + 43 = 87 <= 90)
  // Priority 2: /ws/a.rs L2 (41 chars, adjacent to P0, e.g. import site) — must NOT
  //             merge into P0 before P1 is accounted for and steal P1's budget!
  const fileA = [
    "    call_site_priority_0_padding_aaaaaaa();", // L1 (43 chars)
    "    import_site_priority_2_padding_ccccc;", // L2 (41 chars)
  ];
  const fileB = [
    "    call_site_priority_1_padding_bbbbbbb();", // L1 (43 chars)
  ];

  const res = mod.collectVerbatimWindows(
    [
      { file: "/ws/a.rs", line: 0 }, // priority 0
      { file: "/ws/b.rs", line: 0 }, // priority 1
      { file: "/ws/a.rs", line: 1 }, // priority 2 (adjacent to P0 in a.rs)
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 8,
      maxChars: 90,
      readLines: (f) => (f === "/ws/a.rs" ? fileA : fileB),
    },
  );

  assert.strictEqual(res.truncated, true);
  assert.deepStrictEqual(
    res.windows,
    [
      { file: "/ws/a.rs", startLine: 1, endLine: 1, text: fileA[0] },
      { file: "/ws/b.rs", startLine: 1, endLine: 1, text: fileB[0] },
    ],
    `priority-1 site in /ws/b.rs must NOT be evicted by lower-priority site in /ws/a.rs merging with priority-0; got ${JSON.stringify(res.windows)}`,
  );
});

test("P1b-F1b [verbatimWindows]: same-file lower-priority site adjacent to priority-1 must NOT inflate priority-1 past remaining maxChars and destroy priority-1", () => {
  // Priority 0: /ws/app.rs L1 (43 chars) — fits (used=43)
  // Priority 1: /ws/app.rs L6 (43 chars) — fits alongside P0 (43 + 1 + 43 = 87 <= 90)
  // Priority 2: /ws/app.rs L7 (43 chars, adjacent to P1) — merging P1+P2 produces 87 chars,
  //             which fits maxChars=90 alone but exceeds remaining budget (43 + 1 + 87 = 131 > 90),
  //             causing emission to DROP BOTH P1 and P2!
  const lines = [
    "    call_site_priority_0_padding_aaaaaaa();", // L1 (idx 0, 43 chars)
    "",
    "",
    "",
    "",
    "    call_site_priority_1_padding_bbbbbbb();", // L6 (idx 5, 43 chars)
    "    lower_priority_site_2_padding_cccccc();", // L7 (idx 6, 43 chars)
  ];

  const res = mod.collectVerbatimWindows(
    [
      { file: "/ws/app.rs", line: 0 }, // priority 0
      { file: "/ws/app.rs", line: 5 }, // priority 1
      { file: "/ws/app.rs", line: 6 }, // priority 2
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 8,
      maxChars: 90,
      readLines: () => lines,
    },
  );

  assert.strictEqual(res.truncated, true);
  assert.deepStrictEqual(
    res.windows,
    [
      { file: "/ws/app.rs", startLine: 1, endLine: 1, text: lines[0] },
      { file: "/ws/app.rs", startLine: 6, endLine: 6, text: lines[5] },
    ],
    `priority-1 site at L6 must survive intact instead of being destroyed by merging with lower-priority L7; got ${JSON.stringify(res.windows)}`,
  );
});

test("P1b-F1c [verbatimWindows]: doomed higher-priority interval that exceeds remaining maxChars must NOT block a fitting lower-priority site from merging with priority-0", () => {
  // Priority 0: L1 (40 chars) — admitted (used=40)
  // Priority 1: L3 (70 chars) — fits maxChars=100 alone, but 40 + 1 + 70 = 111 > 100 (cannot be emitted!)
  // Priority 2: L2 (30 chars) — merges with P0 into L1..L2 (40 + 1 + 30 = 71 <= 100),
  //             but gets blocked if doomed L3 stays in `accepted` and forces a 142-char 3-way merge.
  const lines = [
    "    " + "a".repeat(36), // L1 (idx 0, 40 chars)
    "    " + "c".repeat(26), // L2 (idx 1, 30 chars)
    "    " + "b".repeat(66), // L3 (idx 2, 70 chars)
  ];

  const res = mod.collectVerbatimWindows(
    [
      { file: "/ws/app.rs", line: 0 }, // priority 0
      { file: "/ws/app.rs", line: 2 }, // priority 1 (doomed: 40 + 1 + 70 > 100)
      { file: "/ws/app.rs", line: 1 }, // priority 2 (fits with P0: 40 + 1 + 30 = 71 <= 100)
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 8,
      maxChars: 100,
      readLines: () => lines,
    },
  );

  assert.strictEqual(res.truncated, true);
  assert.deepStrictEqual(
    res.windows,
    [
      { file: "/ws/app.rs", startLine: 1, endLine: 2, text: `${lines[0]}\n${lines[1]}` },
    ],
    `fitting L2 must merge with P0 into L1..L2 rather than being blocked by doomed L3; got ${JSON.stringify(res.windows)}`,
  );
});

// ===========================================================================
// P1b-F2: importsSlice.ts (C#) — unclosed `#if` / `#region` blocks spanning
//         both `using` directives and non-import code emit unbalanced
//         preprocessor directives (`#if` without `#endif`, `#region` without
//         `#endregion`)
// ===========================================================================

function countDirective(text, name) {
  const re = new RegExp(`^\\s*#\\s*${name}\\b`, "gm");
  return (text.match(re) ?? []).length;
}

test("P1b-F2a [importsSlice C#]: whole-file `#if ... using ... class ... #endif` must NOT emit an unbalanced `#if` without `#endif`", () => {
  const wholeFileIf = [
    "#if NET8_0", // L1
    "using System;", // L2
    "using System.IO;", // L3
    "", // L4
    "public class Service {}", // L5
    "#endif", // L6
    "",
  ].join("\n");

  const got = mod.extractFileImports(wholeFileIf, "csharp");
  assert.ok(got !== undefined, "expected lines 2..3 using directives");
  assert.strictEqual(
    countDirective(got.text, "if"),
    countDirective(got.text, "endif"),
    `whole-file #if must never produce unbalanced #if without #endif; got L${got.startLine}-${got.endLine}:\n${got.text}`,
  );
  assert.strictEqual(got.startLine, 2);
  assert.strictEqual(got.endLine, 3);
  assert.strictEqual(got.text, "using System;\nusing System.IO;");

  // Nested case: whole-file `#if NET8_0` wrapping an inner balanced `#if DEBUG ... #endif`
  // around a conditional `using`, followed by a class and the outer `#endif`.
  const nestedWholeFileIf = [
    "#if NET8_0", // L1
    "using System;", // L2
    "#if DEBUG", // L3
    "using System.Diagnostics;", // L4
    "#endif", // L5
    "", // L6
    "public class Service {}", // L7
    "#endif", // L8
    "",
  ].join("\n");

  const gotNested = mod.extractFileImports(nestedWholeFileIf, "csharp");
  assert.ok(gotNested !== undefined, "expected lines 2..5 balanced imports");
  assert.strictEqual(
    countDirective(gotNested.text, "if"),
    countDirective(gotNested.text, "endif"),
    `nested inner #if DEBUG must stay balanced without pulling in unclosed outer #if NET8_0; got L${gotNested.startLine}-${gotNested.endLine}:\n${gotNested.text}`,
  );
  assert.strictEqual(gotNested.startLine, 2);
  assert.strictEqual(gotNested.endLine, 5);
});

test("P1b-F2b [importsSlice C#]: mid-header `#if` containing both `using` and type declaration (or `#else` with type) must NOT emit an unbalanced `#if`", () => {
  const midIfWithClass = [
    "using System;", // L1
    "#if DEBUG", // L2
    "using System.Diagnostics;", // L3
    "public class DebugOnly {}", // L4
    "#endif", // L5
    "",
  ].join("\n");

  const gotMid = mod.extractFileImports(midIfWithClass, "csharp");
  assert.ok(gotMid !== undefined, "expected balanced L1 using System;");
  assert.strictEqual(
    countDirective(gotMid.text, "if"),
    countDirective(gotMid.text, "endif"),
    `mid-header #if wrapping both using and class must NOT emit unbalanced #if; got L${gotMid.startLine}-${gotMid.endLine}:\n${gotMid.text}`,
  );
  assert.strictEqual(gotMid.startLine, 1);
  assert.strictEqual(gotMid.endLine, 1);

  const ifUsingElseClass = [
    "#if NET8_0", // L1
    "using System.Text.Json;", // L2
    "#else", // L3
    "public class Fallback {}", // L4
    "#endif", // L5
    "",
  ].join("\n");

  const gotElse = mod.extractFileImports(ifUsingElseClass, "csharp");
  assert.ok(gotElse !== undefined, "expected balanced using on L2");
  assert.strictEqual(
    countDirective(gotElse.text, "if"),
    countDirective(gotElse.text, "endif"),
    `#if ... using ... #else ... class ... #endif must NOT emit unbalanced #if; got L${gotElse.startLine}-${gotElse.endLine}:\n${gotElse.text}`,
  );
  assert.strictEqual(gotElse.startLine, 2);
  assert.strictEqual(gotElse.endLine, 2);
});

test("P1b-F2c [importsSlice C#]: `#region ... using ... #endregion` between using directives must include closing `#endregion` (never emit unbalanced `#region`)", () => {
  const src = [
    "using System;", // L1
    "#region Extra", // L2
    "using System.IO;", // L3
    "#endregion", // L4
    "", // L5
    "public class App {}", // L6
    "",
  ].join("\n");

  const got = mod.extractFileImports(src, "csharp");
  assert.ok(got !== undefined);
  assert.strictEqual(
    countDirective(got.text, "region"),
    countDirective(got.text, "endregion"),
    `#region spanning using directives must include matching #endregion; got L${got.startLine}-${got.endLine}:\n${got.text}`,
  );
  assert.strictEqual(got.startLine, 1);
  assert.strictEqual(got.endLine, 4);
  assert.ok(got.text.includes("#endregion"));
});
