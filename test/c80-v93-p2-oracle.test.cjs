"use strict";

// Blind Oracle contract tests for Session 4G (`c80` v0.7.1) Phase 2:
//   Section 4A: `SKIP_DIRS` additions (`spikes`, `scratch`, `sessions`,
//               case-insensitive) across Rust, TypeScript, Go, Python, and C#
//               in `languagesAtRoot` and `discoverWorkspaceLanguages`, direct
//               `--root` inside skipped dirs, and live CLI Rust+TS isolation.
//   Section 4B: Bounded, zero-mutation multi-workspace Rust discovery
//               (`MAX_AUTO_RUST_ROOTS === 4`, deterministic BFS, tiered
//               workspace/depth priority, lockless nested crate skip, root
//               `Cargo.toml` retention, direct `projectRootForFile` & `--root`
//               targeting, `rustAnalyzerInitOptionsFor` `--locked` contract,
//               and live zero-mutation E2E for multi-workspace & standalone
//               lockless crates).
//   Section 4C: `--root` workspace candidate preference in Rust & Go `shape`
//               ambiguity (`preferWorkspaceScopeCandidates`, live Rust local
//               `path =` dep collision + explicit external `--file` override +
//               in-root duplicate refusal, and live Go `replace => ../ext`
//               collision + explicit external `--file` override + duplicate
//               refusal).
//   Section 5:  `c80 callers --budget <tokens>` parity
//               (`DEFAULT_CALLERS_BUDGET === 2000`,
//               `CALLERS_SHELL_SAFE_BYTES === 9500`, CLI `--budget` validation,
//               live TS & Rust single-target default / tight / `--budget 0`
//               behavior, reverse-priority trimming `reach -> usages -> callers`,
//               `provenZero: false` epistemic honesty under `--budget` trim,
//               and live TS multi-target batch budgeting + omission footer).
//
// Strictly black-box against `node dist/c80.cjs` and the documented exported
// contract surface in `session-v93/goal.md`. Zero reads of `src/` internals.
//
// Run: SKIP_LIVE=1 node --test test/c80-v93-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const AGENT_ID = "v93-p2-l1-oracle";
const SHELL_SAFE_BYTES = 9_500;

const ACTOR_ENV_VARS = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
];

// ---------------------------------------------------------------------------
// Host toolchain probes (black-box)
// ---------------------------------------------------------------------------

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
const HAS_GO = hasBinary("gopls") && hasBinary("go");

// ---------------------------------------------------------------------------
// Public exported contract bundle (bundled into os.tmpdir(), zero repo files)
// ---------------------------------------------------------------------------

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v93p2-mod-"));
const bundleOutfile = path.join(bundleDir, "contract.cjs");
let contractMod = null;
let contractBundleError = null;

try {
  esbuild.buildSync({
    stdin: {
      contents: [
        'export * as projectPool from "./src/cli/projectPool";',
        'export * as addressing from "./src/cli/addressing";',
        'export * as callersCore from "./src/cli/callersCore";',
      ].join("\n"),
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    outfile: bundleOutfile,
    format: "cjs",
    platform: "node",
  });
  contractMod = require(bundleOutfile);
} catch (err) {
  contractBundleError = err;
}

function getContract() {
  assert.strictEqual(
    contractBundleError,
    null,
    `failed to bundle public contract exports: ${contractBundleError?.message}`,
  );
  assert.ok(contractMod, "contract module bundle missing");
  return contractMod;
}

// ---------------------------------------------------------------------------
// Sandbox & process-reap bookkeeping (isolated C80_RUNTIME_DIR, zero orphans)
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();
const tempDirsToClean = new Set([bundleDir]);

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

function mkTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93p2-${prefix}-`));
  tempDirsToClean.add(dir);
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
  const res = spawnSync("git", ["init", "-q"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
  if (res.status !== 0) {
    const gitDir = path.join(dir, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
}

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `repo typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function generateCargoLockOffline(manifestDir) {
  const res = spawnSync("cargo", ["generate-lockfile", "--offline"], {
    cwd: manifestDir,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(
    res.status,
    0,
    `cargo generate-lockfile --offline failed in ${manifestDir}:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  const lockPath = path.join(manifestDir, "Cargo.lock");
  assert.ok(fs.existsSync(lockPath), `expected Cargo.lock to be generated at ${lockPath}`);
  return lockPath;
}

function minimalCargoToml(name, extra = "") {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${extra}`;
}

function minimalCargoLock(name) {
  return `version = 4\n\n[[package]]\nname = "${name}"\nversion = "0.1.0"\n`;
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
  env.C80_AGENT_ID = AGENT_ID;
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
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
        reject(
          new Error(
            `c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        const trimmed = stdout.trim();
        if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
          parseError = new Error(`stdout is not a single JSON object: ${JSON.stringify(stdout)}`);
        } else {
          try {
            json = JSON.parse(trimmed);
          } catch (err) {
            parseError = err;
          }
        }
      }
      resolve({ status, signal, stdout, stderr, json, parseError });
    });
  });
}

function extractRootFromArgs(args, cwd) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--root" && i + 1 < args.length) {
      return canon(path.resolve(cwd, args[i + 1]));
    }
    if (a.startsWith("--root=")) {
      const val = a.slice("--root=".length);
      if (val) return canon(path.resolve(cwd, val));
    }
  }
  return null;
}

function listPsEntries() {
  if (process.platform === "win32") return [];
  const res = spawnSync("ps", ["-eo", "pid=,ppid=,args="], {
    encoding: "utf8",
    timeout: 10000,
  });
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
  for (const rootDir of sb.roots) {
    if (!fs.existsSync(rootDir) || !fs.existsSync(sb.runtimeDir)) continue;
    try {
      const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", rootDir, "--json"], {
        cwd: rootDir,
        env: buildCliEnv(sb.runtimeDir, sb.envExtra),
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
      // best-effort status lookup
    }
  }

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
      if (e.command.includes("c80d")) {
        sb.daemonPids.add(e.pid);
      } else {
        sb.childPids.add(e.pid);
      }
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
    const alive = [...pids].filter((pid) => isPidAlive(pid));
    if (alive.length === 0) return [];
    await sleep(60);
  }
  return [...pids].filter((pid) => isPidAlive(pid));
}

function createSandbox(prefix, files, opts = {}) {
  const { initGit = true, linkTs = false, envExtra = {} } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93p2-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (files && Object.keys(files).length > 0) writeFiles(ws, files);
  if (linkTs) linkTypeScript(ws);

  const canonWs = canon(ws);
  const sb = {
    baseDir,
    runtimeDir,
    ws: canonWs,
    envExtra,
    roots: new Set([canonWs]),
    daemonPids: new Set(),
    childPids: new Set(),
    cleaned: false,
    trackRoot(dir) {
      this.roots.add(canon(dir));
    },
    async c80(args, callOpts = {}) {
      const cwd = callOpts.cwd ?? this.ws;
      const explicitRoot = extractRootFromArgs(args, cwd);
      if (explicitRoot) this.roots.add(explicitRoot);
      const res = await runC80(args, {
        cwd,
        runtimeDir: this.runtimeDir,
        envExtra: { ...this.envExtra, ...(callOpts.envExtra ?? {}) },
        timeoutMs: callOpts.timeoutMs ?? 120000,
      });
      snapshotSandboxDaemons(this);
      return res;
    },
    async cleanup() {
      if (this.cleaned) return;
      this.cleaned = true;
      const runningStatuses = [];
      let survivors = [];
      try {
        snapshotSandboxDaemons(this);
        for (const rootDir of [...this.roots]) {
          if (!fs.existsSync(rootDir)) continue;
          await runC80(["stop", "--root", rootDir, "--json"], {
            cwd: rootDir,
            runtimeDir: this.runtimeDir,
            envExtra: this.envExtra,
            timeoutMs: 30000,
          }).catch(() => {});
          const st = await runC80(["status", "--root", rootDir, "--json"], {
            cwd: rootDir,
            runtimeDir: this.runtimeDir,
            envExtra: this.envExtra,
            timeoutMs: 15000,
          }).catch(() => null);
          runningStatuses.push({ rootDir, running: st?.json?.result?.running });
        }

        const allPids = new Set([...this.daemonPids, ...this.childPids]);
        survivors = await waitPidsExit(allPids, 6000);
        if (survivors.length > 0) {
          for (const pid of survivors) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // already exited
            }
          }
          await waitPidsExit(survivors, 2000);
        }
      } finally {
        fs.rmSync(this.baseDir, { recursive: true, force: true });
        activeSandboxes.delete(this);
      }

      for (const { rootDir, running } of runningStatuses) {
        assert.strictEqual(
          running,
          false,
          `c80 status --root ${rootDir} --json must report running: false after stop`,
        );
      }
      assert.deepStrictEqual(
        survivors,
        [],
        `sandbox ${prefix} left surviving daemon/LSP PIDs after c80 stop: ${survivors.join(", ")}`,
      );
    },
  };

  activeSandboxes.add(sb);
  return sb;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await sb.cleanup().catch(() => {});
  }
  for (const dir of [...tempDirsToClean]) {
    fs.rmSync(dir, { recursive: true, force: true });
    tempDirsToClean.delete(dir);
  }
  const alive = await waitPidsExit(trackedPids, 3000);
  if (alive.length > 0) {
    for (const pid of alive) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    assert.deepStrictEqual(
      alive,
      [],
      `orphan c80d/LSP PIDs survived suite teardown: ${alive.join(", ")}`,
    );
  }
});

// ---------------------------------------------------------------------------
// Shared JSON-envelope assertion helpers
// ---------------------------------------------------------------------------

function assertJsonOk(res, expectedCommand, ctx) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${ctx}: invalid JSON stdout: ${res.parseError?.message}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(
    res.status,
    0,
    `${ctx}: expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(res.json?.ok, true, `${ctx}: expected json.ok === true: ${res.stdout}`);
  assert.strictEqual(
    res.json?.command,
    expectedCommand,
    `${ctx}: expected command === ${expectedCommand}: ${res.stdout}`,
  );
  assert.ok(res.json?.result && typeof res.json.result === "object", `${ctx}: missing result object`);
  return res.json.result;
}

function assertJsonError(res, expectedCommand, expectedCode, ctx) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${ctx}: invalid JSON stdout: ${res.parseError?.message}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(
    res.status,
    2,
    `${ctx}: expected exit 2 (${expectedCode}), got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(res.json?.ok, false, `${ctx}: expected json.ok === false: ${res.stdout}`);
  assert.strictEqual(
    res.json?.command,
    expectedCommand,
    `${ctx}: expected command === ${expectedCommand}: ${res.stdout}`,
  );
  assert.strictEqual(
    res.json?.error?.code,
    expectedCode,
    `${ctx}: expected error.code === ${expectedCode}, got ${res.json?.error?.code}: ${res.stdout}`,
  );
  assert.ok(
    typeof res.json?.error?.message === "string" && res.json.error.message.length > 0,
    `${ctx}: error.message must be a non-empty string`,
  );
  return res.json.error;
}

function relFrom(root, absPath) {
  const rel = path.relative(canon(root), canon(absPath)).replace(/\\/g, "/");
  return rel === "" ? "." : rel;
}

function summarizeDiscovered(entries, root) {
  return entries.map((e) => ({
    languageId: e.languageId,
    rel: relFrom(root, e.projectRoot),
  }));
}

function rustRootsRel(entries, root) {
  return entries
    .filter((e) => e.languageId === "rust")
    .map((e) => relFrom(root, e.projectRoot));
}

// ===========================================================================
// Section 4A: `SKIP_DIRS` additions (`spikes`, `scratch`, `sessions`)
// ===========================================================================

test("Section 4A (Unit): languagesAtRoot and discoverWorkspaceLanguages skip spikes/scratch/sessions (case-insensitive) across all 5 languages while explicit direct roots still detect", () => {
  const { projectPool } = getContract();
  assert.strictEqual(typeof projectPool.languagesAtRoot, "function", "languagesAtRoot must be exported");
  assert.strictEqual(
    typeof projectPool.discoverWorkspaceLanguages,
    "function",
    "discoverWorkspaceLanguages must be exported",
  );

  const dirVariants = ["spikes", "SPIKES", "scratch", "Scratch", "sessions", "SESSIONS"];

  for (const dirName of dirVariants) {
    // Case 1: Root TS repo with depth-2 manifests (including LOCKED Rust!) inside <dirName>/
    const wsWithRootTs = mkTempDir(`s4a-ts-${dirName.toLowerCase()}`);
    try {
      initGitRepo(wsWithRootTs);
      writeFiles(wsWithRootTs, {
        "package.json": JSON.stringify({ name: "host-repo", version: "1.0.0" }) + "\n",
        "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }) + "\n",
        "src/index.ts": "export const hostValue = 1;\n",
        [`${dirName}/alt-crate/Cargo.toml`]: minimalCargoToml("alt_crate"),
        [`${dirName}/alt-crate/Cargo.lock`]: minimalCargoLock("alt_crate"),
        [`${dirName}/alt-crate/src/lib.rs`]: "pub struct TapeIndex { pub len: usize }\n",
        [`${dirName}/lockless-crate/Cargo.toml`]: minimalCargoToml("lockless_crate"),
        [`${dirName}/lockless-crate/src/lib.rs`]: "pub struct LocklessSpike { pub n: u32 }\n",
        [`${dirName}/ts-spike/package.json`]: JSON.stringify({ name: "ts-spike", version: "1.0.0" }) + "\n",
        [`${dirName}/ts-spike/tsconfig.json`]: JSON.stringify({ compilerOptions: { strict: true } }) + "\n",
        [`${dirName}/ts-spike/index.ts`]: "export const spikeTs = 1;\n",
        [`${dirName}/go-spike/go.mod`]: "module example.com/gospike\n\ngo 1.22\n",
        [`${dirName}/go-spike/main.go`]: "package gospike\nfunc Spike() {}\n",
        [`${dirName}/py-spike/pyproject.toml`]: '[project]\nname = "pyspike"\nversion = "0.1.0"\n',
        [`${dirName}/py-spike/app.py`]: "def spike():\n    return 1\n",
        [`${dirName}/cs-spike/Spike.csproj`]:
          '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
        [`${dirName}/cs-spike/Program.cs`]: "public class Spike {}\n",
      });

      const fromLangs = summarizeDiscovered(projectPool.languagesAtRoot(wsWithRootTs), wsWithRootTs);
      const fromDiscover = summarizeDiscovered(projectPool.discoverWorkspaceLanguages(wsWithRootTs), wsWithRootTs);

      assert.deepStrictEqual(
        fromLangs,
        [{ languageId: "typescript", rel: "." }],
        `[${dirName}] languagesAtRoot must skip all manifests inside ${dirName}/; got ${JSON.stringify(fromLangs)}`,
      );
      assert.deepStrictEqual(
        fromDiscover,
        [{ languageId: "typescript", rel: "." }],
        `[${dirName}] discoverWorkspaceLanguages must skip all manifests inside ${dirName}/; got ${JSON.stringify(fromDiscover)}`,
      );

      // Direct explicit `--root` inside <dirName>/<subpkg> MUST still detect its own manifest!
      const directCases = [
        { sub: `${dirName}/alt-crate`, expectedLang: "rust" },
        { sub: `${dirName}/lockless-crate`, expectedLang: "rust" },
        { sub: `${dirName}/ts-spike`, expectedLang: "typescript" },
        { sub: `${dirName}/go-spike`, expectedLang: "go" },
        { sub: `${dirName}/py-spike`, expectedLang: "python" },
        { sub: `${dirName}/cs-spike`, expectedLang: "csharp" },
      ];
      for (const dc of directCases) {
        const directRoot = path.join(wsWithRootTs, dc.sub);
        const directLangs = summarizeDiscovered(projectPool.languagesAtRoot(directRoot), directRoot);
        const directDiscover = summarizeDiscovered(projectPool.discoverWorkspaceLanguages(directRoot), directRoot);
        assert.ok(
          directLangs.some((e) => e.languageId === dc.expectedLang && e.rel === "."),
          `[${dirName}] direct languagesAtRoot(${dc.sub}) must detect ${dc.expectedLang}; got ${JSON.stringify(directLangs)}`,
        );
        assert.ok(
          directDiscover.some((e) => e.languageId === dc.expectedLang && e.rel === "."),
          `[${dirName}] direct discoverWorkspaceLanguages(${dc.sub}) must detect ${dc.expectedLang}; got ${JSON.stringify(directDiscover)}`,
        );
      }
    } finally {
      fs.rmSync(wsWithRootTs, { recursive: true, force: true });
      tempDirsToClean.delete(wsWithRootTs);
    }

    // Case 2: Repo with NO root manifest and depth-1 manifests directly inside <dirName>/
    const wsNoRoot = mkTempDir(`s4a-d1-${dirName.toLowerCase()}`);
    try {
      initGitRepo(wsNoRoot);
      writeFiles(wsNoRoot, {
        [`${dirName}/Cargo.toml`]: minimalCargoToml("direct_spike_rs"),
        [`${dirName}/Cargo.lock`]: minimalCargoLock("direct_spike_rs"),
        [`${dirName}/src/lib.rs`]: "pub fn direct_spike() -> i32 { 1 }\n",
        [`${dirName}/tsconfig.json`]: JSON.stringify({ compilerOptions: { strict: true } }) + "\n",
        [`${dirName}/go.mod`]: "module example.com/d1\n\ngo 1.22\n",
        [`${dirName}/pyproject.toml`]: '[project]\nname = "d1py"\nversion = "0.1.0"\n',
        [`${dirName}/Direct.csproj`]:
          '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
      });

      assert.deepStrictEqual(
        projectPool.languagesAtRoot(wsNoRoot),
        [],
        `[${dirName}] manifest-less repo languagesAtRoot must skip depth-1 ${dirName}/`,
      );
      assert.deepStrictEqual(
        projectPool.discoverWorkspaceLanguages(wsNoRoot),
        [],
        `[${dirName}] manifest-less repo discoverWorkspaceLanguages must skip depth-1 ${dirName}/`,
      );
    } finally {
      fs.rmSync(wsNoRoot, { recursive: true, force: true });
      tempDirsToClean.delete(wsNoRoot);
    }
  }
});

test(
  "Section 4A (Live E2E Rust + TS): repo with root TS + spikes/alt-crate (TapeIndex) must not resolve spikes/ on find or shape and must not create Cargo.lock or target/",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox(
      "s4a-live-spikes",
      {
        "package.json": JSON.stringify({ name: "root-ts-host", version: "1.0.0" }) + "\n",
        "tsconfig.json": JSON.stringify(
          { compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true }, include: ["src"] },
          null,
          2,
        ),
        "src/index.ts": "export interface RootRecord {\n  readonly recordId: number;\n  readonly tag: string;\n}\n",
        "spikes/alt-crate/Cargo.toml": minimalCargoToml("alt_crate"),
        "spikes/alt-crate/src/lib.rs":
          "pub struct TapeIndex {\n    pub offset: u64,\n    pub count: u32,\n}\n\npub fn ping_spike(x: u32) -> u32 {\n    x + 1\n}\n",
        "spikes/locked-crate/Cargo.toml": minimalCargoToml("locked_spike"),
        "spikes/locked-crate/src/lib.rs": "pub struct LockedSpikeIndex {\n    pub epoch: u64,\n}\n",
      },
      { linkTs: true },
    );

    try {
      const altCrateDir = path.join(sb.ws, "spikes/alt-crate");
      const lockedCrateDir = path.join(sb.ws, "spikes/locked-crate");
      generateCargoLockOffline(lockedCrateDir);

      // Rig sanity before running c80
      assert.strictEqual(fs.existsSync(path.join(altCrateDir, "Cargo.lock")), false);
      assert.strictEqual(fs.existsSync(path.join(altCrateDir, "target")), false);
      assert.strictEqual(fs.existsSync(path.join(lockedCrateDir, "target")), false);

      // 1. Root TS symbol resolves cleanly as TypeScript-only (not "multi")
      const findRoot = await sb.c80(["find", "RootRecord", "--root", sb.ws, "--json"]);
      const rootRes = assertJsonOk(findRoot, "find", "find RootRecord at root");
      assert.strictEqual(rootRes.languageId, "typescript", `root must auto-detect only TS, got ${rootRes.languageId}`);
      assert.ok(
        Array.isArray(rootRes.matches) && rootRes.matches.some((m) => m.symbol === "RootRecord"),
        `expected RootRecord in matches: ${JSON.stringify(rootRes.matches)}`,
      );

      // 2. `c80 find TapeIndex` and `c80 find LockedSpikeIndex` from repo root MUST NOT resolve spikes/* (exit 2 not-found)
      const findTape = await sb.c80(["find", "TapeIndex", "--root", sb.ws, "--json"]);
      assertJsonError(findTape, "find", "not-found", "find TapeIndex from root must not crawl spikes/alt-crate");

      const findLocked = await sb.c80(["find", "LockedSpikeIndex", "--root", sb.ws, "--json"]);
      assertJsonError(
        findLocked,
        "find",
        "not-found",
        "find LockedSpikeIndex from root must not crawl spikes/locked-crate",
      );

      // 3. `c80 shape TapeIndex` (auto and `--lang rs`) and `c80 shape LockedSpikeIndex --lang rs` MUST NOT resolve spikes/*
      const shapeAuto = await sb.c80(["shape", "TapeIndex", "--root", sb.ws, "--json"]);
      assert.strictEqual(shapeAuto.status, 2, `shape TapeIndex from root must fail exit 2, got ${shapeAuto.stdout}`);
      assert.strictEqual(shapeAuto.json?.ok, false);

      const shapeRs = await sb.c80(["shape", "TapeIndex", "--lang", "rs", "--root", sb.ws, "--json"]);
      assert.strictEqual(shapeRs.status, 2, `shape TapeIndex --lang rs from root must fail exit 2, got ${shapeRs.stdout}`);
      assert.strictEqual(shapeRs.json?.ok, false);

      const shapeLockedRs = await sb.c80(["shape", "LockedSpikeIndex", "--lang", "rs", "--root", sb.ws, "--json"]);
      assert.strictEqual(
        shapeLockedRs.status,
        2,
        `shape LockedSpikeIndex --lang rs from root must fail exit 2, got ${shapeLockedRs.stdout}`,
      );
      assert.strictEqual(shapeLockedRs.json?.ok, false);

      // 4. Strictly zero Cargo.lock or target/ created inside spikes/alt-crate (and zero target/ in spikes/locked-crate)
      assert.strictEqual(
        fs.existsSync(path.join(altCrateDir, "Cargo.lock")),
        false,
        "c80 must NOT create Cargo.lock inside spikes/alt-crate",
      );
      assert.strictEqual(
        fs.existsSync(path.join(altCrateDir, "target")),
        false,
        "c80 must NOT create target/ inside spikes/alt-crate",
      );
      assert.strictEqual(
        fs.existsSync(path.join(lockedCrateDir, "target")),
        false,
        "c80 must NOT create target/ inside spikes/locked-crate",
      );

      // 5. Explicit `--root spikes/alt-crate` STILL detects and resolves directly (and still creates zero Cargo.lock!)
      const directShape = await sb.c80(["shape", "TapeIndex", "--lang", "rs", "--root", altCrateDir, "--json"]);
      const directRes = assertJsonOk(directShape, "shape", "direct --root spikes/alt-crate shape TapeIndex");
      assert.strictEqual(
        canon(directRes.definedIn),
        canon(path.join(altCrateDir, "src/lib.rs")),
        "explicit --root inside spikes/alt-crate must resolve its own TapeIndex",
      );
      assert.ok(directRes.block.includes("offset"), `expected TapeIndex field offset in block:\n${directRes.block}`);
      assert.strictEqual(
        fs.existsSync(path.join(altCrateDir, "Cargo.lock")),
        false,
        "direct --root on standalone lockless spikes/alt-crate must NOT create Cargo.lock",
      );
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// Section 4B: Bounded, zero-mutation multi-workspace Rust discovery & --locked
// ===========================================================================

test("Section 4B (Unit): MAX_AUTO_RUST_ROOTS === 4, deterministic BFS, lockless skip, tiered priority, cap, and direct-root retention", () => {
  const { projectPool } = getContract();
  assert.strictEqual(projectPool.MAX_AUTO_RUST_ROOTS, 4, "MAX_AUTO_RUST_ROOTS must be exported and equal to 4");
  assert.strictEqual(typeof projectPool.languagesAtRoot, "function");
  assert.strictEqual(typeof projectPool.discoverWorkspaceLanguages, "function");
  assert.strictEqual(typeof projectPool.projectRootForFile, "function");

  // Sub-case 1: Multi-workspace repo with NO root Cargo.toml:
  //   depth-1 locked [workspace] roots (rust/, rust-linux/) + 9 depth-2 standalone crates (rust-pico/c1..c9, mix locked/lockless)
  {
    const ws = mkTempDir("s4b-multiws");
    try {
      initGitRepo(ws);
      const files = {
        "rust/Cargo.toml": '[workspace]\nresolver = "2"\nmembers = ["core_a"]\n',
        "rust/Cargo.lock": minimalCargoLock("core_a"),
        "rust/core_a/Cargo.toml": minimalCargoToml("core_a"),
        "rust/core_a/src/lib.rs": "pub fn a() -> i32 { 1 }\n",
        "rust-linux/Cargo.toml": '[workspace]\nresolver = "2"\nmembers = ["net_b"]\n',
        "rust-linux/Cargo.lock": minimalCargoLock("net_b"),
        "rust-linux/net_b/Cargo.toml": minimalCargoToml("net_b"),
        "rust-linux/net_b/src/lib.rs": "pub fn b() -> i32 { 2 }\n",
      };
      for (let i = 1; i <= 9; i += 1) {
        files[`rust-pico/c${i}/Cargo.toml`] = minimalCargoToml(`pico_c${i}`);
        files[`rust-pico/c${i}/src/lib.rs`] = `pub fn c${i}() -> i32 { ${i} }\n`;
        if (i <= 5) {
          files[`rust-pico/c${i}/Cargo.lock`] = minimalCargoLock(`pico_c${i}`);
        }
      }
      writeFiles(ws, files);

      const langsRust = rustRootsRel(projectPool.languagesAtRoot(ws), ws);
      const discoverRust = rustRootsRel(projectPool.discoverWorkspaceLanguages(ws), ws);
      assert.deepStrictEqual(
        langsRust,
        ["rust", "rust-linux"],
        `languagesAtRoot must discover ONLY [rust, rust-linux], got ${JSON.stringify(langsRust)}`,
      );
      assert.deepStrictEqual(
        discoverRust,
        ["rust", "rust-linux"],
        `discoverWorkspaceLanguages must discover ONLY [rust, rust-linux], got ${JSON.stringify(discoverRust)}`,
      );
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      tempDirsToClean.delete(ws);
    }
  }

  // Sub-case 2: NO root Cargo.toml, NO depth-1 Rust roots -> 6 depth-2 locked + 2 lockless crates -> skips lockless, caps at 4, sorted deterministically
  {
    const ws = mkTempDir("s4b-d2-cap");
    try {
      initGitRepo(ws);
      const files = {};
      for (let i = 1; i <= 6; i += 1) {
        files[`packages/k${i}/Cargo.toml`] = minimalCargoToml(`pkg_k${i}`);
        files[`packages/k${i}/Cargo.lock`] = minimalCargoLock(`pkg_k${i}`);
        files[`packages/k${i}/src/lib.rs`] = `pub fn k${i}() -> i32 { ${i} }\n`;
      }
      for (let i = 1; i <= 2; i += 1) {
        files[`packages/nolock${i}/Cargo.toml`] = minimalCargoToml(`nolock_${i}`);
        files[`packages/nolock${i}/src/lib.rs`] = `pub fn nl${i}() -> i32 { ${i} }\n`;
      }
      writeFiles(ws, files);

      const langsRust1 = rustRootsRel(projectPool.languagesAtRoot(ws), ws);
      const langsRust2 = rustRootsRel(projectPool.languagesAtRoot(ws), ws);
      const discoverRust = rustRootsRel(projectPool.discoverWorkspaceLanguages(ws), ws);

      const expected = ["packages/k1", "packages/k2", "packages/k3", "packages/k4"];
      assert.strictEqual(langsRust1.length, 4, `must cap at MAX_AUTO_RUST_ROOTS=4, got ${JSON.stringify(langsRust1)}`);
      assert.deepStrictEqual(langsRust1, expected, `must skip lockless and return deterministic first 4`);
      assert.deepStrictEqual(langsRust2, langsRust1, `must be deterministic across repeated calls`);
      assert.deepStrictEqual(discoverRust, expected, `discoverWorkspaceLanguages must match languagesAtRoot cap/order`);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      tempDirsToClean.delete(ws);
    }
  }

  // Sub-case 3: Tiered priority under cap 4 (parameterized: depth-1 workspace > depth-1 standalone; depth-2 workspace > depth-2 standalone)
  {
    const tierCases = [
      {
        label: "depth-1 [workspace] prioritized ahead of depth-1 standalone locked crates",
        files: {
          "a_s1/Cargo.toml": minimalCargoToml("a_s1"),
          "a_s1/Cargo.lock": minimalCargoLock("a_s1"),
          "a_s2/Cargo.toml": minimalCargoToml("a_s2"),
          "a_s2/Cargo.lock": minimalCargoLock("a_s2"),
          "a_s3/Cargo.toml": minimalCargoToml("a_s3"),
          "a_s3/Cargo.lock": minimalCargoLock("a_s3"),
          "a_s4/Cargo.toml": minimalCargoToml("a_s4"),
          "a_s4/Cargo.lock": minimalCargoLock("a_s4"),
          "z_ws1/Cargo.toml": '[workspace]\nmembers = ["m1"]\n',
          "z_ws1/Cargo.lock": minimalCargoLock("m1"),
          "z_ws1/m1/Cargo.toml": minimalCargoToml("m1"),
          "z_ws2/Cargo.toml": '[workspace]\nmembers = ["m2"]\n',
          "z_ws2/Cargo.lock": minimalCargoLock("m2"),
          "z_ws2/m2/Cargo.toml": minimalCargoToml("m2"),
        },
        mustInclude: ["z_ws1", "z_ws2", "a_s1", "a_s2"],
      },
      {
        label: "depth-2 [workspace] prioritized ahead of depth-2 standalone locked crates",
        files: {
          "pkg/a_c1/Cargo.toml": minimalCargoToml("a_c1"),
          "pkg/a_c1/Cargo.lock": minimalCargoLock("a_c1"),
          "pkg/a_c2/Cargo.toml": minimalCargoToml("a_c2"),
          "pkg/a_c2/Cargo.lock": minimalCargoLock("a_c2"),
          "pkg/a_c3/Cargo.toml": minimalCargoToml("a_c3"),
          "pkg/a_c3/Cargo.lock": minimalCargoLock("a_c3"),
          "pkg/a_c4/Cargo.toml": minimalCargoToml("a_c4"),
          "pkg/a_c4/Cargo.lock": minimalCargoLock("a_c4"),
          "pkg/z_ws1/Cargo.toml": '[workspace]\nmembers = []\n',
          "pkg/z_ws1/Cargo.lock": minimalCargoLock("z_ws1"),
          "pkg/z_ws2/Cargo.toml": '[workspace]\nmembers = []\n',
          "pkg/z_ws2/Cargo.lock": minimalCargoLock("z_ws2"),
        },
        mustInclude: ["pkg/z_ws1", "pkg/z_ws2", "pkg/a_c1", "pkg/a_c2"],
      },
    ];

    for (const tc of tierCases) {
      const ws = mkTempDir("s4b-tier");
      try {
        initGitRepo(ws);
        writeFiles(ws, tc.files);
        const gotLangs = rustRootsRel(projectPool.languagesAtRoot(ws), ws);
        const gotDiscover = rustRootsRel(projectPool.discoverWorkspaceLanguages(ws), ws);
        assert.strictEqual(gotLangs.length, 4, `${tc.label}: languagesAtRoot must cap at 4, got ${JSON.stringify(gotLangs)}`);
        assert.deepStrictEqual(
          [...gotLangs].sort(),
          [...tc.mustInclude].sort(),
          `${tc.label}: languagesAtRoot wrong tiered selection: got ${JSON.stringify(gotLangs)}`,
        );
        assert.deepStrictEqual(
          [...gotDiscover].sort(),
          [...tc.mustInclude].sort(),
          `${tc.label}: discoverWorkspaceLanguages wrong tiered selection: got ${JSON.stringify(gotDiscover)}`,
        );
      } finally {
        fs.rmSync(ws, { recursive: true, force: true });
        tempDirsToClean.delete(ws);
      }
    }
  }

  // Sub-case 4: NO root Cargo.toml and ONLY lockless nested crates -> downward skips ([]), explicit --root and projectRootForFile still detect!
  {
    const ws = mkTempDir("s4b-lockless-only");
    try {
      initGitRepo(ws);
      writeFiles(ws, {
        "d1_nolock/Cargo.toml": minimalCargoToml("d1_nolock"),
        "d1_nolock/src/lib.rs": "pub fn d1() -> i32 { 1 }\n",
        "sub/crate_a/Cargo.toml": minimalCargoToml("crate_a"),
        "sub/crate_a/src/lib.rs": "pub fn ca() -> i32 { 2 }\n",
      });

      assert.deepStrictEqual(
        projectPool.languagesAtRoot(ws),
        [],
        "downward languagesAtRoot must skip lockless nested crates",
      );
      assert.deepStrictEqual(
        projectPool.discoverWorkspaceLanguages(ws),
        [],
        "downward discoverWorkspaceLanguages must skip lockless nested crates",
      );

      const directDir = path.join(ws, "sub/crate_a");
      assert.deepStrictEqual(
        rustRootsRel(projectPool.languagesAtRoot(directDir), directDir),
        ["."],
        "explicit --root sub/crate_a must still detect lockless crate directly in languagesAtRoot",
      );
      assert.deepStrictEqual(
        rustRootsRel(projectPool.discoverWorkspaceLanguages(directDir), directDir),
        ["."],
        "explicit --root sub/crate_a must still detect lockless crate directly in discoverWorkspaceLanguages",
      );
      assert.strictEqual(
        canon(projectPool.projectRootForFile(path.join(directDir, "src/lib.rs"), "rust")),
        canon(directDir),
        "projectRootForFile on explicit file inside lockless sub/crate_a must resolve directly to sub/crate_a",
      );
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      tempDirsToClean.delete(ws);
    }
  }

  // Sub-case 5: Root-level Cargo.toml (with OR without Cargo.lock) STILL detected, and skips unrelated depth-2 standalone crates
  for (const hasRootLock of [true, false]) {
    const ws = mkTempDir(`s4b-root-lock-${hasRootLock}`);
    try {
      initGitRepo(ws);
      const files = {
        "Cargo.toml": minimalCargoToml("root_pkg"),
        "src/lib.rs": "pub fn root_fn() -> i32 { 1 }\n",
        "extra/standalone/Cargo.toml": minimalCargoToml("extra_standalone"),
        "extra/standalone/Cargo.lock": minimalCargoLock("extra_standalone"),
        "extra/standalone/src/lib.rs": "pub fn extra_fn() -> i32 { 2 }\n",
      };
      if (hasRootLock) {
        files["Cargo.lock"] = minimalCargoLock("root_pkg");
      }
      writeFiles(ws, files);

      assert.deepStrictEqual(
        rustRootsRel(projectPool.languagesAtRoot(ws), ws),
        ["."],
        `root Cargo.toml (hasLock=${hasRootLock}) must detect root and skip unrelated depth-2 standalone crates`,
      );
      assert.deepStrictEqual(
        rustRootsRel(projectPool.discoverWorkspaceLanguages(ws), ws),
        ["."],
        `discoverWorkspaceLanguages (hasLock=${hasRootLock}) must detect root and skip unrelated depth-2 standalone crates`,
      );
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      tempDirsToClean.delete(ws);
    }
  }
});

test("Section 4B (Unit): rustAnalyzerInitOptionsFor enforces --locked on locked crates & standalone lockless crates, omits --locked only on lockless [workspace]/path-dep manifests", () => {
  const { projectPool } = getContract();
  assert.strictEqual(
    typeof projectPool.rustAnalyzerInitOptionsFor,
    "function",
    "rustAnalyzerInitOptionsFor must be exported from src/cli/projectPool.ts",
  );

  const EXPECTED_LOCKED = {
    cargo: {
      buildScripts: { enable: true },
      targetDir: true,
      extraArgs: ["--locked"],
      metadataExtraArgs: ["--locked"],
    },
    check: { extraArgs: ["--locked"] },
    checkOnSave: false,
    procMacro: { enable: true },
  };

  const EXPECTED_UNLOCKED = {
    cargo: {
      buildScripts: { enable: true },
      targetDir: true,
    },
    checkOnSave: false,
    procMacro: { enable: true },
  };

  const rows = [
    {
      name: "locked standalone crate (has Cargo.lock)",
      files: {
        "Cargo.toml": minimalCargoToml("locked_solo"),
        "Cargo.lock": minimalCargoLock("locked_solo"),
      },
      expected: EXPECTED_LOCKED,
    },
    {
      name: "locked [workspace] (has Cargo.lock)",
      files: {
        "Cargo.toml": '[workspace]\nresolver = "2"\nmembers = ["a"]\n',
        "Cargo.lock": minimalCargoLock("a"),
      },
      expected: EXPECTED_LOCKED,
    },
    {
      name: "locked crate with path = dep (has Cargo.lock)",
      files: {
        "Cargo.toml": minimalCargoToml("locked_path", '\n[dependencies]\ndep = { path = "../dep" }\n'),
        "Cargo.lock": minimalCargoLock("locked_path"),
      },
      expected: EXPECTED_LOCKED,
    },
    {
      name: "lockless standalone single crate (0 deps)",
      files: {
        "Cargo.toml": minimalCargoToml("lockless_solo"),
      },
      expected: EXPECTED_LOCKED,
    },
    {
      name: "lockless standalone crate with registry dep (no path =)",
      files: {
        "Cargo.toml": minimalCargoToml("lockless_reg", '\n[dependencies]\nserde = "1.0"\n'),
      },
      expected: EXPECTED_LOCKED,
    },
    {
      name: "lockless [workspace] (no Cargo.lock)",
      files: {
        "Cargo.toml": '[workspace]\nresolver = "2"\nmembers = ["a", "b"]\n',
      },
      expected: EXPECTED_UNLOCKED,
    },
    {
      name: "lockless crate with inline path = dependency",
      files: {
        "Cargo.toml": minimalCargoToml("lockless_inline_path", '\n[dependencies]\nhelper = { path = "../helper" }\n'),
      },
      expected: EXPECTED_UNLOCKED,
    },
    {
      name: "lockless crate with table-style [dependencies.helper] path =",
      files: {
        "Cargo.toml": minimalCargoToml("lockless_tbl_path", '\n[dependencies.helper]\npath = "../helper"\n'),
      },
      expected: EXPECTED_UNLOCKED,
    },
    {
      name: "lockless crate with [dev-dependencies] path =",
      files: {
        "Cargo.toml": minimalCargoToml("lockless_dev_path", '\n[dev-dependencies]\ntest_kit = { path = "../test_kit" }\n'),
      },
      expected: EXPECTED_UNLOCKED,
    },
  ];

  for (const row of rows) {
    const dir = mkTempDir("s4b-initopts");
    try {
      writeFiles(dir, row.files);
      const actual = projectPool.rustAnalyzerInitOptionsFor(dir);
      assert.deepStrictEqual(
        actual,
        row.expected,
        `row '${row.name}': unexpected rustAnalyzerInitOptionsFor output:\nactual=${JSON.stringify(actual)}\nexpected=${JSON.stringify(row.expected)}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      tempDirsToClean.delete(dir);
    }
  }
});

test(
  "Section 4B (Live E2E Rust Case A): multi-workspace repo without root Cargo.toml finds/calls rust/ workspace without spawning or mutating lockless rust-pico/untouched/ and keeps rust/Cargo.lock byte-identical",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("s4b-live-case-a", {
      "rust/Cargo.toml": '[workspace]\nresolver = "2"\nmembers = ["core_svc"]\n',
      "rust/core_svc/Cargo.toml": minimalCargoToml("core_svc"),
      "rust/core_svc/src/lib.rs": [
        "pub fn reconcile_epoch(epoch: u64) -> u64 {",
        "    epoch + 7",
        "}",
        "",
        "pub fn drive_reconcile(n: u64) -> u64 {",
        "    reconcile_epoch(n) * 2",
        "}",
        "",
      ].join("\n"),
      "rust-pico/untouched/Cargo.toml": minimalCargoToml("pico_untouched"),
      "rust-pico/untouched/src/lib.rs": "pub fn pico_only_symbol() -> u32 {\n    42\n}\n",
    });

    try {
      const rustWsDir = path.join(sb.ws, "rust");
      const picoDir = path.join(sb.ws, "rust-pico/untouched");
      const rustLockPath = generateCargoLockOffline(rustWsDir);
      const lockBefore = fs.readFileSync(rustLockPath);

      // Rig sanity before running c80
      assert.strictEqual(fs.existsSync(path.join(picoDir, "Cargo.lock")), false);
      assert.strictEqual(fs.existsSync(path.join(picoDir, "target")), false);

      // 1. `c80 find reconcile_epoch --root <repo> --json`
      const findRes = await sb.c80(["find", "reconcile_epoch", "--root", sb.ws, "--json"]);
      const found = assertJsonOk(findRes, "find", "Case A find reconcile_epoch");
      assert.ok(
        Array.isArray(found.matches) &&
          found.matches.some(
            (m) =>
              m.symbol === "reconcile_epoch" &&
              canon(m.file) === canon(path.join(rustWsDir, "core_svc/src/lib.rs")),
          ),
        `expected reconcile_epoch in rust/core_svc/src/lib.rs, got ${JSON.stringify(found.matches)}`,
      );

      // 2. Untouched lockless crate MUST NOT be auto-discovered (exit 2 not-found)
      const findPico = await sb.c80(["find", "pico_only_symbol", "--root", sb.ws, "--json"]);
      assertJsonError(
        findPico,
        "find",
        "not-found",
        "Case A find pico_only_symbol must not auto-discover lockless rust-pico/untouched/",
      );

      // 3. `c80 callers reconcile_epoch --root <repo> --json` (bare symbol)
      const callersRes = await sb.c80(["callers", "reconcile_epoch", "--root", sb.ws, "--json"]);
      const callers = assertJsonOk(callersRes, "callers", "Case A bare callers reconcile_epoch");
      assert.strictEqual(canon(callers.file), canon(path.join(rustWsDir, "core_svc/src/lib.rs")));
      assert.strictEqual(callers.provenZero, false);
      assert.ok(callers.blastCount >= 1, `expected blastCount >= 1, got ${callers.blastCount}`);
      assert.ok(
        callers.callers.some((c) => c.name === "drive_reconcile"),
        `expected caller drive_reconcile, got ${JSON.stringify(callers.callers)}`,
      );

      // 4. Zero-mutation assertions
      assert.strictEqual(
        fs.existsSync(path.join(picoDir, "Cargo.lock")),
        false,
        "Case A MUST NOT create Cargo.lock inside rust-pico/untouched/",
      );
      assert.strictEqual(
        fs.existsSync(path.join(picoDir, "target")),
        false,
        "Case A MUST NOT create target/ inside rust-pico/untouched/",
      );
      const lockAfter = fs.readFileSync(rustLockPath);
      assert.strictEqual(
        Buffer.compare(lockBefore, lockAfter),
        0,
        "Case A MUST keep rust/Cargo.lock byte-identical",
      );
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 4B (Live E2E Rust Case B): explicitly targeting a standalone lockless crate resolves body & callers with zero Cargo.lock created",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("s4b-live-case-b", {
      "Cargo.toml": minimalCargoToml("lockless_solo_live"),
      "src/lib.rs": [
        "pub fn ping(x: u32) -> u32 {",
        "    x + 1",
        "}",
        "",
        "pub fn invoke_ping(v: u32) -> u32 {",
        "    ping(v) + 10",
        "}",
        "",
      ].join("\n"),
    });

    try {
      const lockPath = path.join(sb.ws, "Cargo.lock");
      assert.strictEqual(fs.existsSync(lockPath), false, "rig sanity: crate starts without Cargo.lock");

      // 1. `c80 body src/lib.rs::ping --root <crate> --json`
      const bodyRes = await sb.c80(["body", "src/lib.rs::ping", "--root", sb.ws, "--json"]);
      const body = assertJsonOk(bodyRes, "body", "Case B body ping");
      assert.strictEqual(body.languageId, "rust");
      assert.strictEqual(canon(body.file), canon(path.join(sb.ws, "src/lib.rs")));
      assert.ok(body.body.includes("pub fn ping(x: u32) -> u32"), `unexpected body:\n${body.body}`);

      // 2. `c80 callers src/lib.rs::ping --root <crate> --json`
      const callersRes = await sb.c80(["callers", "src/lib.rs::ping", "--root", sb.ws, "--json"]);
      const callers = assertJsonOk(callersRes, "callers", "Case B callers ping");
      assert.strictEqual(callers.languageId, "rust");
      assert.strictEqual(callers.provenZero, false);
      assert.ok(callers.blastCount >= 1, `expected blastCount >= 1, got ${callers.blastCount}`);
      assert.ok(
        callers.callers.some((c) => c.name === "invoke_ping"),
        `expected caller invoke_ping, got ${JSON.stringify(callers.callers)}`,
      );

      // 3. Strictly zero Cargo.lock created!
      assert.strictEqual(
        fs.existsSync(lockPath),
        false,
        "Case B MUST NOT create Cargo.lock in standalone lockless crate",
      );
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// Section 4C: `--root` workspace candidate preference in Rust & Go `shape`
// ===========================================================================

test("Section 4C (Unit): preferWorkspaceScopeCandidates narrows to in-root candidates, preserves in-root ambiguity & dependency-only lookups, and bypasses on external --file", () => {
  const { addressing } = getContract();
  assert.strictEqual(
    typeof addressing.preferWorkspaceScopeCandidates,
    "function",
    "preferWorkspaceScopeCandidates must be exported from src/cli/addressing.ts",
  );

  const base = mkTempDir("s4c-prefer-ws");
  try {
    writeFiles(base, {
      "rust/cluster_sim/src/a.rs": "pub struct Heard;\n",
      "rust/cluster_sim/src/b.rs": "pub struct Heard;\n",
      "rust/cluster_sim/src/use.rs": "pub fn f() {}\n",
      "rust/cluster_sim_ext/src/lib.rs": "pub struct Heard;\n",
      "ext_dep/src/lib.rs": "pub struct Heard;\n",
      "ext_dep/src/other.rs": "pub struct Heard;\n",
    });

    const wsRoot = path.join(base, "rust/cluster_sim");
    const mkCursor = (rel, line) => ({
      uri: pathToFileURL(path.join(base, rel)).href,
      line,
      character: 11,
    });

    const inA = mkCursor("rust/cluster_sim/src/a.rs", 0);
    const inB = mkCursor("rust/cluster_sim/src/b.rs", 0);
    const extC = mkCursor("ext_dep/src/lib.rs", 0);
    const extD = mkCursor("ext_dep/src/other.rs", 0);
    const sibE = mkCursor("rust/cluster_sim_ext/src/lib.rs", 0);

    const rows = [
      {
        name: "1 in-root + 1 external -> narrows to in-root",
        cursors: [inA, extC],
        workspaceRoot: wsRoot,
        targetFile: undefined,
        expected: [inA],
      },
      {
        name: "1 in-root + 1 prefix-sibling external -> narrows to in-root (path-boundary safe)",
        cursors: [inA, sibE],
        workspaceRoot: wsRoot,
        targetFile: undefined,
        expected: [inA],
      },
      {
        name: "2 in-root + 1 external -> narrows to the 2 in-root (keeps downstream ambiguous)",
        cursors: [inA, extC, inB],
        workspaceRoot: wsRoot,
        targetFile: undefined,
        expected: [inA, inB],
      },
      {
        name: "0 in-root + 2 external -> returns both unchanged (dependency lookup works)",
        cursors: [extC, extD],
        workspaceRoot: wsRoot,
        targetFile: undefined,
        expected: [extC, extD],
      },
      {
        name: "1 external only -> returns unchanged",
        cursors: [extC],
        workspaceRoot: wsRoot,
        targetFile: undefined,
        expected: [extC],
      },
      {
        name: "explicit targetFile INSIDE workspaceRoot -> still narrows to in-root",
        cursors: [inA, extC],
        workspaceRoot: wsRoot,
        targetFile: path.join(base, "rust/cluster_sim/src/use.rs"),
        expected: [inA],
      },
      {
        name: "explicit targetFile OUTSIDE workspaceRoot -> bypasses narrowing",
        cursors: [inA, extC],
        workspaceRoot: wsRoot,
        targetFile: path.join(base, "ext_dep/src/lib.rs"),
        expected: [inA, extC],
      },
      {
        name: "explicit targetFile in prefix-sibling OUTSIDE workspaceRoot -> bypasses narrowing",
        cursors: [inA, sibE],
        workspaceRoot: wsRoot,
        targetFile: path.join(base, "rust/cluster_sim_ext/src/lib.rs"),
        expected: [inA, sibE],
      },
      {
        name: "undefined workspaceRoot -> returns unchanged",
        cursors: [inA, extC],
        workspaceRoot: undefined,
        targetFile: undefined,
        expected: [inA, extC],
      },
      {
        name: "empty workspaceRoot -> returns unchanged",
        cursors: [inA, extC],
        workspaceRoot: "",
        targetFile: undefined,
        expected: [inA, extC],
      },
    ];

    for (const row of rows) {
      const actual = addressing.preferWorkspaceScopeCandidates(
        row.cursors,
        row.workspaceRoot,
        row.targetFile,
      );
      assert.deepStrictEqual(actual, row.expected, `row '${row.name}'`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    tempDirsToClean.delete(base);
  }
});

test(
  "Section 4C (Live E2E Rust shape): --root prefers in-workspace Heard over external path-dep Heard, honors explicit external --file, resolves ext-only dep types, and refuses duplicate in-root Dup",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("s4c-live-rust-shape", {
      "ext_dep/Cargo.toml": minimalCargoToml("ext_dep"),
      "ext_dep/src/lib.rs": [
        "pub struct Heard {",
        "    pub ext_origin_tag: u64,",
        "    pub ext_payload_len: usize,",
        "}",
        "",
        "pub struct ExtOnlyType {",
        "    pub ext_only_code: u16,",
        "}",
        "",
      ].join("\n"),
      "rust/cluster_sim/Cargo.toml": minimalCargoToml(
        "cluster_sim",
        '\n[dependencies]\next_dep = { path = "../../ext_dep" }\n',
      ),
      "rust/cluster_sim/src/lib.rs": [
        "pub mod a;",
        "pub mod b;",
        "",
        "pub struct Heard {",
        "    pub sim_node_id: u64,",
        "    pub sim_tick: u32,",
        "}",
        "",
        "pub fn bridge(ext: ext_dep::Heard, extra: ext_dep::ExtOnlyType) -> Heard {",
        "    Heard {",
        "        sim_node_id: ext.ext_origin_tag + u64::from(extra.ext_only_code),",
        "        sim_tick: ext.ext_payload_len as u32,",
        "    }",
        "}",
        "",
      ].join("\n"),
      "rust/cluster_sim/src/a.rs": "pub struct Dup {\n    pub alpha_field: i32,\n}\n",
      "rust/cluster_sim/src/b.rs": "pub struct Dup {\n    pub beta_field: i64,\n}\n",
    });

    try {
      const clusterSimRoot = canon(path.join(sb.ws, "rust/cluster_sim"));
      const extDepLib = canon(path.join(sb.ws, "ext_dep/src/lib.rs"));
      const clusterSimLib = canon(path.join(clusterSimRoot, "src/lib.rs"));
      generateCargoLockOffline(clusterSimRoot);
      sb.trackRoot(clusterSimRoot);

      // 1. `c80 shape Heard --lang rs --root rust/cluster_sim --json` -> prefers cluster_sim's Heard (NOT ambiguous-symbol!)
      const inRootRes = await sb.c80(
        ["shape", "Heard", "--lang", "rs", "--root", clusterSimRoot, "--json"],
        { cwd: sb.ws },
      );
      const inRootShape = assertJsonOk(inRootRes, "shape", "Rust shape Heard prefers --root");
      assert.strictEqual(
        canon(inRootShape.definedIn),
        clusterSimLib,
        `expected cluster_sim Heard (${clusterSimLib}), got ${inRootShape.definedIn}`,
      );
      assert.ok(
        inRootShape.block.includes("sim_node_id") && inRootShape.block.includes("sim_tick"),
        `expected cluster_sim fields in block:\n${inRootShape.block}`,
      );
      assert.ok(
        !inRootShape.block.includes("ext_origin_tag") && !inRootShape.block.includes("ext_payload_len"),
        `must NOT return ext_dep fields:\n${inRootShape.block}`,
      );

      // 2. Explicit external `--file ../../ext_dep/src/lib.rs` -> returns ext_dep's Heard!
      const extFileRes = await sb.c80(
        ["shape", "Heard", "--lang", "rs", "--root", clusterSimRoot, "--file", "../../ext_dep/src/lib.rs", "--json"],
        { cwd: clusterSimRoot },
      );
      const extShape = assertJsonOk(extFileRes, "shape", "Rust shape Heard with explicit external --file");
      assert.strictEqual(
        canon(extShape.definedIn),
        extDepLib,
        `expected ext_dep Heard (${extDepLib}), got ${extShape.definedIn}`,
      );
      assert.ok(
        extShape.block.includes("ext_origin_tag") && extShape.block.includes("ext_payload_len"),
        `expected ext_dep fields in block:\n${extShape.block}`,
      );
      assert.ok(
        !extShape.block.includes("sim_node_id"),
        `must NOT return cluster_sim fields when --file points to ext_dep:\n${extShape.block}`,
      );

      // 3. External-only dependency type still resolves when 0 in-root candidates exist
      const extOnlyRes = await sb.c80(
        ["shape", "ExtOnlyType", "--lang", "rs", "--root", clusterSimRoot, "--json"],
        { cwd: sb.ws },
      );
      const extOnlyShape = assertJsonOk(extOnlyRes, "shape", "Rust shape ExtOnlyType dependency lookup");
      assert.strictEqual(canon(extOnlyShape.definedIn), extDepLib);
      assert.ok(extOnlyShape.block.includes("ext_only_code"), `expected ext_only_code in block:\n${extOnlyShape.block}`);

      // 4. Duplicate `struct Dup` BOTH inside rust/cluster_sim MUST still refuse exit 2 `ambiguous-symbol`
      const dupRes = await sb.c80(
        ["shape", "Dup", "--lang", "rs", "--root", clusterSimRoot, "--json"],
        { cwd: sb.ws },
      );
      const dupErr = assertJsonError(dupRes, "shape", "ambiguous-symbol", "Rust duplicate in-root Dup");
      const candFiles = (dupErr.details?.candidates ?? []).map((c) => canon(c.file));
      assert.strictEqual(candFiles.length, 2, `expected 2 candidates for Dup, got ${JSON.stringify(dupErr.details)}`);
      assert.ok(candFiles.includes(canon(path.join(clusterSimRoot, "src/a.rs"))));
      assert.ok(candFiles.includes(canon(path.join(clusterSimRoot, "src/b.rs"))));
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 4C (Live E2E Go shape): --root prefers in-root Heard over out-of-root sibling/replace ext Heard, honors explicit external --file, and refuses duplicate in-root Dup",
  { skip: !HAS_GO ? "gopls or go unavailable" : false },
  async () => {
    // Sub-case A: Multi-package Go module at repo root (`go.mod` at ws/) with `app/` and `ext/`
    // where gopls indexes BOTH `app.Heard` and `ext.Heard` in the same module, queried with `--root app/`.
    const sbMono = createSandbox("s4c-live-go-mono", {
      "go.mod": "module example.com/mono\n\ngo 1.22\n",
      "ext/heard.go": [
        "package ext",
        "",
        "type Heard struct {",
        "\tExtOriginTag uint64",
        "\tExtPayload   int",
        "}",
        "",
        "type ExtOnlyType struct {",
        "\tExtOnlyCode uint16",
        "}",
        "",
      ].join("\n"),
      "app/p1/dup.go": "package p1\n\ntype Dup struct {\n\tAlpha int\n}\n",
      "app/p2/dup.go": "package p2\n\ntype Dup struct {\n\tBeta string\n}\n",
      "app/heard.go": [
        "package app",
        "",
        "import (",
        '\t"example.com/mono/app/p1"',
        '\t"example.com/mono/app/p2"',
        '\t"example.com/mono/ext"',
        ")",
        "",
        "type Heard struct {",
        "\tAppNodeID uint64",
        "\tAppTick   int",
        "}",
        "",
        "func Bridge(e ext.Heard, o ext.ExtOnlyType, a p1.Dup, b p2.Dup) Heard {",
        "\treturn Heard{AppNodeID: e.ExtOriginTag + uint64(o.ExtOnlyCode) + uint64(a.Alpha), AppTick: e.ExtPayload + len(b.Beta)}",
        "}",
        "",
      ].join("\n"),
    });

    try {
      const appRoot = canon(path.join(sbMono.ws, "app"));
      const appHeardFile = canon(path.join(appRoot, "heard.go"));
      const extHeardFile = canon(path.join(sbMono.ws, "ext/heard.go"));
      sbMono.trackRoot(appRoot);

      // 1. `c80 shape Heard --lang go --root app --json` -> prefers app's Heard ahead of ../ext's Heard (NOT ambiguous-symbol!)
      const inRootRes = await sbMono.c80(
        ["shape", "Heard", "--lang", "go", "--root", appRoot, "--json"],
        { cwd: sbMono.ws },
      );
      const inRootShape = assertJsonOk(inRootRes, "shape", "Go monorepo shape Heard prefers --root");
      assert.strictEqual(
        canon(inRootShape.definedIn),
        appHeardFile,
        `expected app Heard (${appHeardFile}), got ${inRootShape.definedIn}`,
      );
      assert.ok(
        inRootShape.block.includes("AppNodeID") && inRootShape.block.includes("AppTick"),
        `expected app Heard fields in block:\n${inRootShape.block}`,
      );
      assert.ok(
        !inRootShape.block.includes("ExtOriginTag"),
        `must NOT return ../ext Heard fields:\n${inRootShape.block}`,
      );

      // 2. Explicit external `--file ../ext/heard.go` -> bypasses narrowing and returns ../ext's Heard!
      const extFileRes = await sbMono.c80(
        ["shape", "Heard", "--lang", "go", "--root", appRoot, "--file", "../ext/heard.go", "--json"],
        { cwd: appRoot },
      );
      const extShape = assertJsonOk(extFileRes, "shape", "Go monorepo shape Heard with explicit external --file");
      assert.strictEqual(
        canon(extShape.definedIn),
        extHeardFile,
        `expected ../ext Heard (${extHeardFile}), got ${extShape.definedIn}`,
      );
      assert.ok(
        extShape.block.includes("ExtOriginTag") && extShape.block.includes("ExtPayload"),
        `expected ../ext Heard fields in block:\n${extShape.block}`,
      );

      // 3. External-only type still resolves when 0 in-root candidates exist
      const extOnlyRes = await sbMono.c80(
        ["shape", "ExtOnlyType", "--lang", "go", "--root", appRoot, "--json"],
        { cwd: sbMono.ws },
      );
      const extOnlyShape = assertJsonOk(extOnlyRes, "shape", "Go monorepo shape ExtOnlyType");
      assert.strictEqual(canon(extOnlyShape.definedIn), extHeardFile);
      assert.ok(extOnlyShape.block.includes("ExtOnlyCode"));

      // 4. Duplicate `type Dup` BOTH inside app/ MUST still refuse exit 2 `ambiguous-symbol`
      const dupRes = await sbMono.c80(
        ["shape", "Dup", "--lang", "go", "--root", appRoot, "--json"],
        { cwd: sbMono.ws },
      );
      assertJsonError(dupRes, "shape", "ambiguous-symbol", "Go monorepo duplicate in-root Dup");
    } finally {
      await sbMono.cleanup();
    }

    // Sub-case B: Separate Go module at `app/` with `replace example.com/ext => ../ext`
    const sbReplace = createSandbox("s4c-live-go-replace", {
      "ext/go.mod": "module example.com/ext\n\ngo 1.22\n",
      "ext/heard.go": [
        "package ext",
        "",
        "type Heard struct {",
        "\tExtOriginTag uint64",
        "\tExtPayload   int",
        "}",
        "",
      ].join("\n"),
      "app/go.mod": [
        "module example.com/app",
        "",
        "go 1.22",
        "",
        "require example.com/ext v0.0.0",
        "",
        "replace example.com/ext => ../ext",
        "",
      ].join("\n"),
      "app/heard.go": [
        "package app",
        "",
        'import "example.com/ext"',
        "",
        "type Heard struct {",
        "\tAppNodeID uint64",
        "\tAppTick   int",
        "}",
        "",
        "func Bridge(e ext.Heard) Heard {",
        "\treturn Heard{AppNodeID: e.ExtOriginTag, AppTick: e.ExtPayload}",
        "}",
        "",
      ].join("\n"),
    });

    try {
      const appRoot = canon(path.join(sbReplace.ws, "app"));
      const appHeardFile = canon(path.join(appRoot, "heard.go"));
      const extHeardFile = canon(path.join(sbReplace.ws, "ext/heard.go"));
      sbReplace.trackRoot(appRoot);

      const inRootRes = await sbReplace.c80(
        ["shape", "Heard", "--lang", "go", "--root", appRoot, "--json"],
        { cwd: sbReplace.ws },
      );
      const inRootShape = assertJsonOk(inRootRes, "shape", "Go replace shape Heard prefers --root");
      assert.strictEqual(canon(inRootShape.definedIn), appHeardFile);
      assert.ok(inRootShape.block.includes("AppNodeID") && !inRootShape.block.includes("ExtOriginTag"));

      const extFileRes = await sbReplace.c80(
        ["shape", "Heard", "--lang", "go", "--root", appRoot, "--file", "../ext/heard.go", "--json"],
        { cwd: appRoot },
      );
      const extShape = assertJsonOk(extFileRes, "shape", "Go replace shape Heard external --file");
      assert.strictEqual(canon(extShape.definedIn), extHeardFile);
      assert.ok(extShape.block.includes("ExtOriginTag"));
    } finally {
      await sbReplace.cleanup();
    }
  },
);

// ===========================================================================
// Section 5: `c80 callers --budget <tokens>` parity
// ===========================================================================

test("Section 5 (Unit): callersCore exports DEFAULT_CALLERS_BUDGET === 2000 and CALLERS_SHELL_SAFE_BYTES === 9500", () => {
  const { callersCore } = getContract();
  assert.strictEqual(
    callersCore.DEFAULT_CALLERS_BUDGET,
    2_000,
    "DEFAULT_CALLERS_BUDGET must be exported and equal to 2000",
  );
  assert.strictEqual(
    callersCore.CALLERS_SHELL_SAFE_BYTES,
    9_500,
    "CALLERS_SHELL_SAFE_BYTES must be exported and equal to 9500",
  );
});

test("Section 5 (CLI validation): c80 callers rejects invalid/missing --budget with exit 2 usage and exact rule message", async () => {
  const sb = createSandbox(
    "s5-budget-validation",
    {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }),
      "src/a.ts": "export function foo(n: number): number { return n + 1; }\n",
    },
    { linkTs: true },
  );

  try {
    const invalidJsonRows = [
      { label: "negative integer", args: ["callers", "src/a.ts::foo", "--budget", "-1", "--json"] },
      { label: "non-numeric string", args: ["callers", "src/a.ts::foo", "--budget", "abc", "--json"] },
      { label: "floating-point value", args: ["callers", "src/a.ts::foo", "--budget", "1.5", "--json"] },
      { label: "NaN string", args: ["callers", "src/a.ts::foo", "--budget", "NaN", "--json"] },
      { label: "Infinity string", args: ["callers", "src/a.ts::foo", "--budget", "Infinity", "--json"] },
      { label: "missing value before --json", args: ["callers", "src/a.ts::foo", "--budget", "--json"] },
      { label: "empty --budget=", args: ["callers", "src/a.ts::foo", "--budget=", "--json"] },
    ];

    for (const row of invalidJsonRows) {
      const res = await sb.c80(row.args);
      const err = assertJsonError(res, "callers", "usage", `invalid --budget (${row.label})`);
      assert.ok(
        err.message.includes("--budget must be a non-negative integer"),
        `row '${row.label}': expected message containing '--budget must be a non-negative integer', got: ${err.message}`,
      );
    }

    // Trailing missing value without --json
    const missingValText = await sb.c80(["callers", "src/a.ts::foo", "--budget"]);
    assert.strictEqual(
      missingValText.status,
      2,
      `missing trailing --budget value must exit 2, got ${missingValText.status}\nstdout:\n${missingValText.stdout}\nstderr:\n${missingValText.stderr}`,
    );
    assert.ok(
      `${missingValText.stderr}\n${missingValText.stdout}`.includes("--budget must be a non-negative integer"),
      `missing trailing --budget text error must explain rule, got:\nstdout:${missingValText.stdout}\nstderr:${missingValText.stderr}`,
    );
  } finally {
    await sb.cleanup();
  }
});

// Helper: assert Section 5 reverse-priority trimming invariant (`reach -> usages -> callers`).
function assertReversePriorityTrim(trimmed, unlim, label) {
  const unlimCallers = (unlim.callers ?? []).length;
  const unlimUsages = (unlim.usages ?? []).length;
  const gotCallers = (trimmed.callers ?? []).length;
  const gotUsages = (trimmed.usages ?? []).length;
  const gotReach = (trimmed.reach ?? []).length;

  assert.strictEqual(
    trimmed.blastCount,
    unlim.blastCount,
    `${label}: blastCount must preserve full workspace count (${unlim.blastCount}), got ${trimmed.blastCount}`,
  );
  assert.strictEqual(trimmed.truncated, true, `${label}: truncated must be true`);
  assert.strictEqual(trimmed.provenZero, false, `${label}: provenZero must NEVER be true when truncated`);

  if (gotReach > 0) {
    assert.strictEqual(
      gotUsages,
      unlimUsages,
      `${label}: reverse-priority violation — dropped usages (${gotUsages}/${unlimUsages}) while reach (${gotReach}) still present`,
    );
    assert.strictEqual(
      gotCallers,
      unlimCallers,
      `${label}: reverse-priority violation — dropped callers (${gotCallers}/${unlimCallers}) while reach (${gotReach}) still present`,
    );
  }
  if (gotUsages > 0) {
    assert.strictEqual(
      gotCallers,
      unlimCallers,
      `${label}: reverse-priority violation — dropped callers (${gotCallers}/${unlimCallers}) while usages (${gotUsages}) still present`,
    );
  }
}

test("Section 5 (Live E2E TypeScript single-target): default <= 9500 B, tight --budget 250 <= 1000 B, --budget 0 unclipped > 12 KB, reverse-priority drop order, and epistemic honesty on unused 0-caller function", async () => {
  const calleesLines = [];
  for (let i = 1; i <= 12; i += 1) {
    const id = String(i).padStart(2, "0");
    calleesLines.push(`export function computePipelineStageCallee${id}(val: number): number { return val + ${i}; }`);
  }
  for (let i = 1; i <= 18; i += 1) {
    const id = String(i).padStart(2, "0");
    calleesLines.push(
      `export function unusedTargetReachOnlyDiagnosticCalleeName${id}(seed: number): number { return seed + ${i}; }`,
    );
  }

  const targetLines = [
    "import {",
    ...Array.from({ length: 12 }, (_, i) => `  computePipelineStageCallee${String(i + 1).padStart(2, "0")},`),
    ...Array.from(
      { length: 18 },
      (_, i) => `  unusedTargetReachOnlyDiagnosticCalleeName${String(i + 1).padStart(2, "0")},`,
    ),
    '} from "./callees";',
    "",
    "export function heavyTarget(id: number, label: string, payload: string): number {",
    "  let acc = id + label.length + payload.length;",
    ...Array.from(
      { length: 12 },
      (_, i) => `  acc += computePipelineStageCallee${String(i + 1).padStart(2, "0")}(acc);`,
    ),
    "  return acc;",
    "}",
    "",
    "export function unusedWithManyCallees(seed: number): number {",
    "  let acc = seed;",
    ...Array.from(
      { length: 18 },
      (_, i) => `  acc += unusedTargetReachOnlyDiagnosticCalleeName${String(i + 1).padStart(2, "0")}(acc);`,
    ),
    "  return acc;",
    "}",
    "",
  ];

  function buildCallerFile(startIdx, count) {
    const lines = ['import { heavyTarget } from "./target";', ""];
    for (let k = 0; k < count; k += 1) {
      const idx = startIdx + k;
      const id = String(idx).padStart(2, "0");
      lines.push(
        `export function callerWorkflowHandler${id}(input: number): number {`,
        `  const prefixNote${id} = "workflow-context-before-line-1-for-handler-${id}-padding-text";`,
        `  const metricTag${id} = "workflow-context-before-line-2-for-handler-${id}-padding-text";`,
        `  const seed${id} = input + prefixNote${id}.length + metricTag${id}.length;`,
        `  const computed${id} = heavyTarget(seed${id}, prefixNote${id}, metricTag${id});`,
        `  const auditTrail${id} = "workflow-context-after-line-1-for-handler-${id}-padding-text";`,
        `  const finalNote${id} = "workflow-context-after-line-2-for-handler-${id}-padding-text";`,
        `  return computed${id} + auditTrail${id}.length + finalNote${id}.length;`,
        "}",
        "",
      );
    }
    return lines.join("\n");
  }

  const sb = createSandbox(
    "s5-ts-single",
    {
      "tsconfig.json": JSON.stringify(
        { compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true }, include: ["src"] },
        null,
        2,
      ),
      "src/callees.ts": calleesLines.join("\n") + "\n",
      "src/target.ts": targetLines.join("\n"),
      "src/callers_a.ts": buildCallerFile(1, 12),
      "src/callers_b.ts": buildCallerFile(13, 12),
    },
    { linkTs: true },
  );

  try {
    const baseArgs = ["callers", "src/target.ts::heavyTarget", "--usages", "--context", "4", "--reach", "--root", sb.ws];

    // 1. Unlimited `--budget 0` proves full output > 12 KB and lifts old 8-window / 4000-char usages cap!
    const unlimText = await sb.c80([...baseArgs, "--budget", "0"]);
    assert.strictEqual(unlimText.status, 0, `TS --budget 0 text failed: ${unlimText.stderr}`);
    const unlimBytes = Buffer.byteLength(unlimText.stdout, "utf8");
    assert.ok(
      unlimBytes > 12_000,
      `rig sanity: --budget 0 formatted text must exceed 12 KB to prove overflow, got ${unlimBytes} B`,
    );

    const unlimJsonRes = await sb.c80([...baseArgs, "--budget", "0", "--json"]);
    const unlim = assertJsonOk(unlimJsonRes, "callers", "TS single --budget 0");
    assert.strictEqual(unlim.blastCount, 24, `expected 24 callers, got ${unlim.blastCount}`);
    assert.strictEqual(unlim.callers.length, 24);
    assert.ok(
      Array.isArray(unlim.usages) && unlim.usages.length >= 20,
      `--budget 0 must return full unclipped usages (strictly > old 8-window cap), got ${(unlim.usages ?? []).length}`,
    );
    assert.ok(
      Array.isArray(unlim.reach) && unlim.reach.length >= 12,
      `expected >= 12 reach callees under --budget 0, got ${(unlim.reach ?? []).length}`,
    );
    assert.strictEqual(unlim.truncated, false, "--budget 0 must set truncated: false");
    assert.strictEqual(unlim.provenZero, false);

    // 2. Default (no `--budget` flag): text <= 9,500 B, truncated: true, blastCount preserved, header+callers survive
    const defText = await sb.c80(baseArgs);
    assert.strictEqual(defText.status, 0, `TS default callers text failed: ${defText.stderr}`);
    const defBytes = Buffer.byteLength(defText.stdout, "utf8");
    assert.ok(
      defBytes <= SHELL_SAFE_BYTES,
      `default callers text must be <= ${SHELL_SAFE_BYTES} B, got ${defBytes} B`,
    );
    assert.ok(defBytes < unlimBytes, `default text (${defBytes} B) must be smaller than --budget 0 (${unlimBytes} B)`);
    assert.ok(defText.stdout.includes("heavyTarget"), "header with target symbol must survive default budget");
    assert.ok(defText.stdout.includes("callerWorkflowHandler01"), "callers list must survive ahead of reach/usages");

    const defJsonRes = await sb.c80([...baseArgs, "--json"]);
    const def = assertJsonOk(defJsonRes, "callers", "TS single default budget");
    assertReversePriorityTrim(def, unlim, "TS single default budget");
    assert.strictEqual(
      def.callers.length,
      24,
      `default budget should keep all 24 callers ahead of trimmed reach/usages, got ${def.callers.length}`,
    );
    assert.ok(
      (def.reach ?? []).length < unlim.reach.length || (def.usages ?? []).length < unlim.usages.length,
      "default budget must have trimmed reach and/or usages",
    );

    // 3. Explicit tight `--budget 250` (<= 1,000 B = 250 * 4)
    const tightText = await sb.c80([...baseArgs, "--budget", "250"]);
    assert.strictEqual(tightText.status, 0, `TS --budget 250 text failed: ${tightText.stderr}`);
    const tightBytes = Buffer.byteLength(tightText.stdout, "utf8");
    assert.ok(
      tightBytes <= 1_000,
      `--budget 250 text must be <= 1,000 B (250 * 4), got ${tightBytes} B\nstdout:\n${tightText.stdout}`,
    );

    const tightJsonRes = await sb.c80([...baseArgs, "--budget", "250", "--json"]);
    const tight = assertJsonOk(tightJsonRes, "callers", "TS single --budget 250");
    assertReversePriorityTrim(tight, unlim, "TS single --budget 250");
    assert.strictEqual(
      (tight.reach ?? []).length,
      0,
      `tight --budget 250 must drop reach first before usages/callers, got reach=${(tight.reach ?? []).length}`,
    );

    // 4. Intermediate `--budget 850` (<= 3,400 B): verifies reach drops before usages while callers stay intact
    const midText = await sb.c80([...baseArgs, "--budget", "850"]);
    assert.strictEqual(midText.status, 0);
    assert.ok(Buffer.byteLength(midText.stdout, "utf8") <= 3_400);
    const midJsonRes = await sb.c80([...baseArgs, "--budget", "850", "--json"]);
    const mid = assertJsonOk(midJsonRes, "callers", "TS single --budget 850");
    assertReversePriorityTrim(mid, unlim, "TS single --budget 850");
    assert.strictEqual(
      (mid.reach ?? []).length,
      0,
      `--budget 850 must drop reach before trimming usages, got reach=${(mid.reach ?? []).length}`,
    );
    assert.strictEqual(
      mid.callers.length,
      24,
      `--budget 850 must preserve all 24 callers while trimming usages, got ${mid.callers.length}`,
    );

    // 5. Epistemic honesty under tight `--budget` on an unused (0-caller) function with 18 `--reach` callees
    const unusedArgs = ["callers", "src/target.ts::unusedWithManyCallees", "--reach", "--root", sb.ws];

    const unusedControlRes = await sb.c80([...unusedArgs, "--budget", "0", "--json"]);
    const unusedControl = assertJsonOk(unusedControlRes, "callers", "TS unused --budget 0 control");
    assert.strictEqual(unusedControl.blastCount, 0, "rig sanity: unusedWithManyCallees must have 0 callers");
    assert.deepStrictEqual(unusedControl.callers, []);
    assert.ok(
      Array.isArray(unusedControl.reach) && unusedControl.reach.length >= 18,
      `rig sanity: expected >= 18 reach callees, got ${(unusedControl.reach ?? []).length}`,
    );
    assert.strictEqual(unusedControl.truncated, false);
    assert.strictEqual(unusedControl.provenZero, true, "unclipped 0-caller TS function must keep provenZero: true");

    const unusedTightText = await sb.c80([...unusedArgs, "--budget", "80"]);
    assert.strictEqual(unusedTightText.status, 0);
    const unusedTightBytes = Buffer.byteLength(unusedTightText.stdout, "utf8");
    assert.ok(
      unusedTightBytes <= 320,
      `unused --budget 80 text must be <= 320 B, got ${unusedTightBytes} B\nstdout:\n${unusedTightText.stdout}`,
    );

    const unusedTightJsonRes = await sb.c80([...unusedArgs, "--budget", "80", "--json"]);
    const unusedTight = assertJsonOk(unusedTightJsonRes, "callers", "TS unused --budget 80 epistemic honesty");
    assert.strictEqual(unusedTight.blastCount, 0);
    assert.ok(
      (unusedTight.reach ?? []).length < unusedControl.reach.length,
      `scenario check: --budget 80 must actually trim reach (${(unusedTight.reach ?? []).length} vs ${unusedControl.reach.length})`,
    );
    assert.strictEqual(unusedTight.truncated, true, "trimmed unused function must set truncated: true");
    assert.strictEqual(
      unusedTight.provenZero,
      false,
      "epistemic honesty: NEVER emit provenZero: true alongside truncated: true",
    );
    assert.ok(
      typeof unusedTight.unverifiedReason === "string" && unusedTight.unverifiedReason.length > 0,
      `expected non-empty unverifiedReason when truncated by --budget, got ${JSON.stringify(unusedTight.unverifiedReason)}`,
    );
  } finally {
    await sb.cleanup();
  }
});

test(
  "Section 5 (Live E2E Rust single-target): default <= 9500 B, tight --budget 250 <= 1000 B, --budget 0 unclipped > 12 KB, and reverse-priority trimming",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const libLines = [];
    for (let i = 1; i <= 8; i += 1) {
      const id = String(i).padStart(2, "0");
      libLines.push(`pub fn rust_stage_helper_${id}(v: u64) -> u64 { v.wrapping_add(${i}) }`);
    }
    libLines.push(
      "",
      "pub fn rust_hot_target(seed: u64, tag: &str) -> u64 {",
      "    let mut acc = seed + tag.len() as u64;",
      ...Array.from({ length: 8 }, (_, i) => `    acc = rust_stage_helper_${String(i + 1).padStart(2, "0")}(acc);`),
      "    acc",
      "}",
      "",
    );
    for (let i = 1; i <= 22; i += 1) {
      const id = String(i).padStart(2, "0");
      libLines.push(
        `pub fn rust_caller_workflow_${id}(base: u64) -> u64 {`,
        `    let before_one = "rust-context-before-line-1-for-workflow-${id}-padding-chars";`,
        `    let before_two = "rust-context-before-line-2-for-workflow-${id}-padding-chars";`,
        `    let seed = base + before_one.len() as u64 + before_two.len() as u64;`,
        `    let res = rust_hot_target(seed, before_one);`,
        `    let after_one = "rust-context-after-line-1-for-workflow-${id}-padding-chars";`,
        `    let after_two = "rust-context-after-line-2-for-workflow-${id}-padding-chars";`,
        `    res + after_one.len() as u64 + after_two.len() as u64`,
        "}",
        "",
      );
    }

    const sb = createSandbox("s5-rust-single", {
      "Cargo.toml": minimalCargoToml("s5_rust_budget"),
      "src/lib.rs": libLines.join("\n"),
    });

    try {
      generateCargoLockOffline(sb.ws);
      const baseArgs = [
        "callers",
        "src/lib.rs::rust_hot_target",
        "--usages",
        "--context",
        "4",
        "--reach",
        "--root",
        sb.ws,
      ];

      // 1. `--budget 0` unclipped > 12 KB
      const unlimText = await sb.c80([...baseArgs, "--budget", "0"]);
      assert.strictEqual(unlimText.status, 0, `Rust --budget 0 text failed: ${unlimText.stderr}`);
      const unlimBytes = Buffer.byteLength(unlimText.stdout, "utf8");
      assert.ok(unlimBytes > 12_000, `rig sanity: Rust --budget 0 text must exceed 12 KB, got ${unlimBytes} B`);

      const unlimJsonRes = await sb.c80([...baseArgs, "--budget", "0", "--json"]);
      const unlim = assertJsonOk(unlimJsonRes, "callers", "Rust single --budget 0");
      assert.strictEqual(unlim.blastCount, 22, `expected 22 Rust callers, got ${unlim.blastCount}`);
      assert.strictEqual(unlim.callers.length, 22);
      assert.ok(
        Array.isArray(unlim.usages) && unlim.usages.length >= 20,
        `Rust --budget 0 must lift 8-window cap, got ${(unlim.usages ?? []).length} usages`,
      );
      assert.strictEqual(unlim.truncated, false);

      // 2. Default (no `--budget`) <= 9,500 B
      const defText = await sb.c80(baseArgs);
      assert.strictEqual(defText.status, 0);
      const defBytes = Buffer.byteLength(defText.stdout, "utf8");
      assert.ok(defBytes <= SHELL_SAFE_BYTES, `Rust default callers text must be <= ${SHELL_SAFE_BYTES} B, got ${defBytes} B`);

      const defJsonRes = await sb.c80([...baseArgs, "--json"]);
      const def = assertJsonOk(defJsonRes, "callers", "Rust single default budget");
      assertReversePriorityTrim(def, unlim, "Rust single default budget");

      // 3. Tight `--budget 250` <= 1,000 B
      const tightText = await sb.c80([...baseArgs, "--budget", "250"]);
      assert.strictEqual(tightText.status, 0);
      const tightBytes = Buffer.byteLength(tightText.stdout, "utf8");
      assert.ok(tightBytes <= 1_000, `Rust --budget 250 text must be <= 1,000 B, got ${tightBytes} B`);

      const tightJsonRes = await sb.c80([...baseArgs, "--budget", "250", "--json"]);
      const tight = assertJsonOk(tightJsonRes, "callers", "Rust single --budget 250");
      assertReversePriorityTrim(tight, unlim, "Rust single --budget 250");
      assert.strictEqual((tight.reach ?? []).length, 0);
    } finally {
      await sb.cleanup();
    }
  },
);

test("Section 5 (Live E2E TypeScript multi-target batch): batch --budget 600 <= 2400 B, default <= 9500 B, --budget 0 unclipped, and trailing omission reports omittedCount > 0 + truncated: true + exact footer", async () => {
  // 3 heavy targets (each with 14 multi-line callers) plus 9 additional named targets for guaranteed header-overflow omission
  const targetNames = [];
  const targetLines = [];
  for (let t = 1; t <= 12; t += 1) {
    const id = String(t).padStart(2, "0");
    const name = `batchTargetOperationAlpha${id}`;
    targetNames.push(name);
    targetLines.push(
      `export function ${name}(seed: number, tag: string): number {`,
      `  return seed + tag.length + ${t};`,
      "}",
      "",
    );
  }

  function buildBatchCallerFile(targetName, tagPrefix, count) {
    const lines = [`import { ${targetName} } from "./batch_targets_module";`, ""];
    for (let i = 1; i <= count; i += 1) {
      const id = String(i).padStart(2, "0");
      lines.push(
        `export function ${tagPrefix}CallerHandler${id}(n: number): number {`,
        `  const ctxBefore1 = "batch-usage-context-before-1-${tagPrefix}-${id}-padding-string";`,
        `  const ctxBefore2 = "batch-usage-context-before-2-${tagPrefix}-${id}-padding-string";`,
        `  const out = ${targetName}(n + ctxBefore1.length, ctxBefore2);`,
        `  const ctxAfter1 = "batch-usage-context-after-1-${tagPrefix}-${id}-padding-string";`,
        `  const ctxAfter2 = "batch-usage-context-after-2-${tagPrefix}-${id}-padding-string";`,
        `  return out + ctxAfter1.length + ctxAfter2.length;`,
        "}",
        "",
      );
    }
    return lines.join("\n");
  }

  const tailCallersLines = [
    `import { ${targetNames.slice(3).join(", ")} } from "./batch_targets_module";`,
    "",
    ...targetNames.slice(3).map(
      (name, i) =>
        `export function invokeTail${String(i + 4).padStart(2, "0")}(n: number): number { return ${name}(n, "tail-${i + 4}"); }`,
    ),
    "",
  ];

  const sb = createSandbox(
    "s5-ts-batch",
    {
      "tsconfig.json": JSON.stringify(
        { compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true }, include: ["src"] },
        null,
        2,
      ),
      "src/batch_targets_module.ts": targetLines.join("\n"),
      "src/callers_t1.ts": buildBatchCallerFile(targetNames[0], "firstTarget", 14),
      "src/callers_t2.ts": buildBatchCallerFile(targetNames[1], "secondTarget", 14),
      "src/callers_t3.ts": buildBatchCallerFile(targetNames[2], "thirdTarget", 14),
      "src/callers_tail.ts": tailCallersLines.join("\n"),
    },
    { linkTs: true },
  );

  try {
    const threeTargets = targetNames.slice(0, 3).map((n) => `src/batch_targets_module.ts::${n}`);
    const twelveTargets = targetNames.map((n) => `src/batch_targets_module.ts::${n}`);
    const footerFor = (n) =>
      `... (${n} target(s) omitted due to --budget; split batch into fewer targets or narrow with --no-tests)`;

    // 1. Control: 3 targets `--usages --context 3 --budget 0` -> full unclipped output > 12 KB
    const unlimText = await sb.c80(["callers", ...threeTargets, "--usages", "--context", "3", "--budget", "0", "--root", sb.ws]);
    assert.strictEqual(unlimText.status, 0, `batch --budget 0 text failed: ${unlimText.stderr}`);
    const unlimBytes = Buffer.byteLength(unlimText.stdout, "utf8");
    assert.ok(unlimBytes > 12_000, `rig sanity: 3-target batch --budget 0 must exceed 12 KB, got ${unlimBytes} B`);

    const unlimJsonRes = await sb.c80([
      "callers",
      ...threeTargets,
      "--usages",
      "--context",
      "3",
      "--budget",
      "0",
      "--root",
      sb.ws,
      "--json",
    ]);
    const unlim = assertJsonOk(unlimJsonRes, "callers", "batch 3-target --budget 0");
    assert.strictEqual(unlim.batch, true);
    assert.strictEqual(unlim.results.length, 3);
    assert.strictEqual(unlim.omittedCount ?? 0, 0);
    assert.ok(!unlim.truncated, `batch --budget 0 must not be truncated, got ${unlim.truncated}`);

    // 2. Default 3-target batch (no `--budget`): text MUST fit <= 9,500 B, truncated: true
    const defText = await sb.c80(["callers", ...threeTargets, "--usages", "--context", "3", "--root", sb.ws]);
    assert.strictEqual(defText.status, 0, `batch default text failed: ${defText.stderr}`);
    const defBytes = Buffer.byteLength(defText.stdout, "utf8");
    assert.ok(defBytes <= SHELL_SAFE_BYTES, `default batch callers text must be <= ${SHELL_SAFE_BYTES} B, got ${defBytes} B`);

    const defJsonRes = await sb.c80(["callers", ...threeTargets, "--usages", "--context", "3", "--root", sb.ws, "--json"]);
    const def = assertJsonOk(defJsonRes, "callers", "batch 3-target default");
    assert.strictEqual(def.batch, true);
    assert.strictEqual(def.truncated, true, "default 3-target batch overflow must set truncated: true");
    assert.strictEqual(def.results.length + (def.omittedCount ?? 0), 3);
    if ((def.omittedCount ?? 0) > 0) {
      assert.ok(
        defText.stdout.includes(footerFor(def.omittedCount)),
        `default batch omitted ${def.omittedCount} targets but text lacked exact footer:\n${defText.stdout}`,
      );
    }

    // 3. Explicit 3-target `--usages --budget 600` (<= 2,400 B = 600 * 4)
    const b600Text = await sb.c80([
      "callers",
      ...threeTargets,
      "--usages",
      "--context",
      "3",
      "--budget",
      "600",
      "--root",
      sb.ws,
    ]);
    assert.strictEqual(b600Text.status, 0, `batch --budget 600 text failed: ${b600Text.stderr}`);
    const b600Bytes = Buffer.byteLength(b600Text.stdout, "utf8");
    assert.ok(
      b600Bytes <= 2_400,
      `batch --budget 600 text must be <= 2,400 B (600 * 4), got ${b600Bytes} B\nstdout:\n${b600Text.stdout}`,
    );

    const b600JsonRes = await sb.c80([
      "callers",
      ...threeTargets,
      "--usages",
      "--context",
      "3",
      "--budget",
      "600",
      "--root",
      sb.ws,
      "--json",
    ]);
    const b600 = assertJsonOk(b600JsonRes, "callers", "batch 3-target --budget 600");
    assert.strictEqual(b600.batch, true);
    assert.strictEqual(b600.truncated, true, "batch --budget 600 must set truncated: true");
    assert.strictEqual(b600.results.length + (b600.omittedCount ?? 0), 3);
    if ((b600.omittedCount ?? 0) > 0) {
      assert.ok(
        b600Text.stdout.includes(footerFor(b600.omittedCount)),
        `batch --budget 600 omitted ${b600.omittedCount} targets but text lacked exact footer:\n${b600Text.stdout}`,
      );
    }

    // 4. Guaranteed trailing omission (12 targets `--usages --budget 200` <= 800 B, bare headers alone exceed 1,300 B!)
    const omitText = await sb.c80([
      "callers",
      ...twelveTargets,
      "--usages",
      "--budget",
      "200",
      "--root",
      sb.ws,
    ]);
    assert.strictEqual(omitText.status, 0, `12-target batch --budget 200 text failed: ${omitText.stderr}`);
    const omitBytes = Buffer.byteLength(omitText.stdout, "utf8");
    assert.ok(
      omitBytes <= 800,
      `12-target batch --budget 200 text must be <= 800 B (200 * 4), got ${omitBytes} B\nstdout:\n${omitText.stdout}`,
    );

    const omitJsonRes = await sb.c80([
      "callers",
      ...twelveTargets,
      "--usages",
      "--budget",
      "200",
      "--root",
      sb.ws,
      "--json",
    ]);
    const omit = assertJsonOk(omitJsonRes, "callers", "batch 12-target --budget 200 omission");
    assert.strictEqual(omit.batch, true);
    assert.strictEqual(omit.truncated, true, "omission batch must set BatchCallersResult.truncated = true");
    assert.ok(
      Number.isInteger(omit.omittedCount) && omit.omittedCount > 0,
      `12-target batch at --budget 200 MUST omit trailing targets (omittedCount > 0), got ${JSON.stringify(omit.omittedCount)}`,
    );
    assert.ok(omit.results.length >= 1, `expected at least 1 kept target, got ${omit.results.length}`);
    assert.strictEqual(
      omit.results.length + omit.omittedCount,
      12,
      `kept (${omit.results.length}) + omitted (${omit.omittedCount}) must equal 12`,
    );
    const expectedFooter = footerFor(omit.omittedCount);
    assert.ok(
      omitText.stdout.includes(expectedFooter),
      `omission batch text must emit exact footer:\nexpected: ${expectedFooter}\nactual stdout:\n${omitText.stdout}`,
    );
  } finally {
    await sb.cleanup();
  }
});
