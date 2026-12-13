"use strict";

// Blind Oracle contract tests for session-v84 Phase 2:
//   C# semantic precision across `shape`, `outline`, `body`, `callers`, `pack`,
//   unrestored NuGet warnings, and `toolchain-missing` refusals.
//
// Black-box only. Drives the built `node dist/c80.cjs ...` CLI against:
//   1. Deterministic fake-Roslyn executable fixtures (`C80_ROSLYN_BIN`) pinning
//      exact Roslyn wire shapes (multi-TFM duplicates, generic `containerName`,
//      `/MetadataAsSource/` & `roslyn-source-generated://` URIs, `callHierarchyProvider: false`,
//      empty `prepareCallHierarchy: []`, unrestored NuGet `.csproj`, etc.).
//   2. A focused live Roslyn sanity suite against a real `.sln` + `.csproj`
//      (auto-skipped cleanly only if `dotnet` or real Roslyn is absent on host).
//
// Bound strictly to session-v84/goal.md (Invariants, Hard Constraints, Frozen
// Wire & CLI Contract Sections 3 & 4, Phase 2 deliverables) and src/cli/protocol.ts.
//
// Isolation: every test uses a fresh 0700 C80_RUNTIME_DIR (< 100-byte socket
// path), pins C80_IDLE_MS=600000, stops `c80d` in finally + test.after, kills
// any surviving tracked PIDs, and removes all temp dirs and `/tmp/cs-lsp-log-*`
// directories created during the suite.
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p2-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const ROSLYN_INSTALL_CMD = "dotnet tool install --global roslyn-language-server --prerelease";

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

// ---------------------------------------------------------------------------
// Harness bookkeeping: isolated dirs, daemons, PIDs, and cs-lsp-log-* cleanup.
// ---------------------------------------------------------------------------

const tempDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();
const trackedLogDirs = new Set();
const preExistingCsLogDirs = new Set(listCsLspLogDirs());

function listCsLspLogDirs() {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("cs-lsp-log-"))
      .map((name) => path.join(os.tmpdir(), name));
  } catch {
    return [];
  }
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

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c84p2-rt-") {
  const dir = mkTempDir(prefix);
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // best effort
  }
  assert.ok(
    Buffer.byteLength(path.join(dir, "0".repeat(32) + ".sock")) < 100,
    `harness bug: socket path under ${dir} must stay < 100 bytes`
  );
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(abs, content);
    } else {
      fs.writeFileSync(abs, content, "utf8");
    }
  }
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

async function waitDead(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(30);
  }
  return !isPidAlive(pid);
}

function hasBinary(name) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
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

function detectHostDotnetTfm() {
  const res = spawnSync("dotnet", ["--list-sdks"], { encoding: "utf8", timeout: 15000 });
  if (res.status !== 0) return "net8.0";
  let bestMajor = 8;
  for (const line of (res.stdout || "").split(/\r?\n/)) {
    const m = /^\s*(\d+)\.\d+\.\d+/.exec(line);
    if (m) {
      const maj = Number(m[1]);
      if (maj > bestMajor) bestMajor = maj;
    }
  }
  return `net${bestMajor}.0`;
}

function hasDiscoverableRealRoslyn() {
  if (!hasBinary("dotnet")) return false;
  if (hasBinary("roslyn-language-server")) return true;
  const home = os.homedir();
  const exe = process.platform === "win32" ? ".exe" : "";
  const toolCandidates = [
    process.env.DOTNET_CLI_HOME
      ? path.join(process.env.DOTNET_CLI_HOME, ".dotnet", "tools", `roslyn-language-server${exe}`)
      : null,
    path.join(home, ".dotnet", "tools", `roslyn-language-server${exe}`),
  ].filter(Boolean);
  for (const p of toolCandidates) {
    if (fs.existsSync(p)) return true;
  }
  const extRoots = [
    path.join(home, ".vscode", "extensions"),
    path.join(home, ".vscode-server", "extensions"),
    path.join(home, ".cursor", "extensions"),
    path.join(home, ".antigravity", "extensions"),
  ];
  for (const root of extRoots) {
    if (!fs.existsSync(root)) continue;
    let entries;
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.startsWith("ms-dotnettools.csharp-")) continue;
      const bin = path.join(root, e, ".roslyn", `Microsoft.CodeAnalysis.LanguageServer${exe}`);
      const dll = path.join(root, e, ".roslyn", "Microsoft.CodeAnalysis.LanguageServer.dll");
      if (fs.existsSync(bin) || fs.existsSync(dll)) return true;
    }
  }
  return false;
}

function cliEnv(runtimeDir, extra = {}) {
  const merged = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
    ...extra,
  };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined) delete merged[k];
  }
  return merged;
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: cliEnv(runtimeDir, envExtra),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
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

function recordDaemonPidSync(root, runtimeDir, envExtra = {}) {
  if (!fs.existsSync(root) || !fs.existsSync(runtimeDir)) return null;
  try {
    const res = spawnSync(process.execPath, [C80_BIN, "status", "--root", root, "--json"], {
      cwd: root,
      env: cliEnv(runtimeDir, envExtra),
      encoding: "utf8",
      timeout: 15000,
    });
    if (res.status === 0) {
      const env = JSON.parse((res.stdout || "").trim());
      if (env?.result && Number.isInteger(env.result.pid)) {
        trackedPids.add(env.result.pid);
        return env.result.pid;
      }
    }
  } catch {
    // best effort
  }
  return null;
}

function stopDaemonSync(root, runtimeDir, envExtra = {}) {
  recordDaemonPidSync(root, runtimeDir, envExtra);
  if (!fs.existsSync(runtimeDir)) return;
  try {
    spawnSync(process.execPath, [C80_BIN, "stop", "--root", root, "--json"], {
      cwd: fs.existsSync(root) ? root : os.tmpdir(),
      env: cliEnv(runtimeDir, envExtra),
      encoding: "utf8",
      timeout: 20000,
    });
  } catch {
    // best effort; test.after kills surviving tracked PIDs
  }
}

function readTrace(tracePath) {
  if (!tracePath || !fs.existsSync(tracePath)) return [];
  const raw = fs.readFileSync(tracePath, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function captureSpawnArtifacts(tracePath) {
  const events = readTrace(tracePath);
  const pids = [];
  const logDirs = [];
  for (const ev of events) {
    if (ev.event === "spawn") {
      if (Number.isInteger(ev.pid)) {
        pids.push(ev.pid);
        trackedPids.add(ev.pid);
      }
      if (Array.isArray(ev.argv)) {
        const idx = ev.argv.indexOf("--extensionLogDirectory");
        if (idx >= 0 && typeof ev.argv[idx + 1] === "string") {
          logDirs.push(ev.argv[idx + 1]);
          trackedLogDirs.add(ev.argv[idx + 1]);
        }
      }
    }
  }
  return { pids, logDirs };
}

async function withIsolatedWorkspace(tag, fn) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN} (run npm run build:cli)`);
  const runtimeDir = mkRuntimeDir(`c84p2-${tag}-r-`);
  const ws = mkTempDir(`c84p2-${tag}-w-`);
  const gitInit = spawnSync("git", ["init", "-q"], { cwd: ws, encoding: "utf8", timeout: 10000 });
  if (gitInit.status !== 0) {
    const gitDir = path.join(ws, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
  const sb = { runtimeDir, ws, extraRoots: [], envExtra: {}, tracePath: null };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    activeSandboxes.delete(sb);
    if (sb.tracePath) captureSpawnArtifacts(sb.tracePath);
    for (const r of [sb.ws, ...sb.extraRoots]) {
      recordDaemonPidSync(r, sb.runtimeDir, sb.envExtra);
      stopDaemonSync(r, sb.runtimeDir, sb.envExtra);
    }
    fs.rmSync(sb.ws, { recursive: true, force: true });
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  }
}

test.after(async () => {
  for (const sb of [...activeSandboxes]) {
    activeSandboxes.delete(sb);
    if (sb.tracePath) captureSpawnArtifacts(sb.tracePath);
    for (const r of [sb.ws, ...sb.extraRoots]) {
      stopDaemonSync(r, sb.runtimeDir, sb.envExtra);
    }
  }
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  await sleep(50);
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const logDir of trackedLogDirs) {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
  for (const logDir of listCsLspLogDirs()) {
    if (!preExistingCsLogDirs.has(logDir)) {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// Source-position helpers: zero hand-counted line numbers or column offsets.
// ---------------------------------------------------------------------------

function lineOf(content, pattern) {
  const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern.test(lines[i])) matches.push(i + 1);
  }
  assert.strictEqual(
    matches.length,
    1,
    `fixture bug: expected exactly 1 line matching ${pattern}, found ${matches.length} (${matches.join(", ")})`
  );
  return matches[0];
}

function tokenRange(content, linePattern, token) {
  const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const ln1 = lineOf(clean, linePattern);
  const line = clean.split("\n")[ln1 - 1];
  const col = line.indexOf(token);
  assert.ok(
    col >= 0,
    `fixture bug: token ${JSON.stringify(token)} not found on line ${ln1}: ${JSON.stringify(line)}`
  );
  return {
    start: { line: ln1 - 1, character: col },
    end: { line: ln1 - 1, character: col + token.length },
  };
}

function blockRange(content, startPattern, endLine1) {
  const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");
  const startLn1 = lineOf(clean, startPattern);
  const endIdx = endLine1 - 1;
  assert.ok(
    endIdx >= startLn1 - 1 && endIdx < lines.length,
    `fixture bug: invalid endLine1=${endLine1} for startLn1=${startLn1}`
  );
  const startLine = lines[startLn1 - 1];
  const startIndent = startLine.length - startLine.trimStart().length;
  return {
    start: { line: startLn1 - 1, character: startIndent },
    end: { line: endIdx, character: lines[endIdx].length },
  };
}

function closingBraceLine(content, startPattern) {
  const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");
  const startLn1 = lineOf(clean, startPattern);
  let depth = 0;
  let seenOpen = false;
  for (let i = startLn1 - 1; i < lines.length; i += 1) {
    for (const ch of lines[i]) {
      if (ch === "{") {
        depth += 1;
        seenOpen = true;
      } else if (ch === "}") {
        depth -= 1;
        if (seenOpen && depth === 0) return i + 1;
      }
    }
  }
  assert.fail(`fixture bug: no matching closing brace for ${startPattern} starting at L${startLn1}`);
}

function makeDocSym(content, { name, kind, startPattern, endLine1, token, children }) {
  const resolvedEnd =
    endLine1 !== undefined
      ? endLine1
      : (() => {
          const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
          const ln1 = lineOf(clean, startPattern);
          const line = clean.split("\n")[ln1 - 1];
          if (line.includes("{") && !line.includes("}")) return closingBraceLine(content, startPattern);
          if (line.trimEnd().endsWith(";") || line.includes("}")) return ln1;
          // Opening brace on next line (Allman style)
          const next = clean.split("\n")[ln1] || "";
          if (next.trimStart().startsWith("{")) return closingBraceLine(content, startPattern);
          return ln1;
        })();
  const sym = {
    name,
    kind,
    range: blockRange(content, startPattern, resolvedEnd),
    selectionRange: tokenRange(content, startPattern, token),
  };
  if (children && children.length > 0) sym.children = children;
  return sym;
}

function wrapNamespace(content, nsName, children) {
  const clean = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");
  const nsLine1 = lineOf(clean, new RegExp(`^\\s*namespace\\s+${escapeRegExp(nsName)}\\b`));
  const lastIdx = Math.max(nsLine1 - 1, lines.length - 1);
  return [
    {
      name: nsName,
      kind: 3, // SymbolKind.Namespace
      range: {
        start: { line: nsLine1 - 1, character: 0 },
        end: { line: lastIdx, character: lines[lastIdx].length },
      },
      selectionRange: tokenRange(content, new RegExp(`^\\s*namespace\\s+${escapeRegExp(nsName)}\\b`), nsName),
      children,
    },
  ];
}

// ---------------------------------------------------------------------------
// Shared CLI envelope & result contract assertions.
// ---------------------------------------------------------------------------

function assertValidEnvelope(res, label, expectedCommand) {
  assert.strictEqual(
    res.parseError,
    undefined,
    `${label}: stdout must be one JSON object (${res.parseError?.message})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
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
    `${label}: envelope.meta.workspaceRoot must be string`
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
  assert.ok(res.json.error && typeof res.json.error === "object", `${label}: envelope.error missing`);
  assert.strictEqual(
    res.json.error.code,
    expectedCode,
    `${label}: error.code must be "${expectedCode}", got ${JSON.stringify(res.json.error)}`
  );
  assert.ok(
    typeof res.json.error.message === "string" && res.json.error.message.trim().length > 0,
    `${label}: error.message must be non-empty string`
  );
}

function assertToolchainMissingMessage(message, context) {
  assert.strictEqual(typeof message, "string", `${context}: error.message must be string`);
  assert.ok(
    message.includes(ROSLYN_INSTALL_CMD),
    `${context}: message must name "${ROSLYN_INSTALL_CMD}", got ${JSON.stringify(message)}`
  );
  assert.ok(
    message.includes("C80_ROSLYN_BIN"),
    `${context}: message must name C80_ROSLYN_BIN, got ${JSON.stringify(message)}`
  );
  assert.ok(
    message.includes("C80_ROSLYN_DLL"),
    `${context}: message must name C80_ROSLYN_DLL, got ${JSON.stringify(message)}`
  );
}

function assertAmbiguousCandidates(env, label) {
  const candidates = env.error?.details?.candidates;
  assert.ok(
    Array.isArray(candidates) && candidates.length >= 2,
    `${label}: expected error.details.candidates array with >=2 entries, got ${JSON.stringify(env.error)}`
  );
  for (const c of candidates) {
    assert.strictEqual(typeof c.file, "string", `${label}: candidate.file must be string: ${JSON.stringify(c)}`);
    assert.ok(
      Number.isInteger(c.line) && c.line >= 1,
      `${label}: candidate.line must be >=1 integer: ${JSON.stringify(c)}`
    );
    assert.ok(
      Number.isInteger(c.character) && c.character >= 0,
      `${label}: candidate.character must be >=0 integer: ${JSON.stringify(c)}`
    );
  }
  return candidates;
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
  const hit = flattenOutlineSymbols(symbols).find((e) => e.sym.qualifiedName === qualifiedName);
  return hit ? hit.sym : undefined;
}

function assertOutlineSymbolTree(symbols, totalLines, label) {
  assert.ok(Array.isArray(symbols), `${label}: symbols must be array`);
  for (const sym of symbols) {
    assert.ok(typeof sym.name === "string" && sym.name.trim().length > 0, `${label}: empty name: ${JSON.stringify(sym)}`);
    assert.ok(
      typeof sym.qualifiedName === "string" && sym.qualifiedName.trim().length > 0,
      `${label}: empty qualifiedName: ${JSON.stringify(sym)}`
    );
    assert.ok(
      VALID_SYMBOL_KINDS.has(sym.kind),
      `${label}: invalid kind ${JSON.stringify(sym.kind)} for ${sym.qualifiedName}`
    );
    assert.ok(
      typeof sym.signature === "string" && sym.signature.trim().length > 0 && !/[\r\n]/.test(sym.signature),
      `${label}: invalid single-line signature for ${sym.qualifiedName}: ${JSON.stringify(sym.signature)}`
    );
    assert.ok(Number.isInteger(sym.startLine) && sym.startLine >= 1, `${label}: bad startLine for ${sym.qualifiedName}`);
    assert.ok(
      Number.isInteger(sym.endLine) && sym.endLine >= sym.startLine && sym.endLine <= totalLines,
      `${label}: bad endLine ${sym.endLine} (start=${sym.startLine}, total=${totalLines}) for ${sym.qualifiedName}`
    );
    assert.ok(
      Number.isInteger(sym.defLine) && sym.defLine >= sym.startLine && sym.defLine <= sym.endLine,
      `${label}: bad defLine ${sym.defLine} not in [${sym.startLine}, ${sym.endLine}] for ${sym.qualifiedName}`
    );
    assert.strictEqual(typeof sym.exported, "boolean", `${label}: exported must be boolean for ${sym.qualifiedName}`);
    if (sym.doc !== undefined) {
      assert.strictEqual(typeof sym.doc, "string", `${label}: doc must be string for ${sym.qualifiedName}`);
      assert.strictEqual(sym.doc, sym.doc.trim(), `${label}: doc must be trimmed for ${sym.qualifiedName}`);
      assert.ok(
        sym.doc.length > 0 && sym.doc.length <= 240 && !/[\r\n]/.test(sym.doc),
        `${label}: doc must be 1..240 single-line chars for ${sym.qualifiedName}, got len=${sym.doc.length}: ${JSON.stringify(sym.doc)}`
      );
    }
    if (sym.children !== undefined) {
      assertOutlineSymbolTree(sym.children, totalLines, `${label}.${sym.qualifiedName}`);
    }
  }
}

function assertOutlineResultFields(r, { label, ws, fileRel, diskContent }) {
  assert.ok(r && typeof r === "object", `${label}: result must be object`);
  assert.strictEqual(canon(r.file), canon(path.join(ws, fileRel)), `${label}: result.file mismatch`);
  assert.strictEqual(r.languageId, "csharp", `${label}: languageId must be "csharp"`);
  const clean = diskContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const expectedLines = clean.endsWith("\n") ? clean.slice(0, -1).split("\n").length : clean.split("\n").length;
  assert.ok(
    Number.isInteger(r.totalLines) && r.totalLines >= expectedLines && r.totalLines <= expectedLines + 1,
    `${label}: totalLines ${r.totalLines} does not match disk lines ${expectedLines}`
  );
  assert.strictEqual(typeof r.truncated, "boolean", `${label}: truncated must be boolean`);
  assert.ok(Number.isInteger(r.omittedCount) && r.omittedCount >= 0, `${label}: omittedCount must be >=0 int`);
  assertOutlineSymbolTree(r.symbols, r.totalLines, label);
}

function assertBodyResultFields(r, { label, ws, fileRel, diskContent }) {
  assert.ok(r && typeof r === "object", `${label}: BodyResult must be object`);
  assert.ok(typeof r.symbol === "string" && r.symbol.trim().length > 0, `${label}: symbol must be non-empty`);
  assert.ok(VALID_SYMBOL_KINDS.has(r.kind), `${label}: invalid kind ${JSON.stringify(r.kind)}`);
  assert.strictEqual(canon(r.file), canon(path.join(ws, fileRel)), `${label}: file mismatch`);
  assert.strictEqual(r.languageId, "csharp", `${label}: languageId must be "csharp"`);
  assert.ok(Number.isInteger(r.startLine) && r.startLine >= 1, `${label}: startLine invalid`);
  assert.ok(Number.isInteger(r.endLine) && r.endLine >= r.startLine, `${label}: endLine invalid`);
  assert.ok(Number.isInteger(r.defLine) && r.defLine >= 1, `${label}: defLine invalid`);
  assert.strictEqual(typeof r.truncated, "boolean", `${label}: truncated must be boolean`);
  const shown = r.endLine - r.startLine + 1;
  assert.ok(Number.isInteger(r.totalSymbolLines) && r.totalSymbolLines >= shown, `${label}: totalSymbolLines invalid`);
  if (!r.truncated) {
    assert.strictEqual(r.totalSymbolLines, shown, `${label}: untruncated totalSymbolLines must equal shown lines`);
    assert.ok(
      r.defLine >= r.startLine && r.defLine <= r.endLine,
      `${label}: untruncated defLine (${r.defLine}) must lie in [${r.startLine}, ${r.endLine}]`
    );
  }
  const diskLines = diskContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const expectedSlice = diskLines.slice(r.startLine - 1, r.endLine).join("\n");
  const actualSlice = r.body.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n$/, "");
  assert.strictEqual(
    actualSlice,
    expectedSlice,
    `${label}: body must exactly match disk lines ${r.startLine}..${r.endLine}\n--- actual ---\n${actualSlice}\n--- expected ---\n${expectedSlice}`
  );
}

function assertNoLeakedTokens(text, banned, label) {
  for (const token of banned) {
    assert.ok(!text.includes(token), `${label}: unexpected leaked token ${JSON.stringify(token)} in:\n${text}`);
  }
}

// ---------------------------------------------------------------------------
// Deterministic disk-aware Fake Roslyn LSP server over stdio.
// ---------------------------------------------------------------------------

function writeFakeRoslynScript(scriptPath, config) {
  const cfgJson = JSON.stringify(config);
  const src = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const { fileURLToPath } = require("node:url");

const cfg = ${cfgJson};
const tracePath = cfg.tracePath;
const record = (ev) => {
  if (!tracePath) return;
  fs.appendFileSync(tracePath, JSON.stringify({ t: Date.now(), pid: process.pid, ...ev }) + "\\n");
};

record({ event: "spawn", argv: process.argv.slice(2), cwd: process.cwd() });

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}

function readIdentAt(uri, pos) {
  if (!uri || !uri.startsWith("file://") || !pos) return "";
  try {
    const filePath = fileURLToPath(uri);
    const text = fs.readFileSync(filePath, "utf8").replace(/^\\uFEFF/, "").replace(/\\r\\n/g, "\\n");
    const lines = text.split("\\n");
    const line = lines[pos.line] || "";
    const ch = Math.max(0, Math.min(pos.character || 0, Math.max(0, line.length - 1)));
    let start = ch;
    let end = ch;
    const isWord = (c) => /[A-Za-z0-9_]/.test(c || "");
    if (!isWord(line[start]) && start > 0 && isWord(line[start - 1])) {
      start -= 1;
      end = start;
    }
    if (!isWord(line[start])) return "";
    while (start > 0 && isWord(line[start - 1])) start -= 1;
    while (end < line.length && isWord(line[end])) end += 1;
    return line.slice(start, end);
  } catch {
    return "";
  }
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx < 0) return;
    const header = buf.subarray(0, idx).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) {
      buf = buf.subarray(idx + 4);
      continue;
    }
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.subarray(idx + 4 + len);
    handle(msg);
  }
});
process.stdin.resume();

function handle(msg) {
  if (msg.method) {
    record({ event: "rpc", method: msg.method, id: msg.id, params: msg.params });
  } else if (msg.id !== undefined) {
    record({ event: "client-reply", id: msg.id, result: msg.result, error: msg.error });
    return;
  }

  if (msg.method === "initialize") {
    const capabilities = {
      textDocumentSync: 1,
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      completionProvider: { triggerCharacters: ["."] },
    };
    if (cfg.callHierarchyProvider !== "__OMIT__") {
      capabilities.callHierarchyProvider = cfg.callHierarchyProvider;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { capabilities } });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "solution/open" || msg.method === "project/open") {
    send({ jsonrpc: "2.0", method: "workspace/projectInitializationComplete", params: {} });
    return;
  }

  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }

  if (msg.method === "exit") {
    process.exit(0);
  }

  if (msg.method === "workspace/symbol") {
    const rawQuery = String(msg.params?.query || "").trim();
    const all = Array.isArray(cfg.workspaceSymbols) ? cfg.workspaceSymbols : [];
    if (!rawQuery) {
      send({ jsonrpc: "2.0", id: msg.id, result: all });
      return;
    }
    // Realistic Roslyn NavigateTo search: match on leaf symbol name (never pre-filtering
    // by namespace or container so the CLI must enforce container/namespace/partial rules).
    const stripped = rawQuery.replace(/<[^>]*>/g, "");
    const leaf = (stripped.split(".").pop() || stripped).toLowerCase();
    const hits = all.filter((entry) => {
      const eName = String(entry.name || "").replace(/<[^>]*>/g, "").toLowerCase();
      return eName === leaf || eName.includes(leaf);
    });
    send({ jsonrpc: "2.0", id: msg.id, result: hits });
    return;
  }

  if (msg.method === "textDocument/documentSymbol") {
    const uri = msg.params?.textDocument?.uri || "";
    const byUri = cfg.documentSymbolsByUri || {};
    send({ jsonrpc: "2.0", id: msg.id, result: byUri[uri] || [] });
    return;
  }

  if (msg.method === "textDocument/hover") {
    const uri = msg.params?.textDocument?.uri || "";
    const pos = msg.params?.position || { line: 0, character: 0 };
    const lineKey = uri + ":" + pos.line;
    const ident = readIdentAt(uri, pos);
    const value =
      (cfg.hoverByLine && cfg.hoverByLine[lineKey]) ||
      (cfg.hoverByIdent && ident && cfg.hoverByIdent[ident]) ||
      (ident ? "class " + ident : null);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: value ? { contents: { kind: "plaintext", value } } : null,
    });
    return;
  }

  if (msg.method === "textDocument/definition") {
    const uri = msg.params?.textDocument?.uri || "";
    const pos = msg.params?.position || { line: 0, character: 0 };
    const lineKey = uri + ":" + pos.line;
    const ident = readIdentAt(uri, pos);
    const hit =
      (cfg.definitionsByLine && cfg.definitionsByLine[lineKey]) ||
      (cfg.definitionsByIdent && ident && cfg.definitionsByIdent[ident]) ||
      null;
    const result = Array.isArray(hit) ? hit : hit ? [hit] : [];
    send({ jsonrpc: "2.0", id: msg.id, result });
    return;
  }

  if (msg.method === "textDocument/references") {
    const uri = msg.params?.textDocument?.uri || "";
    const pos = msg.params?.position || { line: 0, character: 0 };
    const lineKey = uri + ":" + pos.line;
    const ident = readIdentAt(uri, pos);
    const refs =
      (cfg.referencesByLine && cfg.referencesByLine[lineKey]) ||
      (cfg.referencesByIdent && ident && cfg.referencesByIdent[ident]) ||
      [];
    send({ jsonrpc: "2.0", id: msg.id, result: refs });
    return;
  }

  if (msg.method === "textDocument/prepareCallHierarchy") {
    const uri = msg.params?.textDocument?.uri || "";
    const pos = msg.params?.position || { line: 0, character: 0 };
    const lineKey = uri + ":" + pos.line;
    const ident = readIdentAt(uri, pos);
    let items = null;
    if (cfg.prepareCallHierarchyByLine && Object.prototype.hasOwnProperty.call(cfg.prepareCallHierarchyByLine, lineKey)) {
      items = cfg.prepareCallHierarchyByLine[lineKey];
    } else if (cfg.prepareCallHierarchyByIdent && ident && Object.prototype.hasOwnProperty.call(cfg.prepareCallHierarchyByIdent, ident)) {
      items = cfg.prepareCallHierarchyByIdent[ident];
    }
    send({ jsonrpc: "2.0", id: msg.id, result: Array.isArray(items) ? items : [] });
    return;
  }

  if (msg.method === "callHierarchy/incomingCalls") {
    const item = msg.params?.item || {};
    const key = item.data?.key || item.name || "";
    const calls = (cfg.incomingCallsByKey && cfg.incomingCallsByKey[key]) || [];
    send({ jsonrpc: "2.0", id: msg.id, result: calls });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  }
}
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
  return scriptPath;
}

// ===========================================================================
// Suite 1: `c80 shape` on C# (Deterministic Fake Roslyn)
// ===========================================================================

test("Phase 2 [C# shape]: bare, generic, nested, namespace-qualified, multi-TFM dedupe, partials, collisions, enums, nested subtypes, importLine, BCL skip, and batch", async (t) => {
  await withIsolatedWorkspace("cs-shape", async (sb) => {
    const outsideDir = mkTempDir("c84p2-ext-");
    const outsideFile = path.join(outsideDir, "OutsideWsType.cs");
    const outsideSrc = [
      "namespace External.Pkg;",
      "public sealed class OutsideWsType",
      "{",
      "    public int SecretExternalField { get; }",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(outsideFile, outsideSrc, "utf8");
    const outsideUri = pathToFileURL(outsideFile).href;

    const slnText = [
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Demo", "src\\Demo\\Demo.csproj", "{11111111-1111-1111-1111-111111111111}"',
      "EndProject",
      "",
    ].join("\n");

    const csprojText = [
      '<Project Sdk="Microsoft.NET.Sdk">',
      "  <PropertyGroup>",
      "    <TargetFrameworks>net8.0;net10.0</TargetFrameworks>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n");

    const payloadSrc = [
      "namespace Dst.Core;",
      "",
      "public sealed class Payload",
      "{",
      "    public string Key { get; }",
      "    public int Version { get; }",
      "}",
      "",
    ].join("\n");

    const kvCoreSrc = [
      "namespace Dst.Core;",
      "",
      "public sealed class KvCore",
      "{",
      "    public Payload Latest { get; }",
      "    public KvCore(Payload initial) { Latest = initial; }",
      "    public int Count() => 1;",
      "}",
      "",
    ].join("\n");

    const bomSrc =
      "\uFEFF" +
      [
        "namespace Bom.Ns;",
        "",
        "public sealed class BomType",
        "{",
        "    public int BomMarker { get; }",
        "}",
        "",
      ].join("\n");

    const nestedNsSrc = [
      "namespace Outer.Root",
      "{",
      "    namespace Inner.Leaf",
      "    {",
      "        public sealed class NestedNsType",
      "        {",
      "            public int DepthMarker { get; }",
      "        }",
      "    }",
      "}",
      "",
    ].join("\n");

    const boxSrc = [
      "namespace Dst.Core;",
      "",
      "using System;",
      "",
      "public sealed class Box<T>",
      "{",
      "    public T Value { get; }",
      "    public Box(T value) { Value = value; }",
      "    public U Map<U>(Func<T, U> f, T seed) => f(seed);",
      "}",
      "",
    ].join("\n");

    const resultSrc = [
      "namespace Atlas;",
      "",
      "public abstract record Result<T, E>",
      "{",
      "    public sealed record Ok(T Value) : Result<T, E>;",
      "    public sealed record Err(E Error) : Result<T, E>;",
      "}",
      "",
    ].join("\n");

    const coreCompletionSrc = [
      "namespace Dst.Core;",
      "",
      "public abstract record CoreCompletion",
      "{",
      "    public sealed record Written(int Bytes) : CoreCompletion;",
      "    public sealed record Failed(string Reason) : CoreCompletion;",
      "}",
      "",
    ].join("\n");

    const completionSrc = [
      "namespace Dst.Core;",
      "",
      "public abstract record Completion",
      "{",
      "    public sealed record Written(long Offset) : Completion;",
      "}",
      "",
    ].join("\n");

    const coreWidgetSrc = [
      "namespace Dst.Core;",
      "",
      "public sealed class SharedWidget",
      "{",
      "    public int CoreId { get; }",
      "}",
      "",
    ].join("\n");

    const altWidgetSrc = [
      "namespace Dst.Alt;",
      "",
      "public sealed class SharedWidget",
      "{",
      "    public string AltName { get; }",
      "}",
      "",
    ].join("\n");

    const memStorePartASrc = [
      "namespace Dst.Core;",
      "",
      "public partial class MemStore",
      "{",
      "    public int Count => 0;",
      "}",
      "",
    ].join("\n");

    const memStorePartBSrc = [
      "namespace Dst.Core;",
      "",
      "public partial class MemStore",
      "{",
      "    public void Clear() {}",
      "}",
      "",
    ].join("\n");

    const splitASrc = [
      "namespace Dst.Core;",
      "",
      "public partial class SplitPartial",
      "{",
      "    public int PartCore { get; }",
      "}",
      "",
    ].join("\n");

    const splitBSrc = [
      "namespace Dst.Alt;",
      "",
      "public partial class SplitPartial",
      "{",
      "    public int PartAlt { get; }",
      "}",
      "",
    ].join("\n");

    const mixASrc = [
      "namespace Dst.Core;",
      "",
      "public partial class MixPartial",
      "{",
      "    public int FromPartial { get; }",
      "}",
      "",
    ].join("\n");

    const mixBSrc = [
      "namespace Dst.Core;",
      "",
      "public class MixPartial",
      "{",
      "    public int FromNonPartial { get; }",
      "}",
      "",
    ].join("\n");

    const coreRefusalSrc = [
      "namespace Dst.Core;",
      "",
      "public enum CoreRefusal",
      "{",
      "    Stopped,",
      "    UnknownId,",
      "    WrongCompletion,",
      "}",
      "",
    ].join("\n");

    const bclServiceSrc = [
      "namespace Dst.Core;",
      "",
      "using System;",
      "using System.Collections.Generic;",
      "using System.Collections.Immutable;",
      "",
      "public sealed class ServiceWithBcl",
      "{",
      "    public Payload Active { get; }",
      "    public Random Rng { get; }",
      "    public ImmutableArray<byte> Buffer { get; }",
      "    public ReadOnlyMemory<byte> Slice { get; }",
      "    public IReadOnlySet<string> Tags { get; }",
      "    public IDisposable Handle { get; }",
      "    public ExternalMetaType MetaRef { get; }",
      "    public SourceGenType GenRef { get; }",
      "    public OutsideWsType ExtRef { get; }",
      "    public WsSymMetaType SymMetaRef { get; }",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "Demo.sln": slnText,
      "src/Demo/Demo.csproj": csprojText,
      "src/Demo/Payload.cs": payloadSrc,
      "src/Demo/KvCore.cs": kvCoreSrc,
      "src/Demo/BomType.cs": bomSrc,
      "src/Demo/NestedNsType.cs": nestedNsSrc,
      "src/Demo/Box.cs": boxSrc,
      "src/Demo/Result.cs": resultSrc,
      "src/Demo/CoreCompletion.cs": coreCompletionSrc,
      "src/Demo/Completion.cs": completionSrc,
      "src/Demo/CoreWidget.cs": coreWidgetSrc,
      "src/Demo/AltWidget.cs": altWidgetSrc,
      "src/Demo/MemStore.PartA.cs": memStorePartASrc,
      "src/Demo/MemStore.PartB.cs": memStorePartBSrc,
      "src/Demo/SplitA.cs": splitASrc,
      "src/Demo/SplitB.cs": splitBSrc,
      "src/Demo/MixA.cs": mixASrc,
      "src/Demo/MixB.cs": mixBSrc,
      "src/Demo/CoreRefusal.cs": coreRefusalSrc,
      "src/Demo/ServiceWithBcl.cs": bclServiceSrc,
    });

    const uriFor = (rel) => pathToFileURL(path.join(sb.ws, rel)).href;
    const payloadUri = uriFor("src/Demo/Payload.cs");
    const kvCoreUri = uriFor("src/Demo/KvCore.cs");
    const bomUri = uriFor("src/Demo/BomType.cs");
    const nestedNsUri = uriFor("src/Demo/NestedNsType.cs");
    const boxUri = uriFor("src/Demo/Box.cs");
    const resultUri = uriFor("src/Demo/Result.cs");
    const coreCompletionUri = uriFor("src/Demo/CoreCompletion.cs");
    const completionUri = uriFor("src/Demo/Completion.cs");
    const coreWidgetUri = uriFor("src/Demo/CoreWidget.cs");
    const altWidgetUri = uriFor("src/Demo/AltWidget.cs");
    const memStorePartAUri = uriFor("src/Demo/MemStore.PartA.cs");
    const memStorePartBUri = uriFor("src/Demo/MemStore.PartB.cs");
    const splitAUri = uriFor("src/Demo/SplitA.cs");
    const splitBUri = uriFor("src/Demo/SplitB.cs");
    const mixAUri = uriFor("src/Demo/MixA.cs");
    const mixBUri = uriFor("src/Demo/MixB.cs");
    const coreRefusalUri = uriFor("src/Demo/CoreRefusal.cs");
    const bclServiceUri = uriFor("src/Demo/ServiceWithBcl.cs");

    const lineKvCore = lineOf(kvCoreSrc, /^public sealed class KvCore\b/);
    const lineBox = lineOf(boxSrc, /^public sealed class Box<T>$/);
    const lineResult = lineOf(resultSrc, /^public abstract record Result<T, E>$/);
    const lineResultOk = lineOf(resultSrc, /^\s+public sealed record Ok\b/);
    const lineCoreWritten = lineOf(coreCompletionSrc, /^\s+public sealed record Written\b/);
    const lineCompWritten = lineOf(completionSrc, /^\s+public sealed record Written\b/);
    const lineCoreWidget = lineOf(coreWidgetSrc, /^public sealed class SharedWidget\b/);
    const lineAltWidget = lineOf(altWidgetSrc, /^public sealed class SharedWidget\b/);
    const lineMemStoreA = lineOf(memStorePartASrc, /^public partial class MemStore\b/);
    const lineMemStoreB = lineOf(memStorePartBSrc, /^public partial class MemStore\b/);
    const lineCoreRefusal = lineOf(coreRefusalSrc, /^public enum CoreRefusal\b/);

    const payloadDeclRange = tokenRange(payloadSrc, /^public sealed class Payload\b/, "Payload");
    const kvCoreDeclRange = tokenRange(kvCoreSrc, /^public sealed class KvCore\b/, "KvCore");
    const kvCoreCtorRange = tokenRange(kvCoreSrc, /^\s+public KvCore\(/, "KvCore");
    const bomDeclRange = tokenRange(bomSrc, /^public sealed class BomType\b/, "BomType");
    const nestedNsDeclRange = tokenRange(nestedNsSrc, /^\s+public sealed class NestedNsType\b/, "NestedNsType");
    const boxDeclRange = tokenRange(boxSrc, /^public sealed class Box<T>$/, "Box");
    const resultDeclRange = tokenRange(resultSrc, /^public abstract record Result<T, E>$/, "Result");
    const resultOkRange = tokenRange(resultSrc, /^\s+public sealed record Ok\b/, "Ok");
    const coreCompDeclRange = tokenRange(coreCompletionSrc, /^public abstract record CoreCompletion\b/, "CoreCompletion");
    const coreWrittenRange = tokenRange(coreCompletionSrc, /^\s+public sealed record Written\b/, "Written");
    const compWrittenRange = tokenRange(completionSrc, /^\s+public sealed record Written\b/, "Written");
    const coreWidgetRange = tokenRange(coreWidgetSrc, /^public sealed class SharedWidget\b/, "SharedWidget");
    const altWidgetRange = tokenRange(altWidgetSrc, /^public sealed class SharedWidget\b/, "SharedWidget");
    const memStoreARange = tokenRange(memStorePartASrc, /^public partial class MemStore\b/, "MemStore");
    const memStoreBRange = tokenRange(memStorePartBSrc, /^public partial class MemStore\b/, "MemStore");
    const splitARange = tokenRange(splitASrc, /^public partial class SplitPartial\b/, "SplitPartial");
    const splitBRange = tokenRange(splitBSrc, /^public partial class SplitPartial\b/, "SplitPartial");
    const mixARange = tokenRange(mixASrc, /^public partial class MixPartial\b/, "MixPartial");
    const mixBRange = tokenRange(mixBSrc, /^public class MixPartial\b/, "MixPartial");
    const coreRefusalRange = tokenRange(coreRefusalSrc, /^public enum CoreRefusal\b/, "CoreRefusal");
    const bclServiceRange = tokenRange(bclServiceSrc, /^public sealed class ServiceWithBcl\b/, "ServiceWithBcl");

    const documentSymbolsByUri = {
      [payloadUri]: wrapNamespace(payloadSrc, "Dst.Core", [
        makeDocSym(payloadSrc, {
          name: "Payload",
          kind: 5,
          startPattern: /^public sealed class Payload\b/,
          token: "Payload",
          children: [
            makeDocSym(payloadSrc, { name: "Key : string", kind: 7, startPattern: /^\s+public string Key\b/, token: "Key" }),
            makeDocSym(payloadSrc, { name: "Version : int", kind: 7, startPattern: /^\s+public int Version\b/, token: "Version" }),
          ],
        }),
      ]),
      [kvCoreUri]: wrapNamespace(kvCoreSrc, "Dst.Core", [
        makeDocSym(kvCoreSrc, {
          name: "KvCore",
          kind: 5,
          startPattern: /^public sealed class KvCore\b/,
          token: "KvCore",
          children: [
            makeDocSym(kvCoreSrc, { name: "Latest : Payload", kind: 7, startPattern: /^\s+public Payload Latest\b/, token: "Latest" }),
            makeDocSym(kvCoreSrc, { name: "KvCore(Payload)", kind: 9, startPattern: /^\s+public KvCore\(/, token: "KvCore" }),
            makeDocSym(kvCoreSrc, { name: "Count() : int", kind: 6, startPattern: /^\s+public int Count\(/, token: "Count" }),
          ],
        }),
      ]),
      [bomUri]: wrapNamespace(bomSrc, "Bom.Ns", [
        makeDocSym(bomSrc, {
          name: "BomType",
          kind: 5,
          startPattern: /^public sealed class BomType\b/,
          token: "BomType",
          children: [
            makeDocSym(bomSrc, { name: "BomMarker : int", kind: 7, startPattern: /^\s+public int BomMarker\b/, token: "BomMarker" }),
          ],
        }),
      ]),
      [nestedNsUri]: wrapNamespace(nestedNsSrc, "Outer.Root", [
        {
          name: "Inner.Leaf",
          kind: 3,
          range: blockRange(nestedNsSrc, /^\s+namespace Inner\.Leaf\b/, closingBraceLine(nestedNsSrc, /^\s+namespace Inner\.Leaf\b/)),
          selectionRange: tokenRange(nestedNsSrc, /^\s+namespace Inner\.Leaf\b/, "Inner.Leaf"),
          children: [
            makeDocSym(nestedNsSrc, {
              name: "NestedNsType",
              kind: 5,
              startPattern: /^\s+public sealed class NestedNsType\b/,
              token: "NestedNsType",
              children: [
                makeDocSym(nestedNsSrc, { name: "DepthMarker : int", kind: 7, startPattern: /^\s+public int DepthMarker\b/, token: "DepthMarker" }),
              ],
            }),
          ],
        },
      ]),
      [boxUri]: wrapNamespace(boxSrc, "Dst.Core", [
        makeDocSym(boxSrc, {
          name: "Box<T>",
          kind: 5,
          startPattern: /^public sealed class Box<T>$/,
          token: "Box",
          children: [
            makeDocSym(boxSrc, { name: "Value : T", kind: 7, startPattern: /^\s+public T Value\b/, token: "Value" }),
            makeDocSym(boxSrc, { name: "Box(T)", kind: 9, startPattern: /^\s+public Box\(/, token: "Box" }),
            makeDocSym(boxSrc, { name: "Map<U>(Func<T, U>, T) : U", kind: 6, startPattern: /^\s+public U Map<U>\(/, token: "Map" }),
          ],
        }),
      ]),
      [resultUri]: wrapNamespace(resultSrc, "Atlas", [
        makeDocSym(resultSrc, {
          name: "Result<T, E>",
          kind: 5,
          startPattern: /^public abstract record Result<T, E>$/,
          token: "Result",
          children: [
            makeDocSym(resultSrc, { name: "Ok", kind: 5, startPattern: /^\s+public sealed record Ok\b/, token: "Ok" }),
            makeDocSym(resultSrc, { name: "Err", kind: 5, startPattern: /^\s+public sealed record Err\b/, token: "Err" }),
          ],
        }),
      ]),
      [coreCompletionUri]: wrapNamespace(coreCompletionSrc, "Dst.Core", [
        makeDocSym(coreCompletionSrc, {
          name: "CoreCompletion",
          kind: 5,
          startPattern: /^public abstract record CoreCompletion\b/,
          token: "CoreCompletion",
          children: [
            makeDocSym(coreCompletionSrc, { name: "Written", kind: 5, startPattern: /^\s+public sealed record Written\b/, token: "Written" }),
            makeDocSym(coreCompletionSrc, { name: "Failed", kind: 5, startPattern: /^\s+public sealed record Failed\b/, token: "Failed" }),
          ],
        }),
      ]),
      [completionUri]: wrapNamespace(completionSrc, "Dst.Core", [
        makeDocSym(completionSrc, {
          name: "Completion",
          kind: 5,
          startPattern: /^public abstract record Completion\b/,
          token: "Completion",
          children: [
            makeDocSym(completionSrc, { name: "Written", kind: 5, startPattern: /^\s+public sealed record Written\b/, token: "Written" }),
          ],
        }),
      ]),
      [coreWidgetUri]: wrapNamespace(coreWidgetSrc, "Dst.Core", [
        makeDocSym(coreWidgetSrc, {
          name: "SharedWidget",
          kind: 5,
          startPattern: /^public sealed class SharedWidget\b/,
          token: "SharedWidget",
          children: [
            makeDocSym(coreWidgetSrc, { name: "CoreId : int", kind: 7, startPattern: /^\s+public int CoreId\b/, token: "CoreId" }),
          ],
        }),
      ]),
      [altWidgetUri]: wrapNamespace(altWidgetSrc, "Dst.Alt", [
        makeDocSym(altWidgetSrc, {
          name: "SharedWidget",
          kind: 5,
          startPattern: /^public sealed class SharedWidget\b/,
          token: "SharedWidget",
          children: [
            makeDocSym(altWidgetSrc, { name: "AltName : string", kind: 7, startPattern: /^\s+public string AltName\b/, token: "AltName" }),
          ],
        }),
      ]),
      [memStorePartAUri]: wrapNamespace(memStorePartASrc, "Dst.Core", [
        makeDocSym(memStorePartASrc, {
          name: "MemStore",
          kind: 5,
          startPattern: /^public partial class MemStore\b/,
          token: "MemStore",
          children: [
            makeDocSym(memStorePartASrc, { name: "Count : int", kind: 7, startPattern: /^\s+public int Count\b/, token: "Count" }),
          ],
        }),
      ]),
      [memStorePartBUri]: wrapNamespace(memStorePartBSrc, "Dst.Core", [
        makeDocSym(memStorePartBSrc, {
          name: "MemStore",
          kind: 5,
          startPattern: /^public partial class MemStore\b/,
          token: "MemStore",
          children: [
            makeDocSym(memStorePartBSrc, { name: "Clear() : void", kind: 6, startPattern: /^\s+public void Clear\(/, token: "Clear" }),
          ],
        }),
      ]),
      [splitAUri]: wrapNamespace(splitASrc, "Dst.Core", [
        makeDocSym(splitASrc, { name: "SplitPartial", kind: 5, startPattern: /^public partial class SplitPartial\b/, token: "SplitPartial" }),
      ]),
      [splitBUri]: wrapNamespace(splitBSrc, "Dst.Alt", [
        makeDocSym(splitBSrc, { name: "SplitPartial", kind: 5, startPattern: /^public partial class SplitPartial\b/, token: "SplitPartial" }),
      ]),
      [mixAUri]: wrapNamespace(mixASrc, "Dst.Core", [
        makeDocSym(mixASrc, { name: "MixPartial", kind: 5, startPattern: /^public partial class MixPartial\b/, token: "MixPartial" }),
      ]),
      [mixBUri]: wrapNamespace(mixBSrc, "Dst.Core", [
        makeDocSym(mixBSrc, { name: "MixPartial", kind: 5, startPattern: /^public class MixPartial\b/, token: "MixPartial" }),
      ]),
      [coreRefusalUri]: wrapNamespace(coreRefusalSrc, "Dst.Core", [
        makeDocSym(coreRefusalSrc, {
          name: "CoreRefusal",
          kind: 10,
          startPattern: /^public enum CoreRefusal\b/,
          token: "CoreRefusal",
          children: [
            makeDocSym(coreRefusalSrc, { name: "Stopped", kind: 22, startPattern: /^\s+Stopped,/, token: "Stopped" }),
            makeDocSym(coreRefusalSrc, { name: "UnknownId", kind: 22, startPattern: /^\s+UnknownId,/, token: "UnknownId" }),
            makeDocSym(coreRefusalSrc, { name: "WrongCompletion", kind: 22, startPattern: /^\s+WrongCompletion,/, token: "WrongCompletion" }),
          ],
        }),
      ]),
      [bclServiceUri]: wrapNamespace(bclServiceSrc, "Dst.Core", [
        makeDocSym(bclServiceSrc, {
          name: "ServiceWithBcl",
          kind: 5,
          startPattern: /^public sealed class ServiceWithBcl\b/,
          token: "ServiceWithBcl",
          children: [
            makeDocSym(bclServiceSrc, { name: "Active : Payload", kind: 7, startPattern: /^\s+public Payload Active\b/, token: "Active" }),
            makeDocSym(bclServiceSrc, { name: "Rng : Random", kind: 7, startPattern: /^\s+public Random Rng\b/, token: "Rng" }),
            makeDocSym(bclServiceSrc, { name: "Buffer : ImmutableArray<byte>", kind: 7, startPattern: /^\s+public ImmutableArray<byte> Buffer\b/, token: "Buffer" }),
            makeDocSym(bclServiceSrc, { name: "Slice : ReadOnlyMemory<byte>", kind: 7, startPattern: /^\s+public ReadOnlyMemory<byte> Slice\b/, token: "Slice" }),
            makeDocSym(bclServiceSrc, { name: "Tags : IReadOnlySet<string>", kind: 7, startPattern: /^\s+public IReadOnlySet<string> Tags\b/, token: "Tags" }),
            makeDocSym(bclServiceSrc, { name: "Handle : IDisposable", kind: 7, startPattern: /^\s+public IDisposable Handle\b/, token: "Handle" }),
            makeDocSym(bclServiceSrc, { name: "MetaRef : ExternalMetaType", kind: 7, startPattern: /^\s+public ExternalMetaType MetaRef\b/, token: "MetaRef" }),
            makeDocSym(bclServiceSrc, { name: "GenRef : SourceGenType", kind: 7, startPattern: /^\s+public SourceGenType GenRef\b/, token: "GenRef" }),
            makeDocSym(bclServiceSrc, { name: "ExtRef : OutsideWsType", kind: 7, startPattern: /^\s+public OutsideWsType ExtRef\b/, token: "ExtRef" }),
            makeDocSym(bclServiceSrc, { name: "SymMetaRef : WsSymMetaType", kind: 7, startPattern: /^\s+public WsSymMetaType SymMetaRef\b/, token: "SymMetaRef" }),
          ],
        }),
      ]),
    };

    const workspaceSymbols = [
      // Multi-TFM duplicates + non-type kind noise for KvCore
      { name: "KvCore", kind: 5, containerName: "in Dst.Core (project Demo (net8.0))", location: { uri: kvCoreUri, range: kvCoreDeclRange } },
      { name: "KvCore", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: kvCoreUri, range: kvCoreDeclRange } },
      { name: "KvCore", kind: 9, containerName: "in KvCore (project Demo (net10.0))", location: { uri: kvCoreUri, range: kvCoreCtorRange } },
      { name: "KvCore", kind: 6, containerName: "in KvCore (project Demo (net10.0))", location: { uri: kvCoreUri, range: kvCoreCtorRange } },
      { name: "KvCore", kind: 7, containerName: "in KvCore (project Demo (net10.0))", location: { uri: kvCoreUri, range: kvCoreCtorRange } },
      { name: "KvCore", kind: 8, containerName: "in KvCore (project Demo (net10.0))", location: { uri: kvCoreUri, range: kvCoreCtorRange } },

      { name: "Payload", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: payloadUri, range: payloadDeclRange } },
      { name: "BomType", kind: 5, containerName: "in Bom.Ns (project Demo (net10.0))", location: { uri: bomUri, range: bomDeclRange } },
      { name: "NestedNsType", kind: 5, containerName: "in Outer.Root.Inner.Leaf (project Demo (net10.0))", location: { uri: nestedNsUri, range: nestedNsDeclRange } },

      // Generic types: Box omits <T> in workspace/symbol (real Roslyn shape), Result keeps <T, E>
      { name: "Box", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: boxUri, range: boxDeclRange } },
      { name: "Result<T, E>", kind: 5, containerName: "in Atlas (project Atlas (net10.0))", location: { uri: resultUri, range: resultDeclRange } },
      { name: "Ok", kind: 5, containerName: "in Result<T, E> (project Atlas (net10.0))", location: { uri: resultUri, range: resultOkRange } },

      // Nested subtypes + multi-TFM dupe + sibling collision on Written
      { name: "CoreCompletion", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: coreCompletionUri, range: coreCompDeclRange } },
      { name: "Written", kind: 5, containerName: "in CoreCompletion (project Demo (net8.0))", location: { uri: coreCompletionUri, range: coreWrittenRange } },
      { name: "Written", kind: 5, containerName: "in CoreCompletion (project Demo (net10.0))", location: { uri: coreCompletionUri, range: coreWrittenRange } },
      { name: "Written", kind: 5, containerName: "in Completion (project Demo (net10.0))", location: { uri: completionUri, range: compWrittenRange } },

      // Namespace collision on SharedWidget
      { name: "SharedWidget", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: coreWidgetUri, range: coreWidgetRange } },
      { name: "SharedWidget", kind: 5, containerName: "in Dst.Alt (project Demo (net10.0))", location: { uri: altWidgetUri, range: altWidgetRange } },

      // Partial class split across 2 files in same namespace (deliberately PartB listed before PartA!)
      { name: "MemStore", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: memStorePartBUri, range: memStoreBRange } },
      { name: "MemStore", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: memStorePartAUri, range: memStoreARange } },

      // Negative partial boundaries
      { name: "SplitPartial", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: splitAUri, range: splitARange } },
      { name: "SplitPartial", kind: 5, containerName: "in Dst.Alt (project Demo (net10.0))", location: { uri: splitBUri, range: splitBRange } },
      { name: "MixPartial", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: mixAUri, range: mixARange } },
      { name: "MixPartial", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: mixBUri, range: mixBRange } },

      // Enum + enum member noise
      { name: "CoreRefusal", kind: 10, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: coreRefusalUri, range: coreRefusalRange } },
      { name: "Stopped", kind: 22, containerName: "in CoreRefusal (project Demo (net10.0))", location: { uri: coreRefusalUri, range: tokenRange(coreRefusalSrc, /^\s+Stopped,/, "Stopped") } },

      // BCL service + metadata-as-source / source-generated workspace symbol fallbacks
      { name: "ServiceWithBcl", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: bclServiceUri, range: bclServiceRange } },
      { name: "WsSymMetaType", kind: 5, containerName: "in ThirdParty", location: { uri: "file:///tmp/fake-roslyn/MetadataAsSource/ThirdParty/WsSymMetaType.cs", range: { start: { line: 0, character: 13 }, end: { line: 0, character: 26 } } } },
      { name: "SourceGenType", kind: 5, containerName: "in Gen", location: { uri: "roslyn-source-generated://0/MyGen/SourceGenType.g.cs", range: { start: { line: 0, character: 13 }, end: { line: 0, character: 26 } } } },
    ];

    const hoverByIdent = {
      Payload: "class Dst.Core.Payload",
      KvCore: "class Dst.Core.KvCore",
      BomType: "class Bom.Ns.BomType",
      NestedNsType: "class Outer.Root.Inner.Leaf.NestedNsType",
      Box: "class Dst.Core.Box<T>",
      Result: "class Atlas.Result<T, E>",
      Ok: "class Atlas.Result<T, E>.Ok",
      CoreCompletion: "class Dst.Core.CoreCompletion",
      Written: "class Dst.Core.CoreCompletion.Written",
      SharedWidget: "class Dst.Core.SharedWidget",
      MemStore: "class Dst.Core.MemStore",
      CoreRefusal: "enum Dst.Core.CoreRefusal",
      ServiceWithBcl: "class Dst.Core.ServiceWithBcl",
    };

    const hoverByLine = {
      [`${coreCompletionUri}:${lineCoreWritten - 1}`]: "class Dst.Core.CoreCompletion.Written",
      [`${completionUri}:${lineCompWritten - 1}`]: "class Dst.Core.Completion.Written",
      [`${coreWidgetUri}:${lineCoreWidget - 1}`]: "class Dst.Core.SharedWidget",
      [`${altWidgetUri}:${lineAltWidget - 1}`]: "class Dst.Alt.SharedWidget",
      [`${resultUri}:${lineResultOk - 1}`]: "class Atlas.Result<T, E>.Ok",
    };

    const definitionsByIdent = {
      Payload: { uri: payloadUri, range: payloadDeclRange },
      Random: { uri: "file:///tmp/fake-roslyn/MetadataAsSource/System.Private.CoreLib/Random.cs", range: { start: { line: 0, character: 13 }, end: { line: 0, character: 19 } } },
      ImmutableArray: { uri: "file:///tmp/fake-roslyn/MetadataAsSource/System.Collections.Immutable/ImmutableArray.cs", range: { start: { line: 0, character: 14 }, end: { line: 0, character: 28 } } },
      ReadOnlyMemory: { uri: "file:///tmp/fake-roslyn/MetadataAsSource/System.Private.CoreLib/ReadOnlyMemory.cs", range: { start: { line: 0, character: 14 }, end: { line: 0, character: 28 } } },
      IReadOnlySet: { uri: "file:///tmp/fake-roslyn/MetadataAsSource/System.Private.CoreLib/IReadOnlySet.cs", range: { start: { line: 0, character: 17 }, end: { line: 0, character: 29 } } },
      IDisposable: { uri: "file:///tmp/fake-roslyn/MetadataAsSource/System.Private.CoreLib/IDisposable.cs", range: { start: { line: 0, character: 17 }, end: { line: 0, character: 28 } } },
      ExternalMetaType: { uri: "file:///tmp/fake-roslyn/MetadataAsSource/ThirdParty/ExternalMetaType.cs", range: { start: { line: 0, character: 13 }, end: { line: 0, character: 29 } } },
      SourceGenType: { uri: "roslyn-source-generated://0/MyGen/SourceGenType.g.cs", range: { start: { line: 0, character: 13 }, end: { line: 0, character: 26 } } },
      OutsideWsType: { uri: outsideUri, range: tokenRange(outsideSrc, /^public sealed class OutsideWsType\b/, "OutsideWsType") },
      // WsSymMetaType intentionally omitted from definitionsByIdent so resolveTypeCursorByName is exercised!
    };

    const binDir = mkTempDir("c84p2-sh-bin-");
    const tracePath = path.join(binDir, "roslyn.jsonl");
    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      tracePath,
      callHierarchyProvider: true,
      workspaceSymbols,
      documentSymbolsByUri,
      hoverByIdent,
      hoverByLine,
      definitionsByIdent,
    });
    sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
    sb.tracePath = tracePath;

    await t.test("1.1 bare KvCore deduplicates multi-TFM & ignores non-type kinds, sets importLine, and preserves text header", async () => {
      const res = await runC80(["shape", "KvCore", "--lang", "csharp", "--wait-ready", "20000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
      assert.strictEqual(res.status, 0, `shape KvCore must exit 0; stdout=${res.stdout} stderr=${res.stderr}`);
      assertValidEnvelope(res, "shape KvCore", "shape");
      assert.strictEqual(res.json.ok, true);
      assert.deepStrictEqual(res.json.meta.warnings, [], "zero-NuGet SDK project must not emit unrestored warnings");

      const r = res.json.result;
      assert.strictEqual(r.typeName, "KvCore");
      assert.strictEqual(r.languageId, "csharp");
      assert.strictEqual(canon(r.definedIn), canon(path.join(sb.ws, "src/Demo/KvCore.cs")));
      assert.strictEqual(r.definedLine, lineKvCore);
      assert.strictEqual(r.importLine, "using Dst.Core;");
      assert.ok(Array.isArray(r.defs) && r.defs.length >= 1, `expected defs for KvCore, got ${JSON.stringify(r)}`);
      assert.ok(r.block.includes("Latest"), `KvCore block must render member Latest:\n${r.block}`);
      assert.ok(
        r.defs.some((d) => d.name === "Payload") || r.block.includes("Version"),
        `KvCore shape should expand workspace collaborator Payload; defs=${JSON.stringify(r.defs)}`
      );

      const textRes = await runC80(["shape", "KvCore", "--lang", "csharp"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(textRes.status, 0, `shape KvCore text must exit 0; stderr=${textRes.stderr}`);
      const firstLine = textRes.stdout.split(/\r?\n/).find((l) => l.trim().length > 0) || "";
      assert.strictEqual(
        firstLine.trim(),
        `${r.typeName} (csharp) in src/Demo/KvCore.cs:${r.definedLine}`,
        `text header must render workspace-relative "\${typeName} (csharp) in src/Demo/KvCore.cs:\${definedLine}"; got ${JSON.stringify(firstLine)}`
      );
    });

    await t.test("1.2 importLine handles UTF-8 BOM file-scoped namespace and nested block namespaces", async () => {
      const bomRes = await runC80(["shape", "BomType", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(bomRes.status, 0, `shape BomType failed: ${bomRes.stdout} ${bomRes.stderr}`);
      assertValidEnvelope(bomRes, "shape BomType", "shape");
      assert.strictEqual(bomRes.json.result.importLine, "using Bom.Ns;");

      const nestedRes = await runC80(["shape", "NestedNsType", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(nestedRes.status, 0, `shape NestedNsType failed: ${nestedRes.stdout} ${nestedRes.stderr}`);
      assertValidEnvelope(nestedRes, "shape NestedNsType", "shape");
      assert.strictEqual(nestedRes.json.result.importLine, "using Outer.Root.Inner.Leaf;");
    });

    await t.test("1.3 generic Box matches Box<T> and Result matches Result<T, E>", async () => {
      const boxRes = await runC80(["shape", "Box", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(boxRes.status, 0, `shape Box failed: ${boxRes.stdout} ${boxRes.stderr}`);
      assertValidEnvelope(boxRes, "shape Box", "shape");
      const br = boxRes.json.result;
      assert.strictEqual(canon(br.definedIn), canon(path.join(sb.ws, "src/Demo/Box.cs")));
      assert.strictEqual(br.definedLine, lineBox);
      assert.strictEqual(br.importLine, "using Dst.Core;");
      assert.ok(br.defs.length >= 1, `Box must produce non-empty defs: ${JSON.stringify(br)}`);
      assert.ok(br.block.includes("Value") || br.block.includes("Map"), `Box block missing members:\n${br.block}`);

      const resRes = await runC80(["shape", "Result", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(resRes.status, 0, `shape Result failed: ${resRes.stdout} ${resRes.stderr}`);
      assertValidEnvelope(resRes, "shape Result", "shape");
      assert.strictEqual(canon(resRes.json.result.definedIn), canon(path.join(sb.ws, "src/Demo/Result.cs")));
      assert.strictEqual(resRes.json.result.definedLine, lineResult);
      assert.strictEqual(resRes.json.result.importLine, "using Atlas;");
    });

    await t.test("1.4 nested CoreCompletion.Written and generic-outer Result.Ok resolve via Roslyn containerName parsing", async () => {
      const cwRes = await runC80(["shape", "CoreCompletion.Written", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(cwRes.status, 0, `shape CoreCompletion.Written failed: ${cwRes.stdout} ${cwRes.stderr}`);
      assertValidEnvelope(cwRes, "shape CoreCompletion.Written", "shape");
      const cwr = cwRes.json.result;
      assert.strictEqual(canon(cwr.definedIn), canon(path.join(sb.ws, "src/Demo/CoreCompletion.cs")));
      assert.strictEqual(cwr.definedLine, lineCoreWritten);
      assert.strictEqual(cwr.importLine, "using Dst.Core;");
      assert.ok(cwr.defs.length >= 1, `CoreCompletion.Written must produce non-empty defs: ${JSON.stringify(cwr)}`);
      assert.ok(
        cwr.block.includes("Written") && cwr.block.includes("Bytes"),
        `CoreCompletion.Written block must render Written(int Bytes):\n${cwr.block}`
      );

      const roRes = await runC80(["shape", "Result.Ok", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(roRes.status, 0, `shape Result.Ok failed: ${roRes.stdout} ${roRes.stderr}`);
      assertValidEnvelope(roRes, "shape Result.Ok", "shape");
      const ror = roRes.json.result;
      assert.strictEqual(canon(ror.definedIn), canon(path.join(sb.ws, "src/Demo/Result.cs")));
      assert.strictEqual(ror.definedLine, lineResultOk);
      assert.strictEqual(ror.importLine, "using Atlas;");
      assert.ok(ror.defs.length >= 1 && ror.block.includes("Ok"), `Result.Ok must render Ok:\n${ror.block}`);
    });

    await t.test("1.5 outer record CoreCompletion renders nested subtype signatures (Written, Failed) within --budget", async () => {
      const res = await runC80(["shape", "CoreCompletion", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(res.status, 0, `shape CoreCompletion failed: ${res.stdout} ${res.stderr}`);
      assertValidEnvelope(res, "shape CoreCompletion", "shape");
      const r = res.json.result;
      assert.ok(r.block.includes("Written"), `CoreCompletion shape must render nested subtype Written:\n${r.block}`);
      assert.ok(r.block.includes("Failed"), `CoreCompletion shape must render nested subtype Failed:\n${r.block}`);
      assert.ok(r.block.includes("Bytes"), `CoreCompletion shape must include Written signature detail Bytes:\n${r.block}`);
      assert.ok(r.block.includes("Reason"), `CoreCompletion shape must include Failed signature detail Reason:\n${r.block}`);
    });

    await t.test("1.6 true collisions refuse ambiguous-symbol with container-qualified candidate labels; --file & namespace qualify cleanly", async () => {
      // Collision on bare nested type Written across CoreCompletion vs Completion
      const ambigWritten = await runC80(["shape", "Written", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assertRefusal(ambigWritten, "shape Written ambiguous", "shape", "ambiguous-symbol");
      const writtenCands = assertAmbiguousCandidates(ambigWritten.json, "shape Written ambiguous");
      const labels = writtenCands.map((c) => c.label);
      assert.ok(
        writtenCands.some(
          (c) =>
            canon(c.file) === canon(path.join(sb.ws, "src/Demo/CoreCompletion.cs")) &&
            c.line === lineCoreWritten &&
            typeof c.label === "string" &&
            c.label.includes("CoreCompletion.Written")
        ),
        `Written candidates must include CoreCompletion.Written label; got ${JSON.stringify(writtenCands)}`
      );
      assert.ok(
        writtenCands.some(
          (c) =>
            canon(c.file) === canon(path.join(sb.ws, "src/Demo/Completion.cs")) &&
            c.line === lineCompWritten &&
            typeof c.label === "string" &&
            c.label.includes("Completion.Written") &&
            !c.label.includes("CoreCompletion.Written")
        ),
        `Written candidates must include Completion.Written label; got ${JSON.stringify(writtenCands)} (labels=${JSON.stringify(labels)})`
      );

      // --file disambiguates Written cleanly
      const disambigFile = await runC80(
        ["shape", "Written", "--file", "src/Demo/CoreCompletion.cs", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
      );
      assert.strictEqual(disambigFile.status, 0, `shape Written --file failed: ${disambigFile.stdout} ${disambigFile.stderr}`);
      assertValidEnvelope(disambigFile, "shape Written --file", "shape");
      assert.strictEqual(canon(disambigFile.json.result.definedIn), canon(path.join(sb.ws, "src/Demo/CoreCompletion.cs")));
      assert.strictEqual(disambigFile.json.result.definedLine, lineCoreWritten);

      // Collision across namespaces on SharedWidget, disambiguated by namespace-qualified query
      const ambigWidget = await runC80(["shape", "SharedWidget", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assertRefusal(ambigWidget, "shape SharedWidget ambiguous", "shape", "ambiguous-symbol");
      assertAmbiguousCandidates(ambigWidget.json, "shape SharedWidget ambiguous");

      const nsCore = await runC80(["shape", "Dst.Core.SharedWidget", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(nsCore.status, 0, `shape Dst.Core.SharedWidget failed: ${nsCore.stdout}`);
      assert.strictEqual(canon(nsCore.json.result.definedIn), canon(path.join(sb.ws, "src/Demo/CoreWidget.cs")));
      assert.strictEqual(nsCore.json.result.importLine, "using Dst.Core;");

      const nsAlt = await runC80(["shape", "Dst.Alt.SharedWidget", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(nsAlt.status, 0, `shape Dst.Alt.SharedWidget failed: ${nsAlt.stdout}`);
      assert.strictEqual(canon(nsAlt.json.result.definedIn), canon(path.join(sb.ws, "src/Demo/AltWidget.cs")));
      assert.strictEqual(nsAlt.json.result.importLine, "using Dst.Alt;");

      // Namespace-qualified KvCore
      const nsKv = await runC80(["shape", "Dst.Core.KvCore", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(nsKv.status, 0, `shape Dst.Core.KvCore failed: ${nsKv.stdout}`);
      assert.strictEqual(canon(nsKv.json.result.definedIn), canon(path.join(sb.ws, "src/Demo/KvCore.cs")));
      assert.strictEqual(nsKv.json.result.definedLine, lineKvCore);
    });

    await t.test("1.7 partial types in same namespace resolve deterministically without false ambiguity; cross-namespace or mixed partial/non-partial still refuse", async () => {
      // Default without --file picks deterministic canonical path order (PartA < PartB even though workspace/symbol listed PartB first)
      const partDefault = await runC80(["shape", "MemStore", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(partDefault.status, 0, `partial MemStore must NOT refuse ambiguous-symbol; stdout=${partDefault.stdout} stderr=${partDefault.stderr}`);
      assertValidEnvelope(partDefault, "shape MemStore partial", "shape");
      assert.strictEqual(canon(partDefault.json.result.definedIn), canon(path.join(sb.ws, "src/Demo/MemStore.PartA.cs")));
      assert.strictEqual(partDefault.json.result.definedLine, lineMemStoreA);

      // --file selects matching partial file deterministically
      const partFile = await runC80(["shape", "MemStore", "--file", "src/Demo/MemStore.PartB.cs", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(partFile.status, 0, `partial MemStore --file PartB failed: ${partFile.stdout}`);
      assert.strictEqual(canon(partFile.json.result.definedIn), canon(path.join(sb.ws, "src/Demo/MemStore.PartB.cs")));
      assert.strictEqual(partFile.json.result.definedLine, lineMemStoreB);

      // Partials in DIFFERENT namespaces are distinct types -> MUST refuse ambiguous-symbol
      const diffNsPartial = await runC80(["shape", "SplitPartial", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assertRefusal(diffNsPartial, "shape SplitPartial cross-namespace", "shape", "ambiguous-symbol");

      // One partial + one non-partial in same namespace -> MUST refuse ambiguous-symbol
      const mixedPartial = await runC80(["shape", "MixPartial", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assertRefusal(mixedPartial, "shape MixPartial mixed", "shape", "ambiguous-symbol");
    });

    await t.test("1.8 C# enum CoreRefusal renders enum variants (Stopped, UnknownId, WrongCompletion) inside def", async () => {
      const res = await runC80(["shape", "CoreRefusal", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(res.status, 0, `shape CoreRefusal failed: ${res.stdout} ${res.stderr}`);
      assertValidEnvelope(res, "shape CoreRefusal", "shape");
      const r = res.json.result;
      assert.strictEqual(canon(r.definedIn), canon(path.join(sb.ws, "src/Demo/CoreRefusal.cs")));
      assert.strictEqual(r.definedLine, lineCoreRefusal);
      assert.strictEqual(r.importLine, "using Dst.Core;");
      const enumDef = r.defs.find((d) => d.name === "CoreRefusal");
      assert.ok(enumDef, `CoreRefusal missing from defs: ${JSON.stringify(r.defs)}`);
      for (const variant of ["Stopped", "UnknownId", "WrongCompletion"]) {
        assert.ok(
          enumDef.def.includes(variant),
          `enum CoreRefusal def must render variant ${variant} (not stripped by isCallableMethodLine); got:\n${enumDef.def}`
        );
        assert.ok(
          r.block.includes(variant),
          `enum CoreRefusal block must render variant ${variant}; got:\n${r.block}`
        );
      }
    });

    await t.test("1.9 BCL, /MetadataAsSource/, roslyn-source-generated://, and outside-projectRoot types skip without polluting dropped or droppedBy", async () => {
      const res = await runC80(["shape", "ServiceWithBcl", "--lang", "csharp", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(res.status, 0, `shape ServiceWithBcl failed: ${res.stdout} ${res.stderr}`);
      assertValidEnvelope(res, "shape ServiceWithBcl", "shape");
      const r = res.json.result;
      const defNames = new Set(r.defs.map((d) => d.name));
      assert.ok(defNames.has("ServiceWithBcl"), `ServiceWithBcl missing from defs: ${JSON.stringify([...defNames])}`);
      assert.ok(
        defNames.has("Payload"),
        `workspace collaborator Payload must still expand; defs=${JSON.stringify([...defNames])}`
      );

      const skippedExternalTypes = [
        "Random",
        "ImmutableArray",
        "ReadOnlyMemory",
        "IReadOnlySet",
        "IDisposable",
        "ExternalMetaType",
        "SourceGenType",
        "OutsideWsType",
        "WsSymMetaType",
      ];
      const droppedNames = new Set(r.dropped || []);
      const droppedByNames = new Set((r.droppedBy || []).map((x) => x.name));
      for (const name of skippedExternalTypes) {
        assert.ok(
          !defNames.has(name),
          `non-workspace/BCL type ${name} must NOT be expanded in defs; got ${JSON.stringify([...defNames])}`
        );
        assert.ok(
          !droppedNames.has(name),
          `non-workspace/BCL type ${name} must NOT pollute result.dropped; got ${JSON.stringify(r.dropped)}`
        );
        assert.ok(
          !droppedByNames.has(name),
          `non-workspace/BCL type ${name} must NOT pollute result.droppedBy; got ${JSON.stringify(r.droppedBy)}`
        );
      }
      assertNoLeakedTokens(r.block, ["SecretExternalField"], "ServiceWithBcl shape block");
    });

    await t.test("1.10 batch mode runs multiple C# types independently and isolates misses", async () => {
      const batchJson = await runC80(
        ["shape", "KvCore", "NoSuchType", "CoreRefusal", "--lang", "csharp", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
      );
      assert.strictEqual(batchJson.status, 0, `batch shape must exit 0 on partial success; stdout=${batchJson.stdout}`);
      assertValidEnvelope(batchJson, "shape batch csharp", "shape");
      assert.strictEqual(batchJson.json.ok, true);
      assert.strictEqual(batchJson.json.result?.batch, true);
      const items = batchJson.json.result?.results;
      assert.ok(Array.isArray(items) && items.length === 3, `expected 3 batch results, got ${JSON.stringify(items)}`);
      assert.strictEqual(items[0].typeName, "KvCore");
      assert.strictEqual(items[0].ok, true);
      assert.strictEqual(items[1].typeName, "NoSuchType");
      assert.strictEqual(items[1].ok, false);
      assert.strictEqual(items[1].error?.code, "not-found");
      assert.strictEqual(items[2].typeName, "CoreRefusal");
      assert.strictEqual(items[2].ok, true);
      assert.ok(items[2].result.block.includes("WrongCompletion"));

      const batchText = await runC80(
        ["shape", "KvCore", "NoSuchType", "CoreRefusal", "--lang", "csharp"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
      );
      assert.strictEqual(batchText.status, 0);
      assert.strictEqual(batchText.stdout.split("\n---\n").length, 3, `expected 3 text batch sections:\n${batchText.stdout}`);
    });
  });
});

// ===========================================================================
// Fixture builder shared by Suites 2, 3, 4, 5 (outline, body, callers, pack)
// ===========================================================================

function buildRichCSharpFixture(ws, outsideDir) {
  const slnText = [
    "Microsoft Visual Studio Solution File, Format Version 12.00",
    'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Demo", "src\\Demo\\Demo.csproj", "{22222222-2222-2222-2222-222222222222}"',
    "EndProject",
    "",
  ].join("\n");

  const csprojText = [
    '<Project Sdk="Microsoft.NET.Sdk">',
    "  <PropertyGroup>",
    "    <TargetFrameworks>net8.0;net10.0</TargetFrameworks>",
    "  </PropertyGroup>",
    "</Project>",
    "",
  ].join("\n");

  const longXmlDoc =
    "Summarize an intentionally verbose C# XML documentation comment that easily exceeds two hundred and forty characters " +
    "so the blind oracle proves outline trims the single-line summary cleanly to at most two hundred and forty characters " +
    "without leaking raw tags or line breaks.";
  assert.ok(longXmlDoc.length > 240, "fixture bug: longXmlDoc must exceed 240 chars");

  const payloadSrc = [
    "namespace Dst.Core;",
    "",
    "public sealed class Payload",
    "{",
    "    public string Key { get; }",
    "    public int Sequence { get; }",
    "}",
    "",
  ].join("\n");

  const typesSrc = [
    "namespace Dst.Core;",
    "",
    "using System;",
    "using System.Collections.Generic;",
    "",
    "/// <summary>",
    '/// <para>Stores keyed entries and surfaces <see cref="CoreRefusal"/> on conflict.</para>',
    "/// <para>Second XML paragraph must never leak into outline doc.</para>",
    "/// </summary>",
    "public sealed class MemStore",
    "{",
    "    private readonly List<int> _items = new();",
    "",
    "    public MemStore(int capacity)",
    "    {",
    '        var ctorSentinel = "BODY_SENTINEL_CS_CTOR";',
    "        _items.Capacity = capacity;",
    "    }",
    "",
    "    public int Count => _items.Count;",
    "",
    "    public int Double(int x) => x * 2;",
    "",
    "    public int Apply(Func<int, int> fn) => fn(42);",
    "",
    "    protected virtual void OnFlush()",
    "    {",
    '        var flushSentinel = "BODY_SENTINEL_CS_FLUSH";',
    "    }",
    "",
    "    protected internal int Tag() => 7;",
    "",
    "    internal void ResetInternal()",
    "    {",
    "        _items.Clear();",
    "    }",
    "",
    "    private protected void SecretHook()",
    "    {",
    "    }",
    "",
    "    private void HelperPrivate()",
    "    {",
    "    }",
    "",
    "    public int Process(int value)",
    "    {",
    '        var intOverloadSentinel = "OVERLOAD_INT_SENTINEL";',
    "        return value + 101;",
    "    }",
    "",
    "    public int Process(string text)",
    "    {",
    '        var strOverloadSentinel = "OVERLOAD_STR_SENTINEL";',
    "        return text.Length + 202;",
    "    }",
    "",
    "    public int Parse(System.ReadOnlySpan<byte> buffer)",
    "    {",
    '        var spanSentinel = "OVERLOAD_SPAN_SENTINEL";',
    "        return buffer.Length;",
    "    }",
    "",
    "    public int Parse(string raw)",
    "    {",
    '        var rawSentinel = "OVERLOAD_RAW_SENTINEL";',
    "        return raw.Length;",
    "    }",
    "}",
    "",
    `/// <summary>${longXmlDoc}</summary>`,
    "public sealed class Box<T>",
    "{",
    "    public T Value { get; }",
    "",
    "    public U Map<U>(Func<T, U> f, T seed)",
    "    {",
    '        var mapSentinel = "BODY_SENTINEL_CS_MAP";',
    "        return f(seed);",
    "    }",
    "}",
    "",
    "public abstract record CoreCompletion",
    "{",
    "    public sealed record Written(int Bytes) : CoreCompletion;",
    "}",
    "",
    "public static class LogCodec",
    "{",
    "    /// <summary>",
    '    /// Encode a payload frame with <see cref="CoreRefusal"/> tagging.',
    "    /// </summary>",
    '    [Obsolete("legacy")]',
    '    [CustomTag("v1")]',
    "    public static byte[] Encode(string msg)",
    "    {",
    '        var encodeSentinel = "BODY_SENTINEL_CS_ENCODE";',
    "        return System.Text.Encoding.UTF8.GetBytes(msg);",
    "    }",
    "",
    "    /* Block doc comment above attribute. */",
    '    [CustomTag("block-doc")]',
    "    public static int UnusedHelper(int n)",
    "    {",
    "        return n + 1;",
    "    }",
    "",
    "    // Line comment above attribute.",
    '    [CustomTag("line-doc")]',
    "    public static int EmptyPrepareTarget(int n)",
    "    {",
    "        return n + 2;",
    "    }",
    "}",
    "",
    "public interface IStore",
    "{",
    "    int Get(string key);",
    "}",
    "",
    "public enum CoreRefusal",
    "{",
    "    Stopped,",
    "    UnknownId,",
    "    WrongCompletion,",
    "}",
    "",
    "internal class InternalHelper",
    "{",
    "    public void Ping() {}",
    "}",
    "",
    "class ImplicitInternalType",
    "{",
    "    public int Id { get; }",
    "}",
    "",
    "file class FileScopedClass { public void Run() {} }",
    "file struct FileScopedStruct { public int X; }",
    "file record FileScopedRecord(int Id);",
    "file interface IFileScoped { void Go(); }",
    "file enum FileScopedEnum { Alpha, Beta }",
    "",
  ].join("\n");

  const itemSrc = [
    "namespace Dst.Core;",
    "",
    "public record Item(int Id, string Name);",
    "",
  ].join("\n");

  const nestedNsOutlineSrc = [
    "namespace Outer.Root",
    "{",
    "    namespace Inner.Leaf",
    "    {",
    "        public sealed class DeepWidget",
    "        {",
    "            public int Ping() => 9;",
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");

  const globalUsingsSrc = [
    "global using static Dst.Core.LogCodec;",
    "",
  ].join("\n");

  const driverSrc = [
    "namespace Dst.Core;",
    "",
    "using Encode = Dst.Core.LogCodec;",
    "using System;",
    "",
    "public static class Driver",
    "{",
    "    public static CoreRefusal Submit(Payload payload, MemStore store)",
    "    {",
    "        var rng = new Random(1);",
    "        var raw = LogCodec.Encode(payload.Key);",
    "        var doubled = store.Double(raw.Length + rng.Next(1));",
    "        var count = store.Count;",
    "        var pInt = store.Process(doubled + count);",
    '        var pStr = store.Process("ok");',
    "        var fresh = new MemStore(pInt + pStr);",
    "        var boxed = new Box<int>().Map(x => x + 1, fresh.Count);",
    "        return boxed > 0 ? CoreRefusal.Stopped : CoreRefusal.UnknownId;",
    "    }",
    "",
    "    public static int Run()",
    "    {",
    "        var store = new MemStore(4);",
    "        var r = Submit(new Payload(), store);",
    "        return (int)r;",
    "    }",
    "}",
    "",
  ].join("\n");

  const workerSrc = [
    "namespace Dst.Core;",
    "",
    "public static class Worker",
    "{",
    "    public static byte[] Flush(string text)",
    "    {",
    "        return LogCodec.Encode(text);",
    "    }",
    "}",
    "",
  ].join("\n");

  const externalConsumerPath = path.join(outsideDir, "ExternalConsumer.cs");
  const externalConsumerSrc = [
    "namespace External.Pkg;",
    "public static class ExternalConsumer",
    "{",
    '    public static byte[] Call() => Dst.Core.LogCodec.Encode("external");',
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(externalConsumerPath, externalConsumerSrc, "utf8");

  writeFiles(ws, {
    "Demo.sln": slnText,
    "src/Demo/Demo.csproj": csprojText,
    "src/Demo/Payload.cs": payloadSrc,
    "src/Demo/Types.cs": typesSrc,
    "src/Demo/Item.cs": itemSrc,
    "src/Demo/NestedNsOutline.cs": nestedNsOutlineSrc,
    "src/Demo/GlobalUsings.cs": globalUsingsSrc,
    "src/Demo/Driver.cs": driverSrc,
    "src/Demo/Worker.cs": workerSrc,
  });

  const uriFor = (rel) => pathToFileURL(path.join(ws, rel)).href;
  const payloadUri = uriFor("src/Demo/Payload.cs");
  const typesUri = uriFor("src/Demo/Types.cs");
  const itemUri = uriFor("src/Demo/Item.cs");
  const nestedNsUri = uriFor("src/Demo/NestedNsOutline.cs");
  const globalUsingsUri = uriFor("src/Demo/GlobalUsings.cs");
  const driverUri = uriFor("src/Demo/Driver.cs");
  const workerUri = uriFor("src/Demo/Worker.cs");
  const externalUri = pathToFileURL(externalConsumerPath).href;

  const lines = {
    memStore: lineOf(typesSrc, /^public sealed class MemStore\b/),
    itemsField: lineOf(typesSrc, /^\s+private readonly List<int> _items\b/),
    ctor: lineOf(typesSrc, /^\s+public MemStore\(int capacity\)/),
    count: lineOf(typesSrc, /^\s+public int Count =>/),
    doubleMethod: lineOf(typesSrc, /^\s+public int Double\(int x\) =>/),
    applyMethod: lineOf(typesSrc, /^\s+public int Apply\(/),
    onFlush: lineOf(typesSrc, /^\s+protected virtual void OnFlush\(/),
    tag: lineOf(typesSrc, /^\s+protected internal int Tag\(/),
    resetInternal: lineOf(typesSrc, /^\s+internal void ResetInternal\(/),
    secretHook: lineOf(typesSrc, /^\s+private protected void SecretHook\(/),
    helperPrivate: lineOf(typesSrc, /^\s+private void HelperPrivate\(/),
    processInt: lineOf(typesSrc, /^\s+public int Process\(int value\)/),
    processStr: lineOf(typesSrc, /^\s+public int Process\(string text\)/),
    parseSpan: lineOf(typesSrc, /^\s+public int Parse\(System\.ReadOnlySpan<byte> buffer\)/),
    parseRaw: lineOf(typesSrc, /^\s+public int Parse\(string raw\)/),
    box: lineOf(typesSrc, /^public sealed class Box<T>$/),
    boxMap: lineOf(typesSrc, /^\s+public U Map<U>\(/),
    coreCompletion: lineOf(typesSrc, /^public abstract record CoreCompletion\b/),
    coreWritten: lineOf(typesSrc, /^\s+public sealed record Written\b/),
    encodeDocStart: lineOf(typesSrc, /^\s+\/\/\/ <summary>$/),
    encodeAttrStart: lineOf(typesSrc, /^\s+\[Obsolete\("legacy"\)\]/),
    encodeDef: lineOf(typesSrc, /^\s+public static byte\[\] Encode\(/),
    encodeBody: lineOf(typesSrc, /BODY_SENTINEL_CS_ENCODE/),
    unusedDocStart: lineOf(typesSrc, /^\s+\/\* Block doc comment/),
    unusedAttrStart: lineOf(typesSrc, /^\s+\[CustomTag\("block-doc"\)\]/),
    unusedDef: lineOf(typesSrc, /^\s+public static int UnusedHelper\(/),
    emptyPrepDocStart: lineOf(typesSrc, /^\s+\/\/ Line comment above attribute/),
    emptyPrepAttrStart: lineOf(typesSrc, /^\s+\[CustomTag\("line-doc"\)\]/),
    emptyPrepDef: lineOf(typesSrc, /^\s+public static int EmptyPrepareTarget\(/),
    iStore: lineOf(typesSrc, /^public interface IStore\b/),
    coreRefusal: lineOf(typesSrc, /^public enum CoreRefusal\b/),
    itemRecord: lineOf(itemSrc, /^public record Item\(/),
    driverSubmit: lineOf(driverSrc, /^\s+public static CoreRefusal Submit\(/),
    driverRun: lineOf(driverSrc, /^\s+public static int Run\(/),
    driverEncodeCall: lineOf(driverSrc, /var raw = LogCodec\.Encode/),
    driverDoubleCall: lineOf(driverSrc, /var doubled = store\.Double/),
    driverCountUse: lineOf(driverSrc, /var count = store\.Count/),
    driverProcessIntCall: lineOf(driverSrc, /var pInt = store\.Process/),
    driverProcessStrCall: lineOf(driverSrc, /var pStr = store\.Process/),
    driverCtorCall: lineOf(driverSrc, /var fresh = new MemStore/),
    driverMapCall: lineOf(driverSrc, /var boxed = new Box<int>\(\)\.Map/),
    driverUsingLine: lineOf(driverSrc, /^using Encode = Dst\.Core\.LogCodec;/),
    driverSubmitCallInRun: lineOf(driverSrc, /var r = Submit\(/),
    workerFlush: lineOf(workerSrc, /^\s+public static byte\[\] Flush\(/),
    workerEncodeCall: lineOf(workerSrc, /return LogCodec\.Encode\(text\);/),
    globalUsingLine: lineOf(globalUsingsSrc, /^global using static Dst\.Core\.LogCodec;/),
    externalEncodeCall: lineOf(externalConsumerSrc, /Dst\.Core\.LogCodec\.Encode/),
  };

  // Fix encodeDocStart uniquely (there is also MemStore's /// <summary> earlier in the file!)
  lines.encodeDocStart = lines.encodeAttrStart - 3;
  assert.strictEqual(
    typesSrc.split("\n")[lines.encodeDocStart - 1].trim(),
    "/// <summary>",
    "fixture bug: encodeDocStart must point to Encode's /// <summary>"
  );

  const documentSymbolsByUri = {
    [payloadUri]: wrapNamespace(payloadSrc, "Dst.Core", [
      makeDocSym(payloadSrc, {
        name: "Payload",
        kind: 5,
        startPattern: /^public sealed class Payload\b/,
        token: "Payload",
        children: [
          makeDocSym(payloadSrc, { name: "Key : string", kind: 7, startPattern: /^\s+public string Key\b/, token: "Key" }),
          makeDocSym(payloadSrc, { name: "Sequence : int", kind: 7, startPattern: /^\s+public int Sequence\b/, token: "Sequence" }),
        ],
      }),
    ]),
    [typesUri]: wrapNamespace(typesSrc, "Dst.Core", [
      makeDocSym(typesSrc, {
        name: "MemStore",
        kind: 5,
        startPattern: /^public sealed class MemStore\b/,
        token: "MemStore",
        children: [
          makeDocSym(typesSrc, { name: "_items : List<int>", kind: 8, startPattern: /^\s+private readonly List<int> _items\b/, token: "_items" }),
          makeDocSym(typesSrc, { name: "MemStore(int)", kind: 9, startPattern: /^\s+public MemStore\(int capacity\)/, token: "MemStore" }),
          makeDocSym(typesSrc, { name: "Count : int", kind: 7, startPattern: /^\s+public int Count =>/, token: "Count" }),
          makeDocSym(typesSrc, { name: "Double(int) : int", kind: 6, startPattern: /^\s+public int Double\(int x\) =>/, token: "Double" }),
          makeDocSym(typesSrc, { name: "Apply(Func<int, int>) : int", kind: 6, startPattern: /^\s+public int Apply\(/, token: "Apply" }),
          makeDocSym(typesSrc, { name: "OnFlush() : void", kind: 6, startPattern: /^\s+protected virtual void OnFlush\(/, token: "OnFlush" }),
          makeDocSym(typesSrc, { name: "Tag() : int", kind: 6, startPattern: /^\s+protected internal int Tag\(/, token: "Tag" }),
          makeDocSym(typesSrc, { name: "ResetInternal() : void", kind: 6, startPattern: /^\s+internal void ResetInternal\(/, token: "ResetInternal" }),
          makeDocSym(typesSrc, { name: "SecretHook() : void", kind: 6, startPattern: /^\s+private protected void SecretHook\(/, token: "SecretHook" }),
          makeDocSym(typesSrc, { name: "HelperPrivate() : void", kind: 6, startPattern: /^\s+private void HelperPrivate\(/, token: "HelperPrivate" }),
          makeDocSym(typesSrc, { name: "Process(int) : int", kind: 6, startPattern: /^\s+public int Process\(int value\)/, token: "Process" }),
          makeDocSym(typesSrc, { name: "Process(string) : int", kind: 6, startPattern: /^\s+public int Process\(string text\)/, token: "Process" }),
          makeDocSym(typesSrc, { name: "Parse(System.ReadOnlySpan<byte>) : int", kind: 6, startPattern: /^\s+public int Parse\(System\.ReadOnlySpan<byte> buffer\)/, token: "Parse" }),
          makeDocSym(typesSrc, { name: "Parse(string) : int", kind: 6, startPattern: /^\s+public int Parse\(string raw\)/, token: "Parse" }),
        ],
      }),
      makeDocSym(typesSrc, {
        name: "Box<T>",
        kind: 5,
        startPattern: /^public sealed class Box<T>$/,
        token: "Box",
        children: [
          makeDocSym(typesSrc, { name: "Value : T", kind: 7, startPattern: /^\s+public T Value\b/, token: "Value" }),
          makeDocSym(typesSrc, { name: "Map<U>(Func<T, U>, T) : U", kind: 6, startPattern: /^\s+public U Map<U>\(/, token: "Map" }),
        ],
      }),
      makeDocSym(typesSrc, {
        name: "CoreCompletion",
        kind: 5,
        startPattern: /^public abstract record CoreCompletion\b/,
        token: "CoreCompletion",
        children: [
          makeDocSym(typesSrc, { name: "Written", kind: 5, startPattern: /^\s+public sealed record Written\b/, token: "Written" }),
        ],
      }),
      makeDocSym(typesSrc, {
        name: "LogCodec",
        kind: 5,
        startPattern: /^public static class LogCodec\b/,
        token: "LogCodec",
        children: [
          makeDocSym(typesSrc, { name: "Encode(string) : byte[]", kind: 6, startPattern: /^\s+public static byte\[\] Encode\(/, token: "Encode" }),
          makeDocSym(typesSrc, { name: "UnusedHelper(int) : int", kind: 6, startPattern: /^\s+public static int UnusedHelper\(/, token: "UnusedHelper" }),
          makeDocSym(typesSrc, { name: "EmptyPrepareTarget(int) : int", kind: 6, startPattern: /^\s+public static int EmptyPrepareTarget\(/, token: "EmptyPrepareTarget" }),
        ],
      }),
      makeDocSym(typesSrc, {
        name: "IStore",
        kind: 11,
        startPattern: /^public interface IStore\b/,
        token: "IStore",
        children: [
          makeDocSym(typesSrc, { name: "Get(string) : int", kind: 6, startPattern: /^\s+int Get\(string key\);/, token: "Get" }),
        ],
      }),
      makeDocSym(typesSrc, {
        name: "CoreRefusal",
        kind: 10,
        startPattern: /^public enum CoreRefusal\b/,
        token: "CoreRefusal",
        children: [
          makeDocSym(typesSrc, { name: "Stopped", kind: 22, startPattern: /^\s+Stopped,/, token: "Stopped" }),
          makeDocSym(typesSrc, { name: "UnknownId", kind: 22, startPattern: /^\s+UnknownId,/, token: "UnknownId" }),
          makeDocSym(typesSrc, { name: "WrongCompletion", kind: 22, startPattern: /^\s+WrongCompletion,/, token: "WrongCompletion" }),
        ],
      }),
      makeDocSym(typesSrc, {
        name: "InternalHelper",
        kind: 5,
        startPattern: /^internal class InternalHelper\b/,
        token: "InternalHelper",
        children: [
          makeDocSym(typesSrc, { name: "Ping() : void", kind: 6, startPattern: /^\s+public void Ping\(/, token: "Ping" }),
        ],
      }),
      makeDocSym(typesSrc, {
        name: "ImplicitInternalType",
        kind: 5,
        startPattern: /^class ImplicitInternalType\b/,
        token: "ImplicitInternalType",
        children: [
          makeDocSym(typesSrc, { name: "Id : int", kind: 7, startPattern: /^\s+public int Id\b/, token: "Id" }),
        ],
      }),
      makeDocSym(typesSrc, { name: "FileScopedClass", kind: 5, startPattern: /^file class FileScopedClass\b/, token: "FileScopedClass" }),
      makeDocSym(typesSrc, { name: "FileScopedStruct", kind: 23, startPattern: /^file struct FileScopedStruct\b/, token: "FileScopedStruct" }),
      makeDocSym(typesSrc, { name: "FileScopedRecord", kind: 5, startPattern: /^file record FileScopedRecord\b/, token: "FileScopedRecord" }),
      makeDocSym(typesSrc, { name: "IFileScoped", kind: 11, startPattern: /^file interface IFileScoped\b/, token: "IFileScoped" }),
      makeDocSym(typesSrc, { name: "FileScopedEnum", kind: 10, startPattern: /^file enum FileScopedEnum\b/, token: "FileScopedEnum" }),
    ]),
    [itemUri]: wrapNamespace(itemSrc, "Dst.Core", [
      makeDocSym(itemSrc, {
        name: "Item",
        kind: 5,
        startPattern: /^public record Item\(/,
        token: "Item",
        children: [
          makeDocSym(itemSrc, { name: "Item(int, string)", kind: 9, startPattern: /^public record Item\(/, token: "Item" }),
        ],
      }),
    ]),
    [nestedNsUri]: wrapNamespace(nestedNsOutlineSrc, "Outer.Root", [
      {
        name: "Inner.Leaf",
        kind: 3,
        range: blockRange(nestedNsOutlineSrc, /^\s+namespace Inner\.Leaf\b/, closingBraceLine(nestedNsOutlineSrc, /^\s+namespace Inner\.Leaf\b/)),
        selectionRange: tokenRange(nestedNsOutlineSrc, /^\s+namespace Inner\.Leaf\b/, "Inner.Leaf"),
        children: [
          makeDocSym(nestedNsOutlineSrc, {
            name: "DeepWidget",
            kind: 5,
            startPattern: /^\s+public sealed class DeepWidget\b/,
            token: "DeepWidget",
            children: [
              makeDocSym(nestedNsOutlineSrc, { name: "Ping() : int", kind: 6, startPattern: /^\s+public int Ping\(/, token: "Ping" }),
            ],
          }),
        ],
      },
    ]),
    [driverUri]: wrapNamespace(driverSrc, "Dst.Core", [
      makeDocSym(driverSrc, {
        name: "Driver",
        kind: 5,
        startPattern: /^public static class Driver\b/,
        token: "Driver",
        children: [
          makeDocSym(driverSrc, { name: "Submit(Payload, MemStore) : CoreRefusal", kind: 6, startPattern: /^\s+public static CoreRefusal Submit\(/, token: "Submit" }),
          makeDocSym(driverSrc, { name: "Run() : int", kind: 6, startPattern: /^\s+public static int Run\(/, token: "Run" }),
        ],
      }),
    ]),
    [workerUri]: wrapNamespace(workerSrc, "Dst.Core", [
      makeDocSym(workerSrc, {
        name: "Worker",
        kind: 5,
        startPattern: /^public static class Worker\b/,
        token: "Worker",
        children: [
          makeDocSym(workerSrc, { name: "Flush(string) : byte[]", kind: 6, startPattern: /^\s+public static byte\[\] Flush\(/, token: "Flush" }),
        ],
      }),
    ]),
  };

  const payloadDeclRange = tokenRange(payloadSrc, /^public sealed class Payload\b/, "Payload");
  const memStoreDeclRange = tokenRange(typesSrc, /^public sealed class MemStore\b/, "MemStore");
  const coreRefusalDeclRange = tokenRange(typesSrc, /^public enum CoreRefusal\b/, "CoreRefusal");
  const boxDeclRange = tokenRange(typesSrc, /^public sealed class Box<T>$/, "Box");
  const logCodecDeclRange = tokenRange(typesSrc, /^public static class LogCodec\b/, "LogCodec");
  const encodeSelRange = tokenRange(typesSrc, /^\s+public static byte\[\] Encode\(/, "Encode");
  const doubleSelRange = tokenRange(typesSrc, /^\s+public int Double\(int x\) =>/, "Double");
  const countSelRange = tokenRange(typesSrc, /^\s+public int Count =>/, "Count");
  const ctorSelRange = tokenRange(typesSrc, /^\s+public MemStore\(int capacity\)/, "MemStore");
  const mapSelRange = tokenRange(typesSrc, /^\s+public U Map<U>\(/, "Map");
  const procIntSelRange = tokenRange(typesSrc, /^\s+public int Process\(int value\)/, "Process");
  const procStrSelRange = tokenRange(typesSrc, /^\s+public int Process\(string text\)/, "Process");
  const unusedSelRange = tokenRange(typesSrc, /^\s+public static int UnusedHelper\(/, "UnusedHelper");
  const submitSelRange = tokenRange(driverSrc, /^\s+public static CoreRefusal Submit\(/, "Submit");
  const runSelRange = tokenRange(driverSrc, /^\s+public static int Run\(/, "Run");
  const flushSelRange = tokenRange(workerSrc, /^\s+public static byte\[\] Flush\(/, "Flush");

  const workspaceSymbols = [
    { name: "Payload", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: payloadUri, range: payloadDeclRange } },
    { name: "MemStore", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: typesUri, range: memStoreDeclRange } },
    { name: "CoreRefusal", kind: 10, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: typesUri, range: coreRefusalDeclRange } },
    { name: "Box", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: typesUri, range: boxDeclRange } },
    { name: "LogCodec", kind: 5, containerName: "in Dst.Core (project Demo (net10.0))", location: { uri: typesUri, range: logCodecDeclRange } },
  ];

  const hoverByIdent = {
    Payload: "class Dst.Core.Payload",
    MemStore: "class Dst.Core.MemStore",
    CoreRefusal: "enum Dst.Core.CoreRefusal",
    Box: "class Dst.Core.Box<T>",
    LogCodec: "class Dst.Core.LogCodec",
    Driver: "class Dst.Core.Driver",
  };

  const definitionsByIdent = {
    Payload: { uri: payloadUri, range: payloadDeclRange },
    MemStore: { uri: typesUri, range: memStoreDeclRange },
    CoreRefusal: { uri: typesUri, range: coreRefusalDeclRange },
    Box: { uri: typesUri, range: boxDeclRange },
    Encode: { uri: typesUri, range: encodeSelRange },
    Double: { uri: typesUri, range: doubleSelRange },
    Process: { uri: typesUri, range: procIntSelRange },
    Map: { uri: typesUri, range: mapSelRange },
    Random: { uri: "file:///tmp/fake-roslyn/MetadataAsSource/System.Private.CoreLib/Random.cs", range: { start: { line: 0, character: 13 }, end: { line: 0, character: 19 } } },
  };

  const prepareCallHierarchyByLine = {
    [`${typesUri}:${lines.encodeDef - 1}`]: [
      {
        name: "Encode(string)",
        kind: 6,
        uri: typesUri,
        range: blockRange(typesSrc, /^\s+public static byte\[\] Encode\(/, closingBraceLine(typesSrc, /^\s+public static byte\[\] Encode\(/)),
        selectionRange: encodeSelRange,
        data: { key: "LogCodec.Encode" },
      },
    ],
    [`${typesUri}:${lines.ctor - 1}`]: [
      {
        name: "MemStore(int)",
        kind: 9,
        uri: typesUri,
        range: blockRange(typesSrc, /^\s+public MemStore\(int capacity\)/, closingBraceLine(typesSrc, /^\s+public MemStore\(int capacity\)/)),
        selectionRange: ctorSelRange,
        data: { key: "MemStore.ctor" },
      },
    ],
    [`${typesUri}:${lines.count - 1}`]: [
      {
        name: "Count",
        kind: 7,
        uri: typesUri,
        range: blockRange(typesSrc, /^\s+public int Count =>/, lines.count),
        selectionRange: countSelRange,
        data: { key: "MemStore.Count" },
      },
    ],
    [`${typesUri}:${lines.boxMap - 1}`]: [
      {
        name: "Map<U>(Func<T, U>, T)",
        kind: 6,
        uri: typesUri,
        range: blockRange(typesSrc, /^\s+public U Map<U>\(/, closingBraceLine(typesSrc, /^\s+public U Map<U>\(/)),
        selectionRange: mapSelRange,
        data: { key: "Box.Map" },
      },
    ],
    [`${typesUri}:${lines.processInt - 1}`]: [
      {
        name: "Process(int)",
        kind: 6,
        uri: typesUri,
        range: blockRange(typesSrc, /^\s+public int Process\(int value\)/, closingBraceLine(typesSrc, /^\s+public int Process\(int value\)/)),
        selectionRange: procIntSelRange,
        data: { key: "MemStore.Process(int)" },
      },
    ],
    [`${typesUri}:${lines.processStr - 1}`]: [
      {
        name: "Process(string)",
        kind: 6,
        uri: typesUri,
        range: blockRange(typesSrc, /^\s+public int Process\(string text\)/, closingBraceLine(typesSrc, /^\s+public int Process\(string text\)/)),
        selectionRange: procStrSelRange,
        data: { key: "MemStore.Process(string)" },
      },
    ],
    [`${typesUri}:${lines.unusedDef - 1}`]: [
      {
        name: "UnusedHelper(int)",
        kind: 6,
        uri: typesUri,
        range: blockRange(typesSrc, /^\s+public static int UnusedHelper\(/, closingBraceLine(typesSrc, /^\s+public static int UnusedHelper\(/)),
        selectionRange: unusedSelRange,
        data: { key: "LogCodec.UnusedHelper" },
      },
    ],
    [`${driverUri}:${lines.driverSubmit - 1}`]: [
      {
        name: "Submit(Payload, MemStore)",
        kind: 6,
        uri: driverUri,
        range: blockRange(driverSrc, /^\s+public static CoreRefusal Submit\(/, closingBraceLine(driverSrc, /^\s+public static CoreRefusal Submit\(/)),
        selectionRange: submitSelRange,
        data: { key: "Driver.Submit" },
      },
    ],
    // Primary constructor record & EmptyPrepareTarget return [] from prepareCallHierarchy!
    [`${itemUri}:${lines.itemRecord - 1}`]: [],
    [`${typesUri}:${lines.emptyPrepDef - 1}`]: [],
  };

  const driverSubmitFrom = {
    name: "Driver.Submit",
    kind: 6,
    uri: driverUri,
    range: blockRange(driverSrc, /^\s+public static CoreRefusal Submit\(/, closingBraceLine(driverSrc, /^\s+public static CoreRefusal Submit\(/)),
    selectionRange: submitSelRange,
  };
  const driverRunFrom = {
    name: "Driver.Run",
    kind: 6,
    uri: driverUri,
    range: blockRange(driverSrc, /^\s+public static int Run\(/, closingBraceLine(driverSrc, /^\s+public static int Run\(/)),
    selectionRange: runSelRange,
  };
  const workerFlushFrom = {
    name: "Worker.Flush",
    kind: 6,
    uri: workerUri,
    range: blockRange(workerSrc, /^\s+public static byte\[\] Flush\(/, closingBraceLine(workerSrc, /^\s+public static byte\[\] Flush\(/)),
    selectionRange: flushSelRange,
  };

  const driverEncodeCallRange = tokenRange(driverSrc, /var raw = LogCodec\.Encode/, "Encode");
  const workerEncodeCallRange = tokenRange(workerSrc, /return LogCodec\.Encode\(text\);/, "Encode");

  const incomingCallsByKey = {
    "LogCodec.Encode": [
      // Multi-TFM duplicate for Driver.Submit (net8.0 + net10.0) plus Worker.Flush -> must dedupe to 2!
      { from: driverSubmitFrom, fromRanges: [driverEncodeCallRange] },
      { from: driverSubmitFrom, fromRanges: [driverEncodeCallRange] },
      { from: workerFlushFrom, fromRanges: [workerEncodeCallRange] },
    ],
    "MemStore.ctor": [
      { from: driverSubmitFrom, fromRanges: [tokenRange(driverSrc, /var fresh = new MemStore/, "MemStore")] },
    ],
    "MemStore.Count": [
      { from: driverSubmitFrom, fromRanges: [tokenRange(driverSrc, /var count = store\.Count/, "Count")] },
    ],
    "Box.Map": [
      { from: driverSubmitFrom, fromRanges: [tokenRange(driverSrc, /var boxed = new Box<int>\(\)\.Map/, "Map")] },
    ],
    "MemStore.Process(int)": [
      { from: driverSubmitFrom, fromRanges: [tokenRange(driverSrc, /var pInt = store\.Process/, "Process")] },
    ],
    "MemStore.Process(string)": [
      { from: driverSubmitFrom, fromRanges: [tokenRange(driverSrc, /var pStr = store\.Process/, "Process")] },
    ],
    "Driver.Submit": [
      { from: driverRunFrom, fromRanges: [tokenRange(driverSrc, /var r = Submit\(/, "Submit")] },
    ],
    "LogCodec.UnusedHelper": [],
  };

  const referencesByLine = {
    [`${typesUri}:${lines.encodeDef - 1}`]: [
      // global using line -> MUST be skipped by isImportLine
      { uri: globalUsingsUri, range: tokenRange(globalUsingsSrc, /^global using static Dst\.Core\.LogCodec;/, "LogCodec") },
      // using alias line -> MUST be skipped by isImportLine
      { uri: driverUri, range: tokenRange(driverSrc, /^using Encode = Dst\.Core\.LogCodec;/, "Encode") },
      // Real workspace call site -> MUST be kept
      { uri: driverUri, range: driverEncodeCallRange },
      // Outside workspace file -> MUST be excluded by workspace-only URI boundary
      { uri: externalUri, range: tokenRange(externalConsumerSrc, /Dst\.Core\.LogCodec\.Encode/, "Encode") },
    ],
  };

  return {
    typesSrc,
    driverSrc,
    workerSrc,
    nestedNsOutlineSrc,
    itemSrc,
    externalConsumerPath,
    lines,
    roslynConfig: {
      workspaceSymbols,
      documentSymbolsByUri,
      hoverByIdent,
      definitionsByIdent,
      prepareCallHierarchyByLine,
      incomingCallsByKey,
      referencesByLine,
    },
  };
}

// ===========================================================================
// Suite 2: `c80 outline` on C# + `outline` -> `body` / `callers` round-trip
// ===========================================================================

test("Phase 2 [C# outline]: namespace unwrap, suffix stripping, overload disambiguation, => stop, --exported visibility, XML docs, and round-trip", async (t) => {
  await withIsolatedWorkspace("cs-outline", async (sb) => {
    const outsideDir = mkTempDir("c84p2-out-ext-");
    const fx = buildRichCSharpFixture(sb.ws, outsideDir);

    const binDir = mkTempDir("c84p2-out-bin-");
    const tracePath = path.join(binDir, "roslyn.jsonl");
    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      ...fx.roslynConfig,
      tracePath,
      callHierarchyProvider: true,
    });
    sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
    sb.tracePath = tracePath;

    let fullOutline;

    await t.test("2.1 --depth 1 unwraps SymbolKind.Namespace (single & nested block namespaces); --depth 2 includes direct members", async () => {
      const d1Res = await runC80(["outline", "src/Demo/Types.cs", "--depth", "1", "--wait-ready", "20000", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
      assert.strictEqual(d1Res.status, 0, `outline --depth 1 failed: ${d1Res.stdout} ${d1Res.stderr}`);
      assertValidEnvelope(d1Res, "cs outline --depth 1", "outline");
      const d1 = d1Res.json.result;
      assertOutlineResultFields(d1, { label: "cs outline --depth 1", ws: sb.ws, fileRel: "src/Demo/Types.cs", diskContent: fx.typesSrc });

      const d1TopNames = d1.symbols.map((s) => s.qualifiedName);
      assert.ok(
        !d1TopNames.includes("Dst.Core"),
        `--depth 1 must unwrap SymbolKind.Namespace (3) instead of returning Dst.Core shell; got ${JSON.stringify(d1TopNames)}`
      );
      for (const expectedTop of ["MemStore", "Box", "CoreCompletion", "LogCodec", "IStore", "CoreRefusal", "FileScopedClass"]) {
        assert.ok(
          d1TopNames.includes(expectedTop),
          `--depth 1 must surface top-level type ${expectedTop}; got ${JSON.stringify(d1TopNames)}`
        );
      }
      for (const top of d1.symbols) {
        assert.ok(
          !top.children || top.children.length === 0,
          `--depth 1 must not return children on ${top.qualifiedName}; got ${JSON.stringify(top.children)}`
        );
      }

      // Nested block namespace unwrapping
      const nestedD1 = await runC80(["outline", "src/Demo/NestedNsOutline.cs", "--depth", "1", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(nestedD1.status, 0, `nested ns outline --depth 1 failed: ${nestedD1.stdout}`);
      assert.deepStrictEqual(
        nestedD1.json.result.symbols.map((s) => s.qualifiedName),
        ["DeepWidget"],
        `nested block namespaces must both unwrap at --depth 1; got ${JSON.stringify(nestedD1.json.result.symbols)}`
      );

      const nestedD2 = await runC80(["outline", "src/Demo/NestedNsOutline.cs", "--depth", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(nestedD2.status, 0);
      assert.ok(
        findOutlineSymbol(nestedD2.json.result.symbols, "DeepWidget.Ping"),
        `nested block namespace --depth 2 must include DeepWidget.Ping; got ${JSON.stringify(nestedD2.json.result.symbols)}`
      );

      // Default --depth 2 on Types.cs
      const d2Res = await runC80(["outline", "src/Demo/Types.cs", "--depth", "2", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(d2Res.status, 0, `outline --depth 2 failed: ${d2Res.stdout} ${d2Res.stderr}`);
      assertValidEnvelope(d2Res, "cs outline --depth 2", "outline");
      fullOutline = d2Res.json.result;
      assertOutlineResultFields(fullOutline, { label: "cs outline --depth 2", ws: sb.ws, fileRel: "src/Demo/Types.cs", diskContent: fx.typesSrc });
    });

    await t.test("2.2 strips : ReturnType / : FieldType / (...) / <...> and emits parameter-disambiguated qualifiedName for overloaded siblings", async () => {
      assert.ok(fullOutline, "prerequisite fullOutline missing");
      const allQNames = flattenOutlineSymbols(fullOutline.symbols).map((e) => e.sym.qualifiedName);

      // Stripped single-overload & member qualifiedNames
      const expectedNormalized = [
        { qname: "Box", name: "Box", defLine: fx.lines.box },
        { qname: "Box.Map", name: "Map", defLine: fx.lines.boxMap },
        { qname: "MemStore.Count", name: "Count", defLine: fx.lines.count },
        { qname: "MemStore._items", name: "_items", defLine: fx.lines.itemsField },
        { qname: "CoreCompletion.Written", name: "Written", defLine: fx.lines.coreWritten },
        { qname: "LogCodec.Encode", name: "Encode", defLine: fx.lines.encodeDef },
        { qname: "CoreRefusal.Stopped", name: "Stopped" },
      ];
      for (const row of expectedNormalized) {
        const sym = findOutlineSymbol(fullOutline.symbols, row.qname);
        assert.ok(sym, `missing normalized symbol ${row.qname}; got ${JSON.stringify(allQNames)}`);
        assert.strictEqual(sym.name, row.name, `expected stripped name ${row.name} for ${row.qname}, got ${JSON.stringify(sym.name)}`);
        if (row.defLine !== undefined) {
          assert.strictEqual(sym.defLine, row.defLine, `defLine mismatch for ${row.qname}`);
        }
      }

      // Overloaded methods inside MemStore emit parameter-disambiguated qualifiedName
      for (const overloadQName of [
        "MemStore.Process(int)",
        "MemStore.Process(string)",
        "MemStore.Parse(System.ReadOnlySpan<byte>)",
        "MemStore.Parse(string)",
      ]) {
        const sym = findOutlineSymbol(fullOutline.symbols, overloadQName);
        assert.ok(
          sym,
          `overloaded method must emit parameter-disambiguated qualifiedName ${overloadQName}; got ${JSON.stringify(allQNames)}`
        );
      }
      assert.ok(
        !allQNames.includes("MemStore.Process"),
        `ambiguous bare MemStore.Process must not be emitted when overloaded; got ${JSON.stringify(allQNames)}`
      );
      assert.ok(
        !allQNames.includes("MemStore.Parse"),
        `ambiguous bare MemStore.Parse must not be emitted when overloaded; got ${JSON.stringify(allQNames)}`
      );

      // No raw `: ReturnType` suffixes anywhere in name or qualifiedName
      for (const { sym } of flattenOutlineSymbols(fullOutline.symbols)) {
        assert.ok(
          !sym.qualifiedName.includes(" : "),
          `qualifiedName must strip Roslyn " : ReturnType" suffix: ${JSON.stringify(sym.qualifiedName)}`
        );
      }
    });

    await t.test("2.3 expression-bodied members stop signature at top-level => without leaking the body", async () => {
      assert.ok(fullOutline, "prerequisite fullOutline missing");
      const countSym = findOutlineSymbol(fullOutline.symbols, "MemStore.Count");
      assert.ok(countSym, "MemStore.Count missing");
      assert.ok(countSym.signature.includes("public int Count"), `unexpected Count signature: ${JSON.stringify(countSym.signature)}`);
      assertNoLeakedTokens(countSym.signature, ["=>", "_items.Count"], "MemStore.Count signature");

      const doubleSym = findOutlineSymbol(fullOutline.symbols, "MemStore.Double");
      assert.ok(doubleSym, "MemStore.Double missing");
      assert.ok(
        doubleSym.signature.includes("public int Double(int x)"),
        `unexpected Double signature: ${JSON.stringify(doubleSym.signature)}`
      );
      assertNoLeakedTokens(doubleSym.signature, ["=>", "x * 2"], "MemStore.Double signature");

      const applySym = findOutlineSymbol(fullOutline.symbols, "MemStore.Apply");
      assert.ok(applySym, "MemStore.Apply missing");
      assert.ok(
        applySym.signature.includes("public int Apply(Func<int, int> fn)"),
        `unexpected Apply signature: ${JSON.stringify(applySym.signature)}`
      );
      assertNoLeakedTokens(applySym.signature, ["=>", "fn(42)"], "MemStore.Apply signature");

      // Body sentinels must never leak in outline output
      assertNoLeakedTokens(
        JSON.stringify(fullOutline),
        ["BODY_SENTINEL_CS_CTOR", "BODY_SENTINEL_CS_MAP", "BODY_SENTINEL_CS_ENCODE", "OVERLOAD_INT_SENTINEL"],
        "outline JSON"
      );
    });

    await t.test("2.4 --exported visibility rules cover public/protected/protected internal, interface/enum defaults, private/internal/private protected, implicit internal, and all 5 C# 11 file-scoped kinds", async () => {
      assert.ok(fullOutline, "prerequisite fullOutline missing");

      const expectedTrue = [
        "MemStore",
        "MemStore.Count",
        "MemStore.Double",
        "MemStore.OnFlush",
        "MemStore.Tag",
        "IStore",
        "IStore.Get",
        "CoreRefusal",
        "CoreRefusal.Stopped",
        "CoreRefusal.UnknownId",
        "CoreRefusal.WrongCompletion",
      ];
      for (const q of expectedTrue) {
        const sym = findOutlineSymbol(fullOutline.symbols, q);
        assert.ok(sym, `symbol ${q} missing from unfiltered outline`);
        assert.strictEqual(sym.exported, true, `${q} must have exported === true`);
      }

      const expectedFalse = [
        "MemStore._items",
        "MemStore.ResetInternal",
        "MemStore.SecretHook",
        "MemStore.HelperPrivate",
        "InternalHelper",
        "ImplicitInternalType",
        "FileScopedClass",
        "FileScopedStruct",
        "FileScopedRecord",
        "IFileScoped",
        "FileScopedEnum",
      ];
      for (const q of expectedFalse) {
        const sym = findOutlineSymbol(fullOutline.symbols, q);
        assert.ok(sym, `symbol ${q} missing from unfiltered outline`);
        assert.strictEqual(sym.exported, false, `${q} must have exported === false`);
      }

      const expRes = await runC80(["outline", "src/Demo/Types.cs", "--exported", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(expRes.status, 0, `outline --exported failed: ${expRes.stdout}`);
      assertValidEnvelope(expRes, "cs outline --exported", "outline");
      const expSyms = expRes.json.result.symbols;
      for (const q of expectedTrue) {
        assert.ok(findOutlineSymbol(expSyms, q), `--exported must retain ${q}`);
      }
      for (const q of expectedFalse) {
        assert.ok(!findOutlineSymbol(expSyms, q), `--exported must exclude ${q}`);
      }
    });

    await t.test("2.5 XML doc extraction strips <summary>, <para>, converts <see cref=\"X\"/> -> X, and caps at <= 240 chars", async () => {
      assert.ok(fullOutline, "prerequisite fullOutline missing");

      const memStore = findOutlineSymbol(fullOutline.symbols, "MemStore");
      assert.strictEqual(
        memStore.doc,
        "Stores keyed entries and surfaces CoreRefusal on conflict.",
        `MemStore XML doc mismatch: got ${JSON.stringify(memStore.doc)}`
      );

      const encode = findOutlineSymbol(fullOutline.symbols, "LogCodec.Encode");
      assert.strictEqual(
        encode.doc,
        "Encode a payload frame with CoreRefusal tagging.",
        `LogCodec.Encode XML doc mismatch: got ${JSON.stringify(encode.doc)}`
      );

      const box = findOutlineSymbol(fullOutline.symbols, "Box");
      assert.ok(
        typeof box.doc === "string" && box.doc.length > 0 && box.doc.length <= 240,
        `Box XML doc must be capped <= 240 chars, got len=${box.doc?.length}: ${JSON.stringify(box.doc)}`
      );
      assertNoLeakedTokens(box.doc, ["<summary>", "</summary>", "<para>", "<see"], "Box XML doc");
      assertNoLeakedTokens(
        JSON.stringify(fullOutline),
        ["Second XML paragraph must never leak"],
        "outline XML doc summary"
      );
    });

    await t.test("2.6 round-trip invariant: every outline qualifiedName resolves in c80 body and callable ones resolve in c80 callers", async () => {
      assert.ok(fullOutline, "prerequisite fullOutline missing");

      // Every non-enum-variant outline qualifiedName round-trips directly into `c80 body`
      const bodyTargets = flattenOutlineSymbols(fullOutline.symbols)
        .filter(({ parent }) => !(parent && parent.kind === "enum"))
        .map(({ sym }) => sym);
      assert.ok(bodyTargets.length >= 20, `expected >= 20 round-trip targets, got ${bodyTargets.length}`);

      for (const sym of bodyTargets) {
        const spec = `src/Demo/Types.cs::${sym.qualifiedName}`;
        const res = await runC80(["body", spec, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
        });
        assert.strictEqual(
          res.status,
          0,
          `outline -> body round-trip failed for ${spec}: status=${res.status} stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidEnvelope(res, `round-trip body ${spec}`, "body");
        assertBodyResultFields(res.json.result, {
          label: `round-trip body ${spec}`,
          ws: sb.ws,
          fileRel: "src/Demo/Types.cs",
          diskContent: fx.typesSrc,
        });
        assert.strictEqual(res.json.result.defLine, sym.defLine, `round-trip defLine mismatch for ${spec}`);
      }

      // Callable qualifiedNames from outline (including overloaded methods, generic method, constructor, property) round-trip into `c80 callers`
      const callerQNames = [
        "LogCodec.Encode",
        "Box.Map",
        "MemStore.Process(int)",
        "MemStore.Process(string)",
        "MemStore.Count",
        "LogCodec.UnusedHelper",
      ];
      for (const q of callerQNames) {
        assert.ok(findOutlineSymbol(fullOutline.symbols, q), `precondition: ${q} must exist in outline`);
        const spec = `src/Demo/Types.cs::${q}`;
        const res = await runC80(["callers", spec, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
        });
        assert.strictEqual(
          res.status,
          0,
          `outline -> callers round-trip failed for ${spec}: status=${res.status} stdout=${res.stdout} stderr=${res.stderr}`
        );
        assertValidEnvelope(res, `round-trip callers ${spec}`, "callers");
        assert.strictEqual(res.json.result.provenZero, false, `C# callers must never claim provenZero: true (${spec})`);
      }
    });
  });
});

// ===========================================================================
// Suite 3: `c80 body` on C# (Deterministic Fake Roslyn)
// ===========================================================================

test("Phase 2 [C# body]: all declaration kinds, dotted parameter types, /// + [Attribute] preservation vs --no-doc, :line fallback, and overload ambiguity refusal", async (t) => {
  await withIsolatedWorkspace("cs-body", async (sb) => {
    const outsideDir = mkTempDir("c84p2-body-ext-");
    const fx = buildRichCSharpFixture(sb.ws, outsideDir);

    const binDir = mkTempDir("c84p2-body-bin-");
    const tracePath = path.join(binDir, "roslyn.jsonl");
    const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
      ...fx.roslynConfig,
      tracePath,
      callHierarchyProvider: true,
    });
    sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
    sb.tracePath = tracePath;

    await t.test("3.1 resolves types, nested types, methods, generic methods, overloads, dotted parameter types, properties, constructors, fields, and :line fallback", async () => {
      const cases = [
        { target: "src/Demo/Types.cs::MemStore", defLine: fx.lines.memStore, must: ["public sealed class MemStore", "Count => _items.Count;"] },
        { target: "src/Demo/Types.cs::CoreRefusal", defLine: fx.lines.coreRefusal, must: ["public enum CoreRefusal", "WrongCompletion"] },
        { target: "src/Demo/Types.cs::IStore", defLine: fx.lines.iStore, must: ["public interface IStore", "int Get(string key);"] },
        { target: "src/Demo/Types.cs::CoreCompletion.Written", defLine: fx.lines.coreWritten, must: ["public sealed record Written(int Bytes)"] },
        { target: "src/Demo/Types.cs::LogCodec.Encode", defLine: fx.lines.encodeDef, must: ["BODY_SENTINEL_CS_ENCODE", "Encoding.UTF8.GetBytes"] },
        { target: "src/Demo/Types.cs::Box.Map", defLine: fx.lines.boxMap, must: ["public U Map<U>", "BODY_SENTINEL_CS_MAP"] },
        { target: "src/Demo/Types.cs::MemStore.Process(int)", defLine: fx.lines.processInt, must: ["OVERLOAD_INT_SENTINEL"], forbid: ["OVERLOAD_STR_SENTINEL"] },
        { target: "src/Demo/Types.cs::MemStore.Process(string)", defLine: fx.lines.processStr, must: ["OVERLOAD_STR_SENTINEL"], forbid: ["OVERLOAD_INT_SENTINEL"] },
        { target: "src/Demo/Types.cs::MemStore.Parse(System.ReadOnlySpan<byte>)", defLine: fx.lines.parseSpan, must: ["OVERLOAD_SPAN_SENTINEL"], forbid: ["OVERLOAD_RAW_SENTINEL"] },
        { target: "src/Demo/Types.cs::MemStore.Count", defLine: fx.lines.count, must: ["public int Count => _items.Count;"] },
        { target: "src/Demo/Types.cs::MemStore.MemStore", defLine: fx.lines.ctor, must: ["public MemStore(int capacity)", "BODY_SENTINEL_CS_CTOR"] },
        { target: "src/Demo/Types.cs::MemStore._items", defLine: fx.lines.itemsField, must: ["private readonly List<int> _items = new();"] },
        { target: `src/Demo/Types.cs:${fx.lines.encodeBody}`, defLine: fx.lines.encodeDef, must: ["public static byte[] Encode", "BODY_SENTINEL_CS_ENCODE"] },
      ];

      for (const row of cases) {
        const res = await runC80(["body", row.target, "--wait-ready", "20000", "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
        });
        recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
        assert.strictEqual(res.status, 0, `body ${row.target} failed: status=${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
        assertValidEnvelope(res, `cs body ${row.target}`, "body");
        const r = res.json.result;
        assertBodyResultFields(r, {
          label: `cs body ${row.target}`,
          ws: sb.ws,
          fileRel: "src/Demo/Types.cs",
          diskContent: fx.typesSrc,
        });
        assert.strictEqual(r.defLine, row.defLine, `defLine mismatch for ${row.target}`);
        assert.strictEqual(r.truncated, false);
        for (const m of row.must) {
          assert.ok(r.body.includes(m), `${row.target}: missing ${JSON.stringify(m)} in:\n${r.body}`);
        }
        if (row.forbid) {
          assertNoLeakedTokens(r.body, row.forbid, row.target);
        }
      }
    });

    await t.test("3.2 preserves /// XML docs, // and /* */ comments, and [Attribute(...)] by default; --no-doc strips docs while keeping [Attribute(...)] intact", async () => {
      // /// XML doc + two [Attribute(...)] lines above LogCodec.Encode
      const withDoc = await runC80(["body", "src/Demo/Types.cs::LogCodec.Encode", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(withDoc.status, 0, `body Encode failed: ${withDoc.stdout}`);
      const wd = withDoc.json.result;
      assert.strictEqual(wd.startLine, fx.lines.encodeDocStart, "default body must start at contiguous /// XML doc");
      assert.ok(wd.body.includes("/// <summary>"), "default body must keep /// XML doc");
      assert.ok(wd.body.includes('[Obsolete("legacy")]'), "default body must keep [Obsolete]");
      assert.ok(wd.body.includes('[CustomTag("v1")]'), "default body must keep [CustomTag]");

      const noDoc = await runC80(["body", "src/Demo/Types.cs::LogCodec.Encode", "--no-doc", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(noDoc.status, 0, `body Encode --no-doc failed: ${noDoc.stdout}`);
      const nd = noDoc.json.result;
      assertBodyResultFields(nd, {
        label: "cs body Encode --no-doc",
        ws: sb.ws,
        fileRel: "src/Demo/Types.cs",
        diskContent: fx.typesSrc,
      });
      assert.strictEqual(nd.startLine, fx.lines.encodeAttrStart, "--no-doc must start at first [Attribute] line");
      assertNoLeakedTokens(nd.body, ["/// <summary>", "Encode a payload frame"], "Encode --no-doc");
      assert.ok(nd.body.includes('[Obsolete("legacy")]'), "--no-doc must preserve [Obsolete] attribute");
      assert.ok(nd.body.includes('[CustomTag("v1")]'), "--no-doc must preserve [CustomTag] attribute");

      // /* block doc */ + [CustomTag] above UnusedHelper
      const blockWithDoc = await runC80(["body", "src/Demo/Types.cs::LogCodec.UnusedHelper", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(blockWithDoc.status, 0);
      assert.strictEqual(blockWithDoc.json.result.startLine, fx.lines.unusedDocStart);

      const blockNoDoc = await runC80(["body", "src/Demo/Types.cs::LogCodec.UnusedHelper", "--no-doc", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(blockNoDoc.status, 0);
      assert.strictEqual(blockNoDoc.json.result.startLine, fx.lines.unusedAttrStart);
      assertNoLeakedTokens(blockNoDoc.json.result.body, ["/* Block doc comment"], "UnusedHelper --no-doc");
      assert.ok(blockNoDoc.json.result.body.includes('[CustomTag("block-doc")]'));

      // // line comment + [CustomTag] above EmptyPrepareTarget
      const lineWithDoc = await runC80(["body", "src/Demo/Types.cs::LogCodec.EmptyPrepareTarget", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(lineWithDoc.status, 0);
      assert.strictEqual(lineWithDoc.json.result.startLine, fx.lines.emptyPrepDocStart);

      const lineNoDoc = await runC80(["body", "src/Demo/Types.cs::LogCodec.EmptyPrepareTarget", "--no-doc", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(lineNoDoc.status, 0);
      assert.strictEqual(lineNoDoc.json.result.startLine, fx.lines.emptyPrepAttrStart);
      assertNoLeakedTokens(lineNoDoc.json.result.body, ["// Line comment above attribute"], "EmptyPrepareTarget --no-doc");
      assert.ok(lineNoDoc.json.result.body.includes('[CustomTag("line-doc")]'));
    });

    await t.test("3.3 bare overloaded query refuses exit 2 ambiguous-symbol with signature labels and text file:line (label)", async () => {
      const ambigJson = await runC80(["body", "src/Demo/Types.cs::MemStore.Process", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assertRefusal(ambigJson, "body MemStore.Process ambiguous", "body", "ambiguous-symbol");
      const cands = assertAmbiguousCandidates(ambigJson.json, "body MemStore.Process ambiguous");

      const intCand = cands.find((c) => c.line === fx.lines.processInt);
      const strCand = cands.find((c) => c.line === fx.lines.processStr);
      assert.ok(intCand && typeof intCand.label === "string" && intCand.label.includes("Process(int)"), `missing Process(int) label in ${JSON.stringify(cands)}`);
      assert.ok(strCand && typeof strCand.label === "string" && strCand.label.includes("Process(string)"), `missing Process(string) label in ${JSON.stringify(cands)}`);

      const ambigText = await runC80(["body", "src/Demo/Types.cs::MemStore.Process"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(ambigText.status, 2, `text refusal must exit 2; stdout=${ambigText.stdout} stderr=${ambigText.stderr}`);
      const rendered = `${ambigText.stdout}\n${ambigText.stderr}`;
      assert.match(
        rendered,
        new RegExp(`Types\\.cs:${fx.lines.processInt} \\[method\\] \\(${escapeRegExp(intCand.label)}\\)`),
        `text refusal must render file:line [method] (label) for Process(int); got:\n${rendered}`
      );
      assert.match(
        rendered,
        new RegExp(`Types\\.cs:${fx.lines.processStr} \\[method\\] \\(${escapeRegExp(strCand.label)}\\)`),
        `text refusal must render file:line [method] (label) for Process(string); got:\n${rendered}`
      );
    });
  });
});

// ===========================================================================
// Suite 4: `c80 callers` on C# (Deterministic Fake Roslyn)
// ===========================================================================

test("Phase 2 [C# callers]: methods/ctors/generics/overloads/properties, multi-TFM dedupe, --usages import skip + workspace boundary, overload refusal, and conservative provenZero=false across all 4 branches", async (t) => {
  await t.test("4.1 methods, constructors, generics, overloads, properties, multi-TFM dedupe, --usages, overload refusal, warm-0 and empty-prepareCallHierarchy", async () => {
    await withIsolatedWorkspace("cs-callers", async (sb) => {
      const outsideDir = mkTempDir("c84p2-cal-ext-");
      const fx = buildRichCSharpFixture(sb.ws, outsideDir);

      const binDir = mkTempDir("c84p2-cal-bin-");
      const tracePath = path.join(binDir, "roslyn.jsonl");
      const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
        ...fx.roslynConfig,
        tracePath,
        callHierarchyProvider: true,
      });
      sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
      sb.tracePath = tracePath;

      // 4.1a: Method LogCodec.Encode with multi-TFM duplicate caller -> deduplicated from 3 to 2 + --usages
      const encodeRes = await runC80(
        ["callers", "src/Demo/Types.cs::LogCodec.Encode", "--usages", "--wait-ready", "20000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
      assert.strictEqual(encodeRes.status, 0, `callers LogCodec.Encode failed: ${encodeRes.stdout} ${encodeRes.stderr}`);
      assertValidEnvelope(encodeRes, "callers LogCodec.Encode", "callers");
      const er = encodeRes.json.result;
      assert.strictEqual(er.languageId, "csharp");
      assert.strictEqual(er.provenZero, false);
      assert.strictEqual(
        er.callers.length,
        2,
        `multi-TFM duplicate Driver.Submit caller must deduplicate to 2 entries; got ${JSON.stringify(er.callers)}`
      );
      assert.strictEqual(er.blastCount, 2, `blastCount must reflect deduplicated 2 callers, got ${er.blastCount}`);
      assert.ok(
        er.callers.some((c) => canon(c.file) === canon(path.join(sb.ws, "src/Demo/Driver.cs")) && c.line === fx.lines.driverEncodeCall),
        `Driver.cs call site missing: ${JSON.stringify(er.callers)}`
      );
      assert.ok(
        er.callers.some((c) => canon(c.file) === canon(path.join(sb.ws, "src/Demo/Worker.cs")) && c.line === fx.lines.workerEncodeCall),
        `Worker.cs call site missing: ${JSON.stringify(er.callers)}`
      );

      // --usages assertions: skips `using` and `global using`, keeps workspace call site, excludes outside-workspace file
      assert.ok(Array.isArray(er.usages) && er.usages.length >= 1, `expected workspace usages, got ${JSON.stringify(er.usages)}`);
      const wsCanon = canon(sb.ws);
      for (const u of er.usages) {
        const uCanon = canon(u.file);
        assert.ok(
          uCanon === wsCanon || uCanon.startsWith(wsCanon + path.sep),
          `--usages leaked file outside workspaceRoot (${wsCanon}): ${uCanon}`
        );
        assert.notStrictEqual(
          uCanon,
          canon(path.join(sb.ws, "src/Demo/GlobalUsings.cs")),
          `--usages must skip global using lines; got ${JSON.stringify(u)}`
        );
        assert.notStrictEqual(
          uCanon,
          canon(fx.externalConsumerPath),
          `--usages must enforce workspace-only URI boundary; leaked ${uCanon}`
        );
      }
      assert.ok(
        er.usages.some((u) => u.text.includes("LogCodec.Encode(payload.Key)")),
        `--usages must include real call-site window from Driver.cs; got ${JSON.stringify(er.usages)}`
      );
      assert.ok(
        !er.usages.some((u) => u.startLine <= fx.lines.driverUsingLine && u.endLine >= fx.lines.driverUsingLine && !u.text.includes("LogCodec.Encode(payload.Key)")),
        `--usages must skip using directive line; got ${JSON.stringify(er.usages)}`
      );

      // 4.1b: Constructor, Generic Method, Overloaded Methods, and Property (kind=7)
      const callableCases = [
        { target: "src/Demo/Types.cs::MemStore.MemStore", expectedCallLine: fx.lines.driverCtorCall },
        { target: "src/Demo/Types.cs::Box.Map", expectedCallLine: fx.lines.driverMapCall },
        { target: "src/Demo/Types.cs::MemStore.Process(int)", expectedCallLine: fx.lines.driverProcessIntCall },
        { target: "src/Demo/Types.cs::MemStore.Process(string)", expectedCallLine: fx.lines.driverProcessStrCall },
        { target: "src/Demo/Types.cs::MemStore.Count", expectedCallLine: fx.lines.driverCountUse },
      ];
      for (const row of callableCases) {
        const res = await runC80(["callers", row.target, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
        });
        assert.strictEqual(res.status, 0, `callers ${row.target} failed: ${res.stdout} ${res.stderr}`);
        assertValidEnvelope(res, `callers ${row.target}`, "callers");
        const r = res.json.result;
        assert.strictEqual(r.provenZero, false);
        assert.strictEqual(r.callers.length, 1, `${row.target}: expected 1 caller, got ${JSON.stringify(r.callers)}`);
        assert.strictEqual(r.callers[0].line, row.expectedCallLine, `${row.target}: caller line mismatch`);
      }

      // 4.1c: Bare overloaded `c80 callers` refusal with label + text `file:line (label)`
      const ambigJson = await runC80(["callers", "src/Demo/Types.cs::MemStore.Process", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assertRefusal(ambigJson, "callers MemStore.Process ambiguous", "callers", "ambiguous-symbol");
      const cands = assertAmbiguousCandidates(ambigJson.json, "callers MemStore.Process ambiguous");
      const intCand = cands.find((c) => c.line === fx.lines.processInt);
      const strCand = cands.find((c) => c.line === fx.lines.processStr);
      assert.ok(intCand?.label?.includes("Process(int)"), `missing Process(int) label: ${JSON.stringify(cands)}`);
      assert.ok(strCand?.label?.includes("Process(string)"), `missing Process(string) label: ${JSON.stringify(cands)}`);

      const ambigText = await runC80(["callers", "src/Demo/Types.cs::MemStore.Process"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(ambigText.status, 2);
      const rendered = `${ambigText.stdout}\n${ambigText.stderr}`;
      assert.match(rendered, new RegExp(`Types\\.cs:${fx.lines.processInt} \\[method\\] \\(${escapeRegExp(intCand.label)}\\)`));
      assert.match(rendered, new RegExp(`Types\\.cs:${fx.lines.processStr} \\[method\\] \\(${escapeRegExp(strCand.label)}\\)`));

      // 4.1d: Conservative provenZero=false on restored warm project with 0 callers -> "roslyn-unverified-warm"
      const warmZero = await runC80(["callers", "src/Demo/Types.cs::LogCodec.UnusedHelper", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(warmZero.status, 0, `callers UnusedHelper failed: ${warmZero.stdout} ${warmZero.stderr}`);
      assertValidEnvelope(warmZero, "callers warm zero", "callers");
      const wz = warmZero.json.result;
      assert.deepStrictEqual(wz.callers, []);
      assert.strictEqual(wz.blastCount, 0);
      assert.strictEqual(wz.provenZero, false, "C# callers MUST NEVER emit provenZero: true");
      assert.ok(
        typeof wz.unverifiedReason === "string" && wz.unverifiedReason.includes("roslyn-unverified-warm"),
        `warm 0-caller unverifiedReason must contain "roslyn-unverified-warm", got ${JSON.stringify(wz.unverifiedReason)}`
      );
      assert.deepStrictEqual(warmZero.json.meta.warnings, [], "restored/zero-NuGet project must not emit unrestored warnings");

      // 4.1e: prepareCallHierarchy returns [] (primary constructor record Item AND EmptyPrepareTarget)
      for (const emptyTarget of [
        `src/Demo/Item.cs:${fx.lines.itemRecord}`,
        "src/Demo/Types.cs::LogCodec.EmptyPrepareTarget",
      ]) {
        const emptyRes = await runC80(["callers", emptyTarget, "--json"], {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
        });
        assert.strictEqual(emptyRes.status, 0, `callers ${emptyTarget} failed: ${emptyRes.stdout} ${emptyRes.stderr}`);
        assertValidEnvelope(emptyRes, `callers empty prepare ${emptyTarget}`, "callers");
        const r = emptyRes.json.result;
        assert.deepStrictEqual(r.callers, []);
        assert.strictEqual(r.blastCount, 0);
        assert.strictEqual(r.provenZero, false);
        assert.ok(
          typeof r.unverifiedReason === "string" &&
            r.unverifiedReason.includes("language server could not place a call-hierarchy item at target cursor"),
          `${emptyTarget}: unverifiedReason must explain empty prepareCallHierarchy, got ${JSON.stringify(r.unverifiedReason)}`
        );
      }
    });
  });

  await t.test("4.2 callHierarchyProvider absent (false & omitted) yields provenZero: false with call-hierarchy-unsupported", async () => {
    for (const capVal of [false, "__OMIT__"]) {
      await withIsolatedWorkspace(`cs-noch-${capVal === false ? "f" : "o"}`, async (sb) => {
        const outsideDir = mkTempDir("c84p2-noch-ext-");
        const fx = buildRichCSharpFixture(sb.ws, outsideDir);
        const binDir = mkTempDir("c84p2-noch-bin-");
        const tracePath = path.join(binDir, "roslyn.jsonl");
        const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
          ...fx.roslynConfig,
          tracePath,
          callHierarchyProvider: capVal,
        });
        sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
        sb.tracePath = tracePath;

        const res = await runC80(
          ["callers", "src/Demo/Types.cs::LogCodec.Encode", "--wait-ready", "20000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
        );
        recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
        assert.strictEqual(res.status, 0, `callers with callHierarchyProvider=${capVal} failed: ${res.stdout} ${res.stderr}`);
        assertValidEnvelope(res, `callers callHierarchyProvider=${capVal}`, "callers");
        const r = res.json.result;
        assert.deepStrictEqual(r.callers, []);
        assert.strictEqual(r.blastCount, 0);
        assert.strictEqual(r.provenZero, false);
        assert.ok(
          typeof r.unverifiedReason === "string" && r.unverifiedReason.includes("call-hierarchy-unsupported"),
          `callHierarchyProvider=${capVal}: unverifiedReason must include "call-hierarchy-unsupported", got ${JSON.stringify(r.unverifiedReason)}`
        );
      });
    }
  });
});

// ===========================================================================
// Suite 5: `c80 pack` on C# + Unrestored NuGet `meta.warnings` across all 5 verbs
// ===========================================================================

test("Phase 2 [C# pack & unrestored NuGet warnings]: body, mined shapes, reach with => trim, conservative callers, frontier defaults, and meta.warnings across all 5 verbs", async (t) => {
  await t.test("5.1 c80 pack on C# returns body, mined shapes, reach (with => signature trim), conservative callers, and frontier defaults", async () => {
    await withIsolatedWorkspace("cs-pack", async (sb) => {
      const outsideDir = mkTempDir("c84p2-pk-ext-");
      const fx = buildRichCSharpFixture(sb.ws, outsideDir);
      const binDir = mkTempDir("c84p2-pk-bin-");
      const tracePath = path.join(binDir, "roslyn.jsonl");
      const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
        ...fx.roslynConfig,
        tracePath,
        callHierarchyProvider: true,
      });
      sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
      sb.tracePath = tracePath;

      const res = await runC80(
        ["pack", "src/Demo/Driver.cs::Driver.Submit", "--wait-ready", "20000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
      assert.strictEqual(res.status, 0, `pack Driver.Submit failed: ${res.stdout} ${res.stderr}`);
      assertValidEnvelope(res, "pack Driver.Submit", "pack");
      assert.strictEqual(res.json.ok, true);

      const r = res.json.result;
      assert.strictEqual(r.languageId, "csharp");
      assert.strictEqual(canon(r.file), canon(path.join(sb.ws, "src/Demo/Driver.cs")));

      // Body (default maxLines: 0 -> untruncated)
      assertBodyResultFields(r.body, {
        label: "pack Driver.Submit body",
        ws: sb.ws,
        fileRel: "src/Demo/Driver.cs",
        diskContent: fx.driverSrc,
      });
      assert.strictEqual(r.body.truncated, false);
      assert.strictEqual(r.body.defLine, fx.lines.driverSubmit);

      // Mined shapes via csTypesInPlay / spanTypesInPlay
      assert.ok(Array.isArray(r.shapes) && r.shapes.length >= 2, `expected mined C# shapes, got ${JSON.stringify(r.shapes)}`);
      const shapeNames = new Set(r.shapes.map((s) => s.typeName));
      for (const expectedType of ["Payload", "CoreRefusal", "MemStore"]) {
        assert.ok(
          shapeNames.has(expectedType),
          `pack shapes missing mined type ${expectedType}; got ${JSON.stringify([...shapeNames])}`
        );
      }
      // BCL Random must NOT pollute shapes or dropped with bogus failures
      assert.ok(!shapeNames.has("Random"), `BCL Random must not appear as a resolved shape: ${JSON.stringify([...shapeNames])}`);

      // Reach includes expression-bodied MemStore.Double with signature trimmed before `=>`
      assert.ok(Array.isArray(r.reach) && r.reach.length >= 1, `expected workspace reach callees, got ${JSON.stringify(r.reach)}`);
      const doubleReach = r.reach.find((e) => e.name === "Double" || e.signature.includes("Double("));
      assert.ok(doubleReach, `expected expression-bodied Double in reach, got ${JSON.stringify(r.reach)}`);
      assert.ok(
        doubleReach.signature.includes("public int Double(int x)"),
        `reach signature for Double unexpected: ${JSON.stringify(doubleReach.signature)}`
      );
      assertNoLeakedTokens(doubleReach.signature, ["=>", "x * 2"], "pack reach expression-bodied Double signature");

      // Callers summary preserves conservative provenZero=false
      assert.ok(r.callers && typeof r.callers === "object", "pack must include callers summary");
      assert.strictEqual(r.callers.blastCount, 1);
      assert.strictEqual(r.callers.provenZero, false);
      assert.strictEqual(r.callers.truncated, false);
      assert.strictEqual(r.callers.entries.length, 1);
      assert.strictEqual(r.callers.entries[0].line, fx.lines.driverSubmitCallInRun);

      // Shell-safe defaults: budget 2000, unlimited body
      assert.ok(r.budget && typeof r.budget === "object", "pack must include budget");
      assert.strictEqual(r.budget.limitTokens, 2000, `pack default budget must be 2000, got ${r.budget.limitTokens}`);
      assert.ok(Number.isInteger(r.budget.usedTokens) && r.budget.usedTokens > 0);
      assert.strictEqual(typeof r.budget.truncated, "boolean");
      assert.ok(Array.isArray(r.budget.dropped));

      // 0-caller method in pack also keeps conservative provenZero=false + unverifiedReason
      const zeroPack = await runC80(["pack", "src/Demo/Types.cs::LogCodec.UnusedHelper", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      assert.strictEqual(zeroPack.status, 0, `pack UnusedHelper failed: ${zeroPack.stdout}`);
      assert.strictEqual(zeroPack.json.result.callers.blastCount, 0);
      assert.deepStrictEqual(zeroPack.json.result.callers.entries, []);
      assert.strictEqual(zeroPack.json.result.callers.provenZero, false);
      assert.ok(
        zeroPack.json.result.callers.unverifiedReason?.includes("roslyn-unverified-warm"),
        `pack 0-caller unverifiedReason mismatch: ${JSON.stringify(zeroPack.json.result.callers)}`
      );

      // Flags: --budget 0 -> limitTokens: null; --no-shapes/--no-reach/--no-callers; --usages --no-callers refuses usage
      const minPack = await runC80(
        ["pack", "src/Demo/Types.cs::LogCodec.UnusedHelper", "--budget", "0", "--no-shapes", "--no-reach", "--no-callers", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
      );
      assert.strictEqual(minPack.status, 0, `minimal pack failed: ${minPack.stdout}`);
      assert.strictEqual(minPack.json.result.budget.limitTokens, null);
      assert.strictEqual(minPack.json.result.shapes, undefined);
      assert.strictEqual(minPack.json.result.reach, undefined);
      assert.strictEqual(minPack.json.result.callers, undefined);

      const badCombo = await runC80(
        ["pack", "src/Demo/Types.cs::LogCodec.UnusedHelper", "--usages", "--no-callers", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
      );
      assertRefusal(badCombo, "pack --usages --no-callers", "pack", "usage");
    });
  });

  await t.test("5.2 unrestored NuGet project emits meta.warnings across shape, outline, body, callers, and pack AND sets roslyn-unrestored-project on 0 callers", async () => {
    await withIsolatedWorkspace("cs-unrestored", async (sb) => {
      const slnText = [
        "Microsoft Visual Studio Solution File, Format Version 12.00",
        'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Unrestored", "src\\Unrestored\\Unrestored.csproj", "{33333333-3333-3333-3333-333333333333}"',
        "EndProject",
        "",
      ].join("\n");

      const csprojText = [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        "    <TargetFramework>net10.0</TargetFramework>",
        "  </PropertyGroup>",
        "  <ItemGroup>",
        '    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />',
        "  </ItemGroup>",
        "</Project>",
        "",
      ].join("\n");

      const appSrc = [
        "namespace UnrestoredApp;",
        "",
        "public sealed class App",
        "{",
        "    public int Unused(int x)",
        "    {",
        "        return x + 1;",
        "    }",
        "}",
        "",
      ].join("\n");

      writeFiles(sb.ws, {
        "Unrestored.sln": slnText,
        "src/Unrestored/Unrestored.csproj": csprojText,
        "src/Unrestored/App.cs": appSrc,
      });

      const appUri = pathToFileURL(path.join(sb.ws, "src/Unrestored/App.cs")).href;
      const appDeclRange = tokenRange(appSrc, /^public sealed class App\b/, "App");
      const unusedSelRange = tokenRange(appSrc, /^\s+public int Unused\(/, "Unused");
      const unusedLine = lineOf(appSrc, /^\s+public int Unused\(/);

      const binDir = mkTempDir("c84p2-unr-bin-");
      const tracePath = path.join(binDir, "roslyn.jsonl");
      const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
        tracePath,
        callHierarchyProvider: true,
        workspaceSymbols: [
          { name: "App", kind: 5, containerName: "in UnrestoredApp (project Unrestored (net10.0))", location: { uri: appUri, range: appDeclRange } },
        ],
        documentSymbolsByUri: {
          [appUri]: wrapNamespace(appSrc, "UnrestoredApp", [
            makeDocSym(appSrc, {
              name: "App",
              kind: 5,
              startPattern: /^public sealed class App\b/,
              token: "App",
              children: [
                makeDocSym(appSrc, { name: "Unused(int) : int", kind: 6, startPattern: /^\s+public int Unused\(/, token: "Unused" }),
              ],
            }),
          ]),
        },
        hoverByIdent: { App: "class UnrestoredApp.App" },
        prepareCallHierarchyByLine: {
          [`${appUri}:${unusedLine - 1}`]: [
            {
              name: "Unused(int)",
              kind: 6,
              uri: appUri,
              range: blockRange(appSrc, /^\s+public int Unused\(/, closingBraceLine(appSrc, /^\s+public int Unused\(/)),
              selectionRange: unusedSelRange,
              data: { key: "App.Unused" },
            },
          ],
        },
        incomingCallsByKey: { "App.Unused": [] },
      });
      sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
      sb.tracePath = tracePath;

      const verbs = [
        { cmd: "shape", args: ["shape", "App", "--lang", "csharp", "--wait-ready", "20000", "--json"] },
        { cmd: "outline", args: ["outline", "src/Unrestored/App.cs", "--json"] },
        { cmd: "body", args: ["body", "src/Unrestored/App.cs::App.Unused", "--json"] },
        { cmd: "callers", args: ["callers", "src/Unrestored/App.cs::App.Unused", "--json"] },
        { cmd: "pack", args: ["pack", "src/Unrestored/App.cs::App.Unused", "--json"] },
      ];

      for (const row of verbs) {
        const res = await runC80(row.args, {
          cwd: sb.ws,
          runtimeDir: sb.runtimeDir,
          envExtra: sb.envExtra,
        });
        recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
        assert.strictEqual(res.status, 0, `unrestored ${row.cmd} failed: ${res.stdout} ${res.stderr}`);
        assertValidEnvelope(res, `unrestored ${row.cmd}`, row.cmd);
        assert.ok(
          res.json.meta.warnings.some((w) => /unrestored|project\.assets\.json|Unrestored\.csproj/i.test(w)),
          `${row.cmd} on unrestored NuGet project must carry an unrestored warning in meta.warnings; got ${JSON.stringify(res.json.meta.warnings)}`
        );
        if (row.cmd === "callers") {
          const r = res.json.result;
          assert.strictEqual(r.provenZero, false);
          assert.ok(
            typeof r.unverifiedReason === "string" &&
              r.unverifiedReason.includes("roslyn-unrestored-project") &&
              r.unverifiedReason.includes("Unrestored.csproj"),
            `unrestored callers unverifiedReason must contain "roslyn-unrestored-project" naming Unrestored.csproj; got ${JSON.stringify(r.unverifiedReason)}`
          );
        }
        if (row.cmd === "pack") {
          const c = res.json.result.callers;
          assert.strictEqual(c.provenZero, false);
          assert.ok(
            typeof c.unverifiedReason === "string" && c.unverifiedReason.includes("roslyn-unrestored-project"),
            `unrestored pack callers.unverifiedReason must contain "roslyn-unrestored-project"; got ${JSON.stringify(c.unverifiedReason)}`
          );
        }
      }
    });
  });

  await t.test("5.3 restored NuGet project (with obj/project.assets.json present) emits no unrestored warning and uses roslyn-unverified-warm", async () => {
    await withIsolatedWorkspace("cs-restored", async (sb) => {
      const appSrc = "namespace RestoredApp;\npublic sealed class App { public int Unused() => 1; }\n";
      writeFiles(sb.ws, {
        "Restored.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Restored", "src\\Restored\\Restored.csproj", "{44444444-4444-4444-4444-444444444444}"\nEndProject\n',
        "src/Restored/Restored.csproj":
          '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.3" /></ItemGroup></Project>\n',
        "src/Restored/obj/project.assets.json": "{}\n",
        "src/Restored/App.cs": appSrc,
      });

      const appUri = pathToFileURL(path.join(sb.ws, "src/Restored/App.cs")).href;
      const unusedRange = tokenRange(appSrc, /public int Unused\(\)/, "Unused");
      const binDir = mkTempDir("c84p2-res-bin-");
      const tracePath = path.join(binDir, "roslyn.jsonl");
      const fakeRoslyn = writeFakeRoslynScript(path.join(binDir, "fake-roslyn"), {
        tracePath,
        callHierarchyProvider: true,
        documentSymbolsByUri: {
          [appUri]: wrapNamespace(appSrc, "RestoredApp", [
            makeDocSym(appSrc, {
              name: "App",
              kind: 5,
              startPattern: /public sealed class App/,
              token: "App",
              children: [
                makeDocSym(appSrc, { name: "Unused() : int", kind: 6, startPattern: /public int Unused\(\)/, token: "Unused" }),
              ],
            }),
          ]),
        },
        prepareCallHierarchyByLine: {
          [`${appUri}:1`]: [
            { name: "Unused()", kind: 6, uri: appUri, range: unusedRange, selectionRange: unusedRange, data: { key: "App.Unused" } },
          ],
        },
        incomingCallsByKey: { "App.Unused": [] },
      });
      sb.envExtra = { C80_ROSLYN_BIN: fakeRoslyn };
      sb.tracePath = tracePath;

      const res = await runC80(
        ["callers", "src/Restored/App.cs::App.Unused", "--wait-ready", "20000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: sb.envExtra }
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
      assert.strictEqual(res.status, 0, `restored callers failed: ${res.stdout} ${res.stderr}`);
      assert.deepStrictEqual(res.json.meta.warnings, [], `restored project must not emit unrestored warnings: ${JSON.stringify(res.json.meta.warnings)}`);
      assert.strictEqual(res.json.result.provenZero, false);
      assert.ok(
        res.json.result.unverifiedReason?.includes("roslyn-unverified-warm"),
        `restored 0-caller must use roslyn-unverified-warm, got ${JSON.stringify(res.json.result.unverifiedReason)}`
      );
    });
  });
});

// ===========================================================================
// Suite 6: Missing Roslyn refusal across ALL 5 Phase 2 verbs
// ===========================================================================

test("Phase 2 [Missing Roslyn refusal]: C80_ROSLYN_BIN=/nonexistent/roslyn-missing refuses shape, outline, body, callers, and pack with exit 2 toolchain-missing", async () => {
  await withIsolatedWorkspace("cs-missing", async (sb) => {
    writeFiles(sb.ws, {
      "Demo.sln": 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Demo", "src\\Demo\\Demo.csproj", "{55555555-5555-5555-5555-555555555555}"\nEndProject\n',
      "src/Demo/Demo.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n',
      "src/Demo/Types.cs": [
        "namespace Dst.Core;",
        "public static class LogCodec",
        "{",
        "    public static byte[] Encode(string msg) => System.Text.Encoding.UTF8.GetBytes(msg);",
        "}",
        "",
      ].join("\n"),
    });

    sb.envExtra = { C80_ROSLYN_BIN: "/nonexistent/roslyn-missing", C80_ROSLYN_DLL: undefined };

    const rows = [
      { cmd: "shape", args: ["shape", "LogCodec", "--lang", "csharp", "--json"] },
      { cmd: "outline", args: ["outline", "src/Demo/Types.cs", "--json"] },
      { cmd: "body", args: ["body", "src/Demo/Types.cs::LogCodec.Encode", "--json"] },
      { cmd: "callers", args: ["callers", "src/Demo/Types.cs::LogCodec.Encode", "--json"] },
      { cmd: "pack", args: ["pack", "src/Demo/Types.cs::LogCodec.Encode", "--json"] },
    ];

    for (const row of rows) {
      const res = await runC80(row.args, {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: sb.envExtra,
      });
      recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
      assertRefusal(res, `missing Roslyn ${row.cmd}`, row.cmd, "toolchain-missing");
      assertToolchainMissingMessage(res.json.error.message, `missing Roslyn ${row.cmd}`);
    }
  });
});

// ===========================================================================
// Suite 7: Live Roslyn sanity check (auto-skipped if dotnet or Roslyn absent)
// ===========================================================================

test("Phase 2 [Live Roslyn sanity]: real Roslyn end-to-end shape, outline, body, callers, pack, and clean reap", async (t) => {
  if (!hasDiscoverableRealRoslyn()) {
    t.skip("real dotnet SDK or Roslyn language server not discoverable on this host");
    return;
  }

  const tfm = detectHostDotnetTfm();

  await withIsolatedWorkspace("cs-live", async (sb) => {
    const partASrc = [
      "namespace LiveDemo;",
      "",
      "using System;",
      "using System.Collections.Generic;",
      "",
      "public enum CoreRefusal",
      "{",
      "    Stopped,",
      "    UnknownId,",
      "    WrongCompletion,",
      "}",
      "",
      "public abstract record CoreCompletion",
      "{",
      "    public sealed record Written(int Bytes) : CoreCompletion;",
      "}",
      "",
      "/// <summary>",
      '/// Stores items and reports <see cref="CoreRefusal"/> failures.',
      "/// </summary>",
      "public partial class MemStore",
      "{",
      "    private readonly List<int> _items = new();",
      "",
      "    public int Count => _items.Count;",
      "",
      "    /// <summary>Process an integer entry.</summary>",
      '    [Obsolete("legacy-int")]',
      "    public int Process(int x)",
      "    {",
      "        _items.Add(x);",
      "        return x + 1;",
      "    }",
      "",
      "    public int Process(string s)",
      "    {",
      "        return s.Length;",
      "    }",
      "}",
      "",
      "file class FileScopedSecret",
      "{",
      "    public int Hidden() => 99;",
      "}",
      "",
    ].join("\n");

    const partBSrc = [
      "namespace LiveDemo;",
      "",
      "using System;",
      "",
      "public partial class MemStore",
      "{",
      "    public Random Rng { get; } = new Random(1);",
      "}",
      "",
    ].join("\n");

    const driverSrc = [
      "namespace LiveDemo;",
      "",
      "public static class Driver",
      "{",
      "    public static CoreRefusal Run(MemStore store)",
      "    {",
      "        var n = store.Process(store.Count);",
      "        return n > 0 ? CoreRefusal.Stopped : CoreRefusal.UnknownId;",
      "    }",
      "}",
      "",
    ].join("\n");

    writeFiles(sb.ws, {
      "LiveDemo.sln": [
        "Microsoft Visual Studio Solution File, Format Version 12.00",
        'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "LiveDemo", "src\\LiveDemo\\LiveDemo.csproj", "{66666666-6666-6666-6666-666666666666}"',
        "EndProject",
        "",
      ].join("\n"),
      "src/LiveDemo/LiveDemo.csproj": [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        `    <TargetFramework>${tfm}</TargetFramework>`,
        "    <OutputType>Library</OutputType>",
        "    <Nullable>enable</Nullable>",
        "  </PropertyGroup>",
        "</Project>",
        "",
      ].join("\n"),
      "src/LiveDemo/MemStore.PartA.cs": partASrc,
      "src/LiveDemo/MemStore.PartB.cs": partBSrc,
      "src/LiveDemo/Driver.cs": driverSrc,
    });

    // Offline restore of zero-NuGet SDK project so Roslyn gets full MSBuild metadata.
    const restore = spawnSync("dotnet", ["restore", path.join(sb.ws, "src/LiveDemo/LiveDemo.csproj")], {
      cwd: sb.ws,
      encoding: "utf8",
      timeout: 60000,
    });
    assert.strictEqual(restore.status, 0, `fixture dotnet restore failed: ${restore.stdout}\n${restore.stderr}`);

    // Explicitly unset overrides so real Roslyn auto-discovery runs.
    sb.envExtra = { C80_ROSLYN_BIN: undefined, C80_ROSLYN_DLL: undefined };

    const logsBefore = new Set(listCsLspLogDirs());

    // 1. shape enum CoreRefusal
    const enumRes = await runC80(["shape", "CoreRefusal", "--lang", "csharp", "--wait-ready", "60000", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
      timeoutMs: 90000,
    });
    const daemonPid = recordDaemonPidSync(sb.ws, sb.runtimeDir, sb.envExtra);
    assert.strictEqual(enumRes.status, 0, `live shape CoreRefusal failed: ${enumRes.stdout} ${enumRes.stderr}`);
    assertValidEnvelope(enumRes, "live shape CoreRefusal", "shape");
    assert.strictEqual(enumRes.json.result.importLine, "using LiveDemo;");
    for (const v of ["Stopped", "UnknownId", "WrongCompletion"]) {
      assert.ok(enumRes.json.result.block.includes(v), `live enum shape missing ${v}:\n${enumRes.json.result.block}`);
    }

    // 2. shape nested CoreCompletion.Written
    const nestedRes = await runC80(["shape", "CoreCompletion.Written", "--lang", "csharp", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(nestedRes.status, 0, `live shape CoreCompletion.Written failed: ${nestedRes.stdout} ${nestedRes.stderr}`);
    assert.ok(nestedRes.json.result.block.includes("Written"), `live nested shape missing Written:\n${nestedRes.json.result.block}`);

    // 3. shape partial MemStore (zero false ambiguity, BCL Random not in dropped/droppedBy)
    const partialRes = await runC80(["shape", "MemStore", "--lang", "csharp", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(partialRes.status, 0, `live shape partial MemStore failed: ${partialRes.stdout} ${partialRes.stderr}`);
    assert.ok(!(partialRes.json.result.dropped || []).includes("Random"), `live BCL Random polluted dropped: ${JSON.stringify(partialRes.json.result.dropped)}`);
    assert.ok(
      !(partialRes.json.result.droppedBy || []).some((d) => d.name === "Random"),
      `live BCL Random polluted droppedBy: ${JSON.stringify(partialRes.json.result.droppedBy)}`
    );

    // 4. outline MemStore.PartA.cs
    const outRes = await runC80(["outline", "src/LiveDemo/MemStore.PartA.cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(outRes.status, 0, `live outline failed: ${outRes.stdout} ${outRes.stderr}`);
    const outR = outRes.json.result;
    assertOutlineResultFields(outR, {
      label: "live outline MemStore.PartA.cs",
      ws: sb.ws,
      fileRel: "src/LiveDemo/MemStore.PartA.cs",
      diskContent: partASrc,
    });
    assert.ok(!outR.symbols.some((s) => s.qualifiedName === "LiveDemo"), "live outline must unwrap namespace");
    const liveCount = findOutlineSymbol(outR.symbols, "MemStore.Count");
    assert.ok(liveCount, "live outline missing MemStore.Count");
    assertNoLeakedTokens(liveCount.signature, ["=>", "_items.Count"], "live Count signature");
    const liveMemStore = findOutlineSymbol(outR.symbols, "MemStore");
    assert.strictEqual(liveMemStore?.doc, "Stores items and reports CoreRefusal failures.");
    const liveFileSecret = findOutlineSymbol(outR.symbols, "FileScopedSecret");
    assert.strictEqual(liveFileSecret?.exported, false, "live file-scoped class must have exported === false");
    assert.ok(findOutlineSymbol(outR.symbols, "MemStore.Process(int)"), "live outline missing MemStore.Process(int)");
    assert.ok(findOutlineSymbol(outR.symbols, "MemStore.Process(string)"), "live outline missing MemStore.Process(string)");

    // 5. body overload + --no-doc keeping [Obsolete] + bare overload refusal
    const bodyNoDoc = await runC80(["body", "src/LiveDemo/MemStore.PartA.cs::MemStore.Process(int)", "--no-doc", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(bodyNoDoc.status, 0, `live body Process(int) --no-doc failed: ${bodyNoDoc.stdout}`);
    assertNoLeakedTokens(bodyNoDoc.json.result.body, ["/// <summary>", "Process an integer entry"], "live --no-doc");
    assert.ok(bodyNoDoc.json.result.body.includes('[Obsolete("legacy-int")]'), "live --no-doc must preserve [Obsolete]");

    const bodyAmbig = await runC80(["body", "src/LiveDemo/MemStore.PartA.cs::MemStore.Process", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assertRefusal(bodyAmbig, "live body bare overload", "body", "ambiguous-symbol");

    // 6. callers hit + 0-caller conservative provenZero=false
    const callHit = await runC80(["callers", "src/LiveDemo/MemStore.PartA.cs::MemStore.Process(int)", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(callHit.status, 0, `live callers Process(int) failed: ${callHit.stdout}`);
    assert.strictEqual(callHit.json.result.provenZero, false);
    assert.ok(callHit.json.result.callers.length >= 1, `expected Driver.Run caller, got ${JSON.stringify(callHit.json.result)}`);

    const callZero = await runC80(["callers", "src/LiveDemo/MemStore.PartA.cs::MemStore.Process(string)", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(callZero.status, 0, `live callers Process(string) failed: ${callZero.stdout}`);
    assert.deepStrictEqual(callZero.json.result.callers, []);
    assert.strictEqual(callZero.json.result.provenZero, false);
    assert.ok(
      callZero.json.result.unverifiedReason?.includes("roslyn-unverified-warm"),
      `live 0-caller unverifiedReason mismatch: ${JSON.stringify(callZero.json.result.unverifiedReason)}`
    );

    // 7. pack on Driver.Run
    const packRes = await runC80(["pack", "src/LiveDemo/Driver.cs::Driver.Run", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(packRes.status, 0, `live pack Driver.Run failed: ${packRes.stdout} ${packRes.stderr}`);
    assert.strictEqual(packRes.json.result.languageId, "csharp");
    assert.strictEqual(packRes.json.result.callers.provenZero, false);
    assert.strictEqual(packRes.json.result.budget.limitTokens, 2000);
    assert.ok(Array.isArray(packRes.json.result.shapes) && packRes.json.result.shapes.length >= 1, "live pack should resolve mined shapes");

    // 8. Stop daemon & verify clean reap + zero leftover cs-lsp-log-* dirs
    const stopRes = await runC80(["stop", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(stopRes.status, 0, `live stop failed: ${stopRes.stdout}`);
    if (daemonPid) {
      assert.strictEqual(await waitDead(daemonPid, 5000), true, `live c80d pid ${daemonPid} must exit on stop`);
    }
    const leftoverLogs = listCsLspLogDirs().filter((d) => !logsBefore.has(d));
    assert.deepStrictEqual(leftoverLogs, [], `c80 stop must clean up /tmp/cs-lsp-log-* dirs; leftover: ${JSON.stringify(leftoverLogs)}`);
  });
});
