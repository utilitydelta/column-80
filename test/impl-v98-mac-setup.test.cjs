"use strict";

// session-v98, from docs/triage-2026-12-20-macos-setup.md: the core half of the
// Ollama version floor (F1) and the Ollama download wording (F2). The surface
// half is in impl-v97-m1b-setup-models.test.cjs.
//
// Run: SKIP_LIVE=1 node --test test/impl-v98-mac-setup.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");

const core = bundleCore(
  "impl-v98-mac",
  `export * from "../src/core/hardware";
export * from "../src/core/catalogue";
export * from "../src/core/recommend";
export * from "../src/core/setupGuide";
`,
);
test.after(() => core.cleanup());
const { parseOllamaServerVersion, ollamaServerVersion, ollamaFloor, CATALOGUE, recommend, renderGuide } = core.mod;

const row = (id) => {
  const r = CATALOGUE.find((c) => c.id === id);
  assert.ok(r, id);
  return r;
};
const mac = (ramGB) => ({ platform: "darwin", arch: "arm64", ramMB: ramGB * 1024, unifiedMemory: true, appleChip: "Apple M4 Max", freeDiskMB: 500 * 1024 });

// ---- F1: what `ollama --version` says about the SERVER -------------------------

test("parseOllamaServerVersion: the server line, not the client's", () => {
  assert.equal(parseOllamaServerVersion("ollama version is 0.40.24\n"), "0.40.24");
  // Server and client disagree (upgraded CLI, server not restarted): the server is what loads the model.
  assert.equal(parseOllamaServerVersion("ollama version is 0.33.0\nWarning: client version is 0.40.24\n"), "0.33.0");
  // A pre-release suffix keeps its numeric part.
  assert.equal(parseOllamaServerVersion("ollama version is 0.40.12-rc1\n"), "0.40.12");
});

test("parseOllamaServerVersion: no server reached, or an unstamped build, is unknown", () => {
  // The exact shape the CLI prints with no server (captured on this box).
  assert.equal(parseOllamaServerVersion("Warning: could not connect to a running Ollama instance\nWarning: client version is 0.30.11\n"), undefined);
  assert.equal(parseOllamaServerVersion("ollama version is 0.0.0\n"), undefined, "a source build stamps no version");
  assert.equal(parseOllamaServerVersion(""), undefined);
});

test("ollamaServerVersion: asks `ollama --version`, never throws", async () => {
  const calls = [];
  const v = await ollamaServerVersion(async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { stdout: "ollama version is 0.40.0\n", exitCode: 0 };
  });
  assert.equal(v, "0.40.0");
  assert.deepEqual(calls, [["ollama", "--version"]]);
  const missing = Object.assign(new Error("spawn ollama ENOENT"), { code: "ENOENT" });
  assert.equal(await ollamaServerVersion(async () => { throw missing; }), undefined, "CLI absent");
  assert.equal(await ollamaServerVersion(async () => ({ stdout: "ollama version is 0.40.0\n", exitCode: 1 })), undefined, "a failing CLI says nothing");
});

// ---- F1: which floor an option needs ------------------------------------------

test("ollamaFloor: the row's floor; the autocomplete variant's only when it runs and is higher", () => {
  const q = row("mac-qwen38-27b-dflash2-32gb");
  assert.equal(ollamaFloor(q, false), "0.40.12");
  assert.equal(ollamaFloor(q, true), "0.40.12");
  const withFim = (minOllama) => ({ ...q, fim: { ...q.fim, minOllama } });
  assert.equal(ollamaFloor(withFim("0.41.0"), true), "0.41.0", "a higher variant floor wins with autocomplete on");
  assert.equal(ollamaFloor(withFim("0.41.0"), false), "0.40.12", "and does not apply with it off");
  assert.equal(ollamaFloor(withFim("0.30.0"), true), "0.40.12", "a lower variant floor never lowers the row's");
  assert.equal(ollamaFloor({ ...q, ollamaMinVersion: undefined }, false), undefined);
  assert.equal(ollamaFloor({ ...q, ollamaMinVersion: undefined, fim: { ...q.fim, minOllama: "0.40.0" } }, true), "0.40.0");
});

test("every Mac row carries a floor, so the set-up checks one on every Mac", () => {
  const macRows = CATALOGUE.filter((r) => r.gates.platforms.includes("darwin-arm64"));
  assert.ok(macRows.length > 0);
  for (const r of macRows) {
    assert.equal(r.runtime, "ollama", r.id);
    assert.ok(ollamaFloor(r, false), `${r.id} has an Ollama floor`);
  }
});

// ---- F2: an Ollama tag's size is an upper bound -------------------------------

test("the guide prices an Ollama row as 'up to', and says Ollama skips layers it has", () => {
  const m = mac(36);
  const options = recommend(m).options;
  assert.ok(options.length > 0);
  for (const option of options) {
    const md = renderGuide({ option, machine: m, storeDir: "/Users/x/Library/Application Support/column80/store", port: 8080 });
    assert.match(md, /- \*\*Download:\*\* up to \d+\.\d GB; Ollama skips any layers it already has/, option.row.id);
    assert.doesNotMatch(md, /\*\*Download:\*\* about/, option.row.id);
  }
});

test("a managed row's guide still says 'about': its artifacts are fetched whole", () => {
  const linux = {
    platform: "linux",
    arch: "x64",
    gpu: { name: "NVIDIA GeForce RTX 5080", computeCap: { major: 12, minor: 0 }, driverVersion: "580.95.05", vramMB: 16303 },
    ramMB: 64 * 1024,
    glibc: "2.39",
    unifiedMemory: false,
    freeDiskMB: 200 * 1024,
  };
  const option = recommend(linux).options.find((o) => o.row.runtime === "llama-server");
  assert.ok(option);
  const md = renderGuide({ option, machine: linux, storeDir: "/home/x/.local/share/column80/store", port: 8080 });
  assert.match(md, /- \*\*Download:\*\* about \d+\.\d GB\./);
});
