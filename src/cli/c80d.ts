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
import { isIgnoredScanDir } from "./ignoreDirs";
import { isTestReferenceSite, queryNamesTestContainer, type LineSpan0 } from "./testSite";
import { currentPidNamespace, isLockOwnerAlive } from "./daemonClient";
import {
  SKIP_DIRS,
  discoverWorkspaceLanguages,
  languagesAtRoot,
  projectRootForFile,
  projectRootForLanguage,
  ProjectPool,
  type LanguageId,
} from "./projectPool";
import { DiskSync } from "./diskSync";
import { languageForFile } from "./language";
import { csharpWarningsFor } from "./roslynDiscovery";
import {
  extractRustBaseIdent,
  hasSameFileAndLabelCollision,
  parseRustImplSpec,
  parseRustTraitImplMemberSpec,
  resolveAnySymbolTarget,
  type AmbiguousCandidate,
  type CallableSpec,
  type OutlineSymbolKind,
  type ParsedRustImplSpec,
} from "./addressing";
import {
  DEFAULT_FIND_BUDGET,
  DEFAULT_FIND_MAX_RESULTS,
  MAX_FIND_SIGNATURE_CHARS,
  applyBatchFindBudget,
  applyFindBudget,
  canonicalFindLanguage,
  clampSignature,
  dedupeAndRankFindCandidates,
  extractExplicitOverloadSuffix,
  extractFindQueryTerm,
  findRelPath,
  flattenDocumentSymbolsForFind,
  matchesFindFileFilter,
  normalizeFindFileFilter,
  normalizeWorkspaceSymbols,
  preserveExplicitTargetSuffix,
  resolveFindResultLanguageId,
  rustAllSymbolsQuery,
  selectExactBareCandidates,
  type BatchFindItem,
  type RankedFindCandidate,
  type RawWorkspaceSymbol,
} from "./findCore";
import { DEFAULT_CALLERS_BUDGET, DEFAULT_MAX_CALLERS, isInsideWorkspace } from "./callersCore";
import { DEFAULT_REFS_BUDGET, DEFAULT_REFS_CONTEXT, DEFAULT_REFS_MAX } from "./refsCore";
import { DEFAULT_SHAPE_BATCH_BUDGET, DEFAULT_SHAPE_BUDGET, SHAPE_SHELL_SAFE_BYTES, type ShapeResult } from "./shapeCore";
import {
  DEFAULT_OUTLINE_BUDGET,
  DEFAULT_OUTLINE_DEPTH,
  allocateBatchOutlineBudgets,
  extractCompactSignature,
  outlineWithExtractor,
  type OutlineResult,
} from "./outlineCore";
import {
  DEFAULT_BODY_BUDGET,
  DEFAULT_BODY_MAX_LINES,
  bodyWithExtractor,
  canMergeRustCfgTargets,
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
import { C80_VERSION } from "./version";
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

async function waitForSocket(
  timeoutMs: number,
  ownerPid?: number,
  ownerNs?: string,
  myNs?: string,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await tryConnect(socketPath)) {
      return true;
    }
    // If a same-namespace starting owner died before listening, do not stall the full 10s.
    if (ownerPid !== undefined && !isLockOwnerAlive(ownerPid, ownerNs, myNs, pidAlive)) {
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
 *  Ownership is an owner token + optional Linux PID namespace + pid written
 *  INSIDE the lock directory (`owner` -> `ns` -> `pid`). A contender reads
 *  those in reverse order: alive in the same PID namespace means "wait for its
 *  socket"; a foreign PID namespace gets a bounded cross-namespace socket grace
 *  (never trusting cross-namespace PIDs that can collide with local processes)
 *  before atomic eviction; dead means a SIGKILL left the lock behind and it can
 *  be removed immediately. A lock with no pid yet gets a grace period rather
 *  than being mistaken for garbage. The token is re-checked after `listen`. */
async function acquireLock(): Promise<boolean> {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const START_GRACE_MS = 10_000;
  const SOCKET_WAIT_MS = 10_000;
  const CROSS_NS_SOCKET_WAIT_MS = 1_500;
  const myNs = currentPidNamespace();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.mkdirSync(lockPath, { recursive: false, mode: 0o700 });
      // Write `owner` and `ns` before `pid` so any contender observing a `pid`
      // already sees its owner token and PID namespace.
      fs.writeFileSync(path.join(lockPath, "owner"), ownerToken);
      if (myNs !== undefined) {
        fs.writeFileSync(path.join(lockPath, "ns"), myNs);
      }
      fs.writeFileSync(path.join(lockPath, "pid"), String(process.pid));
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      // Learn the owner (reading `pid` before `ns` and `owner`, reverse of
      // write order, so observing `ownerPid` guarantees `ownerNs` and
      // `inspectedOwner` are already present). Wait through the mkdir→pid
      // window, and bail out the moment a socket answers.
      let ownerPid: number | undefined;
      let ownerNs: string | undefined;
      let inspectedOwner: string | undefined;
      const learnStart = Date.now();
      const learnDeadline = learnStart + START_GRACE_MS;
      while (Date.now() < learnDeadline) {
        ownerPid = readLockPid();
        ownerNs = readLockNs();
        inspectedOwner = readLockOwner();
        if (ownerPid !== undefined) {
          break;
        }
        if (await tryConnect(socketPath)) {
          return false;
        }
        const isForeignNs = ownerNs !== undefined && myNs !== undefined && ownerNs !== myNs;
        const effectiveGrace = isForeignNs ? CROSS_NS_SOCKET_WAIT_MS : START_GRACE_MS;
        if (lockAgeMs() > effectiveGrace || Date.now() - learnStart >= effectiveGrace) {
          break; // genuinely stale: old and still pid-less
        }
        await sleep(50);
      }
      const differentNs = ownerNs !== undefined && myNs !== undefined && ownerNs !== myNs;
      if (differentNs) {
        // Cross-namespace PIDs cannot be trusted for liveness; probe the shared
        // socket for at most CROSS_NS_SOCKET_WAIT_MS total (including any time
        // already spent waiting through the mkdir->pid window) before evicting.
        const remainingCrossNsWait = Math.max(0, CROSS_NS_SOCKET_WAIT_MS - (Date.now() - learnStart));
        if (remainingCrossNsWait > 0 && (await waitForSocket(remainingCrossNsWait))) {
          return false;
        }
      } else if (
        ownerPid !== undefined &&
        ownerPid !== process.pid &&
        isLockOwnerAlive(ownerPid, ownerNs, myNs, pidAlive)
      ) {
        if (await waitForSocket(SOCKET_WAIT_MS, ownerPid, ownerNs, myNs)) {
          return false;
        }
      }
      // Dead pid (SIGKILL), dead cross-namespace lock, or a stuck owner with no
      // listener: evict atomically via rename to a unique tomb before deleting,
      // so a racing live starter that just replaced the lock cannot have its
      // directory deleted under it.
      if (await tryConnect(socketPath)) {
        return false;
      }
      const tomb = `${lockPath}.stale.${process.pid}.${randomUUID().slice(0, 8)}`;
      try {
        fs.renameSync(lockPath, tomb);
      } catch {
        continue;
      }
      const movedPid = readPositiveInt(path.join(tomb, "pid"));
      const movedNs = readFileTrimmed(path.join(tomb, "ns"));
      const movedOwner = readFileTrimmed(path.join(tomb, "owner"));
      const movedDifferentNs = movedNs !== undefined && myNs !== undefined && movedNs !== myNs;
      const movedLiveStarter =
        (movedPid !== undefined &&
          !movedDifferentNs &&
          movedPid !== process.pid &&
          isLockOwnerAlive(movedPid, movedNs, myNs, pidAlive) &&
          (movedOwner === undefined || movedOwner !== inspectedOwner || movedPid !== ownerPid || movedNs !== ownerNs)) ||
        (movedPid === undefined &&
          !movedDifferentNs &&
          (movedOwner !== inspectedOwner || movedNs !== ownerNs || ownerPid !== undefined));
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
        if (await waitForSocket(SOCKET_WAIT_MS, movedPid, movedNs, myNs)) {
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

function readLockNs(): string | undefined {
  return readFileTrimmed(path.join(lockPath, "ns"));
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
    version: C80_VERSION,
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

interface FindTargetRoot {
  projectRoot: string;
  languageId: LanguageId;
}

type ResolveFindTargetsOutcome =
  | { ok: true; targets: FindTargetRoot[]; filterLanguageId?: string }
  | { ok: false; code: "unsupported-language"; message: string };

function poolLanguageIdFor(languageId: string): LanguageId | undefined {
  switch (languageId) {
    case "rust":
      return "rust";
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return "typescript";
    case "go":
      return "go";
    case "python":
      return "python";
    case "csharp":
      return "csharp";
    default:
      return undefined;
  }
}

function resolveFindTargets(
  workspaceRoot: string,
  explicitLang?: string,
  fileFilter?: string,
): ResolveFindTargetsOutcome {
  const canonWs = canonicalRoot(workspaceRoot);
  let effectiveLang = explicitLang;
  if (effectiveLang === undefined && fileFilter !== undefined && fileFilter.trim().length > 0) {
    const inferred = languageForFile(fileFilter.trim().replace(/\\/g, "/"));
    if (inferred !== undefined) {
      effectiveLang = canonicalFindLanguage(fileFilter.trim(), inferred);
    }
  }

  const warm = pool.warmLanguageEntries();
  const discovered = discoverWorkspaceLanguages(canonWs, warm);

  if (effectiveLang !== undefined) {
    const poolLang = poolLanguageIdFor(effectiveLang);
    if (poolLang === undefined) {
      return {
        ok: false,
        code: "unsupported-language",
        message: `unsupported language '${effectiveLang}'`,
      };
    }
    const filterLanguageId =
      effectiveLang === "typescriptreact"
        ? "typescript"
        : effectiveLang === "javascriptreact"
          ? "javascript"
          : effectiveLang;
    const matched = discovered.filter((d) => d.languageId === poolLang);
    if (matched.length > 0) {
      return { ok: true, targets: matched, filterLanguageId };
    }
    const directRoot = projectRootForLanguage(canonWs, effectiveLang);
    if (directRoot !== undefined) {
      return { ok: true, targets: [{ projectRoot: canonicalRoot(directRoot), languageId: poolLang }], filterLanguageId };
    }
    if (poolLang === "typescript" && fs.existsSync(path.join(canonWs, "package.json"))) {
      return { ok: true, targets: [{ projectRoot: canonWs, languageId: "typescript" }], filterLanguageId };
    }
    return { ok: true, targets: [], filterLanguageId };
  }

  if (discovered.length === 0) {
    return {
      ok: false,
      code: "unsupported-language",
      message: `no supported language project found under ${canonWs}`,
    };
  }
  return { ok: true, targets: discovered };
}

type PreparedFindExtractors =
  | { status: "ready"; targets: FindTargetRoot[]; warnings: string[] }
  | { status: "warming"; languageId: string; projectRoot: string }
  | { status: "error"; message: string; errorCode?: string };

async function prepareFindExtractors(
  params: Record<string, unknown>,
  targets: readonly FindTargetRoot[],
): Promise<PreparedFindExtractors> {
  if (targets.length === 0) {
    return { status: "ready", targets: [], warnings: [] };
  }
  const outcomes = await Promise.all(
    targets.map(async (target) => {
      try {
        const ready = await ensureReady(params, target.projectRoot, target.languageId);
        if (!ready) {
          return { status: "warming" as const, target };
        }
        await disk.sync(target.projectRoot, target.languageId);
        return { status: "ready" as const, target };
      } catch (err) {
        return {
          status: "error" as const,
          target,
          message: err instanceof Error ? err.message : String(err),
          errorCode: errorCodeOf(err),
        };
      }
    }),
  );

  for (const outcome of outcomes) {
    if (outcome.status === "warming") {
      return {
        status: "warming",
        languageId: outcome.target.languageId,
        projectRoot: outcome.target.projectRoot,
      };
    }
  }

  const readyTargets: FindTargetRoot[] = [];
  const warnings: string[] = [];
  const warningSet = new Set<string>();
  const addWarning = (warning: string): void => {
    if (warning.length > 0 && !warningSet.has(warning)) {
      warningSet.add(warning);
      warnings.push(warning);
    }
  };
  let firstError: { message: string; errorCode?: string } | undefined;
  for (const outcome of outcomes) {
    if (outcome.status === "ready") {
      readyTargets.push(outcome.target);
      // Surface unrestored C# project warnings on every `find` and bare-symbol
      // path (including `not-found` and `ambiguous-symbol` refusals) so callers
      // can distinguish a missing NuGet restore from a genuine symbol miss.
      for (const w of csharpWarningsFor(outcome.target.languageId, outcome.target.projectRoot)) {
        addWarning(w);
      }
    } else if (outcome.status === "error") {
      firstError = firstError ?? { message: outcome.message, errorCode: outcome.errorCode };
      addWarning(`${outcome.target.languageId} (${outcome.target.projectRoot}): ${outcome.message}`);
    }
  }

  if (readyTargets.length === 0 && firstError !== undefined) {
    return {
      status: "error",
      message: firstError.message,
      ...(firstError.errorCode !== undefined ? { errorCode: firstError.errorCode } : {}),
    };
  }
  return { status: "ready", targets: readyTargets, warnings };
}

const MAX_CONTAINER_FALLBACK_FILES = 10;
const RAW_WORKSPACE_SYMBOL_CAP_THRESHOLD = 100;

interface DirectWorkspaceSymbolsResult {
  candidates: RankedFindCandidate[];
  rawCapped: boolean;
}

async function queryDirectWorkspaceSymbols(
  readyTargets: readonly FindTargetRoot[],
  workspaceRoot: string,
  rawQuery: string,
  opts: {
    filterLanguageId?: string;
    kindFilter?: ReadonlySet<OutlineSymbolKind>;
    fileFilter?: string;
  },
): Promise<DirectWorkspaceSymbolsResult> {
  const term = extractFindQueryTerm(rawQuery);
  const perTarget = await Promise.all(
    readyTargets.map(async (target) => {
      try {
        return await pool.withRead(target.projectRoot, target.languageId, async (handle) => {
          if (typeof handle.workspaceSymbols !== "function") {
            return { candidates: [] as RankedFindCandidate[], rawCapped: false };
          }
          const normOpts = {
            query: rawQuery,
            extractorLanguageId: target.languageId,
            workspaceRoot,
            ...(opts.filterLanguageId !== undefined ? { filterLanguageId: opts.filterLanguageId } : {}),
            ...(opts.kindFilter !== undefined ? { kindFilter: opts.kindFilter } : {}),
            ...(opts.fileFilter !== undefined ? { fileFilter: opts.fileFilter } : {}),
          };
          const lspQueryFor = (q: string): string =>
            target.languageId === "rust" ? rustAllSymbolsQuery(q) : q;
          const rawFirst = await handle.workspaceSymbols(lspQueryFor(term.lspQuery));
          let rawCapped = Array.isArray(rawFirst) && rawFirst.length >= RAW_WORKSPACE_SYMBOL_CAP_THRESHOLD;
          let normalized =
            Array.isArray(rawFirst) && rawFirst.length > 0
              ? normalizeWorkspaceSymbols({ ...normOpts, rawItems: rawFirst })
              : [];
          if ((normalized.length === 0 || rawCapped) && term.lspQuery !== term.raw) {
            const retryQueries: string[] = [term.raw];
            if (term.raw.includes("::")) {
              const dotJoined = term.raw.replace(/::/g, ".");
              if (dotJoined !== term.lspQuery && !retryQueries.includes(dotJoined)) {
                retryQueries.push(dotJoined);
              }
            }
            let anyRetryCapped = false;
            let anyRetryUncappedWithHits = false;
            for (const retryQuery of retryQueries) {
              const rawRetry = await handle.workspaceSymbols(lspQueryFor(retryQuery));
              const retryLen = Array.isArray(rawRetry) ? rawRetry.length : 0;
              if (retryLen >= RAW_WORKSPACE_SYMBOL_CAP_THRESHOLD) {
                anyRetryCapped = true;
              }
              if (retryLen > 0 && Array.isArray(rawRetry)) {
                const retryNorm = normalizeWorkspaceSymbols({ ...normOpts, rawItems: rawRetry });
                if (retryNorm.length > 0) {
                  normalized = dedupeAndRankFindCandidates([...normalized, ...retryNorm]);
                  if (retryLen < RAW_WORKSPACE_SYMBOL_CAP_THRESHOLD) {
                    anyRetryUncappedWithHits = true;
                  }
                }
              }
            }
            rawCapped = anyRetryCapped || (rawCapped && !anyRetryUncappedWithHits);
          }
          return { candidates: normalized, rawCapped };
        });
      } catch {
        return { candidates: [] as RankedFindCandidate[], rawCapped: false };
      }
    }),
  );

  const merged: RankedFindCandidate[] = [];
  let rawCapped = false;
  for (const res of perTarget) {
    merged.push(...res.candidates);
    if (res.rawCapped) {
      rawCapped = true;
    }
  }
  return {
    candidates: dedupeAndRankFindCandidates(merged),
    rawCapped,
  };
}

async function queryRustImplFindCandidates(
  rustTargets: readonly FindTargetRoot[],
  workspaceRoot: string,
  rawQuery: string,
  rustImplSpec: ParsedRustImplSpec,
  fileFilter?: string,
): Promise<RankedFindCandidate[]> {
  const canonWs = canonicalRoot(workspaceRoot);
  const scan = scanRustWorkspaceImplCandidateFiles(canonWs, rustImplSpec);
  const normFilter = fileFilter !== undefined ? normalizeFindFileFilter(fileFilter, canonWs) : "";
  const candidateFiles =
    normFilter.length > 0
      ? scan.files.filter((f) => matchesFindFileFilter(findRelPath(f.file, canonWs), normFilter))
      : scan.files;
  if (candidateFiles.length === 0) {
    return [];
  }

  const grouped = new Map<string, { projectRoot: string; files: Array<{ file: string; uri: string }> }>();
  for (const f of candidateFiles) {
    const directRoot = projectRootForFile(f.file, "rust");
    const projectRoot = directRoot !== undefined ? canonicalRoot(directRoot) : rustTargets[0].projectRoot;
    let grp = grouped.get(projectRoot);
    if (grp === undefined) {
      grp = { projectRoot, files: [] };
      grouped.set(projectRoot, grp);
    }
    grp.files.push({ file: f.file, uri: pathToFileURL(f.file).href });
  }

  const rustCfgTestCache = new Map<string, LineSpan0[]>();
  const out: RankedFindCandidate[] = [];

  for (const grp of grouped.values()) {
    try {
      await ensureOpenAndSync(
        grp.projectRoot,
        "rust",
        grp.files.map((f) => f.uri),
      );
      await pool.withRead(grp.projectRoot, "rust", async (handle) => {
        for (const f of grp.files) {
          let resolved;
          try {
            resolved = await resolveAnySymbolTarget(
              handle,
              f.file,
              { kind: "symbol", symbolSpec: rawQuery },
              "lsp",
              "rust",
              { allowRustImplBlocks: true },
            );
          } catch {
            continue;
          }
          const targets =
            resolved.status === "ok"
              ? [resolved.target]
              : resolved.status === "ambiguous" && resolved.resolvedTargets !== undefined
                ? resolved.resolvedTargets.map((rt) => rt.target)
                : [];
          if (targets.length === 0) {
            continue;
          }
          let text: string;
          try {
            text = fs.readFileSync(f.file, "utf8");
          } catch {
            continue;
          }
          const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
          const lines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
          const relPath = findRelPath(f.file, canonWs);
          const labelCounts = new Map<string, number>();
          for (const t of targets) {
            labelCounts.set(t.symbol, (labelCounts.get(t.symbol) ?? 0) + 1);
          }
          for (const t of targets) {
            const defLine0 = Math.max(0, Math.min(lines.length - 1, t.defLine - 1));
            const endLine0 = Math.max(defLine0, Math.min(lines.length - 1, t.rangeEndLine - 1));
            const sigEndLine0 = Math.max(endLine0, Math.min(lines.length - 1, defLine0 + 16));
            const signature = clampSignature(
              extractCompactSignature(lines, defLine0, sigEndLine0, "impl", "rust", t.symbol),
              MAX_FIND_SIGNATURE_CHARS,
            );
            const isTest = isTestReferenceSite({
              languageId: "rust",
              filePath: f.file,
              workspaceRoot: canonWs,
              inWorkspace: true,
              lines,
              line0: defLine0,
              rustCfgTestCache,
            });
            const hasCollision = (labelCounts.get(t.symbol) ?? 0) > 1;
            out.push({
              entry: {
                symbol: t.symbol,
                qualifiedName: t.symbol,
                kind: "impl",
                file: f.file,
                line: t.defLine,
                languageId: "rust",
                signature,
                isTest,
                target: hasCollision ? `${relPath}:${t.defLine}` : `${relPath}::${t.symbol}`,
              },
              relPath,
              exported: true,
              matchTier: 0,
              adjustedLine: false,
            });
          }
        }
      });
    } catch {
      // Skip a single failing project root while keeping other roots' matches.
    }
  }
  return dedupeAndRankFindCandidates(out);
}

async function queryWorkspaceSymbolsFor(
  readyTargets: readonly FindTargetRoot[],
  workspaceRoot: string,
  rawQuery: string,
  opts: {
    filterLanguageId?: string;
    kindFilter?: ReadonlySet<OutlineSymbolKind>;
    fileFilter?: string;
  },
): Promise<RankedFindCandidate[]> {
  if (
    (opts.filterLanguageId === undefined || opts.filterLanguageId === "rust") &&
    (opts.kindFilter === undefined || opts.kindFilter.has("impl"))
  ) {
    const rustTargets = readyTargets.filter((t) => t.languageId === "rust");
    if (rustTargets.length > 0) {
      const rustImplSpec = parseRustImplSpec(rawQuery);
      if (rustImplSpec !== undefined) {
        const implCandidates = await queryRustImplFindCandidates(
          rustTargets,
          workspaceRoot,
          rawQuery,
          rustImplSpec,
          opts.fileFilter,
        );
        if (implCandidates.length > 0) {
          return implCandidates;
        }
      }
    }
  }

  const direct = await queryDirectWorkspaceSymbols(readyTargets, workspaceRoot, rawQuery, opts);
  const term = extractFindQueryTerm(rawQuery);
  const needsContainerFallback =
    term.isQualified &&
    term.containers.length > 0 &&
    (direct.candidates.length === 0 ||
      direct.rawCapped ||
      !direct.candidates.some((c) => c.matchTier === 0));
  if (!needsContainerFallback) {
    return direct.candidates;
  }

  // Bounded container fallback executed outside `pool.withRead` (preserving
  // lock order: `ensureOpenAndSync` before `pool.withRead`) when an LSP server
  // caps unqualified leaf `workspace/symbol` hits (e.g. >=100/128 `new` methods)
  // or omits exact matches for a qualified query.
  const containerOpts = {
    ...(opts.filterLanguageId !== undefined ? { filterLanguageId: opts.filterLanguageId } : {}),
    ...(opts.fileFilter !== undefined ? { fileFilter: opts.fileFilter } : {}),
  };
  const containerQuery = term.containers.join(".");
  let containerRes = await queryDirectWorkspaceSymbols(readyTargets, workspaceRoot, containerQuery, containerOpts);
  if (containerRes.candidates.length === 0 && term.containers.length > 1) {
    containerRes = await queryDirectWorkspaceSymbols(
      readyTargets,
      workspaceRoot,
      term.containers[term.containers.length - 1],
      containerOpts,
    );
  }
  const exactContainers = selectExactBareCandidates(containerRes.candidates);
  if (exactContainers.length === 0) {
    return direct.candidates;
  }

  const canonWs = canonicalRoot(workspaceRoot);
  const grouped = new Map<
    string,
    { projectRoot: string; poolLang: LanguageId; files: Array<{ file: string; uri: string }> }
  >();
  const seenFiles = new Set<string>();
  for (const cand of exactContainers) {
    if (seenFiles.size >= MAX_CONTAINER_FALLBACK_FILES) {
      break;
    }
    if (seenFiles.has(cand.file)) {
      continue;
    }
    const poolLang = poolLanguageIdFor(cand.languageId);
    if (poolLang === undefined) {
      continue;
    }
    const directRoot = projectRootForFile(cand.file, cand.languageId);
    const matchedTarget = readyTargets.find((t) => t.languageId === poolLang);
    const projectRoot =
      directRoot !== undefined
        ? canonicalRoot(directRoot)
        : matchedTarget !== undefined
          ? matchedTarget.projectRoot
          : canonWs;
    seenFiles.add(cand.file);
    const key = `${poolLang}\u0000${projectRoot}`;
    let grp = grouped.get(key);
    if (grp === undefined) {
      grp = { projectRoot, poolLang, files: [] };
      grouped.set(key, grp);
    }
    grp.files.push({ file: cand.file, uri: pathToFileURL(cand.file).href });
  }

  const lastContainer = term.containers[term.containers.length - 1];
  const fallbackCandidates: RankedFindCandidate[] = [];
  for (const grp of grouped.values()) {
    try {
      await ensureOpenAndSync(
        grp.projectRoot,
        grp.poolLang,
        grp.files.map((f) => f.uri),
      );
      const rawItems = await pool.withRead(grp.projectRoot, grp.poolLang, async (handle) => {
        const collected: RawWorkspaceSymbol[] = [];
        for (const f of grp.files) {
          try {
            const docSyms = await handle.documentSymbols(f.uri);
            collected.push(
              ...flattenDocumentSymbolsForFind(docSyms, f.uri, {
                leafSubstr: term.leafName,
                containerHint: lastContainer,
              }),
            );
          } catch {
            // keep scanning remaining container files
          }
        }
        return collected;
      });
      if (rawItems.length > 0) {
        fallbackCandidates.push(
          ...normalizeWorkspaceSymbols({
            query: rawQuery,
            rawItems,
            extractorLanguageId: grp.poolLang,
            workspaceRoot,
            ...(opts.filterLanguageId !== undefined ? { filterLanguageId: opts.filterLanguageId } : {}),
            ...(opts.kindFilter !== undefined ? { kindFilter: opts.kindFilter } : {}),
            ...(opts.fileFilter !== undefined ? { fileFilter: opts.fileFilter } : {}),
          }),
        );
      }
    } catch {
      // ignore failed group
    }
  }

  return dedupeAndRankFindCandidates([...direct.candidates, ...fallbackCandidates]);
}

type BareTargetResolution =
  | { status: "ok"; file: string; languageId: string; projectRoot: string; spec: CallableSpec; warnings?: string[] }
  | { status: "not-found"; message: string; warnings?: string[] }
  | { status: "ambiguous"; message: string; candidates: AmbiguousCandidate[]; warnings?: string[] }
  | { status: "unsupported-language"; message: string; warnings?: string[] }
  | { status: "warming"; languageId: string; projectRoot: string; message: string }
  | { status: "error"; message: string; errorCode?: string };

interface PreparedFindCacheEntry {
  resolvedTargets: ResolveFindTargetsOutcome;
  prepared?: PreparedFindExtractors;
}

const RUST_IMPL_SCAN_MAX_FILES = 4_000;
const RUST_IMPL_SCAN_MAX_DEPTH = 16;
const RUST_IMPL_SCAN_MAX_FILE_BYTES = 2 * 1024 * 1024;
const RUST_IMPL_SCAN_MAX_CANDIDATE_FILES = 64;
const RUST_IMPL_HEADER_MAX_SCAN_CHARS = 1_024;

function escapeRegExpLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainRustIdent(ident: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(ident);
}

function extractPlausibleImplHeaderSlice(content: string, implIdx: number): string {
  const limit = Math.min(content.length, implIdx + RUST_IMPL_HEADER_MAX_SCAN_CHARS);
  let angle = 0;
  let paren = 0;
  let out = "";
  let i = implIdx;
  while (i < limit) {
    const ch = content[i];
    const next = i + 1 < limit ? content[i + 1] : "";
    if (ch === "/" && next === "/") {
      const nl = content.indexOf("\n", i + 2);
      if (nl < 0 || nl >= limit) {
        break;
      }
      out += " ";
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < limit && depth > 0) {
        if (content[j] === "/" && content[j + 1] === "*") {
          depth += 1;
          j += 2;
        } else if (content[j] === "*" && content[j + 1] === "/") {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      out += " ";
      i = j;
      continue;
    }
    if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && angle > 0 && content[i - 1] !== "-" && content[i - 1] !== "=") {
      angle -= 1;
    } else if (ch === "(") {
      paren += 1;
    } else if (ch === ")" && paren > 0) {
      paren -= 1;
    } else if (angle === 0 && paren === 0 && (ch === "{" || ch === ";")) {
      break;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function fileHasPlausibleRustImplHeader(
  content: string,
  targetIdent: string,
  traitIdent: string | undefined,
  isTraitImpl: boolean,
  targetRe: RegExp | undefined,
  traitRe: RegExp | undefined,
): boolean {
  if (!content.includes("impl")) {
    return false;
  }
  if (targetRe !== undefined && !content.includes(targetIdent)) {
    return false;
  }
  if (isTraitImpl) {
    if (!content.includes("for")) {
      return false;
    }
    if (traitRe !== undefined && traitIdent !== undefined && !content.includes(traitIdent)) {
      return false;
    }
  }
  const implRe = /\bimpl(?=\s|<|\/[*\/])/g;
  let m: RegExpExecArray | null;
  while ((m = implRe.exec(content)) !== null) {
    const rawHeader = extractPlausibleImplHeaderSlice(content, m.index);
    const whereIdx = rawHeader.search(/\bwhere\b/);
    const headerCore = whereIdx >= 0 ? rawHeader.slice(0, whereIdx) : rawHeader;
    if (isTraitImpl) {
      const forRe = /\bfor\b(?!\s*<)/g;
      let fm: RegExpExecArray | null;
      while ((fm = forRe.exec(headerCore)) !== null) {
        const beforeFor = headerCore.slice(0, fm.index);
        const afterFor = headerCore.slice(fm.index + 3);
        if ((traitRe === undefined || traitRe.test(beforeFor)) && (targetRe === undefined || targetRe.test(afterFor))) {
          return true;
        }
      }
    } else {
      if (/\bfor\b(?!\s*<)/.test(headerCore)) {
        continue;
      }
      if (targetRe === undefined || targetRe.test(headerCore)) {
        return true;
      }
    }
  }
  return false;
}

/** Bounded lexical `.rs` workspace scan for bare Rust `impl` targets so
 *  cross-file inherent/trait impls (and foreign-type impls like `Trait for String`)
 *  are discovered and cross-file duplicates are surfaced honestly. */
function scanRustWorkspaceImplCandidateFiles(
  canonWs: string,
  rustImplSpec: ParsedRustImplSpec,
): { files: Array<{ file: string; languageId: string }>; hitCap: boolean } {
  const targetIdent = extractRustBaseIdent(rustImplSpec.targetTail);
  const traitIdent =
    rustImplSpec.isTraitImpl && rustImplSpec.traitTail !== undefined
      ? extractRustBaseIdent(rustImplSpec.traitTail)
      : undefined;
  const targetRe =
    targetIdent.length > 0 && isPlainRustIdent(targetIdent)
      ? new RegExp(`\\b${escapeRegExpLiteral(targetIdent)}\\b`)
      : undefined;
  const traitRe =
    traitIdent !== undefined && traitIdent.length > 0 && isPlainRustIdent(traitIdent)
      ? new RegExp(`\\b${escapeRegExpLiteral(traitIdent)}\\b`)
      : undefined;

  const files: Array<{ file: string; languageId: string }> = [];
  const seenFiles = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: canonWs, depth: 0 }];
  let scannedFiles = 0;
  let hitCap = false;

  while (stack.length > 0 && !hitCap) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: Array<{ dir: string; depth: number }> = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink()) {
        continue;
      }
      if (ent.isDirectory()) {
        if (isIgnoredScanDir(ent.name, { skipHidden: true }) || SKIP_DIRS.has(ent.name.toLowerCase())) {
          continue;
        }
        if (current.depth + 1 <= RUST_IMPL_SCAN_MAX_DEPTH) {
          subdirs.push({ dir: path.join(current.dir, ent.name), depth: current.depth + 1 });
        }
        continue;
      }
      if (!ent.isFile() || !ent.name.endsWith(".rs")) {
        continue;
      }
      scannedFiles += 1;
      if (scannedFiles > RUST_IMPL_SCAN_MAX_FILES) {
        hitCap = true;
        break;
      }
      const fullPath = path.join(current.dir, ent.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.size > RUST_IMPL_SCAN_MAX_FILE_BYTES) {
        continue;
      }
      let content: string;
      try {
        content = fs.readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }
      if (!fileHasPlausibleRustImplHeader(content, targetIdent, traitIdent, rustImplSpec.isTraitImpl, targetRe, traitRe)) {
        continue;
      }
      const canonFile = canonicalRoot(fullPath);
      if (!isInsideWorkspace(canonFile, canonWs) || seenFiles.has(canonFile)) {
        continue;
      }
      seenFiles.add(canonFile);
      files.push({ file: canonFile, languageId: "rust" });
      if (files.length >= RUST_IMPL_SCAN_MAX_CANDIDATE_FILES) {
        hitCap = true;
        break;
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]);
    }
  }
  return { files, hitCap };
}

async function resolveBareTargetInDaemon(
  params: Record<string, unknown>,
  rawBareSymbol: string,
  workspaceRoot: string,
  explicitLang?: string,
  prepCache?: Map<string, PreparedFindCacheEntry>,
  allowRustImpl = false,
  noTests = false,
): Promise<BareTargetResolution> {
  const rustTraitImplMemberSpec = parseRustTraitImplMemberSpec(rawBareSymbol);
  const rustImplSpec = parseRustImplSpec(rawBareSymbol);
  if (rustImplSpec !== undefined && rustTraitImplMemberSpec === undefined && !allowRustImpl) {
    return {
      status: "not-found",
      message: `Rust impl-block target '${rawBareSymbol}' is only supported in c80 body`,
    };
  }
  const isRustImplOrMember = rustImplSpec !== undefined || rustTraitImplMemberSpec !== undefined;
  const canonWs = canonicalRoot(workspaceRoot);
  const effectiveLang = isRustImplOrMember && explicitLang === undefined ? "rust" : explicitLang;
  const cacheKey = `${canonWs}\u0000${effectiveLang ?? ""}`;
  let cached = prepCache?.get(cacheKey);
  if (cached === undefined) {
    cached = { resolvedTargets: resolveFindTargets(canonWs, effectiveLang, undefined) };
    prepCache?.set(cacheKey, cached);
  }
  if (!cached.resolvedTargets.ok) {
    return { status: "unsupported-language", message: cached.resolvedTargets.message };
  }
  const { targets, filterLanguageId } = cached.resolvedTargets;
  if (targets.length === 0) {
    return {
      status: "not-found",
      message: `no ${effectiveLang ?? "workspace"} project found for symbol '${rawBareSymbol}'`,
    };
  }
  if (cached.prepared === undefined) {
    cached.prepared = await prepareFindExtractors(params, targets);
  }
  if (cached.prepared.status === "warming") {
    return {
      status: "warming",
      languageId: cached.prepared.languageId,
      projectRoot: cached.prepared.projectRoot,
      message: `the ${cached.prepared.languageId} extractor is still warming; retry, or allow --wait-ready`,
    };
  }
  if (cached.prepared.status === "error") {
    return {
      status: "error",
      message: cached.prepared.message,
      ...(cached.prepared.errorCode !== undefined ? { errorCode: cached.prepared.errorCode } : {}),
    };
  }

  const readyTargets = cached.prepared.targets;
  const warnings = cached.prepared.warnings;
  const withWarnings = warnings.length > 0 ? { warnings } : {};
  const projectRootForMatch = (file: string, languageId: string): string => {
    const direct = projectRootForFile(file, languageId);
    if (direct !== undefined) {
      return canonicalRoot(direct);
    }
    const pLang = poolLanguageIdFor(languageId);
    const matched = readyTargets.find((t) => t.languageId === pLang);
    return matched !== undefined ? matched.projectRoot : canonWs;
  };

  const resolveAcrossCandidateFiles = async (
    entries: ReadonlyArray<{ file: string; languageId: string }>,
  ): Promise<BareTargetResolution> => {
    const uniqueFiles = new Map<string, { file: string; languageId: string; projectRoot: string }>();
    for (const c of entries) {
      if (!uniqueFiles.has(c.file)) {
        uniqueFiles.set(c.file, {
          file: c.file,
          languageId: c.languageId,
          projectRoot: projectRootForMatch(c.file, c.languageId),
        });
      }
    }

    const hits: Array<{
      file: string;
      languageId: string;
      projectRoot: string;
      line: number;
      qualifiedName: string;
      kind?: OutlineSymbolKind;
    }> = [];
    const seenHits = new Set<string>();
    for (const entry of uniqueFiles.values()) {
      const uri = pathToFileURL(entry.file).href;
      await ensureOpenAndSync(entry.projectRoot, entry.languageId, [uri]);
      const resolved = await pool.withRead(entry.projectRoot, entry.languageId, async (handle) =>
        resolveAnySymbolTarget(
          handle,
          entry.file,
          { kind: "symbol", symbolSpec: rawBareSymbol },
          "lsp",
          entry.languageId,
          {
            includeQualifiedLabels: true,
            keepFieldCollisionsAmbiguous: true,
            allowLineFallback: true,
            allowRustImplBlocks: allowRustImpl,
            noTests,
            workspaceRoot: canonWs,
          },
        ),
      );
      if (resolved.status === "ok") {
        const qn =
          resolved.target.kind === "impl"
            ? resolved.target.symbol || rawBareSymbol
            : rustTraitImplMemberSpec !== undefined
              ? rawBareSymbol
              : preserveExplicitTargetSuffix(resolved.target.symbol || rawBareSymbol, rawBareSymbol);
        const key = `${entry.file}\u0000${resolved.target.defLine}\u0000${qn}`;
        if (!seenHits.has(key)) {
          seenHits.add(key);
          hits.push({
            file: entry.file,
            languageId: entry.languageId,
            projectRoot: entry.projectRoot,
            line: resolved.target.defLine,
            qualifiedName: qn,
            kind: resolved.target.kind,
          });
        }
      } else if (resolved.status === "ambiguous") {
        // Preserve multi-arm Rust `#[cfg(...)]` variants in a single file as one
        // logical hit using the exact same rules as `resolveRustCfgVariants`.
        let mergedRustCfgArm = false;
        if (
          allowRustImpl &&
          entry.languageId === "rust" &&
          resolved.resolvedTargets !== undefined &&
          resolved.resolvedTargets.length >= 2
        ) {
          let diskLines: string[] | undefined;
          try {
            const raw = fs.readFileSync(entry.file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
            diskLines = raw.endsWith("\n") ? raw.slice(0, -1).split("\n") : raw.length === 0 ? [] : raw.split("\n");
          } catch {
            diskLines = undefined;
          }
          if (diskLines !== undefined && canMergeRustCfgTargets(diskLines, resolved.resolvedTargets)) {
            const firstTarget = resolved.resolvedTargets[0].target;
            mergedRustCfgArm = true;
            const qn = firstTarget.symbol || rawBareSymbol;
            const key = `${entry.file}\u0000${firstTarget.defLine}\u0000${qn}`;
            if (!seenHits.has(key)) {
              seenHits.add(key);
              hits.push({
                file: entry.file,
                languageId: entry.languageId,
                projectRoot: entry.projectRoot,
                line: firstTarget.defLine,
                qualifiedName: qn,
                kind: firstTarget.kind,
              });
            }
          }
        }
        if (!mergedRustCfgArm) {
          for (const cand of resolved.candidates) {
            const qn = cand.label || rawBareSymbol;
            const key = `${entry.file}\u0000${cand.line}\u0000${qn}`;
            if (!seenHits.has(key)) {
              seenHits.add(key);
              hits.push({
                file: entry.file,
                languageId: entry.languageId,
                projectRoot: entry.projectRoot,
                line: cand.line,
                qualifiedName: qn,
                ...(cand.kind !== undefined ? { kind: cand.kind } : {}),
              });
            }
          }
        }
      }
    }

    if (noTests && hits.length >= 2 && !queryNamesTestContainer(rawBareSymbol)) {
      const diskLineCache = new Map<string, readonly string[] | undefined>();
      const rustCfgTestCache = new Map<string, LineSpan0[]>();
      const csharpTestSpanCache = new Map<string, LineSpan0[]>();
      const nonTestHits = hits.filter((h) => {
        let lines = diskLineCache.get(h.file);
        if (!diskLineCache.has(h.file)) {
          try {
            const raw = fs.readFileSync(h.file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
            lines = raw.endsWith("\n") ? raw.slice(0, -1).split("\n") : raw.length === 0 ? [] : raw.split("\n");
          } catch {
            lines = undefined;
          }
          diskLineCache.set(h.file, lines);
        }
        return !isTestReferenceSite({
          languageId: h.languageId,
          filePath: h.file,
          workspaceRoot: canonWs,
          inWorkspace: isInsideWorkspace(h.file, canonWs),
          lines,
          line0: h.line - 1,
          rustCfgTestCache,
          csharpTestSpanCache,
        });
      });
      if (nonTestHits.length >= 1) {
        hits.length = 0;
        hits.push(...nonTestHits);
      }
    }

    if (hits.length === 1) {
      const hit = hits[0];
      return {
        status: "ok",
        file: hit.file,
        languageId: hit.languageId,
        projectRoot: hit.projectRoot,
        spec: { kind: "symbol", symbolSpec: rawBareSymbol },
        ...withWarnings,
      };
    }
    if (hits.length >= 2) {
      const candidates: AmbiguousCandidate[] = hits.map((m) => {
        const rel = findRelPath(m.file, canonWs);
        return {
          file: rel,
          line: m.line,
          character: 0,
          label: `${rel}::${m.qualifiedName}`,
          ...(m.kind !== undefined ? { kind: m.kind } : {}),
        };
      });
      const message = hasSameFileAndLabelCollision(candidates)
        ? `ambiguous symbol '${rawBareSymbol}'; re-run with <file>:<line>`
        : `ambiguous symbol '${rawBareSymbol}'; re-run with an explicit <file>::<symbol> target`;
      return {
        status: "ambiguous",
        message,
        candidates,
        ...withWarnings,
      };
    }
    return { status: "not-found", message: `no workspace symbol matching '${rawBareSymbol}'`, ...withWarnings };
  };

  if (isRustImplOrMember) {
    const rustTargets = readyTargets.filter((t) => t.languageId === "rust");
    if (rustTargets.length === 0) {
      return {
        status: "not-found",
        message: `no rust project found for impl target '${rawBareSymbol}'`,
        ...withWarnings,
      };
    }
    const specsToScan: ParsedRustImplSpec[] = [];
    if (allowRustImpl && rustImplSpec !== undefined) {
      specsToScan.push(rustImplSpec);
    }
    if (rustTraitImplMemberSpec !== undefined) {
      specsToScan.push(rustTraitImplMemberSpec.implSpec);
    }
    const candidateFiles: Array<{ file: string; languageId: string }> = [];
    const seenCandidateFiles = new Set<string>();
    let anyHitCap = false;
    for (const scanSpec of specsToScan) {
      const scan = scanRustWorkspaceImplCandidateFiles(canonWs, scanSpec);
      if (scan.hitCap) {
        anyHitCap = true;
      }
      for (const f of scan.files) {
        if (!seenCandidateFiles.has(f.file)) {
          seenCandidateFiles.add(f.file);
          candidateFiles.push(f);
        }
      }
    }
    if (anyHitCap || candidateFiles.length === 0) {
      const queryTerms: string[] = [];
      for (const scanSpec of specsToScan) {
        const targetIdent = extractRustBaseIdent(scanSpec.targetTail);
        if (targetIdent.length > 0 && !queryTerms.includes(targetIdent)) {
          queryTerms.push(targetIdent);
        }
        if (scanSpec.isTraitImpl && scanSpec.traitTail !== undefined) {
          const traitIdent = extractRustBaseIdent(scanSpec.traitTail);
          if (traitIdent.length > 0 && !queryTerms.includes(traitIdent)) {
            queryTerms.push(traitIdent);
          }
        }
      }
      for (const term of queryTerms) {
        const wsCands = await queryWorkspaceSymbolsFor(rustTargets, canonWs, term, { filterLanguageId: "rust" });
        const exactTerm = selectExactBareCandidates(wsCands);
        const poolEntries = exactTerm.length > 0 ? exactTerm : wsCands.map((c) => c.entry);
        for (const m of poolEntries) {
          if (m.languageId === "rust" && isInsideWorkspace(m.file, canonWs) && !seenCandidateFiles.has(m.file)) {
            seenCandidateFiles.add(m.file);
            candidateFiles.push({ file: m.file, languageId: "rust" });
          }
        }
      }
    }
    if (candidateFiles.length === 0) {
      return { status: "not-found", message: `no workspace symbol matching '${rawBareSymbol}'`, ...withWarnings };
    }
    return resolveAcrossCandidateFiles(candidateFiles);
  }

  const candidates = await queryWorkspaceSymbolsFor(readyTargets, canonWs, rawBareSymbol, {
    ...(filterLanguageId !== undefined ? { filterLanguageId } : {}),
  });
  let exact = selectExactBareCandidates(candidates);
  if (noTests && exact.length > 1 && !queryNamesTestContainer(rawBareSymbol)) {
    const nonTest = exact.filter((m) => !m.isTest);
    if (nonTest.length >= 1) {
      exact = nonTest;
    }
  }
  const hasExplicitSuffix = extractExplicitOverloadSuffix(rawBareSymbol).length > 0;

  if (exact.length === 1) {
    const hit = exact[0];
    return {
      status: "ok",
      file: hit.file,
      languageId: hit.languageId,
      projectRoot: projectRootForMatch(hit.file, hit.languageId),
      spec: { kind: "symbol", symbolSpec: hasExplicitSuffix ? rawBareSymbol : hit.qualifiedName },
      ...withWarnings,
    };
  }
  if (exact.length >= 2) {
    const seenTargets = new Set<string>();
    let hasDuplicateTarget = false;
    for (const m of exact) {
      if (seenTargets.has(m.target)) {
        hasDuplicateTarget = true;
        break;
      }
      seenTargets.add(m.target);
    }
    if (hasExplicitSuffix || hasDuplicateTarget) {
      return resolveAcrossCandidateFiles(exact);
    }
    return {
      status: "ambiguous",
      message: `ambiguous symbol '${rawBareSymbol}'; re-run with an explicit <file>::<symbol> target`,
      candidates: exact.map((m) => ({
        file: findRelPath(m.file, canonWs),
        line: m.line,
        character: 0,
        label: m.target,
        kind: m.kind,
      })),
      ...withWarnings,
    };
  }

  // Fallback for qualified `Container::member` / `Container.member` targets
  // whose member (e.g. a Rust/Go struct field or unindexed method) is not
  // emitted directly by the language server's `workspace/symbol` index.
  const term = extractFindQueryTerm(rawBareSymbol);
  if (term.isQualified && term.containers.length > 0) {
    const containerQuery = term.containers.join(".");
    let containerCands = await queryWorkspaceSymbolsFor(readyTargets, canonWs, containerQuery, {
      ...(filterLanguageId !== undefined ? { filterLanguageId } : {}),
    });
    if (containerCands.length === 0 && term.containers.length > 1) {
      containerCands = await queryWorkspaceSymbolsFor(
        readyTargets,
        canonWs,
        term.containers[term.containers.length - 1],
        {
          ...(filterLanguageId !== undefined ? { filterLanguageId } : {}),
        },
      );
    }
    const exactContainers = selectExactBareCandidates(containerCands);
    if (exactContainers.length > 0) {
      return resolveAcrossCandidateFiles(exactContainers);
    }
  }

  return { status: "not-found", message: `no workspace symbol matching '${rawBareSymbol}'`, ...withWarnings };
}

async function dispatch(request: DaemonRequest): Promise<unknown> {
  const params = (request.params ?? {}) as Record<string, unknown>;
  switch (request.method) {
    case "ping":
      return { pong: true, pid: process.pid, uptimeMs: Date.now() - startedAt, version: C80_VERSION };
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
    case "stop": {
      const ifVersionNot = typeof params.ifVersionNot === "string" ? params.ifVersionNot : undefined;
      const expectedPid =
        typeof params.expectedPid === "number" && Number.isInteger(params.expectedPid) ? params.expectedPid : undefined;
      if (ifVersionNot !== undefined && ifVersionNot === C80_VERSION) {
        return { stopped: false, reason: "version-matches", pid: process.pid, version: C80_VERSION };
      }
      if (expectedPid !== undefined && expectedPid !== process.pid) {
        return { stopped: false, reason: "pid-mismatch", pid: process.pid, version: C80_VERSION };
      }
      return { stopped: true, pid: process.pid, version: C80_VERSION };
    }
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
        typeof params.targetFile === "string"
          ? canonicalRoot(path.isAbsolute(params.targetFile) ? params.targetFile : path.resolve(repoRoot, params.targetFile))
          : undefined;
      let targetFileIsRegular = false;
      if (targetFile !== undefined) {
        try {
          targetFileIsRegular = fs.statSync(targetFile).isFile();
        } catch {
          targetFileIsRegular = false;
        }
      }
      const targetUri = targetFile !== undefined && targetFileIsRegular ? pathToFileURL(targetFile).href : undefined;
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
      const shapeWorkspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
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
              workspaceRoot: shapeWorkspaceRoot,
              ...(params.docs === true ? { docs: true } : {}),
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
      const rawTargetFiles = Array.isArray(params.targetFiles) ? params.targetFiles : undefined;
      const itemTargetFiles: Array<string | undefined> = typeNames.map((_, idx) => {
        const entry = rawTargetFiles?.[idx];
        if (typeof entry === "string" && entry.length > 0) {
          return canonicalRoot(path.isAbsolute(entry) ? entry : path.resolve(repoRoot, entry));
        }
        return targetFile;
      });
      const targetUrisToOpen: string[] = [];
      for (const tf of itemTargetFiles) {
        if (tf === undefined) continue;
        try {
          if (fs.statSync(tf).isFile()) {
            targetUrisToOpen.push(pathToFileURL(tf).href);
          }
        } catch {
          // ignore unreadable/missing paths during sync
        }
      }
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const budgetSpecified = params.budgetSpecified !== false;
      const rawBudget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_SHAPE_BATCH_BUDGET;
      const batchBudget = budgetSpecified ? rawBudget : DEFAULT_SHAPE_BATCH_BUDGET;
      const maxBatchBytes = !budgetSpecified ? SHAPE_SHELL_SAFE_BYTES : batchBudget > 0 ? batchBudget * 4 : 0;
      if (targetUrisToOpen.length > 0) {
        await ensureOpenAndSync(projectRoot, languageId, targetUrisToOpen);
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
            const itemTargetFile = itemTargetFiles[i];
            try {
              const outcome = await handle.shape(
                {
                  typeName,
                  languageId,
                  budget: itemBudget,
                  ...(maxBatchBytes > 0 ? { batchSlot: true } : {}),
                  ...(seenTransitive.size > 0 ? { seenTransitive: [...seenTransitive] } : {}),
                  ...(itemTargetFile !== undefined ? { targetFile: itemTargetFile } : {}),
                  projectRoot,
                  workspaceRoot,
                  ...(params.docs === true ? { docs: true } : {}),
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
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      let projectRoot = resolveProjectRootParam(params.projectRoot) ?? "";
      let languageId = typeof params.languageId === "string" ? params.languageId : "";
      let file = "";
      let targetSpec: CallableSpec | undefined;
      let bareWarnings: string[] = [];

      if (typeof params.bareSymbol === "string" && params.bareSymbol.trim().length > 0) {
        const bareLang = languageId.length > 0 ? languageId : undefined;
        const resolved = await resolveBareTargetInDaemon(
          params,
          params.bareSymbol.trim(),
          workspaceRoot,
          bareLang,
          undefined,
          false,
          params.noTests === true,
        );
        if (resolved.status === "warming") {
          return { warming: true, languageId: resolved.languageId, projectRoot: resolved.projectRoot };
        }
        if (resolved.status === "error") {
          const err = new Error(resolved.message) as Error & { code?: string };
          if (resolved.errorCode !== undefined) err.code = resolved.errorCode;
          throw err;
        }
        if (resolved.status !== "ok") {
          return resolved;
        }
        file = resolved.file;
        languageId = resolved.languageId;
        projectRoot = resolved.projectRoot;
        targetSpec = resolved.spec;
        bareWarnings = resolved.warnings ?? [];
      } else {
        const rawFile = typeof params.file === "string" ? params.file : "";
        file =
          rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
        const rawTarget = params.target as Partial<CallableSpec> | undefined;
        const validTarget =
          rawTarget !== undefined &&
          ((rawTarget.kind === "symbol" && typeof rawTarget.symbolSpec === "string" && rawTarget.symbolSpec.length > 0) ||
            (rawTarget.kind === "line" && typeof rawTarget.line === "number" && Number.isInteger(rawTarget.line) && rawTarget.line >= 1));
        if (projectRoot === "" || languageId === "" || file === "" || !validTarget) {
          throw new Error("callers needs projectRoot, languageId, file, and a valid target");
        }
        targetSpec = rawTarget as CallableSpec;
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
      const callersOutcome = await pool.withRead(projectRoot, languageId, async (handle) => {
        if (handle.callers === undefined) {
          throw new Error(`no callers pipeline for ${languageId}`);
        }
        return await handle.callers({
          file,
          languageId,
          projectRoot,
          workspaceRoot,
          target: targetSpec!,
          usages: params.usages === true,
          ...(callersContext !== undefined ? { context: callersContext } : {}),
          reach: params.reach === true,
          noTests: params.noTests === true,
          maxCallers:
            typeof params.maxCallers === "number" && Number.isInteger(params.maxCallers) && params.maxCallers >= 1
              ? params.maxCallers
              : DEFAULT_MAX_CALLERS,
          budget:
            typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
              ? params.budget
              : DEFAULT_CALLERS_BUDGET,
          ...(languageId === "rust"
            ? {
                ensureOpen: async (targetPath: string) => {
                  await handle.ensureOpen(pathToFileURL(targetPath).href);
                },
              }
            : {}),
        });
      });
      return bareWarnings.length > 0 ? { ...callersOutcome, warnings: bareWarnings } : callersOutcome;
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
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_CALLERS_BUDGET;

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
      const barePrepCache = new Map<string, PreparedFindCacheEntry>();
      const bareWarningSet = new Set<string>();

      for (let i = 0; i < rawItems.length; i++) {
        const entry = (rawItems[i] ?? {}) as Record<string, unknown>;
        const targetRaw = typeof entry.targetRaw === "string" ? entry.targetRaw : "";
        if (typeof entry.bareSymbol === "string" && entry.bareSymbol.trim().length > 0) {
          const entryLang =
            typeof entry.languageId === "string" && entry.languageId.length > 0 ? entry.languageId : undefined;
          const resolved = await resolveBareTargetInDaemon(
            params,
            entry.bareSymbol.trim(),
            workspaceRoot,
            entryLang,
            barePrepCache,
            false,
            noTests,
          );
          if ("warnings" in resolved && Array.isArray(resolved.warnings)) {
            for (const w of resolved.warnings) {
              bareWarningSet.add(w);
            }
          }
          if (resolved.status !== "ok") {
            const { warnings: _ignored, ...rest } = resolved as Exclude<BareTargetResolution, { status: "ok" }> & {
              warnings?: string[];
            };
            results[i] = { target: targetRaw, ...rest };
            continue;
          }
          const key = `${resolved.languageId}\u0000${resolved.projectRoot}`;
          let group = groups.get(key);
          if (group === undefined) {
            group = [];
            groups.set(key, group);
          }
          group.push({
            index: i,
            targetRaw,
            file: resolved.file,
            uri: pathToFileURL(resolved.file).href,
            languageId: resolved.languageId,
            projectRoot: resolved.projectRoot,
            spec: resolved.spec,
          });
          continue;
        }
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
        let stat: fs.Stats | undefined;
        try {
          stat = fs.statSync(file);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") {
            results[i] = { target: targetRaw, status: "error", message: `read failed (${code ?? "IO"}): ${rawPath}` };
            continue;
          }
          stat = undefined;
        }
        if (stat === undefined || !stat.isFile()) {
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
                  budget,
                  ...(item.languageId === "rust"
                    ? {
                        ensureOpen: async (targetPath: string) => {
                          await handle.ensureOpen(pathToFileURL(targetPath).href);
                        },
                      }
                    : {}),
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

      return {
        items: results,
        ...(bareWarningSet.size > 0 ? { warnings: [...bareWarningSet] } : {}),
      };
    }
    case "refs": {
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      let file = "";
      let languageId = typeof params.languageId === "string" ? params.languageId : "";
      let projectRoot = resolveProjectRootParam(params.projectRoot) ?? "";
      let targetSpec: CallableSpec | undefined;
      let bareWarnings: string[] = [];

      if (typeof params.bareSymbol === "string" && params.bareSymbol.trim().length > 0) {
        const bareLang = languageId.length > 0 ? languageId : undefined;
        const resolved = await resolveBareTargetInDaemon(
          params,
          params.bareSymbol.trim(),
          workspaceRoot,
          bareLang,
          undefined,
          false,
          params.noTests === true,
        );
        if (resolved.status === "warming") {
          return { warming: true, languageId: resolved.languageId, projectRoot: resolved.projectRoot };
        }
        if (resolved.status === "error") {
          const err = new Error(resolved.message) as Error & { code?: string };
          if (resolved.errorCode !== undefined) err.code = resolved.errorCode;
          throw err;
        }
        if (resolved.status !== "ok") {
          return resolved;
        }
        file = resolved.file;
        languageId = resolved.languageId;
        projectRoot = resolved.projectRoot;
        targetSpec = resolved.spec;
        bareWarnings = resolved.warnings ?? [];
      } else {
        const rawFile = typeof params.file === "string" ? params.file : "";
        file =
          rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
        languageId =
          languageId.length > 0 ? languageId : file !== "" ? (languageForFile(file) ?? "") : "";
        projectRoot =
          projectRoot !== ""
            ? projectRoot
            : file !== "" && languageId !== ""
              ? canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot)
              : "";
        if (projectRoot === "" || languageId === "" || file === "" || !isValidCallableSpec(params.target)) {
          throw new Error("refs needs projectRoot, languageId, file, and a valid target");
        }
        targetSpec = params.target as CallableSpec;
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
      const refsOutcome = await pool.withRead(projectRoot, languageId, async (handle) => {
        if (handle.refs === undefined) {
          throw new Error(`no refs pipeline for ${languageId}`);
        }
        return await handle.refs({
          file,
          languageId,
          projectRoot,
          workspaceRoot,
          target: targetSpec!,
          noTests: params.noTests === true,
          noDef: params.noDef === true,
          context: refsContext,
          maxRefs,
          budget,
          ...(languageId === "rust"
            ? {
                ensureOpen: async (targetPath: string) => {
                  await handle.ensureOpen(pathToFileURL(targetPath).href);
                },
              }
            : {}),
        });
      });
      return bareWarnings.length > 0 ? { ...refsOutcome, warnings: bareWarnings } : refsOutcome;
    }
    case "refsBatch": {
      const rawItems = Array.isArray(params.items) ? params.items : [];
      if (rawItems.length === 0) {
        throw new Error("refsBatch needs non-empty items");
      }
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const noTests = params.noTests === true;
      const noDef = params.noDef === true;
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
      const barePrepCache = new Map<string, PreparedFindCacheEntry>();
      const bareWarningSet = new Set<string>();

      for (let i = 0; i < rawItems.length; i++) {
        const entry = (rawItems[i] ?? {}) as Record<string, unknown>;
        const targetRaw = typeof entry.targetRaw === "string" ? entry.targetRaw : "";
        if (typeof entry.bareSymbol === "string" && entry.bareSymbol.trim().length > 0) {
          const entryLang =
            typeof entry.languageId === "string" && entry.languageId.length > 0 ? entry.languageId : undefined;
          const resolved = await resolveBareTargetInDaemon(
            params,
            entry.bareSymbol.trim(),
            workspaceRoot,
            entryLang,
            barePrepCache,
            false,
            noTests,
          );
          if ("warnings" in resolved && Array.isArray(resolved.warnings)) {
            for (const w of resolved.warnings) {
              bareWarningSet.add(w);
            }
          }
          if (resolved.status !== "ok") {
            const { warnings: _ignored, ...rest } = resolved as Exclude<BareTargetResolution, { status: "ok" }> & {
              warnings?: string[];
            };
            results[i] = { target: targetRaw, ...rest };
            continue;
          }
          const key = `${resolved.languageId}\u0000${resolved.projectRoot}`;
          let group = groups.get(key);
          if (group === undefined) {
            group = [];
            groups.set(key, group);
          }
          group.push({
            index: i,
            targetRaw,
            file: resolved.file,
            uri: pathToFileURL(resolved.file).href,
            languageId: resolved.languageId,
            projectRoot: resolved.projectRoot,
            spec: resolved.spec,
          });
          continue;
        }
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
        let stat: fs.Stats | undefined;
        try {
          stat = fs.statSync(file);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") {
            results[i] = { target: targetRaw, status: "error", message: `read failed (${code ?? "IO"}): ${rawPath}` };
            continue;
          }
          stat = undefined;
        }
        if (stat === undefined || !stat.isFile()) {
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
                  noDef,
                  context: refsContext,
                  maxRefs,
                  budget,
                  ...(item.languageId === "rust"
                    ? {
                        ensureOpen: async (targetPath: string) => {
                          await handle.ensureOpen(pathToFileURL(targetPath).href);
                        },
                      }
                    : {}),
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

      return {
        items: results,
        ...(bareWarningSet.size > 0 ? { warnings: [...bareWarningSet] } : {}),
      };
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
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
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
      const match =
        typeof params.match === "string" && params.match.length > 0 ? params.match : undefined;
      const kinds = Array.isArray(params.kinds)
        ? params.kinds.filter((k): k is OutlineSymbolKind => typeof k === "string" && k.length > 0)
        : undefined;
      return await pool.withRead(projectRoot, languageId, async (handle) =>
        outlineWithExtractor(handle, {
          file,
          languageId,
          exportedOnly,
          depth,
          budget,
          budgetSpecified,
          depthSpecified,
          ...(params.noDoc === true ? { noDoc: true } : {}),
          ...(params.comments === true ? { comments: true } : {}),
          workspaceRoot,
          ...(match !== undefined ? { match } : {}),
          ...(kinds !== undefined && kinds.length > 0 ? { kinds } : {}),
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
      const match =
        typeof params.match === "string" && params.match.length > 0 ? params.match : undefined;
      const kinds = Array.isArray(params.kinds)
        ? params.kinds.filter((k): k is OutlineSymbolKind => typeof k === "string" && k.length > 0)
        : undefined;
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
                  depthSpecified,
                  ...(params.noDoc === true ? { noDoc: true } : {}),
                  ...(params.comments === true ? { comments: true } : {}),
                  workspaceRoot,
                  budget: 0,
                  ...(match !== undefined ? { match } : {}),
                  ...(kinds !== undefined && kinds.length > 0 ? { kinds } : {}),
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
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      let file = "";
      let languageId = typeof params.languageId === "string" ? params.languageId : "";
      let projectRoot = resolveProjectRootParam(params.projectRoot) ?? "";
      let targetSpec: CallableSpec | undefined;
      let bareWarnings: string[] = [];

      if (typeof params.bareSymbol === "string" && params.bareSymbol.trim().length > 0) {
        const bareLang = languageId.length > 0 ? languageId : undefined;
        const resolved = await resolveBareTargetInDaemon(
          params,
          params.bareSymbol.trim(),
          workspaceRoot,
          bareLang,
          undefined,
          true,
        );
        if (resolved.status === "warming") {
          return { warming: true, languageId: resolved.languageId, projectRoot: resolved.projectRoot };
        }
        if (resolved.status === "error") {
          const err = new Error(resolved.message) as Error & { code?: string };
          if (resolved.errorCode !== undefined) err.code = resolved.errorCode;
          throw err;
        }
        if (resolved.status !== "ok") {
          return resolved;
        }
        file = resolved.file;
        languageId = resolved.languageId;
        projectRoot = resolved.projectRoot;
        targetSpec = resolved.spec;
        bareWarnings = resolved.warnings ?? [];
      } else {
        const rawFile = typeof params.file === "string" ? params.file : "";
        file =
          rawFile !== "" ? canonicalRoot(path.isAbsolute(rawFile) ? rawFile : path.resolve(repoRoot, rawFile)) : "";
        languageId =
          languageId.length > 0 ? languageId : file !== "" ? (languageForFile(file) ?? "") : "";
        projectRoot =
          projectRoot !== ""
            ? projectRoot
            : file !== "" && languageId !== ""
              ? canonicalRoot(projectRootForFile(file, languageId) ?? repoRoot)
              : "";
        if (projectRoot === "" || languageId === "" || file === "" || !isValidCallableSpec(params.target)) {
          throw new Error("body needs projectRoot, languageId, file, and a valid target");
        }
        targetSpec = params.target as CallableSpec;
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
      const raw = params.raw === true;
      const bodyOutcome = await pool.withRead(projectRoot, languageId, async (handle) =>
        bodyWithExtractor(handle, {
          file,
          languageId,
          target: targetSpec!,
          noDoc,
          maxLines,
          context,
          withImports,
          budget,
          workspaceRoot,
          raw,
        }),
      );
      return bareWarnings.length > 0 ? { ...bodyOutcome, warnings: bareWarnings } : bodyOutcome;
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
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const barePrepCache = new Map<string, PreparedFindCacheEntry>();
      const bareWarningSet = new Set<string>();

      for (let i = 0; i < rawItems.length; i++) {
        const entry = (rawItems[i] ?? {}) as Record<string, unknown>;
        const targetRaw = typeof entry.targetRaw === "string" ? entry.targetRaw : "";
        if (typeof entry.bareSymbol === "string" && entry.bareSymbol.trim().length > 0) {
          const entryLang =
            typeof entry.languageId === "string" && entry.languageId.length > 0 ? entry.languageId : undefined;
          const resolved = await resolveBareTargetInDaemon(
            params,
            entry.bareSymbol.trim(),
            workspaceRoot,
            entryLang,
            barePrepCache,
            true,
          );
          if ("warnings" in resolved && Array.isArray(resolved.warnings)) {
            for (const w of resolved.warnings) {
              bareWarningSet.add(w);
            }
          }
          if (resolved.status !== "ok") {
            const { warnings: _ignored, ...rest } = resolved as Exclude<BareTargetResolution, { status: "ok" }> & {
              warnings?: string[];
            };
            results[i] = { target: targetRaw, ...rest };
            continue;
          }
          const key = `${resolved.languageId}\u0000${resolved.projectRoot}`;
          let group = groups.get(key);
          if (group === undefined) {
            group = [];
            groups.set(key, group);
          }
          group.push({
            index: i,
            targetRaw,
            file: resolved.file,
            uri: pathToFileURL(resolved.file).href,
            languageId: resolved.languageId,
            projectRoot: resolved.projectRoot,
            spec: resolved.spec,
          });
          continue;
        }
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
        let stat: fs.Stats | undefined;
        try {
          stat = fs.statSync(file);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") {
            results[i] = { target: targetRaw, status: "error", message: `read failed (${code ?? "IO"}): ${rawPath}` };
            continue;
          }
          stat = undefined;
        }
        if (stat === undefined || !stat.isFile()) {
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
                  budget: 0,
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

      return {
        items: results,
        ...(bareWarningSet.size > 0 ? { warnings: [...bareWarningSet] } : {}),
      };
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
      const noTests = params.noTests === true;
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
    case "find": {
      const query = typeof params.query === "string" ? params.query.trim() : "";
      if (query.length === 0) {
        throw new Error("find needs a non-empty query");
      }
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const explicitLang =
        typeof params.languageId === "string" && params.languageId.trim().length > 0
          ? params.languageId.trim()
          : undefined;
      const fileFilter =
        typeof params.fileFilter === "string" && params.fileFilter.trim().length > 0
          ? params.fileFilter.trim()
          : undefined;
      const kindFilter = Array.isArray(params.kindFilter)
        ? new Set(params.kindFilter.filter((k): k is OutlineSymbolKind => typeof k === "string"))
        : undefined;
      const maxResults =
        typeof params.maxResults === "number" && Number.isInteger(params.maxResults) && params.maxResults >= 1
          ? params.maxResults
          : DEFAULT_FIND_MAX_RESULTS;
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_FIND_BUDGET;

      const resolvedTargets = resolveFindTargets(workspaceRoot, explicitLang, fileFilter);
      if (!resolvedTargets.ok) {
        return { status: "unsupported-language", message: resolvedTargets.message };
      }
      if (resolvedTargets.targets.length === 0) {
        return {
          status: "not-found",
          message: `no ${explicitLang ?? "workspace"} project found for find query '${query}'`,
          warnings: [],
        };
      }
      const prepared = await prepareFindExtractors(params, resolvedTargets.targets);
      if (prepared.status === "warming") {
        return { warming: true, languageId: prepared.languageId, projectRoot: prepared.projectRoot };
      }
      if (prepared.status === "error") {
        const err = new Error(prepared.message) as Error & { code?: string };
        if (prepared.errorCode !== undefined) err.code = prepared.errorCode;
        throw err;
      }

      const ranked = await queryWorkspaceSymbolsFor(prepared.targets, workspaceRoot, query, {
        ...(resolvedTargets.filterLanguageId !== undefined
          ? { filterLanguageId: resolvedTargets.filterLanguageId }
          : {}),
        ...(kindFilter !== undefined && kindFilter.size > 0 ? { kindFilter } : {}),
        ...(fileFilter !== undefined ? { fileFilter } : {}),
      });
      if (ranked.length === 0) {
        return {
          status: "not-found",
          message: `no workspace symbol matching '${query}'`,
          warnings: prepared.warnings,
        };
      }
      const entries = ranked.map((r) => r.entry);
      const languageId = resolveFindResultLanguageId(
        entries,
        resolvedTargets.filterLanguageId,
        prepared.targets.length,
      );
      const result = applyFindBudget({
        query,
        languageId,
        allMatches: entries,
        maxResults,
        budget,
        workspaceRoot,
      });
      return { status: "ok", result, warnings: prepared.warnings };
    }
    case "findBatch": {
      const rawQueries = Array.isArray(params.queries) ? params.queries : [];
      const queries = rawQueries.filter((q): q is string => typeof q === "string" && q.trim().length > 0);
      if (queries.length === 0) {
        throw new Error("findBatch needs non-empty queries");
      }
      const workspaceRoot = resolveProjectRootParam(params.workspaceRoot) ?? repoRoot;
      const explicitLang =
        typeof params.languageId === "string" && params.languageId.trim().length > 0
          ? params.languageId.trim()
          : undefined;
      const fileFilter =
        typeof params.fileFilter === "string" && params.fileFilter.trim().length > 0
          ? params.fileFilter.trim()
          : undefined;
      const kindFilter = Array.isArray(params.kindFilter)
        ? new Set(params.kindFilter.filter((k): k is OutlineSymbolKind => typeof k === "string"))
        : undefined;
      const maxResults =
        typeof params.maxResults === "number" && Number.isInteger(params.maxResults) && params.maxResults >= 1
          ? params.maxResults
          : DEFAULT_FIND_MAX_RESULTS;
      const budget =
        typeof params.budget === "number" && Number.isInteger(params.budget) && params.budget >= 0
          ? params.budget
          : DEFAULT_FIND_BUDGET;

      const resolvedTargets = resolveFindTargets(workspaceRoot, explicitLang, fileFilter);
      if (!resolvedTargets.ok) {
        return { status: "unsupported-language", message: resolvedTargets.message };
      }
      if (resolvedTargets.targets.length === 0) {
        const rawItems: BatchFindItem[] = queries.map((q) => ({
          query: q,
          ok: false,
          error: {
            code: "not-found" as const,
            message: `no ${explicitLang ?? "workspace"} project found for find query '${q}'`,
          },
        }));
        const budgeted = applyBatchFindBudget({
          items: rawItems,
          maxResults,
          budget,
          workspaceRoot,
        });
        return {
          status: "ok",
          items: budgeted.items,
          anyOk: budgeted.anyOk,
          ...(budgeted.truncated ? { truncated: true } : {}),
          ...(budgeted.omittedCount > 0 ? { omittedCount: budgeted.omittedCount } : {}),
          warnings: [],
        };
      }
      const prepared = await prepareFindExtractors(params, resolvedTargets.targets);
      if (prepared.status === "warming") {
        return { warming: true, languageId: prepared.languageId, projectRoot: prepared.projectRoot };
      }
      if (prepared.status === "error") {
        const err = new Error(prepared.message) as Error & { code?: string };
        if (prepared.errorCode !== undefined) err.code = prepared.errorCode;
        throw err;
      }

      const rawItems: BatchFindItem[] = [];
      for (const q of queries) {
        const ranked = await queryWorkspaceSymbolsFor(prepared.targets, workspaceRoot, q, {
          ...(resolvedTargets.filterLanguageId !== undefined
            ? { filterLanguageId: resolvedTargets.filterLanguageId }
            : {}),
          ...(kindFilter !== undefined && kindFilter.size > 0 ? { kindFilter } : {}),
          ...(fileFilter !== undefined ? { fileFilter } : {}),
        });
        if (ranked.length === 0) {
          rawItems.push({
            query: q,
            ok: false,
            error: { code: "not-found", message: `no workspace symbol matching '${q}'` },
          });
        } else {
          const entries = ranked.map((r) => r.entry);
          const languageId = resolveFindResultLanguageId(
            entries,
            resolvedTargets.filterLanguageId,
            prepared.targets.length,
          );
          rawItems.push({
            query: q,
            ok: true,
            result: {
              query: q,
              languageId,
              matches: entries,
              totalMatches: entries.length,
              shownMatches: entries.length,
              truncated: false,
            },
          });
        }
      }

      const budgeted = applyBatchFindBudget({
        items: rawItems,
        maxResults,
        budget,
        workspaceRoot,
      });
      return {
        status: "ok",
        items: budgeted.items,
        anyOk: budgeted.anyOk,
        ...(budgeted.truncated ? { truncated: true } : {}),
        ...(budgeted.omittedCount > 0 ? { omittedCount: budgeted.omittedCount } : {}),
        warnings: prepared.warnings,
      };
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
        if (
          request.method === "stop" &&
          result !== null &&
          typeof result === "object" &&
          (result as { stopped?: unknown }).stopped === true
        ) {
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
