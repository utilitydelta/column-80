"use strict";

// White-box unit & targeted E2E tests for Phase 2 (`outline` filtering &
// directory mode, `pack --usages` budget reservation & 9,500 B cap, batched
// `body --with-imports` dedupe & 2200-token defaults, `shape` 2200-token
// default & root-field priority, `refs` `definitionWindow` & `--no-def`) plus
// Phase 1 carryover fixes (`P1c-F2`, `P1c-F3`, `P1c-F4`).
//
// Run: SKIP_LIVE=1 node --test test/c80-v91-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v91-p2-impl",
  [
    'export { applyBatchFindBudget, FIND_SHELL_SAFE_BYTES } from "../src/cli/findCore";',
    'export { formatCandidateSummary, resolveAnySymbolTarget } from "../src/cli/addressing";',
    'export { DEFAULT_OUTLINE_BUDGET, DEFAULT_OUTLINE_DIR_MAX_FILES, OUTLINE_SHELL_SAFE_BYTES, applyOutlineBudget, budgetDirectoryOutlineResults, collectOutlineDirectoryFiles, compileOutlineMatchPattern, filterOutlineSymbols, formatCompactDirectoryOutlineLine, formatOutlineResultText, isOutlineDirTestFile, outlineWithExtractor, parseOutlineKindFilter } from "../src/cli/outlineCore";',
    'export { buildBatchOutlineOutcome, enforceMultiFileOutlineBatchByteCap } from "../src/cli/commands/outline";',
    'export { DEFAULT_PACK_BUDGET, PACK_SHELL_SAFE_BYTES, computePackUsagesReserve, enforcePackShellByteCap, formatPackText, packWithExtractor, resolveUsageWindowAnchorIndex, trimUsageWindowToTokens } from "../src/cli/packCore";',
    'export { BODY_SHELL_SAFE_BYTES, DEFAULT_BODY_BUDGET, applyBatchBodyBudget, applyBodyBudget, bodyWithExtractor, deduplicateBatchBodyImports, formatBodyText } from "../src/cli/bodyCore";',
    'export { buildBatchBodyOutcome } from "../src/cli/commands/body";',
    'export { DEFAULT_SHAPE_BATCH_BUDGET, DEFAULT_SHAPE_BUDGET, SHAPE_SHELL_SAFE_BYTES, computeRootPriorityWalkBudget, shapeWithExtractor, sliceUtf8Safe } from "../src/cli/shapeCore";',
    'export { buildBatchShapeOutcome, formatShapeText } from "../src/cli/commands/shape";',
    'export { DEFAULT_REFS_BUDGET, REFS_SHELL_SAFE_BYTES, applyBatchRefsBudget, formatBatchRefsOmittedFooter, refsWithExtractor } from "../src/cli/refsCore";',
    'export { buildBatchRefsOutcome, formatRefsText } from "../src/cli/commands/refs";',
  ].join("\n"),
);

const tempDirs = [];
function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function hasBinary(cmd) {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000", ...envExtra },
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
      reject(new Error(`c80 timed out after ${timeoutMs}ms: ${args.join(" ")}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let json;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = undefined;
      }
      resolve({ status: code, stdout, stderr, json });
    });
  });
}

async function stopDaemonQuiet(root, runtimeDir) {
  try {
    await runC80(["stop", "--root", root], { cwd: root, runtimeDir, timeoutMs: 15000 });
  } catch {
    // ignore
  }
}

test.after(() => {
  cleanup();
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

// ============================================================================
// Part A: Phase 1 Carryover Fixes (P1c-F2, P1c-F3, P1c-F4)
// ============================================================================

test("P1c-F3b [unit]: applyBatchFindBudget never emits only failed items when anyOk is true", () => {
  const ws = "/tmp/ws-p1c-f3b";
  const longMatch = {
    symbol: "VeryLongResolvedSymbolName",
    qualifiedName: "VeryLongContainerNamespace.VeryLongResolvedSymbolName",
    kind: "function",
    file: path.join(ws, "src/deeply/nested/module/implementation_file.ts"),
    line: 42,
    languageId: "typescript",
    signature:
      "export function VeryLongResolvedSymbolName(alphaParam: Record<string, unknown>, betaParam: ReadonlyArray<string>): Promise<number>",
    isTest: false,
    target: "src/deeply/nested/module/implementation_file.ts::VeryLongContainerNamespace.VeryLongResolvedSymbolName",
  };
  const items = [
    {
      query: "VeryLongResolvedSymbolName",
      ok: true,
      result: {
        query: "VeryLongResolvedSymbolName",
        languageId: "typescript",
        matches: [longMatch],
        totalMatches: 1,
        shownMatches: 1,
        truncated: false,
      },
    },
    {
      query: "x",
      ok: false,
      error: { code: "not-found", message: "no workspace symbol matching 'x'" },
    },
  ];
  // Tight budget (~180 B): the short `not-found` item (~55 B) fits, while the
  // resolved `ok: true` item (~320 B with 1 match) does NOT fit. Must NOT emit
  // only the failed item with `anyOk: true`; must fall back to compact `firstOkIdx`.
  const budgeted = mod.applyBatchFindBudget({
    items,
    maxResults: 20,
    budget: 45,
    workspaceRoot: ws,
  });
  assert.strictEqual(budgeted.anyOk, true);
  assert.strictEqual(budgeted.truncated, true);
  assert.ok(budgeted.items.length >= 1);
  assert.ok(
    budgeted.items.some((it) => it.ok === true),
    `expected at least one ok:true item when anyOk===true, got ${JSON.stringify(budgeted.items)}`,
  );
});

test("P1c-F3a [CLI E2E]: zero-target findBatch stays strictly < 9,500 B under default --budget 2000", async () => {
  const ws = mkTempDir("c80-p1c-f3a-ws-");
  const runtimeDir = mkTempDir("c80-p1c-f3a-rt-");
  writeFiles(ws, {
    "package.json": JSON.stringify({ name: "ts-only", version: "1.0.0" }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2020", strict: true }, include: ["src"] }),
    "src/app.ts": "export function hello(): number { return 1; }\n",
  });
  try {
    const queries = Array.from({ length: 180 }, (_, i) => `MissingRustSym_${String(i).padStart(3, "0")}`);
    // Request `--lang rs` in a TS-only workspace -> resolvedTargets.targets.length === 0.
    const res = await runC80(["find", ...queries, "--lang", "rs"], { cwd: ws, runtimeDir });
    assert.strictEqual(res.status, 2, `all queries miss -> exit 2, got ${res.status}`);
    const outBytes = Buffer.byteLength(res.stdout, "utf8");
    assert.ok(outBytes <= mod.FIND_SHELL_SAFE_BYTES, `zero-target findBatch must stay <= 9,500 B, got ${outBytes}`);
    assert.match(res.stdout, /more queries omitted by --budget/);

    const jsonRes = await runC80(["find", ...queries, "--lang", "rs", "--json"], { cwd: ws, runtimeDir });
    assert.strictEqual(jsonRes.status, 2);
    assert.strictEqual(jsonRes.json?.ok, false);
    assert.ok(jsonRes.json?.result?.results?.length < 180, "zero-target batch must omit excess misses under default budget");
  } finally {
    await stopDaemonQuiet(ws, runtimeDir);
  }
});

test("P1c-F4c [unit]: resolveAnySymbolTarget emits copy-pasteable C# qualified overload labels only when includeQualifiedLabels is true", async () => {
  const ws = mkTempDir("c80-p1c-f4c-");
  const csFile = path.join(ws, "Codec.cs");
  const src = [
    "namespace Demo;",
    "public class Codec {",
    "    public int Process(int x) => x + 1;",
    "    public string Process(string s) => s;",
    "    public T ParseGen<T>(T v) => v;",
    "    public int ParseGen(int v) => v;",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(csFile, src, "utf8");

  const fakeExtractor = {
    async documentSymbols() {
      return [
        {
          name: "Demo",
          kind: 3, // Namespace
          range: { start: { line: 0, character: 0 }, end: { line: 6, character: 1 } },
          selectionRange: { start: { line: 0, character: 10 }, end: { line: 0, character: 14 } },
          children: [
            {
              name: "Codec",
              kind: 5, // Class
              range: { start: { line: 1, character: 0 }, end: { line: 6, character: 1 } },
              selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } },
              children: [
                {
                  name: "Process(int) : int",
                  kind: 6, // Method
                  range: { start: { line: 2, character: 4 }, end: { line: 2, character: 39 } },
                  selectionRange: { start: { line: 2, character: 15 }, end: { line: 2, character: 22 } },
                },
                {
                  name: "Process(string) : string",
                  kind: 6,
                  range: { start: { line: 3, character: 4 }, end: { line: 3, character: 43 } },
                  selectionRange: { start: { line: 3, character: 18 }, end: { line: 3, character: 25 } },
                },
                {
                  name: "ParseGen<T>(T) : T",
                  kind: 6,
                  range: { start: { line: 4, character: 4 }, end: { line: 4, character: 37 } },
                  selectionRange: { start: { line: 4, character: 13 }, end: { line: 4, character: 21 } },
                },
                {
                  name: "ParseGen(int) : int",
                  kind: 6,
                  range: { start: { line: 5, character: 4 }, end: { line: 5, character: 36 } },
                  selectionRange: { start: { line: 5, character: 15 }, end: { line: 5, character: 23 } },
                },
              ],
            },
          ],
        },
      ];
    },
  };

  // Backwards-compatible default (includeQualifiedLabels omitted/false): keeps signatureLabel.
  const legacyRes = await mod.resolveAnySymbolTarget(
    fakeExtractor,
    csFile,
    { kind: "symbol", symbolSpec: "Codec.Process" },
    "lsp",
    "csharp",
  );
  assert.strictEqual(legacyRes.status, "ambiguous");
  assert.deepStrictEqual(
    legacyRes.candidates.map((c) => c.label),
    ["Process(int) : int", "Process(string) : string"],
  );

  // includeQualifiedLabels: true -> copy-pasteable `<Containers>.<bareName><typeParams><paramList>` with NO ` : <returnType>`.
  const qualRes = await mod.resolveAnySymbolTarget(
    fakeExtractor,
    csFile,
    { kind: "symbol", symbolSpec: "Codec.Process" },
    "lsp",
    "csharp",
    { includeQualifiedLabels: true },
  );
  assert.strictEqual(qualRes.status, "ambiguous");
  assert.deepStrictEqual(
    qualRes.candidates.map((c) => c.label),
    ["Codec.Process(int)", "Codec.Process(string)"],
  );
  for (const cand of qualRes.candidates) {
    assert.ok(!cand.label.includes(" : "), `qualified C# label must omit return type: ${cand.label}`);
    // Every emitted candidate label must round-trip cleanly into a unique hit!
    const roundTrip = await mod.resolveAnySymbolTarget(
      fakeExtractor,
      csFile,
      { kind: "symbol", symbolSpec: cand.label },
      "lsp",
      "csharp",
      { includeQualifiedLabels: true },
    );
    assert.strictEqual(roundTrip.status, "ok", `candidate '${cand.label}' must round-trip uniquely`);
  }

  // Generic-arity `<T>` resolves uniquely even without `(...)`!
  const genRes = await mod.resolveAnySymbolTarget(
    fakeExtractor,
    csFile,
    { kind: "symbol", symbolSpec: "Codec.ParseGen<T>" },
    "lsp",
    "csharp",
    { includeQualifiedLabels: true },
  );
  assert.strictEqual(genRes.status, "ok");
  assert.strictEqual(genRes.target.defLine, 5);
});

test("P1c-F4a/b [fake-Roslyn CLI E2E]: bare C# Codec.ParseGen<T> resolves uniquely and Codec.Process emits copy-pasteable overload labels", async () => {
  const ws = mkTempDir("c80-p1c-f4-ws-");
  const runtimeDir = mkTempDir("c80-p1c-f4-rt-");
  const csPath = path.join(ws, "Codec.cs");
  const csUri = pathToFileURL(csPath).href;

  writeFiles(ws, {
    "Demo.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n`,
    "Codec.cs": [
      "namespace Demo;",
      "public class Codec {",
      "    public int Process(int x) { return x + 1; }",
      "    public string Process(string s) { return s; }",
      "    public T ParseGen<T>(T v) { return v; }",
      "    public int ParseGen(int v) { return v; }",
      "}",
      "",
    ].join("\n"),
  });

  const fakeServerScript = path.join(ws, "fake-roslyn.js");
  fs.writeFileSync(
    fakeServerScript,
    `
const readline = require("readline");
const targetUri = ${JSON.stringify(csUri)};
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const header = buf.slice(0, sep).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) return;
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.slice(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true, workspaceSymbolProvider: true } } });
    } else if (msg.method === "solution/open" || msg.method === "project/open") {
      send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    } else if (msg.method === "workspace/symbol") {
      const q = String(msg.params && msg.params.query || "").toLowerCase();
      const all = [
        { name: "Process", kind: 6, containerName: "Codec", location: { uri: targetUri, range: { start: { line: 2, character: 15 }, end: { line: 2, character: 22 } } } },
        { name: "Process", kind: 6, containerName: "Codec", location: { uri: targetUri, range: { start: { line: 3, character: 18 }, end: { line: 3, character: 25 } } } },
        { name: "ParseGen", kind: 6, containerName: "Codec", location: { uri: targetUri, range: { start: { line: 4, character: 13 }, end: { line: 4, character: 21 } } } },
        { name: "ParseGen", kind: 6, containerName: "Codec", location: { uri: targetUri, range: { start: { line: 5, character: 15 }, end: { line: 5, character: 23 } } } },
      ];
      send({ jsonrpc: "2.0", id: msg.id, result: all.filter((s) => s.name.toLowerCase().includes(q) || ("codec." + s.name.toLowerCase()).includes(q)) });
    } else if (msg.method === "textDocument/documentSymbol") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: [{
          name: "Codec",
          kind: 5,
          range: { start: { line: 1, character: 0 }, end: { line: 6, character: 1 } },
          selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 18 } },
          children: [
            { name: "Process(int) : int", kind: 6, range: { start: { line: 2, character: 4 }, end: { line: 2, character: 47 } }, selectionRange: { start: { line: 2, character: 15 }, end: { line: 2, character: 22 } } },
            { name: "Process(string) : string", kind: 6, range: { start: { line: 3, character: 4 }, end: { line: 3, character: 49 } }, selectionRange: { start: { line: 3, character: 18 }, end: { line: 3, character: 25 } } },
            { name: "ParseGen<T>(T) : T", kind: 6, range: { start: { line: 4, character: 4 }, end: { line: 4, character: 43 } }, selectionRange: { start: { line: 4, character: 13 }, end: { line: 4, character: 21 } } },
            { name: "ParseGen(int) : int", kind: 6, range: { start: { line: 5, character: 4 }, end: { line: 5, character: 44 } }, selectionRange: { start: { line: 5, character: 15 }, end: { line: 5, character: 23 } } },
          ],
        }],
      });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  }
});
`,
    "utf8",
  );
  const fakeBin = path.join(ws, "fake-roslyn.sh");
  fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeServerScript}" "$@"\n`, { mode: 0o755 });

  const envExtra = { C80_ROSLYN_BIN: fakeBin, COLUMN80_ROSLYN_BIN: fakeBin };
  try {
    // Generic-arity `<T>` resolves uniquely via bare-symbol body!
    const genRes = await runC80(["body", "Codec.ParseGen<T>", "--lang", "cs", "--json"], {
      cwd: ws,
      runtimeDir,
      envExtra,
    });
    assert.strictEqual(genRes.status, 0, `expected Codec.ParseGen<T> to resolve uniquely: ${genRes.stdout} ${genRes.stderr}`);
    assert.strictEqual(genRes.json?.ok, true);
    assert.strictEqual(genRes.json?.result?.defLine, 5);
    assert.ok(genRes.json?.result?.body?.includes("ParseGen<T>"));

    // Ambiguous same-file overloads `Codec.Process` must emit copy-pasteable labels without ` : <returnType>`.
    const ambRes = await runC80(["body", "Codec.Process", "--lang", "cs", "--json"], {
      cwd: ws,
      runtimeDir,
      envExtra,
    });
    assert.strictEqual(ambRes.status, 2);
    assert.strictEqual(ambRes.json?.error?.code, "ambiguous-symbol");
    const labels = (ambRes.json?.error?.details?.candidates ?? []).map((c) => c.label);
    assert.deepStrictEqual(labels, ["Codec.cs::Codec.Process(int)", "Codec.cs::Codec.Process(string)"]);

    // Copy-pasting an emitted candidate label resolves cleanly!
    const pickRes = await runC80(["body", labels[0], "--json"], { cwd: ws, runtimeDir, envExtra });
    assert.strictEqual(pickRes.status, 0, `candidate ${labels[0]} must round-trip: ${pickRes.stdout}`);
    assert.strictEqual(pickRes.json?.result?.defLine, 3);
  } finally {
    await stopDaemonQuiet(ws, runtimeDir);
  }
});

test("P1c-F2 [Go Live E2E]: split-file Dup.New under gopls 100-result cap refuses ambiguous-symbol with both files", {
  skip: !hasBinary("gopls") || !hasBinary("go"),
}, async () => {
  const ws = mkTempDir("c80-p1c-f2-go-");
  const runtimeDir = mkTempDir("c80-p1c-f2-rt-");
  const files = {
    "go.mod": "module example.com/captest\n\ngo 1.21\n",
    "dup_type.go": "package captest\n\ntype Dup struct{ V int }\n",
    "dup_a.go": "package captest\n\nfunc (d Dup) New() int { return d.V + 1 }\n",
    "dup_b.go": "package captest\n\nfunc (d *Dup) New2() int { return d.V + 2 }\n",
    "sub/dup_b.go": "package sub\n\ntype Dup struct{ X int }\n\nfunc (d Dup) New() int { return d.X + 2 }\n",
  };
  // Add 120 unrelated structs with `New()` so unqualified `workspace/symbol("New")` hits gopls's 100-result cap.
  const bulk = ["package captest", ""];
  for (let i = 0; i < 120; i++) {
    const name = `Filler${String(i).padStart(3, "0")}`;
    bulk.push(`type ${name} struct{}`);
    bulk.push(`func (${name}) New() int { return ${i} }`);
  }
  files["fillers.go"] = `${bulk.join("\n")}\n`;
  writeFiles(ws, files);

  try {
    // Both `Dup.New` and `Dup::New` must surface BOTH `dup_a.go` and `sub/dup_b.go` (never silently guessing 1!).
    for (const q of ["Dup.New", "Dup::New"]) {
      const findRes = await runC80(["find", q, "--lang", "go", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(findRes.status, 0, `find ${q} failed: ${findRes.stdout} ${findRes.stderr}`);
      const rels = (findRes.json?.result?.matches ?? []).map((m) => path.relative(ws, m.file).replace(/\\/g, "/"));
      assert.ok(rels.includes("dup_a.go"), `${q}: expected dup_a.go in ${JSON.stringify(rels)}`);
      assert.ok(rels.includes("sub/dup_b.go"), `${q}: expected sub/dup_b.go in ${JSON.stringify(rels)}`);

      const bodyRes = await runC80(["body", q, "--lang", "go", "--json"], { cwd: ws, runtimeDir });
      assert.strictEqual(bodyRes.status, 2, `body ${q} must refuse ambiguous-symbol, got ${bodyRes.status}`);
      assert.strictEqual(bodyRes.json?.error?.code, "ambiguous-symbol");
    }
  } finally {
    await stopDaemonQuiet(ws, runtimeDir);
  }
});

// ============================================================================
// Section 2: Filtered Outlines (--match, --kind) & Directory Outlines
// ============================================================================

test("Section 2 [unit]: parseOutlineKindFilter and compileOutlineMatchPattern validate all aliases and reject invalid input", () => {
  const validRows = [
    ["fn", ["function"]],
    ["function,func", ["function"]],
    ["const,constant", ["constant"]],
    ["struct,enum,trait,interface,class,type,impl,method,field,module,reexport", [
      "struct", "enum", "trait", "interface", "class", "type", "impl", "method", "field", "module", "reexport",
    ]],
    ["mod,var,prop,property,constructor,macro", ["module", "variable", "field", "constructor", "macro"]],
  ];
  for (const [input, expected] of validRows) {
    const res = mod.parseOutlineKindFilter(input);
    assert.strictEqual(res.ok, true, `row '${input}' expected ok`);
    assert.deepStrictEqual([...res.kinds].sort(), [...expected].sort(), `row '${input}' kinds mismatch`);
  }
  for (const bad of ["", "   ", "fn,,struct", "bogus_kind", "fn,nope"]) {
    const res = mod.parseOutlineKindFilter(bad);
    assert.strictEqual(res.ok, false, `bad kind '${bad}' must fail`);
  }

  const reOk = mod.compileOutlineMatchPattern("fed|truncate");
  assert.strictEqual(reOk.ok, true);
  assert.strictEqual(reOk.regex.test("FED_ANSWER"), true);
  assert.strictEqual(reOk.regex.test("other"), false);
  for (const badRe of ["", "[unclosed", "(abc"]) {
    const res = mod.compileOutlineMatchPattern(badRe);
    assert.strictEqual(res.ok, false, `bad regex '${badRe}' must fail`);
  }
});

test("Section 2 [unit]: filterOutlineSymbols retains enclosing containers, respects filterActive budget rules, and trims oversized containers", () => {
  const tree = [
    {
      name: "ShardCore",
      qualifiedName: "ShardCore",
      kind: "struct",
      signature: "pub struct ShardCore",
      startLine: 1,
      endLine: 20,
      defLine: 1,
      exported: true,
      children: [
        { name: "term", qualifiedName: "ShardCore::term", kind: "field", signature: "pub term: u64", startLine: 2, endLine: 2, defLine: 2, exported: true },
      ],
    },
    {
      name: "impl ShardCore",
      qualifiedName: "impl ShardCore",
      kind: "impl",
      signature: "impl ShardCore",
      startLine: 25,
      endLine: 500,
      defLine: 25,
      exported: true,
      children: Array.from({ length: 40 }, (_, i) => ({
        name: i === 5 ? "fed_answer" : i === 12 ? "rewind_log" : `other_method_${i}`,
        qualifiedName: i === 5 ? "ShardCore::fed_answer" : i === 12 ? "ShardCore::rewind_log" : `ShardCore::other_method_${i}`,
        kind: "method",
        signature: `pub fn ${i === 5 ? "fed_answer" : i === 12 ? "rewind_log" : `other_method_${i}`}(&mut self, epoch: u64) -> Result<(), Err>`,
        startLine: 30 + i * 10,
        endLine: 38 + i * 10,
        defLine: 30 + i * 10,
        exported: true,
      })),
    },
    {
      name: "UnusedHelper",
      qualifiedName: "UnusedHelper",
      kind: "function",
      signature: "fn UnusedHelper()",
      startLine: 510,
      endLine: 520,
      defLine: 510,
      exported: false,
    },
  ];

  // Filter by regex matching nested methods -> retains `impl ShardCore` with ONLY the 2 matching methods.
  const matched = mod.filterOutlineSymbols(tree, /fed|rewind/i);
  assert.strictEqual(matched.length, 1);
  assert.strictEqual(matched[0].name, "impl ShardCore");
  assert.deepStrictEqual(
    matched[0].children.map((c) => c.name),
    ["fed_answer", "rewind_log"],
  );

  // Filter by --kind struct -> retains struct WITHOUT non-matching field children.
  const structsOnly = mod.filterOutlineSymbols(tree, undefined, new Set(["struct"]));
  assert.strictEqual(structsOnly.length, 1);
  assert.strictEqual(structsOnly[0].name, "ShardCore");
  assert.strictEqual(structsOnly[0].children, undefined);

  // Combined --match + --kind method -> matches only methods inside `impl ShardCore`.
  const combo = mod.filterOutlineSymbols(tree, /ShardCore/i, new Set(["method"]));
  assert.strictEqual(combo.length, 1);
  assert.strictEqual(combo[0].name, "impl ShardCore");
  assert.strictEqual(combo[0].children.length, 40);

  // Tight budget with `filterActive: true` must NEVER collapse children back to `(40 members)`;
  // instead it trims trailing children inside `impl ShardCore` so leading matches survive.
  const tight = mod.applyOutlineBudget(combo, {
    budget: 80,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    filterActive: true,
  });
  assert.strictEqual(tight.truncated, true);
  assert.strictEqual(tight.symbols.length, 1);
  assert.ok(Array.isArray(tight.symbols[0].children) && tight.symbols[0].children.length > 0);
  assert.ok(tight.symbols[0].children.length < 40);
  assert.strictEqual(tight.compaction?.stage === "depth-collapsed", false);

  // Zero-match text formatting emits `(0 symbols matching /.../i)`.
  const zeroText = mod.formatOutlineResultText(
    {
      file: "/tmp/ws/src/sequencer.rs",
      languageId: "rust",
      totalLines: 500,
      symbols: [],
      truncated: false,
      omittedCount: 0,
      match: "NoSuchThing",
    },
    "/tmp/ws",
  );
  assert.ok(zeroText.includes("(0 symbols matching /NoSuchThing/i)"), zeroText);
});

test("Section 2 [unit]: collectOutlineDirectoryFiles & budgetDirectoryOutlineResults skip forbidden/generated files, cap at 60, and compact before dropping", () => {
  const ws = mkTempDir("c80-dir-outline-");
  const files = {
    "mod/b.ts": "export function b() {}\n",
    "mod/a.rs": "pub fn a() {}\n",
    "mod/a_test.go": "package p\nfunc TestA() {}\n",
    "mod/sub/c.py": "def c(): pass\n",
    "mod/sub/types.d.ts": "export type Skip = string;\n",
    "mod/sub/proto.pb.go": "package p\n",
    "mod/sub/gen.g.cs": "class Skip {}\n",
    "mod/.hidden/h.ts": "export const H = 1;\n",
    "mod/.git/g.ts": "export const G = 1;\n",
    "mod/target/t.rs": "pub fn t() {}\n",
    "mod/node_modules/n.js": "export const N = 1;\n",
    "mod/bin/b.cs": "class B {}\n",
    "mod/obj/o.cs": "class O {}\n",
    "mod/.venv/v.py": "def v(): pass\n",
    "mod/vendor/v.go": "package v\n",
    "mod/tests/integ.rs": "fn integ() {}\n",
  };
  writeFiles(ws, files);

  const collected = mod.collectOutlineDirectoryFiles([path.join(ws, "mod")], ws);
  assert.deepStrictEqual(
    collected.files.map((f) => f.relPath),
    ["mod/a.rs", "mod/b.ts", "mod/sub/c.py", "mod/a_test.go", "mod/tests/integ.rs"],
  );
  assert.strictEqual(collected.totalFiles, 5);
  assert.strictEqual(collected.omittedFiles, 0);

  // Verify 15-file grouped one-line compaction stays strictly < 9,500 B while keeping all 15 files!
  const fakeItems = Array.from({ length: 15 }, (_, i) => ({
    file: `src/mod_${String(i).padStart(2, "0")}.rs`,
    ok: true,
    result: {
      file: path.join(ws, `src/mod_${String(i).padStart(2, "0")}.rs`),
      languageId: "rust",
      totalLines: 200 + i * 10,
      truncated: false,
      omittedCount: 0,
      symbols: Array.from({ length: 12 }, (_, j) => ({
        name: j < 2 ? `Struct${i}_${j}` : `fn_${i}_${j}`,
        qualifiedName: j < 2 ? `Struct${i}_${j}` : `fn_${i}_${j}`,
        kind: j < 2 ? "struct" : "function",
        signature:
          j < 2
            ? `pub struct Struct${i}_${j}<T: Clone + Send + Sync>`
            : `pub fn fn_${i}_${j}(ctx: &ShardContext, payload: &[u8], flags: u64) -> Result<usize, ShardError>`,
        startLine: 1 + j * 15,
        endLine: 10 + j * 15,
        defLine: 1 + j * 15,
        exported: true,
        doc: "Long explanatory doc comment summarizing what this exported API operation does across shards.",
      })),
    },
  }));

  const budgeted = mod.budgetDirectoryOutlineResults({
    items: fakeItems,
    workspaceRoot: ws,
    budget: mod.DEFAULT_OUTLINE_BUDGET,
    budgetSpecified: false,
    capOmittedFiles: 0,
    exportedOnly: true,
  });
  assert.strictEqual(budgeted.compacted, true);
  assert.strictEqual(budgeted.omittedFiles, 0);
  assert.strictEqual(budgeted.items.length, 15);
  assert.ok(Buffer.byteLength(budgeted.text, "utf8") <= mod.OUTLINE_SHELL_SAFE_BYTES);
  assert.match(budgeted.text, /src\/mod_00\.rs \(200 lines\): struct Struct0_0, Struct0_1; fn fn_0_2/);
  assert.match(budgeted.text, /src\/mod_14\.rs \(340 lines\):/);

  // Extreme tight budget drops trailing files cleanly with accurate omittedFiles.
  const tiny = mod.budgetDirectoryOutlineResults({
    items: fakeItems,
    workspaceRoot: ws,
    budget: 80,
    budgetSpecified: true,
    capOmittedFiles: 3,
    exportedOnly: true,
  });
  assert.ok(tiny.omittedFiles > 3, `expected cap(3) + budget drops, got ${tiny.omittedFiles}`);
  assert.ok(tiny.items.length >= 1 && tiny.items.length < 15);
  assert.ok(Buffer.byteLength(tiny.text, "utf8") <= 80 * 4 + 200);
});

// ============================================================================
// Section 3A: c80 pack --usages Budget Reservation & 9,500 B Shell Cap
// ============================================================================

test("Section 3A [unit]: computePackUsagesReserve, packWithExtractor reservation, and enforcePackShellByteCap", async () => {
  // Exact reserve formula boundaries
  const reserveRows = [
    [0, 0],
    [100, 50],
    [400, 200],
    [1400, 700],
    [2000, 900],
    [2500, 1125],
    [3600, 1620],
  ];
  for (const [rem, expected] of reserveRows) {
    assert.strictEqual(mod.computePackUsagesReserve(rem), expected, `remaining=${rem}`);
  }

  // Simulate `packWithExtractor` with giant transitive shapes + `--usages` at `--budget 3000`.
  const ws = mkTempDir("c80-pack-res-");
  const srcFile = path.join(ws, "src/seal.ts");
  const callerFile = path.join(ws, "src/caller.ts");
  writeFiles(ws, {
    "src/seal.ts": [
      "export interface GiantAlpha { a: number }",
      "export interface GiantBeta { b: number }",
      "export function completeSealer(a: GiantAlpha, b: GiantBeta): number {",
      "  return a.a + b.b;",
      "}",
      "",
    ].join("\n"),
    "src/caller.ts": [
      'import { completeSealer } from "./seal";',
      "export function runA(x: any, y: any) { return completeSealer(x, y); }",
      "export function runB(x: any, y: any) { return completeSealer(x, y); }",
      "",
    ].join("\n"),
  });

  const observedShapeBudgets = [];
  const fakeHandle = {
    async documentSymbols() {
      return [
        {
          name: "completeSealer",
          kind: 12,
          range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
          selectionRange: { start: { line: 2, character: 16 }, end: { line: 2, character: 30 } },
        },
      ];
    },
    async shape(p) {
      observedShapeBudgets.push({ name: p.typeName, budget: p.budget });
      // Return a large block near the requested budget (simulating giant transitive shapes).
      const fieldLines = Array.from({ length: 120 }, (_, i) => `  field_${p.typeName}_${i}: string; // padding text here`);
      const fullBlock = `interface ${p.typeName} {\n${fieldLines.join("\n")}\n}`;
      const maxChars = Math.max(100, p.budget * 4 - 40);
      const block = fullBlock.length > maxChars ? fullBlock.slice(0, maxChars) : fullBlock;
      return {
        status: "ok",
        shape: {
          typeName: p.typeName,
          languageId: "typescript",
          definedIn: srcFile,
          definedLine: 1,
          defs: [{ name: p.typeName, def: block }],
          block,
          dropped: [],
          droppedBy: [],
        },
      };
    },
    async callers() {
      return {
        status: "ok",
        result: {
          symbol: "completeSealer",
          file: srcFile,
          line: 3,
          languageId: "typescript",
          blastCount: 2,
          provenZero: false,
          truncated: false,
          callers: [
            { name: "runA", file: callerFile, line: 2, snippet: "return completeSealer(x, y);", isTest: false },
            { name: "runB", file: callerFile, line: 3, snippet: "return completeSealer(x, y);", isTest: false },
          ],
          reach: [],
          usages: [
            { file: callerFile, startLine: 1, endLine: 3, text: "export function runA(x: any, y: any) { return completeSealer(x, y); }" },
            { file: callerFile, startLine: 2, endLine: 3, text: "export function runB(x: any, y: any) { return completeSealer(x, y); }" },
          ],
        },
      };
    },
  };

  for (const budget of [2000, 3000, 4000]) {
    observedShapeBudgets.length = 0;
    const out = await mod.packWithExtractor(fakeHandle, {
      file: srcFile,
      languageId: "typescript",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "completeSealer" },
      budget,
      maxTypes: 4,
      maxLines: 0,
      maxCallers: 15,
      noShapes: false,
      noReach: false,
      noCallers: false,
      usages: true,
    });
    assert.strictEqual(out.status, "ok");
    // Shape call budget must NEVER be unconstrained 4000; it must respect shapesRemaining!
    assert.ok(observedShapeBudgets.length >= 1);
    assert.ok(
      observedShapeBudgets.every((b) => b.budget <= mod.DEFAULT_SHAPE_BUDGET && b.budget < budget),
      `budget=${budget}: shape budgets must stay bounded: ${JSON.stringify(observedShapeBudgets)}`,
    );
    // Usages MUST survive!
    assert.ok(
      Array.isArray(out.result.callers?.usages) && out.result.callers.usages.length >= 1,
      `budget=${budget}: usages were starved: ${JSON.stringify(out.result.callers)}`,
    );
    // Serialized text MUST stay <= PACK_SHELL_SAFE_BYTES (9,500 B)!
    const renderedBytes = Buffer.byteLength(mod.formatPackText(out.result, ws), "utf8");
    assert.ok(
      renderedBytes <= mod.PACK_SHELL_SAFE_BYTES,
      `budget=${budget}: rendered pack bytes ${renderedBytes} > ${mod.PACK_SHELL_SAFE_BYTES}`,
    );
  }

  // Direct test of enforcePackShellByteCap drop priority: shapes -> reach -> trailing usages (keeping >= 1 usage).
  const bigPack = {
    symbol: "f",
    file: srcFile,
    languageId: "typescript",
    body: {
      symbol: "f",
      kind: "function",
      file: srcFile,
      languageId: "typescript",
      startLine: 1,
      endLine: 5,
      defLine: 1,
      totalSymbolLines: 5,
      truncated: false,
      body: "export function f() { return 1; }",
    },
    shapes: [
      { typeName: "S1", languageId: "typescript", definedIn: srcFile, definedLine: 1, defs: [], block: "a".repeat(5000), dropped: [], droppedBy: [] },
      { typeName: "S2", languageId: "typescript", definedIn: srcFile, definedLine: 2, defs: [], block: "b".repeat(5000), dropped: [], droppedBy: [] },
    ],
    reach: [{ name: "callee1", file: srcFile, line: 10, signature: "function callee1(): void" }],
    callers: {
      blastCount: 2,
      provenZero: false,
      truncated: false,
      entries: [{ name: "c1", file: callerFile, line: 2, snippet: "f()", isTest: false }],
      usages: [
        { file: callerFile, startLine: 1, endLine: 2, text: "u1()".repeat(400) },
        { file: callerFile, startLine: 3, endLine: 4, text: "u2()".repeat(400) },
      ],
    },
    budget: { limitTokens: 3000, usedTokens: 2900, truncated: false, dropped: [] },
  };
  const capped = mod.enforcePackShellByteCap(bigPack, ws, mod.PACK_SHELL_SAFE_BYTES);
  assert.ok(Buffer.byteLength(mod.formatPackText(capped, ws), "utf8") <= mod.PACK_SHELL_SAFE_BYTES);
  assert.ok(capped.shapes.length < 2, "trailing shapes must drop first");
  assert.strictEqual(capped.callers.usages.length, 2, "usages must survive when dropping shapes makes pack fit");
  assert.ok(capped.budget.dropped.some((d) => d.section === "shape" && d.name === "S2" && d.cause === "budget"));
});

// ============================================================================
// Section 3B & 3C: body --with-imports dedupe & shell-safe 2200 defaults
// ============================================================================

test("Section 3B & 3C [unit]: deduplicateBatchBodyImports, DEFAULT_BODY_BUDGET=2200, and --budget 0 unlimited", async () => {
  assert.strictEqual(mod.DEFAULT_BODY_BUDGET, 2200);
  const ws = mkTempDir("c80-body-dedupe-");
  const fileA = path.join(ws, "src/lookup.rs");
  const fileB = path.join(ws, "src/other.rs");
  const bigImports = {
    startLine: 1,
    endLine: 40,
    text: Array.from({ length: 40 }, (_, i) => `use crate::mod_${i}::Item${i};`).join("\n"),
  };
  const makeOk = (target, file, symbol, imports = bigImports) => ({
    target,
    ok: true,
    result: {
      symbol,
      kind: "function",
      file,
      languageId: "rust",
      startLine: 50,
      endLine: 52,
      defLine: 50,
      totalSymbolLines: 3,
      truncated: false,
      body: `fn ${symbol}() {\n    1\n}`,
      ...(imports !== undefined ? { imports } : {}),
    },
  });

  const batch = [
    { target: "src/lookup.rs::missing", ok: false, error: { code: "not-found", message: "missing" } },
    makeOk("src/lookup.rs::fn1", fileA, "fn1"),
    makeOk("src/other.rs::fnB", fileB, "fnB"),
    makeOk("./src/lookup.rs::fn2", path.join(ws, "src/./lookup.rs"), "fn2"),
    makeOk("src/lookup.rs::fn3", fileA, "fn3"),
  ];
  const deduped = mod.deduplicateBatchBodyImports(batch);
  // Failed item #0 did NOT mark fileA as emitted; item #1 gets full imports!
  assert.ok(deduped[1].result.imports !== undefined && deduped[1].result.importsDeduped === undefined);
  // Item #2 is a distinct file (fileB) -> gets full imports!
  assert.ok(deduped[2].result.imports !== undefined && deduped[2].result.importsDeduped === undefined);
  // Items #3 (aliased `./`) and #4 (same fileA) -> deduped!
  assert.strictEqual(deduped[3].result.imports, undefined);
  assert.strictEqual(deduped[3].result.importsDeduped, true);
  assert.strictEqual(deduped[4].result.imports, undefined);
  assert.strictEqual(deduped[4].result.importsDeduped, true);

  const txt3 = mod.formatBodyText(deduped[3].result, ws);
  assert.ok(txt3.includes("// imports for src/lookup.rs shown above"), txt3);
  assert.ok(!txt3.includes("--- imports ("), txt3);

  // Giant body truncates cleanly under DEFAULT_BODY_BUDGET (2200) <= 9,500 B with footer,
  // while `budget: 0` returns 100% unclipped!
  const giantFile = path.join(ws, "src/giant.ts");
  const giantLines = [
    "export class ObjectStore {",
    ...Array.from({ length: 520 }, (_, i) => `  method_${String(i).padStart(3, "0")}(arg: string): number { return arg.length + ${i}; }`),
    "}",
  ];
  writeFiles(ws, { "src/giant.ts": `${giantLines.join("\n")}\n` });
  const fakeDocEx = {
    async documentSymbols() {
      return [
        {
          name: "ObjectStore",
          kind: 5,
          range: { start: { line: 0, character: 0 }, end: { line: giantLines.length - 1, character: 1 } },
          selectionRange: { start: { line: 0, character: 13 }, end: { line: 0, character: 24 } },
        },
      ];
    },
  };
  const defOut = await mod.bodyWithExtractor(fakeDocEx, {
    file: giantFile,
    languageId: "typescript",
    target: { kind: "symbol", symbolSpec: "ObjectStore" },
    noDoc: false,
    maxLines: 0,
    workspaceRoot: ws,
  });
  assert.strictEqual(defOut.status, "ok");
  assert.strictEqual(defOut.result.truncated, true);
  assert.strictEqual(defOut.result.truncatedBy, "budget");
  const defText = mod.formatBodyText(defOut.result, ws);
  assert.ok(Buffer.byteLength(defText, "utf8") <= mod.BODY_SHELL_SAFE_BYTES, `got ${Buffer.byteLength(defText, "utf8")} B`);
  assert.strictEqual(defText.includes("--budget 0"), false, defText);
  assert.ok(defText.includes("use src/giant.ts:<line> --max-lines 80"), defText);
  assert.ok(defText.includes("c80 outline src/giant.ts --match"), defText);

  const unlimOut = await mod.bodyWithExtractor(fakeDocEx, {
    file: giantFile,
    languageId: "typescript",
    target: { kind: "symbol", symbolSpec: "ObjectStore" },
    noDoc: false,
    maxLines: 0,
    budget: 0,
    workspaceRoot: ws,
  });
  assert.strictEqual(unlimOut.status, "ok");
  assert.strictEqual(unlimOut.result.truncated, false);
  assert.strictEqual(unlimOut.result.endLine, giantLines.length);
});

test("Section 3C [unit]: DEFAULT_SHAPE_BUDGET=2200, computeRootPriorityWalkBudget, and UTF-8 shell-safe shapeWithExtractor", async () => {
  assert.strictEqual(mod.DEFAULT_SHAPE_BUDGET, 2200);
  assert.strictEqual(mod.DEFAULT_SHAPE_BATCH_BUDGET, 2200);

  // Root-priority math:
  // 1. Root larger than budget -> 0 method reserve, 100% to walkTokMax!
  assert.deepStrictEqual(
    mod.computeRootPriorityWalkBudget({ budget: 400, rootDefChars: 3000, methodsCharNeed: 2000 }),
    { walkTokMax: 400, methodReserveTok: 0 },
  );
  // 2. Normal small root -> reserve <= 1/3 surplus capped by actual method need.
  assert.deepStrictEqual(
    mod.computeRootPriorityWalkBudget({ budget: 2200, rootDefChars: 400, methodsCharNeed: 400 }),
    { walkTokMax: 2100, methodReserveTok: 100 },
  );
  // 3. No methods -> 0 reserve.
  assert.deepStrictEqual(
    mod.computeRootPriorityWalkBudget({ budget: 2200, rootDefChars: 400, methodsCharNeed: 0 }),
    { walkTokMax: 2200, methodReserveTok: 0 },
  );

  // End-to-end `shapeWithExtractor` with huge root + giant transitive type + 80 methods + multi-byte UTF-8.
  const ws = mkTempDir("c80-shape-prio-");
  const tsFile = path.join(ws, "src/shard.ts");
  const rootFields = Array.from({ length: 30 }, (_, i) => `  field_${i}: TransitiveHuge; // — utf8 comment ${i}`);
  const transFields = Array.from({ length: 300 }, (_, i) => `  trans_${i}: string; // — extra payload ${i}`);
  const srcLines = [
    "export interface BigRoot {",
    ...rootFields,
    "}",
    "export interface TransitiveHuge {",
    ...transFields,
    "}",
    "",
  ];
  const transLine = rootFields.length + 2;
  writeFiles(ws, { "src/shard.ts": srcLines.join("\n") });
  const uri = pathToFileURL(tsFile).href;

  const fakeExtractor = {
    async hoverSurface(cursor) {
      if (cursor.line === 0) return { signature: "interface BigRoot" };
      if (cursor.line === transLine) return { signature: "interface TransitiveHuge" };
      return undefined;
    },
    async completeMembers() {
      return [];
    },
    async membersOfType(cursor) {
      if (cursor.line === 0) {
        return [
          ...Array.from({ length: 30 }, (_, i) => ({
            name: `field_${i}`,
            signature: `field_${i}: TransitiveHuge`,
            kind: "field",
          })),
          ...Array.from({ length: 160 }, (_, i) => ({
            name: `method_${String(i).padStart(3, "0")}`,
            signature: `method_${String(i).padStart(3, "0")}(a: number, b: string): Promise<Record<string, unknown>>`,
            kind: "method",
          })),
        ];
      }
      if (cursor.line === transLine) {
        return Array.from({ length: 300 }, (_, i) => ({
          name: `trans_${i}`,
          signature: `trans_${i}: string`,
          kind: "field",
        }));
      }
      return [];
    },
    async definition(cursor) {
      const line = srcLines[cursor.line] ?? "";
      if (line.includes("BigRoot")) {
        return {
          uri,
          range: { startLine: 0, startCharacter: 17, endLine: 0, endCharacter: 24 },
        };
      }
      if (line.includes("TransitiveHuge")) {
        return {
          uri,
          range: { startLine: transLine, startCharacter: 17, endLine: transLine, endCharacter: 31 },
        };
      }
      return undefined;
    },
    async example() {
      return undefined;
    },
    async qualifyImport() {
      return undefined;
    },
  };

  const out = await mod.shapeWithExtractor(
    fakeExtractor,
    "typescript",
    {
      typeName: "BigRoot",
      languageId: "typescript",
      targetFile: tsFile,
      budget: mod.DEFAULT_SHAPE_BUDGET,
      projectRoot: ws,
      workspaceRoot: ws,
    },
    async () => ({ status: "ok", cursor: { uri, line: 0, character: 17 } }),
  );
  assert.strictEqual(out.status, "ok");
  const text = mod.formatShapeText(out.shape, ws);
  assert.ok(
    Buffer.byteLength(text, "utf8") <= mod.SHAPE_SHELL_SAFE_BYTES,
    `default shape output must stay <= 9,500 B, got ${Buffer.byteLength(text, "utf8")}`,
  );
  // Every single root field `field_0`..`field_29` must survive intact ahead of overflow methods/transitive!
  for (let i = 0; i < 30; i++) {
    assert.ok(out.shape.block.includes(`field_${i}`), `root field_${i} must survive under default budget`);
  }
  assert.ok(out.shape.block.includes("omitted by --budget"), out.shape.block);
  assert.strictEqual(out.shape.block.includes("--budget 0"), false, out.shape.block);
  assert.ok(out.shape.block.includes("split batch into fewer types"), out.shape.block);
  assert.ok(out.shape.block.includes("c80 outline src/shard.ts --match"), out.shape.block);
});

// ============================================================================
// Section 4: Declaration Window in c80 refs (definitionWindow & --no-def)
// ============================================================================

test("Section 4 [unit]: refsWithExtractor emits definitionWindow by default, respects --no-def, keeps provenZero & counts clean, and prioritizes definition inside budget", async () => {
  const ws = mkTempDir("c80-refs-def-");
  const tableFile = path.join(ws, "table/table.go");
  const useFile = path.join(ws, "table/builder.go");
  writeFiles(ws, {
    "table/table.go": [
      "package table",
      "",
      "type Options struct {",
      "\tBlockSize          int",
      "\tBloomFalsePositive float64",
      "\tCompression        int",
      "}",
      "",
    ].join("\n"),
    "table/builder.go": [
      "package table",
      "",
      "func Build(o Options) float64 {",
      "\treturn o.BloomFalsePositive",
      "}",
      "",
    ].join("\n"),
  });
  const tableUri = pathToFileURL(tableFile).href;
  const useUri = pathToFileURL(useFile).href;

  const makeExtractor = (refLocations) => ({
    async documentSymbols() {
      return [
        {
          name: "Options",
          kind: 23, // Struct
          range: { start: { line: 2, character: 0 }, end: { line: 6, character: 1 } },
          selectionRange: { start: { line: 2, character: 5 }, end: { line: 2, character: 12 } },
          children: [
            {
              name: "BloomFalsePositive",
              kind: 8, // Field
              range: { start: { line: 4, character: 1 }, end: { line: 4, character: 27 } },
              selectionRange: { start: { line: 4, character: 1 }, end: { line: 4, character: 19 } },
            },
          ],
        },
      ];
    },
    async references() {
      return refLocations;
    },
  });

  // 1. With 1 reference + default (noDef omitted): emits definitionWindow with verbatim tab indentation;
  //    refs[] and totalWorkspaceRefs exclude the declaration itself!
  const withRef = await mod.refsWithExtractor(
    makeExtractor([
      { uri: tableUri, line: 4, character: 1 }, // declaration itself (must be excluded from refs!)
      { uri: useUri, line: 3, character: 10 },
    ]),
    {
      file: tableFile,
      languageId: "go",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "Options.BloomFalsePositive" },
      context: 1,
    },
  );
  assert.strictEqual(withRef.status, "ok");
  assert.strictEqual(withRef.result.totalWorkspaceRefs, 1);
  assert.strictEqual(withRef.result.shownRefs, 1);
  assert.strictEqual(withRef.result.refs.length, 1);
  assert.ok(withRef.result.definitionWindow !== undefined);
  assert.strictEqual(withRef.result.definitionWindow.file, tableFile);
  assert.strictEqual(withRef.result.definitionWindow.startLine, 4);
  assert.strictEqual(withRef.result.definitionWindow.endLine, 6);
  assert.ok(withRef.result.definitionWindow.text.includes("\tBloomFalsePositive float64"));

  const rendered = mod.formatRefsText(withRef.result, ws);
  const defIdx = rendered.indexOf("--- definition (table/table.go:4-6) ---");
  const refIdx = rendered.indexOf("table/builder.go:3-5");
  assert.ok(defIdx > 0 && refIdx > defIdx, `definition must render ahead of ref windows:\n${rendered}`);

  // 2. With 0 references: definitionWindow IS emitted while provenZero === true and counts === 0!
  const zeroRef = await mod.refsWithExtractor(makeExtractor([]), {
    file: tableFile,
    languageId: "go",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Options.BloomFalsePositive" },
    context: 1,
  });
  assert.strictEqual(zeroRef.status, "ok");
  assert.strictEqual(zeroRef.result.totalWorkspaceRefs, 0);
  assert.strictEqual(zeroRef.result.shownRefs, 0);
  assert.strictEqual(zeroRef.result.refs.length, 0);
  assert.strictEqual(zeroRef.result.provenZero, true);
  assert.ok(zeroRef.result.definitionWindow !== undefined);
  const zeroText = mod.formatRefsText(zeroRef.result, ws);
  assert.ok(zeroText.includes("--- definition (table/table.go:4-6) ---"), zeroText);
  assert.ok(zeroText.includes("0 refs (provenZero)"), zeroText);

  // 3. With `noDef: true`: definitionWindow is omitted completely!
  const noDefOut = await mod.refsWithExtractor(makeExtractor([{ uri: useUri, line: 3, character: 10 }]), {
    file: tableFile,
    languageId: "go",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Options.BloomFalsePositive" },
    noDef: true,
    context: 1,
  });
  assert.strictEqual(noDefOut.status, "ok");
  assert.strictEqual(noDefOut.result.definitionWindow, undefined);
  const noDefText = mod.formatRefsText(noDefOut.result, ws);
  assert.ok(!noDefText.includes("--- definition ("), noDefText);

  // 4. Budget priority: under a tight budget that fits header + definitionWindow
  //    but NOT the ref window, definitionWindow is retained and ref window is truncated.
  const tightOut = await mod.refsWithExtractor(makeExtractor([{ uri: useUri, line: 3, character: 10 }]), {
    file: tableFile,
    languageId: "go",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Options.BloomFalsePositive" },
    context: 1,
    budget: 75, // 300 B: fits header (~115 B) + def window (~125 B) = ~240 B, not ref window (~100 B)
  });
  assert.strictEqual(tightOut.status, "ok");
  assert.ok(tightOut.result.definitionWindow !== undefined, "definitionWindow must take priority over trailing ref windows");
  assert.strictEqual(tightOut.result.truncated, true);
  assert.strictEqual(tightOut.result.shownRefs, 0);
});

// ============================================================================
// Part B: Loop 2 White-Box Regression Tests (P2-F1 through P2-F8)
// ============================================================================

test("P2-F1 [unit]: enforcePackShellByteCap full trim ladder & single-line UTF-8 fallback always satisfy <= maxBytes", async () => {
  const ws = mkTempDir("c80-p2-f1-unit-");
  const srcFile = path.join(ws, "src/heavy.ts");
  const callerFile = path.join(ws, "src/callers.ts");
  const longBody = Array.from(
    { length: 120 },
    (_, i) => `  const line_${i} = "${"─".repeat(25)}_${i}";`,
  ).join("\n");

  const makeHeavyPack = () => ({
    symbol: "heavyFn",
    file: srcFile,
    languageId: "typescript",
    body: {
      symbol: "heavyFn",
      kind: "function",
      file: srcFile,
      languageId: "typescript",
      startLine: 1,
      endLine: 120,
      defLine: 1,
      totalSymbolLines: 120,
      truncated: false,
      body: longBody,
    },
    imports: {
      startLine: 1,
      endLine: 25,
      text: Array.from({ length: 25 }, (_, i) => `import { dep${i} } from "./dep_${i}";`).join("\n"),
    },
    shapes: [
      { typeName: "ShapeA", languageId: "typescript", definedIn: srcFile, definedLine: 1, defs: [], block: "s".repeat(1200), dropped: [], droppedBy: [] },
    ],
    reach: [{ name: "calleeA", file: srcFile, line: 10, signature: "function calleeA(): void" }],
    callers: {
      blastCount: 6,
      provenZero: false,
      truncated: false,
      entries: Array.from({ length: 6 }, (_, i) => ({
        name: `caller_${i}`,
        file: callerFile,
        line: i + 1,
        snippet: `heavyFn(${i}) // ${"c".repeat(60)}`,
        isTest: false,
      })),
      inactiveCfgCandidates: [
        { featureExpr: 'feature = "extra"', file: callerFile, line: 80, snippet: "heavyFn(99)", isTest: false },
      ],
      usages: Array.from({ length: 4 }, (_, i) => ({
        file: callerFile,
        startLine: i * 5 + 1,
        endLine: i * 5 + 3,
        text: `export function u_${i}() {\n  return heavyFn(${i}); // ${"u".repeat(80)}\n}`,
      })),
    },
    budget: { limitTokens: 3000, usedTokens: 2800, truncated: false, dropped: [] },
  });

  // 1. Tight ceiling forces ladder through shapes -> reach -> usages(down to 1) -> imports -> inactive -> callers -> body lines
  //    while preserving >= 1 usage window and keeping serialized output <= 3,200 B.
  const cappedMid = mod.enforcePackShellByteCap(makeHeavyPack(), ws, 3200);
  const midBytes = Buffer.byteLength(mod.formatPackText(cappedMid, ws), "utf8");
  assert.ok(midBytes <= 3200, `expected <= 3200 B, got ${midBytes} B`);
  assert.strictEqual(cappedMid.shapes.length, 0);
  assert.strictEqual(cappedMid.reach.length, 0);
  assert.strictEqual(cappedMid.imports, undefined);
  assert.strictEqual(cappedMid.callers.inactiveCfgCandidates, undefined);
  assert.ok(cappedMid.callers.usages.length >= 1, "must retain >= 1 usage ahead of dropping final usage");
  assert.strictEqual(cappedMid.callers.truncated, true);
  assert.strictEqual(cappedMid.callers.provenZero, false);
  assert.strictEqual(cappedMid.body.truncated, true);
  // Zero duplicate dropped records.
  const dropKeys = cappedMid.budget.dropped.map((d) => `${d.section}\0${d.name ?? ""}\0${d.cause}`);
  assert.strictEqual(new Set(dropKeys).size, dropKeys.length);

  // 2. Oversized 1-line multi-byte UTF-8 body still converges strictly <= PACK_SHELL_SAFE_BYTES.
  const singleLinePack = makeHeavyPack();
  singleLinePack.body = {
    ...singleLinePack.body,
    endLine: 1,
    totalSymbolLines: 1,
    body: `export const huge = "${"項目".repeat(2500)}";`,
  };
  const cappedSingle = mod.enforcePackShellByteCap(singleLinePack, ws, mod.PACK_SHELL_SAFE_BYTES);
  const singleBytes = Buffer.byteLength(mod.formatPackText(cappedSingle, ws), "utf8");
  assert.ok(singleBytes <= mod.PACK_SHELL_SAFE_BYTES, `1-line UTF-8 body must stay <= 9,500 B, got ${singleBytes} B`);
  assert.ok(!cappedSingle.body.body.includes("\uFFFD"), "UTF-8 slice must not produce replacement chars");
});

test("P2-F2 [unit]: applyBatchRefsBudget water-fills windows, trims inactive/defWindow, preserves ok items, and keeps --budget 0 unlimited", () => {
  const ws = "/tmp/ws-p2-f2";
  const makeRefsItem = (name, winCount, extraInactive = 0) => {
    const file = path.join(ws, `src/${name}.ts`);
    const refs = Array.from({ length: winCount }, (_, i) => ({
      file,
      line: 10 + i * 5,
      column: 4,
      isTest: false,
    }));
    const windows = refs.map((r, i) => ({
      file,
      startLine: r.line - 1,
      endLine: r.line + 1,
      text: `// ref ${i} for ${name} ${"x".repeat(70)}\nconst v${i} = ${name}();\n// end ${i}`,
    }));
    return {
      target: `src/${name}.ts::${name}`,
      ok: true,
      result: {
        symbol: name,
        kind: "function",
        file,
        line: 2,
        languageId: "typescript",
        refs,
        windows,
        definitionWindow: {
          file,
          startLine: 1,
          endLine: 3,
          text: `export function ${name}() {\n  return 1;\n}`,
        },
        totalWorkspaceRefs: winCount,
        shownRefs: winCount,
        truncated: false,
        externalCount: 0,
        ...(extraInactive > 0
          ? {
              inactiveCfgCandidates: Array.from({ length: extraInactive }, (_, i) => ({
                featureExpr: 'feature = "opt"',
                file,
                line: 200 + i,
                snippet: `${name}() // ${"z".repeat(40)}`,
                isTest: false,
              })),
            }
          : {}),
        provenZero: false,
      },
    };
  };

  const twoLarge = [makeRefsItem("alpha", 12), makeRefsItem("beta", 12)];
  // Unlimited (--budget 0) returns untouched.
  const unlim = mod.applyBatchRefsBudget({ items: twoLarge, budget: 0, workspaceRoot: ws });
  assert.strictEqual(unlim.truncated, false);
  assert.strictEqual(unlim.omittedCount, 0);
  assert.strictEqual(unlim.items[0].result.windows.length, 12);

  // Tight water-fill trims trailing windows fairly while preserving definitionWindow & totalWorkspaceRefs.
  const waterFill = mod.applyBatchRefsBudget({ items: twoLarge, budget: 350, workspaceRoot: ws });
  assert.strictEqual(waterFill.truncated, true);
  assert.strictEqual(waterFill.omittedCount, 0);
  const wfOutcome = mod.buildBatchRefsOutcome({
    items: waterFill.items,
    workspaceRoot: ws,
    started: Date.now(),
    truncated: waterFill.truncated,
    omittedCount: waterFill.omittedCount,
  });
  assert.strictEqual(wfOutcome.exitCode, 0);
  assert.ok(Buffer.byteLength(wfOutcome.text, "utf8") <= 350 * 4, `got ${Buffer.byteLength(wfOutcome.text, "utf8")} B`);
  assert.strictEqual(wfOutcome.envelope.result.omittedCount, undefined, "omittedCount omitted when no targets dropped");
  for (const it of waterFill.items) {
    assert.ok(it.result.definitionWindow !== undefined, "definitionWindow preserved ahead of trailing ref windows");
    assert.strictEqual(it.result.totalWorkspaceRefs, 12);
    assert.strictEqual(it.result.shownRefs, it.result.refs.length);
    assert.strictEqual(it.result.truncated, true);
    assert.strictEqual(it.result.provenZero, false);
  }

  // Mixed 80 leading failures + 1 trailing ok item -> ok item prioritized (exit 0) and output <= 8,000 B.
  const misses = Array.from({ length: 80 }, (_, i) => ({
    target: `src/missing_${String(i).padStart(3, "0")}.ts::sym_${i}`,
    ok: false,
    error: { code: "not-found", message: `file not found: src/missing_${String(i).padStart(3, "0")}.ts padding_${"p".repeat(60)}` },
  }));
  const mixed = mod.applyBatchRefsBudget({
    items: [...misses, makeRefsItem("gamma", 1, 2)],
    budget: 800,
    workspaceRoot: ws,
  });
  assert.strictEqual(mixed.truncated, true);
  assert.ok(mixed.omittedCount > 0);
  assert.ok(mixed.items.some((it) => it.ok && it.result?.symbol === "gamma"));
  const mixedOut = mod.buildBatchRefsOutcome({
    items: mixed.items,
    workspaceRoot: ws,
    started: Date.now(),
    truncated: mixed.truncated,
    omittedCount: mixed.omittedCount,
  });
  assert.strictEqual(mixedOut.exitCode, 0);
  assert.ok(Buffer.byteLength(mixedOut.text, "utf8") <= 800 * 4, `got ${Buffer.byteLength(mixedOut.text, "utf8")} B`);
  assert.match(mixedOut.text, /\.\.\. \(\+\d+ more target\(s\) omitted by --budget\)/);
  assert.strictEqual(mixedOut.envelope.result.truncated, true);
  assert.strictEqual(mixedOut.envelope.result.omittedCount, mixed.omittedCount);
});

test("P2-F3 [unit + zero-daemon E2E]: applyBatchBodyBudget caps all-fail and mixed batches and preserves trailing ok items", async () => {
  const ws = mkTempDir("c80-p2-f3-unit-");
  const misses = Array.from({ length: 120 }, (_, i) => ({
    target: `src/missing_${String(i).padStart(3, "0")}.ts::sym`,
    ok: false,
    error: { code: "not-found", message: `file not found: src/missing_${String(i).padStart(3, "0")}.ts ${"m".repeat(70)}` },
  }));
  const okItem = {
    target: "src/real.ts::realFn",
    ok: true,
    result: {
      symbol: "realFn",
      kind: "function",
      file: path.join(ws, "src/real.ts"),
      languageId: "typescript",
      startLine: 1,
      endLine: 40,
      defLine: 1,
      totalSymbolLines: 40,
      truncated: false,
      body: Array.from({ length: 40 }, (_, i) => `export function line_${i}() { return ${i}; }`).join("\n"),
    },
  };
  const measure = (it) =>
    Buffer.byteLength(
      it.ok && it.result ? mod.formatBodyText(it.result, ws) : `${it.target}: ${it.error.code}: ${it.error.message}`,
      "utf8",
    );

  // All-fail batch caps cleanly <= budget * 4.
  const allFail = mod.applyBatchBodyBudget(misses, 500, {
    measureItemChars: measure,
    separatorChars: 5,
    footerReserveChars: 64,
  });
  assert.strictEqual(allFail.truncated, true);
  assert.ok(allFail.items.length >= 1 && allFail.items.length < 120);
  assert.strictEqual(allFail.omittedCount, 120 - allFail.items.length);
  const allFailOut = mod.buildBatchBodyOutcome({
    items: allFail.items,
    workspaceRoot: ws,
    started: Date.now(),
    truncated: allFail.truncated,
    omittedCount: allFail.omittedCount,
  });
  assert.strictEqual(allFailOut.exitCode, 2);
  assert.ok(Buffer.byteLength(allFailOut.text, "utf8") <= 2000);

  // Mixed batch with tiny budget where even okItem alone > maxChars still caps okItem and preserves exit 0.
  const mixedTiny = mod.applyBatchBodyBudget([...misses, okItem], 120, {
    measureItemChars: measure,
    separatorChars: 5,
    footerReserveChars: 64,
    headerPathFor: () => "src/real.ts",
  });
  assert.strictEqual(mixedTiny.truncated, true);
  assert.ok(mixedTiny.items.some((it) => it.ok && it.result?.symbol === "realFn"));
  assert.strictEqual(mixedTiny.items.find((it) => it.ok).result.truncated, true);
  const mixedOut = mod.buildBatchBodyOutcome({
    items: mixedTiny.items,
    workspaceRoot: ws,
    started: Date.now(),
    truncated: mixedTiny.truncated,
    omittedCount: mixedTiny.omittedCount,
  });
  assert.strictEqual(mixedOut.exitCode, 0);

  // Zero-daemon CLI E2E path (140 missing long-path files -> daemonPayloads.length === 0) stays <= 9,500 B.
  const runtimeDir = mkTempDir("c80-p2-f3-rt-");
  try {
    const missingFiles = Array.from(
      { length: 140 },
      (_, i) => `src/deep/nonexistent_module_padding_${String(i).padStart(3, "0")}.ts::missingTargetFn_${i}`,
    );
    const cliRes = await runC80(["body", ...missingFiles], { cwd: ws, runtimeDir });
    assert.strictEqual(cliRes.status, 2);
    assert.ok(
      Buffer.byteLength(cliRes.stdout, "utf8") <= mod.BODY_SHELL_SAFE_BYTES,
      `zero-daemon body batch exceeded 9,500 B: got ${Buffer.byteLength(cliRes.stdout, "utf8")} B`,
    );
    assert.match(cliRes.stdout, /omitted by --budget/);
  } finally {
    await stopDaemonQuiet(ws, runtimeDir);
  }
});

test("P2-F4 [unit]: sliceUtf8Safe never splits multi-byte codepoints or surrogate pairs & buildBatchShapeOutcome caps 1-line UTF-8 blocks", () => {
  const rows = [
    ["ascii", "abcdefghij", 8, "abcd ..."],
    ["2-byte", "éééééé", 10, "ééé ..."],
    ["3-byte CJK", "項目型名項目型名", 14, "項目型 ..."],
    ["4-byte emoji", "🚀🚀🚀🚀", 12, "🚀🚀 ..."],
    ["tiny-budget", "項目型名", 3, ""],
  ];
  for (const [label, input, maxBytes, expected] of rows) {
    const actual = mod.sliceUtf8Safe(input, maxBytes, " ...");
    assert.strictEqual(actual, expected, `row=${label}`);
    assert.ok(Buffer.byteLength(actual, "utf8") <= maxBytes, `row=${label} exceeded maxBytes`);
    // Round-trip through UTF-8 Buffer must be lossless (no broken surrogate pairs).
    assert.strictEqual(Buffer.from(actual, "utf8").toString("utf8"), actual, `row=${label} broken UTF-8`);
  }

  const ws = "/tmp/ws-p2-f4";
  const giantOneLine = `pub struct GiantUtf8(${Array.from({ length: 400 }, () => "pub 項目型名型名型名").join(", ")});`;
  const rawItems = [
    {
      typeName: "GiantUtf8",
      status: "ok",
      shape: {
        typeName: "GiantUtf8",
        languageId: "rust",
        definedIn: path.join(ws, "src/lib.rs"),
        definedLine: 1,
        defs: [{ name: "GiantUtf8", def: giantOneLine }],
        block: giantOneLine,
        dropped: [],
        droppedBy: [],
      },
    },
    {
      typeName: "SmallPeer",
      status: "ok",
      shape: {
        typeName: "SmallPeer",
        languageId: "rust",
        definedIn: path.join(ws, "src/lib.rs"),
        definedLine: 3,
        defs: [{ name: "SmallPeer", def: "pub struct SmallPeer { pub id: u32 }" }],
        block: "pub struct SmallPeer { pub id: u32 }",
        dropped: [],
        droppedBy: [],
      },
    },
  ];
  const outcome = mod.buildBatchShapeOutcome({
    rawItems,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    started: Date.now(),
    budgetSpecified: false,
  });
  assert.strictEqual(outcome.exitCode, 0);
  const bytes = Buffer.byteLength(outcome.text, "utf8");
  assert.ok(bytes <= mod.SHAPE_SHELL_SAFE_BYTES, `batch 1-line UTF-8 shape exceeded 9,500 B: got ${bytes} B`);
  assert.ok(outcome.text.includes("SmallPeer"), "slicing oversized sibling line preserves SmallPeer");
  assert.ok(!outcome.text.includes("\uFFFD"));
});

test("P2-F5 & P2-F6 [unit]: recursive filtered outline trimmer handles depth-3 & explicit --budget, suppresses false 0-match, and honors UTF-8 bytes", async () => {
  const depth3Tree = [
    {
      name: "DeepMod",
      qualifiedName: "DeepMod",
      kind: "module",
      signature: "export namespace DeepMod",
      startLine: 1,
      endLine: 400,
      defLine: 1,
      exported: true,
      children: [
        {
          name: "HugeWorker",
          qualifiedName: "DeepMod.HugeWorker",
          kind: "class",
          signature: "export class HugeWorker",
          startLine: 2,
          endLine: 399,
          defLine: 2,
          exported: true,
          children: Array.from({ length: 120 }, (_, i) => ({
            name: `work_item_${String(i).padStart(3, "0")}`,
            qualifiedName: `DeepMod.HugeWorker.work_item_${String(i).padStart(3, "0")}`,
            kind: "method",
            signature: `public work_item_${String(i).padStart(3, "0")}(payload: string, seq: number): number`,
            startLine: 5 + i * 3,
            endLine: 7 + i * 3,
            defLine: 5 + i * 3,
            exported: true,
          })),
        },
      ],
    },
  ];

  // 1. Default budget + filterActive descends to depth 3.
  const defTrim = mod.applyOutlineBudget(depth3Tree, {
    budget: 200,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    filterActive: true,
  });
  assert.strictEqual(defTrim.truncated, true);
  assert.strictEqual(defTrim.symbols.length, 1);
  assert.strictEqual(defTrim.symbols[0].children.length, 1);
  assert.ok(defTrim.symbols[0].children[0].children.length >= 1 && defTrim.symbols[0].children[0].children.length < 120);

  // 2. Explicit --budget + filterActive also trims recursively instead of returning symbols: [].
  const expTrim = mod.applyOutlineBudget(depth3Tree, {
    budget: 200,
    budgetSpecified: true,
    depth: 2,
    depthSpecified: false,
    filterActive: true,
    byteAware: true,
  });
  assert.strictEqual(expTrim.truncated, true);
  assert.strictEqual(expTrim.symbols.length, 1);
  assert.ok(expTrim.symbols[0].children[0].children.length >= 1);

  // 3. Unfiltered explicit --budget preserves whole-symbol truncation untouched.
  const unfilteredExp = mod.applyOutlineBudget(depth3Tree, {
    budget: 200,
    budgetSpecified: true,
    depth: 2,
    depthSpecified: false,
    filterActive: false,
    byteAware: true,
  });
  assert.strictEqual(unfilteredExp.symbols.length, 0);
  assert.strictEqual(unfilteredExp.truncated, true);

  // 4. Tiny budget never emits empty wrapper-only containers, and formatter suppresses false '(0 symbols matching ...)'.
  const tinyTrim = mod.applyOutlineBudget(depth3Tree, {
    budget: 5,
    budgetSpecified: true,
    depth: 2,
    depthSpecified: false,
    filterActive: true,
    byteAware: true,
  });
  assert.strictEqual(tinyTrim.symbols.length, 0);
  assert.strictEqual(tinyTrim.truncated, true);
  const tinyText = mod.formatOutlineResultText(
    {
      file: "/tmp/ws/src/nested.ts",
      languageId: "typescript",
      totalLines: 400,
      symbols: tinyTrim.symbols,
      truncated: tinyTrim.truncated,
      omittedCount: tinyTrim.omittedCount,
      match: "work_item_",
    },
    "/tmp/ws",
  );
  assert.ok(!tinyText.includes("(0 symbols matching"), `truncated outline must not claim 0 matches:\n${tinyText}`);
  assert.ok(tinyText.includes("omitted by --budget"), tinyText);

  // 5. P2-F6: outlineWithExtractor passes byteAware: true so explicit --budget respects UTF-8 bytes.
  const ws = mkTempDir("c80-p2-f6-unit-");
  const utf8File = path.join(ws, "src/utf8.ts");
  const srcLines = [];
  const docSymbols = [];
  for (let i = 0; i < 60; i++) {
    const startLine = srcLines.length;
    srcLines.push(`/** ${"日本語ドキュメント".repeat(4)}_${i} */`);
    srcLines.push(`export function fn_${String(i).padStart(2, "0")}(x: number): number { return x + ${i}; }`);
    docSymbols.push({
      name: `fn_${String(i).padStart(2, "0")}`,
      kind: 12,
      range: { start: { line: startLine + 1, character: 0 }, end: { line: startLine + 1, character: 72 } },
      selectionRange: { start: { line: startLine + 1, character: 16 }, end: { line: startLine + 1, character: 21 } },
    });
  }
  writeFiles(ws, { "src/utf8.ts": `${srcLines.join("\n")}\n` });
  const utf8Out = await mod.outlineWithExtractor(
    { documentSymbols: async () => docSymbols },
    {
      file: utf8File,
      languageId: "typescript",
      exportedOnly: false,
      depth: 2,
      budget: 250,
      budgetSpecified: true,
    },
  );
  assert.strictEqual(utf8Out.status, "ok");
  const rendered = mod.formatOutlineResultText(utf8Out.result, ws);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= 250 * 4 + 180, `UTF-8 outline exceeded byte budget: ${Buffer.byteLength(rendered, "utf8")} B`);
});

test("P2-F7 & P2-F8 [unit]: Tier 3 filtered dir accounting & collectOutlineDirectoryFiles outDiscovered", () => {
  const ws = mkTempDir("c80-p2-f78-unit-");
  const files = {};
  for (let i = 1; i <= 65; i++) {
    files[`src/f${String(i).padStart(2, "0")}.ts`] = `export const v${i} = ${i};\n`;
  }
  writeFiles(ws, files);

  // P2-F8: outDiscovered records ALL 65 canonical files discovered before the 60-file cap.
  const discovered = new Set();
  const collected = mod.collectOutlineDirectoryFiles([path.join(ws, "src")], ws, {
    maxFiles: 60,
    outDiscovered: discovered,
  });
  assert.strictEqual(collected.files.length, 60);
  assert.strictEqual(collected.totalFiles, 65);
  assert.strictEqual(collected.omittedFiles, 5);
  assert.strictEqual(discovered.size, 65);
  assert.ok(discovered.has(fs.realpathSync(path.join(ws, "src/f65.ts"))));

  // P2-F7: Tier 3 directory budget trimming with --match drops ONLY budgetOmitted matching files,
  // preserving `items.length + omittedFiles === totalFiles`.
  const zeroMatchItems = Array.from({ length: 8 }, (_, i) => ({
    file: `src/nomatch_${i}.ts`,
    ok: true,
    result: {
      file: path.join(ws, `src/nomatch_${i}.ts`),
      languageId: "typescript",
      totalLines: 10,
      symbols: [],
      truncated: false,
      omittedCount: 0,
      match: "needle",
    },
  }));
  const hitItems = [0, 1].map((i) => ({
    file: `src/hit_very_long_name_${i}.ts`,
    ok: true,
    result: {
      file: path.join(ws, `src/hit_very_long_name_${i}.ts`),
      languageId: "typescript",
      totalLines: 50,
      symbols: [
        {
          name: `needleFn_${i}`,
          qualifiedName: `needleFn_${i}`,
          kind: "function",
          signature: `export function needleFn_${i}(): number`,
          startLine: 1,
          endLine: 5,
          defLine: 1,
          exported: true,
        },
      ],
      truncated: false,
      omittedCount: 0,
      match: "needle",
    },
  }));
  const allItems = [...zeroMatchItems, ...hitItems];
  const budgeted = mod.budgetDirectoryOutlineResults({
    items: allItems,
    workspaceRoot: ws,
    budget: 40,
    budgetSpecified: true,
    capOmittedFiles: 0,
    exportedOnly: true,
    match: "needle",
  });
  assert.strictEqual(budgeted.omittedFiles, 1);
  assert.strictEqual(budgeted.items.length + budgeted.omittedFiles, allItems.length);
});

// ============================================================================
// Phase 2 Loop 3 white-box unit tests (P2b-F1 .. P2b-F6)
// ============================================================================

test("P2b-F1 [unit]: packWithExtractor rejects oversized imports ahead of usages, trims oversized merged usage window, and keeps --budget 0 unlimited", async () => {
  const ws = mkTempDir("c80-p2b-f1-unit-");
  const coreFile = path.join(ws, "src/core.ts");
  const callersFile = path.join(ws, "src/callers.ts");
  const imports = Array.from(
    { length: 40 },
    (_, i) =>
      `import { helper_${String(i).padStart(2, "0")} } from "./mods/very_long_submodule_directory_name_${String(i).padStart(2, "0")}";`,
  );
  const bodyLines = [
    ...imports,
    "",
    "export function targetFn(cfg: BigCfg): number {",
    "  let acc = cfg.v;",
    ...Array.from(
      { length: 115 },
      (_, i) => `  acc += helper_${String(i % 40).padStart(2, "0")}(acc + ${i}); // step_${String(i).padStart(3, "0")}`,
    ),
    "  return acc;",
    "}",
  ];
  const mergedUsageLines = Array.from(
    { length: 75 },
    (_, i) => `export function caller_${String(i).padStart(2, "0")}(cfg: BigCfg): number { return targetFn(cfg) + ${i}; }`,
  );
  writeFiles(ws, {
    "src/core.ts": `${bodyLines.join("\n")}\n`,
    "src/callers.ts": `${mergedUsageLines.join("\n")}\n`,
  });

  const defLine0 = imports.length + 1;
  const endLine0 = bodyLines.length - 1;
  const fakeHandle = {
    async documentSymbols() {
      return [
        {
          name: "targetFn",
          kind: 12,
          range: { start: { line: defLine0, character: 0 }, end: { line: endLine0, character: 1 } },
          selectionRange: { start: { line: defLine0, character: 16 }, end: { line: defLine0, character: 24 } },
        },
      ];
    },
    async shape(p) {
      const block = `interface ${p.typeName} {\n${Array.from({ length: 20 }, (_, i) => `  field_${i}: string;`).join("\n")}\n}`;
      return {
        status: "ok",
        shape: {
          typeName: p.typeName,
          languageId: "typescript",
          definedIn: coreFile,
          definedLine: 1,
          defs: [{ name: p.typeName, def: block }],
          block,
          dropped: [],
          droppedBy: [],
        },
      };
    },
    async callers() {
      return {
        status: "ok",
        result: {
          symbol: "targetFn",
          file: coreFile,
          line: defLine0 + 1,
          languageId: "typescript",
          blastCount: 25,
          provenZero: false,
          truncated: false,
          callers: Array.from({ length: 15 }, (_, i) => ({
            name: `caller_${String(i).padStart(2, "0")}`,
            file: callersFile,
            line: i + 1,
            snippet: `return targetFn(cfg) + ${i};`,
            isTest: false,
          })),
          reach: [],
          usages: [
            {
              file: callersFile,
              startLine: 1,
              endLine: mergedUsageLines.length,
              text: mergedUsageLines.join("\n"),
            },
          ],
        },
      };
    },
  };

  // Budget 3000 + --usages + --with-imports: rejects huge imports before shapes/callers,
  // trims the giant merged usage window instead of starving usages to 0, and stays <= 9,500 B.
  const budgeted = await mod.packWithExtractor(fakeHandle, {
    file: coreFile,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "targetFn" },
    budget: 3000,
    maxTypes: 8,
    maxLines: 0,
    maxCallers: 15,
    withImports: true,
    noShapes: false,
    noReach: false,
    noCallers: false,
    usages: true,
  });
  assert.strictEqual(budgeted.status, "ok");
  assert.strictEqual(budgeted.result.imports, undefined);
  assert.ok(budgeted.result.budget.dropped.some((d) => d.section === "imports" && d.cause === "budget"));
  assert.ok(budgeted.result.callers.usages.length >= 1, "expected trimmed merged usage window to survive");
  assert.ok(
    budgeted.result.callers.usages[0].endLine < mergedUsageLines.length,
    "expected oversized merged usage window to trim cleanly at line boundary",
  );
  assert.strictEqual(
    budgeted.result.callers.usages[0].text.split("\n").length,
    budgeted.result.callers.usages[0].endLine - budgeted.result.callers.usages[0].startLine + 1,
  );
  assert.ok(Buffer.byteLength(mod.formatPackText(budgeted.result, ws), "utf8") <= mod.PACK_SHELL_SAFE_BYTES);

  // Unlimited (--budget 0) keeps BOTH full imports and full unclipped merged usage window.
  const unlimited = await mod.packWithExtractor(fakeHandle, {
    file: coreFile,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "targetFn" },
    budget: 0,
    maxTypes: 8,
    maxLines: 0,
    maxCallers: 15,
    withImports: true,
    noShapes: false,
    noReach: false,
    noCallers: false,
    usages: true,
  });
  assert.strictEqual(unlimited.status, "ok");
  assert.ok(unlimited.result.imports !== undefined);
  assert.strictEqual(unlimited.result.callers.usages[0].endLine, mergedUsageLines.length);

  // Small body + small imports under --usages still admits imports when both fit cleanly.
  const smallFile = path.join(ws, "src/small.ts");
  writeFiles(ws, {
    "src/small.ts": 'import { x } from "./x";\n\nexport function smallFn(): number {\n  return x;\n}\n',
  });
  const smallRes = await mod.packWithExtractor(
    {
      documentSymbols: async () => [
        {
          name: "smallFn",
          kind: 12,
          range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
          selectionRange: { start: { line: 2, character: 16 }, end: { line: 2, character: 23 } },
        },
      ],
      callers: async () => ({
        status: "ok",
        result: {
          symbol: "smallFn",
          file: smallFile,
          line: 3,
          languageId: "typescript",
          blastCount: 1,
          provenZero: false,
          truncated: false,
          callers: [{ name: "c1", file: callersFile, line: 1, snippet: "smallFn()", isTest: false }],
          reach: [],
          usages: [{ file: callersFile, startLine: 1, endLine: 1, text: "smallFn();" }],
        },
      }),
    },
    {
      file: smallFile,
      languageId: "typescript",
      projectRoot: ws,
      workspaceRoot: ws,
      target: { kind: "symbol", symbolSpec: "smallFn" },
      budget: 2000,
      maxTypes: 8,
      maxLines: 0,
      maxCallers: 15,
      withImports: true,
      noShapes: true,
      noReach: true,
      noCallers: false,
      usages: true,
    },
  );
  assert.strictEqual(smallRes.status, "ok");
  assert.ok(smallRes.result.imports !== undefined, "small imports with ample headroom must still be admitted");
  assert.strictEqual(smallRes.result.callers.usages.length, 1);
});

test("P2b-F2 [unit]: buildBatchShapeOutcome Pass 3 drops failed misses before trailing ok items and Pass 4 slices sole surviving trailing ok item via origIndices", () => {
  const ws = mkTempDir("c80-p2b-f2-unit-");
  const typeFile = path.join(ws, "src/types.ts");
  const longSingleLine = `export interface TrailingOk { ${"field_padding_".repeat(25)}id: number; }`;
  const rawItems = [
    ...Array.from({ length: 12 }, (_, i) => ({
      typeName: `MissingType_${String(i).padStart(2, "0")}`,
      status: "not-found",
    })),
    {
      typeName: "TrailingOk",
      status: "ok",
      shape: {
        typeName: "TrailingOk",
        languageId: "typescript",
        definedIn: typeFile,
        definedLine: 1,
        defs: [{ name: "TrailingOk", def: longSingleLine }],
        block: longSingleLine,
        dropped: [],
        droppedBy: [],
      },
    },
    {
      typeName: "TrailingMiss",
      status: "not-found",
    },
  ];

  // Tight explicit budget forces Pass 3 to drop every miss (trailing miss first, then leading misses)
  // and forces Pass 4 to UTF-8 slice the sole surviving `TrailingOk` (originally at idx 12, now idx 0).
  const out = mod.buildBatchShapeOutcome({
    rawItems,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    started: Date.now(),
    budgetSpecified: true,
    budget: 45,
  });
  assert.strictEqual(out.exitCode, 0);
  assert.strictEqual(out.envelope.ok, true);
  assert.strictEqual(out.envelope.result.results.length, 1);
  assert.strictEqual(out.envelope.result.results[0].typeName, "TrailingOk");
  assert.strictEqual(out.envelope.result.results[0].ok, true);
  assert.ok(
    out.envelope.result.results[0].result.block.length < longSingleLine.length,
    "Pass 4 must slice sole surviving trailing ok item using origIndices[0]",
  );
  assert.ok(out.text.includes("TrailingOk"), out.text);
  assert.ok(out.text.includes("omitted by batch budget"), out.text);
});

test("P2b-F3 [unit]: applyOutlineBudget trims oversized filtered container after leading small symbols (explicit & default) while leaving unfiltered unchanged", () => {
  const mixedTree = [
    {
      name: "FedSlot",
      qualifiedName: "FedSlot",
      kind: "enum",
      signature: "export enum FedSlot",
      startLine: 1,
      endLine: 3,
      defLine: 1,
      exported: true,
    },
    {
      name: "ShardCore",
      qualifiedName: "ShardCore",
      kind: "class",
      signature: "export class ShardCore",
      startLine: 5,
      endLine: 365,
      defLine: 5,
      exported: true,
      children: Array.from({ length: 120 }, (_, i) => ({
        name: `fed_method_${String(i).padStart(3, "0")}`,
        qualifiedName: `ShardCore.fed_method_${String(i).padStart(3, "0")}`,
        kind: "method",
        signature: `public fed_method_${String(i).padStart(3, "0")}(payload: string, seq: number): number`,
        startLine: 6 + i * 2,
        endLine: 7 + i * 2,
        defLine: 6 + i * 2,
        exported: true,
      })),
    },
    {
      name: "FedTail",
      qualifiedName: "FedTail",
      kind: "function",
      signature: "export function FedTail(): void",
      startLine: 370,
      endLine: 372,
      defLine: 370,
      exported: true,
    },
  ];

  // Explicit budget + filterActive: keeps FedSlot AND trims ShardCore into remaining budget,
  // counting omitted children + trailing FedTail in omittedCount.
  const expFiltered = mod.applyOutlineBudget(mixedTree, {
    budget: 250,
    budgetSpecified: true,
    depth: 2,
    depthSpecified: false,
    filterActive: true,
    byteAware: true,
  });
  assert.strictEqual(expFiltered.truncated, true);
  assert.deepStrictEqual(
    expFiltered.symbols.map((s) => s.name),
    ["FedSlot", "ShardCore"],
  );
  const keptChildrenExp = expFiltered.symbols[1].children.length;
  assert.ok(keptChildrenExp >= 1 && keptChildrenExp < 120);
  assert.strictEqual(expFiltered.omittedCount, 120 - keptChildrenExp + 1);

  // Default Tier 3 + filterActive: same behavior.
  const defFiltered = mod.applyOutlineBudget(mixedTree, {
    budget: 250,
    budgetSpecified: false,
    depth: 2,
    depthSpecified: false,
    filterActive: true,
  });
  assert.strictEqual(defFiltered.truncated, true);
  assert.deepStrictEqual(
    defFiltered.symbols.map((s) => s.name),
    ["FedSlot", "ShardCore"],
  );
  assert.ok(defFiltered.symbols[1].children.length >= 1 && defFiltered.symbols[1].children.length < 120);

  // Unfiltered explicit budget: strictly unchanged (ShardCore dropped whole after FedSlot).
  const unfiltered = mod.applyOutlineBudget(mixedTree, {
    budget: 250,
    budgetSpecified: true,
    depth: 2,
    depthSpecified: false,
    filterActive: false,
    byteAware: true,
  });
  assert.strictEqual(unfiltered.truncated, true);
  assert.deepStrictEqual(
    unfiltered.symbols.map((s) => s.name),
    ["FedSlot"],
  );
  assert.strictEqual(unfiltered.omittedCount, 2);
});

test("P2b-F4 [unit]: budgetDirectoryOutlineResults Tier 3 drops failed entries before ok entries while preserving filtered zero-match items", () => {
  const ws = mkTempDir("c80-p2b-f4-unit-");
  const zeroMatchOk = {
    file: "mix/0_nomatch.ts",
    ok: true,
    result: {
      file: path.join(ws, "mix/0_nomatch.ts"),
      languageId: "typescript",
      totalLines: 5,
      symbols: [],
      truncated: false,
      omittedCount: 0,
      match: "zGood",
    },
  };
  const leadingFails = Array.from({ length: 6 }, (_, i) => ({
    file: `mix/a_fail_${i}.rs`,
    ok: false,
    error: { code: "toolchain-missing", message: "rust-analyzer binary not found on PATH" },
  }));
  const trailingOk = {
    file: "mix/z_good.ts",
    ok: true,
    result: {
      file: path.join(ws, "mix/z_good.ts"),
      languageId: "typescript",
      totalLines: 10,
      symbols: [
        {
          name: "zGood",
          qualifiedName: "zGood",
          kind: "function",
          signature: "export function zGood(): number",
          startLine: 1,
          endLine: 3,
          defLine: 1,
          exported: true,
        },
      ],
      truncated: false,
      omittedCount: 0,
      match: "zGood",
    },
  };

  const allItems = [zeroMatchOk, ...leadingFails, trailingOk];
  const out = mod.budgetDirectoryOutlineResults({
    items: allItems,
    workspaceRoot: ws,
    budget: 45,
    budgetSpecified: true,
    capOmittedFiles: 0,
    exportedOnly: false,
    match: "zGood",
  });
  assert.ok(out.items.some((it) => it.ok && it.file === "mix/z_good.ts"), "trailing ok file must survive Tier 3");
  assert.ok(out.items.some((it) => it.ok && it.file === "mix/0_nomatch.ts"), "zero-match filtered item must survive");
  assert.strictEqual(out.items.length + out.omittedFiles, allItems.length);
  assert.ok(out.omittedFiles >= 1);
});

test("P2b-F5a [unit]: enforceMultiFileOutlineBatchByteCap caps default misses <= 9500 B, preserves trailing ok file, honors explicit all-ok header retention, and keeps budget 0 unlimited", () => {
  const ws = mkTempDir("c80-p2b-f5a-unit-");
  const misses = Array.from({ length: 180 }, (_, i) => ({
    file: `src/missing_long_module_name_${String(i).padStart(3, "0")}.ts`,
    ok: false,
    error: { code: "not-found", message: `file not found: src/missing_long_module_name_${String(i).padStart(3, "0")}.ts` },
  }));
  const okFile = {
    file: "src/real.ts",
    ok: true,
    result: {
      file: path.join(ws, "src/real.ts"),
      languageId: "typescript",
      totalLines: 5,
      symbols: [
        {
          name: "realFn",
          qualifiedName: "realFn",
          kind: "function",
          signature: "export function realFn(): number",
          startLine: 1,
          endLine: 3,
          defLine: 1,
          exported: true,
        },
      ],
      truncated: false,
      omittedCount: 0,
    },
  };

  // 1. Default budget all-miss stays <= OUTLINE_SHELL_SAFE_BYTES with omittedFiles > 0.
  const allMissCap = mod.enforceMultiFileOutlineBatchByteCap({
    items: misses,
    workspaceRoot: ws,
    budget: mod.DEFAULT_OUTLINE_BUDGET,
    budgetSpecified: false,
  });
  assert.ok(allMissCap.omittedFiles > 0);
  assert.strictEqual(allMissCap.items.length + allMissCap.omittedFiles, misses.length);
  assert.ok(Buffer.byteLength(allMissCap.textOverride, "utf8") <= mod.OUTLINE_SHELL_SAFE_BYTES);
  assert.ok(allMissCap.textOverride.includes("omitted by --budget"));

  // 2. Default budget mixed 180-miss + trailing ok preserves the ok file and stays <= 9,500 B.
  const mixedCap = mod.enforceMultiFileOutlineBatchByteCap({
    items: [...misses, okFile],
    workspaceRoot: ws,
    budget: mod.DEFAULT_OUTLINE_BUDGET,
    budgetSpecified: false,
  });
  assert.ok(mixedCap.omittedFiles > 0);
  assert.ok(mixedCap.items.some((it) => it.ok && it.file === "src/real.ts"));
  assert.ok(Buffer.byteLength(mixedCap.textOverride, "utf8") <= mod.OUTLINE_SHELL_SAFE_BYTES);
  const mixedOutcome = mod.buildBatchOutlineOutcome({
    items: mixedCap.items,
    workspaceRoot: ws,
    started: Date.now(),
    omittedFiles: mixedCap.omittedFiles,
    textOverride: mixedCap.textOverride,
  });
  assert.strictEqual(mixedOutcome.exitCode, 0);
  assert.strictEqual(mixedOutcome.envelope.result.omittedFiles, mixedCap.omittedFiles);

  // 3. Explicit tight --budget with all-ok items preserves all headers under OUTLINE_SHELL_SAFE_BYTES.
  const okItems = [0, 1, 2].map((i) => ({
    file: `src/f${i}.ts`,
    ok: true,
    result: {
      file: path.join(ws, `src/f${i}.ts`),
      languageId: "typescript",
      totalLines: 20,
      symbols: [],
      truncated: true,
      omittedCount: 5,
    },
  }));
  const explicitOk = mod.enforceMultiFileOutlineBatchByteCap({
    items: okItems,
    workspaceRoot: ws,
    budget: 20,
    budgetSpecified: true,
  });
  assert.strictEqual(explicitOk.omittedFiles, 0);
  assert.strictEqual(explicitOk.items.length, 3);
  assert.strictEqual(explicitOk.textOverride, undefined);

  // 4. --budget 0 is strictly unlimited.
  const unlimited = mod.enforceMultiFileOutlineBatchByteCap({
    items: misses,
    workspaceRoot: ws,
    budget: 0,
    budgetSpecified: true,
  });
  assert.strictEqual(unlimited.omittedFiles, 0);
  assert.strictEqual(unlimited.items.length, misses.length);
  assert.strictEqual(unlimited.textOverride, undefined);
});

test("P2b-F6b [unit]: buildBatchRefsOutcome preserves BatchRefsResult.truncated = true when Pass 1 trims windows with omittedCount === 0", () => {
  const ws = mkTempDir("c80-p2b-f6b-unit-");
  const defsFile = path.join(ws, "src/defs.ts");
  const okItem = {
    target: "src/defs.ts::alpha",
    ok: true,
    result: {
      symbol: "alpha",
      kind: "function",
      file: defsFile,
      line: 1,
      languageId: "typescript",
      refs: [],
      windows: [],
      totalWorkspaceRefs: 10,
      shownRefs: 3,
      truncated: true,
      externalCount: 0,
      provenZero: false,
    },
  };

  // Pass 1 trimmed windows -> truncated: true, omittedCount: 0 -> BatchRefsResult.truncated === true and omittedCount omitted.
  const trimmedOutcome = mod.buildBatchRefsOutcome({
    items: [okItem],
    workspaceRoot: ws,
    started: Date.now(),
    truncated: true,
    omittedCount: 0,
  });
  assert.strictEqual(trimmedOutcome.exitCode, 0);
  assert.strictEqual(trimmedOutcome.envelope.result.truncated, true);
  assert.strictEqual(trimmedOutcome.envelope.result.omittedCount, undefined);

  // Untrimmed batch -> truncated and omittedCount both omitted.
  const cleanOutcome = mod.buildBatchRefsOutcome({
    items: [{ ...okItem, result: { ...okItem.result, truncated: false } }],
    workspaceRoot: ws,
    started: Date.now(),
    truncated: false,
    omittedCount: 0,
  });
  assert.strictEqual(cleanOutcome.envelope.result.truncated, undefined);
  assert.strictEqual(cleanOutcome.envelope.result.omittedCount, undefined);

  // Pass 4 omitted items -> truncated: true AND omittedCount present.
  const omittedOutcome = mod.buildBatchRefsOutcome({
    items: [okItem],
    workspaceRoot: ws,
    started: Date.now(),
    truncated: false,
    omittedCount: 5,
  });
  assert.strictEqual(omittedOutcome.envelope.result.truncated, true);
  assert.strictEqual(omittedOutcome.envelope.result.omittedCount, 5);
});

// ============================================================================
// Part D: Phase 2 Carryover Regression Tests (P2c-F1, P2c-F2c, P2c-F4a)
// ============================================================================

test("P2c-F1 [unit]: pack --usages anchors trimmed usage window on the actual call site rather than leading context lines", async () => {
  const ws = mkTempDir("c80-p2c-f1-");
  const defFile = path.join(ws, "src/core.ts");
  const callerFile = path.join(ws, "src/caller.ts");
  const defSource = [
    "export function targetOp(x: number): number {",
    "  return x + 1;",
    "}",
    "",
  ].join("\n");
  // Lines 1-2 are very long leading comments; line 3 is the actual call site;
  // line 4 is a short trailing return. Under a tight budget that fits the call
  // site + trailing line (or call site alone) but NOT the long leading comments,
  // trimming must advance startLine to the call site rather than amputating it.
  const callerSource = [
    `// leading context line one ${"A".repeat(260)}`,
    `// leading context line two ${"B".repeat(260)}`,
    "  const out = targetOp(42);",
    "  return out;",
    "",
  ].join("\n");
  writeFiles(ws, {
    "src/core.ts": defSource,
    "src/caller.ts": callerSource,
  });
  const defUri = pathToFileURL(defFile).href;
  const callerUri = pathToFileURL(callerFile).href;

  const fakeHandle = {
    async documentSymbols() {
      return [
        {
          name: "targetOp",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 24 } },
        },
      ];
    },
    async callers() {
      return {
        status: "ok",
        result: {
          symbol: "targetOp",
          file: defFile,
          line: 1,
          languageId: "typescript",
          blastCount: 1,
          provenZero: false,
          truncated: false,
          callers: [
            {
              name: "invokeTarget",
              file: callerFile,
              line: 3,
              snippet: "  const out = targetOp(42);",
              isTest: false,
            },
          ],
          usages: [
            {
              file: callerFile,
              startLine: 1,
              endLine: 4,
              text: callerSource.trimEnd(),
            },
          ],
        },
      };
    },
  };

  // Budget chosen so body (~16 tok) + caller entry (~18 tok) + anchor call-site
  // line (~15 tok) + trailing line fits, while the 580+ byte leading comment
  // lines (~155 tok) overflow and MUST be trimmed ahead of the call site.
  const out = await mod.packWithExtractor(fakeHandle, {
    file: defFile,
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "targetOp" },
    budget: 110,
    maxTypes: 0,
    maxLines: 0,
    maxCallers: 15,
    context: 2,
    noShapes: true,
    noReach: true,
    noCallers: false,
    usages: true,
  });
  assert.strictEqual(out.status, "ok");
  const usages = out.result.callers?.usages ?? [];
  assert.strictEqual(usages.length, 1, `expected 1 trimmed usage window; got ${JSON.stringify(out.result.callers)}`);
  assert.ok(
    usages[0].text.includes("targetOp(42)"),
    `trimmed usage window MUST include actual call site line, not just leading comments; got ${JSON.stringify(usages[0])}`,
  );
  assert.ok(
    usages[0].startLine <= 3 && usages[0].endLine >= 3,
    `trimmed usage window line range must cover call site line 3; got ${usages[0].startLine}..${usages[0].endLine}`,
  );
  // Verbatim disk slice parity must still hold after startLine adjustment.
  const diskLines = callerSource.split("\n");
  assert.strictEqual(
    usages[0].text,
    diskLines.slice(usages[0].startLine - 1, usages[0].endLine).join("\n"),
    "trimmed usage window must remain a verbatim slice of disk lines",
  );

  // Direct boundary checks for resolveUsageWindowAnchorIndex (caller match,
  // leaf word-boundary fallback, and usageContext fallback) and trimUsageWindowToTokens.
  const syntheticWin = {
    file: callerFile,
    startLine: 10,
    endLine: 14,
    text: ["// header", "// note", "  callSite(1);", "  afterOne();", "  afterTwo();"].join("\n"),
  };
  assert.strictEqual(
    mod.resolveUsageWindowAnchorIndex(
      syntheticWin,
      [{ name: "c", file: callerFile, line: 12, snippet: "callSite(1)", isTest: false }],
      "unrelated",
      1,
    ),
    2,
  );
  assert.strictEqual(
    mod.resolveUsageWindowAnchorIndex(syntheticWin, [], "callSite", 0),
    2,
    "target leaf word-boundary fallback must locate callSite",
  );
  assert.strictEqual(
    mod.resolveUsageWindowAnchorIndex(syntheticWin, [], "notPresent", 2),
    2,
    "usageContext fallback must clamp into window lines",
  );
  // Returns undefined when even lines[anchorIdx] alone exceeds maxTokens.
  const giantAnchorWin = {
    file: callerFile,
    startLine: 1,
    endLine: 2,
    text: ["// short", `  targetOp("${"Z".repeat(400)}");`].join("\n"),
  };
  assert.strictEqual(
    mod.trimUsageWindowToTokens(giantAnchorWin, 20, ws, 1),
    undefined,
    "must return undefined if even lines[anchorIdx] exceeds maxTokens",
  );
  // Retains leading context 0..anchorIdx when it fits and grows trailing lines while within maxTokens.
  const keepLeading = mod.trimUsageWindowToTokens(syntheticWin, 25, ws, 2);
  assert.ok(keepLeading !== undefined);
  assert.strictEqual(keepLeading.window.startLine, 10);
  assert.ok(keepLeading.window.endLine >= 12);
  assert.ok(keepLeading.window.text.includes("callSite(1);"));
});

test("P2c-F2c [unit]: formatCandidateSummary caps text summary with (+N more) while keeping JSON candidates uncapped, and batch shape Pass 4 caps single failed items", () => {
  const manyCandidates = Array.from({ length: 220 }, (_, i) => ({
    file: `src/packages/domain_${String(i).padStart(3, "0")}/models/config_options.ts`,
    line: 10 + i,
    label: `domain_${String(i).padStart(3, "0")}.Config`,
  }));

  // 1. Uncapped (maxBytes === undefined) stays byte-identical with every candidate;
  //    zero headroom (maxBytes <= 0) suppresses the text summary cleanly to "".
  const uncapped = mod.formatCandidateSummary(manyCandidates);
  assert.ok(Buffer.byteLength(uncapped, "utf8") > 14_000);
  assert.strictEqual(mod.formatCandidateSummary(manyCandidates, undefined), uncapped);
  assert.strictEqual(mod.formatCandidateSummary(manyCandidates, 0), "");
  assert.ok(uncapped.includes("domain_219.Config"));

  // 2. Capped at 7,500 B stays strictly <= 7,500 B and appends `, ... (+N more)`.
  const capped = mod.formatCandidateSummary(manyCandidates, 7_500);
  assert.ok(Buffer.byteLength(capped, "utf8") <= 7_500, `expected <= 7500 B, got ${Buffer.byteLength(capped, "utf8")}`);
  assert.match(capped, /, \.\.\. \(\+\d+ more\)$/);
  assert.ok(capped.includes("domain_000.Config"));

  // 3. Small list below maxBytes stays byte-identical.
  const small = manyCandidates.slice(0, 3);
  assert.strictEqual(mod.formatCandidateSummary(small, 7_500), mod.formatCandidateSummary(small));

  // 4. Batch shape with ambiguous + failed items under default budget stays <= 9,500 B
  //    while preserving full uncapped JSON details.candidates, and Pass 4 slices a single
  //    oversized failed item cleanly under a tight byteCeiling.
  const ws = "/tmp/ws-p2c-f2c";
  const defaultBatch = mod.buildBatchShapeOutcome({
    rawItems: [
      { status: "ambiguous", typeName: "Config", candidates: manyCandidates },
      { status: "ambiguous", typeName: "Options", candidates: manyCandidates },
    ],
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    started: Date.now(),
    budgetSpecified: false,
    budget: mod.DEFAULT_SHAPE_BATCH_BUDGET,
  });
  assert.strictEqual(defaultBatch.exitCode, 2);
  assert.ok(
    Buffer.byteLength(defaultBatch.text, "utf8") <= mod.SHAPE_SHELL_SAFE_BYTES,
    `default batch ambiguous shape must stay <= 9,500 B, got ${Buffer.byteLength(defaultBatch.text, "utf8")}`,
  );
  assert.strictEqual(
    defaultBatch.envelope.result.results[0].error.details.candidates.length,
    manyCandidates.length,
    "JSON details.candidates must remain uncapped",
  );

  // Explicit tight budget where even 1 surviving failed item (huge daemon-error message) exceeds byteCeiling.
  const hugeErrBatch = mod.buildBatchShapeOutcome({
    rawItems: [
      { status: "error", typeName: "HugeErrA", message: `boom ${"E".repeat(4000)}` },
      { status: "error", typeName: "HugeErrB", message: `boom ${"F".repeat(4000)}` },
    ],
    languageId: "typescript",
    projectRoot: ws,
    workspaceRoot: ws,
    started: Date.now(),
    budgetSpecified: true,
    budget: 200, // 800 B ceiling
  });
  assert.strictEqual(hugeErrBatch.exitCode, 2);
  assert.ok(
    Buffer.byteLength(hugeErrBatch.text, "utf8") <= 800,
    `Pass 4 must cap surviving single failed item <= 800 B, got ${Buffer.byteLength(hugeErrBatch.text, "utf8")}`,
  );
});

test("P2c-F4a [unit]: compact directory outline summary traverses depth-3+ descendants (C#/TS namespace->class->method and Rust mod->impl->fn)", () => {
  const ws = "/tmp/ws-p2c-f4a";

  // 1. C#/TS 3-level hierarchy: namespace -> class -> method
  const csOutline = {
    file: path.join(ws, "src/Service.cs"),
    languageId: "csharp",
    totalLines: 120,
    symbols: [
      {
        name: "KurrentDB.Core",
        qualifiedName: "KurrentDB.Core",
        kind: "module",
        exported: true,
        startLine: 1,
        endLine: 120,
        signature: "namespace KurrentDB.Core",
        children: [
          {
            name: "ClusterVNode",
            qualifiedName: "KurrentDB.Core.ClusterVNode",
            kind: "class",
            exported: true,
            startLine: 5,
            endLine: 115,
            signature: "public class ClusterVNode",
            children: [
              {
                name: "ShutdownAsync",
                qualifiedName: "ClusterVNode.ShutdownAsync",
                kind: "method",
                exported: true,
                startLine: 40,
                endLine: 60,
                signature: "public Task ShutdownAsync()",
              },
            ],
          },
        ],
      },
    ],
    truncated: false,
  };
  const csCompact = mod.formatCompactDirectoryOutlineLine(csOutline, ws, 10);
  assert.ok(
    csCompact.includes("ClusterVNode.ShutdownAsync"),
    `depth-3 C# method must survive compact summary; got: ${csCompact}`,
  );

  // 2. Rust 3-level hierarchy: mod -> impl -> fn (impl wrapper name skipped while descending into fn)
  const rsOutline = {
    file: path.join(ws, "src/shard.rs"),
    languageId: "rust",
    totalLines: 200,
    symbols: [
      {
        name: "inner",
        qualifiedName: "inner",
        kind: "module",
        exported: true,
        startLine: 1,
        endLine: 200,
        signature: "pub mod inner",
        children: [
          {
            name: "impl ShardCore",
            qualifiedName: "inner::impl ShardCore",
            kind: "impl",
            exported: true,
            startLine: 10,
            endLine: 180,
            signature: "impl ShardCore",
            children: [
              {
                name: "rewind_epoch",
                qualifiedName: "ShardCore::rewind_epoch",
                kind: "method",
                exported: true,
                startLine: 50,
                endLine: 80,
                signature: "pub fn rewind_epoch(&mut self)",
              },
            ],
          },
        ],
      },
    ],
    truncated: false,
  };
  const rsCompact = mod.formatCompactDirectoryOutlineLine(rsOutline, ws, 10);
  assert.ok(
    rsCompact.includes("ShardCore::rewind_epoch"),
    `depth-3 Rust method inside mod->impl->fn must survive compact summary; got: ${rsCompact}`,
  );
  assert.ok(
    !rsCompact.includes("impl ShardCore"),
    `impl wrapper name should be skipped when descending into children; got: ${rsCompact}`,
  );
});
