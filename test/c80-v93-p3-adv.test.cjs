"use strict";

// Adversarial Review failing reproducers for Session 4G (`v0.7.1`) Phase 3 (Loop 1).
// Run:
//   C80_AGENT_ID=v93-p3-l1-adv SKIP_LIVE=1 node --test test/c80-v93-p3-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const CLI_ROADMAP_PATH = path.join(REPO_ROOT, "docs", "cli-roadmap.md");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;
const AGENT_ID = process.env.C80_AGENT_ID || "v93-p3-l1-adv";

const tempDirs = [];
const runtimeDirs = new Set();
const activeRuns = new Map();

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80v93p3adv-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  runtimeDirs.add(dir);
  return dir;
}

function writeFile(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function cliEnv(runtimeDir) {
  return {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_AGENT_ID: AGENT_ID,
  };
}

function runCli(args, { cwd = REPO_ROOT, runtimeDir, timeoutMs = 60_000 } = {}) {
  assert.ok(runtimeDir, "runCli requires isolated runtimeDir");
  const rootIdx = args.indexOf("--root");
  if (rootIdx >= 0 && args[rootIdx + 1]) {
    const rootDir = path.resolve(cwd, args[rootIdx + 1]);
    activeRuns.set(`${runtimeDir}\0${rootDir}`, { runtimeDir, rootDir });
  }
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env: cliEnv(runtimeDir),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

function findOrphanProcessesForDir(markerDir) {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-axo", "pid=,stat=,command="], { encoding: "utf8", timeout: 15_000 });
  if (res.status !== 0) return [];
  const out = [];
  for (const raw of (res.stdout || "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || m[2].startsWith("Z") || m[2].startsWith("X")) continue;
    if (m[3].includes(markerDir)) out.push({ pid, stat: m[2], cmd: m[3] });
  }
  return out;
}

function stopClean({ runtimeDir, rootDir, cwd = REPO_ROOT }) {
  const res = runCli(["stop", "--root", rootDir, "--json"], { cwd, runtimeDir, timeoutMs: 20_000 });
  assert.equal(res.status, 0, `stop failed: ${res.stderr}\n${res.stdout}`);
  activeRuns.delete(`${runtimeDir}\0${path.resolve(cwd, rootDir)}`);
  const orphans = findOrphanProcessesForDir(runtimeDir);
  assert.deepEqual(orphans, [], `orphan processes left for ${runtimeDir}: ${JSON.stringify(orphans)}`);
}

test.after(() => {
  for (const run of [...activeRuns.values()]) {
    try {
      spawnSync(process.execPath, [C80_BIN, "stop", "--root", run.rootDir, "--json"], {
        cwd: REPO_ROOT,
        env: cliEnv(run.runtimeDir),
        encoding: "utf8",
        timeout: 15_000,
      });
    } catch {
      // ignore
    }
  }
  activeRuns.clear();
  for (const rdir of runtimeDirs) {
    for (const proc of findOrphanProcessesForDir(rdir)) {
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  runtimeDirs.clear();
  for (const d of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("P3-F1 [MEDIUM]: batch `c80 callers --max-callers 1 --budget 0 --json` drops top-level `BatchCallersResult.truncated` compared to non-overflowing `--budget 2000`", () => {
  const runtimeDir = mkRuntimeDir("c80p3f1-");
  const ws = mkTempDir("c80p3f1ws-");
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"), "dir");
  writeFile(
    path.join(ws, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS", strict: true }, include: ["src/**/*"] }, null, 2),
  );
  writeFile(
    path.join(ws, "src", "ops.ts"),
    [
      "export function opA(x: string): string { return x.trim(); }",
      "export function opB(x: string): string { return x.toUpperCase(); }",
      "",
    ].join("\n"),
  );
  writeFile(
    path.join(ws, "src", "callers.ts"),
    [
      'import { opA, opB } from "./ops";',
      "export function c1(s: string) { return opA(s) + opB(s); }",
      "export function c2(s: string) { return opA(s) + opB(s); }",
      "export function c3(s: string) { return opA(s) + opB(s); }",
      "",
    ].join("\n"),
  );

  try {
    // Non-overflowing `--budget 2000` (~300 B << 8,000 B): zero budget trimming,
    // yet `applyBatchCallersBudget` propagates `anyPreTruncated` -> `result.truncated === true`.
    const resB2000 = runCli(
      ["callers", "src/ops.ts::opA", "src/ops.ts::opB", "--max-callers", "1", "--budget", "2000", "--root", ws, "--json"],
      { cwd: ws, runtimeDir },
    );
    assert.equal(resB2000.status, 0, resB2000.stderr);
    const envB2000 = JSON.parse(resB2000.stdout);
    assert.equal(envB2000.ok, true);
    assert.equal(envB2000.result.results[0].result.truncated, true);
    assert.equal(envB2000.result.results[1].result.truncated, true);
    assert.equal(envB2000.result.truncated, true);

    // Exact same query with `--budget 0`: `finalizeBatchCallersOutcome` & `applyBatchCallersBudget`
    // bypass `anyPreTruncated`, dropping top-level `BatchCallersResult.truncated` to `undefined`.
    const resB0 = runCli(
      ["callers", "src/ops.ts::opA", "src/ops.ts::opB", "--max-callers", "1", "--budget", "0", "--root", ws, "--json"],
      { cwd: ws, runtimeDir },
    );
    assert.equal(resB0.status, 0, resB0.stderr);
    const envB0 = JSON.parse(resB0.stdout);
    assert.equal(envB0.ok, true);
    assert.equal(envB0.result.results[0].result.truncated, true);
    assert.equal(envB0.result.results[1].result.truncated, true);
    assert.equal(
      envB0.result.truncated,
      true,
      `expected top-level BatchCallersResult.truncated === true under --budget 0 when items are truncated by --max-callers (matching --budget 2000), got ${JSON.stringify(envB0.result.truncated)}`,
    );
  } finally {
    stopClean({ runtimeDir, rootDir: ws, cwd: ws });
  }
});

test("P3-F2 [LOW]: docs/cli-roadmap.md Session 4G must not claim bare `--lang rs` trait-impl queries work across `pack` (which refuses `--lang` and bare targets)", () => {
  const runtimeDir = mkRuntimeDir("c80p3f2-");
  const packBareWithLang = runCli(
    ["pack", "Downloader for Sidecar::list_objects", "--lang", "rs", "--json"],
    { runtimeDir },
  );
  assert.equal(packBareWithLang.status, 2);
  const envLang = JSON.parse(packBareWithLang.stdout);
  assert.equal(envLang.error.code, "usage");
  assert.match(envLang.error.message, /unknown option --lang/);

  const packBare = runCli(
    ["pack", "Downloader for Sidecar::list_objects", "--json"],
    { runtimeDir },
  );
  assert.equal(packBare.status, 2);
  const envBare = JSON.parse(packBare.stdout);
  assert.equal(envBare.error.code, "not-found");
  assert.match(envBare.error.message, /file not found: Downloader for Sidecar/);

  if (!fs.existsSync(CLI_ROADMAP_PATH)) {
    return;
  }
  const roadmap = fs.readFileSync(CLI_ROADMAP_PATH, "utf8");
  const line = roadmap
    .split(/\r?\n/)
    .find((l) => l.includes("parseRustTraitImplMemberSpec"));
  assert.ok(line, "expected parseRustTraitImplMemberSpec line in docs/cli-roadmap.md");
  assert.doesNotMatch(
    line,
    /\(including bare `--lang rs` queries\) cleanly across all four verbs/,
    `docs/cli-roadmap.md overstates bare \`--lang rs\` support across all four verbs (including \`pack\`), while \`c80 pack\` refuses \`--lang\` and bare targets:\n  ${line}`,
  );
});
