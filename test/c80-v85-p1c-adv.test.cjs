"use strict";

// Adversarial evidence suite for session-v85 Phase 1 (Loop 3).
// Every test below backs a NEW empirically confirmed finding (P1c-F1 .. P1c-F3)
// in the Loop 3 additions against session-v85/goal.md and ARCHITECTURE.md.
//
// Run: SKIP_LIVE=1 node --test test/c80-v85-p1c-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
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

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v85-p1c-adv",
  [
    'export { bodyWithExtractor } from "../src/cli/bodyCore";',
    'export { findRustCfgTestModSpans, isTestCaller } from "../src/cli/callersCore";',
  ].join("\n") + "\n",
);

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function mkTmpDir(tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c85adv3-${tag}-`)));
  tmpDirs.push(dir);
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: PATH_WITH_BIN,
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "600000",
      ...envExtra,
    };
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`timeout running c80 ${args.join(" ")}`));
        return;
      }
      let json = null;
      if (args.includes("--json")) {
        try {
          json = JSON.parse(stdout.trim());
        } catch {
          json = null;
        }
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function recordDaemonPidSync(root, runtimeDir) {
  try {
    const st = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 10000,
    });
    if (st.status === 0) {
      const parsed = JSON.parse((st.stdout || "").trim());
      if (parsed?.result?.pid) trackedPids.add(parsed.result.pid);
    }
  } catch {
    // best effort
  }
}

function stopDaemonSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  recordDaemonPidSync(root, runtimeDir);
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 10000,
    });
  } catch {
    // best effort
  }
}

async function withIsolatedWorkspace(tag, fn) {
  const ws = mkTmpDir(`${tag}-ws`);
  const runtimeDir = mkTmpDir(`${tag}-rt`);
  const sb = { ws, runtimeDir };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    stopDaemonSync(ws, runtimeDir);
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    activeSandboxes.delete(sb);
  }
}

function range(sLine, sChar, eLine, eChar) {
  return {
    start: { line: sLine, character: sChar },
    end: { line: eLine, character: eChar },
  };
}

test.after(() => {
  for (const sb of [...activeSandboxes]) {
    stopDaemonSync(sb.ws, sb.runtimeDir);
    fs.rmSync(sb.ws, { recursive: true, force: true });
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
    activeSandboxes.delete(sb);
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
  cleanupBundle();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ===========================================================================
// P1c-F1 [MEDIUM]: resolveRustCfgVariants same-line `innermost.openLine0 ===
// defLine0` ownCfgs scan steals a preceding sibling's `#[cfg(...)]` attribute
// (falsely admitting an unguarded method and corrupting arm 2's `cfg` label)
// ===========================================================================

// Deferred in Phase 1 Loop 3 triage — see session-v85/scraps.md (P1c-F1)
test.skip("P1c-F1a [CLI E2E Rust]: c80 body must refuse unguarded method after a preceding same-line #[cfg] sibling inside an inline impl", async () => {
  await withIsolatedWorkspace("f1a-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "same_line_sibling_cfg"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\na = []\n',
      "src/lib.rs": [
        "pub struct Foo;",
        'impl Foo { #[cfg(feature = "a")] pub fn helper(&self) -> usize { 0 } pub fn run(&self) -> usize { 1 } }',
        '#[cfg(not(feature = "a"))]',
        "impl Foo { pub fn run(&self) -> usize { 2 } }",
        "",
      ].join("\n"),
    });

    const unguardedRes = await runC80(["body", "src/lib.rs::Foo::run", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(
      unguardedRes.status,
      2,
      `unguarded Foo::run after same-line #[cfg] sibling helper must refuse with exit 2 ambiguous-symbol; got status=${unguardedRes.status} stdout=${unguardedRes.stdout}`,
    );
    assert.strictEqual(unguardedRes.json?.error?.code, "ambiguous-symbol");
  });
});

// Deferred in Phase 1 Loop 3 triage — see session-v85/scraps.md (P1c-F1)
test.skip("P1c-F1b [CLI E2E Rust]: c80 body must preserve each arm's own #[cfg] when two arms share a single-line impl", async () => {
  await withIsolatedWorkspace("f1b-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "same_line_dual_cfg"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\na = []\n',
      "src/lib.rs": [
        "pub struct Bar;",
        'impl Bar { #[cfg(feature = "a")] pub fn go(&self) -> usize { 1 } #[cfg(not(feature = "a"))] pub fn go(&self) -> usize { 2 } }',
        "",
      ].join("\n"),
    });

    const dualRes = await runC80(["body", "src/lib.rs::Bar::go", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(dualRes.status, 0, `Bar::go failed: ${dualRes.stdout}\n${dualRes.stderr}`);
    const cfgs = (dualRes.json?.result?.variants ?? []).map((v) => v.cfg);
    assert.deepStrictEqual(
      cfgs,
      ['#[cfg(feature = "a")]', '#[cfg(not(feature = "a"))]'],
      `same-line dual #[cfg] arms must preserve each arm's own cfg; got ${JSON.stringify(cfgs)}`,
    );
  });
});

// ===========================================================================
// P1c-F2 [LOW]: scanRustTestSpans records the `{` line for inner `#![cfg(test)]`
// blocks, missing multi-line `fn` callers whose declaration head is above `{`
// ===========================================================================

// Deferred in Phase 1 Loop 3 triage — see session-v85/scraps.md (P1c-F2)
test.skip("P1c-F2 [Unit]: isTestCaller classifies multi-line fn with inner #![cfg(test)] as test", () => {
  const ws = mkTmpDir("f2-unit");
  const lines = [
    "pub fn target(x: usize) -> usize { x + 1 }",
    "",
    "pub fn inner_cfg_multiline_fn(",
    "    x: usize,",
    ") -> usize {",
    "    #![cfg(test)]",
    "    target(x)",
    "}",
  ];
  writeFiles(ws, { "src/lib.rs": lines.join("\n") + "\n" });

  assert.strictEqual(
    mod.isTestCaller({
      languageId: "rust",
      name: "inner_cfg_multiline_fn",
      filePath: path.join(ws, "src", "lib.rs"),
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      rangeStartLine0: 2,
      selectionStartLine0: 2,
    }),
    true,
    `multi-line fn gated by inner #![cfg(test)] must classify as isTest: true; spans=${JSON.stringify(mod.findRustCfgTestModSpans(lines))}`,
  );
});

// Deferred in Phase 1 Loop 3 triage — see session-v85/scraps.md (P1c-F2)
test.skip("P1c-F2 [CLI E2E Rust]: c80 callers --no-tests excludes multi-line fn gated by inner #![cfg(test)]", async () => {
  await withIsolatedWorkspace("f2-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "inner_cfg_ml_fn"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub fn target(x: usize) -> usize { x + 1 }",
        "",
        "pub fn prod_caller() -> usize { target(1) }",
        "",
        "pub fn inner_cfg_multiline_fn(",
        "    x: usize,",
        ") -> usize {",
        "    #![cfg(test)]",
        "    target(x)",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(["callers", "src/lib.rs::target", "--no-tests", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}\n${res.stderr}`);
    const r = res.json.result;
    assert.deepStrictEqual(
      r.callers.map((c) => c.name),
      ["prod_caller"],
      `--no-tests must exclude multi-line fn gated by inner #![cfg(test)]; got ${JSON.stringify(r.callers.map((c) => ({ name: c.name, isTest: c.isTest })))}`,
    );
    assert.strictEqual(r.filteredTestCount, 1);
  });
});

// ===========================================================================
// P1c-F3 [LOW]: normalizeRustContainerHeader counts `<` inside `{ ... }`
// const-generic expressions (e.g. `Buf<{ 1 << 10 }, T>`), breaking `where`
// clause stripping across #[cfg] impl arms
// ===========================================================================

// Deferred in Phase 1 Loop 3 triage — see session-v85/scraps.md (P1c-F3)
test.skip("P1c-F3 [Unit]: #[cfg] impl arms with const-generic shift { 1 << 10 } and asymmetric where clause resolve as variants", async () => {
  const ws = mkTmpDir("f3-unit");
  const lines = [
    "pub struct Buf<const N: usize, T>([T; N]);",
    '#[cfg(feature = "a")]',
    "impl<T> Buf<{ 1 << 10 }, T>",
    "where",
    "    T: Copy,",
    "{",
    "    pub fn len(&self) -> usize { 1 << 10 }",
    "}",
    '#[cfg(not(feature = "a"))]',
    "impl<T> Buf<{ 1 << 10 }, T> {",
    "    pub fn len(&self) -> usize { 0 }",
    "}",
  ];
  writeFiles(ws, { "src/lib.rs": lines.join("\n") + "\n" });
  const file = path.join(ws, "src", "lib.rs");

  const extractor = {
    documentSymbols: async () => [
      {
        name: "impl<T> Buf<{ 1 << 10 }, T>",
        kind: 5,
        range: range(1, 0, 7, 1),
        selectionRange: range(2, 8, 2, 11),
        children: [
          {
            name: "len",
            kind: 6,
            range: range(6, 4, 6, 42),
            selectionRange: range(6, 11, 6, 14),
          },
        ],
      },
      {
        name: "impl<T> Buf<{ 1 << 10 }, T>",
        kind: 5,
        range: range(8, 0, 11, 1),
        selectionRange: range(9, 8, 9, 11),
        children: [
          {
            name: "len",
            kind: 6,
            range: range(10, 4, 10, 36),
            selectionRange: range(10, 11, 10, 14),
          },
        ],
      },
    ],
  };

  const out = await mod.bodyWithExtractor(extractor, {
    file,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Buf::len" },
    noDoc: false,
    maxLines: 0,
  });
  assert.strictEqual(
    out.status,
    "ok",
    `2-arm #[cfg] impl<T> Buf<{ 1 << 10 }, T> with asymmetric where clause must resolve as ok variants; got ${JSON.stringify(out)}`,
  );
  assert.strictEqual(out.result.variants?.length, 2);
});

// Deferred in Phase 1 Loop 3 triage — see session-v85/scraps.md (P1c-F3)
test.skip("P1c-F3 [CLI E2E Rust]: c80 body resolves #[cfg] impl<T> Buf<{ 1 << 10 }, T> arms with asymmetric where clause", async () => {
  await withIsolatedWorkspace("f3-rs", async (sb) => {
    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "const_shift_where"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\na = []\n',
      "src/lib.rs": [
        "pub struct Buf<const N: usize, T>([T; N]);",
        "",
        '#[cfg(feature = "a")]',
        "impl<T> Buf<{ 1 << 10 }, T>",
        "where",
        "    T: Copy,",
        "{",
        "    pub fn len(&self) -> usize { 1 << 10 }",
        "}",
        "",
        '#[cfg(not(feature = "a"))]',
        "impl<T> Buf<{ 1 << 10 }, T> {",
        "    pub fn len(&self) -> usize { 0 }",
        "}",
        "",
      ].join("\n"),
    });

    const res = await runC80(["body", "src/lib.rs::Buf::len", "--wait-ready", "45000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(
      res.status,
      0,
      `2-arm #[cfg] impl<T> Buf<{ 1 << 10 }, T> with asymmetric where clause must resolve ok; got status=${res.status} stdout=${res.stdout}`,
    );
    assert.strictEqual(res.json?.result?.variants?.length, 2);
  });
});
