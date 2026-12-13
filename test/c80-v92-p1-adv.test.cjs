"use strict";

// Adversarial defect-proof suite for session-v92 Phase 1 (`c80` v0.7.0).
// Every test below asserts the required contract behavior and FAILS empirically
// against the Phase 1 Loop 1 implementation, proving defects P1-F1 through P1-F12.
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = fs.realpathSync(path.join(REPO_ROOT, "node_modules", "typescript"));
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH ? `${NODE_BIN}${path.delimiter}${process.env.PATH}` : NODE_BIN;
const SHELL_SAFE_BYTES = 9500;

function hasBinary(name) {
  const dirs = String(PATH_WITH_BIN || "").split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, process.platform === "win32" ? `${name}.exe` : name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");
const HAS_GO = hasBinary("go") && hasBinary("gopls");

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v92-p1-adv",
  [
    'export { resolveAnySymbolTarget, classifyTargetInput, parseRustImplSpec } from "../src/cli/addressing";',
  ].join("\n"),
);

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

const activeSandboxes = new Set();
const trackedPids = new Set();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0) {
        const state = stat.slice(close + 1).trimStart()[0];
        if (state === "Z" || state === "X") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 10000 });
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
}

async function waitPidsExit(pids, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = [...pids].filter((p) => isPidAlive(p));
    if (alive.length === 0) return [];
    await new Promise((r) => setTimeout(r, 50));
  }
  return [...pids].filter((p) => isPidAlive(p));
}

function buildCliEnv(runtimeDir) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "120000",
    NO_COLOR: "1",
  };
  for (const k of ACTOR_ENV_VARS) delete env[k];
  return env;
}

function runC80(args, { cwd, runtimeDir, timeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: buildCliEnv(runtimeDir),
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
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms`));
        return;
      }
      let json = null;
      if (args.includes("--json")) {
        try {
          json = JSON.parse(stdout.trim());
        } catch {}
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createSandbox(prefix, files, { linkTs = false } = {}) {
  const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80v92-adv-${prefix}-`)));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: ws, timeout: 10000 });
  writeFiles(ws, files);
  if (linkTs) {
    fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
    fs.symlinkSync(TYPESCRIPT_DIR, path.join(ws, "node_modules", "typescript"));
  }
  const sb = {
    baseDir,
    runtimeDir,
    ws,
    mockPids: new Set(),
    daemonPids: new Set(),
    c80(args, opts = {}) {
      return runC80(args, { cwd: opts.cwd || ws, runtimeDir, timeoutMs: opts.timeoutMs || 90000 });
    },
    async cleanup() {
      const pids = new Set([...sb.mockPids, ...sb.daemonPids]);
      try {
        const st = await runC80(["status", "--root", ws, "--json"], { cwd: ws, runtimeDir, timeoutMs: 10000 });
        if (Number.isInteger(st.json?.result?.pid)) pids.add(st.json.result.pid);
      } catch {}
      const psBefore = listPsEntries();
      for (const e of psBefore) {
        if (e.command.includes(runtimeDir)) pids.add(e.pid);
      }
      // BFS descendants of daemon PIDs.
      const q = [...pids];
      while (q.length > 0) {
        const parent = q.shift();
        for (const e of psBefore) {
          if (e.ppid === parent && !pids.has(e.pid)) {
            pids.add(e.pid);
            q.push(e.pid);
          }
        }
      }
      try {
        await runC80(["stop", "--root", ws, "--json"], { cwd: ws, runtimeDir, timeoutMs: 15000 });
      } catch {}
      for (const pid of sb.mockPids) {
        if (isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      const survivors = (await waitPidsExit(pids, 4000)).filter((p) => p !== process.pid && isPidAlive(p));
      for (const pid of survivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      activeSandboxes.delete(sb);
      try {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } catch {}
      assert.deepStrictEqual(survivors, [], `orphan PIDs survived teardown: ${survivors.join(", ")}`);
    },
  };
  activeSandboxes.add(sb);
  return sb;
}

test.after(async () => {
  cleanupBundle();
  for (const sb of [...activeSandboxes]) {
    try {
      await sb.cleanup();
    } catch {}
  }
  for (const pid of [...trackedPids]) {
    if (pid !== process.pid && isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
});

// ===========================================================================
// Rust Adversarial Suite (P1-F1, P1-F2, P1-F6, P1-F7, P1-F9, P1-F10, P1-F11)
// ===========================================================================

test(
  "Rust Phase 1 adversarial defects (P1-F1, P1-F2, P1-F6, P1-F7, P1-F9, P1-F10, P1-F11)",
  { skip: !HAS_RUST },
  async (t) => {
    const sb = createSandbox("rs", {
      "Cargo.toml": '[package]\nname = "adv_p1_rs"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub mod types;",
        "pub mod split_impl;",
        "pub mod drop_impl;",
        "pub mod trait_mod;",
        "pub mod str_impl;",
        "pub mod display_dual;",
        "pub mod bounds;",
        "pub mod leak;",
        "pub mod cfg_bound;",
        "pub mod duplicate;",
        "pub fn call_local(x: types::LocalOk) -> u32 { x.get() }",
        "",
      ].join("\n"),
      "src/types.rs": [
        "pub struct SplitType { pub v: u32 }",
        "pub struct SplitRun { pub id: u64 }",
        "pub struct DualFile { pub x: u32 }",
        "impl DualFile {",
        "    pub fn in_types(&self) -> u32 { self.x }",
        "}",
        "pub struct LocalOk { pub v: u32 }",
        "impl LocalOk {",
        "    pub fn get(&self) -> u32 { self.v }",
        "}",
        "",
      ].join("\n"),
      "src/split_impl.rs": [
        "use crate::types::{SplitType, DualFile};",
        "impl SplitType {",
        "    pub fn value(&self) -> u32 { self.v }",
        "}",
        "impl DualFile {",
        "    pub fn in_split(&self) -> u32 { self.x + 1 }",
        "}",
        "",
      ].join("\n"),
      "src/drop_impl.rs": [
        "use crate::types::SplitRun;",
        "impl Drop for SplitRun {",
        "    fn drop(&mut self) { let _ = self.id; }",
        "}",
        "",
      ].join("\n"),
      "src/trait_mod.rs": "pub trait LocalTrait { fn tag(&self) -> usize; }\n",
      "src/str_impl.rs": [
        "use crate::trait_mod::LocalTrait;",
        "impl LocalTrait for String {",
        "    fn tag(&self) -> usize { self.len() }",
        "}",
        "",
      ].join("\n"),
      "src/display_dual.rs": [
        "use std::fmt;",
        "pub struct Dual(pub u32);",
        "impl std::fmt::Display for Dual {",
        '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result { write!(f, "owned:{}", self.0) }',
        "}",
        "impl<'a> std::fmt::Display for &'a Dual {",
        '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result { write!(f, "ref:{}", self.0) }',
        "}",
        "",
      ].join("\n"),
      "src/bounds.rs": [
        "pub struct Pair<F, T>(pub F, pub T);",
        "impl<F: Fn(&str) -> usize, T: Clone> Pair<F, T> {",
        '    pub fn run(&self) -> usize { (self.0)("a") }',
        "}",
        "pub struct Bounded<T>(pub T);",
        "impl<T> Bounded<T> where T: Clone {",
        "    pub fn dup(&self) -> T { self.0.clone() }",
        "}",
        "",
      ].join("\n"),
      "src/leak.rs": [
        "pub mod other {",
        "    pub struct LeakType { pub other_v: u32 }",
        "}",
        "pub struct LeakType { pub top_v: u32 }",
        "impl LeakType {",
        "    pub fn top_fn(&self) -> u32 { self.top_v }",
        "}",
        "impl other::LeakType {",
        "    pub fn other_fn(&self) -> u32 { self.other_v }",
        "}",
        "",
      ].join("\n"),
      "src/cfg_bound.rs": [
        "pub struct CfgBound<T>(pub T);",
        "#[cfg(unix)]",
        "impl<T: Clone> CfgBound<T> {",
        '    pub fn kind(&self) -> &\'static str { "unix" }',
        "}",
        "#[cfg(not(unix))]",
        "impl<T> CfgBound<T> {",
        '    pub fn kind(&self) -> &\'static str { "other" }',
        "}",
        "",
      ].join("\n"),
      "src/duplicate.rs": [
        "pub struct Multi;",
        "impl Multi { pub fn a(&self) -> u32 { 1 } }",
        "impl Multi { pub fn b(&self) -> u32 { 2 } }",
        "",
      ].join("\n"),
    });

    try {
      const warm = await sb.c80(["warm", "--root", sb.ws, "--lang", "rs", "--json"]);
      assert.strictEqual(warm.status, 0, `warm failed: ${warm.stdout}\n${warm.stderr}`);

      await t.test("P1-F1 [HIGH]: bare workspace impl targets must find cross-file impls and refuse cross-file ambiguity", async () => {
        // 1. Unique inherent impl in a different file from struct definition.
        const split = await sb.c80(["body", "impl SplitType", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(split.status, 0, `bare 'impl SplitType' failed (cross-file impl missed): ${split.stdout}`);
        assert.strictEqual(split.json.result.kind, "impl");
        assert.ok(split.json.result.file.endsWith("src/split_impl.rs"), `wrong file: ${split.json.result.file}`);

        // 2. Unique trait impl (`Drop for SplitRun`) in a different file from `struct SplitRun`.
        const dropRes = await sb.c80(["body", "Drop for SplitRun", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(dropRes.status, 0, `bare 'Drop for SplitRun' failed (cross-file trait impl missed): ${dropRes.stdout}`);
        assert.strictEqual(dropRes.json.result.kind, "impl");
        assert.ok(dropRes.json.result.file.endsWith("src/drop_impl.rs"));

        // 3. Unique local-trait impl for foreign type (`LocalTrait for String`) in another file.
        const foreign = await sb.c80(["body", "LocalTrait for String", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(foreign.status, 0, `bare 'LocalTrait for String' failed: ${foreign.stdout}`);
        assert.strictEqual(foreign.json.result.kind, "impl");
        assert.ok(foreign.json.result.file.endsWith("src/str_impl.rs"));

        // 4. Ambiguity honesty: DualFile has impl in src/types.rs AND src/split_impl.rs -> MUST refuse ambiguous-symbol!
        const dual = await sb.c80(["body", "impl DualFile", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(dual.status, 2, `bare 'impl DualFile' silently guessed one file instead of refusing ambiguous: ${dual.stdout}`);
        assert.strictEqual(dual.json.error.code, "ambiguous-symbol");
        assert.strictEqual(dual.json.error.details?.candidates?.length, 2);
      });

      await t.test("P1-F2 [HIGH]: file-scoped Rust impl targets in c80 refs (single & batch) must refuse cleanly, never emit false provenZero:true", async () => {
        const singleInherent = await sb.c80(["refs", "src/types.rs::impl LocalOk", "--root", sb.ws, "--json"]);
        assert.strictEqual(
          singleInherent.status,
          2,
          `refs on file-scoped 'impl LocalOk' must refuse exit 2, got ${singleInherent.status}: ${singleInherent.stdout}`,
        );
        assert.strictEqual(singleInherent.json.ok, false);

        const singleTrait = await sb.c80(["refs", "src/drop_impl.rs::Drop for SplitRun", "--root", sb.ws, "--json"]);
        assert.strictEqual(
          singleTrait.status,
          2,
          `refs on file-scoped 'Drop for SplitRun' must refuse exit 2, got ${singleTrait.status}: ${singleTrait.stdout}`,
        );
        assert.strictEqual(singleTrait.json.ok, false);

        const batch = await sb.c80(["refs", "src/types.rs::impl LocalOk", "src/types.rs::LocalOk", "--root", sb.ws, "--json"]);
        assert.strictEqual(batch.status, 0);
        assert.strictEqual(
          batch.json.result.results[0].ok,
          false,
          `batch refs item 'src/types.rs::impl LocalOk' must fail cleanly instead of claiming provenZero:true: ${JSON.stringify(batch.json.result.results[0])}`,
        );
      });

      await t.test("P1-F6 [MEDIUM]: Tier 4 must not conflate owned vs reference target types (&Dual vs Dual) or positive vs negative impls (!Send vs Send)", async () => {
        // Owned `Display for Dual` vs reference `Display for &Dual` / `Display for &'a Dual`
        const owned = await sb.c80(["body", "src/display_dual.rs::Display for Dual", "--root", sb.ws, "--json"]);
        assert.strictEqual(owned.status, 0, `'Display for Dual' wrongly collided with '&a Dual': ${owned.stdout}`);
        assert.ok(owned.json.result.body.includes("owned:"));

        const refPlain = await sb.c80(["body", "src/display_dual.rs::Display for &Dual", "--root", sb.ws, "--json"]);
        assert.strictEqual(refPlain.status, 0, `'Display for &Dual' wrongly collided with owned 'Dual': ${refPlain.stdout}`);
        assert.ok(refPlain.json.result.body.includes("ref:"));

        const refLifetime = await sb.c80(["body", "src/display_dual.rs::Display for &'a Dual", "--root", sb.ws, "--json"]);
        assert.strictEqual(refLifetime.status, 0, `'Display for &'a Dual' wrongly collided with owned 'Dual': ${refLifetime.stdout}`);
        assert.ok(refLifetime.json.result.body.includes("ref:"));

        // Negative impl: `Send for Foo` MUST NOT match `impl !Send for Foo`
        const negFile = path.join(sb.baseDir, "neg.rs");
        fs.writeFileSync(negFile, "pub struct Foo;\nimpl !Send for Foo {}\n", "utf8");
        const mockEx = {
          async documentSymbols() {
            return [
              {
                name: "Foo",
                kind: 23,
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 15 } },
                selectionRange: { start: { line: 0, character: 11 }, end: { line: 0, character: 14 } },
              },
              {
                name: "impl !Send for Foo",
                kind: 19,
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 21 } },
                selectionRange: { start: { line: 1, character: 0 }, end: { line: 1, character: 18 } },
              },
            ];
          },
        };
        const posQuery = await mod.resolveAnySymbolTarget(
          mockEx,
          negFile,
          { kind: "symbol", symbolSpec: "Send for Foo" },
          "lsp",
          "rust",
        );
        assert.strictEqual(
          posQuery.status,
          "not-found",
          `positive 'Send for Foo' must not match negative 'impl !Send for Foo', got ${JSON.stringify(posQuery)}`,
        );
      });

      await t.test("P1-F7 [MEDIUM]: bare Rust impl targets with -> in generic bounds or where clauses must not be rejected as invalid", async () => {
        const arrowBound = await sb.c80([
          "body",
          "impl<F: Fn(&str) -> usize, T: Clone> Pair<F, T>",
          "--lang",
          "rs",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(
          arrowBound.status,
          0,
          `bare impl with '->' in trait bound rejected: ${arrowBound.stdout}`,
        );
        assert.strictEqual(arrowBound.json.result.kind, "impl");

        const whereBound = await sb.c80([
          "body",
          "impl<T> Bounded<T> where T: Clone",
          "--lang",
          "rs",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(
          whereBound.status,
          0,
          `bare impl with 'where T: Clone' rejected: ${whereBound.stdout}`,
        );
        assert.strictEqual(whereBound.json.result.kind, "impl");
      });

      await t.test("P1-F9 [MEDIUM]: relatedImpls on top-level struct must not leak impls targeting a different module's same-named struct", async () => {
        const res = await sb.c80(["body", "src/leak.rs::LeakType", "--root", sb.ws, "--json"]);
        assert.strictEqual(res.status, 0, res.stdout);
        const related = res.json.result.relatedImpls || [];
        assert.deepStrictEqual(
          related.map((r) => r.name),
          ["impl LeakType"],
          `relatedImpls leaked unrelated module's impl: ${JSON.stringify(related)}`,
        );
      });

      await t.test("P1-F10 [MEDIUM]: bare multi-arm #[cfg] impl with differing generic bounds must merge into variants[] matching file-scoped body", async () => {
        const fileScoped = await sb.c80(["body", "src/cfg_bound.rs::impl CfgBound", "--root", sb.ws, "--json"]);
        assert.strictEqual(fileScoped.status, 0, fileScoped.stdout);
        assert.strictEqual(fileScoped.json.result.variants?.length, 2);

        const bare = await sb.c80(["body", "impl CfgBound", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(
          bare.status,
          0,
          `bare 'impl CfgBound' failed to merge #[cfg] variants (unlike file-scoped): ${bare.stdout}`,
        );
        assert.strictEqual(bare.json.result.variants?.length, 2);
      });

      await t.test("P1-F11 [MEDIUM] (Rust): bare same-file duplicate impl must advise '; re-run with <file>:<line>' rather than '<file>::<symbol>'", async () => {
        const res = await sb.c80(["body", "impl Multi", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(res.status, 2);
        assert.strictEqual(res.json.error.code, "ambiguous-symbol");
        assert.ok(
          res.json.error.message.includes("<file>:<line>"),
          `same-file bare duplicate impl gave misleading message instead of <file>:<line>: ${res.json.error.message}`,
        );
      });
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// Go Adversarial Test (P1-F3 Go leg)
// ===========================================================================

test(
  "P1-F3 [HIGH] (Go): c80 shape Options multi-package ambiguity must populate kind and [kind] tags",
  { skip: !HAS_GO },
  async () => {
    const sb = createSandbox("go", {
      "go.mod": "module example.com/advgo\n\ngo 1.21\n",
      "pkga/opts.go": "package pkga\n\ntype Options struct {\n\tMax int\n}\n",
      "pkgb/opts.go": "package pkgb\n\ntype Options interface {\n\tValidate() error\n}\n",
    });
    try {
      const res = await sb.c80(["shape", "Options", "--lang", "go", "--root", sb.ws, "--json"]);
      assert.strictEqual(res.status, 2, res.stdout);
      assert.strictEqual(res.json.error.code, "ambiguous-symbol");
      const cands = res.json.error.details?.candidates || [];
      assert.strictEqual(cands.length, 2);
      const kinds = new Set(cands.map((c) => c.kind));
      assert.ok(
        kinds.has("struct") && kinds.has("interface"),
        `Go shape candidates missing kind: ${JSON.stringify(cands)}`,
      );
      assert.ok(
        res.json.error.message.includes("[struct]") && res.json.error.message.includes("[interface]"),
        `Go shape message missing [kind] tags: ${res.json.error.message}`,
      );
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// TypeScript Adversarial Suite (P1-F3 TS, P1-F4, P1-F8, P1-F11 TS, P1-F12)
// ===========================================================================

test("TypeScript Phase 1 adversarial defects (P1-F3 TS, P1-F4, P1-F8, P1-F11 TS, P1-F12)", async (t) => {
  const bigLines = [
    "/**",
    " * doc line 2",
    " * doc line 3",
    " * doc line 4",
    " * doc line 5",
    " * doc line 6",
    " * doc line 7 ANCHOR_DOC_LINE",
    " * doc line 8",
    " * doc line 9",
    " * doc line 10",
    " * doc line 11",
    " */",
    "export function hugeWork(x: number): number {",
  ];
  for (let i = 1; i <= 250; i++) {
    const tag = i === 180 ? "ANCHOR_UTF8_日本語_180" : `step_${String(i).padStart(3, "0")}`;
    bigLines.push(`  x = (x + ${i}) ^ 0x1234; // ${tag} padding_bytes_for_realistic_size_check`);
  }
  bigLines.push("  return x;");
  bigLines.push("}");

  const files = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "CommonJS" }, include: ["src/**/*.ts"] }),
    "src/huge.ts": bigLines.join("\n") + "\n",
    "src/cfgA.ts": "export interface Config { a: number; }\n",
    "src/cfgB.ts": "export class Config { b = 2; }\n",
    "src/same.ts": "export interface WidgetSpec { id: number; }\nexport const WidgetSpec = { id: 1 };\n",
    "src/two_classes.ts": "export class Alpha {\n  run(): number { return 1; }\n}\nexport class Beta {\n  run(): number { return 2; }\n}\n",
  };
  for (let i = 1; i <= 150; i++) {
    files[`src/many/m${String(i).padStart(3, "0")}.ts`] = `export function collide150(): number { return ${i}; }\n`;
  }

  const sb = createSandbox("ts", files, { linkTs: true });
  try {
    await t.test("P1-F3 [HIGH] (TS): c80 shape Config ambiguity must populate kind and [kind] tags", async () => {
      const res = await sb.c80(["shape", "Config", "--lang", "ts", "--root", sb.ws, "--json"]);
      assert.strictEqual(res.status, 2, res.stdout);
      assert.strictEqual(res.json.error.code, "ambiguous-symbol");
      const cands = res.json.error.details?.candidates || [];
      assert.strictEqual(cands.length, 2);
      const kinds = new Set(cands.map((c) => c.kind));
      assert.ok(
        kinds.has("interface") && kinds.has("class"),
        `TS shape candidates missing kind: ${JSON.stringify(cands)}`,
      );
      assert.ok(
        res.json.error.message.includes("[interface]") && res.json.error.message.includes("[class]"),
        `TS shape message missing [kind] tags: ${res.json.error.message}`,
      );
    });

    await t.test("P1-F4 [HIGH]: P3c-F1 mixed batch with >8.8 KB truncated ok item + 150-way ambiguous must retain ambiguous item", async () => {
      // Case A: symbol target > 8.8 KB + 150-way ambiguous
      const symJson = await sb.c80(["body", "src/huge.ts::hugeWork", "collide150", "--root", sb.ws, "--json"]);
      assert.strictEqual(symJson.status, 0, symJson.stdout);
      assert.strictEqual(
        symJson.json.result.omittedCount ?? 0,
        0,
        `collide150 was dropped from truncated-ok mixed batch: results=${JSON.stringify(symJson.json.result.results.map((r) => r.target))}`,
      );
      assert.strictEqual(symJson.json.result.results.length, 2);
      assert.strictEqual(symJson.json.result.results[1].error?.details?.candidates?.length, 150);

      const symText = await sb.c80(["body", "src/huge.ts::hugeWork", "collide150", "--root", sb.ws]);
      assert.strictEqual(symText.status, 0);
      assert.ok(Buffer.byteLength(symText.stdout, "utf8") <= SHELL_SAFE_BYTES);
      assert.ok(symText.stdout.includes("collide150: ambiguous-symbol:"), "text output dropped collide150");

      // Case B: line-centered target > 8.8 KB + 150-way ambiguous
      const lineJson = await sb.c80(["body", "src/huge.ts:193", "collide150", "--root", sb.ws, "--json"]);
      assert.strictEqual(lineJson.status, 0, lineJson.stdout);
      assert.strictEqual(
        lineJson.json.result.omittedCount ?? 0,
        0,
        `collide150 was dropped from line-centered truncated-ok mixed batch: results=${JSON.stringify(lineJson.json.result.results.map((r) => r.target))}`,
      );
      assert.strictEqual(lineJson.json.result.results.length, 2);
    });

    await t.test("P1-F8 [MEDIUM]: centered applyBodyBudget must reserve footer bytes (<= budget*4) and center when anchorLine < cut.startLine", async () => {
      // 1. Rendered bytes under --budget 500 (maxBytes = 2000) must stay <= 2000 B in both normal and --raw modes.
      const normal = await sb.c80(["body", "src/huge.ts:193", "--budget", "500", "--root", sb.ws]);
      assert.strictEqual(normal.status, 0);
      const normalBytes = Buffer.byteLength(normal.stdout.trimEnd(), "utf8");
      assert.ok(
        normalBytes <= 2000,
        `centered --budget 500 rendered ${normalBytes} B > 2000 B (missing footer byte reserve)`,
      );

      const rawRes = await sb.c80(["body", "src/huge.ts:193", "--budget", "500", "--raw", "--root", sb.ws]);
      assert.strictEqual(rawRes.status, 0);
      const rawBytes = Buffer.byteLength(rawRes.stdout.trimEnd(), "utf8");
      assert.ok(
        rawBytes <= 2000,
        `centered --budget 500 --raw rendered ${rawBytes} B > 2000 B (missing footer byte reserve)`,
      );

      // 2. When :line is in leading context (L7 with --no-doc --context 10) and top-down budget drops
      //    leading context (cut.startLine = 13 > 7), centered slicing must activate and retain L7.
      const docRes = await sb.c80([
        "body",
        "src/huge.ts:7",
        "--no-doc",
        "--context",
        "10",
        "--budget",
        "60",
        "--root",
        sb.ws,
        "--json",
      ]);
      assert.strictEqual(docRes.status, 0, docRes.stdout);
      const r = docRes.json.result;
      assert.ok(
        r.startLine <= 7 && 7 <= r.endLine,
        `expected anchorLine L7 inside [${r.startLine}..${r.endLine}] when cut.startLine > anchorLine`,
      );
    });

    await t.test("P1-F11 [MEDIUM] (TS): bare same-file collision (WidgetSpec) must advise '; re-run with <file>:<line>'", async () => {
      const res = await sb.c80(["body", "WidgetSpec", "--root", sb.ws, "--json"]);
      assert.strictEqual(res.status, 2);
      assert.strictEqual(res.json.error.code, "ambiguous-symbol");
      assert.ok(
        res.json.error.message.includes("<file>:<line>"),
        `same-file bare WidgetSpec gave misleading <file>::<symbol> hint: ${res.json.error.message}`,
      );
    });

    await t.test("P1-F12 [MEDIUM]: file-scoped c80 body on distinct methods (Alpha.run vs Beta.run) must not emit false-positive '; re-run with <file>:<line>'", async () => {
      const res = await sb.c80(["body", "src/two_classes.ts::run", "--root", sb.ws, "--json"]);
      assert.strictEqual(res.status, 2);
      assert.strictEqual(res.json.error.code, "ambiguous-symbol");
      assert.ok(
        !res.json.error.message.includes("; re-run with <file>:<line>"),
        `distinct same-file methods Alpha.run vs Beta.run falsely triggered '<file>:<line>' collision hint: ${res.json.error.message}`,
      );
    });
  } finally {
    await sb.cleanup();
  }
});

// ===========================================================================
// Section 6C Concurrent Stale-Daemon Race (P1-F5)
// ===========================================================================

test("P1-F5 [HIGH]: concurrent ensureDaemon callers racing against a stale-version daemon must not kill the newly spawned current-version daemon", async () => {
  const files = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src/**/*.ts"] }),
  };
  for (let i = 0; i < 40; i++) {
    files[`src/f${i}.ts`] = `export function fn${i}(x: number): number { return x + ${i}; }\n`;
  }
  const sb = createSandbox("6c-race", files, { linkTs: true });
  let mockChild = null;
  try {
    const st0 = await sb.c80(["status", "--root", sb.ws, "--json"]);
    assert.strictEqual(st0.status, 0);
    const sock = st0.json.result.socketPath;

    // Deterministic interleaving:
    //  1. Both Caller A and Caller B connect to the stale 0.5.0 mock daemon for their initial probePing.
    //  2. Mock replies stale 0.5.0 to Caller A first; Caller A stops mock and spawns the real current-version c80d.
    //  3. As soon as the real c80d starts listening (actively serving Caller A's outline RPC), mock delivers
    //     Caller B's already-in-flight stale 0.5.0 ping reply.
    //  4. Without version-rechecking/serialization before stopDaemon, Caller B blindly sends `stop` to
    //     Caller A's brand-new current-version c80d, killing it mid-request!
    const mockScript = `
      const fs = require("node:fs");
      const net = require("node:net");
      const sock = process.env.MOCK_SOCK;
      let pingCount = 0;
      let releaseFirst = null;
      const heldOthers = [];
      function waitNewDaemonThenRelease() {
        const deadline = Date.now() + 5000;
        const poll = () => {
          if (Date.now() > deadline) {
            for (const fn of heldOthers) fn();
            setTimeout(() => process.exit(0), 50);
            return;
          }
          const c = net.connect({ path: sock });
          c.once("connect", () => {
            c.destroy();
            for (const fn of heldOthers) fn();
            setTimeout(() => process.exit(0), 50);
          });
          c.once("error", () => {
            c.destroy();
            setTimeout(poll, 10);
          });
        };
        setTimeout(poll, 15);
      }
      const srv = net.createServer((conn) => {
        let buf = "";
        conn.setEncoding("utf8");
        conn.on("data", (chunk) => {
          buf += chunk;
          while (buf.includes("\\n")) {
            const idx = buf.indexOf("\\n");
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (!line.trim()) continue;
            const req = JSON.parse(line);
            if (req.method === "ping") {
              pingCount += 1;
              const reply = JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: process.pid, uptimeMs: 1, version: "0.5.0" } }) + "\\n";
              if (pingCount === 1) {
                releaseFirst = () => { try { conn.write(reply); } catch {} };
              } else if (pingCount === 2) {
                heldOthers.push(() => { try { conn.write(reply); } catch {} });
                if (releaseFirst) {
                  const fn = releaseFirst;
                  releaseFirst = null;
                  fn();
                }
              } else {
                conn.write(reply);
              }
            } else if (req.method === "stop") {
              conn.write(JSON.stringify({ id: req.id, ok: true, result: { stopped: true } }) + "\\n", () => {
                conn.end();
                try { fs.unlinkSync(sock); } catch {}
                waitNewDaemonThenRelease();
              });
            }
          }
        });
      });
      srv.listen(sock, () => process.stdout.write("READY\\n"));
    `;

    await new Promise((resolve, reject) => {
      mockChild = spawn(process.execPath, ["-e", mockScript], {
        env: { ...process.env, MOCK_SOCK: sock },
        stdio: ["ignore", "pipe", "pipe"],
      });
      sb.mockPids.add(mockChild.pid);
      trackedPids.add(mockChild.pid);
      let out = "";
      mockChild.stdout.on("data", (d) => {
        out += d.toString("utf8");
        if (out.includes("READY")) resolve();
      });
      mockChild.on("error", reject);
    });

    const pA = sb.c80(["outline", "src/f0.ts", "--root", sb.ws, "--json"]);
    const pB = sb.c80(["outline", "src/f1.ts", "--root", sb.ws, "--json"]);
    const [resA, resB] = await Promise.all([pA, pB]);

    assert.strictEqual(
      resA.status,
      0,
      `Caller A failed (brand-new daemon killed mid-request by Caller B): ${resA.stdout}\n${resA.stderr}`,
    );
    assert.strictEqual(resA.json?.ok, true);
    assert.strictEqual(resB.status, 0, `Caller B failed: ${resB.stdout}\n${resB.stderr}`);
    assert.strictEqual(resB.json?.ok, true);
  } finally {
    if (mockChild && isPidAlive(mockChild.pid)) {
      try {
        process.kill(mockChild.pid, "SIGKILL");
      } catch {}
    }
    await sb.cleanup();
  }
});
