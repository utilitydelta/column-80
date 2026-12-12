"use strict";

/**
 * Phase 1 Loop 2 Adversarial Review (`session-v91` — `P1b-F1` through `P1b-F9`).
 *
 * Every test here asserts a genuine contract/invariant defect empirically
 * reproduced end-to-end against `dist/c80.cjs` after Loop 2 fixes for F1-F11.
 * Every test runs in an isolated workspace + `C80_RUNTIME_DIR` and stops `c80d`
 * cleanly in `finally` with zero orphan daemon/LSP processes.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const REPO_TS_PKG = path.join(REPO_ROOT, "node_modules", "typescript");

function hasBinary(bin) {
  const dirs = [
    path.join(REPO_ROOT, "node_modules", ".bin"),
    ...(process.env.PATH || "").split(path.delimiter),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    if (fs.existsSync(candidate)) {
      return true;
    }
  }
  return false;
}

function probeHostRoslyn() {
  if (process.env.C80_ROSLYN_BIN && fs.existsSync(process.env.C80_ROSLYN_BIN)) {
    return { C80_ROSLYN_BIN: process.env.C80_ROSLYN_BIN };
  }
  if (process.env.C80_ROSLYN_DLL && fs.existsSync(process.env.C80_ROSLYN_DLL)) {
    return { C80_ROSLYN_DLL: process.env.C80_ROSLYN_DLL };
  }
  for (const dir of [
    path.join(os.homedir(), ".dotnet", "tools"),
    ...(process.env.PATH || "").split(path.delimiter),
  ]) {
    if (!dir) continue;
    const bin = path.join(dir, "roslyn-language-server");
    if (fs.existsSync(bin)) return { C80_ROSLYN_BIN: bin };
  }
  const extParents = [
    ...[".vscode", ".vscode-server", ".cursor", ".antigravity"].map((d) =>
      path.join(os.homedir(), d, "extensions"),
    ),
    path.join(REPO_ROOT, ".vscode-test", "extensions"),
  ];
  for (const parent of extParents) {
    let entries;
    try {
      entries = fs.readdirSync(parent);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("ms-dotnettools.csharp-")) continue;
      const roslynDir = path.join(parent, entry, ".roslyn");
      const bin = path.join(roslynDir, "Microsoft.CodeAnalysis.LanguageServer");
      if (fs.existsSync(bin)) return { C80_ROSLYN_BIN: bin };
      const dll = path.join(roslynDir, "Microsoft.CodeAnalysis.LanguageServer.dll");
      if (fs.existsSync(dll)) return { C80_ROSLYN_DLL: dll };
    }
  }
  return null;
}

function detectDotnetTfm() {
  const res = spawnSync("dotnet", ["--list-sdks"], { encoding: "utf8", timeout: 15_000 });
  if (res.status !== 0 || !res.stdout) return "net8.0";
  const majors = [...res.stdout.matchAll(/^\s*(\d+)\.\d+/gm)].map((m) => Number(m[1]));
  return `net${Math.max(8, ...majors)}.0`;
}

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");
const HAS_GO = hasBinary("gopls") && hasBinary("go");
const HAS_PYTHON = hasBinary("pyright-langserver");
const HAS_DOTNET = hasBinary("dotnet");
const HOST_ROSLYN = probeHostRoslyn();

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function linkTypescript(ws) {
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(REPO_TS_PKG, path.join(ws, "node_modules", "typescript"), "dir");
}

async function withSandbox(prefix, fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `c80-p1b-${prefix}-`));
  const ws = path.join(base, "ws");
  const rt = path.join(base, "rt");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(rt, { recursive: true });

  const sb = {
    base,
    ws,
    rt,
    envExtra: {},
    run(args, opts = {}) {
      const res = spawnSync(process.execPath, [C80_BIN, ...args], {
        cwd: opts.cwd ?? ws,
        env: {
          ...process.env,
          C80_RUNTIME_DIR: rt,
          C80_AGENT_ID: `v91-p1b-${prefix}`,
          ...sb.envExtra,
          ...(opts.env ?? {}),
        },
        encoding: "utf8",
        timeout: opts.timeoutMs ?? 90_000,
      });
      let json;
      try {
        json = JSON.parse(res.stdout);
      } catch {
        json = undefined;
      }
      return {
        status: res.status,
        stdout: res.stdout || "",
        stderr: res.stderr || "",
        bytes: Buffer.byteLength(res.stdout || "", "utf8"),
        json,
      };
    },
  };

  try {
    return await fn(sb);
  } finally {
    try {
      sb.run(["stop", "--root", ws], { timeoutMs: 15_000 });
    } catch {
      // ignore stop errors in cleanup
    }
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      // ignore fs cleanup errors
    }
  }
}

// ===========================================================================
// P1b-F1 [CRITICAL] (F1 regression — goal.md:49):
// Same-line top-level + member collision silently guessed by selectExactBareCandidates,
// and same-line distinct kinds silently collapsed by dedupeAndRankFindCandidates.
// ===========================================================================
test("P1b-F1 [CRITICAL]: same-line top-level fn + class method must refuse ambiguous-symbol, and same-line distinct kinds must not be collapsed", async () => {
  await withSandbox("f1", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "commonjs" },
      }),
      "src/same_line.ts": [
        "export function run() { return 1; } export class A { run() { return 2; } }",
        "export interface MergedItem { x: number; } export const MergedItem = { x: 1 };",
      ].join("\n") + "\n",
    });

    // 1. Bare `body run` MUST refuse ambiguous-symbol (both `run` and `A.run` exist on line 1).
    const bodyRun = sb.run(["body", "run", "--json"]);
    assert.equal(
      bodyRun.status,
      2,
      `P1b-F1: bare 'body run' silently guessed instead of refusing ambiguous-symbol: ${bodyRun.stdout}`,
    );
    assert.equal(bodyRun.json?.error?.code, "ambiguous-symbol");
    const cands = bodyRun.json?.error?.details?.candidates ?? [];
    assert.ok(
      cands.length >= 2,
      `P1b-F1: expected >=2 candidates for same-line run + A.run, got: ${JSON.stringify(cands)}`,
    );

    // 2. `c80 find MergedItem` MUST surface BOTH `interface MergedItem` and `const MergedItem` on line 2.
    const findMerged = sb.run(["find", "MergedItem", "--json"]);
    assert.equal(findMerged.status, 0, findMerged.stdout);
    const kinds = (findMerged.json?.result?.matches ?? []).map((m) => m.kind).sort();
    assert.ok(
      kinds.length >= 2 && kinds.includes("interface"),
      `P1b-F1: same-line interface + const MergedItem collapsed to 1 match: ${JSON.stringify(findMerged.json?.result?.matches)}`,
    );
  });
});

// ===========================================================================
// P1b-F2 [CRITICAL] (F8 bypass — goal.md:49):
// When LSP workspace/symbol caps a common leaf (e.g. >128 `new` methods) and
// splits duplicate `Dup::new` across 2 files (one inside cap, one dropped),
// queryWorkspaceSymbolsFor skips container fallback when direct.length > 0,
// hiding the second Dup::new and causing bare `body Dup::new` to silently guess!
// ===========================================================================
test("P1b-F2 [CRITICAL]: qualified find/body Dup::new must not hide duplicate container dropped past LSP 128-result cap", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo not installed");
    return;
  }

  await withSandbox("f2", async (sb) => {
    const files = {
      "Cargo.toml": '[package]\nname = "p1b_f2"\nversion = "0.1.0"\nedition = "2021"\n',
    };
    const modDecls = [];
    for (let i = 0; i < 150; i++) {
      const m = `m${String(i).padStart(3, "0")}`;
      const ty = `M${String(i).padStart(3, "0")}`;
      modDecls.push(`pub mod ${m};`);
      files[`src/${m}.rs`] = `pub struct ${ty};\nimpl ${ty} { pub fn new() -> Self { ${ty} } }\n`;
    }
    files["src/lib.rs"] = modDecls.join("\n") + "\n";
    writeFiles(sb.ws, files);

    // Discover deterministically which module falls inside the 128-cap and which falls outside it.
    const probe = sb.run(["find", "new", "--max-results", "200", "--budget", "0", "--json"]);
    assert.equal(probe.status, 0, probe.stdout);
    const keptSet = new Set((probe.json?.result?.matches ?? []).map((m) => m.qualifiedName));
    let keptIdx = -1;
    let droppedIdx = -1;
    for (let i = 0; i < 150; i++) {
      const qn = `M${String(i).padStart(3, "0")}::new`;
      if (keptSet.has(qn) && keptIdx < 0) keptIdx = i;
      if (!keptSet.has(qn) && droppedIdx < 0) droppedIdx = i;
    }
    assert.ok(keptIdx >= 0 && droppedIdx >= 0, `expected 128-cap split across 150 modules (kept=${keptIdx}, dropped=${droppedIdx})`);

    const keptMod = `m${String(keptIdx).padStart(3, "0")}`;
    const droppedMod = `m${String(droppedIdx).padStart(3, "0")}`;
    writeFiles(sb.ws, {
      [`src/${keptMod}.rs`]: "pub struct Dup;\nimpl Dup { pub fn new() -> Self { Dup } }\n",
      [`src/${droppedMod}.rs`]: "pub struct Dup;\nimpl Dup { pub fn new() -> Self { Dup } }\n",
    });

    // 1. `c80 find Dup::new` MUST report BOTH `src/<keptMod>.rs::Dup::new` and `src/<droppedMod>.rs::Dup::new`.
    const found = sb.run(["find", "Dup::new", "--json"]);
    assert.equal(found.status, 0, found.stdout);
    const targets = (found.json?.result?.matches ?? []).map((m) => m.target);
    assert.equal(
      targets.length,
      2,
      `P1b-F2: c80 find Dup::new hid the second Dup::new outside the 128 cap: ${JSON.stringify(targets)}`,
    );

    // 2. `c80 body Dup::new` MUST refuse ambiguous-symbol (never silently guess one file!).
    const bodyDup = sb.run(["body", "Dup::new", "--json"]);
    assert.equal(
      bodyDup.status,
      2,
      `P1b-F2: c80 body Dup::new silently guessed instead of refusing ambiguous-symbol: ${bodyDup.stdout}`,
    );
    assert.equal(bodyDup.json?.error?.code, "ambiguous-symbol");
  });
});

// ===========================================================================
// P1b-F3 [HIGH] (F2 regression — goal.md:137 & stats attribution):
// Mixed batch where leading failed queries exhaust `--budget` (including default
// `--budget 2000`!) omits trailing ok query and falsely exits 2 ("all N find
// queries failed"); and `c80 stats` records `truncated: false` on query-omitted
// `find` batches when kept queries are individually untruncated.
// ===========================================================================
test("P1b-F3 [HIGH]: mixed batch find with leading misses must still exit 0 when a trailing query resolves, and stats must record batch omission as truncated", async () => {
  await withSandbox("f3", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "commonjs" },
      }),
      "src/app.ts": [
        "export function alphaUniqueOne(): number { return 1; }",
        "export function betaUniqueTwo(): number { return 2; }",
        "export function gammaUniqueThree(): number { return 3; }",
      ].join("\n") + "\n",
    });

    // 1. Default `--budget 2000`: 110 missing queries followed by 1 resolving query MUST exit 0 (goal.md:137).
    const missing110 = Array.from({ length: 110 }, (_, i) => `NoSuchSymbolName_${String(i).padStart(3, "0")}`);
    const defaultMixed = sb.run(["find", ...missing110, "alphaUniqueOne", "--json"]);
    assert.equal(
      defaultMixed.status,
      0,
      `P1b-F3: mixed batch at default --budget 2000 falsely exited ${defaultMixed.status}: err=${defaultMixed.json?.error?.message}`,
    );
    assert.equal(defaultMixed.json?.ok, true);

    // 2. Tight explicit budget: [MissingSymbolOnly, alphaUniqueOne] at --budget 20 MUST also exit 0.
    const tightMixed = sb.run(["find", "MissingSymbolOnly", "alphaUniqueOne", "--budget", "20", "--json"]);
    assert.equal(
      tightMixed.status,
      0,
      `P1b-F3: mixed batch at --budget 20 falsely exited ${tightMixed.status}: err=${tightMixed.json?.error?.message}`,
    );
    assert.equal(tightMixed.json?.ok, true);

    // 3. `c80 stats` MUST record `truncated: true` when a batch omits trailing queries even if kept queries have 1/1 matches.
    sb.run(["stats", "--reset", "--json"]);
    const omittedBatch = sb.run(["find", "alphaUniqueOne", "betaUniqueTwo", "gammaUniqueThree", "--budget", "55", "--json"]);
    assert.equal(omittedBatch.status, 0, omittedBatch.stdout);
    assert.equal(omittedBatch.json?.result?.truncated, true, `expected batch truncation: ${omittedBatch.stdout}`);
    assert.ok((omittedBatch.json?.result?.omittedCount ?? 0) > 0, `expected omittedCount > 0: ${omittedBatch.stdout}`);
    const stats = sb.run(["stats", "--recent", "5", "--json"]);
    assert.equal(stats.status, 0, stats.stdout);
    const recent = stats.json?.result?.recent?.[0];
    assert.equal(
      recent?.truncated,
      true,
      `P1b-F3: c80 stats recorded truncated=${recent?.truncated} for batch with omittedCount=${omittedBatch.json?.result?.omittedCount}`,
    );
  });
});

// ===========================================================================
// P1b-F4 [HIGH] (F5 bypass):
// findEnclosingPythonClass does not track triple-quoted strings/docstrings,
// so column-0 docstring content (`class FakeDocClass:`, `def fake_doc_fn():`,
// or multi-line SQL literals) hijacks or strips the enclosing Python class.
// ===========================================================================
test("P1b-F4 [HIGH]: Python find must ignore triple-quoted docstrings and multi-line strings when computing enclosing class", async (t) => {
  if (!HAS_PYTHON) {
    t.skip("pyright-langserver not installed");
    return;
  }

  await withSandbox("f4", async (sb) => {
    writeFiles(sb.ws, {
      "pyproject.toml": '[project]\nname = "p1b_f4"\nversion = "0.1.0"\n',
      "svc.py": [
        "class RealService:",
        '    """Example:',
        "class FakeDocClass:",
        "    pass",
        '    """',
        "    def handle_request(self) -> int:",
        "        return 1",
        "",
        "class DefDocService:",
        '    """Example:',
        "def fake_doc_fn():",
        "    pass",
        '    """',
        "    def compute_value(self) -> int:",
        "        return 2",
        "",
        "class OuterBox:",
        "    class InnerBox:",
        '        SQL = """',
        "SELECT 1",
        '"""',
        "        def run_query(self) -> int:",
        "            return 3",
      ].join("\n") + "\n",
    });

    const m1 = sb.run(["find", "handle_request", "--json"]);
    assert.equal(m1.status, 0, m1.stdout);
    assert.equal(
      m1.json?.result?.matches?.[0]?.qualifiedName,
      "RealService.handle_request",
      `P1b-F4: docstring 'class FakeDocClass:' hijacked container: ${JSON.stringify(m1.json?.result?.matches)}`,
    );

    const m2 = sb.run(["find", "DefDocService.compute_value", "--json"]);
    assert.equal(
      m2.status,
      0,
      `P1b-F4: docstring 'def fake_doc_fn():' stripped DefDocService container: ${m2.stdout}`,
    );

    const m3 = sb.run(["find", "run_query", "--json"]);
    assert.equal(m3.status, 0, m3.stdout);
    assert.equal(
      m3.json?.result?.matches?.[0]?.qualifiedName,
      "OuterBox.InnerBox.run_query",
      `P1b-F4: multi-line SQL triple-quoted string stripped OuterBox.InnerBox container: ${JSON.stringify(m3.json?.result?.matches)}`,
    );
  });
});

// ===========================================================================
// P1b-F5 [MEDIUM-HIGH] (F3 bypass):
// findEnclosingRustContainer breaks on semicolons inside Rust array types
// `[T; N]` in `impl` headers / `where` clauses, causing split-file
// `c80 find FixedBuf::byte_len` to return not-found and bare `find byte_len`
// to lose the `FixedBuf::` container and `method` kind.
// ===========================================================================
test("P1b-F5 [MEDIUM-HIGH]: Rust findEnclosingRustContainer must ignore semicolons inside array types [T; N] in impl/where headers", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo not installed");
    return;
  }

  await withSandbox("f5", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "p1b_f5"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub mod types;\npub mod methods;\n",
      "src/types.rs": "pub struct FixedBuf<const N: usize>(pub [u8; N]);\n",
      "src/methods.rs": [
        "use crate::types::FixedBuf;",
        "impl<const N: usize> FixedBuf<N>",
        "where",
        "    [u8; N]: Copy,",
        "{",
        "    pub fn byte_len(&self) -> usize { N }",
        "}",
      ].join("\n") + "\n",
    });

    const bare = sb.run(["find", "byte_len", "--json"]);
    assert.equal(bare.status, 0, bare.stdout);
    assert.equal(
      bare.json?.result?.matches?.[0]?.qualifiedName,
      "FixedBuf::byte_len",
      `P1b-F5: [u8; N] semicolon truncated impl header: ${JSON.stringify(bare.json?.result?.matches)}`,
    );

    const qual = sb.run(["find", "FixedBuf::byte_len", "--json"]);
    assert.equal(
      qual.status,
      0,
      `P1b-F5: split-file 'c80 find FixedBuf::byte_len' returned not-found due to [u8; N] semicolon: ${qual.stdout}`,
    );
  });
});

// ===========================================================================
// P1b-F6 [MEDIUM-HIGH] (F9 bypasses):
// adjustDeclarationLine0 corrupts TypeScript generator methods (`*streamItems()`),
// generic decorators (`@Inject<string>(...)`), and chained multi-line decorators
// (`@factory(\n  "a"\n).wrap(\n  "b"\n)`).
// ===========================================================================
test("P1b-F6 [MEDIUM-HIGH]: adjustDeclarationLine0 must not skip TS *generator() methods or stop inside generic/chained decorators", async () => {
  await withSandbox("f6", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "commonjs", experimentalDecorators: true },
      }),
      "src/dec.ts": [
        "export class StreamBox {",                          // L1
        "  /** Yields items */",                             // L2
        "  *streamItems() {",                                // L3
        "    yield 1;",                                      // L4
        "    yield 2;",                                      // L5
        "  }",                                               // L6
        "}",                                                 // L7
        "function Inject<T>(_k: string) { return (_t: any) => {}; }", // L8
        "@Inject<string>(",                                  // L9
        '  "cfg"',                                           // L10
        ")",                                                 // L11
        "export class GenericDecoratedSvc {}",               // L12
        "function factory(_x: string) { return { wrap(_y: string) { return (_t: any) => {}; } }; }", // L13
        "@factory(",                                         // L14
        '  "a"',                                             // L15
        ").wrap(",                                           // L16
        '  "b"',                                             // L17
        ")",                                                 // L18
        "export class ChainedDecoratedSvc {}",               // L19
      ].join("\n") + "\n",
    });

    // 1. Generator method `*streamItems()` must stay on line 3 with `*streamItems()` signature (not line 4 `yield 1;`).
    const gen = sb.run(["find", "streamItems", "--json"]);
    assert.equal(gen.status, 0, gen.stdout);
    const genMatch = gen.json?.result?.matches?.[0];
    assert.equal(
      genMatch?.line,
      3,
      `P1b-F6: TS generator *streamItems() skipped to body line ${genMatch?.line} (sig=${genMatch?.signature})`,
    );

    // 2. Generic decorator `@Inject<string>(...)` must advance to class line 12.
    const gdec = sb.run(["find", "GenericDecoratedSvc", "--json"]);
    assert.equal(gdec.status, 0, gdec.stdout);
    const gdecMatch = gdec.json?.result?.matches?.[0];
    assert.equal(
      gdecMatch?.line,
      12,
      `P1b-F6: TS generic decorator stopped at line ${gdecMatch?.line} instead of 12 (sig=${gdecMatch?.signature})`,
    );

    // 3. Chained multi-line decorator `@factory(...).wrap(...)` must advance to class line 19.
    const cdec = sb.run(["find", "ChainedDecoratedSvc", "--json"]);
    assert.equal(cdec.status, 0, cdec.stdout);
    const cdecMatch = cdec.json?.result?.matches?.[0];
    assert.equal(
      cdecMatch?.line,
      19,
      `P1b-F6: TS chained decorator stopped at line ${cdecMatch?.line} instead of 19 (sig=${cdecMatch?.signature})`,
    );
  });
});

// ===========================================================================
// P1b-F7 [MEDIUM] (F7 / generic query):
// 1. Ambiguous C# overload refusal (`Codec.Decode(int)` across 2 files where
//    FileA also has `Decode(string)`) emits `FileA.cs::Codec.Decode` (dropping
//    `(int)`), so pasting the suggested candidate back fails with ambiguous-symbol!
// 2. Generic-parameterized `c80 find Codec.ParseGen<T>` returns not-found.
// ===========================================================================
test("P1b-F7 [MEDIUM]: C# ambiguous overload candidate labels must remain copy-pasteable with overload params, and find must match generic <T> queries", async (t) => {
  if (!HAS_DOTNET || !HOST_ROSLYN) {
    t.skip("dotnet SDK or Roslyn language server not installed on host");
    return;
  }

  await withSandbox("f7", async (sb) => {
    sb.envExtra = HOST_ROSLYN;
    const tfm = detectDotnetTfm();
    writeFiles(sb.ws, {
      "P1bF7.csproj": `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>${tfm}</TargetFramework>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n`,
      "FileA.cs": [
        "namespace NsA;",
        "public class Codec {",
        "  public int Decode(int x) => x + 1;",
        "  public int Decode(string s) => s.Length;",
        "  public T ParseGen<T>(int x) where T : new() => new T();",
        "}",
      ].join("\n") + "\n",
      "FileB.cs": [
        "namespace NsB;",
        "public class Codec {",
        "  public int Decode(int x) => x + 10;",
        "}",
      ].join("\n") + "\n",
    });

    // 1. Ambiguous overload across 2 files: every emitted candidate label MUST resolve unambiguously when pasted back.
    const amb = sb.run(["body", "Codec.Decode(int)", "--json"]);
    assert.equal(amb.status, 2, amb.stdout);
    assert.equal(amb.json?.error?.code, "ambiguous-symbol");
    const cands = amb.json?.error?.details?.candidates ?? [];
    assert.equal(cands.length, 2, `expected 2 ambiguous overload candidates: ${JSON.stringify(cands)}`);
    const fileACand = cands.find((c) => c.file === "FileA.cs");
    assert.ok(fileACand && fileACand.label, `missing FileA.cs candidate: ${JSON.stringify(cands)}`);
    const pasteBack = sb.run(["body", fileACand.label, "--json"]);
    assert.equal(
      pasteBack.status,
      0,
      `P1b-F7: candidate label '${fileACand.label}' is not copy-pasteable (failed with ${pasteBack.json?.error?.code}: ${pasteBack.json?.error?.message})`,
    );

    // 2. Generic-annotated query `c80 find Codec.ParseGen<T>` MUST match `Codec.ParseGen`.
    const genFind = sb.run(["find", "Codec.ParseGen<T>", "--json"]);
    assert.equal(
      genFind.status,
      0,
      `P1b-F7: c80 find Codec.ParseGen<T> returned ${genFind.status}: ${genFind.stdout}`,
    );
  });
});

// ===========================================================================
// P1b-F8 [LOW-MEDIUM] (F11 edge cases):
// Out-of-workspace absolute paths (`--file /`, `--file /src`) must NOT match
// workspace files, and relative paths containing `..` (`a/src/../src/probe.ts`)
// must normalize cleanly.
// ===========================================================================
test("P1b-F8 [LOW-MEDIUM]: --file must reject out-of-workspace absolute paths (/ and /src) and normalize relative '..' segments", async () => {
  await withSandbox("f8", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "commonjs" },
      }),
      "a/src/probe.ts": "export function targetNeedle(): number { return 7; }\n",
    });

    // 1. `--file /` is outside the workspace and MUST NOT match every workspace file.
    const rootSlash = sb.run(["find", "targetNeedle", "--file", "/", "--json"]);
    assert.equal(
      rootSlash.status,
      2,
      `P1b-F8: '--file /' matched workspace files instead of returning not-found: ${rootSlash.stdout}`,
    );

    // 2. `--file /src` is an absolute path outside the workspace and MUST NOT match `a/src/probe.ts`.
    const absOutside = sb.run(["find", "targetNeedle", "--file", "/src", "--json"]);
    assert.equal(
      absOutside.status,
      2,
      `P1b-F8: out-of-workspace '--file /src' matched 'a/src/probe.ts': ${absOutside.stdout}`,
    );

    // 3. Relative path with `..` (`a/src/../src/probe.ts`) inside workspace MUST match `a/src/probe.ts`.
    const dotDot = sb.run(["find", "targetNeedle", "--file", "a/src/../src/probe.ts", "--json"]);
    assert.equal(
      dotDot.status,
      0,
      `P1b-F8: '--file a/src/../src/probe.ts' failed to normalize '..': ${dotDot.stdout}`,
    );
  });
});

// ===========================================================================
// P1b-F9 [LOW-MEDIUM] (Workspace discovery / vendor/ hygiene):
// `SKIP_DIRS` in `src/cli/projectPool.ts` omits `"vendor"`, causing
// `discoverWorkspaceLanguages` to crawl into Go `vendor/` directories and try
// booting language extractors for vendored manifests (polluting `meta.warnings`).
// ===========================================================================
test("P1b-F9 [LOW-MEDIUM]: discoverWorkspaceLanguages must skip vendor/ manifests when running c80 find", async (t) => {
  if (!HAS_GO) {
    t.skip("gopls or go not installed");
    return;
  }

  await withSandbox("f9", async (sb) => {
    writeFiles(sb.ws, {
      "go.mod": "module example.com/p1bf9\n\ngo 1.22\n",
      "box.go": "package p1bf9\n\nfunc BoxValue() int { return 42 }\n",
      "vendor/dep/package.json": '{"name":"vendored-dep"}\n',
      "vendor/dep/index.js": "export function vendoredFn() { return 1; }\n",
    });

    const found = sb.run(["find", "BoxValue", "--json"]);
    assert.equal(found.status, 0, found.stdout);
    assert.deepEqual(
      found.json?.meta?.warnings ?? [],
      [],
      `P1b-F9: c80 find crawled into vendor/dep/package.json and polluted meta.warnings: ${JSON.stringify(found.json?.meta?.warnings)}`,
    );
  });
});
