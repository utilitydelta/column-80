#!/usr/bin/env node
/**
 * `c80` latency harness. Spawns the built CLI N times and reports the latency
 * that matters to an agent: wall clock per invocation, the CLI's own
 * `meta.coldStartMs` (spawn + bundle load + parse), and the toolchain/query
 * time inside `meta.queryMs`.
 *
 * Usage:
 *   node scripts/c80-bench.mjs [--runs N] [--out <file>] -- <c80 args...>
 * Example:
 *   node scripts/c80-bench.mjs --runs 5 --out bench/p1-ts.json -- verify src/cli/c80.ts --json
 *
 * Run 1 is labelled cold, runs 2..N hot. "Cold" here means the first
 * invocation in this process tree (OS page cache and any toolchain daemon
 * state are likely unwarmed); it does not reset a compiler's own build cache.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const bin = path.join(repo, "dist", "c80.cjs");

const argv = process.argv.slice(2);
let runs = 5;
let out;
let runtimeDir;
let harnessRoot;
let c80Args = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--") {
    c80Args = argv.slice(i + 1);
    break;
  }
  if (a === "--runs") {
    runs = Number(argv[++i]);
    continue;
  }
  if (a === "--out") {
    out = argv[++i];
    continue;
  }
  if (a === "--runtime-dir") {
    runtimeDir = argv[++i];
    continue;
  }
  if (a === "--root") {
    harnessRoot = argv[++i];
    continue;
  }
  throw new Error(`unknown harness argument ${a}`);
}
if (c80Args.length === 0) {
  throw new Error("no c80 arguments; pass them after `--`");
}
if (!Number.isInteger(runs) || runs < 1) {
  throw new Error("--runs must be a positive integer");
}

const daemonCommand = ["warm", "status", "stop"].includes(c80Args[0]);
// A daemon benchmark must not attach to a live workspace daemon. Give it a
// private runtime dir and reap whatever it started.
let createdRuntime = false;
if (daemonCommand && runtimeDir === undefined) {
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80bench-rt-"));
  createdRuntime = true;
}
const rootArgIndex = c80Args.indexOf("--root");
const root = harnessRoot ?? (rootArgIndex >= 0 ? c80Args[rootArgIndex + 1] : repo);
const childEnv = runtimeDir !== undefined ? { ...process.env, C80_RUNTIME_DIR: runtimeDir } : { ...process.env };

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
};
const stats = (values) => ({
  min: Math.min(...values),
  p50: percentile(values, 50),
  p95: percentile(values, 95),
  max: Math.max(...values),
});

const records = [];
for (let run = 1; run <= runs; run++) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [bin, ...c80Args], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: childEnv,
  });
  const wallMs = performance.now() - t0;
  let meta = {};
  let verdict;
  try {
    const env = JSON.parse((res.stdout || "").trim());
    meta = env.meta || {};
    verdict = env.result?.verdict;
  } catch {
    // non-JSON or refused: keep the wall clock, record the status
  }
  records.push({
    run,
    phase: run === 1 ? "cold" : "hot",
    status: res.status,
    wallMs,
    coldStartMs: meta.coldStartMs,
    queryMs: meta.queryMs,
    verdict,
  });
  process.stderr.write(
    `run ${run}/${runs} (${run === 1 ? "cold" : "hot"}) wall=${wallMs.toFixed(1)}ms ` +
      `cli=${meta.coldStartMs ?? "?"}ms query=${meta.queryMs ?? "?"}ms status=${res.status} verdict=${verdict ?? "-"}\n`,
  );
}

const numeric = (values) => values.filter((v) => typeof v === "number");
const statsMaybe = (values) => {
  const nums = numeric(values);
  return nums.length > 0 ? stats(nums) : null;
};
const recordsStats = (subset) => ({
  wallMs: statsMaybe(subset.map((r) => r.wallMs)),
  coldStartMs: statsMaybe(subset.map((r) => r.coldStartMs)),
  queryMs: statsMaybe(subset.map((r) => r.queryMs)),
});

const cold = records[0] ?? null;
const hot = records.slice(1);
const succeeded = records.some((r) => r.status === 0);
const summary = {
  command: ["c80", ...c80Args],
  runs,
  succeeded,
  notes: daemonCommand
    ? "daemon command: run 1 is cold against this runtime dir (may spawn c80d); later runs are hot"
    : "compile/LSP command: run 1 is cold in the OS/toolchain sense; later runs are hot",
  statuses: records.map((r) => ({ run: r.run, phase: r.phase, status: r.status, verdict: r.verdict })),
  cold,
  hot,
  stats: {
    all: recordsStats(records),
    hot: recordsStats(hot),
  },
  records,
};

console.log(JSON.stringify(summary, null, 2));
if (out) {
  const dest = path.resolve(repo, out);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, `${JSON.stringify(summary, null, 2)}\n`);
  console.error(`wrote ${dest}`);
}
// A benchmark where every invocation refused measured a broken command, not a
// latency. Make that visible to a script.
if (!succeeded) {
  process.exitCode = 1;
}

if (daemonCommand) {
  // Reap the daemon this benchmark started, then drop the private runtime dir.
  try {
    spawnSync(process.execPath, [bin, "stop", "--root", root, "--json"], {
      cwd: repo,
      encoding: "utf8",
      timeout: 20000,
      env: childEnv,
    });
  } catch {
    // best effort
  }
  if (createdRuntime) {
    try {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}
