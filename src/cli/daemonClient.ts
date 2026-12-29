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

const DAEMON_RPC_ERROR = Symbol("c80.daemonRpcError");

const NON_TRANSIENT_RPC_CODES: ReadonlySet<string> = new Set([
  "usage",
  "bad-request",
  "unsupported-language",
  "ambiguous-language",
  "not-found",
  "ambiguous-symbol",
  "warming",
  "toolchain-missing",
  "daemon-error",
  "internal",
]);

const SANDBOX_WARM_HINT =
  " (hint: if running parallel c80 calls inside a sandbox that tears down background processes on exit, run one unsandboxed 'c80 warm --root <dir>' first)";

interface SocketProbe {
  socketPath: string;
  exists: boolean;
  unsafeError?: string;
  permissionError?: string;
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

function inspectExistingDir(dir: string): "missing" | "safe" | "unsafe" | "eperm" {
  if (process.platform === "win32") {
    return "safe";
  }
  const target = path.resolve(dir);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM" || code === "EACCES") {
      return "eperm";
    }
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

function statSocketExists(socketPath: string): { exists: boolean; permissionError?: string } {
  try {
    fs.lstatSync(socketPath);
    return { exists: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM" || code === "EACCES") {
      return { exists: false, permissionError: err instanceof Error ? err.message : code };
    }
    return { exists: false };
  }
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
  const base = baseState === "unsafe" || baseState === "eperm" ? path.resolve(rawBase) : readOnlyCanonical(rawBase);
  const candidate = path.join(base, `${key}.sock`);
  if (Buffer.byteLength(candidate) < MAX_SOCKET_BYTES) {
    if (baseState === "eperm") {
      return {
        socketPath: candidate,
        exists: false,
        permissionError: `EPERM inspecting runtime directory: ${path.resolve(rawBase)}`,
      };
    }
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
    const st = statSocketExists(candidate);
    return { socketPath: candidate, ...st };
  }
  const rawShort = path.join(
    os.tmpdir(),
    `c80-${uid()}-${crypto.createHash("sha256").update(base).digest("hex").slice(0, 8)}`,
  );
  const shortState = inspectExistingDir(rawShort);
  const shortBase = shortState === "unsafe" || shortState === "eperm" ? path.resolve(rawShort) : readOnlyCanonical(rawShort);
  const shortSocket = path.join(shortBase, `${key}.sock`);
  if (baseState === "eperm") {
    return {
      socketPath: shortSocket,
      exists: false,
      permissionError: `EPERM inspecting runtime directory: ${path.resolve(rawBase)}`,
    };
  }
  if (baseState === "unsafe") {
    return {
      socketPath: shortSocket,
      exists: false,
      unsafeError: `unsafe runtime directory: ${path.resolve(rawBase)}`,
    };
  }
  if (shortState === "eperm") {
    return {
      socketPath: shortSocket,
      exists: false,
      permissionError: `EPERM inspecting runtime directory: ${path.resolve(rawShort)}`,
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
  const st = statSocketExists(shortSocket);
  return { socketPath: shortSocket, ...st };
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
  if (probe.permissionError !== undefined) {
    const permErr = new Error(probe.permissionError) as Error & { code?: string };
    permErr.code = "EPERM";
    return Promise.reject(permErr);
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
          const rpcErr = new Error(response.error.message) as Error & {
            code?: string;
            [DAEMON_RPC_ERROR]?: true;
          };
          Object.defineProperty(rpcErr, DAEMON_RPC_ERROR, { value: true });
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
  permissionError?: string;
}

const RESTART_LOCK_STALE_MS = 10_000;
const CROSS_NS_RESTART_LOCK_STALE_MS = 1_500;

export function extractPermissionError(err: unknown): string | undefined {
  if (err === null || err === undefined || typeof err !== "object") {
    return undefined;
  }
  const code = typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : undefined;
  const message = extractErrorMessage(err);
  if (code === "EPERM" || code === "EACCES") {
    return message.length > 0 ? message : code;
  }
  if (/\b(?:EPERM|EACCES)\b/.test(message)) {
    return message;
  }
  return undefined;
}

function sandboxConnectError(root: string, detail: string): Error {
  const err = new Error(
    `sandbox blocked connecting to c80d socket (${peekSocketPathFor(root)}): ${detail}. ` +
      `In Antigravity, use the c80 MCP tools (set up once in a normal terminal with 'c80 antigravity install') or run outside the sandbox.`,
  ) as Error & { code?: string };
  err.code = "daemon-error";
  return err;
}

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
  } catch (err) {
    const permissionError = extractPermissionError(err);
    return permissionError !== undefined ? { alive: false, permissionError } : { alive: false };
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

/** Return the current Linux PID namespace identifier (e.g. `"pid:[4026531836]"`),
 *  or `undefined` on non-Linux platforms or when `/proc/self/ns/pid` is unreadable. */
export function currentPidNamespace(): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    const raw = fs.readlinkSync("/proc/self/ns/pid").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Decide whether a lock owner PID is alive in the caller's PID namespace.
 *  Never trusts a PID recorded under a different Linux PID namespace, since
 *  ephemeral sandbox namespaces recycle small PIDs that collide with live
 *  processes in subsequent namespaces. */
export function isLockOwnerAlive(
  ownerPid: number | undefined,
  ownerNs: string | undefined,
  myNs: string | undefined,
  checkPidAlive: (pid: number) => boolean = isProcessAlive,
): boolean {
  if (ownerPid === undefined || !Number.isInteger(ownerPid) || ownerPid <= 1) {
    return false;
  }
  if (ownerNs !== undefined && myNs !== undefined && ownerNs !== myNs) {
    return false;
  }
  return checkPidAlive(ownerPid);
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (err !== null && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "";
}

/** Classify whether `err` represents a transient pre-reply socket/daemon
 *  disconnect that is safe to retry once against a freshly ensured `c80d`.
 *  Excludes all daemon RPC error replies, CLI error codes, timeouts, and unsafe runtime dirs. */
export function isTransientDaemonDisconnectError(err: unknown): boolean {
  if (err === null || err === undefined || typeof err !== "object") {
    return false;
  }
  if ((err as { [DAEMON_RPC_ERROR]?: unknown })[DAEMON_RPC_ERROR] === true) {
    return false;
  }
  if (extractPermissionError(err) !== undefined) {
    return false;
  }
  const code = typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : undefined;
  if (code !== undefined && NON_TRANSIENT_RPC_CODES.has(code)) {
    return false;
  }
  const message = extractErrorMessage(err);
  if (message.includes("timed out after") || message.includes("unsafe runtime directory")) {
    return false;
  }
  if (code === "ECONNRESET" || code === "EPIPE" || code === "ECONNREFUSED") {
    return true;
  }
  if (message.includes("connection closed before reply") || message.includes("no daemon socket at ")) {
    return true;
  }
  if (/\b(?:ECONNRESET|EPIPE|ECONNREFUSED)\b/.test(message)) {
    return true;
  }
  const syscall =
    typeof (err as { syscall?: unknown }).syscall === "string" ? (err as { syscall: string }).syscall : undefined;
  if (
    (code === "ENOENT" || /\bENOENT\b/.test(message)) &&
    (syscall === undefined || syscall === "connect") &&
    (/\.sock(?:$|[^a-zA-Z0-9_./\\-])/.test(message) || message.includes("\\\\.\\pipe\\c80d-"))
  ) {
    return true;
  }
  return false;
}

/** Ensure `c80d` is listening and run one RPC, retrying at most once when a
 *  pre-reply socket/daemon disconnect severs the connection mid-flight. */
export async function requestWithRetry(
  repoRoot: string,
  method: string,
  params?: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deps?: {
    ensure?: typeof ensureDaemon;
    request?: typeof requestOnce;
  },
): Promise<unknown> {
  const ensure = deps?.ensure ?? ensureDaemon;
  const request = deps?.request ?? requestOnce;
  try {
    await ensure(repoRoot);
    return await request(repoRoot, method, params, timeoutMs);
  } catch (err) {
    if (!isTransientDaemonDisconnectError(err)) {
      throw err;
    }
  }
  try {
    await ensure(repoRoot);
    return await request(repoRoot, method, params, timeoutMs);
  } catch (err2) {
    if (!isTransientDaemonDisconnectError(err2)) {
      throw err2;
    }
    const extracted = extractErrorMessage(err2);
    const baseMessage =
      extracted.length > 0 || err2 instanceof Error
        ? extracted
        : typeof (err2 as { code?: unknown } | null)?.code === "string"
          ? (err2 as { code: string }).code
          : String(err2);
    const wrapped = new Error(`${baseMessage}${SANDBOX_WARM_HINT}`) as Error & {
      code?: unknown;
      cause?: unknown;
    };
    if (err2 !== null && typeof err2 === "object" && "code" in err2 && (err2 as { code?: unknown }).code !== undefined) {
      wrapped.code = (err2 as { code?: unknown }).code;
    }
    wrapped.cause = err2;
    throw wrapped;
  }
}

function readLockFileTrimmed(filePath: string): string | undefined {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

type RestartLockAcquisition =
  | { state: "acquired"; ownerToken: string; wroteOwner: boolean }
  | { state: "upgraded" }
  | { state: "timed-out" };

// Tracks restart lock tokens currently held by this process so concurrent
// in-process callers still serialize while stale locks colliding with
// `process.pid` (recycled PIDs or pre-owner locks) are evicted immediately.
const activeRestartLockTokens = new Set<string>();

function isRestartLockOwnerAlive(
  ownerPid: number,
  ownerNs: string | undefined,
  ownerToken: string | undefined,
  myNs: string | undefined,
): boolean {
  if (ownerPid === process.pid) {
    const sameOrUnknownNs = ownerNs === undefined || ownerNs === myNs;
    return sameOrUnknownNs && ownerToken !== undefined && activeRestartLockTokens.has(ownerToken);
  }
  return isLockOwnerAlive(ownerPid, ownerNs, myNs);
}

async function acquireRestartLock(
  root: string,
  restartLockPath: string,
  deadline: number,
): Promise<RestartLockAcquisition> {
  const myNs = currentPidNamespace();
  const ownerFile = path.join(restartLockPath, "owner");
  const nsFile = path.join(restartLockPath, "ns");
  const pidFile = path.join(restartLockPath, "pid");
  const ownerToken = crypto.randomUUID();
  while (Date.now() < deadline) {
    const probe = await probePing(root);
    if (probe.alive && probe.version === C80_VERSION) {
      return { state: "upgraded" };
    }
    try {
      fs.mkdirSync(restartLockPath, { mode: 0o700 });
      activeRestartLockTokens.add(ownerToken);
      let wroteOwner = false;
      try {
        // Write `owner` -> `ns` -> `pid` so contenders observing later files
        // already see earlier ownership metadata.
        fs.writeFileSync(ownerFile, ownerToken, "utf8");
        wroteOwner = true;
        if (myNs !== undefined) {
          fs.writeFileSync(nsFile, myNs, "utf8");
        }
        fs.writeFileSync(pidFile, String(process.pid), "utf8");
      } catch {
        // best effort
      }
      return { state: "acquired", ownerToken, wroteOwner };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST") {
        let stale = false;
        let ownerAlive = false;
        let observedPid: number | undefined;
        // Read `pid` -> `ns` -> `owner` (reverse of write order), reading `ns`
        // unconditionally so pid-less foreign-namespace locks still get bounded grace.
        const rawPid = readLockFileTrimmed(pidFile);
        const observedNs = readLockFileTrimmed(nsFile);
        const observedOwner = readLockFileTrimmed(ownerFile);
        if (rawPid !== undefined) {
          const ownerPid = Number(rawPid);
          if (Number.isInteger(ownerPid) && ownerPid > 0) {
            observedPid = ownerPid;
            if (isRestartLockOwnerAlive(ownerPid, observedNs, observedOwner, myNs)) {
              ownerAlive = true;
            } else {
              stale = true;
            }
          }
        }
        if (!stale && !ownerAlive) {
          try {
            const st = fs.statSync(restartLockPath);
            const isForeignNs = observedNs !== undefined && myNs !== undefined && observedNs !== myNs;
            const staleAfterMs = isForeignNs ? CROSS_NS_RESTART_LOCK_STALE_MS : RESTART_LOCK_STALE_MS;
            if (Date.now() - st.mtimeMs >= staleAfterMs) {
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
          const movedRawPid = readLockFileTrimmed(path.join(tomb, "pid"));
          const movedNs = readLockFileTrimmed(path.join(tomb, "ns"));
          const movedOwner = readLockFileTrimmed(path.join(tomb, "owner"));
          const movedDifferentNs = movedNs !== undefined && myNs !== undefined && movedNs !== myNs;
          if (movedRawPid !== undefined) {
            const movedPid = Number(movedRawPid);
            if (
              Number.isInteger(movedPid) &&
              movedPid > 0 &&
              !movedDifferentNs &&
              (movedPid !== observedPid || movedNs !== observedNs || movedOwner !== observedOwner) &&
              isRestartLockOwnerAlive(movedPid, movedNs, movedOwner, myNs)
            ) {
              restoreFresh = true;
            }
          } else if (
            !movedDifferentNs &&
            (movedOwner !== observedOwner || movedNs !== observedNs || observedPid !== undefined)
          ) {
            restoreFresh = true;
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
  return { state: "timed-out" };
}

function releaseRestartLock(restartLockPath: string, ownerToken: string, wroteOwner: boolean): void {
  activeRestartLockTokens.delete(ownerToken);
  const nsFile = path.join(restartLockPath, "ns");
  const ownerFile = path.join(restartLockPath, "owner");
  const pidFile = path.join(restartLockPath, "pid");
  const myNs = currentPidNamespace();
  // Inspect `ns` first so a foreign-namespace contender that has written `ns`
  // before `pid` is never deleted, then verify `owner` and `pid`.
  if (myNs !== undefined) {
    const lockNs = readLockFileTrimmed(nsFile);
    if (lockNs !== undefined && lockNs !== myNs) {
      return;
    }
  }
  const lockOwner = readLockFileTrimmed(ownerFile);
  if (lockOwner !== undefined) {
    if (lockOwner !== ownerToken) {
      return;
    }
  } else if (wroteOwner) {
    return;
  }
  const lockPid = readLockFileTrimmed(pidFile);
  if (lockPid !== undefined && lockPid !== String(process.pid)) {
    return;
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
  let spawnFailure: string | undefined;
  let exitedInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const child = spawn(process.execPath, ["c80d.cjs", root], {
    cwd: path.dirname(daemonPath),
    detached: true,
    stdio: "ignore",
    env: childEnv,
    windowsHide: true,
  });
  child.once("error", (err) => {
    spawnFailure = err instanceof Error ? err.message : String(err);
  });
  child.once("exit", (code, signal) => {
    exitedInfo = { code, signal };
  });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnFailure !== undefined) {
      throw new Error(`c80d failed to spawn for ${root}: ${spawnFailure}`);
    }
    const probe = await probePing(root);
    if (probe.permissionError !== undefined) {
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
      throw sandboxConnectError(root, probe.permissionError);
    }
    if (probe.alive && probe.version === C80_VERSION) {
      return;
    }
    if (exitedInfo !== undefined) {
      // Another racing starter may have won the lock and exited our child cleanly;
      // probe once more before reporting an unexpected exit.
      const recheck = await probePing(root);
      if (recheck.permissionError !== undefined) {
        throw sandboxConnectError(root, recheck.permissionError);
      }
      if (recheck.alive && recheck.version === C80_VERSION) {
        return;
      }
      if (exitedInfo.code !== 0 || exitedInfo.signal !== null) {
        throw new Error(
          `c80d exited before listening for ${root} (code=${exitedInfo.code}, signal=${exitedInfo.signal})`,
        );
      }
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
  if (initial.permissionError !== undefined) {
    throw sandboxConnectError(root, initial.permissionError);
  }
  if (initial.alive) {
    if (initial.version === C80_VERSION) {
      return;
    }
    const restartLockPath = `${lockPathFor(root)}.restart`;
    const lockState = await acquireRestartLock(root, restartLockPath, deadline);
    if (lockState.state === "upgraded") {
      return;
    }
    if (lockState.state === "timed-out") {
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
      releaseRestartLock(restartLockPath, lockState.ownerToken, lockState.wroteOwner);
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
  const probe = await probePing(root);
  if (probe.permissionError !== undefined) {
    throw sandboxConnectError(root, probe.permissionError);
  }
  if (!probe.alive) {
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
