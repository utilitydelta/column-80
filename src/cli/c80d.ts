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
import { StringDecoder } from "string_decoder";
import { fileURLToPath, pathToFileURL } from "url";
import { canonicalRoot, lockPathFor, socketPathFor } from "./paths";
import { languagesAtRoot, projectRootForFile, projectRootForLanguage, ProjectPool } from "./projectPool";
import { DiskSync } from "./diskSync";
import { languageForFile } from "./language";
import type { CallableSpec } from "./addressing";
import { DEFAULT_MAX_CALLERS, isInsideWorkspace } from "./callersCore";
import { DEFAULT_REFS_BUDGET, DEFAULT_REFS_CONTEXT, DEFAULT_REFS_MAX } from "./refsCore";
import { DEFAULT_SHAPE_BATCH_BUDGET, DEFAULT_SHAPE_BUDGET, type ShapeResult } from "./shapeCore";
import {
  DEFAULT_OUTLINE_BUDGET,
  DEFAULT_OUTLINE_DEPTH,
  allocateBatchOutlineBudgets,
  outlineWithExtractor,
  type OutlineResult,
} from "./outlineCore";
import {
  DEFAULT_BODY_BUDGET,
  DEFAULT_BODY_MAX_LINES,
  bodyWithExtractor,
} from "./bodyCore";
import {
  DEFAULT_PACK_BUDGET,
  DEFAULT_PACK_MAX_CALLERS,
  DEFAULT_PACK_MAX_LINES,
  DEFAULT_PACK_MAX_TYPES,
  packWithExtractor,
  type PackHandle,
} from "./packCore";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "./verbatimWindows";
import type { RemediateParams } from "./remediateCore";
import { RECORDED_COMMANDS, SessionStatsLog, type StatEventInput, type StatsQuery } from "./statsCore";
import type {
  DaemonRequest,
  DaemonResponse,
  DaemonStatus,
  ExtractorState,
  WarmEntry,
} from "./protocol";

const DEFAULT_IDLE_MS = 1_800_000;
// Node.js `setTimeout` clamps delays above signed 32-bit max to 1ms.
const MAX_TIMEOUT_MS = 2_147_483_647;
const repoRoot = canonicalRoot(process.argv[2] ?? process.cwd());
const socketPath = socketPathFor(repoRoot);
const lockPath = lockPathFor(repoRoot);
const idleMs = positiveInt(process.env.C80_IDLE_MS, DEFAULT_IDLE_MS);
const startedAt = Date.now();
const statsLog = new SessionStatsLog(undefined, startedAt);
const ownerToken = randomUUID();

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_TIMEOUT_MS ? value : fallback;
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
pool.setBeforeStart((projectRoot, languageId) => {
  disk.prime(projectRoot, languageId);
});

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

async function waitForSocket(timeoutMs: number, ownerPid?: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tryConnect(socketPath)) {
      return true;
    }
    // If the starting owner died before listening, do not stall the full 10s.
    if (ownerPid !== undefined && !pidAlive(ownerPid)) {
      return await tryConnect(socketPath);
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
      // Write `owner` before `pid` so any contender observing a live `pid`
      // already sees its owner token.
      fs.writeFileSync(path.join(lockPath, "owner"), ownerToken);
      fs.writeFileSync(path.join(lockPath, "pid"), String(process.pid));
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      // Learn the owner (capturing `inspectedOwner` alongside `ownerPid` so a
      // brand-new starter that replaces the lock later cannot share the same
      // inspected identity). Wait through the mkdir→pid window, and bail out
      // the moment a socket answers.
      let ownerPid: number | undefined;
      let inspectedOwner: string | undefined;
      const learnDeadline = Date.now() + START_GRACE_MS;
      while (Date.now() < learnDeadline) {
        inspectedOwner = readLockOwner();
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
        if (await waitForSocket(SOCKET_WAIT_MS, ownerPid)) {
          return false;
        }
      }
      // Dead pid (SIGKILL) or a stuck owner with no listener: evict atomically
      // via rename to a unique tomb before deleting, so a racing live starter
      // that just replaced the lock cannot have its directory deleted under it.
      if (await tryConnect(socketPath)) {
        return false;
      }
      const tomb = `${lockPath}.stale.${process.pid}.${randomUUID().slice(0, 8)}`;
      try {
        fs.renameSync(lockPath, tomb);
      } catch {
        continue;
      }
      const movedOwner = readFileTrimmed(path.join(tomb, "owner"));
      const movedPid = readPositiveInt(path.join(tomb, "pid"));
      const movedLiveStarter =
        (movedPid !== undefined &&
          movedPid !== process.pid &&
          pidAlive(movedPid) &&
          (movedOwner === undefined || movedOwner !== inspectedOwner || movedPid !== ownerPid)) ||
        (movedPid === undefined && (movedOwner !== inspectedOwner || ownerPid !== undefined));
      if (movedLiveStarter) {
        try {
          fs.renameSync(tomb, lockPath);
        } catch {
          // Another starter already recreated lockPath; drop the moved copy so
          // `.stale.*` dirs never leak.
          try {
            fs.rmSync(tomb, { recursive: true, force: true });
          } catch {
            // best effort
          }
        }
        if (await waitForSocket(SOCKET_WAIT_MS, movedPid)) {
          return false;
        }
        continue;
      }
      try {
        fs.rmSync(tomb, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
  return false;
}

function readFileTrimmed(p: string): string | undefined {
  try {
    const raw = fs.readFileSync(p, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function readPositiveInt(p: string): number | undefined {
  const raw = readFileTrimmed(p);
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function readLockPid(): number | undefined {
  return readPositiveInt(path.join(lockPath, "pid"));
}

function readLockOwner(): string | undefined {
  return readFileTrimmed(path.join(lockPath, "owner"));
}

function isLinuxZombie(pid: number): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) {
      return false;
    }
    const state = stat.slice(close + 1).trimStart()[0];
    return state === "Z" || state === "X";
  } catch {
    return false;
  }
}

function pidAlive(pid: number): boolean {
  if (isLinuxZombie(pid)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return !isLinuxZombie(pid);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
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

/** Exit without deleting socket/lock artifacts: they belong to the winner.
 *  Never call `server.close()` here: on POSIX libuv unlinks `socketPath` by
 *  pathname during close, which would delete the winner's live socket. */
function exitAsLoser(): void {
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
  const owner = ownsLock();
  if (owner) {
    try {
      server.close();
    } catch {
      // never listened
    }
  }
  try {
    await pool.dispose();
  } catch (err) {
    log(`dispose failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (owner && ownsLock()) {
    for (const p of [socketPath, lockPath]) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // best effort
      }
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
    idleMs,
    extractors: await pool.status(),
  };
}

interface WarmTarget {
  projectRoot: string;
  languageId: string;
}

function warmTargets(params: Record<string, unknown>): WarmTarget[] {
  const projectRoot = resolveProjectRootParam(params.projectRoot);
  const languageId = typeof params.languageId === "string" ? params.languageId : undefined;
  if (projectRoot !== undefined && languageId !== undefined) {
    return [{ projectRoot, languageId }];
  }
  if (languageId !== undefined) {
    const wantedKind =
      languageId === "typescriptreact" || languageId === "javascript" || languageId === "javascriptreact"
        ? "typescript"
        : languageId;
    const matched = languagesAtRoot(repoRoot)
      .filter((entry) => entry.languageId === wantedKind)
      .map((entry) => ({ projectRoot: projectRoot ?? entry.projectRoot, languageId }));
    if (matched.length > 0) {
      return matched;
    }
    const fallbackRoot = projectRootForLanguage(repoRoot, languageId);
    if (fallbackRoot !== undefined) {
      return [{ projectRoot: canonicalRoot(fallbackRoot), languageId }];
    }
    return [];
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

function safeFileURLToPath(uri: string): string | undefined {
  if (!uri.startsWith("file:")) {
    return undefined;
  }
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

function canonicalizeUri(uri: string): string {
  const fsPath = safeFileURLToPath(uri);
  return fsPath !== undefined ? pathToFileURL(canonicalRoot(fsPath)).href : uri;
}

function isWorkspaceFileUri(uri: string, projectRoot: string): boolean {
  const rawPath = safeFileURLToPath(uri);
  if (rawPath === undefined) {
    return false;
  }
  const fsPath = canonicalRoot(rawPath);
  const root = canonicalRoot(projectRoot);
  const rel = path.relative(root, fsPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveProjectRootParam(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) {
    return undefined;
  }
  return canonicalRoot(path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw));
}

function resolveQueryTarget(params: Record<string, unknown>): { projectRoot: string; languageId: string } {
  let languageId = typeof params.languageId === "string" ? params.languageId : undefined;
  let projectRoot = resolveProjectRootParam(params.projectRoot);
  const uri = typeof params.uri === "string" ? params.uri : undefined;
  const rawFilePath = uri !== undefined ? safeFileURLToPath(uri) : undefined;
  const filePath = rawFilePath !== undefined ? canonicalRoot(rawFilePath) : undefined;
  if (languageId === undefined && filePath !== undefined) {
    languageId = languageForFile(filePath);
  }
  if (projectRoot === undefined && filePath !== undefined) {
    projectRoot = languageId !== undefined ? projectRootForFile(filePath, languageId) : undefined;
  }
  if (languageId === undefined || projectRoot === undefined) {
    throw new Error("query needs languageId and projectRoot (or a resolvable uri)");
  }
  return { projectRoot: canonicalRoot(projectRoot), languageId };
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

const SYMBOL_LANGUAGES = new Set([
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
]);

function isValidCallableSpec(raw: unknown): raw is CallableSpec {
  if (raw === null || typeof raw !== "object") {
    return false;
  }
  const t = raw as Partial<CallableSpec>;
  return (
    (t.kind === "symbol" && typeof t.symbolSpec === "string" && t.symbolSpec.length > 0) ||
    (t.kind === "line" && typeof t.line === "number" && Number.isInteger(t.line) && t.line >= 1)
  );
}

function errorCodeOf(err: unknown): string | undefined {
  if (
    err !== null &&
    typeof err === "object" &&
    typeof (err as { code?: unknown }).code === "string" &&
    (err as { code: string }).code.length > 0
  ) {
    return (err as { code: string }).code;
  }
  return undefined;
}

/** Open any untracked readable files under the exclusive write lock and drain
 *  disk edits BEFORE any reader enters `pool.withRead`. */
async function ensureOpenAndSync(projectRoot: string, languageId: string, uris: readonly string[]): Promise<void> {
  const uniqueUris = [...new Set(uris)];
  const toOpen: Array<{ uri: string; text: string }> = [];
  for (const uri of uniqueUris) {
    const text = readableText(uri);
    if (text !== undefined) {
      toOpen.push({ uri, text });
    }
  }
  if (toOpen.length > 0) {
    await pool.withWrite(projectRoot, languageId, async (handle) => {
      const tracked = new Set(await handle.trackedUris());
      for (const entry of toOpen) {
        if (!tracked.has(entry.uri)) {
          await handle.ensureOpen(entry.uri, entry.text);
        }
      }
    });
  }
  await disk.sync(projectRoot, languageId, uniqueUris);
}

async function dispatch(request: DaemonRequest): Promise<unknown> {
  const params = (request.params ?? {}) as Record<string, unknown>;
  switch (request.method) {
    case "ping":
      return { pong: true, pid: process.pid, uptimeMs: Date.now() - startedAt };
    case "status":
      return await statusResult();
    case "recordStat": {
      const raw = request.params;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        const err = new Error("recordStat requires a JSON object payload") as Error & { code: string };
        err.code = "bad-request";
        throw err;
      }
      const cmd = (raw as Record<string, unknown>).command;
      if (typeof cmd !== "string" || !RECORDED_COMMANDS.has(cmd)) {
        const err = new Error(
          `recordStat command must be one of: ${[...RECORDED_COMMANDS].join(", ")}`,
        ) as Error & { code: string };
        err.code = "bad-request";
        throw err;
      }
      const recorded = statsLog.record(raw as StatEventInput);
      return { recorded: true, ts: recorded.ts };
    }
    case "stats": {
      const query: StatsQuery = {};
      if (typeof params.actor === "string") {
        query.actor = params.actor;
      }
      if (typeof params.sinceMs === "number" && Number.isFinite(params.sinceMs)) {
        query.sinceMs = params.sinceMs;
      }
      if (typeof params.recent === "number" && Number.isInteger(params.recent) && params.recent > 0) {
        query.recent = params.recent;
      }
      const meta = {
        running: true,
        pid: process.pid,
        socketPath,
        uptimeMs: Date.now() - startedAt,
      };
      return params.reset === true ? statsLog.reset(query, Date.now(), meta) : statsLog.snapshot(query, meta);
    }
    case "warm":
      return await warmResult(params);
    case "stop":
      return { stopped: true };
    case "symbols": {
      const target = resolveQueryTarget(params);
      const uri = canonicalizeUri(String(params.uri ?? ""));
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
      const cursorUri = canonicalizeUri(cursor.uri);
      const text = readableText(cursorUri);
      if (text !== undefined) {
        await pool.withWrite(target.projectRoot, target.languageId, async (handle) => {
          const tracked = await handle.trackedUris();
          if (!tracked.includes(cursorUri)) {
            await handle.ensureOpen(cursorUri, text);
          }
        });
      }
      // The wire is 1-based for lines (human/tool friendly); internal cursors
      // stay 0-based LSP coordinates.
      return { uri: cursorUri, line: cursor.line + 1, character: cursor.character };
    }
    case "shape": {
      const projectRoot = resolveProjectRootParam(params.projectRoot) ?? "";
      const languageId = typeof params.languageId === "string" ? params.languageId : "";
      if (projectRoot === "" || languageId === "") {
        throw new Error("shape needs projectRoot and languageId");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const targetFile =
        typeof params.targetFile === "string" ? canonicalRoot(path.isAbsolute(params.targetFile) ? params.targetFile : path.resolve(repoRoot, params.targetFile)) : undefined;
      const targetUri = targetFile !== undefined ? pathToFileURL(targetFile).href : undefined;
      const typeName = String(params.typeName ?? "");
      if (targetUri !== undefined) {
        await ensureOpenAndSync(projectRoot, languageId, [targetUri]);
      } else {
        await disk.sync(projectRoot, languageId, []);
      }
      if (languageId === "csharp" && typeName.length > 0) {
        // Pre-open the defining `.cs` file under `pool.withWrite` so `shape`
        // inside `pool.withRead` never requires a lazy `didOpen`.
        const resolvedCursor = await pool.withRead(projectRoot, languageId, async (handle) =>
          handle.resolveType(typeName),
        );
        if (resolvedCursor !== undefined && isWorkspaceFileUri(resolvedCursor.uri, projectRoot)) {
          await ensureOpenAndSync(projectRoot, languageId, [canonicalizeUri(resolvedCursor.uri)]);
        }
      }
      const shapeBudget = typeof params.budget === "number" ? params.budget : DEFAULT_SHAPE_BUDGET;
      const runShapePass = async (onUnopened?: (uri: string) => void) =>
        await pool.withRead(projectRoot, languageId, async (handle) => {
          if (handle.shape === undefined) {
            throw new Error(`no shape pipeline for ${languageId}`);
          }
          return await handle.shape(
            {
              typeName,
              languageId,
              budget: shapeBudget,
              ...(targetFile !== undefined ? { targetFile } : {}),
              projectRoot,
            },
            onUnopened,
          );
        });
      const unopenedCollaborators = new Set<string>();
      let outcome = await runShapePass(
        languageId === "csharp" ? (uri) => unopenedCollaborators.add(uri) : undefined,
      );
      if (languageId === "csharp" && unopenedCollaborators.size > 0) {
        await ensureOpenAndSync(projectRoot, languageId, [...unopenedCollaborators]);
        outcome = await runShapePass();
      }
      if (outcome.status === "ok") {
        return outcome.shape;
      }
      if (outcome.status === "ambiguous") {
        return { ambiguous: true, candidates: outcome.candidates };
      }
      return null;
    }
    case "shapeBatch": {
      const projectRoot = resolveProjectRootParam(params.projectRoot) ?? "";
      const languageId = typeof params.languageId === "string" ? params.languageId : "";
      const rawTypeNames = Array.isArray(params.typeNames) ? params.typeNames : [];
      if (
        projectRoot === "" ||
        languageId === "" ||
        rawTypeNames.length === 0 ||
        rawTypeNames.some((n) => typeof n !== "string" || n.trim().length === 0)
      ) {
        throw new Error("shapeBatch needs projectRoot, languageId, and non-empty typeNames");
      }
      const typeNames = rawTypeNames as string[];
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const targetFile =
        typeof params.targetFile === "string"
          ? canonicalRoot(path.isAbsolute(params.targetFile) ? params.targetFile : path.resolve(repoRoot, params.targetFile))
          : undefined;
      const targetUri = targetFile !== undefined ? pathToFileURL(targetFile).href : undefined;
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const budgetSpecified = params.budgetSpecified !== false;
      const rawBudget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_SHAPE_BATCH_BUDGET;
      const batchBudget = budgetSpecified ? rawBudget : DEFAULT_SHAPE_BATCH_BUDGET;
      const maxBatchBytes = !budgetSpecified ? 10_000 : batchBudget > 0 ? batchBudget * 4 : 0;
      if (targetUri !== undefined) {
        await ensureOpenAndSync(projectRoot, languageId, [targetUri]);
      } else {
        await disk.sync(projectRoot, languageId, []);
      }
      if (languageId === "csharp") {
        const preOpenUris = await pool.withRead(projectRoot, languageId, async (handle) => {
          const uris: string[] = [];
          for (const typeName of typeNames) {
            try {
              const resolvedCursor = await handle.resolveType(typeName);
              if (resolvedCursor !== undefined && isWorkspaceFileUri(resolvedCursor.uri, projectRoot)) {
                uris.push(canonicalizeUri(resolvedCursor.uri));
              }
            } catch {
              // let the main shape pass report per-item errors
            }
          }
          return uris;
        });
        if (preOpenUris.length > 0) {
          await ensureOpenAndSync(projectRoot, languageId, preOpenUris);
        }
      }
      type ShapeBatchReplyItem =
        | { typeName: string; status: "ok"; shape: unknown }
        | { typeName: string; status: "ambiguous"; candidates: unknown[] }
        | { typeName: string; status: "not-found" }
        | { typeName: string; status: "error"; message: string; errorCode?: string };
      const unopenedCollaborators = new Set<string>();
      const retryIndices = new Set<number>();
      const runBatchPass = async (collectUnopened: boolean): Promise<ShapeBatchReplyItem[]> =>
        await pool.withRead(projectRoot, languageId, async (handle) => {
          if (handle.shape === undefined) {
            throw new Error(`no shape pipeline for ${languageId}`);
          }
          const results: ShapeBatchReplyItem[] = [];
          const seenTransitive = new Set<string>();
          const SEPARATOR_BYTES = 5; // "\n---\n"
          const displayRelPath = (absPath: string): string => {
            if (!path.isAbsolute(absPath)) {
              return absPath;
            }
            const realFile = canonicalRoot(absPath);
            const realRoot = canonicalRoot(workspaceRoot);
            if (isInsideWorkspace(realFile, realRoot)) {
              const rel = path.relative(realRoot, realFile);
              if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
                return rel.split(path.sep).join("/");
              }
            }
            return realFile;
          };
          const measureShapeParts = (shape: ShapeResult): { totalBytes: number; overheadBytes: number } => {
            const shownFile = shape.definedIn !== undefined ? displayRelPath(shape.definedIn) : undefined;
            const location =
              shownFile !== undefined
                ? shape.definedLine !== undefined
                  ? `${shownFile}:${shape.definedLine}`
                  : shownFile
                : "?";
            const blockTrimmed = shape.block.trimEnd();
            const parts = [
              `${shape.typeName} (${shape.languageId}) in ${location}`,
              ...(shape.importLine !== undefined ? [`import: ${shape.importLine}`] : []),
              ...(blockTrimmed.length > 0 ? [blockTrimmed] : []),
            ];
            const totalBytes = Buffer.byteLength(parts.join("\n"), "utf8");
            const blockBytes = Buffer.byteLength(blockTrimmed, "utf8");
            return { totalBytes, overheadBytes: Math.max(0, totalBytes - blockBytes) };
          };
          let remainingBytes = maxBatchBytes;
          let observedOverheadSum = 0;
          let observedOkCount = 0;

          for (let i = 0; i < typeNames.length; i++) {
            const typeName = typeNames[i];
            const remainingItems = typeNames.length - i;
            const sepCost = i > 0 ? SEPARATOR_BYTES : 0;
            const estOverheadPerItem =
              observedOkCount > 0
                ? Math.ceil(observedOverheadSum / observedOkCount)
                : Math.min(80, Math.floor(maxBatchBytes / Math.max(2, remainingItems * 2)));
            const remainingSeps = remainingItems - (i === 0 ? 1 : 0);
            const reserveBytes = remainingItems * estOverheadPerItem + remainingSeps * SEPARATOR_BYTES;
            const availBlockBytes = Math.max(0, remainingBytes - reserveBytes);
            const fairBudget = Math.floor(availBlockBytes / remainingItems / 4);
            let itemBudget: number;
            if (maxBatchBytes === 0) {
              itemBudget = 0;
            } else if (i === 0) {
              itemBudget = Math.max(1, Math.min(Math.floor(maxBatchBytes / 4), Math.max(fairBudget, 64)));
            } else if (remainingBytes > estOverheadPerItem + sepCost) {
              itemBudget = Math.max(1, Math.min(Math.floor(remainingBytes / 4), Math.max(fairBudget, 48)));
            } else {
              itemBudget = Math.max(1, fairBudget);
            }
            const onUnopened =
              collectUnopened && languageId === "csharp"
                ? (uri: string) => {
                    unopenedCollaborators.add(uri);
                    retryIndices.add(i);
                  }
                : undefined;
            try {
              const outcome = await handle.shape(
                {
                  typeName,
                  languageId,
                  budget: itemBudget,
                  ...(maxBatchBytes > 0 ? { batchSlot: true } : {}),
                  ...(seenTransitive.size > 0 ? { seenTransitive: [...seenTransitive] } : {}),
                  ...(targetFile !== undefined ? { targetFile } : {}),
                  projectRoot,
                },
                onUnopened,
              );
              if (outcome.status === "ok") {
                results.push({ typeName, status: "ok", shape: outcome.shape });
                if (Array.isArray(outcome.emittedDefKeys)) {
                  for (const key of outcome.emittedDefKeys) {
                    seenTransitive.add(key);
                  }
                }
                if (maxBatchBytes > 0) {
                  const measured = measureShapeParts(outcome.shape);
                  observedOverheadSum += measured.overheadBytes;
                  observedOkCount += 1;
                  remainingBytes = Math.max(0, remainingBytes - (sepCost + measured.totalBytes));
                }
              } else if (outcome.status === "ambiguous") {
                results.push({ typeName, status: "ambiguous", candidates: outcome.candidates });
                if (maxBatchBytes > 0) {
                  const estErr =
                    Buffer.byteLength(
                      `${typeName}: ambiguous-symbol: multiple ${languageId} declarations named ${typeName} found`,
                      "utf8",
                    ) + 40;
                  remainingBytes = Math.max(0, remainingBytes - (sepCost + estErr));
                }
              } else {
                results.push({ typeName, status: "not-found" });
                if (maxBatchBytes > 0) {
                  const estErr = Buffer.byteLength(
                    `${typeName}: not-found: no ${languageId} type named ${typeName} resolved from ${projectRoot}`,
                    "utf8",
                  );
                  remainingBytes = Math.max(0, remainingBytes - (sepCost + estErr));
                }
              }
            } catch (err) {
              const errorCode = errorCodeOf(err);
              const errMsg = err instanceof Error ? err.message : String(err);
              results.push({
                typeName,
                status: "error",
                message: errMsg,
                ...(errorCode !== undefined ? { errorCode } : {}),
              });
              if (maxBatchBytes > 0) {
                const estErr = Buffer.byteLength(`${typeName}: daemon-error: ${errMsg}`, "utf8");
                remainingBytes = Math.max(0, remainingBytes - (sepCost + estErr));
              }
            }
          }
          return results;
        });

      let items = await runBatchPass(true);
      if (languageId === "csharp" && unopenedCollaborators.size > 0 && retryIndices.size > 0) {
        await ensureOpenAndSync(projectRoot, languageId, [...unopenedCollaborators]);
        items = await runBatchPass(false);
      }
      return { items };
    }
    case "callers": {
      const projectRoot = resolveProjectRootParam(params.projectRoot) ?? "";
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const languageId = typeof params.languageId === "string" ? params.languageId : "";
      const rawFile = typeof params.file === "string" ? params.file : "";
      const file =
        rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
      const rawTarget = params.target as Partial<CallableSpec> | undefined;
      const validTarget =
        rawTarget !== undefined &&
        ((rawTarget.kind === "symbol" && typeof rawTarget.symbolSpec === "string" && rawTarget.symbolSpec.length > 0) ||
          (rawTarget.kind === "line" && typeof rawTarget.line === "number" && Number.isInteger(rawTarget.line) && rawTarget.line >= 1));
      if (projectRoot === "" || languageId === "" || file === "" || !validTarget) {
        throw new Error("callers needs projectRoot, languageId, file, and a valid target");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const uri = pathToFileURL(file).href;
      const text = readableText(uri);
      if (text !== undefined) {
        await pool.withWrite(projectRoot, languageId, async (handle) => {
          const tracked = await handle.trackedUris();
          if (!tracked.includes(uri)) {
            await handle.ensureOpen(uri, text);
          }
        });
      }
      await disk.sync(projectRoot, languageId, [uri]);
      // Hold the per-extractor shared read lock across the entire callers
      // pipeline so diskSync cannot mutate overlays or invalidate
      // CallHierarchyItem handles mid-walk.
      const callersContext =
        typeof params.context === "number" &&
        Number.isInteger(params.context) &&
        params.context >= MIN_CONTEXT_LINES &&
        params.context <= MAX_CONTEXT_LINES
          ? params.context
          : undefined;
      return await pool.withRead(projectRoot, languageId, async (handle) => {
        if (handle.callers === undefined) {
          throw new Error(`no callers pipeline for ${languageId}`);
        }
        return await handle.callers({
          file,
          languageId,
          projectRoot,
          workspaceRoot,
          target: rawTarget as CallableSpec,
          usages: params.usages === true,
          ...(callersContext !== undefined ? { context: callersContext } : {}),
          reach: params.reach === true,
          noTests: params.noTests === true,
          maxCallers:
            typeof params.maxCallers === "number" && Number.isInteger(params.maxCallers) && params.maxCallers >= 1
              ? params.maxCallers
              : DEFAULT_MAX_CALLERS,
        });
      });
    }
    case "callersBatch": {
      const rawItems = Array.isArray(params.items) ? params.items : [];
      if (rawItems.length === 0) {
        throw new Error("callersBatch needs non-empty items");
      }
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const usages = params.usages === true;
      const callersContext =
        typeof params.context === "number" &&
        Number.isInteger(params.context) &&
        params.context >= MIN_CONTEXT_LINES &&
        params.context <= MAX_CONTEXT_LINES
          ? params.context
          : undefined;
      const reach = params.reach === true;
      const noTests = params.noTests === true;
      const maxCallers =
        typeof params.maxCallers === "number" && Number.isInteger(params.maxCallers) && params.maxCallers >= 1
          ? params.maxCallers
          : DEFAULT_MAX_CALLERS;

      type CallersBatchReplyItem =
        | { target: string; status: "ok"; result: unknown }
        | { target: string; status: "not-found"; message: string }
        | { target: string; status: "ambiguous"; candidates: unknown[]; message: string }
        | { target: string; status: "unsupported-language"; message: string }
        | { target: string; status: "warming"; languageId: string; projectRoot: string; message: string }
        | { target: string; status: "error"; message: string; errorCode?: string };

      const results = new Array<CallersBatchReplyItem>(rawItems.length);
      interface GroupedCallersItem {
        index: number;
        targetRaw: string;
        file: string;
        uri: string;
        languageId: string;
        projectRoot: string;
        spec: CallableSpec;
      }
      const groups = new Map<string, GroupedCallersItem[]>();

      for (let i = 0; i < rawItems.length; i++) {
        const entry = (rawItems[i] ?? {}) as Record<string, unknown>;
        const targetRaw = typeof entry.targetRaw === "string" ? entry.targetRaw : "";
        const rawPath = typeof entry.file === "string" ? entry.file : "";
        if (rawPath === "" || !isValidCallableSpec(entry.target)) {
          results[i] = {
            target: targetRaw,
            status: "error",
            message: `invalid callers batch item for '${targetRaw}'`,
          };
          continue;
        }
        const file = canonicalRoot(path.isAbsolute(rawPath) ? rawPath : path.resolve(repoRoot, rawPath));
        let isFile = false;
        try {
          isFile = fs.statSync(file).isFile();
        } catch {
          isFile = false;
        }
        if (!isFile) {
          results[i] = { target: targetRaw, status: "not-found", message: `file not found: ${rawPath}` };
          continue;
        }
        const languageId =
          typeof entry.languageId === "string" && entry.languageId.length > 0
            ? entry.languageId
            : (languageForFile(file) ?? "");
        if (languageId === "" || !SYMBOL_LANGUAGES.has(languageId)) {
          results[i] = {
            target: targetRaw,
            status: "unsupported-language",
            message: `no callers extractor handles ${path.extname(file) || "this file type"}`,
          };
          continue;
        }
        const projectRoot =
          resolveProjectRootParam(entry.projectRoot) ??
          canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot);
        const key = `${languageId}\u0000${projectRoot}`;
        let group = groups.get(key);
        if (group === undefined) {
          group = [];
          groups.set(key, group);
        }
        group.push({
          index: i,
          targetRaw,
          file,
          uri: pathToFileURL(file).href,
          languageId,
          projectRoot,
          spec: entry.target,
        });
      }

      for (const group of groups.values()) {
        const { projectRoot, languageId } = group[0];
        let ready: boolean;
        try {
          ready = await ensureReady(params, projectRoot, languageId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = errorCodeOf(err);
          for (const item of group) {
            results[item.index] = {
              target: item.targetRaw,
              status: "error",
              message,
              ...(errorCode !== undefined ? { errorCode } : {}),
            };
          }
          continue;
        }
        if (!ready) {
          for (const item of group) {
            results[item.index] = {
              target: item.targetRaw,
              status: "warming",
              languageId,
              projectRoot,
              message: `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
            };
          }
          continue;
        }
        try {
          await ensureOpenAndSync(
            projectRoot,
            languageId,
            group.map((item) => item.uri),
          );
          await pool.withRead(projectRoot, languageId, async (handle) => {
            if (handle.callers === undefined) {
              throw new Error(`no callers pipeline for ${languageId}`);
            }
            for (const item of group) {
              try {
                const outcome = await handle.callers({
                  file: item.file,
                  languageId: item.languageId,
                  projectRoot: item.projectRoot,
                  workspaceRoot,
                  target: item.spec,
                  usages,
                  ...(callersContext !== undefined ? { context: callersContext } : {}),
                  reach,
                  noTests,
                  maxCallers,
                });
                if (outcome.status === "ok") {
                  results[item.index] = { target: item.targetRaw, status: "ok", result: outcome.result };
                } else if (outcome.status === "ambiguous") {
                  results[item.index] = {
                    target: item.targetRaw,
                    status: "ambiguous",
                    candidates: outcome.candidates,
                    message: outcome.message,
                  };
                } else {
                  results[item.index] = {
                    target: item.targetRaw,
                    status: "not-found",
                    message: outcome.message,
                  };
                }
              } catch (err) {
                const errorCode = errorCodeOf(err);
                results[item.index] = {
                  target: item.targetRaw,
                  status: "error",
                  message: err instanceof Error ? err.message : String(err),
                  ...(errorCode !== undefined ? { errorCode } : {}),
                };
              }
            }
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = errorCodeOf(err);
          for (const item of group) {
            if (results[item.index] === undefined) {
              results[item.index] = {
                target: item.targetRaw,
                status: "error",
                message,
                ...(errorCode !== undefined ? { errorCode } : {}),
              };
            }
          }
        }
      }

      return { items: results };
    }
    case "refs": {
      const rawFile = typeof params.file === "string" ? params.file : "";
      const file =
        rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const languageId =
        typeof params.languageId === "string" && params.languageId.length > 0
          ? params.languageId
          : file !== ""
            ? (languageForFile(file) ?? "")
            : "";
      const projectRoot =
        resolveProjectRootParam(params.projectRoot) ??
        (file !== "" && languageId !== "" ? canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot) : "");
      if (projectRoot === "" || languageId === "" || file === "" || !isValidCallableSpec(params.target)) {
        throw new Error("refs needs projectRoot, languageId, file, and a valid target");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const uri = pathToFileURL(file).href;
      await ensureOpenAndSync(projectRoot, languageId, [uri]);
      const refsContext =
        typeof params.context === "number" &&
        Number.isInteger(params.context) &&
        params.context >= MIN_CONTEXT_LINES &&
        params.context <= MAX_CONTEXT_LINES
          ? params.context
          : DEFAULT_REFS_CONTEXT;
      const maxRefs =
        typeof params.maxRefs === "number" && Number.isInteger(params.maxRefs) && params.maxRefs >= 1
          ? params.maxRefs
          : DEFAULT_REFS_MAX;
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_REFS_BUDGET;
      return await pool.withRead(projectRoot, languageId, async (handle) => {
        if (handle.refs === undefined) {
          throw new Error(`no refs pipeline for ${languageId}`);
        }
        return await handle.refs({
          file,
          languageId,
          projectRoot,
          workspaceRoot,
          target: params.target as CallableSpec,
          noTests: params.noTests === true,
          context: refsContext,
          maxRefs,
          budget,
        });
      });
    }
    case "refsBatch": {
      const rawItems = Array.isArray(params.items) ? params.items : [];
      if (rawItems.length === 0) {
        throw new Error("refsBatch needs non-empty items");
      }
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const noTests = params.noTests === true;
      const refsContext =
        typeof params.context === "number" &&
        Number.isInteger(params.context) &&
        params.context >= MIN_CONTEXT_LINES &&
        params.context <= MAX_CONTEXT_LINES
          ? params.context
          : DEFAULT_REFS_CONTEXT;
      const maxRefs =
        typeof params.maxRefs === "number" && Number.isInteger(params.maxRefs) && params.maxRefs >= 1
          ? params.maxRefs
          : DEFAULT_REFS_MAX;
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_REFS_BUDGET;

      type RefsBatchReplyItem =
        | { target: string; status: "ok"; result: unknown }
        | { target: string; status: "not-found"; message: string }
        | { target: string; status: "ambiguous"; candidates: unknown[]; message: string }
        | { target: string; status: "unsupported-language"; message: string }
        | { target: string; status: "warming"; languageId: string; projectRoot: string; message: string }
        | { target: string; status: "error"; message: string; errorCode?: string };

      const results = new Array<RefsBatchReplyItem>(rawItems.length);
      interface GroupedRefsItem {
        index: number;
        targetRaw: string;
        file: string;
        uri: string;
        languageId: string;
        projectRoot: string;
        spec: CallableSpec;
      }
      const groups = new Map<string, GroupedRefsItem[]>();

      for (let i = 0; i < rawItems.length; i++) {
        const entry = (rawItems[i] ?? {}) as Record<string, unknown>;
        const targetRaw = typeof entry.targetRaw === "string" ? entry.targetRaw : "";
        const rawPath = typeof entry.file === "string" ? entry.file : "";
        if (rawPath === "" || !isValidCallableSpec(entry.target)) {
          results[i] = {
            target: targetRaw,
            status: "error",
            message: `invalid refs batch item for '${targetRaw}'`,
          };
          continue;
        }
        const file = canonicalRoot(path.isAbsolute(rawPath) ? rawPath : path.resolve(repoRoot, rawPath));
        let isFile = false;
        try {
          isFile = fs.statSync(file).isFile();
        } catch {
          isFile = false;
        }
        if (!isFile) {
          results[i] = { target: targetRaw, status: "not-found", message: `file not found: ${rawPath}` };
          continue;
        }
        const languageId =
          typeof entry.languageId === "string" && entry.languageId.length > 0
            ? entry.languageId
            : (languageForFile(file) ?? "");
        if (languageId === "" || !SYMBOL_LANGUAGES.has(languageId)) {
          results[i] = {
            target: targetRaw,
            status: "unsupported-language",
            message: `no refs extractor handles ${path.extname(file) || "this file type"}`,
          };
          continue;
        }
        const projectRoot =
          resolveProjectRootParam(entry.projectRoot) ??
          canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot);
        const key = `${languageId}\u0000${projectRoot}`;
        let group = groups.get(key);
        if (group === undefined) {
          group = [];
          groups.set(key, group);
        }
        group.push({
          index: i,
          targetRaw,
          file,
          uri: pathToFileURL(file).href,
          languageId,
          projectRoot,
          spec: entry.target,
        });
      }

      for (const group of groups.values()) {
        const { projectRoot, languageId } = group[0];
        let ready: boolean;
        try {
          ready = await ensureReady(params, projectRoot, languageId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = errorCodeOf(err);
          for (const item of group) {
            results[item.index] = {
              target: item.targetRaw,
              status: "error",
              message,
              ...(errorCode !== undefined ? { errorCode } : {}),
            };
          }
          continue;
        }
        if (!ready) {
          for (const item of group) {
            results[item.index] = {
              target: item.targetRaw,
              status: "warming",
              languageId,
              projectRoot,
              message: `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
            };
          }
          continue;
        }
        try {
          await ensureOpenAndSync(
            projectRoot,
            languageId,
            group.map((item) => item.uri),
          );
          await pool.withRead(projectRoot, languageId, async (handle) => {
            if (handle.refs === undefined) {
              throw new Error(`no refs pipeline for ${languageId}`);
            }
            for (const item of group) {
              try {
                const outcome = await handle.refs({
                  file: item.file,
                  languageId: item.languageId,
                  projectRoot: item.projectRoot,
                  workspaceRoot,
                  target: item.spec,
                  noTests,
                  context: refsContext,
                  maxRefs,
                  budget,
                });
                if (outcome.status === "ok") {
                  results[item.index] = { target: item.targetRaw, status: "ok", result: outcome.result };
                } else if (outcome.status === "ambiguous") {
                  results[item.index] = {
                    target: item.targetRaw,
                    status: "ambiguous",
                    candidates: outcome.candidates,
                    message: outcome.message,
                  };
                } else {
                  results[item.index] = {
                    target: item.targetRaw,
                    status: "not-found",
                    message: outcome.message,
                  };
                }
              } catch (err) {
                const errorCode = errorCodeOf(err);
                results[item.index] = {
                  target: item.targetRaw,
                  status: "error",
                  message: err instanceof Error ? err.message : String(err),
                  ...(errorCode !== undefined ? { errorCode } : {}),
                };
              }
            }
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = errorCodeOf(err);
          for (const item of group) {
            if (results[item.index] === undefined) {
              results[item.index] = {
                target: item.targetRaw,
                status: "error",
                message,
                ...(errorCode !== undefined ? { errorCode } : {}),
              };
            }
          }
        }
      }

      return { items: results };
    }
    case "outline": {
      const rawFile = typeof params.file === "string" ? params.file : "";
      const file =
        rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
      const languageId =
        typeof params.languageId === "string" && params.languageId.length > 0
          ? params.languageId
          : file !== ""
            ? (languageForFile(file) ?? "")
            : "";
      const projectRoot =
        resolveProjectRootParam(params.projectRoot) ??
        (file !== "" && languageId !== "" ? canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot) : "");
      if (projectRoot === "" || languageId === "" || file === "") {
        throw new Error("outline needs projectRoot, languageId, and file");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const uri = pathToFileURL(file).href;
      await ensureOpenAndSync(projectRoot, languageId, [uri]);
      const exportedOnly = params.exportedOnly === true;
      const depth =
        typeof params.depth === "number" && Number.isInteger(params.depth) && params.depth >= 1
          ? params.depth
          : DEFAULT_OUTLINE_DEPTH;
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_OUTLINE_BUDGET;
      const budgetSpecified =
        typeof params.budgetSpecified === "boolean" ? params.budgetSpecified : budget !== DEFAULT_OUTLINE_BUDGET;
      const depthSpecified = params.depthSpecified === true;
      return await pool.withRead(projectRoot, languageId, async (handle) =>
        outlineWithExtractor(handle, {
          file,
          languageId,
          exportedOnly,
          depth,
          budget,
          budgetSpecified,
          depthSpecified,
        }),
      );
    }
    case "outlineBatch": {
      const rawItems = Array.isArray(params.items) ? params.items : [];
      if (rawItems.length === 0) {
        throw new Error("outlineBatch needs non-empty items");
      }
      const exportedOnly = params.exportedOnly === true;
      const depth =
        typeof params.depth === "number" && Number.isInteger(params.depth) && params.depth >= 1
          ? params.depth
          : DEFAULT_OUTLINE_DEPTH;
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_OUTLINE_BUDGET;
      const budgetSpecified =
        typeof params.budgetSpecified === "boolean" ? params.budgetSpecified : budget !== DEFAULT_OUTLINE_BUDGET;
      const depthSpecified = params.depthSpecified === true;
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const totalBatchItems =
        typeof params.totalBatchItems === "number" &&
        Number.isInteger(params.totalBatchItems) &&
        params.totalBatchItems >= rawItems.length
          ? params.totalBatchItems
          : rawItems.length;
      const extraOverheadBytes =
        typeof params.extraOverheadBytes === "number" && params.extraOverheadBytes > 0
          ? Math.floor(params.extraOverheadBytes)
          : 0;

      type OutlineBatchReplyItem =
        | { file: string; status: "ok"; result: OutlineResult }
        | { file: string; status: "not-found"; message: string }
        | { file: string; status: "unsupported-language"; message: string }
        | { file: string; status: "warming"; languageId: string; projectRoot: string; message: string }
        | { file: string; status: "error"; message: string; errorCode?: string };

      const results = new Array<OutlineBatchReplyItem>(rawItems.length);
      interface GroupedOutlineItem {
        index: number;
        rawFile: string;
        file: string;
        uri: string;
        languageId: string;
        projectRoot: string;
      }
      const groups = new Map<string, GroupedOutlineItem[]>();

      for (let i = 0; i < rawItems.length; i++) {
        const entry = (rawItems[i] ?? {}) as Record<string, unknown>;
        const rawFile = typeof entry.rawFile === "string" ? entry.rawFile : typeof entry.file === "string" ? entry.file : "";
        const rawPath = typeof entry.file === "string" ? entry.file : rawFile;
        if (rawPath === "") {
          results[i] = { file: rawFile, status: "not-found", message: "missing file path" };
          continue;
        }
        const file = canonicalRoot(path.isAbsolute(rawPath) ? rawPath : path.resolve(repoRoot, rawPath));
        let isFile = false;
        try {
          isFile = fs.statSync(file).isFile();
        } catch {
          isFile = false;
        }
        if (!isFile) {
          results[i] = { file: rawFile, status: "not-found", message: `file not found: ${rawFile}` };
          continue;
        }
        const languageId =
          typeof entry.languageId === "string" && entry.languageId.length > 0
            ? entry.languageId
            : (languageForFile(file) ?? "");
        if (languageId === "" || !SYMBOL_LANGUAGES.has(languageId)) {
          results[i] = {
            file: rawFile,
            status: "unsupported-language",
            message: `no outline extractor handles ${path.extname(file) || "this file type"}`,
          };
          continue;
        }
        const projectRoot =
          resolveProjectRootParam(entry.projectRoot) ??
          canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot);
        const key = `${languageId}\u0000${projectRoot}`;
        let group = groups.get(key);
        if (group === undefined) {
          group = [];
          groups.set(key, group);
        }
        group.push({
          index: i,
          rawFile,
          file,
          uri: pathToFileURL(file).href,
          languageId,
          projectRoot,
        });
      }

      for (const group of groups.values()) {
        const { projectRoot, languageId } = group[0];
        let ready: boolean;
        try {
          ready = await ensureReady(params, projectRoot, languageId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = errorCodeOf(err);
          for (const item of group) {
            results[item.index] = {
              file: item.rawFile,
              status: "error",
              message,
              ...(errorCode !== undefined ? { errorCode } : {}),
            };
          }
          continue;
        }
        if (!ready) {
          for (const item of group) {
            results[item.index] = {
              file: item.rawFile,
              status: "warming",
              languageId,
              projectRoot,
              message: `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
            };
          }
          continue;
        }
        try {
          await ensureOpenAndSync(
            projectRoot,
            languageId,
            group.map((item) => item.uri),
          );
          await pool.withRead(projectRoot, languageId, async (handle) => {
            for (const item of group) {
              try {
                // Fetch full uncompacted symbols per file first when a shared
                // batch budget is active so water-filling can roll leftover
                // budget from small files forward to larger ones.
                const outcome = await outlineWithExtractor(handle, {
                  file: item.file,
                  languageId: item.languageId,
                  exportedOnly,
                  depth,
                  budget: 0,
                });
                if (outcome.status === "ok") {
                  results[item.index] = { file: item.rawFile, status: "ok", result: outcome.result };
                } else {
                  results[item.index] = { file: item.rawFile, status: "not-found", message: outcome.message };
                }
              } catch (err) {
                const errorCode = errorCodeOf(err);
                results[item.index] = {
                  file: item.rawFile,
                  status: "error",
                  message: err instanceof Error ? err.message : String(err),
                  ...(errorCode !== undefined ? { errorCode } : {}),
                };
              }
            }
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = errorCodeOf(err);
          for (const item of group) {
            if (results[item.index] === undefined) {
              results[item.index] = {
                file: item.rawFile,
                status: "error",
                message,
                ...(errorCode !== undefined ? { errorCode } : {}),
              };
            }
          }
        }
      }

      if (budget > 0) {
        const okIndices: number[] = [];
        const okResults: OutlineResult[] = [];
        const okHeaders: string[] = [];
        let daemonErrorBytes = extraOverheadBytes;
        for (let i = 0; i < results.length; i++) {
          const item = results[i];
          if (item !== undefined && item.status === "ok") {
            okIndices.push(i);
            okResults.push(item.result);
            const realFile = canonicalRoot(item.result.file);
            let shown = realFile;
            if (isInsideWorkspace(realFile, workspaceRoot)) {
              const rel = path.relative(workspaceRoot, realFile);
              if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
                shown = rel.split(path.sep).join("/");
              }
            }
            okHeaders.push(`${shown} (${item.result.languageId}, ${item.result.totalLines} lines)`);
          } else if (item !== undefined) {
            daemonErrorBytes += Buffer.byteLength(`${item.file}: ${item.status}: ${item.message}`, "utf8");
          }
        }
        const budgeted = allocateBatchOutlineBudgets({
          results: okResults,
          headerTexts: okHeaders,
          budget,
          budgetSpecified,
          depth,
          depthSpecified,
          totalBatchItems,
          extraOverheadBytes: daemonErrorBytes,
        });
        for (let k = 0; k < okIndices.length; k++) {
          const idx = okIndices[k];
          const cur = results[idx];
          if (cur !== undefined && cur.status === "ok") {
            results[idx] = { file: cur.file, status: "ok", result: budgeted[k] };
          }
        }
      }

      return { items: results };
    }
    case "body": {
      const rawFile = typeof params.file === "string" ? params.file : "";
      const file =
        rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
      const languageId =
        typeof params.languageId === "string" && params.languageId.length > 0
          ? params.languageId
          : file !== ""
            ? (languageForFile(file) ?? "")
            : "";
      const projectRoot =
        resolveProjectRootParam(params.projectRoot) ??
        (file !== "" && languageId !== "" ? canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot) : "");
      if (projectRoot === "" || languageId === "" || file === "" || !isValidCallableSpec(params.target)) {
        throw new Error("body needs projectRoot, languageId, file, and a valid target");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const uri = pathToFileURL(file).href;
      await ensureOpenAndSync(projectRoot, languageId, [uri]);
      const noDoc = params.noDoc === true;
      const maxLines =
        typeof params.maxLines === "number" && Number.isInteger(params.maxLines) && params.maxLines >= 0
          ? params.maxLines
          : DEFAULT_BODY_MAX_LINES;
      const context =
        typeof params.context === "number" &&
        Number.isInteger(params.context) &&
        params.context >= MIN_CONTEXT_LINES &&
        params.context <= MAX_CONTEXT_LINES
          ? params.context
          : 0;
      const withImports = params.withImports === true;
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_BODY_BUDGET;
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const raw = params.raw === true;
      return await pool.withRead(projectRoot, languageId, async (handle) =>
        bodyWithExtractor(handle, {
          file,
          languageId,
          target: params.target as CallableSpec,
          noDoc,
          maxLines,
          context,
          withImports,
          budget,
          workspaceRoot,
          raw,
        }),
      );
    }
    case "bodyBatch": {
      const rawItems = Array.isArray(params.items) ? params.items : [];
      if (rawItems.length === 0) {
        throw new Error("bodyBatch needs non-empty items");
      }
      const noDoc = params.noDoc === true;
      const maxLines =
        typeof params.maxLines === "number" && Number.isInteger(params.maxLines) && params.maxLines >= 0
          ? params.maxLines
          : DEFAULT_BODY_MAX_LINES;
      const context =
        typeof params.context === "number" &&
        Number.isInteger(params.context) &&
        params.context >= MIN_CONTEXT_LINES &&
        params.context <= MAX_CONTEXT_LINES
          ? params.context
          : 0;
      const withImports = params.withImports === true;

      type BodyBatchReplyItem =
        | { target: string; status: "ok"; result: unknown }
        | { target: string; status: "not-found"; message: string }
        | { target: string; status: "ambiguous"; candidates: unknown[]; message: string }
        | { target: string; status: "unsupported-language"; message: string }
        | { target: string; status: "warming"; languageId: string; projectRoot: string; message: string }
        | { target: string; status: "error"; message: string; errorCode?: string };

      const results = new Array<BodyBatchReplyItem>(rawItems.length);
      interface GroupedBodyItem {
        index: number;
        targetRaw: string;
        file: string;
        uri: string;
        languageId: string;
        projectRoot: string;
        spec: CallableSpec;
      }
      const groups = new Map<string, GroupedBodyItem[]>();

      for (let i = 0; i < rawItems.length; i++) {
        const entry = (rawItems[i] ?? {}) as Record<string, unknown>;
        const targetRaw = typeof entry.targetRaw === "string" ? entry.targetRaw : "";
        const rawPath = typeof entry.file === "string" ? entry.file : "";
        if (rawPath === "" || !isValidCallableSpec(entry.target)) {
          results[i] = {
            target: targetRaw,
            status: "error",
            message: `invalid body batch item for '${targetRaw}'`,
          };
          continue;
        }
        const file = canonicalRoot(path.isAbsolute(rawPath) ? rawPath : path.resolve(repoRoot, rawPath));
        let isFile = false;
        try {
          isFile = fs.statSync(file).isFile();
        } catch {
          isFile = false;
        }
        if (!isFile) {
          results[i] = { target: targetRaw, status: "not-found", message: `file not found: ${rawPath}` };
          continue;
        }
        const languageId =
          typeof entry.languageId === "string" && entry.languageId.length > 0
            ? entry.languageId
            : (languageForFile(file) ?? "");
        if (languageId === "" || !SYMBOL_LANGUAGES.has(languageId)) {
          results[i] = {
            target: targetRaw,
            status: "unsupported-language",
            message: `no body extractor handles ${path.extname(file) || "this file type"}`,
          };
          continue;
        }
        const projectRoot =
          resolveProjectRootParam(entry.projectRoot) ??
          canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot);
        const key = `${languageId}\u0000${projectRoot}`;
        let group = groups.get(key);
        if (group === undefined) {
          group = [];
          groups.set(key, group);
        }
        group.push({
          index: i,
          targetRaw,
          file,
          uri: pathToFileURL(file).href,
          languageId,
          projectRoot,
          spec: entry.target,
        });
      }

      for (const group of groups.values()) {
        const { projectRoot, languageId } = group[0];
        let ready: boolean;
        try {
          ready = await ensureReady(params, projectRoot, languageId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = errorCodeOf(err);
          for (const item of group) {
            results[item.index] = {
              target: item.targetRaw,
              status: "error",
              message,
              ...(errorCode !== undefined ? { errorCode } : {}),
            };
          }
          continue;
        }
        if (!ready) {
          for (const item of group) {
            results[item.index] = {
              target: item.targetRaw,
              status: "warming",
              languageId,
              projectRoot,
              message: `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
            };
          }
          continue;
        }
        try {
          await ensureOpenAndSync(
            projectRoot,
            languageId,
            group.map((item) => item.uri),
          );
          await pool.withRead(projectRoot, languageId, async (handle) => {
            for (const item of group) {
              try {
                const outcome = await bodyWithExtractor(handle, {
                  file: item.file,
                  languageId: item.languageId,
                  target: item.spec,
                  noDoc,
                  maxLines,
                  context,
                  withImports,
                });
                if (outcome.status === "ok") {
                  results[item.index] = { target: item.targetRaw, status: "ok", result: outcome.result };
                } else if (outcome.status === "ambiguous") {
                  results[item.index] = {
                    target: item.targetRaw,
                    status: "ambiguous",
                    candidates: outcome.candidates,
                    message: outcome.message,
                  };
                } else {
                  results[item.index] = {
                    target: item.targetRaw,
                    status: "not-found",
                    message: outcome.message,
                  };
                }
              } catch (err) {
                const errorCode = errorCodeOf(err);
                results[item.index] = {
                  target: item.targetRaw,
                  status: "error",
                  message: err instanceof Error ? err.message : String(err),
                  ...(errorCode !== undefined ? { errorCode } : {}),
                };
              }
            }
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = errorCodeOf(err);
          for (const item of group) {
            if (results[item.index] === undefined) {
              results[item.index] = {
                target: item.targetRaw,
                status: "error",
                message,
                ...(errorCode !== undefined ? { errorCode } : {}),
              };
            }
          }
        }
      }

      return { items: results };
    }
    case "pack": {
      const rawFile = typeof params.file === "string" ? params.file : "";
      const file =
        rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const languageId =
        typeof params.languageId === "string" && params.languageId.length > 0
          ? params.languageId
          : file !== ""
            ? (languageForFile(file) ?? "")
            : "";
      const projectRoot =
        resolveProjectRootParam(params.projectRoot) ??
        (file !== "" && languageId !== "" ? canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot) : "");
      if (projectRoot === "" || languageId === "" || file === "" || !isValidCallableSpec(params.target)) {
        throw new Error("pack needs projectRoot, languageId, file, and a valid target");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const uri = pathToFileURL(file).href;
      // Open + sync overlays under the exclusive write lock BEFORE entering
      // `pool.withRead`, then hold `withRead` across the entire pack query so
      // `diskSync` cannot mutate overlays mid-walk.
      await ensureOpenAndSync(projectRoot, languageId, [uri]);
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_PACK_BUDGET;
      const maxTypes =
        typeof params.maxTypes === "number" && Number.isInteger(params.maxTypes) && params.maxTypes >= 0
          ? params.maxTypes
          : DEFAULT_PACK_MAX_TYPES;
      const maxLines =
        typeof params.maxLines === "number" && Number.isInteger(params.maxLines) && params.maxLines >= 0
          ? params.maxLines
          : DEFAULT_PACK_MAX_LINES;
      const maxCallers =
        typeof params.maxCallers === "number" && Number.isInteger(params.maxCallers) && params.maxCallers >= 1
          ? params.maxCallers
          : DEFAULT_PACK_MAX_CALLERS;
      const noShapes = params.noShapes === true;
      const noReach = params.noReach === true;
      const noCallers = params.noCallers === true;
      const noTests = params.noTests === true && !noCallers;
      const usages = params.usages === true && !noCallers;
      const packContext =
        typeof params.context === "number" &&
        Number.isInteger(params.context) &&
        params.context >= MIN_CONTEXT_LINES &&
        params.context <= MAX_CONTEXT_LINES
          ? params.context
          : undefined;
      const withImports = params.withImports === true;
      const packOpts = {
        file,
        languageId,
        projectRoot,
        workspaceRoot,
        target: params.target as CallableSpec,
        budget,
        maxTypes,
        maxLines,
        maxCallers,
        ...(packContext !== undefined ? { context: packContext } : {}),
        withImports,
        noShapes,
        noReach,
        noCallers,
        noTests,
        usages,
      };
      if (languageId !== "csharp") {
        return await pool.withRead(projectRoot, languageId, async (handle) =>
          packWithExtractor(handle, packOpts),
        );
      }
      const unopenedCollaborators = new Set<string>();
      const firstPass = await pool.withRead(projectRoot, languageId, async (handle) => {
        const observingHandle: PackHandle = {
          documentSymbols: (docUri) => handle.documentSymbols(docUri),
          ...(handle.shape !== undefined
            ? {
                shape: (shapeParams) =>
                  handle.shape!(shapeParams, (collabUri) => unopenedCollaborators.add(collabUri)),
              }
            : {}),
          ...(handle.callers !== undefined ? { callers: (callersParams) => handle.callers!(callersParams) } : {}),
        };
        return await packWithExtractor(observingHandle, packOpts);
      });
      if (unopenedCollaborators.size === 0) {
        return firstPass;
      }
      await ensureOpenAndSync(projectRoot, languageId, [...unopenedCollaborators]);
      return await pool.withRead(projectRoot, languageId, async (handle) =>
        packWithExtractor(handle, packOpts),
      );
    }
    case "remediate": {
      const projectRoot = resolveProjectRootParam(params.projectRoot) ?? "";
      const languageId = typeof params.languageId === "string" ? params.languageId : "";
      const rawFile = typeof params.file === "string" ? params.file : "";
      const file =
        rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
      if (projectRoot === "" || languageId === "" || file === "") {
        throw new Error("remediate needs projectRoot, languageId and file");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const uri = pathToFileURL(file).href;
      await ensureOpenAndSync(projectRoot, languageId, [uri]);
      return await pool.withRead(projectRoot, languageId, async (handle) => {
        if (handle.remediate === undefined) {
          return {};
        }
        const remParams: RemediateParams = {
          file,
          wantQualify: params.wantQualify === true,
          ...(params.cursor !== undefined ? { cursor: params.cursor as RemediateParams["cursor"] } : {}),
          ...(params.hallucination !== undefined
            ? { hallucination: params.hallucination as RemediateParams["hallucination"] }
            : {}),
        };
        return await handle.remediate(remParams);
      });
    }
    case "qualify": {
      const projectRoot = resolveProjectRootParam(params.projectRoot) ?? "";
      const languageId = typeof params.languageId === "string" ? params.languageId : "";
      const rawFile = typeof params.file === "string" ? params.file : "";
      const file = rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
      if (projectRoot === "" || languageId === "" || file === "") {
        throw new Error("qualify needs projectRoot, languageId and file");
      }
      if (!(await ensureReady(params, projectRoot, languageId))) {
        return { warming: true, languageId, projectRoot };
      }
      const uri = pathToFileURL(file).href;
      await ensureOpenAndSync(projectRoot, languageId, [uri]);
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
  const decoder = new StringDecoder("utf8");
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      send({ id: -1, ok: false, error: { code: "bad-request", message: "invalid JSON" } });
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      send({
        id: -1,
        ok: false,
        error: { code: "bad-request", message: "request must be a JSON object" },
      });
      return;
    }
    const raw = parsed as Record<string, unknown>;
    const id: number | string =
      (typeof raw.id === "number" && Number.isFinite(raw.id)) || typeof raw.id === "string"
        ? raw.id
        : -1;
    if (typeof raw.method !== "string" || raw.method.length === 0) {
      send({
        id,
        ok: false,
        error: { code: "bad-request", message: "request method must be a non-empty string" },
      });
      return;
    }
    const request: DaemonRequest = {
      id,
      method: raw.method,
      ...(raw.params !== undefined ? { params: raw.params } : {}),
    };
    touchIdle();
    void dispatch(request)
      .then((result) => {
        send({ id: request.id, ok: true, result });
        if (request.method === "stop") {
          setTimeout(() => void shutdown(0), 25);
        }
      })
      .catch((err: unknown) => {
        const code =
          err !== null &&
          typeof err === "object" &&
          typeof (err as { code?: unknown }).code === "string" &&
          (err as { code: string }).code.length > 0
            ? (err as { code: string }).code
            : "internal";
        send({
          id: request.id,
          ok: false,
          error: { code, message: err instanceof Error ? err.message : String(err) },
        });
      });
  };

  const drainBuffer = (): void => {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        break;
      }
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      handleLine(line);
    }
  };

  socket.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    drainBuffer();
  });
  socket.on("end", () => {
    buffer += decoder.end();
    drainBuffer();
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
