"use strict";

// Adversarial Review reproduction suite for session-v82 Phase 1 (`c80 shape` Hardening).
//
// Every test below reproduces a concrete, empirically verified defect against the
// built CLI (`dist/c80.cjs`) or pure helpers (`src/cli/shapeCore.ts`).
//
// Isolation: every CLI test creates a fresh 0700 C80_RUNTIME_DIR via
// fs.realpathSync(fs.mkdtempSync(...)), stops its daemon via `c80 stop --root`,
// tracks daemon PIDs, and guarantees zero orphan processes on exit.
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { bundleCore } = require("./.blind-util.cjs");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const { mod: coreMod, cleanup: cleanupBundle } = bundleCore(
  "c80-v82-p1-adv",
  'export { prioritizeGoMethods } from "../src/cli/shapeCore";\n',
);

const activeSandboxes = new Set();
const trackedPids = new Set();

function hasBinary(name) {
  const res = spawnSync("which", [name], {
    env: { ...process.env, PATH: PATH_WITH_BIN },
    encoding: "utf8",
  });
  return res.status === 0 && Boolean((res.stdout || "").trim());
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
    process.platform === "win32" ? "junction" : "dir",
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
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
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
    // best-effort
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
    // fallback in test.after
  }
}

async function withIsolatedWorkspace(tag, fn) {
  assert.ok(fs.existsSync(C80_BIN), `built CLI missing at ${C80_BIN}`);
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80adv-${tag}-rt-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80adv-${tag}-ws-`)));
  spawnSync("git", ["init", "-q"], { cwd: ws, encoding: "utf8", timeout: 10000 });

  const sb = { runtimeDir, ws };
  activeSandboxes.add(sb);
  try {
    return await fn(sb);
  } finally {
    activeSandboxes.delete(sb);
    recordDaemonPidSync(ws, runtimeDir);
    try {
      await runC80(["stop", "--root", ws, "--json"], { cwd: ws, runtimeDir, timeoutMs: 15000 });
    } catch {
      stopDaemonSync(ws, runtimeDir);
    }
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
}

test.after(async () => {
  cleanupBundle();
  for (const sb of [...activeSandboxes]) {
    activeSandboxes.delete(sb);
    stopDaemonSync(sb.ws, sb.runtimeDir);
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
});

// ===========================================================================
// F1, F3, F5, F6: Go adversarial repros (live gopls)
// ===========================================================================

test("Phase 1 ADV [Go]: F1 const-budget drops, F3 vendor/ poisoning, F5 pkg-clause & comment-blind regex, F6 const parser", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not found on PATH");
    return;
  }

  await withIsolatedWorkspace("go", async (sb) => {
    const bigVariants = Array.from(
      { length: 100 },
      (_, i) => `\tBigVal${String(i).padStart(3, "0")} BigEnum = ${i}`,
    ).join("\n");

    writeFiles(sb.ws, {
      "go.mod": "module example.com/advgo\n\ngo 1.21\n\nrequire example.com/dep v1.0.0\n",
      "vendor/modules.txt": "# example.com/dep v1.0.0\n## explicit; go 1.21\nexample.com/dep\n",
      "vendor/example.com/dep/dep.go": "package dep\ntype Options struct { FromVendor bool }\n",
      "app.go": [
        "package advgo",
        "",
        'import "example.com/dep"',
        "",
        "type Options struct {",
        "\tFromApp bool",
        "\tDep     dep.Options",
        "}",
        "",
        "type BigEnum int",
        "",
        "const (",
        bigVariants,
        ")",
        "",
        "type Holder struct {",
        "\tName string",
        "\tBig  BigEnum",
        "}",
        "",
        "type Delim string",
        'const ( DelimSemi Delim = ";"; DelimColon Delim = ":" )',
        "",
        "type InlineEnum int",
        "const (",
        "\tInlA InlineEnum = iota",
        "\tInlB )",
        "",
        "type RawEnum string",
        "const (",
        "\tRawA RawEnum = `line1",
        "line2`",
        '\tRawB RawEnum = "ok"',
        ")",
        "",
        "type Tagged int",
        "/* doc */ const (",
        "\tTaggedOne Tagged = iota",
        "\tTaggedTwo",
        ")",
        "",
      ].join("\n"),
      "sibling_tagged.go": [
        "/*",
        "package wrong_comment_pkg",
        "*/",
        "package advgo",
        "",
        "const (",
        "\tTaggedThree Tagged = 3",
        ")",
        "",
      ].join("\n"),
      "foo/a.go": "package bar\ntype Collide struct { FromFooBar int }\n",
      "bar/b.go": "package baz\ntype Collide struct { FromBarBaz int }\n",
      "commentpkg/c.go": [
        "/*",
        "package fake",
        "*/",
        "package realpkg",
        "type Commented struct { X int }",
        "",
      ].join("\n"),
    });

    const goEnv = { GOPROXY: "off", GOWORK: "off", GOFLAGS: "-mod=vendor" };

    await t.test("F1a: root Go const enum must never drop to empty block/defs at --budget 120 (off-by-one linesCost)", async () => {
      const res = await runC80(
        ["shape", "BigEnum", "--lang", "go", "--budget", "120", "--wait-ready", "45000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 75000 },
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assert.strictEqual(res.status, 0, `expected exit 0; stdout=${res.stdout} stderr=${res.stderr}`);
      assert.strictEqual(res.json?.ok, true);
      assert.ok(
        res.json.result.defs.length >= 1 && res.json.result.block.includes("type BigEnum int"),
        `F1a: root BigEnum dropped atomically to empty at --budget 120: ${JSON.stringify(res.json.result)}`,
      );
    });

    await t.test("F1b: transitive Go const enum must fit truncated variants within remaining budget instead of dropping whole", async () => {
      const res = await runC80(
        ["shape", "Holder", "--lang", "go", "--budget", "300", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(res.status, 0);
      assert.strictEqual(res.json?.ok, true);
      assert.ok(
        res.json.result.defs.some((d) => d.name === "BigEnum") && res.json.result.block.includes("BigVal000"),
        `F1b: transitive BigEnum dropped whole despite ~750 free chars in --budget 300: ${JSON.stringify(res.json.result)}`,
      );
    });

    await t.test("F3: vendored dependency under vendor/ must NOT cause false ambiguous-symbol on unique workspace type", async () => {
      const res = await runC80(
        ["shape", "Options", "--lang", "go", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(
        res.status,
        0,
        `F3: unique workspace Options must resolve (ignoring vendor/), got exit ${res.status}: ${res.stdout}`,
      );
      assert.strictEqual(res.json?.ok, true);
      assert.ok(res.json.result.block.includes("FromApp"), `expected workspace Options:\n${res.json.result.block}`);
      assert.ok(!res.json.result.block.includes("FromVendor"), `must not resolve vendor Options:\n${res.json.result.block}`);
    });

    await t.test("F5a: qualified pkg.Type must honor explicit package clause instead of colliding on directory name", async () => {
      const res = await runC80(
        ["shape", "bar.Collide", "--lang", "go", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(
        res.status,
        0,
        `F5a: bar.Collide uniquely matches foo/a.go (package bar), not bar/b.go (package baz); got exit ${res.status}: ${res.stdout}`,
      );
      assert.strictEqual(res.json?.ok, true);
      assert.ok(res.json.result.block.includes("FromFooBar"), `expected foo/a.go Collide:\n${res.json.result.block}`);
    });

    await t.test("F5b-pkg: block comment containing 'package ...' must not break pkg.Type resolution", async () => {
      const pkgRes = await runC80(
        ["shape", "realpkg.Commented", "--lang", "go", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(
        pkgRes.status,
        0,
        `F5b-pkg: realpkg.Commented must resolve despite /* package fake */ comment; got exit ${pkgRes.status}: ${pkgRes.stdout}`,
      );
      assert.ok(pkgRes.json?.result?.block?.includes("Commented"));
    });

    await t.test("F5b-const: block comment containing 'package ...' in sibling file must not drop Go const enum variants", async () => {
      const taggedRes = await runC80(
        ["shape", "Tagged", "--lang", "go", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(taggedRes.status, 0);
      assert.ok(
        taggedRes.json?.result?.block?.includes("TaggedThree"),
        `F5b-const: sibling_tagged.go const TaggedThree dropped due to /* package wrong_comment_pkg */ comment:\n${taggedRes.json?.result?.block}`,
      );
    });

    await t.test("F6a: inline Go const (...) with ';' inside string literal must not split inside quotes", async () => {
      const delimRes = await runC80(["shape", "Delim", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(delimRes.status, 0);
      assert.ok(
        delimRes.json.result.block.includes('DelimSemi Delim = ";"'),
        `F6a: inline const split inside quoted ";":\n${delimRes.json.result.block}`,
      );
    });

    await t.test("F6b: multi-line raw backtick string in Go const must not emit broken unterminated backtick", async () => {
      const rawRes = await runC80(["shape", "RawEnum", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(rawRes.status, 0);
      const backticks = (rawRes.json.result.block.match(/`/g) || []).length;
      assert.strictEqual(
        backticks % 2,
        0,
        `F6b: multi-line raw string emitted odd/unterminated backticks:\n${rawRes.json.result.block}`,
      );
    });

    await t.test("F6c: closing ')' on same line as last Go const spec must not drop variant", async () => {
      const inlRes = await runC80(["shape", "InlineEnum", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(inlRes.status, 0);
      assert.ok(
        inlRes.json.result.block.includes("InlB"),
        `F6c: closing ')' on same line dropped InlB:\n${inlRes.json.result.block}`,
      );
    });

    await t.test("F6d: leading /* doc */ block comment before Go const (...) must not hide variants", async () => {
      const tagRes = await runC80(["shape", "Tagged", "--lang", "go", "--json"], {
        cwd: sb.ws,
        runtimeDir: sb.runtimeDir,
        envExtra: goEnv,
        timeoutMs: 30000,
      });
      assert.strictEqual(tagRes.status, 0);
      assert.ok(
        tagRes.json.result.block.includes("TaggedOne") && tagRes.json.result.block.includes("TaggedTwo"),
        `F6d: leading /* doc */ before const ( dropped TaggedOne/TaggedTwo:\n${tagRes.json.result.block}`,
      );
    });
  });
});

// ===========================================================================
// F2: TypeScript solution-style tsconfig .d.ts vs .ts false ambiguity
// ===========================================================================

test("Phase 1 ADV [TypeScript]: F2 solution-style tsconfig must prefer .ts source over emitted .d.ts across references", async () => {
  await withIsolatedWorkspace("tssol", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./pkg-a" }, { path: "./pkg-b" }] }, null, 2),
      "pkg-b/tsconfig.json": JSON.stringify(
        {
          compilerOptions: { composite: true, declaration: true, outDir: "dist", rootDir: "src", target: "ES2022", module: "CommonJS", strict: true },
          include: ["src"],
        },
        null,
        2,
      ),
      "pkg-b/src/model.ts": "export interface UniqueType {\n  id: string;\n  score: number;\n}\n",
      "pkg-b/dist/model.d.ts": "export interface UniqueType {\n  id: string;\n  score: number;\n}\n",
      "pkg-a/tsconfig.json": JSON.stringify(
        { compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true }, include: ["src"] },
        null,
        2,
      ),
      "pkg-a/src/use.ts":
        'import type { UniqueType } from "../../pkg-b/dist/model";\nexport function read(u: UniqueType): string { return u.id; }\n',
    });

    const res = await runC80(
      ["shape", "UniqueType", "--lang", "typescript", "--wait-ready", "30000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 },
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(
      res.status,
      0,
      `F2: unique type in solution tsconfig must resolve to pkg-b/src/model.ts, not false ambiguous-symbol with dist/model.d.ts: ${res.stdout}`,
    );
    assert.strictEqual(res.json?.ok, true);
    assert.ok(
      String(res.json.result.definedIn).endsWith(path.join("pkg-b", "src", "model.ts")),
      `expected pkg-b/src/model.ts, got ${res.json.result.definedIn}`,
    );
  });
});

// ===========================================================================
// F4 & F7: TypeScript primitive prototype leaks & batch empty-arg validation
// ===========================================================================

test("Phase 1 ADV [TypeScript]: F4 conditional/generic/branded primitive alias prototype leak & F7 batch empty positional args", async (t) => {
  await withIsolatedWorkspace("ts", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        { compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true }, include: ["src"] },
        null,
        2,
      ),
      "src/aliases.ts": [
        'export type GenericPrim<T extends string = "a"> = T | "b";',
        'export type GenericUnion<T> = T extends string ? "s" : "n";',
        'export type BrandedStr = string & { readonly __brand: "id" };',
        'export type ValidAlias = "ok" | "err";',
        "",
      ].join("\n"),
    });

    for (const [id, name] of [
      ["F4a", "GenericPrim"],
      ["F4b", "GenericUnion"],
      ["F4c", "BrandedStr"],
    ]) {
      await t.test(`${id}: ${name} must NOT leak String.prototype methods`, async () => {
        const res = await runC80(
          ["shape", name, "--lang", "typescript", "--wait-ready", "30000", "--json"],
          { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 },
        );
        recordDaemonPidSync(sb.ws, sb.runtimeDir);
        assert.strictEqual(res.status, 0, `${name}: expected exit 0, got ${res.status}: ${res.stdout}`);
        const block = res.json?.result?.block ?? "";
        for (const banned of ["charAt", "toString", "fontcolor", "blink"]) {
          assert.ok(
            !block.includes(banned),
            `${id}: ${name} leaked String.prototype method "${banned}":\n${block.slice(0, 400)}`,
          );
        }
      });
    }

    await t.test("F7a: batch mode with empty positional arg must refuse with usage (never silently drop to results.length=1)", async () => {
      const mixed = await runC80(
        ["shape", "ValidAlias", "", "--lang", "typescript", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 },
      );
      assert.strictEqual(
        mixed.status,
        2,
        `F7a: empty positional arg in batch must refuse with exit 2 usage, not silently drop to results.length=1: ${mixed.stdout}`,
      );
      assert.strictEqual(
        mixed.json?.error?.code,
        "usage",
        `F7a: expected error.code="usage", got ${JSON.stringify(mixed.json?.error)}`,
      );
    });

    await t.test("F7b: batch mode with all-empty positional args must refuse with usage (never daemon-error)", async () => {
      const allEmpty = await runC80(
        ["shape", "", "", "--lang", "typescript", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 },
      );
      assert.strictEqual(allEmpty.status, 2);
      assert.strictEqual(
        allEmpty.json?.error?.code,
        "usage",
        `F7b: all-empty batch must return error.code="usage" (not daemon-error), got ${JSON.stringify(allEmpty.json?.error)}`,
      );
    });
  });
});

// ===========================================================================
// F8: Go prioritizeGoMethods Unicode exported rune parity
// ===========================================================================

test("Phase 1 ADV [Go unit]: F8 prioritizeGoMethods must treat Unicode uppercase-rune Go methods as exported", () => {
  const unexported = Array.from({ length: 25 }, (_, i) => `helper${String(i + 1).padStart(2, "0")}() int`);
  const prioritized = coreMod.prioritizeGoMethods([...unexported, "Übersicht() error"], 24);
  assert.strictEqual(
    prioritized[0],
    "Übersicht() error",
    `F8: Unicode exported method Übersicht() error was demoted behind unexported helpers: ${JSON.stringify(prioritized.slice(0, 5))}`,
  );
});
