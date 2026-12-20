"use strict";

// Blind oracle contract tests for Phase 3 (T1-10, T1-11, T1-12).
// Derived strictly from p3-contract.md and the 5 pinned signatures.
// Never reads src/**.
//
// Run: SKIP_LIVE=1 node --test test/c80-v98-p3-oracle.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");
const esbuild = require("esbuild");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

const LSP_KIND = {
  Module: 2,
  Namespace: 3,
  Class: 5,
  Method: 6,
  Constructor: 9,
  Interface: 11,
  Function: 12,
  Struct: 23,
};

const OUTLINE_SHELL_SAFE_BYTES = 9500;

const tempDirs = [];
const activeDaemons = [];
const bundleCleanups = [];

function mkTempDir(prefix = "c80-p3-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir(prefix = "c80p3rt-") {
  const dir = mkTempDir(prefix);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function bundleCli(tag, entrySource) {
  const entry = path.join(__dirname, `.${tag}.entry.ts`);
  const outfile = path.join(__dirname, `.${tag}.bundle.cjs`);
  fs.writeFileSync(entry, entrySource, "utf8");
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    outfile,
    format: "cjs",
    platform: "node",
  });
  const mod = require(outfile);
  const cleanup = () => {
    delete require.cache[require.resolve(outfile)];
    fs.rmSync(entry, { force: true });
    fs.rmSync(outfile, { force: true });
  };
  bundleCleanups.push(cleanup);
  return mod;
}

function runBin(args, { cwd = REPO_ROOT, runtimeDir, timeout = 30000 } = {}) {
  const env = { ...process.env };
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

function trackDaemon(runtimeDir, root) {
  activeDaemons.push({ runtimeDir, root });
}

function stopDaemon(runtimeDir, root) {
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return;
  try {
    runBin(["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 15000 });
  } catch {
    // Best-effort cleanup.
  }
  try {
    for (const entry of fs.readdirSync(runtimeDir)) {
      if (!entry.endsWith(".pid")) continue;
      const pid = Number(fs.readFileSync(path.join(runtimeDir, entry), "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

function hasBinary(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 });
  return res.status === 0;
}

function lspRange(startLine1, startCol0, endLine1, endCol0) {
  return {
    start: { line: startLine1 - 1, character: startCol0 },
    end: { line: endLine1 - 1, character: endCol0 },
  };
}

function makeLspSymbol(name, kind, startLine1, endLine1, selLine1 = startLine1, children = []) {
  return {
    name,
    kind,
    range: lspRange(startLine1, 0, endLine1, 1),
    selectionRange: lspRange(selLine1, 0, selLine1, name.length),
    children,
  };
}

function uriToPath(uriOrPath) {
  if (typeof uriOrPath === "string" && uriOrPath.startsWith("file://")) {
    return path.resolve(fileURLToPath(uriOrPath));
  }
  return path.resolve(uriOrPath);
}

function makeMockExtractor(symbolsByFile = {}) {
  const normalized = new Map();
  for (const [k, v] of Object.entries(symbolsByFile)) {
    normalized.set(path.resolve(k), v);
  }
  return {
    async documentSymbols(uri) {
      return normalized.get(uriToPath(uri)) || [];
    },
  };
}

function makeRawWsSymbol(name, kind, file, line1, containerName = "") {
  return {
    name,
    kind,
    containerName,
    location: {
      uri: pathToFileURL(file).href,
      range: lspRange(line1, 0, line1, name.length),
    },
  };
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

function makeTsWorkspace(files) {
  const ws = mkTempDir("c80-p3-ts-");
  const rt = mkRuntimeDir("c80p3tsrt-");
  fs.mkdirSync(path.join(ws, "node_modules"), { recursive: true });
  fs.symlinkSync(
    path.join(REPO_ROOT, "node_modules", "typescript"),
    path.join(ws, "node_modules", "typescript"),
  );
  writeFile(
    ws,
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ES2022",
        module: "CommonJS",
        noEmit: true,
      },
      include: ["**/*.ts"],
    }),
  );
  for (const [rel, content] of Object.entries(files)) {
    writeFile(ws, rel, content);
  }
  trackDaemon(rt, ws);
  return { ws, rt };
}

// Bundle pinned CLI exports via esbuild (no src/** reads).
const mod = bundleCli(
  "c80-v98-p3-oracle",
  [
    'export { bodyWithExtractor } from "../src/cli/bodyCore";',
    'export { resolveAnySymbolTarget, resolveCallableTarget } from "../src/cli/addressing";',
    'export { computeFindMatchTier, normalizeWorkspaceSymbols } from "../src/cli/findCore";',
  ].join("\n"),
);

test.after(() => {
  for (const { runtimeDir, root } of activeDaemons.splice(0)) {
    stopDaemon(runtimeDir, root);
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const fn of bundleCleanups.splice(0)) {
    fn();
  }
});

// =============================================================================
// Section 1: T1-10 — `body <file>:1` full header/import block (all 5 languages)
// =============================================================================

test("T1-10 unit: bodyWithExtractor at line 1 returns full header block across all 5 languages", async (t) => {
  const cases = [
    {
      name: "Rust file starting with use statements",
      file: "mod.rs",
      languageId: "rust",
      content: ["use std::fmt;", "use std::io;", "", "pub struct S;"].join("\n"),
      expectedStart: 1,
      expectedEnd: 2,
    },
    {
      name: "Rust stops strictly before outer docs/attributes on first decl",
      file: "docmod.rs",
      languageId: "rust",
      content: [
        "use std::fmt;",
        "use std::io;",
        "",
        "/// Doc for S",
        "#[derive(Debug)]",
        "pub struct S;",
      ].join("\n"),
      expectedStart: 1,
      expectedEnd: 2,
      forbidText: "/// Doc for S",
    },
    {
      name: "C# file starting with using statements and file-scoped namespace",
      file: "C.cs",
      languageId: "csharp",
      content: ["using System;", "using System.Linq;", "namespace App;", "", "public class C {}"].join("\n"),
      expectedStart: 1,
      expectedEnd: 3,
    },
    {
      name: "TS file starting with import statements",
      file: "run.ts",
      languageId: "typescript",
      content: [
        'import * as fs from "fs";',
        'import * as path from "path";',
        "",
        "export function run() {}",
      ].join("\n"),
      expectedStart: 1,
      expectedEnd: 2,
    },
    {
      name: "TS file starting with comment contiguous with line-2 imports stops before decl doc",
      file: "hdrcomment.ts",
      languageId: "typescript",
      content: [
        "// file header",
        'import * as fs from "fs";',
        'import * as path from "path";',
        "",
        "/// doc for run",
        "export function run() {}",
      ].join("\n"),
      expectedStart: 1,
      expectedEnd: 3,
      forbidText: "/// doc for run",
    },
    {
      name: "Python file starting with import / from-import statements",
      file: "run.py",
      languageId: "python",
      content: ["import os", "import sys", "from pathlib import Path", "", "def run(): pass"].join("\n"),
      expectedStart: 1,
      expectedEnd: 3,
    },
    {
      name: "Go control: package + import block",
      file: "foo.go",
      languageId: "go",
      content: ["package foo", "", 'import "fmt"', "", "func Run() { fmt.Println() }"].join("\n"),
      expectedStart: 1,
      expectedEnd: 3,
    },
  ];

  for (const row of cases) {
    await t.test(row.name, async () => {
      const ws = mkTempDir("c80-t110-u-");
      const abs = writeFile(ws, row.file, row.content);
      const outcome = await mod.bodyWithExtractor(
        makeMockExtractor({}),
        {
          file: abs,
          languageId: row.languageId,
          target: { kind: "line", line: 1 },
          noDoc: false,
          maxLines: 200,
          workspaceRoot: ws,
        },
        "lsp",
      );
      assert.strictEqual(outcome.status, "ok", `${row.name}: expected ok, got ${JSON.stringify(outcome)}`);
      const res = outcome.result;
      assert.strictEqual(res.kind, "header", `${row.name}: kind`);
      assert.strictEqual(res.symbol, "<header>", `${row.name}: symbol`);
      assert.strictEqual(res.startLine, row.expectedStart, `${row.name}: startLine`);
      assert.strictEqual(res.endLine, row.expectedEnd, `${row.name}: endLine`);
      assert.strictEqual(res.imports, undefined, `${row.name}: imports must be undefined`);
      if (row.forbidText) {
        const rendered = String(res.body ?? res.text ?? res.code ?? "");
        assert.ok(
          !rendered.includes(row.forbidText),
          `${row.name}: header must stop before ${JSON.stringify(row.forbidText)}`,
        );
      }
    });
  }
});

test("T1-10 unit controls: line>1 import, empty/blank files, same-line decl", async (t) => {
  await t.test("TS line 3 import after comment stays kind=import", async () => {
    const ws = mkTempDir("c80-t110-c1-");
    const abs = writeFile(
      ws,
      "c.ts",
      ["// hdr", "", 'import a from "a";', 'import b from "b";', "", "export const x = 1;"].join("\n"),
    );
    const outcome = await mod.bodyWithExtractor(
      makeMockExtractor({}),
      {
        file: abs,
        languageId: "typescript",
        target: { kind: "line", line: 3 },
        noDoc: false,
        maxLines: 200,
        workspaceRoot: ws,
      },
      "lsp",
    );
    assert.strictEqual(outcome.status, "ok", JSON.stringify(outcome));
    assert.strictEqual(outcome.result.kind, "import");
    assert.strictEqual(outcome.result.startLine, 3);
    assert.strictEqual(outcome.result.endLine, 3);
  });

  await t.test("Rust line 3 use after //! doc stays kind=import", async () => {
    const ws = mkTempDir("c80-t110-c2-");
    const abs = writeFile(
      ws,
      "lib.rs",
      ["//! crate doc", "", "use std::fmt;", "use std::io;", "", "pub struct S;"].join("\n"),
    );
    const outcome = await mod.bodyWithExtractor(
      makeMockExtractor({}),
      {
        file: abs,
        languageId: "rust",
        target: { kind: "line", line: 3 },
        noDoc: false,
        maxLines: 200,
        workspaceRoot: ws,
      },
      "lsp",
    );
    assert.strictEqual(outcome.status, "ok", JSON.stringify(outcome));
    assert.strictEqual(outcome.result.kind, "import");
    assert.strictEqual(outcome.result.startLine, 3);
    assert.strictEqual(outcome.result.endLine, 3);
  });

  for (const row of [
    { name: "empty file refuses not-found", file: "empty.ts", content: "" },
    { name: "blank-only file refuses not-found", file: "blank.ts", content: "   \n\n" },
  ]) {
    await t.test(row.name, async () => {
      const ws = mkTempDir("c80-t110-empty-");
      const abs = writeFile(ws, row.file, row.content);
      const outcome = await mod.bodyWithExtractor(
        makeMockExtractor({}),
        {
          file: abs,
          languageId: "typescript",
          target: { kind: "line", line: 1 },
          noDoc: false,
          maxLines: 200,
          workspaceRoot: ws,
        },
        "lsp",
      );
      assert.strictEqual(outcome.status, "not-found", `${row.name}: expected not-found, got ${JSON.stringify(outcome)}`);
    });
  }

  await t.test("same-line import + exported function on line 1 stays kind=function", async () => {
    const ws = mkTempDir("c80-t110-same-");
    const abs = writeFile(ws, "same.ts", 'import { A } from "./a"; export function useA() { return A; }\n');
    const sym = makeLspSymbol("useA", LSP_KIND.Function, 1, 1, 1);
    const outcome = await mod.bodyWithExtractor(
      makeMockExtractor({ [abs]: [sym] }),
      {
        file: abs,
        languageId: "typescript",
        target: { kind: "line", line: 1 },
        noDoc: false,
        maxLines: 200,
        workspaceRoot: ws,
      },
      "lsp",
    );
    assert.strictEqual(outcome.status, "ok", JSON.stringify(outcome));
    assert.strictEqual(outcome.result.kind, "function");
    assert.strictEqual(outcome.result.symbol, "useA");
  });
});

test("T1-10 E2E (TS CLI): body <file>:1 returns full header block, controls preserved", () => {
  const { ws, rt } = makeTsWorkspace({
    "a.ts": "export const A = 1;\n",
    "header.ts": [
      'import * as fs from "fs";',
      'import * as path from "path";',
      "",
      "export function run(): string { return path.basename(fs.constants ? 'a' : 'b'); }",
      "",
    ].join("\n"),
    "comment_hdr.ts": [
      "// file header",
      "",
      'import { A } from "./a";',
      'import * as path from "path";',
      "",
      "export function useIt() { return A + path.sep.length; }",
      "",
    ].join("\n"),
    "empty.ts": "",
    "same_line.ts": 'import { A } from "./a"; export function useA() { return A; }\n',
  });

  const hdr = runBin(["body", "header.ts:1", "--json"], { cwd: ws, runtimeDir: rt });
  assert.strictEqual(hdr.status, 0, hdr.stderr || hdr.stdout);
  assert.strictEqual(hdr.json.ok, true);
  assert.strictEqual(hdr.json.result.kind, "header");
  assert.strictEqual(hdr.json.result.symbol, "<header>");
  assert.strictEqual(hdr.json.result.startLine, 1);
  assert.strictEqual(hdr.json.result.endLine, 2);
  assert.strictEqual(hdr.json.result.imports, undefined);

  const imp = runBin(["body", "comment_hdr.ts:3", "--json"], { cwd: ws, runtimeDir: rt });
  assert.strictEqual(imp.status, 0, imp.stderr || imp.stdout);
  assert.strictEqual(imp.json.ok, true);
  assert.strictEqual(imp.json.result.kind, "import");
  assert.strictEqual(imp.json.result.startLine, 3);
  assert.strictEqual(imp.json.result.endLine, 3);

  const empty = runBin(["body", "empty.ts:1", "--json"], { cwd: ws, runtimeDir: rt });
  assert.notStrictEqual(empty.status, 0, "empty file :1 must fail");
  assert.strictEqual(empty.json.ok, false);
  assert.strictEqual(empty.json.error.code, "not-found");

  const same = runBin(["body", "same_line.ts:1", "--json"], { cwd: ws, runtimeDir: rt });
  assert.strictEqual(same.status, 0, same.stderr || same.stdout);
  assert.strictEqual(same.json.ok, true);
  assert.strictEqual(same.json.result.kind, "function");
  assert.strictEqual(same.json.result.symbol, "useA");
});

// =============================================================================
// Section 2: T1-11 — Trivia attachment & blank-line gap lookahead (all 5 langs)
// =============================================================================

test("T1-11 unit: resolveAnySymbolTarget and bodyWithExtractor attach rich multi-line trivia", async (t) => {
  const cases = [
    {
      name: "TS block comment with internal blank line",
      file: "blk.ts",
      languageId: "typescript",
      content: ["/*", "Summary", "", "Details", "*/", "export function f() {", "  return 1;", "}"].join("\n"),
      symbols: () => [makeLspSymbol("f", LSP_KIND.Function, 6, 8, 6)],
      queryLines: [1, 2, 3, 4, 5],
      expectedName: "f",
    },
    {
      name: "TS decorator with internal blank line",
      file: "comp.ts",
      languageId: "typescript",
      content: ["@Component({", "", '  selector: "x"', "})", "export class C {}"].join("\n"),
      symbols: () => [makeLspSymbol("C", LSP_KIND.Class, 5, 5, 5)],
      queryLines: [1, 2, 3, 4],
      expectedName: "C",
    },
    {
      name: "TS generic decorator spanning lines",
      file: "gen.ts",
      languageId: "typescript",
      content: ["@Inject<", "  Service", ">()", "export function injected() {}"].join("\n"),
      symbols: () => [makeLspSymbol("injected", LSP_KIND.Function, 4, 4, 4)],
      queryLines: [1, 2, 3],
      expectedName: "injected",
    },
    {
      name: "Python decorator with internal blank line",
      file: "dc.py",
      languageId: "python",
      content: ["@dataclass(", "    frozen=True,", "", "    slots=True,", ")", "class C:", "    x: int"].join("\n"),
      symbols: () => [makeLspSymbol("C", LSP_KIND.Class, 6, 7, 6)],
      queryLines: [1, 2, 3, 4, 5],
      expectedName: "C",
    },
    {
      name: "Python comment with apostrophe inside multi-line decorator",
      file: "apos.py",
      languageId: "python",
      content: ["@decorate(", "    # don't break", "    value=1,", ")", "def guarded():", "    pass"].join("\n"),
      symbols: () => [makeLspSymbol("guarded", LSP_KIND.Function, 5, 6, 5)],
      queryLines: [1, 2, 3, 4],
      expectedName: "guarded",
    },
    {
      name: "Python triple-quoted string inside multi-line decorator",
      file: "tri.py",
      languageId: "python",
      content: ["@meta(", '    """', "    line one", "", "    line two", '    """', ")", "def documented():", "    pass"].join("\n"),
      symbols: () => [makeLspSymbol("documented", LSP_KIND.Function, 8, 9, 8)],
      queryLines: [1, 2, 4, 7],
      expectedName: "documented",
    },
    {
      name: "Go block comment with internal blank line",
      file: "go_doc.go",
      languageId: "go",
      content: ["package p", "", "/*", "Doc para 1", "", "Doc para 2", "*/", "func F() {}"].join("\n"),
      symbols: () => [makeLspSymbol("F", LSP_KIND.Function, 8, 8, 8)],
      queryLines: [3, 4, 5, 6, 7],
      expectedName: "F",
    },
    {
      name: "C# raw string attribute with internal blank line",
      file: "RawAttr.cs",
      languageId: "csharp",
      content: ["public class S {", '[InlineData("""', "a", "", "b", '""")]', "public void T() {}", "}"].join("\n"),
      symbols: () => [
        makeLspSymbol("S", LSP_KIND.Class, 1, 8, 1, [makeLspSymbol("T", LSP_KIND.Method, 7, 7, 7)]),
      ],
      queryLines: [2, 3, 4, 5, 6],
      expectedName: "S.T",
    },
    {
      name: "C# multi-line modifiers and return type above defLine",
      file: "Mods.cs",
      languageId: "csharp",
      content: ["/// Doc", "[Fact]", "public static async", "Task RunAsync() {}"].join("\n"),
      symbols: () => [makeLspSymbol("RunAsync", LSP_KIND.Method, 4, 4, 4)],
      queryLines: [1, 2, 3],
      expectedName: "RunAsync",
    },
    {
      name: "C# #pragma between doc comment and declaration",
      file: "Pragma.cs",
      languageId: "csharp",
      content: ["/// Doc", "#pragma warning disable CS1591", "public void P() {}"].join("\n"),
      symbols: () => [makeLspSymbol("P", LSP_KIND.Method, 3, 3, 3)],
      queryLines: [1, 2],
      expectedName: "P",
    },
    {
      name: "C# verbatim string with ] inside attribute",
      file: "Verb.cs",
      languageId: "csharp",
      content: ["/// Doc", '[Description(@"a ""quoted"" ] text")]', "public void V() {}"].join("\n"),
      symbols: () => [makeLspSymbol("V", LSP_KIND.Method, 3, 3, 3)],
      queryLines: [1, 2],
      expectedName: "V",
    },
  ];

  for (const row of cases) {
    await t.test(row.name, async () => {
      const ws = mkTempDir("c80-t111-u-");
      const abs = writeFile(ws, row.file, row.content);
      const extractor = makeMockExtractor({ [abs]: row.symbols() });

      for (const line of row.queryLines) {
        const resolved = await mod.resolveAnySymbolTarget(
          extractor,
          abs,
          { kind: "line", line },
          "lsp",
          row.languageId,
          { workspaceRoot: ws },
        );
        assert.strictEqual(
          resolved.status,
          "ok",
          `${row.name} line ${line}: resolveAnySymbolTarget got ${JSON.stringify(resolved)}`,
        );
        assert.strictEqual(
          resolved.target.symbol,
          row.expectedName,
          `${row.name} line ${line}: resolveAnySymbolTarget symbol`,
        );

        const body = await mod.bodyWithExtractor(
          extractor,
          {
            file: abs,
            languageId: row.languageId,
            target: { kind: "line", line },
            noDoc: false,
            maxLines: 200,
            workspaceRoot: ws,
          },
          "lsp",
        );
        assert.strictEqual(
          body.status,
          "ok",
          `${row.name} line ${line}: bodyWithExtractor got ${JSON.stringify(body)}`,
        );
        assert.strictEqual(body.result.symbol, row.expectedName, `${row.name} line ${line}: body symbol`);
      }
    });
  }
});

test("T1-11 unit: resolveCallableTarget resolves doc comments above functions across all 5 languages", async (t) => {
  const cases = [
    {
      name: "TS doc comment line",
      file: "fn.ts",
      languageId: "typescript",
      content: ["/** doc */", "export function alpha() {}"].join("\n"),
      docLine: 1,
      sym: makeLspSymbol("alpha", LSP_KIND.Function, 2, 2, 2),
      expected: "alpha",
    },
    {
      name: "Go doc comment line",
      file: "fn.go",
      languageId: "go",
      content: ["package p", "", "// Alpha does work.", "func Alpha() {}"].join("\n"),
      docLine: 3,
      sym: makeLspSymbol("Alpha", LSP_KIND.Function, 4, 4, 4),
      expected: "Alpha",
    },
    {
      name: "C# XML doc comment line",
      file: "Fn.cs",
      languageId: "csharp",
      content: ["/// <summary>doc</summary>", "public void Alpha() {}"].join("\n"),
      docLine: 1,
      sym: makeLspSymbol("Alpha", LSP_KIND.Method, 2, 2, 2),
      expected: "Alpha",
    },
    {
      name: "Python comment line",
      file: "fn.py",
      languageId: "python",
      content: ["# doc", "def alpha():", "    pass"].join("\n"),
      docLine: 1,
      sym: makeLspSymbol("alpha", LSP_KIND.Function, 2, 3, 2),
      expected: "alpha",
    },
    {
      name: "Rust doc comment line",
      file: "fn.rs",
      languageId: "rust",
      content: ["/// doc", "pub fn alpha() {}"].join("\n"),
      docLine: 1,
      sym: makeLspSymbol("alpha", LSP_KIND.Function, 2, 2, 2),
      expected: "alpha",
    },
  ];

  for (const row of cases) {
    await t.test(row.name, async () => {
      const ws = mkTempDir("c80-t111-call-");
      const abs = writeFile(ws, row.file, row.content);
      const resolved = await mod.resolveCallableTarget(
        makeMockExtractor({ [abs]: [row.sym] }),
        abs,
        { kind: "line", line: row.docLine },
        "lsp",
        row.languageId,
        { workspaceRoot: ws },
      );
      assert.strictEqual(resolved.status, "ok", `${row.name}: got ${JSON.stringify(resolved)}`);
      assert.strictEqual(resolved.target.symbol, row.expected, `${row.name}: callable symbol`);
    });
  }
});

test("T1-11 unit: bodyWithExtractor snaps blank-line and comment-gap lines forward across all 5 languages", async (t) => {
  const cases = [
    {
      name: "Rust blank line between top-level functions",
      file: "gap.rs",
      languageId: "rust",
      content: ["pub fn a() {}", "", "pub fn b() {}"].join("\n"),
      symbols: [makeLspSymbol("a", LSP_KIND.Function, 1, 1, 1), makeLspSymbol("b", LSP_KIND.Function, 3, 3, 3)],
      gapLine: 2,
      expected: "b",
    },
    {
      name: "Rust comment gap line between top-level functions",
      file: "cgap.rs",
      languageId: "rust",
      content: ["pub fn a() {}", "", "// section B", "", "pub fn b() {}"].join("\n"),
      symbols: [makeLspSymbol("a", LSP_KIND.Function, 1, 1, 1), makeLspSymbol("b", LSP_KIND.Function, 5, 5, 5)],
      gapLine: 3,
      expected: "b",
    },
    {
      name: "TS blank line between top-level functions",
      file: "gap.ts",
      languageId: "typescript",
      content: ["export function a() {}", "", "export function b() {}"].join("\n"),
      symbols: [makeLspSymbol("a", LSP_KIND.Function, 1, 1, 1), makeLspSymbol("b", LSP_KIND.Function, 3, 3, 3)],
      gapLine: 2,
      expected: "b",
    },
    {
      name: "Python blank line between top-level functions",
      file: "gap.py",
      languageId: "python",
      content: ["def a():", "    pass", "", "def b():", "    pass"].join("\n"),
      symbols: [makeLspSymbol("a", LSP_KIND.Function, 1, 2, 1), makeLspSymbol("b", LSP_KIND.Function, 4, 5, 4)],
      gapLine: 3,
      expected: "b",
    },
    {
      name: "Go blank line between top-level functions",
      file: "gap.go",
      languageId: "go",
      content: ["package p", "", "func A() {}", "", "func B() {}"].join("\n"),
      symbols: [makeLspSymbol("A", LSP_KIND.Function, 3, 3, 3), makeLspSymbol("B", LSP_KIND.Function, 5, 5, 5)],
      gapLine: 4,
      expected: "B",
    },
    {
      name: "C# blank line between methods",
      file: "Gap.cs",
      languageId: "csharp",
      content: ["public class C {", "  public void A() {}", "", "  public void B() {}", "}"].join("\n"),
      symbols: [
        makeLspSymbol("C", LSP_KIND.Class, 1, 5, 1, [
          makeLspSymbol("A", LSP_KIND.Method, 2, 2, 2),
          makeLspSymbol("B", LSP_KIND.Method, 4, 4, 4),
        ]),
      ],
      gapLine: 3,
      expected: "C.B",
    },
  ];

  for (const row of cases) {
    await t.test(row.name, async () => {
      const ws = mkTempDir("c80-t111-gap-");
      const abs = writeFile(ws, row.file, row.content);
      const outcome = await mod.bodyWithExtractor(
        makeMockExtractor({ [abs]: row.symbols }),
        {
          file: abs,
          languageId: row.languageId,
          target: { kind: "line", line: row.gapLine },
          noDoc: false,
          maxLines: 200,
          workspaceRoot: ws,
        },
        "lsp",
      );
      assert.strictEqual(outcome.status, "ok", `${row.name}: got ${JSON.stringify(outcome)}`);
      assert.strictEqual(outcome.result.symbol, row.expected, `${row.name}: snapped symbol`);
    });
  }

  await t.test("blank and comment lines at EOF after last symbol still refuse not-found", async () => {
    const ws = mkTempDir("c80-t111-eof-");
    const abs = writeFile(ws, "eof.ts", ["export function only() {}", "", "// trailing comment", ""].join("\n"));
    const extractor = makeMockExtractor({ [abs]: [makeLspSymbol("only", LSP_KIND.Function, 1, 1, 1)] });
    for (const line of [2, 3, 4]) {
      const outcome = await mod.bodyWithExtractor(
        extractor,
        {
          file: abs,
          languageId: "typescript",
          target: { kind: "line", line },
          noDoc: false,
          maxLines: 200,
          workspaceRoot: ws,
        },
        "lsp",
      );
      assert.strictEqual(
        outcome.status,
        "not-found",
        `EOF line ${line} must return status=not-found, got ${JSON.stringify(outcome)}`,
      );
    }
  });
});

// =============================================================================
// Section 3: T1-12 Part A — `c80 outline --all` & visible directory notice
// =============================================================================

test("T1-12 Part A (TS CLI): outline dir default notice, --all inclusion, and --all --exported refusal", () => {
  const { ws, rt } = makeTsWorkspace({
    "dir/a.ts": [
      "export function pubFn(): number { return 1; }",
      "function privHelper(): number { return 2; }",
      "",
    ].join("\n"),
    "dir/a.test.ts": ["function testHelper(): number { return 3; }", ""].join("\n"),
  });

  // Default directory mode: visible notice mentioning --exported and --all; hides private/test items.
  const defText = runBin(["outline", "dir"], { cwd: ws, runtimeDir: rt });
  assert.strictEqual(defText.status, 0, defText.stderr || defText.stdout);
  assert.match(defText.stdout, /--exported/);
  assert.match(defText.stdout, /--all/);
  assert.match(defText.stdout, /\bpubFn\b/);
  assert.doesNotMatch(defText.stdout, /\bprivHelper\b/);
  assert.doesNotMatch(defText.stdout, /\btestHelper\b/);
  assert.ok(
    Buffer.byteLength(defText.stdout, "utf8") <= OUTLINE_SHELL_SAFE_BYTES,
    `outline dir output must stay <= ${OUTLINE_SHELL_SAFE_BYTES} bytes`,
  );

  // --all --json includes private and test symbols.
  const allJson = runBin(["outline", "dir", "--all", "--json"], { cwd: ws, runtimeDir: rt });
  assert.strictEqual(allJson.status, 0, allJson.stderr || allJson.stdout);
  assert.strictEqual(allJson.json.ok, true);
  const flatAll = JSON.stringify(allJson.json.result);
  assert.match(flatAll, /\bpubFn\b/);
  assert.match(flatAll, /\bprivHelper\b/);
  assert.match(flatAll, /\btestHelper\b/);

  // --all --exported conflicts: exit 2 with error.code === "usage".
  const conflict = runBin(["outline", "dir", "--all", "--exported", "--json"], { cwd: ws, runtimeDir: rt });
  assert.strictEqual(conflict.status, 2, `expected exit 2, got ${conflict.status}: ${conflict.stdout}`);
  assert.strictEqual(conflict.json.ok, false);
  assert.strictEqual(conflict.json.error.code, "usage");
});

// =============================================================================
// Section 4: T1-12 Part B — `c80 find` query syntax parity (Go, C#, Rust)
// =============================================================================

test("T1-12 Part B unit: Go package-qualified and C# namespace-qualified queries match at tier 0 with compact targets", async (t) => {
  const ws = mkTempDir("c80-t112-find-");
  const goFile = writeFile(
    ws,
    "table/table.go",
    [
      "package table",
      "",
      "type Options struct{}",
      "type Table struct{}",
      "func NewTable() *Table { return &Table{} }",
      "func (t *Table) Size() int { return 0 }",
    ].join("\n"),
  );
  const csFile = writeFile(
    ws,
    "Models/Order.cs",
    [
      "namespace MyApp.Models;",
      "",
      "public class Order {",
      "  public void Validate() {}",
      "}",
      "public class Service {",
      "  public void Process(string x) {}",
      "}",
      "public class Box {}",
    ].join("\n"),
  );

  const fileExists = (p) => fs.existsSync(p);
  const readText = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : undefined);

  const goRaw = [
    makeRawWsSymbol("Options", LSP_KIND.Struct, goFile, 3, ""),
    makeRawWsSymbol("NewTable", LSP_KIND.Function, goFile, 5, ""),
    makeRawWsSymbol("(*Table).Size", LSP_KIND.Method, goFile, 6, ""),
  ];

  for (const row of [
    { query: "table.Options", expectTarget: "table/table.go::Options" },
    { query: "table.NewTable", expectTarget: "table/table.go::NewTable" },
    { query: "table.(*Table).Size", expectTargetRe: /^table\/table\.go::.*Size$/ },
  ]) {
    await t.test(`Go query ${row.query}`, () => {
      const ranked = mod.normalizeWorkspaceSymbols({
        query: row.query,
        rawItems: goRaw,
        extractorLanguageId: "go",
        workspaceRoot: ws,
        fileExists,
        readText,
      });
      assert.ok(Array.isArray(ranked) && ranked.length > 0, `expected match for ${row.query}`);
      const hit = ranked[0];
      assert.strictEqual(hit.matchTier, 0, `${row.query}: expected matchTier 0, got ${hit.matchTier}`);
      if (row.expectTarget) {
        assert.strictEqual(hit.entry.target, row.expectTarget);
      } else {
        assert.match(hit.entry.target, row.expectTargetRe);
      }
      assert.ok(!hit.entry.target.includes("::table."), `target must stay compact: ${hit.entry.target}`);
    });
  }

  await t.test("computeFindMatchTier supports scopePrefixes for Go and C#", () => {
    assert.strictEqual(mod.computeFindMatchTier("table.Options", "Options", "Options", ["table"]), 0);
    assert.strictEqual(
      mod.computeFindMatchTier("table.(*Table).Size", "Size", "Table.Size", ["table"]),
      0,
    );
    assert.strictEqual(
      mod.computeFindMatchTier("MyApp.Models.Order", "Order", "Order", ["MyApp.Models"]),
      0,
    );
    assert.strictEqual(
      mod.computeFindMatchTier("MyApp.Models.Order.Validate", "Validate", "Order.Validate", ["MyApp.Models"]),
      0,
    );
  });

  const csRaw = [
    makeRawWsSymbol("Order", LSP_KIND.Class, csFile, 3, "MyApp.Models"),
    makeRawWsSymbol("Validate", LSP_KIND.Method, csFile, 4, "Order"),
    makeRawWsSymbol("Process(string)", LSP_KIND.Method, csFile, 7, "Service"),
    makeRawWsSymbol("Box", LSP_KIND.Class, csFile, 9, "MyApp.Models"),
  ];

  for (const row of [
    { query: "MyApp.Models.Order", expectTarget: "Models/Order.cs::Order" },
    { query: "MyApp.Models.Order.Validate", expectTarget: "Models/Order.cs::Order.Validate" },
  ]) {
    await t.test(`C# query ${row.query}`, () => {
      const ranked = mod.normalizeWorkspaceSymbols({
        query: row.query,
        rawItems: csRaw,
        extractorLanguageId: "csharp",
        workspaceRoot: ws,
        fileExists,
        readText,
      });
      assert.ok(Array.isArray(ranked) && ranked.length > 0, `expected match for ${row.query}`);
      const hit = ranked[0];
      assert.strictEqual(hit.matchTier, 0, `${row.query}: expected matchTier 0, got ${hit.matchTier}`);
      assert.strictEqual(hit.entry.target, row.expectTarget);
    });
  }

  await t.test("C# overload mismatch Service.Process(BogusType) must NOT match Service.Process(string)", () => {
    const ranked = mod.normalizeWorkspaceSymbols({
      query: "Service.Process(BogusType)",
      rawItems: csRaw,
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.strictEqual(ranked.length, 0, `mismatched overload must not match: ${JSON.stringify(ranked)}`);
  });

  await t.test("C# generic arity mismatch Box<T, U> must NOT match non-generic Box", () => {
    const ranked = mod.normalizeWorkspaceSymbols({
      query: "Box<T, U>",
      rawItems: csRaw,
      extractorLanguageId: "csharp",
      workspaceRoot: ws,
      fileExists,
      readText,
    });
    assert.strictEqual(ranked.length, 0, `mismatched generic arity must not match: ${JSON.stringify(ranked)}`);
  });
});

test("T1-12 Part B E2E (Rust CLI): find impl / Trait for Type returns kind=impl with usable body target", (t) => {
  if (process.env.SKIP_LIVE === "1") {
    t.skip("SKIP_LIVE=1");
    return;
  }
  if (!hasBinary("cargo") || !hasBinary("rust-analyzer")) {
    t.skip("cargo or rust-analyzer not installed");
    return;
  }

  const ws = mkTempDir("c80-t112-rs-");
  const rt = mkRuntimeDir("c80p3rsrt-");
  trackDaemon(rt, ws);

  writeFile(
    ws,
    "Cargo.toml",
    ["[package]", 'name = "p3demo"', 'version = "0.1.0"', 'edition = "2021"', ""].join("\n"),
  );
  writeFile(
    ws,
    "src/lib.rs",
    [
      "use std::ops::Deref;",
      "",
      "pub struct Inner;",
      "pub struct UnbufferedConnectionCommon(pub Inner);",
      "",
      "impl Deref for UnbufferedConnectionCommon {",
      "    type Target = Inner;",
      "    fn deref(&self) -> &Self::Target { &self.0 }",
      "}",
      "",
      "pub struct Tape;",
      "",
      "impl Tape {",
      "    pub fn rewind(&self) {}",
      "}",
      "",
    ].join("\n"),
  );

  for (const query of [
    "Deref for UnbufferedConnectionCommon",
    "impl Deref for UnbufferedConnectionCommon",
    "impl Tape",
  ]) {
    const found = runBin(["find", query, "--lang", "rs", "--json"], { cwd: ws, runtimeDir: rt, timeout: 60000 });
    assert.strictEqual(found.status, 0, `${query}: ${found.stderr || found.stdout}`);
    assert.strictEqual(found.json.ok, true);
    const items = found.json.result.items || found.json.result.matches || found.json.result;
    assert.ok(Array.isArray(items) && items.length > 0, `${query}: expected impl match`);
    const implHit = items.find((i) => i.kind === "impl");
    assert.ok(implHit, `${query}: expected kind=impl item, got ${JSON.stringify(items)}`);
    const body = runBin(["body", implHit.target, "--json"], { cwd: ws, runtimeDir: rt, timeout: 60000 });
    assert.strictEqual(body.status, 0, `${query} body(${implHit.target}): ${body.stderr || body.stdout}`);
    assert.strictEqual(body.json.ok, true);
  }
});
