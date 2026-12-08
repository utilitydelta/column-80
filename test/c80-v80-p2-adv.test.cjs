// Adversarial review evidence tests for session-v80 Phase 2.
// Every test below reproduces a real High/Medium defect verified live on Linux
// against the Phase 2 implementation. See session-v80/review-p2.md for full
// root-cause analysis and observed outputs.
//
// Run: SKIP_LIVE=1 node --test test/c80-v80-p2-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const activeSandboxes = new Set();

function hasBinary(name) {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "60000",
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
    env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir },
    encoding: "utf8",
    timeout: 15000,
  });
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);
  for (const r of [sb.ws, ...sb.extraRoots]) {
    if (fs.existsSync(r)) {
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 15000,
        });
      } catch {
        // best effort
      }
    }
  }
  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withIsolatedWorkspace(prefix, fn) {
  const runtimeDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80-p2adv-rt-${prefix}-`))
  );
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80-p2adv-ws-${prefix}-`))
  );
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

function applyTextEdit(text, edit) {
  const lines = text.split("\n");
  const offsetOf = (line, ch) => {
    let off = 0;
    for (let i = 0; i < line; i++) {
      off += (lines[i] ?? "").length + 1;
    }
    return off + ch;
  };
  const start = offsetOf(edit.range.startLine, edit.range.startCharacter);
  const end = offsetOf(edit.range.endLine, edit.range.endCharacter);
  return text.slice(0, start) + edit.newText + text.slice(end);
}

let addrMod = {};
let addrBundleCleanup = () => {};
let addrBundleErr;
try {
  ({ mod: addrMod, cleanup: addrBundleCleanup } = bundleCore(
    "c80-v80-p2-adv-addr",
    `export { narrowRustIdentifierCursor } from "../src/cli/addressing";\n`
  ));
} catch (err) {
  addrBundleErr = err;
}

test.after(() => {
  addrBundleCleanup();
  for (const sb of [...activeSandboxes]) {
    activeSandboxes.delete(sb);
    for (const r of [sb.ws, ...sb.extraRoots]) {
      if (fs.existsSync(r)) {
        try {
          stopDaemonSync(r, sb.runtimeDir);
        } catch {
          // best effort
        }
      }
    }
    fs.rmSync(sb.ws, { recursive: true, force: true });
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// P2-F8 (unit): narrowRustIdentifierCursor keyword-substring, >24-line docs,
// and un-starred block comments
// ===========================================================================

test("P2-F8-unit: narrowRustIdentifierCursor edge cases", async (t) => {
  assert.strictEqual(addrBundleErr, undefined, `bundleCore failed: ${addrBundleErr?.message}`);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2adv-narrow-")));
  try {
    await t.test("keyword-substring type name (`pub struct st`) does not land inside `struct`", () => {
      const subFile = path.join(tmp, "sub.rs");
      fs.writeFileSync(subFile, "pub struct st {\n    pub val: u32,\n}\n", "utf8");
      const cSub = addrMod.narrowRustIdentifierCursor(
        pathToFileURL(subFile).href,
        0,
        11,
        2,
        "st",
        new Map()
      );
      assert.strictEqual(
        cSub.character,
        11,
        `expected cursor at identifier 'st' (col 11), not inside keyword 'struct' (got col ${cSub.character})`
      );
    });

    await t.test(">24 lines of doc comments inside full-item range still finds declaration", () => {
      const docFile = path.join(tmp, "doc.rs");
      const docLines = [
        ...Array.from({ length: 28 }, (_, i) => `/// Documentation line ${i + 1} for Widget`),
        "pub struct Widget {",
        "    pub x: u32,",
        "}",
      ];
      fs.writeFileSync(docFile, docLines.join("\n"), "utf8");
      const cDoc = addrMod.narrowRustIdentifierCursor(
        pathToFileURL(docFile).href,
        0,
        0,
        30,
        "Widget",
        new Map()
      );
      assert.strictEqual(cDoc.line, 28, `expected cursor on declaration line 28, got line ${cDoc.line}`);
      assert.strictEqual(cDoc.character, 11, `expected cursor on 'Widget' (col 11), got col ${cDoc.character}`);
    });

    await t.test("un-starred multi-line block comment mentioning `struct Foo` is skipped", () => {
      const blkFile = path.join(tmp, "blk.rs");
      fs.writeFileSync(
        blkFile,
        ["/*", "mentions struct Foo in block comment", "*/", "pub struct Foo {", "    pub x: u32,", "}"].join("\n"),
        "utf8"
      );
      const cBlk = addrMod.narrowRustIdentifierCursor(
        pathToFileURL(blkFile).href,
        0,
        0,
        5,
        "Foo",
        new Map()
      );
      assert.strictEqual(cBlk.line, 3, `expected cursor on real declaration line 3 (not comment line 1), got line ${cBlk.line}`);
      assert.strictEqual(cBlk.character, 11, `expected cursor on 'Foo' (col 11), got col ${cBlk.character}`);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// Rust live suite: P2-F1, P2-F2, P2-F8-live, P2-F9, P2-F11
// ===========================================================================

test("Rust Phase 2 adversarial suite (P2-F1, P2-F2, P2-F8, P2-F9, P2-F11)", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rust-suite", async (sb) => {
    sb.extraRoots.push(path.join(sb.ws, "crate_a"));
    writeFiles(sb.ws, {
      "Cargo.toml": ['[workspace]', 'members = ["dep_a", "dep_b", "crate_a"]', 'resolver = "2"', ""].join("\n"),
      "dep_a/Cargo.toml": [
        "[package]",
        'name = "dep_a"',
        'version = "0.1.0"',
        'edition = "2021"',
        'description = "Widget helpers"',
        "",
      ].join("\n"),
      "dep_a/src/lib.rs": [
        "pub struct RealWidget {",
        "    pub weight: u32,",
        "}",
        "pub fn make_widget() -> RealWidget {",
        "    RealWidget { weight: 10 }",
        "}",
        "",
      ].join("\n"),
      "dep_b/Cargo.toml": [
        "[package]",
        'name = "dep_b"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        "cloud = []",
        "",
      ].join("\n"),
      "dep_b/src/lib.rs": [
        '#[cfg(feature = "cloud")]',
        "pub mod cloud {",
        "    pub struct CloudClient;",
        "}",
        "",
      ].join("\n"),
      "crate_a/Cargo.toml": [
        "[package]",
        'name = "crate_a"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'dep_a = { path = "../dep_a" }',
        'alias_b = { package = "dep_b", path = "../dep_b" }',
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
        "#[allow(non_camel_case_types)]",
        "pub struct st {",
        "    pub val: u32,",
        "}",
        "",
      ].join("\n"),
      // Idiomatic Rust crate-root re-export (`pub use model::Order;`) + lib root struct
      "crate_a/src/lib.rs": [
        "pub mod model;",
        "pub use model::Order;",
        "",
        "pub struct RootConfig {",
        "    pub port: u16,",
        "}",
        "",
      ].join("\n"),
      // Standard dual lib+bin crate: `src/main.rs` is a separate crate from `src/lib.rs`
      "crate_a/src/main.rs": ["fn main() {}", ""].join("\n"),
    });

    await t.test("P2-F1: Rust pub use re-export must NOT cause false ambiguous-symbol on c80 shape Order", async () => {
      const res = await runC80(
        ["shape", "Order", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(
        res.status,
        0,
        `expected exit 0 for single struct Order re-exported via 'pub use model::Order;', got exit ${res.status}: ${res.stdout}`
      );
      const defNames = (res.json.result?.defs || []).map((d) => d.name);
      assert.ok(defNames.includes("Order"), `expected Order in defs, got ${JSON.stringify(defNames)}`);
      assert.ok(defNames.includes("Address"), `expected Address in defs, got ${JSON.stringify(defNames)}`);
    });

    await t.test("P2-F8-live: c80 shape st returns non-empty struct def (does not hover keyword 'struct')", async () => {
      const res = await runC80(
        ["shape", "st", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(res.status, 0, `expected exit 0 for struct st, got ${res.status}: ${res.stdout}`);
      const defs = res.json.result?.defs || [];
      assert.ok(
        defs.length >= 1 && defs[0].def.includes("pub val: u32"),
        `expected real struct st definition with 'pub val: u32', got defs=${JSON.stringify(defs)} block=${JSON.stringify(res.json.result?.block)}`
      );
    });

    await t.test("P2-F11: c80 shape RootConfig --lang rust in lib+bin package must NOT emit uncompilable 'use crate::RootConfig;'", async () => {
      const res = await runC80(
        ["shape", "RootConfig", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(res.status, 0, `expected exit 0 for RootConfig, got ${res.status}: ${res.stdout}`);
      const imp = res.json.result?.importLine;
      assert.notStrictEqual(
        imp,
        "use crate::RootConfig;",
        `importLine 'use crate::RootConfig;' fails E0432 in src/main.rs; expected undefined or 'use crate_a::RootConfig;', got ${JSON.stringify(imp)}`
      );
    });

    await t.test("P2-F2: Rust E0432 wrong-item (`use dep_a::Bogus;`) must extract dep_a items after `::`, not caller-crate scope", async () => {
      fs.writeFileSync(
        path.join(sb.ws, "crate_a/src/lib.rs"),
        ["pub mod model;", "use dep_a::Bogus;", "pub fn f() {}", ""].join("\n"),
        "utf8"
      );
      const res = await runC80(
        ["verify", "crate_a/src/lib.rs", "--remediate", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(res.status, 1, `expected exit 1 on E0432, got ${res.status}: ${res.stdout}`);
      const rem = (res.json.result?.remediation || []).find((r) => r.hallucinationClass === "wrong-item");
      assert.ok(rem, `expected wrong-item remediation entry, got ${JSON.stringify(res.json.result?.remediation)}`);
      assert.ok(
        rem.payload.includes("RealWidget") || rem.payload.includes("make_widget"),
        `expected dep_a's real items ('RealWidget' or 'make_widget') in payload, got poisoned payload:\n${rem.payload}`
      );
      assert.ok(
        !/```\n(?:[\s\S]*\b(?:core|std|model)\b)/.test(rem.payload),
        `payload must NOT list caller-crate/extern-crate names (core/std/model) as API surface of dep_a:\n${rem.payload}`
      );
    });

    await t.test("P2-F9: Rust E0432 on renamed Cargo dep (`alias_b = { package = \"dep_b\" }`) classifies cfg-gated module as needs-feature", async () => {
      fs.writeFileSync(
        path.join(sb.ws, "crate_a/src/lib.rs"),
        ["pub mod model;", "use alias_b::cloud::CloudClient;", "pub fn f() {}", ""].join("\n"),
        "utf8"
      );
      const res = await runC80(
        ["verify", "crate_a/src/lib.rs", "--remediate", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(res.status, 1, `expected exit 1 on E0432, got ${res.status}: ${res.stdout}`);
      const rem = res.json.result?.remediation?.[0];
      assert.ok(rem, `expected remediation entry, got ${JSON.stringify(res.json.result?.remediation)}`);
      assert.strictEqual(
        rem.hallucinationClass,
        "needs-feature",
        `expected needs-feature for renamed crate alias_b::cloud, got ${JSON.stringify(rem)}`
      );
      assert.ok(
        rem.payload.includes("cloud"),
        `expected gating feature 'cloud' in needs-feature payload, got:\n${rem.payload}`
      );
    });
  });
});

// ===========================================================================
// TypeScript shapeCore suite: P2-F4, P2-F5a, P2-F5b, P2-F6
// ===========================================================================

test("TypeScript shapeCore adversarial suite (P2-F4, P2-F5, P2-F6)", async (t) => {
  await withIsolatedWorkspace("ts-shape-adv", async (sb) => {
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
      "src/cases.ts": [
        "export class Container<T extends { id: string }> {",
        "  readonly item: T;",
        "  count?: number;",
        "  constructor(item: T) {",
        "    this.item = item;",
        "  }",
        "  getItem(): T {",
        "    return this.item;",
        "  }",
        "}",
        "",
        "export interface Order {",
        "  readonly id: string;",
        "  note?: string;",
        "  total(): number;",
        "}",
        "",
        "export type OrderAlias = Order;",
        "",
        "export class CtorParamBox {",
        "  constructor(readonly id: string, public readonly tag?: string) {}",
        "}",
        "",
        "export interface MethodFirst {",
        "  update(x: number, note: string, id: string): void;",
        "  readonly id: string;",
        "  note?: string;",
        "}",
        "",
        "export class HasRequiredField {",
        "  setFlag(x: number, flag?: boolean): void {",
        "    void x;",
        "    void flag;",
        "  }",
        "  flag: boolean = false;",
        "}",
        "",
        "/**",
        ' * Helper describing class CommentedBox { id: "1" } for callers.',
        " */",
        "export class CommentedBox {",
        '  readonly id: string = "";',
        "  note?: string;",
        "}",
        "",
      ].join("\n"),
      "src/use.ts": ["export const anchor = 1;", ""].join("\n"),
    });

    await t.test("P2-F4: generic class with `{` in type-parameter constraint preserves its fields", async () => {
      const res = await runC80(
        ["shape", "Container", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
      const def = res.json.result?.defs?.[0]?.def ?? "";
      assert.match(def, /\breadonly\s+item\s*:\s*T\b/, `expected 'readonly item: T' in Container def, got:\n${def}`);
      assert.match(def, /\bcount\?\s*:/, `expected 'count?:' in Container def, got:\n${def}`);
    });

    await t.test("P2-F5a: scanTsFieldModifiers must not fabricate `?` from method params or strip modifiers when methods precede fields", async () => {
      const reqRes = await runC80(
        ["shape", "HasRequiredField", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(reqRes.status, 0);
      const reqDef = reqRes.json.result?.defs?.[0]?.def ?? "";
      assert.ok(
        !/\bflag\?\s*:/.test(reqDef),
        `required field 'flag: boolean' must NOT have '?' fabricated from method param 'flag?: boolean', got:\n${reqDef}`
      );

      const mfRes = await runC80(
        ["shape", "MethodFirst", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(mfRes.status, 0);
      const mfDef = mfRes.json.result?.defs?.[0]?.def ?? "";
      assert.match(mfDef, /\breadonly\s+id\s*:/, `expected 'readonly id:' on MethodFirst, got:\n${mfDef}`);
      assert.match(mfDef, /\bnote\?\s*:/, `expected 'note?:' on MethodFirst, got:\n${mfDef}`);
    });

    await t.test("P2-F5b: constructor(readonly id: string) and JSDoc comment mentioning class name preserve readonly/?", async () => {
      const ctorRes = await runC80(
        ["shape", "CtorParamBox", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(ctorRes.status, 0);
      const ctorDef = ctorRes.json.result?.defs?.[0]?.def ?? "";
      assert.match(
        ctorDef,
        /\breadonly\s+id\s*:\s*string\b/,
        `expected 'readonly id: string' from constructor(readonly id: string), got:\n${ctorDef}`
      );

      const cmtRes = await runC80(
        ["shape", "CommentedBox", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(cmtRes.status, 0);
      const cmtDef = cmtRes.json.result?.defs?.[0]?.def ?? "";
      assert.match(cmtDef, /\breadonly\s+id\s*:/, `expected 'readonly id:' on CommentedBox, got:\n${cmtDef}`);
      assert.match(cmtDef, /\bnote\?\s*:/, `expected 'note?:' on CommentedBox, got:\n${cmtDef}`);
    });

    await t.test("P2-F6: type alias (`type OrderAlias = Order`) preserves `type` declaration kind instead of rewriting to `interface`", async () => {
      const res = await runC80(
        ["shape", "OrderAlias", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.status, 0);
      const def = res.json.result?.defs?.[0]?.def ?? "";
      assert.ok(
        def.trimStart().startsWith("type OrderAlias"),
        `expected type alias OrderAlias to preserve 'type OrderAlias' (not rewrite to 'interface OrderAlias'), got:\n${def}`
      );
    });
  });
});

// ===========================================================================
// Go suite: P2-F7 (importLine without --file + func-typed field not in Methods)
// and P2-F12 (broken multi-edit qualifyEdit)
// ===========================================================================

test("Go Phase 2 adversarial suite (P2-F7, P2-F12)", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not found on PATH");
    return;
  }

  await withIsolatedWorkspace("go-adv", async (sb) => {
    writeFiles(sb.ws, {
      "go.mod": ["module example.com/advgo", "", "go 1.21", ""].join("\n"),
      "pkg/billing/order.go": [
        "package billing",
        "",
        "type Order struct {",
        "\tID       int",
        "\tOnChange func(int)",
        "}",
        "",
        "func (o Order) Total() int {",
        "\treturn o.ID",
        "}",
        "",
      ].join("\n"),
      "cmd/main.go": [
        "package main",
        "",
        'import "example.com/advgo/pkg/billing"',
        "",
        "func useOrder(o billing.Order) int {",
        "\treturn o.Total()",
        "}",
        "",
        "func missingFmt() {",
        '\tfmt.Println("hi")',
        "}",
        "",
        "func main() {}",
        "",
      ].join("\n"),
    });

    await t.test("P2-F7a: c80 shape Order --lang go emits module importLine when --file is omitted", async () => {
      const res = await runC80(
        ["shape", "Order", "--lang", "go", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
      assert.strictEqual(
        res.json.result?.importLine,
        'import "example.com/advgo/pkg/billing"',
        `expected Go module importLine when --file is omitted, got ${JSON.stringify(res.json.result?.importLine)}`
      );
    });

    await t.test("P2-F7b: Go struct function-typed field OnChange func(int) is NOT duplicated under Methods of `Order`", async () => {
      const res = await runC80(
        ["shape", "Order", "--file", "cmd/main.go", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
      const block = res.json.result?.block ?? "";
      const m = /Methods of `Order`:\n([\s\S]*?)(?:\n\n|$)/.exec(block);
      assert.ok(m, `expected Methods of \`Order\` section in block:\n${block}`);
      assert.ok(m[1].includes("Total"), `expected real method Total in Methods section:\n${m[1]}`);
      assert.ok(
        !/\bOnChange\b/.test(m[1]),
        `struct field 'OnChange func(int)' must NOT be duplicated under Methods of \`Order\`:\n${m[1]}`
      );
    });

    await t.test("P2-F12: Go verify --remediate must NOT emit a syntax-breaking half-edit qualifyEdit on multi-edit Add import", async () => {
      const mainPath = path.join(sb.ws, "cmd/main.go");
      const original = fs.readFileSync(mainPath, "utf8");
      const res = await runC80(
        ["verify", "cmd/main.go", "--remediate", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.status, 1, `expected exit 1 on undefined: fmt, got ${res.status}: ${res.stdout}`);
      const rem = (res.json.result?.remediation || []).find((r) => r.hallucinationClass === "unresolved-name");
      assert.ok(rem, `expected unresolved-name remediation for fmt, got ${JSON.stringify(res.json.result?.remediation)}`);
      if (rem.qualifyEdit !== undefined) {
        const patched = applyTextEdit(original, rem.qualifyEdit);
        const opens = (patched.match(/\(/g) || []).length;
        const closes = (patched.match(/\)/g) || []).length;
        assert.strictEqual(
          opens,
          closes,
          `applying qualifyEdit produced unbalanced parentheses (corrupt half-edit from multi-edit WorkspaceEdit):\nqualifyEdit=${JSON.stringify(rem.qualifyEdit)}\npatched:\n${patched}`
        );
      }
    });
  });
});

// ===========================================================================
// Python suite: P2-F3 (reportUndefinedVariable qualifyEdit) and P2-F10 (0->1 .py)
// ===========================================================================

test("P2-F3: Python verify --remediate produces valid qualifyEdit on reportUndefinedVariable", async (ctx) => {
  if (!hasBinary("python3") || !hasBinary("pyright")) {
    ctx.skip("python3 or pyright not found on PATH");
    return;
  }

  await withIsolatedWorkspace("py-qualify-adv", async (sb) => {
    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
      "model.py": [
        "class Order:",
        "    id: int",
        "    def total(self) -> int:",
        "        return self.id",
        "",
      ].join("\n"),
      "use.py": [
        "def compute(o: Order) -> int:",
        "    return o.total()",
        "",
      ].join("\n"),
    });

    const res = await runC80(
      ["verify", "use.py", "--remediate", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir }
    );
    assert.strictEqual(res.status, 1, `expected exit 1 on reportUndefinedVariable, got ${res.status}: ${res.stdout}`);
    const rem = (res.json.result?.remediation || []).find((r) => r.hallucinationClass === "unresolved-name");
    assert.ok(rem, `expected unresolved-name entry, got ${JSON.stringify(res.json.result?.remediation)}`);
    assert.ok(
      rem.qualifyEdit && typeof rem.qualifyEdit.newText === "string" && rem.qualifyEdit.newText.includes("from model import Order"),
      `expected qualifyEdit importing Order from model, got ${JSON.stringify(rem)}`
    );
  });
});

test("P2-F10: Python extractor started with 0 .py files resolves newly added .py classes via --lang python", async (ctx) => {
  if (!hasBinary("python3") || !hasBinary("pyright")) {
    ctx.skip("python3 or pyright not found on PATH");
    return;
  }

  await withIsolatedWorkspace("py-0to1-adv", async (sb) => {
    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
    });

    // Warm/start Python extractor while workspace has 0 .py files
    const initial = await runC80(
      ["shape", "Missing", "--lang", "python", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir }
    );
    assert.strictEqual(initial.status, 2);
    assert.strictEqual(initial.json?.error?.code, "not-found");

    // Add a real Python file on disk; subsequent `--lang python` shape must find it
    writeFiles(sb.ws, {
      "model.py": [
        "class Order:",
        "    id: int",
        "    def total(self) -> int:",
        "        return self.id",
        "",
      ].join("\n"),
    });

    const res = await runC80(
      ["shape", "Order", "--lang", "python", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir }
    );
    assert.strictEqual(
      res.status,
      0,
      `expected exit 0 after adding model.py to warm 0-file Python daemon, got ${res.status}: ${res.stdout}`
    );
    const defNames = (res.json.result?.defs || []).map((d) => d.name);
    assert.ok(defNames.includes("Order"), `expected Order in defs, got ${JSON.stringify(defNames)}`);
  });
});

// ===========================================================================
// Session 3 pilot regressions: text-mode `--remediate` output + Go pkg errors
// ===========================================================================

test("S3-reg1: verify --remediate in text mode prints remediation payload/qualifyEdit and suppresses [oracle] stderr", async () => {
  await withIsolatedWorkspace("ts-remediate-text", async (sb) => {
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(sb.ws, "node_modules"));
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        { compilerOptions: { target: "ES2020", module: "CommonJS", strict: true, noEmit: true }, include: ["src"] },
        null,
        2,
      ),
      "src/model.ts": [
        "export interface Widget {",
        "  readonly id: string;",
        "  computeWeight(scale: number): number;",
        "}",
        "",
      ].join("\n"),
      "src/use.ts": [
        'import { Widget } from "./model";',
        "export function measure(w: Widget): number {",
        "  return w.bogusMethod();",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(["verify", "src/use.ts", "--remediate"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(res.status, 1, `expected exit 1, got ${res.status}: ${res.stdout} ${res.stderr}`);
    assert.ok(res.stdout.includes("--- remediation ---"), `expected remediation block in text output, got:\n${res.stdout}`);
    assert.ok(res.stdout.includes("computeWeight"), `expected real Widget member 'computeWeight' in text remediation, got:\n${res.stdout}`);
    assert.ok(!res.stderr.includes("[oracle]"), `expected no [oracle] noise on stderr by default, got:\n${res.stderr}`);
  });
});

test("S3-reg2: Go verify surfaces package-level 'found packages' error instead of crashing", async (ctx) => {
  if (!hasBinary("go")) {
    ctx.skip("go not found on PATH");
    return;
  }
  await withIsolatedWorkspace("go-found-packages", async (sb) => {
    writeFiles(sb.ws, {
      "go.mod": "module example.com/pkgmismatch\n\ngo 1.21\n",
      "main.go": "package main\n\nfunc main() {}\n",
      "extra.go": "package other\n\nfunc Helper() int { return 1 }\n",
    });
    const res = await runC80(["verify", "extra.go"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(res.status, 1, `expected exit 1 (diagnostics, not crash exit 2), got ${res.status}: ${res.stdout} ${res.stderr}`);
    assert.ok(
      res.stdout.includes("found packages"),
      `expected 'found packages' error in verify text output, got:\n${res.stdout}`,
    );
    assert.ok(!res.stderr.includes("[oracle]"), `expected no [oracle] stderr noise, got:\n${res.stderr}`);
  });
});

test("S3-reg3: Rust verify text mode prints target-file warnings under clean verdict instead of hiding them", async (ctx) => {
  if (!hasBinary("cargo")) {
    ctx.skip("cargo not found on PATH");
    return;
  }
  await withIsolatedWorkspace("rust-clean-warnings", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": ['[package]', 'name = "warn_crate"', 'version = "0.1.0"', 'edition = "2021"', ""].join("\n"),
      "src/lib.rs": ["use std::collections::HashMap;", "pub fn add(a: i32, b: i32) -> i32 { a + b }", ""].join("\n"),
    });
    const res = await runC80(["verify", "src/lib.rs"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(res.status, 0, `expected exit 0 on warning-only crate, got ${res.status}: ${res.stdout} ${res.stderr}`);
    assert.ok(res.stdout.startsWith("clean:"), `expected clean header, got:\n${res.stdout}`);
    assert.ok(res.stdout.includes("warning") && res.stdout.includes("HashMap"), `expected unused import warning in text output, got:\n${res.stdout}`);
  });
});
