"use strict";

// Adversarial review proof tests for session-v83 Phase 3 & Release Gate (Round 1).
//
// Each test empirically reproduces a verified defect end-to-end through the
// built CLI (`dist/c80.cjs`) and packager (`scripts/stage-cli-pkg.mjs`), with
// isolated `C80_RUNTIME_DIR` and guaranteed daemon/child cleanup.
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p3-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "stage-cli-pkg.mjs");

const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const tempDirs = [];
const activeDaemons = new Set();

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80p3-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  assert.ok(
    path.join(dir, "0".repeat(32) + ".sock").length < 100,
    `socket path under ${dir} must stay < 100 bytes`
  );
  return dir;
}

function runC80(args, { cwd = REPO_ROOT, runtimeDir, timeoutMs = 120000 } = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_IDLE_MS: "600000",
  };
  if (runtimeDir !== undefined) {
    env.C80_RUNTIME_DIR = runtimeDir;
  }
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  let json = null;
  if (args.includes("--json")) {
    const trimmed = (res.stdout || "").trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        json = JSON.parse(trimmed);
      } catch {
        json = null;
      }
    }
  }
  return { ...res, json };
}

function stopDaemon(root, runtimeDir) {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return;
  try {
    runC80(["stop", "--root", root, "--json"], {
      cwd: fs.existsSync(root) ? root : REPO_ROOT,
      runtimeDir,
      timeoutMs: 20000,
    });
  } catch {
    // Best-effort clean stop; pid backstop runs below.
  }
  try {
    for (const entry of fs.readdirSync(runtimeDir)) {
      if (!entry.endsWith(".lock")) continue;
      const pidFile = path.join(runtimeDir, entry, "pid");
      if (!fs.existsSync(pidFile)) continue;
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

function withDaemon(root, fn) {
  const rt = mkRuntimeDir("c80p3-");
  const entry = { root, rt };
  activeDaemons.add(entry);
  try {
    return fn(rt);
  } finally {
    stopDaemon(root, rt);
    activeDaemons.delete(entry);
  }
}

test.after(() => {
  for (const entry of [...activeDaemons]) {
    stopDaemon(entry.root, entry.rt);
    activeDaemons.delete(entry);
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

function hasPathSegment(filePath, segment) {
  return filePath.split(/[\\/]+/).includes(segment);
}

// ===========================================================================
// P3-F1: Dependency/stdlib directories inside the canonical workspace root
// (`node_modules/`, `.venv/`) leak into `reach[]`, `usages[]`, and
// `callers.inWorkspace` / `blastCount`, and displace real callers under tight
// `c80 pack --budget`.
// ===========================================================================

test("P3-F1a: c80 pack and c80 callers --reach on column-80 exclude node_modules stdlib/types from reach[]", () => {
  withDaemon(REPO_ROOT, (rt) => {
    const targets = [
      "src/core/dataShape.ts::walkDataShape",
      "src/cli/callersCore.ts::callersWithExtractor",
    ];
    for (const target of targets) {
      const packRes = runC80(["pack", target, "--json"], { cwd: REPO_ROOT, runtimeDir: rt });
      assert.strictEqual(packRes.status, 0, packRes.stderr || packRes.stdout);
      assert.strictEqual(packRes.json.ok, true);
      const leakedPack = packRes.json.result.reach.filter((r) => hasPathSegment(r.file, "node_modules"));
      assert.deepStrictEqual(
        leakedPack,
        [],
        `c80 pack ${target} leaked ${leakedPack.length} node_modules entries into reach[]: ${JSON.stringify(leakedPack)}`
      );
    }

    const callersRes = runC80(["callers", "src/core/dataShape.ts::walkDataShape", "--reach", "--json"], {
      cwd: REPO_ROOT,
      runtimeDir: rt,
    });
    assert.strictEqual(callersRes.status, 0, callersRes.stderr || callersRes.stdout);
    assert.strictEqual(callersRes.json.ok, true);
    const leakedCallers = callersRes.json.result.reach.filter((r) => hasPathSegment(r.file, "node_modules"));
    assert.deepStrictEqual(
      leakedCallers,
      [],
      `c80 callers --reach leaked ${leakedCallers.length} node_modules entries into reach[]: ${JSON.stringify(leakedCallers)}`
    );
  });
});

test("P3-F1b: node_modules stdlib reach bloat must not displace real workspace callers under c80 pack --budget", () => {
  withDaemon(REPO_ROOT, (rt) => {
    const unlim = runC80(
      ["pack", "src/core/dataShape.ts::walkDataShape", "--no-shapes", "--budget", "0", "--json"],
      { cwd: REPO_ROOT, runtimeDir: rt }
    );
    assert.strictEqual(unlim.status, 0, unlim.stderr || unlim.stdout);
    assert.strictEqual(unlim.json.ok, true);

    const r = unlim.json.result;
    const rel = (f) => path.relative(REPO_ROOT, f).split(path.sep).join("/");
    const est = (chars) => Math.ceil(chars / 4);
    const bodyTok = est(r.body.body.length);
    const realReachTok = r.reach
      .filter((entry) => !hasPathSegment(entry.file, "node_modules"))
      .reduce((sum, entry) => sum + est(`  ${rel(entry.file)}:${entry.line}  ${entry.name}  | ${entry.signature}`.length), 0);
    const callersTok = r.callers.entries.reduce(
      (sum, entry) => sum + est(`  ${rel(entry.file)}:${entry.line}  ${entry.name}  | ${entry.snippet}`.length),
      0
    );
    assert.ok(r.callers.entries.length >= 7, `expected >= 7 real callers for walkDataShape, got ${r.callers.entries.length}`);

    // Budget sized to fit body + all genuine workspace reach + all real callers
    // with 20 tokens of headroom, but NOT +151 tokens of node_modules stdlib bloat.
    const tightBudget = bodyTok + realReachTok + callersTok + 20;
    const tight = runC80(
      ["pack", "src/core/dataShape.ts::walkDataShape", "--no-shapes", "--budget", String(tightBudget), "--json"],
      { cwd: REPO_ROOT, runtimeDir: rt }
    );
    assert.strictEqual(tight.status, 0, tight.stderr || tight.stdout);
    assert.strictEqual(tight.json.ok, true);
    assert.strictEqual(
      tight.json.result.callers.entries.length,
      r.callers.entries.length,
      `all ${r.callers.entries.length} real callers should fit within --budget ${tightBudget}; got ${tight.json.result.callers.entries.length} (dropped: ${JSON.stringify(tight.json.result.budget.dropped)})`
    );
    assert.strictEqual(
      tight.json.result.callers.truncated,
      false,
      "real callers must not be truncated by node_modules stdlib reach bloat"
    );
  });
});

test("P3-F1c: Python project-local .venv packages must not leak into c80 pack / callers reach[]", () => {
  const ws = mkTempDir("c80-p3-pyvenv-");
  const pkgDir = path.join(ws, ".venv", "lib", "python3.12", "site-packages", "extpkg");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(ws, "pyrightconfig.json"),
    JSON.stringify({ venvPath: ".", venv: ".venv" }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(pkgDir, "__init__.py"),
    ["def ext_fn(x: int) -> int:", "    return x + 1", ""].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "app.py"),
    [
      "from extpkg import ext_fn",
      "",
      "def local_helper(x: int) -> int:",
      "    return x * 2",
      "",
      "def target(x: int) -> int:",
      "    return ext_fn(local_helper(x))",
      "",
    ].join("\n"),
    "utf8"
  );

  withDaemon(ws, (rt) => {
    const res = runC80(["pack", "app.py::target", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(res.status, 0, res.stderr || res.stdout);
    assert.strictEqual(res.json.ok, true);
    const reach = res.json.result.reach;
    assert.ok(
      reach.some((e) => e.name === "local_helper"),
      `local workspace callee local_helper must remain in reach[]; got ${JSON.stringify(reach)}`
    );
    const leaked = reach.filter((e) => hasPathSegment(e.file, ".venv"));
    assert.deepStrictEqual(
      leaked,
      [],
      `.venv external package entries must be excluded from reach[]: ${JSON.stringify(leaked)}`
    );
  });
});

test("P3-F1d: TypeScript real node_modules directory inside workspace must be excluded from usages[] and blastCount", () => {
  const ws = mkTempDir("c80-p3-tsnm-");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules", "fake-dep"), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules", "typescript"),
    path.join(ws, "node_modules", "typescript")
  );
  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" },
        include: ["src", "node_modules/fake-dep"],
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "src", "lib.ts"),
    ["export function compute(x: number): number {", "  return x + 1;", "}", ""].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "src", "main.ts"),
    [
      'import { compute } from "./lib";',
      "export function run(): number {",
      "  return compute(1);",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "node_modules", "fake-dep", "index.ts"),
    [
      'import { compute } from "../../src/lib";',
      "export function depCaller(): number {",
      "  return compute(2);",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  withDaemon(ws, (rt) => {
    const res = runC80(["pack", "src/lib.ts::compute", "--usages", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(res.status, 0, res.stderr || res.stdout);
    assert.strictEqual(res.json.ok, true);

    const leakedUsages = res.json.result.callers.usages.filter((u) => hasPathSegment(u.file, "node_modules"));
    assert.deepStrictEqual(
      leakedUsages,
      [],
      `external node_modules dependency must never enter usages[]: ${JSON.stringify(leakedUsages)}`
    );

    const depEntry = res.json.result.callers.entries.find((c) => hasPathSegment(c.file, "node_modules"));
    if (depEntry !== undefined) {
      assert.strictEqual(
        depEntry.inWorkspace,
        false,
        `node_modules caller must not be marked inWorkspace: true: ${JSON.stringify(depEntry)}`
      );
    }
    assert.strictEqual(
      res.json.result.callers.blastCount,
      1,
      `blastCount must count only workspace callers (src/main.ts::run), not node_modules/fake-dep: got ${res.json.result.callers.blastCount}`
    );
  });
});

// ===========================================================================
// P3-F2: TypeScript `c80 outline` emits symbols and children in alphabetical
// order instead of source line order, breaking cross-language parity and
// causing `--budget` to drop early-in-file symbols while keeping late ones.
// ===========================================================================

test("P3-F2a: c80 outline on column-80 TypeScript emits source order and --budget drops trailing symbols", () => {
  withDaemon(REPO_ROOT, (rt) => {
    const full = runC80(["outline", "src/cli/shapeCore.ts", "--exported", "--json"], {
      cwd: REPO_ROOT,
      runtimeDir: rt,
    });
    assert.strictEqual(full.status, 0, full.stderr || full.stdout);
    assert.strictEqual(full.json.ok, true);

    const syms = full.json.result.symbols;
    for (let i = 1; i < syms.length; i += 1) {
      assert.ok(
        syms[i].startLine >= syms[i - 1].startLine,
        `top-level outline symbols must be in source order: ${syms[i - 1].name}@L${syms[i - 1].startLine} appeared before ${syms[i].name}@L${syms[i].startLine}`
      );
    }
    for (const sym of syms) {
      const children = sym.children || [];
      for (let i = 1; i < children.length; i += 1) {
        assert.ok(
          children[i].startLine >= children[i - 1].startLine,
          `children of ${sym.name} must be in source order: ${children[i - 1].name}@L${children[i - 1].startLine} appeared before ${children[i].name}@L${children[i].startLine}`
        );
      }
    }

    // DEFAULT_SHAPE_BUDGET@L34 (22 tok) + ShapeResult@L36 with 10 fields (107 tok) = 129 tok,
    // plus the rest of any doc sentence that runs past its first line.
    const tight = runC80(["outline", "src/cli/shapeCore.ts", "--exported", "--budget", "200", "--json"], {
      cwd: REPO_ROOT,
      runtimeDir: rt,
    });
    assert.strictEqual(tight.status, 0, tight.stderr || tight.stdout);
    assert.strictEqual(tight.json.ok, true);
    assert.strictEqual(tight.json.result.truncated, true);
    assert.ok(tight.json.result.symbols.length >= 1);
    const keptNames = tight.json.result.symbols.map((s) => s.name);
    assert.strictEqual(
      keptNames[0],
      "DEFAULT_SHAPE_BUDGET",
      `--budget must retain leading top-level symbols in file order (DEFAULT_SHAPE_BUDGET@L34 first), got ${JSON.stringify(keptNames)}`
    );
    assert.ok(
      keptNames.includes("ShapeResult"),
      `--budget must keep early-file ShapeResult@L36 ahead of late-file functions like appendGoConstBlock@L1094; kept: ${JSON.stringify(keptNames)}`
    );
  });
});

test("P3-F2b: TypeScript c80 outline preserves declaration source order (parity with Rust, Go, Python)", () => {
  const ws = mkTempDir("c80-p3-tsord-");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules", "typescript"),
    path.join(ws, "node_modules", "typescript")
  );
  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify(
      { compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" }, include: ["src"] },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(ws, "src", "order.ts"),
    [
      "export interface Zebra {",
      "  zField: string;",
      "  aField: number;",
      "}",
      "export function middleFn(z: Zebra): number {",
      "  return z.aField;",
      "}",
      "export const alphaArrow = (x: number): number => {",
      "  return x + 1;",
      "};",
      "",
    ].join("\n"),
    "utf8"
  );

  withDaemon(ws, (rt) => {
    const res = runC80(["outline", "src/order.ts", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(res.status, 0, res.stderr || res.stdout);
    assert.strictEqual(res.json.ok, true);

    const topNames = res.json.result.symbols.map((s) => s.name);
    assert.deepStrictEqual(
      topNames,
      ["Zebra", "middleFn", "alphaArrow"],
      `TS outline top-level order must match source line order; got ${JSON.stringify(topNames)}`
    );
    const zebra = res.json.result.symbols[0];
    assert.deepStrictEqual(
      (zebra.children || []).map((c) => c.name),
      ["zField", "aField"],
      `TS outline child order must match source line order; got ${JSON.stringify((zebra.children || []).map((c) => c.name))}`
    );
  });
});

// ===========================================================================
// P3-F3: Stale v0.1.0 npm package description in `scripts/stage-cli-pkg.mjs`
// omits `outline`, `body`, and `pack` from `package.json` inside
// `utilitydelta-c80-0.2.0.tgz`.
// ===========================================================================

test("P3-F3: packaged @utilitydelta/c80@0.2.0 package.json description documents outline, body, and pack", () => {
  const stageDir = mkTempDir("c80-p3-pkg-");
  const stageRes = spawnSync(process.execPath, [STAGE_SCRIPT, "--out", stageDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.strictEqual(stageRes.status, 0, `stage-cli-pkg failed: ${stageRes.stderr}\n${stageRes.stdout}`);

  const tgzPath = path.join(stageDir, "utilitydelta-c80-0.11.0.tgz");
  assert.ok(fs.existsSync(tgzPath), `expected tarball at ${tgzPath}`);

  const tarPkg = spawnSync("tar", ["-xOzf", tgzPath, "package/package.json"], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(tarPkg.status, 0, tarPkg.stderr);
  const pkgJson = JSON.parse(tarPkg.stdout);
  assert.strictEqual(pkgJson.version, "0.11.0");

  for (const term of [/\boutline\b/i, /\bbody\b|\bbodies\b/i, /\bpack\b/i, /\bshape/i, /\bcaller/i, /\bverify\b/i]) {
    assert.match(
      pkgJson.description,
      term,
      `packaged @utilitydelta/c80@0.2.0 package.json description must reflect v0.2.0 commands (${term}); got: ${JSON.stringify(pkgJson.description)}`
    );
  }
});
