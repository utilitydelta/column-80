// Blind oracle: Phase 1 `src/core/` seams for the `c80` CLI
// (docs/c80-cli/01-daemon-verify-shape/goal.md, Phase 1 deliverables 2 + 3).
//
// Black-box contract tests written from the surface alone, before the impl
// exists. Nothing here reads src/**. esbuild resolves the re-exports at bundle
// time; the tests bind only to the declared surface:
//
//   compilerOracle  invalidateCoverageCache(root?), runOracleCheck, TsOracle,
//                   RustOracle
//   catalog         fetchCatalog(root, runCommand, triple?)
//   csOracle        CsOracle({ sarifRunId? })
//   pyOracle        PyOracle({ workspaceFolders? })
//
// Expected RED: `invalidateCoverageCache` is not exported yet. The bundle may
// build with the export elided (esbuild treats an unresolved TS re-export as a
// possible type), so the guard below checks the runtime surface and fails
// exactly once; every behavioural test then skips. Once the export lands the
// whole suite runs.
//
// Run: SKIP_LIVE=1 node --test test/c80p1-core-oracles.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { bundleCore } = require("./.blind-util.cjs");

// The Phase 1 surface this file binds to. Every entry must be callable at
// runtime (the four classes are functions).
const REQUIRED_EXPORTS = [
  "invalidateCoverageCache",
  "runOracleCheck",
  "TsOracle",
  "RustOracle",
  "fetchCatalog",
  "CsOracle",
  "PyOracle",
];

let mod = {};
let cleanup = () => {};
let bundleError;
try {
  ({ mod, cleanup } = bundleCore(
    "c80p1-core-oracles",
    `export { invalidateCoverageCache, runOracleCheck, TsOracle, RustOracle } from "../src/core/compilerOracle";\n` +
      `export { fetchCatalog } from "../src/core/catalog";\n` +
      `export { CsOracle } from "../src/core/csOracle";\n` +
      `export { PyOracle } from "../src/core/pyOracle";\n`
  ));
} catch (e) {
  bundleError = e;
}
if (!bundleError) {
  const missing = REQUIRED_EXPORTS.filter((k) => typeof mod[k] !== "function");
  if (missing.length > 0) {
    bundleError = new Error(`the bundle built but the Phase 1 surface is missing: ${missing.join(", ")}`);
  }
}

const { invalidateCoverageCache, runOracleCheck, TsOracle, RustOracle, fetchCatalog, CsOracle, PyOracle } = mod;

test("bundle: the Phase 1 core-oracle surface builds (all declared exports are callable)", () => {
  if (bundleError) {
    assert.fail(`the Phase 1 core surface is not implemented yet: ${bundleError.message}`);
  }
});

// Every behavioural test skips (not fails) while the surface is missing, so
// the red run stays one loud failure per file instead of a wall of TypeErrors.
const gtest = (name, fn) =>
  test(name, (ctx) => {
    if (bundleError) return ctx.skip("bundle failed to build; see the bundle test");
    return fn(ctx);
  });

// ---------------------------------------------------------------------------
// Scratch fixtures. Real temp trees because TsOracle discovers the nearest
// tsconfig and the coverage fallback may list sibling configs. Paths are
// realpath'd: macOS mkdtemp lands under /var -> /private/var.
// ---------------------------------------------------------------------------

const scratch = [];
test.after(() => {
  cleanup();
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p1-${tag}-`)));
  scratch.push(root);
  return root;
};

const write = (target, content) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

// A real TS project root: tsconfig, two source files, and a placeholder local
// tsc so detectCrateRoot's version-honesty check passes. Every spawn is faked,
// so the placeholder is never executed.
const mkTsProject = (tag) => {
  const root = mkTmp(tag);
  write(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }, null, 2));
  write(path.join(root, "src", "a.ts"), "export const a: number = 1;\n");
  write(path.join(root, "src", "dark.ts"), "export const dark: number = 2;\n");
  write(path.join(root, "node_modules", "typescript", "bin", "tsc"), "// placeholder: satisfies discovery; spawns are faked\n");
  return {
    root,
    aTs: path.join(root, "src", "a.ts"),
    darkTs: path.join(root, "src", "dark.ts"),
    libTs: path.join(root, "node_modules", "typescript", "lib", "lib.es2020.d.ts"),
  };
};

const isProbe = (cmd) => Array.isArray(cmd.args) && cmd.args.includes("--listFilesOnly");

// A transcript-recording runner. A coverage probe answers with the lib file
// plus `dark.ts` only once `covered` flips; every non-probe spawn is the real
// check and answers clean.
const fakeRunner = (state) => async (cmd) => {
  state.calls.push(cmd);
  if (isProbe(cmd)) {
    const lines = [state.libTs];
    if (state.covered) lines.push(state.darkTs);
    return { stdout: lines.join("\n") + "\n", exitCode: 0 };
  }
  return { stdout: "", exitCode: 0 };
};

// ===========================================================================
// invalidateCoverageCache(root) - behavioural, not shape-pinned.
// [surface: goal Phase 1 deliverable 2 'clear coverageWinner and coverageDark']
// ===========================================================================

gtest("invalidateCoverageCache: a previously dark file re-probes and runs the check after invalidation [surface: Phase 1 deliverable 2]", async () => {
  const P = mkTsProject("invalidate");

  const first = { calls: [], covered: false, libTs: P.libTs, darkTs: P.darkTs };
  const dark = await runOracleCheck(new TsOracle(), P.darkTs, { runCommand: fakeRunner(first) });
  assert.strictEqual(dark, undefined, "not covered -> honest dark: no verdict");
  assert.ok(first.calls.length >= 1, "the coverage probe ran");
  assert.ok(first.calls.every(isProbe), "dark means the check command never spawned");

  // The project changes to include dark.ts. Without invalidation the module
  // cache would keep the stale dark answer; with it the file re-probes.
  invalidateCoverageCache(P.root);

  const second = { calls: [], covered: true, libTs: P.libTs, darkTs: P.darkTs };
  const clean = await runOracleCheck(new TsOracle(), P.darkTs, { runCommand: fakeRunner(second) });
  assert.ok(clean, "after invalidation the file resolves a real verdict");
  assert.strictEqual(clean.success, true, "the fake check answered clean");
  assert.ok(second.calls.some(isProbe), "invalidation forced a fresh coverage probe");
  assert.ok(second.calls.some((cmd) => !isProbe(cmd)), "the real check command ran");
});

gtest("invalidateCoverageCache: WITHOUT invalidation the dark answer is still cached - no second probe [surface: Phase 1 deliverable 2 'clear coverageDark']", async () => {
  // A unique root is mandatory: the coverage cache is module-global.
  const P = mkTsProject("cached-dark");
  const oracle = new TsOracle();

  const first = { calls: [], covered: false, libTs: P.libTs, darkTs: P.darkTs };
  const dark = await runOracleCheck(oracle, P.darkTs, { runCommand: fakeRunner(first) });
  assert.strictEqual(dark, undefined, "first run: not covered, honest dark");
  assert.ok(first.calls.some(isProbe), "the first run probed");

  const second = { calls: [], covered: true, libTs: P.libTs, darkTs: P.darkTs };
  const stillDark = await runOracleCheck(oracle, P.darkTs, { runCommand: fakeRunner(second) });
  assert.strictEqual(stillDark, undefined, "the stale dark answer still applies: invalidation is the only escape");
  assert.strictEqual(second.calls.filter(isProbe).length, 0, "the cached dark answer suppressed every re-probe");
  assert.strictEqual(second.calls.filter((cmd) => !isProbe(cmd)).length, 0, "a cached dark file never spawns the check");
});

// ===========================================================================
// RustOracle offline pin - behavioural; the frozen blind4 file owns the exact
// buildCheckCommand object, so env is intentionally not asserted there.
// ===========================================================================

gtest("RustOracle: buildCheckCommand is still cargo + the four contracted args (env not asserted) [surface: Phase 1 deliverable 2 + frozen blind4-oracle-run]", () => {
  const cmd = new RustOracle().buildCheckCommand("/w/ws/member");
  assert.strictEqual(cmd.command, "cargo", "the check is still a cargo spawn");
  assert.deepStrictEqual(
    cmd.args,
    ["check", "--all-targets", "--keep-going", "--message-format=json"],
    "the frozen four-arg shape is preserved"
  );
});

gtest("fetchCatalog: cargo metadata runs with CARGO_NET_OFFLINE === 'true' in the child env [surface: Phase 1 deliverable 2 'and src/core/catalog.ts cargo metadata spawn']", async () => {
  let seen;
  let calls = 0;
  const runCommand = async (cmd) => {
    calls += 1;
    seen = cmd;
    return { stdout: '{"packages":[],"workspace_members":[]}', exitCode: 0 };
  };

  await fetchCatalog("/w", runCommand);

  assert.strictEqual(calls, 1, "the injected runner was the only spawn");
  assert.ok(seen, "the catalog fetcher passed a command to the runner");
  assert.strictEqual(seen.command, "cargo", "the metadata spawn is cargo");
  assert.strictEqual(seen.env?.CARGO_NET_OFFLINE, "true", `cargo metadata must never reach the network, got env ${JSON.stringify(seen.env)}`);
});

// ===========================================================================
// CsOracle unique SARIF seam (additive, declared by this Phase 1 contract).
// ===========================================================================

const mkCsProject = (tag) => {
  const root = mkTmp(tag);
  write(
    path.join(root, "Proj.csproj"),
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n'
  );
  return root;
};

// The SARIF path encoded in the /p:ErrorLog=<path>%2cversion=2 token.
const errorLogPath = (cmd) => {
  const arg = (cmd.args || []).find((a) => /ErrorLog=/.test(a));
  assert.ok(arg, `buildCheckCommand emits an ErrorLog arg, got ${JSON.stringify(cmd.args)}`);
  const m = /ErrorLog=(.+?)(?:%2c|,)version=2/i.exec(arg);
  assert.ok(m, `the ErrorLog token is <path>{%2c|,}version=2, got ${JSON.stringify(arg)}`);
  return m[1];
};

gtest("CsOracle sarifRunId: two invocations on the SAME root encode their own run id and distinct paths [surface: Phase 1 'support per-invocation unique SARIF path ... concurrent CLI runs never collide']", () => {
  // Same crateRoot for both: only the run id can make the paths differ.
  const root = mkCsProject("sarif-same-root");

  const pathA = errorLogPath(new CsOracle({ sarifRunId: "a" }).buildCheckCommand(root));
  const pathB = errorLogPath(new CsOracle({ sarifRunId: "b" }).buildCheckCommand(root));

  assert.notStrictEqual(pathA, pathB, "concurrent invocations must not share a SARIF path");
  assert.ok(pathA.includes("a"), `run 'a' leaves its id in the path, got ${JSON.stringify(pathA)}`);
  assert.ok(pathB.includes("b"), `run 'b' leaves its id in the path, got ${JSON.stringify(pathB)}`);
});

gtest("CsOracle default: the legacy deterministic path is kept - same crateRoot => same path, different roots => different paths [surface: Phase 1 'keeping deterministic default only if explicitly needed by existing blind tests']", () => {
  const root1 = mkCsProject("sarif-default-1");
  const root2 = mkCsProject("sarif-default-2");

  const a = errorLogPath(new CsOracle().buildCheckCommand(root1));
  const b = errorLogPath(new CsOracle().buildCheckCommand(root1));
  const c = errorLogPath(new CsOracle().buildCheckCommand(root2));

  assert.strictEqual(a, b, "the default stays deterministic per crateRoot");
  assert.notStrictEqual(a, c, "different roots keep distinct default paths");
});

// ===========================================================================
// PyOracle workspaceFolders - the marker-less repo seam the CLI wires.
// ===========================================================================

gtest("PyOracle workspaceFolders: an injected workspace folder resolves a marker-less .py root; a bare oracle stays dark [surface: Phase 1 deliverable 3 'instantiate PyOracle with { workspaceFolders: [workspaceRoot] }']", () => {
  const root = mkTmp("py-bare");
  const file = path.join(root, "src", "loose.py");
  write(file, "value = 1\n");

  assert.strictEqual(
    new PyOracle({ workspaceFolders: [root] }).detectCrateRoot(file),
    root,
    "the workspace folder is a valid bare root when no manifest marks one"
  );
  assert.strictEqual(
    new PyOracle().detectCrateRoot(file),
    undefined,
    "without the injected workspace folder the marker-less file stays unresolved"
  );
});
