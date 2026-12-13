"use strict";

// White-box unit & integration tests for session-v92 Phase 1 (`c80` v0.7.0):
//   - Section 1:  `parseRustImplSpec`, `extractRustImplDiskHeader`,
//                 `classifyTargetInput`, 4-tier `resolveAnySymbolTarget` Rust
//                 `impl` matching, module scoping, generic specialization,
//                 inherent/trait isolation, non-`impl` generic type tolerance,
//                 and `relatedImpls` metadata.
//   - Section 2:  Line-centered slicing (`computeSymbolBodySpan`,
//                 `applyBodyBudget`, `applyBatchBodyBudget`, `formatBodyText`)
//                 including tiny budgets, bottom clamping, `--context`,
//                 `--max-lines` + tighter `--budget`, batch first-item `:line`,
//                 and near-top / unclipped invariance.
//   - Section 4:  `formatCandidateSummary` with `[kind]` tags, `maxBytes <= 0`
//                 suppression, and byte-ceiling accuracy.
//   - Section 6A: `P3c-F1` mixed `c80 body` batch headroom sizing (7.1 KB +
//                 150-way, two 5 KB + 150-way, two 7.1 KB + 150-way, and
//                 `--with-imports` deduplication before ambiguous sizing).
//   - Section 6B: `P3c-F2` case-insensitive `SKIP_DIRS` in `languagesAtRoot`
//                 and `discoverWorkspaceLanguages`.
//   - Section 6C: `ensureDaemon` version-mismatch auto-restart and non-spawning
//                 `isDaemonRunning` against mock Unix-socket daemons.
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p1-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = fs.realpathSync(path.join(REPO_ROOT, "node_modules", "typescript"));
const SHELL_SAFE_BYTES = 9_500;

const { mod, cleanup } = bundleCore(
  "c80-v92-p1-impl",
  [
    'export {',
    '  parseRustImplSpec,',
    '  normalizeRustTypeExpr,',
    '  extractRustBaseIdent,',
    '  extractRustImplDiskHeader,',
    '  classifyTargetInput,',
    '  resolveAnySymbolTarget,',
    '  formatCandidateSummary,',
    '  hasSameFileAndLabelCollision,',
    '  canonicalCursorKey,',
    '  lspTypeKindToOutlineKind,',
    '  findDocumentSymbolTypeKind,',
    '  extractGoTypeCandidates,',
    '} from "../src/cli/addressing";',
    'export {',
    '  computeSymbolBodySpan,',
    '  applyBodyBudget,',
    '  applyBatchBodyBudget,',
    '  formatBodyText,',
    '  formatCenteredPreamble,',
    '  deduplicateBatchBodyImports,',
    '  canMergeRustCfgTargets,',
    '} from "../src/cli/bodyCore";',
    'export { languagesAtRoot, discoverWorkspaceLanguages, SKIP_DIRS } from "../src/cli/projectPool";',
    'export { ensureDaemon, isDaemonRunning, requestOnce, stopDaemon, peekSocketPathFor } from "../src/cli/daemonClient";',
    'export { C80_VERSION } from "../src/cli/version";',
  ].join("\n"),
);

const tempDirs = [];
const trackedPids = new Set();

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix) {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function linkTs(ws) {
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"));
}

function isLinuxZombie(pid) {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return false;
    const state = stat.slice(closeIdx + 1).trim().split(/\s+/)[0];
    return state === "Z" || state === "X";
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (isLinuxZombie(pid)) return false;
  try {
    process.kill(pid, 0);
    return !isLinuxZombie(pid);
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function listDescendantPids(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return [];
  try {
    const out = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
    const byParent = new Map();
    for (const line of out.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length !== 2) continue;
      const p = Number(parts[0]);
      const pp = Number(parts[1]);
      if (!Number.isInteger(p) || !Number.isInteger(pp)) continue;
      if (!byParent.has(pp)) byParent.set(pp, []);
      byParent.get(pp).push(p);
    }
    const found = [];
    const queue = [...(byParent.get(rootPid) || [])];
    const seen = new Set([rootPid]);
    while (queue.length > 0) {
      const cur = queue.shift();
      if (seen.has(cur)) continue;
      seen.add(cur);
      found.push(cur);
      for (const nxt of byParent.get(cur) || []) {
        if (!seen.has(nxt)) queue.push(nxt);
      }
    }
    return found;
  } catch {
    return [];
  }
}

async function waitPidsDead(pids, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((p) => !isPidAlive(p))) return true;
    await new Promise((r) => setTimeout(r, 60));
  }
  return pids.every((p) => !isPidAlive(p));
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      NO_COLOR: "1",
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "120000",
      ...envExtra,
    };
    delete env.C80_AGENT_ID;
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {}
      resolve({ status, stdout, stderr, json });
    });
  });
}

async function withIsolatedWorkspace(prefix, fn) {
  const ws = mkTempDir(`c80-v92-impl-${prefix}-`);
  const runtimeDir = mkRuntimeDir(`c80v92rt-${prefix}-`);
  const localPids = new Set();
  const sb = {
    ws,
    runtimeDir,
    async snapshotDaemon() {
      const st = await runC80(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir,
        timeoutMs: 15000,
      });
      const pid = st.json?.result?.pid;
      if (Number.isInteger(pid) && pid > 1) {
        localPids.add(pid);
        trackedPids.add(pid);
        for (const childPid of listDescendantPids(pid)) {
          localPids.add(childPid);
          trackedPids.add(childPid);
        }
      }
      return st;
    },
  };
  try {
    await fn(sb);
  } finally {
    try {
      await sb.snapshotDaemon();
      await runC80(["stop", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir,
        timeoutMs: 15000,
      });
    } catch {}
    const pids = [...localPids];
    const allDead = await waitPidsDead(pids, 6000);
    if (!allDead) {
      for (const pid of pids) {
        if (isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      await waitPidsDead(pids, 3000);
    }
    const leftovers = pids.filter((p) => isPidAlive(p));
    assert.deepStrictEqual(leftovers, [], `orphan PIDs survived teardown: ${leftovers.join(", ")}`);
  }
}

function docSym(name, kind, startLine0, endLine0, children = undefined) {
  return {
    name,
    kind,
    range: {
      start: { line: startLine0, character: 0 },
      end: { line: endLine0, character: 1 },
    },
    selectionRange: {
      start: { line: startLine0, character: 0 },
      end: { line: startLine0, character: Math.max(1, name.length) },
    },
    ...(children !== undefined ? { children } : {}),
  };
}

test.after(() => {
  cleanup();
  for (const pid of [...trackedPids]) {
    if (pid !== process.pid && isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
  for (const d of tempDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

// ===========================================================================
// 1. parseRustImplSpec, extractRustImplDiskHeader & classifyTargetInput
// ===========================================================================

test("Section 1 unit: parseRustImplSpec parses inherent, generic, lifetime, trait, shorthand, where, and module-scoped specs and rejects non-impl inputs", () => {
  const simple = mod.parseRustImplSpec("impl Tape");
  assert.ok(simple);
  assert.strictEqual(simple.isTraitImpl, false);
  assert.deepStrictEqual(simple.moduleContainers, []);
  assert.strictEqual(simple.targetWithGenerics, "Tape");
  assert.strictEqual(simple.targetPath, "Tape");
  assert.strictEqual(simple.targetTail, "Tape");
  assert.strictEqual(simple.hasExplicitGenerics, false);

  const lifetime = mod.parseRustImplSpec("impl<'a> ResponseHead<'a>");
  assert.ok(lifetime);
  assert.strictEqual(lifetime.isTraitImpl, false);
  assert.strictEqual(lifetime.targetWithGenerics, "ResponseHead<'a>");
  assert.strictEqual(lifetime.targetPath, "ResponseHead");
  assert.strictEqual(lifetime.targetTail, "ResponseHead");
  assert.strictEqual(lifetime.hasExplicitGenerics, true);

  const boundedTrait = mod.parseRustImplSpec("impl<B: RxBuf + Unpin> AsyncWrite for TcpStream<B> where B: Send");
  assert.ok(boundedTrait);
  assert.strictEqual(boundedTrait.isTraitImpl, true);
  assert.strictEqual(boundedTrait.traitWithGenerics, "AsyncWrite");
  assert.strictEqual(boundedTrait.traitPath, "AsyncWrite");
  assert.strictEqual(boundedTrait.traitTail, "AsyncWrite");
  assert.strictEqual(boundedTrait.targetWithGenerics, "TcpStream<B>");
  assert.strictEqual(boundedTrait.targetPath, "TcpStream");
  assert.strictEqual(boundedTrait.targetTail, "TcpStream");

  const shorthand = mod.parseRustImplSpec("fmt::Display for Item");
  assert.ok(shorthand);
  assert.strictEqual(shorthand.hasImplKeyword, false);
  assert.strictEqual(shorthand.isTraitImpl, true);
  assert.strictEqual(shorthand.traitPath, "fmt::Display");
  assert.strictEqual(shorthand.traitTail, "Display");
  assert.strictEqual(shorthand.targetTail, "Item");

  const modScoped = mod.parseRustImplSpec("a::b::unsafe impl<'a> ScopedTape<'a>");
  assert.ok(modScoped);
  assert.deepStrictEqual(modScoped.moduleContainers, ["a", "b"]);
  assert.strictEqual(modScoped.isTraitImpl, false);
  assert.strictEqual(modScoped.targetWithGenerics, "ScopedTape<'a>");
  assert.strictEqual(modScoped.targetPath, "ScopedTape");

  const seamSubject = mod.parseRustImplSpec("SeamSubject for TestSubject<'_>");
  assert.ok(seamSubject);
  assert.strictEqual(seamSubject.isTraitImpl, true);
  assert.strictEqual(seamSubject.traitTail, "SeamSubject");
  assert.strictEqual(seamSubject.targetPath, "TestSubject");

  // Negative cases must return undefined.
  for (const bad of [
    "",
    "Tape",
    "ResponseHead<'a>",
    "ShardCore::admit_writes",
    "impl",
    "impl ",
    "impl<>",
    "impl foo bar",
    "foo bar",
    "hello world for baz",
    "let x for y",
    "for Foo",
    "Foo for",
    "a/b::impl Tape",
    "impl<unbalanced",
  ]) {
    assert.strictEqual(mod.parseRustImplSpec(bad), undefined, `expected undefined for ${JSON.stringify(bad)}`);
  }
});

test("Section 1 unit: extractRustImplDiskHeader strips leading attributes, comments, where clauses, and bodies across multi-line headers", () => {
  const lines = [
    "#[cfg(unix)]",
    "/* block comment */",
    "impl<B: RxBuf + Unpin>",
    "    // inline comment",
    "    AsyncWrite for TcpStream<B>",
    "where",
    "    B: Send,",
    "{",
    "    fn poll_flush(&mut self) {}",
    "}",
  ];
  const header = mod.extractRustImplDiskHeader(lines, 2, 0, 9);
  assert.strictEqual(header, "impl<B: RxBuf + Unpin> AsyncWrite for TcpStream<B>");

  // Also succeeds when defLine0 points at the leading #[cfg] attribute line.
  const headerFromAttr = mod.extractRustImplDiskHeader(lines, 0, 0, 9);
  assert.strictEqual(headerFromAttr, "impl<B: RxBuf + Unpin> AsyncWrite for TcpStream<B>");
});

test("Section 1 unit: classifyTargetInput accepts bare Rust impl targets while preserving file targets and rejecting invalid tokens", () => {
  const noFiles = () => false;
  for (const bare of [
    "impl Tape",
    "impl<'a> ResponseHead<'a>",
    "Drop for Run",
    "AsyncWrite for TcpStream<B>",
    "fmt::Display for Item",
    "inner::impl Tape",
    "impl<B: RxBuf + Unpin> AsyncWrite for TcpStream<B>",
  ]) {
    assert.deepStrictEqual(mod.classifyTargetInput(bare, noFiles), {
      kind: "bare-symbol",
      symbolSpec: bare,
    });
  }

  // Missing .rs file path must stay classified as file (never fall back to bare-symbol).
  const fileTarget = mod.classifyTargetInput("src/missing.rs::impl Tape", noFiles);
  assert.strictEqual(fileTarget.kind, "file");
  assert.strictEqual(fileTarget.parsed.filePath, "src/missing.rs");
  assert.strictEqual(fileTarget.parsed.symbolSpec, "impl Tape");

  // Invalid multi-word tokens stay invalid.
  for (const bad of ["foo bar", "impl foo bar", "a:b", "::impl Tape", "impl Tape::"]) {
    assert.strictEqual(mod.classifyTargetInput(bad, noFiles).kind, "invalid", `expected invalid for ${bad}`);
  }
});

// ===========================================================================
// 2. resolveAnySymbolTarget 4-tier Rust impl matching + relatedImpls
// ===========================================================================

test("Section 1 unit: resolveAnySymbolTarget 4-tier matching, module scoping, generic tolerance, and relatedImpls", async () => {
  const dir = mkTempDir("c80-v92-impl-resolve-");
  const rsPath = path.join(dir, "sample.rs");
  const src = [
    "pub struct Boxed<T>(pub T);",           // L1 (0)
    "impl Boxed<u8> { fn a(&self) {} }",     // L2 (1)
    "impl Boxed<String> { fn b(&self) {} }", // L3 (2)
    "pub struct Run;",                        // L4 (3)
    "impl Drop for Run { fn drop(&mut self) {} }", // L5 (4)
    "pub mod inner {",                        // L6 (5)
    "    pub struct Run;",                    // L7 (6)
    "    impl Drop for Run { fn drop(&mut self) {} }", // L8 (7)
    "}",                                      // L9 (8)
    "pub struct Item;",                       // L10 (9)
    "impl fmt::Display for Item { fn fmt(&self) {} }", // L11 (10)
    "pub mod m1 {",                           // L12 (11)
    "    impl OnlyNested { fn x(&self) {} }", // L13 (12)
    "}",                                      // L14 (13)
    "pub mod dup_a {",                        // L15 (14)
    "    impl DupNested { fn a(&self) {} }",  // L16 (15)
    "}",                                      // L17 (16)
    "pub mod dup_b {",                        // L18 (17)
    "    impl DupNested { fn b(&self) {} }",  // L19 (18)
    "}",                                      // L20 (19)
  ].join("\n") + "\n";
  fs.writeFileSync(rsPath, src, "utf8");

  // LSP SymbolKind: Module=2, Struct=23, Object=19 (RA emits 19/5 for impl)
  const symbols = [
    docSym("Boxed", 23, 0, 0),
    docSym("impl Boxed<u8>", 19, 1, 1),
    docSym("impl Boxed<String>", 19, 2, 2),
    docSym("Run", 23, 3, 3),
    docSym("impl Drop for Run", 19, 4, 4),
    docSym("inner", 2, 5, 8, [
      docSym("Run", 23, 6, 6),
      docSym("impl Drop for Run", 19, 7, 7),
    ]),
    docSym("Item", 23, 9, 9),
    docSym("impl Display for Item", 19, 10, 10),
    docSym("m1", 2, 11, 13, [docSym("impl OnlyNested", 19, 12, 12)]),
    docSym("dup_a", 2, 14, 16, [docSym("impl DupNested", 19, 15, 15)]),
    docSym("dup_b", 2, 17, 19, [docSym("impl DupNested", 19, 18, 18)]),
  ];
  const mockEx = { async documentSymbols() { return symbols; } };

  // Generic struct tolerance + relatedImpls metadata.
  const structRes = await mod.resolveAnySymbolTarget(mockEx, rsPath, { kind: "symbol", symbolSpec: "Boxed<u8>" }, "lsp", "rust");
  assert.strictEqual(structRes.status, "ok");
  assert.strictEqual(structRes.target.kind, "struct");
  assert.strictEqual(structRes.target.defLine, 1);
  assert.deepStrictEqual(
    structRes.target.relatedImpls,
    [
      { name: "impl Boxed<u8>", startLine: 2, endLine: 2 },
      { name: "impl Boxed<String>", startLine: 3, endLine: 3 },
    ],
  );

  // Module-scoped trait shorthand `inner::Drop for Run` vs top-level `Drop for Run`.
  const topDrop = await mod.resolveAnySymbolTarget(mockEx, rsPath, { kind: "symbol", symbolSpec: "Drop for Run" }, "lsp", "rust");
  assert.strictEqual(topDrop.status, "ok");
  assert.strictEqual(topDrop.target.defLine, 5);

  const innerDrop = await mod.resolveAnySymbolTarget(mockEx, rsPath, { kind: "symbol", symbolSpec: "inner::Drop for Run" }, "lsp", "rust");
  assert.strictEqual(innerDrop.status, "ok");
  assert.strictEqual(innerDrop.target.defLine, 8);
  assert.strictEqual(innerDrop.target.symbol, "inner::impl Drop for Run");

  // Inherent `impl Run` must NOT match `impl Drop for Run`.
  const miss = await mod.resolveAnySymbolTarget(mockEx, rsPath, { kind: "symbol", symbolSpec: "impl Run" }, "lsp", "rust");
  assert.strictEqual(miss.status, "not-found");

  // Tier 4 tail match (`Display for Item` -> `impl fmt::Display for Item`).
  const tier4 = await mod.resolveAnySymbolTarget(mockEx, rsPath, { kind: "symbol", symbolSpec: "Display for Item" }, "lsp", "rust");
  assert.strictEqual(tier4.status, "ok");
  assert.strictEqual(tier4.target.defLine, 11);

  // Unique nested-only impl resolves when no top-level impl exists.
  const nestedOnly = await mod.resolveAnySymbolTarget(mockEx, rsPath, { kind: "symbol", symbolSpec: "impl OnlyNested" }, "lsp", "rust");
  assert.strictEqual(nestedOnly.status, "ok");
  assert.strictEqual(nestedOnly.target.defLine, 13);

  // Two nested impls in different modules refuse ambiguous with distinct module-prefixed labels.
  const nestedDup = await mod.resolveAnySymbolTarget(mockEx, rsPath, { kind: "symbol", symbolSpec: "impl DupNested" }, "lsp", "rust");
  assert.strictEqual(nestedDup.status, "ambiguous");
  assert.deepStrictEqual(
    nestedDup.candidates.map((c) => ({ line: c.line, kind: c.kind, label: c.label })),
    [
      { line: 16, kind: "impl", label: "dup_a::impl DupNested" },
      { line: 19, kind: "impl", label: "dup_b::impl DupNested" },
    ],
  );
  // Distinct labels do not need same-file-and-label `<file>:<line>` suffix.
  assert.ok(!nestedDup.message.includes("; re-run with <file>:<line>"));
});

// ===========================================================================
// 3. Section 2: Line-centered slicing edge cases
// ===========================================================================

test("Section 2 unit: computeSymbolBodySpan & applyBodyBudget centered slicing edge cases (bottom clamp, tiny budget, context, batch)", () => {
  const lines = ["export function huge(x: number): number {"];
  for (let i = 2; i <= 199; i++) {
    lines.push(`  x += ${i}; // line_${String(i).padStart(3, "0")} padding_text_for_byte_budget_testing`);
  }
  lines.push("  return x;");
  lines.push("}"); // L201

  // 1. Anchor on the very last line (L201): window clamps to [182..201] (len 20).
  const bottomSlice = mod.computeSymbolBodySpan(lines, {
    symbol: "huge",
    defLine: 1,
    rangeStartLine: 1,
    rangeEndLine: 201,
    isCallable: true,
    languageId: "typescript",
    noDoc: false,
    maxLines: 20,
    anchorLine: 201,
  });
  assert.strictEqual(bottomSlice.startLine, 182);
  assert.strictEqual(bottomSlice.endLine, 201);
  assert.strictEqual(bottomSlice.anchoredLine, 201);
  assert.strictEqual(bottomSlice.truncated, true);
  assert.strictEqual(bottomSlice.body, lines.slice(181, 201).join("\n"));

  // 2. --context 8 --max-lines 20 keeps [142..158] around anchor L150.
  const ctxMax = mod.computeSymbolBodySpan(lines, {
    symbol: "huge",
    defLine: 1,
    rangeStartLine: 1,
    rangeEndLine: 201,
    isCallable: true,
    languageId: "typescript",
    noDoc: false,
    maxLines: 20,
    context: 8,
    anchorLine: 150,
  });
  assert.ok(ctxMax.startLine <= 142 && ctxMax.endLine >= 158, `got ${ctxMax.startLine}-${ctxMax.endLine}`);
  assert.strictEqual(ctxMax.endLine - ctxMax.startLine + 1, 20);
  assert.strictEqual(ctxMax.anchoredLine, 150);
  assert.strictEqual(ctxMax.symbolStartLine, ctxMax.startLine);
  assert.strictEqual(ctxMax.symbolEndLine, ctxMax.endLine);

  // 3. Extremely tiny budget (--budget 10 = 40 B, smaller than 1 line!) still
  //    keeps the full verbatim anchor line intact without chopping mid-line.
  const fullResult = {
    symbol: "huge",
    kind: "function",
    file: "/ws/src/huge.ts",
    languageId: "typescript",
    startLine: 1,
    endLine: 201,
    defLine: 1,
    totalSymbolLines: 201,
    truncated: false,
    body: lines.join("\n"),
  };
  const tinyCapped = mod.applyBodyBudget(fullResult, 10, {
    headerPath: "src/huge.ts",
    anchorLine: 150,
  });
  assert.strictEqual(tinyCapped.startLine, 150);
  assert.strictEqual(tinyCapped.endLine, 150);
  assert.strictEqual(tinyCapped.anchoredLine, 150);
  assert.strictEqual(tinyCapped.truncated, true);
  assert.strictEqual(tinyCapped.truncatedBy, "budget");
  assert.strictEqual(tinyCapped.body, lines[149], "tiny budget must keep anchor line verbatim");

  // 4. --max-lines centered slice followed by tighter --budget stays centered & updates truncatedBy to "budget".
  const maxResult = {
    symbol: "huge",
    kind: "function",
    file: "/ws/src/huge.ts",
    languageId: "typescript",
    startLine: ctxMax.startLine,
    endLine: ctxMax.endLine,
    defLine: 1,
    totalSymbolLines: 201,
    truncated: true,
    truncatedBy: "max-lines",
    anchoredLine: 150,
    body: ctxMax.body,
  };
  const tighterBudget = mod.applyBodyBudget(maxResult, 120, {
    headerPath: "src/huge.ts",
    anchorLine: 150,
  });
  assert.ok(tighterBudget.startLine <= 150 && tighterBudget.endLine >= 150);
  assert.strictEqual(tighterBudget.anchoredLine, 150);
  assert.strictEqual(tighterBudget.truncatedBy, "budget");
  assert.strictEqual(
    tighterBudget.body,
    lines.slice(tighterBudget.startLine - 1, tighterBudget.endLine).join("\n"),
  );

  // 5. Batch first-item truncation via applyBatchBodyBudget with anchorLineFor centers on L150.
  const batchOut = mod.applyBatchBodyBudget(
    [
      { target: "src/huge.ts:150", ok: true, result: fullResult },
      { target: "src/other.ts::x", ok: false, error: { code: "not-found", message: "missing" } },
    ],
    400,
    {
      headerPathFor: () => "src/huge.ts",
      anchorLineFor: (item) => (item.target === "src/huge.ts:150" ? 150 : undefined),
      measureItemChars: (item) =>
        item.ok && item.result
          ? Buffer.byteLength(mod.formatBodyText(item.result, "/ws"), "utf8")
          : Buffer.byteLength(`${item.target}: ${item.error.code}: ${item.error.message}`, "utf8"),
      separatorChars: 5,
      footerReserveChars: 64,
    },
  );
  assert.strictEqual(batchOut.items[0].ok, true);
  assert.ok(batchOut.items[0].result.startLine <= 150 && batchOut.items[0].result.endLine >= 150);
  assert.strictEqual(batchOut.items[0].result.anchoredLine, 150);

  // 6. formatBodyText emits exact preamble between header and numbered code lines.
  const formatted = mod.formatBodyText(tighterBudget, "/ws");
  const expectedPreamble = mod.formatCenteredPreamble(150, 1);
  assert.strictEqual(expectedPreamble, "... (lines omitted above; centered on L150, defined at L1)");
  const fmtLines = formatted.split("\n");
  assert.strictEqual(fmtLines[1], expectedPreamble);
  assert.ok(fmtLines[2].startsWith(`${tighterBudget.startLine} | `) || fmtLines[2].trimStart().startsWith(`${tighterBudget.startLine} | `));
});

// ===========================================================================
// 4. Section 4: formatCandidateSummary with [kind] tags
// ===========================================================================

test("Section 4 unit: formatCandidateSummary renders [kind] tags, preserves label, and enforces maxBytes strictly", () => {
  const cands = [
    { file: "src/response_head.rs", line: 28, character: 8, label: "ResponseHead::head_length", kind: "field" },
    { file: "src/response_head.rs", line: 42, character: 11, label: "ResponseHead::head_length", kind: "method" },
  ];
  assert.strictEqual(
    mod.formatCandidateSummary(cands),
    "src/response_head.rs:28 [field] (ResponseHead::head_length), src/response_head.rs:42 [method] (ResponseHead::head_length)",
  );

  // Kind without label, label without kind, neither.
  assert.strictEqual(
    mod.formatCandidateSummary([
      { file: "a.rs", line: 10, character: 0, kind: "impl" },
      { file: "b.rs", line: 20, character: 0, label: "Foo" },
      { file: "c.rs", line: 30, character: 0 },
    ]),
    "a.rs:10 [impl], b.rs:20 (Foo), c.rs:30",
  );

  // maxBytes <= 0 and NaN suppress summary cleanly.
  assert.strictEqual(mod.formatCandidateSummary(cands, 0), "");
  assert.strictEqual(mod.formatCandidateSummary(cands, -5), "");
  assert.strictEqual(mod.formatCandidateSummary(cands, Number.NaN), "");

  // Byte cap strictly honored even with [kind] tags.
  const capped = mod.formatCandidateSummary(cands, 85);
  assert.ok(Buffer.byteLength(capped, "utf8") <= 85, `exceeded 85 B: ${capped}`);
  assert.ok(capped.includes("[field]"));
  assert.ok(capped.includes("(+1 more)"));
});

// ===========================================================================
// 5. Section 6A (P3c-F1): Mixed body batch with --with-imports dedup & 2x 7.1KB
// ===========================================================================

test("Section 6A (P3c-F1) E2E: --with-imports dedup runs before ambiguous sizing and 2x ~7.1 KB + 150-way retains both ok[0] and ambiguous item", async () => {
  await withIsolatedWorkspace("p3cf1-imports-and-2x7k", async (sb) => {
    linkTs(sb.ws);
    const importLines = Array.from({ length: 40 }, (_, i) => `import type { T${i} } from "./types";`);
    const makeBody = (name, count) => [
      `export function ${name}(x: number): number {`,
      ...Array.from({ length: count }, (_, i) => `  const v${i} = x + ${i} + "padding_bytes_for_realistic_fn_size";`),
      "  return x;",
      "}",
    ].join("\n");

    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
      "src/types.ts": Array.from({ length: 40 }, (_, i) => `export type T${i} = number;`).join("\n") + "\n",
      "src/shared.ts": [
        ...importLines,
        "",
        makeBody("firstFn", 25),
        "",
        makeBody("secondFn", 25),
        "",
      ].join("\n"),
      "src/bigA.ts": makeBody("bigA", 100) + "\n",
      "src/bigB.ts": makeBody("bigB", 100) + "\n",
    };
    for (let i = 1; i <= 150; i++) {
      const id = String(i).padStart(3, "0");
      files[`src/dup/d${id}.ts`] = `export function dupSym(): number { return ${i}; }\n`;
    }
    writeFiles(sb.ws, files);

    // 1. Two same-file functions with large shared imports (`--with-imports`) + 150-way ambiguous.
    const withImpText = await runC80(
      ["body", "src/shared.ts::firstFn", "src/shared.ts::secondFn", "dupSym", "--with-imports", "--root", sb.ws],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    await sb.snapshotDaemon();
    assert.strictEqual(withImpText.status, 0, withImpText.stderr);
    assert.ok(Buffer.byteLength(withImpText.stdout, "utf8") <= SHELL_SAFE_BYTES);
    assert.ok(withImpText.stdout.includes("firstFn"));
    assert.ok(withImpText.stdout.includes("secondFn"));
    assert.ok(withImpText.stdout.includes("// imports for src/shared.ts shown above"));
    assert.ok(withImpText.stdout.includes("dupSym: ambiguous-symbol:"));

    const withImpJson = await runC80(
      ["body", "src/shared.ts::firstFn", "src/shared.ts::secondFn", "dupSym", "--with-imports", "--root", sb.ws, "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    assert.strictEqual(withImpJson.status, 0);
    assert.strictEqual(withImpJson.json.result.results.length, 3);
    assert.strictEqual(withImpJson.json.result.omittedCount ?? 0, 0);
    assert.strictEqual(withImpJson.json.result.results[1].result.importsDeduped, true);
    assert.strictEqual(withImpJson.json.result.results[2].error.details.candidates.length, 150);

    // 2. Two ~7.1 KB functions + 150-way ambiguous: admits bigA + dupSym (omitting only bigB) under <= 9,500 B.
    const twoBigJson = await runC80(
      ["body", "src/bigA.ts::bigA", "src/bigB.ts::bigB", "dupSym", "--root", sb.ws, "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    assert.strictEqual(twoBigJson.status, 0);
    const ambig = twoBigJson.json.result.results.find((r) => r.target === "dupSym");
    assert.ok(ambig, `dupSym dropped from 2x7KB batch: ${JSON.stringify(twoBigJson.json.result.results.map((r) => r.target))}`);
    assert.strictEqual(ambig.error.details.candidates.length, 150);

    const twoBigText = await runC80(
      ["body", "src/bigA.ts::bigA", "src/bigB.ts::bigB", "dupSym", "--root", sb.ws],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir },
    );
    assert.strictEqual(twoBigText.status, 0);
    assert.ok(Buffer.byteLength(twoBigText.stdout, "utf8") <= SHELL_SAFE_BYTES);
    assert.ok(twoBigText.stdout.includes("bigA"));
    assert.ok(twoBigText.stdout.includes("dupSym: ambiguous-symbol:"));
  });
});

// ===========================================================================
// 6. Section 6B (P3c-F2): Case-insensitive SKIP_DIRS unit tests
// ===========================================================================

test("Section 6B (P3c-F2) unit: languagesAtRoot and discoverWorkspaceLanguages skip mixed-case Fixtures/TestData/Target/Node_Modules", () => {
  const ws = mkTempDir("c80-v92-p3cf2-unit-");
  writeFiles(ws, {
    ".git/HEAD": "ref: refs/heads/main\n",
    "tsconfig.json": '{"compilerOptions":{"strict":true}}\n',
    "src/index.ts": "export const ok = 1;\n",
    "Fixtures/a/Cargo.toml": '[package]\nname = "a"\nversion = "0.1.0"\n',
    "FIXTURES/b/go.mod": "module example.com/b\n",
    "TestData/c/pyproject.toml": "[project]\nname = 'c'\n",
    "TESTDATA/d/Cargo.toml": '[package]\nname = "d"\nversion = "0.1.0"\n',
    "__Fixtures__/e/Cargo.toml": '[package]\nname = "e"\nversion = "0.1.0"\n',
    "Target/f/Cargo.toml": '[package]\nname = "f"\nversion = "0.1.0"\n',
    "Node_Modules/g/package.json": '{"name":"g"}\n',
    "packages/real-go/go.mod": "module example.com/realgo\n",
  });

  const atRoot = mod
    .languagesAtRoot(ws)
    .map((e) => ({ lang: e.languageId, rel: path.relative(ws, e.projectRoot) || "." }))
    .sort((a, b) => a.lang.localeCompare(b.lang) || a.rel.localeCompare(b.rel));
  assert.deepStrictEqual(atRoot, [
    { lang: "go", rel: "packages/real-go" },
    { lang: "typescript", rel: "." },
  ]);

  const discovered = mod
    .discoverWorkspaceLanguages(ws)
    .map((e) => ({ lang: e.languageId, rel: path.relative(ws, e.projectRoot) || "." }))
    .sort((a, b) => a.lang.localeCompare(b.lang) || a.rel.localeCompare(b.rel));
  assert.deepStrictEqual(discovered, [
    { lang: "go", rel: "packages/real-go" },
    { lang: "typescript", rel: "." },
  ]);
});

// ===========================================================================
// 7. Section 6C: ensureDaemon version-mismatch auto-restart (white-box)
// ===========================================================================

test("Section 6C unit: ensureDaemon restarts stale versioned daemon while isDaemonRunning stays non-spawning", async () => {
  const ws = mkTempDir("c80-v92-6c-ws-");
  const rt = mkRuntimeDir("c80v92-6c-rt-");
  const prevRt = process.env.C80_RUNTIME_DIR;
  let mockPid = null;
  let realPid = null;

  try {
    process.env.C80_RUNTIME_DIR = rt;
    const sockPath = mod.peekSocketPathFor(ws);
    assert.strictEqual(await mod.isDaemonRunning(ws), false);

    // Spawn a stale mock daemon reporting version "0.4.0".
    const mockScript = `
      const fs = require("node:fs");
      const net = require("node:net");
      const sock = process.env.MOCK_SOCK;
      const srv = net.createServer((conn) => {
        let buf = "";
        conn.setEncoding("utf8");
        conn.on("data", (chunk) => {
          buf += chunk;
          while (buf.includes("\\n")) {
            const idx = buf.indexOf("\\n");
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (!line.trim()) continue;
            const req = JSON.parse(line);
            if (req.method === "ping") {
              conn.write(JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: process.pid, uptimeMs: 1, version: "0.4.0" } }) + "\\n");
            } else if (req.method === "stop") {
              conn.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n", () => {
                conn.end();
                srv.close(() => { try { fs.unlinkSync(sock); } catch {} process.exit(0); });
                try { fs.unlinkSync(sock); } catch {}
                setTimeout(() => process.exit(0), 30).unref();
              });
            }
          }
        });
      });
      srv.listen(sock, () => process.stdout.write("READY\\n"));
    `;
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", mockScript], {
        env: { ...process.env, MOCK_SOCK: sockPath },
        stdio: ["ignore", "pipe", "pipe"],
      });
      mockPid = child.pid;
      trackedPids.add(mockPid);
      let out = "";
      child.stdout.on("data", (d) => {
        out += d.toString("utf8");
        if (out.includes("READY")) resolve();
      });
      child.on("error", reject);
    });

    // isDaemonRunning must detect the running mock without stopping or respawning it.
    assert.strictEqual(await mod.isDaemonRunning(ws), true);
    assert.strictEqual(isPidAlive(mockPid), true);

    // Running `c80 warm` (which calls bundled `ensureDaemon` pointing at `dist/c80d.cjs`)
    // must stop the stale mock daemon and spawn a real c80d matching C80_VERSION.
    const warm = await runC80(["warm", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(warm.status, 0, warm.stdout + warm.stderr);
    assert.strictEqual(await waitPidsDead([mockPid], 5000), true, "stale mock daemon did not exit");

    const pingAfter = await mod.requestOnce(ws, "ping", undefined, 5000);
    assert.strictEqual(pingAfter.pong, true);
    assert.strictEqual(pingAfter.version, mod.C80_VERSION);
    assert.notStrictEqual(pingAfter.pid, mockPid);
    realPid = pingAfter.pid;
    trackedPids.add(realPid);
  } finally {
    try {
      await runC80(["stop", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt, timeoutMs: 15000 });
    } catch {}
    if (prevRt === undefined) {
      delete process.env.C80_RUNTIME_DIR;
    } else {
      process.env.C80_RUNTIME_DIR = prevRt;
    }
    const toCheck = [mockPid, realPid].filter((p) => Number.isInteger(p));
    assert.strictEqual(await waitPidsDead(toCheck, 5000), true, `orphan daemon PIDs survived: ${toCheck.join(", ")}`);
  }
});

// ===========================================================================
// 8. Loop 2 white-box unit tests (P1-F1..P1-F12 helpers)
// ===========================================================================

test("Loop 2 unit: extractRustBaseIdent, rustTypePathTail polarity/ref preservation, and classifyTargetInput arrows/where", () => {
  assert.strictEqual(mod.extractRustBaseIdent("Dual"), "Dual");
  assert.strictEqual(mod.extractRustBaseIdent("&Dual"), "Dual");
  assert.strictEqual(mod.extractRustBaseIdent("&'a Dual"), "Dual");
  assert.strictEqual(mod.extractRustBaseIdent("&'a mut crate::Dual<u8>"), "Dual");
  assert.strictEqual(mod.extractRustBaseIdent("!std::marker::Send"), "Send");
  assert.strictEqual(mod.extractRustBaseIdent("*const std::ffi::c_void"), "c_void");
  assert.strictEqual(mod.extractRustBaseIdent("*mut crate::Node"), "Node");
  assert.strictEqual(mod.extractRustBaseIdent("dyn std::io::Read"), "Read");
  assert.strictEqual(mod.extractRustBaseIdent("const Default"), "Default");
  assert.strictEqual(mod.extractRustBaseIdent("unsafe Send"), "Send");
  assert.strictEqual(mod.extractRustBaseIdent("crate::r#type"), "type");
  assert.strictEqual(mod.extractRustBaseIdent("r#match"), "match");

  const refA = mod.parseRustImplSpec("impl<'a> std::fmt::Display for &'a Dual");
  const refB = mod.parseRustImplSpec("Display for & Dual");
  const refC = mod.parseRustImplSpec("Display for &Dual");
  const refMut = mod.parseRustImplSpec("impl<'a> Display for &'a mut crate::Dual");
  const neg = mod.parseRustImplSpec("impl !std::marker::Send for Foo");
  assert.ok(refA && refB && refC && refMut && neg);
  assert.strictEqual(refA.targetPath, "&Dual");
  assert.strictEqual(refB.targetPath, "&Dual");
  assert.strictEqual(refC.targetPath, "&Dual");
  assert.strictEqual(refA.targetTail, "&Dual");
  assert.strictEqual(refMut.targetPath, "&mut crate::Dual");
  assert.strictEqual(refMut.targetTail, "&mut Dual");
  assert.strictEqual(neg.traitTail, "!Send");

  const noFiles = () => false;
  for (const valid of [
    "impl<F: Fn(&str) -> usize, T: Clone> Pair<F, T>",
    "impl<T> Bounded<T> where T: Clone",
    "impl<T> std::fmt::Display for Bounded<T> where T: Clone",
    "inner::impl<T> Bounded<T> where T: Clone",
  ]) {
    assert.deepStrictEqual(mod.classifyTargetInput(valid, noFiles), {
      kind: "bare-symbol",
      symbolSpec: valid,
    });
  }
  // Stray single colon outside generics/where stays invalid.
  assert.strictEqual(mod.classifyTargetInput("a::b:c", noFiles).kind, "invalid");
  assert.strictEqual(mod.classifyTargetInput("impl Foo:bar", noFiles).kind, "invalid");
});

test("Loop 2 unit: hasSameFileAndLabelCollision skips omitted/empty labels and flags genuine same-file collisions", () => {
  assert.strictEqual(
    mod.hasSameFileAndLabelCollision([
      { file: "src/two.ts", line: 2, character: 2 },
      { file: "src/two.ts", line: 5, character: 2 },
    ]),
    false,
    "omitted labels must not falsely collide",
  );
  assert.strictEqual(
    mod.hasSameFileAndLabelCollision([
      { file: "src/two.ts", line: 2, character: 2, label: "" },
      { file: "src/two.ts", line: 5, character: 2, label: "" },
    ]),
    false,
    "empty labels must not falsely collide",
  );
  assert.strictEqual(
    mod.hasSameFileAndLabelCollision([
      { file: "src/two.ts", line: 2, character: 2, label: "Alpha.run" },
      { file: "src/two.ts", line: 5, character: 2, label: "Beta.run" },
    ]),
    false,
  );
  assert.strictEqual(
    mod.hasSameFileAndLabelCollision([
      { file: "src/a.ts", line: 2, character: 2, label: "Dup" },
      { file: "src/b.ts", line: 2, character: 2, label: "Dup" },
    ]),
    false,
  );
  assert.strictEqual(
    mod.hasSameFileAndLabelCollision([
      { file: "src/same.ts", line: 1, character: 0, label: "WidgetSpec" },
      { file: "src/same.ts", line: 2, character: 0, label: "WidgetSpec" },
    ]),
    true,
  );
});

test("Loop 2 unit: canMergeRustCfgTargets merges differing generic-bound #[cfg] impl arms and rejects non-cfg duplicates", () => {
  const cfgLines = [
    "pub struct CfgBound<T>(pub T);",
    "#[cfg(unix)]",
    "impl<T: Clone> CfgBound<T> {",
    '    pub fn kind(&self) -> &\'static str { "unix" }',
    "}",
    "#[cfg(not(unix))]",
    "impl<T> CfgBound<T> {",
    '    pub fn kind(&self) -> &\'static str { "other" }',
    "}",
  ];
  const makeImplTarget = (symbol, defLine, endLine) => ({
    target: {
      symbol,
      kind: "impl",
      cursor: { uri: "file:///ws/src/cfg_bound.rs", line: defLine - 1, character: 0 },
      defLine,
      rangeStartLine: defLine,
      rangeEndLine: endLine,
      isCallable: false,
    },
  });
  assert.strictEqual(
    mod.canMergeRustCfgTargets(cfgLines, [
      makeImplTarget("impl<T: Clone> CfgBound<T>", 3, 5),
      makeImplTarget("impl<T> CfgBound<T>", 7, 9),
    ]),
    true,
  );

  const dupLines = [
    "pub struct Multi;",
    "impl Multi { pub fn a(&self) -> u32 { 1 } }",
    "impl Multi { pub fn b(&self) -> u32 { 2 } }",
  ];
  assert.strictEqual(
    mod.canMergeRustCfgTargets(dupLines, [
      makeImplTarget("impl Multi", 2, 2),
      makeImplTarget("impl Multi", 3, 3),
    ]),
    false,
  );
});

test("Loop 2 unit: extractGoTypeCandidates populates kindByKey and findDocumentSymbolTypeKind resolves LSP kinds", () => {
  const kindByKey = new Map();
  const cursors = mod.extractGoTypeCandidates(
    [
      {
        name: "pkga.Options",
        kind: 23,
        containerName: "pkga",
        location: { uri: "file:///ws/pkga/opts.go", range: { start: { line: 2, character: 5 } } },
      },
      {
        name: "pkgb.Options",
        kind: 11,
        containerName: "pkgb",
        location: { uri: "file:///ws/pkgb/opts.go", range: { start: { line: 2, character: 5 } } },
      },
    ],
    "Options",
    undefined,
    () => undefined,
    false,
    kindByKey,
  );
  assert.strictEqual(cursors.length, 2);
  assert.strictEqual(kindByKey.get(mod.canonicalCursorKey(cursors[0])), "struct");
  assert.strictEqual(kindByKey.get(mod.canonicalCursorKey(cursors[1])), "interface");

  assert.strictEqual(mod.lspTypeKindToOutlineKind(11, "rust"), "trait");
  assert.strictEqual(mod.lspTypeKindToOutlineKind(11, "typescript"), "interface");
  assert.strictEqual(mod.lspTypeKindToOutlineKind(5, "python"), "class");

  const symTree = [
    {
      name: "Config",
      kind: 11,
      range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } },
      selectionRange: { start: { line: 0, character: 17 }, end: { line: 0, character: 23 } },
      children: [],
    },
  ];
  assert.strictEqual(
    mod.findDocumentSymbolTypeKind(symTree, { uri: "file:///ws/a.ts", line: 0, character: 17 }, "Config", "typescript"),
    "interface",
  );
});

test("Loop 2 unit: applyBodyBudget reserves footer bytes on truncated normal/centered/variants paths without shrinking exact-fit results", () => {
  const shortBody = "export function tiny() {\n  return 1;\n}";
  const shortRes = {
    symbol: "tiny",
    kind: "function",
    file: "/ws/src/tiny.ts",
    languageId: "typescript",
    startLine: 1,
    endLine: 3,
    defLine: 1,
    totalSymbolLines: 3,
    truncated: false,
    body: shortBody,
  };
  const exactBytes = Buffer.byteLength(mod.formatBodyText(shortRes, "/ws"), "utf8");
  const exactTokens = Math.ceil(exactBytes / 4);
  const exactFit = mod.applyBodyBudget(shortRes, exactTokens, { headerPath: "src/tiny.ts" });
  assert.strictEqual(exactFit.truncated, false, "exact-fit untruncated body must not lose budget to footer reserve");

  const variantBody = Array.from({ length: 60 }, (_, i) => `    let x_${i} = ${i} + 12345; // padding`).join("\n");
  const variantsRes = {
    symbol: "impl Cfg",
    kind: "impl",
    file: "/ws/src/cfg.rs",
    languageId: "rust",
    startLine: 2,
    endLine: 61,
    defLine: 2,
    totalSymbolLines: 120,
    truncated: false,
    body: variantBody,
    variants: [
      { cfg: "#[cfg(unix)]", startLine: 2, endLine: 61, defLine: 2, totalSymbolLines: 60, truncated: false, body: variantBody },
      { cfg: "#[cfg(not(unix))]", startLine: 70, endLine: 129, defLine: 70, totalSymbolLines: 60, truncated: false, body: variantBody },
    ],
  };
  for (const rawMode of [false, true]) {
    const capped = mod.applyBodyBudget(variantsRes, 400, { headerPath: "src/cfg.rs", raw: rawMode });
    const renderedBytes = Buffer.byteLength(mod.formatBodyText(capped, "/ws", { raw: rawMode }), "utf8");
    assert.ok(
      renderedBytes <= 1600,
      `variants raw=${rawMode} exceeded budget*4 (1600 B): got ${renderedBytes} B`,
    );
  }
});

test("Loop 2 unit: conditional c80d stop honors ifVersionNot and expectedPid without shutting down current daemon", async () => {
  await withIsolatedWorkspace("cond-stop", async (sb) => {
    writeFiles(sb.ws, {
      "tsconfig.json": '{"compilerOptions":{"strict":true}}\n',
      "src/a.ts": "export const a = 1;\n",
    });
    const prevRt = process.env.C80_RUNTIME_DIR;
    try {
      process.env.C80_RUNTIME_DIR = sb.runtimeDir;
      const warm = await runC80(["warm", "--root", sb.ws, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assert.strictEqual(warm.status, 0, warm.stdout + warm.stderr);
      const st = await sb.snapshotDaemon();
      const pid = st.json.result.pid;
      assert.ok(Number.isInteger(pid) && pid > 1);

      const sameVer = await mod.requestOnce(sb.ws, "stop", { ifVersionNot: mod.C80_VERSION }, 5000);
      assert.strictEqual(sameVer.stopped, false);
      assert.strictEqual(sameVer.reason, "version-matches");

      const wrongPid = await mod.requestOnce(sb.ws, "stop", { ifVersionNot: "0.0.1", expectedPid: pid + 999_999 }, 5000);
      assert.strictEqual(wrongPid.stopped, false);
      assert.strictEqual(wrongPid.reason, "pid-mismatch");

      await new Promise((r) => setTimeout(r, 80));
      const pingStillAlive = await mod.requestOnce(sb.ws, "ping", undefined, 5000);
      assert.strictEqual(pingStillAlive.pong, true);
      assert.strictEqual(pingStillAlive.pid, pid);
    } finally {
      if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
      else process.env.C80_RUNTIME_DIR = prevRt;
    }
  });
});

// ===========================================================================
// 9. Loop 3 white-box unit tests (P1b-F1 & P1b-F3 helpers)
// ===========================================================================

test("Loop 3 unit (P1b-F1): lspTypeKindToOutlineKind maps LSP Class (5) to 'type' for Go and 'class' otherwise", () => {
  assert.strictEqual(mod.lspTypeKindToOutlineKind(5, "go"), "type");
  assert.strictEqual(mod.lspTypeKindToOutlineKind(5, "typescript"), "class");
  assert.strictEqual(mod.lspTypeKindToOutlineKind(5, "python"), "class");
  assert.strictEqual(mod.lspTypeKindToOutlineKind(5, "csharp"), "class");
  assert.strictEqual(mod.lspTypeKindToOutlineKind(5), "class");

  const kindByKey = new Map();
  const cursors = mod.extractGoTypeCandidates(
    [
      {
        name: "p3.Foo",
        kind: 5,
        containerName: "p3",
        location: { uri: "file:///ws/p3/c.go", range: { start: { line: 2, character: 5 } } },
      },
      {
        name: "p4.Foo",
        kind: 5,
        containerName: "p4",
        location: { uri: "file:///ws/p4/d.go", range: { start: { line: 2, character: 5 } } },
      },
    ],
    "Foo",
    undefined,
    () => undefined,
    false,
    kindByKey,
  );
  assert.strictEqual(cursors.length, 2);
  assert.strictEqual(kindByKey.get(mod.canonicalCursorKey(cursors[0])), "type");
  assert.strictEqual(kindByKey.get(mod.canonicalCursorKey(cursors[1])), "type");
});

test("Loop 3 unit (P1b-F3): normalizeRustTypeExpr and extractRustImplDiskHeader handle comment-adjacent impl headers", () => {
  assert.strictEqual(mod.normalizeRustTypeExpr("impl <T: Clone> G1<T>"), "impl<T: Clone> G1<T>");
  assert.strictEqual(mod.normalizeRustTypeExpr("unsafe impl <T> Send for Foo<T>"), "unsafe impl<T> Send for Foo<T>");
  assert.strictEqual(mod.normalizeRustTypeExpr("default impl <T> Trait for Bar<T>"), "default impl<T> Trait for Bar<T>");
  assert.strictEqual(mod.normalizeRustTypeExpr("inner::impl <T> Foo<T>"), "inner::impl<T> Foo<T>");
  assert.strictEqual(mod.normalizeRustTypeExpr("my_impl <T>"), "my_impl<T>");
  assert.strictEqual(mod.normalizeRustTypeExpr("Trait for <T as Tr>::Assoc"), "Trait for <T as Tr>::Assoc");
  assert.strictEqual(mod.normalizeRustTypeExpr("&'a <T as Tr>::Assoc"), "&'a <T as Tr>::Assoc");
  assert.strictEqual(mod.normalizeRustTypeExpr("impl Iterator<Item = u8>"), "impl Iterator<Item = u8>");

  assert.strictEqual(
    mod.extractRustImplDiskHeader(["impl/*block*/C1 {", "    pub fn a(&self) -> i32 { 1 }", "}"], 0, 0, 2),
    "impl C1",
  );
  assert.strictEqual(
    mod.extractRustImplDiskHeader(["impl//line", "C2 {", "    pub fn b(&self) -> i32 { 2 }", "}"], 0, 0, 3),
    "impl C2",
  );
  assert.strictEqual(
    mod.extractRustImplDiskHeader(["impl/*block*/<T: Clone> G1<T> {", "    pub fn g(&self) -> i32 { 3 }", "}"], 0, 0, 2),
    "impl<T: Clone> G1<T>",
  );
  assert.strictEqual(
    mod.extractRustImplDiskHeader(["unsafe/*c*/impl/*c*/<T> Send for Foo<T> {", "}"], 0, 0, 1),
    "unsafe impl<T> Send for Foo<T>",
  );
  assert.strictEqual(
    mod.extractRustImplDiskHeader(["default/*c*/impl/*c*/<T> Trait for Bar<T> where T: Send {", "}"], 0, 0, 1),
    "default impl<T> Trait for Bar<T>",
  );
});
