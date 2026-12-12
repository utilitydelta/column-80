"use strict";

// White-box unit and integration tests for local in-memory session stats:
//   1. `statsCore` purity (zero imports) and exported constants.
//   2. `parseSinceArg` leap years, impossible calendar dates, fractional ms,
//      years < 100, timezone bounds, and duration overflow rejection.
//   3. `sanitizeTarget`, `sanitizeActor`, and `resolveActorId` control-char
//      stripping, whitespace collapsing, and UTF-16 surrogate-pair boundaries.
//   4. `SessionStatsLog` multi-lap ring wraparound (100 events into cap 7,
//      cap 1), snapshot immutability, prototype-key safety (`__proto__`,
//      `constructor`, `toString`), and defensive normalization of NaN /
//      Infinity / negative / mismatched inputs.
//   5. `formatStatsText` across stopped, empty running, populated + errors +
//      dropped + `--recent` + `reset=true` views.
//   6. Non-spawning zero-disk `tryRecordStat` when runtime dir does not exist,
//      40-way concurrent `recordStat` burst, and malformed NDJSON frame
//      rejection without crashing `c80d`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const STATS_CORE_SRC = path.join(REPO_ROOT, "src", "cli", "statsCore.ts");

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v85-p2-impl",
  [
    'export { MAX_STATS_EVENTS, SHELL_CAP_BYTES, MAX_ACTOR_LEN, MAX_TARGET_LEN, RECORDED_COMMANDS, resolveActorId, parseSinceArg, sanitizeTarget, sanitizeActor, normalizeActorFilter, emptyStoppedStatsResult, SessionStatsLog } from "../src/cli/statsCore";',
    'export { formatStatsText, runStats, tryRecordStat } from "../src/cli/commands/stats";',
    'export { peekSocketPathFor, requestOnce } from "../src/cli/daemonClient";',
  ].join("\n") + "\n",
);

const activeSandboxes = new Set();
const trackedPids = new Set();
const tmpDirs = [];

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "600000",
    };
    for (const key of ACTOR_ENV_VARS) {
      delete env[key];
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
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms`));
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
      resolve({ status, signal, stdout, stderr, json });
    });
  });
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);
  if (fs.existsSync(sb.ws) && fs.existsSync(sb.runtimeDir)) {
    try {
      const st = await runC80(["status", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 10000,
      });
      if (st.json?.result?.pid) {
        trackedPids.add(st.json.result.pid);
      }
      await runC80(["stop", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 10000,
      });
    } catch {
      // fallback pid reap in test.after
    }
  }
  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withIsolatedWorkspace(tag, fn) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85i2-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85i2-${tag}-w-`)));
  initGitRepo(ws);
  const sb = { runtimeDir, ws };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

test.after(() => {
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
// 1. Purity & Constants
// ---------------------------------------------------------------------------

test("statsCore has zero imports (no fs, net, path, or vscode) and exact frozen constants", () => {
  const source = fs.readFileSync(STATS_CORE_SRC, "utf8");
  assert.doesNotMatch(source, /^\s*import\s+/m, "statsCore.ts must have zero import statements");
  assert.doesNotMatch(source, /\brequire\s*\(/, "statsCore.ts must have zero require() calls");

  assert.strictEqual(mod.MAX_STATS_EVENTS, 50_000);
  assert.strictEqual(mod.SHELL_CAP_BYTES, 10_240);
  assert.strictEqual(mod.MAX_ACTOR_LEN, 96);
  assert.strictEqual(mod.MAX_TARGET_LEN, 160);
  assert.deepStrictEqual(
    [...mod.RECORDED_COMMANDS].sort(),
    ["body", "callers", "find", "outline", "pack", "refs", "shape", "verify", "warm"],
  );
});

// ---------------------------------------------------------------------------
// 2. parseSinceArg edge cases
// ---------------------------------------------------------------------------

test("parseSinceArg validates leap years, calendar rollover traps, fractional ms, tz bounds, and duration overflow", () => {
  const NOW = Date.parse("2026-12-09T12:00:00.000Z");

  const validRows = [
    { name: "leap year 2024-02-29", raw: "2024-02-29T00:00:00Z", expected: Date.parse("2024-02-29T00:00:00Z") },
    { name: "century leap year 2000-02-29", raw: "2000-02-29T23:59:59Z", expected: Date.parse("2000-02-29T23:59:59Z") },
    { name: "1-digit fractional seconds (.5Z)", raw: "2026-12-09T10:30:00.5Z", expected: Date.parse("2026-12-09T10:30:00.500Z") },
    { name: "2-digit fractional seconds (.05Z)", raw: "2026-12-09T10:30:00.05Z", expected: Date.parse("2026-12-09T10:30:00.050Z") },
    { name: "6-digit fractional seconds truncates to ms", raw: "2026-12-09T10:30:00.123999Z", expected: Date.parse("2026-12-09T10:30:00.123Z") },
    { name: "two-digit year 0050 stays year 50 (not 1950)", raw: "0050-01-01T00:00:00Z", expected: Date.parse("0050-01-01T00:00:00Z") },
    { name: "max valid tz offset +23:59", raw: "2026-12-09T23:59:00+23:59", expected: Date.parse("2026-12-09T00:00:00Z") },
    { name: "1s minimum duration", raw: "1s", expected: NOW - 1_000 },
    { name: "365d duration", raw: "365d", expected: NOW - 365 * 86_400_000 },
  ];

  for (const row of validRows) {
    assert.strictEqual(mod.parseSinceArg(row.raw, NOW), row.expected, `valid row "${row.name}"`);
  }

  const invalidRows = [
    { name: "non-leap 2026-02-29", raw: "2026-02-29T00:00:00Z" },
    { name: "century non-leap 1900-02-29", raw: "1900-02-29T00:00:00Z" },
    { name: "Feb 31 rollover trap", raw: "2026-02-31T00:00:00Z" },
    { name: "Apr 31 rollover trap", raw: "2026-04-31T00:00:00Z" },
    { name: "month 13", raw: "2026-13-01T00:00:00Z" },
    { name: "month 00", raw: "2026-00-01T00:00:00Z" },
    { name: "day 00", raw: "2026-01-00T00:00:00Z" },
    { name: "hour 24", raw: "2026-12-09T24:00:00Z" },
    { name: "minute 60", raw: "2026-12-09T12:60:00Z" },
    { name: "second 60", raw: "2026-12-09T12:00:60Z" },
    { name: "tz hour 24", raw: "2026-12-09T12:00:00+24:00" },
    { name: "tz minute 60", raw: "2026-12-09T12:00:00-05:60" },
    { name: "date without time", raw: "2026-12-09" },
    { name: "timestamp without timezone", raw: "2026-12-09T12:00:00" },
    { name: "uppercase duration unit", raw: "30M" },
    { name: "duration exceeding MAX_SAFE_INTEGER", raw: "99999999999999999999d" },
    { name: "duration exceeding ECMAScript Date range", raw: "100000001d" },
    { name: "huge seconds overflow", raw: "9999999999999999s" },
    { name: "non-string input", raw: 12345 },
  ];

  for (const row of invalidRows) {
    assert.strictEqual(mod.parseSinceArg(row.raw, NOW), null, `invalid row "${row.name}" (${JSON.stringify(row.raw)})`);
  }

  assert.strictEqual(mod.parseSinceArg("10m", Number.NaN), null, "non-finite nowMs must return null");
  assert.strictEqual(mod.parseSinceArg("10m", Number.POSITIVE_INFINITY), null, "infinite nowMs must return null");
});

// ---------------------------------------------------------------------------
// 3. sanitizeTarget & sanitizeActor edge cases
// ---------------------------------------------------------------------------

test("sanitizeTarget and sanitizeActor strip control chars, collapse spaces, and never split surrogate pairs", () => {
  const targetRows = [
    { name: "undefined -> undefined", raw: undefined, expected: undefined },
    { name: "empty -> undefined", raw: "", expected: undefined },
    { name: "control chars only -> undefined", raw: "\x00\x07\x1b\r\n\t\x7f", expected: undefined },
    { name: "multiline & tabs collapsed to single space", raw: "  src/a.ts\r\n\t  src/b.ts\x00end  ", expected: "src/a.ts src/b.ts end" },
    { name: "exact 160 chars preserved", raw: "t".repeat(160), expected: "t".repeat(160) },
    { name: "161 chars capped to 160", raw: "t".repeat(161), expected: "t".repeat(160) },
    { name: "surrogate straddling 160 drops high surrogate", raw: `${"a".repeat(159)}🚀tail`, expected: "a".repeat(159) },
    { name: "surrogate fitting inside 160 stays intact", raw: `${"a".repeat(158)}🚀tail`, expected: `${"a".repeat(158)}🚀` },
    { name: "trailing space after cap is trimmed", raw: `${"a".repeat(159)} tail`, expected: "a".repeat(159) },
  ];

  for (const row of targetRows) {
    const got = mod.sanitizeTarget(row.raw);
    assert.strictEqual(got, row.expected, `target row "${row.name}"`);
    if (got !== undefined) {
      assert.ok(got.length <= 160, `target row "${row.name}": length ${got.length} > 160`);
      assert.strictEqual(hasLoneSurrogate(got), false, `target row "${row.name}": lone surrogate`);
    }
  }

  const actorRows = [
    { name: "undefined -> local", raw: undefined, expected: "local" },
    { name: "control chars only -> local", raw: "\x00\x01\x1b\n", expected: "local" },
    { name: "embedded newline becomes space", raw: "agent\nline2", expected: "agent line2" },
    { name: "surrogate straddling 96 drops high surrogate", raw: `${"x".repeat(95)}🚀tail`, expected: "x".repeat(95) },
    { name: "surrogate fitting inside 96 stays intact", raw: `${"x".repeat(94)}🚀tail`, expected: `${"x".repeat(94)}🚀` },
  ];

  for (const row of actorRows) {
    const got = mod.sanitizeActor(row.raw);
    assert.strictEqual(got, row.expected, `actor row "${row.name}"`);
    assert.ok(got.length > 0 && got.length <= 96, `actor row "${row.name}": length ${got.length}`);
    assert.strictEqual(hasLoneSurrogate(got), false, `actor row "${row.name}": lone surrogate`);
  }

  // Control-char-only higher priority var is skipped in favor of next valid var.
  assert.strictEqual(
    mod.resolveActorId({
      C80_AGENT_ID: "\x00\r\n\t",
      ANTIGRAVITY_CONVERSATION_ID: "conv-fallback",
    }),
    "conv-fallback",
  );

  // normalizeActorFilter rejects blank and control-only values identically across CLI & core.
  const filterRows = [
    { name: "undefined", raw: undefined, expected: undefined },
    { name: "spaces only", raw: "   \t  ", expected: undefined },
    { name: "ESC + BEL only", raw: "\x1b\x07", expected: undefined },
    { name: "NUL + DEL + CR/LF only", raw: "\x00\x7f\r\n", expected: undefined },
    { name: "control chars around valid id", raw: "\x1bagent-42\x07", expected: "agent-42" },
    { name: "surrogate straddling 96", raw: `${"z".repeat(95)}🚀tail`, expected: "z".repeat(95) },
  ];
  for (const row of filterRows) {
    const got = mod.normalizeActorFilter(row.raw);
    assert.strictEqual(got, row.expected, `normalizeActorFilter row "${row.name}"`);
    if (got !== undefined) {
      assert.strictEqual(hasLoneSurrogate(got), false, `normalizeActorFilter lone surrogate "${row.name}"`);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. SessionStatsLog multi-lap wraparound, immutability, prototype-key safety
// ---------------------------------------------------------------------------

test("SessionStatsLog survives 100 events into cap=7 (14+ laps) and cap=1 degenerate ring with exact counters", () => {
  const T0 = Date.parse("2026-12-09T08:00:00.000Z");
  const log = new mod.SessionStatsLog(7, T0);

  let expectedBytes = 0;
  let expectedMs = 0;
  let expectedShellCap = 0;
  let expectedOk = 0;
  let expectedDiag = 0;
  let expectedErr = 0;

  for (let i = 0; i < 100; i += 1) {
    const exitCode = i % 10 === 0 ? 2 : i % 5 === 0 ? 1 : 0;
    const ok = exitCode !== 2;
    const outBytes = i % 7 === 0 ? 11_000 + i : 200 + i;
    const queryMs = 5 + (i % 13);
    expectedBytes += outBytes;
    expectedMs += queryMs;
    if (outBytes > 10_240) expectedShellCap += 1;
    if (exitCode === 1) expectedDiag += 1;
    else if (exitCode === 0 && ok) expectedOk += 1;
    else expectedErr += 1;

    log.record({
      ts: T0 + i * 100,
      actor: i % 2 === 0 ? "even-agent" : "odd-agent",
      command: i % 3 === 0 ? "outline" : "body",
      languageId: "rust",
      target: `src/f${i}.rs`,
      ok,
      exitCode,
      ...(exitCode === 2 ? { errorCode: "not-found" } : {}),
      queryMs,
      outBytes,
      batchCount: 1,
      truncated: false,
      shellCapExceeded: outBytes > 10_240,
    });
  }

  const snap = log.snapshot({ recent: 20 });
  assert.strictEqual(snap.totalCalls, 100);
  assert.strictEqual(snap.okCalls, expectedOk);
  assert.strictEqual(snap.diagnosticsCalls, expectedDiag);
  assert.strictEqual(snap.errorCalls, expectedErr);
  assert.strictEqual(snap.totalOutputBytes, expectedBytes);
  assert.strictEqual(snap.totalQueryMs, expectedMs);
  assert.strictEqual(snap.shellTruncatedCalls, expectedShellCap);
  assert.strictEqual(snap.droppedEvents, 93);
  assert.strictEqual(snap.retainedEvents, 7);
  assert.strictEqual(snap.maxEvents, 7);
  assert.deepStrictEqual(
    snap.recent.map((e) => e.ts),
    [93, 94, 95, 96, 97, 98, 99].map((i) => T0 + i * 100),
    "retained 7 events must be #93..#99 in chronological order",
  );

  const snap3 = log.snapshot({ recent: 3 });
  assert.deepStrictEqual(
    snap3.recent.map((e) => e.ts),
    [97, 98, 99].map((i) => T0 + i * 100),
  );

  // Filtered view only sees retained events #93..#99 -> even indices are 94, 96, 98 (3 events).
  const snapEven = log.snapshot({ actor: "even-agent", recent: 10 });
  assert.strictEqual(snapEven.totalCalls, 3);
  assert.strictEqual(snapEven.droppedEvents, 93);
  assert.deepStrictEqual(
    snapEven.recent.map((e) => e.ts),
    [94, 96, 98].map((i) => T0 + i * 100),
  );

  // Snapshot mutation must not corrupt internal state.
  snap.byActor["even-agent"].calls = 9999;
  snap.recent[0].actor = "tampered";
  const snapAgain = log.snapshot({ recent: 7 });
  assert.strictEqual(snapAgain.byActor["even-agent"].calls, 50);
  assert.strictEqual(snapAgain.recent[0].actor, "odd-agent");

  // Cap = 1 degenerate ring buffer.
  const cap1 = new mod.SessionStatsLog(1, T0);
  for (let i = 0; i < 5; i += 1) {
    cap1.record({
      ts: T0 + i,
      actor: `a${i}`,
      command: "verify",
      ok: true,
      exitCode: 0,
      queryMs: 1,
      outBytes: 10,
      batchCount: 1,
      truncated: false,
      shellCapExceeded: false,
    });
  }
  const snapCap1 = cap1.snapshot({ recent: 5 });
  assert.strictEqual(snapCap1.totalCalls, 5);
  assert.strictEqual(snapCap1.droppedEvents, 4);
  assert.strictEqual(snapCap1.retainedEvents, 1);
  assert.strictEqual(snapCap1.recent.length, 1);
  assert.strictEqual(snapCap1.recent[0].actor, "a4");
});

test("SessionStatsLog handles prototype-named keys safely without polluting Object.prototype", () => {
  const T0 = Date.parse("2026-12-09T09:00:00.000Z");
  const log = new mod.SessionStatsLog(10, T0);
  const dangerousKeys = ["__proto__", "constructor", "toString", "hasOwnProperty"];

  for (const [idx, key] of dangerousKeys.entries()) {
    log.record({
      ts: T0 + idx,
      actor: key,
      command: key,
      languageId: key,
      ok: false,
      exitCode: 2,
      errorCode: key,
      queryMs: 10,
      outBytes: 50,
      batchCount: 1,
      truncated: false,
      shellCapExceeded: false,
    });
  }

  const snap = log.snapshot({ recent: 10 });
  assert.strictEqual(Object.getPrototypeOf(snap.byActor), Object.prototype);
  assert.strictEqual(Object.getPrototypeOf(snap.byCommand), Object.prototype);
  assert.strictEqual(Object.getPrototypeOf(snap.byErrorCode), Object.prototype);
  assert.strictEqual(Object.prototype.calls, undefined, "Object.prototype must not be polluted");
  assert.strictEqual(snap.totalCalls, 4);
  for (const key of dangerousKeys) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(snap.byActor, key), true, `byActor missing ${key}`);
    assert.strictEqual(snap.byActor[key].calls, 1, `byActor[${key}].calls`);
    assert.strictEqual(snap.byErrorCode[key], 1, `byErrorCode[${key}]`);
  }

  // Filter by "__proto__" actor specifically.
  const protoFiltered = log.snapshot({ actor: "__proto__" });
  assert.strictEqual(protoFiltered.totalCalls, 1);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(protoFiltered.byActor, "__proto__"), true);
});

// ---------------------------------------------------------------------------
// 5. Defensive normalization of malformed inputs
// ---------------------------------------------------------------------------

test("SessionStatsLog.record defensively normalizes NaN, Infinity, negative numbers, inverted shellCapExceeded, and null payloads", () => {
  const T0 = Date.parse("2026-12-09T09:00:00.000Z");
  const fallbackLog = new mod.SessionStatsLog(-10, Number.NaN);
  assert.strictEqual(fallbackLog.snapshot().maxEvents, 50_000, "invalid maxEvents falls back to MAX_STATS_EVENTS");

  const log = new mod.SessionStatsLog(10, T0);

  const ev1 = log.record({
    ts: Number.NaN,
    actor: "tester",
    command: "outline",
    languageId: "   ",
    target: "   ",
    ok: true,
    exitCode: Number.NaN,
    errorCode: "",
    queryMs: -50,
    outBytes: -200,
    batchCount: 0,
    truncated: false,
    shellCapExceeded: true, // lies: outBytes normalized to 0 -> must become false
  });
  assert.ok(Number.isFinite(ev1.ts));
  assert.strictEqual(ev1.exitCode, 0);
  assert.strictEqual(ev1.queryMs, 0);
  assert.strictEqual(ev1.outBytes, 0);
  assert.strictEqual(ev1.batchCount, 1);
  assert.strictEqual(ev1.shellCapExceeded, false);
  assert.strictEqual("languageId" in ev1, false);
  assert.strictEqual("target" in ev1, false);
  assert.strictEqual("errorCode" in ev1, false);

  const ev2 = log.record({
    ts: T0 + 100,
    actor: "tester",
    command: "body",
    ok: true,
    exitCode: 0,
    queryMs: Number.POSITIVE_INFINITY,
    outBytes: 10_241.9,
    batchCount: 3.8,
    truncated: true,
    shellCapExceeded: false, // lies: 10241 > 10240 -> must become true
  });
  assert.strictEqual(ev2.queryMs, 0);
  assert.strictEqual(ev2.outBytes, 10_241);
  assert.strictEqual(ev2.batchCount, 3);
  assert.strictEqual(ev2.shellCapExceeded, true);

  const ev3 = log.record(null);
  assert.strictEqual(ev3.actor, "local");
  assert.strictEqual(ev3.command, "unknown");
  assert.strictEqual(ev3.ok, false);
  assert.strictEqual(ev3.exitCode, 2);
  assert.strictEqual(ev3.outBytes, 0);

  const snap = log.snapshot();
  assert.strictEqual(snap.totalCalls, 3);
  assert.strictEqual(snap.okCalls, 2);
  assert.strictEqual(snap.errorCalls, 1);
  assert.strictEqual(snap.shellTruncatedCalls, 1);
  assert.strictEqual(snap.totalOutputBytes, 10_241);
  assert.strictEqual(snap.totalQueryMs, 0);
  assert.deepStrictEqual(snap.byLanguage, {});
  assert.deepStrictEqual(snap.byErrorCode, {});
});

// ---------------------------------------------------------------------------
// 6. formatStatsText rendering across states
// ---------------------------------------------------------------------------

test("formatStatsText renders stopped, empty running, and populated+errors+dropped+recent+reset views cleanly", () => {
  const stoppedText = mod.formatStatsText(mod.emptyStoppedStatsResult("/tmp/x.sock"));
  assert.strictEqual(stoppedText, "stopped socket=/tmp/x.sock (no in-memory session stats)");

  const T0 = Date.parse("2026-12-09T10:00:00.000Z");
  const log = new mod.SessionStatsLog(2, T0);
  const meta = { running: true, pid: 4242, socketPath: "/tmp/x.sock", uptimeMs: 125_000 };

  // Empty running daemon.
  const emptyText = mod.formatStatsText(log.snapshot(undefined, meta));
  assert.match(emptyText, /^running pid=4242 uptime=2m5s since=2026-12-09T10:00:00\.000Z/m);
  assert.match(emptyText, /totals: 0 calls \(0 ok, 0 diag, 0 err\)/);
  assert.ok(!emptyText.includes("\nactors:"), "0-call report omits empty actors section");
  assert.ok(!emptyText.includes("\nerrors:"), "0-error report omits empty errors section");

  // Push 3 events into cap=2 so dropped=1, with 1 ok >10KB, 1 diag, 1 error.
  log.record({
    ts: T0 + 1000,
    actor: "coord",
    command: "outline",
    languageId: "rust",
    target: "src/lib.rs",
    ok: true,
    exitCode: 0,
    queryMs: 25,
    outBytes: 12_000,
    batchCount: 2,
    truncated: false,
    shellCapExceeded: true,
  });
  log.record({
    ts: T0 + 2000,
    actor: "sub-1",
    command: "verify",
    languageId: "rust",
    target: "src/lib.rs",
    ok: true,
    exitCode: 1,
    queryMs: 180,
    outBytes: 600,
    batchCount: 1,
    truncated: false,
    shellCapExceeded: false,
  });
  log.record({
    ts: T0 + 3000,
    actor: "sub-1",
    command: "shape",
    languageId: "typescript",
    target: "MissingType",
    ok: false,
    exitCode: 2,
    errorCode: "not-found",
    queryMs: 12,
    outBytes: 180,
    batchCount: 1,
    truncated: false,
    shellCapExceeded: false,
  });

  const resetRes = log.reset({ recent: 5 }, T0 + 5000, meta);
  const fullText = mod.formatStatsText(resetRes);
  assert.match(fullText, /\breset=true\b/, "reset view must show reset=true");
  assert.match(fullText, /dropped: 1/, "dropped ring events must be shown");
  assert.match(fullText, />10KB: 1/, "shell-cap count must be shown");
  assert.match(fullText, /~3195 tok/, "estimated output tokens ceil(12780/4) must be shown");
  assert.match(fullText, /actors:\n[\s\S]*sub-1[\s\S]*coord/);
  assert.match(fullText, /commands:\n[\s\S]*outline[\s\S]*shape[\s\S]*verify/);
  assert.match(fullText, /languages:\n[\s\S]*rust[\s\S]*typescript/);
  assert.match(fullText, /errors:\n\s+not-found: 1/);
  assert.match(fullText, /recent \(2\):\n[\s\S]*diag\(1\)[\s\S]*err\(not-found\)/);
});

// ---------------------------------------------------------------------------
// 7. Non-spawning zero-disk tryRecordStat + concurrent burst into live c80d
// ---------------------------------------------------------------------------

test("peekSocketPathFor and runStats handle missing, symlink, file, and long C80_RUNTIME_DIR without creating dirs or throwing", async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c85i2-probe-")));
  tmpDirs.push(parent);
  const ws = path.join(parent, "ws");
  fs.mkdirSync(ws, { recursive: true });
  initGitRepo(ws);

  const realTarget = path.join(parent, "real-dir");
  fs.mkdirSync(realTarget, { recursive: true, mode: 0o700 });
  const symlinkRt = path.join(parent, "symlink-rt");
  fs.symlinkSync(realTarget, symlinkRt, process.platform === "win32" ? "junction" : "dir");
  const fileRt = path.join(parent, "file-rt");
  fs.writeFileSync(fileRt, "not-a-dir", "utf8");
  const absentRt = path.join(parent, "nested", "absent-rt");

  const prevRt = process.env.C80_RUNTIME_DIR;
  try {
    // 1. Missing nested runtime dir: zero disk creation.
    process.env.C80_RUNTIME_DIR = absentRt;
    const absentSock = mod.peekSocketPathFor(ws);
    assert.ok(absentSock.endsWith(".sock") || process.platform === "win32");
    assert.strictEqual(fs.existsSync(path.join(parent, "nested")), false, "peekSocketPathFor must not create missing parent dirs");
    await assert.rejects(() => mod.requestOnce(ws, "ping", undefined, 500));
    assert.strictEqual(fs.existsSync(path.join(parent, "nested")), false, "requestOnce must not create missing parent dirs");

    // 2. Symlink and regular-file runtime dirs: peek never throws; requestOnce rejects unsafe; runStats degrades cleanly.
    if (process.platform !== "win32") {
      for (const unsafeDir of [symlinkRt, `${symlinkRt}/`, fileRt]) {
        process.env.C80_RUNTIME_DIR = unsafeDir;
        const peeked = mod.peekSocketPathFor(ws);
        assert.strictEqual(typeof peeked, "string");
        assert.ok(peeked.length > 0);
        await assert.rejects(
          () => mod.requestOnce(ws, "ping", undefined, 500),
          /unsafe runtime directory/,
          `requestOnce must reject unsafe runtime dir ${unsafeDir}`,
        );
        const outcome = await mod.runStats({ root: ws });
        assert.strictEqual(outcome.exitCode, 0);
        assert.strictEqual(outcome.envelope.ok, true);
        assert.strictEqual(outcome.envelope.result.running, false);
      }
    }
  } finally {
    if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
    else process.env.C80_RUNTIME_DIR = prevRt;
  }

  // 3. CLI subprocess check: symlink C80_RUNTIME_DIR must emit valid JSON envelope on `c80 stats --json`.
  if (process.platform !== "win32") {
    const cliRes = await runC80(["stats", "--root", ws, "--json"], { cwd: ws, runtimeDir: symlinkRt });
    assert.strictEqual(cliRes.status, 0, `c80 stats --json on symlink runtime dir failed: ${cliRes.stderr}`);
    assert.ok(cliRes.json !== null, `expected valid JSON envelope, got stdout=${cliRes.stdout}`);
    assert.strictEqual(cliRes.json.ok, true);
    assert.strictEqual(cliRes.json.result.running, false);
  }
});

test("recordStat RPC rejects non-recorded commands and non-object payloads with bad-request error code", async () => {
  await withIsolatedWorkspace("bad-rpc", async (sb) => {
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(warm.status, 0);
    await runC80(["stats", "--reset", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });

    const prevRt = process.env.C80_RUNTIME_DIR;
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    try {
      const badPayloads = [
        { name: "undefined params", params: undefined },
        { name: "null params", params: null },
        { name: "array params", params: ["outline"] },
        { name: "primitive string params", params: "outline" },
        { name: "non-recorded command status", params: { command: "status" } },
        { name: "non-recorded command stop", params: { command: "stop" } },
        { name: "non-recorded command skill", params: { command: "skill" } },
        { name: "non-recorded command stats", params: { command: "stats" } },
        { name: "command with whitespace", params: { command: "outline " } },
      ];
      for (const row of badPayloads) {
        await assert.rejects(
          () => mod.requestOnce(sb.ws, "recordStat", row.params, 2000),
          (err) => err instanceof Error && err.code === "bad-request",
          `row "${row.name}" must fail with code="bad-request"`,
        );
      }
    } finally {
      if (prevRt === undefined) delete process.env.C80_RUNTIME_DIR;
      else process.env.C80_RUNTIME_DIR = prevRt;
    }

    const stats = await runC80(["stats", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stats.status, 0);
    assert.strictEqual(stats.json.result.totalCalls, 0);
  });
});

test("tryRecordStat with a non-existent C80_RUNTIME_DIR does not create the directory or spawn c80d", async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c85i2-nodir-")));
  tmpDirs.push(parent);
  const absentRuntimeDir = path.join(parent, "never-created-rt");

  const prev = process.env.C80_RUNTIME_DIR;
  process.env.C80_RUNTIME_DIR = absentRuntimeDir;
  try {
    await mod.tryRecordStat(parent, {
      ts: Date.now(),
      actor: "local",
      command: "verify",
      ok: true,
      exitCode: 0,
      queryMs: 10,
      outBytes: 50,
      batchCount: 1,
      truncated: false,
      shellCapExceeded: false,
    });
    assert.strictEqual(
      fs.existsSync(absentRuntimeDir),
      false,
      "tryRecordStat must NOT create a missing C80_RUNTIME_DIR when no daemon is running",
    );
  } finally {
    if (prev === undefined) {
      delete process.env.C80_RUNTIME_DIR;
    } else {
      process.env.C80_RUNTIME_DIR = prev;
    }
  }
});

test("concurrent 40-event recordStat burst into one live c80d records exact aggregates with zero dropped RPCs", async () => {
  await withIsolatedWorkspace("burst", async (sb) => {
    // Start a zero-LSP c80d via warm --lang python on empty repo.
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "burst-init" },
    });
    assert.strictEqual(warm.status, 0, `warm failed:\n${warm.stdout}\n${warm.stderr}`);

    const prevRt = process.env.C80_RUNTIME_DIR;
    process.env.C80_RUNTIME_DIR = sb.runtimeDir;
    try {
      const actors = ["worker-0", "worker-1", "worker-2", "worker-3"];
      const commands = ["outline", "body", "pack", "shape", "callers", "verify"];
      const burst = [];
      let expectedBurstBytes = 0;
      let expectedBurstShellCap = 0;
      let expectedBurstOk = 0;
      let expectedBurstDiag = 0;
      let expectedBurstErr = 0;

      for (let i = 0; i < 40; i += 1) {
        const exitCode = i % 8 === 7 ? 2 : i % 8 === 6 ? 1 : 0;
        const ok = exitCode !== 2;
        const outBytes = i % 5 === 0 ? 11_000 + i : 300 + i;
        expectedBurstBytes += outBytes;
        if (outBytes > 10_240) expectedBurstShellCap += 1;
        if (exitCode === 1) expectedBurstDiag += 1;
        else if (exitCode === 0 && ok) expectedBurstOk += 1;
        else expectedBurstErr += 1;

        burst.push(
          mod.requestOnce(
            sb.ws,
            "recordStat",
            {
              ts: Date.now() + i,
              actor: actors[i % actors.length],
              command: commands[i % commands.length],
              languageId: i % 2 === 0 ? "typescript" : "go",
              target: `src/item_${i}.ts`,
              ok,
              exitCode,
              ...(exitCode === 2 ? { errorCode: "ambiguous-symbol" } : {}),
              queryMs: 10 + i,
              outBytes,
              batchCount: 1,
              truncated: false,
              shellCapExceeded: outBytes > 10_240,
            },
            2000,
          ),
        );
      }

      const replies = await Promise.all(burst);
      assert.strictEqual(replies.length, 40);
      assert.ok(replies.every((r) => r && r.recorded === true));

      const stats = await runC80(["stats", "--root", sb.ws, "--recent", "5", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(stats.status, 0);
      const r = stats.json.result;
      assert.strictEqual(r.running, true);
      assert.strictEqual(r.totalCalls, 41, "1 warm + 40 burst events");
      assert.strictEqual(r.okCalls, 1 + expectedBurstOk);
      assert.strictEqual(r.diagnosticsCalls, expectedBurstDiag);
      assert.strictEqual(r.errorCalls, expectedBurstErr);
      assert.strictEqual(r.shellTruncatedCalls, expectedBurstShellCap);
      assert.strictEqual(r.byErrorCode["ambiguous-symbol"], expectedBurstErr);
      assert.strictEqual(r.totalOutputBytes, Buffer.byteLength(warm.stdout, "utf8") + expectedBurstBytes);
      assert.strictEqual(r.recent.length, 5);
      for (const a of actors) {
        assert.strictEqual(r.byActor[a].calls, 10, `actor ${a} must have exact 10 calls`);
      }

      // Check text mode with --recent 5 and --equals flags.
      const textRes = await runC80(["stats", `--root=${sb.ws}`, "--actor=worker-0", "--recent=5"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(textRes.status, 0);
      assert.match(textRes.stdout, /totals: 10 calls/);
      assert.match(textRes.stdout, /recent \(5\):/);
    } finally {
      if (prevRt === undefined) {
        delete process.env.C80_RUNTIME_DIR;
      } else {
        process.env.C80_RUNTIME_DIR = prevRt;
      }
    }
  });
});

function sendRawNdjson(socketPath, line, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    let data = "";
    let done = false;
    const finish = (err, reply) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(reply);
    };
    const timer = setTimeout(() => finish(new Error(`timed out waiting for reply to ${line}`)), timeoutMs);
    socket.on("connect", () => {
      socket.write(`${line}\n`);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      const nl = data.indexOf("\n");
      if (nl >= 0) {
        try {
          finish(null, JSON.parse(data.slice(0, nl)));
        } catch (err) {
          finish(err);
        }
      }
    });
    socket.on("error", (err) => finish(err));
    socket.on("close", () => finish(new Error(`socket closed before reply to ${line}`)));
  });
}

test("c80d rejects malformed, non-object, and invalid-method NDJSON frames with bad-request while preserving live state", async () => {
  await withIsolatedWorkspace("bad-frames", async (sb) => {
    const warm = await runC80(["warm", "--root", sb.ws, "--lang", "python", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: { C80_AGENT_ID: "frame-owner" },
    });
    assert.strictEqual(warm.status, 0, `warm failed:\n${warm.stdout}\n${warm.stderr}`);
    const { pid: daemonPid, socketPath } = warm.json.result;

    const cases = [
      { label: "syntax error", line: "{not-json", id: -1, message: "invalid JSON" },
      { label: "null frame", line: "null", id: -1, message: "request must be a JSON object" },
      { label: "number frame", line: "42", id: -1, message: "request must be a JSON object" },
      { label: "string frame", line: '"status"', id: -1, message: "request must be a JSON object" },
      { label: "boolean frame", line: "true", id: -1, message: "request must be a JSON object" },
      { label: "array frame", line: "[]", id: -1, message: "request must be a JSON object" },
      {
        label: "empty object",
        line: "{}",
        id: -1,
        message: "request method must be a non-empty string",
      },
      {
        label: "numeric id with empty method",
        line: '{"id":7,"method":""}',
        id: 7,
        message: "request method must be a non-empty string",
      },
      {
        label: "string id with non-string method",
        line: '{"id":"req-9","method":123}',
        id: "req-9",
        message: "request method must be a non-empty string",
      },
      {
        label: "non-scalar id defaults to -1 on missing method",
        line: '{"id":{"nested":1},"method":null}',
        id: -1,
        message: "request method must be a non-empty string",
      },
    ];

    for (const row of cases) {
      const reply = await sendRawNdjson(socketPath, row.line);
      assert.deepStrictEqual(
        reply,
        {
          id: row.id,
          ok: false,
          error: { code: "bad-request", message: row.message },
        },
        `case '${row.label}' mismatch`,
      );
    }

    // Valid status request with non-scalar id still normalizes id to -1 and succeeds.
    const normalizedReply = await sendRawNdjson(socketPath, '{"id":null,"method":"status"}');
    assert.strictEqual(normalizedReply.id, -1);
    assert.strictEqual(normalizedReply.ok, true);
    assert.strictEqual(normalizedReply.result.pid, daemonPid);

    // Daemon stays on the same PID with original stats intact.
    const stats = await runC80(["stats", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(stats.status, 0);
    assert.strictEqual(stats.json.result.running, true);
    assert.strictEqual(stats.json.result.pid, daemonPid);
    assert.strictEqual(stats.json.result.totalCalls, 1);
    assert.strictEqual(stats.json.result.byActor["frame-owner"].calls, 1);
  });
});
