"use strict";

// Adversarial Reviewer Tests for Session 4H (`c80` v0.7.2) Phase 2 Loop 2 (Sections 2A-2D).
//
// Part 1: Empirical failing reproducers for Phase 2 Loop 2 findings (P2b-F1 .. P2b-F4).
// Part 2: Adversarial verification controls across Sections 2A, 2B, 2C, and 2D.
//
// Run: node --test test/c80-v94-p2b-adv.test.cjs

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
const PATH_WITH_BIN = process.env.PATH ? `${NODE_BIN}${path.delimiter}${process.env.PATH}` : NODE_BIN;
const AGENT_ID = "v94-p2-l2-adv";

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
const HAS_GO = hasBinary("go") && hasBinary("gopls");
const IS_NON_ROOT_POSIX =
  process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0);

// Bundle CLI modules into a disposable temp dir (zero repo mutations).
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p2b-adv-mod-"));
const bundleOutfile = path.join(bundleDir, "adv.cjs");
esbuild.buildSync({
  stdin: {
    contents: [
      'export * as addressing from "./src/cli/addressing";',
      'export * as bodyCore from "./src/cli/bodyCore";',
      'export * as callersCore from "./src/cli/callersCore";',
      'export * as findCore from "./src/cli/findCore";',
      'export * as importsSlice from "./src/cli/importsSlice";',
      'export * as outlineCore from "./src/cli/outlineCore";',
      'export * as refsCore from "./src/cli/refsCore";',
      'export * as shapeCore from "./src/cli/shapeCore";',
      'export * as bodyCmd from "./src/cli/commands/body";',
      'export * as outlineCmd from "./src/cli/commands/outline";',
      'export * as shapeCmd from "./src/cli/commands/shape";',
      'export * as verifyCmd from "./src/cli/commands/verify";',
    ].join("\n"),
    resolveDir: REPO_ROOT,
    loader: "ts",
  },
  bundle: true,
  outfile: bundleOutfile,
  format: "cjs",
  platform: "node",
});
const mod = require(bundleOutfile);

const activeSandboxes = new Set();
const trackedPids = new Set();
const tempDirs = new Set([bundleDir]);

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
  const linkPath = path.join(nm, "typescript");
  if (!fs.existsSync(linkPath)) {
    fs.symlinkSync(
      TYPESCRIPT_DIR,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
  }
}

function minimalTsConfig(include = ["src/**/*.ts"]) {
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
        include,
      },
      null,
      2,
    ) + "\n"
  );
}

function minimalCargoToml(name) {
  return `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;
}

function generateCargoLockOffline(manifestDir) {
  const res = spawnSync("cargo", ["generate-lockfile", "--offline"], {
    cwd: manifestDir,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.strictEqual(res.status, 0, `cargo generate-lockfile failed: ${res.stderr}`);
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
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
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
        reject(new Error(`c80 ${args.join(" ")} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      let json = null;
      let parseError;
      if (args.includes("--json")) {
        const trimmed = stdout.trim();
        try {
          json = JSON.parse(trimmed);
        } catch (err) {
          parseError = err;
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
  const psEntries = listPsEntries();
  for (const e of psEntries) {
    if (e.pid === process.pid) continue;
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
  const { linkTs = false, rustLock = false, rustLockDirs = [] } = opts;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `c80v94p2b-adv-${prefix}-`));
  const runtimeDir = path.join(baseDir, "rt");
  const ws = path.join(baseDir, "ws");
  fs.mkdirSync(runtimeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  initGitRepo(ws);
  if (files && Object.keys(files).length > 0) writeFiles(ws, files);
  if (linkTs) linkTypeScript(ws);
  if (rustLock && HAS_RUST) generateCargoLockOffline(ws);
  for (const relDir of rustLockDirs) {
    if (HAS_RUST) generateCargoLockOffline(path.join(ws, relDir));
  }
  const sb = {
    baseDir: canon(baseDir),
    runtimeDir: canon(runtimeDir),
    ws: canon(ws),
    daemonPids: new Set(),
    childPids: new Set(),
  };
  activeSandboxes.add(sb);
  return sb;
}

async function stopSandbox(sb) {
  try {
    const st = await runC80(["status", "--json", "--root", sb.ws], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      timeoutMs: 15000,
    });
    if (st.json?.result?.pid) {
      sb.daemonPids.add(st.json.result.pid);
      trackedPids.add(st.json.result.pid);
    }
  } catch {
    // best effort
  }
  snapshotSandboxDaemons(sb);
  try {
    await runC80(["stop", "--json", "--root", sb.ws], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      timeoutMs: 20000,
    });
  } catch {
    // best effort
  }
  const allPids = new Set([...sb.daemonPids, ...sb.childPids]);
  let survivors = await waitPidsExit(allPids, 5000);
  if (survivors.length > 0) {
    for (const pid of survivors) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    await waitPidsExit(survivors, 2000);
  }
  // Verify no stray daemon/LSP references sb.runtimeDir
  const stray = listPsEntries().filter(
    (e) => e.pid !== process.pid && e.command.includes(sb.runtimeDir),
  );
  try {
    fs.rmSync(sb.baseDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  activeSandboxes.delete(sb);
  assert.strictEqual(
    survivors.length,
    0,
    `orphan daemon/LSP PIDs survived teardown: ${survivors.join(", ")}`,
  );
  assert.strictEqual(
    stray.length,
    0,
    `stray processes referencing ${sb.runtimeDir} survived teardown: ${JSON.stringify(stray)}`,
  );
}

async function withSandbox(prefix, files, opts, fn) {
  const sb = createSandbox(prefix, files, opts);
  try {
    return await fn(sb);
  } finally {
    await stopSandbox(sb);
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await stopSandbox(sb);
  }
  const survivors = await waitPidsExit(trackedPids, 4000);
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  assert.strictEqual(
    survivors.length,
    0,
    `tracked orphan PIDs survived suite teardown: ${survivors.join(", ")}`,
  );
});

// ===========================================================================
// PART 1: EMPIRICAL FAILING REPRODUCERS FOR PHASE 2 LOOP 2 FINDINGS
// ===========================================================================

test("P2b-F1 [Section 2D]: outlineWithExtractor & live Rust outline must NOT emit false inactiveCfgHint on files with active private symbols under --exported / directory mode", async (t) => {
  const internalSrc = [
    "fn private_helper(x: i32) -> i32 {",
    "    x + 1",
    "}",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::*;",
    "",
    "    #[test]",
    "    fn works() {",
    "        assert_eq!(private_helper(1), 2);",
    "    }",
    "}",
    "",
  ].join("\n");

  await t.test("P2b-F1a [Unit]: outlineWithExtractor(exportedOnly: true) must NOT claim '0 active symbols' when active private items exist", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "c80v94p2b-f1a-"));
    tempDirs.add(tmpDir);
    const rsPath = path.join(tmpDir, "internal.rs");
    fs.writeFileSync(rsPath, internalSrc, "utf8");

    const fakeExtractor = {
      documentSymbols: async () => [
        {
          name: "private_helper",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
          selectionRange: { start: { line: 0, character: 3 }, end: { line: 0, character: 17 } },
        },
        {
          name: "tests",
          kind: 2,
          range: { start: { line: 5, character: 0 }, end: { line: 12, character: 1 } },
          selectionRange: { start: { line: 5, character: 4 }, end: { line: 5, character: 9 } },
        },
      ],
    };

    const out = await mod.outlineCore.outlineWithExtractor(fakeExtractor, {
      file: rsPath,
      languageId: "rust",
      exportedOnly: true,
      depth: 1,
      budget: 2000,
    });
    assert.strictEqual(out.status, "ok");
    assert.deepStrictEqual(out.result.symbols, [], "no exported symbols in internal.rs");
    assert.strictEqual(
      out.result.inactiveCfgHint,
      undefined,
      `P2b-F1a: file has 2 active private symbols (only hidden by --exported), so inactiveCfgHint MUST NOT be true; got ${JSON.stringify(out.result)}`,
    );
    const compactLine = mod.outlineCore.formatCompactDirectoryOutlineLine(out.result, tmpDir, {
      exportedOnly: true,
    });
    assert.ok(
      compactLine.includes("(0 exported symbols)"),
      `P2b-F1a: compact directory summary should say '(0 exported symbols)', got: ${compactLine}`,
    );
  });

  await t.test("P2b-F1b [Live Rust E2E]: c80 outline --exported and directory mode c80 outline src/ must NOT falsely flag active internal.rs while still flagging truly inactive thumb.rs", async (st) => {
    if (!HAS_RUST) {
      st.skip("cargo / rust-analyzer unavailable");
      return;
    }
    const thumbSrc = [
      "cfg_if::cfg_if! {",
      '    if #[cfg(target_os = "none")] {',
      "        pub struct BareMetalTimer {",
      "            pub ticks: u64,",
      "        }",
      "    }",
      "}",
      "",
    ].join("\n");

    await withSandbox(
      "f1b-rust-outline",
      {
        "Cargo.toml": minimalCargoToml("f1b_crate"),
        "src/lib.rs": "mod internal;\npub mod thumb;\npub fn entry() -> i32 { 1 }\n",
        "src/internal.rs": internalSrc,
        "src/thumb.rs": thumbSrc,
      },
      { rustLock: true },
      async (sb) => {
        const exp = await runC80(["outline", "src/internal.rs", "--exported", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(exp.status, 0, exp.stdout + exp.stderr);
        assert.strictEqual(
          exp.json.result.inactiveCfgHint,
          undefined,
          `P2b-F1b: c80 outline src/internal.rs --exported must NOT set inactiveCfgHint on a file with active private symbols; got result=${JSON.stringify(exp.json.result)}, warnings=${JSON.stringify(exp.json.meta.warnings)}`,
        );
        assert.strictEqual(
          exp.json.meta.warnings.some((w) => w.includes("internal.rs")),
          false,
          `P2b-F1b: meta.warnings must NOT warn about internal.rs having 0 active symbols; got ${JSON.stringify(exp.json.meta.warnings)}`,
        );

        // Directory mode defaults to --exported --depth 1: thumb.rs MUST get hint, internal.rs MUST NOT!
        const dirRes = await runC80(["outline", "src", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(dirRes.status, 0, dirRes.stdout + dirRes.stderr);
        const byBase = new Map(dirRes.json.result.results.map((r) => [path.basename(r.file), r]));
        assert.strictEqual(byBase.get("thumb.rs")?.result?.inactiveCfgHint, true, "control: thumb.rs truly has 0 active symbols");
        assert.strictEqual(
          byBase.get("internal.rs")?.result?.inactiveCfgHint,
          undefined,
          `P2b-F1b: directory outline (default --exported) must NOT falsely flag internal.rs as inactiveCfgHint; got ${JSON.stringify(byBase.get("internal.rs"))}`,
        );
      },
    );
  });
});

test("P2b-F2 [Section 2D, Live E2E]: cross-language and cross-project inline c80 shape batches must report each item's own languageId and projectRoot on not-found / ambiguous", async (t) => {
  await t.test("P2b-F2a [Live TS + Rust E2E]: Rust not-found & ambiguous in a TS+Rust inline batch must NOT report 'typescript' or TS projectRoot", async (st) => {
    if (!HAS_RUST) {
      st.skip("cargo / rust-analyzer unavailable");
      return;
    }
    await withSandbox(
      "f2a-mixed-shape",
      {
        "package.json": JSON.stringify({ name: "f2a-ts", version: "1.0.0" }) + "\n",
        "tsconfig.json": minimalTsConfig(["src/**/*.ts"]),
        "src/a.ts": "export interface TsAlpha { id: number; }\n",
        "crate_rs/Cargo.toml": minimalCargoToml("f2a_rs"),
        "crate_rs/src/lib.rs": [
          "pub mod m1 { pub struct DupRust { pub a: i32 } }",
          "pub mod m2 { pub struct DupRust { pub b: i32 } }",
          "pub struct RsOk { pub ok: bool }",
          "",
        ].join("\n"),
      },
      { linkTs: true, rustLockDirs: ["crate_rs"] },
      async (sb) => {
        const res = await runC80(
          [
            "shape",
            "src/a.ts::TsAlpha",
            "crate_rs/src/lib.rs::MissingRust",
            "crate_rs/src/lib.rs::DupRust",
            "--json",
          ],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assert.strictEqual(res.status, 0, res.stdout + res.stderr);
        const items = res.json.result.results;
        assert.strictEqual(items[0].ok, true);
        assert.strictEqual(items[1].ok, false);
        assert.strictEqual(items[1].error.code, "not-found");
        assert.ok(
          items[1].error.message.includes("rust") && items[1].error.message.includes("crate_rs"),
          `P2b-F2a: Rust not-found item must attribute language 'rust' and crate_rs projectRoot, got: ${items[1].error.message}`,
        );
        assert.strictEqual(items[2].ok, false);
        assert.strictEqual(items[2].error.code, "ambiguous-symbol");
        assert.strictEqual(
          items[2].error.details.languageId,
          "rust",
          `P2b-F2a: Rust ambiguous item must report details.languageId === 'rust', got: ${JSON.stringify(items[2].error)}`,
        );
        assert.ok(
          items[2].error.message.includes("rust"),
          `P2b-F2a: Rust ambiguous message must say 'rust', got: ${items[2].error.message}`,
        );
      },
    );
  });

  await t.test("P2b-F2b [Live multi-package TS E2E]: pkgB missing type in cross-project inline batch must attribute pkgB projectRoot, not pkgA", async () => {
    await withSandbox(
      "f2b-multi-pkg",
      {
        "pkgA/package.json": JSON.stringify({ name: "pkg-a", version: "1.0.0" }) + "\n",
        "pkgA/tsconfig.json": minimalTsConfig(["src/**/*.ts"]),
        "pkgA/src/a.ts": "export interface Alpha { x: number; }\n",
        "pkgB/package.json": JSON.stringify({ name: "pkg-b", version: "1.0.0" }) + "\n",
        "pkgB/tsconfig.json": minimalTsConfig(["src/**/*.ts"]),
        "pkgB/src/b.ts": "export interface Beta { y: string; }\n",
      },
      { linkTs: false },
      async (sb) => {
        linkTypeScript(path.join(sb.ws, "pkgA"));
        linkTypeScript(path.join(sb.ws, "pkgB"));
        const res = await runC80(
          ["shape", "pkgA/src/a.ts::Alpha", "pkgB/src/b.ts::MissingBeta", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir },
        );
        assert.strictEqual(res.status, 0, res.stdout + res.stderr);
        const miss = res.json.result.results[1];
        assert.strictEqual(miss.ok, false);
        assert.strictEqual(miss.error.code, "not-found");
        assert.ok(
          miss.error.message.includes("pkgB"),
          `P2b-F2b: pkgB missing type must report pkgB projectRoot (not pkgA), got: ${miss.error.message}`,
        );
      },
    );
  });
});

test("P2b-F3 [Section 2A]: applyBodyBudget must NOT overflow maxBytes or BODY_SHELL_SAFE_BYTES (9,500 B) when --max-lines truncation is combined with --with-imports (or near ceiling without imports)", async (t) => {
  const longRelPath = "crates/celeriant_core/src/shard/sequencer_state_machine.ts";
  const importsText = Array.from({ length: 40 }, (_, i) => `import { helper_${i} } from "./helper_${i}";`).join("\n");

  function makeMaxLinesResult(targetBodyOnlyBytes, withImports) {
    const lines = ["export function bigHandler(): number {", "  let acc = 0;"];
    for (let i = 0; i < 120; i++) {
      lines.push(
        `  acc += ${String(i).padStart(3, "0")} * 7; // deterministic padding payload segment ${String(i).padStart(3, "0")}`,
      );
    }
    const base = {
      symbol: "bigHandler",
      kind: "function",
      file: `/ws/${longRelPath}`,
      languageId: "typescript",
      startLine: 50,
      endLine: 50 + lines.length - 1,
      defLine: 50,
      totalSymbolLines: 500, // strictly greater than shown lines -> --max-lines truncated!
      truncated: true,
      truncatedBy: "max-lines",
      body: lines.join("\n"),
    };
    while (lines.length > 5) {
      const candidate = {
        ...base,
        endLine: 50 + lines.length - 1,
        body: lines.join("\n"),
      };
      // Measure body+header WITHOUT footer (raw bodyOnly fit check)
      const header = `${candidate.symbol} (${candidate.kind}, ${candidate.languageId}) in ${longRelPath}:${candidate.startLine}-${candidate.endLine}`;
      const width = String(candidate.endLine).length;
      const bodyFormatted = lines.map((l, idx) => `${String(50 + idx).padStart(width, " ")} | ${l}`).join("\n");
      const rawNoFooterBytes = Buffer.byteLength(`${header}\n${bodyFormatted}`, "utf8");
      if (rawNoFooterBytes <= targetBodyOnlyBytes) {
        const deficit = targetBodyOnlyBytes - rawNoFooterBytes;
        if (deficit > 0) {
          lines[lines.length - 1] += "x".repeat(deficit);
        }
        const exact = {
          ...candidate,
          body: lines.join("\n"),
        };
        return withImports
          ? { ...exact, imports: { startLine: 1, endLine: 40, text: importsText } }
          : exact;
      }
      lines.pop();
    }
    throw new Error("fixture failed to converge");
  }

  await t.test("P2b-F3a1: --max-lines + --with-imports partial-imports path overflows BODY_SHELL_SAFE_BYTES (9,500 B)", () => {
    // Leave 220 B headroom so partial imports fit under 78 B reserve,
    // but formatBodyText emits the ~235 B `showing N of 500 lines` footer -> exceeds 9,500 B!
    const partialFixture = makeMaxLinesResult(9280, true);
    const partialOut = mod.bodyCore.applyBodyBudget(partialFixture, 2375, { headerPath: longRelPath });
    const partialRendered = mod.bodyCore.formatBodyText(partialOut, "/ws");
    const partialBytes = Buffer.byteLength(partialRendered, "utf8");
    assert.ok(
      partialBytes <= 9500,
      `P2b-F3a1 (partial-imports): rendered output overflowed BODY_SHELL_SAFE_BYTES (9,500 B) by ${partialBytes - 9500} B (got ${partialBytes} B):\n--- tail ---\n${partialRendered.slice(-360)}`,
    );
  });

  await t.test("P2b-F3a2: --max-lines + --with-imports omitted-imports path (strictMaxBytes) overflows maxBytes / BODY_SHELL_SAFE_BYTES (9,500 B)", () => {
    // Leave 85 B headroom so omitted-imports check passes under 72 B reserve,
    // then formatBodyText emits ~235 B body footer -> exceeds 9,500 B!
    const omittedFixture = makeMaxLinesResult(9415, true);
    const omittedOut = mod.bodyCore.applyBodyBudget(omittedFixture, 2375, {
      headerPath: longRelPath,
      strictMaxBytes: true,
    });
    const omittedRendered = mod.bodyCore.formatBodyText(omittedOut, "/ws");
    const omittedBytes = Buffer.byteLength(omittedRendered, "utf8");
    assert.ok(
      omittedBytes <= 9500,
      `P2b-F3a2 (omitted-imports strictMaxBytes): rendered output overflowed maxBytes=9500 by ${omittedBytes - 9500} B (got ${omittedBytes} B):\n--- tail ---\n${omittedRendered.slice(-360)}`,
    );
  });

  await t.test("P2b-F3b: --max-lines without imports near ceiling overflows BODY_SHELL_SAFE_BYTES (9,500 B) and strictMaxBytes", () => {
    const noImpFixture = makeMaxLinesResult(9490, false);
    const out = mod.bodyCore.applyBodyBudget(noImpFixture, 2375, {
      headerPath: longRelPath,
      strictMaxBytes: true,
    });
    const rendered = mod.bodyCore.formatBodyText(out, "/ws");
    const bytes = Buffer.byteLength(rendered, "utf8");
    assert.ok(
      bytes <= 9500,
      `P2b-F3b (--max-lines without imports): rendered output overflowed maxBytes=9500 by ${bytes - 9500} B (got ${bytes} B):\n--- tail ---\n${rendered.slice(-260)}`,
    );
  });
});

test("P2b-F4 [Section 2B]: plain blank-line-separated TS file header /** ... */ (without @fileoverview) should match TS-with-import and Python # banner symmetry while keeping contiguous JSDoc and Rust /** excluded", async (t) => {
  const { extractFileHeaderSlice } = mod.importsSlice;

  const tsPlainHeaderNoImport = [
    "/**",
    " * Core shard routing helpers.",
    " */",
    "",
    "export function route(id: number): number {",
    "  return id + 1;",
    "}",
    "",
  ].join("\n");

  const tsPlainHeaderWithImport = [
    "/**",
    " * Core shard routing helpers.",
    " */",
    "",
    'import * as path from "path";',
    "",
    "export function route(p: string): string {",
    "  return path.basename(p);",
    "}",
    "",
  ].join("\n");

  const tsContiguousJsdoc = [
    "/**",
    " * Doc for route.",
    " */",
    "export function route(id: number): number {",
    "  return id + 1;",
    "}",
    "",
  ].join("\n");

  const pyBlankSeparatedBanner = [
    "# Core shard routing helpers.",
    "",
    "def route(x: int) -> int:",
    "    return x + 1",
    "",
  ].join("\n");

  const rustBlankSeparatedOuterBlockDoc = [
    "/**",
    " * Outer doc in Rust attaches across blank lines.",
    " */",
    "",
    "pub fn route(x: i32) -> i32 {",
    "    x + 1",
    "}",
    "",
  ].join("\n");

  // Controls proving the asymmetry:
  // 1) Same plain TS /** header WITH an import below SUCCEEDS:
  const withImp = extractFileHeaderSlice(tsPlainHeaderWithImport, "typescript", 1);
  assert.ok(withImp !== undefined && withImp.startLine === 1 && withImp.endLine === 5, "with-import control passes");
  // 2) Python blank-separated # banner without any tag SUCCEEDS:
  const pyRes = extractFileHeaderSlice(pyBlankSeparatedBanner, "python", 1);
  assert.ok(pyRes !== undefined && pyRes.startLine === 1 && pyRes.endLine === 1, "Python banner control passes");
  // 3) Contiguous TS JSDoc stays excluded:
  assert.strictEqual(extractFileHeaderSlice(tsContiguousJsdoc, "typescript", 1), undefined, "contiguous TS JSDoc stays excluded");
  // 4) Rust outer block doc /** ... */ stays excluded:
  assert.strictEqual(extractFileHeaderSlice(rustBlankSeparatedOuterBlockDoc, "rust", 1), undefined, "Rust outer /** doc stays excluded");

  // Reproducer: plain blank-line-separated TS /** header WITHOUT import currently fails due to TS_FILE_JSDOC_TAG_RE!
  await t.test("P2b-F4a [Unit]: extractFileHeaderSlice on plain blank-line-separated TS /** ... */ without @fileoverview", () => {
    const noImp = extractFileHeaderSlice(tsPlainHeaderNoImport, "typescript", 1);
    assert.ok(
      noImp !== undefined && noImp.startLine === 1 && noImp.endLine === 3,
      `P2b-F4a: plain blank-line-separated TS file header /** ... */ (matching src/cli/*.ts style) returned ${JSON.stringify(noImp)} instead of lines 1..3 due to TS_FILE_JSDOC_TAG_RE`,
    );
  });

  await t.test("P2b-F4b [Live TS E2E]: c80 body src/plain_header.ts:1 extracts header while src/contiguous.ts:1 resolves route", async () => {
    await withSandbox(
      "f4b-ts-header",
      {
        "package.json": JSON.stringify({ name: "f4b-ts", version: "1.0.0" }) + "\n",
        "tsconfig.json": minimalTsConfig(["src/**/*.ts"]),
        "src/plain_header.ts": tsPlainHeaderNoImport,
        "src/contiguous.ts": tsContiguousJsdoc,
      },
      { linkTs: true },
      async (sb) => {
        const cont = await runC80(["body", "src/contiguous.ts:2", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(cont.status, 0, cont.stdout + cont.stderr);
        assert.strictEqual(cont.json.result.symbol, "route", "control: contiguous JSDoc resolves route");

        const plain = await runC80(["body", "src/plain_header.ts:2", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(
          plain.status,
          0,
          `P2b-F4b: live c80 body src/plain_header.ts:2 returned exit ${plain.status} (${plain.stdout}) instead of kind 'header'`,
        );
        assert.strictEqual(plain.json.result.kind, "header");
        assert.strictEqual(plain.json.result.symbol, "<header>");
      },
    );
  });
});

// ===========================================================================
// PART 2: ADVERSARIAL CONTROLS (VERIFIED INVARIANTS THAT MUST PASS)
// ===========================================================================

test("Control 1 [Section 2A]: applyBodyBudget multi-variant tight ceiling, raw mode, and centered oversized header stay <= 9,500 B with zero '--budget 0'", () => {
  // 1) Multi-variant Rust #[cfg] near 9,500 B ceiling with imports -> must stay <= 9,500 B
  const makeVarBody = (tag, n) => {
    const lines = [`#[cfg(${tag})]`, `pub fn work_${tag}() -> i32 {`, "    let mut acc = 0;"];
    for (let i = 0; i < n; i++) {
      lines.push(`    acc += ${String(i).padStart(3, "0")} * 5; // variant ${tag} payload line ${String(i).padStart(3, "0")}`);
    }
    lines.push("    acc", "}");
    return lines.join("\n");
  };
  const v1Body = makeVarBody("unix", 55);
  const v2Body = makeVarBody("windows", 55);
  const v1Lines = v1Body.split("\n").length;
  const v2Lines = v2Body.split("\n").length;
  const variantsRes = {
    symbol: "work",
    kind: "function",
    file: "/ws/src/os_work.rs",
    languageId: "rust",
    startLine: 10,
    endLine: 10 + v1Lines - 1,
    defLine: 11,
    totalSymbolLines: v1Lines,
    truncated: false,
    body: v1Body,
    totalVariants: 2,
    variants: [
      {
        cfg: "#[cfg(unix)]",
        startLine: 10,
        endLine: 10 + v1Lines - 1,
        defLine: 11,
        totalSymbolLines: v1Lines,
        truncated: false,
        body: v1Body,
      },
      {
        cfg: "#[cfg(windows)]",
        startLine: 200,
        endLine: 200 + v2Lines - 1,
        defLine: 201,
        totalSymbolLines: v2Lines,
        truncated: false,
        body: v2Body,
      },
    ],
    imports: {
      startLine: 1,
      endLine: 8,
      text: Array.from({ length: 8 }, (_, i) => `use std::io::Result as R${i};`).join("\n"),
    },
  };
  const varBudgeted = mod.bodyCore.applyBodyBudget(variantsRes, 2200, { headerPath: "src/os_work.rs" });
  const varRendered = mod.bodyCore.formatBodyText(varBudgeted, "/ws");
  assert.ok(Buffer.byteLength(varRendered, "utf8") <= 9500, `multi-variant rendered ${Buffer.byteLength(varRendered, "utf8")} B`);
  assert.strictEqual(varRendered.includes("--budget 0"), false, varRendered);

  // 2) Oversized 220-line file header centered at L150 under default budget (both numbered and --raw)
  const bigHeaderLines = Array.from(
    { length: 220 },
    (_, i) => `//! Crate doc header line ${String(i + 1).padStart(3, "0")}: architecture notes and invariants for subsystem ${i}.`,
  );
  const bigHeaderRes = {
    symbol: "<header>",
    kind: "header",
    file: "/ws/src/lib.rs",
    languageId: "rust",
    startLine: 1,
    endLine: 220,
    defLine: 1,
    totalSymbolLines: 220,
    truncated: false,
    body: bigHeaderLines.join("\n"),
  };
  for (const raw of [false, true]) {
    const out = mod.bodyCore.applyBodyBudget(bigHeaderRes, 2200, {
      headerPath: "src/lib.rs",
      anchorLine: 150,
      raw,
    });
    const text = mod.bodyCore.formatBodyText(out, "/ws", { raw });
    assert.ok(Buffer.byteLength(text, "utf8") <= 9500, `raw=${raw} overflowed 9500 B`);
    assert.strictEqual(out.anchoredLine, 150, `raw=${raw} should center on L150`);
    assert.ok(out.startLine <= 150 && out.endLine >= 150, `raw=${raw} span must include L150`);
    assert.strictEqual(text.includes("--budget 0"), false, text);
  }
});

test("Control 2 [Section 2B, Live TS E2E]: batch c80 body with chmod 0o000 FILE alongside readable file isolates EACCES cleanly (no batch abort, not disguised as not-found)", async (t) => {
  if (!IS_NON_ROOT_POSIX) {
    t.skip("requires non-root POSIX for chmod 0o000 EACCES");
    return;
  }
  await withSandbox(
    "ctrl2-eacces-file",
    {
      "package.json": JSON.stringify({ name: "ctrl2", version: "1.0.0" }) + "\n",
      "tsconfig.json": minimalTsConfig(["src/**/*.ts"]),
      "src/secret.ts": "export function secret(): number { return 7; }\n",
      "src/good.ts": "export function good(): number { return 42; }\n",
    },
    { linkTs: true },
    async (sb) => {
      const secretPath = path.join(sb.ws, "src/secret.ts");
      fs.chmodSync(secretPath, 0o000);
      try {
        const res = await runC80(["body", "src/secret.ts:1", "src/good.ts::good", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(res.status, 0, `partial batch success should exit 0: ${res.stdout}\n${res.stderr}`);
        assert.strictEqual(res.json.result.batch, true);
        const [bad, ok] = res.json.result.results;
        assert.strictEqual(bad.ok, false);
        assert.notStrictEqual(bad.error.code, "not-found", "EACCES must NOT be disguised as not-found");
        assert.ok(/read failed \(EACCES\)/i.test(bad.error.message), `expected EACCES message, got: ${bad.error.message}`);
        assert.strictEqual(ok.ok, true);
        assert.strictEqual(ok.result.symbol, "good");
      } finally {
        fs.chmodSync(secretPath, 0o644);
      }
    },
  );
});

test("Control 3 [Section 2B]: extractFileHeaderSlice BOM, CRLF, context+maxLines, Rust extern crate/r#type, TS export type * as, C# namespace+using, Python shebang+coding", () => {
  const { extractFileHeaderSlice } = mod.importsSlice;

  // 1) UTF-8 BOM + CRLF in C# with file-scoped namespace followed by using and [assembly:]
  const csBomCrlf =
    "\uFEFF// License\r\n#nullable enable\r\n[assembly: System.Reflection.AssemblyTitle(\"Demo\")]\r\nnamespace App.Core;\r\nusing System;\r\n\r\n/// <summary>Doc</summary>\r\n[Serializable]\r\npublic class Foo {}\r\n";
  const csSlice = extractFileHeaderSlice(csBomCrlf, "csharp", 1);
  assert.ok(csSlice !== undefined);
  assert.strictEqual(csSlice.startLine, 1);
  assert.strictEqual(csSlice.endLine, 5);
  assert.strictEqual(csSlice.text.includes("/// <summary>"), false);
  assert.strictEqual(csSlice.text.includes("[Serializable]"), false);

  // 2) Rust pub(crate) extern crate + pub mod r#type; + stops before #[cfg(test)] mod tests {
  const rsSrc = [
    "#![doc = include_str!(\"../README.md\")]",
    "pub(crate) extern crate alloc;",
    "pub mod r#type;",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    #[test]",
    "    fn t() {}",
    "}",
    "",
  ].join("\n");
  const rsSlice = extractFileHeaderSlice(rsSrc, "rust", 1);
  assert.ok(rsSlice !== undefined && rsSlice.startLine === 1 && rsSlice.endLine === 3);
  assert.strictEqual(rsSlice.text.includes("#[cfg(test)]"), false);

  // 3) TS export type * as ns from + import with attributes + stops before expression string `"hello".length;`
  const tsSrc = [
    '"use strict";',
    'import data from "./data.json" with { type: "json" };',
    'export type * as Ns from "./ns";',
    "",
    '"hello".length;',
    "",
  ].join("\n");
  const tsSlice = extractFileHeaderSlice(tsSrc, "typescript", 1);
  assert.ok(tsSlice !== undefined && tsSlice.startLine === 1 && tsSlice.endLine === 3);
  assert.strictEqual(tsSlice.text.includes('"hello".length'), false);

  // 4) Python shebang + coding cookie + r""" docstring + context + maxLines centering
  const pySrc = [
    "#!/usr/bin/env python3",
    "# -*- coding: utf-8 -*-",
    'r"""Raw module doc.',
    "Line 2 of doc.",
    '"""',
    "import os",
    "import sys",
    "import math",
    "import json",
    "",
    "def main():",
    "    return 0",
    "",
  ].join("\n");
  const pySlice = extractFileHeaderSlice(pySrc, "python", 8, { maxLines: 4, context: 1 });
  assert.ok(pySlice !== undefined);
  assert.strictEqual(pySlice.truncated, true);
  assert.strictEqual(pySlice.anchoredLine, 8);
  assert.ok(pySlice.symbolStartLine <= 8 && pySlice.symbolEndLine >= 8);
  assert.strictEqual(pySlice.startLine, pySlice.symbolStartLine - 1);
  assert.strictEqual(pySlice.endLine, pySlice.symbolEndLine + 1);
});

test("Control 4 [Section 2C, Live Rust E2E]: bare c80 body wake --lang rs resolves declarative macro_rules! with kind 'macro' and c80 shape stays untouched", async (t) => {
  if (!HAS_RUST) {
    t.skip("cargo / rust-analyzer unavailable");
    return;
  }
  await withSandbox(
    "ctrl4-rust-macro",
    {
      "Cargo.toml": minimalCargoToml("ctrl4_rs"),
      "src/lib.rs": [
        "#[macro_export]",
        "macro_rules! wake {",
        "    ($x:expr) => { $x + 1 };",
        "}",
        "",
        "pub struct Lead { pub sent_count: u64 }",
        "impl Lead {",
        "    pub fn sent(&self) -> u64 { self.sent_count }",
        "}",
        "",
      ].join("\n"),
    },
    { rustLock: true },
    async (sb) => {
      const bodyMacro = await runC80(["body", "wake", "--lang", "rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(bodyMacro.status, 0, bodyMacro.stdout + bodyMacro.stderr);
      assert.strictEqual(bodyMacro.json.result.kind, "macro");
      assert.ok(bodyMacro.json.result.body.includes("macro_rules! wake"));

      const shapeLead = await runC80(["shape", "Lead", "--lang", "rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(shapeLead.status, 0, shapeLead.stdout + shapeLead.stderr);
      assert.strictEqual(shapeLead.json.result.typeName, "Lead");
    },
  );
});

test("Control 5 [Section 2D, Live E2E]: multi-file verify precedence/root validation, multi-lang shape --file <dir>, and Go pkg.Type / Rust mod::Type non-regression", async (t) => {
  await t.test("Control 5a [Live TS + Rust]: multi-file verify clean (0), broken+missing fail-closed (2), invalid --root upfront refusal, and multi-lang shape --file <dir>", async () => {
    const files = {
      "package.json": JSON.stringify({ name: "ctrl5", version: "1.0.0" }) + "\n",
      "tsconfig.json": minimalTsConfig(["mixed/**/*.ts"]),
      "mixed/ok.ts": "export interface MixedTs { a: number; }\nexport const okVal: number = 1;\n",
      "mixed/broken.ts": "export const badVal: number = 'oops';\n",
      ...(HAS_RUST
        ? {
            "Cargo.toml": minimalCargoToml("ctrl5_rs"),
            "src/lib.rs": "pub mod mixed;\npub fn lib_ok() -> i32 { 1 }\n",
            "src/mixed.rs": "pub struct MixedRs { pub a: i32 }\n",
            "mixed/extra.rs": "pub struct ExtraRs { pub b: i32 }\n",
          }
        : {}),
    };
    await withSandbox("ctrl5a", files, { linkTs: true, rustLock: HAS_RUST }, async (sb) => {
      // 1) Upfront --root refusal on multi-file verify
      const badRoot = await runC80(
        ["verify", "mixed/ok.ts", "mixed/broken.ts", "--root", path.join(sb.baseDir, "does-not-exist"), "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir },
      );
      assert.strictEqual(badRoot.status, 2);
      assert.strictEqual(badRoot.json.error.code, "not-found");
      assert.ok(badRoot.json.error.message.includes("root directory not found"));

      // 2) Fail-closed precedence 2 > 1 > 0: broken TS + missing file -> exit 2
      const brokenAndMissing = await runC80(["verify", "mixed/broken.ts", "mixed/no_such.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
      });
      assert.strictEqual(brokenAndMissing.status, 2);
      assert.strictEqual(brokenAndMissing.json.result.results[0].result.verdict, "errors");
      assert.strictEqual(brokenAndMissing.json.result.results[1].status, "error");

      // 3) Mixed-language clean batch verify (TS + Rust) -> exit 0
      if (HAS_RUST) {
        const cleanMixed = await runC80(["verify", "mixed/ok.ts", "src/lib.rs", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(cleanMixed.status, 0, cleanMixed.stdout + cleanMixed.stderr);
        assert.strictEqual(cleanMixed.json.result.batch, true);
        assert.strictEqual(cleanMixed.json.result.results[0].result.verdict, "clean");
        assert.strictEqual(cleanMixed.json.result.results[1].result.verdict, "clean");

        // 4) Multi-language directory --file mixed without --lang refuses ambiguous-language; with --lang ts succeeds
        const ambigDir = await runC80(["shape", "MixedTs", "--file", "mixed", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(ambigDir.status, 2);
        assert.strictEqual(ambigDir.json.error.code, "ambiguous-language");

        const explicitDir = await runC80(["shape", "MixedTs", "--file", "mixed", "--lang", "ts", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(explicitDir.status, 0, explicitDir.stdout + explicitDir.stderr);
        assert.strictEqual(explicitDir.json.result.typeName, "MixedTs");

        // 5) parseShapeTargetSpec preserves Rust mod::Type (non-file prefix)
        const parsedMod = mod.shapeCmd.parseShapeTargetSpec("mixed::MixedRs");
        assert.strictEqual(parsedMod.filePath, undefined);
        assert.strictEqual(parsedMod.typeName, "mixed::MixedRs");
      }
    });
  });

  await t.test("Control 5b [Live Go]: Go pkg.Type and --file <dir> narrowing work cleanly", async (st) => {
    if (!HAS_GO) {
      st.skip("go / gopls unavailable");
      return;
    }
    await withSandbox(
      "ctrl5b-go",
      {
        "go.mod": "module example.com/ctrl5b\n\ngo 1.21\n",
        "alpha/cfg.go": "package alpha\n\ntype Config struct { A int }\n",
        "beta/cfg.go": "package beta\n\ntype Config struct { B string }\n",
      },
      {},
      async (sb) => {
        const qual = await runC80(["shape", "alpha.Config", "--lang", "go", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(qual.status, 0, qual.stdout + qual.stderr);
        assert.ok(qual.json.result.definedIn.endsWith("alpha/cfg.go"));

        const byDir = await runC80(["shape", "Config", "--file", "beta", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
        });
        assert.strictEqual(byDir.status, 0, byDir.stdout + byDir.stderr);
        assert.ok(byDir.json.result.definedIn.endsWith("beta/cfg.go"));
      },
    );
  });
});
