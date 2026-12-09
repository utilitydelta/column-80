"use strict";

// Blind Oracle contract tests for session-v83 Phase 2:
//   `c80 pack` — One-Shot Budgeted Semantic Working Set
//
// Black-box only. Nothing here reads src/**. Every test drives the built
// `node dist/c80.cjs pack ...` bundle against self-contained throwaway
// fixtures across TypeScript, Rust, Go, and Python, plus deterministic fake
// stdio `gopls` shims on PATH for wire-level zero-work and epistemic
// `provenZero` fault-injection proofs.
//
// Bound strictly to session-v83/goal.md ("Hard Constraints", "Frozen Wire &
// CLI Contract -> 3. c80 pack Contract", and "Phase 2 -> Blind Oracle Tests"):
//   1. TypeScript live `c80 pack` (unconditional):
//      - Default pack (JSON + text): body (exact disk lines + doc), shapes
//        (param/return/body types + transitive SharedInfo deduplication),
//        reach (direct workspace callees), callers (multi-file >=2, exact
//        1-based line/col/snippet, usages omitted), budget (limitTokens 12000).
//      - Unused function -> callers.blastCount === 0, provenZero === true.
//      - `--usages` -> workspace-only URI boundary excluding same-prefix
//        sibling `../ws-external/outside.ts` in both JSON and text mode.
//      - `--max-types 1` -> at most 1 shape; overflow in budget.dropped with
//        { section: "shape", name, cause: "max-types" }.
//      - `--max-lines 4` -> truncated body with exact 4 lines & honest total.
//      - `--max-callers 1` -> 1 caller entry, callers.truncated: true, honest
//        blastCount >= 2, provenZero: false, budget.dropped entry.
//      - Tight `--budget 150` -> always keeps body intact, zero mid-item cuts,
//        budget.truncated: true, budget.dropped[] cause: "budget", text footer
//        includes `(dropped: ...)`.
//      - Unlimited `--budget 0` -> limitTokens: null, zero budget drops, text
//        footer `budget: <N> tokens (unlimited)`.
//      - `--no-shapes`, `--no-reach`, `--no-callers` -> omit JSON fields &
//        text headers cleanly.
//      - `<file>:<line>` targeting parity.
//      - Disk-sync freshness: edit file on disk (shift lines + reference new
//        type `FreshTag`), immediately re-run without restarting c80d.
//   2. Rust live `c80 pack` (skips ONLY if cargo or rust-analyzer absent):
//      - `src/lib.rs::Store::process` -> body (with `///` doc), shapes (with
//        `#[derive(...)]`), reach, callers, budget.
//   3. Go live `c80 pack` (skips ONLY if go or gopls absent):
//      - Multi-package fixture (`options` + `other` ambiguity + `table` +
//        `runner`) -> cross-package qualified `options.Options` AND same-pkg
//        `Table` shapes, body, reach, callers, budget.
//   4. Python live `c80 pack` (unconditional via bundled pyright):
//      - `app.py::Order.total` -> body, shapes (`LineItem`), reach, callers.
//   5. Wire-level zero-work & epistemic `provenZero` honesty (unconditional
//      via fake stdio `gopls` shim on PATH):
//      - Mode A (`healthy`): `--no-shapes` sends 0 `workspace/symbol`,
//        `--no-reach` sends 0 `textDocument/definition`, `--no-callers` sends
//        0 `prepareCallHierarchy`/`incomingCalls`; positive control proves all
//        4 sections & all corresponding LSP requests.
//      - Mode B (`no-call-hierarchy`): exit 0, provenZero: false, non-empty
//        unverifiedReason.
//      - Mode C (`incoming-error` -32603): exit 0, provenZero: false,
//        non-empty unverifiedReason.
//   6. Refusals & Cold `--no-wait` (table-driven, exit 2):
//      - `--usages --no-callers`, invalid flags, missing/invalid target,
//        unknown flag -> usage.
//      - Missing file, missing symbol -> not-found.
//      - Ambiguous bare method name -> ambiguous-symbol listing file:line.
//      - Unsupported extension -> unsupported-language.
//      - Cold `--no-wait` -> warming.
//
// Isolation: every suite creates a fresh 0700 C80_RUNTIME_DIR via
// fs.realpathSync(fs.mkdtempSync(...)) with socket path < 100 bytes, pins
// C80_IDLE_MS=600000, stops daemons via `c80 stop --root ...` in finally, and
// test.after reaps any surviving tracked PIDs so ZERO orphans remain.
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const PYRIGHT_PKG_DIR = path.join(REPO_ROOT, "node_modules", "pyright");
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

const VALID_DROPPED_SECTIONS = new Set(["shape", "reach", "callers", "usages"]);
const VALID_DROPPED_CAUSES = new Set([
  "budget",
  "max-types",
  "ambiguous",
  "not-found",
  "truncated",
]);

// ---------------------------------------------------------------------------
// Harness bookkeeping: zero orphan daemons / child LSPs / temp dirs.
// ---------------------------------------------------------------------------

const activeSandboxes = new Set();
const trackedPids = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasBinary(name) {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  const re = new RegExp(escapeRegExp(needle), "g");
  const matches = String(text || "").match(re);
  return matches ? matches.length : 0;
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

function diskLinesOf(absFile) {
  return fs.readFileSync(absFile, "utf8").split(/\r?\n/);
}

function diskLineAt(absFile, oneBasedLine) {
  const lines = diskLinesOf(absFile);
  assert.ok(
    oneBasedLine >= 1 && oneBasedLine <= lines.length,
    `fixture bug: line ${oneBasedLine} out of range for ${absFile} (${lines.length} lines)`
  );
  return lines[oneBasedLine - 1];
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function initGitRepo(dir) {
  const gitInit = spawnSync("git", ["init", "-q"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
  if (gitInit.status !== 0) {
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
    process.platform === "win32" ? "junction" : "dir"
  );
}

function isInsideRoot(candidatePath, canonicalWorkspaceRoot) {
  const realCandidate = fs.realpathSync(candidatePath);
  return (
    realCandidate === canonicalWorkspaceRoot ||
    realCandidate.startsWith(canonicalWorkspaceRoot + path.sep)
  );
}

function readPidLog(pidLogPath) {
  if (!pidLogPath || !fs.existsSync(pidLogPath)) return [];
  return fs
    .readFileSync(pidLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function readMethodLog(methodLogPath) {
  if (!methodLogPath || !fs.existsSync(methodLogPath)) return [];
  return fs
    .readFileSync(methodLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
}

function readRpcLog(rpcLogPath) {
  if (!rpcLogPath || !fs.existsSync(rpcLogPath)) return [];
  return fs
    .readFileSync(rpcLogPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
}

function extractTextSection(stdout, header) {
  const lines = (stdout || "").split(/\r?\n/);
  const startIdx = lines.findIndex((l) => l.trim() === header);
  if (startIdx === -1) return null;
  const collected = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^===\s.+\s===$/.test(trimmed) || /^budget:\s/.test(trimmed)) {
      break;
    }
    collected.push(lines[i]);
  }
  return collected.join("\n");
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
          parseError = new Error(
            `stdout is not a single JSON object: ${JSON.stringify(stdout)}`
          );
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

function getDaemonPidSync(root, runtimeDir) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return null;
  try {
    const res = spawnSync(
      process.execPath,
      [C80_BIN, "status", "--root", root, "--json"],
      {
        cwd: root,
        env: {
          ...process.env,
          PATH: PATH_WITH_BIN,
          C80_RUNTIME_DIR: runtimeDir,
          C80_IDLE_MS: "600000",
        },
        encoding: "utf8",
        timeout: 15000,
      }
    );
    if (res.status === 0) {
      const env = JSON.parse((res.stdout || "").trim());
      if (env && env.result && Number.isInteger(env.result.pid)) {
        trackedPids.add(env.result.pid);
        return env.result.pid;
      }
    }
  } catch {
    // best-effort pid tracking
  }
  return null;
}

function recordDaemonPidSync(root, runtimeDir) {
  getDaemonPidSync(root, runtimeDir);
}

function stopDaemonSync(root, runtimeDir) {
  recordDaemonPidSync(root, runtimeDir);
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: PATH_WITH_BIN,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "600000",
      },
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

  for (const pidLog of sb.pidLogs) {
    for (const pid of readPidLog(pidLog)) trackedPids.add(pid);
  }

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

  for (const pidLog of sb.pidLogs) {
    for (const pid of readPidLog(pidLog)) {
      trackedPids.add(pid);
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited cleanly
      }
    }
  }

  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  for (const dir of sb.extraDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withIsolatedWorkspace(tag, fn, opts = {}) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN} (run npm run build:cli)`);

  // Keep socket path well under 100 bytes (macOS 104 / Linux 108 sun_path limits).
  const runtimeDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c83p2-${tag}-r-`))
  );
  fs.chmodSync(runtimeDir, 0o700);
  assert.ok(
    Buffer.byteLength(path.join(runtimeDir, "c80d.sock")) < 100,
    `harness bug: socket path too long under ${runtimeDir}`
  );

  let ws;
  const extraDirs = [];
  if (opts.parentWithSibling) {
    const parentDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), `c83p2-${tag}-p-`))
    );
    ws = path.join(parentDir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    ws = fs.realpathSync(ws);
    extraDirs.push(parentDir);
  } else {
    ws = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), `c83p2-${tag}-w-`))
    );
  }
  initGitRepo(ws);

  const sb = {
    runtimeDir,
    ws,
    parentDir: opts.parentWithSibling ? path.dirname(ws) : null,
    extraRoots: [],
    extraDirs,
    pidLogs: [],
  };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    await cleanupSandbox(sb);
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    await cleanupSandbox(sb);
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
// Shared contract assertion helpers for `c80 pack`.
// ---------------------------------------------------------------------------

function assertValidPackEnvelope(res, label) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be a single JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assert.ok(
    res.json && typeof res.json === "object",
    `${label}: JSON envelope must be an object`
  );
  assert.strictEqual(
    res.json.command,
    "pack",
    `${label}: envelope.command must be "pack", got ${JSON.stringify(res.json.command)}`
  );
  assert.ok(
    res.json.meta && typeof res.json.meta === "object",
    `${label}: envelope.meta must be an object`
  );
  assert.strictEqual(
    typeof res.json.meta.workspaceRoot,
    "string",
    `${label}: envelope.meta.workspaceRoot must be a string`
  );
  assert.ok(
    Array.isArray(res.json.meta.warnings),
    `${label}: envelope.meta.warnings must be an array`
  );
}

function assertPackRefusal(res, expectedCode, label) {
  assert.strictEqual(
    res.status,
    2,
    `${label}: expected exit 2, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assertValidPackEnvelope(res, label);
  assert.strictEqual(res.json.ok, false, `${label}: envelope.ok must be false`);
  assert.strictEqual(
    res.json.result,
    undefined,
    `${label}: refusal envelope must NOT carry result, got ${JSON.stringify(res.json.result)}`
  );
  assert.ok(
    res.json.error && typeof res.json.error === "object",
    `${label}: envelope.error must be present`
  );
  assert.strictEqual(
    res.json.error.code,
    expectedCode,
    `${label}: error.code must be ${JSON.stringify(expectedCode)}, got ${JSON.stringify(res.json.error)}`
  );
  assert.ok(
    typeof res.json.error.message === "string" && res.json.error.message.trim().length > 0,
    `${label}: error.message must be a non-empty string`
  );
}

function assertBodyMatchesDisk(body, opts) {
  const {
    label,
    ws,
    fileRel,
    languageId,
    expectedSymbolIncludes,
    expectedDefLine,
    expectDocSubstring,
    expectTruncated,
    expectedLineCount,
  } = opts;

  assert.ok(body && typeof body === "object", `${label}: result.body must be an object`);
  assert.ok(
    typeof body.symbol === "string" && body.symbol.trim().length > 0,
    `${label}: body.symbol must be non-empty string, got ${JSON.stringify(body.symbol)}`
  );
  if (expectedSymbolIncludes) {
    assert.ok(
      body.symbol.includes(expectedSymbolIncludes),
      `${label}: body.symbol must include ${JSON.stringify(expectedSymbolIncludes)}, got ${JSON.stringify(body.symbol)}`
    );
  }
  assert.ok(
    VALID_SYMBOL_KINDS.has(body.kind),
    `${label}: body.kind must be valid OutlineSymbolKind, got ${JSON.stringify(body.kind)}`
  );

  const expectedAbs = fs.realpathSync(path.join(ws, fileRel));
  assert.strictEqual(typeof body.file, "string", `${label}: body.file must be string`);
  assert.ok(path.isAbsolute(body.file), `${label}: body.file must be absolute`);
  assert.strictEqual(
    fs.realpathSync(body.file),
    expectedAbs,
    `${label}: body.file must resolve to ${expectedAbs}, got ${JSON.stringify(body.file)}`
  );
  assert.strictEqual(
    body.languageId,
    languageId,
    `${label}: body.languageId must be "${languageId}", got ${JSON.stringify(body.languageId)}`
  );

  assert.ok(
    Number.isInteger(body.startLine) && body.startLine >= 1,
    `${label}: body.startLine must be 1-based integer, got ${JSON.stringify(body.startLine)}`
  );
  assert.ok(
    Number.isInteger(body.endLine) && body.endLine >= body.startLine,
    `${label}: body.endLine (${body.endLine}) must be >= startLine (${body.startLine})`
  );
  assert.ok(
    Number.isInteger(body.defLine) && body.defLine >= 1,
    `${label}: body.defLine must be 1-based integer, got ${JSON.stringify(body.defLine)}`
  );
  if (expectedDefLine !== undefined) {
    assert.strictEqual(
      body.defLine,
      expectedDefLine,
      `${label}: body.defLine must be exact 1-based line ${expectedDefLine}, got ${body.defLine}`
    );
  }

  const shownLines = body.endLine - body.startLine + 1;
  assert.ok(
    Number.isInteger(body.totalSymbolLines) && body.totalSymbolLines >= shownLines,
    `${label}: body.totalSymbolLines (${body.totalSymbolLines}) must be >= shown lines (${shownLines})`
  );
  assert.strictEqual(
    typeof body.truncated,
    "boolean",
    `${label}: body.truncated must be boolean`
  );
  if (expectTruncated !== undefined) {
    assert.strictEqual(
      body.truncated,
      expectTruncated,
      `${label}: body.truncated must be ${expectTruncated}, got ${body.truncated}`
    );
  }
  if (expectTruncated === false) {
    assert.strictEqual(
      shownLines,
      body.totalSymbolLines,
      `${label}: untruncated body must have endLine - startLine + 1 (${shownLines}) === totalSymbolLines (${body.totalSymbolLines})`
    );
  }
  if (expectedLineCount !== undefined) {
    assert.strictEqual(
      shownLines,
      expectedLineCount,
      `${label}: expected ${expectedLineCount} body lines, got ${shownLines} (${body.startLine}..${body.endLine})`
    );
  }

  assert.strictEqual(typeof body.body, "string", `${label}: body.body must be string`);
  assert.ok(body.body.trim().length > 0, `${label}: body.body must be non-empty`);

  const diskLines = diskLinesOf(expectedAbs);
  const expectedSlice = diskLines.slice(body.startLine - 1, body.endLine).join("\n");
  assert.strictEqual(
    body.body.replace(/\r\n/g, "\n"),
    expectedSlice,
    `${label}: body.body must match exact disk lines ${body.startLine}..${body.endLine} of ${fileRel}`
  );

  if (expectDocSubstring) {
    assert.ok(
      body.body.includes(expectDocSubstring),
      `${label}: body.body must include doc comment ${JSON.stringify(expectDocSubstring)}, got:\n${body.body}`
    );
  }
}

function assertShapesValid(shapes, { label, expectedLanguageId }) {
  assert.ok(Array.isArray(shapes), `${label}: result.shapes must be an array`);
  for (const [idx, s] of shapes.entries()) {
    const tag = `${label} shapes[${idx}]`;
    assert.ok(s && typeof s === "object", `${tag}: must be an object`);
    assert.ok(
      typeof s.typeName === "string" && s.typeName.trim().length > 0,
      `${tag}: typeName must be non-empty string, got ${JSON.stringify(s.typeName)}`
    );
    assert.strictEqual(
      s.languageId,
      expectedLanguageId,
      `${tag}: languageId must be "${expectedLanguageId}", got ${JSON.stringify(s.languageId)}`
    );
    assert.ok(Array.isArray(s.defs), `${tag}: defs must be an array`);
    for (const [dIdx, d] of s.defs.entries()) {
      assert.ok(d && typeof d === "object", `${tag}.defs[${dIdx}]: must be an object`);
      assert.strictEqual(
        typeof d.name,
        "string",
        `${tag}.defs[${dIdx}].name must be string`
      );
      assert.ok(
        typeof d.def === "string" && d.def.trim().length > 0,
        `${tag}.defs[${dIdx}].def for ${d.name} must be non-empty string`
      );
    }
    assert.strictEqual(typeof s.block, "string", `${tag}: block must be string`);
    assert.ok(Array.isArray(s.dropped), `${tag}: dropped must be an array`);
    assert.ok(Array.isArray(s.droppedBy), `${tag}: droppedBy must be an array`);
  }
}

function findShapeByTypeName(shapes, candidateName) {
  return (shapes || []).find(
    (s) =>
      s.typeName === candidateName ||
      s.typeName.endsWith(`.${candidateName}`) ||
      s.typeName.endsWith(`::${candidateName}`) ||
      (Array.isArray(s.defs) &&
        s.defs.some(
          (d) =>
            d.name === candidateName ||
            d.name.endsWith(`.${candidateName}`) ||
            d.name.endsWith(`::${candidateName}`)
        ))
  );
}

function assertReachEntriesValid(reach, ws, label) {
  assert.ok(Array.isArray(reach), `${label}: result.reach must be an array`);
  for (const [idx, entry] of reach.entries()) {
    const tag = `${label} reach[${idx}]`;
    assert.ok(entry && typeof entry === "object", `${tag}: must be an object`);
    assert.ok(
      typeof entry.name === "string" && entry.name.trim().length > 0,
      `${tag}: name must be non-empty string`
    );
    assert.strictEqual(typeof entry.file, "string", `${tag}: file must be string`);
    assert.ok(path.isAbsolute(entry.file), `${tag}: file must be absolute`);
    assert.strictEqual(
      isInsideRoot(entry.file, ws),
      true,
      `${tag}: reach entry ${entry.file} must stay strictly inside workspace ${ws}`
    );
    assert.strictEqual(
      Number.isInteger(entry.line) && entry.line >= 1,
      true,
      `${tag}: line must be 1-based integer, got ${JSON.stringify(entry.line)}`
    );
    assert.ok(
      typeof entry.signature === "string" && entry.signature.trim().length > 0,
      `${tag}: signature must be non-empty string`
    );
  }
}

function assertExpectedReachPresent(reach, ws, expected, label) {
  const expectedAbs = fs.realpathSync(path.join(ws, expected.fileRel));
  const hit = (reach || []).find((e) => {
    try {
      return e.name.includes(expected.name) && fs.realpathSync(e.file) === expectedAbs;
    } catch {
      return false;
    }
  });
  assert.ok(
    hit,
    `${label}: missing direct workspace callee ${expected.name} in ${expected.fileRel}; got reach=${JSON.stringify(reach)}`
  );
  assert.strictEqual(
    hit.line,
    expected.line,
    `${label}: reach entry ${expected.name} must have exact 1-based line ${expected.line}, got ${hit.line}`
  );
  assert.ok(
    hit.signature.includes(expected.name),
    `${label}: reach entry ${expected.name} signature must include its name, got ${JSON.stringify(hit.signature)}`
  );
  return hit;
}

function assertCallerEntriesValid(entries, ws, label) {
  assert.ok(Array.isArray(entries), `${label}: callers.entries must be an array`);
  for (const [idx, c] of entries.entries()) {
    const tag = `${label} callers.entries[${idx}]`;
    assert.ok(c && typeof c === "object", `${tag}: must be an object`);
    assert.ok(
      typeof c.name === "string" && c.name.trim().length > 0,
      `${tag}: name must be non-empty string`
    );
    assert.strictEqual(typeof c.file, "string", `${tag}: file must be string`);
    assert.ok(
      path.isAbsolute(c.file),
      `${tag}: file must be absolute, got ${JSON.stringify(c.file)}`
    );
    assert.strictEqual(
      Number.isInteger(c.line) && c.line >= 1,
      true,
      `${tag}: line must be 1-based integer, got ${JSON.stringify(c.line)}`
    );
    assert.strictEqual(
      Number.isInteger(c.column) && c.column >= 1,
      true,
      `${tag}: column must be 1-based integer, got ${JSON.stringify(c.column)}`
    );
    assert.strictEqual(
      Number.isInteger(c.callerDefLine) && c.callerDefLine >= 1,
      true,
      `${tag}: callerDefLine must be 1-based integer, got ${JSON.stringify(c.callerDefLine)}`
    );
    assert.strictEqual(
      typeof c.inWorkspace,
      "boolean",
      `${tag}: inWorkspace must be boolean`
    );
    assert.strictEqual(typeof c.snippet, "string", `${tag}: snippet must be string`);
    const diskLine = diskLineAt(c.file, c.line);
    assert.strictEqual(
      c.snippet,
      diskLine.trim(),
      `${tag}: snippet must match trimmed disk line ${c.file}:${c.line}`
    );
    assert.ok(
      c.column <= diskLine.length + 1,
      `${tag}: 1-based column ${c.column} exceeds line length ${diskLine.length}`
    );
    if (c.inWorkspace) {
      assert.strictEqual(
        isInsideRoot(c.file, ws),
        true,
        `${tag}: inWorkspace=true entry ${c.file} must be inside ${ws}`
      );
    }
  }
}

function assertExpectedCallerPresent(entries, ws, expected, label) {
  const expectedAbs = fs.realpathSync(path.join(ws, expected.fileRel));
  const match = (entries || []).find((c) => {
    try {
      return fs.realpathSync(c.file) === expectedAbs && c.line === expected.callLine;
    } catch {
      return false;
    }
  });
  assert.ok(
    match,
    `${label}: missing expected caller at ${expected.fileRel}:${expected.callLine} (${expected.name}); got entries=${JSON.stringify(entries)}`
  );
  assert.ok(
    match.name.includes(expected.name),
    `${label}: caller at ${expected.fileRel}:${expected.callLine} must include name ${JSON.stringify(expected.name)}, got ${JSON.stringify(match.name)}`
  );
  assert.strictEqual(
    match.callerDefLine,
    expected.defLine,
    `${label}: caller ${expected.name} callerDefLine must be exact 1-based line ${expected.defLine}, got ${match.callerDefLine}`
  );
  assert.notStrictEqual(
    match.line,
    match.callerDefLine,
    `${label}: fixture invariant: call site line (${match.line}) must differ from callerDefLine (${match.callerDefLine})`
  );
  assert.strictEqual(
    match.inWorkspace,
    true,
    `${label}: caller ${expected.name} must have inWorkspace: true`
  );
  assert.ok(
    match.column >= 2,
    `${label}: indented call site ${expected.name} must have 1-based column >= 2, got ${match.column}`
  );
  return match;
}

function assertPackCallersSummary(callers, opts) {
  const {
    label,
    ws,
    expectedProvenZero,
    expectedTruncated,
    expectUsages = false,
  } = opts;

  assert.ok(
    callers && typeof callers === "object",
    `${label}: result.callers must be an object`
  );
  assert.strictEqual(
    Number.isInteger(callers.blastCount) && callers.blastCount >= 0,
    true,
    `${label}: callers.blastCount must be non-negative integer, got ${JSON.stringify(callers.blastCount)}`
  );
  assert.strictEqual(
    typeof callers.provenZero,
    "boolean",
    `${label}: callers.provenZero must be boolean`
  );
  if (expectedProvenZero !== undefined) {
    assert.strictEqual(
      callers.provenZero,
      expectedProvenZero,
      `${label}: callers.provenZero must be ${expectedProvenZero}, got ${callers.provenZero} (unverifiedReason=${JSON.stringify(callers.unverifiedReason)})`
    );
  }
  assert.strictEqual(
    typeof callers.truncated,
    "boolean",
    `${label}: callers.truncated must be boolean`
  );
  if (expectedTruncated !== undefined) {
    assert.strictEqual(
      callers.truncated,
      expectedTruncated,
      `${label}: callers.truncated must be ${expectedTruncated}, got ${callers.truncated}`
    );
  }
  assertCallerEntriesValid(callers.entries, ws, label);

  if (callers.provenZero === true) {
    assert.strictEqual(
      callers.unverifiedReason,
      undefined,
      `${label}: callers.unverifiedReason must be omitted when provenZero is true`
    );
    assert.strictEqual(callers.blastCount, 0, `${label}: provenZero requires blastCount === 0`);
    assert.strictEqual(callers.entries.length, 0, `${label}: provenZero requires entries.length === 0`);
  } else if (callers.entries.length === 0 && !callers.truncated && callers.blastCount === 0) {
    assert.ok(
      typeof callers.unverifiedReason === "string" && callers.unverifiedReason.trim().length > 0,
      `${label}: callers.unverifiedReason must be non-empty when provenZero is false and callers are empty, got ${JSON.stringify(callers.unverifiedReason)}`
    );
  }

  if (!expectUsages) {
    assert.strictEqual(
      callers.usages,
      undefined,
      `${label}: callers.usages must be omitted when --usages is not passed, got ${JSON.stringify(callers.usages)}`
    );
  } else {
    assert.ok(
      Array.isArray(callers.usages),
      `${label}: callers.usages must be an array when --usages is passed`
    );
  }
}

function assertBudgetValid(budget, { label, expectedLimitTokens, expectedTruncated }) {
  assert.ok(budget && typeof budget === "object", `${label}: result.budget must be an object`);
  if (expectedLimitTokens !== undefined) {
    assert.strictEqual(
      budget.limitTokens,
      expectedLimitTokens,
      `${label}: budget.limitTokens must be ${JSON.stringify(expectedLimitTokens)}, got ${JSON.stringify(budget.limitTokens)}`
    );
  } else {
    assert.ok(
      budget.limitTokens === null ||
        (Number.isInteger(budget.limitTokens) && budget.limitTokens > 0),
      `${label}: budget.limitTokens must be null or positive integer, got ${JSON.stringify(budget.limitTokens)}`
    );
  }
  assert.strictEqual(
    Number.isInteger(budget.usedTokens) && budget.usedTokens > 0,
    true,
    `${label}: budget.usedTokens must be a positive integer, got ${JSON.stringify(budget.usedTokens)}`
  );
  assert.strictEqual(
    typeof budget.truncated,
    "boolean",
    `${label}: budget.truncated must be boolean`
  );
  if (expectedTruncated !== undefined) {
    assert.strictEqual(
      budget.truncated,
      expectedTruncated,
      `${label}: budget.truncated must be ${expectedTruncated}, got ${budget.truncated} (dropped=${JSON.stringify(budget.dropped)})`
    );
  }
  assert.ok(Array.isArray(budget.dropped), `${label}: budget.dropped must be an array`);
  for (const [idx, d] of budget.dropped.entries()) {
    const tag = `${label} budget.dropped[${idx}]`;
    assert.ok(d && typeof d === "object", `${tag}: must be an object`);
    assert.ok(
      VALID_DROPPED_SECTIONS.has(d.section),
      `${tag}: section must be valid, got ${JSON.stringify(d.section)}`
    );
    assert.ok(
      VALID_DROPPED_CAUSES.has(d.cause),
      `${tag}: cause must be valid, got ${JSON.stringify(d.cause)}`
    );
    if (d.name !== undefined) {
      assert.ok(
        typeof d.name === "string" && d.name.trim().length > 0,
        `${tag}: name must be non-empty string when present, got ${JSON.stringify(d.name)}`
      );
    }
  }
}

function assertPackBaseResult(r, opts) {
  const {
    label,
    ws,
    fileRel,
    languageId,
    expectedSymbolIncludes,
    expectShapes = true,
    expectReach = true,
    expectCallers = true,
  } = opts;

  assert.ok(r && typeof r === "object", `${label}: result must be an object`);
  assert.ok(
    typeof r.symbol === "string" && r.symbol.trim().length > 0,
    `${label}: result.symbol must be non-empty string`
  );
  if (expectedSymbolIncludes) {
    assert.ok(
      r.symbol.includes(expectedSymbolIncludes),
      `${label}: result.symbol must include ${JSON.stringify(expectedSymbolIncludes)}, got ${JSON.stringify(r.symbol)}`
    );
  }

  const expectedAbs = fs.realpathSync(path.join(ws, fileRel));
  assert.strictEqual(typeof r.file, "string", `${label}: result.file must be string`);
  assert.ok(path.isAbsolute(r.file), `${label}: result.file must be absolute`);
  assert.strictEqual(
    fs.realpathSync(r.file),
    expectedAbs,
    `${label}: result.file must resolve to ${expectedAbs}, got ${JSON.stringify(r.file)}`
  );
  assert.strictEqual(
    r.file,
    expectedAbs,
    `${label}: result.file must be canonical path ${expectedAbs}, got ${JSON.stringify(r.file)}`
  );
  assert.strictEqual(
    r.languageId,
    languageId,
    `${label}: result.languageId must be "${languageId}", got ${JSON.stringify(r.languageId)}`
  );

  if (expectShapes) {
    assertShapesValid(r.shapes, { label, expectedLanguageId: languageId });
  } else {
    assert.strictEqual(
      r.shapes,
      undefined,
      `${label}: result.shapes must be omitted when --no-shapes is passed, got ${JSON.stringify(r.shapes)}`
    );
  }

  if (expectReach) {
    assertReachEntriesValid(r.reach, ws, label);
  } else {
    assert.strictEqual(
      r.reach,
      undefined,
      `${label}: result.reach must be omitted when --no-reach is passed, got ${JSON.stringify(r.reach)}`
    );
  }

  if (!expectCallers) {
    assert.strictEqual(
      r.callers,
      undefined,
      `${label}: result.callers must be omitted when --no-callers is passed, got ${JSON.stringify(r.callers)}`
    );
  }
}

// ---------------------------------------------------------------------------
// Deterministic fake stdio `gopls` server for wire-level zero-work & epistemic
// `provenZero` honesty tests (pure black-box: spawned by real c80d from PATH).
//
// Env knobs:
//   FAKE_GOPLS_MODE:
//     - "healthy"           : advertises callHierarchyProvider: true,
//                             supports documentSymbol, workspace/symbol,
//                             hover, definition, prepareCallHierarchy, and
//                             incomingCalls -> [] (clean provenZero: true).
//     - "no-call-hierarchy" : omits callHierarchyProvider from initialize;
//                             returns -32601 if prepareCallHierarchy/incomingCalls
//                             is ever invoked.
//     - "incoming-error"    : advertises callHierarchyProvider: true,
//                             prepareCallHierarchy succeeds, incomingCalls -> -32603.
//   FAKE_GOPLS_PID_LOG    : appends process.pid on startup.
//   FAKE_GOPLS_METHOD_LOG : appends every received LSP method name (one per line).
//   FAKE_GOPLS_RPC_LOG    : appends JSON lines with method + key params.
// ---------------------------------------------------------------------------

const FAKE_GOPLS_SCRIPT = `#!${process.execPath}
"use strict";
const fs = require("fs");
const path = require("path");
const { fileURLToPath, pathToFileURL } = require("url");

if (process.argv.includes("version")) {
  process.stdout.write("golang.org/x/tools/gopls v0.16.0\\n");
  process.exit(0);
}

const mode = process.env.FAKE_GOPLS_MODE || "healthy";
const pidLog = process.env.FAKE_GOPLS_PID_LOG;
const methodLog = process.env.FAKE_GOPLS_METHOD_LOG;
const rpcLog = process.env.FAKE_GOPLS_RPC_LOG;

if (pidLog) {
  try { fs.appendFileSync(pidLog, String(process.pid) + "\\n"); } catch {}
}

const logMethod = (m, params) => {
  if (!m) return;
  if (methodLog) {
    try { fs.appendFileSync(methodLog, String(m) + "\\n"); } catch {}
  }
  if (rpcLog) {
    try {
      const rec = { method: String(m) };
      if (params && params.query !== undefined) rec.query = params.query;
      if (params && params.textDocument && params.textDocument.uri) {
        rec.uri = params.textDocument.uri;
      }
      if (params && params.position) {
        rec.line = params.position.line;
        rec.character = params.position.character;
      }
      fs.appendFileSync(rpcLog, JSON.stringify(rec) + "\\n");
    } catch {}
  }
};

const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "utf8");
  try { process.stdout.write(Buffer.concat([header, body])); } catch {}
};

let rootDir = null;
const openDocs = new Map();

const readDocText = (uri) => {
  if (openDocs.has(uri)) return openDocs.get(uri);
  try {
    return fs.readFileSync(fileURLToPath(uri), "utf8");
  } catch {
    return "";
  }
};

const readDocLines = (uri) => readDocText(uri).split(/\\r?\\n/);

const listGoFiles = (dir) => {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".go")) out.push(full);
    }
  };
  walk(dir);
  return out;
};

const parseGoFile = (uri) => {
  const lines = readDocLines(uri);
  let pkg = "";
  for (const l of lines) {
    const pm = /^package\\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(l.trim());
    if (pm) { pkg = pm[1]; break; }
  }
  const structs = [];
  const funcs = [];

  for (let i = 0; i < lines.length; i += 1) {
    const sm = /^type\\s+([A-Za-z_][A-Za-z0-9_]*)\\s+struct\\s*\\{/.exec(lines[i]);
    if (sm) {
      const name = sm[1];
      const col = lines[i].indexOf(name);
      let endLine = i;
      const children = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === "}") {
          endLine = j;
          break;
        }
        const fm = /^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s+([^\\s]+)/.exec(lines[j]);
        if (fm) {
          const fcol = lines[j].indexOf(fm[1]);
          children.push({
            name: fm[1],
            kind: 8,
            range: {
              start: { line: j, character: 0 },
              end: { line: j, character: lines[j].length },
            },
            selectionRange: {
              start: { line: j, character: fcol },
              end: { line: j, character: fcol + fm[1].length },
            },
          });
        }
      }
      structs.push({
        name,
        pkg,
        kind: 23,
        uri,
        text: lines.slice(i, endLine + 1).join("\\n"),
        range: {
          start: { line: i, character: 0 },
          end: { line: endLine, character: (lines[endLine] || "").length },
        },
        selectionRange: {
          start: { line: i, character: col },
          end: { line: i, character: col + name.length },
        },
        children,
      });
      continue;
    }

    const fm = /^func\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\(/.exec(lines[i]);
    if (fm) {
      const name = fm[1];
      const col = lines[i].indexOf(name);
      let endLine = i;
      for (let j = i; j < lines.length; j += 1) {
        if (lines[j].trim() === "}") {
          endLine = j;
          break;
        }
      }
      funcs.push({
        name,
        pkg,
        kind: 12,
        uri,
        signature: lines[i].replace(/\\s*\\{\\s*$/, "").trim(),
        range: {
          start: { line: i, character: 0 },
          end: { line: endLine, character: (lines[endLine] || "").length },
        },
        selectionRange: {
          start: { line: i, character: col },
          end: { line: i, character: col + name.length },
        },
      });
    }
  }
  return { pkg, structs, funcs, lines };
};

let buf = Buffer.alloc(0);

const handleMessage = (msg) => {
  if (msg.method) logMethod(msg.method, msg.params);

  if (msg.method === "initialize" && msg.id !== undefined) {
    const uri =
      (msg.params && msg.params.rootUri) ||
      (msg.params &&
        Array.isArray(msg.params.workspaceFolders) &&
        msg.params.workspaceFolders[0] &&
        msg.params.workspaceFolders[0].uri);
    if (uri) {
      try { rootDir = fileURLToPath(uri); } catch {}
    } else if (msg.params && msg.params.rootPath) {
      rootDir = msg.params.rootPath;
    }
    const capabilities = {
      textDocumentSync: 2,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
    };
    if (mode !== "no-call-hierarchy") {
      capabilities.callHierarchyProvider = true;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { capabilities } });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "textDocument/didOpen" && msg.params && msg.params.textDocument) {
    openDocs.set(msg.params.textDocument.uri, msg.params.textDocument.text || "");
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: msg.params.textDocument.uri, diagnostics: [] },
    });
    return;
  }

  if (msg.method === "textDocument/didChange" && msg.params && msg.params.textDocument) {
    const changes = msg.params.contentChanges || [];
    if (changes.length > 0 && typeof changes[changes.length - 1].text === "string") {
      openDocs.set(msg.params.textDocument.uri, changes[changes.length - 1].text);
    }
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: msg.params.textDocument.uri, diagnostics: [] },
    });
    return;
  }

  if (msg.method === "shutdown" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }

  if (msg.method === "exit") {
    process.exit(0);
    return;
  }

  if (msg.method === "textDocument/documentSymbol" && msg.id !== undefined) {
    const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
    const parsed = parseGoFile(uri);
    const symbols = [
      ...parsed.structs.map(({ name, kind, range, selectionRange, children }) => ({
        name,
        kind,
        range,
        selectionRange,
        children,
      })),
      ...parsed.funcs.map(({ name, kind, range, selectionRange }) => ({
        name,
        kind,
        range,
        selectionRange,
      })),
    ];
    send({ jsonrpc: "2.0", id: msg.id, result: symbols });
    return;
  }

  if (msg.method === "workspace/symbol" && msg.id !== undefined) {
    const query = String((msg.params && msg.params.query) || "").trim();
    const qLower = query.toLowerCase();
    const files = listGoFiles(rootDir);
    const uris = new Set(files.map((f) => pathToFileURL(f).href));
    for (const u of openDocs.keys()) uris.add(u);

    const out = [];
    for (const uri of uris) {
      const parsed = parseGoFile(uri);
      for (const st of parsed.structs) {
        const qualified = parsed.pkg ? parsed.pkg + "." + st.name : st.name;
        if (
          !qLower ||
          st.name.toLowerCase().includes(qLower) ||
          qualified.toLowerCase().includes(qLower)
        ) {
          out.push({
            name: st.name,
            kind: st.kind,
            containerName: parsed.pkg,
            location: { uri, range: st.selectionRange },
          });
        }
      }
      for (const fn of parsed.funcs) {
        const qualified = parsed.pkg ? parsed.pkg + "." + fn.name : fn.name;
        if (
          !qLower ||
          fn.name.toLowerCase().includes(qLower) ||
          qualified.toLowerCase().includes(qLower)
        ) {
          out.push({
            name: fn.name,
            kind: fn.kind,
            containerName: parsed.pkg,
            location: { uri, range: fn.selectionRange },
          });
        }
      }
    }
    send({ jsonrpc: "2.0", id: msg.id, result: out });
    return;
  }

  if (msg.method === "textDocument/hover" && msg.id !== undefined) {
    const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
    const pos = msg.params && msg.params.position;
    const parsed = parseGoFile(uri);
    let hover = null;
    if (pos) {
      for (const st of parsed.structs) {
        if (pos.line === st.range.start.line) {
          hover = {
            contents: { kind: "markdown", value: "\`\`\`go\\n" + st.text + "\\n\`\`\`" },
          };
          break;
        }
      }
      if (!hover) {
        for (const fn of parsed.funcs) {
          if (pos.line === fn.selectionRange.start.line) {
            hover = {
              contents: { kind: "markdown", value: "\`\`\`go\\n" + fn.signature + "\\n\`\`\`" },
            };
            break;
          }
        }
      }
      if (!hover && pos.line >= 0 && pos.line < parsed.lines.length) {
        const lineText = parsed.lines[pos.line];
        for (const st of parsed.structs) {
          const idx = lineText.indexOf(st.name);
          if (idx !== -1 && pos.character >= idx && pos.character <= idx + st.name.length) {
            hover = {
              contents: { kind: "markdown", value: "\`\`\`go\\n" + st.text + "\\n\`\`\`" },
            };
            break;
          }
        }
      }
    }
    send({ jsonrpc: "2.0", id: msg.id, result: hover });
    return;
  }

  if (msg.method === "textDocument/definition" && msg.id !== undefined) {
    const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
    const pos = msg.params && msg.params.position;
    const parsed = parseGoFile(uri);
    let result = [];
    if (pos && pos.line >= 0 && pos.line < parsed.lines.length) {
      const lineText = parsed.lines[pos.line];
      for (const fn of parsed.funcs) {
        if (fn.selectionRange.start.line === pos.line) continue;
        const idx = lineText.indexOf(fn.name + "(");
        if (idx !== -1 && pos.character >= idx && pos.character < idx + fn.name.length) {
          result = [{ uri, range: fn.selectionRange }];
          break;
        }
      }
      if (result.length === 0) {
        for (const st of parsed.structs) {
          if (st.selectionRange.start.line === pos.line) continue;
          const idx = lineText.indexOf(st.name);
          if (idx !== -1 && pos.character >= idx && pos.character < idx + st.name.length) {
            result = [{ uri, range: st.selectionRange }];
            break;
          }
        }
      }
    }
    send({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }

  if (msg.method === "textDocument/prepareCallHierarchy" && msg.id !== undefined) {
    if (mode === "no-call-hierarchy") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "callHierarchyProvider not supported" },
      });
      return;
    }
    const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
    const posLine = msg.params && msg.params.position ? msg.params.position.line : -1;
    const parsed = parseGoFile(uri);
    const hit =
      parsed.funcs.find((f) => f.selectionRange.start.line === posLine) ||
      parsed.funcs.find((f) => posLine >= f.range.start.line && posLine <= f.range.end.line);
    const item = hit
      ? {
          name: hit.name,
          kind: hit.kind,
          uri: hit.uri,
          range: hit.range,
          selectionRange: hit.selectionRange,
        }
      : null;
    send({ jsonrpc: "2.0", id: msg.id, result: item ? [item] : [] });
    return;
  }

  if (msg.method === "callHierarchy/incomingCalls" && msg.id !== undefined) {
    if (mode === "incoming-error") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: "injected internal error on incomingCalls" },
      });
      return;
    }
    if (mode === "no-call-hierarchy") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "callHierarchy/incomingCalls unsupported" },
      });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: [] });
    return;
  }

  if (msg.method === "textDocument/references" && msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: [] });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: [] });
  }
};

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const header = buf.slice(0, sep).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) {
      buf = buf.slice(sep + 4);
      continue;
    }
    const len = Number(m[1]);
    const total = sep + 4 + len;
    if (buf.length < total) break;
    const raw = buf.slice(sep + 4, total).toString("utf8");
    buf = buf.slice(total);
    try {
      handleMessage(JSON.parse(raw));
    } catch {}
  }
});

process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
`;

function createFakeGoplsDir(sb, tag) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `c83p2-fg-${tag}-`))
  );
  sb.extraDirs.push(dir);
  const pidLog = path.join(dir, "pids.log");
  const methodLog = path.join(dir, "methods.log");
  const rpcLog = path.join(dir, "rpcs.log");
  fs.writeFileSync(pidLog, "");
  fs.writeFileSync(methodLog, "");
  fs.writeFileSync(rpcLog, "");
  sb.pidLogs.push(pidLog);

  const binPath = path.join(dir, "gopls");
  fs.writeFileSync(binPath, FAKE_GOPLS_SCRIPT, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);

  return { dir, pidLog, methodLog, rpcLog, binPath };
}

// ===========================================================================
// Suite 1: TypeScript live `c80 pack` suite (unconditional)
// ===========================================================================

test("Phase 2 [TypeScript]: c80 pack full working set, dedup, usages boundary, limits, budget, omissions, :line, and disk-sync freshness", async (t) => {
  await withIsolatedWorkspace(
    "ts",
    async (sb) => {
      linkTypeScript(sb.ws);

      const typesTs = [
        "// Domain types for Phase 2 c80 pack TypeScript contract suite.",
        "",
        "export interface SharedInfo {",
        "  sharedAuditCode: string;",
        "  originRegion: string;",
        "  traceCorrelationId: string;",
        "  complianceBucket: string;",
        "}",
        "",
        "export interface OrderInput {",
        "  orderId: string;",
        "  customerAccountKey: string;",
        "  qty: number;",
        "  unitCents: number;",
        "  currencyCode: string;",
        "  meta: SharedInfo;",
        "}",
        "",
        "export interface OrderReceipt {",
        "  orderId: string;",
        "  totalCents: number;",
        "  tagSummary: string;",
        "  settlementReference?: string;",
        "  meta: SharedInfo;",
        "}",
        "",
        "export interface ProcessingTag {",
        '  channel: "web" | "mobile" | "partner";',
        "  label: string;",
        "  priorityTier?: number;",
        "  routingPartition?: string;",
        "}",
        "",
        "export interface FreshTag {",
        "  freshMarker: string;",
        "  freshEpoch: number;",
        "}",
        "",
      ].join("\n");

      const helpersTs = [
        "// Direct workspace callees for c80 pack reach verification.",
        "",
        "export function computeTax(subtotalCents: number): number {",
        "  return Math.round(subtotalCents * 0.08);",
        "}",
        "",
        "export function formatAuditLabel(orderId: string): string {",
        '  return "ord:" + orderId;',
        "}",
        "",
      ].join("\n");

      const processorTs = [
        'import { computeTax, formatAuditLabel } from "./helpers";',
        'import type { OrderInput, OrderReceipt, ProcessingTag } from "./types";',
        "",
        "/** Process a customer order and build its audited receipt. */",
        "export function processOrder(input: OrderInput): OrderReceipt {",
        "  const sub = input.qty * input.unitCents;",
        "  const tax = computeTax(sub);",
        "  const tag: ProcessingTag = {",
        '    channel: "web",',
        "    label: formatAuditLabel(input.orderId),",
        "  };",
        "  return {",
        "    orderId: input.orderId,",
        "    totalCents: sub + tax,",
        "    tagSummary: tag.label,",
        "    meta: input.meta,",
        "  };",
        "}",
        "",
        "/** Helper intentionally unreferenced across the workspace. */",
        "function unusedInternalHelper(seed: number): number {",
        "  return seed * 2 - 5;",
        "}",
        "",
      ].join("\n");

      const alphaTs = [
        'import { processOrder } from "./processor";',
        'import type { OrderInput, OrderReceipt } from "./types";',
        "",
        "export function runAlphaCheckout(input: OrderInput): OrderReceipt {",
        '  const alphaWorkspaceMarker = "alpha-checkout";',
        "  void alphaWorkspaceMarker;",
        "  return processOrder(input);",
        "}",
        "",
      ].join("\n");

      const betaTs = [
        'import { processOrder } from "./processor";',
        'import type { OrderInput, OrderReceipt } from "./types";',
        "",
        "export function runBetaCheckout(input: OrderInput): OrderReceipt {",
        '  const betaWorkspaceMarker = "beta-checkout";',
        "  void betaWorkspaceMarker;",
        "  return processOrder(input);",
        "}",
        "",
      ].join("\n");

      const outsideTs = [
        'import { processOrder } from "../ws/src/processor";',
        'import type { OrderInput, OrderReceipt } from "../ws/src/types";',
        "",
        "export function externalLeakSentinel(input: OrderInput): OrderReceipt {",
        '  const EXTERNAL_USAGE_LEAK_SENTINEL = "must-never-appear-in-usages";',
        "  void EXTERNAL_USAGE_LEAK_SENTINEL;",
        "  return processOrder(input);",
        "}",
        "",
      ].join("\n");

      const extDir = path.join(sb.parentDir, "ws-external");
      writeFiles(extDir, {
        "outside.ts": outsideTs,
      });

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
            include: ["src/**/*.ts", "../ws-external/**/*.ts"],
          },
          null,
          2
        ),
        "src/types.ts": typesTs,
        "src/helpers.ts": helpersTs,
        "src/processor.ts": processorTs,
        "src/alpha.ts": alphaTs,
        "src/beta.ts": betaTs,
      });

      const lineProcessOrder = lineOf(processorTs, /^export function processOrder\b/);
      const lineProcessDoc = lineOf(processorTs, /Process a customer order/);
      const lineUnusedHelper = lineOf(processorTs, /^function unusedInternalHelper\b/);
      const lineComputeTax = lineOf(helpersTs, /^export function computeTax\b/);
      const lineFormatAuditLabel = lineOf(helpersTs, /^export function formatAuditLabel\b/);
      const lineAlphaDef = lineOf(alphaTs, /^export function runAlphaCheckout\b/);
      const lineAlphaCall = lineOf(alphaTs, /return processOrder\(input\);/);
      const lineBetaDef = lineOf(betaTs, /^export function runBetaCheckout\b/);
      const lineBetaCall = lineOf(betaTs, /return processOrder\(input\);/);

      const alphaAbs = fs.realpathSync(path.join(sb.ws, "src/alpha.ts"));
      const betaAbs = fs.realpathSync(path.join(sb.ws, "src/beta.ts"));
      const outsideAbs = fs.realpathSync(path.join(extDir, "outside.ts"));
      assert.strictEqual(
        isInsideRoot(outsideAbs, sb.ws),
        false,
        "rig precondition: ../ws-external/outside.ts must be strictly outside workspaceRoot"
      );

      let defaultPack = null;

      await t.test(
        "1a. default pack returns body, deduped shapes (param+return+body+SharedInfo once), reach, callers, budget (JSON + text)",
        async () => {
          const jsonRes = await runC80(
            [
              "pack",
              "src/processor.ts::processOrder",
              "--root",
              sb.ws,
              "--wait-ready",
              "30000",
              "--json",
            ],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 }
          );
          recordDaemonPidSync(sb.ws, sb.runtimeDir);

          assert.strictEqual(
            jsonRes.status,
            0,
            `ts default pack JSON must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
          );
          assertValidPackEnvelope(jsonRes, "ts default pack");
          assert.strictEqual(jsonRes.json.ok, true);

          const r = jsonRes.json.result;
          defaultPack = r;

          assertPackBaseResult(r, {
            label: "ts default pack",
            ws: sb.ws,
            fileRel: "src/processor.ts",
            languageId: "typescript",
            expectedSymbolIncludes: "processOrder",
            expectShapes: true,
            expectReach: true,
            expectCallers: true,
          });

          // Body matches exact disk lines including leading doc comment.
          assertBodyMatchesDisk(r.body, {
            label: "ts default pack body",
            ws: sb.ws,
            fileRel: "src/processor.ts",
            languageId: "typescript",
            expectedSymbolIncludes: "processOrder",
            expectedDefLine: lineProcessOrder,
            expectDocSubstring: "Process a customer order and build its audited receipt.",
            expectTruncated: false,
          });
          assert.strictEqual(
            r.body.startLine,
            lineProcessDoc,
            `body.startLine must include attached doc comment at line ${lineProcessDoc}, got ${r.body.startLine}`
          );

          // Shapes: param (OrderInput), return (OrderReceipt), body (ProcessingTag).
          const inputShape = findShapeByTypeName(r.shapes, "OrderInput");
          const receiptShape = findShapeByTypeName(r.shapes, "OrderReceipt");
          const tagShape = findShapeByTypeName(r.shapes, "ProcessingTag");
          assert.ok(
            inputShape,
            `shapes must resolve parameter type OrderInput; got ${JSON.stringify(r.shapes.map((s) => s.typeName))}`
          );
          assert.ok(
            receiptShape,
            `shapes must resolve return type OrderReceipt; got ${JSON.stringify(r.shapes.map((s) => s.typeName))}`
          );
          assert.ok(
            tagShape,
            `shapes must resolve body-referenced type ProcessingTag; got ${JSON.stringify(r.shapes.map((s) => s.typeName))}`
          );
          assert.ok(
            findShapeByTypeName(r.shapes, "FreshTag") === undefined,
            "rig precondition: unreferenced FreshTag must not be in default pack shapes before disk edit"
          );

          // Transitive deduplication invariant: SharedInfo is referenced by BOTH
          // OrderInput and OrderReceipt, yet its definition must appear EXACTLY ONCE.
          const allDefs = r.shapes.flatMap((s) => s.defs);
          const sharedDefs = allDefs.filter(
            (d) =>
              d.name === "SharedInfo" ||
              d.name.endsWith(".SharedInfo") ||
              d.name.endsWith("::SharedInfo")
          );
          assert.strictEqual(
            sharedDefs.length,
            1,
            `SharedInfo nested under both OrderInput and OrderReceipt must NOT be duplicated across shapes[].defs; found ${sharedDefs.length}: ${JSON.stringify(allDefs.map((d) => d.name))}`
          );
          assert.ok(
            sharedDefs[0].def.includes("sharedAuditCode"),
            `SharedInfo def must carry its fields (sharedAuditCode), got ${JSON.stringify(sharedDefs[0].def)}`
          );
          const allShapeBlocks = r.shapes.map((s) => s.block).join("\n");
          assert.strictEqual(
            countOccurrences(allShapeBlocks, "sharedAuditCode"),
            1,
            `SharedInfo field sharedAuditCode must appear exactly once across all shapes[].block (no duplicate transitive rendering);\nblocks:\n${allShapeBlocks}`
          );

          // Reach: direct workspace callees computeTax and formatAuditLabel.
          assertExpectedReachPresent(
            r.reach,
            sb.ws,
            { name: "computeTax", fileRel: "src/helpers.ts", line: lineComputeTax },
            "ts default pack reach computeTax"
          );
          assertExpectedReachPresent(
            r.reach,
            sb.ws,
            { name: "formatAuditLabel", fileRel: "src/helpers.ts", line: lineFormatAuditLabel },
            "ts default pack reach formatAuditLabel"
          );

          // Callers: >= 2 workspace callers across src/alpha.ts and src/beta.ts; usages omitted.
          assertPackCallersSummary(r.callers, {
            label: "ts default pack callers",
            ws: sb.ws,
            expectedProvenZero: false,
            expectedTruncated: false,
            expectUsages: false,
          });
          assert.ok(
            r.callers.blastCount >= 2,
            `expected callers.blastCount >= 2, got ${r.callers.blastCount}`
          );
          assertExpectedCallerPresent(
            r.callers.entries,
            sb.ws,
            {
              fileRel: "src/alpha.ts",
              defLine: lineAlphaDef,
              callLine: lineAlphaCall,
              name: "runAlphaCheckout",
            },
            "ts default pack caller alpha"
          );
          assertExpectedCallerPresent(
            r.callers.entries,
            sb.ws,
            {
              fileRel: "src/beta.ts",
              defLine: lineBetaDef,
              callLine: lineBetaCall,
              name: "runBetaCheckout",
            },
            "ts default pack caller beta"
          );

          // Budget: frontier default 12000, untruncated.
          assertBudgetValid(r.budget, {
            label: "ts default pack budget",
            expectedLimitTokens: 12000,
            expectedTruncated: false,
          });
          assert.strictEqual(
            r.budget.dropped.filter((d) => d.cause === "budget").length,
            0,
            `default pack under 12000 tokens must have 0 budget drops; got ${JSON.stringify(r.budget.dropped)}`
          );

          // Text mode format check.
          const textRes = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            textRes.status,
            0,
            `ts default pack text must exit 0; stdout=${textRes.stdout}\nstderr=${textRes.stderr}`
          );
          for (const hdr of ["=== body ===", "=== shapes ===", "=== reach ===", "=== callers ==="]) {
            assert.ok(
              textRes.stdout.includes(hdr),
              `default pack text must include header ${JSON.stringify(hdr)};\nstdout:\n${textRes.stdout}`
            );
          }
          assert.ok(
            !textRes.stdout.includes("=== usages ==="),
            `default pack text without --usages must NOT include "=== usages ===";\nstdout:\n${textRes.stdout}`
          );
          assert.ok(
            textRes.stdout.indexOf("=== body ===") < textRes.stdout.indexOf("=== shapes ===") &&
              textRes.stdout.indexOf("=== shapes ===") < textRes.stdout.indexOf("=== reach ===") &&
              textRes.stdout.indexOf("=== reach ===") < textRes.stdout.indexOf("=== callers ==="),
            `text sections must appear in priority order body -> shapes -> reach -> callers;\nstdout:\n${textRes.stdout}`
          );
          assert.match(
            textRes.stdout,
            new RegExp(`budget:\\s*${r.budget.usedTokens}/12000 tokens`),
            `default pack text footer must render "budget: ${r.budget.usedTokens}/12000 tokens";\nstdout:\n${textRes.stdout}`
          );
          const shapesSection = extractTextSection(textRes.stdout, "=== shapes ===");
          assert.ok(shapesSection !== null, "expected extractable === shapes === section");
          assert.strictEqual(
            countOccurrences(shapesSection, "sharedAuditCode"),
            1,
            `text === shapes === must render SharedInfo (sharedAuditCode) exactly once;\nsection:\n${shapesSection}`
          );
        }
      );

      await t.test(
        "1b. unused function reports callers.blastCount === 0, provenZero === true, entries: []",
        async () => {
          const res = await runC80(
            ["pack", "src/processor.ts::unusedInternalHelper", "--root", sb.ws, "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            res.status,
            0,
            `unused helper pack must exit 0; stdout=${res.stdout}\nstderr=${res.stderr}`
          );
          assertValidPackEnvelope(res, "ts unused helper");
          assert.strictEqual(res.json.ok, true);
          const r = res.json.result;
          assertBodyMatchesDisk(r.body, {
            label: "ts unused helper body",
            ws: sb.ws,
            fileRel: "src/processor.ts",
            languageId: "typescript",
            expectedSymbolIncludes: "unusedInternalHelper",
            expectedDefLine: lineUnusedHelper,
            expectTruncated: false,
          });
          assertPackCallersSummary(r.callers, {
            label: "ts unused helper callers",
            ws: sb.ws,
            expectedProvenZero: true,
            expectedTruncated: false,
            expectUsages: false,
          });
          assert.strictEqual(r.callers.blastCount, 0);
          assert.strictEqual(r.callers.entries.length, 0);
        }
      );

      await t.test(
        "1c. --usages returns workspace usages and strictly excludes sibling ../ws-external/outside.ts (JSON + text)",
        async () => {
          const jsonRes = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--usages", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            jsonRes.status,
            0,
            `ts --usages JSON must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
          );
          assertValidPackEnvelope(jsonRes, "ts --usages");
          assert.strictEqual(jsonRes.json.ok, true);
          const r = jsonRes.json.result;

          assertPackCallersSummary(r.callers, {
            label: "ts --usages callers",
            ws: sb.ws,
            expectedProvenZero: false,
            expectedTruncated: false,
            expectUsages: true,
          });
          assert.ok(
            r.callers.usages.length >= 1,
            `expected non-empty callers.usages when --usages is passed; got ${JSON.stringify(r.callers.usages)}`
          );
          for (const [idx, u] of r.callers.usages.entries()) {
            assert.strictEqual(typeof u.file, "string", `usages[${idx}].file must be string`);
            assert.ok(path.isAbsolute(u.file), `usages[${idx}].file must be absolute`);
            assert.strictEqual(
              isInsideRoot(u.file, sb.ws),
              true,
              `usages[${idx}].file (${u.file}) LEAKED outside workspaceRoot (${sb.ws})!`
            );
            assert.notStrictEqual(
              fs.realpathSync(u.file),
              outsideAbs,
              `usages[${idx}] must NEVER include external sibling ${outsideAbs}`
            );
            assert.strictEqual(
              Number.isInteger(u.startLine) && u.startLine >= 1,
              true,
              `usages[${idx}].startLine must be 1-based integer`
            );
            assert.strictEqual(
              Number.isInteger(u.endLine) && u.endLine >= u.startLine,
              true,
              `usages[${idx}].endLine (${u.endLine}) must be >= startLine (${u.startLine})`
            );
            assert.ok(
              typeof u.text === "string" && u.text.trim().length > 0,
              `usages[${idx}].text must be non-empty string`
            );
            assert.ok(
              !u.text.includes("externalLeakSentinel") &&
                !u.text.includes("EXTERNAL_USAGE_LEAK_SENTINEL"),
              `usages[${idx}].text leaked external file content: ${JSON.stringify(u.text)}`
            );
          }

          const wsUsageHit = r.callers.usages.find((u) => {
            const real = fs.realpathSync(u.file);
            return real === alphaAbs || real === betaAbs;
          });
          assert.ok(
            wsUsageHit,
            `expected at least one workspace usage window from src/alpha.ts or src/beta.ts; got ${JSON.stringify(r.callers.usages)}`
          );

          // Text mode must render === usages === without leaking external sibling.
          const textRes = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--usages"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(textRes.status, 0);
          assert.ok(
            textRes.stdout.includes("=== usages ==="),
            `--usages text mode must include "=== usages ===";\nstdout:\n${textRes.stdout}`
          );
          const usagesSection = extractTextSection(textRes.stdout, "=== usages ===");
          assert.ok(
            usagesSection &&
              (usagesSection.includes("processOrder") ||
                usagesSection.includes("alphaWorkspaceMarker") ||
                usagesSection.includes("betaWorkspaceMarker")),
            `=== usages === section must contain workspace usage snippets;\nsection:\n${usagesSection}`
          );
          assert.ok(
            !usagesSection.includes("outside.ts") &&
              !usagesSection.includes("ws-external") &&
              !usagesSection.includes("externalLeakSentinel") &&
              !usagesSection.includes("EXTERNAL_USAGE_LEAK_SENTINEL"),
            `=== usages === section LEAKED external sibling file content:\n${usagesSection}`
          );
        }
      );

      await t.test(
        "1d. --max-types 1 resolves at most 1 shape and records overflow types in budget.dropped with cause max-types",
        async () => {
          const res = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--max-types", "1", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            res.status,
            0,
            `--max-types 1 must exit 0; stdout=${res.stdout}\nstderr=${res.stderr}`
          );
          assertValidPackEnvelope(res, "ts --max-types 1");
          assert.strictEqual(res.json.ok, true);
          const r = res.json.result;

          assertShapesValid(r.shapes, {
            label: "ts --max-types 1",
            expectedLanguageId: "typescript",
          });
          assert.strictEqual(
            r.shapes.length,
            1,
            `--max-types 1 must resolve exactly 1 shape (out of 3 candidates), got ${r.shapes.length}: ${JSON.stringify(r.shapes.map((s) => s.typeName))}`
          );
          assertBudgetValid(r.budget, {
            label: "ts --max-types 1 budget",
            expectedLimitTokens: 12000,
          });
          const maxTypeDrops = r.budget.dropped.filter(
            (d) => d.section === "shape" && d.cause === "max-types"
          );
          assert.ok(
            maxTypeDrops.length >= 2,
            `with 3 mined candidate types and --max-types 1, expected >= 2 dropped entries with {section:"shape", cause:"max-types"}; got ${JSON.stringify(r.budget.dropped)}`
          );
          for (const d of maxTypeDrops) {
            assert.ok(
              typeof d.name === "string" && d.name.trim().length > 0,
              `max-types drop must include candidate type name: ${JSON.stringify(d)}`
            );
            assert.notStrictEqual(
              d.name,
              r.shapes[0].typeName,
              `resolved shape ${r.shapes[0].typeName} must not also be listed as max-types dropped`
            );
          }
        }
      );

      await t.test(
        "1e. --max-lines 4 truncates body cleanly with honest totalSymbolLines > 4 and exact 4 lines",
        async () => {
          const res = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--max-lines", "4", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            res.status,
            0,
            `--max-lines 4 must exit 0; stdout=${res.stdout}\nstderr=${res.stderr}`
          );
          assertValidPackEnvelope(res, "ts --max-lines 4");
          assert.strictEqual(res.json.ok, true);
          const r = res.json.result;

          assertBodyMatchesDisk(r.body, {
            label: "ts --max-lines 4 body",
            ws: sb.ws,
            fileRel: "src/processor.ts",
            languageId: "typescript",
            expectedSymbolIncludes: "processOrder",
            expectedDefLine: lineProcessOrder,
            expectTruncated: true,
            expectedLineCount: 4,
          });
          assert.ok(
            r.body.totalSymbolLines > 4,
            `expected body.totalSymbolLines > 4, got ${r.body.totalSymbolLines}`
          );
        }
      );

      await t.test(
        "1f. --max-callers 1 caps entries to 1, sets truncated: true, preserves honest blastCount >= 2, and records drop",
        async () => {
          const res = await runC80(
            [
              "pack",
              "src/processor.ts::processOrder",
              "--root",
              sb.ws,
              "--max-callers",
              "1",
              "--json",
            ],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            res.status,
            0,
            `--max-callers 1 must exit 0; stdout=${res.stdout}\nstderr=${res.stderr}`
          );
          assertValidPackEnvelope(res, "ts --max-callers 1");
          assert.strictEqual(res.json.ok, true);
          const r = res.json.result;

          assertPackCallersSummary(r.callers, {
            label: "ts --max-callers 1",
            ws: sb.ws,
            expectedProvenZero: false,
            expectedTruncated: true,
            expectUsages: false,
          });
          assert.strictEqual(
            r.callers.entries.length,
            1,
            `--max-callers 1 must cap callers.entries to 1, got ${r.callers.entries.length}`
          );
          assert.ok(
            r.callers.blastCount >= 2,
            `--max-callers 1 must preserve honest blastCount >= 2, got ${r.callers.blastCount}`
          );
          assertBudgetValid(r.budget, {
            label: "ts --max-callers 1 budget",
            expectedLimitTokens: 12000,
          });
          const callerDrop = r.budget.dropped.find(
            (d) =>
              d.section === "callers" &&
              (d.cause === "truncated" || d.cause === "budget")
          );
          assert.ok(
            callerDrop,
            `--max-callers 1 must record {section:"callers", cause:"truncated"|"budget"} in budget.dropped; got ${JSON.stringify(r.budget.dropped)}`
          );
        }
      );

      await t.test(
        "1g. tight --budget 150 always keeps body intact, never mid-item cuts, sets budget.truncated: true, and reports dropped (JSON + text)",
        async () => {
          assert.ok(defaultPack, "rig precondition: 1a defaultPack must have run");
          assert.ok(
            defaultPack.budget.usedTokens > 150,
            `rig precondition: full default pack (${defaultPack.budget.usedTokens} tokens) must exceed tight budget 150 so overflow genuinely occurs`
          );

          const jsonRes = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--budget", "150", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            jsonRes.status,
            0,
            `--budget 150 JSON must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
          );
          assertValidPackEnvelope(jsonRes, "ts --budget 150");
          assert.strictEqual(jsonRes.json.ok, true);
          const r = jsonRes.json.result;

          // Body is ALWAYS kept whole (priority #1).
          assertBodyMatchesDisk(r.body, {
            label: "ts --budget 150 body",
            ws: sb.ws,
            fileRel: "src/processor.ts",
            languageId: "typescript",
            expectedSymbolIncludes: "processOrder",
            expectedDefLine: lineProcessOrder,
            expectDocSubstring: "Process a customer order",
            expectTruncated: false,
          });
          assert.strictEqual(
            r.body.body,
            defaultPack.body.body,
            "--budget 150 must never truncate or alter target body"
          );

          assertBudgetValid(r.budget, {
            label: "ts --budget 150 budget",
            expectedLimitTokens: 150,
            expectedTruncated: true,
          });
          assert.ok(
            r.budget.usedTokens < defaultPack.budget.usedTokens,
            `tight budget usedTokens (${r.budget.usedTokens}) must be smaller than default (${defaultPack.budget.usedTokens})`
          );
          const budgetDrops = r.budget.dropped.filter((d) => d.cause === "budget");
          assert.ok(
            budgetDrops.length >= 1,
            `tight --budget 150 must record >= 1 item in budget.dropped with cause "budget"; got ${JSON.stringify(r.budget.dropped)}`
          );

          // Never mid-item cuts shapes, reach, or callers: every retained item
          // must match a full item from the untruncated default pack.
          assertShapesValid(r.shapes, {
            label: "ts --budget 150 shapes",
            expectedLanguageId: "typescript",
          });
          for (const keptShape of r.shapes) {
            const fullShape = defaultPack.shapes.find(
              (s) => s.typeName === keptShape.typeName
            );
            assert.ok(
              fullShape,
              `retained shape ${keptShape.typeName} must come from full candidate set`
            );
            for (const d of keptShape.defs) {
              const fullDef = fullShape.defs.find((fd) => fd.name === d.name);
              assert.ok(
                fullDef && d.def === fullDef.def,
                `retained shape def ${d.name} must NOT be mid-item cut;\ngot:\n${d.def}\nexpected:\n${fullDef?.def}`
              );
            }
          }
          assertReachEntriesValid(r.reach, sb.ws, "ts --budget 150 reach");
          for (const keptReach of r.reach) {
            const fullReach = defaultPack.reach.find(
              (fr) => fr.name === keptReach.name && fr.line === keptReach.line
            );
            assert.ok(
              fullReach && fullReach.signature === keptReach.signature,
              `retained reach entry ${keptReach.name} must NOT be mid-item cut`
            );
          }
          assertCallerEntriesValid(r.callers.entries, sb.ws, "ts --budget 150 callers");
          assert.strictEqual(
            r.callers.blastCount,
            defaultPack.callers.blastCount,
            "tight budget must preserve honest callers.blastCount"
          );
          assert.strictEqual(r.callers.provenZero, false);
          if (r.callers.entries.length < defaultPack.callers.entries.length) {
            assert.strictEqual(
              r.callers.truncated,
              true,
              "when tight budget drops caller entries, callers.truncated must be true"
            );
          }

          // Text mode footer must show `/150 tokens` and `(dropped: ...)`.
          const textRes = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--budget", "150"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(textRes.status, 0);
          assert.ok(textRes.stdout.includes("=== body ==="));
          assert.match(
            textRes.stdout,
            new RegExp(`budget:\\s*${r.budget.usedTokens}/150 tokens\\s*\\(dropped:`),
            `tight budget text footer must show "budget: ${r.budget.usedTokens}/150 tokens (dropped: ...)";\nstdout:\n${textRes.stdout}`
          );
        }
      );

      await t.test(
        "1h. unlimited --budget 0 sets limitTokens: null, drops nothing for budget, and renders unlimited footer (JSON + text)",
        async () => {
          const jsonRes = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--budget", "0", "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            jsonRes.status,
            0,
            `--budget 0 JSON must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
          );
          assertValidPackEnvelope(jsonRes, "ts --budget 0");
          assert.strictEqual(jsonRes.json.ok, true);
          const r = jsonRes.json.result;

          assertBudgetValid(r.budget, {
            label: "ts --budget 0 budget",
            expectedLimitTokens: null,
            expectedTruncated: false,
          });
          assert.strictEqual(
            r.budget.dropped.filter((d) => d.cause === "budget").length,
            0,
            `--budget 0 must NEVER drop items with cause "budget"; got ${JSON.stringify(r.budget.dropped)}`
          );

          const textRes = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--budget", "0"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(textRes.status, 0);
          assert.match(
            textRes.stdout,
            new RegExp(`budget:\\s*${r.budget.usedTokens} tokens \\(unlimited\\)`),
            `--budget 0 text footer must render "budget: ${r.budget.usedTokens} tokens (unlimited)";\nstdout:\n${textRes.stdout}`
          );
        }
      );

      await t.test(
        "1i. --no-shapes, --no-reach, --no-callers each omit their JSON field and text section cleanly",
        async () => {
          const omissionRows = [
            {
              label: "--no-shapes",
              flags: ["--no-shapes"],
              expectShapes: false,
              expectReach: true,
              expectCallers: true,
              absentHeaders: ["=== shapes ==="],
              presentHeaders: ["=== body ===", "=== reach ===", "=== callers ==="],
            },
            {
              label: "--no-reach",
              flags: ["--no-reach"],
              expectShapes: true,
              expectReach: false,
              expectCallers: true,
              absentHeaders: ["=== reach ==="],
              presentHeaders: ["=== body ===", "=== shapes ===", "=== callers ==="],
            },
            {
              label: "--no-callers",
              flags: ["--no-callers"],
              expectShapes: true,
              expectReach: true,
              expectCallers: false,
              absentHeaders: ["=== callers ==="],
              presentHeaders: ["=== body ===", "=== shapes ===", "=== reach ==="],
            },
            {
              label: "--no-shapes --no-reach --no-callers",
              flags: ["--no-shapes", "--no-reach", "--no-callers"],
              expectShapes: false,
              expectReach: false,
              expectCallers: false,
              absentHeaders: ["=== shapes ===", "=== reach ===", "=== callers ==="],
              presentHeaders: ["=== body ==="],
            },
          ];

          for (const row of omissionRows) {
            const jsonRes = await runC80(
              ["pack", "src/processor.ts::processOrder", "--root", sb.ws, ...row.flags, "--json"],
              { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
            );
            assert.strictEqual(
              jsonRes.status,
              0,
              `[${row.label}] JSON must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
            );
            assertValidPackEnvelope(jsonRes, `ts ${row.label}`);
            assert.strictEqual(jsonRes.json.ok, true);
            const r = jsonRes.json.result;
            assertPackBaseResult(r, {
              label: `ts ${row.label}`,
              ws: sb.ws,
              fileRel: "src/processor.ts",
              languageId: "typescript",
              expectedSymbolIncludes: "processOrder",
              expectShapes: row.expectShapes,
              expectReach: row.expectReach,
              expectCallers: row.expectCallers,
            });
            if (row.expectCallers) {
              assertPackCallersSummary(r.callers, {
                label: `ts ${row.label} callers`,
                ws: sb.ws,
                expectedProvenZero: false,
                expectedTruncated: false,
                expectUsages: false,
              });
            }

            const textRes = await runC80(
              ["pack", "src/processor.ts::processOrder", "--root", sb.ws, ...row.flags],
              { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
            );
            assert.strictEqual(textRes.status, 0, `[${row.label}] text must exit 0`);
            for (const hdr of row.presentHeaders) {
              assert.ok(
                textRes.stdout.includes(hdr),
                `[${row.label}] text must include ${JSON.stringify(hdr)};\nstdout:\n${textRes.stdout}`
              );
            }
            for (const hdr of row.absentHeaders) {
              assert.ok(
                !textRes.stdout.includes(hdr),
                `[${row.label}] text must OMIT ${JSON.stringify(hdr)};\nstdout:\n${textRes.stdout}`
              );
            }
          }
        }
      );

      await t.test("1j. <file>:<line> targeting resolves identically to <file>::<symbol>", async () => {
        const res = await runC80(
          ["pack", `src/processor.ts:${lineProcessOrder}`, "--root", sb.ws, "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
        );
        assert.strictEqual(
          res.status,
          0,
          `:line pack must exit 0; stdout=${res.stdout}\nstderr=${res.stderr}`
        );
        assertValidPackEnvelope(res, "ts :line pack");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;

        assertPackBaseResult(r, {
          label: "ts :line pack",
          ws: sb.ws,
          fileRel: "src/processor.ts",
          languageId: "typescript",
          expectedSymbolIncludes: "processOrder",
          expectShapes: true,
          expectReach: true,
          expectCallers: true,
        });
        assertBodyMatchesDisk(r.body, {
          label: "ts :line pack body",
          ws: sb.ws,
          fileRel: "src/processor.ts",
          languageId: "typescript",
          expectedSymbolIncludes: "processOrder",
          expectedDefLine: lineProcessOrder,
          expectTruncated: false,
        });
        assert.ok(findShapeByTypeName(r.shapes, "OrderInput"));
        assert.ok(findShapeByTypeName(r.shapes, "OrderReceipt"));
        assert.ok(r.callers.blastCount >= 2);
      });

      await t.test(
        "1k. disk-sync freshness: editing target file on disk immediately reflects shifted lines, new body, and newly referenced FreshTag without restarting c80d",
        async () => {
          const pidBefore = getDaemonPidSync(sb.ws, sb.runtimeDir);
          assert.ok(
            Number.isInteger(pidBefore) && pidBefore > 0,
            `rig precondition: warm c80d daemon must be running before disk edit; got pid=${pidBefore}`
          );

          await sleep(25);
          const editedProcessorTs = [
            "// Disk-sync shift line 1",
            "// Disk-sync shift line 2",
            "// Disk-sync shift line 3",
            'import { computeTax, formatAuditLabel } from "./helpers";',
            'import type { FreshTag, OrderInput, OrderReceipt, ProcessingTag } from "./types";',
            "",
            "/** Process a customer order and build its audited receipt. */",
            "export function processOrder(input: OrderInput): OrderReceipt {",
            "  const sub = input.qty * input.unitCents;",
            "  const tax = computeTax(sub);",
            "  const tag: ProcessingTag = {",
            '    channel: "web",',
            "    label: formatAuditLabel(input.orderId),",
            "  };",
            '  const fresh: FreshTag = { freshMarker: "DISK_SYNC_FRESH_V2", freshEpoch: 2 };',
            "  void fresh;",
            "  return {",
            "    orderId: input.orderId,",
            "    totalCents: sub + tax,",
            "    tagSummary: tag.label,",
            "    meta: input.meta,",
            "  };",
            "}",
            "",
            "/** Helper intentionally unreferenced across the workspace. */",
            "function unusedInternalHelper(seed: number): number {",
            "  return seed * 2 - 5;",
            "}",
            "",
          ].join("\n");

          const newLineProcessOrder = lineOf(editedProcessorTs, /^export function processOrder\b/);
          const newLineProcessDoc = lineOf(editedProcessorTs, /Process a customer order/);
          assert.strictEqual(newLineProcessOrder, lineProcessOrder + 3);
          assert.strictEqual(newLineProcessDoc, lineProcessDoc + 3);

          writeFiles(sb.ws, { "src/processor.ts": editedProcessorTs });

          const res = await runC80(
            ["pack", "src/processor.ts::processOrder", "--root", sb.ws, "--json"],
            { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 }
          );
          assert.strictEqual(
            res.status,
            0,
            `post-edit pack must exit 0; stdout=${res.stdout}\nstderr=${res.stderr}`
          );
          assertValidPackEnvelope(res, "ts disk-sync pack");
          assert.strictEqual(res.json.ok, true);

          const pidAfter = getDaemonPidSync(sb.ws, sb.runtimeDir);
          assert.strictEqual(
            pidAfter,
            pidBefore,
            `disk-sync test must reuse the SAME warm c80d daemon (before=${pidBefore}, after=${pidAfter})`
          );

          const r = res.json.result;
          assertBodyMatchesDisk(r.body, {
            label: "ts disk-sync body",
            ws: sb.ws,
            fileRel: "src/processor.ts",
            languageId: "typescript",
            expectedSymbolIncludes: "processOrder",
            expectedDefLine: newLineProcessOrder,
            expectDocSubstring: "Process a customer order",
            expectTruncated: false,
          });
          assert.strictEqual(
            r.body.startLine,
            newLineProcessDoc,
            `updated body.startLine must shift to ${newLineProcessDoc}, got ${r.body.startLine}`
          );
          assert.ok(
            r.body.body.includes("DISK_SYNC_FRESH_V2"),
            `updated body must contain edited disk code DISK_SYNC_FRESH_V2;\nbody:\n${r.body.body}`
          );

          const freshShape = findShapeByTypeName(r.shapes, "FreshTag");
          assert.ok(
            freshShape,
            `newly referenced FreshTag must appear in shapes immediately after disk edit; got ${JSON.stringify(r.shapes.map((s) => s.typeName))}`
          );
          assert.ok(
            freshShape.block.includes("freshMarker") && freshShape.block.includes("freshEpoch"),
            `FreshTag shape must include fields freshMarker and freshEpoch; got:\n${freshShape.block}`
          );
        }
      );
    },
    { parentWithSibling: true }
  );
});

// ===========================================================================
// Suite 2: Rust live `c80 pack` suite (skips ONLY if cargo/rust-analyzer absent)
// ===========================================================================

test("Phase 2 [Rust]: c80 pack src/lib.rs::Store::process returns doc body, #[derive] shapes, reach, callers, and budget", async (t) => {
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not found on PATH");
    return;
  }

  await withIsolatedWorkspace("rs", async (sb) => {
    const libRs = [
      "#![allow(dead_code)]",
      "",
      "pub mod callers;",
      "pub mod helpers;",
      "",
      "#[derive(Debug, Clone, PartialEq)]",
      "pub struct BatchItem {",
      "    pub key: String,",
      "    pub weight: u32,",
      "}",
      "",
      "#[derive(Debug, Clone)]",
      "pub struct ProcessReport {",
      "    pub count: usize,",
      "    pub total_weight: u64,",
      "}",
      "",
      "pub struct Store {",
      "    pub label: String,",
      "}",
      "",
      "impl Store {",
      "    /// Process a batch item through the store and return a report.",
      "    pub fn process(&self, item: &BatchItem) -> ProcessReport {",
      "        let weighted = helpers::scale_weight(item.weight);",
      "        ProcessReport {",
      "            count: self.label.len() + item.key.len(),",
      "            total_weight: weighted,",
      "        }",
      "    }",
      "}",
      "",
    ].join("\n");

    const helpersRs = [
      "pub fn scale_weight(weight: u32) -> u64 {",
      "    (weight as u64) * 10",
      "}",
      "",
    ].join("\n");

    const callersRs = [
      "use crate::{BatchItem, ProcessReport, Store};",
      "",
      "pub fn dispatch_batch(store: &Store, item: &BatchItem) -> ProcessReport {",
      "    let _tag = item.key.len();",
      "    store.process(item)",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Cargo.toml": [
        "[package]",
        'name = "c80_v83_p2_rust"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
      ].join("\n"),
      "src/lib.rs": libRs,
      "src/helpers.rs": helpersRs,
      "src/callers.rs": callersRs,
    });

    const lineProcessDoc = lineOf(libRs, /\/\/\/ Process a batch item/);
    const lineProcess = lineOf(libRs, /^\s*pub fn process\(/);
    const lineScaleWeight = lineOf(helpersRs, /^pub fn scale_weight\(/);
    const lineDispatchDef = lineOf(callersRs, /^pub fn dispatch_batch\(/);
    const lineDispatchCall = lineOf(callersRs, /store\.process\(item\)/);
    const rsEnv = { CARGO_NET_OFFLINE: "true" };

    const jsonRes = await runC80(
      ["pack", "src/lib.rs::Store::process", "--wait-ready", "60000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: rsEnv, timeoutMs: 90000 }
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);

    assert.strictEqual(
      jsonRes.status,
      0,
      `rust pack JSON must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
    );
    assertValidPackEnvelope(jsonRes, "rust Store::process");
    assert.strictEqual(jsonRes.json.ok, true);
    const r = jsonRes.json.result;

    assertPackBaseResult(r, {
      label: "rust Store::process",
      ws: sb.ws,
      fileRel: "src/lib.rs",
      languageId: "rust",
      expectedSymbolIncludes: "process",
      expectShapes: true,
      expectReach: true,
      expectCallers: true,
    });

    assertBodyMatchesDisk(r.body, {
      label: "rust Store::process body",
      ws: sb.ws,
      fileRel: "src/lib.rs",
      languageId: "rust",
      expectedSymbolIncludes: "process",
      expectedDefLine: lineProcess,
      expectDocSubstring: "/// Process a batch item through the store and return a report.",
      expectTruncated: false,
    });
    assert.strictEqual(
      r.body.startLine,
      lineProcessDoc,
      `rust body.startLine must include /// doc at line ${lineProcessDoc}, got ${r.body.startLine}`
    );

    const itemShape = findShapeByTypeName(r.shapes, "BatchItem");
    const reportShape = findShapeByTypeName(r.shapes, "ProcessReport");
    assert.ok(
      itemShape,
      `rust shapes must resolve BatchItem; got ${JSON.stringify(r.shapes.map((s) => s.typeName))}`
    );
    assert.ok(
      reportShape,
      `rust shapes must resolve ProcessReport; got ${JSON.stringify(r.shapes.map((s) => s.typeName))}`
    );
    assert.ok(
      itemShape.block.includes("#[derive(") &&
        itemShape.defs.some((d) => d.def.includes("#[derive(")),
      `rust BatchItem shape must preserve #[derive(...)]; got:\n${itemShape.block}`
    );
    assert.ok(
      reportShape.block.includes("#[derive(") &&
        reportShape.defs.some((d) => d.def.includes("#[derive(")),
      `rust ProcessReport shape must preserve #[derive(...)]; got:\n${reportShape.block}`
    );

    assertExpectedReachPresent(
      r.reach,
      sb.ws,
      { name: "scale_weight", fileRel: "src/helpers.rs", line: lineScaleWeight },
      "rust Store::process reach"
    );

    assertPackCallersSummary(r.callers, {
      label: "rust Store::process callers",
      ws: sb.ws,
      expectedProvenZero: false,
      expectedTruncated: false,
      expectUsages: false,
    });
    assert.ok(r.callers.blastCount >= 1, `rust expected blastCount >= 1, got ${r.callers.blastCount}`);
    assertExpectedCallerPresent(
      r.callers.entries,
      sb.ws,
      {
        fileRel: "src/callers.rs",
        defLine: lineDispatchDef,
        callLine: lineDispatchCall,
        name: "dispatch_batch",
      },
      "rust Store::process caller"
    );

    assertBudgetValid(r.budget, {
      label: "rust Store::process budget",
      expectedLimitTokens: 12000,
      expectedTruncated: false,
    });

    const textRes = await runC80(["pack", "src/lib.rs::Store::process"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: rsEnv,
      timeoutMs: 30000,
    });
    assert.strictEqual(textRes.status, 0);
    for (const hdr of ["=== body ===", "=== shapes ===", "=== reach ===", "=== callers ==="]) {
      assert.ok(textRes.stdout.includes(hdr), `rust pack text missing ${hdr}`);
    }
    assert.ok(textRes.stdout.includes("#[derive("), "rust pack text missing #[derive(");
    assert.match(textRes.stdout, new RegExp(`budget:\\s*${r.budget.usedTokens}/12000 tokens`));
  });
});

// ===========================================================================
// Suite 3: Go live `c80 pack` suite (skips ONLY if go or gopls absent)
// ===========================================================================

test("Phase 2 [Go]: c80 pack resolves cross-package qualified options.Options and same-package Table shapes alongside body, reach, and callers", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not found on PATH");
    return;
  }

  await withIsolatedWorkspace("go", async (sb) => {
    const goMod = ["module example.com/c80v83pack", "", "go 1.21", ""].join("\n");

    const optionsGo = [
      "package options",
      "",
      "// Options configures table creation.",
      "type Options struct {",
      "\tBlockSize   int",
      "\tCompression string",
      "\tReadOnly    bool",
      "}",
      "",
    ].join("\n");

    // Second package also defining `Options` ensures unqualified `Options` is
    // genuinely ambiguous across packages, proving qualified `options.Options`
    // cross-package resolution is doing real work.
    const otherGo = [
      "package other",
      "",
      "type Options struct {",
      "\tUnrelatedFlag bool",
      "}",
      "",
    ].join("\n");

    const tableGo = [
      "package table",
      "",
      'import "example.com/c80v83pack/options"',
      "",
      "// Table represents an opened storage table.",
      "type Table struct {",
      "\tName      string",
      "\tBlockSize int",
      "}",
      "",
      "func normalizeBlockSize(raw int) int {",
      "\tif raw <= 0 {",
      "\t\treturn 4096",
      "\t}",
      "\treturn raw",
      "}",
      "",
      "// Open creates a new Table from qualified options.Options.",
      "func Open(opts options.Options) *Table {",
      "\tsz := normalizeBlockSize(opts.BlockSize)",
      "\treturn &Table{",
      "\t\tName:      opts.Compression,",
      "\t\tBlockSize: sz,",
      "\t}",
      "}",
      "",
    ].join("\n");

    const runnerGo = [
      "package runner",
      "",
      "import (",
      '\t"example.com/c80v83pack/options"',
      '\t"example.com/c80v83pack/table"',
      ")",
      "",
      "func Run(opts options.Options) *table.Table {",
      "\tadjusted := opts",
      "\treturn table.Open(adjusted)",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "go.mod": goMod,
      "options/options.go": optionsGo,
      "other/other.go": otherGo,
      "table/table.go": tableGo,
      "runner/runner.go": runnerGo,
    });

    const lineOpenDoc = lineOf(tableGo, /\/\/ Open creates a new Table/);
    const lineOpen = lineOf(tableGo, /^func Open\(/);
    const lineNormalize = lineOf(tableGo, /^func normalizeBlockSize\(/);
    const lineRunDef = lineOf(runnerGo, /^func Run\(/);
    const lineRunCall = lineOf(runnerGo, /return table\.Open\(adjusted\)/);
    const optionsAbs = fs.realpathSync(path.join(sb.ws, "options/options.go"));
    const tableAbs = fs.realpathSync(path.join(sb.ws, "table/table.go"));
    const goEnv = { GOPROXY: "off", GOWORK: "off" };

    const jsonRes = await runC80(
      ["pack", "table/table.go::Open", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 75000 }
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);

    assert.strictEqual(
      jsonRes.status,
      0,
      `go pack JSON must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
    );
    assertValidPackEnvelope(jsonRes, "go table/table.go::Open");
    assert.strictEqual(jsonRes.json.ok, true);
    const r = jsonRes.json.result;

    assertPackBaseResult(r, {
      label: "go Open",
      ws: sb.ws,
      fileRel: "table/table.go",
      languageId: "go",
      expectedSymbolIncludes: "Open",
      expectShapes: true,
      expectReach: true,
      expectCallers: true,
    });

    assertBodyMatchesDisk(r.body, {
      label: "go Open body",
      ws: sb.ws,
      fileRel: "table/table.go",
      languageId: "go",
      expectedSymbolIncludes: "Open",
      expectedDefLine: lineOpen,
      expectDocSubstring: "// Open creates a new Table from qualified options.Options.",
      expectTruncated: false,
    });
    assert.strictEqual(r.body.startLine, lineOpenDoc);

    // Cross-package qualified options.Options MUST resolve cleanly to options/options.go!
    const optsShape = r.shapes.find(
      (s) =>
        s.definedIn &&
        fs.realpathSync(s.definedIn) === optionsAbs &&
        (s.typeName === "options.Options" || s.typeName === "Options")
    );
    assert.ok(
      optsShape,
      `go pack must resolve cross-package qualified options.Options from options/options.go; got shapes=${JSON.stringify(r.shapes.map((s) => ({ typeName: s.typeName, definedIn: s.definedIn })))}`
    );
    assert.ok(
      optsShape.block.includes("BlockSize") && optsShape.block.includes("Compression"),
      `options.Options shape must carry BlockSize and Compression fields; got:\n${optsShape.block}`
    );
    assert.ok(
      !optsShape.block.includes("UnrelatedFlag"),
      `options.Options must NOT resolve other.Options (UnrelatedFlag); got:\n${optsShape.block}`
    );

    // Same-package Table shape MUST also resolve cleanly to table/table.go!
    const tableShape = r.shapes.find(
      (s) =>
        s.definedIn &&
        fs.realpathSync(s.definedIn) === tableAbs &&
        (s.typeName === "Table" || s.typeName === "table.Table")
    );
    assert.ok(
      tableShape,
      `go pack must resolve same-package Table from table/table.go; got shapes=${JSON.stringify(r.shapes.map((s) => ({ typeName: s.typeName, definedIn: s.definedIn })))}`
    );
    assert.ok(
      tableShape.block.includes("Name") && tableShape.block.includes("BlockSize"),
      `Table shape must carry Name and BlockSize fields; got:\n${tableShape.block}`
    );

    // Direct local callee normalizeBlockSize.
    assertExpectedReachPresent(
      r.reach,
      sb.ws,
      { name: "normalizeBlockSize", fileRel: "table/table.go", line: lineNormalize },
      "go Open reach"
    );

    // Caller runner.Run.
    assertPackCallersSummary(r.callers, {
      label: "go Open callers",
      ws: sb.ws,
      expectedProvenZero: false,
      expectedTruncated: false,
      expectUsages: false,
    });
    assert.ok(r.callers.blastCount >= 1);
    assertExpectedCallerPresent(
      r.callers.entries,
      sb.ws,
      {
        fileRel: "runner/runner.go",
        defLine: lineRunDef,
        callLine: lineRunCall,
        name: "Run",
      },
      "go Open caller Run"
    );

    assertBudgetValid(r.budget, {
      label: "go Open budget",
      expectedLimitTokens: 12000,
      expectedTruncated: false,
    });

    const textRes = await runC80(["pack", "table/table.go::Open"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: goEnv,
      timeoutMs: 30000,
    });
    assert.strictEqual(textRes.status, 0);
    for (const hdr of ["=== body ===", "=== shapes ===", "=== reach ===", "=== callers ==="]) {
      assert.ok(textRes.stdout.includes(hdr), `go pack text missing ${hdr}`);
    }
    assert.match(textRes.stdout, new RegExp(`budget:\\s*${r.budget.usedTokens}/12000 tokens`));
  });
});

// ===========================================================================
// Suite 4: Python live `c80 pack` suite (unconditional via bundled pyright)
// ===========================================================================

test("Phase 2 [Python]: c80 pack app.py::Order.total returns body, LineItem shape, reach, callers, and budget", async () => {
  assert.ok(
    fs.existsSync(PYRIGHT_PKG_DIR) || hasBinary("pyright-langserver"),
    "bundled pyright package or pyright-langserver must be present for unconditional Python suite"
  );

  await withIsolatedWorkspace("py", async (sb) => {
    const appPy = [
      "from dataclasses import dataclass",
      "",
      "",
      "@dataclass",
      "class LineItem:",
      "    sku: str",
      "    qty: int",
      "    unit_cents: int",
      "",
      "",
      "def apply_tax(subtotal: int, tax_bps: int) -> int:",
      "    return subtotal + (subtotal * tax_bps) // 10000",
      "",
      "",
      "class Order:",
      "    def __init__(self, items: list[LineItem]) -> None:",
      "        self.items = items",
      "",
      "    def total(self, extra: LineItem, tax_bps: int) -> int:",
      '        """Compute total cents including extra line item and tax."""',
      "        subtotal = sum(it.qty * it.unit_cents for it in self.items)",
      "        subtotal += extra.qty * extra.unit_cents",
      "        return apply_tax(subtotal, tax_bps)",
      "",
    ].join("\n");

    const checkoutPy = [
      "from app import LineItem, Order",
      "",
      "",
      "def checkout(order: Order, bonus: LineItem) -> int:",
      "    rate_bps = 825",
      "    return order.total(bonus, rate_bps)",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "pyrightconfig.json": JSON.stringify({ include: ["."] }, null, 2),
      "app.py": appPy,
      "checkout.py": checkoutPy,
    });

    const lineTotal = lineOf(appPy, /^\s*def total\(self, extra: LineItem/);
    const lineApplyTax = lineOf(appPy, /^def apply_tax\(/);
    const lineCheckoutDef = lineOf(checkoutPy, /^def checkout\(/);
    const lineCheckoutCall = lineOf(checkoutPy, /return order\.total\(bonus, rate_bps\)/);

    const jsonRes = await runC80(
      ["pack", "app.py::Order.total", "--wait-ready", "45000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 75000 }
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);

    assert.strictEqual(
      jsonRes.status,
      0,
      `python pack JSON must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
    );
    assertValidPackEnvelope(jsonRes, "python Order.total");
    assert.strictEqual(jsonRes.json.ok, true);
    const r = jsonRes.json.result;

    assertPackBaseResult(r, {
      label: "python Order.total",
      ws: sb.ws,
      fileRel: "app.py",
      languageId: "python",
      expectedSymbolIncludes: "total",
      expectShapes: true,
      expectReach: true,
      expectCallers: true,
    });

    assertBodyMatchesDisk(r.body, {
      label: "python Order.total body",
      ws: sb.ws,
      fileRel: "app.py",
      languageId: "python",
      expectedSymbolIncludes: "total",
      expectedDefLine: lineTotal,
      expectDocSubstring: "Compute total cents including extra line item and tax.",
      expectTruncated: false,
    });

    const lineItemShape = findShapeByTypeName(r.shapes, "LineItem");
    assert.ok(
      lineItemShape,
      `python shapes must resolve LineItem; got ${JSON.stringify(r.shapes.map((s) => s.typeName))}`
    );
    assert.ok(
      lineItemShape.block.includes("sku") &&
        lineItemShape.block.includes("qty") &&
        lineItemShape.block.includes("unit_cents"),
      `LineItem shape must include dataclass fields sku/qty/unit_cents; got:\n${lineItemShape.block}`
    );

    assertExpectedReachPresent(
      r.reach,
      sb.ws,
      { name: "apply_tax", fileRel: "app.py", line: lineApplyTax },
      "python Order.total reach"
    );

    assertPackCallersSummary(r.callers, {
      label: "python Order.total callers",
      ws: sb.ws,
      expectedProvenZero: false,
      expectedTruncated: false,
      expectUsages: false,
    });
    assert.ok(r.callers.blastCount >= 1);
    assertExpectedCallerPresent(
      r.callers.entries,
      sb.ws,
      {
        fileRel: "checkout.py",
        defLine: lineCheckoutDef,
        callLine: lineCheckoutCall,
        name: "checkout",
      },
      "python Order.total caller checkout"
    );

    assertBudgetValid(r.budget, {
      label: "python Order.total budget",
      expectedLimitTokens: 12000,
      expectedTruncated: false,
    });

    const textRes = await runC80(["pack", "app.py::Order.total"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      timeoutMs: 30000,
    });
    assert.strictEqual(textRes.status, 0);
    for (const hdr of ["=== body ===", "=== shapes ===", "=== reach ===", "=== callers ==="]) {
      assert.ok(textRes.stdout.includes(hdr), `python pack text missing ${hdr}`);
    }
    assert.match(textRes.stdout, new RegExp(`budget:\\s*${r.budget.usedTokens}/12000 tokens`));
  });
});

// ===========================================================================
// Suite 5: Wire-Level Zero-Work & Epistemic `provenZero` Honesty
//          (unconditional via deterministic fake stdio `gopls` on PATH)
// ===========================================================================

test("Phase 2 [Wire Proof & Epistemic Honesty]: --no-* flags skip LSP work with 0 requests, and capability absence / incomingCalls error yield provenZero: false", async (t) => {
  const serviceGo = [
    "package service",
    "",
    "// Config controls execution limits.",
    "type Config struct {",
    "\tTimeoutMs int",
    "\tRetries   int",
    "}",
    "",
    "// Helper computes a bounded delay.",
    "func Helper(ms int) int {",
    "\treturn ms * 2",
    "}",
    "",
    "// RunWork executes a single work cycle using Config.",
    "func RunWork(cfg Config) int {",
    "\tdelay := Helper(cfg.TimeoutMs)",
    "\treturn delay + cfg.Retries",
    "}",
    "",
  ].join("\n");

  const lineHelper = lineOf(serviceGo, /^func Helper\(/);
  const lineRunWork = lineOf(serviceGo, /^func RunWork\(/);

  async function withFakeGopls(tag, mode, fn) {
    return withIsolatedWorkspace(tag, async (sb) => {
      const fake = createFakeGoplsDir(sb, tag);
      writeFiles(sb.ws, {
        "go.mod": "module example.com/fakego\n\ngo 1.21\n",
        "pkg/service.go": serviceGo,
      });
      const envExtra = {
        PATH: `${fake.dir}${path.delimiter}${PATH_WITH_BIN}`,
        FAKE_GOPLS_MODE: mode,
        FAKE_GOPLS_PID_LOG: fake.pidLog,
        FAKE_GOPLS_METHOD_LOG: fake.methodLog,
        FAKE_GOPLS_RPC_LOG: fake.rpcLog,
        GOPROXY: "off",
        GOWORK: "off",
      };
      return fn(sb, fake, envExtra);
    });
  }

  // Mode A: zero-work proofs (table-driven across --no-shapes, --no-reach, --no-callers)
  const zeroWorkRows = [
    {
      tag: "zw1",
      label: "5a-1. --no-shapes sends 0 workspace/symbol requests to LSP",
      flags: ["--no-shapes"],
      forbiddenMethods: ["workspace/symbol"],
      expectShapes: false,
      expectReach: true,
      expectCallers: true,
    },
    {
      tag: "zw2",
      label: "5a-2. --no-reach sends 0 textDocument/definition requests to LSP",
      flags: ["--no-reach"],
      forbiddenMethods: ["textDocument/definition"],
      expectShapes: true,
      expectReach: false,
      expectCallers: true,
    },
    {
      tag: "zw3",
      label: "5a-3. --no-callers sends 0 prepareCallHierarchy and 0 incomingCalls requests to LSP",
      flags: ["--no-callers"],
      forbiddenMethods: ["textDocument/prepareCallHierarchy", "callHierarchy/incomingCalls"],
      expectShapes: true,
      expectReach: true,
      expectCallers: false,
    },
  ];

  for (const row of zeroWorkRows) {
    await t.test(row.label, async () => {
      await withFakeGopls(row.tag, "healthy", async (sb, fake, envExtra) => {
        const res = await runC80(
          ["pack", "pkg/service.go::RunWork", ...row.flags, "--wait-ready", "20000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 45000 }
        );
        recordDaemonPidSync(sb.ws, sb.runtimeDir);

        assert.strictEqual(
          res.status,
          0,
          `${row.label} must exit 0; stdout=${res.stdout}\nstderr=${res.stderr}`
        );
        assertValidPackEnvelope(res, row.label);
        assert.strictEqual(res.json.ok, true);

        const r = res.json.result;
        assertPackBaseResult(r, {
          label: row.label,
          ws: sb.ws,
          fileRel: "pkg/service.go",
          languageId: "go",
          expectedSymbolIncludes: "RunWork",
          expectShapes: row.expectShapes,
          expectReach: row.expectReach,
          expectCallers: row.expectCallers,
        });
        assertBodyMatchesDisk(r.body, {
          label: `${row.label} body`,
          ws: sb.ws,
          fileRel: "pkg/service.go",
          languageId: "go",
          expectedSymbolIncludes: "RunWork",
          expectedDefLine: lineRunWork,
          expectTruncated: false,
        });

        const methods = readMethodLog(fake.methodLog);
        const rpcs = readRpcLog(fake.rpcLog);
        assert.ok(
          methods.includes("initialize") && methods.includes("textDocument/documentSymbol"),
          `rig sanity (${row.label}): fake gopls must have received initialize and documentSymbol; got ${JSON.stringify(methods)}`
        );

        for (const forbidden of row.forbiddenMethods) {
          const count = methods.filter((m) => m === forbidden).length;
          assert.strictEqual(
            count,
            0,
            `${row.label}: expected ZERO ${forbidden} requests, observed ${count}; methods=${JSON.stringify(methods)} rpcs=${JSON.stringify(rpcs)}`
          );
        }
      });
    });
  }

  await t.test(
    "5a-4. positive control (healthy default pack) populates body, shapes, reach, provenZero callers, and exercises all LSP methods",
    async () => {
      await withFakeGopls("zw4", "healthy", async (sb, fake, envExtra) => {
        const res = await runC80(
          ["pack", "pkg/service.go::RunWork", "--wait-ready", "20000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 45000 }
        );
        recordDaemonPidSync(sb.ws, sb.runtimeDir);

        assert.strictEqual(
          res.status,
          0,
          `healthy positive control must exit 0; stdout=${res.stdout}\nstderr=${res.stderr}`
        );
        assertValidPackEnvelope(res, "fake healthy positive control");
        assert.strictEqual(res.json.ok, true);
        const r = res.json.result;

        assertPackBaseResult(r, {
          label: "fake healthy positive control",
          ws: sb.ws,
          fileRel: "pkg/service.go",
          languageId: "go",
          expectedSymbolIncludes: "RunWork",
          expectShapes: true,
          expectReach: true,
          expectCallers: true,
        });
        assertBodyMatchesDisk(r.body, {
          label: "fake healthy body",
          ws: sb.ws,
          fileRel: "pkg/service.go",
          languageId: "go",
          expectedSymbolIncludes: "RunWork",
          expectedDefLine: lineRunWork,
          expectTruncated: false,
        });

        const cfgShape = findShapeByTypeName(r.shapes, "Config");
        assert.ok(
          cfgShape && cfgShape.block.includes("TimeoutMs"),
          `positive control must resolve Config shape; got ${JSON.stringify(r.shapes)}`
        );
        assertExpectedReachPresent(
          r.reach,
          sb.ws,
          { name: "Helper", fileRel: "pkg/service.go", line: lineHelper },
          "fake healthy reach"
        );
        assertPackCallersSummary(r.callers, {
          label: "fake healthy callers",
          ws: sb.ws,
          expectedProvenZero: true,
          expectedTruncated: false,
          expectUsages: false,
        });

        const methods = readMethodLog(fake.methodLog);
        for (const required of [
          "workspace/symbol",
          "textDocument/definition",
          "textDocument/prepareCallHierarchy",
          "callHierarchy/incomingCalls",
        ]) {
          assert.ok(
            methods.includes(required),
            `positive control rig sanity: expected fake gopls to receive ${required}; got ${JSON.stringify(methods)}`
          );
        }
      });
    }
  );

  // Mode B & Mode C: epistemic provenZero honesty (table-driven)
  const unverifiedRows = [
    {
      tag: "ub1",
      mode: "no-call-hierarchy",
      label: "5b. Mode B (no callHierarchyProvider capability) exits 0 with callers.provenZero: false and non-empty unverifiedReason",
      requiredMethod: "initialize",
    },
    {
      tag: "ub2",
      mode: "incoming-error",
      label: "5c. Mode C (callHierarchy/incomingCalls -32603 error) exits 0 with callers.provenZero: false and non-empty unverifiedReason",
      requiredMethod: "callHierarchy/incomingCalls",
    },
  ];

  for (const row of unverifiedRows) {
    await t.test(row.label, async () => {
      await withFakeGopls(row.tag, row.mode, async (sb, fake, envExtra) => {
        const jsonRes = await runC80(
          ["pack", "pkg/service.go::RunWork", "--wait-ready", "20000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra, timeoutMs: 45000 }
        );
        recordDaemonPidSync(sb.ws, sb.runtimeDir);

        assert.strictEqual(
          jsonRes.status,
          0,
          `${row.mode}: unverified pack must exit 0; stdout=${jsonRes.stdout}\nstderr=${jsonRes.stderr}`
        );
        assertValidPackEnvelope(jsonRes, `fake ${row.mode}`);
        assert.strictEqual(jsonRes.json.ok, true);
        const r = jsonRes.json.result;

        assertBodyMatchesDisk(r.body, {
          label: `fake ${row.mode} body`,
          ws: sb.ws,
          fileRel: "pkg/service.go",
          languageId: "go",
          expectedSymbolIncludes: "RunWork",
          expectedDefLine: lineRunWork,
          expectTruncated: false,
        });
        assertPackCallersSummary(r.callers, {
          label: `fake ${row.mode} callers`,
          ws: sb.ws,
          expectedProvenZero: false,
          expectedTruncated: false,
          expectUsages: false,
        });
        assert.strictEqual(r.callers.entries.length, 0);
        assert.strictEqual(r.callers.blastCount, 0);
        assert.strictEqual(
          r.callers.provenZero,
          false,
          `${row.mode}: provenZero MUST NEVER be true on capability absence or incomingCalls error`
        );
        assert.ok(
          typeof r.callers.unverifiedReason === "string" &&
            r.callers.unverifiedReason.trim().length > 0,
          `${row.mode}: callers.unverifiedReason must be non-empty string, got ${JSON.stringify(r.callers.unverifiedReason)}`
        );

        const methods = readMethodLog(fake.methodLog);
        assert.ok(
          methods.includes(row.requiredMethod),
          `rig sanity (${row.mode}): expected fake gopls to receive ${row.requiredMethod}; got ${JSON.stringify(methods)}`
        );

        const textRes = await runC80(["pack", "pkg/service.go::RunWork"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra,
          timeoutMs: 30000,
        });
        assert.strictEqual(textRes.status, 0);
        assert.ok(
          !textRes.stdout.includes("provenZero"),
          `${row.mode}: text output must NEVER claim provenZero;\nstdout:\n${textRes.stdout}`
        );
        assert.match(
          textRes.stdout,
          /unverified/i,
          `${row.mode}: text output must surface unverified status;\nstdout:\n${textRes.stdout}`
        );
      });
    });
  }
});

// ===========================================================================
// Suite 6: Refusals & Cold `--no-wait` (table-driven, exit 2)
// ===========================================================================

test("Phase 2 [Refusals & Cold --no-wait]: invalid flags, missing targets, ambiguous bare method, unsupported extension, and cold --no-wait all refuse with exit 2", async (t) => {
  await t.test("6a. table-driven refusal matrix (usage, not-found, ambiguous-symbol, unsupported-language)", async () => {
    await withIsolatedWorkspace("ref", async (sb) => {
      linkTypeScript(sb.ws);

      const sampleTs = [
        "export function okTarget(x: number): number {",
        "  return x + 1;",
        "}",
        "",
      ].join("\n");

      const ambigTs = [
        "export class WorkerA {",
        "  run(): number {",
        "    return 1;",
        "  }",
        "}",
        "",
        "export class WorkerB {",
        "  run(): number {",
        "    return 2;",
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
              strict: true,
              noEmit: true,
            },
            include: ["src"],
          },
          null,
          2
        ),
        "src/sample.ts": sampleTs,
        "src/ambig.ts": ambigTs,
        "notes.md": "# Notes\n\nfoo()\n",
        "README.txt": "plain text readme line 1\n",
      });

      const ambigLines = ambigTs.split("\n");
      const runLines = [];
      for (let i = 0; i < ambigLines.length; i += 1) {
        if (/^\s*run\(\): number \{/.test(ambigLines[i])) runLines.push(i + 1);
      }
      assert.strictEqual(runLines.length, 2, "fixture bug: expected exactly 2 run() methods");

      const refusalRows = [
        // Usage errors
        {
          label: "--usages combined with --no-callers",
          args: ["pack", "src/sample.ts::okTarget", "--usages", "--no-callers", "--json"],
          code: "usage",
        },
        {
          label: "--budget -1",
          args: ["pack", "src/sample.ts::okTarget", "--budget", "-1", "--json"],
          code: "usage",
        },
        {
          label: "--budget non-integer",
          args: ["pack", "src/sample.ts::okTarget", "--budget", "abc", "--json"],
          code: "usage",
        },
        {
          label: "--max-types -1",
          args: ["pack", "src/sample.ts::okTarget", "--max-types", "-1", "--json"],
          code: "usage",
        },
        {
          label: "--max-lines -1",
          args: ["pack", "src/sample.ts::okTarget", "--max-lines", "-1", "--json"],
          code: "usage",
        },
        {
          label: "--max-callers 0",
          args: ["pack", "src/sample.ts::okTarget", "--max-callers", "0", "--json"],
          code: "usage",
        },
        {
          label: "--max-callers -1",
          args: ["pack", "src/sample.ts::okTarget", "--max-callers", "-1", "--json"],
          code: "usage",
        },
        {
          label: "missing target",
          args: ["pack", "--json"],
          code: "usage",
        },
        {
          label: "invalid target spec (bare file without :: or :line)",
          args: ["pack", "src/sample.ts", "--json"],
          code: "usage",
        },
        {
          label: "invalid target spec (empty symbol after ::)",
          args: ["pack", "src/sample.ts::", "--json"],
          code: "usage",
        },
        {
          label: "invalid target spec (:0 non-positive line)",
          args: ["pack", "src/sample.ts:0", "--json"],
          code: "usage",
        },
        {
          label: "unknown flag",
          args: ["pack", "src/sample.ts::okTarget", "--bogus-flag", "--json"],
          code: "usage",
        },
        // Not-found errors
        {
          label: "missing file",
          args: ["pack", "src/no_such_file.ts::okTarget", "--json"],
          code: "not-found",
        },
        {
          label: "missing symbol",
          args: ["pack", "src/sample.ts::DoesNotExist", "--wait-ready", "30000", "--json"],
          code: "not-found",
        },
        // Ambiguous bare method name
        {
          label: "ambiguous bare method name src/ambig.ts::run",
          args: ["pack", "src/ambig.ts::run", "--wait-ready", "30000", "--json"],
          code: "ambiguous-symbol",
          checkAmbiguousCandidates: runLines,
        },
        // Unsupported language
        {
          label: "unsupported markdown ::symbol",
          args: ["pack", "notes.md::foo", "--json"],
          code: "unsupported-language",
        },
        {
          label: "unsupported txt :line",
          args: ["pack", "README.txt:1", "--json"],
          code: "unsupported-language",
        },
      ];

      for (const row of refusalRows) {
        const res = await runC80(row.args, {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          timeoutMs: 60000,
        });
        recordDaemonPidSync(sb.ws, sb.runtimeDir);
        assertPackRefusal(res, row.code, `refusal [${row.label}]`);

        if (row.checkAmbiguousCandidates) {
          const serializedError = JSON.stringify(res.json.error);
          for (const candLine of row.checkAmbiguousCandidates) {
            assert.ok(
              serializedError.includes(`:${candLine}`),
              `ambiguous-symbol error must list candidate file:line (:${candLine}); got ${serializedError}`
            );
          }
        }
      }
    });
  });

  await t.test("6b. cold --no-wait refuses with exit 2 and error.code === warming", async () => {
    await withIsolatedWorkspace("nw", async (sb) => {
      linkTypeScript(sb.ws);
      writeFiles(sb.ws, {
        "tsconfig.json": JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "CommonJS",
              strict: true,
              noEmit: true,
            },
            include: ["src"],
          },
          null,
          2
        ),
        "src/cold.ts": "export function coldFn(x: number): number {\n  return x + 1;\n}\n",
      });

      const res = await runC80(["pack", "src/cold.ts::coldFn", "--no-wait", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        timeoutMs: 30000,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assertPackRefusal(res, "warming", "cold pack --no-wait");
    });
  });
});
