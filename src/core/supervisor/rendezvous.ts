/**
 * Where the supervisor and its windows meet (session-v97 M2b, spikes/lifecycle):
 * one per-user runtime directory holding the socket, the spawn lock, the
 * supervisor's log and its record of the servers it launched.
 *
 * On Linux the directory comes from the uid, never from the environment, so
 * two windows with different `XDG_RUNTIME_DIR` or `TMPDIR` still meet at one
 * supervisor: `/run/user/<uid>/column80` when `/run/user/<uid>` exists and is
 * owned by the uid, else `/tmp/column80-<uid>`. Elsewhere `$XDG_RUNTIME_DIR/
 * column80`, else `<os.tmpdir()>/column80-<uid>` (macOS and Windows naming is
 * deferred to M5). `COLUMN80_RUNTIME_DIR` replaces all of this only with the
 * test hooks on (a non-release build AND `COLUMN80_SUPERVISOR_TEST=1`), on
 * both sides. It is never under an editor's globalStorage: Code, Insiders,
 * Cursor and VSCodium would each start a 15 GB server, and a macOS
 * globalStorage socket path passes the 104-byte cap.
 *
 * The directory must be a real directory owned by this uid with mode 0700;
 * anything else is refused, because a socket in a directory another user can
 * write is a socket they can replace (G14).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

declare const __RELEASE__: boolean | undefined;

/** True in the bundle `vscode:prepublish` builds (esbuild.mjs --release). */
export function isReleaseBuild(): boolean {
  return typeof __RELEASE__ === "boolean" && __RELEASE__;
}

/** The test hooks (m2-surface.md E6): a non-release build AND `COLUMN80_SUPERVISOR_TEST=1`. */
export function testHooksOn(env: NodeJS.ProcessEnv): boolean {
  return !isReleaseBuild() && env.COLUMN80_SUPERVISOR_TEST === "1";
}

export interface RendezvousPaths {
  dir: string;
  sock: string;
  lock: string;
  /** `{pid, proto}` of the listening supervisor. */
  supJson: string;
  /** The servers the supervisor launched, with their launch tokens (orphan reaping). */
  serverJson: string;
  /** The supervisor's stdout and stderr: every `[runtime]` line. */
  log: string;
  /** Written by a supervisor retiring for a newer protocol: `{proto, at}`. */
  retired: string;
}

export interface RuntimeDirHost {
  platform: string;
  uid: number;
  tmpdir: string;
  testHooks: boolean;
  /** Whether `/run/user/<uid>` exists and is owned by `uid` (Linux). */
  runUserOk: (uid: number) => boolean;
}

export function runtimeDirFor(env: NodeJS.ProcessEnv, host: RuntimeDirHost): string {
  const override = env.COLUMN80_RUNTIME_DIR;
  if (host.testHooks && override !== undefined && override !== "") {
    return override;
  }
  if (host.platform === "linux") {
    return host.runUserOk(host.uid) ? path.join("/run/user", String(host.uid), "column80") : path.join("/tmp", `column80-${host.uid}`);
  }
  const xdg = env.XDG_RUNTIME_DIR;
  if (host.platform !== "win32" && xdg !== undefined && xdg !== "") {
    return path.join(xdg, "column80");
  }
  return path.join(host.tmpdir, `column80-${host.uid}`);
}

function runUserOwned(uid: number): boolean {
  try {
    const st = fs.lstatSync(path.join("/run/user", String(uid)));
    return st.isDirectory() && st.uid === uid;
  } catch {
    return false;
  }
}

/** This process's runtime dir by the rule above. */
export function defaultRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  return runtimeDirFor(env, {
    platform: process.platform,
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    tmpdir: os.tmpdir(),
    testHooks: testHooksOn(env),
    runUserOk: runUserOwned,
  });
}

export function rendezvousPaths(dir: string, platform: string = process.platform): RendezvousPaths {
  const pipe = `\\\\.\\pipe\\column80-${createHash("sha256").update(dir).digest("hex").slice(0, 16)}`;
  return {
    dir,
    sock: platform === "win32" ? pipe : path.join(dir, "sup.sock"),
    lock: path.join(dir, "spawn.lock"),
    supJson: path.join(dir, "supervisor.json"),
    serverJson: path.join(dir, "server.json"),
    log: path.join(dir, "supervisor.log"),
    retired: path.join(dir, "retired.json"),
  };
}

// ---- the environment a supervisor and its servers get -------------------------

const ALLOWED_ENV = new Set(["PATH", "HOME", "USER", "LOGNAME", "LANG", "TZ", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "COLUMN80_STORE_DIR", "ELECTRON_RUN_AS_NODE"]);
// Windows names its variables in any case (`Path`), and a process started
// without `SystemRoot` cannot open a socket, nor find the store without
// `LOCALAPPDATA`. None of these can redirect a library load the way the
// Linux variables the allowlist keeps out can.
const ALLOWED_ENV_WIN32 = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP",
  "USERPROFILE", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "COLUMN80_STORE_DIR", "ELECTRON_RUN_AS_NODE",
]);

/**
 * The environment the supervisor and every server it launches inherit: an
 * allowlist, so one window's `NODE_OPTIONS`, `LD_PRELOAD`, `LD_LIBRARY_PATH`,
 * `CUDA_*` or `LLAMA_*` never reaches the process every window shares.
 * `LC_*` passes. The test variables (`COLUMN80_SUPERVISOR_*`, which holds
 * every `COLUMN80_SUPERVISOR_TEST*`, and `COLUMN80_RUNTIME_DIR`) pass only in
 * a non-release build.
 */
export function supervisorEnv(env: NodeJS.ProcessEnv, platform: string = process.platform): Record<string, string> {
  const out: Record<string, string> = {};
  const tests = !isReleaseBuild();
  if (platform === "win32") {
    for (const [k, v] of Object.entries(env)) {
      const K = k.toUpperCase();
      if (v !== undefined && (ALLOWED_ENV_WIN32.has(K) || (tests && (K.startsWith("COLUMN80_SUPERVISOR_") || K === "COLUMN80_RUNTIME_DIR")))) {
        out[K === "PATH" ? "PATH" : k] = v;
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) {
      continue;
    }
    if (ALLOWED_ENV.has(k) || k.startsWith("LC_") || (tests && (k.startsWith("COLUMN80_SUPERVISOR_") || k === "COLUMN80_RUNTIME_DIR"))) {
      out[k] = v;
    }
  }
  return out;
}

export class RuntimeDirError extends Error {
  constructor(readonly dir: string, why: string) {
    super(`refusing the supervisor runtime dir ${dir}: ${why}`);
    this.name = "RuntimeDirError";
  }
}

/** Creates `dir` (mode 0700, its parent must exist) when it is missing, then
 *  refuses it unless it is a real directory, not a symlink, owned by this uid,
 *  with mode 0700. Windows has no uid or mode bits; its rendezvous is a named pipe. */
export function ensureRuntimeDir(dir: string): void {
  const d = dir.length > 1 ? dir.replace(/[\\/]+$/, "") : dir;
  try {
    fs.mkdirSync(d, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new RuntimeDirError(dir, `cannot create it (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
    }
  }
  if (process.platform === "win32") {
    return;
  }
  const st = fs.lstatSync(d);
  if (st.isSymbolicLink()) {
    throw new RuntimeDirError(dir, "it is a symlink");
  }
  if (!st.isDirectory()) {
    throw new RuntimeDirError(dir, "it is not a directory");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
  if (st.uid !== uid) {
    throw new RuntimeDirError(dir, `it is owned by uid ${st.uid}, not ${uid}`);
  }
  if ((st.mode & 0o777) !== 0o700) {
    throw new RuntimeDirError(dir, `its mode is ${(st.mode & 0o777).toString(8)}, not 700`);
  }
}

/** True for a live process. Only a positive integer is ever handed to the
 *  kernel, and only signal 0 (kill on a failed spawn is a garbage pid). */
export function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A loopback port free right now (the same probe as recogniser.ts). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A connected socket, or the connect's error code (`ECONNREFUSED` is the only
 *  code that proves a socket file stale; `ENOENT` means there is none). */
export function tryConnect(sock: string): Promise<{ sock: net.Socket } | { code: string }> {
  return new Promise((resolve) => {
    const s = net.connect(sock);
    s.once("connect", () => {
      s.removeAllListeners("error");
      resolve({ sock: s });
    });
    s.once("error", (err: NodeJS.ErrnoException) => resolve({ code: err.code ?? "EUNKNOWN" }));
  });
}
