// session-v97 M0, white-box: the FIM request names its sampler.
//
// Ollama 0.40 moved FIM onto its llama-server runner, whose `repeat_penalty`
// default is 1.0 where 0.30.x used 1.1. With no sampler in the request, 20 of
// 20 big-prompt completions ran past the suffix to num_predict; naming the 0.30
// values restored a clean stop on 6 of 6 (session-v97/spikes/ollama040 item 7).
//
// The frozen contracts (blind-ollama, blind-v25-wiring) pin a bare generateFim
// call's options to exactly {num_predict, temperature}, so the sampler is an
// optional param: absent on a bare call, always set by CompletionService.
//
// Run: SKIP_LIVE=1 node --test test/impl-v97-m0-fim-sampler.test.cjs
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "impl-v97-m0",
  `export { generateFim, FIM_SAMPLER } from "../src/core/ollama";
export { CompletionService } from "../src/core/completionService";
`,
);
const { generateFim, FIM_SAMPLER, CompletionService } = mod;
test.after(cleanup);

function startServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(JSON.stringify({ response: "a + b" }) + "\n" + JSON.stringify({ response: "", done: true }) + "\n");
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ apiBase: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() }),
    ),
  );
}

const PARAMS = { model: "m", prefix: "p", suffix: "s", maxTokens: 64, temperature: 0.01 };

test("FIM_SAMPLER carries the Ollama 0.30 defaults the spike restored", () => {
  assert.deepStrictEqual({ ...FIM_SAMPLER }, { repeatPenalty: 1.1, repeatLastN: 64, topK: 40, topP: 0.9 });
});

test("a sampler on the params lands in the request options as Ollama's names", async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  await generateFim({ ...PARAMS, apiBase: srv.apiBase, signal: new AbortController().signal, sampler: FIM_SAMPLER, numCtx: 4096 });
  assert.deepStrictEqual(srv.requests[0].options, {
    num_predict: 64,
    temperature: 0.01,
    num_ctx: 4096,
    repeat_penalty: 1.1,
    repeat_last_n: 64,
    top_k: 40,
    top_p: 0.9,
  });
});

test("no sampler on the params: options are exactly what they were (the frozen shape)", async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  await generateFim({ ...PARAMS, apiBase: srv.apiBase, signal: new AbortController().signal });
  assert.deepStrictEqual(srv.requests[0].options, { num_predict: 64, temperature: 0.01 });
});

test("CompletionService sends FIM_SAMPLER on every FIM request, the primary and the alternates", async () => {
  const seen = [];
  const cfg = {
    apiBase: "http://127.0.0.1:1",
    model: "m",
    maxTokens: 64,
    temperature: 0.01,
    debounceMs: 0,
    prefixChars: 200,
    suffixChars: 100,
    multiline: true,
    cacheCapacity: 10,
  };
  const svc = new CompletionService(cfg, async (p) => {
    seen.push(p);
    return { text: `x${seen.length}()`, ttftMs: 1, totalMs: 2 };
  });
  await svc.complete({ prefix: "const a = ", suffix: ";\n", manual: true, alternatives: 3 });
  svc.dispose();
  assert.strictEqual(seen.length, 3, "the primary and two alternates");
  for (const p of seen) assert.deepStrictEqual(p.sampler, FIM_SAMPLER);
});
