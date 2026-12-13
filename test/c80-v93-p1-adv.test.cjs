"use strict";

// Adversarial Review Tests for Session 4G (`c80` v0.7.1) Phase 1 (Loop 1).
//
// Probes Sections 1, 2, and 3 empirically against both exported `src/cli/*`
// helpers (bundled in-process via esbuild) and the real compiled `dist/c80.cjs`
// CLI (isolated `C80_RUNTIME_DIR`, `C80_AGENT_ID=v93-p1-l1-adv`, zero orphans).
//
// Run: SKIP_LIVE=1 node --test test/c80-v93-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;
const AGENT_ID = "v93-p1-l1-adv";

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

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

const activeSandboxes = new Set();
const trackedPids = new Set();
let cachedBundle;
let bundleDir;

function loadCliModules() {
  if (cachedBundle !== undefined) return cachedBundle;
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-v93-p1-adv-unit-"));
  const outFile = path.join(bundleDir, "bundle.cjs");
  esbuild.buildSync({
    stdin: {
      contents: [
        'export { computeSymbolBodySpan, findAttachedLeadingTriviaStart, findStrictLeadingTriviaStart } from "./src/cli/bodyCore.ts";',
        'export { extractAttachedDocSummary } from "./src/cli/outlineCore.ts";',
        'export { parseRustImplSpec, parseRustTraitImplMemberSpec, classifyTargetInput, resolveCallableTarget, resolveAnySymbolTarget } from "./src/cli/addressing.ts";',
        'export { callersWithExtractor, formatRustTraitImplUnverifiedReason } from "./src/cli/callersCore.ts";',
        'export { refsWithExtractor } from "./src/cli/refsCore.ts";',
        'export { checkRustFileCargoMembership } from "./src/cli/rustFeatures.ts";',
        'export { resolveRustSiblingModuleFiles, resolveRustPublicReexportHop } from "./src/cli/rustReexports.ts";',
      ].join("\n"),
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: outFile,
  });
  cachedBundle = require(outFile);
  return cachedBundle;
}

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

function linkTypeScript(ws) {
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(nm, "typescript"), "dir");
}

function buildCliEnv(runtimeDir, envExtra = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
  };
  for (const k of ACTOR_ENV_VARS) delete env[k];
  env.C80_AGENT_ID = AGENT_ID;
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
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));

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
        reject(new Error(`c80 ${args.join(" ")} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        try {
          json = JSON.parse(stdout.trim());
        } catch (e) {
          parseError = e;
        }
      }
      resolve({ status, signal, stdout, stderr, json, parseError });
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
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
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
  try {
    for (const ent of fs.readdirSync(sb.runtimeDir)) {
      if (!ent.endsWith(".pid")) continue;
      const pid = Number(fs.readFileSync(path.join(sb.runtimeDir, ent), "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        sb.daemonPids.add(pid);
        trackedPids.add(pid);
      }
    }
  } catch {
    // ignore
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

async function waitPidsExit(pids, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = [...pids].filter((p) => isPidAlive(p));
    if (alive.length === 0) return [];
    await sleep(60);
  }
  return [...pids].filter((p) => isPidAlive(p));
}

function createSandbox(prefix, files, opts = {}) {
  const { initGit = true, linkTs = false } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93adv-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (files) writeFiles(ws, files);
  if (linkTs) linkTypeScript(ws);

  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    daemonPids: new Set(),
    childPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      const res = await runC80(args, {
        cwd: callOpts.cwd ?? this.ws,
        runtimeDir: this.runtimeDir,
        timeoutMs: callOpts.timeoutMs ?? 120000,
      });
      snapshotSandboxDaemons(this);
      return res;
    },
    async cleanup() {
      if (this.cleaned) return;
      this.cleaned = true;
      let survivors = [];
      try {
        snapshotSandboxDaemons(this);
        if (fs.existsSync(this.ws)) {
          await runC80(["stop", "--root", this.ws, "--json"], {
            cwd: this.ws,
            runtimeDir: this.runtimeDir,
            timeoutMs: 30000,
          }).catch(() => {});
        }
        const allPids = new Set([...this.daemonPids, ...this.childPids]);
        survivors = await waitPidsExit(allPids, 6000);
        for (const pid of survivors) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        if (survivors.length > 0) await waitPidsExit(survivors, 2000);
      } finally {
        fs.rmSync(this.baseDir, { recursive: true, force: true });
        activeSandboxes.delete(this);
      }
      assert.deepStrictEqual(survivors, [], `sandbox ${prefix} left orphan PIDs: ${survivors.join(", ")}`);
    },
  };
  activeSandboxes.add(sb);
  return sb;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await sb.cleanup().catch(() => {});
  }
  if (bundleDir !== undefined) {
    fs.rmSync(bundleDir, { recursive: true, force: true });
    bundleDir = undefined;
  }
  const alive = await waitPidsExit(trackedPids, 3000);
  for (const pid of alive) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  assert.deepStrictEqual(alive, [], `orphan PIDs survived teardown: ${alive.join(", ")}`);
});

function mkSym(name, kind, startLine, endLine, selLine = startLine, selChar = 0, children = []) {
  return {
    name,
    kind,
    range: { start: { line: startLine, character: 0 }, end: { line: endLine, character: 80 } },
    selectionRange: {
      start: { line: selLine, character: selChar },
      end: { line: selLine, character: selChar + Math.max(1, name.length) },
    },
    ...(children.length > 0 ? { children } : {}),
  };
}

// ============================================================================
// P1-F1 [CRITICAL] (Section 2B): Batch `c80 callers` & `c80 refs` reject
// file-qualified `<file>::Trait for Type::method` with `usage`!
// Root cause: `src/cli/commands/callers.ts:733` & `src/cli/commands/refs.ts:669`
// omit `&& parseRustTraitImplMemberSpec(parsed.symbolSpec) === undefined`.
// ============================================================================
test(
  "P1-F1 [CRITICAL] (Live Rust, Section 2B): batch c80 callers and c80 refs MUST admit file-qualified <file>::Trait for Type::method",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const sb = createSandbox("p1f1-batch-trait-impl", {
      "Cargo.toml": '[package]\nname = "p1f1_batch"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub trait SeamSubject {",
        "    fn start(&self) -> usize;",
        "}",
        "pub struct Probe;",
        "impl SeamSubject for Probe {",
        "    fn start(&self) -> usize { 1 }",
        "}",
        "pub fn helper() -> usize { 2 }",
        "pub fn run_all(p: &Probe) -> usize { p.start() + helper() }",
        "",
      ].join("\n"),
    });
    try {
      await t.test("batch callers admits file-qualified Trait for Type::method", async () => {
        const callersRes = await sb.c80([
          "callers",
          "src/lib.rs::SeamSubject for Probe::start",
          "src/lib.rs::helper",
          "--root",
          sb.ws,
          "--json",
        ]);
        const cItems = callersRes.json?.result?.results ?? [];
        assert.strictEqual(cItems.length, 2, `unexpected batch callers payload: ${callersRes.stdout}`);
        assert.strictEqual(
          cItems[0].ok,
          true,
          `batch callers item 0 (src/lib.rs::SeamSubject for Probe::start) MUST succeed, got: ${JSON.stringify(cItems[0])}`,
        );
        assert.strictEqual(cItems[0].result.line, 6);
        assert.strictEqual(cItems[1].ok, true);
      });

      await t.test("batch refs admits file-qualified Trait for Type::method", async () => {
        const refsRes = await sb.c80([
          "refs",
          "src/lib.rs::SeamSubject for Probe::start",
          "src/lib.rs::helper",
          "--root",
          sb.ws,
          "--json",
        ]);
        const rItems = refsRes.json?.result?.results ?? [];
        assert.strictEqual(rItems.length, 2, `unexpected batch refs payload: ${refsRes.stdout}`);
        assert.strictEqual(
          rItems[0].ok,
          true,
          `batch refs item 0 (src/lib.rs::SeamSubject for Probe::start) MUST succeed, got: ${JSON.stringify(rItems[0])}`,
        );
        assert.strictEqual(rItems[0].result.line, 6);
        assert.strictEqual(rItems[1].ok, true);
      });

      await t.test("mixed bare batch admits valid Trait for Type::method while rejecting bare impl Probe with usage", async () => {
        const mixedBare = await sb.c80([
          "callers",
          "SeamSubject for Probe::start",
          "impl Probe",
          "--lang",
          "rs",
          "--root",
          sb.ws,
          "--json",
        ]);
        const mItems = mixedBare.json?.result?.results ?? [];
        assert.strictEqual(mItems.length, 2, `unexpected bare batch payload: ${mixedBare.stdout}`);
        assert.strictEqual(mItems[0].ok, true, `bare Trait for Type::method must succeed: ${JSON.stringify(mItems[0])}`);
        assert.strictEqual(mItems[1].ok, false);
        assert.strictEqual(mItems[1].error?.code, "usage");
      });
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P1-F2 [HIGH] (Section 2A): `narrowQualifiedByContainerSpecificity` swaps
// `primaryMatches` BEFORE `exactAlias`, violating goal.md Section 2A contract
// (`exactPrimary -> exactAlias -> primaryMatches suffix -> trait`).
// ============================================================================
test("P1-F2 [HIGH] (Unit, Section 2A): container-specificity narrowing MUST follow exactPrimary -> exactAlias -> primaryMatches suffix", async () => {
  const { resolveCallableTarget, resolveAnySymbolTarget } = loadCliModules();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p1f2-"));
  try {
    const file = path.join(dir, "lib.rs");
    const src = [
      "pub struct Sidecar;",
      "impl S3Downloader for Sidecar {",
      "    fn list_objects(&self) -> usize { 1 }",
      "}",
      "pub mod mock_ns {",
      "    pub struct S3Downloader;",
      "    impl S3Downloader {",
      "        pub fn list_objects(&self) -> usize { 2 }",
      "    }",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(file, src, "utf8");

    const docSyms = [
      mkSym("Sidecar", 23, 0, 0, 0, 11),
      mkSym("impl S3Downloader for Sidecar", 19, 1, 3, 1, 0, [
        mkSym("list_objects", 6, 2, 2, 2, 7),
      ]),
      mkSym("mock_ns", 2, 4, 9, 4, 8, [
        mkSym("S3Downloader", 23, 5, 5, 5, 15),
        mkSym("impl S3Downloader", 19, 6, 8, 6, 4, [
          mkSym("list_objects", 6, 7, 7, 7, 15),
        ]),
      ]),
    ];
    const fakeEx = { documentSymbols: async () => docSyms };

    const anyRes = await resolveAnySymbolTarget(
      fakeEx,
      file,
      { kind: "symbol", symbolSpec: "S3Downloader::list_objects" },
      "lsp",
      "rust",
    );
    assert.strictEqual(anyRes.status, "ok");
    assert.strictEqual(
      anyRes.target.defLine,
      3,
      `resolveAnySymbolTarget: top-level exactAlias (line 3) must beat nested primaryMatches suffix mock_ns::S3Downloader (line 8), got line ${anyRes.target.defLine}`,
    );

    const callRes = await resolveCallableTarget(
      fakeEx,
      file,
      { kind: "symbol", symbolSpec: "S3Downloader::list_objects" },
      "lsp",
      "rust",
    );
    assert.strictEqual(callRes.status, "ok");
    assert.strictEqual(
      callRes.target.defLine,
      3,
      `resolveCallableTarget: top-level exactAlias (line 3) must beat nested primaryMatches suffix mock_ns::S3Downloader (line 8), got line ${callRes.target.defLine}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// P1-F3 [HIGH] (Section 2B): `c80 body` Tier-4 tail hijack on
// `<file>::Trait for Type::Type` (associated type/member matching target tail)
// ============================================================================
test(
  "P1-F3 [HIGH] (Live Rust, Section 2B): c80 body <file>::Factory for Error::Error MUST resolve associated `type Error` (matching refs) instead of hijacking the whole impl block via Tier 4",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("p1f3-tier4-hijack", {
      "Cargo.toml": '[package]\nname = "p1f3_tier4"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub trait Factory {",
        "    type Error;",
        "    fn build(&self) -> Result<usize, Self::Error>;",
        "}",
        "pub struct Error;",
        "impl Factory for Error {",
        "    type Error = &'static str;",
        "    fn build(&self) -> Result<usize, Self::Error> { Ok(1) }",
        "}",
        "",
      ].join("\n"),
    });
    try {
      const refsRes = await sb.c80(["refs", "src/lib.rs::Factory for Error::Error", "--root", sb.ws, "--json"]);
      assert.strictEqual(refsRes.status, 0, `refs failed: ${refsRes.stdout}`);
      assert.strictEqual(refsRes.json.result.kind, "type");
      assert.strictEqual(refsRes.json.result.line, 7);

      const bodyRes = await sb.c80(["body", "src/lib.rs::Factory for Error::Error", "--root", sb.ws, "--json"]);
      assert.strictEqual(bodyRes.status, 0, `body failed: ${bodyRes.stdout}`);
      assert.strictEqual(
        bodyRes.json.result.kind,
        "type",
        `body Factory for Error::Error must return associated type (kind='type', line 7), NOT hijacked impl block: ${JSON.stringify(bodyRes.json.result)}`,
      );
      assert.strictEqual(bodyRes.json.result.defLine, 7);
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P1-F4 [HIGH] (Section 3A): Trait-impl method with inactive `#[cfg(feature)]`
// candidates drops `rust-trait-impl-dispatch:` warning in BOTH `callers` and `refs`!
// ============================================================================
test(
  "P1-F4 [HIGH] (Live Rust, Section 3A): trait-impl method with BOTH generic/dyn dispatch AND an inactive #[cfg(feature)] candidate MUST compose rust-trait-impl-dispatch: and inactive #[cfg(feature)] without dropping either",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const sb = createSandbox("p1f4-trait-plus-cfg", {
      "Cargo.toml": [
        "[package]",
        'name = "p1f4_combo"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        "extra = []",
        "",
      ].join("\n"),
      "src/lib.rs": [
        "pub trait S3Downloader {",
        "    fn list_objects(&self) -> usize;",
        "}",
        "pub struct Sidecar;",
        "impl S3Downloader for Sidecar {",
        "    fn list_objects(&self) -> usize { 1 }",
        "}",
        "pub fn active_generic_caller<D: S3Downloader>(d: &D) -> usize {",
        "    d.list_objects()",
        "}",
        '#[cfg(feature = "extra")]',
        "pub fn inactive_direct_caller(s: &Sidecar) -> usize {",
        "    s.list_objects()",
        "}",
        "",
      ].join("\n"),
    });
    try {
      for (const verb of ["callers", "refs"]) {
        await t.test(`${verb} composes both rust-trait-impl-dispatch: and inactive #[cfg(feature)]`, async () => {
          const res = await sb.c80([
            verb,
            "src/lib.rs::S3Downloader for Sidecar::list_objects",
            "--root",
            sb.ws,
            "--json",
          ]);
          assert.strictEqual(res.status, 0, `${verb} failed: ${res.stdout}`);
          const r = res.json.result;
          assert.strictEqual(r.provenZero, false);
          assert.ok(
            typeof r.unverifiedReason === "string" && r.unverifiedReason.includes("rust-trait-impl-dispatch:"),
            `${verb}: unverifiedReason MUST preserve rust-trait-impl-dispatch: alongside inactive #[cfg(feature)], got: ${JSON.stringify(r.unverifiedReason)}`,
          );
          assert.ok(
            r.unverifiedReason.includes("inactive #[cfg(feature)]"),
            `${verb}: unverifiedReason MUST preserve inactive #[cfg(feature)], got: ${JSON.stringify(r.unverifiedReason)}`,
          );
        });
      }
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P1-F5 [HIGH] (Section 3A): `traitInSameFile` false positive from unrelated
// nested module in same file advises the WRONG trait (or ambiguous trait)!
// ============================================================================
test(
  "P1-F5 [HIGH] (Live Rust, Section 3A): traitInSameFile MUST NOT falsely advise an unrelated module's same-named trait in the same file",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const sb = createSandbox("p1f5-trait-samefile-fp", {
      "Cargo.toml": '[package]\nname = "p1f5_samefile"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub mod real;\npub mod sidecar;\npub mod dual_mod;\n",
      "src/real.rs": [
        "pub trait S3Downloader {",
        "    fn list_objects(&self) -> usize;",
        "}",
        "pub fn dispatch_real<D: S3Downloader>(d: &D) -> usize { d.list_objects() }",
        "",
      ].join("\n"),
      "src/sidecar.rs": [
        "pub mod unrelated {",
        "    pub trait S3Downloader {",
        "        fn list_objects(&self) -> usize;",
        "    }",
        "}",
        "pub struct Sidecar;",
        "impl crate::real::S3Downloader for Sidecar {",
        "    fn list_objects(&self) -> usize { 99 }",
        "}",
        "",
      ].join("\n"),
      "src/dual_mod.rs": [
        "pub mod a { pub trait Worker { fn run(&self) -> usize; } }",
        "pub mod b { pub trait Worker { fn run(&self) -> usize; } }",
        "pub struct ImplA;",
        "impl a::Worker for ImplA {",
        "    fn run(&self) -> usize { 1 }",
        "}",
        "",
      ].join("\n"),
    });
    try {
      await t.test("external trait impl with unrelated nested same-named trait in same file", async () => {
        const res = await sb.c80([
          "callers",
          "src/sidecar.rs::crate::real::S3Downloader for Sidecar::list_objects",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}`);
        assert.strictEqual(res.json.result.provenZero, false);
        assert.ok(
          !res.json.result.unverifiedReason.includes("src/sidecar.rs::S3Downloader::list_objects"),
          `MUST NOT advise unrelated local trait src/sidecar.rs::S3Downloader::list_objects: ${JSON.stringify(res.json.result.unverifiedReason)}`,
        );
      });

      await t.test("advised query for nested-module impl must not collide as ambiguous-symbol", async () => {
        const res = await sb.c80([
          "callers",
          "src/dual_mod.rs::a::Worker for ImplA::run",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}`);
        const reason = res.json.result.unverifiedReason ?? "";
        const m = /query the trait method instead:\s*c80 callers\s+(.+)$/.exec(reason);
        assert.ok(m !== null, `expected advised command in reason: ${reason}`);
        const advisedArgs = m[1].trim().split(/\s+/);
        const follow = await sb.c80(["callers", ...advisedArgs, "--root", sb.ws, "--json"]);
        assert.strictEqual(
          follow.status,
          0,
          `advised command 'c80 callers ${advisedArgs.join(" ")}' MUST succeed instead of failing: ${follow.stdout}`,
        );
      });
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P1-F6 [HIGH] (Section 3B): `checkRustFileCargoMembership` fails on Cargo
// `**` recursive workspace globs, symlinked workspace member dirs, and `../`
// relative workspace members!
// ============================================================================
test("P1-F6 [HIGH] (Unit, Section 3B): checkRustFileCargoMembership handles Cargo `**` globs, symlinked member dirs, and `../` members", async (t) => {
  const { checkRustFileCargoMembership } = loadCliModules();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p1f6-cargo-"));
  try {
    await t.test("recursive `crates/**` Cargo workspace member glob", () => {
      const wsGlob = path.join(base, "ws_glob");
      writeFiles(wsGlob, {
        "Cargo.toml": '[workspace]\nmembers = ["crates/**"]\nresolver = "2"\n',
        "crates/group/app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
        "crates/group/app/src/lib.rs": "pub fn nested_member_fn() -> usize { 1 }\n",
      });
      const res = checkRustFileCargoMembership(path.join(wsGlob, "crates/group/app/src/lib.rs"), wsGlob);
      assert.strictEqual(res.attached, true, `crates/** member must be attached: ${JSON.stringify(res)}`);
    });

    await t.test("symlinked crate directory matched by `crates/*`", () => {
      const wsSym = path.join(base, "ws_sym");
      const realExt = path.join(base, "real_ext_crate");
      writeFiles(realExt, {
        "Cargo.toml": '[package]\nname = "ext_crate"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": "pub fn sym_fn() -> usize { 2 }\n",
      });
      writeFiles(wsSym, {
        "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n',
      });
      fs.mkdirSync(path.join(wsSym, "crates"), { recursive: true });
      fs.symlinkSync(realExt, path.join(wsSym, "crates", "ext_crate"), "dir");
      const res = checkRustFileCargoMembership(path.join(wsSym, "crates/ext_crate/src/lib.rs"), wsSym);
      assert.strictEqual(res.attached, true, `symlinked crates/* member must be attached: ${JSON.stringify(res)}`);
    });

    await t.test("relative `../sibling` workspace member", () => {
      const wsRel = path.join(base, "ws_rel_wrap", "workspace");
      const sib = path.join(base, "ws_rel_wrap", "sibling");
      writeFiles(wsRel, {
        "Cargo.toml": '[workspace]\nmembers = ["../sibling"]\nresolver = "2"\n',
      });
      writeFiles(sib, {
        "Cargo.toml": '[package]\nname = "sibling"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": "pub fn sib_fn() -> usize { 3 }\n",
      });
      const res = checkRustFileCargoMembership(path.join(sib, "src/lib.rs"), wsRel);
      assert.strictEqual(res.attached, true, `../sibling workspace member must be attached: ${JSON.stringify(res)}`);
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// P1-F7 [HIGH] (Section 3B): Unlinked `src/orphan.rs` skips Layer B
// `verifyRustLinked` when (a) an inactive `#[cfg(feature)]` mentions the same
// identifier elsewhere in the crate, OR (b) the symbol is a trait-impl method!
// ============================================================================
test(
  "P1-F7 [HIGH] (Live Rust, Section 3B): unlinked src/orphan.rs MUST report rust-detached-file: even when inactive #[cfg(feature)] matches or symbol is in impl Trait for Type",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const sb = createSandbox("p1f7-orphan-masking", {
      "Cargo.toml": [
        "[package]",
        'name = "p1f7_orphan"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        "extra = []",
        "",
      ].join("\n"),
      "src/lib.rs": [
        "pub fn linked() -> usize { 1 }",
        '#[cfg(feature = "extra")]',
        "pub fn gated() -> usize { orphan_fn() }",
        "",
      ].join("\n"),
      "src/orphan.rs": [
        "pub fn orphan_fn() -> usize { 42 }",
        "pub fn local_caller_next_line() -> usize { orphan_fn() }",
        "pub trait LocalTrait { fn run(&self) -> usize; }",
        "pub struct LocalStruct;",
        "impl LocalTrait for LocalStruct {",
        "    fn run(&self) -> usize { 7 }",
        "}",
        "pub fn direct_local_call(s: &LocalStruct) -> usize { s.run() }",
        "",
      ].join("\n"),
    });
    try {
      await t.test("unlinked orphan_fn with inactive #[cfg(feature)] namesake in lib.rs (refs & callers)", async () => {
        for (const verb of ["refs", "callers"]) {
          const res = await sb.c80([verb, "src/orphan.rs::orphan_fn", "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${verb} failed: ${res.stdout}`);
          assert.strictEqual(res.json.result.provenZero, false);
          assert.ok(
            res.json.result.unverifiedReason?.includes("rust-detached-file:"),
            `${verb} on unlinked src/orphan.rs::orphan_fn MUST surface rust-detached-file:, got: ${JSON.stringify(res.json.result.unverifiedReason)}`,
          );
        }
      });

      await t.test("unlinked trait-impl method with direct local caller on next line (refs & callers)", async () => {
        for (const verb of ["refs", "callers"]) {
          const res = await sb.c80([verb, "src/orphan.rs::LocalTrait for LocalStruct::run", "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${verb} failed: ${res.stdout}`);
          assert.strictEqual(res.json.result.provenZero, false);
          assert.ok(
            res.json.result.unverifiedReason?.includes("rust-detached-file:"),
            `${verb} on unlinked src/orphan.rs trait-impl MUST surface rust-detached-file:, got: ${JSON.stringify(res.json.result.unverifiedReason)}`,
          );
        }
      });
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P1-F8 [MEDIUM] (Section 1B): `findAttachedLeadingTriviaStart` drops doc +
// multi-line attribute/block-comment on trailing-comment close, internal blank
// line in `/** ... */` before attribute, and block comment closing on `head0`.
// ============================================================================
test("P1-F8 [MEDIUM] (Unit, Section 1B): findAttachedLeadingTriviaStart handles trailing-comment attr close, internal-blank-line block comment before attribute, and block comment closing on head0", async (t) => {
  const { findAttachedLeadingTriviaStart, computeSymbolBodySpan, extractAttachedDocSummary } = loadCliModules();

  await t.test("trailing comment on multi-line #[cfg] close with internal blank line before #[inline]", () => {
    const lines = [
      "pub mod m {",
      "    /// Doc before cfg with trailing comment",
      "    #[cfg(all(",
      "        unix,",
      "",
      '        not(target_os = "wasi")',
      "    ))] // platform guard",
      "    #[inline]",
      "    pub fn foo() -> i32 { 1 }",
      "}",
    ];
    assert.strictEqual(findAttachedLeadingTriviaStart(lines, 8, "rust", true), 1);
    assert.strictEqual(extractAttachedDocSummary(lines, 8, 8, "rust"), "Doc before cfg with trailing comment");
  });

  await t.test("multi-line /** ... */ block doc comment with internal blank line before #[inline]", () => {
    const lines = [
      "/**",
      "Para 1",
      "",
      "Para 2",
      "*/",
      "#[inline]",
      "pub fn bar() -> i32 { 2 }",
    ];
    assert.strictEqual(findAttachedLeadingTriviaStart(lines, 6, "rust", true), 0);
    const body = computeSymbolBodySpan(lines, {
      symbol: "bar",
      defLine: 7,
      rangeStartLine: 6,
      rangeEndLine: 7,
      isCallable: true,
      languageId: "rust",
      noDoc: false,
      maxLines: 0,
    });
    assert.strictEqual(body.startLine, 1);
  });

  await t.test("multi-line /** ... */ block doc comment closing on head0", () => {
    const lines = ["/** Doc closing on head", "*/ pub fn baz() -> i32 { 3 }"];
    assert.strictEqual(findAttachedLeadingTriviaStart(lines, 1, "rust", true), 0);
  });
});

// ============================================================================
// CONTROLS & DEEP EDGE-CASE PROBES (Sections 1, 2, 3)
// ============================================================================
test("CONTROLS-1 (Unit, Sections 1B, 2B, 3B): Python non-fallback, Go/TS/Rust non-leak, parseRustTraitImplMemberSpec edge matrix, checkRustFileCargoMembership controls, verifyRustLinked throw", async (t) => {
  const {
    findAttachedLeadingTriviaStart,
    parseRustTraitImplMemberSpec,
    checkRustFileCargoMembership,
    callersWithExtractor,
    refsWithExtractor,
  } = loadCliModules();

  await t.test("Python never triggers brace-language fallback and external blank lines never leak", () => {
    const pyLines = [
      "class C:",
      "    def prev(self):",
      "        # trailing comment inside prev",
      "    def next_fn(self):",
      "        return 1",
    ];
    assert.strictEqual(findAttachedLeadingTriviaStart(pyLines, 3, "python"), 3);

    const rustExternalBlank = [
      "// Unrelated section header",
      "",
      "pub fn a() {}",
      "pub fn b() {}",
    ];
    assert.strictEqual(findAttachedLeadingTriviaStart(rustExternalBlank, 2, "rust", true), 2);
    assert.strictEqual(findAttachedLeadingTriviaStart(rustExternalBlank, 3, "rust", true), 3);

    const goLines = [
      "// Unrelated file header",
      "",
      "// Doc for Foo",
      "func Foo() {}",
      "func Bar() {}",
    ];
    assert.strictEqual(findAttachedLeadingTriviaStart(goLines, 3, "go", true), 2);
    assert.strictEqual(findAttachedLeadingTriviaStart(goLines, 4, "go", true), 4);
  });

  await t.test("parseRustTraitImplMemberSpec edge-case matrix", () => {
    const valid = [
      ["impl<'a> Trait<'a, T> for Type<'a, U>::method", "method", "Trait", "Type"],
      ["Trait<Item = Foo::Bar> for Type<Baz::Qux>::method", "method", "Trait", "Type"],
      ["Trait for &mut Type::method", "method", "Trait", "&mut Type"],
      ["Trait for (A, B)::method", "method", "Trait", "(A, B)"],
      ["Trait for [u8; 4]::method", "method", "Trait", "[u8; 4]"],
      ["mod_a::mod_b::Trait for Type::method", "method", "mod_a::mod_b::Trait", "Type"],
      ["Trait for mod_a::Type::method", "method", "Trait", "mod_a::Type"],
      ["Trait /* comment */ for Type::method", "method", "Trait", "Type"],
    ];
    for (const [spec, member, traitPath, targetPath] of valid) {
      const p = parseRustTraitImplMemberSpec(spec);
      assert.ok(p !== undefined, `expected valid parse for '${spec}'`);
      assert.strictEqual(p.memberName, member, `memberName for '${spec}'`);
      assert.strictEqual(p.implSpec.traitPath, traitPath, `traitPath for '${spec}'`);
      assert.strictEqual(p.implSpec.targetPath, targetPath, `targetPath for '${spec}'`);
    }

    const invalid = [
      "impl Type::method",
      "impl Probe",
      "Drop for Run",
      "Trait for Type::",
      "Trait for Type where T: Clone::method",
      "Trait for Type::123bad",
      "Trait for Type { fn a() {} }",
      "",
    ];
    for (const spec of invalid) {
      assert.strictEqual(parseRustTraitImplMemberSpec(spec), undefined, `expected undefined for '${spec}'`);
    }
  });

  await t.test("checkRustFileCargoMembership controls (exclude, implicit ws, dev/build/target path deps, nested unreferenced, dummy Cargo.toml, symlinked root)", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "c80-ctrl-cargo-"));
    try {
      // Implicit [workspace] + [package] + [dev-dependencies] / [build-dependencies] / [target.'cfg(unix)'.dependencies] relative path deps
      const ws = path.join(base, "proj", "main_ws");
      const devDep = path.join(base, "proj", "dev_dep");
      const buildDep = path.join(base, "proj", "build_dep");
      const targetDep = path.join(base, "proj", "target_dep");
      writeFiles(devDep, {
        "Cargo.toml": '[package]\nname = "dev_dep"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": "pub fn d() {}\n",
      });
      writeFiles(buildDep, {
        "Cargo.toml": '[package]\nname = "build_dep"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": "pub fn b() {}\n",
      });
      writeFiles(targetDep, {
        "Cargo.toml": '[package]\nname = "target_dep"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": "pub fn t() {}\n",
      });
      writeFiles(ws, {
        "Cargo.toml": [
          "[package]",
          'name = "root_pkg"',
          'version = "0.1.0"',
          'edition = "2021"',
          "[workspace]",
          "[dev-dependencies]",
          'dev_dep = { path = "../dev_dep" }',
          "[build-dependencies]",
          'build_dep = { path = "../build_dep" }',
          "[target.'cfg(unix)'.dependencies]",
          'target_dep = { path = "../target_dep" }',
          "",
        ].join("\n"),
        "src/lib.rs": "pub fn r() {}\n",
        "nested_unreferenced/Cargo.toml": '[package]\nname = "unref"\nversion = "0.1.0"\nedition = "2021"\n',
        "nested_unreferenced/src/lib.rs": "pub fn u() {}\n",
      });

      assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "src/lib.rs"), ws).attached, true);
      assert.strictEqual(checkRustFileCargoMembership(path.join(devDep, "src/lib.rs"), ws).attached, true);
      assert.strictEqual(checkRustFileCargoMembership(path.join(buildDep, "src/lib.rs"), ws).attached, true);
      assert.strictEqual(checkRustFileCargoMembership(path.join(targetDep, "src/lib.rs"), ws).attached, true);
      assert.strictEqual(
        checkRustFileCargoMembership(path.join(ws, "nested_unreferenced/src/lib.rs"), ws).attached,
        false,
      );

      // Symlinked workspace root
      const symWs = path.join(base, "sym_ws");
      fs.symlinkSync(ws, symWs, "dir");
      assert.strictEqual(checkRustFileCargoMembership(path.join(symWs, "src/lib.rs"), symWs).attached, true);

      // Dummy Cargo.toml with neither [package] nor [workspace]
      const dummy = path.join(base, "dummy");
      writeFiles(dummy, {
        "Cargo.toml": '# empty manifest\n[metadata]\nfoo = "bar"\n',
        "src/lib.rs": "pub fn x() {}\n",
      });
      assert.strictEqual(checkRustFileCargoMembership(path.join(dummy, "src/lib.rs"), dummy).attached, false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await t.test("verifyRustLinked throwing degrades honestly to provenZero: false + rust-detached-file:", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-ctrl-verify-"));
    try {
      writeFiles(dir, {
        "Cargo.toml": '[package]\nname = "v"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": "pub fn lonely() -> usize { 1 }\n",
      });
      const file = canon(path.join(dir, "src/lib.rs"));
      const throwingEx = {
        documentSymbols: async () => [mkSym("lonely", 12, 0, 0, 0, 7)],
        supportsCallHierarchy: () => true,
        prepareCallHierarchy: async () => [
          {
            name: "lonely",
            kind: 12,
            uri: `file://${file}`,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 28 } },
            selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } },
          },
        ],
        incomingCalls: async () => [],
        references: async () => [],
        verifyRustLinked: async () => {
          throw new Error("boom");
        },
      };

      const cOut = await callersWithExtractor(throwingEx, {
        file,
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: "lonely" },
        usages: false,
        reach: false,
        maxCallers: 20,
      });
      assert.strictEqual(cOut.status, "ok");
      assert.strictEqual(cOut.result.provenZero, false);
      assert.ok(cOut.result.unverifiedReason?.startsWith("rust-detached-file:"));

      const rOut = await refsWithExtractor(throwingEx, {
        file,
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: "lonely" },
      });
      assert.strictEqual(rOut.status, "ok");
      assert.strictEqual(rOut.result.provenZero, false);
      assert.ok(rOut.result.unverifiedReason?.startsWith("rust-detached-file:"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// PROBE-2 (Live Rust, Sections 2 & 3): Complete live matrix covering complex
// target types, assoc const/type, default method, assoc fn, Display for
// sub_types::Error, advised bare `Trait::method --lang rs`, cross-file dupes,
// `pack` honesty on detached/trait-impl, `<file>:<line>`, `pub use` re-export,
// and `cfg_*!` wrapper macro + `#[cfg]` multi-arm trait impls!
// ============================================================================
test(
  "PROBE-2 (Live Rust, Sections 2 & 3): full live matrix (complex types, assoc const/type, bare Trait::method, pack, <file>:<line>, pub use, multi-arm #[cfg], cfg_net! wrapper)",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const sb = createSandbox("probe2-matrix", {
      "Cargo.toml": '[workspace]\nmembers = ["app"]\nexclude = ["excluded_crate"]\nresolver = "2"\n',
      "app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
      "app/src/lib.rs": [
        "pub mod traits;",
        "pub mod complex;",
        "pub mod barrel;",
        "pub mod dup_a;",
        "pub mod dup_b;",
        "pub mod cfg_arms;",
        "pub mod wrapped;",
        "",
      ].join("\n"),
      "app/src/traits.rs": [
        "pub trait ExtDownloader {",
        "    fn download(&self) -> usize;",
        "}",
        "pub fn call_ext<D: ExtDownloader>(d: &D) -> usize { d.download() }",
        "",
      ].join("\n"),
      "app/src/complex.rs": [
        "use std::fmt;",
        "use crate::traits::ExtDownloader;",
        "",
        "pub trait Spec<T> {",
        "    const LIMIT: usize;",
        "    type Output;",
        "    fn create() -> Self;",
        "    fn compute(&self, v: T) -> usize;",
        "    fn default_hook(&self) -> usize { 10 }",
        "}",
        "",
        "pub struct Wrapper<T>(pub T);",
        "pub struct Probe;",
        "",
        "impl<T> Spec<T> for Wrapper<T> {",
        "    const LIMIT: usize = 64;",
        "    type Output = usize;",
        "    fn create() -> Self { unreachable!() }",
        "    fn compute(&self, _v: T) -> usize { 1 }",
        "    fn default_hook(&self) -> usize { 20 }",
        "}",
        "",
        "impl ExtDownloader for &mut Probe {",
        "    fn download(&self) -> usize { 3 }",
        "}",
        "",
        "impl ExtDownloader for (Probe, usize) {",
        "    fn download(&self) -> usize { 4 }",
        "}",
        "",
        "impl ExtDownloader for [u8; 4] {",
        "    fn download(&self) -> usize { 5 }",
        "}",
        "",
        "pub mod sub_types {",
        "    pub struct Error;",
        "}",
        "",
        "impl fmt::Display for sub_types::Error {",
        "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
        '        write!(f, "err")',
        "    }",
        "}",
        "",
        "pub fn generic_spec<T, S: Spec<T>>(s: &S, v: T) -> usize {",
        "    let _ = S::LIMIT;",
        "    let _ = s.default_hook();",
        "    s.compute(v)",
        "}",
        "",
      ].join("\n"),
      "app/src/barrel.rs": "pub use crate::complex::Wrapper;\n",
      "app/src/dup_a.rs": [
        "use crate::traits::ExtDownloader;",
        "pub struct Shared;",
        "impl ExtDownloader for Shared {",
        "    fn download(&self) -> usize { 1 }",
        "}",
        "",
      ].join("\n"),
      "app/src/dup_b.rs": [
        "use crate::traits::ExtDownloader;",
        "pub struct Shared;",
        "impl ExtDownloader for Shared {",
        "    fn download(&self) -> usize { 2 }",
        "}",
        "",
      ].join("\n"),
      "app/src/cfg_arms.rs": [
        "use crate::traits::ExtDownloader;",
        "pub struct PlatformProbe;",
        "#[cfg(unix)]",
        "impl ExtDownloader for PlatformProbe {",
        "    fn download(&self) -> usize { 10 }",
        "}",
        "#[cfg(not(unix))]",
        "impl ExtDownloader for PlatformProbe {",
        "    fn download(&self) -> usize { 20 }",
        "}",
        "",
      ].join("\n"),
      "app/src/wrapped.rs": [
        "use crate::traits::ExtDownloader;",
        "macro_rules! cfg_net { ($($item:item)*) => { $($item)* }; }",
        "pub struct WrappedProbe;",
        "cfg_net! {",
        "    impl ExtDownloader for WrappedProbe {",
        "        fn download(&self) -> usize { 77 }",
        "    }",
        "}",
        "",
      ].join("\n"),
      "excluded_crate/Cargo.toml": '[package]\nname = "excluded_crate"\nversion = "0.1.0"\nedition = "2021"\n',
      "excluded_crate/src/lib.rs": [
        "pub fn detached_fn() -> usize { 1 }",
        "pub fn detached_caller() -> usize { detached_fn() }",
        "",
      ].join("\n"),
    });

    try {
      await t.test("complex target types + assoc const/type + default method + assoc fn", async () => {
        for (const spec of [
          "app/src/complex.rs::Spec for Wrapper::compute",
          "app/src/complex.rs::Spec<T> for Wrapper<T>::compute",
          "app/src/complex.rs::Spec for Wrapper::create",
          "app/src/complex.rs::Spec for Wrapper::default_hook",
          "app/src/complex.rs::ExtDownloader for &mut Probe::download",
          "app/src/complex.rs::ExtDownloader for (Probe, usize)::download",
          "app/src/complex.rs::ExtDownloader for [u8; 4]::download",
          "app/src/complex.rs::fmt::Display for sub_types::Error::fmt",
        ]) {
          const res = await sb.c80(["callers", spec, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `callers ${spec} failed: ${res.stdout}`);
          assert.strictEqual(res.json.result.provenZero, false);
          assert.ok(res.json.result.unverifiedReason?.startsWith("rust-trait-impl-dispatch:"));
        }

        const limitRes = await sb.c80(["refs", "app/src/complex.rs::Spec for Wrapper::LIMIT", "--root", sb.ws, "--json"]);
        assert.strictEqual(limitRes.status, 0, `refs LIMIT failed: ${limitRes.stdout}`);
        assert.strictEqual(limitRes.json.result.provenZero, false);
        assert.ok(
          limitRes.json.result.unverifiedReason?.startsWith("rust-trait-impl-dispatch:"),
          `refs LIMIT: ${JSON.stringify(limitRes.json.result)}`,
        );

        const outRes = await sb.c80(["refs", "app/src/complex.rs::Spec for Wrapper::Output", "--root", sb.ws, "--json"]);
        assert.strictEqual(outRes.status, 0, `refs Output failed: ${outRes.stdout}`);
        assert.strictEqual(outRes.json.result.provenZero, false);
      });

      await t.test("body on fmt::Display for sub_types::Error vs fmt::Display for sub_types::Error::fmt", async () => {
        const implBody = await sb.c80([
          "body",
          "app/src/complex.rs::fmt::Display for sub_types::Error",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(implBody.status, 0, `body impl failed: ${implBody.stdout}`);
        assert.strictEqual(implBody.json.result.kind, "impl");

        const methodBody = await sb.c80([
          "body",
          "app/src/complex.rs::fmt::Display for sub_types::Error::fmt",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(methodBody.status, 0, `body method failed: ${methodBody.stdout}`);
        assert.strictEqual(methodBody.json.result.kind, "method");
      });

      await t.test("advised bare workspace query `c80 callers ExtDownloader::download --lang rs` resolves to trait declaration", async () => {
        const res = await sb.c80(["callers", "ExtDownloader::download", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(res.status, 0, `bare ExtDownloader::download failed: ${res.stdout}`);
        assert.ok(
          res.json.result.file.endsWith(path.join("app", "src", "traits.rs")),
          `must resolve to traits.rs, got ${res.json.result.file}`,
        );
        assert.ok(res.json.result.blastCount >= 1);
      });

      await t.test("bare duplicate cross-file Trait for Type::method refuses ambiguous-symbol", async () => {
        const res = await sb.c80([
          "callers",
          "ExtDownloader for Shared::download",
          "--lang",
          "rs",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(res.status, 2, `expected exit 2: ${res.stdout}`);
        assert.strictEqual(res.json.error.code, "ambiguous-symbol");
        assert.strictEqual(res.json.error.details.candidates.length, 2);
      });

      await t.test("pack honesty on detached file & trait-impl method + batch refs/callers on detached file", async () => {
        const packTrait = await sb.c80([
          "pack",
          "app/src/complex.rs::Spec for Wrapper::compute",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(packTrait.status, 0, `pack trait-impl failed: ${packTrait.stdout}`);
        assert.strictEqual(packTrait.json.result.callers.provenZero, false);
        assert.ok(
          packTrait.json.result.callers.unverifiedReason?.startsWith("rust-trait-impl-dispatch:"),
          `pack trait-impl callers: ${JSON.stringify(packTrait.json.result.callers)}`,
        );

        const packDetached = await sb.c80(["pack", "excluded_crate/src/lib.rs::detached_fn", "--root", sb.ws, "--json"]);
        assert.strictEqual(packDetached.status, 0, `pack detached failed: ${packDetached.stdout}`);
        assert.strictEqual(packDetached.json.result.callers.provenZero, false);
        assert.ok(packDetached.json.result.callers.unverifiedReason?.startsWith("rust-detached-file:"));

        const batchDetachedRefs = await sb.c80([
          "refs",
          "excluded_crate/src/lib.rs::detached_fn",
          "app/src/traits.rs::ExtDownloader::download",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(batchDetachedRefs.status, 0, `batch detached refs failed: ${batchDetachedRefs.stdout}`);
        const bItems = batchDetachedRefs.json.result.results;
        assert.strictEqual(bItems[0].result.provenZero, false);
        assert.ok(bItems[0].result.unverifiedReason?.startsWith("rust-detached-file:"));
      });

      await t.test("bare complex types + <file>:<line> + pub use re-export + cfg_net! wrapper + multi-arm #[cfg] impl", async () => {
        for (const bareSpec of [
          "ExtDownloader for &mut Probe::download",
          "ExtDownloader for (Probe, usize)::download",
          "ExtDownloader for [u8; 4]::download",
        ]) {
          const res = await sb.c80(["callers", bareSpec, "--lang", "rs", "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `bare callers '${bareSpec}' failed: ${res.stdout}`);
          assert.strictEqual(res.json.result.provenZero, false);
        }

        const lineCallers = await sb.c80(["callers", "app/src/complex.rs:19", "--root", sb.ws, "--json"]);
        assert.strictEqual(lineCallers.status, 0);
        assert.strictEqual(lineCallers.json.result.provenZero, false);
        assert.ok(lineCallers.json.result.unverifiedReason?.startsWith("rust-trait-impl-dispatch:"));

        const reexpCallers = await sb.c80(["callers", "app/src/barrel.rs::Wrapper::compute", "--root", sb.ws, "--json"]);
        assert.strictEqual(reexpCallers.status, 0, `re-export callers failed: ${reexpCallers.stdout}`);
        assert.strictEqual(reexpCallers.json.result.provenZero, false);
        assert.ok(reexpCallers.json.result.unverifiedReason?.startsWith("rust-trait-impl-dispatch:"));

        const wrappedCallers = await sb.c80([
          "callers",
          "app/src/wrapped.rs::ExtDownloader for WrappedProbe::download",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(wrappedCallers.status, 0, `cfg_net! wrapped callers failed: ${wrappedCallers.stdout}`);
        assert.strictEqual(wrappedCallers.json.result.provenZero, false);
        assert.ok(wrappedCallers.json.result.unverifiedReason?.startsWith("rust-trait-impl-dispatch:"));

        const cfgBody = await sb.c80([
          "body",
          "app/src/cfg_arms.rs::ExtDownloader for PlatformProbe::download",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(cfgBody.status, 0, `multi-arm #[cfg] body failed: ${cfgBody.stdout}`);
        assert.ok(
          Array.isArray(cfgBody.json.result.variants) && cfgBody.json.result.variants.length === 2,
          `expected 2 #[cfg] variants, got: ${JSON.stringify(cfgBody.json.result)}`,
        );
      });
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// PROBE-3 (Live Rust, Section 1A P3c-F1): self::, super::, aliased, grouped,
// and symlinked workspace paths on nested same-name modules without newline
// + same-file trait+impl bare workspace `Trait::method --lang rs`
// ============================================================================
test(
  "PROBE-3 (Live Rust, Sections 1A & 2A): P3c-F1 super::/aliased/grouped/symlinked re-exports and bare same-file Trait::method --lang rs",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const sb = createSandbox("probe3-reexp-bare", {
      "Cargo.toml": '[package]\nname = "probe3"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub mod inner;",
        "pub mod nested;",
        "pub mod barrel;",
        "pub trait LocalApi { fn ping(&self) -> usize; }",
        "pub struct LocalStub;",
        "impl LocalApi for LocalStub { fn ping(&self) -> usize { 1 } }",
        "pub fn call_local<A: LocalApi>(a: &A) -> usize { a.ping() }",
        "",
      ].join("\n"),
      "src/inner.rs": "pub mod nested { pub fn real_fn() -> i32 { 7 } }\n",
      "src/nested/mod.rs": "pub mod nested;\npub mod sub_barrel;\n",
      "src/nested/nested.rs": "pub use crate::inner::nested;",
      "src/nested/sub_barrel.rs": [
        "pub use super::nested as n_alias;",
        "pub use super::{nested};",
        "",
      ].join("\n"),
      "src/barrel.rs": "pub use crate::nested::{nested as grp_alias};\n",
    });

    try {
      await t.test("P3c-F1 refuses nonexistent 1-hop via super::, alias, and grouped use while admitting 2-hop", async () => {
        for (const bad of [
          "src/nested/sub_barrel.rs::nested::real_fn",
          "src/nested/sub_barrel.rs::n_alias::real_fn",
          "src/barrel.rs::grp_alias::real_fn",
        ]) {
          const res = await sb.c80(["body", bad, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 2, `${bad} must exit 2: ${res.stdout}`);
          assert.strictEqual(res.json.error.code, "not-found", `${bad} must be not-found`);
        }

        for (const good of [
          "src/nested/sub_barrel.rs::nested::nested::real_fn",
          "src/nested/sub_barrel.rs::n_alias::nested::real_fn",
          "src/barrel.rs::grp_alias::nested::real_fn",
        ]) {
          const res = await sb.c80(["body", good, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${good} must resolve: ${res.stdout}`);
          assert.ok(res.json.result.file.endsWith(path.join("src", "inner.rs")));
        }
      });

      await t.test("bare workspace query `c80 callers LocalApi::ping --lang rs` when trait & impl share src/lib.rs", async () => {
        const res = await sb.c80(["callers", "LocalApi::ping", "--lang", "rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(res.status, 0, `bare LocalApi::ping failed: ${res.stdout}`);
        assert.strictEqual(res.json.result.line, 4, `must resolve to trait LocalApi line 4: ${res.stdout}`);
        assert.ok(res.json.result.blastCount >= 1);
      });
    } finally {
      await sb.cleanup();
    }
  },
);
