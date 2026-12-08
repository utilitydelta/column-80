// Blind oracle: Phase 3 live self-dogfooding
// (docs/c80-cli/01-daemon-verify-shape/goal.md, Phase 3; frozen contract in
// docs/c80-cli/01-daemon-verify-shape/.oracle-p3.md).
//
// Black-box only. Nothing here reads src/**. The tests run the built CLI
// against this repository itself under an isolated C80_RUNTIME_DIR:
//
//   verify   src/core/extraction.ts                       -> clean, exit 0
//   shape    SurfaceExtractor --file src/core/extraction.ts -> real members
//   stop     --json                                       -> no c80d remains
//   verify   celeriant_msg/src/lib.rs (Rust, if cargo)    -> clean, exit 0
//
// Expected RED today: `shape` is refused with exit 2 ("command shape is not
// available yet"). Exactly one loud surface failure is reported; the live
// dogfood test skips while shape is missing. The Rust verify leg does not
// depend on `shape` and still runs when cargo and the fixture are present.
//
// Isolation: every test builds a fresh C80_RUNTIME_DIR from
// fs.realpathSync(fs.mkdtempSync(...)) at 0700, stops its daemon with
// `c80 stop`, and test.after kills every tracked pid as a backstop.
//
// Run: SKIP_LIVE=1 node --test test/c80p3-dogfood.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..");
const CANON_REPO = (() => {
  try {
    return fs.realpathSync(REPO);
  } catch {
    return REPO;
  }
})();
const BIN = path.join(REPO, "dist", "c80.cjs");
const NODE = process.execPath;

// ---------------------------------------------------------------------------
// Scratch + daemon bookkeeping.
// ---------------------------------------------------------------------------

const scratch = [];
const tracked = []; // { root, runtimeDir } to stop in test.after
const livePids = new Set();

const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p3-dogfood-${tag}-`)));
  scratch.push(root);
  return root;
};

// Required isolation rule: a real 0700 C80_RUNTIME_DIR from mktemp + realpath.
const mkRuntime = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p3-dogfood-${tag}-`)));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* isolation still holds by unique path */
  }
  scratch.push(dir);
  return dir;
};

const track = (root, runtimeDir) => tracked.push({ root, runtimeDir });

// ---------------------------------------------------------------------------
// CLI invocation helpers.
// ---------------------------------------------------------------------------

const cliEnv = (runtimeDir, extra) => {
  const env = { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" };
  if (extra) Object.assign(env, extra);
  return env;
};

const runCli = (args, opts = {}) =>
  spawnSync(NODE, [BIN, ...args], {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 180000,
    maxBuffer: 16 * 1024 * 1024,
    env: cliEnv(opts.runtimeDir, opts.env),
  });

const parseEnvelope = (res, label) => {
  const stdout = res.stdout || "";
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    assert.fail(
      `${label}: stdout must be exactly one JSON object; status=${res.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    assert.fail(
      `${label}: stdout is not a single JSON value (${e.message}); status=${res.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stopNow = (root, runtimeDir) => {
  try {
    const status = runCli(["status", "--root", root, "--json"], {
      cwd: root,
      runtimeDir,
      timeout: 30000,
    });
    if (status.status === 0) {
      try {
        const env = JSON.parse((status.stdout || "").trim());
        if (env && env.result && Number.isInteger(env.result.pid)) livePids.add(env.result.pid);
      } catch {
        /* status output is not this file's concern */
      }
    }
  } catch {
    /* fall through to stop + the pid backstop */
  }
  try {
    runCli(["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 30000 });
  } catch {
    /* test.after retries */
  }
};

// ---------------------------------------------------------------------------
// Process-table helpers (macOS-compatible `ps -axo pid=,command=`). Both terms
// are required: the daemon bundle path and the canonical repo root. That
// excludes LSP children (which lack c80d.cjs) and unrelated daemons.
// ---------------------------------------------------------------------------

const psLines = () => {
  const res = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", timeout: 20000 });
  if (res.status !== 0) throw new Error(`ps failed: ${res.stderr || res.error}`);
  return (res.stdout || "").split("\n").filter((line) => line.trim().length > 0);
};

const daemonProcesses = (canonicalRoot) =>
  psLines().filter((line) => line.includes("c80d.cjs") && line.includes(canonicalRoot));

const waitForNoDaemon = async (canonicalRoot, timeoutMs = 6000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (daemonProcesses(canonicalRoot).length === 0) return true;
    await sleep(150);
  }
  return daemonProcesses(canonicalRoot).length === 0;
};

// ---------------------------------------------------------------------------
// Surface guard: one loud failure while `shape` is missing. The probe only
// detects the specific "not available yet" refusal, so a present-but-broken
// shape still fails the live dogfood test on its own merits.
// ---------------------------------------------------------------------------

const surfaceRefusal = (res) => {
  const trimmed = (res.stdout || "").trim();
  if (!trimmed.startsWith("{")) return null;
  let env;
  try {
    env = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!env || env.ok !== false || !env.error) return null;
  const message = String(env.error.message || "");
  if (/not available|not implemented|unknown command|unrecognized/i.test(message)) return message;
  return null;
};

const probeShapeSurface = () => {
  if (!fs.existsSync(BIN)) return `dist/c80.cjs is missing at ${BIN}`;
  const probeRoot = mkTmp("surface-probe");
  const runtimeDir = mkRuntime("surface-probe-rt");
  const res = runCli(["shape", "__surface_probe__", "--lang", "c80-probe-no-such-lang", "--json"], {
    cwd: probeRoot,
    runtimeDir,
    timeout: 60000,
  });
  if (res.error) return `shape probe could not run: ${res.error.message}`;

  const refusal = surfaceRefusal(res);
  if (refusal) {
    return (
      `c80 shape is not implemented yet (exit ${res.status}): ${JSON.stringify(refusal)}. ` +
      `Live dogfooding requires c80 shape <TypeName> --file <path> --json to resolve SurfaceExtractor.`
    );
  }
  return null;
};

const surfaceError = probeShapeSurface();

test("surface: c80 shape is implemented for live dogfooding", () => {
  if (surfaceError) assert.fail(surfaceError);
  assert.ok(true, "c80 shape answered without the 'not available yet' refusal");
});

const gtest = (name, fn) =>
  test(name, (ctx) => {
    if (surfaceError) return ctx.skip(surfaceError);
    return fn(ctx);
  });

// ===========================================================================
// 7. Live self-dogfooding on column-80 itself.
// ===========================================================================

gtest("dogfood: column-80 verify is clean, shape SurfaceExtractor returns real members, and stop leaves no c80d [surface: Phase 3 'Live self-dogfooding test on column-80 itself passes end-to-end under isolated C80_RUNTIME_DIR']", async () => {
  const runtimeDir = mkRuntime("self-rt");
  track(REPO, runtimeDir);

  try {
    // -- verify -----------------------------------------------------------
    const verifyRes = runCli(["verify", "src/core/extraction.ts", "--json"], {
      cwd: REPO,
      runtimeDir,
      timeout: 240000,
    });
    assert.strictEqual(
      verifyRes.status,
      0,
      `column-80 verify src/core/extraction.ts exits 0; stdout=${JSON.stringify(verifyRes.stdout)} stderr=${JSON.stringify(verifyRes.stderr)}`
    );
    const verifyEnv = parseEnvelope(verifyRes, "dogfood verify");
    assert.strictEqual(verifyEnv.ok, true);
    assert.strictEqual(verifyEnv.command, "verify");
    assert.ok(verifyEnv.result && typeof verifyEnv.result === "object", "verify result is present");
    assert.strictEqual(verifyEnv.result.verdict, "clean", `verify is clean, got ${JSON.stringify(verifyEnv.result.verdict)}`);

    // -- shape ------------------------------------------------------------
    const shapeRes = runCli(["shape", "SurfaceExtractor", "--file", "src/core/extraction.ts", "--json"], {
      cwd: REPO,
      runtimeDir,
      timeout: 240000,
    });
    assert.strictEqual(
      shapeRes.status,
      0,
      `column-80 shape SurfaceExtractor exits 0; stdout=${JSON.stringify(shapeRes.stdout)} stderr=${JSON.stringify(shapeRes.stderr)}`
    );
    const shapeEnv = parseEnvelope(shapeRes, "dogfood shape");
    assert.strictEqual(shapeEnv.ok, true);
    assert.strictEqual(shapeEnv.command, "shape");
    assert.ok(shapeEnv.result && typeof shapeEnv.result === "object", "shape result is present");
    const shape = shapeEnv.result;
    assert.strictEqual(shape.typeName, "SurfaceExtractor");
    assert.ok(Array.isArray(shape.defs) && shape.defs.length > 0, `defs is a non-empty array, got ${JSON.stringify(shape.defs)}`);
    assert.strictEqual(typeof shape.block, "string");
    assert.ok(shape.block.trim().length > 0, "block is a non-empty rendered shape");

    const rendered = `${shape.block}\n${JSON.stringify(shape.defs)}`;
    assert.ok(
      /completeMembers|hoverSurface/.test(rendered),
      `the shape must include at least one real SurfaceExtractor member (completeMembers or hoverSurface); got ${JSON.stringify(rendered.slice(0, 3000))}`
    );

    // -- stop -------------------------------------------------------------
    const stopRes = runCli(["stop", "--json"], { cwd: REPO, runtimeDir, timeout: 60000 });
    assert.strictEqual(
      stopRes.status,
      0,
      `c80 stop exits 0; stdout=${JSON.stringify(stopRes.stdout)} stderr=${JSON.stringify(stopRes.stderr)}`
    );
    const stopEnv = parseEnvelope(stopRes, "dogfood stop");
    assert.strictEqual(stopEnv.ok, true);
    assert.strictEqual(stopEnv.command, "stop");

    const gone = await waitForNoDaemon(CANON_REPO);
    assert.ok(
      gone,
      `no dist/c80d.cjs process for this root may remain after stop; found ${JSON.stringify(daemonProcesses(CANON_REPO))}`
    );
  } finally {
    stopNow(REPO, runtimeDir);
  }
});

// ===========================================================================
// 8. Rust verify dogfood (zero-LSP; needs cargo, not rust-analyzer).
//
// This leg does not depend on `shape`, so it runs independently of the
// surface guard: `c80 verify` is a Phase 1 surface and is proven here against
// a real Rust workspace.
// ===========================================================================

test("dogfood: c80 verify of celeriant_msg/src/lib.rs is clean, languageId rust", (ctx) => {
  if (!fs.existsSync(BIN)) return ctx.skip(`dist/c80.cjs is missing at ${BIN}`);

  const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8", timeout: 20000 });
  if (cargo.error || cargo.status !== 0) {
    return ctx.skip("cargo is not on PATH; the Rust toolchain is absent");
  }

  const libRs = path.join(os.homedir(), "work", "celeriant", "celeriant-db", "celeriant_msg", "src", "lib.rs");
  if (!fs.existsSync(libRs)) {
    return ctx.skip(`the Rust dogfood fixture is not present at ${libRs}`);
  }
  const crateRoot = path.dirname(path.dirname(libRs));

  const runtimeDir = mkRuntime("rust-rt");
  track(crateRoot, runtimeDir);

  try {
    const res = runCli(["verify", libRs, "--json"], { cwd: crateRoot, runtimeDir, timeout: 300000 });
    assert.strictEqual(
      res.status,
      0,
      `Rust verify exits 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
    const env = parseEnvelope(res, "rust dogfood verify");
    assert.strictEqual(env.ok, true);
    assert.strictEqual(env.command, "verify");
    assert.ok(env.result && typeof env.result === "object", "result is present");
    assert.strictEqual(env.result.verdict, "clean", `Rust verify is clean, got ${JSON.stringify(env.result.verdict)}`);
    assert.strictEqual(env.result.languageId, "rust");
  } finally {
    stopNow(crateRoot, runtimeDir);
  }
});

// ===========================================================================
// Cleanup.
// ===========================================================================

test.after(async () => {
  for (const { root, runtimeDir } of tracked) stopNow(root, runtimeDir);
  for (const pid of livePids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already dead */
    }
  }
  await sleep(50);
  for (const dir of scratch) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});
