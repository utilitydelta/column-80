"use strict";

// Blind Oracle contract tests for Session 4H (`c80` v0.7.2) Phase 2:
//   Section 2A: Budget-Footer Hygiene — stop coaching `--budget 0` across
//               `body` (single long fn, imports truncated/omitted, batch),
//               `outline` (single large file compaction, docs-omitted,
//               directory grouped summary, omitted files/symbols), `shape`
//               (single & batch budget omission), `callers`, `refs`, and `find`
//               batch/single omission; while explicit `--budget 0` remains
//               strictly unlimited (`pack` still prints `unlimited`).
//   Section 2B: Top-of-file header slice in `c80 body <file>:<line>`
//               (`extractFileHeaderSlice` across Rust, TS/JS, Go, Python, C#;
//               live Rust + TS `kind: "header"` / `symbol: "<header>"` /
//               `--raw` / `imports: undefined`, preserving import-line,
//               symbol-line, and empty-file controls) + honest non-`ENOENT`
//               I/O error surfacing (`chmod 0o000` `EACCES` must not be
//               disguised as `not-found: file not found:`).
//   Section 2C: Rust `c80 find` completeness — `#` all-symbols workspace query
//               (`Lead::sent`, `sent`, `write_cursor`, bare `c80 body Lead::sent`)
//               and `macro_rules!` / `pub macro` kind classification (`"macro"`
//               in `mapOutlineSymbolKind`, `c80 find --kind macro`, and
//               `c80 outline --kind macro`).
//   Section 2D: CLI Ergonomic Parity — multi-file `c80 verify <file...>`
//               (`BatchVerifyResult`, `--remediate`, fail-closed exit 0/1/2,
//               single-file backward compat), `c80 shape <file>::<Type>` &
//               `--file <dir>` (TS + Rust, conflict refusal, ambiguity & miss),
//               and inactive-`#[cfg]` empty Rust `outline` hint
//               (`hasInactiveRustCfgItems`, `inactiveCfgHint: true`,
//               `meta.warnings`, text hint, and filtered/empty controls).
//
// Strictly black-box against `node dist/c80.cjs` and the frozen CLI/wire
// contract in `session-v94/goal.md`. Zero reads of `src/` internals.
//
// Run: SKIP_LIVE=1 node --test test/c80-v94-p2-oracle.test.cjs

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

const AGENT_ID = "v94-p2-l1-oracle";
const SHELL_CAP_BYTES = 10_240;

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

// ---------------------------------------------------------------------------
// Public exported contract bundle (bundled into os.tmpdir(), zero repo files)
// ---------------------------------------------------------------------------

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p2-mod-"));
const bundleOutfile = path.join(bundleDir, "contract.cjs");
let contractMod = null;
let contractBundleError = null;

try {
  esbuild.buildSync({
    stdin: {
      contents: [
        'export * as importsSlice from "./src/cli/importsSlice";',
        'export * as bodyCore from "./src/cli/bodyCore";',
        'export * as addressing from "./src/cli/addressing";',
        'export * as outlineCore from "./src/cli/outlineCore";',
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

function normalizedLines(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function lineOf(src, pattern) {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const idx = lines.findIndex((l) => (pattern instanceof RegExp ? pattern.test(l) : l.includes(pattern)));
  assert.ok(idx >= 0, `fixture bug: could not locate ${String(pattern)} in source`);
  return idx + 1;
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

function minimalTsConfig() {
  return (
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "CommonJS",
          moduleResolution: "node",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ) + "\n"
  );
}

function minimalCargoToml(name, extra = "") {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${extra}`;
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
  if (fs.existsSync(sb.ws) && fs.existsSync(sb.runtimeDir)) {
    try {
      const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", sb.ws, "--json"], {
        cwd: sb.ws,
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
      const full = path.join(sb.runtimeDir, ent);
      if (ent.endsWith(".pid")) {
        const pid = Number(fs.readFileSync(full, "utf8").trim());
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
          sb.daemonPids.add(pid);
          trackedPids.add(pid);
        }
      } else if (ent.endsWith(".lock")) {
        const pidFile = path.join(full, "pid");
        if (fs.existsSync(pidFile)) {
          const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
            sb.daemonPids.add(pid);
            trackedPids.add(pid);
          }
        }
      }
    }
  } catch {
    // ignore
  }

  const psEntries = listPsEntries();
  for (const e of psEntries) {
    if (e.pid === process.pid) continue;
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
      if (e.ppid === parent && !seen.has(e.pid) && e.pid !== process.pid) {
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
    const alive = [...pids].filter((pid) => pid !== process.pid && isPidAlive(pid));
    if (alive.length === 0) return [];
    await sleep(60);
  }
  return [...pids].filter((pid) => pid !== process.pid && isPidAlive(pid));
}

function createSandbox(prefix, files, opts = {}) {
  const { initGit = true, linkTs = false, rustLock = false, envExtra = {} } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p2-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (files && Object.keys(files).length > 0) writeFiles(ws, files);
  if (linkTs) linkTypeScript(ws);
  if (rustLock) generateCargoLockOffline(ws);

  const sb = {
    baseDir,
    runtimeDir,
    ws: canon(ws),
    envExtra,
    daemonPids: new Set(),
    childPids: new Set(),
    cleaned: false,
    async c80(args, callOpts = {}) {
      const res = await runC80(args, {
        cwd: callOpts.cwd ?? this.ws,
        runtimeDir: this.runtimeDir,
        envExtra: { ...this.envExtra, ...(callOpts.envExtra ?? {}) },
        timeoutMs: callOpts.timeoutMs ?? 120000,
      });
      snapshotSandboxDaemons(this);
      return res;
    },
    async cleanup({ bestEffort = false } = {}) {
      if (this.cleaned) return;
      this.cleaned = true;
      let statusRunning;
      let survivors = [];
      try {
        snapshotSandboxDaemons(this);
        if (fs.existsSync(this.ws)) {
          await runC80(["stop", "--root", this.ws, "--json"], {
            cwd: this.ws,
            runtimeDir: this.runtimeDir,
            envExtra: this.envExtra,
            timeoutMs: 30000,
          }).catch(() => {});
          const st = await runC80(["status", "--root", this.ws, "--json"], {
            cwd: this.ws,
            runtimeDir: this.runtimeDir,
            envExtra: this.envExtra,
            timeoutMs: 15000,
          }).catch(() => null);
          statusRunning = st?.json?.result?.running;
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

      if (!bestEffort) {
        assert.strictEqual(
          statusRunning,
          false,
          `c80 status --root ${this.ws} --json must report running: false after stop`,
        );
        assert.deepStrictEqual(
          survivors,
          [],
          `sandbox ${prefix} left surviving daemon/LSP PIDs after c80 stop: ${survivors.join(", ")}`,
        );
      }
    },
  };

  activeSandboxes.add(sb);
  return sb;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await sb.cleanup({ bestEffort: true }).catch(() => {});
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
  for (const d of tempDirsToClean) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Shared assertion helpers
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
  assert.ok(
    res.json?.result && typeof res.json.result === "object",
    `${ctx}: missing result object: ${res.stdout}`,
  );
  return res.json.result;
}

function assertJsonError(res, expectedCode, ctx, expectedStatus = 2) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${ctx}: invalid JSON stdout: ${res.parseError?.message}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(
    res.status,
    expectedStatus,
    `${ctx}: expected exit ${expectedStatus}, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  assert.strictEqual(res.json?.ok, false, `${ctx}: expected json.ok === false: ${res.stdout}`);
  assert.strictEqual(
    res.json?.error?.code,
    expectedCode,
    `${ctx}: expected error.code === ${expectedCode}, got ${JSON.stringify(res.json?.error)}`,
  );
  return res.json.error;
}

function assertTextOk(res, ctx) {
  assert.strictEqual(
    res.status,
    0,
    `${ctx}: expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  return res.stdout;
}

function assertCleanBudgetFooter(text, { statusPattern, guidancePattern, ctx }) {
  assert.ok(
    !text.includes("--budget 0"),
    `${ctx}: truncation/compaction/omission footer MUST NOT coach "--budget 0":\n--- tail ---\n${text.slice(-600)}`,
  );
  assert.match(
    text,
    statusPattern,
    `${ctx}: footer must clearly state truncation/compaction/omission (${statusPattern}):\n--- tail ---\n${text.slice(-600)}`,
  );
  assert.match(
    text,
    guidancePattern,
    `${ctx}: footer must give actionable shell-safe guidance (${guidancePattern}):\n--- tail ---\n${text.slice(-600)}`,
  );
}

function assertHeaderSliceMatchesDisk(slice, rawText, expectedStart, expectedEnd, label) {
  assert.ok(
    slice && typeof slice === "object",
    `${label}: expected FileHeaderSlice object, got ${JSON.stringify(slice)}`,
  );
  assert.strictEqual(
    slice.startLine,
    expectedStart,
    `${label}: expected startLine=${expectedStart}, got ${slice.startLine}`,
  );
  assert.strictEqual(
    slice.endLine,
    expectedEnd,
    `${label}: expected endLine=${expectedEnd}, got ${slice.endLine}`,
  );
  const content = typeof slice.text === "string" ? slice.text : slice.body;
  assert.strictEqual(
    typeof content,
    "string",
    `${label}: FileHeaderSlice must expose string text/body; got keys ${Object.keys(slice).join(",")}`,
  );
  assert.ok(!content.includes("\r"), `${label}: header slice must normalize CRLF`);
  const disk = normalizedLines(rawText);
  const expected = disk.slice(expectedStart - 1, expectedEnd).join("\n");
  assert.strictEqual(
    content,
    expected,
    `${label}: slice content (${expectedStart}-${expectedEnd}) must match disk verbatim.\nExpected:\n${JSON.stringify(expected)}\nActual:\n${JSON.stringify(content)}`,
  );
  return content;
}

function flattenOutlineSymbols(symbols) {
  const out = [];
  for (const sym of symbols || []) {
    out.push(sym);
    if (Array.isArray(sym.children)) {
      out.push(...flattenOutlineSymbols(sym.children));
    }
  }
  return out;
}

function extractBatchVerifyPayload(json, ctx) {
  const payload =
    json?.result?.batch === true
      ? json.result
      : json?.error?.details?.batch === true
        ? json.error.details
        : null;
  assert.ok(
    payload && payload.batch === true && Array.isArray(payload.results),
    `${ctx}: expected BatchVerifyResult ({ batch: true, results: [...] }), got ${JSON.stringify(json)}`,
  );
  return payload;
}

function isBatchVerifyItemOk(item) {
  return Boolean(item && (item.status === "ok" || item.ok === true));
}

function isBatchVerifyItemError(item) {
  return Boolean(item && (item.status === "error" || item.ok === false));
}

// ===========================================================================
// SECTION 2A — Budget-Footer Hygiene (Stop Coaching `--budget 0`)
// ===========================================================================

function buildSection2AFixtureFiles() {
  const files = {
    "tsconfig.json": minimalTsConfig(),
  };

  // 1. Long single function (~360 lines, > 14 KB) for `body` single-target truncation & `pack --budget 0` control.
  const giantLines = [
    "export function giantCompute(seed: number): number {",
    "  let acc = seed;",
  ];
  for (let i = 1; i <= 350; i += 1) {
    giantLines.push(
      `  acc = (acc + ${i} * 17 + (seed ^ ${i})) % 1000003; // accumulation step number ${String(i).padStart(3, "0")} padding text`,
    );
  }
  giantLines.push("  return acc;", "}", "");
  files["src/giant.ts"] = giantLines.join("\n");

  // 2. Heavy imports file for `body --with-imports` imports truncated vs imports omitted.
  const helperExports = [];
  const impLines = [];
  for (let i = 1; i <= 45; i += 1) {
    const id = `helperConstantValue_${String(i).padStart(2, "0")}`;
    helperExports.push(`export const ${id} = ${i};`);
    impLines.push(`  ${id},`);
  }
  files["src/imp_helpers.ts"] = helperExports.join("\n") + "\n";
  files["src/heavy_imports.ts"] = [
    "import {",
    ...impLines,
    '} from "./imp_helpers";',
    "",
    "export function shortImportsUser(): number {",
    "  return helperConstantValue_01 + helperConstantValue_45;",
    "}",
    "",
    "export function mediumImportsUser(seed: number): number {",
    "  let total = seed + helperConstantValue_01;",
    ...Array.from(
      { length: 42 },
      (_, i) =>
        `  total += helperConstantValue_${String((i % 45) + 1).padStart(2, "0")} * ${i + 2}; // step ${i}`,
    ),
    "  return total;",
    "}",
    "",
  ].join("\n");

  // 3. Batch functions for `body` batch omission (8 functions x ~40 lines = > 14 KB).
  const batchFnLines = [];
  for (let fn = 0; fn < 8; fn += 1) {
    batchFnLines.push(`export function batchWorker${fn}(input: number): number {`);
    batchFnLines.push(`  let val = input + ${fn};`);
    for (let j = 1; j <= 36; j += 1) {
      batchFnLines.push(
        `  val = (val * 31 + ${j} + ${fn}) % 9973; // batchWorker${fn} step ${j} deterministic payload`,
      );
    }
    batchFnLines.push("  return val;", "}", "");
  }
  files["src/batch_fns.ts"] = batchFnLines.join("\n");

  // 4. Large file for `outline` compaction (depth-collapsed / truncated) & explicit tight `--budget`.
  const bigOutlineLines = [];
  for (let c = 0; c < 36; c += 1) {
    const cls = `PipelineStage${String(c).padStart(2, "0")}`;
    bigOutlineLines.push(
      `/** Stage ${c} orchestrates batch validation, checkpoint flushing, and telemetry aggregation. */`,
    );
    bigOutlineLines.push(`export class ${cls} {`);
    for (let m = 0; m < 6; m += 1) {
      bigOutlineLines.push(
        `  /** Execute sub-operation ${m} for stage ${c} with deterministic recovery semantics. */`,
      );
      bigOutlineLines.push(
        `  public executeStep${m}(payload: string, retries: number): boolean { return payload.length > retries + ${m}; }`,
      );
    }
    bigOutlineLines.push("}", "");
  }
  files["src/big_outline.ts"] = bigOutlineLines.join("\n");

  // 5. Docs-heavy flat file for `outline` docs-omitted compaction:
  //    ~90 top-level functions with verbose docstrings (~16 KB with docs, ~5.5 KB without docs -> triggers docs-omitted under default 2000-token budget!).
  const docsHeavyLines = [];
  for (let i = 0; i < 90; i += 1) {
    const name = `documentedOperation${String(i).padStart(2, "0")}`;
    docsHeavyLines.push(
      `/** Comprehensive summary for ${name}: validates input invariants, checks bounds, normalizes records, and enforces deterministic framing across shards. */`,
    );
    docsHeavyLines.push(`export function ${name}(value: number): number { return value + ${i}; }`);
    docsHeavyLines.push("");
  }
  files["src/docs_heavy.ts"] = docsHeavyLines.join("\n");

  // 6. Directory with 25 files for `outline` directory grouped summaries & omitted files under tight `--budget`.
  for (let d = 0; d < 25; d += 1) {
    const pad = String(d).padStart(2, "0");
    const modLines = [];
    for (let f = 0; f < 10; f += 1) {
      modLines.push(`/** Module ${pad} exported helper ${f} performing bounded shard transformation. */`);
      modLines.push(`export function dirMod${pad}Fn${f}(arg: string): number { return arg.length + ${f}; }`);
    }
    files[`src/dir_many/mod_${pad}.ts`] = modLines.join("\n") + "\n";
  }

  // 7. Giant type (> 14 KB unclipped!) & batch types for `shape` truncation / omission.
  const shapeLines = [];
  for (let t = 0; t < 10; t += 1) {
    const name = `NestedPayloadSpec${String(t).padStart(2, "0")}`;
    shapeLines.push(`export interface ${name} {`);
    for (let f = 1; f <= 16; f += 1) {
      shapeLines.push(`  nested_segment_${t}_attribute_field_${String(f).padStart(2, "0")}: string;`);
    }
    shapeLines.push("}", "");
  }
  shapeLines.push("export class HugeShapeRoot {");
  for (let f = 1; f <= 18; f += 1) {
    shapeLines.push(`  public rootField${String(f).padStart(2, "0")}: number = ${f};`);
  }
  for (let t = 0; t < 10; t += 1) {
    shapeLines.push(`  public payloadSpec${String(t).padStart(2, "0")}!: NestedPayloadSpec${String(t).padStart(2, "0")};`);
  }
  for (let m = 1; m <= 110; m += 1) {
    shapeLines.push(
      `  public computeDiagnosticMetric${String(m).padStart(3, "0")}(segmentOffset: number, partitionLabel: string, verifyStrict: boolean): number { return verifyStrict ? segmentOffset + partitionLabel.length + ${m} : ${m}; }`,
    );
  }
  shapeLines.push("}", "");
  for (const bName of ["BatchShapeA", "BatchShapeB", "BatchShapeC", "BatchShapeD", "BatchShapeE"]) {
    shapeLines.push(`export interface ${bName} {`);
    for (let f = 1; f <= 24; f += 1) {
      shapeLines.push(`  ${bName.toLowerCase()}_descriptor_prop_${String(f).padStart(2, "0")}: string;`);
    }
    shapeLines.push("}", "");
  }
  files["src/big_shape.ts"] = shapeLines.join("\n");

  // 8. `callers` fixture: 8 targets each called from 6 verbose callers (guarantees batch omission under tight budget).
  const callerExports = [];
  const callerImports = [];
  for (let k = 0; k < 8; k += 1) {
    callerExports.push(`export function callerTarget${k}(x: number): number { return x + ${(k + 1) * 10}; }`);
    callerImports.push(`callerTarget${k}`);
  }
  files["src/callers_mod.ts"] = callerExports.join("\n") + "\n";
  const callersUseLines = [`import { ${callerImports.join(", ")} } from "./callers_mod";`, ""];
  for (let k = 0; k < 8; k += 1) {
    for (let c = 0; c < 6; c += 1) {
      callersUseLines.push(`export function invokeTarget${k}_site_${c}(seed: number): number {`);
      callersUseLines.push(`  const descriptivePrefix_${k}_${c} = seed * ${c + 2} + 1000;`);
      callersUseLines.push(`  const computedOutcome_${k}_${c} = callerTarget${k}(descriptivePrefix_${k}_${c});`);
      callersUseLines.push(`  return computedOutcome_${k}_${c} + ${c};`);
      callersUseLines.push("}", "");
    }
  }
  files["src/callers_use.ts"] = callersUseLines.join("\n");

  // 9. `refs` fixture: 8 exported constants referenced 8 times each across verbose lines.
  const refSyms = Array.from({ length: 8 }, (_, i) => `REF_TOKEN_${i}`);
  files["src/refs_mod.ts"] =
    refSyms.map((s, i) => `export const ${s} = ${(i + 1) * 101};`).join("\n") + "\n";
  const refsUseLines = [`import { ${refSyms.join(", ")} } from "./refs_mod";`, ""];
  for (let r = 0; r < refSyms.length; r += 1) {
    for (let u = 0; u < 8; u += 1) {
      refsUseLines.push(`export function readRef_${r}_${u}(n: number): number {`);
      refsUseLines.push(`  const paddedContextVariable_${r}_${u} = n + ${u};`);
      refsUseLines.push(`  return paddedContextVariable_${r}_${u} + ${refSyms[r]} + ${r * 10 + u};`);
      refsUseLines.push("}", "");
    }
  }
  files["src/refs_use.ts"] = refsUseLines.join("\n");

  // 10. `find` fixture: 8 symbol families x 12 exported functions with long signatures.
  const findLines = [];
  for (let f = 0; f < 8; f += 1) {
    const fam = `FindFam${f}`;
    for (let i = 0; i < 12; i += 1) {
      const id = `${fam}Processor${String(i).padStart(2, "0")}`;
      findLines.push(
        `export function ${id}(segmentName: string, offsetBytes: number, checksumSeed: number, verifyStrict: boolean): number { return segmentName.length + offsetBytes + checksumSeed + (verifyStrict ? 1 : 0); }`,
      );
    }
  }
  files["src/find_many.ts"] = findLines.join("\n") + "\n";

  return files;
}

test("Section 2A: budget truncation/compaction/omission footers never coach '--budget 0' across body/outline/shape/callers/refs/find, while explicit '--budget 0' stays unlimited", async (t) => {
  const sb = createSandbox("sec2a", buildSection2AFixtureFiles(), { linkTs: true });
  try {
    await t.test("2A.1a body single long function (default & tight --budget) omits '--budget 0'", async () => {
      const giantDefJson = assertJsonOk(
        await sb.c80(["body", "src/giant.ts::giantCompute", "--json"]),
        "body",
        "2A.1a giant default json",
      );
      assert.strictEqual(giantDefJson.truncated, true, "rig sanity: giantCompute must truncate under default budget");
      const giantDefText = assertTextOk(
        await sb.c80(["body", "src/giant.ts::giantCompute"]),
        "2A.1a giant default text",
      );
      assertCleanBudgetFooter(giantDefText, {
        statusPattern: /truncated by --budget/i,
        guidancePattern: /--max-lines\s+80|c80 outline .*--match/i,
        ctx: "2A.1a body giant default",
      });

      const giantTightText = assertTextOk(
        await sb.c80(["body", "src/giant.ts::giantCompute", "--budget", "200"]),
        "2A.1a giant tight text",
      );
      assertCleanBudgetFooter(giantTightText, {
        statusPattern: /truncated by --budget/i,
        guidancePattern: /--max-lines\s+80|c80 outline .*--match/i,
        ctx: "2A.1a body giant --budget 200",
      });
    });

    await t.test("2A.1b body --with-imports (imports truncated & imports omitted) omits '--budget 0'", async () => {
      let sawImportsTruncated = false;
      for (const b of ["180", "240", "300", "380"]) {
        const txt = assertTextOk(
          await sb.c80(["body", "src/heavy_imports.ts::shortImportsUser", "--with-imports", "--budget", b]),
          `2A.1b imports truncated probe --budget ${b}`,
        );
        if (/imports truncated by --budget/i.test(txt)) {
          sawImportsTruncated = true;
          assertCleanBudgetFooter(txt, {
            statusPattern: /imports truncated by --budget/i,
            guidancePattern: /--max-lines\s+80|fewer targets/i,
            ctx: `2A.1b body imports truncated (--budget ${b})`,
          });
          break;
        }
      }
      assert.ok(sawImportsTruncated, "rig sanity: expected tight budget to emit 'imports truncated by --budget'");

      let sawImportsOmitted = false;
      for (const b of ["250", "350", "450", "550", "650"]) {
        const txt = assertTextOk(
          await sb.c80(["body", "src/heavy_imports.ts::mediumImportsUser", "--with-imports", "--budget", b]),
          `2A.1b imports omitted probe --budget ${b}`,
        );
        if (/imports omitted by --budget/i.test(txt)) {
          sawImportsOmitted = true;
          assertCleanBudgetFooter(txt, {
            statusPattern: /imports omitted by --budget/i,
            guidancePattern: /fewer targets|raise --budget|--max-lines/i,
            ctx: `2A.1b body imports omitted (--budget ${b})`,
          });
          break;
        }
      }
      assert.ok(sawImportsOmitted, "rig sanity: expected tight budget to emit 'imports omitted by --budget'");
    });

    await t.test("2A.1c body multi-target batch omission (default & tight) omits '--budget 0'", async () => {
      const batchArgs = Array.from({ length: 8 }, (_, i) => `src/batch_fns.ts::batchWorker${i}`);
      const batchDefJson = assertJsonOk(
        await sb.c80(["body", ...batchArgs, "--json"]),
        "body",
        "2A.1c body batch default json",
      );
      assert.strictEqual(batchDefJson.batch, true);
      assert.ok(
        batchDefJson.truncated === true || (batchDefJson.omittedCount ?? 0) > 0,
        `rig sanity: 8-fn body batch must truncate/omit under default budget; got ${JSON.stringify({ truncated: batchDefJson.truncated, omittedCount: batchDefJson.omittedCount })}`,
      );
      const batchDefText = assertTextOk(
        await sb.c80(["body", ...batchArgs]),
        "2A.1c body batch default text",
      );
      assertCleanBudgetFooter(batchDefText, {
        statusPattern: /omitted by --budget|truncated by --budget/i,
        guidancePattern: /split batch|fewer targets|--max-lines\s+80/i,
        ctx: "2A.1c body batch default",
      });

      const batchTightText = assertTextOk(
        await sb.c80(["body", ...batchArgs, "--budget", "400"]),
        "2A.1c body batch --budget 400 text",
      );
      assertCleanBudgetFooter(batchTightText, {
        statusPattern: /omitted by --budget|truncated by --budget/i,
        guidancePattern: /split batch|fewer targets|--max-lines\s+80/i,
        ctx: "2A.1c body batch --budget 400",
      });
    });

    await t.test("2A.2a outline single large file compaction & tight omitted symbols omit '--budget 0'", async () => {
      const bigJson = assertJsonOk(
        await sb.c80(["outline", "src/big_outline.ts", "--json"]),
        "outline",
        "2A.2a big outline default json",
      );
      assert.ok(
        Boolean(bigJson.compaction) || bigJson.truncated === true || (bigJson.omittedCount ?? 0) > 0,
        `rig sanity: big_outline.ts must compact/truncate under default budget`,
      );
      const bigText = assertTextOk(
        await sb.c80(["outline", "src/big_outline.ts"]),
        "2A.2a big outline default text",
      );
      assertCleanBudgetFooter(bigText, {
        statusPattern: /compacted|omitted by/i,
        guidancePattern: /--match|--kind|--exported|subdirectory/i,
        ctx: "2A.2a outline big default",
      });

      const tightSymJson = assertJsonOk(
        await sb.c80(["outline", "src/big_outline.ts", "--budget", "250", "--json"]),
        "outline",
        "2A.2a big outline --budget 250 json",
      );
      assert.ok(
        tightSymJson.omittedCount > 0 || tightSymJson.truncated === true,
        `rig sanity: --budget 250 must omit symbols`,
      );
      const tightSymText = assertTextOk(
        await sb.c80(["outline", "src/big_outline.ts", "--budget", "250"]),
        "2A.2a big outline --budget 250 text",
      );
      assertCleanBudgetFooter(tightSymText, {
        statusPattern: /omitted by/i,
        guidancePattern: /--match|subdirectory/i,
        ctx: "2A.2a outline omitted symbols (--budget 250)",
      });
    });

    await t.test("2A.2b outline docs-omitted compaction omits '--budget 0'", async () => {
      let sawDocsOmitted = false;
      for (const extraArgs of [[], ["--budget", "1200"], ["--budget", "900"]]) {
        const jRes = assertJsonOk(
          await sb.c80(["outline", "src/docs_heavy.ts", ...extraArgs, "--json"]),
          "outline",
          `2A.2b docs_heavy json ${extraArgs.join(" ")}`,
        );
        const tRes = assertTextOk(
          await sb.c80(["outline", "src/docs_heavy.ts", ...extraArgs]),
          `2A.2b docs_heavy text ${extraArgs.join(" ")}`,
        );
        if (jRes.compaction?.stage === "docs-omitted" || /doc summaries omitted/i.test(tRes)) {
          sawDocsOmitted = true;
          assertCleanBudgetFooter(tRes, {
            statusPattern: /compacted.*doc summaries omitted/i,
            guidancePattern: /--match|--exported/i,
            ctx: `2A.2b outline docs-omitted (${extraArgs.join(" ") || "default"})`,
          });
          break;
        }
      }
      assert.ok(sawDocsOmitted, "rig sanity: expected docs_heavy.ts to trigger docs-omitted compaction");
    });

    await t.test("2A.2c outline directory grouped summary & tight omitted files omit '--budget 0'", async () => {
      const dirDefText = assertTextOk(
        await sb.c80(["outline", "src/dir_many"]),
        "2A.2c dir outline default text",
      );
      assertCleanBudgetFooter(dirDefText, {
        statusPattern: /compacted.*grouped summaries|omitted by/i,
        guidancePattern: /--match|single file|subdirectory/i,
        ctx: "2A.2c outline directory default grouped summary",
      });

      const dirTightText = assertTextOk(
        await sb.c80(["outline", "src/dir_many", "--budget", "250"]),
        "2A.2c dir outline --budget 250 text",
      );
      assertCleanBudgetFooter(dirTightText, {
        statusPattern: /omitted by|compacted/i,
        guidancePattern: /--match|subdirectory|single file/i,
        ctx: "2A.2c outline directory tight omitted files",
      });
    });

    await t.test("2A.3 shape: single-type default & batch tight budget omission footers omit '--budget 0'", async () => {
      const singleDefJson = assertJsonOk(
        await sb.c80(["shape", "HugeShapeRoot", "--lang", "ts", "--json"]),
        "shape",
        "2A.3 shape single default json",
      );
      const singleDefText = assertTextOk(
        await sb.c80(["shape", "HugeShapeRoot", "--lang", "ts"]),
        "2A.3 shape single default text",
      );
      assert.ok(
        (singleDefJson.dropped?.length ?? 0) > 0 ||
          (singleDefJson.droppedBy?.length ?? 0) > 0 ||
          singleDefJson.truncated === true ||
          /omitted by --budget|truncated/i.test(singleDefText),
        `rig sanity: HugeShapeRoot must drop/truncate under default budget; got dropped=${JSON.stringify(singleDefJson.dropped)} droppedBy=${JSON.stringify(singleDefJson.droppedBy)}`,
      );
      assertCleanBudgetFooter(singleDefText, {
        statusPattern: /omitted by --budget|truncated/i,
        guidancePattern: /split batch|fewer types|c80 outline|--match/i,
        ctx: "2A.3 shape single default",
      });

      const batchArgs = ["BatchShapeA", "BatchShapeB", "BatchShapeC", "BatchShapeD", "BatchShapeE"];
      const batchTightText = assertTextOk(
        await sb.c80(["shape", ...batchArgs, "--lang", "ts", "--budget", "250"]),
        "2A.3 shape batch --budget 250 text",
      );
      assertCleanBudgetFooter(batchTightText, {
        statusPattern: /omitted by --budget|truncated/i,
        guidancePattern: /split batch|fewer types|c80 outline|--match/i,
        ctx: "2A.3 shape batch --budget 250",
      });
    });

    await t.test("2A.4a callers batch omission omits '--budget 0'", async () => {
      const callerTargets = Array.from({ length: 8 }, (_, i) => `src/callers_mod.ts::callerTarget${i}`);
      const callersBatchJson = assertJsonOk(
        await sb.c80(["callers", ...callerTargets, "--usages", "--budget", "180", "--json"]),
        "callers",
        "2A.4a callers batch --budget 180 json",
      );
      assert.strictEqual(callersBatchJson.batch, true);
      assert.ok(
        (callersBatchJson.omittedCount ?? 0) > 0,
        `rig sanity: 8-target callers batch --budget 180 must omit trailing targets; got ${JSON.stringify({ truncated: callersBatchJson.truncated, omittedCount: callersBatchJson.omittedCount })}`,
      );
      const callersBatchText = assertTextOk(
        await sb.c80(["callers", ...callerTargets, "--usages", "--budget", "180"]),
        "2A.4a callers batch --budget 180 text",
      );
      assertCleanBudgetFooter(callersBatchText, {
        statusPattern: /omitted|truncated/i,
        guidancePattern: /split batch|fewer targets|--no-tests|--file|--kind/i,
        ctx: "2A.4a callers batch --budget 180",
      });
    });

    await t.test("2A.4b refs batch omission omits '--budget 0'", async () => {
      const refTargets = Array.from({ length: 8 }, (_, i) => `src/refs_mod.ts::REF_TOKEN_${i}`);
      const refsBatchJson = assertJsonOk(
        await sb.c80(["refs", ...refTargets, "--budget", "180", "--json"]),
        "refs",
        "2A.4b refs batch --budget 180 json",
      );
      assert.strictEqual(refsBatchJson.batch, true);
      assert.ok(
        (refsBatchJson.omittedCount ?? 0) > 0,
        `rig sanity: 8-target refs batch --budget 180 must omit trailing targets; got ${JSON.stringify({ truncated: refsBatchJson.truncated, omittedCount: refsBatchJson.omittedCount })}`,
      );
      const refsBatchText = assertTextOk(
        await sb.c80(["refs", ...refTargets, "--budget", "180"]),
        "2A.4b refs batch --budget 180 text",
      );
      assertCleanBudgetFooter(refsBatchText, {
        statusPattern: /omitted|truncated/i,
        guidancePattern: /split batch|fewer targets|--no-tests|--file|--kind/i,
        ctx: "2A.4b refs batch --budget 180",
      });
    });

    await t.test("2A.4c find batch & single omission omit '--budget 0'", async () => {
      const findQueries = Array.from({ length: 8 }, (_, i) => `FindFam${i}`);
      const findBatchJson = assertJsonOk(
        await sb.c80(["find", ...findQueries, "--lang", "ts", "--budget", "200", "--json"]),
        "find",
        "2A.4c find batch --budget 200 json",
      );
      assert.strictEqual(findBatchJson.batch, true);
      assert.ok(
        (findBatchJson.omittedCount ?? 0) > 0,
        `rig sanity: 8-query find batch --budget 200 must omit trailing queries; got ${JSON.stringify({ truncated: findBatchJson.truncated, omittedCount: findBatchJson.omittedCount })}`,
      );
      const findBatchText = assertTextOk(
        await sb.c80(["find", ...findQueries, "--lang", "ts", "--budget", "200"]),
        "2A.4c find batch --budget 200 text",
      );
      assertCleanBudgetFooter(findBatchText, {
        statusPattern: /omitted|truncated/i,
        guidancePattern: /split batch|fewer targets|--no-tests|--file|--kind/i,
        ctx: "2A.4c find batch --budget 200",
      });

      const findSingleJson = assertJsonOk(
        await sb.c80(["find", "FindFam0", "--lang", "ts", "--budget", "150", "--json"]),
        "find",
        "2A.4c find single --budget 150 json",
      );
      assert.strictEqual(findSingleJson.truncated, true, "rig sanity: find single --budget 150 must truncate");
      const findSingleText = assertTextOk(
        await sb.c80(["find", "FindFam0", "--lang", "ts", "--budget", "150"]),
        "2A.4c find single --budget 150 text",
      );
      assertCleanBudgetFooter(findSingleText, {
        statusPattern: /omitted|truncated/i,
        guidancePattern: /split batch|fewer targets|--no-tests|--file|--kind/i,
        ctx: "2A.4c find single --budget 150",
      });
    });

    await t.test("2A.5 Control: explicit '--budget 0' stays strictly unlimited on body, outline, shape, and pack (which still prints 'unlimited')", async () => {
      // body --budget 0
      const bodyUnlimJson = assertJsonOk(
        await sb.c80(["body", "src/giant.ts::giantCompute", "--budget", "0", "--json"]),
        "body",
        "2A.5 body --budget 0 json",
      );
      assert.strictEqual(bodyUnlimJson.truncated, false, "body --budget 0 must set truncated: false");
      const bodyUnlimText = assertTextOk(
        await sb.c80(["body", "src/giant.ts::giantCompute", "--budget", "0"]),
        "2A.5 body --budget 0 text",
      );
      assert.ok(
        Buffer.byteLength(bodyUnlimText, "utf8") > SHELL_CAP_BYTES,
        `body --budget 0 must return full >10 KB output, got ${Buffer.byteLength(bodyUnlimText, "utf8")} B`,
      );

      // outline --budget 0
      const outlineUnlimJson = assertJsonOk(
        await sb.c80(["outline", "src/big_outline.ts", "--budget", "0", "--json"]),
        "outline",
        "2A.5 outline --budget 0 json",
      );
      assert.strictEqual(outlineUnlimJson.truncated, false, "outline --budget 0 must set truncated: false");
      assert.strictEqual(outlineUnlimJson.omittedCount, 0, "outline --budget 0 must set omittedCount: 0");
      assert.strictEqual(outlineUnlimJson.compaction, undefined, "outline --budget 0 must not compact");

      // shape --budget 0
      const shapeUnlimJson = assertJsonOk(
        await sb.c80(["shape", "HugeShapeRoot", "--lang", "ts", "--budget", "0", "--json"]),
        "shape",
        "2A.5 shape --budget 0 json",
      );
      assert.strictEqual(Boolean(shapeUnlimJson.truncated), false, "shape --budget 0 must not truncate");
      assert.deepStrictEqual(shapeUnlimJson.dropped, [], "shape --budget 0 must drop nothing");
      const shapeUnlimText = assertTextOk(
        await sb.c80(["shape", "HugeShapeRoot", "--lang", "ts", "--budget", "0"]),
        "2A.5 shape --budget 0 text",
      );
      assert.ok(
        Buffer.byteLength(shapeUnlimText, "utf8") > SHELL_CAP_BYTES,
        `shape --budget 0 must return full >10 KB output, got ${Buffer.byteLength(shapeUnlimText, "utf8")} B`,
      );

      // pack --budget 0 (must remain unlimited and still print `budget: <N> tokens (unlimited)`)
      const packUnlimJson = assertJsonOk(
        await sb.c80(["pack", "src/giant.ts::giantCompute", "--budget", "0", "--json"]),
        "pack",
        "2A.5 pack --budget 0 json",
      );
      assert.strictEqual(packUnlimJson.budget?.limitTokens, null, "pack --budget 0 must set budget.limitTokens: null");
      assert.strictEqual(Boolean(packUnlimJson.body?.truncated), false, "pack --budget 0 body must not truncate");
      const packUnlimText = assertTextOk(
        await sb.c80(["pack", "src/giant.ts::giantCompute", "--budget", "0"]),
        "2A.5 pack --budget 0 text",
      );
      assert.match(
        packUnlimText,
        new RegExp(`budget:\\s*${packUnlimJson.budget.usedTokens}\\s+tokens\\s+\\(unlimited\\)`),
        `pack --budget 0 must still print "budget: N tokens (unlimited)":\n${packUnlimText.slice(-400)}`,
      );
    });
  } finally {
    await sb.cleanup();
  }
});

// ===========================================================================
// SECTION 2B — Top-of-File Header Slice in `c80 body <file>:<line>` +
//              Honest Non-`ENOENT` I/O Errors
// ===========================================================================

test("Section 2B.1 [Unit]: extractFileHeaderSlice across Rust, TS/JS, Go, Python, and C# plus slicing, context, and negative boundaries", async (t) => {
  const { importsSlice } = getContract();
  assert.strictEqual(
    typeof importsSlice.extractFileHeaderSlice,
    "function",
    "src/cli/importsSlice.ts must export extractFileHeaderSlice(rawText, languageId, targetLine1, opts?)",
  );
  const { extractFileHeaderSlice } = importsSlice;

  await t.test("Rust: inner docs, multi-line #![cfg_attr], extern crate, use, pub use, external mod; stops before outer doc/attr and inline mod {", () => {
    const rsSrc =
      [
        "//! Crate inner docs line 1.",          // 1
        "//! Crate inner docs line 2.",          // 2
        "// Leading comment",                    // 3
        "#![no_std]",                            // 4
        "#![cfg_attr(",                          // 5
        '    feature = "strict",',               // 6
        "    deny(warnings)",                    // 7
        ")]",                                    // 8
        "extern crate alloc;",                   // 9
        "use alloc::vec::Vec;",                  // 10
        "pub use crate::core::Thing;",           // 11
        "mod foo;",                              // 12
        "#[cfg(unix)]",                          // 13
        "pub mod bar;",                          // 14
        "",                                      // 15 (trailing blank trimmed)
        "/// Outer doc for Item",                // 16 (MUST NOT be in header)
        "#[derive(Debug, Clone)]",               // 17 (MUST NOT be in header)
        "pub struct Item {",                     // 18
        "    pub id: u64,",                      // 19
        "}",                                     // 20
      ].join("\n") + "\n";

    for (const targetLine of [1, 4, 6, 11, 13, 14]) {
      const slice = extractFileHeaderSlice(rsSrc, "rust", targetLine);
      const content = assertHeaderSliceMatchesDisk(slice, rsSrc, 1, 14, `rust line ${targetLine}`);
      assert.ok(!content.includes("/// Outer doc"), "must stop before outer doc");
      assert.ok(!content.includes("#[derive(Debug"), "must stop before Item outer attr");
      assert.ok(!content.includes("pub struct Item"), "must stop before pub struct Item");
    }

    for (const badLine of [0, -1, 15, 16, 17, 18, 19, 25]) {
      assert.strictEqual(
        extractFileHeaderSlice(rsSrc, "rust", badLine),
        undefined,
        `rust line ${badLine} must return undefined`,
      );
    }

    const rsInlineMod =
      [
        "//! Header doc",       // 1
        "use std::fmt;",        // 2
        "",                     // 3
        "#[cfg(test)]",         // 4
        "mod inline_mod {",     // 5
        "    pub fn f() {}",    // 6
        "}",                    // 7
      ].join("\n") + "\n";
    const inlineSlice = extractFileHeaderSlice(rsInlineMod, "rust", 1);
    const inlineContent = assertHeaderSliceMatchesDisk(inlineSlice, rsInlineMod, 1, 2, "rust before inline mod");
    assert.ok(!inlineContent.includes("inline_mod"), "must stop before inline mod {");
    assert.strictEqual(extractFileHeaderSlice(rsInlineMod, "rust", 4), undefined, "attr on inline mod must not be header");
    assert.strictEqual(extractFileHeaderSlice(rsInlineMod, "rust", 5), undefined, "inline mod { must not be header");
  });

  await t.test("TypeScript / JavaScript, Go, Python, and C# leading headers stop strictly before first declaration", () => {
    const cases = [
      {
        name: "TypeScript",
        lang: "typescript",
        src:
          [
            "// File header comment",                      // 1
            '"use strict";',                               // 2
            'import { alpha } from "./alpha";',            // 3
            'export { alpha } from "./alpha";',            // 4
            "",                                            // 5
            "/** Doc for f */",                            // 6
            "export function f(): number { return 1; }",   // 7
          ].join("\n") + "\n",
        headerEnd: 4,
        hitLines: [1, 2, 4],
        missLines: [5, 6, 7],
        forbidden: ["/** Doc for f */", "export function f"],
      },
      {
        name: "JavaScript",
        lang: "javascript",
        src:
          [
            "/* License banner */",                        // 1
            '"use strict";',                               // 2
            'import { x } from "./x.js";',                 // 3
            'export { x } from "./x.js";',                 // 4
            "",                                            // 5
            "/** Doc */",                                  // 6
            "export function run() { return x; }",         // 7
          ].join("\n") + "\n",
        headerEnd: 4,
        hitLines: [1, 2],
        missLines: [5, 6, 7],
        forbidden: ["export function run"],
      },
      {
        name: "Go",
        lang: "go",
        src:
          [
            "// Package header comment",                   // 1
            "//go:build linux",                            // 2
            "",                                            // 3
            "package foo",                                 // 4
            "",                                            // 5
            "import (",                                    // 6
            '\t"fmt"',                                     // 7
            '\t"os"',                                      // 8
            ")",                                           // 9
            "",                                            // 10
            "// Doc for Run",                              // 11
            "func Run() { fmt.Println(os.Args) }",         // 12
          ].join("\n") + "\n",
        headerEnd: 9,
        hitLines: [1, 2, 4, 7],
        missLines: [10, 11, 12],
        forbidden: ["// Doc for Run", "func Run()"],
      },
      {
        name: "Python (triple-double docstring before decorator/class)",
        lang: "python",
        src:
          [
            "#!/usr/bin/env python3",                      // 1
            "# -*- coding: utf-8 -*-",                     // 2
            '"""',                                         // 3
            "Module docstring line 1.",                    // 4
            '"""',                                         // 5
            "import os",                                   // 6
            "from pathlib import Path",                    // 7
            "",                                            // 8
            "@dataclass",                                  // 9
            "class Foo:",                                  // 10
            "    x: int",                                  // 11
          ].join("\n") + "\n",
        headerEnd: 7,
        hitLines: [1, 2, 4, 7],
        missLines: [8, 9, 10],
        forbidden: ["@dataclass", "class Foo:"],
      },
      {
        name: "Python (single-line docstring before def main)",
        lang: "python",
        src:
          [
            '"""Short module doc."""',                     // 1
            "import sys",                                  // 2
            "",                                            // 3
            "def main():",                                 // 4
            "    return sys.argv",                         // 5
          ].join("\n") + "\n",
        headerEnd: 2,
        hitLines: [1, 2],
        missLines: [3, 4],
        forbidden: ["def main():"],
      },
      {
        name: "C#",
        lang: "csharp",
        src:
          [
            "// File header comment",                      // 1
            "#nullable enable",                            // 2
            "using System;",                               // 3
            "using System.Collections.Generic;",           // 4
            "[assembly: System.CLSCompliant(false)]",      // 5
            "namespace Demo;",                             // 6
            "",                                            // 7
            "/// <summary>App docs</summary>",             // 8
            "public class App { }",                        // 9
          ].join("\n") + "\n",
        headerEnd: 6,
        hitLines: [1, 2, 5, 6],
        missLines: [7, 8, 9],
        forbidden: ["/// <summary>", "public class App"],
      },
    ];

    for (const row of cases) {
      for (const hit of row.hitLines) {
        const slice = extractFileHeaderSlice(row.src, row.lang, hit);
        const content = assertHeaderSliceMatchesDisk(slice, row.src, 1, row.headerEnd, `${row.name} line ${hit}`);
        for (const f of row.forbidden) {
          assert.ok(!content.includes(f), `${row.name}: header slice must not contain ${JSON.stringify(f)}`);
        }
      }
      for (const miss of row.missLines) {
        assert.strictEqual(
          extractFileHeaderSlice(row.src, row.lang, miss),
          undefined,
          `${row.name}: line ${miss} must return undefined`,
        );
      }
    }
  });

  await t.test("Empty/whitespace-only, no-header, CRLF, maxLines centered slicing, and context expansion", () => {
    for (const lang of ["rust", "typescript", "go", "python", "csharp"]) {
      assert.strictEqual(extractFileHeaderSlice("", lang, 1), undefined, `${lang} empty string must return undefined`);
      assert.strictEqual(extractFileHeaderSlice("   \n\t\n  \n", lang, 1), undefined, `${lang} whitespace-only must return undefined`);
    }
    assert.strictEqual(
      extractFileHeaderSlice("pub struct Immediate { pub x: i32 }\n", "rust", 1),
      undefined,
      "file with zero header lines must return undefined",
    );

    const longHeaderLines = [
      ...Array.from({ length: 30 }, (_, i) => `//! Header doc line ${String(i + 1).padStart(2, "0")}.`),
      "",
      "pub struct TailStruct {",
      "    pub v: i32,",
      "}",
    ];
    const longSrc = longHeaderLines.join("\n") + "\n";

    const topSlice = extractFileHeaderSlice(longSrc, "rust", 1, { maxLines: 8 });
    assertHeaderSliceMatchesDisk(topSlice, longSrc, 1, 8, "maxLines from line 1");
    assert.strictEqual(topSlice.truncated, true, "maxLines=8 on 30-line header must set truncated: true");

    const centered = extractFileHeaderSlice(longSrc, "rust", 22, { maxLines: 8 });
    assert.ok(centered && typeof centered === "object", "centered slice must be returned");
    assert.strictEqual(centered.endLine - centered.startLine + 1, 8, "centered slice must respect maxLines=8");
    assert.ok(
      centered.startLine <= 22 && 22 <= centered.endLine && centered.startLine > 1,
      `centered slice [${centered.startLine}, ${centered.endLine}] must center around targetLine1=22`,
    );
    assert.strictEqual(centered.truncated, true, "centered slice must set truncated: true");
    assertHeaderSliceMatchesDisk(centered, longSrc, centered.startLine, centered.endLine, "centered slice verbatim");

    const withCtx = extractFileHeaderSlice(longSrc, "rust", 1, { context: 2 });
    assertHeaderSliceMatchesDisk(withCtx, longSrc, 1, 32, "context=2 expansion");

    const crlfSrc = "//! Line 1\r\nuse std::fmt;\r\n\r\npub struct S;\r\n";
    const crlfSlice = extractFileHeaderSlice(crlfSrc, "rust", 1);
    assertHeaderSliceMatchesDisk(crlfSlice, crlfSrc, 1, 2, "CRLF header slice");
  });
});

test("Section 2B.2 [Live E2E TS + Rust]: c80 body <file>:1 returns header slice with kind 'header', preserves import/symbol/empty controls, and --raw prints exact disk lines", async (t) => {
  const headerDemoTs =
    [
      "// Top-of-file module header comment",          // 1
      '"use strict";',                                 // 2
      'import { helperVal } from "./helper";',         // 3
      "",                                              // 4
      "/** Outer doc for runHeaderDemo */",            // 5
      "export function runHeaderDemo(): number {",     // 6
      "  return helperVal + 1;",                       // 7
      "}",                                             // 8
    ].join("\n") + "\n";

  const sbTs = createSandbox(
    "sec2b-ts",
    {
      "tsconfig.json": minimalTsConfig(),
      "src/helper.ts": "export const helperVal = 41;\n",
      "src/header_demo.ts": headerDemoTs,
      "src/empty.ts": "",
      "src/blank.ts": "   \n\t\n  \n",
    },
    { linkTs: true },
  );

  try {
    await t.test("TypeScript: c80 body <file>:1 returns header with kind 'header', imports undefined, and exact --raw output", async () => {
      const hdr = assertJsonOk(
        await sbTs.c80(["body", "src/header_demo.ts:1", "--json"]),
        "body",
        "2B.2 TS :1 json",
      );
      assert.strictEqual(hdr.kind, "header");
      assert.strictEqual(hdr.symbol, "<header>");
      assert.strictEqual(hdr.startLine, 1);
      assert.strictEqual(hdr.endLine, 3);
      assert.strictEqual(hdr.imports, undefined, "header body must not attach duplicate imports");
      const expectedHeaderBody = normalizedLines(headerDemoTs).slice(0, 3).join("\n");
      assert.strictEqual(hdr.body, expectedHeaderBody, "header body must match disk lines 1..3 verbatim");
      assert.ok(!hdr.body.includes("runHeaderDemo"), "header body must stop strictly before export function");

      const hdrWithImp = assertJsonOk(
        await sbTs.c80(["body", "src/header_demo.ts:1", "--with-imports", "--json"]),
        "body",
        "2B.2 TS :1 --with-imports json",
      );
      assert.strictEqual(hdrWithImp.kind, "header");
      assert.strictEqual(hdrWithImp.imports, undefined, "--with-imports on header must keep imports === undefined");

      const hdrText = assertTextOk(await sbTs.c80(["body", "src/header_demo.ts:1"]), "2B.2 TS :1 text");
      assert.ok(hdrText.includes("<header>"), `text header must include <header>:\n${hdrText}`);
      assert.ok(hdrText.includes("1 | // Top-of-file module header comment"), `text must include numbered line 1:\n${hdrText}`);

      const hdrRaw = assertTextOk(await sbTs.c80(["body", "src/header_demo.ts:1", "--raw"]), "2B.2 TS :1 --raw");
      assert.ok(
        hdrRaw.includes(expectedHeaderBody),
        `--raw must print exact unnumbered disk lines.\nExpected substring:\n${expectedHeaderBody}\nActual:\n${hdrRaw}`,
      );
      assert.ok(!hdrRaw.includes("1 | // Top-of-file"), "--raw must not include line-number prefixes");
    });

    await t.test("TypeScript Control: import line stays kind 'import', symbol line resolves function, empty/blank :1 refuses not-found", async () => {
      const impLineRes = assertJsonOk(
        await sbTs.c80(["body", "src/header_demo.ts:3", "--json"]),
        "body",
        "2B.2 TS import-line control",
      );
      assert.strictEqual(impLineRes.kind, "import", "import line must still resolve as kind: 'import'");

      const symLineRes = assertJsonOk(
        await sbTs.c80(["body", "src/header_demo.ts:6", "--json"]),
        "body",
        "2B.2 TS symbol-line control",
      );
      assert.strictEqual(symLineRes.kind, "function");
      assert.strictEqual(symLineRes.symbol, "runHeaderDemo");

      assertJsonError(
        await sbTs.c80(["body", "src/empty.ts:1", "--json"]),
        "not-found",
        "2B.2 TS empty file :1 control",
      );
      assertJsonError(
        await sbTs.c80(["body", "src/blank.ts:1", "--json"]),
        "not-found",
        "2B.2 TS blank file :1 control",
      );
    });
  } finally {
    await sbTs.cleanup();
  }

  if (!HAS_RUST) {
    await t.test("Rust header E2E", (t2) => t2.skip("rust-analyzer or cargo not installed"));
    return;
  }

  const libRs =
    [
      "//! Crate root documentation header.",                             // 1
      "//! Documents crate-level invariants.",                            // 2
      "#![allow(dead_code)]",                                             // 3
      "",                                                                 // 4
      "use std::fmt;",                                                    // 5
      "mod a;",                                                           // 6
      "pub use a::Thing;",                                                // 7
      "",                                                                 // 8
      "/// Outer doc for S",                                              // 9
      "pub struct S {",                                                   // 10
      "    pub count: usize,",                                            // 11
      "}",                                                                // 12
      "",                                                                 // 13
      "impl fmt::Display for S {",                                        // 14
      "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",   // 15
      '        write!(f, "{}", self.count)',                              // 16
      "    }",                                                            // 17
      "}",                                                                // 18
    ].join("\n") + "\n";

  const sbRs = createSandbox(
    "sec2b-rs",
    {
      "Cargo.toml": minimalCargoToml("hdr_demo"),
      "src/a.rs": "pub struct Thing {\n    pub x: i32,\n}\n",
      "src/lib.rs": libRs,
    },
    { rustLock: true },
  );

  try {
    await t.test("Rust: c80 body src/lib.rs:1 returns crate-root header with kind 'header', imports undefined, and exact --raw", async () => {
      const hdr = assertJsonOk(
        await sbRs.c80(["body", "src/lib.rs:1", "--json"]),
        "body",
        "2B.2 Rust :1 json",
      );
      assert.strictEqual(hdr.kind, "header");
      assert.strictEqual(hdr.symbol, "<header>");
      assert.strictEqual(hdr.startLine, 1);
      assert.strictEqual(hdr.endLine, 7);
      assert.strictEqual(hdr.imports, undefined);
      const expectedHeaderBody = normalizedLines(libRs).slice(0, 7).join("\n");
      assert.strictEqual(hdr.body, expectedHeaderBody, "Rust header body must match lines 1..7 verbatim");
      assert.ok(!hdr.body.includes("pub struct S"), "Rust header body must stop before pub struct S");
      assert.ok(!hdr.body.includes("/// Outer doc for S"), "Rust header body must stop before outer doc");

      const hdrWithImp = assertJsonOk(
        await sbRs.c80(["body", "src/lib.rs:1", "--with-imports", "--json"]),
        "body",
        "2B.2 Rust :1 --with-imports json",
      );
      assert.strictEqual(hdrWithImp.kind, "header");
      assert.strictEqual(hdrWithImp.imports, undefined);

      const hdrRaw = assertTextOk(await sbRs.c80(["body", "src/lib.rs:1", "--raw"]), "2B.2 Rust :1 --raw");
      assert.ok(hdrRaw.includes(expectedHeaderBody), "Rust --raw must emit exact unnumbered header lines");
      assert.ok(!hdrRaw.includes("1 | //!"), "Rust --raw must omit line-number prefixes");
    });

    await t.test("Rust Control: use line stays kind 'import' and struct line resolves struct S", async () => {
      const impLineRes = assertJsonOk(
        await sbRs.c80(["body", "src/lib.rs:5", "--json"]),
        "body",
        "2B.2 Rust use-line control",
      );
      assert.strictEqual(impLineRes.kind, "import", "Rust `use` line must stay kind: 'import'");

      const symRes = assertJsonOk(
        await sbRs.c80(["body", "src/lib.rs:10", "--json"]),
        "body",
        "2B.2 Rust struct-line control",
      );
      assert.strictEqual(symRes.kind, "struct");
      assert.strictEqual(symRes.symbol, "S");
    });
  } finally {
    await sbRs.cleanup();
  }
});

test("Section 2B.3: honest non-ENOENT I/O errors (chmod 0o000 EACCES must NOT be disguised as 'not-found: file not found:')", async (t) => {
  if (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0)) {
    t.skip("POSIX chmod 0o000 permission test requires non-root POSIX user");
    return;
  }

  const { bodyCore } = getContract();
  const sb = createSandbox(
    "sec2b-eacces",
    {
      "tsconfig.json": minimalTsConfig(),
      "src/readable.ts": "export function okFn(): number { return 1; }\n",
      "src/secret.ts": "export function secretFn(): number { return 42; }\n",
    },
    { linkTs: true },
  );

  const secretAbs = path.join(sb.ws, "src/secret.ts");
  fs.chmodSync(secretAbs, 0o000);
  try {
    await t.test("EACCES surfaces real read error in bodyWithExtractor and live c80 body CLI", async () => {
      const emptyEx = {
        async documentSymbols() {
          return [];
        },
      };
      let caughtErr = null;
      let returned = null;
      try {
        returned = await bodyCore.bodyWithExtractor(emptyEx, {
          file: secretAbs,
          languageId: "typescript",
          target: { kind: "line", line: 1 },
          noDoc: false,
          maxLines: 0,
        });
      } catch (err) {
        caughtErr = err;
      }

      if (caughtErr) {
        assert.match(
          String(caughtErr.message || caughtErr),
          /EACCES|read failed|permission denied/i,
          `bodyWithExtractor threw unexpected error for chmod 0o000: ${caughtErr}`,
        );
      } else {
        assert.notStrictEqual(
          returned?.status,
          "not-found",
          `bodyWithExtractor MUST NOT disguise EACCES as status "not-found": ${JSON.stringify(returned)}`,
        );
        assert.doesNotMatch(
          String(returned?.message ?? ""),
          /file not found/i,
          `bodyWithExtractor MUST NOT report "file not found" for EACCES: ${JSON.stringify(returned)}`,
        );
      }

      const cliRes = await sb.c80(["body", "src/secret.ts:1", "--json"]);
      assert.notStrictEqual(cliRes.status, 0, "unreadable file must fail non-zero");
      assert.strictEqual(cliRes.parseError, undefined, `expected valid JSON error envelope: ${cliRes.stdout}`);
      assert.strictEqual(cliRes.json?.ok, false);
      assert.notStrictEqual(
        cliRes.json?.error?.code,
        "not-found",
        `c80 body MUST NOT report error.code === "not-found" on EACCES: ${JSON.stringify(cliRes.json?.error)}`,
      );
      assert.doesNotMatch(
        String(cliRes.json?.error?.message ?? ""),
        /file not found:/i,
        `c80 body MUST NOT report "file not found:" on EACCES: ${JSON.stringify(cliRes.json?.error)}`,
      );
      assert.match(
        String(cliRes.json?.error?.message ?? ""),
        /read failed|EACCES|permission denied/i,
        `c80 body must surface real EACCES read error: ${JSON.stringify(cliRes.json?.error)}`,
      );
    });

    await t.test("Control: genuine ENOENT still returns not-found with 'file not found'", async () => {
      const enoentErr = assertJsonError(
        await sb.c80(["body", "src/nonexistent_file.ts:1", "--json"]),
        "not-found",
        "2B.3 ENOENT control",
      );
      assert.match(enoentErr.message, /file not found/i, `ENOENT control must report file not found: ${enoentErr.message}`);
    });
  } finally {
    try {
      fs.chmodSync(secretAbs, 0o644);
    } catch {
      // ignore
    }
    await sb.cleanup();
  }
});

// ===========================================================================
// SECTION 2C — Rust `c80 find` Completeness (`#` All-Symbols Query +
//              `macro_rules!` Kind Mapping)
// ===========================================================================

test("Section 2C.1 [Unit]: mapOutlineSymbolKind classifies Rust macro_rules! and pub macro as 'macro' ahead of Function(12), preserving fn/method controls", async (t) => {
  const { addressing } = getContract();
  assert.strictEqual(typeof addressing.mapOutlineSymbolKind, "function");

  await t.test("macro_rules! and pub macro map to 'macro' even with lspKind=12/6", () => {
    const rows = [
      {
        name: "macro_rules! with lspKind=12 (Function)",
        lspKind: 12,
        rawName: "wake",
        bareName: "wake",
        lines: ["macro_rules! wake {", "    ($e:expr) => { $e };", "}"],
        defLine0: 0,
        want: "macro",
      },
      {
        name: "#[macro_export] macro_rules! with lspKind=12",
        lspKind: 12,
        rawName: "wake",
        bareName: "wake",
        lines: ["#[macro_export]", "macro_rules! wake {", "    ($e:expr) => { $e };", "}"],
        defLine0: 1,
        want: "macro",
      },
      {
        name: "pub macro (macros 2.0) with lspKind=12",
        lspKind: 12,
        rawName: "foo",
        bareName: "foo",
        lines: ["pub macro foo($x:expr) { $x }"],
        defLine0: 0,
        want: "macro",
      },
      {
        name: "pub(crate) macro with lspKind=12",
        lspKind: 12,
        rawName: "bar",
        bareName: "bar",
        lines: ["pub(crate) macro bar($x:expr) { $x }"],
        defLine0: 0,
        want: "macro",
      },
      {
        name: "macro_rules! with lspKind=6 (Method)",
        lspKind: 6,
        rawName: "inner_wake",
        bareName: "inner_wake",
        lines: ["macro_rules! inner_wake { () => {}; }"],
        defLine0: 0,
        want: "macro",
      },
    ];

    for (const row of rows) {
      const got = addressing.mapOutlineSymbolKind({
        lspKind: row.lspKind,
        kindScheme: "lsp",
        rawName: row.rawName,
        bareName: row.bareName,
        lines: row.lines,
        defLine0: row.defLine0,
        rangeStartLine0: 0,
        rangeEndLine0: row.lines.length - 1,
        languageId: "rust",
      });
      assert.strictEqual(got, row.want, `row [${row.name}]: expected "${row.want}", got "${got}"`);
    }
  });

  await t.test("Control: normal Rust fn, impl method, and fn macro_helper stay 'function'/'method'", () => {
    const controls = [
      {
        name: "pub fn wake() with lspKind=12 stays function",
        lspKind: 12,
        rawName: "wake",
        bareName: "wake",
        lines: ["pub fn wake() {}"],
        want: "function",
      },
      {
        name: "impl method pub fn wake(&self) with lspKind=12 stays method",
        lspKind: 12,
        rawName: "wake",
        bareName: "wake",
        lines: ["    pub fn wake(&self) {}"],
        parentKind: "impl",
        want: "method",
      },
      {
        name: "fn macro_helper() stays function",
        lspKind: 12,
        rawName: "macro_helper",
        bareName: "macro_helper",
        lines: ["pub fn macro_helper() {}"],
        want: "function",
      },
    ];

    for (const row of controls) {
      const got = addressing.mapOutlineSymbolKind({
        lspKind: row.lspKind,
        kindScheme: "lsp",
        rawName: row.rawName,
        bareName: row.bareName,
        lines: row.lines,
        defLine0: 0,
        rangeStartLine0: 0,
        rangeEndLine0: 0,
        languageId: "rust",
        parentKind: row.parentKind,
      });
      assert.strictEqual(got, row.want, `control [${row.name}]: expected "${row.want}", got "${got}"`);
    }
  });
});

test("Section 2C.2 [Live Rust E2E]: c80 find resolves Lead::sent, sent, wake (--kind macro), write_cursor, bare c80 body Lead::sent, and outline --kind macro", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo not installed");
    return;
  }

  const libRs = [
    "pub mod ops;",
    "",
    "pub struct SegmentWriter {",
    "    pub bytes_written: u64,",
    "}",
    "",
    "pub struct Lead {",
    "    pub term: u64,",
    "}",
    "",
    "impl Lead {",
    "    pub fn first_fn(&self) -> u64 {",
    "        self.term",
    "    }",
    "}",
    "",
    "pub struct HeaderV6 {",
    "    pub write_cursor: u64,",
    "}",
    "",
    "#[macro_export]",
    "macro_rules! wake {",
    "    ($e:expr) => {",
    "        $e",
    "    };",
    "}",
    "",
  ].join("\n");

  // Second `impl Lead` and `impl SegmentWriter` live in a sibling module `src/ops.rs`,
  // matching real multi-file Rust crates where `only_types` hides methods outside the struct's file!
  const opsRs = [
    "use crate::{Lead, SegmentWriter};",
    "",
    "impl Lead {",
    "    pub fn sent(&self) -> bool {",
    "        self.term > 0",
    "    }",
    "}",
    "",
    "impl SegmentWriter {",
    "    pub fn write_cursor(&self) -> u64 {",
    "        self.bytes_written",
    "    }",
    "}",
    "",
  ].join("\n");

  const lnSent = lineOf(opsRs, "pub fn sent(&self) -> bool");
  const lnWriteCursorMethod = lineOf(opsRs, "pub fn write_cursor(&self) -> u64");
  const lnWake = lineOf(libRs, "macro_rules! wake");

  const sb = createSandbox(
    "sec2c-rs",
    {
      "Cargo.toml": minimalCargoToml("find_complete_demo"),
      "src/lib.rs": libRs,
      "src/ops.rs": opsRs,
    },
    { rustLock: true },
  );

  try {
    await t.test("c80 find Lead::sent --lang rs finds Lead::sent (not shadowed by SegmentWriter)", async () => {
      const qualSent = assertJsonOk(
        await sb.c80(["find", "Lead::sent", "--lang", "rs", "--json"]),
        "find",
        "2C.2 find Lead::sent",
      );
      const qualSentHit = (qualSent.matches || []).find(
        (m) => m.line === lnSent && (m.qualifiedName === "Lead::sent" || m.symbol === "sent"),
      );
      assert.ok(
        qualSentHit,
        `find Lead::sent must return Lead::sent at src/ops.rs:${lnSent}; got ${JSON.stringify(qualSent.matches)}`,
      );
      assert.strictEqual(qualSentHit.kind, "method");
    });

    await t.test("c80 find sent --lang rs includes Lead::sent (not only fuzzy type match SegmentWriter)", async () => {
      const bareSent = assertJsonOk(
        await sb.c80(["find", "sent", "--lang", "rs", "--json"]),
        "find",
        "2C.2 find sent",
      );
      const bareSentHit = (bareSent.matches || []).find(
        (m) => m.line === lnSent && (m.qualifiedName === "Lead::sent" || m.symbol === "sent"),
      );
      assert.ok(
        bareSentHit,
        `find sent must include Lead::sent at src/ops.rs:${lnSent}; got ${JSON.stringify(bareSent.matches)}`,
      );
    });

    await t.test("c80 find wake --kind macro --lang rs finds declarative macro wake with kind 'macro'", async () => {
      const findWake = assertJsonOk(
        await sb.c80(["find", "wake", "--kind", "macro", "--lang", "rs", "--json"]),
        "find",
        "2C.2 find wake --kind macro",
      );
      const wakeHit = (findWake.matches || []).find((m) => m.symbol === "wake" && m.kind === "macro");
      assert.ok(
        wakeHit,
        `find wake --kind macro must return wake with kind="macro"; got ${JSON.stringify(findWake.matches)}`,
      );
      assert.strictEqual(wakeHit.line, lnWake);
    });

    await t.test("c80 find write_cursor --lang rs includes SegmentWriter::write_cursor (kind: 'method')", async () => {
      const findCursor = assertJsonOk(
        await sb.c80(["find", "write_cursor", "--lang", "rs", "--json"]),
        "find",
        "2C.2 find write_cursor",
      );
      const cursorMethodHit = (findCursor.matches || []).find(
        (m) =>
          m.kind === "method" &&
          m.line === lnWriteCursorMethod &&
          (m.qualifiedName === "SegmentWriter::write_cursor" || m.symbol === "write_cursor"),
      );
      assert.ok(
        cursorMethodHit,
        `find write_cursor must include SegmentWriter::write_cursor (kind: "method") at line ${lnWriteCursorMethod}; got ${JSON.stringify(findCursor.matches)}`,
      );
    });

    await t.test("bare c80 body Lead::sent --lang rs resolves Lead::sent cleanly", async () => {
      const bareBody = assertJsonOk(
        await sb.c80(["body", "Lead::sent", "--lang", "rs", "--json"]),
        "body",
        "2C.2 bare body Lead::sent",
      );
      assert.ok(
        bareBody.body.includes("pub fn sent(&self) -> bool") && bareBody.body.includes("self.term > 0"),
        `bare body Lead::sent must return Lead::sent implementation:\n${bareBody.body}`,
      );
      assert.ok(
        bareBody.startLine <= lnSent && lnSent <= bareBody.endLine,
        `bare body Lead::sent span [${bareBody.startLine}, ${bareBody.endLine}] must include line ${lnSent}`,
      );
    });

    await t.test("c80 outline src/lib.rs --kind macro includes wake with kind 'macro'", async () => {
      const outlineMacro = assertJsonOk(
        await sb.c80(["outline", "src/lib.rs", "--kind", "macro", "--json"]),
        "outline",
        "2C.2 outline --kind macro",
      );
      const flatMacro = flattenOutlineSymbols(outlineMacro.symbols);
      const outlineWake = flatMacro.find((s) => s.name === "wake" && s.kind === "macro");
      assert.ok(
        outlineWake,
        `outline src/lib.rs --kind macro must include wake with kind="macro"; got ${JSON.stringify(outlineMacro.symbols)}`,
      );
    });

    await t.test("Control: c80 shape SegmentWriter --lang rs still resolves cleanly", async () => {
      const shapeCtrl = assertJsonOk(
        await sb.c80(["shape", "SegmentWriter", "--lang", "rs", "--json"]),
        "shape",
        "2C.2 shape SegmentWriter control",
      );
      assert.strictEqual(shapeCtrl.typeName, "SegmentWriter");
      assert.ok(shapeCtrl.block.includes("bytes_written"));
    });
  } finally {
    await sb.cleanup();
  }
});

// ===========================================================================
// SECTION 2D — CLI Ergonomic Parity (`verify <file...>`,
//              `shape <file>::<Type>` & `--file <dir>`,
//              Inactive-`#[cfg]` Empty Rust `outline` Hint)
// ===========================================================================

test("Section 2D.1 [Live TS]: multi-file c80 verify <file...> supports clean batch (0), mixed diagnostics + --remediate (1), fail-closed missing (2), and preserves single-file envelope", async (t) => {
  // Start with a strictly clean TypeScript workspace for single-file clean control,
  // clean 2-file batch, and clean+missing batch; write `src/broken.ts` only when testing errors!
  const sb = createSandbox(
    "sec2d-verify",
    {
      "tsconfig.json": minimalTsConfig(),
      "src/service.ts": [
        "export class BillingService {",
        "  public computeTotal(units: number): number {",
        "    return units * 10;",
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/a.ts": [
        'import { BillingService } from "./service";',
        "export function runA(svc: BillingService): number {",
        "  return svc.computeTotal(2);",
        "}",
        "",
      ].join("\n"),
      "src/b.ts": [
        'import { BillingService } from "./service";',
        "export function runB(svc: BillingService): number {",
        "  return svc.computeTotal(5);",
        "}",
        "",
      ].join("\n"),
    },
    { linkTs: true },
  );

  try {
    await t.test("Control: single-file clean verify keeps exact VerifyResult envelope (NO batch: true)", async () => {
      const cleanSingle = assertJsonOk(
        await sb.c80(["verify", "src/a.ts", "--json"]),
        "verify",
        "2D.1 single clean control",
      );
      assert.strictEqual(cleanSingle.verdict, "clean");
      assert.strictEqual(cleanSingle.batch, undefined, "single-file verify must NOT emit batch: true");
      assert.strictEqual(cleanSingle.results, undefined, "single-file verify must NOT emit results[]");
    });

    await t.test("Clean 2-file batch verify (JSON + text separated by '---') -> exit 0", async () => {
      const cleanJson = assertJsonOk(
        await sb.c80(["verify", "src/a.ts", "src/b.ts", "--json"]),
        "verify",
        "2D.1 clean 2-file json",
      );
      assert.strictEqual(cleanJson.batch, true, "2-file verify must emit batch: true");
      assert.ok(
        Array.isArray(cleanJson.results) && cleanJson.results.length === 2,
        `expected 2 batch items: ${JSON.stringify(cleanJson)}`,
      );
      for (const [idx, rel] of [
        [0, "src/a.ts"],
        [1, "src/b.ts"],
      ]) {
        const item = cleanJson.results[idx];
        assert.ok(isBatchVerifyItemOk(item), `item[${idx}] (${rel}) must be ok: ${JSON.stringify(item)}`);
        assert.strictEqual(item.result?.verdict, "clean", `item[${idx}] (${rel}) must be clean: ${JSON.stringify(item)}`);
        assert.strictEqual(
          canon(item.result?.file ?? item.file),
          canon(path.join(sb.ws, rel)),
          `item[${idx}] file must match ${rel}`,
        );
      }

      const cleanText = assertTextOk(
        await sb.c80(["verify", "src/a.ts", "src/b.ts"]),
        "2D.1 clean 2-file text",
      );
      const sections = cleanText.trim().split(/\n---\n/);
      assert.strictEqual(
        sections.length,
        2,
        `2-file text output must have 2 sections separated by "\\n---\\n":\n${cleanText}`,
      );
      assert.match(sections[0], /clean/i);
      assert.match(sections[1], /clean/i);
    });

    await t.test("1 clean + 1 missing file -> fail-closed exit 2, missing item reports not-found / status error", async () => {
      const missingRes = await sb.c80(["verify", "src/a.ts", "src/missing.ts", "--json"]);
      assert.strictEqual(
        missingRes.status,
        2,
        `1 clean + 1 missing must fail-closed exit 2; got ${missingRes.status}\n${missingRes.stdout}\n${missingRes.stderr}`,
      );
      assert.strictEqual(missingRes.parseError, undefined);
      const batch = extractBatchVerifyPayload(missingRes.json, "2D.1 clean+missing json");
      assert.strictEqual(batch.results.length, 2);
      assert.ok(isBatchVerifyItemOk(batch.results[0]), `existing clean item should verify cleanly: ${JSON.stringify(batch.results[0])}`);
      assert.strictEqual(batch.results[0].result?.verdict, "clean");
      assert.ok(
        isBatchVerifyItemError(batch.results[1]),
        `missing item must report status: "error" (or ok: false): ${JSON.stringify(batch.results[1])}`,
      );
      assert.strictEqual(
        batch.results[1].error?.code,
        "not-found",
        `missing item error.code must be "not-found": ${JSON.stringify(batch.results[1])}`,
      );

      const missingTextRes = await sb.c80(["verify", "src/a.ts", "src/missing.ts"]);
      assert.strictEqual(missingTextRes.status, 2, "clean + missing text must fail-closed exit 2");
    });

    // Introduce `src/broken.ts` for mixed clean + broken tests and single-file broken control.
    writeFiles(sb.ws, {
      "src/broken.ts": [
        'import { BillingService } from "./service";',
        "export function runBroken(svc: BillingService): number {",
        "  return svc.computeTotl(3);",
        "}",
        "",
      ].join("\n"),
    });

    await t.test("Control: single-file broken verify --remediate keeps exact VerifyResult envelope (NO batch: true)", async () => {
      const brokenSingleRes = await sb.c80(["verify", "src/broken.ts", "--remediate", "--json"]);
      assert.strictEqual(
        brokenSingleRes.status,
        1,
        `single broken verify must exit 1:\n${brokenSingleRes.stdout}\n${brokenSingleRes.stderr}`,
      );
      assert.strictEqual(brokenSingleRes.parseError, undefined);
      assert.strictEqual(brokenSingleRes.json?.ok, true);
      assert.strictEqual(brokenSingleRes.json?.result?.verdict, "errors");
      assert.strictEqual(brokenSingleRes.json?.result?.batch, undefined);
      assert.ok(
        Array.isArray(brokenSingleRes.json?.result?.remediation) &&
          brokenSingleRes.json.result.remediation.length >= 1,
        `rig sanity: single broken --remediate must attach remediation; got ${JSON.stringify(brokenSingleRes.json?.result)}`,
      );
    });

    await t.test("1 clean + 1 compile-error file -> exit 1, clean shows clean, broken shows errors + --remediate, and broken + missing -> exit 2", async () => {
      const mixedRes = await sb.c80(["verify", "src/a.ts", "src/broken.ts", "--json"]);
      assert.strictEqual(
        mixedRes.status,
        1,
        `1 clean + 1 broken must exit 1; got ${mixedRes.status}\n${mixedRes.stdout}\n${mixedRes.stderr}`,
      );
      assert.strictEqual(mixedRes.parseError, undefined);
      assert.strictEqual(mixedRes.json?.command, "verify");
      const batch = extractBatchVerifyPayload(mixedRes.json, "2D.1 mixed json");
      assert.strictEqual(batch.results.length, 2);
      assert.ok(isBatchVerifyItemOk(batch.results[0]), `clean item must be ok: ${JSON.stringify(batch.results[0])}`);
      assert.strictEqual(batch.results[0].result?.verdict, "clean");
      assert.strictEqual(batch.results[0].result?.diagnostics?.length ?? 0, 0);

      assert.ok(isBatchVerifyItemOk(batch.results[1]), `broken item must be ok: ${JSON.stringify(batch.results[1])}`);
      assert.strictEqual(batch.results[1].result?.verdict, "errors");
      assert.ok(
        Array.isArray(batch.results[1].result?.diagnostics) && batch.results[1].result.diagnostics.length >= 1,
        `broken item must carry compiler diagnostics: ${JSON.stringify(batch.results[1])}`,
      );

      const mixedTextRes = await sb.c80(["verify", "src/a.ts", "src/broken.ts"]);
      assert.strictEqual(mixedTextRes.status, 1);
      assert.ok(
        mixedTextRes.stdout.includes("\n---\n"),
        `mixed verify text must separate files with "---":\n${mixedTextRes.stdout}`,
      );

      const remRes = await sb.c80(["verify", "src/a.ts", "src/broken.ts", "--remediate", "--json"]);
      assert.strictEqual(
        remRes.status,
        1,
        `mixed --remediate must exit 1; got ${remRes.status}\n${remRes.stdout}\n${remRes.stderr}`,
      );
      assert.strictEqual(remRes.parseError, undefined);
      const remBatch = extractBatchVerifyPayload(remRes.json, "2D.1 mixed --remediate json");
      assert.strictEqual(remBatch.results.length, 2);
      assert.strictEqual(remBatch.results[0].result?.verdict, "clean");
      assert.strictEqual(remBatch.results[1].result?.verdict, "errors");
      assert.ok(
        Array.isArray(remBatch.results[1].result?.remediation) && remBatch.results[1].result.remediation.length >= 1,
        `broken batch item under --remediate must include non-empty remediation[]: ${JSON.stringify(remBatch.results[1])}`,
      );
      assert.ok(
        remBatch.results[1].result.remediation.some(
          (r) => typeof r.payload === "string" && r.payload.includes("computeTotal"),
        ),
        `broken batch remediation payload must include computeTotal: ${JSON.stringify(remBatch.results[1].result.remediation)}`,
      );

      // Refusal (exit 2) strictly dominates diagnostics (exit 1)
      const brokenMissingRes = await sb.c80(["verify", "src/broken.ts", "src/missing.ts", "--json"]);
      assert.strictEqual(
        brokenMissingRes.status,
        2,
        `broken + missing must fail-closed exit 2 (not 1); got ${brokenMissingRes.status}\n${brokenMissingRes.stdout}`,
      );
    });
  } finally {
    await sb.cleanup();
  }
});

test("Section 2D.2 [Live TS + Rust]: c80 shape <file>::<Type> (single, batch, conflict refusal) and directory --file <dir> narrowing", async (t) => {
  const sbTs = createSandbox(
    "sec2d-shape-ts",
    {
      "tsconfig.json": minimalTsConfig(),
      "src/a.ts": "export interface DupType {\n  alphaField: string;\n}\n",
      "src/b.ts": "export interface DupType {\n  betaField: number;\n}\n",
      "src/subA/t.ts": "export interface ScopedType {\n  inSubA: boolean;\n}\n",
      "src/subB/t.ts": "export interface ScopedType {\n  inSubB: number;\n}\n",
      "src/subDup/x.ts": "export interface DoubleType {\n  fromX: number;\n}\n",
      "src/subDup/y.ts": "export interface DoubleType {\n  fromY: string;\n}\n",
      "src/subEmpty/other.ts": "export interface UnrelatedType {\n  z: number;\n}\n",
    },
    { linkTs: true },
  );

  try {
    await t.test("TypeScript Control: bare DupType collides with ambiguous-symbol", async () => {
      assertJsonError(
        await sbTs.c80(["shape", "DupType", "--lang", "ts", "--json"]),
        "ambiguous-symbol",
        "2D.2 TS bare DupType ambiguity control",
      );
    });

    await t.test("TypeScript: single & batch <file>::<Type>, conflicting --file usage error, and directory --file narrowing", async () => {
      const singleA = assertJsonOk(
        await sbTs.c80(["shape", "src/a.ts::DupType", "--json"]),
        "shape",
        "2D.2 TS single src/a.ts::DupType",
      );
      assert.strictEqual(canon(singleA.definedIn), canon(path.join(sbTs.ws, "src/a.ts")));
      assert.ok(singleA.block.includes("alphaField"), `expected alphaField:\n${singleA.block}`);
      assert.ok(!singleA.block.includes("betaField"), `must not leak betaField:\n${singleA.block}`);

      const batchAB = assertJsonOk(
        await sbTs.c80(["shape", "src/a.ts::DupType", "src/b.ts::DupType", "--json"]),
        "shape",
        "2D.2 TS batch src/a.ts::DupType src/b.ts::DupType",
      );
      assert.strictEqual(batchAB.batch, true);
      assert.strictEqual(batchAB.results.length, 2);
      assert.strictEqual(batchAB.results[0].ok, true);
      assert.strictEqual(canon(batchAB.results[0].result.definedIn), canon(path.join(sbTs.ws, "src/a.ts")));
      assert.ok(batchAB.results[0].result.block.includes("alphaField"));
      assert.strictEqual(batchAB.results[1].ok, true);
      assert.strictEqual(canon(batchAB.results[1].result.definedIn), canon(path.join(sbTs.ws, "src/b.ts")));
      assert.ok(batchAB.results[1].result.block.includes("betaField"));

      assertJsonError(
        await sbTs.c80(["shape", "src/a.ts::DupType", "--file", "src/b.ts", "--json"]),
        "usage",
        "2D.2 TS conflicting --file with inline <file>::<Type>",
      );

      const dirWithLang = assertJsonOk(
        await sbTs.c80(["shape", "ScopedType", "--lang", "ts", "--file", "src/subA", "--json"]),
        "shape",
        "2D.2 TS --file src/subA --lang ts",
      );
      assert.strictEqual(canon(dirWithLang.definedIn), canon(path.join(sbTs.ws, "src/subA/t.ts")));
      assert.ok(dirWithLang.block.includes("inSubA"), `expected inSubA:\n${dirWithLang.block}`);
      assert.ok(!dirWithLang.block.includes("inSubB"), `must not leak inSubB:\n${dirWithLang.block}`);

      const dirInferLang = assertJsonOk(
        await sbTs.c80(["shape", "ScopedType", "--file", "src/subA", "--json"]),
        "shape",
        "2D.2 TS --file src/subA (infer lang)",
      );
      assert.strictEqual(canon(dirInferLang.definedIn), canon(path.join(sbTs.ws, "src/subA/t.ts")));
      assert.ok(dirInferLang.block.includes("inSubA"));

      assertJsonError(
        await sbTs.c80(["shape", "DoubleType", "--lang", "ts", "--file", "src/subDup", "--json"]),
        "ambiguous-symbol",
        "2D.2 TS --file src/subDup ambiguous",
      );

      assertJsonError(
        await sbTs.c80(["shape", "ScopedType", "--lang", "ts", "--file", "src/subEmpty", "--json"]),
        "not-found",
        "2D.2 TS --file src/subEmpty not-found",
      );
    });
  } finally {
    await sbTs.cleanup();
  }

  await t.test("Rust: <file>::<Type>, batch <file>::<Type>, conflicting --file, and directory --file narrowing", async (t2) => {
    if (!HAS_RUST) {
      t2.skip("rust-analyzer or cargo not installed");
      return;
    }

    const sbRs = createSandbox(
      "sec2d-shape-rs",
      {
        "Cargo.toml": minimalCargoToml("shape_parity_rs"),
        "src/lib.rs": "pub mod a;\npub mod b;\npub mod sub_a;\npub mod sub_b;\n",
        "src/a.rs": "pub struct DupType {\n    pub alpha_field: u32,\n}\n",
        "src/b.rs": "pub struct DupType {\n    pub beta_field: String,\n}\n",
        "src/sub_a/mod.rs": "pub struct ScopedType {\n    pub sub_a_flag: bool,\n}\n",
        "src/sub_b/mod.rs": "pub struct ScopedType {\n    pub sub_b_count: u64,\n}\n",
      },
      { rustLock: true },
    );

    try {
      const singleRs = assertJsonOk(
        await sbRs.c80(["shape", "src/a.rs::DupType", "--json"]),
        "shape",
        "2D.2 Rust src/a.rs::DupType",
      );
      assert.strictEqual(canon(singleRs.definedIn), canon(path.join(sbRs.ws, "src/a.rs")));
      assert.ok(singleRs.block.includes("alpha_field"), `expected alpha_field:\n${singleRs.block}`);
      assert.ok(!singleRs.block.includes("beta_field"));

      const batchRs = assertJsonOk(
        await sbRs.c80(["shape", "src/a.rs::DupType", "src/b.rs::DupType", "--json"]),
        "shape",
        "2D.2 Rust batch src/a.rs::DupType src/b.rs::DupType",
      );
      assert.strictEqual(batchRs.batch, true);
      assert.strictEqual(batchRs.results.length, 2);
      assert.strictEqual(canon(batchRs.results[0].result.definedIn), canon(path.join(sbRs.ws, "src/a.rs")));
      assert.strictEqual(canon(batchRs.results[1].result.definedIn), canon(path.join(sbRs.ws, "src/b.rs")));

      assertJsonError(
        await sbRs.c80(["shape", "src/a.rs::DupType", "--file", "src/b.rs", "--json"]),
        "usage",
        "2D.2 Rust conflicting --file",
      );

      const dirRs = assertJsonOk(
        await sbRs.c80(["shape", "ScopedType", "--lang", "rs", "--file", "src/sub_a", "--json"]),
        "shape",
        "2D.2 Rust --file src/sub_a --lang rs",
      );
      assert.strictEqual(canon(dirRs.definedIn), canon(path.join(sbRs.ws, "src/sub_a/mod.rs")));
      assert.ok(dirRs.block.includes("sub_a_flag"), `expected sub_a_flag:\n${dirRs.block}`);

      const dirRsInfer = assertJsonOk(
        await sbRs.c80(["shape", "ScopedType", "--file", "src/sub_a", "--json"]),
        "shape",
        "2D.2 Rust --file src/sub_a (infer lang)",
      );
      assert.strictEqual(canon(dirRsInfer.definedIn), canon(path.join(sbRs.ws, "src/sub_a/mod.rs")));
    } finally {
      await sbRs.cleanup();
    }
  });
});

test("Section 2D.3 [Unit + Live Rust E2E]: inactive-#[cfg] empty Rust outline hint (hasInactiveRustCfgItems, JSON inactiveCfgHint, meta.warnings, text hint, and filter/empty controls)", async (t) => {
  await t.test("Unit: hasInactiveRustCfgItems distinguishes real #[cfg]/#![cfg_attr] gated items from active and comment-only files", () => {
    const { outlineCore } = getContract();
    assert.strictEqual(
      typeof outlineCore.hasInactiveRustCfgItems,
      "function",
      "src/cli/outlineCore.ts must export hasInactiveRustCfgItems(rawText: string): boolean",
    );
    const { hasInactiveRustCfgItems } = outlineCore;

    const rows = [
      {
        name: "target_os=none mod entry",
        src: '#[cfg(target_os = "none")]\nmod entry { pub fn _start() {} }\n',
        want: true,
      },
      {
        name: "crate #![cfg_attr] + #[cfg(feature)] struct",
        src: '#![cfg_attr(target_os = "none", no_std)]\n#[cfg(feature = "extra")]\npub struct X;\n',
        want: true,
      },
      {
        name: "cfg gating impl block",
        src: '#[cfg(windows)]\nimpl Handle {\n    pub fn close(&self) {}\n}\n',
        want: true,
      },
      {
        name: "cfg gating macro_rules!",
        src: '#[cfg(feature = "macros")]\nmacro_rules! gated { () => {}; }\n',
        want: true,
      },
      {
        name: "normal active file",
        src: "pub struct Active {\n    pub v: i32,\n}\npub fn run() -> i32 { 1 }\n",
        want: false,
      },
      {
        name: "line comment mentioning #[cfg(foo)]",
        src: '// Previously used #[cfg(target_os = "none")] mod entry {}\n// Nothing active here.\n',
        want: false,
      },
      {
        name: "block comment mentioning #[cfg(feature)]",
        src: '/* Example:\n#[cfg(feature = "extra")]\npub struct Fake;\n*/\n',
        want: false,
      },
      {
        name: "empty file",
        src: "",
        want: false,
      },
    ];

    for (const row of rows) {
      assert.strictEqual(
        hasInactiveRustCfgItems(row.src),
        row.want,
        `row [${row.name}]: expected ${row.want}, got ${hasInactiveRustCfgItems(row.src)}`,
      );
    }
  });

  if (!HAS_RUST) {
    await t.test("Live Rust E2E inactive-#[cfg] outline", (t2) => t2.skip("rust-analyzer or cargo not installed"));
    return;
  }

  // `src/thumb.rs` uses `#![cfg_attr(target_os = "none", no_std)]` and `cfg_if::cfg_if!`
  // wrapping `#[cfg(target_os = "none")]`-gated items so real `rust-analyzer` returns 0 active
  // symbols on host targets while the file genuinely contains inactive `#[cfg(...)]` items.
  const sb = createSandbox(
    "sec2d-cfg-outline",
    {
      "Cargo.toml": minimalCargoToml("cfg_outline_demo"),
      "src/lib.rs": "pub mod thumb;\npub mod active;\npub mod empty_mod;\n",
      "src/thumb.rs": [
        '#![cfg_attr(target_os = "none", no_std)]',
        "",
        "cfg_if::cfg_if! {",
        '    if #[cfg(target_os = "none")] {',
        '        #[cfg(target_os = "none")]',
        "        pub mod entry {",
        '            #[cfg(target_os = "none")]',
        "            pub fn _start() -> ! {",
        "                loop {}",
        "            }",
        "        }",
        "",
        '        #[cfg(target_os = "none")]',
        "        pub struct ThumbReg {",
        "            pub addr: usize,",
        "        }",
        "    }",
        "}",
        "",
      ].join("\n"),
      "src/active.rs": "pub struct ActiveItem {\n    pub v: i32,\n}\npub fn active_fn() -> i32 { 1 }\n",
      "src/empty_mod.rs": "// intentionally empty module without cfg items\n",
    },
    { rustLock: true },
  );

  try {
    await t.test("Live Rust E2E: unfiltered outline on inactive-#[cfg] src/thumb.rs emits inactiveCfgHint, warning, and text hint", async () => {
      const thumbJsonRes = await sb.c80(["outline", "src/thumb.rs", "--json"]);
      const thumbResult = assertJsonOk(thumbJsonRes, "outline", "2D.3 thumb.rs json");
      assert.deepStrictEqual(thumbResult.symbols, [], "rig sanity: thumb.rs must yield 0 active symbols on host target");
      assert.strictEqual(
        thumbResult.inactiveCfgHint,
        true,
        `thumb.rs outline must set inactiveCfgHint: true; got ${JSON.stringify(thumbResult)}`,
      );
      assert.ok(
        Array.isArray(thumbJsonRes.json?.meta?.warnings) &&
          thumbJsonRes.json.meta.warnings.some((w) => /#\[cfg/i.test(w)),
        `thumb.rs meta.warnings must contain inactive-#[cfg] warning; got ${JSON.stringify(thumbJsonRes.json?.meta)}`,
      );

      const thumbText = assertTextOk(
        await sb.c80(["outline", "src/thumb.rs"]),
        "2D.3 thumb.rs text",
      );
      assert.ok(
        thumbText.includes("(0 active symbols; file contains inactive #[cfg(...)] items)"),
        `thumb.rs text outline must print inactive #[cfg] hint:\n${thumbText}`,
      );
    });

    await t.test("Live Rust Control: --match / --kind filtered files and genuinely empty .rs file do NOT set inactiveCfgHint", async () => {
      const activeFiltered = assertJsonOk(
        await sb.c80(["outline", "src/active.rs", "--match", "nonexistent_symbol_xyz", "--json"]),
        "outline",
        "2D.3 active.rs --match control",
      );
      assert.deepStrictEqual(activeFiltered.symbols, []);
      assert.notStrictEqual(activeFiltered.inactiveCfgHint, true, "filtered active file must NOT set inactiveCfgHint");

      const thumbMatchFiltered = assertJsonOk(
        await sb.c80(["outline", "src/thumb.rs", "--match", "nonexistent_symbol_xyz", "--json"]),
        "outline",
        "2D.3 thumb.rs --match control",
      );
      assert.deepStrictEqual(thumbMatchFiltered.symbols, []);
      assert.notStrictEqual(thumbMatchFiltered.inactiveCfgHint, true, "thumb.rs with --match active must NOT set inactiveCfgHint");

      const thumbKindFiltered = assertJsonOk(
        await sb.c80(["outline", "src/thumb.rs", "--kind", "struct", "--json"]),
        "outline",
        "2D.3 thumb.rs --kind control",
      );
      assert.deepStrictEqual(thumbKindFiltered.symbols, []);
      assert.notStrictEqual(thumbKindFiltered.inactiveCfgHint, true, "thumb.rs with --kind active must NOT set inactiveCfgHint");

      const emptyMod = assertJsonOk(
        await sb.c80(["outline", "src/empty_mod.rs", "--json"]),
        "outline",
        "2D.3 empty_mod.rs control",
      );
      assert.deepStrictEqual(emptyMod.symbols, []);
      assert.notStrictEqual(emptyMod.inactiveCfgHint, true, "empty_mod.rs without #[cfg] items must NOT set inactiveCfgHint");
    });
  } finally {
    await sb.cleanup();
  }
});
