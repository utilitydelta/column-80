"use strict";

/**
 * Phase 2 Loop 1 Adversarial Review (`session-v91` — Sections 2, 3A, 3B, 3C, 4
 * + Phase 1 carryover fixes `P1c-F2`, `P1c-F3`, `P1c-F4`).
 *
 * Every test runs in an isolated temp workspace + `C80_RUNTIME_DIR`, stops
 * `c80d` cleanly in `finally` with a Linux zombie-aware PID check, and leaves
 * zero orphan `c80d` / LSP child processes.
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
const HAS_DOTNET = hasBinary("dotnet");
const HOST_ROSLYN = probeHostRoslyn();

/** Linux zombie-aware PID liveness check. */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err && err.code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen >= 0) {
        const state = stat.slice(rparen + 2).trim()[0];
        if (state === "Z" || state === "X") {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  return true;
}

function readDaemonPids(runtimeDir) {
  const pids = [];
  let entries;
  try {
    entries = fs.readdirSync(runtimeDir, { withFileTypes: true });
  } catch {
    return pids;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.endsWith(".lock")) continue;
    try {
      const raw = fs.readFileSync(path.join(runtimeDir, e.name, "pid"), "utf8").trim();
      const pid = Number(raw);
      if (Number.isInteger(pid) && pid > 0) pids.push(pid);
    } catch {
      // ignore unreadable lock pid
    }
  }
  return pids;
}

function waitUntilDead(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return !isPidAlive(pid);
}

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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `c80-p2-adv-${prefix}-`));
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
          C80_AGENT_ID: `v91-p2-adv-${prefix}`,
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
    const pidsBefore = readDaemonPids(rt);
    try {
      sb.run(["stop", "--root", ws], { timeoutMs: 15_000 });
    } catch {
      // ignore stop errors
    }
    const allPids = new Set([...pidsBefore, ...readDaemonPids(rt)]);
    for (const pid of allPids) {
      if (!waitUntilDead(pid, 3000)) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // ignore
        }
        if (!waitUntilDead(pid, 2000)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      // ignore fs cleanup errors
    }
  }
}

// ===========================================================================
// P2-F1 [CRITICAL] (Section 3A & Shell-Safe Invariant — packCore.ts:1146,1156,1758-1778):
// `enforcePackShellByteCap` only drops `shapes`, `reach`, and `usages`, never
// capping `callers.entries`, `imports`, or `body` (and `packWithExtractor`
// measures UTF-16 chars without line-number overhead). A realistic 180L function
// + imports + callers under `--usages --budget 3000` (or UTF-8 body at default
// `--budget 2000`) drops ALL usages and STILL overflows `9,500 B` / `10,240 B`.
// ===========================================================================
test("P2-F1a [CRITICAL]: c80 pack --usages --with-imports --budget 3000 with 180L body + imports + callers stays <= 9,500 B and preserves usages", async () => {
  await withSandbox("pack-usages-cap", async (sb) => {
    linkTypescript(sb.ws);
    const imports = Array.from({ length: 28 }, (_, i) =>
      `import { helperMod${i} } from "./mods/mod_${String(i).padStart(2, "0")}";`,
    );
    const modFiles = {};
    for (let i = 0; i < 28; i++) {
      modFiles[`src/mods/mod_${String(i).padStart(2, "0")}.ts`] =
        `export function helperMod${i}(v: number): number { return v + ${i}; }\n`;
    }
    const shapeDefs = ["GiantShapeA", "GiantShapeB", "GiantShapeC"].map((name) => {
      const fields = Array.from({ length: 25 }, (_, i) => `  field_${name}_${i}: string;`).join("\n");
      return `export interface ${name} {\n${fields}\n}`;
    });
    const bodyLines = [
      ...imports,
      `import type { GiantShapeA, GiantShapeB, GiantShapeC } from "./shapes";`,
      "",
      "export function submitRequest(a: GiantShapeA, b: GiantShapeB, c: GiantShapeC): number {",
      "  let acc = 0;",
    ];
    for (let i = 0; i < 165; i++) {
      const m = i % 28;
      bodyLines.push(`  acc += helperMod${m}(a.field_GiantShapeA_${i % 25}.length + b.field_GiantShapeB_${i % 25}.length + c.field_GiantShapeC_${i % 25}.length + ${i});`);
    }
    bodyLines.push("  return acc;", "}");

    const callerLines = [
      `import { submitRequest } from "./core";`,
      `import type { GiantShapeA, GiantShapeB, GiantShapeC } from "./shapes";`,
      "",
    ];
    for (let i = 0; i < 14; i++) {
      callerLines.push(
        `export function callerEntry_${String(i).padStart(2, "0")}(a: GiantShapeA, b: GiantShapeB, c: GiantShapeC): number {`,
        `  const prefix_${i} = "call_site_context_for_caller_${String(i).padStart(2, "0")}_padding_text";`,
        `  return submitRequest(a, b, c) + prefix_${i}.length;`,
        `}`,
        "",
      );
    }

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs", strict: true } }),
      ...modFiles,
      "src/shapes.ts": shapeDefs.join("\n\n") + "\n",
      "src/core.ts": bodyLines.join("\n") + "\n",
      "src/callers.ts": callerLines.join("\n") + "\n",
    });

    const textRes = sb.run(["pack", "src/core.ts::submitRequest", "--usages", "--with-imports", "--budget", "3000"]);
    assert.equal(textRes.status, 0, textRes.stderr || textRes.stdout);
    assert.ok(
      textRes.bytes <= 9500,
      `P2-F1a: pack --usages --budget 3000 exceeded 9,500 B shell ceiling: got ${textRes.bytes} B`,
    );

    const jsonRes = sb.run([
      "pack",
      "src/core.ts::submitRequest",
      "--usages",
      "--with-imports",
      "--budget",
      "3000",
      "--json",
    ]);
    assert.equal(jsonRes.status, 0, jsonRes.stdout);
    const usages = jsonRes.json?.result?.callers?.usages ?? [];
    assert.ok(
      usages.length >= 1,
      `P2-F1a: pack --usages --budget 3000 starved usages to 0 (bytes=${textRes.bytes}, dropped=${JSON.stringify(jsonRes.json?.result?.budget?.dropped)})`,
    );
  });
});

test("P2-F1b [HIGH]: default c80 pack --usages (--budget 2000) with multi-byte UTF-8 body stays <= 9,500 B", async () => {
  await withSandbox("pack-utf8", async (sb) => {
    linkTypescript(sb.ws);
    const bodyLines = ["export function utf8Worker(input: string): number {", "  let n = input.length;"];
    const wideUtf8 = "─".repeat(45);
    for (let i = 0; i < 80; i++) {
      bodyLines.push(`  // ${wideUtf8} 処理_${i}`);
      bodyLines.push(`  n += ${i};`);
    }
    bodyLines.push("  return n;", "}");
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/utf8.ts": bodyLines.join("\n") + "\n",
      "src/use.ts": `import { utf8Worker } from "./utf8";\nexport const runIt = () => utf8Worker("ok");\n`,
    });

    const textRes = sb.run(["pack", "src/utf8.ts::utf8Worker", "--usages"]);
    assert.equal(textRes.status, 0, textRes.stderr || textRes.stdout);
    assert.ok(
      textRes.bytes <= 9500,
      `P2-F1b: default pack --usages with UTF-8 body exceeded 9,500 B shell ceiling: got ${textRes.bytes} B`,
    );
  });
});

// ===========================================================================
// P2-F2 [HIGH] (Shell-Safe Invariant & Section 4 — c80d.ts:2136-2142, commands/refs.ts:194-248):
// Batched `c80 refs` passes full `DEFAULT_REFS_BUDGET = 2000` independently to
// each target with zero shared batch budget or shell cap -> overflows 10,240 B.
// ===========================================================================
test("P2-F2 [HIGH]: batched default c80 refs stays <= 9,500 B (shared shell-safe budget across targets)", async () => {
  await withSandbox("refs-batch-cap", async (sb) => {
    linkTypescript(sb.ws);
    const makeUses = (sym, importFrom) => {
      const lines = [`import { ${sym} } from "${importFrom}";`, ""];
      for (let i = 0; i < 20; i++) {
        lines.push(
          `// padding comment line before usage ${i} for ${sym} ${"x".repeat(60)}`,
          `export function use_${sym}_${i}(arg: number): number { return ${sym}(arg + ${i}) + ${i}; }`,
          `// padding comment line after usage ${i} for ${sym} ${"y".repeat(60)}`,
          "",
        );
      }
      return lines.join("\n");
    };
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/defs.ts": [
        "export function alphaTarget(v: number): number { return v + 1; }",
        "export function betaTarget(v: number): number { return v + 2; }",
      ].join("\n") + "\n",
      "src/use_a.ts": makeUses("alphaTarget", "./defs"),
      "src/use_b.ts": makeUses("betaTarget", "./defs"),
    });

    const textRes = sb.run(["refs", "src/defs.ts::alphaTarget", "src/defs.ts::betaTarget"]);
    assert.equal(textRes.status, 0, textRes.stderr || textRes.stdout);
    assert.ok(
      textRes.bytes <= 9500,
      `P2-F2: batched default refs exceeded 9,500 B shell ceiling: got ${textRes.bytes} B`,
    );
  });
});

// ===========================================================================
// P2-F3 [HIGH] (Shell-Safe Invariant & Section 3C — bodyCore.ts:2911-2919):
// `applyBatchBodyBudget` skips budget enforcement on failed (`ok: false`) items
// whenever `emittedOkCount === 0`, letting 120 missing targets emit 20,636 B
// (all-fail OR mixed leading misses + trailing ok item).
// ===========================================================================
test("P2-F3 [HIGH]: batched default c80 body with 120 missing targets (all-fail and mixed) stays <= 9,500 B", async () => {
  await withSandbox("body-batch-misses", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/a.ts": "export function realTarget(): number { return 42; }\n",
    });

    const missingArgs = Array.from(
      { length: 120 },
      (_, i) => `src/a.ts::missingSymbolNameLongPadding_${String(i).padStart(3, "0")}`,
    );

    const allFail = sb.run(["body", ...missingArgs]);
    assert.equal(allFail.status, 2);
    assert.ok(
      allFail.bytes <= 9500,
      `P2-F3 (all-fail): 120-miss body batch exceeded 9,500 B shell ceiling: got ${allFail.bytes} B`,
    );

    const mixed = sb.run(["body", ...missingArgs, "src/a.ts::realTarget"]);
    assert.equal(mixed.status, 0, mixed.stderr || mixed.stdout);
    assert.ok(
      mixed.bytes <= 9500,
      `P2-F3 (mixed): 120-miss + 1-ok body batch exceeded 9,500 B shell ceiling: got ${mixed.bytes} B`,
    );
  });
});

// ===========================================================================
// P2-F4 [HIGH] (Section 3C — shapeCore.ts:858-878, commands/shape.ts:146-306):
// `trimRootDefToUtf8Bytes` returns `defText` untouched when `lines.length <= 2`
// and never byte-trims an oversized `lines[0]`, so default single-type AND
// batched `c80 shape` on a 1-line multi-byte UTF-8 Rust tuple struct emits >12 KB.
// ===========================================================================
test("P2-F4 [HIGH]: default single-type and batched c80 shape on 1-line multi-byte UTF-8 Rust struct stays <= 9,500 B", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo not installed");
    return;
  }
  await withSandbox("shape-utf8-tuple", async (sb) => {
    const utf8Decl = "pub struct 項目型名型名型名(pub usize);";
    const utf8Tuple = `pub struct GiantUtf8Tuple(${Array.from({ length: 400 }, () => "pub 項目型名型名型名").join(", ")});`;
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "p2_f4"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [utf8Decl, utf8Tuple, "pub struct SmallPeer { pub id: u32 }"].join("\n\n") + "\n",
    });

    const single = sb.run(["shape", "GiantUtf8Tuple", "--lang", "rs"]);
    assert.equal(single.status, 0, single.stderr || single.stdout);
    assert.ok(
      single.bytes <= 9500,
      `P2-F4 (single): default single-type shape exceeded 9,500 B on 1-line UTF-8 tuple struct: got ${single.bytes} B`,
    );

    const batch = sb.run(["shape", "GiantUtf8Tuple", "SmallPeer", "--lang", "rs"]);
    assert.equal(batch.status, 0, batch.stderr || batch.stdout);
    assert.ok(
      batch.bytes <= 9500,
      `P2-F4 (batch): default batch shape exceeded 9,500 B on 1-line UTF-8 tuple struct: got ${batch.bytes} B`,
    );
  });
});

// ===========================================================================
// P2-F5 [HIGH] (Section 2 — outlineCore.ts:1672-1674,1733-1765,3692-3698):
// Filtered `c80 outline --match`/`--kind` drops oversized containers to `symbols: []`
// on depth-3 containers (default budget) AND depth-2 containers (explicit `--budget`),
// and `formatOutlineResultText` falsely prints `(0 symbols matching /.../i)`
// right above `... (+1 more symbols omitted by --budget)`.
// ===========================================================================
test("P2-F5a [HIGH]: default c80 outline --match on depth-3 container must show matching children, not false 0-match", async () => {
  await withSandbox("outline-depth3-match", async (sb) => {
    linkTypescript(sb.ws);
    const methods = Array.from(
      { length: 200 },
      (_, i) => `    public work_item_${String(i).padStart(3, "0")}(payload: string, seq: number): number { return payload.length + seq + ${i}; }`,
    );
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/nested.ts": [
        "export namespace DeepMod {",
        "  export class HugeWorker {",
        ...methods,
        "  }",
        "}",
      ].join("\n") + "\n",
    });

    const textRes = sb.run(["outline", "src/nested.ts", "--match", "work_item_"]);
    assert.equal(textRes.status, 0, textRes.stderr || textRes.stdout);
    assert.ok(textRes.bytes <= 9500, `expected <= 9500 B, got ${textRes.bytes} B`);
    assert.doesNotMatch(
      textRes.stdout,
      /\(0 symbols matching \/work_item_\/i\)/,
      `P2-F5a: falsely emitted '(0 symbols matching /work_item_/i)' when 200 methods matched:\n${textRes.stdout}`,
    );

    const jsonRes = sb.run(["outline", "src/nested.ts", "--match", "work_item_", "--json"]);
    assert.equal(jsonRes.status, 0, jsonRes.stdout);
    assert.ok(
      (jsonRes.json?.result?.symbols?.length ?? 0) >= 1,
      `P2-F5a: expected >= 1 matching container with leading children, got symbols=[]`,
    );
  });
});

test("P2-F5b [HIGH]: explicit --budget with outline --match on large class must show leading matches and not claim 0 matches", async () => {
  await withSandbox("outline-budget-match", async (sb) => {
    linkTypescript(sb.ws);
    const methods = Array.from(
      { length: 120 },
      (_, i) => `  public handle_${String(i).padStart(3, "0")}(arg: string): number { return arg.length + ${i}; }`,
    );
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/svc.ts": ["export class BigService {", ...methods, "}"].join("\n") + "\n",
    });

    const textRes = sb.run(["outline", "src/svc.ts", "--match", "handle_", "--budget", "500"]);
    assert.equal(textRes.status, 0, textRes.stderr || textRes.stdout);
    assert.doesNotMatch(
      textRes.stdout,
      /\(0 symbols matching \/handle_\/i\)/,
      `P2-F5b: contradictory '(0 symbols matching /handle_/i)' emitted alongside budget truncation:\n${textRes.stdout}`,
    );
    const jsonRes = sb.run(["outline", "src/svc.ts", "--match", "handle_", "--budget", "500", "--json"]);
    assert.equal(jsonRes.status, 0, jsonRes.stdout);
    assert.ok(
      (jsonRes.json?.result?.symbols?.length ?? 0) >= 1,
      `P2-F5b: expected leading matching children under --budget 500, got symbols=[]`,
    );
  });
});

// ===========================================================================
// P2-F6 [MEDIUM-HIGH] (Section 2 — outlineCore.ts:1672-1674,3328-3335):
// Single-file `outlineWithExtractor` omits `byteAware: true` when calling
// `applyOutlineBudget`, so explicit `--budget 2000` measures UTF-16 `.length`
// instead of UTF-8 bytes and overflows to 14,802 B on multi-byte UTF-8 docs.
// ===========================================================================
test("P2-F6 [MEDIUM-HIGH]: explicit --budget 2000 on single-file outline with multi-byte UTF-8 respects UTF-8 byte ceiling", async () => {
  await withSandbox("outline-utf8-budget", async (sb) => {
    linkTypescript(sb.ws);
    const funcs = Array.from({ length: 110 }, (_, i) => [
      `/** ${"日本語ドキュメント説明文".repeat(4)}_${i} */`,
      `export function func_${String(i).padStart(3, "0")}(x: number): number { return x + ${i}; }`,
    ].join("\n"));
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/utf8.ts": funcs.join("\n") + "\n",
    });

    const textRes = sb.run(["outline", "src/utf8.ts", "--budget", "2000"]);
    assert.equal(textRes.status, 0, textRes.stderr || textRes.stdout);
    assert.ok(
      textRes.bytes <= 9500,
      `P2-F6: single-file outline --budget 2000 measured UTF-16 chars instead of UTF-8 bytes: got ${textRes.bytes} B`,
    );
  });
});

// ===========================================================================
// P2-F7 [MEDIUM] (Section 2 — outlineCore.ts:3930-3938):
// Directory outline Tier 3 budget trimming with `--match`/`--kind` drops all
// zero-match files from JSON `results` without counting them in `omittedFiles`
// (`results.length + omittedFiles !== totalFiles`).
// ===========================================================================
test("P2-F7 [MEDIUM]: directory outline Tier 3 budget trimming with --match preserves totalFiles === results.length + omittedFiles", async () => {
  await withSandbox("outline-dir-tier3-match", async (sb) => {
    linkTypescript(sb.ws);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
    };
    for (let i = 0; i < 8; i++) {
      files[`src/nomatch_${i}.ts`] = `export function unrelated_${i}(): number { return ${i}; }\n`;
    }
    files["src/hit_alpha_very_long_module_name_one.ts"] =
      `export function needleAlphaOne(): number { return 1; }\nexport function needleAlphaTwo(): number { return 2; }\n`;
    files["src/hit_beta_very_long_module_name_two.ts"] =
      `export function needleBetaOne(): number { return 3; }\nexport function needleBetaTwo(): number { return 4; }\n`;
    writeFiles(sb.ws, files);

    const jsonRes = sb.run(["outline", "src", "--match", "needle", "--budget", "40", "--json"]);
    assert.equal(jsonRes.status, 0, jsonRes.stdout);
    const res = jsonRes.json?.result;
    assert.equal(res?.directory, true);
    assert.equal(res?.totalFiles, 10);
    assert.equal(
      res.results.length + res.omittedFiles,
      res.totalFiles,
      `P2-F7: JSON accounting mismatch under Tier 3 + --match: results.length=${res.results.length} + omittedFiles=${res.omittedFiles} !== totalFiles=${res.totalFiles}`,
    );
  });
});

// ===========================================================================
// P2-F8 [LOW-MEDIUM] (Section 2 — commands/outline.ts:340-395):
// Mixed `c80 outline <dir> <file>` where `<file>` is inside `<dir>` past the
// 60-file cap double-counts `<file>` in both `totalFiles` and `omittedFiles`.
// ===========================================================================
test("P2-F8 [LOW-MEDIUM]: c80 outline <dir> <file-past-60-cap> does not double-count totalFiles or omittedFiles", async () => {
  await withSandbox("outline-dir-dup-cap", async (sb) => {
    linkTypescript(sb.ws);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
    };
    for (let i = 1; i <= 65; i++) {
      files[`src/f${String(i).padStart(2, "0")}.ts`] = `export const v${i} = ${i};\n`;
    }
    writeFiles(sb.ws, files);

    const jsonRes = sb.run(["outline", "src", "src/f65.ts", "--json"]);
    assert.equal(jsonRes.status, 0, jsonRes.stdout);
    const res = jsonRes.json?.result;
    assert.equal(res?.totalFiles, 65, `P2-F8: expected totalFiles=65 (not double-counted), got ${res?.totalFiles}`);
    assert.equal(res?.omittedFiles, 5, `P2-F8: expected omittedFiles=5 (not double-counted), got ${res?.omittedFiles}`);
  });
});

// ===========================================================================
// Clean-pass edge-case regression probes (Sections 2, 3A, 3B, 3C, 4 + P1c)
// ===========================================================================
test("Probe [Section 2]: outline directory symlinks (outside escape + cycle), empty dir, --kind aliases & invalid flags", async () => {
  await withSandbox("outline-probes", async (sb) => {
    linkTypescript(sb.ws);
    const outsideDir = path.join(sb.base, "outside");
    writeFiles(outsideDir, {
      "secret.ts": "export function secretOutside(): number { return 999; }\n",
    });
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/ok.ts": [
        "export interface SampleIface { a: number; }",
        "export class SampleClass {",
        "  public myMethod(): number { return 1; }",
        "}",
        "export const MY_CONST = 7;",
        "export function topFn(): number { return 2; }",
      ].join("\n") + "\n",
      "src/node_modules/ignored.ts": "export function ignoredPkg(): number { return 0; }\n",
      "src/generated.d.ts": "export declare function genDecl(): void;\n",
      "empty_dir/README.md": "# nothing here\n",
      "empty_dir/types.d.ts": "export declare const x: number;\n",
    });

    fs.symlinkSync(path.join(outsideDir, "secret.ts"), path.join(sb.ws, "src", "escape_file.ts"));
    fs.symlinkSync(outsideDir, path.join(sb.ws, "src", "escape_dir"));
    fs.symlinkSync(path.join(sb.ws, "src"), path.join(sb.ws, "src", "cycle_loop"));

    const dirRes = sb.run(["outline", "src", "--json"]);
    assert.equal(dirRes.status, 0, dirRes.stdout);
    const filesOut = (dirRes.json?.result?.results ?? []).map((r) => r.file);
    assert.deepEqual(filesOut, ["src/ok.ts"], `unexpected files collected: ${JSON.stringify(filesOut)}`);

    const emptyRes = sb.run(["outline", "empty_dir", "--json"]);
    assert.equal(emptyRes.status, 2);
    assert.equal(emptyRes.json?.error?.code, "not-found");

    const kindRes = sb.run(["outline", "src/ok.ts", "--kind", "FN,Function,Method,CONST", "--json"]);
    assert.equal(kindRes.status, 0, kindRes.stdout);
    const symKinds = [];
    const walkSyms = (arr) => {
      for (const s of arr) {
        symKinds.push(s.kind);
        if (s.children) walkSyms(s.children);
      }
    };
    walkSyms(kindRes.json?.result?.symbols ?? []);
    assert.ok(symKinds.includes("method"));
    assert.ok(symKinds.includes("function"));
    assert.ok(symKinds.includes("constant"));

    const badKind = sb.run(["outline", "src/ok.ts", "--kind", "fn,bogus", "--json"]);
    assert.equal(badKind.status, 2);
    assert.equal(badKind.json?.error?.code, "usage");

    const badRegex = sb.run(["outline", "src/ok.ts", "--match", "[unclosed", "--json"]);
    assert.equal(badRegex.status, 2);
    assert.equal(badRegex.json?.error?.code, "usage");

    const zeroMatch = sb.run(["outline", "src/ok.ts", "--match", "definitely_absent_xyz"]);
    assert.equal(zeroMatch.status, 0);
    assert.match(zeroMatch.stdout, /\(0 symbols matching \/definitely_absent_xyz\/i\)/);
  });
});

test("Probe [Section 2]: mixed-language directory with missing Rust toolchain still succeeds (exit 0) for TS", async () => {
  await withSandbox("outline-mixed-missing", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "mixed/good.ts": "export function mixedGood(): number { return 1; }\n",
      "mixed/other.rs": "pub fn mixed_rust() -> i32 { 1 }\n",
    });
    // Fresh daemon starts with PATH stripped to node's directory only so rust-analyzer is missing.
    const mixedRes = sb.run(["outline", "mixed", "--json"], {
      env: { PATH: path.dirname(process.execPath), C80_RUST_ANALYZER_BIN: "/nonexistent/ra" },
    });
    assert.equal(mixedRes.status, 0, `mixed-lang dir should partial-succeed when TS ok: ${mixedRes.stdout}`);
    const mixedItems = mixedRes.json?.result?.results ?? [];
    assert.ok(mixedItems.some((it) => it.ok && it.file === "mixed/good.ts"));
    assert.ok(mixedItems.some((it) => !it.ok && it.file === "mixed/other.rs"), `expected other.rs failure: ${JSON.stringify(mixedItems)}`);
  });
});

test("Probe [Section 2]: 60-file directory with long Unicode filenames stays <= 9,500 B default and unlimited with --budget 0", async () => {
  await withSandbox("outline-dir-60-unicode", async (sb) => {
    linkTypescript(sb.ws);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
    };
    for (let i = 0; i < 65; i++) {
      const idx = String(i).padStart(2, "0");
      files[`src/モジュール_${idx}_long_path_segment_name.ts`] = [
        `export interface RecordType_${idx} { alpha: string; beta: number; }`,
        `export function processItem_${idx}(r: RecordType_${idx}): number { return r.beta; }`,
        `export function helperItem_${idx}(x: number): number { return x + ${i}; }`,
      ].join("\n") + "\n";
    }
    writeFiles(sb.ws, files);

    const defRes = sb.run(["outline", "src"]);
    assert.equal(defRes.status, 0, defRes.stderr || defRes.stdout);
    assert.ok(defRes.bytes <= 9500, `got ${defRes.bytes} B`);

    const unlimRes = sb.run(["outline", "src", "--budget", "0"]);
    assert.equal(unlimRes.status, 0, unlimRes.stderr || unlimRes.stdout);
    assert.ok(unlimRes.bytes > 10240, `got ${unlimRes.bytes} B`);
  });
});

test("Probe [Section 3B]: batched body --with-imports edge cases (no-imports file, first-fails, symlink/rel/abs, bare-symbol, --raw)", async () => {
  await withSandbox("body-dedup-probes", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/dep.ts": "export const DEP = 1;\n",
      "src/no_imports.ts": [
        "export function plainA(): number { return 1; }",
        "export function plainB(): number { return 2; }",
      ].join("\n") + "\n",
      "src/with_imports.ts": [
        'import { DEP } from "./dep";',
        "",
        "export function impAlpha(): number { return DEP + 1; }",
        "export function impBeta(): number { return DEP + 2; }",
        "export function impGamma(): number { return DEP + 3; }",
      ].join("\n") + "\n",
    });
    fs.symlinkSync(path.join(sb.ws, "src", "with_imports.ts"), path.join(sb.ws, "src", "link_with_imports.ts"));

    const noImpText = sb.run(["body", "src/no_imports.ts::plainA", "src/no_imports.ts::plainB", "--with-imports"]);
    assert.equal(noImpText.status, 0, noImpText.stdout);
    assert.doesNotMatch(noImpText.stdout, /imports for .* shown above/);
    const noImpJson = sb.run(["body", "src/no_imports.ts::plainA", "src/no_imports.ts::plainB", "--with-imports", "--json"]);
    assert.equal(noImpJson.json?.result?.results?.[1]?.result?.importsDeduped, undefined);

    const failFirst = sb.run(["body", "src/with_imports.ts::doesNotExist", "src/with_imports.ts::impAlpha", "--with-imports", "--json"]);
    assert.equal(failFirst.status, 0, failFirst.stdout);
    assert.ok(failFirst.json?.result?.results?.[1]?.result?.imports?.text?.includes("DEP"));
    assert.equal(failFirst.json?.result?.results?.[1]?.result?.importsDeduped, undefined);

    const absPath = path.join(sb.ws, "src", "with_imports.ts");
    const aliasBatch = sb.run([
      "body",
      "src/with_imports.ts::impAlpha",
      "./src/with_imports.ts::impBeta",
      `${absPath}::impGamma`,
      "src/link_with_imports.ts::impAlpha",
      "--with-imports",
    ]);
    assert.equal(aliasBatch.status, 0, aliasBatch.stdout);
    assert.equal((aliasBatch.stdout.match(/--- imports \(/g) ?? []).length, 1);

    const bareBatch = sb.run(["body", "impAlpha", "impBeta", "--with-imports"]);
    assert.equal(bareBatch.status, 0, bareBatch.stdout);
    assert.equal((bareBatch.stdout.match(/--- imports \(/g) ?? []).length, 1);
    assert.match(bareBatch.stdout, /\/\/ imports for src\/with_imports\.ts shown above/);

    const rawBatch = sb.run(["body", "src/with_imports.ts::impAlpha", "src/with_imports.ts::impBeta", "--with-imports", "--raw"]);
    assert.equal(rawBatch.status, 0, rawBatch.stdout);
    assert.equal((rawBatch.stdout.match(/--- imports \(/g) ?? []).length, 1);
    assert.match(rawBatch.stdout, /\/\/ imports for src\/with_imports\.ts shown above/);
  });
});

test("Probe [Section 3A]: pack --usages --reach drops reach before usages, --budget 0 stays unlimited, no duplicate dropped entries", async () => {
  await withSandbox("pack-reach-unlim", async (sb) => {
    linkTypescript(sb.ws);
    const reachHelpers = Array.from(
      { length: 20 },
      (_, i) => `export function reachHelper_${i}(a: number, b: number, c: number): number { return a + b + c + ${i}; }`,
    );
    const bigShape = [
      "export interface BigCtx {",
      ...Array.from({ length: 60 }, (_, i) => `  prop_${i}: string;`),
      "}",
    ].join("\n");
    const bodyCalls = Array.from({ length: 20 }, (_, i) => `  total += reachHelper_${i}(1, 2, 3);`);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/helpers.ts": reachHelpers.join("\n") + "\n",
      "src/ctx.ts": bigShape + "\n",
      "src/main.ts": [
        `import { ${Array.from({ length: 20 }, (_, i) => `reachHelper_${i}`).join(", ")} } from "./helpers";`,
        `import type { BigCtx } from "./ctx";`,
        "",
        "export function targetEntry(ctx: BigCtx): number {",
        "  let total = ctx.prop_0.length;",
        ...bodyCalls,
        "  return total;",
        "}",
      ].join("\n") + "\n",
      "src/callers.ts": [
        `import { targetEntry } from "./main";`,
        `import type { BigCtx } from "./ctx";`,
        ...Array.from(
          { length: 6 },
          (_, i) => `export function site_${i}(c: BigCtx): number { return targetEntry(c) + ${i}; }`,
        ),
      ].join("\n") + "\n",
    });

    const tight = sb.run(["pack", "src/main.ts::targetEntry", "--usages", "--budget", "900", "--json"]);
    assert.equal(tight.status, 0, tight.stdout);
    assert.ok((tight.json?.result?.callers?.usages?.length ?? 0) >= 1);
    const dropped = tight.json?.result?.budget?.dropped ?? [];
    const dropKeys = dropped.map((d) => `${d.section}\0${d.name ?? ""}\0${d.cause}`);
    assert.equal(new Set(dropKeys).size, dropKeys.length);

    const unlim = sb.run(["pack", "src/main.ts::targetEntry", "--usages", "--budget", "0"]);
    assert.equal(unlim.status, 0, unlim.stdout);
    assert.match(unlim.stdout, /budget: \d+ tokens \(unlimited\)/);
  });
});

test("Probe [Section 4]: refs definitionWindow multi-line, --context 0/2, --no-def, <file>:<line>, --no-tests on test-defined symbol", async () => {
  await withSandbox("refs-defwin-probes", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/multi.ts": [
        "// before def",
        "export function multiLineDecl(",
        "  alpha: number,",
        "  beta: string,",
        "): number {",
        "  return alpha + beta.length;",
        "}",
        "// after def",
      ].join("\n") + "\n",
      "src/use.ts": `import { multiLineDecl } from "./multi";\nexport const x = multiLineDecl(1, "a");\n`,
      "src/only.test.ts": [
        "export function helperInTestFile(v: number): number {",
        "  return v + 1;",
        "}",
        "export const t1 = helperInTestFile(2);",
      ].join("\n") + "\n",
    });

    const ctx0 = sb.run(["refs", "src/multi.ts::multiLineDecl", "--context", "0", "--json"]);
    assert.equal(ctx0.status, 0, ctx0.stdout);
    const defWin0 = ctx0.json?.result?.definitionWindow;
    assert.ok(defWin0);
    assert.equal(defWin0.startLine, 2);
    assert.ok(defWin0.endLine >= 5);
    assert.equal(ctx0.json?.result?.totalWorkspaceRefs, 1);

    const noDef = sb.run(["refs", "src/multi.ts::multiLineDecl", "--no-def", "--json"]);
    assert.equal(noDef.status, 0, noDef.stdout);
    assert.equal(noDef.json?.result?.definitionWindow, undefined);

    const lineRef = sb.run(["refs", "src/multi.ts:2", "--json"]);
    assert.equal(lineRef.status, 0, lineRef.stdout);
    assert.ok(lineRef.json?.result?.definitionWindow?.text?.includes("multiLineDecl"));

    const testSym = sb.run(["refs", "src/only.test.ts::helperInTestFile", "--no-tests", "--json"]);
    assert.equal(testSym.status, 0, testSym.stdout);
    assert.ok(testSym.json?.result?.definitionWindow?.text?.includes("helperInTestFile"));
    assert.equal(testSym.json?.result?.totalWorkspaceRefs, 0);
    assert.equal(testSym.json?.result?.filteredTestCount, 1);
  });
});

test("Probe [Section 4 / Rust]: refs definitionWindow + inactive #[cfg(feature)] candidates + provenZero=false + <= 9,500 B", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo not installed");
    return;
  }
  await withSandbox("refs-rust-cfg", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[package]",
        'name = "refs_cfg_probe"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        "default = []",
        "extra = []",
      ].join("\n") + "\n",
      "src/lib.rs": [
        "pub struct Opts {",
        "    pub bloom_fp: f64,",
        "}",
        "",
        '#[cfg(feature = "extra")]',
        "pub fn use_bloom(o: &Opts) -> f64 {",
        "    o.bloom_fp",
        "}",
      ].join("\n") + "\n",
    });

    const jsonRes = sb.run(["refs", "Opts::bloom_fp", "--json"]);
    assert.equal(jsonRes.status, 0, jsonRes.stdout);
    const res = jsonRes.json?.result;
    assert.ok(res?.definitionWindow?.text?.includes("bloom_fp"));
    assert.equal(res?.totalWorkspaceRefs, 0);
    assert.equal(res?.provenZero, false);
    assert.ok((res?.inactiveCfgCandidates?.length ?? 0) >= 1);

    const textRes = sb.run(["refs", "Opts::bloom_fp"]);
    assert.equal(textRes.status, 0, textRes.stdout);
    assert.ok(textRes.bytes <= 9500);
    assert.match(textRes.stdout, /--- definition \(src\/lib\.rs:/);
  });
});

test("Carryover P1c-F2 [Go]: split-file Dup.New and Dup::New under >100-cap resolve cleanly", async (t) => {
  if (!HAS_GO) {
    t.skip("gopls or go not installed");
    return;
  }
  await withSandbox("p1c-f2-go", async (sb) => {
    const files = {
      "go.mod": "module example.com/p1cf2\n\ngo 1.21\n",
      "dup/types.go": "package dup\n\ntype Dup struct {\n\tVal int\n}\n",
      "dup/methods.go": "package dup\n\nfunc (d *Dup) New() int {\n\treturn d.Val + 1\n}\n",
    };
    for (let i = 0; i < 115; i++) {
      const p = `p${String(i).padStart(3, "0")}`;
      const ty = `T${String(i).padStart(3, "0")}`;
      files[`pkg/${p}.go`] = `package pkg\n\ntype ${ty} struct{}\nfunc (t *${ty}) New() int { return ${i} }\n`;
    }
    writeFiles(sb.ws, files);

    for (const q of ["Dup.New", "Dup::New"]) {
      const findRes = sb.run(["find", q, "--lang", "go", "--json"]);
      assert.equal(findRes.status, 0, `find ${q} failed: ${findRes.stdout}`);
      const hits = findRes.json?.result?.matches ?? [];
      assert.ok(hits.some((m) => m.file.endsWith("dup/methods.go")));

      const bodyRes = sb.run(["body", q, "--lang", "go", "--json"]);
      assert.equal(bodyRes.status, 0, `body ${q} failed: ${bodyRes.stdout}`);
      assert.ok(bodyRes.json?.result?.file?.endsWith("dup/methods.go"));
    }
  });
});

test("Carryover P1c-F3 [TS]: zero-target 180-query findBatch <= 9,500 B & mixed tiny-budget keeps ok item", async () => {
  await withSandbox("p1c-f3", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/a.ts": "export function alphaUniqueOne(): number { return 1; }\n",
    });

    const queries180 = Array.from({ length: 180 }, (_, i) => `ZeroTargetQuery_${String(i).padStart(3, "0")}`);
    const zeroTarget = sb.run(["find", ...queries180, "--lang", "rust"]);
    assert.equal(zeroTarget.status, 2);
    assert.ok(zeroTarget.bytes <= 9500);

    const mixedTiny = sb.run(["find", "MissingA", "alphaUniqueOne", "--budget", "40", "--json"]);
    assert.equal(mixedTiny.status, 0, mixedTiny.stdout);
    const items = mixedTiny.json?.result?.results ?? [];
    assert.ok(items.some((it) => it.ok && it.query === "alphaUniqueOne"));
  });
});

test("Carryover P1c-F4 [C#]: Codec.ParseGen<T>, Run(int) across CodecA/CodecB, and overloaded Codec.Decode paste-back", async (t) => {
  if (!HAS_DOTNET || !HOST_ROSLYN) {
    t.skip("dotnet or host Roslyn language server not installed");
    return;
  }
  await withSandbox("p1c-f4-cs", async (sb) => {
    sb.envExtra = HOST_ROSLYN;
    const tfm = detectDotnetTfm();
    writeFiles(sb.ws, {
      "App.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        `    <TargetFramework>${tfm}</TargetFramework>`,
        "    <Nullable>enable</Nullable>",
        "  </PropertyGroup>",
        "</Project>",
      ].join("\n") + "\n",
      "Codec.cs": [
        "namespace Demo;",
        "public class Codec {",
        "  public T ParseGen<T>(T value) => value;",
        "  public int Decode(int a) => a + 1;",
        "  public int Decode(string s) => s.Length;",
        "}",
      ].join("\n") + "\n",
      "CodecA.cs": [
        "namespace Demo;",
        "public class CodecA {",
        "  public int Run(int x) => x + 10;",
        "  public int Run(string s) => s.Length;",
        "}",
      ].join("\n") + "\n",
      "CodecB.cs": [
        "namespace Demo;",
        "public class CodecB {",
        "  public int Run(int x) => x + 20;",
        "  public int Run(string s) => s.Length;",
        "}",
      ].join("\n") + "\n",
    });

    const genRes = sb.run(["body", "Codec.ParseGen<T>", "--lang", "cs", "--json"]);
    assert.equal(genRes.status, 0, `Codec.ParseGen<T> failed: ${genRes.stdout}`);
    assert.match(genRes.json?.result?.body ?? "", /ParseGen<T>/);

    const runAmb = sb.run(["body", "Run(int)", "--lang", "cs", "--json"]);
    assert.equal(runAmb.status, 2, `Run(int) must be ambiguous: ${runAmb.stdout}`);
    assert.equal(runAmb.json?.error?.code, "ambiguous-symbol");
    const runCands = runAmb.json?.error?.details?.candidates ?? [];
    assert.equal(runCands.length, 2, `expected 2 candidates for Run(int): ${JSON.stringify(runCands)}`);
    for (const c of runCands) {
      const paste = sb.run(["body", c.label, "--lang", "cs", "--json"]);
      assert.equal(paste.status, 0, `paste-back '${c.label}' failed: ${paste.stdout}`);
    }

    const decAmb = sb.run(["body", "Codec.Decode", "--lang", "cs", "--json"]);
    assert.equal(decAmb.status, 2, `Codec.Decode must be ambiguous: ${decAmb.stdout}`);
    assert.equal(decAmb.json?.error?.code, "ambiguous-symbol");
    const decCands = decAmb.json?.error?.details?.candidates ?? [];
    assert.equal(decCands.length, 2, `expected 2 candidates for Codec.Decode: ${JSON.stringify(decCands)}`);
    for (const c of decCands) {
      const paste = sb.run(["body", c.label, "--lang", "cs", "--json"]);
      assert.equal(paste.status, 0, `paste-back '${c.label}' failed: ${paste.stdout}`);
    }
  });
});
