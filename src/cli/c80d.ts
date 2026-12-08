/**
 * `c80d` — the per-repository daemon. Owns the warm extractor pool, the
 * on-disk synchronization, and the idle lifecycle. Spawned (detached) by
 * `c80` on first use; one process per canonical repository root, enforced by
 * an atomic lock directory plus a real socket connect probe before any stale
 * artifact is removed.
 */
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { randomUUID } from "crypto";
import { fileURLToPath, pathToFileURL } from "url";
import { canonicalRoot, lockPathFor, socketPathFor } from "./paths";
import { languagesAtRoot, projectRootForFile, ProjectPool } from "./projectPool";
import { DiskSync } from "./diskSync";
import { languageForFile } from "./language";
import type {
  DaemonRequest,
  DaemonResponse,
  DaemonStatus,
  ExtractorState,
  WarmEntry,
} from "./protocol";

const repoRoot = canonicalRoot(process.argv[2] ?? process.cwd());
const socketPath = socketPathFor(repoRoot);
const lockPath = lockPathFor(repoRoot);
const idleMs = positiveInt(process.env.C80_IDLE_MS, 900_000);
const startedAt = Date.now();
const ownerToken = randomUUID();

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = raw !== undefined ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function log(line: string): void {
  // Not a bracketed lower-case tag: the repo's channel-tag scan pins a tight
  // emitter bound, and a daemon diagnostic is not a product channel line.
  process.stderr.write(`c80d: ${line}\n`);
}

/** Current on-disk text for a `file:` URI, or undefined when it is not a file. */
function readableText(uri: string): string | undefined {
  try {
    return fs.readFileSync(fileURLToPath(uri), "utf8");
  } catch {
    return undefined;
  }
}

const pool = new ProjectPool(log);
const disk = new DiskSync(pool);

let idleTimer: NodeJS.Timeout | undefined;
let connections = 0;
let shuttingDown = false;

function touchIdle(): void {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
  }
  idleTimer = setTimeout(() => {
    if (connections > 0 || shuttingDown) {
      touchIdle();
      return;
    }
    log(`idle for ${idleMs}ms; stopping`);
    void shutdown(0);
  }, idleMs);
  idleTimer.unref();
}

function tryConnect(pathToSocket: string, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ path: pathToSocket });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitForSocket(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tryConnect(socketPath)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function lockAgeMs(): number {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Atomically take startup ownership. Returns false when another live daemon
 *  already owns this root.
 *
 *  Ownership is a pid+token written INSIDE the lock directory. A contender
 *  reads the owner pid: alive means "wait for its socket" (never evict a
 *  starting daemon, which is what made two daemons listen); dead means a
 *  SIGKILL left the lock behind and it can be removed immediately. A lock with
 *  no pid yet is a starter between `mkdir` and the pid write (a host preload or
 *  a slow filesystem can widen that window), so it gets a grace period rather
 *  than being mistaken for garbage. The token is re-checked after `listen`. */
async function acquireLock(): Promise<boolean> {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const START_GRACE_MS = 10_000;
  const SOCKET_WAIT_MS = 10_000;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.mkdirSync(lockPath, { recursive: false, mode: 0o700 });
      fs.writeFileSync(path.join(lockPath, "pid"), String(process.pid));
      fs.writeFileSync(path.join(lockPath, "owner"), ownerToken);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      // Learn the owner. Wait through the mkdir→pid window, and bail out the
      // moment a socket answers.
      let ownerPid: number | undefined;
      const learnDeadline = Date.now() + START_GRACE_MS;
      while (Date.now() < learnDeadline) {
        ownerPid = readLockPid();
        if (ownerPid !== undefined) {
          break;
        }
        if (await tryConnect(socketPath)) {
          return false;
        }
        if (lockAgeMs() > START_GRACE_MS) {
          break; // genuinely stale: old and still pid-less
        }
        await sleep(50);
      }
      if (ownerPid !== undefined && ownerPid !== process.pid && pidAlive(ownerPid)) {
        if (await waitForSocket(SOCKET_WAIT_MS)) {
          return false;
        }
      }
      // Dead pid (SIGKILL) or a stuck owner with no listener: evict.
      if (await tryConnect(socketPath)) {
        return false;
      }
      try {
        fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {
        // another contender is removing it; the retry decides
      }
    }
  }
  return false;
}

function readLockPid(): number | undefined {
  try {
    const raw = fs.readFileSync(path.join(lockPath, "pid"), "utf8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True while this process still holds the lock it created. */
function ownsLock(): boolean {
  try {
    return fs.readFileSync(path.join(lockPath, "owner"), "utf8") === ownerToken;
  } catch {
    return false;
  }
}

/** Exit without deleting socket/lock artifacts: they belong to the winner. */
function exitAsLoser(): void {
  try {
    server.close();
  } catch {
    // never listened
  }
  process.exit(0);
}

async function shutdown(code: number): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
  }
  try {
    server.close();
  } catch {
    // never listened
  }
  try {
    await pool.dispose();
  } catch (err) {
    log(`dispose failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const p of [socketPath, lockPath]) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  process.exit(code);
}

async function statusResult(): Promise<DaemonStatus> {
  return {
    running: true,
    pid: process.pid,
    socketPath,
    uptimeMs: Date.now() - startedAt,
    extractors: await pool.status(),
  };
}

interface WarmTarget {
  projectRoot: string;
  languageId: string;
}

function warmTargets(params: Record<string, unknown>): WarmTarget[] {
  const projectRoot = typeof params.projectRoot === "string" ? params.projectRoot : undefined;
  const languageId = typeof params.languageId === "string" ? params.languageId : undefined;
  if (projectRoot !== undefined && languageId !== undefined) {
    return [{ projectRoot, languageId }];
  }
  if (languageId !== undefined) {
    return languagesAtRoot(repoRoot)
      .filter((entry) => entry.languageId === languageId)
      .map((entry) => ({ projectRoot: projectRoot ?? entry.projectRoot, languageId }));
  }
  return languagesAtRoot(repoRoot);
}

async function warmResult(params: Record<string, unknown>): Promise<{ pid: number; socketPath: string; warming: WarmEntry[] }> {
  const targets = warmTargets(params);
  for (const target of targets) {
    // Start in the background: a 32s rust-analyzer readiness must not hold the
    // warm response. Readiness is reported later by `status`.
    void pool.get(target.projectRoot, target.languageId).catch((err: unknown) => {
      log(`warm ${target.languageId}@${target.projectRoot} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
  const warming: WarmEntry[] = targets.map((target) => ({
    projectRoot: target.projectRoot,
    languageId: target.languageId,
    state: "warming" as ExtractorState,
  }));
  return { pid: process.pid, socketPath, warming };
}

function resolveQueryTarget(params: Record<string, unknown>): { projectRoot: string; languageId: string } {  let languageId = typeof params.languageId === "string" ? params.languageId : undefined;
  let projectRoot = typeof params.projectRoot === "string" ? params.projectRoot : undefined;
  const uri = typeof params.uri === "string" ? params.uri : undefined;
  if (languageId === undefined && uri !== undefined) {
    languageId = languageForFile(uri.replace(/^file:\/\//, ""));
  }
  if (projectRoot === undefined && uri !== undefined) {
    const filePath = decodeURIComponent(uri.replace(/^file:\/\/\/?/, ""));
    projectRoot = languageId !== undefined ? projectRootForFile(filePath, languageId) : undefined;
  }
  if (languageId === undefined || projectRoot === undefined) {
    throw new Error("query needs languageId and projectRoot (or a resolvable uri)");
  }
  return { projectRoot, languageId };
}

/** Wait for initial indexing. A warming server must be reported, never queried
 *  into a false empty answer; `--no-wait` returns immediately when not ready. */
async function ensureReady(
  params: Record<string, unknown>,
  projectRoot: string,
  languageId: string,
): Promise<boolean> {
  const noWait = params.noWait === true;
  const waitMs = typeof params.waitReadyMs === "number" ? params.waitReadyMs : 45_000;
  return await pool.waitReady(projectRoot, languageId, noWait ? 0 : waitMs);
}

async function dispatch(request: DaemonRequest): Promise<unknown> {
  const params = (request.params ?? {}) as Record<string, unknown>;
  switch (request.method) {
    case "ping":
      return { pong: true, pid: process.pid, uptimeMs: Date.now() - startedAt };
    case "status":
      return await statusResult();
    case "warm":
      return await warmResult(params);
    case "stop":
      return { stopped: true };
    case "symbols": {
      const target = resolveQueryTarget(params);
      const uri = String(params.uri ?? "");
      if (!(await ensureReady(params, target.projectRoot, target.languageId))) {
        return { warming: true, languageId: target.languageId, projectRoot: target.projectRoot };
      }
      const text = readableText(uri);
      if (text !== undefined) {
        // Opening the queried file is what makes it "tracked" for disk sync and
        // what makes a later delete visible as a close rather than a no-op.
        await pool.withWrite(target.projectRoot, target.languageId, async (handle) => {
          const tracked = await handle.trackedUris();
          if (!tracked.includes(uri)) {
            await handle.ensureOpen(uri, text);
          }
        });
      }
      await disk.sync(target.projectRoot, target.languageId, [uri]);
      return await pool.withRead(target.projectRoot, target.languageId, async (handle) =>
        handle.documentSymbols(uri),
      );
    }
    case "resolveType": {
      const target = resolveQueryTarget(params);
      const name = String(params.name ?? "");
      if (!(await ensureReady(params, target.projectRoot, target.languageId))) {
        return { warming: true, languageId: target.languageId, projectRoot: target.projectRoot };
      }
      await disk.sync(target.projectRoot, target.languageId);
      const cursor = await pool.withRead(target.projectRoot, target.languageId, async (handle) =>
        handle.resolveType(name),
      );
      if (cursor === undefined) {
        return null;
      }
      // A successful resolve opens the defining file so subsequent edits are
      // tracked (and a delete becomes a close).
      const text = readableText(cursor.uri);
      if (text !== undefined) {
        await pool.withWrite(target.projectRoot, target.languageId, async (handle) => {
          const tracked = await handle.trackedUris();
          if (!tracked.includes(cursor.uri)) {
            await handle.ensureOpen(cursor.uri, text);
          }
        });
      }
      // The wire is 1-based for lines (human/tool friendly); internal cursors
      // stay 0-based LSP coordinates.
      return { uri: cursor.uri, line: cursor.line + 1, character: cursor.character };
    }
    case "shape": {
      const projectRoot = typeof params.projectRoot === "string" ? params.projectRoot : "";
      const languageId = typeof params.languageId === "string" ? params.languageId : "";
      if (projectRoot === "" || languageId === "") {
        throw new Error("shape needs projectRoot and languageId");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const targetFile = typeof params.targetFile === "string" ? params.targetFile : undefined;
      const targetUri = targetFile !== undefined ? pathToFileURL(targetFile).href : undefined;
      await disk.sync(projectRoot, languageId, targetUri !== undefined ? [targetUri] : []);
      const result = await pool.withRead(projectRoot, languageId, async (handle) => {
        if (handle.shape === undefined) {
          throw new Error(`no shape pipeline for ${languageId}`);
        }
        return await handle.shape({
          typeName: String(params.typeName ?? ""),
          budget: typeof params.budget === "number" ? params.budget : 600,
          ...(targetFile !== undefined ? { targetFile } : {}),
          projectRoot,
        });
      });
      return result ?? null;
    }
    case "qualify": {
      const projectRoot = typeof params.projectRoot === "string" ? params.projectRoot : "";
      const languageId = typeof params.languageId === "string" ? params.languageId : "";
      const file = typeof params.file === "string" ? params.file : "";
      if (projectRoot === "" || languageId === "" || file === "") {
        throw new Error("qualify needs projectRoot, languageId and file");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const uri = pathToFileURL(file).href;
      await disk.sync(projectRoot, languageId, [uri]);
      const edit = await pool.withRead(projectRoot, languageId, async (handle) => {
        if (handle.qualifyImport === undefined) {
          return undefined;
        }
        return await handle.qualifyImport({
          uri,
          line: typeof params.line === "number" ? params.line : 0,
          character: typeof params.character === "number" ? params.character : 0,
        });
      });
      return edit ?? null;
    }
    default:
      throw new Error(`unknown method ${request.method}`);
  }
}

function handleConnection(socket: net.Socket): void {
  connections += 1;
  touchIdle();
  let buffer = "";

  const send = (response: DaemonResponse): void => {
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(response)}\n`);
    }
  };

  const handleLine = (line: string): void => {
    if (line.trim().length === 0) {
      return;
    }
    let request: DaemonRequest;
    try {
      request = JSON.parse(line) as DaemonRequest;
    } catch {
      send({ id: -1, ok: false, error: { code: "bad-request", message: "invalid JSON" } });
      return;
    }
    touchIdle();
    void dispatch(request)
      .then((result) => {
        send({ id: request.id, ok: true, result });
        if (request.method === "stop") {
          setTimeout(() => void shutdown(0), 25);
        }
      })
      .catch((err: unknown) => {
        send({
          id: request.id,
          ok: false,
          error: { code: "internal", message: err instanceof Error ? err.message : String(err) },
        });
      });
  };

  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        break;
      }
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      handleLine(line);
    }
  });
  socket.on("error", () => {
    // A client that vanished owes nothing.
  });
  socket.on("close", () => {
    connections = Math.max(0, connections - 1);
    touchIdle();
  });
}

const server = net.createServer(handleConnection);
server.on("error", (err) => {
  log(`server error: ${err.message}`);
  void shutdown(1);
});

async function main(): Promise<void> {
  if (!(await acquireLock())) {
    // A live sibling daemon owns the root; this starter is redundant.
    process.exit(0);
  }
  // Re-check before touching the socket: a contender may have evicted a dead
  // lock and taken over between our mkdir and here.
  if (!ownsLock()) {
    log("lost the startup race; leaving the winner's artifacts alone");
    exitAsLoser();
  }
  // The lock is ours; any socket here is a SIGKILL leftover.
  try {
    fs.rmSync(socketPath, { force: true });
  } catch {
    // nothing to remove
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  if (!ownsLock()) {
    log("lost the startup race after listen; leaving the winner's artifacts alone");
    exitAsLoser();
  }
  try {
    fs.chmodSync(socketPath, 0o600);
  } catch {
    // Windows named pipes have no mode
  }
  touchIdle();
  log(`listening ${socketPath} pid=${process.pid} idle=${idleMs}ms`);
}

process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));

void main().catch((err: unknown) => {
  log(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  // A loser must never delete the winner's socket/lock.
  if (!ownsLock()) {
    exitAsLoser();
  }
  void shutdown(1);
});
