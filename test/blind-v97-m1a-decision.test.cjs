// Blind oracle: session-v97 M1a, the decision surface core
// (session-v97/m1-surface.md §1-§4: src/core/machine.ts, catalogue.ts,
// recommend.ts, setupGuide.ts; intent from goal.md M1 + Invariants 5-7 and
// journeys J1/J2). Written against the contract only; never read the new
// modules' source. Hermetic: every effect (nvidia-smi, sysctl, RAM, disk,
// process.report) is injected; no network, no GPU, no spawns.
//
// Dimensions: platform x arch (linux-x64, win32-x64, darwin-arm64,
// darwin-x64); GPU present/absent/failed (spawn, exit code, garbage); compute
// cap (12.0 Blackwell vs 8.9 Ada); driver; glibc (2.39, 2.35, absent off
// Linux); RAM (64/16 GB, Mac unified 48 GB); disk; remote vs local; measured
// vs unmeasured rows; FIM variant cost (fits, over threshold, short context,
// unknown tok/s, exact boundaries).
//
// Amended contract: m1-surface.md "Amendments (A1-A8)" and G1-G4 (goal.md wins;
// G1-G3 win over §3 and A1: rank is intelligence, sort groups are runtime
// trust, why leads with intelligence).
//
// Run: SKIP_LIVE=1 node --test test/blind-v97-m1a-decision.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "blind-v97-m1a",
  [
    `export { parseGpuQuery, parseGlibc, compareVersions, probeMachine, machineSummary } from "../src/core/machine";`,
    `export { CATALOGUE, FIM_ROW, validateCatalogue } from "../src/core/catalogue";`,
    `export { J2_COST_THRESHOLD, J2_MIN_CTX, MANAGED_AUTOMATION, autocompleteCost, recommend } from "../src/core/recommend";`,
    `export { renderGuide } from "../src/core/setupGuide";`,
    "",
  ].join("\n")
);
const {
  parseGpuQuery,
  parseGlibc,
  compareVersions,
  probeMachine,
  machineSummary,
  CATALOGUE,
  FIM_ROW,
  validateCatalogue,
  J2_COST_THRESHOLD,
  J2_MIN_CTX,
  MANAGED_AUTOMATION,
  autocompleteCost,
  recommend,
  renderGuide,
} = mod;
test.after(cleanup);

// ---------------------------------------------------------------- fixtures

const GiB = 1024 * 1024 * 1024;
// A7: MB means MiB, as nvidia-smi reports.
const isMB = (got, bytes) => got === Math.round(bytes / 2 ** 20);
const sign = (n) => (n > 0 ? 1 : n < 0 ? -1 : 0);
const clone = (x) => structuredClone(x);

// memory.total as a real RTX 5080 reports it (MiB, not 16384).
const RTX5080 = {
  name: "NVIDIA GeForce RTX 5080",
  computeCap: { major: 12, minor: 0 },
  driverVersion: "580.95.05",
  vramMB: 16303,
};
const RTX4080 = { ...RTX5080, name: "NVIDIA GeForce RTX 4080", computeCap: { major: 8, minor: 9 }, vramMB: 16376 };

function linux5080(over = {}) {
  return {
    platform: "linux",
    arch: "x64",
    gpu: clone(RTX5080),
    ramMB: 64 * 1024,
    glibc: "2.39",
    unifiedMemory: false,
    freeDiskMB: 200 * 1024,
    ...over,
  };
}
function win5080(over = {}) {
  return {
    platform: "win32",
    arch: "x64",
    gpu: clone(RTX5080),
    ramMB: 64 * 1024,
    unifiedMemory: false,
    freeDiskMB: 200 * 1024,
    ...over,
  };
}
function mac48(over = {}) {
  return {
    platform: "darwin",
    arch: "arm64",
    ramMB: 48 * 1024,
    appleChip: "Apple M4 Pro",
    unifiedMemory: true,
    freeDiskMB: 200 * 1024,
    ...over,
  };
}

const isManaged = (row) => row.runtime === "llama-server" || row.runtime === "basalt";
const forPlat = (row, key) => row.gates.platforms.includes(key);

function basaltRow() {
  const r = CATALOGUE.find((x) => x.runtime === "basalt" && x.measured && x.measured.tokS === 542);
  assert.ok(r, "catalogue must carry the Basalt Qwen4 16 GB row MEASURED at 542 tok/s (§2 seed rows)");
  return r;
}
function gemmaRow() {
  const r = CATALOGUE.find((x) => /Gemma 4 26B/.test(x.name) && x.measured && x.measured.tokS === 375);
  assert.ok(r, "catalogue must carry Gemma 4 26B + MTP 16 GB MEASURED at 375 tok/s (§2 seed rows)");
  return r;
}
function qwen38Row() {
  const r = CATALOGUE.find((x) => /Qwen3\.8/.test(x.name) && x.measured && x.measured.tokS === 224);
  assert.ok(r, "catalogue must carry Qwen3.8-27B + DFlash2 16 GB MEASURED at 224 tok/s (§2 seed rows, A9)");
  return r;
}

// A synthetic llama-server row built from a real one, so only the fields a
// test names differ from production data.
function synth(id, over) {
  const base = clone(gemmaRow());
  const row = {
    ...base,
    id,
    name: `Synthetic ${id}`,
    gates: { platforms: ["linux-x64"], minVramMB: 20000, minDiskGB: 1 },
    ...over,
  };
  return row;
}
const gpu4090 = { name: "NVIDIA GeForce RTX 4090", computeCap: { major: 8, minor: 9 }, driverVersion: "580.95.05", vramMB: 24564 };

const indexOfRow = (options, pred) => options.findIndex((o) => pred(o.row));
const exclusionFor = (rec, rowId) => rec.excluded.filter((e) => e.rowId === rowId);

function assertOneSentence(reason, what) {
  assert.strictEqual(typeof reason, "string", `${what}: reason must be a string`);
  assert.ok(reason.trim().length > 0, `${what}: reason must be non-empty`);
  assert.ok(!/\n/.test(reason), `${what}: reason must be one line, got ${JSON.stringify(reason)}`);
  assert.ok(
    !/[.!?]\s+[A-Z]/.test(reason),
    `${what}: reason must be ONE plain sentence (§3 Exclusion), got ${JSON.stringify(reason)}`
  );
}

function urlsIn(md) {
  return (md.match(/https?:\/\/[^\s<>()\[\]"'`]+/g) || []).map((u) => u.replace(/[.,;:]+$/, ""));
}

function hostOf(u) {
  return new URL(u).hostname;
}

// ======================================================== §1 machine.ts

test("parseGpuQuery: one realistic nvidia-smi CSV line yields the four fields typed", () => {
  const gpus = parseGpuQuery("NVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303\n");
  assert.deepStrictEqual(
    gpus,
    [{ name: "NVIDIA GeForce RTX 5080", computeCap: { major: 12, minor: 0 }, driverVersion: "580.95.05", vramMB: 16303 }],
    "§1: name, compute_cap split into major/minor, driver_version string, memory.total as number"
  );
});

test("parseGpuQuery: multi-GPU output returns every parseable device", () => {
  const out = [
    "NVIDIA GeForce RTX 3060, 8.6, 575.64.03, 12288",
    "NVIDIA GeForce RTX 4090, 8.9, 575.64.03, 24564",
  ].join("\n");
  const gpus = parseGpuQuery(out);
  assert.strictEqual(gpus.length, 2, "§1: both devices parse");
  const big = gpus.find((g) => g.vramMB === 24564);
  assert.ok(big, "§1: the 24 GB device is present");
  assert.deepStrictEqual(big.computeCap, { major: 8, minor: 9 }, "§1: compute_cap 8.9 -> {8,9}");
  assert.strictEqual(big.name, "NVIDIA GeForce RTX 4090", "§1: name trimmed of CSV padding");
});

test("parseGpuQuery: a line with any [N/A] field is skipped, others kept", () => {
  const out = [
    "NVIDIA GeForce GTX 1080, [N/A], 535.183.01, 8192",
    "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, [N/A]",
    "NVIDIA GeForce RTX 4080, 8.9, 580.95.05, 16376",
  ].join("\n");
  const gpus = parseGpuQuery(out);
  assert.deepStrictEqual(
    gpus.map((g) => g.name),
    ["NVIDIA GeForce RTX 4080"],
    "§1: `[N/A]` fields skip the line"
  );
});

test("parseGpuQuery: CRLF line endings parse the same as LF", () => {
  const out = "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303\r\nNVIDIA GeForce RTX 4090, 8.9, 580.95.05, 24564\r\n";
  const gpus = parseGpuQuery(out);
  assert.strictEqual(gpus.length, 2, "§1: CRLF output parses both lines");
  for (const g of gpus) {
    assert.ok(!/\r/.test(g.name) && !/\r/.test(g.driverVersion), "§1: no stray \\r in parsed fields");
    assert.ok(Number.isFinite(g.vramMB), "§1: vramMB numeric under CRLF");
  }
  assert.ok(gpus.some((g) => g.vramMB === 24564), "§1: memory.total before \\r parses as 24564");
});

test("parseGpuQuery: garbage, short lines, non-numeric fields and empty input yield no devices", () => {
  const cases = [
    "",
    "\n\n",
    "No devices were found",
    "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver. Make sure that the latest NVIDIA driver is installed and running.",
    "NVIDIA GeForce RTX 5080, 12.0, 580.95.05",
    "NVIDIA GeForce RTX 5080, twelve, 580.95.05, 16303",
    "NVIDIA GeForce RTX 5080, 12.0, 580.95.05, lots",
  ];
  for (const c of cases) {
    assert.deepStrictEqual(parseGpuQuery(c), [], `§1: lines that do not parse into all four fields are skipped: ${JSON.stringify(c)}`);
  }
  const mixed = parseGpuQuery("garbage line\nNVIDIA GeForce RTX 5080, 12.1, 580.95.05, 16303\n");
  assert.strictEqual(mixed.length, 1, "§1: a good line survives a garbage neighbour");
  assert.deepStrictEqual(mixed[0].computeCap, { major: 12, minor: 1 }, "§1: 12.1 -> {12,1}");
});

test("compareVersions: dotted numeric, missing parts are 0, numeric not lexical", () => {
  const cases = [
    ["580.95.05", "580", 1],
    ["580", "580.0.0", 0],
    ["580.0", "580", 0],
    ["580.95.05", "580.95.05", 0],
    ["575.64.03", "580", -1],
    ["615.71.09", "615.9", 1],
    ["615.9", "615.71.09", -1],
    ["2.38", "2.39", -1],
    ["2.4", "2.38", -1],
    ["10.0", "9.9", 1],
    ["12.0", "12.1", -1],
  ];
  for (const [a, b, want] of cases) {
    assert.strictEqual(sign(compareVersions(a, b)), want, `§1 compareVersions(${a}, ${b}) sign must be ${want}`);
  }
});

test("parseGlibc: reads report.header.glibcVersionRuntime; absent or odd shapes give undefined without throwing", () => {
  assert.strictEqual(parseGlibc({ header: { glibcVersionRuntime: "2.39", glibcVersionCompiler: "2.28" } }), "2.39", "§1: runtime glibc, not compiler");
  for (const r of [{ header: {} }, {}, null, undefined, "2.39", 42, { header: null }]) {
    let got;
    assert.doesNotThrow(() => {
      got = parseGlibc(r);
    }, `§1: parseGlibc never throws on ${JSON.stringify(r)}`);
    assert.strictEqual(got, undefined, `§1: no header.glibcVersionRuntime -> undefined for ${JSON.stringify(r)}`);
  }
});

function fakeRunner(responses, calls) {
  return async (command, args) => {
    calls.push({ command, args });
    const r = responses[command];
    if (r === undefined) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(args) : r;
  };
}

function linuxProbeOpts(over = {}) {
  const calls = [];
  const lines = [];
  const disk = [];
  const opts = {
    runCommand: fakeRunner(
      {
        "nvidia-smi": {
          exitCode: 0,
          stdout: "NVIDIA GeForce RTX 3060, 8.6, 580.95.05, 12288\nNVIDIA GeForce RTX 5080, 12.0, 580.95.05, 16303\n",
        },
      },
      calls
    ),
    totalMemBytes: () => 64 * GiB,
    platformInfo: () => ({ platform: "linux", arch: "x64" }),
    processReport: () => ({ header: { glibcVersionRuntime: "2.39" } }),
    freeDiskBytes: async (dir) => {
      disk.push(dir);
      return 200 * GiB;
    },
    storeDir: "/home/dev/.local/share/column80/store",
    log: (l) => lines.push(l),
    ...over,
  };
  return { opts, calls, lines, disk };
}

test("probeMachine (linux-x64, two GPUs): picks max VRAM, reads RAM, glibc, disk at storeDir; one [setup] machine: line", async () => {
  const { opts, calls, lines, disk } = linuxProbeOpts();
  const m = await probeMachine(opts);
  assert.strictEqual(m.platform, "linux", "§1: platform from platformInfo");
  assert.strictEqual(m.arch, "x64", "§1: arch from platformInfo");
  assert.ok(m.gpu, "§1: gpu present when nvidia-smi parses");
  assert.strictEqual(m.gpu.vramMB, 16303, "§1: the largest-VRAM NVIDIA device");
  assert.strictEqual(m.gpu.name, "NVIDIA GeForce RTX 5080", "§1: the largest-VRAM device's name");
  assert.deepStrictEqual(m.gpu.computeCap, { major: 12, minor: 0 }, "§1: compute cap of the chosen device");
  assert.strictEqual(m.gpuFailure, undefined, "§1: gpuFailure only when gpu absent");
  assert.ok(isMB(m.ramMB, 64 * GiB), `§1/A7: total RAM in MiB, got ${m.ramMB}`);
  assert.strictEqual(m.glibc, "2.39", "§1: glibc from process report on Linux");
  assert.ok(isMB(m.freeDiskMB, 200 * GiB), `§1/A7: free disk in MiB, got ${m.freeDiskMB}`);
  assert.deepStrictEqual(disk, [opts.storeDir], "§1: free space measured at the store dir");
  assert.strictEqual(m.unifiedMemory, false, "§1: unifiedMemory only on darwin+arm64");
  assert.strictEqual(m.appleChip, undefined, "§1: appleChip darwin+arm64 only");
  assert.strictEqual(m.remoteName, undefined, "§1: absent remoteName = local");

  const smi = calls.filter((c) => c.command === "nvidia-smi");
  assert.strictEqual(smi.length, 1, "§1/goal: one nvidia-smi query");
  assert.ok(
    smi[0].args.includes("--query-gpu=name,compute_cap,driver_version,memory.total"),
    `§1: the pinned --query-gpu field list, got ${JSON.stringify(smi[0].args)}`
  );
  assert.ok(smi[0].args.includes("--format=csv,noheader,nounits"), "§1: csv,noheader,nounits");
  assert.ok(!calls.some((c) => c.command === "sysctl"), "§1: sysctl for the Apple chip is darwin only");

  const setupLines = lines.filter((l) => l.startsWith("[setup] machine:"));
  assert.strictEqual(setupLines.length, 1, `§1: exactly one [setup] machine: line, got ${JSON.stringify(lines)}`);
});

test("probeMachine: remoteName passes through", async () => {
  const { opts } = linuxProbeOpts({ remoteName: "ssh-remote" });
  const m = await probeMachine(opts);
  assert.strictEqual(m.remoteName, "ssh-remote", "§1: remoteName passed in is reported");
});

test("probeMachine: nvidia-smi spawn failure -> gpu absent, gpuFailure spawn-failed, no throw", async () => {
  const calls = [];
  const { opts, lines } = linuxProbeOpts({ runCommand: fakeRunner({}, calls) });
  const m = await probeMachine(opts);
  assert.strictEqual(m.gpu, undefined, "§1: failed source leaves gpu absent");
  assert.strictEqual(m.gpuFailure, "spawn-failed", "§1: spawn rejection -> 'spawn-failed'");
  assert.ok(isMB(m.ramMB, 64 * GiB), "§1: other sources unaffected");
  assert.strictEqual(m.glibc, "2.39", "§1: other sources unaffected");
  assert.strictEqual(lines.filter((l) => l.startsWith("[setup] machine:")).length, 1, "§1: still one [setup] machine: line");
});

test("probeMachine: nvidia-smi non-zero exit -> gpuFailure exit-<code>", async () => {
  const calls = [];
  const { opts } = linuxProbeOpts({
    runCommand: fakeRunner({ "nvidia-smi": { exitCode: 9, stdout: "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver." } }, calls),
  });
  const m = await probeMachine(opts);
  assert.strictEqual(m.gpu, undefined, "§1: non-zero exit leaves gpu absent");
  assert.strictEqual(m.gpuFailure, "exit-9", "§1: exit code 9 -> 'exit-9'");
});

test("probeMachine: nvidia-smi exit 0 with garbage -> gpuFailure unparseable", async () => {
  const calls = [];
  const { opts } = linuxProbeOpts({ runCommand: fakeRunner({ "nvidia-smi": { exitCode: 0, stdout: "No devices were found\n" } }, calls) });
  const m = await probeMachine(opts);
  assert.strictEqual(m.gpu, undefined, "§1: nothing parsed -> gpu absent");
  assert.strictEqual(m.gpuFailure, "unparseable", "§1: exit 0 but no parseable line -> 'unparseable'");
});

test("probeMachine never throws: freeDisk throws sync, rejects; report throws; totalmem throws", async () => {
  const variants = [
    {
      label: "freeDiskBytes throws synchronously",
      over: {
        freeDiskBytes: () => {
          throw new Error("EACCES");
        },
      },
      absent: "freeDiskMB",
    },
    { label: "freeDiskBytes rejects", over: { freeDiskBytes: async () => Promise.reject(new Error("ENOENT")) }, absent: "freeDiskMB" },
    {
      label: "processReport throws",
      over: {
        processReport: () => {
          throw new Error("report unavailable");
        },
      },
      absent: "glibc",
    },
    {
      label: "totalMemBytes throws",
      over: {
        totalMemBytes: () => {
          throw new Error("no os");
        },
      },
      absent: "ramMB",
    },
  ];
  for (const v of variants) {
    const { opts, lines } = linuxProbeOpts(v.over);
    let m;
    await assert.doesNotReject(async () => {
      m = await probeMachine(opts);
    }, `§1: probeMachine never throws when ${v.label}`);
    assert.strictEqual(m[v.absent], undefined, `§1: ${v.label} leaves ${v.absent} absent`);
    assert.ok(m.gpu && m.gpu.vramMB === 16303, `§1: ${v.label} does not disturb the gpu field`);
    assert.strictEqual(lines.filter((l) => l.startsWith("[setup] machine:")).length, 1, `§1: ${v.label} still logs one machine line`);
  }
});

test("probeMachine on win32: glibc absent even if the report carries one", async () => {
  const { opts } = linuxProbeOpts({ platformInfo: () => ({ platform: "win32", arch: "x64" }) });
  const m = await probeMachine(opts);
  assert.strictEqual(m.glibc, undefined, "§1: glibc is Linux only; absent elsewhere");
  assert.ok(m.gpu, "§1: nvidia-smi still read on Windows");
  assert.strictEqual(m.unifiedMemory, false, "§1: unifiedMemory false off darwin+arm64");
});

test("probeMachine on darwin-arm64: unifiedMemory true, appleChip from sysctl machdep.cpu.brand_string", async () => {
  const calls = [];
  const lines = [];
  const m = await probeMachine({
    runCommand: fakeRunner({ sysctl: { exitCode: 0, stdout: "Apple M4 Pro\n" } }, calls),
    totalMemBytes: () => 48 * GiB,
    platformInfo: () => ({ platform: "darwin", arch: "arm64" }),
    processReport: () => ({ header: {} }),
    freeDiskBytes: async () => 500 * GiB,
    storeDir: "/Users/dev/Library/Application Support/column80/store",
    log: (l) => lines.push(l),
  });
  assert.strictEqual(m.unifiedMemory, true, "§1: darwin+arm64 is unified memory");
  assert.strictEqual(m.appleChip, "Apple M4 Pro", "§1: appleChip trimmed from sysctl output");
  const sys = calls.find((c) => c.command === "sysctl");
  assert.ok(sys, "§1: Apple chip read through runCommand('sysctl', ...)");
  assert.ok(sys.args.includes("-n") && sys.args.includes("machdep.cpu.brand_string"), `§1: sysctl -n machdep.cpu.brand_string, got ${JSON.stringify(sys.args)}`);
  assert.strictEqual(m.gpu, undefined, "§1: no NVIDIA device on Apple Silicon");
  assert.strictEqual(m.gpuFailure, undefined, "§1: gpuFailure only on a platform that could have an NVIDIA GPU");
  assert.ok(isMB(m.ramMB, 48 * GiB), `§1: RAM read on a Mac, got ${m.ramMB}`);
  assert.strictEqual(m.glibc, undefined, "§1: no glibc on darwin");
  assert.strictEqual(lines.filter((l) => l.startsWith("[setup] machine:")).length, 1, "§1: one machine line on a Mac");
});

test("probeMachine on darwin-arm64: sysctl failure leaves appleChip absent, unifiedMemory still true", async () => {
  const m = await probeMachine({
    runCommand: fakeRunner({ sysctl: { exitCode: 1, stdout: "" } }, []),
    totalMemBytes: () => 16 * GiB,
    platformInfo: () => ({ platform: "darwin", arch: "arm64" }),
    processReport: () => ({}),
    freeDiskBytes: async () => 100 * GiB,
    storeDir: "/tmp/store",
  });
  assert.strictEqual(m.appleChip, undefined, "§1: failing sysctl leaves appleChip absent");
  assert.strictEqual(m.unifiedMemory, true, "§1: unifiedMemory is a platform fact, not a sysctl fact");
});

test("probeMachine on darwin-x64 (Intel Mac): no unified memory, no appleChip", async () => {
  const m = await probeMachine({
    runCommand: fakeRunner({ sysctl: { exitCode: 0, stdout: "Intel(R) Core(TM) i9-9980HK CPU @ 2.40GHz\n" } }, []),
    totalMemBytes: () => 32 * GiB,
    platformInfo: () => ({ platform: "darwin", arch: "x64" }),
    processReport: () => ({}),
    freeDiskBytes: async () => 100 * GiB,
    storeDir: "/tmp/store",
  });
  assert.strictEqual(m.unifiedMemory, false, "§1: unifiedMemory is darwin+arm64 only");
  assert.strictEqual(m.appleChip, undefined, "§1: appleChip is darwin+arm64 only");
});

test("machineSummary: one line naming the GPU and RAM", () => {
  const s = machineSummary(linux5080());
  assert.strictEqual(typeof s, "string", "§1: summary is a string");
  assert.ok(!/\n/.test(s), "§1: one line");
  assert.ok(/5080/.test(s), `§1: names the GPU (e.g. "RTX 5080"), got ${s}`);
  assert.ok(/64 GB/.test(s), `§1: names system RAM (e.g. "64 GB RAM"), got ${s}`);
  const mac = machineSummary(mac48());
  assert.ok(!/\n/.test(mac) && mac.length > 0, "§1: Mac summary is one non-empty line");
});

// ======================================================== §2 catalogue.ts

test("validateCatalogue(CATALOGUE) is [] (the shipped data is valid)", () => {
  assert.deepStrictEqual(validateCatalogue(CATALOGUE), [], "§2: [] = valid");
  assert.deepStrictEqual(validateCatalogue(CATALOGUE.map(clone)), [], "§2: a deep copy is equally valid (baseline for the broken copies below)");
});

function brokenCopy(pick, mutate) {
  const rows = CATALOGUE.map(clone);
  const i = rows.findIndex(pick);
  assert.ok(i >= 0, "fixture: a real row to break must exist");
  mutate(rows[i], rows);
  return rows;
}
function assertFlags(rows, rule) {
  const errs = validateCatalogue(rows);
  assert.ok(Array.isArray(errs) && errs.length > 0, `§2 validateCatalogue must flag: ${rule}`);
  for (const e of errs) assert.strictEqual(typeof e, "string", "§2: one message (string) per defect");
}
const managedWithArtifacts = (r) => isManaged(r) && r.artifacts.length > 0;

function dropArg(launch, flag) {
  const i = launch.indexOf(flag);
  assert.ok(i >= 0, `fixture: launch must carry ${flag} to drop it`);
  const out = launch.slice();
  out.splice(i, 2);
  return out;
}

test("validateCatalogue flags each documented defect on a broken copy of a real row", () => {
  assertFlags(
    brokenCopy((r, i) => i === 0, (r, rows) => rows.push(clone(r))),
    "duplicate id"
  );
  assertFlags(
    brokenCopy(managedWithArtifacts, (r) => {
      r.artifacts[0].sha256 = r.artifacts[0].sha256.slice(1);
    }),
    "sha256 of 63 hex chars"
  );
  assertFlags(
    brokenCopy(managedWithArtifacts, (r) => {
      r.artifacts[0].sha256 = "g".repeat(64);
    }),
    "sha256 of 64 non-hex chars"
  );
  assertFlags(
    brokenCopy(managedWithArtifacts, (r) => {
      r.downloadBytes -= r.artifacts[0].sizeBytes;
      r.artifacts[0].sizeBytes = 0;
    }),
    "artifact with non-positive size (downloadBytes kept consistent)"
  );
  assertFlags(
    brokenCopy(managedWithArtifacts, (r) => {
      r.artifacts = [];
      r.downloadBytes = 0;
    }),
    "managed row with no artifact"
  );
  assertFlags(
    brokenCopy(managedWithArtifacts, (r) => {
      r.downloadBytes += 1;
    }),
    "downloadBytes != sum of artifact sizes"
  );
  assertFlags(
    brokenCopy(managedWithArtifacts, (r) => {
      const h = hostOf(r.artifacts[0].url);
      r.hosts = r.hosts.filter((x) => x !== h);
    }),
    "hosts missing an artifact URL's host"
  );
  assertFlags(
    brokenCopy((r) => true, (r) => {
      delete r.rank;
    }),
    "row without rank"
  );
  assertFlags(
    brokenCopy((r) => true, (r) => {
      r.why = "";
    }),
    "row without why"
  );
  assertFlags(
    brokenCopy((r) => !!r.measured, (r) => {
      r.measured.source = "";
    }),
    "measured.source empty"
  );
  assertFlags(
    brokenCopy((r) => r.runtime === "basalt", (r) => {
      delete r.gates.computeCap;
    }),
    "Basalt row without the compute-cap gate"
  );
  assertFlags(
    brokenCopy((r) => r.runtime === "basalt", (r) => {
      r.gates.computeCap = { min: "8.9" };
    }),
    "Basalt row gating on a non-12.x compute cap"
  );
  assertFlags(
    brokenCopy((r) => r.runtime === "basalt", (r) => {
      r.gates.minDriver = "570";
    }),
    "Basalt row with driver floor below 580"
  );
  assertFlags(
    brokenCopy((r) => r.runtime === "basalt", (r) => {
      delete r.gates.minGlibc;
    }),
    "Basalt row without glibc >= 2.38"
  );
  for (const flag of ["-ngl", "-c", "-np"]) {
    assertFlags(
      brokenCopy((r) => r.runtime === "llama-server" && r.launch.includes(flag), (r) => {
        r.launch = dropArg(r.launch, flag);
      }),
      `llama-server launch missing ${flag}`
    );
  }
  assertFlags(
    brokenCopy((r) => !!r.fim, (r) => {
      r.fim.ctx = r.ctx + 1;
    }),
    "FIM variant ctx > row ctx"
  );
  assertFlags(
    brokenCopy((r) => !!r.fim, (r) => {
      r.hosts = r.hosts.filter((h) => h !== "registry.ollama.ai");
    }),
    "A3: a row with a fim variant that does not list registry.ollama.ai"
  );
});

test("A3: every row with a FIM variant lists registry.ollama.ai, the FIM blob's host", () => {
  assert.strictEqual(hostOf(FIM_ROW.registryBlobUrl), "registry.ollama.ai", "A3: the FIM blob is served from registry.ollama.ai");
  const withFim = CATALOGUE.filter((r) => r.fim);
  assert.ok(withFim.length >= 3, "§2: Basalt, Gemma and Qwen3.8 carry FIM variants");
  for (const r of withFim) assert.ok(r.hosts.includes("registry.ollama.ai"), `A3: ${r.id} lists registry.ollama.ai`);
});

test("A2: a row spanning linux-x64 and win32-x64 pins a runtime artifact per platform", () => {
  for (const r of [gemmaRow(), qwen38Row()]) {
    for (const key of ["linux-x64", "win32-x64"]) {
      assert.ok(forPlat(r, key), `fixture: ${r.id} is a ${key} row`);
      assert.ok(
        r.artifacts.some((a) => a.platform === key),
        `A2: ${r.id} pins a ${key} runtime artifact (the llama.cpp release archive)`
      );
    }
    assert.ok(r.artifacts.some((a) => a.platform === undefined), `A2: ${r.id}'s weights are platform-free`);
  }
});

test("CATALOGUE: the Basalt Qwen4 16 GB row is MEASURED 542 alone / 444 with FIM at ctx 16384, gated on CC 12.x, driver >= 580, glibc >= 2.38", () => {
  const r = basaltRow();
  assert.strictEqual(r.ctx, 16384, "§2: Basalt ctx 16384 without FIM");
  assert.ok(r.fim, "§2: Basalt has a FIM variant");
  assert.strictEqual(r.fim.tokS, 444, "§2: 444 tok/s with FIM");
  assert.strictEqual(r.fim.ctx, 16384, "§2: ctx 16384 with FIM");
  assert.ok(r.measured.source.length > 0, "§2: measured.source names the evidence file");
  const cc = r.gates.computeCap;
  assert.ok(cc && /^12\./.test(cc.min) && (cc.max === undefined || /^12\./.test(cc.max)), `§2: CC 12.x gate, got ${JSON.stringify(cc)}`);
  assert.ok(r.gates.minDriver && compareVersions(r.gates.minDriver, "580") >= 0, "§2: driver floor >= 580");
  assert.ok(r.gates.minGlibc && compareVersions(r.gates.minGlibc, "2.38") >= 0, "§2: glibc floor >= 2.38");
  assert.ok(forPlat(r, "linux-x64"), "§2/goal: Basalt is a linux-x64 row");
});

test("CATALOGUE: Gemma 4 26B + MTP 16 GB is MEASURED 375; FIM variant -ncmoe 2 at 286, ctx 16384; minRamGB 24", () => {
  const r = gemmaRow();
  assert.strictEqual(r.id, "gemma4-26b-mtp-16gb", "§2: the id the contract names");
  assert.strictEqual(r.runtime, "llama-server", "§2/goal: Gemma runs on llama-server");
  assert.strictEqual(r.gates.minRamGB, 24, "§2: minRamGB 24");
  assert.ok(r.fim, "§2: Gemma has a FIM variant");
  assert.strictEqual(r.fim.tokS, 286, "§2: 286 tok/s with FIM");
  assert.strictEqual(r.fim.ctx, 16384, "§2: FIM ctx 16384");
  const i = r.fim.launch.indexOf("-ncmoe");
  assert.ok(i >= 0 && r.fim.launch[i + 1] === "2", `§2: FIM launch carries -ncmoe 2, got ${JSON.stringify(r.fim.launch)}`);
  for (const f of ["-ngl", "-c", "-np"]) assert.ok(r.launch.includes(f), `Invariant 5: launch passes ${f} explicitly`);
});

test("CATALOGUE: Qwen3.8-27B + DFlash2 16 GB is MEASURED 224 (A9) at 16384; FIM variant ctx 8192, -ub 128 -b 128, 223", () => {
  const r = qwen38Row();
  assert.strictEqual(r.ctx, 16384, "§2/A9: 224 tok/s at ctx 16384");
  assert.ok(r.fim, "§2: Qwen3.8 has a FIM variant");
  assert.strictEqual(r.fim.ctx, 8192, "§2: FIM variant ctx 8192");
  assert.strictEqual(r.fim.tokS, 223, "§2: FIM variant 223 tok/s");
  const L = r.fim.launch;
  assert.ok(L[L.indexOf("-ub") + 1] === "128" && L[L.indexOf("-b") + 1] === "128", `§2: FIM launch carries -ub 128 -b 128, got ${JSON.stringify(L)}`);
});

test("A7: the measured 16 GB rows gate on the 16 GB band (min 15000 MiB, max 21999 MiB)", () => {
  for (const r of [basaltRow(), gemmaRow(), qwen38Row()]) {
    assert.strictEqual(r.gates.minVramMB, 15000, `A7: ${r.id} 16 GB band min 15000`);
    assert.strictEqual(r.gates.maxVramMB, 21999, `A7: ${r.id} band max = next band's min - 1`);
  }
});

test("CATALOGUE: FIM_ROW is the measured Q4_K_M blob", () => {
  assert.strictEqual(FIM_ROW.sha256, "6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e", "§2: pinned FIM sha256");
  assert.strictEqual(FIM_ROW.sizeBytes, 986048512, "§2: 986,048,512 B");
  assert.ok(typeof FIM_ROW.registryBlobUrl === "string" && /^https:\/\//.test(FIM_ROW.registryBlobUrl), "§2: registry blob URL is https");
  assert.ok(FIM_ROW.registryBlobUrl.includes(FIM_ROW.sha256), "§2: the registry blob URL addresses the pinned digest");
});

test("CATALOGUE: Mac Ollama rows are darwin-arm64, UNMEASURED, carry an ollamaTag and no artifacts", () => {
  const mac = CATALOGUE.filter((r) => forPlat(r, "darwin-arm64"));
  assert.ok(mac.length >= 2, "§2: Mac Ollama rows per RAM band (more than one)");
  for (const r of mac) {
    assert.strictEqual(r.runtime, "ollama", `§2/goal: Macs keep Ollama (${r.id})`);
    assert.strictEqual(r.measured, undefined, `§2: Mac rows UNMEASURED (${r.id})`);
    assert.ok(typeof r.ollamaTag === "string" && r.ollamaTag.length > 0, `§2: ollama rows carry ollamaTag (${r.id})`);
    assert.deepStrictEqual(r.artifacts, [], `§2: artifacts empty for ollama rows (${r.id})`);
  }
});

test("CATALOGUE: every NVIDIA band (8/12/24/32 GB) gets at least one llama-server option on Linux", () => {
  const cards = [
    { name: "NVIDIA GeForce RTX 4060", computeCap: { major: 8, minor: 9 }, driverVersion: "580.95.05", vramMB: 8188 },
    { name: "NVIDIA GeForce RTX 4070", computeCap: { major: 8, minor: 9 }, driverVersion: "580.95.05", vramMB: 12282 },
    gpu4090,
    { name: "NVIDIA GeForce RTX 5090", computeCap: { major: 12, minor: 0 }, driverVersion: "580.95.05", vramMB: 32607 },
  ];
  for (const gpu of cards) {
    const rec = recommend(linux5080({ gpu }));
    for (const o of rec.options.filter((x) => x.row.runtime === "llama-server")) {
      assert.strictEqual(o.estimate, true, `A10: band rows off the 16 GB band are UNMEASURED (${o.row.id} on ${gpu.vramMB} MiB)`);
    }
    assert.ok(
      rec.options.some((o) => o.row.runtime === "llama-server"),
      `§2: the ${gpu.vramMB} MiB band has a llama-server row; got ${JSON.stringify(rec.options.map((o) => o.row.id))}`
    );
  }
  const rec24 = recommend(linux5080({ gpu: gpu4090 }));
  assert.ok(
    !rec24.options.some((o) => o.row.id === gemmaRow().id),
    "§2 maxVramMB: a 24 GB card is not offered the 16 GB pack"
  );
});

// ======================================================== §3 recommend.ts

// REVISED 2026-12-20 under S44 (docs/supersessions.md, ratified by the human):
// win32-x64 joined linux-x64 in MANAGED_AUTOMATION (7f55a9a).
test("recommend constants: J2_COST_THRESHOLD 0.15, J2_MIN_CTX 16384, MANAGED_AUTOMATION linux-x64 and win32-x64 (S44)", () => {
  assert.strictEqual(J2_COST_THRESHOLD, 0.15, "§3");
  assert.strictEqual(J2_MIN_CTX, 16384, "§3");
  const on = Object.keys(MANAGED_AUTOMATION).filter((k) => MANAGED_AUTOMATION[k] === true).sort();
  assert.deepStrictEqual(on, ["linux-x64", "win32-x64"], "§3/Invariant 6 as superseded by S44: managed automation true for linux-x64 and win32-x64, nothing else");
});

test("autocompleteCost: real rows (Basalt 18%, Gemma 24%, Qwen3.8 short ctx) do not fit", () => {
  const b = autocompleteCost(basaltRow());
  assert.strictEqual(b.fits, false, "§3(a): 542 vs 444 = 18% >= 15% -> not fits");
  assert.strictEqual(b.tokSWithout, 542, "§3: tokSWithout = measured");
  assert.strictEqual(b.tokSWith, 444, "§3: tokSWith = fim.tokS");
  assert.ok(Math.abs(b.costFraction - (542 - 444) / 542) < 1e-9, `§3: costFraction = 1 - with/without, got ${b.costFraction}`);
  assert.strictEqual(b.ctxWithout, 16384, "§3: ctxWithout");
  assert.strictEqual(b.ctxWith, 16384, "§3: ctxWith");

  const g = autocompleteCost(gemmaRow());
  assert.strictEqual(g.fits, false, "§3: 375 vs 286 = 24% -> not fits");
  assert.ok(Math.abs(g.costFraction - (375 - 286) / 375) < 1e-9, "§3: Gemma costFraction");

  const q = autocompleteCost(qwen38Row());
  assert.ok(q.costFraction < 0.15, "A9: Qwen3.8 cost (224 vs 223, <1%) is under threshold; its price is context");
  assert.strictEqual(q.fits, false, "§3: fim.ctx 8192 < J2_MIN_CTX -> not fits even when cheap");
  assert.strictEqual(q.ctxWith, 8192, "§3: ctxWith 8192");
});

test("autocompleteCost: synthetic boundaries (no FIM, <15%, exactly 15%, ctx exactly 16384, unknown tok/s)", () => {
  const noFim = synth("no-fim", { fim: undefined, ctx: 32768 });
  const n = autocompleteCost(noFim);
  assert.strictEqual(n.fits, false, "§3: no FIM variant -> not fits");
  assert.strictEqual(n.ctxWithout, 32768, "§3: ctxWithout = row.ctx");
  assert.strictEqual(n.ctxWith, undefined, "§3: no ctxWith without a FIM variant");

  const cheap = synth("cheap", { measured: { tokS: 1000, source: "x.md", date: "2026-12-19" }, ctx: 16384, fim: { tokS: 851, ctx: 16384, launch: ["-ngl", "999", "-c", "16384", "-np", "1"] } });
  assert.strictEqual(autocompleteCost(cheap).fits, true, "§3: 14.9% cost at ctx 16384 fits");

  const edge = synth("edge", { measured: { tokS: 200, source: "x.md", date: "2026-12-19" }, ctx: 16384, fim: { tokS: 170, ctx: 16384, launch: ["-ngl", "999", "-c", "16384", "-np", "1"] } });
  assert.strictEqual(autocompleteCost(edge).fits, false, "§3: cost exactly 15% is not < J2_COST_THRESHOLD");

  const shortCtx = synth("short", { measured: { tokS: 1000, source: "x.md", date: "2026-12-19" }, ctx: 16384, fim: { tokS: 990, ctx: 16383, launch: ["-ngl", "999", "-c", "16383", "-np", "1"] } });
  assert.strictEqual(autocompleteCost(shortCtx).fits, false, "§3: fim.ctx 16383 < J2_MIN_CTX");

  const unknownLong = synth("unk-long", { measured: undefined, ctx: 16384, fim: { tokS: undefined, ctx: 16384, launch: ["-ngl", "999", "-c", "16384", "-np", "1"] } });
  const ul = autocompleteCost(unknownLong);
  assert.strictEqual(ul.fits, true, "§3: FIM variant with unknown tok/s and ctx >= 16384 fits");
  assert.strictEqual(ul.costFraction, undefined, "§3: no cost without both tok/s");

  const unknownShort = synth("unk-short", { measured: undefined, ctx: 16384, fim: { tokS: undefined, ctx: 8192, launch: ["-ngl", "999", "-c", "8192", "-np", "1"] } });
  assert.strictEqual(autocompleteCost(unknownShort).fits, false, "§3: unknown tok/s with ctx < 16384 does not fit");
});

test("recommend (a, G1/G2): Linux x64 RTX 5080 CC 12.0 -> Qwen3.8 leads with j2 (ctx 16384 vs 8192), then Gemma's pair, then Basalt's awaiting pair", () => {
  const m = linux5080();
  const rec = recommend(m);
  const B = basaltRow();
  const G = gemmaRow();
  const Q = qwen38Row();
  assert.strictEqual(rec.summary, machineSummary(m), "§3: summary = machineSummary");
  assert.strictEqual(rec.remote, undefined, "§3: no remote line when local");
  assert.strictEqual(rec.options.length, 6, `G1/G2(a): Qwen3.8, Gemma, Basalt each produce a pair; got ${JSON.stringify(rec.options.map((o) => o.row.id))}`);

  const [o0, o1] = rec.options;
  assert.strictEqual(o0.row.id, Q.id, "G1/G2(a): Qwen3.8 leads (smartest not awaiting a live check)");
  assert.strictEqual(o1.row.id, Q.id, "§3: the pair is two options of the same row");
  assert.strictEqual(o0.autocomplete, false, "§3: without first");
  assert.strictEqual(o1.autocomplete, true, "§3: then with");
  assert.strictEqual(o0.tokS, Q.measured.tokS, "§3: option tok/s is THIS option's (without FIM)");
  assert.strictEqual(o1.tokS, Q.fim.tokS, "§3: option tok/s is THIS option's (with FIM)");
  assert.strictEqual(o0.ctx, 16384, "§3/G: Qwen3.8 without FIM ctx 16384");
  assert.strictEqual(o1.ctx, 8192, "§3/G: Qwen3.8 with FIM ctx 8192 (< J2_MIN_CTX: the price is context)");
  assert.strictEqual(o0.estimate, false, "§3: measured row is not an estimate");
  assert.ok(o0.label.includes(String(Q.measured.tokS)) && /no autocomplete/i.test(o0.label), `§3 label names ${Q.measured.tokS} tok/s and no autocomplete, got ${o0.label}`);
  assert.ok(o1.label.includes(String(Q.fim.tokS)) && /autocomplete/i.test(o1.label) && !/no autocomplete/i.test(o1.label), `§3 label of the with option names ${Q.fim.tokS} and autocomplete, got ${o1.label}`);
  for (const o of [o0, o1]) assert.ok(!/not yet verified/i.test(o.label), "A1: only awaiting rows carry the not-yet-verified label");

  assert.ok(rec.j2, "G(a): j2 present on the leading (Qwen3.8) pair");
  assert.deepStrictEqual(rec.j2.without, o0, "§3: j2.without is the leading without option");
  assert.deepStrictEqual(rec.j2.with, o1, "§3: j2.with is the leading with option");

  assert.strictEqual(rec.options[2].row.id, G.id, "G1(a): Gemma next");
  assert.strictEqual(rec.options[3].row.id, G.id, "§3: Gemma pair adjacent");
  assert.strictEqual(rec.options[2].autocomplete, false, "§3: Gemma without first");
  assert.strictEqual(rec.options[2].tokS, 375, "§3: Gemma without 375");
  assert.strictEqual(rec.options[2].ctx, 16384, "§3: Gemma without ctx 16384");
  assert.strictEqual(rec.options[3].autocomplete, true, "§3: Gemma with second");
  assert.strictEqual(rec.options[3].tokS, 286, "§3: Gemma with 286");
  assert.strictEqual(rec.options[3].ctx, 16384, "§3: Gemma with ctx 16384");
  assert.ok(/375/.test(rec.options[2].label) && /no autocomplete/i.test(rec.options[2].label), `§3 label: "Gemma 4 26B + MTP — 375 tok/s, no autocomplete", got ${rec.options[2].label}`);

  assert.strictEqual(rec.options[4].row.id, B.id, "G2(a): Basalt offered after the rows not awaiting a live check");
  assert.strictEqual(rec.options[5].row.id, B.id, "A1(a): Basalt pair adjacent");
  assert.strictEqual(rec.options[4].autocomplete, false, "A1(a): Basalt without 542 first");
  assert.strictEqual(rec.options[4].tokS, 542, "A1(a): Basalt without 542");
  assert.strictEqual(rec.options[5].autocomplete, true, "A1(a): Basalt with 444 second");
  assert.strictEqual(rec.options[5].tokS, 444, "A1(a): Basalt with 444");
  for (const o of rec.options.slice(4, 6)) {
    assert.ok(o.label.includes("(not yet verified on this machine type)"), `A1: awaiting option label, got ${o.label}`);
  }

  for (const o of rec.options) {
    if (isManaged(o.row)) assert.strictEqual(o.setUp, "automatic", `§3: linux-x64 local managed row is automatic (${o.row.id})`);
  }
});

test("A1/G2: the Basalt row is awaitingLiveCheck; ordering is not-awaiting -> awaiting, rank within each, catalogue order on a tie; measured and tok/s never sort", () => {
  assert.strictEqual(basaltRow().awaitingLiveCheck, true, "A1: Basalt rows set awaitingLiveCheck until M3");
  assert.ok(!gemmaRow().awaitingLiveCheck, "A1: Gemma is not awaiting");
  assert.ok(!qwen38Row().awaitingLiveCheck, "A1: Qwen3.8 is not awaiting");
  const ms = { source: "s.md", date: "2026-12-19" };
  const rows = [
    synth("unmeasured-r1", { measured: undefined, fim: undefined, rank: 1 }),
    synth("awaiting-r2", { measured: { tokS: 900, ...ms }, fim: undefined, rank: 2, awaitingLiveCheck: true }),
    synth("measured-r9", { measured: { tokS: 100, ...ms }, fim: undefined, rank: 9 }),
    synth("awaiting-r1", { measured: { tokS: 800, ...ms }, fim: undefined, rank: 1, awaitingLiveCheck: true }),
    synth("awaiting-unmeasured-r0", { measured: undefined, fim: undefined, rank: 0, awaitingLiveCheck: true }),
    synth("measured-r3", { measured: { tokS: 50, ...ms }, fim: undefined, rank: 3 }),
    synth("tie-r5-slow-first", { measured: { tokS: 10, ...ms }, fim: undefined, rank: 5 }),
    synth("tie-r5-fast-second", { measured: { tokS: 5000, ...ms }, fim: undefined, rank: 5 }),
  ];
  const rec = recommend(linux5080({ gpu: gpu4090 }), rows);
  assert.deepStrictEqual(
    rec.options.map((o) => o.row.id),
    ["unmeasured-r1", "measured-r3", "tie-r5-slow-first", "tie-r5-fast-second", "measured-r9", "awaiting-unmeasured-r0", "awaiting-r1", "awaiting-r2"],
    "G2: not awaiting first, then awaiting; rank ascending within each; catalogue order breaks a tie; never by measured, never by tok/s"
  );
  for (const o of rec.options) {
    assert.strictEqual(
      o.label.includes("(not yet verified on this machine type)"),
      o.row.awaitingLiveCheck === true,
      `A1: the not-yet-verified label iff awaiting (${o.row.id}: ${o.label})`
    );
    assert.strictEqual(o.estimate, o.row.measured === undefined, `G2: an unmeasured option still says estimate (${o.row.id})`);
  }
});

test("G2: on every catalogue machine, awaiting options follow the rest; rank ascending within each group; estimate iff UNMEASURED", () => {
  const gpu5090 = { name: "NVIDIA GeForce RTX 5090", computeCap: { major: 12, minor: 0 }, driverVersion: "580.95.05", vramMB: 32607 };
  for (const m of [linux5080(), linux5080({ gpu: clone(RTX4080) }), linux5080({ gpu: gpu4090 }), linux5080({ gpu: gpu5090 }), win5080(), mac48()]) {
    const rec = recommend(m);
    const where = `${m.platform} ${m.gpu ? m.gpu.name : "no GPU"}`;
    for (const o of rec.options) assert.strictEqual(o.estimate, o.row.measured === undefined, `§3: estimate iff row UNMEASURED (${o.row.id}, ${where})`);
    const key = (o) => [o.row.awaitingLiveCheck ? 1 : 0, o.row.rank];
    for (let i = 1; i < rec.options.length; i++) {
      const [ga, ra] = key(rec.options[i - 1]);
      const [gb, rb] = key(rec.options[i]);
      assert.ok(ga < gb || (ga === gb && ra <= rb), `G2 (${where}): ${rec.options[i - 1].row.id} must not precede ${rec.options[i].row.id}; got ${JSON.stringify(rec.options.map((o) => o.row.id))}`);
    }
  }
});

test("recommend: other-platform rows never appear in excluded (linux and mac)", () => {
  const lin = recommend(linux5080());
  for (const e of lin.excluded) {
    const row = CATALOGUE.find((r) => r.id === e.rowId);
    assert.ok(row && forPlat(row, "linux-x64"), `§3: only rows for this platform/arch appear in excluded, got ${e.rowId}`);
  }
  const mac = recommend(mac48());
  for (const e of mac.excluded) {
    const row = CATALOGUE.find((r) => r.id === e.rowId);
    assert.ok(row && forPlat(row, "darwin-arm64"), `§3: Mac excluded lists only darwin-arm64 rows, got ${e.rowId}`);
  }
});

test("recommend (b): CC 8.9 (RTX 4080) -> Basalt excluded on compute capability, Qwen3.8 leads with j2, Gemma next", () => {
  const rec = recommend(linux5080({ gpu: clone(RTX4080) }));
  const B = basaltRow();
  const G = gemmaRow();
  const Q = qwen38Row();
  assert.ok(!rec.options.some((o) => o.row.id === B.id), "§3(b): Basalt not offered on CC 8.9");
  const ex = exclusionFor(rec, B.id);
  assert.strictEqual(ex.length, 1, "§3: one Exclusion per excluded row");
  assertOneSentence(ex[0].reason, "§3(b) Basalt exclusion");
  assert.ok(/compute|RTX 50|Blackwell/i.test(ex[0].reason), `§3(b): reason names the compute-capability gate, got ${ex[0].reason}`);
  assert.ok(/8\.9/.test(ex[0].reason), `§3: reason names the machine's value 8.9, got ${ex[0].reason}`);
  assert.strictEqual(rec.options[0].row.id, Q.id, "G(b): Qwen3.8 leads on an RTX 4080");
  assert.ok(rec.j2, "G(b): Qwen3.8 leads with j2");
  assert.strictEqual(rec.j2.without.row.id, Q.id, "G(b): j2 is Qwen3.8's pair");
  assert.strictEqual(rec.j2.without.tokS, Q.measured.tokS, `G(b): j2.without ${Q.measured.tokS}`);
  assert.strictEqual(rec.j2.without.ctx, 16384, "G(b): j2.without ctx 16384");
  assert.strictEqual(rec.j2.with.tokS, Q.fim.tokS, `G(b): j2.with ${Q.fim.tokS}`);
  assert.strictEqual(rec.j2.with.ctx, 8192, "G(b): j2.with ctx 8192");
  const firstOther = rec.options.find((o) => o.row.id !== Q.id);
  assert.ok(firstOther && firstOther.row.id === G.id, `G(b): Gemma next, got ${firstOther && firstOther.row.id}`);
});

test("G2 (RTX 4090, CC 8.9, 24 GB): qwen38-27b-q4kxl-dflash2-24gb leads, ahead of every other row offered, measured or not", () => {
  const rec = recommend(linux5080({ gpu: gpu4090 }));
  const ids = rec.options.map((o) => o.row.id);
  assert.strictEqual(ids[0], "qwen38-27b-q4kxl-dflash2-24gb", `G2: the smarter 24 GB quant leads on a 4090, got ${JSON.stringify(ids)}`);
  assert.strictEqual(rec.options[0].estimate, true, "G2: it still says estimate (UNMEASURED)");
  const lead = rec.options[0].row;
  for (const o of rec.options.filter((x) => x.row.id !== lead.id)) {
    assert.ok(o.row.rank > lead.rank || o.row.awaitingLiveCheck, `G1: ${o.row.id} offered on a 4090 must rank below the Qwen3.8 Q4 row`);
  }
  assert.ok(ids.includes("gemma4-26b-mtp-24gb"), `G: Gemma 26B (24 GB) is still offered on a 4090, got ${JSON.stringify(ids)}`);
  assert.ok(ids.indexOf("gemma4-26b-mtp-24gb") > ids.lastIndexOf(lead.id), "G1: Gemma 26B follows Qwen3.8 on a 4090");
  // Measured 16 GB rows, if the 4090 is ever offered them, sort after the smarter 24 GB quant.
  const measuredIdx = rec.options.findIndex((o) => o.row.measured !== undefined);
  if (measuredIdx >= 0) assert.ok(measuredIdx > ids.lastIndexOf(lead.id), "G2: a measured row does not lead the smarter unmeasured row it shares a card with");
  assert.ok(!ids.some((id) => CATALOGUE.find((r) => r.id === id).runtime === "basalt"), "§3: no Basalt row on CC 8.9");
});

test("G1/G2 (RTX 5090, CC 12.0, 32 GB): Qwen3.8 Q6 leads the rows not awaiting a live check; awaiting Basalt rows follow, NVFP4 before STQ-3", () => {
  const gpu5090 = { name: "NVIDIA GeForce RTX 5090", computeCap: { major: 12, minor: 0 }, driverVersion: "580.95.05", vramMB: 32607 };
  const rec = recommend(linux5080({ gpu: gpu5090 }));
  const ids = rec.options.map((o) => o.row.id);
  const notAwaiting = rec.options.filter((o) => !o.row.awaitingLiveCheck);
  const awaiting = rec.options.filter((o) => o.row.awaitingLiveCheck);
  assert.ok(notAwaiting.length > 0, `fixture: a 5090 gets rows not awaiting a live check, got ${JSON.stringify(ids)}`);
  assert.strictEqual(notAwaiting[0].row.id, "qwen38-27b-q6k-dflash2-32gb", `G1: Qwen3.8 Q6 leads on a 5090, got ${JSON.stringify(ids)}`);
  assert.strictEqual(rec.options[0].row.id, "qwen38-27b-q6k-dflash2-32gb", "G2: the leading option overall is not awaiting a live check");
  assert.ok(awaiting.length > 0, `G: the awaiting Basalt rows are still offered on a 5090, got ${JSON.stringify(ids)}`);
  const firstAwaiting = rec.options.findIndex((o) => o.row.awaitingLiveCheck);
  assert.ok(rec.options.slice(firstAwaiting).every((o) => o.row.awaitingLiveCheck), "G2: every awaiting option follows every not-awaiting one");
  for (const o of awaiting) assert.strictEqual(o.row.runtime, "basalt", `A1: the awaiting rows are Basalt (${o.row.id})`);
  assert.ok(ids.includes("basalt-qwen4-35b-nvfp4-32gb"), "G1: the NVFP4 Basalt pack is offered on a 32 GB Blackwell");
  const iN = ids.indexOf("basalt-qwen4-35b-nvfp4-32gb");
  const iS = ids.indexOf("basalt-qwen4-35b-16gb");
  if (iS >= 0) assert.ok(iN < iS, "G1: NVFP4 (rank 1) before STQ-3 (rank 3)");
  const rankOf = (id) => CATALOGUE.find((r) => r.id === id).rank;
  assert.ok(rankOf("basalt-qwen4-35b-nvfp4-32gb") < rankOf("basalt-qwen4-35b-16gb"), "G1: NVFP4 ranks above STQ-3");
});

test("G1: the authored NVIDIA and Mac rank orders", () => {
  const rankOf = (id) => {
    const r = CATALOGUE.find((x) => x.id === id);
    assert.ok(r, `G1: catalogue carries ${id}`);
    return r.rank;
  };
  const nvidia = [
    "basalt-qwen4-35b-nvfp4-32gb",
    "qwen38-27b-q6k-dflash2-32gb",
    "basalt-qwen4-35b-16gb",
    "qwen38-27b-q4kxl-dflash2-24gb",
    "qwen38-27b-dflash2-16gb",
    "gemma4-26b-mtp-24gb",
    "gemma4-26b-mtp-16gb",
    "gemma4-12b-mtp-12gb",
    "gemma4-12b-mtp-8gb",
  ];
  for (let i = 1; i < nvidia.length; i++) {
    assert.ok(rankOf(nvidia[i - 1]) < rankOf(nvidia[i]), `G1: ${nvidia[i - 1]} ranks above ${nvidia[i]}`);
  }
  const mac = CATALOGUE.filter((r) => forPlat(r, "darwin-arm64")).sort((a, b) => a.rank - b.rank).map((r) => r.name);
  const fam = (n) => (/^Qwen4/.test(n) ? 0 : /^Qwen3\.8/.test(n) ? 1 : /^Gemma 4 26B/.test(n) ? 2 : /^Gemma 4 12B/.test(n) ? 3 : 9);
  assert.deepStrictEqual(mac.map(fam), mac.map(fam).slice().sort((a, b) => a - b), `G1: Mac order Qwen4, Qwen3.8, Gemma 26B, Gemma 12B; got ${JSON.stringify(mac)}`);
});

test("G3: no catalogue row's why opens with 'Fastest'; every Gemma 4 26B row's why says 'less accurate'", () => {
  for (const r of CATALOGUE) {
    assert.ok(!/^\s*fastest\b/i.test(r.why), `G3: ${r.id}'s why opens with "Fastest": ${r.why}`);
  }
  const gemma26 = CATALOGUE.filter((r) => /Gemma 4 26B/.test(r.name));
  assert.ok(gemma26.length >= 2, "fixture: Gemma 4 26B rows exist");
  const missing = gemma26.filter((r) => !/less accurate/i.test(r.why)).map((r) => `${r.id}: ${r.why}`);
  assert.deepStrictEqual(missing, [], "G3: a faster, less accurate row says so");
});

test("G3: a why that mentions speed states benchmark or compile-test standing before it", () => {
  const speed = /tok\/s|\bfast(er|est)?\b|\bspeed\b/i;
  const standing = /benchmark|LiveCodeBench|compile test|of 23\b/i;
  const bad = [];
  for (const r of CATALOGUE) {
    // G3 mandates the words "faster, less accurate"; that phrase is the
    // admission, not a speed claim.
    const why = r.why.replace(/faster,\s*less accurate/i, "");
    const sp = why.search(speed);
    if (sp < 0) continue;
    const st = why.search(standing);
    if (st < 0 || st > sp) bad.push(`${r.id}: ${r.why}`);
  }
  assert.deepStrictEqual(bad, [], "G3: standing on published coding benchmarks or our compile test comes before speed");
});

test("G1 invariant: same family, same runtime -> more weight bits ranks strictly higher (lower rank)", () => {
  const family = (r) => {
    const m = /^(Qwen\d+(?:\.\d+)?|Gemma \d+) (\d+B)/.exec(r.name);
    return m ? `${m[1]} ${m[2]}|${r.runtime}` : undefined;
  };
  const weightBytes = (r) => {
    if (r.artifacts.length === 0) return r.downloadBytes;
    return Math.max(...r.artifacts.filter((a) => !a.platform).map((a) => a.sizeBytes));
  };
  let pairs = 0;
  for (const a of CATALOGUE) {
    for (const b of CATALOGUE) {
      if (a === b || family(a) === undefined || family(a) !== family(b)) continue;
      if (weightBytes(a) > weightBytes(b)) {
        pairs++;
        assert.ok(a.rank < b.rank, `G1: ${a.id} (${weightBytes(a)} B weights) must rank above ${b.id} (${weightBytes(b)} B)`);
      }
    }
  }
  assert.ok(pairs >= 4, `fixture: at least four same-family pairs differ in bits (Qwen4 Basalt, Qwen3.8 x3, Gemma 12B), got ${pairs}`);
});

// REVISED 2026-12-20 under S44: Windows managed rows are automatic, as on Linux.
test("recommend (c): Windows x64 RTX 5080 -> Basalt and Gemma offered, set up automatically (S44)", () => {
  const rec = recommend(win5080());
  const B = basaltRow();
  const G = gemmaRow();
  const b = rec.options.filter((o) => o.row.id === B.id);
  const g = rec.options.filter((o) => o.row.id === G.id);
  assert.ok(b.length > 0, "§3(c): Basalt offered on Windows (no glibc gate off Linux)");
  assert.ok(g.length > 0, "§3(c): Gemma offered on Windows");
  for (const o of rec.options) {
    if (isManaged(o.row)) assert.strictEqual(o.setUp, "automatic", `§3(c)/Invariant 6 as superseded by S44: win32-x64 managed rows are automatic (${o.row.id})`);
  }
});

test("recommend (d): Linux RTX 5080 with 16 GB RAM -> Gemma excluded on RAM", () => {
  const rec = recommend(linux5080({ ramMB: 16 * 1024 }));
  const G = gemmaRow();
  assert.ok(!rec.options.some((o) => o.row.id === G.id), "§3(d): Gemma not offered with 16 GB RAM (minRamGB 24)");
  const ex = exclusionFor(rec, G.id);
  assert.strictEqual(ex.length, 1, "§3: one Exclusion for Gemma");
  assertOneSentence(ex[0].reason, "§3(d) Gemma exclusion");
  assert.ok(/RAM|memory/i.test(ex[0].reason), `§3(d): reason names the RAM gate, got ${ex[0].reason}`);
  assert.ok(/\b16\b/.test(ex[0].reason), `§3: reason names the machine's value (16 GB), got ${ex[0].reason}`);
});

test("recommend (e): glibc 2.35 -> Basalt and every llama-server row excluded; Basalt and 16 GB rows on glibc", () => {
  const rec = recommend(linux5080({ glibc: "2.35" }));
  assert.ok(!rec.options.some((o) => isManaged(o.row)), "§3(e): llama-server and Basalt rows gate on glibc 2.38");
  for (const row of [basaltRow(), gemmaRow(), qwen38Row()]) {
    const ex = exclusionFor(rec, row.id);
    assert.strictEqual(ex.length, 1, `§3(e): ${row.id} excluded once`);
    assertOneSentence(ex[0].reason, `§3(e) ${row.id} exclusion`);
    assert.ok(/glibc/i.test(ex[0].reason), `§3(e): ${row.id} excluded on glibc, got ${ex[0].reason}`);
    assert.ok(/2\.35/.test(ex[0].reason), `§3: reason names the machine's glibc 2.35, got ${ex[0].reason}`);
  }
});

test("recommend (f): Linux with no GPU -> no NVIDIA options, linux rows excluded with reasons, no darwin rows in excluded", () => {
  const rec = recommend(linux5080({ gpu: undefined, gpuFailure: "spawn-failed" }));
  assert.ok(!rec.options.some((o) => isManaged(o.row) || o.row.gates.minVramMB !== undefined), "§3(f): no NVIDIA rows without a GPU");
  assert.strictEqual(rec.j2, undefined, "§3(f): no pair without a leading managed row");
  const linuxNvidia = CATALOGUE.filter((r) => forPlat(r, "linux-x64") && isManaged(r));
  for (const r of linuxNvidia) {
    const ex = exclusionFor(rec, r.id);
    assert.strictEqual(ex.length, 1, `§3(f): ${r.id} carries exactly one exclusion reason`);
    assertOneSentence(ex[0].reason, `§3(f) ${r.id}`);
  }
  for (const e of rec.excluded) {
    const row = CATALOGUE.find((r) => r.id === e.rowId);
    assert.ok(row && !forPlat(row, "darwin-arm64"), `§3(f): excluded lists none of the darwin rows, got ${e.rowId}`);
  }
});

test("recommend (g): darwin-arm64 48 GB -> Mac Ollama rows only, all estimates, automatic", () => {
  const rec = recommend(mac48());
  assert.ok(rec.options.length > 0, "§3(g): a 48 GB Mac gets options");
  for (const o of rec.options) {
    assert.strictEqual(o.row.runtime, "ollama", `§3(g): Mac options are Ollama rows (${o.row.id})`);
    assert.ok(forPlat(o.row, "darwin-arm64"), `§3(g): Mac options are darwin-arm64 rows (${o.row.id})`);
    assert.strictEqual(o.estimate, true, `§3(g): Mac rows are UNMEASURED -> estimate (${o.row.id})`);
    assert.strictEqual(o.tokS, undefined, `§3: tokS is MEASURED tok/s; none for an estimate (${o.row.id})`);
    assert.strictEqual(o.setUp, "automatic", `§3: Ollama rows are automatic (${o.row.id})`);
  }
});

test("recommend: remoteName set -> every managed option is steps and a remote line is present", () => {
  const rec = recommend(linux5080({ remoteName: "ssh-remote" }));
  assert.ok(rec.options.some((o) => isManaged(o.row)), "fixture: managed options exist on the remote 5080");
  for (const o of rec.options) {
    if (isManaged(o.row)) assert.strictEqual(o.setUp, "steps", `§3: remoteName forces steps (${o.row.id})`);
  }
  assert.ok(typeof rec.remote === "string" && rec.remote.trim().length > 0 && !/\n/.test(rec.remote), "§3: a remote line when machine.remoteName is set");
});

test("recommend (synthetic): a 24 GB row whose FIM costs <15% at ctx 16384 yields ONE autocomplete option and no j2", () => {
  const row = synth("fits-24", {
    measured: { tokS: 300, source: "synthetic.md", date: "2026-12-19" },
    ctx: 16384,
    fim: { tokS: 280, ctx: 16384, launch: ["-ngl", "999", "-c", "16384", "-np", "1"] },
    rank: 1,
  });
  const rec = recommend(linux5080({ gpu: gpu4090 }), [row]);
  assert.strictEqual(rec.options.length, 1, "§3: fits -> one option");
  assert.strictEqual(rec.options[0].autocomplete, true, "§3: fits -> autocomplete on");
  assert.strictEqual(rec.options[0].tokS, 280, "§3: the option's tok/s is the with-FIM number");
  assert.strictEqual(rec.j2, undefined, "§3/J2: the choice is only asked when it is real");
});

test("recommend (synthetic): j2 only for the leading row; no-FIM row is one option, autocomplete off; no sort by autocomplete", () => {
  const lead = synth("lead-nofim", { measured: { tokS: 400, source: "s.md", date: "2026-12-19" }, fim: undefined, rank: 1 });
  const second = synth("second-pair", {
    measured: { tokS: 300, source: "s.md", date: "2026-12-19" },
    fim: { tokS: 200, ctx: 16384, launch: ["-ngl", "999", "-c", "16384", "-np", "1"] },
    rank: 2,
  });
  const rec = recommend(linux5080({ gpu: gpu4090 }), [second, lead]);
  assert.deepStrictEqual(
    rec.options.map((o) => [o.row.id, o.autocomplete]),
    [
      ["lead-nofim", false],
      ["second-pair", false],
      ["second-pair", true],
    ],
    "§3: rank order; no-FIM -> one option off; pair without then with"
  );
  assert.strictEqual(rec.j2, undefined, "§3: j2 is set iff the LEADING row produced the pair");

  const fitsLead = synth("fits-lead", {
    measured: { tokS: 300, source: "s.md", date: "2026-12-19" },
    fim: { tokS: 290, ctx: 16384, launch: ["-ngl", "999", "-c", "16384", "-np", "1"] },
    rank: 2,
  });
  const noFimFirst = synth("nofim-rank1", { measured: { tokS: 250, source: "s.md", date: "2026-12-19" }, fim: undefined, rank: 1 });
  const rec2 = recommend(linux5080({ gpu: gpu4090 }), [fitsLead, noFimFirst]);
  assert.strictEqual(rec2.options[0].row.id, "nofim-rank1", "§3: never a sort by autocomplete; rank decides");
});

test("recommend (synthetic, G2): rank decides between a measured and an unmeasured row; tok/s never sorts", () => {
  const unmeasured = synth("unmeasured-rank1", { measured: undefined, fim: undefined, rank: 1 });
  const measured = synth("measured-rank9", { measured: { tokS: 9999, source: "s.md", date: "2026-12-19" }, fim: undefined, rank: 9 });
  const rec = recommend(linux5080({ gpu: gpu4090 }), [measured, unmeasured]);
  assert.deepStrictEqual(rec.options.map((o) => o.row.id), ["unmeasured-rank1", "measured-rank9"], "G2: rank ascending; measured no longer sorts; tok/s never");
  assert.strictEqual(rec.options[0].estimate, true, "G2: the unmeasured option still says estimate");
  assert.strictEqual(rec.options[0].tokS, undefined, "A8: tokS undefined for an estimate");
  assert.strictEqual(rec.options[1].estimate, false, "§3: the measured option is not an estimate");

  const fastLow = synth("fast-rank4", { measured: { tokS: 900, source: "s.md", date: "2026-12-19" }, fim: undefined, rank: 4 });
  const slowHigh = synth("slow-rank2", { measured: { tokS: 90, source: "s.md", date: "2026-12-19" }, fim: undefined, rank: 2 });
  const rec2 = recommend(linux5080({ gpu: gpu4090 }), [fastLow, slowHigh]);
  assert.deepStrictEqual(rec2.options.map((o) => o.row.id), ["slow-rank2", "fast-rank4"], "G1/G2: the smarter (lower-rank) row leads a faster one");
});

test("recommend (synthetic): an excluded row's reason names the VRAM gate and the machine's value", () => {
  const big = synth("needs-24", { measured: { tokS: 100, source: "s.md", date: "2026-12-19" }, fim: undefined, gates: { platforms: ["linux-x64"], minVramMB: 22000, minDiskGB: 1 } });
  const rec = recommend(linux5080(), [big]);
  assert.deepStrictEqual(rec.options, [], "§3: VRAM gate filters the row");
  const ex = exclusionFor(rec, "needs-24");
  assert.strictEqual(ex.length, 1, "§3: one exclusion");
  assertOneSentence(ex[0].reason, "§3 VRAM exclusion");
  assert.ok(/VRAM|GPU memory|GB/i.test(ex[0].reason), `§3: reason names the VRAM gate, got ${ex[0].reason}`);
  assert.ok(/16|15\.9/.test(ex[0].reason), `§3: reason names this machine's ~16 GB, got ${ex[0].reason}`);
});

test("A5: two failing gates -> exactly one Exclusion naming the first in gate order", () => {
  // Basalt on an RTX 4080 with glibc 2.35 and driver 575: compute cap comes first.
  const m = linux5080({ gpu: { ...clone(RTX4080), driverVersion: "575.64.03" }, glibc: "2.35" });
  const rec = recommend(m);
  const B = basaltRow();
  const ex = exclusionFor(rec, B.id);
  assert.strictEqual(ex.length, 1, "A5: exactly one Exclusion per excluded row");
  assert.ok(/8\.9/.test(ex[0].reason) && /compute|RTX 50|Blackwell/i.test(ex[0].reason), `A5: compute cap precedes driver and glibc, got ${ex[0].reason}`);
  assert.ok(!/glibc/i.test(ex[0].reason) && !/575/.test(ex[0].reason), `A5: only the first failing gate is named, got ${ex[0].reason}`);

  // Driver before glibc on a CC 12.0 card.
  const rec2 = recommend(linux5080({ gpu: { ...clone(RTX5080), driverVersion: "575.64.03" }, glibc: "2.35" }));
  const ex2 = exclusionFor(rec2, B.id);
  assert.strictEqual(ex2.length, 1, "A5: one Exclusion");
  assert.ok(/driver/i.test(ex2[0].reason) && /575/.test(ex2[0].reason), `A5: driver floor precedes glibc, got ${ex2[0].reason}`);
  assert.ok(!/glibc/i.test(ex2[0].reason), `A5: glibc not named once driver failed, got ${ex2[0].reason}`);

  // glibc before VRAM, VRAM before RAM, RAM before disk (synthetic row).
  const row = synth("three-gates", {
    measured: { tokS: 100, source: "s.md", date: "2026-12-19" },
    fim: undefined,
    gates: { platforms: ["linux-x64"], minGlibc: "2.38", minVramMB: 22000, minRamGB: 128, minDiskGB: 10000 },
  });
  const order = [
    [linux5080({ glibc: "2.35", ramMB: 16 * 1024, freeDiskMB: 1024 }), /glibc/i, "glibc before VRAM, RAM, disk"],
    [linux5080({ ramMB: 16 * 1024, freeDiskMB: 1024 }), /VRAM|GPU memory/i, "VRAM before RAM and disk"],
    [linux5080({ gpu: clone(gpu4090), ramMB: 16 * 1024, freeDiskMB: 1024 }), /RAM|memory/i, "RAM before disk"],
    [linux5080({ gpu: clone(gpu4090), ramMB: 256 * 1024, freeDiskMB: 1024 }), /disk|space/i, "disk last"],
  ];
  for (const [machine, re, what] of order) {
    const r = recommend(machine, [row]);
    const e = exclusionFor(r, "three-gates");
    assert.strictEqual(e.length, 1, `A5 (${what}): exactly one Exclusion`);
    assertOneSentence(e[0].reason, `A5 ${what}`);
    assert.ok(re.test(e[0].reason), `A5: ${what}; got ${e[0].reason}`);
  }
  const vr = exclusionFor(recommend(order[1][0], [row]), "three-gates")[0].reason;
  assert.ok(!/disk/i.test(vr) && !/\bRAM\b/.test(vr), `A5: the VRAM reason names no later gate, got ${vr}`);
});

// ======================================================== §4 setupGuide.ts

const STORE = "/home/dev/.local/share/column80/store";
const PORT = 18431;

function guideFor(rec, rowId, autocomplete, machine) {
  const option = rec.options.find((o) => o.row.id === rowId && o.autocomplete === autocomplete);
  assert.ok(option, `fixture: option ${rowId} autocomplete=${autocomplete} exists`);
  return { option, md: renderGuide({ option, machine, storeDir: STORE, port: PORT }) };
}

function assertCommonManagedGuide(md, option, machine, hashCmd, label) {
  assert.strictEqual(typeof md, "string", `${label}: markdown string`);
  assert.ok(md.includes(option.row.name), `§4 ${label}: title names the option`);
  assert.ok(md.includes(machineSummary(machine)), `§4 ${label}: title names the machine summary`);
  const key = `${machine.platform}-${machine.arch}`;
  const mine = option.row.artifacts.filter((a) => a.platform === undefined || a.platform === key);
  const others = option.row.artifacts.filter((a) => a.platform !== undefined && a.platform !== key);
  assert.ok(mine.length > 0, `A2 ${label}: the row has artifacts for ${key}`);
  for (const a of mine) {
    assert.ok(md.includes(a.url), `§4/A2 ${label}: download URL ${a.url} with pinned commit`);
    assert.ok(md.includes(a.sha256), `§4/A2 ${label}: expected hash ${a.sha256}`);
  }
  for (const a of others) {
    assert.ok(!md.includes(a.url), `A2 ${label}: lists only ${key} artifacts; found ${a.platform} ${a.url}`);
    if (!mine.some((x) => x.sha256 === a.sha256)) assert.ok(!md.includes(a.sha256), `A2 ${label}: no ${a.platform} artifact hash`);
  }
  assert.ok(md.includes(hashCmd), `§4 ${label}: platform hash command ${hashCmd}`);
  const launch = option.autocomplete ? option.row.fim.launch : option.row.launch;
  for (const arg of launch) assert.ok(md.includes(arg), `§4 ${label}: launch carries every arg of the chosen variant; missing ${arg}`);
  assert.ok(md.includes("127.0.0.1"), `§4/Invariant 4 ${label}: bound to 127.0.0.1`);
  assert.ok(md.includes(String(PORT)), `§4 ${label}: the given port appears`);
  assert.ok(md.includes(STORE), `§4/goal ${label}: guide uses this machine's store path`);
  assert.ok(md.includes("Set Up Models"), `§4 ${label}: Connect via Column 80: Set Up Models`);
  assert.ok(md.includes("Connect to a server I started"), `§4 ${label}: Connect to a server I started`);
  assert.ok(/measured on an RTX 5080/i.test(md), `§4 ${label}: measured tok/s labelled "measured on an RTX 5080"`);
  assert.ok(md.includes(String(option.tokS)), `§4 ${label}: What you get shows tok/s ${option.tokS}`);

  const allowed = new Set(option.row.hosts);
  for (const u of urlsIn(md)) {
    assert.ok(allowed.has(hostOf(u)), `§4/A3: never a host the row does not list; ${u} not in ${JSON.stringify([...allowed])}`);
  }
}

test("renderGuide (Linux, Gemma without and with FIM): pinned artifacts, sha256sum, variant args, loopback, connect step, no Sysmem", () => {
  const m = linux5080();
  const rec = recommend(m);
  const G = gemmaRow();
  const off = guideFor(rec, G.id, false, m);
  const on = guideFor(rec, G.id, true, m);
  assertCommonManagedGuide(off.md, off.option, m, "sha256sum", "Linux without FIM");
  assertCommonManagedGuide(on.md, on.option, m, "sha256sum", "Linux with FIM");
  assert.notDeepStrictEqual(G.fim.launch, G.launch, "§2: with-FIM launch differs from without");
  assert.ok(/-ncmoe\s+2\b/.test(on.md), "§4: with-FIM guide launches the -ncmoe 2 variant");
  const offHasNcmoe2 = G.launch.some((a, i) => a === "-ncmoe" && G.launch[i + 1] === "2");
  if (!offHasNcmoe2) assert.ok(!/-ncmoe\s+2\b/.test(off.md), "§4: without-FIM guide does not launch the FIM variant's args");
  assert.ok(on.md.includes(FIM_ROW.sha256), "§4: autocomplete guide pins the FIM blob sha256");
  for (const md of [off.md, on.md]) assert.ok(!/Sysmem Fallback/i.test(md), "§4: Sysmem Fallback is a Windows-only step");
});

test("renderGuide (Linux, Qwen3.8): the with-FIM guide launches ctx 8192, the without guide 16384", () => {
  const m = linux5080();
  const rec = recommend(m);
  const Q = qwen38Row();
  const off = guideFor(rec, Q.id, false, m);
  const on = guideFor(rec, Q.id, true, m);
  assert.ok(/-c\s+16384\b/.test(off.md), "§4: without-FIM launch -c 16384");
  assert.ok(/-c\s+8192\b/.test(on.md), "§4: with-FIM launch -c 8192");
  assert.ok(!/-c\s+8192\b/.test(off.md), "§4: without-FIM guide does not carry the FIM variant's -c 8192");
});

test("renderGuide (Windows, Gemma): Get-FileHash, Sysmem Fallback Policy step, pinned hosts only", () => {
  const m = win5080();
  const rec = recommend(m);
  const G = gemmaRow();
  const { option, md } = guideFor(rec, G.id, false, m);
  assertCommonManagedGuide(md, option, m, "Get-FileHash", "Windows");
  assert.ok(/Sysmem Fallback/i.test(md), "§4: Windows guides include the CUDA Sysmem Fallback Policy step");
  assert.ok(/Prefer No Sysmem Fallback/i.test(md), "§4: the setting value 'Prefer No Sysmem Fallback'");
  assert.ok(md.includes("llama-server.exe"), "§4: the program the policy targets");
});

test("renderGuide (Linux, Basalt on an old driver): Before you start names the floor and the machine's driver", () => {
  const rec = recommend(linux5080());
  const B = basaltRow();
  const option = rec.options.find((o) => o.row.id === B.id && !o.autocomplete);
  assert.ok(option, "fixture: Basalt option from (a)");
  const m = linux5080({ gpu: { ...clone(RTX5080), driverVersion: "575.64.03" } });
  const md = renderGuide({ option, machine: m, storeDir: STORE, port: PORT });
  assert.ok(/Before you start/i.test(md), "§4: a Before you start section when a precondition applies");
  assert.ok(md.includes("575.64.03"), "§4: driver floor shown with the machine's version");
  assert.ok(md.includes(B.gates.minDriver), "§4: driver floor shown");
});

test("renderGuide (Mac Ollama row, A4): ollama pull <tag>, estimate, Set Up Models, no unlisted hosts", () => {
  const m = mac48();
  const rec = recommend(m);
  const option = rec.options[0];
  assert.ok(option && option.row.runtime === "ollama", "fixture: leading Mac option is Ollama");
  const md = renderGuide({ option, machine: m, storeDir: "/Users/dev/Library/Application Support/column80/store", port: PORT });
  assert.ok(md.includes(`ollama pull ${option.row.ollamaTag}`), `§4: Ollama rows: ollama pull ${option.row.ollamaTag}`);
  assert.ok(/estimate/i.test(md), "§4: unmeasured tok/s labelled estimate");
  assert.ok(!/measured on an RTX 5080/i.test(md), "§4: an estimate is not labelled measured");
  assert.ok(md.includes(option.row.name), "§4: title names the option");
  assert.ok(md.includes("Set Up Models"), "§4/A4: the Ollama guide says how to point Column 80 at Ollama via Set Up Models");
  assert.ok(!/Sysmem Fallback/i.test(md), "§4: no Windows step on a Mac");
  const allowed = new Set(option.row.hosts);
  for (const u of urlsIn(md)) assert.ok(allowed.has(hostOf(u)), `§4: never a host the row does not list; ${u}`);
});
