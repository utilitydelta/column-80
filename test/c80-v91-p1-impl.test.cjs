"use strict";

// White-box unit tests for `c80 find` & bare-symbol target resolution:
//   1. `--kind` CSV parser & aliases (`parseFindKindFilter`).
//   2. `--file` path/substring normalizer (`normalizeFindFileFilter`, `matchesFindFileFilter`).
//   3. Strict workspace-only URI & path boundary filter (`isWorkspaceOwnedFindFile`, `resolveWorkspaceFindUri`).
//   4. Query decomposition & deterministic match tiers (`extractFindQueryTerm`, `computeFindMatchTier`).
//   5. 5-language symbol normalization, 4-level ranking, exact bare selection, and
//      surrogate-safe 160-char body-stripped signatures (`normalizeWorkspaceSymbols`,
//      `dedupeAndRankFindCandidates`, `selectExactBareCandidates`).
//   6. Shell-safe single & round-robin batch budgeting (`applyFindBudget`, `applyBatchFindBudget`,
//      `formatFindText`, `formatBatchFindText`).
//   7. Bare-symbol vs file-path target classifier (`classifyTargetInput`).
//   8. Workspace language discovery (`discoverWorkspaceLanguages`) including `.git` boundary
//      isolation and `package.json`-only JS workspaces.
//   9. `statsCore` `"find"` attribution (`RECORDED_COMMANDS`, `SessionStatsLog`).
//  10. Isolated JS workspace live E2E (`jsconfig.json` AND `package.json`-only).
//
// Run: SKIP_LIVE=1 node --test test/c80-v91-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");

const { mod, cleanup } = bundleCore(
  "c80-v91-p1-impl",
  [
    'export { DEFAULT_FIND_BUDGET, DEFAULT_FIND_MAX_RESULTS, FIND_SHELL_SAFE_BYTES, MAX_FIND_SIGNATURE_CHARS, adjustDeclarationLine0, applyBatchFindBudget, applyFindBudget, canonicalFindLanguage, compareFindCandidates, computeFindMatchTier, dedupeAndRankFindCandidates, extractExplicitOverloadSuffix, extractFindQueryTerm, findEnclosingPythonClass, findEnclosingRustContainer, findRelPath, flattenDocumentSymbolsForFind, formatBatchFindOmittedFooter, formatBatchFindText, formatFindEntryLine, formatFindText, isWorkspaceOwnedFindFile, matchesFindFileFilter, normalizeFindFileFilter, normalizeWorkspaceSymbols, parseFindKindFilter, preserveExplicitTargetSuffix, resolveFindResultLanguageId, resolveWorkspaceFindUri, selectExactBareCandidates } from "../src/cli/findCore";',
    'export { classifyTargetInput } from "../src/cli/addressing";',
    'export { discoverWorkspaceLanguages } from "../src/cli/projectPool";',
    'export { RECORDED_COMMANDS, SessionStatsLog } from "../src/cli/statsCore";',
    'export { buildBatchFindOutcome } from "../src/cli/commands/find";',
  ].join("\n"),
);

const tempDirs = [];
function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function isPidAliveNonZombie(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0) {
        const state = stat.slice(close + 2).trim()[0];
        if (state === "Z" || state === "X") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function runC80(args, { cwd, runtimeDir, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`c80 ${args.join(" ")} timed out`));
    }, timeoutMs);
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

test.after(() => {
  cleanup();
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. `--kind` parser & validation
// ---------------------------------------------------------------------------

test("parseFindKindFilter normalizes canonical kinds and aliases and rejects invalid input", () => {
  const validRows = [
    { name: "fn alias", input: "fn", expected: ["function"] },
    { name: "func alias", input: "FUNC", expected: ["function"] },
    { name: "const alias", input: "const", expected: ["constant"] },
    { name: "var alias", input: "var", expected: ["variable"] },
    { name: "mod alias", input: "mod", expected: ["module"] },
    { name: "property alias", input: "property,prop", expected: ["field"] },
    { name: "constructor without prototype collision", input: "constructor", expected: ["constructor"] },
    { name: "mixed csv with whitespace", input: " struct , Enum , fn , interface ", expected: ["struct", "enum", "function", "interface"] },
  ];
  for (const row of validRows) {
    const res = mod.parseFindKindFilter(row.input);
    assert.strictEqual(res.ok, true, `row '${row.name}' should succeed: ${res.message}`);
    assert.deepStrictEqual([...res.kinds].sort(), [...row.expected].sort(), `row '${row.name}' kinds mismatch`);
  }

  const invalidRows = [
    { name: "empty string", input: "" },
    { name: "whitespace only", input: "   " },
    { name: "trailing comma", input: "struct," },
    { name: "leading comma", input: ",struct" },
    { name: "unknown kind", input: "banana" },
    { name: "mixed valid + unknown", input: "struct,notakind" },
    { name: "prototype key toString", input: "toString" },
    { name: "prototype key valueOf", input: "valueOf" },
  ];
  for (const row of invalidRows) {
    const res = mod.parseFindKindFilter(row.input);
    assert.strictEqual(res.ok, false, `row '${row.name}' must fail`);
    assert.ok(typeof res.message === "string" && res.message.length > 0, `row '${row.name}' needs non-empty error`);
  }
});

// ---------------------------------------------------------------------------
// 2. `--file` normalization & matching
// ---------------------------------------------------------------------------

test("normalizeFindFileFilter normalizes Windows backslashes, ./ prefix, trailing slash boundaries, and workspace-absolute paths", () => {
  const ws = mkTempDir("c91-fileflt-");
  const rows = [
    { name: "backslashes", raw: "services\\shipping\\manifest.ts", rel: "src/services/shipping/manifest.ts", expectedNorm: "services/shipping/manifest.ts", matches: true },
    { name: "leading ./", raw: "./src/usage.ts", rel: "src/usage.ts", expectedNorm: "src/usage.ts", matches: true },
    { name: "trailing slash matches nested file", raw: "src/services/billing/", rel: "src/services/billing/invoice.ts", expectedNorm: "src/services/billing/", matches: true },
    { name: "trailing slash does NOT leak sibling prefix", raw: "src/", rel: "tests/src_helper.ts", expectedNorm: "src/", matches: false },
    { name: "trailing slash matches nested dir segment", raw: "src/", rel: "packages/api/src/index.ts", expectedNorm: "src/", matches: true },
    { name: "multiple trailing slashes collapse to one", raw: "./src///", rel: "src/app.ts", expectedNorm: "src/", matches: true },
    { name: "windows trailing backslash preserved as /", raw: "src\\", rel: "tests/src_helper.ts", expectedNorm: "src/", matches: false },
    { name: "workspace-absolute file", raw: path.join(ws, "src", "ledger.ts"), rel: "src/ledger.ts", expectedNorm: "src/ledger.ts", matches: true },
    { name: "workspace-absolute dir with trailing slash", raw: `${path.join(ws, "src")}${path.sep}`, rel: "tests/src_helper.ts", expectedNorm: "src/", matches: false },
    { name: "workspace-absolute root matches all files", raw: ws, rel: "src/ledger.ts", expectedNorm: "", matches: true },
    { name: "workspace-absolute root with trailing slash matches all files", raw: `${ws}${path.sep}`, rel: "src/ledger.ts", expectedNorm: "", matches: true },
    { name: "dot relative matches all files", raw: ".", rel: "src/ledger.ts", expectedNorm: "", matches: true },
    { name: "dot-slash matches all files", raw: "./", rel: "src/ledger.ts", expectedNorm: "", matches: true },
    { name: "non-matching dir", raw: "services/unknown", rel: "src/services/billing/invoice.ts", expectedNorm: "services/unknown", matches: false },
  ];
  for (const row of rows) {
    const norm = mod.normalizeFindFileFilter(row.raw, ws);
    assert.strictEqual(norm, row.expectedNorm, `row '${row.name}' normalized filter mismatch`);
    assert.strictEqual(mod.matchesFindFileFilter(row.rel, norm), row.matches, `row '${row.name}' match mismatch`);
  }
});

// ---------------------------------------------------------------------------
// 3. Workspace-only URI & path boundary enforcement
// ---------------------------------------------------------------------------

test("resolveWorkspaceFindUri enforces canonical workspace boundaries, file:// scheme, and forbidden directory exclusions", () => {
  const ws = mkTempDir("c91-wsbound-");
  const sibling = `${ws}-sibling`;
  const rows = [
    { name: "normal workspace file", uri: pathToFileURL(path.join(ws, "src/app.ts")).href, exists: true, ok: true, rel: "src/app.ts" },
    { name: "sibling prefix escape", uri: pathToFileURL(path.join(sibling, "src/app.ts")).href, exists: true, ok: false },
    { name: "roslyn source generated scheme", uri: "roslyn-source-generated://0001/Demo.cs", exists: true, ok: false },
    { name: "untitled scheme", uri: "untitled:Untitled-1", exists: true, ok: false },
    { name: "node_modules excluded", uri: pathToFileURL(path.join(ws, "node_modules/pkg/index.d.ts")).href, exists: true, ok: false },
    { name: "target excluded", uri: pathToFileURL(path.join(ws, "target/debug/gen.rs")).href, exists: true, ok: false },
    { name: "vendor excluded", uri: pathToFileURL(path.join(ws, "vendor/mod/a.go")).href, exists: true, ok: false },
    { name: ".venv excluded", uri: pathToFileURL(path.join(ws, ".venv/lib/x.py")).href, exists: true, ok: false },
    { name: "obj excluded (mixed case)", uri: pathToFileURL(path.join(ws, "Obj/Debug/Gen.cs")).href, exists: true, ok: false },
    { name: "bin excluded (nested)", uri: pathToFileURL(path.join(ws, "src/Bin/Debug/Gen.cs")).href, exists: true, ok: false },
    { name: ".git excluded", uri: pathToFileURL(path.join(ws, ".git/hooks/pre.py")).href, exists: true, ok: false },
    { name: "missing disk file rejected", uri: pathToFileURL(path.join(ws, "src/deleted.ts")).href, exists: false, ok: false },
    { name: "file named target.rs in src is allowed", uri: pathToFileURL(path.join(ws, "src/target.rs")).href, exists: true, ok: true, rel: "src/target.rs" },
  ];
  for (const row of rows) {
    const res = mod.resolveWorkspaceFindUri(row.uri, ws, () => row.exists);
    if (row.ok) {
      assert.ok(res !== undefined, `row '${row.name}' expected accepted`);
      assert.strictEqual(res.relPath, row.rel, `row '${row.name}' relPath mismatch`);
    } else {
      assert.strictEqual(res, undefined, `row '${row.name}' expected rejected`);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Query decomposition & match tier rules
// ---------------------------------------------------------------------------

test("computeFindMatchTier ranks exact > ci-exact > prefix > substring and prevents bare queries matching container prefixes", () => {
  const rows = [
    { name: "bare exact", query: "ClusterVNodeStartup", symbol: "ClusterVNodeStartup", qn: "ClusterVNodeStartup", expected: 0 },
    { name: "bare does NOT match method via container prefix", query: "ClusterVNodeStartup", symbol: "StartNode", qn: "ClusterVNodeStartup.StartNode", expected: null },
    { name: "bare ci-exact", query: "ranktarget", symbol: "RankTarget", qn: "RankTarget", expected: 1 },
    { name: "bare prefix", query: "RankTarget", symbol: "RankTargetBeta", qn: "RankTargetBeta", expected: 2 },
    { name: "bare substring", query: "RankTarget", symbol: "WrapRankTargetProd", qn: "WrapRankTargetProd", expected: 3 },
    { name: "bare unrelated fuzzy dropped", query: "RankTarget", symbol: "RT_unrelated_x", qn: "RT_unrelated_x", expected: null },
    { name: "qualified :: exact vs dotted qn", query: "LedgerService::postEntry", symbol: "postEntry", qn: "LedgerService.postEntry", expected: 0 },
    { name: "qualified . exact vs :: qn", query: "ShardCore.admit_writes", symbol: "admit_writes", qn: "ShardCore::admit_writes", expected: 0 },
    { name: "qualified container mismatch rejected", query: "AlphaStore::flush", symbol: "flush", qn: "BetaStore.flush", expected: null },
    { name: "qualified nested suffix match", query: "Inner.run", symbol: "run", qn: "Outer.Inner.run", expected: 0 },
    { name: "qualified prefix on leaf", query: "LedgerService::post", symbol: "postEntry", qn: "LedgerService.postEntry", expected: 2 },
    { name: "qualified C# overload strips parens", query: "Store.Process(int)", symbol: "Process", qn: "Store.Process", expected: 0 },
  ];
  for (const row of rows) {
    const tier = mod.computeFindMatchTier(row.query, row.symbol, row.qn);
    assert.strictEqual(tier, row.expected, `row '${row.name}' expected tier ${row.expected}, got ${tier}`);
  }

  const term = mod.extractFindQueryTerm("Store.Process(int)");
  assert.strictEqual(term.isQualified, true);
  assert.deepStrictEqual(term.containers, ["Store"]);
  assert.strictEqual(term.lspQuery, "Process");
});

// ---------------------------------------------------------------------------
// 5. 5-language normalization, signature capping, & 4-level deterministic ranking
// ---------------------------------------------------------------------------

test("normalizeWorkspaceSymbols handles all 5 languages, drops import lines, recovers enclosing containers, and caps signatures <= 160 chars", () => {
  const ws = mkTempDir("c91-norm-");
  const files = {
    [path.join(ws, "src/shard.rs")]: [
      "use crate::other::ShardCore;",
      "",
      "#[derive(Debug)]",
      "pub struct ShardCore {",
      "    pub id: u64,",
      "}",
      "",
      "impl ShardCore {",
      "    pub fn admit_writes(&self, n: usize) -> bool {",
      '        let _secret = "RUST_SECRET";',
      "        n > 0",
      "    }",
      "}",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    #[test]",
      "    fn admit_writes_test() {}",
      "}",
    ].join("\n"),
    [path.join(ws, "table/table.go")]: [
      "package table",
      "type Table struct { n int }",
      "func (t *Table) Size() int {",
      "    return t.n",
      "}",
    ].join("\n"),
    [path.join(ws, "src/digest.py")]: [
      "from other import consume",
      "class TokenBucket:",
      "    def consume(self, n: int) -> bool:",
      "        return n > 0",
    ].join("\n"),
    [path.join(ws, "src/Startup.cs")]: [
      "namespace Demo.Core;",
      "public sealed class ClusterVNodeStartup",
      "{",
      '    public string StartNode() => "CS_SECRET";',
      "}",
    ].join("\n"),
    [path.join(ws, "src/long.ts")]: [
      `export function longFn(${"a".repeat(220)}: string): string {`,
      '  return "TS_SECRET";',
      "}",
    ].join("\n"),
  };
  const fileExists = (p) => Object.prototype.hasOwnProperty.call(files, p);
  const readText = (p) => files[p];

  // Rust: import line dropped, derive line skipped to `pub struct ShardCore`, impl method gets `ShardCore::admit_writes`, #[cfg(test)] marked isTest
  const rustCands = mod.normalizeWorkspaceSymbols({
    query: "admit_writes",
    extractorLanguageId: "rust",
    workspaceRoot: ws,
    fileExists,
    readText,
    rawItems: [
      { name: "admit_writes", kind: 6, containerName: "shard", location: { uri: pathToFileURL(path.join(ws, "src/shard.rs")).href, range: { start: { line: 8, character: 4 }, end: { line: 11, character: 5 } } } },
      { name: "admit_writes_test", kind: 12, location: { uri: pathToFileURL(path.join(ws, "src/shard.rs")).href, range: { start: { line: 16, character: 4 }, end: { line: 17, character: 29 } } } },
    ],
  });
  assert.strictEqual(rustCands.length, 2);
  assert.strictEqual(rustCands[0].entry.qualifiedName, "ShardCore::admit_writes");
  assert.strictEqual(rustCands[0].entry.target, "src/shard.rs::ShardCore::admit_writes");
  assert.strictEqual(rustCands[0].entry.isTest, false);
  assert.ok(!rustCands[0].entry.signature.includes("RUST_SECRET"));
  assert.strictEqual(rustCands[1].entry.isTest, true);
  assert.strictEqual(rustCands[1].entry.line, 18, "should skip #[test] attribute line to fn declaration");

  // Rust import line is dropped even when LSP returns it
  const rustImport = mod.normalizeWorkspaceSymbols({
    query: "ShardCore",
    extractorLanguageId: "rust",
    workspaceRoot: ws,
    fileExists,
    readText,
    rawItems: [
      { name: "ShardCore", kind: 23, location: { uri: pathToFileURL(path.join(ws, "src/shard.rs")).href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 30 } } } },
      { name: "ShardCore", kind: 23, containerName: "shard", location: { uri: pathToFileURL(path.join(ws, "src/shard.rs")).href, range: { start: { line: 2, character: 0 }, end: { line: 5, character: 1 } } } },
    ],
  });
  assert.strictEqual(rustImport.length, 1);
  assert.strictEqual(rustImport[0].entry.line, 4, "should advance past #[derive(Debug)] to struct line");
  assert.strictEqual(rustImport[0].entry.qualifiedName, "ShardCore");

  // Go receiver normalization: `table.(*Table).Size` -> `Table.Size`
  const goCands = mod.normalizeWorkspaceSymbols({
    query: "Table.Size",
    extractorLanguageId: "go",
    workspaceRoot: ws,
    fileExists,
    readText,
    rawItems: [
      { name: "table.(*Table).Size", kind: 6, containerName: "example.com/demo/table", location: { uri: pathToFileURL(path.join(ws, "table/table.go")).href, range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } } } },
    ],
  });
  assert.strictEqual(goCands.length, 1);
  assert.strictEqual(goCands[0].entry.symbol, "Size");
  assert.strictEqual(goCands[0].entry.qualifiedName, "Table.Size");
  assert.strictEqual(goCands[0].entry.target, "table/table.go::Table.Size");
  assert.strictEqual(goCands[0].exported, true);

  // Python: `from other import consume` dropped; indented `def consume` gets `TokenBucket.consume`
  const pyCands = mod.normalizeWorkspaceSymbols({
    query: "consume",
    extractorLanguageId: "python",
    workspaceRoot: ws,
    fileExists,
    readText,
    rawItems: [
      { name: "consume", kind: 13, location: { uri: pathToFileURL(path.join(ws, "src/digest.py")).href, range: { start: { line: 0, character: 18 }, end: { line: 0, character: 25 } } } },
      { name: "consume", kind: 6, containerName: "digest", location: { uri: pathToFileURL(path.join(ws, "src/digest.py")).href, range: { start: { line: 2, character: 4 }, end: { line: 3, character: 20 } } } },
    ],
  });
  assert.strictEqual(pyCands.length, 1);
  assert.strictEqual(pyCands[0].entry.qualifiedName, "TokenBucket.consume");
  assert.strictEqual(pyCands[0].entry.target, "src/digest.py::TokenBucket.consume");

  // C#: Roslyn namespace stripped from top-level class, outer class kept on method, `=>` body stripped, multi-TFM deduped
  const csCands = mod.dedupeAndRankFindCandidates(
    mod.normalizeWorkspaceSymbols({
      query: "StartNode",
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
      rawItems: [
        { name: "StartNode()", kind: 6, containerName: "in Demo.Core.ClusterVNodeStartup (project Demo (net8.0))", location: { uri: pathToFileURL(path.join(ws, "src/Startup.cs")).href, range: { start: { line: 3, character: 18 }, end: { line: 3, character: 27 } } } },
        { name: "StartNode()", kind: 6, containerName: "in Demo.Core.ClusterVNodeStartup (project Demo (net9.0))", location: { uri: pathToFileURL(path.join(ws, "src/Startup.cs")).href, range: { start: { line: 3, character: 18 }, end: { line: 3, character: 27 } } } },
      ],
    }),
  );
  assert.strictEqual(csCands.length, 1, "multi-TFM duplicates must collapse to 1");
  assert.strictEqual(csCands[0].entry.qualifiedName, "ClusterVNodeStartup.StartNode");
  assert.ok(!csCands[0].entry.signature.includes("CS_SECRET"), "expression body must be stripped");

  // TS long signature capped <= 160 chars & body stripped
  const tsLong = mod.normalizeWorkspaceSymbols({
    query: "longFn",
    extractorLanguageId: "typescript",
    workspaceRoot: ws,
    fileExists,
    readText,
    rawItems: [
      { name: "longFn", kind: 12, kindModifiers: "export", location: { uri: pathToFileURL(path.join(ws, "src/long.ts")).href, range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } } } },
    ],
  });
  assert.strictEqual(tsLong.length, 1);
  assert.ok(tsLong[0].entry.signature.length <= mod.MAX_FIND_SIGNATURE_CHARS);
  assert.ok(tsLong[0].entry.signature.endsWith("..."));
  assert.ok(!tsLong[0].entry.signature.includes("TS_SECRET"));
});

test("selectExactBareCandidates drops prefix/substring distractors and preserves distinct exact collisions", () => {
  const ws = mkTempDir("c91-exact-");
  const mk = (file, line, symbol, qn, tier) => ({
    entry: {
      symbol,
      qualifiedName: qn,
      kind: "function",
      file: path.join(ws, file),
      line,
      languageId: "typescript",
      signature: `export function ${symbol}()`,
      isTest: false,
      target: `${file}::${qn}`,
    },
    relPath: file,
    exported: true,
    matchTier: tier,
  });

  const exact = mod.selectExactBareCandidates([
    mk("src/a.ts", 10, "collectUsageWindowsExtended", "collectUsageWindowsExtended", 2),
    mk("src/a.ts", 5, "collectUsageWindows", "collectUsageWindows", 0),
    mk("src/a.ts", 5, "collectUsageWindows", "Ns.collectUsageWindows", 0),
    mk("src/b.ts", 3, "wrapCollectUsageWindows", "wrapCollectUsageWindows", 3),
  ]);
  assert.strictEqual(exact.length, 1, "same (file, line) collapses and distractors are dropped");
  assert.strictEqual(exact[0].qualifiedName, "Ns.collectUsageWindows");

  const dup = mod.selectExactBareCandidates([
    mk("src/b.ts", 1, "dup", "dup", 0),
    mk("src/a.ts", 1, "dup", "dup", 0),
  ]);
  assert.strictEqual(dup.length, 2, "distinct files remain ambiguous");
  assert.strictEqual(dup[0].target, "src/a.ts::dup");
  assert.strictEqual(dup[1].target, "src/b.ts::dup");

  // Same (file, line) distinct containers MUST NOT collapse (e.g., two inline classes on line 1).
  const sameLineDistinct = mod.selectExactBareCandidates([
    mk("src/coll.ts", 1, "sameLineRun", "Alpha.sameLineRun", 0),
    mk("src/coll.ts", 1, "sameLineRun", "Beta.sameLineRun", 0),
  ]);
  assert.strictEqual(sameLineDistinct.length, 2, "distinct containers on the same line must remain ambiguous");
  assert.deepStrictEqual(
    sameLineDistinct.map((e) => e.qualifiedName),
    ["Alpha.sameLineRun", "Beta.sameLineRun"],
  );

  // Bare entry + two distinct containers on the same line drops only the bare duplicate, keeping both containers.
  const sameLineBareAndTwo = mod.selectExactBareCandidates([
    mk("src/coll.ts", 1, "sameLineRun", "sameLineRun", 0),
    mk("src/coll.ts", 1, "sameLineRun", "Alpha.sameLineRun", 0),
    mk("src/coll.ts", 1, "sameLineRun", "Beta.sameLineRun", 0),
  ]);
  assert.strictEqual(sameLineBareAndTwo.length, 2, "bare alias collapses while both distinct containers stay");
  assert.deepStrictEqual(
    sameLineBareAndTwo.map((e) => e.qualifiedName),
    ["Alpha.sameLineRun", "Beta.sameLineRun"],
  );

  // Equivalent qualifier separators (`::` vs `.`) on the same (file, line) collapse to 1.
  const sameLineSepNorm = mod.selectExactBareCandidates([
    mk("src/a.rs", 7, "run", "Mod::run", 0),
    mk("src/a.rs", 7, "run", "Mod.run", 0),
  ]);
  assert.strictEqual(sameLineSepNorm.length, 1, "equivalent :: and . qualified names on same line collapse");
});

test("findEnclosingRustContainer handles URL strings, comments, raw strings, char literals, lifetimes, multi-line where clauses, and single-line impls", () => {
  const urlLines = [
    "pub struct Server { pub port: u16 }",
    "impl Server {",
    '    pub fn endpoint(&self) -> &\'static str { "https://example.com" }',
    '    pub fn brace_in_str(&self) -> &\'static str { "{ not a brace \\"{" }',
    "    pub fn brace_in_char(&self) -> char { '{' }",
    '    pub fn raw_str(&self) -> &\'static str { r#"{ "//" }"# }',
    "    /* outer /* nested { comment */ still comment { */",
    "}",
    "pub fn top_fn_after_url() -> i32 { 42 }",
  ];
  assert.strictEqual(
    mod.findEnclosingRustContainer(urlLines, 8),
    undefined,
    "top-level fn after URL/brace string/raw string/char/nested block comment must not inherit impl Server",
  );
  assert.deepStrictEqual(
    mod.findEnclosingRustContainer(urlLines, 5),
    { name: "Server", kind: "impl" },
    "method inside impl Server after URL/char literals still resolves to Server",
  );

  const whereLines = [
    "pub struct MyStore<T, U>(pub T, pub U);",
    "impl<T, U> MyStore<T, U>",
    "where",
    "    T: Clone + Send,",
    "    U: Sync + 'static,",
    "    T: Default,",
    "    U: for<'a> Fn(&'a str),",
    "{",
    "    pub fn store_item(&self) -> usize { 1 }",
    "}",
  ];
  assert.deepStrictEqual(
    mod.findEnclosingRustContainer(whereLines, 8),
    { name: "MyStore", kind: "impl" },
    "multi-line where clause must resolve primary target type without where tail",
  );

  const traitWhereLines = [
    "impl<T> std::fmt::Display for MyStore<T>",
    "where",
    "    T: std::fmt::Display,",
    "{",
    "    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { Ok(()) }",
    "}",
  ];
  assert.deepStrictEqual(
    mod.findEnclosingRustContainer(traitWhereLines, 4),
    { name: "MyStore", kind: "impl" },
    "trait impl with multi-line where clause must resolve target type",
  );

  const singleLineImpl = ["impl ZZZTargetStruct { pub fn new() -> Self { Self } }"];
  assert.deepStrictEqual(
    mod.findEnclosingRustContainer(singleLineImpl, 0, singleLineImpl[0].indexOf("pub fn")),
    { name: "ZZZTargetStruct", kind: "impl" },
    "single-line impl method must resolve enclosing impl via defChar0",
  );

  const singleLineStruct = ["pub struct InlinePair { pub x: i32 }"];
  assert.strictEqual(
    mod.findEnclosingRustContainer(singleLineStruct, 0, 0),
    undefined,
    "single-line struct itself at defChar0=0 must stay top-level",
  );
  assert.deepStrictEqual(
    mod.findEnclosingRustContainer(singleLineStruct, 0, singleLineStruct[0].indexOf("pub x")),
    { name: "InlinePair", kind: "struct" },
    "inline struct field past opening brace resolves to enclosing struct",
  );
});

test("findEnclosingPythonClass isolates nested local defs and preserves Outer.Inner class chains", () => {
  const pyLines = [
    "class Calculator:",
    "    def compute(self, x: int) -> int:",
    "        def local_nested_step(v: int) -> int:",
    "            return v + 1",
    "        return local_nested_step(x)",
    "",
    "    async def fetch(",
    "        self,",
    "        url: str,",
    "    ) -> str:",
    "        def inner_parse(s: str) -> str:",
    "            return s",
    "        return inner_parse(url)",
    "",
    "class OuterClass:",
    "    class InnerClass:",
    "        def nested_action(self) -> int:",
    "            return 99",
    "",
    "class Container:",
    "    def factory(self):",
    "        class LocalClass:",
    "            def run(self):",
    "                return 1",
    "        return LocalClass()",
  ];
  assert.deepStrictEqual(mod.findEnclosingPythonClass(pyLines, 1), {
    className: "Calculator",
    enclosedByFunction: false,
  });
  assert.deepStrictEqual(mod.findEnclosingPythonClass(pyLines, 2), {
    enclosedByFunction: true,
  });
  assert.deepStrictEqual(mod.findEnclosingPythonClass(pyLines, 10), {
    enclosedByFunction: true,
  });
  assert.deepStrictEqual(mod.findEnclosingPythonClass(pyLines, 16), {
    className: "OuterClass.InnerClass",
    enclosedByFunction: false,
  });
  assert.deepStrictEqual(mod.findEnclosingPythonClass(pyLines, 22), {
    className: "LocalClass",
    enclosedByFunction: true,
  });

  // Verify normalizeWorkspaceSymbols does NOT re-attach `rawContainer` when enclosedByFunction is true.
  const ws = mkTempDir("c91-pynested-");
  const pyFile = path.join(ws, "src/app.py");
  const pyText = pyLines.join("\n") + "\n";
  const localCands = mod.normalizeWorkspaceSymbols({
    query: "local_nested_step",
    extractorLanguageId: "python",
    workspaceRoot: ws,
    fileExists: (p) => p === pyFile,
    readText: (p) => (p === pyFile ? pyText : undefined),
    rawItems: [
      {
        name: "local_nested_step",
        kind: 6,
        containerName: "Calculator",
        location: { uri: pathToFileURL(pyFile).href, range: { start: { line: 2, character: 8 }, end: { line: 3, character: 24 } } },
      },
    ],
  });
  assert.strictEqual(localCands.length, 1);
  assert.strictEqual(localCands[0].entry.qualifiedName, "local_nested_step");
});

test("adjustDeclarationLine0 skips multi-line decorators/attributes across TS, Python, Rust, and C# without skipping same-line declarations", () => {
  const tsMulti = [
    "@Component({",
    '  selector: "my-widget})",',
    "  standalone: true,",
    "})",
    "export class DecoratedWidget {",
    "  id = 1;",
    "}",
  ];
  assert.strictEqual(mod.adjustDeclarationLine0(tsMulti, 0, 6, "typescript"), 4);

  const tsSameLine = ["@sealed export class InlineDec {", "  x = 1;", "}"];
  assert.strictEqual(mod.adjustDeclarationLine0(tsSameLine, 0, 2, "typescript"), 0);

  const pyMulti = [
    "@dataclass(",
    "    frozen=True,",
    '    repr="not)",',
    ")",
    "class Cfg:",
    "    x: int = 1",
  ];
  assert.strictEqual(mod.adjustDeclarationLine0(pyMulti, 0, 5, "python"), 4);

  const rustMulti = [
    "#[derive(",
    "    Debug,",
    "    Clone,",
    ")]",
    '#[cfg(all(unix, feature = "a]"))]',
    "pub struct MultiAttr {",
    "    pub x: i32,",
    "}",
  ];
  assert.strictEqual(mod.adjustDeclarationLine0(rustMulti, 0, 7, "rust"), 5);

  const rustSameLine = ["#[inline] pub fn fast() -> i32 {", "    1", "}"];
  assert.strictEqual(mod.adjustDeclarationLine0(rustSameLine, 0, 2, "rust"), 0);

  const csMulti = [
    "[JsonConverter(",
    "    typeof(MyConverter)",
    ")]",
    "public class Payload",
    "{",
    "}",
  ];
  assert.strictEqual(mod.adjustDeclarationLine0(csMulti, 0, 5, "csharp"), 3);

  // >12 leading doc/comment lines still advance cleanly within the 40-line cap.
  const longDoc = [
    ...Array.from({ length: 18 }, (_, i) => `/// doc line ${i}`),
    "pub fn deeply_documented() {}",
  ];
  assert.strictEqual(mod.adjustDeclarationLine0(longDoc, 0, 18, "rust"), 18);
});

test("flattenDocumentSymbolsForFind preserves enclosing containers and filters by leaf and container hint", () => {
  const uri = "file:///tmp/demo/src/lib.rs";
  const docSyms = [
    {
      name: "impl ZDummy000",
      kind: 19,
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 50 } },
      children: [
        {
          name: "new",
          kind: 12,
          range: { start: { line: 1, character: 18 }, end: { line: 1, character: 48 } },
        },
      ],
    },
    {
      name: "impl ZZZTargetStruct",
      kind: 19,
      range: { start: { line: 10, character: 0 }, end: { line: 10, character: 55 } },
      children: [
        {
          name: "new",
          kind: 12,
          range: { start: { line: 10, character: 23 }, end: { line: 10, character: 53 } },
          children: [
            {
              name: "new_local_var",
              kind: 13,
              range: { start: { line: 10, character: 35 }, end: { line: 10, character: 45 } },
            },
          ],
        },
      ],
    },
  ];
  const flat = mod.flattenDocumentSymbolsForFind(docSyms, uri, {
    leafSubstr: "new",
    containerHint: "ZZZTargetStruct",
  });
  assert.strictEqual(flat.length, 1);
  assert.strictEqual(flat[0].name, "new");
  assert.strictEqual(flat[0].containerName, "impl ZZZTargetStruct");
  assert.strictEqual(flat[0].location.uri, uri);
});

// ---------------------------------------------------------------------------
// 6. Shell-safe single & round-robin batch budgeting
// ---------------------------------------------------------------------------

test("applyFindBudget and applyBatchFindBudget enforce < 9,500 B shell-safe ceiling and fair round-robin sharing", () => {
  const ws = mkTempDir("c91-budget-");
  const mkEntry = (idx, prefix = "Sym") => ({
    symbol: `${prefix}${String(idx).padStart(2, "0")}`,
    qualifiedName: `${prefix}${String(idx).padStart(2, "0")}`,
    kind: "function",
    file: path.join(ws, "src/flood.ts"),
    line: idx + 1,
    languageId: "typescript",
    signature: `export function ${prefix}${String(idx).padStart(2, "0")}(${"param: string, ".repeat(9)}): void`,
    isTest: false,
    target: `src/flood.ts::${prefix}${String(idx).padStart(2, "0")}`,
  });

  const sixty = Array.from({ length: 60 }, (_, i) => mkEntry(i));

  // Default budget (2000) with high maxResults (100) stays strictly < 9,500 B
  const singleDefault = mod.applyFindBudget({
    query: "Sym",
    languageId: "typescript",
    allMatches: sixty,
    maxResults: 100,
    budget: mod.DEFAULT_FIND_BUDGET,
    workspaceRoot: ws,
  });
  assert.strictEqual(singleDefault.totalMatches, 60);
  assert.strictEqual(singleDefault.truncated, true);
  const singleBytes = Buffer.byteLength(`${mod.formatFindText(singleDefault, ws)}\n`, "utf8");
  assert.ok(singleBytes < mod.FIND_SHELL_SAFE_BYTES, `single default bytes (${singleBytes}) must stay < 9500`);

  // Unlimited `--budget 0` returns all 60 untruncated
  const singleUnlim = mod.applyFindBudget({
    query: "Sym",
    languageId: "typescript",
    allMatches: sixty,
    maxResults: 100,
    budget: 0,
    workspaceRoot: ws,
  });
  assert.strictEqual(singleUnlim.shownMatches, 60);
  assert.strictEqual(singleUnlim.truncated, false);

  // Batch round-robin fairness: query 0 (50 matches) MUST NOT starve queries 1..4 (1 match each)!
  const rawBatch = [
    {
      query: "Heavy",
      ok: true,
      result: {
        query: "Heavy",
        languageId: "typescript",
        matches: Array.from({ length: 50 }, (_, i) => mkEntry(i, "Heavy")),
        totalMatches: 50,
        shownMatches: 50,
        truncated: false,
      },
    },
    ...["LightA", "LightB", "LightC", "LightD"].map((q) => ({
      query: q,
      ok: true,
      result: {
        query: q,
        languageId: "typescript",
        matches: [mkEntry(0, q)],
        totalMatches: 1,
        shownMatches: 1,
        truncated: false,
      },
    })),
  ];

  const budgetedBatch = mod.applyBatchFindBudget({
    items: rawBatch,
    maxResults: 50,
    budget: mod.DEFAULT_FIND_BUDGET,
    workspaceRoot: ws,
  });
  assert.strictEqual(budgetedBatch.omittedCount, 0);
  assert.strictEqual(budgetedBatch.truncated, true);
  const batchText = `${mod.formatBatchFindText(budgetedBatch.items, ws, budgetedBatch.omittedCount)}\n`;
  const batchBytes = Buffer.byteLength(batchText, "utf8");
  assert.ok(batchBytes < mod.FIND_SHELL_SAFE_BYTES, `batch default bytes (${batchBytes}) must stay < 9500`);
  for (let i = 1; i <= 4; i++) {
    assert.strictEqual(
      budgetedBatch.items[i].result.shownMatches,
      1,
      `later query[${i}] (${budgetedBatch.items[i].query}) must not be starved by heavy query[0]`,
    );
  }
  assert.strictEqual(budgetedBatch.items[0].result.truncated, true);
  assert.ok(budgetedBatch.items[0].result.shownMatches >= 1);

  // Large 60-query batch at default budget omits trailing queries cleanly while preserving >=1 match per included query.
  const largeBatch = Array.from({ length: 60 }, (_, i) => {
    const q = `batchTargetSymbolNumber_${String(i).padStart(2, "0")}_withLongDescriptiveIdentifierName`;
    return {
      query: q,
      ok: true,
      result: {
        query: q,
        languageId: "typescript",
        matches: [
          {
            symbol: q,
            qualifiedName: q,
            kind: "function",
            file: path.join(ws, "src/batch.ts"),
            line: i + 1,
            languageId: "typescript",
            signature: `export function ${q}(a: string, b: number): string`,
            isTest: false,
            target: `src/batch.ts::${q}`,
          },
        ],
        totalMatches: 1,
        shownMatches: 1,
        truncated: false,
      },
    };
  });
  const largeCap = mod.applyBatchFindBudget({
    items: largeBatch,
    maxResults: 20,
    budget: mod.DEFAULT_FIND_BUDGET,
    workspaceRoot: ws,
  });
  assert.strictEqual(largeCap.truncated, true);
  assert.ok(largeCap.omittedCount > 0, "60 long queries must omit trailing queries at default budget");
  assert.strictEqual(largeCap.items.length + largeCap.omittedCount, 60);
  assert.ok(largeCap.items.every((it) => it.result.shownMatches >= 1), "every included query keeps >=1 match");
  const largeText = `${mod.formatBatchFindText(largeCap.items, ws, largeCap.omittedCount)}\n`;
  assert.ok(Buffer.byteLength(largeText, "utf8") < mod.FIND_SHELL_SAFE_BYTES);
  assert.ok(
    largeText.includes(
      `... (+${largeCap.omittedCount} more queries omitted by --budget; split batch into fewer targets or narrow with --file or --kind)`,
    ),
  );

  // Tiny explicit budget (`--budget 50` = 200 B) stays compact (<= 400 B) with single truncated entry + omitted footer.
  const tinyCap = mod.applyBatchFindBudget({
    items: largeBatch.slice(0, 5),
    maxResults: 20,
    budget: 50,
    workspaceRoot: ws,
  });
  assert.strictEqual(tinyCap.truncated, true);
  assert.strictEqual(tinyCap.omittedCount, 4);
  assert.strictEqual(tinyCap.items.length, 1);
  const tinyText = `${mod.formatBatchFindText(tinyCap.items, ws, tinyCap.omittedCount)}\n`;
  assert.ok(Buffer.byteLength(tinyText, "utf8") <= 400, `tiny budget output (${Buffer.byteLength(tinyText, "utf8")} B) must be <= 400 B`);

  // Unlimited `--budget 0` omits `truncated`/`omittedCount` from BatchFindResult envelope.
  const unlimBatch = mod.applyBatchFindBudget({
    items: largeBatch.slice(0, 3),
    maxResults: 20,
    budget: 0,
    workspaceRoot: ws,
  });
  assert.strictEqual(unlimBatch.truncated, false);
  assert.strictEqual(unlimBatch.omittedCount, 0);
  const unlimOutcome = mod.buildBatchFindOutcome({
    items: unlimBatch.items,
    workspaceRoot: ws,
    started: Date.now(),
    truncated: unlimBatch.truncated,
    omittedCount: unlimBatch.omittedCount,
  });
  assert.strictEqual("truncated" in unlimOutcome.envelope.result, false);
  assert.strictEqual("omittedCount" in unlimOutcome.envelope.result, false);
});

// ---------------------------------------------------------------------------
// 7. Bare-symbol vs file-path classifier
// ---------------------------------------------------------------------------

test("classifyTargetInput distinguishes file targets, bare symbols, and invalid syntax without file-path fallback", () => {
  const existing = new Set(["existing_no_ext", "sample.ts"]);
  const fileExists = (p) => existing.has(p);

  const rows = [
    // File targets (must NEVER classify as bare-symbol)
    { raw: "src/usage.ts::collectUsageWindows", kind: "file" },
    { raw: "missing/usage.ts::collectUsageWindows", kind: "file" },
    { raw: "nope.ts::collectUsageWindows", kind: "file" },
    { raw: "missing\\usage.ts::collectUsageWindows", kind: "file" },
    { raw: "nope.ts:10", kind: "file" },
    { raw: "nope.rs::verify_wal_checksum", kind: "file" },
    { raw: "missing/table.go::BloomFalsePositive", kind: "file" },
    { raw: "nope.py::compute_batch_digest", kind: "file" },
    { raw: "nope.cs::ClusterVNodeStartup", kind: "file" },
    { raw: "README.md::Sample", kind: "file" },
    { raw: "existing_no_ext::sym", kind: "file" },
    { raw: ".hidden::sym", kind: "file" },

    // Bare-symbol targets (including dotted member names that happen to match file extensions)
    { raw: "collectUsageWindows", kind: "bare-symbol", symbolSpec: "collectUsageWindows" },
    { raw: "LedgerService::postEntry", kind: "bare-symbol", symbolSpec: "LedgerService::postEntry" },
    { raw: "LedgerService.postEntry", kind: "bare-symbol", symbolSpec: "LedgerService.postEntry" },
    { raw: "LedgerOptions::maxRetries", kind: "bare-symbol", symbolSpec: "LedgerOptions::maxRetries" },
    { raw: "ShardCore::admit_writes", kind: "bare-symbol", symbolSpec: "ShardCore::admit_writes" },
    { raw: "ShardConfig::max_segment_bytes", kind: "bare-symbol", symbolSpec: "ShardConfig::max_segment_bytes" },
    { raw: "Table.Size", kind: "bare-symbol", symbolSpec: "Table.Size" },
    { raw: "Options::BloomFalsePositive", kind: "bare-symbol", symbolSpec: "Options::BloomFalsePositive" },
    { raw: "TokenBucket::consume", kind: "bare-symbol", symbolSpec: "TokenBucket::consume" },
    { raw: "ClusterVNodeStartup::StartNode", kind: "bare-symbol", symbolSpec: "ClusterVNodeStartup::StartNode" },
    { raw: "AllSubscription.ReadNext", kind: "bare-symbol", symbolSpec: "AllSubscription.ReadNext" },
    { raw: "Store.Process(int, string)", kind: "bare-symbol", symbolSpec: "Store.Process(int, string)" },
    { raw: "A::B::C", kind: "bare-symbol", symbolSpec: "A::B::C" },
    { raw: "Rect.h", kind: "bare-symbol", symbolSpec: "Rect.h" },
    { raw: "EventRec.ts", kind: "bare-symbol", symbolSpec: "EventRec.ts" },
    { raw: "Runner.go", kind: "bare-symbol", symbolSpec: "Runner.go" },

    // Invalid targets -> exit 2 usage
    { raw: "", kind: "invalid" },
    { raw: "   ", kind: "invalid" },
    { raw: "src/sample.ts", kind: "invalid" },
    { raw: "sample.ts", kind: "invalid" },
    { raw: "existing_no_ext", kind: "invalid" },
    { raw: "src/sample.ts::", kind: "invalid" },
    { raw: "src/sample.ts:0", kind: "invalid" },
    { raw: "::foo", kind: "invalid" },
    { raw: "foo::", kind: "invalid" },
    { raw: "foo:bar", kind: "invalid" },
    { raw: "foo:0::bar", kind: "invalid" },
    { raw: "foo bar", kind: "invalid" },
    { raw: ".foo", kind: "invalid" },
    { raw: "foo.", kind: "invalid" },
  ];

  for (const row of rows) {
    const got = mod.classifyTargetInput(row.raw, fileExists);
    assert.strictEqual(got.kind, row.kind, `raw=${JSON.stringify(row.raw)}: expected ${row.kind}, got ${got.kind}`);
    if (row.symbolSpec !== undefined) {
      assert.strictEqual(got.symbolSpec, row.symbolSpec, `raw=${JSON.stringify(row.raw)} symbolSpec mismatch`);
    }
  }
});

// ---------------------------------------------------------------------------
// 8. Workspace language discovery
// ---------------------------------------------------------------------------

test("discoverWorkspaceLanguages enforces .git boundary, detects package.json JS workspaces, and orders deterministically", () => {
  // Nested empty git workspace inside a parent with package.json must NOT inherit parent manifest!
  const parent = mkTempDir("c91-disc-parent-");
  fs.writeFileSync(path.join(parent, "package.json"), '{"name":"outer"}\n');
  const emptyRepo = path.join(parent, "empty-repo");
  fs.mkdirSync(path.join(emptyRepo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(emptyRepo, "README.md"), "# empty\n");
  assert.deepStrictEqual(mod.discoverWorkspaceLanguages(emptyRepo), []);

  // package.json-only JS workspace (no tsconfig.json / jsconfig.json)
  const jsOnly = mkTempDir("c91-disc-jsonly-");
  fs.mkdirSync(path.join(jsOnly, ".git"), { recursive: true });
  fs.writeFileSync(path.join(jsOnly, "package.json"), '{"name":"plain-js"}\n');
  assert.deepStrictEqual(mod.discoverWorkspaceLanguages(jsOnly), [
    { projectRoot: jsOnly, languageId: "typescript" },
  ]);

  // Polyglot workspace returns canonical deterministic order
  const poly = mkTempDir("c91-disc-poly-");
  fs.mkdirSync(path.join(poly, ".git"), { recursive: true });
  fs.writeFileSync(path.join(poly, "Demo.csproj"), "<Project />\n");
  fs.writeFileSync(path.join(poly, "pyproject.toml"), "[project]\nname='x'\n");
  fs.writeFileSync(path.join(poly, "tsconfig.json"), "{}\n");
  fs.writeFileSync(path.join(poly, "go.mod"), "module example.com/x\n");
  fs.writeFileSync(path.join(poly, "Cargo.toml"), "[package]\nname='x'\nversion='0.1.0'\n");
  assert.deepStrictEqual(
    mod.discoverWorkspaceLanguages(poly).map((e) => e.languageId),
    ["rust", "go", "typescript", "python", "csharp"],
  );
});

// ---------------------------------------------------------------------------
// 9. `statsCore` `"find"` attribution
// ---------------------------------------------------------------------------

test("statsCore records `find` events cleanly under byCommand.find and byActor", () => {
  assert.strictEqual(mod.RECORDED_COMMANDS.has("find"), true);
  const log = new mod.SessionStatsLog(100, 1000);
  log.record({
    ts: 2000,
    actor: "impl-actor",
    command: "find",
    languageId: "typescript",
    target: "LedgerService",
    ok: true,
    exitCode: 0,
    queryMs: 12,
    outBytes: 320,
    batchCount: 1,
    truncated: false,
    shellCapExceeded: false,
  });
  log.record({
    ts: 2100,
    actor: "impl-actor",
    command: "find",
    target: "MissingSym",
    ok: false,
    exitCode: 2,
    errorCode: "not-found",
    queryMs: 5,
    outBytes: 90,
    batchCount: 1,
    truncated: false,
    shellCapExceeded: false,
  });

  const snap = log.snapshot({ recent: 5 });
  assert.strictEqual(snap.byCommand.find.calls, 2);
  assert.strictEqual(snap.byCommand.find.okCalls, 1);
  assert.strictEqual(snap.byCommand.find.errorCalls, 1);
  assert.strictEqual(snap.byActor["impl-actor"].byCommand.find, 2);
  assert.strictEqual(snap.recent.filter((e) => e.command === "find").length, 2);
});

// ---------------------------------------------------------------------------
// 10. Isolated JavaScript E2E (`jsconfig.json` AND `package.json`-only)
// ---------------------------------------------------------------------------

test("JavaScript E2E: `c80 find` and bare-symbol `body` work on both jsconfig.json and package.json-only workspaces", async () => {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN}`);

  const scenarios = [
    { name: "jsconfig.json workspace", withJsConfig: true },
    { name: "package.json-only workspace", withJsConfig: false },
  ];

  for (const sc of scenarios) {
    const rt = mkTempDir("c91-js-rt-");
    fs.chmodSync(rt, 0o700);
    const ws = mkTempDir("c91-js-ws-");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "package.json"), JSON.stringify({ name: "js-demo", version: "1.0.0" }));
    if (sc.withJsConfig) {
      fs.writeFileSync(
        path.join(ws, "jsconfig.json"),
        JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS", checkJs: false }, include: ["src/**/*"] }),
      );
    }
    fs.writeFileSync(
      path.join(ws, "src/calc.js"),
      [
        "function computeJsChecksum(values) {",
        "  return values.reduce((acc, n) => acc + n, 0);",
        "}",
        "module.exports = { computeJsChecksum };",
        "",
      ].join("\n"),
    );
    fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
    fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"), "dir");

    let daemonPid;
    try {
      for (const langArgs of [[], ["--lang", "js"], ["--lang", "JS"], ["--lang", "javascript"]]) {
        const res = await runC80(["find", "computeJsChecksum", ...langArgs, "--json"], { cwd: ws, runtimeDir: rt });
        assert.strictEqual(res.status, 0, `${sc.name} (${langArgs.join(" ")}): ${res.stdout}\n${res.stderr}`);
        const env = JSON.parse(res.stdout.trim());
        assert.strictEqual(env.ok, true);
        assert.strictEqual(env.result.languageId, "javascript");
        assert.strictEqual(env.result.matches.length, 1);
        assert.strictEqual(env.result.matches[0].languageId, "javascript");
        assert.strictEqual(env.result.matches[0].line, 1);
        assert.strictEqual(env.result.matches[0].target, "src/calc.js::computeJsChecksum");

        const bodyRt = await runC80(["body", env.result.matches[0].target, "--json"], { cwd: ws, runtimeDir: rt });
        assert.strictEqual(bodyRt.status, 0, `${sc.name} body round-trip failed: ${bodyRt.stdout}`);
        const bodyEnv = JSON.parse(bodyRt.stdout.trim());
        assert.strictEqual(bodyEnv.ok, true);
        assert.strictEqual(fs.realpathSync(bodyEnv.result.file), fs.realpathSync(path.join(ws, "src/calc.js")));
      }

      const bareBody = await runC80(["body", "computeJsChecksum", "--lang", "js", "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(bareBody.status, 0, `${sc.name} bare body failed: ${bareBody.stdout}`);
      const bbEnv = JSON.parse(bareBody.stdout.trim());
      assert.strictEqual(fs.realpathSync(bbEnv.result.file), fs.realpathSync(path.join(ws, "src/calc.js")));

      const st = await runC80(["status", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
      if (st.status === 0) {
        daemonPid = JSON.parse(st.stdout.trim()).result?.pid;
      }
    } finally {
      const stopRes = await runC80(["stop", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(stopRes.status, 0, `${sc.name}: stop failed`);
      if (daemonPid !== undefined) {
        for (let i = 0; i < 30 && isPidAliveNonZombie(daemonPid); i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.strictEqual(isPidAliveNonZombie(daemonPid), false, `${sc.name}: c80d PID ${daemonPid} still alive`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 11. Regression tests: span-overlap dedupe/subsumption, batch ok-priority
//     budgeting, Python triple-quote scan, Rust [T; N] headers, TS generator &
//     generic/chained decorators, generic/overload labels, --file boundary,
//     and SKIP_DIRS vendor/venv exclusions.
// ---------------------------------------------------------------------------

test("dedupeAndRankFindCandidates and selectExactBareCandidates use horizontal spans and symbol kinds accurately", () => {
  const ws = mkTempDir("c91-span-");
  const fileTs = path.join(ws, "src/same_line.ts");
  const tsText = [
    "export function run() { return 1; } export class A { run() { return 2; } }",
    "export interface MergedItem { x: number; } export const MergedItem = { x: 1 };",
  ].join("\n") + "\n";

  // 1. Disjoint same-line `run` (function) + `A.run` (method) must NOT collapse in selectExactBareCandidates.
  const runCands = mod.normalizeWorkspaceSymbols({
    query: "run",
    extractorLanguageId: "typescript",
    workspaceRoot: ws,
    fileExists: (p) => p === fileTs,
    readText: (p) => (p === fileTs ? tsText : undefined),
    rawItems: [
      {
        name: "run",
        kind: 12,
        location: { uri: pathToFileURL(fileTs).href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 35 } } },
      },
      {
        name: "run",
        kind: 6,
        containerName: "A",
        containerKind: "class",
        location: { uri: pathToFileURL(fileTs).href, range: { start: { line: 0, character: 53 }, end: { line: 0, character: 72 } } },
      },
    ],
  });
  assert.strictEqual(runCands.length, 2);
  assert.strictEqual(runCands[0].defStartChar0, 0);
  assert.strictEqual(runCands[0].defEndChar0, 35);
  assert.strictEqual(runCands[0].adjustedLine, false);
  assert.strictEqual(runCands[1].defStartChar0, 53);
  assert.strictEqual(runCands[1].defEndChar0, 72);
  const exactRun = mod.selectExactBareCandidates(runCands);
  assert.strictEqual(exactRun.length, 2, "disjoint top-level run + A.run must remain ambiguous");
  assert.deepStrictEqual(
    exactRun.map((e) => e.qualifiedName).sort(),
    ["A.run", "run"],
  );

  // 2. Same-line distinct kinds (`interface MergedItem` + `const MergedItem`) must NOT collapse.
  const mergedCands = mod.dedupeAndRankFindCandidates(
    mod.normalizeWorkspaceSymbols({
      query: "MergedItem",
      extractorLanguageId: "typescript",
      workspaceRoot: ws,
      fileExists: (p) => p === fileTs,
      readText: (p) => (p === fileTs ? tsText : undefined),
      rawItems: [
        {
          name: "MergedItem",
          kind: 11,
          location: { uri: pathToFileURL(fileTs).href, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 42 } } },
        },
        {
          name: "MergedItem",
          kind: 14,
          location: { uri: pathToFileURL(fileTs).href, range: { start: { line: 1, character: 43 }, end: { line: 1, character: 78 } } },
        },
      ],
    }),
  );
  assert.strictEqual(mergedCands.length, 2, "interface + const MergedItem must both survive dedupe");
  assert.deepStrictEqual(
    mergedCands.map((c) => c.entry.kind).sort(),
    ["constant", "interface"],
  );
  const exactMerged = mod.selectExactBareCandidates(mergedCands);
  assert.strictEqual(exactMerged.length, 2, "incompatible kinds must not subsume in selectExactBareCandidates");

  // 3. Overlapping workspace/symbol (identifier span) + documentSymbol (full decl span) collapse cleanly to 1.
  const fileRs = path.join(ws, "src/dup.rs");
  const rsText = "pub struct Dup;\nimpl Dup { pub fn new() -> Self { Dup } }\n";
  const rsCands = mod.normalizeWorkspaceSymbols({
    query: "Dup::new",
    extractorLanguageId: "rust",
    workspaceRoot: ws,
    fileExists: (p) => p === fileRs,
    readText: (p) => (p === fileRs ? rsText : undefined),
    rawItems: [
      // identifier span from workspace/symbol: `new` at cols 18..21
      {
        name: "new",
        kind: 12,
        location: { uri: pathToFileURL(fileRs).href, range: { start: { line: 1, character: 18 }, end: { line: 1, character: 21 } } },
      },
      // full declaration span from documentSymbol: `pub fn new() -> Self { Dup }` at cols 11..39
      {
        name: "new",
        kind: 12,
        containerName: "impl Dup",
        containerKind: "impl",
        location: { uri: pathToFileURL(fileRs).href, range: { start: { line: 1, character: 11 }, end: { line: 1, character: 39 } } },
      },
    ],
  });
  const dedupedRs = mod.dedupeAndRankFindCandidates(rsCands);
  assert.strictEqual(dedupedRs.length, 1, "overlapping workspace/symbol and documentSymbol spans must merge");
  assert.strictEqual(dedupedRs[0].entry.qualifiedName, "Dup::new");

  // 4. Rust same-line `impl Solo { pub fn solo_run() {} } pub fn solo_run() {}` keeps both disjoint declarations.
  const soloRs = path.join(ws, "src/solo.rs");
  const soloText = "pub struct Solo;\nimpl Solo { pub fn solo_run() {} } pub fn solo_run() {}\n";
  const soloCands = mod.normalizeWorkspaceSymbols({
    query: "solo_run",
    extractorLanguageId: "rust",
    workspaceRoot: ws,
    fileExists: (p) => p === soloRs,
    readText: (p) => (p === soloRs ? soloText : undefined),
    rawItems: [
      {
        name: "solo_run",
        kind: 12,
        location: { uri: pathToFileURL(soloRs).href, range: { start: { line: 1, character: 12 }, end: { line: 1, character: 32 } } },
      },
      {
        name: "solo_run",
        kind: 12,
        location: { uri: pathToFileURL(soloRs).href, range: { start: { line: 1, character: 35 }, end: { line: 1, character: 55 } } },
      },
    ],
  });
  const exactSolo = mod.selectExactBareCandidates(soloCands);
  assert.strictEqual(exactSolo.length, 2, "Rust same-line impl method + top-level fn must remain ambiguous");
  assert.deepStrictEqual(
    exactSolo.map((e) => e.qualifiedName).sort(),
    ["Solo::solo_run", "solo_run"],
  );

  // 5. Adjusted-line copy (comment start) + unadjusted concrete copy merge and keep concrete span regardless of order.
  const docRs = path.join(ws, "src/doc.rs");
  const docText = "/// doc\npub fn documented() {}\n";
  const docCands = mod.normalizeWorkspaceSymbols({
    query: "documented",
    extractorLanguageId: "rust",
    workspaceRoot: ws,
    fileExists: (p) => p === docRs,
    readText: (p) => (p === docRs ? docText : undefined),
    rawItems: [
      {
        name: "documented",
        kind: 12,
        location: { uri: pathToFileURL(docRs).href, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 22 } } },
      },
      {
        name: "documented",
        kind: 12,
        location: { uri: pathToFileURL(docRs).href, range: { start: { line: 1, character: 7 }, end: { line: 1, character: 17 } } },
      },
    ],
  });
  assert.strictEqual(docCands[0].adjustedLine, true);
  assert.strictEqual(docCands[1].adjustedLine, false);
  const mergedFwd = mod.dedupeAndRankFindCandidates(docCands);
  const mergedRev = mod.dedupeAndRankFindCandidates([docCands[1], docCands[0]]);
  assert.strictEqual(mergedFwd.length, 1);
  assert.strictEqual(mergedRev.length, 1);
  assert.strictEqual(mergedFwd[0].adjustedLine, false, "concrete unadjusted span must win over adjustedLine");
  assert.strictEqual(mergedRev[0].adjustedLine, false);
  assert.strictEqual(mergedFwd[0].defStartChar0, 7);
});

test("applyBatchFindBudget prioritizes ok items ahead of errors and propagates anyOk to buildBatchFindOutcome", () => {
  const ws = mkTempDir("c91-batch-prio-");
  const mkFail = (i) => ({
    query: `NoSuchSymbolName_${String(i).padStart(3, "0")}`,
    ok: false,
    error: {
      code: "not-found",
      message: `no workspace symbol matching 'NoSuchSymbolName_${String(i).padStart(3, "0")}'`,
    },
  });
  const mkOk = (q) => ({
    query: q,
    ok: true,
    result: {
      query: q,
      languageId: "typescript",
      matches: [
        {
          symbol: q,
          qualifiedName: q,
          kind: "function",
          file: path.join(ws, "src/app.ts"),
          line: 1,
          languageId: "typescript",
          signature: `export function ${q}(): number`,
          isTest: false,
          target: `src/app.ts::${q}`,
        },
      ],
      totalMatches: 1,
      shownMatches: 1,
      truncated: false,
    },
  });

  // 1. 110 leading misses + 1 trailing hit at default budget: trailing hit MUST be admitted in original order and exit 0.
  const mixed111 = [...Array.from({ length: 110 }, (_, i) => mkFail(i)), mkOk("alphaUniqueOne")];
  const budgeted = mod.applyBatchFindBudget({
    items: mixed111,
    maxResults: 20,
    budget: mod.DEFAULT_FIND_BUDGET,
    workspaceRoot: ws,
  });
  assert.strictEqual(budgeted.anyOk, true);
  assert.strictEqual(budgeted.truncated, true);
  assert.ok(budgeted.omittedCount > 0);
  assert.ok(budgeted.items.some((it) => it.query === "alphaUniqueOne" && it.ok), "trailing ok item must be admitted");
  assert.strictEqual(
    budgeted.items[budgeted.items.length - 1].query,
    "alphaUniqueOne",
    "original relative query order must be preserved among admitted items",
  );
  const renderedBytes = Buffer.byteLength(
    `${mod.formatBatchFindText(budgeted.items, ws, budgeted.omittedCount)}\n`,
    "utf8",
  );
  assert.ok(renderedBytes < mod.FIND_SHELL_SAFE_BYTES, `batch bytes (${renderedBytes}) must stay < 9500`);
  const outcome = mod.buildBatchFindOutcome({
    items: budgeted.items,
    workspaceRoot: ws,
    started: Date.now(),
    anyOk: budgeted.anyOk,
    truncated: budgeted.truncated,
    omittedCount: budgeted.omittedCount,
  });
  assert.strictEqual(outcome.exitCode, 0);
  assert.strictEqual(outcome.envelope.ok, true);

  // 2. Tight explicit budget (`--budget 20`): fallback picks first ok item (index 1) over leading miss (index 0).
  const tight = mod.applyBatchFindBudget({
    items: [mkFail(0), mkOk("alphaUniqueOne")],
    maxResults: 20,
    budget: 20,
    workspaceRoot: ws,
  });
  assert.strictEqual(tight.anyOk, true);
  assert.strictEqual(tight.truncated, true);
  assert.strictEqual(tight.omittedCount, 1);
  assert.strictEqual(tight.items.length, 1);
  assert.strictEqual(tight.items[0].query, "alphaUniqueOne");
  assert.strictEqual(tight.items[0].ok, true);

  // 3. Even if kept items contain only error items, propagating pre-budget `anyOk: true` prevents false exit 2.
  const propagated = mod.buildBatchFindOutcome({
    items: [mkFail(0)],
    workspaceRoot: ws,
    started: Date.now(),
    anyOk: true,
    truncated: true,
    omittedCount: 1,
  });
  assert.strictEqual(propagated.exitCode, 0);
  assert.strictEqual(propagated.envelope.ok, true);

  // 4. All-failed batch at tight budget still exits 2 with total query count in message.
  const allFailTight = mod.applyBatchFindBudget({
    items: [mkFail(0), mkFail(1)],
    maxResults: 20,
    budget: 20,
    workspaceRoot: ws,
  });
  assert.strictEqual(allFailTight.anyOk, false);
  const failOutcome = mod.buildBatchFindOutcome({
    items: allFailTight.items,
    workspaceRoot: ws,
    started: Date.now(),
    anyOk: allFailTight.anyOk,
    truncated: allFailTight.truncated,
    omittedCount: allFailTight.omittedCount,
  });
  assert.strictEqual(failOutcome.exitCode, 2);
  assert.strictEqual(failOutcome.envelope.ok, false);
  assert.strictEqual(failOutcome.envelope.error.message, "all 2 find queries failed");
});

test("findEnclosingPythonClass ignores triple-quoted docstrings, multi-line strings, and quoted triple-quote tokens", () => {
  const rows = [
    {
      name: "class inside triple double-quoted docstring",
      lines: [
        "class RealService:",
        '    """Example:',
        "class FakeDocClass:",
        "    pass",
        '    """',
        "    def handle_request(self) -> int:",
      ],
      defLine0: 5,
      expected: { className: "RealService", enclosedByFunction: false },
    },
    {
      name: "def inside triple single-quoted docstring",
      lines: [
        "class DefDocService:",
        "    '''Example:",
        "def fake_doc_fn():",
        "    pass",
        "    '''",
        "    def compute_value(self) -> int:",
      ],
      defLine0: 5,
      expected: { className: "DefDocService", enclosedByFunction: false },
    },
    {
      name: "unindented SQL string inside nested class",
      lines: [
        "class OuterBox:",
        "    class InnerBox:",
        '        SQL = """',
        "SELECT 1",
        '"""',
        "        def run_query(self) -> int:",
      ],
      defLine0: 5,
      expected: { className: "OuterBox.InnerBox", enclosedByFunction: false },
    },
    {
      name: "triple quotes inside # comment and single-quoted string do not open triple-quote mode",
      lines: [
        'MARKER = \'"""\'',
        '# """ comment triple quote',
        "class ActualOwner:",
        '    DOC = """escaped \\""" still inside',
        "class FakeInsideEscaped:",
        '"""',
        "    def real_method(self):",
      ],
      defLine0: 6,
      expected: { className: "ActualOwner", enclosedByFunction: false },
    },
  ];
  for (const row of rows) {
    assert.deepStrictEqual(
      mod.findEnclosingPythonClass(row.lines, row.defLine0),
      row.expected,
      `row '${row.name}' mismatch`,
    );
  }
});

test("findEnclosingRustContainer ignores semicolons inside [T; N] array types and grouped parens in impl/where headers", () => {
  const rows = [
    {
      name: "where clause with [u8; N] array type",
      lines: [
        "use crate::types::FixedBuf;",
        "impl<const N: usize> FixedBuf<N>",
        "where",
        "    [u8; N]: Copy,",
        "{",
        "    pub fn byte_len(&self) -> usize { N }",
        "}",
      ],
      defLine0: 5,
      expected: { name: "FixedBuf", kind: "impl" },
    },
    {
      name: "multi-line array type and tuple parens in impl header",
      lines: [
        "const PREV: usize = 4;",
        "impl<const N: usize> From<([u8; N], [u16;",
        "    4])> for Packet<N>",
        "{",
        "    fn from(_: ([u8; N], [u16; 4])) -> Self { todo!() }",
        "}",
      ],
      defLine0: 4,
      expected: { name: "Packet", kind: "impl" },
    },
    {
      name: "top-level statement semicolon before impl still bounds header",
      lines: [
        "pub struct Other;",
        "impl<const N: usize> Ring<N> where [u8; N]: Default { pub fn cap(&self) -> usize { N } }",
      ],
      defLine0: 1,
      defChar0: "impl<const N: usize> Ring<N> where [u8; N]: Default { ".length,
      expected: { name: "Ring", kind: "impl" },
    },
  ];
  for (const row of rows) {
    assert.deepStrictEqual(
      mod.findEnclosingRustContainer(row.lines, row.defLine0, row.defChar0 ?? 0),
      row.expected,
      `row '${row.name}' mismatch`,
    );
  }
});

test("adjustDeclarationLine0 preserves TS *generator() methods and advances past generic and chained decorators", () => {
  const rows = [
    {
      name: "TS *generator() method after JSDoc",
      lang: "typescript",
      lines: [
        "  /** Yields items */",
        "  *streamItems() {",
        "    yield 1;",
        "  }",
      ],
      expected: 1,
    },
    {
      name: "TS *[Symbol.iterator]() computed generator method",
      lang: "typescript",
      lines: [
        "  /**",
        "   * Iterates",
        "   */",
        "  *[Symbol.iterator]() {",
        "    yield 1;",
        "  }",
      ],
      expected: 3,
    },
    {
      name: "TS block comment closing */ followed by declaration on same line",
      lang: "typescript",
      lines: [
        "  * doc line",
        "  */ export function afterClose() {",
        "    return 1;",
        "  }",
      ],
      expected: 1,
    },
    {
      name: "TS generic decorator @Inject<string>(...)",
      lang: "typescript",
      lines: [
        "@Inject<string>(",
        '  "cfg"',
        ")",
        "export class GenericDecoratedSvc {}",
      ],
      expected: 3,
    },
    {
      name: "TS nested & arrow-type generic decorator",
      lang: "typescript",
      lines: [
        "@Inject<Map<string, (x: number) => Array<number>>>(",
        '  "cfg"',
        ")",
        "export class NestedGenericSvc {}",
      ],
      expected: 3,
    },
    {
      name: "TS multi-line generic type args decorator",
      lang: "typescript",
      lines: [
        "@Inject<",
        "  Record<string, number>",
        ">(",
        '  "cfg"',
        ")",
        "export class MultiLineGenericSvc {}",
      ],
      expected: 5,
    },
    {
      name: "TS chained multi-line decorator @factory(...).wrap(...)",
      lang: "typescript",
      lines: [
        "@factory(",
        '  "a"',
        ").wrap(",
        '  "b"',
        ")",
        "export class ChainedDecoratedSvc {}",
      ],
      expected: 5,
    },
    {
      name: "Python chained multi-line decorator",
      lang: "python",
      lines: [
        "@factory(",
        '    "a"',
        ").wrap(",
        '    "b"',
        ")",
        "def chained_py_fn():",
        "    return 1",
      ],
      expected: 5,
    },
    {
      name: "TS inline decorator before computed method preserves same line",
      lang: "typescript",
      lines: [
        "@sealed [Symbol.iterator]() {",
        "  yield 1;",
        "}",
      ],
      expected: 0,
    },
  ];
  for (const row of rows) {
    assert.strictEqual(
      mod.adjustDeclarationLine0(row.lines, 0, row.lines.length - 1, row.lang),
      row.expected,
      `row '${row.name}' mismatch`,
    );
  }
});

test("computeFindMatchTier strips trailing generic <...> params and preserveExplicitTargetSuffix keeps overload/generic suffixes", () => {
  const tierRows = [
    { name: "qualified generic exact", query: "Codec.ParseGen<T>", symbol: "ParseGen", qn: "Codec.ParseGen", expected: 0 },
    { name: "bare generic exact", query: "ParseGen<T>", symbol: "ParseGen", qn: "Codec.ParseGen", expected: 0 },
    { name: "qualified nested generic + overload params", query: "Codec.ParseGen<Map<string, int>>(int)", symbol: "ParseGen", qn: "Codec.ParseGen", expected: 0 },
    { name: "bare generic + overload params", query: "ParseGen<T, U>(string)", symbol: "ParseGen", qn: "ParseGen", expected: 0 },
    { name: "qualified generic prefix", query: "Codec.Parse<T>", symbol: "ParseGen", qn: "Codec.ParseGen", expected: 2 },
  ];
  for (const row of tierRows) {
    assert.strictEqual(
      mod.computeFindMatchTier(row.query, row.symbol, row.qn),
      row.expected,
      `tier row '${row.name}' mismatch`,
    );
  }
  assert.strictEqual(mod.extractFindQueryTerm("Codec.ParseGen<Map<K, V>>(int)").lspQuery, "ParseGen");

  const suffixRows = [
    { name: "append overload params", qn: "Codec.Decode", raw: "Codec.Decode(int)", expected: "Codec.Decode(int)" },
    { name: "do not duplicate existing overload params", qn: "Codec.Decode(int)", raw: "Codec.Decode(int)", expected: "Codec.Decode(int)" },
    { name: "append generic + overload params", qn: "Codec.ParseGen", raw: "Codec.ParseGen<T>(int)", expected: "Codec.ParseGen<T>(int)" },
    { name: "append only params when generic already present", qn: "Codec.ParseGen<T>", raw: "Codec.ParseGen<T>(int)", expected: "Codec.ParseGen<T>(int)" },
    { name: "append generic only", qn: "Codec.ParseGen", raw: "Codec.ParseGen<T>", expected: "Codec.ParseGen<T>" },
    { name: "no suffix leaves qn untouched", qn: "Codec.Decode", raw: "Codec.Decode", expected: "Codec.Decode" },
  ];
  for (const row of suffixRows) {
    assert.strictEqual(
      mod.preserveExplicitTargetSuffix(row.qn, row.raw),
      row.expected,
      `suffix row '${row.name}' mismatch`,
    );
  }
});

test("normalizeFindFileFilter rejects out-of-workspace absolute and escaping '..' paths while normalizing in-workspace '..'", () => {
  const ws = mkTempDir("c91-file-escape-");
  const sibling = `${ws}-sibling`;
  const rows = [
    { name: "root slash rejected", raw: "/", rel: "a/src/probe.ts", matches: false },
    { name: "out-of-workspace /src rejected", raw: "/src", rel: "a/src/probe.ts", matches: false },
    { name: "sibling absolute path rejected", raw: path.join(sibling, "src", "probe.ts"), rel: "src/probe.ts", matches: false },
    { name: "relative .. rejected", raw: "..", rel: "a/src/probe.ts", matches: false },
    { name: "relative ../src rejected", raw: "../src", rel: "a/src/probe.ts", matches: false },
    { name: "relative escaping via nested .. rejected", raw: "a/../../src/probe.ts", rel: "src/probe.ts", matches: false },
    { name: "leading backslash rejected", raw: "\\src", rel: "a/src/probe.ts", matches: false },
    { name: "in-workspace .. normalizes cleanly", raw: "a/src/../src/probe.ts", rel: "a/src/probe.ts", expectedNorm: "a/src/probe.ts", matches: true },
    { name: "in-workspace .. dir keeps trailing slash", raw: "a/src/../src/", rel: "a/src/probe.ts", expectedNorm: "a/src/", matches: true },
    { name: "in-workspace .. dir does not match sibling prefix", raw: "a/src/../src/", rel: "a/src_other/probe.ts", expectedNorm: "a/src/", matches: false },
    { name: "in-workspace a/.. resolves to root", raw: "a/..", rel: "a/src/probe.ts", expectedNorm: "", matches: true },
  ];
  for (const row of rows) {
    const norm = mod.normalizeFindFileFilter(row.raw, ws);
    if (row.expectedNorm !== undefined) {
      assert.strictEqual(norm, row.expectedNorm, `row '${row.name}' normalized filter mismatch`);
    }
    assert.strictEqual(
      mod.matchesFindFileFilter(row.rel, norm),
      row.matches,
      `row '${row.name}' match mismatch (norm=${JSON.stringify(norm)})`,
    );
  }
});

test("discoverWorkspaceLanguages skips vendor, venv, __pycache__, .tox, and .nox manifest directories", () => {
  const ws = mkTempDir("c91-skipdirs-");
  fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
  fs.writeFileSync(path.join(ws, "go.mod"), "module example.com/skipdirs\n\ngo 1.22\n");
  for (const skipped of ["vendor", "venv", "__pycache__", ".tox", ".nox"]) {
    const sub = path.join(ws, skipped, "dep");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "package.json"), '{"name":"ignored"}\n');
    fs.writeFileSync(path.join(sub, "pyproject.toml"), '[project]\nname = "ignored"\n');
  }
  assert.deepStrictEqual(mod.discoverWorkspaceLanguages(ws), [
    { projectRoot: ws, languageId: "go" },
  ]);
});
