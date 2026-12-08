/**
 * The `c80` side of the daemon conversation: one-shot NDJSON requests, the
 * detached spawn behind `c80 warm`, and the wait-for-socket handshake.
 */
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { spawn } from "child_process";
import { canonicalRoot, lockPathFor, socketPathFor } from "./paths";
import type { DaemonRequest, DaemonResponse } from "./protocol";

const CONNECT_PROBE_MS = 1000;
const DEFAULT_TIMEOUT_MS = 60_000;

/** One request over a fresh connection. Rejects when no daemon is listening. */
export function requestOnce(
  repoRoot: string,
  method: string,
  params?: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  const socketPath = socketPathFor(repoRoot);
  if (process.platform !== "win32" && !fs.existsSync(socketPath)) {
    return Promise.reject(new Error(`no daemon socket at ${socketPath}`));
  }
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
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
    const timer = setTimeout(() => finish(new Error(`${method} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref();
    socket.on("connect", () => {
      const request: DaemonRequest = { id: 1, method, ...(params !== undefined ? { params } : {}) };
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      try {
        const response = JSON.parse(buffer.slice(0, newline)) as DaemonResponse;
        if (response.ok) {
          finish(undefined, response.result);
        } else {
          finish(new Error(response.error.message));
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.on("error", (err) => finish(err));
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
  // Spawn with cwd = the bundle's directory and a RELATIVE entry, so the
  // process command line names the root it serves and not the installation
  // path. A process-table scan for "c80d serving root R" must not match a
  // daemon serving a different root merely because both bundles live in the
  // same repo.
  const child = spawn(process.execPath, ["c80d.cjs", root], {
    cwd: path.dirname(daemonPath),
    detached: true,
    stdio: "ignore",
    env: process.env,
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

/** Ask the daemon to stop and wait for the socket to disappear. */
export async function stopDaemon(repoRoot: string, timeoutMs = 5000): Promise<boolean> {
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
    if (process.platform === "win32" || !fs.existsSync(socketPath)) {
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
