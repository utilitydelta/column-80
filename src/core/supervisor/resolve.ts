/**
 * Turns a window's `{rowId, autocomplete}` into the exact processes to launch,
 * from the supervisor's own compiled-in catalogue and the store (m2-surface.md
 * M2b: never argv, paths or URLs from a window). Nothing is installed here: the
 * supervisor launches only what the store already holds, and a missing object
 * is a named failure.
 *
 * Every path the supervisor hands to a process (each model object, the
 * runtime folders, the exe and each library folder) must be a regular file or
 * directory, not a symlink, owned by this uid, whose real path is inside the
 * store: a symlink planted in the store never runs an outside binary. The
 * `.so` links inside a library folder are the runtime's own (libggml.so ->
 * libggml.so.0) and are not checked one by one.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { CATALOGUE, FIM_ROW, LLAMA_CPP_RELEASE, artifactsFor, llamaRuntimeArtifacts } from "../catalogue";
import type { CatalogueRow } from "../catalogue";
import { buildFimLaunch, buildGenLaunch, launchOrder } from "../launch";
import type { LaunchHost, LaunchSpec } from "../launch";
import { locateRuntime, objectPath, runtimeDir } from "../store";
import type { ManagedSetup } from "./protocol";

export interface PlannedServer {
  role: "fim" | "gen";
  /** The launch at a given port. Ports are picked just before each spawn. */
  build: (port: number) => LaunchSpec;
}

export type Plan = { ok: true; servers: PlannedServer[] } | { ok: false; reason: string };

export interface ResolveDeps {
  rows: readonly CatalogueRow[];
  storeDir: string;
  platformKey: string;
  /** Test-only: a script run with `execPath` in place of llama-server. */
  testServer?: string;
  execPath?: string;
}

/** Why `p` may not be used, "missing" when it does not exist, or undefined when it may. */
export function storePathProblem(p: string, kind: "file" | "dir", storeReal: string): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return "missing";
  }
  if (st.isSymbolicLink()) {
    return "it is a symlink";
  }
  if (kind === "file" ? !st.isFile() : !st.isDirectory()) {
    return kind === "file" ? "it is not a regular file" : "it is not a directory";
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
  if (st.uid !== uid) {
    return `it is owned by uid ${st.uid}, not ${uid}`;
  }
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    return "missing";
  }
  const rel = path.relative(storeReal, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return `its real path ${real} is outside the store`;
  }
  return undefined;
}

/** The servers `setup` needs, in launch order (FIM first), or why it cannot start. */
export async function resolvePlan(setup: ManagedSetup, deps: ResolveDeps): Promise<Plan> {
  const row = deps.rows.find((r) => r.id === setup.rowId);
  if (row === undefined) {
    return { ok: false, reason: `unknown catalogue row ${JSON.stringify(setup.rowId)}` };
  }
  if (row.runtime !== "llama-server") {
    return { ok: false, reason: `${row.id} runs on ${row.runtime}, not a managed llama-server` };
  }
  if (setup.autocomplete && row.fim === undefined) {
    return { ok: false, reason: `${row.id} has no launch with autocomplete` };
  }
  let storeReal: string;
  try {
    storeReal = fs.realpathSync(deps.storeDir);
  } catch {
    return { ok: false, reason: `missing from the store: the store itself (${deps.storeDir})` };
  }
  const check = (file: string, p: string, kind: "file" | "dir"): string | undefined => {
    const why = storePathProblem(p, kind, storeReal);
    if (why === undefined) {
      return undefined;
    }
    return why === "missing" ? `missing from the store: ${file} (${p})` : `refusing ${file} in the store (${p}): ${why}`;
  };
  const files: Record<string, string> = {};
  // The runtime is its extracted dir (checked below), not the archive objects:
  // an installed runtime whose archives were collected is still installed.
  const runtimeShas = new Set(llamaRuntimeArtifacts(deps.platformKey).map((a) => a.sha256));
  const wanted = artifactsFor(row, deps.platformKey)
    .filter((a) => !runtimeShas.has(a.sha256))
    .map((a) => ({ file: a.file, sha256: a.sha256 }));
  if (setup.autocomplete) {
    wanted.push({ file: FIM_ROW.file, sha256: FIM_ROW.sha256 });
  }
  for (const a of wanted) {
    const p = objectPath(deps.storeDir, a.sha256);
    const why = check(a.file, p, "file");
    if (why !== undefined) {
      return { ok: false, reason: why };
    }
    files[a.file] = p;
  }
  const exeName = LLAMA_CPP_RELEASE.builds[deps.platformKey]?.exe;
  const archives = llamaRuntimeArtifacts(deps.platformKey);
  if (exeName === undefined || archives.length === 0) {
    return { ok: false, reason: `no pinned llama.cpp runtime for ${deps.platformKey}` };
  }
  const dirs: string[] = [];
  for (const a of archives) {
    const dir = runtimeDir(deps.storeDir, a.sha256);
    const why = check(a.file, dir, "dir");
    if (why !== undefined) {
      return { ok: false, reason: why };
    }
    dirs.push(dir);
  }
  const runtime = await locateRuntime(dirs, exeName);
  if (runtime === undefined) {
    return { ok: false, reason: `missing from the store: ${exeName} (${dirs.join(", ")})` };
  }
  const exeWhy = check(exeName, runtime.exe, "file");
  if (exeWhy !== undefined) {
    return { ok: false, reason: exeWhy };
  }
  for (const d of runtime.libDirs) {
    const why = check("a runtime library folder", d, "dir");
    if (why !== undefined) {
      return { ok: false, reason: why };
    }
  }
  // LD_LIBRARY_PATH is the runtime's folders only, never an inherited value.
  // Windows PATH also carries the system folders, so it keeps the supervisor's
  // own (already allowlisted) PATH after the runtime's folders.
  const host: LaunchHost = { platform: process.platform, env: process.platform === "win32" ? { PATH: process.env.PATH ?? "" } : {} };
  const substitute = (spec: LaunchSpec): LaunchSpec =>
    deps.testServer === undefined
      ? spec
      : { exe: deps.execPath ?? process.execPath, args: [deps.testServer, ...spec.args], env: { ...spec.env, ELECTRON_RUN_AS_NODE: "1" } };
  // Build once at port 0 so a launch defect (no -ngl, a host flag) fails here,
  // before anything running is stopped.
  try {
    buildGenLaunch(row, setup.autocomplete, files, runtime, 0, host);
    if (setup.autocomplete) {
      buildFimLaunch(files, runtime, 0, host);
    }
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  const servers = launchOrder(setup.autocomplete).map(
    (role): PlannedServer => ({
      role,
      build: (port) =>
        substitute(role === "fim" ? buildFimLaunch(files, runtime, port, host) : buildGenLaunch(row, setup.autocomplete, files, runtime, port, host)),
    }),
  );
  return { ok: true, servers };
}

/** The compiled-in catalogue, or the rows in `COLUMN80_SUPERVISOR_TEST_CATALOGUE`
 *  (a JSON array of catalogue rows) when the test hooks are on (main.ts). */
export function catalogueRows(env: NodeJS.ProcessEnv, testHooks: boolean): readonly CatalogueRow[] {
  const file = testHooks ? env.COLUMN80_SUPERVISOR_TEST_CATALOGUE : undefined;
  if (file === undefined || file === "") {
    return CATALOGUE;
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as CatalogueRow[];
}
