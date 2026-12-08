// Adversarial review Loop 2 evidence tests for session-v80 Phase 2.
// Every test below reproduces a genuine High/Medium defect verified live on
// Linux against Loop 2's implementation. See session-v80/review-p2b.md for
// root-cause analysis, file:line references, and observed outputs.
//
// Run: SKIP_LIVE=1 node --test test/c80-v80-p2b-adv.test.cjs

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
    fs.mkdtempSync(path.join(os.tmpdir(), `c80-p2badv-rt-${prefix}-`))
  );
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80-p2badv-ws-${prefix}-`))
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

let unitMod = {};
let unitBundleCleanup = () => {};
let unitBundleErr;
try {
  ({ mod: unitMod, cleanup: unitBundleCleanup } = bundleCore(
    "c80-v80-p2b-adv-unit",
    [
      `export { narrowRustIdentifierCursor } from "../src/cli/addressing";`,
      `export { shapeWithExtractor } from "../src/cli/shapeCore";`,
      "",
    ].join("\n")
  ));
} catch (err) {
  unitBundleErr = err;
}

test.after(() => {
  unitBundleCleanup();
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
// P2-R6 (unit): scrubRustCommentsAndAttrs raw strings & char/byte literals
// ===========================================================================

test("P2-R6-unit: scrubRustCommentsAndAttrs handles raw strings and char/byte literals in attributes", async (t) => {
  assert.strictEqual(unitBundleErr, undefined, `bundleCore failed: ${unitBundleErr?.message}`);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2b-scrub-")));
  try {
    const cases = [
      [
        "raw string ending with backslash",
        '#[doc = r#"ends with backslash \\"#]\npub struct Real {\n    pub x: u32,\n}\n',
        "Real",
        1,
        11,
      ],
      [
        "raw string containing unescaped quote before `]`",
        '#[doc = r#"example "quoted ] struct Fake"#]\npub struct Fake {\n    pub x: u32,\n}\n',
        "Fake",
        1,
        11,
      ],
      [
        "char literal double quote inside attribute",
        "#[some_attr(sep = '\"')]\npub struct Real {\n    pub x: u32,\n}\n",
        "Real",
        1,
        11,
      ],
      [
        "byte literal double quote inside attribute",
        "#[some_attr(sep = b'\"')]\npub struct Real {\n    pub x: u32,\n}\n",
        "Real",
        1,
        11,
      ],
      [
        "char literal right-bracket inside attribute",
        '#[some_attr(sep = \']\', msg = "struct Fake")]\npub struct Fake {\n    pub x: u32,\n}\n',
        "Fake",
        1,
        11,
      ],
    ];
    for (const [label, src, name, expLine, expCol] of cases) {
      await t.test(label, () => {
        const f = path.join(tmp, `${label.replace(/[^a-z0-9]+/gi, "_")}.rs`);
        fs.writeFileSync(f, src, "utf8");
        const lines = src.split("\n");
        const got = unitMod.narrowRustIdentifierCursor(
          pathToFileURL(f).href,
          0,
          0,
          lines.length - 1,
          name,
          new Map()
        );
        assert.strictEqual(got.line, expLine, `expected line ${expLine}, got ${got.line} (col ${got.character})`);
        assert.strictEqual(got.character, expCol, `expected col ${expCol}, got ${got.character}`);
      });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// P2-R7 (unit): shapeCore.ts rootMembers cold re-poll freeze deletes method
// ===========================================================================

test("P2-R7-unit: shapeWithExtractor preserves same-named method when membersOfType recovers on re-poll", async () => {
  assert.strictEqual(unitBundleErr, undefined, `bundleCore failed: ${unitBundleErr?.message}`);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2b-repoll-")));
  try {
    const rsFile = path.join(tmp, "counter.rs");
    fs.writeFileSync(
      rsFile,
      [
        "pub struct Counter {",
        "    pub total: u64,",
        "}",
        "impl Counter {",
        "    pub fn total(&self) -> u64 {",
        "        self.total",
        "    }",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    const uri = pathToFileURL(rsFile).href;
    let polls = 0;
    const fakeEx = {
      completeMembers: async () => [],
      hoverSurface: async () => ({ signature: "pub struct Counter {\n    pub total: u64,\n}" }),
      example: async () => undefined,
      definition: async () => ({
        uri,
        range: { startLine: 0, startCharacter: 11, endLine: 0, endCharacter: 18 },
      }),
      qualifyImport: async () => undefined,
      membersOfType: async () => {
        polls += 1;
        // Simulate cold-file race on poll 1, recovering on poll 2 via membersWithSettle.
        if (polls === 1) return [];
        return [{ name: "total", kind: "method", signature: "total(&self) -> u64" }];
      },
      resolveTypeCursorByName: async () => ({ uri, line: 0, character: 11 }),
    };

    const outcome = await unitMod.shapeWithExtractor(fakeEx, "rust", {
      typeName: "Counter",
      budget: 600,
      projectRoot: tmp,
    });
    assert.strictEqual(outcome.status, "ok");
    assert.strictEqual(polls, 2, `expected membersWithSettle to re-poll once, got ${polls}`);
    assert.ok(
      outcome.shape.block.includes("total(&self) -> u64"),
      `expected recovered method 'total(&self) -> u64' in block (not deleted by stale poll-1 rootMembers=[]), got:\n${outcome.shape.block}`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// P2-R1 (High): Python c80 verify --remediate openFilesOnly blindness & ambiguity
// ===========================================================================

test("P2-R1: Python verify --remediate auto-import works with __init__.py and refuses ambiguous duplicates", async (t) => {
  if (!hasBinary("python3") || !hasBinary("pyright")) {
    t.skip("python3 or pyright not found on PATH");
    return;
  }

  await t.test("P2-R1a: qualifyEdit still resolves pkg/model.py Order when __init__.py sorts first", async () => {
    await withIsolatedWorkspace("py-init", async (sb) => {
      writeFiles(sb.ws, {
        "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
        "__init__.py": "",
        "pkg/__init__.py": "",
        "pkg/model.py": [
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
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(res.status, 1, `expected exit 1, got ${res.status}: ${res.stdout}`);
      const rem = (res.json.result?.remediation || []).find((r) => r.hallucinationClass === "unresolved-name");
      assert.ok(rem, `expected unresolved-name entry, got ${JSON.stringify(res.json.result?.remediation)}`);
      assert.ok(
        rem.qualifyEdit &&
          typeof rem.qualifyEdit.newText === "string" &&
          rem.qualifyEdit.newText.includes("import Order"),
        `expected qualifyEdit importing Order even when __init__.py sorts first, got ${JSON.stringify(rem)}`
      );
    });
  });

  await t.test("P2-R1b: qualifyEdit MUST refuse (undefined) when two modules define DupThing", async () => {
    await withIsolatedWorkspace("py-ambig", async (sb) => {
      writeFiles(sb.ws, {
        "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
        "mod1.py": "class DupThing:\n    id: int\n",
        "mod2.py": "class DupThing:\n    name: str\n",
        "use.py": "def compute(x: DupThing) -> int:\n    return 1\n",
      });

      const res = await runC80(
        ["verify", "use.py", "--remediate", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(res.status, 1, `expected exit 1, got ${res.status}: ${res.stdout}`);
      const rem = (res.json.result?.remediation || []).find((r) => r.hallucinationClass === "unresolved-name");
      assert.ok(rem, `expected unresolved-name entry, got ${JSON.stringify(res.json.result?.remediation)}`);
      assert.strictEqual(
        rem.qualifyEdit,
        undefined,
        `ambiguous symbol DupThing (in both mod1.py and mod2.py) must NOT guess a qualifyEdit, got ${JSON.stringify(rem.qualifyEdit)}`
      );
    });
  });
});

// ===========================================================================
// P2-R2 (High) & P2-R5 (Medium): TypeScript shapeCore non-object type aliases,
// namespace modifiers, and Readonly<T> inherited modifiers
// ===========================================================================

test("TypeScript Loop 2 adversarial suite (P2-R2, P2-R5)", async (t) => {
  await withIsolatedWorkspace("ts-p2b", async (sb) => {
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
        "export interface MutableOrder {",
        "  id: string;",
        "  amount: number;",
        "}",
        "export interface StartEvent {",
        '  kind: "start";',
        "  ts: number;",
        "}",
        "export interface StopEvent {",
        '  kind: "stop";',
        "  reason: string;",
        "}",
        "export type Event = StartEvent | StopEvent;",
        "export type MyTuple = [string, number];",
        "export type MyArray = MutableOrder[];",
        "export type MyMap = Map<string, MutableOrder>;",
        "export type CondNamed<T> = T extends string ? StartEvent : StopEvent;",
        "",
        "export interface ReadonlySub extends Readonly<MutableOrder> {",
        "  extra: number;",
        "}",
        "",
        "export namespace Api {",
        "  export interface NsOrder {",
        "    readonly id: string;",
        "    note?: string;",
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/use.ts": "export const anchor = 1;\n",
    });

    await t.test("P2-R2: non-object type aliases preserve union/tuple/array/Map/conditional expressions instead of fabricating `{ ... }`", async () => {
      const checks = [
        ["Event", /StartEvent\s*\|\s*StopEvent|StopEvent\s*\|\s*StartEvent/, "discriminated union"],
        ["MyTuple", /\[\s*string\s*,\s*number\s*\]/, "tuple"],
        ["MyArray", /MutableOrder\[\]|Array<MutableOrder>/, "array"],
        ["MyMap", /Map<\s*string\s*,\s*MutableOrder\s*>/, "Map alias"],
        ["CondNamed", /extends\s+string\s*\?/, "conditional type"],
      ];
      for (const [name, pattern, desc] of checks) {
        const res = await runC80(
          ["shape", name, "--file", "src/use.ts", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir }
        );
        assert.strictEqual(res.status, 0, `expected exit 0 for ${name}, got ${res.status}: ${res.stdout}`);
        const def = res.json.result?.defs?.[0]?.def ?? "";
        assert.match(
          def,
          pattern,
          `${desc} '${name}' was corrupted instead of preserving ${pattern}; got:\n${def}`
        );
      }
    });

    await t.test("P2-R5a: namespace-scoped interface Api.NsOrder preserves readonly and ?", async () => {
      const res = await runC80(
        ["shape", "NsOrder", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
      const def = res.json.result?.defs?.[0]?.def ?? "";
      assert.match(def, /\breadonly\s+id\s*:/, `expected 'readonly id:' on Api.NsOrder, got:\n${def}`);
      assert.match(def, /\bnote\?\s*:/, `expected 'note?:' on Api.NsOrder, got:\n${def}`);
    });

    await t.test("P2-R5b: interface ReadonlySub extends Readonly<MutableOrder> preserves inherited readonly", async () => {
      const res = await runC80(
        ["shape", "ReadonlySub", "--file", "src/use.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
      const def = res.json.result?.defs?.[0]?.def ?? "";
      assert.match(def, /\breadonly\s+id\s*:/, `expected 'readonly id:' inherited from Readonly<MutableOrder>, got:\n${def}`);
      assert.match(def, /\breadonly\s+amount\s*:/, `expected 'readonly amount:' inherited from Readonly<MutableOrder>, got:\n${def}`);
    });
  });
});

// ===========================================================================
// P2-R3 (Medium) & P2-R4 (Medium): Rust aliased re-exports & multi-line `use`
// ===========================================================================

test("Rust Loop 2 adversarial suite (P2-R3, P2-R4)", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rust-p2b", async (sb) => {
    sb.extraRoots.push(path.join(sb.ws, "member_a"));
    writeFiles(sb.ws, {
      "Cargo.toml": ['[workspace]', 'members = ["dep_3", "member_a"]', 'resolver = "2"', ""].join("\n"),
      "dep_3/Cargo.toml": [
        "[package]",
        'name = "dep_3"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "dep_3/src/lib.rs": [
        "pub mod sub {",
        "    pub fn sub_fn() -> u32 { 1 }",
        "}",
        "pub struct Dep3Widget {",
        "    pub w: u32,",
        "}",
        "pub fn make_dep3() -> Dep3Widget {",
        "    Dep3Widget { w: 1 }",
        "}",
        "",
      ].join("\n"),
      "member_a/Cargo.toml": [
        "[package]",
        'name = "member_a"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[dependencies]",
        'dep_3 = { path = "../dep_3" }',
        "",
      ].join("\n"),
      "member_a/src/inner.rs": [
        "#[derive(Debug)]",
        "pub struct Bar {",
        "    pub bar_val: u32,",
        "}",
        "",
      ].join("\n"),
      "member_a/src/reexp.rs": [
        "pub use crate::inner::Bar as ReexpAlias;",
        "pub use crate::inner::Bar as ConflictName;",
        "",
      ].join("\n"),
      "member_a/src/genuine.rs": [
        "pub struct ConflictName {",
        "    pub gen_val: u32,",
        "}",
        "",
      ].join("\n"),
      "member_a/src/lib.rs": [
        "pub mod inner;",
        "pub mod reexp;",
        "pub mod genuine;",
        "pub use reexp::ReexpAlias;",
        "",
      ].join("\n"),
    });

    await t.test("P2-R3a: re-exported `pub use ... as ReexpAlias;` returns non-empty struct def", async () => {
      const res = await runC80(
        ["shape", "ReexpAlias", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stdout}`);
      const defs = res.json.result?.defs || [];
      assert.ok(
        defs.length >= 1 && defs[0].def.includes("pub bar_val: u32"),
        `expected non-empty struct def with 'pub bar_val: u32' for ReexpAlias, got defs=${JSON.stringify(defs)} block=${JSON.stringify(res.json.result?.block)}`
      );
    });

    await t.test("P2-R3b: collision between `pub use inner::Bar as ConflictName;` and `pub struct ConflictName` emits ambiguous-symbol", async () => {
      const res = await runC80(
        ["shape", "ConflictName", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(
        res.status,
        2,
        `expected exit 2 (ambiguous-symbol) when two distinct types share exported name ConflictName, got exit ${res.status}: ${res.stdout}`
      );
      assert.strictEqual(res.json.error?.code, "ambiguous-symbol");
    });

    await t.test("P2-R4: multi-line grouped `use dep_3::{\\n  Bogus,\\n};` extracts dep_3 API surface on verify --remediate", async () => {
      fs.writeFileSync(
        path.join(sb.ws, "member_a/src/lib.rs"),
        [
          "pub mod inner;",
          "pub mod reexp;",
          "pub mod genuine;",
          "use dep_3::{",
          "    Bogus,",
          "};",
          "pub fn f() {}",
          "",
        ].join("\n"),
        "utf8"
      );
      const res = await runC80(
        ["verify", "member_a/src/lib.rs", "--remediate", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir }
      );
      assert.strictEqual(res.parseError, undefined, `invalid JSON: ${res.stdout}`);
      assert.strictEqual(res.status, 1, `expected exit 1 on E0432, got ${res.status}: ${res.stdout}`);
      const rem = (res.json.result?.remediation || []).find((r) => r.hallucinationClass === "wrong-item");
      assert.ok(rem, `expected wrong-item entry, got ${JSON.stringify(res.json.result?.remediation)}`);
      assert.ok(
        rem.payload.includes("make_dep3") || rem.payload.includes("Dep3Widget"),
        `expected dep_3's real items ('make_dep3' or 'Dep3Widget') in payload for multi-line use group, got raw diagnostic:\n${rem.payload}`
      );
    });
  });
});
