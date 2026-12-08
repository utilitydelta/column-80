// Adversarial evidence test (Phase 2 TypeScript worker recovery). Failing row
// is a finding. Run:
//   SKIP_LIVE=1 node --test test/c80p2-adv-worker.test.cjs
//
// Finding 6: a crashed tsWorker is never replaced. TsWorkerClient clears its
//   `worker` on exit, but ProjectPool.get() returns the already-cached handle
//   for the key unconditionally, so every later query rejects with "ts worker
//   is not running" until some unrelated manifest restart happens. The worker
//   is faked here (module-object seam) so no TypeScript build is involved.

const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");
const wt = require("worker_threads");
const { bundleCore } = require("./.blind-util.cjs");

const realWorker = wt.Worker;

class FakeWorker extends EventEmitter {
  constructor() {
    super();
    this.dead = false;
  }
  postMessage(message) {
    setImmediate(() => {
      if (this.dead) return;
      const result =
        message.method === "start"
          ? { roots: ["/fake/root"] }
          : message.method === "trackedUris"
            ? []
            : null;
      this.emit("message", { id: message.id, ok: true, result });
    });
  }
  async terminate() {
    this.dead = true;
  }
}

let mod = {};
let cleanup = () => {};
let bundleError;
try {
  // Bundle FIRST: esbuild itself uses worker_threads and breaks if Worker is
  // patched during build. The bundle reads require("worker_threads").Worker at
  // call time, so patching afterwards still reaches TsWorkerClient.
  ({ mod, cleanup } = bundleCore("c80p2-adv-worker", `export { ProjectPool } from "../src/cli/projectPool";\n`));
} catch (e) {
  bundleError = e;
}
const { ProjectPool } = mod;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("worker crash: the next query must recover the TypeScript extractor [finding: dead handle cached]", async (ctx) => {
  if (bundleError) return ctx.skip(`bundle failed: ${bundleError.message}`);
  // The bundle captured the worker_threads module object at load, so patch the
  // property (not the binding) for the duration of this test.
  const created = [];
  class RecordingWorker extends FakeWorker {
    constructor() {
      super();
      created.push(this);
    }
  }
  wt.Worker = RecordingWorker;
  try {
    const pool = new ProjectPool();
    const root = "/fake/root";
    const first = await pool.get(root, "typescript");
    assert.strictEqual(created.length, 1, "one worker was created");
    const status = await pool.status();
    assert.strictEqual(status[0].state, "ready", "the fake worker reports ready");

    // Simulate a worker crash the way TsWorkerClient observes it.
    created[0].dead = true;
    created[0].emit("exit", 1);
    await sleep(10);

    let queryError;
    try {
      await pool.withRead(root, "typescript", (handle) => handle.resolveType("Later"));
    } catch (e) {
      queryError = e;
    }
    assert.strictEqual(
      queryError,
      undefined,
      `a query after a worker crash must recover (spawn a replacement), not reject; got ${queryError && queryError.message}`
    );

    const second = await pool.get(root, "typescript");
    assert.notStrictEqual(second, first, "a crashed extractor must not be handed back as the live handle");
  } finally {
    wt.Worker = realWorker;
  }
});

test.after(() => cleanup());
