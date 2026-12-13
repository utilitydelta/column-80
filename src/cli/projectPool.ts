/**
 * The warm-extractor pool. Keyed by `(languageProjectRoot, languageId)` — a
 * monorepo repository root can hold several languages and several projects per
 * language, and each gets its own server. The repository is only the socket
 * key (`paths.repoKey`), never the extractor key.
 *
 * Two lock layers:
 *  - a per-extractor RW lock: shared across read queries, exclusive while
 *    disk sync mutates the overlay/handles;
 *  - a per-project-root build mutex: serializes compiler runs without blocking
 *    LSP reads on another project.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { RaLspExtractor } from "../core/raLspClient";
import { GoLspExtractor } from "../core/goLspExtractor";
import { PyLspExtractor } from "../core/pyLspExtractor";
import { CsLspExtractor } from "../core/csLspExtractor";
import { invalidateCoverageCache } from "../core/compilerOracle";
import type {
  CallHierarchyCapable,
  CallHierarchyIncomingCall,
  CallHierarchyItem,
} from "../core/callHierarchyLsp";
import {
  toReferenceLocations,
  type DefinitionLocation,
  type QualifyEdit,
  type SourceCursor,
  type SurfaceExtractor,
} from "../core/extraction";
import type { ExtractorState, ExtractorStatus } from "./protocol";
import { TsWorkerClient } from "./tsWorkerClient";
import { tsconfigReferencesLeaf } from "./tsConfigRefs";
import {
  discoverCSharpWorkspace,
  discoverCSharpWorkspaceUpward,
  hasCSharpManifestInDir,
  hasCSharpPackageReferences,
  resolveRoslynServer,
} from "./roslynDiscovery";
import { canonicalRoot, runtimeDir } from "./paths";
import type { ShapeOutcomeData, ShapeParams } from "./shapeCore";
import { shapeWithExtractor } from "./shapeCore";
import { callersWithExtractor, type CallersOutcomeData, type CallersParams } from "./callersCore";
import { refsWithExtractor, type RefsExtractor, type RefsOutcomeData, type RefsParams } from "./refsCore";
import {
  canonicalCursorKey,
  disambiguateCandidatesByFile,
  findDocumentSymbolTypeKind,
  lspTypeKindToOutlineKind,
  resolveCSharpTypeByName,
  resolveGoTypeByName,
  resolveRustTypeByName,
  type OutlineSymbolKind,
  type WorkspaceSymbolCapable,
} from "./addressing";
import { remediateWithExtractor, type RemediateParams, type RemediateReply } from "./remediateCore";

export type LanguageId = "rust" | "typescript" | "javascript" | "go" | "python" | "csharp";

/** The common surface every warm extractor exposes to the daemon. */
export interface WarmExtractor {
  readonly languageId: LanguageId;
  readonly projectRoot: string;
  /** False when the backing worker/server died and this handle must be
   *  replaced rather than reused. Absent means always healthy. */
  healthy?(): boolean;
  /** Resolves when the server has finished its initial indexing, where the
   *  transport has a meaningful readiness signal. Absent means start() already
   *  primed it (the TypeScript worker). */
  whenReady?(): Promise<void>;
  trackedUris(): Promise<string[]>;
  ensureOpen(uri: string, text?: string): Promise<void>;
  applyEdit(uri: string, text: string): Promise<void>;
  closeDocument(uri: string): Promise<void>;
  notifyWatchedFiles?(changes: Array<{ uri: string; type: 1 | 2 | 3 }>): Promise<void>;
  invalidateDiskVersions?(): Promise<void>;
  documentSymbols(uri: string): Promise<unknown>;
  workspaceSymbols?(query: string): Promise<unknown>;
  definition?(cursor: SourceCursor): Promise<DefinitionLocation | undefined>;
  resolveType(name: string): Promise<SourceCursor | undefined>;
  supportsCallHierarchy?(): boolean;
  prepareCallHierarchy?(cursor: SourceCursor): Promise<CallHierarchyItem[]>;
  incomingCalls?(item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]>;
  /** Bounded shape by type name, call hierarchy callers, compiler-directed
   *  remediation surface, and deterministic import fix at a diagnostic cursor. */
  shape?(params: ShapeParams, onUnopenedWorkspaceUri?: (uri: string) => void): Promise<ShapeOutcomeData>;
  callers?(params: CallersParams): Promise<CallersOutcomeData>;
  refs?(params: RefsParams): Promise<RefsOutcomeData>;
  remediate?(params: RemediateParams): Promise<RemediateReply>;
  qualifyImport?(cursor: SourceCursor): Promise<QualifyEdit | undefined>;
  dispose(): Promise<void>;
}

class RWLock {
  private readers = 0;
  private writer = false;
  private readonly queue: Array<{ write: boolean; resolve: () => void }> = [];

  acquireRead(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => resolve(() => this.releaseRead());
      if (!this.writer && this.queue.length === 0) {
        this.readers += 1;
        grant();
        return;
      }
      this.queue.push({ write: false, resolve: grant });
    });
  }

  acquireWrite(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => resolve(() => this.releaseWrite());
      if (!this.writer && this.readers === 0) {
        this.writer = true;
        grant();
        return;
      }
      this.queue.push({ write: true, resolve: grant });
    });
  }

  private releaseRead(): void {
    this.readers -= 1;
    this.pump();
  }

  private releaseWrite(): void {
    this.writer = false;
    this.pump();
  }

  private pump(): void {
    const next = this.queue[0];
    if (next === undefined) {
      return;
    }
    if (next.write) {
      if (this.writer || this.readers > 0) {
        return;
      }
      this.queue.shift();
      this.writer = true;
      next.resolve();
      return;
    }
    if (this.writer) {
      return;
    }
    // Start every consecutive reader.
    while (this.queue[0] !== undefined && !this.queue[0].write) {
      const reader = this.queue.shift() as { resolve: () => void };
      this.readers += 1;
      reader.resolve();
    }
  }
}

class Mutex {
  private locked = false;
  private readonly queue: Array<() => void> = [];

  acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => resolve(() => this.release());
      if (!this.locked) {
        this.locked = true;
        grant();
        return;
      }
      this.queue.push(grant);
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next !== undefined) {
      next();
      return;
    }
    this.locked = false;
  }
}

function canonicalizeFileUri(uri: string): string {
  if (!uri.startsWith("file:")) {
    return uri;
  }
  try {
    return pathToFileURL(canonicalRoot(fileURLToPath(uri))).href;
  } catch {
    return uri;
  }
}

function workspaceCSharpUri(uri: string, projectRoot: string): string | undefined {
  if (!uri.startsWith("file:")) {
    return undefined;
  }
  let fsPath: string;
  try {
    fsPath = canonicalRoot(fileURLToPath(uri));
  } catch {
    return undefined;
  }
  if (!fsPath.toLowerCase().endsWith(".cs")) {
    return undefined;
  }
  const root = canonicalRoot(projectRoot);
  const rel = path.relative(root, fsPath);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
    return undefined;
  }
  try {
    if (!fs.statSync(fsPath).isFile()) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return pathToFileURL(fsPath).href;
}

/** Adapter for the stdio transports whose document methods are synchronous. */
class StdioHandle implements WarmExtractor {
  readonly languageId: LanguageId;
  readonly projectRoot: string;
  private readonly ex: SurfaceExtractor &
    CallHierarchyCapable &
    Partial<WorkspaceSymbolCapable> & {
      whenReady(timeoutMs?: number): Promise<void>;
      isAlive(): boolean;
      trackedUris(): string[];
      ensureOpen(uri: string, text?: string): void;
      applyEdit(uri: string, text: string): void;
      closeDocument(uri: string): void;
      notifyWatchedFiles?(changes: Array<{ uri: string; type: 1 | 2 | 3 }>): void;
      notifyWatchedFilesAndSettle?(changes: Array<{ uri: string; type: 1 | 2 | 3 }>): Promise<void>;
      documentSymbols(uri: string): Promise<unknown>;
      resolveTypeCursorByName?(name: string): Promise<SourceCursor | undefined>;
      resolveTypeCandidatesByName?(name: string): Promise<SourceCursor[]>;
      qualifyImport?(cursor: SourceCursor): Promise<QualifyEdit | undefined>;
      dispose(): void;
    };

  constructor(languageId: LanguageId, projectRoot: string, ex: StdioHandle["ex"]) {
    this.languageId = languageId;
    this.projectRoot = projectRoot;
    this.ex = ex;
  }

  async whenReady(): Promise<void> {
    await this.ex.whenReady();
  }
  healthy(): boolean {
    return this.ex.isAlive();
  }
  async trackedUris(): Promise<string[]> {
    return this.ex.trackedUris();
  }
  async ensureOpen(uri: string, text?: string): Promise<void> {
    this.ex.ensureOpen(uri, text);
  }
  async applyEdit(uri: string, text: string): Promise<void> {
    this.ex.applyEdit(uri, text);
  }
  async closeDocument(uri: string): Promise<void> {
    this.ex.closeDocument(uri);
  }
  async notifyWatchedFiles(changes: Array<{ uri: string; type: 1 | 2 | 3 }>): Promise<void> {
    if (changes.length === 0) {
      return;
    }
    if (typeof this.ex.notifyWatchedFilesAndSettle === "function") {
      await this.ex.notifyWatchedFilesAndSettle(changes);
      return;
    }
    if (typeof this.ex.notifyWatchedFiles === "function") {
      this.ex.notifyWatchedFiles(changes);
    }
  }
  async documentSymbols(uri: string): Promise<unknown> {
    return await this.ex.documentSymbols(uri);
  }
  async workspaceSymbols(query: string): Promise<unknown> {
    if (typeof this.ex.workspaceSymbols !== "function") {
      return [];
    }
    return await this.ex.workspaceSymbols(query);
  }
  async definition(cursor: SourceCursor): Promise<DefinitionLocation | undefined> {
    return await this.ex.definition(cursor);
  }
  async resolveType(name: string): Promise<SourceCursor | undefined> {
    if (this.languageId === "rust" && typeof this.ex.workspaceSymbols === "function") {
      const resolved = await resolveRustTypeByName(this.ex as WorkspaceSymbolCapable, name);
      return resolved.status === "ok" ? resolved.cursor : undefined;
    }
    if (this.languageId === "go" && typeof this.ex.workspaceSymbols === "function") {
      const resolved = await resolveGoTypeByName(this.ex as WorkspaceSymbolCapable, name, undefined, this.projectRoot);
      return resolved.status === "ok" ? resolved.cursor : undefined;
    }
    if (this.languageId === "csharp" && typeof this.ex.workspaceSymbols === "function") {
      const resolved = await resolveCSharpTypeByName(
        this.ex as WorkspaceSymbolCapable,
        name,
        undefined,
        this.projectRoot,
      );
      return resolved.status === "ok" ? resolved.cursor : undefined;
    }
    if (this.ex.resolveTypeCursorByName === undefined) {
      return undefined;
    }
    return await this.ex.resolveTypeCursorByName(name);
  }
  async shape(params: ShapeParams, onUnopenedWorkspaceUri?: (uri: string) => void): Promise<ShapeOutcomeData> {
    const effectiveProjectRoot = params.projectRoot ?? this.projectRoot;
    let customResolve: ((name: string) => Promise<ReturnType<typeof disambiguateCandidatesByFile>>) | undefined;
    if (this.languageId === "rust" && typeof this.ex.workspaceSymbols === "function") {
      customResolve = (name: string) => resolveRustTypeByName(this.ex as WorkspaceSymbolCapable, name, params.targetFile);
    } else if (this.languageId === "go" && typeof this.ex.workspaceSymbols === "function") {
      customResolve = (name: string) =>
        resolveGoTypeByName(this.ex as WorkspaceSymbolCapable, name, params.targetFile, effectiveProjectRoot);
    } else if (this.languageId === "csharp" && typeof this.ex.workspaceSymbols === "function") {
      customResolve = (name: string) =>
        resolveCSharpTypeByName(this.ex as WorkspaceSymbolCapable, name, params.targetFile, effectiveProjectRoot);
    } else if (this.languageId === "python" && typeof this.ex.resolveTypeCandidatesByName === "function") {
      customResolve = async (name: string) => {
        const candidates = await this.ex.resolveTypeCandidatesByName!(name);
        const first = disambiguateCandidatesByFile(candidates, params.targetFile);
        if (first.status !== "ambiguous") {
          return first;
        }
        const kindByKey = new Map<string, OutlineSymbolKind>();
        const candidateKeys = new Set<string>();
        const byFileAndLine = new Map<string, string[]>();
        for (const c of candidates) {
          const key = canonicalCursorKey(c);
          candidateKeys.add(key);
          let filePath = c.uri;
          try {
            filePath = canonicalRoot(fileURLToPath(c.uri));
          } catch {
            // keep raw URI
          }
          const flKey = `${filePath}\u0000${c.line}`;
          const list = byFileAndLine.get(flKey);
          if (list !== undefined) list.push(key);
          else byFileAndLine.set(flKey, [key]);
        }
        if (typeof this.ex.workspaceSymbols === "function") {
          try {
            const raw = await this.ex.workspaceSymbols(name);
            if (Array.isArray(raw)) {
              for (const item of raw as Array<{
                name?: unknown;
                kind?: unknown;
                location?: { uri?: unknown; range?: { start?: { line?: unknown; character?: unknown } } };
              }>) {
                if (typeof item?.kind !== "number") {
                  continue;
                }
                const outlineKind = lspTypeKindToOutlineKind(item.kind, "python");
                if (outlineKind === undefined) {
                  continue;
                }
                const uri = item.location?.uri;
                const line = item.location?.range?.start?.line;
                const character = item.location?.range?.start?.character;
                if (typeof uri !== "string" || typeof line !== "number" || typeof character !== "number") {
                  continue;
                }
                const key = canonicalCursorKey({ uri, line, character });
                if (candidateKeys.has(key) && !kindByKey.has(key)) {
                  kindByKey.set(key, outlineKind);
                } else if (item.name === name) {
                  let filePath = uri;
                  try {
                    filePath = canonicalRoot(fileURLToPath(uri));
                  } catch {
                    // keep raw URI
                  }
                  const keysAtLine = byFileAndLine.get(`${filePath}\u0000${line}`);
                  if (keysAtLine !== undefined) {
                    for (const k of keysAtLine) {
                      if (!kindByKey.has(k)) {
                        kindByKey.set(k, outlineKind);
                      }
                    }
                  }
                }
              }
            }
          } catch {
            // fall through to documentSymbols fallback
          }
        }
        if (typeof this.ex.documentSymbols === "function") {
          const docCache = new Map<string, unknown>();
          for (const c of candidates) {
            const key = canonicalCursorKey(c);
            if (kindByKey.has(key)) {
              continue;
            }
            let rawSyms = docCache.get(c.uri);
            if (rawSyms === undefined && !docCache.has(c.uri)) {
              try {
                rawSyms = await this.ex.documentSymbols(c.uri);
              } catch {
                rawSyms = null;
              }
              docCache.set(c.uri, rawSyms);
            }
            const foundKind = findDocumentSymbolTypeKind(rawSyms, c, name, "python");
            if (foundKind !== undefined) {
              kindByKey.set(key, foundKind);
            }
          }
        }
        return disambiguateCandidatesByFile(candidates, params.targetFile, undefined, kindByKey);
      };
    }
    let extractorForShape: SurfaceExtractor & { documentSymbols?(uri: string): Promise<unknown> } = this.ex;
    if (this.languageId === "csharp" && onUnopenedWorkspaceUri !== undefined) {
      // Collect unopened workspace `.cs` collaborator URIs that returned empty
      // results during the first read pass so `c80d` can exit `pool.withRead`,
      // open them under `pool.withWrite` + `disk.sync`, and run one bounded retry.
      const tracked = new Set(this.ex.trackedUris().map(canonicalizeFileUri));
      const recordUnopened = (uri: string): void => {
        const wsUri = workspaceCSharpUri(uri, effectiveProjectRoot);
        if (wsUri !== undefined && !tracked.has(wsUri)) {
          onUnopenedWorkspaceUri(wsUri);
        }
      };
      extractorForShape = {
        completeMembers: async (c, o) => {
          const members = await this.ex.completeMembers(c, o);
          if (members.length === 0) {
            recordUnopened(c.uri);
          }
          return members;
        },
        hoverSurface: async (c) => {
          const hover = await this.ex.hoverSurface(c);
          if (hover === undefined) {
            recordUnopened(c.uri);
          }
          return hover;
        },
        example: (c, prefer) => this.ex.example(c, prefer),
        definition: async (c) => {
          const def = await this.ex.definition(c);
          if (def === undefined) {
            recordUnopened(c.uri);
          }
          return def;
        },
        qualifyImport: (c) => this.ex.qualifyImport(c),
        documentSymbols: async (uri) => {
          const syms = await this.ex.documentSymbols(uri);
          if (!Array.isArray(syms) || syms.length === 0) {
            recordUnopened(uri);
          }
          return syms;
        },
        membersOfType: async (defCursor, budgetMs, opts) => {
          const members = await this.ex.membersOfType(defCursor, budgetMs, opts);
          if (members.length === 0) {
            recordUnopened(defCursor.uri);
          }
          return members;
        },
        ...(typeof this.ex.references === "function"
          ? { references: (c, q) => this.ex.references!(c, q) }
          : {}),
        ...(typeof this.ex.resolveTypeCursorByName === "function"
          ? { resolveTypeCursorByName: (name, hint) => this.ex.resolveTypeCursorByName!(name, hint) }
          : {}),
      };
    }
    return await shapeWithExtractor(
      extractorForShape,
      this.languageId,
      {
        ...params,
        projectRoot: effectiveProjectRoot,
      },
      customResolve,
    );
  }
  supportsCallHierarchy(): boolean {
    return this.ex.supportsCallHierarchy();
  }
  async prepareCallHierarchy(cursor: SourceCursor): Promise<CallHierarchyItem[]> {
    return await this.ex.prepareCallHierarchy(cursor);
  }
  async incomingCalls(item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]> {
    return await this.ex.incomingCalls(item);
  }
  async remediate(params: RemediateParams): Promise<RemediateReply> {
    if (this.languageId === "csharp") {
      // `c80d` already opened and synced target files under `pool.withWrite`
      // before entering `pool.withRead`. Omit `ensureOpen` so remediation
      // never mutates Roslyn overlays while holding only a shared read lock.
      const readOnlyExtractor: SurfaceExtractor & Partial<WorkspaceSymbolCapable> = {
        completeMembers: (c, o) => this.ex.completeMembers(c, o),
        hoverSurface: (c) => this.ex.hoverSurface(c),
        example: (c, prefer) => this.ex.example(c, prefer),
        definition: (c) => this.ex.definition(c),
        qualifyImport: (c) => this.ex.qualifyImport(c),
        membersOfType: (c, b, o) => this.ex.membersOfType(c, b, o),
        ...(typeof this.ex.references === "function"
          ? { references: (c, q) => this.ex.references!(c, q) }
          : {}),
        ...(typeof this.ex.resolveTypeCursorByName === "function"
          ? { resolveTypeCursorByName: (name) => this.ex.resolveTypeCursorByName!(name) }
          : {}),
        ...(typeof this.ex.workspaceSymbols === "function"
          ? { workspaceSymbols: (query) => this.ex.workspaceSymbols!(query) }
          : {}),
      };
      return await remediateWithExtractor(readOnlyExtractor, this.languageId, params);
    }
    return await remediateWithExtractor(this.ex, this.languageId, params);
  }
  async qualifyImport(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    return this.ex.qualifyImport !== undefined ? await this.ex.qualifyImport(cursor) : undefined;
  }
  async callers(params: CallersParams): Promise<CallersOutcomeData> {
    return await callersWithExtractor(this.ex, params);
  }
  async refs(params: RefsParams): Promise<RefsOutcomeData> {
    // Frozen `src/core/*` stdio extractors swallow JSON-RPC errors and timeouts
    // inside `references()` and return `[]`. Route `c80 refs` through the
    // underlying LSP `request("textDocument/references", ...)` when available so
    // server errors, timeouts, and malformed replies surface honestly instead of
    // masquerading as `provenZero: true`.
    const raw = this.ex as unknown as {
      request?: (method: string, reqParams: unknown) => Promise<unknown>;
      ready?: (uri: string) => Promise<void>;
    };
    const refsExtractor: RefsExtractor =
      typeof raw.request === "function"
        ? {
            documentSymbols: (uri) => this.ex.documentSymbols(uri),
            ensureOpen: (uri, text) => this.ex.ensureOpen(uri, text),
            definition: (cursor) => this.ex.definition(cursor),
            isAlive: () => this.ex.isAlive(),
            references: async (cursor, query) => {
              if (this.languageId === "python" && typeof raw.ready === "function") {
                await raw.ready.call(this.ex, cursor.uri);
              }
              const reply = await raw.request!.call(this.ex, "textDocument/references", {
                textDocument: { uri: cursor.uri },
                position: { line: cursor.line, character: cursor.character },
                context: { includeDeclaration: query?.includeDeclaration === true },
              });
              if (reply !== null && !Array.isArray(reply)) {
                throw new Error(
                  `unexpected textDocument/references reply (${reply === undefined ? "undefined" : typeof reply})`,
                );
              }
              return toReferenceLocations(reply, query?.maxResults);
            },
          }
        : this.ex;
    return await refsWithExtractor(refsExtractor, params);
  }
  async dispose(): Promise<void> {
    this.ex.dispose();
  }
}

class TsHandle implements WarmExtractor {
  readonly languageId: LanguageId = "typescript";
  readonly projectRoot: string;
  private readonly client: TsWorkerClient;

  constructor(projectRoot: string, client: TsWorkerClient) {
    this.projectRoot = projectRoot;
    this.client = client;
  }

  healthy(): boolean {
    return this.client.isAlive();
  }

  async trackedUris(): Promise<string[]> {
    return await this.client.trackedUris();
  }
  async ensureOpen(uri: string, text?: string): Promise<void> {
    await this.client.ensureOpen(uri, text);
  }
  async applyEdit(uri: string, text: string): Promise<void> {
    await this.client.applyEdit(uri, text);
  }
  async closeDocument(uri: string): Promise<void> {
    await this.client.closeDocument(uri);
  }
  async invalidateDiskVersions(): Promise<void> {
    await this.client.invalidateDiskVersions();
  }
  async documentSymbols(uri: string): Promise<unknown> {
    return await this.client.documentSymbols(uri);
  }
  async workspaceSymbols(query: string): Promise<unknown> {
    return await this.client.workspaceSymbols(query);
  }
  async resolveType(name: string): Promise<SourceCursor | undefined> {
    return await this.client.resolveType(name);
  }
  async shape(params: ShapeParams): Promise<ShapeOutcomeData> {
    return await this.client.shape(params);
  }
  async remediate(params: RemediateParams): Promise<RemediateReply> {
    return await this.client.remediate(params);
  }
  async qualifyImport(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    return await this.client.qualifyImport(cursor);
  }
  async callers(params: CallersParams): Promise<CallersOutcomeData> {
    return await this.client.callers(params);
  }
  async refs(params: RefsParams): Promise<RefsOutcomeData> {
    return await this.client.refs(params);
  }
  async dispose(): Promise<void> {
    await this.client.dispose();
  }
}

type ReadyOutcome = { ok: true } | { ok: false; error: string; errorCode?: string };

interface Entry {
  handle?: WarmExtractor;
  state: ExtractorState;
  invalidations: number;
  error?: string;
  errorCode?: string;
  starting?: Promise<WarmExtractor>;
  /** Resolves `{ ok: true }` when indexing finishes, or `{ ok: false, error }`
   *  on failure so a dead/broken server is never reported as perpetually warming. */
  readyPromise?: Promise<ReadyOutcome>;
}

function errorCodeOf(err: unknown): string | undefined {
  if (err !== null && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") {
    const code = (err as { code: string }).code;
    return code.length > 0 ? code : undefined;
  }
  return undefined;
}

function errorWithCode(message: string, code?: string): Error {
  const err = new Error(message) as Error & { code?: string };
  if (code !== undefined) {
    err.code = code;
  }
  return err;
}

function readIfExists(p: string): string | undefined {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

/** The outermost enclosing `Cargo.toml` that declares `[workspace]`, else the
 *  nearest manifest. A member crate would spawn a duplicate rust-analyzer for
 *  a workspace it does not own. */
export function rustProjectRoot(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  let nearest: string | undefined;
  let workspace: string | undefined;
  for (;;) {
    const manifest = path.join(dir, "Cargo.toml");
    const text = readIfExists(manifest);
    if (text !== undefined) {
      nearest = nearest ?? dir;
      if (/^\s*\[workspace\]/m.test(text)) {
        workspace = dir;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return workspace ?? nearest;
}

function nearestNamed(startDir: string, names: string[]): string | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    if (names.some((name) => fs.existsSync(path.join(dir, name)))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** Nearest `tsconfig.json`, promoted to the outermost ancestor `tsconfig.json`
 *  whose `references` transitively include that leaf config (mirroring
 *  `rustProjectRoot` for Cargo workspaces). An unrelated outer `tsconfig.json`
 *  that does NOT reference the leaf project is never promoted to. Falls back to
 *  `jsconfig.json` when no `tsconfig.json` exists above `startDir`. */
export function tsProjectRoot(startDir: string): string | undefined {
  const leafDir = nearestNamed(startDir, ["tsconfig.json"]);
  if (leafDir === undefined) {
    return nearestNamed(startDir, ["jsconfig.json"]);
  }
  const leafConfig = canonicalRoot(path.join(leafDir, "tsconfig.json"));
  let best = leafDir;
  let dir = path.dirname(leafDir);
  while (dir !== path.dirname(dir) || fs.existsSync(path.join(dir, "tsconfig.json"))) {
    const candidateConfig = path.join(dir, "tsconfig.json");
    if (fs.existsSync(candidateConfig) && tsconfigReferencesLeaf(candidateConfig, leafConfig)) {
      best = dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return best;
}

export function projectRootForFile(filePath: string, languageId: string): string | undefined {
  const dir = path.dirname(filePath);
  switch (languageId) {
    case "rust":
      return rustProjectRoot(dir);
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return tsProjectRoot(dir);
    case "go":
      return nearestNamed(dir, ["go.mod"]);
    case "python":
      return nearestNamed(dir, ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"]);
    case "csharp":
      return discoverCSharpWorkspace(filePath)?.projectRoot;
    default:
      return undefined;
  }
}

/** The nearest project root for a language when no single file anchors it. */
export function projectRootForLanguage(startDir: string, languageId: string): string | undefined {
  switch (languageId) {
    case "rust":
      return rustProjectRoot(startDir);
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return tsProjectRoot(startDir);
    case "go":
      return nearestNamed(startDir, ["go.mod"]);
    case "python":
      return nearestNamed(startDir, ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"]);
    case "csharp":
      return discoverCSharpWorkspace(startDir)?.projectRoot;
    default:
      return undefined;
  }
}

export const SKIP_DIRS = new Set([
  "node_modules",
  "target",
  ".venv",
  "venv",
  "vendor",
  "__pycache__",
  ".tox",
  ".nox",
  ".git",
  "bin",
  "obj",
  "dist",
  "build",
  "coverage",
  ".next",
  // Avoid auto-crawling embedded test-fixture projects when scanning downward
  // from a workspace root (explicit `--root` inside a fixture still detects
  // its own root manifest directly).
  "fixtures",
  "__fixtures__",
  "testdata",
]);

/** A cheap manifest scan for `c80 warm` with no `--lang`: the nearest project
 *  at/above the root plus a bounded (depth 2) scan BELOW it, so a monorepo whose
 *  tsconfigs live in packages does not warm nothing. Deliberately shallow and
 *  capped: warm is best effort, and `status`/queries key exact roots. */
export function languagesAtRoot(repoRoot: string): Array<{ projectRoot: string; languageId: LanguageId }> {
  const out: Array<{ projectRoot: string; languageId: LanguageId }> = [];
  const seen = new Set<string>();
  const add = (root: string, languageId: LanguageId) => {
    if (out.length >= 12) {
      return;
    }
    const canonical = canonicalRoot(root);
    const key = `${languageId}\u0000${canonical}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ projectRoot: canonical, languageId });
    }
  };

  const rust = rustProjectRoot(repoRoot);
  if (rust !== undefined) {
    add(rust, "rust");
  }
  const ts = nearestNamed(repoRoot, ["tsconfig.json", "jsconfig.json"]);
  if (ts !== undefined) {
    add(ts, "typescript");
  }
  const go = nearestNamed(repoRoot, ["go.mod"]);
  if (go !== undefined) {
    add(go, "go");
  }
  const py = nearestNamed(repoRoot, ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"]);
  if (py !== undefined) {
    add(py, "python");
  }
  const cs = discoverCSharpWorkspaceUpward(repoRoot);
  if (cs !== undefined) {
    add(cs.projectRoot, "csharp");
  }

  const walkDown = (dir: string, depth: number): void => {
    if (depth > 2 || out.length >= 12) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= 12) {
        return;
      }
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name.toLowerCase()) || entry.name.startsWith(".")) {
        continue;
      }
      const child = path.join(dir, entry.name);
      if (fs.existsSync(path.join(child, "tsconfig.json")) || fs.existsSync(path.join(child, "jsconfig.json"))) {
        add(child, "typescript");
      }
      if (fs.existsSync(path.join(child, "Cargo.toml"))) {
        add(rustProjectRoot(child) ?? child, "rust");
      }
      if (fs.existsSync(path.join(child, "go.mod"))) {
        add(child, "go");
      }
      if (["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"].some((n) => fs.existsSync(path.join(child, n)))) {
        add(child, "python");
      }
      if (hasCSharpManifestInDir(child)) {
        add(discoverCSharpWorkspace(child, repoRoot)?.projectRoot ?? child, "csharp");
      }
      walkDown(child, depth + 1);
    }
  };
  walkDown(repoRoot, 0);
  return out;
}

const FIND_LANGUAGE_ORDER: readonly LanguageId[] = [
  "rust",
  "go",
  "typescript",
  "python",
  "csharp",
];

function isSameOrInsidePath(candidate: string, root: string): boolean {
  const c = canonicalRoot(candidate);
  const r = canonicalRoot(root);
  return c === r || c.startsWith(`${r}${path.sep}`);
}

/** Discover workspace language roots for `c80 find` and bare-symbol resolution
 *  in deterministic order, combining warm extractors with root manifests
 *  (`Cargo.toml`, `go.mod`, `tsconfig.json`/`jsconfig.json`/`package.json`,
 *  `pyproject.toml`/`requirements.txt`/`pyrightconfig.json`/`setup.py`, and
 *  `*.slnx`/`*.sln`/`*.csproj`). Stops upward inheritance across `.git`
 *  boundaries so isolated workspaces never inherit unrelated ancestor manifests. */
export function discoverWorkspaceLanguages(
  workspaceRoot: string,
  warmEntries: ReadonlyArray<{ projectRoot: string; languageId: LanguageId }> = [],
): Array<{ projectRoot: string; languageId: LanguageId }> {
  const canonWs = canonicalRoot(workspaceRoot);
  const wsHasGit = fs.existsSync(path.join(canonWs, ".git"));
  const withinScope = (root: string): boolean => {
    if (isSameOrInsidePath(root, canonWs)) {
      return true;
    }
    return !wsHasGit && isSameOrInsidePath(canonWs, root);
  };

  const byKey = new Map<string, { projectRoot: string; languageId: LanguageId }>();
  const add = (root: string, languageId: LanguageId): void => {
    const canonical = canonicalRoot(root);
    if (!withinScope(canonical)) {
      return;
    }
    const effective =
      languageId === "typescript" && canonical !== canonWs
        ? (() => {
            const promoted = tsProjectRoot(canonical);
            return promoted !== undefined && withinScope(promoted) ? canonicalRoot(promoted) : canonical;
          })()
        : canonical;
    const key = `${languageId}\u0000${effective}`;
    if (!byKey.has(key)) {
      byKey.set(key, { projectRoot: effective, languageId });
    }
  };

  for (const warm of warmEntries) {
    add(warm.projectRoot, warm.languageId);
  }
  for (const detected of languagesAtRoot(canonWs)) {
    add(detected.projectRoot, detected.languageId);
  }

  // Also detect plain JavaScript workspaces anchored by `package.json` without
  // a `tsconfig.json` or `jsconfig.json` (at root or up to depth 2 below).
  const hasCoveringTsRoot = (dir: string): boolean => {
    for (const entry of byKey.values()) {
      if (entry.languageId === "typescript" && isSameOrInsidePath(dir, entry.projectRoot)) {
        return true;
      }
    }
    return false;
  };
  const scanPackageJson = (dir: string, depth: number): void => {
    if (depth > 2 || byKey.size >= 16) {
      return;
    }
    if (fs.existsSync(path.join(dir, "package.json")) && !hasCoveringTsRoot(dir)) {
      add(dir, "typescript");
    }
    if (depth === 2) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (byKey.size >= 16) {
        return;
      }
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name.toLowerCase()) || entry.name.startsWith(".")) {
        continue;
      }
      scanPackageJson(path.join(dir, entry.name), depth + 1);
    }
  };
  scanPackageJson(canonWs, 0);

  return [...byKey.values()].sort((a, b) => {
    const la = FIND_LANGUAGE_ORDER.indexOf(a.languageId);
    const lb = FIND_LANGUAGE_ORDER.indexOf(b.languageId);
    if (la !== lb) {
      return la - lb;
    }
    return a.projectRoot < b.projectRoot ? -1 : a.projectRoot > b.projectRoot ? 1 : 0;
  });
}

function languageKind(languageId: string): LanguageId | undefined {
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

export class ProjectPool {
  private readonly entries = new Map<string, Entry>();
  // Decoupled from `Entry` so `waitReady(..., 0)` error eviction never splits
  // an active RWLock across concurrent `withWrite` and `withRead` callers.
  private readonly locks = new Map<string, RWLock>();
  private readonly buildLocks = new Map<string, Mutex>();
  private readonly log: (line: string) => void;
  private onBeforeStart?: (projectRoot: string, languageId: LanguageId) => void;
  private disposed = false;

  constructor(log: (line: string) => void = () => {}) {
    this.log = log;
  }

  /** Register a hook invoked synchronously just before an extractor starts,
   *  so `DiskSync` can snapshot manifest/git baselines at warm time. */
  setBeforeStart(hook: (projectRoot: string, languageId: LanguageId) => void): void {
    this.onBeforeStart = hook;
  }

  private key(projectRoot: string, languageId: string): string {
    // Canonical spelling only: a symlinked/`..`-shaped root names the same
    // files, and a second key would start a second language server for them.
    return `${languageId}\u0000${canonicalRoot(projectRoot)}`;
  }

  /** Start (or join) the extractor for a key. The returned promise resolves
   *  with the handle once the server exists; readiness is tracked separately. */
  async get(projectRoot: string, languageId: string): Promise<WarmExtractor> {
    if (this.disposed) {
      throw new Error("project pool has been disposed");
    }
    const kind = languageKind(languageId);
    if (kind === undefined) {
      throw new Error(`unsupported language ${languageId}`);
    }
    const key = this.key(projectRoot, kind);
    const root = canonicalRoot(projectRoot);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = { state: "warming", invalidations: 0 };
      this.entries.set(key, entry);
    }
    if (entry.handle !== undefined) {
      const alive = entry.handle.healthy === undefined || entry.handle.healthy();
      if (alive && entry.state !== "error") {
        return entry.handle;
      }
      // Detach synchronously BEFORE awaiting dispose so a concurrent caller
      // installing a replacement handle can never be clobbered when dispose resolves.
      this.log(`extractor ${kind}@${root} is unhealthy (state=${entry.state}); restarting`);
      const stale = entry.handle;
      entry.handle = undefined;
      entry.state = "warming";
      entry.error = undefined;
      entry.errorCode = undefined;
      entry.readyPromise = undefined;
      try {
        await stale.dispose();
      } catch {
        // dead is dead
      }
      // After awaiting dispose, another caller may already have started/installed a replacement.
      const current = this.entries.get(key);
      if (current?.handle !== undefined) {
        const freshAlive = current.handle.healthy === undefined || current.handle.healthy();
        if (freshAlive && current.state !== "error") {
          return current.handle;
        }
      }
    }
    if (entry.starting !== undefined) {
      return await entry.starting;
    }
    entry.starting = (async () => {
      try {
        this.onBeforeStart?.(root, kind);
        const handle = await this.start(kind, root);
        // If the pool was disposed or this entry was evicted while `start()`
        // was in flight, dispose the brand-new server immediately so it never
        // leaks as an orphan child process.
        if (this.disposed || this.entries.get(key) !== entry) {
          try {
            await handle.dispose();
          } catch {
            // best effort
          }
          throw new Error("project pool disposed during extractor start");
        }
        entry!.handle = handle;
        entry!.state = "warming";
        entry!.error = undefined;
        entry!.errorCode = undefined;
        this.markReadyWhenSettled(entry!, handle);
        return handle;
      } catch (err) {
        if (!this.disposed && this.entries.get(key) === entry) {
          entry!.state = "error";
          entry!.error = err instanceof Error ? err.message : String(err);
          entry!.errorCode = errorCodeOf(err);
        }
        throw err;
      } finally {
        entry!.starting = undefined;
      }
    })();
    return await entry.starting;
  }

  private async start(kind: LanguageId, projectRoot: string): Promise<WarmExtractor> {
    switch (kind) {
      case "rust": {
        // Keep rust-analyzer's default `workspace` symbol search scope: setting
        // `workspace_and_dependencies` in initializationOptions drops workspace
        // crates on modern rust-analyzer. `addressing.ts` queries `name` first
        // (workspace) and falls back to `${name}*` (dependencies) on a miss.
        const ex = await RaLspExtractor.start({ workspaceRoot: projectRoot });
        return new StdioHandle("rust", projectRoot, ex);
      }
      case "go": {
        const ex = await GoLspExtractor.start({ projectRoot });
        return new StdioHandle("go", projectRoot, ex);
      }
      case "python": {
        // Use `workspace` diagnosticMode so pyright indexes all project modules
        // for auto-import qualification (detecting both cross-module providers
        // when `__init__.py` sorts first and ambiguous duplicate classes).
        const ex = await PyLspExtractor.start({ projectRoot, diagnosticMode: "workspace" });
        return new StdioHandle("python", projectRoot, ex);
      }
      case "typescript": {
        const client = new TsWorkerClient();
        await client.start(projectRoot);
        return new TsHandle(projectRoot, client);
      }
      case "csharp": {
        const resolved = resolveRoslynServer();
        if (!resolved.ok) {
          throw errorWithCode(resolved.message, resolved.code);
        }
        const ws = discoverCSharpWorkspace(projectRoot, projectRoot);
        if (ws === undefined || (ws.solution === undefined && ws.projects.length === 0)) {
          throw new Error(`no C# solution (.slnx/.sln) or project (.csproj) found under ${projectRoot}`);
        }
        let logRoot: string | undefined;
        if (typeof process.env.C80_RUNTIME_DIR === "string" && process.env.C80_RUNTIME_DIR.length > 0) {
          try {
            logRoot = runtimeDir();
          } catch {
            logRoot = undefined;
          }
        }
        const ex = await CsLspExtractor.start({
          projectRoot,
          ...(resolved.kind === "bin"
            ? { serverBin: resolved.serverBin }
            : { serverDll: resolved.serverDll, dotnetBin: resolved.dotnetBin }),
          ...(ws.mode === "solution" && ws.solution !== undefined
            ? { solution: ws.solution }
            : { csproj: ws.projects }),
          lazyOpen: false,
          // Keep all Roslyn launches strictly offline: `offlineNugetRestore`
          // blocks outbound HTTP NuGet feeds unconditionally (even for non-local
          // TFMs or custom `NuGet.Config` feeds) while letting local-TFM zero-NuGet
          // projects resolve installed SDK targeting packs; `disableAutomaticRestore`
          // additionally stops Roslyn from running restore or writing failed
          // `obj/project.assets.json` on NuGet-referencing workspaces.
          disableAutomaticRestore: hasCSharpPackageReferences(ws.projects),
          offlineNugetRestore: true,
          ...(logRoot !== undefined ? { logRoot } : {}),
        });
        return new StdioHandle("csharp", projectRoot, ex);
      }
      default:
        throw new Error(`no extractor for ${String(kind)}`);
    }
  }

  private markReadyWhenSettled(entry: Entry, handle: WarmExtractor): void {
    if (handle.whenReady === undefined) {
      entry.state = "ready";
      entry.readyPromise = Promise.resolve({ ok: true });
      return;
    }
    entry.readyPromise = handle.whenReady().then(
      () => {
        if (entry.handle !== handle) {
          return { ok: false, error: "extractor was replaced during startup" } as ReadyOutcome;
        }
        entry.state = "ready";
        return { ok: true } as ReadyOutcome;
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const code = errorCodeOf(err);
        if (entry.handle === handle) {
          entry.state = "error";
          entry.error = message;
          entry.errorCode = code;
        }
        this.log(`extractor ${handle.languageId}@${handle.projectRoot} failed readiness: ${message}`);
        return { ok: false, error: message, ...(code !== undefined ? { errorCode: code } : {}) } as ReadyOutcome;
      },
    );
  }

  /** Wait until the extractor has finished indexing, or the deadline passes.
   *  `timeoutMs <= 0` answers "ready right now?" without waiting, which is the
   *  `--no-wait` contract: a warming server is reported, never queried into a
   *  false empty answer. When readiness actually FAILS (e.g. the server died),
   *  evicts the dead handle and throws the real error rather than lying that
   *  it is still warming. */
  async waitReady(projectRoot: string, languageId: string, timeoutMs: number): Promise<boolean> {
    const kind = languageKind(languageId) ?? (languageId as LanguageId);
    const key = this.key(projectRoot, kind);
    const existing = this.entries.get(key);
    if (
      existing !== undefined &&
      existing.state === "ready" &&
      existing.handle !== undefined &&
      (existing.handle.healthy === undefined || existing.handle.healthy())
    ) {
      return true;
    }
    if (timeoutMs <= 0) {
      // If a previous start/readiness attempt already failed and no new start
      // is in flight, surface the real error and drop the errored entry (do
      // NOT leave a ghost `state: "warming"` entry behind when nothing is
      // starting).
      if (existing !== undefined && existing.state === "error" && existing.starting === undefined) {
        const message = existing.error ?? `extractor ${kind}@${canonicalRoot(projectRoot)} failed`;
        const code = existing.errorCode;
        const stale = existing.handle;
        this.entries.delete(key);
        if (stale !== undefined) {
          void stale.dispose().catch(() => {});
        }
        throw errorWithCode(message, code);
      }
      // `--no-wait` must not block on a cold start. Kick the start off and
      // report warming; the caller refuses rather than querying a partial
      // server into a false empty answer.
      void this.get(projectRoot, languageId).catch(() => {});
      return false;
    }
    const handle = await this.get(projectRoot, languageId);
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return true;
    }
    if (entry.state === "ready" && (handle.healthy === undefined || handle.healthy())) {
      return true;
    }
    if (entry.readyPromise === undefined) {
      entry.state = "ready";
      return true;
    }
    const outcome = await Promise.race([
      entry.readyPromise,
      new Promise<"timeout">((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref();
      }),
    ]);
    if (outcome === "timeout") {
      return false;
    }
    if (!outcome.ok) {
      // Detach synchronously BEFORE awaiting dispose so a concurrent replacement
      // is never clobbered.
      if (entry.handle === handle) {
        entry.handle = undefined;
        entry.readyPromise = undefined;
        try {
          await handle.dispose();
        } catch {
          // already dead
        }
      }
      throw errorWithCode(outcome.error, outcome.errorCode);
    }
    return true;
  }

  /** Return the persistent per-`(projectRoot, kind)` RWLock synchronously so
   *  `withRead`/`withWrite` acquire the same lock even if `waitReady(..., 0)`
   *  evicts an errored `Entry` mid-flight. */
  private lockFor(projectRoot: string, languageId: string): RWLock {
    if (this.disposed) {
      throw new Error("project pool has been disposed");
    }
    const kind = languageKind(languageId);
    if (kind === undefined) {
      throw new Error(`unsupported language ${languageId}`);
    }
    const key = this.key(projectRoot, kind);
    let lock = this.locks.get(key);
    if (lock === undefined) {
      lock = new RWLock();
      this.locks.set(key, lock);
    }
    return lock;
  }

  /** Shared read: acquire the read lock BEFORE resolving `handle`, so a reader
   *  queued behind `withWrite` + `restart()` always observes the post-restart
   *  handle rather than a disposed pre-restart one. */
  async withRead<T>(projectRoot: string, languageId: string, fn: (handle: WarmExtractor) => Promise<T>): Promise<T> {
    const lock = this.lockFor(projectRoot, languageId);
    const release = await lock.acquireRead();
    try {
      const handle = await this.get(projectRoot, languageId);
      return await fn(handle);
    } finally {
      release();
    }
  }

  /** Exclusive write while disk sync mutates overlays/handles. Acquires the
   *  write lock BEFORE resolving `handle` for the same post-restart invariant. */
  async withWrite<T>(projectRoot: string, languageId: string, fn: (handle: WarmExtractor) => Promise<T>): Promise<T> {
    const lock = this.lockFor(projectRoot, languageId);
    const release = await lock.acquireWrite();
    try {
      const handle = await this.get(projectRoot, languageId);
      return await fn(handle);
    } finally {
      release();
    }
  }

  /** Serialize compiler work per project root; LSP reads never take this. */
  async withBuildLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = canonicalRoot(projectRoot);
    let mutex = this.buildLocks.get(key);
    if (mutex === undefined) {
      mutex = new Mutex();
      this.buildLocks.set(key, mutex);
    }
    const release = await mutex.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  bumpInvalidations(projectRoot: string, languageId: string): void {
    const kind = languageKind(languageId) ?? (languageId as LanguageId);
    const entry = this.entries.get(this.key(projectRoot, kind));
    if (entry !== undefined) {
      entry.invalidations += 1;
    }
    invalidateCoverageCache(projectRoot);
  }

  /** Restart a language server after a manifest change so it reads the new
   *  project shape. TypeScript is restarted eagerly (a tsconfig edit changes
   *  the program); the others are invalidated and re-read naturally. */
  async restart(projectRoot: string, languageId: string): Promise<void> {
    const kind = languageKind(languageId) ?? (languageId as LanguageId);
    const key = this.key(projectRoot, kind);
    const entry = this.entries.get(key);
    if (entry === undefined || entry.handle === undefined) {
      return;
    }
    // Detach synchronously before awaiting dispose so a concurrent replacement
    // is never clobbered or orphaned.
    const stale = entry.handle;
    entry.handle = undefined;
    entry.state = "warming";
    entry.error = undefined;
    entry.errorCode = undefined;
    entry.readyPromise = undefined;
    try {
      await stale.dispose();
    } catch {
      // A dead server is still replaceable.
    }
    await this.get(projectRoot, languageId);
  }

  warmLanguageEntries(): Array<{ projectRoot: string; languageId: LanguageId }> {
    const out: Array<{ projectRoot: string; languageId: LanguageId }> = [];
    for (const [key, entry] of this.entries) {
      if (entry.state === "error") {
        continue;
      }
      if (entry.handle !== undefined && entry.handle.healthy !== undefined && !entry.handle.healthy()) {
        continue;
      }
      const [languageId, projectRoot] = key.split("\u0000");
      if (languageId && projectRoot) {
        out.push({ projectRoot, languageId: languageId as LanguageId });
      }
    }
    return out;
  }

  async status(): Promise<ExtractorStatus[]> {
    const out: ExtractorStatus[] = [];
    for (const [key, entry] of this.entries) {
      const [languageId, projectRoot] = key.split("\u0000");
      let trackedUris = 0;
      if (entry.handle !== undefined) {
        try {
          trackedUris = (await entry.handle.trackedUris()).length;
        } catch {
          trackedUris = 0;
        }
      }
      out.push({
        projectRoot,
        languageId,
        state: entry.handle !== undefined && entry.handle.healthy !== undefined && !entry.handle.healthy()
          ? "error"
          : entry.state,
        trackedUris,
        invalidations: entry.invalidations,
        ...(entry.error !== undefined ? { error: entry.error } : {}),
      });
    }
    return out;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const snapshot = [...this.entries.values()];
    this.entries.clear();
    const handles = snapshot.map((entry) => entry.handle).filter((h): h is WarmExtractor => h !== undefined);
    const inFlight = snapshot
      .map((entry) => entry.starting)
      .filter((p): p is Promise<WarmExtractor> => p !== undefined);
    await Promise.all([
      ...handles.map(async (handle) => {
        try {
          await handle.dispose();
        } catch {
          // one dead server must not block the rest
        }
      }),
      ...inFlight.map(async (pending) => {
        // Await in-flight startups (bounded) so any child process finishing
        // `initialize` during shutdown is disposed instead of orphaned.
        try {
          const handle = await Promise.race([
            pending.catch(() => undefined),
            new Promise<undefined>((resolve) => {
              const timer = setTimeout(() => resolve(undefined), 5000);
              timer.unref();
            }),
          ]);
          if (handle !== undefined) {
            await handle.dispose();
          }
        } catch {
          // best effort
        }
      }),
    ]);
  }
}
