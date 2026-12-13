"use strict";

// Adversarial Verification Tests for Session 4G (`c80` v0.7.1) Phase 1 (Loop 3).
//
// Proves real defects P1c-F1..P1c-F3 surviving Loop 3 empirically against both
// exported `src/cli/*` modules (bundled in-process) and the real compiled
// `dist/c80.cjs` CLI (isolated `C80_RUNTIME_DIR`, `C80_AGENT_ID=v93-p1-l3-adv`,
// clean `c80 stop`, zero orphans), alongside verified Loop 3 controls.
//
// Run: SKIP_LIVE=1 node --test test/c80-v93-p1c-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;
const AGENT_ID = "v93-p1-l3-adv";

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
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-v93-p1c-adv-unit-"));
  const outFile = path.join(bundleDir, "bundle.cjs");
  esbuild.buildSync({
    stdin: {
      contents: [
        'export { computeSymbolBodySpan, findAttachedLeadingTriviaStart, findStrictLeadingTriviaStart } from "./src/cli/bodyCore.ts";',
        'export { extractAttachedDocSummary } from "./src/cli/outlineCore.ts";',
        'export { normalizeRustTypeExpr, parseRustImplSpec, parseRustTraitImplMemberSpec } from "./src/cli/addressing.ts";',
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
  const { initGit = true } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93p1c-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (files) writeFiles(ws, files);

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

// ============================================================================
// P1c-F1 [HIGH] (P1b-F2 / Invariant 3 & Sections 2B/3A):
// `normalizeRustTypeExpr` collapses single-colon + global path (`: ::`) into
// triple-colon `:::`, breaking `isValidRustTypeOrTraitExpr` / `parseRustImplSpec`
// and causing LIVE false `provenZero: true` in `c80 callers` & `c80 refs` plus
// exit-2 `not-found` addressing failures on valid compiling Rust impls such as
// `impl Handler for fn(x: ::core::num::NonZeroUsize) -> usize`.
// ============================================================================
test("P1c-F1 [HIGH] (Unit + Live Rust, P1b-F2 & Sections 2B/3A): normalizeRustTypeExpr MUST preserve `: ::` without corrupting into `:::`, preserving trait-impl honesty and addressing", async (t) => {
  const { normalizeRustTypeExpr, parseRustImplSpec, parseRustTraitImplMemberSpec } = loadCliModules();

  await t.test("unit: `: ::` in fn parameter type, generic bound, and assoc type bound", () => {
    assert.strictEqual(
      normalizeRustTypeExpr("fn(x: ::core::num::NonZeroUsize) -> ::core::option::Option<usize>"),
      "fn(x: ::core::num::NonZeroUsize) -> ::core::option::Option<usize>",
    );
    assert.strictEqual(
      normalizeRustTypeExpr("impl<T: ::core::fmt::Debug> ::core::fmt::Display for Wrapper<T>"),
      "impl<T: ::core::fmt::Debug> ::core::fmt::Display for Wrapper<T>",
    );
    assert.strictEqual(
      normalizeRustTypeExpr("::ext::Trait<Item: ::core::fmt::Debug>"),
      "::ext::Trait<Item: ::core::fmt::Debug>",
    );
    const parsed = parseRustImplSpec("impl Handler for fn(x: ::core::num::NonZeroUsize) -> usize");
    assert.ok(parsed !== undefined && parsed.isTraitImpl === true, `parseRustImplSpec returned ${JSON.stringify(parsed)}`);
    const member = parseRustTraitImplMemberSpec("Handler for fn(x: ::core::num::NonZeroUsize) -> usize::call");
    assert.ok(member !== undefined, "parseRustTraitImplMemberSpec returned undefined");
  });

  await t.test(
    "live Rust: c80 callers & c80 refs MUST NOT emit false provenZero: true and MUST address `Handler for fn(x: ::core::num::NonZeroUsize) -> usize::call`",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("p1cf1-colon-global", {
        "Cargo.toml": '[package]\nname = "p1cf1"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          "pub trait Handler {",
          "    fn call(&self) -> usize;",
          "}",
          "impl Handler for fn(x: ::core::num::NonZeroUsize) -> usize {",
          "    fn call(&self) -> usize { 1 }",
          "}",
          "pub fn dispatch<H: Handler>(h: &H) -> usize {",
          "    h.call()",
          "}",
          "",
        ].join("\n"),
      });
      try {
        const check = spawnSync("cargo", ["check", "--offline"], { cwd: sb.ws, encoding: "utf8", timeout: 60000 });
        assert.strictEqual(check.status, 0, `fixture must compile: ${check.stderr}`);

        for (const verb of ["callers", "refs"]) {
          const byLine = await sb.c80([verb, "src/lib.rs:5", "--root", sb.ws, "--json"]);
          assert.strictEqual(byLine.status, 0, `${verb} src/lib.rs:5 failed: ${byLine.stdout}`);
          assert.strictEqual(
            byLine.json.result.provenZero,
            false,
            `${verb} on trait-impl method inside fn(x: ::core::...) MUST NOT emit false provenZero: true: ${JSON.stringify(byLine.json.result)}`,
          );
          assert.ok(
            (byLine.json.result.unverifiedReason ?? "").startsWith("rust-trait-impl-dispatch:"),
            `${verb} missing rust-trait-impl-dispatch reason: ${JSON.stringify(byLine.json.result)}`,
          );
        }

        for (const verb of ["callers", "refs", "body"]) {
          const bySym = await sb.c80([
            verb,
            "src/lib.rs::Handler for fn(x: ::core::num::NonZeroUsize) -> usize::call",
            "--root",
            sb.ws,
            "--json",
          ]);
          assert.strictEqual(
            bySym.status,
            0,
            `${verb} addressing fn(x: ::core::...) trait-impl member MUST succeed: ${bySym.stdout}`,
          );
        }
      } finally {
        await sb.cleanup();
      }
    },
  );
});

// ============================================================================
// P1c-F2 [HIGH] (P1b-F4 / Section 1B):
// `extractAttachedDocSummary` scans `triviaStart0 .. defLine0 - 1` for raw
// `trimmed.startsWith("/**")` without skipping attribute/decorator string
// literals or outer non-doc `/* ... */` comments. Combined with
// `allowCloseOnLimitLine = true`, a `/**` line inside a multi-line Rust
// attribute string or TS decorator template literal closing on `defLine0`
// causes `c80 outline` to extract raw declaration & function-body code up to
// an inline body `*/` as `sym.doc`!
// ============================================================================
test("P1c-F2 [HIGH] (Unit + Live Rust, P1b-F4 & Section 1B): outline MUST NEVER leak declaration/body code or non-doc comments as doc summary", async (t) => {
  const { extractAttachedDocSummary } = loadCliModules();

  await t.test("unit (Rust + TS): multi-line attr/decorator string containing `/**` MUST NOT leak code on defLine0, and non-doc `/* ... */` containing `/**` MUST NOT emit doc", () => {
    const rsAttr = ['#[deprecated(note = "', "/**", '")] pub fn f() -> i32 { /* body */ 1 }'];
    assert.strictEqual(
      extractAttachedDocSummary(rsAttr, 2, 2, "rust"),
      undefined,
      "Rust attr string containing `/**` leaked declaration/body code on defLine0",
    );

    const tsDec = ["@Dec(`", "/**", "`) export function f() { /* body */ return 1; }"];
    assert.strictEqual(
      extractAttachedDocSummary(tsDec, 2, 2, "typescript"),
      undefined,
      "TS decorator template containing `/**` leaked declaration/body code on defLine0",
    );

    const rsNonDoc = ["/* non-doc", "/** nested fake doc */", "*/", "pub fn f() -> i32 { 1 }"];
    assert.strictEqual(
      extractAttachedDocSummary(rsNonDoc, 3, 3, "rust"),
      undefined,
      "Rust `/** ... */` nested inside non-doc `/* ... */` MUST NOT emit doc",
    );

    const tsNonDoc = ["/* regular comment", "/**", " * Not JSDoc */ export function f() { return 1; }"];
    assert.strictEqual(
      extractAttachedDocSummary(tsNonDoc, 2, 2, "typescript"),
      undefined,
      "TS `/**` inside regular `/* ... */` MUST NOT emit doc",
    );
  });

  await t.test(
    "live Rust: c80 outline MUST NOT leak declaration/body code from attr string or emit doc from non-doc `/* ... */`",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("p1cf2-outline-leak", {
        "Cargo.toml": '[package]\nname = "p1cf2"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          '#[deprecated(note = "',
          "/**",
          '")] pub fn attr_fake_doc() -> i32 { /* body */ 1 }',
          "",
          "/* regular non-doc comment",
          "/** nested fake doc */",
          "*/",
          "pub fn regular_nested_fake() -> i32 { 2 }",
          "",
          "pub fn inline_body_doc() -> i32 { /** not leading */ 3 }",
          "",
        ].join("\n"),
      });
      try {
        const check = spawnSync("cargo", ["check", "--offline"], { cwd: sb.ws, encoding: "utf8", timeout: 60000 });
        assert.strictEqual(check.status, 0, `fixture must compile: ${check.stderr}`);

        const out = await sb.c80(["outline", "src/lib.rs", "--root", sb.ws, "--json"]);
        assert.strictEqual(out.status, 0, `outline failed: ${out.stdout}`);
        const byName = new Map(out.json.result.symbols.map((s) => [s.name, s]));

        assert.strictEqual(
          byName.get("attr_fake_doc")?.doc,
          undefined,
          `c80 outline leaked Rust declaration/body code as doc: ${JSON.stringify(byName.get("attr_fake_doc"))}`,
        );
        assert.strictEqual(
          byName.get("regular_nested_fake")?.doc,
          undefined,
          `c80 outline emitted doc from non-doc /* ... */: ${JSON.stringify(byName.get("regular_nested_fake"))}`,
        );
        assert.strictEqual(
          byName.get("inline_body_doc")?.doc,
          undefined,
          `inline body comment must never be extracted: ${JSON.stringify(byName.get("inline_body_doc"))}`,
        );
      } finally {
        await sb.cleanup();
      }
    },
  );
});

// ============================================================================
// VERIFIED LOOP 3 CONTROLS (P1b-F1, P1b-F2 controls, P1b-F3, P1b-F5, P1b-F6)
// ============================================================================
test("CONTROLS-L3 (Unit + Live Rust): P1b-F1 nested/deep/super/r# traits, P1b-F2 controls, P1b-F3 globs/symlinks/.., P1b-F5 ASI non-leakage, P1b-F6 --no-doc", async (t) => {
  const { normalizeRustTypeExpr, checkRustFileCargoMembership, findAttachedLeadingTriviaStart, computeSymbolBodySpan } =
    loadCliModules();

  await t.test("P1b-F2 controls: impl<T>, for<'a>, <T as Trait>, Vec<T>, &'a, ->, <T>", () => {
    assert.strictEqual(normalizeRustTypeExpr("impl<T> ::ext::Trait"), "impl<T> ::ext::Trait");
    assert.strictEqual(normalizeRustTypeExpr("for<'a> ::ext::Trait"), "for<'a> ::ext::Trait");
    assert.strictEqual(normalizeRustTypeExpr("<T as Trait> ::Assoc"), "<T as Trait>::Assoc");
    assert.strictEqual(normalizeRustTypeExpr("impl Foo for <T as Trait> ::Assoc"), "impl Foo for <T as Trait>::Assoc");
    assert.strictEqual(normalizeRustTypeExpr("Vec<T> ::new"), "Vec<T>::new");
    assert.strictEqual(normalizeRustTypeExpr("&'a ::ext::Type"), "&'a ::ext::Type");
    assert.strictEqual(normalizeRustTypeExpr("fn() -> ::ext::Out"), "fn() -> ::ext::Out");
    assert.strictEqual(normalizeRustTypeExpr("impl Foo for <T> ::Assoc"), "impl Foo for <T>::Assoc");
  });

  await t.test("P1b-F3 controls: crates/build, crates/dist, target/, .git/, **, symlinks, ..", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p1c-ctrl3-"));
    try {
      const ws = path.join(base, "ws");
      const sibling = path.join(base, "sibling_crate");
      const symTarget = path.join(base, "sym_member");
      writeFiles(sibling, {
        "Cargo.toml": '[package]\nname = "sib"\nversion = "0.1.0"\n',
        "src/lib.rs": "pub fn s() {}\n",
      });
      writeFiles(symTarget, {
        "Cargo.toml": '[package]\nname = "symm"\nversion = "0.1.0"\n',
        "src/lib.rs": "pub fn m() {}\n",
      });
      writeFiles(ws, {
        "Cargo.toml": '[workspace]\nmembers = ["crates/*", "deep/**", "../sibling_crate"]\n',
        "crates/build/Cargo.toml": '[package]\nname = "cb"\nversion = "0.1.0"\n',
        "crates/build/src/lib.rs": "pub fn b() {}\n",
        "crates/dist/Cargo.toml": '[package]\nname = "cd"\nversion = "0.1.0"\n',
        "crates/dist/src/lib.rs": "pub fn d() {}\n",
        "crates/target/Cargo.toml": '[package]\nname = "ct"\nversion = "0.1.0"\n',
        "crates/target/src/lib.rs": "pub fn t() {}\n",
        "deep/sub/dist/Cargo.toml": '[package]\nname = "dsd"\nversion = "0.1.0"\n',
        "deep/sub/dist/src/lib.rs": "pub fn dsd() {}\n",
        "deep/.git/fake/Cargo.toml": '[package]\nname = "dg"\nversion = "0.1.0"\n',
        "deep/.git/fake/src/lib.rs": "pub fn dg() {}\n",
      });
      fs.symlinkSync(symTarget, path.join(ws, "crates", "linked"), "dir");
      fs.symlinkSync(ws, path.join(ws, "deep", "cycle"), "dir");

      assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "crates/build/src/lib.rs"), ws).attached, true);
      assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "crates/dist/src/lib.rs"), ws).attached, true);
      assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "crates/linked/src/lib.rs"), ws).attached, true);
      assert.strictEqual(checkRustFileCargoMembership(path.join(sibling, "src/lib.rs"), ws).attached, true);
      assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "deep/sub/dist/src/lib.rs"), ws).attached, true);
      assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "crates/target/src/lib.rs"), ws).attached, false);
      assert.strictEqual(checkRustFileCargoMembership(path.join(ws, "deep/.git/fake/src/lib.rs"), ws).attached, false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await t.test("P1b-F5 controls: preceding ASI/Go/TS/JS code ending in `)` or `]` never over-attaches", () => {
    assert.strictEqual(findAttachedLeadingTriviaStart(["const x = foo()", "function bar() {}"], 1, "typescript", true), 1);
    assert.strictEqual(findAttachedLeadingTriviaStart(["const a = [1, 2]", "function bar() {}"], 1, "typescript", true), 1);
    assert.strictEqual(
      findAttachedLeadingTriviaStart(["// prev", "const a = [1, 2]", "/** doc */", "function bar() {}"], 3, "typescript", true),
      2,
    );
    assert.strictEqual(
      findAttachedLeadingTriviaStart(["class C {", "  a = [", "    1", "  ]", "  @Inner", "  b() {}", "}"], 5, "typescript", true),
      4,
    );
    assert.strictEqual(findAttachedLeadingTriviaStart(["// prev", "var x = foo()", "func B() {}"], 2, "go", true), 2);
  });

  await t.test("P1b-F6 controls: skipLeadingDocComments nested Rust, */ #[inline], */ /* second */, /// + /**, single-line, Python #", () => {
    const run = (lines, defLine, lang) =>
      computeSymbolBodySpan(lines, {
        symbol: "f",
        defLine,
        rangeStartLine: defLine,
        rangeEndLine: defLine,
        isCallable: true,
        languageId: lang,
        noDoc: true,
        maxLines: 0,
      }).startLine;
    assert.strictEqual(run(["/** outer", " * /*/", " * in", " */", " * out", " */", "#[inline]", "pub fn f() {}"], 8, "rust"), 7);
    assert.strictEqual(run(["/**", " * d", " */ #[inline]", "pub fn f() {}"], 4, "rust"), 3);
    assert.strictEqual(run(["/**", " * d1", " */ /* d2 */", "#[inline]", "pub fn f() {}"], 5, "rust"), 4);
    assert.strictEqual(run(["/* not doc */", "#[inline]", "pub fn f() {}"], 3, "rust"), 2);
    assert.strictEqual(run(["/// a", "/**", " * b", " */", "#[inline]", "pub fn f() {}"], 6, "rust"), 5);
    assert.strictEqual(run(["/** single */ pub fn f() {}"], 1, "rust"), 1);
    assert.strictEqual(run(["# py doc", "@dec", "def f():", "    pass"], 3, "python"), 2);
  });

  await t.test(
    "P1b-F1 live Rust controls: deeply nested a::b::Deep, super::b::Deep, double super::super::Top, generic trait, r#type mod",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("p1c-ctrl1-traits", {
        "Cargo.toml": '[package]\nname = "ctrl1"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          "pub trait Top { fn ping(&self) -> usize; }",
          "pub mod a {",
          "    pub trait Top { fn ping(&self) -> usize; }",
          "    pub mod b { pub trait Deep { fn go(&self) -> usize; } }",
          "    pub mod c {",
          "        pub struct S;",
          "        impl super::b::Deep for S { fn go(&self) -> usize { 1 } }",
          "        impl super::super::Top for S { fn ping(&self) -> usize { 2 } }",
          "    }",
          "}",
          "pub mod b { pub trait Deep { fn go(&self) -> usize; } }",
          "pub mod r#type { pub trait Worker { fn run(&self) -> usize; } }",
          "pub struct RootS;",
          "impl a::b::Deep for RootS { fn go(&self) -> usize { 3 } }",
          "impl r#type::Worker for RootS { fn run(&self) -> usize { 4 } }",
          "pub fn c1<T: Top>(x: &T) -> usize { x.ping() }",
          "pub fn c2<T: a::b::Deep>(x: &T) -> usize { x.go() }",
          "pub fn c3<T: r#type::Worker>(x: &T) -> usize { x.run() }",
          "",
        ].join("\n"),
      });
      try {
        const cases = [
          ["src/lib.rs::a::b::Deep for RootS::go", 4],
          ["src/lib.rs:7", 4],
          ["src/lib.rs:8", 1],
          ["src/lib.rs:15", 12],
        ];
        for (const [target, wantLine] of cases) {
          const res = await sb.c80(["callers", target, "--root", sb.ws, "--json"]);
          assert.strictEqual(res.status, 0, `${target} failed: ${res.stdout}`);
          assert.strictEqual(res.json.result.provenZero, false);
          const m = /query the trait method instead:\s*c80 callers\s+(.+)$/.exec(res.json.result.unverifiedReason ?? "");
          assert.ok(m !== null, `${target}: missing advice`);
          const follow = await sb.c80(["callers", ...m[1].trim().split(/\s+/), "--root", sb.ws, "--json"]);
          assert.strictEqual(follow.status, 0, `${target} follow failed: ${follow.stdout}`);
          assert.strictEqual(follow.json.result.line, wantLine);
        }
      } finally {
        await sb.cleanup();
      }
    },
  );
});
