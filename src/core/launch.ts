/**
 * Launch arguments for the managed llama-server processes (session-v97 M2):
 * pure functions from a catalogue row, the store's file paths and a port to the
 * exact argv and environment. The supervisor (M2b) spawns what this returns.
 *
 * Every launch keeps the row's explicit `-ngl`, `-c` and `-np` (goal
 * Invariant 5: an unset arg can be silently shrunk by `--fit`) and binds
 * `--host 127.0.0.1` (Invariant 4); a launch that lacks any of them throws
 * rather than starting a server that might not fit or might listen wider.
 */
import { FIM_ROW, loopbackArgs } from "./catalogue";
import type { CatalogueRow } from "./catalogue";
import type { RuntimePaths } from "./store";

export interface LaunchSpec {
  exe: string;
  args: string[];
  /** Variables to set over the inherited environment. */
  env: Record<string, string>;
}

/** The host facts a launch reads. Default: this process's. */
export interface LaunchHost {
  platform: string;
  env: NodeJS.ProcessEnv;
}

const THIS_HOST = (): LaunchHost => ({ platform: process.platform, env: process.env });

/** The flags whose value is a model file name, resolved to its store path. */
const FILE_FLAGS = new Set(["-m", "--model", "--spec-draft-model", "-md", "--model-draft"]);
const REQUIRED_FLAGS = ["-ngl", "-c", "-np"];

/** Which server starts first. With autocomplete the FIM server is up and ready
 *  before the generator launches, because the generator sizes itself to the VRAM
 *  free when it starts (spikes/README.md S2 started FIM first). */
export function launchOrder(autocomplete: boolean): Array<"fim" | "gen"> {
  return autocomplete ? ["fim", "gen"] : ["gen"];
}

function resolveFiles(args: readonly string[], files: Record<string, string>, what: string): string[] {
  const out = [...args];
  for (let i = 0; i < out.length - 1; i++) {
    if (FILE_FLAGS.has(out[i])) {
      const name = out[i + 1];
      const abs = files[name];
      if (abs === undefined) {
        throw new Error(`${what}: no stored path for ${name}`);
      }
      out[i + 1] = abs;
      i++;
    }
  }
  return out;
}

function requireFlags(args: readonly string[], what: string): void {
  for (const flag of REQUIRED_FLAGS) {
    if (!args.includes(flag)) {
      throw new Error(`${what}: launch has no explicit ${flag}`);
    }
  }
  if (args.includes("--host") || args.includes("--port")) {
    throw new Error(`${what}: launch args name a host or port; the launcher binds 127.0.0.1`);
  }
}

/** `LD_LIBRARY_PATH` = the runtime's lib dirs before any inherited value, on Linux;
 *  nothing elsewhere. */
export function runtimeEnv(runtime: RuntimePaths, host: LaunchHost = THIS_HOST()): Record<string, string> {
  if (host.platform === "win32") {
    // Windows finds a DLL beside the exe or on PATH. cudart unpacks into its
    // own store folder, so its folder goes on PATH, ahead of the system's.
    const inherited = Object.entries(host.env).find(([k]) => k.toUpperCase() === "PATH")?.[1];
    const parts = [...runtime.libDirs, ...(inherited !== undefined && inherited !== "" ? [inherited] : [])];
    return parts.length === 0 ? {} : { PATH: parts.join(";") };
  }
  if (host.platform !== "linux") {
    return {};
  }
  const existing = host.env.LD_LIBRARY_PATH;
  const parts = [...runtime.libDirs, ...(existing !== undefined && existing !== "" ? [existing] : [])];
  return parts.length === 0 ? {} : { LD_LIBRARY_PATH: parts.join(":") };
}

/** The generation server: the row's `launch`, or `fim.launch` with autocomplete,
 *  every model file name replaced by its store path, then
 *  `--host 127.0.0.1 --port <port>`. */
export function buildGenLaunch(
  row: CatalogueRow,
  autocomplete: boolean,
  files: Record<string, string>,
  runtime: RuntimePaths,
  port: number,
  host: LaunchHost = THIS_HOST(),
): LaunchSpec {
  if (row.runtime !== "llama-server") {
    throw new Error(`${row.id}: runtime ${row.runtime} is not launched as llama-server`);
  }
  let base = row.launch;
  if (autocomplete) {
    if (row.fim === undefined) {
      throw new Error(`${row.id}: has no launch with autocomplete`);
    }
    base = row.fim.launch;
  }
  requireFlags(base, row.id);
  return {
    exe: runtime.exe,
    args: [...resolveFiles(base, files, row.id), ...loopbackArgs(port)],
    env: runtimeEnv(runtime, host),
  };
}

/** The FIM server: `FIM_ROW.launch` with the FIM model's store path, then the
 *  loopback binding. */
export function buildFimLaunch(
  files: Record<string, string>,
  runtime: RuntimePaths,
  port: number,
  host: LaunchHost = THIS_HOST(),
): LaunchSpec {
  requireFlags(FIM_ROW.launch, FIM_ROW.id);
  // The launch names the model by the Ollama blob name the spike loaded; the
  // store keys it by `FIM_ROW.file` (C3). Either key resolves.
  const launch = FIM_ROW.launch.map((arg, i) => (FIM_ROW.launch[i - 1] === "-m" && files[arg] === undefined ? FIM_ROW.file : arg));
  return {
    exe: runtime.exe,
    args: [...resolveFiles(launch, files, FIM_ROW.id), ...loopbackArgs(port)],
    env: runtimeEnv(runtime, host),
  };
}
