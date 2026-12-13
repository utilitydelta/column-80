"use strict";

// Adversarial failing proof tests for session-v92 Phase 2 Loop 2 (`c80` v0.7.0).
// Every test below proves a real defect empirically against the current Phase 2
// Loop 2 implementation (`dist/c80.cjs` and `src/cli/*`).
//
// Findings covered:
//   P2b-F1 [HIGH]   Section 5:  `resolveRustPublicReexportHop` falls through to
//                               unqualified `bySym` when `byInline` hits genuine
//                               ambiguity or `not-found`, silently resolving a
//                               DIFFERENT module's/top-level symbol (with false
//                               `provenZero: true`!) instead of honoring `a::Widget`
//   P2b-F2 [HIGH]   Section 5:  2-hop barrel chains (`barrel -> mid -> disambig::a::Widget`),
//                               `super::`/`self::` relative re-exports into inline mods,
//                               and same-name inline `mod` (`src/foo.rs` -> `pub mod foo`)
//                               all fail with false `ambiguous-symbol` on associated
//                               members in `refs`/`callers`/`body`; plus Step B
//                               `resolveRustSiblingModuleFiles` returns `[]` for
//                               `lib.rs`, `super::a`, and nested inline mods
//   P2b-F3 [HIGH]   Section 3A: `stripTypeParams` treats `->` in `Fn(u8) -> u8`
//                               generic bounds as closing `>`, corrupting
//                               `containerAliasesFor` (`"u8> FnGeneric"`) and breaking
//                               `outline`, `body`, and `callers` on wrapped methods
//   P2b-F4 [MEDIUM] Section 3A: wrapper-macro items with a same-line leading attribute
//                               (`#[cfg(unix)] pub fn ...`) silently drop their
//                               attached `///` doc comment in `c80 outline`
//   P2b-F5 [MEDIUM] Section 3A: `static ref mut NAME` inside wrapper/static macros
//                               synthesizes a bogus constant named `"mut"` and hides `NAME`
//   P2b-F6 [MEDIUM] Section 5:  batch `c80 refs --budget` (`applyBatchRefsBudget`)
//                               leaves stale `"1 of 8"` / `"6"` inactive candidate counts
//                               in `unverifiedReason` after Pass 2 drops candidates to 0,
//                               and omits the `+ 1` CLI trailing-newline byte (overflowing
//                               `budget * 4` by 1 byte on exact-fit batches)
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p2b-adv.test.cjs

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
  "c80-v92-p2b-adv",
  [
    'export { scanRustWrapperMacros } from "../src/cli/rustMacros";',
    'export { inlineQualifiedSpecForFile, resolveRustSiblingModuleFiles } from "../src/cli/rustReexports";',
    'export { outlineWithExtractor } from "../src/cli/outlineCore";',
    'export { applyBatchRefsBudget, formatRefsResultText } from "../src/cli/refsCore";',
    'export { resolveAnySymbolTarget, resolveCallableTarget, containerAliasesFor } from "../src/cli/addressing";',
    'export { splitNormalizedLines } from "../src/cli/verbatimWindows";',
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
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v92p2badv-${prefix}-`));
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
// White-box / unit proof tests (P2b-F2, P2b-F3, P2b-F4, P2b-F5, P2b-F6)
// ---------------------------------------------------------------------------

test("P2b-F2 [HIGH] (unit, Section 5): inlineQualifiedSpecForFile & resolveRustSiblingModuleFiles must handle super::/self::, same-name inline mods, lib.rs inline mods, and nested inline mods", () => {
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/shard/mod.rs", ["super", "a", "SubWidget"], "SubWidget::f"),
    "a::SubWidget::f",
    "super::a::SubWidget targeting shard/mod.rs must yield inline prefix a::SubWidget::f",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/shard/mod.rs", ["self", "a", "SubWidget"], "SubWidget::f"),
    "a::SubWidget::f",
    "self::a::SubWidget targeting shard/mod.rs must yield inline prefix a::SubWidget::f",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile("/repo/src/foo.rs", ["crate", "foo", "foo", "FooWidget"], "FooWidget::f"),
    "foo::FooWidget::f",
    "crate::foo::foo::FooWidget targeting src/foo.rs (with inline `mod foo`) must yield foo::FooWidget::f",
  );

  const dir = mkTmp("c80-p2bf2-sib-");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2bf2sib"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub mod a { pub fn run() {} }\npub mod sub;\npub mod shard;\n",
    "src/sub.rs": "pub use crate::a::run;\n",
    "src/shard/mod.rs": "pub mod disambig;\npub mod child;\npub mod a { pub fn sx() {} }\n",
    "src/shard/child.rs": "pub use super::a::sx;\n",
    "src/shard/disambig.rs": "pub mod a { pub mod inner { pub fn deep() {} } }\n",
  });

  const libCands = mod.resolveRustSiblingModuleFiles(path.join(dir, "src", "sub.rs"), ["crate", "a", "run"]);
  assert.ok(
    libCands.includes(canon(path.join(dir, "src", "lib.rs"))),
    `resolveRustSiblingModuleFiles for crate::a::run must include src/lib.rs; got ${JSON.stringify(libCands)}`,
  );

  const superCands = mod.resolveRustSiblingModuleFiles(path.join(dir, "src", "shard", "child.rs"), ["super", "a", "sx"]);
  assert.ok(
    superCands.includes(canon(path.join(dir, "src", "shard", "mod.rs"))),
    `resolveRustSiblingModuleFiles for super::a::sx must include src/shard/mod.rs; got ${JSON.stringify(superCands)}`,
  );

  const nestedCands = mod.resolveRustSiblingModuleFiles(path.join(dir, "src", "shard", "mod.rs"), [
    "disambig",
    "a",
    "inner",
    "deep",
  ]);
  assert.ok(
    nestedCands.includes(canon(path.join(dir, "src", "shard", "disambig.rs"))),
    `resolveRustSiblingModuleFiles for nested disambig::a::inner::deep must include disambig.rs; got ${JSON.stringify(nestedCands)}`,
  );
});

test("P2b-F3 [HIGH] (unit, Section 3A): stripTypeParams & containerAliasesFor must not treat -> in Fn(...) -> Ret bounds as closing >", async () => {
  const aliases = mod.containerAliasesFor("impl<F: Fn(u8) -> u8> FnGeneric<F>");
  assert.strictEqual(
    aliases.primary,
    "FnGeneric",
    `containerAliasesFor must ignore '->' inside <...> bounds; got ${JSON.stringify(aliases)}`,
  );
  const traitAliases = mod.containerAliasesFor("impl<F: Fn() -> Result<u8, ()>> Trait for Generic<F>");
  assert.ok(
    traitAliases.aliases.includes("Trait"),
    `containerAliasesFor trait alias must be 'Trait' without '>' corruption; got ${JSON.stringify(traitAliases)}`,
  );

  const dir = mkTmp("c80-p2bf3-");
  const rsFile = path.join(dir, "src", "fn_bound.rs");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2bf3"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/fn_bound.rs": [
      "pub struct FnGeneric<F>(pub F);",
      "impl<F: Fn(u8) -> u8> FnGeneric<F> {",
      "    cfg_not_wasip1! {",
      "        pub fn run_fn(&self, x: u8) -> u8 { (self.0)(x) }",
      "    }",
      "}",
      "",
    ].join("\n"),
  });
  const emptyEx = { async documentSymbols() { return []; } };

  const out = await mod.outlineWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    exportedOnly: true,
    depth: 3,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");
  const implNode = out.result.symbols.find((s) => s.kind === "impl");
  const runFn = (implNode?.children || []).find((c) => c.name === "run_fn");
  assert.ok(runFn);
  assert.strictEqual(runFn.qualifiedName, "FnGeneric::run_fn");

  const bodyRes = await mod.resolveAnySymbolTarget(
    emptyEx,
    rsFile,
    { kind: "symbol", symbolSpec: "FnGeneric::run_fn" },
    "lsp",
    "rust",
  );
  assert.strictEqual(bodyRes.status, "ok", `FnGeneric::run_fn must resolve in body; got ${JSON.stringify(bodyRes)}`);

  const callRes = await mod.resolveCallableTarget(
    emptyEx,
    rsFile,
    { kind: "symbol", symbolSpec: "FnGeneric::run_fn" },
    "lsp",
    "rust",
  );
  assert.strictEqual(callRes.status, "ok", `FnGeneric::run_fn must resolve in callers; got ${JSON.stringify(callRes)}`);
});

test("P2b-F4 [MEDIUM] (unit, Section 3A): wrapper-macro items with same-line leading attribute must preserve attached /// doc comments in outline", async () => {
  const dir = mkTmp("c80-p2bf4-");
  const rsFile = path.join(dir, "src", "attr_doc.rs");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2bf4"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/attr_doc.rs": [
      "cfg_net! {",
      "    /// Doc comment above same-line attribute.",
      "    #[cfg(unix)] pub fn attr_same_line() -> i32 { 1 }",
      "}",
      "",
    ].join("\n"),
  });
  const emptyEx = { async documentSymbols() { return []; } };
  const out = await mod.outlineWithExtractor(emptyEx, {
    file: rsFile,
    languageId: "rust",
    exportedOnly: true,
    depth: 3,
    budget: 0,
  });
  assert.strictEqual(out.status, "ok");
  const sym = out.result.symbols.find((s) => s.name === "attr_same_line");
  assert.ok(sym, "attr_same_line must survive --exported");
  assert.strictEqual(
    sym.doc,
    "Doc comment above same-line attribute.",
    `same-line #[cfg(unix)] attribute must not suppress attached doc summary; got ${JSON.stringify(sym.doc)}`,
  );
});

test("P2b-F5 [MEDIUM] (unit, Section 3A): static ref mut NAME inside wrapper/static macros must not emit bogus constant named 'mut'", () => {
  const src = [
    "lazy_static! {",
    "    pub static ref FOO: usize = 1;",
    "    pub static ref mut BAR: usize = 2;",
    "}",
    "",
  ].join("\n");
  const items = mod.scanRustWrapperMacros(mod.splitNormalizedLines(src));
  assert.strictEqual(
    items.some((i) => i.name === "mut"),
    false,
    `scanRustWrapperMacros must never emit bogus symbol named 'mut': ${JSON.stringify(items.map((i) => i.name))}`,
  );
  assert.ok(
    items.some((i) => i.name === "BAR"),
    `expected BAR in scanned items, got ${JSON.stringify(items.map((i) => i.name))}`,
  );
});

test("P2b-F6 [MEDIUM] (unit, Section 5): applyBatchRefsBudget must account for trailing newline byte and update unverifiedReason when Pass 2 drops inactiveCfgCandidates", () => {
  const fakeWs = "/tmp/p2bf6-ws";
  // 1. Exact boundary check: formatted text === budget * 4 -> CLI + "\n" must stay <= budget * 4.
  const exactItem = {
    target: "t1",
    ok: true,
    result: {
      symbol: "f",
      kind: "function",
      file: `${fakeWs}/src/a.rs`,
      languageId: "rust",
      line: 1,
      refs: [{ file: `${fakeWs}/src/b.rs`, line: 2, isTest: false }],
      windows: [{ file: `${fakeWs}/src/b.rs`, startLine: 2, endLine: 2, text: "x".repeat(300) }],
      totalWorkspaceRefs: 1,
      shownRefs: 1,
      truncated: false,
      externalCount: 0,
      provenZero: false,
    },
  };
  const len0 = Buffer.byteLength(mod.formatRefsResultText(exactItem.result, fakeWs), "utf8");
  exactItem.result.windows[0].text += "y".repeat((4 - (len0 % 4)) % 4);
  const exactLen = Buffer.byteLength(mod.formatRefsResultText(exactItem.result, fakeWs), "utf8");
  const exactBudget = exactLen / 4;
  const exactOut = mod.applyBatchRefsBudget({ items: [exactItem], budget: exactBudget, workspaceRoot: fakeWs });
  const cliStdoutBytes = Buffer.byteLength(mod.formatRefsResultText(exactOut.items[0].result, fakeWs) + "\n", "utf8");
  assert.ok(
    cliStdoutBytes <= exactBudget * 4,
    `batch refs CLI stdout (${cliStdoutBytes} B) must stay <= budget * 4 (${exactBudget * 4} B)`,
  );

  // 2. Pass 2 inactive candidate trim must update unverifiedReason to reflect 0 shown (truncated).
  const makeInactiveItem = (sym) => ({
    target: `b::${sym}`,
    ok: true,
    result: {
      symbol: sym,
      kind: "function",
      file: `${fakeWs}/src/deep.rs`,
      languageId: "rust",
      line: 1,
      definitionWindow: {
        file: `${fakeWs}/src/deep.rs`,
        startLine: 1,
        endLine: 1,
        text: `pub fn ${sym}() -> u64 { 42 }`,
      },
      refs: [{ file: `${fakeWs}/src/callers.rs`, line: 5, isTest: false }],
      windows: [{ file: `${fakeWs}/src/callers.rs`, startLine: 4, endLine: 6, text: `fn a() { ${sym}(); }` }],
      totalWorkspaceRefs: 1,
      shownRefs: 1,
      truncated: false,
      externalCount: 0,
      inactiveCfgCandidates: Array.from({ length: 6 }, (_, i) => ({
        file: `${fakeWs}/src/callers.rs`,
        line: 20 + i,
        featureExpr: 'feature = "disabled_feat"',
        snippet: `pub fn inactive_${i}() { ${sym}(); }`,
        isTest: false,
        window: {
          file: `${fakeWs}/src/callers.rs`,
          startLine: 19 + i,
          endLine: 21 + i,
          text: `#[cfg(feature = "disabled_feat")]\npub fn inactive_${i}() { ${sym}(); }`,
        },
      })),
      provenZero: false,
      unverifiedReason: '1 active ref(s), plus 6 inactive #[cfg(feature)] candidate(s): feature = "disabled_feat"',
      reexportedFrom: { file: `${fakeWs}/src/very_long_barrel_name_for_reexport.rs`, line: 1 },
    },
  });

  const trimmed = mod.applyBatchRefsBudget({
    items: [makeInactiveItem("alpha"), makeInactiveItem("beta")],
    budget: 200,
    workspaceRoot: fakeWs,
  });
  for (const it of trimmed.items) {
    assert.strictEqual(it.result.provenZero, false);
    const shownInactive = it.result.inactiveCfgCandidates?.length ?? 0;
    if (shownInactive === 0) {
      assert.match(
        it.result.unverifiedReason || "",
        /0 of 6 inactive #\[cfg\(feature\)\] candidate\(s\) \(truncated\)/,
        `unverifiedReason must not claim 6 candidates are shown when 0 survive Pass 2; got ${JSON.stringify(it.result.unverifiedReason)}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// Live rust-analyzer proof tests (P2b-F1, P2b-F2, P2b-F3, P2b-F6)
// ---------------------------------------------------------------------------

test("Live Rust Phase 2 Loop 2 adversarial proofs (P2b-F1, P2b-F2, P2b-F3, P2b-F6)", { skip: !HAS_RUST }, async (t) => {
  const callersMany = [
    "use crate::very_long_module_directory_name::barrel_reexports_for_budget_test::hot_target;",
    "use crate::barrel_twohop::Widget as TwoHopWidget;",
    "use crate::shard::child::SubWidget;",
    "use crate::same_name_barrel::FooWidget;",
    "",
  ];
  for (let i = 0; i < 15; i++) {
    callersMany.push(`pub fn active_caller_${i}() -> u64 { hot_target() + ${i} }`);
  }
  for (let i = 0; i < 8; i++) {
    callersMany.push('#[cfg(feature = "disabled_feat")]');
    callersMany.push(`pub fn inactive_caller_${i}() -> u64 { hot_target() + ${i} }`);
  }
  callersMany.push(
    "pub fn use_widgets(w: &TwoHopWidget, sw: &SubWidget, fw: &FooWidget) -> u64 { w.f() + w.x + sw.f() + sw.x + fw.f() }",
  );

  const sb = makeSandbox("live", {
    "Cargo.toml": [
      "[package]",
      'name = "p2badv"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
      "[features]",
      "default = []",
      "disabled_feat = []",
      "",
    ].join("\n"),
    "src/lib.rs": [
      "#[macro_export]",
      "macro_rules! cfg_not_wasip1 { ($($item:item)*) => { $($item)* }; }",
      "pub mod shard;",
      "pub mod mid_twohop;",
      "pub mod barrel_twohop;",
      "pub mod foo;",
      "pub mod same_name_barrel;",
      "pub mod clash_mod;",
      "pub mod clash_barrel;",
      "pub mod fn_generic;",
      "pub mod very_long_module_directory_name;",
      "pub mod callers_many;",
      "",
    ].join("\n"),
    "src/shard/mod.rs": [
      "pub mod disambig;",
      "pub mod child;",
      "pub mod a {",
      "    pub struct SubWidget { pub x: u64 }",
      "    impl SubWidget { pub fn f(&self) -> u64 { self.x } }",
      "}",
      "pub mod b {",
      "    pub struct SubWidget { pub x: u64 }",
      "    impl SubWidget { pub fn f(&self) -> u64 { self.x } }",
      "}",
      "pub use disambig::a::Widget;",
      "pub use self::a::SubWidget as SelfAliasedWidget;",
      "",
    ].join("\n"),
    "src/shard/child.rs": "pub use super::a::SubWidget;\n",
    "src/shard/disambig.rs": [
      "pub mod a {",
      "    pub struct Widget { pub x: u64 }",
      "    impl Widget { pub fn f(&self) -> u64 { self.x } }",
      "}",
      "pub mod b {",
      "    pub struct Widget { pub x: u64 }",
      "    impl Widget {",
      "        pub fn f(&self) -> u64 { self.x }",
      "        pub fn only_in_b(&self) -> u64 { 99 }",
      "    }",
      "}",
      "",
    ].join("\n"),
    "src/mid_twohop.rs": "pub use crate::shard::disambig::a::Widget;\n",
    "src/barrel_twohop.rs": "pub use crate::mid_twohop::Widget;\n",
    "src/foo.rs": [
      "pub mod foo {",
      "    pub struct FooWidget;",
      "    impl FooWidget { pub fn f(&self) -> u64 { 1 } }",
      "}",
      "pub mod other {",
      "    pub struct FooWidget;",
      "    impl FooWidget { pub fn f(&self) -> u64 { 2 } }",
      "}",
      "",
    ].join("\n"),
    "src/same_name_barrel.rs": "pub use crate::foo::foo::FooWidget;\n",
    "src/clash_mod.rs": [
      "pub struct Widget { pub x: u64 }",
      "impl Widget {",
      "    pub fn clash(&self) -> u64 { self.x }",
      "    pub fn only_top(&self) -> u64 { 77 }",
      "}",
      "pub mod a {",
      "    pub struct Widget { pub clash: u64 }",
      "    impl Widget { pub fn clash(&self) -> u64 { self.clash } }",
      "}",
      "",
    ].join("\n"),
    "src/clash_barrel.rs": "pub use crate::clash_mod::a::Widget;\n",
    "src/fn_generic.rs": [
      "pub struct FnGeneric<F>(pub F);",
      "impl<F: Fn(u8) -> u8> FnGeneric<F> {",
      "    cfg_not_wasip1! {",
      "        pub fn run_fn(&self, x: u8) -> u8 { (self.0)(x) }",
      "    }",
      "}",
      "pub fn call_fn_generic(fg: &FnGeneric<fn(u8) -> u8>) -> u8 {",
      "    fg.run_fn(7)",
      "}",
      "",
    ].join("\n"),
    "src/very_long_module_directory_name/mod.rs": [
      "pub mod deep_target;",
      "pub mod barrel_reexports_for_budget_test;",
      "",
    ].join("\n"),
    "src/very_long_module_directory_name/deep_target.rs": "pub fn hot_target() -> u64 { 42 }\n",
    "src/very_long_module_directory_name/barrel_reexports_for_budget_test.rs":
      "pub use crate::very_long_module_directory_name::deep_target::hot_target;\n",
    "src/callers_many.rs": callersMany.join("\n") + "\n",
  });

  try {
    await t.test("P2b-F1 [HIGH] (Section 5): pub use disambig::a::Widget must refuse genuine a::Widget member ambiguity and missing members instead of resolving top-level/sibling Widget", async () => {
      // 1. a::Widget has BOTH field `clash` and method `clash()` — MUST refuse ambiguous-symbol, NOT resolve top-level Widget::clash!
      const clashRefs = await sb.c80(["refs", "src/clash_barrel.rs::Widget::clash", "--json"]);
      assert.strictEqual(
        clashRefs.status,
        2,
        `clash_barrel.rs::Widget::clash must refuse ambiguous-symbol on a::Widget, not resolve top-level Widget::clash: ${clashRefs.stdout}`,
      );
      assert.strictEqual(clashRefs.json?.error?.code, "ambiguous-symbol");

      // 2. a::Widget does NOT have `only_top` — MUST refuse not-found, NOT resolve top-level Widget::only_top!
      const onlyTopRefs = await sb.c80(["refs", "src/clash_barrel.rs::Widget::only_top", "--json"]);
      assert.strictEqual(
        onlyTopRefs.status,
        2,
        `clash_barrel.rs::Widget::only_top must refuse not-found, not resolve top-level Widget::only_top: ${onlyTopRefs.stdout}`,
      );
      assert.strictEqual(onlyTopRefs.json?.error?.code, "not-found");

      // 3. shard/mod.rs re-exports disambig::a::Widget which has NO `only_in_b` — MUST refuse not-found in refs, callers, and body!
      for (const verb of ["refs", "callers", "body"]) {
        const res = await sb.c80([verb, "src/shard/mod.rs::Widget::only_in_b", "--json"]);
        assert.strictEqual(
          res.status,
          2,
          `c80 ${verb} src/shard/mod.rs::Widget::only_in_b must refuse not-found instead of resolving b::Widget::only_in_b: ${res.stdout}`,
        );
        assert.strictEqual(res.json?.error?.code, "not-found");
      }
    });

    await t.test("P2b-F2 [HIGH] (Section 5): 2-hop barrel chains, super::/self:: relative re-exports, and same-name inline mod barrels must resolve associated members unambiguously", async () => {
      // 1. 2-hop chain: barrel_twohop -> mid_twohop -> disambig::a::Widget
      const twoHopRefs = await sb.c80(["refs", "src/barrel_twohop.rs::Widget::x", "--json"]);
      assert.strictEqual(twoHopRefs.status, 0, `2-hop refs Widget::x must succeed: ${twoHopRefs.stdout}`);
      assert.strictEqual(twoHopRefs.json?.result?.symbol, "a::Widget::x");
      assert.ok(twoHopRefs.json?.result?.totalWorkspaceRefs >= 1);

      const twoHopCallers = await sb.c80(["callers", "src/barrel_twohop.rs::Widget::f", "--json"]);
      assert.strictEqual(twoHopCallers.status, 0, `2-hop callers Widget::f must succeed: ${twoHopCallers.stdout}`);
      assert.strictEqual(twoHopCallers.json?.result?.symbol, "a::Widget::f");
      assert.ok(twoHopCallers.json?.result?.blastCount >= 1);

      const twoHopBody = await sb.c80(["body", "src/barrel_twohop.rs::Widget::f", "--json"]);
      assert.strictEqual(twoHopBody.status, 0, `2-hop body Widget::f must succeed: ${twoHopBody.stdout}`);
      assert.strictEqual(twoHopBody.json?.result?.symbol, "a::Widget::f");

      // 2. super:: relative re-export: src/shard/child.rs `pub use super::a::SubWidget;`
      const superRefs = await sb.c80(["refs", "src/shard/child.rs::SubWidget::x", "--json"]);
      assert.strictEqual(superRefs.status, 0, `super:: refs SubWidget::x must succeed: ${superRefs.stdout}`);
      assert.strictEqual(superRefs.json?.result?.symbol, "a::SubWidget::x");

      const superCallers = await sb.c80(["callers", "src/shard/child.rs::SubWidget::f", "--json"]);
      assert.strictEqual(superCallers.status, 0, `super:: callers SubWidget::f must succeed: ${superCallers.stdout}`);
      assert.strictEqual(superCallers.json?.result?.symbol, "a::SubWidget::f");

      const superBody = await sb.c80(["body", "src/shard/child.rs::SubWidget::f", "--json"]);
      assert.strictEqual(superBody.status, 0, `super:: body SubWidget::f must succeed: ${superBody.stdout}`);
      assert.strictEqual(superBody.json?.result?.symbol, "a::SubWidget::f");

      // 3. self:: aliased re-export: src/shard/mod.rs `pub use self::a::SubWidget as SelfAliasedWidget;`
      const selfRefs = await sb.c80(["refs", "src/shard/mod.rs::SelfAliasedWidget::f", "--json"]);
      assert.strictEqual(selfRefs.status, 0, `self:: aliased refs must succeed: ${selfRefs.stdout}`);
      assert.strictEqual(selfRefs.json?.result?.symbol, "a::SubWidget::f");

      // 4. Inline mod sharing file stem: src/foo.rs `pub mod foo { pub struct FooWidget }`
      const sameNameRefs = await sb.c80(["refs", "src/same_name_barrel.rs::FooWidget::f", "--json"]);
      assert.strictEqual(sameNameRefs.status, 0, `same-name inline mod refs must succeed: ${sameNameRefs.stdout}`);
      assert.strictEqual(sameNameRefs.json?.result?.symbol, "foo::FooWidget::f");

      const sameNameCallers = await sb.c80(["callers", "src/same_name_barrel.rs::FooWidget::f", "--json"]);
      assert.strictEqual(sameNameCallers.status, 0, `same-name inline mod callers must succeed: ${sameNameCallers.stdout}`);
      assert.strictEqual(sameNameCallers.json?.result?.symbol, "foo::FooWidget::f");
    });

    await t.test("P2b-F3 [HIGH] (Section 3A): c80 callers and c80 body must resolve wrapped methods inside impl<F: Fn(u8) -> u8>", async () => {
      const callRes = await sb.c80(["callers", "src/fn_generic.rs::FnGeneric::run_fn", "--json"]);
      assert.strictEqual(callRes.status, 0, `c80 callers FnGeneric::run_fn must succeed: ${callRes.stdout}`);
      assert.strictEqual(callRes.json?.result?.blastCount, 1);

      const bodyRes = await sb.c80(["body", "src/fn_generic.rs::FnGeneric::run_fn", "--json"]);
      assert.strictEqual(bodyRes.status, 0, `c80 body FnGeneric::run_fn must succeed: ${bodyRes.stdout}`);
      assert.strictEqual(bodyRes.json?.result?.symbol, "FnGeneric::run_fn");
    });

    await t.test("P2b-F6 [MEDIUM] (Section 5): batch c80 refs --budget 200 must keep unverifiedReason honest when Pass 2 drops inactiveCfgCandidates to 0", async () => {
      const batchJson = await sb.c80([
        "refs",
        "src/very_long_module_directory_name/barrel_reexports_for_budget_test.rs::hot_target",
        "src/shard/mod.rs::Widget::f",
        "--budget",
        "200",
        "--json",
      ]);
      assert.strictEqual(batchJson.status, 0, batchJson.stdout);
      const hotItem = batchJson.json?.result?.results?.find((r) => r.result?.symbol === "hot_target");
      assert.ok(hotItem?.ok && hotItem.result, `expected hot_target result in batch: ${batchJson.stdout}`);
      assert.strictEqual(hotItem.result.provenZero, false);
      const shownInactive = hotItem.result.inactiveCfgCandidates?.length ?? 0;
      assert.strictEqual(shownInactive, 0, "expected Pass 2 to drop hot_target inactiveCfgCandidates to 0 under --budget 200");
      assert.match(
        hotItem.result.unverifiedReason || "",
        /0 of 8 inactive #\[cfg\(feature\)\] candidate\(s\) \(truncated\)/,
        `unverifiedReason must report 0 of 8 shown, not stale '1 of 8': ${JSON.stringify(hotItem.result.unverifiedReason)}`,
      );
    });
  } finally {
    await stopAndCleanSandbox(sb);
  }
});
