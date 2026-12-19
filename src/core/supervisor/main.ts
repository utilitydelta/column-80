/**
 * Entry point of `dist/supervisor.js`, the detached per-user model-server
 * supervisor (session-v97 M2b). A window starts it with `process.execPath`
 * and `ELECTRON_RUN_AS_NODE=1` (supervisorClient.ts `connectOrSpawn`); it takes
 * no arguments and reads only its environment:
 *
 *   COLUMN80_STORE_DIR       the store; default store.ts `defaultStoreDir`
 *
 * The rendezvous dir comes from the uid (rendezvous.ts `defaultRuntimeDir`).
 * The window starts it with an allowlisted environment (`supervisorEnv`).
 *
 * Test-only, honoured only when `COLUMN80_SUPERVISOR_TEST=1` is set AND this is
 * not a release bundle (esbuild define `__RELEASE__`, true only in the build
 * `vscode:prepublish` runs; m2-surface.md E6). A release build ignores them all:
 *
 *   COLUMN80_RUNTIME_DIR                 the rendezvous dir
 *   COLUMN80_SUPERVISOR_TEST_SERVER      a script run as `<execPath> <script> <llama-server args>`
 *                                        in place of the store's llama-server
 *   COLUMN80_SUPERVISOR_TEST_CATALOGUE   a JSON array of catalogue rows replacing CATALOGUE
 *   COLUMN80_SUPERVISOR_IDLE_MS          idle exit delay (default 10 min)
 *   COLUMN80_SUPERVISOR_READY_TIMEOUT_MS how long a server may take to answer /health (default 10 min)
 *   COLUMN80_SUPERVISOR_TEST_PROTO       the protocol this supervisor speaks (default PROTO)
 *
 * The store is still resolved and checked with a test server: every object and
 * the runtime folder must exist, only the binary that runs differs.
 */
import * as os from "node:os";
import { defaultStoreDir } from "../store";
import { PROTO } from "./protocol";
import { defaultRuntimeDir, ensureRuntimeDir, testHooksOn } from "./rendezvous";
import { catalogueRows } from "./resolve";
import { IDLE_MS, READY_TIMEOUT_MS, runSupervisor } from "./supervisor";

declare const __COLUMN80_VERSION__: string | undefined;
const VERSION = typeof __COLUMN80_VERSION__ === "string" ? __COLUMN80_VERSION__ : "dev";

function positive(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
}

const env = process.env;
const testHooks = testHooksOn(env);
const testVar = (name: string): string | undefined => (testHooks && env[name] !== "" ? env[name] : undefined);
const dir = defaultRuntimeDir(env);
try {
  ensureRuntimeDir(dir);
} catch (err) {
  process.stderr.write(`${new Date().toISOString()} ${process.pid} [runtime] ${(err as Error).message}\n`);
  process.exit(1);
}
runSupervisor({
  dir,
  storeDir: defaultStoreDir(env, process.platform, os.homedir()),
  platformKey: `${process.platform}-${process.arch}`,
  rows: catalogueRows(env, testHooks),
  idleMs: positive(testVar("COLUMN80_SUPERVISOR_IDLE_MS"), IDLE_MS),
  readyTimeoutMs: positive(testVar("COLUMN80_SUPERVISOR_READY_TIMEOUT_MS"), READY_TIMEOUT_MS),
  proto: positive(testVar("COLUMN80_SUPERVISOR_TEST_PROTO"), PROTO),
  version: VERSION,
  testServer: testVar("COLUMN80_SUPERVISOR_TEST_SERVER"),
  testHooks,
});
