"use strict";

/**
 * Phase 1 Adversarial Review Test Suite (Round 3) — post-Loop-3 verification
 * of `F10`–`F16` and remaining `c80 outline` / `c80 body` edge cases.
 *
 * Each F19..F22 test reproduces a verified end-to-end defect against
 * `dist/c80.cjs` in an isolated workspace + `C80_RUNTIME_DIR`, stopping every
 * daemon in both `finally` and `test.after`.
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const C80_BIN = path.join(REPO_ROOT, "dist/c80.cjs");

const activeWorkspaces = new Set();

function hasCmd(cmd) {
  const res = spawnSync("which", [cmd], { encoding: "utf8" });
  return res.status === 0;
}

const HAS_RUST = hasCmd("cargo") && hasCmd("rust-analyzer");
const HAS_GO = hasCmd("go") && hasCmd("gopls");

function runC80(args, { cwd, runtimeDir, timeoutMs = 60_000 }) {
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env: { ...process.env, C80_RUNTIME_DIR: runtimeDir },
    encoding: "utf8",
    timeout: timeoutMs,
  });
  let json = null;
  if (res.stdout && res.stdout.trim().startsWith("{")) {
    try {
      json = JSON.parse(res.stdout);
    } catch {
      json = null;
    }
  }
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    json,
  };
}

function stopWorkspace(sb) {
  try {
    runC80(["stop", "--root", sb.ws, "--json"], { cwd: sb.ws, runtimeDir: sb.rt, timeoutMs: 15_000 });
  } catch {
    // best effort
  }
  try {
    fs.rmSync(sb.root, { recursive: true, force: true });
  } catch {
    // best effort
  }
  activeWorkspaces.delete(sb);
}

async function withWorkspace(tag, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `c80p1c-${tag}-`));
  const ws = path.join(root, "w");
  const rt = path.join(root, "r");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(rt, { recursive: true, mode: 0o700 });
  const sb = { root, ws, rt };
  activeWorkspaces.add(sb);
  try {
    return await fn(sb);
  } finally {
    stopWorkspace(sb);
  }
}

function setupTsProject(ws, files, extraCompilerOptions = {}) {
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules/typescript"),
    path.join(ws, "node_modules/typescript"),
  );
  fs.writeFileSync(
    path.join(ws, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          strict: true,
          ...extraCompilerOptions,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
  );
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function setupRustProject(ws, libRs) {
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, "Cargo.toml"),
    ['[package]', 'name = "adv_p1c"', 'version = "0.1.0"', 'edition = "2021"', ""].join("\n"),
  );
  fs.writeFileSync(path.join(ws, "src/lib.rs"), libRs);
}

function setupGoProject(ws, files) {
  fs.writeFileSync(path.join(ws, "go.mod"), "module example.com/advp1c\n\ngo 1.22\n");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(ws, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

test.after(() => {
  for (const sb of [...activeWorkspaces]) {
    stopWorkspace(sb);
  }
});

// ---------------------------------------------------------------------------
// F19: Rust trailing comments on a declaration line pollute the NEXT item's
// `startLine`, `defLine`, `signature` (`impl`), and `c80 body` span.
// ---------------------------------------------------------------------------
test(
  "F19 [Rust]: trailing // or /* */ comments on preceding declarations must not leak into next item outline or body",
  { skip: !HAS_RUST && "cargo/rust-analyzer not installed" },
  async () => {
    await withWorkspace("f19-rs", async ({ ws, rt }) => {
      setupRustProject(
        ws,
        [
          "pub struct Point { pub x: i32 } // trailing struct comment",
          "impl Point {",
          "    pub fn get_x(&self) -> i32 { self.x } // trailing method comment",
          "    pub fn get_y(&self) -> i32 { 0 }",
          "}",
          "pub const A: u32 = 1; // first constant",
          "pub const B: u32 = 2; /* trailing block comment */",
          "pub const C: u32 = 3;",
          "pub fn first() {} // end of first",
          "/// Real doc for second.",
          "pub fn second() {}",
          "",
        ].join("\n"),
      );

      const outlineRes = runC80(["outline", "src/lib.rs", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: rt,
      });
      assert.strictEqual(outlineRes.status, 0, outlineRes.stdout + outlineRes.stderr);
      const syms = outlineRes.json.result.symbols;

      const implSym = syms.find((s) => s.kind === "impl");
      assert.ok(implSym, "expected impl Point symbol");
      assert.strictEqual(
        implSym.signature,
        "impl Point",
        `impl Point signature leaked previous line: ${implSym.signature}`,
      );
      assert.strictEqual(implSym.defLine, 2, `impl Point defLine should be 2, got ${implSym.defLine}`);
      assert.strictEqual(implSym.startLine, 2, `impl Point startLine should be 2, got ${implSym.startLine}`);

      const getY = (implSym.children || []).find((c) => c.name === "get_y");
      assert.ok(getY, "expected Point::get_y");
      assert.strictEqual(getY.startLine, 4, `get_y startLine should be 4, got ${getY.startLine}`);

      const constB = syms.find((s) => s.name === "B");
      const constC = syms.find((s) => s.name === "C");
      const fnSecond = syms.find((s) => s.name === "second");
      assert.strictEqual(constB.startLine, 7, `B startLine should be 7, got ${constB.startLine}`);
      assert.strictEqual(constC.startLine, 8, `C startLine should be 8, got ${constC.startLine}`);
      assert.strictEqual(fnSecond.startLine, 10, `second startLine should be 10 (its /// doc), got ${fnSecond.startLine}`);

      // `c80 body` must never prepend the previous declaration onto the requested symbol.
      const bodyGetY = runC80(["body", "src/lib.rs::Point::get_y", "--no-doc", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: rt,
      });
      assert.strictEqual(bodyGetY.status, 0, bodyGetY.stdout);
      assert.strictEqual(bodyGetY.json.result.startLine, 4);
      assert.ok(
        !bodyGetY.json.result.body.includes("get_x"),
        `body Point::get_y leaked previous method get_x:\n${bodyGetY.json.result.body}`,
      );

      const bodyC = runC80(["body", "src/lib.rs::C", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(bodyC.status, 0, bodyC.stdout);
      assert.strictEqual(bodyC.json.result.startLine, 8);
      assert.ok(!bodyC.json.result.body.includes("const B"), `body C leaked const B:\n${bodyC.json.result.body}`);

      const bodySecond = runC80(["body", "src/lib.rs::second", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: rt,
      });
      assert.strictEqual(bodySecond.status, 0, bodySecond.stdout);
      assert.strictEqual(bodySecond.json.result.startLine, 10);
      assert.ok(
        !bodySecond.json.result.body.includes("fn first"),
        `body second leaked fn first:\n${bodySecond.json.result.body}`,
      );
    });
  },
);

// ---------------------------------------------------------------------------
// F20a: Multi-line TS `export { ... }` exceeding 50 lines leaks duplicate
// `variable` symbols past line 50 and breaks `c80 body` with ambiguous-symbol.
// ---------------------------------------------------------------------------
test("F20a [TypeScript]: multi-line export { ... } with >50 specifiers does not leak duplicates or break body", async () => {
  await withWorkspace("f20a-ts", async ({ ws, rt }) => {
    const decls = [];
    const specs = [];
    for (let i = 1; i <= 55; i++) {
      decls.push(`function fn${i}(): number { return ${i}; }`);
      specs.push(`  fn${i},`);
    }
    setupTsProject(ws, {
      "src/barrel.ts": [...decls, "export {", ...specs, "};", ""].join("\n"),
    });

    const outlineRes = runC80(["outline", "src/barrel.ts", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(outlineRes.status, 0, outlineRes.stdout + outlineRes.stderr);
    const leaked = outlineRes.json.result.symbols.filter((s) => s.kind !== "function");
    assert.deepStrictEqual(
      leaked.map((s) => `${s.name}:${s.kind}@L${s.defLine}`),
      [],
      `export-list specifiers past line 50 leaked into outline: ${leaked.map((s) => s.name).join(", ")}`,
    );

    const bodyRes = runC80(["body", "src/barrel.ts::fn55", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(bodyRes.status, 0, `expected body fn55 ok, got: ${bodyRes.stdout}`);
    assert.strictEqual(bodyRes.json.result.symbol, "fn55");
    assert.strictEqual(bodyRes.json.result.kind, "function");
  });
});

// ---------------------------------------------------------------------------
// F20b: Multi-line TS `export { ... }` with a multi-line `/* ...\n * end */`
// comment leaks subsequent specifiers and breaks `c80 body`.
// ---------------------------------------------------------------------------
test("F20b [TypeScript]: multi-line export { ... } with multi-line block comment ending with text before */", async () => {
  await withWorkspace("f20b-ts", async ({ ws, rt }) => {
    setupTsProject(ws, {
      "src/block.ts": [
        "function alpha(): number { return 1; }",
        "function beta(): number { return 2; }",
        "export {",
        "  alpha,",
        "  /* group two",
        "   * helpers */",
        "  beta,",
        "};",
        "",
      ].join("\n"),
    });

    const outlineRes = runC80(["outline", "src/block.ts", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(outlineRes.status, 0, outlineRes.stdout + outlineRes.stderr);
    const betaSyms = outlineRes.json.result.symbols.filter((s) => s.name === "beta");
    assert.strictEqual(
      betaSyms.length,
      1,
      `expected 1 beta symbol, got ${betaSyms.length}: ${JSON.stringify(betaSyms)}`,
    );

    const bodyRes = runC80(["body", "src/block.ts::beta", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(bodyRes.status, 0, `expected body beta ok, got: ${bodyRes.stdout}`);
    assert.strictEqual(bodyRes.json.result.kind, "function");
  });
});

// ---------------------------------------------------------------------------
// F21: Same-line TS decorator with escaped backtick in template literal
// fails `stripLeadingTsDecorators`, reporting `exported: false`.
// ---------------------------------------------------------------------------
// Deferred [Phase 1 / F21] in session-v83/scraps.md: same-line TS decorator with
// escaped backtick in template literal.
test.skip("F21 [TypeScript, deferred]: same-line decorator with escaped backtick in template literal keeps exported: true", async () => {
  await withWorkspace("f21-ts", async ({ ws, rt }) => {
    setupTsProject(
      ws,
      {
        "src/deco.ts": [
          "function Tag(_label: string) { return (_target: unknown) => {}; }",
          "@Tag(`uses \\`code\\` and \\`tick`) export class BacktickDecorated {",
          "  id = 1;",
          "}",
          "",
        ].join("\n"),
      },
      { experimentalDecorators: true },
    );

    const outlineRes = runC80(["outline", "src/deco.ts", "--exported", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(outlineRes.status, 0, outlineRes.stdout + outlineRes.stderr);
    const names = outlineRes.json.result.symbols.map((s) => s.name);
    assert.ok(
      names.includes("BacktickDecorated"),
      `BacktickDecorated vanished from --exported outline: ${JSON.stringify(outlineRes.json.result.symbols)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// F22: Rust raw string literal (`r#"..."#`) containing `"` before `//` gets
// truncated mid-literal by `stripTrailingLineComment` in `c80 outline`.
// ---------------------------------------------------------------------------
// Deferred [Phase 1 / F22] in session-v83/scraps.md: Rust raw string literal with
// odd embedded quotes before trailing // comment in outline signature.
test.skip(
  "F22 [Rust, deferred]: raw string literal containing embedded quotes before // is not truncated by stripTrailingLineComment",
  async () => {
    await withWorkspace("f22-rs", async ({ ws, rt }) => {
      setupRustProject(
        ws,
        [
          'pub const HTML: &str = r#"<a href="https://example.com">link</a>"#; // trailing note',
          "",
        ].join("\n"),
      );

      const outlineRes = runC80(["outline", "src/lib.rs", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: rt,
      });
      assert.strictEqual(outlineRes.status, 0, outlineRes.stdout + outlineRes.stderr);
      const htmlSym = outlineRes.json.result.symbols.find((s) => s.name === "HTML");
      assert.ok(htmlSym, "expected HTML const symbol");
      assert.strictEqual(
        htmlSym.signature,
        'pub const HTML: &str = r#"<a href="https://example.com">link</a>"#;',
        `raw string signature corrupted: ${htmlSym.signature}`,
      );
    });
  },
);

// ---------------------------------------------------------------------------
// Confirmation regression checks for Loop 3 fixes (`F10`–`F16`)
// ---------------------------------------------------------------------------
test("Verified Round 3 invariants: Go directional channels + generics/inline structs, TS decorator/type/export safety", async () => {
  await withWorkspace("r3-inv-ts", async ({ ws, rt }) => {
    setupTsProject(
      ws,
      {
        "src/ok.ts": [
          "function Seal(_t: unknown) {}",
          "function Dec<T>(_fn?: () => T) { return (_t: unknown) => {}; }",
          "@Dec<() => void>() export class GenericDeco {",
          "  type = 'node';",
          "  @Seal private hidden(): number { return 1; }",
          "  @Seal get count(): number { return 2; }",
          "}",
          "export interface InlineEv { type: string; id: number; }",
          "export enum Status { alpha, beta }",
          "",
        ].join("\n"),
      },
      { experimentalDecorators: true },
    );

    const out = runC80(["outline", "src/ok.ts", "--exported", "--root", ws, "--json"], {
      cwd: ws,
      runtimeDir: rt,
    });
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    const cls = out.json.result.symbols.find((s) => s.name === "GenericDeco");
    assert.ok(cls && cls.exported === true, "GenericDeco should be exported");
    const typeField = cls.children.find((c) => c.name === "type");
    assert.strictEqual(typeField.kind, "field");
    assert.strictEqual(
      cls.children.find((c) => c.name === "hidden"),
      undefined,
      "same-line @Seal private hidden() must stay excluded under --exported",
    );
    const getter = cls.children.find((c) => c.name === "count");
    assert.strictEqual(getter.kind, "method");
    assert.ok(!getter.signature.includes("return 2"), "same-line decorated getter must not leak body");

    const ev = out.json.result.symbols.find((s) => s.name === "InlineEv");
    assert.strictEqual(ev.children.find((c) => c.name === "type").kind, "field");
    const bodyEv = runC80(["body", "src/ok.ts:8", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
    assert.strictEqual(bodyEv.status, 0, bodyEv.stdout);
    assert.strictEqual(bodyEv.json.result.symbol, "InlineEv");
  });

  if (HAS_GO) {
    await withWorkspace("r3-inv-go", async ({ ws, rt }) => {
      setupGoProject(ws, {
        "pipe.go": [
          "package advp1c",
          "",
          "// Point doc",
          "type Point struct { X int; Y int }",
          "",
          "func Pipe[T any](in <-chan T, out chan<- struct{ V T }) <-chan struct{ V T } {",
          "    res := make(chan struct{ V T })",
          "    go func() { for v := range in { out <- struct{ V T }{V: v} } }()",
          "    return res",
          "}",
          "",
        ].join("\n"),
      });

      const out = runC80(["outline", "pipe.go", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(out.status, 0, out.stdout + out.stderr);
      const pipe = out.json.result.symbols.find((s) => s.name === "Pipe");
      assert.strictEqual(pipe.signature, "func Pipe[T any](in <-chan T, out chan<- struct{ V T }) <-chan struct{ V T }");

      const bodyDoc = runC80(["body", "pipe.go:3", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt });
      assert.strictEqual(bodyDoc.status, 0, bodyDoc.stdout);
      assert.strictEqual(bodyDoc.json.result.symbol, "Point");
    });
  }
});
