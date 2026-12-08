/**
 * The warm-extractor pool. Keyed by `(languageProjectRoot, languageId)` — a
 * monorepo repository root can hold several languages and several projects per
 * language, and each gets its own server. The repository is only the socket
 * key (`paths.repoKey`), never the extractor key.
 *
 * Two lock layers:
 *  - a per-extractor RW lock: shared across read queries, exclusive while
 *    disk sync mutates the overlay/handles;
 *  - a per-project-root build mutex: serializes compiler runs (phase 3's
 *    `verify`/`tests`) without blocking LSP reads on another project.
 */
import * as fs from "fs";
import * as path from "path";
import { RaLspExtractor } from "../core/raLspClient";
import { GoLspExtractor } from "../core/goLspExtractor";
import { PyLspExtractor } from "../core/pyLspExtractor";
import { invalidateCoverageCache } from "../core/compilerOracle";
import type { SourceCursor, SurfaceExtractor, QualifyEdit } from "../core/extraction";
import type { ExtractorState, ExtractorStatus } from "./protocol";
import { TsWorkerClient } from "./tsWorkerClient";
import { canonicalRoot } from "./paths";
import type { ShapeParams, ShapeResult } from "./shapeCore";
import { shapeWithExtractor } from "./shapeCore";

export type LanguageId = "rust" | "typescript" | "javascript" | "go" | "python";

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
  documentSymbols(uri: string): Promise<unknown>;
  resolveType(name: string): Promise<SourceCursor | undefined>;
  /** Phase 3: bounded shape by type name, and the deterministic import fix at
   *  a diagnostic cursor. Absent means the transport cannot serve it. */
  shape?(params: ShapeParams): Promise<ShapeResult | undefined>;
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

/** Adapter for the stdio transports whose document methods are synchronous. */
class StdioHandle implements WarmExtractor {
  readonly languageId: LanguageId;
  readonly projectRoot: string;
  private readonly ex: SurfaceExtractor & {
    whenReady(timeoutMs?: number): Promise<void>;
    trackedUris(): string[];
    ensureOpen(uri: string, text?: string): void;
    applyEdit(uri: string, text: string): void;
    closeDocument(uri: string): void;
    documentSymbolsForTest(uri: string): Promise<unknown>;
    resolveTypeCursorByName?(name: string): Promise<SourceCursor | undefined>;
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
    return true;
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
  async documentSymbols(uri: string): Promise<unknown> {
    return await this.ex.documentSymbolsForTest(uri);
  }
  async resolveType(name: string): Promise<SourceCursor | undefined> {
    if (this.ex.resolveTypeCursorByName === undefined) {
      return undefined;
    }
    return await this.ex.resolveTypeCursorByName(name);
  }
  async shape(params: ShapeParams): Promise<ShapeResult | undefined> {
    return await shapeWithExtractor(this.ex, this.languageId, {
      ...params,
      projectRoot: params.projectRoot ?? this.projectRoot,
    });
  }
  async qualifyImport(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    return this.ex.qualifyImport !== undefined ? await this.ex.qualifyImport(cursor) : undefined;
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
  async documentSymbols(uri: string): Promise<unknown> {
    return await this.client.documentSymbols(uri);
  }
  async resolveType(name: string): Promise<SourceCursor | undefined> {
    return await this.client.resolveType(name);
  }
  async shape(params: ShapeParams): Promise<ShapeResult | undefined> {
    return await this.client.shape(params);
  }
  async qualifyImport(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    return await this.client.qualifyImport(cursor);
  }
  async dispose(): Promise<void> {
    await this.client.dispose();
  }
}

interface Entry {
  handle?: WarmExtractor;
  state: ExtractorState;
  invalidations: number;
  error?: string;
  starting?: Promise<WarmExtractor>;
  /** Resolves true when the server finished indexing, false on failure. */
  readyPromise?: Promise<boolean>;
  lock: RWLock;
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

export function projectRootForFile(filePath: string, languageId: string): string | undefined {
  const dir = path.dirname(filePath);
  switch (languageId) {
    case "rust":
      return rustProjectRoot(dir);
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return nearestNamed(dir, ["tsconfig.json"]);
    case "go":
      return nearestNamed(dir, ["go.mod"]);
    case "python":
      return nearestNamed(dir, ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"]);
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
      return nearestNamed(startDir, ["tsconfig.json"]);
    case "go":
      return nearestNamed(startDir, ["go.mod"]);
    case "python":
      return nearestNamed(startDir, ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"]);
    default:
      return undefined;
  }
}

const SKIP_DIRS = new Set(["node_modules", "target", ".venv", ".git", "bin", "obj", "dist", "build", "coverage", ".next"]);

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
  const ts = nearestNamed(repoRoot, ["tsconfig.json"]);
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
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) {
        continue;
      }
      const child = path.join(dir, entry.name);
      if (fs.existsSync(path.join(child, "tsconfig.json"))) {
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
      walkDown(child, depth + 1);
    }
  };
  walkDown(repoRoot, 0);
  return out;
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
    default:
      return undefined;
  }
}

export class ProjectPool {
  private readonly entries = new Map<string, Entry>();
  private readonly buildLocks = new Map<string, Mutex>();
  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void = () => {}) {
    this.log = log;
  }

  private key(projectRoot: string, languageId: string): string {
    // Canonical spelling only: a symlinked/`..`-shaped root names the same
    // files, and a second key would start a second language server for them.
    return `${languageId}\u0000${canonicalRoot(projectRoot)}`;
  }

  /** Start (or join) the extractor for a key. The returned promise resolves
   *  with the handle once the server exists; readiness is tracked separately. */
  async get(projectRoot: string, languageId: string): Promise<WarmExtractor> {
    const kind = languageKind(languageId);
    if (kind === undefined) {
      throw new Error(`unsupported language ${languageId}`);
    }
    const key = this.key(projectRoot, kind);
    const root = canonicalRoot(projectRoot);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = { state: "warming", invalidations: 0, lock: new RWLock() };
      this.entries.set(key, entry);
    }
    if (entry.handle !== undefined) {
      if (entry.handle.healthy === undefined || entry.handle.healthy()) {
        return entry.handle;
      }
      // A dead worker/server is replaced rather than handed back forever.
      this.log(`extractor ${kind}@${root} is unhealthy; restarting`);
      try {
        await entry.handle.dispose();
      } catch {
        // dead is dead
      }
      entry.handle = undefined;
      entry.state = "warming";
      entry.readyPromise = undefined;
    }
    if (entry.starting !== undefined) {
      return await entry.starting;
    }
    entry.starting = (async () => {
      try {
        const handle = await this.start(kind, root);
        entry!.handle = handle;
        entry!.state = "warming";
        entry!.error = undefined;
        this.markReadyWhenSettled(entry!, handle);
        return handle;
      } catch (err) {
        entry!.state = "error";
        entry!.error = err instanceof Error ? err.message : String(err);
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
        const ex = await RaLspExtractor.start({
          workspaceRoot: projectRoot,
          initializationOptions: {
            cargo: { buildScripts: { enable: true }, targetDir: true },
            procMacro: { enable: true },
          },
        });
        return new StdioHandle("rust", projectRoot, ex);
      }
      case "go": {
        const ex = await GoLspExtractor.start({ projectRoot });
        return new StdioHandle("go", projectRoot, ex);
      }
      case "python": {
        const ex = await PyLspExtractor.start({ projectRoot });
        return new StdioHandle("python", projectRoot, ex);
      }
      case "typescript": {
        const client = new TsWorkerClient();
        await client.start(projectRoot);
        return new TsHandle(projectRoot, client);
      }
      default:
        throw new Error(`no extractor for ${String(kind)}`);
    }
  }

  private markReadyWhenSettled(entry: Entry, handle: WarmExtractor): void {
    if (handle.whenReady === undefined) {
      entry.state = "ready";
      entry.readyPromise = Promise.resolve(true);
      return;
    }
    entry.readyPromise = handle.whenReady().then(
      () => {
        entry.state = "ready";
        return true;
      },
      (err: unknown) => {
        entry.state = "error";
        entry.error = err instanceof Error ? err.message : String(err);
        this.log(`extractor ${handle.languageId}@${handle.projectRoot} failed readiness: ${entry.error}`);
        return false;
      },
    );
  }

  /** Wait until the extractor has finished indexing, or the deadline passes.
   *  `timeoutMs <= 0` answers "ready right now?" without waiting, which is the
   *  `--no-wait` contract: a warming server is reported, never queried into a
   *  false empty answer. */
  async waitReady(projectRoot: string, languageId: string, timeoutMs: number): Promise<boolean> {
    const kind = languageKind(languageId) ?? (languageId as LanguageId);
    const existing = this.entries.get(this.key(projectRoot, kind));
    if (existing !== undefined && existing.state === "ready") {
      return true;
    }
    if (timeoutMs <= 0) {
      // `--no-wait` must not block on a cold start. Kick the start off and
      // report warming; the caller refuses rather than querying a partial
      // server into a false empty answer.
      void this.get(projectRoot, languageId).catch(() => {});
      return false;
    }
    await this.get(projectRoot, languageId);
    const entry = this.entries.get(this.key(projectRoot, kind));
    if (entry === undefined || entry.state === "ready") {
      return true;
    }
    if (entry.readyPromise === undefined) {
      entry.state = "ready";
      return true;
    }
    return await Promise.race([
      entry.readyPromise,
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref();
      }),
    ]);
  }

  /** Shared read: a query cannot race a disk-sync write. */
  async withRead<T>(projectRoot: string, languageId: string, fn: (handle: WarmExtractor) => Promise<T>): Promise<T> {
    const handle = await this.get(projectRoot, languageId);
    const kind = languageKind(languageId) ?? (languageId as LanguageId);
    const entry = this.entries.get(this.key(projectRoot, kind));
    const release = entry !== undefined ? await entry.lock.acquireRead() : () => {};
    try {
      return await fn(handle);
    } finally {
      release();
    }
  }

  /** Exclusive write while disk sync mutates overlays/handles. */
  async withWrite<T>(projectRoot: string, languageId: string, fn: (handle: WarmExtractor) => Promise<T>): Promise<T> {
    const handle = await this.get(projectRoot, languageId);
    const kind = languageKind(languageId) ?? (languageId as LanguageId);
    const entry = this.entries.get(this.key(projectRoot, kind));
    const release = entry !== undefined ? await entry.lock.acquireWrite() : () => {};
    try {
      return await fn(handle);
    } finally {
      release();
    }
  }

  /** Serialize compiler work per project root; LSP reads never take this. */
  async withBuildLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(projectRoot);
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
    const entry = this.entries.get(this.key(projectRoot, languageId));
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
    try {
      await entry.handle.dispose();
    } catch {
      // A dead server is still replaceable.
    }
    entry.handle = undefined;
    entry.state = "warming";
    entry.readyPromise = undefined;
    await this.get(projectRoot, languageId);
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
    const handles = [...this.entries.values()].map((entry) => entry.handle).filter((h): h is WarmExtractor => h !== undefined);
    this.entries.clear();
    await Promise.all(
      handles.map(async (handle) => {
        try {
          await handle.dispose();
        } catch {
          // one dead server must not block the rest
        }
      }),
    );
  }
}
