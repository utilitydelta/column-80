"use strict";

// Adversarial review tests for session-v83 Phase 2 (`c80 pack`), Round 1.
// Every test below proves a concrete, empirically reproduced defect against
// the frozen Phase 2 contract in `session-v83/goal.md`.
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p2-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = path.resolve(__dirname, "..");
const CLI = path.join(REPO_ROOT, "dist", "c80.cjs");
const EXTRA_BIN = path.join(REPO_ROOT, "node_modules", ".bin");

const trackedDaemons = [];
const trackedDirs = [];

function hasBinary(bin, extraDirs = []) {
  const dirs = [...extraDirs, ...(process.env.PATH || "").split(path.delimiter)].filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, bin);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

const HAS_GOPLS = hasBinary("gopls");
const HAS_PYRIGHT = hasBinary("pyright-langserver", [EXTRA_BIN]);

function runC80(args, cwd, rt, extraEnv = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      env: {
        ...process.env,
        C80_RUNTIME_DIR: rt,
        PATH: `${EXTRA_BIN}${path.delimiter}${process.env.PATH || ""}`,
        ...extraEnv,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? -1,
      stdout: err.stdout ? err.stdout.toString("utf8") : "",
      stderr: err.stderr ? err.stderr.toString("utf8") : "",
    };
  }
}

function mkProject(prefix, files, opts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const rt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c83-p2-rt-")));
  trackedDirs.push(dir, rt);
  trackedDaemons.push({ dir, rt });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  if (opts.linkNodeModules) {
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(dir, "node_modules"));
  }
  return { dir, rt };
}

function stopDaemon(dir, rt, extraEnv = {}) {
  try {
    runC80(["stop", "--root", dir], dir, rt, extraEnv);
  } catch {
    // best effort
  }
}

function sendBatchOnOneSocket(socketPath, requests) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ path: socketPath });
    let buf = "";
    const replies = [];
    sock.on("connect", () => {
      sock.write(requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
    });
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        replies.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
        if (replies.length === requests.length) {
          sock.end();
          resolve(replies);
          return;
        }
      }
    });
    sock.on("error", reject);
  });
}

const { mod, cleanup: cleanupBundle } = bundleCore(
  "c80-v83-p2-adv",
  'export { packWithExtractor } from "../src/cli/packCore";\n',
);

test.after(() => {
  for (const { dir, rt } of trackedDaemons) {
    stopDaemon(dir, rt);
  }
  cleanupBundle();
  for (const d of trackedDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

// ===========================================================================
// P2-F1 (HIGH): Concurrency / RW-lock violation — `c80 pack` mutates LSP
// server overlays (`textDocument/didOpen` & `textDocument/didChange`) INSIDE
// `pool.withRead` while a sibling reader is mid-walk inside `incomingCalls`.
// ===========================================================================

test("P2-F1: c80 pack must never emit textDocument/didOpen or textDocument/didChange inside pool.withRead during a concurrent reader", async (t) => {
  const { dir, rt } = mkProject("p2adv-f1-", {
    "go.mod": "module example.com/f1rw\n\ngo 1.22\n",
    "types.go": "package main\n\ntype Payload struct {\n\tValue int\n}\n",
    "main.go": [
      "package main",
      "",
      "func slowTarget() int {",
      "\treturn 1",
      "}",
      "",
      "func packTarget(p Payload) int {",
      "\treturn p.Value",
      "}",
      "",
    ].join("\n"),
  });
  const fakeBinDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "p2adv-fb-")));
  trackedDirs.push(fakeBinDir);

  const logPath = path.join(fakeBinDir, "wire.log");
  const typesPath = path.join(dir, "types.go");
  const mainPath = path.join(dir, "main.go");
  const typesUri = "file://" + typesPath;
  const mainUri = "file://" + mainPath;
  const fakeGopls = path.join(fakeBinDir, "gopls");

  fs.writeFileSync(
    fakeGopls,
    `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const logPath = ${JSON.stringify(logPath)};
const typesUri = ${JSON.stringify(typesUri)};
const mainUri = ${JSON.stringify(mainUri)};
const log = (ev) => fs.appendFileSync(logPath, JSON.stringify({ t: Date.now(), ...ev }) + "\\n");

function send(msg) {
  const body = JSON.stringify(msg);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body, "utf8") + "\\r\\n\\r\\n" + body);
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx < 0) return;
    const header = buf.slice(0, idx).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) return;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) return;
    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString("utf8"));
    buf = buf.slice(idx + 4 + len);
    handle(msg);
  }
});

let inSlowIncoming = false;
function handle(msg) {
  if (msg.method) {
    log({ method: msg.method, uri: msg.params?.textDocument?.uri, inSlowIncoming });
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          hoverProvider: true,
          definitionProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          callHierarchyProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === "initialized" || msg.method === "exit") {
    if (msg.method === "exit") process.exit(0);
    return;
  }
  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "textDocument/documentSymbol") {
    const uri = msg.params?.textDocument?.uri;
    if (uri === mainUri) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: [
          {
            name: "slowTarget",
            kind: 12,
            range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
            selectionRange: { start: { line: 2, character: 5 }, end: { line: 2, character: 15 } },
          },
          {
            name: "packTarget",
            kind: 12,
            range: { start: { line: 6, character: 0 }, end: { line: 8, character: 1 } },
            selectionRange: { start: { line: 6, character: 5 }, end: { line: 6, character: 15 } },
          },
        ],
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: [
          {
            name: "Payload",
            kind: 23,
            range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
            selectionRange: { start: { line: 2, character: 5 }, end: { line: 2, character: 12 } },
          },
        ],
      });
    }
    return;
  }
  if (msg.method === "workspace/symbol") {
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: [
          {
            name: "Payload",
            kind: 23,
            containerName: "example.com/f1rw",
            location: {
              uri: typesUri,
              range: { start: { line: 2, character: 5 }, end: { line: 2, character: 12 } },
            },
          },
        ],
      });
    }, 80);
    return;
  }
  if (msg.method === "textDocument/hover") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { contents: { kind: "markdown", value: "\`\`\`go\\ntype Payload struct {\\n\\tValue int\\n}\\n\`\`\`" } },
    });
    return;
  }
  if (msg.method === "textDocument/prepareCallHierarchy") {
    const line = msg.params?.position?.line ?? 0;
    const name = line === 2 ? "slowTarget" : "packTarget";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name,
          kind: 12,
          uri: mainUri,
          range: { start: { line, character: 0 }, end: { line: line + 2, character: 1 } },
          selectionRange: { start: { line, character: 5 }, end: { line, character: 5 + name.length } },
        },
      ],
    });
    return;
  }
  if (msg.method === "callHierarchy/incomingCalls") {
    if (msg.params?.item?.name === "slowTarget") {
      inSlowIncoming = true;
      setTimeout(() => {
        inSlowIncoming = false;
        send({ jsonrpc: "2.0", id: msg.id, result: [] });
      }, 400);
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: [] });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
  }
}
`,
    { mode: 0o755 },
  );

  const fakeEnv = { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ""}` };
  try {
    const warm = runC80(["outline", "main.go", "--json"], dir, rt, fakeEnv);
    assert.strictEqual(warm.status, 0);
    const status = JSON.parse(runC80(["status", "--root", dir, "--json"], dir, rt, fakeEnv).stdout);
    const socketPath = status.result.socketPath;

    await t.test("P2-F1a: unopened defining file must not emit textDocument/didOpen inside pool.withRead", async () => {
      fs.writeFileSync(logPath, "", "utf8");
      await sendBatchOnOneSocket(socketPath, [
        {
          id: 1,
          method: "callers",
          params: {
            projectRoot: dir,
            workspaceRoot: dir,
            languageId: "go",
            file: mainPath,
            target: { kind: "symbol", symbolSpec: "slowTarget" },
            usages: false,
            reach: false,
            maxCallers: 50,
          },
        },
        {
          id: 2,
          method: "pack",
          params: {
            projectRoot: dir,
            workspaceRoot: dir,
            languageId: "go",
            file: mainPath,
            target: { kind: "symbol", symbolSpec: "packTarget" },
            budget: 12000,
            maxTypes: 16,
            maxLines: 0,
            maxCallers: 50,
            noShapes: false,
            noReach: true,
            noCallers: true,
            usages: false,
          },
        },
      ]);
      const events1 = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const didOpenDuringRead = events1.filter(
        (e) => (e.method === "textDocument/didOpen" || e.method === "textDocument/didChange") && e.inSlowIncoming === true,
      );
      assert.deepStrictEqual(
        didOpenDuringRead,
        [],
        `overlay mutated via ${JSON.stringify(didOpenDuringRead)} inside pool.withRead while sibling reader held callHierarchy/incomingCalls`,
      );
    });

    await t.test("P2-F1b: disk edit to open defining file must not emit textDocument/didChange inside pool.withRead", async () => {
      fs.writeFileSync(logPath, "", "utf8");
      const batch2 = sendBatchOnOneSocket(socketPath, [
        {
          id: 3,
          method: "callers",
          params: {
            projectRoot: dir,
            workspaceRoot: dir,
            languageId: "go",
            file: mainPath,
            target: { kind: "symbol", symbolSpec: "slowTarget" },
            usages: false,
            reach: false,
            maxCallers: 50,
          },
        },
        {
          id: 4,
          method: "pack",
          params: {
            projectRoot: dir,
            workspaceRoot: dir,
            languageId: "go",
            file: mainPath,
            target: { kind: "symbol", symbolSpec: "packTarget" },
            budget: 12000,
            maxTypes: 16,
            maxLines: 0,
            maxCallers: 50,
            noShapes: false,
            noReach: true,
            noCallers: true,
            usages: false,
          },
        },
      ]);
      setTimeout(() => {
        fs.writeFileSync(typesPath, "package main\n\ntype Payload struct {\n\tValue int\n\tExtra string\n}\n");
      }, 30);
      await batch2;
      const events2 = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const didChangeDuringRead = events2.filter(
        (e) => e.method === "textDocument/didChange" && e.inSlowIncoming === true,
      );
      assert.deepStrictEqual(
        didChangeDuringRead,
        [],
        `textDocument/didChange emitted inside pool.withRead during sibling incomingCalls: ${JSON.stringify(didChangeDuringRead)}`,
      );
    });
  } finally {
    stopDaemon(dir, rt, fakeEnv);
  }
});

// ===========================================================================
// P2-F2 (HIGH): Silent mid-item truncation of methods (TS) and const enum
// variants (Go) under tight `--budget` with `budget.truncated: false` and
// `budget.dropped: []`.
// ===========================================================================

test("P2-F2a [TypeScript]: tight --budget must not silently clip Methods of a class with budget.truncated=false", () => {
  const { dir, rt } = mkProject(
    "p2adv-f2a-",
    {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
        include: ["src/**/*.ts"],
      }),
      "src/types.ts": [
        "export class MethodRich {",
        "  id: string = '';",
        "  alpha(x: number): number { return x + 1; }",
        "  beta(x: number): number { return x + 2; }",
        "  gamma(x: number): number { return x + 3; }",
        "  delta(x: number): number { return x + 4; }",
        "  epsilon(x: number): number { return x + 5; }",
        "  zeta(x: number): number { return x + 6; }",
        "  eta(x: number): number { return x + 7; }",
        "  theta(x: number): number { return x + 8; }",
        "  iota(x: number): number { return x + 9; }",
        "  kappa(x: number): number { return x + 10; }",
        "}",
      ].join("\n") + "\n",
      "src/work.ts": [
        'import { MethodRich } from "./types";',
        "export function useRich(m: MethodRich): string {",
        "  return m.id;",
        "}",
      ].join("\n") + "\n",
    },
    { linkNodeModules: true },
  );

  try {
    const full = JSON.parse(
      runC80(["pack", "src/work.ts::useRich", "--budget", "0", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
    );
    assert.strictEqual(full.ok, true);
    assert.ok(full.result.shapes[0].block.includes("kappa("), "baseline unlimited pack must include all 10 methods");

    const tight = JSON.parse(
      runC80(["pack", "src/work.ts::useRich", "--budget", "55", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
    );
    assert.strictEqual(tight.ok, true);
    const emitted = tight.result.shapes.find((s) => s.typeName === "MethodRich");
    if (emitted !== undefined) {
      assert.ok(
        emitted.block.includes("kappa("),
        `MethodRich was silently clipped mid-item (missing kappa) with budget.truncated=${tight.result.budget.truncated}, dropped=${JSON.stringify(tight.result.budget.dropped)}:\n${emitted.block}`,
      );
    } else {
      assert.strictEqual(tight.result.budget.truncated, true);
      assert.ok(
        tight.result.budget.dropped.some((d) => d.section === "shape" && d.name === "MethodRich" && d.cause === "budget"),
      );
    }
  } finally {
    stopDaemon(dir, rt);
  }
});

test("P2-F2b [Go]: tight --budget must not silently clip Go const enum variants with budget.truncated=false", (t) => {
  if (!HAS_GOPLS) {
    t.skip("gopls not installed");
    return;
  }
  const { dir, rt } = mkProject("p2adv-f2b-", {
    "go.mod": "module example.com/f2go\n\ngo 1.22\n",
    "alpha/mode.go": [
      "package alpha",
      "type Mode int",
      "const (",
      "\tModeAlpha Mode = iota",
      "\tModeBeta",
      "\tModeGamma",
      "\tModeDelta",
      "\tModeEpsilon",
      "\tModeZeta",
      "\tModeEta",
      "\tModeTheta",
      "\tModeIota",
      "\tModeKappa",
      "\tModeLambda",
      "\tModeMu",
      ")",
    ].join("\n") + "\n",
    "main.go": [
      "package main",
      'import "example.com/f2go/alpha"',
      "func UseMode(m alpha.Mode) int { return int(m) }",
    ].join("\n") + "\n",
  });

  try {
    const tight = JSON.parse(
      runC80(["pack", "main.go::UseMode", "--budget", "40", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
    );
    assert.strictEqual(tight.ok, true);
    const emitted = tight.result.shapes[0];
    if (emitted !== undefined) {
      assert.ok(
        !emitted.block.includes("// ... ") && emitted.block.includes("ModeMu"),
        `alpha.Mode was silently truncated mid-item with budget.truncated=${tight.result.budget.truncated}, dropped=${JSON.stringify(tight.result.budget.dropped)}:\n${emitted.block}`,
      );
    } else {
      assert.strictEqual(tight.result.budget.truncated, true);
      assert.ok(tight.result.budget.dropped.some((d) => d.section === "shape" && d.cause === "budget"));
    }
  } finally {
    stopDaemon(dir, rt);
  }
});

// ===========================================================================
// P2-F3 (HIGH): Go cross-package type mining & deduplication loss
//   - F3a: `alpha.Config` + same-package `Config` drops local `main.Config`
//   - F3b: `alpha.Config(Meta)` + `beta.Config(Meta)` drops `beta.Meta`
//   - F3c: unaliased `cfg.Settings` fails as `ambiguous` when another `package cfg` exists
// ===========================================================================

test("P2-F3 [Go]: preserves same-package+cross-package same-name types, distinct transitive defs, and unaliased full-path imports", async (t) => {
  if (!HAS_GOPLS) {
    t.skip("gopls not installed");
    return;
  }
  const { dir, rt } = mkProject("p2adv-f3-", {
    "go.mod": "module example.com/f3go\n\ngo 1.22\n",
    "alpha/alpha.go": [
      "package alpha",
      "",
      "type Meta struct {",
      "\tAlphaTag string",
      "}",
      "",
      "type Config struct {",
      "\tAlphaVal int",
      "\tMeta     Meta",
      "}",
    ].join("\n") + "\n",
    "beta/beta.go": [
      "package beta",
      "",
      "type Meta struct {",
      "\tBetaScore int",
      "}",
      "",
      "type Config struct {",
      "\tBetaVal string",
      "\tMeta    Meta",
      "}",
    ].join("\n") + "\n",
    "v1/cfg/cfg.go": "package cfg\n\ntype Settings struct {\n\tV1Port int\n}\n",
    "v2/cfg/cfg.go": "package cfg\n\ntype Settings struct {\n\tV2Host string\n}\n",
    "main.go": [
      "package main",
      "",
      "import (",
      '\t"example.com/f3go/alpha"',
      '\t"example.com/f3go/beta"',
      '\t"example.com/f3go/v1/cfg"',
      '\tcfg2 "example.com/f3go/v2/cfg"',
      ")",
      "",
      "type Config struct {",
      "\tLocalFlag bool",
      "}",
      "",
      "func UseOtherAndLocal(a alpha.Config, b Config) bool {",
      "\treturn b.LocalFlag && a.AlphaVal > 0",
      "}",
      "",
      "func Merge(a alpha.Config, b beta.Config) int {",
      "\treturn a.AlphaVal + len(b.BetaVal)",
      "}",
      "",
      "func Compare(a cfg.Settings, b cfg2.Settings) int {",
      "\treturn a.V1Port + len(b.V2Host)",
      "}",
    ].join("\n") + "\n",
  });

  try {
    await t.test("P2-F3a: cross-package alpha.Config must not drop same-package local Config", () => {
      const r3a = JSON.parse(
        runC80(["pack", "main.go::UseOtherAndLocal", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
      );
      assert.strictEqual(r3a.ok, true);
      const blocks3a = r3a.result.shapes.map((s) => s.block).join("\n\n");
      assert.ok(blocks3a.includes("AlphaVal"), "expected alpha.Config in shapes");
      assert.ok(
        blocks3a.includes("LocalFlag"),
        `local main.Config was silently dropped after alpha.Config polluted seenDefNames; got shapes: ${JSON.stringify(r3a.result.shapes.map((s) => s.typeName))}`,
      );
    });

    await t.test("P2-F3b: distinct transitive beta.Meta must not be stripped by bare-name seenDefNames", () => {
      const r3b = JSON.parse(
        runC80(["pack", "main.go::Merge", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
      );
      assert.strictEqual(r3b.ok, true);
      const blocks3b = r3b.result.shapes.map((s) => s.block).join("\n\n");
      assert.ok(blocks3b.includes("AlphaTag"), "expected alpha.Meta in shapes");
      assert.ok(
        blocks3b.includes("BetaScore"),
        `beta.Meta (BetaScore) was silently stripped by bare-name dedup; got defs: ${JSON.stringify(r3b.result.shapes.flatMap((s) => s.defs))}`,
      );
    });

    await t.test("P2-F3c: unaliased Go import must use its full import path so sibling package cfg does not cause false ambiguous", () => {
      const r3c = JSON.parse(
        runC80(["pack", "main.go::Compare", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
      );
      assert.strictEqual(r3c.ok, true);
      const blocks3c = r3c.result.shapes.map((s) => s.block).join("\n\n");
      assert.ok(blocks3c.includes("V2Host"), "expected v2/cfg.Settings in shapes");
      assert.ok(
        blocks3c.includes("V1Port"),
        `unaliased v1/cfg.Settings was falsely dropped (dropped=${JSON.stringify(r3c.result.budget.dropped)})`,
      );
    });
  } finally {
    stopDaemon(dir, rt);
  }
});

// ===========================================================================
// P2-F4 (MEDIUM): False `cause: "budget"` drops on shapes that fit whole
// inside remaining `--budget` (walkTokMaxFor 2/3 strangle + pre-dedup check).
// ===========================================================================

test("P2-F4 [TypeScript]: shapes that fit whole inside remaining --budget must not be falsely dropped", async (t) => {
  const { dir, rt } = mkProject(
    "p2adv-f4-",
    {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
        include: ["src/**/*.ts"],
      }),
      "src/types.ts": [
        "export interface MediumStruct {",
        "  fieldAlphaName: string;",
        "  fieldBetaCount: number;",
        "  fieldGammaFlag: boolean;",
        "  fieldDeltaTag: string;",
        "  fieldEpsilonVal: number;",
        "  fieldZetaLabel: string;",
        "  fieldEtaScore: number;",
        "}",
        "export interface SharedBig {",
        "  sharedFieldOne: string;",
        "  sharedFieldTwo: number;",
        "  sharedFieldThree: boolean;",
        "  sharedFieldFour: string;",
        "  sharedFieldFive: number;",
        "  sharedFieldSix: string;",
        "  sharedFieldSeven: string;",
        "  sharedFieldEight: number;",
        "}",
        "export interface FirstHolder { meta: SharedBig; }",
        "export interface SecondHolder { id: number; meta: SharedBig; }",
      ].join("\n") + "\n",
      "src/work.ts": [
        'import { MediumStruct, FirstHolder, SecondHolder } from "./types";',
        "export function useMed(m: MediumStruct): string {",
        "  return m.fieldAlphaName;",
        "}",
        "export function usePair(a: FirstHolder, b: SecondHolder): number {",
        "  return b.id + a.meta.sharedFieldTwo;",
        "}",
      ].join("\n") + "\n",
    },
    { linkNodeModules: true },
  );

  try {
    await t.test("P2-F4a: fitting shape must not be falsely dropped by walkTokMaxFor 2/3 strangle", () => {
      const fullMed = JSON.parse(
        runC80(["pack", "src/work.ts::useMed", "--budget", "0", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
      );
      const fitBudget = fullMed.result.budget.usedTokens + 5;
      const r4a = JSON.parse(
        runC80(["pack", "src/work.ts::useMed", "--budget", String(fitBudget), "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
      );
      assert.strictEqual(r4a.ok, true);
      assert.deepStrictEqual(
        r4a.result.shapes.map((s) => s.typeName),
        ["MediumStruct"],
        `MediumStruct (${fullMed.result.budget.usedTokens} total tok) was falsely dropped under --budget ${fitBudget}: ${JSON.stringify(r4a.result.budget)}`,
      );
    });

    await t.test("P2-F4b: fitting deduped SecondHolder must not be dropped due to pre-dedup truncation of already-emitted SharedBig", () => {
      const fullPair = JSON.parse(
        runC80(["pack", "src/work.ts::usePair", "--budget", "0", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
      );
      const bodyTok = Math.ceil(fullPair.result.body.body.length / 4);
      const firstTok = Math.ceil(fullPair.result.shapes[0].block.length / 4);
      const pairBudget = Math.ceil(bodyTok + firstTok * 1.6); // leaves ~44 tok for 15-tok SecondHolder
      assert.ok(pairBudget > fullPair.result.budget.usedTokens + 15);
      const r4b = JSON.parse(
        runC80(["pack", "src/work.ts::usePair", "--budget", String(pairBudget), "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
      );
      assert.strictEqual(r4b.ok, true);
      assert.deepStrictEqual(
        r4b.result.shapes.map((s) => s.typeName),
        ["FirstHolder", "SecondHolder"],
        `SecondHolder was falsely dropped under --budget ${pairBudget} (full pack only ${fullPair.result.budget.usedTokens} tok): ${JSON.stringify(r4b.result.budget)}`,
      );
    });
  } finally {
    stopDaemon(dir, rt);
  }
});

// ===========================================================================
// P2-F5 (MEDIUM): Signature slicing in `packCore.ts` drops real return types
// in TS typed arrow functions, Python `\` multi-line sigs, and Go inline structs.
// ===========================================================================

test("P2-F5a [TypeScript]: typed expression-bodied arrow function mines return type after type-annotation =>", () => {
  const { dir, rt } = mkProject(
    "p2adv-f5a-",
    {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", strict: true },
        include: ["src/**/*.ts"],
      }),
      "src/work.ts": [
        "export interface InputReq { reqId: string; }",
        "export interface OutputRes { resCode: number; }",
        "export const typedArrow: (req: InputReq) => OutputRes = (req) => ({ resCode: req.reqId.length });",
      ].join("\n") + "\n",
    },
    { linkNodeModules: true },
  );
  try {
    const r = JSON.parse(
      runC80(["pack", "src/work.ts::typedArrow", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
    );
    assert.strictEqual(r.ok, true);
    const names = r.result.shapes.map((s) => s.typeName);
    assert.ok(
      names.includes("InputReq") && names.includes("OutputRes"),
      `expected both InputReq and OutputRes in shapes, got ${JSON.stringify(names)}`,
    );
  } finally {
    stopDaemon(dir, rt);
  }
});

test("P2-F5b [Python]: backslash-continued multi-line signature mines return type on continuation line", (t) => {
  if (!HAS_PYRIGHT) {
    t.skip("pyright-langserver not installed");
    return;
  }
  const { dir, rt } = mkProject("p2adv-f5b-", {
    "pyproject.toml": '[project]\nname = "f5py"\nversion = "0.1.0"\n',
    "app.py": [
      "from dataclasses import dataclass",
      "",
      "@dataclass",
      "class OrderReq:",
      "    order_id: str",
      "",
      "@dataclass",
      "class OrderRes:",
      "    total: int",
      "",
      "def multiline_backslash(req: OrderReq) \\",
      "    -> OrderRes:",
      '    """Process order."""',
      "    return OrderRes(total=len(req.order_id))",
    ].join("\n") + "\n",
  });
  try {
    const r = JSON.parse(
      runC80(["pack", "app.py::multiline_backslash", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
    );
    assert.strictEqual(r.ok, true);
    const names = r.result.shapes.map((s) => s.typeName);
    assert.ok(
      names.includes("OrderReq") && names.includes("OrderRes"),
      `expected both OrderReq and OrderRes in shapes, got ${JSON.stringify(names)}`,
    );
  } finally {
    stopDaemon(dir, rt);
  }
});

test("P2-F5c [Go]: inline struct return type in signature does not prematurely cut off referenced return field types", (t) => {
  if (!HAS_GOPLS) {
    t.skip("gopls not installed");
    return;
  }
  const { dir, rt } = mkProject("p2adv-f5c-", {
    "go.mod": "module example.com/f5go\n\ngo 1.22\n",
    "main.go": [
      "package main",
      "",
      "type Input struct { A int }",
      "type Output struct { B string }",
      "",
      "func Make(x Input) struct{ Extra Output } {",
      "\treturn struct{ Extra Output }{}",
      "}",
    ].join("\n") + "\n",
  });
  try {
    const r = JSON.parse(
      runC80(["pack", "main.go::Make", "--no-reach", "--no-callers", "--json"], dir, rt).stdout,
    );
    assert.strictEqual(r.ok, true);
    const names = r.result.shapes.map((s) => s.typeName);
    assert.ok(
      names.includes("Input") && names.includes("Output"),
      `expected both Input and Output in shapes, got ${JSON.stringify(names)}`,
    );
  } finally {
    stopDaemon(dir, rt);
  }
});

// ===========================================================================
// P2-F6 (MEDIUM): Uncaught `handle.shape` rejection aborts entire `pack`
// instead of degrading that candidate cleanly.
// ===========================================================================

test("P2-F6: a failing handle.shape call for one candidate must degrade that candidate instead of aborting the entire pack", async () => {
  const { dir } = mkProject("p2adv-f6-", {
    "work.ts": "export function run(a: GoodType, b: BoomType, c: AfterType): void { void a; void b; void c; }\n",
  });
  const workPath = path.join(dir, "work.ts");
  const out = await mod.packWithExtractor(
    {
      documentSymbols: async () => [
        {
          name: "run",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 90 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
        },
      ],
      shape: async (p) => {
        if (p.typeName === "BoomType") {
          throw new Error("ERR_INVALID_URL_SCHEME: synthetic shape failure");
        }
        const def = `interface ${p.typeName} { id: number; }`;
        return {
          status: "ok",
          shape: {
            typeName: p.typeName,
            languageId: "typescript",
            definedIn: workPath,
            definedLine: 1,
            defs: [{ name: p.typeName, def }],
            block: def,
            dropped: [],
            droppedBy: [],
          },
        };
      },
    },
    {
      file: workPath,
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "run" },
      budget: 12000,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      noShapes: false,
      noReach: true,
      noCallers: true,
      usages: false,
    },
  );
  assert.strictEqual(out.status, "ok");
  assert.deepStrictEqual(
    out.result.shapes.map((s) => s.typeName),
    ["GoodType", "AfterType"],
  );
  assert.ok(out.result.budget.dropped.some((d) => d.section === "shape" && d.name === "BoomType"));
});

// ===========================================================================
// P2-F7 (LOW-MEDIUM): Priority #5 `usages` steals remaining budget after
// Priority #4 `callers` already truncated entries (including smaller fitting
// callers) due to `--budget`.
// ===========================================================================

test("P2-F7: Priority #5 usages must not be admitted when Priority #4 callers truncated entries due to --budget", async () => {
  const { dir } = mkProject("p2adv-f7-", {
    "work.ts": "export function run(a: GoodType, b: BoomType, c: AfterType): void { void a; void b; void c; }\n",
    "c.ts": "export function c1() {}\nexport function c2() {}\n",
  });
  const workPath = path.join(dir, "work.ts");
  const cPath = path.join(dir, "c.ts");

  // body = 23 tok, budget = 50 -> remaining = 27 tok.
  // c1 = ~48 tok (too big), c2 = ~22 tok (fits in 27 tok, leaving 5 tok), usage1 = ~10 tok.
  // Both strict priority cutoff and greedy-within-priority must yield usages.length === 0.
  const out = await mod.packWithExtractor(
    {
      documentSymbols: async () => [
        {
          name: "run",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 90 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
        },
      ],
      callers: async () => ({
        status: "ok",
        result: {
          symbol: "run",
          file: workPath,
          line: 1,
          languageId: "typescript",
          callers: [
            { name: "c1", file: cPath, line: 1, column: 1, callerDefLine: 1, inWorkspace: true, snippet: "x".repeat(160) },
            { name: "c2", file: cPath, line: 2, column: 1, callerDefLine: 2, inWorkspace: true, snippet: "y".repeat(65) },
          ],
          blastCount: 2,
          provenZero: false,
          truncated: false,
          usages: [{ file: cPath, startLine: 1, endLine: 1, text: "run()" }],
        },
      }),
    },
    {
      file: workPath,
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "run" },
      budget: 50,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      noShapes: true,
      noReach: true,
      noCallers: false,
      usages: true,
    },
  );
  assert.strictEqual(out.status, "ok");
  assert.strictEqual(
    out.result.callers.usages.length,
    0,
    `usages (Priority #5) admitted ${out.result.callers.usages.length} window(s) while callers (Priority #4) kept ${out.result.callers.entries.length} entries with truncated=${out.result.callers.truncated}`,
  );
});
