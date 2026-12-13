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
import { C80_VERSION } from "./version";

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

interface PingProbe {
  alive: boolean;
  version?: string;
  pid?: number;
}

const RESTART_LOCK_STALE_MS = 10_000;

async function probePing(repoRoot: string): Promise<PingProbe> {
  try {
    const reply = (await requestOnce(repoRoot, "ping", undefined, CONNECT_PROBE_MS)) as
      | { pong?: unknown; version?: unknown; pid?: unknown }
      | null
      | undefined;
    const version =
      reply !== null && reply !== undefined && typeof reply === "object" && typeof reply.version === "string"
        ? reply.version
        : undefined;
    const pid =
      reply !== null &&
      reply !== undefined &&
      typeof reply === "object" &&
      typeof reply.pid === "number" &&
      Number.isInteger(reply.pid) &&
      reply.pid > 0
        ? reply.pid
        : undefined;
    return {
      alive: true,
      ...(version !== undefined ? { version } : {}),
      ...(pid !== undefined ? { pid } : {}),
    };
  } catch {
    return { alive: false };
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    return Boolean(err && (err as NodeJS.ErrnoException).code === "EPERM");
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      if (close >= 0) {
        const state = stat.slice(close + 1).trimStart()[0];
        if (state === "Z" || state === "X") {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function acquireRestartLock(
  root: string,
  restartLockPath: string,
  deadline: number,
): Promise<"acquired" | "upgraded" | "timed-out"> {
  const pidFile = path.join(restartLockPath, "pid");
  while (Date.now() < deadline) {
    const probe = await probePing(root);
    if (probe.alive && probe.version === C80_VERSION) {
      return "upgraded";
    }
    try {
      fs.mkdirSync(restartLockPath, { mode: 0o700 });
      try {
        fs.writeFileSync(pidFile, String(process.pid), "utf8");
      } catch {
        // best effort
      }
      return "acquired";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST") {
        let stale = false;
        let ownerAlive = false;
        let observedPid: number | undefined;
        try {
          const rawPid = fs.readFileSync(pidFile, "utf8").trim();
          const ownerPid = Number(rawPid);
          if (Number.isInteger(ownerPid) && ownerPid > 1) {
            observedPid = ownerPid;
            if (isProcessAlive(ownerPid)) {
              ownerAlive = true;
            } else {
              stale = true;
            }
          }
        } catch {
          // pid file may not be written yet; rely on mtime age below
        }
        if (!stale && !ownerAlive) {
          try {
            const st = fs.statSync(restartLockPath);
            if (Date.now() - st.mtimeMs > RESTART_LOCK_STALE_MS) {
              stale = true;
            }
          } catch {
            // lock already released
            continue;
          }
        }
        if (stale) {
          const tomb = `${restartLockPath}.stale.${process.pid}.${Math.random().toString(16).slice(2, 10)}`;
          try {
            fs.renameSync(restartLockPath, tomb);
          } catch {
            // another contender won eviction or lock already released
            continue;
          }
          let restoreFresh = false;
          try {
            const movedRawPid = fs.readFileSync(path.join(tomb, "pid"), "utf8").trim();
            const movedPid = Number(movedRawPid);
            if (
              Number.isInteger(movedPid) &&
              movedPid > 1 &&
              movedPid !== process.pid &&
              movedPid !== observedPid &&
              isProcessAlive(movedPid)
            ) {
              restoreFresh = true;
            }
          } catch {
            // no pid file in evicted lock; safe to remove
          }
          if (restoreFresh) {
            try {
              fs.renameSync(tomb, restartLockPath);
            } catch {
              try {
                fs.rmSync(tomb, { recursive: true, force: true });
              } catch {
                // best effort
              }
            }
          } else {
            try {
              fs.rmSync(tomb, { recursive: true, force: true });
            } catch {
              // best effort
            }
          }
          continue;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return "timed-out";
}

function releaseRestartLock(restartLockPath: string): void {
  const pidFile = path.join(restartLockPath, "pid");
  try {
    const owner = fs.readFileSync(pidFile, "utf8").trim();
    if (owner.length > 0 && owner !== String(process.pid)) {
      return;
    }
  } catch {
    // pid file missing or unreadable; still safe to attempt cleanup if lock exists
  }
  try {
    fs.rmSync(restartLockPath, { recursive: true, force: true });
  } catch {
    // already gone
  }
}

async function stopStaleDaemon(
  root: string,
  expectedPid: number | undefined,
  timeoutMs: number,
): Promise<"stopped" | "already-upgraded"> {
  const deadline = Date.now() + timeoutMs;
  const socketPath = socketPathFor(root);
  const lockPath = lockPathFor(root);
  let currentExpectedPid = expectedPid;

  const isSocketAndLockGone = (): boolean => {
    const socketGone = process.platform === "win32" || !fs.existsSync(socketPath);
    const lockGone = !fs.existsSync(lockPath);
    return socketGone && lockGone;
  };

  while (Date.now() < deadline) {
    const stopParams: Record<string, unknown> = {
      ifVersionNot: C80_VERSION,
      ...(currentExpectedPid !== undefined ? { expectedPid: currentExpectedPid } : {}),
    };
    let reply: { stopped?: unknown; reason?: unknown; version?: unknown; pid?: unknown } | null | undefined;
    try {
      const rpcTimeoutMs = Math.max(100, Math.min(2_000, deadline - Date.now()));
      reply = (await requestOnce(root, "stop", stopParams, rpcTimeoutMs)) as
        | { stopped?: unknown; reason?: unknown; version?: unknown; pid?: unknown }
        | null
        | undefined;
    } catch {
      // Stale daemon may close the connection without replying.
      break;
    }

    if (reply === null || reply === undefined || typeof reply !== "object" || reply.stopped !== false) {
      break;
    }

    const replyVersion = typeof reply.version === "string" ? reply.version : undefined;
    const replyReason = typeof reply.reason === "string" ? reply.reason : undefined;
    const replyPid = typeof reply.pid === "number" && Number.isInteger(reply.pid) ? reply.pid : undefined;

    if (replyVersion === C80_VERSION || (replyReason === "version-matches" && replyVersion === undefined)) {
      // Verify a live current-version daemon via probePing before returning "already-upgraded".
      const verifyDeadline = Math.min(deadline, Date.now() + 1_000);
      let retryStale = false;
      while (Date.now() < verifyDeadline) {
        const probe = await probePing(root);
        if (probe.alive && probe.version === C80_VERSION) {
          return "already-upgraded";
        }
        if (probe.alive && probe.version !== C80_VERSION) {
          currentExpectedPid = probe.pid;
          retryStale = true;
          break;
        }
        if (isSocketAndLockGone()) {
          return "stopped";
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (retryStale) {
        continue;
      }
      // Verification window expired without confirming a live current daemon:
      // run final-probe-guarded cleanup rather than blindly returning "already-upgraded".
      const finalProbe = await probePing(root);
      if (finalProbe.alive && finalProbe.version === C80_VERSION) {
        return "already-upgraded";
      }
      if (finalProbe.alive && finalProbe.version !== C80_VERSION && Date.now() < deadline) {
        currentExpectedPid = finalProbe.pid;
        continue;
      }
      try {
        fs.rmSync(socketPath, { force: true });
        fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {
        // best effort
      }
      return "stopped";
    }

    // pid-mismatch or any other stopped:false where replyVersion !== C80_VERSION.
    const probe = await probePing(root);
    if (probe.alive && probe.version === C80_VERSION) {
      return "already-upgraded";
    }
    if (!probe.alive) {
      if (isSocketAndLockGone()) {
        return "stopped";
      }
      break;
    }
    const nextPid = probe.pid ?? replyPid;
    if (nextPid === currentExpectedPid) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    currentExpectedPid = nextPid;
  }

  while (Date.now() < deadline) {
    if (isSocketAndLockGone()) {
      return "stopped";
    }
    const probe = await probePing(root);
    if (probe.alive && probe.version === C80_VERSION) {
      return "already-upgraded";
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  // Final probe before any forced cleanup: never unlink a live current-version daemon.
  const finalProbe = await probePing(root);
  if (finalProbe.alive && finalProbe.version === C80_VERSION) {
    return "already-upgraded";
  }
  try {
    fs.rmSync(socketPath, { force: true });
    fs.rmSync(lockPath, { recursive: true, force: true });
  } catch {
    // best effort
  }
  return "stopped";
}

async function spawnAndWaitCurrentDaemon(root: string, timeoutMs: number): Promise<void> {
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
    const probe = await probePing(root);
    if (probe.alive && probe.version === C80_VERSION) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`c80d did not start for ${root} within ${timeoutMs}ms`);
}

async function isAlive(repoRoot: string): Promise<boolean> {
  return (await probePing(repoRoot)).alive;
}

/** Return true when a live `c80d` daemon is already listening for `repoRoot`,
 *  without spawning a daemon or creating runtime directories on disk. */
export async function isDaemonRunning(repoRoot: string): Promise<boolean> {
  return isAlive(canonicalRoot(repoRoot));
}

/** Ensure a daemon is listening, spawning one detached when it is not. If an
 *  already-running daemon reports a different `C80_VERSION` (including pre-0.7.0
 *  daemons that omit `version`), serialize restart via a per-root `.restart`
 *  lock and conditional `stop` so concurrent callers never kill a freshly
 *  upgraded current-version daemon. */
export async function ensureDaemon(repoRoot: string, timeoutMs = 15_000): Promise<void> {
  const root = canonicalRoot(repoRoot);
  const deadline = Date.now() + timeoutMs;
  const initial = await probePing(root);
  if (initial.alive) {
    if (initial.version === C80_VERSION) {
      return;
    }
    const restartLockPath = `${lockPathFor(root)}.restart`;
    const lockState = await acquireRestartLock(root, restartLockPath, deadline);
    if (lockState === "upgraded") {
      return;
    }
    if (lockState === "timed-out") {
      const lastProbe = await probePing(root);
      if (lastProbe.alive && lastProbe.version === C80_VERSION) {
        return;
      }
      throw new Error(`c80d restart timed out for ${root} within ${timeoutMs}ms`);
    }
    try {
      const recheck = await probePing(root);
      if (recheck.alive && recheck.version === C80_VERSION) {
        return;
      }
      if (recheck.alive) {
        const remaining = deadline - Date.now();
        const stopBudget = Math.max(1_000, Math.min(Math.max(1_000, remaining - 3_000), 8_000));
        const outcome = await stopStaleDaemon(root, recheck.pid, stopBudget);
        if (outcome === "already-upgraded") {
          return;
        }
      }
      await spawnAndWaitCurrentDaemon(root, Math.max(1_000, deadline - Date.now()));
      return;
    } finally {
      releaseRestartLock(restartLockPath);
    }
  }
  await spawnAndWaitCurrentDaemon(root, Math.max(1_000, deadline - Date.now()));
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
