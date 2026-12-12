"use strict";

/**
 * Phase 2 Loop 2 Adversarial Review (`session-v91` — post `P2-F1`..`P2-F8` fixes).
 *
 * Every test in this file is an empirically verified failing reproduction of a
 * confirmed defect against the current built `dist/c80.cjs`. Every test runs in
 * an isolated temp workspace + `C80_RUNTIME_DIR`, stops `c80d` cleanly in
 * `finally` with a Linux zombie-aware PID check, and leaves zero orphan
 * `c80d` / LSP child processes.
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `c80-p2b-adv-${prefix}-`));
  const ws = path.join(base, "ws");
  const rt = path.join(base, "rt");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(rt, { recursive: true });

  const sb = {
    base,
    ws,
    rt,
    run(args, opts = {}) {
      const res = spawnSync(process.execPath, [C80_BIN, ...args], {
        cwd: opts.cwd ?? ws,
        env: {
          ...process.env,
          C80_RUNTIME_DIR: rt,
          C80_AGENT_ID: `v91-p2b-adv-${prefix}`,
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
// P2b-F1 [HIGH] (Section 3A / packCore.ts:1174,1181-1190,1849-1855):
// `packWithExtractor` accounts `body` using raw `body.body` bytes without
// `formatBodyText` overhead (headers, line-number prefixes, truncation footer),
// undercounting body by ~900+ B. A realistic 115L body + 40L imports under
// `--usages --with-imports --budget 3000` admits `imports` (eating the budget
// and starving `usages` to 0), then `enforcePackShellByteCap` measures real
// formatted bytes (>9,500 B) and deletes `imports` anyway — returning BOTH
// `imports: undefined` AND `callers.usages: []` with >2 KB of unused space.
// ===========================================================================
test("P2b-F1 [HIGH]: pack --usages --with-imports --budget 3000 with 40L imports + 115L body + 25 callers + 3 shapes must not starve usages to 0 while also dropping imports", async () => {
  await withSandbox("pack-imports-starve", async (sb) => {
    linkTypescript(sb.ws);
    const imports = Array.from({ length: 40 }, (_, i) =>
      `import { helperMod_${String(i).padStart(2, "0")} } from "./mods/very_long_submodule_directory_name_padding_${String(i).padStart(2, "0")}";`,
    );
    const modFiles = {};
    for (let i = 0; i < 40; i++) {
      modFiles[`src/mods/very_long_submodule_directory_name_padding_${String(i).padStart(2, "0")}.ts`] =
        `export function helperMod_${String(i).padStart(2, "0")}(v: number): number { return v + ${i}; }\n`;
    }
    const shapeDefs = ["GiantShapeA", "GiantShapeB", "GiantShapeC"].map((name) => {
      const fields = Array.from({ length: 25 }, (_, i) => `  field_${name}_${i}: string;`).join("\n");
      return `export interface ${name} {\n${fields}\n}`;
    });
    const bodyLines = [
      ...imports,
      `import type { GiantShapeA, GiantShapeB, GiantShapeC } from "./shapes";`,
      "",
      "export function targetFn(a: GiantShapeA, b: GiantShapeB, c: GiantShapeC): number {",
      "  let acc = a.field_GiantShapeA_0.length + b.field_GiantShapeB_0.length + c.field_GiantShapeC_0.length;",
    ];
    for (let i = 0; i < 115; i++) {
      const m = String(i % 40).padStart(2, "0");
      bodyLines.push(`  acc += helperMod_${m}(acc + ${String(i).padStart(3, "0")}); // step_${String(i).padStart(3, "0")}`);
    }
    bodyLines.push("  return acc;", "}");

    const callerLines = [
      `import { targetFn } from "./core";`,
      `import type { GiantShapeA, GiantShapeB, GiantShapeC } from "./shapes";`,
      "",
    ];
    for (let i = 0; i < 25; i++) {
      callerLines.push(
        `export function caller_${String(i).padStart(2, "0")}(a: GiantShapeA, b: GiantShapeB, c: GiantShapeC): number {`,
        `  return targetFn(a, b, c) + ${i};`,
        `}`,
      );
    }

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs", strict: true } }),
      ...modFiles,
      "src/shapes.ts": shapeDefs.join("\n\n") + "\n",
      "src/core.ts": bodyLines.join("\n") + "\n",
      "src/callers.ts": callerLines.join("\n") + "\n",
    });

    const textRes = sb.run(["pack", "src/core.ts::targetFn", "--usages", "--with-imports", "--budget", "3000"]);
    assert.equal(textRes.status, 0, textRes.stderr || textRes.stdout);
    assert.ok(textRes.bytes <= 9500, `expected <= 9500 B, got ${textRes.bytes} B`);

    const jsonRes = sb.run(["pack", "src/core.ts::targetFn", "--usages", "--with-imports", "--budget", "3000", "--json"]);
    assert.equal(jsonRes.status, 0, jsonRes.stdout);
    const res = jsonRes.json?.result;
    const usages = res?.callers?.usages ?? [];
    assert.equal(res?.callers?.provenZero, false);
    assert.ok(
      usages.length >= 1,
      `P2b-F1: pack --usages --with-imports --budget 3000 starved usages to 0 (bytes=${textRes.bytes}, hasImports=${res?.imports !== undefined}, usedTokens=${res?.budget?.usedTokens})`,
    );
  });
});

// ===========================================================================
// P2b-F2 [HIGH] (Section 3C & Batch Partial-Success — commands/shape.ts:329-339,430-452):
// `enforceDefaultBatchShapeByteCap` Pass 3 blindly runs `items.pop()` from the
// end of `items`. When leading queries miss and a trailing type resolves (both
// 100 misses + 1 valid type at default budget AND 2 types under `--budget 40`),
// Pass 3 pops the valid type first and turns the batch into exit `2`.
// ===========================================================================
test("P2b-F2 [HIGH]: batched c80 shape with leading misses + trailing valid type must preserve the resolved type and exit 0", async () => {
  await withSandbox("shape-batch-pop-ok", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/types.ts": "export interface RealType { id: number; label: string; }\n",
    });

    const misses = Array.from({ length: 100 }, (_, i) => `MissingTypeLongName_${String(i).padStart(3, "0")}`);
    const mixedDefaultText = sb.run(["shape", ...misses, "RealType", "--lang", "ts"]);
    assert.ok(mixedDefaultText.bytes <= 9500, `expected <= 9500 B, got ${mixedDefaultText.bytes} B`);
    assert.equal(
      mixedDefaultText.status,
      0,
      `P2b-F2 (default 100-miss + 1-ok): expected exit 0 when RealType resolves, got exit ${mixedDefaultText.status}`,
    );

    const mixedTinyJson = sb.run(["shape", "MissingTypeLongName", "RealType", "--lang", "ts", "--budget", "40", "--json"]);
    assert.equal(
      mixedTinyJson.status,
      0,
      `P2b-F2 (--budget 40): expected exit 0 when RealType resolves, got exit ${mixedTinyJson.status}: ${mixedTinyJson.stdout}`,
    );
    assert.ok(
      (mixedTinyJson.json?.result?.results ?? []).some((it) => it.ok && it.typeName === "RealType"),
      `P2b-F2 (--budget 40): expected RealType in results, got ${JSON.stringify(mixedTinyJson.json?.result?.results)}`,
    );
  });
});

// ===========================================================================
// P2b-F3 [HIGH] (Section 2 — outlineCore.ts:1736,1805):
// `applyOutlineBudget` only calls `trimFilteredOutlineContainer` when
// `trunc.symbols.length === 0`. When any small matching top-level symbol (e.g.
// `enum FedSlot` or `const HANDLE_LIMIT`) precedes a large container (`class
// ShardCore` / `impl ShardCore` with 180 matching methods), the entire container
// is dropped whole and ~7.85 KB of the 8 KB default budget is left empty.
// ===========================================================================
test("P2b-F3 [HIGH]: filtered c80 outline --match with a small symbol before an oversized container must trim the container into remaining budget", async () => {
  await withSandbox("outline-prefix-container", async (sb) => {
    linkTypescript(sb.ws);
    const methods = Array.from(
      { length: 180 },
      (_, i) =>
        `  public fed_method_${String(i).padStart(3, "0")}(payload: string, seq: number): number { return payload.length + seq + ${i}; }`,
    );
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/seq.ts": [
        "export enum FedSlot { Ready = 1, Done = 2 }",
        "export class ShardCore {",
        ...methods,
        "}",
      ].join("\n") + "\n",
    });

    const defText = sb.run(["outline", "src/seq.ts", "--match", "FedSlot|fed_"]);
    assert.equal(defText.status, 0, defText.stderr || defText.stdout);
    assert.ok(defText.bytes <= 9500, `expected <= 9500 B, got ${defText.bytes} B`);

    const defJson = sb.run(["outline", "src/seq.ts", "--match", "FedSlot|fed_", "--json"]);
    assert.equal(defJson.status, 0, defJson.stdout);
    const defSyms = defJson.json?.result?.symbols ?? [];
    const shardCore = defSyms.find((s) => s.name === "ShardCore");
    assert.ok(
      shardCore !== undefined && (shardCore.children?.length ?? 0) >= 1,
      `P2b-F3 (default budget): ShardCore container with 180 matching methods was dropped whole after 147-byte FedSlot (bytes=${defText.bytes}, symbols=${JSON.stringify(defSyms.map((s) => s.name))})`,
    );

    const expJson = sb.run(["outline", "src/seq.ts", "--match", "FedSlot|fed_", "--budget", "500", "--json"]);
    assert.equal(expJson.status, 0, expJson.stdout);
    const expSyms = expJson.json?.result?.symbols ?? [];
    const expShard = expSyms.find((s) => s.name === "ShardCore");
    assert.ok(
      expShard !== undefined && (expShard.children?.length ?? 0) >= 1,
      `P2b-F3 (explicit --budget 500): ShardCore container dropped whole after FedSlot (symbols=${JSON.stringify(expSyms.map((s) => s.name))})`,
    );
  });
});

// ===========================================================================
// P2b-F4 [HIGH] (Section 2 & Partial-Success — outlineCore.ts:3980-3994):
// `budgetDirectoryOutlineResults` Tier 3 drops files strictly from the tail
// (`compactLines.slice(0, keptRenderCount)`). In a mixed-language directory
// where leading files fail (e.g. `.rs` under missing rust-analyzer, sorted
// ahead of `z_good.ts`) and a trailing `.ts` file succeeds, Tier 3 drops
// `z_good.ts`, leaving only failed items and turning exit `0` into exit `2`.
// ===========================================================================
test("P2b-F4 [HIGH]: directory outline Tier 3 with leading failed files + trailing valid file must preserve valid file and exit 0", async () => {
  await withSandbox("outline-dir-t3-ok", async (sb) => {
    linkTypescript(sb.ws);
    const files = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "mix/z_good.ts": "export function zGood(): number { return 1; }\n",
    };
    for (let i = 0; i < 6; i++) {
      files[`mix/a_fail_${i}.rs`] = `pub fn f_${i}() -> i32 { ${i} }\n`;
    }
    writeFiles(sb.ws, files);

    const res = sb.run(["outline", "mix", "--budget", "40", "--json"], {
      env: { PATH: path.dirname(process.execPath), C80_RUST_ANALYZER_BIN: "/nonexistent/ra" },
    });
    assert.equal(
      res.status,
      0,
      `P2b-F4: Tier 3 dropped trailing valid z_good.ts and exited ${res.status}: ${res.stdout}`,
    );
    assert.ok(
      (res.json?.result?.results ?? []).some((it) => it.ok && it.file === "mix/z_good.ts"),
      `P2b-F4: expected z_good.ts in results, got ${JSON.stringify(res.json?.result?.results)}`,
    );
  });
});

// ===========================================================================
// P2b-F5 [HIGH] (Section 2 & Shell-Safe Invariant — commands/outline.ts:353-398,441-451,717-724,783-789):
// (a) Multi-file non-directory `c80 outline` with 180 missing files (all-fail
//     AND mixed 180-miss + 1-ok) has zero batch error capping -> exceeds 10,240 B.
// (b) Directory mode `c80 outline <empty_dir> <150 missing files>` hits the
//     `daemonPayloads.length === 0` early return bypassing `budgetDirectoryOutlineResults`
//     -> emits >15 KB under default `--budget 2000`.
// (c) Mixed `c80 outline <dir> <missing|unsupported>` omits error entries from
//     `totalFiles`, violating `results.length + omittedFiles === totalFiles`.
// ===========================================================================
test("P2b-F5a [HIGH]: default multi-file outline with 180 missing files (all-fail and mixed) must stay <= 9,500 B", async () => {
  await withSandbox("outline-multifile-miss-cap", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/real.ts": "export function realFn(): number { return 1; }\n",
    });

    const miss180 = Array.from(
      { length: 180 },
      (_, i) => `src/missing_long_module_name_${String(i).padStart(3, "0")}.ts`,
    );

    const allMiss = sb.run(["outline", ...miss180]);
    assert.equal(allMiss.status, 2);
    assert.ok(
      allMiss.bytes <= 9500,
      `P2b-F5a (multi-file all-miss): exceeded 9,500 B shell ceiling: got ${allMiss.bytes} B`,
    );

    const mixedMiss = sb.run(["outline", ...miss180, "src/real.ts"]);
    assert.equal(mixedMiss.status, 0, mixedMiss.stderr || mixedMiss.stdout);
    assert.ok(
      mixedMiss.bytes <= 9500,
      `P2b-F5a (multi-file mixed 180-miss + 1-ok): exceeded 9,500 B shell ceiling: got ${mixedMiss.bytes} B`,
    );
  });
});

test("P2b-F5b [HIGH]: default directory outline with 0 valid files + 180 missing files (daemonPayloads.length === 0) must stay <= 9,500 B", async () => {
  await withSandbox("outline-dir-zero-daemon-cap", async (sb) => {
    writeFiles(sb.ws, {
      "empty_dir/README.md": "# empty\n",
    });

    const miss180 = Array.from(
      { length: 180 },
      (_, i) => `empty_dir/missing_long_module_name_${String(i).padStart(3, "0")}.ts`,
    );

    const dirZeroDaemon = sb.run(["outline", "empty_dir", ...miss180]);
    assert.equal(dirZeroDaemon.status, 2);
    assert.ok(
      dirZeroDaemon.bytes <= 9500,
      `P2b-F5b (empty_dir + 180-miss zero-daemon): exceeded 9,500 B shell ceiling: got ${dirZeroDaemon.bytes} B`,
    );
  });
});

test("P2b-F5c [MEDIUM]: mixed c80 outline <dir> <missing|unsupported> preserves results.length + omittedFiles === totalFiles", async () => {
  await withSandbox("outline-dir-err-total", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "dir1/a.ts": "export function alpha(): number { return 1; }\n",
      "dir1/b.ts": "export function beta(): number { return 2; }\n",
      "dir1/readme.md": "# doc\n",
    });

    const plusMiss = sb.run(["outline", "dir1", "dir1/nonexistent.ts", "--json"]);
    assert.equal(plusMiss.status, 0, plusMiss.stdout);
    const r1 = plusMiss.json?.result;
    assert.equal(
      r1.results.length + r1.omittedFiles,
      r1.totalFiles,
      `P2b-F5c (<dir> + missing): results.length=${r1.results.length} + omittedFiles=${r1.omittedFiles} !== totalFiles=${r1.totalFiles}`,
    );

    const plusUnsupported = sb.run(["outline", "dir1", "dir1/readme.md", "--json"]);
    assert.equal(plusUnsupported.status, 0, plusUnsupported.stdout);
    const r2 = plusUnsupported.json?.result;
    assert.equal(
      r2.results.length + r2.omittedFiles,
      r2.totalFiles,
      `P2b-F5c (<dir> + unsupported): results.length=${r2.results.length} + omittedFiles=${r2.omittedFiles} !== totalFiles=${r2.totalFiles}`,
    );
  });
});

// ===========================================================================
// P2b-F6 [MEDIUM] (Section 4 & Stats Telemetry — c80.ts:1171-1174, commands/refs.ts:142,152-157):
// (a) `c80.ts:1171-1174` computes `refsTruncated` without checking
//     `refsRes.truncated === true || (refsRes.omittedCount ?? 0) > 0`, so
//     `c80 stats` records `truncated: false` on batch-omitted `refs` (both
//     all-missing batches and mixed batches with `--no-def` on a 0-ref symbol).
// (b) `buildBatchRefsOutcome` ignores `params.truncated` when `omittedCount === 0`,
//     so Pass 1–3 window trimming emits `BatchRefsResult.truncated === undefined`.
// ===========================================================================
test("P2b-F6a [MEDIUM]: c80 stats records truncated:true for batch-omitted refs (mixed --no-def and all-miss)", async () => {
  await withSandbox("refs-batch-stats-trunc", async (sb) => {
    linkTypescript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/defs.ts": "export function unusedFn(): number { return 0; }\n",
    });

    // Warm daemon so `stats` tracks subsequent commands.
    assert.equal(sb.run(["refs", "src/defs.ts::unusedFn"]).status, 0);

    sb.run(["stats", "--reset"]);
    const miss150 = Array.from(
      { length: 150 },
      (_, i) => `src/missing_long_path_name_${String(i).padStart(3, "0")}.ts::sym`,
    );
    const omittedBatch = sb.run(["refs", ...miss150, "src/defs.ts::unusedFn", "--no-def", "--json"]);
    assert.equal(omittedBatch.status, 0, omittedBatch.stdout);
    assert.ok((omittedBatch.json?.result?.omittedCount ?? 0) > 0, "expected omittedCount > 0");
    assert.equal(omittedBatch.json?.result?.truncated, true);

    const statsAfter = sb.run(["stats", "--recent", "5", "--json"]);
    assert.equal(statsAfter.status, 0, statsAfter.stdout);
    const refsEvents = (statsAfter.json?.result?.recent ?? []).filter((e) => e.command === "refs");
    assert.ok(refsEvents.length >= 1, "expected refs event in stats");
    assert.equal(
      refsEvents[refsEvents.length - 1].truncated,
      true,
      `P2b-F6a: c80 stats recorded truncated=${refsEvents[refsEvents.length - 1].truncated} for refs batch with omittedCount=${omittedBatch.json?.result?.omittedCount}`,
    );
  });
});

test("P2b-F6b [MEDIUM]: batched c80 refs sets BatchRefsResult.truncated = true when Pass 1 trims reference windows (omittedCount === 0)", async () => {
  await withSandbox("refs-batch-pass1-trunc", async (sb) => {
    linkTypescript(sb.ws);
    const uses = Array.from(
      { length: 15 },
      (_, i) => `export function u_${i}(v: number): number { return alpha(v + ${i}) + beta(v + ${i}); }`,
    );
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "commonjs" } }),
      "src/defs.ts": [
        "export function alpha(v: number): number { return v + 1; }",
        "export function beta(v: number): number { return v + 2; }",
      ].join("\n") + "\n",
      "src/uses.ts": ['import { alpha, beta } from "./defs";', "", ...uses].join("\n") + "\n",
    });

    const trimmedBatch = sb.run(["refs", "src/defs.ts::alpha", "src/defs.ts::beta", "--budget", "300", "--json"]);
    assert.equal(trimmedBatch.status, 0, trimmedBatch.stdout);
    assert.ok(
      trimmedBatch.json?.result?.results?.some((it) => it.ok && it.result?.truncated === true),
      "expected Pass 1 to trim windows on at least one item",
    );
    assert.equal(
      trimmedBatch.json?.result?.truncated,
      true,
      `P2b-F6b: BatchRefsResult.truncated was ${trimmedBatch.json?.result?.truncated} despite applyBatchRefsBudget trimming windows`,
    );
  });
});
