"use strict";

// White-box unit tests for session-v85 Phase 1 internal helpers, boundaries,
// and edge cases:
//   1. `outlineCore`: `applyOutlineBudget` (tier boundaries, 60-char doc cap,
//      UTF-8 byte ceiling, `zeroMeansUnlimited: false`, explicit `--budget` /
//      `--depth` preservation, no-compaction honesty) and
//      `allocateBatchOutlineBudgets` (water-filling, empty files, error
//      overhead, 25-file ceiling < 10,240 bytes) + CLI multi-file batch check.
//   2. `bodyCore`: `extractRustLeadingCfgAttributes` (multi-line, stacked,
//      `#[cfg_attr]` / `#![cfg]` / comments / strings / body exclusion),
//      `findEnclosingRustBlockCfgs` (`pub(in ...)`, nested mod+impl, out-of-line
//      `mod x;`, brace-traps in comments/raw strings/char literals), flat-LSP
//      fallback, and per-variant `formatBodyText` truncation.
//   3. `callersCore`: `findRustCfgTestModSpans` (`all(unix, test)` vs
//      `not(test)` / `any(test, ...)` / `mod tests;` / lexical brace traps),
//      `isTestCaller` (ancestor `/test/` dir isolation, C# `Contest` false-
//      positive guard, unreadable file fallback), and `CLI_DIRECT_CALLER_BOUND`
//      5000-node boundary reporting.
//   4. `commands/shape`: `formatShapeText` non-file URI and missing-line edges.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v85-p1-impl",
  [
    'export { DEFAULT_OUTLINE_BUDGET, DEFAULT_OUTLINE_DEPTH, allocateBatchOutlineBudgets, applyOutlineBudget, formatOutlineCompactionFooter, renderOutlineSymbolLines } from "../src/cli/outlineCore";',
    'export { formatOutlineText } from "../src/cli/commands/outline";',
    'export { bodyWithExtractor, extractRustLeadingCfgAttributes, findEnclosingRustBlockCfgs } from "../src/cli/bodyCore";',
    'export { formatBodyText } from "../src/cli/commands/body";',
    'export { formatShapeText } from "../src/cli/commands/shape";',
    'export { CLI_DIRECT_CALLER_BOUND, callersWithExtractor, findRustCfgTestModSpans, isTestCaller } from "../src/cli/callersCore";',
  ].join("\n") + "\n",
);

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function mkTmpDir(tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85i-${tag}-`)));
  tmpDirs.push(dir);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "600000",
        ...envExtra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`timeout running c80 ${args.join(" ")}`));
        return;
      }
      let json = null;
      if (args.includes("--json")) {
        try {
          json = JSON.parse(stdout.trim());
        } catch {
          json = null;
        }
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function stopDaemonSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    const st = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 10000,
    });
    if (st.status === 0) {
      const parsed = JSON.parse((st.stdout || "").trim());
      if (parsed?.result?.pid) trackedPids.add(parsed.result.pid);
    }
  } catch {
    // best effort
  }
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 10000,
    });
  } catch {
    // best effort
  }
}

test.after(() => {
  for (const sb of [...activeSandboxes]) {
    stopDaemonSync(sb.ws, sb.runtimeDir);
    fs.rmSync(sb.ws, { recursive: true, force: true });
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
    activeSandboxes.delete(sb);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  cleanupBundle();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. outlineCore: applyOutlineBudget & allocateBatchOutlineBudgets
// ---------------------------------------------------------------------------

function mkOutlineSym(name, startLine, opts = {}) {
  return {
    name,
    qualifiedName: opts.qualifiedName ?? name,
    kind: opts.kind ?? "function",
    signature: opts.signature ?? `export function ${name}(x: number): number`,
    startLine,
    endLine: opts.endLine ?? startLine + 2,
    defLine: startLine,
    exported: true,
    ...(opts.doc !== undefined ? { doc: opts.doc } : {}),
    ...(opts.children !== undefined ? { children: opts.children } : {}),
  };
}

test("applyOutlineBudget enforces exact 60-char doc boundary, UTF-8 byte safety, zeroMeansUnlimited=false, and honest compaction omission when nothing compacted", () => {
  const doc60 = "a".repeat(60);
  const doc61 = "b".repeat(61);
  const syms = [
    mkOutlineSym("exact60", 1, { doc: doc60 }),
    ...Array.from({ length: 40 }, (_, i) => mkOutlineSym(`fn_${i}`, 10 + i * 4, { doc: doc61 + " ".repeat(0) + "c".repeat(120) })),
  ];

  // Tier 1a preserves 60-char doc verbatim and trims >60-char docs to <=60 ending with "..."
  const t1a = mod.applyOutlineBudget(syms, {
    budget: 2000,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
  });
  assert.strictEqual(t1a.compaction?.stage, "docs-omitted");
  assert.strictEqual(t1a.symbols[0].doc, doc60);
  assert.ok(t1a.symbols.every((s, i) => s.doc === undefined || s.doc === syms[i].doc));

  // Explicit budget === DEFAULT_OUTLINE_BUDGET (2000) with budgetSpecified: true MUST NOT compact
  const explicit2000 = mod.applyOutlineBudget(syms, {
    budget: mod.DEFAULT_OUTLINE_BUDGET,
    budgetSpecified: true,
    depth: 2,
    depthSpecified: false,
  });
  assert.strictEqual(explicit2000.compaction, undefined);
  assert.strictEqual(explicit2000.truncated, true);
  assert.deepStrictEqual(explicit2000.symbols[1], syms[1]);

  // zeroMeansUnlimited: false with budget: 0 truncates to 0 symbols cleanly (never unlimited!)
  const zeroShare = mod.applyOutlineBudget(syms.slice(0, 3), {
    budget: 0,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    zeroMeansUnlimited: false,
  });
  assert.strictEqual(zeroShare.symbols.length, 0);
  assert.strictEqual(zeroShare.truncated, true);
  assert.strictEqual(zeroShare.omittedCount, 3);
  assert.strictEqual(zeroShare.compaction, undefined);

  // Doc-less, child-less symbols exceeding default budget must NOT fabricate a fake compaction stage
  const plainSyms = Array.from({ length: 300 }, (_, i) =>
    mkOutlineSym(`plain_fn_${String(i).padStart(3, "0")}`, i * 2 + 1),
  );
  const plainTrunc = mod.applyOutlineBudget(plainSyms, {
    budget: 500,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
  });
  assert.strictEqual(plainTrunc.truncated, true);
  assert.ok(plainTrunc.omittedCount > 0);
  assert.strictEqual(plainTrunc.compaction, undefined, "must not claim compaction when no docs or children existed");

  // UTF-8 multi-byte docstrings stay strictly under 10,240 bytes under default 2000-token budget
  const utf8Doc = "日本語のドキュメント説明文".repeat(12); // 156 chars, 468 UTF-8 bytes!
  const utf8Syms = Array.from({ length: 25 }, (_, i) => mkOutlineSym(`u_${i}`, i * 2 + 1, { doc: utf8Doc }));
  const utf8Res = mod.applyOutlineBudget(utf8Syms, {
    budget: 2000,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
  });
  assert.ok(utf8Res.compaction !== undefined, "UTF-8 byte-heavy outline must compact even when char count is < 8000");
  const renderedUtf8 = utf8Res.symbols.map((s) => mod.renderOutlineSymbolLines(s, 1).join("\n")).join("\n");
  assert.ok(Buffer.byteLength(renderedUtf8, "utf8") <= 2000 * 4);
});

test("allocateBatchOutlineBudgets handles empty files, error overhead, 25-file ceiling < 10,240 bytes, and explicit --budget / --depth preservation", () => {
  const longDoc = "Detailed explanation of deterministic transaction replay validation across local shard replicas and snapshots.";
  const mkFileResult = (name, fnCount, classCount = 0, methodsPerClass = 0) => {
    const symbols = [];
    let ln = 1;
    for (let i = 0; i < fnCount; i++) {
      symbols.push(mkOutlineSym(`${name}_fn_${i}`, ln, { doc: longDoc }));
      ln += 3;
    }
    for (let c = 0; c < classCount; c++) {
      const children = Array.from({ length: methodsPerClass }, (_, m) =>
        mkOutlineSym(`${name}_m_${c}_${m}`, ln + m + 1, { kind: "method", doc: longDoc }),
      );
      symbols.push(mkOutlineSym(`${name}_Cls_${c}`, ln, { kind: "class", doc: longDoc, children }));
      ln += methodsPerClass + 3;
    }
    return {
      file: `/ws/src/${name}.ts`,
      languageId: "typescript",
      totalLines: ln,
      symbols,
      truncated: false,
      omittedCount: 0,
    };
  };

  // 1. Empty file + 25 oversized files at default 2000-token budget stays strictly < 10,240 bytes
  const results26 = [
    mkFileResult("empty", 0),
    ...Array.from({ length: 25 }, (_, i) => mkFileResult(`big_${String(i).padStart(2, "0")}`, 10, 2, 5)),
  ];
  const headers26 = results26.map((r, i) => `src/${i === 0 ? "empty" : `big_${String(i - 1).padStart(2, "0")}`}.ts (typescript, ${r.totalLines} lines)`);
  const allocated26 = mod.allocateBatchOutlineBudgets({
    results: results26,
    headerTexts: headers26,
    budget: 2000,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    totalBatchItems: 28, // 2 missing error items in addition to 26 valid files
    extraOverheadBytes: 140,
  });
  assert.strictEqual(allocated26[0].symbols.length, 0);
  assert.strictEqual(allocated26[0].compaction, undefined);
  assert.strictEqual(allocated26[0].truncated, false);
  const fullText26 = allocated26
    .map((r, i) => {
      const lines = [headers26[i]];
      for (const s of r.symbols) lines.push(...mod.renderOutlineSymbolLines(s, 1));
      if (r.compaction) lines.push(mod.formatOutlineCompactionFooter(r.compaction));
      if (r.truncated && r.omittedCount > 0) lines.push(`... (+${r.omittedCount} more symbols omitted by --budget)`);
      return lines.join("\n");
    })
    .join("\n---\n");
  assert.ok(
    Buffer.byteLength(fullText26, "utf8") + 140 + 10 < 10_240,
    `26-file batch text must stay < 10,240 bytes, got ${Buffer.byteLength(fullText26, "utf8")}`,
  );

  // 2. Explicit --budget on batch never mutates retained docs/children
  const twoLarge = [mkFileResult("a", 15), mkFileResult("b", 15)];
  const twoHeaders = ["src/a.ts (typescript, 50 lines)", "src/b.ts (typescript, 50 lines)"];
  const explicitBatch = mod.allocateBatchOutlineBudgets({
    results: twoLarge,
    headerTexts: twoHeaders,
    budget: 600,
    budgetSpecified: true,
    depth: 2,
    depthSpecified: false,
    totalBatchItems: 2,
  });
  for (let i = 0; i < 2; i++) {
    assert.strictEqual(explicitBatch[i].compaction, undefined);
    for (let s = 0; s < explicitBatch[i].symbols.length; s++) {
      assert.deepStrictEqual(explicitBatch[i].symbols[s], twoLarge[i].symbols[s]);
    }
  }

  // 3. Explicit --depth 2 on batch never collapses depth-2 children
  const classBatch = [mkFileResult("c1", 0, 6, 8), mkFileResult("c2", 0, 6, 8)];
  const classHeaders = ["src/c1.ts (typescript, 80 lines)", "src/c2.ts (typescript, 80 lines)"];
  const depthLockedBatch = mod.allocateBatchOutlineBudgets({
    results: classBatch,
    headerTexts: classHeaders,
    budget: 1200,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: true,
    totalBatchItems: 2,
  });
  for (const res of depthLockedBatch) {
    assert.ok(!res.compaction || res.compaction.stage !== "depth-collapsed");
    for (const cls of res.symbols) {
      assert.strictEqual(cls.children.length, 8);
      assert.strictEqual(cls.childCount, undefined);
    }
  }
});

test("CLI E2E multi-file batch outline stays < 10,240 bytes at default budget while keeping small file untouched", async () => {
  const runtimeDir = mkTmpDir("batch-rt");
  fs.chmodSync(runtimeDir, 0o700);
  const ws = mkTmpDir("batch-ws");
  fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
  const sb = { ws, runtimeDir };
  activeSandboxes.add(sb);

  const longDoc =
    "Coordinates deterministic shard checkpoint validation, enforces idempotent write ordering, and maintains monotonic cursor offsets across replicas.";
  const makeMed = (prefix) =>
    Array.from(
      { length: 22 },
      (_, i) =>
        `/** ${longDoc} */\nexport function ${prefix}_${i}(value: string, count: number): number {\n  return value.length + count + ${i};\n}\n`,
    ).join("\n");
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true }, include: ["src"] }),
    "src/small.ts": "/** Tiny A. */\nexport function tinyA(x: number): number { return x + 1; }\n",
    "src/med1.ts": makeMed("alpha"),
    "src/med2.ts": makeMed("beta"),
    "src/med3.ts": makeMed("gamma"),
  });

  try {
    const batchFiles = ["src/small.ts", "src/med1.ts", "src/med2.ts", "src/med3.ts"];
    const unlimText = await runC80(["outline", ...batchFiles, "--budget", "0", "--wait-ready", "30000"], { cwd: ws, runtimeDir });
    assert.strictEqual(unlimText.status, 0);
    assert.ok(Buffer.byteLength(unlimText.stdout, "utf8") > 10_240);

    const defText = await runC80(["outline", ...batchFiles], { cwd: ws, runtimeDir });
    assert.strictEqual(defText.status, 0);
    assert.ok(Buffer.byteLength(defText.stdout, "utf8") < 10_240, `got ${Buffer.byteLength(defText.stdout, "utf8")} bytes`);

    const defJson = await runC80(["outline", ...batchFiles, "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(defJson.status, 0);
    const items = defJson.json.result.results;
    assert.strictEqual(items[0].result.compaction, undefined);
    assert.strictEqual(items[0].result.symbols[0].doc, "Tiny A.");
    assert.ok(items.slice(1).some((it) => it.result.compaction !== undefined || it.result.truncated === true));
  } finally {
    stopDaemonSync(ws, runtimeDir);
    activeSandboxes.delete(sb);
  }
});

// ---------------------------------------------------------------------------
// 2. bodyCore: Rust #[cfg(...)] lexical & enclosing-block edge cases
// ---------------------------------------------------------------------------

test("extractRustLeadingCfgAttributes handles multi-line, stacked, comments, raw strings, same-line, and rejects cfg_attr / inner / body attrs", () => {
  const rows = [
    {
      name: "multi-line #[cfg(all(...))] preserves string literal whitespace",
      lines: [
        "/// Leading doc.",
        "#[cfg(all(",
        '    feature = "two words",',
        '    not(target_os = "windows"),',
        "))]",
        "pub fn work() {}",
      ],
      defLine0: 5,
      rangeStart0: 0,
      expected: ['#[cfg(all(feature = "two words", not(target_os = "windows")))]'],
    },
    {
      name: "stacked #[cfg] + #[inline] + #[cfg_attr] extracts only #[cfg] in order",
      lines: [
        "#[cfg(unix)]",
        "#[inline]",
        "#[cfg_attr(test, allow(dead_code))]",
        '#[cfg(feature = "fast")]',
        "pub fn stacked() {}",
      ],
      defLine0: 4,
      rangeStart0: 0,
      expected: ["#[cfg(unix)]", '#[cfg(feature = "fast")]'],
    },
    {
      name: "same-line leading #[cfg(unix)] pub fn foo() {} is captured",
      lines: ["#[cfg(unix)] pub fn same_line() {}"],
      defLine0: 0,
      rangeStart0: 0,
      expected: ["#[cfg(unix)]"],
    },
    {
      name: "#[cfg] inside single-line body is NOT treated as leading",
      lines: ["pub fn body_cfg() { #[cfg(unix)] let _x = 1; }"],
      defLine0: 0,
      rangeStart0: 0,
      expected: [],
    },
    {
      name: "commented-out, doc-string, inner #![cfg], and #[cfg_attr] are strictly excluded",
      lines: [
        "// #[cfg(unix)]",
        "/// #[cfg(windows)]",
        "/* #[cfg(linux)] */",
        '#[doc = "#[cfg(macos)]"]',
        "#![cfg(unix)]",
        "#[cfg_attr(unix, inline)]",
        "pub fn rejected() {}",
      ],
      defLine0: 6,
      rangeStart0: 0,
      expected: [],
    },
    {
      name: "raw string containing ] inside preceding attribute does not break bracket balance",
      lines: [
        '#[doc = r#"contains ] bracket"#]',
        '#[cfg(feature = "after-raw")]',
        "pub fn after_raw() {}",
      ],
      defLine0: 2,
      rangeStart0: 0,
      expected: ['#[cfg(feature = "after-raw")]'],
    },
  ];

  for (const row of rows) {
    assert.deepStrictEqual(
      mod.extractRustLeadingCfgAttributes(row.lines, row.defLine0, row.rangeStart0),
      row.expected,
      `row [${row.name}]`,
    );
  }
});

test("findEnclosingRustBlockCfgs handles nested mod+impl, pub(in ...), out-of-line mod;, and brace traps in comments/raw strings/char literals", () => {
  const src = [
    "#[cfg(unix)]", // 0
    "mod external_decl;", // 1
    "", // 2
    "#[cfg(unix)]", // 3
    "pub(in crate::inner) mod platform {", // 4
    '    const TRAP_STR: &str = "}";', // 5
    '    const TRAP_RAW: &str = r#"}}}"#;', // 6
    "    const TRAP_CHAR: char = '}';", // 7
    "    // } /* } */", // 8
    "    /* nested /* } */ comment */", // 9
    '    #[cfg(feature = "fast")]', // 10
    "    impl Runner {", // 11
    "        pub fn go(&self) {}", // 12
    "    }", // 13
    "}", // 14
    "pub fn after_mod() {}", // 15
  ];

  assert.deepStrictEqual(mod.findEnclosingRustBlockCfgs(src, 12), [
    "#[cfg(unix)]",
    '#[cfg(feature = "fast")]',
  ]);
  assert.deepStrictEqual(mod.findEnclosingRustBlockCfgs(src, 15), []);
});

test("bodyWithExtractor resolves flat SymbolInformation Rust enclosing #[cfg] arms via fallback and renders per-variant truncation", async () => {
  const ws = mkTmpDir("flat-cfg");
  const rsSrc = [
    "pub struct S;", // L1
    '#[cfg(target_os = "linux")]', // L2
    "impl S {", // L3
    "    pub fn run(&self) -> i32 {", // L4
    "        let a = 1;", // L5
    "        let b = 2;", // L6
    "        a + b", // L7
    "    }", // L8
    "}", // L9
    '#[cfg(not(target_os = "linux"))]', // L10
    "impl S {", // L11
    "    pub fn run(&self) -> i32 {", // L12
    "        0", // L13
    "    }", // L14
    "}", // L15
    "",
  ].join("\n");
  writeFiles(ws, { "src/s.rs": rsSrc });
  const file = fs.realpathSync(path.join(ws, "src/s.rs"));

  // Flat LSP SymbolInformation-shaped items (no children hierarchy, only containerName)
  const flatEx = {
    documentSymbols: async () => [
      {
        name: "run",
        kind: 6,
        containerName: "impl S",
        location: { range: { start: { line: 3, character: 4 }, end: { line: 7, character: 5 } } },
      },
      {
        name: "run",
        kind: 6,
        containerName: "impl S",
        location: { range: { start: { line: 11, character: 4 }, end: { line: 13, character: 5 } } },
      },
    ],
  };

  const out = await mod.bodyWithExtractor(flatEx, {
    file,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "S::run" },
    noDoc: false,
    maxLines: 3,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.variants.length, 2);
  assert.strictEqual(out.result.variants[0].cfg, '#[cfg(target_os = "linux")]');
  assert.strictEqual(out.result.variants[0].truncated, true);
  assert.strictEqual(out.result.variants[1].cfg, '#[cfg(not(target_os = "linux"))]');
  assert.strictEqual(out.result.variants[1].truncated, false);

  const text = mod.formatBodyText(out.result, ws);
  assert.ok(text.includes("showing 3 of 5 lines"));
  assert.strictEqual((text.match(/showing \d+ of \d+ lines/g) || []).length, 1, "only arm 0 is truncated");
});

// ---------------------------------------------------------------------------
// 3. callersCore: Rust #[cfg(test)] spans, ancestor isolation, 5000-node bound
// ---------------------------------------------------------------------------

test("findRustCfgTestModSpans handles all(unix, test), rejects not(test)/any(test,...)/mod;, and survives brace traps", () => {
  const lines = [
    "#[cfg(test)]", // 0
    "mod external_tests;", // 1
    "pub fn prod_0() {}", // 2
    "#[cfg(not(test))]", // 3
    "mod prod_mod {", // 4
    "    pub fn prod_1() {}", // 5
    "}", // 6
    '#[cfg(any(test, feature = "bench"))]', // 7
    "mod shared_mod {", // 8
    "    pub fn prod_2() {}", // 9
    "}", // 10
    "#[cfg(all(unix, test))]", // 11
    "#[allow(dead_code)]", // 12
    "pub(crate) mod unix_tests {", // 13
    '    const S1: &str = "}";', // 14
    '    const S2: &[u8] = br##"}}}"##;', // 15
    "    const C1: char = '}';", // 16
    "    // }", // 17
    "    /* outer /* } */ */", // 18
    "    fn helper() {}", // 19
    "}", // 20
    "pub fn prod_after() {}", // 21
  ];

  const spans = mod.findRustCfgTestModSpans(lines);
  assert.deepStrictEqual(spans, [{ startLine0: 13, endLine0: 20 }]);
});

test("isTestCaller isolates ancestor directories above workspaceRoot, guards C# Contest false positive, and degrades cleanly on unreadable files", () => {
  // Workspace nested inside a parent folder named `test` and `UnitTest`
  const outer = mkTmpDir("anc");
  const pyWs = path.join(outer, "test", "myrepo");
  const csWs = path.join(outer, "UnitTest", "myrepo");
  writeFiles(pyWs, { "src/app.py": "def run(): pass\n" });
  writeFiles(csWs, {
    "src/Service.cs": "public class Service { public void Run() {} }\n",
    "src/Contest/Handler.cs": "public class Handler { public void Go() {} }\n",
    "src/Contest.cs": "public class Contest { public void Go() {} }\n",
  });

  const rows = [
    {
      name: "Python prod file under ancestor /test/ dir is NOT test",
      input: {
        languageId: "python",
        name: "run",
        filePath: fs.realpathSync(path.join(pyWs, "src/app.py")),
        workspaceRoot: fs.realpathSync(pyWs),
        inWorkspace: true,
        lines: ["def run(): pass"],
        rangeStartLine0: 0,
        selectionStartLine0: 0,
      },
      expected: false,
    },
    {
      name: "C# prod file under ancestor /UnitTest/ dir is NOT test",
      input: {
        languageId: "csharp",
        name: "Run",
        filePath: fs.realpathSync(path.join(csWs, "src/Service.cs")),
        workspaceRoot: fs.realpathSync(csWs),
        inWorkspace: true,
        lines: ["public class Service { public void Run() {} }"],
        rangeStartLine0: 0,
        selectionStartLine0: 0,
      },
      expected: false,
    },
    {
      name: "C# Contest directory is NOT test",
      input: {
        languageId: "csharp",
        name: "Go",
        filePath: fs.realpathSync(path.join(csWs, "src/Contest/Handler.cs")),
        workspaceRoot: fs.realpathSync(csWs),
        inWorkspace: true,
        lines: ["public class Handler { public void Go() {} }"],
        rangeStartLine0: 0,
        selectionStartLine0: 0,
      },
      expected: false,
    },
    {
      name: "C# Contest.cs basename is NOT test",
      input: {
        languageId: "csharp",
        name: "Go",
        filePath: fs.realpathSync(path.join(csWs, "src/Contest.cs")),
        workspaceRoot: fs.realpathSync(csWs),
        inWorkspace: true,
        lines: ["public class Contest { public void Go() {} }"],
        rangeStartLine0: 0,
        selectionStartLine0: 0,
      },
      expected: false,
    },
    {
      name: "Unreadable *_test.go file still classifies via path rule",
      input: {
        languageId: "go",
        name: "helper",
        filePath: path.join(outer, "pkg", "core_test.go"),
        workspaceRoot: outer,
        inWorkspace: true,
        lines: undefined,
        rangeStartLine0: 0,
        selectionStartLine0: 0,
      },
      expected: true,
    },
    {
      name: "Unreadable prod .rs file degrades safely to false",
      input: {
        languageId: "rust",
        name: "prod",
        filePath: path.join(outer, "src", "lib.rs"),
        workspaceRoot: outer,
        inWorkspace: true,
        lines: undefined,
        rangeStartLine0: 0,
        selectionStartLine0: 0,
      },
      expected: false,
    },
  ];

  for (const row of rows) {
    assert.strictEqual(mod.isTestCaller(row.input), row.expected, `row [${row.name}]`);
  }
});

test("callersWithExtractor enforces CLI_DIRECT_CALLER_BOUND === 5000 and reports accurate bound when > 5000 callers arrive", async () => {
  assert.strictEqual(mod.CLI_DIRECT_CALLER_BOUND, 5000);
  const ws = mkTmpDir("cap5000");
  writeFiles(ws, { "src/lib.rs": "pub fn hot() {}\n" });
  const file = fs.realpathSync(path.join(ws, "src/lib.rs"));
  const uri = pathToFileURL(file).href;
  const targetItem = {
    name: "hot",
    kind: 12,
    uri,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 15 } },
    selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } },
  };
  const incoming5001 = Array.from({ length: 5001 }, (_, i) => ({
    from: {
      name: `c_${i}`,
      kind: 12,
      uri,
      range: { start: { line: i + 1, character: 0 }, end: { line: i + 1, character: 10 } },
      selectionRange: { start: { line: i + 1, character: 0 }, end: { line: i + 1, character: 5 } },
    },
    fromRanges: [{ start: { line: i + 1, character: 0 }, end: { line: i + 1, character: 3 } }],
  }));

  const fakeEx = {
    documentSymbols: async () => [
      {
        name: "hot",
        kind: 12,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 15 } },
        selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } },
        children: [],
      },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [targetItem],
    incomingCalls: async () => incoming5001,
  };

  const out = await mod.callersWithExtractor(fakeEx, {
    file,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "hot" },
    usages: false,
    reach: false,
    maxCallers: 20,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.provenZero, false);
  assert.strictEqual(out.result.truncated, true);
  assert.match(out.result.unverifiedReason, /5000-node bound/);
});

// ---------------------------------------------------------------------------
// 4. commands/shape: formatShapeText edge cases
// ---------------------------------------------------------------------------

test("formatShapeText preserves non-file URIs and formats relative path without :line when definedLine is omitted", () => {
  const ws = mkTmpDir("shp-edge");
  writeFiles(ws, { "src/a.cs": "public class A {}\n" });
  const absFile = fs.realpathSync(path.join(ws, "src/a.cs"));

  const nonFile = mod.formatShapeText(
    {
      typeName: "Gen",
      languageId: "csharp",
      definedIn: "roslyn-source-generated://Gen.g.cs",
      definedLine: 4,
      defs: [],
      block: "class Gen {}",
      dropped: [],
      droppedBy: [],
    },
    ws,
  );
  assert.strictEqual(nonFile.split("\n")[0], "Gen (csharp) in roslyn-source-generated://Gen.g.cs:4");

  const noLine = mod.formatShapeText(
    {
      typeName: "A",
      languageId: "csharp",
      definedIn: absFile,
      defs: [],
      block: "class A {}",
      dropped: [],
      droppedBy: [],
    },
    ws,
  );
  assert.strictEqual(noLine.split("\n")[0], "A (csharp) in src/a.cs");
});

// ---------------------------------------------------------------------------
// 5. Targeted regression invariants for batch footers, Rust container identity,
//    Rust #[cfg(test)] items/usages, and c80d idle timeout bounds
// ---------------------------------------------------------------------------

test("allocateBatchOutlineBudgets reports the shared batch budget in compaction footers and reclaims unused compaction reserve after truncation", () => {
  const longDoc =
    "Validates shard transaction replay boundaries, verifies monotonic sequence numbers, and checks quorum durability invariants.";
  const mkDocFile = (name) => ({
    file: `/ws/src/${name}.ts`,
    languageId: "typescript",
    totalLines: 120,
    symbols: Array.from({ length: 24 }, (_, i) =>
      mkOutlineSym(`${name}_op_${String(i).padStart(2, "0")}`, i * 4 + 1, { doc: longDoc }),
    ),
    truncated: false,
    omittedCount: 0,
  });

  const batchBudget = 2000;
  const allocated = mod.allocateBatchOutlineBudgets({
    results: [mkDocFile("alpha"), mkDocFile("beta"), mkDocFile("gamma")],
    headerTexts: [
      "src/alpha.ts (typescript, 120 lines)",
      "src/beta.ts (typescript, 120 lines)",
      "src/gamma.ts (typescript, 120 lines)",
    ],
    budget: batchBudget,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    totalBatchItems: 3,
  });

  const compacted = allocated.filter((r) => r.compaction !== undefined);
  assert.ok(compacted.length >= 1, "rig sanity: at least one file must compact");
  for (const res of compacted) {
    assert.strictEqual(
      res.compaction.budgetTokens,
      batchBudget,
      `batch compaction must report batch budget ${batchBudget}, not internal share ${res.compaction.budgetTokens}`,
    );
    const footer = mod.formatOutlineCompactionFooter(res.compaction);
    assert.ok(footer.includes(`${batchBudget}-token budget`), `unexpected footer: ${footer}`);
  }

  // File whose compactable classes sit at the tail: truncation drops all classes,
  // leaving compaction === undefined, so the fallback reclaims unused compactReserve.
  const tailCompactable = Array.from({ length: 28 }, (_, i) => ({
    file: `/ws/crates/storage/src/engine/worker_${String(i).padStart(2, "0")}.rs`,
    languageId: "rust",
    totalLines: 200,
    symbols: [
      ...Array.from({ length: 12 }, (_, s) =>
        mkOutlineSym(`step_${String(s).padStart(2, "0")}`, s * 5 + 1, {
          signature: `pub fn step_${String(s).padStart(2, "0")}(x: u64) -> u64`,
        }),
      ),
      mkOutlineSym("TailContainer", 150, {
        kind: "struct",
        signature: "pub struct TailContainer",
        children: [mkOutlineSym("m", 151, { kind: "method", signature: "pub fn m(&self)" })],
      }),
    ],
    truncated: false,
    omittedCount: 0,
  }));
  const tailHeaders = tailCompactable.map(
    (_, i) => `crates/storage/src/engine/worker_${String(i).padStart(2, "0")}.rs (rust, 200 lines)`,
  );
  const tailOut = mod.allocateBatchOutlineBudgets({
    results: tailCompactable,
    headerTexts: tailHeaders,
    budget: 2000,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    totalBatchItems: 28,
  });
  assert.ok(
    tailOut[0].symbols.length >= 2,
    `reclaiming unused compactReserve should retain >= 2 flat functions; got ${tailOut[0].symbols.length}`,
  );
  assert.strictEqual(tailOut[0].compaction, undefined);
});

test("bodyWithExtractor enforces canonical Rust impl/trait container identity and ignores impl-Trait types in function signatures", async () => {
  const mkRange = (sL, sC, eL, eC) => ({
    start: { line: sL, character: sC },
    end: { line: eL, character: eC },
  });

  const rows = [
    {
      name: "refuses From<u32> for Token vs From<String> for Token",
      symbolSpec: "Token::from",
      expectStatus: "ambiguous",
      src: [
        "pub struct Token;",
        "#[cfg(unix)]",
        "impl From<u32> for Token {",
        "    fn from(_: u32) -> Self { Token }",
        "}",
        "#[cfg(unix)]",
        "impl From<String> for Token {",
        "    fn from(_: String) -> Self { Token }",
        "}",
      ],
      symbols: [
        {
          name: "impl From<u32> for Token",
          kind: 19,
          range: mkRange(1, 0, 4, 1),
          selectionRange: mkRange(2, 0, 2, 24),
          children: [{ name: "from", kind: 6, range: mkRange(3, 4, 3, 37), selectionRange: mkRange(3, 7, 3, 11) }],
        },
        {
          name: "impl From<String> for Token",
          kind: 19,
          range: mkRange(5, 0, 8, 1),
          selectionRange: mkRange(6, 0, 6, 27),
          children: [{ name: "from", kind: 6, range: mkRange(7, 4, 7, 40), selectionRange: mkRange(7, 7, 7, 11) }],
        },
      ],
    },
    {
      name: "refuses inherent impl Token vs trait impl Display for Token",
      symbolSpec: "Token::fmt",
      expectStatus: "ambiguous",
      src: [
        "pub struct Token;",
        "#[cfg(unix)]",
        "impl Token {",
        "    pub fn fmt(&self) -> usize { 1 }",
        "}",
        "#[cfg(unix)]",
        "impl Display for Token {",
        "    fn fmt(&self) -> usize { 2 }",
        "}",
      ],
      symbols: [
        {
          name: "impl Token",
          kind: 19,
          range: mkRange(1, 0, 4, 1),
          selectionRange: mkRange(2, 0, 2, 10),
          children: [{ name: "fmt", kind: 6, range: mkRange(3, 4, 3, 36), selectionRange: mkRange(3, 11, 3, 14) }],
        },
        {
          name: "impl Display for Token",
          kind: 19,
          range: mkRange(5, 0, 8, 1),
          selectionRange: mkRange(6, 0, 6, 22),
          children: [{ name: "fmt", kind: 6, range: mkRange(7, 4, 7, 32), selectionRange: mkRange(7, 7, 7, 10) }],
        },
      ],
    },
    {
      name: "refuses flat LSP Display vs Debug impls via source-level enclosing block headers",
      symbolSpec: "Token::fmt",
      expectStatus: "ambiguous",
      src: [
        "pub struct Token;",
        "#[cfg(unix)]",
        "impl fmt::Display for Token {",
        "    fn fmt(&self) -> usize { 1 }",
        "}",
        "#[cfg(unix)]",
        "impl fmt::Debug for Token {",
        "    fn fmt(&self) -> usize { 2 }",
        "}",
      ],
      symbols: [
        { name: "fmt", kind: 6, containerName: "impl fmt::Display for Token", location: { range: mkRange(3, 4, 3, 32) } },
        { name: "fmt", kind: 6, containerName: "impl fmt::Debug for Token", location: { range: mkRange(7, 4, 7, 32) } },
      ],
    },
    {
      name: "merges two #[cfg] arms of the exact same trait impl fmt::Display for Token",
      symbolSpec: "Token::fmt",
      expectStatus: "ok",
      expectVariants: 2,
      src: [
        "pub struct Token;",
        '#[cfg(feature = "a")]',
        "impl fmt::Display for Token {",
        "    fn fmt(&self) -> usize { 1 }",
        "}",
        '#[cfg(not(feature = "a"))]',
        "impl fmt::Display for Token {",
        "    fn fmt(&self) -> usize { 2 }",
        "}",
      ],
      symbols: [
        {
          name: "impl fmt::Display for Token",
          kind: 19,
          range: mkRange(1, 0, 4, 1),
          selectionRange: mkRange(2, 0, 2, 27),
          children: [{ name: "fmt", kind: 6, range: mkRange(3, 4, 3, 32), selectionRange: mkRange(3, 7, 3, 10) }],
        },
        {
          name: "impl fmt::Display for Token",
          kind: 19,
          range: mkRange(5, 0, 8, 1),
          selectionRange: mkRange(6, 0, 6, 27),
          children: [{ name: "fmt", kind: 6, range: mkRange(7, 4, 7, 32), selectionRange: mkRange(7, 7, 7, 10) }],
        },
      ],
    },
    {
      name: "merges single-line #[cfg] impl arms without duplicating cfg attribute",
      symbolSpec: "Foo::run",
      expectStatus: "ok",
      expectVariants: 2,
      expectCfgs: ['#[cfg(feature = "a")]', '#[cfg(not(feature = "a"))]'],
      src: [
        '#[cfg(feature = "a")] impl Foo { pub fn run(&self) -> usize { 1 } }',
        '#[cfg(not(feature = "a"))] impl Foo { pub fn run(&self) -> usize { 2 } }',
      ],
      symbols: [
        {
          name: "impl Foo",
          kind: 19,
          range: mkRange(0, 0, 0, 67),
          selectionRange: mkRange(0, 22, 0, 30),
          children: [{ name: "run", kind: 6, range: mkRange(0, 33, 0, 65), selectionRange: mkRange(0, 40, 0, 43) }],
        },
        {
          name: "impl Foo",
          kind: 19,
          range: mkRange(1, 0, 1, 72),
          selectionRange: mkRange(1, 27, 1, 35),
          children: [{ name: "run", kind: 6, range: mkRange(1, 38, 1, 70), selectionRange: mkRange(1, 45, 1, 48) }],
        },
      ],
    },
  ];

  for (const row of rows) {
    const dir = mkTmpDir("rust-id");
    writeFiles(dir, { "src/lib.rs": row.src.join("\n") + "\n" });
    const file = fs.realpathSync(path.join(dir, "src/lib.rs"));
    const out = await mod.bodyWithExtractor(
      { documentSymbols: async () => row.symbols },
      { file, languageId: "rust", target: { kind: "symbol", symbolSpec: row.symbolSpec }, noDoc: false, maxLines: 0 },
    );
    assert.strictEqual(out.status, row.expectStatus, `row [${row.name}]: got ${JSON.stringify(out)}`);
    if (row.expectVariants !== undefined) {
      assert.strictEqual(out.result.variants?.length, row.expectVariants, `row [${row.name}]`);
    }
    if (row.expectCfgs !== undefined) {
      assert.deepStrictEqual(
        out.result.variants.map((v) => v.cfg),
        row.expectCfgs,
        `row [${row.name}]`,
      );
    }
  }

  // `impl Trait` in fn parameter/return types must never register as an enclosing impl block.
  const implTraitLines = [
    "#[cfg(unix)]",
    "pub fn helper(x: impl Display) -> impl Debug {",
    "    fn nested() {}",
    "    x",
    "}",
  ];
  assert.deepStrictEqual(mod.findEnclosingRustBlockCfgs(implTraitLines, 2), []);
});

test("findRustCfgTestModSpans covers #[cfg(test)] fn/impl/trait with modifiers and inline blocks, and --no-tests filters Rust usages", async () => {
  const lines = [
    "#[cfg(test)]", // 0
    "pub async unsafe fn async_helper(", // 1
    "    _buf: [u8; { 1 + 1 }],", // 2
    ") -> [u8; { 2 + 2 }] {", // 3
    "    [0; 4]", // 4
    "}", // 5
    "#[cfg(test)]", // 6
    'extern "C" fn ffi_helper() {', // 7
    "    target()", // 8
    "}", // 9
    "#[cfg(test)]", // 10
    "pub trait TestExt {", // 11
    "    fn run_test(&self) { target() }", // 12
    "}", // 13
    "#[cfg(test)]", // 14
    "fn bodyless_proto();", // 15
    "pub fn prod() { target() }", // 16
  ];
  const spans = mod.findRustCfgTestModSpans(lines);
  assert.deepStrictEqual(spans, [
    { startLine0: 1, endLine0: 5 },
    { startLine0: 7, endLine0: 9 },
    { startLine0: 11, endLine0: 13 },
  ]);

  const ws = mkTmpDir("rust-usages");
  const rsSrc = [
    "pub fn target() -> usize { 1 }", // L1 (0)
    "", // L2 (1)
    "#[cfg(test)]", // L3 (2)
    "fn helper_only_in_test() -> usize {", // L4 (3)
    "    target()", // L5 (4)
    "}", // L6 (5)
    "", // L7 (6)
    "pub fn prod_user() -> usize {", // L8 (7)
    "    target()", // L9 (8)
    "}", // L10 (9)
  ].join("\n") + "\n";
  writeFiles(ws, { "src/lib.rs": rsSrc });
  const file = fs.realpathSync(path.join(ws, "src/lib.rs"));
  const uri = pathToFileURL(file).href;
  const targetItem = {
    name: "target",
    kind: 12,
    uri,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 30 } },
    selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } },
  };
  const fakeEx = {
    documentSymbols: async () => [
      {
        name: "target",
        kind: 12,
        range: targetItem.range,
        selectionRange: targetItem.selectionRange,
        children: [],
      },
    ],
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [targetItem],
    incomingCalls: async () => [],
    references: async () => [
      { uri, line: 4, character: 4 },
      { uri, line: 8, character: 4 },
    ],
  };

  const out = await mod.callersWithExtractor(fakeEx, {
    file,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: true,
    reach: false,
    noTests: true,
    maxCallers: 20,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.usages.length, 1);
  assert.ok(out.result.usages[0].text.includes("prod_user"), `expected only prod usage, got ${out.result.usages[0].text}`);
  assert.ok(!out.result.usages[0].text.includes("helper_only_in_test"));
});

test("CLI E2E c80d rejects C80_IDLE_MS above signed 32-bit timeout max (2_147_483_648) and falls back to 1_800_000", async () => {
  const runtimeDir = mkTmpDir("idle-max-rt");
  fs.chmodSync(runtimeDir, 0o700);
  const ws = mkTmpDir("idle-max-ws");
  fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFiles(ws, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { noEmit: true } }),
    "src/a.ts": "export const x = 1;\n",
  });
  const sb = { ws, runtimeDir };
  activeSandboxes.add(sb);
  try {
    const warm = await runC80(["warm", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir,
      envExtra: { C80_IDLE_MS: "2147483648" },
    });
    assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout}\n${warm.stderr}`);
    if (warm.json?.result?.pid) trackedPids.add(warm.json.result.pid);

    await new Promise((r) => setTimeout(r, 150));

    const st = await runC80(["status", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir,
      envExtra: { C80_IDLE_MS: "2147483648" },
    });
    assert.strictEqual(st.status, 0);
    assert.strictEqual(st.json?.result?.running, true);
    assert.strictEqual(st.json?.result?.idleMs, 1_800_000);
  } finally {
    stopDaemonSync(ws, runtimeDir);
    activeSandboxes.delete(sb);
  }
});

test("findRustCfgTestModSpans and isTestCaller handle inner #![cfg(test)], #[test] fn bodies with modifiers/const generics, and reject #![cfg(not(test))]/any", () => {
  const ws = mkTmpDir("rust-inner-test");

  // File-level #![cfg(test)] spans entire file in both findRustCfgTestModSpans and isTestCaller.
  const fileCfgLines = [
    "//! Helper module.",
    "#![allow(dead_code)]",
    "#![cfg(test)]",
    "pub fn helper_a() { target(); }",
    "pub fn helper_b() { target(); }",
  ];
  assert.deepStrictEqual(mod.findRustCfgTestModSpans(fileCfgLines), [{ startLine0: 0, endLine0: 4 }]);

  // Inline mod with duplicate #![cfg(test)] + #![cfg(all(unix, test))] emits one span;
  // #![cfg(not(test))] and #![cfg(any(test, feature = "bench"))] emit none;
  // plain #[test] / #[tokio::test] / #[test_case] are NOT in findRustCfgTestModSpans
  // but ARE classified as tests across their full body by isTestCaller.
  const mixedLines = [
    "mod inner_helpers {", // 0
    "    #![cfg(test)]", // 1
    "    #![cfg(all(unix, test))]", // 2
    "    pub fn h() { target(); }", // 3
    "}", // 4
    "mod prod_not_test {", // 5
    "    #![cfg(not(test))]", // 6
    "    pub fn p1() { target(); }", // 7
    "}", // 8
    "mod prod_any_test {", // 9
    '    #![cfg(any(test, feature = "bench"))]', // 10
    "    pub fn p2() { target(); }", // 11
    "}", // 12
    "#[tokio::test(flavor = \"multi_thread\")]", // 13
    "#[should_panic]", // 14
    "pub(crate) async fn long_test<F: Fn(u32) -> Arr<{ CAP }>>(_f: F) -> Arr<{ if 1 < 2 { CAP } else { 0 } }> {", // 15
    "    let a = 1;", // 16
    "    let b = 2;", // 17
    "    let c = 3;", // 18
    "    let d = 4;", // 19
    "    target(a + b + c + d);", // 20
    "    Arr([0; CAP])", // 21
    "}", // 22
    "#[test_case(1, 2)]", // 23
    "fn tc_proto();", // 24
    "", // 25
    "", // 26
    "", // 27
    "pub fn prod_after_proto() { target(0); }", // 28
  ];

  assert.deepStrictEqual(mod.findRustCfgTestModSpans(mixedLines), [{ startLine0: 0, endLine0: 4 }]);

  const filePath = path.join(ws, "src", "lib.rs");
  writeFiles(ws, { "src/lib.rs": mixedLines.join("\n") + "\n" });
  const cache = new Map();
  const rows = [
    { name: "inline #![cfg(test)] helper", line0: 3, expected: true },
    { name: "inline #![cfg(not(test))] prod", line0: 7, expected: false },
    { name: "inline #![cfg(any(test, ...))] prod", line0: 11, expected: false },
    { name: "stacked #[tokio::test] + const-generic body line > 3 below attr", line0: 20, expected: true },
    { name: "prod fn after bodyless #[test_case] prototype is not tainted", line0: 28, expected: false },
  ];
  for (const row of rows) {
    assert.strictEqual(
      mod.isTestCaller({
        languageId: "rust",
        name: "",
        filePath,
        workspaceRoot: ws,
        inWorkspace: true,
        lines: mixedLines,
        rangeStartLine0: row.line0,
        selectionStartLine0: row.line0,
        rustCfgTestCache: cache,
      }),
      row.expected,
      `row [${row.name}]`,
    );
  }
});

test("findEnclosingRustBlockCfgs skips nested const-generic angle brackets and bodyWithExtractor preserves same-line nested mod + impl cfgs without cfg_attr or inner #![cfg]", async () => {
  const constGenericLines = [
    '#[cfg(feature = "cg")]', // 0
    "impl<T> Arr<{ if 1 < 2 { CAP } else { 0 } }>", // 1
    "where", // 2
    "    T: Fn(u32) -> Arr<{ CAP + 1 }>,", // 3
    "{", // 4
    "    pub fn run(&self) -> usize { CAP }", // 5
    "}", // 6
    "pub fn outside() {}", // 7
  ];
  assert.deepStrictEqual(mod.findEnclosingRustBlockCfgs(constGenericLines, 5, 11), ['#[cfg(feature = "cg")]']);
  assert.deepStrictEqual(mod.findEnclosingRustBlockCfgs(constGenericLines, 7, 7), []);

  // Same-line nested mod + impl with stacked outer/inner #[cfg] while excluding #[cfg_attr] and #![cfg].
  const ws = mkTmpDir("same-line-cfg");
  const src = [
    "pub struct Foo;", // 0
    "#[cfg(unix)]", // 1
    'mod m { #![cfg(feature = "ignored_inner")] #[cfg_attr(unix, inline)] #[cfg(feature = "a")] impl Foo { pub fn run(&self) -> usize { 1 } } }', // 2
    "#[cfg(unix)]", // 3
    'mod m { #[cfg(not(feature = "a"))] impl Foo { pub fn run(&self) -> usize { 2 } } }', // 4
  ];
  writeFiles(ws, { "src/lib.rs": src.join("\n") + "\n" });
  const file = fs.realpathSync(path.join(ws, "src/lib.rs"));
  const mkRange = (sL, sC, eL, eC) => ({
    start: { line: sL, character: sC },
    end: { line: eL, character: eC },
  });
  const fakeEx = {
    documentSymbols: async () => [
      {
        name: "m",
        kind: 2,
        range: mkRange(1, 0, 2, src[2].length),
        selectionRange: mkRange(2, 4, 2, 5),
        children: [
          {
            name: "impl Foo",
            kind: 19,
            range: mkRange(2, 69, 2, src[2].length - 2),
            selectionRange: mkRange(2, 91, 2, 99),
            children: [
              {
                name: "run",
                kind: 6,
                range: mkRange(2, 102, 2, 134),
                selectionRange: mkRange(2, 109, 2, 112),
              },
            ],
          },
        ],
      },
      {
        name: "m",
        kind: 2,
        range: mkRange(3, 0, 4, src[4].length),
        selectionRange: mkRange(4, 4, 4, 5),
        children: [
          {
            name: "impl Foo",
            kind: 19,
            range: mkRange(4, 8, 4, src[4].length - 2),
            selectionRange: mkRange(4, 35, 4, 43),
            children: [
              {
                name: "run",
                kind: 6,
                range: mkRange(4, 46, 4, 78),
                selectionRange: mkRange(4, 53, 4, 56),
              },
            ],
          },
        ],
      },
    ],
  };

  const out = await mod.bodyWithExtractor(fakeEx, {
    file,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Foo::run" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(out.status, "ok");
  assert.deepStrictEqual(
    out.result.variants.map((v) => v.cfg),
    ['#[cfg(unix)] #[cfg(feature = "a")]', '#[cfg(unix)] #[cfg(not(feature = "a"))]'],
  );
});

test("allocateBatchOutlineBudgets keeps tiny files whose untouched size is smaller than a 0-symbol footer and degrades cleanly when total floor exceeds budget", () => {
  const tiny = {
    file: "/ws/t.ts",
    languageId: "typescript",
    totalLines: 1,
    symbols: [mkOutlineSym("a", 1, { endLine: 1, signature: "const a = 1" })],
    truncated: false,
    omittedCount: 0,
  };
  const huge = {
    file: "/ws/very/deep/path/to/component/module/implementation/service_handler_worker.ts",
    languageId: "typescript",
    totalLines: 300,
    symbols: Array.from({ length: 30 }, (_, i) => mkOutlineSym(`h_${i}`, i * 5 + 1)),
    truncated: false,
    omittedCount: 0,
  };
  const headers = [
    "t.ts (typescript, 1 lines)",
    "very/deep/path/to/component/module/implementation/service_handler_worker.ts (typescript, 300 lines)",
  ];

  // Even under an impossible 20-token (80-byte) budget below the combined floor,
  // tiny file stays untouched (smaller than a 41-byte truncation footer!) and
  // huge file degrades cleanly to 0 symbols without throwing or negative counts.
  const out = mod.allocateBatchOutlineBudgets({
    results: [tiny, huge],
    headerTexts: headers,
    budget: 20,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    totalBatchItems: 2,
  });
  assert.strictEqual(out[0].symbols.length, 1, "tiny file smaller than 0-symbol footer must stay untouched");
  assert.strictEqual(out[0].truncated, false);
  assert.strictEqual(out[1].symbols.length, 0);
  assert.strictEqual(out[1].truncated, true);
  assert.strictEqual(out[1].omittedCount, 30);
});
