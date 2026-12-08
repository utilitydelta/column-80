// Blind oracle: Phase 2 disk-sync staleness through the daemon's resolver
// (docs/c80-cli/01-daemon-verify-shape/goal.md, Phase 2; frozen contract in
// docs/c80-cli/01-daemon-verify-shape/.oracle-p2.md).
//
// Black-box only. Nothing here reads src/**. The tests start the built
// `dist/c80.cjs warm --lang typescript` daemon against a throwaway TypeScript
// project, then speak raw NDJSON to the Unix socket:
//
//   resolveType "NewSym"  -> null before the file defines it
//   write NewSym           -> a single query sees it (pending disk drained)
//   revert                 -> a single query sees it disappear
//   delete                 -> one symbols call returns null, trackedUris drops
//   edit tsconfig.json     -> invalidations increases after one query
//
// Expected RED today: `warm`/`status`/`stop` are refused with exit 2 and
// dist/c80d.cjs does not exist. One loud surface failure; the rest skip.
//
// Run: SKIP_LIVE=1 node --test test/c80p2-disksync.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { spawnSync } = require("child_process");
const { pathToFileURL } = require("url");

const REPO = path.resolve(__dirname, "..");
const BIN = path.join(REPO, "dist", "c80.cjs");
const DAEMON = path.join(REPO, "dist", "c80d.cjs");
const NODE = process.execPath;
const TYPESCRIPT = path.join(REPO, "node_modules", "typescript");

const LANGUAGE_ID = "typescript";

const scratch = [];
const livePids = new Set();

const mkTmp = (tag) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2-${tag}-`)));
  scratch.push(root);
  return root;
};

// Required isolation rule: real C80_RUNTIME_DIR from mktemp + realpath, 0700.
const mkRuntimeDir = (tag) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `c80p2-${tag}-`)));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort; isolation is still by unique path */
  }
  scratch.push(dir);
  return dir;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cliEnv = (runtimeDir, extra) => {
  const env = { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" };
  if (extra) Object.assign(env, extra);
  return env;
};

const runCli = (args, opts = {}) =>
  spawnSync(NODE, [BIN, ...args], {
    cwd: opts.cwd || REPO,
    encoding: "utf8",
    timeout: opts.timeout || 60000,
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

const canon = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

// ---------------------------------------------------------------------------
// Small NDJSON client: connect, write one request line, read one response
// line, time out. One connection per request; the contract is stateless per
// line.
// ---------------------------------------------------------------------------

let rpcId = 1;

const rpc = (socketPath, method, params, opts = {}) => {
  const timeout = opts.timeout || 30000;
  return new Promise((resolve, reject) => {
    const id = rpcId;
    rpcId += 1;
    const sock = net.createConnection(socketPath);
    let buffered = "";
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        /* already gone */
      }
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(
      () => finish(new Error(`rpc ${method} timed out after ${timeout}ms on ${socketPath}`)),
      timeout
    );

    sock.setEncoding("utf8");
    sock.on("connect", () => {
      const payload = { id, method };
      if (params !== undefined) payload.params = params;
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on("data", (chunk) => {
      buffered += chunk;
      const nl = buffered.indexOf("\n");
      if (nl === -1) return;
      const line = buffered.slice(0, nl);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        return finish(new Error(`rpc ${method}: response is not JSON (${e.message}): ${JSON.stringify(line)}`));
      }
      if (msg.id !== id) {
        return finish(new Error(`rpc ${method}: response id ${JSON.stringify(msg.id)} does not match request id ${id}`));
      }
      if (msg.ok === true) {
        return finish(null, msg.result === undefined ? null : msg.result);
      }
      const err = msg.error || {};
      return finish(
        new Error(`rpc ${method} refused: ${err.code || "unknown"}: ${err.message || JSON.stringify(msg)}`)
      );
    });
    sock.on("error", (e) => finish(new Error(`rpc ${method} socket error: ${e.message}`)));
    sock.on("close", () => {
      if (!settled) finish(new Error(`rpc ${method}: socket closed before a response`));
    });
  });
};

// ---------------------------------------------------------------------------
// Surface guard (same shape as the daemon lifecycle file): one loud failure,
// remaining tests skip while the daemon surface is missing.
// ---------------------------------------------------------------------------

const probeSurface = () => {
  if (!fs.existsSync(BIN)) return `dist/c80.cjs is missing at ${BIN}`;
  if (!fs.existsSync(DAEMON)) return `dist/c80d.cjs is missing at ${DAEMON}`;
  if (!fs.existsSync(TYPESCRIPT)) return `the fixture needs the repo's installed typescript package at ${TYPESCRIPT}`;

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80p2-disksync-guard-")));
  scratch.push(dir);
  const runtimeDir = path.join(dir, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

  const res = spawnSync(NODE, [BIN, "status", "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, C80_RUNTIME_DIR: runtimeDir, C80_IDLE_MS: "600000" },
  });
  if (res.error) return `status probe could not run: ${res.error.message}`;

  let env;
  try {
    env = JSON.parse((res.stdout || "").trim());
  } catch {
    return `c80 status --json did not print one JSON object (exit ${res.status}); stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`;
  }
  if (res.status !== 0 || !env || env.ok !== true || !env.result || typeof env.result.running !== "boolean") {
    return (
      `daemon surface is not implemented yet: c80 status --json exited ${res.status} with ${JSON.stringify(env)}. ` +
      `Frozen contract: exit 0 and {ok:true,command:"status",result:{running:false,socketPath}} on a fresh C80_RUNTIME_DIR.`
    );
  }
  return null;
};

const surfaceError = probeSurface();

test("surface: c80 warm/status/stop are implemented and dist/c80d.cjs exists", () => {
  if (surfaceError) assert.fail(surfaceError);
  assert.ok(true, "the daemon surface answered status --json as the frozen contract requires");
});

const gtest = (name, fn) =>
  test(name, (ctx) => {
    if (surfaceError) return ctx.skip(surfaceError);
    return fn(ctx);
  });

// ---------------------------------------------------------------------------
// Throwaway TypeScript project. One fixture per file, built at module load;
// the tests are deliberately stateful (edit -> revert -> delete -> manifest
// edit) and run in order.
// ---------------------------------------------------------------------------

const FIXTURE = mkTmp("disksync-fixture");
const SRC = path.join(FIXTURE, "src");
const M_FILE = path.join(SRC, "m.ts");
const TSCONFIG = path.join(FIXTURE, "tsconfig.json");
const M_ORIGINAL = "export const existing: number = 1;\n";
const M_EDITED = `${M_ORIGINAL}export interface NewSym { a: number }\n`;

fs.mkdirSync(SRC, { recursive: true });
fs.writeFileSync(TSCONFIG, JSON.stringify({ include: ["src"] }, null, 2) + "\n");
fs.writeFileSync(M_FILE, M_ORIGINAL);
fs.mkdirSync(path.join(FIXTURE, "node_modules"), { recursive: true });
fs.symlinkSync(TYPESCRIPT, path.join(FIXTURE, "node_modules", "typescript"), process.platform === "win32" ? "junction" : "dir");

const RUNTIME = mkRuntimeDir("disksync-rt");

// The daemon started once for the fixture, shared by tests 9..14.
const state = { pid: null, socketPath: null };

const findTsExtractor = (status) => {
  const list = status && Array.isArray(status.extractors) ? status.extractors : [];
  return list.find((e) => e && e.languageId === LANGUAGE_ID && canon(e.projectRoot) === FIXTURE) || null;
};

const ensureDaemon = async () => {
  if (state.socketPath) return state;

  const res = runCli(["warm", "--lang", LANGUAGE_ID, "--json"], { cwd: FIXTURE, runtimeDir: RUNTIME, timeout: 60000 });
  assert.strictEqual(
    res.status,
    0,
    `warm --lang typescript exits 0; stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`
  );
  const env = parseEnvelope(res, "warm typescript");
  assert.strictEqual(env.ok, true, "warm reports ok");
  assert.strictEqual(env.command, "warm", "the envelope names the warm command");
  assert.ok(env.result && typeof env.result === "object", "warm result is present");
  assert.ok(Number.isInteger(env.result.pid), `warm result.pid is an integer, got ${JSON.stringify(env.result.pid)}`);
  assert.strictEqual(typeof env.result.socketPath, "string", "warm result.socketPath is a string");

  state.pid = env.result.pid;
  state.socketPath = env.result.socketPath;
  livePids.add(state.pid);

  // warm returns without waiting for LSP readiness; wait for the extractor's
  // ready state before asserting resolver behaviour. A perpetual "warming"
  // state is a real failure, not something to paper over.
  const deadline = Date.now() + 90000;
  let lastStatus = null;
  while (Date.now() < deadline) {
    lastStatus = await rpc(state.socketPath, "status", undefined, { timeout: 15000 });
    const ex = findTsExtractor(lastStatus);
    if (ex && ex.state === "ready") return state;
    if (ex && ex.state === "error") {
      assert.fail(`the typescript extractor entered state "error": ${JSON.stringify(ex)}`);
    }
    await sleep(300);
  }
  assert.fail(`the typescript extractor never became ready within 90s; last status=${JSON.stringify(lastStatus)}`);
};

// ===========================================================================
// 9. Start the daemon and connect to the socket.
// ===========================================================================

gtest("daemon: warm --lang typescript starts c80d and the NDJSON status method answers [surface: Phase 2 daemon wire]", async () => {
  const daemon = await ensureDaemon();
  assert.ok(path.isAbsolute(daemon.socketPath), `socketPath is absolute, got ${JSON.stringify(daemon.socketPath)}`);

  const status = await rpc(daemon.socketPath, "status");
  assert.strictEqual(status.running, true, "the daemon reports running over the wire");
  assert.strictEqual(status.pid, daemon.pid, "the wire pid matches the warm result pid");
  assert.ok(Array.isArray(status.extractors), "status carries the extractor array");
  assert.ok(findTsExtractor(status), "the typescript extractor is present for the fixture root");
});

// ===========================================================================
// 10. Unknown symbol.
// ===========================================================================

gtest("resolveType: a symbol that does not exist yet resolves to null [surface: Phase 2 'resolveType params {projectRoot,languageId,name}']", async () => {
  const daemon = await ensureDaemon();
  const result = await rpc(daemon.socketPath, "resolveType", {
    projectRoot: FIXTURE,
    languageId: LANGUAGE_ID,
    name: "NewSym",
  });
  assert.strictEqual(result, null, `NewSym must not resolve before the edit, got ${JSON.stringify(result)}`);
});

// ===========================================================================
// 11. A disk edit is visible within one query (staleness drains).
// ===========================================================================

gtest("disk sync: writing a new interface is visible in a single resolveType call [surface: Phase 2 'Before answering symbols or resolveType, the daemon must drain pending disk changes']", async () => {
  const daemon = await ensureDaemon();

  fs.writeFileSync(M_FILE, M_EDITED);

  // Deliberately ONE call: no polling, no second query. The daemon must drain
  // the pending disk change before answering.
  const result = await rpc(daemon.socketPath, "resolveType", {
    projectRoot: FIXTURE,
    languageId: LANGUAGE_ID,
    name: "NewSym",
  });

  assert.ok(result && typeof result === "object", `NewSym must resolve after the edit in one query, got ${JSON.stringify(result)}`);
  assert.strictEqual(typeof result.uri, "string", "the location carries a uri");
  const decoded = decodeURIComponent(result.uri);
  assert.ok(decoded.includes("/src/m.ts"), `the location points at src/m.ts, got ${JSON.stringify(result.uri)}`);
  assert.ok(Number.isInteger(result.line) && result.line >= 1, `line is a 1-based integer, got ${JSON.stringify(result.line)}`);
  assert.ok(
    Number.isInteger(result.character) && result.character >= 0,
    `character is a 0-based integer, got ${JSON.stringify(result.character)}`
  );
});

// ===========================================================================
// 12. Revert (simulating `git checkout`) is visible within one query.
// ===========================================================================

gtest("disk sync: reverting the file clears the symbol in a single resolveType call [surface: Phase 2 staleness clears after a disk revert]", async () => {
  const daemon = await ensureDaemon();

  fs.writeFileSync(M_FILE, M_ORIGINAL);

  const result = await rpc(daemon.socketPath, "resolveType", {
    projectRoot: FIXTURE,
    languageId: LANGUAGE_ID,
    name: "NewSym",
  });

  assert.strictEqual(result, null, `NewSym must be gone after the revert in one query, got ${JSON.stringify(result)}`);
});

// ===========================================================================
// 13. trackedUris and delete -> symbols null.
// ===========================================================================

gtest("symbols: deleting a tracked file makes one symbols call return null and drops status.trackedUris [surface: Phase 2 'delete a file and verify closeDocument drops it']", async () => {
  const daemon = await ensureDaemon();

  const before = await rpc(daemon.socketPath, "status");
  const exBefore = findTsExtractor(before);
  assert.ok(exBefore, "a typescript extractor is reported for the fixture");
  assert.ok(
    Number.isInteger(exBefore.trackedUris) && exBefore.trackedUris >= 1,
    `trackedUris is at least 1 after the resolver queries, got ${JSON.stringify(exBefore.trackedUris)}`
  );

  const uri = pathToFileURL(M_FILE).href;
  fs.rmSync(M_FILE, { force: true });

  // One call after the delete; pending disk changes must be drained.
  const symbols = await rpc(daemon.socketPath, "symbols", {
    projectRoot: FIXTURE,
    languageId: LANGUAGE_ID,
    uri,
  });
  assert.strictEqual(symbols, null, `symbols for a deleted file must be null, got ${JSON.stringify(symbols)}`);

  const after = await rpc(daemon.socketPath, "status");
  const exAfter = findTsExtractor(after);
  assert.ok(exAfter, "the typescript extractor is still reported after the delete");
  assert.ok(Number.isInteger(exAfter.trackedUris), `trackedUris is an integer, got ${JSON.stringify(exAfter.trackedUris)}`);
  assert.ok(
    exAfter.trackedUris < exBefore.trackedUris,
    `trackedUris drops after the file is deleted (${exBefore.trackedUris} -> ${exAfter.trackedUris})`
  );
});

// ===========================================================================
// 14. Manifest edit invalidates after one query.
// ===========================================================================

gtest("manifest sync: editing tsconfig.json increases status.invalidations after one query [surface: Phase 2 'on manifest edits call invalidateCoverageCache and refresh/restart the affected extractor']", async () => {
  const daemon = await ensureDaemon();

  const before = await rpc(daemon.socketPath, "status");
  const exBefore = findTsExtractor(before);
  assert.ok(exBefore, "a typescript extractor is reported before the manifest edit");
  assert.ok(
    Number.isInteger(exBefore.invalidations),
    `status.invalidations is an integer, got ${JSON.stringify(exBefore.invalidations)}`
  );
  const invalidationsBefore = exBefore.invalidations;

  fs.writeFileSync(TSCONFIG, JSON.stringify({ include: ["src"], exclude: [] }, null, 2) + "\n");

  // One query to drain the pending manifest change (m.ts is gone from test 13,
  // so this resolves null; that is still a query that must drain the disk).
  await rpc(daemon.socketPath, "resolveType", {
    projectRoot: FIXTURE,
    languageId: LANGUAGE_ID,
    name: "NewSym",
  });

  const after = await rpc(daemon.socketPath, "status");
  const exAfter = findTsExtractor(after);
  assert.ok(exAfter, "a typescript extractor is reported after the manifest edit");
  assert.ok(
    Number.isInteger(exAfter.invalidations),
    `status.invalidations is an integer after the edit, got ${JSON.stringify(exAfter.invalidations)}`
  );
  assert.ok(
    exAfter.invalidations > invalidationsBefore,
    `invalidations increases after a tsconfig.json edit plus one query (${invalidationsBefore} -> ${exAfter.invalidations})`
  );
});

// ===========================================================================
// Cleanup: stop the daemon, kill by pid as a backstop, remove scratch.
// ===========================================================================

test.after(async () => {
  try {
    spawnSync(NODE, [BIN, "stop", "--root", FIXTURE, "--json"], {
      cwd: FIXTURE,
      encoding: "utf8",
      timeout: 20000,
      env: cliEnv(RUNTIME),
    });
  } catch {
    /* fall through to the pid kill */
  }
  for (const pid of livePids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already dead */
    }
  }
  for (const dir of scratch) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});
