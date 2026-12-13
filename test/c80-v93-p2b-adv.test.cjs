"use strict";

// Adversarial Review Suite for Session 4G (`c80` v0.7.1) Phase 2 (Loop 2).
//
// Empirically proves real defects P2b-F1..P2b-F5 against BOTH bundled `src/cli/*`
// modules AND the compiled `dist/c80.cjs` CLI (isolated `C80_RUNTIME_DIR`,
// `C80_AGENT_ID=v93-p2-l2-adv`, clean `c80 stop`, zero orphan processes),
// alongside verified controls for all 7 Loop 2 fixes (`P2-F1`..`P2-F7`).
//
// Run: C80_AGENT_ID=v93-p2-l2-adv SKIP_LIVE=1 node --test test/c80-v93-p2b-adv.test.cjs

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
const AGENT_ID = "v93-p2-l2-adv";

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
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-v93-p2b-adv-unit-"));
  const outFile = path.join(bundleDir, "bundle.cjs");
  esbuild.buildSync({
    stdin: {
      contents: [
        'export { normalizeRustTypeExpr, parseRustImplSpec, parseRustTraitImplMemberSpec, preferWorkspaceScopeCandidates } from "./src/cli/addressing.ts";',
        'export { computeSymbolBodySpan, findAttachedLeadingTriviaStart, collectLeadingTriviaComments } from "./src/cli/bodyCore.ts";',
        'export { extractAttachedDocSummary, collectOutlineDirectoryFiles } from "./src/cli/outlineCore.ts";',
        'export { cargoManifestNeedsUnlockedMetadata, rustAnalyzerInitOptionsFor, languagesAtRoot, discoverWorkspaceLanguages, rustProjectRoot, MAX_AUTO_RUST_ROOTS } from "./src/cli/projectPool.ts";',
        'export { applyCallersBudget, applyBatchCallersBudget, formatCallersText, formatBatchCallersOmittedFooter, maxBytesForCallersBudget, DEFAULT_CALLERS_BUDGET, CALLERS_SHELL_SAFE_BYTES } from "./src/cli/callersCore.ts";',
        'export { buildBatchCallersOutcome } from "./src/cli/commands/callers.ts";',
        'export { discoverCargoOptionalFeatures, scanInactiveRustFeatureCandidates, inactiveFeatureWarningsFor } from "./src/cli/rustFeatures.ts";',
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
    GOPROXY: "off",
    GOWORK: "off",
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
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93p2badv-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (linkTs) {
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(ws, "node_modules"), "dir");
  }
  if (files) writeFiles(ws, files);

  const stopRoots = new Set([canon(ws)]);
  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    daemonPids: new Set(),
    childPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      const rootIdx = args.indexOf("--root");
      if (rootIdx >= 0 && typeof args[rootIdx + 1] === "string") {
        stopRoots.add(canon(path.resolve(callOpts.cwd ?? this.ws, args[rootIdx + 1])));
      }
      const res = await runC80(args, {
        cwd: callOpts.cwd ?? this.ws,
        runtimeDir: this.runtimeDir,
        envExtra: callOpts.envExtra,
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
        for (const r of stopRoots) {
          if (fs.existsSync(r)) {
            await runC80(["stop", "--root", r, "--json"], {
              cwd: fs.existsSync(this.ws) ? this.ws : REPO_ROOT,
              runtimeDir: this.runtimeDir,
              timeoutMs: 30000,
            }).catch(() => {});
          }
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
// P2b-F1 [HIGH] (P2-F2 / Section 4B & Invariant 4 — `src/cli/projectPool.ts`):
//   1a. `parseTomlTableHeader` / `cargoTomlTextHasWorkspaceSection` /
//       `cargoManifestNeedsUnlockedMetadata` do not track multi-line TOML array
//       bracket depth, mistaking valid `[package.metadata.*]` nested arrays
//       like `groups = [\n  ["workspace"]\n]` or `["replace"]` for top-level
//       table headers! Corrupts `rustProjectRoot` and drops `--locked` on
//       standalone lockless crates!
//   1b. `cargoManifestNeedsUnlockedMetadata` misses valid Cargo inline-table
//       dependency maps (`dependencies = { dep = { path = "../dep" } }`,
//       `[patch] crates-io = { dep = { path = "../dep" } }`,
//       `[target.'cfg(unix)'] dependencies = { dep = { path = "../dep" } }`),
//       passing `--locked` on lockless crates and breaking live `c80 shape`!
// ============================================================================
test("P2b-F1 [HIGH] (Unit + Live Rust, Section 4B & Invariant 4): Cargo.toml parser MUST ignore nested arrays in [package.metadata.*] and detect inline-table dependency maps", async (t) => {
  const { cargoManifestNeedsUnlockedMetadata, rustAnalyzerInitOptionsFor, rustProjectRoot } = loadCliModules();

  await t.test("P2b-F1a unit: nested array `[\"workspace\"]` / `[\"replace\"]` in `[package.metadata.*]` MUST NOT spoof `[workspace]` or drop `--locked`", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2b-f1a-"));
    try {
      const outer = path.join(dir, "meta-ws");
      const inner = path.join(outer, "sub");
      writeFiles(outer, {
        "Cargo.toml": [
          "[package]",
          'name = "meta_ws"',
          'version = "0.1.0"',
          'edition = "2021"',
          "",
          "[package.metadata.ci]",
          "groups = [",
          '  ["workspace"]',
          "]",
          "",
        ].join("\n"),
        "src/lib.rs": "pub fn ok() {}\n",
        "sub/Cargo.toml": '[package]\nname = "sub"\nversion = "0.1.0"\nedition = "2021"\n',
        "sub/src/lib.rs": "pub fn sub_fn() {}\n",
      });
      if (HAS_RUST) {
        const meta = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--offline"], {
          cwd: outer,
          encoding: "utf8",
        });
        assert.strictEqual(meta.status, 0, `rig sanity: cargo metadata must accept valid [package.metadata.ci]: ${meta.stderr}`);
      }
      assert.strictEqual(
        canon(rustProjectRoot(inner)),
        canon(inner),
        'rustProjectRoot MUST NOT mistake nested array `["workspace"]` inside `[package.metadata.ci]` for a `[workspace]` root',
      );
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(outer),
        false,
        'cargoManifestNeedsUnlockedMetadata MUST NOT mistake nested array `["workspace"]` inside `[package.metadata.ci]` for `[workspace]`',
      );
      assert.deepStrictEqual(
        rustAnalyzerInitOptionsFor(outer).cargo?.extraArgs,
        ["--locked"],
        "standalone lockless crate with [package.metadata.ci] nested array MUST keep --locked",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test("P2b-F1b unit: inline-table dependency maps (`dependencies = { dep = { path = ... } }`, `[patch] crates-io = { ... }`, `[target.'cfg(unix)'] dependencies = { ... }`) MUST return true", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2b-f1b-unit-"));
    try {
      const mk = (name, toml) => {
        const d = path.join(dir, name);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "Cargo.toml"), toml, "utf8");
        return d;
      };
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(
          mk("root-inline", 'dependencies = { my_dep = { path = "../dep" } }\n[package]\nname = "a"\n'),
        ),
        true,
        "root `dependencies = { my_dep = { path = ... } }` MUST return true",
      );
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(
          mk("patch-inline-src", '[package]\nname = "a"\n[patch]\ncrates-io = { my_dep = { path = "../dep" } }\n'),
        ),
        true,
        "[patch] `crates-io = { my_dep = { path = ... } }` MUST return true",
      );
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(
          mk("target-inline", '[package]\nname = "a"\n[target.\'cfg(unix)\']\ndependencies = { my_dep = { path = "../dep" } }\n'),
        ),
        true,
        "[target.'cfg(unix)'] `dependencies = { my_dep = { path = ... } }` MUST return true",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "P2b-F1b live Rust: lockless crate with root `dependencies = { my_inline_dep = { path = \"../dep\" } }` MUST resolve InlineDepCfg in c80 shape",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("p2b-f1b-live", {
        "dep/Cargo.toml": '[package]\nname = "my_inline_dep"\nversion = "0.1.0"\nedition = "2021"\n',
        "dep/src/lib.rs": "pub struct InlineDepCfg { pub port: u16 }\n",
        "app/Cargo.toml": [
          'dependencies = { my_inline_dep = { path = "../dep" } }',
          "[package]",
          'name = "app"',
          'version = "0.1.0"',
          'edition = "2021"',
          "",
        ].join("\n"),
        "app/src/lib.rs": "pub use my_inline_dep::InlineDepCfg;\npub fn p(c: InlineDepCfg) -> u16 { c.port }\n",
      });
      try {
        const appDir = path.join(sb.ws, "app");
        const meta = spawnSync("cargo", ["metadata", "--format-version", "1", "--offline"], {
          cwd: appDir,
          encoding: "utf8",
          timeout: 60000,
        });
        assert.strictEqual(meta.status, 0, `rig sanity: cargo metadata must accept root inline dependencies table: ${meta.stderr}`);
        fs.rmSync(path.join(appDir, "Cargo.lock"), { force: true });

        const sh = await sb.c80(["shape", "InlineDepCfg", "--lang", "rs", "--root", appDir, "--wait-ready", "20000", "--json"]);
        assert.strictEqual(
          sh.status,
          0,
          `c80 shape failed on lockless crate with inline-table dependencies map (passed --locked wrongly): ${sh.stdout}`,
        );
        assert.ok(sh.json.result.block.includes("port"));
      } finally {
        await sb.cleanup();
      }
    },
  );
});

// ============================================================================
// P2b-F2 [MEDIUM] (P2-F3 / Section 5 — `src/cli/commands/callers.ts:850-861`):
// `callersBatch` runs `inactiveFeatureWarningsFor` BEFORE
// `applyBatchCallersBudget`, so when batch budgeting trims an item's
// `inactiveCfgCandidates` (e.g. from 11 -> 0 or 12 -> 3), `meta.warnings`
// emits a STALE shown count (`(11 shown)`) that directly contradicts
// `result.results[0].result.inactiveCfgCandidates` (`0`) and `unverifiedReason`
// (`0 of 12`)!
// ============================================================================
test(
  "P2b-F2 [MEDIUM] (Live Rust, Section 5): callersBatch MUST compute inactiveFeatureWarningsFor AFTER applyBatchCallersBudget so meta.warnings matches trimmed shown count",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const fa = [];
    const fb = [];
    const activeCallers = [];
    for (let i = 0; i < 6; i++) {
      fa.push(
        '#[cfg(feature = "feat_alpha")]',
        `pub fn alpha_call_${i}() -> usize {`,
        `    let a = "${"x".repeat(80)}";`,
        "    target_fn() + a.len()",
        "}",
        "",
      );
      fb.push(
        '#[cfg(feature = "feat_beta")]',
        `pub fn beta_call_${i}() -> usize {`,
        `    let b = "${"y".repeat(80)}";`,
        "    target_fn() + b.len()",
        "}",
        "",
      );
    }
    for (let i = 0; i < 14; i++) {
      activeCallers.push(`pub fn busy_caller_${i}() -> usize { busy_fn() + ${i} }`);
    }
    const sb = createSandbox("p2b-f2-batch-warn", {
      "Cargo.toml":
        '[package]\nname = "inact_batch"\nversion = "0.1.0"\nedition = "2021"\n[features]\nfeat_alpha = []\nfeat_beta = []\n',
      "src/lib.rs": [
        "pub mod alpha;",
        "pub mod beta;",
        "pub fn target_fn() -> usize { 1 }",
        "pub fn busy_fn() -> usize { 2 }",
        ...activeCallers,
        "",
      ].join("\n"),
      "src/alpha.rs": `use crate::target_fn;\n${fa.join("\n")}`,
      "src/beta.rs": `use crate::target_fn;\n${fb.join("\n")}`,
    });
    try {
      spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: sb.ws, encoding: "utf8", timeout: 60000 });

      const batch = await sb.c80([
        "callers",
        "src/lib.rs::target_fn",
        "src/lib.rs::busy_fn",
        "--usages",
        "--context",
        "2",
        "--budget",
        "260",
        "--root",
        sb.ws,
        "--json",
      ]);
      assert.strictEqual(batch.status, 0, batch.stdout);
      const b0 = batch.json.result.results[0].result;
      const batchShown = (b0.inactiveCfgCandidates || []).length;
      assert.ok(batchShown < 12, `rig sanity: expected batch to trim target_fn below 12, got ${batchShown}`);
      assert.ok(
        (b0.unverifiedReason || "").includes(`${batchShown} of 12`),
        `batch item unverifiedReason must say ${batchShown} of 12, got ${JSON.stringify(b0.unverifiedReason)}`,
      );
      const batchWarn = (batch.json.meta.warnings || []).join("\n");
      const expectedFrag = batchShown > 0 ? `(${batchShown} shown)` : `0 of 12`;
      assert.ok(
        batchWarn.includes(expectedFrag) && batchWarn.includes("feat_alpha") && batchWarn.includes("feat_beta"),
        `callersBatch meta.warnings is STALE (computed before applyBatchCallersBudget): result shows ${batchShown} of 12, expected "${expectedFrag}" + both features in warnings, got: ${JSON.stringify(batch.json.meta.warnings)}`,
      );
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P2b-F4 [HIGH] (P2-F5 / Section 1B — `src/cli/bodyCore.ts:379-534, 697-704`):
// `scanLeadingTrivia` on valid `tsc --noEmit`-passing TypeScript decorators:
//   4a. Zero regex-literal handling inside decorators / `${...}` interpolations
//       -> `@Dec(\`${/`/.test("a")}\`)` drops real JSDoc & decorator in `outline`
//       and `body`, and `@Dec(\`${/[}\`))//]/.test("a")}\n/** FAKE */\n\`)`
//       LEAKS `"FAKE REGEX DOC"` as `sym.doc` in `c80 outline`!
//   4b. Line 697-704 unconditionally resets `literal = undefined` at newline
//       even when a TS/JS single- or double-quoted string ends with a `\` line
//       continuation -> `@Dec("hello \\\n) world")` drops real JSDoc & decorator
//       and `@Dec("hello \\\n) // \\\n/** FAKE CONT DOC */ // \\\n")` LEAKS
//       `"FAKE CONT DOC"` as `sym.doc` in `c80 outline`!
// ============================================================================
test("P2b-F4 [HIGH] (Unit + Live TS, Section 1B): scanLeadingTrivia MUST handle TS regex literals inside `${...}` and `\\` line-continued decorator strings", async (t) => {
  const { extractAttachedDocSummary, findAttachedLeadingTriviaStart } = loadCliModules();

  await t.test("P2b-F4a unit: regex literal inside TS decorator `${...}` MUST NOT drop real JSDoc/decorator or leak FAKE DOC", () => {
    const tsRegexDrop = [
      "/** Real regex JSDoc */",
      '@Dec(`${/`/.test("a")}`)',
      "export function regexDrop() { return 1; }",
    ];
    assert.strictEqual(
      findAttachedLeadingTriviaStart(tsRegexDrop, 2, "typescript", true),
      0,
      'regex `/`/ inside `${...}` dropped real JSDoc & decorator',
    );
    assert.strictEqual(extractAttachedDocSummary(tsRegexDrop, 2, 2, "typescript"), "Real regex JSDoc");

    const tsRegexLeak = [
      '@Dec(`${/[}`))//]/.test("a")}',
      "/** FAKE REGEX DOC */",
      "`) export function regexLeak() { return 2; }",
    ];
    assert.strictEqual(
      extractAttachedDocSummary(tsRegexLeak, 2, 2, "typescript"),
      undefined,
      "regex `/[}`))//]/` inside `${...}` leaked FAKE REGEX DOC",
    );
  });

  await t.test("P2b-F4a live TS (tsc --noEmit verified): c80 outline & body MUST preserve real JSDoc/decorator and never leak FAKE REGEX DOC", async () => {
    const sb = createSandbox(
      "p2b-f4a-regex",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            strict: true,
            noEmit: true,
            experimentalDecorators: true,
          },
          include: ["src"],
        }),
        "src/dec.ts": [
          "function Dec(_s: string) { return (_t: unknown, _k?: string, _d?: PropertyDescriptor) => {}; }",
          "export class C {",
          "  /** Real regex JSDoc */",
          '  @Dec(`${/`/.test("a")}`)',
          "  regexDrop() { return 1; }",
          "",
          '  @Dec(`${/[}`))//]/.test("a")}',
          "  /** FAKE REGEX DOC */",
          "  `) regexLeak() { return 2; }",
          "}",
          "",
        ].join("\n"),
      },
      { linkTs: true },
    );
    try {
      const tsc = spawnSync(path.join(NODE_BIN, "tsc"), ["--noEmit"], { cwd: sb.ws, encoding: "utf8", timeout: 30000 });
      assert.strictEqual(tsc.status, 0, `fixture must compile cleanly with tsc: ${tsc.stdout}\n${tsc.stderr}`);

      const out = await sb.c80(["outline", "src/dec.ts", "--root", sb.ws, "--json"]);
      assert.strictEqual(out.status, 0, out.stdout);
      const allSyms = (out.json.result.symbols || []).flatMap((s) => [s, ...(s.children || [])]);
      const byName = new Map(allSyms.map((s) => [s.name, s]));

      assert.strictEqual(
        byName.get("regexDrop")?.doc,
        "Real regex JSDoc",
        `c80 outline dropped Real regex JSDoc: ${JSON.stringify(byName.get("regexDrop"))}`,
      );
      assert.strictEqual(
        byName.get("regexLeak")?.doc,
        undefined,
        `c80 outline leaked FAKE REGEX DOC from template literal: ${JSON.stringify(byName.get("regexLeak"))}`,
      );

      const body = await sb.c80(["body", "src/dec.ts::C.regexDrop", "--root", sb.ws, "--json"]);
      assert.strictEqual(body.status, 0, body.stdout);
      assert.strictEqual(body.json.result.startLine, 3, `c80 body dropped JSDoc/decorator (got startLine ${body.json.result.startLine})`);
    } finally {
      await sb.cleanup();
    }
  });

  await t.test("P2b-F4b unit: backslash line-continued string inside TS decorator MUST NOT drop real JSDoc/decorator or leak FAKE DOC", () => {
    const tsContDrop = [
      "/** Real continuation JSDoc */",
      '@Dec("hello \\',
      ') world")',
      "export function contDrop() { return 1; }",
    ];
    assert.strictEqual(
      findAttachedLeadingTriviaStart(tsContDrop, 3, "typescript", true),
      0,
      "backslash-continued TS string dropped real JSDoc & decorator",
    );
    assert.strictEqual(extractAttachedDocSummary(tsContDrop, 3, 3, "typescript"), "Real continuation JSDoc");

    const tsContLeak = [
      '@Dec("hello \\',
      ") // \\",
      "/** FAKE CONT DOC */ // \\",
      '") export function contLeak() { return 2; }',
    ];
    assert.strictEqual(
      extractAttachedDocSummary(tsContLeak, 3, 3, "typescript"),
      undefined,
      "backslash-continued TS string leaked FAKE CONT DOC",
    );
  });

  await t.test("P2b-F4b live TS (tsc --noEmit verified): c80 outline & body MUST preserve real JSDoc/decorator and never leak FAKE CONT DOC", async () => {
    const sb = createSandbox(
      "p2b-f4b-cont",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            strict: true,
            noEmit: true,
            experimentalDecorators: true,
          },
          include: ["src"],
        }),
        "src/cont.ts": [
          "function Dec(_s: string) { return (_t: unknown, _k?: string, _d?: PropertyDescriptor) => {}; }",
          "export class C {",
          "  /** Real continuation JSDoc */",
          '  @Dec("hello \\',
          '  ) world")',
          "  contDrop() { return 1; }",
          "",
          '  @Dec("hello \\',
          "  ) // \\",
          "  /** FAKE CONT DOC */ // \\",
          '  ") contLeak() { return 2; }',
          "}",
          "",
        ].join("\n"),
      },
      { linkTs: true },
    );
    try {
      const tsc = spawnSync(path.join(NODE_BIN, "tsc"), ["--noEmit"], { cwd: sb.ws, encoding: "utf8", timeout: 30000 });
      assert.strictEqual(tsc.status, 0, `fixture must compile cleanly with tsc: ${tsc.stdout}\n${tsc.stderr}`);

      const out = await sb.c80(["outline", "src/cont.ts", "--root", sb.ws, "--json"]);
      assert.strictEqual(out.status, 0, out.stdout);
      const allSyms = (out.json.result.symbols || []).flatMap((s) => [s, ...(s.children || [])]);
      const byName = new Map(allSyms.map((s) => [s.name, s]));

      assert.strictEqual(
        byName.get("contDrop")?.doc,
        "Real continuation JSDoc",
        `c80 outline dropped Real continuation JSDoc: ${JSON.stringify(byName.get("contDrop"))}`,
      );
      assert.strictEqual(
        byName.get("contLeak")?.doc,
        undefined,
        `c80 outline leaked FAKE CONT DOC from continued string: ${JSON.stringify(byName.get("contLeak"))}`,
      );
    } finally {
      await sb.cleanup();
    }
  });
});

// ============================================================================
// P2b-F5 [HIGH] (P2-F7 & Section 3A / Invariant 3 — `src/cli/addressing.ts:3298,
// 3369, 3858`):
//   5a. `stripTrailingRustWhereAndBrace` (:3298) and
//       `parseRustTraitImplMemberSpec` (:3858) treat `#` as a keyword boundary
//       before `where`, chopping `impl r#where::Ping for S` into `impl r#`
//       (`isTraitImpl: false`!) and rejecting `r#where::Ping for S::ping` /
//       `Ping for r#where::S::ping`!
//       LIVE RUST EPISTEMIC HONESTY LEAK: `c80 callers` & `c80 refs` on
//       `fn ping` inside `impl r#where::Ping for S` emit FALSE `provenZero: true`
//       even when dispatched via `&dyn r#where::Ping`!
//   5b. `containsTopLevelRustAs` (:3369) treats `#` as a keyword boundary
//       before `as`, corrupting `normalizeRustTypeExpr("impl<T: r#as::Bound> ::ext::Trait")`
//       into `"impl<T: r#as::Bound>::ext::Trait"`.
// ============================================================================
test("P2b-F5 [HIGH] (Unit + Live Rust, P2-F7 & Section 3A Epistemic Honesty): raw identifiers `r#where` & `r#as` MUST NOT break impl parsing, trait-impl member addressing, or provenZero honesty", async (t) => {
  const { normalizeRustTypeExpr, parseRustImplSpec, parseRustTraitImplMemberSpec } = loadCliModules();

  await t.test("P2b-F5a unit: parseRustImplSpec & parseRustTraitImplMemberSpec MUST handle `r#where` without truncating at `where`", () => {
    const p1 = parseRustImplSpec("impl r#where::Ping for S");
    assert.ok(
      p1 !== undefined && p1.isTraitImpl === true && p1.traitPath === "r#where::Ping",
      `parseRustImplSpec corrupted impl r#where::Ping for S: ${JSON.stringify(p1)}`,
    );

    const p2 = parseRustImplSpec("impl Ping for r#where::S");
    assert.ok(
      p2 !== undefined && p2.isTraitImpl === true && p2.targetPath === "r#where::S",
      `parseRustImplSpec corrupted impl Ping for r#where::S: ${JSON.stringify(p2)}`,
    );

    const m1 = parseRustTraitImplMemberSpec("r#where::Ping for S::ping");
    assert.ok(m1 !== undefined && m1.memberName === "ping", `parseRustTraitImplMemberSpec failed: ${JSON.stringify(m1)}`);

    const m2 = parseRustTraitImplMemberSpec("Ping for r#where::S::ping");
    assert.ok(m2 !== undefined && m2.memberName === "ping", `parseRustTraitImplMemberSpec failed: ${JSON.stringify(m2)}`);
  });

  await t.test(
    "P2b-F5a live Rust (cargo check verified): `impl r#where::Ping for S` MUST NOT emit FALSE `provenZero: true` in callers/refs and MUST resolve `r#where::Ping for S::ping`",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("p2b-f5a-rwhere", {
        "Cargo.toml": '[package]\nname = "rwhere"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          "pub mod r#where {",
          "    pub trait Ping { fn ping(&self) -> usize; }",
          "}",
          "pub struct S;",
          "impl r#where::Ping for S {",
          "    fn ping(&self) -> usize { 1 }",
          "}",
          "pub fn call_dyn(p: &dyn r#where::Ping) -> usize { p.ping() }",
          "",
        ].join("\n"),
      });
      try {
        const chk = spawnSync("cargo", ["check", "--offline"], { cwd: sb.ws, encoding: "utf8", timeout: 60000 });
        assert.strictEqual(chk.status, 0, `fixture must compile: ${chk.stderr}`);

        const callersLine = await sb.c80(["callers", "src/lib.rs:6", "--root", sb.ws, "--json"]);
        assert.strictEqual(callersLine.status, 0, callersLine.stdout);
        assert.strictEqual(
          callersLine.json.result.provenZero,
          false,
          `EPISTEMIC HONESTY LEAK: c80 callers emitted FALSE provenZero: true on trait-impl method inside impl r#where::Ping for S: ${JSON.stringify(callersLine.json.result)}`,
        );
        assert.ok(
          (callersLine.json.result.unverifiedReason || "").startsWith("rust-trait-impl-dispatch:"),
          `expected rust-trait-impl-dispatch unverifiedReason, got: ${JSON.stringify(callersLine.json.result.unverifiedReason)}`,
        );

        const refsLine = await sb.c80(["refs", "src/lib.rs:6", "--root", sb.ws, "--json"]);
        assert.strictEqual(refsLine.status, 0, refsLine.stdout);
        assert.strictEqual(
          refsLine.json.result.provenZero,
          false,
          `EPISTEMIC HONESTY LEAK: c80 refs emitted FALSE provenZero: true on trait-impl method inside impl r#where::Ping for S: ${JSON.stringify(refsLine.json.result)}`,
        );

        const callersSym = await sb.c80(["callers", "src/lib.rs::r#where::Ping for S::ping", "--root", sb.ws, "--json"]);
        assert.strictEqual(
          callersSym.status,
          0,
          `c80 callers failed on valid trait-impl member target r#where::Ping for S::ping: ${callersSym.stdout}`,
        );
        assert.strictEqual(callersSym.json.result.provenZero, false);
      } finally {
        await sb.cleanup();
      }
    },
  );

  await t.test("P2b-F5b unit: `containsTopLevelRustAs` MUST NOT mistake `r#as` raw ident inside `impl<...>` for `as` keyword", () => {
    assert.strictEqual(
      normalizeRustTypeExpr("impl<T: r#as::Bound> ::ext::Trait"),
      "impl<T: r#as::Bound> ::ext::Trait",
      "r#as inside impl<...> generic bounds must not strip space before global ::ext::Trait",
    );
  });
});

// ============================================================================
// VERIFIED LOOP 2 CONTROLS (P2-F1..P2-F7 passing surfaces)
// ============================================================================
test("CONTROLS-P2b (Unit + Live Rust): verified clean Loop 2 surfaces across P2-F1..P2-F7", async (t) => {
  const {
    normalizeRustTypeExpr,
    extractAttachedDocSummary,
    findAttachedLeadingTriviaStart,
    cargoManifestNeedsUnlockedMetadata,
    rustAnalyzerInitOptionsFor,
    rustProjectRoot,
    languagesAtRoot,
    discoverCargoOptionalFeatures,
    collectOutlineDirectoryFiles,
    applyCallersBudget,
    applyBatchCallersBudget,
    formatCallersText,
    buildBatchCallersOutcome,
    inactiveFeatureWarningsFor,
  } = loadCliModules();

  await t.test("P2-F1 controls: case-insensitive Spikes/SCRATCH/Sessions skip, direct spikes/exp targeting, fixtures/testdata kept", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2b-ctrl-f1-"));
    try {
      writeFiles(dir, {
        "src/lib.rs": "pub fn main_fn() {}\n",
        "fixtures/f.rs": "pub fn fixture_fn() {}\n",
        "testdata/t.rs": "pub fn testdata_fn() {}\n",
        "Spikes/exp/Cargo.toml": '[package]\nname = "exp"\nversion = "0.1.0"\n[features]\nsp_f = []\n',
        "Spikes/exp/Cargo.lock": "# lock\n",
        "Spikes/exp/src/lib.rs": "pub fn spike_fn() {}\n",
        "SCRATCH/s/Cargo.toml": '[package]\nname = "sc"\nversion = "0.1.0"\n',
        "SCRATCH/s/Cargo.lock": "# lock\n",
        "SCRATCH/s/src/lib.rs": "pub fn scratch_fn() {}\n",
        "Sessions/s1/src/lib.rs": "pub fn session_fn() {}\n",
      });
      assert.deepStrictEqual(languagesAtRoot(dir).filter((r) => r.languageId === "rust"), []);
      assert.deepStrictEqual(discoverCargoOptionalFeatures(dir, dir).inactiveFeatures, []);
      assert.deepStrictEqual(
        collectOutlineDirectoryFiles([dir], dir).files.map((f) => f.relPath).sort(),
        ["fixtures/f.rs", "src/lib.rs", "testdata/t.rs"],
      );
      const expDir = path.join(dir, "Spikes/exp");
      assert.deepStrictEqual(languagesAtRoot(expDir).map((r) => canon(r.projectRoot)), [canon(expDir)]);
      assert.deepStrictEqual(collectOutlineDirectoryFiles([expDir], dir).files.map((f) => f.relPath), ["Spikes/exp/src/lib.rs"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test("P2-F2 controls: escaped quotes in \"\"\", 5-quote terminators, '''...''', [patch.\"url\"], target.'cfg(...)', [workspace.package], workspace = true, comments/strings/[[bin]]/[lib]/[package.metadata]", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2b-ctrl-f2-"));
    try {
      const mk = (name, toml) => {
        const d = path.join(dir, name);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "Cargo.toml"), toml, "utf8");
        return d;
      };
      assert.strictEqual(cargoManifestNeedsUnlockedMetadata(mk("esc-tri", '[package]\nname = "a"\n[dependencies]\nfoo = { version = """abc\\"\\""""", path = "../foo" }\n')), true);
      assert.strictEqual(cargoManifestNeedsUnlockedMetadata(mk("five-q", '[package]\nname = "a"\n[dependencies]\nfoo = { version = """a""""", path = "../foo" }\n')), true);
      assert.strictEqual(cargoManifestNeedsUnlockedMetadata(mk("lit-4q", "[package]\nname = \"a\"\n[dependencies]\nfoo = { version = '''a'''', path = \"../foo\" }\n")), true);
      assert.strictEqual(cargoManifestNeedsUnlockedMetadata(mk("patch-url", '[package]\nname = "a"\n[patch."https://github.com/org/repo"]\nfoo = { path = "../foo" }\n')), true);
      assert.strictEqual(cargoManifestNeedsUnlockedMetadata(mk("target-dot", 'package.name = "a"\ntarget.\'cfg(target_os = "linux")\'.dependencies.foo.path = "../foo"\n')), true);

      const litWsOuter = path.join(dir, "lit-ws");
      const litWsInner = path.join(litWsOuter, "sub");
      writeFiles(litWsOuter, {
        "Cargo.toml": "[package]\nname = \"outer\"\ndescription = '''\n[workspace]\n'''\n",
        "sub/Cargo.toml": '[package]\nname = "inner"\n',
      });
      assert.strictEqual(canon(rustProjectRoot(litWsInner)), canon(litWsInner));

      const wsPkgOuter = path.join(dir, "ws-pkg");
      const wsPkgInner = path.join(wsPkgOuter, "sub");
      writeFiles(wsPkgOuter, {
        "Cargo.toml": '[workspace.package]\nversion = "1.0.0"\n',
        "sub/Cargo.toml": '[package]\nname = "sub"\n',
      });
      assert.strictEqual(canon(rustProjectRoot(wsPkgInner)), canon(wsPkgOuter));

      const wsDepOuter = path.join(dir, "ws-dep-true");
      const wsDepInner = path.join(wsDepOuter, "sub");
      writeFiles(wsDepOuter, {
        "Cargo.toml": '[package]\nname = "outer"\n[dependencies]\nserde = { workspace = true }\n[dependencies.tokio]\nworkspace = true\n',
        "sub/Cargo.toml": '[package]\nname = "inner"\n',
      });
      assert.strictEqual(canon(rustProjectRoot(wsDepInner)), canon(wsDepInner));
      assert.strictEqual(cargoManifestNeedsUnlockedMetadata(wsDepOuter), false);

      for (const [label, toml] of [
        ["comment-path", '[package]\nname = "a"\n[dependencies]\n# foo = { path = "../foo" }\nserde = "1"\n'],
        ["string-path", '[package]\nname = "a"\ndescription = "foo = { path = \\"../foo\\" }"\n'],
        ["bin", '[package]\nname = "a"\n[[bin]]\nname = "a"\npath = "src/main.rs"\n'],
        ["lib", '[package]\nname = "a"\n[lib]\npath = "src/lib.rs"\n'],
        ["pkg-meta", '[package]\nname = "a"\n[package.metadata.foo]\npath = "../foo"\n'],
      ]) {
        const d = mk(label, toml);
        assert.strictEqual(cargoManifestNeedsUnlockedMetadata(d), false, label);
        assert.deepStrictEqual(rustAnalyzerInitOptionsFor(d).cargo.extraArgs, ["--locked"]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test("P2-F3, P2-F4, P2-F5, P2-F7 unit controls", () => {
    const ws = "/tmp/ctrl-ws";
    // P2-F3: shown===0 inactive & out-of-workspace callers trimmed to 0
    const res = {
      symbol: "target_fn",
      file: `${ws}/src/lib.rs`,
      line: 1,
      languageId: "rust",
      callers: [],
      blastCount: 0,
      provenZero: false,
      truncated: false,
      unverifiedReason: "0 active callers, but 12 inactive #[cfg(feature)] candidate(s): feat_alpha, feat_beta",
      inactiveCfgCandidates: Array.from({ length: 12 }, (_, i) => ({
        file: `${ws}/src/${i < 6 ? "alpha" : "beta"}.rs`,
        line: i + 10,
        featureExpr: i < 6 ? 'feature = "feat_alpha"' : 'feature = "feat_beta"',
        snippet: `target_fn(${i});`,
        isTest: false,
        window: { startLine: i + 9, endLine: i + 11, text: `  ${i + 9} | let s = "${"x".repeat(60)}";\n> ${i + 10} | target_fn(${i});` },
      })),
    };
    const trimmed = applyCallersBudget(res, ws, 40, { budgetSpecified: true });
    assert.strictEqual(trimmed.inactiveCfgCandidates, undefined);
    assert.ok(trimmed.unverifiedReason.includes("0 of 12") && trimmed.unverifiedReason.includes("feat_alpha") && trimmed.unverifiedReason.includes("feat_beta"));
    const w = inactiveFeatureWarningsFor(trimmed.inactiveCfgCandidates, trimmed.unverifiedReason).join("\n");
    assert.ok(w.includes("0 of 12") && w.includes("feat_alpha") && w.includes("feat_beta"));
    assert.ok(!formatCallersText(trimmed, ws).includes("unverified: unknown"));

    // P2-F4: [ok12, bigFail, ok5] and [bigFail, ok8] preserve callers and obey exact <= maxBytes
    const mkOk = (sym, n) => ({
      target: `src/${sym}.ts::${sym}`,
      ok: true,
      result: {
        symbol: sym,
        file: `${ws}/src/${sym}.ts`,
        line: 1,
        languageId: "typescript",
        callers: Array.from({ length: n }, (_, i) => ({
          name: `caller_${i}`,
          file: `${ws}/src/u.ts`,
          line: i + 10,
          inWorkspace: true,
          snippet: `${sym}(${i});`,
        })),
        blastCount: n,
        provenZero: false,
        truncated: false,
      },
    });
    const bigFail = { target: "src/amb.ts::x", ok: false, error: { code: "ambiguous-symbol", message: "e".repeat(2000) } };
    const itemsA = [mkOk("fnA", 12), bigFail, mkOk("fnB", 5)];
    for (let b = 60; b <= 340; b += 5) {
      const r = applyBatchCallersBudget({ items: itemsA, budget: b, workspaceRoot: ws, budgetSpecified: true });
      const bytes = Buffer.byteLength(buildBatchCallersOutcome({ items: r.items, workspaceRoot: ws, started: 0, truncated: r.truncated, omittedCount: r.omittedCount }).text, "utf8") + 1;
      assert.ok(bytes <= b * 4, `itemsA budget ${b} overflowed: ${bytes} > ${b * 4}`);
    }
    const outB = applyBatchCallersBudget({ items: [bigFail, mkOk("fnOnly", 8)], budget: 180, workspaceRoot: ws, budgetSpecified: true });
    assert.strictEqual(outB.omittedCount, 1);
    assert.strictEqual(outB.items.length, 1);
    assert.strictEqual(outB.items[0].result.callers.length, 8);

    // P2-F5: nested templates, comments in ${...}, escaped \${, multi-line ${...} across head0
    assert.strictEqual(extractAttachedDocSummary(["/** Nested */", '@Dec(`a ${`b ${"}"} c`} d`)', "export function f() {}"], 2, 2, "typescript"), "Nested");
    assert.strictEqual(extractAttachedDocSummary(["/** Comments */", "@Dec(`a ${", "/* } */", "// }", "1", "} b`)", "export function f() {}"], 6, 6, "typescript"), "Comments");
    assert.strictEqual(extractAttachedDocSummary(["/** Escaped */", "@Dec(`\\${ not interp`)", "export function f() {}"], 2, 2, "typescript"), "Escaped");
    assert.strictEqual(findAttachedLeadingTriviaStart(["/** Span */", "@Dec(`a ${", "/* ` */", "1} b`) export function f() {}"], 3, "typescript", true), 0);

    // P2-F7: raw idents & real keyword controls
    assert.strictEqual(normalizeRustTypeExpr("r#for :: Ping"), "r#for::Ping");
    assert.strictEqual(normalizeRustTypeExpr("r#impl<T> ::Assoc"), "r#impl<T>::Assoc");
    assert.strictEqual(normalizeRustTypeExpr("r#const :: X"), "r#const::X");
    assert.strictEqual(normalizeRustTypeExpr("r#where :: Y"), "r#where::Y");
    assert.strictEqual(normalizeRustTypeExpr("impl r#for::Trait for r#const::Type"), "impl r#for::Trait for r#const::Type");
    assert.strictEqual(normalizeRustTypeExpr("impl ::ext::T"), "impl ::ext::T");
    assert.strictEqual(normalizeRustTypeExpr("for ::ext::T"), "for ::ext::T");
    assert.strictEqual(normalizeRustTypeExpr("impl<T> ::ext::T"), "impl<T> ::ext::T");
    assert.strictEqual(normalizeRustTypeExpr("for<'a> ::ext::T"), "for<'a> ::ext::T");
    assert.strictEqual(normalizeRustTypeExpr("dyn ::ext::T"), "dyn ::ext::T");
  });

  await t.test(
    "P2-F1, P2-F3, P2-F6 live Rust controls: direct --root spikes/exp, --budget 0 >4000 B inactive, shown===0 + trait-impl+inactive, aliased/chained/local-both/type-alias shape",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("ctrl-rust-p2b", {
        "ext_dep/Cargo.toml": '[package]\nname = "ext_dep"\nversion = "0.1.0"\nedition = "2021"\n',
        "ext_dep/src/lib.rs": "// 1\n// 2\n// 3\n// 4\npub struct Real { pub real_field: u64 }\npub struct Chained { pub chain_field: u32 }\npub struct TypeTarget { pub target_field: u16 }\n",
        "mid/Cargo.toml": '[package]\nname = "mid"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\next_dep = { path = "../ext_dep" }\n',
        "mid/src/lib.rs": "pub use ext_dep::Chained;\n",
        "app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\next_dep = { path = "../ext_dep" }\nmid = { path = "../mid" }\n[features]\nfeat_alpha = []\nfeat_beta = []\n',
        "app/src/inner.rs": "// 1\n// 2\npub struct LocalBoth { pub local_val: u8 }\n",
        "app/src/lib.rs": [
          "pub mod inner;",
          "pub use ext_dep::Real as Alias;",
          "pub use mid::Chained;",
          "pub use crate::inner::LocalBoth;",
          "pub type TypeAlias = ext_dep::TypeTarget;",
          "pub trait Runner { fn run(&self) -> usize; }",
          "pub struct ImplA;",
          "impl Runner for ImplA { fn run(&self) -> usize { 3 } }",
          '#[cfg(feature = "feat_alpha")]',
          "pub fn run_a(a: &ImplA) -> usize { a.run() }",
          '#[cfg(feature = "feat_beta")]',
          "pub fn run_b(a: &ImplA) -> usize { a.run() }",
          "",
        ].join("\n"),
        "app/fixtures/fx.rs": "pub fn fx() -> u32 { 1 }\n",
        "app/testdata/td.rs": "pub fn td() -> u32 { 2 }\n",
        "app/spikes/exp/Cargo.toml": '[package]\nname = "exp"\nversion = "0.1.0"\nedition = "2021"\n',
        "app/spikes/exp/src/lib.rs": "pub struct SpikeType { pub id: u32 }\n",
      });
      try {
        const appDir = path.join(sb.ws, "app");
        spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: appDir, encoding: "utf8", timeout: 60000 });

        // P2-F1 live: outline . skips spikes/ while keeping fixtures/ & testdata/; explicit outline spikes/exp & --root spikes/exp work
        const outApp = await sb.c80(["outline", ".", "--root", appDir, "--json"]);
        assert.strictEqual(outApp.status, 0);
        assert.deepStrictEqual((outApp.json.result.results || []).map((r) => r.file).sort(), [
          "fixtures/fx.rs",
          "src/inner.rs",
          "src/lib.rs",
          "testdata/td.rs",
        ]);
        const outSpike = await sb.c80(["outline", "spikes/exp", "--root", appDir, "--json"]);
        assert.strictEqual(outSpike.status, 0);
        assert.deepStrictEqual((outSpike.json.result.results || []).map((r) => r.file), ["spikes/exp/src/lib.rs"]);

        // P2-F3 live: trait-impl + inactive + tight budget preserves both trait-impl reason & both features
        const trRes = await sb.c80(["callers", "src/lib.rs::Runner for ImplA::run", "--budget", "60", "--root", appDir, "--json"]);
        assert.strictEqual(trRes.status, 0);
        assert.strictEqual(trRes.json.result.provenZero, false);
        assert.ok(trRes.json.result.unverifiedReason.includes("rust-trait-impl-dispatch:"));
        assert.ok(trRes.json.result.unverifiedReason.includes("feat_alpha") && trRes.json.result.unverifiedReason.includes("feat_beta"));

        // P2-F6 live: aliased, chained, struct+re-export in --root, pub type Alias
        const shAlias = await sb.c80(["shape", "Alias", "--lang", "rs", "--root", appDir, "--json"]);
        assert.strictEqual(shAlias.status, 0);
        assert.ok(shAlias.json.result.block.includes("real_field"));

        const shChain = await sb.c80(["shape", "Chained", "--lang", "rs", "--root", appDir, "--json"]);
        assert.strictEqual(shChain.status, 0);
        assert.strictEqual(canon(shChain.json.result.definedIn), canon(path.join(sb.ws, "ext_dep/src/lib.rs")));
        assert.strictEqual(shChain.json.result.definedLine, 6);

        const shBoth = await sb.c80(["shape", "LocalBoth", "--lang", "rs", "--root", appDir, "--json"]);
        assert.strictEqual(shBoth.status, 0);
        assert.strictEqual(canon(shBoth.json.result.definedIn), canon(path.join(appDir, "src/inner.rs")));
        assert.strictEqual(shBoth.json.result.definedLine, 3);

        const shType = await sb.c80(["shape", "TypeAlias", "--lang", "rs", "--root", appDir, "--json"]);
        assert.strictEqual(shType.status, 0);
        assert.strictEqual(canon(shType.json.result.definedIn), canon(path.join(appDir, "src/lib.rs")));
        assert.strictEqual(shType.json.result.definedLine, 5);
      } finally {
        await sb.cleanup();
      }
    },
  );
});
