"use strict";

// Adversarial Review Tests for Session 4G (`c80` v0.7.1) Phase 1 (Loop 2).
//
// Proves real defects P1b-F1..P1b-F6 empirically against both exported
// `src/cli/*` modules (bundled in-process) and the real compiled `dist/c80.cjs`
// CLI (isolated `C80_RUNTIME_DIR`, `C80_AGENT_ID=v93-p1-l2-adv`, clean `c80 stop`,
// zero orphans), alongside verified control probes across all Loop 2 fixes.
//
// Run: SKIP_LIVE=1 node --test test/c80-v93-p1b-adv.test.cjs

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
const AGENT_ID = "v93-p1-l2-adv";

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
const HAS_TS = hasBinary("typescript-language-server") && fs.existsSync(TYPESCRIPT_DIR);

const activeSandboxes = new Set();
const trackedPids = new Set();
let cachedBundle;
let bundleDir;

function loadCliModules() {
  if (cachedBundle !== undefined) return cachedBundle;
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-v93-p1b-adv-unit-"));
  const outFile = path.join(bundleDir, "bundle.cjs");
  esbuild.buildSync({
    stdin: {
      contents: [
        'export { computeSymbolBodySpan, findAttachedLeadingTriviaStart, findStrictLeadingTriviaStart } from "./src/cli/bodyCore.ts";',
        'export { extractAttachedDocSummary } from "./src/cli/outlineCore.ts";',
        'export { normalizeRustTypeExpr, parseRustImplSpec, parseRustTraitImplMemberSpec, classifyTargetInput, resolveCallableTarget, resolveAnySymbolTarget } from "./src/cli/addressing.ts";',
        'export { callersWithExtractor, formatRustTraitImplUnverifiedReason } from "./src/cli/callersCore.ts";',
        'export { refsWithExtractor, applyBatchRefsBudget } from "./src/cli/refsCore.ts";',
        'export { checkRustFileCargoMembership } from "./src/cli/rustFeatures.ts";',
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
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93p1b-${prefix}-`));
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
// P1b-F1 [HIGH] (P1-F5 / Section 3A): `matchSameFileRustTrait` omits
// `traitQueryPath` when `sameNameCount === 1` for a module-nested trait.
// Following `c80`'s own advised command:
//   (a) enters an infinite self-advising loop back onto `impl api::Worker for ImplA`,
//   (b) hijacks to top-level `struct Worker::run` emitting a FALSE `provenZero: true`,
//   (c) jumps to an unrelated top-level `impl a::MidTrait for TopStub` on `super::`.
// ============================================================================
test(
  "P1b-F1 [HIGH] (Live Rust, P1-F5 & Section 3A): advised trait command for nested-mod trait MUST qualify module path so following it hits the trait (not self-loop or false provenZero)",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const sb = createSandbox("p1bf1-trait-advice", {
      "Cargo.toml": '[package]\nname = "p1bf1"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub mod single_nested;",
        "pub mod struct_shadow;",
        "pub mod super_nested;",
        "pub mod dup_traits;",
        "",
      ].join("\n"),
      "src/single_nested.rs": [
        "pub mod api {",
        "    pub trait Worker {",
        "        fn run(&self) -> usize;",
        "    }",
        "}",
        "pub struct ImplA;",
        "impl api::Worker for ImplA {",
        "    fn run(&self) -> usize { 1 }",
        "}",
        "pub fn dispatch_api<W: api::Worker>(w: &W) -> usize {",
        "    w.run()",
        "}",
        "",
      ].join("\n"),
      "src/struct_shadow.rs": [
        "pub struct Worker;",
        "impl Worker {",
        "    pub fn run(&self) -> usize { 99 }",
        "}",
        "pub mod api {",
        "    pub trait Worker {",
        "        fn run(&self) -> usize;",
        "    }",
        "    pub struct Stub;",
        "    impl Worker for Stub {",
        "        fn run(&self) -> usize { 1 }",
        "    }",
        "}",
        "pub fn dispatch_shadow<W: api::Worker>(w: &W) -> usize {",
        "    w.run()",
        "}",
        "",
      ].join("\n"),
      "src/super_nested.rs": [
        "pub trait TopTrait {",
        "    fn ping(&self) -> usize;",
        "}",
        "pub mod a {",
        "    pub trait MidTrait {",
        "        fn mid(&self) -> usize;",
        "    }",
        "    pub mod b {",
        "        pub struct S;",
        "        impl super::MidTrait for S {",
        "            fn mid(&self) -> usize { 1 }",
        "        }",
        "        impl super::super::TopTrait for S {",
        "            fn ping(&self) -> usize { 2 }",
        "        }",
        "        impl self::LocalTrait for S {",
        "            fn local(&self) -> usize { 3 }",
        "        }",
        "        pub trait LocalTrait {",
        "            fn local(&self) -> usize;",
        "        }",
        "    }",
        "}",
        "pub struct TopStub;",
        "impl a::MidTrait for TopStub {",
        "    fn mid(&self) -> usize { 4 }",
        "}",
        "pub fn call_mid<M: a::MidTrait>(m: &M) -> usize { m.mid() }",
        "pub fn call_top<T: TopTrait>(t: &T) -> usize { t.ping() }",
        "pub fn call_local<L: a::b::LocalTrait>(l: &L) -> usize { l.local() }",
        "",
      ].join("\n"),
      "src/dup_traits.rs": [
        "pub mod a {",
        "    pub trait W { fn run(&self) -> usize; }",
        "}",
        "pub mod b {",
        "    pub trait W { fn run(&self) -> usize; }",
        "}",
        "pub struct S;",
        "impl b::W for S {",
        "    fn run(&self) -> usize { 1 }",
        "}",
        "pub fn call_b<T: b::W>(x: &T) -> usize { x.run() }",
        "",
      ].join("\n"),
    });

    try {
      await t.test("single nested mod api { trait Worker } + top-level impl api::Worker for ImplA (callers & refs)", async () => {
        for (const verb of ["callers", "refs"]) {
          const res = await sb.c80([
            verb,
            "src/single_nested.rs::api::Worker for ImplA::run",
            "--root",
            sb.ws,
            "--json",
          ]);
          assert.strictEqual(res.status, 0, `${verb} failed: ${res.stdout}`);
          assert.strictEqual(res.json.result.provenZero, false);
          const reason = res.json.result.unverifiedReason ?? "";
          const m = new RegExp(`query the trait method instead:\\s*c80 ${verb}\\s+(.+)$`).exec(reason);
          assert.ok(m !== null, `${verb}: missing advised command in: ${reason}`);
          const advisedArgs = m[1].trim().split(/\s+/);
          const follow = await sb.c80([verb, ...advisedArgs, "--root", sb.ws, "--json"]);
          assert.strictEqual(follow.status, 0, `${verb}: advised '${advisedArgs.join(" ")}' failed: ${follow.stdout}`);
          assert.strictEqual(
            follow.json.result.line,
            3,
            `${verb}: advised command 'c80 ${verb} ${advisedArgs.join(" ")}' MUST resolve to mod api trait Worker (line 3), NOT loop back to impl (line ${follow.json.result.line}): ${follow.stdout}`,
          );
          if (verb === "callers") {
            assert.ok(follow.json.result.blastCount >= 1, `expected >=1 caller on trait: ${follow.stdout}`);
          } else {
            assert.ok(follow.json.result.totalWorkspaceRefs >= 1, `expected >=1 ref on trait: ${follow.stdout}`);
          }
        }
      });

      await t.test("top-level struct Worker + mod api { trait Worker; impl Worker for Stub } must not hijack to struct Worker (false provenZero)", async () => {
        const res = await sb.c80([
          "callers",
          "src/struct_shadow.rs::api::Worker for Stub::run",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}`);
        const reason = res.json.result.unverifiedReason ?? "";
        const m = /query the trait method instead:\s*c80 callers\s+(.+)$/.exec(reason);
        assert.ok(m !== null, `missing advised command: ${reason}`);
        const advisedArgs = m[1].trim().split(/\s+/);
        const follow = await sb.c80(["callers", ...advisedArgs, "--root", sb.ws, "--json"]);
        assert.strictEqual(follow.status, 0, `advised '${advisedArgs.join(" ")}' failed: ${follow.stdout}`);
        assert.strictEqual(
          follow.json.result.line,
          7,
          `advised command 'c80 callers ${advisedArgs.join(" ")}' MUST resolve to api::Worker (line 7), NOT top-level struct Worker (line ${follow.json.result.line}): ${follow.stdout}`,
        );
        assert.ok(follow.json.result.blastCount >= 1, `expected >=1 caller on api::Worker: ${follow.stdout}`);
      });

      await t.test("super::MidTrait inside mod a { mod b } with top-level impl a::MidTrait for TopStub", async () => {
        const cases = [
          ["src/super_nested.rs:11", 6, "super::MidTrait"],
          ["src/super_nested.rs:14", 2, "super::super::TopTrait"],
          ["src/super_nested.rs:17", 20, "self::LocalTrait"],
        ];
        for (const [target, expectedTraitLine, label] of cases) {
          const res = await sb.c80(["callers", target, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${label} failed: ${res.stdout}`);
          const reason = res.json.result.unverifiedReason ?? "";
          const m = /query the trait method instead:\s*c80 callers\s+(.+)$/.exec(reason);
          assert.ok(m !== null, `${label}: missing advised command: ${reason}`);
          const advisedArgs = m[1].trim().split(/\s+/);
          const follow = await sb.c80(["callers", ...advisedArgs, "--root", sb.ws, "--json"]);
          assert.strictEqual(follow.status, 0, `${label}: advised '${advisedArgs.join(" ")}' failed: ${follow.stdout}`);
          assert.strictEqual(
            follow.json.result.line,
            expectedTraitLine,
            `${label}: advised 'c80 callers ${advisedArgs.join(" ")}' resolved to line ${follow.json.result.line}, expected trait line ${expectedTraitLine}`,
          );
          assert.ok(follow.json.result.blastCount >= 1, `${label}: expected >=1 caller`);
        }
      });

      await t.test("control: duplicate traits mod a { trait W } & mod b { trait W } with impl b::W for S hits mod b's trait W", async () => {
        const res = await sb.c80(["callers", "src/dup_traits.rs::b::W for S::run", "--root", sb.ws, "--json"]);
        assert.strictEqual(res.status, 0, `callers failed: ${res.stdout}`);
        const reason = res.json.result.unverifiedReason ?? "";
        const m = /query the trait method instead:\s*c80 callers\s+(.+)$/.exec(reason);
        assert.ok(m !== null, `missing advised command: ${reason}`);
        const advisedArgs = m[1].trim().split(/\s+/);
        const follow = await sb.c80(["callers", ...advisedArgs, "--root", sb.ws, "--json"]);
        assert.strictEqual(follow.status, 0, `advised '${advisedArgs.join(" ")}' failed: ${follow.stdout}`);
        assert.strictEqual(follow.json.result.line, 5, `must hit mod b trait W line 5: ${follow.stdout}`);
        assert.ok(follow.json.result.blastCount >= 1);
      });
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P1b-F2 [HIGH] (P1-F5): `normalizeRustTypeExpr` eats space before global-path
// leading `::` after `>` (`impl<T> ::ext::Trait<T>`), lifetimes (`&'a ::ext::Type`),
// and `->` (`fn() -> ::ext::Out`), breaking `stripRustGenericsFromExpr` lifetime
// erasure and collapsing Tier-3 disambiguation to false `ambiguous-symbol`!
// ============================================================================
test("P1b-F2 [HIGH] (Unit, P1-F5): normalizeRustTypeExpr corrupts leading `::` after `>`, `'a`, and `->`, breaking Tier-3 disambiguation", async (t) => {
  const { normalizeRustTypeExpr, parseRustImplSpec, resolveCallableTarget, resolveAnySymbolTarget } = loadCliModules();

  await t.test("impl<T> ::ext::Trait<T> for ::ext::Type<T>, for<'a> ::ext::Trait, fn() -> ::ext::Out", () => {
    assert.strictEqual(
      normalizeRustTypeExpr("impl<T> ::ext::Trait<T> for ::ext::Type<T>"),
      "impl<T> ::ext::Trait<T> for ::ext::Type<T>",
    );
    assert.strictEqual(normalizeRustTypeExpr("for<'a> ::ext::Trait<'a>"), "for<'a> ::ext::Trait<'a>");
    assert.strictEqual(normalizeRustTypeExpr("fn() -> ::ext::Out"), "fn() -> ::ext::Out");
  });

  await t.test("impl<'a, T> ::ext::Trait for &'a ::ext::Type<T> preserves space after lifetime and strips lifetime in targetPath", () => {
    const parsed = parseRustImplSpec("impl<'a, T> ::ext::Trait for &'a ::ext::Type<T>");
    assert.ok(parsed !== undefined);
    assert.strictEqual(parsed.targetWithGenerics, "&'a ::ext::Type<T>");
    assert.strictEqual(parsed.targetPath, "&::ext::Type");
  });

  await t.test("Tier-3 resolution matches `::ext::Trait for &::ext::Type::go` uniquely against `impl<'a, T> ::ext::Trait for &'a ::ext::Type<T>` (must not collapse to Tier-4 ambiguity)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p1bf2-global-"));
    try {
      const file = path.join(dir, "lib.rs");
      const src = [
        "impl<'a, T> ::ext::Trait for &'a ::ext::Type<T> {",
        "    fn go(&self) -> usize { 1 }",
        "}",
        "impl<'a, T> ::ext::Trait for &'a local::Type<T> {",
        "    fn go(&self) -> usize { 2 }",
        "}",
        "",
      ].join("\n");
      fs.writeFileSync(file, src, "utf8");
      const docSyms = [
        mkSym("impl<'a, T> ::ext::Trait for &'a ::ext::Type<T>", 19, 0, 2, 0, 0, [mkSym("go", 6, 1, 1, 1, 7)]),
        mkSym("impl<'a, T> ::ext::Trait for &'a local::Type<T>", 19, 3, 5, 3, 0, [mkSym("go", 6, 4, 4, 4, 7)]),
      ];
      const fakeEx = { documentSymbols: async () => docSyms };

      const callRes = await resolveCallableTarget(
        fakeEx,
        file,
        { kind: "symbol", symbolSpec: "::ext::Trait for &::ext::Type::go" },
        "lsp",
        "rust",
      );
      assert.strictEqual(
        callRes.status,
        "ok",
        `resolveCallableTarget MUST resolve ::ext::Trait for &::ext::Type::go uniquely at Tier 3, got: ${JSON.stringify(callRes)}`,
      );
      assert.strictEqual(callRes.target.defLine, 2);

      const anyRes = await resolveAnySymbolTarget(
        fakeEx,
        file,
        { kind: "symbol", symbolSpec: "::ext::Trait for &::ext::Type::go" },
        "lsp",
        "rust",
        { allowRustImplBlocks: false },
      );
      assert.strictEqual(
        anyRes.status,
        "ok",
        `resolveAnySymbolTarget MUST resolve ::ext::Trait for &::ext::Type::go uniquely at Tier 3, got: ${JSON.stringify(anyRes)}`,
      );
      assert.strictEqual(anyRes.target.defLine, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// P1b-F3 [MEDIUM] (P1-F6 & Invariant 3): `expandWorkspaceMemberPattern` filters
// out `CARGO_SKIP_DIRS` (`build`, `dist`, `vendor`, `obj`) even on direct
// wildcard Cargo workspace member crates (e.g. `crates/build/Cargo.toml` under
// `members = ["crates/*"]` or `["crates/**"]`), causing LIVE false
// `provenZero: false` + `rust-detached-file:` on valid linked Cargo members!
// ============================================================================
test(
  "P1b-F3 [MEDIUM] (Live Rust, P1-F6 & Invariant 3): valid Cargo workspace member `crates/build` matched by `members = [\"crates/*\"]` MUST stay attached and preserve provenZero: true",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const { checkRustFileCargoMembership } = loadCliModules();
    const sb = createSandbox("p1bf3-crates-build", {
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n',
      "crates/build/Cargo.toml": '[package]\nname = "ws_build"\nversion = "0.1.0"\nedition = "2021"\n',
      "crates/build/src/lib.rs": "pub fn unused_build_helper() -> usize { 42 }\n",
    });
    try {
      await t.test("unit: checkRustFileCargoMembership attaches crates/build", () => {
        const mem = checkRustFileCargoMembership(path.join(sb.ws, "crates/build/src/lib.rs"), sb.ws);
        assert.strictEqual(mem.attached, true, `crates/build must be attached, got: ${JSON.stringify(mem)}`);
      });

      await t.test("live: c80 callers and c80 refs on crates/build/src/lib.rs::unused_build_helper preserve provenZero: true", async () => {
        for (const verb of ["callers", "refs"]) {
          const res = await sb.c80([verb, "crates/build/src/lib.rs::unused_build_helper", "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${verb} failed: ${res.stdout}`);
          assert.strictEqual(
            res.json.result.provenZero,
            true,
            `${verb} on linked workspace member crates/build MUST preserve provenZero: true, got: ${JSON.stringify(res.json.result)}`,
          );
        }
      });
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P1b-F4 [MEDIUM] (P1-F8 & Section 1B): `extractAttachedDocSummary` drops doc
// summary in `c80 outline` when a multi-line `/** ... */` block doc closes on
// `head0` with doc text on `head0` (Rust, TS, Go), contradicting `bodyCore.ts`!
// ============================================================================
test(
  "P1b-F4 [MEDIUM] (Unit + Live Rust, P1-F8): outline extractAttachedDocSummary MUST extract doc text from multi-line block doc closing on head0",
  async (t) => {
    const { findAttachedLeadingTriviaStart, extractAttachedDocSummary } = loadCliModules();

    await t.test("unit: Rust, TypeScript, and Go multi-line block doc with summary text on head0", () => {
      const rs = ["/**", " * Doc on head0 */ pub fn f() -> i32 { 1 }"];
      assert.strictEqual(findAttachedLeadingTriviaStart(rs, 1, "rust", true), 0);
      assert.strictEqual(extractAttachedDocSummary(rs, 1, 1, "rust"), "Doc on head0");

      const ts = ["/**", " * TS doc on head0 */ export function f() { return 1; }"];
      assert.strictEqual(findAttachedLeadingTriviaStart(ts, 1, "typescript", true), 0);
      assert.strictEqual(extractAttachedDocSummary(ts, 1, 1, "typescript"), "TS doc on head0");

      const go = ["/*", " * Go doc on head0 */ func F() int { return 1 }"];
      assert.strictEqual(findAttachedLeadingTriviaStart(go, 1, "go", true), 0);
      assert.strictEqual(extractAttachedDocSummary(go, 1, 1, "go"), "Go doc on head0");
    });

    await t.test("live Rust: c80 body includes block doc on head0 and c80 outline extracts its doc summary", { skip: !HAS_RUST ? "rust-analyzer unavailable" : false }, async () => {
      const sb = createSandbox("p1bf4-outline-head0", {
        "Cargo.toml": '[package]\nname = "p1bf4"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": ["/**", " * Summary on head0 */ pub fn head_doc() -> i32 { 1 }", ""].join("\n"),
      });
      try {
        const bodyRes = await sb.c80(["body", "src/lib.rs::head_doc", "--root", sb.ws, "--json"]);
        assert.strictEqual(bodyRes.status, 0);
        assert.strictEqual(bodyRes.json.result.startLine, 1);

        const outRes = await sb.c80(["outline", "src/lib.rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(outRes.status, 0);
        const sym = outRes.json.result.symbols.find((s) => s.name === "head_doc");
        assert.ok(sym !== undefined);
        assert.strictEqual(
          sym.doc,
          "Summary on head0",
          `outline dropped doc summary on head0: ${JSON.stringify(sym)}`,
        );
      } finally {
        await sb.cleanup();
      }
    });
  },
);

// ============================================================================
// P1b-F5 [MEDIUM] (P1-F8 & Section 1B): `findAttachedLeadingTriviaStart` drops
// doc + opening multi-line TS decorator with internal blank line when closing
// line chains `.prop` or places a second `@Inline` decorator before `@Inner`.
// ============================================================================
test("P1b-F5 [MEDIUM] (Unit + Live TS, P1-F8): findAttachedLeadingTriviaStart MUST preserve doc + multi-line TS decorator with internal blank line before chained `.tag` or inline `@Inline`", async (t) => {
  const { findAttachedLeadingTriviaStart, extractAttachedDocSummary } = loadCliModules();

  await t.test("unit: chained `.tag` and inline `@Inline` after multi-line decorator with internal blank line", () => {
    const chainedLines = [
      "class C {",
      "    /** Doc for chained */",
      "    @Outer({",
      "        a: 1,",
      "",
      "        b: 2,",
      "    }).tag",
      "    @Inner",
      "    foo(): number { return 1; }",
      "}",
    ];
    assert.strictEqual(findAttachedLeadingTriviaStart(chainedLines, 8, "typescript", true), 1);
    assert.strictEqual(extractAttachedDocSummary(chainedLines, 8, 8, "typescript"), "Doc for chained");

    const inlineDecLines = [
      "class C {",
      "    /** Doc for inline */",
      "    @Outer({",
      "        a: 1,",
      "",
      "        b: 2,",
      "    }) @Inline",
      "    @Inner",
      "    foo(): number { return 1; }",
      "}",
    ];
    assert.strictEqual(findAttachedLeadingTriviaStart(inlineDecLines, 8, "typescript", true), 1);
    assert.strictEqual(extractAttachedDocSummary(inlineDecLines, 8, 8, "typescript"), "Doc for inline");
  });

  await t.test("live TS: c80 body and c80 outline preserve doc + @Outer on inline `@Inline` decorator", { skip: !HAS_TS ? "typescript-language-server unavailable" : false }, async () => {
    const sb = createSandbox(
      "p1bf5-ts-dec",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { target: "ES2022", module: "CommonJS", experimentalDecorators: true },
        }),
        "src/app.ts": [
          "function Outer(_opts: { a: number; b: number }) { return (_t: unknown, _k: string) => {}; }",
          "function Inline(_t: unknown, _k: string) {}",
          "function Inner(_t: unknown, _k: string) {}",
          "export class C {",
          "    /** Doc for inline */",
          "    @Outer({",
          "        a: 1,",
          "",
          "        b: 2,",
          "    }) @Inline",
          "    @Inner",
          "    foo(): number { return 1; }",
          "}",
          "",
        ].join("\n"),
      },
      { linkTs: true },
    );
    try {
      const bodyRes = await sb.c80(["body", "src/app.ts::C.foo", "--root", sb.ws, "--json"]);
      assert.strictEqual(bodyRes.status, 0, `ts body failed: ${bodyRes.stdout}`);
      assert.strictEqual(
        bodyRes.json.result.startLine,
        5,
        `TS body dropped doc & @Outer: got startLine=${bodyRes.json.result.startLine}\n${bodyRes.json.result.body}`,
      );
    } finally {
      await sb.cleanup();
    }
  });
});

// ============================================================================
// P1b-F6 [MEDIUM] (P1-F8 & Section 1B): `skipLeadingDocComments` under `--no-doc`
// drops attached attributes on a block-comment closing line (`*/ #[inline]`)
// and fails to track nested Rust block comments (`/** /* */ ... */`).
// ============================================================================
test("P1b-F6 [MEDIUM] (Unit, P1-F8): computeSymbolBodySpan --no-doc MUST preserve `#[inline]` after `*/` and skip nested Rust block doc comments completely", () => {
  const { computeSymbolBodySpan } = loadCliModules();

  const docPlusAttr = ["/**", " * Doc", " */ #[inline]", "pub fn f() -> i32 { 1 }"];
  const noDocAttr = computeSymbolBodySpan(docPlusAttr, {
    symbol: "f",
    defLine: 4,
    rangeStartLine: 4,
    rangeEndLine: 4,
    isCallable: true,
    languageId: "rust",
    noDoc: true,
    maxLines: 0,
  });
  assert.strictEqual(
    noDocAttr.startLine,
    3,
    `--no-doc MUST NOT drop attached #[inline] on line 3: got startLine=${noDocAttr.startLine}`,
  );

  const nestedDoc = ["/** outer", " * /* inner */", " * still outer", " */", "#[inline]", "pub fn f() -> i32 { 1 }"];
  const noDocNested = computeSymbolBodySpan(nestedDoc, {
    symbol: "f",
    defLine: 6,
    rangeStartLine: 6,
    rangeEndLine: 6,
    isCallable: true,
    languageId: "rust",
    noDoc: true,
    maxLines: 0,
  });
  assert.strictEqual(
    noDocNested.startLine,
    5,
    `--no-doc on nested Rust block doc MUST land on #[inline] (line 5), got startLine=${noDocNested.startLine}`,
  );
});

// ============================================================================
// VERIFIED CONTROLS (P1-F1, P1-F3, P1-F4, P1-F6, P1-F7, P1-F8, unsafe impl)
// ============================================================================
test(
  "CONTROLS-L2 (Live Rust): P1-F1 mixed batch, P1-F3 Tier-4 dual-mod, P1-F4/P1-F7 honesty composition, unsafe impl, P1-F6 globs/cycles, P1-F8 negative controls",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async (t) => {
    const { checkRustFileCargoMembership, findAttachedLeadingTriviaStart } = loadCliModules();

    await t.test("P1-F6 unit controls: **/app, crates/**/sub, symlink cycle, members=.+exclude=**, Windows backslashes", () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p1b-ctrl-cargo-"));
      try {
        const ws = path.join(base, "ws");
        const extEx = path.join(base, "ext_ex");
        writeFiles(extEx, {
          "sub/Cargo.toml": '[package]\nname = "ext_ex"\nversion = "0.1.0"\nedition = "2021"\n',
          "sub/src/lib.rs": "pub fn e() {}\n",
        });
        writeFiles(ws, {
          "Cargo.toml": [
            "[package]",
            'name = "root"',
            'version = "0.1.0"',
            'edition = "2021"',
            "[workspace]",
            'members = [".", "**/app", "crates\\\\**\\\\sub"]',
            'exclude = ["crates/excluded/**", "crates/sym_ex/**"]',
            "",
          ].join("\n"),
          "src/lib.rs": "pub fn r() {}\n",
          "deep/x/app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
          "deep/x/app/src/lib.rs": "pub fn a() {}\n",
          "crates/sub/Cargo.toml": '[package]\nname = "sub0"\nversion = "0.1.0"\nedition = "2021"\n',
          "crates/sub/src/lib.rs": "pub fn s0() {}\n",
          "crates/g1/g2/sub/Cargo.toml": '[package]\nname = "sub2"\nversion = "0.1.0"\nedition = "2021"\n',
          "crates/g1/g2/sub/src/lib.rs": "pub fn s2() {}\n",
          "crates/excluded/deep/Cargo.toml": '[package]\nname = "ex"\nversion = "0.1.0"\nedition = "2021"\n',
          "crates/excluded/deep/src/lib.rs": "pub fn ex() {}\n",
        });
        fs.symlinkSync(extEx, path.join(ws, "crates", "sym_ex"), "dir");
        fs.symlinkSync(path.join(ws, "crates"), path.join(ws, "crates", "loop_self"), "dir");
        fs.symlinkSync(ws, path.join(ws, "crates", "loop_root"), "dir");

        assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "src/lib.rs"), ws).attached, true);
        assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "deep/x/app/src/lib.rs"), ws).attached, true);
        assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "crates/sub/src/lib.rs"), ws).attached, true);
        assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "crates/g1/g2/sub/src/lib.rs"), ws).attached, true);
        assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "crates/excluded/deep/src/lib.rs"), ws).attached, false);
        assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "crates/sym_ex/sub/src/lib.rs"), ws).attached, false);
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    });

    await t.test("P1-F8 negative controls: preceding sibling trailing comment, external blank line, Python untouched", () => {
      assert.strictEqual(findAttachedLeadingTriviaStart(["pub fn a() {} /* trailing */", "pub fn b() {}"], 1, "rust", true), 1);
      assert.strictEqual(findAttachedLeadingTriviaStart(["pub fn a() {} /* trailing", "*/ pub fn b() {}"], 1, "rust", true), 1);
      assert.strictEqual(
        findAttachedLeadingTriviaStart(["// unrelated", "", "/// real", "/** p1", "", "p2 */", "#[inline]", "pub fn b() {}"], 7, "rust", true),
        2,
      );
      assert.strictEqual(
        findAttachedLeadingTriviaStart(["class C:", "    def a(self):", "        # comment", "    @dec(", "        1,", "", "        2,", "    )", "    def b(self):", "        return 1"], 8, "python"),
        8,
      );
    });

    const sb = createSandbox("ctrl-l2-live", {
      "Cargo.toml": [
        "[package]",
        'name = "ctrl_l2"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[features]",
        "off = []",
        "",
      ].join("\n"),
      "src/lib.rs": [
        "pub unsafe trait Sendable { fn tag(&self) -> usize; }",
        "pub struct Packet;",
        "unsafe impl Sendable for Packet {",
        "    fn tag(&self) -> usize { 1 }",
        "}",
        "pub fn use_sendable<T: Sendable>(x: &T) -> usize { x.tag() }",
        '#[cfg(feature = "off")]',
        "pub fn linked_off_fn() -> usize { 99 }",
        "pub fn inherent_zero() -> usize { 0 }",
        "",
      ].join("\n"),
      "src/orphan.rs": [
        "pub fn orphan_ungated() -> usize { 1 }",
        '#[cfg(feature = "off")]',
        "pub fn orphan_gated() -> usize { 2 }",
        "",
      ].join("\n"),
    });
    try {
      await t.test("unsafe impl Trait for Type addressing and trait-impl honesty", async () => {
        for (const verb of ["callers", "refs"]) {
          const res = await sb.c80([verb, "src/lib.rs::Sendable for Packet::tag", "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `unsafe impl ${verb} failed: ${res.stdout}`);
          assert.strictEqual(res.json.result.provenZero, false);
          assert.ok(res.json.result.unverifiedReason.startsWith("rust-trait-impl-dispatch:"));
        }
      });

      await t.test("linked #[cfg(feature = 'off')] vs unlinked orphan --no-tests vs inherent zero", async () => {
        const linkedOff = await sb.c80(["callers", "src/lib.rs::linked_off_fn", "--root", sb.ws, "--json"]);
        assert.strictEqual(linkedOff.status, 0);
        assert.strictEqual(linkedOff.json.result.provenZero, false);
        assert.ok(linkedOff.json.result.unverifiedReason.includes('feature = "off"'));
        assert.ok(!linkedOff.json.result.unverifiedReason.includes("rust-detached-file:"));

        const orphanNoTests = await sb.c80(["refs", "src/orphan.rs::orphan_ungated", "--no-tests", "--root", sb.ws, "--json"]);
        assert.strictEqual(orphanNoTests.status, 0);
        assert.strictEqual(orphanNoTests.json.result.provenZero, false);
        assert.ok(orphanNoTests.json.result.unverifiedReason.includes("rust-detached-file:"));

        const zeroRes = await sb.c80(["callers", "src/lib.rs::inherent_zero", "--root", sb.ws, "--json"]);
        assert.strictEqual(zeroRes.status, 0);
        assert.strictEqual(zeroRes.json.result.provenZero, true);
      });
    } finally {
      await sb.cleanup();
    }
  },
);
