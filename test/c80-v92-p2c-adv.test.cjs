"use strict";

// Adversarial failing proof tests for session-v92 Phase 2 Loop 3 (`c80` v0.7.0).
// Every test below proves a real defect empirically against the Phase 2 Loop 3
// implementation (`dist/c80.cjs` and `src/cli/*`).
//
// Findings covered:
//   P2c-F1 [HIGH]   Section 5+3B: `isValidContainerAtDef` does not verify that
//                                 `atDef.target`'s leaf name matches `entry.origName`
//                                 when `!defAtFileOrigin`. For a re-exported
//                                 declarative-macro struct inside an inline `mod`
//                                 (`pub use crate::macro_mod::a::InnerPos;`), `atDef`
//                                 resolves the enclosing `mod a`, drops `InnerPos`
//                                 from `scopedSpec` (`"a::since"`), breaking Section 3B
//                                 `body barrel.rs::InnerPos::since` (`not-found`) AND
//                                 silently hijacking an unrelated same-name free fn
//                                 `clash::since` in `body`/`refs`/`callers` with
//                                 FALSE `provenZero: true`!
//   P2c-F2 [HIGH]   Section 5:    (a) `pub use crate::submod;` breaks in `refs`,
//                                 `callers`, and `body` whenever file module
//                                 `submod.rs` begins on line 1 with a same-name
//                                 `pub struct submod` or `pub mod submod`, because
//                                 `rust-analyzer` returns a non-zero file range
//                                 (`defIsZeroRangeOrigin === false`) so
//                                 `isValidContainerAtDef` accepts the top item and
//                                 hard-returns `not-found` instead of resolving
//                                 `memberSpec` in `submod.rs`.
//                                 (b) When 2-hop `definition()` returns line 1 col 0
//                                 of an intermediate `pub use` barrel (`mid.rs`),
//                                 `defIsReexportedModule` fires on `defAtFileOrigin`
//                                 and silently hijacks an unrelated `pub fn f()` in
//                                 `mid.rs` instead of following the 2-hop re-export!
//   P2c-F3 [HIGH]   Section 3A:   `stripTypeParams` unconditionally strips `[...]`,
//                                 erasing Rust slice/array target types (`[u8; 4]`,
//                                 `[u8]`, `[T]`, `[u8; N]`), corrupting
//                                 `containerAliasesFor` (`"ExtSliceTrait for"`, `"&"`)
//                                 and `c80 outline` `qualifiedName`, and causing
//                                 `not-found` in `body`, `callers`, and `refs` for
//                                 imported-trait impls on slices/arrays (both LSP
//                                 and wrapper-macro `cfg_not_wasip1!`).
//   P2c-F4 [MEDIUM] Section 5:    `inlineQualifiedSpecForFile` returns `undefined`
//                                 for relative `pub use` paths (`super::` or bare
//                                 relative from `mod.rs`) targeting a nested file
//                                 whose directory, file stem, and inline `mod` share
//                                 a name (`src/foo_dir/foo_dir.rs` -> `pub mod foo_dir`),
//                                 causing false `ambiguous-symbol` in Step B fallback.
//   P2c-F5 [MEDIUM] Section 3A:   `buildSynthNode` in `outlineCore.ts` drops attached
//                                 `///` doc comments on wrapper-macro items whose
//                                 multi-line attribute closes on the declaration line
//                                 (`#[cfg(all(\n...\n))] pub fn ...`), whereas normal
//                                 LSP `outline` preserves the exact same doc comment.
//
// Run: SKIP_LIVE=1 node --test test/c80-v92-p2c-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL, fileURLToPath } = require("node:url");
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
  "c80-v92-p2c-adv",
  [
    'export { inlineQualifiedSpecForFile } from "../src/cli/rustReexports";',
    'export { outlineWithExtractor } from "../src/cli/outlineCore";',
    'export { refsWithExtractor } from "../src/cli/refsCore";',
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
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v92p2cadv-${prefix}-`));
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
// White-box / unit proof tests (P2c-F2b, P2c-F3, P2c-F4, P2c-F5)
// ---------------------------------------------------------------------------

test("P2c-F2 [HIGH] (unit, Section 5): 2-hop definition() pointing to line 1 col 0 of an intermediate pub use barrel must follow the re-export instead of hijacking a sibling function in mid.rs", async () => {
  const dir = mkTmp("c80-p2cf2-unit-");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2cf2u"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/barrel.rs": "pub use crate::mid::Widget;\n",
    "src/mid.rs": "pub use crate::disambig::a::Widget;\npub fn f() -> u64 { 999 }\n",
    "src/disambig.rs": "pub mod a {\n  pub struct Widget;\n  impl Widget { pub fn f(&self) -> u64 { 1 } }\n}\n",
  });
  const barrel = canon(path.join(dir, "src/barrel.rs"));
  const mid = canon(path.join(dir, "src/mid.rs"));
  const disambig = canon(path.join(dir, "src/disambig.rs"));

  const mockEx = {
    async definition(cursor) {
      const f = canon(fileURLToPath(cursor.uri));
      if (f === barrel) {
        return {
          uri: pathToFileURL(mid).href,
          range: { startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 35 },
        };
      }
      if (f === mid) {
        return {
          uri: pathToFileURL(disambig).href,
          range: { startLine: 1, startCharacter: 13, endLine: 1, endCharacter: 19 },
        };
      }
      return undefined;
    },
    async documentSymbols(uri) {
      const f = canon(fileURLToPath(uri));
      if (f === mid) {
        return [
          {
            name: "f",
            kind: 12,
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 25 } },
            selectionRange: { start: { line: 1, character: 7 }, end: { line: 1, character: 8 } },
          },
        ];
      }
      if (f === disambig) {
        return [
          {
            name: "a",
            kind: 2,
            range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } },
            selectionRange: { start: { line: 0, character: 8 }, end: { line: 0, character: 9 } },
            children: [
              {
                name: "Widget",
                kind: 23,
                range: { start: { line: 1, character: 2 }, end: { line: 1, character: 20 } },
                selectionRange: { start: { line: 1, character: 13 }, end: { line: 1, character: 19 } },
              },
              {
                name: "impl Widget",
                kind: 19,
                range: { start: { line: 2, character: 2 }, end: { line: 2, character: 44 } },
                selectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 6 } },
                children: [
                  {
                    name: "f",
                    kind: 6,
                    range: { start: { line: 2, character: 16 }, end: { line: 2, character: 42 } },
                    selectionRange: { start: { line: 2, character: 23 }, end: { line: 2, character: 24 } },
                  },
                ],
              },
            ],
          },
        ];
      }
      return [];
    },
    async references() {
      return [];
    },
  };

  const res = await mod.refsWithExtractor(mockEx, {
    file: barrel,
    workspaceRoot: dir,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "Widget::f" },
  });
  assert.strictEqual(res.status, "ok", `2-hop Widget::f must resolve: ${JSON.stringify(res)}`);
  assert.strictEqual(
    res.result.file,
    disambig,
    `2-hop definition() at mid.rs(0,0) must not hijack mid.rs::f; got ${res.result.file}:${res.result.symbol}`,
  );
  assert.strictEqual(res.result.symbol, "a::Widget::f");
});

test("P2c-F3 [HIGH] (unit, Section 3A): containerAliasesFor must preserve Rust slice/array target types and trait aliases instead of stripping [...] into 'Trait for'", () => {
  const arr = mod.containerAliasesFor("impl<T> MyTrait for [u8; 4]");
  assert.ok(
    arr.aliases.includes("MyTrait"),
    `impl<T> MyTrait for [u8; 4] must include 'MyTrait' alias; got ${JSON.stringify(arr)}`,
  );
  assert.strictEqual(
    arr.primary.includes(" for"),
    false,
    `primary must not contain corrupted ' for' suffix; got ${JSON.stringify(arr)}`,
  );

  const slice = mod.containerAliasesFor("impl<T> MyTrait for [T]");
  assert.ok(
    slice.aliases.includes("MyTrait"),
    `impl<T> MyTrait for [T] must include 'MyTrait' alias; got ${JSON.stringify(slice)}`,
  );
  assert.strictEqual(
    slice.primary.includes(" for"),
    false,
    `primary must not contain corrupted ' for' suffix; got ${JSON.stringify(slice)}`,
  );

  const refSlice = mod.containerAliasesFor("impl<T> MyTrait for &[T]");
  assert.notStrictEqual(
    refSlice.primary,
    "&",
    `impl<T> MyTrait for &[T] must not strip [T] down to primary '&'; got ${JSON.stringify(refSlice)}`,
  );
});

test("P2c-F4 [MEDIUM] (unit, Section 5): inlineQualifiedSpecForFile & Step B sibling fallback must qualify same-name nested dir+file+inline mod under relative pub use", async () => {
  const dir = mkTmp("c80-p2cf4-unit-");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2cf4"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/foo_dir/mod.rs": "pub mod foo_dir;\npub mod child;\npub use foo_dir::foo_dir::W as ModW;\n",
    "src/foo_dir/child.rs": "pub use super::foo_dir::foo_dir::W;\n",
    "src/foo_dir/foo_dir.rs": [
      "pub mod foo_dir {",
      "    pub struct W { pub x: u64 }",
      "    impl W { pub fn f(&self) -> u64 { 1 } }",
      "}",
      "pub mod other {",
      "    pub struct W { pub x: u64 }",
      "    impl W { pub fn f(&self) -> u64 { 2 } }",
      "}",
      "",
    ].join("\n"),
  });

  const targetFile = canon(path.join(dir, "src/foo_dir/foo_dir.rs"));
  const childFile = canon(path.join(dir, "src/foo_dir/child.rs"));
  const modFile = canon(path.join(dir, "src/foo_dir/mod.rs"));

  assert.strictEqual(
    mod.inlineQualifiedSpecForFile(targetFile, ["super", "foo_dir", "foo_dir", "W"], "W::f", childFile),
    "foo_dir::W::f",
    "super::foo_dir::foo_dir::W from src/foo_dir/child.rs must qualify inline mod foo_dir::W::f",
  );
  assert.strictEqual(
    mod.inlineQualifiedSpecForFile(targetFile, ["foo_dir", "foo_dir", "W"], "W::f", modFile),
    "foo_dir::W::f",
    "foo_dir::foo_dir::W from src/foo_dir/mod.rs must qualify inline mod foo_dir::W::f",
  );

  // Step B fallback (no definition() hook) must resolve foo_dir::W::f unambiguously.
  const noDefEx = {
    async documentSymbols(uri) {
      if (canon(fileURLToPath(uri)) !== targetFile) return [];
      return [
        {
          name: "foo_dir",
          kind: 2,
          range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } },
          selectionRange: { start: { line: 0, character: 8 }, end: { line: 0, character: 15 } },
          children: [
            {
              name: "W",
              kind: 23,
              range: { start: { line: 1, character: 4 }, end: { line: 1, character: 31 } },
              selectionRange: { start: { line: 1, character: 15 }, end: { line: 1, character: 16 } },
            },
            {
              name: "impl W",
              kind: 19,
              range: { start: { line: 2, character: 4 }, end: { line: 2, character: 45 } },
              selectionRange: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
              children: [
                {
                  name: "f",
                  kind: 6,
                  range: { start: { line: 2, character: 13 }, end: { line: 2, character: 43 } },
                  selectionRange: { start: { line: 2, character: 20 }, end: { line: 2, character: 21 } },
                },
              ],
            },
          ],
        },
        {
          name: "other",
          kind: 2,
          range: { start: { line: 4, character: 0 }, end: { line: 7, character: 1 } },
          selectionRange: { start: { line: 4, character: 8 }, end: { line: 4, character: 13 } },
          children: [
            {
              name: "W",
              kind: 23,
              range: { start: { line: 5, character: 4 }, end: { line: 5, character: 31 } },
              selectionRange: { start: { line: 5, character: 15 }, end: { line: 5, character: 16 } },
            },
            {
              name: "impl W",
              kind: 19,
              range: { start: { line: 6, character: 4 }, end: { line: 6, character: 45 } },
              selectionRange: { start: { line: 6, character: 4 }, end: { line: 6, character: 8 } },
              children: [
                {
                  name: "f",
                  kind: 6,
                  range: { start: { line: 6, character: 13 }, end: { line: 6, character: 43 } },
                  selectionRange: { start: { line: 6, character: 20 }, end: { line: 6, character: 21 } },
                },
              ],
            },
          ],
        },
      ];
    },
    async references() {
      return [];
    },
  };

  const stepBRes = await mod.refsWithExtractor(noDefEx, {
    file: childFile,
    workspaceRoot: dir,
    languageId: "rust",
    target: { kind: "symbol", symbolSpec: "W::f" },
  });
  assert.strictEqual(stepBRes.status, "ok", `Step B must resolve foo_dir::W::f unambiguously: ${JSON.stringify(stepBRes)}`);
  assert.strictEqual(stepBRes.result.symbol, "foo_dir::W::f");
});

test("P2c-F5 [MEDIUM] (unit, Section 3A): wrapper-macro item with multi-line attribute closing on the declaration line must preserve attached /// doc comment in outline", async () => {
  const dir = mkTmp("c80-p2cf5-");
  const rsFile = path.join(dir, "src", "ml_attr.rs");
  writeFiles(dir, {
    "Cargo.toml": '[package]\nname = "p2cf5"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/ml_attr.rs": [
      "cfg_net! {",
      "    /// Wrapped doc above multi-line attr closing on fn line.",
      "    #[cfg(all(",
      "        unix,",
      '        not(target_os = "wasi")',
      "    ))] pub fn wrapped_multiline_attr() -> i32 { 3 }",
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
  const sym = out.result.symbols.find((s) => s.name === "wrapped_multiline_attr");
  assert.ok(sym, "wrapped_multiline_attr must appear in outline");
  assert.strictEqual(
    sym.doc,
    "Wrapped doc above multi-line attr closing on fn line.",
    `multi-line attribute closing on declaration line must preserve attached /// doc; got ${JSON.stringify(sym.doc)}`,
  );
});

// ---------------------------------------------------------------------------
// Live rust-analyzer proof tests (P2c-F1, P2c-F2, P2c-F3)
// ---------------------------------------------------------------------------

test("Live Rust Phase 2 Loop 3 adversarial proofs (P2c-F1, P2c-F2, P2c-F3)", { skip: !HAS_RUST }, async (t) => {
  const sb = makeSandbox("live", {
    "Cargo.toml": [
      "[package]",
      'name = "p2cadv"',
      'version = "0.1.0"',
      'edition = "2021"',
      "",
    ].join("\n"),
    "src/lib.rs": [
      "#[macro_export]",
      "macro_rules! cfg_not_wasip1 { ($($item:item)*) => { $($item)* }; }",
      "pub mod macro_mod;",
      "pub mod submod;",
      "pub mod submod_mod;",
      "pub mod barrel;",
      "pub mod traits;",
      "pub mod slice_imported;",
      "pub mod callers;",
      "",
    ].join("\n"),
    "src/macro_mod.rs": [
      "macro_rules! disk_start_pos {",
      "    ($name:ident) => {",
      "        pub struct $name(pub u64);",
      "        impl $name {",
      "            pub fn since(&self) -> u64 { self.0 }",
      "        }",
      "    };",
      "}",
      "pub mod a {",
      "    disk_start_pos! { InnerPos }",
      "}",
      "pub mod clash {",
      "    disk_start_pos! { ClashPos }",
      "    pub fn since() -> u64 { 999 }",
      "}",
      "",
    ].join("\n"),
    "src/submod.rs": [
      "#[allow(non_camel_case_types)]",
      "pub struct submod { pub x: u64 }",
      "pub fn item() -> u64 { 11 }",
      "",
    ].join("\n"),
    "src/submod_mod.rs": [
      "pub mod submod_mod { pub fn inner() -> u64 { 1 } }",
      "pub fn outer() -> u64 { 2 }",
      "",
    ].join("\n"),
    "src/barrel.rs": [
      "pub use crate::macro_mod::a::InnerPos;",
      "pub use crate::macro_mod::clash::ClashPos;",
      "pub use crate::submod;",
      "pub use crate::submod_mod;",
      "",
    ].join("\n"),
    "src/traits.rs": [
      "pub trait ExtSliceTrait {",
      "    fn ext_tag(&self) -> usize;",
      "}",
      "pub trait ExtWrappedTrait {",
      "    fn ext_wtag(&self) -> usize;",
      "}",
      "",
    ].join("\n"),
    "src/slice_imported.rs": [
      "use crate::traits::{ExtSliceTrait, ExtWrappedTrait};",
      "impl ExtSliceTrait for [u8; 4] {",
      "    fn ext_tag(&self) -> usize { 4 }",
      "}",
      "impl<T> ExtWrappedTrait for [T] {",
      "    cfg_not_wasip1! {",
      "        fn ext_wtag(&self) -> usize { self.len() }",
      "    }",
      "}",
      "",
    ].join("\n"),
    "src/callers.rs": [
      "use crate::barrel::{ClashPos, InnerPos, submod, submod_mod};",
      "use crate::traits::{ExtSliceTrait, ExtWrappedTrait};",
      "pub fn exercise(a: &[u8; 4], s: &[u8]) -> u64 {",
      "    let ip = InnerPos(1);",
      "    let cp = ClashPos(2);",
      "    let sm = submod::submod { x: 3 };",
      "    ip.since() + cp.since() + sm.x + submod::item() + submod_mod::outer() + (a.ext_tag() + s.ext_wtag()) as u64",
      "}",
      "",
    ].join("\n"),
  });

  try {
    await t.test("P2c-F1 [HIGH] (Section 5+3B): re-exported macro-declared struct inside inline mod must resolve macro-generated method in body and never hijack unrelated same-name free fn clash::since", async () => {
      // 1. body barrel.rs::InnerPos::since must resolve macro_rules! disk_start_pos with macroGenerated metadata.
      const innerBody = await sb.c80(["body", "src/barrel.rs::InnerPos::since", "--json"]);
      assert.strictEqual(
        innerBody.status,
        0,
        `c80 body src/barrel.rs::InnerPos::since must resolve via Section 3B through barrel: ${innerBody.stdout}`,
      );
      assert.strictEqual(innerBody.json?.result?.kind, "macro");
      assert.strictEqual(innerBody.json?.result?.macroGenerated?.macroName, "disk_start_pos");

      // 2. body barrel.rs::ClashPos::since must NOT silently hijack unrelated free fn `clash::since` (L14)!
      const clashBody = await sb.c80(["body", "src/barrel.rs::ClashPos::since", "--json"]);
      assert.strictEqual(clashBody.status, 0, clashBody.stdout);
      assert.strictEqual(
        clashBody.json?.result?.kind,
        "macro",
        `body ClashPos::since must return macro_rules! disk_start_pos, NOT hijacked free fn clash::since: ${clashBody.stdout}`,
      );
      assert.notStrictEqual(clashBody.json?.result?.symbol, "clash::since");

      // 3. refs & callers on ClashPos::since must NEVER hijack unrelated `clash::since` with false provenZero: true!
      for (const verb of ["refs", "callers"]) {
        const res = await sb.c80([verb, "src/barrel.rs::ClashPos::since", "--json"]);
        if (res.status === 0) {
          assert.notStrictEqual(
            res.json?.result?.symbol,
            "clash::since",
            `c80 ${verb} barrel.rs::ClashPos::since silently hijacked unrelated free fn clash::since (provenZero=${res.json?.result?.provenZero}): ${res.stdout}`,
          );
        }
      }
    });

    await t.test("P2c-F2 [HIGH] (Section 5): pub use crate::submod must resolve module members in refs, callers, and body even when line 1 defines a same-name struct or inline mod", async () => {
      for (const verb of ["refs", "callers", "body"]) {
        const res = await sb.c80([verb, "src/barrel.rs::submod::item", "--json"]);
        assert.strictEqual(
          res.status,
          0,
          `c80 ${verb} src/barrel.rs::submod::item must resolve submod.rs::item: ${res.stdout}`,
        );
        assert.strictEqual(res.json?.result?.symbol, "item");

        const modRes = await sb.c80([verb, "src/barrel.rs::submod_mod::outer", "--json"]);
        assert.strictEqual(
          modRes.status,
          0,
          `c80 ${verb} src/barrel.rs::submod_mod::outer must resolve submod_mod.rs::outer: ${modRes.stdout}`,
        );
        assert.strictEqual(modRes.json?.result?.symbol, "outer");
      }

      const fieldRes = await sb.c80(["refs", "src/barrel.rs::submod::submod::x", "--json"]);
      assert.strictEqual(
        fieldRes.status,
        0,
        `c80 refs src/barrel.rs::submod::submod::x must resolve struct field x: ${fieldRes.stdout}`,
      );
      assert.strictEqual(fieldRes.json?.result?.symbol, "submod::x");
    });

    await t.test("P2c-F3 [HIGH] (Section 3A): imported-trait impls for [u8; 4] and [T] (including wrapper-macro methods) must have clean outline qualifiedNames and resolve in body, callers, and refs", async () => {
      const outlineRes = await sb.c80(["outline", "src/slice_imported.rs", "--json"]);
      assert.strictEqual(outlineRes.status, 0, outlineRes.stdout);
      const syms = outlineRes.json?.result?.symbols || [];
      const arrImpl = syms.find((s) => s.kind === "impl" && s.name.includes("ExtSliceTrait"));
      const sliceImpl = syms.find((s) => s.kind === "impl" && s.name.includes("ExtWrappedTrait"));
      assert.ok(arrImpl && sliceImpl, `expected both impls in outline: ${outlineRes.stdout}`);
      assert.strictEqual(
        arrImpl.children?.[0]?.qualifiedName?.includes(" for::"),
        false,
        `outline qualifiedName must not be corrupted with ' for::': ${JSON.stringify(arrImpl.children)}`,
      );
      assert.strictEqual(
        sliceImpl.children?.[0]?.qualifiedName?.includes(" for::"),
        false,
        `wrapped outline qualifiedName must not be corrupted with ' for::': ${JSON.stringify(sliceImpl.children)}`,
      );

      for (const verb of ["body", "callers", "refs"]) {
        const arrRes = await sb.c80([verb, "src/slice_imported.rs::ExtSliceTrait::ext_tag", "--json"]);
        assert.strictEqual(
          arrRes.status,
          0,
          `c80 ${verb} src/slice_imported.rs::ExtSliceTrait::ext_tag must succeed: ${arrRes.stdout}`,
        );
      }
      for (const verb of ["body", "callers"]) {
        const wrapRes = await sb.c80([verb, "src/slice_imported.rs::ExtWrappedTrait::ext_wtag", "--json"]);
        assert.strictEqual(
          wrapRes.status,
          0,
          `c80 ${verb} src/slice_imported.rs::ExtWrappedTrait::ext_wtag must succeed: ${wrapRes.stdout}`,
        );
      }
    });
  } finally {
    await stopAndCleanSandbox(sb);
  }
});
