"use strict";

// Blind Oracle contract tests for session-v83 Phase 1:
//   1. Frontier-default lift on `c80 shape` (default 4000 tok / B_MAX=48 / N_MAX=48)
//   2. `c80 outline` across TypeScript, Rust, Go, and Python
//   3. `c80 body` across TypeScript, Rust, Go, and Python
//   4. Round-trip invariant: `c80 outline` qualifiedNames -> `c80 body <file>::<qualifiedName>`
//
// Black-box only. Nothing here reads src/**. Every test drives the built
// `node dist/c80.cjs ...` bundle against self-contained throwaway fixtures,
// asserting both JSON envelopes and text output, plus failure paths and exit codes.
//
// Bound strictly to session-v83/goal.md ("Hard Constraints", "Frozen Wire & CLI
// Contract #1, #2, #4", and "Phase 1 -> Blind Oracle Tests").
//
// Isolation: every test workspace creates a fresh 0700 C80_RUNTIME_DIR via
// fs.realpathSync(fs.mkdtempSync(...)) with short socket paths (< 100 bytes),
// pins C80_IDLE_MS=600000, stops its daemon with `c80 stop --root ...` in
// finally, and test.after kills any surviving tracked pids.
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p1-oracle.test.cjs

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

const VALID_SYMBOL_KINDS = new Set([
  "module",
  "class",
  "struct",
  "interface",
  "trait",
  "enum",
  "type",
  "impl",
  "function",
  "method",
  "constructor",
  "constant",
  "variable",
  "field",
  "other",
]);

const ROUNDTRIP_BODY_KINDS = new Set([
  "module",
  "class",
  "struct",
  "interface",
  "trait",
  "enum",
  "type",
  "function",
  "method",
  "constructor",
  "constant",
]);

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

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
    fs.mkdtempSync(path.join(os.tmpdir(), `c83-${tag}-r-`))
  );
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "c80d.sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`
  );

  const ws = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c83-${tag}-w-`))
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

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assert.ok(res.json && typeof res.json === "object", `${label}: JSON envelope must be an object`);
  assert.strictEqual(
    res.json.command,
    expectedCommand,
    `${label}: envelope.command must be "${expectedCommand}", got ${JSON.stringify(res.json.command)}`
  );
  assert.ok(res.json.meta && typeof res.json.meta === "object", `${label}: envelope.meta must be an object`);
  assert.strictEqual(
    typeof res.json.meta.workspaceRoot,
    "string",
    `${label}: envelope.meta.workspaceRoot must be a string`
  );
  assert.ok(Array.isArray(res.json.meta.warnings), `${label}: envelope.meta.warnings must be an array`);
}

function assertRefusal(res, label, expectedCommand, expectedCode) {
  assert.strictEqual(
    res.status,
    2,
    `${label}: expected exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assertValidEnvelope(res, label, expectedCommand);
  assert.strictEqual(res.json.ok, false, `${label}: envelope.ok must be false`);
  assert.ok(res.json.error && typeof res.json.error === "object", `${label}: envelope.error must be present`);
  assert.strictEqual(
    res.json.error.code,
    expectedCode,
    `${label}: error.code must be "${expectedCode}", got ${JSON.stringify(res.json.error)}`
  );
  assert.ok(
    typeof res.json.error.message === "string" && res.json.error.message.trim().length > 0,
    `${label}: error.message must be a non-empty string`
  );
}

function flattenOutlineSymbols(symbols, parent = null) {
  const out = [];
  for (const sym of symbols || []) {
    out.push({ sym, parent });
    if (Array.isArray(sym.children) && sym.children.length > 0) {
      out.push(...flattenOutlineSymbols(sym.children, sym));
    }
  }
  return out;
}

function findOutlineSymbol(symbols, qualifiedName) {
  const found = flattenOutlineSymbols(symbols).find((e) => e.sym.qualifiedName === qualifiedName);
  return found ? found.sym : undefined;
}

function assertOutlineSymbolTree(symbols, totalLines, label) {
  assert.ok(Array.isArray(symbols), `${label}: symbols must be an array`);
  for (const sym of symbols) {
    assert.ok(sym && typeof sym === "object", `${label}: symbol entry must be an object`);
    assert.ok(
      typeof sym.name === "string" && sym.name.trim().length > 0,
      `${label}: sym.name must be non-empty string, got ${JSON.stringify(sym)}`
    );
    assert.ok(
      typeof sym.qualifiedName === "string" && sym.qualifiedName.trim().length > 0,
      `${label}: sym.qualifiedName must be non-empty string, got ${JSON.stringify(sym)}`
    );
    assert.ok(
      VALID_SYMBOL_KINDS.has(sym.kind),
      `${label}: sym.kind for ${sym.qualifiedName} must be valid OutlineSymbolKind, got ${JSON.stringify(sym.kind)}`
    );
    assert.ok(
      typeof sym.signature === "string" && sym.signature.trim().length > 0,
      `${label}: sym.signature for ${sym.qualifiedName} must be non-empty string, got ${JSON.stringify(sym.signature)}`
    );
    assert.ok(
      !/[\r\n]/.test(sym.signature),
      `${label}: sym.signature for ${sym.qualifiedName} must be single-line, got ${JSON.stringify(sym.signature)}`
    );
    assert.ok(
      Number.isInteger(sym.startLine) && sym.startLine >= 1,
      `${label}: sym.startLine for ${sym.qualifiedName} must be >= 1 integer, got ${JSON.stringify(sym.startLine)}`
    );
    assert.ok(
      Number.isInteger(sym.endLine) && sym.endLine >= sym.startLine && sym.endLine <= totalLines,
      `${label}: sym.endLine (${sym.endLine}) must satisfy startLine (${sym.startLine}) <= endLine <= totalLines (${totalLines}) for ${sym.qualifiedName}`
    );
    assert.ok(
      Number.isInteger(sym.defLine) && sym.defLine >= sym.startLine && sym.defLine <= sym.endLine,
      `${label}: sym.defLine (${sym.defLine}) must satisfy startLine (${sym.startLine}) <= defLine <= endLine (${sym.endLine}) for ${sym.qualifiedName}`
    );
    assert.strictEqual(
      typeof sym.exported,
      "boolean",
      `${label}: sym.exported for ${sym.qualifiedName} must be boolean, got ${typeof sym.exported}`
    );
    if (sym.doc !== undefined) {
      assert.strictEqual(
        typeof sym.doc,
        "string",
        `${label}: sym.doc for ${sym.qualifiedName} must be string when present`
      );
      assert.strictEqual(
        sym.doc,
        sym.doc.trim(),
        `${label}: sym.doc for ${sym.qualifiedName} must be trimmed, got ${JSON.stringify(sym.doc)}`
      );
      assert.ok(
        sym.doc.length > 0 && sym.doc.length <= 240,
        `${label}: sym.doc for ${sym.qualifiedName} must have 1..240 chars, got len=${sym.doc.length}: ${JSON.stringify(sym.doc)}`
      );
      assert.ok(
        !/[\r\n]/.test(sym.doc),
        `${label}: sym.doc for ${sym.qualifiedName} must be single-line summary, got ${JSON.stringify(sym.doc)}`
      );
    }
    if (sym.children !== undefined) {
      assertOutlineSymbolTree(sym.children, totalLines, `${label}.${sym.qualifiedName}.children`);
    }
  }
}

function assertOutlineResultFields(r, { label, ws, fileRel, languageId, diskContent }) {
  assert.ok(r && typeof r === "object", `${label}: result must be an object`);
  const expectedAbs = fs.realpathSync(path.join(ws, fileRel));
  assert.strictEqual(typeof r.file, "string", `${label}: result.file must be string`);
  assert.ok(path.isAbsolute(r.file), `${label}: result.file must be absolute, got ${JSON.stringify(r.file)}`);
  assert.strictEqual(
    fs.realpathSync(r.file),
    expectedAbs,
    `${label}: result.file must resolve to ${expectedAbs}, got ${JSON.stringify(r.file)}`
  );
  assert.strictEqual(
    r.languageId,
    languageId,
    `${label}: result.languageId must be "${languageId}", got ${JSON.stringify(r.languageId)}`
  );

  const nonTrailingLines = diskContent.endsWith("\n")
    ? diskContent.slice(0, -1).split("\n").length
    : diskContent.split("\n").length;
  assert.ok(
    Number.isInteger(r.totalLines) &&
      r.totalLines >= nonTrailingLines &&
      r.totalLines <= nonTrailingLines + 1,
    `${label}: result.totalLines must match file line count (${nonTrailingLines} or ${nonTrailingLines + 1}), got ${JSON.stringify(r.totalLines)}`
  );
  assert.strictEqual(typeof r.truncated, "boolean", `${label}: result.truncated must be boolean`);
  assert.ok(
    Number.isInteger(r.omittedCount) && r.omittedCount >= 0,
    `${label}: result.omittedCount must be non-negative integer, got ${JSON.stringify(r.omittedCount)}`
  );
  assertOutlineSymbolTree(r.symbols, r.totalLines, label);
}

function assertOutlineTextFormat(stdout, r, fileRel, label) {
  const firstLine = (stdout || "").split(/\r?\n/).find((l) => l.trim().length > 0) || "";
  const relHeader = `${fileRel} (${r.languageId}, ${r.totalLines} lines)`;
  const absHeader = `${r.file} (${r.languageId}, ${r.totalLines} lines)`;
  assert.ok(
    firstLine.trim() === relHeader || firstLine.trim() === absHeader,
    `${label}: outline text header must be ${JSON.stringify(relHeader)} or ${JSON.stringify(absHeader)}, got ${JSON.stringify(firstLine)}\nstdout:\n${stdout}`
  );
  for (const sym of r.symbols) {
    const rangeTag = `L${sym.startLine}-L${sym.endLine}`;
    assert.ok(
      stdout.includes(rangeTag),
      `${label}: outline text missing range tag ${rangeTag} for ${sym.qualifiedName}\nstdout:\n${stdout}`
    );
    assert.ok(
      stdout.includes(sym.signature),
      `${label}: outline text missing signature ${JSON.stringify(sym.signature)} for ${sym.qualifiedName}\nstdout:\n${stdout}`
    );
  }
}

function assertBodyResultFields(r, { label, ws, fileRel, languageId, diskContent }) {
  assert.ok(r && typeof r === "object", `${label}: BodyResult must be an object`);
  assert.ok(
    typeof r.symbol === "string" && r.symbol.trim().length > 0,
    `${label}: result.symbol must be non-empty string, got ${JSON.stringify(r.symbol)}`
  );
  assert.ok(
    VALID_SYMBOL_KINDS.has(r.kind),
    `${label}: result.kind must be valid OutlineSymbolKind, got ${JSON.stringify(r.kind)}`
  );
  const expectedAbs = fs.realpathSync(path.join(ws, fileRel));
  assert.strictEqual(typeof r.file, "string", `${label}: result.file must be string`);
  assert.ok(path.isAbsolute(r.file), `${label}: result.file must be absolute, got ${JSON.stringify(r.file)}`);
  assert.strictEqual(
    fs.realpathSync(r.file),
    expectedAbs,
    `${label}: result.file must resolve to ${expectedAbs}, got ${JSON.stringify(r.file)}`
  );
  assert.strictEqual(
    r.languageId,
    languageId,
    `${label}: result.languageId must be "${languageId}", got ${JSON.stringify(r.languageId)}`
  );
  assert.ok(
    Number.isInteger(r.startLine) && r.startLine >= 1,
    `${label}: result.startLine must be >= 1 integer, got ${JSON.stringify(r.startLine)}`
  );
  assert.ok(
    Number.isInteger(r.endLine) && r.endLine >= r.startLine,
    `${label}: result.endLine (${r.endLine}) must be >= startLine (${r.startLine})`
  );
  assert.ok(
    Number.isInteger(r.defLine) && r.defLine >= 1,
    `${label}: result.defLine must be >= 1 integer, got ${JSON.stringify(r.defLine)}`
  );
  assert.strictEqual(typeof r.truncated, "boolean", `${label}: result.truncated must be boolean`);
  const shownLines = r.endLine - r.startLine + 1;
  assert.ok(
    Number.isInteger(r.totalSymbolLines) && r.totalSymbolLines >= shownLines,
    `${label}: result.totalSymbolLines (${r.totalSymbolLines}) must be >= shownLines (${shownLines})`
  );
  if (!r.truncated) {
    assert.strictEqual(
      r.totalSymbolLines,
      shownLines,
      `${label}: when truncated === false, totalSymbolLines (${r.totalSymbolLines}) must equal endLine - startLine + 1 (${shownLines})`
    );
    assert.ok(
      r.defLine >= r.startLine && r.defLine <= r.endLine,
      `${label}: when untruncated, defLine (${r.defLine}) must lie in [startLine=${r.startLine}, endLine=${r.endLine}]`
    );
  }
  assert.strictEqual(typeof r.body, "string", `${label}: result.body must be string`);

  // Exact raw disk match for lines startLine..endLine (no line-number prefixes).
  const diskLines = diskContent.replace(/\r\n/g, "\n").split("\n");
  const expectedSlice = diskLines.slice(r.startLine - 1, r.endLine).join("\n");
  const actualNormalized = r.body.replace(/\r\n/g, "\n").replace(/\n$/, "");
  assert.strictEqual(
    actualNormalized,
    expectedSlice,
    `${label}: result.body must exactly match disk lines ${r.startLine}..${r.endLine}\n--- actual ---\n${actualNormalized}\n--- expected ---\n${expectedSlice}`
  );
}

function assertBodyTextFormat(stdout, r, fileRel, diskContent, label) {
  const lines = (stdout || "").replace(/\r\n/g, "\n").split("\n");
  const firstIdx = lines.findIndex((l) => l.trim().length > 0);
  assert.ok(firstIdx >= 0, `${label}: body text stdout must be non-empty`);
  const header = lines[firstIdx].trim();
  const relHeader = `${r.symbol} (${r.kind}, ${r.languageId}) in ${fileRel}:${r.startLine}-${r.endLine}`;
  const absHeader = `${r.symbol} (${r.kind}, ${r.languageId}) in ${r.file}:${r.startLine}-${r.endLine}`;
  assert.ok(
    header === relHeader || header === absHeader,
    `${label}: body text header must be ${JSON.stringify(relHeader)} or ${JSON.stringify(absHeader)}, got ${JSON.stringify(header)}\nstdout:\n${stdout}`
  );

  const diskLines = diskContent.replace(/\r\n/g, "\n").split("\n");
  const bodySection = lines.slice(firstIdx + 1);
  for (let ln = r.startLine; ln <= r.endLine; ln += 1) {
    const expectedText = diskLines[ln - 1];
    const lineRe =
      expectedText === ""
        ? new RegExp(`^\\s*${ln} \\| ?$`)
        : new RegExp(`^\\s*${ln} \\| ${escapeRegExp(expectedText)}$`);
    assert.ok(
      bodySection.some((l) => lineRe.test(l)),
      `${label}: body text missing numbered line ${ln} matching ${lineRe}\nstdout:\n${stdout}`
    );
  }
}

function assertNoLeakedTokens(text, banned, label) {
  for (const token of banned) {
    assert.ok(
      !text.includes(token),
      `${label}: unexpected leaked token ${JSON.stringify(token)} in output:\n${text}`
    );
  }
}

function collectRoundTripSymbols(outlineSymbols) {
  const entries = flattenOutlineSymbols(outlineSymbols);
  return entries
    .filter(({ sym, parent }) => {
      if (!ROUNDTRIP_BODY_KINDS.has(sym.kind)) return false;
      // Exclude enum variant members (not standalone declarations for `body`).
      if (parent && parent.kind === "enum") return false;
      return true;
    })
    .map(({ sym }) => sym);
}

// ===========================================================================
// Suite 1: Frontier `c80 shape` default lift (runs unconditionally)
//   - Wide TS interface with 8 distinct nested field types (> B_MAX=4, > N_MAX=6, > 600 tok)
//   - Default budget resolves ALL 8 nested types + root (9 defs), zero dropped
//   - Explicit tight `--budget 20` drops honestly via `droppedBy`
//   - Invalid `--budget` values (`0`, `-1`, `3.5`, `abc`) refuse with exit 2 `usage`
// ===========================================================================

test("Phase 1 [Frontier shape default lift]: wide struct resolves all 8 nested types by default, honors --budget 20, refuses invalid budgets", async (t) => {
  await withIsolatedWorkspace("sh", async (sb) => {
    linkTypeScript(sb.ws);

    const nestedTypes = [];
    for (let i = 1; i <= 8; i += 1) {
      nestedTypes.push(
        [
          `export interface Nested${i} {`,
          `  nested${i}PrimaryKey: string;`,
          `  nested${i}SecondaryKey: string;`,
          `  nested${i}SequenceNumber: number;`,
          `  nested${i}RetryThreshold: number;`,
          `  nested${i}EnabledFlag: boolean;`,
          `  nested${i}ChecksumDigest: string;`,
          `  nested${i}RegionLabel: string;`,
          `  nested${i}OwnerNamespace: string;`,
          `  nested${i}PayloadBytes: number;`,
          `}`,
        ].join("\n")
      );
    }

    const wideSrc = [
      "// Wide root interface with 8 distinct nested field types.",
      "",
      ...nestedTypes.flatMap((blk) => [blk, ""]),
      "export interface WideRoot {",
      "  rootId: string;",
      "  part1: Nested1;",
      "  part2: Nested2;",
      "  part3: Nested3;",
      "  part4: Nested4;",
      "  part5: Nested5;",
      "  part6: Nested6;",
      "  part7: Nested7;",
      "  part8: Nested8;",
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
      "src/wide.ts": wideSrc,
    });

    const lineWideRoot = lineOf(wideSrc, /^export interface WideRoot\b/);

    await t.test("1.1 default c80 shape resolves WideRoot + all 8 Nested1..Nested8 defs without local-30B truncation", async () => {
      const res = await runC80(
        ["shape", "WideRoot", "--file", "src/wide.ts", "--wait-ready", "30000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        res.status,
        0,
        `default shape WideRoot must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
      );
      assertValidEnvelope(res, "shape WideRoot default", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assert.strictEqual(r.typeName, "WideRoot");
      assert.strictEqual(r.languageId, "typescript");
      assert.strictEqual(fs.realpathSync(r.definedIn), fs.realpathSync(path.join(sb.ws, "src/wide.ts")));
      assert.strictEqual(r.definedLine, lineWideRoot);
      assert.ok(Array.isArray(r.defs), "result.defs must be an array");
      assert.ok(Array.isArray(r.dropped), "result.dropped must be an array");
      assert.ok(Array.isArray(r.droppedBy), "result.droppedBy must be an array");

      const defsByName = new Map(r.defs.map((d) => [d.name, d.def]));
      assert.ok(defsByName.has("WideRoot"), `WideRoot missing from defs: ${JSON.stringify([...defsByName.keys()])}`);
      for (let i = 1; i <= 8; i += 1) {
        const name = `Nested${i}`;
        assert.ok(
          defsByName.has(name),
          `${name} must be resolved under frontier defaults (not truncated by old B_MAX=4 / N_MAX=6 / 600-tok cap); got defs=${JSON.stringify([...defsByName.keys()])}, dropped=${JSON.stringify(r.dropped)}, droppedBy=${JSON.stringify(r.droppedBy)}`
        );
        assert.ok(
          defsByName.get(name).includes(`nested${i}PrimaryKey`),
          `${name} def must include its own fields, got:\n${defsByName.get(name)}`
        );
        assert.ok(
          r.block.includes(`nested${i}PayloadBytes`),
          `result.block must render ${name}'s fields, got len=${r.block.length}`
        );
      }
      assert.ok(
        r.defs.length >= 9,
        `expected at least 9 defs (WideRoot + Nested1..Nested8), got ${r.defs.length}`
      );
      assert.strictEqual(
        r.dropped.length,
        0,
        `frontier default must not drop any of the 8 nested types; dropped=${JSON.stringify(r.dropped)} droppedBy=${JSON.stringify(r.droppedBy)}`
      );
      assert.strictEqual(
        r.droppedBy.length,
        0,
        `frontier default must have empty droppedBy; got ${JSON.stringify(r.droppedBy)}`
      );
      // Sanity check that the fixture actually exceeds the old 600-token (2400-char) local-30B budget.
      assert.ok(
        r.block.length > 2400,
        `fixture bug or hollow render: expected rendered block > 2400 chars (>600 tok) to falsify old default, got ${r.block.length}`
      );
    });

    await t.test("1.2 explicit tight --budget 20 drops honestly via droppedBy without silent leakage", async () => {
      const res = await runC80(
        ["shape", "WideRoot", "--file", "src/wide.ts", "--budget", "20", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        res.status,
        0,
        `shape WideRoot --budget 20 must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
      );
      assertValidEnvelope(res, "shape WideRoot --budget 20", "shape");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assert.ok(Array.isArray(r.dropped) && r.dropped.length > 0, `tight --budget 20 must populate dropped, got ${JSON.stringify(r.dropped)}`);
      assert.ok(Array.isArray(r.droppedBy) && r.droppedBy.length > 0, `tight --budget 20 must populate droppedBy, got ${JSON.stringify(r.droppedBy)}`);
      assert.ok(
        r.droppedBy.some((entry) => entry && entry.cause === "budget"),
        `tight --budget 20 must report at least one cause === "budget", got ${JSON.stringify(r.droppedBy)}`
      );
      const defNames = new Set(r.defs.map((d) => d.name));
      for (const entry of r.droppedBy) {
        assert.ok(
          !defNames.has(entry.name),
          `dropped symbol ${entry.name} must not also appear in result.defs`
        );
      }
    });

    await t.test("1.3 invalid --budget values still refuse with exit 2 usage", async () => {
      // session-v88 Amendment 1: --budget 0 is now unlimited on shape.
      const invalidBudgets = ["-1", "3.5", "abc"];
      for (const bad of invalidBudgets) {
        const res = await runC80(
          ["shape", "WideRoot", "--file", "src/wide.ts", "--budget", bad, "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
        );
        assertRefusal(res, `shape --budget ${bad}`, "shape", "usage");
      }
    });
  });
});

// ===========================================================================
// Suite 2: TypeScript — `c80 outline`, `c80 body`, round-trip, truncation,
//          ambiguity, batch mode, and error refusals (runs unconditionally)
// ===========================================================================

test("Phase 1 [TypeScript]: outline, body, round-trip, budget/max-lines truncation, batch, and refusals", async (t) => {
  await withIsolatedWorkspace("ts", async (sb) => {
    linkTypeScript(sb.ws);

    const longDocSentence =
      "Summarize an extremely verbose JSDoc header that deliberately exceeds two hundred and forty characters " +
      "so the contract oracle verifies deterministic truncation to at most 240 characters without leaking newlines " +
      "or overflowing the compact outline view across wide workspace files.";
    assert.ok(longDocSentence.length > 240, "fixture bug: longDocSentence must exceed 240 chars");

    const helperSrc = [
      "// Helper utilities for TypeScript fixture.",
      "",
      "/** Trim and tag a raw input string. */",
      "export function helperTag(raw: string): string {",
      '  const localHelperScratch = "BODY_SENTINEL_TS_HELPER";',
      "  return `${localHelperScratch}:${raw.trim()}`;",
      "}",
      "",
      "/** Metadata describing a helper result. */",
      "export interface HelperInfo {",
      "  tag: string;",
      "  length: number;",
      "}",
      "",
    ].join("\n");

    const sampleSrc = [
      'import { helperTag } from "./helper";',
      "",
      "/** Order lifecycle status values. */",
      "export enum OrderStatus {",
      '  Pending = "pending",',
      '  Shipped = "shipped",',
      "}",
      "",
      "/** Identifier string for an order. */",
      "export type OrderId = string;",
      "",
      "/** Maximum retry attempts before giving up. */",
      "export const MAX_RETRIES = 3;",
      "",
      "/**",
      " * Structured order payload.",
      " * Second detail paragraph that must NOT appear in single-line doc summary.",
      " */",
      "export interface OrderRecord {",
      "  id: OrderId;",
      "  amount: number;",
      "  status: OrderStatus;",
      "}",
      "",
      "interface PrivateInternal {",
      "  secretCode: string;",
      "}",
      "",
      "/** Service managing order creation and pricing. */",
      "export class OrderService {",
      "  /** Create a validated order record. */",
      "  createOrder(id: OrderId, amount: number): OrderRecord {",
      '    const localOrderScratch = "BODY_SENTINEL_TS_CREATE";',
      "    const normalized = helperTag(id);",
      "    void localOrderScratch;",
      "    return { id: normalized, amount, status: OrderStatus.Pending };",
      "  }",
      "",
      "  calculateTax(amount: number): number {",
      "    const localRate = 0.1;",
      "    return amount * localRate;",
      "  }",
      "}",
      "",
      "/** Compute a discounted price via an exported arrow function. */",
      "export const computeDiscount = (price: number, rate: number): number => {",
      '  const localArrowScratch = "BODY_SENTINEL_TS_ARROW";',
      "  void localArrowScratch;",
      "  return Math.max(0, price * (1 - rate));",
      "};",
      "",
      `/** ${longDocSentence} */`,
      "export function longDocTransform(values: number[]): number[] {",
      "  const localCallbackHolder = values.map((item) => item * 2);",
      "  return localCallbackHolder;",
      "}",
      "",
      "/**",
      " * Run a multi-step numeric pipeline.",
      " * Extra explanation line for doc slicing tests.",
      " */",
      "export function processPipeline(items: number[]): number {",
      '  const localPipelineMarker = "BODY_SENTINEL_TS_PIPELINE";',
      "  void localPipelineMarker;",
      "  let acc = 0;",
      "  for (const item of items) {",
      "    if (item > 0) {",
      "      acc += item;",
      "    } else {",
      "      acc -= 1;",
      "    }",
      "  }",
      "  return acc;",
      "}",
      "",
      "function unexportedHelper(tag: string): string {",
      "  // Intentionally shadow top-level MAX_RETRIES locally.",
      "  const MAX_RETRIES = 999;",
      '  const localHiddenVar = "BODY_SENTINEL_TS_UNEXPORTED";',
      "  const p: PrivateInternal = { secretCode: `${tag}:${MAX_RETRIES}:${localHiddenVar}` };",
      "  return p.secretCode;",
      "}",
      "",
    ].join("\n");

    const budgetLines = ["// File with 14 exported functions to exercise --budget truncation.", ""];
    for (let i = 1; i <= 14; i += 1) {
      const n = String(i).padStart(2, "0");
      budgetLines.push(
        `/** Execute stage ${n} with deterministic checksum validation across inputs. */`,
        `export function stageHandler${n}(inputValue: string, retryCount: number): string {`,
        `  return \`stage-${n}:\${inputValue}:\${retryCount}\`;`,
        "}",
        ""
      );
    }
    const budgetManySrc = budgetLines.join("\n");

    const ambigSrc = [
      "// Two classes in one file sharing the bare method name `run`.",
      "",
      "export class Alpha {",
      "  run(x: number): number {",
      "    return x + 101;",
      "  }",
      "}",
      "",
      "export class Beta {",
      "  run(x: number): number {",
      "    return x + 202;",
      "  }",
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
      "src/helper.ts": helperSrc,
      "src/sample.ts": sampleSrc,
      "src/budget_many.ts": budgetManySrc,
      "src/ambig.ts": ambigSrc,
      "README.md": "# Unsupported Language Fixture\n\nJust markdown prose.\n",
    });

    const lineOrderStatus = lineOf(sampleSrc, /^export enum OrderStatus\b/);
    const lineOrderId = lineOf(sampleSrc, /^export type OrderId\b/);
    const lineMaxRetries = lineOf(sampleSrc, /^export const MAX_RETRIES\b/);
    const lineOrderRecord = lineOf(sampleSrc, /^export interface OrderRecord\b/);
    const lineOrderService = lineOf(sampleSrc, /^export class OrderService\b/);
    const lineCreateOrder = lineOf(sampleSrc, /^\s+createOrder\(/);
    const lineCreateOrderBody = lineOf(sampleSrc, /BODY_SENTINEL_TS_CREATE/);
    const lineComputeDiscount = lineOf(sampleSrc, /^export const computeDiscount\b/);
    const linePipelineDocStart = lineOf(sampleSrc, /^ \* Run a multi-step numeric pipeline\./) - 1;
    const linePipelineDef = lineOf(sampleSrc, /^export function processPipeline\b/);
    const linePipelineEnd = lineOf(sampleSrc, /^  return acc;$/) + 1;
    const alphaRunLine = lineOf(ambigSrc, /return x \+ 101;/) - 1;
    const betaRunLine = lineOf(ambigSrc, /return x \+ 202;/) - 1;

    let fullSampleOutline;

    await t.test("2.1 c80 outline (JSON + text): full skeleton, exported flags, arrow fn, JSDoc, noise exclusion", async () => {
      const jsonRes = await runC80(
        ["outline", "src/sample.ts", "--wait-ready", "30000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `ts outline must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidEnvelope(jsonRes, "ts outline sample.ts", "outline");
      assert.strictEqual(jsonRes.json.ok, true);

      const r = jsonRes.json.result;
      fullSampleOutline = r;
      assertOutlineResultFields(r, {
        label: "ts outline sample.ts",
        ws: sb.ws,
        fileRel: "src/sample.ts",
        languageId: "typescript",
        diskContent: sampleSrc,
      });
      assert.strictEqual(r.truncated, false, "default outline (--budget 0) must not truncate");
      assert.strictEqual(r.omittedCount, 0, "default outline (--budget 0) must have omittedCount === 0");

      const allSyms = flattenOutlineSymbols(r.symbols).map((e) => e.sym);
      const byQName = new Map(allSyms.map((s) => [s.qualifiedName, s]));

      // Exported vs unexported flags + exact kinds + defLines.
      const orderRecord = byQName.get("OrderRecord");
      assert.ok(orderRecord, `OrderRecord missing; got ${JSON.stringify([...byQName.keys()])}`);
      assert.strictEqual(orderRecord.kind, "interface");
      assert.strictEqual(orderRecord.exported, true);
      assert.strictEqual(orderRecord.defLine, lineOrderRecord);
      assert.strictEqual(orderRecord.doc, "Structured order payload.");

      const orderStatus = byQName.get("OrderStatus");
      assert.ok(orderStatus, "OrderStatus missing");
      assert.strictEqual(orderStatus.kind, "enum");
      assert.strictEqual(orderStatus.exported, true);
      assert.strictEqual(orderStatus.defLine, lineOrderStatus);

      const orderId = byQName.get("OrderId");
      assert.ok(orderId, "OrderId missing");
      assert.strictEqual(orderId.kind, "type");
      assert.strictEqual(orderId.exported, true);
      assert.strictEqual(orderId.defLine, lineOrderId);

      const maxRetries = byQName.get("MAX_RETRIES");
      assert.ok(maxRetries, "MAX_RETRIES missing");
      assert.ok(["constant", "variable"].includes(maxRetries.kind), `unexpected MAX_RETRIES kind: ${maxRetries.kind}`);
      assert.strictEqual(maxRetries.exported, true);
      assert.strictEqual(maxRetries.defLine, lineMaxRetries);

      const privInternal = byQName.get("PrivateInternal");
      assert.ok(privInternal, "PrivateInternal missing from unfiltered outline");
      assert.strictEqual(privInternal.exported, false);

      const unexpHelper = byQName.get("unexportedHelper");
      assert.ok(unexpHelper, "unexportedHelper missing from unfiltered outline");
      assert.strictEqual(unexpHelper.exported, false);
      assert.strictEqual(unexpHelper.kind, "function");

      // Top-level exported arrow function must have kind: "function".
      const arrowFn = byQName.get("computeDiscount");
      assert.ok(arrowFn, `computeDiscount arrow function missing; got ${JSON.stringify([...byQName.keys()])}`);
      assert.strictEqual(arrowFn.kind, "function", `arrow function must have kind === "function", got ${arrowFn.kind}`);
      assert.strictEqual(arrowFn.exported, true);
      assert.strictEqual(arrowFn.defLine, lineComputeDiscount);
      assert.strictEqual(arrowFn.doc, "Compute a discounted price via an exported arrow function.");

      // Nested class method addressing-ready qualifiedName.
      const orderService = byQName.get("OrderService");
      assert.ok(orderService, "OrderService missing");
      assert.strictEqual(orderService.kind, "class");
      assert.strictEqual(orderService.exported, true);
      assert.strictEqual(orderService.defLine, lineOrderService);
      assert.ok(Array.isArray(orderService.children) && orderService.children.length >= 2, "OrderService must have method children at default depth 2");

      const createOrder = byQName.get("OrderService.createOrder");
      assert.ok(createOrder, `OrderService.createOrder missing; got ${JSON.stringify([...byQName.keys()])}`);
      assert.strictEqual(createOrder.kind, "method");
      assert.strictEqual(createOrder.defLine, lineCreateOrder);
      assert.strictEqual(createOrder.doc, "Create a validated order record.");

      // Long doc capped <= 240 chars.
      const longDocFn = byQName.get("longDocTransform");
      assert.ok(longDocFn, "longDocTransform missing");
      assert.ok(
        typeof longDocFn.doc === "string" && longDocFn.doc.length > 0 && longDocFn.doc.length <= 240,
        `longDocTransform.doc must be trimmed to <= 240 chars, got ${JSON.stringify(longDocFn.doc)}`
      );

      // Noise exclusion: local variables, anonymous callbacks, imports, and body text must not leak.
      const leakedNames = [
        "localOrderScratch",
        "localRate",
        "localArrowScratch",
        "localCallbackHolder",
        "localPipelineMarker",
        "localHiddenVar",
        "helperTag",
        "<function>",
        "<callback>",
      ];
      for (const bad of leakedNames) {
        assert.ok(
          !allSyms.some((s) => s.name === bad || s.qualifiedName === bad),
          `outline must exclude noise symbol ${JSON.stringify(bad)}; got ${JSON.stringify(allSyms.map((s) => s.qualifiedName))}`
        );
      }
      assertNoLeakedTokens(
        jsonRes.stdout,
        [
          "BODY_SENTINEL_TS_CREATE",
          "BODY_SENTINEL_TS_ARROW",
          "BODY_SENTINEL_TS_PIPELINE",
          "BODY_SENTINEL_TS_UNEXPORTED",
          "Second detail paragraph",
        ],
        "ts outline JSON"
      );

      // Text format verification.
      const textRes = await runC80(["outline", "src/sample.ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0, `ts outline text must exit 0; stderr=${textRes.stderr}`);
      assertOutlineTextFormat(textRes.stdout, r, "src/sample.ts", "ts outline text");
      assertNoLeakedTokens(
        textRes.stdout,
        ["BODY_SENTINEL_TS_CREATE", "BODY_SENTINEL_TS_ARROW", "BODY_SENTINEL_TS_PIPELINE"],
        "ts outline text"
      );
    });

    await t.test("2.2 c80 outline --exported and --depth 1 vs --depth 2", async () => {
      const expRes = await runC80(["outline", "src/sample.ts", "--exported", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(expRes.status, 0, `ts outline --exported must exit 0; stdout=${expRes.stdout}`);
      assertValidEnvelope(expRes, "ts outline --exported", "outline");
      assert.strictEqual(expRes.json.ok, true);
      const expSyms = flattenOutlineSymbols(expRes.json.result.symbols).map((e) => e.sym);
      assert.ok(expSyms.some((s) => s.qualifiedName === "OrderRecord"), "exported OrderRecord must remain");
      assert.ok(expSyms.some((s) => s.qualifiedName === "computeDiscount"), "exported computeDiscount must remain");
      assert.ok(expSyms.some((s) => s.qualifiedName === "OrderService.createOrder"), "OrderService.createOrder must remain");
      assert.ok(!expSyms.some((s) => s.qualifiedName === "PrivateInternal"), "unexported PrivateInternal must be excluded");
      assert.ok(!expSyms.some((s) => s.qualifiedName === "unexportedHelper"), "unexported unexportedHelper must be excluded");
      for (const top of expRes.json.result.symbols) {
        assert.strictEqual(top.exported, true, `--exported top-level symbol ${top.qualifiedName} must have exported === true`);
      }

      // --depth 1 hides nested children
      const d1Res = await runC80(["outline", "src/sample.ts", "--depth", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(d1Res.status, 0, `ts outline --depth 1 must exit 0; stdout=${d1Res.stdout}`);
      assertValidEnvelope(d1Res, "ts outline --depth 1", "outline");
      for (const top of d1Res.json.result.symbols) {
        assert.ok(
          !top.children || top.children.length === 0,
          `--depth 1 must omit nested children on ${top.qualifiedName}, got ${JSON.stringify(top.children)}`
        );
      }
      assert.ok(
        !findOutlineSymbol(d1Res.json.result.symbols, "OrderService.createOrder"),
        "--depth 1 must hide OrderService.createOrder"
      );

      // --depth 2 explicitly includes nested methods
      const d2Res = await runC80(["outline", "src/sample.ts", "--depth", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(d2Res.status, 0);
      assert.ok(
        findOutlineSymbol(d2Res.json.result.symbols, "OrderService.createOrder"),
        "--depth 2 must include OrderService.createOrder"
      );
    });

    await t.test("2.3 c80 outline explicit --budget drops trailing top-level symbols cleanly without splitting", async () => {
      const fullRes = await runC80(["outline", "src/budget_many.ts", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(fullRes.status, 0, `full budget_many outline must exit 0; stdout=${fullRes.stdout}`);
      assertValidEnvelope(fullRes, "ts outline budget_many full", "outline");
      const full = fullRes.json.result;
      assert.strictEqual(full.truncated, false);
      assert.strictEqual(full.omittedCount, 0);
      assert.strictEqual(full.symbols.length, 14, `expected 14 stage functions, got ${full.symbols.length}`);

      const tightRes = await runC80(["outline", "src/budget_many.ts", "--budget", "120", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(tightRes.status, 0, `tight budget outline must exit 0; stdout=${tightRes.stdout}`);
      assertValidEnvelope(tightRes, "ts outline budget_many tight", "outline");
      const tight = tightRes.json.result;
      assertOutlineResultFields(tight, {
        label: "ts outline budget_many tight",
        ws: sb.ws,
        fileRel: "src/budget_many.ts",
        languageId: "typescript",
        diskContent: budgetManySrc,
      });
      assert.strictEqual(tight.truncated, true, "tight --budget 120 must set truncated: true");
      assert.ok(tight.omittedCount > 0, `tight --budget 120 must set omittedCount > 0, got ${tight.omittedCount}`);
      assert.ok(tight.symbols.length >= 1, "tight --budget 120 must retain at least 1 top-level symbol");
      assert.strictEqual(
        tight.symbols.length + tight.omittedCount,
        full.symbols.length,
        `symbols.length (${tight.symbols.length}) + omittedCount (${tight.omittedCount}) must equal total top-level symbols (${full.symbols.length})`
      );
      for (let i = 0; i < tight.symbols.length; i += 1) {
        assert.deepStrictEqual(
          tight.symbols[i],
          full.symbols[i],
          `retained symbol[${i}] must be identical to full outline (no mid-symbol split)`
        );
      }

      const tightText = await runC80(["outline", "src/budget_many.ts", "--budget", "120"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(tightText.status, 0);
      assert.match(
        tightText.stdout,
        new RegExp(`\\(\\+${tight.omittedCount} more symbols omitted by --budget\\)`),
        `tight outline text must report exact omission count (+${tight.omittedCount} more symbols omitted by --budget);\nstdout:\n${tightText.stdout}`
      );
    });

    await t.test("2.4 c80 body (JSON + text): callables, non-callables, :line fallback, local-shadowing, --no-doc, --max-lines 5", async () => {
      // Table-driven check across declaration kinds.
      const cases = [
        {
          target: "src/sample.ts::OrderService.createOrder",
          expectedKinds: ["method"],
          expectedDefLine: lineCreateOrder,
          mustInclude: ["createOrder(", "BODY_SENTINEL_TS_CREATE", "}"],
        },
        {
          target: "src/sample.ts::computeDiscount",
          expectedKinds: ["function"],
          expectedDefLine: lineComputeDiscount,
          mustInclude: ["computeDiscount", "BODY_SENTINEL_TS_ARROW"],
        },
        {
          target: "src/sample.ts::OrderRecord",
          expectedKinds: ["interface"],
          expectedDefLine: lineOrderRecord,
          mustInclude: ["Structured order payload.", "export interface OrderRecord", "status: OrderStatus;", "}"],
        },
        {
          target: "src/sample.ts::OrderStatus",
          expectedKinds: ["enum"],
          expectedDefLine: lineOrderStatus,
          mustInclude: ["export enum OrderStatus", 'Shipped = "shipped"', "}"],
        },
        {
          target: "src/sample.ts::OrderService",
          expectedKinds: ["class"],
          expectedDefLine: lineOrderService,
          mustInclude: ["export class OrderService", "calculateTax", "}"],
        },
        {
          // Bare name shadowed by local `const MAX_RETRIES = 999` inside unexportedHelper must resolve top-level!
          target: "src/sample.ts::MAX_RETRIES",
          expectedKinds: ["constant", "variable"],
          expectedDefLine: lineMaxRetries,
          mustInclude: ["export const MAX_RETRIES = 3;"],
        },
        {
          // <file>:<line> fallback pointing inside OrderService.createOrder body.
          target: `src/sample.ts:${lineCreateOrderBody}`,
          expectedKinds: ["method"],
          expectedDefLine: lineCreateOrder,
          mustInclude: ["createOrder(", "BODY_SENTINEL_TS_CREATE", "}"],
        },
      ];

      for (const row of cases) {
        const res = await runC80(["body", row.target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `body ${row.target} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidEnvelope(res, `ts body ${row.target}`, "body");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assertBodyResultFields(r, {
          label: `ts body ${row.target}`,
          ws: sb.ws,
          fileRel: "src/sample.ts",
          languageId: "typescript",
          diskContent: sampleSrc,
        });
        assert.ok(
          row.expectedKinds.includes(r.kind),
          `body ${row.target}: kind must be one of ${JSON.stringify(row.expectedKinds)}, got ${JSON.stringify(r.kind)}`
        );
        assert.strictEqual(r.defLine, row.expectedDefLine, `body ${row.target}: defLine mismatch`);
        assert.strictEqual(r.truncated, false, `body ${row.target}: default --max-lines 0 must not truncate`);
        for (const snippet of row.mustInclude) {
          assert.ok(
            r.body.includes(snippet),
            `body ${row.target}: expected body to contain ${JSON.stringify(snippet)}, got:\n${r.body}`
          );
        }
      }

      // Full body + JSDoc + text format on processPipeline.
      const fullPipeRes = await runC80(["body", "src/sample.ts::processPipeline", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(fullPipeRes.status, 0, `body processPipeline must exit 0; stdout=${fullPipeRes.stdout}`);
      assertValidEnvelope(fullPipeRes, "ts body processPipeline full", "body");
      const fullPipe = fullPipeRes.json.result;
      assertBodyResultFields(fullPipe, {
        label: "ts body processPipeline full",
        ws: sb.ws,
        fileRel: "src/sample.ts",
        languageId: "typescript",
        diskContent: sampleSrc,
      });
      assert.strictEqual(fullPipe.truncated, false);
      assert.strictEqual(fullPipe.startLine, linePipelineDocStart, "default body must start at attached JSDoc line");
      assert.strictEqual(fullPipe.defLine, linePipelineDef);
      assert.strictEqual(fullPipe.endLine, linePipelineEnd, "body must never lose closing brace");
      assert.ok(fullPipe.totalSymbolLines > 10, `expected > 10 lines for processPipeline, got ${fullPipe.totalSymbolLines}`);
      assert.ok(fullPipe.body.includes("Run a multi-step numeric pipeline."), "default body must include JSDoc");
      assert.ok(fullPipe.body.trimEnd().endsWith("}"), "default body must end with closing brace");

      const fullPipeText = await runC80(["body", "src/sample.ts::processPipeline"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(fullPipeText.status, 0);
      assertBodyTextFormat(fullPipeText.stdout, fullPipe, "src/sample.ts", sampleSrc, "ts body processPipeline text");
      assert.ok(!/truncated:/i.test(fullPipeText.stdout), "untruncated text must not emit truncation notice");

      // --no-doc omits leading JSDoc cleanly.
      const noDocRes = await runC80(["body", "src/sample.ts::processPipeline", "--no-doc", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(noDocRes.status, 0, `body --no-doc must exit 0; stdout=${noDocRes.stdout}`);
      assertValidEnvelope(noDocRes, "ts body processPipeline --no-doc", "body");
      const noDoc = noDocRes.json.result;
      assertBodyResultFields(noDoc, {
        label: "ts body processPipeline --no-doc",
        ws: sb.ws,
        fileRel: "src/sample.ts",
        languageId: "typescript",
        diskContent: sampleSrc,
      });
      assert.strictEqual(noDoc.startLine, linePipelineDef, "--no-doc must start at declaration head line");
      assert.strictEqual(noDoc.endLine, linePipelineEnd, "--no-doc must preserve closing brace");
      assert.ok(!noDoc.body.includes("Run a multi-step numeric pipeline."), "--no-doc must omit leading JSDoc");
      assert.ok(noDoc.body.includes("export function processPipeline"), "--no-doc must keep declaration head");

      // --max-lines 5 slices first 5 lines cleanly (JSON + text).
      const slicedRes = await runC80(
        ["body", "src/sample.ts::processPipeline", "--max-lines", "5", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(slicedRes.status, 0, `body --max-lines 5 must exit 0; stdout=${slicedRes.stdout}`);
      assertValidEnvelope(slicedRes, "ts body --max-lines 5", "body");
      const sliced = slicedRes.json.result;
      assertBodyResultFields(sliced, {
        label: "ts body --max-lines 5",
        ws: sb.ws,
        fileRel: "src/sample.ts",
        languageId: "typescript",
        diskContent: sampleSrc,
      });
      assert.strictEqual(sliced.truncated, true, "--max-lines 5 must set truncated: true");
      assert.strictEqual(sliced.totalSymbolLines, fullPipe.totalSymbolLines, "totalSymbolLines must remain full span length");
      assert.ok(sliced.totalSymbolLines > 5);
      assert.strictEqual(sliced.startLine, fullPipe.startLine);
      assert.strictEqual(sliced.endLine - sliced.startLine + 1, 5, "sliced span must be exactly 5 lines");

      const slicedText = await runC80(["body", "src/sample.ts::processPipeline", "--max-lines", "5"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(slicedText.status, 0);
      assertBodyTextFormat(slicedText.stdout, sliced, "src/sample.ts", sampleSrc, "ts body --max-lines 5 text");
      assert.match(
        slicedText.stdout,
        new RegExp(`truncated: showing 5 of ${fullPipe.totalSymbolLines} lines`),
        `truncated body text must include truncation notice; stdout:\n${slicedText.stdout}`
      );
    });

    await t.test("2.5 round-trip invariant: every addressable qualifiedName from TS outline resolves in c80 body", async () => {
      assert.ok(fullSampleOutline, "prerequisite outline missing");
      const targets = collectRoundTripSymbols(fullSampleOutline.symbols);
      assert.ok(
        targets.some((s) => s.qualifiedName === "OrderService.createOrder"),
        "round-trip set must cover nested methods"
      );
      assert.ok(
        targets.some((s) => s.qualifiedName === "computeDiscount"),
        "round-trip set must cover exported arrow functions"
      );
      assert.ok(
        targets.some((s) => s.qualifiedName === "OrderRecord"),
        "round-trip set must cover interfaces"
      );

      for (const sym of targets) {
        const spec = `src/sample.ts::${sym.qualifiedName}`;
        const res = await runC80(["body", spec, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `round-trip body ${spec} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidEnvelope(res, `ts round-trip ${spec}`, "body");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;
        assertBodyResultFields(r, {
          label: `ts round-trip ${spec}`,
          ws: sb.ws,
          fileRel: "src/sample.ts",
          languageId: "typescript",
          diskContent: sampleSrc,
        });
        assert.strictEqual(r.defLine, sym.defLine, `round-trip ${spec}: defLine mismatch`);
        assert.ok(r.startLine <= sym.defLine && sym.defLine <= r.endLine);
      }
    });

    await t.test("2.6 ambiguous bare method name refuses with exit 2 ambiguous-symbol listing file:line candidates", async () => {
      const ambigRes = await runC80(["body", "src/ambig.ts::run", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assertRefusal(ambigRes, "ts body ambiguous run", "body", "ambiguous-symbol");
      const msg = ambigRes.json.error.message;
      assert.match(
        msg,
        new RegExp(`ambig\\.ts:${alphaRunLine}\\b`),
        `ambiguous-symbol message must list Alpha.run candidate at line ${alphaRunLine}; got ${JSON.stringify(msg)}`
      );
      assert.match(
        msg,
        new RegExp(`ambig\\.ts:${betaRunLine}\\b`),
        `ambiguous-symbol message must list Beta.run candidate at line ${betaRunLine}; got ${JSON.stringify(msg)}`
      );

      // Qualified names disambiguate cleanly.
      const alphaRes = await runC80(["body", "src/ambig.ts::Alpha.run", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(alphaRes.status, 0, `Alpha.run must resolve; stdout=${alphaRes.stdout}`);
      assertValidEnvelope(alphaRes, "ts body Alpha.run", "body");
      assertBodyResultFields(alphaRes.json.result, {
        label: "ts body Alpha.run",
        ws: sb.ws,
        fileRel: "src/ambig.ts",
        languageId: "typescript",
        diskContent: ambigSrc,
      });
      assert.ok(alphaRes.json.result.body.includes("x + 101"));
      assert.ok(!alphaRes.json.result.body.includes("x + 202"));

      const betaRes = await runC80(["body", "src/ambig.ts::Beta.run", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(betaRes.status, 0, `Beta.run must resolve; stdout=${betaRes.stdout}`);
      assertValidEnvelope(betaRes, "ts body Beta.run", "body");
      assertBodyResultFields(betaRes.json.result, {
        label: "ts body Beta.run",
        ws: sb.ws,
        fileRel: "src/ambig.ts",
        languageId: "typescript",
        diskContent: ambigSrc,
      });
      assert.ok(betaRes.json.result.body.includes("x + 202"));
      assert.ok(!betaRes.json.result.body.includes("x + 101"));
    });

    await t.test("2.7 batch mode for c80 outline and c80 body (partial miss, text separators, all-failed exit 2)", async () => {
      // 2.7a: outline partial miss JSON
      const outBatchJson = await runC80(
        ["outline", "src/helper.ts", "src/missing.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        outBatchJson.status,
        0,
        `outline partial batch must exit 0; stdout=${outBatchJson.stdout} stderr=${outBatchJson.stderr}`
      );
      assertValidEnvelope(outBatchJson, "outline batch partial JSON", "outline");
      assert.strictEqual(outBatchJson.json.ok, true);
      assert.strictEqual(outBatchJson.json.result?.batch, true);
      const outItems = outBatchJson.json.result?.results;
      assert.ok(Array.isArray(outItems) && outItems.length === 2, `expected 2 batch items, got ${JSON.stringify(outItems)}`);
      assert.strictEqual(outItems[0].ok, true);
      assert.strictEqual(outItems[0].error, undefined);
      assertOutlineResultFields(outItems[0].result, {
        label: "outline batch item[0]",
        ws: sb.ws,
        fileRel: "src/helper.ts",
        languageId: "typescript",
        diskContent: helperSrc,
      });
      assert.strictEqual(outItems[1].ok, false);
      assert.strictEqual(outItems[1].result, undefined);
      assert.strictEqual(outItems[1].error?.code, "not-found");

      // 2.7b: outline partial miss text mode separates with \n---\n
      const outBatchText = await runC80(["outline", "src/helper.ts", "src/missing.ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(outBatchText.status, 0);
      const outSections = outBatchText.stdout.split("\n---\n");
      assert.strictEqual(
        outSections.length,
        2,
        `outline batch text must separate 2 files with "\\n---\\n", got ${outSections.length}:\n${outBatchText.stdout}`
      );
      assert.ok(outSections[0].includes("helperTag"), `section 0 missing helperTag:\n${outSections[0]}`);
      assert.match(outSections[1], /missing\.ts:\s*not-found:/, `section 1 missing inline not-found:\n${outSections[1]}`);

      // 2.7c: outline all-missing batch exits 2
      const outAllMiss = await runC80(
        ["outline", "src/missing1.ts", "src/missing2.ts", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(outAllMiss.status, 2, `outline all-missing batch must exit 2; stdout=${outAllMiss.stdout}`);
      assertValidEnvelope(outAllMiss, "outline batch all-miss JSON", "outline");
      const outAllPayload =
        outAllMiss.json.result?.batch === true
          ? outAllMiss.json.result
          : outAllMiss.json.error?.details?.batch === true
            ? outAllMiss.json.error.details
            : null;
      assert.ok(
        outAllPayload && Array.isArray(outAllPayload.results) && outAllPayload.results.length === 2,
        `all-missing outline batch must report 2 failed items, got ${JSON.stringify(outAllMiss.json)}`
      );
      assert.strictEqual(outAllPayload.results[0].ok, false);
      assert.strictEqual(outAllPayload.results[0].error?.code, "not-found");
      assert.strictEqual(outAllPayload.results[1].ok, false);
      assert.strictEqual(outAllPayload.results[1].error?.code, "not-found");

      const outAllMissText = await runC80(["outline", "src/missing1.ts", "src/missing2.ts"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(outAllMissText.status, 2, "outline all-missing batch text must exit 2");

      // 2.7d: body partial miss JSON (across multiple files + missing file)
      const bodyBatchJson = await runC80(
        [
          "body",
          "src/helper.ts::helperTag",
          "src/missing.ts::nope",
          "src/sample.ts::OrderRecord",
          "--json",
        ],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(
        bodyBatchJson.status,
        0,
        `body partial batch must exit 0; stdout=${bodyBatchJson.stdout} stderr=${bodyBatchJson.stderr}`
      );
      assertValidEnvelope(bodyBatchJson, "body batch partial JSON", "body");
      assert.strictEqual(bodyBatchJson.json.ok, true);
      assert.strictEqual(bodyBatchJson.json.result?.batch, true);
      const bodyItems = bodyBatchJson.json.result?.results;
      assert.ok(Array.isArray(bodyItems) && bodyItems.length === 3, `expected 3 batch items, got ${JSON.stringify(bodyItems)}`);

      assert.strictEqual(bodyItems[0].target, "src/helper.ts::helperTag");
      assert.strictEqual(bodyItems[0].ok, true);
      assert.strictEqual(bodyItems[0].error, undefined);
      assertBodyResultFields(bodyItems[0].result, {
        label: "body batch item[0]",
        ws: sb.ws,
        fileRel: "src/helper.ts",
        languageId: "typescript",
        diskContent: helperSrc,
      });

      assert.strictEqual(bodyItems[1].target, "src/missing.ts::nope");
      assert.strictEqual(bodyItems[1].ok, false);
      assert.strictEqual(bodyItems[1].result, undefined);
      assert.strictEqual(bodyItems[1].error?.code, "not-found");

      assert.strictEqual(bodyItems[2].target, "src/sample.ts::OrderRecord");
      assert.strictEqual(bodyItems[2].ok, true);
      assert.strictEqual(bodyItems[2].error, undefined);
      assertBodyResultFields(bodyItems[2].result, {
        label: "body batch item[2]",
        ws: sb.ws,
        fileRel: "src/sample.ts",
        languageId: "typescript",
        diskContent: sampleSrc,
      });

      // 2.7e: body partial miss text mode separates with \n---\n
      const bodyBatchText = await runC80(
        ["body", "src/helper.ts::helperTag", "src/missing.ts::nope", "src/sample.ts::OrderRecord"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(bodyBatchText.status, 0);
      const bodySections = bodyBatchText.stdout.split("\n---\n");
      assert.strictEqual(
        bodySections.length,
        3,
        `body batch text must produce 3 sections separated by "\\n---\\n", got ${bodySections.length}:\n${bodyBatchText.stdout}`
      );
      assert.ok(bodySections[0].includes("BODY_SENTINEL_TS_HELPER"));
      assert.match(bodySections[1], /missing\.ts::nope:\s*not-found:/);
      assert.ok(bodySections[2].includes("export interface OrderRecord"));

      // 2.7e2: ambiguous item in middle of body batch does not abort remaining targets
      const bodyAmbigBatch = await runC80(
        ["body", "src/helper.ts::helperTag", "src/ambig.ts::run", "src/sample.ts::OrderRecord", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(bodyAmbigBatch.status, 0, `body batch with ambiguous item must exit 0; stdout=${bodyAmbigBatch.stdout}`);
      assertValidEnvelope(bodyAmbigBatch, "body batch ambiguous item", "body");
      assert.strictEqual(bodyAmbigBatch.json.result?.batch, true);
      assert.strictEqual(bodyAmbigBatch.json.result?.results?.length, 3);
      assert.strictEqual(bodyAmbigBatch.json.result.results[0].ok, true);
      assert.strictEqual(bodyAmbigBatch.json.result.results[1].ok, false);
      assert.strictEqual(bodyAmbigBatch.json.result.results[1].error?.code, "ambiguous-symbol");
      assert.strictEqual(bodyAmbigBatch.json.result.results[2].ok, true);

      // 2.7f: body all-failed batch exits 2 (JSON + text)
      const bodyAllFail = await runC80(
        ["body", "src/missing.ts::nope", "src/sample.ts::DoesNotExist", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(bodyAllFail.status, 2, `body all-failed batch must exit 2; stdout=${bodyAllFail.stdout}`);
      assertValidEnvelope(bodyAllFail, "body batch all-fail JSON", "body");
      const bodyAllPayload =
        bodyAllFail.json.result?.batch === true
          ? bodyAllFail.json.result
          : bodyAllFail.json.error?.details?.batch === true
            ? bodyAllFail.json.error.details
            : null;
      assert.ok(
        bodyAllPayload && Array.isArray(bodyAllPayload.results) && bodyAllPayload.results.length === 2,
        `all-failed body batch must report 2 failed items, got ${JSON.stringify(bodyAllFail.json)}`
      );
      assert.strictEqual(bodyAllPayload.results[0].ok, false);
      assert.strictEqual(bodyAllPayload.results[0].error?.code, "not-found");
      assert.strictEqual(bodyAllPayload.results[1].ok, false);
      assert.strictEqual(bodyAllPayload.results[1].error?.code, "not-found");

      const bodyAllFailText = await runC80(
        ["body", "src/missing.ts::nope", "src/sample.ts::DoesNotExist"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
      );
      assert.strictEqual(bodyAllFailText.status, 2, "body all-failed batch text must exit 2");
    });

    await t.test("2.8 table-driven error refusals (exit 2) for outline and body", async () => {
      const refusalRows = [
        // outline refusals
        { label: "outline missing file", args: ["outline", "src/no-such-file.ts", "--json"], cmd: "outline", code: "not-found" },
        { label: "outline unsupported ext", args: ["outline", "README.md", "--json"], cmd: "outline", code: "unsupported-language" },
        { label: "outline no args", args: ["outline", "--json"], cmd: "outline", code: "usage" },
        { label: "outline --depth 0", args: ["outline", "src/sample.ts", "--depth", "0", "--json"], cmd: "outline", code: "usage" },
        { label: "outline --depth -1", args: ["outline", "src/sample.ts", "--depth", "-1", "--json"], cmd: "outline", code: "usage" },
        { label: "outline --depth abc", args: ["outline", "src/sample.ts", "--depth", "abc", "--json"], cmd: "outline", code: "usage" },
        { label: "outline --budget -1", args: ["outline", "src/sample.ts", "--budget", "-1", "--json"], cmd: "outline", code: "usage" },
        { label: "outline --budget 2.5", args: ["outline", "src/sample.ts", "--budget", "2.5", "--json"], cmd: "outline", code: "usage" },
        { label: "outline --budget abc", args: ["outline", "src/sample.ts", "--budget", "abc", "--json"], cmd: "outline", code: "usage" },
        // body refusals
        { label: "body missing file", args: ["body", "src/no-such-file.ts::foo", "--json"], cmd: "body", code: "not-found" },
        { label: "body missing symbol", args: ["body", "src/sample.ts::CompletelyMissing", "--json"], cmd: "body", code: "not-found" },
        { label: "body unsupported ext", args: ["body", "README.md::anything", "--json"], cmd: "body", code: "unsupported-language" },
        { label: "body no args", args: ["body", "--json"], cmd: "body", code: "usage" },
        { label: "body bare file without :: or :line", args: ["body", "src/sample.ts", "--json"], cmd: "body", code: "usage" },
        { label: "body empty symbol after ::", args: ["body", "src/sample.ts::", "--json"], cmd: "body", code: "usage" },
        { label: "body :0 invalid line", args: ["body", "src/sample.ts:0", "--json"], cmd: "body", code: "usage" },
        { label: "body --max-lines -1", args: ["body", "src/sample.ts::processPipeline", "--max-lines", "-1", "--json"], cmd: "body", code: "usage" },
        { label: "body --max-lines abc", args: ["body", "src/sample.ts::processPipeline", "--max-lines", "abc", "--json"], cmd: "body", code: "usage" },
      ];

      for (const row of refusalRows) {
        const res = await runC80(row.args, {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        assertRefusal(res, row.label, row.cmd, row.code);
      }
    });
  });
});

// ===========================================================================
// Suite 3: Cold `--no-wait` warming refusals for `outline` and `body`
//          (fresh isolated runtimeDir per command so daemon/server is cold)
// ===========================================================================

test("Phase 1 [Cold --no-wait]: outline and body refuse with exit 2 warming when server is cold", async (t) => {
  const coldCases = [
    { tag: "nw1", cmd: "outline", args: ["outline", "src/cold.ts", "--no-wait", "--json"] },
    { tag: "nw2", cmd: "body", args: ["body", "src/cold.ts::coldFn", "--no-wait", "--json"] },
  ];

  for (const row of coldCases) {
    await t.test(`cold --no-wait refuses with warming for c80 ${row.cmd}`, async () => {
      await withIsolatedWorkspace(row.tag, async (sb) => {
        linkTypeScript(sb.ws);
        writeFiles(sb.ws, {
          "tsconfig.json": JSON.stringify(
            {
              compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
              include: ["src"],
            },
            null,
            2
          ),
          "src/cold.ts": "export function coldFn(x: number): number {\n  return x + 1;\n}\n",
        });

        const res = await runC80(row.args, {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        recordDaemonPidSync(sb.ws, sb.runtimeDir);
        assertRefusal(res, `cold ${row.cmd} --no-wait`, row.cmd, "warming");
      });
    });
  }
});

// ===========================================================================
// Suite 4: Rust — `c80 outline`, `c80 body`, and round-trip
//          (skips ONLY if `cargo` or `rust-analyzer` is absent on PATH)
// ===========================================================================

test("Phase 1 [Rust]: outline, body, --exported, --depth, --no-doc, --max-lines, and round-trip", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rs", async (sb) => {
    const libRs = [
      "/// Maximum entries retained in one ledger.",
      "pub const MAX_ENTRIES: usize = 1024;",
      "",
      "/// Ledger tracks sequential balance deltas.",
      "/// Second line of doc comment must not appear in outline summary.",
      "#[derive(Debug, Clone)]",
      "pub struct Ledger {",
      "    pub entries: Vec<i64>,",
      "    pub label: String,",
      "}",
      "",
      "/// Events emitted when a ledger mutates.",
      "#[derive(",
      "    Debug,",
      "    Clone,",
      "    PartialEq,",
      ")]",
      "pub enum LedgerEvent {",
      "    Appended(i64),",
      "    Cleared,",
      "}",
      "",
      "/// Storage abstraction for ledger backends.",
      "pub trait Storage {",
      "    fn capacity(&self) -> usize;",
      "}",
      "",
      "impl Ledger {",
      "    /// Insert a delta entry into the ledger.",
      "    pub fn insert(&mut self, delta: i64) -> usize {",
      '        let local_rs_marker = "BODY_SENTINEL_RS_INSERT";',
      "        let _ = local_rs_marker;",
      "        self.entries.push(delta);",
      "        self.entries.len()",
      "    }",
      "",
      "    /// Return the sum of all recorded entries.",
      "    pub fn total(&self) -> i64 {",
      "        self.entries.iter().sum()",
      "    }",
      "",
      "    fn internal_check(&self) -> bool {",
      "        !self.entries.is_empty()",
      "    }",
      "}",
      "",
      "struct PrivateScratch {",
      "    value: i64,",
      "}",
      "",
      "impl PrivateScratch {",
      "    fn bump(&mut self) {",
      "        self.value += 1;",
      "    }",
      "}",
      "",
      "/// Compute a deterministic rolling hash over slices.",
      "pub fn compute_hash(data: &[u8]) -> u64 {",
      '    let local_hash_tag = "BODY_SENTINEL_RS_HASH";',
      "    let _ = local_hash_tag;",
      "    let mut acc: u64 = 1469598103934665603;",
      "    for &byte in data {",
      "        acc ^= byte as u64;",
      "        acc = acc.wrapping_mul(1099511628211);",
      "    }",
      "    if acc == 0 {",
      "        return 1;",
      "    }",
      "    acc",
      "}",
      "",
      "fn private_helper(x: i64) -> i64 {",
      "    let _unused = PrivateScratch { value: x };",
      "    x + 1",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[package]",
        'name = "c80_v83_p1_rust"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "src/lib.rs": libRs,
    });

    const rsEnv = { CARGO_NET_OFFLINE: "true" };

    const lineLedgerDoc = lineOf(libRs, /^\/\/\/ Ledger tracks sequential balance deltas\./);
    const lineLedgerDerive = lineOf(libRs, /^#\[derive\(Debug, Clone\)\]/);
    const lineLedgerDef = lineOf(libRs, /^pub struct Ledger\b/);
    const lineLedgerEventDef = lineOf(libRs, /^pub enum LedgerEvent\b/);
    const lineStorageDef = lineOf(libRs, /^pub trait Storage\b/);
    const lineInsertDef = lineOf(libRs, /^\s+pub fn insert\(/);
    const lineInsertBody = lineOf(libRs, /BODY_SENTINEL_RS_INSERT/);
    const lineHashDoc = lineOf(libRs, /^\/\/\/ Compute a deterministic rolling hash/);
    const lineHashDef = lineOf(libRs, /^pub fn compute_hash\(/);

    let fullRustOutline;

    await t.test("4.1 Rust c80 outline: pub vs private, impl Type::method, /// doc, --exported, --depth", async () => {
      const jsonRes = await runC80(
        ["outline", "src/lib.rs", "--wait-ready", "60000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: rsEnv, timeoutMs: 90000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `rust outline must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidEnvelope(jsonRes, "rust outline src/lib.rs", "outline");
      assert.strictEqual(jsonRes.json.ok, true);

      const r = jsonRes.json.result;
      fullRustOutline = r;
      assertOutlineResultFields(r, {
        label: "rust outline src/lib.rs",
        ws: sb.ws,
        fileRel: "src/lib.rs",
        languageId: "rust",
        diskContent: libRs,
      });
      assert.strictEqual(r.truncated, false);
      assert.strictEqual(r.omittedCount, 0);

      const ledger = findOutlineSymbol(r.symbols, "Ledger");
      assert.ok(ledger, `Ledger missing; got ${JSON.stringify(flattenOutlineSymbols(r.symbols).map((e) => e.sym.qualifiedName))}`);
      assert.strictEqual(ledger.kind, "struct");
      assert.strictEqual(ledger.exported, true);
      assert.strictEqual(ledger.defLine, lineLedgerDef);
      assert.strictEqual(ledger.doc, "Ledger tracks sequential balance deltas.");

      const insertMethod = findOutlineSymbol(r.symbols, "Ledger::insert");
      assert.ok(
        insertMethod,
        `Ledger::insert missing from Rust outline; got ${JSON.stringify(flattenOutlineSymbols(r.symbols).map((e) => e.sym.qualifiedName))}`
      );
      assert.strictEqual(insertMethod.exported, true);
      assert.strictEqual(insertMethod.defLine, lineInsertDef);
      assert.strictEqual(insertMethod.doc, "Insert a delta entry into the ledger.");

      const internalCheck = findOutlineSymbol(r.symbols, "Ledger::internal_check");
      assert.ok(internalCheck, "Ledger::internal_check missing from unfiltered Rust outline");
      assert.strictEqual(internalCheck.exported, false);

      const privHelper = findOutlineSymbol(r.symbols, "private_helper");
      assert.ok(privHelper, "private_helper missing from unfiltered Rust outline");
      assert.strictEqual(privHelper.exported, false);

      const privStruct = findOutlineSymbol(r.symbols, "PrivateScratch");
      assert.ok(privStruct, "PrivateScratch missing from unfiltered Rust outline");
      assert.strictEqual(privStruct.exported, false);

      assertNoLeakedTokens(
        jsonRes.stdout,
        ["BODY_SENTINEL_RS_INSERT", "BODY_SENTINEL_RS_HASH", "local_rs_marker", "local_hash_tag", "Second line of doc"],
        "rust outline JSON"
      );

      // Text format check.
      const textRes = await runC80(["outline", "src/lib.rs"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertOutlineTextFormat(textRes.stdout, r, "src/lib.rs", "rust outline text");

      // --exported retains impl Ledger (with pub methods) and excludes private items & private methods.
      const expRes = await runC80(["outline", "src/lib.rs", "--exported", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(expRes.status, 0, `rust outline --exported must exit 0; stdout=${expRes.stdout}`);
      assertValidEnvelope(expRes, "rust outline --exported", "outline");
      const expSyms = expRes.json.result.symbols;
      assert.ok(findOutlineSymbol(expSyms, "Ledger"), "exported Ledger must remain");
      assert.ok(findOutlineSymbol(expSyms, "Ledger::insert"), "exported Ledger::insert inside impl must remain");
      assert.ok(findOutlineSymbol(expSyms, "Ledger::total"), "exported Ledger::total inside impl must remain");
      assert.ok(!findOutlineSymbol(expSyms, "Ledger::internal_check"), "private Ledger::internal_check must be excluded");
      assert.ok(!findOutlineSymbol(expSyms, "private_helper"), "private_helper must be excluded");
      assert.ok(!findOutlineSymbol(expSyms, "PrivateScratch"), "PrivateScratch must be excluded");
      assert.ok(!findOutlineSymbol(expSyms, "PrivateScratch::bump"), "PrivateScratch::bump must be excluded");

      // --depth 1 hides nested impl methods; --depth 2 includes them.
      const d1Res = await runC80(["outline", "src/lib.rs", "--depth", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(d1Res.status, 0);
      for (const top of d1Res.json.result.symbols) {
        assert.ok(
          !top.children || top.children.length === 0,
          `rust --depth 1 must omit nested children on ${top.qualifiedName}`
        );
      }
      assert.ok(!findOutlineSymbol(d1Res.json.result.symbols, "Ledger::insert"), "rust --depth 1 must hide Ledger::insert");
    });

    await t.test("4.2 Rust c80 body: doc + #[derive(...)], methods, non-callables, :line, --no-doc, --max-lines 5", async () => {
      // Struct with /// doc + #[derive(Debug, Clone)]
      const ledgerRes = await runC80(["body", "src/lib.rs::Ledger", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(ledgerRes.status, 0, `rust body Ledger must exit 0; stdout=${ledgerRes.stdout}`);
      assertValidEnvelope(ledgerRes, "rust body Ledger", "body");
      const ledger = ledgerRes.json.result;
      assertBodyResultFields(ledger, {
        label: "rust body Ledger",
        ws: sb.ws,
        fileRel: "src/lib.rs",
        languageId: "rust",
        diskContent: libRs,
      });
      assert.strictEqual(ledger.kind, "struct");
      assert.strictEqual(ledger.startLine, lineLedgerDoc, "Rust default body must include leading /// doc comment");
      assert.strictEqual(ledger.defLine, lineLedgerDef);
      assert.strictEqual(ledger.truncated, false);
      assert.ok(ledger.body.includes("/// Ledger tracks sequential balance deltas."));
      assert.ok(ledger.body.includes("#[derive(Debug, Clone)]"), "Rust default body must include #[derive(...)]");
      assert.ok(ledger.body.trimEnd().endsWith("}"), "Rust struct body must preserve closing brace");

      // Text format check on Rust body
      const ledgerText = await runC80(["body", "src/lib.rs::Ledger"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(ledgerText.status, 0);
      assertBodyTextFormat(ledgerText.stdout, ledger, "src/lib.rs", libRs, "rust body Ledger text");

      // --no-doc on Ledger omits /// lines while keeping declaration/derive & closing brace
      const ledgerNoDoc = await runC80(["body", "src/lib.rs::Ledger", "--no-doc", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(ledgerNoDoc.status, 0);
      const lnd = ledgerNoDoc.json.result;
      assertBodyResultFields(lnd, {
        label: "rust body Ledger --no-doc",
        ws: sb.ws,
        fileRel: "src/lib.rs",
        languageId: "rust",
        diskContent: libRs,
      });
      assert.ok(
        lnd.startLine === lineLedgerDerive || lnd.startLine === lineLedgerDef,
        `Rust --no-doc must start at attribute (${lineLedgerDerive}) or declaration (${lineLedgerDef}), got ${lnd.startLine}`
      );
      assert.ok(!lnd.body.includes("/// Ledger tracks"), "Rust --no-doc must omit /// doc comment");
      assert.strictEqual(lnd.endLine, ledger.endLine);

      // Enum with multi-line #[derive], trait, impl method, and :line fallback
      const targets = [
        { target: "src/lib.rs::LedgerEvent", kind: "enum", defLine: lineLedgerEventDef, must: ["#[derive(", "Appended(i64)", "}"] },
        { target: "src/lib.rs::Storage", kind: "trait", defLine: lineStorageDef, must: ["pub trait Storage", "fn capacity", "}"] },
        { target: "src/lib.rs::Ledger::insert", kind: "method", defLine: lineInsertDef, must: ["Insert a delta entry", "BODY_SENTINEL_RS_INSERT", "}"] },
        { target: `src/lib.rs:${lineInsertBody}`, kind: "method", defLine: lineInsertDef, must: ["BODY_SENTINEL_RS_INSERT", "}"] },
      ];
      for (const row of targets) {
        const res = await runC80(["body", row.target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: rsEnv,
          timeoutMs: 30000,
        });
        assert.strictEqual(res.status, 0, `rust body ${row.target} must exit 0; stdout=${res.stdout}`);
        assertValidEnvelope(res, `rust body ${row.target}`, "body");
        const r = res.json.result;
        assertBodyResultFields(r, {
          label: `rust body ${row.target}`,
          ws: sb.ws,
          fileRel: "src/lib.rs",
          languageId: "rust",
          diskContent: libRs,
        });
        assert.strictEqual(r.defLine, row.defLine, `rust body ${row.target}: defLine mismatch`);
        assert.strictEqual(r.truncated, false);
        for (const snippet of row.must) {
          assert.ok(r.body.includes(snippet), `rust body ${row.target}: missing ${JSON.stringify(snippet)} in:\n${r.body}`);
        }
      }

      // --max-lines 5 on compute_hash
      const hashFullRes = await runC80(["body", "src/lib.rs::compute_hash", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(hashFullRes.status, 0);
      const hashFull = hashFullRes.json.result;
      assert.strictEqual(hashFull.startLine, lineHashDoc);
      assert.strictEqual(hashFull.defLine, lineHashDef);
      assert.ok(hashFull.totalSymbolLines > 10);

      const hashSliceRes = await runC80(["body", "src/lib.rs::compute_hash", "--max-lines", "5", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: rsEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(hashSliceRes.status, 0);
      const hashSlice = hashSliceRes.json.result;
      assertBodyResultFields(hashSlice, {
        label: "rust body compute_hash --max-lines 5",
        ws: sb.ws,
        fileRel: "src/lib.rs",
        languageId: "rust",
        diskContent: libRs,
      });
      assert.strictEqual(hashSlice.truncated, true);
      assert.strictEqual(hashSlice.totalSymbolLines, hashFull.totalSymbolLines);
      assert.strictEqual(hashSlice.endLine - hashSlice.startLine + 1, 5);
    });

    await t.test("4.3 Rust round-trip: outline qualifiedNames resolve directly in c80 body", async () => {
      assert.ok(fullRustOutline, "prerequisite Rust outline missing");
      const targets = collectRoundTripSymbols(fullRustOutline.symbols);
      for (const required of ["Ledger", "LedgerEvent", "Storage", "compute_hash", "Ledger::insert", "Ledger::total"]) {
        assert.ok(
          targets.some((s) => s.qualifiedName === required),
          `Rust round-trip set missing ${required}; got ${JSON.stringify(targets.map((s) => s.qualifiedName))}`
        );
      }

      for (const sym of targets) {
        const spec = `src/lib.rs::${sym.qualifiedName}`;
        const res = await runC80(["body", spec, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: rsEnv,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `Rust round-trip body ${spec} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidEnvelope(res, `rust round-trip ${spec}`, "body");
        assert.strictEqual(res.json.ok, true);
        assertBodyResultFields(res.json.result, {
          label: `rust round-trip ${spec}`,
          ws: sb.ws,
          fileRel: "src/lib.rs",
          languageId: "rust",
          diskContent: libRs,
        });
        assert.strictEqual(res.json.result.defLine, sym.defLine, `rust round-trip ${spec}: defLine mismatch`);
      }
    });
  });
});

// ===========================================================================
// Suite 5: Go — `c80 outline`, `c80 body`, and round-trip
//          (skips ONLY if `go` or `gopls` is absent on PATH)
// ===========================================================================

test("Phase 1 [Go]: outline, body, (*Type).Method normalization, --exported, --depth, --no-doc, --max-lines, and round-trip", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not found on PATH");
    return;
  }

  await withIsolatedWorkspace("go", async (sb) => {
    const goMod = ["module example.com/c83store", "", "go 1.21", ""].join("\n");

    const storeGo = [
      "package store",
      "",
      "// DefaultLimit caps in-memory store entries.",
      "const DefaultLimit = 1024",
      "",
      "// Codec serializes values for persistence.",
      "type Codec interface {",
      "\tEncode(v string) []byte",
      "}",
      "",
      "// Store manages keyed records in memory.",
      "// Second detail line that must not appear in outline doc summary.",
      "type Store struct {",
      "\tName  string",
      "\tLimit int",
      "\titems map[string]string",
      "}",
      "",
      "type internalCfg struct {",
      "\tretries int",
      "}",
      "",
      "// OpenStore initializes a new Store instance.",
      "func OpenStore(name string) *Store {",
      '\tlocalGoMarker := "BODY_SENTINEL_GO_OPEN"',
      "\t_ = localGoMarker",
      "\treturn &Store{",
      "\t\tName:  name,",
      "\t\tLimit: DefaultLimit,",
      "\t\titems: make(map[string]string),",
      "\t}",
      "}",
      "",
      "func helperCalc(a int, b int) int {",
      "\tlocalSum := a + b",
      "\treturn localSum",
      "}",
      "",
      "// Put stores a value under the given key.",
      "func (s *Store) Put(key string, val string) int {",
      '\tlocalPutMarker := "BODY_SENTINEL_GO_PUT"',
      "\t_ = localPutMarker",
      "\ts.items[key] = val",
      "\treturn len(s.items)",
      "}",
      "",
      "// Get looks up a key in the store.",
      "func (s Store) Get(key string) (string, bool) {",
      "\tv, ok := s.items[key]",
      "\treturn v, ok",
      "}",
      "",
      "func (s *Store) reset() {",
      "\ts.items = make(map[string]string)",
      "}",
      "",
      "// ProcessBatch aggregates a slice of positive integers.",
      "func ProcessBatch(nums []int) int {",
      "\tacc := 0",
      "\tfor _, n := range nums {",
      "\t\tif n > 0 {",
      "\t\t\tacc += n",
      "\t\t} else {",
      "\t\t\tacc -= 1",
      "\t\t}",
      "\t}",
      "\treturn acc",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "go.mod": goMod,
      "store.go": storeGo,
    });

    const goEnv = { GOPROXY: "off", GOWORK: "off" };

    const lineStoreDef = lineOf(storeGo, /^type Store struct\b/);
    const lineCodecDef = lineOf(storeGo, /^type Codec interface\b/);
    const lineOpenStoreDef = lineOf(storeGo, /^func OpenStore\(/);
    const linePutDoc = lineOf(storeGo, /^\/\/ Put stores a value/);
    const linePutDef = lineOf(storeGo, /^func \(s \*Store\) Put\(/);
    const linePutBody = lineOf(storeGo, /BODY_SENTINEL_GO_PUT/);
    const lineGetDef = lineOf(storeGo, /^func \(s Store\) Get\(/);
    const lineBatchDoc = lineOf(storeGo, /^\/\/ ProcessBatch aggregates/);
    const lineBatchDef = lineOf(storeGo, /^func ProcessBatch\(/);

    let fullGoOutline;

    await t.test("5.1 Go c80 outline: uppercase exported, (*Type).Method -> Type.Method, // doc, --exported, --depth", async () => {
      const jsonRes = await runC80(
        ["outline", "store.go", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 75000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `go outline must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidEnvelope(jsonRes, "go outline store.go", "outline");
      assert.strictEqual(jsonRes.json.ok, true);

      const r = jsonRes.json.result;
      fullGoOutline = r;
      assertOutlineResultFields(r, {
        label: "go outline store.go",
        ws: sb.ws,
        fileRel: "store.go",
        languageId: "go",
        diskContent: storeGo,
      });
      assert.strictEqual(r.truncated, false);
      assert.strictEqual(r.omittedCount, 0);

      const storeSym = findOutlineSymbol(r.symbols, "Store");
      assert.ok(storeSym, "Store missing from Go outline");
      assert.strictEqual(storeSym.kind, "struct");
      assert.strictEqual(storeSym.exported, true);
      assert.strictEqual(storeSym.defLine, lineStoreDef);
      assert.strictEqual(storeSym.doc, "Store manages keyed records in memory.");
      assert.ok(
        Array.isArray(storeSym.children) && storeSym.children.length >= 1,
        "Store should carry direct members at default depth 2"
      );

      // Receiver normalization: (*Store).Put -> Store.Put and (Store).Get -> Store.Get
      const putSym = findOutlineSymbol(r.symbols, "Store.Put");
      assert.ok(
        putSym,
        `Store.Put missing (must normalize (*Store).Put -> Store.Put); got ${JSON.stringify(flattenOutlineSymbols(r.symbols).map((e) => e.sym.qualifiedName))}`
      );
      assert.strictEqual(putSym.exported, true);
      assert.strictEqual(putSym.defLine, linePutDef);
      assert.strictEqual(putSym.doc, "Put stores a value under the given key.");

      const getSym = findOutlineSymbol(r.symbols, "Store.Get");
      assert.ok(getSym, "Store.Get missing (must normalize (Store).Get -> Store.Get)");
      assert.strictEqual(getSym.exported, true);
      assert.strictEqual(getSym.defLine, lineGetDef);
      assert.strictEqual(getSym.doc, "Get looks up a key in the store.");

      const resetSym = findOutlineSymbol(r.symbols, "Store.reset");
      assert.ok(resetSym, "Store.reset missing from unfiltered Go outline");
      assert.strictEqual(resetSym.exported, false);

      const helperSym = findOutlineSymbol(r.symbols, "helperCalc");
      assert.ok(helperSym, "helperCalc missing from unfiltered Go outline");
      assert.strictEqual(helperSym.exported, false);

      const internalCfgSym = findOutlineSymbol(r.symbols, "internalCfg");
      assert.ok(internalCfgSym, "internalCfg missing from unfiltered Go outline");
      assert.strictEqual(internalCfgSym.exported, false);

      // No unnormalized (*Store) qualifiedNames and no leaked body/local symbols.
      const allSyms = flattenOutlineSymbols(r.symbols).map((e) => e.sym);
      for (const s of allSyms) {
        assert.ok(
          !s.qualifiedName.includes("(*"),
          `Go qualifiedName must not contain raw pointer receiver syntax: ${JSON.stringify(s.qualifiedName)}`
        );
      }
      assertNoLeakedTokens(
        jsonRes.stdout,
        ["BODY_SENTINEL_GO_OPEN", "BODY_SENTINEL_GO_PUT", "localGoMarker", "localSum", "localPutMarker", "Second detail line"],
        "go outline JSON"
      );

      // Text format check.
      const textRes = await runC80(["outline", "store.go"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertOutlineTextFormat(textRes.stdout, r, "store.go", "go outline text");

      // --exported keeps uppercase and drops lowercase.
      const expRes = await runC80(["outline", "store.go", "--exported", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(expRes.status, 0);
      const expSyms = expRes.json.result.symbols;
      assert.ok(findOutlineSymbol(expSyms, "Store"));
      assert.ok(findOutlineSymbol(expSyms, "Store.Put"));
      assert.ok(findOutlineSymbol(expSyms, "OpenStore"));
      assert.ok(!findOutlineSymbol(expSyms, "Store.reset"), "unexported Store.reset must be excluded");
      assert.ok(!findOutlineSymbol(expSyms, "helperCalc"), "unexported helperCalc must be excluded");
      assert.ok(!findOutlineSymbol(expSyms, "internalCfg"), "unexported internalCfg must be excluded");

      // --depth 1 hides struct children.
      const d1Res = await runC80(["outline", "store.go", "--depth", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(d1Res.status, 0);
      for (const top of d1Res.json.result.symbols) {
        assert.ok(
          !top.children || top.children.length === 0,
          `go --depth 1 must omit nested children on ${top.qualifiedName}`
        );
      }
    });

    await t.test("5.2 Go c80 body: functions, receiver methods, structs/interfaces, :line, --no-doc, --max-lines 5", async () => {
      const targets = [
        { target: "store.go::OpenStore", defLine: lineOpenStoreDef, must: ["// OpenStore initializes", "BODY_SENTINEL_GO_OPEN", "}"] },
        { target: "store.go::Store.Put", defLine: linePutDef, must: ["// Put stores a value", "BODY_SENTINEL_GO_PUT", "}"] },
        { target: "store.go::Store.Get", defLine: lineGetDef, must: ["// Get looks up", "return v, ok", "}"] },
        { target: "store.go::Store", defLine: lineStoreDef, must: ["// Store manages keyed records", "type Store struct", "}"] },
        { target: "store.go::Codec", defLine: lineCodecDef, must: ["type Codec interface", "Encode(v string)", "}"] },
        { target: `store.go:${linePutBody}`, defLine: linePutDef, must: ["BODY_SENTINEL_GO_PUT", "}"] },
      ];

      for (const row of targets) {
        const res = await runC80(["body", row.target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: goEnv,
          timeoutMs: 30000,
        });
        assert.strictEqual(res.status, 0, `go body ${row.target} must exit 0; stdout=${res.stdout}`);
        assertValidEnvelope(res, `go body ${row.target}`, "body");
        const r = res.json.result;
        assertBodyResultFields(r, {
          label: `go body ${row.target}`,
          ws: sb.ws,
          fileRel: "store.go",
          languageId: "go",
          diskContent: storeGo,
        });
        assert.strictEqual(r.defLine, row.defLine, `go body ${row.target}: defLine mismatch`);
        assert.strictEqual(r.truncated, false);
        for (const snippet of row.must) {
          assert.ok(r.body.includes(snippet), `go body ${row.target}: missing ${JSON.stringify(snippet)} in:\n${r.body}`);
        }
      }

      // --no-doc on Store.Put omits leading // comment cleanly.
      const putWithDocRes = await runC80(["body", "store.go::Store.Put", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(putWithDocRes.status, 0, `go body Store.Put must exit 0; stdout=${putWithDocRes.stdout}`);
      assertValidEnvelope(putWithDocRes, "go body Store.Put full", "body");
      const putWithDoc = putWithDocRes.json.result;
      assert.strictEqual(putWithDoc.startLine, linePutDoc);

      const putText = await runC80(["body", "store.go::Store.Put"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(putText.status, 0);
      assertBodyTextFormat(putText.stdout, putWithDoc, "store.go", storeGo, "go body Store.Put text");

      const putNoDocRes = await runC80(["body", "store.go::Store.Put", "--no-doc", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(putNoDocRes.status, 0);
      assertValidEnvelope(putNoDocRes, "go body Store.Put --no-doc", "body");
      const putNoDoc = putNoDocRes.json.result;
      assertBodyResultFields(putNoDoc, {
        label: "go body Store.Put --no-doc",
        ws: sb.ws,
        fileRel: "store.go",
        languageId: "go",
        diskContent: storeGo,
      });
      assert.strictEqual(putNoDoc.startLine, linePutDef);
      assert.strictEqual(putNoDoc.endLine, putWithDoc.endLine);
      assert.ok(!putNoDoc.body.includes("// Put stores a value"), "Go --no-doc must omit leading // comment");

      // --max-lines 5 on ProcessBatch
      const batchFullRes = await runC80(["body", "store.go::ProcessBatch", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(batchFullRes.status, 0, `go body ProcessBatch must exit 0; stdout=${batchFullRes.stdout}`);
      assertValidEnvelope(batchFullRes, "go body ProcessBatch full", "body");
      const batchFull = batchFullRes.json.result;
      assert.strictEqual(batchFull.startLine, lineBatchDoc);
      assert.strictEqual(batchFull.defLine, lineBatchDef);
      assert.ok(batchFull.totalSymbolLines > 10);

      const batchSliceRes = await runC80(["body", "store.go::ProcessBatch", "--max-lines", "5", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(batchSliceRes.status, 0);
      const batchSlice = batchSliceRes.json.result;
      assertBodyResultFields(batchSlice, {
        label: "go body ProcessBatch --max-lines 5",
        ws: sb.ws,
        fileRel: "store.go",
        languageId: "go",
        diskContent: storeGo,
      });
      assert.strictEqual(batchSlice.truncated, true);
      assert.strictEqual(batchSlice.totalSymbolLines, batchFull.totalSymbolLines);
      assert.strictEqual(batchSlice.endLine - batchSlice.startLine + 1, 5);
    });

    await t.test("5.3 Go round-trip: outline qualifiedNames resolve directly in c80 body", async () => {
      assert.ok(fullGoOutline, "prerequisite Go outline missing");
      const targets = collectRoundTripSymbols(fullGoOutline.symbols);
      for (const required of ["Store", "Codec", "OpenStore", "Store.Put", "Store.Get", "ProcessBatch"]) {
        assert.ok(
          targets.some((s) => s.qualifiedName === required),
          `Go round-trip set missing ${required}; got ${JSON.stringify(targets.map((s) => s.qualifiedName))}`
        );
      }

      for (const sym of targets) {
        const spec = `store.go::${sym.qualifiedName}`;
        const res = await runC80(["body", spec, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: goEnv,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `Go round-trip body ${spec} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidEnvelope(res, `go round-trip ${spec}`, "body");
        assert.strictEqual(res.json.ok, true);
        assertBodyResultFields(res.json.result, {
          label: `go round-trip ${spec}`,
          ws: sb.ws,
          fileRel: "store.go",
          languageId: "go",
          diskContent: storeGo,
        });
        assert.strictEqual(res.json.result.defLine, sym.defLine, `go round-trip ${spec}: defLine mismatch`);
      }
    });
  });
});

// ===========================================================================
// Suite 6: Python — `c80 outline`, `c80 body`, and round-trip
//          (runs unconditionally using bundled pyright-langserver)
// ===========================================================================

test("Phase 1 [Python]: outline, body, _private vs public, triple-quoted docstrings, Class.method, --depth, --no-doc, --max-lines, and round-trip", async (t) => {
  await withIsolatedWorkspace("py", async (sb) => {
    const modelPy = [
      "from typing import Callable, TypeVar",
      "",
      "DEFAULT_TAX: float = 0.08",
      "",
      "F = TypeVar('F', bound=Callable[..., object])",
      "",
      "def traced(fn: F) -> F:",
      '    """Identity decorator for tracing calls."""',
      "    return fn",
      "",
      "class Order:",
      '    """Represents a customer purchase order.',
      "",
      "    Second paragraph that must NOT appear in single-line outline doc.",
      '    """',
      "",
      "    def __init__(self, amount: int, currency: str) -> None:",
      "        self.amount = amount",
      "        self.currency = currency",
      "",
      "    def total(self, discount: int = 0) -> int:",
      '        """Return net order total in minor units."""',
      '        local_py_marker = "BODY_SENTINEL_PY_TOTAL"',
      "        _ = local_py_marker",
      "        return max(0, self.amount - discount)",
      "",
      "    def _validate(self) -> bool:",
      "        return self.amount >= 0",
      "",
      "class _PrivateBox:",
      "    def unwrap(self) -> int:",
      "        return 0",
      "",
      "def format_order(order: Order) -> str:",
      '    """Format an order for human-readable receipts."""',
      '    local_fmt_tag = "BODY_SENTINEL_PY_FORMAT"',
      '    return f"{local_fmt_tag}:{order.currency}:{order.total()}"',
      "",
      "# Calculate shipping cost for a destination weight.",
      "@traced",
      "def calculate_shipping(weight_grams: int) -> int:",
      '    local_ship_tag = "BODY_SENTINEL_PY_SHIP"',
      "    _ = local_ship_tag",
      "    if weight_grams <= 500:",
      "        return 300",
      "    extra = weight_grams - 500",
      "    return 300 + (extra // 100) * 50",
      "",
      "def compute_breakdown(values: list[int]) -> int:",
      '    """Aggregate positive and negative values over a multi-line body."""',
      "    acc = 0",
      "    step = 1",
      "    for value in values:",
      "        if value > 0:",
      "            acc += value * step",
      "        else:",
      "            acc -= step",
      "        step += 1",
      "    return acc",
      "",
      "def _internal_helper(x: int) -> int:",
      "    local_secret = x * 2",
      "    return local_secret",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
      "model.py": modelPy,
    });

    const lineOrderClass = lineOf(modelPy, /^class Order:/);
    const lineOrderTotal = lineOf(modelPy, /^\s+def total\(/);
    const lineOrderTotalBody = lineOf(modelPy, /BODY_SENTINEL_PY_TOTAL/);
    const lineFormatOrder = lineOf(modelPy, /^def format_order\(/);
    const lineShipComment = lineOf(modelPy, /^# Calculate shipping cost/);
    const lineShipDecorator = lineOf(modelPy, /^@traced$/);
    const lineShipDef = lineOf(modelPy, /^def calculate_shipping\(/);
    const lineBreakdownDef = lineOf(modelPy, /^def compute_breakdown\(/);

    let fullPyOutline;

    await t.test("6.1 Python c80 outline: _private vs public, triple-quoted docstrings, Class.method, --exported, --depth", async () => {
      const jsonRes = await runC80(
        ["outline", "model.py", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);

      assert.strictEqual(
        jsonRes.status,
        0,
        `python outline must exit 0; stdout=${jsonRes.stdout} stderr=${jsonRes.stderr}`
      );
      assertValidEnvelope(jsonRes, "python outline model.py", "outline");
      assert.strictEqual(jsonRes.json.ok, true);

      const r = jsonRes.json.result;
      fullPyOutline = r;
      assertOutlineResultFields(r, {
        label: "python outline model.py",
        ws: sb.ws,
        fileRel: "model.py",
        languageId: "python",
        diskContent: modelPy,
      });
      assert.strictEqual(r.truncated, false);
      assert.strictEqual(r.omittedCount, 0);

      const orderClass = findOutlineSymbol(r.symbols, "Order");
      assert.ok(orderClass, `Order missing from Python outline; got ${JSON.stringify(flattenOutlineSymbols(r.symbols).map((e) => e.sym.qualifiedName))}`);
      assert.strictEqual(orderClass.kind, "class");
      assert.strictEqual(orderClass.exported, true);
      assert.strictEqual(orderClass.defLine, lineOrderClass);
      assert.strictEqual(orderClass.doc, "Represents a customer purchase order.");

      const orderTotal = findOutlineSymbol(r.symbols, "Order.total");
      assert.ok(orderTotal, "Order.total missing from Python outline");
      assert.strictEqual(orderTotal.exported, true);
      assert.strictEqual(orderTotal.defLine, lineOrderTotal);
      assert.strictEqual(orderTotal.doc, "Return net order total in minor units.");

      const orderValidate = findOutlineSymbol(r.symbols, "Order._validate");
      assert.ok(orderValidate, "Order._validate missing from unfiltered Python outline");
      assert.strictEqual(orderValidate.exported, false);

      const formatOrder = findOutlineSymbol(r.symbols, "format_order");
      assert.ok(formatOrder, "format_order missing from Python outline");
      assert.strictEqual(formatOrder.kind, "function");
      assert.strictEqual(formatOrder.exported, true);
      assert.strictEqual(formatOrder.defLine, lineFormatOrder);
      assert.strictEqual(formatOrder.doc, "Format an order for human-readable receipts.");

      const privHelper = findOutlineSymbol(r.symbols, "_internal_helper");
      assert.ok(privHelper, "_internal_helper missing from unfiltered Python outline");
      assert.strictEqual(privHelper.exported, false);

      const privBox = findOutlineSymbol(r.symbols, "_PrivateBox");
      assert.ok(privBox, "_PrivateBox missing from unfiltered Python outline");
      assert.strictEqual(privBox.exported, false);

      assertNoLeakedTokens(
        jsonRes.stdout,
        [
          "BODY_SENTINEL_PY_TOTAL",
          "BODY_SENTINEL_PY_FORMAT",
          "BODY_SENTINEL_PY_SHIP",
          "local_py_marker",
          "local_fmt_tag",
          "local_ship_tag",
          "local_secret",
          "Second paragraph that must NOT appear",
        ],
        "python outline JSON"
      );

      // Text format check.
      const textRes = await runC80(["outline", "model.py"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(textRes.status, 0);
      assertOutlineTextFormat(textRes.stdout, r, "model.py", "python outline text");

      // --exported excludes _private top-level items and _validate method.
      const expRes = await runC80(["outline", "model.py", "--exported", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(expRes.status, 0);
      const expSyms = expRes.json.result.symbols;
      assert.ok(findOutlineSymbol(expSyms, "Order"));
      assert.ok(findOutlineSymbol(expSyms, "Order.total"));
      assert.ok(findOutlineSymbol(expSyms, "format_order"));
      assert.ok(!findOutlineSymbol(expSyms, "_internal_helper"), "_internal_helper must be excluded by --exported");
      assert.ok(!findOutlineSymbol(expSyms, "_PrivateBox"), "_PrivateBox must be excluded by --exported");
      assert.ok(!findOutlineSymbol(expSyms, "Order._validate"), "Order._validate must be excluded by --exported");

      // --depth 1 hides Order.total; --depth 2 includes it.
      const d1Res = await runC80(["outline", "model.py", "--depth", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(d1Res.status, 0);
      for (const top of d1Res.json.result.symbols) {
        assert.ok(
          !top.children || top.children.length === 0,
          `python --depth 1 must omit nested children on ${top.qualifiedName}`
        );
      }
      assert.ok(!findOutlineSymbol(d1Res.json.result.symbols, "Order.total"), "python --depth 1 must hide Order.total");
    });

    await t.test("6.2 Python c80 body: functions, classes, methods, decorators + # comments, :line, --no-doc, --max-lines 5", async () => {
      const targets = [
        { target: "model.py::Order", defLine: lineOrderClass, must: ["class Order:", "def total(", "BODY_SENTINEL_PY_TOTAL"] },
        { target: "model.py::Order.total", defLine: lineOrderTotal, must: ["def total(", "Return net order total", "BODY_SENTINEL_PY_TOTAL"] },
        { target: "model.py::format_order", defLine: lineFormatOrder, must: ["def format_order(", "BODY_SENTINEL_PY_FORMAT"] },
        { target: `model.py:${lineOrderTotalBody}`, defLine: lineOrderTotal, must: ["def total(", "BODY_SENTINEL_PY_TOTAL"] },
      ];

      for (const row of targets) {
        const res = await runC80(["body", row.target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        assert.strictEqual(res.status, 0, `python body ${row.target} must exit 0; stdout=${res.stdout}`);
        assertValidEnvelope(res, `python body ${row.target}`, "body");
        const r = res.json.result;
        assertBodyResultFields(r, {
          label: `python body ${row.target}`,
          ws: sb.ws,
          fileRel: "model.py",
          languageId: "python",
          diskContent: modelPy,
        });
        assert.strictEqual(r.defLine, row.defLine, `python body ${row.target}: defLine mismatch`);
        assert.strictEqual(r.truncated, false);
        for (const snippet of row.must) {
          assert.ok(r.body.includes(snippet), `python body ${row.target}: missing ${JSON.stringify(snippet)} in:\n${r.body}`);
        }
      }

      // Leading # comment + @traced decorator included by default; --no-doc omits leading # comment.
      const shipFullRes = await runC80(["body", "model.py::calculate_shipping", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(shipFullRes.status, 0);
      const shipFull = shipFullRes.json.result;
      assertBodyResultFields(shipFull, {
        label: "python body calculate_shipping full",
        ws: sb.ws,
        fileRel: "model.py",
        languageId: "python",
        diskContent: modelPy,
      });
      assert.strictEqual(shipFull.startLine, lineShipComment, "Python default body must include leading # comment");
      assert.strictEqual(shipFull.defLine, lineShipDef);
      assert.ok(shipFull.body.includes("# Calculate shipping cost"));
      assert.ok(shipFull.body.includes("@traced"), "Python default body must include @decorator");
      assert.ok(shipFull.body.includes("BODY_SENTINEL_PY_SHIP"));

      const shipText = await runC80(["body", "model.py::calculate_shipping"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(shipText.status, 0);
      assertBodyTextFormat(shipText.stdout, shipFull, "model.py", modelPy, "python body calculate_shipping text");

      const shipNoDocRes = await runC80(["body", "model.py::calculate_shipping", "--no-doc", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(shipNoDocRes.status, 0);
      assertValidEnvelope(shipNoDocRes, "python body calculate_shipping --no-doc", "body");
      const shipNoDoc = shipNoDocRes.json.result;
      assertBodyResultFields(shipNoDoc, {
        label: "python body calculate_shipping --no-doc",
        ws: sb.ws,
        fileRel: "model.py",
        languageId: "python",
        diskContent: modelPy,
      });
      assert.ok(
        shipNoDoc.startLine === lineShipDecorator || shipNoDoc.startLine === lineShipDef,
        `Python --no-doc must start at decorator (${lineShipDecorator}) or def (${lineShipDef}), got ${shipNoDoc.startLine}`
      );
      assert.ok(!shipNoDoc.body.includes("# Calculate shipping cost"), "Python --no-doc must omit leading # comment");
      assert.strictEqual(shipNoDoc.endLine, shipFull.endLine);

      // --max-lines 5 on compute_breakdown
      const brkFullRes = await runC80(["body", "model.py::compute_breakdown", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(brkFullRes.status, 0, `python body compute_breakdown must exit 0; stdout=${brkFullRes.stdout}`);
      assertValidEnvelope(brkFullRes, "python body compute_breakdown full", "body");
      const brkFull = brkFullRes.json.result;
      assert.strictEqual(brkFull.defLine, lineBreakdownDef);
      assert.ok(brkFull.totalSymbolLines > 10);

      const brkSliceRes = await runC80(["body", "model.py::compute_breakdown", "--max-lines", "5", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      assert.strictEqual(brkSliceRes.status, 0);
      const brkSlice = brkSliceRes.json.result;
      assertBodyResultFields(brkSlice, {
        label: "python body compute_breakdown --max-lines 5",
        ws: sb.ws,
        fileRel: "model.py",
        languageId: "python",
        diskContent: modelPy,
      });
      assert.strictEqual(brkSlice.truncated, true);
      assert.strictEqual(brkSlice.totalSymbolLines, brkFull.totalSymbolLines);
      assert.strictEqual(brkSlice.endLine - brkSlice.startLine + 1, 5);
    });

    await t.test("6.3 Python round-trip: outline qualifiedNames resolve directly in c80 body", async () => {
      assert.ok(fullPyOutline, "prerequisite Python outline missing");
      const targets = collectRoundTripSymbols(fullPyOutline.symbols);
      for (const required of ["Order", "Order.total", "format_order", "calculate_shipping", "compute_breakdown"]) {
        assert.ok(
          targets.some((s) => s.qualifiedName === required),
          `Python round-trip set missing ${required}; got ${JSON.stringify(targets.map((s) => s.qualifiedName))}`
        );
      }

      for (const sym of targets) {
        const spec = `model.py::${sym.qualifiedName}`;
        const res = await runC80(["body", spec, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 30000,
        });
        assert.strictEqual(
          res.status,
          0,
          `Python round-trip body ${spec} must exit 0; stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidEnvelope(res, `python round-trip ${spec}`, "body");
        assert.strictEqual(res.json.ok, true);
        assertBodyResultFields(res.json.result, {
          label: `python round-trip ${spec}`,
          ws: sb.ws,
          fileRel: "model.py",
          languageId: "python",
          diskContent: modelPy,
        });
        assert.strictEqual(res.json.result.defLine, sym.defLine, `python round-trip ${spec}: defLine mismatch`);
      }
    });
  });
});
