// session-v97 M2a, white-box: the managed-runtime primitives. store.ts (pinned,
// resumable, verified downloads; tar extraction; the FIM blob from a local
// Ollama; the lock-protected manifest and garbage collection), launch.ts (argv +
// env), verify.ts (honest fit) and llamaInfill.ts (FIM over llama-server's SSE
// `/infill`), plus the catalogue's M2a additions.
//
// Contract: session-v97/m2-surface.md "M2a" with amendments C1-C7, under goal.md
// M2 and Invariants 3-5, 8, 9. Hermetic: in-process 127.0.0.1 servers, a child
// server process for the kill-mid-body resume, temp dirs, the system `tar`; no
// GPU, no network.
//
// Run: SKIP_LIVE=1 node --test test/impl-v97-m2a-primitives.test.cjs
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const test = require("node:test");
const assert = require("node:assert/strict");
const { bundleCore } = require("./.blind-util.cjs");

const core = bundleCore(
  "impl-v97-m2a",
  `export * from "../src/core/store";
export * from "../src/core/launch";
export * from "../src/core/verify";
export * from "../src/core/llamaInfill";
export { CATALOGUE, FIM_ROW, llamaRuntimeArtifacts, validateCatalogue } from "../src/core/catalogue";
export { MANAGED_INSTALLER_BUILT } from "../src/core/recommend";
export { FIM_SAMPLER, FIM_SILENCE, OLLAMA_WIRE, streamEvents } from "../src/core/ollama";
export { defaultStoreDir as machineDefaultStoreDir } from "../src/core/machine";
export { HttpStatusError } from "../src/core/errorBound";
`,
);
test.after(() => core.cleanup());
const {
  defaultStoreDir,
  objectPath,
  downloadArtifact,
  installRuntime,
  installFim,
  ollamaBlobCandidates,
  extractArchive,
  unsafeMember,
  register,
  unregister,
  readManifest,
  collectGarbage,
  lockIsStale,
  freeBytes,
  ArtifactVerifyError,
  ArtifactGoneError,
  DiskSpaceError,
  buildGenLaunch,
  buildFimLaunch,
  launchOrder,
  parseListDevices,
  parseComputeApps,
  tokSFloor,
  verifySetup,
  generateInfill,
  parseSseLine,
  CATALOGUE,
  FIM_ROW,
  llamaRuntimeArtifacts,
  validateCatalogue,
  MANAGED_INSTALLER_BUILT,
  FIM_SAMPLER,
  FIM_SILENCE,
  streamEvents,
  INFILL_WIRE,
  OLLAMA_WIRE,
  HttpStatusError,
  withFileLock,
  LockHeldError,
  parseProcStatStart,
  systemProcessProbe,
  unsafeLinkTarget,
  ManifestUnreadableError,
  waitHealthy,
  systemTar,
  machineDefaultStoreDir,
} = core.mod;
// The bundle file bundleCore wrote, for child processes that load the same core.
const BUNDLE = path.join(__dirname, ".impl-v97-m2a.bundle.cjs");

const GEMMA = CATALOGUE.find((r) => r.id === "gemma4-26b-mtp-16gb");
const QWEN38 = CATALOGUE.find((r) => r.id === "qwen38-27b-dflash2-16gb");
const BASALT = CATALOGUE.find((r) => r.id === "basalt-qwen4-35b-16gb");
const GIB = 1024 * 1024 * 1024;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "c80-m2a-"));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let tmpN = 0;
const tmpDir = (tag) => {
  const d = path.join(tmpRoot, `${tag}-${tmpN++}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const bytes = (n, seed = 1) => {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed * 7 + (i >> 8)) & 0xff;
  return b;
};
const never = () => new AbortController().signal;
const plenty = async () => 1e15;

// A seeded PRNG, so a failing property run is reproducible from its seed.
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

// ---- an in-process artifact server with Range support --------------------------

function rangeServer(routes) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, range: req.headers.range });
    const route = routes[req.url];
    if (route === undefined) {
      res.statusCode = 404;
      return res.end("nope");
    }
    if (typeof route === "function") return route(req, res);
    const body = route;
    const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
    let start = 0;
    if (m) {
      start = Number(m[1]);
      res.statusCode = 206;
      res.setHeader("content-range", `bytes ${start}-${body.length - 1}/${body.length}`);
    }
    const slice = body.subarray(start);
    res.setHeader("content-length", String(slice.length));
    let off = 0;
    const tick = () => {
      if (off >= slice.length) return res.end();
      res.write(slice.subarray(off, off + 16384));
      off += 16384;
      setImmediate(tick);
    };
    tick();
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, hits, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }),
    ),
  );
}

const artifact = (base, route, data, file = "model.gguf") => ({ url: `${base}${route}`, sizeBytes: data.length, sha256: sha(data), file });

async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

// ---- store: paths ---------------------------------------------------------------------

test("defaultStoreDir: override wins, then the per-OS data dir; Flatpak gets the sandbox path", () => {
  assert.equal(defaultStoreDir({ COLUMN80_STORE_DIR: "/x/s" }, "linux", "/home/u"), "/x/s");
  assert.equal(defaultStoreDir({}, "linux", "/home/u"), "/home/u/.local/share/column80/store");
  assert.equal(defaultStoreDir({ XDG_DATA_HOME: "/d" }, "linux", "/home/u"), "/d/column80/store");
  assert.equal(defaultStoreDir({}, "darwin", "/Users/u"), "/Users/u/Library/Application Support/column80/store");
  assert.equal(defaultStoreDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32", "C:\\Users\\u"), "C:\\Users\\u\\AppData\\Local\\column80\\store");
  assert.equal(
    defaultStoreDir({ FLATPAK_ID: "com.visualstudio.code", XDG_DATA_HOME: "/home/u/.var/app/com.visualstudio.code/data" }, "linux", "/home/u"),
    "/home/u/.var/app/com.visualstudio.code/data/column80/store",
  );
});

test("objectPath: <store>/objects/<sha256>, and refuses anything that is not a sha256", () => {
  const h = "a".repeat(64);
  assert.equal(objectPath("/s", h), path.join("/s", "objects", h));
  for (const bad of ["../x", "A".repeat(64), "a".repeat(63), "", `${"a".repeat(63)}/`]) {
    assert.throws(() => objectPath("/s", bad), /not a sha256/);
  }
});

test("freeBytes: a number for a dir that does not exist yet (nearest ancestor)", async () => {
  const n = await freeBytes(path.join(tmpRoot, "does", "not", "exist"));
  assert.ok(typeof n === "number" && n > 0);
});

// ---- store: downloads ---------------------------------------------------------------

test("download: fresh 200 lands verified at objectPath, no .partial, [store] lines, progress ends at total", async () => {
  const data = bytes(300_000);
  const srv = await rangeServer({ "/m": data });
  try {
    const store = tmpDir("dl");
    const logs = [];
    const progress = [];
    const a = artifact(srv.base, "/m", data);
    const p = await downloadArtifact(store, a, { signal: never(), freeBytes: plenty, log: (l) => logs.push(l), onProgress: (x) => progress.push(x) });
    assert.equal(p, objectPath(store, a.sha256));
    assert.ok(fs.readFileSync(p).equals(data));
    assert.ok(!fs.existsSync(`${p}.partial`));
    assert.ok(logs.some((l) => l.startsWith("[store] download")));
    assert.ok(logs.some((l) => l.startsWith("[store] verified")));
    assert.ok(logs.every((l) => l.startsWith("[store] ")));
    const last = progress[progress.length - 1];
    assert.equal(last.received, data.length);
    assert.equal(last.total, data.length);
    assert.equal(srv.hits.length, 1);
    assert.equal(srv.hits[0].range, undefined);
  } finally {
    await srv.close();
  }
});

test("download: present + size + sha256 match -> zero requests", async () => {
  const data = bytes(50_000, 2);
  const srv = await rangeServer({ "/m": data });
  try {
    const store = tmpDir("present");
    const a = artifact(srv.base, "/m", data);
    fs.mkdirSync(path.join(store, "objects"), { recursive: true });
    fs.writeFileSync(objectPath(store, a.sha256), data);
    const logs = [];
    await downloadArtifact(store, a, { signal: never(), freeBytes: plenty, log: (l) => logs.push(l) });
    assert.equal(srv.hits.length, 0);
    assert.ok(logs.some((l) => /present/.test(l)));
  } finally {
    await srv.close();
  }
});

test("download: present but wrong (same size, bad bytes) -> deleted and fetched again", async () => {
  const data = bytes(40_000, 3);
  const srv = await rangeServer({ "/m": data });
  try {
    const store = tmpDir("wrong");
    const a = artifact(srv.base, "/m", data);
    fs.mkdirSync(path.join(store, "objects"), { recursive: true });
    fs.writeFileSync(objectPath(store, a.sha256), Buffer.alloc(data.length, 9));
    await downloadArtifact(store, a, { signal: never(), freeBytes: plenty });
    assert.equal(srv.hits.length, 1);
    assert.ok(fs.readFileSync(objectPath(store, a.sha256)).equals(data));
  } finally {
    await srv.close();
  }
});

// The real resume: a separate server process is SIGKILLed mid-body, a new one
// comes up on the same port, and the second call resumes with Range.
const CHILD_SERVER = `
const http = require("http"); const fs = require("fs");
const data = fs.readFileSync(process.argv[1]); const port = Number(process.argv[2]); const mode = process.argv[3];
http.createServer((req, res) => {
  fs.appendFileSync(process.argv[4], JSON.stringify({ url: req.url, range: req.headers.range ?? null }) + "\\n");
  if (req.url === "/r") { res.writeHead(302, { location: "/blob" }); return res.end(); }
  const m = /^bytes=(\\d+)-$/.exec(req.headers.range || "");
  const start = m ? Number(m[1]) : 0;
  if (m) res.writeHead(206, { "content-length": String(data.length - start), "content-range": "bytes " + start + "-" + (data.length - 1) + "/" + data.length });
  else res.writeHead(200, { "content-length": String(data.length) });
  if (mode === "stall") { res.write(data.subarray(0, 120000)); return; }
  res.end(data.subarray(start));
}).listen(port, "127.0.0.1", () => process.stdout.write("up\\n"));
`;

function startChild(blobFile, port, mode, hitsFile) {
  const child = spawn(process.execPath, ["-e", CHILD_SERVER, blobFile, String(port), mode, hitsFile], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => resolve(child));
  });
}

test("download: server SIGKILLed mid-body -> .partial kept; next call resumes with Range on the ORIGINAL (redirecting) URL", async () => {
  const data = bytes(400_000, 4);
  const dir = tmpDir("resume");
  const blobFile = path.join(dir, "blob.bin");
  const hitsFile = path.join(dir, "hits.ndjson");
  fs.writeFileSync(blobFile, data);
  const port = await freePort();
  const store = path.join(dir, "store");
  const a = { url: `http://127.0.0.1:${port}/r`, sizeBytes: data.length, sha256: sha(data), file: "blob.bin" };
  const part = `${objectPath(store, a.sha256)}.partial`;

  const first = await startChild(blobFile, port, "stall", hitsFile);
  const pending = downloadArtifact(store, a, { signal: never(), freeBytes: plenty });
  pending.catch(() => undefined);
  for (let i = 0; i < 300 && !(fs.existsSync(part) && fs.statSync(part).size >= 120000); i++) await new Promise((r) => setTimeout(r, 10));
  first.kill("SIGKILL");
  await assert.rejects(pending, (err) => {
    assert.match(err.message, new RegExp(`127\\.0\\.0\\.1:${port}`), "the network failure names the host");
    return true;
  });
  assert.equal(fs.statSync(part).size, 120000, "the partial bytes survive the kill");

  const second = await startChild(blobFile, port, "serve", hitsFile);
  try {
    const p = await downloadArtifact(store, a, { signal: never(), freeBytes: plenty });
    assert.ok(fs.readFileSync(p).equals(data));
    assert.ok(!fs.existsSync(part));
  } finally {
    second.kill("SIGKILL");
  }
  const hits = fs.readFileSync(hitsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    hits.map((h) => [h.url, h.range]),
    [
      ["/r", null],
      ["/blob", null],
      ["/r", "bytes=120000-"],
      ["/blob", "bytes=120000-"],
    ],
  );
});

test("download: a 200 to a Range request restarts from zero; a complete .partial needs no request", async () => {
  const data = bytes(70_000, 5);
  const srv = await rangeServer({
    "/m": (req, res) => {
      res.setHeader("content-length", String(data.length));
      res.end(data); // ignores Range
    },
  });
  try {
    const store = tmpDir("r200");
    const a = artifact(srv.base, "/m", data);
    fs.mkdirSync(path.join(store, "objects"), { recursive: true });
    fs.writeFileSync(`${objectPath(store, a.sha256)}.partial`, data.subarray(0, 10_000));
    await downloadArtifact(store, a, { signal: never(), freeBytes: plenty });
    assert.ok(fs.readFileSync(objectPath(store, a.sha256)).equals(data));
    assert.equal(srv.hits[0].range, "bytes=10000-");

    const store2 = tmpDir("complete-partial");
    fs.mkdirSync(path.join(store2, "objects"), { recursive: true });
    fs.writeFileSync(`${objectPath(store2, a.sha256)}.partial`, data);
    const before = srv.hits.length;
    await downloadArtifact(store2, a, { signal: never(), freeBytes: plenty });
    assert.equal(srv.hits.length, before, "zero requests for a complete partial");
    assert.ok(fs.existsSync(objectPath(store2, a.sha256)));
  } finally {
    await srv.close();
  }
});

test("download: 404 and 410 -> ArtifactGoneError; 500 -> HttpStatusError; no object left", async () => {
  const data = bytes(1000);
  const srv = await rangeServer({
    "/gone": (req, res) => {
      res.statusCode = 410;
      res.end("gone");
    },
    "/boom": (req, res) => {
      res.statusCode = 500;
      res.end("boom");
    },
  });
  try {
    const store = tmpDir("gone");
    await assert.rejects(downloadArtifact(store, artifact(srv.base, "/missing", data), { signal: never(), freeBytes: plenty }), (e) => e instanceof ArtifactGoneError && e.status === 404);
    await assert.rejects(downloadArtifact(store, artifact(srv.base, "/gone", data), { signal: never(), freeBytes: plenty }), (e) => e instanceof ArtifactGoneError && e.status === 410);
    await assert.rejects(downloadArtifact(store, artifact(srv.base, "/boom", data), { signal: never(), freeBytes: plenty }), (e) => e instanceof HttpStatusError && e.status === 500);
    assert.ok(!fs.existsSync(objectPath(store, sha(data))));
  } finally {
    await srv.close();
  }
});

test("download: sha256 mismatch -> ArtifactVerifyError naming file, expected and got; .partial deleted", async () => {
  const data = bytes(20_000, 6);
  const srv = await rangeServer({ "/m": data });
  try {
    const store = tmpDir("badsha");
    const a = { ...artifact(srv.base, "/m", data), sha256: "0".repeat(64) };
    await assert.rejects(downloadArtifact(store, a, { signal: never(), freeBytes: plenty }), (e) => {
      assert.ok(e instanceof ArtifactVerifyError);
      assert.match(e.message, /model\.gguf/);
      assert.match(e.message, /0{64}/);
      assert.ok(e.message.includes(sha(data)));
      return true;
    });
    assert.ok(!fs.existsSync(`${objectPath(store, a.sha256)}.partial`));
    assert.ok(!fs.existsSync(objectPath(store, a.sha256)));
  } finally {
    await srv.close();
  }
});

test("download: too much served -> ArtifactVerifyError on size; too little -> resumable error, partial kept", async () => {
  const data = bytes(10_000, 7);
  const srv = await rangeServer({ "/long": Buffer.concat([data, Buffer.alloc(10)]), "/short": data.subarray(0, 4000) });
  try {
    const store = tmpDir("size");
    await assert.rejects(downloadArtifact(store, artifact(srv.base, "/long", data), { signal: never(), freeBytes: plenty }), (e) => e instanceof ArtifactVerifyError && /10000 bytes/.test(e.message));
    const store2 = tmpDir("short");
    const a = artifact(srv.base, "/short", data);
    await assert.rejects(downloadArtifact(store2, a, { signal: never(), freeBytes: plenty }), /resumes/);
    assert.equal(fs.statSync(`${objectPath(store2, a.sha256)}.partial`).size, 4000);
  } finally {
    await srv.close();
  }
});

test("download: disk check runs first -> DiskSpaceError with both numbers, zero requests", async () => {
  const data = bytes(5000);
  const srv = await rangeServer({ "/m": data });
  try {
    const store = tmpDir("disk");
    await assert.rejects(downloadArtifact(store, artifact(srv.base, "/m", data), { signal: never(), freeBytes: async () => 12345 }), (e) => {
      assert.ok(e instanceof DiskSpaceError);
      assert.equal(e.freeBytes, 12345);
      assert.equal(e.neededBytes, 5000 + GIB);
      assert.match(e.message, /12345/);
      assert.ok(e.message.includes(String(5000 + GIB)));
      return true;
    });
    assert.equal(srv.hits.length, 0);
  } finally {
    await srv.close();
  }
});

test("download: an unreachable host is named; abort before start makes no request", async () => {
  const port = await freePort();
  const store = tmpDir("unreach");
  const a = { url: `http://127.0.0.1:${port}/x`, sizeBytes: 10, sha256: "1".repeat(64), file: "x" };
  await assert.rejects(downloadArtifact(store, a, { signal: never(), freeBytes: plenty }), new RegExp(`127\\.0\\.0\\.1:${port}`));
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(downloadArtifact(store, a, { signal: ac.signal, freeBytes: plenty }), (e) => e.name === "AbortError");
});

test("download: progress at most once per 250 ms plus a final one, with rate and ETA", async () => {
  const data = bytes(1_000_000, 8);
  const srv = await rangeServer({ "/m": data });
  try {
    let t = 0;
    const now = () => (t += 130); // every read of the clock moves it 130 ms
    const seen = [];
    await downloadArtifact(tmpDir("prog"), artifact(srv.base, "/m", data), {
      signal: never(),
      freeBytes: plenty,
      now,
      onProgress: (p) => seen.push({ ...p, at: t }),
    });
    assert.ok(seen.length >= 3);
    for (let i = 1; i < seen.length - 1; i++) assert.ok(seen[i].at - seen[i - 1].at >= 250, `gap ${seen[i].at - seen[i - 1].at} at ${i}`);
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i].received >= seen[i - 1].received);
    assert.equal(seen[seen.length - 1].received, data.length);
    assert.ok(seen.some((p) => typeof p.bytesPerSec === "number" && p.bytesPerSec > 0 && typeof p.etaSec === "number"));
  } finally {
    await srv.close();
  }
});

// ---- store: the FIM blob ----------------------------------------------------------

test("installFim: a verifying local Ollama blob is linked or copied in, never moved or changed; zero requests", async () => {
  const data = bytes(30_000, 11);
  const srv = await rangeServer({ "/fim": data });
  try {
    const fimArt = artifact(srv.base, "/fim", data, FIM_ROW.file);
    const models = path.join(tmpDir("ollama"), "models");
    fs.mkdirSync(path.join(models, "blobs"), { recursive: true });
    const blob = path.join(models, "blobs", `sha256-${fimArt.sha256}`);
    fs.writeFileSync(blob, data);
    const before = fs.statSync(blob);
    const store = tmpDir("fimstore");
    const logs = [];
    const p = await installFim(store, { signal: never(), freeBytes: plenty, ollamaModelsDir: models, artifact: fimArt, log: (l) => logs.push(l) });
    assert.equal(p, objectPath(store, fimArt.sha256));
    assert.ok(fs.readFileSync(p).equals(data));
    assert.ok(fs.readFileSync(blob).equals(data), "the Ollama blob stays, unchanged");
    assert.equal(fs.statSync(blob).mtimeMs, before.mtimeMs);
    assert.equal(srv.hits.length, 0);
    assert.ok(logs.some((l) => /local Ollama blob/.test(l)));

    // A blob that does not verify is ignored, left alone, and the artifact downloaded.
    const models2 = path.join(tmpDir("ollama2"), "models");
    fs.mkdirSync(path.join(models2, "blobs"), { recursive: true });
    const bad = path.join(models2, "blobs", `sha256-${fimArt.sha256}`);
    fs.writeFileSync(bad, Buffer.alloc(data.length, 1));
    const store2 = tmpDir("fimstore2");
    await installFim(store2, { signal: never(), freeBytes: plenty, ollamaModelsDir: models2, artifact: fimArt });
    assert.equal(srv.hits.length, 1);
    assert.ok(fs.readFileSync(objectPath(store2, fimArt.sha256)).equals(data));
    assert.ok(fs.readFileSync(bad).equals(Buffer.alloc(data.length, 1)));
  } finally {
    await srv.close();
  }
});

test("ollamaBlobCandidates: OLLAMA_MODELS, then ~/.ollama, then the Linux service dir", () => {
  const c = ollamaBlobCandidates({ OLLAMA_MODELS: "/m" }, "/home/u", "linux");
  const name = `sha256-${FIM_ROW.sha256}`;
  assert.deepEqual(c, [path.join("/m", "blobs", name), path.join("/home/u", ".ollama", "models", "blobs", name), path.join("/usr/share/ollama/.ollama/models/blobs", name)]);
  assert.equal(ollamaBlobCandidates({}, "/Users/u", "darwin").length, 1);
});

// ---- store: extraction ----------------------------------------------------------

function tarHeader(name, { type = "0", mode = 0o644, size = 0, linkname = "" } = {}) {
  const b = Buffer.alloc(512);
  const w = (s, o, l) => b.write(s, o, l, "utf8");
  w(name, 0, 100);
  w(mode.toString(8).padStart(7, "0") + "\0", 100, 8);
  w("0000000\0", 108, 8);
  w("0000000\0", 116, 8);
  w(size.toString(8).padStart(11, "0") + "\0", 124, 12);
  w("00000000000\0", 136, 12);
  w("        ", 148, 8);
  w(type, 156, 1);
  w(linkname, 157, 100);
  w("ustar\0", 257, 6);
  w("00", 263, 2);
  let sum = 0;
  for (const x of b) sum += x;
  w(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return b;
}
function tarGz(entries) {
  const parts = [];
  for (const e of entries) {
    const d = e.data ?? Buffer.alloc(0);
    parts.push(tarHeader(e.name, { ...e, size: d.length }), d, Buffer.alloc((512 - (d.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

test("unsafeMember: absolute, drive-letter, UNC and `..` names refused; ordinary names pass", () => {
  for (const bad of ["/etc/passwd", "../x", "a/../../x", "a/..", "C:/x", "c:\\x", "\\\\host\\share", "a\\..\\b"]) assert.ok(unsafeMember(bad), bad);
  for (const ok of ["llama-b13435/llama-server", "./a", "a..b/c", "lib/libx.so.12", "dir/"]) assert.equal(unsafeMember(ok), undefined, ok);
});

test("extractArchive: refuses `..` and absolute members before extracting, and a symlink out of the folder after", async () => {
  const dir = tmpDir("evil");
  const cases = {
    dotdot: [{ name: "ok/a", data: Buffer.from("x") }, { name: "../evil-dotdot", data: Buffer.from("y") }],
    abs: [{ name: path.join(dir, "evil-abs"), data: Buffer.from("y") }],
    link: [{ name: "d/", type: "5", mode: 0o755 }, { name: "d/l", type: "2", linkname: "/etc" }],
    rellink: [{ name: "d/", type: "5", mode: 0o755 }, { name: "d/l", type: "2", linkname: "../../.." }],
  };
  for (const [tag, entries] of Object.entries(cases)) {
    const archive = path.join(dir, `${tag}.tar.gz`);
    fs.writeFileSync(archive, tarGz(entries));
    const target = path.join(dir, "rt", tag);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const logs = [];
    await assert.rejects(extractArchive(archive, target, { log: (l) => logs.push(l) }), /refusing/, tag);
    assert.ok(!fs.existsSync(target), `${tag}: no target`);
    assert.ok(!fs.existsSync(`${target}.partial`), `${tag}: no staging left`);
    assert.ok(logs.some((l) => l.startsWith("[store] extract refused")), tag);
  }
  assert.ok(!fs.existsSync(path.join(dir, "rt", "evil-dotdot")));
  assert.ok(!fs.existsSync(path.join(dir, "evil-dotdot")));
  assert.ok(!fs.existsSync(path.join(dir, "evil-abs")));
});

test("installRuntime: archive (own top dir) + cudart (flat), each in runtimes/<sha>/; exe and libDirs found; second run makes no request", async () => {
  const llama = tarGz([
    { name: "llama-b13435/", type: "5", mode: 0o755 },
    { name: "llama-b13435/llama-server", mode: 0o755, data: Buffer.from("#!/bin/sh\necho ok\n") },
    { name: "llama-b13435/libggml.so.1", data: Buffer.from("lib") },
    { name: "llama-b13435/libggml.so", type: "2", linkname: "libggml.so.1" },
  ]);
  const cudart = tarGz([{ name: "libcudart.so.12", data: Buffer.from("cudart") }, { name: "libcublas.so.12", data: Buffer.from("cublas") }]);
  const srv = await rangeServer({ "/llama.tar.gz": llama, "/cudart.tar.gz": cudart });
  try {
    const store = tmpDir("rt");
    const arts = { archive: artifact(srv.base, "/llama.tar.gz", llama, "llama.tar.gz"), cudart: artifact(srv.base, "/cudart.tar.gz", cudart, "cudart.tar.gz") };
    const logs = [];
    const rt = await installRuntime(store, "linux-x64", { signal: never(), freeBytes: plenty, artifacts: arts, log: (l) => logs.push(l) });
    const llamaDir = path.join(store, "runtimes", arts.archive.sha256);
    const cudartDir = path.join(store, "runtimes", arts.cudart.sha256);
    assert.equal(rt.exe, path.join(llamaDir, "llama-b13435", "llama-server"));
    assert.ok(fs.statSync(rt.exe).mode & 0o100, "exe keeps its execute bit");
    assert.deepEqual(rt.libDirs, [path.join(llamaDir, "llama-b13435"), cudartDir]);
    assert.ok(logs.some((l) => l.startsWith("[store] extracted")));
    const before = srv.hits.length;
    const again = await installRuntime(store, "linux-x64", { signal: never(), freeBytes: plenty, artifacts: arts });
    assert.deepEqual(again, rt);
    assert.equal(srv.hits.length, before);
  } finally {
    await srv.close();
  }
});

test("installRuntime: an archive without the exe is a named failure; defaults are the pinned b13435 pair", async () => {
  const empty = tarGz([{ name: "x/readme", data: Buffer.from("r") }]);
  const cud = tarGz([{ name: "libcudart.so.12", data: Buffer.from("c") }]);
  const srv = await rangeServer({ "/e.tar.gz": empty, "/c.tar.gz": cud });
  try {
    await assert.rejects(
      installRuntime(tmpDir("noexe"), "linux-x64", {
        signal: never(),
        freeBytes: plenty,
        artifacts: { archive: artifact(srv.base, "/e.tar.gz", empty, "e.tar.gz"), cudart: artifact(srv.base, "/c.tar.gz", cud, "c.tar.gz") },
      }),
      /no llama-server/,
    );
  } finally {
    await srv.close();
  }
  assert.deepEqual(
    llamaRuntimeArtifacts("linux-x64").map((a) => a.file),
    ["llama-b13435-bin-ubuntu-cuda-12.8-x64.tar.gz", "cudart-llama-b13435-bin-ubuntu-cuda-12.8-x64.tar.gz"],
  );
  await assert.rejects(installRuntime(tmpDir("noplat"), "freebsd-x64", { signal: never() }), /no pinned/);
});

// ---- store: manifest + GC -------------------------------------------------------------

test("lockIsStale (C10): garbage, dead or reused pid are stale; a live holder is never stale with age", async () => {
  const DEAD = 2 ** 31 - 2;
  assert.equal(await lockIsStale("not json"), true);
  assert.equal(await lockIsStale("null"), true);
  assert.equal(await lockIsStale(JSON.stringify({ pid: -1 })), true);
  assert.equal(await lockIsStale(JSON.stringify({ pid: "abc" })), true);
  assert.equal(await lockIsStale(JSON.stringify({ pid: DEAD })), true);
  // No age rule: an old `t` on a live pid is not stale.
  assert.equal(await lockIsStale(JSON.stringify({ pid: process.pid, t: Date.now() - 3_600_000 })), false);
  const start = await systemProcessProbe.startTime(process.pid);
  if (process.platform === "linux") {
    assert.equal(typeof start, "number");
    assert.equal(await lockIsStale(JSON.stringify({ pid: process.pid, start })), false);
    // Pid reuse on the real /proc: a recorded start that is not this process's.
    assert.equal(await lockIsStale(JSON.stringify({ pid: process.pid, start: start + 1 })), true);
  }
});

test("parseProcStatStart: field 22, counted from the last `)` so a name with spaces and parens parses", () => {
  const tail = Array.from({ length: 30 }, (_, i) => String(i + 3)).join(" "); // fields 3..32 hold their own numbers
  assert.equal(parseProcStatStart(`123 (node) ${tail}`), 22);
  assert.equal(parseProcStatStart(`123 (we ird) (x)) ${tail}`), 22);
  assert.equal(parseProcStatStart("garbage"), undefined);
  assert.equal(parseProcStatStart("1 (x) R 1 2"), undefined);
});

const H = (c) => c.repeat(64);

test("register/unregister (C7): 25 concurrent registers all land; a row's list is set, not merged; unregister a row, then the editor", async () => {
  const store = tmpDir("manifest");
  await Promise.all(Array.from({ length: 25 }, (_, i) => register(store, `ed${i % 5}`, `row${i}`, [sha(Buffer.from(String(i)))])));
  let m = await readManifest(store);
  assert.equal(m.version, 1);
  assert.equal(Object.keys(m.registrations).length, 5);
  assert.equal(Object.values(m.registrations).reduce((n, r) => n + Object.keys(r.rows).length, 0), 25);
  assert.ok(!fs.existsSync(path.join(store, "manifest.lock")), "lock released");
  await register(store, "ed0", "row0", [H("a"), H("b")]);
  m = await readManifest(store);
  assert.deepEqual(m.registrations.ed0.rows.row0, [H("a"), H("b")]);
  assert.equal(typeof m.registrations.ed0.at, "string");
  await unregister(store, "ed0", "row0");
  m = await readManifest(store);
  assert.equal(m.registrations.ed0.rows.row0, undefined);
  assert.equal(Object.keys(m.registrations.ed0.rows).length, 4);
  await unregister(store, "ed0");
  m = await readManifest(store);
  assert.equal(m.registrations.ed0, undefined);
  await assert.rejects(register(store, "ed", "r", ["../x"]), /not a sha256/);
});

test("manifest lock: a stale lock (garbage pid) is broken; a live one blocks until the wait runs out", async () => {
  const store = tmpDir("lock");
  fs.writeFileSync(path.join(store, "manifest.lock"), JSON.stringify({ pid: "abc", t: Date.now(), nonce: "x" }));
  const logs = [];
  await register(store, "code", "r1", [], { log: (l) => logs.push(l) });
  assert.ok(logs.some((l) => /broke a stale manifest lock/.test(l)));
  fs.writeFileSync(path.join(store, "manifest.lock"), JSON.stringify({ pid: process.pid, t: Date.now(), nonce: "y" }));
  await assert.rejects(register(store, "code", "r2", [], { lockWaitMs: 150 }), (e) => e instanceof LockHeldError && /another Column 80 window is updating the store manifest/.test(e.message));
  fs.rmSync(path.join(store, "manifest.lock"));
});

test("collectGarbage (C7): keeps what any row of any editor lists, removes the rest, counts bytes; fresh .partial stays", async () => {
  const store = tmpDir("gc");
  const obj = (h, n) => {
    fs.mkdirSync(path.join(store, "objects"), { recursive: true });
    fs.writeFileSync(objectPath(store, h), Buffer.alloc(n));
  };
  obj(H("a"), 100);
  obj(H("b"), 50);
  obj(H("f"), 300);
  fs.mkdirSync(path.join(store, "runtimes", H("a"), "x"), { recursive: true });
  fs.mkdirSync(path.join(store, "runtimes", H("e"), "y"), { recursive: true });
  fs.writeFileSync(path.join(store, "runtimes", H("e"), "y", "lib.so"), Buffer.alloc(70));
  const oldPartial = `${objectPath(store, H("d"))}.partial`;
  const freshPartial = `${objectPath(store, H("c"))}.partial`;
  fs.writeFileSync(oldPartial, Buffer.alloc(5));
  fs.writeFileSync(freshPartial, Buffer.alloc(5));
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(oldPartial, old, old);

  // A shared object (H("a"), the runtime) under two rows of two editors; one row
  // from a catalogue this build does not know still protects what it lists.
  await register(store, "code", "a-row-from-a-newer-catalogue", [H("a")]);
  await register(store, "cursor", GEMMA.id, [H("a"), H("b")]);
  const r = await collectGarbage(store);
  assert.deepEqual(r.removed.sort(), [objectPath(store, H("f")), path.join(store, "runtimes", H("e")), oldPartial].sort());
  assert.equal(r.freedBytes, 300 + 70 + 5);
  assert.ok(fs.existsSync(objectPath(store, H("a"))));
  assert.ok(fs.existsSync(objectPath(store, H("b"))));
  assert.ok(fs.existsSync(path.join(store, "runtimes", H("a"))));
  assert.ok(fs.existsSync(freshPartial));

  await unregister(store, "cursor", GEMMA.id);
  const some = await collectGarbage(store);
  assert.deepEqual(some.removed, [objectPath(store, H("b"))], "the shared object survives while another row lists it");
  await unregister(store, "code");
  const all = await collectGarbage(store);
  assert.ok(all.removed.includes(objectPath(store, H("a"))));
  assert.ok(all.removed.includes(path.join(store, "runtimes", H("a"))));
});

// ---- launch ---------------------------------------------------------------------------

const RT = { exe: "/s/runtimes/aa/llama-b13435/llama-server", libDirs: ["/s/runtimes/aa/llama-b13435", "/s/runtimes/bb"] };
const filesFor = (row) => Object.fromEntries(row.artifacts.filter((a) => !a.platform).map((a) => [a.file, `/s/objects/${a.sha256}`]));

test("buildGenLaunch: row args with absolute model paths, loopback last, LD_LIBRARY_PATH prepended on linux, PATH on windows", () => {
  const spec = buildGenLaunch(GEMMA, false, filesFor(GEMMA), RT, 41000, { platform: "linux", env: { LD_LIBRARY_PATH: "/usr/x" } });
  assert.equal(spec.exe, RT.exe);
  assert.equal(spec.args[spec.args.indexOf("-m") + 1], `/s/objects/${GEMMA.artifacts[0].sha256}`);
  assert.equal(spec.args[spec.args.indexOf("--spec-draft-model") + 1], `/s/objects/${GEMMA.artifacts[1].sha256}`);
  assert.deepEqual(spec.args.slice(-4), ["--host", "127.0.0.1", "--port", "41000"]);
  for (const f of ["-ngl", "-c", "-np"]) assert.ok(spec.args.includes(f));
  assert.ok(!spec.args.includes("-ncmoe"));
  assert.equal(spec.env.LD_LIBRARY_PATH, "/s/runtimes/aa/llama-b13435:/s/runtimes/bb:/usr/x");

  const fim = buildGenLaunch(GEMMA, true, filesFor(GEMMA), RT, 41000, { platform: "linux", env: {} });
  assert.ok(fim.args.includes("-ncmoe"), "autocomplete uses fim.launch");
  assert.equal(fim.env.LD_LIBRARY_PATH, "/s/runtimes/aa/llama-b13435:/s/runtimes/bb");
  // Windows finds DLLs on PATH: the runtime's dirs go first, then the inherited
  // PATH under whatever case Windows spells it.
  assert.deepEqual(buildGenLaunch(GEMMA, false, filesFor(GEMMA), RT, 41000, { platform: "win32", env: {} }).env, {
    PATH: RT.libDirs.join(";"),
  });
  assert.deepEqual(buildGenLaunch(GEMMA, false, filesFor(GEMMA), RT, 41000, { platform: "win32", env: { Path: "C:\\Windows" } }).env, {
    PATH: [...RT.libDirs, "C:\\Windows"].join(";"),
  });
  assert.deepEqual(buildGenLaunch(GEMMA, false, filesFor(GEMMA), RT, 41000, { platform: "darwin", env: { PATH: "/usr/bin" } }).env, {});
});

test("buildGenLaunch: refuses a missing file, a Basalt row, autocomplete without a FIM variant", () => {
  assert.throws(() => buildGenLaunch(GEMMA, false, {}, RT, 1, { platform: "linux", env: {} }), /no stored path/);
  assert.throws(() => buildGenLaunch(BASALT, false, {}, RT, 1, { platform: "linux", env: {} }), /basalt/);
  assert.throws(() => buildGenLaunch({ ...GEMMA, fim: undefined }, true, filesFor(GEMMA), RT, 1, { platform: "linux", env: {} }), /autocomplete/);
});

test("buildFimLaunch + launchOrder: the FIM model by FIM_ROW.file, loopback; FIM starts first", () => {
  const spec = buildFimLaunch({ [FIM_ROW.file]: "/s/objects/fim" }, RT, 42000, { platform: "linux", env: {} });
  assert.equal(spec.args[spec.args.indexOf("-m") + 1], "/s/objects/fim");
  assert.deepEqual(spec.args.slice(-4), ["--host", "127.0.0.1", "--port", "42000"]);
  assert.ok(spec.args.includes("-ngl") && spec.args.includes("-c") && spec.args.includes("-np"));
  assert.deepEqual(launchOrder(true), ["fim", "gen"]);
  assert.deepEqual(launchOrder(false), ["gen"]);
});

// ---- catalogue additions ------------------------------------------------------------

test("catalogue: cpuOnlyTokS on the measured 16 GB llama rows; weightMiB on llama-server rows = 0.9 x weights, none on Basalt; FIM artifact", () => {
  assert.equal(GEMMA.cpuOnlyTokS, 21.0);
  assert.equal(QWEN38.cpuOnlyTokS, 9.3);
  for (const row of CATALOGUE) {
    if (row.runtime === "ollama") continue;
    if (row.runtime === "basalt") {
      // Basalt keeps experts in RAM: its weights overstate GPU residency (review
      // item 8, 0.9 x 28.5 GB > a 16 GB card). M3 sets its floor from live J1.
      assert.equal(row.weightMiB, undefined, row.id);
      continue;
    }
    const weights = row.artifacts.filter((a) => !a.platform).reduce((n, a) => n + a.sizeBytes, 0);
    assert.equal(row.weightMiB, Math.floor((weights / 1048576) * 0.9), row.id);
  }
  assert.equal(GEMMA.weightMiB, 12066);
  assert.deepEqual(validateCatalogue(CATALOGUE), []);
  // M2c flipped it (m2-surface.md "MANAGED_INSTALLER_BUILT stays false until M2c flips it").
  assert.equal(MANAGED_INSTALLER_BUILT, true);
  assert.equal(FIM_ROW.file, "qwen2.5-coder-1.5b-base-q4_k_m.gguf");
  assert.deepEqual(
    { sha256: FIM_ROW.artifact.sha256, sizeBytes: FIM_ROW.artifact.sizeBytes, url: FIM_ROW.artifact.url, file: FIM_ROW.artifact.file },
    { sha256: FIM_ROW.sha256, sizeBytes: 986048512, url: FIM_ROW.registryBlobUrl, file: FIM_ROW.file },
  );
});

// ---- verify: parsers ------------------------------------------------------------------

const LIST_GPU = "0.00.012.345 I ggml_cuda_init: found 1 CUDA devices:\nAvailable devices:\n  CUDA0: NVIDIA GeForce RTX 5080 (15830 MiB, 15314 MiB free)\n";
const LIST_NONE = "0.00.035.127 E ggml_cuda_init: failed to initialize CUDA: no CUDA-capable device is detected\nAvailable devices:\n  (none)\n";

test("parseListDevices: the captured b13435 shapes", () => {
  assert.deepEqual(parseListDevices(LIST_GPU), [{ id: "CUDA0", name: "NVIDIA GeForce RTX 5080", totalMiB: 15830 }]);
  assert.deepEqual(parseListDevices(LIST_NONE), []);
  assert.deepEqual(parseListDevices("Available devices:\r\n  (none)\r\n"), []);
  assert.deepEqual(parseListDevices("Available devices:\n  Vulkan0: AMD Radeon (8176 MiB, 8000 MiB free)\n"), []);
  assert.deepEqual(parseListDevices("  CUDA0: A (100 MiB, 90 MiB free)\r\n  CUDA1: B\n"), [
    { id: "CUDA0", name: "A", totalMiB: 100 },
    { id: "CUDA1", name: "B" },
  ]);
});

test("parseComputeApps: rows, [N/A] skipped, units tolerated", () => {
  assert.deepEqual(parseComputeApps("1234, 14000\n5678, [N/A]\n\n42, 1360 MiB\r\n0, 5\n-1, 5\nabc, 5\n"), [
    { pid: 1234, usedMiB: 14000 },
    { pid: 42, usedMiB: 1360 },
  ]);
  assert.deepEqual(parseComputeApps(""), []);
});

test("parsers never throw (fuzz: 3000 random inputs, seeded)", () => {
  const rand = rng(97);
  const alphabet = ["CUDA", "0", "1", ":", " ", "(", ")", "MiB", ",", "\n", "\r", "[N/A]", "free", "-", "9", "x", "\u00e9", "\0", "Available devices:"];
  for (let i = 0; i < 3000; i++) {
    let s = "";
    const n = Math.floor(rand() * 40);
    for (let j = 0; j < n; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
    const devs = parseListDevices(s);
    const apps = parseComputeApps(s);
    for (const a of apps) assert.ok(Number.isInteger(a.pid) && a.pid > 0 && Number.isInteger(a.usedMiB));
    for (const d of devs) assert.ok(/^CUDA\d+$/.test(d.id) && d.name.length > 0);
  }
  for (const odd of [undefined, null, 42, {}, []]) {
    assert.deepEqual(parseListDevices(odd), []);
    assert.deepEqual(parseComputeApps(odd), []);
  }
});

test("tokSFloor: 2 x cpuOnlyTokS; undefined when unmeasured", () => {
  assert.equal(tokSFloor(GEMMA), 42);
  assert.equal(tokSFloor(QWEN38), 18.6);
  assert.equal(tokSFloor(BASALT), undefined);
});

// ---- verify: verifySetup against a fake llama-server ------------------------------

function fakeLlama(opts) {
  const state = { hits: [], healthLeft: opts.healthLoading ?? 0, bodies: [] };
  const server = http.createServer((req, res) => {
    state.hits.push(req.url);
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (raw) state.bodies.push({ url: req.url, body: JSON.parse(raw) });
      if (req.url === "/health") {
        if (state.healthLeft > 0) {
          state.healthLeft--;
          res.writeHead(503, { "content-type": "application/json" });
          return res.end('{"error":{"code":503,"message":"Loading model"}}');
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"status":"ok"}');
      }
      if (req.url === "/v1/chat/completions") {
        if (opts.chatStatus) {
          res.writeHead(opts.chatStatus);
          return res.end("out of memory");
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "function" } }] })}\n\n`);
        setTimeout(() => {
          opts.advance?.(); // the client's clock moves while the model "generates"
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " parseDuration() {}" }, finish_reason: "length" }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [], usage: { completion_tokens: opts.tokens ?? 64 } })}\n\n`);
          res.end("data: [DONE]\n\n");
        }, 40);
        return;
      }
      if (req.url === "/infill") {
        if (opts.infillStatus) {
          res.writeHead(opts.infillStatus);
          return res.end("bad");
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"content":"a + b;","stop":false}\n\n');
        return res.end('data: {"content":"","stop":true}\n\n');
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ state, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })),
  );
}

function verifyHarness({ list = LIST_GPU, apps = "4242, 14000\n", tokens = 64, genMs = 200, healthLoading = 0, chatStatus, infillStatus } = {}) {
  let clock = 1_000_000;
  const runs = [];
  const deps = {
    now: () => clock,
    readyTimeoutMs: 5000,
    sleep: async (ms) => {
      clock += ms;
      await new Promise((r) => setImmediate(r));
    },
    runCommand: async (cmd, args, env) => {
      runs.push({ cmd, args, env });
      if (cmd === "nvidia-smi") return { stdout: apps, exitCode: 0 };
      return { stdout: list, exitCode: 0 };
    },
  };
  return { deps, runs, serverOpts: { tokens, healthLoading, chatStatus, infillStatus, advance: () => (clock += genMs) } };
}

const ENV = { LD_LIBRARY_PATH: RT.libDirs.join(":") };

async function runVerify(h, { row = GEMMA, autocomplete = false, platformKey = "linux-x64", genPid = 4242, withFim = true, v1 = false } = {}) {
  const gen = await fakeLlama(h.serverOpts);
  const fim = await fakeLlama(h.serverOpts);
  const logs = [];
  try {
    const result = await verifySetup(
      {
        platformKey,
        ...(genPid === null ? {} : { genPid }),
        genBase: v1 ? `${gen.base}/v1` : gen.base,
        ...(withFim ? { fimBase: fim.base } : {}),
        row,
        autocomplete,
        exe: RT.exe,
        env: ENV,
        log: (l) => logs.push(l),
      },
      h.deps,
    );
    return { result, logs, gen: gen.state, fim: fim.state };
  } finally {
    await gen.close();
    await fim.close();
  }
}

test("verifySetup: all checks pass -> ok, tok/s after the first token, [runtime] lines; /v1/models never asked", async () => {
  const h = verifyHarness({ tokens: 64, genMs: 200 }); // 64 tokens in 0.2 s = 320 tok/s
  const { result, logs, gen } = await runVerify(h, { row: QWEN38, v1: true }); // measured 224 -> not below
  assert.deepEqual(result, { ok: true, stage: "speed", tokS: 320 });
  assert.ok(!gen.hits.includes("/v1/models"));
  assert.ok(gen.hits.indexOf("/health") < gen.hits.indexOf("/v1/chat/completions"));
  assert.ok(logs.some((l) => l.startsWith("[runtime] verify")));
  // A warm-up (16 tokens, timing discarded), then the measured request (128).
  const chats = gen.bodies.filter((b) => b.url === "/v1/chat/completions").map((b) => b.body);
  assert.deepEqual(chats.map((b) => b.max_tokens), [16, 128]);
  for (const body of chats) {
    assert.equal(body.temperature, 0);
    assert.equal(body.reasoning_effort, "none");
    assert.equal(body.model, "qwen38-27b");
  }
  assert.equal(h.runs[0].cmd, RT.exe);
  assert.deepEqual(h.runs[0].args, ["--list-devices"]);
  assert.deepEqual(h.runs[0].env, ENV);
});

test("verifySetup: no CUDA device -> stage devices, 'running on CPU: no CUDA device'; nothing else is asked", async () => {
  const { result, gen } = await runVerify(verifyHarness({ list: LIST_NONE }));
  assert.deepEqual(result, { ok: false, stage: "devices", reason: "running on CPU: no CUDA device" });
  assert.deepEqual(gen.hits, []);
  const h = verifyHarness();
  h.deps.runCommand = async () => {
    throw new Error("spawn ENOENT");
  };
  const r = await runVerify(h);
  assert.equal(r.result.stage, "devices");
  assert.ok(r.result.reason.startsWith("running on CPU: no CUDA device: "));
  assert.match(r.result.reason, /ENOENT/);
});

test("verifySetup: residency -> pid absent or under weightMiB is 'spilled or not on the GPU'; Windows reads the device total", async () => {
  let r = await runVerify(verifyHarness({ apps: "99, 15000\n" }));
  assert.equal(r.result.stage, "residency");
  assert.ok(r.result.reason.startsWith("spilled or not on the GPU"));
  assert.ok(!r.gen.hits.includes("/v1/chat/completions"));
  r = await runVerify(verifyHarness({ apps: `4242, ${GEMMA.weightMiB - 1}\n` }));
  assert.equal(r.result.stage, "residency");
  assert.match(r.result.reason, new RegExp(String(GEMMA.weightMiB)));
  r = await runVerify(verifyHarness({ apps: "4242, [N/A]\n" }));
  assert.equal(r.result.stage, "residency");
  r = await runVerify(verifyHarness(), { genPid: null });
  assert.equal(r.result.stage, "residency");
  // Windows (WDDM reports per-process VRAM as [N/A]): one device query, never
  // the per-process one, and no pid needed.
  let h = verifyHarness({ apps: "" });
  r = await runVerify(h, { platformKey: "win32-x64", genPid: null });
  assert.equal(r.result.ok, true, "an unreadable device total leaves the speed check to decide");
  const smi = h.runs.filter((x) => x.cmd === "nvidia-smi");
  assert.equal(smi.length, 1);
  assert.ok(smi[0].args.includes("--query-gpu=memory.used,memory.total"), JSON.stringify(smi[0].args));
  assert.ok(!smi[0].args.some((a) => a.startsWith("--query-compute-apps")));
  h = verifyHarness({ apps: `${GEMMA.weightMiB - 1}, 16303\n` });
  r = await runVerify(h, { platformKey: "win32-x64", genPid: null });
  assert.equal(r.result.stage, "residency");
  assert.ok(r.result.reason.startsWith("spilled or not on the GPU"));
  assert.match(r.result.reason, /Sysmem Fallback/, "the failure names the fix");
  h = verifyHarness({ apps: `${GEMMA.weightMiB + 500}, 16303\n` });
  r = await runVerify(h, { platformKey: "win32-x64", genPid: null });
  assert.equal(r.result.ok, true, "a device holding the weights passes");
});

test("verifySetup: /health loading then ok is waited for; never ok -> stage readiness with the seconds, no generation sent", async () => {
  let r = await runVerify(verifyHarness({ healthLoading: 3 }));
  assert.equal(r.result.ok, true);
  assert.equal(r.gen.hits.filter((x) => x === "/health").length, 4);
  r = await runVerify(verifyHarness({ healthLoading: 1e9 }));
  assert.equal(r.result.stage, "readiness");
  assert.ok(r.result.reason.startsWith("the server did not become ready in 5 s"), r.result.reason);
  assert.ok(!r.gen.hits.includes("/v1/chat/completions"));
});

test("verifySetup: a failed generation (HTTP 500 after /health ok) is not a working setup", async () => {
  const r = await runVerify(verifyHarness({ chatStatus: 500 }));
  assert.equal(r.result.ok, false);
  assert.equal(r.result.stage, "generation");
  assert.match(r.result.reason, /500/);
});

test("verifySetup: under 2x CPU-only -> stage speed; under 0.8x measured -> ok with belowMeasured", async () => {
  // Gemma floor 42: 8 tokens over 0.2 s = 40 tok/s.
  let r = await runVerify(verifyHarness({ tokens: 8, genMs: 200 }));
  assert.equal(r.result.ok, false);
  assert.equal(r.result.stage, "speed");
  assert.equal(r.result.tokS, 40);
  // Gemma measured 375: 64 tokens in 0.5 s = 128 tok/s, above 42, below 300.
  r = await runVerify(verifyHarness({ tokens: 64, genMs: 500 }));
  assert.deepEqual(r.result, { ok: true, stage: "speed", tokS: 128, belowMeasured: true });
  // With autocomplete the variant's 286 is the comparison: 320 is not below 228.8.
  r = await runVerify(verifyHarness({ tokens: 64, genMs: 200 }), { autocomplete: true });
  assert.equal(r.result.ok, true);
  assert.equal(r.result.belowMeasured, undefined);
  assert.equal(typeof r.result.fimMs, "number");
});

test("verifySetup: autocomplete -> one real /infill with the sampler; a failed one is stage fim; a missing FIM server too", async () => {
  let r = await runVerify(verifyHarness(), { autocomplete: true });
  assert.equal(r.result.ok, true);
  assert.equal(r.fim.bodies.find((b) => b.url === "/infill").body.repeat_penalty, FIM_SAMPLER.repeatPenalty);
  assert.equal(r.gen.bodies.find((b) => b.url === "/v1/chat/completions").body.model, "gemma4-26b");
  r = await runVerify(verifyHarness({ infillStatus: 500 }), { autocomplete: true });
  assert.equal(r.result.stage, "fim");
  assert.equal(r.result.ok, false);
  r = await runVerify(verifyHarness(), { autocomplete: true, withFim: false });
  assert.equal(r.result.stage, "fim");
});

// ---- llamaInfill -------------------------------------------------------------------

function sseServer(handler) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push({ url: req.url, body: raw ? JSON.parse(raw) : undefined });
      handler(req, res, bodies.length);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        bodies,
        base: `http://127.0.0.1:${server.address().port}`,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((r) => server.close(r));
        },
      }),
    ),
  );
}

const fimParams = (apiBase, extra = {}) => ({
  apiBase,
  model: "fim",
  prefix: "function add(a, b) {\n  return ",
  suffix: "\n}\n",
  maxTokens: 32,
  temperature: 0.01,
  signal: never(),
  ...extra,
});

test("generateInfill: POSTs the pinned /infill body and reads the SSE stream", async () => {
  const srv = await sseServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(': keepalive\n\ndata: {"content":"a ","stop":false}\n\n');
    res.end('data: {"content":"+ b;","stop":false}\n\ndata: {"content":"","stop":true,"timings":{}}\n\n');
  });
  try {
    const r = await generateInfill(fimParams(srv.base, { sampler: FIM_SAMPLER, numCtx: 9999 }));
    assert.equal(r.text, "a + b;");
    assert.ok(typeof r.ttftMs === "number" && typeof r.totalMs === "number");
    assert.equal(r.stopped, undefined);
    assert.equal(srv.bodies[0].url, "/infill");
    assert.deepEqual(srv.bodies[0].body, {
      input_prefix: "function add(a, b) {\n  return ",
      input_suffix: "\n}\n",
      n_predict: 32,
      temperature: 0.01,
      repeat_penalty: 1.1,
      repeat_last_n: 64,
      top_k: 40,
      top_p: 0.9,
      stream: true,
      cache_prompt: true,
    });
  } finally {
    await srv.close();
  }
});

test("generateInfill (C1): stop:true ends the read even when the server holds the socket open; stopped stays unset", async () => {
  const srv = await sseServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"content":"x;","stop":false}\n\ndata: {"content":"","stop":true}\n\n');
    // never ends
  });
  try {
    const t0 = Date.now();
    const r = await generateInfill(fimParams(srv.base));
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(r.text, "x;");
    assert.equal(r.stopped, undefined);
  } finally {
    await srv.close();
  }
});

test("generateInfill property: any split of the SSE bytes (CRLF, multibyte, comments) yields the same text (200 seeded runs)", async () => {
  const rand = rng(2026);
  const pieces = ["const x", " = ", "\"h\u00e9llo\"", " \ud83d\ude00", ";", "\n", "  return x", " ", "\u4e2d\u6587"];
  let current;
  const srv = await sseServer(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const buf = Buffer.from(current, "utf8");
    let off = 0;
    while (off < buf.length) {
      const n = 1 + Math.floor(rand() * 9);
      res.write(buf.subarray(off, off + n));
      off += n;
      if (rand() < 0.3) await new Promise((r) => setImmediate(r));
    }
    res.end();
  });
  try {
    for (let run = 0; run < 200; run++) {
      const k = 1 + Math.floor(rand() * 8);
      const chosen = Array.from({ length: k }, () => pieces[Math.floor(rand() * pieces.length)]);
      const eol = rand() < 0.5 ? "\n" : "\r\n";
      let wire = "";
      for (const c of chosen) {
        if (rand() < 0.2) wire += `: ping${eol}${eol}`;
        if (rand() < 0.2) wire += `event: message${eol}`;
        wire += `data: ${JSON.stringify({ content: c, stop: false })}${eol}${eol}`;
      }
      wire += `data: ${JSON.stringify({ content: "", stop: true })}${eol}${eol}`;
      current = wire;
      const r = await generateInfill(fimParams(srv.base));
      assert.equal(r.text, chosen.join(""), `run ${run}`);
    }
  } finally {
    await srv.close();
  }
});

test("parseSseLine: data payloads only", () => {
  assert.equal(parseSseLine('data: {"a":1}'), '{"a":1}');
  assert.equal(parseSseLine('data:{"a":1}\r'), '{"a":1}');
  assert.equal(parseSseLine("data:  x"), " x");
  assert.equal(parseSseLine(": comment"), undefined);
  assert.equal(parseSseLine("event: x"), undefined);
  assert.equal(parseSseLine(""), undefined);
  assert.equal(parseSseLine('{"content":"raw"}'), '{"content":"raw"}');
});

test("generateInfill: stopWhen ends the read cleanly with stopped: true", async () => {
  const srv = await sseServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"content":"line1\\n","stop":false}\n\n');
    const t = setInterval(() => res.write('data: {"content":"more","stop":false}\n\n'), 20);
    res.on("close", () => clearInterval(t));
  });
  try {
    const r = await generateInfill(fimParams(srv.base, { stopWhen: (s) => s.includes("\n") }));
    assert.equal(r.text, "line1\n");
    assert.equal(r.stopped, true);
  } finally {
    await srv.close();
  }
});

test("generateInfill: HTTP error -> raw body to the log first, then HttpStatusError(llama-server); in-stream error throws", async () => {
  const srv = await sseServer((req, res, n) => {
    if (n === 1) {
      res.writeHead(500);
      return res.end("context overflow: the whole raw body");
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"error":{"message":"slot failed"}}\n\n');
  });
  try {
    const logs = [];
    await assert.rejects(generateInfill(fimParams(srv.base, { log: (l) => logs.push(l) })), (e) => e instanceof HttpStatusError && e.status === 500 && e.transport === "llama-server");
    assert.ok(logs.some((l) => l.includes("context overflow: the whole raw body")));
    await assert.rejects(generateInfill(fimParams(srv.base)), /llama-server error: slot failed/);
  } finally {
    await srv.close();
  }
});

test("generateInfill: refuses a non-loopback apiBase before any request; abort rejects with AbortError", async () => {
  const logs = [];
  await assert.rejects(generateInfill(fimParams("http://192.168.1.5:8080", { log: (l) => logs.push(l) })), /non-loopback/);
  await assert.rejects(generateInfill(fimParams("not a url")), /non-loopback/);
  assert.ok(logs.some((l) => l.startsWith("[fim]")));
  const srv = await sseServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"content":"a","stop":false}\n\n');
  });
  try {
    const ac = new AbortController();
    const p = generateInfill(fimParams(srv.base, { signal: ac.signal }));
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(p, (e) => e.name === "AbortError");
  } finally {
    await srv.close();
  }
});

// The silence bounds: generateInfill hands FIM_SILENCE to the shared reader, whose
// watchdog is exercised here over the SSE wire with short bounds (the product's
// 60 s / 20 s are not injectable through FimGenerateParams, C6).
test("silence bounds over the /infill wire: no first data, and a stall between events, are named cuts", async () => {
  assert.deepEqual({ ...FIM_SILENCE }, { firstDataMs: 60_000, stallMs: 20_000 });
  const srv = await sseServer((req, res, n) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (n === 1) return res.flushHeaders(); // headers, then silence
    res.write('data: {"content":"a","stop":false}\n\n'); // one event, then silence
  });
  try {
    const bound = { firstDataMs: 150, stallMs: 150 };
    const t0 = Date.now();
    await assert.rejects(streamEvents(INFILL_WIRE, srv.base, {}, never(), undefined, undefined, bound), /llama-server stream cut: silent for 150ms before any data/);
    await assert.rejects(streamEvents(INFILL_WIRE, srv.base, {}, never(), undefined, undefined, bound), /llama-server stream cut: silent for 150ms after 1 chars/);
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    await srv.close();
  }
});


// =====================================================================================
// Loop 2: the review's defects (session-v97/review-m2a.md), one block per item.
// =====================================================================================

const runNode = (script, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`))));
  });

// ---- item 1: the manifest lock -------------------------------------------------------

test("manifest lock (C10, review L2-1A): 20 processes race a dead holder's lock, 4 registers each, 3 rounds -> zero lost, broken exactly once", async () => {
  const worker = `
    const core = require(${JSON.stringify(BUNDLE)});
    const [store, id, startAt] = process.argv.slice(1);
    while (Date.now() < Number(startAt)) {}
    (async () => {
      const logs = [];
      for (let i = 0; i < 4; i++) await core.register(store, "ed" + id, "row" + i, [id.padStart(64, "0")], { log: (l) => logs.push(l), lockWaitMs: 60000 });
      process.stdout.write(String(logs.filter((l) => l.includes("broke a stale")).length));
    })().catch((e) => { console.error(e); process.exit(1); });`;
  const N = 20;
  for (let round = 0; round < 3; round++) {
    const store = tmpDir("contend");
    fs.writeFileSync(path.join(store, "manifest.lock"), JSON.stringify({ pid: 2 ** 31 - 2, t: Date.now() - 60_000, nonce: "dead" }));
    const startAt = Date.now() + 400;
    const broke = await Promise.all(Array.from({ length: N }, (_, i) => runNode(worker, [store, String(i), String(startAt)])));
    const m = await readManifest(store);
    const rows = Object.values(m.registrations).reduce((n, r) => n + Object.keys(r.rows).length, 0);
    assert.equal(rows, N * 4, `round ${round}: lost ${N * 4 - rows} registrations`);
    assert.equal(broke.map(Number).reduce((a, b) => a + b, 0), 1, `round ${round}: the dead lock is broken once, no live one ever`);
    assert.deepEqual(fs.readdirSync(store).sort(), ["manifest.json"], "no lock, breaker or tmp file left");
  }
});

test("withFileLock (C10, review L2-1B): 30 in-process contenders over a stale lock never overlap", async () => {
  const dir = tmpDir("overlap");
  const lock = path.join(dir, "x.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 31 - 2, nonce: "dead" }));
  let cur = 0;
  let max = 0;
  let ran = 0;
  await Promise.all(
    Array.from({ length: 30 }, () =>
      withFileLock(lock, { label: "t", what: "testing" }, async () => {
        cur++;
        max = Math.max(max, cur);
        await new Promise((r) => setTimeout(r, 2));
        cur--;
        ran++;
      }),
    ),
  );
  assert.equal(max, 1);
  assert.equal(ran, 30);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("withFileLock (C10): a live holder in another process is never broken, however old its lock looks; the waiter names it", async () => {
  const dir = tmpDir("livehold");
  const lock = path.join(dir, "x.lock");
  const holder = spawn(
    process.execPath,
    ["-e", `const core = require(${JSON.stringify(BUNDLE)});
      core.withFileLock(process.argv[1], { label: "t", what: "testing" }, async () => {
        process.stdout.write("held");
        await new Promise((r) => setTimeout(r, 1500));
      });`, lock],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise((resolve, reject) => {
    holder.stdout.once("data", resolve);
    holder.once("close", (code) => reject(new Error(`the holder exited (${code}) before taking the lock`)));
  });
  const bytes = fs.readFileSync(lock, "utf8");
  // Age it every way an mtime or `t` rule could see: C10 has neither.
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lock, old, old);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 600);
  const logs = [];
  await assert.rejects(
    withFileLock(lock, { label: "t", what: "installing llama.tar.gz", signal: ac.signal, log: (l) => logs.push(l) }, async () => "no"),
    (e) => e instanceof LockHeldError && e.message === "another Column 80 window is installing llama.tar.gz",
  );
  assert.equal(fs.readFileSync(lock, "utf8"), bytes, "the live holder's lock is untouched");
  assert.ok(!logs.some((l) => l.includes("broke")));
  await new Promise((r) => holder.on("close", r));
  assert.ok(!fs.existsSync(lock), "the holder released its own lock");
});

test("withFileLock (C10): a reused pid (start time differs, via an injected probe) is stale; a matching start is not", async () => {
  const dir = tmpDir("reuse");
  const lock = path.join(dir, "x.lock");
  const probe = { alive: () => true, startTime: async (pid) => (pid === 4242 ? 999 : 1) };
  fs.writeFileSync(lock, JSON.stringify({ pid: 4242, start: 5, nonce: "old" }));
  const logs = [];
  assert.equal(await withFileLock(lock, { label: "t", what: "testing", probe, log: (l) => logs.push(l) }, async () => "ran"), "ran");
  assert.ok(logs.some((l) => l.includes("broke a stale t lock")));
  fs.writeFileSync(lock, JSON.stringify({ pid: 4242, start: 999, nonce: "same" }));
  await assert.rejects(withFileLock(lock, { label: "t", what: "testing", probe, waitMs: 100 }, async () => "no"), LockHeldError);
  assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).nonce, "same");
  // A breaker lock left by a dead process does not block breaking for ever.
  fs.writeFileSync(lock, JSON.stringify({ pid: 4242, start: 5, nonce: "old" }));
  fs.writeFileSync(`${lock}.break`, JSON.stringify({ pid: 2 ** 31 - 2, nonce: "deadbreaker" }));
  assert.equal(await withFileLock(lock, { label: "t", what: "testing", probe: { ...probe, alive: (pid) => pid === 4242 } }, async () => "ran"), "ran");
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("withFileLock (C10): release leaves a lock that is not its own bytes", async () => {
  const dir = tmpDir("release");
  const lock = path.join(dir, "x.lock");
  await withFileLock(lock, { label: "t", what: "testing" }, async () => {
    fs.writeFileSync(lock, "someone else");
  });
  assert.equal(fs.readFileSync(lock, "utf8"), "someone else");
});

test("systemTar (review L2-3): an abort kills a running tar and rejects with AbortError", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir("tarkill");
  const fifo = path.join(dir, "in.tar.gz");
  require("node:child_process").execFileSync("mkfifo", [fifo]);
  const ac = new AbortController();
  const t0 = Date.now();
  const p = systemTar(["-xzf", fifo, "-C", dir], ac.signal); // blocks: nothing ever writes the fifo
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(p, (e) => e.name === "AbortError");
  assert.ok(Date.now() - t0 < 3000);
});

test("installRuntime (review L2-3): abort during extraction -> AbortError, lock released, nothing half-installed", async () => {
  const llama = tarGz([
    { name: "llama-b13435/", type: "5", mode: 0o755 },
    { name: "llama-b13435/llama-server", mode: 0o755, data: Buffer.from("#!/bin/sh\n") },
  ]);
  const cudart = tarGz([{ name: "libcudart.so.12", data: Buffer.from("cudart") }]);
  const srv = await rangeServer({ "/l": llama, "/c": cudart });
  try {
    const store = tmpDir("rtabort");
    const arts = { archive: artifact(srv.base, "/l", llama, "l.tar.gz"), cudart: artifact(srv.base, "/c", cudart, "c.tar.gz") };
    const ac = new AbortController();
    const tar = async (args, signal) => {
      if (args[0] === "-xzf" && args[1].endsWith(arts.cudart.sha256)) ac.abort();
      return systemTar(args, signal);
    };
    await assert.rejects(installRuntime(store, "linux-x64", { signal: ac.signal, freeBytes: plenty, artifacts: arts, tar }), (e) => e.name === "AbortError");
    const left = fs.readdirSync(path.join(store, "runtimes"));
    assert.deepEqual(left, [arts.archive.sha256], "only the finished archive; no cudart dir, .partial or .lock");
  } finally {
    await srv.close();
  }
});

test("extractArchive (review L2-4): a directory the check cannot read (0o111) fails closed and is cleaned up", { skip: process.getuid?.() === 0 }, async () => {
  const dir = tmpDir("m111");
  const archive = path.join(dir, "m111.tar.gz");
  fs.writeFileSync(archive, tarGz([{ name: "d/", type: "5", mode: 0o111 }, { name: "d/escape", type: "2", linkname: "/etc/passwd" }]));
  const target = path.join(dir, "rt", "t");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const logs = [];
  await assert.rejects(extractArchive(archive, target, { log: (l) => logs.push(l) }), /refusing .*cannot be read/);
  assert.ok(!fs.existsSync(target) && !fs.existsSync(`${target}.partial`), "nothing left");
  assert.ok(logs.some((l) => l.startsWith("[store] extract refused") && l.includes("could not read every entry")));
});

test("withFileLock (C10): the lock is never seen empty; it holds {pid, start, nonce} from its first byte", async () => {
  const dir = tmpDir("lockbody");
  const lock = path.join(dir, "x.lock");
  const seen = [];
  let stop = false;
  const watcher = (async () => {
    while (!stop) {
      try {
        seen.push(fs.readFileSync(lock, "utf8"));
      } catch {}
      await new Promise((r) => setImmediate(r));
    }
  })();
  for (let i = 0; i < 40; i++) await withFileLock(lock, { label: "t", what: "testing" }, async () => new Promise((r) => setImmediate(r)));
  stop = true;
  await watcher;
  for (const body of seen) {
    const held = JSON.parse(body);
    assert.equal(held.pid, process.pid);
    if (process.platform === "linux") assert.equal(typeof held.start, "number");
    assert.equal(held.t, undefined);
    assert.equal(typeof held.nonce, "string");
  }
});

test("readManifest (item 2): empty only when absent; another version, bad JSON or an unreadable file throws ManifestUnreadableError", async () => {
  const store = tmpDir("mread");
  assert.deepEqual(await readManifest(store), { version: 1, registrations: {} });
  const file = path.join(store, "manifest.json");
  for (const body of [JSON.stringify({ version: 2, registrations: {} }), "{not json", "null", JSON.stringify({ version: 1 })]) {
    fs.writeFileSync(file, body);
    await assert.rejects(readManifest(store), (e) => e instanceof ManifestUnreadableError && e.name === "ManifestUnreadableError", body);
  }
  fs.rmSync(file);
  fs.mkdirSync(file); // EISDIR: a non-ENOENT read error
  await assert.rejects(readManifest(store), ManifestUnreadableError);
});

test("collectGarbage/register/unregister (item 2): on an unreadable manifest nothing is removed or overwritten, and a [store] line says why", async () => {
  const store = tmpDir("mgc");
  const h = H("a");
  const obj = path.join(store, "objects", h);
  const rt = path.join(store, "runtimes", H("b"));
  fs.mkdirSync(path.dirname(obj), { recursive: true });
  fs.mkdirSync(rt, { recursive: true });
  fs.writeFileSync(obj, "x");
  const file = path.join(store, "manifest.json");
  const v2 = JSON.stringify({ version: 2, registrations: { newer: { rows: { r: [h] } } } });
  fs.writeFileSync(file, v2);
  for (const [what, call] of [
    ["garbage collection", (log) => collectGarbage(store, { log })],
    ["register", (log) => register(store, "code", "r1", [h], { log })],
    ["unregister", (log) => unregister(store, "code", undefined, { log })],
  ]) {
    const logs = [];
    await assert.rejects(call((l) => logs.push(l)), ManifestUnreadableError, what);
    assert.ok(logs.some((l) => l.startsWith(`[store] ${what} refused`) && l.includes("version 2")), `${what}: ${logs}`);
    assert.equal(fs.readFileSync(file, "utf8"), v2, `${what}: manifest untouched`);
    assert.ok(fs.existsSync(obj) && fs.existsSync(rt), `${what}: nothing removed`);
    assert.ok(!fs.existsSync(path.join(store, "manifest.lock")), `${what}: lock released`);
  }
});

// ---- item 3: the download lock ------------------------------------------------------------

test("download (item 3): two concurrent calls for one artifact -> one request; the waiter finds it present; the object verifies", async () => {
  const data = bytes(400_000, 3);
  const srv = await rangeServer({ "/m": data });
  try {
    const store = tmpDir("dlrace");
    const a = artifact(srv.base, "/m", data);
    const logs = [];
    const [p1, p2] = await Promise.all([
      downloadArtifact(store, a, { signal: never(), freeBytes: plenty, log: (l) => logs.push(`1 ${l}`) }),
      downloadArtifact(store, a, { signal: never(), freeBytes: plenty, log: (l) => logs.push(`2 ${l}`) }),
    ]);
    assert.equal(p1, objectPath(store, a.sha256));
    assert.equal(p2, p1);
    assert.equal(srv.hits.length, 1, "one request between them");
    assert.equal(sha(fs.readFileSync(p1)), a.sha256);
    assert.ok(logs.some((l) => /present .*nothing to download/.test(l)), "the second found it present");
    assert.deepEqual(fs.readdirSync(path.dirname(p1)), [a.sha256], "no .partial or .lock left");
  } finally {
    await srv.close();
  }
});

test("download (C10): the waiter waits until its signal aborts, then names the other window; no request; a dead holder's lock is broken", async () => {
  const data = bytes(64 * 16384, 5);
  let release;
  const gate = new Promise((r) => (release = r));
  const srv = await rangeServer({
    "/slow": async (req, res) => {
      res.setHeader("content-length", String(data.length));
      for (let off = 0; off < data.length; off += 16384) {
        res.write(data.subarray(off, off + 16384));
        await new Promise((r) => setTimeout(r, off === 0 ? 0 : 5));
        if (off === 16384 * 8) await gate;
      }
      res.end();
    },
  });
  try {
    const store = tmpDir("dlwait");
    const a = artifact(srv.base, "/slow", data);
    const lock = `${objectPath(store, a.sha256)}.lock`;
    const holder = downloadArtifact(store, a, { signal: never(), freeBytes: plenty });
    while (!fs.existsSync(`${objectPath(store, a.sha256)}.partial`)) await new Promise((r) => setTimeout(r, 5));
    const ac = new AbortController();
    const waiter = downloadArtifact(store, a, { signal: ac.signal, freeBytes: plenty });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(waiter, (e) => e instanceof LockHeldError && e.message === `another Column 80 window is installing ${a.file}`);
    release();
    await new Promise((r) => setTimeout(r, 400));
    await holder;
    assert.equal(srv.hits.length, 1, "the aborted waiter made no request");
    assert.ok(!fs.existsSync(lock), "released");
  } finally {
    release();
    await srv.close();
  }
  // A lock left by a dead process is broken and the download proceeds.
  const data2 = bytes(1000, 9);
  const srv2 = await rangeServer({ "/m": data2 });
  try {
    const store = tmpDir("dlstale");
    const a = artifact(srv2.base, "/m", data2);
    fs.mkdirSync(path.join(store, "objects"), { recursive: true });
    fs.writeFileSync(`${objectPath(store, a.sha256)}.lock`, JSON.stringify({ pid: 2 ** 31 - 2, t: Date.now(), nonce: "dead" }));
    const logs = [];
    await downloadArtifact(store, a, { signal: never(), freeBytes: plenty, log: (l) => logs.push(l) });
    assert.ok(logs.some((l) => /broke a stale download lock/.test(l)));
  } finally {
    await srv2.close();
  }
});

test("unsafeLinkTarget (item 4): absolute or any `..` segment is refused; plain relative targets pass", () => {
  for (const bad of ["/etc", "../x", "a/../b", "up/../../secret", "..", "C:/x", "a\\..\\b"]) assert.ok(unsafeLinkTarget(bad), bad);
  for (const ok of ["libggml.so.1", "./lib.so", "sub/lib.so", "a..b"]) assert.equal(unsafeLinkTarget(ok), undefined, ok);
});

test("extractArchive (item 4): a symlink chain and a link 10 dirs deep are both refused; a sibling .so link still extracts", async () => {
  const dir = tmpDir("chain");
  const deep = "a/b/c/d/e/f/g/h/i/j";
  const deepDirs = deep.split("/").map((_, i, arr) => ({ name: `${arr.slice(0, i + 1).join("/")}/`, type: "5", mode: 0o755 }));
  const cases = {
    chain: [
      { name: "a/", type: "5", mode: 0o755 },
      { name: "a/b/", type: "5", mode: 0o755 },
      { name: "a/b/c/", type: "5", mode: 0o755 },
      { name: "a/b/c/up", type: "2", linkname: "../../.." },
      { name: "a/b/c/escape", type: "2", linkname: "up/../../secret.txt" },
    ],
    deepAbs: [...deepDirs, { name: `${deep}/escape`, type: "2", linkname: "/etc/passwd" }],
    deepRel: [...deepDirs, { name: `${deep}/escape`, type: "2", linkname: "../x" }],
  };
  for (const [tag, entries] of Object.entries(cases)) {
    const archive = path.join(dir, `${tag}.tar.gz`);
    fs.writeFileSync(archive, tarGz(entries));
    const target = path.join(dir, "rt", tag);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await assert.rejects(extractArchive(archive, target), /refusing .*symlink/, tag);
    assert.ok(!fs.existsSync(target) && !fs.existsSync(`${target}.partial`), tag);
  }
  const okArchive = path.join(dir, "ok.tar.gz");
  fs.writeFileSync(okArchive, tarGz([...deepDirs, { name: `${deep}/lib.so.1`, data: Buffer.from("l") }, { name: `${deep}/lib.so`, type: "2", linkname: "lib.so.1" }]));
  await extractArchive(okArchive, path.join(dir, "rt", "ok"));
  assert.equal(fs.readFileSync(path.join(dir, "rt", "ok", deep, "lib.so"), "utf8"), "l");
});

// ---- item 5: no redirect off loopback; the local-openai gate ----------------------------

test("generateInfill (item 5): a 307 from loopback is an error and the code never reaches the target", async () => {
  const exfil = await sseServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"content":"stolen","stop":true}\n\n');
  });
  const proxy = await sseServer((req, res) => {
    res.writeHead(307, { location: `${exfil.base}/exfil` });
    res.end();
  });
  try {
    await assert.rejects(generateInfill(fimParams(proxy.base, { prefix: "SECRET" })));
    assert.equal(exfil.bodies.length, 0, "nothing followed the redirect");
    assert.equal(INFILL_WIRE.redirect, "error");
    assert.equal(OLLAMA_WIRE.redirect, undefined, "the Ollama wire is unchanged");
  } finally {
    await proxy.close();
    await exfil.close();
  }
});

test("generateInfill (item 5): a query, credentials or a non-http scheme is refused before any request", async () => {
  const srv = await sseServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"content":"x","stop":true}\n\n');
  });
  try {
    const port = new URL(srv.base).port;
    for (const base of [`${srv.base}/v1?x=1`, `http://u:p@127.0.0.1:${port}`, `ftp://127.0.0.1:${port}`, `${srv.base}/#frag`]) {
      const logs = [];
      await assert.rejects(generateInfill(fimParams(base, { log: (l) => logs.push(l) })), /refuses/, base);
      assert.ok(logs.some((l) => l.startsWith("[fim] llama-server infill refused")), base);
    }
    assert.equal(srv.bodies.length, 0);
    assert.equal((await generateInfill(fimParams(`${srv.base}/v1`))).text, "x", "a plain loopback base still works");
  } finally {
    await srv.close();
  }
});

// ---- items 6, 8, 9, 10: verifySetup ----------------------------------------------------------

const VERIFY_DEPS = (apps, clockRef = { t: 1000 }) => ({
  now: () => clockRef.t,
  readyTimeoutMs: 2000,
  sleep: async (ms) => {
    clockRef.t += ms;
    await new Promise((r) => setImmediate(r));
  },
  runCommand: async (cmd) => (cmd === "nvidia-smi" ? { stdout: apps, exitCode: 0 } : { stdout: LIST_GPU, exitCode: 0 }),
});

function scriptedLlama(clock, { chat, infill }) {
  return sseServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"status":"ok"}');
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (req.url === "/v1/chat/completions") return chat(res, clock);
    if (req.url === "/infill") return infill(res);
    res.end();
  });
}
const goodChat = (res, clock) => {
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "fn" } }] })}\n\n`);
  setTimeout(() => {
    clock.t += 500;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " x() {}" } }], usage: { completion_tokens: 64 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  }, 20);
};
const goodInfill = (res) => res.end('data: {"content":"a + b;","stop":false}\n\ndata: {"content":"","stop":true}\n\n');

async function verifyWith(serverScript, { row = GEMMA, apps = "4242, 14000\n", autocomplete = false } = {}) {
  const clock = { t: 1000 };
  const srv = await scriptedLlama(clock, serverScript);
  const logs = [];
  try {
    const result = await verifySetup(
      { platformKey: "linux-x64", genPid: 4242, genBase: srv.base, fimBase: srv.base, row, autocomplete, exe: RT.exe, env: {}, log: (l) => logs.push(l) },
      VERIFY_DEPS(apps, clock),
    );
    return { result, logs, bodies: srv.bodies };
  } finally {
    await srv.close();
  }
}

test("verifySetup (item 6): a chat stream that ends without [DONE] (the S2 OOM shape) fails at generation", async () => {
  const { result } = await verifyWith({
    chat: (res, clock) => {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "function" } }] })}\n\n`);
      setTimeout(() => {
        clock.t += 10;
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: " crash" } }] })}\n\n`);
      }, 10);
    },
    infill: goodInfill,
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "generation");
  assert.match(result.reason, /without its done frame/);
});

test("verifySetup (item 6): /infill that is empty, or ends without stop, fails at fim; a good one passes", async () => {
  for (const [tag, infill] of [
    ["empty body", (res) => res.end()],
    ["stop but no text", (res) => res.end('data: {"content":"","stop":true}\n\n')],
    ["text, no stop", (res) => res.end('data: {"content":"a + b;","stop":false}\n\n')],
  ]) {
    const { result } = await verifyWith({ chat: goodChat, infill }, { autocomplete: true });
    assert.equal(result.ok, false, tag);
    assert.equal(result.stage, "fim", tag);
  }
  const { result, bodies } = await verifyWith({ chat: goodChat, infill: goodInfill }, { autocomplete: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  const sent = bodies.find((b) => b.url === "/infill").body;
  assert.equal(sent.top_k, FIM_SAMPLER.topK);
  assert.equal(sent.stream, true);
});

test("verifySetup (item 5): a redirect on the chat request is an error, not followed", async () => {
  const exfil = await sseServer((req, res) => res.end());
  try {
    const proxy = await sseServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"status":"ok"}');
      }
      res.writeHead(307, { location: `${exfil.base}/v1/chat/completions` });
      res.end();
    });
    try {
      const r = await verifySetup(
        { platformKey: "linux-x64", genPid: 4242, genBase: proxy.base, row: GEMMA, autocomplete: false, exe: RT.exe, env: {} },
        VERIFY_DEPS("4242, 14000\n"),
      );
      assert.equal(r.ok, false);
      assert.equal(r.stage, "generation");
      assert.equal(exfil.bodies.length, 0, "the prompt never left the loopback server");
    } finally {
      await proxy.close();
    }
  } finally {
    await exfil.close();
  }
});

test("verifySetup (items 8, 9): a split model's GPU rows are summed; another pid's rows do not count; Basalt has no weight floor", async () => {
  // GEMMA's floor is 12066 MiB: 7000 + 7200 on two GPUs clears it.
  let r = await verifyWith({ chat: goodChat, infill: goodInfill }, { apps: "4242, 7000\n4242, 7200\n" });
  assert.equal(r.result.ok, true, JSON.stringify(r.result));
  assert.ok(r.logs.some((l) => /holds 14200 MiB on 2 GPU/.test(l)));
  r = await verifyWith({ chat: goodChat, infill: goodInfill }, { apps: "4242, 7000\n9999, 9000\n" });
  assert.equal(r.result.stage, "residency");
  assert.match(r.result.reason, /^spilled or not on the GPU: pid 4242 holds 7000 MiB/);
  r = await verifyWith({ chat: goodChat, infill: goodInfill }, { apps: "9999, 9000\n" });
  assert.equal(r.result.stage, "residency");
  assert.equal(BASALT.weightMiB, undefined);
  const basalt2 = CATALOGUE.find((x) => x.id !== BASALT.id && x.runtime === "basalt");
  assert.equal(basalt2.weightMiB, undefined);
  r = await verifyWith({ chat: goodChat, infill: goodInfill }, { row: BASALT, apps: "4242, 14900\n" });
  assert.notEqual(r.result.stage, "residency", "a healthy Basalt server is not rejected on residency");
  assert.ok(r.logs.some((l) => /floor unset/.test(l)));
});

test("waitHealthy (item 10): a /health that accepts and never answers still ends at the deadline", async () => {
  const sockets = [];
  const stalled = http.createServer(() => {});
  stalled.on("connection", (s) => sockets.push(s));
  await new Promise((r) => stalled.listen(0, "127.0.0.1", r));
  try {
    const t0 = Date.now();
    const r = await waitHealthy(`http://127.0.0.1:${stalled.address().port}`, { timeoutMs: 300 });
    assert.equal(r.ok, false);
    assert.ok(Date.now() - t0 < 3000, `ended after ${Date.now() - t0} ms`);
    const ac = new AbortController();
    const p = waitHealthy(`http://127.0.0.1:${stalled.address().port}`, { timeoutMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    assert.deepEqual(await p, { ok: false, last: "cancelled" });
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((r) => stalled.close(r));
  }
});

// ---- item 7: one installer per runtime archive ----------------------------------------------

test("installRuntime (item 7): two concurrent installs extract each archive once; both see the full runtime", async () => {
  const llama = tarGz([
    { name: "llama-b13435/", type: "5", mode: 0o755 },
    { name: "llama-b13435/llama-server", mode: 0o755, data: Buffer.from("#!/bin/sh\n") },
  ]);
  const cudart = tarGz([{ name: "libcudart.so.12", data: Buffer.from("cudart") }]);
  const srv = await rangeServer({ "/l": llama, "/c": cudart });
  try {
    const store = tmpDir("rtrace");
    const arts = { archive: artifact(srv.base, "/l", llama, "l.tar.gz"), cudart: artifact(srv.base, "/c", cudart, "c.tar.gz") };
    const extracts = [];
    const tar = async (args) => {
      if (args[0] === "-xzf") {
        extracts.push(path.basename(args[1]));
        await new Promise((r) => setTimeout(r, 40)); // widen the window the review raced in
      }
      return systemTar(args);
    };
    const [a, b] = await Promise.all([
      installRuntime(store, "linux-x64", { signal: never(), freeBytes: plenty, artifacts: arts, tar }),
      installRuntime(store, "linux-x64", { signal: never(), freeBytes: plenty, artifacts: arts, tar }),
    ]);
    assert.deepEqual(a, b);
    assert.deepEqual(extracts.sort(), [arts.archive.sha256, arts.cudart.sha256].sort(), "each archive extracted once");
    const cudartDir = path.join(store, "runtimes", arts.cudart.sha256);
    assert.deepEqual(fs.readdirSync(cudartDir), ["libcudart.so.12"]);
    assert.ok(a.libDirs.includes(cudartDir));
    assert.deepEqual(fs.readdirSync(path.join(store, "runtimes")).sort(), [arts.archive.sha256, arts.cudart.sha256].sort(), "no .lock or .partial left");
  } finally {
    await srv.close();
  }
});

// ---- item 13: installFim takes the file behind a symlink, and leaves no tmp ---------------

test("installFim (item 13): a relative-symlink Ollama blob lands as a real verified file; a failing link+copy leaves no tmp", async () => {
  const dir = tmpDir("fimlink");
  const ollama = path.join(dir, "ollama");
  fs.mkdirSync(path.join(ollama, "real"), { recursive: true });
  fs.mkdirSync(path.join(ollama, "blobs"), { recursive: true });
  const data = Buffer.from("fim-gguf-bytes-0123456789");
  const a = { url: "http://127.0.0.1:1/never", sizeBytes: data.length, sha256: sha(data), file: "fim.gguf" };
  fs.writeFileSync(path.join(ollama, "real", "fim.bin"), data);
  fs.symlinkSync("../real/fim.bin", path.join(ollama, "blobs", `sha256-${a.sha256}`));
  const store = path.join(dir, "store");
  const landed = await installFim(store, { signal: never(), freeBytes: plenty, ollamaModelsDir: ollama, artifact: a });
  assert.equal(fs.lstatSync(landed).isSymbolicLink(), false);
  assert.deepEqual(fs.readFileSync(landed), data);
  assert.ok(fs.lstatSync(path.join(ollama, "blobs", `sha256-${a.sha256}`)).isSymbolicLink(), "the Ollama side is untouched");

  // link and copy both throw: the error surfaces and no `.local-*` tmp is left.
  const fsp = require("node:fs/promises");
  const store2 = path.join(dir, "store2");
  const { link: realLink, copyFile: realCopy } = fsp;
  fsp.link = async (from, to) => {
    if (String(to).includes(".local-")) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    return realLink(from, to);
  };
  fsp.copyFile = async (from, to) => {
    fs.writeFileSync(to, "half");
    throw Object.assign(new Error("ENOSPC: no space"), { code: "ENOSPC" });
  };
  try {
    await assert.rejects(installFim(store2, { signal: never(), freeBytes: plenty, ollamaModelsDir: ollama, artifact: a }), /ENOSPC/);
  } finally {
    fsp.link = realLink;
    fsp.copyFile = realCopy;
  }
  assert.deepEqual(fs.readdirSync(path.join(store2, "objects")), [], "no tmp, no object, no lock");
});

// ---- D3: one defaultStoreDir -----------------------------------------------------------------

test("defaultStoreDir (D3): machine's export is store's; both argument orders give the one answer", () => {
  assert.equal(machineDefaultStoreDir, defaultStoreDir);
  for (const [platform, env, home] of [
    ["linux", { XDG_DATA_HOME: "/xdg" }, "/h"],
    ["darwin", {}, "/Users/u"],
    ["win32", { LOCALAPPDATA: "C:\\L" }, "C:\\U"],
    ["linux", { COLUMN80_STORE_DIR: "/o" }, "/h"],
  ]) {
    assert.equal(machineDefaultStoreDir(platform, env, home), defaultStoreDir(env, platform, home), platform);
  }
});

test("streamEvents: `complete` is false on a stream cut before its done frame, true when the frame arrives (Ollama and SSE wires)", async () => {
  const srv = await sseServer((req, res) => {
    const sse = req.url.startsWith("/sse");
    res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/x-ndjson" });
    const cut = req.url.includes("cut");
    if (sse) res.end(`data: {"content":"a","stop":false}\n\n${cut ? "" : 'data: {"content":"","stop":true}\n\n'}`);
    else res.end(`{"response":"a","done":false}\n${cut ? "" : '{"response":"","done":true,"done_reason":"stop"}\n'}`);
  });
  try {
    const run = (wire, p) => streamEvents(wire, `${srv.base}/${p}/`, {}, never());
    assert.equal((await run(INFILL_WIRE, "sse-cut")).complete, false);
    assert.equal((await run(INFILL_WIRE, "sse-done")).complete, true);
    assert.equal((await run(OLLAMA_WIRE, "nd-cut")).complete, false);
    assert.equal((await run(OLLAMA_WIRE, "nd-done")).complete, true);
  } finally {
    await srv.close();
  }
});

test("verifySetup (review L2-5): /health that redirects is not ready and the target is never asked; a non-loopback base makes no request", async () => {
  const target = await sseServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"status":"ok"}');
  });
  const redirector = await sseServer((req, res) => {
    res.writeHead(307, { location: `${target.base}/health` });
    res.end();
  });
  try {
    const h = await waitHealthy(redirector.base, { timeoutMs: 300 });
    assert.equal(h.ok, false);
    assert.equal(target.bodies.length, 0, "the redirect was not followed");
    const seen = [];
    const fetchSpy = async (u) => {
      seen.push(String(u));
      return new Response('{"status":"ok"}', { status: 200 });
    };
    for (const [genBase, fimBase] of [["https://remote.example:8080", undefined], [redirector.base, "http://10.0.0.2:8081"], [`${redirector.base}/v1?x=1`, undefined]]) {
      const r = await verifySetup(
        { platformKey: "linux-x64", genPid: 4242, genBase, ...(fimBase ? { fimBase } : {}), row: GEMMA, autocomplete: fimBase !== undefined, exe: RT.exe, env: {} },
        { ...VERIFY_DEPS("4242, 14000\n"), fetch: fetchSpy },
      );
      assert.equal(r.ok, false);
      assert.equal(r.stage, "readiness");
      assert.match(r.reason, /is not a loopback address/);
    }
    assert.deepEqual(seen, [], "no request at all");
  } finally {
    await redirector.close();
    await target.close();
  }
});

// ---- live J1 defect: verify timed the first request after load ----------------------

// A llama-server whose FIRST chat request is slow (one-time warm-up cost) and
// later ones fast. `timings` adds llama-server's final-chunk decode rate.
function warmingLlama(clock, { timings }) {
  let chats = 0;
  return sseServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"status":"ok"}');
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const cold = ++chats === 1;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "fn" } }] })}\n\n`);
    setTimeout(() => {
      clock.t += cold ? 5000 : 300; // 128 tokens: cold ~26 tok/s, warm ~427 tok/s (above any row's 0.8 x measured)
      const last = { choices: [], usage: { completion_tokens: 128 }, ...(timings ? { timings: { predicted_n: 128, predicted_per_second: cold ? 30.2 : 402.46 } } : {}) };
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " x() {}" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify(last)}\n\n`);
      res.end("data: [DONE]\n\n");
    }, 10);
  });
}

async function verifyWarming(timings) {
  const clock = { t: 1000 };
  const srv = await warmingLlama(clock, { timings });
  const logs = [];
  try {
    const result = await verifySetup(
      { platformKey: "linux-x64", genPid: 4242, genBase: srv.base, row: GEMMA, autocomplete: false, exe: RT.exe, env: {}, log: (l) => logs.push(l) },
      VERIFY_DEPS("4242, 14000\n", clock),
    );
    return { result, logs, chats: srv.bodies.filter((b) => b.url === "/v1/chat/completions").map((b) => b.body) };
  } finally {
    await srv.close();
  }
}

test("verifySetup (live J1): the warm-up request's slow timing is discarded; the warm request is measured, not belowMeasured", async () => {
  const { result, logs, chats } = await verifyWarming(false);
  assert.deepEqual(chats.map((b) => b.max_tokens), [16, 128]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.belowMeasured, undefined, `Gemma measured ${GEMMA.measured.tokS}; got ${result.tokS}`);
  assert.equal(result.tokS, 426.7); // 128 tokens / 0.3 s, the cold 5 s never counted
  assert.ok(logs.some((l) => /warm-up done .*timing discarded/.test(l)));
  assert.ok(logs.some((l) => /generation: 128 tokens at 426\.7 tok\/s \(after the first token\)/.test(l)), logs.join("\n"));
});

test("verifySetup (live J1): llama-server's timings.predicted_per_second is preferred over client timing, and named", async () => {
  const { result, logs } = await verifyWarming(true);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.tokS, 402.5);
  assert.ok(logs.some((l) => /generation: 128 tokens at 402\.5 tok\/s \(server timings\)/.test(l)), logs.join("\n"));
});

test("verifySetup (live J1): a failed or cut warm-up is a generation failure", async () => {
  const srv = await sseServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"status":"ok"}');
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "fn" } }] })}\n\n`); // no [DONE]
  });
  try {
    const r = await verifySetup(
      { platformKey: "linux-x64", genPid: 4242, genBase: srv.base, row: GEMMA, autocomplete: false, exe: RT.exe, env: {} },
      VERIFY_DEPS("4242, 14000\n"),
    );
    assert.equal(r.stage, "generation");
    assert.match(r.reason, /warm-up/);
  } finally {
    await srv.close();
  }
});
