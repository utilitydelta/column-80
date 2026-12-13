"use strict";

// Blind Oracle contract tests for Session 4G (`c80` v0.7.1) Phase 1:
//   Section 1A (`P3c-F1`): Nested same-name Rust module barrel re-exports with
//                          line-1 `pub use` and no trailing newline via CLI.
//   Section 1B (`P3c-F2`/`P3c-F3`): Indented TS & Rust declarations with
//                          multi-line decorators/attributes closing at col 0 or
//                          containing internal blank lines in `outline` & `body`.
//   Section 2A:            `<file>::TraitName::method` prefers `trait TraitName`
//                          declaration over same-file `impl Trait for Type`
//                          across `callers`, `refs`, `body`, and `pack`; single
//                          impl fallback & dual-impl `ambiguous-symbol` refusal
//                          when no same-file `trait` exists.
//   Section 2B:            `<file>::Trait for Type::method`,
//                          `<file>::impl Trait for Type::method`, lifetime/generic
//                          variants, qualified `fmt::Display for Item::fmt`,
//                          module-scoped `<file>::mod_a::Trait for Type::method`,
//                          and bare `"Trait for Type::method" --lang rs` across
//                          `callers`, `refs`, `body`, and `pack`, plus bare
//                          `impl`-block `usage` refusals in `callers`/`refs` and
//                          `v0.7.0` `impl`-block `body` compatibility.
//   Section 3A:            Rust trait-impl dispatch epistemic honesty
//                          (`provenZero: false`, `rust-trait-impl-dispatch:`) in
//                          `callers` and `refs` (same-file & cross-file traits,
//                          JSON + text), with inherent/trait/direct-call controls.
//   Section 3B:            Detached / non-Cargo-member / unlinked / no-Cargo.toml
//                          Rust file epistemic honesty (`provenZero: false`,
//                          `rust-detached-file:`) in `refs` and `callers`, with
//                          linked-member and root `[workspace]`+`[package]`
//                          `provenZero: true` controls.
//
// Strictly black-box against `node dist/c80.cjs` and the frozen CLI/wire
// contract in `session-v93/goal.md`. Zero `src/` imports.
//
// Run: SKIP_LIVE=1 node --test test/c80-v93-p1-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const AGENT_ID = "v93-p1-l1-oracle";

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
// Sandbox & process-reap bookkeeping (isolated C80_RUNTIME_DIR, zero orphans)
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();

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

function lineOf(lines, needle, occurrence = 1) {
  let seen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) {
      seen += 1;
      if (seen === occurrence) return i + 1;
    }
  }
  throw new Error(`needle not found (occurrence ${occurrence}): ${needle}`);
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
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v93-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  if (initGit) initGitRepo(ws);
  if (files && Object.keys(files).length > 0) writeFiles(ws, files);
  if (linkTs) linkTypeScript(ws);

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
    async cleanup() {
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
    },
  };

  activeSandboxes.add(sb);
  return sb;
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await sb.cleanup().catch(() => {});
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

// ===========================================================================
// Section 2A: `<file>::TraitName::method` prefers `trait TraitName` declaration
// ===========================================================================

test(
  "Section 2A (Live Rust): <file>::TraitName::method and <file>::mod::TraitName::method prefer trait declaration over same-file impls across callers, refs, body, and pack",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const libLines = [
      "pub trait S3Downloader {",
      "    fn list_objects(&self) -> usize;",
      "}",
      "",
      "pub struct SidecarS3Downloader;",
      "pub struct StubS3Downloader;",
      "",
      "impl S3Downloader for SidecarS3Downloader {",
      "    fn list_objects(&self) -> usize {",
      "        101",
      "    }",
      "}",
      "",
      "impl S3Downloader for StubS3Downloader {",
      "    fn list_objects(&self) -> usize {",
      "        202",
      "    }",
      "}",
      "",
      "pub fn fetch_generic<D: S3Downloader>(d: &D) -> usize {",
      "    d.list_objects()",
      "}",
      "",
      "pub fn fetch_dyn(d: &dyn S3Downloader) -> usize {",
      "    d.list_objects()",
      "}",
      "",
      "pub mod inner {",
      "    pub trait Client {",
      "        fn send(&self, bytes: usize) -> usize;",
      "    }",
      "",
      "    pub struct Mock;",
      "",
      "    impl Client for Mock {",
      "        fn send(&self, bytes: usize) -> usize {",
      "            bytes + 1",
      "        }",
      "    }",
      "",
      "    pub fn dispatch_client<C: Client>(c: &C) -> usize {",
      "        c.send(42)",
      "    }",
      "}",
      "",
    ];

    const traitListLine = lineOf(libLines, "fn list_objects(&self) -> usize;");
    const innerTraitSendLine = lineOf(libLines, "fn send(&self, bytes: usize) -> usize;");

    const sb = createSandbox("s2a-trait-first", {
      "Cargo.toml": '[package]\nname = "s2a_trait_first"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": libLines.join("\n"),
    });

    try {
      const libAbs = canon(path.join(sb.ws, "src/lib.rs"));

      const rows = [
        {
          label: "top-level S3Downloader::list_objects",
          target: "src/lib.rs::S3Downloader::list_objects",
          expectedLine: traitListLine,
          expectedCallers: ["fetch_generic", "fetch_dyn"],
          expectedBodySubstr: "fn list_objects(&self) -> usize;",
          forbiddenBodySubstrs: ["101", "202"],
        },
        {
          label: "module-scoped inner::Client::send",
          target: "src/lib.rs::inner::Client::send",
          expectedLine: innerTraitSendLine,
          expectedCallers: ["dispatch_client"],
          expectedBodySubstr: "fn send(&self, bytes: usize) -> usize;",
          forbiddenBodySubstrs: ["bytes + 1"],
        },
      ];

      for (const row of rows) {
        // callers
        const callersRes = await sb.c80(["callers", row.target, "--root", sb.ws, "--json"]);
        const callers = assertJsonOk(callersRes, "callers", `${row.label} [callers]`);
        assert.strictEqual(canon(callers.file), libAbs, `${row.label} [callers]: file`);
        assert.strictEqual(callers.line, row.expectedLine, `${row.label} [callers]: must resolve to trait decl line`);
        assert.strictEqual(callers.languageId, "rust", `${row.label} [callers]: languageId`);
        assert.strictEqual(callers.provenZero, false, `${row.label} [callers]: provenZero`);
        assert.ok(
          callers.blastCount >= row.expectedCallers.length,
          `${row.label} [callers]: expected blastCount >= ${row.expectedCallers.length}, got ${callers.blastCount}`,
        );
        const callerNames = callers.callers.map((c) => c.name);
        for (const expectedName of row.expectedCallers) {
          assert.ok(
            callerNames.includes(expectedName),
            `${row.label} [callers]: expected caller '${expectedName}' in [${callerNames.join(", ")}]`,
          );
        }

        // refs
        const refsRes = await sb.c80(["refs", row.target, "--root", sb.ws, "--json"]);
        const refs = assertJsonOk(refsRes, "refs", `${row.label} [refs]`);
        assert.strictEqual(canon(refs.file), libAbs, `${row.label} [refs]: file`);
        assert.strictEqual(refs.line, row.expectedLine, `${row.label} [refs]: must resolve to trait decl line`);
        assert.strictEqual(refs.languageId, "rust", `${row.label} [refs]: languageId`);
        assert.strictEqual(refs.provenZero, false, `${row.label} [refs]: provenZero`);
        assert.ok(
          refs.totalWorkspaceRefs >= row.expectedCallers.length,
          `${row.label} [refs]: expected >= ${row.expectedCallers.length} workspace refs, got ${refs.totalWorkspaceRefs}`,
        );
        assert.ok(refs.definitionWindow, `${row.label} [refs]: definitionWindow must be present`);
        assert.ok(
          refs.definitionWindow.startLine <= row.expectedLine &&
            refs.definitionWindow.endLine >= row.expectedLine,
          `${row.label} [refs]: definitionWindow must cover trait decl line ${row.expectedLine}`,
        );

        // body
        const bodyRes = await sb.c80(["body", row.target, "--root", sb.ws, "--json"]);
        const body = assertJsonOk(bodyRes, "body", `${row.label} [body]`);
        assert.strictEqual(canon(body.file), libAbs, `${row.label} [body]: file`);
        assert.strictEqual(body.defLine, row.expectedLine, `${row.label} [body]: must resolve to trait decl line`);
        assert.strictEqual(body.languageId, "rust", `${row.label} [body]: languageId`);
        assert.ok(
          body.body.includes(row.expectedBodySubstr),
          `${row.label} [body]: expected trait signature in body, got:\n${body.body}`,
        );
        for (const bad of row.forbiddenBodySubstrs) {
          assert.ok(
            !body.body.includes(bad),
            `${row.label} [body]: must not return impl body containing '${bad}'`,
          );
        }

        // pack
        const packRes = await sb.c80(["pack", row.target, "--root", sb.ws, "--json"]);
        const pack = assertJsonOk(packRes, "pack", `${row.label} [pack]`);
        assert.strictEqual(canon(pack.file), libAbs, `${row.label} [pack]: file`);
        assert.strictEqual(pack.languageId, "rust", `${row.label} [pack]: languageId`);
        assert.strictEqual(
          pack.body.defLine,
          row.expectedLine,
          `${row.label} [pack]: body.defLine must be trait decl line`,
        );
        assert.ok(
          pack.body.body.includes(row.expectedBodySubstr),
          `${row.label} [pack]: body must contain trait signature`,
        );
        assert.strictEqual(pack.callers.provenZero, false, `${row.label} [pack]: callers.provenZero`);
        assert.ok(
          pack.callers.blastCount >= row.expectedCallers.length,
          `${row.label} [pack]: callers.blastCount >= ${row.expectedCallers.length}`,
        );
      }
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 2A (Live Rust): without a same-file trait, single impl Trait for OnlyImpl resolves cleanly while dual impls refuse ambiguous-symbol with distinct labels",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const singleLines = [
      "use crate::traits::S3Downloader;",
      "",
      "pub struct OnlyImpl;",
      "",
      "impl S3Downloader for OnlyImpl {",
      "    fn list_objects(&self) -> usize {",
      "        10",
      "    }",
      "}",
      "",
    ];
    const dualLines = [
      "use crate::traits::S3Downloader;",
      "",
      "pub struct ImplA;",
      "pub struct ImplB;",
      "",
      "impl S3Downloader for ImplA {",
      "    fn list_objects(&self) -> usize {",
      "        20",
      "    }",
      "}",
      "",
      "impl S3Downloader for ImplB {",
      "    fn list_objects(&self) -> usize {",
      "        30",
      "    }",
      "}",
      "",
    ];

    const onlyLine = lineOf(singleLines, "fn list_objects(&self) -> usize {");
    const implALine = lineOf(dualLines, "fn list_objects(&self) -> usize {", 1);
    const implBLine = lineOf(dualLines, "fn list_objects(&self) -> usize {", 2);

    const sb = createSandbox("s2a-no-trait", {
      "Cargo.toml": '[package]\nname = "s2a_no_trait"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub mod traits;\npub mod single_impl;\npub mod dual_impl;\n",
      "src/traits.rs": "pub trait S3Downloader {\n    fn list_objects(&self) -> usize;\n}\n",
      "src/single_impl.rs": singleLines.join("\n"),
      "src/dual_impl.rs": dualLines.join("\n"),
    });

    try {
      const singleAbs = canon(path.join(sb.ws, "src/single_impl.rs"));
      const dualAbs = canon(path.join(sb.ws, "src/dual_impl.rs"));

      // Single impl (no same-file trait): must resolve cleanly across all 4 verbs.
      for (const verb of ["callers", "refs", "body", "pack"]) {
        const res = await sb.c80([verb, "src/single_impl.rs::S3Downloader::list_objects", "--root", sb.ws, "--json"]);
        const out = assertJsonOk(res, verb, `single impl [${verb}]`);
        assert.strictEqual(canon(out.file), singleAbs, `single impl [${verb}]: file`);
        const resolvedLine = verb === "body" ? out.defLine : verb === "pack" ? out.body.defLine : out.line;
        assert.strictEqual(resolvedLine, onlyLine, `single impl [${verb}]: resolved line`);
      }

      // Dual impls (no same-file trait): must honestly refuse exit 2 ambiguous-symbol across all 4 verbs.
      for (const verb of ["callers", "refs", "body", "pack"]) {
        const res = await sb.c80([verb, "src/dual_impl.rs::S3Downloader::list_objects", "--root", sb.ws, "--json"]);
        const err = assertJsonError(res, verb, "ambiguous-symbol", `dual impl [${verb}]`);
        const candidates = err.details?.candidates ?? [];
        assert.strictEqual(candidates.length, 2, `dual impl [${verb}]: expected 2 candidates, got ${JSON.stringify(candidates)}`);
        assert.deepStrictEqual(
          candidates.map((c) => c.line).sort((a, b) => a - b),
          [implALine, implBLine],
          `dual impl [${verb}]: candidate lines must match ImplA and ImplB`,
        );
        for (const c of candidates) {
          assert.strictEqual(canon(c.file), dualAbs, `dual impl [${verb}]: candidate file`);
          assert.ok(
            typeof c.label === "string" && c.label.length > 0,
            `dual impl [${verb}]: candidate must carry a qualified label: ${JSON.stringify(c)}`,
          );
        }
        const labels = candidates.map((c) => c.label);
        assert.strictEqual(
          new Set(labels).size,
          2,
          `dual impl [${verb}]: candidate labels must be distinct, got ${JSON.stringify(labels)}`,
        );
        assert.ok(
          labels.some((l) => l.includes("ImplA")) && labels.some((l) => l.includes("ImplB")),
          `dual impl [${verb}]: labels must distinguish ImplA and ImplB, got ${JSON.stringify(labels)}`,
        );
      }
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// Section 2B: `<file>::Trait for Type::method` & `impl Trait for Type::method`
// ===========================================================================

test(
  "Section 2B (Live Rust): Trait for Type::method, impl Trait for Type::method, lifetimes, qualified traits, and bare workspace queries resolve uniquely across callers, refs, body, and pack",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const libLines = [
      "use std::fmt;",
      "",
      "pub trait SeamSubject {",
      "    fn start(&self) -> usize;",
      "}",
      "",
      "pub trait AltTrait {",
      "    fn start(&self) -> usize;",
      "}",
      "",
      "pub struct Probe<'a> {",
      "    pub tag: &'a str,",
      "}",
      "",
      "impl<'a> Probe<'a> {",
      "    pub fn tag_len(&self) -> usize {",
      "        self.tag.len()",
      "    }",
      "}",
      "",
      "impl<'a> SeamSubject for Probe<'a> {",
      "    fn start(&self) -> usize {",
      "        self.tag.len() + 11",
      "    }",
      "}",
      "",
      "impl<'a> AltTrait for Probe<'a> {",
      "    fn start(&self) -> usize {",
      "        self.tag.len() + 22",
      "    }",
      "}",
      "",
      "pub struct Item {",
      "    pub id: u32,",
      "}",
      "",
      "impl fmt::Display for Item {",
      "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
      '        write!(f, "Item({})", self.id)',
      "    }",
      "}",
      "",
      "pub mod sub {",
      "    pub struct Err;",
      "}",
      "",
      "impl fmt::Display for sub::Err {",
      "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
      '        write!(f, "sub::Err")',
      "    }",
      "}",
      "",
      "pub fn call_seam(p: &Probe<'_>) -> usize {",
      "    <Probe<'_> as SeamSubject>::start(p)",
      "}",
      "",
      "pub fn call_alt(p: &Probe<'_>) -> usize {",
      "    <Probe<'_> as AltTrait>::start(p)",
      "}",
      "",
    ];

    const seamStartLine = lineOf(libLines, "fn start(&self) -> usize {", 1);
    const altStartLine = lineOf(libLines, "fn start(&self) -> usize {", 2);
    const itemFmtLine = lineOf(libLines, "fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {", 1);
    const subErrImplLine = lineOf(libLines, "impl fmt::Display for sub::Err {");
    const subErrFmtLine = lineOf(libLines, "fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {", 2);

    const sb = createSandbox("s2b-trait-impl-member", {
      "Cargo.toml": '[package]\nname = "s2b_trait_impl_member"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": libLines.join("\n"),
    });

    try {
      const libAbs = canon(path.join(sb.ws, "src/lib.rs"));

      // First prove the ambiguity scenario actually exists: unqualified Probe::start collides.
      for (const verb of ["callers", "refs", "body"]) {
        const ambRes = await sb.c80([verb, "src/lib.rs::Probe::start", "--root", sb.ws, "--json"]);
        const ambErr = assertJsonError(ambRes, verb, "ambiguous-symbol", `unqualified Probe::start [${verb}]`);
        assert.deepStrictEqual(
          (ambErr.details?.candidates ?? []).map((c) => c.line).sort((a, b) => a - b),
          [seamStartLine, altStartLine],
          `unqualified Probe::start [${verb}]: must collide between SeamSubject and AltTrait impls`,
        );
      }

      // File-qualified trait-impl member forms across all 4 verbs: callers, refs, body, pack.
      const fileRows = [
        {
          label: "SeamSubject for Probe::start",
          target: "src/lib.rs::SeamSubject for Probe::start",
          expectedLine: seamStartLine,
          bodyMustContain: "self.tag.len() + 11",
          bodyMustExclude: "self.tag.len() + 22",
        },
        {
          label: "SeamSubject for Probe<'_>::start",
          target: "src/lib.rs::SeamSubject for Probe<'_>::start",
          expectedLine: seamStartLine,
          bodyMustContain: "self.tag.len() + 11",
          bodyMustExclude: "self.tag.len() + 22",
        },
        {
          label: "impl SeamSubject for Probe::start",
          target: "src/lib.rs::impl SeamSubject for Probe::start",
          expectedLine: seamStartLine,
          bodyMustContain: "self.tag.len() + 11",
          bodyMustExclude: "self.tag.len() + 22",
        },
        {
          label: "impl<'a> SeamSubject for Probe<'a>::start",
          target: "src/lib.rs::impl<'a> SeamSubject for Probe<'a>::start",
          expectedLine: seamStartLine,
          bodyMustContain: "self.tag.len() + 11",
          bodyMustExclude: "self.tag.len() + 22",
        },
        {
          label: "AltTrait for Probe::start",
          target: "src/lib.rs::AltTrait for Probe::start",
          expectedLine: altStartLine,
          bodyMustContain: "self.tag.len() + 22",
          bodyMustExclude: "self.tag.len() + 11",
        },
        {
          label: "fmt::Display for Item::fmt",
          target: "src/lib.rs::fmt::Display for Item::fmt",
          expectedLine: itemFmtLine,
          bodyMustContain: 'write!(f, "Item({})", self.id)',
          bodyMustExclude: 'write!(f, "sub::Err")',
        },
        {
          label: "fmt::Display for sub::Err::fmt",
          target: "src/lib.rs::fmt::Display for sub::Err::fmt",
          expectedLine: subErrFmtLine,
          bodyMustContain: 'write!(f, "sub::Err")',
          bodyMustExclude: 'write!(f, "Item({})", self.id)',
        },
      ];

      for (const row of fileRows) {
        // callers
        const cRes = await sb.c80(["callers", row.target, "--root", sb.ws, "--json"]);
        const c = assertJsonOk(cRes, "callers", `${row.label} [callers]`);
        assert.strictEqual(canon(c.file), libAbs, `${row.label} [callers]: file`);
        assert.strictEqual(c.line, row.expectedLine, `${row.label} [callers]: line`);
        assert.strictEqual(c.languageId, "rust", `${row.label} [callers]: languageId`);

        // refs
        const rRes = await sb.c80(["refs", row.target, "--root", sb.ws, "--json"]);
        const r = assertJsonOk(rRes, "refs", `${row.label} [refs]`);
        assert.strictEqual(canon(r.file), libAbs, `${row.label} [refs]: file`);
        assert.strictEqual(r.line, row.expectedLine, `${row.label} [refs]: line`);
        assert.strictEqual(r.languageId, "rust", `${row.label} [refs]: languageId`);
        assert.ok(r.definitionWindow, `${row.label} [refs]: definitionWindow present`);

        // body
        const bRes = await sb.c80(["body", row.target, "--root", sb.ws, "--json"]);
        const b = assertJsonOk(bRes, "body", `${row.label} [body]`);
        assert.strictEqual(canon(b.file), libAbs, `${row.label} [body]: file`);
        assert.strictEqual(b.defLine, row.expectedLine, `${row.label} [body]: defLine`);
        assert.strictEqual(b.kind, "method", `${row.label} [body]: kind must be method, not impl`);
        assert.ok(b.body.includes(row.bodyMustContain), `${row.label} [body]: expected '${row.bodyMustContain}'`);
        assert.ok(!b.body.includes(row.bodyMustExclude), `${row.label} [body]: must exclude '${row.bodyMustExclude}'`);

        // pack
        const pRes = await sb.c80(["pack", row.target, "--root", sb.ws, "--json"]);
        const p = assertJsonOk(pRes, "pack", `${row.label} [pack]`);
        assert.strictEqual(canon(p.file), libAbs, `${row.label} [pack]: file`);
        assert.strictEqual(p.body.defLine, row.expectedLine, `${row.label} [pack]: body.defLine`);
        assert.strictEqual(p.body.kind, "method", `${row.label} [pack]: body.kind`);
        assert.ok(p.body.body.includes(row.bodyMustContain), `${row.label} [pack]: expected '${row.bodyMustContain}'`);
      }

      // Bare workspace queries with `--lang rs` across callers, refs, and body.
      const bareRows = [
        {
          label: 'bare "SeamSubject for Probe::start"',
          target: "SeamSubject for Probe::start",
          expectedLine: seamStartLine,
          bodyMustContain: "self.tag.len() + 11",
        },
        {
          label: 'bare "impl SeamSubject for Probe::start"',
          target: "impl SeamSubject for Probe::start",
          expectedLine: seamStartLine,
          bodyMustContain: "self.tag.len() + 11",
        },
        {
          label: 'bare "AltTrait for Probe::start"',
          target: "AltTrait for Probe::start",
          expectedLine: altStartLine,
          bodyMustContain: "self.tag.len() + 22",
        },
      ];

      for (const row of bareRows) {
        const cRes = await sb.c80(["callers", row.target, "--lang", "rs", "--root", sb.ws, "--json"]);
        const c = assertJsonOk(cRes, "callers", `${row.label} [callers]`);
        assert.strictEqual(canon(c.file), libAbs, `${row.label} [callers]: file`);
        assert.strictEqual(c.line, row.expectedLine, `${row.label} [callers]: line`);

        const rRes = await sb.c80(["refs", row.target, "--lang", "rs", "--root", sb.ws, "--json"]);
        const r = assertJsonOk(rRes, "refs", `${row.label} [refs]`);
        assert.strictEqual(canon(r.file), libAbs, `${row.label} [refs]: file`);
        assert.strictEqual(r.line, row.expectedLine, `${row.label} [refs]: line`);

        const bRes = await sb.c80(["body", row.target, "--lang", "rs", "--root", sb.ws, "--json"]);
        const b = assertJsonOk(bRes, "body", `${row.label} [body]`);
        assert.strictEqual(canon(b.file), libAbs, `${row.label} [body]: file`);
        assert.strictEqual(b.defLine, row.expectedLine, `${row.label} [body]: defLine`);
        assert.strictEqual(b.kind, "method", `${row.label} [body]: kind`);
        assert.ok(b.body.includes(row.bodyMustContain), `${row.label} [body]: expected '${row.bodyMustContain}'`);
      }

      // v0.7.0 compatibility: `c80 body` on `fmt::Display for sub::Err` MUST still return the `impl` block.
      const compatBodyRes = await sb.c80([
        "body",
        "src/lib.rs::fmt::Display for sub::Err",
        "--root",
        sb.ws,
        "--json",
      ]);
      const compatBody = assertJsonOk(compatBodyRes, "body", "v0.7.0 impl-block compat fmt::Display for sub::Err");
      assert.strictEqual(compatBody.kind, "impl", "fmt::Display for sub::Err in body must stay kind === 'impl'");
      assert.strictEqual(compatBody.defLine, subErrImplLine, "fmt::Display for sub::Err must resolve to impl line");
      assert.ok(compatBody.body.includes("impl fmt::Display for sub::Err"), "body must contain impl header");
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 2B (Live Rust): bare impl-block targets still refuse exit 2 (usage) in callers and refs while resolving the impl block in body",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const libLines = [
      "pub trait SeamSubject {",
      "    fn start(&self) -> usize;",
      "}",
      "",
      "pub struct Probe<'a> {",
      "    pub tag: &'a str,",
      "}",
      "",
      "impl<'a> Probe<'a> {",
      "    pub fn tag_len(&self) -> usize {",
      "        self.tag.len()",
      "    }",
      "}",
      "",
      "impl<'a> SeamSubject for Probe<'a> {",
      "    fn start(&self) -> usize {",
      "        self.tag.len() + 1",
      "    }",
      "}",
      "",
    ];

    const inherentImplLine = lineOf(libLines, "impl<'a> Probe<'a> {");
    const traitImplLine = lineOf(libLines, "impl<'a> SeamSubject for Probe<'a> {");

    const sb = createSandbox("s2b-impl-guardrails", {
      "Cargo.toml": '[package]\nname = "s2b_impl_guardrails"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": libLines.join("\n"),
    });

    try {
      const libAbs = canon(path.join(sb.ws, "src/lib.rs"));

      const rows = [
        {
          label: "file-qualified impl Probe",
          target: "src/lib.rs::impl Probe",
          extraArgs: [],
          expectedLine: inherentImplLine,
          headerMarker: "impl<'a> Probe<'a>",
        },
        {
          label: "file-qualified SeamSubject for Probe",
          target: "src/lib.rs::SeamSubject for Probe",
          extraArgs: [],
          expectedLine: traitImplLine,
          headerMarker: "impl<'a> SeamSubject for Probe<'a>",
        },
        {
          label: 'bare "impl Probe"',
          target: "impl Probe",
          extraArgs: ["--lang", "rs"],
          expectedLine: inherentImplLine,
          headerMarker: "impl<'a> Probe<'a>",
        },
        {
          label: 'bare "SeamSubject for Probe"',
          target: "SeamSubject for Probe",
          extraArgs: ["--lang", "rs"],
          expectedLine: traitImplLine,
          headerMarker: "impl<'a> SeamSubject for Probe<'a>",
        },
      ];

      for (const row of rows) {
        const cRes = await sb.c80(["callers", row.target, ...row.extraArgs, "--root", sb.ws, "--json"]);
        assertJsonError(cRes, "callers", "usage", `${row.label} [callers]`);

        const rRes = await sb.c80(["refs", row.target, ...row.extraArgs, "--root", sb.ws, "--json"]);
        assertJsonError(rRes, "refs", "usage", `${row.label} [refs]`);

        const bRes = await sb.c80(["body", row.target, ...row.extraArgs, "--root", sb.ws, "--json"]);
        const b = assertJsonOk(bRes, "body", `${row.label} [body]`);
        assert.strictEqual(canon(b.file), libAbs, `${row.label} [body]: file`);
        assert.strictEqual(b.kind, "impl", `${row.label} [body]: kind must be impl`);
        assert.strictEqual(b.defLine, row.expectedLine, `${row.label} [body]: defLine`);
        assert.ok(b.body.includes(row.headerMarker), `${row.label} [body]: must contain '${row.headerMarker}'`);
      }
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 2B (Live Rust): module-scoped <file>::mod_a::SeamSubject for Probe::start disambiguates identical impls across sibling modules in callers, refs, body, and pack",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const libLines = [
      "pub mod mod_a {",
      "    pub trait SeamSubject {",
      "        fn start(&self) -> usize;",
      "    }",
      "    pub struct Probe<'a>(pub &'a str);",
      "    impl<'a> SeamSubject for Probe<'a> {",
      "        fn start(&self) -> usize {",
      "            self.0.len() + 111",
      "        }",
      "    }",
      "}",
      "",
      "pub mod mod_b {",
      "    pub trait SeamSubject {",
      "        fn start(&self) -> usize;",
      "    }",
      "    pub struct Probe<'a>(pub &'a str);",
      "    impl<'a> SeamSubject for Probe<'a> {",
      "        fn start(&self) -> usize {",
      "            self.0.len() + 222",
      "        }",
      "    }",
      "}",
      "",
    ];

    const modAStartLine = lineOf(libLines, "fn start(&self) -> usize {", 1);
    const modBStartLine = lineOf(libLines, "fn start(&self) -> usize {", 2);

    const sb = createSandbox("s2b-mod-scoped", {
      "Cargo.toml": '[package]\nname = "s2b_mod_scoped"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": libLines.join("\n"),
    });

    try {
      const libAbs = canon(path.join(sb.ws, "src/lib.rs"));

      const rows = [
        {
          label: "mod_a::SeamSubject for Probe::start",
          target: "src/lib.rs::mod_a::SeamSubject for Probe::start",
          expectedLine: modAStartLine,
          marker: "+ 111",
          forbidden: "+ 222",
        },
        {
          label: "mod_a::impl SeamSubject for Probe::start",
          target: "src/lib.rs::mod_a::impl SeamSubject for Probe::start",
          expectedLine: modAStartLine,
          marker: "+ 111",
          forbidden: "+ 222",
        },
        {
          label: "mod_b::SeamSubject for Probe::start",
          target: "src/lib.rs::mod_b::SeamSubject for Probe::start",
          expectedLine: modBStartLine,
          marker: "+ 222",
          forbidden: "+ 111",
        },
      ];

      for (const row of rows) {
        for (const verb of ["callers", "refs", "body", "pack"]) {
          const res = await sb.c80([verb, row.target, "--root", sb.ws, "--json"]);
          const out = assertJsonOk(res, verb, `${row.label} [${verb}]`);
          assert.strictEqual(canon(out.file), libAbs, `${row.label} [${verb}]: file`);
          const resolvedLine = verb === "body" ? out.defLine : verb === "pack" ? out.body.defLine : out.line;
          assert.strictEqual(resolvedLine, row.expectedLine, `${row.label} [${verb}]: line`);
          if (verb === "body" || verb === "pack") {
            const text = verb === "body" ? out.body : out.body.body;
            assert.ok(text.includes(row.marker), `${row.label} [${verb}]: must include '${row.marker}'`);
            assert.ok(!text.includes(row.forbidden), `${row.label} [${verb}]: must exclude '${row.forbidden}'`);
          }
        }
      }
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// Section 3A: Rust trait-impl dispatch epistemic honesty (`provenZero: false`)
// ===========================================================================

test(
  "Section 3A (Live Rust, same-file trait): trait-impl method called only via generic/dyn emits provenZero: false + rust-trait-impl-dispatch: (JSON & text) in callers and refs",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const libLines = [
      "pub trait S3Downloader {",
      "    fn list_objects(&self) -> usize;",
      "}",
      "",
      "pub struct SidecarS3Downloader;",
      "",
      "impl S3Downloader for SidecarS3Downloader {",
      "    fn list_objects(&self) -> usize {",
      "        1",
      "    }",
      "}",
      "",
      "pub fn call_generic<D: S3Downloader>(d: &D) -> usize {",
      "    d.list_objects()",
      "}",
      "",
      "pub fn call_dyn(d: &dyn S3Downloader) -> usize {",
      "    d.list_objects()",
      "}",
      "",
    ];

    const traitListLine = lineOf(libLines, "fn list_objects(&self) -> usize;");
    const sidecarListLine = lineOf(libLines, "fn list_objects(&self) -> usize {", 1);

    const sb = createSandbox("s3a-same-file", {
      "Cargo.toml": '[package]\nname = "s3a_same_file"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": libLines.join("\n"),
    });

    try {
      const libAbs = canon(path.join(sb.ws, "src/lib.rs"));

      // Verify scenario via line addressing (independent of Section 2A):
      // S3Downloader::list_objects IS actively called via generic + dyn dispatch.
      const traitCallers = assertJsonOk(
        await sb.c80(["callers", `src/lib.rs:${traitListLine}`, "--root", sb.ws, "--json"]),
        "callers",
        "scenario check: trait callers",
      );
      const traitCallerNames = traitCallers.callers.map((c) => c.name);
      assert.ok(
        traitCallerNames.includes("call_generic") && traitCallerNames.includes("call_dyn"),
        `scenario check failed: expected generic + dyn callers, got [${traitCallerNames.join(", ")}]`,
      );

      // Both addressing forms for the trait-impl method MUST emit provenZero: false + rust-trait-impl-dispatch:.
      const implTargets = [
        { label: "Type::method form", target: "src/lib.rs::SidecarS3Downloader::list_objects" },
        { label: "Trait for Type::method form", target: "src/lib.rs::S3Downloader for SidecarS3Downloader::list_objects" },
      ];

      for (const row of implTargets) {
        // callers JSON
        const cJsonRes = await sb.c80(["callers", row.target, "--root", sb.ws, "--json"]);
        const c = assertJsonOk(cJsonRes, "callers", `${row.label} [callers json]`);
        assert.strictEqual(canon(c.file), libAbs, `${row.label} [callers]: file`);
        assert.strictEqual(c.line, sidecarListLine, `${row.label} [callers]: line`);
        assert.strictEqual(c.languageId, "rust", `${row.label} [callers]: languageId`);
        assert.strictEqual(c.blastCount, 0, `${row.label} [callers]: blastCount`);
        assert.deepStrictEqual(c.callers, [], `${row.label} [callers]: callers[]`);
        assert.strictEqual(c.truncated, false, `${row.label} [callers]: truncated`);
        assert.strictEqual(c.provenZero, false, `${row.label} [callers]: MUST NOT emit provenZero: true`);
        assert.ok(
          typeof c.unverifiedReason === "string" &&
            c.unverifiedReason.startsWith("rust-trait-impl-dispatch:"),
          `${row.label} [callers]: unverifiedReason must start with 'rust-trait-impl-dispatch:', got ${JSON.stringify(c.unverifiedReason)}`,
        );
        assert.ok(
          c.unverifiedReason.includes("S3Downloader"),
          `${row.label} [callers]: unverifiedReason must name S3Downloader: ${c.unverifiedReason}`,
        );
        assert.ok(
          c.unverifiedReason.includes("src/lib.rs::S3Downloader::list_objects"),
          `${row.label} [callers]: unverifiedReason must advise same-file trait query 'src/lib.rs::S3Downloader::list_objects': ${c.unverifiedReason}`,
        );

        // callers text
        const cTextRes = await sb.c80(["callers", row.target, "--root", sb.ws]);
        assert.strictEqual(cTextRes.status, 0, `${row.label} [callers text]: exit 0`);
        assert.ok(
          cTextRes.stdout.includes("unverified: rust-trait-impl-dispatch:"),
          `${row.label} [callers text]: must include 'unverified: rust-trait-impl-dispatch:', got:\n${cTextRes.stdout}`,
        );
        assert.ok(
          !cTextRes.stdout.includes("provenZero"),
          `${row.label} [callers text]: must never print provenZero:\n${cTextRes.stdout}`,
        );

        // refs JSON
        const rJsonRes = await sb.c80(["refs", row.target, "--root", sb.ws, "--json"]);
        const r = assertJsonOk(rJsonRes, "refs", `${row.label} [refs json]`);
        assert.strictEqual(canon(r.file), libAbs, `${row.label} [refs]: file`);
        assert.strictEqual(r.line, sidecarListLine, `${row.label} [refs]: line`);
        assert.strictEqual(r.languageId, "rust", `${row.label} [refs]: languageId`);
        assert.strictEqual(r.totalWorkspaceRefs, 0, `${row.label} [refs]: totalWorkspaceRefs`);
        assert.strictEqual(r.shownRefs, 0, `${row.label} [refs]: shownRefs`);
        assert.strictEqual(r.truncated, false, `${row.label} [refs]: truncated`);
        assert.ok(r.definitionWindow, `${row.label} [refs]: definitionWindow preserved`);
        assert.strictEqual(r.provenZero, false, `${row.label} [refs]: MUST NOT emit provenZero: true`);
        assert.ok(
          typeof r.unverifiedReason === "string" &&
            r.unverifiedReason.startsWith("rust-trait-impl-dispatch:"),
          `${row.label} [refs]: unverifiedReason must start with 'rust-trait-impl-dispatch:', got ${JSON.stringify(r.unverifiedReason)}`,
        );
        assert.ok(
          r.unverifiedReason.includes("S3Downloader"),
          `${row.label} [refs]: unverifiedReason must name S3Downloader: ${r.unverifiedReason}`,
        );
        assert.ok(
          r.unverifiedReason.includes("src/lib.rs::S3Downloader::list_objects"),
          `${row.label} [refs]: unverifiedReason must advise same-file trait query 'src/lib.rs::S3Downloader::list_objects': ${r.unverifiedReason}`,
        );

        // refs text
        const rTextRes = await sb.c80(["refs", row.target, "--root", sb.ws]);
        assert.strictEqual(rTextRes.status, 0, `${row.label} [refs text]: exit 0`);
        assert.ok(
          rTextRes.stdout.includes("unverified: rust-trait-impl-dispatch:"),
          `${row.label} [refs text]: must include 'unverified: rust-trait-impl-dispatch:', got:\n${rTextRes.stdout}`,
        );
        assert.ok(
          !rTextRes.stdout.includes("provenZero"),
          `${row.label} [refs text]: must never print provenZero:\n${rTextRes.stdout}`,
        );
      }
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 3A Controls (Live Rust): unused inherent method and unused trait declaration preserve provenZero: true, while directly-called trait-impl method emits non-zero callers/refs without unverifiedReason",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const libLines = [
      "pub trait S3Downloader {",
      "    fn list_objects(&self) -> usize;",
      "}",
      "",
      "pub trait UnusedTrait {",
      "    fn nobody_uses(&self) -> usize;",
      "}",
      "",
      "pub struct SidecarS3Downloader;",
      "",
      "impl SidecarS3Downloader {",
      "    pub fn never_called(&self) -> usize {",
      "        99",
      "    }",
      "}",
      "",
      "pub struct DirectImpl;",
      "",
      "impl S3Downloader for DirectImpl {",
      "    fn list_objects(&self) -> usize {",
      "        2",
      "    }",
      "}",
      "",
      "pub fn call_direct_concrete(x: &DirectImpl) -> usize {",
      "    DirectImpl::list_objects(x)",
      "}",
      "",
    ];

    const neverCalledLine = lineOf(libLines, "pub fn never_called(&self) -> usize {");
    const unusedTraitLine = lineOf(libLines, "fn nobody_uses(&self) -> usize;");
    const directListLine = lineOf(libLines, "fn list_objects(&self) -> usize {");

    const sb = createSandbox("s3a-controls", {
      "Cargo.toml": '[package]\nname = "s3a_controls"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": libLines.join("\n"),
    });

    try {
      // Control (a): unused inherent method STILL emits provenZero: true in both callers & refs.
      const inhCallers = assertJsonOk(
        await sb.c80(["callers", "src/lib.rs::SidecarS3Downloader::never_called", "--root", sb.ws, "--json"]),
        "callers",
        "control (a) inherent method [callers]",
      );
      assert.strictEqual(inhCallers.line, neverCalledLine, "control (a) [callers]: line");
      assert.strictEqual(inhCallers.blastCount, 0, "control (a) [callers]: blastCount");
      assert.strictEqual(inhCallers.provenZero, true, "control (a) [callers]: inherent method must keep provenZero: true");
      assert.strictEqual(inhCallers.unverifiedReason, undefined, "control (a) [callers]: no unverifiedReason");

      const inhRefs = assertJsonOk(
        await sb.c80(["refs", "src/lib.rs::SidecarS3Downloader::never_called", "--root", sb.ws, "--json"]),
        "refs",
        "control (a) inherent method [refs]",
      );
      assert.strictEqual(inhRefs.line, neverCalledLine, "control (a) [refs]: line");
      assert.strictEqual(inhRefs.totalWorkspaceRefs, 0, "control (a) [refs]: totalWorkspaceRefs");
      assert.strictEqual(inhRefs.provenZero, true, "control (a) [refs]: inherent method must keep provenZero: true");
      assert.strictEqual(inhRefs.unverifiedReason, undefined, "control (a) [refs]: no unverifiedReason");

      // Control (b): unused trait declaration STILL emits provenZero: true in both callers & refs.
      const unusedTraitCallers = assertJsonOk(
        await sb.c80(["callers", "src/lib.rs::UnusedTrait::nobody_uses", "--root", sb.ws, "--json"]),
        "callers",
        "control (b) unused trait [callers]",
      );
      assert.strictEqual(unusedTraitCallers.line, unusedTraitLine, "control (b) [callers]: line");
      assert.strictEqual(unusedTraitCallers.blastCount, 0, "control (b) [callers]: blastCount");
      assert.strictEqual(
        unusedTraitCallers.provenZero,
        true,
        "control (b) [callers]: unused trait decl must keep provenZero: true",
      );
      assert.strictEqual(unusedTraitCallers.unverifiedReason, undefined, "control (b) [callers]: no unverifiedReason");

      const unusedTraitRefs = assertJsonOk(
        await sb.c80(["refs", "src/lib.rs::UnusedTrait::nobody_uses", "--root", sb.ws, "--json"]),
        "refs",
        "control (b) unused trait [refs]",
      );
      assert.strictEqual(unusedTraitRefs.line, unusedTraitLine, "control (b) [refs]: line");
      assert.strictEqual(unusedTraitRefs.totalWorkspaceRefs, 0, "control (b) [refs]: totalWorkspaceRefs");
      assert.strictEqual(
        unusedTraitRefs.provenZero,
        true,
        "control (b) [refs]: unused trait decl must keep provenZero: true",
      );
      assert.strictEqual(unusedTraitRefs.unverifiedReason, undefined, "control (b) [refs]: no unverifiedReason");

      // Control (c): trait-impl method WITH a direct concrete caller emits callers/refs >= 1,
      // provenZero: false, and NO spurious unverifiedReason.
      const directCallers = assertJsonOk(
        await sb.c80(["callers", "src/lib.rs::DirectImpl::list_objects", "--root", sb.ws, "--json"]),
        "callers",
        "control (c) direct concrete caller [callers]",
      );
      assert.strictEqual(directCallers.line, directListLine, "control (c) [callers]: line");
      assert.ok(directCallers.callers.length >= 1, "control (c) [callers]: expected >= 1 direct caller");
      assert.ok(
        directCallers.callers.some((e) => e.name === "call_direct_concrete"),
        "control (c) [callers]: must include call_direct_concrete",
      );
      assert.strictEqual(directCallers.provenZero, false, "control (c) [callers]: provenZero");
      assert.strictEqual(
        directCallers.unverifiedReason,
        undefined,
        "control (c) [callers]: healthy non-zero result must not carry spurious unverifiedReason",
      );

      const directRefs = assertJsonOk(
        await sb.c80(["refs", "src/lib.rs::DirectImpl::list_objects", "--root", sb.ws, "--json"]),
        "refs",
        "control (c) direct concrete caller [refs]",
      );
      assert.strictEqual(directRefs.line, directListLine, "control (c) [refs]: line");
      assert.ok(directRefs.refs.length >= 1, "control (c) [refs]: expected >= 1 direct ref");
      assert.strictEqual(directRefs.provenZero, false, "control (c) [refs]: provenZero");
      assert.strictEqual(
        directRefs.unverifiedReason,
        undefined,
        "control (c) [refs]: healthy non-zero result must not carry spurious unverifiedReason",
      );
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 3A (Live Rust, cross-file trait): trait declared in src/traits.rs and impl in src/sidecar.rs advises bare 'S3Downloader::list_objects --lang rs' in unverifiedReason",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sidecarLines = [
      "use crate::traits::S3Downloader;",
      "",
      "pub struct SidecarS3Downloader;",
      "",
      "impl S3Downloader for SidecarS3Downloader {",
      "    fn list_objects(&self) -> usize {",
      "        7",
      "    }",
      "}",
      "",
    ];
    const sidecarListLine = lineOf(sidecarLines, "fn list_objects(&self) -> usize {");

    const sb = createSandbox("s3a-cross-file", {
      "Cargo.toml": '[package]\nname = "s3a_cross_file"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/traits.rs": "pub trait S3Downloader {\n    fn list_objects(&self) -> usize;\n}\n",
      "src/sidecar.rs": sidecarLines.join("\n"),
      "src/lib.rs": [
        "pub mod traits;",
        "pub mod sidecar;",
        "",
        "pub fn run_generic<D: traits::S3Downloader>(d: &D) -> usize {",
        "    d.list_objects()",
        "}",
        "",
      ].join("\n"),
    });

    try {
      const sidecarAbs = canon(path.join(sb.ws, "src/sidecar.rs"));

      const rows = [
        {
          label: "cross-file callers (Type::method)",
          verb: "callers",
          target: "src/sidecar.rs::SidecarS3Downloader::list_objects",
          expectedAdvice: "c80 callers S3Downloader::list_objects --lang rs",
        },
        {
          label: "cross-file callers (Trait for Type::method)",
          verb: "callers",
          target: "src/sidecar.rs::S3Downloader for SidecarS3Downloader::list_objects",
          expectedAdvice: "c80 callers S3Downloader::list_objects --lang rs",
        },
        {
          label: "cross-file refs (Type::method)",
          verb: "refs",
          target: "src/sidecar.rs::SidecarS3Downloader::list_objects",
          expectedAdvice: "c80 refs S3Downloader::list_objects --lang rs",
        },
        {
          label: "cross-file refs (Trait for Type::method)",
          verb: "refs",
          target: "src/sidecar.rs::S3Downloader for SidecarS3Downloader::list_objects",
          expectedAdvice: "c80 refs S3Downloader::list_objects --lang rs",
        },
      ];

      for (const row of rows) {
        const res = await sb.c80([row.verb, row.target, "--root", sb.ws, "--json"]);
        const out = assertJsonOk(res, row.verb, row.label);
        assert.strictEqual(canon(out.file), sidecarAbs, `${row.label}: file`);
        assert.strictEqual(out.line, sidecarListLine, `${row.label}: line`);
        assert.strictEqual(out.provenZero, false, `${row.label}: provenZero must be false`);
        assert.ok(
          typeof out.unverifiedReason === "string" &&
            out.unverifiedReason.startsWith("rust-trait-impl-dispatch:"),
          `${row.label}: unverifiedReason must start with 'rust-trait-impl-dispatch:', got ${JSON.stringify(out.unverifiedReason)}`,
        );
        assert.ok(
          out.unverifiedReason.includes("S3Downloader"),
          `${row.label}: unverifiedReason must name S3Downloader: ${out.unverifiedReason}`,
        );
        assert.ok(
          out.unverifiedReason.includes(row.expectedAdvice),
          `${row.label}: expected cross-file advice '${row.expectedAdvice}', got: ${out.unverifiedReason}`,
        );

        const textRes = await sb.c80([row.verb, row.target, "--root", sb.ws]);
        assert.strictEqual(textRes.status, 0, `${row.label} [text]: exit 0`);
        assert.ok(
          textRes.stdout.includes("unverified: rust-trait-impl-dispatch:"),
          `${row.label} [text]: must show 'unverified: rust-trait-impl-dispatch:'`,
        );
        assert.ok(!textRes.stdout.includes("provenZero"), `${row.label} [text]: must never show provenZero`);
      }
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// Section 3B: Detached / non-Cargo-member / unlinked Rust file honesty
// ===========================================================================

test(
  "Section 3B (Live Rust, [workspace]): non-Cargo-member file and unlinked orphan.rs emit provenZero: false + rust-detached-file:, while linked unused crate fn preserves provenZero: true",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("s3b-workspace-detached", {
      "Cargo.toml": '[workspace]\nmembers = ["crates/core"]\nresolver = "2"\n',
      "crates/core/Cargo.toml": '[package]\nname = "core_pkg"\nversion = "0.1.0"\nedition = "2021"\n',
      "crates/core/src/lib.rs": [
        "pub fn linked_unused() -> i32 { 0 }",
        "pub fn linked_used() -> i32 { 10 }",
        "pub fn calls_linked_used() -> i32 { linked_used() }",
        "",
      ].join("\n"),
      // Fixture 2: unlinked .rs file inside valid Cargo crate (NOT declared via `mod orphan;`)
      "crates/core/src/orphan.rs": [
        "pub fn ghost() -> i32 { 1 }",
        "pub fn call_ghost() -> i32 { ghost() }",
        "",
      ].join("\n"),
      // Fixture 1: non-Cargo-member file outside `[workspace] members`
      "harness/rust/sim/src/probe.rs": [
        "pub fn detached_fn() -> i32 { 2 }",
        "pub fn caller_fn() -> i32 { detached_fn() }",
        "",
      ].join("\n"),
    });

    try {
      const coreLibAbs = canon(path.join(sb.ws, "crates/core/src/lib.rs"));
      const orphanAbs = canon(path.join(sb.ws, "crates/core/src/orphan.rs"));
      const probeAbs = canon(path.join(sb.ws, "harness/rust/sim/src/probe.rs"));

      // Verify scenario: rust-analyzer actually indexed crates/core cleanly.
      const usedCallers = assertJsonOk(
        await sb.c80(["callers", "crates/core/src/lib.rs::linked_used", "--root", sb.ws, "--json"]),
        "callers",
        "scenario check: linked_used",
      );
      assert.ok(
        usedCallers.callers.some((c) => c.name === "calls_linked_used"),
        "scenario check: crates/core must be indexed with real caller calls_linked_used",
      );

      // Detached / unlinked cases (Fixture 1 & Fixture 2)
      const detachedRows = [
        {
          label: "Fixture 1: non-Cargo-member harness/rust/sim/src/probe.rs::detached_fn",
          target: "harness/rust/sim/src/probe.rs::detached_fn",
          expectedFile: probeAbs,
          expectedDefSnippet: "pub fn detached_fn() -> i32 { 2 }",
          expectedLine2Call: "detached_fn()",
        },
        {
          label: "Fixture 2: unlinked crates/core/src/orphan.rs::ghost",
          target: "crates/core/src/orphan.rs::ghost",
          expectedFile: orphanAbs,
          expectedDefSnippet: "pub fn ghost() -> i32 { 1 }",
          expectedLine2Call: "ghost()",
        },
      ];

      for (const row of detachedRows) {
        // refs JSON
        const rRes = await sb.c80(["refs", row.target, "--root", sb.ws, "--json"]);
        const r = assertJsonOk(rRes, "refs", `${row.label} [refs json]`);
        assert.strictEqual(canon(r.file), row.expectedFile, `${row.label} [refs]: file`);
        assert.strictEqual(r.line, 1, `${row.label} [refs]: line`);
        assert.strictEqual(r.languageId, "rust", `${row.label} [refs]: languageId`);
        assert.ok(r.definitionWindow, `${row.label} [refs]: definitionWindow must be preserved`);
        assert.strictEqual(
          canon(r.definitionWindow.file),
          row.expectedFile,
          `${row.label} [refs]: definitionWindow.file`,
        );
        assert.ok(
          r.definitionWindow.text.includes(row.expectedDefSnippet) &&
            r.definitionWindow.text.includes(row.expectedLine2Call),
          `${row.label} [refs]: definitionWindow must show declaration and line-2 call:\n${r.definitionWindow.text}`,
        );
        assert.strictEqual(r.provenZero, false, `${row.label} [refs]: MUST NOT emit provenZero: true`);
        assert.ok(
          typeof r.unverifiedReason === "string" &&
            r.unverifiedReason.startsWith("rust-detached-file:"),
          `${row.label} [refs]: unverifiedReason must start with 'rust-detached-file:', got ${JSON.stringify(r.unverifiedReason)}`,
        );

        // refs text
        const rTextRes = await sb.c80(["refs", row.target, "--root", sb.ws]);
        assert.strictEqual(rTextRes.status, 0, `${row.label} [refs text]: exit 0`);
        assert.ok(
          rTextRes.stdout.includes("unverified: rust-detached-file:"),
          `${row.label} [refs text]: must display 'unverified: rust-detached-file:', got:\n${rTextRes.stdout}`,
        );
        assert.ok(
          !rTextRes.stdout.includes("provenZero"),
          `${row.label} [refs text]: must never display provenZero:\n${rTextRes.stdout}`,
        );

        // callers JSON
        const cRes = await sb.c80(["callers", row.target, "--root", sb.ws, "--json"]);
        const c = assertJsonOk(cRes, "callers", `${row.label} [callers json]`);
        assert.strictEqual(canon(c.file), row.expectedFile, `${row.label} [callers]: file`);
        assert.strictEqual(c.line, 1, `${row.label} [callers]: line`);
        assert.strictEqual(c.languageId, "rust", `${row.label} [callers]: languageId`);
        assert.strictEqual(c.provenZero, false, `${row.label} [callers]: MUST NOT emit provenZero: true`);
        assert.ok(
          typeof c.unverifiedReason === "string" && c.unverifiedReason.length > 0,
          `${row.label} [callers]: must emit non-empty unverifiedReason`,
        );
        assert.ok(
          c.unverifiedReason.startsWith("rust-detached-file:") || /call-hierarchy/i.test(c.unverifiedReason),
          `${row.label} [callers]: unexpected unverifiedReason: ${JSON.stringify(c.unverifiedReason)}`,
        );

        // callers text
        const cTextRes = await sb.c80(["callers", row.target, "--root", sb.ws]);
        assert.strictEqual(cTextRes.status, 0, `${row.label} [callers text]: exit 0`);
        assert.ok(cTextRes.stdout.includes("unverified:"), `${row.label} [callers text]: must display unverified:`);
        assert.ok(!cTextRes.stdout.includes("provenZero"), `${row.label} [callers text]: must never display provenZero`);
      }

      // Control: linked unused function inside crates/core MUST still emit provenZero: true in both refs & callers.
      // (Verified both here alongside detached files AND in the standalone Section 3B Control test below.)
      const ctrlRefs = assertJsonOk(
        await sb.c80(["refs", "crates/core/src/lib.rs::linked_unused", "--root", sb.ws, "--json"]),
        "refs",
        "control: linked_unused [refs]",
      );
      assert.strictEqual(canon(ctrlRefs.file), coreLibAbs, "control [refs]: file");
      assert.strictEqual(ctrlRefs.line, 1, "control [refs]: line");
      assert.strictEqual(ctrlRefs.totalWorkspaceRefs, 0, "control [refs]: totalWorkspaceRefs");
      assert.strictEqual(ctrlRefs.provenZero, true, "control [refs]: linked unused fn must preserve provenZero: true");
      assert.strictEqual(ctrlRefs.unverifiedReason, undefined, "control [refs]: no unverifiedReason");

      const ctrlCallers = assertJsonOk(
        await sb.c80(["callers", "crates/core/src/lib.rs::linked_unused", "--root", sb.ws, "--json"]),
        "callers",
        "control: linked_unused [callers]",
      );
      assert.strictEqual(canon(ctrlCallers.file), coreLibAbs, "control [callers]: file");
      assert.strictEqual(ctrlCallers.line, 1, "control [callers]: line");
      assert.strictEqual(ctrlCallers.blastCount, 0, "control [callers]: blastCount");
      assert.strictEqual(
        ctrlCallers.provenZero,
        true,
        "control [callers]: linked unused fn must preserve provenZero: true",
      );
      assert.strictEqual(ctrlCallers.unverifiedReason, undefined, "control [callers]: no unverifiedReason");
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 3B Control (Live Rust, [workspace]): linked unused function in Cargo workspace member preserves provenZero: true in both refs and callers",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("s3b-linked-control", {
      "Cargo.toml": '[workspace]\nmembers = ["crates/core"]\nresolver = "2"\n',
      "crates/core/Cargo.toml": '[package]\nname = "core_pkg"\nversion = "0.1.0"\nedition = "2021"\n',
      "crates/core/src/lib.rs": [
        "pub fn linked_unused() -> i32 { 0 }",
        "pub fn linked_used() -> i32 { 10 }",
        "pub fn calls_linked_used() -> i32 { linked_used() }",
        "",
      ].join("\n"),
    });

    try {
      const coreLibAbs = canon(path.join(sb.ws, "crates/core/src/lib.rs"));

      const ctrlRefs = assertJsonOk(
        await sb.c80(["refs", "crates/core/src/lib.rs::linked_unused", "--root", sb.ws, "--json"]),
        "refs",
        "3B control linked_unused [refs]",
      );
      assert.strictEqual(canon(ctrlRefs.file), coreLibAbs, "3B control [refs]: file");
      assert.strictEqual(ctrlRefs.line, 1, "3B control [refs]: line");
      assert.strictEqual(ctrlRefs.totalWorkspaceRefs, 0, "3B control [refs]: totalWorkspaceRefs");
      assert.strictEqual(ctrlRefs.provenZero, true, "3B control [refs]: must preserve provenZero: true");
      assert.strictEqual(ctrlRefs.unverifiedReason, undefined, "3B control [refs]: no unverifiedReason");

      const ctrlCallers = assertJsonOk(
        await sb.c80(["callers", "crates/core/src/lib.rs::linked_unused", "--root", sb.ws, "--json"]),
        "callers",
        "3B control linked_unused [callers]",
      );
      assert.strictEqual(canon(ctrlCallers.file), coreLibAbs, "3B control [callers]: file");
      assert.strictEqual(ctrlCallers.line, 1, "3B control [callers]: line");
      assert.strictEqual(ctrlCallers.blastCount, 0, "3B control [callers]: blastCount");
      assert.strictEqual(ctrlCallers.provenZero, true, "3B control [callers]: must preserve provenZero: true");
      assert.strictEqual(ctrlCallers.unverifiedReason, undefined, "3B control [callers]: no unverifiedReason");
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 3B (Live Rust, no Cargo.toml): standalone .rs file without Cargo.toml never emits provenZero: true and prefixes unverifiedReason with rust-detached-file:",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("s3b-no-cargo", {
      "src/standalone.rs": [
        "pub fn lone() -> i32 { 1 }",
        "pub fn use_lone() -> i32 { lone() }",
        "",
      ].join("\n"),
    });

    try {
      const standaloneAbs = canon(path.join(sb.ws, "src/standalone.rs"));

      // refs JSON
      const r = assertJsonOk(
        await sb.c80(["refs", "src/standalone.rs::lone", "--root", sb.ws, "--json"]),
        "refs",
        "Fixture 3 no-Cargo.toml [refs json]",
      );
      assert.strictEqual(canon(r.file), standaloneAbs, "Fixture 3 [refs]: file");
      assert.strictEqual(r.line, 1, "Fixture 3 [refs]: line");
      assert.ok(r.definitionWindow, "Fixture 3 [refs]: definitionWindow preserved");
      assert.strictEqual(r.provenZero, false, "Fixture 3 [refs]: MUST NOT emit provenZero: true");
      assert.ok(
        typeof r.unverifiedReason === "string" && r.unverifiedReason.startsWith("rust-detached-file:"),
        `Fixture 3 [refs]: unverifiedReason must start with 'rust-detached-file:', got ${JSON.stringify(r.unverifiedReason)}`,
      );

      // refs text
      const rText = await sb.c80(["refs", "src/standalone.rs::lone", "--root", sb.ws]);
      assert.strictEqual(rText.status, 0, "Fixture 3 [refs text]: exit 0");
      assert.ok(
        rText.stdout.includes("unverified: rust-detached-file:"),
        `Fixture 3 [refs text]: expected 'unverified: rust-detached-file:', got:\n${rText.stdout}`,
      );
      assert.ok(!rText.stdout.includes("provenZero"), "Fixture 3 [refs text]: must never display provenZero");

      // callers JSON
      const c = assertJsonOk(
        await sb.c80(["callers", "src/standalone.rs::lone", "--root", sb.ws, "--json"]),
        "callers",
        "Fixture 3 no-Cargo.toml [callers json]",
      );
      assert.strictEqual(canon(c.file), standaloneAbs, "Fixture 3 [callers]: file");
      assert.strictEqual(c.line, 1, "Fixture 3 [callers]: line");
      assert.strictEqual(c.provenZero, false, "Fixture 3 [callers]: MUST NOT emit provenZero: true");
      assert.ok(
        typeof c.unverifiedReason === "string" && c.unverifiedReason.length > 0,
        "Fixture 3 [callers]: must emit non-empty unverifiedReason",
      );
      assert.ok(
        c.unverifiedReason.startsWith("rust-detached-file:") || /call-hierarchy/i.test(c.unverifiedReason),
        `Fixture 3 [callers]: unexpected unverifiedReason: ${JSON.stringify(c.unverifiedReason)}`,
      );
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 3B (Live Rust, root [workspace] + [package]): root package unused fn preserves provenZero: true while unlinked extra/loose.rs emits provenZero: false + rust-detached-file:",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("s3b-ws-plus-pkg", {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crates/sub"]',
        'resolver = "2"',
        "",
        "[package]",
        'name = "root_pkg"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "src/lib.rs": "pub fn root_pkg_unused() -> i32 { 42 }\n",
      "crates/sub/Cargo.toml": '[package]\nname = "sub_pkg"\nversion = "0.1.0"\nedition = "2021"\n',
      "crates/sub/src/lib.rs": "pub fn sub_fn() -> i32 { 1 }\n",
      "extra/loose.rs": [
        "pub fn loose_fn() -> i32 { 5 }",
        "pub fn call_loose() -> i32 { loose_fn() }",
        "",
      ].join("\n"),
    });

    try {
      // Root [package] function MUST remain provenZero: true.
      const rootRefs = assertJsonOk(
        await sb.c80(["refs", "src/lib.rs::root_pkg_unused", "--root", sb.ws, "--json"]),
        "refs",
        "root [workspace]+[package] control [refs]",
      );
      assert.strictEqual(rootRefs.provenZero, true, "root [package] fn must preserve provenZero: true in refs");
      assert.strictEqual(rootRefs.unverifiedReason, undefined, "root [package] fn refs must have no unverifiedReason");

      const rootCallers = assertJsonOk(
        await sb.c80(["callers", "src/lib.rs::root_pkg_unused", "--root", sb.ws, "--json"]),
        "callers",
        "root [workspace]+[package] control [callers]",
      );
      assert.strictEqual(rootCallers.provenZero, true, "root [package] fn must preserve provenZero: true in callers");
      assert.strictEqual(rootCallers.unverifiedReason, undefined, "root [package] fn callers must have no unverifiedReason");

      // Unlinked file outside src/ MUST emit provenZero: false + rust-detached-file:.
      const looseRefs = assertJsonOk(
        await sb.c80(["refs", "extra/loose.rs::loose_fn", "--root", sb.ws, "--json"]),
        "refs",
        "unlinked extra/loose.rs [refs]",
      );
      assert.strictEqual(looseRefs.provenZero, false, "unlinked extra/loose.rs must not emit provenZero: true");
      assert.ok(
        typeof looseRefs.unverifiedReason === "string" &&
          looseRefs.unverifiedReason.startsWith("rust-detached-file:"),
        `extra/loose.rs [refs]: expected rust-detached-file:, got ${JSON.stringify(looseRefs.unverifiedReason)}`,
      );
    } finally {
      await sb.cleanup();
    }
  },
);

// ===========================================================================
// Section 1: Carryover CLI contract checks (`P3c-F1` & `P3c-F2`/`P3c-F3`)
// ===========================================================================

test(
  "Section 1A (Live Rust, P3c-F1 via CLI): nested same-name file module with line-1 pub use and no trailing newline refuses nonexistent 1-hop barrel target while valid 2-hop target resolves with real callers",
  { skip: !HAS_RUST ? "rust-analyzer or cargo unavailable" : false },
  async () => {
    const sb = createSandbox("s1a-nested-reexport", {
      "Cargo.toml": '[package]\nname = "s1a_nested_reexport"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub mod real;",
        "pub mod alpha;",
        "pub mod barrel;",
        "",
        "pub fn use_valid_two_hop() -> i32 {",
        "    barrel::alpha::alpha::target_fn()",
        "}",
        "",
      ].join("\n"),
      "src/real.rs": "pub mod alpha { pub fn target_fn() -> i32 { 77 } }\n",
      "src/alpha/mod.rs": "pub mod alpha;\n",
      // No trailing newline — triggers the exact defIsFullFileModule boundary condition.
      "src/alpha/alpha.rs": "pub use crate::real::alpha;",
      "src/barrel.rs": "pub use crate::alpha::alpha;\n",
    });

    try {
      const realAbs = canon(path.join(sb.ws, "src/real.rs"));

      // Invalid 1-hop path MUST refuse exit 2 (not-found) across body, refs, and callers.
      for (const verb of ["body", "refs", "callers"]) {
        const badRes = await sb.c80([verb, "src/barrel.rs::alpha::target_fn", "--root", sb.ws, "--json"]);
        assertJsonError(badRes, verb, "not-found", `invalid 1-hop barrel::alpha::target_fn [${verb}]`);
      }

      // Valid 2-hop path MUST resolve to src/real.rs across body, refs, and callers and find use_valid_two_hop.
      const okBody = assertJsonOk(
        await sb.c80(["body", "src/barrel.rs::alpha::alpha::target_fn", "--root", sb.ws, "--json"]),
        "body",
        "valid 2-hop [body]",
      );
      assert.strictEqual(canon(okBody.file), realAbs, "valid 2-hop [body]: must resolve to src/real.rs");
      assert.ok(okBody.reexportedFrom, "valid 2-hop [body]: reexportedFrom must be populated");

      const okCallers = assertJsonOk(
        await sb.c80(["callers", "src/barrel.rs::alpha::alpha::target_fn", "--root", sb.ws, "--json"]),
        "callers",
        "valid 2-hop [callers]",
      );
      assert.strictEqual(canon(okCallers.file), realAbs, "valid 2-hop [callers]: must resolve to src/real.rs");
      assert.ok(okCallers.reexportedFrom, "valid 2-hop [callers]: reexportedFrom must be populated");
      assert.strictEqual(okCallers.provenZero, false, "valid 2-hop [callers]: provenZero");
      assert.ok(
        okCallers.callers.some((c) => c.name === "use_valid_two_hop"),
        `valid 2-hop [callers]: expected caller 'use_valid_two_hop', got ${JSON.stringify(okCallers.callers)}`,
      );
    } finally {
      await sb.cleanup();
    }
  },
);

test(
  "Section 1B (Live TS + Rust, P3c-F2/P3c-F3 via CLI): indented declarations with multi-line attributes/decorators containing internal blank lines or closing at column 0 preserve doc + opener in outline/body without leaking",
  async () => {
    const tsLines = [
      "function Tag(..._args: any[]): any { return (..._a: any[]) => () => {}; }",
      "export class Svc {",
      "  // Unrelated section header",
      "",
      "  /** Doc with internal blank and col-0 close */",
      "  @Tag(`line1",
      "",
      "line2`) handle() {",
      "    return 1;",
      "  }",
      "  nextSib() {",
      "    return 2;",
      "  }",
      "}",
      "",
    ];

    const sbTs = createSandbox(
      "s1b-ts-trivia",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            experimentalDecorators: true,
          },
        }),
        "svc.ts": tsLines.join("\n"),
      },
      { linkTs: true },
    );

    try {
      const tsOut = assertJsonOk(
        await sbTs.c80(["outline", "svc.ts", "--root", sbTs.ws, "--json"]),
        "outline",
        "TS [outline]",
      );
      const svcChildren = tsOut.symbols.find((s) => s.name === "Svc")?.children ?? [];
      const byName = Object.fromEntries(svcChildren.map((c) => [c.name, c]));
      assert.strictEqual(
        byName.handle?.doc,
        "Doc with internal blank and col-0 close",
        "TS outline: must preserve JSDoc across internal blank line + col-0 closing decorator",
      );
      assert.strictEqual(
        byName.nextSib?.doc,
        undefined,
        "TS outline: undocumented sibling must not steal JSDoc",
      );

      const handleBody = assertJsonOk(
        await sbTs.c80(["body", "svc.ts::Svc.handle", "--root", sbTs.ws, "--json"]),
        "body",
        "TS Svc.handle [body]",
      );
      assert.strictEqual(handleBody.startLine, 5, "TS body Svc.handle must start at JSDoc line 5");
      assert.ok(handleBody.body.includes("/** Doc with internal blank and col-0 close */"), "TS body: JSDoc preserved");
      assert.ok(handleBody.body.includes("@Tag(`line1"), "TS body: opening decorator preserved");
      assert.ok(!handleBody.body.includes("Unrelated section header"), "TS body: must not cross external blank line");

      const handleNoDoc = assertJsonOk(
        await sbTs.c80(["body", "svc.ts::Svc.handle", "--no-doc", "--root", sbTs.ws, "--json"]),
        "body",
        "TS Svc.handle [--no-doc]",
      );
      assert.strictEqual(handleNoDoc.startLine, 6, "TS body --no-doc Svc.handle must start at @Tag line 6");
      assert.ok(!handleNoDoc.body.includes("Doc with internal blank"), "TS --no-doc must strip JSDoc");
      assert.ok(handleNoDoc.body.includes("@Tag(`line1"), "TS --no-doc must keep opening decorator");

      const sibBody = assertJsonOk(
        await sbTs.c80(["body", "svc.ts::Svc.nextSib", "--root", sbTs.ws, "--json"]),
        "body",
        "TS Svc.nextSib [body]",
      );
      assert.strictEqual(sibBody.startLine, 11, "TS undocumented sibling must start at line 11");
    } finally {
      await sbTs.cleanup();
    }

    if (!HAS_RUST) return;

    const rsLines = [
      "pub mod wrap {",
      "    // Unrelated banner",
      "",
      "    /// Indented cfg doc",
      "    #[cfg(all(",
      "        unix,",
      "",
      '        not(target_os = "wasi")',
      "    ))] pub fn gated() -> i32 { 7 }",
      "    pub fn plain() -> i32 { 8 }",
      "}",
      "",
    ];

    const sbRs = createSandbox("s1b-rs-trivia", {
      "Cargo.toml": '[package]\nname = "s1b_rs_trivia"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": rsLines.join("\n"),
    });

    try {
      const rsOut = assertJsonOk(
        await sbRs.c80(["outline", "src/lib.rs", "--root", sbRs.ws, "--json"]),
        "outline",
        "Rust [outline]",
      );
      const wrapChildren = rsOut.symbols.find((s) => s.name === "wrap")?.children ?? [];
      const byName = Object.fromEntries(wrapChildren.map((c) => [c.name, c]));
      assert.strictEqual(byName.gated?.doc, "Indented cfg doc", "Rust outline: preserve doc across internal blank line");
      assert.strictEqual(byName.plain?.doc, undefined, "Rust outline: undocumented sibling must not steal doc");

      const gatedBody = assertJsonOk(
        await sbRs.c80(["body", "src/lib.rs::wrap::gated", "--root", sbRs.ws, "--json"]),
        "body",
        "Rust wrap::gated [body]",
      );
      assert.strictEqual(gatedBody.startLine, 4, "Rust body wrap::gated must start at doc line 4");
      assert.ok(gatedBody.body.includes("#[cfg(all("), "Rust body: opening #[cfg preserved");
      assert.ok(!gatedBody.body.includes("Unrelated banner"), "Rust body: must not cross external blank line");

      const gatedNoDoc = assertJsonOk(
        await sbRs.c80(["body", "src/lib.rs::wrap::gated", "--no-doc", "--root", sbRs.ws, "--json"]),
        "body",
        "Rust wrap::gated [--no-doc]",
      );
      assert.strictEqual(gatedNoDoc.startLine, 5, "Rust --no-doc wrap::gated must start at #[cfg line 5");
      assert.ok(!gatedNoDoc.body.includes("Indented cfg doc"), "Rust --no-doc must strip /// doc");
      assert.ok(gatedNoDoc.body.includes("#[cfg(all("), "Rust --no-doc must keep opening #[cfg");

      const plainBody = assertJsonOk(
        await sbRs.c80(["body", "src/lib.rs::wrap::plain", "--root", sbRs.ws, "--json"]),
        "body",
        "Rust wrap::plain [body]",
      );
      assert.strictEqual(plainBody.startLine, 10, "Rust undocumented sibling wrap::plain must start at line 10");
    } finally {
      await sbRs.cleanup();
    }
  },
);
