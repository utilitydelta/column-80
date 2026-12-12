/**
 * The `c80` side of the daemon conversation: one-shot NDJSON requests, the
 * detached spawn behind `c80 warm`, and the wait-for-socket handshake.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { StringDecoder } from "string_decoder";
import { canonicalRoot, lockPathFor, repoKey, runtimeDir, socketPathFor } from "./paths";
import type { DaemonRequest, DaemonResponse } from "./protocol";

const CONNECT_PROBE_MS = 1000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_SOCKET_BYTES = 100;

interface SocketProbe {
  socketPath: string;
  exists: boolean;
  unsafeError?: string;
}

function uid(): string {
  return typeof process.getuid === "function" ? String(process.getuid()) : "user";
}

function readOnlyCanonical(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const trailing: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.push(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync(current);
        return path.join(realAncestor, ...trailing.reverse());
      } catch {
        // Walk up until an existing ancestor can be canonicalized without creating dirs.
      }
    }
  }
}

function inspectExistingDir(dir: string): "missing" | "safe" | "unsafe" {
  if (process.platform === "win32") {
    return "safe";
  }
  const target = path.resolve(dir);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(target);
  } catch {
    return "missing";
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return "unsafe";
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    return "unsafe";
  }
  return "safe";
}

/** Read-only mirror of `src/cli/paths.ts` (`runtimeDir`/`baseDirFor`/`socketPathFor`):
 *  resolves the daemon socket path and checks directory safety without ever
 *  creating or modifying directories on disk. */
function probeSocketPathFor(repoRoot: string): SocketProbe {
  const key = repoKey(repoRoot);
  if (process.platform === "win32") {
    return { socketPath: `\\\\.\\pipe\\c80d-${uid()}-${key}`, exists: true };
  }
  const override = process.env.C80_RUNTIME_DIR;
  const rawBase = override && override.length > 0 ? override : path.join(os.tmpdir(), `c80-${uid()}`);
  const baseState = inspectExistingDir(rawBase);
  const base = baseState === "unsafe" ? path.resolve(rawBase) : readOnlyCanonical(rawBase);
  const candidate = path.join(base, `${key}.sock`);
  if (Buffer.byteLength(candidate) < MAX_SOCKET_BYTES) {
    if (baseState === "unsafe") {
      return {
        socketPath: candidate,
        exists: false,
        unsafeError: `unsafe runtime directory: ${path.resolve(rawBase)}`,
      };
    }
    if (baseState === "missing") {
      return { socketPath: candidate, exists: false };
    }
    return { socketPath: candidate, exists: fs.existsSync(candidate) };
  }
  const rawShort = path.join(
    os.tmpdir(),
    `c80-${uid()}-${crypto.createHash("sha256").update(base).digest("hex").slice(0, 8)}`,
  );
  const shortState = inspectExistingDir(rawShort);
  const shortBase = shortState === "unsafe" ? path.resolve(rawShort) : readOnlyCanonical(rawShort);
  const shortSocket = path.join(shortBase, `${key}.sock`);
  if (baseState === "unsafe") {
    return {
      socketPath: shortSocket,
      exists: false,
      unsafeError: `unsafe runtime directory: ${path.resolve(rawBase)}`,
    };
  }
  if (shortState === "unsafe") {
    return {
      socketPath: shortSocket,
      exists: false,
      unsafeError: `unsafe runtime directory: ${path.resolve(rawShort)}`,
    };
  }
  if (baseState === "missing" || shortState === "missing") {
    return { socketPath: shortSocket, exists: false };
  }
  return { socketPath: shortSocket, exists: fs.existsSync(shortSocket) };
}

/** Return the expected daemon socket path for `repoRoot` without creating
 *  directories or throwing on unsafe runtime dirs. */
export function peekSocketPathFor(repoRoot: string): string {
  return probeSocketPathFor(repoRoot).socketPath;
}

/** One request over a fresh connection. Rejects when no daemon is listening. */
export function requestOnce(
  repoRoot: string,
  method: string,
  params?: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  const probe = probeSocketPathFor(repoRoot);
  if (probe.unsafeError !== undefined) {
    return Promise.reject(new Error(probe.unsafeError));
  }
  if (process.platform !== "win32" && !probe.exists) {
    return Promise.reject(new Error(`no daemon socket at ${probe.socketPath}`));
  }
  const socketPath = probe.socketPath;
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let settled = false;
    const finish = (err: Error | undefined, value?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err !== undefined) {
        reject(err);
      } else {
        resolve(value);
      }
    };
    const tryHandleLine = (): void => {
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as DaemonResponse;
        if (response.ok) {
          finish(undefined, response.result);
        } else {
          const rpcErr = new Error(response.error.message) as Error & { code?: string };
          if (typeof response.error.code === "string" && response.error.code.length > 0) {
            rpcErr.code = response.error.code;
          }
          finish(rpcErr);
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };
    const timer = setTimeout(() => finish(new Error(`${method} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref();
    socket.on("connect", () => {
      const request: DaemonRequest = { id: 1, method, ...(params !== undefined ? { params } : {}) };
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      tryHandleLine();
    });
    socket.on("end", () => {
      if (settled) {
        return;
      }
      buffer += decoder.end();
      tryHandleLine();
    });
    socket.on("error", (err) => finish(err));
    socket.on("close", () => finish(new Error(`${method} connection closed before reply`)));
  });
}

async function isAlive(repoRoot: string): Promise<boolean> {
  try {
    await requestOnce(repoRoot, "ping", undefined, CONNECT_PROBE_MS);
    return true;
  } catch {
    return false;
  }
}

/** Return true when a live `c80d` daemon is already listening for `repoRoot`,
 *  without spawning a daemon or creating runtime directories on disk. */
export async function isDaemonRunning(repoRoot: string): Promise<boolean> {
  return isAlive(canonicalRoot(repoRoot));
}

/** Ensure a daemon is listening, spawning one detached when it is not. The
 *  daemon's own lock directory makes ten concurrent starters collapse to one
 *  process. */
export async function ensureDaemon(repoRoot: string, timeoutMs = 15_000): Promise<void> {
  const root = canonicalRoot(repoRoot);
  if (await isAlive(root)) {
    return;
  }
  const daemonPath = path.join(__dirname, "c80d.cjs");
  if (!fs.existsSync(daemonPath)) {
    throw new Error(`daemon bundle missing at ${daemonPath}; run npm run build:cli`);
  }
  const resolvedRuntimeDir = runtimeDir();
  const childEnv: NodeJS.ProcessEnv =
    process.env.C80_RUNTIME_DIR !== undefined && process.env.C80_RUNTIME_DIR.length > 0
      ? { ...process.env, C80_RUNTIME_DIR: resolvedRuntimeDir }
      : process.env;
  // Spawn with cwd = the bundle's directory and a RELATIVE entry, so the
  // process command line names the root it serves and not the installation
  // path. A process-table scan for "c80d serving root R" must not match a
  // daemon serving a different root merely because both bundles live in the
  // same repo. Resolve C80_RUNTIME_DIR before spawning so relative values
  // never diverge between the caller's cwd and the bundle directory.
  const child = spawn(process.execPath, ["c80d.cjs", root], {
    cwd: path.dirname(daemonPath),
    detached: true,
    stdio: "ignore",
    env: childEnv,
  });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isAlive(root)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`c80d did not start for ${root} within ${timeoutMs}ms`);
}

/** Ask the daemon to stop and wait for both the socket and lock directory to
 *  disappear (the lock is removed only after `pool.dispose()` finishes). */
export async function stopDaemon(repoRoot: string, timeoutMs = 10_000): Promise<boolean> {
  const root = canonicalRoot(repoRoot);
  const socketPath = socketPathFor(root);
  const lockPath = lockPathFor(root);
  if (!(await isAlive(root))) {
    // A SIGKILLed daemon left its socket/lock behind. `stop` is the explicit
    // cleanup gesture, so remove them rather than making the next warm pay a
    // stale-lock eviction.
    try {
      fs.rmSync(socketPath, { force: true });
    } catch {
      // already gone
    }
    try {
      fs.rmSync(lockPath, { recursive: true, force: true });
    } catch {
      // already gone
    }
    return false;
  }
  try {
    await requestOnce(root, "stop", undefined, 2000);
  } catch {
    // The daemon may close the connection without a reply.
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const socketGone = process.platform === "win32" || !fs.existsSync(socketPath);
    const lockGone = !fs.existsSync(lockPath);
    if (socketGone && lockGone) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // It did not exit cleanly: remove what can be removed so the root is not
  // wedged behind a dead listener.
  try {
    fs.rmSync(socketPath, { force: true });
    fs.rmSync(lockPath, { recursive: true, force: true });
  } catch {
    // best effort
  }
  return false;
}
