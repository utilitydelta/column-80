"use strict";

// Adversarial evidence tests for session-v85 Phase 3 (Loop 1).
//
// Proves:
//   - P3-F2a: session-v85/bench/report-v03.md Section 1 reports wrong max
//             `c80 outline` output bytes (`7,061 B` instead of true `7,614 B`
//             from TS-1-armC-r2 in v03-eval-all.json).
//   - P3-F2b: session-v85/bench/report-v03.md Section 2 median note misstates
//             both the v0.2.0 middle pair (`~406k` instead of GO-1-r2 331,515 &
//             TS-2-r2 399,315) and the v0.3.0 middle pair (`GO-1/TS-2` instead
//             of TS-2-r2 379,282 & TS-1-r1 450,974).
//   - P3-F3:  `extractMarkdownSection` in test/c80-v85-p3-oracle.test.cjs does
//             not track fenced code blocks, so a `# comment` inside a bash fence
//             silently truncates the section and causes stale docs below it to
//             escape `forbiddenStaleRows`.
//
// Note: P3-F1 (test/c80-v83-p3-adv.test.cjs:470,479 failing `npm run test:unit`
// on hardcoded `0.2.0`) is directly proven red by running:
//   SKIP_LIVE=1 node --test test/c80-v83-p3-adv.test.cjs
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p3-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const REPORT_V03_PATH = path.join(REPO_ROOT, "session-v85", "bench", "report-v03.md");
const V03_ALL_PATH = path.join(REPO_ROOT, "session-v85", "bench", "results", "v03-eval-all.json");
const V02_EVAL_PATH = path.join(REPO_ROOT, "session-v83", "bench", "results", "v02-eval-all.json");
const V02_CEL_PATH = path.join(REPO_ROOT, "session-v83", "bench", "results", "v02-cel-all.json");
const P3_ORACLE_PATH = path.join(REPO_ROOT, "test", "c80-v85-p3-oracle.test.cjs");

function loadOracleHelper(filePath, fnName) {
  const src = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let fnText = null;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.name.text === fnName) {
      fnText = src.slice(node.getStart(sf), node.getEnd());
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  assert.ok(fnText, `could not locate function ${fnName} in ${filePath}`);
  return vm.runInNewContext(`(${fnText})`);
}

test("P3-F2a: report-v03.md Section 1 max c80 outline bytes matches empirical max in v03-eval-all.json", (t) => {
  if (!fs.existsSync(REPORT_V03_PATH) || !fs.existsSync(V03_ALL_PATH)) {
    return t.skip("session-v85 benchmark artifacts absent on this checkout");
  }

  const v03 = JSON.parse(fs.readFileSync(V03_ALL_PATH, "utf8"));
  let maxOutlineBytes = 0;
  let maxOutlineRun = "";
  for (const run of v03) {
    for (const ev of run.daemonStats?.recent || []) {
      if (ev.command === "outline" && ev.outBytes > maxOutlineBytes) {
        maxOutlineBytes = ev.outBytes;
        maxOutlineRun = run.runId;
      }
    }
  }
  assert.strictEqual(maxOutlineBytes, 7614, `expected true max outline outBytes 7614 (from ${maxOutlineRun})`);

  const report = fs.readFileSync(REPORT_V03_PATH, "utf8");
  const outlineGateLine = report
    .split(/\r?\n/)
    .find((line) => /c80 outline.*>10 KB.*shell truncation rate/i.test(line));
  assert.ok(outlineGateLine, "report-v03.md Section 1 must contain the c80 outline >10 KB gate row");

  const expectedFormatted = maxOutlineBytes.toLocaleString("en-US");
  assert.match(
    outlineGateLine,
    new RegExp(`max\\s+\`?${expectedFormatted}\\s*B\`?`),
    `report-v03.md Section 1 outline gate row must report true max ${expectedFormatted} B (from ${maxOutlineRun}), got: ${outlineGateLine}`
  );
});

test("P3-F2b: report-v03.md Section 2 median note names the actual v0.2.0 and v0.3.0 middle pairs", (t) => {
  if (
    !fs.existsSync(REPORT_V03_PATH) ||
    !fs.existsSync(V03_ALL_PATH) ||
    !fs.existsSync(V02_EVAL_PATH) ||
    !fs.existsSync(V02_CEL_PATH)
  ) {
    return t.skip("session-v83/v85 benchmark artifacts absent on this checkout");
  }

  const tasks = new Set(["CEL-3", "GO-1", "GO-3", "TS-1", "TS-2"]);
  const v02 = [
    ...JSON.parse(fs.readFileSync(V02_EVAL_PATH, "utf8")),
    ...JSON.parse(fs.readFileSync(V02_CEL_PATH, "utf8")),
  ]
    .filter((r) => tasks.has(r.taskId) && r.arm === "C")
    .sort((a, b) => a.effectiveTotalInputTokens - b.effectiveTotalInputTokens);
  const v03 = JSON.parse(fs.readFileSync(V03_ALL_PATH, "utf8")).sort(
    (a, b) => a.effectiveTotalInputTokens - b.effectiveTotalInputTokens
  );

  // Sanity check the actual empirical middle pairs (indices 4 and 5 of 10).
  assert.deepStrictEqual(
    [v02[4].taskId, v02[5].taskId],
    ["GO-1", "TS-2"],
    "v0.2.0 middle pair tasks"
  );
  assert.strictEqual(
    Math.round((v02[4].effectiveTotalInputTokens + v02[5].effectiveTotalInputTokens) / 2),
    365415
  );
  assert.deepStrictEqual(
    [v03[4].taskId, v03[5].taskId],
    ["TS-2", "TS-1"],
    "v0.3.0 middle pair tasks must be TS-2 and TS-1"
  );
  assert.strictEqual(
    Math.round((v03[4].effectiveTotalInputTokens + v03[5].effectiveTotalInputTokens) / 2),
    415128
  );

  const report = fs.readFileSync(REPORT_V03_PATH, "utf8");
  const medianNote = report
    .split(/\r?\n/)
    .find((line) => line.includes("365,415") && line.includes("415,128"));
  assert.ok(medianNote, "report-v03.md must contain the 5-task median note");

  assert.doesNotMatch(
    medianNote,
    /GO-1`\/`TS-2`\s+at\s+~?406k/,
    `v0.2.0 middle pair averaged 365,415 (GO-1-r2 331.5k & TS-2-r2 399.3k), not ~406k: ${medianNote}`
  );
  assert.doesNotMatch(
    medianNote,
    /to\s+`?GO-1`?\/`?TS-2`?/,
    `v0.3.0 middle pair is TS-2-r2 (379.3k) and TS-1-r1 (451.0k), not GO-1/TS-2: ${medianNote}`
  );
  assert.match(
    medianNote,
    /TS-2[\s\S]{0,40}TS-1|TS-1[\s\S]{0,40}TS-2/,
    `median note must accurately name TS-2 and TS-1 as the v0.3.0 middle pair: ${medianNote}`
  );
});

test("P3-F3: extractMarkdownSection in test/c80-v85-p3-oracle.test.cjs ignores headings/comments inside fenced code blocks", () => {
  const extractMarkdownSection = loadOracleHelper(P3_ORACLE_PATH, "extractMarkdownSection");

  const docWithBashComment = [
    "## `c80 outline`: File Structural Skeleton",
    "",
    "```bash",
    "# full unlimited outline",
    "c80 outline src/lib.rs --budget 0",
    "```",
    "",
    "- Default: `0`, unlimited.",
    "",
    "## `c80 body`: Surgical Symbol Extraction",
    "",
    "Body prose.",
    "",
  ].join("\n");

  const sec = extractMarkdownSection(docWithBashComment, /^##\s+`c80 outline`/, 2);
  assert.ok(sec !== null, "extractMarkdownSection must find the outline heading");
  assert.match(
    sec,
    /Default:\s*`0`,\s*unlimited\./,
    `extractMarkdownSection must not terminate early at '# full unlimited outline' inside a fenced code block; got:\n${sec}`
  );
  assert.doesNotMatch(
    sec,
    /Body prose\./,
    `extractMarkdownSection must still stop at the real next level-2 heading; got:\n${sec}`
  );

  const docWithFakeHeadingInFence = [
    "## Intro",
    "",
    "```markdown",
    "## `c80 pack`: Fake Heading Inside Example",
    "```",
    "",
    "## `c80 pack`: Real Pack Section",
    "",
    "Real pack prose.",
    "",
  ].join("\n");

  const realPack = extractMarkdownSection(docWithFakeHeadingInFence, /^##\s+`c80 pack`/, 2);
  assert.ok(realPack !== null, "extractMarkdownSection must locate the real heading");
  assert.match(
    realPack,
    /Real pack prose\./,
    `extractMarkdownSection must ignore matching heading lines inside fenced code blocks; got:\n${realPack}`
  );
});
