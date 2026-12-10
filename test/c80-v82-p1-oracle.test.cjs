"use strict";

// Blind Oracle contract tests for session-v82 Phase 1: `c80 shape` Zero-Confirmation-Read Hardening.
//
// Black-box only. Nothing here reads src/**. Every test drives the built
// `node dist/c80.cjs shape ...` bundle against self-contained throwaway fixtures
// across TypeScript, Rust, and Go, asserting both JSON envelopes and text output.
//
// Bound strictly to session-v82/goal.md ("Frozen Wire & CLI Contract -> 1. Updated
// c80 shape Contract" and "Phase 1 -> Blind Oracle Tests"):
//   1. Additive 1-based `definedLine` in JSON + `<TypeName> (<lang>) in <definedIn>:<definedLine>` text header
//   2. Rust `#[derive(...)]` preservation (single-line + multi-line across doc comments / #[allow] / #[cfg])
//   3. Go multi-package resolution (`Options` ambiguity, `--file`, qualified `pkg.Type`, exported-first + fields, `const` enums)
//   4. TypeScript string/number literal union & primitive alias rendering (no prototype methods)
//   5. `--file` disambiguation on `ambiguous-symbol` across TS, Rust, and Go (exact file, same dir/pkg, unrelated stays ambiguous)
//   6. Multi-symbol batch mode (`c80 shape A B C ...`: partial miss JSON & text, `\n---\n` separator, all-miss exit 2)
//
// Isolation: every language suite creates a fresh 0700 C80_RUNTIME_DIR via
// fs.realpathSync(fs.mkdtempSync(...)), pins C80_IDLE_MS=600000, stops its daemon
// with `c80 stop --root ...`, and test.after kills any surviving tracked pids.
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p1-oracle.test.cjs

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

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs guaranteed.
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();

function hasBinary(name) {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lineOf(content, pattern) {
  const lines = content.split("\n");
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern.test(lines[i])) {
      matches.push(i + 1);
    }
  }
  assert.strictEqual(
    matches.length,
    1,
    `fixture bug: expected exactly 1 line matching ${pattern}, found ${matches.length} (${matches.join(", ")})`
  );
  return matches[0];
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `repo typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir"
  );
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "600000",
        ...envExtra,
      },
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
      child.kill("SIGKILL");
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
            `c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`
          )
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

function recordDaemonPidSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const env = JSON.parse((res.stdout || "").trim());
      if (env && env.result && Number.isInteger(env.result.pid)) {
        trackedPids.add(env.result.pid);
      }
    }
  } catch {
    // best-effort pid tracking
  }
}

function stopDaemonSync(root, runtimeDir) {
  recordDaemonPidSync(root, runtimeDir);
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: { ...process.env, PATH: PATH_WITH_BIN, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
      encoding: "utf8",
      timeout: 15000,
    });
  } catch {
    // best-effort shutdown; test.after kills tracked pids
  }
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);

  const roots = [sb.ws, ...sb.extraRoots];
  for (const r of roots) {
    recordDaemonPidSync(r, sb.runtimeDir);
    if (fs.existsSync(r)) {
      try {
        await runC80(["stop", "--root", r, "--json"], {
          cwd: r,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 15000,
        });
      } catch {
        // fall through to sync stop + pid backstop
        stopDaemonSync(r, sb.runtimeDir);
      }
    }
  }

  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withIsolatedWorkspace(tag, fn) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN} (run npm run build:cli)`);

  // Keep socket path well under 100 bytes (macOS/Linux parity).
  const runtimeDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80v82-${tag}-rt-`))
  );
  fs.chmodSync(runtimeDir, 0o700);

  const ws = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c80v82-${tag}-ws-`))
  );
  const gitInit = spawnSync("git", ["init", "-q"], { cwd: ws, encoding: "utf8", timeout: 10000 });
  if (gitInit.status !== 0) {
    const gitDir = path.join(ws, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }

  const sb = { runtimeDir, ws, extraRoots: [] };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    activeSandboxes.delete(sb);
    for (const r of [sb.ws, ...sb.extraRoots]) {
      stopDaemonSync(r, sb.runtimeDir);
    }
    fs.rmSync(sb.ws, { recursive: true, force: true });
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  }
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
  await sleep(50);
});

// ---------------------------------------------------------------------------
// Shared contract assertion helpers.
// ---------------------------------------------------------------------------

function assertValidEnvelope(res, label, expectedCommand = "shape") {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: JSON envelope must be an object`);
  assert.strictEqual(res.json.command, expectedCommand, `${label}: envelope.command must be "${expectedCommand}"`);
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be an object`);
  assert.strictEqual(
    typeof res.json.meta.workspaceRoot,
    "string",
    `${label}: envelope.meta.workspaceRoot must be a string`
  );
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: envelope.meta.warnings must be an array`);
}

function assertShapeResultFields(r, opts) {
  const {
    label,
    ws,
    expectedTypeNames, // string or string[]
    expectedLanguageId,
    expectedFileRel,
    expectedLine,
  } = opts;

  const allowedNames = Array.isArray(expectedTypeNames) ? expectedTypeNames : [expectedTypeNames];
  assert.ok(
    allowedNames.includes(r.typeName),
    `${label}: result.typeName must be one of ${JSON.stringify(allowedNames)}, got ${JSON.stringify(r.typeName)}`
  );
  assert.strictEqual(
    r.languageId,
    expectedLanguageId,
    `${label}: result.languageId must be "${expectedLanguageId}", got ${JSON.stringify(r.languageId)}`
  );

  // Exact file + 1-based definedLine contract.
  assert.strictEqual(typeof r.definedIn, "string", `${label}: result.definedIn must be a string`);
  assert.ok(path.isAbsolute(r.definedIn), `${label}: result.definedIn must be absolute, got ${JSON.stringify(r.definedIn)}`);
  const expectedAbs = fs.realpathSync(path.join(ws, expectedFileRel));
  assert.strictEqual(
    fs.realpathSync(r.definedIn),
    expectedAbs,
    `${label}: result.definedIn must resolve to ${expectedAbs}, got ${JSON.stringify(r.definedIn)}`
  );
  assert.strictEqual(
    Number.isInteger(r.definedLine),
    true,
    `${label}: result.definedLine must be a 1-based integer, got ${JSON.stringify(r.definedLine)}`
  );
  assert.strictEqual(
    r.definedLine,
    expectedLine,
    `${label}: result.definedLine must equal exact 1-based declaration line ${expectedLine}, got ${r.definedLine}`
  );

  // Backward-compatible Session 1 single-symbol fields.
  assert.ok(
    r.importLine === undefined || typeof r.importLine === "string",
    `${label}: result.importLine must be undefined or string, got ${typeof r.importLine}`
  );
  assert.ok(Array.isArray(r.defs), `${label}: result.defs must be an array`);
  assert.ok(r.defs.length >= 1, `${label}: result.defs must be non-empty, got ${JSON.stringify(r.defs)}`);
  for (const def of r.defs) {
    assert.ok(def && typeof def === "object", `${label}: every def entry must be an object`);
    assert.strictEqual(typeof def.name, "string", `${label}: def.name must be a string`);
    assert.strictEqual(typeof def.def, "string", `${label}: def.def for ${def.name} must be a string`);
    assert.ok(def.def.trim().length > 0, `${label}: def.def for ${def.name} must be non-empty`);
  }
  assert.strictEqual(typeof r.block, "string", `${label}: result.block must be a string`);
  assert.ok(r.block.trim().length > 0, `${label}: result.block must be non-empty`);
  assert.ok(Array.isArray(r.dropped), `${label}: result.dropped must be an array`);
  assert.ok(Array.isArray(r.droppedBy), `${label}: result.droppedBy must be an array`);
  assert.ok(
    r.macroGenerated === undefined || typeof r.macroGenerated === "boolean",
    `${label}: result.macroGenerated must be undefined or boolean, got ${typeof r.macroGenerated}`
  );
}

function assertTextHeader(stdout, r, label) {
  const firstLine = (stdout || "").split(/\r?\n/).find((l) => l.trim().length > 0) || "";
  const realFile = fs.realpathSync(r.definedIn);
  let shownPath = r.definedIn;
  for (const sb of activeSandboxes) {
    if (realFile === sb.ws || realFile.startsWith(`${sb.ws}${path.sep}`)) {
      shownPath = path.relative(sb.ws, realFile).split(path.sep).join("/");
      break;
    }
  }
  const expectedHeader = `${r.typeName} (${r.languageId}) in ${shownPath}:${r.definedLine}`;
  assert.strictEqual(
    firstLine.trim(),
    expectedHeader,
    `${label}: text header must be ${JSON.stringify(expectedHeader)}, got ${JSON.stringify(firstLine)}\nfull stdout:\n${stdout}`
  );
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertAmbiguousRefusal(res, label, expectedFileRels) {
  assert.strictEqual(
    res.status,
    2,
    `${label}: ambiguous-symbol must exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assertValidEnvelope(res, label, "shape");
  assert.strictEqual(res.json.ok, false, `${label}: envelope.ok must be false`);
  assert.ok(res.json.error && typeof res.json.error === "object", `${label}: envelope.error must be present`);
  assert.strictEqual(
    res.json.error.code,
    "ambiguous-symbol",
    `${label}: error.code must be "ambiguous-symbol" (never not-found), got ${JSON.stringify(res.json.error)}`
  );
  const message = String(res.json.error.message || "");
  for (const rel of expectedFileRels) {
    assert.match(
      message,
      new RegExp(`${escapeRegExp(rel)}:\\d+`),
      `${label}: ambiguous-symbol error.message must list candidate ${rel}:<line>; got ${JSON.stringify(res.json.error)}`
    );
  }
}

// ===========================================================================
// Suite 1: TypeScript (runs unconditionally)
//   - definedLine (JSON + text header) & Session 1 envelope preservation
//   - string-literal union, number-literal union, primitive alias (no prototype leak)
//   - --file disambiguation on ambiguous-symbol (exact file, same dir, unrelated dir)
//   - Multi-symbol batch mode (partial miss JSON/text, ambiguous item, all-resolved, all-miss exit 2)
// ===========================================================================

test("Phase 1 [TypeScript]: definedLine, literal-union/primitive aliases, --file disambiguation, and batch mode", async (t) => {
  await withIsolatedWorkspace("ts", async (sb) => {
    linkTypeScript(sb.ws);

    const aliasesSrc = [
      "// TypeScript non-object type aliases and literal unions.",
      "// Line 2 spacer",
      "// Line 3 spacer",
      "",
      'export type DropCause = "depth" | "breadth" | "node" | "budget";',
      "",
      "// Numeric literal union",
      "export type HttpRetryCode = 429 | 502 | 503 | 504;",
      "",
      "// Primitive alias",
      "export type EpochMillis = number;",
      "",
    ].join("\n");

    const batchSrc = [
      "// Batch test types.",
      "// Keep declarations past line 1 to detect 0-based vs 1-based bugs.",
      "",
      "export interface ValidA {",
      "  alphaCode: number;",
      "  alphaLabel: string;",
      "}",
      "",
      "export interface ValidC {",
      "  gammaFlag: boolean;",
      "  gammaCount: number;",
      "}",
      "",
    ].join("\n");

    const configASrc = [
      "// Package A configuration.",
      "",
      "export interface Config {",
      "  alphaHost: string;",
      "  alphaPort: number;",
      "}",
      "",
    ].join("\n");

    const configAUseSrc = [
      'import { Config } from "./types";',
      "",
      "export function formatAlpha(cfg: Config): string {",
      "  return `${cfg.alphaHost}:${cfg.alphaPort}`;",
      "}",
      "",
    ].join("\n");

    const configBSrc = [
      "// Package B configuration.",
      "",
      "export interface Config {",
      "  betaBucket: string;",
      "  betaRegion: string;",
      "}",
      "",
    ].join("\n");

    const unrelatedSrc = [
      "// Third unrelated directory with no Config declaration.",
      "",
      "export function ping(): string {",
      '  return "pong";',
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "CommonJS",
            moduleResolution: "node",
            strict: true,
            noEmit: true,
          },
          include: ["src"],
        },
        null,
        2
      ),
      "src/aliases.ts": aliasesSrc,
      "src/batch.ts": batchSrc,
      "src/a/types.ts": configASrc,
      "src/a/use.ts": configAUseSrc,
      "src/b/types.ts": configBSrc,
      "src/c/unrelated.ts": unrelatedSrc,
    });

    const lineDropCause = lineOf(aliasesSrc, /^export type DropCause\b/);
    const lineRetryCode = lineOf(aliasesSrc, /^export type HttpRetryCode\b/);
    const lineEpochMillis = lineOf(aliasesSrc, /^export type EpochMillis\b/);
    const lineValidA = lineOf(batchSrc, /^export interface ValidA\b/);
    const lineValidC = lineOf(batchSrc, /^export interface ValidC\b/);
    const lineConfigA = lineOf(configASrc, /^export interface Config\b/);

    await t.test("1.1 definedLine (1-based) in JSON + text header and full Session 1 envelope preservation", async () => {
      const jsonRes = await runC80(
        ["shape", "ValidA", "--lang", "typescript", "--wait-ready", "30000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `shape ValidA JSON must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidEnvelope(jsonRes, "ts shape ValidA");
      assert.strictEqual(jsonRes.json.ok, true);
      assert.strictEqual(jsonRes.json.meta.workspaceRoot, sb.ws);

      const r = jsonRes.json.result;
      assertShapeResultFields(r, {
        label: "ts shape ValidA",
        ws: sb.ws,
        expectedTypeNames: "ValidA",
        expectedLanguageId: "typescript",
        expectedFileRel: "src/batch.ts",
        expectedLine: lineValidA,
      });
      assert.ok(r.block.includes("alphaCode"), `ValidA block must include alphaCode:\n${r.block}`);
      assert.ok(r.block.includes("alphaLabel"), `ValidA block must include alphaLabel:\n${r.block}`);

      const textRes = await runC80(["shape", "ValidA", "--lang", "typescript"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0, `shape ValidA text must exit 0; stderr=${textRes.stderr}`);
      assertTextHeader(textRes.stdout, r, "ts shape ValidA text");
      assert.ok(textRes.stdout.includes("alphaCode"), `ValidA text must include alphaCode:\n${textRes.stdout}`);
    });

    await t.test("1.2 string-literal union, numeric-literal union, and primitive alias render RHS without prototype methods", async () => {
      const bannedProtoMethods = [
        "charAt",
        "toString",
        "trim",
        "toFixed",
        "toExponential",
        "toPrecision",
        "substring",
        "valueOf",
        "String.prototype",
        "Number.prototype",
        "Boolean.prototype",
      ];

      // 1.2a: DropCause string-literal union (JSON + text)
      const dcJson = await runC80(["shape", "DropCause", "--lang", "typescript", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        dcJson.status,
        0,
        `shape DropCause must exit 0; stdout=${dcJson.stdout} stderr=${dcJson.stderr}`
      );
      assertValidEnvelope(dcJson, "ts shape DropCause");
      assert.strictEqual(dcJson.json.ok, true);
      const dc = dcJson.json.result;
      assertShapeResultFields(dc, {
        label: "ts shape DropCause",
        ws: sb.ws,
        expectedTypeNames: "DropCause",
        expectedLanguageId: "typescript",
        expectedFileRel: "src/aliases.ts",
        expectedLine: lineDropCause,
      });
      const dcCombinedDefs = dc.defs.map((d) => d.def).join("\n");
      for (const literal of ['"depth"', '"breadth"', '"node"', '"budget"']) {
        assert.ok(
          dc.block.includes(literal),
          `DropCause result.block must contain ${literal}; got:\n${dc.block}`
        );
        assert.ok(
          dcCombinedDefs.includes(literal),
          `DropCause result.defs must contain ${literal}; got:\n${dcCombinedDefs}`
        );
      }
      for (const banned of bannedProtoMethods) {
        assert.ok(
          !dc.block.includes(banned),
          `DropCause result.block must NOT leak prototype member ${JSON.stringify(banned)}; got:\n${dc.block}`
        );
        assert.ok(
          !dcCombinedDefs.includes(banned),
          `DropCause result.defs must NOT leak prototype member ${JSON.stringify(banned)}; got:\n${dcCombinedDefs}`
        );
      }

      const dcText = await runC80(["shape", "DropCause", "--lang", "typescript"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(dcText.status, 0, `shape DropCause text must exit 0; stderr=${dcText.stderr}`);
      assertTextHeader(dcText.stdout, dc, "ts shape DropCause text");
      for (const literal of ['"depth"', '"breadth"', '"node"', '"budget"']) {
        assert.ok(dcText.stdout.includes(literal), `DropCause text must include ${literal}; got:\n${dcText.stdout}`);
      }
      for (const banned of bannedProtoMethods) {
        assert.ok(
          !dcText.stdout.includes(banned),
          `DropCause text must NOT leak ${JSON.stringify(banned)}; got:\n${dcText.stdout}`
        );
      }

      // 1.2b: HttpRetryCode numeric-literal union
      const retryRes = await runC80(["shape", "HttpRetryCode", "--lang", "typescript", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        retryRes.status,
        0,
        `shape HttpRetryCode must exit 0; stdout=${retryRes.stdout} stderr=${retryRes.stderr}`
      );
      assertValidEnvelope(retryRes, "ts shape HttpRetryCode");
      assert.strictEqual(retryRes.json.ok, true);
      const retry = retryRes.json.result;
      assertShapeResultFields(retry, {
        label: "ts shape HttpRetryCode",
        ws: sb.ws,
        expectedTypeNames: "HttpRetryCode",
        expectedLanguageId: "typescript",
        expectedFileRel: "src/aliases.ts",
        expectedLine: lineRetryCode,
      });
      for (const code of ["429", "502", "503", "504"]) {
        assert.ok(retry.block.includes(code), `HttpRetryCode block must include ${code}; got:\n${retry.block}`);
      }
      for (const banned of bannedProtoMethods) {
        assert.ok(
          !retry.block.includes(banned),
          `HttpRetryCode block must NOT leak ${JSON.stringify(banned)}; got:\n${retry.block}`
        );
      }

      // 1.2c: EpochMillis primitive alias
      const epochRes = await runC80(["shape", "EpochMillis", "--lang", "typescript", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        epochRes.status,
        0,
        `shape EpochMillis must exit 0; stdout=${epochRes.stdout} stderr=${epochRes.stderr}`
      );
      assertValidEnvelope(epochRes, "ts shape EpochMillis");
      assert.strictEqual(epochRes.json.ok, true);
      const epoch = epochRes.json.result;
      assertShapeResultFields(epoch, {
        label: "ts shape EpochMillis",
        ws: sb.ws,
        expectedTypeNames: "EpochMillis",
        expectedLanguageId: "typescript",
        expectedFileRel: "src/aliases.ts",
        expectedLine: lineEpochMillis,
      });
      assert.match(
        epoch.block,
        /\bEpochMillis\b[\s\S]*\bnumber\b/,
        `EpochMillis block must render primitive alias to number; got:\n${epoch.block}`
      );
      for (const banned of bannedProtoMethods) {
        assert.ok(
          !epoch.block.includes(banned),
          `EpochMillis block must NOT leak ${JSON.stringify(banned)}; got:\n${epoch.block}`
        );
      }
    });

    await t.test("1.3 --file disambiguation on ambiguous-symbol (exact file, same-dir sibling, unrelated dir)", async () => {
      // Unqualified query -> ambiguous-symbol naming both candidates
      const ambigJson = await runC80(["shape", "Config", "--lang", "typescript", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assertAmbiguousRefusal(ambigJson, "ts Config ambiguous", ["src/a/types.ts", "src/b/types.ts"]);

      // Exact declaring file resolves cleanly
      const exactRes = await runC80(["shape", "Config", "--file", "src/a/types.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        exactRes.status,
        0,
        `ts Config --file src/a/types.ts must exit 0; stdout=${exactRes.stdout} stderr=${exactRes.stderr}`
      );
      assertValidEnvelope(exactRes, "ts Config --file exact");
      assert.strictEqual(exactRes.json.ok, true);
      assertShapeResultFields(exactRes.json.result, {
        label: "ts Config --file exact",
        ws: sb.ws,
        expectedTypeNames: "Config",
        expectedLanguageId: "typescript",
        expectedFileRel: "src/a/types.ts",
        expectedLine: lineConfigA,
      });
      assert.ok(exactRes.json.result.block.includes("alphaHost"), "exact match must return src/a Config");
      assert.ok(!exactRes.json.result.block.includes("betaBucket"), "exact match must not return src/b Config");

      // Sibling file in same directory resolves to src/a/types.ts Config
      const siblingRes = await runC80(["shape", "Config", "--file", "src/a/use.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        siblingRes.status,
        0,
        `ts Config --file src/a/use.ts must exit 0 (same-dir disambiguation); stdout=${siblingRes.stdout} stderr=${siblingRes.stderr}`
      );
      assertValidEnvelope(siblingRes, "ts Config --file sibling");
      assert.strictEqual(siblingRes.json.ok, true);
      assertShapeResultFields(siblingRes.json.result, {
        label: "ts Config --file sibling",
        ws: sb.ws,
        expectedTypeNames: "Config",
        expectedLanguageId: "typescript",
        expectedFileRel: "src/a/types.ts",
        expectedLine: lineConfigA,
      });
      assert.ok(siblingRes.json.result.block.includes("alphaHost"), "same-dir sibling must resolve src/a Config");
      assert.ok(!siblingRes.json.result.block.includes("betaBucket"), "same-dir sibling must not resolve src/b Config");

      // Unrelated third directory still refuses with ambiguous-symbol
      const unrelRes = await runC80(["shape", "Config", "--file", "src/c/unrelated.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assertAmbiguousRefusal(unrelRes, "ts Config --file unrelated", ["src/a/types.ts", "src/b/types.ts"]);
    });

    await t.test("1.4 multi-symbol batch mode (partial miss JSON/text, ambiguous item, separator, all-miss exit 2)", async () => {
      // 1.4a: Partial miss JSON: ValidA MissingB ValidC -> exit 0, batch: true, 3 results
      const batchJson = await runC80(
        ["shape", "ValidA", "MissingB", "ValidC", "--lang", "typescript", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        batchJson.status,
        0,
        `batch with partial miss must exit 0; stdout=${batchJson.stdout} stderr=${batchJson.stderr}`
      );
      assertValidEnvelope(batchJson, "ts batch partial JSON");
      assert.strictEqual(batchJson.json.ok, true);
      assert.strictEqual(batchJson.json.result?.batch, true, "batch JSON result must carry batch: true");
      const items = batchJson.json.result?.results;
      assert.ok(Array.isArray(items), "batch JSON result.results must be an array");
      assert.strictEqual(items.length, 3, `expected 3 batch items, got ${items.length}: ${JSON.stringify(items)}`);

      assert.strictEqual(items[0].typeName, "ValidA");
      assert.strictEqual(items[0].ok, true);
      assert.strictEqual(items[0].error, undefined);
      assertShapeResultFields(items[0].result, {
        label: "batch item[0] ValidA",
        ws: sb.ws,
        expectedTypeNames: "ValidA",
        expectedLanguageId: "typescript",
        expectedFileRel: "src/batch.ts",
        expectedLine: lineValidA,
      });
      assert.ok(items[0].result.block.includes("alphaCode"));

      assert.strictEqual(items[1].typeName, "MissingB");
      assert.strictEqual(items[1].ok, false);
      assert.strictEqual(items[1].result, undefined);
      assert.ok(items[1].error && typeof items[1].error === "object", "missing item must include error object");
      assert.strictEqual(items[1].error.code, "not-found");
      assert.ok(String(items[1].error.message || "").trim().length > 0);

      assert.strictEqual(items[2].typeName, "ValidC");
      assert.strictEqual(items[2].ok, true);
      assert.strictEqual(items[2].error, undefined);
      assertShapeResultFields(items[2].result, {
        label: "batch item[2] ValidC",
        ws: sb.ws,
        expectedTypeNames: "ValidC",
        expectedLanguageId: "typescript",
        expectedFileRel: "src/batch.ts",
        expectedLine: lineValidC,
      });
      assert.ok(items[2].result.block.includes("gammaFlag"));

      // 1.4b: Ambiguous symbol in middle of batch does not abort remaining symbols
      const ambigBatch = await runC80(
        ["shape", "ValidA", "Config", "ValidC", "--lang", "typescript", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        ambigBatch.status,
        0,
        `batch with ambiguous item must exit 0; stdout=${ambigBatch.stdout} stderr=${ambigBatch.stderr}`
      );
      assertValidEnvelope(ambigBatch, "ts batch ambiguous item");
      assert.strictEqual(ambigBatch.json.ok, true);
      assert.strictEqual(ambigBatch.json.result?.batch, true);
      assert.strictEqual(ambigBatch.json.result?.results?.length, 3);
      assert.strictEqual(ambigBatch.json.result.results[0].ok, true);
      assert.strictEqual(ambigBatch.json.result.results[1].typeName, "Config");
      assert.strictEqual(ambigBatch.json.result.results[1].ok, false);
      assert.strictEqual(ambigBatch.json.result.results[1].error?.code, "ambiguous-symbol");
      assert.strictEqual(ambigBatch.json.result.results[2].ok, true);

      // 1.4c: Text mode for partial-miss batch
      const batchText = await runC80(
        ["shape", "ValidA", "MissingB", "ValidC", "--lang", "typescript"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        batchText.status,
        0,
        `batch text partial miss must exit 0; stdout=${batchText.stdout} stderr=${batchText.stderr}`
      );
      const headerA = `ValidA (typescript) in src/batch.ts:${lineValidA}`;
      const headerC = `ValidC (typescript) in src/batch.ts:${lineValidC}`;
      assert.ok(
        batchText.stdout.includes("\n---\n"),
        `batch text mode must separate entries with "\\n---\\n"; got:\n${batchText.stdout}`
      );
      assert.ok(batchText.stdout.includes(headerA), `batch text missing ValidA header ${headerA};\ngot:\n${batchText.stdout}`);
      assert.ok(batchText.stdout.includes(headerC), `batch text missing ValidC header ${headerC};\ngot:\n${batchText.stdout}`);
      assert.match(
        batchText.stdout,
        /^MissingB:\s*not-found:\s*\S+/m,
        `batch text must render inline error "MissingB: not-found: ..."; got:\n${batchText.stdout}`
      );
      const idxA = batchText.stdout.indexOf(headerA);
      const idxB = batchText.stdout.search(/^MissingB:\s*not-found:/m);
      const idxC = batchText.stdout.indexOf(headerC);
      assert.ok(idxA < idxB && idxB < idxC, `batch text must preserve symbol order (A=${idxA}, B=${idxB}, C=${idxC})`);

      // 1.4d: All-resolved text batch splits strictly on \n---\n
      const cleanBatchText = await runC80(["shape", "ValidA", "ValidC", "--lang", "typescript"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(cleanBatchText.status, 0);
      const sections = cleanBatchText.stdout.split("\n---\n");
      assert.strictEqual(
        sections.length,
        2,
        `2-symbol resolved batch must produce 2 sections separated by "\\n---\\n", got ${sections.length}:\n${cleanBatchText.stdout}`
      );
      assert.ok(sections[0].includes(headerA) && sections[0].includes("alphaCode"));
      assert.ok(sections[1].includes(headerC) && sections[1].includes("gammaFlag"));

      // 1.4e: All-miss batch exits 2 (JSON + text)
      const allMissJson = await runC80(
        ["shape", "MissingX", "MissingY", "--lang", "typescript", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        allMissJson.status,
        2,
        `all-miss batch must exit 2; stdout=${allMissJson.stdout} stderr=${allMissJson.stderr}`
      );
      assertValidEnvelope(allMissJson, "ts batch all-miss JSON");
      const batchPayload =
        allMissJson.json.result?.batch === true
          ? allMissJson.json.result
          : allMissJson.json.error?.details?.batch === true
            ? allMissJson.json.error.details
            : null;
      assert.ok(
        batchPayload && Array.isArray(batchPayload.results),
        `all-miss batch JSON must report per-symbol BatchShapeResult (in result or error.details); got ${JSON.stringify(allMissJson.json)}`
      );
      assert.strictEqual(batchPayload.results.length, 2);
      assert.strictEqual(batchPayload.results[0].typeName, "MissingX");
      assert.strictEqual(batchPayload.results[0].ok, false);
      assert.strictEqual(batchPayload.results[0].error?.code, "not-found");
      assert.strictEqual(batchPayload.results[1].typeName, "MissingY");
      assert.strictEqual(batchPayload.results[1].ok, false);
      assert.strictEqual(batchPayload.results[1].error?.code, "not-found");

      const allMissText = await runC80(["shape", "MissingX", "MissingY", "--lang", "typescript"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        allMissText.status,
        2,
        `all-miss batch text must exit 2; stdout=${allMissText.stdout} stderr=${allMissText.stderr}`
      );
      const allMissCombined = `${allMissText.stdout}\n${allMissText.stderr}`;
      assert.match(allMissCombined, /MissingX:\s*not-found:\s*\S+/);
      assert.match(allMissCombined, /MissingY:\s*not-found:\s*\S+/);
    });
  });
});

// ===========================================================================
// Suite 2: Rust (gracefully skips ONLY if cargo or rust-analyzer is absent)
//   - definedLine (JSON + text header)
//   - single-line and multi-line #[derive(...)] across /// doc comments & #[allow] / #[cfg]
//   - --file disambiguation on ambiguous-symbol (exact file, same-dir module, unrelated dir)
// ===========================================================================

test("Phase 1 [Rust]: definedLine, single/multi-line #[derive(...)] preservation, and --file disambiguation", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rs", async (sb) => {
    const libRs = [
      "pub mod sub;",
      "pub mod pkg_a;",
      "pub mod pkg_b;",
      "pub mod pkg_c;",
      "",
      "// Plain struct without any derives.",
      "pub struct PlainRecord {",
      "    pub seq: u64,",
      "    pub label: String,",
      "}",
      "",
      "/// Options for putting an object into storage.",
      "#[derive(Debug, Clone, Default)]",
      "/// Extra doc comment between derive and struct declaration.",
      "#[allow(dead_code)]",
      "pub struct PutOptions {",
      "    pub mode: PutMode,",
      "    pub overwrite: bool,",
      "    pub tag: String,",
      "}",
      "",
      "#[derive(",
      "    Debug,",
      "    Clone,",
      "    PartialEq,",
      "    Eq,",
      ")]",
      "/// Mode controlling overwrite behavior.",
      '#[cfg(not(target_os = "none"))]',
      "#[allow(dead_code)]",
      "pub enum PutMode {",
      "    Overwrite,",
      "    Create,",
      "    Update(u64),",
      "}",
      "",
      "impl Default for PutMode {",
      "    fn default() -> Self {",
      "        PutMode::Overwrite",
      "    }",
      "}",
      "",
      "// Root crate Error type (collides with sub::Error).",
      "pub struct Error {",
      "    pub root_code: u32,",
      "    pub root_msg: String,",
      "}",
      "",
    ].join("\n");

    const subRs = [
      "// Submodule Error type (collides with crate::Error).",
      "",
      "pub struct Error {",
      "    pub sub_code: u16,",
      "    pub sub_reason: String,",
      "}",
      "",
    ].join("\n");

    const pkgAModRs = ["pub mod types;", "pub mod helper;", ""].join("\n");
    const pkgATypesRs = [
      "// Package A Packet declaration.",
      "",
      "pub struct Packet {",
      "    pub alpha_id: u32,",
      "    pub alpha_len: usize,",
      "}",
      "",
    ].join("\n");
    const pkgAHelperRs = [
      "use super::types::Packet;",
      "",
      "pub fn read_alpha(p: &Packet) -> u32 {",
      "    p.alpha_id",
      "}",
      "",
    ].join("\n");
    const pkgBModRs = [
      "// Package B Packet declaration.",
      "",
      "pub struct Packet {",
      "    pub beta_tag: String,",
      "}",
      "",
    ].join("\n");
    const pkgCModRs = [
      "// Unrelated module directory with no Packet declaration.",
      "",
      "pub fn unrelated_value() -> u32 {",
      "    42",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[package]",
        'name = "c80_v82_p1_rust"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "src/lib.rs": libRs,
      "src/sub.rs": subRs,
      "src/pkg_a/mod.rs": pkgAModRs,
      "src/pkg_a/types.rs": pkgATypesRs,
      "src/pkg_a/helper.rs": pkgAHelperRs,
      "src/pkg_b/mod.rs": pkgBModRs,
      "src/pkg_c/mod.rs": pkgCModRs,
    });

    const linePlain = lineOf(libRs, /^pub struct PlainRecord\b/);
    const linePutOptions = lineOf(libRs, /^pub struct PutOptions\b/);
    const linePutMode = lineOf(libRs, /^pub enum PutMode\b/);
    const lineRootError = lineOf(libRs, /^pub struct Error\b/);
    const lineSubError = lineOf(subRs, /^pub struct Error\b/);
    const linePacketA = lineOf(pkgATypesRs, /^pub struct Packet\b/);

    const rsEnv = { CARGO_NET_OFFLINE: "true" };

    await t.test("2.1 definedLine (JSON + text header) on plain struct without derives", async () => {
      const jsonRes = await runC80(
        ["shape", "PlainRecord", "--lang", "rust", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: rsEnv, timeoutMs: 90000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `rust shape PlainRecord must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidEnvelope(jsonRes, "rust PlainRecord");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertShapeResultFields(r, {
        label: "rust PlainRecord",
        ws: sb.ws,
        expectedTypeNames: "PlainRecord",
        expectedLanguageId: "rust",
        expectedFileRel: "src/lib.rs",
        expectedLine: linePlain,
      });
      assert.ok(r.block.includes("seq"), `PlainRecord block must include seq:\n${r.block}`);
      assert.ok(!r.block.includes("#[derive("), `PlainRecord has no derive attribute:\n${r.block}`);

      const textRes = await runC80(["shape", "PlainRecord", "--lang", "rust"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertTextHeader(textRes.stdout, r, "rust PlainRecord text");
    });

    await t.test("2.2 single-line #[derive(Debug, Clone, Default)] across doc/allow + transitive PutMode derive", async () => {
      const jsonRes = await runC80(["shape", "PutOptions", "--lang", "rust", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        jsonRes.status,
        0,
        `rust shape PutOptions must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidEnvelope(jsonRes, "rust PutOptions");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertShapeResultFields(r, {
        label: "rust PutOptions",
        ws: sb.ws,
        expectedTypeNames: "PutOptions",
        expectedLanguageId: "rust",
        expectedFileRel: "src/lib.rs",
        expectedLine: linePutOptions,
      });

      const putDef = r.defs.find((d) => d.name === "PutOptions");
      assert.ok(putDef, `PutOptions missing from result.defs: ${JSON.stringify(r.defs)}`);
      const singleDeriveRe =
        /#\[derive\(Debug,\s*Clone,\s*Default\)\]\s*\n\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+PutOptions\b/;
      assert.match(
        putDef.def,
        singleDeriveRe,
        `PutOptions defs[].def must include #[derive(Debug, Clone, Default)] immediately above struct PutOptions:\n${putDef.def}`
      );
      assert.match(
        r.block,
        singleDeriveRe,
        `PutOptions result.block must include #[derive(Debug, Clone, Default)] immediately above struct PutOptions:\n${r.block}`
      );

      // Transitive PutMode def inside PutOptions should also preserve its multi-line derive.
      const transitiveModeDef = r.defs.find((d) => d.name === "PutMode");
      const multiDeriveRe =
        /#\[derive\(\s*Debug,\s*Clone,\s*PartialEq,\s*Eq,?\s*\)\]\s*\n\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+PutMode\b/;
      if (transitiveModeDef) {
        assert.match(
          transitiveModeDef.def,
          multiDeriveRe,
          `transitive PutMode def must preserve multi-line #[derive(Debug, Clone, PartialEq, Eq)]:\n${transitiveModeDef.def}`
        );
      }

      const textRes = await runC80(["shape", "PutOptions", "--lang", "rust"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertTextHeader(textRes.stdout, r, "rust PutOptions text");
      assert.match(
        textRes.stdout,
        singleDeriveRe,
        `PutOptions text stdout must include #[derive(Debug, Clone, Default)] immediately above struct PutOptions:\n${textRes.stdout}`
      );
    });

    await t.test("2.3 multi-line #[derive(Debug, Clone, PartialEq, Eq)] across doc comments and #[cfg]/#[allow]", async () => {
      const jsonRes = await runC80(["shape", "PutMode", "--lang", "rust", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        jsonRes.status,
        0,
        `rust shape PutMode must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidEnvelope(jsonRes, "rust PutMode");
      assert.strictEqual(jsonRes.json.ok, true);
      const r = jsonRes.json.result;
      assertShapeResultFields(r, {
        label: "rust PutMode",
        ws: sb.ws,
        expectedTypeNames: "PutMode",
        expectedLanguageId: "rust",
        expectedFileRel: "src/lib.rs",
        expectedLine: linePutMode,
      });

      const modeDef = r.defs.find((d) => d.name === "PutMode");
      assert.ok(modeDef, `PutMode missing from result.defs: ${JSON.stringify(r.defs)}`);
      const multiDeriveRe =
        /#\[derive\(\s*Debug,\s*Clone,\s*PartialEq,\s*Eq,?\s*\)\]\s*\n\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+PutMode\b/;
      assert.match(
        modeDef.def,
        multiDeriveRe,
        `PutMode defs[].def must include multi-line #[derive(Debug, Clone, PartialEq, Eq)] immediately above enum PutMode:\n${modeDef.def}`
      );
      assert.match(
        r.block,
        multiDeriveRe,
        `PutMode result.block must include multi-line #[derive(Debug, Clone, PartialEq, Eq)] immediately above enum PutMode:\n${r.block}`
      );

      const textRes = await runC80(["shape", "PutMode", "--lang", "rust"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertTextHeader(textRes.stdout, r, "rust PutMode text");
      assert.match(
        textRes.stdout,
        multiDeriveRe,
        `PutMode text stdout must include multi-line #[derive(Debug, Clone, PartialEq, Eq)] immediately above enum PutMode:\n${textRes.stdout}`
      );
    });

    await t.test("2.4 --file disambiguation on ambiguous-symbol (exact file, same-dir module, unrelated dir)", async () => {
      // Ambiguous Error across src/lib.rs and src/sub.rs
      const ambigErr = await runC80(["shape", "Error", "--lang", "rust", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assertAmbiguousRefusal(ambigErr, "rust Error ambiguous", ["src/lib.rs", "src/sub.rs"]);

      // Exact file match: --file src/lib.rs
      const libErr = await runC80(["shape", "Error", "--file", "src/lib.rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        libErr.status,
        0,
        `rust Error --file src/lib.rs must exit 0; stdout=${libErr.stdout} stderr=${libErr.stderr}`
      );
      assertValidEnvelope(libErr, "rust Error --file src/lib.rs");
      assert.strictEqual(libErr.json.ok, true);
      assertShapeResultFields(libErr.json.result, {
        label: "rust Error --file src/lib.rs",
        ws: sb.ws,
        expectedTypeNames: "Error",
        expectedLanguageId: "rust",
        expectedFileRel: "src/lib.rs",
        expectedLine: lineRootError,
      });
      assert.ok(libErr.json.result.block.includes("root_code"), "src/lib.rs Error must contain root_code");
      assert.ok(!libErr.json.result.block.includes("sub_code"), "src/lib.rs Error must not contain sub_code");

      // Exact file match: --file src/sub.rs
      const subErr = await runC80(["shape", "Error", "--file", "src/sub.rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        subErr.status,
        0,
        `rust Error --file src/sub.rs must exit 0; stdout=${subErr.stdout} stderr=${subErr.stderr}`
      );
      assertValidEnvelope(subErr, "rust Error --file src/sub.rs");
      assert.strictEqual(subErr.json.ok, true);
      assertShapeResultFields(subErr.json.result, {
        label: "rust Error --file src/sub.rs",
        ws: sb.ws,
        expectedTypeNames: "Error",
        expectedLanguageId: "rust",
        expectedFileRel: "src/sub.rs",
        expectedLine: lineSubError,
      });
      assert.ok(subErr.json.result.block.includes("sub_code"), "src/sub.rs Error must contain sub_code");
      assert.ok(!subErr.json.result.block.includes("root_code"), "src/sub.rs Error must not contain root_code");

      // Ambiguous Packet across src/pkg_a/types.rs and src/pkg_b/mod.rs
      const ambigPkt = await runC80(["shape", "Packet", "--lang", "rust", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assertAmbiguousRefusal(ambigPkt, "rust Packet ambiguous", ["src/pkg_a/types.rs", "src/pkg_b/mod.rs"]);

      // Same-directory sibling file preference: --file src/pkg_a/helper.rs
      const sibPkt = await runC80(["shape", "Packet", "--file", "src/pkg_a/helper.rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        sibPkt.status,
        0,
        `rust Packet --file src/pkg_a/helper.rs must exit 0 (same-dir disambiguation); stdout=${sibPkt.stdout} stderr=${sibPkt.stderr}`
      );
      assertValidEnvelope(sibPkt, "rust Packet --file sibling");
      assert.strictEqual(sibPkt.json.ok, true);
      assertShapeResultFields(sibPkt.json.result, {
        label: "rust Packet --file sibling",
        ws: sb.ws,
        expectedTypeNames: "Packet",
        expectedLanguageId: "rust",
        expectedFileRel: "src/pkg_a/types.rs",
        expectedLine: linePacketA,
      });
      assert.ok(sibPkt.json.result.block.includes("alpha_id"), "same-dir sibling must resolve pkg_a Packet");
      assert.ok(!sibPkt.json.result.block.includes("beta_tag"), "same-dir sibling must not resolve pkg_b Packet");

      // Third unrelated directory remains ambiguous-symbol
      const unrelPkt = await runC80(["shape", "Packet", "--file", "src/pkg_c/mod.rs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assertAmbiguousRefusal(unrelPkt, "rust Packet --file unrelated", ["src/pkg_a/types.rs", "src/pkg_b/mod.rs"]);
    });
  });
});

// ===========================================================================
// Suite 3: Go multi-package fixture (gracefully skips ONLY if go or gopls is absent)
//   Modeled on Badger's root + table/ + options/ layout:
//   - Multi-package `Options` -> ambiguous-symbol (never not-found)
//   - `--file` disambiguation (exact file, same-package sibling, unrelated pkg)
//   - Qualified `table.Options` and `table.Table` (non-empty fields/methods + definedLine + importLine)
//   - Exported-first method & struct field priority (20 unexported helpers + 3 exported + 4 fields)
//   - Go `const` enum variants (`Mode` and `options.CompressionType`) without unrelated const leakage
// ===========================================================================

test("Phase 1 [Go]: multi-package Options ambiguity, --file, qualified pkg.Type, exported-first priority, and const enums", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not found on PATH");
    return;
  }

  await withIsolatedWorkspace("go", async (sb) => {
    const goMod = ["module example.com/badger", "", "go 1.21", ""].join("\n");

    const rootOptionsGo = [
      "package badger",
      "",
      'import "example.com/badger/options"',
      "",
      "// Unrelated constant that must not leak into Mode enum extraction.",
      "const UnrelatedMagic = 999",
      "",
      "type OtherKind int",
      "",
      "const (",
      "\tOtherAlpha OtherKind = iota",
      "\tOtherBeta",
      ")",
      "",
      "// Mode controls durability behavior.",
      "type Mode int",
      "",
      "const (",
      "\tModeOff Mode = iota",
      "\tModeFast",
      "\tModeStrict",
      ")",
      "",
      "// Options configures the root database.",
      "type Options struct {",
      "\tDir         string",
      "\tValueDir    string",
      "\tCompression options.CompressionType",
      "\tSyncMode    Mode",
      "}",
      "",
      "func DefaultOptions(dir string) Options {",
      "\treturn Options{Dir: dir, ValueDir: dir, Compression: options.Snappy, SyncMode: ModeFast}",
      "}",
      "",
    ].join("\n");

    // 20 unexported helper methods placed physically BEFORE 3 exported methods to
    // guarantee document-order truncation starves exported surface unless partitioned.
    const helperMethods = [];
    for (let i = 1; i <= 20; i += 1) {
      const num = String(i).padStart(2, "0");
      helperMethods.push(`func (wb *WriteBatch) helper${num}() int { return ${i} }`);
    }

    const batchGo = [
      "package badger",
      "",
      "// WriteBatch groups multiple mutations for bulk commit.",
      "type WriteBatch struct {",
      "\tMaxBatchSize int64",
      "\tPendingCount int",
      "\tLabel        string",
      "\tSynced       bool",
      "}",
      "",
      ...helperMethods,
      "",
      "func (wb *WriteBatch) Flush() error { return nil }",
      "func (wb *WriteBatch) SetEntry(key []byte, val []byte) error { return nil }",
      "func (wb *WriteBatch) Commit() error { return nil }",
      "",
    ].join("\n");

    const optionsPkgGo = [
      "package options",
      "",
      "// CompressionType specifies how a block should be compressed.",
      "type CompressionType uint32",
      "",
      "const (",
      "\tNone CompressionType = iota",
      "\tSnappy",
      "\tZSTD",
      ")",
      "",
    ].join("\n");

    const tableGo = [
      "package table",
      "",
      'import "example.com/badger/options"',
      "",
      "// Options configures an individual SSTable.",
      "type Options struct {",
      "\tBlockSize     int",
      "\tBloomFalsePos float64",
      "\tCompression   options.CompressionType",
      "\tTableCapacity uint64",
      "}",
      "",
      "// Table represents an immutable sorted string table.",
      "type Table struct {",
      "\tID       uint64",
      "\tFilename string",
      "\tOpts     Options",
      "}",
      "",
      "func (t *Table) Size() int64 { return 0 }",
      "func (t *Table) KeyCount() uint32 { return 0 }",
      "",
    ].join("\n");

    const tableHelperGo = [
      "package table",
      "",
      "func DefaultBlockSize(o Options) int {",
      "\treturn o.BlockSize",
      "}",
      "",
    ].join("\n");

    const utilGo = [
      "package util",
      "",
      "func Clamp(v, lo, hi int) int {",
      "\tif v < lo {",
      "\t\treturn lo",
      "\t}",
      "\tif v > hi {",
      "\t\treturn hi",
      "\t}",
      "\treturn v",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "go.mod": goMod,
      "options.go": rootOptionsGo,
      "batch.go": batchGo,
      "options/compression.go": optionsPkgGo,
      "table/table.go": tableGo,
      "table/helper.go": tableHelperGo,
      "util/util.go": utilGo,
    });

    const lineMode = lineOf(rootOptionsGo, /^type Mode int\b/);
    const lineWriteBatch = lineOf(batchGo, /^type WriteBatch struct\b/);
    const lineCompressionType = lineOf(optionsPkgGo, /^type CompressionType uint32\b/);
    const lineTableOptions = lineOf(tableGo, /^type Options struct\b/);
    const lineTable = lineOf(tableGo, /^type Table struct\b/);

    const goEnv = { GOPROXY: "off", GOWORK: "off" };

    await t.test("3.1 multi-package Options returns ambiguous-symbol listing options.go and table/table.go (never not-found)", async () => {
      const jsonRes = await runC80(
        ["shape", "Options", "--lang", "go", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 75000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assertAmbiguousRefusal(jsonRes, "go Options ambiguous JSON", ["options.go", "table/table.go"]);

      const textRes = await runC80(["shape", "Options", "--lang", "go"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        textRes.status,
        2,
        `go Options ambiguous text must exit 2; stdout=${textRes.stdout} stderr=${textRes.stderr}`
      );
      const combined = `${textRes.stdout}\n${textRes.stderr}`;
      assert.ok(combined.includes("options.go"), `go Options ambiguous text must mention options.go:\n${combined}`);
      assert.ok(combined.includes("table/table.go"), `go Options ambiguous text must mention table/table.go:\n${combined}`);
      assert.ok(
        !/not-found/i.test(combined),
        `go Options ambiguous text must never report not-found:\n${combined}`
      );
    });

    await t.test("3.2 --file disambiguation on Options (exact file, same-package sibling, unrelated package)", async () => {
      // Exact declaring file: table/table.go (JSON + text)
      const exactJson = await runC80(["shape", "Options", "--file", "table/table.go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        exactJson.status,
        0,
        `go Options --file table/table.go must exit 0; stdout=${exactJson.stdout} stderr=${exactJson.stderr}`
      );
      assertValidEnvelope(exactJson, "go Options --file table/table.go");
      assert.strictEqual(exactJson.json.ok, true);
      const r = exactJson.json.result;
      assertShapeResultFields(r, {
        label: "go Options --file table/table.go",
        ws: sb.ws,
        expectedTypeNames: "Options",
        expectedLanguageId: "go",
        expectedFileRel: "table/table.go",
        expectedLine: lineTableOptions,
      });
      for (const field of ["BlockSize", "BloomFalsePos", "Compression", "TableCapacity"]) {
        assert.ok(r.block.includes(field), `table.Options block must include field ${field}:\n${r.block}`);
      }
      assert.ok(!r.block.includes("ValueDir"), `table.Options must not include root Options field ValueDir:\n${r.block}`);

      const exactText = await runC80(["shape", "Options", "--file", "table/table.go"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(exactText.status, 0);
      assertTextHeader(exactText.stdout, r, "go Options --file table/table.go text");

      // Same-package sibling file: table/helper.go
      const siblingRes = await runC80(["shape", "Options", "--file", "table/helper.go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        siblingRes.status,
        0,
        `go Options --file table/helper.go must exit 0 (same-package preference); stdout=${siblingRes.stdout} stderr=${siblingRes.stderr}`
      );
      assertValidEnvelope(siblingRes, "go Options --file table/helper.go");
      assert.strictEqual(siblingRes.json.ok, true);
      assertShapeResultFields(siblingRes.json.result, {
        label: "go Options --file table/helper.go",
        ws: sb.ws,
        expectedTypeNames: "Options",
        expectedLanguageId: "go",
        expectedFileRel: "table/table.go",
        expectedLine: lineTableOptions,
      });
      assert.ok(siblingRes.json.result.block.includes("BlockSize"));
      assert.ok(!siblingRes.json.result.block.includes("ValueDir"));

      // Unrelated third package: util/util.go remains ambiguous-symbol
      const unrelRes = await runC80(["shape", "Options", "--file", "util/util.go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assertAmbiguousRefusal(unrelRes, "go Options --file util/util.go", ["options.go", "table/table.go"]);
    });

    await t.test("3.3 qualified pkg.Type addressing (table.Options and table.Table) returns non-empty fields/methods + importLine", async () => {
      // table.Options (JSON + text)
      const optJson = await runC80(["shape", "table.Options", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        optJson.status,
        0,
        `go shape table.Options must exit 0; stdout=${optJson.stdout} stderr=${optJson.stderr}`
      );
      assertValidEnvelope(optJson, "go table.Options");
      assert.strictEqual(optJson.json.ok, true);
      const optR = optJson.json.result;
      assertShapeResultFields(optR, {
        label: "go table.Options",
        ws: sb.ws,
        expectedTypeNames: ["table.Options", "Options"],
        expectedLanguageId: "go",
        expectedFileRel: "table/table.go",
        expectedLine: lineTableOptions,
      });
      assert.strictEqual(typeof optR.importLine, "string", "table.Options must populate importLine");
      assert.ok(
        optR.importLine.includes("example.com/badger/table"),
        `table.Options importLine must reference example.com/badger/table, got ${JSON.stringify(optR.importLine)}`
      );
      for (const field of ["BlockSize", "BloomFalsePos", "Compression", "TableCapacity"]) {
        assert.ok(optR.block.includes(field), `table.Options block must include ${field}:\n${optR.block}`);
      }
      assert.ok(!optR.block.includes("ValueDir"), `table.Options must not resolve root Options:\n${optR.block}`);

      const optText = await runC80(["shape", "table.Options", "--lang", "go"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(optText.status, 0);
      assertTextHeader(optText.stdout, optR, "go table.Options text");

      // table.Table (fields + methods, never empty exit 0)
      const tblJson = await runC80(["shape", "table.Table", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        tblJson.status,
        0,
        `go shape table.Table must exit 0; stdout=${tblJson.stdout} stderr=${tblJson.stderr}`
      );
      assertValidEnvelope(tblJson, "go table.Table");
      assert.strictEqual(tblJson.json.ok, true);
      const tblR = tblJson.json.result;
      assertShapeResultFields(tblR, {
        label: "go table.Table",
        ws: sb.ws,
        expectedTypeNames: ["table.Table", "Table"],
        expectedLanguageId: "go",
        expectedFileRel: "table/table.go",
        expectedLine: lineTable,
      });
      assert.strictEqual(typeof tblR.importLine, "string", "table.Table must populate importLine");
      assert.ok(
        tblR.importLine.includes("example.com/badger/table"),
        `table.Table importLine must reference example.com/badger/table, got ${JSON.stringify(tblR.importLine)}`
      );
      for (const member of ["ID", "Filename", "Opts", "Size", "KeyCount"]) {
        assert.ok(tblR.block.includes(member), `table.Table block must include ${member}:\n${tblR.block}`);
      }
    });

    await t.test("3.4 exported-first member & field priority on WriteBatch (20 unexported helpers + 3 exported + 4 fields)", async () => {
      const wbJson = await runC80(["shape", "WriteBatch", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        wbJson.status,
        0,
        `go shape WriteBatch must exit 0; stdout=${wbJson.stdout} stderr=${wbJson.stderr}`
      );
      assertValidEnvelope(wbJson, "go WriteBatch");
      assert.strictEqual(wbJson.json.ok, true);
      const wb = wbJson.json.result;
      assertShapeResultFields(wb, {
        label: "go WriteBatch",
        ws: sb.ws,
        expectedTypeNames: "WriteBatch",
        expectedLanguageId: "go",
        expectedFileRel: "batch.go",
        expectedLine: lineWriteBatch,
      });

      // All 4 struct fields MUST survive in both defs and block.
      const combinedDefs = wb.defs.map((d) => d.def).join("\n");
      for (const field of ["MaxBatchSize", "PendingCount", "Label", "Synced"]) {
        assert.ok(
          combinedDefs.includes(field),
          `WriteBatch result.defs must preserve struct field ${field}:\n${combinedDefs}`
        );
        assert.ok(
          wb.block.includes(field),
          `WriteBatch block must preserve struct field ${field} (never starved by unexported methods):\n${wb.block}`
        );
      }
      // All 3 exported methods MUST survive in block ahead of the 20 unexported helpers.
      for (const method of ["Flush", "SetEntry", "Commit"]) {
        assert.ok(
          wb.block.includes(method),
          `WriteBatch block must preserve exported method ${method} ahead of 20 unexported helpers:\n${wb.block}`
        );
      }

      const wbText = await runC80(["shape", "WriteBatch", "--lang", "go"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(wbText.status, 0);
      assertTextHeader(wbText.stdout, wb, "go WriteBatch text");
      for (const required of ["MaxBatchSize", "PendingCount", "Label", "Synced", "Flush", "SetEntry", "Commit"]) {
        assert.ok(
          wbText.stdout.includes(required),
          `WriteBatch text output must include ${required}:\n${wbText.stdout}`
        );
      }
    });

    await t.test("3.5 Go const enum variants (Mode and options.CompressionType) without leaking unrelated consts", async () => {
      // Root package Mode enum
      const modeJson = await runC80(["shape", "Mode", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        modeJson.status,
        0,
        `go shape Mode must exit 0; stdout=${modeJson.stdout} stderr=${modeJson.stderr}`
      );
      assertValidEnvelope(modeJson, "go Mode");
      assert.strictEqual(modeJson.json.ok, true);
      const mode = modeJson.json.result;
      assertShapeResultFields(mode, {
        label: "go Mode",
        ws: sb.ws,
        expectedTypeNames: "Mode",
        expectedLanguageId: "go",
        expectedFileRel: "options.go",
        expectedLine: lineMode,
      });
      for (const variant of ["ModeOff", "ModeFast", "ModeStrict"]) {
        const re = new RegExp(`\\b${variant}\\b`);
        assert.match(mode.block, re, `Mode result.block must surface const enum variant ${variant}:\n${mode.block}`);
      }
      for (const unrelated of ["UnrelatedMagic", "OtherAlpha", "OtherBeta"]) {
        assert.ok(
          !mode.block.includes(unrelated),
          `Mode result.block must NOT leak unrelated const ${unrelated}:\n${mode.block}`
        );
      }

      const modeText = await runC80(["shape", "Mode", "--lang", "go"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(modeText.status, 0);
      assertTextHeader(modeText.stdout, mode, "go Mode text");
      for (const variant of ["ModeOff", "ModeFast", "ModeStrict"]) {
        assert.match(modeText.stdout, new RegExp(`\\b${variant}\\b`), `Mode text must surface ${variant}:\n${modeText.stdout}`);
      }

      // Qualified subpackage options.CompressionType enum
      const qCompJson = await runC80(["shape", "options.CompressionType", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        qCompJson.status,
        0,
        `go shape options.CompressionType must exit 0; stdout=${qCompJson.stdout} stderr=${qCompJson.stderr}`
      );
      assertValidEnvelope(qCompJson, "go options.CompressionType");
      assert.strictEqual(qCompJson.json.ok, true);
      const qComp = qCompJson.json.result;
      assertShapeResultFields(qComp, {
        label: "go options.CompressionType",
        ws: sb.ws,
        expectedTypeNames: ["options.CompressionType", "CompressionType"],
        expectedLanguageId: "go",
        expectedFileRel: "options/compression.go",
        expectedLine: lineCompressionType,
      });
      assert.strictEqual(typeof qComp.importLine, "string", "options.CompressionType must populate importLine");
      assert.ok(
        qComp.importLine.includes("example.com/badger/options"),
        `options.CompressionType importLine must reference example.com/badger/options, got ${JSON.stringify(qComp.importLine)}`
      );
      for (const variant of ["None", "Snappy", "ZSTD"]) {
        const re = new RegExp(`\\b${variant}\\b`);
        assert.match(qComp.block, re, `options.CompressionType block must surface ${variant}:\n${qComp.block}`);
      }

      // Unique unqualified CompressionType enum
      const uCompJson = await runC80(["shape", "CompressionType", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(
        uCompJson.status,
        0,
        `go shape CompressionType must exit 0; stdout=${uCompJson.stdout} stderr=${uCompJson.stderr}`
      );
      assertValidEnvelope(uCompJson, "go CompressionType");
      assert.strictEqual(uCompJson.json.ok, true);
      assertShapeResultFields(uCompJson.json.result, {
        label: "go CompressionType",
        ws: sb.ws,
        expectedTypeNames: "CompressionType",
        expectedLanguageId: "go",
        expectedFileRel: "options/compression.go",
        expectedLine: lineCompressionType,
      });
      for (const variant of ["None", "Snappy", "ZSTD"]) {
        assert.match(
          uCompJson.json.result.block,
          new RegExp(`\\b${variant}\\b`),
          `CompressionType block must surface ${variant}:\n${uCompJson.json.result.block}`
        );
      }
    });
  });
});
