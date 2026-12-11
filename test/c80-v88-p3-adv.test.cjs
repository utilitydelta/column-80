"use strict";

// Phase 3 Adversarial Review reproductions for session-v88 (`c80` CLI v0.5.0 —
// Benchmark Runner, Results, Report & Roadmap Audit Honesty Gate).
//
// Empirically pins four verified defects across `session-v88/bench/runner-v05.mjs`,
// `session-v88/bench/results/v05-eval-all.json`, `session-v88/bench/report-v05.md`,
// and `docs/cli-roadmap.md` against the 12 raw JSONL transcripts:
//   - P3-F1: `runner-v05.mjs` miscounts `CEL-BARREL-1-v04-r1`'s `&&`-chained
//            `cargo check && c80 verify f1 f2` exit-2 usage refusal as
//            `compileFailures = 1` (and `report-v05.md` bolds `-100%` despite
//            0 real compile failures in either arm).
//   - P3-F2: `runner-v05.mjs` misclassifies an unbounded full-file `read_file`
//            on `<= 120L` `shard/mod.rs` (`96L`) in `CEL-BARREL-1-v04-r1` as
//            `windowed = true` (`0` full / `1` win), contradicting bounded
//            `StartLine=1..EndLine>=96` full reads on the exact same file.
//   - P3-F3: `report-v05.md` contains three forensic misstatements contradicted
//            by the raw JSONL transcripts (`5,386L` vs actual `5,337L`
//            `sequencer.rs`; claiming both `RS-3` `v0.4.0` reps ran `callers
//            --usages` `784 B` when `r2` omitted `--usages` at `180 B`; and
//            claiming `ShardStatus` expanded `OpenRefusal` in `CEL-BARREL-1`
//            `v0.5.0` when `OpenRefusal` was never expanded).
//   - P3-F4: `runner-v05.mjs` asymmetrically extracts `outFiles` for `c80_nav`
//            stdout while leaving `raw_grep` with `outFiles: g.files` (empty
//            for directory-scoped `grep -rn ... src/ tests/`), causing
//            `RS-3-v05-r2`'s turn-4 `grep` (matching both `src/lib.rs` and
//            `src/util.rs` immediately before turn-5 edits) to be ignored in
//            `outputAware` Direct-to-Edit Confidence (`2/2` / `100%`).
//
// Skips cleanly when gitignored `session-v88/bench/` artifacts are absent.
//
// Run: SKIP_LIVE=1 node --test test/c80-v88-p3-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const BENCH_DIR = path.join(REPO_ROOT, "session-v88", "bench");
const REPORT_PATH = path.join(BENCH_DIR, "report-v05.md");
const RESULTS_PATH = path.join(BENCH_DIR, "results", "v05-eval-all.json");
const RUNNER_PATH = path.join(BENCH_DIR, "runner-v05.mjs");
const ROADMAP_PATH = path.join(REPO_ROOT, "docs", "cli-roadmap.md");

function loadBenchArtifacts(t) {
  for (const p of [REPORT_PATH, RESULTS_PATH, RUNNER_PATH, ROADMAP_PATH]) {
    if (!fs.existsSync(p)) {
      t.skip(`session-v88 bench artifact absent in this checkout: ${path.relative(REPO_ROOT, p)}`);
      return null;
    }
  }
  const report = fs.readFileSync(REPORT_PATH, "utf8");
  const records = JSON.parse(fs.readFileSync(RESULTS_PATH, "utf8"));
  const runner = fs.readFileSync(RUNNER_PATH, "utf8");
  const roadmap = fs.readFileSync(ROADMAP_PATH, "utf8");
  return { report, records, runner, roadmap };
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

test("P3-F1 [bench compileFailures]: &&-chained cargo check + c80 verify exit-2 usage refusal must not increment compileFailures", (t) => {
  const data = loadBenchArtifacts(t);
  if (!data) return;
  const { report, records } = data;

  const rec = records.find((r) => r.runId === "CEL-BARREL-1-v04-r1");
  assert.ok(rec, "missing CEL-BARREL-1-v04-r1 in v05-eval-all.json");

  // Confirm empirically from the raw transcript and daemonStats that cargo check
  // finished cleanly and only c80 verify exited 2 (usage: unexpected argument).
  assert.strictEqual(rec.daemonStats.diagnosticsCalls, 0, "daemonStats confirms 0 compiler diagnostics (exit 1)");
  const calls = readTranscriptToolCalls(rec.transcriptFile);
  const chained = calls.find(
    (c) =>
      c.tool === "run_command" &&
      String(c.params.CommandLine || "").includes("cargo check") &&
      String(c.params.CommandLine || "").includes("c80 verify"),
  );
  assert.ok(chained, "CEL-BARREL-1-v04-r1 transcript contains chained cargo check && c80 verify");
  assert.match(chained.output, /Finished `dev` profile/, "cargo check itself finished cleanly");
  assert.match(chained.output, /unexpected argument/, "failure was strictly c80 verify exit-2 usage refusal");
  assert.match(chained.output, /Command exited with code 2/, "chained exit code was 2 (c80 usage refusal)");

  assert.strictEqual(
    rec.compileFailures,
    0,
    `CEL-BARREL-1-v04-r1 had 0 real compile failures; c80 verify exit-2 usage refusal must NOT increment compileFailures (got ${rec.compileFailures})`,
  );

  assert.doesNotMatch(
    report,
    /\*\*Compile \/ Verify Retries \(`cmpFail`\)\*\*\s*\|\s*`1`\*?\s*\|\s*\*\*`0`\*\*\s*\|\s*\*\*`-100%`\*\*/,
    "report-v05.md must not bold 1* -> 0 (-100%) compile failures when 0 real compile errors occurred in either arm",
  );
});

test("P3-F2 [bench full vs windowed read classification]: unbounded full-file read_file on 96L shard/mod.rs must be classified as full, not windowed", (t) => {
  const data = loadBenchArtifacts(t);
  if (!data) return;
  const { report, records } = data;

  const rec = records.find((r) => r.runId === "CEL-BARREL-1-v04-r1");
  assert.ok(rec, "missing CEL-BARREL-1-v04-r1 in v05-eval-all.json");

  const calls = readTranscriptToolCalls(rec.transcriptFile);
  const reads = calls.filter((c) => c.tool === "read_file");
  assert.strictEqual(reads.length, 1, "CEL-BARREL-1-v04-r1 issued exactly 1 read_file");
  assert.strictEqual(reads[0].params.StartLine, undefined, "unbounded read omitted StartLine");
  assert.strictEqual(reads[0].params.EndLine, undefined, "unbounded read omitted EndLine");
  assert.match(reads[0].output, /^96 lines,/, "read_file returned the entire 96-line shard/mod.rs");

  assert.strictEqual(
    rec.rawFullReads,
    1,
    `unbounded full-file read of 96L shard/mod.rs must count as rawFullReads=1, got ${rec.rawFullReads}`,
  );
  assert.strictEqual(
    rec.rawFullLines,
    96,
    `unbounded full-file read of 96L shard/mod.rs must count as rawFullLines=96, got ${rec.rawFullLines}`,
  );
  assert.strictEqual(
    rec.rawWindowedReads,
    0,
    `CEL-BARREL-1-v04-r1 had 0 windowed reads, got rawWindowedReads=${rec.rawWindowedReads}`,
  );
  assert.strictEqual(
    rec.rawWindowedLines,
    0,
    `CEL-BARREL-1-v04-r1 had 0 windowed lines, got rawWindowedLines=${rec.rawWindowedLines}`,
  );

  // Aggregate v0.4.0 row and CEL-BARREL-1-v04-r1 row in report-v05.md must reflect 3 full / 30 win (209L + 1,099L).
  assert.doesNotMatch(
    report,
    /\*\*Raw Code Reads \(total \/ full \/ windowed\)\*\*\s*\|\s*`33`\s*\(`2`\s*full\s*\/\s*`31`\s*win\)/,
    "report-v05.md aggregate Raw Code Reads misclassifies CEL-BARREL-1-v04-r1's full read as windowed (should be 3 full / 30 win)",
  );
  assert.doesNotMatch(
    report,
    /\*\*Raw Read Lines \(total: full \+ windowed\)\*\*\s*\|\s*`1,308L`\s*\(`113L`\s*\+\s*`1,195L`\)/,
    "report-v05.md aggregate Raw Read Lines misclassifies 96L full read as windowed (should be 209L + 1,099L)",
  );
});

test("P3-F3 [bench report forensic factual parity]: report-v05.md line counts, RS-3-v04-r2 --usages attribution, and CEL-BARREL-1 expanded types must match raw transcripts", async (t) => {
  const data = loadBenchArtifacts(t);
  if (!data) return;
  const { report, records } = data;

  await t.test("P3-F3a: CEL-REF-1 sequencer.rs line count is 5,337L (not stale 5,386L from report-v04.md)", () => {
    const celRef1 = records.find((r) => r.runId === "CEL-REF-1-v04-r1");
    const seqRead = readTranscriptToolCalls(celRef1.transcriptFile).find(
      (c) => c.tool === "read_file" && String(c.params.Path || "").endsWith("sequencer.rs"),
    );
    assert.ok(seqRead, "CEL-REF-1-v04-r1 read sequencer.rs");
    assert.match(seqRead.output, /^5337 lines,/, "ground-truth sequencer.rs line count is 5,337L");
    assert.doesNotMatch(
      report,
      /`5,386L`\s+`sequencer\.rs`/,
      "report-v05.md must cite actual 5,337L sequencer.rs from v05-eval transcripts, not stale 5,386L from report-v04.md",
    );
  });

  await t.test("P3-F3b: RS-3-v04-r2 never passed --usages (180 B summary only); only r1 passed --usages (784 B)", () => {
    const rs3v04r1 = records.find((r) => r.runId === "RS-3-v04-r1");
    const rs3v04r2 = records.find((r) => r.runId === "RS-3-v04-r2");
    assert.strictEqual(rs3v04r1.flagUsage.usages, 1);
    assert.strictEqual(rs3v04r2.flagUsage.usages, 0, "RS-3-v04-r2 never passed --usages");
    const r2Callers = rs3v04r2.daemonStats.recent.find((e) => e.command === "callers");
    assert.strictEqual(r2Callers.outBytes, 180, "RS-3-v04-r2 callers without --usages emitted 180 B");
    assert.doesNotMatch(
      report,
      /both `RS-3` reps hit `0\/4` direct-to-edit \(`3` reads \/ `78L` each\) because `c80 callers src\/util\.rs::coalesce_ranges --usages` \(`784 B`\) clipped/,
      "report-v05.md §5.2 must not claim both RS-3 v0.4.0 reps ran `callers --usages` (784 B): r1 passed --usages (784 B, clipped) while r2 omitted --usages (180 B, summary only)",
    );
  });

  await t.test("P3-F3c: CEL-BARREL-1 v0.5.0 6,841 B shape output did NOT expand OpenRefusal under ShardStatus", () => {
    const barrelV05R1 = records.find((r) => r.runId === "CEL-BARREL-1-v05-r1");
    const shapeCall = readTranscriptToolCalls(barrelV05R1.transcriptFile).find(
      (c) => c.tool === "run_command" && String(c.params.CommandLine || "").startsWith("c80 shape "),
    );
    assert.ok(shapeCall, "CEL-BARREL-1-v05-r1 ran c80 shape batch");
    assert.doesNotMatch(
      shapeCall.output,
      /pub\s+(?:enum|struct)\s+OpenRefusal\b/,
      "ground truth: OpenRefusal was never expanded in CEL-BARREL-1-v05-r1 c80 shape output",
    );
    assert.match(shapeCall.output, /pub enum Poison\b/, "ground truth: ShardStatus expanded Poison");
    assert.match(shapeCall.output, /pub enum PackedFault\b/, "ground truth: ShardStatus expanded PackedFault");
    assert.doesNotMatch(
      report,
      /expanded large transitive enums \(`OpenRefusal`, `WriterError`\)/,
      "report-v05.md §5.3 must not falsely claim ShardStatus expanded OpenRefusal (actual expanded types: Poison, TailFallback, PackedFault; plus WriterError under Refusal)",
    );
  });
});

test("P3-F4 [bench asymmetric outputAware grep attribution]: succeeding raw_grep stdout files must be attributed symmetrically with c80_nav on RS-3-v05-r2", (t) => {
  const data = loadBenchArtifacts(t);
  if (!data) return;
  const { report, records, roadmap } = data;

  const rec = records.find((r) => r.runId === "RS-3-v05-r2");
  assert.ok(rec, "missing RS-3-v05-r2 in v05-eval-all.json");

  // Confirm empirically from RS-3-v05-r2 transcript: zero read_file calls,
  // AND a succeeding turn-4 grep matching both src/lib.rs and src/util.rs
  // immediately before turn-5 edit_file calls on util.rs and lib.rs.
  const calls = readTranscriptToolCalls(rec.transcriptFile);
  assert.strictEqual(
    calls.filter((c) => c.tool === "read_file").length,
    0,
    "RS-3-v05-r2 genuinely performed 0 read_file calls (0L read)",
  );
  const grepCall = calls.find(
    (c) => c.tool === "run_command" && String(c.params.CommandLine || "").startsWith("grep -rn"),
  );
  assert.ok(grepCall, "RS-3-v05-r2 executed grep -rn before editing");
  assert.match(grepCall.output, /Command exited with code 0/, "turn-4 grep succeeded");
  assert.match(grepCall.output, /src\/lib\.rs:\d+:/, "turn-4 grep stdout returned src/lib.rs");
  assert.match(grepCall.output, /src\/util\.rs:\d+:/, "turn-4 grep stdout returned src/util.rs");

  const firstEdit = calls.find((c) => c.tool === "edit_file");
  assert.ok(firstEdit && grepCall.turn < firstEdit.turn, "turn-4 grep ran strictly before turn-5 edit_file");

  // In outputAware mode, raw_grep stdout files must be tracked symmetrically with
  // c80_nav stdout files, so both turn-5 edits count as c80+raw (0/2 c80-only),
  // not 2/2 (100%) c80-only.
  assert.strictEqual(
    rec.outputAware.c80OnlyBeforeEdit,
    0,
    `RS-3-v05-r2 ran a succeeding grep returning both src/lib.rs and src/util.rs at turn ${grepCall.turn} before turn-${firstEdit.turn} edits; symmetric outputAware c80OnlyBeforeEdit must be 0, got ${rec.outputAware.c80OnlyBeforeEdit}`,
  );
  assert.strictEqual(
    rec.outputAware.c80PlusRawBeforeEdit,
    2,
    `RS-3-v05-r2 symmetric outputAware c80PlusRawBeforeEdit must be 2, got ${rec.outputAware.c80PlusRawBeforeEdit}`,
  );

  // Neither report-v05.md nor docs/cli-roadmap.md may claim 100% output-aware
  // direct-to-edit on RS-3-v05-r2 once symmetric grep output attribution is applied.
  assert.doesNotMatch(
    report,
    /`100%`\s+Output-Aware Direct-to-Edit/i,
    "report-v05.md must not claim 100% output-aware direct-to-edit on RS-3-v05-r2 (it had 0L read_file but ran a turn-4 confirmation grep returning both edited files)",
  );
  assert.doesNotMatch(
    roadmap,
    /`0L`\s+read\s*\/\s*`100%`\s+output-aware direct-to-edit/,
    "docs/cli-roadmap.md must not claim 100% output-aware direct-to-edit on RS-3-v05-r2 (credit its genuine 0L read / zero read_file edit honestly)",
  );
});
