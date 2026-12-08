// Adversarial evidence for the Phase 1 coverage-cache seam
// (`invalidateCoverageCache`, docs/c80-cli/01-daemon-verify-shape/goal.md P1).
//
// These are NOT blind-contract tests: they pin the observed implementation so
// the adversarial findings are reproducible in one command. Run:
//   SKIP_LIVE=1 node --test test/c80p1-adv-coverage.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { bundleCore } = require("./.blind-util.cjs");

let mod = {};
let cleanup = () => {};
try {
  ({ mod, cleanup } = bundleCore(
    "c80p1-adv-coverage",
    `export { invalidateCoverageCache, runOracleCheck, TsOracle } from "../src/core/compilerOracle";\n`
  ));
} catch (e) {
  throw new Error(`could not bundle the coverage seam: ${e.message}`);
}

const { invalidateCoverageCache, runOracleCheck, TsOracle } = mod;

const scratch = [];
test.after(() => {
  cleanup();
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p1-adv-${tag}-`)));
  scratch.push(root);
  return root;
};

const write = (target, content) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const mkTsProject = (tag) => {
  const root = mkTmp(tag);
  write(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }));
  write(path.join(root, "src", "dark.ts"), "export const dark: number = 2;\n");
  write(path.join(root, "node_modules", "typescript", "bin", "tsc"), "// placeholder\n");
  return { root, darkTs: path.join(root, "src", "dark.ts") };
};

const isProbe = (cmd) => Array.isArray(cmd.args) && cmd.args.includes("--listFilesOnly");

const fakeRunner = (state) => async (cmd) => {
  state.calls.push(cmd);
  if (isProbe(cmd)) {
    const lines = state.covered ? [state.darkTs] : [];
    return { stdout: lines.join("\n") + "\n", exitCode: 0 };
  }
  return { stdout: "", exitCode: 0 };
};

test("root scoping: invalidating root A leaves root B's cached dark answer intact", async () => {
  const A = mkTsProject("scope-a");
  const B = mkTsProject("scope-b");

  const a1 = { calls: [], covered: false, darkTs: A.darkTs };
  assert.strictEqual(await runOracleCheck(new TsOracle(), A.darkTs, { runCommand: fakeRunner(a1) }), undefined);
  const b1 = { calls: [], covered: false, darkTs: B.darkTs };
  assert.strictEqual(await runOracleCheck(new TsOracle(), B.darkTs, { runCommand: fakeRunner(b1) }), undefined);

  invalidateCoverageCache(A.root);

  const a2 = { calls: [], covered: true, darkTs: A.darkTs };
  const aResult = await runOracleCheck(new TsOracle(), A.darkTs, { runCommand: fakeRunner(a2) });
  assert.ok(aResult && aResult.success, "A re-probes after its own invalidation and earns a verdict");
  assert.ok(a2.calls.some(isProbe), "A probed again");

  const b2 = { calls: [], covered: true, darkTs: B.darkTs };
  const bResult = await runOracleCheck(new TsOracle(), B.darkTs, { runCommand: fakeRunner(b2) });
  assert.strictEqual(bResult, undefined, "B stays dark: A's invalidation is scoped by root");
  assert.strictEqual(b2.calls.length, 0, "B spawns nothing (the cached dark answer still applies)");
});

test("symlink-keyed entries: a realpath'd clear reaches the entry written under a symlinked root (phase 1 triage fix)", async () => {
  const real = mkTsProject("symlink-real");
  // A symlink root: the caller hands the oracle the symlinked path.
  const link = path.join(mkTmp("symlink-parent"), "link-root");
  fs.symlinkSync(real.root, link, "dir");
  const viaLink = path.join(link, "src", "dark.ts");

  const first = { calls: [], covered: false, darkTs: viaLink };
  assert.strictEqual(await runOracleCheck(new TsOracle(), viaLink, { runCommand: fakeRunner(first) }), undefined);
  assert.ok(first.calls.some(isProbe), "the dark answer was probed and cached under the symlinked root");

  // Clearing with the canonical root must reach the symlink-keyed entry.
  invalidateCoverageCache(real.root);

  const second = { calls: [], covered: true, darkTs: viaLink };
  const covered = await runOracleCheck(new TsOracle(), viaLink, { runCommand: fakeRunner(second) });
  assert.ok(covered && covered.success, "the canonical clear forces a re-probe and a real verdict");
  assert.ok(second.calls.some(isProbe), "the invalidation re-probed through the symlink");
});
