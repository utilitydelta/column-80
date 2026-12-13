"use strict";

// Adversarial Review Suite for Session 4G (`c80` v0.7.1) Phase 2 (Loop 1).
//
// Empirically proves real defects P2-F1..P2-F7 against both exported `src/cli/*`
// modules (bundled in-process) and the real compiled `dist/c80.cjs` CLI
// (isolated `C80_RUNTIME_DIR`, `C80_AGENT_ID=v93-p2-l1-adv`, clean `c80 stop`,
// zero orphans), alongside verified Phase 2 controls covering Sections 4A, 4B,
// 4C, 5, and Phase 1 carryovers P1c-F1 & P1c-F2.
//
// Run: C80_AGENT_ID=v93-p2-l1-adv SKIP_LIVE=1 node --test test/c80-v93-p2-adv.test.cjs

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
const AGENT_ID = "v93-p2-l1-adv";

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
const HAS_GO = hasBinary("gopls") && hasBinary("go");

const activeSandboxes = new Set();
const trackedPids = new Set();
let cachedBundle;
let bundleDir;

function loadCliModules() {
  if (cachedBundle !== undefined) return cachedBundle;
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-v93-p2-adv-unit-"));
  const outFile = path.join(bundleDir, "bundle.cjs");
  esbuild.buildSync({
    stdin: {
      contents: [
        'export { normalizeRustTypeExpr, parseRustImplSpec, parseRustTraitImplMemberSpec, preferWorkspaceScopeCandidates } from "./src/cli/addressing.ts";',
        'export { computeSymbolBodySpan, findAttachedLeadingTriviaStart, collectLeadingTriviaComments } from "./src/cli/bodyCore.ts";',
        'export { extractAttachedDocSummary, collectOutlineDirectoryFiles } from "./src/cli/outlineCore.ts";',
        'export { cargoManifestNeedsUnlockedMetadata, rustAnalyzerInitOptionsFor, languagesAtRoot, discoverWorkspaceLanguages, rustProjectRoot, MAX_AUTO_RUST_ROOTS } from "./src/cli/projectPool.ts";',
        'export { applyCallersBudget, applyBatchCallersBudget, formatCallersText, maxBytesForCallersBudget, DEFAULT_CALLERS_BUDGET, CALLERS_SHELL_SAFE_BYTES } from "./src/cli/callersCore.ts";',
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
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93p2adv-${prefix}-`));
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
    trackStopRoot(dir) {
      stopRoots.add(canon(dir));
    },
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
// P2-F1 [HIGH] (Section 4A & Invariants 3, 4):
// `CARGO_SKIP_DIRS` (`src/cli/rustFeatures.ts:112-124, 1383, 3981`) and
// `OUTLINE_DIR_SKIP_DIRS` (`src/cli/outlineCore.ts:3610, 3739`) omit
// `"spikes"`, `"scratch"`, `"sessions"` and compare case-sensitively!
//   1. LIVE `c80 callers` & `c80 refs` crawl `spikes/` / `SPIKES/` / `Scratch/`
//      / `Sessions/`, polluting real crates with throwaway optional features
//      and flipping genuine `provenZero: true` into FALSE `provenZero: false`!
//   2. LIVE `c80 outline .` crawls `spikes/`, `SPIKES/`, `Scratch/`, `Sessions/`.
// ============================================================================
test("P2-F1 [HIGH] (Unit + Live Rust, Section 4A & Invariants 3/4): rustFeatures & outline directory walks MUST NOT crawl spikes/scratch/sessions (case-insensitive)", async (t) => {
  const { discoverCargoOptionalFeatures, scanInactiveRustFeatureCandidates, collectOutlineDirectoryFiles } =
    loadCliModules();

  await t.test("unit: discoverCargoOptionalFeatures, scanInactiveRustFeatureCandidates, and collectOutlineDirectoryFiles MUST skip spikes/scratch/sessions case-insensitively", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2f1-unit-"));
    try {
      writeFiles(dir, {
        "Cargo.toml": '[package]\nname = "real_pkg"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": "pub fn untouched_fn() -> u32 { 1 }\n",
        "spikes/exp/Cargo.toml": '[package]\nname = "exp"\nversion = "0.1.0"\n[features]\nspike_feat = []\n',
        "spikes/exp/src/lib.rs": '#[cfg(feature = "spike_feat")]\npub fn c() { untouched_fn(); }\n',
        "SPIKES/exp2/Cargo.toml": '[package]\nname = "exp2"\nversion = "0.1.0"\n[features]\nupper_spike_feat = []\n',
        "SPIKES/exp2/src/lib.rs": '#[cfg(feature = "upper_spike_feat")]\npub fn c2() { untouched_fn(); }\n',
        "Scratch/tmp/src/lib.rs": "pub fn scratch_fn() {}\n",
        "Sessions/s1/src/lib.rs": "pub fn session_fn() {}\n",
      });

      const feats = discoverCargoOptionalFeatures(dir, dir);
      assert.deepStrictEqual(
        feats.inactiveFeatures,
        [],
        `discoverCargoOptionalFeatures crawled spikes/SPIKES: ${JSON.stringify(feats.inactiveFeatures)}`,
      );

      const scan = scanInactiveRustFeatureCandidates({
        workspaceRoot: dir,
        projectRoot: dir,
        targetFile: path.join(dir, "src/lib.rs"),
        targetDefLine0: 0,
        targetSymbol: "untouched_fn",
        mode: "callers",
        activeSites: new Set(),
        noTests: false,
        includeWindows: false,
        contextLines: 2,
        maxWindowBytes: 4000,
        lineCache: new Map(),
      });
      assert.deepStrictEqual(
        scan.candidates,
        [],
        `scanInactiveRustFeatureCandidates leaked candidates from spikes/: ${JSON.stringify(scan.candidates)}`,
      );

      const outlined = collectOutlineDirectoryFiles([dir], dir).files.map((f) => f.relPath);
      assert.deepStrictEqual(
        outlined,
        ["src/lib.rs"],
        `collectOutlineDirectoryFiles crawled spikes/SPIKES/Scratch/Sessions: ${JSON.stringify(outlined)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "live Rust: c80 callers & c80 refs MUST keep provenZero: true and c80 outline . MUST skip spikes/SPIKES/Scratch/Sessions",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("p2f1-spikes-live", {
        "Cargo.toml": '[package]\nname = "real_app"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": "pub fn genuinely_unused() -> u32 { 42 }\n",
        "spikes/exp/Cargo.toml":
          '[package]\nname = "exp"\nversion = "0.1.0"\nedition = "2021"\n[features]\nspike_only_feat = []\n',
        "spikes/exp/src/lib.rs": '#[cfg(feature = "spike_only_feat")]\npub fn fake_spike_caller() { genuinely_unused(); }\n',
        "SPIKES/other/src/lib.rs": "pub fn upper_spike() -> u32 { 1 }\n",
        "Scratch/s/src/lib.rs": "pub fn scratch_fn() -> u32 { 2 }\n",
        "Sessions/s/src/lib.rs": "pub fn session_fn() -> u32 { 3 }\n",
      });
      try {
        spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: sb.ws, encoding: "utf8", timeout: 60000 });

        const callers = await sb.c80(["callers", "src/lib.rs::genuinely_unused", "--root", sb.ws, "--json"]);
        assert.strictEqual(callers.status, 0, `callers failed: ${callers.stdout}`);
        assert.strictEqual(
          callers.json.result.provenZero,
          true,
          `c80 callers crawled spikes/ and falsely flipped provenZero to false: ${JSON.stringify(callers.json.result)}`,
        );

        const refs = await sb.c80(["refs", "src/lib.rs::genuinely_unused", "--root", sb.ws, "--json"]);
        assert.strictEqual(refs.status, 0, `refs failed: ${refs.stdout}`);
        assert.strictEqual(
          refs.json.result.provenZero,
          true,
          `c80 refs crawled spikes/ and falsely flipped provenZero to false: ${JSON.stringify(refs.json.result)}`,
        );

        const outlined = await sb.c80(["outline", ".", "--root", sb.ws, "--json"]);
        assert.strictEqual(outlined.status, 0, `outline . failed: ${outlined.stdout}`);
        const files = (outlined.json.result.results || []).map((r) => r.file);
        assert.deepStrictEqual(
          files,
          ["src/lib.rs"],
          `c80 outline . crawled spikes/SPIKES/Scratch/Sessions: ${JSON.stringify(files)}`,
        );
      } finally {
        await sb.cleanup();
      }
    },
  );
});

// ============================================================================
// P2-F2 [HIGH] (Section 4B & Invariant 4):
// `cargoManifestNeedsUnlockedMetadata` (`src/cli/projectPool.ts:1189-1260`)
// misses `[patch.<source>]` (`[patch.crates-io]`), `[patch.<source>.<crate>]`,
// `[replace]`, root-level dotted dependency keys (`dependencies.foo.path =`),
// and 4-quote multiline TOML strings (`stripCargoTomlLogicalLines:911`).
// Also `rustProjectRoot` (`projectPool.ts:767`) uses raw `/^\s*\[workspace\]/m`,
// mistaking `description = """\n[workspace]\n"""` for a workspace manifest.
// LIVE consequence: `rustAnalyzerInitOptionsFor` wrongly passes `--locked` on
// a lockless crate with `[patch.crates-io] dep = { path = "../dep" }`, breaking
// `cargo metadata` and causing `c80 shape PatchedConfig` to fail `not-found`!
// ============================================================================
test("P2-F2 [HIGH] (Unit + Live Rust, Section 4B & Invariant 4): cargoManifestNeedsUnlockedMetadata MUST detect [patch.*]/[replace]/dotted path deps & rustProjectRoot MUST ignore [workspace] inside multiline strings", async (t) => {
  const { cargoManifestNeedsUnlockedMetadata, rustAnalyzerInitOptionsFor, rustProjectRoot } = loadCliModules();

  await t.test("unit: [patch.crates-io], [patch.crates-io.foo], [replace], root dotted dep, 4-quote multiline string, and rustProjectRoot multiline string", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2f2-unit-"));
    try {
      const mk = (name, toml) => {
        const d = path.join(dir, name);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "Cargo.toml"), toml, "utf8");
        return d;
      };

      const patchInline = mk(
        "patch-inline",
        '[package]\nname = "a"\nversion = "0.1.0"\n[dependencies]\nfoo = "0.1"\n[patch.crates-io]\nfoo = { path = "../foo" }\n',
      );
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(patchInline),
        true,
        "[patch.crates-io] foo = { path = ... } MUST require unlocked metadata",
      );
      assert.strictEqual(
        rustAnalyzerInitOptionsFor(patchInline).cargo?.extraArgs,
        undefined,
        "[patch.crates-io] lockless manifest MUST NOT pass --locked",
      );

      const patchSub = mk(
        "patch-sub",
        '[package]\nname = "a"\nversion = "0.1.0"\n[patch.crates-io.foo]\npath = "../foo"\n',
      );
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(patchSub),
        true,
        "[patch.crates-io.foo] path = ... MUST require unlocked metadata",
      );

      const replaceTbl = mk(
        "replace-tbl",
        '[package]\nname = "a"\nversion = "0.1.0"\n[replace]\n"foo:0.1.0" = { path = "../foo" }\n',
      );
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(replaceTbl),
        true,
        "[replace] path = ... MUST require unlocked metadata",
      );

      const rootDotted = mk("root-dotted", 'package.name = "a"\ndependencies.foo.path = "../foo"\n');
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(rootDotted),
        true,
        "root-level dotted dependencies.foo.path MUST require unlocked metadata",
      );

      const fourQuotes = mk(
        "four-quotes",
        '[package]\nname = "a"\n[dependencies]\nfoo = { version = """1"""", path = "../foo" }\n',
      );
      assert.strictEqual(
        cargoManifestNeedsUnlockedMetadata(fourQuotes),
        true,
        '4-quote TOML multiline string `"""1""""` before `path =` MUST NOT swallow `path =`',
      );

      const outer = path.join(dir, "desc-ws");
      const inner = path.join(outer, "sub");
      writeFiles(outer, {
        "Cargo.toml": '[package]\nname = "outer"\ndescription = """\n[workspace]\n"""\n',
        "sub/Cargo.toml": '[package]\nname = "inner"\n',
      });
      assert.strictEqual(
        canon(rustProjectRoot(inner)),
        canon(inner),
        'rustProjectRoot MUST NOT treat `[workspace]` inside `description = """..."""` as a workspace root',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "live Rust: lockless crate with [patch.crates-io] local path dep MUST resolve PatchedConfig in c80 shape",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("p2f2-patch-live", {
        "dep/Cargo.toml": '[package]\nname = "my_local_patched_dep"\nversion = "0.1.0"\nedition = "2021"\n',
        "dep/src/lib.rs": "pub struct PatchedConfig {\n    pub retries: u32,\n}\n",
        "app/Cargo.toml": [
          "[package]",
          'name = "app"',
          'version = "0.1.0"',
          'edition = "2021"',
          "[dependencies]",
          'my_local_patched_dep = "0.1.0"',
          "[patch.crates-io]",
          'my_local_patched_dep = { path = "../dep" }',
          "",
        ].join("\n"),
        "app/src/lib.rs": "pub use my_local_patched_dep::PatchedConfig;\npub fn use_cfg(c: PatchedConfig) -> u32 { c.retries }\n",
      });
      try {
        const appDir = path.join(sb.ws, "app");
        const meta = spawnSync("cargo", ["metadata", "--format-version", "1", "--offline"], {
          cwd: appDir,
          encoding: "utf8",
          timeout: 60000,
        });
        assert.strictEqual(meta.status, 0, `rig sanity: unlocked cargo metadata --offline must succeed: ${meta.stderr}`);
        // Remove any lockfile created by cargo metadata check so app starts genuinely lockless.
        fs.rmSync(path.join(appDir, "Cargo.lock"), { force: true });

        const sh = await sb.c80(["shape", "PatchedConfig", "--lang", "rs", "--root", appDir, "--wait-ready", "20000", "--json"]);
        assert.strictEqual(
          sh.status,
          0,
          `c80 shape on lockless [patch.crates-io] crate failed because --locked broke cargo metadata: ${sh.stdout}`,
        );
        assert.strictEqual(sh.json.ok, true);
        assert.ok(sh.json.result.block.includes("retries"), `expected PatchedConfig fields: ${sh.json.result.block}`);
      } finally {
        await sb.cleanup();
      }
    },
  );
});

// ============================================================================
// P2-F3 [HIGH] (Section 5 & Epistemic Honesty):
// Rust `inactiveCfgCandidates` & `blastCount === 0` under `c80 callers --budget`:
//   1. `applyCallersBudget` & `applyBatchCallersBudget` drop trailing
//      `inactiveCfgCandidates` without syncing `unverifiedReason` to
//      `"<shown> of <total> inactive #[cfg(feature)] candidate(s) (truncated)"`.
//   2. Single-target `commands/callers.ts:548` calls `inactiveFeatureWarningsFor`
//      AFTER trimming, silently dropping feature names (`feat_beta`) and falsely
//      claiming only `3` candidates were found when `12` exist!
//   3. `callersCore.ts:2354` hardcodes `maxWindowBytes: USAGE_WINDOW_MAX_CHARS`
//      (`4000`), truncating inactive candidates even under `--budget 0`!
//   4. `formatCallersText` (`callersCore.ts:2722-2731`) omits `"truncated"` when
//      `blastCount === 0 && callers.length === 0`, and `markCallersResultBudgetTruncated`
//      leaves `unverifiedReason: undefined` when out-of-workspace callers
//      (`blastCount === 0`, `callers.length > 0`) are trimmed to 0, emitting
//      `"0 callers (unverified: unknown)"`!
// ============================================================================
test("P2-F3 [HIGH] (Unit + Live Rust, Section 5): inactive #[cfg(feature)] & blastCount===0 under --budget MUST sync unverifiedReason/warnings, honor --budget 0, and never print unverified: unknown", async (t) => {
  const { applyCallersBudget, formatCallersText } = loadCliModules();

  await t.test("unit: out-of-workspace callers trimmed to 0 MUST NOT emit `unverified: unknown` and blastCount===0 trimmed inactive MUST sync count & mark truncated", () => {
    const ws = "/tmp/fake-ws";
    const extCallers = {
      symbol: "ext_fn",
      file: `${ws}/src/lib.rs`,
      line: 1,
      languageId: "rust",
      callers: Array.from({ length: 5 }, (_, i) => ({
        name: `ext_caller_${i}`,
        file: "/outside/crate/src/lib.rs",
        line: i + 10,
        inWorkspace: false,
        snippet: `ext_fn(${i});`,
      })),
      blastCount: 0,
      provenZero: false,
      truncated: false,
    };
    const trimmedExt = applyCallersBudget(extCallers, ws, 20, { budgetSpecified: true });
    const extText = formatCallersText(trimmedExt, ws);
    assert.ok(
      typeof trimmedExt.unverifiedReason === "string" && trimmedExt.unverifiedReason.includes("--budget"),
      `trimming all out-of-workspace callers must set budget unverifiedReason, got ${JSON.stringify(trimmedExt.unverifiedReason)}`,
    );
    assert.ok(
      !extText.includes("unverified: unknown"),
      `formatCallersText must never emit "unverified: unknown" after budget trim:\n${extText}`,
    );
  });

  await t.test(
    "live Rust: --budget 0 MUST NOT clip inactive #[cfg(feature)] candidates at 4000 B, and tight --budget MUST sync unverifiedReason, preserve all feature names in meta.warnings, and indicate truncated in text",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const fa = [];
      const fb = [];
      for (let i = 0; i < 7; i++) {
        fa.push(
          '#[cfg(feature = "feat_alpha")]',
          `pub fn alpha_call_${i}() -> usize {`,
          `    let a = "${"x".repeat(90)}";`,
          `    let b = "${"y".repeat(90)}";`,
          "    target_fn() + a.len() + b.len()",
          "}",
          "",
        );
        fb.push(
          '#[cfg(feature = "feat_beta")]',
          `pub fn beta_call_${i}() -> usize {`,
          `    let a = "${"m".repeat(90)}";`,
          `    let b = "${"n".repeat(90)}";`,
          "    target_fn() + a.len() + b.len()",
          "}",
          "",
        );
      }
      const sb = createSandbox("p2f3-inactive-budget", {
        "Cargo.toml":
          '[package]\nname = "inact"\nversion = "0.1.0"\nedition = "2021"\n[features]\nfeat_alpha = []\nfeat_beta = []\n',
        "src/lib.rs": "pub mod alpha;\npub mod beta;\npub fn target_fn() -> usize { 1 }\n",
        "src/alpha.rs": `use crate::target_fn;\n${fa.join("\n")}`,
        "src/beta.rs": `use crate::target_fn;\n${fb.join("\n")}`,
      });
      try {
        spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: sb.ws, encoding: "utf8", timeout: 60000 });

        // 1. `--budget 0` (unlimited) MUST return all 14 inactive candidates with full windows.
        const unlim = await sb.c80([
          "callers",
          "src/lib.rs::target_fn",
          "--usages",
          "--context",
          "3",
          "--budget",
          "0",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(unlim.status, 0, `--budget 0 failed: ${unlim.stdout}`);
        const unlimCands = unlim.json.result.inactiveCfgCandidates || [];
        assert.strictEqual(
          unlimCands.length,
          14,
          `--budget 0 (unlimited) MUST return all 14 inactive candidates without hardcoded 4000 B cap, got ${unlimCands.length}`,
        );
        assert.strictEqual(unlim.json.result.truncated, false, "--budget 0 must not mark truncated: true");

        // 2. Tight `--budget 120` trims candidates from 14 down to ~3 (all in feat_alpha):
        //    unverifiedReason MUST sync to "<N> of 14 ... (truncated)", meta.warnings MUST retain feat_beta,
        //    and text mode MUST indicate truncation.
        const tightJson = await sb.c80([
          "callers",
          "src/lib.rs::target_fn",
          "--usages",
          "--context",
          "3",
          "--budget",
          "120",
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(tightJson.status, 0);
        const r = tightJson.json.result;
        const shown = (r.inactiveCfgCandidates || []).length;
        assert.ok(shown > 0 && shown < 14, `rig sanity: expected 0 < shown < 14, got ${shown}`);
        assert.strictEqual(r.provenZero, false);
        assert.ok(
          (r.unverifiedReason || "").includes(`${shown} of 14`) && (r.unverifiedReason || "").includes("truncated"),
          `unverifiedReason must sync trimmed inactive count ("${shown} of 14 ... truncated"), got: ${JSON.stringify(r.unverifiedReason)}`,
        );
        const warnText = (tightJson.json.meta.warnings || []).join("\n");
        assert.ok(
          warnText.includes("feat_beta"),
          `meta.warnings must NOT lose trimmed feature "feat_beta": ${JSON.stringify(tightJson.json.meta.warnings)}`,
        );

        const tightText = await sb.c80([
          "callers",
          "src/lib.rs::target_fn",
          "--usages",
          "--context",
          "3",
          "--budget",
          "120",
          "--root",
          sb.ws,
        ]);
        assert.strictEqual(tightText.status, 0);
        assert.ok(
          tightText.stdout.includes("truncated"),
          `text output must show truncation when inactive candidates are trimmed:\n${tightText.stdout}`,
        );
      } finally {
        await sb.cleanup();
      }
    },
  );
});

// ============================================================================
// P2-F4 [HIGH] (Section 5):
// `applyBatchCallersBudget` (`src/cli/callersCore.ts:3009-3157`) water-fill
// trims ALL callers off resolved `ok: true` targets (12 -> 0 callers!) BEFORE
// Pass 5 omits oversized failed items (`not-found` / `ambiguous-symbol`), so a
// failed target that gets omitted anyway wipes out 100% of the surviving `ok`
// target's callers even when all 12 callers + footer fit cleanly inside budget!
// ============================================================================
test("P2-F4 [HIGH] (Unit + Live TS, Section 5): applyBatchCallersBudget MUST NOT destroy ok target callers to make room for an oversized failed item that Pass 5 omits anyway", async (t) => {
  const { applyBatchCallersBudget } = loadCliModules();

  await t.test("unit: ok target (656 B, 15 callers) + failed target (1700 B) under budget 400 (1600 B) MUST retain ok target callers when failed target is omitted", () => {
    const ws = "/tmp/fake-batch-ws";
    const okResult = {
      symbol: "targetFn",
      file: `${ws}/src/a.ts`,
      line: 1,
      languageId: "typescript",
      callers: Array.from({ length: 15 }, (_, i) => ({
        name: `caller_${i}`,
        file: `${ws}/src/b.ts`,
        line: i + 10,
        inWorkspace: true,
        snippet: `targetFn(${i});`,
      })),
      blastCount: 15,
      provenZero: false,
      truncated: false,
    };
    const bigFail = {
      target: "src/amb.ts::dup",
      ok: false,
      error: { code: "ambiguous-symbol", message: `multiple: ${"x".repeat(1650)}` },
    };
    const out = applyBatchCallersBudget({
      items: [{ target: "src/a.ts::targetFn", ok: true, result: okResult }, bigFail],
      budget: 400, // 1600 B; okResult + omitted footer is ~740 B!
      workspaceRoot: ws,
      budgetSpecified: true,
    });
    assert.strictEqual(out.omittedCount, 1);
    assert.strictEqual(out.items.length, 1);
    assert.strictEqual(out.items[0].ok, true);
    assert.strictEqual(
      out.items[0].result.callers.length,
      15,
      `ok target fits all 15 callers inside 1600 B once failed item is omitted, yet Pass 4 wiped callers down to ${out.items[0].result.callers.length}`,
    );
  });

  await t.test("live TS: c80 callers batch with ok target (12 callers) + oversized missing target under --budget 220 MUST preserve ok target callers", async () => {
    const callers = Array.from({ length: 12 }, (_, i) => `export function c_${i}() { return okTarget(${i}); }`).join("\n");
    const sb = createSandbox(
      "p2f4-batch-destroy",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src"],
        }),
        "src/a.ts": `export function okTarget(n: number) { return n + 1; }\n${callers}\n`,
      },
      { linkTs: true },
    );
    try {
      const longBadTarget = `src/${"missing_dir_".repeat(55)}file.ts::nope`;
      const single = await sb.c80(["callers", "src/a.ts::okTarget", "--budget", "220", "--root", sb.ws, "--json"]);
      assert.strictEqual(single.status, 0);
      assert.strictEqual(single.json.result.callers.length, 12, "rig sanity: all 12 callers fit in --budget 220 alone");

      const batch = await sb.c80([
        "callers",
        "src/a.ts::okTarget",
        longBadTarget,
        "--budget",
        "220",
        "--root",
        sb.ws,
        "--json",
      ]);
      assert.strictEqual(batch.status, 0);
      assert.strictEqual(batch.json.result.omittedCount, 1);
      assert.strictEqual(batch.json.result.results.length, 1);
      assert.ok(
        batch.json.result.results[0].result.callers.length >= 10,
        `batch wiped ok target callers to ${batch.json.result.results[0].result.callers.length} to accommodate an omitted failed item`,
      );
    } finally {
      await sb.cleanup();
    }
  });
});

// ============================================================================
// P2-F5 [HIGH] (P1c-F2 Carryover / Section 1B):
// `scanLeadingTrivia` (`src/cli/bodyCore.ts:377-400, 466-470, 752-775`) treats
// TS/JS template literals `` `...` `` as flat strings without tracking `${...}`
// interpolations (unlike `verbatimWindows.ts:419-424, 570-594`). On valid
// `tsc --noEmit`-passing TypeScript code:
//   1. `@Dec(\`prefix ${/* \` */ (1)}\n/** FAKE DOC\n*/ \`) leakMethod()` leaks
//      `"FAKE DOC"` as `sym.doc` in `c80 outline`!
//   2. `/** Real JSDoc summary */\n@Dec(\`prefix ${"\`"}\`)\ndroppedMethod()`
//      drops BOTH `/** Real JSDoc summary */` and `@Dec(...)` in `outline` and `body`!
// ============================================================================
test("P2-F5 [HIGH] (Unit + Live TS, P1c-F2 & Section 1B): scanLeadingTrivia MUST track `${...}` in TS decorator template literals so fake docs never leak and real docs/decorators never drop", async (t) => {
  const { extractAttachedDocSummary, findAttachedLeadingTriviaStart } = loadCliModules();

  await t.test("unit: TS decorator template literal with `${...}` containing backtick in comment or string", () => {
    const tsLeak = [
      "@Dec(`prefix ${/* ` */ (1)}",
      "/** FAKE DOC",
      "*/ `) export function f() { return 1; }",
    ];
    assert.strictEqual(
      extractAttachedDocSummary(tsLeak, 2, 2, "typescript"),
      undefined,
      "TS template interpolation with backtick in comment leaked FAKE DOC from template body",
    );

    const tsDrop = [
      "/** Real JSDoc summary */",
      '@Dec(`prefix ${"`"}`)',
      "export function f() { return 1; }",
    ];
    assert.strictEqual(
      findAttachedLeadingTriviaStart(tsDrop, 2, "typescript", true),
      0,
      "TS template interpolation with `\"`\"` dropped real JSDoc & decorator",
    );
    assert.strictEqual(
      extractAttachedDocSummary(tsDrop, 2, 2, "typescript"),
      "Real JSDoc summary",
      "TS template interpolation with `\"`\"` dropped Real JSDoc summary",
    );
  });

  await t.test("live TS (tsc --noEmit verified): c80 outline MUST NOT leak FAKE DOC and c80 outline/body MUST preserve Real JSDoc + decorator", async () => {
    const sb = createSandbox(
      "p2f5-ts-tpl",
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
          "  @Dec(`prefix ${/* ` */ (1)}",
          "  /** FAKE DOC",
          "  */ `) leakMethod() { return 1; }",
          "",
          "  /** Real JSDoc summary */",
          '  @Dec(`prefix ${"`"}`)',
          "  droppedMethod() { return 2; }",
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
      assert.strictEqual(out.status, 0, `outline failed: ${out.stdout}`);
      const allSyms = (out.json.result.symbols || []).flatMap((s) => [s, ...(s.children || [])]);
      const byName = new Map(allSyms.map((s) => [s.name, s]));

      assert.strictEqual(
        byName.get("leakMethod")?.doc,
        undefined,
        `c80 outline leaked FAKE DOC from template literal: ${JSON.stringify(byName.get("leakMethod"))}`,
      );
      assert.strictEqual(
        byName.get("droppedMethod")?.doc,
        "Real JSDoc summary",
        `c80 outline dropped Real JSDoc summary: ${JSON.stringify(byName.get("droppedMethod"))}`,
      );

      const body = await sb.c80(["body", "src/dec.ts::C.droppedMethod", "--root", sb.ws, "--json"]);
      assert.strictEqual(body.status, 0, `body failed: ${body.stdout}`);
      assert.strictEqual(
        body.json.result.startLine,
        7,
        `c80 body dropped leading JSDoc & decorator (expected startLine 7, got ${body.json.result.startLine})`,
      );
    } finally {
      await sb.cleanup();
    }
  });
});

// ============================================================================
// P2-F6 [MEDIUM] (Section 4C):
// `resolveRustTypeByName` (`src/cli/addressing.ts:718-725`) runs
// `preferWorkspaceScopeCandidates` BEFORE `ex.definition()` collapse and
// returns early when `pool.length === 1`, even when that sole in-root candidate
// is a `pub use ext_dep::Heard;` re-export rather than a struct declaration!
// LIVE regression: `c80 shape Heard --lang rs --root app` reports
// `definedIn: app/src/lib.rs, definedLine: 1` (the `pub use` line!) instead of
// the canonical struct declaration `ext_dep/src/lib.rs:10`.
// ============================================================================
test(
  "P2-F6 [MEDIUM] (Live Rust, Section 4C): c80 shape on a pub use re-exported local path-dep type MUST report canonical definedIn & definedLine in ext_dep, not the pub use line",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("p2f6-reexp-shape", {
      "ext_dep/Cargo.toml": '[package]\nname = "ext_dep"\nversion = "0.1.0"\nedition = "2021"\n',
      "ext_dep/src/lib.rs": [
        "// line 1",
        "// line 2",
        "// line 3",
        "// line 4",
        "// line 5",
        "// line 6",
        "// line 7",
        "// line 8",
        "// line 9",
        "pub struct Heard { pub ext_val: u64 }",
        "",
      ].join("\n"),
      "app/Cargo.toml":
        '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\next_dep = { path = "../ext_dep" }\n',
      "app/src/lib.rs": "pub use ext_dep::Heard;\n",
    });
    try {
      const appDir = path.join(sb.ws, "app");
      spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: appDir, encoding: "utf8", timeout: 60000 });

      const sh = await sb.c80(["shape", "Heard", "--lang", "rs", "--root", appDir, "--json"]);
      assert.strictEqual(sh.status, 0, `shape failed: ${sh.stdout}`);
      assert.strictEqual(
        canon(sh.json.result.definedIn),
        canon(path.join(sb.ws, "ext_dep/src/lib.rs")),
        `expected definedIn to point to ext_dep/src/lib.rs, got ${sh.json.result.definedIn}:${sh.json.result.definedLine}`,
      );
      assert.strictEqual(
        sh.json.result.definedLine,
        10,
        `expected definedLine 10 in ext_dep/src/lib.rs, got ${sh.json.result.definedLine}`,
      );
    } finally {
      await sb.cleanup();
    }
  },
);

// ============================================================================
// P2-F7 [MEDIUM] (P1c-F1 Carryover / Sections 2B & 3A):
// `normalizeRustTypeExpr` (`src/cli/addressing.ts:3439`) and
// `endsWithRustGenericKeywordClose` (`:3419, :3422`) treat `#` as a keyword
// boundary (`[^A-Za-z0-9_]`), corrupting raw-identifier keyword paths like
// `r#for :: Ping`, `r#const :: Type`, and `r#impl<T> ::Assoc` with a spurious
// space before `::`. In LIVE Rust with two `Ping` traits (`r#for::Ping` and
// `other::Ping`) and `impl r#for :: Ping for S`, querying
// `src/lib.rs::r#for::Ping for S::ping` fails to match at Tier 3 and falsely
// refuses as `ambiguous-symbol`!
// ============================================================================
test("P2-F7 [MEDIUM] (Unit + Live Rust, P1c-F1): normalizeRustTypeExpr MUST NOT treat `r#for`/`r#const`/`r#impl` raw idents as keywords before ` ::`", async (t) => {
  const { normalizeRustTypeExpr, parseRustImplSpec } = loadCliModules();

  await t.test("unit: r#for :: Ping, r#const :: Type, r#impl<T> ::Assoc", () => {
    assert.strictEqual(normalizeRustTypeExpr("r#for :: Ping"), "r#for::Ping");
    assert.strictEqual(normalizeRustTypeExpr("r#const :: Type"), "r#const::Type");
    assert.strictEqual(normalizeRustTypeExpr("r#impl<T> ::Assoc"), "r#impl<T>::Assoc");
    const parsed = parseRustImplSpec("impl r#for :: Ping for S");
    assert.strictEqual(parsed?.traitPath, "r#for::Ping");
  });

  await t.test(
    "live Rust: c80 callers on `src/lib.rs::r#for::Ping for S::ping` MUST disambiguate `impl r#for :: Ping for S` from `impl other::Ping for S`",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("p2f7-raw-kw-path", {
        "Cargo.toml": '[package]\nname = "rhash"\nversion = "0.1.0"\nedition = "2021"\n',
        "src/lib.rs": [
          "pub mod r#for {",
          "    pub trait Ping { fn ping(&self) -> usize; }",
          "}",
          "pub mod other {",
          "    pub trait Ping { fn ping(&self) -> usize; }",
          "}",
          "pub struct S;",
          "impl r#for :: Ping for S {",
          "    fn ping(&self) -> usize { 1 }",
          "}",
          "impl other::Ping for S {",
          "    fn ping(&self) -> usize { 2 }",
          "}",
          "",
        ].join("\n"),
      });
      try {
        const chk = spawnSync("cargo", ["check", "--offline"], { cwd: sb.ws, encoding: "utf8", timeout: 60000 });
        assert.strictEqual(chk.status, 0, `fixture must compile: ${chk.stderr}`);

        const res = await sb.c80(["callers", "src/lib.rs::r#for::Ping for S::ping", "--root", sb.ws, "--json"]);
        assert.strictEqual(
          res.status,
          0,
          `c80 callers failed to match impl r#for :: Ping for S against r#for::Ping for S::ping: ${res.stdout}`,
        );
        assert.strictEqual(res.json.result.line, 9);
      } finally {
        await sb.cleanup();
      }
    },
  );
});

// ============================================================================
// VERIFIED PHASE 2 CONTROLS (Sections 4A, 4B, 4C, 5, P1c-F1, P1c-F2)
// ============================================================================
test("CONTROLS-P2 (Unit + Live Rust/Go/TS): verified clean Phase 2 surfaces", async (t) => {
  const {
    normalizeRustTypeExpr,
    extractAttachedDocSummary,
    cargoManifestNeedsUnlockedMetadata,
    rustAnalyzerInitOptionsFor,
    languagesAtRoot,
    MAX_AUTO_RUST_ROOTS,
  } = loadCliModules();

  await t.test("P1c-F1 & P1c-F2 unit controls: `: ::`, `= ::`, const generics, Rust/C# multiline attrs, non-doc before doc, nested Rust comments", () => {
    assert.strictEqual(normalizeRustTypeExpr("foo :: bar"), "foo::bar");
    assert.strictEqual(normalizeRustTypeExpr("a :: b :: c"), "a::b::c");
    assert.strictEqual(normalizeRustTypeExpr("T: ::core::fmt::Debug"), "T: ::core::fmt::Debug");
    assert.strictEqual(normalizeRustTypeExpr("Item = ::core::option::Option<T>"), "Item = ::core::option::Option<T>");
    assert.strictEqual(normalizeRustTypeExpr("const N: usize"), "const N: usize");
    assert.strictEqual(
      normalizeRustTypeExpr("impl<const N: usize> Trait for [u8; N]"),
      "impl<const N: usize> Trait for [u8; N]",
    );

    assert.strictEqual(
      extractAttachedDocSummary(['#[deprecated(note = "line 1', 'line 2")]', "/** Real doc */", "pub fn f() -> i32 { 1 }"], 3, 3, "rust"),
      "Real doc",
    );
    assert.strictEqual(
      extractAttachedDocSummary(["/* non-doc", " * comment */", "/// Real doc", "pub fn f() -> i32 { 1 }"], 3, 3, "rust"),
      "Real doc",
    );
    assert.strictEqual(
      extractAttachedDocSummary(["/* /* /** fake */ */ */", "pub fn f() -> i32 { 1 }"], 1, 1, "rust"),
      undefined,
    );
    assert.strictEqual(
      extractAttachedDocSummary(['[Obsolete($"""', "/// fake xml doc", '""")] public void F() {}'], 2, 2, "csharp"),
      undefined,
    );
    assert.strictEqual(
      extractAttachedDocSummary(['#[doc = r#"', "/**", '"#)] pub fn f() {}'], 2, 2, "rust"),
      undefined,
    );
  });

  await t.test("Section 4B unit controls: [lib]/[[bin]]/[[test]]/build.rs/comments/multiline-desc keep --locked; 12 TS packages do not starve Rust; depth-1 standalone + depth-2 workspace ordering", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c80-p2-ctrl-4b-"));
    try {
      const mk = (name, toml) => {
        const d = path.join(dir, name);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "Cargo.toml"), toml, "utf8");
        return d;
      };
      for (const [label, toml] of [
        ["lib", '[package]\nname = "a"\n[lib]\npath = "src/custom.rs"\n'],
        ["bin", '[package]\nname = "a"\n[[bin]]\nname = "a"\npath = "src/main.rs"\n'],
        ["test", '[package]\nname = "a"\n[[test]]\nname = "t"\npath = "tests/t.rs"\n'],
        ["bench", '[package]\nname = "a"\n[[bench]]\nname = "b"\npath = "benches/b.rs"\n'],
        ["example", '[package]\nname = "a"\n[[example]]\nname = "e"\npath = "examples/e.rs"\n'],
        ["build", '[package]\nname = "a"\nbuild = "build.rs"\n'],
        ["comment", '[package]\nname = "a"\n# [workspace]\n# foo = { path = "../foo" }\n'],
        ["desc", '[package]\nname = "a"\ndescription = """\n[workspace]\n"""\n'],
      ]) {
        const d = mk(label, toml);
        assert.strictEqual(cargoManifestNeedsUnlockedMetadata(d), false, `${label} must keep --locked`);
        assert.deepStrictEqual(rustAnalyzerInitOptionsFor(d).cargo.extraArgs, ["--locked"]);
      }

      for (const [label, toml] of [
        ["dep-inline", '[package]\nname = "a"\n[dependencies]\nfoo = { version = "1", path = "../foo" }\n'],
        ["dev-sub", '[package]\nname = "a"\n[dev-dependencies.bar]\npath = "../bar"\n'],
        ["target-cfg", "[package]\nname = \"a\"\n[target.'cfg(unix)'.dependencies]\nbaz = { path = \"../baz\" }\n"],
        ["ws-deps", '[workspace]\nmembers = []\n[workspace.dependencies]\nfoo = "1"\n'],
      ]) {
        const d = mk(label, toml);
        assert.strictEqual(cargoManifestNeedsUnlockedMetadata(d), true, `${label} must return true`);
      }

      // 12 depth-1 TS packages BEFORE 2 depth-1 Rust workspaces must NOT starve Rust.
      const poly = path.join(dir, "poly");
      const files = {};
      for (let i = 1; i <= 12; i++) files[`a_ts_${String(i).padStart(2, "0")}/tsconfig.json`] = "{}";
      files["z_rust_1/Cargo.toml"] = "[workspace]\nmembers = []\n";
      files["z_rust_1/Cargo.lock"] = "# lock\n";
      files["z_rust_2/Cargo.toml"] = "[workspace]\nmembers = []\n";
      files["z_rust_2/Cargo.lock"] = "# lock\n";
      writeFiles(poly, files);
      const roots = languagesAtRoot(poly);
      const rustRoots = roots.filter((r) => r.languageId === "rust").map((r) => path.relative(poly, r.projectRoot));
      assert.deepStrictEqual(rustRoots, ["z_rust_1", "z_rust_2"]);
      assert.strictEqual(MAX_AUTO_RUST_ROOTS, 4);

      // Depth-1 locked standalone + depth-2 locked [workspace] + depth-2 locked standalone (skipped).
      const tiered = path.join(dir, "tiered");
      writeFiles(tiered, {
        "a_standalone/Cargo.toml": '[package]\nname = "a"\n',
        "a_standalone/Cargo.lock": "# lock\n",
        "nest/ws/Cargo.toml": "[workspace]\nmembers = []\n",
        "nest/ws/Cargo.lock": "# lock\n",
        "nest/other_standalone/Cargo.toml": '[package]\nname = "o"\n',
        "nest/other_standalone/Cargo.lock": "# lock\n",
      });
      const tieredRust = languagesAtRoot(tiered)
        .filter((r) => r.languageId === "rust")
        .map((r) => path.relative(tiered, r.projectRoot));
      assert.deepStrictEqual(tieredRust, ["a_standalone", "nest/ws"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "Section 4B + 4C live Rust controls: shapeBatch, workspace member subdir --root, symlink --root, external --file bypass, and lockless crates.io dep keeps Cargo.lock absent",
    { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
    async () => {
      const sb = createSandbox("ctrl-rust-4bc", {
        "rust/Cargo.toml": '[workspace]\nmembers = ["crates/member_a", "crates/member_b"]\nresolver = "2"\n',
        "rust/crates/member_a/Cargo.toml": '[package]\nname = "member_a"\nversion = "0.1.0"\nedition = "2021"\n',
        "rust/crates/member_a/src/lib.rs": "pub struct Heard { pub from_a: u32 }\npub struct OnlyA { pub x: u8 }\n",
        "rust/crates/member_b/Cargo.toml": '[package]\nname = "member_b"\nversion = "0.1.0"\nedition = "2021"\n',
        "rust/crates/member_b/src/lib.rs": "pub struct Heard { pub from_b: u64 }\npub struct OnlyB { pub y: u16 }\n",
        "reg_crate/Cargo.toml":
          '[package]\nname = "regdep"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nserde = "1"\n',
        "reg_crate/src/lib.rs": "pub struct LocalThing { pub n: usize }\n",
      });
      try {
        spawnSync("cargo", ["generate-lockfile", "--offline"], {
          cwd: path.join(sb.ws, "rust"),
          encoding: "utf8",
          timeout: 60000,
        });
        const memA = path.join(sb.ws, "rust/crates/member_a");
        const symA = path.join(sb.baseDir, "sym-member-a");
        fs.symlinkSync(memA, symA, "dir");

        // Subdirectory `--root` inside Cargo [workspace] resolves member_a in BOTH single and shapeBatch.
        const single = await sb.c80(["shape", "Heard", "--lang", "rs", "--root", memA, "--json"]);
        assert.strictEqual(single.status, 0);
        assert.strictEqual(canon(single.json.result.definedIn), canon(path.join(memA, "src/lib.rs")));

        const batch = await sb.c80(["shape", "Heard", "OnlyA", "--lang", "rs", "--root", memA, "--json"]);
        assert.strictEqual(batch.status, 0);
        assert.strictEqual(batch.json.result.results[0].ok, true);
        assert.strictEqual(canon(batch.json.result.results[0].result.definedIn), canon(path.join(memA, "src/lib.rs")));

        // Symlinked `--root` resolves member_a cleanly.
        const symRes = await sb.c80(["shape", "Heard", "--lang", "rs", "--root", symA, "--json"]);
        assert.strictEqual(symRes.status, 0);
        assert.strictEqual(canon(symRes.json.result.definedIn), canon(path.join(memA, "src/lib.rs")));

        // Relative external `--file` bypasses `--root` in BOTH single and shapeBatch.
        const extBatch = await sb.c80([
          "shape",
          "Heard",
          "OnlyB",
          "--file",
          "../member_b/src/lib.rs",
          "--root",
          memA,
          "--json",
        ]);
        assert.strictEqual(extBatch.status, 0);
        assert.strictEqual(
          canon(extBatch.json.result.results[0].result.definedIn),
          canon(path.join(sb.ws, "rust/crates/member_b/src/lib.rs")),
        );

        // Lockless standalone crate with crates.io dep `serde = "1"` keeps Cargo.lock absent.
        const regDir = path.join(sb.ws, "reg_crate");
        const regRes = await sb.c80(["shape", "LocalThing", "--lang", "rs", "--root", regDir, "--wait-ready", "15000", "--json"]);
        assert.strictEqual(regRes.status, 0);
        assert.strictEqual(fs.existsSync(path.join(regDir, "Cargo.lock")), false, "Cargo.lock must NOT be created");
      } finally {
        await sb.cleanup();
      }
    },
  );

  await t.test(
    "Section 4C live Go controls: shapeBatch, pkg.Type + --root, and external --file bypass",
    { skip: !HAS_GO ? "gopls or go unavailable" : false },
    async () => {
      const sb = createSandbox("ctrl-go-4c", {
        "go.mod": "module example.com/goroot\n\ngo 1.21\n",
        "pkga/a.go": "package pkga\ntype Heard struct { A int }\ntype ExtraA struct { X string }\n",
        "pkgb/b.go": "package pkgb\ntype Heard struct { B string }\ntype ExtraB struct { Y bool }\n",
      });
      try {
        const pkgA = path.join(sb.ws, "pkga");
        const batch = await sb.c80(["shape", "Heard", "ExtraA", "--lang", "go", "--root", pkgA, "--json"]);
        assert.strictEqual(batch.status, 0);
        assert.strictEqual(canon(batch.json.result.results[0].result.definedIn), canon(path.join(pkgA, "a.go")));

        const qual = await sb.c80(["shape", "pkga.Heard", "--lang", "go", "--root", pkgA, "--json"]);
        assert.strictEqual(qual.status, 0);
        assert.strictEqual(canon(qual.json.result.definedIn), canon(path.join(pkgA, "a.go")));

        const extBatch = await sb.c80(["shape", "Heard", "ExtraB", "--file", "../pkgb/b.go", "--root", pkgA, "--json"]);
        assert.strictEqual(extBatch.status, 0);
        assert.strictEqual(
          canon(extBatch.json.result.results[0].result.definedIn),
          canon(path.join(sb.ws, "pkgb/b.go")),
        );
      } finally {
        await sb.cleanup();
      }
    },
  );

  await t.test("Section 5 live TS controls: multi-byte UTF-8 exact byte cap, extreme tight budgets (1/10/50/100), mixed batch ok+ambiguous+not-found, and c80 pack --usages regression check", async () => {
    const utf8Callers = Array.from(
      { length: 20 },
      (_, i) => `export function call_${i}() { /* 日本語テスト🚀コメント_${i} */ return utfTarget("αβγδεζηθ_${i}"); }`,
    ).join("\n");
    const ambFile = Array.from(
      { length: 40 },
      (_, i) => `export namespace N${i} { export function dupSym() { return ${i}; } }`,
    ).join("\n");
    const sb = createSandbox(
      "ctrl-ts-s5",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src"],
        }),
        "src/utf.ts": `export function utfTarget(s: string): number { return s.length; }\n${utf8Callers}\n`,
        "src/amb.ts": `${ambFile}\n`,
      },
      { linkTs: true },
    );
    try {
      // Multi-byte UTF-8 exact byte enforcement at --budget 100 (400 B) and --budget 300 (1200 B).
      for (const b of [100, 300]) {
        const txt = await sb.c80(["callers", "src/utf.ts::utfTarget", "--usages", "--budget", String(b), "--root", sb.ws]);
        assert.strictEqual(txt.status, 0);
        const bytes = Buffer.byteLength(txt.stdout, "utf8");
        assert.ok(bytes <= b * 4, `multi-byte UTF-8 --budget ${b} exceeded ${b * 4} B: got ${bytes} B`);
      }

      // Extreme tight budgets (--budget 1, 10, 50) never crash/loop, preserve blastCount=20, truncated=true, provenZero=false.
      for (const b of [1, 10, 50]) {
        const res = await sb.c80([
          "callers",
          "src/utf.ts::utfTarget",
          "--usages",
          "--budget",
          String(b),
          "--root",
          sb.ws,
          "--json",
        ]);
        assert.strictEqual(res.status, 0);
        assert.strictEqual(res.json.result.blastCount, 20);
        assert.strictEqual(res.json.result.truncated, true);
        assert.strictEqual(res.json.result.provenZero, false);
        assert.ok(res.json.result.callers.length >= 0);
      }

      // Batch mixing ok + ambiguous + not-found obeys exact byte cap & total count accounting.
      const batchTxt = await sb.c80([
        "callers",
        "src/utf.ts::utfTarget",
        "src/amb.ts::dupSym",
        "src/utf.ts::missingFn",
        "--budget",
        "400",
        "--root",
        sb.ws,
      ]);
      assert.strictEqual(batchTxt.status, 0);
      assert.ok(Buffer.byteLength(batchTxt.stdout, "utf8") <= 1600);

      // `c80 pack --usages` regression check: still returns callers + usages cleanly.
      const pk = await sb.c80(["pack", "src/utf.ts::utfTarget", "--usages", "--root", sb.ws, "--json"]);
      assert.strictEqual(pk.status, 0);
      assert.ok((pk.json.result.callers?.entries?.length ?? 0) > 0, "pack --usages must preserve callers");
      assert.ok((pk.json.result.callers?.usages?.length ?? 0) > 0, "pack --usages must preserve usage windows");
    } finally {
      await sb.cleanup();
    }
  });
});
