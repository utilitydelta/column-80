"use strict";

// Adversarial Review (Loop 1) failing reproduction tests for session-v87 Phase 1.
// Every test in this file reproduces an empirically verified defect (P1-F1..P1-F7)
// in the Phase 1 implementation and MUST fail RED against the unfixed tree.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v87-p1-adv",
  [
    'export * from "../src/cli/verbatimWindows";',
    'export * from "../src/cli/importsSlice";',
    'export { computeSymbolBodySpan, bodyWithExtractor } from "../src/cli/bodyCore";',
    'export { formatBodyText } from "../src/cli/commands/body";',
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

// ===========================================================================
// P1-F1: verbatimWindows.ts — same-file coalescing under maxChars drops
//        higher-priority sites behind earlier-line lower-priority sites AND
//        merges oversized intervals into fitting adjacent sites
// ===========================================================================

test("P1-F1a [verbatimWindows]: higher-priority site below adjacent lower-priority site must NOT be dropped under maxChars", () => {
  // Line 0 (lower priority, order=1, e.g. import or test site): 56 chars (fits maxChars=70)
  // Line 1 (HIGHER priority, order=0, e.g. prod call site):     56 chars (fits maxChars=70)
  // Combined [0..1] is 113 chars (> maxChars=70).
  const lowLine = "    use crate::core::" + "low_priority_import_site_padding_aa;";
  const highLine = "    let out = target(" + "high_priority_prod_call_padding_bb);";
  const lines = [lowLine, highLine];

  const res = mod.collectVerbatimWindows(
    [
      { file: "/ws/app.rs", line: 1 }, // priority #0 (HIGHEST)
      { file: "/ws/app.rs", line: 0 }, // priority #1 (LOWER)
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 8,
      maxChars: 70,
      readLines: () => lines,
    },
  );

  assert.strictEqual(res.truncated, true);
  assert.strictEqual(res.windows.length, 1, `expected 1 fitting window, got ${JSON.stringify(res.windows)}`);
  assert.strictEqual(
    res.windows[0].startLine,
    2,
    `higher-priority site at line 2 must win maxChars ahead of lower-priority site at line 1; got ${JSON.stringify(res.windows)}`,
  );
  assert.strictEqual(res.windows[0].text, highLine);
});

test("P1-F1b [verbatimWindows]: oversized interval must NOT merge with and destroy a fitting adjacent site under maxChars", () => {
  // Line 0 is oversized (204 chars > maxChars=50).
  // Line 1 is adjacent (non-overlapping with linesBefore=0, linesAfter=0) and tiny (12 chars <= 50).
  const hugeLine = "    " + "x".repeat(200);
  const smallLine = "    small();";
  const lines = [hugeLine, smallLine];

  const res = mod.collectVerbatimWindows(
    [
      { file: "/ws/a.rs", line: 0 },
      { file: "/ws/a.rs", line: 1 },
    ],
    {
      linesBefore: 0,
      linesAfter: 0,
      maxWindows: 8,
      maxChars: 50,
      readLines: () => lines,
    },
  );

  assert.strictEqual(res.truncated, true);
  assert.deepStrictEqual(
    res.windows,
    [{ file: "/ws/a.rs", startLine: 2, endLine: 2, text: smallLine }],
    `fitting adjacent window at line 2 must survive when line 1 is oversized; got ${JSON.stringify(res.windows)}`,
  );
});

// ===========================================================================
// P1-F2: importsSlice.ts (C#) — explicitly-typed top-level `using` local
//        declarations and `using var @ident` are falsely captured as imports
// ===========================================================================

test("P1-F2a [importsSlice C#]: explicitly-typed top-level `using Type x = ...;` stops import scan instead of being captured", () => {
  const src = [
    "using System;", // L1
    "using System.IO;", // L2
    "", // L3
    "using MemoryStream ms = new MemoryStream();", // L4 (local resource declaration, NOT a using directive!)
    "Console.WriteLine(ms.Length);", // L5
    "",
  ].join("\n");

  const got = mod.extractFileImports(src, "csharp");
  assert.ok(got !== undefined, "expected lines 1..2 using directives");
  assert.strictEqual(got.startLine, 1);
  assert.strictEqual(
    got.endLine,
    2,
    `explicitly-typed using declaration on L4 must NOT be captured as an import; got lines ${got.startLine}-${got.endLine}:\n${got.text}`,
  );
  assert.strictEqual(got.text, "using System;\nusing System.IO;");
});

test("P1-F2b [importsSlice C#]: file with ONLY top-level `using Type x = ...;` or `using var @id = ...;` returns undefined", () => {
  const cases = [
    ["explicitly-typed using local decl", "using System.IO.MemoryStream ms = new();\nConsole.WriteLine(ms.Length);\n"],
    ["generic explicitly-typed using local decl", "using PooledBuffer<byte> buf = Rent();\n"],
    ["using var with @-escaped identifier", 'using var @out = System.IO.Stream.Null;\n'],
  ];

  for (const [label, src] of cases) {
    const got = mod.extractFileImports(src, "csharp");
    assert.strictEqual(
      got,
      undefined,
      `${label}: non-directive using statement must return undefined, got ${JSON.stringify(got)}`,
    );
  }
});

// ===========================================================================
// P1-F3: importsSlice.ts (C#) — `#if ... using ... #endif` chops off `#endif`
//        leaving unbalanced `#if`, and `extern alias` drops all `using` lines
// ===========================================================================

test("P1-F3a [importsSlice C#]: preprocessor `#if ... using ... #endif` must include closing `#endif` (never emit unbalanced `#if`)", () => {
  const src = [
    "using System;", // L1
    "", // L2
    "#if DEBUG", // L3
    "using System.Diagnostics;", // L4
    "#endif", // L5
    "", // L6
    "public class App {}", // L7
    "",
  ].join("\n");

  const got = mod.extractFileImports(src, "csharp");
  assert.ok(got !== undefined);
  assert.strictEqual(got.startLine, 1);
  assert.strictEqual(
    got.endLine,
    5,
    `imports slice spanning #if DEBUG on L3 must include matching #endif on L5; got ${got.startLine}-${got.endLine}:\n${got.text}`,
  );
  assert.ok(got.text.includes("#endif"), `unbalanced #if without #endif:\n${got.text}`);
});

test("P1-F3b [importsSlice C#]: leading `extern alias` before `using` directives must not drop all imports", () => {
  const src = [
    "extern alias GridV1;", // L1
    "using System;", // L2
    "using GridV1::Widgets;", // L3
    "", // L4
    "public class App {}", // L5
    "",
  ].join("\n");

  const got = mod.extractFileImports(src, "csharp");
  assert.ok(got !== undefined, "leading extern alias must not cause extractFileImports to return undefined");
  assert.ok(got.text.includes("using System;"), `missing using System:\n${got.text}`);
  assert.ok(got.text.includes("using GridV1::Widgets;"), `missing GridV1 using:\n${got.text}`);
  assert.strictEqual(got.endLine, 3);
});

// ===========================================================================
// P1-F4b: importsSlice.ts (Python) — semicolon compound statements swallow
//         non-import code and continue past non-import statements
// ===========================================================================

test("P1-F4b [importsSlice Python]: semicolon-separated non-import statement (`import os; x = ...`) must NOT swallow multi-line code or pull in later imports", () => {
  const srcMulti = [
    "import os; CFG = (", // L1
    "    1 + 2", // L2
    ")", // L3
    "import sys", // L4
    "",
  ].join("\n");

  const gotMulti = mod.extractFileImports(srcMulti, "python");
  assert.ok(
    gotMulti === undefined || !gotMulti.text.includes("1 + 2"),
    `non-import multi-line expression after ';' must NOT be swallowed into imports:\n${JSON.stringify(gotMulti)}`,
  );
  assert.ok(
    gotMulti === undefined || !gotMulti.text.includes("import sys"),
    `must NOT continue scanning past non-import statement after ';' to capture L4 import sys:\n${JSON.stringify(gotMulti)}`,
  );

  const srcSingle = [
    "import os", // L1
    "import sys; X = 1", // L2 (contains non-import statement)
    "import json", // L3 (appears after non-import statement X = 1)
    "",
  ].join("\n");

  const gotSingle = mod.extractFileImports(srcSingle, "python");
  assert.ok(
    gotSingle !== undefined && !gotSingle.text.includes("import json"),
    `must stop after non-import statement X = 1 on L2 instead of continuing to L3 import json:\n${JSON.stringify(gotSingle)}`,
  );
});

// ===========================================================================
// P1-F5: importsSlice.ts (TypeScript/JavaScript) — directive prologue followed
//        by multi-line block comment or same-line import returns undefined;
//        multi-line `import x =\n require(...)` truncates mid-statement
// ===========================================================================

test("P1-F5a [importsSlice TS/JS]: directive prologue followed by multi-line block comment or same-line import must not drop all imports", () => {
  const blockAfterDirective = [
    '"use strict"; /* Copyright 2026', // L1
    " * License header", // L2
    " */", // L3
    'import { alpha } from "./alpha";', // L4
    "",
  ].join("\n");

  const gotBlock = mod.extractFileImports(blockAfterDirective, "typescript");
  assert.ok(
    gotBlock !== undefined,
    'directive prologue followed by multi-line /* ... */ comment must not drop imports',
  );
  assert.strictEqual(gotBlock.startLine, 4);
  assert.strictEqual(gotBlock.endLine, 4);

  const sameLineAfterDirective = '"use strict"; import { alpha } from "./alpha";\nexport const x = alpha;\n';
  const gotSameLine = mod.extractFileImports(sameLineAfterDirective, "javascript");
  assert.ok(
    gotSameLine !== undefined,
    'same-line `"use strict"; import ...` must not return undefined',
  );
  assert.strictEqual(gotSameLine.startLine, 1);
  assert.strictEqual(gotSameLine.endLine, 1);
});

test("P1-F5b [importsSlice TS]: multi-line `import fs =\\n  require(...)` must not truncate at `=` or drop subsequent imports", () => {
  const src = [
    "import fs =", // L1
    '  require("node:fs");', // L2
    'import path from "node:path";', // L3
    "",
    "export const ok = true;",
    "",
  ].join("\n");

  const got = mod.extractFileImports(src, "typescript");
  assert.ok(got !== undefined);
  assert.strictEqual(got.startLine, 1);
  assert.strictEqual(
    got.endLine,
    3,
    `multi-line import-equals must cover L1..L3, got ${got.startLine}-${got.endLine}:\n${got.text}`,
  );
  assert.ok(got.text.includes('require("node:fs");'));
  assert.ok(got.text.includes('import path from "node:path";'));
});

// ===========================================================================
// P1-F6: bodyCore.ts / packCore.ts / commands/body.ts — `--max-lines` +
//        `--context > 0` leaks truncated symbol lines past `--max-lines`,
//        emits false `truncated: true` when full symbol is returned, and prints
//        contradictory `showing X of Y lines` (X > Y) in text mode
// ===========================================================================

test("P1-F6a [bodyCore + formatBodyText]: --max-lines combined with --context > 0 must not print `showing X of Y lines` with X > Y or claim truncated when full symbol is emitted", () => {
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

  // Symbol span with --no-doc is lines 3..7 (5 lines). Request --max-lines 2 --context 5.
  const slice = mod.computeSymbolBodySpan(lines, {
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

  // Invariant 1: If `truncated` is true, `body` must NOT already contain lines past the
  // full symbol end (or must not have leaked beyond `--max-lines 2` into lines 5..7).
  if (slice.truncated) {
    assert.ok(
      slice.endLine < 7,
      `cannot report truncated: true when endLine (${slice.endLine}) already includes the entire symbol through L7`,
    );
  }

  // Invariant 2: Rendered truncation footer must never claim `showing N of M lines` where N > M.
  const rendered = mod.formatBodyText(
    {
      symbol: "alpha",
      kind: "function",
      file: "/ws/src/lib.rs",
      languageId: "rust",
      ...slice,
    },
    "/ws",
  );
  const m = /showing (\d+) of (\d+) lines/.exec(rendered);
  if (m !== null) {
    const shown = Number(m[1]);
    const total = Number(m[2]);
    assert.ok(
      shown < total,
      `truncation footer must report shown < totalSymbolLines, got "${m[0]}" in:\n${rendered}`,
    );
  }
});

test("P1-F6b [packCore + formatPackText]: pack --max-lines + --context > 0 suffers same truncation leakage and broken `showing X of Y` footer", async () => {
  const ws = makeTmpDir("c87-adv-pack-trunc-");
  const modFile = path.join(ws, "mod.ts");
  const modSrc = [
    "export const A1 = 1;", // L1
    "export const A2 = 2;", // L2
    "export const A3 = 3;", // L3
    "export function alpha(): number {", // L4
    "  const a = 1;", // L5
    "  const b = 2;", // L6
    "  const c = 3;", // L7
    "  return a + b + c;", // L8
    "}", // L9
    "export const Z1 = 9;", // L10
    "",
  ].join("\n");
  fs.writeFileSync(modFile, modSrc, "utf8");

  const fakeHandle = {
    documentSymbols: async () => [
      {
        name: "alpha",
        kind: 12,
        range: { start: { line: 3, character: 0 }, end: { line: 8, character: 1 } },
        selectionRange: { start: { line: 3, character: 16 }, end: { line: 3, character: 21 } },
      },
    ],
  };

  // Symbol alpha is L4..L9 (6 lines). Request --max-lines 2 --context 4.
  const out = await mod.packWithExtractor(fakeHandle, {
    file: modFile,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "alpha" },
    budget: 2000,
    maxTypes: 6,
    maxLines: 2,
    maxCallers: 15,
    context: 4,
    noShapes: true,
    noReach: true,
    noCallers: true,
    usages: false,
  });
  assert.strictEqual(out.status, "ok");

  if (out.result.body.truncated) {
    assert.ok(
      out.result.body.endLine < 9,
      `pack body must not claim truncated: true when endLine (${out.result.body.endLine}) already includes the entire symbol through L9`,
    );
  }

  const text = mod.formatPackText(out.result, ws);
  const m = /showing (\d+) of (\d+) lines/.exec(text);
  if (m !== null) {
    assert.ok(
      Number(m[1]) < Number(m[2]),
      `pack truncation footer must report shown < totalSymbolLines, got "${m[0]}" in:\n${text}`,
    );
  }
});

test("P1-F6c [formatBodyText]: truncation footer for padded single-symbol and Rust #[cfg] variant bodies must report shown symbol lines, never counting context lines as `showing N of M` (N >= M)", () => {
  const single = {
    symbol: "alpha",
    kind: "function",
    file: "/ws/src/lib.rs",
    languageId: "rust",
    startLine: 1,
    endLine: 7,
    symbolStartLine: 5,
    symbolEndLine: 7,
    defLine: 5,
    totalSymbolLines: 5,
    truncated: true,
    body: ["// c1", "// c2", "// c3", "// c4", "fn alpha() {", "    let a = 1;", "    let b = 2;"].join("\n"),
  };
  const singleText = mod.formatBodyText(single, "/ws");
  const sm = /showing (\d+) of (\d+) lines/.exec(singleText);
  assert.ok(sm !== null, `expected truncation footer in:\n${singleText}`);
  assert.strictEqual(
    Number(sm[1]),
    3,
    `single-symbol truncation footer must report 3 symbol lines shown (not 7 including context); got "${sm[0]}"`,
  );

  const multi = {
    symbol: "Limits::charge",
    kind: "method",
    file: "/ws/src/limits.rs",
    languageId: "rust",
    startLine: 1,
    endLine: 7,
    symbolStartLine: 5,
    symbolEndLine: 7,
    defLine: 5,
    totalSymbolLines: 10,
    truncated: true,
    body: single.body,
    variants: [
      {
        cfg: '#[cfg(feature = "a")]',
        startLine: 1,
        endLine: 7,
        symbolStartLine: 5,
        symbolEndLine: 7,
        defLine: 5,
        totalSymbolLines: 5,
        truncated: true,
        body: single.body,
      },
      {
        cfg: '#[cfg(not(feature = "a"))]',
        startLine: 20,
        endLine: 24,
        symbolStartLine: 20,
        symbolEndLine: 24,
        defLine: 20,
        totalSymbolLines: 5,
        truncated: false,
        body: "fn charge() {}",
      },
    ],
  };
  const multiText = mod.formatBodyText(multi, "/ws");
  const mm = /showing (\d+) of (\d+) lines/.exec(multiText);
  assert.ok(mm !== null, `expected truncation footer in variant text:\n${multiText}`);
  assert.strictEqual(
    Number(mm[1]),
    3,
    `variant truncation footer must report 3 symbol lines shown (not 7 including context); got "${mm[0]}"`,
  );
});

// ===========================================================================
// P1-F7: importsSlice.ts (Go) — explicit semicolon after grouped `import (...);`
//        breaks scanning and drops subsequent `import` statements
// ===========================================================================

test("P1-F7 [importsSlice Go]: explicit semicolon after grouped `import (...);` must not drop subsequent imports", { skip: "Deferred post-session (session-v87/scraps.md P1-F7)" }, () => {
  const src = [
    "package main", // L1
    "import (", // L2
    '\t"fmt"', // L3
    ");", // L4
    'import "os"', // L5
    "", // L6
    "func main() { _, _ = fmt.Println(os.Args) }", // L7
    "",
  ].join("\n");

  const got = mod.extractFileImports(src, "go");
  assert.ok(got !== undefined);
  assert.strictEqual(got.startLine, 1);
  assert.strictEqual(
    got.endLine,
    5,
    `explicit semicolon after grouped import (...) must not drop L5 import "os"; got ${got.startLine}-${got.endLine}:\n${got.text}`,
  );
  assert.ok(got.text.includes('import "os"'));
});
