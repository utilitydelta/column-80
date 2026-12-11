// Adversarial review (Phase 3): `c80 shape` correctness, budget honesty, and
// addressing.
//
// Every test here encodes a claim the phase is supposed to hold; the ones that
// fail are findings filed in
// docs/c80-cli/01-daemon-verify-shape/adv-p3-findings.md. They are written
// against the FROZEN contract (goal.md Phase 3 / .oracle-p3.md) and the
// implementation's own comments, never against a guess.
//
// Black-box: drives `dist/c80.cjs` only. Every fixture isolates
// C80_RUNTIME_DIR (realpath mktemp, 0700) and stops its daemon in finally.
//
// Run: SKIP_LIVE=1 node --test test/c80p3-adv-shape.test.cjs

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

const scratch = [];
const tracked = [];

const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p3adv-${tag}-`)));
  scratch.push(root);
  return root;
};
const mkRuntime = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p3adv-${tag}-rt-`)));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* unique path still isolates */
  }
  scratch.push(dir);
  return dir;
};
const track = (root, runtimeDir) => tracked.push({ root, runtimeDir });

const runCli = (args, opts = {}) =>
  spawnSync(NODE, [BIN, ...args], {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 180000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      C80_RUNTIME_DIR: opts.runtimeDir,
      C80_IDLE_MS: "600000",
    },
  });

const parseEnvelope = (res, label) => {
  const trimmed = (res.stdout || "").trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    assert.fail(`${label}: not one JSON object; status=${res.status} stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`);
  }
  return JSON.parse(trimmed);
};

const stopNow = (root, runtimeDir) => {
  try {
    runCli(["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 30000 });
  } catch {
    /* test.after retries */
  }
};

const write = (root, rel, content) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
};

const linkTypeScript = (root) => {
  const nm = path.join(root, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
};

const tsconfig = (include = ["src"], extra = {}) =>
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, ...extra }, include }, null, 2) + "\n";

// Address <- Customer <- Order, main.ts imports Order.
const multiFile = (tag) => {
  const root = mkTmp(tag);
  write(root, "tsconfig.json", tsconfig());
  write(
    root,
    "src/types.ts",
    [
      "export interface Address { street: string; city: string; }",
      "export interface Customer { name: string; address: Address; }",
      "export interface Order { id: string; customer: Customer; }",
      "",
    ].join("\n")
  );
  write(root, "src/main.ts", 'import { Order } from "./types";\nexport function use(): Order { return {} as Order; }\n');
  linkTypeScript(root);
  return root;
};

// ===========================================================================
// FINDING: transitive TS defs are hollow - the block carries the type NAMES,
// but a non-root type's fields never render. shapeCore.ts's TS member fallback
// feeds the WALK, while tsRenderDerivedDef still prefers the bodyless tsserver
// quickinfo ("interface Customer"), so only the ROOT's fields appear (and they
// are printed under a "Methods of" header).
// ===========================================================================
test("ADV-F1: every transitive TS def renders its own fields, not just the type name", () => {
  const root = multiFile("hollow");
  const runtimeDir = mkRuntime("hollow");
  track(root, runtimeDir);
  try {
    const res = runCli(["shape", "Order", "--file", "src/main.ts", "--json"], { cwd: root, runtimeDir });
    assert.strictEqual(res.status, 0, `exit 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`);
    const env = parseEnvelope(res, "shape Order");
    const byName = new Map(env.result.defs.map((d) => [d.name, d.def]));
    // A def is "the shape": it must name its own members, not just its head.
    assert.match(byName.get("Order") || "", /\bcustomer\b/, `Order's def carries its customer field; got ${JSON.stringify(byName.get("Order"))}`);
    assert.match(byName.get("Customer") || "", /\baddress\b/, `Customer's def carries its address field; got ${JSON.stringify(byName.get("Customer"))}`);
    assert.match(byName.get("Address") || "", /\bstreet\b/, `Address's def carries its street field; got ${JSON.stringify(byName.get("Address"))}`);
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// FINDING: a same-file target gets a SELF-import. The contract's import line is
// "for the target file to name the type"; when the target IS the defining file
// no import is needed (importLineFor's tier 1). shapeCore always passes the hit
// straight to importLineFor, so TS emits `import { Order } from "./types"` in
// types.ts itself.
// ===========================================================================
test("ADV-F2: a same-file target needs no import line (never a self-import)", () => {
  const root = multiFile("samefile");
  const runtimeDir = mkRuntime("samefile");
  track(root, runtimeDir);
  try {
    const res = runCli(["shape", "Order", "--file", "src/types.ts", "--json"], { cwd: root, runtimeDir });
    assert.strictEqual(res.status, 0, `exit 0; stdout=${JSON.stringify(res.stdout)}`);
    const r = parseEnvelope(res, "shape same-file").result;
    assert.ok(
      r.importLine === undefined,
      `the defining file must not import itself; got ${JSON.stringify(r.importLine)} for definedIn=${JSON.stringify(r.definedIn)}`
    );
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// FINDING: budget dishonesty. With `--budget 1` every def is reported dropped
// by `budget`, yet shapeCore appends the root's un-budgeted member block, so
// `result.block` is non-empty and tens of chars long (walkTokMaxFor(1)=1 token
// = 4 chars). The contract calls `block` "bounded rendered defs"; a dropped
// type must not leak into it.
// ===========================================================================
test("ADV-F3: when the budget drops every def, block is empty (no un-budgeted leak)", () => {
  const root = mkTmp("budget1");
  write(root, "tsconfig.json", tsconfig());
  write(
    root,
    "src/types.ts",
    ["export interface Order { id: string; customer: Customer; }", "export interface Customer { name: string; address: Address; }", "export interface Address { street: string; }", ""].join("\n")
  );
  write(root, "src/main.ts", 'import { Order } from "./types";\nexport function use(): Order { return {} as Order; }\n');
  linkTypeScript(root);
  const runtimeDir = mkRuntime("budget1");
  track(root, runtimeDir);
  try {
    const res = runCli(["shape", "Order", "--file", "src/main.ts", "--budget", "1", "--json"], { cwd: root, runtimeDir });
    assert.strictEqual(res.status, 0, `a tight budget still resolves; stdout=${JSON.stringify(res.stdout)}`);
    const r = parseEnvelope(res, "shape budget 1").result;
    assert.ok(Array.isArray(r.droppedBy) && r.droppedBy.length >= 1, "the drop is reported, not silent");
    if (r.defs.length === 0) {
      assert.strictEqual(r.block, "", `all defs dropped => block must be empty; got ${JSON.stringify(r.block)}`);
    }
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// FINDING: `--no-wait` and `--wait-ready` are parsed and thrown away. The
// frozen contract says a start that is still warming under `--no-wait` is
// exit 2 / error.code "warming"; on a cold runtime the CLI instead blocks and
// resolves. (The same dropped readiness signal makes a cold Python shape
// answer a false `not-found` - see adv-p3-findings.md.)
// ===========================================================================
test("ADV-F4: --no-wait on a cold daemon refuses with error.code warming (contract)", () => {
  const root = multiFile("nowait");
  const runtimeDir = mkRuntime("nowait");
  track(root, runtimeDir);
  try {
    const res = runCli(["shape", "Order", "--file", "src/main.ts", "--no-wait", "--json"], { cwd: root, runtimeDir });
    assert.strictEqual(res.status, 2, `--no-wait may not block and succeed; status=${res.status} stdout=${JSON.stringify(res.stdout)}`);
    const env = parseEnvelope(res, "shape --no-wait");
    assert.strictEqual(env.ok, false);
    assert.strictEqual(env.error && env.error.code, "warming", `expected the documented warming refusal; got ${JSON.stringify(env.error)}`);
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// FINDING: `.tsx` / `.jsx` --file does not resolve the nearest tsconfig.
// languageForFile maps .tsx -> typescriptreact, but projectRootForFile's switch
// has no typescriptreact/javascriptreact case, so it returns undefined and the
// CLI falls back to cwd. With the tsconfig in a package subdirectory the daemon
// then starts at the wrong root and refuses (daemon-error), while the identical
// .ts file resolves.
// ===========================================================================
test("ADV-F5: --file on a .tsx target resolves the nested tsconfig like .ts does", () => {
  const root = mkTmp("tsx");
  write(root, "packages/app/tsconfig.json", tsconfig());
  write(root, "packages/app/src/Comp.tsx", "export interface Comp { x: number; }\nexport const C = (p: Comp) => p.x;\n");
  write(root, "packages/app/src/plain.ts", "export interface Plain { y: string; }\n");
  linkTypeScript(path.join(root, "packages/app"));
  const runtimeDir = mkRuntime("tsx");
  track(root, runtimeDir);
  try {
    // Control: the .ts sibling works from the same cwd.
    const ts = runCli(["shape", "Plain", "--file", "packages/app/src/plain.ts", "--json"], { cwd: root, runtimeDir });
    assert.strictEqual(ts.status, 0, `the .ts control resolves; stdout=${JSON.stringify(ts.stdout)}`);
    const res = runCli(["shape", "Comp", "--file", "packages/app/src/Comp.tsx", "--json"], { cwd: root, runtimeDir });
    assert.strictEqual(res.status, 0, `the .tsx target must resolve the nearest tsconfig; status=${res.status} stdout=${JSON.stringify(res.stdout)}`);
    const env = parseEnvelope(res, "shape tsx");
    assert.strictEqual(env.result && env.result.typeName, "Comp");
    assert.strictEqual(path.basename(env.result.definedIn || ""), "Comp.tsx");
    assert.strictEqual(env.meta.projectRoot, path.join(root, "packages", "app"));
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// VERIFIED GOOD (green guard): a diamond reaches the shared type exactly once.
// ===========================================================================
test("GUARD: diamond-shaped transitive graph emits the shared type once", () => {
  const root = mkTmp("diamond");
  write(root, "tsconfig.json", tsconfig());
  write(
    root,
    "src/types.ts",
    [
      "export interface Shared { s: string; }",
      "export interface Left { shared: Shared; l: number; }",
      "export interface Right { shared: Shared; r: number; }",
      "export interface Root { left: Left; right: Right; }",
      "",
    ].join("\n")
  );
  write(root, "src/main.ts", 'import { Root } from "./types";\nexport function use(): Root { return {} as Root; }\n');
  linkTypeScript(root);
  const runtimeDir = mkRuntime("diamond");
  track(root, runtimeDir);
  try {
    const res = runCli(["shape", "Root", "--file", "src/main.ts", "--json"], { cwd: root, runtimeDir });
    assert.strictEqual(res.status, 0, `exit 0; stdout=${JSON.stringify(res.stdout)}`);
    const r = parseEnvelope(res, "shape diamond").result;
    const names = r.defs.map((d) => d.name);
    assert.strictEqual(names.filter((n) => n === "Shared").length, 1, `Shared once; got ${JSON.stringify(names)}`);
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// VERIFIED GOOD (green guard): invalid budgets are refused honestly (no silent
// coercion to a default, no empty success).
// ===========================================================================
test("GUARD: --budget -1/3.5/abc refuse with exit 2 usage (session-v88 Amendment 1: 0 is unlimited)", () => {
  const root = multiFile("badbudget");
  const runtimeDir = mkRuntime("badbudget");
  track(root, runtimeDir);
  try {
    for (const value of ["-1", "3.5", "abc"]) {
      const res = runCli(["shape", "Order", "--file", "src/main.ts", "--budget", value, "--json"], { cwd: root, runtimeDir });
      assert.strictEqual(res.status, 2, `--budget ${value} is a usage refusal; stdout=${JSON.stringify(res.stdout)}`);
      const env = parseEnvelope(res, `budget ${value}`);
      assert.strictEqual(env.ok, false);
      assert.strictEqual(env.error && env.error.code, "usage");
    }
  } finally {
    stopNow(root, runtimeDir);
  }
});

// ===========================================================================
// FINDING: Rust has no shape path at all. Phase 3's deliverable is a CLI-side
// rust-analyzer `workspace/symbol` lookup; RaLspExtractor exposes no
// resolveTypeCursorByName, so shapeWithExtractor returns undefined and the CLI
// reports `not-found` for a type that exists (and even while the extractor is
// still warming). Guarded on the host toolchain + the celeriant fixture.
// ===========================================================================
test("ADV-F6: Rust shape resolves an existing type instead of not-found", (ctx) => {
  const hasCargo = spawnSync("cargo", ["--version"], { encoding: "utf8", timeout: 20000 }).status === 0;
  const hasRa = spawnSync("rust-analyzer", ["--version"], { encoding: "utf8", timeout: 20000 }).status === 0;
  if (!hasCargo || !hasRa) return ctx.skip("cargo/rust-analyzer absent; Rust shape cannot be exercised");
  const workspace = path.join(os.homedir(), "work", "celeriant", "celeriant-db");
  const cargoToml = path.join(workspace, "Cargo.toml");
  if (!fs.existsSync(cargoToml)) return ctx.skip(`Rust dogfood workspace absent at ${workspace}`);
  // A type known to exist in the workspace (celeriant_msg/src/response/...).
  const exists = spawnSync("grep", ["-rl", "pub struct AggregateEventBatch", path.join(workspace, "celeriant_msg", "src")], { encoding: "utf8" });
  if (exists.status !== 0 || !(exists.stdout || "").trim()) return ctx.skip("fixture type not found in the workspace");
  const runtimeDir = mkRuntime("rust");
  track(workspace, runtimeDir);
  try {
    const res = runCli(["shape", "AggregateEventBatch", "--lang", "rust", "--json"], { cwd: workspace, runtimeDir, timeout: 240000 });
    assert.strictEqual(res.status, 0, `Rust shape must resolve a real type; status=${res.status} stdout=${JSON.stringify(res.stdout)}`);
    const env = parseEnvelope(res, "shape rust");
    assert.strictEqual(env.result && env.result.typeName, "AggregateEventBatch");
    assert.strictEqual(env.result && env.result.languageId, "rust");
    assert.ok(env.result && Array.isArray(env.result.defs) && env.result.defs.length > 0);
    assert.ok(env.result && typeof env.result.definedIn === "string" && env.result.definedIn.endsWith(".rs"));
    assert.ok(env.result && typeof env.result.importLine === "string" && /\buse\b/.test(env.result.importLine));
  } finally {
    stopNow(workspace, runtimeDir);
  }
});

test.after(async () => {
  for (const { root, runtimeDir } of tracked) stopNow(root, runtimeDir);
  await new Promise((r) => setTimeout(r, 100));
  for (const dir of scratch) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});
