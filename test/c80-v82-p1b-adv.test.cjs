"use strict";

// Adversarial Review (Loop 2) reproduction suite for session-v82 Phase 1
// (`c80 shape` Zero-Confirmation-Read Hardening).
//
// Every test below reproduces a concrete, empirically verified defect against
// the built CLI (`dist/c80.cjs`) or pure helpers.
//
// Isolation: every CLI test creates a fresh 0700 C80_RUNTIME_DIR via
// fs.realpathSync(fs.mkdtempSync(...)), stops its daemon via `c80 stop --root`,
// tracks daemon PIDs, and guarantees zero orphan processes on exit.
//
// Run: SKIP_LIVE=1 node --test test/c80-v82-p1b-adv.test.cjs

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
  "c80-v82-p1b-adv",
  [
    'export { preferWorkspaceTsCandidates } from "../src/cli/addressing";',
    'export { isGoScalarTypeDef, extractGoConstSpecsForType } from "../src/cli/shapeCore";',
    "",
  ].join("\n"),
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
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80adv2-${tag}-rt-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80adv2-${tag}-ws-`)));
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

test.after(() => {
  for (const sb of activeSandboxes) {
    stopDaemonSync(sb.ws, sb.runtimeDir);
    fs.rmSync(sb.ws, { recursive: true, force: true });
    fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  }
  activeSandboxes.clear();
  for (const pid of trackedPids) {
    try {
      process.kill(pid, 0);
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    } catch {
      // already gone
    }
  }
  trackedPids.clear();
  cleanupBundle();
});

// ===========================================================================
// L2-F1: preferWorkspaceTsCandidates globally disables .d.ts filtering when
// `--file` is a `.d.ts` consumer that does not declare the queried symbol
// ===========================================================================

test("Phase 1b ADV [TypeScript]: L2-F1 --file on a .d.ts consumer must still prefer .ts source over emitted dist .d.ts", async () => {
  await withIsolatedWorkspace("ts-dts-consumer", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: { target: "ES2022", module: "CommonJS", strict: true, noEmit: true },
          include: ["src/**/*.ts", "dist/**/*.d.ts", "types/**/*.d.ts"],
        },
        null,
        2,
      ),
      "src/model.ts": "export interface UniqueType {\n  id: string;\n}\n",
      "dist/model.d.ts": "export interface UniqueType {\n  id: string;\n}\n",
      "types/consumer.d.ts":
        'import type { UniqueType } from "../src/model";\nexport declare function consume(u: UniqueType): void;\n',
    });

    const res = await runC80(
      ["shape", "UniqueType", "--file", "types/consumer.d.ts", "--wait-ready", "30000", "--json"],
      { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 },
    );
    recordDaemonPidSync(sb.ws, sb.runtimeDir);
    assert.strictEqual(
      res.status,
      0,
      `L2-F1: UniqueType queried with --file types/consumer.d.ts must resolve to src/model.ts, not false ambiguous-symbol with dist/model.d.ts: ${res.stdout}`,
    );
    assert.strictEqual(res.json?.ok, true);
    assert.ok(
      String(res.json.result.definedIn).endsWith(path.join("src", "model.ts")),
      `expected src/model.ts, got ${res.json.result.definedIn}`,
    );
  });
});

// ===========================================================================
// L2-F2: projectRootsFor drops composite TS projects with `include` + `references`
// ===========================================================================

test("Phase 1b ADV [TypeScript]: L2-F2 composite project with include + references must not be dropped from solution tsconfig", async (t) => {
  await withIsolatedWorkspace("ts-composite", async (sb) => {
    linkTypeScript(sb.ws);
    writeFiles(sb.ws, {
      "tsconfig.json": JSON.stringify(
        { files: [], references: [{ path: "./pkg-a" }, { path: "./pkg-b" }] },
        null,
        2,
      ),
      "pkg-a/tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            composite: true,
            declaration: true,
            outDir: "dist",
            rootDir: "src",
            target: "ES2022",
            module: "CommonJS",
            strict: true,
          },
          include: ["src/**/*.ts"],
          references: [{ path: "../pkg-b" }],
        },
        null,
        2,
      ),
      "pkg-a/src/index.ts":
        "export interface OnlyInPkgA {\n  alpha: string;\n}\nexport interface DupType {\n  fromA: string;\n}\n",
      "pkg-b/tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            composite: true,
            declaration: true,
            outDir: "dist",
            rootDir: "src",
            target: "ES2022",
            module: "CommonJS",
            strict: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "pkg-b/src/index.ts": "export interface DupType {\n  fromB: number;\n}\n",
    });

    await t.test("L2-F2a: type declared only in referencing composite pkg-a must resolve (not not-found)", async () => {
      const res = await runC80(
        ["shape", "OnlyInPkgA", "--lang", "typescript", "--wait-ready", "30000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 60000 },
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assert.strictEqual(
        res.status,
        0,
        `L2-F2a: OnlyInPkgA in composite pkg-a (include + references) must resolve cleanly, got exit ${res.status}: ${res.stdout}`,
      );
      assert.strictEqual(res.json?.ok, true);
      assert.ok(
        String(res.json.result.definedIn).endsWith(path.join("pkg-a", "src", "index.ts")),
        `expected pkg-a/src/index.ts, got ${res.json.result.definedIn}`,
      );
    });

    await t.test("L2-F2b: type declared in both composite pkg-a and pkg-b must report ambiguous-symbol", async () => {
      const res = await runC80(
        ["shape", "DupType", "--lang", "typescript", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, timeoutMs: 30000 },
      );
      assert.strictEqual(
        res.status,
        2,
        `L2-F2b: DupType declared in both pkg-a and pkg-b must return ambiguous-symbol, got exit ${res.status}: ${res.stdout}`,
      );
      assert.strictEqual(res.json?.error?.code, "ambiguous-symbol");
      const files = (res.json?.error?.details?.candidates ?? []).map((c) => path.relative(sb.ws, c.file));
      assert.ok(
        files.includes(path.join("pkg-a", "src", "index.ts")) &&
          files.includes(path.join("pkg-b", "src", "index.ts")),
        `expected both pkg-a and pkg-b in candidates, got ${JSON.stringify(files)}`,
      );
    });
  });
});

// ===========================================================================
// L2-F3, L2-F4, L2-F5: Go live CLI repros
// ===========================================================================

test("Phase 1b ADV [Go]: L2-F3 multi-line const exprs, L2-F4 Unicode Go types, L2-F5 truncated-root enum const budget", async (t) => {
  if (!hasBinary("go") || !hasBinary("gopls")) {
    t.skip("go or gopls not installed");
    return;
  }

  await withIsolatedWorkspace("go", async (sb) => {
    writeFiles(sb.ws, {
      "go.mod": "module example.com/advgo2\n\ngo 1.22\n",
      "app.go": [
        "package advgo2",
        "",
        "type MaskParen uint32",
        "",
        "const (",
        "\tMaskA MaskParen = 1",
        "\tMaskB MaskParen = 2",
        "\tMaskAll MaskParen = (",
        "\t\tMaskA |",
        "\t\t\tMaskB",
        "\t)",
        "\tMaskAfter MaskParen = 8",
        ")",
        "",
        "type FlagBin uint32",
        "",
        "const (",
        "\tFlagA FlagBin = 1 << iota",
        "\tFlagB",
        "\tFlagAll FlagBin = FlagA |",
        "\t\tFlagB",
        "\tFlagAfter FlagBin = 16",
        ")",
        "",
        "type Übersicht int",
        "",
        "const (",
        "\tÖffnen Übersicht = iota",
        "\tSchließen",
        ")",
        "",
        "type ÜberStruct struct {",
        "\tGröße int",
        "\tName  string",
        "}",
        "",
        "type SmallEnum int",
        "",
        "const (",
        "\tSmallAlpha SmallEnum = iota",
        "\tSmallBeta",
        "\tSmallGamma",
        ")",
        "",
        "type WideFieldsRoot struct {",
        "\tMode SmallEnum",
        "\tVeryLongCallbackFieldOne   func(alpha string, beta string, gamma string, delta string, epsilon string) error",
        "\tVeryLongCallbackFieldTwo   func(alpha string, beta string, gamma string, delta string, epsilon string) error",
        "\tVeryLongCallbackFieldThree func(alpha string, beta string, gamma string, delta string, epsilon string) error",
        "\tVeryLongCallbackFieldFour  func(alpha string, beta string, gamma string, delta string, epsilon string) error",
        "\tVeryLongCallbackFieldFive  func(alpha string, beta string, gamma string, delta string, epsilon string) error",
        "}",
        "",
      ].join("\n"),
    });

    const goEnv = { GOPROXY: "off", GOSUMDB: "off" };

    await t.test("L2-F3a: multi-line parenthesized Go const expression must not emit unbalanced '('", async () => {
      const res = await runC80(
        ["shape", "MaskParen", "--lang", "go", "--wait-ready", "30000", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 60000 },
      );
      recordDaemonPidSync(sb.ws, sb.runtimeDir);
      assert.strictEqual(res.status, 0, `unexpected exit ${res.status}: ${res.stdout}`);
      const block = res.json?.result?.block ?? "";
      const opens = (block.match(/\(/g) || []).length;
      const closes = (block.match(/\)/g) || []).length;
      assert.strictEqual(
        opens,
        closes,
        `L2-F3a: MaskParen emitted unbalanced parens (opens=${opens}, closes=${closes}):\n${block}`,
      );
      assert.ok(
        !/MaskAll\s+MaskParen\s*=\s*\(\s*$/m.test(block),
        `L2-F3a: MaskAll truncated after '(':\n${block}`,
      );
    });

    await t.test("L2-F3b: multi-line binary-op Go const expression must not emit trailing '|' or fabricate duplicate variant", async () => {
      const res = await runC80(
        ["shape", "FlagBin", "--lang", "go", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(res.status, 0, `unexpected exit ${res.status}: ${res.stdout}`);
      const block = res.json?.result?.block ?? "";
      assert.ok(
        !/FlagAll\s+FlagBin\s*=\s*FlagA\s*\|\s*$/m.test(block),
        `L2-F3b: FlagAll truncated with dangling '|':\n${block}`,
      );
      const standaloneFlagB = block.split("\n").filter((l) => l.trim() === "FlagB");
      assert.strictEqual(
        standaloneFlagB.length,
        1,
        `L2-F3b: continuation line 'FlagB' fabricated duplicate standalone FlagB variant (count=${standaloneFlagB.length}):\n${block}`,
      );
    });

    await t.test("L2-F4a: Unicode Go scalar enum (Übersicht) must render def + const variants (never exit 0 with empty block)", async () => {
      const res = await runC80(
        ["shape", "Übersicht", "--lang", "go", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(res.status, 0, `unexpected exit ${res.status}: ${res.stdout}`);
      assert.ok(
        (res.json?.result?.defs?.length ?? 0) >= 1 && (res.json?.result?.block ?? "").includes("type Übersicht int"),
        `L2-F4a: Übersicht exited 0 with empty defs/block: ${res.stdout}`,
      );
      assert.ok(
        (res.json?.result?.block ?? "").includes("Öffnen") && (res.json?.result?.block ?? "").includes("Schließen"),
        `L2-F4a: Übersicht missing const variants:\n${res.json?.result?.block}`,
      );
    });

    await t.test("L2-F4b: Unicode Go struct (ÜberStruct) must render its fields (never exit 0 with empty block)", async () => {
      const res = await runC80(
        ["shape", "ÜberStruct", "--lang", "go", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(res.status, 0, `unexpected exit ${res.status}: ${res.stdout}`);
      const block = res.json?.result?.block ?? "";
      assert.ok(
        (res.json?.result?.defs?.length ?? 0) >= 1 && block.includes("Größe") && block.includes("Name"),
        `L2-F4b: ÜberStruct exited 0 with empty defs/block: ${res.stdout}`,
      );
    });

    await t.test("L2-F5: transitive Go const enum must use actual remaining walk budget after truncated root struct", async () => {
      // At --budget 100 (walkTokMax=100, walkCharBudget=400 under root-priority budgeting),
      // WideFieldsRoot truncates to 307 chars, leaving 91 free chars — enough for the entire 79-char SmallEnum + const block.
      const res = await runC80(
        ["shape", "WideFieldsRoot", "--lang", "go", "--budget", "100", "--json"],
        { cwd: sb.ws, runtimeDir: sb.runtimeDir, envExtra: goEnv, timeoutMs: 30000 },
      );
      assert.strictEqual(res.status, 0, `unexpected exit ${res.status}: ${res.stdout}`);
      const smallDef = (res.json?.result?.defs ?? []).find((d) => d.name === "SmallEnum");
      assert.ok(smallDef, `expected SmallEnum in defs: ${res.stdout}`);
      assert.ok(
        smallDef.def.includes("SmallAlpha"),
        `L2-F5: SmallEnum lost all const variants despite ~91 free chars remaining in walk budget (blockLen=${res.json.result.block.length}/400):\n${res.json.result.block}`,
      );
    });
  });
});

// ===========================================================================
// Pure unit repros pinning L2-F1 and L2-F4 helper behavior
// ===========================================================================

test("Phase 1b ADV [Unit]: L2-F4 isGoScalarTypeDef must accept Unicode Go scalar type names", () => {
  assert.strictEqual(
    coreMod.isGoScalarTypeDef("type Übersicht int"),
    "Übersicht",
    "L2-F4: isGoScalarTypeDef rejected valid Unicode Go scalar type name",
  );
});
