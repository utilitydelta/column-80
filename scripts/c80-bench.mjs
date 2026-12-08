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
const runCwd = process.cwd();
const bin = path.join(repo, "dist", "c80.cjs");

const argv = process.argv.slice(2);
let runs = 5;
let out;
let runtimeDir;
let harnessRoot;
let c80Args = [];

const readFlag = (args, index, flag) => {
  const a = args[index];
  if (a === flag) {
    return { value: args[index + 1], nextIndex: index + 1 };
  }
  if (a.startsWith(`${flag}=`)) {
    return { value: a.slice(flag.length + 1), nextIndex: index };
  }
  return undefined;
};

const requireHarnessValue = (flag, opt, rawArg) => {
  if (opt.value === undefined || opt.value.length === 0 || (rawArg === flag && opt.value.startsWith("--"))) {
    throw new Error(`${flag} needs a non-empty value`);
  }
  return opt.value;
};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--") {
    c80Args = argv.slice(i + 1);
    break;
  }
  let opt = readFlag(argv, i, "--runs");
  if (opt !== undefined) {
    const raw = requireHarnessValue("--runs", opt, a);
    runs = Number(raw);
    i = opt.nextIndex;
    continue;
  }
  opt = readFlag(argv, i, "--out");
  if (opt !== undefined) {
    out = requireHarnessValue("--out", opt, a);
    i = opt.nextIndex;
    continue;
  }
  opt = readFlag(argv, i, "--runtime-dir");
  if (opt !== undefined) {
    runtimeDir = path.resolve(runCwd, requireHarnessValue("--runtime-dir", opt, a));
    i = opt.nextIndex;
    continue;
  }
  opt = readFlag(argv, i, "--root");
  if (opt !== undefined) {
    harnessRoot = requireHarnessValue("--root", opt, a);
    i = opt.nextIndex;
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

const subcommand = c80Args[0];
const usesDaemon =
  ["warm", "status", "stop", "shape"].includes(subcommand) ||
  (subcommand === "verify" && c80Args.includes("--remediate"));
const expectJson = c80Args.includes("--json");

// Any benchmark that may spawn `c80d` must not attach to a live workspace
// daemon. Give it a private 0700 runtime dir and reap every daemon it started.
let createdRuntime = false;
if (usesDaemon && runtimeDir === undefined) {
  runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80bench-rt-")));
  try {
    fs.chmodSync(runtimeDir, 0o700);
  } catch {
    // Windows ignores POSIX mode
  }
  createdRuntime = true;
}

const canonicalRoot = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const repoRootFor = (startPath) => {
  let dir = canonicalRoot(startPath);
  try {
    if (fs.statSync(dir).isFile()) {
      dir = path.dirname(dir);
    }
  } catch {
    dir = path.dirname(dir);
  }
  const startDir = dir;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return startDir;
    }
    dir = parent;
  }
};

const findArgValue = (args, flag) => {
  for (let i = 0; i < args.length; i++) {
    const opt = readFlag(args, i, flag);
    if (opt !== undefined && typeof opt.value === "string" && opt.value.length > 0) {
      return opt.value;
    }
  }
  return undefined;
};

const findVerifyPositional = (args) => {
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--wait-ready") {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      continue;
    }
    return a;
  }
  return undefined;
};

const stopRoots = new Set();
const addStopTarget = (targetPath) => {
  const resolved = canonicalRoot(targetPath);
  const baseDir = (() => {
    try {
      return fs.statSync(resolved).isFile() ? path.dirname(resolved) : resolved;
    } catch {
      return resolved;
    }
  })();
  stopRoots.add(baseDir);
  stopRoots.add(repoRootFor(resolved));
};

addStopTarget(runCwd);
if (harnessRoot !== undefined) {
  addStopTarget(path.resolve(runCwd, harnessRoot));
}
const c80Root = findArgValue(c80Args, "--root");
if (c80Root !== undefined) {
  addStopTarget(path.resolve(runCwd, c80Root));
}
const explicitFile =
  findArgValue(c80Args, "--file") ?? (subcommand === "verify" ? findVerifyPositional(c80Args) : undefined);
if (explicitFile !== undefined) {
  addStopTarget(path.resolve(runCwd, explicitFile));
}
const childEnv = runtimeDir !== undefined ? { ...process.env, C80_RUNTIME_DIR: runtimeDir } : { ...process.env };

const isProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err?.code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0) {
        const state = stat.slice(close + 1).trimStart()[0];
        if (state === "Z" || state === "X") {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  return true;
};

const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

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
const runMetaFlags = [];
try {
  for (let run = 1; run <= runs; run++) {
    const t0 = performance.now();
    const res = spawnSync(process.execPath, [bin, ...c80Args], {
      cwd: runCwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      env: childEnv,
    });
    const wallMs = performance.now() - t0;
    const stdoutTrimmed = (res.stdout || "").trim();
    let meta = {};
    let verdict;
    try {
      const env = JSON.parse(stdoutTrimmed);
      meta = env.meta || {};
      verdict = env.result?.verdict;
      if (typeof meta.workspaceRoot === "string" && meta.workspaceRoot.length > 0) {
        addStopTarget(meta.workspaceRoot);
      }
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
    runMetaFlags.push({ hasOutput: stdoutTrimmed.length > 0 });
    process.stderr.write(
      `run ${run}/${runs} (${run === 1 ? "cold" : "hot"}) wall=${wallMs.toFixed(1)}ms ` +
        `cli=${meta.coldStartMs ?? "?"}ms query=${meta.queryMs ?? "?"}ms status=${res.status} verdict=${verdict ?? "-"}\n`,
    );
  }
} finally {
  if (usesDaemon) {
    // Reap every daemon this benchmark may have started, then drop our private runtime dir.
    for (const root of stopRoots) {
      try {
        spawnSync(process.execPath, [bin, "stop", "--root", root, "--json"], {
          cwd: runCwd,
          encoding: "utf8",
          timeout: 20000,
          env: childEnv,
        });
      } catch {
        // best effort
      }
    }
    if (createdRuntime && runtimeDir !== undefined) {
      // Fallback: if any lock dir survived inside our private runtime dir,
      // signal its PID and wait briefly for exit before removing the directory.
      const fallbackPids = [];
      try {
        for (const entry of fs.readdirSync(runtimeDir, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.endsWith(".lock")) {
            try {
              const pid = Number(fs.readFileSync(path.join(runtimeDir, entry.name, "pid"), "utf8").trim());
              if (Number.isInteger(pid) && pid > 0) {
                process.kill(pid, "SIGTERM");
                fallbackPids.push(pid);
              }
            } catch {
              // already gone
            }
          }
        }
      } catch {
        // best effort
      }
      if (fallbackPids.length > 0) {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && fallbackPids.some(isProcessAlive)) {
          sleepSync(50);
        }
      }
      try {
        fs.rmSync(runtimeDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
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
// `verify` exit 1 (`verdict: "errors"`) is a valid measured run (compiler found
// diagnostics, not a CLI refusal or crash). Require parsed `verdict === "errors"`
// when `--json` was requested, and non-empty stdout when non-JSON, so Node load
// crashes (exit 1, empty stdout) are never misreported as succeeded.
const isValidRun = (r, index) =>
  r.status === 0 ||
  (subcommand === "verify" &&
    r.status === 1 &&
    (expectJson ? r.verdict === "errors" : runMetaFlags[index]?.hasOutput === true));
const succeeded = records.some(isValidRun);
const summary = {
  command: ["c80", ...c80Args],
  runs,
  succeeded,
  notes: usesDaemon
    ? "daemon-backed command: run 1 is cold against an isolated runtime dir (may spawn c80d); later runs are hot"
    : "compile command: run 1 is cold in the OS/toolchain sense; later runs are hot",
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
  const dest = path.resolve(runCwd, out);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, `${JSON.stringify(summary, null, 2)}\n`);
  console.error(`wrote ${dest}`);
}
// A benchmark where every invocation refused measured a broken command, not a
// latency. Make that visible to a script.
if (!succeeded) {
  process.exitCode = 1;
}
