// Blind oracle: Phase 3 per-file `c80 verify --remediate`
// (docs/c80-cli/01-daemon-verify-shape/goal.md, Phase 3; frozen contract in
// docs/c80-cli/01-daemon-verify-shape/.oracle-p3.md).
//
// Black-box only. Nothing here reads src/**. The tests drive the built
// `node dist/c80.cjs verify <file> --remediate --json` bundle against a
// throwaway TypeScript project where two included files each carry a distinct
// type error.
//
// The point of the contract: diagnostics and remediation are grouped by their
// resolved file URI. A diagnostic whose primary span lives in another file is
// never fed into the target file's cursor. The target file's own diagnostics
// get remediation; another file's diagnostic is at most reported, never
// remediated with the target's coordinates.
//
// Expected RED today: `--remediate` is refused with exit 2 and
// {"ok":false,"error":{"code":"usage","message":"--remediate is not available in
// this build yet"}}. Exactly one loud surface failure is reported; the
// remaining tests skip while the surface is missing.
//
// Isolation: every test builds a fresh C80_RUNTIME_DIR from
// fs.realpathSync(fs.mkdtempSync(...)) at 0700, stops its daemon with
// `c80 stop`, and test.after kills every tracked pid as a backstop.
//
// Run: SKIP_LIVE=1 node --test test/c80p3-remediate.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { fileURLToPath } = require("node:url");
const { spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const NODE = process.execPath;
const TYPESCRIPT = path.join(REPO, "node_modules", "typescript");

// ---------------------------------------------------------------------------
// Scratch + daemon bookkeeping.
// ---------------------------------------------------------------------------

const scratch = [];
const tracked = []; // { root, runtimeDir } to stop in test.after
const livePids = new Set();

const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p3-remediate-${tag}-`)));
  scratch.push(root);
  return root;
};

// Required isolation rule: a real 0700 C80_RUNTIME_DIR from mktemp + realpath.
const mkRuntime = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p3-remediate-${tag}-`)));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* isolation still holds by unique path */
  }
  scratch.push(dir);
  return dir;
};

const track = (root, runtimeDir) => tracked.push({ root, runtimeDir });

// ---------------------------------------------------------------------------
// CLI invocation helpers.
// ---------------------------------------------------------------------------

const cliEnv = (runtimeDir, extra) => {
  const env = { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" };
  if (extra) Object.assign(env, extra);
  return env;
};

const runCli = (args, opts = {}) =>
  spawnSync(NODE, [BIN, ...args], {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 180000,
    maxBuffer: 16 * 1024 * 1024,
    env: cliEnv(opts.runtimeDir, opts.env),
  });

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stopNow = (root, runtimeDir) => {
  try {
    const status = runCli(["status", "--root", root, "--json"], {
      cwd: root,
      runtimeDir,
      timeout: 30000,
    });
    if (status.status === 0) {
      try {
        const env = JSON.parse((status.stdout || "").trim());
        if (env && env.result && Number.isInteger(env.result.pid)) livePids.add(env.result.pid);
      } catch {
        /* status output is not this file's concern */
      }
    }
  } catch {
    /* fall through to stop + the pid backstop */
  }
  try {
    runCli(["stop", "--root", root, "--json"], { cwd: root, runtimeDir, timeout: 30000 });
  } catch {
    /* test.after retries */
  }
};

// ---------------------------------------------------------------------------
// Path canonicalization. The remediation/file fields may be paths or file:
// URIs; both must compare as the same canonical file under macOS /var vs
// /private/var. Relative values resolve against the fixture root.
// ---------------------------------------------------------------------------

const toPath = (value) => {
  if (typeof value !== "string") return "";
  if (value.startsWith("file:")) {
    try {
      return fileURLToPath(value);
    } catch {
      return value;
    }
  }
  return value;
};

const canonPath = (value, base) => {
  const raw = toPath(value);
  if (!raw) return "";
  const abs = path.isAbsolute(raw) ? raw : path.resolve(base || process.cwd(), raw);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
};

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

const write = (target, content) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const linkTypeScript = (root) => {
  const nm = path.join(root, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  fs.symlinkSync(TYPESCRIPT, path.join(nm, "typescript"), process.platform === "win32" ? "junction" : "dir");
};

const writeTsconfig = (root) => {
  write(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }, null, 2) + "\n"
  );
};

// Two included files, two distinct type errors. `verify src/target.ts` runs the
// TypeScript oracle over the project, so the compiler reports both; only the
// target file's own span may be remediated.
const BROKEN = mkTmp("broken");
writeTsconfig(BROKEN);
const TARGET = path.join(BROKEN, "src", "target.ts");
const OTHER = path.join(BROKEN, "src", "other.ts");
write(TARGET, "export const targetCount: number = \"not a number\";\n");
write(OTHER, "export const otherFlag: boolean = 42;\n");
linkTypeScript(BROKEN);

// A project whose only source file is clean, so verdict must be clean (the
// oracle's verdict is project-wide, not target-only).
const CLEAN = mkTmp("clean");
writeTsconfig(CLEAN);
const CLEAN_FILE = path.join(CLEAN, "src", "clean.ts");
write(CLEAN_FILE, "export const cleanValue: number = 1;\n");
linkTypeScript(CLEAN);

// ---------------------------------------------------------------------------
// Surface guard: one loud failure while `--remediate` is missing.
//
// The current build refuses every --remediate invocation with "… is not
// available in this build yet". Detect that specific refusal, so a
// present-but-broken remediate leg still fails each test on its own merits.
// ---------------------------------------------------------------------------

const surfaceRefusal = (res) => {
  const trimmed = (res.stdout || "").trim();
  if (!trimmed.startsWith("{")) return null;
  let env;
  try {
    env = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!env || env.ok !== false || !env.error) return null;
  const message = String(env.error.message || "");
  if (/not available|not implemented|unknown option|unrecognized/i.test(message)) return message;
  return null;
};

const probeRemediateSurface = () => {
  if (!fs.existsSync(BIN)) return `dist/c80.cjs is missing at ${BIN}`;
  if (!fs.existsSync(TYPESCRIPT)) return `the fixture needs the repo's installed typescript at ${TYPESCRIPT}`;

  const runtimeDir = mkRuntime("surface-probe-rt");
  const res = runCli(["verify", "src/clean.ts", "--remediate", "--json"], {
    cwd: CLEAN,
    runtimeDir,
    timeout: 120000,
  });
  if (res.error) return `verify --remediate probe could not run: ${res.error.message}`;

  const refusal = surfaceRefusal(res);
  if (refusal) {
    return (
      `c80 verify --remediate is not implemented yet (exit ${res.status}): ${JSON.stringify(refusal)}. ` +
      `Frozen contract: the same envelope/exit codes as plain verify with result.remediation[] present.`
    );
  }
  return null;
};

const surfaceError = probeRemediateSurface();

test("surface: c80 verify --remediate is implemented", () => {
  if (surfaceError) assert.fail(surfaceError);
  assert.ok(true, "c80 verify --remediate answered without the 'not available' refusal");
});

const gtest = (name, fn) =>
  test(name, (ctx) => {
    if (surfaceError) return ctx.skip(surfaceError);
    return fn(ctx);
  });

// ===========================================================================
// 5. Target-only remediation.
// ===========================================================================

gtest("remediate: only src/target.ts diagnostics are remediated; src/other.ts is reported but never fed the target's coordinates [surface: Phase 3 'other.ts with a type error never queries other.ts coordinates inside <file>']", () => {
  const runtimeDir = mkRuntime("target-rt");
  track(BROKEN, runtimeDir);

  try {
    const res = runCli(["verify", "src/target.ts", "--remediate", "--json"], {
      cwd: BROKEN,
      runtimeDir,
      timeout: 180000,
    });
    assert.strictEqual(
      res.status,
      1,
      `a valid check that reports errors exits 1; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );

    const env = parseEnvelope(res, "verify target --remediate");
    assert.strictEqual(env.ok, true, "ok is true: the check itself succeeded even though it found errors");
    assert.strictEqual(env.command, "verify");
    assert.ok(env.result && typeof env.result === "object", "result is present");

    const r = env.result;
    assert.strictEqual(r.verdict, "errors");

    assert.ok(Array.isArray(r.remediation), "result.remediation is an array");
    assert.ok(
      r.remediation.length >= 1,
      `the target file's own type error must produce remediation, got ${JSON.stringify(r.remediation)}`
    );

    assert.ok(Array.isArray(r.diagnostics), "result.diagnostics is an array");
    assert.ok(
      r.diagnostics.some((d) => d && d.inTargetFile === true),
      `at least one diagnostic is located in the target file, got ${JSON.stringify(r.diagnostics)}`
    );

    const targetCanon = canonPath(TARGET, BROKEN);
    const otherCanon = canonPath(OTHER, BROKEN);

    for (const item of r.remediation) {
      assert.ok(item && typeof item === "object", "every remediation entry is an object");
      const fileCanon = canonPath(item.file, BROKEN);
      assert.strictEqual(
        fileCanon,
        targetCanon,
        `every remediation[].file must canonicalize to src/target.ts; got ${JSON.stringify(item.file)}`
      );
      assert.notStrictEqual(fileCanon, otherCanon, "other.ts must never be a remediation target");

      assert.strictEqual(typeof item.hallucinationClass, "string", "remediation carries hallucinationClass");
      assert.ok(item.hallucinationClass.trim().length > 0, "hallucinationClass is non-empty");
      assert.strictEqual(typeof item.payload, "string", "remediation carries payload");
      assert.ok(item.payload.trim().length > 0, "payload is non-empty");
    }

    const remediationFiles = new Set(r.remediation.map((item) => canonPath(item.file, BROKEN)));
    assert.ok(!remediationFiles.has(otherCanon), "no remediation entry may point at src/other.ts");

    // A diagnostic whose primary span lives in another file is at most
    // reported; it must never receive remediation under the target's cursor.
    for (const diagnostic of r.diagnostics) {
      if (!diagnostic || diagnostic.inTargetFile !== false) continue;
      const diagCanon = canonPath(diagnostic.file, BROKEN);
      assert.ok(
        !remediationFiles.has(diagCanon),
        `diagnostic in ${JSON.stringify(diagnostic.file)} (inTargetFile:false) must not be remediated with the target file's coordinates`
      );
    }
  } finally {
    stopNow(BROKEN, runtimeDir);
  }
});

// ===========================================================================
// 6. Clean file.
// ===========================================================================

gtest("remediate: a clean TS file exits 0 with verdict clean and no remediation [surface: Phase 3 'a clean TS file with --remediate -> exit 0, verdict clean']", () => {
  const runtimeDir = mkRuntime("clean-rt");
  track(CLEAN, runtimeDir);

  try {
    const res = runCli(["verify", "src/clean.ts", "--remediate", "--json"], {
      cwd: CLEAN,
      runtimeDir,
      timeout: 180000,
    });
    assert.strictEqual(
      res.status,
      0,
      `a clean file exits 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
    );

    const env = parseEnvelope(res, "verify clean --remediate");
    assert.strictEqual(env.ok, true);
    assert.strictEqual(env.command, "verify");
    assert.ok(env.result && typeof env.result === "object", "result is present");
    assert.strictEqual(env.result.verdict, "clean");

    const remediation = env.result.remediation;
    assert.ok(
      remediation === undefined || (Array.isArray(remediation) && remediation.length === 0),
      `a clean file must carry no remediation; got ${JSON.stringify(remediation)}`
    );
  } finally {
    stopNow(CLEAN, runtimeDir);
  }
});

// ===========================================================================
// Cleanup.
// ===========================================================================

test.after(async () => {
  for (const { root, runtimeDir } of tracked) stopNow(root, runtimeDir);
  for (const pid of livePids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already dead */
    }
  }
  await sleep(50);
  for (const dir of scratch) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});
