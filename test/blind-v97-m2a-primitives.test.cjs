// Blind oracle, session-v97 milestone M2a: the managed-runtime core primitives.
//
// CONTRACT. session-v97/m2-surface.md "M2a — core primitives" (src/core/store.ts,
// launch.ts, verify.ts, llamaInfill.ts, catalogue additions); intent from
// goal.md M2 and Invariants 3 (pinned, verified effects), 4 (loopback only),
// 5 (honest fit) and 8 (evidence lines). Evidence it cites: spikes/README.md,
// spikes/lifecycle/README.md (the lock's stale rules), live/m2-cpuonly/README.md
// (the floors), research/pins/registry-fim-blob.md (the registry 302s to a
// signed, short-lived CDN URL), research/runtime-distribution.md (archive
// layout: each archive carries one top-level directory; cudart's .so files sit
// inside it). Every row names the clause it pins.
//
// WHAT THIS ORACLE READ. The contract, goal and evidence; the PUBLIC exports and
// types of src/core/catalogue.ts, ollama.ts (FimGenerateFn/Params, FIM_SAMPLER),
// errorBound.ts (HttpStatusError), loopback.ts, recommend.ts
// (MANAGED_INSTALLER_BUILT); test/.blind-util.cjs and test/blind-ollama.test.cjs.
// It never read src/core/store.ts, launch.ts, verify.ts or llamaInfill.ts.
//
// EACH NEW MODULE IS BUNDLED ON ITS OWN, `export *`. A missing module is a red
// row naming the module; a missing export is a red row naming the export. One
// unbuilt module never hides the others' rows.
//
// HERMETIC. In-process 127.0.0.1 HTTP servers only (requests counted
// server-side); non-loopback URLs use `.invalid` hosts and a counting
// globalThis.fetch proves zero requests. Temp dirs under os.tmpdir(). The only
// child process is the system `tar` (building test archives here, and whatever
// the store spawns to list/extract them). No GPU, no llama-server, no network.
//
// AMENDMENTS C1-C10 (m2-surface.md "M2a amendments", loop-2 and loop-3) win over the sections
// above them. C7: registrations map rowId -> that row's sha256s; unregister(rowId)
// drops that row's entry; GC keeps anything any row of any editor lists;
// verifySetup takes `log` in its input; installFim opts take ollamaModelsDir. C1 stop:true ends the read; C2 registrations carry object sha256s
// and collectGarbage(storeDir) takes no rows; C3 FIM_ROW.file/.artifact and
// installFim; C4 the "readiness" stage and deps.readyTimeoutMs; C5 the exact
// verifySetup/installRuntime shapes and the freeBytes injectable; C6 reason
// prefixes.
//
// SEAMS STILL UNNAMED, AND WHAT THIS FILE ASSUMES (listed in the oracle report):
//   `deps.runCommand` is `(command, args) => Promise<{stdout, exitCode}>` (the
//   existing ProbeCommandFn shape; `code` and `stderr` are also set).
// - installFim's `opts` is unspecified and FIM_ROW.artifact pins a real 986 MB
//   blob. Rows point the store's own FIM_ROW (same module instance, re-exported
//   from the store bundle) at a small test artifact for the row and restore it
//   after, and also pass `opts.artifact`. The local blob dir is opts.ollamaModelsDir
//   (C7), or the ~/.ollama/models default under a temp HOME.
// - The manifest lock's file name is unspecified. C8/C10: it is found as the file
//   that exists while a register runs, carries {pid, start, nonce} and is gone
//   afterwards (store-tree snapshots taken around each fs call the store makes;
//   fs is the same module object the bundle requires).
// - FIM_SILENCE is not injectable (C6): the two silence-bound rows stay skipped;
//   they are the implementer's white-box tests.
//
// Run: SKIP_LIVE=1 node --test test/blind-v97-m2a-primitives.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const childProcess = require("node:child_process");
const { execFileSync, spawnSync } = childProcess;
const zlib = require("node:zlib");
const { bundleCore, sleep } = require("./.blind-util.cjs");

// ---------------------------------------------------------------------------
// Bundles

function load(tag, source) {
  try {
    const { mod, cleanup } = bundleCore(tag, source);
    test.after(cleanup);
    return { mod };
  } catch (e) {
    fs.rmSync(path.join(__dirname, `.${tag}.entry.ts`), { force: true });
    fs.rmSync(path.join(__dirname, `.${tag}.bundle.cjs`), { force: true });
    return { error: String(e && e.message ? e.message : e).split("\n").slice(0, 3).join(" | ") };
  }
}

const BUNDLES = {
  base: load(
    "blind-v97-m2a-base",
    [
      `export { CATALOGUE, FIM_ROW, LLAMA_CPP_RELEASE, loopbackArgs } from "../src/core/catalogue";`,
      `export { MANAGED_INSTALLER_BUILT } from "../src/core/recommend";`,
      `export { FIM_SAMPLER } from "../src/core/ollama";`,
      "",
    ].join("\n"),
  ),
  store: load(
    "blind-v97-m2a-store",
    [
      `export * from "../src/core/store";`,
      `export { HttpStatusError } from "../src/core/errorBound";`,
      `export { FIM_ROW as STORE_FIM_ROW } from "../src/core/catalogue";`,
      "",
    ].join("\n"),
  ),
  launch: load("blind-v97-m2a-launch", `export * from "../src/core/launch";\n`),
  verify: load("blind-v97-m2a-verify", `export * from "../src/core/verify";\n`),
  infill: load(
    "blind-v97-m2a-infill",
    [`export * from "../src/core/llamaInfill";`, `export { HttpStatusError } from "../src/core/errorBound";`, ""].join("\n"),
  ),
};

// Returns the named export of a module bundle, or fails the row naming what is missing.
function need(bundle, name) {
  const b = BUNDLES[bundle];
  assert.ok(!b.error, `module for "${bundle}" did not build: ${b.error}`);
  assert.ok(name in b.mod, `src/core/${bundle === "infill" ? "llamaInfill" : bundle}.ts does not export ${name}`);
  return b.mod[name];
}

const base = BUNDLES.base.mod;
assert.ok(base, `catalogue/recommend/ollama bundle failed: ${BUNDLES.base.error}`);
const { CATALOGUE, FIM_ROW, LLAMA_CPP_RELEASE, loopbackArgs, MANAGED_INSTALLER_BUILT, FIM_SAMPLER } = base;
const GEMMA = CATALOGUE.find((r) => r.id === "gemma4-26b-mtp-16gb");
const QWEN38 = CATALOGUE.find((r) => r.id === "qwen38-27b-dflash2-16gb");
assert.ok(GEMMA && QWEN38, "the two measured 16 GB llama-server rows exist in CATALOGUE");

// An error is the named class: instanceof the export when exported, else by name.
function isErr(bundle, name, err) {
  const cls = BUNDLES[bundle].mod && BUNDLES[bundle].mod[name];
  if (typeof cls === "function") return err instanceof cls;
  return !!err && (err.name === name || (err.constructor && err.constructor.name === name));
}

// ---------------------------------------------------------------------------
// Helpers

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const bytes = (n, seed = 1) => {
  const b = Buffer.alloc(n);
  let x = seed * 2654435761;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
};

// Restores owner rwx on every directory so a fixture with a mode-000 directory
// can still be cleaned up.
function openUp(dir) {
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    return;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) if (e.isDirectory()) openUp(path.join(dir, e.name));
}
function tmpDir(t, tag = "store") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `c80-m2a-${tag}-`));
  t.after(() => {
    openUp(d);
    fs.rmSync(d, { recursive: true, force: true });
  });
  return d;
}

// Starts an in-process loopback server. handler(req, res, ctx) where ctx.body is
// the raw request body. Every request is recorded with its headers.
function startServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const rec = { method: req.method, url: req.url, headers: req.headers, raw, at: Date.now() };
      try {
        rec.body = raw ? JSON.parse(raw) : undefined;
      } catch {
        rec.body = undefined;
      }
      requests.push(rec);
      Promise.resolve(handler(req, res, rec)).catch(() => res.destroy());
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      const close = () =>
        new Promise((r) => {
          server.closeAllConnections();
          server.close(() => r());
        });
      t.after(close);
      resolve({ port, base: `http://127.0.0.1:${port}`, requests, server, close });
    });
  });
}

function countingFetch() {
  const calls = [];
  const inits = [];
  const f = (input, init) => {
    calls.push(String(input && input.url ? input.url : input));
    inits.push(init || {});
    return globalThis.fetch(input, init);
  };
  f.calls = calls;
  f.inits = inits;
  return f;
}

// Replaces globalThis.fetch with a recorder for the duration of a row.
function recordGlobalFetch(t) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (input, init) => {
    calls.push(String(input && input.url ? input.url : input));
    return real(input, init);
  };
  t.after(() => {
    globalThis.fetch = real;
  });
  return calls;
}

// Serves a buffer, honouring `Range: bytes=N-` with 206 when rangeOk.
function serveBytes(buf, { rangeOk = true } = {}) {
  return (req, res) => {
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || "");
    if (m && rangeOk) {
      const from = Number(m[1]);
      res.writeHead(206, {
        "Content-Length": buf.length - from,
        "Content-Range": `bytes ${from}-${buf.length - 1}/${buf.length}`,
        "Accept-Ranges": "bytes",
      });
      res.end(buf.subarray(from));
      return;
    }
    res.writeHead(200, { "Content-Length": buf.length, "Accept-Ranges": "bytes" });
    res.end(buf);
  };
}

function art(buf, url, file = "model.gguf", extra = {}) {
  return { url, sizeBytes: buf.length, sha256: sha256(buf), file, ...extra };
}

function withTimeout(p, ms, what) {
  let timer;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`timed out after ${ms} ms: ${what}`)), ms);
    }),
  ]);
}

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(p);
    if (e.isDirectory()) out.push(...walk(p));
  }
  return out;
}

// The manifest: the one JSON file in the store shaped { version: 1, registrations }.
function readManifest(store) {
  for (const p of walk(store)) {
    if (p.includes(`${path.sep}objects${path.sep}`) || p.includes(`${path.sep}runtimes${path.sep}`)) continue;
    if (!p.endsWith(".json")) continue;
    try {
      const m = JSON.parse(fs.readFileSync(p, "utf8"));
      if (m && m.version === 1 && m.registrations && typeof m.registrations === "object") return m;
    } catch {
      // not the manifest
    }
  }
  return undefined;
}

const storeLines = (lines) => lines.filter((l) => String(l).includes("[store]"));
const runtimeLines = (lines) => lines.filter((l) => String(l).includes("[runtime]"));

// ===========================================================================
// store.ts — defaultStoreDir / objectPath
// ===========================================================================

test("defaultStoreDir: COLUMN80_STORE_DIR wins on every platform, over XDG_DATA_HOME too [m2-surface store: 'COLUMN80_STORE_DIR wins']", () => {
  const defaultStoreDir = need("store", "defaultStoreDir");
  for (const platform of ["linux", "darwin", "win32"]) {
    const env = { COLUMN80_STORE_DIR: "/srv/c80store", XDG_DATA_HOME: "/xdg/data", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
    assert.strictEqual(defaultStoreDir(env, platform, "/home/u"), "/srv/c80store", `${platform}: the override is used verbatim`);
  }
});

test("defaultStoreDir: linux uses $XDG_DATA_HOME/column80/store, else ~/.local/share/column80/store [m2-surface store: linux rule]", () => {
  const defaultStoreDir = need("store", "defaultStoreDir");
  assert.strictEqual(defaultStoreDir({ XDG_DATA_HOME: "/xdg/data" }, "linux", "/home/u"), path.posix.join("/xdg/data", "column80", "store"));
  assert.strictEqual(defaultStoreDir({}, "linux", "/home/u"), path.posix.join("/home/u", ".local", "share", "column80", "store"));
  // XDG Base Directory spec: an empty value is treated as unset (oracle's reading of `$XDG_DATA_HOME|~/.local/share`).
  assert.strictEqual(
    defaultStoreDir({ XDG_DATA_HOME: "" }, "linux", "/home/u"),
    path.posix.join("/home/u", ".local", "share", "column80", "store"),
    "an empty XDG_DATA_HOME falls back to ~/.local/share",
  );
});

test("defaultStoreDir: darwin ~/Library/Application Support/column80/store; win32 %LOCALAPPDATA%\\column80\\store [m2-surface store: darwin + win32 rules]", () => {
  const defaultStoreDir = need("store", "defaultStoreDir");
  assert.strictEqual(
    defaultStoreDir({ XDG_DATA_HOME: "/ignored" }, "darwin", "/Users/u"),
    "/Users/u/Library/Application Support/column80/store",
    "darwin ignores XDG_DATA_HOME",
  );
  const win = defaultStoreDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32", "C:\\Users\\u");
  assert.strictEqual(path.win32.normalize(win), "C:\\Users\\u\\AppData\\Local\\column80\\store");
});

test("defaultStoreDir: under Flatpak (FLATPAK_ID set) the same rule applies to the sandbox-visible XDG_DATA_HOME [m2-surface store: Flatpak]", () => {
  const defaultStoreDir = need("store", "defaultStoreDir");
  const env = { FLATPAK_ID: "com.visualstudio.code", XDG_DATA_HOME: "/home/u/.var/app/com.visualstudio.code/data" };
  assert.strictEqual(defaultStoreDir(env, "linux", "/home/u"), "/home/u/.var/app/com.visualstudio.code/data/column80/store");
});

test("objectPath is <store>/objects/<sha256> [m2-surface store: objectPath]", () => {
  const objectPath = need("store", "objectPath");
  const sha = "ab".repeat(32);
  assert.strictEqual(objectPath("/s/store", sha), path.join("/s/store", "objects", sha));
});

// ===========================================================================
// store.ts — downloadArtifact
// ===========================================================================

test("downloadArtifact: a present object with matching size and sha256 makes ZERO requests and returns its path [m2-surface store: 'Already present + size match + sha256 match → no request']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const buf = bytes(70_000, 3);
  const srv = await startServer(t, serveBytes(buf));
  const a = art(buf, `${srv.base}/m.gguf`);
  fs.mkdirSync(path.join(store, "objects"), { recursive: true });
  fs.writeFileSync(objectPath(store, a.sha256), buf);
  const f = countingFetch();
  const lines = [];

  const got = await downloadArtifact(store, a, { signal: new AbortController().signal, fetch: f, log: (l) => lines.push(l) });

  assert.strictEqual(got, objectPath(store, a.sha256), "returns objectPath");
  assert.strictEqual(srv.requests.length, 0, "no request reaches the server");
  assert.strictEqual(f.calls.length, 0, "fetch is never called");
  assert.ok(storeLines(lines).length >= 1, `the verify of the present object writes a [store] line [Rules: 'Every download, verify ... writes a [store] line']; got ${JSON.stringify(lines)}`);
});

for (const [label, corrupt] of [
  ["same size, wrong bytes", (buf) => Buffer.from(buf).fill(7, 100, 200)],
  ["wrong size", (buf) => buf.subarray(0, buf.length - 1000)],
]) {
  test(`downloadArtifact: a present but wrong object (${label}) is deleted and re-downloaded [m2-surface store: 'Present but wrong → deleted, re-downloaded']`, async (t) => {
    const downloadArtifact = need("store", "downloadArtifact");
    const objectPath = need("store", "objectPath");
    const store = tmpDir(t);
    const buf = bytes(50_000, 4);
    const srv = await startServer(t, serveBytes(buf));
    const a = art(buf, `${srv.base}/m.gguf`);
    fs.mkdirSync(path.join(store, "objects"), { recursive: true });
    fs.writeFileSync(objectPath(store, a.sha256), corrupt(buf));

    const got = await downloadArtifact(store, a, { signal: new AbortController().signal });

    assert.strictEqual(srv.requests.length, 1, "exactly one download request");
    assert.strictEqual(srv.requests[0].headers.range, undefined, "a replaced object is downloaded from byte 0, not resumed off the bad object");
    assert.strictEqual(sha256(fs.readFileSync(got)), a.sha256, "the object now holds the pinned bytes");
  });
}

test("downloadArtifact: a fresh download writes the object (no Range), leaves no .partial, and logs [store] lines [m2-surface store: '.partial then rename', evidence lines]", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const buf = bytes(200_000, 5);
  const srv = await startServer(t, serveBytes(buf));
  const a = art(buf, `${srv.base}/m.gguf`);
  const lines = [];

  const got = await downloadArtifact(store, a, { signal: new AbortController().signal, log: (l) => lines.push(l) });

  assert.strictEqual(got, objectPath(store, a.sha256));
  assert.strictEqual(srv.requests.length, 1);
  assert.strictEqual(srv.requests[0].url, "/m.gguf", "requests the pinned URL");
  assert.strictEqual(srv.requests[0].headers.range, undefined, "no Range when nothing partial exists");
  assert.ok(fs.readFileSync(got).equals(buf), "object bytes are the served bytes");
  assert.ok(!fs.existsSync(got + ".partial"), ".partial was renamed away");
  assert.ok(storeLines(lines).length >= 2, `download and verify each write a [store] line; got ${JSON.stringify(lines)}`);
});

test("downloadArtifact: an existing .partial is resumed with Range: bytes=<partialSize>- and a 206 is APPENDED [m2-surface store: 'resume with Range ... a 206 appends']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const buf = bytes(120_000, 6);
  const K = 45_678;
  const srv = await startServer(t, serveBytes(buf));
  const a = art(buf, `${srv.base}/m.gguf`);
  fs.mkdirSync(path.join(store, "objects"), { recursive: true });
  fs.writeFileSync(objectPath(store, a.sha256) + ".partial", buf.subarray(0, K));

  const got = await downloadArtifact(store, a, { signal: new AbortController().signal });

  assert.strictEqual(srv.requests.length, 1);
  assert.strictEqual(srv.requests[0].headers.range, `bytes=${K}-`, "Range starts at the .partial size");
  // The 206 carried only bytes K..end, so a verified object proves the first K were kept.
  assert.strictEqual(sha256(fs.readFileSync(got)), a.sha256, "the 206 body was appended to the kept prefix");
  assert.ok(!fs.existsSync(got + ".partial"));
});

test("downloadArtifact: a 200 answer to a Range request restarts from zero (the stale prefix is discarded) [m2-surface store: 'a 200 to a Range request restarts from zero']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const buf = bytes(90_000, 7);
  const srv = await startServer(t, serveBytes(buf, { rangeOk: false }));
  const a = art(buf, `${srv.base}/m.gguf`);
  fs.mkdirSync(path.join(store, "objects"), { recursive: true });
  fs.writeFileSync(objectPath(store, a.sha256) + ".partial", Buffer.alloc(30_000, 0xee));

  const got = await downloadArtifact(store, a, { signal: new AbortController().signal });

  assert.strictEqual(srv.requests[0].headers.range, "bytes=30000-", "it did ask to resume");
  assert.strictEqual(sha256(fs.readFileSync(got)), a.sha256, "a 200 body replaced the prefix rather than being appended to it");
});

test("downloadArtifact: an interrupted download behind a redirect resumes by re-requesting the ORIGINAL url (a reused signed URL would 403) [m2-surface store: 'a resume re-requests the ORIGINAL artifact URL'; registry-fim-blob.md]", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const buf = bytes(300_000, 8);
  const used = new Set();
  let issued = 0;
  let cdnServed = 0;
  const cdn = await startServer(t, async (req, res) => {
    const token = req.url.split("/").pop();
    if (used.has(token) || !req.url.startsWith("/signed/")) {
      res.writeHead(403);
      res.end("signature expired");
      return;
    }
    used.add(token);
    cdnServed++;
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || "");
    const from = m ? Number(m[1]) : 0;
    const status = m ? 206 : 200;
    const headers = { "Content-Length": buf.length - from };
    if (m) headers["Content-Range"] = `bytes ${from}-${buf.length - 1}/${buf.length}`;
    res.writeHead(status, headers);
    if (cdnServed === 1) {
      // First attempt: half the body, then the connection dies.
      res.write(buf.subarray(from, from + 100_000));
      await sleep(80);
      res.destroy();
      return;
    }
    res.end(buf.subarray(from));
  });
  const registry = await startServer(t, (req, res) => {
    issued++;
    res.writeHead(302, { Location: `${cdn.base}/signed/tok${issued}` });
    res.end();
  });
  const a = art(buf, `${registry.base}/v2/library/m/blobs/sha256:x`);

  await assert.rejects(
    downloadArtifact(store, a, { signal: new AbortController().signal }),
    "a connection that dies mid-body fails the attempt",
  );
  const partial = objectPath(store, a.sha256) + ".partial";
  assert.ok(fs.existsSync(partial), "the bytes already received stay in .partial for the next click");
  const kept = fs.statSync(partial).size;
  assert.ok(kept > 0 && kept <= 100_000, `.partial holds the received prefix (got ${kept})`);

  const got = await downloadArtifact(store, a, { signal: new AbortController().signal });

  assert.strictEqual(registry.requests.length, 2, "the resume went back to the registry URL");
  assert.strictEqual(registry.requests[1].headers.range, `bytes=${kept}-`, "the resume carries Range from the .partial size");
  assert.ok(!cdn.requests.some((r) => r.url === "/signed/tok1" && r !== cdn.requests[0]), "the first signed URL was never reused");
  assert.strictEqual(cdn.requests.length, 2);
  assert.strictEqual(sha256(fs.readFileSync(got)), a.sha256);
});

test("downloadArtifact: sha256 mismatch → ArtifactVerifyError naming file, expected and got; no object and no .partial left [m2-surface store: 'Mismatch → delete .partial, throw ArtifactVerifyError']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const pinned = bytes(40_000, 9);
  const served = bytes(40_000, 10);
  const srv = await startServer(t, serveBytes(served));
  const a = art(pinned, `${srv.base}/x.gguf`, "x-model-Q4.gguf");

  let caught;
  await downloadArtifact(store, a, { signal: new AbortController().signal }).catch((e) => (caught = e));

  assert.ok(caught, "the download rejects");
  assert.ok(isErr("store", "ArtifactVerifyError", caught), `ArtifactVerifyError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.ok(caught.message.includes(a.sha256), "message names the expected sha256");
  assert.ok(caught.message.includes(sha256(served)), "message names the sha256 it got");
  assert.ok(caught.message.includes(a.file) || caught.message.includes(objectPath(store, a.sha256)), "message names the file");
  assert.ok(!fs.existsSync(objectPath(store, a.sha256)), "no object is left (fails closed)");
  assert.ok(!fs.existsSync(objectPath(store, a.sha256) + ".partial"), ".partial is deleted");
});

test("downloadArtifact: a final file of the wrong size → ArtifactVerifyError, nothing left [m2-surface store: 'verified (size, then ... sha256)']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const pinned = bytes(30_000, 11);
  const served = Buffer.concat([bytes(30_000, 12), Buffer.alloc(512, 1)]);
  const srv = await startServer(t, serveBytes(served));
  const a = art(pinned, `${srv.base}/x.gguf`);

  let caught;
  await downloadArtifact(store, a, { signal: new AbortController().signal }).catch((e) => (caught = e));

  assert.ok(caught && isErr("store", "ArtifactVerifyError", caught), `ArtifactVerifyError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.ok(!fs.existsSync(objectPath(store, a.sha256)));
  assert.ok(!fs.existsSync(objectPath(store, a.sha256) + ".partial"));
});

for (const status of [404, 410]) {
  test(`downloadArtifact: HTTP ${status} → ArtifactGoneError [m2-surface store: '404/410 → ArtifactGoneError']`, async (t) => {
    const downloadArtifact = need("store", "downloadArtifact");
    const objectPath = need("store", "objectPath");
    const HttpStatusError = need("store", "HttpStatusError");
    const store = tmpDir(t);
    const srv = await startServer(t, (req, res) => {
      res.writeHead(status);
      res.end("gone");
    });
    const a = art(bytes(1000, 13), `${srv.base}/gone.gguf`);

    let caught;
    await downloadArtifact(store, a, { signal: new AbortController().signal }).catch((e) => (caught = e));

    assert.ok(caught && isErr("store", "ArtifactGoneError", caught), `ArtifactGoneError, got ${caught && caught.name}: ${caught && caught.message}`);
    assert.ok(!(caught instanceof HttpStatusError) || isErr("store", "ArtifactGoneError", caught));
    assert.ok(!fs.existsSync(objectPath(store, a.sha256)));
  });
}

test("downloadArtifact: HTTP 500 → HttpStatusError (the existing class) with status 500, not ArtifactGoneError [m2-surface store: 'other non-2xx → HttpStatusError']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const HttpStatusError = need("store", "HttpStatusError");
  const store = tmpDir(t);
  const srv = await startServer(t, (req, res) => {
    res.writeHead(500);
    res.end("boom");
  });
  const a = art(bytes(1000, 14), `${srv.base}/x.gguf`);

  let caught;
  await downloadArtifact(store, a, { signal: new AbortController().signal }).catch((e) => (caught = e));

  assert.ok(caught instanceof HttpStatusError, `HttpStatusError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.strictEqual(caught.status, 500);
  assert.ok(!isErr("store", "ArtifactGoneError", caught), "a 500 is not 'gone'");
});

test("downloadArtifact: a network failure rethrows with the host named [m2-surface store: 'Network failure → rethrow with the host named']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const store = tmpDir(t);
  // A port that was just free: nothing listens.
  const probe = await startServer(t, () => {});
  const port = probe.port;
  await probe.close();
  const a = art(bytes(1000, 15), `http://127.0.0.1:${port}/x.gguf`);

  let caught;
  await downloadArtifact(store, a, { signal: new AbortController().signal }).catch((e) => (caught = e));

  assert.ok(caught instanceof Error, "rejects");
  assert.ok(String(caught.message).includes("127.0.0.1"), `the message names the host: ${caught.message}`);
});

test("downloadArtifact: too little disk → DiskSpaceError with both numbers, BEFORE any request [m2-surface store: 'Disk check first']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const store = tmpDir(t);
  const srv = await startServer(t, serveBytes(Buffer.alloc(10)));
  // 4 PiB: more than any test machine's free space.
  const a = { url: `${srv.base}/huge.gguf`, sizeBytes: 4 * 1024 ** 5, sha256: "cd".repeat(32), file: "huge.gguf" };
  const f = countingFetch();

  let caught;
  await downloadArtifact(store, a, { signal: new AbortController().signal, fetch: f }).catch((e) => (caught = e));

  assert.ok(caught && isErr("store", "DiskSpaceError", caught), `DiskSpaceError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.strictEqual(srv.requests.length, 0, "no request before the disk check");
  assert.strictEqual(f.calls.length, 0, "fetch never called");
  const numbers = String(caught.message).match(/\d[\d,._]*/g) || [];
  assert.ok(numbers.length >= 2, `the message carries both numbers (free and needed): ${caught.message}`);
});

test("downloadArtifact: the disk check counts REMAINING bytes after a .partial (injected freeBytes): remaining + 1 GiB passes, one byte less fails before any request [m2-surface 'Disk check first'; C5]", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const GiB = 2 ** 30;
  const buf = bytes(60_000, 31);
  const K = 20_000;
  const remaining = buf.length - K;
  const srv = await startServer(t, serveBytes(buf));
  const a = art(buf, `${srv.base}/r.gguf`);
  const seed = (store) => {
    fs.mkdirSync(path.join(store, "objects"), { recursive: true });
    fs.writeFileSync(objectPath(store, a.sha256) + ".partial", buf.subarray(0, K));
  };

  const short = tmpDir(t);
  seed(short);
  const asked = [];
  let caught;
  await downloadArtifact(short, a, {
    signal: new AbortController().signal,
    freeBytes: async (dir) => (asked.push(dir), remaining + GiB - 1),
  }).catch((e) => (caught = e));
  assert.ok(caught && isErr("store", "DiskSpaceError", caught), `one byte short of remaining + 1 GiB → DiskSpaceError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.strictEqual(srv.requests.length, 0, "no request before the disk check");
  assert.ok(asked.length >= 1 && asked.every((d) => String(d).startsWith(short)), `freeBytes was asked about the store: ${JSON.stringify(asked)}`);

  const enough = tmpDir(t);
  seed(enough);
  // Exactly remaining + 1 GiB: enough. A check on the TOTAL size would refuse this.
  const got = await downloadArtifact(enough, a, { signal: new AbortController().signal, freeBytes: async () => remaining + GiB });
  assert.strictEqual(srv.requests.length, 1);
  assert.strictEqual(srv.requests[0].headers.range, `bytes=${K}-`);
  assert.strictEqual(sha256(fs.readFileSync(got)), a.sha256);
});

test("freeBytes: a real directory reports a positive byte count [m2-surface store: freeBytes]", async () => {
  const freeBytes = need("store", "freeBytes");
  const n = await freeBytes(os.tmpdir());
  assert.ok(typeof n === "number" && Number.isFinite(n) && n > 0, `got ${n}`);
});

test("downloadArtifact: onProgress at most once per 250 ms of the injected clock, plus a final one with received === total [m2-surface store: 'Progress']", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const store = tmpDir(t);
  const CHUNK = 4096;
  const N = 20;
  const buf = bytes(CHUNK * N, 16);
  const clock = { t: 5_000_000 };
  const srv = await startServer(t, async (req, res) => {
    res.writeHead(200, { "Content-Length": buf.length });
    for (let i = 0; i < N; i++) {
      clock.t += 100; // 100 ms of injected time per chunk: 2 s in all
      res.write(buf.subarray(i * CHUNK, (i + 1) * CHUNK));
      await sleep(15);
    }
    res.end();
  });
  const a = art(buf, `${srv.base}/p.gguf`);
  const calls = [];

  await downloadArtifact(store, a, {
    signal: new AbortController().signal,
    now: () => clock.t,
    onProgress: (p) => calls.push({ ...p, at: clock.t }),
  });

  assert.ok(calls.length >= 2, `progress is reported during a 2 s download, not only at the end (got ${calls.length})`);
  assert.ok(calls.length <= Math.ceil(2000 / 250) + 2, `at most one per 250 ms plus the final (got ${calls.length})`);
  for (let i = 1; i < calls.length - 1; i++) {
    assert.ok(calls[i].at - calls[i - 1].at >= 250, `calls ${i - 1}->${i} are ${calls[i].at - calls[i - 1].at} ms apart (< 250)`);
  }
  const last = calls[calls.length - 1];
  assert.strictEqual(last.received, buf.length, "the final call reports every byte");
  assert.strictEqual(last.total, buf.length, "total is the artifact size");
  for (const c of calls) {
    assert.ok(c.received <= c.total && c.received >= 0);
    if (c.etaSec !== undefined) assert.ok(Number.isFinite(c.etaSec) && c.etaSec >= 0, `etaSec ${c.etaSec}`);
    if (c.bytesPerSec !== undefined) assert.ok(Number.isFinite(c.bytesPerSec) && c.bytesPerSec >= 0, `bytesPerSec ${c.bytesPerSec}`);
  }
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].received >= calls[i - 1].received, "received never goes backwards");
});

test("downloadArtifact: abort mid-body rejects with an abort error and leaves no object [m2-surface store: opts.signal]", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const buf = bytes(100_000, 17);
  const ac = new AbortController();
  const srv = await startServer(t, (req, res) => {
    res.writeHead(200, { "Content-Length": buf.length });
    res.write(buf.subarray(0, 10_000));
    setTimeout(() => ac.abort(), 50); // never finishes
  });
  const a = art(buf, `${srv.base}/a.gguf`);

  await assert.rejects(downloadArtifact(store, a, { signal: ac.signal }), (e) => /abort/i.test(`${e && e.name} ${e && e.message}`));
  assert.ok(!fs.existsSync(objectPath(store, a.sha256)), "no object from an aborted download");
});

// ===========================================================================
// store.ts — manifest, lock, garbage collection
// ===========================================================================

test("register: concurrent in-process registrations all land (no lost update under the lock) [m2-surface store: 'register ... lock-protected']", async (t) => {
  const register = need("store", "register");
  const store = tmpDir(t);
  const jobs = [];
  const obj = (e, i) => sha256(Buffer.from(`${e}-${i}`));
  for (let i = 0; i < 4; i++) jobs.push(register(store, "code", `row-${i}`, [obj("code", i)]));
  for (let i = 0; i < 4; i++) jobs.push(register(store, "cursor", `row-${i}`, [obj("cursor", i)]));
  jobs.push(register(store, "insiders", "row-x", [obj("insiders", 0)]));

  await withTimeout(Promise.all(jobs), 15_000, "9 concurrent registers");

  const m = readManifest(store);
  assert.ok(m, "a manifest { version: 1, registrations } exists in the store");
  assert.deepStrictEqual(Object.keys(m.registrations.code.rows).sort(), ["row-0", "row-1", "row-2", "row-3"]);
  assert.deepStrictEqual(Object.keys(m.registrations.cursor.rows).sort(), ["row-0", "row-1", "row-2", "row-3"]);
  assert.deepStrictEqual(Object.keys(m.registrations.insiders.rows), ["row-x"]);
  for (let i = 0; i < 4; i++) assert.deepStrictEqual(m.registrations.code.rows[`row-${i}`], [obj("code", i)], "C7: each row maps to its own sha256s");
  assert.deepStrictEqual(m.registrations.insiders.rows["row-x"], [obj("insiders", 0)]);
  assert.ok(!Number.isNaN(Date.parse(m.registrations.code.at)), "`at` is a timestamp string");
});

test("unregister: with a rowId drops that row; without one drops everything that editor registered, others untouched [m2-surface store: unregister]", async (t) => {
  const register = need("store", "register");
  const unregister = need("store", "unregister");
  const store = tmpDir(t);
  await register(store, "code", "r1", []);
  await register(store, "code", "r2", []);
  await register(store, "cursor", "r1", []);

  await unregister(store, "code", "r1");
  let m = readManifest(store);
  assert.deepStrictEqual(Object.keys(m.registrations.code.rows), ["r2"], "only r1 left the code editor's rows");
  assert.deepStrictEqual(Object.keys(m.registrations.cursor.rows), ["r1"], "another editor's r1 is kept");

  await unregister(store, "code");
  m = readManifest(store);
  assert.ok(!m.registrations.code || Object.keys(m.registrations.code.rows).length === 0, "rowId absent = everything this editor registered");
  assert.deepStrictEqual(Object.keys(m.registrations.cursor.rows), ["r1"]);
});

test("collectGarbage(storeDir): keeps every object and runtime some row of some editor lists, removes the rest, reports freed bytes [m2-surface C2, C7]", async (t) => {
  const register = need("store", "register");
  const unregister = need("store", "unregister");
  const collectGarbage = need("store", "collectGarbage");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const A = bytes(3000, 21); // code's model
  const C = bytes(900, 24); // runtime archive both editors list
  const B = bytes(5000, 22); // cursor's model for a row no catalogue here knows
  const RT2 = bytes(700, 23); // cursor's own runtime archive
  const F = bytes(1500, 26); // the FIM blob
  const D = bytes(1100, 25); // listed by nobody
  fs.mkdirSync(path.join(store, "objects"), { recursive: true });
  for (const b of [A, B, RT2, C, D, F]) fs.writeFileSync(objectPath(store, sha256(b)), b);
  for (const b of [RT2, C]) {
    const dir = path.join(store, "runtimes", sha256(b));
    fs.mkdirSync(path.join(dir, "llama-x"), { recursive: true });
    fs.writeFileSync(path.join(dir, "llama-x", "llama-server"), "#!/bin/sh\n");
  }
  const unknownRow = "row-from-a-newer-catalogue-xyz";
  assert.ok(!CATALOGUE.some((r) => r.id === unknownRow), "fixture: this catalogue does not know the row");
  await register(store, "code", GEMMA.id, [A, C, F].map(sha256));
  await register(store, "cursor", unknownRow, [B, RT2, C].map(sha256));
  const gone = (b) => !fs.existsSync(objectPath(store, sha256(b)));

  const r1 = await collectGarbage(store);

  assert.ok(gone(D), "an object nobody lists is deleted");
  assert.ok(!gone(B) && !gone(RT2), "C2: objects another editor registered for a row this catalogue does not know are KEPT");
  assert.ok(fs.existsSync(path.join(store, "runtimes", sha256(RT2), "llama-x", "llama-server")), "and so is that editor's runtime folder");
  assert.ok(!gone(A) && !gone(C) && !gone(F), "listed objects are kept, including the FIM blob");
  assert.ok(r1.removed.some((x) => String(x).includes(sha256(D))), "removed lists the orphan");
  for (const b of [A, B, RT2, C, F]) assert.ok(!r1.removed.some((x) => String(x).includes(sha256(b))), `removed does not list kept ${sha256(b).slice(0, 8)}`);
  assert.ok(r1.freedBytes >= D.length, `freedBytes counts the deleted object (got ${r1.freedBytes})`);

  await unregister(store, "cursor");
  const r2 = await collectGarbage(store);
  assert.ok(gone(B) && gone(RT2), "once nobody lists them they go");
  assert.ok(!fs.existsSync(path.join(store, "runtimes", sha256(RT2))), "an unlisted runtime folder is deleted");
  assert.ok(!gone(C) && fs.existsSync(path.join(store, "runtimes", sha256(C))), "a runtime another editor still lists stays");
  assert.ok(r2.freedBytes >= B.length + RT2.length);

  await register(store, "insiders", "fim-only", [sha256(F)]);
  await unregister(store, "code");
  await collectGarbage(store);
  assert.ok(gone(A) && gone(C) && !fs.existsSync(path.join(store, "runtimes", sha256(C))), "code's objects go with its registration");
  assert.ok(!gone(F), "C2: the FIM blob is kept while anyone lists it");

  await unregister(store, "insiders");
  await collectGarbage(store);
  assert.ok(gone(F), "and goes when nobody does");

  await register(store, "code", GEMMA.id, [sha256(A)]); // the store's own bookkeeping survived GC
  assert.deepStrictEqual(readManifest(store).registrations.code.rows, { [GEMMA.id]: [sha256(A)] });
});

test("collectGarbage: unregistering one of two rows that share a runtime keeps the runtime; the other row's own objects go only when it is unregistered too [m2-surface C7]", async (t) => {
  const register = need("store", "register");
  const unregister = need("store", "unregister");
  const collectGarbage = need("store", "collectGarbage");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const G = bytes(4000, 51); // gemma's model
  const Q = bytes(4500, 52); // qwen's model
  const RT = bytes(800, 53); // the runtime archive both rows use
  fs.mkdirSync(path.join(store, "objects"), { recursive: true });
  for (const b of [G, Q, RT]) fs.writeFileSync(objectPath(store, sha256(b)), b);
  const rtDir = path.join(store, "runtimes", sha256(RT));
  fs.mkdirSync(path.join(rtDir, "llama-x"), { recursive: true });
  fs.writeFileSync(path.join(rtDir, "llama-x", "llama-server"), "#!/bin/sh\n");
  await register(store, "code", GEMMA.id, [G, RT].map(sha256));
  await register(store, "code", QWEN38.id, [Q, RT].map(sha256));
  const gone = (b) => !fs.existsSync(objectPath(store, sha256(b)));

  await unregister(store, "code", GEMMA.id);
  const m = readManifest(store);
  assert.deepStrictEqual(Object.keys(m.registrations.code.rows), [QWEN38.id], "unregister(rowId) drops only that row's entry");
  const r1 = await collectGarbage(store);

  assert.ok(gone(G), "the unregistered row's own model is deleted");
  assert.ok(!gone(RT) && fs.existsSync(path.join(rtDir, "llama-x", "llama-server")), "the shared runtime (object and folder) survives: the other row lists it");
  assert.ok(!gone(Q), "the other row's own model stays while it is registered");
  assert.ok(r1.removed.some((x) => String(x).includes(sha256(G))) && !r1.removed.some((x) => String(x).includes(sha256(RT))));

  await unregister(store, "code", QWEN38.id);
  const r2 = await collectGarbage(store);
  assert.ok(gone(Q) && gone(RT) && !fs.existsSync(rtDir), "with the second row unregistered, its model and the runtime go");
  assert.ok(r2.freedBytes >= Q.length + RT.length, `freedBytes ${r2.freedBytes}`);
});

// C8/C10: a lock is observed as a FILE, not by its create syscall. Every fs
// call the store makes while an operation runs triggers a synchronous snapshot
// of the store tree (small files only, through the unwrapped fs functions),
// before the call and after it completes. A lock is a non-.tmp file whose
// content is {pid, start, nonce} for this process and which is gone once the
// operation has returned. Every snapshot of that path must be non-empty.
const FS_ORIG = {
  readdirSync: fs.readdirSync,
  readFileSync: fs.readFileSync,
  statSync: fs.statSync,
};
function snapshotTree(root, into) {
  const visit = (dir) => {
    let entries;
    try {
      entries = FS_ORIG.readdirSync.call(fs, dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        visit(full);
        continue;
      }
      if (/\.tmp$/.test(e.name)) continue;
      let text;
      try {
        if (FS_ORIG.statSync.call(fs, full).size > 4096) continue;
        text = FS_ORIG.readFileSync.call(fs, full, "utf8");
      } catch {
        continue;
      }
      if (!into.has(full)) into.set(full, []);
      into.get(full).push(text);
    }
  };
  visit(root);
}
function observeStoreWhile(root) {
  const seen = new Map();
  const restore = [];
  const snap = () => snapshotTree(root, seen);
  const SYNC = ["openSync", "writeFileSync", "writeSync", "closeSync", "linkSync", "unlinkSync", "renameSync", "readFileSync", "statSync", "existsSync", "mkdirSync", "fsyncSync", "readdirSync"];
  const ASYNC = ["open", "writeFile", "readFile", "link", "unlink", "rename", "stat", "mkdir", "readdir", "rm"];
  let busy = false;
  const guarded = (fn) => {
    if (busy) return;
    busy = true;
    try {
      fn();
    } finally {
      busy = false;
    }
  };
  for (const name of SYNC) {
    const orig = fs[name];
    if (typeof orig !== "function") continue;
    fs[name] = function (...args) {
      guarded(snap);
      try {
        return orig.apply(this, args);
      } finally {
        guarded(snap);
      }
    };
    restore.push(() => (fs[name] = orig));
  }
  for (const name of ASYNC) {
    const orig = fs.promises[name];
    if (typeof orig !== "function") continue;
    fs.promises[name] = function (...args) {
      guarded(snap);
      const r = orig.apply(this, args);
      return Promise.resolve(r).finally(() => guarded(snap));
    };
    restore.push(() => (fs.promises[name] = orig));
  }
  return { seen, restore: () => restore.forEach((r) => r()) };
}

// /proc/<pid>/stat field 22 (starttime). The comm field may hold spaces and
// parens, so fields are counted after the LAST ')': field 3 is index 0 there.
function procStart(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[22 - 3];
}
const MY_START = procStart(process.pid);
const INIT_START = procStart(1);
const sameStart = (a, b) => String(a) === String(b);
// C10 does not fix the JSON type of `start`; planted locks use the type the
// store itself wrote (recorded by discoverLock), so only the value is under test.
let START_IS_NUMBER = false;
const startAs = (v) => (START_IS_NUMBER ? Number(v) : String(v));

function lockShaped(text) {
  try {
    const v = JSON.parse(text);
    return !!v && Number.isInteger(v.pid) && "start" in v && typeof v.nonce === "string" && v.nonce !== "";
  } catch {
    return false;
  }
}

// Runs `op` under observation; returns the lock files it held (own pid, gone after).
async function observeLocks(store, op) {
  fs.mkdirSync(store, { recursive: true });
  const w = observeStoreWhile(store);
  try {
    await op();
  } finally {
    w.restore();
  }
  const locks = [];
  for (const [p, texts] of w.seen) {
    if (fs.existsSync(p)) continue;
    if (texts.some((x) => lockShaped(x) && JSON.parse(x).pid === process.pid)) locks.push({ path: p, texts });
  }
  return locks;
}

async function discoverLock(store) {
  const register = need("store", "register");
  const locks = (await observeLocks(store, () => register(store, "probe", "probe-row", []))).filter((l) => !l.path.endsWith(".break"));
  assert.ok(locks.length >= 1, "C8/C10: while register runs, a lock file exists carrying {pid, start, nonce} for this process, and it is gone afterwards");
  START_IS_NUMBER = typeof JSON.parse(locks[0].texts.find(lockShaped)).start === "number";
  return locks.map((l) => l.path);
}

test("manifest lock: while a holder runs the lock exists, carries {pid, start, nonce} with this process's /proc start time, and is never observed empty [m2-surface C8, C10]", async (t) => {
  const register = need("store", "register");
  const store = tmpDir(t);
  for (let round = 0; round < 3; round++) {
    const locks = (await observeLocks(store, () => register(store, "probe", `row-${round}`, []))).filter((l) => !l.path.endsWith(".break"));
    assert.ok(locks.length >= 1, `round ${round}: a lock file was observed while the holder ran`);
    for (const l of locks) {
      assert.ok(!l.texts.some((x) => x === ""), `C8: never observable empty (${path.basename(l.path)}: ${JSON.stringify(l.texts.slice(0, 5))})`);
      assert.ok(l.texts.every(lockShaped), `every read of ${path.basename(l.path)} is a full {pid, start, nonce}: ${JSON.stringify(l.texts.slice(0, 5))}`);
      const bodies = l.texts.map((x) => JSON.parse(x));
      assert.strictEqual(new Set(bodies.map((b) => b.nonce)).size, 1, "one holder, one nonce, for the whole hold");
      assert.ok(sameStart(bodies[0].start, MY_START), `C10: start is /proc/self/stat field 22 (${MY_START}), got ${bodies[0].start}`);
    }
  }
});

function spyKill(t) {
  const orig = process.kill;
  const calls = [];
  process.kill = function (pid, sig) {
    calls.push({ pid, sig });
    return orig.call(process, pid, sig);
  };
  t.after(() => (process.kill = orig));
  return calls;
}
const realSignals = (kills) => kills.filter((k) => k.sig !== 0);

const deadPid = (() => {
  const r = spawnSync(process.execPath, ["-e", "0"]);
  return r.pid;
})();

for (const [label, body] of [
  ["dead pid", () => JSON.stringify({ pid: deadPid, start: startAs(12345), nonce: "dead01" })],
  ["garbage pid 'abc'", () => JSON.stringify({ pid: "abc", start: "1", nonce: "garb01" })],
  ["pid -1", () => JSON.stringify({ pid: -1, start: "1", nonce: "neg001" })],
  ["not JSON", () => "{{{ not json"],
  // C10 pid reuse: pid 1 is alive, but not the process that took this lock.
  ["live pid 1 with a different start time (pid reused)", () => JSON.stringify({ pid: 1, start: startAs(Number(INIT_START) + 987654), nonce: "reuse1" })],
]) {
  test(`manifest lock: a stale lock (${label}) is broken and register proceeds; nothing signalled, nothing left aside [m2-surface C10]`, async (t) => {
    const register = need("store", "register");
    const store = tmpDir(t);
    const locks = await discoverLock(store);
    const dirs = [...new Set(locks.map((p) => path.dirname(p)))];
    const before = new Set(dirs.flatMap((d) => fs.readdirSync(d).map((n) => path.join(d, n))));
    for (const p of locks) fs.writeFileSync(p, body());
    const kills = spyKill(t);

    await withTimeout(register(store, "code", "after-stale", []), 5_000, `register past a ${label} lock`);

    assert.ok(readManifest(store).registrations.code.rows["after-stale"] !== undefined, "the registration landed");
    assert.deepStrictEqual(realSignals(kills), [], "no real signal is ever sent on the strength of a lock pid (signal 0 probes only)");
    for (const p of locks) assert.ok(!fs.existsSync(p), "the lock is released after the write");
    const after = dirs.flatMap((d) => fs.readdirSync(d).map((n) => path.join(d, n)));
    assert.deepStrictEqual(after.filter((p) => !before.has(p)), [], "C10: no .break, aside or tmp file is left behind");
  });
}

test("manifest lock: a LIVE holder's lock is NEVER broken, however old it looks (no age rule); register waits until it is released [m2-surface C10]", async (t) => {
  const register = need("store", "register");
  const store = tmpDir(t);
  const locks = await discoverLock(store);
  const body = JSON.stringify({ pid: 1, start: startAs(INIT_START), nonce: "ancient", t: Date.now() - 400 * 86_400_000 });
  for (const p of locks) {
    fs.writeFileSync(p, body);
    const old = new Date(Date.now() - 400 * 86_400_000);
    fs.utimesSync(p, old, old);
  }
  const kills = spyKill(t);

  let settled = false;
  const pending = register(store, "code", "behind-ancient", []).finally(() => (settled = true));
  pending.catch(() => {});
  await sleep(1500);

  assert.strictEqual(settled, false, "register is still waiting behind a live holder");
  for (const p of locks) assert.strictEqual(fs.readFileSync(p, "utf8"), body, "the live holder's lock bytes are untouched");
  const mid = readManifest(store);
  assert.ok(!(mid && mid.registrations.code && mid.registrations.code.rows["behind-ancient"]), "nothing was written");
  assert.deepStrictEqual(realSignals(kills), [], "pid 1 was never signalled");

  for (const p of locks) fs.rmSync(p, { force: true });
  await withTimeout(pending, 8_000, "register after the live holder releases");
  assert.ok(readManifest(store).registrations.code.rows["behind-ancient"] !== undefined);
});

test("manifest lock: a LIVE, fresh lock held by this process's identity makes register wait until it is released [m2-surface 'lock-protected'; C10]", async (t) => {
  const register = need("store", "register");
  const store = tmpDir(t);
  const locks = await discoverLock(store);
  for (const p of locks) fs.writeFileSync(p, JSON.stringify({ pid: process.pid, start: startAs(MY_START), nonce: "held01" }));

  let settled = false;
  const p = register(store, "code", "waited", []).finally(() => (settled = true));
  await sleep(600);
  assert.strictEqual(settled, false, "register does not write past a live lock");
  const m = readManifest(store);
  assert.ok(!(m && m.registrations.code && m.registrations.code.rows["waited"] !== undefined), "nothing was written while the lock was held");

  for (const l of locks) fs.rmSync(l, { force: true });
  await withTimeout(p, 8_000, "register after the lock is released");
  assert.ok(readManifest(store).registrations.code.rows["waited"] !== undefined);
});

test("manifest lock: six registers queued behind a live lock all land once it is released; none is lost [m2-surface 'lock-protected'; C10]", async (t) => {
  const register = need("store", "register");
  const store = tmpDir(t);
  const locks = await discoverLock(store);
  for (const p of locks) fs.writeFileSync(p, JSON.stringify({ pid: process.pid, start: startAs(MY_START), nonce: "held02" }));
  const editors = ["code", "cursor", "code", "insiders", "cursor", "code"];
  const jobs = editors.map((e, i) => register(store, e, `q-${i}`, [sha256(Buffer.from(`q-${i}`))]));
  await sleep(400);
  const mid = readManifest(store);
  assert.ok(!(mid && mid.registrations.code && mid.registrations.code.rows["q-0"]), "nothing written while the live lock is held");

  for (const l of locks) fs.rmSync(l, { force: true });
  await withTimeout(Promise.all(jobs), 10_000, "queued registers after release");

  const m = readManifest(store);
  editors.forEach((e, i) => assert.deepStrictEqual(m.registrations[e].rows[`q-${i}`], [sha256(Buffer.from(`q-${i}`))], `${e} q-${i} landed`));
  for (const p of locks) assert.ok(!fs.existsSync(p), "the lock is released at the end");
});

test("download lock: a waiter behind a live holder fails when ITS signal aborts, with 'another Column 80 window is installing'; the holder's lock is untouched and nothing is fetched [m2-surface C10]", async (t) => {
  const downloadArtifact = need("store", "downloadArtifact");
  const objectPath = need("store", "objectPath");
  const buf = bytes(30_000, 71);
  const srv = await startServer(t, serveBytes(buf));
  const a = art(buf, `${srv.base}/held.gguf`, "held.gguf");
  // Find where this artifact's download lock lives, in a throwaway store.
  const probe = tmpDir(t);
  const seen = (await observeLocks(probe, () => downloadArtifact(probe, a, { signal: new AbortController().signal }))).filter((l) => !l.path.endsWith(".break"));
  assert.ok(seen.length >= 1, "C8/C10: a download holds a lock file carrying {pid, start, nonce} while it runs");
  const rel = seen.map((l) => path.relative(probe, l.path));
  START_IS_NUMBER = typeof JSON.parse(seen[0].texts.find(lockShaped)).start === "number";
  const store = tmpDir(t);
  const body = JSON.stringify({ pid: 1, start: startAs(INIT_START), nonce: "other-window" });
  for (const r of rel) {
    fs.mkdirSync(path.dirname(path.join(store, r)), { recursive: true });
    fs.writeFileSync(path.join(store, r), body);
    const old = new Date(Date.now() - 3_600_000); // an hour without an mtime touch: no longer stale under C10
    fs.utimesSync(path.join(store, r), old, old);
  }
  const before = srv.requests.length;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 1200);

  let caught;
  await withTimeout(downloadArtifact(store, a, { signal: ac.signal }), 6_000, "waiter returns once its signal aborts").catch((e) => (caught = e));

  assert.ok(caught instanceof Error, "the waiter fails");
  assert.ok(String(caught.message).startsWith("another Column 80 window is installing"), `C10 message: ${caught.message}`);
  for (const r of rel) assert.strictEqual(fs.readFileSync(path.join(store, r), "utf8"), body, "the live holder's lock is untouched");
  assert.strictEqual(srv.requests.length, before, "nothing was fetched while another window held the lock");
  assert.ok(!fs.existsSync(objectPath(store, a.sha256)));
});

// ===========================================================================
// store.ts — manifest unreadable (C9)
// ===========================================================================

function manifestFile(store) {
  for (const p of walk(store)) {
    if (!p.endsWith(".json") || p.includes(`${path.sep}objects${path.sep}`)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(p, "utf8"));
      if (m && m.version === 1 && m.registrations) return p;
    } catch {
      // not it
    }
  }
  return undefined;
}

for (const [label, spoil] of [
  ["version 2", (p) => fs.writeFileSync(p, JSON.stringify({ version: 2, registrations: {}, editors: { code: { rows: {} } } }))],
  ["garbage", (p) => fs.writeFileSync(p, "\u0000{{ not json at all")],
  ["empty", (p) => fs.writeFileSync(p, "")],
  ["a directory (EISDIR)", (p) => {
    fs.rmSync(p);
    fs.mkdirSync(p);
    fs.writeFileSync(path.join(p, "keep"), "x");
  }],
]) {
  test(`manifest unreadable (${label}): register, unregister and collectGarbage remove and overwrite NOTHING [m2-surface C9 'ManifestUnreadableError']`, async (t) => {
    const register = need("store", "register");
    const unregister = need("store", "unregister");
    const collectGarbage = need("store", "collectGarbage");
    const objectPath = need("store", "objectPath");
    const store = tmpDir(t);
    const kept = bytes(2000, 61);
    const orphan = bytes(1000, 62);
    await register(store, "code", GEMMA.id, [sha256(kept)]);
    const mp = manifestFile(store);
    assert.ok(mp, "fixture: the manifest exists");
    fs.mkdirSync(path.join(store, "objects"), { recursive: true });
    for (const b of [kept, orphan]) fs.writeFileSync(objectPath(store, sha256(b)), b);
    const rt = path.join(store, "runtimes", sha256(orphan));
    fs.mkdirSync(rt, { recursive: true });
    fs.writeFileSync(path.join(rt, "llama-server"), "x");
    spoil(mp);
    const fingerprint = () =>
      walk(store)
        .sort()
        .map((p) => {
          const st = fs.statSync(p);
          return `${p}|${st.isDirectory() ? "d" : sha256(fs.readFileSync(p))}`;
        })
        .join("\n");
    const before = fingerprint();
    const unreadable = (e) => isErr("store", "ManifestUnreadableError", e);

    let gc;
    let gcErr;
    await collectGarbage(store).then((r) => (gc = r), (e) => (gcErr = e));
    assert.ok(gcErr ? unreadable(gcErr) : gc.removed.length === 0 && gc.freedBytes === 0, `GC refuses (ManifestUnreadableError) or removes nothing: ${gcErr ? gcErr.name + ": " + gcErr.message : JSON.stringify(gc)}`);
    assert.ok(fs.existsSync(objectPath(store, sha256(orphan))) && fs.existsSync(rt), "C9: not even an unlisted object or runtime is removed");

    await assert.rejects(register(store, "cursor", QWEN38.id, [sha256(orphan)]), unreadable, "register throws ManifestUnreadableError");
    await assert.rejects(unregister(store, "code"), unreadable, "unregister throws ManifestUnreadableError");

    assert.strictEqual(fingerprint(), before, "C9: the store tree (manifest bytes, objects, runtimes) is exactly as it was; no lock or tmp left behind");
  });
}

// ===========================================================================
// store.ts — installRuntime (system tar)
// ===========================================================================

// Builds the two runtime archives the way the pinned ones are laid out: one
// top-level directory each, cudart's libraries inside its directory.
function buildRuntimeArchives(t, extra = {}) {
  const work = tmpDir(t, "tar");
  const llamaDir = path.join(work, "src", "llama-t1");
  const cudartDir = path.join(work, "src", "cudart-llama-t1-bin-ubuntu-cuda-12.8-x64");
  fs.mkdirSync(llamaDir, { recursive: true });
  fs.mkdirSync(cudartDir, { recursive: true });
  fs.writeFileSync(path.join(llamaDir, "llama-server"), "#!/bin/sh\necho fake\n", { mode: 0o755 });
  fs.writeFileSync(path.join(llamaDir, "libggml-cuda.so"), "not really a library");
  fs.writeFileSync(path.join(cudartDir, "libcudart.so.12"), "not really cudart");
  fs.writeFileSync(path.join(cudartDir, "libcublas.so.12"), "not really cublas");
  const llamaTgz = path.join(work, "llama-t1-bin-ubuntu-cuda-12.8-x64.tar.gz");
  const cudartTgz = path.join(work, "cudart-llama-t1-bin-ubuntu-cuda-12.8-x64.tar.gz");
  execFileSync("tar", ["-czf", llamaTgz, "-C", path.join(work, "src"), "llama-t1", ...(extra.llamaMembers || [])], {
    cwd: path.join(work, "src"),
    stdio: "ignore",
  });
  execFileSync("tar", ["-czf", cudartTgz, "-C", path.join(work, "src"), path.basename(cudartDir)], { stdio: "ignore" });
  return { work, llama: fs.readFileSync(llamaTgz), cudart: fs.readFileSync(cudartTgz), llamaName: path.basename(llamaTgz), cudartName: path.basename(cudartTgz) };
}

async function serveFiles(t, files) {
  return startServer(t, (req, res) => {
    const name = req.url.slice(1);
    if (!files[name]) {
      res.writeHead(404);
      res.end();
      return;
    }
    serveBytes(files[name])(req, res);
  });
}

test("installRuntime: downloads archive + cudart, extracts EACH into <store>/runtimes/<sha256-of-archive>/, returns an absolute exe and libDirs holding cudart; a second call makes no request [m2-surface store: installRuntime]", async (t) => {
  const installRuntime = need("store", "installRuntime");
  const store = tmpDir(t);
  const ar = buildRuntimeArchives(t);
  const srv = await serveFiles(t, { [ar.llamaName]: ar.llama, [ar.cudartName]: ar.cudart });
  const artifacts = {
    archive: art(ar.llama, `${srv.base}/${ar.llamaName}`, ar.llamaName, { platform: "linux-x64" }),
    cudart: art(ar.cudart, `${srv.base}/${ar.cudartName}`, ar.cudartName, { platform: "linux-x64" }),
  };
  const f = countingFetch();
  const lines = [];
  const opts = { signal: new AbortController().signal, fetch: f, log: (l) => lines.push(l), artifacts };

  const rt = await installRuntime(store, "linux-x64", opts);

  for (const u of f.calls) assert.ok(u.startsWith(srv.base), `only the given artifacts are fetched (C5 opts.artifacts), not ${u}`);
  const llamaRoot = path.join(store, "runtimes", sha256(ar.llama));
  const cudartRoot = path.join(store, "runtimes", sha256(ar.cudart));
  assert.ok(path.isAbsolute(rt.exe) && fs.existsSync(rt.exe), `exe is an existing absolute path: ${rt.exe}`);
  assert.strictEqual(path.basename(rt.exe), LLAMA_CPP_RELEASE.builds["linux-x64"].exe);
  assert.ok(rt.exe.startsWith(llamaRoot + path.sep), "the server comes from the llama archive's own folder");
  assert.ok(fs.existsSync(cudartRoot), "cudart has its own folder");
  assert.ok(Array.isArray(rt.libDirs) && rt.libDirs.length >= 1);
  for (const d of rt.libDirs) assert.ok(path.isAbsolute(d) && fs.existsSync(d), `libDir exists: ${d}`);
  assert.ok(
    rt.libDirs.some((d) => fs.existsSync(path.join(d, "libcudart.so.12"))),
    "a libDir holds libcudart (inside the archive's top-level folder, review-m1a DEFECT 1)",
  );
  const leftovers = fs.readdirSync(path.join(store, "runtimes")).filter((n) => n.endsWith(".partial"));
  assert.deepStrictEqual(leftovers, [], "no <dir>.partial survives a finished extract");
  assert.ok(storeLines(lines).length >= 3, `downloads, verifies and extracts write [store] lines; got ${JSON.stringify(lines)}`);

  const before = srv.requests.length;
  const again = await installRuntime(store, "linux-x64", { ...opts, fetch: countingFetch() });
  assert.strictEqual(srv.requests.length, before, "an installed runtime is not downloaded again");
  assert.strictEqual(again.exe, rt.exe);
});

test("installRuntime: an archive with a '../' member is REFUSED and nothing is written outside the target [m2-surface store: 'reject archives with absolute or .. member paths — list with tar -tzf first']", async (t) => {
  const installRuntime = need("store", "installRuntime");
  const store = tmpDir(t);
  // `../escape.txt` relative to the extract dir; built with -P so tar keeps it.
  const build = tmpDir(t, "evil");
  fs.mkdirSync(path.join(build, "src", "llama-t1"), { recursive: true });
  fs.writeFileSync(path.join(build, "src", "llama-t1", "llama-server"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(build, "escape.txt"), "escaped");
  const tgz = path.join(build, "llama-evil.tar.gz");
  execFileSync("tar", ["-czPf", tgz, "llama-t1", "../escape.txt"], { cwd: path.join(build, "src"), stdio: "ignore" });
  assert.ok(execFileSync("tar", ["-tzf", tgz]).toString().includes("../escape.txt"), "fixture: the archive really carries a ../ member");
  const good = buildRuntimeArchives(t);
  const evil = fs.readFileSync(tgz);
  const srv = await serveFiles(t, { "llama-evil.tar.gz": evil, [good.cudartName]: good.cudart });
  const artifacts = {
    archive: art(evil, `${srv.base}/llama-evil.tar.gz`, "llama-evil.tar.gz", { platform: "linux-x64" }),
    cudart: art(good.cudart, `${srv.base}/${good.cudartName}`, good.cudartName, { platform: "linux-x64" }),
  };

  await assert.rejects(installRuntime(store, "linux-x64", { signal: new AbortController().signal, artifacts }), "a ../ member is refused");

  const escaped = walk(store).filter((p) => path.basename(p) === "escape.txt");
  assert.deepStrictEqual(escaped, [], "escape.txt was written nowhere in the store");
  assert.ok(!fs.existsSync(path.join(store, "runtimes", "escape.txt")) && !fs.existsSync(path.join(store, "escape.txt")));
  assert.ok(!fs.existsSync(path.join(store, "runtimes", sha256(evil))), "no runtime folder for the refused archive");
});

test("installRuntime: an archive with an ABSOLUTE member is refused and the absolute path is never written [m2-surface store: 'reject archives with absolute ... member paths']", async (t) => {
  const installRuntime = need("store", "installRuntime");
  const store = tmpDir(t);
  const build = tmpDir(t, "abs");
  const victimDir = tmpDir(t, "victim");
  const victim = path.join(victimDir, "planted.txt");
  fs.mkdirSync(path.join(build, "src", "llama-t1"), { recursive: true });
  fs.writeFileSync(path.join(build, "src", "llama-t1", "llama-server"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(victim, "planted");
  const tgz = path.join(build, "llama-abs.tar.gz");
  execFileSync("tar", ["-czPf", tgz, "llama-t1", victim], { cwd: path.join(build, "src"), stdio: "ignore" });
  assert.ok(execFileSync("tar", ["-tzf", tgz], { stdio: ["ignore", "pipe", "ignore"] }).toString().includes(victim), "fixture: the archive carries an absolute member");
  fs.rmSync(victim);
  const good = buildRuntimeArchives(t);
  const evil = fs.readFileSync(tgz);
  const srv = await serveFiles(t, { "llama-abs.tar.gz": evil, [good.cudartName]: good.cudart });
  const artifacts = {
    archive: art(evil, `${srv.base}/llama-abs.tar.gz`, "llama-abs.tar.gz", { platform: "linux-x64" }),
    cudart: art(good.cudart, `${srv.base}/${good.cudartName}`, good.cudartName, { platform: "linux-x64" }),
  };

  await assert.rejects(installRuntime(store, "linux-x64", { signal: new AbortController().signal, artifacts }), "an absolute member is refused");

  assert.ok(!fs.existsSync(victim), "the absolute path was never written");
  assert.ok(!walk(store).some((p) => path.basename(p) === "planted.txt"), "nor was it written anywhere in the store");
  assert.ok(!fs.existsSync(path.join(store, "runtimes", sha256(evil))));
});

// ===========================================================================
// store.ts — installFim (C3)
// ===========================================================================

function withEnv(t, vars) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

// Points the store's own FIM_ROW (the same module instance the store imports) at
// a small test artifact for one row; restored after. The real pin is a 986 MB blob.
function withTestFim(t, a) {
  const R = need("store", "STORE_FIM_ROW");
  const keys = ["artifact", "sha256", "sizeBytes", "registryBlobUrl"];
  const saved = Object.fromEntries(keys.map((k) => [k, R[k]]));
  assert.ok(!Object.isFrozen(R), "fixture: FIM_ROW can be pointed at a test artifact");
  Object.assign(R, { artifact: a, sha256: a.sha256, sizeBytes: a.sizeBytes, registryBlobUrl: a.url });
  t.after(() => Object.assign(R, saved));
}

function snapshot(p) {
  const st = fs.statSync(p);
  return { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, mode: st.mode, sha: sha256(fs.readFileSync(p)) };
}

async function fimFixture(t, { blob = "opts-dir", content } = {}) {
  const installFim = need("store", "installFim");
  const objectPath = need("store", "objectPath");
  const store = tmpDir(t);
  const home = tmpDir(t, "home");
  const models = tmpDir(t, "ollama");
  const buf = bytes(64_000, 41);
  const srv = await startServer(t, serveBytes(buf));
  const R = need("store", "STORE_FIM_ROW");
  const a = { url: `${srv.base}/v2/library/qwen2.5-coder/blobs/sha256:test`, sizeBytes: buf.length, sha256: sha256(buf), file: R.file || "fim.gguf" };
  withTestFim(t, a);
  let source;
  // Never the developer's real ~/.ollama or OLLAMA_MODELS.
  withEnv(t, { OLLAMA_MODELS: undefined, HOME: home });
  if (blob === "opts-dir") {
    source = path.join(models, "blobs", `sha256-${a.sha256}`);
  } else if (blob === "home") {
    source = path.join(home, ".ollama", "models", "blobs", `sha256-${a.sha256}`);
  }
  if (source) {
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, content ? content(buf) : buf);
    const old = new Date(Date.now() - 86_400_000);
    fs.utimesSync(source, old, old);
  }
  const f = countingFetch();
  const lines = [];
  const opts = { signal: new AbortController().signal, fetch: f, log: (l) => lines.push(l), artifact: a, ...(blob === "home" ? {} : { ollamaModelsDir: models }) };
  return { installFim, objectPath, store, buf, srv, a, source, f, lines, opts };
}

for (const where of ["opts-dir", "home"]) {
  test(`installFim: a verified local Ollama blob (${where === "home" ? "~/.ollama/models default" : "opts.ollamaModelsDir"}) is linked or copied into the store with ZERO requests; the source is never moved or modified [m2-surface C3, C7]`, async (t) => {
    const x = await fimFixture(t, { blob: where });
    const before = snapshot(x.source);

    const got = await x.installFim(x.store, x.opts);

    const obj = x.objectPath(x.store, x.a.sha256);
    assert.strictEqual(x.srv.requests.length, 0, "no request: the local blob verified");
    assert.strictEqual(x.f.calls.length, 0, "fetch never called");
    assert.ok(fs.existsSync(obj) && sha256(fs.readFileSync(obj)) === x.a.sha256, "the store holds the verified FIM object");
    if (typeof got === "string") assert.ok(fs.existsSync(got), `the returned path exists: ${got}`);
    assert.ok(fs.existsSync(x.source), "the Ollama blob was not moved");
    assert.deepStrictEqual(snapshot(x.source), before, "the Ollama blob's inode, mtime, size, mode and bytes are unchanged");
    assert.ok(storeLines(x.lines).length >= 1, `the reuse writes a [store] line: ${JSON.stringify(x.lines)}`);
  });
}

test("installFim: a corrupt local blob falls back to a download and is left exactly as it was [m2-surface C3 'otherwise it downloads the artifact']", async (t) => {
  const x = await fimFixture(t, { content: (buf) => Buffer.from(buf).fill(9, 1000, 2000) });
  const before = snapshot(x.source);

  await x.installFim(x.store, x.opts);

  const obj = x.objectPath(x.store, x.a.sha256);
  assert.strictEqual(x.srv.requests.length, 1, "one download from the artifact URL");
  assert.ok(sha256(fs.readFileSync(obj)) === x.a.sha256, "the store holds the pinned bytes");
  assert.ok(fs.existsSync(x.source), "the corrupt Ollama blob is not deleted");
  assert.deepStrictEqual(snapshot(x.source), before, "nor modified (not repaired in place, not hard-linked to the new object)");
  assert.notStrictEqual(fs.statSync(obj).ino, before.ino, "the store object is not the Ollama blob's inode");
});

test("installFim: no local blob → downloads the artifact [m2-surface C3]", async (t) => {
  const x = await fimFixture(t, { blob: "none" });
  await x.installFim(x.store, x.opts);
  assert.strictEqual(x.srv.requests.length, 1);
  assert.strictEqual(sha256(fs.readFileSync(x.objectPath(x.store, x.a.sha256))), x.a.sha256);
});

test("catalogue: FIM_ROW.file and FIM_ROW.artifact pin the registry blob [m2-surface C3]", () => {
  assert.strictEqual(FIM_ROW.file, "qwen2.5-coder-1.5b-base-q4_k_m.gguf");
  const a = FIM_ROW.artifact;
  assert.ok(a, "FIM_ROW.artifact exists");
  assert.strictEqual(a.url, FIM_ROW.registryBlobUrl);
  assert.strictEqual(a.sizeBytes, 986_048_512);
  assert.strictEqual(a.sha256, "6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e");
  assert.strictEqual(a.file, FIM_ROW.file);
});

// A minimal ustar writer, for members the system tar will not create (a
// mode-000 directory).
function tarEntry(name, { type = "0", mode = 0o644, data = Buffer.alloc(0) } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write(mode.toString(8).padStart(7, "0") + "\0", 100);
  h.write("0001750\0", 108);
  h.write("0001750\0", 116);
  h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
  h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

// Records every child the store spawns; onSpawn(cmd, args, child) may act on it.
function spyChildren(t, onSpawn) {
  const children = [];
  const restore = [];
  for (const name of ["spawn", "execFile"]) {
    const orig = childProcess[name];
    childProcess[name] = function (cmd, args, ...rest) {
      const child = orig.call(this, cmd, args, ...rest);
      const argv = Array.isArray(args) ? args.map(String) : [];
      children.push({ cmd: String(cmd), args: argv, child });
      if (onSpawn) onSpawn(String(cmd), argv, child);
      return child;
    };
    restore.push(() => (childProcess[name] = orig));
  }
  t.after(() => restore.forEach((r) => r()));
  return children;
}
const isTar = (cmd) => /(^|[\\/])(bsd)?tar(\.exe)?$/.test(cmd);
const isExtract = (args) => args.some((a) => /^-[a-zA-Z]*x/.test(a) || a === "--extract");

test("installRuntime: abort while tar extracts KILLS tar, throws AbortError, leaves no runtime folder, and releases the lock (a retry installs) [m2-surface C10 'tar spawn — killed on abort']", async (t) => {
  const installRuntime = need("store", "installRuntime");
  const store = tmpDir(t);
  const work = tmpDir(t, "big");
  const src = path.join(work, "src");
  fs.mkdirSync(path.join(src, "llama-big"), { recursive: true });
  fs.writeFileSync(path.join(src, "llama-big", "llama-server"), "#!/bin/sh\n", { mode: 0o755 });
  const fd = fs.openSync(path.join(src, "llama-big", "weights.bin"), "w");
  const chunk = Buffer.alloc(16 * 1024 * 1024);
  for (let i = 0; i < 24; i++) fs.writeSync(fd, chunk); // 384 MiB: extraction takes long enough to abort
  fs.closeSync(fd);
  const tgz = path.join(work, "llama-big.tar.gz");
  execFileSync("tar", ["-czf", tgz, "-C", src, "llama-big"], { stdio: "ignore" });
  fs.rmSync(src, { recursive: true });
  const big = fs.readFileSync(tgz);
  const bigSha = sha256(big);
  const good = buildRuntimeArchives(t);
  const srv = await serveFiles(t, { "llama-big.tar.gz": big, [good.cudartName]: good.cudart });
  const artifacts = {
    archive: art(big, `${srv.base}/llama-big.tar.gz`, "llama-big.tar.gz", { platform: "linux-x64" }),
    cudart: art(good.cudart, `${srv.base}/${good.cudartName}`, good.cudartName, { platform: "linux-x64" }),
  };
  const ac = new AbortController();
  const children = spyChildren(t, (cmd, args) => {
    if (isTar(cmd) && isExtract(args) && args.join(" ").includes(bigSha)) setTimeout(() => ac.abort(), 40);
  });

  let caught;
  await installRuntime(store, "linux-x64", { signal: ac.signal, artifacts }).catch((e) => (caught = e));

  const extracts = children.filter((c) => isTar(c.cmd) && isExtract(c.args) && c.args.join(" ").includes(bigSha));
  assert.ok(extracts.length >= 1, `the big archive was extracted with the system tar: ${JSON.stringify(children.map((c) => [c.cmd, ...c.args]))}`);
  assert.ok(caught, "installRuntime rejects on abort");
  assert.ok(caught.name === "AbortError" || /abort/i.test(caught.message), `AbortError, got ${caught.name}: ${caught.message}`);
  for (const { child } of extracts) {
    if (child.exitCode === null && child.signalCode === null) await withTimeout(new Promise((r) => child.once("exit", r)), 3_000, "tar exits");
    assert.ok(child.signalCode !== null, `tar was killed, not left to finish (exit ${child.exitCode}, signal ${child.signalCode})`);
  }
  assert.ok(!fs.existsSync(path.join(store, "runtimes", bigSha)), "no runtime folder from an aborted extract");
  const heldLocks = walk(store).filter((p) => {
    try {
      const txt = fs.statSync(p).isFile() && fs.statSync(p).size < 4096 ? fs.readFileSync(p, "utf8") : "";
      return lockShaped(txt) && JSON.parse(txt).pid === process.pid;
    } catch {
      return false;
    }
  });
  assert.deepStrictEqual(heldLocks, [], "C10: the install lock is released on abort");

  const rt = await withTimeout(installRuntime(store, "linux-x64", { signal: new AbortController().signal, artifacts }), 60_000, "retry after abort");
  assert.ok(fs.existsSync(rt.exe), "a retry after the abort installs (nothing was left locked)");
});

test("installRuntime: an archive with a directory that cannot be read after extraction is refused (fail closed) [m2-surface C10 'extractArchive refuses ... any directory cannot be read']", async (t) => {
  const installRuntime = need("store", "installRuntime");
  const store = tmpDir(t);
  const work = tmpDir(t, "locked");
  const tar = Buffer.concat([
    tarEntry("llama-t1/", { type: "5", mode: 0o755 }),
    tarEntry("llama-t1/llama-server", { mode: 0o755, data: Buffer.from("#!/bin/sh\n") }),
    tarEntry("llama-t1/locked/", { type: "5", mode: 0o000 }),
    tarEntry("llama-t1/locked/libggml-cuda.so", { mode: 0o644, data: Buffer.from("x") }),
    Buffer.alloc(1024),
  ]);
  const tgz = zlib.gzipSync(tar);
  fs.writeFileSync(path.join(work, "locked.tar.gz"), tgz);
  const listing = execFileSync("tar", ["-tvzf", path.join(work, "locked.tar.gz")]).toString();
  assert.ok(/d---------.*llama-t1\/locked\//.test(listing), `fixture: the archive carries a mode-000 directory:\n${listing}`);
  const good = buildRuntimeArchives(t);
  const srv = await serveFiles(t, { "locked.tar.gz": tgz, [good.cudartName]: good.cudart });
  const artifacts = {
    archive: art(tgz, `${srv.base}/locked.tar.gz`, "locked.tar.gz", { platform: "linux-x64" }),
    cudart: art(good.cudart, `${srv.base}/${good.cudartName}`, good.cudartName, { platform: "linux-x64" }),
  };

  await assert.rejects(installRuntime(store, "linux-x64", { signal: new AbortController().signal, artifacts }), "an unreadable directory fails the extract");
  assert.ok(!fs.existsSync(path.join(store, "runtimes", sha256(tgz))), "no runtime folder is published for it");
});

// ===========================================================================
// launch.ts
// ===========================================================================

const RUNTIME = {
  exe: "/store/runtimes/aaaa/llama-b13435/llama-server",
  libDirs: ["/store/runtimes/aaaa/llama-b13435", "/store/runtimes/bbbb/cudart-llama-b13435-bin-ubuntu-cuda-12.8-x64"],
};
const MODEL_FLAGS = new Set(["-m", "--spec-draft-model"]);
function filesFor(row) {
  return Object.fromEntries(row.artifacts.filter((a) => !a.platform).map((a) => [a.file, `/store/objects/${a.sha256}`]));
}
function expectedArgs(base, files, port) {
  return [...base.map((v, i) => (i > 0 && MODEL_FLAGS.has(base[i - 1]) ? files[v] : v)), ...loopbackArgs(port)];
}

function withLdPath(t, value) {
  const had = Object.prototype.hasOwnProperty.call(process.env, "LD_LIBRARY_PATH");
  const prev = process.env.LD_LIBRARY_PATH;
  if (value === undefined) delete process.env.LD_LIBRARY_PATH;
  else process.env.LD_LIBRARY_PATH = value;
  t.after(() => {
    if (had) process.env.LD_LIBRARY_PATH = prev;
    else delete process.env.LD_LIBRARY_PATH;
  });
}

for (const row of [GEMMA, QWEN38]) {
  for (const autocomplete of [false, true]) {
    test(`buildGenLaunch(${row.id}, autocomplete=${autocomplete}): the row's ${autocomplete ? "fim.launch" : "launch"} with absolute model paths, then loopbackArgs(port) [m2-surface launch: 'Gen args']`, (t) => {
      const buildGenLaunch = need("launch", "buildGenLaunch");
      withLdPath(t, undefined);
      const files = filesFor(row);
      const port = 41234;

      const spec = buildGenLaunch(row, autocomplete, files, RUNTIME, port);

      const base = autocomplete ? row.fim.launch : row.launch;
      assert.strictEqual(spec.exe, RUNTIME.exe, "exe is the runtime's llama-server");
      assert.deepStrictEqual(spec.args, expectedArgs(base, files, port));
      for (let i = 0; i < spec.args.length - 1; i++) {
        if (MODEL_FLAGS.has(spec.args[i])) assert.ok(path.isAbsolute(spec.args[i + 1]), `${spec.args[i]} ${spec.args[i + 1]} is absolute`);
      }
      for (const flag of ["-ngl", "-c", "-np"]) assert.ok(spec.args.includes(flag), `every launch passes ${flag} (Invariant 5)`);
      assert.deepStrictEqual(spec.args.slice(-4), ["--host", "127.0.0.1", "--port", String(port)], "binds loopback (Invariant 4)");
      if (autocomplete && row === GEMMA) assert.ok(spec.args.includes("-ncmoe"), "Gemma's FIM variant carries -ncmoe");
      if (autocomplete && row === QWEN38) assert.strictEqual(spec.args[spec.args.indexOf("-c") + 1], "8192", "Qwen3.8's FIM variant runs at 8K");
      assert.strictEqual(spec.env.LD_LIBRARY_PATH, RUNTIME.libDirs.join(":"), "LD_LIBRARY_PATH carries every runtime libDir");
    });
  }
}

test("buildGenLaunch: LD_LIBRARY_PATH is the runtime libDirs PREPENDED to an existing one [m2-surface launch: 'env: LD_LIBRARY_PATH']", (t) => {
  const buildGenLaunch = need("launch", "buildGenLaunch");
  withLdPath(t, "/opt/existing/lib");
  const spec = buildGenLaunch(GEMMA, false, filesFor(GEMMA), RUNTIME, 5000);
  assert.strictEqual(spec.env.LD_LIBRARY_PATH, [...RUNTIME.libDirs, "/opt/existing/lib"].join(":"));
});

test("buildFimLaunch: FIM_ROW.launch with the absolute FIM model path, then loopbackArgs(port) [m2-surface launch: 'FIM args']", (t) => {
  const buildFimLaunch = need("launch", "buildFimLaunch");
  withLdPath(t, undefined);
  const fimFile = FIM_ROW.launch[FIM_ROW.launch.indexOf("-m") + 1];
  const abs = `/store/objects/${FIM_ROW.sha256}`;
  // The contract keys `files` by "artifact file"; FIM_ROW has no `file` field, so
  // the same path is offered under each name it could be keyed by.
  const files = { [fimFile]: abs, [FIM_ROW.sha256]: abs, [FIM_ROW.id]: abs, ...(FIM_ROW.file ? { [FIM_ROW.file]: abs } : {}) };
  const port = 41999;

  const spec = buildFimLaunch(files, RUNTIME, port);

  const expected = [...FIM_ROW.launch.map((v, i) => (i > 0 && FIM_ROW.launch[i - 1] === "-m" ? abs : v)), ...loopbackArgs(port)];
  assert.strictEqual(spec.exe, RUNTIME.exe);
  assert.deepStrictEqual(spec.args, expected);
  assert.strictEqual(spec.env.LD_LIBRARY_PATH, RUNTIME.libDirs.join(":"));
});

// ===========================================================================
// verify.ts — parsers and floor
// ===========================================================================

const LIST_DEVICES_CUDA = [
  "ggml_cuda_init: found 1 CUDA devices (Total VRAM: 16303 MiB):",
  "  Device 0: NVIDIA GeForce RTX 5080, compute capability 12.0, VMM: yes, VRAM: 16303 MiB",
  "load_backend: loaded CUDA backend from /store/runtimes/aaaa/llama-b13435/libggml-cuda.so",
  "load_backend: loaded CPU backend from /store/runtimes/aaaa/llama-b13435/libggml-cpu-zen4.so",
  "Available devices:",
  "  CUDA0: NVIDIA GeForce RTX 5080 (16303 MiB, 15800 MiB free)",
  "",
].join("\n");

test("parseListDevices: the CUDA0 line → one device with id, name and total MiB; the 'Device 0:' init line is not a second device [m2-surface verify: parseListDevices]", () => {
  const parseListDevices = need("verify", "parseListDevices");
  assert.deepStrictEqual(parseListDevices(LIST_DEVICES_CUDA), [{ id: "CUDA0", name: "NVIDIA GeForce RTX 5080", totalMiB: 16303 }]);
  const two = LIST_DEVICES_CUDA + "  CUDA1: NVIDIA GeForce RTX 4090 (24564 MiB, 24000 MiB free)\n";
  assert.deepStrictEqual(
    parseListDevices(two).map((d) => d.id),
    ["CUDA0", "CUDA1"],
  );
  assert.deepStrictEqual(parseListDevices(LIST_DEVICES_CUDA.replace(/\n/g, "\r\n"))[0].id, "CUDA0", "CRLF output parses");
});

test("parseListDevices: '(none)', the no-device init error, empty and garbage → [] [m2-surface verify: '\"(none)\" / no CUDA lines → []']", () => {
  const parseListDevices = need("verify", "parseListDevices");
  assert.deepStrictEqual(parseListDevices("Available devices: (none)\n"), [], "cudart missing (runtime-distribution.md)");
  assert.deepStrictEqual(parseListDevices("Available devices:\n  (none)\n"), []);
  assert.deepStrictEqual(
    parseListDevices("E ggml_cuda_init: failed to initialize CUDA: no CUDA-capable device is detected\nAvailable devices: (none)\n"),
    [],
    "cudart present, no device",
  );
  assert.deepStrictEqual(parseListDevices(""), []);
  assert.deepStrictEqual(parseListDevices("\u0000\u0007 segfault ??? CUDA0\n:::"), [], "garbage");
});

test("parseComputeApps: 'pid, used' rows parse; [N/A] rows are skipped; CRLF and blank lines tolerated [m2-surface verify: parseComputeApps]", () => {
  const parseComputeApps = need("verify", "parseComputeApps");
  assert.deepStrictEqual(parseComputeApps("4242, 14012\n5150, 1360\n"), [
    { pid: 4242, usedMiB: 14012 },
    { pid: 5150, usedMiB: 1360 },
  ]);
  assert.deepStrictEqual(parseComputeApps("4242, [N/A]\r\n5150, 1360\r\n\r\n"), [{ pid: 5150, usedMiB: 1360 }]);
  assert.deepStrictEqual(parseComputeApps(""), []);
  assert.deepStrictEqual(parseComputeApps("No running processes found\n"), []);
});

test("tokSFloor: 2 × cpuOnlyTokS (Gemma 42, Qwen3.8 18.6); undefined when unmeasured [m2-surface verify: tokSFloor; live/m2-cpuonly]", () => {
  const tokSFloor = need("verify", "tokSFloor");
  assert.ok(Math.abs(tokSFloor({ ...GEMMA, cpuOnlyTokS: 21.0 }) - 42) < 1e-9);
  assert.ok(Math.abs(tokSFloor({ ...QWEN38, cpuOnlyTokS: 9.3 }) - 18.6) < 1e-9);
  const { cpuOnlyTokS, ...unmeasured } = GEMMA;
  assert.strictEqual(tokSFloor(unmeasured), undefined);
  assert.ok(Math.abs(tokSFloor(GEMMA) - 42) < 1e-9, "the shipped Gemma row's floor is 42");
  assert.ok(Math.abs(tokSFloor(QWEN38) - 18.6) < 1e-9, "the shipped Qwen3.8 row's floor is 18.6");
});

// ===========================================================================
// verify.ts — verifySetup
// ===========================================================================

// A fake llama-server. health: "ok" | "loading" | "missing". Generation streams
// (or returns) `tokens` tokens at `tokPerSec`, consistent in wall time, usage
// and llama-server's `timings`, however the client chooses to measure.
// `plan` (C11 rows) gives each chat request its own { tokens, tokPerSec,
// timingsTokS?, noTimings? }; the last entry repeats.
async function startLlama(t, { health = "ok", tokens = 32, tokPerSec = 500, timeline, chat = "full", infill = "full", plan } = {}) {
  let chatN = 0;
  return startServer(t, async (req, res, rec) => {
    if (timeline) timeline.push(`${req.method} ${req.url.split("?")[0]}`);
    const url = req.url.split("?")[0];
    if (url === "/health") {
      if (health === "ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
      } else if (health === "loading") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: 503, message: "Loading model", type: "unavailable_error" } }));
      } else {
        res.writeHead(404);
        res.end("not found");
      }
      return;
    }
    if (url === "/v1/models" || url === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "gemma4-26b", object: "model" }] }));
      return;
    }
    let gap = 1000 / tokPerSec;
    let timings = { predicted_n: tokens, predicted_ms: (tokens - 1) * gap, predicted_per_second: tokPerSec, prompt_n: 12, prompt_ms: 5 };
    if (url === "/v1/chat/completions") {
      const body = rec.body || {};
      let nTok = tokens;
      if (plan) {
        const step = plan[Math.min(chatN, plan.length - 1)];
        nTok = step.tokens;
        gap = 1000 / step.tokPerSec;
        const reported = step.timingsTokS !== undefined ? step.timingsTokS : step.tokPerSec;
        timings = step.noTimings ? undefined : { predicted_n: nTok, predicted_ms: ((nTok - 1) * 1000) / reported, predicted_per_second: reported, prompt_n: 12, prompt_ms: 5 };
      }
      chatN++;
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (let i = 0; i < nTok; i++) {
          if (i > 0) await sleep(gap);
          res.write(`data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "x" }, finish_reason: null }] })}\n\n`);
        }
        if (chat === "cut") {
          res.destroy(); // the server never ends the stream itself
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { completion_tokens: nTok, prompt_tokens: 12, total_tokens: nTok + 12 },
            timings,
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      await sleep((nTok - 1) * gap);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "x".repeat(nTok) }, finish_reason: "stop" }],
          usage: { completion_tokens: nTok, prompt_tokens: 12, total_tokens: nTok + 12 },
          timings,
        }),
      );
      return;
    }
    if (url === "/infill") {
      const body = rec.body || {};
      if (body.stream === false) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ content: "a + b", stop: true, timings }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (infill === "empty") {
        res.end(`data: ${JSON.stringify({ content: "", stop: true, timings })}\n\n`);
        return;
      }
      res.write(`data: ${JSON.stringify({ content: "a + b", stop: false })}\n\n`);
      if (infill === "cut") {
        await sleep(20);
        res.destroy();
        return;
      }
      res.end(`data: ${JSON.stringify({ content: "", stop: true, timings })}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

const GEN_PID = 70707;
const VERIFY_ROW = { ...GEMMA, cpuOnlyTokS: 21.0, weightMiB: GEMMA.weightMiB ?? 12067 };

function fakeRun({ devices = LIST_DEVICES_CUDA, apps, timeline } = {}) {
  const calls = [];
  const run = async (command, args = []) => {
    const argv = Array.isArray(args) ? args : [];
    calls.push({ command: String(command), args: argv });
    let stdout = "";
    if (argv.includes("--list-devices") || String(command).includes("--list-devices")) {
      if (timeline) timeline.push("list-devices");
      stdout = devices;
    } else if (String(command).includes("nvidia-smi")) {
      if (timeline) timeline.push("nvidia-smi");
      stdout = apps !== undefined ? apps : `${GEN_PID}, ${VERIFY_ROW.weightMiB + 800}\n5150, 1360\n`;
    }
    return { stdout, stderr: "", exitCode: 0, code: 0 };
  };
  run.calls = calls;
  return run;
}

// C5: input { platformKey, genPid, genBase, fimBase?, row, autocomplete, exe, env },
// deps { runCommand, fetch, now, readyTimeoutMs? }; C7 puts `log` in the input.
async function runVerify(t, { row = VERIFY_ROW, autocomplete = false, run, gen, fim, lines, readyTimeoutMs, fetchFn } = {}) {
  const verifySetup = need("verify", "verifySetup");
  const log = (l) => lines.push(l);
  const input = {
    platformKey: "linux-x64",
    genPid: GEN_PID,
    genBase: gen.base,
    ...(fim ? { fimBase: fim.base } : {}),
    row,
    autocomplete,
    exe: RUNTIME.exe,
    env: { LD_LIBRARY_PATH: RUNTIME.libDirs.join(":") },
    log,
  };
  const deps = { runCommand: run, fetch: fetchFn || countingFetch(), now: () => Date.now(), ...(readyTimeoutMs !== undefined ? { readyTimeoutMs } : {}) };
  return withTimeout(verifySetup(input, deps), 25_000, "verifySetup");
}

const chatRequests = (srv) => srv.requests.filter((r) => r.url.startsWith("/v1/chat/completions"));

test("verifySetup: fast GPU, autocomplete off → ok; stages run devices → residency → /health → generation; a 16-token warm-up, then ONE measured 128-token request [m2-surface verify (a)(b)(c), Invariant 5; C11]", async (t) => {
  const timeline = [];
  const gen = await startLlama(t, { tokens: 32, tokPerSec: 500, timeline });
  const run = fakeRun({ timeline });
  const lines = [];

  const r = await runVerify(t, { run, gen, lines });

  assert.strictEqual(r.ok, true, `ok, got ${JSON.stringify(r)}`);
  assert.ok(typeof r.tokS === "number" && r.tokS >= 42, `tokS measured and above the floor: ${r.tokS}`);
  assert.ok(!r.belowMeasured, "fast is not below the measured number");
  const ld = timeline.indexOf("list-devices");
  const smi = timeline.indexOf("nvidia-smi");
  const health = timeline.indexOf("GET /health");
  const chat = timeline.indexOf("POST /v1/chat/completions");
  assert.ok(ld >= 0 && smi >= 0 && health >= 0 && chat >= 0, `every stage ran: ${JSON.stringify(timeline)}`);
  assert.ok(ld < smi, `devices before residency: ${JSON.stringify(timeline)}`);
  assert.ok(health < chat, `readiness before generation: ${JSON.stringify(timeline)}`);
  const chats = chatRequests(gen);
  assert.strictEqual(chats.length, 2, `C11: a warm-up and ONE measured request, got ${chats.length}`);
  assert.strictEqual(chats[0].body.max_tokens, 16, "C11: the first chat request is the 16-token warm-up");
  const measured = chats[1].body;
  assert.strictEqual(measured.max_tokens, 128, "C11: the measured request is max_tokens 128");
  assert.strictEqual(measured.temperature, 0);
  assert.strictEqual(measured.reasoning_effort, "none", "C11: reasoning off");
  assert.strictEqual(measured.stream, true, "C11: the measured request is streamed");
  assert.ok(!gen.requests.some((q) => q.url.startsWith("/infill")), "no /infill when autocomplete is off");
  assert.ok(runtimeLines(lines).length >= 3, `one [runtime] line per decision (devices, residency, generation): ${JSON.stringify(lines)}`);
});

test("verifySetup: a slow (cold) first request and fast later ones → ok, no belowMeasured: the warm-up's timing is discarded [m2-surface C11; live J1 76.6 vs 288-307]", async (t) => {
  // Warm-up at 10 tok/s (below the floor 42), measured at 500 (above 0.8 x 375 = 300).
  const gen = await startLlama(t, { plan: [{ tokens: 16, tokPerSec: 10 }, { tokens: 64, tokPerSec: 500 }] });
  const r = await runVerify(t, { run: fakeRun(), gen, lines: [] });
  assert.strictEqual(chatRequests(gen).length, 2);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(!r.belowMeasured, `the cold warm-up does not flag belowMeasured: ${JSON.stringify(r)}`);
  assert.ok(r.tokS > 300, `tokS is the warm measurement: ${r.tokS}`);
});

test("verifySetup: the final chunk's timings.predicted_per_second is PREFERRED over client timing, and the [runtime] line names it [m2-surface C11]", async (t) => {
  // Wall clock says ~100 tok/s; the server's own timings say 350.
  const gen = await startLlama(t, { plan: [{ tokens: 16, tokPerSec: 500 }, { tokens: 48, tokPerSec: 100, timingsTokS: 350 }] });
  const lines = [];
  const r = await runVerify(t, { run: fakeRun(), gen, lines });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(Math.abs(r.tokS - 350) < 1e-6, `tokS is timings.predicted_per_second (350), got ${r.tokS}`);
  assert.ok(!r.belowMeasured, "350 is not below 0.8 x 375");
  assert.ok(runtimeLines(lines).some((l) => /timings|predicted_per_second/i.test(l)), `a [runtime] line names the server timings as the source: ${JSON.stringify(runtimeLines(lines))}`);
});

test("verifySetup: without timings, tok/s falls back to completion tokens / time after the first token [m2-surface C11]", async (t) => {
  // ~100 tok/s on the wall clock and no timings: above the floor, below 0.8 x 375.
  const gen = await startLlama(t, { plan: [{ tokens: 16, tokPerSec: 500, noTimings: true }, { tokens: 48, tokPerSec: 100, noTimings: true }] });
  const lines = [];
  const r = await runVerify(t, { run: fakeRun(), gen, lines });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.tokS > 60 && r.tokS < 150, `tokS is measured from the stream (~100), got ${r.tokS}`);
  assert.strictEqual(r.belowMeasured, true, "a measured ~100 tok/s is below 0.8 x 375");
  assert.ok(!runtimeLines(lines).some((l) => /predicted_per_second/i.test(l) && !/absent|missing|no /i.test(l)), "the source named is not the server timings");
});

test("verifySetup: no CUDA device → stage 'devices', reason 'running on CPU: no CUDA device', no generation [m2-surface verify (a)]", async (t) => {
  for (const devices of ["Available devices: (none)\n", "E ggml_cuda_init: failed to initialize CUDA: no CUDA-capable device is detected\nAvailable devices:\n  (none)\n"]) {
    const gen = await startLlama(t);
    const lines = [];
    const r = await runVerify(t, { run: fakeRun({ devices }), gen, lines });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.stage, "devices");
    // The quoted reason leads; detail after it is allowed (oracle's reading).
    assert.ok(String(r.reason).startsWith("running on CPU: no CUDA device"), `reason: ${r.reason}`);
    assert.strictEqual(chatRequests(gen).length, 0, "never proceeds to generation");
    assert.ok(runtimeLines(lines).length >= 1, "the decision writes a [runtime] line");
  }
});

test("verifySetup: the gen pid absent from compute-apps (or holding less than weightMiB) → stage 'residency', reason 'spilled or not on the GPU' [m2-surface verify (b)]", async (t) => {
  for (const apps of ["5150, 1360\n", `${GEN_PID}, [N/A]\n`, `${GEN_PID}, ${VERIFY_ROW.weightMiB - 2000}\n`]) {
    const gen = await startLlama(t);
    const lines = [];
    const r = await runVerify(t, { run: fakeRun({ apps }), gen, lines });
    assert.strictEqual(r.ok, false, `apps=${JSON.stringify(apps)}`);
    assert.strictEqual(r.stage, "residency", `apps=${JSON.stringify(apps)}`);
    if (!apps.includes(String(VERIFY_ROW.weightMiB - 2000))) assert.ok(String(r.reason).startsWith("spilled or not on the GPU"), `reason: ${r.reason}`);
    assert.ok(runtimeLines(lines).length >= 1);
  }
});

for (const [label, health] of [
  ["/health 503 'Loading model'", "loading"],
  ["/v1/models answers but /health does not (models-only is NEVER readiness)", "missing"],
]) {
  test(`verifySetup: ${label} → stage 'readiness' after readyTimeoutMs, never proceeds to generation [m2-surface 'Readiness before (c)'; C4]`, async (t) => {
    const gen = await startLlama(t, { health });
    const lines = [];
    const t0 = Date.now();
    const r = await runVerify(t, { run: fakeRun(), gen, lines, readyTimeoutMs: 600 });
    const took = Date.now() - t0;
    assert.strictEqual(r.ok, false, JSON.stringify(r));
    assert.strictEqual(r.stage, "readiness");
    assert.ok(String(r.reason).startsWith("the server did not become ready in"), `C4/C6 reason: ${r.reason}`);
    assert.ok(took >= 500, `it waited for readyTimeoutMs (600 ms) before giving up, took ${took} ms`);
    assert.ok(took < 10_000, `the injected readyTimeoutMs bounds the wait, took ${took} ms`);
    assert.ok(gen.requests.filter((q) => q.url.startsWith("/health")).length >= 1, "it asked /health");
    assert.strictEqual(chatRequests(gen).length, 0, "no generation request before /health says ok");
    assert.ok(runtimeLines(lines).length >= 1, "the readiness decision writes a [runtime] line");
  });
}

test("verifySetup: tok/s below 2 × cpuOnlyTokS → not ok, stage 'speed' [m2-surface verify (c), Invariant 5; live/m2-cpuonly floor 42]", async (t) => {
  const gen = await startLlama(t, { tokens: 16, tokPerSec: 20 });
  const lines = [];
  const r = await runVerify(t, { run: fakeRun(), gen, lines });
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.stage, "speed");
  assert.ok(typeof r.tokS === "number" && r.tokS < 42, `the measured tok/s is reported: ${r.tokS}`);
  assert.ok(runtimeLines(lines).length >= 1);
});

test("verifySetup: above the floor but below 0.8 × the row's measured tok/s → ok with belowMeasured [m2-surface verify: belowMeasured]", async (t) => {
  // Gemma no-FIM measured 375: 0.8 x 375 = 300 > 100 > 42.
  const gen = await startLlama(t, { tokens: 16, tokPerSec: 100 });
  const r = await runVerify(t, { run: fakeRun(), gen, lines: [] });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.belowMeasured, true);
  assert.ok(r.tokS > 42 && r.tokS < 300, `tokS ${r.tokS}`);
});

test("verifySetup: autocomplete on → one real /infill request to the FIM server succeeds; ok [m2-surface verify (c) 'with autocomplete, one real /infill request succeeds']", async (t) => {
  const gen = await startLlama(t, { tokens: 32, tokPerSec: 500 });
  const fim = await startLlama(t);
  const lines = [];
  const r = await runVerify(t, { autocomplete: true, run: fakeRun(), gen, fim, lines });
  const infills = [...fim.requests, ...gen.requests].filter((q) => q.url.startsWith("/infill"));
  assert.ok(infills.length >= 1, "an /infill request was made");
  assert.ok(fim.requests.some((q) => q.url.startsWith("/infill")), "the /infill went to the FIM server");
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.fimMs === undefined || (typeof r.fimMs === "number" && r.fimMs >= 0));
});

test("verifySetup: a chat stream the server never finishes → not ok, stage 'generation' [m2-surface C9]", async (t) => {
  const gen = await startLlama(t, { tokens: 32, tokPerSec: 500, chat: "cut" });
  const r = await runVerify(t, { run: fakeRun(), gen, lines: [] });
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.stage, "generation");
});

for (const infill of ["empty", "cut"]) {
  test(`verifySetup: autocomplete on and an ${infill === "empty" ? "EMPTY" : "INCOMPLETE"} /infill → not ok, stage 'fim' [m2-surface C9]`, async (t) => {
    const gen = await startLlama(t, { tokens: 32, tokPerSec: 500 });
    const fim = await startLlama(t, { infill });
    const r = await runVerify(t, { autocomplete: true, run: fakeRun(), gen, fim, lines: [] });
    assert.ok(fim.requests.some((q) => q.url.startsWith("/infill")), "the /infill was tried");
    assert.strictEqual(r.ok, false, JSON.stringify(r));
    assert.strictEqual(r.stage, "fim");
  });
}

test("verifySetup: a non-loopback genBase or fimBase is refused with ZERO requests [m2-surface C10 'gates genBase/fimBase with isLocalOpenAiBase'; Invariant 4]", async (t) => {
  const real = await startLlama(t, { tokens: 8, tokPerSec: 500 });
  const global = recordGlobalFetch(t);
  for (const [genBase, fimBase] of [
    ["http://gen.invalid:8080", undefined],
    ["http://localhost@gen.invalid:8080", undefined],
    [real.base, "http://fim.invalid:8081"],
  ]) {
    const f = countingFetch();
    const before = real.requests.length;
    let r;
    let err;
    await runVerify(t, {
      autocomplete: fimBase !== undefined,
      run: fakeRun(),
      gen: { base: genBase, port: 0 },
      fim: fimBase ? { base: fimBase, port: 0 } : undefined,
      lines: [],
      readyTimeoutMs: 600,
      fetchFn: f,
    }).then((x) => (r = x), (e) => (err = e));
    assert.ok(err || (r && r.ok === false), `${genBase} / ${fimBase}: refused, got ${JSON.stringify(r)}`);
    assert.deepStrictEqual(f.calls, [], `${genBase} / ${fimBase}: deps.fetch never called`);
    assert.strictEqual(real.requests.length, before, `${genBase} / ${fimBase}: no request reached even the loopback gen server`);
  }
  assert.deepStrictEqual(global.filter((u) => u.includes(".invalid")), [], "no request was attempted to a non-loopback host");
});

test("verifySetup: /health does NOT follow a redirect (redirect: 'error'), so a redirect to a healthy server is not readiness [m2-surface C10]", async (t) => {
  const healthy = await startLlama(t, { tokens: 8, tokPerSec: 500 });
  const gen = await startServer(t, (req, res) => {
    res.writeHead(302, { Location: `${healthy.base}${req.url}` });
    res.end();
  });
  const f = countingFetch();

  const r = await runVerify(t, { run: fakeRun(), gen, lines: [], readyTimeoutMs: 600, fetchFn: f });

  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.stage, "readiness", "a redirected /health never counts as ready");
  assert.strictEqual(healthy.requests.length, 0, "the redirect target was never contacted");
  assert.ok(gen.requests.some((q) => q.url.startsWith("/health")), "it did ask /health");
  assert.ok(!gen.requests.some((q) => q.url.startsWith("/v1/chat")), "never proceeds to generation");
  for (const init of f.inits) assert.strictEqual(init.redirect, "error", "every verify request passes redirect: 'error'");
});

// ===========================================================================
// llamaInfill.ts
// ===========================================================================

const SAMPLER = { repeatPenalty: 1.25, repeatLastN: 33, topK: 17, topP: 0.77 };
const INFILL = {
  model: "fim",
  prefix: "function add(a, b) {\n  return ",
  suffix: ";\n}\n",
  maxTokens: 48,
  temperature: 0.01,
  numCtx: 8192,
  sampler: SAMPLER,
};

function sse(res, events) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.end();
}

test("generateInfill: one POST <apiBase>/infill with exactly the contract body; sampler from params.sampler; numCtx ignored [m2-surface llamaInfill: body]", async (t) => {
  const generateInfill = need("infill", "generateInfill");
  const srv = await startServer(t, (req, res) => sse(res, [{ content: "a + b", stop: false }, { content: "", stop: true }]));

  const out = await generateInfill({ ...INFILL, apiBase: srv.base, signal: new AbortController().signal });

  assert.strictEqual(srv.requests.length, 1);
  assert.strictEqual(srv.requests[0].method, "POST");
  assert.strictEqual(srv.requests[0].url, "/infill");
  assert.deepStrictEqual(srv.requests[0].body, {
    input_prefix: INFILL.prefix,
    input_suffix: INFILL.suffix,
    n_predict: 48,
    temperature: 0.01,
    repeat_penalty: 1.25,
    repeat_last_n: 33,
    top_k: 17,
    top_p: 0.77,
    stream: true,
    cache_prompt: true,
  });
  assert.strictEqual(out.text, "a + b");
  assert.ok(!out.stopped, "no stopWhen: stopped absent");
});

test("generateInfill: SSE split across arbitrary chunk boundaries (mid 'data:', mid JSON, mid UTF-8) concatenates content; ttftMs at the first non-empty content [m2-surface llamaInfill: 'Streams SSE']", async (t) => {
  const generateInfill = need("infill", "generateInfill");
  const stream = Buffer.from(
    [
      `data: ${JSON.stringify({ content: "", stop: false })}\n\n`,
      `data: ${JSON.stringify({ content: "héllo", stop: false })}\n\n`,
      `data: ${JSON.stringify({ content: " wörld", stop: false })}\n\n`,
      `data: ${JSON.stringify({ content: "", stop: true })}\n\n`,
    ].join(""),
    "utf8",
  );
  const firstEventEnd = stream.indexOf("\n\n") + 2;
  const eIdx = stream.indexOf(Buffer.from("é")); // split inside the 2-byte é
  const cuts = [3, firstEventEnd, firstEventEnd + 4, eIdx + 1, eIdx + 9, stream.length - 7];
  const srv = await startServer(t, async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    let from = 0;
    for (const c of cuts) {
      res.write(stream.subarray(from, c));
      from = c;
      await sleep(c === firstEventEnd ? 80 : 10);
    }
    res.end(stream.subarray(from));
  });

  const out = await generateInfill({ ...INFILL, apiBase: srv.base, signal: new AbortController().signal });

  assert.strictEqual(out.text, "héllo wörld");
  assert.ok(out.ttftMs >= 60, `ttftMs is measured at the first NON-empty content (~80 ms in), got ${out.ttftMs}`);
  assert.ok(out.totalMs >= out.ttftMs, `totalMs ${out.totalMs} >= ttftMs ${out.ttftMs}`);
});

test("generateInfill: a stop:true event ends the read even if the server holds the connection open [m2-surface C1]", async (t) => {
  const generateInfill = need("infill", "generateInfill");
  const srv = await startServer(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ content: "ab", stop: false })}\n\n`);
    res.write(`data: ${JSON.stringify({ content: "", stop: true })}\n\n`);
    // no res.end()
  });

  const out = await withTimeout(generateInfill({ ...INFILL, apiBase: srv.base, signal: new AbortController().signal }), 3_000, "stop:true ends the read");
  assert.strictEqual(out.text, "ab", "C1: the text so far is the result");
  assert.ok(!out.stopped, "C1: `stopped` is only for stopWhen");
});

test("generateInfill: stopWhen returning true ends the read, closes the connection, and returns the text so far with stopped: true [m2-surface llamaInfill: 'same stopWhen ... as generateFim']", async (t) => {
  const generateInfill = need("infill", "generateInfill");
  let closedAt;
  let interval;
  const srv = await startServer(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.on("close", () => {
      closedAt = Date.now();
      clearInterval(interval);
    });
    interval = setInterval(() => res.write(`data: ${JSON.stringify({ content: "a", stop: false })}\n\n`), 15);
  });
  t.after(() => clearInterval(interval));

  const out = await withTimeout(
    generateInfill({ ...INFILL, apiBase: srv.base, signal: new AbortController().signal, stopWhen: (s) => s.length >= 3 }),
    3_000,
    "stopWhen ends the read",
  );
  const returnedAt = Date.now();

  assert.strictEqual(out.text, "aaa", "the text accumulated when stopWhen said stop");
  assert.strictEqual(out.stopped, true);
  for (let i = 0; i < 50 && closedAt === undefined; i++) await sleep(20);
  assert.ok(closedAt !== undefined && closedAt - returnedAt < 1000, "the server saw the connection close (generation released)");
});

test("generateInfill: abort via signal rejects with an abort error [m2-surface llamaInfill: abort]", async (t) => {
  const generateInfill = need("infill", "generateInfill");
  const srv = await startServer(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ content: "he", stop: false })}\n\n`);
  });
  const ac = new AbortController();
  const p = generateInfill({ ...INFILL, apiBase: srv.base, signal: ac.signal });
  setTimeout(() => ac.abort(), 40);
  await assert.rejects(p, (e) => /abort/i.test(`${e && e.name} ${e && e.message}`));
});

test("generateInfill: HTTP 500 writes the RAW body to params.log and rejects naming the status [m2-surface llamaInfill: 'raw-body-on-HTTP-error-to-log']", async (t) => {
  const generateInfill = need("infill", "generateInfill");
  const raw = JSON.stringify({ error: { code: 500, message: "slot unavailable ZQX-RAW-7731", type: "server_error" } });
  const srv = await startServer(t, (req, res) => {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(raw);
  });
  const lines = [];

  let caught;
  await generateInfill({ ...INFILL, apiBase: srv.base, signal: new AbortController().signal, log: (l) => lines.push(l) }).catch((e) => (caught = e));

  assert.ok(caught instanceof Error, "rejects");
  assert.ok(/500/.test(caught.message) || caught.status === 500, `names the status: ${caught.message}`);
  assert.ok(lines.join("\n").includes("ZQX-RAW-7731"), `the raw body reached params.log: ${JSON.stringify(lines)}`);
});

test("generateInfill: a non-loopback apiBase is refused with ZERO requests [m2-surface llamaInfill: 'Loopback only'; Invariant 4]", async (t) => {
  const generateInfill = need("infill", "generateInfill");
  const calls = recordGlobalFetch(t);
  for (const apiBase of ["http://fim.invalid:8080", "http://localhost@fim.invalid:8080", "http://127.0.0.1.invalid:8080"]) {
    await assert.rejects(generateInfill({ ...INFILL, apiBase, signal: new AbortController().signal }), `${apiBase} is refused`);
  }
  assert.deepStrictEqual(calls, [], "no fetch was attempted to a non-loopback host");
});

test("generateInfill: no data at all within FIM_SILENCE.firstDataMs rejects [m2-surface llamaInfill: 'silence bounds (FIM_SILENCE)']", { skip: "C6: FIM_SILENCE (60 s first data) is not injectable through FimGenerateParams; covered by the implementer's white-box tests" }, () => {});

test("generateInfill: a stall longer than FIM_SILENCE.stallMs between events rejects [m2-surface llamaInfill: 'silence bounds (FIM_SILENCE)']", { skip: "C6: FIM_SILENCE (20 s stall) is not injectable through FimGenerateParams; covered by the implementer's white-box tests" }, () => {});

// ===========================================================================
// Catalogue additions
// ===========================================================================

test("catalogue: cpuOnlyTokS is 21.0 on Gemma 4 26B 16 GB and 9.3 on Qwen3.8 16 GB [m2-surface 'Catalogue additions'; live/m2-cpuonly/README.md]", () => {
  assert.strictEqual(GEMMA.cpuOnlyTokS, 21.0);
  assert.strictEqual(QWEN38.cpuOnlyTokS, 9.3);
});

test("catalogue: every llama-server row carries weightMiB = (gen model + draft sizes in MiB) × 0.9 [m2-surface verify (b) 'new optional catalogue field', 'weightMiB per managed row']", () => {
  const rows = CATALOGUE.filter((r) => r.runtime === "llama-server");
  assert.ok(rows.length >= 2);
  for (const row of rows) {
    assert.ok(typeof row.weightMiB === "number" && row.weightMiB > 0, `${row.id} has weightMiB`);
    const gen = row.artifacts.filter((a) => !a.platform).reduce((s, a) => s + a.sizeBytes, 0);
    const expected = (gen / 1048576) * 0.9;
    assert.ok(Math.abs(row.weightMiB - expected) <= 1, `${row.id}: weightMiB ${row.weightMiB} vs (model + draft) MiB x 0.9 = ${expected.toFixed(1)}`);
  }
});

test("catalogue: MANAGED_INSTALLER_BUILT is true now that M2c has landed [m2-surface M2c 'MANAGED_INSTALLER_BUILT = true']", () => {
  assert.strictEqual(MANAGED_INSTALLER_BUILT, true);
});
