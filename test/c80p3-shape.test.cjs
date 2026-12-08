// Blind oracle: Phase 3 `c80 shape` (docs/c80-cli/01-daemon-verify-shape/goal.md,
// Phase 3; frozen contract in docs/c80-cli/01-daemon-verify-shape/.oracle-p3.md).
//
// Black-box only. Nothing here reads src/**. Every test drives the built
// `node dist/c80.cjs shape ...` bundle against a throwaway TypeScript project
// and inspects the `--json` envelope.
//
// Expected RED today: `shape` is refused with exit 2 and
// {"ok":false,"error":{"code":"usage","message":"command shape is not available
// yet"}}. Exactly one loud surface failure is reported; the remaining tests
// skip while the surface is missing. Once `shape` lands the whole suite runs.
//
// Isolation: every test builds a fresh C80_RUNTIME_DIR from
// fs.realpathSync(fs.mkdtempSync(...)) at 0700, stops its daemon with
// `c80 stop`, and test.after kills every tracked pid as a backstop.
//
// Run: SKIP_LIVE=1 node --test test/c80p3-shape.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const NODE = process.execPath;
const TYPESCRIPT = path.join(REPO, "node_modules", "typescript");

// ---------------------------------------------------------------------------
// Scratch + daemon bookkeeping.
// ---------------------------------------------------------------------------

const scratch = [];
const tracked = []; // { root, runtimeDir } to stop in test.after
const livePids = new Set();

const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p3-shape-${tag}-`)));
  scratch.push(root);
  return root;
};

// Required isolation rule: a real 0700 C80_RUNTIME_DIR from mktemp + realpath.
const mkRuntime = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p3-shape-${tag}-`)));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* isolation still holds by unique path; the mode is belt-and-braces */
  }
  scratch.push(dir);
  return dir;
};

const track = (root, runtimeDir) => tracked.push({ root, runtimeDir });

// ---------------------------------------------------------------------------
// CLI invocation helpers.
// ---------------------------------------------------------------------------

const cliEnv = (runtimeDir, extra) => {
  // Pin the idle timeout high so an inherited C80_IDLE_MS cannot reap a daemon
  // mid-assertion.
  const env = { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" };
  if (extra) Object.assign(env, extra);
  return env;
};

const runCli = (args, opts = {}) =>
  spawnSync(NODE, [BIN, ...args], {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 120000,
    maxBuffer: 16 * 1024 * 1024,
    env: cliEnv(opts.runtimeDir, opts.env),
  });

// `--json` prints exactly one JSON object on stdout. Parsing the WHOLE trimmed
// stdout (not a substring) proves no log line was mixed in.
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

// Stop the daemon for this root/runtime dir and remember its pid so test.after
// can SIGKILL it if graceful shutdown ever misses.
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
        /* status output is not the contract's concern here */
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
// Fixtures.
// ---------------------------------------------------------------------------

const write = (target, content) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

// The oracle's own tsc is resolved locally (version honesty); each throwaway
// project is given the repo's installed typescript through a symlink.
const linkTypeScript = (root) => {
  const nm = path.join(root, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
};

// Address <- Customer <- Order, with main.ts importing Order. The shape walk
// must discover all three transitively, each once.
const makeMultiFileFixture = (tag) => {
  const root = mkTmp(tag);
  write(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }, null, 2) + "\n"
  );
  write(
    path.join(root, "src", "types.ts"),
    [
      "export interface Address {",
      "  street: string;",
      "  city: string;",
      "}",
      "",
      "export interface Customer {",
      "  name: string;",
      "  address: Address;",
      "}",
      "",
      "export interface Order {",
      "  id: string;",
      "  customer: Customer;",
      "}",
      "",
    ].join("\n")
  );
  write(
    path.join(root, "src", "main.ts"),
    ['import { Order } from "./types";', "", "export function useOrder(): Order {", "  return {} as Order;", "}", ""].join(
      "\n"
    )
  );
  linkTypeScript(root);
  return root;
};

// ---------------------------------------------------------------------------
// Surface guard: one loud failure, every other test skips while the shape
// surface is missing.
//
// The current build answers every Shape invocation with the exact refusal
// "command shape is not available yet" (exit 2, error.code "usage"). Detect
// that specific refusal rather than treating every exit-2 as "missing", so a
// present-but-broken shape still fails each test on its own merits.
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
  if (/not available|not implemented|unknown command|unrecognized/i.test(message)) {
    return message;
  }
  return null;
};

const probeShapeSurface = () => {
  if (!fs.existsSync(BIN)) return `dist/c80.cjs is missing at ${BIN}`;
  if (!fs.existsSync(TYPESCRIPT)) return `the fixture needs the repo's installed typescript at ${TYPESCRIPT}`;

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
      `Frozen contract: c80 shape <TypeName> [--file|--lang] [--budget] --json resolves through ` +
      `resolveCrossFileShape + walkDataShape + importLineFor and exits 0.`
    );
  }
  return null;
};

const surfaceError = probeShapeSurface();

test("surface: c80 shape is implemented", () => {
  if (surfaceError) assert.fail(surfaceError);
  assert.ok(true, "c80 shape answered without the 'not available yet' refusal");
});

const gtest = (name, fn) =>
  test(name, (ctx) => {
    if (surfaceError) return ctx.skip(surfaceError);
    return fn(ctx);
  });

// ===========================================================================
// 1. Multi-file TS shape.
// ===========================================================================

gtest("shape: Order resolves transitively through Customer to Address, with importLine and definedIn [surface: Phase 3 'c80 shape on a multi-file TypeScript fixture returns transitive local field shapes and importLine']", () => {
  const root = makeMultiFileFixture("multi");
  const runtimeDir = mkRuntime("multi-rt");
  track(root, runtimeDir);

  try {
    const res = runCli(["shape", "Order", "--file", "src/main.ts", "--json"], {
      cwd: root,
      runtimeDir,
      timeout: 180000,
    });
    assert.strictEqual(
      res.status,
      0,
      `shape Order exits 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );

    const env = parseEnvelope(res, "shape Order");
    assert.strictEqual(env.ok, true, "a resolved shape is ok");
    assert.strictEqual(env.command, "shape", "the envelope names the shape command");
    assert.ok(env.result && typeof env.result === "object", "result is present");

    const r = env.result;
    assert.strictEqual(r.typeName, "Order");
    assert.strictEqual(r.languageId, "typescript");

    assert.strictEqual(
      typeof r.definedIn,
      "string",
      `result.definedIn is an absolute path to the defining file, got ${JSON.stringify(r.definedIn)}`
    );
    assert.strictEqual(path.basename(r.definedIn), "types.ts", `Order is defined in types.ts, got ${JSON.stringify(r.definedIn)}`);

    assert.strictEqual(typeof r.importLine, "string", "result.importLine is a TypeScript import");
    assert.ok(/\bimport\b/.test(r.importLine), `importLine must be an import statement, got ${JSON.stringify(r.importLine)}`);
    assert.ok(/\bOrder\b/.test(r.importLine), `importLine names Order, got ${JSON.stringify(r.importLine)}`);
    assert.ok(/types/.test(r.importLine), `importLine references ./types, got ${JSON.stringify(r.importLine)}`);

    assert.ok(Array.isArray(r.defs), "result.defs is an array");
    assert.ok(r.defs.length >= 3, `result.defs carries the transitive shapes, got ${JSON.stringify(r.defs)}`);

    const names = r.defs.map((d) => d && d.name);
    for (const expected of ["Order", "Customer", "Address"]) {
      assert.strictEqual(
        names.filter((n) => n === expected).length,
        1,
        `result.defs must name ${expected} exactly once (transitive, deduplicated); got ${JSON.stringify(names)}`
      );
    }
    for (const def of r.defs) {
      assert.strictEqual(typeof def.name, "string", "every def has a name");
      assert.strictEqual(typeof def.def, "string", `the ${JSON.stringify(def.name)} def is a string`);
      assert.ok(def.def.trim().length > 0, `the ${JSON.stringify(def.name)} def is non-empty`);
    }

    assert.strictEqual(typeof r.block, "string", "result.block is a rendered string");
    assert.ok(r.block.trim().length > 0, "result.block is non-empty");
    for (const expected of ["Order", "Customer", "Address"]) {
      assert.ok(r.block.includes(expected), `result.block renders ${expected}; got ${JSON.stringify(r.block)}`);
    }

    assert.ok(env.meta && typeof env.meta.workspaceRoot === "string", "meta.workspaceRoot is present");
    assert.ok(Array.isArray(env.meta.warnings), "meta.warnings is an array");
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// 2. Tight budget drops honestly.
// ===========================================================================

gtest("shape: --budget 20 drops honestly via droppedBy with a named bound, never silent truncation [surface: Phase 3 'explicit droppedBy when --budget is tight']", () => {
  const root = makeMultiFileFixture("budget");
  const runtimeDir = mkRuntime("budget-rt");
  track(root, runtimeDir);

  try {
    const res = runCli(["shape", "Order", "--file", "src/main.ts", "--budget", "20", "--json"], {
      cwd: root,
      runtimeDir,
      timeout: 180000,
    });
    assert.strictEqual(
      res.status,
      0,
      `a tight budget still resolves (exit 0); stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );

    const env = parseEnvelope(res, "shape Order budget 20");
    assert.strictEqual(env.ok, true);
    assert.ok(env.result && typeof env.result === "object", "result is present");
    const r = env.result;

    assert.ok(Array.isArray(r.droppedBy), "result.droppedBy is an array");
    assert.ok(
      r.droppedBy.length >= 1,
      `a tight data-shape token budget must report at least one drop, got ${JSON.stringify(r.droppedBy)}`
    );

    const allowed = new Set(["total-types", "breadth", "budget", "member-floor"]);
    for (const entry of r.droppedBy) {
      assert.ok(entry && typeof entry === "object", "every droppedBy entry is an object");
      assert.strictEqual(typeof entry.name, "string", "every droppedBy entry names the dropped symbol");
      assert.ok(entry.name.trim().length > 0, "the dropped name is non-empty");
      assert.ok(
        allowed.has(entry.cause),
        `droppedBy cause must name the bound (${[...allowed].join(", ")}), got ${JSON.stringify(entry.cause)}`
      );
    }

    const defNames = new Set((Array.isArray(r.defs) ? r.defs : []).map((d) => d && d.name));
    for (const entry of r.droppedBy) {
      assert.ok(
        !defNames.has(entry.name),
        `a dropped name must never also appear in result.defs; ${JSON.stringify(entry.name)} is in both`
      );
    }
    if (Array.isArray(r.dropped)) {
      for (const name of r.dropped) {
        assert.ok(!defNames.has(name), `result.dropped name ${JSON.stringify(name)} must not also appear in result.defs`);
      }
    }
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// 3. Polyglot ambiguity.
// ===========================================================================

gtest("shape: a Rust+TypeScript repo with neither --file nor --lang refuses with ambiguous-language naming the candidates [surface: Phase 3 'polyglot (Rust + TS) fixture returns exit 2 + error.code ambiguous-language']", () => {
  const root = mkTmp("polyglot");
  write(
    path.join(root, "Cargo.toml"),
    ['[package]', 'name = "c80p3-polyglot"', 'version = "0.1.0"', 'edition = "2021"', "", "[lib]", 'path = "src/lib.rs"', ""].join(
      "\n"
    )
  );
  write(path.join(root, "src", "lib.rs"), "pub struct Order {\n    pub id: u32,\n}\n");
  write(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }, null, 2) + "\n"
  );
  write(path.join(root, "src", "a.ts"), "export interface Thing { a: number }\n");

  const runtimeDir = mkRuntime("polyglot-rt");
  track(root, runtimeDir);

  try {
    const res = runCli(["shape", "Order", "--json"], { cwd: root, runtimeDir, timeout: 120000 });
    assert.strictEqual(
      res.status,
      2,
      `an ambiguous polyglot shape is a refusal (exit 2); stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );

    const env = parseEnvelope(res, "ambiguous shape");
    assert.strictEqual(env.ok, false, "an ambiguity refusal is not ok");
    assert.strictEqual(env.command, "shape");
    assert.ok(env.error && typeof env.error === "object", "the envelope carries the refusal");
    assert.strictEqual(env.error.code, "ambiguous-language");

    const message = String(env.error.message || "");
    const lower = message.toLowerCase();
    const namesBothLanguages = lower.includes("rust") && lower.includes("typescript");
    const namesBothCandidates =
      (lower.includes("cargo.toml") || lower.includes("src/lib.rs")) &&
      (lower.includes("tsconfig.json") || lower.includes("src/a.ts"));
    assert.ok(message.trim().length > 0, "the refusal message is non-empty");
    assert.ok(
      namesBothLanguages || namesBothCandidates,
      `the ambiguity message must name both candidate languages or their paths; got ${JSON.stringify(message)}`
    );
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// 4. Unknown type refuses honestly.
// ===========================================================================

gtest("shape: an unknown type refuses with exit 2 and ok:false, never an empty success [surface: Phase 3 'unknown type is a refusal, not an empty success']", () => {
  const root = makeMultiFileFixture("unknown");
  const runtimeDir = mkRuntime("unknown-rt");
  track(root, runtimeDir);

  try {
    const res = runCli(["shape", "NoSuchType", "--lang", "typescript", "--json"], {
      cwd: root,
      runtimeDir,
      timeout: 180000,
    });
    assert.strictEqual(
      res.status,
      2,
      `an unknown type refuses with exit 2; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );

    const env = parseEnvelope(res, "shape NoSuchType");
    assert.strictEqual(env.ok, false, "an unknown type is a refusal, not a successful empty shape");
    assert.strictEqual(env.command, "shape");
    assert.ok(env.error && typeof env.error === "object", "the refusal is explained in error");
    assert.strictEqual(typeof env.error.code, "string", "the refusal carries a stable error code");
    assert.ok(String(env.error.message || "").trim().length > 0, "the refusal message is non-empty");
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// Cleanup: stop every daemon this file started, SIGKILL tracked pids as a
// backstop, then remove scratch dirs.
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
  // Give a SIGKILL'd daemon a moment to leave the process table before the
  // scratch dirs (and any open sockets) are removed.
  await sleep(50);
  for (const dir of scratch) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});
