"use strict";

// Blind Oracle contract tests for session-v85 Phase 2 (`c80 stats`):
//   1. Pure contract (`src/cli/statsCore.ts`): `resolveActorId(env)` priority
//      ladder, whitespace skipping, trimming, 96-char cap, and `parseSinceArg`
//      durations (`s`/`m`/`h`/`d`) + ISO-8601 timestamps + invalid rejection.
//   2. Pure contract (`src/cli/statsCore.ts`): `MAX_STATS_EVENTS === 50_000`,
//      `SessionStatsLog` bounded ring buffer wraparound with exact monotonic
//      aggregates across evicted events, target/actor sanitization, `actor` /
//      `sinceMs` / `recent` filtering, and atomic `reset`.
//   3. CLI E2E (`dist/c80.cjs`): non-spawning guarantees for `c80 stats` and
//      plain `c80 verify` when `c80d` is stopped; recording plain `c80 verify`
//      (exit 0 ok + exit 1 diagnostics) when `c80d` is warm WITHOUT spawning
//      any LSP extractor; and strictly zero disk persistence.
//   4. CLI E2E: recorded commands (`warm`, `outline`, `body`, `pack`, `shape`,
//      `callers`, `verify`) vs non-recorded commands (`stats`, `status`,
//      `skill`, `--version`, `--help`, `stop`), error recording (`errorCalls`
//      + `byErrorCode`), exact `outBytes` & `shellCapExceeded` (> 10,240 B),
//      `batchCount`, target sanitization (`<= 160` chars, workspace-relative),
//      and zero source-body / env-secret leakage.
//   5. CLI E2E: multi-actor attribution across sequential & parallel subagents
//      sharing one detached `c80d` (`C80_AGENT_ID`, `ANTIGRAVITY_CONVERSATION_ID`,
//      `CLAUDE_CODE_SESSION_ID`, `"local"`), `--actor` filtering, `--root` from
//      external cwd, and compact scannable text output.
//   6. CLI E2E: `--since`, `--recent`, atomic `--reset` (full & filtered),
//      usage validation (exit 2 `usage`, non-spawning & non-recording), and
//      clean in-memory wipe on `c80 stop` and `C80_IDLE_MS` idle reap.
//
// Frozen Phase 2 API & Wire Contract pinned by this oracle (from
// session-v85/goal.md Section 5):
//
//   src/cli/statsCore.ts exports:
//     - MAX_STATS_EVENTS = 50_000
//     - resolveActorId(env?: Record<string, string | undefined>): string
//     - parseSinceArg(raw: string, nowMs?: number): number | null
//     - class SessionStatsLog {
//         constructor(maxEvents?: number, nowMs?: number);
//         record(event: StatEventInput): StatEvent;
//         snapshot(query?: { actor?: string; sinceMs?: number; recent?: number }): StatsSnapshot;
//         reset(query?: { actor?: string; sinceMs?: number; recent?: number }, nowMs?: number): StatsSnapshot;
//       }
//
//   Wire shapes (`StatEvent`, `StatBucket`, `ActorStatBucket`, `StatsResult`):
//     - StatBucket: { calls, okCalls, errorCalls, diagnosticsCalls,
//                     totalOutputBytes, shellTruncatedCalls, totalQueryMs }
//     - ActorStatBucket: StatBucket & { byCommand: Record<string, number> }
//     - StatsSnapshot: {
//         statsSince: string (ISO-8601 UTC),
//         totalCalls, okCalls, errorCalls, diagnosticsCalls,
//         totalOutputBytes, shellTruncatedCalls, totalQueryMs,
//         droppedEvents, retainedEvents,
//         byCommand: Record<string, StatBucket>,
//         byLanguage: Record<string, StatBucket>,
//         byActor: Record<string, ActorStatBucket>,
//         byErrorCode: Record<string, number>,
//         recent?: StatEvent[],   // chronological (oldest -> newest), omitted/empty unless recent > 0
//         reset?: boolean,        // true only on --reset / reset()
//       }
//     - StatsResult (CLI `c80 stats --json` `envelope.result`):
//         running: boolean, socketPath: string, pid?: number, uptimeMs?: number,
//         statsSince?: string (present when running: true),
//         plus all aggregate counters/maps (zeroed & `{}` when running: false).
//     - Outcome partition (okCalls + diagnosticsCalls + errorCalls === totalCalls):
//         exitCode === 1 -> diagnosticsCalls
//         exitCode === 0 && ok === true -> okCalls
//         otherwise -> errorCalls (+ byErrorCode[errorCode] when errorCode non-empty)
//
// Isolation: every CLI/daemon test uses a fresh 0700 C80_RUNTIME_DIR under
// os.tmpdir() with short socket path (< 100 bytes), scrubs all 6 actor env vars
// before applying per-call envExtra, stops any spawned c80d in finally, removes
// temp dirs, and reaps any tracked PIDs in test.after.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const SHELL_CAP_BYTES = 10_240;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// ---------------------------------------------------------------------------
// Lazy TS core bundler: allows CLI E2E tests to run and report exact red/green
// status even before src/cli/statsCore.ts exists on disk.
// ---------------------------------------------------------------------------

let statsCoreState = null;

function getStatsCore() {
  if (statsCoreState === null) {
    const entryTag = "c80-v85-p2-oracle";
    try {
      const { mod, cleanup } = bundleCore(
        entryTag,
        [
          'export { MAX_STATS_EVENTS, resolveActorId, parseSinceArg, SessionStatsLog } from "../src/cli/statsCore";',
        ].join("\n") + "\n",
      );
      statsCoreState = { mod, cleanup, error: null };
    } catch (err) {
      fs.rmSync(path.join(__dirname, `.${entryTag}.entry.ts`), { force: true });
      fs.rmSync(path.join(__dirname, `.${entryTag}.bundle.cjs`), { force: true });
      statsCoreState = { mod: null, cleanup: () => {}, error: err };
    }
  }
  if (statsCoreState.error !== null) {
    assert.fail(`src/cli/statsCore.ts unavailable: ${statsCoreState.error.message}`);
  }
  return statsCoreState.mod;
}

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs.
// ---------------------------------------------------------------------------

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `repo typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function walkRelativePaths(root, { ignoreDirs = new Set() } = {}) {
  const out = [];
  const visit = (dir, prefix) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory() && ignoreDirs.has(ent.name)) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      out.push(rel);
      if (ent.isDirectory()) {
        visit(path.join(dir, ent.name), rel);
      }
    }
  };
  if (fs.existsSync(root)) {
    visit(root, "");
  }
  return out.sort();
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, unsetIdleMs = false, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: PATH_WITH_BIN,
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "600000",
    };
    // Always scrub ambient host actor env vars so tests control actor attribution deterministically.
    for (const key of ACTOR_ENV_VARS) {
      delete env[key];
    }
    if (unsetIdleMs) {
      delete env.C80_IDLE_MS;
    }
    for (const [k, v] of Object.entries(envExtra)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }

    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(
          new Error(
            `c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        const trimmed = stdout.trim();
        if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
          parseError = new Error(`stdout is not a single JSON object: ${JSON.stringify(stdout)}`);
        } else {
          try {
            json = JSON.parse(trimmed);
          } catch (err) {
            parseError = err;
          }
        }
      }
      resolve({ status, signal, stdout, stderr, json, parseError });
    });
  });
}

function recordDaemonPidSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return null;
  try {
    const env = { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" };
    for (const key of ACTOR_ENV_VARS) delete env[key];
    const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const parsed = JSON.parse((res.stdout || "").trim());
      if (parsed && parsed.result && Number.isInteger(parsed.result.pid)) {
        trackedPids.add(parsed.result.pid);
        return parsed.result.pid;
      }
    }
  } catch {
    // best-effort pid tracking
  }
  return null;
}

function stopDaemonSync(root, runtimeDir) {
  recordDaemonPidSync(root, runtimeDir);
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    const env = { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" };
    for (const key of ACTOR_ENV_VARS) delete env[key];
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best-effort shutdown; test.after kills tracked pids
  }
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    recordDaemonPidSync(r, sb.runtimeDir);
    if (fs.existsSync(r)) {
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 15000,
        });
      } catch {
        stopDaemonSync(r, sb.runtimeDir);
      }
    }
  }

  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  for (const d of sb.extraDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

async function withIsolatedWorkspace(tag, fn) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN} (run npm run build:cli)`);
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85p2-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "c80d.sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`,
  );
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85p2-${tag}-w-`)));
  initGitRepo(ws);
  const sb = { runtimeDir, ws, extraRoots: [], extraDirs: [] };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await cleanupSandbox(sb);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  await sleep(50);
  if (statsCoreState !== null) {
    statsCoreState.cleanup();
  }
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Shared assertion & fixture helpers
// ---------------------------------------------------------------------------

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: JSON envelope must be an object`);
  assert.strictEqual(
    res.json.command,
    expectedCommand,
    `${label}: envelope.command must be ${JSON.stringify(expectedCommand)}, got ${JSON.stringify(res.json.command)}`,
  );
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be an object`);
  assert.strictEqual(typeof res.json.meta.workspaceRoot, "string", `${label}: meta.workspaceRoot must be string`);
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: meta.warnings must be array`);
}

function assertStoppedStatsResult(r, expectedSocketPath, label) {
  assert.strictEqual(r.running, false, `${label}: running must be false`);
  assert.strictEqual(r.socketPath, expectedSocketPath, `${label}: socketPath mismatch`);
  assert.strictEqual(r.totalCalls, 0, `${label}: totalCalls must be 0`);
  assert.strictEqual(r.okCalls, 0, `${label}: okCalls must be 0`);
  assert.strictEqual(r.errorCalls, 0, `${label}: errorCalls must be 0`);
  assert.strictEqual(r.diagnosticsCalls, 0, `${label}: diagnosticsCalls must be 0`);
  assert.strictEqual(r.totalOutputBytes, 0, `${label}: totalOutputBytes must be 0`);
  assert.strictEqual(r.shellTruncatedCalls, 0, `${label}: shellTruncatedCalls must be 0`);
  assert.strictEqual(r.totalQueryMs, 0, `${label}: totalQueryMs must be 0`);
  assert.strictEqual(r.droppedEvents, 0, `${label}: droppedEvents must be 0`);
  assert.strictEqual(r.retainedEvents, 0, `${label}: retainedEvents must be 0`);
  assert.deepStrictEqual(r.byCommand, {}, `${label}: byCommand must be {}`);
  assert.deepStrictEqual(r.byLanguage, {}, `${label}: byLanguage must be {}`);
  assert.deepStrictEqual(r.byActor, {}, `${label}: byActor must be {}`);
  assert.deepStrictEqual(r.byErrorCode, {}, `${label}: byErrorCode must be {}`);
  assert.ok(r.recent === undefined || (Array.isArray(r.recent) && r.recent.length === 0), `${label}: recent must be empty/omitted`);
}

function assertEmptyBucketedTotals(r, label) {
  assert.strictEqual(r.totalCalls, 0, `${label}: totalCalls must be 0`);
  assert.strictEqual(r.okCalls, 0, `${label}: okCalls must be 0`);
  assert.strictEqual(r.errorCalls, 0, `${label}: errorCalls must be 0`);
  assert.strictEqual(r.diagnosticsCalls, 0, `${label}: diagnosticsCalls must be 0`);
  assert.strictEqual(r.totalOutputBytes, 0, `${label}: totalOutputBytes must be 0`);
  assert.strictEqual(r.shellTruncatedCalls, 0, `${label}: shellTruncatedCalls must be 0`);
  assert.strictEqual(r.totalQueryMs, 0, `${label}: totalQueryMs must be 0`);
  assert.deepStrictEqual(r.byCommand, {}, `${label}: byCommand must be {}`);
  assert.deepStrictEqual(r.byLanguage, {}, `${label}: byLanguage must be {}`);
  assert.deepStrictEqual(r.byActor, {}, `${label}: byActor must be {}`);
  assert.deepStrictEqual(r.byErrorCode, {}, `${label}: byErrorCode must be {}`);
}

/** Build a small clean TypeScript workspace suitable for fast real CLI tests. */
function seedTsWorkspace(ws, { includeBigFile = false, bodySecret = "BODY_SECRET_991122" } = {}) {
  linkTypeScript(ws);
  const files = {
    "tsconfig.json": JSON.stringify(
      {
        compilerOptions: {
          target: "ES2020",
          module: "commonjs",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
    "src/helper.ts": [
      "/** Formats a numeric total into a currency label. */",
      "export function formatAmount(cents: number): string {",
      '  return `$${(cents / 100).toFixed(2)}`;',
      "}",
      "",
    ].join("\n"),
    "src/app.ts": [
      'import { formatAmount } from "./helper";',
      "",
      "export interface OrderSummary {",
      "  orderId: string;",
      "  totalCents: number;",
      "  formatted: string;",
      "}",
      "",
      "/** Computes total cents for an order line list. */",
      "export function computeTotal(prices: number[]): number {",
      `  const sentinel = ${JSON.stringify(bodySecret)};`,
      "  void sentinel;",
      "  return prices.reduce((acc, p) => acc + p, 0);",
      "}",
      "",
      "/** Builds a formatted summary for an order. */",
      "export function buildOrderSummary(orderId: string, prices: number[]): OrderSummary {",
      "  const totalCents = computeTotal(prices);",
      "  return { orderId, totalCents, formatted: formatAmount(totalCents) };",
      "}",
      "",
    ].join("\n"),
  };

  if (includeBigFile) {
    const bigLines = [];
    for (let i = 0; i < 160; i += 1) {
      const idx = String(i).padStart(3, "0");
      bigLines.push(
        `/** Processes batch stage ${idx} with deterministic routing, replay window validation, and bounded buffer accounting across active partitions. */`,
      );
      bigLines.push(
        `export function processBigStage_${idx}(inputCount: number, partitionKey: string, sequenceTag: string): number {`,
      );
      bigLines.push(`  return inputCount + partitionKey.length + sequenceTag.length + ${i};`);
      bigLines.push("}");
      bigLines.push("");
    }
    files["src/big.ts"] = bigLines.join("\n");
  }

  writeFiles(ws, files);
}

/** Compute expected aggregate fields from a list of synthetic StatEventInput rows. */
function computeExpectedAggregates(events) {
  const expected = {
    totalCalls: 0,
    okCalls: 0,
    errorCalls: 0,
    diagnosticsCalls: 0,
    totalOutputBytes: 0,
    shellTruncatedCalls: 0,
    totalQueryMs: 0,
    byCommand: {},
    byLanguage: {},
    byActor: {},
    byErrorCode: {},
  };

  const addBucket = (map, key, ev, isActor) => {
    if (!map[key]) {
      map[key] = isActor
        ? {
            calls: 0,
            okCalls: 0,
            errorCalls: 0,
            diagnosticsCalls: 0,
            totalOutputBytes: 0,
            shellTruncatedCalls: 0,
            totalQueryMs: 0,
            byCommand: {},
          }
        : {
            calls: 0,
            okCalls: 0,
            errorCalls: 0,
            diagnosticsCalls: 0,
            totalOutputBytes: 0,
            shellTruncatedCalls: 0,
            totalQueryMs: 0,
          };
    }
    const b = map[key];
    b.calls += 1;
    if (ev.exitCode === 1) {
      b.diagnosticsCalls += 1;
    } else if (ev.exitCode === 0 && ev.ok === true) {
      b.okCalls += 1;
    } else {
      b.errorCalls += 1;
    }
    b.totalOutputBytes += ev.outBytes;
    if (ev.shellCapExceeded) b.shellTruncatedCalls += 1;
    b.totalQueryMs += ev.queryMs;
    if (isActor) {
      b.byCommand[ev.command] = (b.byCommand[ev.command] || 0) + 1;
    }
  };

  for (const ev of events) {
    expected.totalCalls += 1;
    if (ev.exitCode === 1) {
      expected.diagnosticsCalls += 1;
    } else if (ev.exitCode === 0 && ev.ok === true) {
      expected.okCalls += 1;
    } else {
      expected.errorCalls += 1;
    }
    expected.totalOutputBytes += ev.outBytes;
    if (ev.shellCapExceeded) expected.shellTruncatedCalls += 1;
    expected.totalQueryMs += ev.queryMs;

    addBucket(expected.byCommand, ev.command, ev, false);
    if (typeof ev.languageId === "string" && ev.languageId.length > 0) {
      addBucket(expected.byLanguage, ev.languageId, ev, false);
    }
    addBucket(expected.byActor, ev.actor, ev, true);
    if (typeof ev.errorCode === "string" && ev.errorCode.length > 0) {
      expected.byErrorCode[ev.errorCode] = (expected.byErrorCode[ev.errorCode] || 0) + 1;
    }
  }
  return expected;
}

// ===========================================================================
// SECTION 1: Pure Contract — resolveActorId(env) & parseSinceArg(raw, nowMs?)
// ===========================================================================

test("Section 1.1: resolveActorId enforces exact 6-var priority ladder, trims, skips blanks, falls back to 'local', and caps at 96 chars", () => {
  const { resolveActorId } = getStatsCore();
  assert.strictEqual(typeof resolveActorId, "function", "resolveActorId must be exported");

  const ascii96 = "a".repeat(96);
  const ascii97 = "b".repeat(97);
  const ascii150 = "c".repeat(150);

  const cases = [
    { name: "empty env -> local", env: {}, expected: "local" },
    {
      name: "all 6 vars empty or whitespace -> local",
      env: {
        C80_AGENT_ID: "",
        ANTIGRAVITY_CONVERSATION_ID: "   ",
        CLAUDE_CODE_SESSION_ID: "\t\n ",
        CLAUDE_SESSION_ID: "",
        CODEX_THREAD_ID: " ",
        OPENCODE_SESSION_ID: "\r\n",
      },
      expected: "local",
    },
    {
      name: "priority 1: C80_AGENT_ID beats all others",
      env: {
        C80_AGENT_ID: "agent-explicit",
        ANTIGRAVITY_CONVERSATION_ID: "ag-1",
        CLAUDE_CODE_SESSION_ID: "cc-1",
        CLAUDE_SESSION_ID: "cs-1",
        CODEX_THREAD_ID: "cx-1",
        OPENCODE_SESSION_ID: "oc-1",
      },
      expected: "agent-explicit",
    },
    {
      name: "priority 2: ANTIGRAVITY_CONVERSATION_ID wins when C80_AGENT_ID blank",
      env: {
        C80_AGENT_ID: "   ",
        ANTIGRAVITY_CONVERSATION_ID: "ag-conv-42",
        CLAUDE_CODE_SESSION_ID: "cc-1",
        CLAUDE_SESSION_ID: "cs-1",
        CODEX_THREAD_ID: "cx-1",
        OPENCODE_SESSION_ID: "oc-1",
      },
      expected: "ag-conv-42",
    },
    {
      name: "priority 3: CLAUDE_CODE_SESSION_ID wins when top 2 blank/unset",
      env: {
        ANTIGRAVITY_CONVERSATION_ID: "",
        CLAUDE_CODE_SESSION_ID: "claude-code-77",
        CLAUDE_SESSION_ID: "cs-1",
        CODEX_THREAD_ID: "cx-1",
        OPENCODE_SESSION_ID: "oc-1",
      },
      expected: "claude-code-77",
    },
    {
      name: "priority 4: CLAUDE_SESSION_ID wins when top 3 blank/unset",
      env: {
        CLAUDE_CODE_SESSION_ID: "\t",
        CLAUDE_SESSION_ID: "claude-sess-88",
        CODEX_THREAD_ID: "cx-1",
        OPENCODE_SESSION_ID: "oc-1",
      },
      expected: "claude-sess-88",
    },
    {
      name: "priority 5: CODEX_THREAD_ID wins when top 4 blank/unset",
      env: {
        CLAUDE_SESSION_ID: "  ",
        CODEX_THREAD_ID: "codex-thread-99",
        OPENCODE_SESSION_ID: "oc-1",
      },
      expected: "codex-thread-99",
    },
    {
      name: "priority 6: OPENCODE_SESSION_ID wins when top 5 blank/unset",
      env: {
        CODEX_THREAD_ID: "",
        OPENCODE_SESSION_ID: "opencode-sess-101",
      },
      expected: "opencode-sess-101",
    },
    {
      name: "trims leading/trailing spaces, tabs, and newlines",
      env: { C80_AGENT_ID: " \t sub-worker-3 \r\n " },
      expected: "sub-worker-3",
    },
    {
      name: "exact 96-char id is preserved untouched",
      env: { C80_AGENT_ID: ascii96 },
      expected: ascii96,
    },
    {
      name: "97-char id is capped to exact 96 chars",
      env: { C80_AGENT_ID: ascii97 },
      expected: ascii97.slice(0, 96),
    },
    {
      name: "whitespace is trimmed BEFORE 96-char cap",
      env: { C80_AGENT_ID: `    ${ascii150}    ` },
      expected: ascii150.slice(0, 96),
    },
  ];

  for (const row of cases) {
    const got = resolveActorId(row.env);
    assert.strictEqual(
      got,
      row.expected,
      `row "${row.name}": expected ${JSON.stringify(row.expected)}, got ${JSON.stringify(got)}`,
    );
    assert.ok(got.length <= 96, `row "${row.name}": length ${got.length} exceeds 96`);
  }

  // Surrogate pair crossing the 96-char boundary: must stay <= 96 code units and preserve prefix.
  const emojiAtBoundary = `${"x".repeat(95)}🚀tail`;
  const emojiOut = resolveActorId({ C80_AGENT_ID: emojiAtBoundary });
  assert.ok(
    emojiOut.length > 0 && emojiOut.length <= 96,
    `surrogate-boundary actor must be 1..96 chars, got length=${emojiOut.length}: ${JSON.stringify(emojiOut)}`,
  );
  assert.ok(
    emojiOut.startsWith("x".repeat(95)),
    `surrogate-boundary actor must keep leading 95-char prefix, got ${JSON.stringify(emojiOut)}`,
  );
});

test("Section 1.2: parseSinceArg accepts valid relative durations (s/m/h/d) and ISO-8601 timestamps", () => {
  const { parseSinceArg } = getStatsCore();
  assert.strictEqual(typeof parseSinceArg, "function", "parseSinceArg must be exported");

  const NOW_MS = Date.parse("2026-12-09T12:00:00.000Z");

  const validCases = [
    { name: "90s duration", raw: "90s", expected: NOW_MS - 90_000 },
    { name: "30m duration", raw: "30m", expected: NOW_MS - 30 * 60_000 },
    { name: "2h duration", raw: "2h", expected: NOW_MS - 2 * 3_600_000 },
    { name: "1d duration", raw: "1d", expected: NOW_MS - 86_400_000 },
    { name: "trimmed duration with spaces", raw: "  45s  ", expected: NOW_MS - 45_000 },
    {
      name: "ISO-8601 UTC Z",
      raw: "2026-12-09T10:30:00Z",
      expected: Date.parse("2026-12-09T10:30:00Z"),
    },
    {
      name: "ISO-8601 UTC with fractional ms",
      raw: "2026-12-09T10:30:00.250Z",
      expected: Date.parse("2026-12-09T10:30:00.250Z"),
    },
    {
      name: "ISO-8601 positive timezone offset (+02:00)",
      raw: "2026-12-09T12:30:00+02:00",
      expected: Date.parse("2026-12-09T10:30:00Z"),
    },
    {
      name: "ISO-8601 negative timezone offset (-05:00)",
      raw: "2026-12-09T05:30:00-05:00",
      expected: Date.parse("2026-12-09T10:30:00Z"),
    },
    {
      name: "trimmed ISO-8601 timestamp",
      raw: " 2026-12-09T10:30:00Z ",
      expected: Date.parse("2026-12-09T10:30:00Z"),
    },
  ];

  for (const row of validCases) {
    const got = parseSinceArg(row.raw, NOW_MS);
    assert.strictEqual(
      got,
      row.expected,
      `valid row "${row.name}" (${JSON.stringify(row.raw)}): expected ${row.expected}, got ${JSON.stringify(got)}`,
    );
  }
});

test("Section 1.3: parseSinceArg rejects empty, zero, negative, fractional, unknown-unit, and non-date inputs with null", () => {
  const { parseSinceArg } = getStatsCore();
  const NOW_MS = Date.parse("2026-12-09T12:00:00.000Z");

  const invalidCases = [
    { name: "empty string", raw: "" },
    { name: "whitespace only", raw: "   " },
    { name: "zero seconds", raw: "0s" },
    { name: "zero minutes", raw: "0m" },
    { name: "zero hours", raw: "0h" },
    { name: "zero days", raw: "0d" },
    { name: "negative minutes", raw: "-5m" },
    { name: "negative seconds", raw: "-10s" },
    { name: "fractional duration", raw: "1.5h" },
    { name: "unknown unit x", raw: "10x" },
    { name: "unsupported unit w", raw: "2w" },
    { name: "bare integer without unit", raw: "10" },
    { name: "plain words", raw: "not-a-date" },
    { name: "bogus literal", raw: "bogus" },
    { name: "NaN literal", raw: "NaN" },
    { name: "Infinity literal", raw: "Infinity" },
    { name: "impossible ISO month/day", raw: "2026-99-99T00:00:00Z" },
  ];

  for (const row of invalidCases) {
    const got = parseSinceArg(row.raw, NOW_MS);
    assert.strictEqual(
      got,
      null,
      `invalid row "${row.name}" (${JSON.stringify(row.raw)}): expected null, got ${JSON.stringify(got)}`,
    );
  }
});

// ===========================================================================
// SECTION 2: Pure Contract — SessionStatsLog Ring Buffer, Aggregates & Reset
// ===========================================================================

test("Section 2.1: MAX_STATS_EVENTS is 50_000 and fresh SessionStatsLog reports exact zeroed initial snapshot", () => {
  const { MAX_STATS_EVENTS, SessionStatsLog } = getStatsCore();
  assert.strictEqual(
    MAX_STATS_EVENTS,
    50_000,
    `MAX_STATS_EVENTS must be 50_000, got ${JSON.stringify(MAX_STATS_EVENTS)}`,
  );

  const T0 = Date.parse("2026-12-09T10:00:00.000Z");
  const log = new SessionStatsLog(MAX_STATS_EVENTS, T0);
  const snap = log.snapshot();

  assert.strictEqual(snap.statsSince, "2026-12-09T10:00:00.000Z");
  assert.strictEqual(snap.droppedEvents, 0);
  assert.strictEqual(snap.retainedEvents, 0);
  assertEmptyBucketedTotals(snap, "empty SessionStatsLog");
  assert.ok(snap.recent === undefined || (Array.isArray(snap.recent) && snap.recent.length === 0));
  assert.ok(snap.reset === undefined || snap.reset === false);
});

test("Section 2.2: SessionStatsLog ring buffer wraparound (25 events into cap=10) preserves exact monotonic aggregates, evicts 15 oldest, and sanitizes targets/actors", () => {
  const { SessionStatsLog } = getStatsCore();
  const T0 = Date.parse("2026-12-09T10:00:00.000Z");
  const log = new SessionStatsLog(10, T0);

  const actors = ["coord-main", "sub-a", "sub-b"];
  const commands = ["outline", "body", "pack", "shape", "callers", "verify", "warm"];
  const languages = ["typescript", "rust", "go", undefined];

  const pushedInputs = [];
  for (let i = 0; i < 25; i += 1) {
    const actor = actors[i % actors.length];
    const command = commands[i % commands.length];
    const languageId = languages[i % languages.length];

    let ok = true;
    let exitCode = 0;
    let errorCode;
    if (i % 7 === 3) {
      // verify diagnostics (exit 1)
      ok = true;
      exitCode = 1;
    } else if (i % 6 === 5) {
      // refusal error (exit 2)
      ok = false;
      exitCode = 2;
      errorCode = i % 12 === 5 ? "not-found" : "ambiguous-symbol";
    }

    // Exercise exact 10,240 vs 10,241 shell-cap boundary + larger values.
    let outBytes;
    if (i === 18) {
      outBytes = 10_240; // exact cap: NOT exceeded
    } else if (i === 19) {
      outBytes = 10_241; // 1 byte over cap: EXCEEDED
    } else if (i % 5 === 0) {
      outBytes = 12_500 + i * 100;
    } else {
      outBytes = 500 + i * 73;
    }
    const shellCapExceeded = outBytes > SHELL_CAP_BYTES;
    const queryMs = 15 + i * 11;
    const target =
      i === 24
        ? `src/${"very_long_segment_".repeat(12)}file.ts\nconst SECRET = "leak";`
        : `src/mod_${i}.ts`;

    const input = {
      ts: T0 + i * 1000,
      actor,
      command,
      ...(languageId !== undefined ? { languageId } : {}),
      target,
      ok,
      exitCode,
      ...(errorCode !== undefined ? { errorCode } : {}),
      queryMs,
      outBytes,
      batchCount: i % 4 === 0 ? 2 : 1,
      truncated: i % 3 === 0,
      shellCapExceeded,
    };
    pushedInputs.push(input);
    log.record(input);
  }

  const expectedAll = computeExpectedAggregates(pushedInputs);
  assert.strictEqual(expectedAll.totalCalls, 25, "rig sanity: 25 events pushed");
  assert.ok(expectedAll.okCalls > 0 && expectedAll.errorCalls > 0 && expectedAll.diagnosticsCalls > 0, "rig sanity: all 3 outcome buckets non-zero");
  assert.ok(expectedAll.shellTruncatedCalls > 0, "rig sanity: shellTruncatedCalls > 0");

  // 1. Unfiltered snapshot must match EXACT monotonic aggregates across all 25 events.
  const snap = log.snapshot();
  assert.strictEqual(snap.statsSince, "2026-12-09T10:00:00.000Z");
  assert.strictEqual(snap.droppedEvents, 15, "15 oldest events must be counted as droppedEvents");
  assert.strictEqual(snap.retainedEvents, 10, "ring buffer must retain exactly cap=10 events");
  assert.strictEqual(snap.totalCalls, expectedAll.totalCalls);
  assert.strictEqual(snap.okCalls, expectedAll.okCalls);
  assert.strictEqual(snap.errorCalls, expectedAll.errorCalls);
  assert.strictEqual(snap.diagnosticsCalls, expectedAll.diagnosticsCalls);
  assert.strictEqual(
    snap.okCalls + snap.errorCalls + snap.diagnosticsCalls,
    snap.totalCalls,
    "outcome counters must partition totalCalls",
  );
  assert.strictEqual(snap.totalOutputBytes, expectedAll.totalOutputBytes);
  assert.strictEqual(snap.shellTruncatedCalls, expectedAll.shellTruncatedCalls);
  assert.strictEqual(snap.totalQueryMs, expectedAll.totalQueryMs);
  assert.deepStrictEqual(snap.byCommand, expectedAll.byCommand);
  assert.deepStrictEqual(snap.byLanguage, expectedAll.byLanguage);
  assert.ok(!("undefined" in snap.byLanguage), "events without languageId must not create 'undefined' key");
  assert.deepStrictEqual(snap.byActor, expectedAll.byActor);
  assert.deepStrictEqual(snap.byErrorCode, expectedAll.byErrorCode);
  assert.ok(snap.recent === undefined || snap.recent.length === 0, "default snapshot must omit/empty recent");
  assert.ok(snap.reset === undefined || snap.reset === false, "snapshot must not set reset: true");

  // 2. Requesting recent: 20 returns only the 10 retained newest events (#15..#24) in chronological order.
  const snapRecentAll = log.snapshot({ recent: 20 });
  assert.ok(Array.isArray(snapRecentAll.recent), "recent must be an array when requested");
  assert.strictEqual(snapRecentAll.recent.length, 10, "at most cap=10 events retained after wraparound");
  assert.deepStrictEqual(
    snapRecentAll.recent.map((e) => e.ts),
    pushedInputs.slice(15).map((e) => e.ts),
    "retained ring entries must be the 10 newest events (#15..#24) in chronological order",
  );

  // Check exact 10,240 vs 10,241 shell-cap boundary on retained events #18 (idx 3) and #19 (idx 4).
  assert.strictEqual(snapRecentAll.recent[3].outBytes, 10_240);
  assert.strictEqual(snapRecentAll.recent[3].shellCapExceeded, false, "outBytes === 10,240 must NOT exceed shell cap");
  assert.strictEqual(snapRecentAll.recent[4].outBytes, 10_241);
  assert.strictEqual(snapRecentAll.recent[4].shellCapExceeded, true, "outBytes === 10,241 MUST exceed shell cap");

  // Check long multiline target sanitization on event #24 (idx 9).
  const sanitizedEv = snapRecentAll.recent[9];
  assert.strictEqual(typeof sanitizedEv.target, "string");
  assert.ok(
    sanitizedEv.target.length <= 160,
    `stored target must be capped at <= 160 chars, got ${sanitizedEv.target.length}`,
  );
  assert.ok(
    !sanitizedEv.target.includes("\n") && !sanitizedEv.target.includes("\r"),
    `stored target must not contain newlines: ${JSON.stringify(sanitizedEv.target)}`,
  );

  // 3. Requesting recent: 3 returns exact last 3 events (#22, #23, #24).
  const snapRecent3 = log.snapshot({ recent: 3 });
  assert.strictEqual(snapRecent3.recent.length, 3);
  assert.deepStrictEqual(
    snapRecent3.recent.map((e) => e.ts),
    pushedInputs.slice(22).map((e) => e.ts),
  );

  // 4. Requesting recent: 0 returns empty/omitted recent.
  const snapRecent0 = log.snapshot({ recent: 0 });
  assert.ok(snapRecent0.recent === undefined || snapRecent0.recent.length === 0);

  // 5. Actor sanitization inside record(): whitespace actor -> "local", >96-char actor capped to <=96.
  const sanitizeLog = new SessionStatsLog(5, T0);
  const blankActorEv = sanitizeLog.record({
    ts: T0 + 1,
    actor: "   ",
    command: "outline",
    ok: true,
    exitCode: 0,
    queryMs: 5,
    outBytes: 100,
    batchCount: 1,
    truncated: false,
    shellCapExceeded: false,
  });
  assert.strictEqual(blankActorEv.actor, "local");

  const longActorEv = sanitizeLog.record({
    ts: T0 + 2,
    actor: `  ${"z".repeat(130)}  `,
    command: "body",
    ok: true,
    exitCode: 0,
    queryMs: 5,
    outBytes: 100,
    batchCount: 1,
    truncated: false,
    shellCapExceeded: false,
  });
  assert.strictEqual(longActorEv.actor, "z".repeat(96));
});

test("Section 2.3: SessionStatsLog actor/since filtering recomputes from retained events (inclusive >= sinceMs) and atomic reset clears state and updates statsSince", () => {
  const { SessionStatsLog } = getStatsCore();
  const T0 = Date.parse("2026-12-09T10:00:00.000Z");
  const log = new SessionStatsLog(10, T0);

  const actors = ["coord-main", "sub-a", "sub-b"];
  const commands = ["outline", "body", "shape", "verify"];
  const allEvents = [];
  for (let i = 0; i < 16; i += 1) {
    const ev = {
      ts: T0 + i * 1000,
      actor: actors[i % actors.length],
      command: commands[i % commands.length],
      languageId: i % 2 === 0 ? "typescript" : "rust",
      target: `src/f${i}.ts`,
      ok: i % 5 !== 4,
      exitCode: i % 5 === 4 ? 2 : i % 4 === 3 ? 1 : 0,
      ...(i % 5 === 4 ? { errorCode: "not-found" } : {}),
      queryMs: 10 + i,
      outBytes: i % 3 === 0 ? 11_000 : 400,
      batchCount: 1,
      truncated: false,
      shellCapExceeded: i % 3 === 0,
    };
    allEvents.push(ev);
    log.record(ev);
  }

  // Retained events are indices 6..15 (10 events; 6 evicted).
  const retained = allEvents.slice(6);

  // 1. Actor filter recomputes ONLY from retained events matching "sub-a".
  const subARetained = retained.filter((e) => e.actor === "sub-a");
  assert.ok(subARetained.length >= 2, "rig sanity: sub-a has >=2 retained events");
  const expectedSubA = computeExpectedAggregates(subARetained);
  const snapSubA = log.snapshot({ actor: "sub-a", recent: 10 });
  assert.strictEqual(snapSubA.droppedEvents, 6);
  assert.strictEqual(snapSubA.totalCalls, expectedSubA.totalCalls);
  assert.strictEqual(snapSubA.okCalls, expectedSubA.okCalls);
  assert.strictEqual(snapSubA.errorCalls, expectedSubA.errorCalls);
  assert.strictEqual(snapSubA.diagnosticsCalls, expectedSubA.diagnosticsCalls);
  assert.strictEqual(snapSubA.totalOutputBytes, expectedSubA.totalOutputBytes);
  assert.strictEqual(snapSubA.shellTruncatedCalls, expectedSubA.shellTruncatedCalls);
  assert.strictEqual(snapSubA.totalQueryMs, expectedSubA.totalQueryMs);
  assert.deepStrictEqual(snapSubA.byCommand, expectedSubA.byCommand);
  assert.deepStrictEqual(snapSubA.byLanguage, expectedSubA.byLanguage);
  assert.deepStrictEqual(snapSubA.byActor, expectedSubA.byActor);
  assert.deepStrictEqual(snapSubA.byErrorCode, expectedSubA.byErrorCode);
  assert.deepStrictEqual(
    snapSubA.recent.map((e) => e.ts),
    subARetained.map((e) => e.ts),
  );

  // 2. sinceMs filter boundary: exact ts === sinceMs is INCLUDED (>=), ts === sinceMs - 1 is EXCLUDED.
  const cutoffTs = T0 + 12_000; // matches indices 12, 13, 14, 15
  const sinceRetained = retained.filter((e) => e.ts >= cutoffTs);
  assert.strictEqual(sinceRetained.length, 4, "rig sanity: indices 12..15 match >= cutoffTs");
  const expectedSince = computeExpectedAggregates(sinceRetained);
  const snapSince = log.snapshot({ sinceMs: cutoffTs, recent: 10 });
  assert.strictEqual(snapSince.totalCalls, expectedSince.totalCalls);
  assert.strictEqual(snapSince.totalOutputBytes, expectedSince.totalOutputBytes);
  assert.deepStrictEqual(snapSince.byActor, expectedSince.byActor);
  assert.deepStrictEqual(
    snapSince.recent.map((e) => e.ts),
    [T0 + 12_000, T0 + 13_000, T0 + 14_000, T0 + 15_000],
  );

  const snapAfterExact = log.snapshot({ sinceMs: T0 + 12_001, recent: 10 });
  assert.deepStrictEqual(
    snapAfterExact.recent.map((e) => e.ts),
    [T0 + 13_000, T0 + 14_000, T0 + 15_000],
    "ts === sinceMs - 1 must be excluded",
  );

  // 3. Combined filter: actor + sinceMs + recent cap.
  const combinedRetained = retained.filter((e) => e.actor === "sub-a" && e.ts >= T0 + 9_000);
  const snapCombined = log.snapshot({ actor: "sub-a", sinceMs: T0 + 9_000, recent: 1 });
  assert.strictEqual(snapCombined.totalCalls, combinedRetained.length);
  assert.strictEqual(snapCombined.recent.length, Math.min(1, combinedRetained.length));
  if (combinedRetained.length > 0) {
    assert.strictEqual(snapCombined.recent[0].ts, combinedRetained[combinedRetained.length - 1].ts);
  }

  // 4. Atomic reset with filter: returns filtered pre-reset view + reset: true, wipes ALL state, updates statsSince.
  const T_RESET = Date.parse("2026-12-09T11:30:00.000Z");
  const resetSnap = log.reset({ actor: "sub-a", recent: 2 }, T_RESET);
  assert.strictEqual(resetSnap.reset, true, "reset() must mark returned snapshot reset: true");
  assert.strictEqual(resetSnap.statsSince, "2026-12-09T10:00:00.000Z", "returned snapshot carries pre-reset statsSince");
  assert.strictEqual(resetSnap.totalCalls, expectedSubA.totalCalls);
  assert.deepStrictEqual(resetSnap.byActor, expectedSubA.byActor);
  assert.strictEqual(resetSnap.recent.length, Math.min(2, subARetained.length));

  // Follow-up unfiltered snapshot must be completely zeroed with updated statsSince.
  const afterReset = log.snapshot({ recent: 10 });
  assert.strictEqual(afterReset.statsSince, "2026-12-09T11:30:00.000Z");
  assert.strictEqual(afterReset.droppedEvents, 0);
  assert.strictEqual(afterReset.retainedEvents, 0);
  assertEmptyBucketedTotals(afterReset, "post-reset SessionStatsLog");
  assert.deepStrictEqual(afterReset.recent, []);
  assert.ok(afterReset.reset === undefined || afterReset.reset === false);

  // Recording after reset starts clean at totalCalls === 1.
  log.record({
    ts: T_RESET + 500,
    actor: "fresh-agent",
    command: "pack",
    languageId: "typescript",
    target: "src/app.ts::computeTotal",
    ok: true,
    exitCode: 0,
    queryMs: 42,
    outBytes: 900,
    batchCount: 1,
    truncated: false,
    shellCapExceeded: false,
  });
  const postOne = log.snapshot({ recent: 5 });
  assert.strictEqual(postOne.totalCalls, 1);
  assert.strictEqual(postOne.okCalls, 1);
  assert.strictEqual(postOne.droppedEvents, 0);
  assert.strictEqual(postOne.retainedEvents, 1);
  assert.strictEqual(postOne.byActor["fresh-agent"].calls, 1);
  assert.strictEqual(postOne.recent.length, 1);
});

// ===========================================================================
// SECTION 3: CLI E2E — Non-Spawning, Offline, Warm Verify & Zero Disk
// ===========================================================================

test("Section 3.1: c80 stats and plain c80 verify NEVER spawn c80d when daemon is stopped", async () => {
  await withIsolatedWorkspace("nonspawn", async (sb) => {
    seedTsWorkspace(sb.ws);

    // 1. Confirm initial status is stopped and capture exact socketPath.
    const initStatus = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(initStatus.status, 0);
    assertValidEnvelope(initStatus, "init status", "status");
    assert.strictEqual(initStatus.json.result.running, false);
    const socketPath = initStatus.json.result.socketPath;
    assert.strictEqual(fs.existsSync(socketPath), false, "rig sanity: socket absent initially");

    // 2. c80 stats --json when stopped: exits 0, running: false, totalCalls: 0, zero daemon spawn.
    const statsJson = await runC80(["stats", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statsJson.status, 0, `c80 stats --json failed:\n${statsJson.stdout}\n${statsJson.stderr}`);
    assertValidEnvelope(statsJson, "stopped stats --json", "stats");
    assert.strictEqual(statsJson.json.ok, true);
    assertStoppedStatsResult(statsJson.json.result, socketPath, "stopped stats --json");
    assert.strictEqual(fs.existsSync(socketPath), false, "c80 stats --json must NEVER create daemon socket");
    assert.deepStrictEqual(fs.readdirSync(sb.runtimeDir), [], "runtimeDir must stay completely empty");

    // 3. c80 stats (text mode) when stopped: exact text contract, exits 0, zero daemon spawn.
    const statsText = await runC80(["stats", "--root", sb.ws], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statsText.status, 0, `c80 stats text failed:\n${statsText.stdout}\n${statsText.stderr}`);
    assert.strictEqual(
      statsText.stdout.trim(),
      `stopped socket=${socketPath} (no in-memory session stats)`,
      `unexpected stopped stats text: ${JSON.stringify(statsText.stdout)}`,
    );
    assert.strictEqual(fs.existsSync(socketPath), false, "c80 stats text must NEVER spawn c80d");

    // 4. c80 stats --reset --json when stopped: exits 0, running: false, still NEVER spawns c80d.
    const statsResetStopped = await runC80(["stats", "--reset", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statsResetStopped.status, 0);
    assertValidEnvelope(statsResetStopped, "stopped stats --reset", "stats");
    assertStoppedStatsResult(statsResetStopped.json.result, socketPath, "stopped stats --reset");
    assert.strictEqual(fs.existsSync(socketPath), false, "c80 stats --reset when stopped must NEVER spawn c80d");

    // 5. Plain `c80 verify` on a CLEAN TS file when stopped -> exits 0, NEVER spawns c80d.
    const verifyClean = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(verifyClean.status, 0, `plain verify clean failed:\n${verifyClean.stdout}\n${verifyClean.stderr}`);
    assertValidEnvelope(verifyClean, "plain verify clean (stopped)", "verify");
    assert.strictEqual(verifyClean.json.result.verdict, "clean");
    assert.strictEqual(fs.existsSync(socketPath), false, "plain verify (clean) must NEVER spawn c80d");
    assert.deepStrictEqual(fs.readdirSync(sb.runtimeDir), [], "runtimeDir must stay empty after clean verify");

    // 6. Plain `c80 verify` on a BROKEN TS file when stopped -> exits 1, NEVER spawns c80d.
    writeFiles(sb.ws, {
      "src/app.ts": 'export const brokenValue: number = "not-a-number";\n',
    });
    const verifyBroken = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(verifyBroken.status, 1, `plain verify broken must exit 1:\n${verifyBroken.stdout}\n${verifyBroken.stderr}`);
    assertValidEnvelope(verifyBroken, "plain verify broken (stopped)", "verify");
    assert.strictEqual(verifyBroken.json.result.verdict, "errors");
    assert.strictEqual(fs.existsSync(socketPath), false, "plain verify (errors) must NEVER spawn c80d");
    assert.deepStrictEqual(fs.readdirSync(sb.runtimeDir), [], "runtimeDir must stay empty after broken verify");

    // 7. Re-check status & stats: daemon remained stopped with 0 stats throughout.
    const finalStatus = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(finalStatus.json.result.running, false);

    const finalStats = await runC80(["stats", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(finalStats.status, 0);
    assertStoppedStatsResult(finalStats.json.result, socketPath, "post-verify stopped stats");
  });
});

test("Section 3.2: plain c80 verify when c80d IS warm records clean (exit 0) and diagnostics (exit 1) WITHOUT spawning any LSP extractor", async () => {
  await withIsolatedWorkspace("warm-verify", async (sb) => {
    seedTsWorkspace(sb.ws);

    // Start c80d with --lang python on a TS-only repo so c80d is alive with ZERO LSP extractors.
    const warmRes = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warmRes.status, 0, `warm failed:\n${warmRes.stdout}\n${warmRes.stderr}`);
    assertValidEnvelope(warmRes, "warm zero-lsp", "warm");

    const statusBefore = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statusBefore.status, 0);
    assert.strictEqual(statusBefore.json.result.running, true);
    const daemonPid = statusBefore.json.result.pid;
    assert.strictEqual(
      statusBefore.json.result.extractors.length,
      0,
      "rig sanity: warm --lang python on TS-only repo must leave 0 extractors",
    );

    // Clear the warm event so we isolate plain verify accounting cleanly.
    const resetRes = await runC80(["stats", "--reset", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(resetRes.status, 0, `stats --reset failed:\n${resetRes.stdout}\n${resetRes.stderr}`);

    // 1. Plain verify on clean TS file -> exit 0 (okCalls += 1).
    const vClean = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "verifier-agent" },
    });
    assert.strictEqual(vClean.status, 0, `warm plain verify clean failed:\n${vClean.stdout}\n${vClean.stderr}`);
    assert.strictEqual(vClean.json.result.verdict, "clean");

    // 2. Introduce a type error and run plain verify -> exit 1 (diagnosticsCalls += 1).
    writeFiles(sb.ws, {
      "src/app.ts": 'export const badNumber: number = "still-a-string";\n',
    });
    const vBroken = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "verifier-agent" },
    });
    assert.strictEqual(vBroken.status, 1, `warm plain verify broken must exit 1:\n${vBroken.stdout}\n${vBroken.stderr}`);
    assert.strictEqual(vBroken.json.result.verdict, "errors");

    // 3. Confirm ZERO LSP extractors were spawned by plain verify.
    const statusAfter = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statusAfter.json.result.running, true);
    assert.strictEqual(statusAfter.json.result.pid, daemonPid, "daemon pid must remain identical");
    assert.strictEqual(
      statusAfter.json.result.extractors.length,
      0,
      `plain c80 verify must NOT spawn any LSP extractor, got ${JSON.stringify(statusAfter.json.result.extractors)}`,
    );

    // 4. Confirm BOTH verify invocations were recorded accurately into the warm daemon.
    const statsRes = await runC80(["stats", "--recent", "5", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statsRes.status, 0);
    assertValidEnvelope(statsRes, "warm verify stats", "stats");
    const r = statsRes.json.result;
    assert.strictEqual(r.running, true);
    assert.strictEqual(r.totalCalls, 2);
    assert.strictEqual(r.okCalls, 1);
    assert.strictEqual(r.diagnosticsCalls, 1);
    assert.strictEqual(r.errorCalls, 0);
    assert.strictEqual(r.byCommand.verify.calls, 2);
    assert.strictEqual(r.byCommand.verify.okCalls, 1);
    assert.strictEqual(r.byCommand.verify.diagnosticsCalls, 1);
    assert.strictEqual(r.byCommand.verify.errorCalls, 0);
    assert.strictEqual(r.byActor["verifier-agent"].calls, 2);
    assert.strictEqual(r.byActor["verifier-agent"].byCommand.verify, 2);
    assert.strictEqual(r.byLanguage.typescript.calls, 2);
    assert.strictEqual(r.recent.length, 2);

    assert.strictEqual(r.recent[0].command, "verify");
    assert.strictEqual(r.recent[0].actor, "verifier-agent");
    assert.strictEqual(r.recent[0].exitCode, 0);
    assert.strictEqual(r.recent[0].ok, true);
    assert.strictEqual(r.recent[0].languageId, "typescript");
    assert.strictEqual(r.recent[0].outBytes, Buffer.byteLength(vClean.stdout, "utf8"));

    assert.strictEqual(r.recent[1].command, "verify");
    assert.strictEqual(r.recent[1].actor, "verifier-agent");
    assert.strictEqual(r.recent[1].exitCode, 1);
    assert.strictEqual(r.recent[1].languageId, "typescript");
    assert.strictEqual(r.recent[1].outBytes, Buffer.byteLength(vBroken.stdout, "utf8"));
  });
});

test("Section 3.3: zero disk persistence — recording, querying, and resetting c80 stats writes ZERO stats files anywhere on disk", async () => {
  await withIsolatedWorkspace("zerodisk", async (sb) => {
    seedTsWorkspace(sb.ws);
    const ignoreDirs = new Set([".git", "node_modules"]);
    const wsBefore = walkRelativePaths(sb.ws, { ignoreDirs });
    const tmpStatsBefore = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => /stats/i.test(name)),
    );

    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { ANTIGRAVITY_CONVERSATION_ID: "disk-check-1" },
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    const outline = await runC80(["outline", "src/app.ts", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { ANTIGRAVITY_CONVERSATION_ID: "disk-check-1" },
    });
    assert.strictEqual(outline.status, 0);

    const body = await runC80(["body", "src/app.ts::computeTotal", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "disk-check-2" },
    });
    assert.strictEqual(body.status, 0);

    const qJson = await runC80(["stats", "--recent", "10", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(qJson.status, 0);
    assert.strictEqual(qJson.json.result.totalCalls, 3);

    const qText = await runC80(["stats"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(qText.status, 0);

    const qReset = await runC80(["stats", "--reset", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(qReset.status, 0);
    assert.strictEqual(qReset.json.result.reset, true);

    // 1. Workspace must have ZERO extra files.
    const wsAfter = walkRelativePaths(sb.ws, { ignoreDirs });
    assert.deepStrictEqual(
      wsAfter,
      wsBefore,
      `workspace files must not change; diff before=${JSON.stringify(wsBefore)} after=${JSON.stringify(wsAfter)}`,
    );

    // 2. Runtime dir must contain ONLY socket / lock artifacts (zero stats/log/json/db files).
    const runtimeEntries = walkRelativePaths(sb.runtimeDir);
    assert.ok(runtimeEntries.length > 0, "rig sanity: running daemon has socket/lock in runtimeDir");
    for (const rel of runtimeEntries) {
      assert.ok(
        !/stats|\.jsonl?$|\.log$|\.sqlite|\.db$|\.txt$/i.test(rel),
        `unexpected persistence file in C80_RUNTIME_DIR: ${rel} (all entries: ${JSON.stringify(runtimeEntries)})`,
      );
    }

    // 3. os.tmpdir() must not have gained any new *stats* file/dir.
    const newTmpStats = fs
      .readdirSync(os.tmpdir())
      .filter((name) => /stats/i.test(name) && !tmpStatsBefore.has(name));
    assert.deepStrictEqual(
      newTmpStats,
      [],
      `c80 stats must not write stats files to os.tmpdir(), found: ${JSON.stringify(newTmpStats)}`,
    );
  });
});

// ===========================================================================
// SECTION 4: CLI E2E — Recorded vs Non-Recorded, Errors, outBytes, Sanitization
// ===========================================================================

test("Section 4.1: all 7 recorded verbs increment totals/byCommand, batchCount is tracked, non-recorded verbs add 0 events, and errors populate errorCalls/byErrorCode", async () => {
  await withIsolatedWorkspace("verbs", async (sb) => {
    seedTsWorkspace(sb.ws);
    const actorEnv = { C80_AGENT_ID: "verb-tester" };

    // 1. Run all 7 recorded commands against the TS workspace.
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0, `warm failed:\n${warm.stdout}\n${warm.stderr}`);

    const outline = await runC80(["outline", "src/app.ts", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(outline.status, 0, `outline failed:\n${outline.stdout}\n${outline.stderr}`);

    const body = await runC80(["body", "src/app.ts::computeTotal", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(body.status, 0, `body failed:\n${body.stdout}\n${body.stderr}`);

    const pack = await runC80(["pack", "src/app.ts::computeTotal", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(pack.status, 0, `pack failed:\n${pack.stdout}\n${pack.stderr}`);

    const shape = await runC80(["shape", "OrderSummary", "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(shape.status, 0, `shape failed:\n${shape.stdout}\n${shape.stderr}`);

    const callers = await runC80(["callers", "src/app.ts::computeTotal", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(callers.status, 0, `callers failed:\n${callers.stdout}\n${callers.stderr}`);

    const verify = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(verify.status, 0, `verify failed:\n${verify.stdout}\n${verify.stderr}`);

    // Verify all 7 recorded commands counted exactly once.
    const stats7 = await runC80(["stats", "--recent", "10", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(stats7.status, 0, `stats7 failed:\n${stats7.stdout}\n${stats7.stderr}`);
    assertValidEnvelope(stats7, "stats after 7 verbs", "stats");
    const r7 = stats7.json.result;
    assert.strictEqual(r7.running, true);
    assert.strictEqual(r7.totalCalls, 7);
    assert.strictEqual(r7.okCalls, 7);
    assert.strictEqual(r7.errorCalls, 0);
    assert.strictEqual(r7.diagnosticsCalls, 0);
    for (const cmd of ["warm", "outline", "body", "pack", "shape", "callers", "verify"]) {
      assert.ok(r7.byCommand[cmd], `byCommand must contain "${cmd}", got keys ${JSON.stringify(Object.keys(r7.byCommand))}`);
      assert.strictEqual(r7.byCommand[cmd].calls, 1, `byCommand.${cmd}.calls must be 1`);
      assert.strictEqual(r7.byCommand[cmd].okCalls, 1, `byCommand.${cmd}.okCalls must be 1`);
    }
    assert.strictEqual(r7.recent.length, 7);
    for (const ev of r7.recent) {
      assert.strictEqual(ev.batchCount, 1, `single-target ${ev.command} must record batchCount === 1`);
    }

    // 2. Run ALL non-recorded commands multiple times -> totalCalls MUST stay exactly 7!
    const nonRecordedRuns = [
      ["stats", "--json"],
      ["stats", "--json"],
      ["stats"],
      ["status", "--json"],
      ["status"],
      ["skill", "--pointer"],
      ["skill", "--json"],
      ["--version"],
      ["--help"],
    ];
    for (const args of nonRecordedRuns) {
      const res = await runC80(args, { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: actorEnv });
      assert.strictEqual(res.status, 0, `non-recorded c80 ${args.join(" ")} exited ${res.status}:\n${res.stdout}\n${res.stderr}`);
    }

    const statsAfterNonRecorded = await runC80(["stats", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(statsAfterNonRecorded.status, 0);
    assert.strictEqual(
      statsAfterNonRecorded.json.result.totalCalls,
      7,
      "non-recorded commands (stats/status/skill/--version/--help) must NEVER increment totalCalls",
    );
    for (const forbidden of ["stats", "status", "skill", "stop", "version", "help"]) {
      assert.strictEqual(
        statsAfterNonRecorded.json.result.byCommand[forbidden],
        undefined,
        `non-recorded command "${forbidden}" must never appear in byCommand`,
      );
    }

    // 3. Batch command records batchCount === 2.
    const batchOutline = await runC80(["outline", "src/app.ts", "src/helper.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(batchOutline.status, 0, `batch outline failed:\n${batchOutline.stdout}\n${batchOutline.stderr}`);

    // 4. Failing recorded command (not-found, exit 2) increments errorCalls & byErrorCode["not-found"].
    const shapeMiss = await runC80(["shape", "NonExistentType_XYZ", "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(shapeMiss.status, 2, `shape missing must exit 2:\n${shapeMiss.stdout}\n${shapeMiss.stderr}`);
    assertValidEnvelope(shapeMiss, "shape missing", "shape");
    assert.strictEqual(shapeMiss.json.ok, false);
    assert.strictEqual(shapeMiss.json.error.code, "not-found");

    const statsAfterErr = await runC80(["stats", "--recent", "2", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: actorEnv,
    });
    assert.strictEqual(statsAfterErr.status, 0);
    const rErr = statsAfterErr.json.result;
    assert.strictEqual(rErr.totalCalls, 9);
    assert.strictEqual(rErr.okCalls, 8);
    assert.strictEqual(rErr.errorCalls, 1);
    assert.strictEqual(rErr.diagnosticsCalls, 0);
    assert.strictEqual(rErr.byErrorCode["not-found"], 1);
    assert.strictEqual(rErr.byCommand.shape.calls, 2);
    assert.strictEqual(rErr.byCommand.shape.okCalls, 1);
    assert.strictEqual(rErr.byCommand.shape.errorCalls, 1);
    assert.strictEqual(rErr.recent.length, 2);

    // Recent[-2] is the 2-file batch outline.
    assert.strictEqual(rErr.recent[0].command, "outline");
    assert.strictEqual(rErr.recent[0].batchCount, 2, "2-file batch outline must record batchCount === 2");
    assert.strictEqual(rErr.recent[0].ok, true);
    assert.strictEqual(rErr.recent[0].exitCode, 0);

    // Recent[-1] is the failing shape lookup.
    assert.strictEqual(rErr.recent[1].command, "shape");
    assert.strictEqual(rErr.recent[1].ok, false);
    assert.strictEqual(rErr.recent[1].exitCode, 2);
    assert.strictEqual(rErr.recent[1].errorCode, "not-found");
    assert.strictEqual(rErr.recent[1].outBytes, Buffer.byteLength(shapeMiss.stdout, "utf8"));
  });
});

test("Section 4.2: exact outBytes & shellCapExceeded (>10,240 B) tracking, target sanitization (<=160 chars, relative), and zero source/secret leakage", async () => {
  await withIsolatedWorkspace("bytes-sanitize", async (sb) => {
    const bodySecret = "BODY_SECRET_SENTINEL_991122";
    const envSecret = "ENV_SECRET_SENTINEL_887766";
    seedTsWorkspace(sb.ws, { includeBigFile: true, bodySecret });

    // Create a deeply nested TS file whose workspace-relative path exceeds 170 chars.
    const deepRel = [
      "src",
      "segment_alpha_0123456789",
      "segment_beta_0123456789",
      "segment_gamma_0123456789",
      "segment_delta_0123456789",
      "segment_epsilon_0123456789",
      "segment_zeta_0123456789",
      "deep_target_file.ts",
    ].join("/");
    assert.ok(deepRel.length > 165, `rig sanity: deepRel length=${deepRel.length} must exceed 165`);
    writeFiles(sb.ws, {
      [deepRel]: "export function deepPing(): number { return 7; }\n",
    });

    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    const readyProbe = await runC80(["outline", "src/app.ts", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(readyProbe.status, 0);

    // Reset stats so byte totals cover only the measured calls below.
    const reset = await runC80(["stats", "--reset", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(reset.status, 0);

    // 1. Default outline on large file (text mode, shell-safe default --budget 2000 -> <= 10,240 bytes).
    const defOutline = await runC80(["outline", "src/big.ts"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(defOutline.status, 0, `default big outline failed:\n${defOutline.stdout}\n${defOutline.stderr}`);
    const defBytes = Buffer.byteLength(defOutline.stdout, "utf8");
    assert.ok(
      defBytes > 0 && defBytes <= SHELL_CAP_BYTES,
      `rig sanity: default outline must be in (0, 10240], got ${defBytes}`,
    );

    // 2. Unlimited outline on large file (--budget 0 -> > 10,240 bytes -> shellCapExceeded: true).
    const unlimOutline = await runC80(["outline", "src/big.ts", "--budget", "0"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(unlimOutline.status, 0, `unlimited big outline failed:\n${unlimOutline.stdout}\n${unlimOutline.stderr}`);
    const unlimBytes = Buffer.byteLength(unlimOutline.stdout, "utf8");
    assert.ok(
      unlimBytes > SHELL_CAP_BYTES,
      `rig sanity: --budget 0 big outline must exceed 10,240 bytes, got ${unlimBytes}`,
    );

    // 3. Body read of function containing bodySecret, with an unrelated env secret present.
    const bodyWithSecrets = await runC80(["body", "src/app.ts::computeTotal", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { MY_API_SECRET: envSecret, C80_AGENT_ID: "secret-check-agent" },
    });
    assert.strictEqual(bodyWithSecrets.status, 0);
    assert.ok(
      bodyWithSecrets.stdout.includes(bodySecret),
      "rig sanity: body response itself contains bodySecret",
    );
    const bodyBytes = Buffer.byteLength(bodyWithSecrets.stdout, "utf8");

    // 4. Deep >165-char path outline -> target must be capped at <= 160 chars.
    const deepOutline = await runC80(["outline", deepRel, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(deepOutline.status, 0, `deep outline failed:\n${deepOutline.stdout}\n${deepOutline.stderr}`);
    const deepBytes = Buffer.byteLength(deepOutline.stdout, "utf8");

    // Inspect recorded stats.
    const stats = await runC80(["stats", "--recent", "10", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stats.status, 0);
    assertValidEnvelope(stats, "bytes & sanitize stats", "stats");
    const r = stats.json.result;

    assert.strictEqual(r.totalCalls, 4);
    assert.strictEqual(r.shellTruncatedCalls, 1, "only --budget 0 outline exceeded 10,240 bytes");
    assert.strictEqual(
      r.totalOutputBytes,
      defBytes + unlimBytes + bodyBytes + deepBytes,
      "totalOutputBytes must equal exact sum of emitted stdout bytes",
    );
    assert.strictEqual(r.recent.length, 4);

    // Event 0: default outline (<= 10,240 B)
    assert.strictEqual(r.recent[0].command, "outline");
    assert.strictEqual(r.recent[0].outBytes, defBytes);
    assert.strictEqual(r.recent[0].shellCapExceeded, false);

    // Event 1: unlimited outline (> 10,240 B)
    assert.strictEqual(r.recent[1].command, "outline");
    assert.strictEqual(r.recent[1].outBytes, unlimBytes);
    assert.strictEqual(r.recent[1].shellCapExceeded, true);
    assert.strictEqual(r.recent[1].truncated, false);

    // Event 2: body call
    assert.strictEqual(r.recent[2].command, "body");
    assert.strictEqual(r.recent[2].outBytes, bodyBytes);

    // Event 3: deep path outline -> capped target <= 160 chars
    assert.strictEqual(r.recent[3].command, "outline");
    assert.strictEqual(r.recent[3].outBytes, deepBytes);

    // Zero leakage & target hygiene across ALL recorded events.
    assert.ok(
      !stats.stdout.includes(bodySecret),
      `c80 stats must NEVER store or expose source file bodies (found ${bodySecret})`,
    );
    assert.ok(
      !stats.stdout.includes(envSecret),
      `c80 stats must NEVER store or expose unrelated env secrets (found ${envSecret})`,
    );
    for (const [idx, ev] of r.recent.entries()) {
      if (ev.target !== undefined) {
        assert.strictEqual(typeof ev.target, "string", `recent[${idx}].target must be string`);
        assert.ok(
          ev.target.length <= 160,
          `recent[${idx}].target length ${ev.target.length} must be <= 160: ${ev.target}`,
        );
        assert.ok(
          !ev.target.includes("\n") && !ev.target.includes("\r"),
          `recent[${idx}].target must not contain newlines: ${JSON.stringify(ev.target)}`,
        );
        assert.ok(
          !ev.target.includes(sb.ws),
          `recent[${idx}].target must be workspace-relative (not contain ${sb.ws}): ${JSON.stringify(ev.target)}`,
        );
      }
    }
  });
});

// ===========================================================================
// SECTION 5: CLI E2E — Multi-Actor Attribution (Main Agent + Subagents)
// ===========================================================================

test("Section 5.1: shared c80d attributes sequential & parallel multi-actor calls accurately (client-side), supports --actor & --root, and formats compact scannable text", async () => {
  await withIsolatedWorkspace("multi-actor", async (sb) => {
    seedTsWorkspace(sb.ws);

    // 1. Spawn ONE shared c80d from the coordinator process (ANTIGRAVITY_CONVERSATION_ID="coord-main").
    const coordEnv = { ANTIGRAVITY_CONVERSATION_ID: "coord-main" };
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: coordEnv,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0, `warm failed:\n${warm.stdout}\n${warm.stderr}`);

    // Wait for TS extractor readiness under coord-main (call #2 for coord-main).
    const coordOutline = await runC80(["outline", "src/app.ts", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: coordEnv,
    });
    assert.strictEqual(coordOutline.status, 0);

    const statusBefore = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statusBefore.json.result.running, true);
    const sharedPid = statusBefore.json.result.pid;

    // 2. Fire parallel & multi-actor CLI calls from 5 distinct actors sharing that ONE c80d.
    const parallelCalls = [
      // coord-main (#3): pack
      runC80(["pack", "src/app.ts::computeTotal", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: coordEnv,
      }),
      // sub-alpha (#1, #2): body + callers via ANTIGRAVITY_CONVERSATION_ID
      runC80(["body", "src/app.ts::computeTotal", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: { ANTIGRAVITY_CONVERSATION_ID: "sub-alpha" },
      }),
      runC80(["callers", "src/app.ts::computeTotal", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: { ANTIGRAVITY_CONVERSATION_ID: "sub-alpha" },
      }),
      // override-beta (#1, #2): C80_AGENT_ID MUST beat ANTIGRAVITY_CONVERSATION_ID
      runC80(["shape", "OrderSummary", "--lang", "typescript", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: { C80_AGENT_ID: "override-beta", ANTIGRAVITY_CONVERSATION_ID: "ignored-id" },
      }),
      runC80(["outline", "src/helper.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: { C80_AGENT_ID: "override-beta", ANTIGRAVITY_CONVERSATION_ID: "ignored-id" },
      }),
      // claude-gamma (#1): CLAUDE_CODE_SESSION_ID (top 2 unset)
      runC80(["body", "src/helper.ts::formatAmount", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: { CLAUDE_CODE_SESSION_ID: "claude-gamma" },
      }),
      // local (#1, #2): all 6 actor env vars unset (1 ok verify + 1 exit-2 not-found shape)
      runC80(["verify", "src/app.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: {},
      }),
      runC80(["shape", "MissingMultiActorType", "--lang", "typescript", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: {},
      }),
    ];

    const results = await Promise.all(parallelCalls);
    for (let i = 0; i < 7; i += 1) {
      assert.strictEqual(
        results[i].status,
        0,
        `parallel call[${i}] exited ${results[i].status}:\n${results[i].stdout}\n${results[i].stderr}`,
      );
    }
    assert.strictEqual(results[7].status, 2, "missing shape must exit 2");
    assert.strictEqual(results[7].json.error.code, "not-found");

    // 3. Confirm ONE shared c80d process served every actor.
    const statusAfter = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statusAfter.json.result.pid, sharedPid, "all actors must share one c80d PID");

    // 4. Query unfiltered stats via --root from an EXTERNAL cwd (os.tmpdir()).
    const statsJson = await runC80(["stats", "--root", sb.ws, "--json"], {
      cwd: os.tmpdir(),
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statsJson.status, 0, `stats --root failed:\n${statsJson.stdout}\n${statsJson.stderr}`);
    assertValidEnvelope(statsJson, "multi-actor stats --json", "stats");
    const r = statsJson.json.result;

    assert.strictEqual(r.running, true);
    assert.strictEqual(r.pid, sharedPid);
    assert.strictEqual(typeof r.uptimeMs, "number");
    assert.ok(r.uptimeMs >= 0);
    assert.strictEqual(typeof r.statsSince, "string");
    assert.ok(Number.isFinite(Date.parse(r.statsSince)), `statsSince must be valid ISO-8601: ${r.statsSince}`);

    assert.strictEqual(r.totalCalls, 10);
    assert.strictEqual(r.okCalls, 9);
    assert.strictEqual(r.errorCalls, 1);
    assert.strictEqual(r.diagnosticsCalls, 0);
    assert.strictEqual(r.droppedEvents, 0);
    assert.strictEqual(r.retainedEvents, 10);
    assert.deepStrictEqual(r.byErrorCode, { "not-found": 1 });

    // Exact 5 actors, proving client-side attribution (NOT frozen daemon env) and C80_AGENT_ID precedence.
    assert.deepStrictEqual(
      Object.keys(r.byActor).sort(),
      ["claude-gamma", "coord-main", "local", "override-beta", "sub-alpha"],
      `unexpected actors in byActor: ${JSON.stringify(Object.keys(r.byActor))}`,
    );
    assert.strictEqual(r.byActor["ignored-id"], undefined, "C80_AGENT_ID must override ANTIGRAVITY_CONVERSATION_ID");

    assert.strictEqual(r.byActor["coord-main"].calls, 3);
    assert.strictEqual(r.byActor["coord-main"].okCalls, 3);
    assert.strictEqual(r.byActor["coord-main"].errorCalls, 0);
    assert.deepStrictEqual(r.byActor["coord-main"].byCommand, { warm: 1, outline: 1, pack: 1 });

    assert.strictEqual(r.byActor["sub-alpha"].calls, 2);
    assert.strictEqual(r.byActor["sub-alpha"].okCalls, 2);
    assert.strictEqual(r.byActor["sub-alpha"].errorCalls, 0);
    assert.deepStrictEqual(r.byActor["sub-alpha"].byCommand, { body: 1, callers: 1 });

    assert.strictEqual(r.byActor["override-beta"].calls, 2);
    assert.strictEqual(r.byActor["override-beta"].okCalls, 2);
    assert.strictEqual(r.byActor["override-beta"].errorCalls, 0);
    assert.deepStrictEqual(r.byActor["override-beta"].byCommand, { shape: 1, outline: 1 });

    assert.strictEqual(r.byActor["claude-gamma"].calls, 1);
    assert.strictEqual(r.byActor["claude-gamma"].okCalls, 1);
    assert.strictEqual(r.byActor["claude-gamma"].errorCalls, 0);
    assert.deepStrictEqual(r.byActor["claude-gamma"].byCommand, { body: 1 });

    assert.strictEqual(r.byActor.local.calls, 2);
    assert.strictEqual(r.byActor.local.okCalls, 1);
    assert.strictEqual(r.byActor.local.errorCalls, 1);
    assert.deepStrictEqual(r.byActor.local.byCommand, { verify: 1, shape: 1 });

    // 5. Filtered query: c80 stats --actor sub-alpha --recent 5 --json
    const subAlphaStats = await runC80(["stats", "--actor", "sub-alpha", "--recent", "5", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(subAlphaStats.status, 0);
    assertValidEnvelope(subAlphaStats, "stats --actor sub-alpha", "stats");
    const ra = subAlphaStats.json.result;
    assert.strictEqual(ra.running, true);
    assert.strictEqual(ra.totalCalls, 2);
    assert.strictEqual(ra.okCalls, 2);
    assert.strictEqual(ra.errorCalls, 0);
    assert.strictEqual(ra.diagnosticsCalls, 0);
    assert.deepStrictEqual(Object.keys(ra.byActor), ["sub-alpha"]);
    assert.strictEqual(ra.byActor["sub-alpha"].calls, 2);
    assert.deepStrictEqual(Object.keys(ra.byCommand).sort(), ["body", "callers"]);
    assert.deepStrictEqual(ra.byErrorCode, {});
    assert.strictEqual(ra.recent.length, 2);
    assert.ok(ra.recent.every((ev) => ev.actor === "sub-alpha"), "every recent event must belong to sub-alpha");

    // 6. Filtered query for actor with 0 events exits 0 cleanly.
    const nobodyStats = await runC80(["stats", "--actor", "nonexistent-subagent", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(nobodyStats.status, 0);
    assertValidEnvelope(nobodyStats, "stats --actor nonexistent", "stats");
    assert.strictEqual(nobodyStats.json.result.running, true);
    assertEmptyBucketedTotals(nobodyStats.json.result, "nonexistent actor filter");

    // 7. Compact scannable text output check (c80 stats).
    const statsTextRes = await runC80(["stats"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(statsTextRes.status, 0, `c80 stats text failed:\n${statsTextRes.stdout}\n${statsTextRes.stderr}`);
    const text = statsTextRes.stdout;
    assert.ok(
      Buffer.byteLength(text, "utf8") < SHELL_CAP_BYTES,
      `c80 stats text output must stay compact (< 10,240 bytes), got ${Buffer.byteLength(text, "utf8")}`,
    );
    assert.match(text, /since|uptime/i, `text must show daemon uptime/statsSince:\n${text}`);
    assert.match(text, /\b10\b/, `text must show total calls (10):\n${text}`);
    assert.match(text, /tok/i, `text must show estimated output tokens:\n${text}`);
    assert.match(text, />10\s*KB|10KB|shell/i, `text must show >10KB shell-cap metric:\n${text}`);
    for (const actor of ["coord-main", "sub-alpha", "override-beta", "claude-gamma", "local"]) {
      assert.ok(text.includes(actor), `text must list actor "${actor}":\n${text}`);
    }
    for (const cmd of ["outline", "body", "pack", "shape", "callers", "verify", "warm"]) {
      assert.ok(text.includes(cmd), `text must list command "${cmd}":\n${text}`);
    }
    assert.ok(text.includes("typescript"), `text must include language summary (typescript):\n${text}`);
    assert.ok(text.includes("not-found"), `text must show error code "not-found" when errors > 0:\n${text}`);
  });
});

// ===========================================================================
// SECTION 6: CLI E2E — --since, --recent, --reset, Usage Validation, Wipe
// ===========================================================================

test("Section 6.1: invalid c80 stats flags exit 2 with error.code === 'usage', NEVER spawn c80d, and NEVER record events when warm", async () => {
  await withIsolatedWorkspace("usage", async (sb) => {
    seedTsWorkspace(sb.ws);

    const invalidFlagCases = [
      { name: "--since bogus", args: ["stats", "--since", "bogus", "--json"] },
      { name: "--since 0m", args: ["stats", "--since", "0m", "--json"] },
      { name: "--since -5m", args: ["stats", "--since", "-5m", "--json"] },
      { name: "--since 10x", args: ["stats", "--since", "10x", "--json"] },
      { name: "--since missing value", args: ["stats", "--since", "--json"] },
      { name: "--recent -1", args: ["stats", "--recent", "-1", "--json"] },
      { name: "--recent abc", args: ["stats", "--recent", "abc", "--json"] },
      { name: "--recent 1.5", args: ["stats", "--recent", "1.5", "--json"] },
      { name: "--recent missing value", args: ["stats", "--recent", "--json"] },
      { name: "unknown flag", args: ["stats", "--bogus-flag", "--json"] },
    ];

    // 1. Stopped daemon: every invalid invocation exits 2 usage and NEVER spawns c80d.
    for (const row of invalidFlagCases) {
      const res = await runC80(row.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assert.strictEqual(
        res.status,
        2,
        `stopped row "${row.name}": expected exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
      );
      assertValidEnvelope(res, `stopped usage (${row.name})`, "stats");
      assert.strictEqual(res.json.ok, false, `stopped row "${row.name}": envelope.ok must be false`);
      assert.strictEqual(
        res.json.error?.code,
        "usage",
        `stopped row "${row.name}": expected error.code === "usage", got ${JSON.stringify(res.json.error)}`,
      );
    }
    assert.deepStrictEqual(fs.readdirSync(sb.runtimeDir), [], "invalid stats flags must NEVER spawn c80d");

    // 2. Warm daemon: invalid stats flags still exit 2 usage and NEVER increment totalCalls or errorCalls.
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    const beforeStats = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(beforeStats.status, 0);
    const baselineCalls = beforeStats.json.result.totalCalls;
    assert.strictEqual(baselineCalls, 1, "rig sanity: only warm recorded");

    for (const row of invalidFlagCases) {
      const res = await runC80(row.args, { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assert.strictEqual(res.status, 2, `warm row "${row.name}": expected exit 2, got ${res.status}`);
      assert.strictEqual(res.json.error?.code, "usage", `warm row "${row.name}": expected usage error`);
    }

    const afterStats = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(afterStats.status, 0);
    assert.strictEqual(
      afterStats.json.result.totalCalls,
      baselineCalls,
      "usage errors on c80 stats must NEVER be recorded as usage events",
    );
    assert.strictEqual(afterStats.json.result.errorCalls, 0);
  });
});

test("Section 6.2: --since, --recent, and atomic --reset (unfiltered and actor-filtered) honor exact CLI semantics", async () => {
  await withIsolatedWorkspace("filters-reset", async (sb) => {
    seedTsWorkspace(sb.ws);

    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "agent-one" },
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm.status, 0);

    // Record 4 more calls across 2 actors -> 5 total calls.
    const c2 = await runC80(["outline", "src/app.ts", "--wait-ready", "20000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "agent-one" },
    });
    assert.strictEqual(c2.status, 0);
    const c3 = await runC80(["body", "src/app.ts::computeTotal", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "agent-two" },
    });
    assert.strictEqual(c3.status, 0);
    const c4 = await runC80(["shape", "OrderSummary", "--lang", "typescript", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "agent-one" },
    });
    assert.strictEqual(c4.status, 0);
    const c5 = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "agent-two" },
    });
    assert.strictEqual(c5.status, 0);

    // 1. Default stats omits/empties recent; --recent 0 omits/empties recent; --recent 3 returns exact last 3.
    const defStats = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(defStats.status, 0);
    assert.strictEqual(defStats.json.result.totalCalls, 5);
    assert.ok(
      defStats.json.result.recent === undefined || defStats.json.result.recent.length === 0,
      "default stats without --recent must omit or empty recent",
    );
    const beforeSince = defStats.json.result.statsSince;
    assert.ok(typeof beforeSince === "string" && Number.isFinite(Date.parse(beforeSince)));

    const rec0 = await runC80(["stats", "--recent", "0", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(rec0.status, 0);
    assert.ok(rec0.json.result.recent === undefined || rec0.json.result.recent.length === 0);

    const rec3 = await runC80(["stats", "--recent", "3", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(rec3.status, 0);
    assert.strictEqual(rec3.json.result.recent.length, 3);
    assert.deepStrictEqual(
      rec3.json.result.recent.map((e) => e.command),
      ["body", "shape", "verify"],
      "--recent 3 must return the 3 most recent events in chronological order",
    );

    // 2. --since 1h includes all 5 calls; --since 2099-01-01T00:00:00Z returns 0 calls.
    const since1h = await runC80(["stats", "--since", "1h", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(since1h.status, 0);
    assert.strictEqual(since1h.json.result.totalCalls, 5);

    const sinceFuture = await runC80(["stats", "--since", "2099-01-01T00:00:00Z", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(sinceFuture.status, 0);
    assert.strictEqual(sinceFuture.json.result.running, true);
    assertEmptyBucketedTotals(sinceFuture.json.result, "--since 2099");

    // 3. Atomic --reset returns pre-reset snapshot with reset: true, zeroes everything, and advances statsSince.
    await sleep(25);
    const resetRes = await runC80(["stats", "--reset", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(resetRes.status, 0);
    assertValidEnvelope(resetRes, "stats --reset", "stats");
    assert.strictEqual(resetRes.json.result.running, true);
    assert.strictEqual(resetRes.json.result.reset, true);
    assert.strictEqual(resetRes.json.result.totalCalls, 5);
    assert.strictEqual(resetRes.json.result.statsSince, beforeSince);

    const afterReset = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(afterReset.status, 0);
    const ra = afterReset.json.result;
    assert.strictEqual(ra.running, true);
    assert.ok(ra.reset === undefined || ra.reset === false, "follow-up stats must not set reset: true");
    assert.strictEqual(ra.droppedEvents, 0);
    assert.strictEqual(ra.retainedEvents, 0);
    assertEmptyBucketedTotals(ra, "post-reset CLI stats");
    assert.ok(
      Date.parse(ra.statsSince) > Date.parse(beforeSince),
      `statsSince must advance after --reset: before=${beforeSince}, after=${ra.statsSince}`,
    );

    // 4. Filtered --actor <id> --reset returns ONLY that actor's snapshot with reset: true, while wiping the entire log.
    const rA = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "keep-view" },
    });
    assert.strictEqual(rA.status, 0);
    const rB = await runC80(["verify", "src/helper.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "other-actor" },
    });
    assert.strictEqual(rB.status, 0);

    const filteredReset = await runC80(["stats", "--actor", "keep-view", "--reset", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(filteredReset.status, 0);
    assert.strictEqual(filteredReset.json.result.reset, true);
    assert.strictEqual(filteredReset.json.result.totalCalls, 1);
    assert.deepStrictEqual(Object.keys(filteredReset.json.result.byActor), ["keep-view"]);

    const afterFilteredReset = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(afterFilteredReset.status, 0);
    assertEmptyBucketedTotals(afterFilteredReset.json.result, "post filtered --reset must wipe entire log");
  });
});

test("Section 6.3: c80 stop and C80_IDLE_MS idle reap wipe all in-memory stats with zero carry-over across restarts", async () => {
  await withIsolatedWorkspace("stop-wipe", async (sb) => {
    seedTsWorkspace(sb.ws);

    // Part A: c80 stop wipe + fresh restart carry-over check.
    const warm1 = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "before-stop-agent" },
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm1.status, 0);

    const v1 = await runC80(["verify", "src/app.ts", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "before-stop-agent" },
    });
    assert.strictEqual(v1.status, 0);

    const preStopStats = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(preStopStats.status, 0);
    assert.strictEqual(preStopStats.json.result.totalCalls, 2);
    const oldPid = preStopStats.json.result.pid;
    const socketPath = preStopStats.json.result.socketPath;

    // Stop c80d.
    const stopRes = await runC80(["stop", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stopRes.status, 0);

    // Stats immediately after stop -> running: false, totalCalls: 0, socket absent.
    const stoppedStats = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(stoppedStats.status, 0);
    assertStoppedStatsResult(stoppedStats.json.result, socketPath, "after c80 stop");
    assert.strictEqual(fs.existsSync(socketPath), false);

    // Start fresh c80d -> ZERO residual events from before stop (only the new warm call exists).
    const warm2 = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "after-restart-agent" },
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warm2.status, 0);

    const postRestartStats = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(postRestartStats.status, 0);
    const pr = postRestartStats.json.result;
    assert.strictEqual(pr.running, true);
    assert.notStrictEqual(pr.pid, oldPid, "restarted daemon must have a new PID");
    assert.strictEqual(pr.totalCalls, 1, "restarted daemon must contain ZERO residual events from prior daemon");
    assert.deepStrictEqual(Object.keys(pr.byCommand), ["warm"]);
    assert.deepStrictEqual(Object.keys(pr.byActor), ["after-restart-agent"]);
    assert.strictEqual(pr.byActor["before-stop-agent"], undefined);

    // Stop before Part B.
    await runC80(["stop", "--root", sb.ws, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });

    // Part B: C80_IDLE_MS=400 idle reap wipes in-memory stats and c80 stats does NOT respawn it.
    const warmIdle = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_IDLE_MS: "400", C80_AGENT_ID: "idle-agent" },
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(warmIdle.status, 0);

    // Wait up to 4s for idle reap without sending any daemon-activity RPC except non-spawning status check?
    // Note: `status` itself resets idle timer on c80d, so sleep past 400ms first before checking!
    await sleep(900);
    let reaped = false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (!fs.existsSync(socketPath)) {
        reaped = true;
        break;
      }
      await sleep(250);
    }
    assert.strictEqual(reaped, true, `c80d with C80_IDLE_MS=400 must reap cleanly (socket=${socketPath})`);

    const idleReapedStats = await runC80(["stats", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(idleReapedStats.status, 0);
    assertStoppedStatsResult(idleReapedStats.json.result, socketPath, "after idle reap");
    assert.strictEqual(fs.existsSync(socketPath), false, "stats after idle reap must NOT respawn c80d");
  });
});
