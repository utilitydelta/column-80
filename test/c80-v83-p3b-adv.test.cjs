"use strict";

// Adversarial review proof tests for session-v83 Phase 3 Confirmation (Round 2).
//
// Proves the Loop 2 regression in `src/cli/outlineCore.ts:1262` (`buildNodes`
// source-order sort): when `effectiveRangeStartLine0` advances `clampedStart0`
// past a trailing comment on the preceding line (`node.range.start.line < clampedStart0`),
// recording raw `node.range.start.character` compares a column from the previous
// line against a same-line sibling's column on `clampedStart0`, inverting source order.
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p3b-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

function hasCmd(cmd) {
  return spawnSync("which", [cmd], { encoding: "utf8" }).status === 0;
}

const HAS_RUST = hasCmd("cargo") && hasCmd("rust-analyzer");

const tempDirs = [];
const activeDaemons = new Set();

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v83-p3b-adv",
  'export { outlineWithExtractor } from "../src/cli/outlineCore";\n',
);

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80p3b-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  assert.ok(
    path.join(dir, "0".repeat(32) + ".sock").length < 100,
    `socket path under ${dir} must stay < 100 bytes`,
  );
  return dir;
}

function runC80(args, { cwd = REPO_ROOT, runtimeDir, timeoutMs = 120000 } = {}) {
  const env = {
    ...process.env,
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
    maxBuffer: 16 * 1024 * 1024,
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
  const rt = mkRuntimeDir("c80p3b-");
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
  cleanupBundle();
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

// ===========================================================================
// P3B-F1: Loop 2 `buildNodes` source-order sort compares raw
// `node.range.start.character` even when `effectiveRangeStartLine0` shifted
// `startLine` forward off a preceding line's trailing comment, inverting
// same-line sibling order on real Rust enums, impl methods, and top-level fns.
// ===========================================================================

test(
  "P3B-F1a [Rust live]: c80 outline preserves source order for same-line siblings after a preceding-line trailing comment",
  { skip: !HAS_RUST && "cargo/rust-analyzer not installed" },
  () => {
    const ws = mkTempDir("c80-p3b-rs-");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "Cargo.toml"),
      ['[package]', 'name = "p3b_order"', 'version = "0.1.0"', 'edition = "2021"', ""].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(ws, "src", "lib.rs"),
      [
        "pub enum Status {",
        "    InitialHandshakeState, // initial state",
        "    Open, Closed,",
        "}",
        "pub struct S;",
        "impl S {",
        "    pub fn very_long_method_name(&self) {} // trailing comment",
        "    pub fn a(&self) {} pub fn b(&self) {}",
        "}",
        "pub struct Foo { pub x: i32 } // a fairly long trailing comment on line 10",
        "pub fn first() {} pub fn second() {}",
        "",
      ].join("\n"),
      "utf8",
    );

    withDaemon(ws, (rt) => {
      const res = runC80(["outline", "src/lib.rs", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: rt,
      });
      assert.strictEqual(res.status, 0, res.stderr || res.stdout);
      assert.strictEqual(res.json.ok, true);

      const syms = res.json.result.symbols;
      const topNames = syms.map((s) => s.name);
      assert.deepStrictEqual(
        topNames,
        ["Status", "S", "impl S", "Foo", "first", "second"],
        `top-level Rust symbols must stay in source order; got ${JSON.stringify(topNames)}`,
      );

      const statusChildren = (syms.find((s) => s.name === "Status")?.children || []).map((c) => c.name);
      assert.deepStrictEqual(
        statusChildren,
        ["InitialHandshakeState", "Open", "Closed"],
        `Status enum variants must stay in source order; got ${JSON.stringify(statusChildren)}`,
      );

      const implChildren = (syms.find((s) => s.name === "impl S")?.children || []).map((c) => c.name);
      assert.deepStrictEqual(
        implChildren,
        ["very_long_method_name", "a", "b"],
        `impl S methods must stay in source order; got ${JSON.stringify(implChildren)}`,
      );
    });
  },
);

test("P3B-F1b [unit]: outlineWithExtractor does not use previous-line startChar when effectiveRangeStartLine0 shifts startLine forward", async () => {
  const dir = mkTempDir("c80-p3b-unit-");
  const file = path.join(dir, "lib.rs");
  fs.writeFileSync(
    file,
    [
      "pub enum Status {",
      "    InitialHandshakeState, // initial state",
      "    Open, Closed,",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const mkRange = (sl, sc, el, ec) => ({
    start: { line: sl, character: sc },
    end: { line: el, character: ec },
  });

  // Exact LSP ranges rust-analyzer emits: `Open`'s range starts at `// initial state`
  // on line 1 col 27, while `Closed`'s range starts on line 2 col 10.
  const fakeExtractor = {
    documentSymbols: async () => [
      {
        name: "Status",
        kind: 10,
        range: mkRange(0, 0, 3, 1),
        selectionRange: mkRange(0, 9, 0, 15),
        children: [
          {
            name: "InitialHandshakeState",
            kind: 22,
            range: mkRange(1, 4, 1, 25),
            selectionRange: mkRange(1, 4, 1, 25),
            children: [],
          },
          {
            name: "Open",
            kind: 22,
            range: mkRange(1, 27, 2, 8),
            selectionRange: mkRange(2, 4, 2, 8),
            children: [],
          },
          {
            name: "Closed",
            kind: 22,
            range: mkRange(2, 10, 2, 16),
            selectionRange: mkRange(2, 10, 2, 16),
            children: [],
          },
        ],
      },
    ],
  };

  const out = await mod.outlineWithExtractor(fakeExtractor, {
    file,
    languageId: "rust",
    exportedOnly: false,
    depth: 2,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");
  assert.deepStrictEqual(
    out.result.symbols[0].children.map((c) => c.name),
    ["InitialHandshakeState", "Open", "Closed"],
  );
});
