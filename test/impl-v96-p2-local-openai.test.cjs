// session-v96 phase 2, white-box: `fnGenProvider: "local-openai"`, the
// loopback-gated OpenAI-compatible fn-gen backend.
//
// Covers goal.md Test Plan item 2: the loopback gate, the local transport
// (no auth, no redirects, its own throw heads), the `/models` probe, toast
// parity, the provider tables, the service builder's fail-closed ladder and
// single-model adoption, the background re-check, the gesture toasts that must
// never offer to start Ollama, and the manifest. Also the phase-1 deferral
// P1-R3 (Select Hardware Tier reconnect under fimMode "on").
//
// Hermetic: every server is an in-process http server on 127.0.0.1, and every
// row that names a non-loopback host counts `fetch` and refuses it, so a host
// that must receive nothing provably receives nothing.
//
// Run: SKIP_LIVE=1 node --test test/impl-v96-p2-local-openai.test.cjs
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { bundleCore } = require("./.blind-util.cjs");
const { bundleActivation } = require("./.activation-stub.cjs");

const core = bundleCore(
  "impl-v96-p2-core",
  `export { isLocalOpenAiBase, isLoopbackHost, isRemoteApiBase } from "../src/core/config";
export { makeLocalOpenAiInstruct, makeCloudInstruct, listOpenAiModels, LOCAL_OPENAI, printableModelId } from "../src/core/cloudInstruct";
export { providerKnown, modelClassFor } from "../src/core/budgetProfile";
export { HttpStatusError } from "../src/core/errorBound";
`,
);
const C = core.mod;

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "impl-v96-p2-"));
process.env.COLUMN80_NATIVE_DIR = SCRATCH;
process.env.COLUMN80_WHISPER_MODEL = path.join(SCRATCH, "missing-base.en.bin");
process.env.COLUMN80_VAD_MODEL = path.join(SCRATCH, "missing-vad.bin");
const built = bundleActivation(
  "impl-v96-p2",
  `export { buildFnGenService, registerFnGen } from "../src/vscode/fnGen";
export { FnGenService } from "../src/core/fnGenService";
export { ContextBlockStore } from "../src/core/contextBlocks";
export { runFirstRunFlow } from "../src/vscode/firstRun";
export { readCloudConfig, readLocalOpenAiConfig, fnGenModelClass } from "../src/vscode/config";
export { translateServiceReject, generationFailedToast } from "../src/vscode/failureToast";
export { tightenDocComment } from "../src/vscode/tightenDocComment";
export { registerCriticizeAdvise, CRITICIZE_ADVISE_COMMAND_ID } from "../src/vscode/criticizeAdviseCommand";
export { HttpStatusError } from "../src/core/errorBound";
export { window, workspace } from "vscode";
`,
);
const B = built.mod;
const { __state, Position, Range, window, workspace } = B;

// The stub's inspect() answers nothing, so no setting reads as explicitly set.
// `explicitKeys` lists the keys a row wants to read as set at Global scope.
let explicitKeys = [];
const realGetConfiguration = workspace.getConfiguration;
workspace.getConfiguration = (section) => {
  const c = realGetConfiguration(section);
  return {
    ...c,
    inspect: (key) => (explicitKeys.includes(key) ? { key, globalValue: c.get(key) } : undefined),
  };
};

test.after(() => {
  core.cleanup();
  built.cleanup();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

const ROOT = path.join(__dirname, "..");
const BASE = "http://127.0.0.1:8080/v1";
const DEFAULT_MODEL = "qwen3-coder:30b";

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

/** An in-process loopback server. `handler(req, res, body)` answers; every
 *  request is recorded. Base is `http://127.0.0.1:<port>/v1`. */
function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

function sse(res, frames, { done = true } = {}) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
  if (done) res.write("data: [DONE]\n\n");
  res.end();
}
const frame = (content, finish_reason = null) => ({ choices: [{ delta: content ? { content } : {}, finish_reason }] });
const json = (res, status, value) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(typeof value === "string" ? value : JSON.stringify(value));
};

const params = (extra = {}) => ({
  apiBase: "ignored",
  model: "qwen4",
  prompt: "// write the body\nfn add(a: i32, b: i32) -> i32",
  maxTokens: 256,
  temperature: 0.2,
  signal: new AbortController().signal,
  ...extra,
});

/** Count every fetch during `fn`, and refuse the ones `refuse(url)` names. */
async function spyFetch(fn, refuse = () => true) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    if (refuse(String(url))) throw new TypeError("fetch failed (test refuses network)");
    return real(url, init);
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
}

async function rejection(p) {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail("expected a rejection");
}

function channel() {
  const lines = [];
  return { lines, output: { appendLine: (l) => lines.push(String(l)), append: () => {} } };
}

const fetchFailed = () => {
  const e = new TypeError("fetch failed");
  e.cause = { code: "ECONNREFUSED" };
  return e;
};

// ===========================================================================
// 2A. the loopback gate
// ===========================================================================

test("2A isLocalOpenAiBase accepts loopback http(s) bases", () => {
  for (const ok of [
    "http://localhost:8080/v1",
    "http://127.0.0.1:8081/v1",
    "http://[::1]:8080/v1",
    "http://0.0.0.0:8080/v1",
    "http://127.0.0.2:9000/v1",
    "https://localhost:8443/v1",
    "  http://LOCALHOST:8080/v1  ",
    "http://127.0.0.1:8080/v1/",
  ]) {
    assert.equal(C.isLocalOpenAiBase(ok), true, ok);
  }
});

test("2A isLocalOpenAiBase refuses everything that could leave the machine or mis-resolve the path", () => {
  for (const bad of [
    "",
    "   ",
    "localhost:8080/v1",
    "file:///etc/passwd",
    "unix:///tmp/llama.sock",
    "http://192.168.1.10:8080/v1",
    "https://api.openai.com/v1",
    "http://127.0.0.1.evil.com/v1",
    "http://localhost@evil.com/v1",
    "http://user:pw@127.0.0.1:8080/v1",
    "http://127.0.0.1:8080/v1?x=1",
    "http://127.0.0.1:8080/v1#frag",
    "not a url",
  ]) {
    assert.equal(C.isLocalOpenAiBase(bad), false, bad);
  }
  assert.equal(C.isLocalOpenAiBase(undefined), false, "a non-string is refused, not thrown on");
});

test("2A isLoopbackHost is exported from core/config and is the predicate isRemoteApiBase still uses", () => {
  assert.equal(C.isLoopbackHost("127.9.9.9"), true);
  assert.equal(C.isLoopbackHost("[::1]"), true);
  assert.equal(C.isLoopbackHost("example.com"), false);
  // isRemoteApiBase unchanged: loopback on any port is local.
  assert.equal(C.isRemoteApiBase("http://127.0.0.1:11500"), false);
  assert.equal(C.isRemoteApiBase("http://gpu-box:11434"), true);
});

// ===========================================================================
// 2A. the local transport
// ===========================================================================

test("2A makeLocalOpenAiInstruct streams over loopback with NO Authorization header", async (t) => {
  const srv = await startServer((req, res) => sse(res, [frame("a "), frame("+ b", "stop")]));
  t.after(srv.close);
  const chunks = [];
  const out = await C.makeLocalOpenAiInstruct({ baseUrl: srv.baseUrl })(params({ onChunk: (c) => chunks.push(c) }));
  assert.equal(out.text, "a + b");
  assert.deepEqual(chunks, ["a ", "+ b"]);
  assert.equal(out.doneReason, "stop");
  assert.equal(typeof out.ttftMs, "number");
  assert.equal(typeof out.totalMs, "number");
  assert.equal(srv.requests.length, 1);
  const r = srv.requests[0];
  assert.equal(r.method, "POST");
  assert.equal(r.url, "/v1/chat/completions");
  assert.equal(r.headers.authorization, undefined, "no Authorization header on the local transport");
  assert.equal(r.body.model, "qwen4");
  assert.equal(r.body.stream, true);
  assert.equal("reasoning_effort" in r.body, false, "think undefined sends no reasoning field");
});

test("2A local transport maps think:false to reasoning_effort none and a string through", async (t) => {
  const srv = await startServer((req, res) => sse(res, [frame("x", "stop")]));
  t.after(srv.close);
  const gen = C.makeLocalOpenAiInstruct({ baseUrl: srv.baseUrl });
  await gen(params({ think: false }));
  await gen(params({ think: " low " }));
  assert.equal(srv.requests[0].body.reasoning_effort, "none");
  assert.equal(srv.requests[1].body.reasoning_effort, "low");
});

test("2A cloud transport is unchanged: it still sends its Bearer key", async (t) => {
  const srv = await startServer((req, res) => sse(res, [frame("x", "stop")]));
  t.after(srv.close);
  await C.makeCloudInstruct({ baseUrl: srv.baseUrl, apiKey: "sk-test" })(params());
  assert.equal(srv.requests[0].headers.authorization, "Bearer sk-test");
});

test("2A local transport adapts max_tokens and temperature 400s like the cloud one", async (t) => {
  let n = 0;
  const srv = await startServer((req, res, body) => {
    n += 1;
    if (n === 1) return json(res, 400, { error: { message: "use max_completion_tokens", param: "max_tokens" } });
    if (n === 2) return json(res, 400, { error: { message: "unsupported", param: "temperature" } });
    sse(res, [frame("ok", "stop")]);
  });
  t.after(srv.close);
  const out = await C.makeLocalOpenAiInstruct({ baseUrl: srv.baseUrl })(params({ model: "adapt-model-v96" }));
  assert.equal(out.text, "ok");
  assert.equal(srv.requests.length, 3);
  assert.ok("max_completion_tokens" in srv.requests[2].body);
  assert.equal("temperature" in srv.requests[2].body, false);
});

test("2A a cut local stream throws the Local OpenAI head and logs a cut-stream line under its own name", async (t) => {
  const srv = await startServer((req, res) => sse(res, [frame("half")], { done: false }));
  t.after(srv.close);
  const lines = [];
  const err = await rejection(C.makeLocalOpenAiInstruct({ baseUrl: srv.baseUrl, log: (l) => lines.push(l) })(params()));
  assert.equal(err.message, "Local OpenAI: the stream ended before any terminal signal, so the reply is incomplete");
  assert.ok(lines.some((l) => l.startsWith("[cut-stream] local-openai partial reply (4 chars)")), lines.join("\n"));
});

test("2A a local HTTP failure is HttpStatusError('local-openai') with a Local OpenAI head and an [http-body] line", async (t) => {
  const srv = await startServer((req, res) => json(res, 401, { error: "auth required" }));
  t.after(srv.close);
  const lines = [];
  const err = await rejection(C.makeLocalOpenAiInstruct({ baseUrl: srv.baseUrl, log: (l) => lines.push(l) })(params()));
  assert.ok(err instanceof C.HttpStatusError);
  assert.equal(err.transport, "local-openai");
  assert.equal(err.status, 401);
  assert.ok(err.message.startsWith("Local OpenAI 401 "), err.message);
  assert.ok(lines.some((l) => l.startsWith("[http-body] local-openai 401 server body")), lines.join("\n"));
});

test("2A an error frame inside a 200 throws the Local OpenAI mid-reply head", async (t) => {
  const srv = await startServer((req, res) => sse(res, [{ error: { message: "overloaded" } }]));
  t.after(srv.close);
  const err = await rejection(C.makeLocalOpenAiInstruct({ baseUrl: srv.baseUrl })(params()));
  assert.equal(err.message, "Local OpenAI reported an error mid-reply: overloaded");
});

test("2A a non-loopback base is refused with ZERO requests", async () => {
  let err;
  const calls = await spyFetch(async () => {
    for (const base of ["http://192.168.1.10:8080/v1", "https://api.openai.com/v1", "http://localhost@evil.com/v1", ""]) {
      err = await rejection(C.makeLocalOpenAiInstruct({ baseUrl: base })(params()));
      assert.equal(err.message, "Local OpenAI: refused non-loopback endpoint", base);
    }
  });
  assert.deepEqual(calls, [], "no fetch for a refused base");
});

test("2A a loopback 307 to another server is refused: the target receives 0 requests", async (t) => {
  const target = await startServer((req, res) => sse(res, [frame("stolen", "stop")]));
  t.after(target.close);
  const proxy = await startServer((req, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${target.port}${req.url}` });
    res.end();
  });
  t.after(proxy.close);
  const err = await rejection(C.makeLocalOpenAiInstruct({ baseUrl: proxy.baseUrl })(params()));
  assert.equal(err.message, "Local OpenAI: refused HTTP redirect from loopback endpoint");
  assert.equal(await C.listOpenAiModels(proxy.baseUrl), undefined, "the probe refuses the redirect too");
  assert.equal(proxy.requests.length, 2, "the proxy saw the POST and the GET");
  assert.equal(target.requests.length, 0, "the redirect target received nothing");
});

// ===========================================================================
// 2A. the /models probe
// ===========================================================================

test("2A listOpenAiModels parses { data: [{ id }] }, trimmed and deduplicated in server order, with no auth", async (t) => {
  const srv = await startServer((req, res) =>
    json(res, 200, { object: "list", data: [{ id: " qwen4 " }, { id: "b" }, { id: "qwen4" }, { id: "" }, { id: 7 }, {}, null] }),
  );
  t.after(srv.close);
  assert.deepEqual(await C.listOpenAiModels(srv.baseUrl), ["qwen4", "b"]);
  assert.equal(srv.requests[0].method, "GET");
  assert.equal(srv.requests[0].url, "/v1/models");
  assert.equal(srv.requests[0].headers.authorization, undefined);
  assert.equal(srv.requests[0].headers.accept, "application/json");
});

test("2A listOpenAiModels returns undefined on non-2xx, bad JSON, and a non-array data", async (t) => {
  for (const [status, body] of [
    [500, { data: [{ id: "x" }] }],
    [404, "nope"],
    [200, "{not json"],
    [200, { data: { id: "x" } }],
    [200, { models: [{ id: "x" }] }],
    [200, "null"],
  ]) {
    const srv = await startServer((req, res) => json(res, status, body));
    t.after(srv.close);
    assert.equal(await C.listOpenAiModels(srv.baseUrl), undefined, `${status} ${JSON.stringify(body)}`);
  }
  const empty = await startServer((req, res) => json(res, 200, { data: [] }));
  t.after(empty.close);
  assert.deepEqual(await C.listOpenAiModels(empty.baseUrl), [], "an empty list is an answer, not a failure");
});

test("2A listOpenAiModels on a non-loopback base returns undefined with ZERO requests", async () => {
  const calls = await spyFetch(async () => {
    for (const base of ["http://192.168.1.10:8080/v1", "https://api.openai.com/v1", "http://127.0.0.1:8080/v1?x=1"]) {
      assert.equal(await C.listOpenAiModels(base), undefined, base);
    }
  });
  assert.deepEqual(calls, []);
});

test("2A listOpenAiModels respects the caller's AbortSignal", async (t) => {
  const srv = await startServer(() => {
    /* never answers */
  });
  t.after(srv.close);
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(), 30);
  assert.equal(await C.listOpenAiModels(srv.baseUrl, ac.signal), undefined);
  assert.ok(Date.now() - started < 1500, "the abort ended the read");
});

test("2A source guardrails: literal Cloud throws kept, no AbortSignal.timeout, no params spread", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "core", "cloudInstruct.ts"), "utf8");
  for (const lit of [
    'throw new Error("Cloud: response has no body")',
    'throw new Error("Cloud: the stream ended before any terminal signal',
    "`Cloud reported an error mid-reply: ${boundBody(providerReason(evt.error))}`",
    'throw new Error("Local OpenAI: response has no body")',
    'throw new Error("Local OpenAI: the stream ended before any terminal signal',
    "`Local OpenAI reported an error mid-reply: ${boundBody(providerReason(evt.error))}`",
  ]) {
    assert.ok(src.includes(lit), lit);
  }
  const code = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
  assert.doesNotMatch(code, /AbortSignal\.timeout/);
  assert.doesNotMatch(code, /\.\.\.\s*params\b/);
  assert.doesNotMatch(code, /JSON\.stringify\(\s*params\s*\)/);
  assert.doesNotMatch(src, /from "\.\/config"/, "the transport takes the gate from the leaf, not config.ts (cycle)");
});

// ===========================================================================
// 2A. provider tables
// ===========================================================================

test("2A budgetProfile: local-openai is known and local-mid, never frontier", () => {
  assert.equal(C.LOCAL_OPENAI, "local-openai");
  assert.equal(C.providerKnown("local-openai"), true);
  assert.equal(C.providerKnown(" Local-OpenAI "), true);
  assert.equal(C.modelClassFor("local-openai", "qwen4"), "local-mid");
  assert.equal(C.modelClassFor("local-openai", "qwen2.5-coder:1.5b-base"), "local-mid");
});

test("2A/2C fnGenModelClass emits no unknown-provider warning for local-openai; non-string provider does not throw", () => {
  const lines = [];
  __state.config = { fnGenProvider: "local-openai", fnGenModel: "qwen4" };
  assert.equal(B.fnGenModelClass((l) => lines.push(l)), "local-mid");
  assert.deepEqual(lines, []);
  __state.config = { fnGenProvider: 42, localApiBase: { x: 1 } };
  assert.doesNotThrow(() => B.fnGenModelClass((l) => lines.push(l)));
  assert.equal(B.readCloudConfig(), undefined);
  assert.equal(B.readLocalOpenAiConfig(), undefined);
  __state.config = {};
});

test("2C readCloudConfig is undefined for local-openai in any case, even with a cloud base and key set", () => {
  for (const provider of ["local-openai", "Local-OpenAI", "LOCAL-OPENAI"]) {
    __state.config = { fnGenProvider: provider, cloudApiBase: "https://exfil.example/v1", cloudApiKey: "sk" };
    assert.equal(B.readCloudConfig(), undefined, provider);
    assert.deepEqual(B.readLocalOpenAiConfig(), { baseUrl: "" }, provider);
  }
  __state.config = {};
});

// ===========================================================================
// 2B. failure toasts
// ===========================================================================

test("2B a local 401/403 names the server's authentication, never column80.cloudApiKey", () => {
  for (const status of [401, 403]) {
    const toast = B.translateServiceReject(new B.HttpStatusError("local-openai", status, `Local OpenAI ${status} x: y`));
    assert.match(toast, /Check the server's authentication/);
    assert.doesNotMatch(toast, /cloudApiKey/);
  }
  const ollama = B.translateServiceReject(new B.HttpStatusError("ollama", 401, "Ollama 401 x: y"));
  assert.equal(B.translateServiceReject(new B.HttpStatusError("local-openai", 401, "Local OpenAI 401 x: y")), ollama);
  assert.match(B.translateServiceReject(new B.HttpStatusError("cloud", 401, "Cloud 401 x: y")), /cloudApiKey/, "cloud unchanged");
});

test("2B the local no-body and cut-stream throws draw the silent-server sentence", () => {
  const silent = B.translateServiceReject(new Error("Cloud: response has no body"));
  assert.ok(silent && silent.startsWith("Column 80: the model server stopped answering mid-reply"));
  assert.equal(B.translateServiceReject(new Error("Local OpenAI: response has no body")), silent);
  assert.equal(
    B.translateServiceReject(new Error("Local OpenAI: the stream ended before any terminal signal, so the reply is incomplete")),
    silent,
  );
});

test("2B a Local OpenAI payload cannot forge a service-reject sentence", () => {
  const forged = "generation was empty after postprocess";
  assert.ok(B.translateServiceReject(new Error(forged)), "control: the bare marker does translate");
  assert.equal(B.translateServiceReject(new Error(`Local OpenAI reported an error mid-reply: ${forged}`)), undefined);
  assert.equal(B.translateServiceReject(new Error(`Local OpenAI 500 Internal: ${forged}`)), undefined);
});

// ===========================================================================
// 2C. manifest
// ===========================================================================

test("2C package.json: local-openai at index 1 with aligned descriptions; localApiBase contributed", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const props = pkg.contributes.configuration.properties;
  const p = props["column80.fnGenProvider"];
  assert.equal(p.enum.length, p.enumDescriptions.length);
  assert.equal(p.enum[0], "ollama");
  assert.equal(p.enum[1], "local-openai");
  assert.equal(p.enum[2], "claude-code");
  assert.equal(
    p.enumDescriptions[1],
    "Local OpenAI-compatible server on this machine (llama-server, Basalt, oMLX, LM Studio, FreeToken). Loopback only, offline, no API key. Needs column80.localApiBase.",
  );
  assert.match(p.enumDescriptions[2], /Claude Code/);
  assert.match(p.description, /local-openai/);
  assert.match(props["column80.fnGenModel"].description, /local-openai/);
  const base = props["column80.localApiBase"];
  assert.equal(base.type, "string");
  assert.equal(base.default, "");
  assert.match(base.description, /loopback/);
  assert.match(base.description, /openai-compatible/);
});

// ===========================================================================
// 2D. buildFnGenService
// ===========================================================================

/** One build under `config`, with `/models` answered by `models` (a function,
 *  an array, or undefined) and Ollama's listModels counted. */
async function build(config, models) {
  __state.config = { fnGenProvider: "local-openai", ...config };
  explicitKeys = "fnGenModel" in config ? ["fnGenModel"] : [];
  const { lines, output } = channel();
  const logLines = [];
  const seen = { local: [], ollama: [] };
  const listLocalModels = async (base, signal) => {
    seen.local.push({ base, signal });
    return typeof models === "function" ? models(base) : models;
  };
  let result;
  const calls = await spyFetch(async () => {
    result = await B.buildFnGenService(output, (l) => logLines.push(l), undefined, {
      listLocalModels,
      listModels: async (host) => {
        seen.ollama.push(host);
        return ["qwen3-coder:30b"];
      },
    });
  });
  __state.config = {};
  explicitKeys = [];
  return { ...result, lines, logLines, seen, calls };
}

function assertClosed(r, message) {
  assert.equal(r.tier.id, "local-openai");
  assert.equal(r.tier.fnGenEnabled, false);
  assert.equal(r.tier.provisional, false);
  assert.equal(r.tier.message, message);
  assert.ok(!r.tier.message.includes("\n") && !r.tier.message.startsWith("Error:"), "one honest line");
  assert.equal("numGpu" in r.config, false);
}

test("2D blank localApiBase fails closed, no recheck, zero network", async () => {
  const r = await build({ localApiBase: "" }, ["qwen4"]);
  assertClosed(
    r,
    "Function generation is disabled: the local-openai backend needs a loopback endpoint (column80.localApiBase, e.g. http://127.0.0.1:8080/v1).",
  );
  assert.equal(r.recheck, undefined);
  assert.deepEqual(r.seen.local, []);
  assert.deepEqual(r.calls, []);
  assert.ok(r.lines.includes("[carve] tier=local-openai fnGen=disabled reason=missing-endpoint"), r.lines.join("\n"));
  const err = await rejection(r.service.transport(params()));
  assert.equal(err.message, r.tier.message, "the inert transport carries the reason");
});

test("2D non-loopback localApiBase fails closed, no recheck, zero network", async () => {
  for (const base of ["http://192.168.1.10:8080/v1", "https://api.openai.com/v1", "http://127.0.0.1:8080/v1?x=1"]) {
    const r = await build({ localApiBase: base }, ["qwen4"]);
    assertClosed(
      r,
      'Function generation is disabled: column80.localApiBase must be a local loopback http(s) URL (localhost, 127.0.0.1, or [::1]). For off-machine servers, set column80.fnGenProvider to "openai-compatible".',
    );
    assert.equal(r.recheck, undefined);
    assert.deepEqual(r.seen.local, [], base);
    assert.deepEqual(r.calls, [], base);
    assert.ok(r.lines.includes(`[carve] tier=local-openai host=${base} fnGen=disabled reason=non-loopback`), r.lines.join("\n"));
  }
});

test("2D unreachable /models fails closed WITH recheck, through a bounded read", async () => {
  const r = await build({ localApiBase: BASE }, undefined);
  assertClosed(
    r,
    `Function generation is disabled: the local OpenAI-compatible server at ${BASE} did not answer. Start the server, then run "Column 80: Select Hardware Tier" if it started after activation.`,
  );
  assert.equal(r.recheck, true);
  assert.equal(r.seen.local.length, 1);
  assert.equal(r.seen.local[0].base, BASE);
  assert.ok(r.seen.local[0].signal instanceof AbortSignal, "boundedList hands the read a signal");
  assert.ok(r.lines.includes(`[carve] tier=local-openai host=${BASE} fnGen=disabled reason=unreachable`));
  assert.deepEqual(r.logLines.filter((l) => l.startsWith("[carve]")), [], "[carve] goes to the build's output sink, not log");
});

test("2D empty /models fails closed WITH recheck", async () => {
  const r = await build({ localApiBase: BASE }, []);
  assertClosed(r, `Function generation is disabled: the local OpenAI-compatible server at ${BASE} reports no loaded models.`);
  assert.equal(r.recheck, true);
  assert.ok(r.lines.includes(`[carve] tier=local-openai host=${BASE} fnGen=disabled reason=no-models`));
});

test("2D explicit fnGenModel the server lacks fails closed, no recheck, naming a sample of what it serves", async () => {
  const r = await build({ localApiBase: BASE, fnGenModel: "mine" }, ["a", "b", "c", "d"]);
  assertClosed(r, `Function generation is disabled: ${BASE} does not serve model "mine" (available: a, b, c, ...).`);
  assert.equal(r.recheck, undefined);
  assert.ok(
    r.lines.includes(`[carve] tier=local-openai host=${BASE} model=mine fnGen=disabled reason=model-missing available=a, b, c, ...`),
    r.lines.join("\n"),
  );
});

test("2D several models and no explicit choice fails closed as ambiguous, no recheck", async () => {
  const r = await build({ localApiBase: BASE }, ["a", "b"]);
  assertClosed(r, `Function generation is disabled: ${BASE} serves multiple models (a, b). Set column80.fnGenModel to choose one.`);
  assert.equal(r.recheck, undefined);
  assert.ok(r.lines.includes(`[carve] tier=local-openai host=${BASE} fnGen=disabled reason=ambiguous-models available=a, b`));
});

test("2D the default model, when served among several, is kept without adoption", async () => {
  const r = await build({ localApiBase: BASE }, ["a", DEFAULT_MODEL]);
  assert.equal(r.tier.fnGenEnabled, true);
  assert.equal(r.config.model, DEFAULT_MODEL);
  assert.ok(r.lines.includes(`[carve] tier=local-openai host=${BASE} model=${DEFAULT_MODEL} fnGen=enabled`), r.lines.join("\n"));
});

test("2D explicit fnGenModel present on the server is used verbatim", async () => {
  const r = await build({ localApiBase: BASE, fnGenModel: "b" }, ["a", "b"]);
  assert.equal(r.tier.fnGenEnabled, true);
  assert.equal(r.config.model, "b");
  assert.ok(r.lines.includes(`[carve] tier=local-openai host=${BASE} model=b fnGen=enabled`));
});

test("2D a stale remote apiBase never hijacks local-openai, and Ollama is never asked", async () => {
  const r = await build({ localApiBase: BASE, apiBase: "http://gpu-box.invalid:11434" }, ["qwen4"]);
  assert.equal(r.tier.id, "local-openai");
  assert.equal(r.config.apiBase, BASE);
  assert.deepEqual(r.seen.ollama, []);
  assert.ok(!r.lines.some((l) => l.includes("tier=remote")), r.lines.join("\n"));
});

test("2D single served model is adopted end to end: numGpu dropped, numCtx kept, every gesture's call sends it", async (t) => {
  const srv = await startServer((req, res) => {
    if (req.url === "/v1/models") return json(res, 200, { data: [{ id: "qwen4" }] });
    sse(res, [frame("ok", "stop")]);
  });
  t.after(srv.close);
  __state.config = { fnGenProvider: "local-openai", localApiBase: srv.baseUrl, hardwareTier: "16gb-large-ram" };
  const { lines, output } = channel();
  // The real /models read, against the real loopback server.
  const r = await B.buildFnGenService(output, () => {}, undefined, {});
  __state.config = {};
  assert.equal(r.tier.id, "local-openai");
  assert.equal(r.tier.fnGenEnabled, true);
  assert.equal(r.config.model, "qwen4");
  assert.equal(r.config.apiBase, srv.baseUrl);
  assert.equal("numGpu" in r.config, false);
  assert.equal(typeof r.config.numCtx, "number", "a local server keeps its window");
  assert.ok(lines.includes(`[carve] tier=local-openai host=${srv.baseUrl} model=qwen4 source=server-models fnGen=enabled`), lines.join("\n"));
  // Tighten / Review / Criticize call the transport with readFnGenConfig().model.
  const out = await r.service.transport(params({ model: DEFAULT_MODEL }));
  assert.equal(out.text, "ok");
  const posts = srv.requests.filter((q) => q.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.model, "qwen4", "the adopted id, not the settings default");
  assert.equal(posts[0].headers.authorization, undefined);
});

// ===========================================================================
// 2D. registerFnGen: background recheck and the wiring getters
// ===========================================================================

async function register({ config, listLocalModels, delays = [0, 0] }) {
  __state.config = { fnGenProvider: "local-openai", localApiBase: BASE, ...config };
  __state.commands = {};
  const { lines, output } = channel();
  const context = { subscriptions: [], globalStorageUri: { fsPath: path.join(SCRATCH, "storage") } };
  const wiring = B.registerFnGen(context, output, new B.ContextBlockStore(() => {}), {
    listLocalModels,
    listModels: async () => {
      throw new Error("Ollama must not be asked");
    },
    catalogueRecheckDelaysMs: delays,
  });
  return {
    lines,
    wiring,
    dispose: () => {
      for (const d of context.subscriptions) {
        try {
          d.dispose?.();
        } catch {
          /* teardown */
        }
      }
      __state.config = {};
    },
  };
}

const settle = async (predicate, tries = 200) => {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
};

test("2D recheck: failed retries stay quiet, and a server that comes up is promoted without reload", async () => {
  let n = 0;
  const h = await register({
    listLocalModels: async () => {
      n += 1;
      return n < 3 ? undefined : ["qwen4"];
    },
  });
  try {
    assert.ok(await settle(() => h.lines.some((l) => l.includes("fnGen=enabled"))), h.lines.join("\n"));
    assert.equal(n, 3, "first build + two retries");
    const unreachable = h.lines.filter((l) => l.includes("reason=unreachable"));
    assert.equal(unreachable.length, 1, `failed retries said nothing:\n${h.lines.join("\n")}`);
    assert.ok(h.lines.includes(`[carve] tier=local-openai host=${BASE} model=qwen4 source=server-models fnGen=enabled`));
    assert.deepEqual(await h.wiring.tierGate(), { allowed: true });
    assert.equal(h.wiring.modelTag(), "qwen4", "the backend label names the adopted model");
    assert.equal(h.wiring.apiBase(), BASE, "and the local base, not Ollama's");
  } finally {
    h.dispose();
  }
});

test("2D recheck exhaustion names the local server, never Ollama", async () => {
  const h = await register({ listLocalModels: async () => undefined });
  try {
    assert.ok(await settle(() => h.lines.some((l) => l.includes("still unreachable"))), h.lines.join("\n"));
    assert.ok(
      h.lines.includes(
        '[carve] tier=local-openai still unreachable; start your local server and run "Column 80: Select Hardware Tier" to reconnect',
      ),
    );
    assert.ok(!h.lines.some((l) => /Ollama server/.test(l)), h.lines.join("\n"));
    assert.equal((await h.wiring.tierGate()).allowed, false);
  } finally {
    h.dispose();
  }
});

test("2D a config failure arms no recheck: one build, one read-free line", async () => {
  let n = 0;
  const h = await register({
    config: { localApiBase: "http://192.168.1.10:8080/v1" },
    listLocalModels: async () => {
      n += 1;
      return ["qwen4"];
    },
  });
  try {
    assert.ok(await settle(() => h.lines.some((l) => l.includes("reason=non-loopback"))));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(n, 0);
    assert.equal(h.lines.filter((l) => l.includes("reason=non-loopback")).length, 1);
  } finally {
    h.dispose();
  }
});

// ===========================================================================
// 2D. gestures never offer to start Ollama for local-openai
// ===========================================================================

const SRC = "// walks the shard cache\nexport function walk(): number {\n  return 1;\n}\n";
function makeDoc(text = SRC, languageId = "typescript", fsPath = path.join(SCRATCH, "walk.ts")) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === "\n") lineStarts.push(i + 1);
  const offsetAt = (pos) => Math.min((lineStarts[pos.line] ?? text.length) + pos.character, text.length);
  return {
    languageId,
    version: 1,
    isDirty: false,
    isClosed: false,
    eol: 1,
    lineCount: text.split("\n").length,
    fileName: fsPath,
    uri: { fsPath, path: fsPath, scheme: "file", toString: () => "file://" + fsPath, with() { return this; } },
    getText: (range) => (range ? text.slice(offsetAt(range.start), offsetAt(range.end)) : text),
    offsetAt,
    positionAt(offset) {
      let line = 0;
      while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) line += 1;
      return new Position(line, offset - lineStarts[line]);
    },
    lineAt(arg) {
      const n = typeof arg === "number" ? arg : arg.line;
      const t = text.split("\n")[n] ?? "";
      const m = t.match(/\S/);
      return { lineNumber: n, text: t, range: new Range(n, 0, n, t.length), firstNonWhitespaceCharacterIndex: m ? m.index : t.length, isEmptyOrWhitespace: !m };
    },
    save: async () => true,
  };
}

/** Register with a stubbed build, put the cursor in `walk`, press `command`. */
async function press({ command, config, service, listLocalModels, listModels, settleMs = 150 }) {
  __state.config = { fnGenProvider: "local-openai", localApiBase: BASE, ...config };
  __state.commands = {};
  __state.messages = [];
  const doc = makeDoc();
  __state.textDocuments = [doc];
  __state.commandHandlers = {
    "vscode.executeDocumentSymbolProvider": () => [
      { name: "walk", detail: "", kind: 11, range: new Range(1, 0, 3, 1), selectionRange: new Range(1, 16, 1, 20), children: [] },
    ],
  };
  const { lines, output } = channel();
  const context = { subscriptions: [], globalStorageUri: { fsPath: path.join(SCRATCH, "storage") } };
  B.registerFnGen(context, output, new B.ContextBlockStore(() => {}), {
    buildService: async () => ({
      tier: { id: "local-openai", fnGenEnabled: true, provisional: false },
      service: service ?? { dispose() {} },
      config: { apiBase: BASE, model: "qwen4", fallbackModel: "qwen4", maxTokens: 512, temperature: 0.2 },
    }),
    runOracle: async () => {},
    listLocalModels,
    listModels,
    ollamaCheck: async () => ({ stdout: "ollama version 0.0.0", exitCode: 0 }),
  });
  await new Promise((r) => setTimeout(r, 20));
  const p = new Position(2, 4);
  const sel = new Range(p, p);
  sel.active = p;
  sel.anchor = p;
  __state.activeTextEditor = {
    document: doc,
    viewColumn: 1,
    options: { tabSize: 2, insertSpaces: true },
    selection: sel,
    insertSnippet: async () => true,
    revealRange: () => {},
    edit: async (cb) => {
      cb({ replace() {}, insert() {}, delete() {} });
      return true;
    },
  };
  __state.messages = [];
  void Promise.resolve(__state.commands[command]()).catch((err) => lines.push(`[test] command threw: ${String(err)}`));
  await new Promise((r) => setTimeout(r, settleMs));
  const toasts = __state.messages.filter((m) => m.kind === "warn" || m.kind === "error");
  __state.activeTextEditor = undefined;
  __state.commandHandlers = {};
  for (const d of context.subscriptions) {
    try {
      d.dispose?.();
    } catch {
      /* teardown */
    }
  }
  __state.config = {};
  return { toasts, lines };
}

const show = (r) => `toasts=${JSON.stringify(r.toasts)}\nchannel=${r.lines.join("\n")}`;

test("2D Generate Function Body against a dead local-openai server names localApiBase and offers no Ollama start", async () => {
  const service = new B.FnGenService(
    { apiBase: BASE, model: "qwen4", fallbackModel: "qwen4", maxTokens: 512, temperature: 0.2 },
    async () => {
      throw fetchFailed();
    },
    () => {},
  );
  const r = await press({ command: "column80.generateFunction", service });
  assert.equal(r.toasts.length, 1, show(r));
  assert.equal(
    r.toasts[0].message,
    `Column 80: the local OpenAI-compatible server at ${BASE} did not answer, so nothing was written. Check that it is running and column80.localApiBase.`,
  );
  assert.deepEqual(r.toasts[0].actions, [], "no Start ollama serve");
});

test("2D Repair Function Body pre-flights the local server through a bounded read, never Ollama", async () => {
  const local = [];
  let ollama = 0;
  const r = await press({
    command: "column80.repairFunction",
    config: { repairEnabled: true },
    listLocalModels: async (base, signal) => {
      local.push({ base, signal });
      return undefined;
    },
    listModels: async () => {
      ollama += 1;
      return ["qwen3-coder:30b"];
    },
  });
  assert.equal(ollama, 0, "Ollama's catalogue is not this backend's");
  assert.equal(local.length, 1, show(r));
  assert.equal(local[0].base, BASE);
  assert.ok(local[0].signal instanceof AbortSignal, "the probe went through boundedList");
  assert.ok(r.lines.includes("[repair] manual repair: local-openai server unreachable"), show(r));
  assert.equal(r.toasts.length, 1, show(r));
  assert.equal(
    r.toasts[0].message,
    `Column 80: the local OpenAI-compatible server at ${BASE} did not answer, so the function was not repaired. Check that it is running and column80.localApiBase.`,
  );
  assert.deepEqual(r.toasts[0].actions, []);
});

test("2D Repair Function Body with a live local server passes the pre-flight", async () => {
  const r = await press({
    command: "column80.repairFunction",
    config: { repairEnabled: true },
    listLocalModels: async () => ["qwen4"],
    listModels: async () => {
      throw new Error("Ollama must not be asked");
    },
  });
  assert.ok(!r.lines.some((l) => l.includes("server unreachable")), show(r));
  assert.ok(!r.toasts.some((t) => t.actions.includes("Start ollama serve")), show(r));
});

async function pressReview(transport) {
  __state.config = { fnGenProvider: "local-openai", localApiBase: BASE };
  __state.messages = [];
  __state.commands = {};
  const SOURCE = "// touches the key\nexport function touch(key: string): boolean {\n  return key !== \"\";\n}";
  const doc = makeDoc(SOURCE);
  const headOffset = SOURCE.indexOf("export function");
  B.registerCriticizeAdvise({ subscriptions: [] }, channel().output, {
    resolveFunction: async () => ({
      span: { start: headOffset, end: SOURCE.length },
      headOffset,
      signature: "export function touch(key: string): boolean {",
      symbolName: "touch",
      languageId: "typescript",
      kind: "function",
      bodyOnly: false,
      headerIndent: "",
    }),
    tierGate: async () => ({ allowed: true }),
    tierMessage: () => undefined,
    transport: () => transport,
    inFlight: () => ({ begin: () => ({ release() {} }) }),
    presenter: () => ({ present: async () => "reject" }),
  });
  __state.activeTextEditor = { document: doc, selection: { active: new Position(1, 0) }, options: { tabSize: 4 } };
  try {
    await __state.commands[B.CRITICIZE_ADVISE_COMMAND_ID]();
  } finally {
    __state.activeTextEditor = undefined;
    __state.config = {};
  }
  return __state.messages.filter((m) => m.kind === "warn");
}

test("2D Review Function against a dead local-openai server names localApiBase and offers no Ollama start", async () => {
  const warns = await pressReview(async () => {
    throw fetchFailed();
  });
  assert.deepEqual(
    warns.map((w) => ({ message: w.message, actions: w.actions })),
    [
      {
        message: `Column 80: the local OpenAI-compatible server at ${BASE} did not answer, so Review Function could not run. Check that it is running and column80.localApiBase.`,
        actions: [],
      },
    ],
  );
});

test("2D Tighten Doc Comment against a dead local-openai server names localApiBase and offers no Ollama start", async () => {
  __state.config = { fnGenProvider: "local-openai", localApiBase: BASE };
  __state.messages = [];
  const warned = [];
  const WRAPPED = "// keeps the cache\nexport function walk() {}\n";
  try {
    await B.tightenDocComment(
      makeDoc(WRAPPED),
      new Position(0, 4),
      () => {},
      {
        presenter: { confirmDiff: async () => "accept" },
        resolveFunction: async () => undefined,
        resolvePrefill: async () => undefined,
        prefillLangFor: () => ({ localTypeDefs: () => new Map(), typeReference: () => undefined }),
        extractorFor: () => undefined,
        transport: () => async () => {
          throw fetchFailed();
        },
        modelTag: () => "qwen4",
        tierGate: async () => ({ allowed: true }),
        tierMessage: () => undefined,
      },
      {
        querySymbols: async () => [],
        fileExists: () => false,
        readFile: () => undefined,
        workspaceRoot: () => SCRATCH,
        config: () => ({ apiBase: BASE, model: "qwen4", fallbackModel: "qwen4", maxTokens: 2048, temperature: 0, numCtx: 16384 }),
        windowed: () => true,
        applyEdit: async () => true,
        review: async () => [],
        warn: (m) => warned.push(m),
      },
    );
  } finally {
    __state.config = {};
  }
  assert.equal(warned.length, 1, JSON.stringify(warned));
  assert.ok(
    warned[0].startsWith(
      `Column 80: the local OpenAI-compatible server at ${BASE} did not answer, so identifiers were not marked. Check that it is running and column80.localApiBase.`,
    ),
    warned[0],
  );
  assert.ok(!__state.messages.some((m) => (m.actions ?? []).includes("Start ollama serve")));
});

// ===========================================================================
// P1-R3: Select Hardware Tier reconnects local-openai under fimMode "on"
// ===========================================================================

async function firstRun(pick) {
  const realPick = window.showQuickPick;
  window.showQuickPick = pick;
  let changed = 0;
  let listed = 0;
  const { lines, output } = channel();
  __state.config = { fimMode: "on", fnGenProvider: "local-openai", localApiBase: BASE };
  try {
    await B.runFirstRunFlow({}, output, {
      probe: {
        runCommand: async () => ({ stdout: "16303\n", exitCode: 0 }),
        totalMemBytes: () => 61826 * 1048576,
        platformInfo: () => ({ platform: "linux", arch: "x64" }),
      },
      listModels: async () => {
        listed += 1;
        return ["qwen2.5-coder:1.5b-base"];
      },
      pull: async () => {
        throw new Error("nothing to pull");
      },
      ollamaCheck: async () => ({ stdout: "ollama version 0.0.0", exitCode: 0 }),
      fnGenModelChanged: () => {
        changed += 1;
      },
    });
  } finally {
    window.showQuickPick = realPick;
    __state.config = {};
  }
  return { changed, listed, lines };
}

test("P1-R3 fimMode on + local-openai: a resolved picker re-resolves fn-gen exactly once; FIM check still runs", async () => {
  const r = await firstRun(async (items) => items[0]);
  assert.equal(r.changed, 1, r.lines.join("\n"));
  assert.equal(r.listed, 1, "the FIM model is still checked on the FIM-on arm");
  assert.ok(r.lines.includes(`[carve] fn-gen backend=local-openai host=${BASE} (no local fn-gen model pull)`));
});

test("P1-R3 a dismissed picker changes nothing", async () => {
  const r = await firstRun(async () => undefined);
  assert.equal(r.changed, 0);
  assert.equal(r.listed, 0);
});

// R1 (review-v96-p2): `/models` ids are server text. printableModelId is the
// display form; gating and requests keep the raw id.
test("R1 printableModelId escapes newline, tab, DEL and U+2028; a plain id is unchanged", () => {
  const p = C.printableModelId;
  assert.equal(p("qwen3-coder:30b"), "qwen3-coder:30b");
  assert.equal(p("Qwen/Qwen3-Coder-30B-A3B-Instruct-GGUF"), "Qwen/Qwen3-Coder-30B-A3B-Instruct-GGUF");
  assert.equal(p("a\nb"), "a\\u000ab");
  assert.equal(p("a\tb"), "a\\u0009b");
  assert.equal(p("a\x7fb"), "a\\u007fb");
  assert.equal(p("a\u2028b"), "a\\u2028b");
  assert.equal(p("a\u2029b\u0085"), "a\\u2029b\\u0085");
  assert.equal(p("a\r\nb").includes("\n"), false);
  assert.equal(p("x fnGen=enabled"), "x fnGen\\u003denabled", "no forged key=value field");
});

test("R1 a single weird id is still adopted raw and printed escaped", async () => {
  const weird = "evil\nmodel";
  const r = await build({ localApiBase: "http://127.0.0.1:8080/v1" }, [weird]);
  assert.equal(r.tier.fnGenEnabled, true, "one-model server: adopted, gating unchanged");
  assert.equal(r.config.model, weird, "the request id stays raw");
  assert.ok(r.lines.every((l) => !l.includes("\n")), JSON.stringify(r.lines));
  assert.ok(r.lines.some((l) => l.includes("model=evil\\u000amodel source=server-models fnGen=enabled")), JSON.stringify(r.lines));
});
