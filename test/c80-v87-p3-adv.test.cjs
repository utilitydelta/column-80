"use strict";

// Phase 3 Adversarial Review reproductions for session-v87 (`c80` CLI v0.4.0 —
// Benchmark Report & Metric-Audit Honesty Gate).
//
// Verifies arithmetic, metric classification, and transcript-to-report parity
// for `session-v87/bench/runner-v04.mjs`, `session-v87/bench/results/v04-eval-all.json`,
// and `session-v87/bench/report-v04.md` against the raw JSONL transcripts.
// Skips cleanly when gitignored `session-v87/bench/` artifacts are absent.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p3-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const BENCH_DIR = path.join(REPO_ROOT, "session-v87", "bench");
const REPORT_PATH = path.join(BENCH_DIR, "report-v04.md");
const RESULTS_PATH = path.join(BENCH_DIR, "results", "v04-eval-all.json");
const RUNNER_PATH = path.join(BENCH_DIR, "runner-v04.mjs");

function loadBenchArtifacts(t) {
  for (const p of [REPORT_PATH, RESULTS_PATH, RUNNER_PATH]) {
    if (!fs.existsSync(p)) {
      t.skip(`session-v87 bench artifact absent in this checkout: ${path.relative(REPO_ROOT, p)}`);
      return null;
    }
  }
  const report = fs.readFileSync(REPORT_PATH, "utf8");
  const records = JSON.parse(fs.readFileSync(RESULTS_PATH, "utf8"));
  const runner = fs.readFileSync(RUNNER_PATH, "utf8");
  return { report, records, runner };
}

function readTranscriptToolCalls(relPath) {
  const full = path.join(REPO_ROOT, relPath);
  const lines = fs.readFileSync(full, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  const calls = [];
  let turn = 0;
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.event === "step_update" && ev.step_update?.state === "DONE") {
      const su = ev.step_update;
      if (su.step_type === "agent_response" && su.usage) {
        turn += 1;
      } else if (su.step_type === "tool") {
        calls.push({
          turn,
          tool: su.tool_name || su.tool_info?.name || "unknown",
          params: su.tool_info?.parameters || {},
          output: String(su.tool_info?.output || ""),
          error: String(su.tool_info?.error || ""),
        });
      }
    }
  }
  return calls;
}

test("P3-F1 [bench compileFailures]: c80 verify exit-2 CLI usage refusals must not be counted as compile failures", (t) => {
  const data = loadBenchArtifacts(t);
  if (!data) return;
  const { report, records } = data;

  for (const runId of ["GO-REF-1-v03-r1", "GO-REF-1-v03-r2"]) {
    const rec = records.find((r) => r.runId === runId);
    assert.ok(rec, `missing ${runId} in v04-eval-all.json`);
    const ds = rec.daemonStats;
    assert.strictEqual(
      ds.diagnosticsCalls,
      0,
      `${runId}: daemonStats confirms zero compiler diagnostics (exit 1) occurred`,
    );
    const verifyEvents = (ds.recent || []).filter((e) => e.command === "verify");
    assert.ok(
      verifyEvents.every((e) => e.exitCode !== 1),
      `${runId}: no c80 verify invocation returned EXIT_DIAGNOSTICS (1)`,
    );
    assert.strictEqual(
      rec.compileFailures,
      0,
      `${runId}: c80 verify exit-2 CLI usage refusal ('unexpected argument') must NOT increment compileFailures (got ${rec.compileFailures})`,
    );
  }

  assert.doesNotMatch(
    report,
    /\*\*Compile \/ Verify Retries \(`cmpFail`\)\*\*\s*\|\s*`2`\s*\|\s*\*\*`0`\*\*\s*\|\s*\*\*`-100%`\*\*/,
    "report-v04.md must not report 2 vs 0 (-100%) compile failures when all 12 runs had 0 actual compile errors",
  );
});

test("P3-F2 [bench read classification]: a 170-line slice (StartLine=1, EndLine=170) of 5,386-line sequencer.rs is a windowed read, not a full-file read", (t) => {
  const data = loadBenchArtifacts(t);
  if (!data) return;
  const { report, records } = data;

  const rec = records.find((r) => r.runId === "CEL-REF-1-v04-r1");
  assert.ok(rec, "missing CEL-REF-1-v04-r1 in v04-eval-all.json");

  const calls = readTranscriptToolCalls(rec.transcriptFile);
  const seqReads = calls.filter(
    (c) => c.tool === "read_file" && String(c.params.Path || "").endsWith("sequencer.rs"),
  );
  assert.strictEqual(seqReads.length, 12);

  // Every read_file call on 5,386-line sequencer.rs requested a narrow slice (< 200 lines).
  for (const rd of seqReads) {
    const m = /(\d+)\s+lines/.exec(rd.output);
    const totalLines = m ? Number(m[1]) : 0;
    assert.strictEqual(totalLines, 5386);
    assert.ok(
      Number(rd.params.EndLine) < totalLines,
      `expected every sequencer.rs read to end well before EOF (${totalLines}), got Start=${rd.params.StartLine} End=${rd.params.EndLine}`,
    );
  }

  assert.strictEqual(
    rec.rawFullReads,
    0,
    `CEL-REF-1-v04-r1 read 170/5386 lines (3.2%) at StartLine=1..EndLine=170; rawFullReads must be 0, got ${rec.rawFullReads}`,
  );
  assert.strictEqual(
    rec.rawFullLines,
    0,
    `CEL-REF-1-v04-r1 rawFullLines must be 0, got ${rec.rawFullLines}`,
  );
  assert.strictEqual(
    rec.rawWindowedLines,
    636,
    `CEL-REF-1-v04-r1 all 636 read lines were windowed, got rawWindowedLines=${rec.rawWindowedLines}`,
  );
  assert.doesNotMatch(
    report,
    /windowed\s+\*\*`-46\.3%`\*\*/,
    "report-v04.md must not report bogus windowed -46.3% (actual windowed read-line delta is -37.0%, 1,160L vs 1,842L)",
  );
});

test("P3-F3 [bench stats byte parity]: report-v04.md must cite actual c80 stats outBytes (2,919 B / 1,718 B / 784 B), not agy PTY wrapper lengths (3,051 B / 1,797 B / 851 B)", (t) => {
  const data = loadBenchArtifacts(t);
  if (!data) return;
  const { report, records } = data;

  const badgerRefs = records
    .find((r) => r.runId === "GO-REF-1-v04-r1")
    .daemonStats.recent.find((e) => e.command === "refs");
  const celRefs = records
    .find((r) => r.runId === "CEL-REF-1-v04-r1")
    .daemonStats.recent.find((e) => e.command === "refs" && e.target.endsWith("slow_path"));
  const rs3Callers = records
    .find((r) => r.runId === "RS-3-v04-r1")
    .daemonStats.recent.find((e) => e.command === "callers");

  assert.strictEqual(badgerRefs.outBytes, 2919);
  assert.strictEqual(celRefs.outBytes, 1718);
  assert.strictEqual(rs3Callers.outBytes, 784);

  assert.doesNotMatch(
    report,
    /\b3,051 B\b/,
    "report-v04.md cites 3,051 B (agy PTY wrapper length) instead of actual c80 stats outBytes 2,919 B",
  );
  assert.doesNotMatch(
    report,
    /\b1,797 B\b/,
    "report-v04.md cites 1,797 B (agy PTY wrapper length) instead of actual c80 stats outBytes 1,718 B",
  );
  assert.doesNotMatch(
    report,
    /\b851 B\b/,
    "report-v04.md cites 851 B (agy PTY wrapper length) instead of actual c80 stats outBytes 784 B",
  );
});

test("P3-F4 [bench shell grep accounting]: extractShellGrepCalls must count `git grep` in RS-3-v04-r1 and not double-count unexecuted `||` fallback grep in RS-3-v03-r2", (t) => {
  const data = loadBenchArtifacts(t);
  if (!data) return;
  const { report, records } = data;

  const rs3V04R1 = records.find((r) => r.runId === "RS-3-v04-r1");
  const rs3V03R2 = records.find((r) => r.runId === "RS-3-v03-r2");
  assert.ok(rs3V04R1 && rs3V03R2);

  // Confirm raw transcripts empirically:
  const v04Cmds = readTranscriptToolCalls(rs3V04R1.transcriptFile)
    .filter((c) => c.tool === "run_command")
    .map((c) => String(c.params.CommandLine || ""));
  assert.ok(
    v04Cmds.some((cmd) => /\bgit\s+grep\b/.test(cmd)),
    "RS-3-v04-r1 transcript contains a succeeding `git grep -n coalesce_ranges` command",
  );
  assert.ok(
    v04Cmds.some((cmd) => /^rg\b/.test(cmd)),
    "RS-3-v04-r1 transcript also contains `rg -n coalesce_ranges`",
  );

  assert.strictEqual(
    rs3V04R1.rawCodeGreps,
    2,
    `RS-3-v04-r1 issued both \`rg\` (t3) and \`git grep\` (t4); rawCodeGreps must be 2, got ${rs3V04R1.rawCodeGreps}`,
  );

  const v03Cmds = readTranscriptToolCalls(rs3V03R2.transcriptFile)
    .filter((c) => c.tool === "run_command")
    .filter((c) => /\b(rg|grep)\b/.test(String(c.params.CommandLine || "")));
  assert.strictEqual(
    v03Cmds.length,
    2,
    "RS-3-v03-r2 issued only 2 shell grep tool calls (t2 rg + t3 grep || grep fallback)",
  );
  assert.strictEqual(
    rs3V03R2.rawCodeGreps,
    2,
    `RS-3-v03-r2 single \`grep ... || grep ...\` tool call succeeded on the left side and must not be double-counted (got ${rs3V03R2.rawCodeGreps})`,
  );

  assert.doesNotMatch(
    report,
    /\*\*Raw Code Greps \(`rg`\/`grep`\)\*\*\s*\|\s*`15`\s*\|\s*\*\*`3`\*\*\s*\|\s*\*\*`-80\.0%`\*\*/,
    "report-v04.md must not report skewed 15 vs 3 (-80.0%) raw grep counts (actual tool calls: 14 vs 4, -71.4%)",
  );
});
