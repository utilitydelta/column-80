"use strict";

// Contract & smoke tests for c80 0.12.0 Antigravity support:
//   1. Fail-fast on socket EPERM/EACCES (no 15s hang, no retry, no leaked daemon).
//   2. `c80 mcp` stdio JSON-RPC 2.0 server (11 read-only tools, pure stdout, cwd != root).
//   3. `c80 antigravity install` / `uninstall` (plugin layout, symlink escape guard,
//      zero daemon spawn, `agy plugin validate --strict` when `agy` is installed).
//
// Run: SKIP_LIVE=1 node --test test/c80-antigravity-mcp.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const VERSION_TS_PATH = path.join(REPO_ROOT, "src", "cli", "version.ts");
const EXPECTED_VERSION = (() => {
  const m = fs.readFileSync(VERSION_TS_PATH, "utf8").match(/C80_VERSION\s*=\s*"([^"]+)"/);
  assert.ok(m, "C80_VERSION must be declared in src/cli/version.ts");
  return m[1];
})();

const tempDirs = [];

function mkTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80-agy-rt-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function runC80(args, { cwd = REPO_ROOT, runtimeDir, extraEnv = {}, timeout = 20000 } = {}) {
  const env = { ...process.env, ...extraEnv };
  if (runtimeDir !== undefined) {
    env.C80_RUNTIME_DIR = runtimeDir;
  }
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  let json = null;
  const trimmed = (res.stdout || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = null;
    }
  }
  return { ...res, json };
}

function stopDaemon(runtimeDir, root) {
  try {
    runC80(["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 10000 });
  } catch {
    // best effort
  }
}

async function sendMcpSession(messages, { cwd = REPO_ROOT, runtimeDir, timeout = 30000 } = {}) {
  const env = { ...process.env };
  if (runtimeDir !== undefined) {
    env.C80_RUNTIME_DIR = runtimeDir;
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, "mcp"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`c80 mcp timed out after ${timeout}ms; stderr=${stderr}`));
    }, timeout);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    for (const msg of messages) {
      child.stdin.write(typeof msg === "string" ? msg : `${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

function parseJsonLines(stdout) {
  const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  return lines.map((line, i) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`stdout line ${i + 1} is not valid JSON: ${JSON.stringify(line)} (${err.message})`);
    }
  });
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fail-fast: socket EPERM fails in under 2s with actionable Antigravity MCP error and no retry", () => {
  const ws = mkTempDir("c80-eperm-ws-");
  const rt = mkRuntimeDir("c80-eperm-rt-");
  fs.writeFileSync(path.join(ws, "app.py"), "def greet():\n    return 1\n", "utf8");

  // Preload forces net.connect on a Unix socket to fail with EPERM deterministically
  // on every OS (macOS, Linux, Windows) without touching real sandbox config.
  const preload = path.join(mkTempDir("c80-eperm-pre-"), "deny-connect.cjs");
  fs.writeFileSync(
    preload,
    [
      'const net = require("net");',
      'const { EventEmitter } = require("events");',
      'const code = process.env.C80_TEST_DENY_CODE || "EPERM";',
      "net.connect = function () {",
      "  const sock = new EventEmitter();",
      "  sock.write = () => false;",
      "  sock.destroy = () => sock;",
      "  sock.setTimeout = () => sock;",
      "  sock.removeAllListeners = () => EventEmitter.prototype.removeAllListeners.call(sock);",
      "  process.nextTick(() => {",
      '    const err = new Error(`connect ${code} mock.sock`);',
      "    err.code = code;",
      '    err.syscall = "connect";',
      '    sock.emit("error", err);',
      '    sock.emit("close");',
      "  });",
      "  return sock;",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );

  for (const code of ["EPERM", "EACCES"]) {
    const start = Date.now();
    const res = runC80(["outline", "--root", ws, "app.py", "--json"], {
      cwd: ws,
      runtimeDir: rt,
      extraEnv: {
        NODE_OPTIONS: `--require ${preload}`,
        C80_TEST_DENY_CODE: code,
      },
      timeout: 8000,
    });
    const elapsedMs = Date.now() - start;
    assert.strictEqual(res.status, 2, `[${code}] expected exit 2, got ${res.status}: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.ok(elapsedMs < 2000, `[${code}] must fail fast in < 2000ms, took ${elapsedMs}ms`);
    assert.ok(res.json && res.json.ok === false, `[${code}] expected error envelope: ${res.stdout}`);
    assert.strictEqual(res.json.error.code, "daemon-error");
    assert.match(res.json.error.message, new RegExp(code));
    assert.match(res.json.error.message, /c80 antigravity install/i);
    assert.match(res.json.error.message, /MCP/i);
    assert.ok(!res.json.error.message.includes("within 15000ms"), `[${code}] must not wait 15s`);
    assert.ok(!res.json.error.message.includes("did not start"), `[${code}] must not report misleading did not start`);

    // With a socket present, status warns about EPERM instead of silently claiming stopped,
    // and stop refuses with exit 2 without deleting socket/lock files.
    const probeSt = runC80(["status", "--root", ws, "--json"], { cwd: ws, runtimeDir: rt, timeout: 8000 });
    const sockFile = probeSt.json.result.socketPath;
    const lockDir = sockFile.replace(/\.sock$/, ".lock");
    fs.writeFileSync(sockFile, "", "utf8");
    fs.mkdirSync(lockDir, { recursive: true });
    try {
      const stRes = runC80(["status", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: rt,
        extraEnv: { NODE_OPTIONS: `--require ${preload}`, C80_TEST_DENY_CODE: code },
        timeout: 8000,
      });
      assert.strictEqual(stRes.status, 0);
      assert.ok(stRes.json.meta.warnings.some((w) => w.includes(code)), `[${code}] status must warn on ${code}`);

      const stopRes = runC80(["stop", "--root", ws, "--json"], {
        cwd: ws,
        runtimeDir: rt,
        extraEnv: { NODE_OPTIONS: `--require ${preload}`, C80_TEST_DENY_CODE: code },
        timeout: 8000,
      });
      assert.strictEqual(stopRes.status, 2, `[${code}] stop must refuse under ${code}: ${stopRes.stdout}`);
      assert.strictEqual(stopRes.json.error.code, "daemon-error");
      assert.strictEqual(fs.existsSync(sockFile), true, `[${code}] stop must not unlink socket under ${code}`);
      assert.strictEqual(fs.existsSync(lockDir), true, `[${code}] stop must not unlink lock under ${code}`);
    } finally {
      fs.rmSync(sockFile, { force: true });
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  }

  // stat() EPERM on runtime dir also fails fast instead of being swallowed as ENOENT.
  const statPreload = path.join(mkTempDir("c80-eperm-stat-"), "deny-stat.cjs");
  fs.writeFileSync(
    statPreload,
    [
      'const fs = require("fs");',
      "const orig = fs.lstatSync;",
      "fs.lstatSync = function (p) {",
      '  if (typeof p === "string" && p.includes("c80-statdeny")) {',
      '    const err = new Error(`EPERM: operation not permitted, lstat ${p}`);',
      '    err.code = "EPERM";',
      "    throw err;",
      "  }",
      "  return orig.apply(fs, arguments);",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );
  const fakeRt = path.join(mkTempDir("c80-statdeny-"), "rt");
  const statRes = runC80(["outline", "--root", ws, "app.py", "--json"], {
    cwd: ws,
    runtimeDir: fakeRt,
    extraEnv: { NODE_OPTIONS: `--require ${statPreload}` },
    timeout: 8000,
  });
  assert.strictEqual(statRes.status, 2);
  assert.strictEqual(statRes.json.error.code, "daemon-error");
  assert.match(statRes.json.error.message, /EPERM/);
});

test("c80 mcp: initializes cleanly, lists 11 read-only tools, handles errors, and keeps stdout pure JSON-RPC", async () => {
  const rt = mkRuntimeDir("c80-mcp-proto-");
  const session = await sendMcpSession(
    [
      "\n",
      "{bad json\n",
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01", capabilities: {} } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: 3, method: "resources/list" },
      { jsonrpc: "2.0", id: 4, method: "prompts/list" },
      { jsonrpc: "2.0", id: 5, method: "tools/list" },
      { jsonrpc: "2.0", id: 6, method: "unknown/method" },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "c80_outline", arguments: { targets: ["a.py"] } } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "c80_outline", arguments: { root: "relative/path", targets: ["a.py"] } } },
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "c80_status", arguments: { root: REPO_ROOT, bogus: true } } },
      { jsonrpc: "1.0", id: 11, method: "ping" },
    ],
    { runtimeDir: rt },
  );

  assert.strictEqual(session.code, 0, `c80 mcp exited ${session.code}; stderr=${session.stderr}`);
  const replies = parseJsonLines(session.stdout);
  const byId = new Map(replies.filter((r) => "id" in r && r.id !== null).map((r) => [r.id, r]));

  // Parse error for invalid JSON line
  const parseErr = replies.find((r) => r.error && r.error.code === -32700);
  assert.ok(parseErr, "expected JSON-RPC -32700 parse error");

  // initialize negotiates unsupported version back to 2025-03-26
  assert.strictEqual(byId.get(1).result.protocolVersion, "2025-03-26");
  assert.strictEqual(byId.get(1).result.serverInfo.name, "c80");
  assert.strictEqual(byId.get(1).result.serverInfo.version, EXPECTED_VERSION);

  // ping / resources / prompts
  assert.deepStrictEqual(byId.get(2).result, {});
  assert.deepStrictEqual(byId.get(3).result, { resources: [] });
  assert.deepStrictEqual(byId.get(4).result, { prompts: [] });

  // tools/list: 9 strictly read-only tools + c80_warm (non-readOnly idempotent) + c80_verify (non-readOnly non-idempotent)
  const tools = byId.get(5).result.tools;
  const expectedNames = [
    "c80_body",
    "c80_callers",
    "c80_find",
    "c80_outline",
    "c80_pack",
    "c80_refs",
    "c80_shape",
    "c80_stats",
    "c80_status",
    "c80_verify",
    "c80_warm",
  ];
  assert.deepStrictEqual(tools.map((t) => t.name).sort(), expectedNames);
  for (const tool of tools) {
    const expectedAnnotations =
      tool.name === "c80_verify"
        ? { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
        : tool.name === "c80_warm"
          ? { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
          : { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    assert.deepStrictEqual(tool.annotations, expectedAnnotations, `unexpected annotations on ${tool.name}`);
    assert.ok(tool.inputSchema && tool.inputSchema.properties && tool.inputSchema.properties.root, `${tool.name} must require root`);
    assert.ok((tool.inputSchema.required || []).includes("root"), `${tool.name} must list root in required`);
  }
  const statsTool = tools.find((t) => t.name === "c80_stats");
  assert.strictEqual(statsTool.inputSchema.properties.reset, undefined, "c80_stats MCP tool must not expose reset");

  // unknown method & unknown tool
  assert.strictEqual(byId.get(6).error.code, -32601);
  assert.strictEqual(byId.get(7).error.code, -32602);

  // missing root, relative root, unknown arg return isError tool result
  assert.strictEqual(byId.get(8).result.isError, true);
  assert.match(byId.get(8).result.content[0].text, /root/i);
  assert.strictEqual(byId.get(9).result.isError, true);
  assert.match(byId.get(9).result.content[0].text, /absolute/i);
  assert.strictEqual(byId.get(10).result.isError, true);
  assert.match(byId.get(10).result.content[0].text, /unknown argument/i);

  // invalid jsonrpc version
  assert.strictEqual(byId.get(11).error.code, -32600);

  // Protocol-only calls must never spawn c80d
  assert.deepStrictEqual(fs.readdirSync(rt), [], "initialize/tools/list/missing-root must not spawn c80d");
});

test("c80 mcp: executes c80_status, c80_outline, c80_body, c80_stats with cwd != root", async () => {
  const ws = mkTempDir("c80-mcp-ws-");
  const unrelatedCwd = mkTempDir("c80-mcp-cwd-");
  const rt = mkRuntimeDir("c80-mcp-live-rt-");
  fs.writeFileSync(
    path.join(ws, "app.py"),
    [
      "def helper(x: int) -> int:",
      "    return x + 1",
      "",
      "def main() -> int:",
      "    return helper(41)",
      "",
    ].join("\n"),
    "utf8",
  );

  try {
    const session = await sendMcpSession(
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "c80_status", arguments: { root: ws } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "c80_outline", arguments: { root: ws, targets: ["app.py"] } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "c80_body", arguments: { root: ws, targets: ["app.py::helper"] } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "c80_stats", arguments: { root: ws } } },
      ],
      { cwd: unrelatedCwd, runtimeDir: rt, timeout: 45000 },
    );

    assert.strictEqual(session.code, 0, `c80 mcp exited ${session.code}; stderr=${session.stderr}`);
    const byId = new Map(parseJsonLines(session.stdout).map((r) => [r.id, r]));

    assert.strictEqual(byId.get(2).result.isError, false);
    assert.match(byId.get(2).result.content[0].text, /stopped/);

    assert.strictEqual(byId.get(3).result.isError, false, byId.get(3).result.content[0].text);
    assert.match(byId.get(3).result.content[0].text, /helper/);
    assert.match(byId.get(3).result.content[0].text, /main/);

    assert.strictEqual(byId.get(4).result.isError, false, byId.get(4).result.content[0].text);
    assert.match(byId.get(4).result.content[0].text, /return x \+ 1/);

    assert.strictEqual(byId.get(5).result.isError, false, byId.get(5).result.content[0].text);
    assert.match(byId.get(5).result.content[0].text, /outline/);
  } finally {
    stopDaemon(rt, ws);
  }
});

test("c80 antigravity install / uninstall writes valid plugin, guards symlink escapes, and never spawns c80d", () => {
  const cfgDir = mkTempDir("c80-agy-cfg-");
  const rt = mkRuntimeDir("c80-agy-inst-rt-");

  const installRes = runC80(["antigravity", "install", "--dir", cfgDir, "--json"], {
    runtimeDir: rt,
    extraEnv: { SECRET_TOKEN_SHOULD_NOT_LEAK: "super-secret" },
  });
  assert.strictEqual(installRes.status, 0, installRes.stderr || installRes.stdout);
  assert.strictEqual(installRes.json.ok, true);
  assert.strictEqual(installRes.json.command, "antigravity");

  const pluginDir = path.join(cfgDir, "plugins", "c80");
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  assert.strictEqual(manifest.name, "c80");
  assert.strictEqual(manifest.version, EXPECTED_VERSION);

  const mcpPath = path.join(pluginDir, "mcp_config.json");
  const mcpText = fs.readFileSync(mcpPath, "utf8");
  if (process.platform !== "win32") {
    assert.strictEqual(fs.statSync(mcpPath).mode & 0o777, 0o600, "mcp_config.json must be mode 0600");
  }
  assert.ok(!mcpText.includes("super-secret"), "mcp_config.json must never leak caller tokens");
  const mcpCfg = JSON.parse(mcpText);
  assert.strictEqual(mcpCfg.mcpServers.c80.command, process.execPath);
  assert.strictEqual(mcpCfg.mcpServers.c80.args[1], "mcp");
  assert.ok(fs.existsSync(mcpCfg.mcpServers.c80.args[0]), "mcp_config.json must point to existing c80.cjs");

  const ruleText = fs.readFileSync(path.join(pluginDir, "rules", "AGENTS.md"), "utf8");
  assert.match(ruleText, /c80_find/);
  assert.match(ruleText, /c80_outline/);

  const skillText = fs.readFileSync(path.join(pluginDir, "skills", "c80", "SKILL.md"), "utf8");
  assert.match(skillText, /^---\nname:\s*c80\n/);
  assert.ok(Buffer.byteLength(skillText, "utf8") < 24000, "plugin SKILL.md must be under 24,000 bytes");
  assert.match(skillText, /c80_outline/);

  // Validate with real `agy plugin validate --strict` if available.
  const whichAgy = spawnSync("agy", ["--help"], { encoding: "utf8" });
  if (whichAgy.status === 0) {
    const val = spawnSync("agy", ["plugin", "validate", "--strict", pluginDir], { encoding: "utf8" });
    assert.strictEqual(val.status, 0, `agy plugin validate --strict failed:\n${val.stdout}\n${val.stderr}`);
  }

  // Uninstall is clean and idempotent.
  const unRes = runC80(["antigravity", "uninstall", "--dir", cfgDir, "--json"], { runtimeDir: rt });
  assert.strictEqual(unRes.status, 0, unRes.stderr || unRes.stdout);
  assert.ok(!fs.existsSync(pluginDir), "uninstall must remove plugins/c80");

  const unAgain = runC80(["antigravity", "uninstall", "--dir", cfgDir, "--json"], { runtimeDir: rt });
  assert.strictEqual(unAgain.status, 0, unAgain.stderr || unAgain.stdout);

  // Symlink escape guard refuses before writing anything outside cfgDir.
  const escCfg = mkTempDir("c80-agy-esc-");
  const outside = mkTempDir("c80-agy-outside-");
  fs.symlinkSync(outside, path.join(escCfg, "plugins"));
  const escRes = runC80(["antigravity", "install", "--dir", escCfg, "--json"], { runtimeDir: rt });
  assert.strictEqual(escRes.status, 2, `symlink escape must exit 2: ${escRes.stdout}`);
  assert.match(escRes.json.error.message, /symlink/i);
  assert.deepStrictEqual(fs.readdirSync(outside), [], "must write nothing outside config dir");

  const escUn = runC80(["antigravity", "uninstall", "--dir", escCfg, "--json"], { runtimeDir: rt });
  assert.strictEqual(escUn.status, 2, `uninstall symlink escape must exit 2: ${escUn.stdout}`);

  // In-dir symlink to parent or global config file must never delete cfgDir or overwrite global config.
  const parentCfg = mkTempDir("c80-agy-parent-");
  fs.mkdirSync(path.join(parentCfg, "plugins"), { recursive: true });
  fs.writeFileSync(path.join(parentCfg, "keep.txt"), "do not delete", "utf8");
  fs.symlinkSync("..", path.join(parentCfg, "plugins", "c80"));
  const parentUn = runC80(["antigravity", "uninstall", "--dir", parentCfg, "--json"], { runtimeDir: rt });
  assert.strictEqual(parentUn.status, 2, `uninstall symlink-to-.. must exit 2: ${parentUn.stdout}`);
  assert.strictEqual(fs.readFileSync(path.join(parentCfg, "keep.txt"), "utf8"), "do not delete");
  const parentIn = runC80(["antigravity", "install", "--dir", parentCfg, "--json"], { runtimeDir: rt });
  assert.strictEqual(parentIn.status, 2, `install symlink-to-.. must exit 2: ${parentIn.stdout}`);

  const leafCfg = mkTempDir("c80-agy-leaf-");
  fs.mkdirSync(path.join(leafCfg, "plugins", "c80"), { recursive: true });
  fs.writeFileSync(path.join(leafCfg, "mcp_config.json"), "precious", "utf8");
  fs.symlinkSync("../../mcp_config.json", path.join(leafCfg, "plugins", "c80", "mcp_config.json"));
  const leafIn = runC80(["antigravity", "install", "--dir", leafCfg, "--json"], { runtimeDir: rt });
  assert.strictEqual(leafIn.status, 2, `install leaf symlink must exit 2: ${leafIn.stdout}`);
  assert.strictEqual(fs.readFileSync(path.join(leafCfg, "mcp_config.json"), "utf8"), "precious");

  // Zero daemon spawn across all antigravity calls.
  assert.deepStrictEqual(fs.readdirSync(rt), [], "c80 antigravity must not spawn c80d");
});
