// Blind oracle: the Phase 1 `c80 verify --json` CLI contract and bundle
// hygiene (docs/c80-cli/01-daemon-verify-shape/goal.md, Phase 1).
//
// Black-box only. Nothing here reads src/**. The tests spawn the built
// `dist/c80.cjs` bundle against throwaway projects:
//
//   build     `node esbuild.cli.mjs` emits dist/c80.cjs
//   hygiene   the bundle carries zero vscode references; typecheck:cli passes
//   verify    excluded TS -> inapplicable/0, broken TS -> errors/1,
//             unsupported .md -> unsupported-language/2, stdout stays pure JSON
//
// Expected RED: dist/c80.cjs and esbuild.cli.mjs do not exist yet. The build
// test fails once with the captured build error; every CLI-contract test then
// skips. Once the bundle lands the whole suite runs.
//
// Run: SKIP_LIVE=1 node --test test/c80p1-verify-cli.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const ESBUILD_CLI = path.join(REPO, "esbuild.cli.mjs");

// Build once at module load when the bundle is absent. The build itself is
// part of the contract, so its failure is reported by the build test below,
// not by a crash at require time.
let buildResult = null;
if (!fs.existsSync(BIN)) {
  buildResult = spawnSync(process.execPath, [ESBUILD_CLI], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 60000,
  });
}

let buildError;
if (!fs.existsSync(BIN)) {
  const detail = [];
  if (!fs.existsSync(ESBUILD_CLI)) detail.push(`esbuild.cli.mjs is missing at ${ESBUILD_CLI}`);
  if (buildResult) {
    detail.push(
      `node esbuild.cli.mjs exited ${buildResult.status}` +
        (buildResult.signal ? ` (signal ${buildResult.signal})` : "") +
        (buildResult.error ? `: ${buildResult.error.message || buildResult.error}` : "")
    );
    if (buildResult.stderr && buildResult.stderr.trim()) detail.push(`stderr: ${buildResult.stderr.trim()}`);
  }
  buildError = new Error(`dist/c80.cjs was not produced. ${detail.join("; ")}`);
}

test("build: `node esbuild.cli.mjs` produces dist/c80.cjs", () => {
  if (buildError) {
    assert.fail(`the CLI bundle does not exist yet: ${buildError.message}`);
  }
  assert.ok(fs.existsSync(BIN), `${BIN} exists after the build`);
  assert.ok(fs.statSync(BIN).size > 0, "the bundle is non-empty");
});

// Every CLI-contract test skips while the bundle is missing, so the red run
// stays one loud build failure instead of a wall of spawn/JSON failures.
const gtest = (name, fn) =>
  test(name, (ctx) => {
    if (buildError) return ctx.skip("dist/c80.cjs is not built; see the build test");
    return fn(ctx);
  });

// ---------------------------------------------------------------------------
// Throwaway projects. realpathSync everywhere: macOS mkdtemp lives under
// /var -> /private/var and the CLI canonicalizes every path.
// ---------------------------------------------------------------------------

const scratch = [];
test.after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p1-cli-${tag}-`)));
  scratch.push(root);
  return root;
};

const write = (target, content) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

// The oracle locally resolves its own tsc (version honesty), so give each
// throwaway project the repo's installed typescript package. A symlink is
// enough: node runs the same bin/tsc through it.
const TYPESCRIPT = path.join(REPO, "node_modules", "typescript");
const linkLocalTypeScript = (root) => {
  const nm = path.join(root, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
};

const isolatedRuntimeDir = (root) => {
  const dir = path.join(root, ".c80-runtime");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

const runCli = (args, opts = {}) => {
  const env = { ...process.env };
  if (opts.runtimeDir) env.C80_RUNTIME_DIR = opts.runtimeDir;
  if (opts.env) Object.assign(env, opts.env);
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 60000,
    maxBuffer: 16 * 1024 * 1024,
    env,
  });
};

// `--json` prints exactly one JSON object on stdout. Parsing the WHOLE
// trimmed stdout (not a substring) proves no log line was mixed in.
const parseEnvelope = (res, label) => {
  const stdout = res.stdout || "";
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    assert.fail(
      `${label}: stdout must be exactly one JSON object; status=${res.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    assert.fail(
      `${label}: stdout is not a single JSON value (${e.message}); status=${res.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(res.stderr)}`
    );
  }
};

// ===========================================================================
// Bundle hygiene.
// ===========================================================================

gtest("bundle hygiene: dist/c80.cjs carries zero require(\"vscode\") / from \"vscode\" references [surface: Phase 1 'Zero vscode dependency in CLI/daemon']", () => {
  const text = fs.readFileSync(BIN, "utf8");
  const forbidden = [
    { name: 'require("vscode")', re: /require\s*\(\s*["']vscode["']\s*\)/g },
    { name: 'from "vscode"', re: /from\s*["']vscode["']/g },
    { name: 'import("vscode")', re: /import\s*\(\s*["']vscode["']\s*\)/g },
  ];
  for (const { name, re } of forbidden) {
    const matches = text.match(re);
    assert.strictEqual(matches, null, `the bundle must contain zero ${name} references, found ${JSON.stringify(matches)}`);
  }
});

gtest("bundle hygiene: typecheck:cli (`tsc -p tsconfig.cli.json --noEmit`) succeeds [surface: Phase 1 deliverable tsconfig.cli.json + typecheck:cli script]", () => {
  const tsc = path.join(REPO, "node_modules", ".bin", "tsc");
  assert.ok(fs.existsSync(tsc), `the repo tsc exists at ${tsc}`);
  const res = spawnSync(tsc, ["-p", "tsconfig.cli.json", "--noEmit"], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 120000,
  });
  assert.strictEqual(
    res.status,
    0,
    `typecheck:cli failed (status ${res.status}${res.signal ? `, signal ${res.signal}` : ""})\nstdout:\n${res.stdout || ""}\nstderr:\n${res.stderr || ""}`
  );
});

// ===========================================================================
// `c80 verify --json` contract.
// ===========================================================================

gtest("verify --json: an excluded TS file is inapplicable with a non-empty reason, languageId typescript, exit 0 [surface: Phase 1 'Excluded TS file returns verdict: inapplicable (never unearned green) with exit 0']", () => {
  const root = mkTmp("excluded");
  write(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src/a.ts"] }, null, 2)
  );
  write(path.join(root, "src", "a.ts"), "export const a: number = 1;\n");
  const excluded = path.join(root, "src", "excluded.ts");
  write(excluded, "export const excluded: number = 2;\n");
  linkLocalTypeScript(root);

  const res = runCli(["verify", excluded, "--json"], {
    cwd: root,
    runtimeDir: isolatedRuntimeDir(root),
  });

  assert.strictEqual(res.status, 0, `exit 0 for inapplicable; stderr=${JSON.stringify(res.stderr)} stdout=${JSON.stringify(res.stdout)}`);
  const env = parseEnvelope(res, "excluded TS");
  assert.strictEqual(env.ok, true, "ok is true: an honest inapplicable is not an error");
  assert.strictEqual(env.command, "verify");
  assert.ok(env.result && typeof env.result === "object", "result is present");
  assert.strictEqual(env.result.verdict, "inapplicable", "an excluded file can never be called clean");
  assert.strictEqual(typeof env.result.reason, "string", "inapplicable carries a reason");
  assert.ok(env.result.reason.trim().length > 0, "the reason is non-empty");
  assert.strictEqual(env.result.languageId, "typescript", "the language is still identified");
  assert.ok(env.meta && typeof env.meta.workspaceRoot === "string", "the envelope carries the workspace root");
});

gtest("verify --json: a broken TS file reports located errors, verdict errors, exit 1 [surface: Phase 1 'Broken TS file returns verdict: errors with exit 1 and located diagnostic (inTargetFile: true)']", () => {
  const root = mkTmp("broken");
  write(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src/broken.ts"] }, null, 2)
  );
  const broken = path.join(root, "src", "broken.ts");
  write(broken, 'export const x: number = "s";\n');
  linkLocalTypeScript(root);

  const res = runCli(["verify", broken, "--json"], {
    cwd: root,
    runtimeDir: isolatedRuntimeDir(root),
  });

  assert.strictEqual(res.status, 1, `exit 1 when a valid check reports errors; stderr=${JSON.stringify(res.stderr)} stdout=${JSON.stringify(res.stdout)}`);
  const env = parseEnvelope(res, "broken TS");
  assert.strictEqual(env.ok, true, "ok is true: the check itself succeeded");
  assert.strictEqual(env.command, "verify");
  assert.ok(env.result && typeof env.result === "object", "result is present");
  assert.strictEqual(env.result.verdict, "errors");
  assert.strictEqual(env.result.languageId, "typescript");
  assert.ok(Array.isArray(env.result.diagnostics), "diagnostics is an array");
  assert.ok(env.result.diagnostics.length >= 1, "at least one diagnostic is reported");

  const located = env.result.diagnostics.find(
    (d) => d && d.severity === "error" && d.inTargetFile === true
  );
  assert.ok(located, `at least one located error diagnostic in the target file, got ${JSON.stringify(env.result.diagnostics)}`);
  assert.ok(Number.isInteger(located.line) && located.line >= 1, `line is a 1-based integer, got ${JSON.stringify(located.line)}`);
  assert.ok(Number.isInteger(located.column) && located.column >= 1, `column is a 1-based integer, got ${JSON.stringify(located.column)}`);
  assert.strictEqual(typeof located.message, "string", "the diagnostic carries its message");
});

gtest("verify --json: an unsupported .md file refuses with error.code unsupported-language, exit 2 [surface: Phase 1 'Unsupported file extension (e.g., .md) returns exit 2 with error.code = unsupported-language']", () => {
  const root = mkTmp("unsupported");
  const notes = path.join(root, "notes.md");
  write(notes, "# notes\n");

  const res = runCli(["verify", notes, "--json"], {
    cwd: root,
    runtimeDir: isolatedRuntimeDir(root),
  });

  assert.strictEqual(res.status, 2, `exit 2 for a refusal; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`);
  const env = parseEnvelope(res, "unsupported .md");
  assert.strictEqual(env.ok, false, "a refusal is not ok");
  assert.strictEqual(env.command, "verify");
  assert.ok(env.error && typeof env.error === "object", "the envelope carries the refusal");
  assert.strictEqual(env.error.code, "unsupported-language");
  assert.strictEqual(typeof env.error.message, "string", "the refusal explains itself");
  assert.ok(env.error.message.trim().length > 0, "the refusal message is non-empty");
});

gtest("verify --json: stdout stays exactly one JSON object even when stderr is noisy [surface: '--json prints exactly one JSON object on stdout, no logs mixed in']", () => {
  const root = mkTmp("purity");
  write(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src/broken.ts"] }, null, 2)
  );
  const broken = path.join(root, "src", "broken.ts");
  write(broken, 'export const x: number = "s";\n');
  linkLocalTypeScript(root);

  // NODE_DEBUG writes module-loader lines to stderr for the CLI and its
  // children; the JSON contract says stdout must stay pure regardless.
  const res = runCli(["verify", broken, "--json"], {
    cwd: root,
    runtimeDir: isolatedRuntimeDir(root),
    env: { NODE_DEBUG: "module" },
  });

  assert.strictEqual(res.status, 1, `the same broken run still exits 1; stderr=${JSON.stringify(res.stderr.slice(0, 400))}`);
  const env = parseEnvelope(res, "purity");
  assert.strictEqual(env.command, "verify");
  assert.ok(env.result && Array.isArray(env.result.diagnostics), "the payload survived the noisy stderr");
  assert.ok((res.stderr || "").length > 0, "the fixture actually produced stderr noise; the purity claim is not vacuous");
});
