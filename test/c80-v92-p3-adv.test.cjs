"use strict";

// Adversarial failing proof tests for session-v92 Phase 3 Loop 1 (`c80` v0.7.0).
// Every test below proves a real defect empirically against the Phase 3 Loop 1
// implementation (`dist/c80.cjs`, `src/cli/*`, and `docs/c80-cli/README.md`).
//
// Findings covered:
//   P3-F1 [HIGH]   Section 5 (P2c-F2 regression): `pub use crate::submod;` (and
//                  directory module `pub use crate::dirmod;`) silently hijacks an
//                  unrelated nested item in `body`, `refs`, and `callers` — emitting
//                  FALSE `provenZero: true` despite active callers — whenever
//                  `submod.rs` / `dirmod/mod.rs` begins on line 1 with a same-name
//                  `pub use <other>::submod;` re-export followed by module items,
//                  because `defIsReexportOfEntryAtLine` in `rustReexports.ts:967-989`
//                  does not verify that `def.range` is bounded to the re-export
//                  statement rather than spanning the full file module.
//   P3-F2 [MEDIUM] Section 3A (P2c-F5 / outlineCore.ts): `c80 outline` leaks the
//                  previous sibling's `///` doc comment onto the next function (both
//                  attaching bogus docs to undocumented siblings and overwriting a
//                  documented sibling's own doc) whenever the preceding function
//                  closes a single-line or multi-line attribute on its declaration
//                  line (`#[cfg(unix)] pub fn ...` or `#[cfg(all(...))] pub fn ...`),
//                  in both `cfg_net! { ... }` wrapper macros and plain Rust files,
//                  whereas `c80 body` handles the same functions truthfully.
//   P3-F3 [MEDIUM] Section 1+3A (P2c-F3 / addressing.ts): `containerAliasesFor`
//                  unconditionally strips `(...)` (`.replace(/^\(+|\)+$/g, "")`),
//                  erasing Rust unit type `()` to `""` (falling back to
//                  `primary = "impl MyTrait for ()"` and dropping `()` from aliases)
//                  and corrupting Rust tuple target `(u8, u16)` into `u8, u16`.
//                  `c80 outline` emits `qualifiedName: "impl MyTrait for ()::tag"`,
//                  which fails round-trip across `body` (`not-found`), `refs` (`usage`),
//                  and `callers` (`usage`), and `()::tag` fails `not-found` everywhere.
//   P3-F4 [MEDIUM] Section 6D+4 (README.md:112 vs resolveCallableTarget):
//                  `docs/c80-cli/README.md:112` under `### c80 callers` explicitly
//                  claims same-file member-vs-member collisions refuse with
//                  kind-tagged `[field]` / `[method]` candidates AND
//                  `; re-run with <file>:<line>`, whereas `c80 callers`
//                  (`resolveCallableTarget` in `addressing.ts:4938-4942`) NEVER
//                  appends `; re-run with <file>:<line>` on same-file collisions
//                  (and is callables-only, never matching `[field]`).
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p3-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const CLI_README_PATH = path.join(REPO_ROOT, "docs", "c80-cli", "README.md");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

function hasBinary(name, customPath = PATH_WITH_BIN) {
  const dirs = String(customPath || "").split(path.delimiter).filter(Boolean);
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

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v92-p3-adv",
  [
    'export { outlineWithExtractor } from "../src/cli/outlineCore";',
    'export { containerAliasesFor } from "../src/cli/addressing";',
  ].join("\n"),
);

const activeSandboxes = new Set();
const trackedPids = new Set();
const tmpDirs = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canon(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function mkTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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

function initGitRepo(dir) {
  const res = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", timeout: 10000 });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function buildCliEnv(runtimeDir, envExtra = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
  };
  for (const key of ACTOR_ENV_VARS) {
    delete env[key];
  }
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: buildCliEnv(runtimeDir, envExtra),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\n${stdout}\n${stderr}`));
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
      resolve({ status, signal, stdout, stderr, json });
    });
  });
}

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 10000 });
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
}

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

function snapshotSandboxDaemons(sb) {
  if (fs.existsSync(sb.ws) && fs.existsSync(sb.runtimeDir)) {
    try {
      const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
        env: buildCliEnv(sb.runtimeDir),
        encoding: "utf8",
        timeout: 15000,
      });
      if (res.status === 0) {
        const parsed = JSON.parse((res.stdout || "").trim());
        if (parsed?.result && Number.isInteger(parsed.result.pid)) {
          sb.daemonPids.add(parsed.result.pid);
          trackedPids.add(parsed.result.pid);
        }
      }
    } catch {
      // ignore
    }
  }
  const psEntries = listPsEntries();
  for (const e of psEntries) {
    if (e.command.includes(sb.runtimeDir)) {
      if (e.command.includes("c80d")) sb.daemonPids.add(e.pid);
      else sb.childPids.add(e.pid);
      trackedPids.add(e.pid);
    }
  }
  const queue = [...sb.daemonPids];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const e of psEntries) {
      if (e.ppid === parent && !seen.has(e.pid)) {
        seen.add(e.pid);
        sb.childPids.add(e.pid);
        trackedPids.add(e.pid);
        queue.push(e.pid);
      }
    }
  }
}

async function waitPidsExit(pids, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = [...pids].filter((pid) => isPidAlive(pid));
    if (alive.length === 0) return [];
    await sleep(60);
  }
  return [...pids].filter((pid) => isPidAlive(pid));
}

function makeSandbox(prefix, files) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v92p3adv-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  initGitRepo(ws);
  if (files) writeFiles(ws, files);
  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    daemonPids: new Set(),
    childPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      return runC80(args, {
        cwd: callOpts.cwd || sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: callOpts.envExtra || {},
        timeoutMs: callOpts.timeoutMs || 120000,
      });
    },
  };
  activeSandboxes.add(sb);
  return sb;
}

async function stopAndCleanSandbox(sb) {
  if (!sb || sb.cleaned) return;
  sb.cleaned = true;
  let cleanupErr = null;
  try {
    snapshotSandboxDaemons(sb);
    if (fs.existsSync(sb.ws)) {
      try {
        await runC80(["stop", "--root", sb.ws, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 20000,
        });
      } catch {
        // ignore
      }
    }
    const allTracked = new Set([...sb.daemonPids, ...sb.childPids]);
    let survivors = await waitPidsExit(allTracked, 5000);
    for (const e of listPsEntries()) {
      if (e.command.includes(sb.runtimeDir) && isPidAlive(e.pid)) {
        survivors.push(e.pid);
      }
    }
    survivors = [...new Set(survivors)].filter((pid) => pid !== process.pid && isPidAlive(pid));
    if (survivors.length > 0) {
      for (const pid of survivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      cleanupErr = new Error(`orphan processes survived c80 stop: ${survivors.join(", ")}`);
    }
  } finally {
    activeSandboxes.delete(sb);
    try {
      fs.rmSync(sb.baseDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  if (cleanupErr) throw cleanupErr;
}

test.after(async () => {
  cleanupBundle();
  for (const sb of [...activeSandboxes]) {
    try {
      await stopAndCleanSandbox(sb);
    } catch {
      // ignore
    }
  }
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  for (const pid of [...trackedPids]) {
    if (pid !== process.pid && isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
});

// ---------------------------------------------------------------------------
// White-box / unit proofs (P3-F2, P3-F3)
// ---------------------------------------------------------------------------

test("P3-F2 [MEDIUM] (unit, Section 3A): outline must not leak previous sibling's /// doc comment onto the next function across #[cfg(...)] pub fn lines", async () => {
  const dir = mkTmp("c80-p3f2-unit-");
  const rsFile = path.join(dir, "src", "sib_wrap.rs");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p3f2"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/sib_wrap.rs": [
      "cfg_net! {",
      "    /// Doc for f1 ONLY.",
      "    #[cfg(unix)] pub fn f1() -> i32 { 1 }",
      "    pub fn f2_no_doc() -> i32 { 2 }",
      "    /// Doc for f3 ONLY.",
      "    #[cfg(all(",
      "        unix,",
      '        not(target_os = "wasi")',
      "    ))] pub fn f3() -> i32 { 3 }",
      "    /// Real doc for f4.",
      "    pub fn f4() -> i32 { 4 }",
      "}",
      "",
    ].join("\n"),
  });

  const emptyEx = {
    async documentSymbols() {
      return [];
    },
  };
  const out = await mod.outlineWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    exportedOnly: true,
    depth: 3,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");

  const f1 = out.result.symbols.find((s) => s.name === "f1");
  const f2 = out.result.symbols.find((s) => s.name === "f2_no_doc");
  const f3 = out.result.symbols.find((s) => s.name === "f3");
  const f4 = out.result.symbols.find((s) => s.name === "f4");
  assert.ok(f1 && f2 && f3 && f4, `expected f1..f4 in outline: ${JSON.stringify(out.result.symbols)}`);

  assert.strictEqual(f1.doc, "Doc for f1 ONLY.");
  assert.strictEqual(
    f2.doc,
    undefined,
    `undocumented f2_no_doc must not steal f1's doc across #[cfg(unix)] pub fn; got ${JSON.stringify(f2.doc)}`,
  );
  assert.strictEqual(f3.doc, "Doc for f3 ONLY.");
  assert.strictEqual(
    f4.doc,
    "Real doc for f4.",
    `documented f4 must keep its own doc instead of inheriting f3's doc; got ${JSON.stringify(f4.doc)}`,
  );
});

test("P3-F3 [MEDIUM] (unit, Section 1+3A): containerAliasesFor must preserve Rust unit '()' and tuple '(u8, u16)' impl targets instead of stripping parens", () => {
  const unit = mod.containerAliasesFor("impl MyTrait for ()");
  assert.strictEqual(
    unit.primary,
    "()",
    `impl MyTrait for () primary must be '()', not fallback '${unit.primary}': ${JSON.stringify(unit)}`,
  );
  assert.ok(
    unit.aliases.includes("()"),
    `impl MyTrait for () aliases must include '()': ${JSON.stringify(unit)}`,
  );
  assert.ok(
    unit.aliases.includes("MyTrait"),
    `impl MyTrait for () aliases must include 'MyTrait': ${JSON.stringify(unit)}`,
  );

  const tuple = mod.containerAliasesFor("impl MyTrait for (u8, u16)");
  assert.strictEqual(
    tuple.primary,
    "(u8, u16)",
    `impl MyTrait for (u8, u16) primary must keep tuple parens '(u8, u16)', got '${tuple.primary}': ${JSON.stringify(tuple)}`,
  );
  assert.ok(
    tuple.aliases.includes("(u8, u16)"),
    `impl MyTrait for (u8, u16) aliases must include '(u8, u16)': ${JSON.stringify(tuple)}`,
  );
});

// ---------------------------------------------------------------------------
// Live rust-analyzer proofs (P3-F1, P3-F2, P3-F3, P3-F4)
// ---------------------------------------------------------------------------

test("Live Rust Phase 3 Loop 1 adversarial proofs (P3-F1, P3-F2, P3-F3, P3-F4)", { skip: !HAS_RUST }, async (t) => {
  const sb = makeSandbox("live", {
    "Cargo.toml": [
      "[package]",
      'name = "p3adv"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
    ].join("\n"),
    "src/lib.rs": [
      "#[macro_export]",
      "macro_rules! cfg_net { ($($item:item)*) => { $($item)* }; }",
      "pub mod inner;",
      "pub mod submod;",
      "pub mod dirmod;",
      "pub mod barrel;",
      "pub mod callers;",
      "pub mod sib_plain;",
      "pub mod unit_impl;",
      "pub mod call_ambig;",
      "",
    ].join("\n"),
    "src/inner.rs": [
      "pub mod submod {",
      "    pub fn real_fn() -> u64 { 999 }",
      "}",
      "pub mod dirmod {",
      "    pub fn real_fn() -> u64 { 888 }",
      "}",
      "",
    ].join("\n"),
    "src/submod.rs": [
      "pub use crate::inner::submod;",
      "pub fn real_fn() -> u64 { 1 }",
      "",
    ].join("\n"),
    "src/dirmod/mod.rs": [
      "pub use crate::inner::dirmod;",
      "pub fn real_fn() -> u64 { 2 }",
      "",
    ].join("\n"),
    "src/barrel.rs": [
      "pub use crate::submod;",
      "pub use crate::dirmod;",
      "",
    ].join("\n"),
    "src/callers.rs": [
      "use crate::barrel::{dirmod, submod};",
      "pub fn exercise() -> u64 {",
      "    submod::real_fn() + dirmod::real_fn()",
      "}",
      "",
    ].join("\n"),
    "src/sib_plain.rs": [
      "/// Doc for p1 ONLY.",
      "#[cfg(unix)] pub fn p1() -> i32 { 1 }",
      "pub fn p2_no_doc() -> i32 { 2 }",
      "/// Doc for p3 ONLY.",
      "#[cfg(all(",
      "    unix,",
      '    not(target_os = "wasi")',
      "))] pub fn p3() -> i32 { 3 }",
      "/// Real doc for p4.",
      "pub fn p4() -> i32 { 4 }",
      "",
    ].join("\n"),
    "src/unit_impl.rs": [
      "pub trait MyTrait {",
      "    fn tag(&self) -> usize;",
      "}",
      "impl MyTrait for () {",
      "    fn tag(&self) -> usize { 0 }",
      "}",
      "impl MyTrait for (u8, u16) {",
      "    fn tag(&self) -> usize { 2 }",
      "}",
      "",
    ].join("\n"),
    "src/call_ambig.rs": [
      "pub trait T1 { fn dup(&self) -> u64; }",
      "pub trait T2 { fn dup(&self) -> u64; }",
      "pub struct A;",
      "impl T1 for A { fn dup(&self) -> u64 { 1 } }",
      "impl T2 for A { fn dup(&self) -> u64 { 2 } }",
      "",
    ].join("\n"),
  });

  try {
    await t.test("P3-F1 [HIGH] (Section 5 / P2c-F2 regression): pub use crate::submod and crate::dirmod must resolve module items instead of hijacking line-1 same-name pub use with false provenZero: true", async () => {
      const submodFile = canon(path.join(sb.ws, "src/submod.rs"));
      const dirmodFile = canon(path.join(sb.ws, "src/dirmod/mod.rs"));

      // File module `submod.rs`
      const bodyRes = await sb.c80(["body", "src/barrel.rs::submod::real_fn", "--json"]);
      assert.strictEqual(bodyRes.status, 0, bodyRes.stdout);
      assert.strictEqual(
        bodyRes.json?.result?.file,
        submodFile,
        `c80 body barrel.rs::submod::real_fn must resolve src/submod.rs, not hijack src/inner.rs: ${bodyRes.stdout}`,
      );
      assert.match(bodyRes.json?.result?.body || "", /\{\s*1\s*\}/);

      const refsRes = await sb.c80(["refs", "src/barrel.rs::submod::real_fn", "--json"]);
      assert.strictEqual(refsRes.status, 0, refsRes.stdout);
      assert.strictEqual(
        refsRes.json?.result?.file,
        submodFile,
        `c80 refs barrel.rs::submod::real_fn hijacked ${refsRes.json?.result?.file} (provenZero=${refsRes.json?.result?.provenZero}): ${refsRes.stdout}`,
      );
      assert.strictEqual(refsRes.json?.result?.provenZero, false);
      assert.ok(
        (refsRes.json?.result?.totalWorkspaceRefs ?? 0) >= 1,
        `submod::real_fn is called in src/callers.rs; got ${refsRes.stdout}`,
      );

      const callersRes = await sb.c80(["callers", "src/barrel.rs::submod::real_fn", "--json"]);
      assert.strictEqual(callersRes.status, 0, callersRes.stdout);
      assert.strictEqual(
        callersRes.json?.result?.file,
        submodFile,
        `c80 callers barrel.rs::submod::real_fn hijacked ${callersRes.json?.result?.file} (provenZero=${callersRes.json?.result?.provenZero}): ${callersRes.stdout}`,
      );
      assert.strictEqual(callersRes.json?.result?.provenZero, false);
      assert.ok((callersRes.json?.result?.blastCount ?? 0) >= 1);

      // Directory module `dirmod/mod.rs`
      const dirRefs = await sb.c80(["refs", "src/barrel.rs::dirmod::real_fn", "--json"]);
      assert.strictEqual(dirRefs.status, 0, dirRefs.stdout);
      assert.strictEqual(
        dirRefs.json?.result?.file,
        dirmodFile,
        `c80 refs barrel.rs::dirmod::real_fn hijacked ${dirRefs.json?.result?.file} (provenZero=${dirRefs.json?.result?.provenZero}): ${dirRefs.stdout}`,
      );
      assert.strictEqual(dirRefs.json?.result?.provenZero, false);
      assert.ok((dirRefs.json?.result?.totalWorkspaceRefs ?? 0) >= 1);
    });

    await t.test("P3-F2 [MEDIUM] (Section 3A / outlineCore.ts): plain Rust outline must not leak previous sibling's doc across #[cfg(...)] pub fn lines", async () => {
      const outlineRes = await sb.c80(["outline", "src/sib_plain.rs", "--json"]);
      assert.strictEqual(outlineRes.status, 0, outlineRes.stdout);
      const syms = outlineRes.json?.result?.symbols || [];
      const p2 = syms.find((s) => s.name === "p2_no_doc");
      const p4 = syms.find((s) => s.name === "p4");
      assert.ok(p2 && p4, `expected p2_no_doc and p4 in outline: ${outlineRes.stdout}`);
      assert.strictEqual(
        p2.doc,
        undefined,
        `undocumented p2_no_doc must not steal p1's doc: ${JSON.stringify(p2)}`,
      );
      assert.strictEqual(
        p4.doc,
        "Real doc for p4.",
        `p4 must keep its own doc instead of inheriting p3's doc: ${JSON.stringify(p4)}`,
      );
    });

    await t.test("P3-F3 [MEDIUM] (Section 1+3A / P2c-F3): outline qualifiedName for impl MyTrait for () must round-trip cleanly into body, refs, and callers", async () => {
      const outlineRes = await sb.c80(["outline", "src/unit_impl.rs", "--json"]);
      assert.strictEqual(outlineRes.status, 0, outlineRes.stdout);
      const syms = outlineRes.json?.result?.symbols || [];
      const unitImpl = syms.find((s) => s.kind === "impl" && s.name === "impl MyTrait for ()");
      assert.ok(unitImpl, `expected impl MyTrait for () in outline: ${outlineRes.stdout}`);
      const qname = unitImpl.children?.[0]?.qualifiedName;
      assert.strictEqual(
        qname,
        "()::tag",
        `outline child qualifiedName for impl MyTrait for () must be '()::tag', got ${JSON.stringify(qname)}`,
      );

      for (const verb of ["body", "refs", "callers"]) {
        const res = await sb.c80([verb, `src/unit_impl.rs::${qname}`, "--json"]);
        assert.strictEqual(
          res.status,
          0,
          `c80 ${verb} src/unit_impl.rs::${qname} must round-trip cleanly: ${res.stdout}`,
        );
      }
    });

    await t.test("P3-F4a [MEDIUM] (Section 6D+4): c80 callers same-file collision must emit '; re-run with <file>:<line>' matching README.md & body/refs", async () => {
      const res = await sb.c80(["callers", "src/call_ambig.rs::A::dup"]);
      assert.strictEqual(res.status, 2);
      const rendered = `${res.stdout}\n${res.stderr}`;
      assert.match(
        rendered,
        /; re-run with <file>:<line>/,
        `c80 callers same-file collision must include '; re-run with <file>:<line>' matching README.md & body/refs; got:\n${rendered}`,
      );
    });

    await t.test("P3-F4b [MEDIUM] (Section 6D): README.md c80 callers section must not falsely claim kind-tagged '[field]' candidates on callables-only c80 callers", () => {
      const readme = fs.readFileSync(CLI_README_PATH, "utf8");
      const callersSecMatch = readme.match(/###\s+`c80 callers`[\s\S]*?(?=\n###\s|$)/);
      assert.ok(callersSecMatch, "README.md must have a ### `c80 callers` section");
      assert.strictEqual(
        /\[field\]/.test(callersSecMatch[0]),
        false,
        "README.md `### c80 callers` section falsely claims kind-tagged `[field]` candidates on callables-only `c80 callers`",
      );
    });
  } finally {
    await stopAndCleanSandbox(sb);
  }
});
