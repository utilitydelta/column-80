// session-v97 M1a, white-box: probe v2 (machine.ts), the catalogue and its
// validator (catalogue.ts), the recommender and the J2 rule (recommend.ts), and
// the "Show me the steps" guide (setupGuide.ts).
//
// Contract: session-v97/m1-surface.md §1-§4 with amendments A1-A8. Hermetic:
// every probe source is injected; the one real-statfs row reads this repo's own
// filesystem and spawns nothing.
//
// Run: SKIP_LIVE=1 node --test test/impl-v97-m1a-decision.test.cjs
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");

const core = bundleCore(
  "impl-v97-m1a",
  `export * from "../src/core/machine";
export * from "../src/core/catalogue";
export * from "../src/core/recommend";
export * from "../src/core/setupGuide";
export { FIM_NUM_CTX } from "../src/core/budgetProfile";
`,
);
test.after(() => core.cleanup());
const {
  parseGpuQuery,
  parseGlibc,
  compareVersions,
  probeMachine,
  machineSummary,
  platformKey,
  defaultStoreDir,
  CATALOGUE,
  FIM_ROW,
  validateCatalogue,
  artifactsFor,
  downloadBytesFor,
  autocompleteCost,
  recommend,
  firstFailingGate,
  J2_COST_THRESHOLD,
  J2_MIN_CTX,
  MANAGED_AUTOMATION,
  MANAGED_INSTALLER_BUILT,
  renderGuide,
  LLAMA_CPP_RELEASE,
  driverFloor,
  FIM_NUM_CTX,
  FIM_KEEP_ALIVE_S,
} = core.mod;

const GIB = 1024 * 1024 * 1024;
const row = (id) => CATALOGUE.find((r) => r.id === id);
const BASALT = "basalt-qwen4-35b-16gb";
const GEMMA = "gemma4-26b-mtp-16gb";
const QWEN38 = "qwen38-27b-dflash2-16gb";

/** Worked example (a): Linux x64, RTX 5080, driver 580.95.05, glibc 2.39, 64 GB, 200 GB free. */
function rtx5080(over = {}) {
  return {
    platform: "linux",
    arch: "x64",
    gpu: { name: "NVIDIA GeForce RTX 5080", computeCap: { major: 12, minor: 0 }, driverVersion: "580.95.05", vramMB: 16303 },
    ramMB: 64 * 1024,
    glibc: "2.39",
    unifiedMemory: false,
    freeDiskMB: 200 * 1024,
    ...over,
  };
}
const withGpu = (m, g) => ({ ...m, gpu: { ...m.gpu, ...g } });
const mac = (ramGB, over = {}) => ({ platform: "darwin", arch: "arm64", ramMB: ramGB * 1024, unifiedMemory: true, appleChip: "Apple M4 Pro", freeDiskMB: 500 * 1024, ...over });

// A runner that answers per command and records what it was asked.
function runner(answers) {
  const calls = [];
  const fn = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const a = answers[cmd];
    if (a === undefined || a instanceof Error) {
      throw a ?? new Error(`ENOENT ${cmd}`);
    }
    if (typeof a === "function") {
      return a(args);
    }
    return a;
  };
  fn.calls = calls;
  return fn;
}
const GPU_LINE = "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303\n";

// ---------------------------------------------------------------- machine.ts

test("parseGpuQuery reads all four fields and skips lines that lack any", () => {
  assert.deepEqual(parseGpuQuery(GPU_LINE), [
    { name: "NVIDIA GeForce RTX 5080", computeCap: { major: 12, minor: 0 }, driverVersion: "580.95.05", vramMB: 16303 },
  ]);
  const messy = [
    "NVIDIA GeForce RTX 4090, 8.9, 570.86.10, 24564\r",
    "NVIDIA GeForce RTX 3060, [N/A], 570.86.10, 12288",
    "NVIDIA GeForce RTX 3060, 8.6, 570.86.10, [N/A]",
    "Failed to initialize NVML: Driver/library version mismatch",
    "a, b, c",
    "X, 8.6, 570, 0",
    ", 8.6, 570, 4000",
    "Tesla T4, 7.5, 535, 15360, extra",
    "",
  ].join("\n");
  const gpus = parseGpuQuery(messy);
  assert.equal(gpus.length, 1);
  assert.equal(gpus[0].vramMB, 24564);
  assert.deepEqual(gpus[0].computeCap, { major: 8, minor: 9 });
  assert.deepEqual(parseGpuQuery(""), []);
});

test("parseGlibc reads header.glibcVersionRuntime and nothing else", () => {
  assert.equal(parseGlibc({ header: { glibcVersionRuntime: "2.39" } }), "2.39");
  assert.equal(parseGlibc({ header: {} }), undefined);
  assert.equal(parseGlibc({ header: { glibcVersionRuntime: 2.39 } }), undefined);
  assert.equal(parseGlibc({ header: { glibcVersionRuntime: "musl" } }), undefined);
  assert.equal(parseGlibc(null), undefined);
  assert.equal(parseGlibc("2.39"), undefined);
});

test("compareVersions is dotted numeric with missing parts as 0", () => {
  assert.equal(compareVersions("580.95.05", "580"), 1);
  assert.equal(compareVersions("580", "580.0.0"), 0);
  assert.equal(compareVersions("579.99", "580"), -1);
  assert.equal(compareVersions("615.71.09", "615.71.9"), 0);
  assert.equal(compareVersions("615.71.08", "615.71.09"), -1);
  assert.equal(compareVersions("2.38", "2.4"), 1, "numeric, not lexical");
  assert.equal(compareVersions("12.1", "12.0"), 1);
});

test("probeMachine on Linux with a GPU: every field, one log line, the one query", async () => {
  const run = runner({ "nvidia-smi": { stdout: GPU_LINE, exitCode: 0 } });
  const lines = [];
  const m = await probeMachine({
    runCommand: run,
    totalMemBytes: () => 64 * GIB,
    platformInfo: () => ({ platform: "linux", arch: "x64" }),
    processReport: () => ({ header: { glibcVersionRuntime: "2.39" } }),
    freeDiskBytes: async () => 200 * GIB,
    storeDir: "/s",
    log: (l) => lines.push(l),
  });
  assert.deepEqual(m, rtx5080());
  assert.deepEqual(run.calls, ["nvidia-smi --query-gpu=name,compute_cap,driver_version,memory.total --format=csv,noheader,nounits"]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[setup\] machine: RTX 5080 · 16 GB · driver 580\.95 · 64 GB RAM · Linux/);
});

test("probeMachine picks the largest GPU and names each failure", async () => {
  const base = { totalMemBytes: () => 32 * GIB, platformInfo: () => ({ platform: "linux", arch: "x64" }), freeDiskBytes: async () => 0 };
  const two = await probeMachine({ ...base, runCommand: runner({ "nvidia-smi": { stdout: "NVIDIA RTX A2000, 8.6, 580, 6144\nNVIDIA GeForce RTX 5090, 12.0, 580.95.05, 32607\n", exitCode: 0 } }) });
  assert.equal(two.gpu.vramMB, 32607);
  const spawn = await probeMachine({ ...base, runCommand: runner({}) });
  assert.equal(spawn.gpu, undefined);
  assert.equal(spawn.gpuFailure, "spawn-failed");
  const exit = await probeMachine({ ...base, runCommand: runner({ "nvidia-smi": { stdout: "", exitCode: 9 } }) });
  assert.equal(exit.gpuFailure, "exit-9");
  const garbage = await probeMachine({ ...base, runCommand: runner({ "nvidia-smi": { stdout: "No devices were found\n", exitCode: 0 } }) });
  assert.equal(garbage.gpuFailure, "unparseable");
  assert.equal("gpu" in garbage, false, "absent is key-absent");
});

test("probeMachine on Apple Silicon: no nvidia-smi, the chip, unified memory, no gpuFailure", async () => {
  const run = runner({ sysctl: (args) => ({ stdout: args[1] === "machdep.cpu.brand_string" ? "Apple M4 Pro\n" : "1\n", exitCode: 0 }) });
  const m = await probeMachine({
    runCommand: run,
    totalMemBytes: () => 48 * GIB,
    platformInfo: () => ({ platform: "darwin", arch: "arm64" }),
    processReport: () => ({ header: { glibcVersionRuntime: "2.39" } }),
    freeDiskBytes: async () => 100 * GIB,
  });
  assert.equal(m.unifiedMemory, true);
  assert.equal(m.appleChip, "Apple M4 Pro");
  assert.equal(m.gpuFailure, undefined);
  assert.equal(m.glibc, undefined, "glibc is Linux only");
  assert.ok(!run.calls.some((c) => c.startsWith("nvidia-smi")));
  assert.equal(machineSummary(m), "Apple M4 Pro · 48 GB unified memory · macOS");
});

test("probeMachine sees an M-series Mac through Rosetta and an Intel Mac as neither", async () => {
  const opts = (answer) => ({
    runCommand: runner({ sysctl: (args) => ({ stdout: args[1] === "hw.optional.arm64" ? answer : "Apple M2\n", exitCode: 0 }) }),
    totalMemBytes: () => 32 * GIB,
    platformInfo: () => ({ platform: "darwin", arch: "x64" }),
    freeDiskBytes: async () => 0,
  });
  const rosetta = await probeMachine(opts("1\n"));
  assert.equal(rosetta.unifiedMemory, true);
  assert.equal(rosetta.arch, "x64", "arch stays the process value");
  assert.equal(platformKey(rosetta), "darwin-arm64");
  const intel = await probeMachine(opts("0\n"));
  assert.equal(intel.unifiedMemory, false);
  assert.equal(platformKey(intel), "darwin-x64");
  assert.equal(recommend(intel).options.length, 0);
});

test("probeMachine never throws, whatever each source does", async () => {
  const boom = () => {
    throw new Error("boom");
  };
  const m = await probeMachine({
    runCommand: async () => {
      throw new Error("x");
    },
    totalMemBytes: boom,
    platformInfo: boom,
    processReport: boom,
    freeDiskBytes: async () => {
      throw new Error("statfs");
    },
    log: boom,
    remoteName: "ssh-remote",
  });
  assert.equal(m.platform, process.platform);
  assert.equal(m.ramMB, undefined);
  assert.equal(m.freeDiskMB, undefined);
  assert.equal(m.remoteName, "ssh-remote");
  const empty = await probeMachine({ runCommand: runner({}), platformInfo: () => ({ platform: "win32", arch: "x64" }), remoteName: "", freeDiskBytes: async () => 1 });
  assert.equal("remoteName" in empty, false);
  assert.equal("glibc" in empty, false);
});

test("probeMachine's default disk read walks up to an existing directory", async () => {
  const m = await probeMachine({
    runCommand: runner({}),
    platformInfo: () => ({ platform: "linux", arch: "x64" }),
    storeDir: `${__dirname}/does/not/exist/yet`,
  });
  assert.ok(m.freeDiskMB > 0, `freeDiskMB=${m.freeDiskMB}`);
});

test("defaultStoreDir honours the override, then the per-OS data dir", () => {
  assert.equal(defaultStoreDir("linux", { COLUMN80_STORE_DIR: "/x" }, "/h"), "/x");
  assert.equal(defaultStoreDir("linux", {}, "/h"), "/h/.local/share/column80/store");
  assert.equal(defaultStoreDir("linux", { XDG_DATA_HOME: "/d" }, "/h"), "/d/column80/store");
  assert.equal(defaultStoreDir("darwin", {}, "/Users/u"), "/Users/u/Library/Application Support/column80/store");
  assert.equal(defaultStoreDir("win32", { LOCALAPPDATA: "C:\\L" }, "C:\\U"), "C:\\L\\column80\\store");
});

// ------------------------------------------------------------- catalogue.ts

test("the shipped catalogue validates clean", () => {
  assert.deepEqual(validateCatalogue(CATALOGUE), []);
});

test("every row is measured with a named source, or says it is an estimate", () => {
  for (const r of CATALOGUE) {
    if (r.measured) {
      assert.match(r.measured.source, /session-v9[57]/, r.id);
      assert.ok(r.measured.date, r.id);
    } else {
      assert.match(r.why, /^Estimate/, `${r.id}: an unmeasured row says so in its why`);
      assert.ok(r.fim === undefined || r.fim.tokS === undefined, r.id);
    }
  }
  assert.equal(row(BASALT).awaitingLiveCheck, true, "A1: Basalt waits for its live J1");
  assert.deepEqual([row(BASALT).measured.tokS, row(BASALT).fim.tokS], [542, 444]);
  assert.deepEqual([row(GEMMA).measured.tokS, row(GEMMA).fim.tokS, row(GEMMA).fim.ctx], [375, 286, 16384]);
  assert.ok(row(GEMMA).fim.launch.join(" ").includes("-ncmoe 2"));
  assert.deepEqual([row(QWEN38).measured.tokS, row(QWEN38).fim.tokS, row(QWEN38).fim.ctx], [224, 223, 8192]);
  assert.ok(row(QWEN38).fim.launch.join(" ").includes("-ub 128 -b 128"));
  assert.equal(row(GEMMA).gates.minRamGB, 24);
  assert.equal(row(GEMMA).gates.minVramMB, 15000, "A7: the 16 GB band starts at 15000 MiB");
  assert.equal(row(BASALT).gates.maxVramMB, 21999, "A7: next band's min - 1");
});

test("FIM_ROW is the measured Q4_K_M blob", () => {
  assert.equal(FIM_ROW.sha256, "6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e");
  assert.equal(FIM_ROW.sizeBytes, 986048512);
  assert.equal(FIM_ROW.ollamaTag, "qwen2.5-coder:1.5b-base");
  assert.ok(FIM_ROW.registryBlobUrl.endsWith(`sha256:${FIM_ROW.sha256}`));
  for (const f of ["-ngl", "-c", "-np"]) assert.ok(FIM_ROW.launch.includes(f), f);
  assert.equal(FIM_ROW.launch.includes("--host"), false, "the launcher binds loopback");
});

test("validateCatalogue names each defect", () => {
  const clone = (id) => structuredClone(row(id));
  const one = (r, re) => {
    const errs = validateCatalogue([r]);
    assert.ok(errs.some((e) => re.test(e)), `${re} not in ${JSON.stringify(errs)}`);
  };
  let r = clone(GEMMA);
  r.artifacts[0].sha256 = "68764eee…8703";
  one(r, /sha256/);
  r = clone(GEMMA);
  r.downloadBytes += 1;
  one(r, /downloadBytes/);
  r = clone(GEMMA);
  r.hosts = r.hosts.filter((h) => h !== "huggingface.co");
  one(r, /host huggingface\.co/);
  r = clone(GEMMA);
  r.hosts = r.hosts.filter((h) => h !== "registry.ollama.ai");
  one(r, /registry\.ollama\.ai/);
  r = clone(GEMMA);
  r.launch = r.launch.filter((a, i, all) => a !== "-np" && all[i - 1] !== "-np");
  one(r, /lacks -np/);
  r = clone(QWEN38);
  r.fim.launch = r.fim.launch.map((a) => (a === "-ngl" ? "--gpu" : a));
  one(r, /FIM-variant launch lacks -ngl/);
  r = clone(QWEN38);
  r.fim.ctx = 32768;
  one(r, /exceeds/);
  r = clone(BASALT);
  delete r.gates.computeCap;
  one(r, /compute capability 12/);
  r = clone(BASALT);
  r.gates.minDriver = "570";
  one(r, /driver 580/);
  r = clone(BASALT);
  delete r.gates.minGlibc;
  one(r, /glibc 2\.38/);
  r = clone(GEMMA);
  r.artifacts[0].url = r.artifacts[0].url.replace(r.artifacts[0].commit, "main");
  one(r, /not pinned/);
  r = clone(GEMMA);
  r.measured.source = " ";
  one(r, /measured\.source/);
  r = clone(GEMMA);
  r.launch = [...r.launch, "--host", "0.0.0.0"];
  one(r, /--host\/--port/);
  r = clone(GEMMA);
  r.launch = r.launch.map((a) => (a === r.artifacts[1].file ? "other.gguf" : a));
  one(r, /other\.gguf is not one of the row's model artifacts/);
  r = clone(GEMMA);
  r.why = "";
  one(r, /no why/);
  assert.ok(validateCatalogue([row(GEMMA), row(GEMMA)]).some((e) => /duplicate/.test(e)));
});

test("platform artifacts: a guide's platform gets its own runtime and the weights", () => {
  const b = row(BASALT);
  assert.deepEqual(artifactsFor(b, "linux-x64").map((a) => a.file), ["Qwen4-35B-A3B-STQ-3.000bpw-16GB.basalt", "basalt-v0.8.0-linux-x64.tar.gz"]);
  assert.deepEqual(artifactsFor(b, "win32-x64").map((a) => a.file), ["Qwen4-35B-A3B-STQ-3.000bpw-16GB.basalt", "basalt-v0.8.0-windows-x64.zip"]);
  assert.equal(downloadBytesFor(b, "linux-x64"), 28514016766 + 95759592);
  assert.equal(downloadBytesFor(row("mac-gemma4-12b-16gb"), "darwin-arm64"), 7710000000);
});

// ------------------------------------------------------------- recommend.ts

test("constants are the ratifiable defaults", () => {
  assert.equal(J2_COST_THRESHOLD, 0.15);
  assert.equal(J2_MIN_CTX, 16384);
  // Windows joined Linux on 2026-12-19 (7f55a9a, human decision).
  assert.deepEqual({ ...MANAGED_AUTOMATION }, { "linux-x64": true, "win32-x64": true });
  // M2c built the managed installer (session-v97 m2-surface.md M2c).
  assert.equal(MANAGED_INSTALLER_BUILT, true);
  assert.equal(core.mod.RAM_REPORTING_SLACK, 0.95);
  assert.equal(core.mod.UNKNOWN_DISK_PASSES, true);
});

test("autocompleteCost prices the measured rows (A6)", () => {
  const g = autocompleteCost(row(GEMMA));
  assert.equal(g.fits, false);
  assert.ok(Math.abs(g.costFraction - (375 - 286) / 375) < 1e-9);
  const b = autocompleteCost(row(BASALT));
  assert.equal(b.fits, false);
  assert.ok(b.costFraction > 0.18 && b.costFraction < 0.19);
  const q = autocompleteCost(row(QWEN38));
  assert.equal(q.fits, false, "cheap in tok/s, but the window halves");
  assert.ok(q.costFraction < J2_COST_THRESHOLD);
  assert.equal(q.ctxWith, 8192);
  assert.equal(autocompleteCost(row("mac-gemma4-12b-16gb")).fits, true, "unknown tok/s, full window");
  assert.equal(autocompleteCost(row("mac-gemma4-26b-24gb")).fits, false, "no FIM variant");
  const synth = (without, withT, ctx) => ({ ...row(GEMMA), measured: { tokS: without, source: "s", date: "d" }, fim: { tokS: withT, ctx, launch: [] } });
  assert.equal(autocompleteCost(synth(100, 85, 16384)).fits, false, "exactly 15% is not under it");
  assert.equal(autocompleteCost(synth(100, 86, 16384)).fits, true);
  assert.equal(autocompleteCost(synth(100, 110, 16384)).fits, true, "a faster with-FIM figure fits");
  assert.equal(autocompleteCost(synth(100, undefined, 8192)).fits, false);
  assert.equal(autocompleteCost(synth(100, undefined, 16384)).fits, true);
});

test("worked example (a), amended by G1/G2: Qwen3.8 leads with J2, then Gemma's pair, then Basalt's pair", () => {
  const r = recommend(rtx5080());
  assert.deepEqual(
    r.options.map((o) => [o.row.id, o.autocomplete, o.tokS]),
    [
      [QWEN38, false, 224],
      [QWEN38, true, 223],
      [GEMMA, false, 375],
      [GEMMA, true, 286],
      [BASALT, false, 542],
      [BASALT, true, 444],
    ],
  );
  assert.equal(r.j2.without, r.options[0]);
  assert.equal(r.j2.with, r.options[1]);
  assert.equal(r.options[0].label, "Qwen3.8 27B + DFlash2 — 224 tok/s, no autocomplete");
  assert.equal(r.options[1].label, "Qwen3.8 27B + DFlash2 + autocomplete — 223 tok/s, 8K window");
  assert.equal(r.options[2].label, "Gemma 4 26B + MTP — 375 tok/s, no autocomplete");
  assert.equal(r.options[3].label, "Gemma 4 26B + MTP + autocomplete — 286 tok/s");
  assert.match(r.options[4].label, /\(not yet verified on this machine type\)$/);
  assert.ok(r.options.every((o) => o.setUp === "automatic" && !o.estimate));
  // Every other NVIDIA band row is excluded on VRAM, once each.
  const others = CATALOGUE.filter((c) => c.gates.platforms.includes("linux-x64") && ![GEMMA, QWEN38, BASALT].includes(c.id));
  assert.deepEqual(r.excluded.map((e) => e.rowId).sort(), others.map((c) => c.id).sort());
  for (const e of r.excluded) assert.match(e.reason, /VRAM/);
  assert.match(r.excluded.find((e) => e.rowId === "gemma4-26b-mtp-24gb").reason, /about 21 GB of VRAM or more; this GPU has 16 GB/);
  assert.equal(r.summary, "RTX 5080 · 16 GB · driver 580.95 · 64 GB RAM · Linux");
  assert.equal(r.remote, undefined);
});

test("worked example (b): an RTX 4080 excludes Basalt on compute capability", () => {
  const r = recommend(withGpu(rtx5080(), { name: "NVIDIA GeForce RTX 4080", computeCap: { major: 8, minor: 9 }, vramMB: 16376 }));
  assert.deepEqual([...new Set(r.options.map((o) => o.row.id))], [QWEN38, GEMMA], "Qwen3.8 leads, Gemma next (G1)");
  assert.ok(r.j2);
  assert.equal(r.excluded[0].rowId, BASALT);
  assert.ok(!r.excluded.some((e) => e.rowId === GEMMA || e.rowId === QWEN38));
  assert.match(r.excluded[0].reason, /needs an RTX 50-series GPU \(compute 12\.x\); this is 8\.9/);
});

test("worked example (c): Windows gets the same options, set up as on Linux", () => {
  const r = recommend(rtx5080({ platform: "win32", glibc: undefined }));
  assert.deepEqual([...new Set(r.options.map((o) => o.row.id))], [QWEN38, GEMMA, BASALT]);
  assert.ok(r.options.every((o) => o.setUp === "automatic"));
  // Over a remote window the hardware is someone else's: steps, as on Linux.
  const remote = recommend(rtx5080({ platform: "win32", glibc: undefined, remoteName: "ssh-remote" }));
  assert.ok(remote.options.length > 0 && remote.options.every((o) => o.setUp === "steps"));
});

test("worked example (d): 16 GB of RAM excludes Gemma (and Basalt) on RAM", () => {
  const r = recommend(rtx5080({ ramMB: 15800 }));
  const gemma = r.excluded.find((e) => e.rowId === GEMMA);
  assert.match(gemma.reason, /24 GB of system RAM; this machine has 15 GB/);
  assert.equal(r.options[0].row.id, QWEN38);
});

test("worked example (e): glibc 2.35 excludes every managed Linux row on glibc", () => {
  const r = recommend(rtx5080({ glibc: "2.35" }));
  assert.equal(r.options.length, 0);
  assert.equal(r.excluded.length, CATALOGUE.filter((c) => c.gates.platforms.includes("linux-x64")).length);
  for (const e of r.excluded) assert.match(e.reason, /glibc 2\.38 or newer.*2\.35/);
  const unknown = recommend(rtx5080({ glibc: undefined }));
  assert.equal(unknown.options.length, 0, "an unreadable glibc (musl) cannot run the CUDA build");
});

test("worked example (f): no GPU on Linux, no options, no darwin rows in excluded", () => {
  const r = recommend({ platform: "linux", arch: "x64", gpuFailure: "spawn-failed", ramMB: 32768, glibc: "2.39", unifiedMemory: false });
  assert.deepEqual(r.options, []);
  assert.equal(r.j2, undefined);
  assert.ok(r.excluded.every((e) => !e.rowId.startsWith("mac-")));
  for (const e of r.excluded) assert.match(e.reason, /needs an NVIDIA GPU; none was found/);
  assert.equal(r.summary, "no NVIDIA GPU found · 32 GB RAM · Linux");
});

test("worked example (g): a 48 GB Mac gets Mac Ollama rows only, all estimates", () => {
  const r = recommend(mac(48));
  assert.deepEqual(r.options.map((o) => o.row.id), ["mac-qwen38-27b-dflash2-32gb", "mac-gemma4-26b-24gb", "mac-gemma4-12b-16gb"]);
  assert.ok(r.options.every((o) => o.estimate && o.tokS === undefined && o.setUp === "automatic" && o.row.runtime === "ollama"));
  assert.ok(r.options.every((o) => /estimate/.test(o.label)));
  assert.deepEqual(r.excluded.map((e) => e.rowId), ["mac-qwen4-35b-dflash2-64gb"]);
  assert.equal(recommend(mac(64)).options[0].row.id, "mac-qwen4-35b-dflash2-64gb");
  assert.deepEqual(recommend(mac(16)).options.map((o) => o.row.id), ["mac-gemma4-12b-16gb"]);
  assert.deepEqual(recommend(mac(8)).options, []);
});

test("A5: one exclusion per row, naming the first failing gate in order", () => {
  // Fails compute cap, glibc and RAM: Basalt names compute cap, Gemma names glibc.
  const m = withGpu(rtx5080({ glibc: "2.35", ramMB: 8192, freeDiskMB: 1024 }), { computeCap: { major: 8, minor: 9 } });
  const r = recommend(m);
  assert.equal(new Set(r.excluded.map((e) => e.rowId)).size, r.excluded.length);
  assert.match(r.excluded.find((e) => e.rowId === BASALT).reason, /compute 12/);
  assert.match(r.excluded.find((e) => e.rowId === GEMMA).reason, /glibc/);
  // Driver before glibc and VRAM.
  const old = withGpu(rtx5080({ glibc: "2.35" }), { driverVersion: "550.54", vramMB: 8000 });
  assert.match(firstFailingGate(row(GEMMA), old), /driver 570 or newer; this one is 550\.54/);
  // VRAM before RAM before disk.
  assert.match(firstFailingGate(row(GEMMA), withGpu(rtx5080({ ramMB: 8192, freeDiskMB: 1 }), { vramMB: 12282 })), /VRAM or more; this GPU has 12 GB/);
  assert.match(firstFailingGate(row(QWEN38), rtx5080({ freeDiskMB: 10 * 1024 })), /16 GB of free disk; 10 GB/);
  assert.equal(firstFailingGate(row(QWEN38), rtx5080({ freeDiskMB: undefined })), undefined, "unknown disk is checked at download");
});

test("the 615 driver blocklist bites Basalt on Linux only", () => {
  const bad = withGpu(rtx5080(), { driverVersion: "615.50.01" });
  assert.match(firstFailingGate(row(BASALT), bad), /615\.50\.01.*every reply loops.*615\.71\.09/);
  assert.equal(firstFailingGate(row(BASALT), withGpu(rtx5080(), { driverVersion: "615.71.09" })), undefined);
  assert.equal(firstFailingGate(row(BASALT), { ...bad, platform: "win32" }), undefined);
  assert.equal(firstFailingGate(row(GEMMA), bad), undefined);
});

test("every NVIDIA band gets its own rows; band edges are exact; no J2 where autocomplete is free", () => {
  const at = (vramMB, cc = 8) => recommend(withGpu(rtx5080(), { vramMB, computeCap: { major: cc, minor: cc === 12 ? 0 : 9 } }));
  const ids = (r) => r.options.map((o) => [o.row.id, o.autocomplete]);
  assert.deepEqual(ids(at(8188)), [["gemma4-12b-mtp-8gb", false]], "8 GB: no FIM variant");
  assert.deepEqual(ids(at(12282)), [["gemma4-12b-mtp-12gb", true]]);
  assert.deepEqual(ids(at(24564)), [["qwen38-27b-q4kxl-dflash2-24gb", true], ["gemma4-26b-mtp-24gb", true]], "Qwen3.8 ranks first on 24 GB");
  assert.deepEqual(ids(at(32607, 12)), [["qwen38-27b-q6k-dflash2-32gb", true], ["basalt-qwen4-35b-nvfp4-32gb", true]], "the smarter pack (rank 1) waits behind while it awaits its live check (G2)");
  for (const v of [8188, 12282, 24564]) {
    const r = at(v);
    assert.equal(r.j2, undefined);
    assert.ok(r.options.every((o) => o.estimate && o.tokS === undefined));
  }
  assert.match(at(32607, 12).options[1].label, /not yet verified/);
  assert.deepEqual(ids(at(7499)), []);
  assert.equal(at(10999).options[0].row.id, "gemma4-12b-mtp-8gb");
  assert.equal(at(11000).options[0].row.id, "gemma4-12b-mtp-12gb");
  assert.equal(at(14999).options[0].row.id, "gemma4-12b-mtp-12gb");
  assert.equal(at(15000).options[0].row.id, QWEN38, "Qwen3.8 is the smarter 16 GB row (G1)");
  assert.equal(at(21999).options[0].row.id, QWEN38);
  assert.deepEqual([...new Set(at(15000).options.map((o) => o.row.id))], [QWEN38, GEMMA], "a 16 GB 40-series: Qwen3.8, then Gemma");
  assert.equal(at(22000).options[0].row.id, "qwen38-27b-q4kxl-dflash2-24gb");
  assert.equal(at(29999).options[0].row.id, "qwen38-27b-q4kxl-dflash2-24gb");
  assert.equal(at(30000).options[0].row.id, "qwen38-27b-q6k-dflash2-32gb");
  const r5090 = at(32607, 12);
  for (const id of [BASALT, GEMMA, QWEN38]) {
    assert.match(r5090.excluded.find((e) => e.rowId === id).reason, /up to 21 GB of VRAM; this GPU has 32 GB/, id);
  }
});

test("A2: every managed row pins a runtime per platform; the totals follow the platform", () => {
  for (const r of CATALOGUE.filter((c) => c.runtime !== "ollama")) {
    for (const p of r.gates.platforms) {
      const rt = r.artifacts.filter((a) => a.platform === p);
      assert.ok(rt.length > 0, `${r.id} ${p}`);
      for (const a of rt) assert.match(a.sha256, /^[0-9a-f]{64}$/);
    }
  }
  const g = row(GEMMA);
  const weights = 13597177568 + 461766816;
  assert.equal(downloadBytesFor(g, "linux-x64"), weights + 243208307 + 594379621);
  assert.equal(downloadBytesFor(g, "win32-x64"), weights + 230106910 + 426314199);
  const r = structuredClone(g);
  r.artifacts = r.artifacts.filter((a) => a.platform !== "win32-x64");
  r.downloadBytes = r.artifacts.reduce((s, a) => s + a.sizeBytes, 0);
  assert.ok(validateCatalogue([r]).some((e) => /no runtime artifact pinned for win32-x64/.test(e)));
});

test("a remote host: steps for managed rows, a remote line, Ollama still automatic", () => {
  const r = recommend(rtx5080({ remoteName: "ssh-remote" }));
  assert.ok(r.options.every((o) => o.setUp === "steps"));
  assert.match(r.remote, /remote host "ssh-remote"/);
  assert.ok(recommend(mac(32, { remoteName: "ssh-remote" })).options.every((o) => o.setUp === "automatic"));
});

test("a Mac under Rosetta gets the Mac rows", () => {
  assert.ok(recommend(mac(32, { arch: "x64" })).options.length > 0);
});

// Property: over a grid of machines, recommend never throws, never offers a
// gated-out or foreign-platform row, accounts for every same-platform row
// exactly once, keeps the G2 order (runtime trust, then rank, never tok/s), and sets j2 exactly when the leader pairs.
test("property: recommend over a machine grid keeps every gate and the order", () => {
  const platforms = [["linux", "x64"], ["win32", "x64"], ["darwin", "arm64"], ["darwin", "x64"], ["linux", "arm64"]];
  const gpus = [
    undefined,
    { name: "NVIDIA GeForce RTX 5080", computeCap: { major: 12, minor: 0 }, driverVersion: "580.95.05", vramMB: 16303 },
    { name: "NVIDIA GeForce RTX 5060 Ti", computeCap: { major: 12, minor: 0 }, driverVersion: "615.50", vramMB: 16311 },
    { name: "NVIDIA GeForce RTX 4080", computeCap: { major: 8, minor: 9 }, driverVersion: "570.86.10", vramMB: 16376 },
    { name: "NVIDIA GeForce RTX 4090", computeCap: { major: 8, minor: 9 }, driverVersion: "550.1", vramMB: 24564 },
    { name: "NVIDIA GeForce RTX 5090", computeCap: { major: 12, minor: 0 }, driverVersion: "590", vramMB: 32607 },
    { name: "NVIDIA GeForce RTX 4060", computeCap: { major: 8, minor: 9 }, driverVersion: "580", vramMB: 8188 },
    { name: "Weird", computeCap: { major: 99, minor: 9 }, driverVersion: "1", vramMB: 15000 },
  ];
  const rams = [undefined, 8 * 1024, 15800, 24 * 1024, 31 * 1024, 48 * 1024, 64 * 1024, 128 * 1024];
  const glibcs = [undefined, "2.35", "2.38", "2.39"];
  const disks = [undefined, 5 * 1024, 20 * 1024, 40 * 1024];
  const remotes = [undefined, "wsl"];
  let count = 0;
  let slowerFirst = 0;
  for (const [platform, arch] of platforms)
    for (const gpu of gpus)
      for (const ramMB of rams)
        for (const glibc of glibcs)
          for (const freeDiskMB of disks)
            for (const remoteName of remotes) {
              const unified = platform === "darwin" && arch === "arm64";
              const m = {
                platform,
                arch,
                unifiedMemory: unified,
                ...(gpu && !unified ? { gpu } : {}),
                ...(ramMB !== undefined ? { ramMB } : {}),
                ...(glibc !== undefined ? { glibc } : {}),
                ...(freeDiskMB !== undefined ? { freeDiskMB } : {}),
                ...(remoteName ? { remoteName } : {}),
              };
              count++;
              const r = recommend(m);
              const key = platformKey(m);
              const offered = new Set(r.options.map((o) => o.row.id));
              const excluded = r.excluded.map((e) => e.rowId);
              for (const o of r.options) {
                assert.ok(o.row.gates.platforms.includes(key), `${o.row.id} offered off-platform`);
                assert.equal(firstFailingGate(o.row, m), undefined, `${o.row.id} offered while failing a gate`);
                if (o.estimate) assert.equal(o.tokS, undefined);
                if (o.setUp === "automatic" && o.row.runtime !== "ollama") assert.ok(MANAGED_AUTOMATION[key] && !remoteName);
              }
              assert.equal(new Set(excluded).size, excluded.length, "one exclusion per row");
              for (const id of excluded) assert.ok(!offered.has(id));
              const samePlatform = CATALOGUE.filter((c) => c.gates.platforms.includes(key)).map((c) => c.id);
              assert.deepEqual([...offered, ...excluded].sort(), [...samePlatform].sort(), "every same-platform row accounted for");
              // G2: runtime trust (not awaiting, then awaiting), then rank (G1),
              // then catalogue order. Measurement and tok/s play no part.
              const group = (o) => (o.row.awaitingLiveCheck ? 1 : 0);
              const at = (o) => CATALOGUE.indexOf(o.row);
              for (let i = 1; i < r.options.length; i++) {
                const a = r.options[i - 1];
                const b = r.options[i];
                const inOrder =
                  group(a) < group(b) ||
                  (group(a) === group(b) && (a.row.rank < b.row.rank || (a.row.rank === b.row.rank && at(a) <= at(b))));
                assert.ok(inOrder, `order: ${a.row.id} before ${b.row.id}`);
                if (a.row === b.row) assert.ok(!a.autocomplete && b.autocomplete, "pair: without first");
                else if (a.tokS !== undefined && b.tokS !== undefined && a.tokS < b.tokS) slowerFirst++;
              }
              const lead = r.options[0];
              const paired = lead !== undefined && r.options[1] !== undefined && r.options[1].row === lead.row;
              assert.equal(r.j2 !== undefined, paired);
            }
  assert.equal(count, 5 * 8 * 8 * 4 * 4 * 2);
  assert.ok(slowerFirst > 0, "the grid must show a slower, smarter row leading a faster one, or 'never by tok/s' is untested");
});

test("recommend survives malformed rows", () => {
  const broken = [{ id: "x", gates: null }, row(GEMMA)];
  assert.doesNotThrow(() => recommend(rtx5080(), broken));
  assert.doesNotThrow(() => recommend({}, CATALOGUE));
});

// ------------------------------------------------------------ setupGuide.ts

const STORE = { linux: "/home/u/.local/share/column80/store", win32: "C:\\Users\\u\\AppData\\Local\\column80\\store", darwin: "/Users/u/Library/Application Support/column80/store" };
const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

function guidesFor(m) {
  return recommend(m).options.map((option) => ({ option, md: renderGuide({ option, machine: m, storeDir: STORE[m.platform], port: 8123 }) }));
}

test("every guide: title, sections, only the row's hosts, this platform's artifacts with their hashes", () => {
  const machines = [
    rtx5080(),
    rtx5080({ platform: "win32", glibc: undefined }),
    withGpu(rtx5080(), { computeCap: { major: 8, minor: 9 }, vramMB: 24564 }),
    mac(64),
    mac(24),
  ];
  for (const m of machines) {
    const key = platformKey(m);
    const guides = guidesFor(m);
    assert.ok(guides.length > 0);
    for (const { option, md } of guides) {
      const r = option.row;
      assert.ok(md.startsWith(`# Set up ${option.label} on ${machineSummary(m)}`), md.split("\n")[0]);
      for (const s of ["## What you get", "## Before you start", "## Steps", "## Connect Column 80"]) assert.ok(md.includes(s), `${r.id}: ${s}`);
      assert.match(md, /Set Up Models/);
      for (const [, host] of md.matchAll(/https?:\/\/([^/\s"'`)]+)/g)) {
        const h = host.replace(/:\d+$/, "");
        assert.ok(r.hosts.includes(h) || LOOPBACK.has(h), `${r.id} on ${key}: host ${h} not in hosts`);
      }
      for (const a of r.artifacts) {
        const mine = a.platform === undefined || a.platform === key;
        assert.equal(md.includes(a.sha256), mine, `${r.id}: ${a.file} on ${key}`);
        assert.equal(md.includes(a.url), mine, `${r.id}: ${a.url} on ${key}`);
      }
      if (r.runtime === "ollama") {
        assert.ok(md.includes(`ollama pull ${r.ollamaTag}`));
        assert.equal(md.includes("127.0.0.1"), false, "A4: no loopback in an Ollama guide");
        assert.ok(md.includes(`Ollama ${r.ollamaMinVersion} or newer`));
        assert.match(md, /estimate/);
        assert.equal(md.includes(`ollama pull ${FIM_ROW.ollamaTag}`), option.autocomplete);
      } else {
        assert.ok(md.includes(STORE[m.platform]), "A8: the store dir");
        assert.ok(md.includes("127.0.0.1:8123"), "A8: the port");
        assert.match(md, option.estimate ? /estimate: not measured yet/ : /measured on an RTX 5080/);
        const launch = option.autocomplete ? r.fim.launch : r.launch;
        const line = md.split("\n").find((l) => l.includes("--alias"));
        assert.ok(line, `${r.id}: a launch line`);
        assert.ok(line.includes(`${launch.join(" ")} --host 127.0.0.1 --port 8123`), `${r.id}: the variant's args verbatim, then loopback`);
        assert.equal(/Sysmem Fallback Policy/.test(md), m.platform === "win32", `${r.id}: the Windows spill step`);
        if (m.platform === "win32") {
          assert.match(md, /Get-FileHash -Algorithm SHA256/);
          assert.match(md, /Prefer No Sysmem Fallback/);
        } else {
          assert.match(md, /sha256sum -c -/);
        }
      }
    }
  }
});

test("a guide names the machine's own facts and only the preconditions that apply", () => {
  const md = renderGuide({ option: recommend(rtx5080()).options[0], machine: rtx5080(), storeDir: STORE.linux, port: 8080 });
  assert.match(md, /NVIDIA driver 570 or newer; this machine has 580\.95\.05/);
  assert.match(md, /glibc 2\.38 or newer.*2\.39/);
  assert.match(md, /About 16 GB of free disk/);
  assert.match(md, /Autocomplete:\*\* off/);
  const win = rtx5080({ platform: "win32", glibc: undefined });
  const wmd = renderGuide({ option: recommend(win).options[0], machine: win, storeDir: STORE.win32, port: 8080 });
  assert.match(wmd, /NVIDIA driver 580 or newer/, "the Windows CUDA 13.5 build's floor");
  assert.equal(/glibc/.test(wmd), false);
  const remote = rtx5080({ remoteName: "ssh-remote" });
  assert.match(renderGuide({ option: recommend(remote).options[0], machine: remote, storeDir: STORE.linux, port: 8080 }), /remote host "ssh-remote"/);
});

test("Basalt's guide carries the measured install facts", () => {
  const m = rtx5080();
  const opt = recommend(m).options.find((o) => o.row.id === BASALT);
  const md = renderGuide({ option: opt, machine: m, storeDir: STORE.linux, port: 8080 });
  for (const s of ["--python 3.12", "nvidia-cublas==13.0.2.14", "cache clean", "LD_LIBRARY_PATH", '"loaded":true', "not yet verified"]) {
    assert.ok(md.includes(s), s);
  }
});

// ---- M1a loop 2: the review's "Do" items (session-v97/review-m1a.md) ----

const win5080 = (over = {}) => rtx5080({ platform: "win32", glibc: undefined, ...over });
const rtx5090 = (over = {}) => withGpu(rtx5080(over), { name: "NVIDIA GeForce RTX 5090", vramMB: 32607 });
const linesWith = (md, needle) => md.split("\n").filter((l) => l.includes(needle));

test("review #1: Linux cudart unpacks to its own folder; both folders on the loader path; a device check before the launch", () => {
  const managed = [rtx5080(), rtx5090(), withGpu(rtx5080(), { computeCap: { major: 8, minor: 9 }, vramMB: 24564 }), withGpu(rtx5080(), { vramMB: 8188 })];
  let seen = 0;
  for (const m of managed) {
    for (const { option, md } of guidesFor(m)) {
      if (option.row.runtime !== "llama-server") continue;
      seen++;
      const dir = `${STORE.linux}/llama.cpp`;
      const cudart = option.row.artifacts.find((a) => a.platform === "linux-x64" && a.file.startsWith("cudart-"));
      const cudartDir = `${dir}/${cudart.file.replace(/\.tar\.gz$/, "")}`;
      const libPath = `LD_LIBRARY_PATH="${dir}/llama-${LLAMA_CPP_RELEASE.tag}:${cudartDir}"`;
      for (const l of linesWith(md, "tar -xzf")) assert.equal(/\s-C\s/.test(l), false, `${option.row.id}: ${l}`);
      const devices = linesWith(md, "--list-devices");
      assert.equal(devices.length, 1, option.row.id);
      assert.ok(devices[0].includes(libPath), devices[0]);
      const launch = linesWith(md, "--alias")[0];
      assert.ok(launch.includes(libPath), launch);
      assert.match(md, /`\(none\)`, stop here/);
      assert.ok(md.indexOf("--list-devices") < md.indexOf("--alias"), "the check comes before the launch");
    }
  }
  assert.ok(seen >= 6);
  // The folder name is the archive's own top-level folder: where the measured
  // runtime was unpacked by spikes/bin/env.sh, it carries that exact name.
  const ll = path.join(__dirname, "..", "session-v95-fast-local-models", "runtimes", `llama-${LLAMA_CPP_RELEASE.tag}`);
  if (fs.existsSync(ll)) {
    const cudart = row(GEMMA).artifacts.find((a) => a.platform === "linux-x64" && a.file.startsWith("cudart-"));
    assert.ok(fs.existsSync(path.join(ll, cudart.file.replace(/\.tar\.gz$/, ""))));
    assert.ok(fs.existsSync(path.join(ll, `llama-${LLAMA_CPP_RELEASE.tag}`, "llama-server")));
  }
});

test("review #2: driverFloor is the higher of the row's and the build's; recommend and the guide both use it", () => {
  assert.equal(driverFloor(row(GEMMA), "win32-x64"), "580");
  assert.equal(driverFloor(row(GEMMA), "linux-x64"), "570");
  assert.equal(driverFloor(row(BASALT), "linux-x64"), "580");
  assert.equal(driverFloor(row("mac-gemma4-26b-24gb"), "darwin-arm64"), undefined);
  // Higher row floors win over the build's.
  assert.equal(driverFloor({ ...row(GEMMA), gates: { ...row(GEMMA).gates, minDriver: "590" } }, "win32-x64"), "590");
  const win575 = withGpu(win5080(), { driverVersion: "575.64" });
  const r = recommend(win575);
  assert.deepEqual(r.options, []);
  for (const e of r.excluded) assert.match(e.reason, /needs NVIDIA driver 580 or newer; this one is 575\.64/, e.rowId);
  // The same driver on Linux keeps the CUDA 12.8 rows.
  assert.ok(recommend(withGpu(rtx5080(), { driverVersion: "575.64" })).options.some((o) => o.row.id === GEMMA));
  const gemmaWin = recommend(win5080()).options.find((o) => o.row.id === GEMMA);
  const md = renderGuide({ option: gemmaWin, machine: win5080(), storeDir: STORE.win32, port: 8080 });
  assert.match(md, /NVIDIA driver 580 or newer; this machine has 580\.95\.05/);
});

test("review #3: the Windows build's compute floor (8.6) gates llama-server rows at the compute step; Linux has none", () => {
  assert.equal(LLAMA_CPP_RELEASE.builds["win32-x64"].minComputeCap, "8.6");
  assert.equal(LLAMA_CPP_RELEASE.builds["linux-x64"].minComputeCap, undefined);
  const gtx1080ti = { name: "NVIDIA GeForce GTX 1080 Ti", computeCap: { major: 6, minor: 1 }, driverVersion: "580.88", vramMB: 11264 };
  const win = withGpu(win5080(), gtx1080ti);
  const r = recommend(win);
  assert.deepEqual(r.options, []);
  for (const e of r.excluded.filter((x) => row(x.rowId).runtime === "llama-server")) {
    assert.match(e.reason, /compute capability 8\.6 or newer.*this is 6\.1/, e.rowId);
  }
  // Compute comes before the driver (A5): an old driver too still names compute.
  const old = recommend(withGpu(win, { driverVersion: "560.1" }));
  for (const e of old.excluded) assert.match(e.reason, /compute/, e.rowId);
  // 8.6 itself passes on Windows; 7.5 does not.
  const rtx3080 = { name: "NVIDIA GeForce RTX 3080", computeCap: { major: 8, minor: 6 }, driverVersion: "580.88", vramMB: 10240 };
  assert.ok(recommend(withGpu(win5080(), rtx3080)).options.some((o) => o.row.id === "gemma4-12b-mtp-8gb"));
  const t75 = recommend(withGpu(win5080(), { ...rtx3080, computeCap: { major: 7, minor: 5 } }));
  assert.equal(t75.options.length, 0);
  // Linux's CUDA 12.8 build keeps Pascal.
  assert.ok(recommend(withGpu(rtx5080(), gtx1080ti)).options.some((o) => o.row.id === "gemma4-12b-mtp-12gb"));
});

test("loop 3 #1: every managed autocomplete guide preloads FIM with the product's request shape before the generator starts", () => {
  // The guide's keep_alive is the one every product FIM request re-sends.
  const ollamaSrc = fs.readFileSync(path.join(__dirname, "..", "src", "core", "ollama.ts"), "utf8");
  assert.equal(Number(/const KEEP_ALIVE_S = (\d+);/.exec(ollamaSrc)[1]), FIM_KEEP_ALIVE_S);
  const body = JSON.stringify({ model: FIM_ROW.ollamaTag, prompt: "", keep_alive: FIM_KEEP_ALIVE_S, options: { num_ctx: FIM_NUM_CTX } });
  assert.equal(body, '{"model":"qwen2.5-coder:1.5b-base","prompt":"","keep_alive":1800,"options":{"num_ctx":8192}}');
  let preloads = 0;
  for (const m of [rtx5080(), win5080(), rtx5090(), withGpu(rtx5080(), { computeCap: { major: 8, minor: 9 }, vramMB: 24564 }), withGpu(rtx5080(), { vramMB: 12282 }), mac(64)]) {
    for (const { option, md } of guidesFor(m)) {
      assert.equal(md.includes("this launch leaves room"), false);
      assert.equal(md.includes("keep_alive\":-1"), false);
      const expect = option.autocomplete && option.row.runtime !== "ollama";
      const load = md.indexOf("127.0.0.1:11434/api/generate");
      assert.equal(load > 0, expect, `${option.row.id} ac=${option.autocomplete}`);
      if (!expect) continue;
      preloads++;
      const line = linesWith(md, "/api/generate")[0];
      assert.ok(line.includes(`'${body}'`), line);
      assert.match(md, /The order matters: (Basalt|the server) sizes itself to the GPU memory that is free when it starts/);
      assert.ok(load > md.indexOf(`ollama pull ${FIM_ROW.ollamaTag}`), "pulled before it is loaded");
      assert.ok(load < md.indexOf("--alias"), `${option.row.id}: loaded before the generator starts`);
      assert.equal(/https?:\/\/127/.test(md), false);
    }
  }
  assert.ok(preloads >= 8);
});

test("loop 3 #2: Gemma's 16 GB autocomplete variant needs Ollama 0.40; only its with-autocomplete guide says so", () => {
  assert.equal(row(GEMMA).fim.minOllama, "0.40.0");
  for (const r of CATALOGUE) if (r.id !== GEMMA) assert.equal(r.fim?.minOllama, undefined, r.id);
  for (const m of [rtx5080(), win5080()]) {
    for (const { option, md } of guidesFor(m)) {
      const before = md.slice(md.indexOf("## Before you start"), md.indexOf("## Steps"));
      const expect = option.row.id === GEMMA && option.autocomplete;
      assert.equal(/Autocomplete with this model needs Ollama 0\.40 or newer; check with `ollama --version`/.test(before), expect, `${option.row.id} ac=${option.autocomplete}`);
      if (expect) assert.match(before, /pick the no-autocomplete option or upgrade Ollama/);
    }
  }
  // Not a recommend() gate in M1: both Gemma options stay offered.
  const gem = recommend(rtx5080()).options.filter((o) => o.row.id === GEMMA);
  assert.deepEqual(gem.map((o) => o.autocomplete), [false, true]);
});

test("review #5 + loop 3 #3: every option without autocomplete, Ollama ones included, turns it off and unloads the FIM model", () => {
  const machines = [rtx5080(), win5080(), rtx5090(), withGpu(rtx5080(), { vramMB: 8188 }), mac(64), mac(24)];
  let off = 0;
  let ollamaOff = 0;
  for (const m of machines) {
    for (const { option, md } of guidesFor(m)) {
      const expect = !option.autocomplete;
      assert.equal(md.includes("Set Up Models → Turn autocomplete off"), expect, `${option.row.id} ac=${option.autocomplete}`);
      assert.equal(md.includes(`ollama stop ${FIM_ROW.ollamaTag}`), expect, option.row.id);
      if (!expect) continue;
      off++;
      if (option.row.runtime === "ollama") {
        ollamaOff++;
        assert.ok(md.indexOf("Turn autocomplete off") < md.indexOf("## Connect Column 80"), option.row.id);
      } else {
        assert.ok(md.indexOf("Turn autocomplete off") < md.indexOf("--alias"), `${option.row.id}: before the launch`);
      }
    }
  }
  assert.ok(off >= 7);
  assert.ok(ollamaOff >= 1, "the Mac 24 GB row");
  const mac24 = guidesFor(mac(24)).find((g) => g.option.row.id === "mac-gemma4-26b-24gb");
  assert.ok(mac24.md.includes("Turn autocomplete off"));
});

test("review #6: 'the speed was measured' only with a measured speed; 'commit that was measured' only for measured rows", () => {
  const machines = [rtx5080(), win5080(), rtx5090(), withGpu(rtx5080(), { computeCap: { major: 8, minor: 9 }, vramMB: 24564 }), withGpu(rtx5080(), { vramMB: 12282 })];
  let estimates = 0;
  for (const m of machines) {
    for (const { option, md } of guidesFor(m)) {
      if (option.row.runtime === "ollama") continue;
      assert.equal(md.includes("the speed was measured"), option.row.awaitingLiveCheck === true && option.tokS !== undefined, option.row.id);
      assert.equal(md.includes("pinned to the exact commit that was measured"), option.row.measured !== undefined, option.row.id);
      assert.equal(md.includes("pinned to an exact commit"), option.row.measured === undefined, option.row.id);
      if (option.estimate) estimates++;
    }
  }
  assert.ok(estimates >= 3);
  const nvfp4 = guidesFor(rtx5090()).find((g) => g.option.row.id === "basalt-qwen4-35b-nvfp4-32gb");
  assert.match(nvfp4.md, /Not yet verified on this machine type:\*\* a from-nothing setup/);
});

test("review #9 (Gemma half): the 24 GB Gemma row has no RAM gate; Basalt keeps its 24 GB", () => {
  assert.equal(row("gemma4-26b-mtp-24gb").gates.minRamGB, undefined);
  assert.equal(row(BASALT).gates.minRamGB, 24);
  const m = withGpu(rtx5080({ ramMB: 16 * 1024 }), { computeCap: { major: 8, minor: 9 }, vramMB: 24564 });
  assert.ok(recommend(m).options.some((o) => o.row.id === "gemma4-26b-mtp-24gb"));
});

test("review #10: on Windows the Sysmem Fallback step follows the extract that creates the exe, and precedes the launch", () => {
  for (const { option, md } of guidesFor(win5080())) {
    const runtime = option.row.artifacts.filter((a) => a.platform === "win32-x64");
    const sysmem = md.indexOf("Sysmem Fallback Policy");
    assert.ok(sysmem > 0, option.row.id);
    for (const a of runtime) {
      const extract = md.indexOf(`Expand-Archive "${a.file}"`);
      assert.ok(extract > 0 && extract < sysmem, `${option.row.id}: ${a.file} unpacked before the Control Panel step`);
    }
    assert.ok(sysmem < md.indexOf("--alias"), option.row.id);
  }
});

test("review #11 (uv half): uv's cache stays in the Basalt folder; the Windows uv hash check prints True or False", () => {
  const lin = guidesFor(rtx5080()).find((g) => g.option.row.id === BASALT).md;
  const cache = `UV_CACHE_DIR="${STORE.linux}/basalt/uv-cache"`;
  for (const cmd of ["uv sync", "uv pip install", "uv cache clean"]) {
    const ls = linesWith(lin, cmd);
    assert.equal(ls.length, 1, cmd);
    assert.ok(ls[0].trim().startsWith(cache), ls[0]);
  }
  const win = guidesFor(win5080()).find((g) => g.option.row.id === BASALT).md;
  const setCache = win.indexOf(`$env:UV_CACHE_DIR = "${STORE.win32}\\basalt\\uv-cache"`);
  assert.ok(setCache > 0);
  assert.ok(setCache < win.indexOf("uv.exe sync"));
  assert.ok(
    win.includes(`(Get-FileHash -Algorithm SHA256 "uv-x86_64-pc-windows-msvc.zip").Hash -eq ((Get-Content "uv-x86_64-pc-windows-msvc.zip.sha256") -split ' ')[0]   # prints True`),
  );
});
