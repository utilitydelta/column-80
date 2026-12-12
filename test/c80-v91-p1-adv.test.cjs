"use strict";

// Adversarial empirical repro suite for session-v91 Phase 1 Loop 1
// (`c80 find <query...>` & bare-symbol targets on `body`/`callers`/`refs`).
//
// Every test below proves a real defect empirically against the built
// `dist/c80.cjs` CLI and real LSP servers, tracing directly to a contract
// or invariant in `session-v91/goal.md`.
//
// Run: node --test test/c80-v91-p1-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");
const TYPESCRIPT_DIR = path.join(REPO_ROOT, "node_modules", "typescript");
const NODE_BIN = path.join(REPO_ROOT, "node_modules", ".bin");
const PATH_WITH_BIN = process.env.PATH
  ? `${NODE_BIN}${path.delimiter}${process.env.PATH}`
  : NODE_BIN;

const SHELL_SAFE_BYTES = 9500;
const SHELL_CAP_BYTES = 10240;

const trackedSandboxes = new Set();
const trackedPids = new Set();

function hasBinary(name, customPath = PATH_WITH_BIN) {
  for (const dir of String(customPath || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, process.platform === "win32" ? `${name}.exe` : name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // keep scanning
    }
  }
  return false;
}

function probeHostRoslyn() {
  if (process.env.C80_ROSLYN_BIN && fs.existsSync(process.env.C80_ROSLYN_BIN)) {
    return { env: { C80_ROSLYN_BIN: process.env.C80_ROSLYN_BIN } };
  }
  if (process.env.C80_ROSLYN_DLL && fs.existsSync(process.env.C80_ROSLYN_DLL)) {
    return { env: { C80_ROSLYN_DLL: process.env.C80_ROSLYN_DLL } };
  }
  for (const dir of [
    path.join(os.homedir(), ".dotnet", "tools"),
    ...(process.env.PATH || "").split(path.delimiter),
  ]) {
    if (!dir) continue;
    const bin = path.join(dir, "roslyn-language-server");
    if (fs.existsSync(bin)) return { env: { C80_ROSLYN_BIN: bin } };
  }
  const extParents = [
    ...([".vscode", ".vscode-server", ".cursor", ".antigravity"].map((d) =>
      path.join(os.homedir(), d, "extensions"),
    )),
    path.join(REPO_ROOT, ".vscode-test", "extensions"),
  ];
  for (const parent of extParents) {
    let entries;
    try {
      entries = fs.readdirSync(parent);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("ms-dotnettools.csharp-")) continue;
      const roslynDir = path.join(parent, entry, ".roslyn");
      const bin = path.join(roslynDir, "Microsoft.CodeAnalysis.LanguageServer");
      if (fs.existsSync(bin)) return { env: { C80_ROSLYN_BIN: bin } };
      const dll = path.join(roslynDir, "Microsoft.CodeAnalysis.LanguageServer.dll");
      if (fs.existsSync(dll)) return { env: { C80_ROSLYN_DLL: dll } };
    }
  }
  return null;
}

function detectDotnetTfm() {
  const res = spawnSync("dotnet", ["--list-sdks"], { encoding: "utf8", timeout: 15000 });
  if (res.status !== 0 || !res.stdout) return "net8.0";
  const majors = [...res.stdout.matchAll(/^\s*(\d+)\.\d+/gm)].map((m) => Number(m[1]));
  return `net${Math.max(8, ...majors)}.0`;
}

const HAS_RUST = hasBinary("rust-analyzer") && hasBinary("cargo");
const HAS_PYRIGHT = hasBinary("pyright-langserver", PATH_WITH_BIN);
const HOST_ROSLYN = probeHostRoslyn();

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

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 90000 }) {
  const res = spawnSync(process.execPath, [C80_BIN, ...args], {
    cwd,
    env: {
      ...process.env,
      PATH: PATH_WITH_BIN,
      C80_RUNTIME_DIR: runtimeDir,
      C80_IDLE_MS: "600000",
      ...envExtra,
    },
    encoding: "utf8",
    timeout: timeoutMs,
  });
  let json = null;
  if (args.includes("--json")) {
    try {
      json = JSON.parse((res.stdout || "").trim());
    } catch {
      json = null;
    }
  }
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    bytes: Buffer.byteLength(res.stdout || "", "utf8"),
    json,
  };
}

function linkTypeScript(ws) {
  const nm = path.join(ws, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(
    TYPESCRIPT_DIR,
    path.join(nm, "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function initGitDir(ws) {
  const gitDir = path.join(ws, ".git");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
}

function createSandbox(tag) {
  const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c91adv-${tag}-r-`)));
  fs.chmodSync(runtimeDir, 0o700);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c91adv-${tag}-w-`)));
  initGitDir(ws);
  const sb = { ws, runtimeDir, extraRoots: [], extraDirs: [], envExtra: {} };
  trackedSandboxes.add(sb);
  return sb;
}

function cleanupSandbox(sb) {
  if (!trackedSandboxes.has(sb)) return;
  trackedSandboxes.delete(sb);
  for (const r of [sb.ws, ...sb.extraRoots]) {
    if (!fs.existsSync(r) || !fs.existsSync(sb.runtimeDir)) continue;
    const st = runC80(["status", "--root", r, "--json"], {
      cwd: r,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
      timeoutMs: 15000,
    });
    if (st.status === 0 && Number.isInteger(st.json?.result?.pid)) {
      trackedPids.add(st.json.result.pid);
    }
    runC80(["stop", "--root", r, "--json"], {
      cwd: r,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
      timeoutMs: 15000,
    });
  }
  fs.rmSync(sb.ws, { recursive: true, force: true });
  fs.rmSync(sb.runtimeDir, { recursive: true, force: true });
  for (const d of sb.extraDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

async function withSandbox(tag, fn) {
  const sb = createSandbox(tag);
  try {
    return await fn(sb);
  } finally {
    cleanupSandbox(sb);
  }
}

test.after(() => {
  for (const sb of [...trackedSandboxes]) {
    cleanupSandbox(sb);
  }
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
});

// ===========================================================================
// F1 [CRITICAL]: Bare-symbol resolution silently guesses on same-line collisions
// ===========================================================================

test("F1 [CRITICAL]: bare-symbol body/callers/refs must refuse ambiguous-symbol when >=2 distinct symbols share a line", async () => {
  await withSandbox("f1", async (sb) => {
    linkTypeScript(sb.ws);
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS" }, include: ["src/**/*"] }),
    );
    fs.writeFileSync(
      path.join(sb.ws, "src/coll.ts"),
      [
        "export class Alpha { sameLineRun() { return 1; } } export class Beta { sameLineRun() { return 2; } }",
        "export function driver() { return new Alpha().sameLineRun() + new Beta().sameLineRun(); }",
        "",
      ].join("\n"),
    );

    const found = runC80(["find", "sameLineRun", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(found.status, 0);
    assert.strictEqual(found.json.result.matches.length, 2, "c80 find must report both Alpha.sameLineRun and Beta.sameLineRun");

    for (const verb of ["body", "callers", "refs"]) {
      const res = runC80([verb, "sameLineRun", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assert.strictEqual(
        res.status,
        2,
        `F1 (${verb}): bare-symbol resolution must refuse exit 2 ambiguous-symbol when >=2 distinct symbols share a line, got status=${res.status} stdout=${res.stdout}`,
      );
      assert.strictEqual(res.json?.error?.code, "ambiguous-symbol");
    }
  });
});

// ===========================================================================
// F2 [HIGH]: Batched `c80 find` overflows 9,500 B / 10,240 B shell cap and
//            returns 0 matches with ok=true / exit 0
// ===========================================================================

test("F2 [HIGH]: batched c80 find at default --budget 2000 must stay strictly below 9,500 B and 10,240 B without dropping all matches to 0", async () => {
  await withSandbox("f2", async (sb) => {
    linkTypeScript(sb.ws);
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS" }, include: ["src/**/*"] }),
    );
    const lines = Array.from(
      { length: 65 },
      (_, i) =>
        `export function batchTargetSymbolNumber_${String(i).padStart(2, "0")}_withLongDescriptiveIdentifierName(a: string, b: number): string { return a + b; }`,
    );
    fs.writeFileSync(path.join(sb.ws, "src/batch.ts"), lines.join("\n") + "\n");

    const queries = Array.from(
      { length: 60 },
      (_, i) => `batchTargetSymbolNumber_${String(i).padStart(2, "0")}_withLongDescriptiveIdentifierName`,
    );
    const resText = runC80(["find", ...queries], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.ok(
      resText.bytes < SHELL_SAFE_BYTES && resText.bytes < SHELL_CAP_BYTES,
      `F2: default-budget 60-query batch find emitted ${resText.bytes} B (must be < ${SHELL_SAFE_BYTES} B and < ${SHELL_CAP_BYTES} B)`,
    );

    const resJson = runC80(["find", ...queries, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    const totalShown = resJson.json.result.results.reduce((acc, item) => acc + (item.result?.shownMatches ?? 0), 0);
    assert.ok(
      totalShown >= 1,
      `F2: default-budget batch find returned ok=true with totalShown=${totalShown} matches across all 60 queries`,
    );

    const tightText = runC80(["find", ...queries.slice(0, 5), "--budget", "50"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.ok(
      tightText.bytes <= 400,
      `F2: --budget 50 (200 B) 5-query batch emitted ${tightText.bytes} B (far over budget)`,
    );
  });
});

// ===========================================================================
// F3 [HIGH]: Rust `findEnclosingRustContainer` corrupts brace balance on URL
//            string literals & drops `impl` headers with >=3-line `where` clauses
// ===========================================================================

test("F3 [HIGH]: Rust findEnclosingRustContainer must ignore '//' in string literals and handle multi-line where clauses", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo not available");
    return;
  }
  await withSandbox("f3", async (sb) => {
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "Cargo.toml"),
      `[package]\nname = "adv_f3"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    fs.writeFileSync(
      path.join(sb.ws, "src/lib.rs"),
      [
        "pub struct Server { pub port: u16 }",
        "impl Server {",
        '    pub fn endpoint(&self) -> &\'static str { "https://example.com" }',
        "}",
        "pub struct TopLevelAfterUrl { pub value: i32 }",
        "pub fn top_fn_after_url() -> i32 { 42 }",
        "pub fn caller_of_top() -> i32 { top_fn_after_url() }",
        "",
        "pub struct MyStore<T, U>(pub T, pub U);",
        "impl<T, U> MyStore<T, U>",
        "where",
        "    T: Clone + Send,",
        "    U: Sync + 'static,",
        "    T: Default,",
        "{",
        "    pub fn store_item(&self) -> usize { 1 }",
        "}",
        "",
      ].join("\n"),
    );

    // 3a: URL string literal `"https://example.com"` inside single-line impl method
    // must NOT poison brace balance for top-level symbols below it.
    const fTop = runC80(["find", "top_fn_after_url", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(fTop.status, 0);
    assert.strictEqual(
      fTop.json.result.matches[0].qualifiedName,
      "top_fn_after_url",
      `F3a: top-level fn after URL literal got bogus qualifiedName '${fTop.json.result.matches[0].qualifiedName}'`,
    );
    const bTop = runC80(["body", "top_fn_after_url", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(
      bTop.status,
      0,
      `F3a: bare body top_fn_after_url failed: ${bTop.stdout}`,
    );

    // 3b: Multi-line `where` clause on `impl` (> 4 lines) must preserve `MyStore::store_item`
    const fWhere = runC80(["find", "MyStore::store_item", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(
      fWhere.status,
      0,
      `F3b: c80 find MyStore::store_item failed on multi-line where-clause impl: ${fWhere.stdout}`,
    );
    assert.strictEqual(fWhere.json.result.matches[0].qualifiedName, "MyStore::store_item");
  });
});

// ===========================================================================
// F4 [HIGH]: `c80 find` short-circuits before querying warm extractors in c80d
// ===========================================================================

test("F4 [HIGH]: c80 find must auto-detect warm extractors already running in c80d (goal.md:87)", async (t) => {
  if (!HAS_PYRIGHT) {
    t.skip("pyright-langserver not available");
    return;
  }
  await withSandbox("f4", async (sb) => {
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    // Intentionally no pyproject.toml / requirements.txt / setup.py / pyrightconfig.json.
    fs.writeFileSync(
      path.join(sb.ws, "src/solo.py"),
      "def warm_only_python_fn(x: int) -> int:\n    return x * 2\n",
    );

    // Warm the Python extractor in c80d via `c80 outline`.
    const out = runC80(["outline", "src/solo.py", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(out.status, 0, `outline failed: ${out.stdout}`);

    const st = runC80(["status", "--root", sb.ws, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(st.status, 0);
    assert.ok(
      st.json.result.extractors.some((e) => e.languageId === "python" && e.state === "ready"),
      "python extractor must be warm/ready in c80d",
    );

    // Bare `c80 body` already succeeds via c80d's warmLanguageEntries().
    const bareBody = runC80(["body", "warm_only_python_fn", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(bareBody.status, 0, `bare body should succeed with warm extractor: ${bareBody.stdout}`);

    // `c80 find` MUST also auto-detect the warm Python extractor instead of short-circuiting.
    const found = runC80(["find", "warm_only_python_fn", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(
      found.status,
      0,
      `F4: c80 find rejected warm-extractor workspace with status=${found.status} stdout=${found.stdout}`,
    );
    assert.strictEqual(found.json.result.matches[0].symbol, "warm_only_python_fn");
  });
});

// ===========================================================================
// F5 [HIGH]: Python `findEnclosingPythonClass` misattributes nested local
//            functions to enclosing class and drops outer nested class names
// ===========================================================================

test("F5 [HIGH]: Python find must not attach enclosing class to nested local def and must preserve Outer.Inner chain", async (t) => {
  if (!HAS_PYRIGHT) {
    t.skip("pyright-langserver not available");
    return;
  }
  await withSandbox("f5", async (sb) => {
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(sb.ws, "pyproject.toml"), `[project]\nname = "adv_f5"\nversion = "0.1.0"\n`);
    fs.writeFileSync(
      path.join(sb.ws, "src/app.py"),
      [
        "class Calculator:",
        "    def compute(self, x: int) -> int:",
        "        def local_nested_step(v: int) -> int:",
        "            return v + 1",
        "        return local_nested_step(x)",
        "",
        "class OuterClass:",
        "    class InnerClass:",
        "        def nested_action(self) -> int:",
        "            return 99",
        "",
      ].join("\n"),
    );

    // 5a: Nested local function inside a method must not be fabricated as `Calculator.local_nested_step`
    // which breaks both `entry.target` and bare `c80 body local_nested_step`!
    const bLocal = runC80(["body", "local_nested_step", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(
      bLocal.status,
      0,
      `F5a: bare body local_nested_step failed because find fabricated bogus Calculator.local_nested_step: ${bLocal.stdout}`,
    );

    // 5b: Nested class method must be discoverable via full `OuterClass.InnerClass.nested_action`
    const fNested = runC80(["find", "OuterClass.InnerClass.nested_action", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(
      fNested.status,
      0,
      `F5b: c80 find OuterClass.InnerClass.nested_action failed: ${fNested.stdout}`,
    );
    assert.strictEqual(fNested.json.result.matches[0].qualifiedName, "OuterClass.InnerClass.nested_action");
  });
});

// ===========================================================================
// F6 [MEDIUM-HIGH]: Dotted bare-symbol targets whose member name matches a
//                   file extension (`Rect.h`, `Color.c`, `App.fs`) fail usage
// ===========================================================================

test("F6 [MEDIUM-HIGH]: bare-symbol targets without ::/: like Rect.h / EventRec.ts / Runner.go must not be rejected as invalid file syntax", async () => {
  await withSandbox("f6", async (sb) => {
    linkTypeScript(sb.ws);
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS" }, include: ["src/**/*"] }),
    );
    fs.writeFileSync(
      path.join(sb.ws, "src/geo.ts"),
      [
        "export class Rect { h(): number { return 10; } }",
        "export interface EventRec { ts: number; }",
        "export class Runner { go(): string { return 'ok'; } }",
        "export function useAll() { const r = new Rect(); const e: EventRec = { ts: 1 }; return r.h() + e.ts + new Runner().go().length; }",
        "",
      ].join("\n"),
    );

    for (const [verb, sym] of [
      ["body", "Rect.h"],
      ["refs", "EventRec.ts"],
      ["body", "Runner.go"],
    ]) {
      const f = runC80(["find", sym, "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assert.strictEqual(f.status, 0, `c80 find ${sym} succeeded`);
      const res = runC80([verb, sym, "--lang", "ts", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
      assert.strictEqual(
        res.status,
        0,
        `F6: c80 ${verb} ${sym} --lang ts rejected valid bare symbol: status=${res.status} stdout=${res.stdout}`,
      );
    }
  });
});

// ===========================================================================
// F7 [MEDIUM-HIGH]: C# overload-disambiguated bare target `Codec.Decode(int)`
//                   refuses ambiguous-symbol despite explicit `(int)` signature
// ===========================================================================

test("F7 [MEDIUM-HIGH]: C# bare target Codec.Decode(int) must resolve the unique matching overload instead of refusing ambiguous-symbol", async (t) => {
  if (!HOST_ROSLYN) {
    t.skip("Roslyn language server not installed on host");
    return;
  }
  await withSandbox("f7", async (sb) => {
    sb.envExtra = HOST_ROSLYN.env;
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "AdvF7.csproj"),
      `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>${detectDotnetTfm()}</TargetFramework>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n`,
    );
    fs.writeFileSync(
      path.join(sb.ws, "src/Codec.cs"),
      [
        "namespace AdvF7;",
        "public class Codec",
        "{",
        "    public int Decode(int x) => x + 1;",
        "    public string Decode(string s) => s.Trim();",
        "}",
        "",
      ].join("\n"),
    );

    // Explicit file target resolves the `(int)` overload cleanly.
    const explicit = runC80(["body", "src/Codec.cs::Codec.Decode(int)", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(explicit.status, 0, `explicit overload body failed: ${explicit.stdout}`);

    // Bare symbol with the same explicit overload signature `(int)` must also resolve uniquely!
    const bare = runC80(["body", "Codec.Decode(int)", "--lang", "cs", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.strictEqual(
      bare.status,
      0,
      `F7: bare body Codec.Decode(int) refused despite unique overload: status=${bare.status} stdout=${bare.stdout}`,
    );
  });
});

// ===========================================================================
// F8 [MEDIUM]: `c80 find Container::common_name` fails when LSP workspace/symbol
//              cap truncates unqualified leaf hits (`ZZZTargetStruct::new`)
// ===========================================================================

test("F8 [MEDIUM]: c80 find ZZZTargetStruct::new must succeed when >128 other structs also define fn new()", async (t) => {
  if (!HAS_RUST) {
    t.skip("rust-analyzer or cargo not available");
    return;
  }
  await withSandbox("f8", async (sb) => {
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "Cargo.toml"),
      `[package]\nname = "adv_f8"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    const dummies = Array.from(
      { length: 140 },
      (_, i) =>
        `pub struct ZDummy${String(i).padStart(3, "0")};\nimpl ZDummy${String(i).padStart(3, "0")} { pub fn new() -> Self { Self } }`,
    ).join("\n");
    fs.writeFileSync(
      path.join(sb.ws, "src/lib.rs"),
      `${dummies}\npub struct ZZZTargetStruct;\nimpl ZZZTargetStruct { pub fn new() -> Self { Self } }\n`,
    );

    const found = runC80(["find", "ZZZTargetStruct::new", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(
      found.status,
      0,
      `F8: c80 find ZZZTargetStruct::new returned not-found due to leaf workspace/symbol cap: ${found.stdout}`,
    );
    assert.strictEqual(found.json.result.matches[0].qualifiedName, "ZZZTargetStruct::new");
  });
});

// ===========================================================================
// F9 [MEDIUM]: Multi-line decorators corrupt `line` and `signature`
// ===========================================================================

test("F9 [MEDIUM]: multi-line TypeScript decorator must not corrupt declaration line or signature", async () => {
  await withSandbox("f9", async (sb) => {
    linkTypeScript(sb.ws);
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "CommonJS", experimentalDecorators: true },
        include: ["src/**/*"],
      }),
    );
    fs.writeFileSync(
      path.join(sb.ws, "src/widget.ts"),
      [
        "function Component(_opts: unknown) { return (t: unknown) => t; }",
        "@Component({",
        '  selector: "my-widget",',
        "  standalone: true,",
        "})",
        "export class DecoratedWidget {",
        "  id = 1;",
        "}",
        "",
      ].join("\n"),
    );

    const found = runC80(["find", "DecoratedWidget", "--json"], { cwd: sb.ws, runtimeDir: sb.runtimeDir });
    assert.strictEqual(found.status, 0);
    const hit = found.json.result.matches[0];
    assert.strictEqual(
      hit.line,
      6,
      `F9: expected declaration line 6 (export class DecoratedWidget), got line ${hit.line} with signature=${JSON.stringify(hit.signature)}`,
    );
    assert.match(hit.signature, /^export class DecoratedWidget\b/);
  });
});

// ===========================================================================
// F10 [MEDIUM]: Polyglot bare-symbol resolution silently drops partial-failure
//               warnings when another language extractor fails
// ===========================================================================

test("F10 [MEDIUM]: polyglot bare-symbol resolution must surface warnings when a workspace language extractor fails", async () => {
  await withSandbox("f10", async (sb) => {
    linkTypeScript(path.join(sb.ws, "ts"));
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.mkdirSync(path.join(sb.ws, "ts", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "Cargo.toml"),
      `[package]\nname = "adv_f10"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    fs.writeFileSync(path.join(sb.ws, "src/lib.rs"), "pub fn shared_poly_sym() -> i32 { 1 }\n");
    fs.writeFileSync(
      path.join(sb.ws, "ts/tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS" }, include: ["src/**/*"] }),
    );
    fs.writeFileSync(path.join(sb.ws, "ts/src/app.ts"), "export function shared_poly_sym(): number { return 2; }\n");

    // Strip cargo/rust-analyzer from PATH so Rust extractor fails while TS succeeds.
    sb.envExtra = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` };
    const bareBody = runC80(["body", "shared_poly_sym", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
      envExtra: sb.envExtra,
    });
    assert.ok(
      bareBody.status !== 0 || (Array.isArray(bareBody.json?.meta?.warnings) && bareBody.json.meta.warnings.length > 0),
      `F10: bare body silently resolved shared_poly_sym to TS with warnings=[] despite Rust failing: ${bareBody.stdout}`,
    );
  });
});

// ===========================================================================
// F11 [LOW-MEDIUM]: `--file` filter trailing slash `src/` leaks sibling matches
//                   and absolute workspace root matches nothing
// ===========================================================================

test("F11 [LOW-MEDIUM]: --file src/ must not match tests/src_helper.ts, and --file <absWorkspaceRoot> must match workspace files", async () => {
  await withSandbox("f11", async (sb) => {
    linkTypeScript(sb.ws);
    fs.mkdirSync(path.join(sb.ws, "src"), { recursive: true });
    fs.mkdirSync(path.join(sb.ws, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(sb.ws, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS" }, include: ["src/**/*", "tests/**/*"] }),
    );
    fs.writeFileSync(path.join(sb.ws, "src/app.ts"), "export function dirFilterTarget(): number { return 1; }\n");
    fs.writeFileSync(path.join(sb.ws, "tests/src_helper.ts"), "export function dirFilterTarget(): number { return 2; }\n");

    const byDir = runC80(["find", "dirFilterTarget", "--file", "src/", "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(byDir.status, 0);
    assert.deepStrictEqual(
      byDir.json.result.matches.map((m) => m.target),
      ["src/app.ts::dirFilterTarget"],
      `F11a: --file src/ leaked tests/src_helper.ts: ${JSON.stringify(byDir.json.result.matches.map((m) => m.target))}`,
    );

    const byRoot = runC80(["find", "dirFilterTarget", "--file", sb.ws, "--json"], {
      cwd: sb.ws,
      runtimeDir: sb.runtimeDir,
    });
    assert.strictEqual(
      byRoot.status,
      0,
      `F11b: --file <absWorkspaceRoot> failed to match workspace files: ${byRoot.stdout}`,
    );
  });
});
