"use strict";

// Adversarial Review (Loop 1) failing reproduction tests for session-v87 Phase 2 (`c80 refs`).
// Every test in this file reproduces an empirically verified defect (P2-F1..P2-F7)
// in the Phase 2 implementation and MUST fail RED against the unfixed tree.
//
// Run: SKIP_LIVE=1 node --test test/c80-v87-p2-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH ? `${NODE_BIN}${path.delimiter}${process.env.PATH}` : NODE_BIN;

const { mod, cleanup } = bundleCore(
  "c80-v87-p2-adv",
  [
    'export { anchorIdentifierColumn, extractDeclaredIdentifierOnLine, narrowAnySymbolCursor, resolveAnySymbolTarget } from "../src/cli/addressing";',
    'export { findCSharpTestMethodSpans, isTestReferenceSite } from "../src/cli/callersCore";',
    'export { refsWithExtractor } from "../src/cli/refsCore";',
    "",
  ].join("\n"),
);

const tmpDirs = [];
const activeSandboxes = new Set();
const trackedPids = new Set();

function makeTmpDir(prefix) {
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

function linkTypeScript(ws) {
  assert.ok(fs.existsSync(TYPESCRIPT_DIR), `typescript missing at ${TYPESCRIPT_DIR}`);
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT_DIR, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
}

function buildCliEnv(runtimeDir, envExtra = {}) {
  const env = {
    ...process.env,
    PATH: PATH_WITH_BIN,
    C80_RUNTIME_DIR: runtimeDir,
    C80_IDLE_MS: "600000",
  };
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 45000 }) {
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

function readPidLog(pidLog) {
  if (!pidLog || !fs.existsSync(pidLog)) return [];
  return fs
    .readFileSync(pidLog, "utf8")
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 1);
}

async function cleanupSandbox(sb) {
  if (!activeSandboxes.has(sb)) return;
  activeSandboxes.delete(sb);
  try {
    const st = await runC80(["status", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
      timeoutMs: 10000,
    });
    if (st.json?.result?.pid) trackedPids.add(st.json.result.pid);
  } catch {
    // ignore
  }
  try {
    await runC80(["stop", "--root", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
      timeoutMs: 10000,
    });
  } catch {
    // ignore
  }
  for (const pidLog of sb.pidLogs) {
    for (const pid of readPidLog(pidLog)) {
      trackedPids.add(pid);
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
}

async function withIsolatedWorkspace(tag, fn) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c87p2a-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c87p2a-${tag}-w-`)));
  initGitRepo(ws);
  const sb = { runtimeDir, ws, envExtra: {}, pidLogs: [] };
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
      // gone
    }
  }
  cleanup();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ===========================================================================
// P2-F1: Stdio LSP JSON-RPC errors (while process stays alive) are swallowed
//        by frozen src/core/* extractors and return [] -> c80 refs lies
//        `provenZero: true` on a failed LSP request! Also non-array replies
//        from `extractor.references()` crash `refsWithExtractor`.
// ===========================================================================

test("P2-F1a [CLI E2E rust-analyzer]: JSON-RPC error on textDocument/references while LSP stays alive must NEVER claim provenZero: true", async () => {
  await withIsolatedWorkspace("raerr", async (sb) => {
    const binDir = path.join(sb.runtimeDir, "bin");
    const pidLog = path.join(sb.runtimeDir, "ra.pids");
    sb.pidLogs.push(pidLog);
    fs.mkdirSync(binDir, { recursive: true });

    fs.writeFileSync(
      path.join(binDir, "rust-analyzer"),
      `#!${process.execPath}
"use strict";
const fs = require("fs");
if (process.env.FAKE_PID_LOG) {
  try { fs.appendFileSync(process.env.FAKE_PID_LOG, String(process.pid) + "\\n"); } catch {}
}
const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"));
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 2, documentSymbolProvider: true, referencesProvider: true } } });
    } else if (msg.method === "initialized") {
      send({ jsonrpc: "2.0", method: "$/progress", params: { token: "rustAnalyzer/cachePriming", value: { kind: "begin", title: "Indexing" } } });
      send({ jsonrpc: "2.0", method: "$/progress", params: { token: "rustAnalyzer/cachePriming", value: { kind: "end" } } });
    } else if (msg.method === "rust-analyzer/analyzerStatus") {
      send({ jsonrpc: "2.0", id: msg.id, result: "ready" });
    } else if (msg.method === "textDocument/documentSymbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [
        {
          name: "Shard",
          kind: 23,
          range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
          selectionRange: { start: { line: 0, character: 11 }, end: { line: 0, character: 16 } },
          children: [
            {
              name: "seal_spare",
              kind: 8,
              range: { start: { line: 1, character: 4 }, end: { line: 1, character: 27 } },
              selectionRange: { start: { line: 1, character: 15 }, end: { line: 1, character: 25 } },
              children: [],
            },
          ],
        },
      ] });
    } else if (msg.method === "textDocument/references") {
      // Return a JSON-RPC error (e.g. ContentModified / InternalError) while STAYING ALIVE!
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32802, message: "content modified" } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
      { mode: 0o755 },
    );

    writeFiles(sb.ws, {
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub struct Shard {\n    pub(super) seal_spare: usize,\n}\n",
    });

    sb.envExtra = { PATH: `${binDir}${path.delimiter}${PATH_WITH_BIN}`, FAKE_PID_LOG: pidLog };
    const res = await runC80(["refs", "src/lib.rs::Shard::seal_spare", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });

    if (res.status === 0) {
      assert.strictEqual(
        res.json?.result?.provenZero,
        false,
        `failed textDocument/references JSON-RPC reply must NEVER report provenZero: true (got ${JSON.stringify(res.json?.result)})`,
      );
      assert.ok(
        typeof res.json?.result?.unverifiedReason === "string" && res.json.result.unverifiedReason.length > 0,
        "failed textDocument/references JSON-RPC reply must report a non-empty unverifiedReason",
      );
    } else {
      assert.strictEqual(res.status, 2);
    }
  });
});

test("P2-F1b [CLI E2E gopls]: JSON-RPC error on textDocument/references while LSP stays alive must NEVER claim provenZero: true", async () => {
  await withIsolatedWorkspace("goerr", async (sb) => {
    const binDir = path.join(sb.runtimeDir, "bin");
    const pidLog = path.join(sb.runtimeDir, "gopls.pids");
    sb.pidLogs.push(pidLog);
    fs.mkdirSync(binDir, { recursive: true });

    fs.writeFileSync(
      path.join(binDir, "gopls"),
      `#!${process.execPath}
"use strict";
const fs = require("fs");
if (process.argv.includes("version")) {
  process.stdout.write("golang.org/x/tools/gopls v0.16.0\\n");
  process.exit(0);
}
if (process.env.FAKE_PID_LOG) {
  try { fs.appendFileSync(process.env.FAKE_PID_LOG, String(process.pid) + "\\n"); } catch {}
}
const send = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"));
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 2, documentSymbolProvider: true, referencesProvider: true } } });
    } else if (msg.method === "textDocument/documentSymbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [
        {
          name: "Config",
          kind: 23,
          range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
          selectionRange: { start: { line: 2, character: 5 }, end: { line: 2, character: 11 } },
          children: [
            {
              name: "MaxRetries",
              kind: 8,
              range: { start: { line: 3, character: 1 }, end: { line: 3, character: 15 } },
              selectionRange: { start: { line: 3, character: 1 }, end: { line: 3, character: 11 } },
              children: [],
            },
          ],
        },
      ] });
    } else if (msg.method === "textDocument/references") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "internal gopls failure" } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
      { mode: 0o755 },
    );

    writeFiles(sb.ws, {
      "go.mod": "module example.com/demo\n\ngo 1.21\n",
      "types.go": "package demo\n\ntype Config struct {\n\tMaxRetries int\n}\n",
    });

    sb.envExtra = { PATH: `${binDir}${path.delimiter}${PATH_WITH_BIN}`, FAKE_PID_LOG: pidLog };
    const res = await runC80(["refs", "types.go::Config::MaxRetries", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });

    if (res.status === 0) {
      assert.strictEqual(
        res.json?.result?.provenZero,
        false,
        `failed gopls textDocument/references JSON-RPC reply must NEVER report provenZero: true (got ${JSON.stringify(res.json?.result)})`,
      );
      assert.ok(
        typeof res.json?.result?.unverifiedReason === "string" && res.json.result.unverifiedReason.length > 0,
        "failed gopls textDocument/references JSON-RPC reply must report a non-empty unverifiedReason",
      );
    } else {
      assert.strictEqual(res.status, 2);
    }
  });
});

test("P2-F1c [refsCore]: non-array / undefined reply from extractor.references() must degrade honestly with provenZero: false instead of throwing TypeError", async () => {
  const ws = makeTmpDir("c87p2a-undef-");
  writeFiles(ws, {
    "src/lib.rs": "pub struct S {\n    pub spare: usize,\n}\n",
  });
  const file = path.join(ws, "src/lib.rs");
  const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const ex = {
    documentSymbols: async () => [
      {
        name: "S",
        kind: 23,
        range: mkR(0, 0, 2, 1),
        selectionRange: mkR(0, 11, 0, 12),
        children: [{ name: "spare", kind: 8, range: mkR(1, 4, 1, 20), selectionRange: mkR(1, 8, 1, 13), children: [] }],
      },
    ],
    references: async () => undefined,
  };

  const out = await mod.refsWithExtractor(ex, {
    file,
    languageId: "rust",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "S::spare" },
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.provenZero, false);
  assert.ok(
    typeof out.result.unverifiedReason === "string" && out.result.unverifiedReason.length > 0,
    "undefined references() reply must populate unverifiedReason",
  );
});

// ===========================================================================
// P2-F2: TsHost.refs drops cross-project references for non-callables across
//        .d.ts.map solution boundaries (calling prepareCallHierarchy inside
//        findMappedDeclarationItem resets non-callables to line 0 col 0!)
// ===========================================================================

test("P2-F2 [CLI E2E multi-tsconfig TS]: cross-project refs for interface property and type alias via .d.ts.map must be found and never falsely provenZero", async () => {
  await withIsolatedWorkspace("tscomp", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./packages/core" }, { path: "./packages/app" }],
      }),
      "packages/core/tsconfig.json": JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          declarationMap: true,
          outDir: "./dist",
          rootDir: "./src",
          module: "CommonJS",
          target: "ES2020",
        },
        include: ["src"],
      }),
      // Sibling project importing emitted core/dist/types.d.ts (+ .d.ts.map) without
      // declaring a TS project reference, exercising TsHost's .d.ts.map cross-project leg.
      "packages/app/tsconfig.json": JSON.stringify({
        compilerOptions: {
          outDir: "./dist",
          rootDir: "./src",
          module: "CommonJS",
          target: "ES2020",
        },
        include: ["src"],
      }),
      "packages/core/src/types.ts": [
        "export interface Options {",
        "  readonly timeoutMs: number;",
        "}",
        'export type Mode = "fast" | "slow";',
        "export function readTimeout(o: Options): number {",
        "  return o.timeoutMs;",
        "}",
        "",
      ].join("\n"),
      "packages/app/src/main.ts": [
        'import type { Options, Mode } from "../../core/dist/types";',
        "export function run(o: Options, m: Mode): number {",
        '  if (m === "fast") return o.timeoutMs + 1;',
        "  return o.timeoutMs;",
        "}",
        "",
      ].join("\n"),
    });

    const tsc = spawnSync(path.join(NODE_BIN, "tsc"), ["-b", "packages/core"], {
      cwd: sb.ws,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.strictEqual(tsc.status, 0, `tsc -b packages/core failed: ${tsc.stdout}\n${tsc.stderr}`);

    const propRes = await runC80(["refs", "packages/core/src/types.ts::Options::timeoutMs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(propRes.status, 0, `Options::timeoutMs failed: ${propRes.stderr}`);
    const propFiles = propRes.json.result.refs.map((r) => path.relative(sb.ws, r.file).split(path.sep).join("/"));
    assert.ok(
      propFiles.includes("packages/app/src/main.ts"),
      `expected cross-project references in packages/app/src/main.ts for Options::timeoutMs, got ${JSON.stringify(propFiles)}`,
    );

    const modeRes = await runC80(["refs", "packages/core/src/types.ts::Mode", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(modeRes.status, 0, `Mode failed: ${modeRes.stderr}`);
    assert.strictEqual(
      modeRes.json.result.provenZero,
      false,
      `Mode is referenced in packages/app/src/main.ts and must NEVER claim provenZero: true (got ${JSON.stringify(modeRes.json.result)})`,
    );
    const modeFiles = modeRes.json.result.refs.map((r) => path.relative(sb.ws, r.file).split(path.sep).join("/"));
    assert.ok(
      modeFiles.includes("packages/app/src/main.ts"),
      `expected cross-project reference in packages/app/src/main.ts for Mode, got ${JSON.stringify(modeFiles)}`,
    );
  });
});

// ===========================================================================
// P2-F3: TsHost.refs returns [] with no error when queried === 0 (file outside
//        tsconfig.json include, resolved via :line fallback), lying provenZero: true
// ===========================================================================

test("P2-F3 [CLI E2E TS]: file excluded from tsconfig.json targeted via :line must NEVER claim provenZero: true", async () => {
  await withIsolatedWorkspace("tsuninc", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2020", module: "CommonJS" },
        include: ["src"],
      }),
      "src/index.ts": "export const main = 1;\n",
      "scripts/helper.ts": "export const secretFlag = 42;\n",
      "scripts/use.ts": 'import { secretFlag } from "./helper";\nexport const used = secretFlag + 1;\n',
    });

    const res = await runC80(["refs", "scripts/helper.ts:1", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });

    if (res.status === 0) {
      assert.strictEqual(
        res.json?.result?.provenZero,
        false,
        `scripts/helper.ts is not part of any loaded tsconfig program (and is referenced by scripts/use.ts!) — must NEVER claim provenZero: true (got ${JSON.stringify(res.json?.result)})`,
      );
      assert.ok(
        typeof res.json?.result?.unverifiedReason === "string" && res.json.result.unverifiedReason.length > 0,
        "unincluded TS file with 0 queried projects must report unverifiedReason",
      );
    } else {
      assert.strictEqual(res.status, 2);
    }
  });
});

// ===========================================================================
// P2-F4: Identifier-token cursor anchoring (`anchorIdentifierColumn`,
//        `narrowAnySymbolCursor`, `extractDeclaredIdentifierOnLine`) mis-anchors
//        onto type names/keywords on C# static/const/event/generic/tuple decls
//        and breaks :line fallback across C#, Rust, TypeScript, and Go.
// ===========================================================================

test("P2-F4a [addressing]: anchorIdentifierColumn must land on C# member identifier, not static/const/event/generic/tuple type names", () => {
  const cases = [
    { label: "C# static same-name field", line: "    public static Order Order;", name: "Order", want: 24 },
    { label: "C# const same-name field", line: "    public const Order Order = null;", name: "Order", want: 23 },
    { label: "C# event same-name delegate", line: "    public event Order Order;", name: "Order", want: 23 },
    {
      label: "C# generic Dictionary<Order, int> property",
      line: "    public Dictionary<Order, int> Order { get; set; }",
      name: "Order",
      want: 34,
    },
    {
      label: "C# tuple (Order, int) property",
      line: "    public (Order, int) Order { get; set; }",
      name: "Order",
      want: 24,
    },
    {
      label: "C# generic return type method",
      line: "    public Dictionary<Run, int> Run(int x)",
      name: "Run",
      want: 32,
    },
  ];
  for (const c of cases) {
    const got = mod.anchorIdentifierColumn(c.line, c.name, "csharp");
    assert.strictEqual(
      got,
      c.want,
      `${c.label}: expected member col ${c.want} (${JSON.stringify(c.line.slice(c.want))}), got col ${got} (${JSON.stringify(got !== undefined ? c.line.slice(got) : undefined)})`,
    );
  }
});

test("P2-F4b [refsCore]: refsWithExtractor on C# static/generic same-name members with broad selectionRange must query references at member column, not type column", async () => {
  const ws = makeTmpDir("c87p2a-csanchor-");
  writeFiles(ws, {
    "Order.cs": [
      "public class Holder",
      "{",
      "    public static Order Order;",
      "}",
      "public class MapHolder",
      "{",
      "    public Dictionary<Order, int> Order { get; set; }",
      "}",
      "",
    ].join("\n"),
  });
  const file = path.join(ws, "Order.cs");
  const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const docSyms = [
    {
      name: "Holder",
      kind: 5,
      range: mkR(0, 0, 3, 1),
      selectionRange: mkR(0, 13, 0, 19),
      children: [
        // Broad selectionRange starting at col 4 (`public`) forces identifier-token anchoring
        { name: "Order", kind: 8, range: mkR(2, 4, 2, 30), selectionRange: mkR(2, 4, 2, 10), children: [] },
      ],
    },
    {
      name: "MapHolder",
      kind: 5,
      range: mkR(4, 0, 7, 1),
      selectionRange: mkR(4, 13, 4, 22),
      children: [
        { name: "Order", kind: 7, range: mkR(6, 4, 6, 53), selectionRange: mkR(6, 4, 6, 10), children: [] },
      ],
    },
  ];
  let seenCursor = null;
  const ex = {
    documentSymbols: async () => docSyms,
    references: async (cursor) => {
      seenCursor = cursor;
      return [];
    },
  };
  const out = await mod.refsWithExtractor(ex, {
    file,
    languageId: "csharp",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Holder.Order" },
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    seenCursor.character,
    24,
    `expected references() cursor at static member 'Order' col 24, got col ${seenCursor.character} (type 'Order' is at col 18)`,
  );

  const out2 = await mod.refsWithExtractor(ex, {
    file,
    languageId: "csharp",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "MapHolder.Order" },
  });
  assert.strictEqual(out2.status, "ok");
  assert.strictEqual(
    seenCursor.character,
    34,
    `expected references() cursor at generic property 'Order' col 34, got col ${seenCursor.character} (type arg 'Order' is at col 22)`,
  );
});

test("P2-F4c [addressing]: extractDeclaredIdentifierOnLine must not return modifier/type keywords on C#, Rust, TS, or fail on Go pointer-embedded fields", () => {
  const cases = [
    { label: "C# const field", lang: "csharp", line: "    public const int MaxRetries = 3;", name: "MaxRetries", col: 21 },
    { label: "C# static readonly field", lang: "csharp", line: "    public static readonly int Count = 0;", name: "Count", col: 31 },
    { label: "C# event field", lang: "csharp", line: "    public event EventHandler Changed;", name: "Changed", col: 30 },
    { label: "Rust static mut", lang: "rust", line: "pub static mut COUNTER: usize = 0;", name: "COUNTER", col: 15 },
    { label: "Rust const fn", lang: "rust", line: "pub const fn compute() -> usize { 1 }", name: "compute", col: 13 },
    { label: "Rust let mut", lang: "rust", line: "    let mut count = 1;", name: "count", col: 12 },
    { label: "TS static readonly field", lang: "typescript", line: "  static readonly count: number = 0;", name: "count", col: 18 },
    { label: "TS const enum", lang: "typescript", line: "export const enum Mode { Fast }", name: "Mode", col: 18 },
    { label: "Go pointer-embedded struct field", lang: "go", line: "\t*Inner", name: "Inner", col: 2 },
  ];
  for (const c of cases) {
    const got = mod.extractDeclaredIdentifierOnLine(c.line, c.lang);
    assert.deepStrictEqual(got, { name: c.name, column: c.col }, c.label);
  }
});

// ===========================================================================
// P2-F5: C# `findCSharpTestMethodSpans` / `isTestReferenceSite` misclassifies
//        xUnit [Theory][InlineData(new[] { ... })] and multi-line expr-bodied
//        tests as PRODUCTION, AND misclassifies production methods/blocks with
//        string "[Fact]" or indexers arr[Test] / map[Fact] as TESTS!
// ===========================================================================

test("P2-F5a [callersCore C#]: [Theory][InlineData(new[] { 1, 2 })] test body must classify as isTest: true (not production)", () => {
  const lines = [
    "namespace Demo;",
    "public class Suite",
    "{",
    "    [Theory]",
    "    [InlineData(new[] { 1, 2 })]",
    "    public void CheckOrders(int[] ids)",
    "    {",
    "        var total = order.Total;", // line0 = 7
    "    }",
    "}",
  ];
  const isTest = mod.isTestReferenceSite({
    languageId: "csharp",
    filePath: "/ws/Suite.cs",
    workspaceRoot: "/ws",
    inWorkspace: true,
    lines,
    line0: 7,
  });
  assert.strictEqual(isTest, true, "body of [Theory][InlineData(new[] { 1, 2 })] must be classified as test");
});

test("P2-F5b [callersCore C#]: multi-line expression-bodied [Fact] containing object initializer { ... } must keep trailing lines as isTest: true", () => {
  const lines = [
    "namespace Demo;",
    "public class Suite",
    "{",
    "    [Fact]",
    "    public void CheckExpr() =>",
    "        Assert.Equal(",
    "            new Order { Id = 1 },",
    "            Fetch(order.Total));", // line0 = 7
    "}",
  ];
  const isTest = mod.isTestReferenceSite({
    languageId: "csharp",
    filePath: "/ws/Suite.cs",
    workspaceRoot: "/ws",
    inWorkspace: true,
    lines,
    line0: 7,
  });
  assert.strictEqual(isTest, true, "trailing line of expression-bodied [Fact] after `{ Id = 1 }` must remain test");
});

test("P2-F5c [callersCore + refsCore C#]: production C# methods with string \"[Fact]\" or indexer arr[Test]/map[Fact] must NEVER be dropped by --no-tests", async () => {
  const ws = makeTmpDir("c87p2a-csprod-");
  const prodCs = [
    "namespace Demo;", // 0
    "public class Order { public decimal Total { get; set; } }", // 1
    "public class Billing", // 2
    "{", // 3
    '    public string Format(int[] ids, string tag = "[Fact]")', // 4
    "    {", // 5
    "        return order.Total.ToString();", // 6 -> PROD!
    "    }", // 7
    "    public decimal Compute(int[] arr, Order order)", // 8
    "    {", // 9
    "        if (arr[Test] == 1) {", // 10
    "            return order.Total;", // 11 -> PROD!
    "        }", // 12
    "        return arr[Fact] + order.Total;", // 13 -> PROD!
    "    }", // 14
    "}", // 15
    "",
  ].join("\n");
  writeFiles(ws, { "Billing.cs": prodCs });
  const file = path.join(ws, "Billing.cs");
  const mkR = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const ex = {
    documentSymbols: async () => [
      {
        name: "Order",
        kind: 5,
        range: mkR(1, 0, 1, 57),
        selectionRange: mkR(1, 13, 1, 18),
        children: [{ name: "Total", kind: 7, range: mkR(1, 21, 1, 55), selectionRange: mkR(1, 36, 1, 41), children: [] }],
      },
    ],
    references: async () => [
      { uri: pathToFileURL(file).href, line: 6, character: 21, endLine: 6, endCharacter: 26 },
      { uri: pathToFileURL(file).href, line: 11, character: 25, endLine: 11, endCharacter: 30 },
      { uri: pathToFileURL(file).href, line: 13, character: 33, endLine: 13, endCharacter: 38 },
    ],
  };

  const out = await mod.refsWithExtractor(ex, {
    file,
    languageId: "csharp",
    projectRoot: ws,
    workspaceRoot: ws,
    target: { kind: "symbol", symbolSpec: "Order.Total" },
    noTests: true,
  });
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.totalWorkspaceRefs,
    3,
    `all 3 production C# reference sites must survive --no-tests; got totalWorkspaceRefs=${out.result.totalWorkspaceRefs}, filteredTestCount=${out.result.filteredTestCount}`,
  );
  assert.strictEqual(out.result.filteredTestCount, undefined);
});

// ===========================================================================
// P2-F6: scrubLineForIdentMatch breaks Rust #[...] attributes containing raw
//        strings with embedded `"` + `]` or char literals `']'`
// ===========================================================================

test("P2-F6 [addressing Rust]: anchorIdentifierColumn survives raw strings with '\"' + ']' and char literal ']' inside #[...] attributes", () => {
  const lineRaw = '    #[doc = r#"a" ] b"#] pub count: usize,';
  const expectedRaw = lineRaw.lastIndexOf("count");
  assert.strictEqual(
    mod.anchorIdentifierColumn(lineRaw, "count", "rust"),
    expectedRaw,
    "raw string containing `\"` + `]` inside #[doc = ...] must not blank `pub count: usize,`",
  );

  const lineRawHijack = '    #[doc = r#"a" ] count: b"#] pub count: usize,';
  const expectedHijack = lineRawHijack.lastIndexOf("count");
  assert.strictEqual(
    mod.anchorIdentifierColumn(lineRawHijack, "count", "rust"),
    expectedHijack,
    "identifier inside raw string inside #[doc = ...] must not hijack field anchoring",
  );

  const lineChar = "    #[attr(']', count = 1)] pub count: usize,";
  const expectedChar = lineChar.lastIndexOf("count");
  assert.strictEqual(
    mod.anchorIdentifierColumn(lineChar, "count", "rust"),
    expectedChar,
    "char literal `']'` inside #[...] must not prematurely close attribute and let `count = 1` hijack field anchoring",
  );
});

// ===========================================================================
// P2-F7: Rust `#[cfg(test)]` on non-callable items (`struct`, `enum`, `const`,
//        `static`, `type`, `use`) is misclassified as production by
//        `isTestReferenceSite` and leaks into `c80 refs --no-tests`.
// ===========================================================================

test("P2-F7 [callersCore + refsCore Rust]: #[cfg(test)] struct/const/type items must classify as isTest: true and be filtered by --no-tests", async () => {
  const ws = makeTmpDir("c87p2a-rscfg-");
  const libRs = [
    "pub const MAX_ITEMS: usize = 64;", // 0
    "pub struct SealSpare(pub usize);", // 1
    "", // 2
    "#[cfg(test)]", // 3
    "const TEST_LIMIT: usize = MAX_ITEMS;", // 4 -> test!
    "", // 5
    "#[cfg(test)]", // 6
    "struct TestHarness {", // 7
    "    spare: SealSpare,", // 8 -> test!
    "}", // 9
    "", // 10
    "#[cfg(test)]", // 11
    "type TestSpare = SealSpare;", // 12 -> test!
    "", // 13
    "pub fn prod_use() -> usize { MAX_ITEMS }", // 14 -> prod!
    "",
  ].join("\n");
  writeFiles(ws, { "src/lib.rs": libRs });
  const file = path.join(ws, "src/lib.rs");
  const lines = libRs.split("\n");

  assert.strictEqual(
    mod.isTestReferenceSite({
      languageId: "rust",
      filePath: file,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      line0: 4,
    }),
    true,
    "#[cfg(test)] const TEST_LIMIT = MAX_ITEMS must classify as test",
  );
  assert.strictEqual(
    mod.isTestReferenceSite({
      languageId: "rust",
      filePath: file,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      line0: 8,
    }),
    true,
    "field inside #[cfg(test)] struct TestHarness must classify as test",
  );
  assert.strictEqual(
    mod.isTestReferenceSite({
      languageId: "rust",
      filePath: file,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      line0: 12,
    }),
    true,
    "#[cfg(test)] type TestSpare = SealSpare must classify as test",
  );
  assert.strictEqual(
    mod.isTestReferenceSite({
      languageId: "rust",
      filePath: file,
      workspaceRoot: ws,
      inWorkspace: true,
      lines,
      line0: 14,
    }),
    false,
    "production function after #[cfg(test)] items must remain prod",
  );
});
