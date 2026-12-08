// Black-box Blind Oracle contract tests for session-v80 Phase 2:
//   1. Real per-language `c80 verify --remediate` (TypeScript, Rust Cargo workspace, Go, Python)
//   2. Rust `RaLspExtractor` parity, CLI-side Rust addressing, and `documentSymbols(uri)` promotion
//   3. Cold Python `c80 shape` (no prior `warm`)
//   4. TS `shapeCore` fidelity, `--budget` honesty, and `--lang` importLine
//
// Bound strictly to session-v80/goal.md (Phase 2) and the public CLI / bundleCore contract.
// Run: SKIP_LIVE=1 node --test test/c80-v80-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

// Belt-and-suspenders tracking so test.after guarantees zero orphan daemons or temp dirs.
const activeSandboxes = new Set();

function hasBinary(name) {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
        C80_RUNTIME_DIR: runtimeDir,
        ...envExtra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(
          new Error(
            `c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`
          )
        );
        return;
      }
      let json;
      let parseError;
      if (args.includes("--json")) {
        try {
          json = JSON.parse(stdout);
        } catch (err) {
          parseError = err;
        }
      }
      resolve({ status: code, signal, stdout, stderr, json, parseError });
    });
  });
}

function stopDaemonSync(root, runtimeDir) {
  spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
    cwd: root,
    env: {
      ...process.env,
      PATH: PATH_WITH_BIN,
      C80_RUNTIME_DIR: runtimeDir,
    },
    encoding: "utf8",
    timeout: 15000,
  });
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  // Stop daemon at workspace root and any recorded sub-roots (guards against pre-fix key mismatches).
  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    if (fs.existsSync(r)) {
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 15000,
        });
      } catch {
        // Best-effort shutdown.
      }
    }
  }

  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withIsolatedWorkspace(prefix, fn) {
  const runtimeDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80-p2-rt-${prefix}-`))
  );
  fs.chmodSync(runtimeDir, 0o700);

  const ws = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80-p2-ws-${prefix}-`))
  );
  // Real git repo root so repoRootFor resolves identically from ws and any nested subdir.
  spawnSync("git", ["init", "-q"], { cwd: ws, encoding: "utf8" });

  const sb = { runtimeDir, ws, extraRoots: [] };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function linkTypeScript(ws) {
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules", "typescript"),
    path.join(nm, "typescript"),
    "dir"
  );
}

function assertValidJsonEnvelope(res, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `expected valid single-object JSON on stdout; parse error: ${res.parseError?.message}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assert.ok(res.json && typeof res.json === "object", "JSON envelope must be an object");
  assert.strictEqual(res.json.command, expectedCommand, `expected command=${expectedCommand}`);
  assert.ok(res.json.meta && typeof res.json.meta === "object", "meta must be an object");
  assert.ok(Array.isArray(res.json.meta.warnings), "meta.warnings must be an array");
}

// ---------------------------------------------------------------------------
// Bundle core headless transports once for Group 2 prototype surface checks
// ---------------------------------------------------------------------------
let transportMod = {};
let transportBundleCleanup = () => {};
let transportBundleError;
try {
  ({ mod: transportMod, cleanup: transportBundleCleanup } = bundleCore(
    "c80-v80-p2-transports",
    `export { RaLspExtractor } from "../src/core/raLspClient";\n` +
      `export { GoLspExtractor } from "../src/core/goLspExtractor";\n` +
      `export { PyLspExtractor } from "../src/core/pyLspExtractor";\n` +
      `export { CsLspExtractor } from "../src/core/csLspExtractor";\n` +
      `export { TsLsExtractor } from "../src/core/tsLsExtractor";\n`
  ));
} catch (err) {
  transportBundleError = err;
}

test.after(() => {
  transportBundleCleanup();
  for (const sb of [...activeSandboxes]) {
    activeSandboxes.delete(sb);
    for (const r of [sb.ws, ...sb.extraRoots]) {
      if (fs.existsSync(r)) {
        try {
          stopDaemonSync(r, sb.runtimeDir);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    fs.rmSync(sb.ws, { recursive: true, force: true });
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. Rust RaLspExtractor parity + documentSymbols(uri) promotion (bundleCore)
// ===========================================================================

test("P2-2a: RaLspExtractor does not expose resolveTypeCursorByName (RaCommandExtractor parity)", () => {
  assert.strictEqual(
    transportBundleError,
    undefined,
    `failed to bundle core transports: ${transportBundleError?.message}`
  );
  const { RaLspExtractor } = transportMod;
  assert.strictEqual(typeof RaLspExtractor, "function", "RaLspExtractor must be a class");
  assert.strictEqual(
    RaLspExtractor.prototype.resolveTypeCursorByName,
    undefined,
    "RaLspExtractor.prototype.resolveTypeCursorByName must be undefined to preserve parity with RaCommandExtractor"
  );
});

test("P2-2b: all 5 headless transports promote documentSymbols(uri) while keeping documentSymbolsForTest", () => {
  assert.strictEqual(
    transportBundleError,
    undefined,
    `failed to bundle core transports: ${transportBundleError?.message}`
  );
  const transports = [
    ["RaLspExtractor", transportMod.RaLspExtractor],
    ["GoLspExtractor", transportMod.GoLspExtractor],
    ["PyLspExtractor", transportMod.PyLspExtractor],
    ["CsLspExtractor", transportMod.CsLspExtractor],
    ["TsLsExtractor", transportMod.TsLsExtractor],
  ];
  for (const [name, cls] of transports) {
    assert.strictEqual(typeof cls, "function", `${name} must export a class`);
    assert.strictEqual(
      typeof cls.prototype.documentSymbols,
      "function",
      `${name}.prototype.documentSymbols must be a promoted public function`
    );
    assert.strictEqual(
      typeof cls.prototype.documentSymbolsForTest,
      "function",
      `${name}.prototype.documentSymbolsForTest must remain a backward-compatible function`
    );
  }
});

// ===========================================================================
// 1. Real per-language `c80 verify --remediate` (TS, Rust, Go, Python)
// ===========================================================================

test("P2-1a: TypeScript verify --remediate extracts real Order members on TS2339", async () => {
  await withIsolatedWorkspace("ts-2339", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            moduleResolution: "node",
            strict: true,
            noEmit: true,
          },
          include: ["src"],
        },
        null,
        2
      ),
      "src/model.ts": [
        "export interface Order {",
        "  id: string;",
        "  computeTotal(): number;",
        "}",
        "",
      ].join("\n"),
      "src/use.ts": [
        'import { Order } from "./model";',
        "",
        "export function checkOrder(order: Order): number {",
        "  return order.bogusMethod();",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(
      ["verify", "src/use.ts", "--remediate", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir }
    );
    assertValidJsonEnvelope(res, "verify");
    assert.strictEqual(res.status, 1, `expected exit 1 on TS2339, got ${res.status}\n${res.stdout}`);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(res.json.result.verdict, "errors");

    const rem = res.json.result.remediation;
    assert.ok(Array.isArray(rem) && rem.length >= 1, `expected remediation entries, got ${JSON.stringify(rem)}`);
    assert.strictEqual(
      rem[0].hallucinationClass,
      "unresolved-method",
      `expected unresolved-method, got ${JSON.stringify(rem[0])}`
    );
    assert.strictEqual(typeof rem[0].payload, "string");
    assert.ok(
      rem[0].payload.includes("computeTotal"),
      `expected real extracted member 'computeTotal' in remediation payload, got:\n${rem[0].payload}`
    );
  });
});

test("P2-1a-import: TypeScript verify --remediate produces non-empty qualifyEdit on TS2304 with sole value provider", async () => {
  await withIsolatedWorkspace("ts-2304", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            moduleResolution: "node",
            strict: true,
            noEmit: true,
          },
          include: ["src"],
        },
        null,
        2
      ),
      "src/pricing.ts": [
        "export function computeTaxAmount(subtotal: number): number {",
        "  return subtotal * 0.1;",
        "}",
        "",
      ].join("\n"),
      "src/use.ts": [
        "export function finalPrice(subtotal: number): number {",
        "  return subtotal + computeTaxAmount(subtotal);",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(
      ["verify", "src/use.ts", "--remediate", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir }
    );
    assertValidJsonEnvelope(res, "verify");
    assert.strictEqual(res.status, 1, `expected exit 1 on TS2304, got ${res.status}\n${res.stdout}`);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(res.json.result.verdict, "errors");

    const rem = res.json.result.remediation;
    assert.ok(Array.isArray(rem) && rem.length >= 1, `expected remediation entries, got ${JSON.stringify(rem)}`);
    assert.notStrictEqual(
      rem[0].hallucinationClass,
      "unclassified",
      `expected classified TS2304 hallucination, got ${JSON.stringify(rem[0])}`
    );
    assert.ok(
      rem[0].qualifyEdit && typeof rem[0].qualifyEdit === "object",
      `expected qualifyEdit on TS2304 sole value provider, got ${JSON.stringify(rem[0])}`
    );
    assert.ok(
      rem[0].qualifyEdit.range && typeof rem[0].qualifyEdit.range === "object",
      `expected qualifyEdit.range object, got ${JSON.stringify(rem[0].qualifyEdit)}`
    );
    assert.strictEqual(
      typeof rem[0].qualifyEdit.newText,
      "string",
      `expected qualifyEdit.newText string, got ${JSON.stringify(rem[0].qualifyEdit)}`
    );
    assert.ok(
      rem[0].qualifyEdit.newText.trim().length > 0,
      `expected non-empty qualifyEdit.newText, got ${JSON.stringify(rem[0].qualifyEdit)}`
    );
  });
});

test("P2-1b: Rust Cargo workspace verify --remediate extracts real methods and reuses single workspace extractor", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rust-ws-remediate", async (sb) => {
    sb.extraRoots.push(path.join(sb.ws, "crate_a"));
    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crate_a"]',
        'resolver = "2"',
        "",
      ].join("\n"),
      "crate_a/Cargo.toml": [
        "[package]",
        'name = "crate_a"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "crate_a/src/model.rs": [
        "pub struct Address {",
        "    pub city: String,",
        "}",
        "",
        "pub struct Order {",
        "    pub id: u64,",
        "    pub addr: Address,",
        "}",
        "",
        "impl Order {",
        "    pub fn total(&self) -> u64 {",
        "        self.id",
        "    }",
        "}",
        "",
      ].join("\n"),
      "crate_a/src/lib.rs": [
        "pub mod model;",
        "",
        "use model::Order;",
        "",
        "pub fn broken(o: &Order) -> u64 {",
        "    o.bogus()",
        "}",
        "",
      ].join("\n"),
    });

    // 1. Warm the workspace root via `c80 shape Order --lang rust --json`.
    await t.test("1b-1: c80 shape Order warms the Cargo workspace root", async () => {
      const shapeRes = await runC80(
        ["shape", "Order", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 90000 }
      );
      assertValidJsonEnvelope(shapeRes, "shape");
      assert.strictEqual(
        shapeRes.status,
        0,
        `expected shape Order exit 0, got ${shapeRes.status}\n${shapeRes.stdout}\n${shapeRes.stderr}`
      );
      assert.strictEqual(shapeRes.json.ok, true);
    });

    // 2. Run `c80 verify crate_a/src/lib.rs --remediate --json`.
    await t.test("1b-2: c80 verify crate_a/src/lib.rs --remediate extracts real Order method 'total'", async () => {
      const verifyRes = await runC80(
        ["verify", "crate_a/src/lib.rs", "--remediate", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 90000 }
      );
      assertValidJsonEnvelope(verifyRes, "verify");
      assert.strictEqual(
        verifyRes.status,
        1,
        `expected verify exit 1 on E0599, got ${verifyRes.status}\n${verifyRes.stdout}`
      );
      assert.strictEqual(verifyRes.json.ok, true);
      assert.strictEqual(verifyRes.json.result.verdict, "errors");

      const rem = verifyRes.json.result.remediation;
      assert.ok(Array.isArray(rem) && rem.length >= 1, `expected remediation entries, got ${JSON.stringify(rem)}`);
      assert.strictEqual(
        rem[0].hallucinationClass,
        "unresolved-method",
        `expected unresolved-method on E0599, got ${JSON.stringify(rem[0])}`
      );
      assert.strictEqual(typeof rem[0].payload, "string");
      assert.ok(
        rem[0].payload.includes("total"),
        `expected extracted Order method 'total' in Rust remediation payload, got:\n${rem[0].payload}`
      );
    });

    // 3. Assert `c80 status --json` has EXACTLY ONE rust extractor keyed at the Cargo workspace root.
    await t.test("1b-3: c80 status reports EXACTLY ONE rust extractor keyed at Cargo workspace root", async () => {
      const statusRes = await runC80(["status", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assertValidJsonEnvelope(statusRes, "status");
      assert.strictEqual(statusRes.status, 0);
      assert.strictEqual(statusRes.json.result.running, true);

      const extractors = statusRes.json.result.extractors || [];
      const rustExtractors = extractors.filter((e) => e.languageId === "rust");
      assert.strictEqual(
        rustExtractors.length,
        1,
        `expected EXACTLY ONE rust extractor (at workspace root), got ${JSON.stringify(rustExtractors)}`
      );
      assert.strictEqual(
        rustExtractors[0].projectRoot,
        sb.ws,
        `expected rust extractor keyed at Cargo workspace root ${sb.ws}, got ${rustExtractors[0].projectRoot}`
      );
    });
  });
});

test("P2-1b-nowait: cold Rust verify --remediate --no-wait emits valid JSON and never malformed qualifyEdit {}", async (ctx) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    ctx.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rust-nowait", async (sb) => {
    sb.extraRoots.push(path.join(sb.ws, "crate_a"));
    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crate_a"]',
        'resolver = "2"',
        "",
      ].join("\n"),
      "crate_a/Cargo.toml": [
        "[package]",
        'name = "crate_a"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "crate_a/src/model.rs": [
        "pub struct Address {",
        "    pub city: String,",
        "}",
        "",
      ].join("\n"),
      "crate_a/src/lib.rs": [
        "pub mod model;",
        "",
        "pub fn make_addr() -> Address {",
        '    Address { city: String::from("NYC") }',
        "}",
        "",
      ].join("\n"),
    });

    // Cold runtime: zero prior warm/status calls.
    const res = await runC80(
      ["verify", "crate_a/src/lib.rs", "--remediate", "--no-wait", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 45000 }
    );
    assertValidJsonEnvelope(res, "verify");
    assert.ok(
      res.status === 1 || res.status === 2,
      `expected exit 1 (errors) or 2 (warming), got ${res.status}\n${res.stdout}`
    );

    if (res.status === 2) {
      assert.strictEqual(
        res.json.error?.code,
        "warming",
        `expected error.code=warming on exit 2, got ${JSON.stringify(res.json.error)}`
      );
      return;
    }

    assert.strictEqual(res.json.result.verdict, "errors");
    const remList = res.json.result.remediation || [];
    for (const rem of remList) {
      if (rem.qualifyEdit !== undefined) {
        assert.ok(
          rem.qualifyEdit && typeof rem.qualifyEdit === "object",
          `qualifyEdit must be undefined or an object, got ${JSON.stringify(rem.qualifyEdit)}`
        );
        assert.ok(
          rem.qualifyEdit.range && typeof rem.qualifyEdit.range === "object",
          `malformed qualifyEdit with missing range (e.g. {}): ${JSON.stringify(rem.qualifyEdit)}`
        );
        assert.strictEqual(
          typeof rem.qualifyEdit.newText,
          "string",
          `malformed qualifyEdit with non-string newText: ${JSON.stringify(rem.qualifyEdit)}`
        );
        assert.ok(
          rem.qualifyEdit.newText.length > 0,
          `malformed qualifyEdit with empty newText: ${JSON.stringify(rem.qualifyEdit)}`
        );
      }
    }
    // On a brand-new cold runtime, rust-analyzer cannot already be ready in 0ms:
    // --no-wait must actually be forwarded (reporting warming in meta.warnings) rather than blocking for RA startup.
    assert.ok(
      res.json.meta.warnings.some((w) => /warm|ready|no-wait|cold|remediat/i.test(w)),
      `expected --no-wait on cold Rust runtime to report warming/degraded remediation in meta.warnings (not block waiting for RA), got warnings=${JSON.stringify(res.json.meta.warnings)}, queryMs=${res.json.meta.queryMs}`
    );
  });
});

test("P2-1c: Go verify --remediate extracts real Order methods via gopls", async (ctx) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    ctx.skip("go or gopls not found on PATH");
    return;
  }

  await withIsolatedWorkspace("go-remediate", async (sb) => {
    writeFiles(sb.ws, {
      "go.mod": ["module example.com/c80test", "", "go 1.21", ""].join("\n"),
      "model.go": [
        "package c80test",
        "",
        "type Order struct {",
        "	ID int",
        "}",
        "",
        "func (o Order) Total() int {",
        "	return o.ID",
        "}",
        "",
      ].join("\n"),
      "broken.go": [
        "package c80test",
        "",
        "func Compute(o Order) int {",
        "	return o.NonExistent()",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(
      ["verify", "broken.go", "--remediate", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
    );
    assertValidJsonEnvelope(res, "verify");
    assert.strictEqual(
      res.status,
      1,
      `expected exit 1 on Go error, got ${res.status}\n${res.stdout}\n${res.stderr}`
    );
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(res.json.result.verdict, "errors");

    const rem = res.json.result.remediation;
    assert.ok(Array.isArray(rem) && rem.length >= 1, `expected remediation entries, got ${JSON.stringify(rem)}`);
    assert.strictEqual(
      rem[0].hallucinationClass,
      "unresolved-method",
      `expected unresolved-method on Go error, got ${JSON.stringify(rem[0])}`
    );
    assert.strictEqual(typeof rem[0].payload, "string");
    assert.ok(
      rem[0].payload.includes("Total"),
      `expected extracted Go method 'Total' in remediation payload, got:\n${rem[0].payload}`
    );
  });
});

test("P2-1d: Python verify --remediate extracts real Order methods via pyright", async (ctx) => {
  if (!hasBinary("python3") || !hasBinary("pyright")) {
    ctx.skip("python3 or pyright not found on PATH");
    return;
  }

  await withIsolatedWorkspace("py-remediate", async (sb) => {
    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
      "model.py": [
        "class Order:",
        "    def __init__(self, amount: int) -> None:",
        "        self.amount = amount",
        "",
        "    def total(self) -> int:",
        "        return self.amount",
        "",
      ].join("\n"),
      "use.py": [
        "from model import Order",
        "",
        "",
        "def compute(o: Order) -> int:",
        "    return o.bogus()",
        "",
      ].join("\n"),
    });

    const res = await runC80(
      ["verify", "use.py", "--remediate", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
    );
    assertValidJsonEnvelope(res, "verify");
    assert.strictEqual(
      res.status,
      1,
      `expected exit 1 on Python error, got ${res.status}\n${res.stdout}\n${res.stderr}`
    );
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(res.json.result.verdict, "errors");

    const rem = res.json.result.remediation;
    assert.ok(Array.isArray(rem) && rem.length >= 1, `expected remediation entries, got ${JSON.stringify(rem)}`);
    assert.strictEqual(
      rem[0].hallucinationClass,
      "unresolved-method",
      `expected unresolved-method on Python error, got ${JSON.stringify(rem[0])}`
    );
    assert.strictEqual(typeof rem[0].payload, "string");
    assert.ok(
      rem[0].payload.includes("total"),
      `expected extracted Python method 'total' in remediation payload, got:\n${rem[0].payload}`
    );
  });
});

// ===========================================================================
// 2c-2d. Rust CLI-side addressing: unambiguous Order + duplicate Dup ambiguity
// ===========================================================================

test("P2-2c: Rust Cargo workspace CLI-side addressing (unambiguous Order + duplicate Dup)", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rust-addr", async (sb) => {
    sb.extraRoots.push(path.join(sb.ws, "crate_a"));
    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crate_a"]',
        'resolver = "2"',
        "",
      ].join("\n"),
      "crate_a/Cargo.toml": [
        "[package]",
        'name = "crate_a"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "crate_a/src/a.rs": [
        "pub struct Dup {",
        "    pub first: u32,",
        "}",
        "",
      ].join("\n"),
      "crate_a/src/b.rs": [
        "pub struct Dup {",
        "    pub second: String,",
        "}",
        "",
      ].join("\n"),
      "crate_a/src/model.rs": [
        "pub struct Address {",
        "    pub city: String,",
        "}",
        "",
        "pub struct Order {",
        "    pub id: u64,",
        "    pub addr: Address,",
        "}",
        "",
        "impl Order {",
        "    pub fn total(&self) -> u64 {",
        "        self.id",
        "    }",
        "}",
        "",
      ].join("\n"),
      "crate_a/src/lib.rs": [
        "pub mod a;",
        "pub mod b;",
        "pub mod model;",
        "",
      ].join("\n"),
    });

    await t.test("unambiguous Order returns Order+Address defs, total method, and use crate::model::Order;", async () => {
      const orderRes = await runC80(
        ["shape", "Order", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 90000 }
      );
      assertValidJsonEnvelope(orderRes, "shape");
      assert.strictEqual(
        orderRes.status,
        0,
        `expected exit 0 for unambiguous Rust Order, got ${orderRes.status}\n${orderRes.stdout}`
      );
      assert.strictEqual(orderRes.json.ok, true);

      const defNames = (orderRes.json.result.defs || []).map((d) => d.name);
      assert.ok(defNames.includes("Order"), `expected Order in defs, got ${JSON.stringify(defNames)}`);
      assert.ok(defNames.includes("Address"), `expected Address in defs, got ${JSON.stringify(defNames)}`);
      assert.ok(
        typeof orderRes.json.result.block === "string" && orderRes.json.result.block.includes("total"),
        `expected Order method 'total' in block, got:\n${orderRes.json.result.block}`
      );
      assert.strictEqual(
        typeof orderRes.json.result.importLine,
        "string",
        `expected importLine string, got ${JSON.stringify(orderRes.json.result.importLine)}`
      );
      assert.ok(
        orderRes.json.result.importLine.includes("use crate::model::Order;"),
        `expected 'use crate::model::Order;' in importLine, got ${JSON.stringify(orderRes.json.result.importLine)}`
      );
    });

    await t.test("duplicate Dup exits 2 with error.code=ambiguous-symbol", async () => {
      const dupRes = await runC80(
        ["shape", "Dup", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
      );
      assertValidJsonEnvelope(dupRes, "shape");
      assert.strictEqual(
        dupRes.status,
        2,
        `expected exit 2 for ambiguous Rust Dup, got ${dupRes.status}\n${dupRes.stdout}`
      );
      assert.strictEqual(dupRes.json.ok, false);
      assert.strictEqual(
        dupRes.json.error?.code,
        "ambiguous-symbol",
        `expected error.code='ambiguous-symbol', got ${JSON.stringify(dupRes.json.error)}`
      );
    });
  });
});

// ===========================================================================
// 3. Cold Python `c80 shape` (no prior `warm`)
// ===========================================================================

test("P2-3: cold Python c80 shape succeeds on first try with zero prior daemon calls", async (ctx) => {
  if (!hasBinary("python3") || !hasBinary("pyright")) {
    ctx.skip("python3 or pyright not found on PATH");
    return;
  }

  await withIsolatedWorkspace("py-cold-shape", async (sb) => {
    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["pkg"] }, null, 2),
      "pkg/__init__.py": "",
      "pkg/model.py": [
        "class Address:",
        "    city: str",
        "    zip_code: str",
        "",
        "    def __init__(self, city: str, zip_code: str) -> None:",
        "        self.city = city",
        "        self.zip_code = zip_code",
        "",
        "",
        "class Order:",
        "    id: int",
        "    addr: Address",
        "",
        "    def __init__(self, id: int, addr: Address) -> None:",
        "        self.id = id",
        "        self.addr = addr",
        "",
        "    def total(self) -> int:",
        "        return self.id",
        "",
      ].join("\n"),
      "pkg/use.py": [
        "def helper(value: int) -> int:",
        "    return value + 1",
        "",
      ].join("\n"),
    });

    // Single cold invocation against a brand-new C80_RUNTIME_DIR: no prior warm/status/verify.
    const res = await runC80(
      ["shape", "Order", "--file", "pkg/use.py", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
    );
    assertValidJsonEnvelope(res, "shape");
    assert.strictEqual(
      res.status,
      0,
      `expected cold Python shape to exit 0 on first try (no not-found race), got ${res.status}\n${res.stdout}\n${res.stderr}`
    );
    assert.strictEqual(res.json.ok, true);

    const defNames = (res.json.result.defs || []).map((d) => d.name);
    assert.ok(defNames.includes("Order"), `expected Order in defs, got ${JSON.stringify(defNames)}`);
    assert.ok(defNames.includes("Address"), `expected Address in defs, got ${JSON.stringify(defNames)}`);
    assert.ok(
      typeof res.json.result.block === "string" && res.json.result.block.includes("total"),
      `expected 'total' in block, got:\n${res.json.result.block}`
    );
    assert.strictEqual(
      typeof res.json.result.importLine,
      "string",
      `expected valid importLine string, got ${JSON.stringify(res.json.result.importLine)}`
    );
    assert.match(
      res.json.result.importLine,
      /^from\s+\S*model\s+import\s+Order\b/,
      `expected Python importLine importing Order from model, got ${JSON.stringify(res.json.result.importLine)}`
    );
  });
});

// ===========================================================================
// 4. TS `shapeCore` fidelity, `--budget` honesty, and `--lang` importLine
// ===========================================================================

test("P2-4: TS shapeCore fidelity, --budget honesty, and --lang importLine", async (t) => {
  await withIsolatedWorkspace("ts-shape-fidelity", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            moduleResolution: "node",
            strict: true,
            noEmit: true,
          },
          include: ["src"],
        },
        null,
        2
      ),
      "src/model.ts": [
        "export class Box {",
        "  readonly id?: string;",
        "  count: number = 0;",
        "  onChange?: (n: number) => void;",
        "  bump(): number {",
        "    return this.count;",
        "  }",
        "}",
        "",
        "export interface BigService {",
        "  id: string;",
        "  computeQuarterlyRevenueForecast(regionCode: string, fiscalYear: number, includeAdjustments: boolean): number;",
        "  reconcileLedgerTransactions(accountId: string, startTimestamp: number, endTimestamp: number): boolean;",
        "  synchronizeInventoryWarehouse(warehouseId: string, batchSize: number, dryRunMode: boolean): string;",
        "  validateCustomerComplianceProfile(customerId: string, jurisdiction: string, strictChecks: boolean): boolean;",
        "  generateAuditTrailSummaryReport(tenantId: string, fromDateIso: string, toDateIso: string): string;",
        "  dispatchNotificationCampaignBatch(campaignId: string, segmentName: string, maxRecipients: number): number;",
        "  evaluateFraudRiskScoreForCheckout(sessionId: string, amountCents: number, currencyCode: string): number;",
        "  scheduleRecurringBillingInvoice(subscriptionId: string, billingCycleDays: number, prorateCharges: boolean): string;",
        "  archiveExpiredSessionArtifacts(retentionDays: number, storageBucket: string, verifyChecksum: boolean): number;",
        "  transformExternalWebhookPayload(providerName: string, rawPayloadJson: string, schemaVersion: number): string;",
        "  provisionDedicatedTenantEnvironment(organizationId: string, tierLevel: string, primaryRegion: string): boolean;",
        "  rotateEncryptedServiceCredentials(serviceName: string, keyVaultNamespace: string, gracePeriodSec: number): string;",
        "  calculateShippingRateEstimate(originPostal: string, destinationPostal: string, weightGrams: number): number;",
        "  aggregateTelemetryLatencyMetrics(serviceId: string, windowMinutes: number, percentileRank: number): number;",
        "  exportRegulatoryFilingPackage(entityIdentifier: string, reportingQuarter: string, formatKind: string): string;",
        "  verifyCryptographicWebhookSignature(headerSignature: string, rawBodyPayload: string, secretVersion: number): boolean;",
        "  refreshDistributedCachePartition(partitionKey: string, ttlSeconds: number, forceReload: boolean): boolean;",
        "  resolveMultiCurrencyExchangeRate(baseCurrency: string, quoteCurrency: string, effectiveDate: string): number;",
        "}",
        "",
      ].join("\n"),
      "src/use.ts": ["export const anchor = 1;", ""].join("\n"),
    });

    await t.test("4a: class Box preserves class keyword, readonly id?:, and excludes callback prop onChange from Methods", async () => {
      const boxRes = await runC80(
        ["shape", "Box", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assertValidJsonEnvelope(boxRes, "shape");
      assert.strictEqual(boxRes.status, 0, `expected exit 0 for Box, got ${boxRes.status}\n${boxRes.stdout}`);
      assert.strictEqual(boxRes.json.ok, true);

      const defs = boxRes.json.result.defs || [];
      assert.ok(defs.length >= 1, `expected at least 1 def for Box, got ${JSON.stringify(defs)}`);
      assert.strictEqual(defs[0].name, "Box");
      assert.ok(
        defs[0].def.trimStart().startsWith("class Box"),
        `expected defs[0].def to start with 'class Box' (not 'interface Box'), got:\n${defs[0].def}`
      );
      assert.match(
        defs[0].def,
        /\breadonly\s+id\?\s*:/,
        `expected defs[0].def to preserve 'readonly id?:', got:\n${defs[0].def}`
      );

      const block = boxRes.json.result.block;
      assert.strictEqual(typeof block, "string");
      const methodsMatch = /Methods of `Box`:\n([\s\S]*?)(?:\n\n|$)/.exec(block);
      assert.ok(methodsMatch, `expected "Methods of \`Box\`:" section in block, got:\n${block}`);
      const methodsSection = methodsMatch[1];
      assert.match(
        methodsSection,
        /\bbump\b/,
        `expected 'bump' under Methods of \`Box\`, got:\n${methodsSection}`
      );
      assert.ok(
        !/\bonChange\b/.test(methodsSection),
        `callback property 'onChange' must NOT be listed under Methods of \`Box\`, got:\n${methodsSection}`
      );
    });

    await t.test("4b: tight --budget 20 bounds block.length <= 250 chars on BigService (18 long methods)", async () => {
      const bigDefaultRes = await runC80(
        ["shape", "BigService", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assertValidJsonEnvelope(bigDefaultRes, "shape");
      assert.strictEqual(bigDefaultRes.status, 0);
      assert.ok(
        bigDefaultRes.json.result.block.length > 600,
        `precondition failed: expected unconstrained BigService block > 600 chars, got ${bigDefaultRes.json.result.block.length}`
      );

      const bigTightRes = await runC80(
        ["shape", "BigService", "--file", "src/use.ts", "--budget", "20", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assertValidJsonEnvelope(bigTightRes, "shape");
      assert.strictEqual(
        bigTightRes.status,
        0,
        `expected exit 0 for BigService --budget 20, got ${bigTightRes.status}\n${bigTightRes.stdout}`
      );
      assert.strictEqual(bigTightRes.json.ok, true);
      assert.ok(
        bigTightRes.json.result.block.length <= 250,
        `expected --budget 20 to bound block.length <= 250 chars (methodBlock must be budget-accounted), got ${bigTightRes.json.result.block.length} chars:\n${bigTightRes.json.result.block}`
      );
    });

    await t.test("4c: --lang typescript without --file does not emit broken self-relative ./model importLine", async () => {
      const langOnlyRes = await runC80(
        ["shape", "Box", "--lang", "typescript", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assertValidJsonEnvelope(langOnlyRes, "shape");
      assert.strictEqual(
        langOnlyRes.status,
        0,
        `expected exit 0 for Box --lang typescript, got ${langOnlyRes.status}\n${langOnlyRes.stdout}`
      );
      assert.strictEqual(langOnlyRes.json.ok, true);

      const importLine = langOnlyRes.json.result.importLine;
      if (importLine !== undefined) {
        assert.strictEqual(typeof importLine, "string");
        assert.ok(
          !/["']\.\/model["']/.test(importLine),
          `--lang typescript without --file must NOT emit broken self-relative "./model" importLine, got: ${importLine}`
        );
        assert.ok(
          importLine.includes("src/model"),
          `if emitted without --file, importLine must be a valid project-root-relative path containing 'src/model', got: ${importLine}`
        );
      }
    });
  });
});
