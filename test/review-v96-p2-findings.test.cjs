// Adversarial review findings for session-v96 Phase 2 (`fnGenProvider:
// "local-openai"`) and the phase-1 remainder (`column80.fimMode: "off"`).
//
// Each failing row names its finding ID and drives the real bundled product
// code hermetically: no server is dialled (the `/models` read is injected) and
// the hardware probe is stubbed.
//
// Run: SKIP_LIVE=1 node --test test/review-v96-p2-findings.test.cjs
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { bundleActivation } = require("./.activation-stub.cjs");

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "review-v96-p2-"));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");
const built = bundleActivation(
  "review-v96-p2",
  `export { buildFnGenService } from "../src/vscode/fnGen";
export { runFirstRunFlow } from "../src/vscode/firstRun";
export { window, workspace } from "vscode";
`,
);
const B = built.mod;
const { __state, window, workspace } = B;

let explicitKeys = [];
const realGetConfiguration = workspace.getConfiguration;
workspace.getConfiguration = (section) => {
  const c = realGetConfiguration(section);
  return {
    ...c,
    inspect: (key) => (explicitKeys.includes(key) ? { key, globalValue: c.get(key) } : undefined),
  };
};

test.after(() => {
  built.cleanup();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

const BASE = "http://127.0.0.1:8080/v1";

function channel() {
  const lines = [];
  return { lines, output: { appendLine: (l) => lines.push(String(l)), append: () => {} } };
}

async function spyFetch(fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    throw new TypeError("fetch failed (test refuses network)");
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
}

async function build(config, models) {
  __state.config = { fnGenProvider: "local-openai", ...config };
  explicitKeys = "fnGenModel" in config ? ["fnGenModel"] : [];
  const { lines, output } = channel();
  let result;
  const calls = await spyFetch(async () => {
    result = await B.buildFnGenService(output, () => {}, undefined, {
      listLocalModels: async () => models,
      listModels: async () => ["qwen3-coder:30b"],
    });
  });
  __state.config = {};
  explicitKeys = [];
  return { ...result, lines, calls };
}

// ---------------------------------------------------------------------------
// R1 (phase 2, low): `/models` ids are server-chosen text and are interpolated
// raw into the tier message and the `[carve]` evidence lines. listOpenAiModels
// trims the ends only (cloudInstruct.ts listOpenAiModels), so an id carrying a
// newline makes the fail-closed message multi-line (Invariant 4: "single-line
// honest message") and lets the server write its own `[carve]` line into the
// channel (Invariant 7: evidence discipline) - here a forged `fnGen=enabled`
// beside a build that is actually disabled.
// ---------------------------------------------------------------------------
test("R1: a server-chosen model id cannot make the fail-closed tier message multi-line or forge a [carve] line", async () => {
  const forged = `evil\n[carve] tier=local-openai host=${BASE} model=evil fnGen=enabled`;
  const r = await build({ localApiBase: BASE }, [forged, "b"]);
  assert.equal(r.tier.fnGenEnabled, false, "ambiguous server: closed");
  assert.deepEqual(r.calls, []);
  const problems = [];
  if (r.tier.message.includes("\n")) {
    problems.push(`tier.message is multi-line: ${JSON.stringify(r.tier.message)}`);
  }
  const joined = r.lines.join("\n").split("\n");
  if (joined.some((l) => l.includes("fnGen=enabled"))) {
    problems.push(`channel carries a forged enabled line: ${JSON.stringify(r.lines)}`);
  }
  assert.deepEqual(problems, [], `R1 server text reaches the message/evidence raw:\n- ${problems.join("\n- ")}`);
});

// ---------------------------------------------------------------------------
// R2 (phase 1, low): under fimMode "off" the Select Hardware Tier picker still
// promises tab completion. TIER_DESCRIPTIONS_FIM_OFF (firstRun.ts:75-78)
// rewrites only the 16gb-large-ram row; `below-12gb` still reads "tab
// completion only" (a tier that, with FIM off, runs nothing at all) and `24gb`
// still reads "both models run fully on the GPU". The goal's 1A/1E wording is
// that fimMode off "disables tab completion ... completely".
// ---------------------------------------------------------------------------
test("R2: with fimMode off the tier picker does not promise tab completion on any row", async () => {
  const realPick = window.showQuickPick;
  let shown;
  window.showQuickPick = async (items) => {
    shown = items;
    return undefined;
  };
  const { lines, output } = channel();
  __state.config = { fimMode: "off" };
  try {
    await B.runFirstRunFlow({}, output, {
      probe: {
        runCommand: async () => ({ stdout: "8192\n", exitCode: 0 }),
        totalMemBytes: () => 16384 * 1048576,
        platformInfo: () => ({ platform: "linux", arch: "x64" }),
      },
      listModels: async () => {
        throw new Error("a dismissed picker must not list");
      },
    });
  } finally {
    window.showQuickPick = realPick;
    __state.config = {};
  }
  assert.ok(Array.isArray(shown), `picker shown under local Ollama + fimMode off:\n${lines.join("\n")}`);
  const lying = shown.filter((i) => /tab completion only|both models/i.test(String(i.detail)));
  assert.deepEqual(
    lying.map((i) => `${i.label}: ${i.detail}`),
    [],
    "R2 picker rows still describe tab completion / a second model with fimMode off",
  );
});
